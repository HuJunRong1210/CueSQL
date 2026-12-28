use crate::db_manager::safety::load_stored_connections;
use crate::db_manager::DbManagerState;
use crate::settings::SettingsState;
use crate::transfer::sql_split::utf8_valid_prefix_len;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, State};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static NEXT_SESSION_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MysqlCliDetectResult {
    pub found: bool,
    pub path: String,
    pub version: String,
    pub message: String,
    pub source: String, // "custom" | "path" | "common" | "none"
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlCmdSessionInfo {
    pub session_id: String,
    pub connection_id: String,
    pub connection_name: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub database: Option<String>,
    pub cli_path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlCmdOutputEvent {
    pub session_id: String,
    pub stream: String, // "stdout" | "stderr"
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlCmdExitEvent {
    pub session_id: String,
    pub code: Option<i32>,
    pub reason: String,
}

struct SqlCmdSessionHandle {
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    child: Arc<Mutex<Option<Child>>>,
    closed_by_user: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct SqlCmdState {
    sessions: Arc<Mutex<HashMap<String, SqlCmdSessionHandle>>>,
}

impl SqlCmdState {
    pub fn close_all_sync(&self) {
        for h in drain_all_sessions(&self.sessions) {
            terminate_session_handle(&h);
        }
    }
}

fn drain_all_sessions(
    sessions: &Mutex<HashMap<String, SqlCmdSessionHandle>>,
) -> Vec<SqlCmdSessionHandle> {
    sessions
        .lock()
        .ok()
        .map(|mut map| map.drain().map(|(_, v)| v).collect())
        .unwrap_or_default()
}

fn terminate_session_handle(handle: &SqlCmdSessionHandle) {
    handle.closed_by_user.store(true, Ordering::SeqCst);
    if let Ok(mut stdin_guard) = handle.stdin.lock() {
        let _ = stdin_guard.take();
    }
    if let Ok(mut child_guard) = handle.child.lock() {
        if let Some(mut child) = child_guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

pub fn normalize_cli_path_input(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        trimmed[1..trimmed.len() - 1].trim().to_string()
    } else {
        trimmed.to_string()
    }
}

fn canonicalize_cli_path(path: &Path) -> PathBuf {
    dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn configure_hidden_command(cmd: &mut Command) {
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = cmd;
    }
}

pub fn probe_mysql_version(exe_path: &Path) -> Result<String, String> {
    if !exe_path.is_file() {
        return Err(format!("文件不存在或不是可执行文件：{}", exe_path.display()));
    }
    let mut cmd = Command::new(exe_path);
    cmd.arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_hidden_command(&mut cmd);

    let output = cmd
        .output()
        .map_err(|e| format!("无法执行 `{}`：{}", exe_path.display(), e))?;
    let stdout_text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr_text = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let first_line = stdout_text
        .lines()
        .chain(stderr_text.lines())
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("")
        .to_string();

    if output.status.success() {
        Ok(if first_line.is_empty() {
            "MySQL 客户端可用".to_string()
        } else {
            first_line
        })
    } else {
        Err(if first_line.is_empty() {
            format!(
                "执行 `--version` 退出码异常（{:?}）",
                output.status.code()
            )
        } else {
            first_line
        })
    }
}

fn find_in_system_path() -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();

    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("where");
        cmd.arg("mysql")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        configure_hidden_command(&mut cmd);

        if let Ok(output) = cmd.output() {
            if output.status.success() {
                let text = String::from_utf8_lossy(&output.stdout);
                for line in text.lines() {
                    let p = line.trim();
                    if p.is_empty() {
                        continue;
                    }
                    let cand = canonicalize_cli_path(Path::new(p));
                    if cand.is_file() {
                        let key = cand.to_string_lossy().to_ascii_lowercase();
                        if seen.insert(key) {
                            out.push(cand);
                        }
                    }
                }
            }
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Some(path_var) = std::env::var_os("PATH") {
            for bin_name in ["mysql", "mariadb"] {
                for dir in std::env::split_paths(&path_var) {
                    let candidate = dir.join(bin_name);
                    if !candidate.is_file() {
                        continue;
                    }
                    let is_exec = std::fs::metadata(&candidate)
                        .map(|m| m.permissions().mode() & 0o111 != 0)
                        .unwrap_or(false);
                    if !is_exec {
                        continue;
                    }
                    let cand = canonicalize_cli_path(&candidate);
                    let key = cand.to_string_lossy().into_owned();
                    if seen.insert(key) {
                        out.push(cand);
                    }
                }
            }
        }
    }

    out
}

pub fn collect_common_mysql_cli_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();

    let mut push_unique = |p: PathBuf| {
        let key = p.to_string_lossy().to_ascii_lowercase();
        if seen.insert(key) {
            out.push(p);
        }
    };

    #[cfg(target_os = "windows")]
    {
        let direct = [
            r"C:\mysql\bin\mysql.exe",
            r"D:\mysql\bin\mysql.exe",
            r"C:\xampp\mysql\bin\mysql.exe",
            r"D:\xampp\mysql\bin\mysql.exe",
        ];
        for raw in direct {
            push_unique(PathBuf::from(raw));
        }

        let parent_roots = [
            r"C:\Program Files\MySQL",
            r"C:\Program Files (x86)\MySQL",
            r"D:\Program Files\MySQL",
            r"C:\MySQL",
            r"D:\MySQL",
            r"C:\laragon\bin\mysql",
            r"C:\phpstudy_pro\Extensions",
            r"D:\phpstudy_pro\Extensions",
        ];
        for root in parent_roots {
            let root_path = Path::new(root);
            if !root_path.is_dir() {
                continue;
            }
            if let Ok(entries) = std::fs::read_dir(root_path) {
                let mut subdirs: Vec<PathBuf> = entries
                    .flatten()
                    .map(|e| e.path())
                    .filter(|p| p.is_dir())
                    .collect();
                // 优先尝试高版本目录（如 MySQL Server 8.4 / 8.0）
                subdirs.sort_by(|a, b| b.file_name().cmp(&a.file_name()));
                for sub in subdirs {
                    push_unique(sub.join("bin").join("mysql.exe"));
                }
            }
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        let direct = [
            "/usr/bin/mysql",
            "/usr/local/bin/mysql",
            "/usr/bin/mariadb",
            "/usr/local/bin/mariadb",
            "/opt/homebrew/bin/mysql",
            "/opt/homebrew/opt/mysql-client/bin/mysql",
            "/usr/local/mysql/bin/mysql",
        ];
        for raw in direct {
            push_unique(PathBuf::from(raw));
        }
    }

    out
}

pub fn detect_mysql_cli_with_candidates<F>(
    custom_path: Option<&str>,
    saved_path: &str,
    path_candidates: &[PathBuf],
    common_candidates: &[PathBuf],
    probe_fn: F,
) -> MysqlCliDetectResult
where
    F: Fn(&Path) -> Result<String, String>,
{
    let custom_clean = custom_path
        .map(normalize_cli_path_input)
        .filter(|s| !s.is_empty());
    let saved_clean = Some(normalize_cli_path_input(saved_path)).filter(|s| !s.is_empty());
    let explicit = custom_clean.or(saved_clean);

    if let Some(raw_path) = explicit {
        let norm = canonicalize_cli_path(Path::new(&raw_path));
        let norm_str = norm.to_string_lossy().into_owned();
        if !norm.is_file() {
            return MysqlCliDetectResult {
                found: false,
                path: norm_str.clone(),
                version: String::new(),
                message: format!("指定的 mysql 客户端不存在：{}", norm_str),
                source: "custom".to_string(),
            };
        }
        return match probe_fn(&norm) {
            Ok(ver) => MysqlCliDetectResult {
                found: true,
                path: norm_str,
                version: ver.clone(),
                message: format!("已验证自定义路径：{}", ver),
                source: "custom".to_string(),
            },
            Err(err) => MysqlCliDetectResult {
                found: false,
                path: norm_str,
                version: String::new(),
                message: format!("自定义路径校验失败：{}", err),
                source: "custom".to_string(),
            },
        };
    }

    for cand in path_candidates {
        let norm = canonicalize_cli_path(cand);
        if norm.is_file() {
            if let Ok(ver) = probe_fn(&norm) {
                return MysqlCliDetectResult {
                    found: true,
                    path: norm.to_string_lossy().into_owned(),
                    version: ver.clone(),
                    message: format!("已在系统 PATH 中检测到：{}", ver),
                    source: "path".to_string(),
                };
            }
        }
    }

    for cand in common_candidates {
        let norm = canonicalize_cli_path(cand);
        if norm.is_file() {
            if let Ok(ver) = probe_fn(&norm) {
                return MysqlCliDetectResult {
                    found: true,
                    path: norm.to_string_lossy().into_owned(),
                    version: ver.clone(),
                    message: format!("已在常见目录检测到：{}", ver),
                    source: "common".to_string(),
                };
            }
        }
    }

    MysqlCliDetectResult {
        found: false,
        path: String::new(),
        version: String::new(),
        message: if cfg!(target_os = "windows") {
            "未在系统 PATH 或常见安装目录中找到 mysql.exe。请在设置中心浏览或填写 MySQL 安装目录下的 bin\\mysql.exe。".to_string()
        } else {
            "未在系统 PATH 或常见目录中找到 mysql / mariadb 客户端。请安装 mysql 或 mariadb-clients，或在设置中心手动指定路径（如 /usr/bin/mysql）。".to_string()
        },
        source: "none".to_string(),
    }
}

pub fn detect_mysql_cli_sync(custom_path: Option<&str>, saved_path: &str) -> MysqlCliDetectResult {
    let custom_clean = custom_path
        .map(normalize_cli_path_input)
        .filter(|s| !s.is_empty());
    let saved_clean = Some(normalize_cli_path_input(saved_path)).filter(|s| !s.is_empty());
    if custom_clean.is_some() || saved_clean.is_some() {
        return detect_mysql_cli_with_candidates(
            custom_path,
            saved_path,
            &[],
            &[],
            probe_mysql_version,
        );
    }

    let path_candidates = find_in_system_path();
    let common_candidates = collect_common_mysql_cli_candidates();
    detect_mysql_cli_with_candidates(
        None,
        "",
        &path_candidates,
        &common_candidates,
        probe_mysql_version,
    )
}

#[cfg(test)]
pub fn build_mysql_cli_args(
    host: &str,
    port: u16,
    user: &str,
    database: Option<&str>,
) -> Vec<String> {
    build_mysql_cli_args_with_options(host, port, user, database, false)
}

pub fn build_mysql_cli_args_with_options(
    host: &str,
    port: u16,
    user: &str,
    database: Option<&str>,
    allow_local_infile: bool,
) -> Vec<String> {
    let mut args = vec![
        "-h".to_string(),
        host.to_string(),
        "-P".to_string(),
        port.to_string(),
        "-u".to_string(),
        user.to_string(),
        "--table".to_string(),
        "--unbuffered".to_string(),
        "--force".to_string(),
        "--default-character-set=utf8mb4".to_string(),
    ];
    if allow_local_infile {
        args.push("--local-infile=1".to_string());
    }
    if let Some(db) = database.map(str::trim).filter(|s| !s.is_empty()) {
        args.push(db.to_string());
    }
    args
}

pub fn split_utf8_stream_chunk(carry: &mut Vec<u8>, incoming: &[u8]) -> String {
    if !incoming.is_empty() {
        carry.extend_from_slice(incoming);
    }
    let mut out = String::new();
    while !carry.is_empty() {
        let valid_len = utf8_valid_prefix_len(carry);
        if valid_len > 0 {
            if let Ok(valid_str) = std::str::from_utf8(&carry[..valid_len]) {
                out.push_str(valid_str);
            }
            carry.drain(..valid_len);
            continue;
        }
        match std::str::from_utf8(carry) {
            Ok(valid_str) => {
                out.push_str(valid_str);
                carry.clear();
            }
            Err(e) => {
                if let Some(bad_len) = e.error_len() {
                    let take = bad_len.max(1).min(carry.len());
                    out.push_str(&String::from_utf8_lossy(&carry[..take]));
                    carry.drain(..take);
                } else {
                    break;
                }
            }
        }
    }
    out
}

pub fn flush_utf8_stream_tail(carry: &mut Vec<u8>) -> String {
    if carry.is_empty() {
        return String::new();
    }
    let text = String::from_utf8_lossy(carry).into_owned();
    carry.clear();
    text
}

fn spawn_stream_reader<R: Read + Send + 'static>(
    app: AppHandle,
    session_id: String,
    stream_name: &'static str,
    mut reader: R,
    notify_exit: Option<(
        Arc<Mutex<HashMap<String, SqlCmdSessionHandle>>>,
        Arc<Mutex<Option<Child>>>,
        Arc<AtomicBool>,
    )>,
) {
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        let mut carry = Vec::new();
        loop {
            match reader.read(&mut buf) {
                Ok(0) => {
                    let tail = flush_utf8_stream_tail(&mut carry);
                    if !tail.is_empty() {
                        let _ = app.emit(
                            "sqlcmd://output",
                            SqlCmdOutputEvent {
                                session_id: session_id.clone(),
                                stream: stream_name.to_string(),
                                text: tail,
                            },
                        );
                    }
                    break;
                }
                Ok(n) => {
                    let text = split_utf8_stream_chunk(&mut carry, &buf[..n]);
                    if !text.is_empty() {
                        let _ = app.emit(
                            "sqlcmd://output",
                            SqlCmdOutputEvent {
                                session_id: session_id.clone(),
                                stream: stream_name.to_string(),
                                text,
                            },
                        );
                    }
                }
                Err(_) => {
                    let tail = flush_utf8_stream_tail(&mut carry);
                    if !tail.is_empty() {
                        let _ = app.emit(
                            "sqlcmd://output",
                            SqlCmdOutputEvent {
                                session_id: session_id.clone(),
                                stream: stream_name.to_string(),
                                text: tail,
                            },
                        );
                    }
                    break;
                }
            }
        }

        if let Some((sessions, child_arc, closed_by_user)) = notify_exit {
            let mut exit_code = None;
            if let Ok(mut child_guard) = child_arc.lock() {
                if let Some(mut child) = child_guard.take() {
                    if let Ok(status) = child.wait() {
                        exit_code = status.code();
                    }
                }
            }
            if let Ok(mut map) = sessions.lock() {
                map.remove(&session_id);
            }
            let by_user = closed_by_user.load(Ordering::SeqCst);
            let reason = if by_user {
                "会话已关闭".to_string()
            } else {
                match exit_code {
                    Some(0) => "SQL CMD 会话已退出".to_string(),
                    Some(c) => format!("SQL CMD 进程已退出（退出码 {}）", c),
                    None => "SQL CMD 进程已结束".to_string(),
                }
            };
            let _ = app.emit(
                "sqlcmd://exit",
                SqlCmdExitEvent {
                    session_id,
                    code: exit_code,
                    reason,
                },
            );
        }
    });
}

#[tauri::command]
pub async fn start_sqlcmd_session(
    app: AppHandle,
    db_state: State<'_, DbManagerState>,
    settings_state: State<'_, SettingsState>,
    sqlcmd_state: State<'_, SqlCmdState>,
    database: Option<String>,
) -> Result<SqlCmdSessionInfo, String> {
    let active_info = db_state
        .runtime_meta
        .read()
        .await
        .as_ref()
        .map(|m| m.info.clone())
        .ok_or_else(|| "当前未连接 MySQL，请先建立数据库连接后再打开 SQL CMD".to_string())?;

    let list = load_stored_connections(&db_state.paths)?;
    let profile = list
        .into_iter()
        .find(|c| c.id == active_info.id)
        .ok_or_else(|| "未找到当前活跃连接的凭证配置".to_string())?;
    let password = if profile.encrypted_password.is_empty() {
        String::new()
    } else {
        db_state.crypto.decrypt(&profile.encrypted_password)?
    };

    let conn_cfg = settings_state.get_snapshot().await.connection;
    let saved_cli_path = conn_cfg.mysql_cli_path;
    let allow_local_infile = conn_cfg.allow_local_infile || profile.allow_local_infile;

    let detect = tokio::task::spawn_blocking(move || detect_mysql_cli_sync(None, &saved_cli_path))
        .await
        .map_err(|e| format!("探测 mysql 客户端失败：{}", e))?;

    if !detect.found {
        return Err(detect.message);
    }

    let target_db = database
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| active_info.database.clone());

    let args = build_mysql_cli_args_with_options(
        &active_info.host,
        active_info.port,
        &active_info.user,
        target_db.as_deref(),
        allow_local_infile,
    );

    let mut cmd = Command::new(&detect.path);
    cmd.args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if password.is_empty() {
        cmd.env_remove("MYSQL_PWD");
    } else {
        cmd.env("MYSQL_PWD", &password);
    }
    configure_hidden_command(&mut cmd);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 mysql 客户端失败（{}）：{}", detect.path, e))?;

    let child_stdin = child
        .stdin
        .take()
        .ok_or_else(|| "无法获取 mysql 标准输入管道".to_string())?;
    let child_stdout = child
        .stdout
        .take()
        .ok_or_else(|| "无法获取 mysql 标准输出管道".to_string())?;
    let child_stderr = child
        .stderr
        .take()
        .ok_or_else(|| "无法获取 mysql 错误输出管道".to_string())?;

    let seq = NEXT_SESSION_SEQ.fetch_add(1, Ordering::SeqCst);
    let session_id = format!("sqlcmd_{}", seq);

    let stdin_arc = Arc::new(Mutex::new(Some(child_stdin)));
    let child_arc = Arc::new(Mutex::new(Some(child)));
    let closed_by_user = Arc::new(AtomicBool::new(false));

    if let Ok(mut map) = sqlcmd_state.sessions.lock() {
        map.insert(
            session_id.clone(),
            SqlCmdSessionHandle {
                stdin: stdin_arc,
                child: child_arc.clone(),
                closed_by_user: closed_by_user.clone(),
            },
        );
    }

    spawn_stream_reader(
        app.clone(),
        session_id.clone(),
        "stderr",
        child_stderr,
        None,
    );
    spawn_stream_reader(
        app,
        session_id.clone(),
        "stdout",
        child_stdout,
        Some((
            sqlcmd_state.sessions.clone(),
            child_arc,
            closed_by_user,
        )),
    );

    Ok(SqlCmdSessionInfo {
        session_id,
        connection_id: active_info.id,
        connection_name: active_info.name,
        host: active_info.host,
        port: active_info.port,
        user: active_info.user,
        database: target_db,
        cli_path: detect.path,
    })
}

