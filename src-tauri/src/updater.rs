use crate::paths::{atomic_write_bytes, AppPaths};
use crate::settings::SettingsState;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};
use tokio::sync::Mutex;

const CONNECT_TIMEOUT_SECS: u64 = 5;
const CHECK_REQUEST_TIMEOUT_SECS: u64 = 12;
const DOWNLOAD_REQUEST_TIMEOUT_SECS: u64 = 180;
const MIN_INSTALLER_BYTES: u64 = 1_048_576; // 1 MB

pub const OFFICIAL_LATEST_JSON_URL: &str =
    "https://github.com/HuJunRong1210/CueSQL/releases/latest/download/latest.json";
pub const OFFICIAL_RELEASES_API_URL: &str =
    "https://api.github.com/repos/HuJunRong1210/CueSQL/releases/latest";

pub const BUILTIN_GITHUB_MIRRORS: &[&str] = &[
    "https://ghfast.top",
    "https://gh-proxy.com",
    "https://mirror.ghproxy.com",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateChannelCandidate {
    pub name: String,
    pub url: String,
    pub is_api: bool,
}

#[derive(Debug, Clone)]
pub struct PendingInstall {
    pub installer_path: PathBuf,
}

#[derive(Debug, Clone)]
pub struct CheckedReleaseInfo {
    pub version: String,
    pub notes: Option<String>,
    pub pub_date: Option<String>,
    pub download_url: String,
    pub channel: String,
}

#[derive(Default)]
pub struct UpdaterState {
    pub checked_release: Mutex<Option<CheckedReleaseInfo>>,
    pub pending_install: Mutex<Option<PendingInstall>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateCheckResult {
    pub has_update: bool,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub release_notes: Option<String>,
    pub pub_date: Option<String>,
    pub channel: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateProgressPayload {
    pub downloaded: u64,
    pub total: Option<u64>,
    pub percent: f64,
    pub channel: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateInstallResult {
    pub status: String,
    pub version: String,
    pub channel: Option<String>,
    pub installer_path: Option<String>,
}

#[derive(Debug, Deserialize)]
struct LatestJsonManifest {
    version: String,
    #[serde(default)]
    notes: Option<String>,
    #[serde(default)]
    pub_date: Option<String>,
    #[serde(default)]
    platforms: HashMap<String, LatestJsonPlatform>,
}

#[derive(Debug, Deserialize)]
struct LatestJsonPlatform {
    url: String,
}

#[derive(Debug, Deserialize)]
struct GithubReleaseApiResponse {
    tag_name: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    assets: Vec<GithubReleaseAsset>,
}

#[derive(Debug, Deserialize)]
struct GithubReleaseAsset {
    name: String,
    browser_download_url: String,
}

pub fn normalize_mirror_prefix(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"').trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_whitespace) {
        return String::new();
    }
    let with_scheme = if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
        trimmed.to_string()
    } else {
        format!("https://{}", trimmed)
    };
    with_scheme.trim_end_matches('/').to_string()
}

pub fn canonicalize_github_download_url(raw_url: &str) -> String {
    let trimmed = raw_url.trim();
    if let Some(idx) = trimmed.find("https://github.com/") {
        return trimmed[idx..].to_string();
    }
    if let Some(idx) = trimmed.find("http://github.com/") {
        return trimmed[idx..].to_string();
    }
    trimmed.to_string()
}

pub fn join_mirror_url(mirror_prefix: &str, target_url: &str) -> String {
    let clean_target = canonicalize_github_download_url(target_url);
    let prefix = normalize_mirror_prefix(mirror_prefix);
    if prefix.is_empty() {
        return clean_target;
    }
    // 仅对 https://github.com/... 地址拼接加速前缀，严禁误拼 api.github.com 等非下载域名
    if !clean_target.starts_with("https://github.com/")
        && !clean_target.starts_with("http://github.com/")
    {
        return clean_target;
    }
    format!("{}/{}", prefix, clean_target.trim_start_matches('/'))
}

fn mirror_display_host(prefix: &str) -> String {
    let without_scheme = prefix
        .strip_prefix("https://")
        .or_else(|| prefix.strip_prefix("http://"))
        .unwrap_or(prefix);
    without_scheme
        .split('/')
        .next()
        .unwrap_or(without_scheme)
        .to_string()
}

fn push_unique_candidate(
    list: &mut Vec<UpdateChannelCandidate>,
    name: String,
    url: String,
    is_api: bool,
) {
    if url.is_empty() || list.iter().any(|c| c.url == url) {
        return;
    }
    list.push(UpdateChannelCandidate { name, url, is_api });
}

/// 构造版本检查通道顺序：自定义镜像 -> 官方直连 latest.json -> 内置公共镜像 -> 官方 Releases API 兜底
pub fn build_check_channels(custom_mirror: &str) -> Vec<UpdateChannelCandidate> {
    let mut channels = Vec::new();
    let norm_custom = normalize_mirror_prefix(custom_mirror);
    if !norm_custom.is_empty() {
        let host = mirror_display_host(&norm_custom);
        push_unique_candidate(
            &mut channels,
            format!("自定义镜像 ({})", host),
            join_mirror_url(&norm_custom, OFFICIAL_LATEST_JSON_URL),
            false,
        );
    }

    push_unique_candidate(
        &mut channels,
        "官方直连".to_string(),
        OFFICIAL_LATEST_JSON_URL.to_string(),
        false,
    );

    for &mirror in BUILTIN_GITHUB_MIRRORS {
        let norm_builtin = normalize_mirror_prefix(mirror);
        if norm_builtin == norm_custom {
            continue;
        }
        let host = mirror_display_host(&norm_builtin);
        push_unique_candidate(
            &mut channels,
            format!("加速通道 ({})", host),
            join_mirror_url(&norm_builtin, OFFICIAL_LATEST_JSON_URL),
            false,
        );
    }

    push_unique_candidate(
        &mut channels,
        "GitHub Releases API".to_string(),
        OFFICIAL_RELEASES_API_URL.to_string(),
        true,
    );

    channels
}

/// 构造安装包下载通道顺序：自定义镜像 -> 官方直连 -> 内置公共镜像
pub fn build_download_channels(
    target_url: &str,
    custom_mirror: &str,
) -> Vec<UpdateChannelCandidate> {
    let canonical = canonicalize_github_download_url(target_url);
    let mut channels = Vec::new();
    let norm_custom = normalize_mirror_prefix(custom_mirror);

    if !norm_custom.is_empty() {
        let host = mirror_display_host(&norm_custom);
        push_unique_candidate(
            &mut channels,
            format!("自定义镜像 ({})", host),
            join_mirror_url(&norm_custom, &canonical),
            false,
        );
    }

    push_unique_candidate(
        &mut channels,
        "官方直连".to_string(),
        canonical.clone(),
        false,
    );

    for &mirror in BUILTIN_GITHUB_MIRRORS {
        let norm_builtin = normalize_mirror_prefix(mirror);
        if norm_builtin == norm_custom {
            continue;
        }
        let host = mirror_display_host(&norm_builtin);
        push_unique_candidate(
            &mut channels,
            format!("加速通道 ({})", host),
            join_mirror_url(&norm_builtin, &canonical),
            false,
        );
    }

    channels
}

pub fn parse_semver_tuple(raw: &str) -> Option<(u64, u64, u64)> {
    let clean = raw
        .trim()
        .trim_start_matches(['v', 'V'])
        .split(['-', '+'])
        .next()?
        .trim();
    let mut parts = clean.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    Some((major, minor, patch))
}

pub fn is_newer_version(latest: &str, current: &str) -> bool {
    match (parse_semver_tuple(latest), parse_semver_tuple(current)) {
        (Some(l), Some(c)) => l > c,
        _ => false,
    }
}

pub fn format_pub_date(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 10 {
        let head = &trimmed[..10];
        if head.bytes().filter(|&b| b == b'-').count() == 2 {
            return head.to_string();
        }
    }
    trimmed.to_string()
}

pub fn calc_percent(downloaded: u64, total: Option<u64>) -> f64 {
    match total {
        Some(t) if t > 0 => ((downloaded as f64 / t as f64) * 100.0).clamp(0.0, 100.0),
        _ => 0.0,
    }
}

pub fn summarize_channel_error(raw: &str) -> String {
    let lower = raw.to_ascii_lowercase();
    if lower.contains("timed out") || lower.contains("timeout") {
        return "连接/请求超时".to_string();
    }
    if lower.contains("dns")
        || lower.contains("failed to lookup")
        || lower.contains("no such host")
        || lower.contains("resolve")
    {
        return "域名解析失败".to_string();
    }
    if lower.contains("tls")
        || lower.contains("ssl")
        || lower.contains("certificate")
        || lower.contains("handshake")
    {
        return "TLS 握手失败".to_string();
    }
    if lower.contains("connection reset")
        || lower.contains("broken pipe")
        || lower.contains("connect error")
        || lower.contains("refused")
    {
        return "连接被重置或拒绝".to_string();
    }
    if lower.contains("http 404") || lower.contains("404") {
        return "HTTP 404 未找到文件".to_string();
    }
    if lower.contains("http 403") || lower.contains("429") {
        return "HTTP 限流/拒绝访问".to_string();
    }
    if lower.contains("http 5") {
        return "远端服务器响应异常".to_string();
    }
    if lower.contains("json") || lower.contains("格式") {
        return "响应清单格式异常".to_string();
    }
    if lower.contains("体积") {
        return raw.to_string();
    }
    let short: String = raw.chars().take(64).collect();
    short
}

pub fn validate_installer_size(size_bytes: u64) -> Result<(), String> {
    if size_bytes <= MIN_INSTALLER_BYTES {
        return Err(format!(
            "安装包体积校验未通过（仅 {} 字节，需大于 1 MB），已跳过该通道",
            size_bytes
        ));
    }
    Ok(())
}

fn build_http_client(request_timeout_secs: u64) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(CONNECT_TIMEOUT_SECS))
        .timeout(Duration::from_secs(request_timeout_secs))
        .user_agent(format!("CueSQL/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("初始化网络客户端失败：{}", e))
}

fn select_platform_key() -> &'static str {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        "windows-x86_64"
    }
    #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
    {
        "windows-aarch64"
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        "linux-x86_64"
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        "linux-aarch64"
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        "darwin-aarch64"
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        "darwin-x86_64"
    }
    #[cfg(not(any(
        all(target_os = "windows", target_arch = "x86_64"),
        all(target_os = "windows", target_arch = "aarch64"),
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "x86_64"),
    )))]
    {
        "unknown"
    }
}

