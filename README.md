<div align="center">
  <img src="assets/icon.svg" alt="CueSQL Logo" width="96" height="96" />
  <h1>CueSQL</h1>
  <p><strong>轻量级 Windows（WebView2 优先）学习型 MySQL 工作台客户端</strong></p>
  <p>基于 Rust + Tauri 2.0 + 零框架原生前端（HTML5 / CSS3 / ES Modules）构建，集成表数据可视化、表设计器、ER 拓扑图、三态安全沙盒、中文报错医生与高颜值个性桌面体验。</p>

  <p>
    <a href="https://github.com/HuJunRong1210/CueSQL/releases">
      <img src="https://img.shields.io/github/v/release/HuJunRong1210/CueSQL?color=0067C0&label=Release" alt="GitHub Release" />
    </a>
    <a href="LICENSE">
      <img src="https://img.shields.io/badge/License-MIT-green.svg" alt="MIT License" />
    </a>
    <img src="https://img.shields.io/badge/Platform-Windows_10%2F11_(WebView2)-0078D4?logo=windows11" alt="Platform" />
    <img src="https://img.shields.io/badge/Built_With-Rust_%2B_Tauri_2.0-orange?logo=rust" alt="Rust + Tauri 2.0" />
  </p>
</div>

---

## 核心特性

- **极速轻量与高颜值个性桌面体验（Windows 优先）**
  - 严格零前端框架（纯原生 HTML / CSS / JS），CodeMirror 6 与 Tailwind 样式产物已离线内置于 [`ui/vendor/`](ui/vendor/)，冷启动秒开。
  - 支持 **7 套 Win11 Fluent 主题**（内置专属渐变预设）与 **清晰流畅 (`eco`) / 液态玻璃 (`liquid`)** 两档视觉模式、三位一体快捷 Dock（底部悬浮 / 左侧悬浮 / 经典顶栏，支持「更多」菜单直切）、4 组一键外观配方、自定义背景（含阅读区底色保护）、自研圆角三滑块取色器、信息密度调节、**护眼模式一键双向联动「暖雾小猫」(`warm-paper`) 主题**及 UI/代码字体自定义。
  - 统一全局圆角与圆形品牌 Logo，采用左侧 Dock + 方案 A 无遮挡微通道展开钮、`<= 960px` 窄屏图钉临时抽屉保护、Dock 同轴无弹跳动效、顶栏长通知隐藏滚动条横向滚动与鼠轮浏览、顶栏底缘 `2px` 细流光条与弹窗 `scaleX` 双形态进度条；优化窗口缩放防白框与行号测算，设置中心支持防空白遮罩误关与右侧面板零位移切换。
- **高效工作台、原生 SQL CMD 终端与正常 / 只读 / 沙盒三态安全保护**
  - 集懒加载对象树（含 **「创建数据库」向导**、刷新自动保持展开与滚动位置）、多类型标签页、**主工作区原生 `SQL CMD` 交互终端标签页**（支持多标签并存、历史命令、多行续行、自定义 `mysql.exe` 路径与自动探测、`MYSQL_PWD` 安全传密，以及编辑器右键「在 SQL CMD 中运行」与只读/沙盒安全确认）、**可视化表数据编辑**、**实时 DDL 预览表设计器**、**纯原生 SVG ER 关系图**、**智能测试数据生成**及 **独立一致性快照整库/单表 `.sql` 导入导出与三入口 `.xlsx` 导出** 于一体；支持结果表格斑马纹与长文本/结构化内容一键速览复制。
  - 支持 **中性 / 练习(绿) / 测试(橙) / 生产(红)** 四色环境标签与顶线感知，**生产环境（红）默认连库即自动进入只读保护**；配合 AST 高危操作拦截与沙盒回滚/提交防呆守护数据安全。

