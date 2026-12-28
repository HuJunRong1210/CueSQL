use std::fs;
use std::path::{Path, PathBuf};

/// 应用全路径管理中心（所有文件读写与缓存路径唯一出口）
#[derive(Debug, Clone)]
pub struct AppPaths {
    pub root_dir: PathBuf,
    pub data_dir: PathBuf,
    pub wv_dir: PathBuf,
    pub history_dir: PathBuf,
    pub backgrounds_dir: PathBuf,
    pub connections_file: PathBuf,
    pub settings_file: PathBuf,
    pub completion_habits_file: PathBuf,
    pub snippets_file: PathBuf,
    pub mistakes_file: PathBuf,
    pub master_key_file: PathBuf,
}

impl AppPaths {
    /// 解析安装根目录、初始化目录结构并执行启动写入权限探活
    pub fn init_and_verify() -> Result<Self, String> {
        let (root_dir, data_folder_name) = resolve_root_and_data_name()?;
        let paths = Self::build_from_root(root_dir, data_folder_name)?;
        paths.ensure_writable()?;
        paths.canonicalize_dirs()
    }

    /// 根据给定的根目录与数据目录名构造路径集合（便于单元测试复用）
    pub fn build_from_root(root_dir: PathBuf, data_folder_name: &str) -> Result<Self, String> {
        let root_dir = dunce::canonicalize(&root_dir).unwrap_or(root_dir);
        let data_dir = root_dir.join(data_folder_name);
        let wv_dir = data_dir.join("wv");
        let history_dir = data_dir.join("history");
        let backgrounds_dir = data_dir.join("backgrounds");

        Ok(Self {
            connections_file: data_dir.join("connections.json"),
            settings_file: data_dir.join("settings.json"),
            completion_habits_file: data_dir.join("completion_habits.json"),
            snippets_file: data_dir.join("snippets.json"),
            mistakes_file: data_dir.join("mistakes.json"),
            master_key_file: data_dir.join(".master.key"),
            root_dir,
            data_dir,
            wv_dir,
            history_dir,
            backgrounds_dir,
        })
    }

    /// 确保 data/、data/wv/、data/history/、data/backgrounds/ 存在并通过 .perm_check 写入探活
    pub fn ensure_writable(&self) -> Result<(), String> {
        for dir in [
            &self.data_dir,
            &self.wv_dir,
            &self.history_dir,
            &self.backgrounds_dir,
        ] {
            fs::create_dir_all(dir).map_err(|e| {
                if cfg!(target_os = "windows") {
                    format!(
                        "无法创建数据目录（{}）：{}。\n请将 CueSQL 文件夹移动到具有读写权限的目录（如桌面或 D:\\Tools\\CueSQL）后重试。",
                        dir.display(),
                        e
                    )
                } else {
                    format!(
                        "无法创建数据目录（{}）：{}。\n请检查当前用户对该目录或 XDG_DATA_HOME（默认 ~/.local/share/cuesql）的读写权限后重试。",
                        dir.display(),
                        e
                    )
                }
            })?;
        }

        let probe_file = self.data_dir.join(".perm_check");
        fs::write(&probe_file, b"cuesql_perm_check").map_err(|e| {
            if cfg!(target_os = "windows") {
                format!(
                    "当前目录没有写入权限（{}）：{}。\n请勿将 CueSQL 放在只读位置或 C:\\Program Files 下，请移动至可写目录后再启动。",
                    self.data_dir.display(),
                    e
                )
            } else {
                format!(
                    "当前目录没有写入权限（{}）：{}。\n请确认该目录可写，或通过 XDG_DATA_HOME 指定可写的数据目录后再启动。",
                    self.data_dir.display(),
                    e
                )
            }
        })?;
        let _ = fs::remove_file(&probe_file);
        Ok(())
    }

    /// 剥离 Windows \\?\ 前缀，防止 WebView2 初始化白屏
    fn canonicalize_dirs(mut self) -> Result<Self, String> {
        self.root_dir = strip_unc(&self.root_dir);
        self.data_dir = strip_unc(&self.data_dir);
        self.wv_dir = strip_unc(&self.wv_dir);
        self.history_dir = strip_unc(&self.history_dir);
        self.backgrounds_dir = strip_unc(&self.backgrounds_dir);
        self.connections_file = self.data_dir.join("connections.json");
        self.settings_file = self.data_dir.join("settings.json");
        self.completion_habits_file = self.data_dir.join("completion_habits.json");
        self.snippets_file = self.data_dir.join("snippets.json");
        self.mistakes_file = self.data_dir.join("mistakes.json");
        self.master_key_file = self.data_dir.join(".master.key");
        Ok(self)
    }

    pub fn wv_dir(&self) -> &Path {
        &self.wv_dir
    }
}

