use crate::crypto::LocalCrypto;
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredConnection {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub encrypted_password: String,
    pub database: Option<String>,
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
#[serde(rename_all = "camelCase")]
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
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub filename: String,
    pub created_at: String,
    pub preview: String,
}

/// 全局数据库管理状态：严禁将 connection_id / opts 与 query_conn 合用同一把锁，防止强停死锁
pub struct DbManagerState {
    pub paths: AppPaths,
    pub crypto: LocalCrypto,
    pub query_conn: Arc<Mutex<Option<Conn>>>,
    pub runtime_meta: Arc<RwLock<Option<ActiveSessionMeta>>>,
    pub is_executing: Arc<AtomicBool>,
    pub schema_cache: Arc<RwLock<SchemaMetadata>>,
}

struct ExecFlagGuard(Arc<AtomicBool>);

impl Drop for ExecFlagGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

impl DbManagerState {
    pub fn new(paths: AppPaths, crypto: LocalCrypto) -> Self {
        Self {
            paths,
            crypto,
            query_conn: Arc::new(Mutex::new(None)),
            runtime_meta: Arc::new(RwLock::new(None)),
            is_executing: Arc::new(AtomicBool::new(false)),
            schema_cache: Arc::new(RwLock::new(SchemaMetadata::default())),
        }
    }

    pub async fn disconnect_gracefully(&self) {
        let mut guard = self.query_conn.lock().await;
        if let Some(conn) = guard.take() {
            let _ = conn.disconnect().await;
        }
        *self.runtime_meta.write().await = None;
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

    // 断开旧连接并建立新主连接
    state.disconnect_gracefully().await;

    let mut conn = Conn::new(opts.clone())
        .await
        .map_err(|e| format!("连接 MySQL 失败：{}", e))?;

    let conn_info: Option<(u64, String)> = conn
        .query_first("SELECT CONNECTION_ID(), VERSION()")
        .await
        .map_err(|e| format!("获取连接会话信息失败：{}", e))?;
    let (connection_id, server_version) = conn_info.unwrap_or((0, "未知".to_string()));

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
    };

    *state.query_conn.lock().await = Some(conn);
    *state.runtime_meta.write().await = Some(ActiveSessionMeta {
        info: info.clone(),
        opts: opts.clone(),
    });

    // 异步拉取 information_schema 元数据，绝不阻塞主界面
    spawn_metadata_fetch(app, opts, state.schema_cache.clone());

    Ok(info)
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
pub async fn disconnect_db(state: State<'_, DbManagerState>) -> Result<(), String> {
    state.disconnect_gracefully().await;
    Ok(())
}

#[tauri::command]
pub async fn safe_exit(app: AppHandle, state: State<'_, DbManagerState>) -> Result<(), String> {
    state.disconnect_gracefully().await;
    app.exit(0);
    Ok(())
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

#[tauri::command]
pub async fn execute_sql(
    state: State<'_, DbManagerState>,
    settings_state: State<'_, SettingsState>,
    sql: String,
) -> Result<QueryExecutionResult, String> {
    let max_rows = settings_state.get_snapshot().await.editor.max_rows.clamp(100, 2000);
    run_sql_internal(&state, &sql, max_rows).await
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
    run_sql_internal(&state, &sql, 100).await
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
    let res = run_sql_internal(&state, &sql, 10).await?;
    if let Some(first_row) = res.rows.first() {
        if let Some(ddl_cell) = first_row.get(1) {
            return Ok(ddl_cell.value.clone());
        }
    }
    Err("未能获取建表语句".to_string())
}

async fn run_sql_internal(
    state: &DbManagerState,
    sql: &str,
    max_rows: usize,
) -> Result<QueryExecutionResult, String> {
    if state
        .is_executing
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("当前已有 SQL 正在执行，请等待完成或点击“停止”。".to_string());
    }
    let _exec_guard = ExecFlagGuard(state.is_executing.clone());

    let mut conn_guard = state.query_conn.lock().await;
    if conn_guard.is_none() {
        return Err("尚未连接 MySQL 数据库".to_string());
    }

    // 断连保护：若空闲超时断开，尝试静默重连并更新 connection_id
    if let Some(conn) = conn_guard.as_mut() {
        if conn.ping().await.is_err() {
            if let Some(meta) = state.runtime_meta.read().await.clone() {
                let mut new_conn = Conn::new(meta.opts)
                    .await
                    .map_err(|e| format!("数据库连接已断开且重连失败：{}", e))?;
                let new_id: u64 = new_conn
                    .query_first("SELECT CONNECTION_ID()")
                    .await
                    .ok()
                    .flatten()
                    .unwrap_or(0);
                if let Some(wmeta) = state.runtime_meta.write().await.as_mut() {
                    wmeta.info.connection_id = new_id;
                }
                *conn_guard = Some(new_conn);
            }
        }
    }

    let conn = conn_guard.as_mut().unwrap();
    let started = Instant::now();

    // 核心硬要求：使用 mysql_async::Conn::query_iter 流式迭代，只读取前 max_rows + 1 行即停止消费
    let mut result = conn
        .query_iter(sql)
        .await
        .map_err(|e| format!("{}", e))?;

    let cols_meta: Vec<Column> = result.columns_ref().to_vec();
    if cols_meta.is_empty() {
        let affected_rows = result.affected_rows();
        result
            .drop_result()
            .await
            .map_err(|e| format!("清理查询状态失败：{}", e))?;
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

    while let Some(row) = result.next().await.map_err(|e| format!("{}", e))? {
        if rows.len() >= max_rows {
            truncated = true;
            break;
        }
        rows.push(decode_row(row, &cols_meta));
    }

    // 停止消费并安全释放剩余流状态，不把后续行拉入内存集合
    result
        .drop_result()
        .await
        .map_err(|e| format!("结束流式查询状态失败：{}", e))?;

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

/// 将 MySQL Value 精确转换为前端安全类型：
/// - NULL 与 "" 严格区分
/// - BIGINT / DECIMAL 一律序列化为字符串，杜绝 JS Number 精度丢失
/// - BLOB / 二进制列返回体积占位符 `<BLOB 12.4 KB>`，不尝试 UTF-8 解码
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
                // TextProtocol 下 BIGINT / DECIMAL 也以 ASCII 字节返回，直接转 String 保持完整精度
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

        // 超出 JS Number.MAX_SAFE_INTEGER (9007199254740991) 的 BIGINT 保持字符串精度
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

        // 二进制 BLOB（charset = 63）返回体积占位符
        let blob_val = convert_mysql_value_typed(
            Value::Bytes(vec![0xff, 0x00, 0xfe, 0x10]),
            ColumnType::MYSQL_TYPE_BLOB,
            63,
        );
        assert_eq!(blob_val.kind, "blob");
        assert_eq!(blob_val.value, "<BLOB 4 B>");

        // TEXT 列虽使用 MYSQL_TYPE_BLOB 协议类型但字符集非 63，应按文本解码
        let text_val = convert_mysql_value_typed(
            Value::Bytes("中文文本".as_bytes().to_vec()),
            ColumnType::MYSQL_TYPE_BLOB,
            255,
        );
        assert_eq!(text_val.kind, "text");
        assert_eq!(text_val.value, "中文文本");
    }
}