- **中文报错医生与学习辅助**
  - **执行前静态预检**：自动识别 SQL 中的中文全角标点、未闭合引号与常见关键字拼写错误（如 `FORM` / `WHER` / `SLECT`），提供一键修复。
  - **MySQL 错误码中文诊断**：覆盖 18+ 高频 MySQL 错误码的通俗原因解析；遇到 `1054`（未知列）、`1146`（表不存在）、`1049`（数据库不存在）时结合表结构元数据模糊猜词，支持 `Enter` 局部替换并重跑。
  - **全离线学习体系**：内置新手 5 页引导教程、`F1` 82 条离线 SQL 速查表、`Tab` 元数据字段/别名智能补全（**支持 AST 自主学习高频使用习惯，在精准前缀优先原则下动态提权并显示「常用」微标**）、`Ctrl+L` 高频命令学习总结，以及独立短连接 `KILL QUERY` 一键强停慢查询。

- **EXPLAIN 性能体检（兼容 MySQL 9.7+ / 26.7+）**
  - 按 `Ctrl+E` 一键生成可视化性能体检卡片（覆盖全表扫描 `type=ALL`、索引命中、扫描行数、`Using filesort` / `Using temporary` 等瓶颈提示）。
  - 自动处理前置 `USE db;`、前置中文注释、`EXPLAIN FORMAT=TRADITIONAL` 改写及多字节 UTF-8 安全解析，既兼容默认启用 `explain_format=TREE` 的 MySQL 9.7+ / 26.7+，又可在遇到 MariaDB `1064` 时自动回退为裸 `EXPLAIN`；遇到纯树形文本计划时清晰展示原始等宽执行计划而不误报。
  - 内置全局崩溃日志钩子（`data/crash.log`），异常崩溃时自动记录时间戳、源码位置与错误负载方便定位排查。

- **离线可用、集中存储与零残留卸载**
  - 全数据集中保存在安装目录旁的 `data/` 目录中（Linux `.AppImage` 位于同级 `CueSQL_data/`），WebView2 缓存统一重定向至 `data/wv/`，绝不污染系统用户目录；连接密码采用本地随机主密钥与 `aes-gcm` 加密存储。
  - **安全提示**：备份或迁移 `data/` 目录时，**切勿将包含 `.master.key` 与 `connections.json` 的目录上传至公开网盘或提交至 Git 仓库**，以防数据库凭据泄露。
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

前往 [GitHub Releases](https://github.com/HuJunRong1210/CueSQL/releases) 下载对应平台最新安装包（当前 **`v3.3.0` 版本更新**已就绪，基于 `v3.0.0` 基线并自 `v2.0.0` 起采用 [MIT License](LICENSE) 开源，详见 [CHANGELOG.md](CHANGELOG.md)）：
- **Windows**：`CueSQL_<version>_x64-setup.exe`（Win11 浅色风格 NSIS 中文向导安装版，自动创建快捷方式与 `data/` 数据目录，支持跨盘安全迁移与零残留精准卸载）
- **Linux**：`CueSQL_<version>_amd64.AppImage` / `CueSQL_<version>_amd64.deb` / `CueSQL_<version>_linux-x86_64.tar.gz`（AppImage 数据集中存放于同级 `CueSQL_data/`）

### 国内网络与多源更新容灾说明

- **多通道自动检查与下载容灾**：内置 `reqwest` 更新客户端（保留系统代理继承、`5s` 快速连接超时），按「设置中心自定义加速镜像 → GitHub 官方直连 → `ghfast.top` / `gh-proxy.com` / `mirror.ghproxy.com` → 官方 Releases API」顺序自动回退；下载安装包落盘至根目录 `data/updates/` 并校验体积 `> 1 MB` 后拉起安装程序，异常时聚合各通道原因并展示手动下载入口。
- **自定义加速镜像配置**：可在设置中心「关于与更新 → GitHub 更新加速镜像（可选）」填写个人或第三方加速前缀（如 `https://ghfast.top/`），修改后即时写入 `data/settings.json`。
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
| `Ctrl + L` | 查看当前会话高频命令学习总结与 SQL 错题本 |
| `Ctrl + B` | 展开 / 收起左侧对象浏览器抽屉（支持图钉固定到左侧） |
| `Ctrl + ,` | 打开设置中心 |
| `Tab` / `↑ ↓ ← →` | 标准 `Tab` 顺序切换；库表树内展开/折叠/跳回父库；菜单/自定义下拉上下导航；编辑区保持原生光标 |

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
