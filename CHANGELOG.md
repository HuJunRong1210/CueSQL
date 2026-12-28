# 更新日志（Changelog）

本文件记录 CueSQL 的重要版本演进与核心能力变更。版本号遵循语义化版本规范。

## [3.3.1] - 2026-12-28

### 问题修复
- **修复 Linux 底部 Dock 栏按钮图标不可见问题**：
  - 将底部 `.cuesql-dock` 的非对称 `overflow-x: clip; overflow-y: visible;` 调整为 `overflow: visible;`，增加 `isolation: isolate;` 与显式层级（内容层 `z-index: 1`、流光伪元素 `::after` `z-index: 0`）；
  - `.dock-btn-visual` 仅在放大/悬停/聚焦态启用 `transform: translate3d(...)`（静止态不常驻创建 9 个独立合成层），并为 `.dock-btn-visual .toolbar-svg` 指定显式 `17px × 17px` 尺寸，兼容 WebKitGTK 合成与 GTK 主题字号。

### 新增功能
- **表/库修改后自动刷新左侧对象栏**：
  - 增强 `analyzer::detect_ddl_invalidation`：在 `sqlparser` AST 之外补充 `Tokenizer` 兜底检测（覆盖 `ALTER DATABASE`、`RENAME TABLE` 及带注释/MySQL 特有语法的 `CREATE/DROP/ALTER/TRUNCATE`）；
  - `execute_sql`、`create_database`、`alter_database_charset`、`clear_database`、`drop_database` 与 `execute_sql_import` 成功后自动触发 `spawn_metadata_fetch` 推送 `"db://metadata-ready"`；
  - `SQL CMD` 终端执行库/表 DDL 后通过 `cuesql:schema-maybe-changed` 防抖静默刷新元数据；
  - 前端 `api.onMetadataReady` 自动保留已展开库/表、选中项与滚动位置，不覆盖刚执行完 SQL 的状态栏消息，并在当前默认库被删除时自动复位 `#db-select` 与补全 Schema。

---

## [3.3.0] - 2026-12-28

### 新增功能
- **工作区标签页 Pointer Events 拖动排序**：
  - 覆盖查询、表数据、表设计、ER 图、数据库概览与 `SQL CMD` 全类型标签，零第三方库且与 `.sql` 文件拖入零冲突。
  - 仅响应左键、`5px` 水平移动阈值、`setPointerCapture` 防丢失、GPU `translate3d` 平滑让位与插入指示线，支持 `pointercancel`/失焦自动复位。
- **数据库信息概览与图形化管理**：
  - 新增 `get_database_overview`、`alter_database_charset`、`clear_database`、`drop_database` 后端命令与原生 `db-overview` 概览标签页（字符集/对象统计/占用空间/估算行数、可排序表清单、可折叠建库 SQL 与权限摘要）。
  - 复用 `#dlg-create-db` 支持新建/编辑字符集双模式；新增惰性危险操作弹窗 `#dlg-db-danger`（需手动输入完整库名解锁确认），前后端双重强制保护 `mysql`/`information_schema`/`performance_schema`/`sys` 系统库。
- **`LOCAL INFILE` 双端安全打通与本机服务检测启动**：
  - 基于 `sqlparser::tokenizer::Tokenizer` 精准识别 `LOAD DATA [LOCAL] INFILE '<path>'`，挂载 `mysql_async 0.34.2` 连接级单次单路径白名单 `Conn::set_infile_handler`，执行后立即覆盖清理；新增 `allow_local_infile`（默认关闭）控制 `SQL CMD` `--local-infile=1`。
  - 扩展 `ErrorDiagnosis.actions` 与 `#dlg-error-doctor` 快捷动作槽位：覆盖 `3948`/`1148`（「临时开启服务端 `local_infile`」）、`1290`（`secure_file_priv`）、`NoHandler`/`LOCAL INFILE error`、`1044`/`1142`/`1227` 及 `10061`/`Connection refused`（Windows 检测并提权启动本机 MySQL 服务、打开服务管理器、复制启动命令）。
- **离线命令手册扩容至 16 大分类（82 条）**：
  - 完整覆盖服务与连接管理、库/表/索引/DML/DQL/JOIN/窗口函数/内置函数大全/JSON/视图过程触发器事件/事务锁隔离级别/导入导出与 `local_infile`/诊断元信息与性能/`SQL CMD` 元命令/常见错误码与 CueSQL 技巧，支持可选 `risk`/`version` 微标与错误码检索。

### 问题修复与稳定性加固
- **彻底根治补全菜单裁切与首帧上下闪烁（方案 A）**：
  - 在 `ui/vendor/codemirror-sql.bundle.mjs` 仅追加导出 `Ur as tooltipConfig`，改用原生 `tooltipConfig.of({ position: "fixed", parent: document.body, tooltipSpace })`，移除冲突的 `MutationObserver`/`rAF` 位移补丁与 `translateY` 入场动画，首帧收敛编辑区空间并在底部自动向上展开，保留 `z-index: 65` 与全部 7 套主题/壁纸继承。
- **根治 `LOCAL INFILE` 报错后 `SHOW VARIABLES` 卡死与停止按钮卡住**：
  - 后端解耦无锁 `active_conn_id` + `oneshot` `2s` 宽限 + `4s` 限时独立短连接 `KILL QUERY` + `force_disconnect_and_reset`；遇到 `NoHandler`/IO/超时/取消超宽限立即驱逐毒化连接，杜绝协议失步连接继续复用。
  - 前端中断状态机补全 `try/finally`、`7s` 超时兜底与等待 `3s` 自动升级「强制断开并重置」。
- **Linux 便携与打包完善**：同步支持 Linux `CueSQL_data/`、`AppImage` / `.deb` / `.tar.gz` 发行包与 `SHA256SUMS-linux.txt` 校验文件。

---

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
