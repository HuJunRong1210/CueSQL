use crate::db_manager::DbManagerState;
use serde::Serialize;
use tauri::State;

/// 脱敏运行环境诊断信息（绝不读取任何凭据、IP/端口、SQL 历史或表数据）
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticInfo {
    pub app_version: String,
    pub os_info: String,
    pub install_mode: String,
    pub mysql_server_version: Option<String>,
}

/// 仅提取服务端大版本号（例如 "8.0.36-0ubuntu0.22.04.1" -> "8.0"，防止暴露过多发行版细节）
pub fn sanitize_mysql_major_version(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "未知" {
        return None;
    }
    let prefix = trimmed.split('-').next().unwrap_or(trimmed).trim();
    let mut parts = prefix.split('.');
    match (parts.next(), parts.next()) {
        (Some(maj), Some(min))
            if !maj.is_empty()
                && !min.is_empty()
                && maj.chars().all(|c| c.is_ascii_digit())
                && min.chars().all(|c| c.is_ascii_digit()) =>
        {
            Some(format!("{}.{}", maj, min))
        }
        (Some(maj), None) if !maj.is_empty() && maj.chars().all(|c| c.is_ascii_digit()) => {
            Some(maj.to_string())
        }
        _ => {
            let safe: String = prefix
                .chars()
                .take(16)
                .filter(|c| c.is_ascii_alphanumeric() || *c == '.')
                .collect();
            if safe.is_empty() {
                None
            } else {
                Some(safe)
            }
        }
    }
}

fn format_os_info() -> String {
    let os_label = match std::env::consts::OS {
        "windows" => "Windows",
        "linux" => "Linux",
        "macos" => "macOS",
        other => other,
    };
    format!("{} {}", os_label, std::env::consts::ARCH)
}

pub fn build_diagnostic_info(mysql_raw_version: Option<&str>, is_appimage: bool) -> DiagnosticInfo {
    DiagnosticInfo {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        os_info: format_os_info(),
        install_mode: if is_appimage {
            "便携 AppImage".to_string()
        } else {
            "普通安装".to_string()
        },
        mysql_server_version: mysql_raw_version.and_then(sanitize_mysql_major_version),
    }
}

/// 严格校验外链协议白名单：仅允许 https:// 与 mailto:
pub fn validate_external_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err("外部链接不能为空。".to_string());
    }
    if trimmed.chars().any(|c| matches!(c, '\r' | '\n' | '\0')) {
        return Err("外部链接包含非法控制字符，已被安全拦截。".to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("https://") {
        if trimmed.len() <= "https://".len() {
            return Err("HTTPS 链接缺少目标地址。".to_string());
        }
        return Ok(trimmed.to_string());
    }
    if lower.starts_with("mailto:") {
        if trimmed.len() <= "mailto:".len() {
            return Err("邮件链接缺少收件人地址。".to_string());
        }
        return Ok(trimmed.to_string());
    }
    Err("出于安全限制，仅允许打开 https:// 或 mailto: 协议链接。".to_string())
}

#[cfg(target_os = "windows")]
fn open_url_native(url: &str) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: isize,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    let op: Vec<u16> = OsStr::new("open").encode_wide().chain(Some(0)).collect();
    let target: Vec<u16> = OsStr::new(url).encode_wide().chain(Some(0)).collect();
    let ret = unsafe {
        ShellExecuteW(
            0,
            op.as_ptr(),
            target.as_ptr(),
            ptr::null(),
            ptr::null(),
            1, // SW_SHOWNORMAL
        )
    };
    if ret <= 32 {
        Err(format!("调用系统默认程序打开链接失败（ShellExecuteW 返回码 {}）", ret))
    } else {
        Ok(())
    }
}

#[cfg(target_os = "linux")]
fn open_url_native(url: &str) -> Result<(), String> {
    std::process::Command::new("xdg-open")
        .arg(url)
        .spawn()
        .map_err(|e| format!("调用 xdg-open 打开链接失败：{}", e))?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn open_url_native(url: &str) -> Result<(), String> {
    std::process::Command::new("open")
        .arg(url)
        .spawn()
        .map_err(|e| format!("调用 open 打开链接失败：{}", e))?;
    Ok(())
}

#[tauri::command]
pub async fn get_diagnostic_info(
    db_state: State<'_, DbManagerState>,
) -> Result<DiagnosticInfo, String> {
    let raw_ver = db_state
        .runtime_meta
        .read()
        .await
        .as_ref()
        .map(|m| m.info.server_version.clone());
    let is_appimage = std::env::var_os("APPIMAGE").is_some();
    Ok(build_diagnostic_info(raw_ver.as_deref(), is_appimage))
}

#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), String> {
    let safe_url = validate_external_url(&url)?;
    open_url_native(&safe_url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_validate_external_url_whitelist() {
        assert!(validate_external_url("https://github.com/HuJunRong1210/CueSQL/issues/new").is_ok());
        assert!(validate_external_url("  https://wj.qq.com/s2/28948039/s2zv/ ").is_ok());
        assert!(validate_external_url("mailto:2961244157@qq.com?subject=CueSQL").is_ok());

        // 拦截高危与非白名单协议 / 任意命令
        assert!(validate_external_url("file:///C:/Windows/win.ini").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("http://insecure.example.com").is_err());
        assert!(validate_external_url("cmd.exe /c calc").is_err());
        assert!(validate_external_url("C:\\Windows\\System32\\notepad.exe").is_err());
        assert!(validate_external_url("https://example.com\nwhoami").is_err());
        assert!(validate_external_url("https://").is_err());
        assert!(validate_external_url("mailto:").is_err());
        assert!(validate_external_url("   ").is_err());
    }

    #[test]
    fn test_diagnostic_info_redaction_and_version() {
        let disconnected = build_diagnostic_info(None, false);
        assert_eq!(disconnected.app_version, env!("CARGO_PKG_VERSION"));
        assert!(!disconnected.os_info.is_empty());
        assert_eq!(disconnected.install_mode, "普通安装");
        assert_eq!(disconnected.mysql_server_version, None);

        let connected = build_diagnostic_info(Some("8.0.36-0ubuntu0.22.04.1"), true);
        assert_eq!(connected.install_mode, "便携 AppImage");
        assert_eq!(connected.mysql_server_version.as_deref(), Some("8.0"));

        // 校验序列化 JSON 仅包含脱敏字段，绝无连接地址/凭据字段
        let json = serde_json::to_string(&connected).unwrap();
        assert!(json.contains("\"appVersion\""));
        assert!(json.contains("\"osInfo\""));
        assert!(json.contains("\"installMode\""));
        assert!(json.contains("\"mysqlServerVersion\""));
        assert!(!json.contains("password"));
        assert!(!json.contains("host"));
        assert!(!json.contains("127.0.0.1"));
        assert!(!json.contains("connections"));
    }
}
