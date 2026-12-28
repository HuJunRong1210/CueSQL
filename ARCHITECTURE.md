# CueSQL 架构与开发规范（单一事实源）

## 1. 项目定位与标识

- **项目名称**：CueSQL
- **应用标识**：`com.cuesql.app`
- **产品定位**：轻量级、以 **Windows（WebView2）** 为唯一优先桌面平台、全中文学习型 MySQL 工作台客户端（`v3.x`）。
- **核心目标**：冷启动 < 0.5 秒、安装包体积克制、IDE 级智能补全与报错诊断、三态安全保护、全数据集中存储且卸载零残留。

## 2. 技术栈约束（严禁偏离）

- **后端与桌面壳**：Rust + **Tauri 2.0**
  - 核心依赖：`tokio`、`mysql_async`、`sqlparser`（sqlparser-rs）、`rust_xlsxwriter`（`constant_memory` 流式 Excel）、`reqwest`（`rustls` + 继承系统代理）、`aes-gcm`、`dunce`、`encoding_rs`、`csv`、`serde`、`serde_json`、`rfd`、`chrono`
- **前端界面**：纯原生 `HTML5` + `CSS3`（5 模块化：`tokens.css` → `base.css` → `layout.css` → `components.css` → `views.css`）+ 原生 ES Modules（`ui/js/*.js`）+ 离线打包 `CodeMirror 6`（`ui/vendor/`）。
- **绝对禁止**：严禁引入 React / Vue / Angular / Electron / CDN 依赖或重型第三方前端动画与 Excel 库；前端公共能力统一收口于现有 `modals-v3.js`、`overlay-manager.js`、`custom-select.js`、`context-menu.js`、`export-utils.js`、`motion.js`，禁止新建平行 `shared/` 基础层。

## 3. 架构模块布局

- `src-tauri/src/`：
  - `main.rs`：窗口创建、DWM 原生标题栏染色、系统托盘、`install_panic_hook`（`data/crash.log`）、`.pending_cache_clean` 启动前清理、单实例动作消费与 `RunEvent::Exit` 强制回收 SQL CMD 子进程。
  - `paths.rs`：全应用唯一路径出口（Windows 同级 `data/`；Linux `.AppImage` 同级 `CueSQL_data/`）、`dunce` 剥离 `\\?\`、`atomic_write_bytes` 原子写入与 `.perm_check` 写入探活。
  - `settings.rs`：`AppSettings`（含 `#[serde(default)]` 与旧配置兼容映射：`balanced → eco`、`right → left`；`connection.mysql_cli_path` 与 `detect_mysql_cli` 路径/版本探测、`update.github_mirror_url` 自定义更新镜像）。
  - `sqlcmd.rs`：`SqlCmdState` 交互式 `mysql.exe` 会话管理（`MYSQL_PWD` 局部环境变量传密、`CREATE_NO_WINDOW` 无黑框、UTF-8 多字节边界流式推送 `sqlcmd://output` / `sqlcmd://exit`、关闭标签/断连/退出强杀回收）。
  - `db_manager/`（`mod.rs`、`connection.rs`、`safety.rs`、`query.rs`、`metadata.rs`、`explain.rs`）：单活跃主连接、正常/只读/沙盒三态状态机（沙盒行级 Diff `500` 行硬上限保护）、`KILL QUERY` 无锁解耦短连接、`InFlightFetchCoordinator` 并发元数据拉取去重、懒加载元数据、DDL 自动失效缓存、硬截断与断连重连。
  - `workbench/`（`mod.rs`、`table_data.rs`、`table_design.rs`、`mock_data.rs`、`er_graph.rs`）：表数据可视化浏览/行内编辑、表设计器实时 DDL、Mock Data 造数、纯原生 SVG ER 拓扑图。
  - `transfer/`（独立导入导出模块：`mod.rs`、`sql_split.rs`、`sql_io.rs`、`xlsx_writer.rs`、`runner.rs`）：
    - `StreamingSqlSplitter` 流式切分（UTF-8 BOM、引号/注释、`DELIMITER`）与预检；
    - 独立连接 + `REPEATABLE READ` + `START TRANSACTION WITH CONSISTENT SNAPSHOT` 整库/单表 `.sql` 转储；
    - 三态守卫 `.sql` 流式导入（`ReadOnly` 拦截、`Sandbox` 含 DDL 拦截/纯 DML 主连接受控 `autocommit = 0`、`Normal` 独立连接流式执行）与 `max_allowed_packet` 校验；
    - `rust_xlsxwriter`（`constant_memory`）三入口 `.xlsx` 导出（Sheet 名清洗/31 字符截断与去重、超 15 位数字与公式前缀防注入文本写入、`1,048,576` 行 / `32,767` 字符上限保护）。
  - `analyzer.rs`（含基于 `sqlparser::tokenizer::Tokenizer` 的 `extract_load_data_info`）、`completion_habits.rs`、`error_doctor.rs`（含 `DiagnosisAction` 快捷动作与 `3948`/`1148`/`1290`/`NoHandler`/`10061`/`1044`/`1142`/`1227` 诊断）、`crypto.rs`、`env_check.rs`、`feedback.rs`、`storage.rs`（含 `data/mistakes.json` 原子读写与 `250` 条上限裁剪保护）、`updater.rs`（`reqwest` `5s` 快速超时 + 系统代理继承、自定义镜像 → 官方直连 → `ghfast.top`/`gh-proxy.com`/`mirror.ghproxy.com` 多源容灾、`data/updates/` 落盘与 `> 1 MB` 校验）、`windows_taskbar.rs`。
