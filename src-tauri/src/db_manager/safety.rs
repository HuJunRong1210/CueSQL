use crate::analyzer::{
    AnalyzedStatement,
    StatementKind,
};
use crate::crypto::LocalCrypto;
use crate::paths::AppPaths;
use mysql_async::prelude::Queryable;
use mysql_async::{Conn, Opts, OptsBuilder};
use sqlparser::ast::{Delete, FromTable, Statement, TableFactor};
use sqlparser::dialect::MySqlDialect;
use sqlparser::parser::Parser;
use std::collections::HashMap;
use std::fs::{self};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use tauri::State;
use tokio::sync::{Mutex, RwLock};

use super::*;

#[cfg(test)]
pub fn resolve_initial_mode(
    env_tag: &str,
    green_default: &str,
    red_default: &str,
) -> ExecutionMode {
    resolve_connection_initial_mode(env_tag, true, green_default, red_default)
}

pub fn resolve_connection_initial_mode(
    env_tag: &str,
    auto_read_only: bool,
    green_default: &str,
    red_default: &str,
) -> ExecutionMode {
    let raw = match env_tag {
        "red" => {
            if auto_read_only {
                red_default
            } else {
                "Normal"
            }
        }
        "green" => green_default,
        _ => "Normal",
    };
    parse_mode_str(raw)
}

pub fn parse_mode_str(s: &str) -> ExecutionMode {
    match s.trim().to_ascii_lowercase().as_str() {
        "readonly" | "read_only" => ExecutionMode::ReadOnly,
        "sandbox" => ExecutionMode::Sandbox,
        _ => ExecutionMode::Normal,
    }
}

/// 纯函数：三态执行模式 AST 权限与高危操作判定策略（便于单元测试 100% 覆盖）
pub fn evaluate_statement_policy(
    mode: ExecutionMode,
    stmt: &AnalyzedStatement,
    confirm_dangerous_enabled: bool,
    already_confirmed_dangerous: bool,
) -> PolicyCheckResult {
    match mode {
        ExecutionMode::Normal => {
            if !stmt.dangerous_ops.is_empty()
                && confirm_dangerous_enabled
                && !already_confirmed_dangerous
            {
                PolicyCheckResult::NeedsDangerConfirm(stmt.dangerous_ops.clone())
            } else {
                PolicyCheckResult::Allow(PolicyEffect::None)
            }
        }
        ExecutionMode::ReadOnly => match stmt.kind {
            StatementKind::ReadQuery => PolicyCheckResult::Allow(PolicyEffect::None),
            _ => PolicyCheckResult::Block(format!(
                "只读模式保护已拦截 `{}` 语句：当前仅允许执行 SELECT / SHOW / DESC / EXPLAIN / USE 查询操作。",
                stmt.command_tag
            )),
        },
        ExecutionMode::Sandbox => match &stmt.kind {
            StatementKind::ReadQuery => PolicyCheckResult::Allow(PolicyEffect::None),
            StatementKind::DmlWrite => PolicyCheckResult::Allow(PolicyEffect::MarkDirty),
            StatementKind::TransactionCommit | StatementKind::TransactionRollback => {
                PolicyCheckResult::Allow(PolicyEffect::ClearDirty)
            }
            StatementKind::IrreversibleDdl => PolicyCheckResult::Block(format!(
                "沙盒模式已拦截不可逆 DDL 语句（{}）：该操作会触发 MySQL 隐式提交导致无法回滚！请提交或回滚当前事务并切至正常模式后执行。",
                stmt.command_tag
            )),
            StatementKind::TransactionBegin => PolicyCheckResult::Block(
                "沙盒模式已自动开启事务（autocommit = 0），禁止手动执行 BEGIN / START TRANSACTION，以防触发 MySQL 隐式提交。".to_string(),
            ),
            StatementKind::SetAutocommit { enabled: true } => PolicyCheckResult::Block(
                "当前处于沙盒模式，禁止手动执行 SET autocommit = 1，请通过顶部模式开关或提交/回滚按钮退出沙盒。".to_string(),
            ),
            StatementKind::SetAutocommit { enabled: false } | StatementKind::Other => {
                PolicyCheckResult::Allow(PolicyEffect::None)
            }
        },
    }
}