#[tauri::command]
pub async fn send_sqlcmd_input(
    sqlcmd_state: State<'_, SqlCmdState>,
    session_id: String,
    input: String,
) -> Result<(), String> {
    let stdin_arc = sqlcmd_state
        .sessions
        .lock()
        .map_err(|_| "会话状态锁不可用".to_string())?
        .get(&session_id)
        .map(|h| h.stdin.clone())
        .ok_or_else(|| "SQL CMD 会话已关闭或不存在，请先重启会话".to_string())?;

    tokio::task::spawn_blocking(move || {
        let mut guard = stdin_arc
            .lock()
            .map_err(|_| "写入通道忙，请重试".to_string())?;
        let stdin = guard
            .as_mut()
            .ok_or_else(|| "SQL CMD 输入通道已关闭，请重启会话".to_string())?;
        let normalized = input.replace("\r\n", "\n");
        stdin
            .write_all(normalized.as_bytes())
            .map_err(|e| format!("写入 SQL CMD 失败：{}", e))?;
        if !normalized.ends_with('\n') {
            stdin
                .write_all(b"\n")
                .map_err(|e| format!("写入换行失败：{}", e))?;
        }
        stdin
            .flush()
            .map_err(|e| format!("刷新 SQL CMD 缓冲失败：{}", e))?;
        Ok::<(), String>(())
    })
    .await
    .map_err(|e| format!("发送命令失败：{}", e))?
}

