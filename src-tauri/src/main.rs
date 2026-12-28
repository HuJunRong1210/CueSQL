#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod analyzer;
mod completion_habits;
mod crypto;
mod db_manager;
mod env_check;
mod error_doctor;
mod feedback;
mod paths;
mod settings;
mod sqlcmd;
mod storage;
mod transfer;
mod updater;
mod windows_taskbar;
mod workbench;

use analyzer::LearningState;
use completion_habits::CompletionHabitState;
use crypto::LocalCrypto;
use db_manager::{DbManagerState, ExecutionMode};
use paths::AppPaths;
use settings::SettingsState;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, DragDropEvent, Emitter, Manager, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

#[cfg(target_os = "windows")]
use windows_taskbar::init_taskbar_jump_list;
use windows_taskbar::{
    acquire_single_instance_or_forward, parse_taskbar_action_from_args,
    restore_main_window, spawn_single_instance_listener, take_pending_startup_action,
    toggle_main_window_visibility, PendingStartupAction, TaskbarAction,
};

struct ExitSummaryGuard(AtomicBool);

#[tauri::command]
fn hide_to_tray(window: WebviewWindow) {
    let _ = window.hide();
}

#[tauri::command]
fn exit_app(app: AppHandle) {
    app.exit(0);
}

#[tauri::command]
async fn check_exit_summary_needed(
    settings_state: State<'_, SettingsState>,
    learning_state: State<'_, LearningState>,
    exit_guard: State<'_, ExitSummaryGuard>,
) -> Result<bool, String> {
    if exit_guard.0.load(Ordering::SeqCst) {
        return Ok(false);
    }
    let cfg = settings_state.get_snapshot().await;
    if !cfg.learning.show_summary_on_exit {
        return Ok(false);
    }
    let summary = learning_state.summary().await;
    if summary.total_valid_sql >= cfg.learning.summary_threshold {
        exit_guard.0.store(true, Ordering::SeqCst);
        Ok(true)
    } else {
        Ok(false)
    }
}

fn install_panic_hook(data_dir: std::path::PathBuf) {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let timestamp = chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
        let payload_msg = if let Some(s) = info.payload().downcast_ref::<&str>() {
            (*s).to_string()
        } else if let Some(s) = info.payload().downcast_ref::<String>() {
            s.clone()
        } else {
            "未知 panic 负载".to_string()
        };
        let location_str = info
            .location()
            .map(|loc| format!("{}:{}:{}", loc.file(), loc.line(), loc.column()))
            .unwrap_or_else(|| "unknown:0:0".to_string());
        let entry = format!(
            "[{}] PANIC at {}: {}\n",
            timestamp, location_str, payload_msg
        );
        let log_path = data_dir.join("crash.log");
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
        {
            use std::io::Write;
            let _ = file.write_all(entry.as_bytes());
        }
        default_hook(info);
    }));
}

fn show_fatal_startup_dialog(title: &str, message: &str) {
    eprintln!("[CueSQL 启动错误] {}: {}", title, message);
    rfd::MessageDialog::new()
        .set_level(rfd::MessageLevel::Error)
        .set_title(title)
        .set_description(message)
        .set_buttons(rfd::MessageButtons::Ok)
        .show();
}