impl DbManagerState {
    pub fn new(paths: AppPaths, crypto: LocalCrypto) -> Self {
        Self {
            paths,
            crypto,
            query_conn: Arc::new(Mutex::new(None)),
            runtime_meta: Arc::new(RwLock::new(None)),
            safety_state: Arc::new(RwLock::new(SessionSafetyState::default())),
            is_executing: Arc::new(AtomicBool::new(false)),
            schema_cache: Arc::new(RwLock::new(SchemaMetadata::default())),
            in_flight_table_fetches: Arc::new(InFlightFetchCoordinator::default()),
            active_conn_id: Arc::new(AtomicU64::new(0)),
            active_browse_conn_id: Arc::new(AtomicU64::new(0)),
            exec_generation: Arc::new(AtomicU64::new(0)),
            cancel_tx: Arc::new(std::sync::Mutex::new(None)),
            long_task_cancel: Arc::new(AtomicBool::new(false)),
            sandbox_changes: Arc::new(RwLock::new(Vec::new())),
        }
    }

    pub async fn snapshot_safety(&self) -> SessionSafetyState {
        let mut snap = self.safety_state.read().await.clone();
        snap.is_executing = self.is_executing.load(Ordering::SeqCst);
        snap
    }

    /// 根据执行成功的语句策略效果更新沙盒未提交状态（DmlWrite 无论影响行数是否为空均置脏并记录明细）
    pub async fn apply_policy_effect(
        &self,
        effect: PolicyEffect,
        line: Option<u32>,
        sql_stmt: &str,
    ) {
        let mut ws = self.safety_state.write().await;
        match effect {
            PolicyEffect::MarkDirty => {
                ws.has_uncommitted = true;
                ws.uncommitted_ops.push(UncommittedOp {
                    line,
                    sql_preview: make_sql_preview(sql_stmt),
                });
                ws.uncommitted_count = ws.uncommitted_ops.len();
            }
            PolicyEffect::ClearDirty => {
                clear_uncommitted_fields(&mut ws);
                drop(ws);
                self.sandbox_changes.write().await.clear();
                return;
            }
            PolicyEffect::None => {}
        }
    }

    pub async fn disconnect_gracefully(&self) {
        self.long_task_cancel.store(true, Ordering::SeqCst);
        self.active_conn_id.store(0, Ordering::SeqCst);
        self.active_browse_conn_id.store(0, Ordering::SeqCst);
        if let Ok(mut tx) = self.cancel_tx.lock() {
            if let Some(sender) = tx.take() {
                let _ = sender.send(());
            }
        }
        let mut guard = self.query_conn.lock().await;
        if let Some(conn) = guard.take() {
            let _ = conn.disconnect().await;
        }
        *self.runtime_meta.write().await = None;
        *self.safety_state.write().await = SessionSafetyState::default();
        *self.schema_cache.write().await = SchemaMetadata::default();
    }
}

pub(crate) fn build_mysql_opts(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: Option<&str>,
) -> Opts {
    let mut builder = OptsBuilder::default()
        .ip_or_hostname(host)
        .tcp_port(port)
        .user(Some(user))
        .pass(if password.is_empty() {
            None
        } else {
            Some(password)
        });
    if let Some(db) = database.filter(|s| !s.trim().is_empty()) {
        builder = builder.db_name(Some(db));
    }
    Opts::from(builder)
}

