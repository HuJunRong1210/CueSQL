# CueSQL 完整开发执行手册（Antigravity IDE 版）

本手册按阶段拆解了从零配环境到双平台打包发布的全部动作，包含可直接复制给 Antigravity IDE 的提示词、验收清单以及 AI Coding 突发中断救急方案。

---

## 阶段零：底层环境配置与项目初始化（第 1 天）

### 1. 安装系统编译工具链
* **Windows：**
  1. 下载安装 **Visual Studio Build Tools**，安装时仅勾选 **“使用 C++ 的桌面开发”**。
  2. 访问 `rustup.rs` 下载运行 `rustup-init.exe`，一路回车默认安装。
* **Linux（Ubuntu / Debian）：**
  ```bash
  sudo apt update
  sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
  ```
* **验证环境并安装 Tauri 2.0 CLI：** 重启终端后执行：
  ```bash
  rustc -V && cargo -V
  cargo install tauri-cli --version "^2"
  ```

### 2. 初始化目录与“防失忆”三件套
在本地新建空文件夹 `CueSQL`，用 Antigravity IDE 打开，在根目录创建以下 3 个文件：
1. **`ARCHITECTURE.md`**：放入最终定稿的架构规范文档。
2. **`PROGRESS.md`**：交接单，写入初始内容：
   ```markdown
   # CueSQL 开发进度交接单
   - 当前阶段：阶段零（初始化）
   - 已完成：环境配置、ARCHITECTURE.md 落盘
   - 当前卡点：无
   - 下一步：初始化 Tauri 2.0 空白骨架并开始阶段一（V1.0）
   ```
3. **`.gitignore`**：在 IDE 左侧文件树新建，屏蔽编译产物与本地测试数据：
   ```gitignore
   /src-tauri/target/
   /data/
   /CueSQL_data/
   *.log
   ```

在终端执行首次存档：
```bash
git init
git add .
git commit -m "chore: 初始化 CueSQL 规范文档与进度文件"
```

---

## 阶段一：V1.0 核心骨架（第 2 ~ 5 天）

**目标：** 跑通纯原生窗口、根目录数据隔离、后端配置读写、MySQL 连接、Tab 智能补全、多标签历史与慢查询强停。

### 1. 发送给 Antigravity IDE 的启动提示词
> 请先检查本机 `rustc`、`cargo` 和 `tauri-cli` 是否就绪。然后阅读根目录的 `ARCHITECTURE.md` 和 `PROGRESS.md`，严格遵守 Rust + Tauri 2.0、零前端框架（无 React/Vue/npm）、`paths.rs` 根目录数据隔离及性能铁律。
>
> 请先输出**阶段一（V1.0 核心骨架）**的详细 Implementation Plan，包含：
> 1. `paths.rs`：动态解析安装根目录（兼容 Linux `APPIMAGE`）、`dunce` 剥离 Windows `\\?\` 前缀、启动写入权限探活、WebView 缓存重定向至 `data/wv/`。
> 2. `settings.rs`：定义 `AppSettings` 结构体（带 `#[serde(default)]` 兜底）及 `data/settings.json` 读写接口（本阶段暂不画设置 UI，全部走默认值）。
> 3. `db_manager.rs`：本地 AES-GCM 加密存取连接配置、环境色标、异步拉取 `information_schema` 元数据、`SELECT` 强制行数截断、`BIGINT`/`DECIMAL` 转字符串与 `BLOB` 占位符、查询锁与 `KILL QUERY` 强停解耦。
> 4. 前端模块化拆分（`index.html` + `state.js` / `editor.js` / `api.js` / `ui.js`）：三栏可拖拽布局、多标签页、CodeMirror 6 Tab 补全、历史文件自动保存至 `data/history/`。
>
> 注意：你只能运行 `cargo check` 和 `cargo test`，**严禁**在终端运行 `cargo tauri dev`。请先出计划，等我确认后再写代码。

### 2. 计划审核要点
* 目录中没有出现 `package.json` 或 `node_modules`。
* `db_manager.rs` 中 `connection_id` 与查询连接锁已分离，不会死锁。
* `paths.rs` 处理了 `APPIMAGE` 环境变量和 `dunce::canonicalize()`。

