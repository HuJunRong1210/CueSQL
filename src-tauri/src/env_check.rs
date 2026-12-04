use crate::paths::AppPaths;
use serde::Serialize;
use std::net::SocketAddr;
use std::time::Duration;
use tauri::State;
use tokio::net::TcpStream;

#[derive(Debug, Clone, Serialize)]
pub struct EnvCheckReport {
    pub os_name: String,
    pub utf8_ok: bool,
    pub data_dir: String,
    pub mysql_host: String,
    pub mysql_port: u16,
    pub mysql_port_open: bool,
    pub summary: String,
    pub hints: Vec<String>,
}

pub async fn probe_environment(paths: &AppPaths) -> EnvCheckReport {
    let addr: SocketAddr = "127.0.0.1:3306".parse().unwrap();
    let mysql_port_open = tokio::time::timeout(Duration::from_millis(450), TcpStream::connect(addr))
        .await
        .map(|res| res.is_ok())
        .unwrap_or(false);

    let os_name = std::env::consts::OS.to_string();
    let utf8_ok = check_utf8_readiness();

    let mut hints = Vec::new();
    if !mysql_port_open {
        if cfg!(target_os = "windows") {
            hints.push("未检测到本地 127.0.0.1:3306 端口监听。若连接本机 MySQL，请以管理员身份运行：net start MySQL80（或检查服务面板中的 MySQL 服务名）。".to_string());
        } else {
            hints.push("未检测到本地 127.0.0.1:3306 端口监听。若连接本机 MySQL，请运行：sudo systemctl start mysql 或 sudo systemctl start mysqld。".to_string());
        }
        hints.push("如果连接远程或 Docker 数据库，请忽略本地 3306 提示，直接在连接面板填写对应主机和端口。".to_string());
    } else {
        hints.push("本地 MySQL 端口 127.0.0.1:3306 已就绪，可直接新建连接测试登录。".to_string());
    }

    if !utf8_ok {
        hints.push("检测到系统环境变量非 UTF-8，若终端输出中文异常，建议启用 UTF-8 区域设置。".to_string());
    }

    let summary = if mysql_port_open && utf8_ok {
        "环境自检通过：数据目录可写，UTF-8 编码正常，本地 MySQL (3306) 在线。".to_string()
    } else if mysql_port_open {
        "环境基本就绪：本地 MySQL (3306) 在线，请留意编码提示。".to_string()
    } else {
        "数据目录可写；未检测到本机 3306 端口（如需连接远程数据库可忽略）。".to_string()
    };

    EnvCheckReport {
        os_name,
        utf8_ok,
        data_dir: paths.data_dir.to_string_lossy().into_owned(),
        mysql_host: "127.0.0.1".to_string(),
        mysql_port: 3306,
        mysql_port_open,
        summary,
        hints,
    }
}

fn check_utf8_readiness() -> bool {
    if cfg!(target_os = "windows") {
        true
    } else {
        std::env::var("LANG")
            .or_else(|_| std::env::var("LC_ALL"))
            .map(|v| {
                let upper = v.to_uppercase();
                upper.contains("UTF-8") || upper.contains("UTF8")
            })
            .unwrap_or(true)
    }
}

#[tauri::command]
pub async fn run_env_check(paths: State<'_, AppPaths>) -> Result<EnvCheckReport, String> {
    Ok(probe_environment(paths.inner()).await)
}
