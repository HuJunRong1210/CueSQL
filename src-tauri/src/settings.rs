use crate::paths::AppPaths;
use serde::{Deserialize, Serialize};
use std::fs;
use std::process::Command;
use std::sync::Arc;
use tauri::{State, Theme, WebviewWindow};
use tokio::sync::RwLock;

fn is_valid_theme(t: &str) -> bool {
    matches!(
        t,
        "light"
            | "dark"
            | "pure-black"
            | "warm-paper"
            | "ocean-blue"
            | "mint-forest"
            | "lavender-mist"
    )
}

fn is_valid_preferred_theme(t: &str) -> bool {
    matches!(
        t,
        "light" | "warm-paper" | "ocean-blue" | "mint-forest" | "lavender-mist"
    )
}

fn is_valid_close_action(a: &str) -> bool {
    matches!(a, "ask" | "minimize" | "exit")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppearanceSettings {
    pub theme: String,
    pub preferred_theme: String,
    pub ui_scale: u16,
    pub editor_font_size: u16,
    pub remember_layout: bool,
    pub close_action: String,
    pub window_width: u32,
    pub window_height: u32,
    pub window_x: Option<i32>,
    pub window_y: Option<i32>,
    pub sidebar_width: u32,
    pub editor_height_ratio: u16,
}

impl Default for AppearanceSettings {
    fn default() -> Self {
        Self {
            theme: "light".to_string(),
            preferred_theme: "light".to_string(),
            ui_scale: 100,
            editor_font_size: 14,
            remember_layout: true,
            close_action: "ask".to_string(),
            window_width: 1280,
            window_height: 820,
            window_x: None,
            window_y: None,
            sidebar_width: 260,
            editor_height_ratio: 56,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct EditorSettings {
    pub max_rows: usize,
    pub tab_completion: bool,
    pub tab_size: u8,
    pub auto_save_history: bool,
    pub max_history_records: u32,
}

impl Default for EditorSettings {
    fn default() -> Self {
        Self {
            max_rows: 500,
            tab_completion: true,
            tab_size: 4,
            auto_save_history: true,
            max_history_records: 500,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct SafetySettings {
    pub red_db_default_mode: String,
    pub green_db_default_mode: String,
    pub confirm_dangerous_sql: bool,
    pub enable_static_precheck: bool,
}

impl Default for SafetySettings {
    fn default() -> Self {
        Self {
            red_db_default_mode: "ReadOnly".to_string(),
            green_db_default_mode: "Normal".to_string(),
            confirm_dangerous_sql: true,
            enable_static_precheck: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct LearningSettings {
    pub show_summary_on_exit: bool,
    pub summary_threshold: u32,
    pub show_shortcut_tooltips: bool,
    pub onboarding_completed: bool,
}

impl Default for LearningSettings {
    fn default() -> Self {
        Self {
            show_summary_on_exit: true,
            summary_threshold: 5,
            show_shortcut_tooltips: true,
            onboarding_completed: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ConnectionSettings {
    pub auto_reconnect_last: bool,
    pub last_connection_id: Option<String>,
    pub last_database: Option<String>,
    pub was_connected: bool,
}

impl Default for ConnectionSettings {
    fn default() -> Self {
        Self {
            auto_reconnect_last: true,
            last_connection_id: None,
            last_database: None,
            was_connected: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct UpdateSettings {
    pub auto_check_update: bool,
}

impl Default for UpdateSettings {
    fn default() -> Self {
        Self {
            auto_check_update: true,
        }
    }
}

/// 全局应用配置（所有字段通过 #[serde(default)] 兜底，兼容平滑升级）
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct AppSettings {
    pub appearance: AppearanceSettings,
    pub editor: EditorSettings,
    pub safety: SafetySettings,
    pub learning: LearningSettings,
    pub connection: ConnectionSettings,
    pub update: UpdateSettings,
}

impl AppSettings {
    /// 参数合法范围修正
    pub fn sanitize(&mut self) {
        if !is_valid_theme(&self.appearance.theme) {
            self.appearance.theme = "light".to_string();
        }
        if !is_valid_close_action(&self.appearance.close_action) {
            self.appearance.close_action = "ask".to_string();
        }
        if !is_valid_preferred_theme(&self.appearance.preferred_theme) {
            self.appearance.preferred_theme = if is_valid_preferred_theme(&self.appearance.theme) {
                self.appearance.theme.clone()
            } else {
                "light".to_string()
            };
        } else if self.appearance.theme != "dark"
            && self.appearance.theme != "pure-black"
            && is_valid_preferred_theme(&self.appearance.theme)
        {
            self.appearance.preferred_theme = self.appearance.theme.clone();
        }
        self.editor.max_rows = self.editor.max_rows.clamp(100, 2000);
        self.editor.max_history_records = self.editor.max_history_records.clamp(50, 5000);
        self.appearance.ui_scale = self.appearance.ui_scale.clamp(80, 150);
        self.appearance.editor_font_size = self.appearance.editor_font_size.clamp(11, 28);
        self.appearance.sidebar_width = self.appearance.sidebar_width.clamp(160, 520);
        self.appearance.editor_height_ratio = self.appearance.editor_height_ratio.clamp(20, 80);
        if self.editor.tab_size != 2 && self.editor.tab_size != 4 {
            self.editor.tab_size = 4;
        }
        if self.learning.summary_threshold == 0 {
            self.learning.summary_threshold = 5;
        }
    }
}

pub struct SettingsState {
    pub paths: AppPaths,
    pub inner: Arc<RwLock<AppSettings>>,
}

impl SettingsState {
    pub fn load_or_init(paths: AppPaths) -> Self {
        let settings = load_settings_from_disk(&paths);
        Self {
            paths,
            inner: Arc::new(RwLock::new(settings)),
        }
    }

    pub async fn get_snapshot(&self) -> AppSettings {
        self.inner.read().await.clone()
    }

    pub async fn update_and_save(&self, mut next: AppSettings) -> Result<AppSettings, String> {
        next.sanitize();
        save_settings_to_disk(&self.paths, &next)?;
        let mut guard = self.inner.write().await;
        *guard = next.clone();
        Ok(next)
    }

    pub async fn record_connected(&self, conn_id: &str, database: Option<String>) {
        let mut guard = self.inner.write().await;
        guard.connection.last_connection_id = Some(conn_id.to_string());
        guard.connection.last_database = database.filter(|s| !s.trim().is_empty());
        guard.connection.was_connected = true;
        let _ = save_settings_to_disk(&self.paths, &guard);
    }

    pub async fn record_active_database(&self, database: Option<String>) {
        let mut guard = self.inner.write().await;
        guard.connection.last_database = database.filter(|s| !s.trim().is_empty());
        guard.connection.was_connected = true;
        let _ = save_settings_to_disk(&self.paths, &guard);
    }

    pub async fn record_disconnected(&self) {
        let mut guard = self.inner.write().await;
        guard.connection.was_connected = false;
        let _ = save_settings_to_disk(&self.paths, &guard);
    }
}

pub fn load_settings_from_disk(paths: &AppPaths) -> AppSettings {
    if !paths.settings_file.exists() {
        let mut defaults = AppSettings::default();
        defaults.sanitize();
        let _ = save_settings_to_disk(paths, &defaults);
        return defaults;
    }

    match fs::read_to_string(&paths.settings_file) {
        Ok(raw) => match serde_json::from_str::<AppSettings>(&raw) {
            Ok(mut parsed) => {
                parsed.sanitize();
                parsed
            }
            Err(err) => {
                eprintln!("[CueSQL] settings.json 解析失败，已回退默认配置: {}", err);
                let mut defaults = AppSettings::default();
                defaults.sanitize();
                defaults
            }
        },
        Err(err) => {
            eprintln!("[CueSQL] 读取 settings.json 失败，使用默认配置: {}", err);
            AppSettings::default()
        }
    }
}

pub fn save_settings_to_disk(paths: &AppPaths, settings: &AppSettings) -> Result<(), String> {
    let json = serde_json::to_string_pretty(settings)
        .map_err(|e| format!("序列化配置失败: {}", e))?;
    fs::write(&paths.settings_file, json)
        .map_err(|e| format!("写入 settings.json 失败: {}", e))
}

#[tauri::command]
pub async fn get_settings(state: State<'_, SettingsState>) -> Result<AppSettings, String> {
    Ok(state.get_snapshot().await)
}

pub fn apply_theme_to_window(window: &WebviewWindow, theme: &str) {
    let target = match theme.trim().to_ascii_lowercase().as_str() {
        "dark" | "pure-black" => Some(Theme::Dark),
        "system" => None,
        _ => Some(Theme::Light),
    };
    let _ = window.set_theme(target);
}

/// 解析 #RRGGBB 或 RRGGBB 为 Windows COLORREF (0x00BBGGRR)
pub fn parse_hex_to_colorref(hex: &str) -> Result<u32, String> {
    let cleaned = hex.trim().trim_start_matches('#');
    if cleaned.len() != 6 || !cleaned.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(format!("无效的十六进制颜色值: {}", hex));
    }
    let r = u32::from_str_radix(&cleaned[0..2], 16)
        .map_err(|e| format!("解析红色分量失败: {}", e))?;
    let g = u32::from_str_radix(&cleaned[2..4], 16)
        .map_err(|e| format!("解析绿色分量失败: {}", e))?;
    let b = u32::from_str_radix(&cleaned[4..6], 16)
        .map_err(|e| format!("解析蓝色分量失败: {}", e))?;
    Ok((b << 16) | (g << 8) | r)
}

/// 返回 6 套 Win11 主题对应的原生标题栏底色与文字色
pub fn theme_caption_colors(theme: &str) -> (&'static str, &'static str) {
    match theme.trim().to_ascii_lowercase().as_str() {
        "dark" => ("#2c2c2c", "#f5f5f5"),
        "pure-black" => ("#000000", "#ffffff"),
        "warm-paper" => ("#f6f1e7", "#2e241b"),
        "ocean-blue" => ("#eff6fc", "#12263a"),
        "mint-forest" => ("#eff8f2", "#152b20"),
        "lavender-mist" => ("#f4f1fb", "#221a38"),
        _ => ("#f9f9f9", "#1a1a1a"),
    }
}

#[cfg(target_os = "windows")]
mod win_dwm {
    use std::ffi::c_void;

    const DWMWA_CAPTION_COLOR: u32 = 35;
    const DWMWA_TEXT_COLOR: u32 = 36;

    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmSetWindowAttribute(
            hwnd: isize,
            dw_attribute: u32,
            pv_attribute: *const c_void,
            cb_attribute: u32,
        ) -> i32;
    }

    pub fn apply_caption_colors(hwnd: isize, caption_colorref: u32, text_colorref: u32) {
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_CAPTION_COLOR,
                &caption_colorref as *const u32 as *const c_void,
                std::mem::size_of::<u32>() as u32,
            );
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_TEXT_COLOR,
                &text_colorref as *const u32 as *const c_void,
                std::mem::size_of::<u32>() as u32,
            );
        }
    }
}

pub fn apply_window_appearance(
    window: &WebviewWindow,
    theme: &str,
    caption_hex: Option<&str>,
    text_hex: Option<&str>,
) {
    apply_theme_to_window(window, theme);

    #[cfg(target_os = "windows")]
    {
        let (default_cap, default_txt) = theme_caption_colors(theme);
        let cap_ref = caption_hex
            .and_then(|h| parse_hex_to_colorref(h).ok())
            .or_else(|| parse_hex_to_colorref(default_cap).ok());
        let txt_ref = text_hex
            .and_then(|h| parse_hex_to_colorref(h).ok())
            .or_else(|| parse_hex_to_colorref(default_txt).ok());

        if let (Some(cap), Some(txt), Ok(hwnd)) = (cap_ref, txt_ref, window.hwnd()) {
            win_dwm::apply_caption_colors(hwnd.0 as isize, cap, txt);
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (caption_hex, text_hex);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowBounds {
    pub width: u32,
    pub height: u32,
    pub x: Option<i32>,
    pub y: Option<i32>,
}

/// 将记忆的窗口逻辑尺寸与位置钳位到显示器可用工作区范围内（超出屏幕则缩至 <= 90% 并居中）
#[allow(clippy::too_many_arguments)]
pub fn clamp_window_to_work_area(
    saved_w: u32,
    saved_h: u32,
    saved_x: Option<i32>,
    saved_y: Option<i32>,
    work_x: i32,
    work_y: i32,
    work_w: u32,
    work_h: u32,
) -> WindowBounds {
    let safe_work_w = work_w.max(320);
    let safe_work_h = work_h.max(240);
    let min_w = 820u32.min(safe_work_w);
    let min_h = 540u32.min(safe_work_h);

    let max_90_w = ((safe_work_w as f64) * 0.90).floor() as u32;
    let max_90_h = ((safe_work_h as f64) * 0.90).floor() as u32;

    let oversized_w = saved_w == 0 || saved_w > safe_work_w;
    let oversized_h = saved_h == 0 || saved_h > safe_work_h;

    let width = if oversized_w {
        max_90_w.max(min_w).min(safe_work_w)
    } else {
        saved_w.clamp(min_w, safe_work_w)
    };
    let height = if oversized_h {
        max_90_h.max(min_h).min(safe_work_h)
    } else {
        saved_h.clamp(min_h, safe_work_h)
    };

    let (x, y) = if oversized_w || oversized_h {
        (None, None)
    } else if let (Some(sx), Some(sy)) = (saved_x, saved_y) {
        let max_x = work_x + safe_work_w.saturating_sub(width) as i32;
        let max_y = work_y + safe_work_h.saturating_sub(height) as i32;
        let offscreen = sx < work_x - 20
            || sx > work_x + safe_work_w as i32 - 120
            || sy < work_y
            || sy > work_y + safe_work_h as i32 - 80;
        if offscreen {
            (None, None)
        } else {
            (Some(sx.clamp(work_x, max_x)), Some(sy.clamp(work_y, max_y)))
        }
    } else {
        (None, None)
    };

    WindowBounds {
        width,
        height,
        x,
        y,
    }
}

#[tauri::command]
pub async fn set_window_appearance(
    window: WebviewWindow,
    theme: String,
    caption_hex: String,
    text_hex: String,
) -> Result<(), String> {
    apply_window_appearance(&window, &theme, Some(&caption_hex), Some(&text_hex));
    Ok(())
}

#[tauri::command]
pub async fn update_settings(
    window: WebviewWindow,
    state: State<'_, SettingsState>,
    mut settings: AppSettings,
) -> Result<AppSettings, String> {
    let existing = state.get_snapshot().await;
    settings.connection.last_connection_id = existing.connection.last_connection_id;
    settings.connection.last_database = existing.connection.last_database;
    settings.connection.was_connected = existing.connection.was_connected;
    let saved = state.update_and_save(settings).await?;
    apply_window_appearance(&window, &saved.appearance.theme, None, None);
    Ok(saved)
}

#[tauri::command]
pub async fn reset_default_settings(
    window: WebviewWindow,
    state: State<'_, SettingsState>,
) -> Result<AppSettings, String> {
    let saved = state.update_and_save(AppSettings::default()).await?;
    apply_window_appearance(&window, &saved.appearance.theme, None, None);
    Ok(saved)
}

#[tauri::command]
pub async fn set_show_summary_on_exit(
    state: State<'_, SettingsState>,
    enabled: bool,
) -> Result<AppSettings, String> {
    let mut current = state.get_snapshot().await;
    current.learning.show_summary_on_exit = enabled;
    state.update_and_save(current).await
}

#[tauri::command]
pub async fn set_onboarding_completed(
    state: State<'_, SettingsState>,
    completed: bool,
) -> Result<AppSettings, String> {
    let mut current = state.get_snapshot().await;
    current.learning.onboarding_completed = completed;
    state.update_and_save(current).await
}

#[tauri::command]
pub async fn set_window_theme(window: WebviewWindow, theme: String) -> Result<(), String> {
    apply_window_appearance(&window, &theme, None, None);
    Ok(())
}

#[tauri::command]
pub async fn get_data_dir_path(paths: State<'_, AppPaths>) -> Result<String, String> {
    Ok(paths.data_dir.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn open_data_dir(paths: State<'_, AppPaths>) -> Result<(), String> {
    let target = &paths.data_dir;
    #[cfg(target_os = "windows")]
    {
        Command::new("explorer")
            .arg(target)
            .spawn()
            .map_err(|e| format!("打开数据目录失败：{}", e))?;
    }
    #[cfg(target_os = "linux")]
    {
        Command::new("xdg-open")
            .arg(target)
            .spawn()
            .map_err(|e| format!("打开数据目录失败：{}", e))?;
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(target)
            .spawn()
            .map_err(|e| format!("打开数据目录失败：{}", e))?;
    }
    Ok(())
}

#[tauri::command]
pub async fn clear_history_files(paths: State<'_, AppPaths>) -> Result<usize, String> {
    let entries = fs::read_dir(&paths.history_dir)
        .map_err(|e| format!("读取 history 目录失败：{}", e))?;
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension().and_then(|s| s.to_str()) == Some("sql") && fs::remove_file(&p).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

#[tauri::command]
pub async fn save_layout_state(
    state: State<'_, SettingsState>,
    sidebar_width: Option<u32>,
    editor_height_ratio: Option<u16>,
    window_width: Option<u32>,
    window_height: Option<u32>,
) -> Result<(), String> {
    let mut current = state.get_snapshot().await;
    if !current.appearance.remember_layout {
        return Ok(());
    }
    if let Some(w) = sidebar_width {
        current.appearance.sidebar_width = w;
    }
    if let Some(r) = editor_height_ratio {
        current.appearance.editor_height_ratio = r;
    }
    if let Some(ww) = window_width {
        current.appearance.window_width = ww;
    }
    if let Some(wh) = window_height {
        current.appearance.window_height = wh;
    }
    state.update_and_save(current).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_root(tag: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("cuesql_settings_test_{}_{}", tag, nanos))
    }

    #[test]
    fn test_settings_default_and_partial_json_fallback() {
        let root = temp_root("partial");
        let paths = AppPaths::build_from_root(root.clone(), "data").unwrap();
        paths.ensure_writable().unwrap();

        // 首次不存在时自动生成默认 settings.json
        let initial = load_settings_from_disk(&paths);
        assert_eq!(initial.editor.max_rows, 500);
        assert_eq!(initial.editor.max_history_records, 500);
        assert!(paths.settings_file.exists());

        // 模拟旧版含已废弃字段 show_welcome_card 且缺少 onboarding_completed 的 JSON（serde 自动忽略未知字段）
        fs::write(
            &paths.settings_file,
            r#"{"editor":{"max_rows":99999},"learning":{"show_welcome_card":false}}"#,
        )
        .unwrap();
        let upgraded = load_settings_from_disk(&paths);
        assert_eq!(upgraded.editor.max_rows, 2000);
        assert_eq!(upgraded.editor.max_history_records, 500);
        assert_eq!(upgraded.editor.tab_size, 4);
        assert_eq!(upgraded.safety.red_db_default_mode, "ReadOnly");
        assert_eq!(upgraded.appearance.theme, "light");
        assert_eq!(upgraded.appearance.preferred_theme, "light");
        assert_eq!(
            upgraded.appearance.close_action, "ask",
            "旧版配置缺少 close_action 时应默认为 ask"
        );
        assert!(upgraded.connection.auto_reconnect_last);
        assert!(
            upgraded.update.auto_check_update,
            "旧版配置缺少 update.auto_check_update 时应默认为 true"
        );
        assert!(!upgraded.connection.was_connected);
        assert_eq!(upgraded.connection.last_connection_id, None);
        assert_eq!(upgraded.connection.last_database, None);
        assert!(
            !upgraded.learning.onboarding_completed,
            "旧版配置缺少 onboarding_completed 时应默认为 false"
        );

        // 非 dark 主题自动同步为 preferred_theme；切到 dark 保留 preferred_theme
        let mut theme_cfg = upgraded.clone();
        theme_cfg.appearance.theme = "ocean-blue".to_string();
        theme_cfg.sanitize();
        assert_eq!(theme_cfg.appearance.theme, "ocean-blue");
        assert_eq!(theme_cfg.appearance.preferred_theme, "ocean-blue");
        theme_cfg.appearance.theme = "dark".to_string();
        theme_cfg.sanitize();
        assert_eq!(theme_cfg.appearance.theme, "dark");
        assert_eq!(theme_cfg.appearance.preferred_theme, "ocean-blue");
        theme_cfg.appearance.theme = "pure-black".to_string();
        theme_cfg.sanitize();
        assert_eq!(theme_cfg.appearance.theme, "pure-black");
        assert_eq!(theme_cfg.appearance.preferred_theme, "ocean-blue");

        // 重置默认后应恢复 max_rows = 500
        let mut modified = upgraded.clone();
        modified.editor.max_rows = 1200;
        modified.learning.show_summary_on_exit = false;
        modified.learning.onboarding_completed = true;
        modified.connection.last_connection_id = Some("conn_1".to_string());
        modified.connection.last_database = Some("shop".to_string());
        modified.connection.was_connected = true;
        modified.update.auto_check_update = false;
        modified.appearance.close_action = "minimize".to_string();
        save_settings_to_disk(&paths, &modified).unwrap();
        let persisted = load_settings_from_disk(&paths);
        assert_eq!(persisted.editor.max_rows, 1200);
        assert!(persisted.learning.onboarding_completed);
        assert_eq!(persisted.connection.last_connection_id.as_deref(), Some("conn_1"));
        assert_eq!(persisted.connection.last_database.as_deref(), Some("shop"));
        assert!(persisted.connection.was_connected);
        assert!(!persisted.update.auto_check_update);
        assert_eq!(persisted.appearance.close_action, "minimize");

        // 非法 close_action 应自动修正回 "ask"
        let mut invalid_close = persisted.clone();
        invalid_close.appearance.close_action = "unknown_mode".to_string();
        invalid_close.sanitize();
        assert_eq!(invalid_close.appearance.close_action, "ask");

        let reset = AppSettings::default();
        save_settings_to_disk(&paths, &reset).unwrap();
        let reloaded = load_settings_from_disk(&paths);
        assert_eq!(reloaded.editor.max_rows, 500);
        assert!(reloaded.learning.show_summary_on_exit);

        // 清空历史 SQL 测试
        fs::write(paths.history_dir.join("a.sql"), "SELECT 1;").unwrap();
        fs::write(paths.history_dir.join("b.sql"), "SELECT 2;").unwrap();
        let mut cleared = 0usize;
        for entry in fs::read_dir(&paths.history_dir).unwrap().flatten() {
            let p = entry.path();
            if p.extension().and_then(|s| s.to_str()) == Some("sql") && fs::remove_file(&p).is_ok() {
                cleared += 1;
            }
        }
        assert_eq!(cleared, 2);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_hex_to_colorref_conversion() {
        assert_eq!(parse_hex_to_colorref("#005FB8").unwrap(), 0x00B8_5F00);
        assert_eq!(parse_hex_to_colorref("60cdff").unwrap(), 0x00FF_CD60);
        assert_eq!(parse_hex_to_colorref("#1a1a1a").unwrap(), 0x001A_1A1A);
        assert_eq!(parse_hex_to_colorref("#f9f9f9").unwrap(), 0x00F9_F9F9);
        assert!(parse_hex_to_colorref("#12345").is_err());
        assert!(parse_hex_to_colorref("zzzzzz").is_err());
    }

    #[test]
    fn test_clamp_window_to_work_area_multi_dpi() {
        // 1. 1080p@150% DPI（逻辑工作区 1280x680），上次记忆 1280x820 超高 → 钳位至 90% 内并居中
        let b1 = clamp_window_to_work_area(1280, 820, Some(50), Some(40), 0, 0, 1280, 680);
        assert_eq!(b1.width, 1280);
        assert_eq!(b1.height, (680.0_f64 * 0.90).floor() as u32);
        assert_eq!(b1.x, None);
        assert_eq!(b1.y, None);

        // 2. 1366x768 小屏（工作区 1366x728），记忆超大 1920x1080 → 宽高均缩至 90% 内并居中
        let b2 = clamp_window_to_work_area(1920, 1080, Some(0), Some(0), 0, 0, 1366, 728);
        assert_eq!(b2.width, (1366.0_f64 * 0.90).floor() as u32);
        assert_eq!(b2.height, (728.0_f64 * 0.90).floor() as u32);
        assert_eq!(b2.x, None);

        // 3. 标题栏跑出屏幕上方或副屏拔掉导致负坐标 → 重置居中
        let b3 = clamp_window_to_work_area(1100, 700, Some(-1500), Some(-30), 0, 0, 1920, 1040);
        assert_eq!(b3.width, 1100);
        assert_eq!(b3.height, 700);
        assert_eq!(b3.x, None);
        assert_eq!(b3.y, None);

        // 4. 正常范围内记忆位置与尺寸保留，轻微越右边则向右回拉贴边
        let b4 = clamp_window_to_work_area(1000, 640, Some(1050), Some(120), 0, 0, 1920, 1040);
        assert_eq!(b4.width, 1000);
        assert_eq!(b4.height, 640);
        assert_eq!(b4.x, Some(920));
        assert_eq!(b4.y, Some(120));
    }
}