fn parse_latest_json_body(bytes: &[u8], channel_name: &str) -> Result<CheckedReleaseInfo, String> {
    let manifest: LatestJsonManifest =
        serde_json::from_slice(bytes).map_err(|e| format!("JSON 清单解析失败：{}", e))?;
    let plat_key = select_platform_key();
    let download_url = manifest
        .platforms
        .get(plat_key)
        .or_else(|| manifest.platforms.get("windows-x86_64"))
        .or_else(|| manifest.platforms.values().next())
        .map(|p| canonicalize_github_download_url(&p.url))
        .filter(|u| !u.is_empty())
        .ok_or_else(|| "更新清单缺少当前平台安装包下载地址".to_string())?;

    let clean_ver = manifest.version.trim().trim_start_matches(['v', 'V']).to_string();
    Ok(CheckedReleaseInfo {
        version: clean_ver,
        notes: manifest
            .notes
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        pub_date: manifest.pub_date.map(|d| format_pub_date(&d)),
        download_url,
        channel: channel_name.to_string(),
    })
}

fn parse_github_api_body(bytes: &[u8], channel_name: &str) -> Result<CheckedReleaseInfo, String> {
    let rel: GithubReleaseApiResponse =
        serde_json::from_slice(bytes).map_err(|e| format!("GitHub API JSON 解析失败：{}", e))?;
    let clean_ver = rel.tag_name.trim().trim_start_matches(['v', 'V']).to_string();

    #[cfg(target_os = "windows")]
    let asset = rel
        .assets
        .iter()
        .find(|a| a.name.to_ascii_lowercase().ends_with("-setup.exe"))
        .or_else(|| rel.assets.iter().find(|a| a.name.to_ascii_lowercase().ends_with(".exe")));
    #[cfg(target_os = "linux")]
    let asset = rel
        .assets
        .iter()
        .find(|a| a.name.ends_with(".AppImage"))
        .or_else(|| rel.assets.iter().find(|a| a.name.ends_with(".deb")))
        .or_else(|| rel.assets.first());
    #[cfg(target_os = "macos")]
    let asset = rel
        .assets
        .iter()
        .find(|a| a.name.ends_with(".dmg"))
        .or_else(|| rel.assets.first());
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    let asset = rel.assets.first();

    let download_url = asset
        .map(|a| canonicalize_github_download_url(&a.browser_download_url))
        .ok_or_else(|| "Release 资产列表中未找到安装包文件".to_string())?;

    Ok(CheckedReleaseInfo {
        version: clean_ver,
        notes: rel
            .body
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        pub_date: rel.published_at.map(|d| format_pub_date(&d)),
        download_url,
        channel: channel_name.to_string(),
    })
}

