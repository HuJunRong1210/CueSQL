use crate::paths::AppPaths;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Component, Path};
use std::process::Command;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{State, Theme, WebviewWindow};
use tokio::sync::RwLock;

const MAX_BG_IMAGE_BYTES: u64 = 15 * 1024 * 1024;

fn migrate_legacy_theme(t: &str) -> Option<&'static str> {
    match t {
        "liquid-sky" => Some("ocean-blue"),
        "liquid-obsidian" => Some("dark"),
        "liquid-warm-cat" => Some("warm-paper"),
        _ => None,
    }
}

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

fn is_dark_theme_name(t: &str) -> bool {
    matches!(t, "dark" | "pure-black")
}

fn is_valid_bg_mode(m: &str) -> bool {
    matches!(m, "default" | "solid" | "gradient" | "image")
}

fn default_grad_custom_start() -> String {
    "#1d2b64".to_string()
}

fn default_grad_custom_end() -> String {
    "#f8cdda".to_string()
}

fn default_grad_custom_angle() -> u16 {
    135
}

fn is_valid_gradient_id(id: &str) -> bool {
    matches!(
        id,
        "ocean"
            | "sunset"
            | "aurora"
            | "forest"
            | "aurora-blue"
            | "warm-dawn"
            | "midnight-teal"
            | "lavender-haze"
            | "custom"
    )
}

fn is_valid_terminal_weight(w: &str) -> bool {
    matches!(w, "normal" | "bold")
}

fn is_valid_terminal_effect(e: &str) -> bool {
    matches!(e, "standard" | "shadow" | "glow" | "contrast")
}

fn is_valid_density(d: &str) -> bool {
    matches!(d, "compact" | "comfortable" | "spacious")
}

fn sanitize_font_family(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| !matches!(c, '{' | '}' | ';' | '<' | '>' | '"' | '\'' | '\n' | '\r'))
        .take(96)
        .collect();
    cleaned.trim().to_string()
}

fn sanitize_hex_color(raw: &str, fallback: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return fallback.to_string();
    }
    let body = trimmed.strip_prefix('#').unwrap_or(trimmed);
    if body.len() == 6 && body.chars().all(|c| c.is_ascii_hexdigit()) {
        format!("#{}", body.to_ascii_lowercase())
    } else {
        fallback.to_string()
    }
}

pub fn sanitize_single_filename(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains("..") {
        return String::new();
    }
    let p = Path::new(trimmed);
    let mut comps = p.components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(name)), None) => name.to_string_lossy().into_owned(),
        _ => String::new(),
    }
}

fn is_valid_perf_tier(t: &str) -> bool {
    matches!(t, "eco" | "liquid")
}

fn is_valid_dock_position(p: &str) -> bool {
    matches!(p, "bottom" | "left" | "top")
}

fn is_valid_close_action(a: &str) -> bool {
    matches!(a, "ask" | "minimize" | "exit")
}