fn main() {
    let cli_action = parse_taskbar_action_from_args(std::env::args());
    let _single_instance_guard = match acquire_single_instance_or_forward(
        cli_action.unwrap_or(TaskbarAction::FocusWindow),
    ) {
        Some(g) => g,
        None => std::process::exit(0),
    };
    let startup_pending = match cli_action {
        Some(a @ (TaskbarAction::NewQuery | TaskbarAction::OpenSettings)) => Some(a),
        _ => None,
    };

    // 1. 启动第一步：解析数据根目录、剥离 \\?\ 前缀并执行 .perm_check 写入探活
    let paths = match AppPaths::init_and_verify() {
        Ok(p) => p,
        Err(err) => {
            show_fatal_startup_dialog("CueSQL 启动权限检查失败", &err);
            std::process::exit(1);
        }
    };

    // 注册全局崩溃日志钩子：写入 data/crash.log（失败静默忽略）
    install_panic_hook(paths.data_dir.clone());

    // 1.5 启动前自动清理钩子：若存在预约缓存清理标记，或前端构建资源指纹已变化，在构建 WebView2 之前清理缓存
    storage::run_pending_cache_clean_if_needed(&paths);
    storage::sync_ui_asset_cache(&paths, env!("CUESQL_UI_STAMP"));

    // 2. 初始化本地 AES-GCM 密钥与默认配置（data/settings.json）
    let crypto = match LocalCrypto::load_or_create(&paths) {
        Ok(c) => c,
        Err(err) => {
            show_fatal_startup_dialog("CueSQL 本地密钥初始化失败", &err);
            std::process::exit(1);
        }
    };

    let settings_state = SettingsState::load_or_init(paths.clone());
    let initial_appearance = settings_state
        .inner
        .blocking_read()
        .appearance
        .clone();
    let db_state = DbManagerState::new(paths.clone(), crypto);
    let learning_state = LearningState::new();
    let habit_state = CompletionHabitState::load_or_init(paths.clone());

    let paths_for_setup = paths.clone();

    tauri::Builder::default()
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(paths)
        .manage(settings_state)
        .manage(db_state)
        .manage(learning_state)
        .manage(habit_state)
        .manage(updater::UpdaterState::default())
        .manage(sqlcmd::SqlCmdState::default())
        .manage(ExitSummaryGuard(AtomicBool::new(false)))
        .manage(PendingStartupAction(std::sync::Mutex::new(startup_pending)))
        .setup(move |app| {
            // 3. 强制将 WebView2 缓存重定向至 <安装目录>/data/wv/，绝不污染 AppData
            let win_w = initial_appearance.window_width.max(820) as f64;
            let win_h = initial_appearance.window_height.max(540) as f64;

            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("CueSQL")
                .inner_size(win_w, win_h)
                .min_inner_size(760.0, 520.0)
                .background_color(settings::theme_window_bg_color(&initial_appearance.theme))
                .visible(false)
                .data_directory(paths_for_setup.wv_dir().to_path_buf())
                .build()?;

            // 4. 按显示器逻辑工作区钳位窗口尺寸与位置，拔除副屏后自动回归主屏居中
            let monitor_opt = window
                .current_monitor()
                .ok()
                .flatten()
                .or_else(|| window.primary_monitor().ok().flatten());
            if let Some(monitor) = monitor_opt {
                let to_work_area = |m: &tauri::Monitor| -> settings::MonitorWorkArea {
                    let s = m.scale_factor();
                    let a = m.work_area();
                    settings::MonitorWorkArea {
                        x: (a.position.x as f64 / s).round() as i32,
                        y: (a.position.y as f64 / s).round() as i32,
                        width: (a.size.width as f64 / s).round().max(320.0) as u32,
                        height: (a.size.height as f64 / s).round().max(240.0) as u32,
                    }
                };
                let fallback_area = to_work_area(&monitor);
                let available: Vec<settings::MonitorWorkArea> = window
                    .available_monitors()
                    .map(|list| list.iter().map(to_work_area).collect())
                    .unwrap_or_default();
                let target_area = settings::select_monitor_work_area(
                    &available,
                    initial_appearance.window_x,
                    initial_appearance.window_y,
                    fallback_area,
                );

                let bounds = settings::clamp_window_to_work_area(
                    initial_appearance.window_width,
                    initial_appearance.window_height,
                    initial_appearance.window_x,
                    initial_appearance.window_y,
                    target_area.x,
                    target_area.y,
                    target_area.width,
                    target_area.height,
                );

                let _ = window.set_size(tauri::Size::Logical(tauri::LogicalSize::new(
                    bounds.width as f64,
                    bounds.height as f64,
                )));
                if let (Some(lx), Some(ly)) = (bounds.x, bounds.y) {
                    let _ = window.set_position(tauri::Position::Logical(
                        tauri::LogicalPosition::new(lx as f64, ly as f64),
                    ));
                } else {
                    let _ = window.center();
                }
            } else {
                let _ = window.center();
            }

            settings::apply_window_appearance(&window, &initial_appearance.theme, None, None);

            // 5. 初始化系统托盘图标与右键菜单（支持后台运行、快速操作与沙盒保护退出）
            let tray_toggle =
                MenuItem::with_id(app, "tray_toggle_window", "显示 / 隐藏主窗口", true, None::<&str>)?;
            let tray_new_query =
                MenuItem::with_id(app, "tray_new_query", "新建 SQL 查询", true, None::<&str>)?;
            let tray_mode =
                MenuItem::with_id(app, "tray_toggle_mode", "切换只读 / 正常模式", true, None::<&str>)?;
            let tray_settings =
                MenuItem::with_id(app, "tray_open_settings", "打开设置中心", true, None::<&str>)?;
            let tray_refresh =
                MenuItem::with_id(app, "tray_refresh", "刷新界面", true, None::<&str>)?;
            let tray_sep = PredefinedMenuItem::separator(app)?;
            let tray_quit =
                MenuItem::with_id(app, "tray_quit", "退出 CueSQL", true, None::<&str>)?;
            let tray_menu = Menu::with_items(
                app,
                &[
                    &tray_toggle,
                    &tray_new_query,
                    &tray_mode,
                    &tray_settings,
                    &tray_refresh,
                    &tray_sep,
                    &tray_quit,
                ],
            )?;

            #[cfg(target_os = "windows")]
            init_taskbar_jump_list();
            spawn_single_instance_listener(app.handle().clone());

            let mut tray_builder = TrayIconBuilder::new()
                .tooltip("CueSQL")
                .menu(&tray_menu)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    match event {
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        }
                        | TrayIconEvent::DoubleClick {
                            button: MouseButton::Left,
                            ..
                        } => {
                            restore_main_window(tray.app_handle());
                        }
                        _ => {}
                    }
                })
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "tray_toggle_window" => toggle_main_window_visibility(app),
                    "tray_new_query" => {
                        restore_main_window(app);
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.emit("app://tray-new-query", ());
                        }
                    }
                    "tray_toggle_mode" => {
                        restore_main_window(app);
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.emit("app://tray-toggle-mode", ());
                        }
                    }
                    "tray_open_settings" => {
                        restore_main_window(app);
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.emit("app://tray-open-settings", ());
                        }
                    }
                    "tray_refresh" => {
                        restore_main_window(app);
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.emit("app://tray-refresh", ());
                        }
                    }
                    "tray_quit" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let is_dirty = app
                                .try_state::<DbManagerState>()
                                .map(|db| {
                                    let s = db.safety_state.blocking_read();
                                    s.mode == ExecutionMode::Sandbox && s.has_uncommitted
                                })
                                .unwrap_or(false);
                            let need_summary = match (
                                app.try_state::<SettingsState>(),
                                app.try_state::<LearningState>(),
                                app.try_state::<ExitSummaryGuard>(),
                            ) {
                                (Some(ss), Some(ls), Some(guard)) => {
                                    if guard.0.load(Ordering::SeqCst) {
                                        false
                                    } else {
                                        let cfg = ss.inner.blocking_read();
                                        let total = ls.inner.blocking_read().total_valid_sql;
                                        cfg.learning.show_summary_on_exit
                                            && total >= cfg.learning.summary_threshold
                                    }
                                }
                                _ => false,
                            };
                            if (is_dirty || need_summary) && !win.is_visible().unwrap_or(true) {
                                restore_main_window(app);
                            }
                            let _ = win.emit("app://tray-request-exit", ());
                        } else {
                            app.exit(0);
                        }
                    }
                    _ => {}
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            tray_builder.build(app)?;

            let _ = window.show();
            Ok(())
        })
        .on_window_event(|window, event| {
            match event {
                tauri::WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) => {
                    let path_strings: Vec<String> = paths
                        .iter()
                        .map(|p| p.to_string_lossy().into_owned())
                        .collect();
                    let _ = window.emit("app://files-dropped", path_strings);
                }
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();

                    let mut close_action = "ask".to_string();
                    if let Some(settings_state) = window.try_state::<SettingsState>() {
                        let is_min = window.is_minimized().unwrap_or(false);
                        let is_max = window.is_maximized().unwrap_or(false);
                        if !is_min && !is_max {
                            if let Ok(size) = window.inner_size() {
                                let scale = window.scale_factor().unwrap_or(1.0);
                                let logical_w = (size.width as f64 / scale).round() as u32;
                                let logical_h = (size.height as f64 / scale).round() as u32;
                                let logical_pos = window.outer_position().ok().map(|p| {
                                    (
                                        (p.x as f64 / scale).round() as i32,
                                        (p.y as f64 / scale).round() as i32,
                                    )
                                });
                                let mut current = settings_state.inner.blocking_write();
                                close_action = current.appearance.close_action.clone();
                                if current.appearance.remember_layout {
                                    current.appearance.window_width = logical_w.max(760);
                                    current.appearance.window_height = logical_h.max(520);
                                    if let Some((lx, ly)) = logical_pos {
                                        current.appearance.window_x = Some(lx);
                                        current.appearance.window_y = Some(ly);
                                    }
                                    let _ = settings::save_settings_to_disk(
                                        &settings_state.paths,
                                        &current,
                                    );
                                }
                            } else {
                                close_action = settings_state
                                    .inner
                                    .blocking_read()
                                    .appearance
                                    .close_action
                                    .clone();
                            }
                        } else {
                            close_action = settings_state
                                .inner
                                .blocking_read()
                                .appearance
                                .close_action
                                .clone();
                        }
                    }

                    let _ = window.emit("app://close-requested", close_action);
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            settings::get_settings,
            settings::update_settings,
            settings::reset_default_settings,
            settings::set_show_summary_on_exit,
            settings::set_onboarding_completed,
            settings::set_window_theme,
            settings::set_window_appearance,
            settings::get_data_dir_path,
            settings::open_data_dir,
            settings::clear_history_files,
            settings::save_layout_state,
            settings::pick_and_save_background_image,
            settings::load_background_image,
            settings::clear_custom_background_image,
            settings::detect_mysql_cli,
            sqlcmd::start_sqlcmd_session,
            sqlcmd::send_sqlcmd_input,
            sqlcmd::close_sqlcmd_session,
            sqlcmd::close_all_sqlcmd_sessions,
            take_pending_startup_action,
            env_check::run_env_check,
            analyzer::get_learning_summary,
            analyzer::export_learning_markdown,
            analyzer::format_sql,
            analyzer::analyze_sql_plain,
            completion_habits::get_completion_habits,
            completion_habits::record_completion_adoption,
            completion_habits::clear_completion_habits,
            check_exit_summary_needed,
            hide_to_tray,
            exit_app,
            db_manager::connection::list_connections,
            db_manager::connection::save_connection,
            db_manager::connection::delete_connection,
            db_manager::connection::test_connection,
            db_manager::connection::connect_db,
            db_manager::connection::disconnect_db,
            db_manager::connection::safe_exit,
            db_manager::connection::use_database,
            db_manager::safety::get_safety_state,
            db_manager::safety::switch_execution_mode,
            db_manager::safety::sandbox_commit,
            db_manager::safety::sandbox_rollback,
            db_manager::safety::get_sandbox_changes,
            db_manager::metadata::get_metadata,
            db_manager::metadata::refresh_metadata,
            db_manager::metadata::fetch_database_tables,
            db_manager::metadata::fetch_table_details,
            db_manager::metadata::fetch_table_columns,
            db_manager::query::execute_sql,
            db_manager::query::stop_active_query,
            db_manager::query::force_disconnect_and_reset,
            db_manager::query::enable_server_local_infile,
            db_manager::query::detect_local_mysql_services,
            db_manager::query::start_local_mysql_service,
            db_manager::query::open_service_manager,
            db_manager::metadata::preview_table,
            db_manager::metadata::show_create_table,
            db_manager::metadata::create_database,
            db_manager::metadata::get_database_overview,
            db_manager::metadata::alter_database_charset,
            db_manager::metadata::clear_database,
            db_manager::metadata::drop_database,
            db_manager::explain::explain_sql,
            db_manager::query::preview_csv_import,
            db_manager::query::execute_csv_import,
            db_manager::query::save_history_sql,
            db_manager::query::list_history_files,
            db_manager::query::read_history_file,
            workbench::table_data::browse_table_rows,
            workbench::table_data::count_table_rows,
            workbench::table_data::fetch_full_cell_value,
            workbench::table_data::preview_table_mutations,
            workbench::table_data::apply_table_mutations,
            workbench::table_design::fetch_table_design,
            workbench::table_design::generate_table_design_sql,
            workbench::table_design::execute_table_design,
            workbench::pick_local_file,
            workbench::save_exported_file,
            workbench::execute_sql_file_import,
            transfer::runner::pick_transfer_save_path,
            transfer::runner::export_query_rows_xlsx,
            transfer::runner::export_database_or_table,
            transfer::runner::inspect_sql_import,
            transfer::runner::execute_sql_import,
            workbench::mock_data::fetch_mock_table_context,
            workbench::mock_data::preview_mock_data_sql,
            workbench::mock_data::execute_mock_data_insert,
            workbench::er_graph::fetch_database_er_graph,
            feedback::get_diagnostic_info,
            feedback::open_external_url,
            updater::get_app_version,
            updater::check_for_update,
            updater::download_and_install_update,
            updater::restart_app,
            storage::get_storage_overview,
            storage::clean_storage_category,
            storage::load_sql_mistakes,
            storage::save_sql_mistakes,
            storage::clear_sql_mistakes,
        ])
        .build(tauri::generate_context!())
        .expect("构建 CueSQL 桌面运行时失败")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(sqlcmd_state) = app_handle.try_state::<sqlcmd::SqlCmdState>() {
                    sqlcmd_state.close_all_sync();
                }
            }
        });
}
