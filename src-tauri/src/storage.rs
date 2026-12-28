use crate::paths::AppPaths;
use crate::settings::{apply_window_appearance, clear_background_images_dir, AppSettings, SettingsState};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Component, Path, PathBuf};
use tauri::{State, WebviewWindow};

const PENDING_CACHE_CLEAN_MARKER: &str = ".pending_cache_clean";
const UI_ASSET_STAMP_FILE: &str = ".ui_asset_stamp";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StorageCategoryInfo {
    pub id: String,
    pub name: String,
    pub description: String,
    pub relative_path: String,
    pub size_bytes: u64,
    pub file_count: usize,
    pub cleanable: bool,
    pub protected: bool,
    pub action_kind: String,
    pub color_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StorageOverview {
    pub data_dir: String,
    pub install_mode: String,
    pub total_bytes: u64,
    pub total_files: usize,
    pub pending_cache_clean: bool,
    pub categories: Vec<StorageCategoryInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CleanCategoryResult {
    pub category_id: String,
    pub cleaned_bytes: u64,
    pub removed_files: usize,
    pub pending_on_restart: bool,
    pub message: String,
    pub reset_settings: Option<AppSettings>,
}

pub fn format_bytes_human(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    const MB: f64 = 1024.0 * 1024.0;
    const GB: f64 = 1024.0 * 1024.0 * 1024.0;

    let b = bytes as f64;
    if bytes < 1024 {
        format!("{} B", bytes)
    } else if b < MB {
        format!("{:.1} KB", b / KB)
    } else if b < GB {
        format!("{:.1} MB", b / MB)
    } else {
        format!("{:.2} GB", b / GB)
    }
}

/// 严格校验目标路径必须位于 data/ 目录内部，禁止 .. 路径逃逸与越界访问
pub fn validate_path_within(data_dir: &Path, target: &Path) -> Result<PathBuf, String> {
    if target
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err("路径安全校验失败：禁止包含上级目录跳转 (..)".to_string());
    }

    let canon_root = dunce::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf());
    let resolved = if target.exists() {
        dunce::canonicalize(target).unwrap_or_else(|_| target.to_path_buf())
    } else {
        let mut probe = target.to_path_buf();
        let mut suffix_parts = Vec::new();
        while !probe.exists() {
            if let Some(name) = probe.file_name() {
                suffix_parts.push(name.to_os_string());
            } else {
                break;
            }
            if !probe.pop() {
                break;
            }
        }
        let mut base = dunce::canonicalize(&probe).unwrap_or(probe);
        for part in suffix_parts.into_iter().rev() {
            base.push(part);
        }
        base
    };

    if resolved == canon_root {
        return Err("路径安全校验失败：禁止直接将根目录作为清理目标".to_string());
    }
    if !resolved.starts_with(&canon_root) {
        return Err(format!(
            "路径越界被拦截：目标路径 {} 不在允许的数据目录之内",
            target.display()
        ));
    }

    Ok(resolved)
}

pub fn is_protected_file(paths: &AppPaths, target: &Path) -> bool {
    let file_name = target
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase());
    if matches!(
        file_name.as_deref(),
        Some("connections.json") | Some(".master.key") | Some("mistakes.json")
    ) {
        return true;
    }

    let canon_target = dunce::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
    for protected_path in [
        &paths.connections_file,
        &paths.master_key_file,
        &paths.mistakes_file,
    ] {
        let canon_protected =
            dunce::canonicalize(protected_path).unwrap_or_else(|_| protected_path.to_path_buf());
        if canon_target == canon_protected {
            return true;
        }
    }
    false
}

