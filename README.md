<div align="center">
  <img src="assets/icon.svg" alt="CueSQL Logo" width="96" height="96" />
  <h1>CueSQL</h1>
  <p><strong>轻量级跨平台学习型 MySQL 桌面客户端</strong></p>
  <p>基于 Rust + Tauri 2.0 + 零框架原生前端（HTML5 / CSS3 / ES Modules）构建，兼顾 Win11 Fluent 美学、三态安全执行引擎、中文报错医生与全离线优先体验。</p>

  <p>
    <a href="https://github.com/HuJunRong1210/CueSQL/releases">
      <img src="https://img.shields.io/github/v/release/HuJunRong1210/CueSQL?color=0067C0&label=Release" alt="GitHub Release" />
    </a>
    <a href="LICENSE">
      <img src="https://img.shields.io/badge/License-MIT-green.svg" alt="MIT License" />
    </a>
    <img src="https://img.shields.io/badge/Platform-Windows_11_%7C_Linux-0078D4?logo=windows11" alt="Platform" />
    <img src="https://img.shields.io/badge/Built_With-Rust_%2B_Tauri_2.0-orange?logo=rust" alt="Rust + Tauri 2.0" />
  </p>
</div>

---

## 核心特性

- **极速轻量与原生 Win11 Fluent 美学**
  - 严格零前端框架（纯原生 HTML / CSS / JS），CodeMirror 6 与 Tailwind 样式产物已离线内置于 [`ui/vendor/`](ui/vendor/)，安装包小巧、冷启动秒开。
  - 内置 **7 套主题配色**（纯白 `light`、深邃灰黑 `dark`、纯黑暗夜 `pure-black`、护眼暖纸 `warm-paper`、海洋蔚蓝 `ocean-blue`、薄荷青翠 `mint-forest`、薄雾淡紫 `lavender-mist`），支持 Windows 11 DWM 原生标题栏自动染色、全 `rem` 等比系统缩放、等宽数字对齐（`tabular-nums`）、全局 `:focus-visible` 无障碍焦点环与 `prefers-reduced-motion` 减弱动态兼容。
  - 采用 **双轨全键盘空间导航（`spatial-nav.js`）**：严格放行 CodeMirror 编辑器、输入框与下拉框原生按键，库表树支持方向键/`Home`/`End` 展开与跳回父库，其余按钮、主题网格、分段开关与弹窗支持二维 `↑ ↓ ← →` 几何最近邻寻路，弹窗关闭后自动归还编辑器焦点并防止快捷键叠窗。

- **正常 / 只读 / 沙盒三态安全模式**
  - 一键切换 **正常（Normal）/ 只读（ReadOnly）/ 沙盒（Sandbox）** 三种执行模式，并与红（重要库）/ 绿（练习库）环境标签安全联动。
  - **只读模式**在服务端执行 `SET SESSION TRANSACTION READ ONLY`，并辅以 AST 只读拦截；**沙盒模式**自动开启 `autocommit = 0`，统计未提交写操作与行号明细，支持一键提交或回滚，并在断开连接或退出程序前进行未提交事务拦截确认。
  - 基于 `sqlparser-rs` 语法树解析高危操作，对无 `WHERE` 条件的 `DELETE` / `UPDATE` 及 `DROP` / `TRUNCATE` 触发二次确认防呆。

- **中文报错医生与学习辅助**
  - **执行前静态预检**：自动识别 SQL 中的中文全角标点、未闭合引号与常见关键字拼写错误（如 `FORM` / `WHER` / `SLECT`），提供一键修复。
  - **MySQL 错误码中文诊断**：覆盖 18+ 高频 MySQL 错误码的通俗原因解析；遇到 `1054`（未知列）、`1146`（表不存在）、`1049`（数据库不存在）时结合表结构元数据模糊猜词，支持 `Enter` 局部替换并重跑。
  - **全离线学习体系**：内置新手 5 页引导教程、`F1` 82 条离线 SQL 速查表、`Tab` 元数据字段/别名智能补全、`Ctrl+L` 高频命令学习总结，以及独立短连接 `KILL QUERY` 一键强停慢查询。

- **EXPLAIN 性能体检（兼容 MySQL 9.7+ / 26.7+）**
  - 按 `Ctrl+E` 一键生成可视化性能体检卡片（覆盖全表扫描 `type=ALL`、索引命中、扫描行数、`Using filesort` / `Using temporary` 等瓶颈提示）。
  - 自动处理前置 `USE db;`、前置中文注释、`EXPLAIN FORMAT=TRADITIONAL` 改写及多字节 UTF-8 安全解析，既兼容默认启用 `explain_format=TREE` 的 MySQL 9.7+ / 26.7+，又可在遇到 MariaDB `1064` 时自动回退为裸 `EXPLAIN`；遇到纯树形文本计划时清晰展示原始等宽执行计划而不误报。
  - 内置全局崩溃日志钩子（`data/crash.log`），异常崩溃时自动记录时间戳、源码位置与错误负载方便定位排查。

- **离线可用、集中存储与零残留卸载**
  - 全数据集中保存在安装目录旁的 `data/` 目录中（Linux `.AppImage` 位于同级 `CueSQL_data/`），WebView2 缓存统一重定向至 `data/wv/`，绝不污染系统用户目录；连接密码采用本地随机主密钥与 `aes-gcm` 加密存储。
  - 内置「数据与存储」统一垂直滚动管理面板，可视化统计缓存、SQL 历史与临时文件占比并支持安全分类清理（保护 `.master.key` 与 `connections.json` 不被误删）。
  - Windows NSIS 安装包自带保护机制：拦截磁盘根目录及受保护系统目录安装；同路径覆盖升级自动保留 `data/`；更换安装盘符时安全复制迁移 `data/`；仅在主动卸载时零残留清理 `data/` 且绝不递归误删外部目录。

