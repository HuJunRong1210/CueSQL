use crate::db_manager::{
    check_ddl_operation_allowed, escape_mysql_ident, fetch_database_tables_on_conn, fetch_table_structure_on_conn, run_plan_internal, ColumnMeta,
    DbManagerState, ExecuteOutcome, IndexMeta, PolicyEffect,
    SessionSafetyState,
};
use crate::error_doctor::diagnose_mysql_error_with_code;
use mysql_async::Conn;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use tauri::{AppHandle, Emitter, State};

use super::table_data::{
    escape_mysql_string_literal, is_numeric_mysql_type, is_strict_sql_number,
    validate_single_statement_with_sqlparser,
};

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

