use crate::analyzer::{
    analyze_statement, split_statements, AnalyzedStatement, DangerousOp, StatementKind,
};
use crate::crypto::LocalCrypto;
use crate::error_doctor::{
    diagnose_mysql_error_with_code, precheck_sql, print_terminal_diagnosis, ErrorDiagnosis,
};
use crate::paths::AppPaths;
use crate::settings::SettingsState;
use chrono::Local;
use mysql_async::consts::ColumnType;
use mysql_async::prelude::Queryable;
use mysql_async::{Column, Conn, Opts, OptsBuilder, Row, Value};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;
use tauri::{AppHandle, Emitter, State};
use tokio::sync::{Mutex, RwLock};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ExecutionMode {
    Normal,
    ReadOnly,
    Sandbox,
}

impl Default for ExecutionMode {
    fn default() -> Self {
        Self::Normal
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UncommittedOp {
    pub line: Option<u32>,
    pub sql_preview: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SessionSafetyState {
    pub mode: ExecutionMode,
    pub has_uncommitted: bool,
    pub uncommitted_count: usize,
    pub uncommitted_ops: Vec<UncommittedOp>,
    pub is_executing: bool,
    pub env_tag: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub enum DirtyAction {
    Commit,
    Rollback,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModeSwitchOutcome {
    pub status: String, // "switched" | "needs_red_confirm" | "needs_dirty_decision"
    pub safety_state: SessionSafetyState,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirtyActionOutcome {
    pub status: String, // "done" | "needs_dirty_decision"
    pub safety_state: SessionSafetyState,
    pub message: Option<String>,
}

fn default_mysql_port() -> u16 {
    3306
}

fn default_env_tag() -> String {
    "neutral".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct StoredConnection {
    pub id: String,
    pub name: String,
    pub host: String,
    #[serde(default = "default_mysql_port")]
    pub port: u16,
    pub user: String,
    #[serde(default, alias = "encryptedPassword")]
    pub encrypted_password: String,
    #[serde(default)]
    pub database: Option<String>,
    #[serde(default = "default_env_tag", alias = "envTag")]
    pub env_tag: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionSummary {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub has_password: bool,
    pub database: Option<String>,
    pub env_tag: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ConnectionInput {
    pub id: Option<String>,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub password: String,
    pub keep_existing_password: bool,
    pub database: Option<String>,
    pub env_tag: String,
}

impl Default for ConnectionInput {
    fn default() -> Self {
        Self {
            id: None,
            name: String::new(),
            host: "127.0.0.1".to_string(),
            port: 3306,
            user: "root".to_string(),
            password: String::new(),
            keep_existing_password: false,
            database: None,
            env_tag: "neutral".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveConnectionInfo {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub database: Option<String>,
    pub env_tag: String,
    pub connection_id: u64,
    pub server_version: String,
    pub safety_state: SessionSafetyState,
}

#[derive(Debug, Clone)]
pub struct ActiveSessionMeta {
    pub info: ActiveConnectionInfo,
    pub opts: Opts,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ColumnMeta {
    pub name: String,
    pub data_type: String,
    pub column_type: String,
    pub is_nullable: bool,
    pub column_key: String,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SchemaMetadata {
    pub databases: Vec<String>,
    pub tables: HashMap<String, Vec<String>>,
    pub columns: HashMap<String, Vec<ColumnMeta>>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QueryColumn {
    pub name: String,
    pub type_name: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CellValue {
    pub kind: String, // "null" | "text" | "blob"
    pub value: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryExecutionResult {
    pub kind: String, // "rows" | "affected"
    pub columns: Vec<QueryColumn>,
    pub rows: Vec<Vec<CellValue>>,
    pub row_count: usize,
    pub affected_rows: u64,
    pub truncated: bool,
    pub max_rows: usize,
    pub elapsed_ms: u128,
    pub message: String,
    pub sandbox_reconnected: bool,
    pub safety_state: SessionSafetyState,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteOutcome {
    pub status: String, // "ok" | "diagnosis" | "needs_danger_confirm"
    pub result: Option<QueryExecutionResult>,
    pub diagnosis: Option<ErrorDiagnosis>,
    pub dangerous_warnings: Vec<DangerousOp>,
    pub safety_state: SessionSafetyState,
    pub sandbox_reconnected: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub filename: String,
    pub created_at: String,
    pub preview: String,
}

/// 全局数据库管理状态：
/// - query_conn 仅在执行 SQL / 切模式发 SET autocommit / 提交回滚时持有
/// - runtime_meta 与 safety_state 独立抽离，绝不与 query_conn 共用同一把锁，防止强停与状态读取死锁
pub struct DbManagerState {
    pub paths: AppPaths,
    pub crypto: LocalCrypto,
    pub query_conn: Arc<Mutex<Option<Conn>>>,
    pub runtime_meta: Arc<RwLock<Option<ActiveSessionMeta>>>,
    pub safety_state: Arc<RwLock<SessionSafetyState>>,
    pub is_executing: Arc<AtomicBool>,
    pub schema_cache: Arc<RwLock<SchemaMetadata>>,
}

struct ExecFlagGuard(Arc<AtomicBool>, Arc<RwLock<SessionSafetyState>>);

impl Drop for ExecFlagGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
        if let Ok(mut guard) = self.1.try_write() {
            guard.is_executing = false;
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PolicyEffect {
    None,
    MarkDirty,
    ClearDirty,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PolicyCheckResult {
    Allow(PolicyEffect),
    NeedsDangerConfirm(Vec<DangerousOp>),
    Block(String),
}

/// 纯函数：根据环境色标与设置项确定连接后的初始执行模式
pub fn resolve_initial_mode(
    env_tag: &str,
    green_default: &str,
    red_default: &str,
) -> ExecutionMode {
    let raw = match env_tag {
        "red" => red_default,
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
            }
            PolicyEffect::None => {}
        }
    }

    pub async fn disconnect_gracefully(&self) {
        let mut guard = self.query_conn.lock().await;
        if let Some(conn) = guard.take() {
            let _ = conn.disconnect().await;
        }
        *self.runtime_meta.write().await = None;
        *self.safety_state.write().await = SessionSafetyState::default();
        *self.schema_cache.write().await = SchemaMetadata::default();
    }
}

fn build_mysql_opts(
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

fn load_stored_connections(paths: &AppPaths) -> Result<Vec<StoredConnection>, String> {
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

fn write_stored_connections(paths: &AppPaths, list: &[StoredConnection]) -> Result<(), String> {
    let json = serde_json::to_string_pretty(list)
        .map_err(|e| format!("序列化 connections.json 失败: {}", e))?;
    fs::write(&paths.connections_file, json)
        .map_err(|e| format!("写入 connections.json 失败: {}", e))
}

fn to_summary(c: &StoredConnection) -> ConnectionSummary {
    ConnectionSummary {
        id: c.id.clone(),
        name: c.name.clone(),
        host: c.host.clone(),
        port: c.port,
        user: c.user.clone(),
        has_password: !c.encrypted_password.is_empty(),
        database: c.database.clone(),
        env_tag: c.env_tag.clone(),
    }
}

#[tauri::command]
pub async fn list_connections(
    state: State<'_, DbManagerState>,
) -> Result<Vec<ConnectionSummary>, String> {
    let list = load_stored_connections(&state.paths)?;
    Ok(list.iter().map(to_summary).collect())
}

#[tauri::command]
pub async fn save_connection(
    state: State<'_, DbManagerState>,
    input: ConnectionInput,
) -> Result<ConnectionSummary, String> {
    let mut list = load_stored_connections(&state.paths)?;
    let target_id = input
        .id
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("conn_{}", Local::now().timestamp_millis()));

    let existing_pwd = list
        .iter()
        .find(|c| c.id == target_id)
        .map(|c| c.encrypted_password.clone())
        .unwrap_or_default();

    let encrypted_password = if input.keep_existing_password && input.password.is_empty() {
        existing_pwd
    } else if input.password.is_empty() {
        String::new()
    } else {
        state.crypto.encrypt(&input.password)?
    };

    let stored = StoredConnection {
        id: target_id.clone(),
        name: input.name,
        host: input.host,
        port: input.port,
        user: input.user,
        encrypted_password,
        database: input.database.filter(|d| !d.trim().is_empty()),
        env_tag: match input.env_tag.as_str() {
            "green" | "red" | "neutral" => input.env_tag,
            _ => "neutral".to_string(),
        },
    };

    if let Some(pos) = list.iter().position(|c| c.id == target_id) {
        list[pos] = stored.clone();
    } else {
        list.push(stored.clone());
    }

    write_stored_connections(&state.paths, &list)?;
    Ok(to_summary(&stored))
}

#[tauri::command]
pub async fn delete_connection(
    state: State<'_, DbManagerState>,
    id: String,
) -> Result<(), String> {
    let mut list = load_stored_connections(&state.paths)?;
    list.retain(|c| c.id != id);
    write_stored_connections(&state.paths, &list)
}

#[tauri::command]
pub async fn test_connection(
    state: State<'_, DbManagerState>,
    input: ConnectionInput,
) -> Result<String, String> {
    let password = if input.keep_existing_password && input.password.is_empty() {
        if let Some(id) = input.id.as_ref() {
            let list = load_stored_connections(&state.paths)?;
            match list.iter().find(|c| &c.id == id) {
                Some(c) if !c.encrypted_password.is_empty() => {
                    state.crypto.decrypt(&c.encrypted_password)?
                }
                _ => String::new(),
            }
        } else {
            String::new()
        }
    } else {
        input.password
    };

    let started = Instant::now();
    let opts = build_mysql_opts(
        &input.host,
        input.port,
        &input.user,
        &password,
        input.database.as_deref(),
    );
    let mut conn = Conn::new(opts)
        .await
        .map_err(|e| format!("连接测试失败：{}", e))?;
    let ver: Option<String> = conn
        .query_first("SELECT VERSION()")
        .await
        .map_err(|e| format!("查询版本失败：{}", e))?;
    let _ = conn.disconnect().await;
    Ok(format!(
        "连接成功！MySQL 版本：{}（耗时 {} ms）",
        ver.unwrap_or_else(|| "未知".to_string()),
        started.elapsed().as_millis()
    ))
}

#[tauri::command]
pub async fn connect_db(
    app: AppHandle,
    state: State<'_, DbManagerState>,
    settings_state: State<'_, SettingsState>,
    id: String,
) -> Result<ActiveConnectionInfo, String> {
    let list = load_stored_connections(&state.paths)?;
    let profile = list
        .into_iter()
        .find(|c| c.id == id)
        .ok_or_else(|| "未找到指定的连接配置".to_string())?;

    let password = if profile.encrypted_password.is_empty() {
        String::new()
    } else {
        state.crypto.decrypt(&profile.encrypted_password)?
    };

    let opts = build_mysql_opts(
        &profile.host,
        profile.port,
        &profile.user,
        &password,
        profile.database.as_deref(),
    );

    state.disconnect_gracefully().await;

    let mut conn = Conn::new(opts.clone())
        .await
        .map_err(|e| format!("连接 MySQL 失败：{}", e))?;

    let conn_info: Option<(u64, String)> = conn
        .query_first("SELECT CONNECTION_ID(), VERSION()")
        .await
        .map_err(|e| format!("获取连接会话信息失败：{}", e))?;
    let (connection_id, server_version) = conn_info.unwrap_or((0, "未知".to_string()));

    // 色标智能联动：读取设置项确定初始执行模式
    let safety_cfg = settings_state.get_snapshot().await.safety;
    let initial_mode = resolve_initial_mode(
        &profile.env_tag,
        &safety_cfg.green_db_default_mode,
        &safety_cfg.red_db_default_mode,
    );

    if initial_mode == ExecutionMode::Sandbox {
        conn.query_drop("SET autocommit = 0")
            .await
            .map_err(|e| format!("初始化沙盒模式事务失败：{}", e))?;
    } else {
        let _ = conn.query_drop("SET autocommit = 1").await;
    }

    let safety_state = SessionSafetyState {
        mode: initial_mode,
        has_uncommitted: false,
        uncommitted_count: 0,
        uncommitted_ops: Vec::new(),
        is_executing: false,
        env_tag: profile.env_tag.clone(),
    };

    let info = ActiveConnectionInfo {
        id: profile.id,
        name: profile.name,
        host: profile.host,
        port: profile.port,
        user: profile.user,
        database: profile.database,
        env_tag: profile.env_tag,
        connection_id,
        server_version,
        safety_state: safety_state.clone(),
    };

    *state.query_conn.lock().await = Some(conn);
    *state.runtime_meta.write().await = Some(ActiveSessionMeta {
        info: info.clone(),
        opts: opts.clone(),
    });
    *state.safety_state.write().await = safety_state;

    spawn_metadata_fetch(app, opts, state.schema_cache.clone());

    Ok(info)
}

#[tauri::command]
pub async fn get_safety_state(
    state: State<'_, DbManagerState>,
) -> Result<SessionSafetyState, String> {
    Ok(state.snapshot_safety().await)
}

async fn resolve_dirty_sandbox_on_conn(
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
    Ok(())
}

fn clear_uncommitted_fields(ws: &mut SessionSafetyState) {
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

fn spawn_metadata_fetch(
    app: AppHandle,
    opts: Opts,
    schema_cache: Arc<RwLock<SchemaMetadata>>,
) {
    tokio::spawn(async move {
        if let Ok(meta) = fetch_all_metadata(opts).await {
            *schema_cache.write().await = meta.clone();
            let _ = app.emit("db://metadata-ready", meta);
        }
    });
}

async fn fetch_all_metadata(opts: Opts) -> Result<SchemaMetadata, String> {
    let mut conn = Conn::new(opts)
        .await
        .map_err(|e| format!("元数据连接失败：{}", e))?;

    let databases: Vec<String> = conn
        .query("SELECT SCHEMA_NAME FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME")
        .await
        .map_err(|e| format!("读取数据库列表失败：{}", e))?;

    let table_rows: Vec<(String, String)> = conn
        .query(
            "SELECT TABLE_SCHEMA, TABLE_NAME \
             FROM information_schema.TABLES \
             WHERE TABLE_SCHEMA NOT IN ('information_schema', 'performance_schema', 'mysql', 'sys') \
             ORDER BY TABLE_SCHEMA, TABLE_NAME",
        )
        .await
        .map_err(|e| format!("读取数据表列表失败：{}", e))?;

    let mut tables: HashMap<String, Vec<String>> = HashMap::new();
    for (db, tbl) in table_rows {
        tables.entry(db).or_default().push(tbl);
    }

    let col_rows: Vec<(String, String, String, String, String, String, String)> = conn
        .query(
            "SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY \
             FROM information_schema.COLUMNS \
             WHERE TABLE_SCHEMA NOT IN ('information_schema', 'performance_schema', 'mysql', 'sys') \
             ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION",
        )
        .await
        .map_err(|e| format!("读取字段元数据失败：{}", e))?;

    let mut columns: HashMap<String, Vec<ColumnMeta>> = HashMap::new();
    for (db, tbl, col_name, data_type, column_type, is_nullable, column_key) in col_rows {
        columns.entry(format!("{}.{}", db, tbl)).or_default().push(ColumnMeta {
            name: col_name,
            data_type,
            column_type,
            is_nullable: is_nullable.eq_ignore_ascii_case("YES"),
            column_key,
        });
    }

    let _ = conn.disconnect().await;
    Ok(SchemaMetadata {
        databases,
        tables,
        columns,
    })
}

#[tauri::command]
pub async fn get_metadata(state: State<'_, DbManagerState>) -> Result<SchemaMetadata, String> {
    Ok(state.schema_cache.read().await.clone())
}

#[tauri::command]
pub async fn refresh_metadata(
    app: AppHandle,
    state: State<'_, DbManagerState>,
) -> Result<(), String> {
    let opts = state
        .runtime_meta
        .read()
        .await
        .as_ref()
        .map(|m| m.opts.clone())
        .ok_or_else(|| "当前未连接数据库".to_string())?;
    spawn_metadata_fetch(app, opts, state.schema_cache.clone());
    Ok(())
}

#[tauri::command]
pub async fn fetch_table_columns(
    state: State<'_, DbManagerState>,
    database: String,
    table: String,
) -> Result<Vec<ColumnMeta>, String> {
    let key = format!("{}.{}", database, table);
    if let Some(cached) = state.schema_cache.read().await.columns.get(&key) {
        return Ok(cached.clone());
    }

    let opts = state
        .runtime_meta
        .read()
        .await
        .as_ref()
        .map(|m| m.opts.clone())
        .ok_or_else(|| "当前未连接数据库".to_string())?;

    let mut conn = Conn::new(opts)
        .await
        .map_err(|e| format!("查询字段失败：{}", e))?;
    let rows: Vec<(String, String, String, String, String)> = conn
        .exec(
            "SELECT COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY \
             FROM information_schema.COLUMNS \
             WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? \
             ORDER BY ORDINAL_POSITION",
            (&database, &table),
        )
        .await
        .map_err(|e| format!("读取字段失败：{}", e))?;
    let _ = conn.disconnect().await;

    let cols: Vec<ColumnMeta> = rows
        .into_iter()
        .map(|(name, data_type, column_type, is_nullable, column_key)| ColumnMeta {
            name,
            data_type,
            column_type,
            is_nullable: is_nullable.eq_ignore_ascii_case("YES"),
            column_key,
        })
        .collect();

    state
        .schema_cache
        .write()
        .await
        .columns
        .insert(key, cols.clone());
    Ok(cols)
}

#[tauri::command]
pub async fn disconnect_db(
    state: State<'_, DbManagerState>,
    dirty_action: Option<DirtyAction>,
) -> Result<DirtyActionOutcome, String> {
    let current = state.snapshot_safety().await;
    if current.mode == ExecutionMode::Sandbox && current.has_uncommitted {
        match dirty_action {
            None => {
                return Ok(DirtyActionOutcome {
                    status: "needs_dirty_decision".to_string(),
                    safety_state: current,
                    message: Some(
                        "沙盒模式中有未提交的修改！断开连接前请决定提交或回滚。".to_string(),
                    ),
                });
            }
            Some(action) => {
                resolve_dirty_sandbox_on_conn(&state, action).await?;
            }
        }
    }

    state.disconnect_gracefully().await;
    Ok(DirtyActionOutcome {
        status: "done".to_string(),
        safety_state: state.snapshot_safety().await,
        message: None,
    })
}

#[tauri::command]
pub async fn safe_exit(
    app: AppHandle,
    state: State<'_, DbManagerState>,
    dirty_action: Option<DirtyAction>,
) -> Result<DirtyActionOutcome, String> {
    let current = state.snapshot_safety().await;
    if current.mode == ExecutionMode::Sandbox && current.has_uncommitted {
        match dirty_action {
            None => {
                return Ok(DirtyActionOutcome {
                    status: "needs_dirty_decision".to_string(),
                    safety_state: current,
                    message: Some(
                        "沙盒模式中有未提交的修改！退出程序前请决定提交或回滚。".to_string(),
                    ),
                });
            }
            Some(action) => {
                resolve_dirty_sandbox_on_conn(&state, action).await?;
            }
        }
    }

    state.disconnect_gracefully().await;
    app.exit(0);
    Ok(DirtyActionOutcome {
        status: "done".to_string(),
        safety_state: SessionSafetyState::default(),
        message: None,
    })
}

#[tauri::command]
pub async fn use_database(
    state: State<'_, DbManagerState>,
    database: String,
) -> Result<(), String> {
    let mut conn_guard = state.query_conn.lock().await;
    let conn = conn_guard
        .as_mut()
        .ok_or_else(|| "当前未连接数据库".to_string())?;
    let escaped = database.replace('`', "``");
    conn.query_drop(format!("USE `{}`", escaped))
        .await
        .map_err(|e| format!("切换数据库失败：{}", e))?;

    if let Some(meta) = state.runtime_meta.write().await.as_mut() {
        meta.info.database = Some(database.clone());
        let mut builder = OptsBuilder::from_opts(meta.opts.clone());
        builder = builder.db_name(Some(database));
        meta.opts = Opts::from(builder);
    }
    Ok(())
}

/// 强停当前慢查询：严禁获取 query_conn 锁，直接从轻量 runtime_meta 读取 connection_id 并新建短连接发送 KILL QUERY
#[tauri::command]
pub async fn stop_active_query(state: State<'_, DbManagerState>) -> Result<String, String> {
    let meta = state
        .runtime_meta
        .read()
        .await
        .clone()
        .ok_or_else(|| "当前没有活跃连接".to_string())?;

    if meta.info.connection_id == 0 {
        return Err("未能获取有效的服务端 CONNECTION_ID".to_string());
    }

    let mut killer = Conn::new(meta.opts)
        .await
        .map_err(|e| format!("建立强停短连接失败：{}", e))?;
    killer
        .query_drop(format!("KILL QUERY {}", meta.info.connection_id))
        .await
        .map_err(|e| format!("发送 KILL QUERY 失败：{}", e))?;
    let _ = killer.disconnect().await;

    Ok(format!("已发送中断信号 KILL QUERY {}", meta.info.connection_id))
}

fn first_keyword_upper(sql: &str) -> String {
    sql.split_whitespace()
        .next()
        .unwrap_or("")
        .trim_start_matches('(')
        .to_ascii_uppercase()
}

#[derive(Debug, Clone)]
struct MysqlExecError {
    code: Option<u16>,
    raw_error: String,
}

fn map_mysql_error(err: mysql_async::Error) -> MysqlExecError {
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
        });
    }

    if let Some(ref mut res) = last_result {
        res.elapsed_ms = total_started.elapsed().as_millis();
        res.sandbox_reconnected = sandbox_reconnected;
        res.safety_state = state.snapshot_safety().await;
    }

    Ok(ExecuteOutcome {
        status: "ok".to_string(),
        result: last_result,
        diagnosis: None,
        dangerous_warnings: Vec::new(),
        safety_state: state.snapshot_safety().await,
        sandbox_reconnected: std::mem::take(&mut sandbox_reconnected),
    })
}

#[tauri::command]
pub async fn preview_table(
    state: State<'_, DbManagerState>,
    database: String,
    table: String,
) -> Result<QueryExecutionResult, String> {
    let db = database.replace('`', "``");
    let tbl = table.replace('`', "``");
    let sql = format!("SELECT * FROM `{}`.`{}` LIMIT 100", db, tbl);
    let plan = vec![(sql, PolicyEffect::None, None)];
    let (res, reconnected, err_opt) = run_plan_internal(&state, &plan, 100).await?;
    if let Some((_, exec_err)) = err_opt {
        return Err(exec_err.raw_error);
    }
    let mut r = res.ok_or_else(|| "未返回结果".to_string())?;
    r.sandbox_reconnected = reconnected;
    r.safety_state = state.snapshot_safety().await;
    Ok(r)
}

#[tauri::command]
pub async fn show_create_table(
    state: State<'_, DbManagerState>,
    database: String,
    table: String,
) -> Result<String, String> {
    let db = database.replace('`', "``");
    let tbl = table.replace('`', "``");
    let sql = format!("SHOW CREATE TABLE `{}`.`{}`", db, tbl);
    let plan = vec![(sql, PolicyEffect::None, None)];
    let (res, _, err_opt) = run_plan_internal(&state, &plan, 10).await?;
    if let Some((_, exec_err)) = err_opt {
        return Err(exec_err.raw_error);
    }
    if let Some(r) = res {
        if let Some(first_row) = r.rows.first() {
            if let Some(ddl_cell) = first_row.get(1) {
                return Ok(ddl_cell.value.clone());
            }
        }
    }
    Err("未能获取建表语句".to_string())
}

async fn run_plan_internal(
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
                let mut new_conn = Conn::new(meta.opts)
                    .await
                    .map_err(|e| format!("数据库连接已断开且重连失败：{}", e))?;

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
                    new_conn
                        .query_drop("SET autocommit = 0")
                        .await
                        .map_err(|e| format!("重连后恢复沙盒事务失败：{}", e))?;
                    let mut ws = state.safety_state.write().await;
                    clear_uncommitted_fields(&mut ws);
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

    for (idx, (stmt_sql, effect, stmt_line)) in plan.iter().enumerate() {
        match execute_single_streaming(conn, stmt_sql, max_rows).await {
            Ok(res) => {
                state
                    .apply_policy_effect(*effect, *stmt_line, stmt_sql)
                    .await;
                last_result = Some(res);
            }
            Err(exec_err) => {
                return Ok((None, sandbox_reconnected, Some((idx, exec_err))));
            }
        }
    }

    Ok((last_result, sandbox_reconnected, None))
}

async fn execute_single_streaming(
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

fn format_column_type(col: &Column) -> String {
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

fn format_blob_size(len: usize) -> String {
    if len < 1024 {
        format!("<BLOB {} B>", len)
    } else if len < 1024 * 1024 {
        format!("<BLOB {:.1} KB>", len as f64 / 1024.0)
    } else {
        format!("<BLOB {:.2} MB>", len as f64 / (1024.0 * 1024.0))
    }
}

fn decode_row(mut row: Row, cols: &[Column]) -> Vec<CellValue> {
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
    fs::write(&target, &sql).map_err(|e| format!("保存历史文件失败：{}", e))?;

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_format_blob_size() {
        assert_eq!(format_blob_size(512), "<BLOB 512 B>");
        assert_eq!(format_blob_size(12_700), "<BLOB 12.4 KB>");
    }

    #[test]
    fn test_value_precision_and_null_vs_empty() {
        assert_eq!(
            convert_mysql_value_typed(Value::NULL, ColumnType::MYSQL_TYPE_VARCHAR, 45),
            CellValue {
                kind: "null".to_string(),
                value: "NULL".to_string()
            }
        );

        let empty_str = convert_mysql_value_typed(
            Value::Bytes(Vec::new()),
            ColumnType::MYSQL_TYPE_VARCHAR,
            45,
        );
        assert_eq!(
            empty_str,
            CellValue {
                kind: "text".to_string(),
                value: "".to_string()
            }
        );

        let big_val = convert_mysql_value_typed(
            Value::Int(9_007_199_254_740_995),
            ColumnType::MYSQL_TYPE_LONGLONG,
            63,
        );
        assert_eq!(big_val.kind, "text");
        assert_eq!(big_val.value, "9007199254740995");

        let dec_val = convert_mysql_value_typed(
            Value::Bytes(b"123456789012345678.901234".to_vec()),
            ColumnType::MYSQL_TYPE_NEWDECIMAL,
            63,
        );
        assert_eq!(dec_val.kind, "text");
        assert_eq!(dec_val.value, "123456789012345678.901234");

        let blob_val = convert_mysql_value_typed(
            Value::Bytes(vec![0xff, 0x00, 0xfe, 0x10]),
            ColumnType::MYSQL_TYPE_BLOB,
            63,
        );
        assert_eq!(blob_val.kind, "blob");
        assert_eq!(blob_val.value, "<BLOB 4 B>");

        let text_val = convert_mysql_value_typed(
            Value::Bytes("中文文本".as_bytes().to_vec()),
            ColumnType::MYSQL_TYPE_BLOB,
            255,
        );
        assert_eq!(text_val.kind, "text");
        assert_eq!(text_val.value, "中文文本");
    }

    #[test]
    fn test_env_tag_initial_mode_mapping() {
        assert_eq!(
            resolve_initial_mode("green", "Normal", "ReadOnly"),
            ExecutionMode::Normal
        );
        assert_eq!(
            resolve_initial_mode("red", "Normal", "ReadOnly"),
            ExecutionMode::ReadOnly
        );
        assert_eq!(
            resolve_initial_mode("neutral", "Sandbox", "ReadOnly"),
            ExecutionMode::Normal
        );
    }

    #[test]
    fn test_three_mode_ast_policy_state_machine() {
        let sel = analyze_statement("SELECT * FROM users").unwrap();
        let show = analyze_statement("SHOW TABLES").unwrap();
        let ins = analyze_statement("INSERT INTO users (name) VALUES ('a')").unwrap();
        let del_where = analyze_statement("DELETE FROM users WHERE id = 1").unwrap();
        let del_all = analyze_statement("DELETE FROM users").unwrap();
        let upd_all = analyze_statement("UPDATE users SET a = 1").unwrap();
        let drop_tbl = analyze_statement("DROP TABLE users").unwrap();
        let trunc_tbl = analyze_statement("TRUNCATE TABLE users").unwrap();
        let alter_tbl = analyze_statement("ALTER TABLE users ADD COLUMN c INT").unwrap();
        let create_tbl = analyze_statement("CREATE TABLE t (id INT)").unwrap();
        let begin_tx = analyze_statement("BEGIN").unwrap();
        let start_tx = analyze_statement("START TRANSACTION").unwrap();
        let commit_tx = analyze_statement("COMMIT").unwrap();
        let rollback_tx = analyze_statement("ROLLBACK").unwrap();
        let auto_on = analyze_statement("SET autocommit = 1").unwrap();

        // 1. 只读模式：仅放行查询类语句，强拦截一切写入和 DDL
        assert_eq!(
            evaluate_statement_policy(ExecutionMode::ReadOnly, &sel, true, false),
            PolicyCheckResult::Allow(PolicyEffect::None)
        );
        assert_eq!(
            evaluate_statement_policy(ExecutionMode::ReadOnly, &show, true, false),
            PolicyCheckResult::Allow(PolicyEffect::None)
        );
        assert!(matches!(
            evaluate_statement_policy(ExecutionMode::ReadOnly, &ins, true, false),
            PolicyCheckResult::Block(_)
        ));
        assert!(matches!(
            evaluate_statement_policy(ExecutionMode::ReadOnly, &del_where, true, false),
            PolicyCheckResult::Block(_)
        ));
        assert!(matches!(
            evaluate_statement_policy(ExecutionMode::ReadOnly, &drop_tbl, true, false),
            PolicyCheckResult::Block(_)
        ));

        // 2. 正常模式：放行安全语句，高危操作弹出二次确认，确认后放行
        assert_eq!(
            evaluate_statement_policy(ExecutionMode::Normal, &del_where, true, false),
            PolicyCheckResult::Allow(PolicyEffect::None)
        );
        assert!(matches!(
            evaluate_statement_policy(ExecutionMode::Normal, &del_all, true, false),
            PolicyCheckResult::NeedsDangerConfirm(_)
        ));
        assert!(matches!(
            evaluate_statement_policy(ExecutionMode::Normal, &upd_all, true, false),
            PolicyCheckResult::NeedsDangerConfirm(_)
        ));
        assert!(matches!(
            evaluate_statement_policy(ExecutionMode::Normal, &drop_tbl, true, false),
            PolicyCheckResult::NeedsDangerConfirm(_)
        ));
        assert_eq!(
            evaluate_statement_policy(ExecutionMode::Normal, &drop_tbl, true, true),
            PolicyCheckResult::Allow(PolicyEffect::None)
        );

        // 3. 沙盒模式：DML 置脏、COMMIT/ROLLBACK 清脏、强拦截不可逆 DDL + BEGIN/START + autocommit=1
        assert_eq!(
            evaluate_statement_policy(ExecutionMode::Sandbox, &sel, true, false),
            PolicyCheckResult::Allow(PolicyEffect::None)
        );
        assert_eq!(
            evaluate_statement_policy(ExecutionMode::Sandbox, &ins, true, false),
            PolicyCheckResult::Allow(PolicyEffect::MarkDirty)
        );
        assert_eq!(
            evaluate_statement_policy(ExecutionMode::Sandbox, &del_where, true, false),
            PolicyCheckResult::Allow(PolicyEffect::MarkDirty)
        );
        assert_eq!(
            evaluate_statement_policy(ExecutionMode::Sandbox, &commit_tx, true, false),
            PolicyCheckResult::Allow(PolicyEffect::ClearDirty)
        );
        assert_eq!(
            evaluate_statement_policy(ExecutionMode::Sandbox, &rollback_tx, true, false),
            PolicyCheckResult::Allow(PolicyEffect::ClearDirty)
        );
        for blocked in [
            &drop_tbl,
            &trunc_tbl,
            &alter_tbl,
            &create_tbl,
            &begin_tx,
            &start_tx,
            &auto_on,
        ] {
            assert!(
                matches!(
                    evaluate_statement_policy(ExecutionMode::Sandbox, blocked, true, false),
                    PolicyCheckResult::Block(_)
                ),
                "沙盒模式应拦截 {:?}",
                blocked.command_tag
            );
        }
    }

    #[test]
    fn test_stored_connection_deserialize_compat_and_empty_password() {
        // 1. 缺少 encrypted_password / database / env_tag / port 的旧版 JSON 能正常反序列化
        let legacy_missing_pwd = r#"[
          {
            "id": "conn_1",
            "name": "旧版无密码配置",
            "host": "127.0.0.1",
            "user": "root"
          }
        ]"#;
        let parsed: Vec<StoredConnection> = serde_json::from_str(legacy_missing_pwd).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].encrypted_password, "");
        assert_eq!(parsed[0].port, 3306);
        assert_eq!(parsed[0].env_tag, "neutral");
        assert_eq!(parsed[0].database, None);

        // 2. 阶段一/二曾写入 camelCase 字段名（encryptedPassword / envTag）的 JSON 也能兼容读取
        let camel_json = r#"[
          {
            "id": "conn_1796366533044",
            "name": "本地 MySQL",
            "host": "127.0.0.1",
            "port": 3306,
            "user": "root",
            "encryptedPassword": "v1:hSgHl1GfJSuNZ5uI:FYK7nwOLxlbtDDUgsqJJRa/KSiJhig==",
            "database": null,
            "envTag": "green"
          }
        ]"#;
        let parsed_camel: Vec<StoredConnection> = serde_json::from_str(camel_json).unwrap();
        assert_eq!(parsed_camel[0].env_tag, "green");
        assert_eq!(
            parsed_camel[0].encrypted_password,
            "v1:hSgHl1GfJSuNZ5uI:FYK7nwOLxlbtDDUgsqJJRa/KSiJhig=="
        );

        // 3. 空密码序列化后再反序列化，确保不会省略字段或解析失败
        let empty_pwd_conn = vec![StoredConnection {
            id: "conn_empty".to_string(),
            name: "空密码测试".to_string(),
            host: "127.0.0.1".to_string(),
            port: 3306,
            user: "root".to_string(),
            encrypted_password: String::new(),
            database: None,
            env_tag: "green".to_string(),
        }];
        let json = serde_json::to_string_pretty(&empty_pwd_conn).unwrap();
        assert!(json.contains("\"encrypted_password\": \"\""));
        let roundtrip: Vec<StoredConnection> = serde_json::from_str(&json).unwrap();
        assert_eq!(roundtrip[0].encrypted_password, "");
        assert_eq!(roundtrip[0].env_tag, "green");
    }

    #[tokio::test]
    async fn test_sandbox_update_marks_has_uncommitted_true() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("cuesql_sandbox_dirty_{}", nanos));
        let paths = AppPaths::build_from_root(root.clone(), "data").unwrap();
        paths.ensure_writable().unwrap();
        let crypto = LocalCrypto::load_or_create(&paths).unwrap();
        let state = DbManagerState::new(paths, crypto);

        // 模拟进入沙盒模式
        {
            let mut ws = state.safety_state.write().await;
            ws.mode = ExecutionMode::Sandbox;
            ws.has_uncommitted = false;
            ws.env_tag = "green".to_string();
        }

        // 分析一条 UPDATE 语句并应用成功执行后的策略效果（无论 affected_rows 是否为 0）
        let upd_sql = "UPDATE students SET score = 95 WHERE id = 999";
        let upd = analyze_statement(upd_sql).unwrap();
        let check = evaluate_statement_policy(ExecutionMode::Sandbox, &upd, true, false);
        assert_eq!(check, PolicyCheckResult::Allow(PolicyEffect::MarkDirty));

        if let PolicyCheckResult::Allow(effect) = check {
            state.apply_policy_effect(effect, Some(13), upd_sql).await;
        }

        let snap = state.snapshot_safety().await;
        assert_eq!(snap.mode, ExecutionMode::Sandbox);
        assert!(snap.has_uncommitted, "沙盒模式下执行 UPDATE 成功后 has_uncommitted 必须为 true");
        assert_eq!(snap.uncommitted_count, 1);
        assert_eq!(snap.uncommitted_ops[0].line, Some(13));

        // 再执行第 2 条 DML（INSERT），累计 uncommitted_count 应为 2 并记录各自起始行号
        let ins_sql = "INSERT INTO students (name) VALUES ('沙盒测试')";
        let ins = analyze_statement(ins_sql).unwrap();
        if let PolicyCheckResult::Allow(effect) =
            evaluate_statement_policy(ExecutionMode::Sandbox, &ins, true, false)
        {
            state.apply_policy_effect(effect, Some(18), ins_sql).await;
        }
        let snap2 = state.snapshot_safety().await;
        assert_eq!(snap2.uncommitted_count, 2);
        assert_eq!(snap2.uncommitted_ops[0].line, Some(13));
        assert_eq!(snap2.uncommitted_ops[1].line, Some(18));
        assert!(snap2.uncommitted_ops[1].sql_preview.contains("INSERT INTO students"));

        // 执行 ROLLBACK 后应彻底清零计数与未提交明细
        let rb_stmt = analyze_statement("ROLLBACK").unwrap();
        if let PolicyCheckResult::Allow(effect) =
            evaluate_statement_policy(ExecutionMode::Sandbox, &rb_stmt, true, false)
        {
            state.apply_policy_effect(effect, None, "ROLLBACK").await;
        }
        let snap_after = state.snapshot_safety().await;
        assert!(!snap_after.has_uncommitted);
        assert_eq!(snap_after.uncommitted_count, 0);
        assert!(snap_after.uncommitted_ops.is_empty());

        let _ = fs::remove_dir_all(&root);
    }
}