/// 递归统计目录（或单文件）占用字节数与文件数
pub fn measure_path_stats(target: &Path) -> (u64, usize) {
    if !target.exists() {
        return (0, 0);
    }
    if target.is_file() {
        let len = fs::metadata(target).map(|m| m.len()).unwrap_or(0);
        return (len, 1);
    }

    let mut total_bytes = 0u64;
    let mut total_files = 0usize;
    let Ok(entries) = fs::read_dir(target) else {
        return (0, 0);
    };

    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            let (b, c) = measure_path_stats(&path);
            total_bytes = total_bytes.saturating_add(b);
            total_files = total_files.saturating_add(c);
        } else if meta.is_file() {
            total_bytes = total_bytes.saturating_add(meta.len());
            total_files = total_files.saturating_add(1);
        }
    }

    (total_bytes, total_files)
}

fn is_temp_or_log_file(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".tmp") || lower.ends_with(".log") || lower.starts_with("import_tmp_")
}

fn collect_temp_targets(paths: &AppPaths) -> Vec<PathBuf> {
    let mut targets = Vec::new();
    let Ok(entries) = fs::read_dir(&paths.data_dir) else {
        return targets;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if is_protected_file(paths, &path) {
            continue;
        }
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();

        if matches!(
            name.as_str(),
            "wv" | "history"
                | "settings.json"
                | "completion_habits.json"
                | "snippets.json"
                | "mistakes.json"
                | ".pending_cache_clean"
        ) {
            continue;
        }

        if (path.is_dir() && matches!(name.as_str(), "tmp" | "temp" | "logs" | "import_tmp"))
            || (path.is_file() && is_temp_or_log_file(&path))
        {
            targets.push(path);
        }
    }

    targets
}

fn detect_install_mode(paths: &AppPaths) -> String {
    if std::env::var_os("APPIMAGE").is_some_and(|v| !v.is_empty()) {
        "便携版 (AppImage · CueSQL_data/)".to_string()
    } else if cfg!(target_os = "linux")
        && paths.data_dir.file_name().and_then(|n| n.to_str()) == Some("cuesql")
    {
        "Linux 用户目录 (XDG_DATA_HOME/cuesql/)".to_string()
    } else {
        "本地集中存储 (data/)".to_string()
    }
}

