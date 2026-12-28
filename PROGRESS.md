# CueSQL 开发进度交接单

- 当前阶段：**`v3.3.1`（`master`）— 修复 Linux 底部 Dock 图标不可见并新增库/表 DDL 修改后自动刷新对象栏**（Windows / Linux 双平台交付）

## 历史里程碑归档（V1.0 ~ V2.1.1）
- **V1.0 ~ V1.2（核心骨架与安全闭环）**：落地 `paths.rs` 根集中 `data/` 存储与 `dunce` 路径规范、三态执行模式（正常/只读/沙盒、`sqlparser` AST、`KILL QUERY` 无锁强停）、18+ MySQL 错误码中文报错医生、离线 CodeMirror 6 + 速查/教程/反馈/存储管理/在线更新与中文 NSIS 零残留卸载钩子。
- **V2.0.0 ~ V2.1.1（MIT 开源与稳定性加固）**：MIT 开源发布，根治 MySQL 9.7+/26.7+ EXPLAIN 兼容与多字节 UTF-8 切片 panic，新增 `data/crash.log` 崩溃钩子、国内镜像更新回退、NSIS 跨盘迁移 `data/` 与全键盘无障碍对比度精修。

## V3.0 ~ V3.1 关键进展
- **工作台全量重构与交互打磨（v3.0）**：
  - 新增懒加载对象树、表数据可视化浏览/行内安全编辑、表设计器实时 DDL、纯原生 SVG ER 拓扑图、Mock Data 造数与 Windows 任务栏 Jump List。
  - CSS 拆分 5 层模块化样式、iOS 26 同心圆角、4 级表面透明度体系、7 套主题专属渐变、圆形 Logo、护眼模式重调、窗口缩放主题同步底色、设置中心零位移防误关，以及 Dock 切换同轴无弹跳 `fill: "both"` 动画编排。
- **第 1 轮热修复（`7c29771`）**：隔离自定义下拉代理原生 `<select>` 热区泄漏，优化暗色 L3/L4 对比度。
- **第 2 轮开发（`4891635`）**：
  - 移除 `#sidebar-drawer-backdrop` 解决 50% 分屏（`<= 960px`）黑罩 Bug，补齐窄屏图钉临时抽屉保护。
  - 新建 `src-tauri/src/transfer/` 模块（抽离复用 `StreamingSqlSplitter`），实现独立一致性快照整库/单表 `.sql` 导出、`max_allowed_packet` + 三态守卫流式导入，以及基于 `rust_xlsxwriter`（`constant_memory`）的三入口 `.xlsx` 导出（`51` 项单测全部通过）。
- **第 3a 轮开发（`bb1daeb`）**：
  - **文档去毒归档**：精简重写 [ARCHITECTURE.md](ARCHITECTURE.md)、折叠归档 [PROGRESS.md](PROGRESS.md)、将 `DEVELOPMENT_WORKFLOW.md` 归档至 `docs/archive/`、对齐 [README.md](README.md) 并补充 `data/` 备份安全提示。
  - **4 项体验闭环**：SQL 导入完成原生 `<dialog>` 摘要弹窗（含沙盒未提交提示）；对象树刷新前后自动快照并恢复展开/选中/滚动位置；`#more-menu` 增加 `[底部 | 左侧 | 顶栏]` Dock 切换；右侧 Dock 迁移回左侧 Dock（旧 `"right"` 自动兼容转 `"left"`）并落地方案 A 左侧微通道悬浮展开钮。
  - **公共层收口与减法瘦身**：合并 `tailwind-lite.css` 至 `base.css`、两档视觉模式（`eco`/`liquid`，旧 `"balanced"` 自动转 `"eco"`）、精简背景字色与 `#perf-preview-card`、收敛 `spatial-nav.js`、高频 SVG 精灵表化与低频弹窗 `<template>` 惰性实例化、更新 `scripts/ui-audit.mjs`。
