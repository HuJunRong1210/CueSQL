use crate::analyzer::{
    analyze_statement, split_statements, DangerousOp, LearningState,
};
use crate::error_doctor::{
    diagnose_mysql_error_with_code, precheck_sql, print_terminal_diagnosis,
    translate_connection_error, ErrorDiagnosis,
};
use crate::settings::SettingsState;
use chrono::Local;
use encoding_rs::{CoderResult, Decoder, GBK, UTF_8};
use mysql_async::consts::ColumnType;
use mysql_async::prelude::Queryable;
use mysql_async::{Column, Conn, Opts, OptsBuilder, Params, Row, Value};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{BufReader, Read};
use std::path::Path;
use std::sync::atomic::Ordering;
use std::time::Instant;
use tauri::{AppHandle, State};

use super::*;

/// 强停当前慢查询：
/// 慢查询运行期间 `query_conn` 的异步互斥锁会持续被执行任务占用；若此处尝试加锁会导致「停止」按钮死锁。
/// 因此故意与 `query_conn` 解耦，改为从轻量 `runtime_meta` 读取服务端 `connection_id`，并独立新建短连接发送 `KILL QUERY`。
#[tauri::command]
pub async fn stop_active_query(state: State<'_, DbManagerState>) -> Result<String, String> {
    state.long_task_cancel.store(true, Ordering::SeqCst);

    let meta = state
        .runtime_meta
        .read()
        .await
        .clone()
        .ok_or_else(|| "当前没有活跃连接".to_string())?;

    let browse_id = state.active_browse_conn_id.load(Ordering::SeqCst);
    let mut target_ids = Vec::new();
    if meta.info.connection_id != 0 {
        target_ids.push(meta.info.connection_id);
    }
    if browse_id != 0 && browse_id != meta.info.connection_id {
        target_ids.push(browse_id);
    }

    if target_ids.is_empty() {
        return Err("未能获取有效的服务端 CONNECTION_ID".to_string());
    }

    let mut killer = Conn::new(meta.opts).await.map_err(|e| {
        translate_connection_error(
            &e,
            &meta.info.host,
            meta.info.port,
            &meta.info.user,
            meta.info.database.as_deref(),
        )
    })?;
    let mut killed = Vec::new();
    for tid in target_ids {
        if killer.query_drop(format!("KILL QUERY {}", tid)).await.is_ok() {
            killed.push(tid.to_string());
        }
    }
    let _ = killer.disconnect().await;

    if killed.is_empty() {
        return Err("发送 KILL QUERY 中断信号失败（查询可能已结束）".to_string());
    }
    Ok(format!("已发送中断信号 KILL QUERY {}", killed.join(", ")))
}

fn first_keyword_upper(sql: &str) -> String {
    sql.split_whitespace()
        .next()
        .unwrap_or("")
        .trim_start_matches('(')
        .to_ascii_uppercase()
}

#[derive(Debug, Clone)]
pub(crate) struct MysqlExecError {
    pub code: Option<u16>,
    pub raw_error: String,
}

pub(crate) fn map_mysql_error(err: mysql_async::Error) -> MysqlExecError {
    let raw_error = err.to_string();
    match err {
        mysql_async::Error::Server(server_err) => MysqlExecError {
            code: Some(server_err.code),
            raw_error,
        },
        _ => MysqlExecError {
            code: None,
            raw_error,
        },
    }
}

