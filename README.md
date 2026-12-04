<div align="center">
  <img src="assets/icon.svg" alt="CueSQL Logo" width="88" height="88" />
  <h1>CueSQL</h1>
  <p><strong>轻量、极速、全离线优先的跨平台学习型 MySQL 客户端</strong></p>
  <p>基于 Rust + Tauri 2.0 + 零框架原生前端构建，融合 Win11 Fluent 美学、三态安全沙盒、中文报错医生与零残留便携存储。</p>

  <p>
    <img src="https://img.shields.io/badge/Rust-2021-orange?logo=rust" alt="Rust" />
    <img src="https://img.shields.io/badge/Tauri-2.0-24C8DB?logo=tauri" alt="Tauri 2.0" />
    <img src="https://img.shields.io/badge/Editor-CodeMirror_6-D30707?logo=codemirror" alt="CodeMirror 6" />
    <img src="https://img.shields.io/badge/Platform-Windows_11_%7C_Linux-0078D4?logo=windows11" alt="Platform" />
    <img src="https://img.shields.io/badge/Database-MySQL-4479A1?logo=mysql" alt="MySQL" />
  </p>
</div>

---

## 核心特性一览

- **原生 Win11 Fluent 美学与交互细节**
  - 内置 **7 套主题配色**（默认纯白 `light`、深邃灰黑 `dark`、纯黑暗夜 `pure-black`、护眼暖纸 `warm-paper`、海洋蔚蓝 `ocean-blue`、薄荷青翠 `mint-forest`、薄雾淡紫 `lavender-mist`），支持顶部按钮一键在偏好主题与纯黑暗夜之间切换。
  - 仅在弹窗、右键菜单、悬停提示、Toast、历史快速列表与命令联想框使用克制 Acrylic 毛玻璃与微动效（设置中心切页淡入、沙盒按钮组精确网格平滑展开/收起、`prefers-reduced-motion` 降级支持），编辑画布与结果表格保持零毛玻璃高可读性。
  - Windows 11 下通过 DWM（`DWMWA_CAPTION_COLOR` / `DWMWA_TEXT_COLOR`）实现**原生标题栏随主题精准染色**；设置中心弹窗统一固定宽高（`820×540` 紧凑分栏），支持逻辑像素记忆、防出屏钳位与根 `rem` 高 DPI 自适应缩放。

- **三态安全执行引擎**
  - 支持 **正常（Normal）/ 只读（ReadOnly）/ 沙盒（Sandbox）** 三态一键切换，并与红（重要库）/ 绿（练习库）环境色标智能联动。
  - 沙盒模式自动开启 `autocommit = 0`，支持未提交变更计数与行号明细预览、一键提交或回滚，并在切换模式、断开连接或退出程序前进行脏数据安全拦截。
  - 基于 `sqlparser-rs` AST 语法树级解析，精准拦截无 `WHERE` 的 `DELETE`/`UPDATE` 及 `DROP`/`TRUNCATE` 等高危 SQL，触发二次确认。

- **极速编写与学习闭环**
  - 支持按光标/选区智能切分多语句并精确统计毫秒耗时，独立短连接 `KILL QUERY` 强停慢查询。
  - 异步拉取 `information_schema` 元数据驱动 `Tab` 字段智能补全（含表别名推断）。
  - **中文报错医生**：执行前静态预检 + 18+ 高频 MySQL 错误码动态中文诊断 + `1054`/`1146`/`1049` 模糊猜词与 `Enter` 一键局部修复重跑。
  - **全离线学习体系**：首次启动 5 页翻页式新手教程、`F1` 82 条离线语法速查库（9 大分类、中英文模糊搜索）、`Ctrl+E` `EXPLAIN` 性能体检、`Ctrl+L` 高频 SQL 学习总结，以及拖拽 `.csv`（自动兼容 GBK / UTF-8 BOM）建表导入。

- **轻量化、零残留存储与在线升级**
  - 严格零前端框架（纯原生 HTML5 + ES Modules），Tailwind CSS 与 CodeMirror 6 已全部离线化至 [`ui/vendor/`](ui/vendor/)，彻底断网秒开。
  - **本地文件存储管理**：全数据集中存放于软件同级 `data/` 目录（Linux `.AppImage` 为旁侧 `CueSQL_data/`），WebView2 缓存重定向至 `data/wv/`，密码经 `aes-gcm` 本地加密存储；设置中心「数据与存储」提供纯 CSS 堆叠式空间占比条与翻页明细列表，支持分类安全清理（WebView 占锁自动预约下次启动前清空）、SQL 历史保留上限自动裁剪及 `connections.json` / `.master.key` 防误删保护。
  - **在线更新与后台托盘**：支持启动静默检查、右下角毛玻璃更新推送卡片、Markdown 更新内容详情弹窗与重启前沙盒事务拦截；支持点击关闭按钮时选择「最小化到系统托盘」或「直接退出」（可记住选择），配合 NSIS 中文安装包与 `$UpdateMode` 零残留精准卸载脚本。
  - **多通道零门槛反馈**：内置脱敏诊断采集、国内免登录腾讯问卷直连、GitHub Issue 模板预填与报错医生联动上报。

