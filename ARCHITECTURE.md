# CueSQL - 最终版架构与开发规范文档

## 1. 项目定位与标识

* **项目名称：** CueSQL
* **应用标识：** `com.cuesql.app`
* **产品定位：** 一款**极致轻量、高颜值、以 Windows（WebView2）为唯一优先桌面平台、全中文学习型** MySQL 桌面客户端（自 `feat/v3-workbench` 起暂缓 Linux 新特性适配）。
* **核心优势：** 冷启动 < 0.5 秒、安装包 6~10 MB、IDE 级 Tab 智能补全、极速纯文本报错诊断与一键修复、全数据根目录集中且卸载零残留。

## 2. 技术栈约束（严禁偏离）

* **后端与桌面壳：** Rust + **Tauri 2.0**
  * 核心依赖：`tokio`、`mysql_async`、`sqlparser`（sqlparser-rs）、`aes-gcm`、`dunce`、`encoding_rs`、`csv`、`serde`、`serde_json`
* **前端界面：** 纯原生 `HTML5` + 原生 ES Modules (`state.js`, `api.js`, `editor.js`, `dock.js`, `custom-select.js`, `context-menu.js`, `color-picker.js`, `cell-peek.js`, `table-data-view.js`, `table-design-view.js`, `er-diagram-view.js`, `modals-v3.js`, `export-utils.js`, `settings.js`, `cheatsheet.js`, `onboarding.js`, `feedback.js`, `updater.js`, `storage.js`, `spatial-nav.js`, `ui.js`) + 5 模块化 CSS（`tokens.css` → `base.css` → `layout.css` → `components.css` → `views.css`）+ 本地离线化 `Tailwind CSS` 与 `CodeMirror 6` (`@codemirror/lang-sql`)
* **绝对禁止：** 严禁引入 React、Vue、Angular、Electron 或重型前端运行时框架；前端静态资源在构建阶段离线化打包进 `ui/vendor/`，确保彻底断网秒开。

## 3. 性能与极简高颜值 UI 铁律

1. **轻量化与克制 Acrylic：** 所有弹窗（报错、确认、设置中心、新手教程、速查库）统一使用原生 `<dialog>` 标签；仅在浮动层（`<dialog>`、右键菜单、悬停提示与 CodeMirror 命令联想选择框）克制使用 Acrylic 毛玻璃（`backdrop-filter`）与 120~180ms Fluent 微动效，**严禁在编辑器与结果表格滚动主画布叠加 `backdrop-filter`**；报错信息以纯文本 `<pre>`（带左边框色条与舒适行高）渲染，并同步打印到后台终端。
2. **单连接与硬截断：** 仅维护 1 个活跃数据库主连接；所有 `SELECT` 查询强制截断返回行数（默认 **500 行**，可在设置中于 `100 ~ 2000` 间调整），防止大表撑爆前端内存；使用 `Instant::now()` 精确记录毫秒级执行耗时。
3. **异步与按需触发：** 连接后异步拉取 `information_schema` 元数据用于 Tab 补全，绝不阻塞主界面；`EXPLAIN`、CSV 导入、命令总结均由用户主动触发，无后台常驻轮询。
4. **克制布局与 Win11 Fluent 视觉美学：**
   * **顶部工具栏呼吸感：** 保留运行/停止、连接状态、`正常 | 只读 | 沙盒` 三态分段开关（沙盒下通过平滑 `180ms` 展开动画显示“提交/回滚”按钮及未提交红点计数徽章，仅收起与过渡态裁切溢出，展开后保留 `overflow: visible` 避免悬停预览框被裁切）、新标签/历史快速悬浮列表 Popover（支持一键「完整打开」全历史弹窗）、右侧（`Ctrl + K` 附近）配「命令手册（`F1`）」与「主题快捷切换」图标按钮，低频功能收入「··· 更多」菜单或 `Ctrl + K` 命令面板（含显式 `×` 关闭按钮）。
   * **7 套 Win11 Fluent 配色与原生标题栏 DWM 染色：** 默认使用纯白（`light`）主题，支持 `light`（默认纯白）、`dark`（深邃灰黑）、`pure-black`（纯黑暗夜 `#000000`，编辑器与行号区同步覆写融入纯黑）、`warm-paper`（护眼暖纸）、`ocean-blue`（海洋蔚蓝）、`mint-forest`（薄荷青翠）、`lavender-mist`（薄雾淡紫）7 套纯 CSS 变量主题；通过 `preferred_theme` 记住非暗黑偏好主题，顶部快捷按钮一键实现「非暗色 ↔ `pure-black`（暗色时切回 `preferred_theme`）」静默切换。Windows 11 下通过 `DwmSetWindowAttribute`（`DWMWA_CAPTION_COLOR = 35`、`DWMWA_TEXT_COLOR = 36`）精确同步原生标题栏背景色与文字色，并调用 `window.set_theme(...)` 保证控制按钮对比度，Linux / Win10 平滑回退。
   * **全场景 Top-Layer 浮层（`popover="manual"`）与分层 `Esc` 机制：** 下拉菜单（`custom-select.js`）、上下文与「更多」/「历史」菜单（`context-menu.js` / `ui.js`）、长文本与结构化内容速览（`cell-peek.js`）及自研圆角三滑块取色面板（`color-picker.js`）统一启用原生 `popover="manual"`（样式固定 `inset: auto; margin: 0;`），消除 `backdrop-filter` / `transform` / `overflow` 导致的坐标漂移与裁切；若浮层由已打开的原生模态 `<dialog open>`（如设置中心）内部触发，必须挂载于该 `<dialog>` 内部而非 `document.body`，防止被底层 `inert` 隔离而无法点击；所有浮层在全局捕获阶段优先响应 `Esc`（仅关闭最顶层浮层并调用 `stopImmediatePropagation()`），第二次按 `Esc` 才关闭外层 `<dialog>`，点击外部或父容器滚动自动收起。
   * **多分辨率自适应与高 DPI 双重缩放安全：** 应用内缩放（`80% ~ 150%`）统一通过根 `html` `font-size`（`rem`）与 `--ui-scale` 变量驱动（**严禁 CSS `zoom`**）与系统 DPI 缩放解耦兼容；窗口逻辑最小尺寸放宽至 `760×520`，启动时通过 `select_monitor_work_area` 在外接屏拔出时回退当前/主显示器并安全居中；窄视口（`< 960px`）左侧对象栏切换为滑出抽屉（`#sidebar-drawer-backdrop`）与可横滑底栏、矮视口（`< 760px`）锁定工作区最小高度 `120px` 且弹窗限高 `86vh`（头尾固定+内部滚动）、超宽屏（`>= 1600px`）限制侧栏最大宽度至 `min(420px, 38vw)` 并居中舒适阅读。
   * **同心圆角、三档动效热切换与自定义背景可读性防护：** 建立 `6~8px` / `10~12px` / `16~20px` 三阶同心圆角体系，用自研圆角三滑块 HSV 取色面板替换系统方角 `<input type="color">`；自定义背景开启时，全界面的顶栏连接胶囊/默认库下拉框、状态徽章与三态激活滑块、激活查询标签页、结果集过滤框及底部/左侧 Dock 同步贯通全局透明并保留 `1px` 柔和明暗轮廓线；结果表与表数据视图粘性表头（Sticky Header）保留自适应混合底色并在 `balanced`/`liquid` 档启用轻量局部磨砂防滚动重影；支持 `ui_transparency` 透明度滑块、`bg_overlay_opacity` 遮罩压暗与默认生效的 `reading_protection` 阅读区底色兜底（编辑器/结果区保底不透明度 `>= 52%`，开启阅读保护后提升至 `>= 64%`），需彻底透明可显式勾选 `allow_full_transparency`（附温和风险提示）；主题热切换按性能档位走 `document.startViewTransition`（`liquid` 为基于点击坐标 `320ms` 圆形扩散波纹、`balanced` 为 `200ms` 柔和交叉淡入、`eco` 降至 `120ms` 并关闭模糊与动效）；外观设置页提供 4 组一键配方、低对比度/强透明实时提醒 +「一键优化可读性」以及「清除背景 / 恢复默认字色 / 恢复全部默认」三级独立重置。
   * **点击式主题胶囊与 Dock 沉浸交互及三模式切换编排：** 顶栏最右主题/护眼胶囊改为点击主图标向左流式推开，点选「浅色 / 暗色 / 护眼」后自动平滑收起（支持点击外部、再次点击或分层 `Esc` 收起，彻底消除鼠标路过误触抖动）；底部/左侧悬浮 Dock 在 `bottom`（距底约 11px）与 `left` 下呈现统一通透磨砂与极细半透明微边，在空闲无交互/无焦点约 2.7s 后平滑淡化（`dock_idle_fade`，移近或聚焦瞬间唤醒）；「经典顶栏 ↔ 底部 Dock ↔ 左侧 Dock」支持按性能档位分化的边缘滑出/滑入与顶栏工具组收展编排动画，连点切换安全取消旧动画不留残影。
   * **自主学习 AST Tab 智能补全系统（`completion_habits.rs` + `editor.js`）：** SQL 执行成功后后台异步通过 `sqlparser` AST（零正则）提取实际使用的 `数据库.表名`、`数据库.表名.字段名`（含表别名解析与当前库归属）及关键词/内置函数，并与编辑器中 Tab / Enter / 点击采纳事件协同；按**频率 × 7 天半衰期时间衰减（Frecency）** 计权并严格遵循**「精准前缀匹配永远优先于模糊子序列，仅在同级与对应作用域内加权提升」**红线，对高频推荐项在补全列表右侧渲染「常用」徽标；记忆数据内存缓冲 + 防抖异步落盘至 `data/completion_habits.json`（每桶上限 800 条按 Frecency 裁剪），受设置「智能记忆常用补全」开关与「清空补全习惯」控制。
   * **首次启动新手教程、`Ctrl+E` 引导与离线速查：** 初始标签页默认保持纯空白编辑器（仅保留 CSS placeholder）；顶部移除通栏绿线，环境色标收敛于连接胶囊圆点与红库微提示；首次启动（`onboarding_completed == false`）弹出 5 页翻页式 Win11 毛玻璃新手教程（支持 `←`/`→`/`Enter`/`Esc`、圆点跳转及设置中心重开）；`Ctrl+E` 在未连库或无有效 SQL 时弹出 Win11 毛玻璃中文轻提示并将焦点回退编辑器；`F1` 唤起 `cheatsheet.js` 离线语法速查库；支持连接记忆（`auto_reconnect_last`、`last_connection_id`、`last_database`、`was_connected`）与异步非阻塞自动重连。
