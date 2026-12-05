# CueSQL - 最终版架构与开发规范文档

## 1. 项目定位与标识

* **项目名称：** CueSQL
* **应用标识：** `com.cuesql.app`
* **产品定位：** 一款**极致轻量、高颜值、跨平台（Windows / Linux）、全中文学习型** MySQL 桌面客户端。
* **核心优势：** 冷启动 < 0.5 秒、安装包 6~10 MB、IDE 级 Tab 智能补全、极速纯文本报错诊断与一键修复、全数据根目录集中且卸载零残留。

## 2. 技术栈约束（严禁偏离）

* **后端与桌面壳：** Rust + **Tauri 2.0**
  * 核心依赖：`tokio`、`mysql_async`、`sqlparser`（sqlparser-rs）、`aes-gcm`、`dunce`、`encoding_rs`、`csv`、`serde`、`serde_json`
* **前端界面：** 纯原生 `HTML5` + 原生 ES Modules (`state.js`, `api.js`, `editor.js`, `settings.js`, `cheatsheet.js`, `onboarding.js`, `feedback.js`, `updater.js`, `storage.js`, `ui.js`) + 本地离线化 `Tailwind CSS` + `CodeMirror 6` (`@codemirror/lang-sql`)
* **绝对禁止：** 严禁引入 React、Vue、Angular、Electron 或重型前端运行时框架；前端静态资源在构建阶段离线化打包进 `ui/vendor/`，确保彻底断网秒开。

## 3. 性能与极简高颜值 UI 铁律

