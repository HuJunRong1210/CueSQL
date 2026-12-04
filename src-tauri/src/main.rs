#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod crypto;
mod db_manager;
mod env_check;
mod paths;
mod settings;

use crypto::LocalCrypto;
use db_manager::DbManagerState;
use paths::AppPaths;
use settings::SettingsState;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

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

    let paths_for_setup = paths.clone();

    tauri::Builder::default()
        .manage(paths)
        .manage(settings_state)
        .manage(db_state)
        .setup(move |app| {
            // 3. 强制将 WebView2 缓存重定向至 <安装目录>/data/wv/，绝不污染 AppData
            let win_w = initial_appearance.window_width.max(900) as f64;
            let win_h = initial_appearance.window_height.max(600) as f64;

            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("CueSQL")
                .inner_size(win_w, win_h)
                .min_inner_size(900.0, 600.0)
                .data_directory(paths_for_setup.wv_dir().to_path_buf())
                .build()?;

            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                if let Some(settings_state) = window.try_state::<SettingsState>() {
                    if let Ok(size) = window.inner_size() {
                        let scale = window.scale_factor().unwrap_or(1.0);
                        let logical_w = (size.width as f64 / scale).round() as u32;
                        let logical_h = (size.height as f64 / scale).round() as u32;
                        let mut current = settings_state.inner.blocking_write();
                        if current.appearance.remember_layout {
                            current.appearance.window_width = logical_w.max(900);
                            current.appearance.window_height = logical_h.max(600);
                            let _ = settings::save_settings_to_disk(
                                &settings_state.paths,
                                &current,
                            );
                        }
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            settings::get_settings,
            settings::save_layout_state,
            env_check::run_env_check,
            db_manager::list_connections,
            db_manager::save_connection,
            db_manager::delete_connection,
            db_manager::test_connection,
            db_manager::connect_db,
            db_manager::disconnect_db,
            db_manager::safe_exit,
            db_manager::use_database,
            db_manager::get_metadata,
            db_manager::refresh_metadata,
            db_manager::fetch_table_columns,
            db_manager::execute_sql,
            db_manager::stop_active_query,
            db_manager::preview_table,
            db_manager::show_create_table,
            db_manager::save_history_sql,
            db_manager::list_history_files,
            db_manager::read_history_file,
        ])
        .run(tauri::generate_context!())
        .expect("启动 CueSQL Tauri 运行时失败");
}
