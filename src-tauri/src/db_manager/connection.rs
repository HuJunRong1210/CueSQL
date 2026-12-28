use crate::error_doctor::translate_connection_error;
use crate::settings::SettingsState;
use chrono::Local;
use mysql_async::prelude::Queryable;
use mysql_async::{Conn, Opts, OptsBuilder};
use std::time::Instant;
use tauri::{AppHandle, State};

use super::*;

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
        allow_local_infile: input.allow_local_infile,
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
    sqlcmd_state: State<'_, crate::sqlcmd::SqlCmdState>,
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

    sqlcmd_state.close_all_sync();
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
        allow_local_infile: profile.allow_local_infile,
    };

    state.active_conn_id.store(connection_id, Ordering::SeqCst);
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
pub async fn disconnect_db(
    state: State<'_, DbManagerState>,
    settings_state: State<'_, SettingsState>,
    sqlcmd_state: State<'_, crate::sqlcmd::SqlCmdState>,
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

    sqlcmd_state.close_all_sync();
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
    sqlcmd_state: State<'_, crate::sqlcmd::SqlCmdState>,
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

    sqlcmd_state.close_all_sync();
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