pub(crate) fn load_stored_connections(paths: &AppPaths) -> Result<Vec<StoredConnection>, String> {
    if !paths.connections_file.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(&paths.connections_file)
        .map_err(|e| format!("读取 connections.json 失败: {}", e))?;
    if raw.trim().is_empty() {
        return Ok(Vec::new());
    }
    serde_json::from_str(&raw).map_err(|e| format!("解析 connections.json 失败: {}", e))
}

pub(crate) fn write_stored_connections(paths: &AppPaths, list: &[StoredConnection]) -> Result<(), String> {
    let json = serde_json::to_string_pretty(list)
        .map_err(|e| format!("序列化 connections.json 失败: {}", e))?;
    crate::paths::atomic_write_bytes(&paths.connections_file, json.as_bytes())
        .map_err(|e| format!("写入 connections.json 失败: {}", e))
}

pub(crate) fn to_summary(c: &StoredConnection) -> ConnectionSummary {
    ConnectionSummary {
        id: c.id.clone(),
        name: c.name.clone(),
        host: c.host.clone(),
        port: c.port,
        user: c.user.clone(),
        has_password: !c.encrypted_password.is_empty(),
        database: c.database.clone(),
        env_tag: c.env_tag.clone(),
        auto_read_only: c.auto_read_only,
        allow_local_infile: c.allow_local_infile,
    }
}


#[tauri::command]
pub async fn get_safety_state(
    state: State<'_, DbManagerState>,
) -> Result<SessionSafetyState, String> {
    Ok(state.snapshot_safety().await)
}

pub(crate) async fn resolve_dirty_sandbox_on_conn(
    state: &DbManagerState,
    action: DirtyAction,
) -> Result<(), String> {
    let mut conn_guard = state.query_conn.lock().await;
    if let Some(conn) = conn_guard.as_mut() {
        let sql = match action {
            DirtyAction::Commit => "COMMIT",
            DirtyAction::Rollback => "ROLLBACK",
        };
        conn.query_drop(sql)
            .await
            .map_err(|e| format!("执行 {} 失败：{}", sql, e))?;
    }
    let mut ws = state.safety_state.write().await;
    clear_uncommitted_fields(&mut ws);
    drop(ws);
    clear_sandbox_changes(state).await;
    Ok(())
}

pub(crate) fn clear_uncommitted_fields(ws: &mut SessionSafetyState) {
    ws.has_uncommitted = false;
    ws.uncommitted_count = 0;
    ws.uncommitted_ops.clear();
}

fn make_sql_preview(sql: &str) -> String {
    let normalized = sql.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = normalized.chars();
    let prefix: String = chars.by_ref().take(52).collect();
    if chars.next().is_some() {
        format!("{} ...", prefix)
    } else {
        prefix
    }
}

