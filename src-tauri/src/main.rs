#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod analyzer;
mod crypto;
mod db_manager;
mod env_check;
mod error_doctor;
mod feedback;
mod paths;
mod settings;
mod storage;
mod updater;

use analyzer::LearningState;
use crypto::LocalCrypto;
use db_manager::{DbManagerState, ExecutionMode};
use paths::AppPaths;
use settings::SettingsState;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, DragDropEvent, Emitter, Manager, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

struct ExitSummaryGuard(AtomicBool);

fn restore_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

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

    // 1.5 启动前自动清理钩子：若存在预约缓存清理标记，在构建 WebView2 之前清空 wv 缓存
    storage::run_pending_cache_clean_if_needed(&paths);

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

    let paths_for_setup = paths.clone();

    tauri::Builder::default()
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(paths)
        .manage(settings_state)
        .manage(db_state)
        .manage(learning_state)
        .manage(updater::UpdaterState::default())
        .manage(ExitSummaryGuard(AtomicBool::new(false)))
        .setup(move |app| {
            // 3. 强制将 WebView2 缓存重定向至 <安装目录>/data/wv/，绝不污染 AppData
            let win_w = initial_appearance.window_width.max(820) as f64;
            let win_h = initial_appearance.window_height.max(540) as f64;

            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("CueSQL")
                .inner_size(win_w, win_h)
                .min_inner_size(820.0, 540.0)
                .visible(false)
                .data_directory(paths_for_setup.wv_dir().to_path_buf())
                .build()?;

            // 4. 按显示器逻辑工作区钳位窗口尺寸与位置，防止高 DPI 切屏后标题栏跑出屏幕
            let monitor_opt = window
                .current_monitor()
                .ok()
                .flatten()
                .or_else(|| window.primary_monitor().ok().flatten());
            if let Some(monitor) = monitor_opt {
                let scale = monitor.scale_factor();
                let area = monitor.work_area();
                let work_x = (area.position.x as f64 / scale).round() as i32;
                let work_y = (area.position.y as f64 / scale).round() as i32;
                let work_w = (area.size.width as f64 / scale).round().max(320.0) as u32;
                let work_h = (area.size.height as f64 / scale).round().max(240.0) as u32;

                let bounds = settings::clamp_window_to_work_area(
                    initial_appearance.window_width,
                    initial_appearance.window_height,
                    initial_appearance.window_x,
                    initial_appearance.window_y,
                    work_x,
                    work_y,
                    work_w,
                    work_h,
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

            // 5. 初始化系统托盘图标与右键菜单（支持后台运行与唤醒）
            let tray_show = MenuItem::with_id(app, "tray_show", "显示主窗口", true, None::<&str>)?;
            let tray_quit = MenuItem::with_id(app, "tray_quit", "退出 CueSQL", true, None::<&str>)?;
            let tray_menu = Menu::with_items(app, &[&tray_show, &tray_quit])?;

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
                    "tray_show" => restore_main_window(app),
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
                                    current.appearance.window_width = logical_w.max(820);
                                    current.appearance.window_height = logical_h.max(540);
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
            env_check::run_env_check,
            analyzer::get_learning_summary,
            analyzer::export_learning_markdown,
            analyzer::format_sql,
            check_exit_summary_needed,
            hide_to_tray,
            exit_app,
            db_manager::list_connections,
            db_manager::save_connection,
            db_manager::delete_connection,
            db_manager::test_connection,
            db_manager::connect_db,
            db_manager::disconnect_db,
            db_manager::safe_exit,
            db_manager::use_database,
            db_manager::get_safety_state,
            db_manager::switch_execution_mode,
            db_manager::sandbox_commit,
            db_manager::sandbox_rollback,
            db_manager::get_metadata,
            db_manager::refresh_metadata,
            db_manager::fetch_table_columns,
            db_manager::execute_sql,
            db_manager::stop_active_query,
            db_manager::preview_table,
            db_manager::show_create_table,
            db_manager::explain_sql,
            db_manager::preview_csv_import,
            db_manager::execute_csv_import,
            db_manager::save_history_sql,
            db_manager::list_history_files,
            db_manager::read_history_file,
            feedback::get_diagnostic_info,
            feedback::open_external_url,
            updater::get_app_version,
            updater::check_for_update,
            updater::download_and_install_update,
            updater::restart_app,
            storage::get_storage_overview,
            storage::clean_storage_category,
        ])
        .run(tauri::generate_context!())
        .expect("启动 CueSQL Tauri 运行时失败");
}