- **第 3b 轮收官开发（进行中，待验收提交）**：
  - **护眼 `L2` 局部替换与 `240ms` 底层淡出**：移除全屏 `.eye-care-overlay`，`data-eye-care="on"` 仅局部替换 `L2` 主阅读/编辑区底色并通过 `.eye-care-underlay` 走 `motion.js` `"eyeCare"` 通道执行 `240ms` 纯 GPU `opacity` 淡出。
  - **左侧固定微通道 + 原位双态开关**：`bottom`/`top` 模式下左侧固定留白（常规 `44px`、`< 760px` 为 `36px`），`#btn-sidebar-micro-expand` 常驻原位并通过 `rotate(180deg)` 在 `>` / `<` 间平滑转向，彻底消除主工作区横跳。
  - **数据安全与防崩加固**：SQL 错题本迁出 `localStorage` 至 `data/mistakes.json`（`atomic_write_bytes` + `250` 条上限去重裁剪 + `storage.rs` 受保护）；沙盒行级 Diff 快照设 `500` 行硬上限并展示截断提示；`information_schema` 并发表拉取增加 `InFlightFetchCoordinator` 单飞去重；`updater.rs` `ghfast.top` 镜像超时收敛至 `4s`。
  - **双端巨石模块纯结构拆薄与仓库清理**：前端 `ui.js` 拆出 `tabs.js`、`sidebar-tree.js`、`query-runner.js`、`result-grid.js`、`notice-shortcuts.js`，`settings.js` 拆出 `settings-panels.js`；后端 `db_manager.rs` 拆为 `db_manager/{mod,connection,safety,query,metadata,explain}.rs`，`workbench.rs` 拆为 `workbench/{mod,table_data,table_design,mock_data,er_graph}.rs`；`.gitignore` 忽略 `src-tauri/gen/schemas/` 并从 Git 索引移除，清理未引用 `src-tauri/icons/icon.icns`。
  - **第 3b 轮热修与体验增强（待验收提交）**：
    - 修复拆分引入的 3 处 ESM 语法错误与跨模块引用，并在 `scripts/ui-audit.mjs` 新增 ES Module 静态导入/导出与语法检查；
    - 捕获阶段 `pointerdown` 白名单豁免 `#btn-sidebar-micro-expand` 并加 `120ms` 状态锁，根治点击 `<` 收起侧栏又弹开的竞态；统一 `.sidebar` 外层圆角为 `var(--radius-panel)` 与同心内圆角；
    - 移除表视图/表设计器常驻模式横幅并将说明收入顶栏三态胶囊 Tooltip，补齐左展开胶囊（`translate3d(-14px ↔ 0)`）与沙盒按钮组（`translate3d(0, -6px ↔ 0)`）纯 GPU 进退场；
    - 新增「创建数据库」按钮（`#btn-create-db` + `dlg-create-db` 惰性弹窗 + `create_database` 后端 + 三态拦截与树状态保留），以及双形态纯 GPU 进度条（顶栏底缘 `2px` 细流光条 + 弹窗统一 `scaleX` 百分比进度组件）。
  - **SQL CMD 原生终端标签页与自定义 `mysql.exe` 路径（已合入 `v3.2.0`）**：
    - `settings.rs` 新增 `connection.mysql_cli_path` 与 `detect_mysql_cli`（自定义路径校验 + PATH / Windows 常见目录探测），设置中心「安全与执行」分组新增路径输入框、「浏览...」与「检测路径」按钮（修改即时持久化）；
    - 新增 `src-tauri/src/sqlcmd.rs`（`start_sqlcmd_session` / `send_sqlcmd_input` / `close_sqlcmd_session` / `close_all_sqlcmd_sessions`，`MYSQL_PWD` 局部传密、`CREATE_NO_WINDOW`、UTF-8 边界防乱码流式推送及断连/退出强杀回收）；
    - 新增纯原生 DOM 视图 `ui/js/sqlcmd-view.js`，接入 `sqlcmd` 工作区标签页（顶栏「SQL CMD」、命令面板、对象树库节点右键、编辑器右键「在 SQL CMD 中运行」及只读/沙盒安全确认边界）。
  - **护眼联动「暖雾小猫」、侧栏边界对齐与顶栏长通知横向滚动（`v3.2.0`）**：
    - 护眼模式改为一键双向联动 `"warm-paper"` 主题并记忆/还原原主题；统一侧栏与工作区圆角及浮动定位；顶栏中央长通知支持无滚动条横向滚动、`mask-image` 边缘渐变与鼠标滚轮浏览。
  - **发版收尾与更新多源容灾（`v3.2.0`）**：
    - 全仓版本号统一升级至 `3.2.0`（`Cargo.toml` / `tauri.conf.json` / `ui/index.html` / `updater.js` / `feedback.js`），`scripts/ui-audit.mjs` 增加版本一致性强校验；
    - 重写 `src-tauri/src/updater.rs`（`reqwest` `5s` 连接超时、继承系统代理、自定义镜像 → 官方直连 → `ghfast.top` / `gh-proxy.com` / `mirror.ghproxy.com` → 官方 API 多源顺序回退、`data/updates/` 落盘与 `> 1 MB` 校验），设置中心新增 `github_mirror_url` 配置并创建 `CHANGELOG.md`。

## 当前待办
- 完成 `v3.3.1` 打包发布（修复 Linux 底部 Dock 渲染、库/表变更自动刷新列表）。
- 已完成 `v3.3.0` 打包发布（Windows NSIS CI 构建 + Linux `.AppImage` / `.deb` / `.tar.gz` 资产上传至 GitHub Release）。