#[tauri::command]
pub async fn switch_execution_mode(
    state: State<'_, DbManagerState>,
    target_mode: ExecutionMode,
    confirm_red: Option<bool>,
    dirty_action: Option<DirtyAction>,
) -> Result<ModeSwitchOutcome, String> {
    if state.is_executing.load(Ordering::SeqCst) {
        return Err("当前有 SQL 正在执行，已锁定模式切换以防止事务竞态。".to_string());
    }

    let current = state.snapshot_safety().await;
    if current.mode == target_mode {
        return Ok(ModeSwitchOutcome {
            status: "switched".to_string(),
            safety_state: current,
            message: None,
        });
    }

    // 红色重要库从只读切向正常/沙盒，需轻确认框
    if current.env_tag == "red"
        && current.mode == ExecutionMode::ReadOnly
        && target_mode != ExecutionMode::ReadOnly
        && !confirm_red.unwrap_or(false)
    {
        return Ok(ModeSwitchOutcome {
            status: "needs_red_confirm".to_string(),
            safety_state: current,
            message: Some(
                "当前连接标记为「红色重要/生产库」，确定要解除只读保护吗？".to_string(),
            ),
        });
    }

    // 从沙盒切向正常/只读时，若有未提交脏数据，弹出三选一决策
    if current.mode == ExecutionMode::Sandbox
        && target_mode != ExecutionMode::Sandbox
        && current.has_uncommitted
    {
        match dirty_action {
            None => {
                return Ok(ModeSwitchOutcome {
                    status: "needs_dirty_decision".to_string(),
                    safety_state: current,
                    message: Some(
                        "沙盒模式中有尚未提交的修改！请选择提交或回滚后再切换模式。".to_string(),
                    ),
                });
            }
            Some(action) => {
                resolve_dirty_sandbox_on_conn(&state, action).await?;
            }
        }
    }

    // 向后端连接下发 autocommit 状态同步
    {
        let mut conn_guard = state.query_conn.lock().await;
        if let Some(conn) = conn_guard.as_mut() {
            if target_mode == ExecutionMode::Sandbox {
                conn.query_drop("SET autocommit = 0")
                    .await
                    .map_err(|e| format!("开启沙盒事务失败：{}", e))?;
            } else {
                conn.query_drop("SET autocommit = 1")
                    .await
                    .map_err(|e| format!("恢复 autocommit = 1 失败：{}", e))?;
            }
        }
    }

    {
        let mut ws = state.safety_state.write().await;
        ws.mode = target_mode;
        if target_mode != ExecutionMode::Sandbox {
            clear_uncommitted_fields(&mut ws);
        }
    }
    if target_mode != ExecutionMode::Sandbox {
        state.sandbox_changes.write().await.clear();
    }

    let next = state.snapshot_safety().await;
    Ok(ModeSwitchOutcome {
        status: "switched".to_string(),
        safety_state: next,
        message: None,
    })
}

#[tauri::command]
pub async fn sandbox_commit(state: State<'_, DbManagerState>) -> Result<SessionSafetyState, String> {
    if state.is_executing.load(Ordering::SeqCst) {
        return Err("SQL 正在执行中，请稍后再提交。".to_string());
    }
    resolve_dirty_sandbox_on_conn(&state, DirtyAction::Commit).await?;
    Ok(state.snapshot_safety().await)
}

#[tauri::command]
pub async fn sandbox_rollback(
    state: State<'_, DbManagerState>,
) -> Result<SessionSafetyState, String> {
    if state.is_executing.load(Ordering::SeqCst) {
        return Err("SQL 正在执行中，请稍后再回滚。".to_string());
    }
    resolve_dirty_sandbox_on_conn(&state, DirtyAction::Rollback).await?;
    Ok(state.snapshot_safety().await)
}


/// 校验建库/建表/导入等 DDL 操作是否被当前安全模式允许
pub fn check_ddl_operation_allowed(safety: &SessionSafetyState, op_name: &str) -> Result<(), String> {
    match safety.mode {
        ExecutionMode::ReadOnly => Err(format!(
            "当前处于「只读模式」，已拦截{}操作，请先切换至「正常模式」。",
            op_name
        )),
        ExecutionMode::Sandbox => {
            if safety.has_uncommitted {
                Err(format!(
                    "当前处于「沙盒模式」且有 {} 条未提交修改！{}包含 CREATE 建表语句会触发 MySQL 隐式提交，请先提交或回滚后再切至正常模式执行。",
                    safety.uncommitted_count, op_name
                ))
            } else {
                Err(format!(
                    "当前处于「沙盒模式」，为防止 CREATE 建表触发 MySQL 隐式提交，请先切换至「正常模式」后再执行{}。",
                    op_name
                ))
            }
        }
        ExecutionMode::Normal => Ok(()),
    }
}

#[derive(Debug, Clone)]
pub(crate) enum SandboxDmlInfo {
    Update { table: String, where_sql: Option<String> },
    Delete { table: String, where_sql: Option<String> },
    Insert { table: String },
}

#[derive(Debug, Clone)]
pub(crate) struct SandboxCapture {
    info: SandboxDmlInfo,
    table: String,
    before_rows: Vec<HashMap<String, String>>,
    columns: Vec<String>,
    primary_keys: Vec<String>,
    sql_preview: String,
}