pub(crate) fn extract_use_database_name(sql: &str) -> Option<String> {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let skip_ws_and_comments = |mut pos: usize| -> usize {
        loop {
            while pos < len && bytes[pos].is_ascii_whitespace() {
                pos += 1;
            }
            if pos + 1 < len && bytes[pos] == b'-' && bytes[pos + 1] == b'-' {
                while pos < len && bytes[pos] != b'\n' {
                    pos += 1;
                }
                continue;
            }
            if pos < len && bytes[pos] == b'#' {
                while pos < len && bytes[pos] != b'\n' {
                    pos += 1;
                }
                continue;
            }
            if pos + 1 < len && bytes[pos] == b'/' && bytes[pos + 1] == b'*' {
                pos += 2;
                while pos + 1 < len && !(bytes[pos] == b'*' && bytes[pos + 1] == b'/') {
                    pos += 1;
                }
                pos = (pos + 2).min(len);
                continue;
            }
            break;
        }
        pos
    };

    let mut i = skip_ws_and_comments(0);
    if i + 3 > len || !sql.get(i..i + 3).map(|s| s.eq_ignore_ascii_case("USE")).unwrap_or(false) {
        return None;
    }
    let after_use = i + 3;
    if after_use >= len || (!bytes[after_use].is_ascii_whitespace() && bytes[after_use] != b'`' && bytes[after_use] != b'/') {
        return None;
    }
    i = skip_ws_and_comments(after_use);
    if i >= len {
        return None;
    }
    let name = if bytes[i] == b'`' {
        let start = i + 1;
        let mut end = start;
        while end < len {
            if bytes[end] == b'`' {
                if end + 1 < len && bytes[end + 1] == b'`' {
                    end += 2;
                    continue;
                }
                break;
            }
            end += 1;
        }
        sql[start..end].replace("``", "`")
    } else {
        let start = i;
        while i < len && !bytes[i].is_ascii_whitespace() && bytes[i] != b';' {
            i += 1;
        }
        sql[start..i].trim_matches(['"', '\'']).to_string()
    };
    let trimmed = name.trim().to_string();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

fn compute_statement_lines(full_sql: &str, statements: &[String], base_line: Option<u32>) -> Vec<Option<u32>> {
    let Some(base) = base_line else {
        return vec![None; statements.len()];
    };
    let mut search_from = 0usize;
    let mut lines = Vec::with_capacity(statements.len());
    for stmt in statements {
        let offset = full_sql[search_from..]
            .find(stmt.as_str())
            .map(|rel| search_from + rel)
            .unwrap_or(search_from);
        let newlines_before = full_sql[..offset].bytes().filter(|&b| b == b'\n').count() as u32;
        lines.push(Some(base + newlines_before));
        search_from = (offset + stmt.len()).min(full_sql.len());
    }
    lines
}

/// 执行流水线：
/// 1. precheck_sql 静态预检
/// 2. split_statements 多语句切分
/// 3. 对切分出的每一条语句做 AST 模式与高危校验
/// 4. 执行（含断连静默重连状态全同步）
/// 5. 失败时交由 diagnose_mysql_error_with_code 生成中文诊断与 fixed_sql
#[tauri::command]
pub async fn execute_sql(
    state: State<'_, DbManagerState>,
    settings_state: State<'_, SettingsState>,
    learning_state: State<'_, LearningState>,
    habit_state: State<'_, crate::completion_habits::CompletionHabitState>,
    sql: String,
    confirm_dangerous: Option<bool>,
    start_line: Option<u32>,
) -> Result<ExecuteOutcome, String> {
    let cfg = settings_state.get_snapshot().await;
    let max_rows = cfg.editor.max_rows.clamp(100, 2000);
    let current_safety = state.snapshot_safety().await;

    // 1. 静态预检
    if let Some(diag) = precheck_sql(&sql, cfg.safety.enable_static_precheck) {
        print_terminal_diagnosis(&diag);
        return Ok(ExecuteOutcome {
            status: "diagnosis".to_string(),
            result: None,
            diagnosis: Some(diag),
            dangerous_warnings: Vec::new(),
            safety_state: current_safety,
            sandbox_reconnected: false,
            current_database: None,
        });
    }

    // 2. 多语句安全切分
    let statements = match split_statements(&sql) {
        Ok(list) => list,
        Err(err) => {
            let diag = ErrorDiagnosis {
                source: "precheck".to_string(),
                code: None,
                title: "SQL 词法切分失败".to_string(),
                explanation: err.clone(),
                suggestion: "请检查 SQL 中的引号或注释是否完整。".to_string(),
                fixed_sql: None,
                raw_error: err,
            };
            print_terminal_diagnosis(&diag);
            return Ok(ExecuteOutcome {
                status: "diagnosis".to_string(),
                result: None,
                diagnosis: Some(diag),
                dangerous_warnings: Vec::new(),
                safety_state: current_safety,
                sandbox_reconnected: false,
                current_database: None,
            });
        }
    };

    if statements.is_empty() {
        return Err("没有可执行的有效 SQL 语句。".to_string());
    }

    // 3. 逐条 AST 解析与三态策略 / 高危校验（全量通过后才允许落库执行）
    let stmt_lines = compute_statement_lines(&sql, &statements, start_line);
    let mut plan: Vec<(String, PolicyEffect, Option<u32>)> = Vec::with_capacity(statements.len());
    let mut all_dangerous: Vec<DangerousOp> = Vec::new();
    let confirmed_danger = confirm_dangerous.unwrap_or(false);

    for (stmt_sql, stmt_line) in statements.iter().zip(stmt_lines.into_iter()) {
        match analyze_statement(stmt_sql) {
            Ok(analyzed) => {
                match evaluate_statement_policy(
                    current_safety.mode,
                    &analyzed,
                    cfg.safety.confirm_dangerous_sql,
                    confirmed_danger,
                ) {
                    PolicyCheckResult::Allow(eff) => plan.push((stmt_sql.clone(), eff, stmt_line)),
                    PolicyCheckResult::NeedsDangerConfirm(ops) => {
                        all_dangerous.extend(ops);
                        plan.push((stmt_sql.clone(), PolicyEffect::None, stmt_line));
                    }
                    PolicyCheckResult::Block(reason) => {
                        let diag = ErrorDiagnosis {
                            source: "policy".to_string(),
                            code: None,
                            title: format!("执行模式安全拦截（{:?}）", current_safety.mode),
                            explanation: reason.clone(),
                            suggestion: "请根据顶部环境色标确认需要执行的操作，再切换至合适的执行模式。".to_string(),
                            fixed_sql: None,
                            raw_error: reason,
                        };
                        print_terminal_diagnosis(&diag);
                        return Ok(ExecuteOutcome {
                            status: "diagnosis".to_string(),
                            result: None,
                            diagnosis: Some(diag),
                            dangerous_warnings: Vec::new(),
                            safety_state: current_safety,
                            sandbox_reconnected: false,
                            current_database: None,
                        });
                    }
                }
            }
            Err(_) => {
                // AST 未能完整解析时，仍按首关键字拦截非只读/高危前缀；其余交由 MySQL 报错并由 error_doctor 诊断
                let kw = first_keyword_upper(stmt_sql);
                let is_write_or_ddl_kw = matches!(
                    kw.as_str(),
                    "INSERT"
                        | "UPDATE"
                        | "DELETE"
                        | "REPLACE"
                        | "DROP"
                        | "TRUNCATE"
                        | "ALTER"
                        | "CREATE"
                        | "RENAME"
                        | "GRANT"
                        | "REVOKE"
                );
                if current_safety.mode == ExecutionMode::ReadOnly && is_write_or_ddl_kw {
                    let reason = format!(
                        "只读模式保护已拦截 `{}` 语句：当前仅允许查询操作。",
                        kw
                    );
                    let diag = ErrorDiagnosis {
                        source: "policy".to_string(),
                        code: None,
                        title: "执行模式安全拦截（只读模式）".to_string(),
                        explanation: reason.clone(),
                        suggestion: "如需修改数据，请切换至正常或沙盒模式。".to_string(),
                        fixed_sql: None,
                        raw_error: reason,
                    };
                    print_terminal_diagnosis(&diag);
                    return Ok(ExecuteOutcome {
                        status: "diagnosis".to_string(),
                        result: None,
                        diagnosis: Some(diag),
                        dangerous_warnings: Vec::new(),
                        safety_state: current_safety,
                        sandbox_reconnected: false,
                        current_database: None,
                    });
                }
                if current_safety.mode == ExecutionMode::Sandbox
                    && matches!(
                        kw.as_str(),
                        "DROP" | "TRUNCATE" | "ALTER" | "CREATE" | "RENAME" | "BEGIN" | "START"
                    )
                {
                    let reason = format!(
                        "沙盒模式已拦截 `{}` 语句，以防触发 MySQL 隐式提交。",
                        kw
                    );
                    let diag = ErrorDiagnosis {
                        source: "policy".to_string(),
                        code: None,
                        title: "执行模式安全拦截（沙盒模式）".to_string(),
                        explanation: reason.clone(),
                        suggestion: "请退出沙盒模式后再执行 DDL 或手动开启事务。".to_string(),
                        fixed_sql: None,
                        raw_error: reason,
                    };
                    print_terminal_diagnosis(&diag);
                    return Ok(ExecuteOutcome {
                        status: "diagnosis".to_string(),
                        result: None,
                        diagnosis: Some(diag),
                        dangerous_warnings: Vec::new(),
                        safety_state: current_safety,
                        sandbox_reconnected: false,
                        current_database: None,
                    });
                }
                let fallback_effect = if current_safety.mode == ExecutionMode::Sandbox {
                    if matches!(
                        kw.as_str(),
                        "INSERT" | "UPDATE" | "DELETE" | "REPLACE"
                    ) {
                        PolicyEffect::MarkDirty
                    } else if matches!(kw.as_str(), "COMMIT" | "ROLLBACK") {
                        PolicyEffect::ClearDirty
                    } else {
                        PolicyEffect::None
                    }
                } else {
                    PolicyEffect::None
                };
                plan.push((stmt_sql.clone(), fallback_effect, stmt_line));
            }
        }
    }

    if !all_dangerous.is_empty() {
        return Ok(ExecuteOutcome {
            status: "needs_danger_confirm".to_string(),
            result: None,
            diagnosis: None,
            dangerous_warnings: all_dangerous,
            safety_state: current_safety,
            sandbox_reconnected: false,
            current_database: None,
        });
    }

    // 4. 按顺序在主连接上流式执行每一条已通过校验的语句
    let total_started = Instant::now();
    let (mut last_result, mut sandbox_reconnected, failing_idx_and_err) =
        run_plan_internal(&state, &plan, max_rows).await?;

    if let Some((fail_idx, exec_err)) = failing_idx_and_err {
        let failing_stmt = &plan[fail_idx].0;
        let active_db = state
            .runtime_meta
            .read()
            .await
            .as_ref()
            .and_then(|m| m.info.database.clone());
        let meta_snapshot = state.schema_cache.read().await.clone();
        let mut diag = diagnose_mysql_error_with_code(
            exec_err.code,
            &exec_err.raw_error,
            failing_stmt,
            &meta_snapshot,
            active_db.as_deref(),
        );

        // 若多语句中某条出错且生成了局部修复，拼回本次执行的完整语句组，保障前端局部区间精准替换
        if plan.len() > 1 {
            if let Some(fixed_part) = diag.fixed_sql.take() {
                let mut rebuilt = Vec::with_capacity(plan.len());
                for (i, (orig, _, _)) in plan.iter().enumerate() {
                    if i == fail_idx {
                        rebuilt.push(fixed_part.clone());
                    } else {
                        rebuilt.push(orig.clone());
                    }
                }
                diag.fixed_sql = Some(rebuilt.join(";\n"));
            }
        }

        print_terminal_diagnosis(&diag);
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

    if let Some(ref mut res) = last_result {
        res.elapsed_ms = total_started.elapsed().as_millis();
        res.sandbox_reconnected = sandbox_reconnected;
        res.safety_state = state.snapshot_safety().await;
    }

    // 全部语句成功执行后，记录至学习统计与自主补全习惯（后台非阻塞 AST 解析）
    let mut active_db_for_habits = state
        .runtime_meta
        .read()
        .await
        .as_ref()
        .and_then(|m| m.info.database.clone());
    let smart_habits_enabled = cfg.editor.smart_completion_habits;
    let mut switched_db: Option<String> = None;
    let mut ddl_hit = false;
    let mut db_level_ddl = false;
    for (stmt_sql, _, _) in &plan {
        learning_state.record_sql(stmt_sql).await;
        let (is_ddl, is_db_ddl) = crate::analyzer::detect_ddl_invalidation(stmt_sql);
        if is_ddl {
            ddl_hit = true;
            db_level_ddl |= is_db_ddl;
        }
        if let Some(db) = extract_use_database_name(stmt_sql) {
            active_db_for_habits = Some(db.clone());
            switched_db = Some(db);
        } else if smart_habits_enabled {
            habit_state.spawn_record_sql_ast(stmt_sql.clone(), active_db_for_habits.clone());
        }
    }

    if ddl_hit {
        let mut cache = state.schema_cache.write().await;
        if db_level_ddl {
            *cache = SchemaMetadata::default();
        } else if let Some(ref db) = active_db_for_habits {
            cache.tables.remove(db);
            cache.table_infos.remove(db);
            let prefix = format!("{}.", db);
            cache.columns.retain(|k, _| !k.starts_with(&prefix));
            cache.indexes.retain(|k, _| !k.starts_with(&prefix));
            cache.foreign_keys.retain(|k, _| !k.starts_with(&prefix));
        }
    }

    if let Some(ref db) = switched_db {
        settings_state.record_active_database(Some(db.clone())).await;
    }

    let current_database = state
        .runtime_meta
        .read()
        .await
        .as_ref()
        .and_then(|m| m.info.database.clone());

    Ok(ExecuteOutcome {
        status: "ok".to_string(),
        result: last_result,
        diagnosis: None,
        dangerous_warnings: Vec::new(),
        safety_state: state.snapshot_safety().await,
        sandbox_reconnected: std::mem::take(&mut sandbox_reconnected),
        current_database,
    })
}


#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CsvColumnPlan {
    pub original_name: String,
    pub column_name: String,
    pub data_type: String,
    pub nullable: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CsvPreview {
    pub file_path: String,
    pub encoding_name: String,
    pub table_name: String,
    pub columns: Vec<CsvColumnPlan>,
    pub sample_rows: Vec<Vec<String>>,
    pub sampled_row_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CsvImportResult {
    pub database: String,
    pub table_name: String,
    pub imported_rows: usize,
    pub elapsed_ms: u128,
}

pub fn escape_mysql_ident(name: &str) -> String {
    format!("`{}`", name.replace('`', "``"))
}

pub fn sanitize_ident_name(raw: &str, fallback: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return fallback.to_string();
    }
    let cleaned: String = trimmed
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '_' || !c.is_ascii() {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        fallback.to_string()
    } else {
        cleaned
    }
}

/// 识别 UTF-8 BOM / 严格 UTF-8 / GBK（兼容切片尾部可能截断的多字节边界）
pub fn detect_and_decode_csv_sample(raw_bytes: &[u8]) -> (&'static str, String) {
    if let Some(stripped) = raw_bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        let (cow, _, _) = UTF_8.decode(stripped);
        return ("UTF-8-BOM", cow.into_owned());
    }

    // 剥离采样末尾最多 3 个不完整的 UTF-8 尾字节，避免长中文文件因采样截断误判为 GBK
    let mut check_len = raw_bytes.len();
    for _ in 0..3 {
        if check_len == 0 {
            break;
        }
        if std::str::from_utf8(&raw_bytes[..check_len]).is_ok() {
            let text = std::str::from_utf8(&raw_bytes[..check_len])
                .unwrap()
                .to_string();
            return ("UTF-8", text);
        }
        check_len -= 1;
    }

    let (cow, _) = GBK.decode_without_bom_handling(raw_bytes);
    ("GBK", cow.into_owned())
}

pub fn infer_csv_column_type(values: &[&str]) -> (&'static str, bool) {
    let mut nullable = false;
    let mut non_empty = 0usize;
    let mut all_int = true;
    let mut all_decimal = true;
    let mut all_datetime = true;
    let mut max_char_len = 0usize;

    for &raw in values {
        let v = raw.trim();
        if v.is_empty() || v.eq_ignore_ascii_case("NULL") {
            nullable = true;
            continue;
        }
        non_empty += 1;
        max_char_len = max_char_len.max(v.chars().count());

        if v.parse::<i64>().is_err() {
            all_int = false;
        }
        if v.parse::<f64>().is_err() || v.eq_ignore_ascii_case("nan") || v.eq_ignore_ascii_case("inf") {
            all_decimal = false;
        }
        if !looks_like_datetime(v) {
            all_datetime = false;
        }
    }

    if non_empty == 0 {
        return ("VARCHAR(255)", true);
    }
    if all_int {
        ("BIGINT", nullable)
    } else if all_decimal {
        ("DECIMAL(18,4)", nullable)
    } else if all_datetime {
        ("DATETIME", nullable)
    } else if max_char_len > 255 {
        ("TEXT", nullable)
    } else {
        ("VARCHAR(255)", nullable)
    }
}

fn looks_like_datetime(v: &str) -> bool {
    let b = v.as_bytes();
    if b.len() < 10 {
        return false;
    }
    let is_date_prefix = b[0..4].iter().all(|c| c.is_ascii_digit())
        && (b[4] == b'-' || b[4] == b'/')
        && b[5..7].iter().all(|c| c.is_ascii_digit())
        && (b[7] == b'-' || b[7] == b'/')
        && b[8..10].iter().all(|c| c.is_ascii_digit());
    if !is_date_prefix {
        return false;
    }
    if b.len() == 10 {
        return true;
    }
    b.len() >= 19 && (b[10] == b' ' || b[10] == b'T') && b[13] == b':' && b[16] == b':'
}

pub(crate) fn build_csv_preview_from_text(
    file_path: String,
    encoding_name: String,
    table_name: String,
    decoded_sample: &str,
    max_sample_rows: usize,
) -> Result<CsvPreview, String> {
    let mut rdr = csv::ReaderBuilder::new()
        .has_headers(true)
        .flexible(true)
        .from_reader(decoded_sample.as_bytes());

    let headers = rdr
        .headers()
        .map_err(|e| format!("解析 CSV 表头失败：{}", e))?
        .clone();
    if headers.is_empty() {
        return Err("CSV 文件表头为空，无法建表。".to_string());
    }

    let mut used_names = HashSet::new();
    let mut orig_headers = Vec::with_capacity(headers.len());
    let mut clean_headers = Vec::with_capacity(headers.len());

    for (idx, h) in headers.iter().enumerate() {
        let orig = h.to_string();
        let base = sanitize_ident_name(h, &format!("col_{}", idx + 1));
        let mut candidate = base.clone();
        let mut seq = 2;
        while !used_names.insert(candidate.to_ascii_lowercase()) {
            candidate = format!("{}_{}", base, seq);
            seq += 1;
        }
        orig_headers.push(orig);
        clean_headers.push(candidate);
    }

    let mut sampled: Vec<Vec<String>> = Vec::new();
    for rec in rdr.records().take(max_sample_rows).flatten() {
        let mut row_vals = Vec::with_capacity(clean_headers.len());
        for col_i in 0..clean_headers.len() {
            row_vals.push(rec.get(col_i).unwrap_or("").to_string());
        }
        sampled.push(row_vals);
    }

    let mut columns = Vec::with_capacity(clean_headers.len());
    for col_i in 0..clean_headers.len() {
        let col_slice: Vec<&str> = sampled.iter().map(|r| r[col_i].as_str()).collect();
        let (data_type, nullable) = infer_csv_column_type(&col_slice);
        columns.push(CsvColumnPlan {
            original_name: orig_headers[col_i].clone(),
            column_name: clean_headers[col_i].clone(),
            data_type: data_type.to_string(),
            nullable,
        });
    }

    let sampled_row_count = sampled.len();
    sampled.truncate(8);

    Ok(CsvPreview {
        file_path,
        encoding_name,
        table_name,
        columns,
        sample_rows: sampled,
        sampled_row_count,
    })
}

#[tauri::command]
pub async fn preview_csv_import(
    state: State<'_, DbManagerState>,
    file_path: String,
) -> Result<CsvPreview, String> {
    let safety = state.snapshot_safety().await;
    check_ddl_operation_allowed(&safety, "CSV 建表导入")?;

    let path = Path::new(&file_path);
    if !path.exists() {
        return Err("未找到指定的 CSV 文件".to_string());
    }

    // 仅流式采样读取前 256 KB（至多解析前 150 行），严禁将大文件全量读入内存
    let file = File::open(path).map_err(|e| format!("打开 CSV 文件失败：{}", e))?;
    let mut sample_bytes = Vec::with_capacity(64 * 1024);
    file.take(256 * 1024)
        .read_to_end(&mut sample_bytes)
        .map_err(|e| format!("读取 CSV 采样数据失败：{}", e))?;

    let (encoding_name, decoded_text) = detect_and_decode_csv_sample(&sample_bytes);
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("csv_import");
    let table_name = sanitize_ident_name(stem, "csv_import");

    build_csv_preview_from_text(
        file_path,
        encoding_name.to_string(),
        table_name,
        &decoded_text,
        150,
    )
}

/// 增量流式解码 Reader：以固定缓冲流式将 GBK / UTF-8-BOM 文件实时解码为 UTF-8，确保导入大 CSV 时内存恒定
pub(crate) struct EncodedStreamReader<R: Read> {
    inner: R,
    decoder: Option<Decoder>,
    raw_buf: Vec<u8>,
    raw_start: usize,
    raw_end: usize,
    out_buf: Vec<u8>,
    out_pos: usize,
    eof: bool,
    bom_checked: bool,
}

impl<R: Read> EncodedStreamReader<R> {
    pub(crate) fn new(inner: R, encoding_name: &str) -> Self {
        let decoder = match encoding_name {
            "GBK" => Some(GBK.new_decoder_without_bom_handling()),
            _ => None,
        };
        Self {
            inner,
            decoder,
            raw_buf: vec![0u8; 64 * 1024],
            raw_start: 0,
            raw_end: 0,
            out_buf: vec![0u8; 128 * 1024],
            out_pos: 0,
            eof: false,
            bom_checked: encoding_name != "UTF-8-BOM",
        }
    }
}

impl<R: Read> Read for EncodedStreamReader<R> {
    fn read(&mut self, dst: &mut [u8]) -> std::io::Result<usize> {
        // UTF-8 / UTF-8-BOM 直接流式透传（跳过开头的 3 字节 BOM）
        if self.decoder.is_none() {
            let n = self.inner.read(dst)?;
            if !self.bom_checked {
                self.bom_checked = true;
                if n >= 3 && &dst[..3] == b"\xEF\xBB\xBF" {
                    dst.copy_within(3..n, 0);
                    return Ok(n - 3);
                }
            }
            return Ok(n);
        }

        // GBK 增量流式解码
        if self.out_pos > 0 {
            let copy_len = self.out_pos.min(dst.len());
            dst[..copy_len].copy_from_slice(&self.out_buf[..copy_len]);
            self.out_buf.copy_within(copy_len..self.out_pos, 0);
            self.out_pos -= copy_len;
            return Ok(copy_len);
        }

        loop {
            if self.raw_start >= self.raw_end && !self.eof {
                let n = self.inner.read(&mut self.raw_buf)?;
                self.raw_start = 0;
                self.raw_end = n;
                if n == 0 {
                    self.eof = true;
                }
            }

            let decoder = self.decoder.as_mut().unwrap();
            let src = &self.raw_buf[self.raw_start..self.raw_end];
            let (res, read, written, _) =
                decoder.decode_to_utf8(src, &mut self.out_buf, self.eof);
            self.raw_start += read;

            if written > 0 {
                let copy_len = written.min(dst.len());
                dst[..copy_len].copy_from_slice(&self.out_buf[..copy_len]);
                if written > copy_len {
                    self.out_buf.copy_within(copy_len..written, 0);
                    self.out_pos = written - copy_len;
                }
                return Ok(copy_len);
            }

            if self.eof && matches!(res, CoderResult::InputEmpty) {
                return Ok(0);
            }
        }
    }
}

fn csv_cell_to_mysql_value(cell: &str, data_type: &str, nullable: bool) -> Value {
    let trimmed = cell.trim();
    if (trimmed.is_empty() || trimmed.eq_ignore_ascii_case("NULL")) && nullable {
        if data_type.starts_with("BIGINT")
            || data_type.starts_with("DECIMAL")
            || data_type.starts_with("DATETIME")
        {
            return Value::NULL;
        }
        if trimmed.eq_ignore_ascii_case("NULL") {
            return Value::NULL;
        }
    }
    Value::Bytes(cell.as_bytes().to_vec())
}

#[tauri::command]
pub async fn execute_csv_import(
    app: AppHandle,
    state: State<'_, DbManagerState>,
    file_path: String,
    database: Option<String>,
    table_name: String,
    columns: Vec<CsvColumnPlan>,
    encoding_name: String,
) -> Result<CsvImportResult, String> {
    let safety = state.snapshot_safety().await;
    check_ddl_operation_allowed(&safety, "CSV 建表导入")?;

    if columns.is_empty() {
        return Err("缺少建表字段定义".to_string());
    }

    let target_db = database
        .filter(|d| !d.trim().is_empty())
        .or_else(|| {
            state
                .runtime_meta
                .try_read()
                .ok()
                .and_then(|g| g.as_ref().and_then(|m| m.info.database.clone()))
        })
        .ok_or_else(|| "请先在顶部下拉框选择目标数据库，再导入 CSV。".to_string())?;

    let safe_table = sanitize_ident_name(&table_name, "csv_import");
    let db_ident = escape_mysql_ident(&target_db);
    let tbl_ident = escape_mysql_ident(&safe_table);

    let mut col_defs = Vec::with_capacity(columns.len());
    let mut col_idents = Vec::with_capacity(columns.len());
    for (idx, col) in columns.iter().enumerate() {
        let cname = sanitize_ident_name(&col.column_name, &format!("col_{}", idx + 1));
        let cident = escape_mysql_ident(&cname);
        let null_sql = if col.nullable { "NULL" } else { "NOT NULL" };
        let dtype = match col.data_type.as_str() {
            "BIGINT" | "DECIMAL(18,4)" | "DATETIME" | "TEXT" | "VARCHAR(255)" => {
                col.data_type.as_str()
            }
            _ => "VARCHAR(255)",
        };
        col_defs.push(format!("{} {} {}", cident, dtype, null_sql));
        col_idents.push(cident);
    }

    let create_sql = format!(
        "CREATE TABLE IF NOT EXISTS {}.{} ({}) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4",
        db_ident,
        tbl_ident,
        col_defs.join(", ")
    );

    let started = Instant::now();
    let mut conn_guard = state.query_conn.lock().await;
    let conn = conn_guard
        .as_mut()
        .ok_or_else(|| "尚未连接 MySQL 数据库".to_string())?;

    conn.query_drop(&create_sql)
        .await
        .map_err(|e| format!("自动建表失败：{}", e))?;

    let file = File::open(&file_path).map_err(|e| format!("打开 CSV 文件失败：{}", e))?;
    let stream = EncodedStreamReader::new(BufReader::new(file), &encoding_name);
    let mut rdr = csv::ReaderBuilder::new()
        .has_headers(true)
        .flexible(true)
        .from_reader(stream);

    let row_placeholders = format!("({})", vec!["?"; columns.len()].join(", "));
    let insert_prefix = format!(
        "INSERT INTO {}.{} ({}) VALUES ",
        db_ident,
        tbl_ident,
        col_idents.join(", ")
    );

    const BATCH_SIZE: usize = 500;
    let mut batch_rows = 0usize;
    let mut batch_params: Vec<Value> = Vec::with_capacity(BATCH_SIZE * columns.len());
    let mut imported_rows = 0usize;

    for rec_res in rdr.records() {
        let rec = rec_res.map_err(|e| format!("流式解析 CSV 行失败：{}", e))?;
        for (idx, col) in columns.iter().enumerate() {
            let cell = rec.get(idx).unwrap_or("");
            batch_params.push(csv_cell_to_mysql_value(cell, &col.data_type, col.nullable));
        }
        batch_rows += 1;
        imported_rows += 1;

        if batch_rows >= BATCH_SIZE {
            let values_sql = vec![row_placeholders.as_str(); batch_rows].join(", ");
            let full_insert = format!("{}{}", insert_prefix, values_sql);
            conn.exec_drop(&full_insert, Params::Positional(std::mem::take(&mut batch_params)))
                .await
                .map_err(|e| format!("批量写入第 {} 行附近失败：{}", imported_rows, e))?;
            batch_rows = 0;
        }
    }

    if batch_rows > 0 {
        let values_sql = vec![row_placeholders.as_str(); batch_rows].join(", ");
        let full_insert = format!("{}{}", insert_prefix, values_sql);
        conn.exec_drop(&full_insert, Params::Positional(batch_params))
            .await
            .map_err(|e| format!("批量写入尾批数据失败：{}", e))?;
    }

    drop(conn_guard);

    let opts_for_refresh = state
        .runtime_meta
        .read()
        .await
        .as_ref()
        .map(|m| (m.opts.clone(), m.info.database.clone()));
    if let Some((opts, active_db)) = opts_for_refresh {
        spawn_metadata_fetch(app, opts, active_db, state.schema_cache.clone());
    }

    Ok(CsvImportResult {
        database: target_db,
        table_name: safe_table,
        imported_rows,
        elapsed_ms: started.elapsed().as_millis(),
    })
}

pub(crate) async fn run_plan_internal(
    state: &DbManagerState,
    plan: &[(String, PolicyEffect, Option<u32>)],
    max_rows: usize,
) -> Result<(Option<QueryExecutionResult>, bool, Option<(usize, MysqlExecError)>), String> {
    if state
        .is_executing
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("当前已有 SQL 正在执行，请等待完成或点击“停止”。".to_string());
    }
    state.safety_state.write().await.is_executing = true;
    let _exec_guard = ExecFlagGuard(state.is_executing.clone(), state.safety_state.clone());

    let mut conn_guard = state.query_conn.lock().await;
    if conn_guard.is_none() {
        return Err("尚未连接 MySQL 数据库".to_string());
    }

    // 断连保护与静默重连状态全同步：
    // 1. 重新获取 SELECT CONNECTION_ID() 更新 runtime_meta（确保 KILL QUERY 有效）
    // 2. 恢复当前选中数据库 (USE <db>)
    // 3. 若当前处于沙盒模式，重置 has_uncommitted = false、重发 SET autocommit = 0 并标记 sandbox_reconnected = true
    let mut sandbox_reconnected = false;
    if let Some(conn) = conn_guard.as_mut() {
        if conn.ping().await.is_err() {
            if let Some(meta) = state.runtime_meta.read().await.clone() {
                let mut new_conn = Conn::new(meta.opts).await.map_err(|e| {
                    format!(
                        "数据库连接已断开，{}",
                        translate_connection_error(
                            &e,
                            &meta.info.host,
                            meta.info.port,
                            &meta.info.user,
                            meta.info.database.as_deref(),
                        )
                    )
                })?;

                if let Some(db) = meta.info.database.as_deref().filter(|s| !s.is_empty()) {
                    let escaped = db.replace('`', "``");
                    let _ = new_conn.query_drop(format!("USE `{}`", escaped)).await;
                }

                let new_id: u64 = new_conn
                    .query_first("SELECT CONNECTION_ID()")
                    .await
                    .ok()
                    .flatten()
                    .unwrap_or(0);
                if let Some(wmeta) = state.runtime_meta.write().await.as_mut() {
                    wmeta.info.connection_id = new_id;
                }

                let cur_mode = state.safety_state.read().await.mode;
                if cur_mode == ExecutionMode::Sandbox {
                    new_conn.query_drop("SET autocommit = 0").await.map_err(|e| {
                        format!(
                            "重连后恢复沙盒事务失败：{}",
                            translate_connection_error(
                                &e,
                                &meta.info.host,
                                meta.info.port,
                                &meta.info.user,
                                meta.info.database.as_deref(),
                            )
                        )
                    })?;
                    let mut ws = state.safety_state.write().await;
                    clear_uncommitted_fields(&mut ws);
                    drop(ws);
                    state.sandbox_changes.write().await.clear();
                    sandbox_reconnected = true;
                } else {
                    let _ = new_conn.query_drop("SET autocommit = 1").await;
                }

                *conn_guard = Some(new_conn);
            }
        }
    }

    let conn = conn_guard.as_mut().unwrap();
    let mut last_result: Option<QueryExecutionResult> = None;
    let sandbox_mode = state.safety_state.read().await.mode == ExecutionMode::Sandbox;

    for (idx, (stmt_sql, effect, stmt_line)) in plan.iter().enumerate() {
        let capture = if sandbox_mode && *effect == PolicyEffect::MarkDirty {
            begin_sandbox_capture(conn, stmt_sql, *stmt_line).await
        } else {
            None
        };
        match execute_single_streaming(conn, stmt_sql, max_rows).await {
            Ok(res) => {
                if let Some(cap) = capture {
                    if let Some(change) =
                        finish_sandbox_capture(conn, cap, res.affected_rows).await
                    {
                        let mut changes = state.sandbox_changes.write().await;
                        changes.push(change);
                        let len = changes.len();
                        if len > 30 {
                            changes.drain(0..len - 30);
                        }
                    }
                }
                state
                    .apply_policy_effect(*effect, *stmt_line, stmt_sql)
                    .await;
                if let Some(db) = extract_use_database_name(stmt_sql) {
                    if let Some(meta) = state.runtime_meta.write().await.as_mut() {
                        meta.info.database = Some(db.clone());
                        let mut builder = OptsBuilder::from_opts(meta.opts.clone());
                        builder = builder.db_name(Some(db));
                        meta.opts = Opts::from(builder);
                    }
                }
                last_result = Some(res);
            }
            Err(exec_err) => {
                return Ok((None, sandbox_reconnected, Some((idx, exec_err))));
            }
        }
    }

    Ok((last_result, sandbox_reconnected, None))
}