pub fn build_storage_overview(paths: &AppPaths) -> StorageOverview {
    let (wv_bytes, wv_files) = measure_path_stats(&paths.wv_dir);
    let (history_bytes, history_files) = measure_path_stats(&paths.history_dir);

    let (settings_bytes, settings_files) = measure_path_stats(&paths.settings_file);
    let (habits_bytes, habits_files) = measure_path_stats(&paths.completion_habits_file);
    let (snippets_bytes, snippets_files) = measure_path_stats(&paths.snippets_file);
    let (bg_bytes, bg_files) = measure_path_stats(&paths.backgrounds_dir);
    let config_bytes = settings_bytes
        .saturating_add(habits_bytes)
        .saturating_add(snippets_bytes)
        .saturating_add(bg_bytes);
    let config_files = settings_files
        .saturating_add(habits_files)
        .saturating_add(snippets_files)
        .saturating_add(bg_files);

    let mut temp_bytes = 0u64;
    let mut temp_files = 0usize;
    for tp in collect_temp_targets(paths) {
        let (b, c) = measure_path_stats(&tp);
        temp_bytes = temp_bytes.saturating_add(b);
        temp_files = temp_files.saturating_add(c);
    }

    let (conn_bytes, conn_files) = measure_path_stats(&paths.connections_file);
    let (key_bytes, key_files) = measure_path_stats(&paths.master_key_file);
    let cred_bytes = conn_bytes.saturating_add(key_bytes);
    let cred_files = conn_files.saturating_add(key_files);

    let categories = vec![
        StorageCategoryInfo {
            id: "webview_cache".to_string(),
            name: "应用运行缓存".to_string(),
            description: "界面渲染与资源缓存（通常占比较大，清理后可随时重建）".to_string(),
            relative_path: "wv/".to_string(),
            size_bytes: wv_bytes,
            file_count: wv_files,
            cleanable: true,
            protected: false,
            action_kind: "clean".to_string(),
            color_key: "cache".to_string(),
        },
        StorageCategoryInfo {
            id: "history".to_string(),
            name: "SQL 执行历史与脚本".to_string(),
            description: "自动记录的历史查询 .sql 文件，可按保留条数自动裁剪".to_string(),
            relative_path: "history/".to_string(),
            size_bytes: history_bytes,
            file_count: history_files,
            cleanable: true,
            protected: false,
            action_kind: "clean".to_string(),
            color_key: "history".to_string(),
        },
        StorageCategoryInfo {
            id: "settings".to_string(),
            name: "应用设置与主题配置".to_string(),
            description: "主题配色、编辑器参数、安全策略与学习记录配置".to_string(),
            relative_path: "settings.json".to_string(),
            size_bytes: config_bytes,
            file_count: config_files,
            cleanable: true,
            protected: false,
            action_kind: "reset".to_string(),
            color_key: "config".to_string(),
        },
        StorageCategoryInfo {
            id: "temp".to_string(),
            name: "临时文件与运行日志".to_string(),
            description: "导入临时文件及 .tmp / .log 诊断日志".to_string(),
            relative_path: "*.tmp / *.log".to_string(),
            size_bytes: temp_bytes,
            file_count: temp_files,
            cleanable: true,
            protected: false,
            action_kind: "clean".to_string(),
            color_key: "temp".to_string(),
        },
        StorageCategoryInfo {
            id: "credentials".to_string(),
            name: "连接配置与加密密钥".to_string(),
            description: "已保存数据库连接与 AES-GCM 本地主密钥（为防止连接丢失，不支持一键删除）".to_string(),
            relative_path: "connections.json · .master.key".to_string(),
            size_bytes: cred_bytes,
            file_count: cred_files,
            cleanable: false,
            protected: true,
            action_kind: "protected".to_string(),
            color_key: "protected".to_string(),
        },
    ];

    let total_bytes = categories.iter().map(|c| c.size_bytes).sum();
    let total_files = categories.iter().map(|c| c.file_count).sum();
    let pending_cache_clean = paths.data_dir.join(PENDING_CACHE_CLEAN_MARKER).exists();

    StorageOverview {
        data_dir: paths.data_dir.to_string_lossy().into_owned(),
        install_mode: detect_install_mode(paths),
        total_bytes,
        total_files,
        pending_cache_clean,
        categories,
    }
}

/// 尽力清理目录内容并保留目录本身；返回 (已释放字节数, 已删除文件数, 是否存在被占用未删净项)
fn remove_dir_contents_best_effort(
    paths: &AppPaths,
    dir: &Path,
) -> Result<(u64, usize, bool), String> {
    let safe_dir = validate_path_within(&paths.data_dir, dir)?;
    if !safe_dir.exists() {
        return Ok((0, 0, false));
    }

    let mut cleaned_bytes = 0u64;
    let mut removed_files = 0usize;
    let mut had_locked = false;

    let Ok(entries) = fs::read_dir(&safe_dir) else {
        return Ok((0, 0, true));
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if is_protected_file(paths, &path) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }

        if meta.is_dir() {
            let (b, c, locked) = remove_dir_contents_best_effort(paths, &path)?;
            cleaned_bytes = cleaned_bytes.saturating_add(b);
            removed_files = removed_files.saturating_add(c);
            if locked || fs::remove_dir(&path).is_err() {
                had_locked = true;
            }
        } else if meta.is_file() {
            let len = meta.len();
            if fs::remove_file(&path).is_ok() {
                cleaned_bytes = cleaned_bytes.saturating_add(len);
                removed_files = removed_files.saturating_add(1);
            } else {
                had_locked = true;
            }
        }
    }

    Ok((cleaned_bytes, removed_files, had_locked))
}

pub fn write_pending_cache_clean_marker(paths: &AppPaths) -> Result<(), String> {
    let marker = paths.data_dir.join(PENDING_CACHE_CLEAN_MARKER);
    validate_path_within(&paths.data_dir, &marker)?;
    fs::write(&marker, b"pending_webview_cache_clean")
        .map_err(|e| format!("写入缓存预约清理标记失败：{}", e))
}

