use crate::error_doctor::translate_connection_error;
use mysql_async::prelude::Queryable;
use mysql_async::{Conn, Opts, Value};
use std::collections::HashMap;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};
use tokio::sync::RwLock;

use super::*;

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

pub(crate) fn spawn_metadata_fetch(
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
    let force = force_refresh.unwrap_or(false);
    let _leader_guard = loop {
        if !force {
            if let Some(cached) = state.schema_cache.read().await.table_infos.get(&database) {
                return Ok(cached.clone());
            }
        }
        match state.in_flight_table_fetches.acquire(&database).await {
            FetchSlot::Leader(guard) => break guard,
            FetchSlot::Follower(mut rx) => {
                let _ = rx.changed().await;
                if force {
                    if let Some(cached) = state.schema_cache.read().await.table_infos.get(&database) {
                        return Ok(cached.clone());
                    }
                }
            }
        }
    };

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

#[tauri::command]
pub async fn create_database(
    app: AppHandle,
    state: State<'_, DbManagerState>,
    database: String,
    charset: String,
    collation: String,
) -> Result<String, String> {
    let db = database.trim();
    if db.is_empty() || db.chars().count() > 64 || db.chars().any(|c| c.is_control()) {
        return Err("数据库名称不合法：不能为空、不能包含控制字符且长度不超过 64 个字符。".to_string());
    }
    let cs = charset.trim();
    let col = collation.trim();
    if cs.is_empty() || !cs.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return Err("字符集参数不合法".to_string());
    }
    if col.is_empty() || !col.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return Err("排序规则参数不合法".to_string());
    }
    {
        let safety = state.safety_state.read().await;
        check_ddl_operation_allowed(&safety, "创建数据库")?;
    }

    let sql = format!(
        "CREATE DATABASE {} CHARACTER SET {} COLLATE {}",
        escape_mysql_ident(db),
        cs,
        col
    );
    let plan = vec![(sql, PolicyEffect::None, None)];
    let (_, _, err_opt) = run_plan_internal(&state, &plan, 10).await?;
    if let Some((_, exec_err)) = err_opt {
        return Err(exec_err.raw_error);
    }
    if let Some((opts, active_db)) = state
        .runtime_meta
        .read()
        .await
        .as_ref()
        .map(|m| (m.opts.clone(), m.info.database.clone()))
    {
        spawn_metadata_fetch(app, opts, active_db, state.schema_cache.clone());
    }
    Ok(db.to_string())
}

pub const SYSTEM_DATABASES: &[&str] = &[
    "mysql",
    "information_schema",
    "performance_schema",
    "sys",
];

