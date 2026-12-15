# 更新日志（Changelog）

本文件记录 CueSQL 的重要版本演进与核心能力变更。版本号遵循语义化版本规范。

## [3.2.0] - 2026-12-15

### 新增功能
- **主工作区原生 `SQL CMD` 交互终端**：
  - 支持在标签栏打开独立 `SQL CMD` 标签页（多标签并存、断开/关闭自动强杀回收子进程，退出零残留）。
  - 纯原生 DOM + 等宽字体渲染，区分命令行回显、`Query OK`、ASCII 边框表格与 `ERROR` 报错；支持 `;`/`\G`/内置单行命令 `Enter` 提交、`Shift+Enter` 换行、`↑/↓` 历史命令、`clear`/`cls` 清屏与 `exit`/`quit`。
  - 多入口联动：顶栏连接组新增「SQL CMD」按钮、全局命令面板（`Ctrl+K`）新增「打开 SQL CMD 终端」、对象树数据库节点右键新增「在此库打开 SQL CMD」。
  - SQL 编辑器右键菜单新增 **「在 SQL CMD 中运行」**：优先取选中文本或当前语句并自动补全终止符；若当前处于只读或沙盒模式，弹出安全确认后再绕过保护直连执行。
- **自定义 `mysql.exe` 路径与自动探测**：
  - 设置中心「安全与执行」新增 `mysql.exe` 路径配置（支持「浏览...」与「检测路径」），留空自动探测系统 `PATH` 与常见 MySQL 安装目录，修改即时持久化至 `data/settings.json`；连接密码严格通过子进程环境变量 `MYSQL_PWD` 传入。
- **客户端更新多源容灾与自定义加速镜像**：
  - 检查更新与安装包下载改为 `reqwest` 多通道顺序容灾（`5s` 连接超时，保留系统代理继承），按「自定义加速镜像 → 官方直连 → `ghfast.top` / `gh-proxy.com` / `mirror.ghproxy.com` → GitHub Releases API」自动回退切换，仅对 `https://github.com/...` 拼接加速前缀并在状态中显示命中通道。
  - 安装包下载落盘至 `data/updates/`（经 `paths.rs` / `dunce` 规范化并校验体积 `> 1 MB`）后再拉起安装程序。
  - 设置中心「关于与更新」新增 **「GitHub 更新加速镜像（可选）」**（`github_mirror_url`），支持即时保存。
- **工作台与交互体验升级**：
  - 对象树新增 **「创建数据库」** 向导弹窗（字符集与排序规则联动、SQL 实时预览与三态拦截）；
  - 双形态纯 GPU 进度条（顶栏底缘 `2px` 细流光条 + 弹窗统一 `scaleX` 百分比进度组件）；
  - **护眼模式联动「暖雾小猫」(`warm-paper`) 主题**：开启记忆原主题、关闭自动还原，与设置中心及「更多」菜单双向同步；
  - 顶栏中央长通知支持隐藏原生滚动条的横向滚动、边缘渐变提示与鼠标滚轮横向浏览；
  - 统一侧边栏与工作区面板圆角（`var(--radius-panel)`），精准对齐浮动抽屉边界；移除表数据/表设计器冗余常驻模式横幅。

### 架构与稳定性改进
- 前后端巨石模块结构拆薄：前端 `ui.js` / `settings.js` 拆出 `tabs.js`、`sqlcmd-view.js`、`sidebar-tree.js`、`query-runner.js`、`result-grid.js`、`notice-shortcuts.js`、`settings-panels.js`；后端 `db_manager.rs` / `workbench.rs` 拆分为 `db_manager/` 与 `workbench/` 子模块并新增 `sqlcmd.rs`。
- 修复 `<template>` 惰性弹窗 `[data-close]` 全局事件委托、Dock 浮层 `popover` 锚点定位及 ES Module 作用域断链问题；在 `scripts/ui-audit.mjs` 中增补原生语法校验、ESM 导入导出完整性检查、词法作用域自由变量扫描与全仓版本号一致性检查。

---

## [3.1.0] - 2026-12-12

### 新增与改进
- 新增基于纯 Rust `transfer/` 模块的独立一致性快照整库/单表 `.sql` 导入导出与 `rust_xlsxwriter`（`constant_memory`）三入口 `.xlsx` 导出。
- 迁移右侧 Dock 至左侧 Dock（保留固定微通道 + `< / >` 双态展开钮），精简为 `eco` / `liquid` 两档视觉模式，收敛前端公共组件层与原生 `popover` Top-Layer 浮层栈。
- SQL 错题本从 `localStorage` 迁移至受保护的 `data/mistakes.json`；沙盒行级 Diff 设置 `500` 行硬上限；修复 50% 分屏（`<= 960px`）全局暗色遮罩与窄屏图钉保护。

---

## [3.0.0] - 2026-12-06

### 里程碑重构
- 工作台全量升级：懒加载对象树、表数据可视化浏览/行内安全编辑、实时 DDL 表设计器、纯原生 SVG ER 拓扑图、Mock Data 造数与 Windows 任务栏 Jump List。
- CSS 拆分为 5 层模块化样式体系（`tokens` → `base` → `layout` → `components` → `views`），落地 7 套主题、渐变预设、圆形 Logo、窗口缩放防白框与 Dock 同轴无弹跳动画编排。