/// 启动前钩子：在初始化 WebView2 之前检测并完成预约的缓存清理
pub fn run_pending_cache_clean_if_needed(paths: &AppPaths) {
    let marker = paths.data_dir.join(PENDING_CACHE_CLEAN_MARKER);
    if !marker.exists() {
        return;
    }

    if validate_path_within(&paths.data_dir, &paths.wv_dir).is_ok() {
        let _ = remove_dir_contents_best_effort(paths, &paths.wv_dir);
        let _ = fs::create_dir_all(&paths.wv_dir);
    }
    let _ = fs::remove_file(&marker);
}

/// 当构建版本或前端 ui/ 资源指纹发生变化时，仅清理 WebView2 的 HTTP/JS 字节码缓存，
/// 避免加载跨版本残留的旧 HTML/CSS/JS；保留凭据、设置、历史与 WebView2 其余状态。
pub fn sync_ui_asset_cache(paths: &AppPaths, current_stamp: &str) {
    let stamp = current_stamp.trim();
    if stamp.is_empty() {
        return;
    }

    let stamp_file = paths.data_dir.join(UI_ASSET_STAMP_FILE);
    let prev = fs::read_to_string(&stamp_file).unwrap_or_default();
    if prev.trim() == stamp {
        return;
    }

    let cache_subdirs = [
        paths.wv_dir.join("EBWebView").join("Default").join("Cache"),
        paths.wv_dir.join("EBWebView").join("Default").join("Code Cache"),
        paths.wv_dir.join("EBWebView").join("Default").join("Service Worker"),
        paths.wv_dir.join("Default").join("Cache"),
        paths.wv_dir.join("Default").join("Code Cache"),
        paths.wv_dir.join("WebKitCache"),
    ];

    for dir in &cache_subdirs {
        if dir.exists() && validate_path_within(&paths.data_dir, dir).is_ok() {
            let _ = remove_dir_contents_best_effort(paths, dir);
            let _ = fs::remove_dir(dir);
        }
    }

    let _ = fs::write(&stamp_file, stamp);
}