### 3. 验收清单与存档
Agent 跑通 `cargo check` 后，**你自己**在 IDE 底部新开独立终端运行 `cargo tauri dev`，逐项验证：
* [ ] 窗口 1 秒内弹出，根目录自动生成 `data/wv/`、`data/history/` 和默认 `data/settings.json`。
* [ ] 连接本地 MySQL 成功，顶部出现绿色环境色标条，左侧树懒加载出库表。
* [ ] 编辑器输入 `SELECT s.` 能弹出字段列表并按 `Tab` 补全。
* [ ] 执行 `SELECT SLEEP(10);` 时运行按钮变红，点击后 1 秒内成功中断查询。
* [ ] 测试完按 `Ctrl + C` 关闭窗口，让 Agent 更新 `PROGRESS.md`，你执行：
  ```bash
  git add .
  git commit -m "feat: 完成 V1.0 核心骨架（连接、补全、强停、路径与配置基础）"
  ```

---

## 阶段二：V1.1 安全引擎与极速报错医生（第 6 ~ 9 天）

**目标：** 引入 `sqlparser-rs` 语法树、实现三态执行模式状态机、完成纯文本报错诊断与一键修复。

### 1. 开启全新对话，发送阶段二提示词
**务必新建一个对话窗口**（清空旧上下文省额度），发送：
> 请阅读 `ARCHITECTURE.md` 和 `PROGRESS.md`。现在开始**阶段二（V1.1）**开发，请先输出 Implementation Plan：
> 1. 引入 `sqlparser-rs` 替代正则，实现多语句切分、语句类型判定与高危操作（`DROP`/`TRUNCATE`/无 `WHERE` 删改）检测。
> 2. 在后端实现 `ExecutionMode`（`Normal` / `ReadOnly` / `Sandbox`）唯一状态机：支持顶部三态分段切换、色标智能联动（读取 `settings.rs` 中的红/绿库默认模式）、沙盒下 `SET autocommit = 0` 与不可逆 DDL 拦截、脏数据切换/退出 `<dialog>` 弹窗决策、断连重连告警。
> 3. 实现独立模块 `error_doctor.rs`：执行前静态预检（受 `settings.rs` 开关控制）+ 执行后 15 个高频 MySQL 错误码中文教学字典 + 1054/1146 结合元数据模糊猜词生成 `fixed_sql`；前端用原生 `<dialog>` + `<pre>` 极速弹窗，支持 `Enter` 一键替换重跑。
> 4. 为 `error_doctor.rs` 和 AST 拦截/状态机逻辑编写完整的 `cargo test` 单元测试。

### 2. 验收清单与存档
* [ ] Agent 运行 `cargo test`，所有 15 个错误码和 AST 拦截测试用例 100% 通过。
* [ ] 手动运行 `cargo tauri dev` 测试：
  * 故意敲错字段名（触发 1054），验证弹窗秒出、给出正确猜词，按 `Enter` 自动修复并跑出结果。
  * 切到 **只读** 模式执行 `DELETE`，验证被本地直接拦截。
  * 切到 **沙盒** 模式执行 `UPDATE`，不提交直接切回 **正常** 模式，验证弹出“提交/回滚/取消”确认框。
* [ ] 更新 `PROGRESS.md` 并执行 `git commit -m "feat: 完成 V1.1 三态安全引擎与报错医生"`。

---

## 阶段三：V1.2 设置中心、学习闭环与全离线化（第 10 ~ 13 天）

**目标：** 落地左右分栏设置弹窗、补齐学习与效率工具、打磨视觉与缩放、将前端静态资源彻底离线化。

### 1. 开启全新对话，发送阶段三提示词
> 请阅读 `ARCHITECTURE.md` 和 `PROGRESS.md`。现在开始**阶段三（V1.2）**开发，请先输出 Implementation Plan：
> 1. **设置中心（`settings.js` + 原生 `<dialog>`）：** 支持 `Ctrl + ,`、右上角更多菜单与 `Ctrl + K` 唤起；采用左右分栏弹窗，完整接入外观（主题/缩放/字号/布局记忆）、编辑器（行数截断/Tab 缩进/自动保存）、安全（红绿库默认模式/高危确认/静态预检）、学习（退出总结开关与阈值/快捷键提示）、数据存储（展示 `data/` 路径、打开目录、清空历史、恢复默认）5 大分组，修改实时生效并持久化至 `data/settings.json`。
> 2. 学习与效率模块：`Ctrl+L` 高频命令 Top 5 总结与 Markdown 导出（退出达阈值自动提醒）、`Ctrl+E` 按需 `EXPLAIN` 人话体检、`F1` 离线速查、`Ctrl+K` 全局命令面板、空状态新手引导（含一键建学生/成绩练习库）。
> 3. 数据神器：拖拽 `.csv`（使用 `encoding_rs` 自动识别 GBK/UTF-8 BOM、推断类型、反引号转义、流式批量导入）；结果表前端排序/过滤、双击长文本展开、一键复制为 Markdown / INSERT / JSON / CSV。
> 4. 人性化与彻底离线化：三态配色同步原生标题栏、`Ctrl +/-/0` 界面缩放与设置双向同步、`Ctrl+B` 折叠侧边栏；将 Tailwind CSS 和 CodeMirror 6 离线化至 `ui/vendor/`，移除所有外部 CDN 链接。