pub fn is_system_database(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    SYSTEM_DATABASES.iter().any(|sys| *sys == lower)
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseTableOverview {
    pub name: String,
    pub table_type: String,
    pub engine: String,
    pub estimated_rows: String,
    pub data_bytes: String,
    pub index_bytes: String,
    pub total_bytes: String,
    pub collation: String,
    pub comment: String,
    pub create_time: String,
    pub update_time: String,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseOverview {
    pub database: String,
    pub is_system: bool,
    pub charset: String,
    pub collation: String,
    pub table_count: u64,
    pub view_count: u64,
    pub routine_count: u64,
    pub trigger_count: u64,
    pub event_count: u64,
    pub total_estimated_rows: String,
    pub total_data_bytes: String,
    pub total_index_bytes: String,
    pub total_bytes: String,
    pub tables: Vec<DatabaseTableOverview>,
    pub create_sql: String,
    pub grants: Vec<String>,
    pub grants_note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseDangerOpItemError {
    pub name: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseDangerOpResult {
    pub database: String,
    pub mode: String,
    pub succeeded: Vec<String>,
    pub failed: Vec<DatabaseDangerOpItemError>,
}

#[tauri::command]
pub async fn get_database_overview(
    state: State<'_, DbManagerState>,
    database: String,
) -> Result<DatabaseOverview, String> {
    let db = database.trim().to_string();
    if db.is_empty() {
        return Err("数据库名称不能为空".to_string());
    }
    let meta = state
        .runtime_meta
        .read()
        .await
        .clone()
        .ok_or_else(|| "当前未连接数据库".to_string())?;

    let opts = meta.opts.clone();
    let db_clone = db.clone();
    tokio::time::timeout(std::time::Duration::from_secs(10), async move {
        let mut conn = Conn::new(opts).await.map_err(|e| {
            translate_connection_error(
                &e,
                &meta.info.host,
                meta.info.port,
                &meta.info.user,
                Some(&db_clone),
            )
        })?;

        let schema_row: Option<(String, String)> = conn
            .exec_first(
                "SELECT DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ? LIMIT 1",
                (&db_clone,),
            )
            .await
            .map_err(|e| format!("读取数据库字符集信息失败：{}", e))?;
        let (charset, collation) = schema_row.unwrap_or_else(|| ("未知".to_string(), "未知".to_string()));

        let mut tbl_res = conn
            .exec_iter(
                "SELECT TABLE_NAME, TABLE_TYPE, COALESCE(ENGINE, ''), COALESCE(TABLE_ROWS, 0), \
                        COALESCE(DATA_LENGTH, 0), COALESCE(INDEX_LENGTH, 0), COALESCE(TABLE_COLLATION, ''), \
                        COALESCE(TABLE_COMMENT, ''), COALESCE(DATE_FORMAT(CREATE_TIME, '%Y-%m-%d %H:%i:%s'), ''), \
                        COALESCE(DATE_FORMAT(UPDATE_TIME, '%Y-%m-%d %H:%i:%s'), '') \
                 FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME",
                (&db_clone,),
            )
            .await
            .map_err(|e| format!("读取表清单失败：{}", e))?;

        let mut tables = Vec::new();
        let mut table_count: u64 = 0;
        let mut view_count: u64 = 0;
        let mut total_rows: u128 = 0;
        let mut total_data: u128 = 0;
        let mut total_idx: u128 = 0;

        while let Some(mut row) = tbl_res.next().await.map_err(|e| format!("解析表清单失败：{}", e))? {
            let name = row.take::<Value, usize>(0).map(|v| value_to_string(&v)).unwrap_or_default();
            let table_type = row.take::<Value, usize>(1).map(|v| value_to_string(&v)).unwrap_or_else(|| "BASE TABLE".to_string());
            let engine = row.take::<Value, usize>(2).map(|v| value_to_string(&v)).unwrap_or_default();
            let est_rows = row.take::<Value, usize>(3).and_then(|v| value_to_u64(&v)).unwrap_or(0);
            let data_len = row.take::<Value, usize>(4).and_then(|v| value_to_u64(&v)).unwrap_or(0);
            let idx_len = row.take::<Value, usize>(5).and_then(|v| value_to_u64(&v)).unwrap_or(0);
            let t_coll = row.take::<Value, usize>(6).map(|v| value_to_string(&v)).unwrap_or_default();
            let comment = row.take::<Value, usize>(7).map(|v| value_to_string(&v)).unwrap_or_default();
            let create_time = row.take::<Value, usize>(8).map(|v| value_to_string(&v)).unwrap_or_default();
            let update_time = row.take::<Value, usize>(9).map(|v| value_to_string(&v)).unwrap_or_default();

            if table_type.to_ascii_uppercase().contains("VIEW") {
                view_count += 1;
            } else {
                table_count += 1;
            }
            total_rows += u128::from(est_rows);
            total_data += u128::from(data_len);
            total_idx += u128::from(idx_len);

            if !name.is_empty() {
                tables.push(DatabaseTableOverview {
                    name,
                    table_type,
                    engine,
                    estimated_rows: est_rows.to_string(),
                    data_bytes: data_len.to_string(),
                    index_bytes: idx_len.to_string(),
                    total_bytes: u128::from(data_len).saturating_add(u128::from(idx_len)).to_string(),
                    collation: t_coll,
                    comment,
                    create_time,
                    update_time,
                });
            }
        }
        let _ = tbl_res.drop_result().await;

        let routine_count: u64 = conn
            .exec_first("SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ?", (&db_clone,))
            .await
            .ok()
            .flatten()
            .unwrap_or(0);
        let trigger_count: u64 = conn
            .exec_first("SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ?", (&db_clone,))
            .await
            .ok()
            .flatten()
            .unwrap_or(0);
        let event_count: u64 = conn
            .exec_first("SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ?", (&db_clone,))
            .await
            .ok()
            .flatten()
            .unwrap_or(0);

        let create_sql = match conn
            .query_first::<mysql_async::Row, _>(format!("SHOW CREATE DATABASE {}", escape_mysql_ident(&db_clone)))
            .await
        {
            Ok(Some(mut r)) => r.take::<Value, usize>(1).map(|v| value_to_string(&v)).unwrap_or_default(),
            _ => String::new(),
        };

        let (grants, grants_note) = match conn.query::<String, _>("SHOW GRANTS").await {
            Ok(list) => (list, None),
            Err(e) => (Vec::new(), Some(format!("当前账号无权限查看授权详情或查询失败：{}", e))),
        };

        let _ = conn.disconnect().await;

        Ok(DatabaseOverview {
            database: db_clone.clone(),
            is_system: is_system_database(&db_clone),
            charset,
            collation,
            table_count,
            view_count,
            routine_count,
            trigger_count,
            event_count,
            total_estimated_rows: total_rows.to_string(),
            total_data_bytes: total_data.to_string(),
            total_index_bytes: total_idx.to_string(),
            total_bytes: (total_data + total_idx).to_string(),
            tables,
            create_sql,
            grants,
            grants_note,
        })
    })
    .await
    .map_err(|_| "读取数据库概览超时（10s）".to_string())?
}

#[tauri::command]
pub async fn alter_database_charset(
    app: AppHandle,
    state: State<'_, DbManagerState>,
    database: String,
    charset: String,
    collation: String,
) -> Result<String, String> {
    let db = database.trim();
    if db.is_empty() || db.chars().count() > 64 || db.chars().any(|c| c.is_control()) {
        return Err("数据库名称不合法".to_string());
    }
    if is_system_database(db) {
        return Err(format!("系统库 `{}` 禁止通过界面修改默认字符集。", db));
    }
    let cs = charset.trim();
    let col = collation.trim();
    if cs.is_empty() || !cs.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return Err("字符集参数不合法".to_string());
    }
    if col.is_empty() || !col.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return Err("排序规则参数不合法".to_string());
    }
    {
        let safety = state.safety_state.read().await;
        check_ddl_operation_allowed(&safety, "修改数据库字符集")?;
    }
    let sql = format!(
        "ALTER DATABASE {} CHARACTER SET {} COLLATE {}",
        escape_mysql_ident(db),
        cs,
        col
    );
    let plan = vec![(sql, PolicyEffect::None, None)];
    let (_, _, err_opt) = run_plan_internal(&state, &plan, 10).await?;
    if let Some((_, exec_err)) = err_opt {
        return Err(exec_err.raw_error);
    }
    if let Some((opts, active_db)) = state
        .runtime_meta
        .read()
        .await
        .as_ref()
        .map(|m| (m.opts.clone(), m.info.database.clone()))
    {
        spawn_metadata_fetch(app, opts, active_db, state.schema_cache.clone());
    }
    Ok(db.to_string())
}

pub(crate) fn validate_dangerous_db_op(db: &str, op_label: &str) -> Result<(), String> {
    let trimmed = db.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 64 || trimmed.chars().any(|c| c.is_control()) {
        return Err("数据库名称不合法".to_string());
    }
    if is_system_database(trimmed) {
        return Err(format!("系统核心库 `{}` 严禁{}！", trimmed, op_label));
    }
    Ok(())
}

#[tauri::command]
pub async fn clear_database(
    app: AppHandle,
    state: State<'_, DbManagerState>,
    database: String,
    mode: String,
) -> Result<DatabaseDangerOpResult, String> {
    let db = database.trim().to_string();
    validate_dangerous_db_op(&db, "清空")?;
    let is_drop_all = match mode.trim() {
        "truncate_all" => false,
        "drop_all_tables" => true,
        _ => return Err("无效的清空模式，仅支持 truncate_all 或 drop_all_tables".to_string()),
    };
    {
        let safety = state.safety_state.read().await;
        check_ddl_operation_allowed(&safety, "清空数据库")?;
    }
    let meta = state
        .runtime_meta
        .read()
        .await
        .clone()
        .ok_or_else(|| "当前未连接数据库".to_string())?;
    let mut conn = Conn::new(meta.opts).await.map_err(|e| {
        translate_connection_error(&e, &meta.info.host, meta.info.port, &meta.info.user, Some(&db))
    })?;
    let list = fetch_database_tables_on_conn(&mut conn, &db).await?;
    let mut succeeded = Vec::new();
    let mut failed = Vec::new();
    let db_ident = escape_mysql_ident(&db);

    for obj in list {
        let is_view = obj.table_type.to_ascii_uppercase().contains("VIEW");
        if !is_drop_all && is_view {
            continue;
        }
        let sql = if is_drop_all {
            if is_view {
                format!("DROP VIEW {}.{}", db_ident, escape_mysql_ident(&obj.name))
            } else {
                format!("DROP TABLE {}.{}", db_ident, escape_mysql_ident(&obj.name))
            }
        } else {
            format!("TRUNCATE TABLE {}.{}", db_ident, escape_mysql_ident(&obj.name))
        };
        match conn.query_drop(sql).await {
            Ok(_) => succeeded.push(obj.name),
            Err(e) => failed.push(DatabaseDangerOpItemError {
                name: obj.name,
                error: e.to_string(),
            }),
        }
    }
    let _ = conn.disconnect().await;

    {
        let mut cache = state.schema_cache.write().await;
        cache.tables.remove(&db);
        cache.table_infos.remove(&db);
        let prefix = format!("{}.", db);
        cache.columns.retain(|k, _| !k.starts_with(&prefix));
        cache.indexes.retain(|k, _| !k.starts_with(&prefix));
        cache.foreign_keys.retain(|k, _| !k.starts_with(&prefix));
    }
    if let Some((opts, active_db)) = state
        .runtime_meta
        .read()
        .await
        .as_ref()
        .map(|m| (m.opts.clone(), m.info.database.clone()))
    {
        spawn_metadata_fetch(app, opts, active_db, state.schema_cache.clone());
    }

    Ok(DatabaseDangerOpResult {
        database: db,
        mode,
        succeeded,
        failed,
    })
}

#[tauri::command]
pub async fn drop_database(
    app: AppHandle,
    state: State<'_, DbManagerState>,
    database: String,
) -> Result<String, String> {
    let db = database.trim().to_string();
    validate_dangerous_db_op(&db, "删除")?;
    {
        let safety = state.safety_state.read().await;
        check_ddl_operation_allowed(&safety, "删除数据库")?;
    }
    let sql = format!("DROP DATABASE {}", escape_mysql_ident(&db));
    let plan = vec![(sql, PolicyEffect::None, None)];
    let (_, _, err_opt) = run_plan_internal(&state, &plan, 10).await?;
    if let Some((_, exec_err)) = err_opt {
        return Err(exec_err.raw_error);
    }
    {
        let mut cache = state.schema_cache.write().await;
        cache.databases.retain(|d| d != &db);
        cache.tables.remove(&db);
        cache.table_infos.remove(&db);
        let prefix = format!("{}.", db);
        cache.columns.retain(|k, _| !k.starts_with(&prefix));
        cache.indexes.retain(|k, _| !k.starts_with(&prefix));
        cache.foreign_keys.retain(|k, _| !k.starts_with(&prefix));
    }
    if let Some(meta) = state.runtime_meta.write().await.as_mut() {
        if meta.info.database.as_deref() == Some(db.as_str()) {
            meta.info.database = None;
        }
    }
    if let Some((opts, active_db)) = state
        .runtime_meta
        .read()
        .await
        .as_ref()
        .map(|m| (m.opts.clone(), m.info.database.clone()))
    {
        spawn_metadata_fetch(app, opts, active_db, state.schema_cache.clone());
    }
    Ok(db)
}

#[cfg(test)]
mod db_ops_tests {
    use super::*;

    #[test]
    fn test_system_database_protection() {
        for sys in ["mysql", "MYSQL", "information_schema", "performance_schema", "sys"] {
            assert!(is_system_database(sys), "{} 必须被识别为系统库", sys);
            assert!(validate_dangerous_db_op(sys, "删除").is_err());
            assert!(validate_dangerous_db_op(sys, "清空").is_err());
        }
        assert!(!is_system_database("shop_prod"));
        assert!(validate_dangerous_db_op("shop_prod", "删除").is_ok());
        assert!(validate_dangerous_db_op("", "删除").is_err());
    }
}