5. **用户反馈数据流（多入口零门槛）：** 支持从「··· 更多」、设置「关于与更新」、`Ctrl+K` 命令面板及报错医生「反馈此问题」触发 `feedback.js`；通过 `get_diagnostic_info` 采集脱敏环境信息并结合当前报错上下文折叠预览于 `<details>` 中；用户无需强制填写即可直达腾讯问卷（点击时自动静默复制信息到剪贴板）、预填 GitHub Issue 链接，或展示/一键复制联系邮箱；外链均经 `open_external_url` 校验（仅放行 `https://` 与 `mailto:`）。

## 4. 核心工程规范与避坑清单

1. **数据精度与协议兼容（Rust → JS）：**
   * 超过 JS 安全整数范围的 `BIGINT` 与 `DECIMAL` 统一序列化为字符串，杜绝精度丢失。
   * 严格区分 `NULL`（前端浅灰斜体标签展示，导出 `INSERT` 还原为 `NULL`）与空字符串 `""`。
   * `BLOB` / 二进制字段不转 UTF-8，直接返回体积占位符（如 `<BLOB 12.4 KB>`）。
   * `mysql_async` 兼容 MySQL 8.0+ `caching_sha2_password` 认证协议。
2. **AST 解析替代正则：**
   * 统一使用 `sqlparser-rs` 解析 SQL 语法树，精准实现**多语句安全切分、三态模式权限拦截、高危操作拦截、手动事务语句识别以及高频命令统计**，避免字符串或注释引发的误判。
3. **三态执行模式与切换状态机（后端唯一状态源）：**
   * 在 `db_manager.rs` 中维护 `ExecutionMode`（`Normal` / `ReadOnly` / `Sandbox`）与 `SessionSafetyState`（含 `mode`、`has_uncommitted`、`is_executing`）：
     * **正常模式（Normal）：** `autocommit = 1`；放行所有合法 SQL，仅对 `DROP`/`TRUNCATE` 及无 `WHERE` 的 `DELETE`/`UPDATE` 弹出高危二次确认。
     * **只读模式（ReadOnly）：** 仅放行 `SELECT`/`SHOW`/`DESC`/`EXPLAIN`/`USE`，本地强拦截一切写入与 DDL；状态栏显示只读保护标识。
     * **沙盒模式（Sandbox）：** 下发 `SET autocommit = 0;`；放行查询与常规 DML，拦截不可逆 DDL（`DROP`/`TRUNCATE`/`ALTER`/`CREATE`）以防 MySQL 隐式提交。
   * **切换流转与防呆：**
     * **执行期锁定：** `is_executing == true` 时禁用模式切换，防止事务竞态。
     * **环境色标与生产只读自动联动：** `connections.json` 支持 `neutral`（默认）、`green`（本地练习库）、`orange`（测试/预发环境）、`red`（生产环境）四色环境标签及可选 `auto_read_only`（默认 `true`，兼容历史配置反序列化兜底）；生产环境（`red`）连接且开启 `auto_read_only` 时自动强制进入 `ReadOnly`（服务端同步下发 `SET SESSION TRANSACTION READ ONLY`）并弹出居中温和通知，用户仍可在顶栏分段开关手动切回正常或沙盒模式，窗口顶部保留 2px 环境色细线增强感知。
     * **脏数据切换拦截：** 从沙盒切向正常/只读时，若 `has_uncommitted == true`，挂起切换并弹出 `<dialog>` 提供“提交并切换 / 回滚并切换 / 取消”三选一；断开连接或退出软件时复用此弹窗兜底。
     * **手动事务同步：** 沙盒下用户手动运行 `COMMIT`/`ROLLBACK` 时自动重置 `has_uncommitted = false`；拦截手动 `SET autocommit = 1` 并提示通过顶部按钮退出沙盒。
4. **异步锁解耦与断连保护：**
   * **防死锁：** 严禁在执行慢查询期间全程持有包含 `connection_id` 和连接配置的同一把大锁。必须将 `connection_id` 与连接配置抽离为独立轻量状态，确保点击“停止”时可立即建立独立短连接发送 `KILL QUERY <id>`。
   * **透明重连与沙盒告警：** 遇 `wait_timeout` 空闲断连时静默重连；若当前处于沙盒模式，重连后必须重置 `has_uncommitted = false`、重新下发 `SET autocommit = 0;`，并弹窗提醒“连接已断开重连，此前未提交的修改已自动回滚”。