### 2. 验收清单与存档
* [ ] 按 `Ctrl + ,` 秒开设置弹窗，切换主题、调整缩放和编辑器字号均实时生效，重启软件后配置保持不变；点击“打开数据目录”能直接呼出系统文件管理器。
* [ ] **拔掉网线/关闭 Wi-Fi** 运行 `cargo tauri dev`，确认界面样式和 CodeMirror 6 补全 100% 正常、无白屏。
* [ ] 拖入一个带中文路径且为 GBK 编码的 `.csv` 文件，验证自动建表并导入无乱码。
* [ ] 更新 `PROGRESS.md` 并执行 `git commit -m "feat: 完成 V1.2 设置中心、学习闭环与离线化"`。

---

## 阶段四：打包、零残留测试与发布（第 14 天）

### 1. 配置打包与精准卸载脚本
新开对话让 Agent 检查并生成以下三处配置：
1. **`.cargo/config.toml`**：Windows 开启静态链接 C++ 运行库（`target-feature=+crt-static`），杜绝目标电脑缺 DLL 报错。
2. **`src-tauri/tauri.conf.json`**：配置 NSIS（`installMode: "currentUser"`、`webviewInstallMode: "embedBootstrapper"`、`languages: ["SimpChinese"]`）与 Linux `appimage`。
3. **`src-tauri/hooks.nsh`**（**必须保存为 UTF-8 with BOM 编码**）：
   * 安装前校验：拦截磁盘根目录（如 `D:\`）和 `C:\Program Files`，自动补全 `\CueSQL` 子目录。
   * 卸载后钩子：精准删除主程序、`uninstall.exe` 与 `RMDir /r "$INSTDIR\data"`，最后对 `$INSTDIR` 执行非递归 `RMDir "$INSTDIR"`，绝不误删用户其他文件。

### 2. 本地打包与极限验收
在终端执行：
```bash
cargo tauri build
```
在 `src-tauri/target/release/bundle/nsis/` 拿到 `CueSQL-Setup.exe`，按顺序实测：
1. 安装到**中文路径**（如 `D:\测试安装\CueSQL`），确认向导全中文且无乱码。
2. 安装完毕直接勾选启动，连库执行几条 SQL 并在设置中修改一次主题。
3. 打开任务管理器确认冷启动 < 1 秒、内存 60~120 MB。
4. 运行卸载程序，确认 `D:\测试安装\CueSQL` 彻底消失，且 `C:\Users\<用户名>\AppData\` 下无任何 `CueSQL` 残留。

### 3. 云端双平台自动发布（可选）
让 Agent 生成 `.github/workflows/release.yml`（基于官方 `tauri-apps/tauri-action`），推送至 GitHub 后执行：
```bash
git tag v1.0.0
git push origin v1.0.0
```
GitHub Actions 会自动在云端同时编译出 Windows 安装包和 Linux `.AppImage` 并挂到 Releases 页面。

---

## 附录：AI Coding 突发问题救急清单

| 突发状况 | 立即生效的解决办法 |
| :--- | :--- |
| **额度耗尽 / 突然中断** | 下次恢复（或换其他工具）新开对话直接发送：<br>*“请阅读根目录的 `ARCHITECTURE.md`、`PROGRESS.md`，并执行 `git status` 和 `git diff` 检查上次未完成的修改，接着完成剩余任务。”* |
| **Rust 借用/生命周期死循环** | **两次止损铁律：** 同一个编译报错连修 2 次没过，立刻停止并回复：<br>*“不要折腾生命周期和复杂引用，相关字符串和配置结构体直接用 `.clone()` 解决。”* |
| **Agent 终端一直卡死** | Agent 误运行了 `cargo tauri dev`。强制终止该命令并重申：<br>*“你只能运行 `cargo check` 和 `cargo test`，严禁运行 `cargo tauri dev`。”* |
| **改新功能把旧功能改崩** | 在终端执行 `git checkout .` 一键回退到上一个健康存档，重新缩小范围描述需求。 |
| **省额度黄金法则** | 自己手动敲 `cargo check` 只把报错那 5 行贴给 AI；改小 Bug 时指定“只修改 `xxx.rs` 里的 `yyy` 函数，禁止重写整个文件”；每过一个阶段必开新对话。 |