pub(crate) fn parse_sandbox_dml(sql: &str) -> Option<SandboxDmlInfo> {
    let dialect = MySqlDialect {};
    let mut stmts = Parser::parse_sql(&dialect, sql).ok()?;
    if stmts.len() != 1 {
        return None;
    }
    match stmts.remove(0) {
        Statement::Update {
            table, selection, ..
        } => {
            let table_name = match &table.relation {
                TableFactor::Table { name, .. } => name.to_string(),
                _ => return None,
            };
            Some(SandboxDmlInfo::Update {
                table: table_name,
                where_sql: selection.map(|e| e.to_string()),
            })
        }
        Statement::Delete(Delete { from, selection, .. }) => {
            let list = match from {
                FromTable::WithFromKeyword(v) | FromTable::WithoutKeyword(v) => v,
            };
            let table_name = match list.first().map(|t| &t.relation) {
                Some(TableFactor::Table { name, .. }) => name.to_string(),
                _ => return None,
            };
            Some(SandboxDmlInfo::Delete {
                table: table_name,
                where_sql: selection.map(|e| e.to_string()),
            })
        }
        Statement::Insert(ins) => Some(SandboxDmlInfo::Insert {
            table: ins.table_name.to_string(),
        }),
        _ => None,
    }
}

fn bare_table_name(name: &str) -> String {
    name.split('.')
        .last()
        .unwrap_or(name)
        .trim()
        .trim_matches('`')
        .trim_matches('"')
        .to_string()
}

fn quote_mysql_table(name: &str) -> String {
    let bare = bare_table_name(name);
    format!("`{}`", bare.replace('`', "``"))
}

fn sql_string_literal(value: &str) -> String {
    format!("'{}'", value.replace('\\', "\\\\").replace('\'', "''"))
}

fn result_to_maps(result: &QueryExecutionResult) -> (Vec<String>, Vec<HashMap<String, String>>) {
    let columns = result.columns.iter().map(|c| c.name.clone()).collect::<Vec<_>>();
    let rows = result
        .rows
        .iter()
        .map(|row| {
            let mut map = HashMap::new();
            for (idx, col) in result.columns.iter().enumerate() {
                let cell = row.get(idx);
                let text = match cell {
                    Some(c) if c.kind == "null" => "<NULL>".to_string(),
                    Some(c) if c.kind == "blob" => format!("<{}>", c.value),
                    Some(c) => c.value.clone(),
                    None => String::new(),
                };
                map.insert(col.name.clone(), text);
            }
            map
        })
        .collect();
    (columns, rows)
}

async fn sandbox_primary_keys(conn: &mut Conn, table: &str) -> Vec<String> {
    let sql = format!(
        "SELECT COLUMN_NAME FROM information_schema.COLUMNS \
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = {} AND COLUMN_KEY = 'PRI' \
         ORDER BY ORDINAL_POSITION",
        sql_string_literal(&bare_table_name(table))
    );
    match conn.query::<String, _>(sql).await {
        Ok(cols) => cols,
        Err(_) => Vec::new(),
    }
}

async fn sandbox_select_rows(conn: &mut Conn, sql: &str) -> Option<QueryExecutionResult> {
    execute_single_streaming(conn, sql, SANDBOX_DIFF_MAX_ROWS + 1)
        .await
        .ok()
}