5. **本地加密与 CSV 导入安全：**
   * 密码使用 `aes-gcm` 本地加密后存入 `data/connections.json`，**不写入系统凭据管理器**，确保卸载删除目录即零痕迹。
   * CSV 拖拽导入通过 Tauri 原生 `tauri://drag-drop` 获取 `PathBuf`；使用 `encoding_rs` 自动兼容 GBK / UTF-8 BOM 编码；自动建表时所有表名与列名必须使用反引号 `` ` `` 包裹并转义。

## 5. 设置中心与本地配置规范 (`settings.rs` & `settings.json`)

1. **交互入口与形态：**
   * 支持右上角 **`··· 更多` → `设置`**、快捷键 **`Ctrl + ,`** 以及 **`Ctrl + K`** 命令面板唤起。
   * 采用原生 `<dialog>` 统一固定外框尺寸（`min(820px, 92vw) × min(540px, 84vh)`）与左右分栏弹窗（左侧 6 组带平滑指示条导航，右侧 Flex 滚动兜底+切页淡入动画），修改即刻生效，按 `Esc` 关闭；底部提供 **恢复默认**、**确定**、**取消** 按钮。
2. **核心设置分组与记忆字段：**
   * **外观与界面：** 7+1 套主题配色（含 `system` 自动跟随与 `pure-black` 纯黑暗夜）+ 三档视觉性能（`eco` / `balanced` / `liquid`）+ 三位一体 Dock 布局（`bottom` / `left` / `top`）与「Dock 空闲柔和淡化」（`dock_idle_fade`，默认 `true`）；4 组一键外观配方、自定义背景（主题默认/纯色/4 套预设或自定义渐变/本地图片持久至 `data/backgrounds/`）、`bg_overlay_opacity` 遮罩、`ui_transparency` 全局透明、`reading_protection`（阅读区保底防护）与 `allow_full_transparency`、`custom_text_color` / `custom_muted_color`（含低对比度提醒与一键优化）、信息密度（`density`: `compact` / `comfortable` / `spacious`）、表格斑马纹（`table_zebra_stripes`）、精选与自定义 UI 字体/代码字体（`ui_font_family` / `terminal_font_family`）、终端强弱视觉增强、三级独立重置、「点击关闭按钮时」策略及窗口逻辑位置保存。
   * **编辑器与查询：** 查询行数硬截断上限（`100 ~ 2000`，默认 `500`）、Tab 补全开关与缩进宽度（`2` / `4` 空格）、**智能记忆常用补全**开关（`smart_completion_habits`，默认 `true`）及一键「清空补全习惯」入口、执行时自动保存历史 SQL 开关。
   * **安全与执行：** 红色重要库默认模式（默认 `ReadOnly`）、绿色练习库默认模式（默认 `Normal`）、高危操作二次确认开关、报错医生静态预检开关、启动自动重连上次数据库开关（`auto_reconnect_last`，默认 `true`）。
   * **学习与辅助：** 退出自动弹出高频命令总结开关、总结触发阈值（默认 `5` 条有效 SQL）、工具栏按钮悬停快捷键提示开关、「再次阅读新手教程」入口按钮。
   * **数据与存储：** 只读展示并支持一键 **打开所在文件夹 / 复制路径**；以纯 CSS 堆叠式占比条展示 `data/` 总占用及分类明细（WebView 缓存、SQL 历史、配置、临时/日志与受保护凭据 `connections.json` / `.master.key`），明细列表采用每页 2 项共 3 页的轻量翻页控件（刷新保持当前页码），支持分类安全清理（WebView 占锁时自动写入 `.pending_cache_clean` 于下次启动建窗前自动清空）与「SQL 历史最大保留条数」（`max_history_records`，默认 `500`）自动裁剪配置。
   * **连接状态记忆（`connection` 分组）：** 包含 `auto_reconnect_last`（默认 `true`）、`last_connection_id`、`last_database`、`was_connected`（默认 `false`），连接成功或通过 `USE <db>` / 下拉框切库时更新并静默落盘，手动点击「断开连接」时将 `was_connected` 置为 `false` 落盘；学习配置中记录 `onboarding_completed`（默认 `false`）。
   * **关于与更新（`about` & `update` 分组）：** 展示当前应用版本号、GitHub 仓库外链、「检查更新」与「启动时自动检查更新」（`auto_check_update`，默认 `true`）及「意见反馈」快速入口。
3. **持久化机制：**
   * 后端 `settings.rs` 定义 `AppSettings` 结构体（所有字段通过 `#[serde(default)]` 兜底，兼容版本升级），启动时从 `data/settings.json` 读取一次注入内存与前端，修改后异步落盘。

## 6. 路径管理、系统权限与中文目录规范 (`paths.rs`)

所有路径获取必须收口至 `src-tauri/src/paths.rs`，严格遵守以下规则：

1. **全数据根目录集中：**
   * Windows：获取主程序所在目录，所有数据存入同级 `data/`（含 `connections.json`、`snippets.json`、`settings.json`、`completion_habits.json`、`history/`、`backgrounds/`）。
   * **WebView2 缓存重定向：** 创建窗口时通过 `WebviewWindowBuilder::data_directory()` 将缓存强制重定向至 `<安装目录>/data/wv/`（短命名防超长路径），绝不向 `AppData` 遗留垃圾。
   * **Linux `.AppImage` 适配：** 优先检测 `std::env::var("APPIMAGE")` 环境变量，若存在则取 `.AppImage` 文件所在父目录创建 `CueSQL_data/`，避开 `/tmp/.mount_*` 只读挂载点；否则回退至 `current_exe()` 父目录。
