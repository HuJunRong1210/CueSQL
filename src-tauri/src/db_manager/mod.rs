use crate::analyzer::DangerousOp;
use crate::crypto::LocalCrypto;
use crate::error_doctor::ErrorDiagnosis;
use crate::paths::AppPaths;
use mysql_async::{Conn, Opts};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use tokio::sync::{watch, Mutex, RwLock};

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
    #[serde(default, alias = "allowLocalInfile")]
    pub allow_local_infile: bool,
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
            allow_local_infile: false,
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
    pub allow_local_infile: bool,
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
    #[serde(default)]
    pub allow_local_infile: bool,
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
            allow_local_infile: false,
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
    pub allow_local_infile: bool,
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

pub const SANDBOX_DIFF_MAX_ROWS: usize = 500;

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SandboxChange {
    pub table: String,
    pub kind: String,
    pub sql_preview: String,
    pub rows: Vec<SandboxRowDiff>,
    pub message: Option<String>,
    #[serde(default)]
    pub total_affected: u64,
    #[serde(default)]
    pub truncated: bool,
}

#[derive(Default)]
pub struct InFlightFetchCoordinator {
    inner: Mutex<HashMap<String, watch::Sender<bool>>>,
}

pub enum FetchSlot {
    Leader(InFlightLeaderGuard),
    Follower(watch::Receiver<bool>),
}

pub struct InFlightLeaderGuard {
    key: String,
    tx: watch::Sender<bool>,
    coordinator: Arc<InFlightFetchCoordinator>,
}

impl Drop for InFlightLeaderGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.coordinator.inner.try_lock() {
            guard.remove(&self.key);
            let _ = self.tx.send(true);
            return;
        }
        let coordinator = self.coordinator.clone();
        let key = self.key.clone();
        let tx = self.tx.clone();
        tokio::spawn(async move {
            let mut guard = coordinator.inner.lock().await;
            guard.remove(&key);
            let _ = tx.send(true);
        });
    }
}

impl InFlightFetchCoordinator {
    pub async fn acquire(self: &Arc<Self>, key: &str) -> FetchSlot {
        let mut guard = self.inner.lock().await;
        if let Some(existing) = guard.get(key) {
            return FetchSlot::Follower(existing.subscribe());
        }
        let (tx, _rx) = watch::channel(false);
        guard.insert(key.to_string(), tx.clone());
        FetchSlot::Leader(InFlightLeaderGuard {
            key: key.to_string(),
            tx,
            coordinator: self.clone(),
        })
    }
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

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StopQueryOutcome {
    pub status: String, // "killed" | "forced" | "reset" | "timeout" | "noop"
    pub message: String,
    pub killed_ids: Vec<u64>,
    pub force_reset: bool,
}

/// 全局数据库管理状态：
/// - query_conn 仅在执行 SQL / 切模式发 SET autocommit / 提交回滚时持有
/// - active_conn_id、exec_generation、cancel_tx 与 runtime_meta 独立于 query_conn，彻底杜绝强停死锁
pub struct DbManagerState {
    pub paths: AppPaths,
    pub crypto: LocalCrypto,
    pub query_conn: Arc<Mutex<Option<Conn>>>,
    pub runtime_meta: Arc<RwLock<Option<ActiveSessionMeta>>>,
    pub safety_state: Arc<RwLock<SessionSafetyState>>,
    pub is_executing: Arc<AtomicBool>,
    pub schema_cache: Arc<RwLock<SchemaMetadata>>,
    pub in_flight_table_fetches: Arc<InFlightFetchCoordinator>,
    pub active_conn_id: Arc<AtomicU64>,
    pub active_browse_conn_id: Arc<AtomicU64>,
    pub exec_generation: Arc<AtomicU64>,
    pub cancel_tx: Arc<std::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>>,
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

pub mod connection;
pub mod explain;
pub mod metadata;
pub mod query;
pub mod safety;

pub use metadata::*;
pub use query::*;
pub use safety::*;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::analyzer::analyze_statement;
    use crate::db_manager::explain::*;
    use encoding_rs::GBK;
    use mysql_async::consts::ColumnType;
    use mysql_async::Value;
    use std::collections::HashMap;
    use std::fs;
    use std::io::Read;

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

    #[test]
    fn test_sandbox_diff_cap_500_rows() {
        let mut rows = Vec::new();
        for i in 0..620 {
            rows.push(SandboxRowDiff {
                kind: "update".to_string(),
                key: i.to_string(),
                cells: Vec::new(),
            });
        }
        let (capped, total_affected, truncated) = cap_sandbox_rows(rows, 620);
        assert_eq!(capped.len(), SANDBOX_DIFF_MAX_ROWS);
        assert_eq!(total_affected, 620);
        assert!(truncated);

        let small = vec![SandboxRowDiff {
            kind: "delete".to_string(),
            key: "1".to_string(),
            cells: Vec::new(),
        }];
        let (capped2, total2, trunc2) = cap_sandbox_rows(small, 1);
        assert_eq!(capped2.len(), 1);
        assert_eq!(total2, 1);
        assert!(!trunc2);
    }

    #[tokio::test]
    async fn test_inflight_fetch_coordinator_dedup() {
        let coord = Arc::new(InFlightFetchCoordinator::default());
        let first = coord.acquire("shop_db").await;
        assert!(matches!(first, FetchSlot::Leader(_)));
        let second = coord.acquire("shop_db").await;
        let mut rx = match second {
            FetchSlot::Follower(r) => r,
            FetchSlot::Leader(_) => panic!("并发同库请求应复用 Leader"),
        };
        let other_db = coord.acquire("other_db").await;
        assert!(matches!(other_db, FetchSlot::Leader(_)));

        let waiter = tokio::spawn(async move {
            let _ = rx.changed().await;
        });
        drop(first);
        waiter.await.unwrap();

        let next = coord.acquire("shop_db").await;
        assert!(matches!(next, FetchSlot::Leader(_)));
    }
}