1. **轻量化与克制 Acrylic：** 所有弹窗（报错、确认、设置中心、新手教程、速查库）统一使用原生 `<dialog>` 标签；仅在浮动层（`<dialog>`、右键菜单、悬停提示与 CodeMirror 命令联想选择框）克制使用 Acrylic 毛玻璃（`backdrop-filter`）与 120~180ms Fluent 微动效，**严禁在编辑器与结果表格滚动主画布叠加 `backdrop-filter`**；报错信息以纯文本 `<pre>`（带左边框色条与舒适行高）渲染，并同步打印到后台终端。
2. **单连接与硬截断：** 仅维护 1 个活跃数据库主连接；所有 `SELECT` 查询强制截断返回行数（默认 **500 行**，可在设置中于 `100 ~ 2000` 间调整），防止大表撑爆前端内存；使用 `Instant::now()` 精确记录毫秒级执行耗时。
3. **异步与按需触发：** 连接后异步拉取 `information_schema` 元数据用于 Tab 补全，绝不阻塞主界面；`EXPLAIN`、CSV 导入、命令总结均由用户主动触发，无后台常驻轮询。
4. **克制布局与 Win11 Fluent 视觉美学：**
   * **顶部工具栏呼吸感：** 保留运行/停止、连接状态、`正常 | 只读 | 沙盒` 三态分段开关（沙盒下通过平滑 `180ms` 展开动画显示“提交/回滚”按钮及未提交红点计数徽章，仅收起与过渡态裁切溢出，展开后保留 `overflow: visible` 避免悬停预览框被裁切）、新标签/历史快速悬浮列表 Popover（支持一键「完整打开」全历史弹窗）、右侧（`Ctrl + K` 附近）配「命令手册（`F1`）」与「主题快捷切换」图标按钮，低频功能收入「··· 更多」菜单或 `Ctrl + K` 命令面板（含显式 `×` 关闭按钮）。
   * **7 套 Win11 Fluent 配色与原生标题栏 DWM 染色：** 默认使用纯白（`light`）主题，支持 `light`（默认纯白）、`dark`（深邃灰黑）、`pure-black`（纯黑暗夜 `#000000`，编辑器与行号区同步覆写融入纯黑）、`warm-paper`（护眼暖纸）、`ocean-blue`（海洋蔚蓝）、`mint-forest`（薄荷青翠）、`lavender-mist`（薄雾淡紫）7 套纯 CSS 变量主题；通过 `preferred_theme` 记住非暗黑偏好主题，顶部快捷按钮一键实现「非暗色 ↔ `pure-black`（暗色时切回 `preferred_theme`）」静默切换。Windows 11 下通过 `DwmSetWindowAttribute`（`DWMWA_CAPTION_COLOR = 35`、`DWMWA_TEXT_COLOR = 36`）精确同步原生标题栏背景色与文字色，并调用 `window.set_theme(...)` 保证控制按钮对比度，Linux / Win10 平滑回退。
   * **高 DPI 逻辑像素记忆与根 `rem` 缩放：** 应用内缩放（`80% ~ 150%`）统一通过根 `html` `font-size`（`rem`）与 `--ui-scale` 变量驱动，**严禁对 CodeMirror 6 施加 CSS `zoom`**；窗口位置与大小统一按 `LogicalSize` / `LogicalPosition` 读写并依 `current_monitor().work_area()` 自动钳位至工作区 `90%` 内防出屏（最小 `820×540`）；窄屏（`< 1080px`）自动折叠工具栏次要按钮文字仅留矢量 SVG；所有 `<dialog>` 限高 `88vh` 并保持头尾固定、主体滚动。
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
     * **色标智能联动：** 绿色本地库连上默认进入设置项指定的模式（默认 **正常模式**）；红色重要库连上默认进入设置项指定的模式（默认强制 **只读模式**，从只读切向正常需弹轻确认框）。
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
   * **外观与界面：** 7 套 Win11 Fluent 主题配色卡片（含 `pure-black` 纯黑暗夜，默认 `light` + `preferred_theme` 偏好记忆，DWM 同步原生标题栏）、界面缩放比例（`80% ~ 150%`，根 `rem` 缩放与 `Ctrl +/-/0` 双向同步）、编辑器与表格等宽字号（默认 `14px`）、「点击关闭按钮时」策略（`close_action`：`"ask"` 每次询问 / `"minimize"` 最小化到托盘 / `"exit"` 直接退出）、记忆窗口逻辑尺寸/坐标与布局开关。
   * **编辑器与查询：** 查询行数硬截断上限（`100 ~ 2000`，默认 `500`）、Tab 补全开关与缩进宽度（`2` / `4` 空格）、执行时自动保存历史 SQL 开关。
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
   * Windows：获取主程序所在目录，所有数据存入同级 `data/`（含 `connections.json`、`snippets.json`、`settings.json`、`history/`）。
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
│   ├── css/style.css             # Win11 Fluent Design 7 套主题、切页/沙盒网格动画与 prefers-reduced-motion 降级
│   ├── js/
│   │   ├── state.js              # 多标签（默认空白编辑器）、连接状态、三态模式、主题与缩放记忆
│   │   ├── api.js                # Tauri invoke 通信与事件监听封装
│   │   ├── editor.js             # CodeMirror 6 与 Tab 补全封装
│   │   ├── settings.js           # 设置中心 <dialog> 切页动效、ARIA 同步、两步重置确认与 close_action 联动
│   │   ├── cheatsheet.js         # F1 离线语法速查库（82 条目与模糊检索）
│   │   ├── onboarding.js         # 首次启动 5 页翻页式新手教程卡片
│   │   ├── feedback.js           # 多通道用户反馈弹窗、脱敏诊断折叠预览与剪贴板静默复制
│   │   ├── updater.js            # 启动静默更新检查、Win11 推送卡片、多源回退、手动下载兜底与重启前沙盒拦截
│   │   ├── storage.js            # 数据与存储总览堆叠占比条、统一垂直滚动分类安全清理与历史上限联动
│   │   ├── spatial-nav.js        # 双轨空间键盘导航引擎（输入区严格放行 + 2D 几何最近邻 UI 寻路）
│   │   └── ui.js                 # 表格渲染、树形导航、沙盒动画、加载/空态引导、弹窗安全焦点与快捷键守卫
│   └── vendor/                   # 离线化 Tailwind CSS 与 CodeMirror 6
└── src-tauri/
    ├── Cargo.toml                # Release 体积优化与 tray-icon / updater / process 依赖
    ├── tauri.conf.json           # Tauri 2.0、应用图标/打包配置与 updater 端点/公钥配置（HuJunRong1210/CueSQL）
    ├── capabilities/default.json # Tauri 2.0 窗口/事件/updater/process 权限配置
    ├── icons/                    # 多帧 icon.ico、.icns 与全尺寸 PNG 图标资源包（C 字笑眼小猫 Logo）
    ├── nsis/hooks.nsh            # NSIS 安装防呆、同/异路径覆盖迁移 data/ 与零残留卸载钩子（UTF-8 BOM）
    └── src/
        ├── main.rs               # 启动前缓存清理钩子、系统托盘（TrayIconBuilder）、CloseRequested 分流、窗口构建与 DWM 外观同步
        ├── paths.rs              # 跨平台根目录、APPIMAGE、dunce、权限探活
        ├── settings.rs           # AppSettings 结构体（含 close_action/update/max_history_records）、DWM COLORREF 转换与 settings.json 读写
        ├── env_check.rs          # 环境自检（UTF-8、本地 3306 端口探活与分系统提示）
        ├── crypto.rs             # aes-gcm 本地密码加解密
        ├── db_manager.rs         # 连接管理、三态模式状态机、异步元数据、截断、强停、CSV导入
        ├── error_doctor.rs       # 静态预检 + 18+错误码中文诊断 + 连接错误中文翻译 + 模糊猜词与一键修复
        ├── analyzer.rs           # sqlparser AST 分析、高频命令统计与教学字典
        ├── feedback.rs           # 脱敏环境诊断采集（get_diagnostic_info）与外链协议白名单校验（open_external_url）
        ├── storage.rs            # 本地自动生成文件分类扫描（get_storage_overview）、防越界/防删保护清理与历史裁剪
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

## 10. Antigravity IDE 协作与省额度规则

1. **先审计划再动工：** 每个阶段先输出 Implementation Plan，确认无重型框架、无异步死锁后再写代码。
2. **人机分工防卡死：** Agent 仅负责在终端运行 `cargo check` 和 `cargo test`；**严禁** Agent 直接运行 `cargo tauri dev`（桌面窗口会阻塞终端），由开发者在独立终端手动启动验收。
3. **防编译死循环：** 若同一个 Rust 借用/生命周期错误连续修复 2 次未通过，立即改用 `.clone()` 解决，禁止反复试错消耗额度。
4. **防断档接力：** 每阶段验收通过后更新 `PROGRESS.md` 并执行 `git commit`，随后**新开对话窗口**进入下一阶段。