2. **中文路径与超长路径免疫：**
   * 使用 `dunce::canonicalize()` 剥离 Windows `\\?\` 路径前缀，防止 WebView2 初始化白屏。
   * 后端文件操作全程使用原生 `PathBuf`，禁止随意 `.to_str().unwrap()`；Windows Manifest 开启 `longPathAware`。
3. **启动写入权限探活：**
   * 软件启动第一步尝试在 `data/` 下创建并删除 `.perm_check` 临时文件；若无写入权限，立即弹出原生中文提示框引导用户将文件夹移至可写目录，绝不静默闪退。

## 7. 安装程序与零残留精准卸载方案

* **Windows（NSIS 单文件 `CueSQL-Setup.exe`）：**
  * `.cargo/config.toml` 配置 `target-feature=+crt-static` 静态链接，消除 `vcruntime140.dll` 缺失报错。
  * `tauri.conf.json` 配置：`targets: ["nsis"]`、`webviewInstallMode: { type: "embedBootstrapper" }`（自动检测补齐 WebView2）、`installMode: "currentUser"`、`languages: ["SimpChinese"]`。
  * **路径安全校验：** 安装路径自动追加 `\CueSQL` 子目录，禁止安装在磁盘根目录（如 `D:\`）与 `C:\Program Files` / `C:\Windows`。
  * **精准白名单卸载（`hooks.nsh`，必须保存为 UTF-8 with BOM）：** 卸载确认页提示“卸载将清除所有 SQL 历史记录，请提前备份 `data` 文件夹”；严禁裸写 `RMDir /r "$INSTDIR"`，改为精准删除主程序、`uninstall.exe` 与 `RMDir /r "$INSTDIR\data"`，最后执行非递归 `RMDir "$INSTDIR"`（仅目录为空时移除），彻底杜绝误删用户其他文件。
* **Linux：**
  * 发布 `.AppImage` / `.tar.gz` 便携单文件，删除所在目录即 100% 零残留。

## 8. 标准目录结构

```text
CueSQL/
├── ARCHITECTURE.md               # 本架构与开发规范
├── PROGRESS.md                   # 开发进度交接单（防断档）
├── DEVELOPMENT_WORKFLOW.md       # 分阶段执行手册与救急指南
├── .gitignore                    # Git 忽略清单（含 target/、data/、CueSQL_data/、*.log、*.key）
├── .cargo/config.toml            # Windows 静态链接配置（阶段四引入）
├── assets/
│   ├── icon.svg                  # 「C 字环绕笑眼小猫」纯矢量 Logo 源文件
│   └── icon.png                  # 1024px 透明圆角 PNG 图标源
├── ui/                           # 纯原生前端目录
│   ├── assets/icon.png           # 前端 Favicon 与「关于与更新」Logo 资源
│   ├── index.html                # 主页面（含报错/确认/设置/关闭选择/更新详情/快速历史 Popover/Toast/原生 <dialog>）
│   ├── css/
│   │   ├── tokens.css            # 全主题颜色变量、三阶同心圆角、字体栈、密度与透明度令牌
│   │   ├── base.css              # 全局基础样式、环境色顶线、专注模式、View Transitions 波纹/交叉淡入动画
│   │   ├── layout.css            # 三位 Dock/主工作区布局、窄屏抽屉响应、矮屏双栏防压扁与超宽阅读上限
│   │   ├── components.css        # 弹窗/Top-Layer Popover/圆角取色器/速览浮层/专注退出胶囊/三态开关与 Dock 组件
│   │   └── views.css             # 表数据视图、表设计器、ER 图、设置中心配方/预览卡片与斑马纹视图样式
│   ├── js/
│   │   ├── state.js              # 多类型标签（sql/table-data/table-design/er-diagram）、滚动条/环境色状态
│   │   ├── api.js                # Tauri invoke 通信与事件监听封装
│   │   ├── motion.js             # 280Hz GPU 合成动效内核（runMotion/animateFlip/runViewTransition/animateHeight/createRafThrottled + 通道化 interruptAndReplay 打断重播引擎）
│   │   ├── overlay-manager.js    # 统一 Top-Layer 浮层与展开栈（单一状态源、LIFO Esc、模态内挂载、四边视口夹紧）
│   │   ├── editor.js             # CodeMirror 6 与 Tab 补全封装
│   │   ├── custom-select.js      # Top-Layer popover="manual" 自定义下拉控件（模态内挂载、四边界避让与 Esc 分层）
│   │   ├── context-menu.js       # Top-Layer 动态右键菜单控制器
│   │   ├── color-picker.js       # 自研圆角三滑块 HSV + 预设 + Hex 输入 Top-Layer 取色面板
│   │   ├── cell-peek.js          # 表格长文本/JSON 悬停+双击只读速览 Top-Layer 浮层（带格式化与复制全文）
│   │   ├── dock.js               # 底部悬浮 / 左侧垂直悬浮 / 经典顶栏三位一体快捷栏与专注模式触发
│   │   ├── table-data-view.js    # 表数据可视化浏览、排序分页与行内安全编辑
│   │   ├── table-design-view.js  # 表结构可视化设计器与实时 DDL 预览
│   │   ├── er-diagram-view.js    # 纯原生 SVG 库级 ER 关系拓扑图
│   │   ├── modals-v3.js          # 表数据生成（Mock Data）与流式 .sql / CSV 导入导出弹窗
│   │   ├── export-utils.js       # CSV / JSON / SQL / Markdown 多格式导出工具
│   │   ├── settings.js           # 设置中心、4 组配方、透明/对比度保护、字体/密度/斑马纹实时联动与三级重置
│   │   ├── cheatsheet.js         # F1 离线语法速查库（82+ 条目与模糊检索）
│   │   ├── onboarding.js         # 首次启动 5 页翻页式新手教程卡片
│   │   ├── feedback.js           # 多通道用户反馈弹窗、脱敏诊断折叠预览与剪贴板静默复制
│   │   ├── updater.js            # 启动静默更新检查、Win11 推送卡片、多源回退与重启前沙盒拦截
│   │   ├── storage.js            # 数据与存储总览堆叠占比条、统一垂直滚动分类安全清理（含 backgrounds/）
│   │   ├── spatial-nav.js        # 双轨空间键盘导航引擎（含 Top-Layer 浮层作用域与 2D 最近邻寻路）
│   │   └── ui.js                 # 主工作台调度、标签重命名、专注写码模式(Ctrl+Shift+Z)、弹窗平滑高度与快捷键守卫
│   └── vendor/                   # 离线化 Tailwind CSS 与 CodeMirror 6
└── src-tauri/
    ├── Cargo.toml                # Release 体积优化与 tray-icon / updater / process 依赖
    ├── tauri.conf.json           # Tauri 2.0、应用图标/打包配置与 updater 端点/公钥配置（HuJunRong1210/CueSQL）
    ├── capabilities/default.json # Tauri 2.0 窗口/事件/updater/process 权限配置
    ├── icons/                    # 多帧 icon.ico、.icns 与全尺寸 PNG 图标资源包（C 字笑眼小猫 Logo）
    ├── nsis/hooks.nsh            # NSIS 安装防呆、同/异路径覆盖迁移 data/ 与零残留卸载钩子（UTF-8 BOM）
    └── src/
        ├── main.rs               # 启动前缓存清理钩子、系统托盘（TrayIconBuilder）、单实例命令行消费、窗口防出屏回退与 DWM 染色
        ├── paths.rs              # 集中路径管理（data/、backgrounds/）、dunce、权限探活
        ├── settings.rs           # AppSettings（含透明度/阅读保护/密度/斑马纹/字体/DPI 工作区多屏回退）与 settings.json 读写
        ├── windows_taskbar.rs    # Windows 任务栏 Jump List（新建 SQL/设置/显示隐藏）安全 COM 构造与唤醒
        ├── workbench.rs          # v3 工作台命令（表数据读写/DDL 生成/流式导入/Mock 造数/ER 拓扑图）
        ├── env_check.rs          # 环境自检（UTF-8、本地 3306 端口探活）
        ├── crypto.rs             # aes-gcm 本地密码加解密
        ├── db_manager.rs         # 连接管理、四色环境与生产自动只读联动、三态状态机、懒加载元数据、截断、强停
        ├── error_doctor.rs       # 静态预检 + 18+错误码中文诊断 + 连接错误中文翻译 + 模糊猜词与一键修复
        ├── analyzer.rs           # sqlparser AST 分析、高频命令统计与教学字典
        ├── completion_habits.rs  # 基于 sqlparser AST 与 Frecency 的自主学习补全权重引擎与防抖存储
        ├── feedback.rs           # 脱敏环境诊断采集（get_diagnostic_info）与外链协议白名单校验（open_external_url）
        ├── storage.rs            # 本地自动生成文件分类扫描（含 backgrounds/）、防越界清理与历史裁剪
        └── updater.rs            # Tauri 2.0 在线更新检查、下载验签进度推送与安全重启（tauri-plugin-updater + process）
