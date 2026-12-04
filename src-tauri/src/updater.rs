use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::Mutex;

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

pub fn translate_updater_error(raw: &str) -> String {
    let lower = raw.to_ascii_lowercase();

    if lower.contains("timed out") || lower.contains("timeout") {
        return "检查或下载更新超时，请检查网络连接后重试。".to_string();
    }
    if lower.contains("dns")
        || lower.contains("failed to lookup")
        || lower.contains("name or service not known")
        || lower.contains("no such host")
        || lower.contains("resolve")
    {
        return "无法解析更新服务器地址（GitHub），请检查网络连接或 DNS 设置。".to_string();
    }
    if lower.contains("tls")
        || lower.contains("ssl")
        || lower.contains("certificate")
        || lower.contains("handshake")
    {
        return "连接更新服务器时安全证书（TLS）校验失败，请检查系统时间或网络代理设置。".to_string();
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
        return "无法连接更新服务器（GitHub Releases），请检查当前网络连通性或代理设置。".to_string();
    }
    if lower.contains("404") || lower.contains("not found") {
        return "暂未获取到线上版本清单（latest.json），可能尚未发布对应平台安装包。".to_string();
    }
    if lower.contains("403") || lower.contains("429") || lower.contains("rate limit") {
        return "访问 GitHub 更新接口过于频繁，请稍后再试。".to_string();
    }
    if lower.contains("500")
        || lower.contains("502")
        || lower.contains("503")
        || lower.contains("504")
    {
        return "更新服务器暂时响应异常，请稍后再试。".to_string();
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
    let updater = app
        .updater()
        .map_err(|e| translate_updater_error(&e.to_string()))?;

    let checked = updater
        .check()
        .await
        .map_err(|e| translate_updater_error(&e.to_string()))?;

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

    let update = match update_opt {
        Some(u) => u,
        None => {
            let updater = app
                .updater()
                .map_err(|e| translate_updater_error(&e.to_string()))?;
            updater
                .check()
                .await
                .map_err(|e| translate_updater_error(&e.to_string()))?
                .ok_or_else(|| "当前已是最新版本，无需更新。".to_string())?
        }
    };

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
                // 每增加 >= 64KB 或下载完成时推送一次进度，保持进度条丝滑且不阻塞事件总线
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
            // Windows 下 NSIS 更新安装器会接管重启，退出当前进程避免文件占用锁冲突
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
        let timeout = translate_updater_error("request timed out after 30s");
        assert!(timeout.contains("超时"));

        let dns = translate_updater_error("dns error: failed to lookup address information");
        assert!(dns.contains("解析") || dns.contains("DNS"));

        let offline = translate_updater_error("error sending request: network unreachable");
        assert!(offline.contains("连接更新服务器"));

        let sig = translate_updater_error("signature verification failed for minisign pubkey");
        assert!(sig.contains("签名校验失败"));

        let not_found = translate_updater_error("404 Not Found fetching latest.json");
        assert!(not_found.contains("latest.json"));

        let tls = translate_updater_error("tls handshake failed: invalid certificate");
        assert!(tls.contains("TLS"));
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