pub(crate) async fn execute_single_streaming(
    conn: &mut Conn,
    sql: &str,
    max_rows: usize,
) -> Result<QueryExecutionResult, MysqlExecError> {
    let started = Instant::now();

    // 核心硬要求：使用 mysql_async::Conn::query_iter 流式迭代，只读取前 max_rows + 1 行即停止消费
    let mut result = conn.query_iter(sql).await.map_err(map_mysql_error)?;

    let cols_meta: Vec<Column> = result.columns_ref().to_vec();
    if cols_meta.is_empty() {
        let affected_rows = result.affected_rows();
        result.drop_result().await.map_err(map_mysql_error)?;
        let elapsed_ms = started.elapsed().as_millis();
        return Ok(QueryExecutionResult {
            kind: "affected".to_string(),
            columns: Vec::new(),
            rows: Vec::new(),
            row_count: 0,
            affected_rows,
            truncated: false,
            max_rows,
            elapsed_ms,
            message: format!("执行成功，影响 {} 行（耗时 {} ms）", affected_rows, elapsed_ms),
            sandbox_reconnected: false,
            safety_state: SessionSafetyState::default(),
        });
    }

    let query_columns: Vec<QueryColumn> = cols_meta
        .iter()
        .map(|c| QueryColumn {
            name: c.name_str().into_owned(),
            type_name: format_column_type(c),
        })
        .collect();

    let mut rows: Vec<Vec<CellValue>> = Vec::with_capacity(max_rows.min(512));
    let mut truncated = false;

    while let Some(row) = result.next().await.map_err(map_mysql_error)? {
        if rows.len() >= max_rows {
            truncated = true;
            break;
        }
        rows.push(decode_row(row, &cols_meta));
    }

    result.drop_result().await.map_err(map_mysql_error)?;

    let elapsed_ms = started.elapsed().as_millis();
    let row_count = rows.len();
    let message = if truncated {
        format!(
            "返回 {} 行（结果已硬截断至前 {} 行，耗时 {} ms）",
            row_count, max_rows, elapsed_ms
        )
    } else {
        format!("查询成功，返回 {} 行（耗时 {} ms）", row_count, elapsed_ms)
    };

    Ok(QueryExecutionResult {
        kind: "rows".to_string(),
        columns: query_columns,
        rows,
        row_count,
        affected_rows: 0,
        truncated,
        max_rows,
        elapsed_ms,
        message,
        sandbox_reconnected: false,
        safety_state: SessionSafetyState::default(),
    })
}