#[tauri::command]
pub async fn close_sqlcmd_session(
    sqlcmd_state: State<'_, SqlCmdState>,
    session_id: String,
) -> Result<(), String> {
    let sessions = sqlcmd_state.sessions.clone();
    tokio::task::spawn_blocking(move || {
        let handle = sessions.lock().ok().and_then(|mut map| map.remove(&session_id));
        if let Some(h) = handle {
            terminate_session_handle(&h);
        }
    })
    .await
    .map_err(|e| format!("关闭 SQL CMD 会话失败：{}", e))?;
    Ok(())
}

#[tauri::command]
pub async fn close_all_sqlcmd_sessions(
    sqlcmd_state: State<'_, SqlCmdState>,
) -> Result<(), String> {
    let sessions = sqlcmd_state.sessions.clone();
    tokio::task::spawn_blocking(move || {
        for h in drain_all_sessions(&sessions) {
            terminate_session_handle(&h);
        }
    })
    .await
    .map_err(|e| format!("回收全部 SQL CMD 会话失败：{}", e))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("cuesql_sqlcmd_test_{}_{}", tag, nanos))
    }

    #[test]
    fn test_build_mysql_cli_args_excludes_password_and_sets_flags() {
        let args = build_mysql_cli_args("127.0.0.1", 3307, "dev_user", Some("shop_db"));
        assert_eq!(
            args,
            vec![
                "-h",
                "127.0.0.1",
                "-P",
                "3307",
                "-u",
                "dev_user",
                "--table",
                "--unbuffered",
                "--force",
                "--default-character-set=utf8mb4",
                "shop_db",
            ]
        );
        assert!(!args.iter().any(|a| a.starts_with("-p") || a.contains("MYSQL_PWD")));

        let no_db = build_mysql_cli_args("localhost", 3306, "root", Some("   "));
        assert_eq!(no_db.len(), 10);
    }

    #[test]
    fn test_utf8_stream_chunk_handles_split_multibyte_chinese_safely() {
        let msg = "查询成功：测试中文与表情🎉";
        let bytes = msg.as_bytes();
        let mut carry = Vec::new();
        // 在多字节汉字与 emoji 中间截断喂入
        let p1 = split_utf8_stream_chunk(&mut carry, &bytes[..7]);
        let p2 = split_utf8_stream_chunk(&mut carry, &bytes[7..17]);
        let p3 = split_utf8_stream_chunk(&mut carry, &bytes[17..]);
        let tail = flush_utf8_stream_tail(&mut carry);
        assert_eq!(format!("{}{}{}{}", p1, p2, p3, tail), msg);
        assert!(!p1.contains('\u{FFFD}'));
        assert!(!p2.contains('\u{FFFD}'));
        assert!(!p3.contains('\u{FFFD}'));
    }

    #[test]
    fn test_detect_mysql_cli_priority_and_unicode_path() {
        let root = temp_dir("中文路径");
        let custom_dir = root.join("自定义 目录");
        let path_dir = root.join("path_bin");
        let common_dir = root.join("common_bin");
        fs::create_dir_all(&custom_dir).unwrap();
        fs::create_dir_all(&path_dir).unwrap();
        fs::create_dir_all(&common_dir).unwrap();

        let custom_exe = custom_dir.join("mysql.exe");
        let path_exe = path_dir.join("mysql.exe");
        let common_exe = common_dir.join("mysql.exe");
        fs::write(&custom_exe, b"stub").unwrap();
        fs::write(&path_exe, b"stub").unwrap();
        fs::write(&common_exe, b"stub").unwrap();

        let mock_probe = |p: &Path| -> Result<String, String> {
            Ok(format!("mysql Ver 8.0.36 ({})", p.file_name().unwrap().to_string_lossy()))
        };

        // 1. 传入自定义路径（含中文/空格与外层引号）优先命中并剥离引号
        let quoted_custom = format!("\"{}\"", custom_exe.display());
        let res_custom = detect_mysql_cli_with_candidates(
            Some(&quoted_custom),
            "",
            std::slice::from_ref(&path_exe),
            std::slice::from_ref(&common_exe),
            mock_probe,
        );
        assert!(res_custom.found);
        assert_eq!(res_custom.source, "custom");
        assert!(res_custom.path.contains("自定义 目录"));

        // 2. 自定义留空时按 PATH -> 常见目录优先级命中
        let res_path = detect_mysql_cli_with_candidates(
            None,
            "",
            std::slice::from_ref(&path_exe),
            std::slice::from_ref(&common_exe),
            mock_probe,
        );
        assert!(res_path.found);
        assert_eq!(res_path.source, "path");

        let res_common = detect_mysql_cli_with_candidates(
            None,
            "",
            &[],
            std::slice::from_ref(&common_exe),
            mock_probe,
        );
        assert!(res_common.found);
        assert_eq!(res_common.source, "common");

        // 3. 自定义路径不存在时明确返回失败而不回退误导
        let missing = root.join("missing_mysql.exe");
        let res_missing = detect_mysql_cli_with_candidates(
            Some(&missing.to_string_lossy()),
            "",
            std::slice::from_ref(&path_exe),
            &[],
            mock_probe,
        );
        assert!(!res_missing.found);
        assert_eq!(res_missing.source, "custom");

        let _ = fs::remove_dir_all(&root);
    }
}