fn default_true() -> bool {
    true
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
    #[serde(alias = "sidebarPinned")]
    pub sidebar_pinned: bool,
    pub editor_height_ratio: u16,
    #[serde(alias = "perfTier")]
    pub perf_tier: String,
    #[serde(alias = "dockPosition")]
    pub dock_position: String,
    #[serde(alias = "dockIdleFade")]
    pub dock_idle_fade: bool,
    #[serde(alias = "eyeCare")]
    pub eye_care: bool,
    #[serde(alias = "bgMode")]
    pub bg_mode: String,
    #[serde(alias = "bgColor")]
    pub bg_color: String,
    #[serde(alias = "bgGradientId")]
    pub bg_gradient_id: String,
    #[serde(alias = "bgGradientStart")]
    pub bg_gradient_start: String,
    #[serde(alias = "bgGradientEnd")]
    pub bg_gradient_end: String,
    #[serde(alias = "bgGradientAngle")]
    pub bg_gradient_angle: u16,
    #[serde(default = "default_grad_custom_start", alias = "bgGradientCustomStart")]
    pub bg_gradient_custom_start: String,
    #[serde(default = "default_grad_custom_end", alias = "bgGradientCustomEnd")]
    pub bg_gradient_custom_end: String,
    #[serde(default = "default_grad_custom_angle", alias = "bgGradientCustomAngle")]
    pub bg_gradient_custom_angle: u16,
    #[serde(default = "default_true", alias = "gradientFollowTheme")]
    pub gradient_follow_theme: bool,
    #[serde(alias = "bgImageFile")]
    pub bg_image_file: String,
    #[serde(alias = "bgOverlayOpacity")]
    pub bg_overlay_opacity: u8,
    #[serde(alias = "textColorCustom")]
    pub text_color_custom: String,
    #[serde(alias = "textMutedCustom")]
    pub text_muted_custom: String,
    #[serde(alias = "terminalFontSize")]
    pub terminal_font_size: u16,
    #[serde(alias = "terminalTextColor")]
    pub terminal_text_color: String,
    #[serde(alias = "terminalFontWeight")]
    pub terminal_font_weight: String,
    #[serde(alias = "terminalEffect")]
    pub terminal_effect: String,
    #[serde(alias = "uiTransparency", alias = "bgTransparency")]
    pub ui_transparency: u8,
    #[serde(alias = "readingProtection")]
    pub reading_protection: bool,
    #[serde(alias = "allowFullTransparency")]
    pub allow_full_transparency: bool,
    #[serde(alias = "uiDensity")]
    pub density: String,
    #[serde(alias = "tableZebraStripes")]
    pub table_zebra_stripes: bool,
    #[serde(alias = "uiFontFamily")]
    pub ui_font_family: String,
    #[serde(alias = "terminalFontFamily")]
    pub terminal_font_family: String,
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
            sidebar_pinned: false,
            editor_height_ratio: 56,
            perf_tier: "eco".to_string(),
            dock_position: "bottom".to_string(),
            dock_idle_fade: true,
            eye_care: false,
            bg_mode: "default".to_string(),
            bg_color: "#eef4fc".to_string(),
            bg_gradient_id: "ocean".to_string(),
            bg_gradient_start: "#0f2027".to_string(),
            bg_gradient_end: "#2c5364".to_string(),
            bg_gradient_angle: 135,
            bg_gradient_custom_start: default_grad_custom_start(),
            bg_gradient_custom_end: default_grad_custom_end(),
            bg_gradient_custom_angle: default_grad_custom_angle(),
            gradient_follow_theme: true,
            bg_image_file: String::new(),
            bg_overlay_opacity: 35,
            text_color_custom: String::new(),
            text_muted_custom: String::new(),
            terminal_font_size: 14,
            terminal_text_color: String::new(),
            terminal_font_weight: "normal".to_string(),
            terminal_effect: "standard".to_string(),
            ui_transparency: 18,
            reading_protection: true,
            allow_full_transparency: false,
            density: "comfortable".to_string(),
            table_zebra_stripes: true,
            ui_font_family: String::new(),
            terminal_font_family: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct EditorSettings {
    pub max_rows: usize,
    pub tab_completion: bool,
    #[serde(alias = "smartCompletionHabits")]
    pub smart_completion_habits: bool,
    pub tab_size: u8,
    pub auto_save_history: bool,
    pub max_history_records: u32,
}

impl Default for EditorSettings {
    fn default() -> Self {
        Self {
            max_rows: 500,
            tab_completion: true,
            smart_completion_habits: true,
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
    #[serde(default, alias = "mysqlCliPath")]
    pub mysql_cli_path: String,
    #[serde(default, alias = "allowLocalInfile")]
    pub allow_local_infile: bool,
}

impl Default for ConnectionSettings {
    fn default() -> Self {
        Self {
            auto_reconnect_last: true,
            last_connection_id: None,
            last_database: None,
            was_connected: false,
            mysql_cli_path: String::new(),
            allow_local_infile: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct UpdateSettings {
    pub auto_check_update: bool,
    #[serde(default, alias = "githubMirrorUrl")]
    pub github_mirror_url: String,
}

impl Default for UpdateSettings {
    fn default() -> Self {
        Self {
            auto_check_update: true,
            github_mirror_url: String::new(),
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
        if let Some(migrated) = migrate_legacy_theme(&self.appearance.theme) {
            self.appearance.theme = migrated.to_string();
        }
        if let Some(migrated_pref) = migrate_legacy_theme(&self.appearance.preferred_theme) {
            self.appearance.preferred_theme = if is_valid_preferred_theme(migrated_pref) {
                migrated_pref.to_string()
            } else {
                "light".to_string()
            };
        }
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
        } else if !is_dark_theme_name(&self.appearance.theme)
            && is_valid_preferred_theme(&self.appearance.theme)
        {
            self.appearance.preferred_theme = self.appearance.theme.clone();
        }
        if self.appearance.perf_tier == "balanced" || !is_valid_perf_tier(&self.appearance.perf_tier) {
            self.appearance.perf_tier = "eco".to_string();
        }
        if self.appearance.dock_position == "right" {
            self.appearance.dock_position = "left".to_string();
        } else if !is_valid_dock_position(&self.appearance.dock_position) {
            self.appearance.dock_position = "bottom".to_string();
        }
        if !is_valid_bg_mode(&self.appearance.bg_mode) {
            self.appearance.bg_mode = "default".to_string();
        }
        self.appearance.bg_color = sanitize_hex_color(&self.appearance.bg_color, "#eef4fc");
        if !is_valid_gradient_id(&self.appearance.bg_gradient_id) {
            self.appearance.bg_gradient_id = "aurora-blue".to_string();
        }
        self.appearance.bg_gradient_start =
            sanitize_hex_color(&self.appearance.bg_gradient_start, "#e0edff");
        self.appearance.bg_gradient_end =
            sanitize_hex_color(&self.appearance.bg_gradient_end, "#f5e9ff");
        self.appearance.bg_gradient_angle = self.appearance.bg_gradient_angle.clamp(0, 360);
        self.appearance.bg_gradient_custom_start =
            sanitize_hex_color(&self.appearance.bg_gradient_custom_start, "#1d2b64");
        self.appearance.bg_gradient_custom_end =
            sanitize_hex_color(&self.appearance.bg_gradient_custom_end, "#f8cdda");
        self.appearance.bg_gradient_custom_angle =
            self.appearance.bg_gradient_custom_angle.clamp(0, 360);
        self.appearance.bg_image_file = sanitize_single_filename(&self.appearance.bg_image_file);
        if self.appearance.bg_mode == "image" && self.appearance.bg_image_file.is_empty() {
            self.appearance.bg_mode = "default".to_string();
        }
        self.appearance.bg_overlay_opacity = self.appearance.bg_overlay_opacity.min(80);
        self.appearance.text_color_custom =
            sanitize_hex_color(&self.appearance.text_color_custom, "");
        self.appearance.text_muted_custom =
            sanitize_hex_color(&self.appearance.text_muted_custom, "");
        self.appearance.terminal_font_size = self.appearance.terminal_font_size.clamp(11, 28);
        self.appearance.terminal_text_color =
            sanitize_hex_color(&self.appearance.terminal_text_color, "");
        if !is_valid_terminal_weight(&self.appearance.terminal_font_weight) {
            self.appearance.terminal_font_weight = "normal".to_string();
        }
        if !is_valid_terminal_effect(&self.appearance.terminal_effect) {
            self.appearance.terminal_effect = "standard".to_string();
        }
        self.appearance.ui_transparency = self.appearance.ui_transparency.min(100);
        if !is_valid_density(&self.appearance.density) {
            self.appearance.density = "comfortable".to_string();
        }
        self.appearance.ui_font_family = sanitize_font_family(&self.appearance.ui_font_family);
        self.appearance.terminal_font_family =
            sanitize_font_family(&self.appearance.terminal_font_family);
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
        self.connection.mysql_cli_path =
            crate::sqlcmd::normalize_cli_path_input(&self.connection.mysql_cli_path);
        self.update.github_mirror_url =
            crate::updater::normalize_mirror_prefix(&self.update.github_mirror_url);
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
    crate::paths::atomic_write_bytes(&paths.settings_file, json.as_bytes())
        .map_err(|e| format!("写入 settings.json 失败: {}", e))
}

#[tauri::command]
pub async fn get_settings(state: State<'_, SettingsState>) -> Result<AppSettings, String> {
    Ok(state.get_snapshot().await)
}

pub fn theme_window_bg_color(theme: &str) -> tauri::window::Color {
    match theme.trim().to_ascii_lowercase().as_str() {
        "dark" => tauri::window::Color(24, 26, 31, 255),
        "pure-black" => tauri::window::Color(0, 0, 0, 255),
        "warm-paper" => tauri::window::Color(246, 240, 228, 255),
        "ocean-blue" => tauri::window::Color(238, 245, 252, 255),
        "mint-forest" => tauri::window::Color(237, 247, 240, 255),
        "lavender-mist" => tauri::window::Color(243, 239, 251, 255),
        "liquid-obsidian" => tauri::window::Color(16, 21, 32, 255),
        _ => tauri::window::Color(243, 245, 248, 255),
    }
}

pub fn apply_theme_to_window(window: &WebviewWindow, theme: &str) {
    let target = match theme.trim().to_ascii_lowercase().as_str() {
        "dark" | "pure-black" | "liquid-obsidian" => Some(Theme::Dark),
        _ => Some(Theme::Light),
    };
    let _ = window.set_theme(target);
    let _ = window.set_background_color(Some(theme_window_bg_color(theme)));
}

/// 解析 #RRGGBB 或 RRGGBB 为 Windows COLORREF (0x00BBGGRR)
#[cfg(any(target_os = "windows", test))]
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

/// 返回多套 Win11 主题对应的原生标题栏底色与文字色
#[cfg(target_os = "windows")]
pub fn theme_caption_colors(theme: &str) -> (&'static str, &'static str) {
    match theme.trim().to_ascii_lowercase().as_str() {
        "dark" => ("#181a1f", "#e6edf3"),
        "pure-black" => ("#000000", "#ffffff"),
        "warm-paper" => ("#f6f0e4", "#2c2218"),
        "ocean-blue" => ("#eef5fc", "#102338"),
        "mint-forest" => ("#edf7f0", "#13291e"),
        "lavender-mist" => ("#f3effb", "#211936"),
        "liquid-sky" => ("#edf4fc", "#122033"),
        "liquid-obsidian" => ("#101520", "#edf2f8"),
        "liquid-warm-cat" => ("#f6efe4", "#281e15"),
        _ => ("#f8f9fa", "#1b1f24"),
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
pub struct MonitorWorkArea {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

/// 在当前已连接显示器列表中查找包含上次窗口坐标的屏幕；若副屏已拔除则安全回退到主显示器
pub fn select_monitor_work_area(
    monitors: &[MonitorWorkArea],
    saved_x: Option<i32>,
    saved_y: Option<i32>,
    fallback: MonitorWorkArea,
) -> MonitorWorkArea {
    if let (Some(sx), Some(sy)) = (saved_x, saved_y) {
        for m in monitors {
            let right = m.x.saturating_add(m.width as i32);
            let bottom = m.y.saturating_add(m.height as i32);
            if sx >= m.x - 20 && sx < right - 80 && sy >= m.y && sy < bottom - 60 {
                return *m;
            }
        }
    }
    fallback
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowBounds {
    pub width: u32,
    pub height: u32,
    pub x: Option<i32>,
    pub y: Option<i32>,
}

/// 将记忆的窗口逻辑尺寸与位置钳位到显示器可用工作区范围内（超出屏幕则缩至 <= 90% 并居中，最小 760×520）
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
    let min_w = 760u32.min(safe_work_w);
    let min_h = 520u32.min(safe_work_h);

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
    let _ = clear_background_images_dir(&state.paths);
    let saved = state.update_and_save(AppSettings::default()).await?;
    apply_window_appearance(&window, &saved.appearance.theme, None, None);
    Ok(saved)
}

fn image_mime_for_ext(ext: &str) -> Option<&'static str> {
    match ext.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        _ => None,
    }
}

/// 将用户选取的本地图片拷贝至 data/backgrounds/ 并清理旧背景文件（兼容中文路径）
pub fn save_background_image_from_path(paths: &AppPaths, src_path: &Path) -> Result<String, String> {
    let safe_src = dunce::canonicalize(src_path).unwrap_or_else(|_| src_path.to_path_buf());
    if !safe_src.is_file() {
        return Err("所选背景文件不存在或不可读取".to_string());
    }
    let ext = safe_src
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if image_mime_for_ext(&ext).is_none() {
        return Err("仅支持 PNG、JPG、JPEG、WEBP 或 BMP 图片文件".to_string());
    }
    let meta = fs::metadata(&safe_src).map_err(|e| format!("读取图片属性失败：{}", e))?;
    if meta.len() == 0 {
        return Err("图片文件为空，请选择有效的背景图片".to_string());
    }
    if meta.len() > MAX_BG_IMAGE_BYTES {
        return Err("图片体积过大（请控制在 15 MB 以内），建议适当压缩后再使用".to_string());
    }

    fs::create_dir_all(&paths.backgrounds_dir)
        .map_err(|e| format!("创建背景目录失败：{}", e))?;

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let filename = format!("bg_{}.{}", stamp, ext);
    let dest = paths.backgrounds_dir.join(&filename);
    fs::copy(&safe_src, &dest).map_err(|e| format!("复制背景图片失败：{}", e))?;

    // 清理除最新图片外的所有旧背景文件，保证零残留积累
    if let Ok(entries) = fs::read_dir(&paths.backgrounds_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() && p.file_name().and_then(|s| s.to_str()) != Some(filename.as_str()) {
                let _ = fs::remove_file(&p);
            }
        }
    }

    Ok(filename)
}

pub fn read_background_image_data_url(paths: &AppPaths, filename: &str) -> Result<String, String> {
    let safe_name = sanitize_single_filename(filename);
    if safe_name.is_empty() {
        return Err("无效的背景文件名".to_string());
    }
    let target = paths.backgrounds_dir.join(&safe_name);
    if !target.is_file() {
        return Err("背景图片文件不存在或已被清理".to_string());
    }
    let ext = target
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("png");
    let mime = image_mime_for_ext(ext).ok_or_else(|| "不支持的图片格式".to_string())?;
    let bytes = fs::read(&target).map_err(|e| format!("读取背景图片失败：{}", e))?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(format!("data:{};base64,{}", mime, b64))
}

pub fn clear_background_images_dir(paths: &AppPaths) -> Result<(), String> {
    if !paths.backgrounds_dir.exists() {
        return Ok(());
    }
    if let Ok(entries) = fs::read_dir(&paths.backgrounds_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() {
                let _ = fs::remove_file(&p);
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn pick_and_save_background_image(
    paths: State<'_, AppPaths>,
    state: State<'_, SettingsState>,
) -> Result<Option<AppSettings>, String> {
    let picked = tokio::task::spawn_blocking(|| {
        rfd::FileDialog::new()
            .set_title("选择自定义背景图片")
            .add_filter("图片文件", &["png", "jpg", "jpeg", "webp", "bmp"])
            .pick_file()
    })
    .await
    .map_err(|e| format!("打开图片选择器失败：{}", e))?;

    let Some(src_path) = picked else {
        return Ok(None);
    };

    let filename = save_background_image_from_path(&paths, &src_path)?;
    let mut current = state.get_snapshot().await;
    current.appearance.bg_mode = "image".to_string();
    current.appearance.bg_image_file = filename;
    let saved = state.update_and_save(current).await?;
    Ok(Some(saved))
}

#[tauri::command]
pub async fn load_background_image(
    paths: State<'_, AppPaths>,
    filename: String,
) -> Result<String, String> {
    read_background_image_data_url(&paths, &filename)
}

#[tauri::command]
pub async fn clear_custom_background_image(
    paths: State<'_, AppPaths>,
    state: State<'_, SettingsState>,
) -> Result<AppSettings, String> {
    clear_background_images_dir(&paths)?;
    let mut current = state.get_snapshot().await;
    current.appearance.bg_image_file.clear();
    if current.appearance.bg_mode == "image" {
        current.appearance.bg_mode = "default".to_string();
    }
    state.update_and_save(current).await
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

#[tauri::command]
pub async fn detect_mysql_cli(
    state: State<'_, SettingsState>,
    custom_path: Option<String>,
) -> Result<crate::sqlcmd::MysqlCliDetectResult, String> {
    let saved_path = state.get_snapshot().await.connection.mysql_cli_path;
    tokio::task::spawn_blocking(move || {
        crate::sqlcmd::detect_mysql_cli_sync(custom_path.as_deref(), &saved_path)
    })
    .await
    .map_err(|e| format!("检测 mysql 客户端路径失败：{}", e))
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
        assert_eq!(upgraded.connection.mysql_cli_path, "");
        assert_eq!(upgraded.update.github_mirror_url, "");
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

        // 5. 低于 760x520 时夹紧至最小安全尺寸，并验证副屏拔除后回退主屏
        let b5 = clamp_window_to_work_area(500, 320, Some(100), Some(100), 0, 0, 1920, 1040);
        assert_eq!(b5.width, 760);
        assert_eq!(b5.height, 520);

        let primary = MonitorWorkArea { x: 0, y: 0, width: 1920, height: 1040 };
        let secondary = MonitorWorkArea { x: 1920, y: 0, width: 2560, height: 1400 };
        assert_eq!(
            select_monitor_work_area(&[primary, secondary], Some(2100), Some(120), primary),
            secondary
        );
        assert_eq!(
            select_monitor_work_area(&[primary], Some(2100), Some(120), primary),
            primary
        );
    }

    #[test]
    fn test_perf_tier_dock_position_eye_care_compat_and_customization() {
        let root = temp_root("v3_visual");
        let paths = AppPaths::build_from_root(root.clone(), "data").unwrap();
        paths.ensure_writable().unwrap();

        // 1. 旧版 settings.json 缺少新增字段时自动平滑补全默认值
        fs::write(
            &paths.settings_file,
            r#"{"appearance":{"theme":"lavender-mist","ui_scale":110}}"#,
        )
        .unwrap();
        let legacy = load_settings_from_disk(&paths);
        assert_eq!(legacy.appearance.theme, "lavender-mist");
        assert_eq!(legacy.appearance.perf_tier, "eco");
        assert_eq!(legacy.appearance.dock_position, "bottom");
        assert!(!legacy.appearance.eye_care);
        assert_eq!(legacy.appearance.bg_mode, "default");
        assert_eq!(legacy.appearance.terminal_font_weight, "normal");
        assert_eq!(legacy.appearance.terminal_effect, "standard");

        // 2. 旧版液态特调主题与 right Dock / balanced 档位平滑迁移，并支持 camelCase 别名
        fs::write(
            &paths.settings_file,
            r##"{"appearance":{"theme":"liquid-obsidian","preferred_theme":"liquid-sky","perfTier":"balanced","dockPosition":"right","eyeCare":true,"bgMode":"gradient","bgOverlayOpacity":45,"textColorCustom":"#1A2B3C","terminalFontWeight":"bold","terminalEffect":"shadow"}}"##,
        )
        .unwrap();
        let camel = load_settings_from_disk(&paths);
        assert_eq!(camel.appearance.theme, "dark");
        assert_eq!(camel.appearance.preferred_theme, "ocean-blue");
        assert_eq!(camel.appearance.perf_tier, "eco");
        assert_eq!(camel.appearance.dock_position, "left");
        assert!(camel.appearance.eye_care);
        assert_eq!(camel.appearance.bg_mode, "gradient");
        assert_eq!(camel.appearance.bg_overlay_opacity, 45);
        assert_eq!(camel.appearance.text_color_custom, "#1a2b3c");
        assert_eq!(camel.appearance.terminal_font_weight, "bold");
        assert_eq!(camel.appearance.terminal_effect, "shadow");

        // 3. 写入、持久化与非法值纠偏（含路径穿越防线）
        let mut custom = camel.clone();
        custom.appearance.theme = "warm-paper".to_string();
        custom.appearance.perf_tier = "eco".to_string();
        custom.appearance.dock_position = "top".to_string();
        custom.appearance.eye_care = false;
        save_settings_to_disk(&paths, &custom).unwrap();
        let persisted = load_settings_from_disk(&paths);
        assert_eq!(persisted.appearance.theme, "warm-paper");
        assert_eq!(persisted.appearance.preferred_theme, "warm-paper");
        assert_eq!(persisted.appearance.perf_tier, "eco");
        assert_eq!(persisted.appearance.dock_position, "top");
        assert!(!persisted.appearance.eye_care);

        let mut bad = persisted.clone();
        bad.appearance.perf_tier = "ultra-unknown".to_string();
        bad.appearance.dock_position = "bogus".to_string();
        bad.appearance.theme = "nonexistent".to_string();
        bad.appearance.bg_mode = "video".to_string();
        bad.appearance.bg_image_file = "../evil.png".to_string();
        bad.appearance.text_color_custom = "red".to_string();
        bad.appearance.terminal_font_size = 99;
        bad.appearance.terminal_effect = "blur_crazy".to_string();
        bad.sanitize();
        assert_eq!(bad.appearance.perf_tier, "eco");
        assert_eq!(bad.appearance.dock_position, "bottom");
        assert_eq!(bad.appearance.theme, "light");
        assert_eq!(bad.appearance.bg_mode, "default");
        assert!(bad.appearance.bg_image_file.is_empty());
        assert_eq!(bad.appearance.text_color_custom, "");
        assert_eq!(bad.appearance.terminal_font_size, 28);
        assert_eq!(bad.appearance.terminal_effect, "standard");

        // 4. P2/P3 新增透明度/阅读区保护/密度/斑马纹/字体字段测试与旧配置默认值兜底
        assert!(legacy.appearance.reading_protection);
        assert!(!legacy.appearance.allow_full_transparency);
        assert_eq!(legacy.appearance.density, "comfortable");
        assert!(legacy.appearance.table_zebra_stripes);
        assert_eq!(legacy.appearance.ui_transparency, 18);
        assert!(legacy.appearance.dock_idle_fade);
        assert!(legacy.editor.smart_completion_habits);

        let mut p3 = legacy.clone();
        p3.appearance.ui_transparency = 140;
        p3.appearance.bg_overlay_opacity = 99;
        p3.appearance.density = "invalid".to_string();
        p3.appearance.ui_font_family = "Microsoft YaHei; color:red{}".to_string();
        p3.appearance.terminal_font_family = "JetBrains Mono<script>".to_string();
        p3.sanitize();
        assert_eq!(p3.appearance.ui_transparency, 100);
        assert_eq!(p3.appearance.bg_overlay_opacity, 80);
        assert_eq!(p3.appearance.density, "comfortable");
        assert!(!p3.appearance.ui_font_family.contains(';'));
        assert!(!p3.appearance.terminal_font_family.contains('<'));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_background_image_chinese_path_copy_replace_and_cleanup() {
        let root = temp_root("bg_中文路径");
        let paths = AppPaths::build_from_root(root.clone(), "data").unwrap();
        paths.ensure_writable().unwrap();

        let src_dir = root.join("用户图片素材");
        fs::create_dir_all(&src_dir).unwrap();
        let img1 = src_dir.join("测试壁纸_1.png");
        let img2 = src_dir.join("测试壁纸_2.jpg");
        fs::write(&img1, b"\x89PNG\r\n\x1a\nfake_png_bytes").unwrap();
        fs::write(&img2, b"\xff\xd8\xff\xe0fake_jpg_bytes").unwrap();

        let saved1 = save_background_image_from_path(&paths, &img1).unwrap();
        assert!(saved1.ends_with(".png"));
        assert!(paths.backgrounds_dir.join(&saved1).is_file());
        let data_url = read_background_image_data_url(&paths, &saved1).unwrap();
        assert!(data_url.starts_with("data:image/png;base64,"));

        // 替换第二张图片后应自动清理第一张旧文件
        std::thread::sleep(std::time::Duration::from_millis(5));
        let saved2 = save_background_image_from_path(&paths, &img2).unwrap();
        assert!(saved2.ends_with(".jpg"));
        assert!(!paths.backgrounds_dir.join(&saved1).exists());
        assert!(paths.backgrounds_dir.join(&saved2).is_file());

        // 路径穿越读取必须被拒绝
        assert!(read_background_image_data_url(&paths, "../settings.json").is_err());

        clear_background_images_dir(&paths).unwrap();
        assert!(!paths.backgrounds_dir.join(&saved2).exists());

        let _ = fs::remove_dir_all(&root);
    }
}
