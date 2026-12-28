use std::fs::File;
use std::io::{BufReader, Read};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

use mysql_async::prelude::*;
use mysql_async::{Column, Conn, Row, Value};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};

use crate::analyzer::analyze_statement;
use crate::db_manager::{
    escape_mysql_ident, evaluate_statement_policy, run_plan_internal, DbManagerState,
    ExecutionMode, PolicyCheckResult, PolicyEffect, SchemaMetadata,
};
use crate::error_doctor::{diagnose_mysql_error_with_code, translate_connection_error};
use crate::workbench::{SqlImportErrorItem, SqlImportOutcome, SqlImportProgress};

use super::sql_io::{
    create_utf8_sql_writer, format_mysql_value_to_sql, write_database_header, write_insert_batch,
    write_sql_footer, write_table_ddl,
};
use super::sql_split::{
    inspect_sql_file_preflight, utf8_valid_prefix_len, SqlImportPreflight, StreamingSqlSplitter,
};
use super::xlsx_writer::{ExportCellInput, StreamingXlsxWorkbook};

struct TransferConnGuard(Arc<AtomicU64>);
impl Drop for TransferConnGuard {
    fn drop(&mut self) {
        self.0.store(0, Ordering::SeqCst);
    }
}

pub fn normalize_user_path(raw: &str) -> PathBuf {
    let p = PathBuf::from(raw.trim());
    if p.exists() {
        return dunce::canonicalize(&p).unwrap_or(p);
    }
    if let (Some(parent), Some(name)) = (p.parent(), p.file_name()) {
        if parent.exists() {
            let clean_parent = dunce::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
            return clean_parent.join(name);
        }
    }
    p
}

fn is_binary_column(col: &Column) -> bool {
    let ct = col.column_type();
    matches!(
        ct,
        mysql_async::consts::ColumnType::MYSQL_TYPE_TINY_BLOB
            | mysql_async::consts::ColumnType::MYSQL_TYPE_MEDIUM_BLOB
            | mysql_async::consts::ColumnType::MYSQL_TYPE_LONG_BLOB
            | mysql_async::consts::ColumnType::MYSQL_TYPE_BLOB
            | mysql_async::consts::ColumnType::MYSQL_TYPE_BIT
            | mysql_async::consts::ColumnType::MYSQL_TYPE_GEOMETRY
    ) || col
        .flags()
        .contains(mysql_async::consts::ColumnFlags::BINARY_FLAG)
        && matches!(
            ct,
            mysql_async::consts::ColumnType::MYSQL_TYPE_STRING
                | mysql_async::consts::ColumnType::MYSQL_TYPE_VAR_STRING
                | mysql_async::consts::ColumnType::MYSQL_TYPE_VARCHAR
        )
}

