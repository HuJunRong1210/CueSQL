use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State, Url};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::Mutex;

const OFFICIAL_CHECK_TIMEOUT_SECS: u64 = 8;
const MIRROR_CHECK_TIMEOUT_SECS: u64 = 4;

fn check_timeout_for_endpoint(endpoint: &str) -> u64 {
    if endpoint.contains("ghfast.top") {
        MIRROR_CHECK_TIMEOUT_SECS
    } else {
        OFFICIAL_CHECK_TIMEOUT_SECS
    }
}
const DOWNLOAD_TIMEOUT_SECS: u64 = 60;

pub const DEFAULT_UPDATE_ENDPOINTS: &[&str] = &[
    "https://ghfast.top/https://github.com/HuJunRong1210/CueSQL/releases/latest/download/latest.json",
    "https://github.com/HuJunRong1210/CueSQL/releases/latest/download/latest.json",
];

pub struct PendingInstall {
    pub update: Update,
    pub bytes: Vec<u8>,
}

#[derive(Default)]
pub struct UpdaterState {
    pub checked_update: Mutex<Option<Update>>,
    pub pending_install: Mutex<Option<PendingInstall>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateCheckResult {
    pub has_update: bool,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub release_notes: Option<String>,
    pub pub_date: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateProgressPayload {
    pub downloaded: u64,
    pub total: Option<u64>,
    pub percent: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateInstallResult {
    pub status: String,
    pub version: String,
}

pub fn is_transient_network_error(raw: &str) -> bool {
    let lower = raw.to_ascii_lowercase();
    lower.contains("timed out")
        || lower.contains("timeout")
        || lower.contains("connection reset")
        || lower.contains("broken pipe")
        || lower.contains("error sending request")
        || lower.contains("connect error")
        || lower.contains("502")
        || lower.contains("503")
        || lower.contains("504")
}

pub fn normalize_endpoints_list(configured: Vec<String>) -> Vec<String> {
    let mut list = Vec::new();
    for raw in configured {
        let trimmed = raw.trim().to_string();
        if !trimmed.is_empty() && !list.contains(&trimmed) {
            list.push(trimmed);
        }
    }
    if list.is_empty() {
        for &ep in DEFAULT_UPDATE_ENDPOINTS {
            list.push(ep.to_string());
        }
    }
    list
}

fn resolve_configured_endpoints(app: &AppHandle) -> Vec<String> {
    let mut configured = Vec::new();
    if let Some(updater_val) = app.config().plugins.0.get("updater") {
        if let Some(arr) = updater_val.get("endpoints").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(s) = item.as_str() {
                    configured.push(s.to_string());
                }
            }
        }
    }
    normalize_endpoints_list(configured)
}

pub fn translate_updater_error(raw: &str) -> String {
    let lower = raw.to_ascii_lowercase();

    if lower.contains("timed out") || lower.contains("timeout") {
        return "当前网络连接 GitHub 较慢或超时，可稍后重试，或点击下方按钮手动下载安装包覆盖更新。".to_string();
    }
    if lower.contains("dns")
        || lower.contains("failed to lookup")
        || lower.contains("name or service not known")
        || lower.contains("no such host")
        || lower.contains("resolve")
    {
        return "无法解析更新服务器域名，请检查网络连接或 DNS 设置，也可点击下方按钮手动下载安装包覆盖更新。".to_string();
    }
    if lower.contains("tls")
        || lower.contains("ssl")
        || lower.contains("certificate")
        || lower.contains("handshake")
    {
        return "连接更新服务器时 TLS 安全握手失败，请检查系统时间或网络代理设置，也可点击下方按钮手动下载安装包覆盖更新。".to_string();
    }
    if lower.contains("connection refused")
        || lower.contains("connect error")
        || lower.contains("error sending request")
        || lower.contains("network")
        || lower.contains("offline")
        || lower.contains("unreachable")
        || lower.contains("connection reset")
        || lower.contains("broken pipe")
    {
        return "当前无法连接更新服务器（网络不可用或连接被重置），可稍后重试，或点击下方按钮手动下载安装包覆盖更新。".to_string();
    }
    if lower.contains("404") || lower.contains("not found") {
        return "暂未获取到线上版本清单（latest.json），可能新版本正在发布中，也可前往发布页手动查看。".to_string();
    }
    if lower.contains("403") || lower.contains("429") || lower.contains("rate limit") {
        return "访问更新服务器过于频繁，请稍后再试或前往发布页手动下载。".to_string();
    }
    if lower.contains("500")
        || lower.contains("502")
        || lower.contains("503")
        || lower.contains("504")
    {
        return "更新服务器暂时响应异常，请稍后重试或前往发布页手动下载。".to_string();
    }
    if lower.contains("signature")
        || lower.contains("minisign")
        || lower.contains("pubkey")
        || lower.contains("public key")
        || lower.contains("verify")
    {
        return "更新包数字签名校验失败，已自动取消安装以保障安全。".to_string();
    }
    if lower.contains("deserialize")
        || lower.contains("json")
        || lower.contains("invalid version")
        || lower.contains("semver")
    {
        return "更新版本清单格式异常，请稍后重试或前往 GitHub Releases 手动下载。".to_string();
    }
    if lower.contains("permission")
        || lower.contains("access is denied")
        || lower.contains("拒绝访问")
        || lower.contains("read-only")
    {
        return "安装更新时缺少文件写入权限，请确认应用所在目录具备可写权限。".to_string();
    }

    format!("检查或安装更新失败：{}", raw)
}

fn format_pub_date(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 10 {
        let head = &trimmed[..10];
        if head.bytes().filter(|&b| b == b'-').count() == 2 {
            return head.to_string();
        }
    }
    trimmed.to_string()
}

fn calc_percent(downloaded: u64, total: Option<u64>) -> f64 {
    match total {
        Some(t) if t > 0 => ((downloaded as f64 / t as f64) * 100.0).clamp(0.0, 100.0),
        _ => 0.0,
    }
}

async fn check_endpoints_sequential(app: &AppHandle) -> Result<Option<Update>, String> {
    let endpoints = resolve_configured_endpoints(app);
    let mut last_error: Option<String> = None;

    for ep in endpoints {
        let parsed_url = match Url::parse(&ep) {
            Ok(u) => u,
            Err(err) => {
                last_error = Some(err.to_string());
                continue;
            }
        };

        let timeout_secs = check_timeout_for_endpoint(&ep);
        for attempt in 0..2 {
            let builder = app
                .updater_builder()
                .timeout(Duration::from_secs(timeout_secs))
                .endpoints(vec![parsed_url.clone()])
                .map_err(|e| translate_updater_error(&e.to_string()))?;

            let updater = builder
                .build()
                .map_err(|e| translate_updater_error(&e.to_string()))?;

            match updater.check().await {
                Ok(update_opt) => return Ok(update_opt),
                Err(err) => {
                    let msg = err.to_string();
                    let can_retry = attempt == 0 && is_transient_network_error(&msg);
                    last_error = Some(msg);
                    if can_retry {
                        tokio::time::sleep(Duration::from_millis(350)).await;
                        continue;
                    }
                    break;
                }
            }
        }
    }

    // 严格区分「网络失败」与「已是最新版」：所有源都出错时必须返回错误，严禁返回 Ok(None)
    Err(translate_updater_error(
        last_error.as_deref().unwrap_or("request timed out"),
    ))
}

#[tauri::command]
pub fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
pub async fn check_for_update(
    app: AppHandle,
    updater_state: State<'_, UpdaterState>,
) -> Result<UpdateCheckResult, String> {
    let current_version = env!("CARGO_PKG_VERSION").to_string();
    let checked = check_endpoints_sequential(&app).await?;

    match checked {
        Some(update) => {
            let latest_version = update.version.clone();
            let curr_ver = update.current_version.clone();
            let release_notes = update
                .body
                .as_ref()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let pub_date = update
                .date
                .as_ref()
                .map(|d| format_pub_date(&d.to_string()));

            let mut guard = updater_state.checked_update.lock().await;
            *guard = Some(update);

            Ok(UpdateCheckResult {
                has_update: true,
                current_version: curr_ver,
                latest_version: Some(latest_version),
                release_notes,
                pub_date,
            })
        }
        None => {
            let mut guard = updater_state.checked_update.lock().await;
            *guard = None;
            Ok(UpdateCheckResult {
                has_update: false,
                current_version,
                latest_version: None,
                release_notes: None,
                pub_date: None,
            })
        }
    }
}

#[tauri::command]
pub async fn download_and_install_update(
    app: AppHandle,
    updater_state: State<'_, UpdaterState>,
) -> Result<UpdateInstallResult, String> {
    let update_opt = {
        let mut guard = updater_state.checked_update.lock().await;
        guard.take()
    };

    let mut update = match update_opt {
        Some(u) => u,
        None => check_endpoints_sequential(&app)
            .await?
            .ok_or_else(|| "当前已是最新版本，无需更新。".to_string())?,
    };
    update.timeout = Some(Duration::from_secs(DOWNLOAD_TIMEOUT_SECS));

    let target_version = update.version.clone();
    let downloaded_acc = Arc::new(AtomicU64::new(0));
    let last_emitted_acc = Arc::new(AtomicU64::new(0));
    let known_total = Arc::new(AtomicU64::new(0));

    let app_chunk = app.clone();
    let dl_ref = downloaded_acc.clone();
    let emitted_ref = last_emitted_acc.clone();
    let total_ref = known_total.clone();

    let app_finish = app.clone();
    let dl_finish = downloaded_acc.clone();
    let total_finish = known_total.clone();

    let bytes = update
        .download(
            move |chunk_length, content_length| {
                let current_dl =
                    dl_ref.fetch_add(chunk_length as u64, Ordering::SeqCst) + chunk_length as u64;
                if let Some(t) = content_length {
                    total_ref.store(t, Ordering::SeqCst);
                }
                let prev = emitted_ref.load(Ordering::SeqCst);
                let is_complete = content_length.map(|t| current_dl >= t).unwrap_or(false);
                if current_dl.saturating_sub(prev) >= 65536 || prev == 0 || is_complete {
                    emitted_ref.store(current_dl, Ordering::SeqCst);
                    let _ = app_chunk.emit(
                        "updater://progress",
                        UpdateProgressPayload {
                            downloaded: current_dl,
                            total: content_length,
                            percent: calc_percent(current_dl, content_length),
                        },
                    );
                }
            },
            move || {
                let final_dl = dl_finish.load(Ordering::SeqCst);
                let t_val = total_finish.load(Ordering::SeqCst);
                let total_opt = if t_val > 0 { Some(t_val) } else { Some(final_dl) };
                let _ = app_finish.emit(
                    "updater://progress",
                    UpdateProgressPayload {
                        downloaded: final_dl,
                        total: total_opt,
                        percent: 100.0,
                    },
                );
            },
        )
        .await
        .map_err(|e| translate_updater_error(&e.to_string()))?;

    {
        let mut pending_guard = updater_state.pending_install.lock().await;
        *pending_guard = Some(PendingInstall { update, bytes });
    }

    Ok(UpdateInstallResult {
        status: "ready".to_string(),
        version: target_version,
    })
}

#[tauri::command]
pub async fn restart_app(
    app: AppHandle,
    updater_state: State<'_, UpdaterState>,
) -> Result<(), String> {
    let pending = {
        let mut guard = updater_state.pending_install.lock().await;
        guard.take()
    };

    if let Some(PendingInstall { update, bytes }) = pending {
        update
            .install(bytes)
            .map_err(|e| translate_updater_error(&e.to_string()))?;

        #[cfg(target_os = "windows")]
        {
            app.exit(0);
            return Ok(());
        }

        #[cfg(not(target_os = "windows"))]
        {
            app.restart();
        }
    }

    app.restart();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_translate_updater_error_chinese_messages() {
        let timeout = translate_updater_error("request timed out after 8s");
        assert!(timeout.contains("超时"));
        assert!(!timeout.contains("最新版本"));

        let dns = translate_updater_error("dns error: failed to lookup address information");
        assert!(dns.contains("域名") || dns.contains("DNS"));
        assert!(!dns.contains("最新版本"));

        let offline = translate_updater_error("error sending request: network unreachable");
        assert!(offline.contains("无法连接更新服务器"));
        assert!(!offline.contains("最新版本"));

        let reset = translate_updater_error("connection reset by peer");
        assert!(reset.contains("连接被重置"));
        assert!(!reset.contains("最新版本"));

        let sig = translate_updater_error("signature verification failed for minisign pubkey");
        assert!(sig.contains("签名校验失败"));

        let not_found = translate_updater_error("404 Not Found fetching latest.json");
        assert!(not_found.contains("latest.json"));

        let tls = translate_updater_error("tls handshake failed: invalid certificate");
        assert!(tls.contains("TLS"));
        assert!(!tls.contains("最新版本"));
    }

    #[test]
    fn test_endpoints_normalization_and_transient_retry_policy() {
        let list = normalize_endpoints_list(vec![
            " https://mirror.example/latest.json ".to_string(),
            "".to_string(),
            "https://mirror.example/latest.json".to_string(),
            "https://github.com/HuJunRong1210/CueSQL/releases/latest/download/latest.json"
                .to_string(),
        ]);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0], "https://mirror.example/latest.json");

        let defaults = normalize_endpoints_list(vec![]);
        assert_eq!(defaults.len(), 2);
        assert!(defaults[1].contains("github.com/HuJunRong1210/CueSQL"));

        assert!(is_transient_network_error("operation timed out"));
        assert!(is_transient_network_error("Connection reset by peer"));
        assert!(!is_transient_network_error("signature verification failed"));
    }

    #[test]
    fn test_format_pub_date_and_percent() {
        assert_eq!(format_pub_date("2026-12-04T13:35:00Z"), "2026-12-04");
        assert_eq!(format_pub_date("2026-12-04 13:35:00 +00:00"), "2026-12-04");
        assert_eq!(calc_percent(50, Some(100)), 50.0);
        assert_eq!(calc_percent(150, Some(100)), 100.0);
        assert_eq!(calc_percent(50, None), 0.0);
    }
}
