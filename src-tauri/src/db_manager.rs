use crate::analyzer::{
    analyze_statement, split_statements, AnalyzedStatement, DangerousOp, LearningState,
    StatementKind,
};
use crate::crypto::LocalCrypto;
use crate::error_doctor::{
    diagnose_mysql_error_with_code, precheck_sql, print_terminal_diagnosis,
    translate_connection_error, ErrorDiagnosis,
};
use crate::paths::AppPaths;
use crate::settings::SettingsState;
use chrono::Local;
use encoding_rs::{CoderResult, Decoder, GBK, UTF_8};
use mysql_async::consts::ColumnType;
use mysql_async::prelude::Queryable;
use mysql_async::{Column, Conn, Opts, OptsBuilder, Params, Row, Value};
use serde::{Deserialize, Serialize};
use sqlparser::ast::{Delete, FromTable, Statement, TableFactor};
use sqlparser::dialect::MySqlDialect;
use sqlparser::parser::Parser;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufReader, Read};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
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

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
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
    #[serde(default = "default_true", alias = "autoReadOnly")]
    pub auto_read_only: bool,
}

impl Default for StoredConnection {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            host: String::new(),
            port: default_mysql_port(),
            user: String::new(),
            encrypted_password: String::new(),
            database: None,
            env_tag: default_env_tag(),
            auto_read_only: true,
        }
    }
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
    pub auto_read_only: bool,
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
    #[serde(default = "default_true")]
    pub auto_read_only: bool,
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
            env_tag: default_env_tag(),
            auto_read_only: true,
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
    #[serde(default)]
    pub column_default: Option<String>,
    #[serde(default)]
    pub extra: String,
    #[serde(default)]
    pub column_comment: String,
    #[serde(default)]
    pub character_set: Option<String>,
    #[serde(default)]
    pub collation: Option<String>,
    #[serde(default)]
    pub max_length: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TableObjectMeta {
    pub name: String,
    pub table_type: String, // "BASE TABLE" | "VIEW" | "SYSTEM VIEW"
    pub engine: String,
    pub table_rows: u64,
    pub comment: String,
    pub collation: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct IndexMeta {
    pub index_name: String,
    pub non_unique: bool,
    pub seq_in_index: u32,
    pub column_name: String,
    pub index_type: String,
    pub nullable: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ForeignKeyMeta {
    pub constraint_name: String,
    pub column_name: String,
    pub referenced_table_schema: String,
    pub referenced_table_name: String,
    pub referenced_column_name: String,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TableStructureDetails {
    pub database: String,
    pub table: String,
    pub table_info: Option<TableObjectMeta>,
    pub columns: Vec<ColumnMeta>,
    pub indexes: Vec<IndexMeta>,
    pub foreign_keys: Vec<ForeignKeyMeta>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SchemaMetadata {
    pub databases: Vec<String>,
    pub tables: HashMap<String, Vec<String>>,
    pub table_infos: HashMap<String, Vec<TableObjectMeta>>,
    pub columns: HashMap<String, Vec<ColumnMeta>>,
    pub indexes: HashMap<String, Vec<IndexMeta>>,
    pub foreign_keys: HashMap<String, Vec<ForeignKeyMeta>>,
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

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SandboxCellDiff {
    pub column: String,
    pub before: String,
    pub after: String,
    pub changed: bool,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SandboxRowDiff {
    pub kind: String, // insert | update | delete
    pub key: String,
    pub cells: Vec<SandboxCellDiff>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SandboxChange {
    pub table: String,
    pub kind: String,
    pub sql_preview: String,
    pub rows: Vec<SandboxRowDiff>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteOutcome {    pub status: String, // "ok" | "diagnosis" | "needs_danger_confirm"
    pub result: Option<QueryExecutionResult>,
    pub diagnosis: Option<ErrorDiagnosis>,
    pub dangerous_warnings: Vec<DangerousOp>,
    pub safety_state: SessionSafetyState,
    pub sandbox_reconnected: bool,
    pub current_database: Option<String>,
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
    pub active_browse_conn_id: Arc<AtomicU64>,
    pub long_task_cancel: Arc<AtomicBool>,
    pub sandbox_changes: Arc<RwLock<Vec<SandboxChange>>>,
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

/// 纯函数：根据环境色标、单连接自动只读开关与全局设置确定连接后的初始执行模式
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
            active_browse_conn_id: Arc::new(AtomicU64::new(0)),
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
        self.active_browse_conn_id.store(0, Ordering::SeqCst);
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
    crate::paths::atomic_write_bytes(&paths.connections_file, json.as_bytes())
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
        auto_read_only: c.auto_read_only,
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
            "green" | "orange" | "red" | "neutral" => input.env_tag,
            _ => "neutral".to_string(),
        },
        auto_read_only: input.auto_read_only,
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
        .map_err(|e| {
            translate_connection_error(
                &e,
                &input.host,
                input.port,
                &input.user,
                input.database.as_deref(),
            )
        })?;
    let ver: Option<String> = conn
        .query_first("SELECT VERSION()")
        .await
        .map_err(|e| {
            translate_connection_error(
                &e,
                &input.host,
                input.port,
                &input.user,
                input.database.as_deref(),
            )
        })?;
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

    let mut conn = Conn::new(opts.clone()).await.map_err(|e| {
        translate_connection_error(
            &e,
            &profile.host,
            profile.port,
            &profile.user,
            profile.database.as_deref(),
        )
    })?;

    let conn_info: Option<(u64, String)> = conn
        .query_first("SELECT CONNECTION_ID(), VERSION()")
        .await
        .map_err(|e| {
            translate_connection_error(
                &e,
                &profile.host,
                profile.port,
                &profile.user,
                profile.database.as_deref(),
            )
        })?;
    let (connection_id, server_version) = conn_info.unwrap_or((0, "未知".to_string()));

    // 色标智能联动：生产环境(red)支持连接级自动只读开关，同时兼容全局红/绿库默认策略
    let safety_cfg = settings_state.get_snapshot().await.safety;
    let initial_mode = resolve_connection_initial_mode(
        &profile.env_tag,
        profile.auto_read_only,
        &safety_cfg.green_db_default_mode,
        &safety_cfg.red_db_default_mode,
    );

    if initial_mode == ExecutionMode::Sandbox {
        conn.query_drop("SET autocommit = 0").await.map_err(|e| {
            translate_connection_error(
                &e,
                &profile.host,
                profile.port,
                &profile.user,
                profile.database.as_deref(),
            )
        })?;
    } else if initial_mode == ExecutionMode::ReadOnly {
        let _ = conn.query_drop("SET autocommit = 1").await;
        let _ = conn.query_drop("SET SESSION TRANSACTION READ ONLY").await;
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
    clear_sandbox_changes(&state).await;
    *state.runtime_meta.write().await = Some(ActiveSessionMeta {
        info: info.clone(),
        opts: opts.clone(),
    });
    *state.safety_state.write().await = safety_state;

    // 静默记录最近连接记忆，供下次启动自动恢复
    settings_state
        .record_connected(&info.id, info.database.clone())
        .await;

    let initial_db = info.database.clone();
    spawn_metadata_fetch(app, opts, initial_db, state.schema_cache.clone());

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
    drop(ws);
    clear_sandbox_changes(state).await;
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

pub(crate) fn value_to_opt_string(v: &Value) -> Option<String> {
    match v {
        Value::NULL => None,
        Value::Bytes(b) => Some(String::from_utf8_lossy(b).into_owned()),
        Value::Int(i) => Some(i.to_string()),
        Value::UInt(u) => Some(u.to_string()),
        Value::Float(f) => Some(f.to_string()),
        Value::Double(d) => Some(d.to_string()),
        Value::Date(y, m, d, hh, mm, ss, micro) => Some(if *hh == 0 && *mm == 0 && *ss == 0 && *micro == 0 {
            format!("{:04}-{:02}-{:02}", y, m, d)
        } else {
            format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02}", y, m, d, hh, mm, ss)
        }),
        Value::Time(neg, days, hh, mm, ss, _) => {
            let sign = if *neg { "-" } else { "" };
            Some(format!("{}{:02}:{:02}:{:02}", sign, days * 24 + u32::from(*hh), mm, ss))
        }
    }
}

pub(crate) fn value_to_string(v: &Value) -> String {
    value_to_opt_string(v).unwrap_or_default()
}

pub(crate) fn value_to_u64(v: &Value) -> Option<u64> {
    match v {
        Value::NULL => None,
        Value::UInt(u) => Some(*u),
        Value::Int(i) => u64::try_from(*i).ok(),
        Value::Bytes(b) => String::from_utf8_lossy(b).trim().parse::<u64>().ok(),
        Value::Double(d) if *d >= 0.0 => Some(*d as u64),
        Value::Float(f) if *f >= 0.0 => Some(*f as u64),
        _ => None,
    }
}

fn spawn_metadata_fetch(
    app: AppHandle,
    opts: Opts,
    active_db: Option<String>,
    schema_cache: Arc<RwLock<SchemaMetadata>>,
) {
    tokio::spawn(async move {
        if let Ok(meta) = fetch_initial_metadata(opts, active_db.as_deref()).await {
            *schema_cache.write().await = meta.clone();
            let _ = app.emit("db://metadata-ready", meta);
        }
    });
}

/// 严格懒加载初始元数据：连接时仅拉取数据库名列表；若已指定默认库，仅按需预拉取当前库表清单（绝不全局扫描所有库表与 COLUMNS）
async fn fetch_initial_metadata(
    opts: Opts,
    active_db: Option<&str>,
) -> Result<SchemaMetadata, String> {
    let mut conn = Conn::new(opts)
        .await
        .map_err(|e| format!("元数据连接失败：{}", e))?;

    let databases: Vec<String> = conn
        .query("SELECT SCHEMA_NAME FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME")
        .await
        .map_err(|e| format!("读取数据库列表失败：{}", e))?;

    let mut tables = HashMap::new();
    let mut table_infos = HashMap::new();

    if let Some(db) = active_db.filter(|s| !s.trim().is_empty()) {
        if let Ok(list) = fetch_database_tables_on_conn(&mut conn, db).await {
            let names: Vec<String> = list.iter().map(|t| t.name.clone()).collect();
            tables.insert(db.to_string(), names);
            table_infos.insert(db.to_string(), list);
        }
    }

    let _ = conn.disconnect().await;
    Ok(SchemaMetadata {
        databases,
        tables,
        table_infos,
        columns: HashMap::new(),
        indexes: HashMap::new(),
        foreign_keys: HashMap::new(),
    })
}

pub(crate) async fn fetch_database_tables_on_conn(
    conn: &mut Conn,
    database: &str,
) -> Result<Vec<TableObjectMeta>, String> {
    let mut res = conn
        .exec_iter(
            "SELECT TABLE_NAME, TABLE_TYPE, COALESCE(ENGINE, ''), COALESCE(TABLE_ROWS, 0), COALESCE(TABLE_COMMENT, ''), COALESCE(TABLE_COLLATION, '') \
             FROM information_schema.TABLES \
             WHERE TABLE_SCHEMA = ? \
             ORDER BY TABLE_NAME",
            (database,),
        )
        .await
        .map_err(|e| format!("读取库 `{}` 表清单失败：{}", database, e))?;

    let mut out = Vec::new();
    while let Some(mut row) = res.next().await.map_err(|e| format!("读取表元数据行失败：{}", e))? {
        let name = row.take::<Value, usize>(0).map(|v| value_to_string(&v)).unwrap_or_default();
        let table_type = row
            .take::<Value, usize>(1)
            .map(|v| value_to_string(&v))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "BASE TABLE".to_string());
        let engine = row.take::<Value, usize>(2).map(|v| value_to_string(&v)).unwrap_or_default();
        let table_rows = row.take::<Value, usize>(3).and_then(|v| value_to_u64(&v)).unwrap_or(0);
        let comment = row.take::<Value, usize>(4).map(|v| value_to_string(&v)).unwrap_or_default();
        let collation = row.take::<Value, usize>(5).map(|v| value_to_string(&v)).unwrap_or_default();
        if !name.is_empty() {
            out.push(TableObjectMeta {
                name,
                table_type,
                engine,
                table_rows,
                comment,
                collation,
            });
        }
    }
    res.drop_result().await.ok();
    Ok(out)
}

pub(crate) async fn fetch_table_structure_on_conn(
    conn: &mut Conn,
    database: &str,
    table: &str,
) -> Result<TableStructureDetails, String> {
    let mut table_info: Option<TableObjectMeta> = None;
    if let Ok(mut tbl_res) = conn
        .exec_iter(
            "SELECT TABLE_NAME, TABLE_TYPE, COALESCE(ENGINE, ''), COALESCE(TABLE_ROWS, 0), COALESCE(TABLE_COMMENT, ''), COALESCE(TABLE_COLLATION, '') \
             FROM information_schema.TABLES \
             WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? LIMIT 1",
            (database, table),
        )
        .await
    {
        if let Ok(Some(mut row)) = tbl_res.next().await {
            table_info = Some(TableObjectMeta {
                name: row.take::<Value, usize>(0).map(|v| value_to_string(&v)).unwrap_or_else(|| table.to_string()),
                table_type: row
                    .take::<Value, usize>(1)
                    .map(|v| value_to_string(&v))
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "BASE TABLE".to_string()),
                engine: row.take::<Value, usize>(2).map(|v| value_to_string(&v)).unwrap_or_default(),
                table_rows: row.take::<Value, usize>(3).and_then(|v| value_to_u64(&v)).unwrap_or(0),
                comment: row.take::<Value, usize>(4).map(|v| value_to_string(&v)).unwrap_or_default(),
                collation: row.take::<Value, usize>(5).map(|v| value_to_string(&v)).unwrap_or_default(),
            });
        }
        let _ = tbl_res.drop_result().await;
    }

    let mut col_res = conn
        .exec_iter(
            "SELECT COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, COLUMN_DEFAULT, COALESCE(EXTRA, ''), COALESCE(COLUMN_COMMENT, ''), CHARACTER_SET_NAME, COLLATION_NAME, CHARACTER_MAXIMUM_LENGTH \
             FROM information_schema.COLUMNS \
             WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? \
             ORDER BY ORDINAL_POSITION",
            (database, table),
        )
        .await
        .map_err(|e| format!("读取 `{}`.`{}` 字段详情失败：{}", database, table, e))?;

    let mut columns = Vec::new();
    while let Some(mut row) = col_res.next().await.map_err(|e| format!("解析字段元数据行失败：{}", e))? {
        let name = row.take::<Value, usize>(0).map(|v| value_to_string(&v)).unwrap_or_default();
        let data_type = row.take::<Value, usize>(1).map(|v| value_to_string(&v)).unwrap_or_default();
        let column_type = row.take::<Value, usize>(2).map(|v| value_to_string(&v)).unwrap_or_default();
        let is_nullable = row
            .take::<Value, usize>(3)
            .map(|v| value_to_string(&v).eq_ignore_ascii_case("YES"))
            .unwrap_or(true);
        let column_key = row.take::<Value, usize>(4).map(|v| value_to_string(&v)).unwrap_or_default();
        let column_default = row.take::<Value, usize>(5).and_then(|v| value_to_opt_string(&v));
        let extra = row.take::<Value, usize>(6).map(|v| value_to_string(&v)).unwrap_or_default();
        let column_comment = row.take::<Value, usize>(7).map(|v| value_to_string(&v)).unwrap_or_default();
        let character_set = row.take::<Value, usize>(8).and_then(|v| value_to_opt_string(&v));
        let collation = row.take::<Value, usize>(9).and_then(|v| value_to_opt_string(&v));
        let max_length = row.take::<Value, usize>(10).and_then(|v| value_to_u64(&v));
        if !name.is_empty() {
            columns.push(ColumnMeta {
                name,
                data_type,
                column_type,
                is_nullable,
                column_key,
                column_default,
                extra,
                column_comment,
                character_set,
                collation,
                max_length,
            });
        }
    }
    let _ = col_res.drop_result().await;

    let mut idx_res = conn
        .exec_iter(
            "SELECT INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME, COALESCE(INDEX_TYPE, 'BTREE'), COALESCE(NULLABLE, '') \
             FROM information_schema.STATISTICS \
             WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? \
             ORDER BY INDEX_NAME, SEQ_IN_INDEX",
            (database, table),
        )
        .await
        .map_err(|e| format!("读取索引元数据失败：{}", e))?;

    let mut indexes = Vec::new();
    while let Some(mut row) = idx_res.next().await.map_err(|e| format!("解析索引元数据行失败：{}", e))? {
        let index_name = row.take::<Value, usize>(0).map(|v| value_to_string(&v)).unwrap_or_default();
        let non_unique = row.take::<Value, usize>(1).and_then(|v| value_to_u64(&v)).unwrap_or(1) != 0;
        let seq_in_index = row.take::<Value, usize>(2).and_then(|v| value_to_u64(&v)).unwrap_or(1) as u32;
        let column_name = row.take::<Value, usize>(3).map(|v| value_to_string(&v)).unwrap_or_default();
        let index_type = row.take::<Value, usize>(4).map(|v| value_to_string(&v)).unwrap_or_else(|| "BTREE".to_string());
        let nullable = row.take::<Value, usize>(5).map(|v| value_to_string(&v)).unwrap_or_default();
        if !index_name.is_empty() && !column_name.is_empty() {
            indexes.push(IndexMeta {
                index_name,
                non_unique,
                seq_in_index,
                column_name,
                index_type,
                nullable,
            });
        }
    }
    let _ = idx_res.drop_result().await;

    let mut fk_res = conn
        .exec_iter(
            "SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME \
             FROM information_schema.KEY_COLUMN_USAGE \
             WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL \
             ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION",
            (database, table),
        )
        .await
        .map_err(|e| format!("读取外键元数据失败：{}", e))?;

    let mut foreign_keys = Vec::new();
    while let Some(mut row) = fk_res.next().await.map_err(|e| format!("解析外键元数据行失败：{}", e))? {
        let constraint_name = row.take::<Value, usize>(0).map(|v| value_to_string(&v)).unwrap_or_default();
        let column_name = row.take::<Value, usize>(1).map(|v| value_to_string(&v)).unwrap_or_default();
        let referenced_table_schema = row.take::<Value, usize>(2).map(|v| value_to_string(&v)).unwrap_or_else(|| database.to_string());
        let referenced_table_name = row.take::<Value, usize>(3).map(|v| value_to_string(&v)).unwrap_or_default();
        let referenced_column_name = row.take::<Value, usize>(4).map(|v| value_to_string(&v)).unwrap_or_default();
        if !column_name.is_empty() && !referenced_table_name.is_empty() && !referenced_column_name.is_empty() {
            foreign_keys.push(ForeignKeyMeta {
                constraint_name,
                column_name,
                referenced_table_schema,
                referenced_table_name,
                referenced_column_name,
            });
        }
    }
    let _ = fk_res.drop_result().await;

    Ok(TableStructureDetails {
        database: database.to_string(),
        table: table.to_string(),
        table_info,
        columns,
        indexes,
        foreign_keys,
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
    let (opts, active_db) = state
        .runtime_meta
        .read()
        .await
        .as_ref()
        .map(|m| (m.opts.clone(), m.info.database.clone()))
        .ok_or_else(|| "当前未连接数据库".to_string())?;
    spawn_metadata_fetch(app, opts, active_db, state.schema_cache.clone());
    Ok(())
}

#[tauri::command]
pub async fn fetch_database_tables(
    state: State<'_, DbManagerState>,
    database: String,
    force_refresh: Option<bool>,
) -> Result<Vec<TableObjectMeta>, String> {
    if !force_refresh.unwrap_or(false) {
        if let Some(cached) = state.schema_cache.read().await.table_infos.get(&database) {
            return Ok(cached.clone());
        }
    }

    let meta = state
        .runtime_meta
        .read()
        .await
        .clone()
        .ok_or_else(|| "当前未连接数据库".to_string())?;

    let mut conn = Conn::new(meta.opts).await.map_err(|e| {
        translate_connection_error(
            &e,
            &meta.info.host,
            meta.info.port,
            &meta.info.user,
            Some(&database),
        )
    })?;
    let list = fetch_database_tables_on_conn(&mut conn, &database).await?;
    let _ = conn.disconnect().await;

    let names: Vec<String> = list.iter().map(|t| t.name.clone()).collect();
    {
        let mut cache = state.schema_cache.write().await;
        cache.tables.insert(database.clone(), names);
        cache.table_infos.insert(database, list.clone());
    }
    Ok(list)
}

#[tauri::command]
pub async fn fetch_table_details(
    state: State<'_, DbManagerState>,
    database: String,
    table: String,
    force_refresh: Option<bool>,
) -> Result<TableStructureDetails, String> {
    let key = format!("{}.{}", database, table);
    if !force_refresh.unwrap_or(false) {
        let cache = state.schema_cache.read().await;
        if let (Some(cols), Some(idxs)) = (cache.columns.get(&key), cache.indexes.get(&key)) {
            let tbl_info = cache
                .table_infos
                .get(&database)
                .and_then(|v| v.iter().find(|t| t.name == table).cloned());
            let fks = cache.foreign_keys.get(&key).cloned().unwrap_or_default();
            return Ok(TableStructureDetails {
                database,
                table,
                table_info: tbl_info,
                columns: cols.clone(),
                indexes: idxs.clone(),
                foreign_keys: fks,
            });
        }
    }

    let meta = state
        .runtime_meta
        .read()
        .await
        .clone()
        .ok_or_else(|| "当前未连接数据库".to_string())?;

    let mut conn = Conn::new(meta.opts).await.map_err(|e| {
        translate_connection_error(
            &e,
            &meta.info.host,
            meta.info.port,
            &meta.info.user,
            Some(&database),
        )
    })?;
    let details = fetch_table_structure_on_conn(&mut conn, &database, &table).await?;
    let _ = conn.disconnect().await;

    {
        let mut cache = state.schema_cache.write().await;
        cache.columns.insert(key.clone(), details.columns.clone());
        cache.indexes.insert(key.clone(), details.indexes.clone());
        cache.foreign_keys.insert(key, details.foreign_keys.clone());
        if let Some(ref info) = details.table_info {
            let entry = cache.table_infos.entry(database.clone()).or_default();
            if let Some(pos) = entry.iter().position(|t| t.name == info.name) {
                entry[pos] = info.clone();
            } else {
                entry.push(info.clone());
            }
        }
    }
    Ok(details)
}

#[tauri::command]
pub async fn fetch_table_columns(
    state: State<'_, DbManagerState>,
    database: String,
    table: String,
) -> Result<Vec<ColumnMeta>, String> {
    let details = fetch_table_details(state, database, table, Some(false)).await?;
    Ok(details.columns)
}

#[tauri::command]
pub async fn disconnect_db(
    state: State<'_, DbManagerState>,
    settings_state: State<'_, SettingsState>,
    dirty_action: Option<DirtyAction>,
    is_manual: Option<bool>,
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
    if is_manual.unwrap_or(true) {
        settings_state.record_disconnected().await;
    }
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
    settings_state: State<'_, SettingsState>,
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
        builder = builder.db_name(Some(database.clone()));
        meta.opts = Opts::from(builder);
    }
    settings_state.record_active_database(Some(database)).await;
    Ok(())
}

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

fn extract_use_database_name(sql: &str) -> Option<String> {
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

/* ==================== 阶段三：EXPLAIN 体检、练习库与 CSV 拖拽导入 ==================== */

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExplainStep {
    pub id: String,
    pub select_type: String,
    pub table: String,
    pub access_type: String,
    pub key: String,
    pub rows: String,
    pub extra: String,
    pub severity: String, // "good" | "warn" | "bad"
    pub explanation: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExplainReport {
    pub sql: String,
    pub elapsed_ms: u128,
    pub steps: Vec<ExplainStep>,
    pub summary: String,
    pub raw_plan_text: Option<String>,
    pub is_raw_tree: bool,
}

fn find_explain_col(cols: &[QueryColumn], aliases: &[&str]) -> Option<usize> {
    cols.iter().position(|c| {
        let cname = c.name.trim();
        aliases.iter().any(|alias| cname.eq_ignore_ascii_case(alias))
    })
}

fn normalize_explain_cell(cell: Option<&CellValue>, fallback: &str) -> String {
    match cell {
        None => fallback.to_string(),
        Some(c) => {
            let trimmed = c.value.trim();
            if c.kind == "null"
                || trimmed.is_empty()
                || trimmed.eq_ignore_ascii_case("null")
                || trimmed == "-"
            {
                fallback.to_string()
            } else {
                trimmed.to_string()
            }
        }
    }
}

fn format_raw_explain_fallback_text(cols: &[QueryColumn], rows: &[Vec<CellValue>]) -> String {
    if cols.len() == 1
        && cols
            .first()
            .is_some_and(|c| c.name.trim().eq_ignore_ascii_case("EXPLAIN"))
    {
        let lines: Vec<String> = rows
            .iter()
            .filter_map(|r| r.first())
            .map(|c| {
                if c.kind == "null" {
                    "NULL".to_string()
                } else {
                    c.value.clone()
                }
            })
            .filter(|s| !s.trim().is_empty())
            .collect();
        if lines.is_empty() {
            return "（数据库返回了空的 EXPLAIN 文本结果）".to_string();
        }
        return lines.join("\n");
    }

    let mut out = Vec::with_capacity(rows.len() + 1);
    let header: Vec<&str> = cols.iter().map(|c| c.name.as_str()).collect();
    if !header.is_empty() {
        out.push(header.join(" | "));
    }
    for row in rows {
        let cells: Vec<String> = row
            .iter()
            .map(|c| {
                if c.kind == "null" {
                    "NULL".to_string()
                } else if c.value.trim().is_empty() {
                    "-".to_string()
                } else {
                    c.value.clone()
                }
            })
            .collect();
        out.push(cells.join(" | "));
    }
    if out.is_empty() {
        "（数据库未返回执行计划文本）".to_string()
    } else {
        out.join("\n")
    }
}

pub fn translate_explain_rows(
    sql: &str,
    cols: &[QueryColumn],
    rows: &[Vec<CellValue>],
    elapsed_ms: u128,
) -> ExplainReport {
    // 1. MySQL 9.7+/26.7+ TREE 或单列 EXPLAIN 原始文本结果：直接以等宽代码块展示，避免掉入空白兜底卡片
    if cols.len() == 1
        && cols
            .first()
            .is_some_and(|c| c.name.trim().eq_ignore_ascii_case("EXPLAIN"))
    {
        let raw_text = format_raw_explain_fallback_text(cols, rows);
        return ExplainReport {
            sql: sql.to_string(),
            elapsed_ms,
            steps: Vec::new(),
            summary: "当前数据库返回了树形/文本执行计划（单列 EXPLAIN），以下为原始执行计划输出：".to_string(),
            raw_plan_text: Some(raw_text),
            is_raw_tree: true,
        };
    }

    let get_cell = |row: &[CellValue], aliases: &[&str], fallback: &str| -> String {
        let cell = find_explain_col(cols, aliases).and_then(|i| row.get(i));
        normalize_explain_cell(cell, fallback)
    };

    let mut steps = Vec::with_capacity(rows.len());
    let mut has_full_scan = false;
    let mut has_filesort = false;

    for row in rows {
        let id = get_cell(row, &["id"], "1");
        let select_type = get_cell(row, &["select_type", "selectType"], "SIMPLE");
        let mut table = get_cell(row, &["table", "table_name", "tableName"], "未知");
        let access_type = get_cell(row, &["type", "access_type", "accessType"], "未知");
        let key = get_cell(row, &["key", "index", "index_name", "indexName"], "无");
        let est_rows = get_cell(row, &["rows", "est_rows", "estRows", "scanned_rows"], "0");
        let extra = get_cell(row, &["extra", "Extra"], "无");

        if table == "未知" && extra.contains("No tables used") {
            table = "无".to_string();
        }

        let mut notes = Vec::new();
        let mut severity = "good";

        match access_type.as_str() {
            "ALL" => {
                severity = "bad";
                has_full_scan = true;
                notes.push(format!(
                    "对表 `{}` 执行了全表扫描（预计扫描 {} 行），数据量大时可能较慢；建议检查 WHERE/JOIN 字段是否缺少索引。",
                    table, est_rows
                ));
            }
            "index" => {
                severity = "warn";
                notes.push(format!(
                    "遍历了整棵索引树（type=index，预计 {} 行），建议进一步收窄查询条件。",
                    est_rows
                ));
            }
            "range" => {
                notes.push(format!("使用索引 `{}` 进行范围扫描，效率较好。", key));
            }
            "ref" | "eq_ref" | "const" | "system" => {
                notes.push(format!(
                    "通过索引 `{}`（{}）精准定位数据（预计 {} 行），性能优秀。",
                    key, access_type, est_rows
                ));
            }
            _ => {
                if extra.contains("No tables used") {
                    notes.push("当前查询未涉及具体数据表（No tables used），无需索引扫描。".to_string());
                } else {
                    notes.push(format!("访问类型 `{}`，预计扫描 {} 行。", access_type, est_rows));
                }
            }
        }

        if extra != "无" && extra.contains("Using filesort") {
            if severity == "good" {
                severity = "warn";
            }
            has_filesort = true;
            notes.push("出现 Using filesort：ORDER BY 未能直接利用索引排序，需额外内存/磁盘排序。".to_string());
        }
        if extra != "无" && extra.contains("Using temporary") {
            severity = "bad";
            notes.push("出现 Using temporary：MySQL 创建了临时表处理分组/去重，建议优化 GROUP BY 或索引。".to_string());
        }
        if extra != "无" && extra.contains("Using index") && !extra.contains("Using index condition") {
            notes.push("命中覆盖索引（Using index），无需回表查询，速度极快。".to_string());
        }

        steps.push(ExplainStep {
            id,
            select_type,
            table,
            access_type,
            key,
            rows: est_rows,
            extra,
            severity: severity.to_string(),
            explanation: notes.join(" "),
        });
    }

    // 2. 若返回行非空但所有行均未解析出有效 type（如非结构化文本或异常表头），严禁误报「索引利用情况良好」
    let any_valid_type = steps.iter().any(|s| s.access_type != "未知");
    let any_no_tables = steps.iter().any(|s| s.extra.contains("No tables used"));
    if !steps.is_empty() && !any_valid_type && !any_no_tables {
        let raw_text = format_raw_explain_fallback_text(cols, rows);
        return ExplainReport {
            sql: sql.to_string(),
            elapsed_ms,
            steps: Vec::new(),
            summary: "未从返回结果中识别出标准 EXPLAIN 表格列（table / type / key / rows），已直接展示原始输出：".to_string(),
            raw_plan_text: Some(raw_text),
            is_raw_tree: true,
        };
    }

    let summary = if steps.is_empty() {
        "MySQL 未返回执行计划详情。".to_string()
    } else if has_full_scan {
        "体检结论：存在全表扫描（type=ALL），建议为高频过滤或关联列补充索引。".to_string()
    } else if has_filesort {
        "体检结论：整体命中索引，但存在文件排序（Using filesort），大表排序可考虑联合索引。".to_string()
    } else {
        "体检结论：索引利用情况良好，无明显全表扫描瓶颈。".to_string()
    };

    ExplainReport {
        sql: sql.to_string(),
        elapsed_ms,
        steps,
        summary,
        raw_plan_text: None,
        is_raw_tree: false,
    }
}

#[derive(Debug, Clone)]
pub struct PreparedExplainPlan {
    pub target_sql: String,
    pub plan: Vec<(String, PolicyEffect, Option<u32>)>,
    pub fallback_plan: Option<Vec<(String, PolicyEffect, Option<u32>)>>,
}

fn skip_leading_sql_ws_and_comments(mut text: &str) -> &str {
    loop {
        text = text.trim_start();
        if text.starts_with("--") || text.starts_with('#') {
            match text.find('\n') {
                Some(pos) => {
                    text = text.get(pos + 1..).unwrap_or("");
                    continue;
                }
                None => return "",
            }
        }
        if text.starts_with("/*") {
            if let Some(body) = text.get(2..) {
                if let Some(end_rel) = body.find("*/") {
                    text = body.get(end_rel + 2..).unwrap_or("");
                    continue;
                }
            }
            return "";
        }
        return text;
    }
}

fn strip_ascii_keyword_ci<'a>(text: &'a str, kw: &str) -> Option<&'a str> {
    let trimmed = skip_leading_sql_ws_and_comments(text);
    let prefix = trimmed.get(..kw.len())?;
    if !prefix.eq_ignore_ascii_case(kw) {
        return None;
    }
    let rest = trimmed.get(kw.len()..)?;
    if rest.chars().next().is_some_and(|c| c.is_whitespace()) {
        Some(rest)
    } else {
        None
    }
}

fn contains_explain_format_option(explain_body: &str) -> bool {
    let trimmed = skip_leading_sql_ws_and_comments(explain_body);
    if strip_ascii_keyword_ci(trimmed, "ANALYZE").is_some() {
        return true;
    }
    if let Some(after_fmt) = trimmed
        .get(..6)
        .filter(|p| p.eq_ignore_ascii_case("FORMAT"))
        .and_then(|_| trimmed.get(6..))
    {
        return after_fmt.trim_start().starts_with('=');
    }
    false
}

fn extract_explain_inner_sql(stmt: &str) -> Option<&str> {
    let after_explain = strip_ascii_keyword_ci(stmt, "EXPLAIN")?.trim_start();
    let body = skip_leading_sql_ws_and_comments(after_explain);
    if let Some(after_analyze) = strip_ascii_keyword_ci(body, "ANALYZE") {
        return Some(after_analyze.trim_start());
    }
    if let Some(after_fmt) = body
        .get(..6)
        .filter(|p| p.eq_ignore_ascii_case("FORMAT"))
        .and_then(|_| body.get(6..))
    {
        let rest = after_fmt.trim_start();
        if let Some(after_eq) = rest.strip_prefix('=') {
            let after_eq = after_eq.trim_start();
            let fmt_end = after_eq
                .char_indices()
                .find(|&(_, c)| !(c.is_ascii_alphanumeric() || c == '_'))
                .map(|(idx, _)| idx)
                .unwrap_or(after_eq.len());
            if fmt_end > 0 {
                if let Some(inner) = after_eq.get(fmt_end..).map(str::trim_start) {
                    if !inner.is_empty() {
                        return Some(inner);
                    }
                }
            }
        }
    }
    Some(body)
}

/// 将目标语句构造为 `(主语句 EXPLAIN FORMAT=TRADITIONAL ..., 可选 MariaDB 1064 回退裸 EXPLAIN ...)`。
/// 原理说明：MySQL 9.7 / 26.7+ 起默认 `explain_format` 改为 `TREE`，裸 `EXPLAIN` 仅返回单列树形文本导致结构化指标提取失败，
/// 故统一显式指定 `FORMAT=TRADITIONAL`；同时考虑到部分 MariaDB 版本不支持该语法会报 `1064`，保留裸 `EXPLAIN` 作为按需回退计划。
pub fn rewrite_explain_query(target: &str) -> (String, Option<String>) {
    let trimmed = target.trim();
    if let Some(after_explain) = strip_ascii_keyword_ci(trimmed, "EXPLAIN") {
        let body = skip_leading_sql_ws_and_comments(after_explain);
        if contains_explain_format_option(body) {
            return (trimmed.to_string(), None);
        }
        return (
            format!("EXPLAIN FORMAT=TRADITIONAL {}", body),
            Some(format!("EXPLAIN {}", body)),
        );
    }

    let clean_target = skip_leading_sql_ws_and_comments(trimmed);
    let body = if clean_target.is_empty() {
        trimmed
    } else {
        clean_target
    };
    (
        format!("EXPLAIN FORMAT=TRADITIONAL {}", body),
        Some(format!("EXPLAIN {}", body)),
    )
}

pub fn should_fallback_bare_explain(error_code: Option<u16>, has_fallback: bool) -> bool {
    has_fallback && error_code == Some(1064)
}

pub fn prepare_explain_plan(sql: &str) -> Result<PreparedExplainPlan, String> {
    let stmts = split_statements(sql)?;
    if stmts.is_empty() {
        return Err("请先输入或选中需要体检的 SQL 语句。".to_string());
    }

    let mut use_stmts = Vec::new();
    let mut target_stmt: Option<String> = None;

    for stmt in stmts {
        if extract_use_database_name(&stmt).is_some() {
            if target_stmt.is_none() {
                use_stmts.push(stmt);
            }
            continue;
        }
        let stmt_for_analysis = if strip_ascii_keyword_ci(&stmt, "EXPLAIN")
            .is_some_and(contains_explain_format_option)
        {
            extract_explain_inner_sql(&stmt).unwrap_or(stmt.as_str())
        } else {
            stmt.as_str()
        };
        let analyzed = analyze_statement(stmt_for_analysis)?;
        if matches!(analyzed.kind, StatementKind::ReadQuery | StatementKind::DmlWrite) {
            target_stmt = Some(stmt);
        } else if target_stmt.is_none() {
            return Err("EXPLAIN 仅支持 SELECT / UPDATE / DELETE / INSERT 语句的性能体检。".to_string());
        }
    }

    let target = target_stmt.ok_or_else(|| {
        "EXPLAIN 仅支持 SELECT / UPDATE / DELETE / INSERT 语句的性能体检。".to_string()
    })?;

    let (explain_query, fallback_query) = rewrite_explain_query(&target);

    let prefix_plan: Vec<(String, PolicyEffect, Option<u32>)> = use_stmts
        .into_iter()
        .map(|s| (s, PolicyEffect::None, None))
        .collect();

    let mut plan = prefix_plan.clone();
    plan.push((explain_query, PolicyEffect::None, None));

    let fallback_plan = fallback_query.map(|fb| {
        let mut p = prefix_plan;
        p.push((fb, PolicyEffect::None, None));
        p
    });

    Ok(PreparedExplainPlan {
        target_sql: target,
        plan,
        fallback_plan,
    })
}

#[tauri::command]
pub async fn explain_sql(
    state: State<'_, DbManagerState>,
    sql: String,
) -> Result<ExplainReport, String> {
    let prepared = prepare_explain_plan(&sql)?;
    let (mut res, _, mut err_opt) = run_plan_internal(&state, &prepared.plan, 200).await?;

    // MariaDB 轻量回退：仅当 FORMAT=TRADITIONAL 触发 1064 语法错误时自动回退裸 EXPLAIN <sql>
    if let Some((_, ref exec_err)) = err_opt {
        if should_fallback_bare_explain(exec_err.code, prepared.fallback_plan.is_some()) {
            if let Some(ref fb_plan) = prepared.fallback_plan {
                let (fb_res, _, fb_err) = run_plan_internal(&state, fb_plan, 200).await?;
                res = fb_res;
                err_opt = fb_err;
            }
        }
    }

    if let Some((_, exec_err)) = err_opt {
        return Err(exec_err.raw_error);
    }
    let r = res.ok_or_else(|| "EXPLAIN 未返回结果".to_string())?;
    if r.kind != "rows" || r.columns.is_empty() {
        return Err("MySQL 未返回可解析的 EXPLAIN 结果集。".to_string());
    }
    Ok(translate_explain_rows(
        &prepared.target_sql,
        &r.columns,
        &r.rows,
        r.elapsed_ms,
    ))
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

fn build_csv_preview_from_text(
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
struct EncodedStreamReader<R: Read> {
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
    fn new(inner: R, encoding_name: &str) -> Self {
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

#[derive(Debug, Clone)]
enum SandboxDmlInfo {
    Update { table: String, where_sql: Option<String> },
    Delete { table: String, where_sql: Option<String> },
    Insert { table: String },
}

#[derive(Debug, Clone)]
struct SandboxCapture {
    info: SandboxDmlInfo,
    table: String,
    before_rows: Vec<HashMap<String, String>>,
    columns: Vec<String>,
    primary_keys: Vec<String>,
    sql_preview: String,
}

fn parse_sandbox_dml(sql: &str) -> Option<SandboxDmlInfo> {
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
    execute_single_streaming(conn, sql, 100).await.ok()
}

async fn begin_sandbox_capture(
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
            "SELECT * FROM {} WHERE {} LIMIT 100",
            quote_mysql_table(&table),
            where_clause
        );
        if let Some(result) = sandbox_select_rows(conn, &select_sql).await {
            let (cols, rows) = result_to_maps(&result);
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

fn row_key(row: &HashMap<String, String>, keys: &[String]) -> String {
    keys.iter()
        .map(|k| row.get(k).cloned().unwrap_or_default())
        .collect::<Vec<_>>()
        .join("\u{1f}")
}

fn where_from_key(keys: &[String], row: &HashMap<String, String>) -> Option<String> {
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

async fn finish_sandbox_capture(
    conn: &mut Conn,
    capture: SandboxCapture,
    affected_rows: u64,
) -> Option<SandboxChange> {
    let table = capture.table.clone();
    let mut rows: Vec<SandboxRowDiff> = Vec::new();
    let mut message: Option<String> = None;

    match &capture.info {
        SandboxDmlInfo::Delete { .. } => {
            for row in capture.before_rows.iter().take(100) {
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
            for row in capture.before_rows.iter().take(100) {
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
    Some(SandboxChange {
        table: bare_table_name(&table),
        kind: match capture.info {
            SandboxDmlInfo::Update { .. } => "update".to_string(),
            SandboxDmlInfo::Delete { .. } => "delete".to_string(),
            SandboxDmlInfo::Insert { .. } => "insert".to_string(),
        },
        sql_preview: capture.sql_preview,
        rows,
        message,
    })
}

#[tauri::command]
pub async fn get_sandbox_changes(
    state: State<'_, DbManagerState>,
) -> Result<Vec<SandboxChange>, String> {
    Ok(state.sandbox_changes.read().await.clone())
}

async fn clear_sandbox_changes(state: &DbManagerState) {
    state.sandbox_changes.write().await.clear();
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

fn format_blob_size(len: usize) -> String {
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
            resolve_connection_initial_mode("red", true, "Normal", "ReadOnly"),
            ExecutionMode::ReadOnly
        );
        assert_eq!(
            resolve_connection_initial_mode("red", false, "Normal", "ReadOnly"),
            ExecutionMode::Normal
        );
        assert_eq!(
            resolve_connection_initial_mode("orange", true, "Normal", "ReadOnly"),
            ExecutionMode::Normal
        );
        assert_eq!(
            resolve_initial_mode("neutral", "Sandbox", "ReadOnly"),
            ExecutionMode::Normal
        );

        // 旧版 connections.json 缺少 auto_read_only 字段时向后兼容，默认 true
        let legacy: StoredConnection = serde_json::from_str(
            r#"{"id":"c1","name":"prod","host":"10.0.0.1","user":"ro","env_tag":"red"}"#,
        )
        .unwrap();
        assert!(legacy.auto_read_only);
        assert_eq!(legacy.env_tag, "red");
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
            ..Default::default()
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

    #[test]
    fn test_csv_gbk_utf8_detection_type_inference_and_backtick_escape() {
        // 1. UTF-8 BOM 检测
        let utf8_bom = b"\xEF\xBB\xBF\xE5\xA7\x93\xE5\x90\x8D,\xE5\xB9\xB4\xE9\xBE\x84\n\xE5\xBC\xA0\xE4\xB8\x89,20\n";
        let (enc1, txt1) = detect_and_decode_csv_sample(utf8_bom);
        assert_eq!(enc1, "UTF-8-BOM");
        assert!(txt1.contains("姓名"));

        // 2. GBK 编码识别与无乱码解码
        let (gbk_bytes, _, _) = GBK.encode("名称,金额,日期\n测试商品,99.50,2026-12-04\n");
        let (enc2, txt2) = detect_and_decode_csv_sample(&gbk_bytes);
        assert_eq!(enc2, "GBK");
        let preview = build_csv_preview_from_text(
            "demo.csv".to_string(),
            enc2.to_string(),
            "demo".to_string(),
            &txt2,
            100,
        )
        .unwrap();
        assert_eq!(preview.columns[0].column_name, "名称");
        assert_eq!(preview.columns[0].data_type, "VARCHAR(255)");
        assert_eq!(preview.columns[1].data_type, "DECIMAL(18,4)");
        assert_eq!(preview.columns[2].data_type, "DATETIME");

        // 3. 反引号转义防注入
        assert_eq!(escape_mysql_ident("my`table"), "`my``table`");

        // 4. 安全模式对建表/导入的联动拦截
        let ro = SessionSafetyState {
            mode: ExecutionMode::ReadOnly,
            ..Default::default()
        };
        assert!(check_ddl_operation_allowed(&ro, "CSV 建表导入").is_err());

        let sb_dirty = SessionSafetyState {
            mode: ExecutionMode::Sandbox,
            has_uncommitted: true,
            uncommitted_count: 1,
            ..Default::default()
        };
        assert!(check_ddl_operation_allowed(&sb_dirty, "DDL 建表").is_err());
    }

    #[test]
    fn test_explain_translation_and_gbk_stream_reader() {
        let cols = vec![
            QueryColumn { name: "id".to_string(), type_name: "BIGINT".to_string() },
            QueryColumn { name: "select_type".to_string(), type_name: "VARCHAR".to_string() },
            QueryColumn { name: "table".to_string(), type_name: "VARCHAR".to_string() },
            QueryColumn { name: "type".to_string(), type_name: "VARCHAR".to_string() },
            QueryColumn { name: "key".to_string(), type_name: "VARCHAR".to_string() },
            QueryColumn { name: "rows".to_string(), type_name: "BIGINT".to_string() },
            QueryColumn { name: "Extra".to_string(), type_name: "VARCHAR".to_string() },
        ];
        let rows = vec![vec![
            CellValue { kind: "text".to_string(), value: "1".to_string() },
            CellValue { kind: "text".to_string(), value: "SIMPLE".to_string() },
            CellValue { kind: "text".to_string(), value: "students".to_string() },
            CellValue { kind: "text".to_string(), value: "ALL".to_string() },
            CellValue { kind: "null".to_string(), value: "NULL".to_string() },
            CellValue { kind: "text".to_string(), value: "5000".to_string() },
            CellValue { kind: "text".to_string(), value: "Using filesort".to_string() },
        ]];
        let report = translate_explain_rows("SELECT * FROM students ORDER BY age", &cols, &rows, 4);
        assert_eq!(report.steps[0].severity, "bad");
        assert_eq!(report.steps[0].key, "无");
        assert_eq!(report.steps[0].extra, "Using filesort");
        assert!(report.steps[0].explanation.contains("全表扫描"));
        assert!(report.steps[0].explanation.contains("Using filesort"));

        // 测试空字符串/NULL/大小写别名/无表查询的 EXPLAIN 兜底字段映射
        let mixed_cols = vec![
            QueryColumn { name: "ID".to_string(), type_name: "BIGINT".to_string() },
            QueryColumn { name: "SelectType".to_string(), type_name: "VARCHAR".to_string() },
            QueryColumn { name: "Table_Name".to_string(), type_name: "VARCHAR".to_string() },
            QueryColumn { name: "access_type".to_string(), type_name: "VARCHAR".to_string() },
            QueryColumn { name: "KEY".to_string(), type_name: "VARCHAR".to_string() },
            QueryColumn { name: "EST_ROWS".to_string(), type_name: "BIGINT".to_string() },
            QueryColumn { name: " extra ".to_string(), type_name: "VARCHAR".to_string() },
        ];
        let empty_rows = vec![vec![
            CellValue { kind: "null".to_string(), value: "NULL".to_string() },
            CellValue { kind: "text".to_string(), value: "".to_string() },
            CellValue { kind: "null".to_string(), value: "NULL".to_string() },
            CellValue { kind: "text".to_string(), value: "   ".to_string() },
            CellValue { kind: "text".to_string(), value: "-".to_string() },
            CellValue { kind: "null".to_string(), value: "NULL".to_string() },
            CellValue { kind: "text".to_string(), value: "No tables used".to_string() },
        ]];
        let fallback_report = translate_explain_rows("SELECT 1", &mixed_cols, &empty_rows, 1);
        assert_eq!(fallback_report.steps[0].table, "无");
        assert_eq!(fallback_report.steps[0].access_type, "未知");
        assert_eq!(fallback_report.steps[0].key, "无");
        assert_eq!(fallback_report.steps[0].rows, "0");
        assert!(!fallback_report.steps[0].explanation.contains("``"));

        // 测试 MySQL 9.7+/26.7+ 单列 EXPLAIN TREE 文本与全部未知 type 严禁误报「索引利用情况良好」
        let tree_cols = vec![QueryColumn {
            name: "EXPLAIN".to_string(),
            type_name: "TEXT".to_string(),
        }];
        let tree_rows = vec![vec![CellValue {
            kind: "text".to_string(),
            value: "-> Table scan on students  (cost=1.25 rows=10)".to_string(),
        }]];
        let tree_report = translate_explain_rows("SELECT * FROM students", &tree_cols, &tree_rows, 3);
        assert!(tree_report.is_raw_tree);
        assert!(tree_report.steps.is_empty());
        assert!(!tree_report.summary.contains("索引利用情况良好"));
        assert!(tree_report
            .raw_plan_text
            .as_deref()
            .unwrap()
            .contains("Table scan on students"));

        let unparsed_rows = vec![vec![
            CellValue { kind: "text".to_string(), value: "1".to_string() },
            CellValue { kind: "text".to_string(), value: "SIMPLE".to_string() },
            CellValue { kind: "null".to_string(), value: "NULL".to_string() },
            CellValue { kind: "null".to_string(), value: "NULL".to_string() },
            CellValue { kind: "null".to_string(), value: "NULL".to_string() },
            CellValue { kind: "null".to_string(), value: "NULL".to_string() },
            CellValue { kind: "text".to_string(), value: "".to_string() },
        ]];
        let unparsed_report = translate_explain_rows("SELECT * FROM students", &mixed_cols, &unparsed_rows, 2);
        assert!(unparsed_report.is_raw_tree);
        assert!(unparsed_report.steps.is_empty());
        assert!(!unparsed_report.summary.contains("索引利用情况良好"));

        // 测试 EXPLAIN FORMAT=TRADITIONAL 构造、EXPLAIN 前缀规范化、FORMAT=/ANALYZE 保留与 1064 回退判断
        let p1 = prepare_explain_plan("USE shop_db; SELECT * FROM orders WHERE id = 1;").unwrap();
        assert_eq!(p1.target_sql, "SELECT * FROM orders WHERE id = 1");
        assert_eq!(p1.plan.len(), 2);
        assert_eq!(p1.plan[0].0, "USE shop_db");
        assert_eq!(p1.plan[1].0, "EXPLAIN FORMAT=TRADITIONAL SELECT * FROM orders WHERE id = 1");
        assert_eq!(
            p1.fallback_plan.as_ref().unwrap()[1].0,
            "EXPLAIN SELECT * FROM orders WHERE id = 1"
        );

        let p2 = prepare_explain_plan("EXPLAIN SELECT * FROM users;").unwrap();
        assert_eq!(p2.plan[0].0, "EXPLAIN FORMAT=TRADITIONAL SELECT * FROM users");
        assert_eq!(p2.fallback_plan.as_ref().unwrap()[0].0, "EXPLAIN SELECT * FROM users");

        let p3 = prepare_explain_plan("EXPLAIN FORMAT=JSON SELECT * FROM users;").unwrap();
        assert_eq!(p3.plan[0].0, "EXPLAIN FORMAT=JSON SELECT * FROM users");
        assert!(p3.fallback_plan.is_none());

        let p4 = prepare_explain_plan("EXPLAIN ANALYZE SELECT * FROM users;").unwrap();
        assert_eq!(p4.plan[0].0, "EXPLAIN ANALYZE SELECT * FROM users");
        assert!(p4.fallback_plan.is_none());

        assert!(should_fallback_bare_explain(Some(1064), true));
        assert!(!should_fallback_bare_explain(Some(1146), true));
        assert!(!should_fallback_bare_explain(Some(1064), false));
        assert!(prepare_explain_plan("USE shop_db;").is_err());

        // 测试 GBK 流式解码器能正确处理跨行与特殊引号/反斜杠
        let (gbk_bytes, _, _) = GBK.encode("col1,col2\n\"a\\b'c\n换行\",123\n");
        let mut reader = EncodedStreamReader::new(gbk_bytes.as_ref(), "GBK");
        let mut out = String::new();
        reader.read_to_string(&mut out).unwrap();
        assert!(out.contains("a\\b'c\n换行"));

        assert_eq!(extract_use_database_name("USE cuesql_demo;").as_deref(), Some("cuesql_demo"));
        assert_eq!(extract_use_database_name("-- comment\nuse `my``db`").as_deref(), Some("my`db"));
        assert_eq!(extract_use_database_name("SELECT 1"), None);
    }

    #[test]
    fn test_explain_utf8_safety_and_value_decoding() {
        // 1. 覆盖中文注释前置、WHERE age >= 20、LIKE '张%'、JOIN 与 WITH RECURSIVE（防 UTF-8 字节切片 panic）
        let p_like = prepare_explain_plan(
            "-- 中文注释：筛选年龄与张姓\nSELECT * FROM users WHERE age >= 20 AND name LIKE '张%';",
        )
        .unwrap();
        assert_eq!(
            p_like.plan[0].0,
            "EXPLAIN FORMAT=TRADITIONAL SELECT * FROM users WHERE age >= 20 AND name LIKE '张%'"
        );

        let p_join = prepare_explain_plan(
            "/* 多行中文注释 */\nEXPLAIN SELECT u.id, o.total FROM users u JOIN orders o ON u.id = o.user_id WHERE u.name LIKE '张%';",
        )
        .unwrap();
        assert_eq!(
            p_join.plan[0].0,
            "EXPLAIN FORMAT=TRADITIONAL SELECT u.id, o.total FROM users u JOIN orders o ON u.id = o.user_id WHERE u.name LIKE '张%'"
        );

        let p_cte = prepare_explain_plan(
            "-- 递归 CTE 性能体检\nWITH RECURSIVE cte AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM cte WHERE n < 5) SELECT * FROM cte;",
        )
        .unwrap();
        assert_eq!(
            p_cte.plan[0].0,
            "EXPLAIN FORMAT=TRADITIONAL WITH RECURSIVE cte AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM cte WHERE n < 5) SELECT * FROM cte"
        );

        let p_cmt_explain = prepare_explain_plan(
            "EXPLAIN /* 中文内联注释 */ SELECT * FROM users WHERE age >= 20;",
        )
        .unwrap();
        assert_eq!(
            p_cmt_explain.plan[0].0,
            "EXPLAIN FORMAT=TRADITIONAL SELECT * FROM users WHERE age >= 20"
        );

        // 2. 覆盖 NULL / Vec<u8> (Extra) / 整型 / f64 (filtered) / DECIMAL 解码并验证非空 Extra 解析
        let cols = vec![
            QueryColumn { name: "id".to_string(), type_name: "BIGINT".to_string() },
            QueryColumn { name: "select_type".to_string(), type_name: "VARCHAR".to_string() },
            QueryColumn { name: "table".to_string(), type_name: "VARCHAR".to_string() },
            QueryColumn { name: "type".to_string(), type_name: "VARCHAR".to_string() },
            QueryColumn { name: "key".to_string(), type_name: "VARCHAR".to_string() },
            QueryColumn { name: "rows".to_string(), type_name: "BIGINT".to_string() },
            QueryColumn { name: "filtered".to_string(), type_name: "DOUBLE".to_string() },
            QueryColumn { name: "Extra".to_string(), type_name: "VARCHAR".to_string() },
        ];
        let row = vec![
            convert_mysql_value_typed(Value::Int(1), ColumnType::MYSQL_TYPE_LONGLONG, 63),
            convert_mysql_value_typed(Value::Bytes(b"SIMPLE".to_vec()), ColumnType::MYSQL_TYPE_VAR_STRING, 45),
            convert_mysql_value_typed(Value::Bytes(b"users".to_vec()), ColumnType::MYSQL_TYPE_VAR_STRING, 45),
            convert_mysql_value_typed(Value::Bytes(b"range".to_vec()), ColumnType::MYSQL_TYPE_VAR_STRING, 45),
            convert_mysql_value_typed(Value::Bytes(b"idx_age".to_vec()), ColumnType::MYSQL_TYPE_VAR_STRING, 45),
            convert_mysql_value_typed(Value::UInt(128), ColumnType::MYSQL_TYPE_LONGLONG, 63),
            convert_mysql_value_typed(Value::Double(33.33), ColumnType::MYSQL_TYPE_DOUBLE, 63),
            convert_mysql_value_typed(Value::Bytes(b"Using index condition; Using where".to_vec()), ColumnType::MYSQL_TYPE_VAR_STRING, 45),
        ];
        let decimal_filtered = convert_mysql_value_typed(
            Value::Bytes(b"100.00".to_vec()),
            ColumnType::MYSQL_TYPE_NEWDECIMAL,
            63,
        );
        assert_eq!(decimal_filtered.value, "100.00");
        assert_eq!(row[6].value, "33.33");
        assert_eq!(
            convert_mysql_value_typed(Value::NULL, ColumnType::MYSQL_TYPE_VAR_STRING, 45).kind,
            "null"
        );

        let report = translate_explain_rows(
            "SELECT * FROM users WHERE age >= 20 AND name LIKE '张%'",
            &cols,
            &[row],
            5,
        );
        assert!(!report.is_raw_tree);
        assert_eq!(report.steps.len(), 1);
        assert_eq!(report.steps[0].table, "users");
        assert_eq!(report.steps[0].access_type, "range");
        assert_eq!(report.steps[0].key, "idx_age");
        assert_eq!(report.steps[0].rows, "128");
        assert_eq!(report.steps[0].extra, "Using index condition; Using where");
    }

    #[test]
    fn test_parse_sandbox_dml_and_primary_key_where() {
        let update = parse_sandbox_dml("UPDATE students SET name = '李四' WHERE id = 1").unwrap();
        match update {
            SandboxDmlInfo::Update { table, where_sql } => {
                assert_eq!(table, "students");
                assert!(where_sql.unwrap().contains("id = 1"));
            }
            _ => panic!("应识别为 UPDATE"),
        }
        let delete = parse_sandbox_dml("DELETE FROM `orders` WHERE user_id = 9").unwrap();
        match delete {
            SandboxDmlInfo::Delete { table, .. } => assert_eq!(table, "`orders`"),
            _ => panic!("应识别为 DELETE"),
        }
        let insert = parse_sandbox_dml("INSERT INTO students (name) VALUES ('QA')").unwrap();
        assert!(matches!(insert, SandboxDmlInfo::Insert { .. }));

        let row = HashMap::from([
            ("id".to_string(), "7".to_string()),
            ("name".to_string(), "张三".to_string()),
        ]);
        let where_clause = where_from_key(&["id".to_string()], &row).unwrap();
        assert_eq!(where_clause, "`id` = '7'");
        assert_eq!(row_key(&row, &["id".to_string()]), "7");
    }
}