- `ui/js/`（前端模块化）：`ui.js` 协调器 + `tabs.js`（Pointer Events 拖动排序）、`db-overview-view.js`（数据库信息概览与图形化操作标签页）、`sqlcmd-view.js`（纯原生 DOM 主工作区 SQL CMD 交互终端视图）、`sidebar-tree.js`、`query-runner.js`（含 3s 升级强制重置的打断状态机与报错医生动作槽位）、`result-grid.js`、`notice-shortcuts.js`、`settings.js`、`settings-panels.js`、`dock.js`、`motion.js`、`overlay-manager.js`、`modals-v3.js`（含双模式建库/改字符集与库名手输危险确认弹窗）、`cheatsheet.js`（16 大分类 MySQL 8.x 参考手册）等独立 ES Modules。

## 4. UI 渲染、浮层与动效红线

1. **纯 GPU 合成与无过冲缓动**：
   - 所有容器位移与显隐统一通过 `motion.js`（WAAPI）仅插值 `transform: translate3d(...)` 与 `opacity`，使用单调无过冲曲线 `cubic-bezier(0.25, 1, 0.5, 1)`（`EASE_STRUCTURAL`）。
   - 严禁 `zoom:`、`transition: all`、`void el.offsetWidth` 强制同步回流，严禁对 `width` / `height` / `margin` / `padding` / `box-shadow` 做逐帧动画。
2. **两档视觉模式与分层材质**：
   - 视觉性能档位精简为 **`eco`（清晰流畅，默认）** 与 **`liquid`（液态玻璃）**；旧配置 `"balanced"` 自动映射为 `"eco"`。
   - 仅 `liquid` 档小面积浮层（顶栏、Dock、菜单、弹窗、下拉）允许轻量 `backdrop-filter`（`<= 18px`）；大面积工作区（`.sidebar`、`.editor-pane`、`.result-pane`、吸顶表头）及 `eco` 档严禁 `backdrop-filter`。
3. **Top-Layer 浮层栈与 DOM 减负**：
   - 所有悬浮菜单、下拉、取色面板与速览统一采用原生 `popover="manual"` 并交由 `overlay-manager.js` 托管（`<dialog open>` 内触发时挂载至当前 `<dialog>` 内部防 `inert` 屏蔽、四边安全区夹紧、LIFO `Esc` 逐层关闭）。
   - 高频重复图标收敛为顶部隐藏 `<svg><symbol>` 精灵表；低频 `<dialog>` 使用 `<template>` 惰性克隆实例化；重型滚动子树启用 `contain: layout style paint`（`.cm-host` 为 `contain: layout style`）。