async fn check_channels_sequential(custom_mirror: &str) -> Result<CheckedReleaseInfo, String> {
    let client = build_http_client(CHECK_REQUEST_TIMEOUT_SECS)?;
    let channels = build_check_channels(custom_mirror);
    let mut errors = Vec::new();

    for ch in channels {
        let mut req = client.get(&ch.url);
        if ch.is_api {
            req = req.header("Accept", "application/vnd.github+json");
        }
        match req.send().await {
            Ok(resp) => {
                if !resp.status().is_success() {
                    errors.push(format!("• {}：HTTP {}", ch.name, resp.status().as_u16()));
                    continue;
                }
                match resp.bytes().await {
                    Ok(bytes) => {
                        let parsed = if ch.is_api {
                            parse_github_api_body(&bytes, &ch.name)
                        } else {
                            parse_latest_json_body(&bytes, &ch.name)
                        };
                        match parsed {
                            Ok(info) => return Ok(info),
                            Err(e) => {
                                errors.push(format!("• {}：{}", ch.name, summarize_channel_error(&e)));
                            }
                        }
                    }
                    Err(e) => {
                        errors.push(format!(
                            "• {}：{}",
                            ch.name,
                            summarize_channel_error(&e.to_string())
                        ));
                    }
                }
            }
            Err(e) => {
                errors.push(format!(
                    "• {}：{}",
                    ch.name,
                    summarize_channel_error(&e.to_string())
                ));
            }
        }
    }

    Err(format!(
        "所有更新检查通道均连接失败：\n{}\n\n可检查本机网络/系统代理，或在设置中心配置「GitHub 更新加速镜像」，也可以点击下方按钮前往发布页手动下载安装包覆盖更新。",
        errors.join("\n")
    ))
}