fn is_binary_blob_type(ct: ColumnType, character_set: u16) -> bool {
    if matches!(ct, ColumnType::MYSQL_TYPE_BIT | ColumnType::MYSQL_TYPE_GEOMETRY) {
        return true;
    }
    // MySQL 中 TEXT 与 BLOB 共用 BLOB ColumnType，以 character_set == 63 (binary) 严格区分
    character_set == 63
        && matches!(
            ct,
            ColumnType::MYSQL_TYPE_TINY_BLOB
                | ColumnType::MYSQL_TYPE_MEDIUM_BLOB
                | ColumnType::MYSQL_TYPE_LONG_BLOB
                | ColumnType::MYSQL_TYPE_BLOB
                | ColumnType::MYSQL_TYPE_VAR_STRING
                | ColumnType::MYSQL_TYPE_STRING
        )
}

pub(crate) fn format_column_type(col: &Column) -> String {
    match col.column_type() {
        ColumnType::MYSQL_TYPE_LONGLONG => "BIGINT".to_string(),
        ColumnType::MYSQL_TYPE_LONG => "INT".to_string(),
        ColumnType::MYSQL_TYPE_SHORT => "SMALLINT".to_string(),
        ColumnType::MYSQL_TYPE_TINY => "TINYINT".to_string(),
        ColumnType::MYSQL_TYPE_DECIMAL | ColumnType::MYSQL_TYPE_NEWDECIMAL => "DECIMAL".to_string(),
        ColumnType::MYSQL_TYPE_FLOAT => "FLOAT".to_string(),
        ColumnType::MYSQL_TYPE_DOUBLE => "DOUBLE".to_string(),
        ColumnType::MYSQL_TYPE_DATE | ColumnType::MYSQL_TYPE_NEWDATE => "DATE".to_string(),
        ColumnType::MYSQL_TYPE_DATETIME | ColumnType::MYSQL_TYPE_DATETIME2 => "DATETIME".to_string(),
        ColumnType::MYSQL_TYPE_TIMESTAMP | ColumnType::MYSQL_TYPE_TIMESTAMP2 => "TIMESTAMP".to_string(),
        ColumnType::MYSQL_TYPE_TIME | ColumnType::MYSQL_TYPE_TIME2 => "TIME".to_string(),
        ColumnType::MYSQL_TYPE_JSON => "JSON".to_string(),
        ColumnType::MYSQL_TYPE_BLOB
        | ColumnType::MYSQL_TYPE_TINY_BLOB
        | ColumnType::MYSQL_TYPE_MEDIUM_BLOB
        | ColumnType::MYSQL_TYPE_LONG_BLOB => {
            if col.character_set() == 63 {
                "BLOB".to_string()
            } else {
                "TEXT".to_string()
            }
        }
        ColumnType::MYSQL_TYPE_VAR_STRING | ColumnType::MYSQL_TYPE_VARCHAR => {
            if col.character_set() == 63 {
                "VARBINARY".to_string()
            } else {
                "VARCHAR".to_string()
            }
        }
        ColumnType::MYSQL_TYPE_STRING => {
            if col.character_set() == 63 {
                "BINARY".to_string()
            } else {
                "CHAR".to_string()
            }
        }
        other => format!("{:?}", other).replace("MYSQL_TYPE_", ""),
    }
}