pub(crate) async fn begin_sandbox_capture(
    conn: &mut Conn,
    sql: &str,
    _line: Option<u32>,
) -> Option<SandboxCapture> {
    let info = parse_sandbox_dml(sql)?;
    let table = match &info {
        SandboxDmlInfo::Update { table, .. }
        | SandboxDmlInfo::Delete { table, .. }
        | SandboxDmlInfo::Insert { table } => table.clone(),
    };
    let primary_keys = sandbox_primary_keys(conn, &table).await;
    let mut before_rows = Vec::new();
    let mut columns = Vec::new();
    if let SandboxDmlInfo::Update { where_sql, .. } | SandboxDmlInfo::Delete { where_sql, .. } = &info {
        let where_clause = where_sql.as_deref().unwrap_or("1 = 1");
        let select_sql = format!(
            "SELECT * FROM {} WHERE {} LIMIT {}",
            quote_mysql_table(&table),
            where_clause,
            SANDBOX_DIFF_MAX_ROWS + 1
        );
        if let Some(result) = sandbox_select_rows(conn, &select_sql).await {
            let (cols, mut rows) = result_to_maps(&result);
            rows.truncate(SANDBOX_DIFF_MAX_ROWS);
            columns = cols;
            before_rows = rows;
        }
    }
    Some(SandboxCapture {
        info,
        table,
        before_rows,
        columns,
        primary_keys,
        sql_preview: make_sql_preview(sql),
    })
}

pub(crate) fn row_key(row: &HashMap<String, String>, keys: &[String]) -> String {
    keys.iter()
        .map(|k| row.get(k).cloned().unwrap_or_default())
        .collect::<Vec<_>>()
        .join("\u{1f}")
}

pub(crate) fn where_from_key(keys: &[String], row: &HashMap<String, String>) -> Option<String> {
    if keys.is_empty() {
        return None;
    }
    Some(
        keys.iter()
            .map(|k| {
                let v = row.get(k).cloned().unwrap_or_default();
                if v == "<NULL>" {
                    format!("{} IS NULL", escape_mysql_ident(k))
                } else {
                    format!("{} = {}", escape_mysql_ident(k), sql_string_literal(&v))
                }
            })
            .collect::<Vec<_>>()
            .join(" AND "),
    )
}