fn resolve_updates_temp_dir(paths: &AppPaths) -> Result<PathBuf, String> {
    let base = dunce::canonicalize(&paths.data_dir).unwrap_or_else(|_| paths.data_dir.clone());
    let updates_dir = base.join("updates");
    fs::create_dir_all(&updates_dir)
        .map_err(|e| format!("创建临时更新目录失败（{}）：{}", updates_dir.display(), e))?;
    Ok(dunce::canonicalize(&updates_dir).unwrap_or(updates_dir))
}

fn cleanup_stale_update_files(updates_dir: &Path) {
    if let Ok(entries) = fs::read_dir(updates_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() {
                let _ = fs::remove_file(p);
            }
        }
    }
}

fn safe_installer_filename(url: &str, version: &str) -> String {
    let raw_name = url
        .split('?')
        .next()
        .unwrap_or("")
        .rsplit('/')
        .next()
        .unwrap_or("")
        .trim();
    let cleaned: String = raw_name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        .collect();
    if cleaned.len() >= 8 && (cleaned.ends_with(".exe") || cleaned.ends_with(".AppImage") || cleaned.ends_with(".deb")) {
        cleaned
    } else if cfg!(target_os = "linux") {
        format!("CueSQL_{}_amd64.AppImage", version)
    } else {
        format!("CueSQL_{}_x64-setup.exe", version)
    }
}

