# CueSQL 开发进度交接单

- 当前阶段：**`v3.1`（`feat/v3-workbench` / `master`）— 文档去毒、前端公共层收口、左侧 Dock 迁移与第 2 轮 SQL/Excel 导入导出闭环**（Windows / WebView2 唯一优先路线）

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
- **第 3a 轮开发（进行中，未提交）**：
  - **文档去毒归档**：精简重写 [ARCHITECTURE.md](ARCHITECTURE.md)、折叠归档 [PROGRESS.md](PROGRESS.md)、将 `DEVELOPMENT_WORKFLOW.md` 归档至 `docs/archive/`、对齐 [README.md](README.md) 并补充 `data/` 备份安全提示。
  - **4 项体验闭环**：SQL 导入完成原生 `<dialog>` 摘要弹窗（含沙盒未提交提示）；对象树刷新前后自动快照并恢复展开/选中/滚动位置；`#more-menu` 增加 `[底部 | 左侧 | 顶栏]` Dock 切换；右侧 Dock 迁移回左侧 Dock（旧 `"right"` 自动兼容转 `"left"`）并落地方案 A 左侧微通道悬浮展开钮。
  - **公共层收口与减法瘦身**：合并 `tailwind-lite.css` 至 `base.css`、两档视觉模式（`eco`/`liquid`，旧 `"balanced"` 自动转 `"eco"`）、精简背景字色与 `#perf-preview-card`、收敛 `spatial-nav.js`、高频 SVG 精灵表化与低频弹窗 `<template>` 惰性实例化、更新 `scripts/ui-audit.mjs`。

## 当前待办
- 本地启动实测第 2~3a 轮全部交互（50% 分屏、左侧 Dock + 方案 A 展开钮、SQL 导入摘要与树状态恢复、`.sql`/`.xlsx` 导出）后提交存档，随后进入第 3b 轮大文件纯结构拆分（暂不动 `ui.js`/`settings.js`/`db_manager.rs`/`workbench.rs`）。
