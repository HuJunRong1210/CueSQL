use crate::db_manager::{
    convert_mysql_value, decode_row, escape_mysql_ident, fetch_table_structure_on_conn,
    format_column_type, map_mysql_error, run_plan_internal, value_to_u64, CellValue, ColumnMeta,
    DbManagerState, ExecutionMode, IndexMeta, PolicyEffect,
    SessionSafetyState,
};
use crate::error_doctor::{diagnose_mysql_error_with_code, translate_connection_error};
use mysql_async::prelude::Queryable;
use mysql_async::{Column, Conn, Value};
use serde::{Deserialize, Serialize};
use sqlparser::ast::Statement;
use sqlparser::dialect::MySqlDialect;
use sqlparser::parser::Parser;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;
use tauri::State;

const INLINE_TEXT_LIMIT_CHARS: usize = 2000;

pub(crate) struct BrowseConnGuard(pub(crate) Arc<AtomicU64>);

impl Drop for BrowseConnGuard {
    fn drop(&mut self) {
        self.0.store(0, Ordering::SeqCst);
    }
}

/* ==================== 1. 安全字面量转义与 SQL 校验 ==================== */

pub fn escape_mysql_string_literal(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 4);
    out.push('\'');
    for ch in s.chars() {
        match ch {
            '\0' => out.push_str("\\0"),
            '\'' => out.push_str("\\'"),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\x1a' => out.push_str("\\Z"),
            other => out.push(other),
        }
    }
    out.push('\'');
    out
}

pub fn is_strict_sql_number(raw: &str) -> bool {
    let s = raw.trim();
    if s.is_empty() {
        return false;
    }
    let body = s.strip_prefix('-').unwrap_or(s);
    if body.is_empty() {
        return false;
    }
    if let Some((int_part, frac_part)) = body.split_once('.') {
        if int_part.is_empty() || frac_part.is_empty() {
            return false;
        }
        let int_ok = int_part == "0"
            || (!int_part.starts_with('0') && int_part.bytes().all(|b| b.is_ascii_digit()));
        int_ok && frac_part.bytes().all(|b| b.is_ascii_digit())
    } else {
        body == "0" || (!body.starts_with('0') && body.bytes().all(|b| b.is_ascii_digit()))
    }
}