fn strip_unc(path: &Path) -> PathBuf {
    dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// 原子写入：同目录写入 `.tmp.<pid>` → `sync_all()` 落盘 → `rename` 替换，防止断电/崩溃损坏 JSON 或历史文件
pub fn atomic_write_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let parent = path
        .parent()
        .ok_or_else(|| format!("无效的目标路径（缺少父目录）：{}", path.display()))?;
    if !parent.exists() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("创建目标目录失败（{}）：{}", parent.display(), e))?;
    }
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("data");
    let tmp_path = parent.join(format!(".{}.tmp.{}", file_name, std::process::id()));
    let write_res = (|| -> std::io::Result<()> {
        let mut f = fs::File::create(&tmp_path)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("写入临时文件失败（{}）：{}", tmp_path.display(), e));
    }
    if let Err(e) = fs::rename(&tmp_path, path) {
        #[cfg(target_os = "windows")]
        {
            if path.exists() {
                let _ = fs::remove_file(path);
                if fs::rename(&tmp_path, path).is_ok() {
                    return Ok(());
                }
            }
        }
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("原子替换文件失败（{}）：{}", path.display(), e));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn is_dir_writable(dir: &Path) -> bool {
    let probe = dir.join(format!(".cuesql_write_probe_{}", std::process::id()));
    if fs::write(&probe, b"ok").is_ok() {
        let _ = fs::remove_file(&probe);
        true
    } else {
        false
    }
}

#[cfg(target_os = "linux")]
fn resolve_linux_xdg_from_env(
    xdg_data_home: Option<&std::ffi::OsStr>,
    home: Option<&std::ffi::OsStr>,
) -> Option<(PathBuf, &'static str)> {
    if let Some(xdg) = xdg_data_home.filter(|v| !v.is_empty()) {
        return Some((PathBuf::from(xdg), "cuesql"));
    }
    if let Some(h) = home.filter(|v| !v.is_empty()) {
        return Some((PathBuf::from(h).join(".local").join("share"), "cuesql"));
    }
    None
}

fn resolve_root_and_data_name() -> Result<(PathBuf, &'static str), String> {
    // Linux AppImage 优先：取 .AppImage 文件所在目录并创建 CueSQL_data/，避开 /tmp/.mount_* 只读挂载点
    if let Some(appimage_val) = std::env::var_os("APPIMAGE") {
        if !appimage_val.is_empty() {
            let appimage_path = PathBuf::from(appimage_val);
            if let Some(parent) = appimage_path.parent() {
                return Ok((parent.to_path_buf(), "CueSQL_data"));
            }
        }
    }

    // 开发调试阶段（cargo tauri dev）定位至仓库根目录，Release 构建严格定位至主程序同级目录
    #[cfg(debug_assertions)]
    {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        if let Some(repo_root) = manifest_dir.parent() {
            return Ok((repo_root.to_path_buf(), "data"));
        }
    }

    let exe_path = std::env::current_exe()
        .map_err(|e| format!("无法获取主程序可执行文件路径：{}", e))?;
    let exe_dir = exe_path
        .parent()
        .ok_or_else(|| "无法解析主程序所在父目录".to_string())?;

    // Linux 系统级安装（如 .deb -> /usr/bin）时程序目录只读，自动回退到 XDG 数据目录
    #[cfg(target_os = "linux")]
    {
        if !is_dir_writable(exe_dir) {
            if let Some(xdg) = resolve_linux_xdg_from_env(
                std::env::var_os("XDG_DATA_HOME").as_deref(),
                std::env::var_os("HOME").as_deref(),
            ) {
                return Ok(xdg);
            }
        }
    }

    Ok((exe_dir.to_path_buf(), "data"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_test_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("cuesql_paths_test_{}_{}", tag, nanos))
    }

    #[test]
    fn test_paths_init_and_strip_unc() {
        let root = temp_test_dir("init");
        fs::create_dir_all(&root).unwrap();

        let paths = AppPaths::build_from_root(root.clone(), "data")
            .unwrap()
            .ensure_writable_and_canon();
        assert!(paths.is_ok());
        let paths = paths.unwrap();

        assert!(paths.data_dir.ends_with("data"));
        assert!(paths.wv_dir.ends_with("wv"));
        assert!(paths.history_dir.ends_with("history"));
        assert!(paths.backgrounds_dir.ends_with("backgrounds"));
        assert!(paths.data_dir.exists());
        assert!(paths.wv_dir.exists());
        assert!(paths.history_dir.exists());
        assert!(paths.backgrounds_dir.exists());
        assert!(!paths.data_dir.join(".perm_check").exists());

        let wv_lossy = paths.wv_dir.to_string_lossy();
        assert!(
            !wv_lossy.starts_with(r"\\?\"),
            "WebView2 路径不应包含 UNC 前缀: {}",
            wv_lossy
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn test_resolve_linux_xdg_from_env() {
        use std::ffi::OsStr;
        assert_eq!(
            resolve_linux_xdg_from_env(Some(OsStr::new("/tmp/xdg")), Some(OsStr::new("/home/u"))),
            Some((PathBuf::from("/tmp/xdg"), "cuesql"))
        );
        assert_eq!(
            resolve_linux_xdg_from_env(Some(OsStr::new("")), Some(OsStr::new("/home/u"))),
            Some((PathBuf::from("/home/u/.local/share"), "cuesql"))
        );
        assert_eq!(resolve_linux_xdg_from_env(None, None), None);
    }

    impl AppPaths {
        fn ensure_writable_and_canon(self) -> Result<Self, String> {
            self.ensure_writable()?;
            self.canonicalize_dirs()
        }
    }
}