```

## 9. 分阶段功能清单

### 阶段一（V1.0 核心骨架）
* `paths.rs` 路径集中、缓存重定向与写入权限探活；`settings.rs` 后端配置结构体与 `data/settings.json` 默认值读写（暂不画设置界面）；`env_check.rs` 启动自检（`F5`）。
* 连接管理（`aes-gcm` 本地加密 + 环境色标）与双退出（断开 MySQL `Ctrl+Shift+D` / 安全退出 `Ctrl+Q`）。
* 异步元数据拉取 + CodeMirror 6 Tab 智能补全；侧边栏右键表名“预览前 100 行”与“查看建表语句”。
* 多标签页与 `data/history/*.sql` 历史管理（`Ctrl+N` 新建 / `Ctrl+O` 打开历史，运行自动保存）。
* `Ctrl+Enter` 选中/当前语句执行（截断保护 + 毫秒耗时）与独立短连接 `KILL QUERY` 强停慢查询。

### 阶段二（V1.1 安全防呆与极速报错医生）
* `error_doctor.rs`：执行前预检（中文标点、未闭合引号/括号、关键字拼写纠错）+ 执行后 15+ 高频错误码中文诊断 + 1054/1146 元数据模糊猜词生成 `fixed_sql`；终端纯文本打印 + 原生 `<dialog>` 弹窗（`Enter` 一键修复重跑，`Esc` 关闭）。
* 基于 `sqlparser-rs` 实现**三态执行模式（正常 / 只读 / 沙盒）与完整切换状态机**：包含执行期锁定、色标智能联动（红库默认只读）、沙盒未提交脏数据切换/断开/退出拦截，以及断连重连告警。
* 为 `error_doctor.rs` 与 `sqlparser-rs` 权限拦截/模式状态机编写完备的 `cargo test` 单元测试。

### 阶段三（V1.2 设置中心、学习闭环、体验打磨与离线化）
* **设置中心（`settings.js` + 原生 `<dialog>`）：** 实现 `Ctrl + ,` 唤起的左右分栏设置弹窗，完整接入外观、编辑器、安全、学习与数据存储 5 大分组配置项（含实时生效、打开数据目录、清空历史、恢复默认与“再次阅读新手教程”）。
* `analyzer.rs`：Top 5 高频命令学习总结（`Ctrl+L`）与 Markdown 导出（退出达阈值自动提醒，受设置项控制）。
* 按需 `EXPLAIN` 性能体检（`Ctrl+E`）、`F1` 离线模糊搜索语法速查（`cheatsheet.js` 60+ 实用条目）、`Ctrl+K` 全局快捷搜索、首次启动 5 页翻页式新手教程（`onboarding.js`）。
* 拖拽 CSV（兼容 GBK/UTF-8 BOM）自动推断类型建表导入；结果表本地排序/过滤、双击单元格展开长文本、多格式一键复制（Markdown / `INSERT` / JSON / CSV）、SQL 一键格式化（`Ctrl+Shift+F`）。
* Win11 Fluent 视觉与 7 套主题配色（默认 `light`，新增 `pure-black` 纯黑暗夜快捷切换，DWM 染色同步原生标题栏）、连接状态记忆与非阻塞自动重连、连接报错全链路中文翻译、根 `rem` 高 DPI 缩放、矢量图标重绘（`assets/icon.svg` + 7 帧 `icon.ico`）、`Ctrl+E` 中文引导提示、历史快速 Popover、沙盒展开动画与前端资源彻底离线化（`ui/vendor/`）。
* 补齐 `tauri.conf.json` 在线更新仓库地址（`HuJunRong1210/CueSQL`），并落地零运维多通道用户反馈系统（`feedback.rs` + `feedback.js`）：脱敏诊断采集、`<details>` 折叠预览、零门槛腾讯问卷/GitHub Issue/邮箱展示复制与报错医生联动入口。

### 阶段四（打包、端内更新、存储管理与双平台发布）
* 配置 `Cargo.toml` Release 体积优化、`tauri.conf.json` 与 `nsis/hooks.nsh`（UTF-8 with BOM 安装防呆与 `$UpdateMode` 精准卸载），接入 `tauri-plugin-updater` + `updater.rs` + `updater.js` 端内在线更新、`storage.rs` + `storage.js` 本地自动存储空间管理与 GitHub Actions 自动签名发版，完成 Windows NSIS 单文件与 Linux 便携包零残留验收发布。

### 阶段五（V2.0.0 正式开源里程碑）
* **MIT 开源合规与仓库门面**：新增根目录 `LICENSE`（MIT，Copyright 2026 `HuJunRong1210`）与 `.github/ISSUE_TEMPLATE/`，完善 `README.md`、`.gitignore` 敏感资产过滤，清理前后端死代码与 Clippy 告警并补齐核心“为什么”注释。
* **MySQL 26.7+ EXPLAIN 兼容**：`rewrite_explain_query` 统一注入 `EXPLAIN FORMAT=TRADITIONAL`（保留显式 `FORMAT=` / `ANALYZE` 与 MariaDB `1064` 回退），并在 `TREE` 纯文本场景启用 `is_raw_tree` 等宽展示防误判。
* **多源更新兜底与 NSIS 智能迁移**：`updater.rs` 实现 `ghfast.top` 镜像优先 + 官方回退、超时/重试区分与手动下载兜底；`hooks.nsh` 升级为注册表识别已有安装、托盘进程占用检测、跨盘 `CopyFiles` 安全迁移 `data/` 与非递归安全清理，配合系统托盘与存储管理模块达成 `v2.0.0` 正式发版。

### 阶段六（V2.1.0 前端无障碍与 UI/UX 精修）
* **焦点对比度与单层 Fluent 交互**：按钮/页签仅 `:focus-visible` 展示 2px 焦点环（排除 `.cm-content` 与滚动容器裁切），表单输入与 `<select>` 保持干净单层底线/框线；`dark`/`pure-black` 下 `.btn-danger`、`storage-protected-badge` 与全主题 `.cell-null`/`.cell-empty-str` 均满足 WCAG AA 对比度。
* **双轨全局空间键盘导航（`spatial-nav.js`）**：严格隔离编辑区与表单输入原生按键，保留库表树 `treeitem` 语义，并在 `<dialog open>` / 浮层菜单 / 设置网格 / 工具栏内执行 2D 几何最近邻导航；高危弹窗默认聚焦安全取消按钮并明确操作动词，辅助弹窗关闭后自动归还编辑器焦点并防止叠窗。
* **高缩放一致与视觉轻量精修**：设置中心外框与内部控件统一转为 `rem`，「数据与存储」取消翻页改用统一垂直滚动；全界面对齐 `tabular-nums` 与 `1.75` SVG 线宽，区分元数据加载 spinner 与未连接引导空态，并在 `#dlg-message` 增加「复制内容」按钮。
* **稳定性加固（`v2.1.1`）**：`main.rs` 注册 `install_panic_hook` 将异常崩溃记录追加至 `data/crash.log`；`db_manager.rs` 通过 `skip_leading_sql_ws_and_comments` 与 `strip_ascii_keyword_ci` 彻底消除 EXPLAIN 预处理的多字节 UTF-8 切片 panic，`hooks.nsh` 严格维持 UTF-8 with BOM 编码。

### 阶段七（`v3.0-workbench` 工作台重构与体验精修）
* **工作台可视化能力全量落地**：新增表数据可视化视图（懒加载元数据、`LIMIT N+1` 轻量分页、PK/UK 安全门禁、脏值高亮与 DDL/DML 预览）、可视化表设计器、纯原生 SVG ER 关系图、智能测试数据生成（Mock Data）与 `.sql` 流式导入导出。
* **三位一体 Dock、外观系统与全主题三档磨砂**：`bottom`/`left`/`top` 布局、7+1 全主题配合 `eco`/`balanced`/`liquid` 三档磨砂、`ui_transparency` 全局透明 + `reading_protection` 保护与 `allow_full_transparency`、主题波纹/交叉淡入切换、4 组一键配方、三级独立重置与自研圆角三滑块取色面板。
* **Windows 深度体验与多分辨率工作流**：所有浮层统一升级至 Top-Layer `popover="manual"`（含 `dialog[open]` 内挂载防 `inert`、分层 `Esc` 与边界钳位）；支持外接屏断开居中回退与 `800×600`~`2560×1080` 自适应布局；落地信息密度、专注写码模式（`Ctrl+Shift+Z`）、红库生产环境自动只读开关、表格斑马纹 + 长文本/结构化内容速览浮层及精选 UI/代码字体配置；接入 Windows 任务栏 Jump List 与单实例跳转唤醒。

## 10. 《前端统一交互、高刷 GPU 合成动效与视觉令牌规范》

1. **统一动效内核（`ui/js/motion.js`）**：
   - 所有容器位移、滑出、显隐与切页入场统一走 `runMotion(key, el, keyframes, options)`，仅插值 `transform: translate3d(...)` 与 `opacity`，严禁在主线程或 WAAPI 中逐帧插值 `width`/`height`/`margin`/`padding`/`left`/`top`/`grid-template-columns`/`box-shadow`。
   - 连续快速触发同一组件时，必须通过同 key 递增令牌并即时 `.cancel()` 旧动画，动态管理 `will-change`，禁止使用 `void el.offsetWidth` 强制重排或依赖 `transitionend` 锁状态。
   - **三步读写分离 FLIP（`animateFlip`）**：先批量 `getBoundingClientRect()` 读，再统一写 DOM/Class 提交最终布局，再批量读新矩形并以反向 `translate3d` 零重排归位。
   - **唯一主题切换入口（`runViewTransition`）**：全项目仅允许在 `motion.js` 中调用 `document.startViewTransition`，必须在回调内同步修改主题 DOM；并发切换先 `.skipTransition()`，坐标 `NaN` 兜底取触发锚点中心或视口中心。
   - **视觉离场替身同帧同步进退场规范**：Dock 三布局互切（`bottom ↔ left ↔ top`）禁止在切换布局类名与启动 `el.animate(..., { fill: "both" })` 之间插入 `requestAnimationFrame`、`setTimeout` 或微任务。切模式前先读取旧位置并挂载无 `id`、`pointer-events: none`、`aria-hidden="true"` 的 `position: fixed` 离场视觉替身，同一同步帧内提交目标布局并对替身与新元素同步起播 `fill: "both"` 合成动画；动画结束或连点打断时立即 `.remove()` 销毁替身。
   - **全主题统一 `::view-transition-new(root)` 置顶规则**：触发仅认精确主题 ID（`prevThemeId !== nextThemeId`），严禁仅按 `isDark` 极性判定或反转层级；全局固定 `::view-transition-old(root)` 置底静止（`z-index: 1; animation: none; mix-blend-mode: normal`），`::view-transition-new(root)` 永远置顶进场（`z-index: 2; mix-blend-mode: normal`），分别在 `liquid` 播 `560ms` 点击坐标波纹、`balanced` 播 `380ms` 平滑淡变、`eco` 播 `220ms` 极速淡变。
   - **优雅放缓全局动效节奏与速率曲线**：主落位 `cubic-bezier(0.32, 0.72, 0, 1)`、`liquid` 弹性 `cubic-bezier(0.22, 1.08, 0.36, 1)`、淡入淡出 `cubic-bezier(0.25, 0.1, 0.25, 1)`；微交互 `240–280ms`、浮层/弹窗/高度过渡 `320–380ms`、侧栏与 Dock ↔ 顶栏同步进退场/FLIP `380–460ms`（`eco` 与减弱动态保持轻快/直切）。
   - **全链路 GPU 合成切换动效**：覆盖自定义背景叠加淡变（`bg:crossfade` `360ms`）、设置左侧导航与内容微上浮（`260ms`）及背景四模式高度伸缩、SQL 多标签关闭/新建 `FLIP` 补位与切页 `180ms` 淡入、专注写码模式顶栏/Dock/侧栏三边同步退场归位（`380–400ms`）、小贴士「换一批」与结果/执行计划 `220ms` 轻柔淡变，以及三态运行模式分段滑块 `260ms` WAAPI `translate3d` 平移。
   - **全刷新率旗舰动效同源规范（60Hz–280Hz+）与分层降载**：所有 JS 动画基于真实物理毫秒时长（WAAPI）与 `requestAnimationFrame` 时间戳驱动，统一采用单调无过冲曲线 `cubic-bezier(0.25, 1, 0.5, 1)`（禁止 `> 1.0` 过冲），`visibilitychange` / `blur` 时自动暂停后台流光与空闲定时器。大面积常驻工作区（编辑区、结果区、悬浮侧栏、吸顶表头）禁用 `backdrop-filter` 与强重绘模糊，仅 `liquid` 档小面积浮层（顶栏、Dock、菜单、弹窗）保留轻量磨砂。
   - **右侧 Dock 布局、编辑卡一体化与侧栏双态**：Dock 布局支持「底部悬浮 / 右侧悬浮 / 经典顶栏」（兼容旧 `"left"` 自动迁移为 `"right"`），经典顶栏工具组配备 `#btn-toggle-sidebar` 侧栏开关；右侧 Dock 采用 `height: auto` 紧凑包裹，所有锚定浮层向左展开（`dockLeft - 12px`），常规工作区底部（`+58px`）与右侧（`+62px`）预留独立安全通道；标签栏与编辑区整合为单层 `.editor-card`，`.result-pane` 单层绘制并裁切圆角；侧边栏永久左锚点并支持「默认悬浮抽屉 + 图钉 📌 左侧静态停靠」双态切换（零 FLIP 推挤）；已彻底移除专注写码模式及关联热区。
   - **7 主题渐变联动与原生虚拟滚动**：移除 `system` 主题，7 套独立主题均内置专属渐变预设并支持 `gradient_follow_theme` 自动联动与手动自定义共存。>60 行查询结果启用原生虚拟滚动与 `tbody` 事件委托；`data/` 持久化统一走 `paths::atomic_write_bytes`（同目录 `.tmp.<pid>` + `sync_all()` + `rename`），`sqlparser` AST 检测到 DDL 时精准失效内存元数据缓存。
   - **设置列表增量更新与下拉 WAAPI 规范**：设置中心操作控件仅做增量属性与状态更新（严禁整块 `innerHTML` 重建打断动画）；设置内及全局所有自定义下拉统一走 `custom-select.js` + `overlay-manager.js`（`popover="manual"` 挂载于活跃 `<dialog open>` 内部、外框 `overflow: hidden` + `.cs-menu-scroll` 窄幅圆角滚动条、WAAPI `scale`/`translate3d` 按 `transform-origin: top/bottom` 展开、LIFO `Esc`）。
   - **左侧 Dock 物理 Flex 居中与幂等状态同步**：左侧/底部悬浮 Dock 统一置于外层 `.cuesql-dock-rail` 物理 Flex 居中轨道内（废弃脆弱 `top: 50%; translateY(-50%)`），`syncDockState` 对同状态保存配置/窗口缩放执行严格幂等守卫并清理临时内联样式。
   - **高频指针合帧（`createRafThrottled`）**：所有 `pointermove` / `mousemove` 监听器（Dock 磁吸、拖拽分栏、自定义下拉悬停、ER 图拖拽）必须通过 `createRafThrottled` 合并至每帧最多 1 次执行。
2. **顶栏三段式与唯一「更多功能 (···)」菜单 + 统一浮层栈（`ui/js/overlay-manager.js`）**：
   - 顶栏采用严格三段式：左侧固定核心执行与安全链路（运行 → 连接状态 → 默认库 → 三态分段 → 沙盒提交/回滚）；中间 `flex: 1 1 0%` 居中通知胶囊严格避让左右；右侧工具组仅在经典顶栏模式显示。全界面严格保持唯一「更多 ···」入口（Dock 模式在 Dock 内，顶栏模式在顶栏右侧），顶部平铺直点 `[浅色 | 暗色 | 护眼]`，底部承载「断开连接」（保留沙盒未提交确认）。
   - 凡悬浮菜单、下拉框、取色面板与长文本速览，一律由 `overlay-manager.js` 托管，以 `aria-expanded` 与栈数组为单一状态源，采用容器级事件委托 + `AbortController`。
   - `<dialog open>` 内触发的 `popover="manual"` 浮层必须经 `resolvePopoverMountTarget` 挂载到活跃 `<dialog open>` 内部，防止被 `inert` 屏蔽交互；统一执行 `clampPopoverToViewport` 四边防越界与 LIFO 捕获 `Esc` 逐层关闭。
3. **280Hz CSS 合成与 iOS 26（Liquid Glass）同心圆角体系**：
   - **iOS 26 圆角几何体系**：`--radius-pill: 999px`（Dock 外壳、三态分段及滑块、连接/状态/通知胶囊、主操作按钮、主题三选项与渐变自定义按钮）；`--radius-lg: 24px` + `@supports (corner-shape: squircle)`（`<dialog>`、下拉、取色、右键、更多功能、速览浮层）；`--radius-md: 14px` / `--radius-sm: 8px`（严格满足 `内圆角 = 外圆角 - 间距` 同心法则），彻底消除外圆内方割裂感。
4. **《四层统一表面透明度梯度规范》**：
   - **L1 骨架控制层（`--surface-l1`）**：顶栏、左侧对象栏、标签栏与状态栏严格随全局 `--control-alpha-pct` 联动。
   - **L2 主工作区与空状态层（`--surface-l2` / `--surface-l2-card` / `--surface-kbd`）**：编辑器、工作视图与空状态「实用小贴士」卡片、`<kbd>` 徽章随 `--reading-alpha-pct` 联动（遵循阅读区保护与全透解锁开关），小贴士卡片与 `<kbd>` 统一采用半透明玻璃底色与 `1px` 镜面高光内描边。
   - **L3 弹窗与悬浮浮层（`--surface-l3` / `--dialog-backdrop-bg`）**：所有 `<dialog>`、下拉、取色、右键、更多功能、速览与 Dock 随 `--overlay-alpha-pct` 联动并保留最低可读保底（`liquid >= 52%`、`balanced >= 58%`、`eco >= 88%`），`<dialog>::backdrop` 采用极轻柔和半透明遮罩以免遮暗透出壁纸。
   - **L4 容器内嵌套子卡片层（`--surface-l4` / `--surface-l4-hover` / `--surface-l4-border`）**：设置中心分组卡片、背景子面板、主题卡片、F1 手册卡片、连接/学习/存储子卡、输入与选择控件严禁独立实色，统一采用相对父容器的轻量微透叠层（浅色柔白微透、深色低不透明度柔光微透 + `1px` 描边）。
   - 严禁出现 `zoom:`、`transition: all` 或任何触发布局重排的 CSS `transition` 属性；`liquid` 档 `--glass-blur` 上限控制于 `12px–16px`。
   - 重型滚动子树（`.result-table-wrap`、`.schema-tree`）启用 `contain: layout style paint`；`.cm-host` 仅启用 `contain: layout style`（严禁加 `paint`，避免 `position: fixed` 的 `.cm-tooltip-autocomplete` 被裁切）。
   - 每次改动后运行 `node scripts/ui-audit.mjs` 完成静态与契约自动体检。
5. **《结构分栏无过冲缓动铁律》**：
   - **悬浮可轻弹，结构零过冲**：`cubic-bezier(0.22, 1.08, 0.36, 1)` 等 `y2 > 1.0` 的弹性曲线只允许用于 Dock、浮层、菜单、Toast 等悬浮元素；侧边栏开关、主工作区（命令框 + 结果/输出框）、分栏布局补偿与 Dock ↔ 顶栏切换中的结构位移一律使用单调无回弹曲线 `cubic-bezier(0.25, 1, 0.5, 1)`，固定 `360ms`（`motion.js` 导出 `EASE_STRUCTURAL` / `STRUCTURAL_DURATION_MS`）。
   - **终点坐标与最终布局严格同源**：分栏补偿位移量必须精确等于「侧边栏宽度 + 分栏拖动条宽度」，动画结束时清除 `transform` 所回落的布局坐标必须与最后一帧完全一致；严禁先播放侧栏动画、结束后再用 FLIP 二次重排，导致命令框与输出框弹跳。
   - **可逆连点**：展开/收起动画读取当前 `transform` 实测值作为反向起点，快速连点时平滑折返；收起动画以 `fill: both` 保持终点，待侧栏与主区两个动画全部结束后再统一折叠布局并清除动画，避免任一元素先结束造成单帧闪跳。
   - **同状态幂等守卫不得误杀编排**：Dock 三布局切换期间，设置中心实时预览触发的 `activeKeys` 同状态同步必须识别 `dockChoreoActive` 并跳过清理分支；切换入口先读取 `data-dock-position` 实际渲染旧值，`prevMode !== nextMode` 才启动离场替身与入场编排。
6. **《全主题联动滑块与全局定制滚动条规范》**：
   - **滑块主题化**：所有 `input[type="range"]`（渐变方向、界面透明度、背景柔和遮罩、编辑器/结果表字号、界面缩放及取色面板色相/饱和/明度）统一采用 `-webkit-appearance: none` 自绘轨道与滑钮；已滑过填充部分与滑钮底色绑定 `var(--accent)`，描边/高光绑定 `var(--accent-strong)`，悬停滑钮微放大；`--range-progress` 由 `settings.js` 的 `syncRangeFill` 实时换算，切换主题后所有滑块自动呈现对应主色（薄雾淡紫为紫色、海洋蔚蓝为蔚蓝等）。
   - **设置高度过渡复用反馈弹窗机制**：设置中心内联面板（如全局背景 4 模式）切换高度时，复用「意见反馈」弹窗同一套 `animateHeight` 测量/WAAPI 过渡（读取旧高 → 同步改 DOM → `height:auto` 测量新高 → 插值 → 清理内联高度），滚动容器固定 `overflow-anchor: none`，严禁叠加 `translateY` 上飘位移。
   - **全局滚动条一致**：`base.css` 顶层统一 `::-webkit-scrollbar` 为 `6px` 细窄、透明轨道、圆角半透明覆盖式滑块，随 `--scrollbar-thumb` / `--scrollbar-thumb-hover` 自适应深浅主题；强制 `::-webkit-scrollbar-button { display:none; width:0; height:0; }` 消除上下三角按钮；下拉菜单、设置中心、对象树、结果表与代码编辑器不得再单独写死浅灰厚重滚动条。
   - **原生数字微调箭头清理**：全局隐藏 `input[type="number"]::-webkit-inner-spin-button` 与 `::-webkit-outer-spin-button`，避免深色主题出现刺眼白块。
7. **《浮层全窗口安全区夹紧与动态高度钳制规范》**：
   - `overlay-manager.js` 的 `getOverlaySafeArea()` 以「顶部标题栏底边 + 底部 Dock 顶边 + 左侧 Dock 右边」为单一安全区事实源，四边固定预留 `12px`；计算 Dock 边界时优先读取 `.cuesql-dock-rail` 的最终布局坐标，避免进退场 `translate3d` 或缩放让浮层压住落位后的 Dock。
   - 底部 Dock 触发的浮层强制在 Dock 正上方弹出（底边锚定 `bottomDockTop - 12px`）；左侧 Dock 触发强制在 Dock 右侧弹出（左边锚定 `leftDockRight + 12px`）；所有浮层统一执行 `maxHeight = safeBottom - safeTop` 动态钳制，外框保持完整圆角，内部列表使用统一 6px 细滚动条。
   - 浮层关闭统一走 `runOverlayClose`：`scale(0.95)` + 反向轻移 `6px` + `opacity: 1 → 0`，固定 `220ms`，播完再隐藏或销毁；重新打开时通过 `cancelOverlayClose` 取消未完成的退场，防止旧关闭回调误隐藏新浮层。
   - Dock ↔ Dock / Dock ↔ 经典顶栏使用「离场视觉替身 + 真实新布局」同帧双轨：替身锁定旧视口坐标向旧边界滑出（`340ms`），真实新 Dock 以 `fill: "both"` 从新边界弹出（`380ms`）；切至经典顶栏时 `animateFlip` 让位（`420ms`）并从顶部 `translate3d(0, -140%, 0)` 以 `15ms` 微错峰下弹工具图标；连点统一清理替身与动画。
8. **《分裂运行胶囊与结构分栏零补偿单轨过渡规范》**：
   - 顶栏运行区统一为「▶ 运行 | ▾」一体式绿色分裂胶囊：左侧主体保持 Ctrl+Enter 肌肉记忆，右侧 ▾ 打开 7 项运行菜单（当前/全部/仅选中/格式化/EXPLAIN/大白话拆解/停止）；「更多功能」不再重复 EXPLAIN 与格式化。
   - 侧边栏开合**严禁**再对 `.main-pane` 叠加任何 `translate3d` 补偿；只允许对侧栏外层宽度做单轨 WAAPI 过渡（`340ms`、`cubic-bezier(0.25, 1, 0.5, 1)`），侧栏内部容器以 `--sidebar-anim-width` 锁定固定宽度并由外层 `overflow: hidden` 裁切；分隔条宽度同步 4px ↔ 0 过渡，终点坐标与最终分栏布局像素级一致。
   - 顶栏中央通知文本升级为上下交错淡入淡出：旧文案 `-8px / 160ms` 淡出、新文案 `+8px / 260ms` 浮入，外层裁切；胶囊宽度随文案长度做同曲线呼吸；成功/报错/进入沙盒时以独立光晕层 `opacity` 呼吸 `420ms`，不使用 box-shadow 过渡。
9. **三项轻量学习模块架构**：
   - **SQL 大白话执行顺序拆解**：新增 `analyzer::analyze_sql_plain`，直接使用 `sqlparser` AST 提取 FROM/JOIN/WHERE/GROUP BY/HAVING/SELECT/ORDER BY/LIMIT 并按 MySQL 真实执行顺序生成中文讲解；在 AST 层识别「LEFT JOIN 后 WHERE 过滤右表」「SELECT * / 非分组列与 GROUP BY 冲突」等易错点；前端 `#dlg-sql-plain` 玻璃弹窗与运行菜单/编辑器右键菜单双入口。
   - **沙盒变更前后 Diff**：`db_manager.rs` 在沙盒执行 UPDATE/DELETE/INSERT 前抓取受影响行快照（按主键定位），执行后抓取新值并记录 `SandboxChange`；`get_sandbox_changes` 返回结构化字段差异，前端 `#dlg-sandbox-diff` 双栏高亮展示新增/修改/删除，并作为「提交前确认摘要」入口；COMMIT/ROLLBACK、切模式、重连与换连接时清空记录。
   - **SQL 错题本**：`Ctrl+L` 学习总结新增「高频命令统计 | SQL 错题本」分段页；失败 SQL 按语法错误、字段/表不存在、分组聚合冲突、外键/唯一约束等类别归组，持久化于本地 WebView 数据目录（`data/wv/`），展示频次、最近语句、通俗原因与建议写法，支持两步确认清空。
10. **《专注写码模式全屏铺满与边缘悬浮呼出规范》**：
   - **全屏铺满**：`data-zen-mode="on"` 时仅保留标签栏与编辑器；顶栏、侧栏、分隔条、结果面板、结果分隔条与快捷栏轨道全部退出布局（`display:none`），`.workspace` 的 `padding`/`gap` 强制归零，`.main-pane` 撑满窗口，`.editor-pane` 以 `flex:1 1 auto` 纵向占满剩余高度；不论底部 / 左侧 / 经典顶栏布局，左侧 Dock 预留 68px 与底部预留均在专注模式清零。
   - **同帧 FLIP 进退场**：进入前记录主区 `firstRect`，克隆顶栏/侧栏/结果/Dock 纯视觉离场层（固定原位、去 id、`pointer-events:none`、`z-index:92`），同一同步栈内提交全屏布局并按 `dx/dy/sx/sy` 对 `.main-pane` 做 320ms FLIP；各替身同时向上/左/下/Dock 边缘滑出淡隐，结束销毁并 `requestMeasure()`。退出时同帧恢复侧栏开合、结果高度与原 Dock 模式，主区与四边面板以同一 `cubic-bezier(0.25, 1, 0.5, 1)` 反向归位。
   - **边缘悬浮呼出**：专注模式全程仅激活 8px 隐形边缘检测；上边缘呼出 fixed 顶栏覆盖层，下/左边缘按当前 Dock 布局呼出对应悬浮 Dock，均不参与布局、不挤压命令框。控制层打开期间 `overlay-manager` 任一子浮层存在或指针在面板内时锁定显示；离开后经 320ms 防抖再以 260ms 同曲线滑回边缘。重入通过 `zen:overlay` 令牌取消未完成动画并从当前帧反向衔接。
   - **LIFO Esc 与三档一致**：Esc 依次关闭浮层 → 收起边缘临时控制层 → 退出专注模式；`eco` / `balanced` / `liquid` 共用同一套全屏布局、FLIP 与边缘呼出参数。
   - **运行分裂胶囊主题同步**：运行主按钮、▾ 触发按钮与分割竖线分别绑定 `--btn-primary-bg/fg`、`--btn-primary-hover/active`、`--accent-contrast` 与半透明对比线；`liquid` 档外光晕使用 `--accent-tint`，不再使用任何固定绿色值。
11. **《通道化打断重播、零阻塞即时响应与渐进渲染规范》（第 9 轮）**：
   - **通道台账（`motion.js`）**：每个交互通道（`runMode` / `focusMode` / `dockLayout` / `sidebar` / `notice` / `overlay:<id>`）经 `ensureChannel` 维护单调递增 `generationToken`、`activeAnimations` 集合与 `activeClones` 台账；`runMotion` 结算时校验 `channelToken`，令牌过期的动画只静默清理、严禁触发 `onFinish` 布局副作用。
   - **统一打断重播协议（`interruptAndReplay`）**：第 0 帧 `bumpChannelToken` 使旧异步回调失效 → 若同 key 动画在飞，先经 `getComputedStyle` 捕获实时插值 `transform`/`opacity`（`captureInterruptedState`）→ 再 `.cancel()` 旧动画 → 新 WAAPI 动画以捕获值合并进 `frames[0]` 从被打断的视觉状态无缝续播；同状态反馈类动画（如语义光晕）传 `replayFrom:"start"` 从第 0 帧干净重播。严禁「先取消再读状态」——取消后读到的是终态而非在飞插值。
   - **离场替身单实例抢占与轻量材质**：`preemptChannelClones(channel)` 新建克隆前先取消并移除该通道全部旧克隆，配合 `trackChannelClone` / `untrackChannelClone` 保证每通道任意时刻至多 1 个离场替身；所有克隆经 `stripCloneGlass` 挂 `.exit-clone-lite`（`base.css` 强制整树剥离 `backdrop-filter`，透明底自动补 `--surface-l3` 半透明实色），克隆按捕获的视觉矩形落位并保持恒等 `transform`（视觉矩形已含位移，严禁二次叠加源元素 transform）。
   - **零阻塞乐观切换 + Latest-Wins IPC**：三态模式与专注模式切换第 0 帧同步提交全部视觉状态（分段胶囊、沙盒按钮组、安全 UI），Rust/MySQL 确认走单调序号门控——`await` 返回后 `seq !== 当前序号` 直接丢弃，失败仅当序号仍当前才回滚视觉；红库确认与沙盒脏数据决策必须先弹确认再乐观提交。外观类设置持久化统一 `persistSettingsLatestWins`（300ms 防抖 + 在途守卫 + 挂起补写 + `pagehide` 兜底），显式弹窗「确定」保存仍即时。
   - **通知读写帧隔离**：`crossSlideNoticeText` 将连续调用合并进单个 rAF；同一帧内先完成全部几何读（`clientWidth`、在飞宽度插值）再做 DOM 写（钉住宽度 → 换文案），自然宽度测量推迟到下一帧（移除内联宽 → 测量 → 复钉 → `interruptAndReplay` 续播），切换帧零强制同步布局、零宽度闪跳。
   - **历史完整弹窗渐进渲染**：首帧 DocumentFragment 单批挂载前 40 条，其余经 `requestIdleCallback`（rAF 兜底）80 条/批追加，每批校验渲染代数与 `dlg.open`（关闭即作废）；`#dlg-history .modal-body` 自首帧起恒为 `overflow-y:auto + scrollbar-gutter:stable` 且固定高度（严禁入场期间临时 `overflow:hidden` 或 `animateModalHeight`）；条目 `content-visibility:auto + contain-intrinsic-size:58px`；弹窗入场仅 220ms 纯 GPU（`translate3d(0,8px,0) scale(0.985)` + opacity）。
12. **《v3.0 最终交互定型、同轴动效复刻与 NSIS 视觉规范》（第 10~12 轮收口）**：
   - **侧栏双态与 Dock 右侧迁移**：彻底移除专注写码模式；左侧对象栏采用「默认悬浮抽屉（`340ms`）+ 图钉静态停靠」双态；Dock 迁移至 `bottom` / `right` / `top`（`left` 自动兼容转 `right`），常规模式工作区预留独立安全通道，标签栏与编辑卡一体化、`.result-pane` 单层裁切圆角。
   - **同轴同步复刻 Dock 切换编排**：全局统一无过冲曲线 `cubic-bezier(0.25, 1, 0.5, 1)`（`--ease-spring` 同步修正无过冲），清除 `getBoundingClientRect()` 与中断位移重复累加及推动静止边缘的 FLIP 计算；`sidebar:pin-main` 与 `dock:main-center` 完整复刻 `dock:enter` 的 `380ms` `fill: "both"` + 通道令牌守卫 `anim.cancel()` 收尾机制（`±12~16px` 克制纯 GPU `translate3d` + `opacity`），右侧 Dock 同步 `18px` 贴边位移（退场 `340ms` / 入场 `380ms`、保留 `280ms` 冷却锁与单实例无模糊清理），切换顶栏时 `.toolbar-center-notice` 左移归位且垂直 Ticker 固定 `26px` 单行切换防重影。
   - **缩放零白框、设置零位移与品牌视觉统一**：WebView 宿主 `background_color` 随主题同步 + `html` 底色匹配消除缩放白框，单一 `rAF` 合帧触发 `requestEditorMeasure()` 与 `clampWorkspaceSplitters` 修复行号错位与横向非线性跳变；设置中心禁用点击空白遮罩误关闭，锁定左侧栏 `11.25rem` 实现右侧详细面板零位移切换；重调浅/暗护眼色阶，统一全局圆角与圆形应用 Logo，完善 Win11 浅色风格 NSIS 安装/卸载中文引导文案并严格保留 `data/` 安全迁移与非递归卸载红线。

13. **《v3.0 主版本更新修复与文档同步》（回滚至 v3.0.0 基线后收口）**：
   - **本地图片上传闭环**：设置中心背景面板提供明确的本地图片上传入口，支持 PNG / JPG / WebP 选择、数据目录持久化、预览与文件名回填；重开设置、清除图片、清除背景和恢复默认均通过代际缓存保护同步状态，避免旧图片或旧按钮状态残留。
   - **背景柔和遮罩防列表跳动**：`bg_overlay_opacity` 30 / 35 高频切换时不再整块刷新设置控件，数值槽位固定并使用 `tabular-nums`，滑块只更新数值、`--range-progress` 与背景视觉；对比度警告保留固定高度透明占位，通过 `opacity + visibility` 显隐，稳定下方列表几何。
   - **渲染底线保持**：设置弹窗和面板位移继续只使用 `transform: translate3d` 与 `opacity`，沿用 `cubic-bezier(0.25, 1, 0.5, 1)`，不引入宽度/高度/内边距动画、`transition: all`、大面积卡片 `backdrop-filter` 或同步回流；`data/` 集中存储、路径规范化、三态执行引擎和 NSIS 安全卸载红线保持不变。

1. **先审计划再动工：** 每个阶段先输出 Implementation Plan，确认无重型框架、无异步死锁后再写代码。
2. **人机分工防卡死：** Agent 仅负责在终端运行 `cargo check` 和 `cargo test`；**严禁** Agent 直接运行 `cargo tauri dev`（桌面窗口会阻塞终端），由开发者在独立终端手动启动验收。
3. **防编译死循环：** 若同一个 Rust 借用/生命周期错误连续修复 2 次未通过，立即改用 `.clone()` 解决，禁止反复试错消耗额度。
4. **防断档接力：** 每阶段验收通过后更新 `PROGRESS.md` 并执行 `git commit`，随后**新开对话窗口**进入下一阶段。
