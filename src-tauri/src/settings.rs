use crate::paths::AppPaths;
use serde::{Deserialize, Serialize};
use std::fs;
use std::sync::Arc;
use tauri::State;
use tokio::sync::RwLock;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppearanceSettings {
    pub theme: String,
    pub ui_scale: u16,
    pub editor_font_size: u16,
    pub remember_layout: bool,
    pub window_width: u32,
    pub window_height: u32,
    pub sidebar_width: u32,
    pub editor_height_ratio: u16,
}

impl Default for AppearanceSettings {
    fn default() -> Self {
        Self {
            theme: "system".to_string(),
            ui_scale: 100,
            editor_font_size: 14,
            remember_layout: true,
            window_width: 1280,
            window_height: 820,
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
}

impl Default for EditorSettings {
    fn default() -> Self {
        Self {
            max_rows: 500,
            tab_completion: true,
            tab_size: 4,
            auto_save_history: true,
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
}

impl Default for LearningSettings {
    fn default() -> Self {
        Self {
            show_summary_on_exit: true,
            summary_threshold: 5,
            show_shortcut_tooltips: true,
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
}

impl AppSettings {
    /// 参数合法范围修正
    pub fn sanitize(&mut self) {
        self.editor.max_rows = self.editor.max_rows.clamp(100, 2000);
        self.appearance.ui_scale = self.appearance.ui_scale.clamp(80, 150);
        self.appearance.editor_font_size = self.appearance.editor_font_size.clamp(11, 28);
        self.appearance.sidebar_width = self.appearance.sidebar_width.clamp(180, 520);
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
        assert!(paths.settings_file.exists());

        // 模拟旧版只含部分字段且 max_rows 超出上限的 JSON
        fs::write(&paths.settings_file, r#"{"editor":{"max_rows":99999}}"#).unwrap();
        let upgraded = load_settings_from_disk(&paths);
        assert_eq!(upgraded.editor.max_rows, 2000);
        assert_eq!(upgraded.editor.tab_size, 4);
        assert_eq!(upgraded.safety.red_db_default_mode, "ReadOnly");
        assert_eq!(upgraded.appearance.theme, "system");

        let _ = fs::remove_dir_all(&root);
    }
}