---

## 界面预览

> 🚧 界面截图整理中，后续将补充至 `docs/screenshots/`：
>
> - 主工作区与三态沙盒模式：`docs/screenshots/main.png`（待补充）
> - 中文报错医生与一键修复：`docs/screenshots/error-doctor.png`（待补充）
> - 7 套 Win11 Fluent 主题对比：`docs/screenshots/themes.png`（待补充）

<!-- 补图后可取消下方注释启用预览：
![CueSQL 主界面预览](docs/screenshots/main.png)
-->

---

## 高频快捷键速查表

| 快捷键 | 功能说明 |
| :--- | :--- |
| `Ctrl + Enter` | 运行选中文本或光标所在的当前 SQL 语句 |
| `Ctrl + Shift + Enter` | 顺序执行编辑器中的全部 SQL 语句 |
| `Tab` | 触发基于元数据的字段与表别名智能补全 |
| `Ctrl + /` | 切换当前行或选区 SQL 单行注释 |
| `Ctrl + Shift + F` | 一键格式化 SQL 语句 |
| `Ctrl + K` | 打开全局命令面板（支持中文 / 英文 / 拼音检索） |
| `F1` | 打开离线 SQL 语法速查库（82 条常用模板） |
| `Ctrl + E` | 对当前查询语句执行 `EXPLAIN` 性能体检 |
| `Ctrl + L` | 查看当前会话高频 SQL 命令学习总结 |
| `Ctrl + ,` | 打开设置中心 |
| `Ctrl + N` / `Ctrl + O` | 新建 SQL 标签页 / 打开历史 SQL 记录 |
| `Ctrl + B` | 折叠或展开左侧数据库结构栏 |
| `F5` | 环境与本地 MySQL `3306` 端口自检 |
| `Ctrl + +` / `-` / `0` | 界面缩放放大 / 缩小 / 重置为 `100%` |
| `Ctrl + Shift + D` | 断开当前 MySQL 连接 |
| `Ctrl + Q` | 安全退出 CueSQL（沙盒有未提交变更时拦截确认） |

---

## 本地开发与构建指南

### 1. 环境准备

- **通用依赖**：[Rust 工具链](https://www.rust-lang.org/)（稳定版，Edition 2021）与 `tauri-cli`（2.x）：
  ```bash
  cargo install tauri-cli --version "^2"
  ```
- **Windows**：Visual Studio C++ 构建工具（MSVC）与 Edge WebView2 Runtime（Windows 11 已预装）。
- **Linux**：参考 [Tauri 2.0 Linux 系统依赖](https://v2.tauri.app/start/prerequisites/#linux) 安装 `webkit2gtk-4.1`、`libssl-dev`、`libgtk-3-dev` 等开发库。
- **前端资源**：[`ui/vendor/`](ui/vendor/) 已内置完整离线化的 Tailwind CSS 与 CodeMirror 6 产物，无需安装 Node.js 或执行 `npm install` 即可直接编译运行。

### 2. 编译检查与单元测试

```bash
cd src-tauri
cargo check
cargo test
```

### 3. 本地调试与打包构建

```bash
# 在项目根目录或 src-tauri 下启动桌面端开发预览
cargo tauri dev

# 构建 Release 安装包 / 可执行文件
cargo tauri build
```

---

## 问题反馈与交流

如在使用过程中遇到 Bug、SQL 兼容性问题或有新功能建议，欢迎通过以下任意渠道联系我（软件内也可按 `Ctrl+K` 输入「反馈」打开反馈窗口，一键复制脱敏诊断环境信息）：

- **腾讯问卷（国内直连、免登录）**：[https://wj.qq.com/s2/28948039/s2zv/](https://wj.qq.com/s2/28948039/s2zv/)
- **GitHub Issues**：[https://github.com/HuJunRong1210/CueSQL/issues](https://github.com/HuJunRong1210/CueSQL/issues)
- **联系邮箱**：`2961244157@qq.com`

---

<div align="center">
  如果 CueSQL 对你的 MySQL 学习或日常开发有所帮助，欢迎点亮右上角 ⭐ Star！
</div>