---

## 界面预览

> 📸 界面截图预留区：后续可将截图放至 `docs/screenshots/` 后取消下方注释即可在 GitHub 展示：

<!--
### 1. 主工作区与三态安全沙盒
![主工作区预览](docs/screenshots/workspace.png)

### 2. 中文报错医生与 EXPLAIN 性能体检
![报错医生与性能体检](docs/screenshots/doctor-explain.png)

### 3. 设置中心与数据存储管理
![设置与存储管理](docs/screenshots/settings-storage.png)
-->

---

## 下载与安装

### 获取安装包

前往 [GitHub Releases](https://github.com/HuJunRong1210/CueSQL/releases) 下载对应平台最新安装包（当前最新版本 **`v2.1.1`**，基于 [MIT License](LICENSE) 于 `v2.0.0` 起正式开源）：
- **Windows**：`CueSQL_2.1.1_x64-setup.exe`（NSIS 中文向导安装版，自动创建快捷方式与数据目录）
- **Linux**：`.AppImage` / `.deb`

### 国内网络与手动更新说明

- **多端点自动检查更新**：应用内检查更新时优先尝试 GitHub 加速镜像（`ghfast.top`），超时或失败后自动回退直连 GitHub 官方 API；网络异常时会给出明确中文提示并展示手动下载入口，绝不误判为“已是最新版本”。
- **手动下载与覆盖更新**：若国内网络直连较慢，可在 [Releases 页面](https://github.com/HuJunRong1210/CueSQL/releases) 或更新弹窗点击「前往发布页手动下载」获取最新安装包。直接运行新版本安装程序并选择**原安装目录覆盖更新**，原有 `data/` 中的连接配置、加密密钥、应用设置与 SQL 历史记录均会**完整保留**。

---

## 本地编译与构建

### 1. 环境准备

- **Rust 工具链**：安装最新稳定版 Rust（Edition 2021）及 `tauri-cli` 2.x：
  ```bash
  cargo install tauri-cli --version "^2"
  ```
- **Windows 依赖**：Visual Studio C++ 构建工具（MSVC）与 Edge WebView2 Runtime（Windows 11 默认已安装）。
- **Linux 依赖**：参考 [Tauri 2.0 官方文档](https://v2.tauri.app/start/prerequisites/#linux) 安装 `webkit2gtk-4.1`、`libssl-dev`、`libgtk-3-dev` 等系统库。
- **零前端构建依赖**：[`ui/vendor/`](ui/vendor/) 已离线打包 Tailwind CSS 与 CodeMirror 6，**无需安装 Node.js 或执行 `npm install`**。

### 2. 开发检查与单元测试

```bash
cd src-tauri
cargo check
cargo test
cargo clippy --all-targets
```

### 3. 运行调试与打包发布

```bash
# 本地启动开发调试窗口
cargo tauri dev

# 构建 Release 安装包
cargo tauri build
```

---

## 高频快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `Ctrl + Enter` | 执行选中或光标所在的当前 SQL 语句 |
| `Ctrl + Shift + Enter` | 顺序执行编辑器中的全部 SQL |
| `Tab` | 触发元数据表名 / 列名 / 别名智能补全 |
| `Ctrl + E` | 对当前查询执行 `EXPLAIN` 性能体检 |
| `Ctrl + K` | 打开全局命令面板（中英文 / 拼音检索） |
| `F1` | 打开 82 条离线 SQL 语法速查表 |
| `Ctrl + L` | 查看当前会话高频命令学习总结 |
| `Ctrl + ,` | 打开设置中心 |
| `↑ ↓ ← →` | 编辑器外支持全界面二维空间导航；库表树内展开/折叠/跳回父库；编辑区/输入框保持原生光标 |

---

## 开源组件致谢

CueSQL 的构建离不开以下优秀的开源项目：

- [Tauri](https://tauri.app/) — 轻量化跨平台桌面应用框架
- [CodeMirror 6](https://codemirror.net/) — 高扩展性现代代码编辑器
- [sqlparser-rs](https://github.com/apache/datafusion-sqlparser-rs) — Rust 高精度 SQL AST 语法解析器
- [mysql_async](https://github.com/blackbeam/mysql_async) — 基于 Tokio 的纯 Rust 异步 MySQL 驱动
- [aes-gcm](https://github.com/RustCrypto/AEADs) / [dunce](https://gitlab.com/kornelski/dunce) / [encoding_rs](https://github.com/hsivonen/encoding_rs) / [csv](https://github.com/BurntSushi/rust-csv)

---

## 反馈与开源协议

- **Bug / 功能建议**：[提交 GitHub Issue](https://github.com/HuJunRong1210/CueSQL/issues/new/choose)（也可在客户端内按 `Ctrl+K` 搜索「反馈」一键复制脱敏环境信息）
- **国内问卷通道（免登录）**：[https://wj.qq.com/s2/28948039/s2zv/](https://wj.qq.com/s2/28948039/s2zv/)
- **开源协议**：本项目自 `v2.0.0` 起正式基于 [MIT License](LICENSE) 开源（Copyright © 2026 HuJunRong1210）。