/// 按设置上限裁剪历史 .sql 文件（保留最新的 max_records 条）
pub fn prune_history_files(history_dir: &Path, max_records: usize) -> usize {
    if !history_dir.exists() || max_records == 0 {
        return 0;
    }
    let Ok(entries) = fs::read_dir(history_dir) else {
        return 0;
    };

    let mut sql_files: Vec<(String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) == Some("sql") {
            if let Some(name) = path.file_name().and_then(|s| s.to_str()) {
                sql_files.push((name.to_string(), path));
            }
        }
    }

    if sql_files.len() <= max_records {
        return 0;
    }

    // 文件名以 YYYYMMDD_HHMMSS_mmm 开头，降序排列即从新到旧
    sql_files.sort_by(|a, b| b.0.cmp(&a.0));
    let mut removed = 0usize;
    for (_, path) in sql_files.into_iter().skip(max_records) {
        if fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

pub fn clean_non_settings_category(
    paths: &AppPaths,
    category_id: &str,
) -> Result<CleanCategoryResult, String> {
    match category_id {
        "credentials" => Err("连接配置与主密钥属于受保护核心数据，禁止一键清理。".to_string()),
        "history" => {
            let (cleaned_bytes, removed_files, _) =
                remove_dir_contents_best_effort(paths, &paths.history_dir)?;
            let message = if removed_files == 0 {
                "SQL 执行历史目录当前已为空。".to_string()
            } else {
                format!(
                    "已清空 {} 个历史 SQL 文件，释放 {} 空间。",
                    removed_files,
                    format_bytes_human(cleaned_bytes)
                )
            };
            Ok(CleanCategoryResult {
                category_id: category_id.to_string(),
                cleaned_bytes,
                removed_files,
                pending_on_restart: false,
                message,
                reset_settings: None,
            })
        }
        "temp" => {
            let mut cleaned_bytes = 0u64;
            let mut removed_files = 0usize;
            for target in collect_temp_targets(paths) {
                let safe_target = validate_path_within(&paths.data_dir, &target)?;
                if is_protected_file(paths, &safe_target) {
                    continue;
                }
                if safe_target.is_dir() {
                    let (b, c, locked) = remove_dir_contents_best_effort(paths, &safe_target)?;
                    cleaned_bytes = cleaned_bytes.saturating_add(b);
                    removed_files = removed_files.saturating_add(c);
                    if !locked {
                        let _ = fs::remove_dir(&safe_target);
                    }
                } else if safe_target.is_file() {
                    let len = fs::metadata(&safe_target).map(|m| m.len()).unwrap_or(0);
                    if fs::remove_file(&safe_target).is_ok() {
                        cleaned_bytes = cleaned_bytes.saturating_add(len);
                        removed_files = removed_files.saturating_add(1);
                    }
                }
            }
            let message = if removed_files == 0 {
                "当前没有可清理的临时文件或日志。".to_string()
            } else {
                format!(
                    "已清理 {} 个临时/日志文件，释放 {} 空间。",
                    removed_files,
                    format_bytes_human(cleaned_bytes)
                )
            };
            Ok(CleanCategoryResult {
                category_id: category_id.to_string(),
                cleaned_bytes,
                removed_files,
                pending_on_restart: false,
                message,
                reset_settings: None,
            })
        }
        "webview_cache" => {
            let (cleaned_bytes, removed_files, had_locked) =
                remove_dir_contents_best_effort(paths, &paths.wv_dir)?;
            let (_, remaining_files) = measure_path_stats(&paths.wv_dir);
            if had_locked || remaining_files > 0 {
                write_pending_cache_clean_marker(paths)?;
                let message = if cleaned_bytes > 0 {
                    format!(
                        "已即时释放 {}；部分运行中缓存已预约清理，将在下次启动 CueSQL 时自动释放。",
                        format_bytes_human(cleaned_bytes)
                    )
                } else {
                    "应用运行缓存当前被系统占用，已预约清理，将在下次启动 CueSQL 时自动释放。"
                        .to_string()
                };
                Ok(CleanCategoryResult {
                    category_id: category_id.to_string(),
                    cleaned_bytes,
                    removed_files,
                    pending_on_restart: true,
                    message,
                    reset_settings: None,
                })
            } else {
                let marker = paths.data_dir.join(PENDING_CACHE_CLEAN_MARKER);
                let _ = fs::remove_file(&marker);
                let message = if removed_files == 0 {
                    "应用运行缓存当前已为空。".to_string()
                } else {
                    format!(
                        "已清理 {} 个应用缓存文件，释放 {} 空间。",
                        removed_files,
                        format_bytes_human(cleaned_bytes)
                    )
                };
                Ok(CleanCategoryResult {
                    category_id: category_id.to_string(),
                    cleaned_bytes,
                    removed_files,
                    pending_on_restart: false,
                    message,
                    reset_settings: None,
                })
            }
        }
        _ => Err(format!("未知的存储分类标识：{}", category_id)),
    }
}

#[tauri::command]
pub async fn get_storage_overview(paths: State<'_, AppPaths>) -> Result<StorageOverview, String> {
    Ok(build_storage_overview(&paths))
}

#[tauri::command]
pub async fn clean_storage_category(
    window: WebviewWindow,
    paths: State<'_, AppPaths>,
    settings_state: State<'_, SettingsState>,
    category_id: String,
) -> Result<CleanCategoryResult, String> {
    if category_id == "settings" {
        let _ = clear_background_images_dir(&paths);
        let saved = settings_state.update_and_save(AppSettings::default()).await?;
        apply_window_appearance(&window, &saved.appearance.theme, None, None);
        return Ok(CleanCategoryResult {
            category_id,
            cleaned_bytes: 0,
            removed_files: 0,
            pending_on_restart: false,
            message: "已将应用设置恢复为默认值并保存至 settings.json。".to_string(),
            reset_settings: Some(saved),
        });
    }

    clean_non_settings_category(&paths, &category_id)
}

pub const MAX_SQL_MISTAKES: usize = 250;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SqlMistakeEntry {
    pub key: String,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub code: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub count: u64,
    #[serde(default)]
    pub last_at: i64,
    #[serde(default)]
    pub sql_preview: String,
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub fix: String,
    #[serde(default)]
    pub samples: Vec<String>,
}

pub fn normalize_and_prune_mistakes(entries: Vec<SqlMistakeEntry>) -> Vec<SqlMistakeEntry> {
    let mut by_key: std::collections::HashMap<String, SqlMistakeEntry> =
        std::collections::HashMap::new();
    for entry in entries {
        if entry.key.trim().is_empty() {
            continue;
        }
        match by_key.get_mut(&entry.key) {
            Some(existing) => {
                existing.count = existing.count.saturating_add(entry.count.max(1));
                if entry.last_at >= existing.last_at {
                    existing.last_at = entry.last_at;
                    if !entry.title.is_empty() {
                        existing.title = entry.title;
                    }
                    if !entry.reason.is_empty() {
                        existing.reason = entry.reason;
                    }
                    if !entry.fix.is_empty() {
                        existing.fix = entry.fix;
                    }
                    if !entry.sql_preview.is_empty() {
                        existing.sql_preview = entry.sql_preview;
                    }
                }
                for sample in entry.samples {
                    if !sample.is_empty() && !existing.samples.contains(&sample) {
                        existing.samples.push(sample);
                    }
                }
                existing.samples.truncate(3);
            }
            None => {
                let mut item = entry;
                if item.count == 0 {
                    item.count = 1;
                }
                item.samples.truncate(3);
                by_key.insert(item.key.clone(), item);
            }
        }
    }

    let mut list: Vec<SqlMistakeEntry> = by_key.into_values().collect();
    list.sort_by(|a, b| {
        b.last_at
            .cmp(&a.last_at)
            .then_with(|| b.count.cmp(&a.count))
            .then_with(|| a.key.cmp(&b.key))
    });
    list.truncate(MAX_SQL_MISTAKES);
    list
}

pub fn read_mistakes_file(path: &Path) -> Result<Vec<SqlMistakeEntry>, String> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(path)
        .map_err(|e| format!("读取错题本文件失败（{}）：{}", path.display(), e))?;
    if raw.trim().is_empty() {
        return Ok(Vec::new());
    }
    let parsed: Vec<SqlMistakeEntry> = serde_json::from_str(&raw)
        .map_err(|e| format!("解析错题本文件失败（{}）：{}", path.display(), e))?;
    Ok(normalize_and_prune_mistakes(parsed))
}