pub fn is_numeric_mysql_type(data_type: &str) -> bool {
    matches!(
        data_type.trim().to_ascii_lowercase().as_str(),
        "tinyint"
            | "smallint"
            | "mediumint"
            | "int"
            | "integer"
            | "bigint"
            | "decimal"
            | "numeric"
            | "float"
            | "double"
            | "real"
            | "year"
    )
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TableCellInput {
    pub is_null: bool,
    pub value: String,
}

pub fn format_sql_value_literal(
    cell: &TableCellInput,
    data_type: Option<&str>,
) -> Result<String, String> {
    if cell.is_null {
        return Ok("NULL".to_string());
    }
    let dt = data_type.unwrap_or("").trim().to_ascii_lowercase();
    if dt == "bit" {
        let trimmed = cell.value.trim();
        if trimmed == "0" || trimmed == "1" {
            return Ok(trimmed.to_string());
        }
        return Err("BIT 类型仅支持 0、1 或 NULL".to_string());
    }
    if is_numeric_mysql_type(&dt) {
        let trimmed = cell.value.trim();
        if is_strict_sql_number(trimmed) {
            return Ok(trimmed.to_string());
        }
        if dt == "tinyint" && (trimmed.eq_ignore_ascii_case("true") || trimmed.eq_ignore_ascii_case("false")) {
            return Ok(if trimmed.eq_ignore_ascii_case("true") { "1" } else { "0" }.to_string());
        }
        return Err(format!("数值列（{}）不支持非法字面量 `{}`", dt, cell.value));
    }
    Ok(escape_mysql_string_literal(&cell.value))
}

pub(crate) fn validate_single_statement_with_sqlparser(sql: &str) -> Result<(), String> {
    let dialect = MySqlDialect {};
    let tokens = sqlparser::tokenizer::Tokenizer::new(&dialect, sql)
        .tokenize_with_location()
        .map_err(|e| format!("生成的 SQL 词法校验失败：{} -> {}", e.message, sql))?;
    if tokens
        .iter()
        .any(|t| matches!(t.token, sqlparser::tokenizer::Token::SemiColon))
    {
        return Err(format!("生成的 SQL 包含多余分号，已被拦截：{}", sql));
    }

    // sqlparser 0.52 的 MySqlDialect 对 MySQL 扩展的 UPDATE/DELETE ... LIMIT 1 与 ALTER COLUMN CHARACTER SET/COLLATE 支持有限；
    // 对 DML 剥离尾部 LIMIT 1 后走完整 Parser::parse_sql AST 校验；对 DDL 在上述零分号词法校验之上做按需 AST 校验。
    let normalized_for_ast = sql
        .trim_end()
        .strip_suffix("LIMIT 1")
        .unwrap_or(sql)
        .trim_end();
    let upper = normalized_for_ast.to_ascii_uppercase();
    if upper.starts_with("ALTER ") || upper.starts_with("CREATE ") {
        if let Ok(stmts) = Parser::parse_sql(&dialect, normalized_for_ast) {
            if stmts.len() != 1 {
                return Err(format!("生成的 DDL 存在多语句风险：{}", sql));
            }
        }
        return Ok(());
    }

    let stmts = Parser::parse_sql(&dialect, normalized_for_ast)
        .map_err(|e| format!("生成的 SQL 未通过语法校验：{} -> {}", e, sql))?;
    if stmts.len() != 1 {
        return Err(format!("生成的 SQL 存在多语句风险：{}", sql));
    }
    Ok(())
}

pub fn validate_where_clause(where_clause: &str) -> Result<String, String> {
    let trimmed = where_clause.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    let stripped = trimmed
        .strip_prefix("WHERE")
        .or_else(|| trimmed.strip_prefix("where"))
        .map(|s| s.trim())
        .filter(|_| trimmed.len() > 5 && trimmed.as_bytes()[5].is_ascii_whitespace())
        .unwrap_or(trimmed);
    if stripped.is_empty() {
        return Err("WHERE 筛选条件不能为空".to_string());
    }
    let probe = format!("SELECT 1 FROM `_cuesql_probe` WHERE {}", stripped);
    let dialect = MySqlDialect {};
    let stmts = Parser::parse_sql(&dialect, &probe)
        .map_err(|e| format!("WHERE 条件语法无效：{}", e))?;
    if stmts.len() != 1 {
        return Err("WHERE 条件包含多条语句，已被安全拦截。".to_string());
    }
    if !matches!(stmts.first(), Some(Statement::Query(_))) {
        return Err("WHERE 条件只能是合法查询表达式。".to_string());
    }
    Ok(stripped.to_string())
}

/* ==================== 2. 表数据浏览安全门禁与 CRUD SQL 生成 ==================== */

pub fn resolve_row_key_columns(
    columns: &[ColumnMeta],
    indexes: &[IndexMeta],
    table_type: &str,
) -> Result<Vec<String>, String> {
    if table_type.to_ascii_uppercase().contains("VIEW") {
        return Err("视图（VIEW）不可直接编辑数据，已锁定为只读".to_string());
    }

    let col_map: HashMap<&str, &ColumnMeta> = columns.iter().map(|c| (c.name.as_str(), c)).collect();

    // 1. 优先选择 PRIMARY KEY（支持单列与联合主键，按 SEQ_IN_INDEX 排序）
    let mut pk_entries: Vec<&IndexMeta> = indexes
        .iter()
        .filter(|i| i.index_name.eq_ignore_ascii_case("PRIMARY"))
        .collect();
    pk_entries.sort_by_key(|i| i.seq_in_index);
    if !pk_entries.is_empty() {
        return Ok(pk_entries.into_iter().map(|i| i.column_name.clone()).collect());
    }

    // 2. 兜底从 COLUMN_KEY == 'PRI' 提取
    let pri_cols: Vec<String> = columns
        .iter()
        .filter(|c| c.column_key.eq_ignore_ascii_case("PRI"))
        .map(|c| c.name.clone())
        .collect();
    if !pri_cols.is_empty() {
        return Ok(pri_cols);
    }

    // 3. 若无主键，检查是否存在所有列均 NOT NULL 的唯一索引
    let mut uk_groups: BTreeMap<&str, Vec<&IndexMeta>> = BTreeMap::new();
    for idx in indexes {
        if !idx.non_unique && !idx.index_name.eq_ignore_ascii_case("PRIMARY") {
            uk_groups.entry(idx.index_name.as_str()).or_default().push(idx);
        }
    }
    for (_, mut members) in uk_groups {
        members.sort_by_key(|m| m.seq_in_index);
        let all_not_null = !members.is_empty()
            && members.iter().all(|m| {
                col_map
                    .get(m.column_name.as_str())
                    .is_some_and(|cm| !cm.is_nullable)
            });
        if all_not_null {
            return Ok(members.into_iter().map(|m| m.column_name.clone()).collect());
        }
    }

    Err("该表无主键且无 NOT NULL 唯一键，为防误改多行数据，已强制锁定只读".to_string())
}

pub fn is_column_inline_editable(col: &ColumnMeta) -> (bool, Option<String>) {
    let extra_upper = col.extra.to_ascii_uppercase();
    if extra_upper.contains("GENERATED") {
        return (false, Some("生成列（GENERATED）禁止行内直改".to_string()));
    }
    let dt = col.data_type.trim().to_ascii_lowercase();
    if matches!(
        dt.as_str(),
        "blob"
            | "tinyblob"
            | "mediumblob"
            | "longblob"
            | "binary"
            | "varbinary"
            | "bit"
            | "geometry"
            | "point"
            | "linestring"
            | "polygon"
            | "multipoint"
            | "multilinestring"
            | "multipolygon"
            | "geometrycollection"
    ) {
        return (false, Some("BLOB / 二进制 / 空间列禁止行内直改".to_string()));
    }
    (true, None)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseTableRequest {
    pub database: String,
    pub table: String,
    pub page: usize,
    pub page_size: usize,
    pub sort_col: Option<String>,
    pub sort_dir: Option<String>, // "ASC" | "DESC"
    pub where_clause: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseColumnInfo {
    pub name: String,
    pub type_name: String,
    pub data_type: String,
    pub column_type: String,
    pub is_nullable: bool,
    pub is_pk: bool,
    pub is_auto_increment: bool,
    pub is_generated: bool,
    pub editable: bool,
    pub readonly_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseTableResult {
    pub database: String,
    pub table: String,
    pub columns: Vec<BrowseColumnInfo>,
    pub rows: Vec<Vec<CellValue>>,
    pub cell_truncated: Vec<Vec<bool>>,
    pub page: usize,
    pub page_size: usize,
    pub has_more: bool,
    pub estimated_rows: u64,
    pub row_key_columns: Vec<String>,
    pub editable: bool,
    pub readonly_reason: Option<String>,
    pub elapsed_ms: u128,
    pub executed_sql: String,
    pub safety_state: SessionSafetyState,
}

#[tauri::command]
pub async fn browse_table_rows(
    state: State<'_, DbManagerState>,
    req: BrowseTableRequest,
) -> Result<BrowseTableResult, String> {
    let meta = state
        .runtime_meta
        .read()
        .await
        .clone()
        .ok_or_else(|| "当前未连接 MySQL 数据库".to_string())?;

    let page_size = req.page_size.clamp(10, 500);
    let offset = req.page.saturating_mul(page_size);

    let mut conn = Conn::new(meta.opts.clone()).await.map_err(|e| {
        translate_connection_error(
            &e,
            &meta.info.host,
            meta.info.port,
            &meta.info.user,
            Some(&req.database),
        )
    })?;

    let browse_conn_id: u64 = conn
        .query_first("SELECT CONNECTION_ID()")
        .await
        .ok()
        .flatten()
        .unwrap_or(0);
    state.active_browse_conn_id.store(browse_conn_id, Ordering::SeqCst);
    let _guard = BrowseConnGuard(state.active_browse_conn_id.clone());

    let structure = fetch_table_structure_on_conn(&mut conn, &req.database, &req.table).await?;
    let table_type = structure
        .table_info
        .as_ref()
        .map(|t| t.table_type.as_str())
        .unwrap_or("BASE TABLE");
    let estimated_rows = structure
        .table_info
        .as_ref()
        .map(|t| t.table_rows)
        .unwrap_or(0);

    let key_res = resolve_row_key_columns(&structure.columns, &structure.indexes, table_type);
    let (row_key_columns, table_editable, table_ro_reason) = match key_res {
        Ok(keys) => (keys, true, None),
        Err(reason) => (Vec::new(), false, Some(reason)),
    };

    let db_ident = escape_mysql_ident(&req.database);
    let tbl_ident = escape_mysql_ident(&req.table);

    let where_sql = if let Some(ref raw_w) = req.where_clause {
        let valid = validate_where_clause(raw_w)?;
        if valid.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", valid)
        }
    } else {
        String::new()
    };

    let order_sql = if let Some(ref sc) = req.sort_col {
        let trimmed = sc.trim();
        if trimmed.is_empty() {
            String::new()
        } else {
            if !structure.columns.iter().any(|c| c.name == trimmed) {
                return Err(format!("排序列 `{}` 不存在于表结构中", trimmed));
            }
            let dir = if req
                .sort_dir
                .as_deref()
                .is_some_and(|d| d.eq_ignore_ascii_case("DESC"))
            {
                "DESC"
            } else {
                "ASC"
            };
            format!(" ORDER BY {} {}", escape_mysql_ident(trimmed), dir)
        }
    } else {
        String::new()
    };

    let sql = format!(
        "SELECT * FROM {}.{}{}{} LIMIT {} OFFSET {}",
        db_ident,
        tbl_ident,
        where_sql,
        order_sql,
        page_size + 1,
        offset
    );

    let started = Instant::now();
    let mut result = conn.query_iter(&sql).await.map_err(|e| {
        let me = map_mysql_error(e);
        diagnose_mysql_error_with_code(
            me.code,
            &me.raw_error,
            &sql,
            &Default::default(),
            Some(&req.database),
        )
        .explanation
    })?;

    let cols_meta: Vec<Column> = result.columns_ref().to_vec();
    let mut rows: Vec<Vec<CellValue>> = Vec::with_capacity(page_size);
    let mut cell_truncated: Vec<Vec<bool>> = Vec::with_capacity(page_size);
    let mut has_more = false;

    while let Some(row) = result.next().await.map_err(|e| e.to_string())? {
        if rows.len() >= page_size {
            has_more = true;
            break;
        }
        let mut decoded = decode_row(row, &cols_meta);
        let mut trunc_row = vec![false; decoded.len()];
        for (idx, cell) in decoded.iter_mut().enumerate() {
            if cell.kind == "text" && cell.value.chars().count() > INLINE_TEXT_LIMIT_CHARS {
                cell.value = cell.value.chars().take(INLINE_TEXT_LIMIT_CHARS).collect();
                trunc_row[idx] = true;
            }
        }
        rows.push(decoded);
        cell_truncated.push(trunc_row);
    }
    let _ = result.drop_result().await;
    let _ = conn.disconnect().await;

    let pk_set: HashSet<&str> = row_key_columns.iter().map(|s| s.as_str()).collect();
    let col_meta_map: HashMap<&str, &ColumnMeta> =
        structure.columns.iter().map(|c| (c.name.as_str(), c)).collect();

    let browse_cols: Vec<BrowseColumnInfo> = cols_meta
        .iter()
        .map(|col| {
            let name = col.name_str().into_owned();
            let type_name = format_column_type(col);
            if let Some(cm) = col_meta_map.get(name.as_str()) {
                let (col_edit, col_reason) = is_column_inline_editable(cm);
                let is_auto = cm.extra.to_ascii_uppercase().contains("AUTO_INCREMENT");
                let is_gen = cm.extra.to_ascii_uppercase().contains("GENERATED");
                BrowseColumnInfo {
                    name: cm.name.clone(),
                    type_name,
                    data_type: cm.data_type.clone(),
                    column_type: cm.column_type.clone(),
                    is_nullable: cm.is_nullable,
                    is_pk: pk_set.contains(cm.name.as_str()),
                    is_auto_increment: is_auto,
                    is_generated: is_gen,
                    editable: table_editable && col_edit,
                    readonly_reason: if !table_editable {
                        table_ro_reason.clone()
                    } else {
                        col_reason
                    },
                }
            } else {
                BrowseColumnInfo {
                    name,
                    type_name: type_name.clone(),
                    data_type: type_name,
                    column_type: String::new(),
                    is_nullable: true,
                    is_pk: false,
                    is_auto_increment: false,
                    is_generated: false,
                    editable: false,
                    readonly_reason: Some("未匹配到字段元数据".to_string()),
                }
            }
        })
        .collect();

    let safety_state = state.snapshot_safety().await;
    Ok(BrowseTableResult {
        database: req.database,
        table: req.table,
        columns: browse_cols,
        rows,
        cell_truncated,
        page: req.page,
        page_size,
        has_more,
        estimated_rows,
        row_key_columns,
        editable: table_editable,
        readonly_reason: table_ro_reason,
        elapsed_ms: started.elapsed().as_millis(),
        executed_sql: sql,
        safety_state,
    })
}

#[tauri::command]
pub async fn count_table_rows(
    state: State<'_, DbManagerState>,
    database: String,
    table: String,
    where_clause: Option<String>,
) -> Result<u64, String> {
    let meta = state
        .runtime_meta
        .read()
        .await
        .clone()
        .ok_or_else(|| "当前未连接 MySQL 数据库".to_string())?;

    let where_sql = if let Some(ref raw_w) = where_clause {
        let valid = validate_where_clause(raw_w)?;
        if valid.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", valid)
        }
    } else {
        String::new()
    };

    let sql = format!(
        "SELECT COUNT(*) FROM {}.{}{}",
        escape_mysql_ident(&database),
        escape_mysql_ident(&table),
        where_sql
    );

    let mut conn = Conn::new(meta.opts.clone()).await.map_err(|e| {
        translate_connection_error(
            &e,
            &meta.info.host,
            meta.info.port,
            &meta.info.user,
            Some(&database),
        )
    })?;
    let browse_conn_id: u64 = conn
        .query_first("SELECT CONNECTION_ID()")
        .await
        .ok()
        .flatten()
        .unwrap_or(0);
    state.active_browse_conn_id.store(browse_conn_id, Ordering::SeqCst);
    let _guard = BrowseConnGuard(state.active_browse_conn_id.clone());

    let val: Option<Value> = conn
        .query_first(&sql)
        .await
        .map_err(|e| format!("精确统计行数失败：{}", e))?;
    let _ = conn.disconnect().await;

    Ok(val.as_ref().and_then(value_to_u64).unwrap_or(0))
}

#[tauri::command]
pub async fn fetch_full_cell_value(
    state: State<'_, DbManagerState>,
    database: String,
    table: String,
    pk: HashMap<String, TableCellInput>,
    column: String,
) -> Result<CellValue, String> {
    if pk.is_empty() {
        return Err("缺少主键定位条件，无法读取完整单元格内容".to_string());
    }
    let meta = state
        .runtime_meta
        .read()
        .await
        .clone()
        .ok_or_else(|| "当前未连接 MySQL 数据库".to_string())?;

    let mut conn = Conn::new(meta.opts).await.map_err(|e| e.to_string())?;
    let structure = fetch_table_structure_on_conn(&mut conn, &database, &table).await?;
    let col_map: HashMap<&str, &ColumnMeta> =
        structure.columns.iter().map(|c| (c.name.as_str(), c)).collect();
    if !col_map.contains_key(column.as_str()) {
        return Err(format!("列 `{}` 不存在", column));
    }

    let where_clause = build_pk_where_clause(&pk, &col_map)?;
    let sql = format!(
        "SELECT {} FROM {}.{} WHERE {} LIMIT 1",
        escape_mysql_ident(&column),
        escape_mysql_ident(&database),
        escape_mysql_ident(&table),
        where_clause
    );
    let mut res = conn.query_iter(&sql).await.map_err(|e| e.to_string())?;
    let cols = res.columns_ref().to_vec();
    let cell = if let Some(mut row) = res.next().await.map_err(|e| e.to_string())? {
        let val = row.take::<Value, usize>(0).unwrap_or(Value::NULL);
        cols.first()
            .map(|c| convert_mysql_value(val, c))
            .unwrap_or(CellValue {
                kind: "null".to_string(),
                value: "NULL".to_string(),
            })
    } else {
        return Err("未找到目标行记录（可能已被其他会话修改或删除）".to_string());
    };
    let _ = res.drop_result().await;
    let _ = conn.disconnect().await;
    Ok(cell)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RowUpdateInput {
    pub pk: HashMap<String, TableCellInput>,
    pub changes: HashMap<String, TableCellInput>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableMutationRequest {
    pub database: String,
    pub table: String,
    #[serde(default)]
    pub inserts: Vec<HashMap<String, TableCellInput>>,
    #[serde(default)]
    pub updates: Vec<RowUpdateInput>,
    #[serde(default)]
    pub deletes: Vec<HashMap<String, TableCellInput>>,
    pub confirm_dangerous: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MutationPreviewOutcome {
    pub sqls: Vec<String>,
    pub combined_sql: String,
    pub statement_count: usize,
    pub has_deletes: bool,
    pub safety_state: SessionSafetyState,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyMutationOutcome {
    pub status: String, // "ok" | "needs_danger_confirm"
    pub preview_sql: String,
    pub executed_count: usize,
    pub total_affected_rows: u64,
    pub safety_state: SessionSafetyState,
    pub message: String,
}

fn build_pk_where_clause(
    pk: &HashMap<String, TableCellInput>,
    col_map: &HashMap<&str, &ColumnMeta>,
) -> Result<String, String> {
    if pk.is_empty() {
        return Err("行定位条件（主键 / NOT NULL 唯一键）不能为空".to_string());
    }
    let mut keys: Vec<&String> = pk.keys().collect();
    keys.sort();
    let mut parts = Vec::with_capacity(keys.len());
    for k in keys {
        let Some(cm) = col_map.get(k.as_str()) else {
            return Err(format!("定位列 `{}` 不存在于表结构中", k));
        };
        let input = &pk[k];
        if input.is_null {
            parts.push(format!("{} IS NULL", escape_mysql_ident(k)));
        } else {
            let lit = format_sql_value_literal(input, Some(&cm.data_type))?;
            parts.push(format!("{} = {}", escape_mysql_ident(k), lit));
        }
    }
    Ok(parts.join(" AND "))
}

pub fn generate_mutation_sqls(
    req: &TableMutationRequest,
    columns: &[ColumnMeta],
    indexes: &[IndexMeta],
    table_type: &str,
) -> Result<Vec<String>, String> {
    if req.database.trim().is_empty() || req.table.trim().is_empty() {
        return Err("缺少目标库名或表名".to_string());
    }
    let col_map: HashMap<&str, &ColumnMeta> = columns.iter().map(|c| (c.name.as_str(), c)).collect();
    let db_tbl = format!(
        "{}.{}",
        escape_mysql_ident(&req.database),
        escape_mysql_ident(&req.table)
    );
    let mut sqls = Vec::new();

    if !req.updates.is_empty() || !req.deletes.is_empty() {
        let row_keys = resolve_row_key_columns(columns, indexes, table_type)?;
        let required_keys: HashSet<&str> = row_keys.iter().map(|s| s.as_str()).collect();

        for upd in &req.updates {
            if upd.changes.is_empty() {
                continue;
            }
            for req_k in &required_keys {
                if !upd.pk.contains_key(*req_k) {
                    return Err(format!("缺少行主键 `{}`，禁止生成 UPDATE", req_k));
                }
            }
            let mut change_cols: Vec<&String> = upd.changes.keys().collect();
            change_cols.sort();
            let mut set_parts = Vec::with_capacity(change_cols.len());
            for col_name in change_cols {
                let cm = col_map
                    .get(col_name.as_str())
                    .ok_or_else(|| format!("目标字段 `{}` 不存在", col_name))?;
                let (editable, reason) = is_column_inline_editable(cm);
                if !editable {
                    return Err(reason.unwrap_or_else(|| format!("字段 `{}` 禁止直改", col_name)));
                }
                let lit = format_sql_value_literal(&upd.changes[col_name], Some(&cm.data_type))?;
                set_parts.push(format!("{} = {}", escape_mysql_ident(col_name), lit));
            }
            let where_sql = build_pk_where_clause(&upd.pk, &col_map)?;
            let stmt = format!("UPDATE {} SET {} WHERE {} LIMIT 1", db_tbl, set_parts.join(", "), where_sql);
            validate_single_statement_with_sqlparser(&stmt)?;
            sqls.push(stmt);
        }

        for del_pk in &req.deletes {
            for req_k in &required_keys {
                if !del_pk.contains_key(*req_k) {
                    return Err(format!("缺少行主键 `{}`，禁止生成 DELETE", req_k));
                }
            }
            let where_sql = build_pk_where_clause(del_pk, &col_map)?;
            let stmt = format!("DELETE FROM {} WHERE {} LIMIT 1", db_tbl, where_sql);
            validate_single_statement_with_sqlparser(&stmt)?;
            sqls.push(stmt);
        }
    }

    // INSERT 允许新增行（但视图与生成列均拦截）
    if !req.inserts.is_empty() {
        if table_type.to_ascii_uppercase().contains("VIEW") {
            return Err("视图（VIEW）不可直接插入数据".to_string());
        }
        for row_map in &req.inserts {
            if row_map.is_empty() {
                return Err("新增行不能没有任何字段值".to_string());
            }
            let mut col_names: Vec<&String> = row_map.keys().collect();
            col_names.sort();
            let mut idents = Vec::with_capacity(col_names.len());
            let mut vals = Vec::with_capacity(col_names.len());
            for cname in col_names {
                let cm = col_map
                    .get(cname.as_str())
                    .ok_or_else(|| format!("字段 `{}` 不存在", cname))?;
                if cm.extra.to_ascii_uppercase().contains("GENERATED") {
                    return Err(format!("生成列 `{}` 不可显式插入值", cname));
                }
                let lit = format_sql_value_literal(&row_map[cname], Some(&cm.data_type))?;
                idents.push(escape_mysql_ident(cname));
                vals.push(lit);
            }
            let stmt = format!(
                "INSERT INTO {} ({}) VALUES ({})",
                db_tbl,
                idents.join(", "),
                vals.join(", ")
            );
            validate_single_statement_with_sqlparser(&stmt)?;
            sqls.push(stmt);
        }
    }

    Ok(sqls)
}

async fn generate_mutation_sqls_live(
    state: &DbManagerState,
    req: &TableMutationRequest,
) -> Result<Vec<String>, String> {
    let meta = state
        .runtime_meta
        .read()
        .await
        .clone()
        .ok_or_else(|| "当前未连接 MySQL 数据库".to_string())?;
    let mut conn = Conn::new(meta.opts).await.map_err(|e| e.to_string())?;
    let structure = fetch_table_structure_on_conn(&mut conn, &req.database, &req.table).await?;
    let _ = conn.disconnect().await;
    let tbl_type = structure
        .table_info
        .as_ref()
        .map(|t| t.table_type.as_str())
        .unwrap_or("BASE TABLE");
    generate_mutation_sqls(req, &structure.columns, &structure.indexes, tbl_type)
}

#[tauri::command]
pub async fn preview_table_mutations(
    state: State<'_, DbManagerState>,
    req: TableMutationRequest,
) -> Result<MutationPreviewOutcome, String> {
    let sqls = generate_mutation_sqls_live(&state, &req).await?;
    let combined_sql = sqls
        .iter()
        .map(|s| format!("{};", s))
        .collect::<Vec<_>>()
        .join("\n");
    Ok(MutationPreviewOutcome {
        statement_count: sqls.len(),
        has_deletes: !req.deletes.is_empty(),
        sqls,
        combined_sql,
        safety_state: state.snapshot_safety().await,
    })
}

#[tauri::command]
pub async fn apply_table_mutations(
    state: State<'_, DbManagerState>,
    req: TableMutationRequest,
) -> Result<ApplyMutationOutcome, String> {
    let safety = state.snapshot_safety().await;
    if safety.mode == ExecutionMode::ReadOnly {
        return Err("只读模式保护：已拦截表数据增删改提交，请先切换至「正常」或「沙盒」模式。".to_string());
    }

    let sqls = generate_mutation_sqls_live(&state, &req).await?;
    if sqls.is_empty() {
        return Err("当前没有需要提交的更改".to_string());
    }
    let preview_sql = sqls
        .iter()
        .map(|s| format!("{};", s))
        .collect::<Vec<_>>()
        .join("\n");

    let needs_confirm = safety.mode == ExecutionMode::Normal
        && (!req.deletes.is_empty() || sqls.len() > 1)
        && !req.confirm_dangerous.unwrap_or(false);
    if needs_confirm {
        return Ok(ApplyMutationOutcome {
            status: "needs_danger_confirm".to_string(),
            preview_sql,
            executed_count: 0,
            total_affected_rows: 0,
            safety_state: safety,
            message: "包含删行或批量改动，请确认预览 SQL 后执行。".to_string(),
        });
    }

    let plan: Vec<(String, PolicyEffect, Option<u32>)> = sqls
        .iter()
        .map(|s| {
            let eff = if safety.mode == ExecutionMode::Sandbox {
                PolicyEffect::MarkDirty
            } else {
                PolicyEffect::None
            };
            (s.clone(), eff, None)
        })
        .collect();

    let (last_res, _, err_opt) = run_plan_internal(&state, &plan, 100).await?;
    if let Some((_, exec_err)) = err_opt {
        return Err(exec_err.raw_error);
    }

    let next_safety = state.snapshot_safety().await;
    let total_affected = last_res.map(|r| r.affected_rows).unwrap_or(0);
    let msg = if safety.mode == ExecutionMode::Sandbox {
        format!(
            "已写入沙盒事务（{} 条语句，尚未最终 COMMIT；可在顶部提交或回滚）",
            sqls.len()
        )
    } else {
        format!("已成功执行 {} 条表数据修改语句", sqls.len())
    };
    Ok(ApplyMutationOutcome {
        status: "ok".to_string(),
        preview_sql,
        executed_count: sqls.len(),
        total_affected_rows: total_affected,
        safety_state: next_safety,
        message: msg,
    })
}

