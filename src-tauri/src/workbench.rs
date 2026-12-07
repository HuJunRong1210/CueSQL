use crate::analyzer::analyze_statement;
use crate::db_manager::{
    check_ddl_operation_allowed, convert_mysql_value, decode_row, escape_mysql_ident,
    evaluate_statement_policy, fetch_database_tables_on_conn, fetch_table_structure_on_conn,
    format_column_type, map_mysql_error, run_plan_internal, value_to_u64, CellValue, ColumnMeta,
    DbManagerState, ExecuteOutcome, ExecutionMode, IndexMeta, PolicyCheckResult, PolicyEffect,
    SessionSafetyState, TableObjectMeta,
};
use crate::error_doctor::{diagnose_mysql_error_with_code, translate_connection_error};
use mysql_async::prelude::Queryable;
use mysql_async::{Column, Conn, Value};
use rand::Rng;
use serde::{Deserialize, Serialize};
use sqlparser::ast::Statement;
use sqlparser::dialect::MySqlDialect;
use sqlparser::parser::Parser;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;
use tauri::{AppHandle, Emitter, State};

const INLINE_TEXT_LIMIT_CHARS: usize = 2000;

struct BrowseConnGuard(Arc<AtomicU64>);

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

fn validate_single_statement_with_sqlparser(sql: &str) -> Result<(), String> {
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

/* ==================== 3. 可视化表设计器与全量属性 Diff DDL ==================== */

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TableDesignColumnSpec {
    pub orig_name: Option<String>,
    pub name: String,
    pub column_type: String,
    pub is_nullable: bool,
    pub default_mode: String, // "NONE" | "NULL" | "LITERAL" | "EXPRESSION"
    pub default_value: String,
    pub auto_increment: bool,
    pub is_pk: bool,
    #[serde(default)]
    pub comment: String,
    #[serde(default)]
    pub charset: Option<String>,
    #[serde(default)]
    pub collation: Option<String>,
    #[serde(default)]
    pub extra: String,
    #[serde(default)]
    pub is_generated: bool,
    #[serde(default)]
    pub deleted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TableDesignIndexSpec {
    pub orig_name: Option<String>,
    pub name: String,
    pub index_type: String, // "INDEX" | "UNIQUE" | "FULLTEXT"
    pub columns: Vec<String>,
    #[serde(default)]
    pub deleted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableDesignSnapshot {
    pub database: String,
    pub table: String,
    pub engine: String,
    pub collation: String,
    pub comment: String,
    pub columns: Vec<TableDesignColumnSpec>,
    pub indexes: Vec<TableDesignIndexSpec>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableDesignDiffRequest {
    pub database: String,
    pub table: String,
    pub is_new: bool,
    pub engine: String,
    pub collation: String,
    pub comment: String,
    pub columns: Vec<TableDesignColumnSpec>,
    pub indexes: Vec<TableDesignIndexSpec>,
    #[serde(default)]
    pub orig_columns: Vec<TableDesignColumnSpec>,
    #[serde(default)]
    pub orig_indexes: Vec<TableDesignIndexSpec>,
    #[serde(default)]
    pub orig_comment: String,
    #[serde(default)]
    pub orig_engine: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableDesignSqlPreview {
    pub statements: Vec<String>,
    pub preview_sql: String,
    pub has_destructive_drop: bool,
    pub safety_state: SessionSafetyState,
}

fn column_meta_to_design_spec(cm: &ColumnMeta, pk_names: &HashSet<&str>) -> TableDesignColumnSpec {
    let extra_upper = cm.extra.to_ascii_uppercase();
    let auto_increment = extra_upper.contains("AUTO_INCREMENT");
    let is_generated = extra_upper.contains("GENERATED");
    let is_pk = pk_names.contains(cm.name.as_str()) || cm.column_key.eq_ignore_ascii_case("PRI");

    let (default_mode, default_value) = match &cm.column_default {
        None => ("NONE".to_string(), String::new()),
        Some(raw) => {
            let trimmed = raw.trim();
            if extra_upper.contains("DEFAULT_GENERATED")
                || trimmed.eq_ignore_ascii_case("CURRENT_TIMESTAMP")
                || trimmed.to_ascii_uppercase().starts_with("CURRENT_TIMESTAMP(")
            {
                ("EXPRESSION".to_string(), trimmed.to_string())
            } else {
                ("LITERAL".to_string(), raw.clone())
            }
        }
    };

    TableDesignColumnSpec {
        orig_name: Some(cm.name.clone()),
        name: cm.name.clone(),
        column_type: cm.column_type.clone(),
        is_nullable: cm.is_nullable,
        default_mode,
        default_value,
        auto_increment,
        is_pk,
        comment: cm.column_comment.clone(),
        charset: cm.character_set.clone(),
        collation: cm.collation.clone(),
        extra: cm.extra.clone(),
        is_generated,
        deleted: false,
    }
}

fn index_metas_to_design_specs(indexes: &[IndexMeta]) -> Vec<TableDesignIndexSpec> {
    let mut grouped: BTreeMap<String, Vec<&IndexMeta>> = BTreeMap::new();
    for idx in indexes {
        if idx.index_name.eq_ignore_ascii_case("PRIMARY") {
            continue;
        }
        grouped.entry(idx.index_name.clone()).or_default().push(idx);
    }
    let mut out = Vec::with_capacity(grouped.len());
    for (name, mut members) in grouped {
        members.sort_by_key(|m| m.seq_in_index);
        let first = members[0];
        let index_type = if first.index_type.eq_ignore_ascii_case("FULLTEXT") {
            "FULLTEXT"
        } else if !first.non_unique {
            "UNIQUE"
        } else {
            "INDEX"
        };
        out.push(TableDesignIndexSpec {
            orig_name: Some(name.clone()),
            name,
            index_type: index_type.to_string(),
            columns: members.into_iter().map(|m| m.column_name.clone()).collect(),
            deleted: false,
        });
    }
    out
}

fn validate_safe_ident_or_type(raw: &str, label: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(format!("{}不能为空", label));
    }
    if trimmed.contains(';') {
        return Err(format!("{}不能包含分号 `;`", label));
    }
    Ok(trimmed.to_string())
}

fn infer_base_data_type_from_column_type(column_type: &str) -> &str {
    column_type
        .split(['(', ' '])
        .next()
        .unwrap_or(column_type)
        .trim()
}

/// 基于全量字段属性拼接完整的 MySQL 列定义子句（MODIFY/CHANGE COLUMN 时必须保留全量属性防静默清零）
pub fn build_full_column_clause(col: &TableDesignColumnSpec) -> Result<String, String> {
    let col_name = col.name.trim();
    if col_name.is_empty() {
        return Err("字段名称不能为空".to_string());
    }
    let col_type = validate_safe_ident_or_type(&col.column_type, "字段类型")?;
    let mut parts = vec![escape_mysql_ident(col_name), col_type.clone()];

    if let Some(ref cs) = col.charset {
        let cs_clean = cs.trim();
        if !cs_clean.is_empty()
            && cs_clean
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_')
        {
            parts.push(format!("CHARACTER SET {}", cs_clean));
        }
    }
    if let Some(ref coll) = col.collation {
        let coll_clean = coll.trim();
        if !coll_clean.is_empty()
            && coll_clean
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_')
        {
            parts.push(format!("COLLATE {}", coll_clean));
        }
    }

    parts.push(if col.is_nullable && !col.is_pk && !col.auto_increment {
        "NULL".to_string()
    } else {
        "NOT NULL".to_string()
    });

    let base_dt = infer_base_data_type_from_column_type(&col_type);
    if !col.auto_increment {
        match col.default_mode.to_ascii_uppercase().as_str() {
            "NULL" => {
                if col.is_nullable && !col.is_pk {
                    parts.push("DEFAULT NULL".to_string());
                }
            }
            "EXPRESSION" => {
                let expr = validate_safe_ident_or_type(&col.default_value, "默认表达式")?;
                parts.push(format!("DEFAULT {}", expr));
            }
            "LITERAL" => {
                if is_numeric_mysql_type(base_dt) && is_strict_sql_number(&col.default_value) {
                    parts.push(format!("DEFAULT {}", col.default_value.trim()));
                } else {
                    parts.push(format!(
                        "DEFAULT {}",
                        escape_mysql_string_literal(&col.default_value)
                    ));
                }
            }
            _ => {}
        }
    } else {
        parts.push("AUTO_INCREMENT".to_string());
    }

    if !col.comment.is_empty() {
        parts.push(format!("COMMENT {}", escape_mysql_string_literal(&col.comment)));
    }

    Ok(parts.join(" "))
}

fn columns_structurally_equal(a: &TableDesignColumnSpec, b: &TableDesignColumnSpec) -> bool {
    a.name.trim() == b.name.trim()
        && a.column_type.trim().eq_ignore_ascii_case(b.column_type.trim())
        && a.is_nullable == b.is_nullable
        && a.default_mode.eq_ignore_ascii_case(&b.default_mode)
        && a.default_value == b.default_value
        && a.auto_increment == b.auto_increment
        && a.comment == b.comment
        && a.charset == b.charset
        && a.collation == b.collation
}

fn index_structurally_equal(a: &TableDesignIndexSpec, b: &TableDesignIndexSpec) -> bool {
    a.name.trim() == b.name.trim()
        && a.index_type.eq_ignore_ascii_case(&b.index_type)
        && a.columns == b.columns
}

/// 纯函数：生成 CREATE TABLE 或全属性保留的 ALTER TABLE DDL（含 sqlparser AST 校验）
pub fn build_table_design_ddl(req: &TableDesignDiffRequest) -> Result<(Vec<String>, bool), String> {
    let db_name = req.database.trim();
    let table_name = req.table.trim();
    if db_name.is_empty() || table_name.is_empty() {
        return Err("数据库名与表名均不能为空".to_string());
    }
    let db_tbl = format!("{}.{}", escape_mysql_ident(db_name), escape_mysql_ident(table_name));
    let mut statements = Vec::new();
    let mut has_destructive_drop = false;

    let active_cols: Vec<&TableDesignColumnSpec> =
        req.columns.iter().filter(|c| !c.deleted).collect();
    if active_cols.is_empty() {
        return Err("表至少需要保留一个有效字段".to_string());
    }

    if req.is_new {
        let mut defs = Vec::new();
        let mut pk_cols = Vec::new();
        for col in &active_cols {
            defs.push(format!("  {}", build_full_column_clause(col)?));
            if col.is_pk {
                pk_cols.push(escape_mysql_ident(col.name.trim()));
            }
        }
        if !pk_cols.is_empty() {
            defs.push(format!("  PRIMARY KEY ({})", pk_cols.join(", ")));
        }
        for idx in req.indexes.iter().filter(|i| !i.deleted && !i.columns.is_empty()) {
            let idx_name = escape_mysql_ident(idx.name.trim());
            let cols_sql = idx
                .columns
                .iter()
                .map(|c| escape_mysql_ident(c.trim()))
                .collect::<Vec<_>>()
                .join(", ");
            let kind_kw = match idx.index_type.to_ascii_uppercase().as_str() {
                "UNIQUE" => "UNIQUE INDEX",
                "FULLTEXT" => "FULLTEXT INDEX",
                _ => "INDEX",
            };
            defs.push(format!("  {} {} ({})", kind_kw, idx_name, cols_sql));
        }

        let engine = if req.engine.trim().is_empty() {
            "InnoDB"
        } else {
            req.engine.trim()
        };
        let mut opts = format!("ENGINE={}", engine);
        if !req.collation.trim().is_empty()
            && req
                .collation
                .trim()
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_')
        {
            opts.push_str(&format!(" COLLATE={}", req.collation.trim()));
        } else {
            opts.push_str(" DEFAULT CHARSET=utf8mb4");
        }
        if !req.comment.trim().is_empty() {
            opts.push_str(&format!(" COMMENT={}", escape_mysql_string_literal(req.comment.trim())));
        }

        let create_sql = format!("CREATE TABLE {} (\n{}\n) {}", db_tbl, defs.join(",\n"), opts);
        validate_single_statement_with_sqlparser(&create_sql)?;
        statements.push(create_sql);
        return Ok((statements, false));
    }

    // 修改已有表：基于后端原始快照精确对比生成 ALTER TABLE 子句
    let orig_col_map: HashMap<&str, &TableDesignColumnSpec> = req
        .orig_columns
        .iter()
        .map(|c| (c.name.as_str(), c))
        .collect();
    let orig_idx_map: HashMap<&str, &TableDesignIndexSpec> = req
        .orig_indexes
        .iter()
        .map(|i| (i.name.as_str(), i))
        .collect();

    let mut alter_ops: Vec<String> = Vec::new();

    // 1. 被删除或被替换的二级索引先删除
    for orig_idx in &req.orig_indexes {
        let still_exists = req.indexes.iter().any(|i| {
            !i.deleted && i.orig_name.as_deref() == Some(orig_idx.name.as_str())
        });
        if !still_exists {
            has_destructive_drop = true;
            alter_ops.push(format!("DROP INDEX {}", escape_mysql_ident(&orig_idx.name)));
        }
    }

    // 2. 删除列
    for orig in &req.orig_columns {
        let kept = active_cols
            .iter()
            .any(|c| c.orig_name.as_deref() == Some(orig.name.as_str()));
        if !kept {
            has_destructive_drop = true;
            alter_ops.push(format!("DROP COLUMN {}", escape_mysql_ident(&orig.name)));
        }
    }

    // 3. 主键变化先检查
    let orig_pks: Vec<&str> = req
        .orig_columns
        .iter()
        .filter(|c| c.is_pk)
        .map(|c| c.name.as_str())
        .collect();
    let next_pks: Vec<String> = active_cols
        .iter()
        .filter(|c| c.is_pk)
        .map(|c| c.name.trim().to_string())
        .collect();
    let orig_pk_renamed: Vec<String> = req
        .orig_columns
        .iter()
        .filter(|c| c.is_pk)
        .filter_map(|orig| {
            active_cols
                .iter()
                .find(|c| c.orig_name.as_deref() == Some(orig.name.as_str()))
                .filter(|c| c.is_pk)
                .map(|c| c.name.trim().to_string())
        })
        .collect();
    let pk_changed = orig_pks.len() != next_pks.len() || orig_pk_renamed != next_pks;
    if pk_changed && !orig_pks.is_empty() {
        alter_ops.push("DROP PRIMARY KEY".to_string());
    }

    // 4. 修改/重命名/新增字段（基于原始元信息全属性输出）
    let mut prev_col_name: Option<String> = None;
    for col in &active_cols {
        if let Some(ref orig_name) = col.orig_name {
            if let Some(orig) = orig_col_map.get(orig_name.as_str()) {
                if !columns_structurally_equal(orig, col) {
                    if orig.is_generated {
                        return Err(format!("生成列 `{}` 暂不支持直接修改属性，建议通过 SQL 执行", orig.name));
                    }
                    // 合并保留原始 charset/collation（若前端未清空且未改）
                    let mut merged = (*col).clone();
                    if merged.charset.is_none() {
                        merged.charset = orig.charset.clone();
                    }
                    if merged.collation.is_none() {
                        merged.collation = orig.collation.clone();
                    }
                    let clause = build_full_column_clause(&merged)?;
                    if orig.name != merged.name.trim() {
                        alter_ops.push(format!(
                            "CHANGE COLUMN {} {}",
                            escape_mysql_ident(&orig.name),
                            clause
                        ));
                    } else {
                        alter_ops.push(format!("MODIFY COLUMN {}", clause));
                    }
                }
            } else {
                let clause = build_full_column_clause(col)?;
                alter_ops.push(format!("MODIFY COLUMN {}", clause));
            }
        } else {
            let clause = build_full_column_clause(col)?;
            let pos_clause = match prev_col_name {
                Some(ref prev) => format!(" AFTER {}", escape_mysql_ident(prev)),
                None => " FIRST".to_string(),
            };
            alter_ops.push(format!("ADD COLUMN {}{}", clause, pos_clause));
        }
        prev_col_name = Some(col.name.trim().to_string());
    }

    if pk_changed && !next_pks.is_empty() {
        let pk_idents = next_pks
            .iter()
            .map(|c| escape_mysql_ident(c))
            .collect::<Vec<_>>()
            .join(", ");
        alter_ops.push(format!("ADD PRIMARY KEY ({})", pk_idents));
    }

    // 5. 新增或变更二级索引
    for idx in req.indexes.iter().filter(|i| !i.deleted && !i.columns.is_empty()) {
        let changed = match idx.orig_name.as_deref().and_then(|n| orig_idx_map.get(n)) {
            Some(orig_idx) => !index_structurally_equal(orig_idx, idx),
            None => true,
        };
        if changed {
            if let Some(ref orig_name) = idx.orig_name {
                if orig_idx_map.contains_key(orig_name.as_str()) {
                    alter_ops.push(format!("DROP INDEX {}", escape_mysql_ident(orig_name)));
                }
            }
            let kind_kw = match idx.index_type.to_ascii_uppercase().as_str() {
                "UNIQUE" => "ADD UNIQUE INDEX",
                "FULLTEXT" => "ADD FULLTEXT INDEX",
                _ => "ADD INDEX",
            };
            let cols_sql = idx
                .columns
                .iter()
                .map(|c| escape_mysql_ident(c.trim()))
                .collect::<Vec<_>>()
                .join(", ");
            alter_ops.push(format!(
                "{} {} ({})",
                kind_kw,
                escape_mysql_ident(idx.name.trim()),
                cols_sql
            ));
        }
    }

    if !req.engine.trim().is_empty() && !req.engine.trim().eq_ignore_ascii_case(req.orig_engine.trim()) {
        alter_ops.push(format!("ENGINE={}", req.engine.trim()));
    }
    if req.comment.trim() != req.orig_comment.trim() {
        alter_ops.push(format!("COMMENT={}", escape_mysql_string_literal(req.comment.trim())));
    }

    if !alter_ops.is_empty() {
        let alter_sql = format!("ALTER TABLE {} {}", db_tbl, alter_ops.join(",\n  "));
        validate_single_statement_with_sqlparser(&alter_sql)?;
        statements.push(alter_sql);
    }

    Ok((statements, has_destructive_drop))
}

#[tauri::command]
pub async fn fetch_table_design(
    state: State<'_, DbManagerState>,
    database: String,
    table: String,
) -> Result<TableDesignSnapshot, String> {
    let meta = state
        .runtime_meta
        .read()
        .await
        .clone()
        .ok_or_else(|| "当前未连接 MySQL 数据库".to_string())?;
    let mut conn = Conn::new(meta.opts).await.map_err(|e| e.to_string())?;
    let structure = fetch_table_structure_on_conn(&mut conn, &database, &table).await?;
    let _ = conn.disconnect().await;

    let pk_names: HashSet<&str> = structure
        .indexes
        .iter()
        .filter(|i| i.index_name.eq_ignore_ascii_case("PRIMARY"))
        .map(|i| i.column_name.as_str())
        .collect();
    let columns: Vec<TableDesignColumnSpec> = structure
        .columns
        .iter()
        .map(|cm| column_meta_to_design_spec(cm, &pk_names))
        .collect();
    let indexes = index_metas_to_design_specs(&structure.indexes);
    let info = structure.table_info.unwrap_or_default();

    Ok(TableDesignSnapshot {
        database,
        table,
        engine: if info.engine.is_empty() {
            "InnoDB".to_string()
        } else {
            info.engine
        },
        collation: info.collation,
        comment: info.comment,
        columns,
        indexes,
    })
}

#[tauri::command]
pub async fn generate_table_design_sql(
    state: State<'_, DbManagerState>,
    req: TableDesignDiffRequest,
) -> Result<TableDesignSqlPreview, String> {
    let (statements, has_destructive_drop) = build_table_design_ddl(&req)?;
    let preview_sql = statements
        .iter()
        .map(|s| format!("{};", s))
        .collect::<Vec<_>>()
        .join("\n\n");
    Ok(TableDesignSqlPreview {
        statements,
        preview_sql,
        has_destructive_drop,
        safety_state: state.snapshot_safety().await,
    })
}

#[tauri::command]
pub async fn execute_table_design(
    app: AppHandle,
    state: State<'_, DbManagerState>,
    req: TableDesignDiffRequest,
    confirm_dangerous: Option<bool>,
) -> Result<ExecuteOutcome, String> {
    let safety = state.snapshot_safety().await;
    check_ddl_operation_allowed(&safety, "表结构设计（DDL）")?;

    let (statements, has_destructive_drop) = build_table_design_ddl(&req)?;
    if statements.is_empty() {
        return Err("表结构未发生变更，无需执行 DDL".to_string());
    }

    if has_destructive_drop && !confirm_dangerous.unwrap_or(false) {
        return Ok(ExecuteOutcome {
            status: "needs_danger_confirm".to_string(),
            result: None,
            diagnosis: None,
            dangerous_warnings: vec![crate::analyzer::DangerousOp {
                kind: "ALTER_DROP".to_string(),
                message: "检测到删列或删索引（DROP COLUMN / DROP INDEX）操作，可能造成数据永久丢失！".to_string(),
            }],
            safety_state: safety,
            sandbox_reconnected: false,
            current_database: None,
        });
    }

    let plan: Vec<(String, PolicyEffect, Option<u32>)> = statements
        .into_iter()
        .map(|s| (s, PolicyEffect::None, None))
        .collect();
    let (res, sandbox_reconnected, err_opt) = run_plan_internal(&state, &plan, 100).await?;
    if let Some((fail_idx, exec_err)) = err_opt {
        let diag = diagnose_mysql_error_with_code(
            exec_err.code,
            &exec_err.raw_error,
            &plan[fail_idx].0,
            &Default::default(),
            Some(&req.database),
        );
        return Ok(ExecuteOutcome {
            status: "diagnosis".to_string(),
            result: None,
            diagnosis: Some(diag),
            dangerous_warnings: Vec::new(),
            safety_state: state.snapshot_safety().await,
            sandbox_reconnected,
            current_database: None,
        });
    }

    // 刷新缓存结构
    if let Some(meta) = state.runtime_meta.read().await.clone() {
        if let Ok(mut conn) = Conn::new(meta.opts).await {
            if let Ok(tbls) = fetch_database_tables_on_conn(&mut conn, &req.database).await {
                let mut cache = state.schema_cache.write().await;
                cache.tables.insert(
                    req.database.clone(),
                    tbls.iter().map(|t| t.name.clone()).collect(),
                );
                cache.table_infos.insert(req.database.clone(), tbls);
                let key = format!("{}.{}", req.database, req.table);
                cache.columns.remove(&key);
                cache.indexes.remove(&key);
            }
            let _ = conn.disconnect().await;
            let snap = state.schema_cache.read().await.clone();
            let _ = app.emit("db://metadata-ready", snap);
        }
    }

    Ok(ExecuteOutcome {
        status: "ok".to_string(),
        result: res,
        diagnosis: None,
        dangerous_warnings: Vec::new(),
        safety_state: state.snapshot_safety().await,
        sandbox_reconnected,
        current_database: Some(req.database),
    })
}

/* ==================== 4. .sql 流式解析（DELIMITER + 遇错策略）与文件对话框 ==================== */

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SplitQuoteState {
    Normal,
    SingleQuote,
    DoubleQuote,
    Backtick,
    LineComment,
    BlockComment,
}

/// 增量流式 .sql 切分状态机：支持跨任意流式缓冲分块、动态 `DELIMITER` 指令、引号与注释内分隔符忽略
pub struct StreamingSqlSplitter {
    delimiter: String,
    buf: String,
    state: SplitQuoteState,
    escaped: bool,
    bom_checked: bool,
}

impl Default for StreamingSqlSplitter {
    fn default() -> Self {
        Self::new()
    }
}

impl StreamingSqlSplitter {
    pub fn new() -> Self {
        Self {
            delimiter: ";".to_string(),
            buf: String::new(),
            state: SplitQuoteState::Normal,
            escaped: false,
            bom_checked: false,
        }
    }

    pub fn push_chunk(&mut self, chunk: &str) -> Vec<String> {
        let mut s = chunk;
        if !self.bom_checked {
            self.bom_checked = true;
            s = s.strip_prefix('\u{FEFF}').unwrap_or(s);
        }
        self.buf.push_str(s);
        self.drain_complete_statements()
    }

    fn has_executable_sql_content(stmt: &str) -> bool {
        let mut s = stmt.trim();
        loop {
            s = s.trim_start();
            if s.starts_with("--") || s.starts_with('#') {
                match s.find('\n') {
                    Some(pos) => {
                        s = &s[pos + 1..];
                        continue;
                    }
                    None => return false,
                }
            }
            if s.starts_with("/*") && !s.starts_with("/*!") {
                if let Some(end_rel) = s[2..].find("*/") {
                    s = &s[2 + end_rel + 2..];
                    continue;
                }
                return false;
            }
            return !s.is_empty();
        }
    }

    pub fn finish(&mut self) -> Vec<String> {
        let mut out = self.drain_complete_statements();
        let rem = self.buf.trim().to_string();
        self.buf.clear();
        if !rem.is_empty()
            && Self::try_parse_delimiter_directive(&rem).is_none()
            && Self::has_executable_sql_content(&rem)
        {
            out.push(rem);
        }
        out
    }

    fn try_parse_delimiter_directive(line: &str) -> Option<String> {
        let trimmed = line.trim();
        let prefix = trimmed.get(..9)?;
        if !prefix.eq_ignore_ascii_case("DELIMITER") {
            return None;
        }
        let rest = trimmed.get(9..)?;
        if !rest.chars().next().is_some_and(|c| c.is_whitespace()) {
            return None;
        }
        let delim = rest.split_whitespace().next()?.trim();
        if delim.is_empty() {
            None
        } else {
            Some(delim.to_string())
        }
    }

    fn drain_complete_statements(&mut self) -> Vec<String> {
        let mut out = Vec::new();
        loop {
            let mut extracted: Option<(usize, String, bool)> = None;
            let bytes = self.buf.as_bytes();
            let len = bytes.len();
            let delim_bytes = self.delimiter.as_bytes();
            let dlen = delim_bytes.len();

            let mut i = 0usize;
            let mut state = SplitQuoteState::Normal;
            let mut escaped = false;
            let mut at_line_start = true;

            while i < len {
                let b = bytes[i];
                match state {
                    SplitQuoteState::Normal => {
                        if at_line_start {
                            // 跳过行首空白检测是否为 DELIMITER 指令
                            let mut ws_end = i;
                            while ws_end < len && (bytes[ws_end] == b' ' || bytes[ws_end] == b'\t') {
                                ws_end += 1;
                            }
                            if let Some(prefix) = self.buf.get(ws_end..ws_end.saturating_add(9)) {
                                if prefix.eq_ignore_ascii_case("DELIMITER") {
                                    if let Some(nl_rel) = self.buf[ws_end..].find('\n') {
                                        let line_end = ws_end + nl_rel;
                                        let line_str = self.buf[ws_end..line_end].trim_end_matches('\r');
                                        if let Some(new_delim) = Self::try_parse_delimiter_directive(line_str) {
                                            let pre_stmt = self.buf[..i].trim().to_string();
                                            extracted = Some((line_end + 1, pre_stmt, true));
                                            self.delimiter = new_delim;
                                            break;
                                        }
                                    } else {
                                        // DELIMITER 行尚未读完整，等待下一 chunk
                                        break;
                                    }
                                }
                            }
                        }

                        if b == b'\n' {
                            at_line_start = true;
                            i += 1;
                            continue;
                        }
                        if !b.is_ascii_whitespace() {
                            at_line_start = false;
                        }

                        if b == b'\'' {
                            state = SplitQuoteState::SingleQuote;
                            escaped = false;
                            i += 1;
                            continue;
                        }
                        if b == b'"' {
                            state = SplitQuoteState::DoubleQuote;
                            escaped = false;
                            i += 1;
                            continue;
                        }
                        if b == b'`' {
                            state = SplitQuoteState::Backtick;
                            i += 1;
                            continue;
                        }
                        if b == b'#' {
                            state = SplitQuoteState::LineComment;
                            i += 1;
                            continue;
                        }
                        if b == b'-' && i + 2 < len && bytes[i + 1] == b'-' && bytes[i + 2].is_ascii_whitespace() {
                            state = SplitQuoteState::LineComment;
                            i += 2;
                            continue;
                        }
                        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
                            state = SplitQuoteState::BlockComment;
                            i += 2;
                            continue;
                        }

                        if dlen > 0 && i + dlen <= len && &bytes[i..i + dlen] == delim_bytes {
                            let stmt = self.buf[..i].trim().to_string();
                            extracted = Some((i + dlen, stmt, false));
                            break;
                        }

                        i += 1;
                    }
                    SplitQuoteState::SingleQuote => {
                        if escaped {
                            escaped = false;
                        } else if b == b'\\' {
                            escaped = true;
                        } else if b == b'\'' {
                            if i + 1 < len && bytes[i + 1] == b'\'' {
                                i += 2;
                                continue;
                            }
                            state = SplitQuoteState::Normal;
                        }
                        i += 1;
                    }
                    SplitQuoteState::DoubleQuote => {
                        if escaped {
                            escaped = false;
                        } else if b == b'\\' {
                            escaped = true;
                        } else if b == b'"' {
                            if i + 1 < len && bytes[i + 1] == b'"' {
                                i += 2;
                                continue;
                            }
                            state = SplitQuoteState::Normal;
                        }
                        i += 1;
                    }
                    SplitQuoteState::Backtick => {
                        if b == b'`' {
                            if i + 1 < len && bytes[i + 1] == b'`' {
                                i += 2;
                                continue;
                            }
                            state = SplitQuoteState::Normal;
                        }
                        i += 1;
                    }
                    SplitQuoteState::LineComment => {
                        if b == b'\n' {
                            state = SplitQuoteState::Normal;
                            at_line_start = true;
                        }
                        i += 1;
                    }
                    SplitQuoteState::BlockComment => {
                        if b == b'*' && i + 1 < len && bytes[i + 1] == b'/' {
                            state = SplitQuoteState::Normal;
                            i += 2;
                            continue;
                        }
                        i += 1;
                    }
                }
            }

            self.state = state;
            self.escaped = escaped;

            match extracted {
                Some((consume_until, stmt, _was_delim)) => {
                    self.buf.drain(..consume_until);
                    if !stmt.is_empty() && Self::has_executable_sql_content(&stmt) {
                        out.push(stmt);
                    }
                }
                None => break,
            }
        }
        out
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlImportProgress {
    pub executed_count: usize,
    pub error_count: usize,
    pub bytes_read: u64,
    pub total_bytes: u64,
    pub percent: u8,
    pub current_preview: String,
    pub done: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlImportErrorItem {
    pub statement_index: usize,
    pub preview: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlImportOutcome {
    pub executed_count: usize,
    pub error_count: usize,
    pub elapsed_ms: u128,
    pub cancelled: bool,
    pub errors: Vec<SqlImportErrorItem>,
    pub safety_state: SessionSafetyState,
}

#[tauri::command]
pub async fn pick_local_file(
    title: String,
    filter_name: String,
    extensions: Vec<String>,
) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || {
        let mut dialog = rfd::FileDialog::new().set_title(&title);
        let ext_refs: Vec<&str> = extensions.iter().map(|s| s.as_str()).collect();
        if !ext_refs.is_empty() {
            dialog = dialog.add_filter(&filter_name, &ext_refs);
        }
        dialog
            .pick_file()
            .map(|p| p.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| format!("打开文件选择器失败：{}", e))
}

#[tauri::command]
pub async fn save_exported_file(
    default_name: String,
    filter_name: String,
    extensions: Vec<String>,
    content: String,
) -> Result<Option<String>, String> {
    let picked = tokio::task::spawn_blocking(move || {
        let mut dialog = rfd::FileDialog::new().set_file_name(&default_name);
        let ext_refs: Vec<&str> = extensions.iter().map(|s| s.as_str()).collect();
        if !ext_refs.is_empty() {
            dialog = dialog.add_filter(&filter_name, &ext_refs);
        }
        dialog.save_file()
    })
    .await
    .map_err(|e| format!("打开保存对话框失败：{}", e))?;

    let Some(path) = picked else {
        return Ok(None);
    };
    std::fs::write(&path, content.as_bytes())
        .map_err(|e| format!("写入导出文件失败：{}", e))?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[tauri::command]
pub async fn execute_sql_file_import(
    app: AppHandle,
    state: State<'_, DbManagerState>,
    file_path: String,
    database: Option<String>,
    error_policy: String, // "abort" | "continue"
) -> Result<SqlImportOutcome, String> {
    let safety = state.snapshot_safety().await;
    if safety.mode == ExecutionMode::ReadOnly {
        return Err("只读模式保护：禁止流式导入执行 .sql 脚本，请先切换至「正常模式」。".to_string());
    }
    let path = Path::new(&file_path);
    if !path.exists() {
        return Err(format!("未找到 SQL 文件：{}", file_path));
    }
    let abort_on_error = error_policy != "continue";
    let total_bytes = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    state.long_task_cancel.store(false, Ordering::SeqCst);

    let file = File::open(path).map_err(|e| format!("打开 SQL 文件失败：{}", e))?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut splitter = StreamingSqlSplitter::new();

    if let Some(ref db) = database.as_ref().filter(|s| !s.trim().is_empty()) {
        let use_sql = format!("USE {}", escape_mysql_ident(db));
        let (_, _, err_opt) = run_plan_internal(&state, &[(use_sql, PolicyEffect::None, None)], 10).await?;
        if let Some((_, e)) = err_opt {
            return Err(format!("切换至目标库 `{}` 失败：{}", db, e.raw_error));
        }
    }

    let started = Instant::now();
    let mut executed_count = 0usize;
    let mut errors: Vec<SqlImportErrorItem> = Vec::new();
    let mut bytes_read = 0u64;
    let mut raw_buf = [0u8; 64 * 1024];
    let mut utf8_carry: Vec<u8> = Vec::new();
    let mut cancelled = false;

    loop {
        if state.long_task_cancel.load(Ordering::SeqCst) {
            cancelled = true;
            break;
        }
        let n = reader.read(&mut raw_buf).map_err(|e| format!("读取 .sql 文件失败：{}", e))?;
        let is_eof = n == 0;
        let mut stmts = Vec::new();
        if !is_eof {
            bytes_read += n as u64;
            utf8_carry.extend_from_slice(&raw_buf[..n]);
            let valid_len = utf8_valid_prefix_len(&utf8_carry);
            if valid_len > 0 {
                let text = std::str::from_utf8(&utf8_carry[..valid_len])
                    .unwrap_or("")
                    .to_string();
                utf8_carry.drain(..valid_len);
                stmts = splitter.push_chunk(&text);
            }
        } else {
            if !utf8_carry.is_empty() {
                let text = String::from_utf8_lossy(&utf8_carry).into_owned();
                utf8_carry.clear();
                stmts.extend(splitter.push_chunk(&text));
            }
            stmts.extend(splitter.finish());
        }

        for stmt in stmts {
            if state.long_task_cancel.load(Ordering::SeqCst) {
                cancelled = true;
                break;
            }
            let cur_safety = state.snapshot_safety().await;
            let eff = match analyze_statement(&stmt) {
                Ok(analyzed) => match evaluate_statement_policy(cur_safety.mode, &analyzed, false, true) {
                    PolicyCheckResult::Allow(e) => e,
                    PolicyCheckResult::NeedsDangerConfirm(_) => PolicyEffect::None,
                    PolicyCheckResult::Block(reason) => {
                        errors.push(SqlImportErrorItem {
                            statement_index: executed_count + errors.len() + 1,
                            preview: stmt.chars().take(100).collect(),
                            error: reason.clone(),
                        });
                        if abort_on_error {
                            return Err(reason);
                        }
                        continue;
                    }
                },
                Err(_) => PolicyEffect::None,
            };

            let plan = vec![(stmt.clone(), eff, None)];
            match run_plan_internal(&state, &plan, 50).await {
                Ok((_, _, Some((_, exec_err)))) => {
                    errors.push(SqlImportErrorItem {
                        statement_index: executed_count + errors.len() + 1,
                        preview: stmt.chars().take(100).collect(),
                        error: exec_err.raw_error.clone(),
                    });
                    if abort_on_error {
                        let _ = app.emit(
                            "sql-import://progress",
                            SqlImportProgress {
                                executed_count,
                                error_count: errors.len(),
                                bytes_read,
                                total_bytes,
                                percent: bytes_read
                                    .saturating_mul(100)
                                    .checked_div(total_bytes)
                                    .unwrap_or(100)
                                    .min(100) as u8,
                                current_preview: stmt.chars().take(80).collect(),
                                done: true,
                            },
                        );
                        return Ok(SqlImportOutcome {
                            executed_count,
                            error_count: errors.len(),
                            elapsed_ms: started.elapsed().as_millis(),
                            cancelled: false,
                            errors,
                            safety_state: state.snapshot_safety().await,
                        });
                    }
                }
                Ok(_) => {
                    executed_count += 1;
                    if executed_count.is_multiple_of(15) {
                        let _ = app.emit(
                            "sql-import://progress",
                            SqlImportProgress {
                                executed_count,
                                error_count: errors.len(),
                                bytes_read,
                                total_bytes,
                                percent: bytes_read
                                    .saturating_mul(100)
                                    .checked_div(total_bytes)
                                    .unwrap_or(50)
                                    .min(99) as u8,
                                current_preview: stmt.chars().take(80).collect(),
                                done: false,
                            },
                        );
                    }
                }
                Err(err) => {
                    errors.push(SqlImportErrorItem {
                        statement_index: executed_count + errors.len() + 1,
                        preview: stmt.chars().take(100).collect(),
                        error: err.clone(),
                    });
                    if abort_on_error {
                        return Err(err);
                    }
                }
            }
        }

        if is_eof || cancelled {
            break;
        }
    }

    let _ = app.emit(
        "sql-import://progress",
        SqlImportProgress {
            executed_count,
            error_count: errors.len(),
            bytes_read,
            total_bytes,
            percent: 100,
            current_preview: String::new(),
            done: true,
        },
    );

    Ok(SqlImportOutcome {
        executed_count,
        error_count: errors.len(),
        elapsed_ms: started.elapsed().as_millis(),
        cancelled,
        errors,
        safety_state: state.snapshot_safety().await,
    })
}

fn utf8_valid_prefix_len(bytes: &[u8]) -> usize {
    match std::str::from_utf8(bytes) {
        Ok(_) => bytes.len(),
        Err(e) => e.valid_up_to(),
    }
}

/* ==================== 5. Mock Data 生成器 ==================== */

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MockForeignKeySample {
    pub constraint_name: String,
    pub column_name: String,
    pub referenced_table_schema: String,
    pub referenced_table_name: String,
    pub referenced_column_name: String,
    pub sample_values: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MockTableContext {
    pub database: String,
    pub table: String,
    pub columns: Vec<ColumnMeta>,
    pub fk_samples: Vec<MockForeignKeySample>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MockColumnRule {
    pub name: String,
    pub data_type: String,
    pub column_type: String,
    pub is_nullable: bool,
    pub skip: bool,
    pub generator: String, // "auto" | "fk" | "enum" | "name" | "email" | "phone" | "int" | "decimal" | "date" | "datetime" | "text" | "null"
    pub max_length: Option<u64>,
    #[serde(default)]
    pub fk_samples: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MockDataRequest {
    pub database: String,
    pub table: String,
    pub row_count: usize,
    pub batch_size: Option<usize>,
    pub rules: Vec<MockColumnRule>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MockProgressEvent {
    pub inserted_rows: usize,
    pub total_rows: usize,
    pub percent: u8,
    pub done: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MockDataOutcome {
    pub inserted_rows: usize,
    pub elapsed_ms: u128,
    pub cancelled: bool,
    pub safety_state: SessionSafetyState,
}

pub fn parse_enum_or_set_values(column_type: &str) -> Vec<String> {
    let lower = column_type.trim().to_ascii_lowercase();
    if !lower.starts_with("enum(") && !lower.starts_with("set(") {
        return Vec::new();
    }
    let Some(open_pos) = column_type.find('(') else {
        return Vec::new();
    };
    let Some(close_pos) = column_type.rfind(')') else {
        return Vec::new();
    };
    if close_pos <= open_pos + 1 {
        return Vec::new();
    }
    let inner = &column_type[open_pos + 1..close_pos];
    let mut vals = Vec::new();
    let mut cur = String::new();
    let mut in_quote = false;
    let mut chars = inner.chars().peekable();
    while let Some(c) = chars.next() {
        if !in_quote {
            if c == '\'' {
                in_quote = true;
                cur.clear();
            }
        } else if c == '\\' {
            if let Some(next_c) = chars.next() {
                cur.push(next_c);
            }
        } else if c == '\'' {
            if chars.peek() == Some(&'\'') {
                chars.next();
                cur.push('\'');
            } else {
                in_quote = false;
                vals.push(cur.clone());
            }
        } else {
            cur.push(c);
        }
    }
    vals
}

pub fn generate_mock_cell_sql<R: Rng>(rule: &MockColumnRule, rng: &mut R, row_seq: usize) -> String {
    if !rule.fk_samples.is_empty() && (rule.generator == "auto" || rule.generator == "fk") {
        let pick = &rule.fk_samples[rng.gen_range(0..rule.fk_samples.len())];
        if is_numeric_mysql_type(&rule.data_type) && is_strict_sql_number(pick) {
            return pick.clone();
        }
        return escape_mysql_string_literal(pick);
    }

    let enum_vals = parse_enum_or_set_values(&rule.column_type);
    if !enum_vals.is_empty() {
        let pick = &enum_vals[rng.gen_range(0..enum_vals.len())];
        return escape_mysql_string_literal(pick);
    }

    if rule.generator == "null" {
        return "NULL".to_string();
    }

    let lower_name = rule.name.to_ascii_lowercase();
    let dt = rule.data_type.trim().to_ascii_lowercase();
    let max_len = rule.max_length.unwrap_or(64).clamp(4, 255) as usize;

    let gen_kind = if rule.generator != "auto" {
        rule.generator.as_str()
    } else if dt == "date" {
        "date"
    } else if matches!(dt.as_str(), "datetime" | "timestamp") {
        "datetime"
    } else if dt == "time" {
        "time"
    } else if matches!(dt.as_str(), "decimal" | "numeric" | "float" | "double") {
        "decimal"
    } else if is_numeric_mysql_type(&dt) {
        if lower_name.contains("age") {
            "age"
        } else if lower_name.contains("status") || lower_name.contains("state") || dt == "tinyint" {
            "tinyint"
        } else {
            "int"
        }
    } else if dt == "json" {
        "json"
    } else if lower_name.contains("email") {
        "email"
    } else if lower_name.contains("phone") || lower_name.contains("mobile") || lower_name.contains("tel") {
        "phone"
    } else if lower_name.contains("name") || lower_name.contains("nick") || lower_name.contains("author") {
        "name"
    } else {
        "text"
    };

    match gen_kind {
        "tinyint" => rng.gen_range(0..=3).to_string(),
        "age" => rng.gen_range(18..=65).to_string(),
        "int" => rng.gen_range(1..=100_000).to_string(),
        "decimal" => format!("{}.{:02}", rng.gen_range(10..=9999), rng.gen_range(0..=99)),
        "date" => format!(
            "{:04}-{:02}-{:02}",
            rng.gen_range(2020..=2026),
            rng.gen_range(1..=12),
            rng.gen_range(1..=28)
        )
        .pipe_escape(),
        "datetime" => format!(
            "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
            rng.gen_range(2022..=2026),
            rng.gen_range(1..=12),
            rng.gen_range(1..=28),
            rng.gen_range(0..=23),
            rng.gen_range(0..=59),
            rng.gen_range(0..=59)
        )
        .pipe_escape(),
        "time" => format!(
            "{:02}:{:02}:{:02}",
            rng.gen_range(0..=23),
            rng.gen_range(0..=59),
            rng.gen_range(0..=59)
        )
        .pipe_escape(),
        "email" => {
            let s = format!("user_{}_{}@example.com", row_seq + 1, rng.gen_range(100..=999));
            escape_mysql_string_literal(&s.chars().take(max_len).collect::<String>())
        }
        "phone" => {
            let s = format!("138{:08}", rng.gen_range(10_000_000..=99_999_999));
            escape_mysql_string_literal(&s.chars().take(max_len).collect::<String>())
        }
        "name" => {
            const NAMES: &[&str] = &["林微", "张明远", "陈思琪", "王俊杰", "周子涵", "刘语嫣", "赵云舒", "吴晨曦"];
            let base = NAMES[rng.gen_range(0..NAMES.len())];
            let s = format!("{}_{}", base, rng.gen_range(10..=999));
            escape_mysql_string_literal(&s.chars().take(max_len).collect::<String>())
        }
        "json" => escape_mysql_string_literal(&format!("{{\"seq\":{},\"ok\":true}}", row_seq + 1)),
        _ => {
            let s = format!("mock_{}_{}", row_seq + 1, rng.gen_range(1000..=9999));
            escape_mysql_string_literal(&s.chars().take(max_len).collect::<String>())
        }
    }
}

trait PipeEscape {
    fn pipe_escape(self) -> String;
}
impl PipeEscape for String {
    fn pipe_escape(self) -> String {
        escape_mysql_string_literal(&self)
    }
}

pub fn build_mock_insert_batches(
    database: &str,
    table: &str,
    rules: &[MockColumnRule],
    total_rows: usize,
    batch_size: usize,
) -> Result<Vec<String>, String> {
    let active_rules: Vec<&MockColumnRule> = rules.iter().filter(|r| !r.skip).collect();
    if active_rules.is_empty() {
        return Err("至少需要保留 1 个非跳过字段用于生成测试数据".to_string());
    }
    let cols_sql = active_rules
        .iter()
        .map(|r| escape_mysql_ident(&r.name))
        .collect::<Vec<_>>()
        .join(", ");
    let prefix = format!(
        "INSERT INTO {}.{} ({}) VALUES ",
        escape_mysql_ident(database),
        escape_mysql_ident(table),
        cols_sql
    );

    let safe_batch = batch_size.clamp(50, 1000);
    let mut rng = rand::thread_rng();
    let mut batches = Vec::new();
    let mut seq = 0usize;

    while seq < total_rows {
        let take = (total_rows - seq).min(safe_batch);
        let mut tuple_strs = Vec::with_capacity(take);
        for _ in 0..take {
            let vals: Vec<String> = active_rules
                .iter()
                .map(|r| generate_mock_cell_sql(r, &mut rng, seq))
                .collect();
            tuple_strs.push(format!("({})", vals.join(", ")));
            seq += 1;
        }
        batches.push(format!("{}{}", prefix, tuple_strs.join(", ")));
    }
    Ok(batches)
}

#[tauri::command]
pub async fn fetch_mock_table_context(
    state: State<'_, DbManagerState>,
    database: String,
    table: String,
) -> Result<MockTableContext, String> {
    let meta = state
        .runtime_meta
        .read()
        .await
        .clone()
        .ok_or_else(|| "当前未连接 MySQL 数据库".to_string())?;
    let mut conn = Conn::new(meta.opts).await.map_err(|e| e.to_string())?;
    let structure = fetch_table_structure_on_conn(&mut conn, &database, &table).await?;

    let mut fk_samples = Vec::with_capacity(structure.foreign_keys.len());
    for fk in structure.foreign_keys {
        let sample_sql = format!(
            "SELECT DISTINCT {} FROM {}.{} WHERE {} IS NOT NULL LIMIT 200",
            escape_mysql_ident(&fk.referenced_column_name),
            escape_mysql_ident(&fk.referenced_table_schema),
            escape_mysql_ident(&fk.referenced_table_name),
            escape_mysql_ident(&fk.referenced_column_name)
        );
        let mut sample_values = Vec::new();
        if let Ok(mut res) = conn.query_iter(&sample_sql).await {
            let cols = res.columns_ref().to_vec();
            while let Ok(Some(mut row)) = res.next().await {
                if let Some(col) = cols.first() {
                    let v = row.take::<Value, usize>(0).unwrap_or(Value::NULL);
                    let cell = convert_mysql_value(v, col);
                    if cell.kind != "null" {
                        sample_values.push(cell.value);
                    }
                }
            }
            let _ = res.drop_result().await;
        }
        fk_samples.push(MockForeignKeySample {
            constraint_name: fk.constraint_name,
            column_name: fk.column_name,
            referenced_table_schema: fk.referenced_table_schema,
            referenced_table_name: fk.referenced_table_name,
            referenced_column_name: fk.referenced_column_name,
            sample_values,
        });
    }
    let _ = conn.disconnect().await;

    Ok(MockTableContext {
        database,
        table,
        columns: structure.columns,
        fk_samples,
    })
}

#[tauri::command]
pub async fn preview_mock_data_sql(req: MockDataRequest) -> Result<String, String> {
    let preview_count = req.row_count.clamp(1, 5);
    let batches = build_mock_insert_batches(&req.database, &req.table, &req.rules, preview_count, 5)?;
    Ok(batches
        .into_iter()
        .map(|s| format!("{};", s))
        .collect::<Vec<_>>()
        .join("\n"))
}

#[tauri::command]
pub async fn execute_mock_data_insert(
    app: AppHandle,
    state: State<'_, DbManagerState>,
    req: MockDataRequest,
) -> Result<MockDataOutcome, String> {
    let safety = state.snapshot_safety().await;
    if safety.mode == ExecutionMode::ReadOnly {
        return Err("只读模式保护：禁止插入模拟测试数据，请先切换至「正常」或「沙盒」模式。".to_string());
    }
    let total_rows = req.row_count.clamp(1, 100_000);
    let batch_size = req.batch_size.unwrap_or(500).clamp(500, 1000);
    let batches = build_mock_insert_batches(&req.database, &req.table, &req.rules, total_rows, batch_size)?;

    state.long_task_cancel.store(false, Ordering::SeqCst);
    let started = Instant::now();
    let mut inserted_rows = 0usize;
    let mut cancelled = false;

    for (idx, sql) in batches.iter().enumerate() {
        if state.long_task_cancel.load(Ordering::SeqCst) {
            cancelled = true;
            break;
        }
        let eff = if safety.mode == ExecutionMode::Sandbox {
            PolicyEffect::MarkDirty
        } else {
            PolicyEffect::None
        };
        let plan = vec![(sql.clone(), eff, None)];
        let (_, _, err_opt) = run_plan_internal(&state, &plan, 50).await?;
        if let Some((_, exec_err)) = err_opt {
            return Err(format!("写入第 {} 批测试数据失败：{}", idx + 1, exec_err.raw_error));
        }
        let this_batch = (total_rows - inserted_rows).min(batch_size);
        inserted_rows += this_batch;
        let _ = app.emit(
            "mock://progress",
            MockProgressEvent {
                inserted_rows,
                total_rows,
                percent: ((inserted_rows * 100) / total_rows).min(100) as u8,
                done: false,
            },
        );
    }

    let _ = app.emit(
        "mock://progress",
        MockProgressEvent {
            inserted_rows,
            total_rows,
            percent: 100,
            done: true,
        },
    );

    Ok(MockDataOutcome {
        inserted_rows,
        elapsed_ms: started.elapsed().as_millis(),
        cancelled,
        safety_state: state.snapshot_safety().await,
    })
}

/* ==================== 6. ER 关系图后端拓扑读取 ==================== */

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ErTableNode {
    pub name: String,
    pub table_type: String,
    pub comment: String,
    pub columns: Vec<ColumnMeta>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ErRelationEdge {
    pub constraint_name: String,
    pub from_table: String,
    pub from_column: String,
    pub to_schema: String,
    pub to_table: String,
    pub to_column: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ErGraphData {
    pub database: String,
    pub tables: Vec<ErTableNode>,
    pub relations: Vec<ErRelationEdge>,
}

#[tauri::command]
pub async fn fetch_database_er_graph(
    state: State<'_, DbManagerState>,
    database: String,
) -> Result<ErGraphData, String> {
    let meta = state
        .runtime_meta
        .read()
        .await
        .clone()
        .ok_or_else(|| "当前未连接 MySQL 数据库".to_string())?;
    let mut conn = Conn::new(meta.opts).await.map_err(|e| {
        translate_connection_error(
            &e,
            &meta.info.host,
            meta.info.port,
            &meta.info.user,
            Some(&database),
        )
    })?;

    let tbl_metas: Vec<TableObjectMeta> = fetch_database_tables_on_conn(&mut conn, &database).await?;
    let mut tables = Vec::with_capacity(tbl_metas.len());
    let mut relations = Vec::new();

    for t in tbl_metas {
        if let Ok(st) = fetch_table_structure_on_conn(&mut conn, &database, &t.name).await {
            for fk in st.foreign_keys {
                relations.push(ErRelationEdge {
                    constraint_name: fk.constraint_name,
                    from_table: t.name.clone(),
                    from_column: fk.column_name,
                    to_schema: fk.referenced_table_schema,
                    to_table: fk.referenced_table_name,
                    to_column: fk.referenced_column_name,
                });
            }
            tables.push(ErTableNode {
                name: t.name,
                table_type: t.table_type,
                comment: t.comment,
                columns: st.columns,
            });
        }
    }
    let _ = conn.disconnect().await;

    Ok(ErGraphData {
        database,
        tables,
        relations,
    })
}

/* ==================== 7. 单元测试（覆盖边缘夹具与红线逻辑） ==================== */

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_col(name: &str, dt: &str, ct: &str, nullable: bool, key: &str, extra: &str) -> ColumnMeta {
        ColumnMeta {
            name: name.to_string(),
            data_type: dt.to_string(),
            column_type: ct.to_string(),
            is_nullable: nullable,
            column_key: key.to_string(),
            column_default: None,
            extra: extra.to_string(),
            column_comment: String::new(),
            character_set: None,
            collation: None,
            max_length: None,
        }
    }

    #[test]
    fn test_row_key_gate_and_column_safety() {
        // 1. 无主键且无 NOT NULL 唯一键 -> 锁定只读
        let cols_no_pk = vec![
            mk_col("email", "varchar", "varchar(64)", true, "UNI", ""),
            mk_col("age", "int", "int", true, "", ""),
        ];
        let nullable_uk = vec![IndexMeta {
            index_name: "uniq_email".to_string(),
            non_unique: false,
            seq_in_index: 1,
            column_name: "email".to_string(),
            index_type: "BTREE".to_string(),
            nullable: "YES".to_string(),
        }];
        assert!(resolve_row_key_columns(&cols_no_pk, &nullable_uk, "BASE TABLE").is_err());

        // 2. NOT NULL 唯一键允许编辑
        let cols_not_null_uk = vec![
            mk_col("email", "varchar", "varchar(64)", false, "UNI", ""),
            mk_col("age", "int", "int", true, "", ""),
        ];
        assert_eq!(
            resolve_row_key_columns(&cols_not_null_uk, &nullable_uk, "BASE TABLE").unwrap(),
            vec!["email".to_string()]
        );

        // 3. 视图强制只读
        assert!(resolve_row_key_columns(&cols_not_null_uk, &nullable_uk, "VIEW").is_err());

        // 4. BLOB 与生成列禁止行内直改
        let blob_col = mk_col("avatar", "blob", "blob", true, "", "");
        assert!(!is_column_inline_editable(&blob_col).0);
        let gen_col = mk_col("full_name", "varchar", "varchar(128)", true, "", "VIRTUAL GENERATED");
        assert!(!is_column_inline_editable(&gen_col).0);

        // 5. WHERE 注入防线
        assert!(validate_where_clause("age >= 20 AND name LIKE '张%'").is_ok());
        assert!(validate_where_clause("1=1; DROP TABLE users").is_err());
    }

    #[test]
    fn test_sql_generator_edge_cases_and_precision() {
        let cols = vec![
            mk_col("租户`id", "bigint", "bigint", false, "PRI", ""),
            mk_col("订单_no", "varchar", "varchar(64)", false, "PRI", ""),
            mk_col("金额", "decimal", "decimal(24,6)", false, "", ""),
            mk_col("备注", "varchar", "varchar(120)", true, "", ""),
        ];
        let indexes = vec![
            IndexMeta {
                index_name: "PRIMARY".into(),
                non_unique: false,
                seq_in_index: 1,
                column_name: "租户`id".into(),
                index_type: "BTREE".into(),
                nullable: "".into(),
            },
            IndexMeta {
                index_name: "PRIMARY".into(),
                non_unique: false,
                seq_in_index: 2,
                column_name: "订单_no".into(),
                index_type: "BTREE".into(),
                nullable: "".into(),
            },
        ];

        let mut pk = HashMap::new();
        pk.insert("租户`id".into(), TableCellInput { is_null: false, value: "9007199254740995".into() });
        pk.insert("订单_no".into(), TableCellInput { is_null: false, value: "ORD'2026".into() });

        let mut changes = HashMap::new();
        changes.insert("金额".into(), TableCellInput { is_null: false, value: "123456789012345678.901234".into() });
        changes.insert("备注".into(), TableCellInput { is_null: true, value: String::new() });

        let mut ins = HashMap::new();
        ins.insert("租户`id".into(), TableCellInput { is_null: false, value: "9007199254740999".into() });
        ins.insert("订单_no".into(), TableCellInput { is_null: false, value: "".into() }); // empty string vs NULL
        ins.insert("金额".into(), TableCellInput { is_null: false, value: "100.50".into() });
        ins.insert("备注".into(), TableCellInput { is_null: true, value: String::new() });

        let req = TableMutationRequest {
            database: "商城`库".into(),
            table: "订单表".into(),
            inserts: vec![ins],
            updates: vec![RowUpdateInput { pk: pk.clone(), changes }],
            deletes: vec![pk],
            confirm_dangerous: Some(true),
        };

        let sqls = generate_mutation_sqls(&req, &cols, &indexes, "BASE TABLE").unwrap();
        assert_eq!(sqls.len(), 3);
        assert!(sqls[0].starts_with("UPDATE `商城``库`.`订单表` SET "));
        assert!(sqls[0].contains("`金额` = 123456789012345678.901234"));
        assert!(sqls[0].contains("`备注` = NULL"));
        assert!(sqls[0].contains("`租户``id` = 9007199254740995"));
        assert!(sqls[0].contains("`订单_no` = 'ORD\\'2026'"));
        assert!(sqls[1].starts_with("DELETE FROM `商城``库`.`订单表` WHERE "));
        assert!(sqls[2].contains("VALUES (9007199254740999, NULL, '', 100.50)") || sqls[2].contains("''"));
    }

    #[test]
    fn test_modify_column_preserves_full_attributes() {
        let orig_col = TableDesignColumnSpec {
            orig_name: Some("status`code".into()),
            name: "status`code".into(),
            column_type: "VARCHAR(32)".into(),
            is_nullable: false,
            default_mode: "LITERAL".into(),
            default_value: "active".into(),
            auto_increment: false,
            is_pk: false,
            comment: "状态码'说明".into(),
            charset: Some("utf8mb4".into()),
            collation: Some("utf8mb4_unicode_ci".into()),
            extra: String::new(),
            is_generated: false,
            deleted: false,
        };
        let mut next_col = orig_col.clone();
        next_col.column_type = "VARCHAR(64)".into(); // 仅改长度

        let req = TableDesignDiffRequest {
            database: "app_db".into(),
            table: "orders".into(),
            is_new: false,
            engine: "InnoDB".into(),
            collation: "utf8mb4_unicode_ci".into(),
            comment: String::new(),
            columns: vec![next_col],
            indexes: Vec::new(),
            orig_columns: vec![orig_col],
            orig_indexes: Vec::new(),
            orig_comment: String::new(),
            orig_engine: "InnoDB".into(),
        };

        let (ddls, has_drop) = build_table_design_ddl(&req).unwrap();
        assert!(!has_drop);
        assert_eq!(ddls.len(), 1);
        let ddl = &ddls[0];
        assert!(ddl.contains("MODIFY COLUMN `status``code` VARCHAR(64)"));
        assert!(ddl.contains("CHARACTER SET utf8mb4"));
        assert!(ddl.contains("COLLATE utf8mb4_unicode_ci"));
        assert!(ddl.contains("NOT NULL"));
        assert!(ddl.contains("DEFAULT 'active'"));
        assert!(ddl.contains("COMMENT '状态码\\'说明'"));
    }

    #[test]
    fn test_streaming_sql_delimiter_splitter() {
        let script = "\u{FEFF}-- 头部注释;\nCREATE TABLE `t1` (`id` INT); \n\
            INSERT INTO `t1` VALUES (1); /* 注释里的;和;; */\n\
            DELIMITER ;;\n\
            CREATE PROCEDURE `p_test`()\n\
            BEGIN\n\
              DECLARE x VARCHAR(20) DEFAULT 'a;;b;';\n\
              SELECT x;\n\
            END;;\n\
            DELIMITER ;\n\
            SELECT * FROM `t1`;";

        // 以每次 7 字节跨多字节与换行切片测试流式边界稳定性
        let bytes = script.as_bytes();
        let mut splitter = StreamingSqlSplitter::new();
        let mut stmts = Vec::new();
        let mut carry = Vec::new();
        for chunk in bytes.chunks(7) {
            carry.extend_from_slice(chunk);
            let valid = utf8_valid_prefix_len(&carry);
            if valid > 0 {
                let s = std::str::from_utf8(&carry[..valid]).unwrap().to_string();
                carry.drain(..valid);
                stmts.extend(splitter.push_chunk(&s));
            }
        }
        stmts.extend(splitter.finish());

        assert_eq!(stmts.len(), 4);
        assert!(stmts[0].contains("CREATE TABLE `t1`"));
        assert!(stmts[1].contains("INSERT INTO `t1`"));
        assert!(stmts[2].contains("CREATE PROCEDURE `p_test`"));
        assert!(stmts[2].contains("DECLARE x VARCHAR(20) DEFAULT 'a;;b;';"));
        assert!(stmts[3].contains("SELECT * FROM `t1`"));
    }

    #[test]
    fn test_mock_enum_fk_and_batches() {
        let rules = vec![
            MockColumnRule {
                name: "id".into(),
                data_type: "bigint".into(),
                column_type: "bigint".into(),
                is_nullable: false,
                skip: true, // 自增跳过
                generator: "auto".into(),
                max_length: None,
                fk_samples: vec![],
            },
            MockColumnRule {
                name: "status".into(),
                data_type: "enum".into(),
                column_type: "enum('pending','paid','shipped')".into(),
                is_nullable: false,
                skip: false,
                generator: "auto".into(),
                max_length: None,
                fk_samples: vec![],
            },
            MockColumnRule {
                name: "user_id".into(),
                data_type: "bigint".into(),
                column_type: "bigint".into(),
                is_nullable: false,
                skip: false,
                generator: "fk".into(),
                max_length: None,
                fk_samples: vec!["9007199254740995".into()],
            },
        ];

        assert_eq!(
            parse_enum_or_set_values("enum('pending','paid','shipped')"),
            vec!["pending", "paid", "shipped"]
        );
        let batches = build_mock_insert_batches("shop", "orders", &rules, 1200, 500).unwrap();
        assert_eq!(batches.len(), 3); // 500 + 500 + 200
        assert!(batches[0].starts_with("INSERT INTO `shop`.`orders` (`status`, `user_id`) VALUES "));
        assert!(batches[0].contains("9007199254740995"));
        assert!(!batches[0].contains("`id`"));
    }
}