4. **左侧 Dock 与方案 A 侧边栏协同**：
   - Dock 布局支持 **`bottom`（底部悬浮） / `left`（左侧悬浮） / `top`（经典顶栏）**（旧 `"right"` 自动迁移为 `"left"`），全局唯一「更多功能（`···`）」菜单同时承载 `[浅色 | 暗色 | 护眼]` 与 `[底部 | 左侧 | 顶栏]` 快速切换。
   - **`left` Dock 模式**：左侧约 `62px` 通道容纳垂直 Dock，由 Dock「对象浏览器」图标触发展开；侧栏（悬浮抽屉或图钉固定）从 `left: 62px`（留 `10px` 间隙）展开，绝不遮盖左 Dock。
   - **`bottom` / `top` 模式（固定微通道 + 双态胶囊）**：工作区左侧固定保留恒定微通道（常规 `44px`，`< 760px` 为 `36px`），`#btn-sidebar-micro-expand` 常驻原位，收起时显示 `>`，展开时侧栏从微通道右侧 `10px` 处（`left: 54px` / 窄屏 `46px`）滑出，按钮原地通过 `transform: rotate(180deg)` 转向 `<`，主工作区零横跳。
   - **护眼模式联动「暖雾小猫」(`warm-paper`)**：移除旧 `[data-eye-care="on"]` 局部覆写与 `.eye-care-underlay`，开启护眼记录原主题并走 `runViewTransition` 切换至 `"warm-paper"`，关闭自动恢复原主题，与设置中心及「更多」菜单双向同步。
   - **双形态纯 GPU 进度条与长通知横向滚动**：工作区不渲染常驻三态模式横幅（规则收进顶栏三态胶囊 Tooltip）；顶部悬浮栏底缘嵌入 `2px` 流光条（连接/执行 SQL/拉取元数据/`EXPLAIN`），弹窗内 `.sql` 导入/导出、CSV 导入、Mock Data 与更新下载统一复用 `scaleX` 百分比进度组件（严禁动画 `width`）；顶栏中央通知栏支持隐藏原生滚动条的横向滚动、边缘 `mask-image` 渐变与鼠标滚轮横向查看完整消息。
   - **窄屏保护（`<= 960px`）**：即使开启图钉固定（`sidebar_pinned`），在 `<= 960px` 下自动临时以悬浮抽屉展开（无全局暗色遮罩），拉宽 `> 960px` 自动恢复左侧静态停靠。
  - **双端本地导入与取消自愈**：`mysql_async 0.34.2` `LOAD DATA LOCAL INFILE` 严格采用单次单路径白名单 `Conn::set_infile_handler` 并在执行后立即覆盖清理；遇 `NoHandler`/IO/超时/超 2s 取消宽限立即驱逐毒化连接（防后续 `SHOW VARIABLES` 协议失步卡死）；`stop_active_query` 通过无锁 `active_conn_id` + `oneshot` 取消 + `4s` 限时短连接 `KILL QUERY`，并配套 `force_disconnect_and_reset`。
  - **数据库信息与危险操作守卫**：`get_database_overview` / `alter_database_charset` / `clear_database` / `drop_database` 强制保护 `mysql`/`information_schema`/`performance_schema`/`sys` 系统库（前后端双重拦截）与三态 DDL 守卫；前端复用 `#dlg-create-db` 双模式与手输库名确认弹窗 `#dlg-db-danger`。
  - **离线 CM6 补全浮层**：`ui/vendor/codemirror-sql.bundle.mjs` 仅追加导出 `Ur as tooltipConfig`，经原生 `tooltipConfig.of({ position: "fixed", parent: document.body, tooltipSpace })` 彻底根除圆角裁切与首帧上下闪烁。

## 5. 数据安全、存储与 NSIS 卸载红线

1. **三态执行与防丢精度**：`BIGINT`（超安全整数）与 `DECIMAL` 统一字符串传输防丢精度；`NULL` 与 `''` 严格区分；`BLOB` 以体积占位展示；`sqlparser` AST 替代正则判定权限与高危操作；`KILL QUERY` 独立短连接强停。
2. **集中存储与中文路径**：所有配置、密钥（`aes-gcm`）、错题本（`data/mistakes.json`，受 `is_protected_file` 保护免受缓存清理误删）、历史、缓存（`data/wv/`）集中于同级 `data/`（Linux AppImage 为 `CueSQL_data/`），经 `paths.rs` + `dunce` 规范化处理。
3. **Windows NSIS 安全卸载（`src-tauri/nsis/hooks.nsh`，UTF-8 with BOM）**：禁止安装至盘符根目录或 `Program Files`/`Windows`；严禁 `RMDir /r "$INSTDIR"`，仅精准清理应用文件、`uninstall.exe` 与主动卸载时的 `data/`，再非递归 `RMDir "$INSTDIR"`。