pub(crate) async fn finish_sandbox_capture(
    conn: &mut Conn,
    capture: SandboxCapture,
    affected_rows: u64,
) -> Option<SandboxChange> {
    let table = capture.table.clone();
    let mut rows: Vec<SandboxRowDiff> = Vec::new();
    let mut message: Option<String> = None;

    match &capture.info {
        SandboxDmlInfo::Delete { .. } => {
            for row in capture.before_rows.iter().take(SANDBOX_DIFF_MAX_ROWS) {
                let cells = capture
                    .columns
                    .iter()
                    .map(|col| SandboxCellDiff {
                        column: col.clone(),
                        before: row.get(col).cloned().unwrap_or_default(),
                        after: String::new(),
                        changed: true,
                    })
                    .collect();
                rows.push(SandboxRowDiff {
                    kind: "delete".to_string(),
                    key: row_key(row, &capture.primary_keys),
                    cells,
                });
            }
            if rows.is_empty() {
                message = Some("没有抓到可对比的删除前数据（可能 WHERE 未命中或表无读取权限）。".to_string());
            }
        }
        SandboxDmlInfo::Update { .. } => {
            if capture.primary_keys.is_empty() {
                message = Some("该表没有主键，无法精确匹配修改后的行；下方仅展示修改前快照。".to_string());
            }
            for row in capture.before_rows.iter().take(SANDBOX_DIFF_MAX_ROWS) {
                let after_row = match where_from_key(&capture.primary_keys, row) {
                    Some(where_clause) => {
                        let select_sql = format!(
                            "SELECT * FROM {} WHERE {} LIMIT 1",
                            quote_mysql_table(&table),
                            where_clause
                        );
                        sandbox_select_rows(conn, &select_sql)
                            .await
                            .and_then(|r| result_to_maps(&r).1.into_iter().next())
                    }
                    None => None,
                };
                let mut columns = capture.columns.clone();
                if let Some(after) = &after_row {
                    for col in after.keys() {
                        if !columns.contains(col) {
                            columns.push(col.clone());
                        }
                    }
                }
                let cells = columns
                    .iter()
                    .map(|col| {
                        let before = row.get(col).cloned().unwrap_or_default();
                        let after = after_row
                            .as_ref()
                            .and_then(|r| r.get(col).cloned())
                            .unwrap_or_default();
                        SandboxCellDiff {
                            column: col.clone(),
                            changed: before != after,
                            before,
                            after,
                        }
                    })
                    .collect();
                rows.push(SandboxRowDiff {
                    kind: "update".to_string(),
                    key: row_key(row, &capture.primary_keys),
                    cells,
                });
            }
            if rows.is_empty() {
                message = Some("WHERE 未命中任何行，本次 UPDATE 没有可对比的数据。".to_string());
            }
        }
        SandboxDmlInfo::Insert { .. } => {
            let mut after_row: Option<HashMap<String, String>> = None;
            if !capture.primary_keys.is_empty() {
                let pk = capture.primary_keys.first().cloned().unwrap_or_default();
                let select_sql = format!(
                    "SELECT * FROM {} WHERE {} = LAST_INSERT_ID() LIMIT 1",
                    quote_mysql_table(&table),
                    escape_mysql_ident(&pk)
                );
                after_row = sandbox_select_rows(conn, &select_sql)
                    .await
                    .and_then(|r| result_to_maps(&r).1.into_iter().next());
                if after_row.is_none() {
                    let fallback_sql = format!(
                        "SELECT * FROM {} ORDER BY {} DESC LIMIT 1",
                        quote_mysql_table(&table),
                        escape_mysql_ident(&pk)
                    );
                    after_row = sandbox_select_rows(conn, &fallback_sql)
                        .await
                        .and_then(|r| result_to_maps(&r).1.into_iter().next());
                }
            }
            if let Some(after) = after_row {
                let cells = after
                    .iter()
                    .map(|(col, val)| SandboxCellDiff {
                        column: col.clone(),
                        before: String::new(),
                        after: val.clone(),
                        changed: true,
                    })
                    .collect();
                rows.push(SandboxRowDiff {
                    kind: "insert".to_string(),
                    key: "new".to_string(),
                    cells,
                });
            } else {
                message = Some(format!(
                    "已影响 {} 行，但未能自动定位新增行的完整字段（表没有主键或使用批量插入）。",
                    affected_rows
                ));
            }
        }
    }

    if rows.is_empty() && message.is_none() {
        return None;
    }
    let (capped_rows, total_affected, truncated) = cap_sandbox_rows(rows, affected_rows);
    Some(SandboxChange {
        table: bare_table_name(&table),
        kind: match capture.info {
            SandboxDmlInfo::Update { .. } => "update".to_string(),
            SandboxDmlInfo::Delete { .. } => "delete".to_string(),
            SandboxDmlInfo::Insert { .. } => "insert".to_string(),
        },
        sql_preview: capture.sql_preview,
        rows: capped_rows,
        message,
        total_affected,
        truncated,
    })
}

pub fn cap_sandbox_rows(
    mut rows: Vec<SandboxRowDiff>,
    affected_rows: u64,
) -> (Vec<SandboxRowDiff>, u64, bool) {
    let raw_len = rows.len() as u64;
    let total_affected = affected_rows.max(raw_len);
    let truncated = rows.len() > SANDBOX_DIFF_MAX_ROWS || total_affected > SANDBOX_DIFF_MAX_ROWS as u64;
    if rows.len() > SANDBOX_DIFF_MAX_ROWS {
        rows.truncate(SANDBOX_DIFF_MAX_ROWS);
    }
    (rows, total_affected, truncated)
}

#[tauri::command]
pub async fn get_sandbox_changes(
    state: State<'_, DbManagerState>,
) -> Result<Vec<SandboxChange>, String> {
    Ok(state.sandbox_changes.read().await.clone())
}

pub(crate) async fn clear_sandbox_changes(state: &DbManagerState) {
    state.sandbox_changes.write().await.clear();
}