pub(crate) fn format_blob_size(len: usize) -> String {
    if len < 1024 {
        format!("<BLOB {} B>", len)
    } else if len < 1024 * 1024 {
        format!("<BLOB {:.1} KB>", len as f64 / 1024.0)
    } else {
        format!("<BLOB {:.2} MB>", len as f64 / (1024.0 * 1024.0))
    }
}

pub(crate) fn decode_row(mut row: Row, cols: &[Column]) -> Vec<CellValue> {
    let mut cells = Vec::with_capacity(cols.len());
    for (idx, col) in cols.iter().enumerate() {
        let val = row.take::<Value, usize>(idx).unwrap_or(Value::NULL);
        cells.push(convert_mysql_value(val, col));
    }
    cells
}

pub fn convert_mysql_value(val: Value, col: &Column) -> CellValue {
    convert_mysql_value_typed(val, col.column_type(), col.character_set())
}

pub fn convert_mysql_value_typed(val: Value, col_type: ColumnType, character_set: u16) -> CellValue {
    match val {
        Value::NULL => CellValue {
            kind: "null".to_string(),
            value: "NULL".to_string(),
        },
        Value::Bytes(bytes) => {
            if is_binary_blob_type(col_type, character_set) {
                CellValue {
                    kind: "blob".to_string(),
                    value: format_blob_size(bytes.len()),
                }
            } else {
                CellValue {
                    kind: "text".to_string(),
                    value: String::from_utf8_lossy(&bytes).into_owned(),
                }
            }
        }
        Value::Int(i) => CellValue {
            kind: "text".to_string(),
            value: i.to_string(),
        },
        Value::UInt(u) => CellValue {
            kind: "text".to_string(),
            value: u.to_string(),
        },
        Value::Float(f) => CellValue {
            kind: "text".to_string(),
            value: f.to_string(),
        },
        Value::Double(d) => CellValue {
            kind: "text".to_string(),
            value: d.to_string(),
        },
        Value::Date(y, m, d, hh, mm, ss, micro) => {
            let text = if hh == 0 && mm == 0 && ss == 0 && micro == 0 {
                format!("{:04}-{:02}-{:02}", y, m, d)
            } else if micro == 0 {
                format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02}", y, m, d, hh, mm, ss)
            } else {
                format!(
                    "{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:06}",
                    y, m, d, hh, mm, ss, micro
                )
            };
            CellValue {
                kind: "text".to_string(),
                value: text,
            }
        }
        Value::Time(neg, days, hh, mm, ss, micro) => {
            let sign = if neg { "-" } else { "" };
            let total_hours = days * 24 + u32::from(hh);
            let text = if micro == 0 {
                format!("{}{:02}:{:02}:{:02}", sign, total_hours, mm, ss)
            } else {
                format!(
                    "{}{:02}:{:02}:{:02}.{:06}",
                    sign, total_hours, mm, ss, micro
                )
            };
            CellValue {
                kind: "text".to_string(),
                value: text,
            }
        }
    }
}