fn is_numeric_column(col: &Column) -> bool {
    matches!(
        col.column_type(),
        mysql_async::consts::ColumnType::MYSQL_TYPE_DECIMAL
            | mysql_async::consts::ColumnType::MYSQL_TYPE_NEWDECIMAL
            | mysql_async::consts::ColumnType::MYSQL_TYPE_TINY
            | mysql_async::consts::ColumnType::MYSQL_TYPE_SHORT
            | mysql_async::consts::ColumnType::MYSQL_TYPE_LONG
            | mysql_async::consts::ColumnType::MYSQL_TYPE_LONGLONG
            | mysql_async::consts::ColumnType::MYSQL_TYPE_INT24
            | mysql_async::consts::ColumnType::MYSQL_TYPE_FLOAT
            | mysql_async::consts::ColumnType::MYSQL_TYPE_DOUBLE
    )
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferExportRequest {
    pub format: String,           // "sql" | "xlsx"
    pub scope: String,            // "structure_data" | "structure_only" | "data_only"
    pub database: String,
    pub table: Option<String>,    // None = whole database
    pub drop_if_exists: bool,
    pub create_db_if_not_exists: bool,
    pub batch_size: usize,        // default 300
    pub file_path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferExportProgress {
    pub current_object: String,
    pub completed_objects: usize,
    pub total_objects: usize,
    pub rows_exported: u64,
    pub percent: u8,
    pub done: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferExportOutcome {
    pub file_path: String,
    pub format: String,
    pub object_count: usize,
    pub rows_exported: u64,
    pub elapsed_ms: u128,
    pub cancelled: bool,
    pub omitted_triggers: u64,
    pub omitted_routines: u64,
    pub omitted_events: u64,
    pub xlsx_row_limit_hit: bool,
    pub xlsx_cell_truncated: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryRowsXlsxRequest {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<ExportCellInput>>,
    pub file_path: String,
    pub sheet_name: Option<String>,
}

#[tauri::command]
pub async fn pick_transfer_save_path(
    default_name: String,
    filter_name: String,
    extensions: Vec<String>,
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

    Ok(picked.map(|p| {
        let raw = p.to_string_lossy().into_owned();
        normalize_user_path(&raw).to_string_lossy().into_owned()
    }))
}

#[tauri::command]
pub async fn export_query_rows_xlsx(
    req: QueryRowsXlsxRequest,
) -> Result<TransferExportOutcome, String> {
    let started = Instant::now();
    let out_path = normalize_user_path(&req.file_path);
    let sheet_title = req.sheet_name.as_deref().unwrap_or("QueryResult").to_string();

    let (rows_written, row_limit_hit, cell_truncated) = tokio::task::spawn_blocking(move || {
        let mut wb = StreamingXlsxWorkbook::new();
        let mut sheet = wb.begin_sheet(&sheet_title, &req.columns)?;
        for row in &req.rows {
            if !sheet.write_cell_values_row(row)? {
                break;
            }
        }
        let stats = sheet.stats.clone();
        drop(sheet);
        wb.save_to_path(&out_path)?;
        Ok::<_, String>((stats.rows_written, stats.row_limit_hit, stats.cell_truncated))
    })
    .await
    .map_err(|e| format!("Excel 导出任务异常：{}", e))??;

    Ok(TransferExportOutcome {
        file_path: normalize_user_path(&req.file_path)
            .to_string_lossy()
            .into_owned(),
        format: "xlsx".to_string(),
        object_count: 1,
        rows_exported: rows_written,
        elapsed_ms: started.elapsed().as_millis(),
        cancelled: false,
        omitted_triggers: 0,
        omitted_routines: 0,
        omitted_events: 0,
        xlsx_row_limit_hit: row_limit_hit,
        xlsx_cell_truncated: cell_truncated,
    })
}

async fn count_omitted_objects(conn: &mut Conn, database: &str) -> (u64, u64, u64) {
    let trig: u64 = conn
        .exec_first(
            "SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ?",
            (database,),
        )
        .await
        .ok()
        .flatten()
        .unwrap_or(0);
    let rout: u64 = conn
        .exec_first(
            "SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ?",
            (database,),
        )
        .await
        .ok()
        .flatten()
        .unwrap_or(0);
    let evt: u64 = conn
        .exec_first(
            "SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ?",
            (database,),
        )
        .await
        .ok()
        .flatten()
        .unwrap_or(0);
    (trig, rout, evt)
}

#[tauri::command]
pub async fn export_database_or_table(
    app: AppHandle,
    state: State<'_, DbManagerState>,
    req: TransferExportRequest,
) -> Result<TransferExportOutcome, String> {
    let started = Instant::now();
    let meta = state
        .runtime_meta
        .read()
        .await
        .clone()
        .ok_or_else(|| "请先连接 MySQL 数据库".to_string())?;

    let out_path = normalize_user_path(&req.file_path);
    let is_xlsx = req.format.eq_ignore_ascii_case("xlsx");
    let include_struct = !is_xlsx && req.scope != "data_only";
    let include_data = is_xlsx || req.scope != "structure_only";
    let batch_size = req.batch_size.clamp(1, 2000);

    state.long_task_cancel.store(false, Ordering::SeqCst);

    let mut conn = Conn::new(meta.opts.clone()).await.map_err(|e| {
        translate_connection_error(
            &e,
            &meta.info.host,
            meta.info.port,
            &meta.info.user,
            Some(&req.database),
        )
    })?;

    let conn_id: u64 = conn.query_first("SELECT CONNECTION_ID()").await.ok().flatten().unwrap_or(0);
    state.active_browse_conn_id.store(conn_id, Ordering::SeqCst);
    let _guard = TransferConnGuard(state.active_browse_conn_id.clone());

    let db_ident = escape_mysql_ident(&req.database);
    if let Err(e) = conn.query_drop(format!("USE {}", db_ident)).await {
        let _ = conn.disconnect().await;
        return Err(format!("切换至数据库 `{}` 失败：{}", req.database, e));
    }

    // 一致性快照事务（隔离主连接，保证整库导出时间点一致）
    let _ = conn
        .query_drop("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .await;
    let _ = conn
        .query_drop("START TRANSACTION WITH CONSISTENT SNAPSHOT")
        .await;

    // 统计未包含的触发器/存储过程/事件
    let (omitted_triggers, omitted_routines, omitted_events) =
        if req.table.is_none() && !is_xlsx {
            count_omitted_objects(&mut conn, &req.database).await
        } else {
            (0, 0, 0)
        };

    // 收集目标对象（整库时基表优先于视图）
    let objects: Vec<(String, bool)> = if let Some(ref tbl) = req.table {
        let ttype: Option<String> = conn
            .exec_first(
                "SELECT TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?",
                (&req.database, tbl),
            )
            .await
            .ok()
            .flatten();
        let is_view = ttype
            .as_deref()
            .map(|t| t.to_ascii_uppercase().contains("VIEW"))
            .unwrap_or(false);
        vec![(tbl.clone(), is_view)]
    } else {
        let rows: Vec<(String, String)> = conn
            .exec(
                "SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES \
                 WHERE TABLE_SCHEMA = ? \
                 ORDER BY CASE WHEN TABLE_TYPE = 'BASE TABLE' THEN 0 ELSE 1 END, TABLE_NAME ASC",
                (&req.database,),
            )
            .await
            .map_err(|e| format!("读取数据库表清单失败：{}", e))?;
        rows.into_iter()
            .map(|(name, ttype)| (name, ttype.to_ascii_uppercase().contains("VIEW")))
            .collect()
    };

    if objects.is_empty() {
        let _ = conn.query_drop("COMMIT").await;
        let _ = conn.disconnect().await;
        return Err(format!("数据库 `{}` 下没有可导出的表或视图", req.database));
    }

    let total_objects = objects.len();
    let mut rows_exported: u64 = 0;
    let mut cancelled = false;
    let mut xlsx_row_limit_hit = false;
    let mut xlsx_cell_truncated = false;

    if is_xlsx {
        let mut wb = StreamingXlsxWorkbook::new();
        for (obj_idx, (tbl_name, _is_view)) in objects.iter().enumerate() {
            if state.long_task_cancel.load(Ordering::SeqCst) {
                cancelled = true;
                break;
            }
            let tbl_ident = escape_mysql_ident(tbl_name);
            let select_sql = format!("SELECT * FROM {}.{}", db_ident, tbl_ident);
            let mut result = conn
                .query_iter(&select_sql)
                .await
                .map_err(|e| format!("读取 `{}` 数据失败：{}", tbl_name, e))?;

            let cols = result.columns_ref().to_vec();
            let col_names: Vec<String> = cols.iter().map(|c| c.name_str().into_owned()).collect();
            let is_bin: Vec<bool> = cols.iter().map(is_binary_column).collect();

            let mut sheet = wb.begin_sheet(tbl_name, &col_names)?;
            while let Some(row) = result
                .next()
                .await
                .map_err(|e| format!("流式读取 `{}` 行失败：{}", tbl_name, e))?
            {
                if state.long_task_cancel.load(Ordering::SeqCst) {
                    cancelled = true;
                    break;
                }
                let vals = row_to_values(row, col_names.len());
                if !sheet.write_mysql_row(&vals, &is_bin)? {
                    break;
                }
                rows_exported += 1;
                if rows_exported.is_multiple_of(200) {
                    let _ = app.emit(
                        "transfer://export-progress",
                        TransferExportProgress {
                            current_object: tbl_name.clone(),
                            completed_objects: obj_idx,
                            total_objects,
                            rows_exported,
                            percent: (((obj_idx * 100) / total_objects).min(99)) as u8,
                            done: false,
                        },
                    );
                }
            }
            let stats = sheet.stats.clone();
            if stats.row_limit_hit {
                xlsx_row_limit_hit = true;
            }
            if stats.cell_truncated {
                xlsx_cell_truncated = true;
            }
            drop(sheet);
            drop(result);
            if cancelled {
                break;
            }
        }
        if !cancelled {
            wb.save_to_path(&out_path)?;
        }
    } else {
        let mut writer = create_utf8_sql_writer(&out_path)?;
        if req.table.is_none() && req.create_db_if_not_exists {
            write_database_header(&mut writer, &req.database)?;
        }

        // 先批量拉取 DDL（避免在流式读取期间占用连接）
        let mut ddl_map: Vec<String> = Vec::with_capacity(objects.len());
        for (tbl_name, _is_view) in &objects {
            if include_struct {
                let tbl_ident = escape_mysql_ident(tbl_name);
                let ddl_row: Option<Row> = conn
                    .query_first(format!("SHOW CREATE TABLE {}.{}", db_ident, tbl_ident))
                    .await
                    .map_err(|e| format!("读取 `{}` 建表语句失败：{}", tbl_name, e))?;
                let ddl_str = ddl_row
                    .and_then(|r| r.get::<String, _>(1))
                    .unwrap_or_default();
                ddl_map.push(ddl_str);
            } else {
                ddl_map.push(String::new());
            }
        }

        for (obj_idx, (tbl_name, is_view)) in objects.iter().enumerate() {
            if state.long_task_cancel.load(Ordering::SeqCst) {
                cancelled = true;
                break;
            }

            if include_struct && !ddl_map[obj_idx].is_empty() {
                write_table_ddl(
                    &mut writer,
                    tbl_name,
                    *is_view,
                    req.drop_if_exists,
                    &ddl_map[obj_idx],
                )?;
            }

            if include_data && !*is_view {
                let tbl_ident = escape_mysql_ident(tbl_name);
                let select_sql = format!("SELECT * FROM {}.{}", db_ident, tbl_ident);
                let mut result = conn
                    .query_iter(&select_sql)
                    .await
                    .map_err(|e| format!("读取 `{}` 数据失败：{}", tbl_name, e))?;

                let cols = result.columns_ref().to_vec();
                let col_names: Vec<String> =
                    cols.iter().map(|c| c.name_str().into_owned()).collect();
                let is_bin: Vec<bool> = cols.iter().map(is_binary_column).collect();
                let is_num: Vec<bool> = cols.iter().map(is_numeric_column).collect();

                let mut batch: Vec<Vec<String>> = Vec::with_capacity(batch_size);
                while let Some(row) = result
                    .next()
                    .await
                    .map_err(|e| format!("流式读取 `{}` 行失败：{}", tbl_name, e))?
                {
                    if state.long_task_cancel.load(Ordering::SeqCst) {
                        cancelled = true;
                        break;
                    }
                    let vals = row_to_values(row, col_names.len());
                    let formatted: Vec<String> = vals
                        .iter()
                        .enumerate()
                        .map(|(i, v)| {
                            format_mysql_value_to_sql(
                                v,
                                is_bin.get(i).copied().unwrap_or(false),
                                is_num.get(i).copied().unwrap_or(false),
                            )
                        })
                        .collect();
                    batch.push(formatted);
                    rows_exported += 1;

                    if batch.len() >= batch_size {
                        write_insert_batch(&mut writer, tbl_name, &col_names, &batch)?;
                        batch.clear();
                    }

                    if rows_exported.is_multiple_of(200) {
                        let _ = app.emit(
                            "transfer://export-progress",
                            TransferExportProgress {
                                current_object: tbl_name.clone(),
                                completed_objects: obj_idx,
                                total_objects,
                                rows_exported,
                                percent: (((obj_idx * 100) / total_objects).min(99)) as u8,
                                done: false,
                            },
                        );
                    }
                }
                if !batch.is_empty() && !cancelled {
                    write_insert_batch(&mut writer, tbl_name, &col_names, &batch)?;
                }
                drop(result);
            }

            if cancelled {
                break;
            }
        }

        if !cancelled {
            write_sql_footer(&mut writer)?;
        }
    }

    let _ = conn.query_drop("COMMIT").await;
    let _ = conn.disconnect().await;

    let _ = app.emit(
        "transfer://export-progress",
        TransferExportProgress {
            current_object: String::new(),
            completed_objects: total_objects,
            total_objects,
            rows_exported,
            percent: 100,
            done: true,
        },
    );

    Ok(TransferExportOutcome {
        file_path: out_path.to_string_lossy().into_owned(),
        format: if is_xlsx { "xlsx".into() } else { "sql".into() },
        object_count: total_objects,
        rows_exported,
        elapsed_ms: started.elapsed().as_millis(),
        cancelled,
        omitted_triggers,
        omitted_routines,
        omitted_events,
        xlsx_row_limit_hit,
        xlsx_cell_truncated,
    })
}

fn row_to_values(mut row: Row, len: usize) -> Vec<Value> {
    let mut vals = Vec::with_capacity(len);
    for i in 0..len {
        vals.push(row.take::<Value, _>(i).unwrap_or(Value::NULL));
    }
    vals
}

#[tauri::command]
pub async fn inspect_sql_import(file_path: String) -> Result<SqlImportPreflight, String> {
    let path = normalize_user_path(&file_path);
    if !path.exists() {
        return Err(format!("未找到 SQL 文件：{}", file_path));
    }
    tokio::task::spawn_blocking(move || inspect_sql_file_preflight(&path))
        .await
        .map_err(|e| format!("预检 SQL 文件异常：{}", e))?
}

#[tauri::command]
pub async fn execute_sql_import(
    app: AppHandle,
    state: State<'_, DbManagerState>,
    file_path: String,
    database: Option<String>,
    error_policy: String,
) -> Result<SqlImportOutcome, String> {
    let safety = state.snapshot_safety().await;
    if safety.mode == ExecutionMode::ReadOnly {
        return Err("只读模式保护：禁止流式导入执行 .sql 脚本，请先切换至「正常模式」。".to_string());
    }
    let path = normalize_user_path(&file_path);
    if !path.exists() {
        return Err(format!("未找到 SQL 文件：{}", file_path));
    }
    let abort_on_error = error_policy != "continue";
    let total_bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    state.long_task_cancel.store(false, Ordering::SeqCst);

    let meta = state
        .runtime_meta
        .read()
        .await
        .clone()
        .ok_or_else(|| "请先连接 MySQL 数据库".to_string())?;

    // 若为 Normal 模式，使用独立连接流式执行，不阻塞主编辑器；Sandbox 下仅允许纯 DML 且在主连接运行以受控 autocommit=0
    let use_independent_conn = safety.mode == ExecutionMode::Normal;
    let mut indep_conn: Option<Conn> = None;
    let mut max_allowed_packet: usize = 16 * 1024 * 1024;
    let mut _guard: Option<TransferConnGuard> = None;

    if use_independent_conn {
        let mut conn = Conn::new(meta.opts.clone()).await.map_err(|e| {
            translate_connection_error(
                &e,
                &meta.info.host,
                meta.info.port,
                &meta.info.user,
                database.as_deref().or(meta.info.database.as_deref()),
            )
        })?;
        let cid: u64 = conn.query_first("SELECT CONNECTION_ID()").await.ok().flatten().unwrap_or(0);
        state.active_browse_conn_id.store(cid, Ordering::SeqCst);
        _guard = Some(TransferConnGuard(state.active_browse_conn_id.clone()));

        if let Some(pkt) = conn
            .query_first::<u64, _>("SELECT @@max_allowed_packet")
            .await
            .ok()
            .flatten()
        {
            if pkt > 0 {
                max_allowed_packet = (pkt as usize).min(256 * 1024 * 1024);
            }
        }

        let target_db = database
            .as_ref()
            .filter(|s| !s.trim().is_empty())
            .cloned()
            .or_else(|| meta.info.database.clone());
        if let Some(ref db) = target_db {
            let use_sql = format!("USE {}", escape_mysql_ident(db));
            if let Err(e) = conn.query_drop(&use_sql).await {
                let _ = conn.disconnect().await;
                return Err(format!("切换至目标库 `{}` 失败：{}", db, e));
            }
        }
        indep_conn = Some(conn);
    } else {
        // Sandbox 模式：先校验目标库
        if let Some(ref db) = database.as_ref().filter(|s| !s.trim().is_empty()) {
            let use_sql = format!("USE {}", escape_mysql_ident(db));
            let (_, _, err_opt) =
                run_plan_internal(&state, &[(use_sql, PolicyEffect::None, None)], 10).await?;
            if let Some((_, e)) = err_opt {
                return Err(format!("切换至目标库 `{}` 失败：{}", db, e.raw_error));
            }
        }
    }

    let file = File::open(&path).map_err(|e| format!("打开 SQL 文件失败：{}", e))?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut splitter = StreamingSqlSplitter::new();

    let started = Instant::now();
    let mut executed_count = 0usize;
    let mut errors: Vec<SqlImportErrorItem> = Vec::new();
    let mut bytes_read = 0u64;
    let mut raw_buf = [0u8; 64 * 1024];
    let mut utf8_carry: Vec<u8> = Vec::new();
    let mut cancelled = false;
    let mut last_emit = Instant::now();

    loop {
        if state.long_task_cancel.load(Ordering::SeqCst) {
            cancelled = true;
            break;
        }
        let n = reader
            .read(&mut raw_buf)
            .map_err(|e| format!("读取 .sql 文件失败：{}", e))?;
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
            if splitter.buffered_len() > max_allowed_packet {
                let msg = format!(
                    "单条 SQL 语句大小已超过服务端 max_allowed_packet 限制（{} MB），为防止包溢出已中止导入。",
                    (max_allowed_packet / (1024 * 1024)).max(1)
                );
                if let Some(c) = indep_conn.take() {
                    let _ = c.disconnect().await;
                }
                return Err(msg);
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
            if stmt.len() > max_allowed_packet {
                let msg = format!(
                    "单条 SQL（{} KB）超过 max_allowed_packet 限制（{} KB），已拦截中止。",
                    stmt.len() / 1024,
                    max_allowed_packet / 1024
                );
                if abort_on_error {
                    if let Some(c) = indep_conn.take() {
                        let _ = c.disconnect().await;
                    }
                    return Err(msg);
                }
                errors.push(SqlImportErrorItem {
                    statement_index: executed_count + errors.len() + 1,
                    preview: stmt.chars().take(100).collect(),
                    error: msg,
                });
                continue;
            }

            if let Some(ref mut conn) = indep_conn {
                match conn.query_drop(&stmt).await {
                    Ok(_) => executed_count += 1,
                    Err(e) => {
                        let diag = diagnose_mysql_error_with_code(
                            None,
                            &e.to_string(),
                            &stmt,
                            &SchemaMetadata::default(),
                            database.as_deref(),
                        );
                        let err_text = format!("{}（{}）", diag.explanation, diag.raw_error);
                        errors.push(SqlImportErrorItem {
                            statement_index: executed_count + errors.len() + 1,
                            preview: stmt.chars().take(100).collect(),
                            error: err_text,
                        });
                        if abort_on_error {
                            break;
                        }
                    }
                }
            } else {
                // Sandbox 模式：必须经过 AST 策略拦截 DDL 并走主连接
                let cur_safety = state.snapshot_safety().await;
                let eff = match analyze_statement(&stmt) {
                    Ok(analyzed) => {
                        match evaluate_statement_policy(cur_safety.mode, &analyzed, false, true) {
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
                        }
                    }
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
                            break;
                        }
                    }
                    Ok(_) => executed_count += 1,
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

            if last_emit.elapsed().as_millis() >= 120 {
                last_emit = Instant::now();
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

        if is_eof || cancelled || (abort_on_error && !errors.is_empty()) {
            break;
        }
    }

    if let Some(c) = indep_conn.take() {
        let _ = c.disconnect().await;
    }

    if executed_count > 0 {
        if let Some((opts, active_db)) = state
            .runtime_meta
            .read()
            .await
            .as_ref()
            .map(|m| (m.opts.clone(), m.info.database.clone()))
        {
            crate::db_manager::metadata::spawn_metadata_fetch(
                app.clone(),
                opts,
                active_db,
                state.schema_cache.clone(),
            );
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

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;
    use crate::transfer::sql_io::{
        bytes_to_hex_literal, escape_sql_string, format_mysql_value_to_sql,
    };
    use crate::transfer::xlsx_writer::{
        parse_safe_xlsx_number, sanitize_sheet_name, truncate_xlsx_text, XLSX_MAX_CELL_CHARS,
        XLSX_MAX_ROWS,
    };

    #[test]
    fn test_sql_splitter_bom_quotes_comments_and_delimiter() {
        let script = "\u{FEFF}-- comment with ; semicolon\n\
            # hash ; comment\n\
            CREATE TABLE `t1` (`id` INT, `note` VARCHAR(50) DEFAULT 'a;b');\n\
            /* block ; comment */\n\
            DELIMITER ;;\n\
            CREATE PROCEDURE `p1`()\n\
            BEGIN\n\
              SELECT 'x;;y;';\n\
            END;;\n\
            DELIMITER ;\n\
            INSERT INTO `t1` VALUES (1, 'hello;world');";

        let mut splitter = StreamingSqlSplitter::new();
        let mut out = Vec::new();
        let mut carry = Vec::new();
        for chunk in script.as_bytes().chunks(5) {
            carry.extend_from_slice(chunk);
            let valid = utf8_valid_prefix_len(&carry);
            if valid > 0 {
                let s = std::str::from_utf8(&carry[..valid]).unwrap().to_string();
                carry.drain(..valid);
                out.extend(splitter.push_chunk(&s));
            }
        }
        out.extend(splitter.finish());

        assert_eq!(out.len(), 3);
        assert!(out[0].contains("CREATE TABLE `t1`"));
        assert!(out[1].contains("CREATE PROCEDURE `p1`"));
        assert!(out[2].contains("'hello;world'"));
    }

    #[test]
    fn test_sql_value_escaping_and_type_fidelity() {
        assert_eq!(format_mysql_value_to_sql(&Value::NULL, false, false), "NULL");
        assert_eq!(
            format_mysql_value_to_sql(&Value::Bytes(b"".to_vec()), false, false),
            "''"
        );
        // BIGINT > JS safe integer & DECIMAL raw preservation
        assert_eq!(
            format_mysql_value_to_sql(&Value::Int(9007199254740995), false, true),
            "9007199254740995"
        );
        assert_eq!(
            format_mysql_value_to_sql(&Value::Bytes(b"123456789012345678.90".to_vec()), false, true),
            "123456789012345678.90"
        );
        // BLOB hex literal
        assert_eq!(
            format_mysql_value_to_sql(&Value::Bytes(vec![0x00, 0xff, 0x1a]), true, false),
            "0x00ff1a"
        );
        assert_eq!(bytes_to_hex_literal(&[]), "X''");
        // Special char escaping
        assert_eq!(
            escape_sql_string("a\0b'c\\d\re\nf\x1ag"),
            "'a\\0b\\'c\\\\d\\re\\nf\\Zg'"
        );
    }

    #[test]
    fn test_xlsx_sheet_names_precision_and_limits() {
        let mut used = HashSet::new();
        let n1 = sanitize_sheet_name("a/b\\c?d*e[f]g:h_very_long_table_name_12345", &mut used);
        assert!(n1.chars().count() <= 31);
        assert!(!n1.contains(['/', '\\', '?', '*', '[', ']', ':']));

        let n2 = sanitize_sheet_name("a/b\\c?d*e[f]g:h_very_long_table_name_12345", &mut used);
        assert_ne!(n1, n2);
        assert!(n2.chars().count() <= 31);
        assert!(n2.ends_with("_2"));

        // <=15 digits -> numeric; >15 digits or formula prefix -> text (None)
        assert_eq!(parse_safe_xlsx_number("123456789012345"), Some(123456789012345.0));
        assert_eq!(parse_safe_xlsx_number("9007199254740995"), None);
        assert_eq!(parse_safe_xlsx_number("1234567890123456.78"), None);
        assert_eq!(parse_safe_xlsx_number("=SUM(A1:A2)"), None);
        assert_eq!(parse_safe_xlsx_number("@cmd"), None);

        // Cell char truncation & row limit check
        let long_text = "x".repeat(XLSX_MAX_CELL_CHARS + 50);
        let (trunc, was_trunc) = truncate_xlsx_text(&long_text);
        assert!(was_trunc);
        assert_eq!(trunc.chars().count(), XLSX_MAX_CELL_CHARS);

        let tmp = std::env::temp_dir().join("cuesql_xlsx_limit_test.xlsx");
        let mut wb = StreamingXlsxWorkbook::new();
        let mut sheet = wb.begin_sheet("t", &["c1".into()]).unwrap();
        // Verify row cap guard logic via CellValue write
        for _ in 0..3 {
            assert!(sheet
                .write_cell_values_row(&[ExportCellInput {
                    kind: "text".into(),
                    value: "ok".into(),
                }])
                .unwrap());
        }
        assert_eq!(XLSX_MAX_ROWS, 1_048_576);
        drop(sheet);
        wb.save_to_path(&tmp).unwrap();
        let _ = std::fs::remove_file(&tmp);
    }
}