pub fn write_mistakes_file(
    path: &Path,
    entries: Vec<SqlMistakeEntry>,
) -> Result<Vec<SqlMistakeEntry>, String> {
    let pruned = normalize_and_prune_mistakes(entries);
    let json = serde_json::to_vec_pretty(&pruned)
        .map_err(|e| format!("序列化错题本数据失败：{}", e))?;
    crate::paths::atomic_write_bytes(path, &json)?;
    Ok(pruned)
}

#[tauri::command]
pub async fn load_sql_mistakes(paths: State<'_, AppPaths>) -> Result<Vec<SqlMistakeEntry>, String> {
    read_mistakes_file(&paths.mistakes_file)
}

#[tauri::command]
pub async fn save_sql_mistakes(
    paths: State<'_, AppPaths>,
    entries: Vec<SqlMistakeEntry>,
) -> Result<Vec<SqlMistakeEntry>, String> {
    write_mistakes_file(&paths.mistakes_file, entries)
}

#[tauri::command]
pub async fn clear_sql_mistakes(paths: State<'_, AppPaths>) -> Result<(), String> {
    write_mistakes_file(&paths.mistakes_file, Vec::new())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_root(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("cuesql_storage_test_{}_{}", tag, nanos))
    }

    #[test]
    fn test_format_bytes_human() {
        assert_eq!(format_bytes_human(0), "0 B");
        assert_eq!(format_bytes_human(512), "512 B");
        assert_eq!(format_bytes_human(2048), "2.0 KB");
        assert_eq!(format_bytes_human(5 * 1024 * 1024), "5.0 MB");
    }

    #[test]
    fn test_path_traversal_and_protected_file_guard() {
        let root = temp_root("guard");
        let paths = AppPaths::build_from_root(root.clone(), "data").unwrap();
        paths.ensure_writable().unwrap();
        fs::write(&paths.connections_file, "{}").unwrap();
        fs::write(&paths.master_key_file, "secret").unwrap();

        // 拒绝 ../ 逃逸与根外目录
        assert!(validate_path_within(&paths.data_dir, Path::new("../outside")).is_err());
        assert!(validate_path_within(&paths.data_dir, &root).is_err());
        assert!(validate_path_within(&paths.data_dir, &paths.data_dir).is_err());
        assert!(validate_path_within(&paths.data_dir, &paths.wv_dir).is_ok());

        // 受保护凭据与拒绝清理受保护分类
        assert!(is_protected_file(&paths, &paths.connections_file));
        assert!(is_protected_file(&paths, &paths.master_key_file));
        assert!(!is_protected_file(&paths, &paths.history_dir));
        assert!(clean_non_settings_category(&paths, "credentials").is_err());
        assert!(paths.connections_file.exists());
        assert!(paths.master_key_file.exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_overview_stats_clean_temp_and_pending_cache_marker() {
        let root = temp_root("overview");
        let paths = AppPaths::build_from_root(root.clone(), "data").unwrap();
        paths.ensure_writable().unwrap();

        fs::create_dir_all(paths.wv_dir.join("EBWebView")).unwrap();
        fs::write(paths.wv_dir.join("EBWebView").join("cache.bin"), vec![1u8; 4096]).unwrap();
        fs::write(paths.history_dir.join("20261204_010101_001_q.sql"), "SELECT 1;").unwrap();
        fs::write(paths.history_dir.join("20261204_010102_002_q.sql"), "SELECT 2;").unwrap();
        fs::write(paths.history_dir.join("20261204_010103_003_q.sql"), "SELECT 3;").unwrap();
        fs::write(paths.data_dir.join("debug.log"), "line1\nline2").unwrap();
        fs::write(&paths.connections_file, "[]").unwrap();
        fs::write(&paths.master_key_file, [7u8; 32]).unwrap();

        let overview = build_storage_overview(&paths);
        assert_eq!(overview.categories.len(), 5);
        assert!(overview.total_bytes >= 4096 + 32 + 27);
        let cred = overview
            .categories
            .iter()
            .find(|c| c.id == "credentials")
            .unwrap();
        assert!(cred.protected);
        assert!(!cred.cleanable);

        // 历史上限裁剪验证（保留最新 2 条）
        let pruned = prune_history_files(&paths.history_dir, 2);
        assert_eq!(pruned, 1);
        assert!(!paths.history_dir.join("20261204_010101_001_q.sql").exists());
        assert!(paths.history_dir.join("20261204_010103_003_q.sql").exists());

        // 临时文件清理后，受保护凭据完好
        let temp_res = clean_non_settings_category(&paths, "temp").unwrap();
        assert_eq!(temp_res.removed_files, 1);
        assert!(!paths.data_dir.join("debug.log").exists());
        assert!(paths.connections_file.exists());
        assert!(paths.master_key_file.exists());

        // 预约缓存清理标记写入与启动前自动清理钩子验证
        write_pending_cache_clean_marker(&paths).unwrap();
        assert!(paths.data_dir.join(PENDING_CACHE_CLEAN_MARKER).exists());
        run_pending_cache_clean_if_needed(&paths);
        assert!(!paths.data_dir.join(PENDING_CACHE_CLEAN_MARKER).exists());
        assert!(paths.wv_dir.exists());
        assert_eq!(measure_path_stats(&paths.wv_dir).1, 0);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_sync_ui_asset_cache_invalidates_only_http_code_cache() {
        let root = temp_root("ui_stamp");
        let paths = AppPaths::build_from_root(root.clone(), "data").unwrap();
        paths.ensure_writable().unwrap();

        let http_cache = paths.wv_dir.join("EBWebView").join("Default").join("Cache").join("Cache_Data");
        let code_cache = paths.wv_dir.join("EBWebView").join("Default").join("Code Cache").join("js");
        let local_storage = paths.wv_dir.join("EBWebView").join("Default").join("Local Storage");
        fs::create_dir_all(&http_cache).unwrap();
        fs::create_dir_all(&code_cache).unwrap();
        fs::create_dir_all(&local_storage).unwrap();
        fs::write(http_cache.join("f_old"), b"old style.css").unwrap();
        fs::write(code_cache.join("old.js"), b"old bytecode").unwrap();
        fs::write(local_storage.join("keep.ldb"), b"keep").unwrap();
        fs::write(&paths.connections_file, "[]").unwrap();

        sync_ui_asset_cache(&paths, "stamp-v3-1");
        assert!(!http_cache.join("f_old").exists());
        assert!(!code_cache.join("old.js").exists());
        assert!(local_storage.join("keep.ldb").exists());
        assert!(paths.connections_file.exists());
        assert_eq!(
            fs::read_to_string(paths.data_dir.join(UI_ASSET_STAMP_FILE)).unwrap(),
            "stamp-v3-1"
        );

        // 相同指纹再次启动不应清空新建缓存
        fs::create_dir_all(&http_cache).unwrap();
        fs::write(http_cache.join("f_fresh"), b"fresh").unwrap();
        sync_ui_asset_cache(&paths, "stamp-v3-1");
        assert!(http_cache.join("f_fresh").exists());

        // 指纹变更时再次清理
        sync_ui_asset_cache(&paths, "stamp-v3-2");
        assert!(!http_cache.join("f_fresh").exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_mistakes_atomic_write_prune_250_and_protection() {
        let root = temp_root("mistakes");
        let paths = AppPaths::build_from_root(root.clone(), "data").unwrap();
        paths.ensure_writable().unwrap();

        let mut entries = Vec::new();
        for i in 0..270 {
            entries.push(SqlMistakeEntry {
                key: format!("syntax:{}", i),
                category: "SQL 语法错误".to_string(),
                code: "1064".to_string(),
                title: format!("错误 {}", i),
                count: (i % 5 + 1) as u64,
                last_at: 1_700_000_000_000 + i as i64,
                sql_preview: format!("SELECT {}", i),
                reason: "语法有误".to_string(),
                fix: "修正语法".to_string(),
                samples: vec![format!("SELECT {}", i)],
            });
        }
        // 重复 key 合并累计次数
        entries.push(SqlMistakeEntry {
            key: "syntax:269".to_string(),
            category: "SQL 语法错误".to_string(),
            code: "1064".to_string(),
            title: "错误 269".to_string(),
            count: 3,
            last_at: 1_700_000_000_999,
            sql_preview: "SELECT 269".to_string(),
            reason: "语法有误".to_string(),
            fix: "修正语法".to_string(),
            samples: vec!["SELECT 269b".to_string()],
        });

        let saved = write_mistakes_file(&paths.mistakes_file, entries).unwrap();
        assert_eq!(saved.len(), MAX_SQL_MISTAKES);
        assert_eq!(saved[0].key, "syntax:269");
        assert_eq!(saved[0].count, 8);
        let reloaded = read_mistakes_file(&paths.mistakes_file).unwrap();
        assert_eq!(reloaded.len(), MAX_SQL_MISTAKES);

        assert!(is_protected_file(&paths, &paths.mistakes_file));
        let _ = clean_non_settings_category(&paths, "temp").unwrap();
        assert!(paths.mistakes_file.exists());

        let _ = fs::remove_dir_all(&root);
    }
}