#[tauri::command]
pub async fn save_history_sql(
    state: State<'_, DbManagerState>,
    settings_state: State<'_, crate::settings::SettingsState>,
    sql: String,
    label: Option<String>,
) -> Result<HistoryEntry, String> {
    let now = Local::now();
    let stamp = now.format("%Y%m%d_%H%M%S_%3f").to_string();
    let suffix = label
        .unwrap_or_else(|| "query".to_string())
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .take(24)
        .collect::<String>();
    let filename = format!("{}_{}.sql", stamp, suffix);
    let target = state.paths.history_dir.join(&filename);
    crate::paths::atomic_write_bytes(&target, sql.as_bytes())
        .map_err(|e| format!("保存历史文件失败：{}", e))?;

    let max_records = settings_state
        .get_snapshot()
        .await
        .editor
        .max_history_records as usize;
    crate::storage::prune_history_files(&state.paths.history_dir, max_records);

    let preview = sql
        .lines()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("")
        .trim()
        .chars()
        .take(120)
        .collect();

    Ok(HistoryEntry {
        filename,
        created_at: now.format("%Y-%m-%d %H:%M:%S").to_string(),
        preview,
    })
}

#[tauri::command]
pub async fn list_history_files(
    state: State<'_, DbManagerState>,
) -> Result<Vec<HistoryEntry>, String> {
    let entries = fs::read_dir(&state.paths.history_dir)
        .map_err(|e| format!("读取 history 目录失败：{}", e))?;
    let mut items = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("sql") {
            continue;
        }
        let filename = match path.file_name().and_then(|s| s.to_str()) {
            Some(f) => f.to_string(),
            None => continue,
        };
        let content = fs::read_to_string(&path).unwrap_or_default();
        let preview = content
            .lines()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("（空文件）")
            .trim()
            .chars()
            .take(120)
            .collect();
        let created_at = entry
            .metadata()
            .and_then(|m| m.modified())
            .map(|t| {
                let dt: chrono::DateTime<Local> = t.into();
                dt.format("%Y-%m-%d %H:%M:%S").to_string()
            })
            .unwrap_or_default();

        items.push(HistoryEntry {
            filename,
            created_at,
            preview,
        });
    }
    items.sort_by(|a, b| b.filename.cmp(&a.filename));
    items.truncate(100);
    Ok(items)
}

#[tauri::command]
pub async fn read_history_file(
    state: State<'_, DbManagerState>,
    filename: String,
) -> Result<String, String> {
    if filename.contains("..") || filename.contains('/') || filename.contains('\\') {
        return Err("非法历史文件名".to_string());
    }
    let path = state.paths.history_dir.join(&filename);
    fs::read_to_string(&path).map_err(|e| format!("读取历史 SQL 失败：{}", e))
}

