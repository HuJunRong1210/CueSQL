# CueSQL 开发进度交接单

- 当前阶段：阶段三已完成（V1.2 设置中心、学习效率、Win11 Fluent 体验重构与全面离线化）
- 已完成：
  - 阶段一（V1.0 核心骨架）：`paths.rs`、`settings.rs`、`crypto.rs`、`env_check.rs`、`db_manager.rs` 基础连接/流式截断/强停、纯原生前端与离线 CodeMirror 6（`ui/vendor/codemirror-sql.bundle.mjs`）
  - 阶段二（V1.1 安全引擎与报错医生）：
    - `analyzer.rs`：引入 `sqlparser` (`MySqlDialect`) 实现多语句安全切分（忽略引号与注释）、语句分类与高危操作检测
    - `db_manager.rs`：实现 `Normal` / `ReadOnly` / `Sandbox` 三态执行模式唯一状态机（色标联动、执行期锁定、沙盒 `autocommit=0` 与 DDL/`BEGIN`/`SET autocommit=1` 拦截、脏数据切模式/断开/退出/`CloseRequested` 决策拦截、断连静默重连全同步、沙盒未提交计数徽章与行号明细 `uncommitted_ops`、兼容 `connections.json` `#[serde(default)]` 与 `alias`）
    - `error_doctor.rs`：执行前静态预检 + `ServerError.code` 精准提取与防 SQLSTATE 误判兜底 + 18 个高频 MySQL 错误码动态中文翻译 + `1054`/`1146`/`1049` 模糊猜词与 `fixed_sql` 生成 + 前端 `Enter` 局部一键修复重跑、`Ctrl+Enter` 智能识别当前语句与自定义右键菜单
  - 阶段三（V1.2 设置中心、学习闭环、离线化与体验全面优化）：
    - **设置中心（`settings.rs` + `settings.js` + `<dialog>`）**：支持 `Ctrl+,`、`Ctrl+K` 与右上角更多菜单唤起，左右分栏接入外观、编辑器、安全、学习、数据存储 5 大分组，实时预览并持久化至 `data/settings.json`
    - **Win11 Fluent Design 视觉与克制毛玻璃 / 微动效**：Light/Dark Mica 质感、`Segoe UI Variable` 字体栈、6px~12px 圆角、输入焦距底线、左侧 3px 蓝色指示条；仅对原生弹窗、右键菜单、悬停提示与 CodeMirror 6 命令联想选择框（`.cm-tooltip-autocomplete`）启用克制 Acrylic（`backdrop-filter`）与 120~180ms 微动效，编辑器与结果表格画布保持零毛玻璃以保障流畅度
    - **6 套 Win11 Fluent 主题与“暗黑 ↔ 偏好主题”一键切换**：默认主题设为 `light`，新增 `preferred_theme` 字段，支持 `light` / `dark` / `warm-paper` / `ocean-blue` / `mint-forest` / `lavender-mist` 6 套纯 CSS 变量配色卡片并同步原生窗口标题栏；顶部工具栏右侧（`Ctrl+K` 附近）新增「命令手册」按钮（`F1`）与带旋转微动效的「主题快捷切换」按钮，实现“非暗黑 → 暗黑、暗黑 → `preferred_theme`”静默无弹窗切换
    - **首次启动 5 页翻页式新手教程（`onboarding.js`）**：已彻底移除旧版练习库与底部常驻欢迎卡片；仅首次启动（`onboarding_completed == false`）居中弹出 Win11 毛玻璃翻页介绍卡片，支持圆点跳转、←/→/Enter/Esc 键盘操作与 `180ms` 轻滑入动效，并可在设置中心「学习与辅助」或 `Ctrl+K` 中点击“再次阅读新手教程”重开
    - **`F1` 离线语法速查库与学习效率工具**：新增 `ui/js/cheatsheet.js`（82 条 MySQL 8.0 & CueSQL 语法/快捷键卡片，覆盖 9 大分类，支持中英文模糊搜索、关键词 `<mark>` 高亮、一键复制与插入编辑器）；完整落地 `Ctrl+L` Top 5 高频命令学习总结与 Markdown 导出（含退出阈值提醒）、`Ctrl+E` 人话 `EXPLAIN` 性能体检、`Ctrl+K` 全局命令面板、`Ctrl+Shift+F` SQL 格式化、拖拽 `.csv`（GBK/UTF-8 BOM 自动识别、采样推断与反引号流式批量导入）、结果表排序/过滤/双击长文本弹窗/多格式一键复制、`Ctrl +/-/0` 缩放与 `Ctrl+B` 折叠侧栏
    - **连接记忆、非阻塞自动重连与全链路连接报错中文翻译**：`settings.rs` 新增 `auto_reconnect_last`、`last_connection_id`、`last_database`、`was_connected`，连接成功/切库/`USE <db>` 时静默落盘，手动断开置 `was_connected = false`；启动渲染完主窗口后异步非阻塞恢复连接并严格沿用红/绿默认安全模式；`error_doctor::translate_connection_error` 接入全部连接路径，连接弹窗与状态栏温和展示完整中文原因
    - **彻底离线化与验证**：Tailwind 与 CodeMirror 6 已全部离线化至 `ui/vendor/`，前端 0 外网依赖；`cargo check` 与 `cargo test`（20/20 单元测试）全部通过
- 当前卡点：无
- 下一步：阶段四（打包、零残留测试与双平台发布）