#[tauri::command]
pub fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
pub async fn check_for_update(
    settings_state: State<'_, SettingsState>,
    updater_state: State<'_, UpdaterState>,
) -> Result<UpdateCheckResult, String> {
    let current_version = env!("CARGO_PKG_VERSION").to_string();
    let custom_mirror = settings_state.get_snapshot().await.update.github_mirror_url;
    let info = check_channels_sequential(&custom_mirror).await?;

    if is_newer_version(&info.version, &current_version) {
        let latest_ver = info.version.clone();
        let release_notes = info.notes.clone();
        let pub_date = info.pub_date.clone();
        let channel_name = info.channel.clone();

        let mut guard = updater_state.checked_release.lock().await;
        *guard = Some(info);

        Ok(UpdateCheckResult {
            has_update: true,
            current_version,
            latest_version: Some(latest_ver),
            release_notes,
            pub_date,
            channel: Some(channel_name),
        })
    } else {
        let mut guard = updater_state.checked_release.lock().await;
        *guard = None;
        Ok(UpdateCheckResult {
            has_update: false,
            current_version,
            latest_version: None,
            release_notes: None,
            pub_date: None,
            channel: Some(info.channel),
        })
    }
}

#[tauri::command]
pub async fn download_and_install_update(
    app: AppHandle,
    paths: State<'_, AppPaths>,
    settings_state: State<'_, SettingsState>,
    updater_state: State<'_, UpdaterState>,
) -> Result<UpdateInstallResult, String> {
    let current_version = env!("CARGO_PKG_VERSION").to_string();
    let custom_mirror = settings_state.get_snapshot().await.update.github_mirror_url;

    let cached_opt = {
        let guard = updater_state.checked_release.lock().await;
        guard.clone()
    };
    let release = match cached_opt {
        Some(r) => r,
        None => {
            let fresh = check_channels_sequential(&custom_mirror).await?;
            if !is_newer_version(&fresh.version, &current_version) {
                return Err("当前已是最新版本，无需更新。".to_string());
            }
            fresh
        }
    };

    let updates_dir = resolve_updates_temp_dir(&paths)?;
    cleanup_stale_update_files(&updates_dir);

    let file_name = safe_installer_filename(&release.download_url, &release.version);
    let final_path = updates_dir.join(&file_name);
    let part_path = updates_dir.join(format!("{}.part", file_name));

    let client = build_http_client(DOWNLOAD_REQUEST_TIMEOUT_SECS)?;
    let channels = build_download_channels(&release.download_url, &custom_mirror);
    let mut errors = Vec::new();
    let mut succeeded_channel: Option<String> = None;

    for ch in channels {
        let _ = fs::remove_file(&part_path);
        match client.get(&ch.url).send().await {
            Ok(mut resp) => {
                if !resp.status().is_success() {
                    errors.push(format!("• {}：HTTP {}", ch.name, resp.status().as_u16()));
                    continue;
                }
                let total_len = resp.content_length();
                let mut file = match fs::File::create(&part_path) {
                    Ok(f) => f,
                    Err(e) => {
                        return Err(format!("创建临时安装包失败（{}）：{}", part_path.display(), e));
                    }
                };
                let downloaded_acc = Arc::new(AtomicU64::new(0));
                let mut last_emitted = 0u64;
                let mut stream_err: Option<String> = None;

                while let Some(chunk_res) = resp.chunk().await.transpose() {
                    match chunk_res {
                        Ok(bytes) => {
                            if let Err(e) = file.write_all(&bytes) {
                                stream_err = Some(format!("写入临时文件失败：{}", e));
                                break;
                            }
                            let cur = downloaded_acc.fetch_add(bytes.len() as u64, Ordering::SeqCst)
                                + bytes.len() as u64;
                            let is_complete = total_len.map(|t| cur >= t).unwrap_or(false);
                            if cur.saturating_sub(last_emitted) >= 65_536 || last_emitted == 0 || is_complete {
                                last_emitted = cur;
                                let _ = app.emit(
                                    "updater://progress",
                                    UpdateProgressPayload {
                                        downloaded: cur,
                                        total: total_len,
                                        percent: calc_percent(cur, total_len),
                                        channel: Some(ch.name.clone()),
                                    },
                                );
                            }
                        }
                        Err(e) => {
                            stream_err = Some(summarize_channel_error(&e.to_string()));
                            break;
                        }
                    }
                }

                if let Some(err_msg) = stream_err {
                    drop(file);
                    let _ = fs::remove_file(&part_path);
                    errors.push(format!("• {}：{}", ch.name, err_msg));
                    continue;
                }

                if let Err(e) = file.sync_all() {
                    drop(file);
                    let _ = fs::remove_file(&part_path);
                    errors.push(format!("• {}：落盘校验失败（{}）", ch.name, e));
                    continue;
                }
                drop(file);

                let final_size = downloaded_acc.load(Ordering::SeqCst);
                if let Err(size_err) = validate_installer_size(final_size) {
                    let _ = fs::remove_file(&part_path);
                    errors.push(format!("• {}：{}", ch.name, size_err));
                    continue;
                }

                if let Err(e) = fs::rename(&part_path, &final_path) {
                    #[cfg(target_os = "windows")]
                    {
                        if final_path.exists() {
                            let _ = fs::remove_file(&final_path);
                            let _ = fs::rename(&part_path, &final_path);
                        } else {
                            let _ = fs::remove_file(&part_path);
                            return Err(format!("保存安装包失败（{}）：{}", final_path.display(), e));
                        }
                    }
                    #[cfg(not(target_os = "windows"))]
                    {
                        let _ = fs::remove_file(&part_path);
                        return Err(format!("保存安装包失败（{}）：{}", final_path.display(), e));
                    }
                }

                let _ = app.emit(
                    "updater://progress",
                    UpdateProgressPayload {
                        downloaded: final_size,
                        total: Some(final_size),
                        percent: 100.0,
                        channel: Some(ch.name.clone()),
                    },
                );
                succeeded_channel = Some(ch.name);
                break;
            }
            Err(e) => {
                errors.push(format!(
                    "• {}：{}",
                    ch.name,
                    summarize_channel_error(&e.to_string())
                ));
            }
        }
    }

    let channel_used = match succeeded_channel {
        Some(c) => c,
        None => {
            return Err(format!(
                "所有安装包下载通道均失败：\n{}\n\n请检查网络或配置自定义加速镜像后重试，也可手动前往 GitHub Releases 下载安装包。",
                errors.join("\n")
            ));
        }
    };

    let norm_installer = dunce::canonicalize(&final_path).unwrap_or(final_path);
    let _ = atomic_write_bytes(&updates_dir.join(".latest_version"), release.version.as_bytes());
    let installer_str = norm_installer.to_string_lossy().into_owned();

    {
        let mut pending_guard = updater_state.pending_install.lock().await;
        *pending_guard = Some(PendingInstall {
            installer_path: norm_installer,
        });
    }

    Ok(UpdateInstallResult {
        status: "ready".to_string(),
        version: release.version,
        channel: Some(channel_used),
        installer_path: Some(installer_str),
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

    if let Some(PendingInstall { installer_path, .. }) = pending {
        let meta = fs::metadata(&installer_path)
            .map_err(|e| format!("无法读取已下载安装包（{}）：{}", installer_path.display(), e))?;
        validate_installer_size(meta.len())?;

        #[cfg(target_os = "windows")]
        {
            std::process::Command::new(&installer_path)
                .spawn()
                .map_err(|e| format!("拉起安装程序失败（{}）：{}", installer_path.display(), e))?;
            app.exit(0);
            return Ok(());
        }

        #[cfg(target_os = "linux")]
        {
            let is_appimage = installer_path
                .extension()
                .and_then(|s| s.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("appimage"));
            if is_appimage {
                use std::os::unix::fs::PermissionsExt;
                if let Ok(m) = fs::metadata(&installer_path) {
                    let mut perms = m.permissions();
                    perms.set_mode(perms.mode() | 0o755);
                    let _ = fs::set_permissions(&installer_path, perms);
                }
                std::process::Command::new(&installer_path)
                    .spawn()
                    .map_err(|e| format!("启动新版本 AppImage 失败（{}）：{}", installer_path.display(), e))?;
            } else {
                std::process::Command::new("xdg-open")
                    .arg(&installer_path)
                    .spawn()
                    .map_err(|e| format!("打开安装包失败（{}）：{}", installer_path.display(), e))?;
            }
            app.exit(0);
            return Ok(());
        }

        #[cfg(target_os = "macos")]
        {
            std::process::Command::new("open")
                .arg(&installer_path)
                .spawn()
                .map_err(|e| format!("打开安装包失败（{}）：{}", installer_path.display(), e))?;
            app.exit(0);
            return Ok(());
        }
    }

    app.restart();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_mirror_prefix_normalization_and_api_guard() {
        assert_eq!(normalize_mirror_prefix("  https://ghfast.top///  "), "https://ghfast.top");
        assert_eq!(normalize_mirror_prefix("gh-proxy.com/"), "https://gh-proxy.com");
        assert_eq!(normalize_mirror_prefix(""), "");

        // 拼接无双斜杠 //
        let joined = join_mirror_url(
            "https://ghfast.top/",
            "https://github.com/HuJunRong1210/CueSQL/releases/download/v3.2.0/CueSQL_3.2.0_x64-setup.exe",
        );
        assert_eq!(
            joined,
            "https://ghfast.top/https://github.com/HuJunRong1210/CueSQL/releases/download/v3.2.0/CueSQL_3.2.0_x64-setup.exe"
        );
        assert!(!joined.contains("ghfast.top//"));

        // 剥离旧镜像壳后重新规范拼接
        let stripped = join_mirror_url(
            "https://gh-proxy.com/",
            "https://ghfast.top/https://github.com/HuJunRong1210/CueSQL/releases/latest/download/latest.json",
        );
        assert_eq!(
            stripped,
            "https://gh-proxy.com/https://github.com/HuJunRong1210/CueSQL/releases/latest/download/latest.json"
        );

        // api.github.com 严禁被镜像前缀拼接
        assert_eq!(
            join_mirror_url("https://ghfast.top/", OFFICIAL_RELEASES_API_URL),
            OFFICIAL_RELEASES_API_URL
        );
    }

    #[test]
    fn test_failover_channel_ordering_and_validation() {
        let check_custom = build_check_channels("https://my-mirror.example.com/");
        assert!(check_custom[0].url.starts_with("https://my-mirror.example.com/https://github.com/"));
        assert_eq!(check_custom[1].url, OFFICIAL_LATEST_JSON_URL);
        assert!(check_custom[2].url.starts_with("https://ghfast.top/https://github.com/"));
        assert!(check_custom[3].url.starts_with("https://gh-proxy.com/https://github.com/"));
        assert!(check_custom[4].url.starts_with("https://mirror.ghproxy.com/https://github.com/"));
        assert_eq!(check_custom.last().unwrap().url, OFFICIAL_RELEASES_API_URL);
        assert!(check_custom.last().unwrap().is_api);

        let dl_list = build_download_channels(
            "https://github.com/HuJunRong1210/CueSQL/releases/download/v3.2.0/CueSQL_3.2.0_x64-setup.exe",
            "https://ghfast.top/",
        );
        // 自定义与内置 ghfast.top 去重，自定义排首位，其次官方直连，再其余公共镜像
        assert!(dl_list[0].url.starts_with("https://ghfast.top/https://github.com/"));
        assert!(dl_list[1].url.starts_with("https://github.com/"));
        assert!(dl_list[2].url.starts_with("https://gh-proxy.com/https://github.com/"));
        assert!(dl_list[3].url.starts_with("https://mirror.ghproxy.com/https://github.com/"));
        assert_eq!(dl_list.len(), 4);

        assert!(is_newer_version("3.2.0", "3.1.0"));
        assert!(is_newer_version("v3.2.1", "3.2.0"));
        assert!(!is_newer_version("3.2.0", "3.2.0"));
        assert!(validate_installer_size(1_048_576).is_err());
        assert!(validate_installer_size(2_000_000).is_ok());
    }

    #[test]
    fn test_format_pub_date_percent_and_error_summary() {
        assert_eq!(format_pub_date("2026-12-15T13:35:00Z"), "2026-12-15");
        assert_eq!(calc_percent(50, Some(100)), 50.0);
        assert_eq!(calc_percent(150, Some(100)), 100.0);
        assert_eq!(calc_percent(50, None), 0.0);
        assert_eq!(summarize_channel_error("operation timed out"), "连接/请求超时");
        assert_eq!(summarize_channel_error("TLS handshake failed"), "TLS 握手失败");
    }
}
