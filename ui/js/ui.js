import { api } from "./api.js";
import { appState, createTab, getActiveTab } from "./state.js";
import {
  initEditor,
  setEditorContent,
  insertTextAtCursor,
  replaceEditorRange,
  updateEditorSchema,
  getSelectedOrCurrentSqlTarget,
  getAllSqlTarget,
  hasEditorSelection,
  getSelectedText,
  deleteSelectedText,
  selectAllEditor,
  toggleSqlLineComment,
  focusEditor,
} from "./editor.js";

const $ = (id) => document.getElementById(id);

let contextTarget = null;
let expandedDbs = new Set();
let expandedTables = new Set();

// 挂起的弹窗上下文
let activeErrorDoctorState = null; // { target: {from, to, sql}, fixedSql }
let activeDangerTarget = null;     // {from, to, sql}
let activeDirtyCallback = null;    // async (action: "Commit" | "Rollback") => void
let activeRedTargetMode = null;    // "Normal" | "Sandbox"

function showMessageDialog(title, text, isError = true) {
  $("msg-title").textContent = title;
  const pre = $("msg-pre");
  pre.textContent = text;
  pre.classList.toggle("info", !isError);
  $("dlg-message").showModal();
}

function setStatus(text) {
  $("status-message").textContent = text;
}

function updateRunButtonUI(executing) {
  appState.isExecuting = executing;
  const btn = $("btn-run-stop");
  const icon = $("run-stop-icon");
  const label = $("run-stop-label");
  if (executing) {
    btn.classList.remove("btn-primary");
    btn.classList.add("btn-danger");
    icon.textContent = "■";
    label.textContent = "停止";
    btn.title = "立即强停正在执行的查询 (KILL QUERY)";
  } else {
    btn.classList.remove("btn-danger");
    btn.classList.add("btn-primary");
    icon.textContent = "▶";
    label.textContent = "运行";
    btn.title = "运行选中或当前语句 (Ctrl+Enter)";
  }
  syncModeButtonsDisabled();
}

function syncModeButtonsDisabled() {
  const connected = Boolean(appState.activeConnection);
  const locked = appState.isExecuting || !connected;
  document.querySelectorAll("#mode-segmented .seg-item").forEach((btn) => {
    btn.disabled = locked;
  });
}

function updateSafetyUI(safety) {
  if (safety) {
    appState.safetyState = safety;
  }
  const s = appState.safetyState;
  const mode = s?.mode || "Normal";

  document.querySelectorAll("#mode-segmented .seg-item").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.mode === mode);
  });

  const sandboxBox = $("sandbox-actions");
  const dirtyBadge = $("sandbox-dirty-badge");
  const tooltipEl = $("sandbox-tooltip");
  const modeChip = $("status-mode-badge");

  if (!appState.activeConnection) {
    sandboxBox.classList.add("hidden");
    dirtyBadge.classList.add("hidden");
    tooltipEl.classList.add("hidden");
    modeChip.classList.add("hidden");
    syncModeButtonsDisabled();
    return;
  }

  const count = Number(s.uncommittedCount ?? (s.hasUncommitted ? 1 : 0));
  const ops = Array.isArray(s.uncommittedOps) ? s.uncommittedOps : [];

  if (mode === "Sandbox") {
    sandboxBox.classList.remove("hidden");
    if (count > 0) {
      dirtyBadge.textContent = String(count);
      dirtyBadge.classList.remove("hidden");
      const rowsHtml = ops
        .map((op) => {
          const linePrefix = op.line ? `第 ${op.line} 行：` : "";
          return `<div class="sandbox-tooltip-item">${escapeHtml(linePrefix + op.sqlPreview)}</div>`;
        })
        .join("");
      tooltipEl.innerHTML = `<div class="sandbox-tooltip-title">沙盒未提交操作（共 ${count} 条）</div>${rowsHtml}`;
    } else {
      dirtyBadge.classList.add("hidden");
      tooltipEl.classList.add("hidden");
      tooltipEl.innerHTML = "";
    }
    modeChip.textContent =
      count > 0 ? `沙盒模式 · ${count} 条未提交` : "沙盒模式 (autocommit=0)";
    modeChip.className = "status-chip chip-sandbox";
  } else if (mode === "ReadOnly") {
    sandboxBox.classList.add("hidden");
    dirtyBadge.classList.add("hidden");
    tooltipEl.classList.add("hidden");
    modeChip.textContent = "只读保护中";
    modeChip.className = "status-chip chip-warn";
  } else {
    sandboxBox.classList.add("hidden");
    dirtyBadge.classList.add("hidden");
    tooltipEl.classList.add("hidden");
    modeChip.classList.add("hidden");
  }

  syncModeButtonsDisabled();
}

function updateConnectionUI() {
  const conn = appState.activeConnection;
  const banner = $("env-banner");
  const dot = $("conn-dot");
  const label = $("conn-label");
  const dbSelect = $("db-select");
  const btnDisc = $("btn-disconnect");

  banner.className = "env-banner";
  dot.className = "conn-dot";

  if (!conn) {
    banner.classList.add("env-none");
    banner.title = "未连接数据库";
    dot.classList.add("dot-offline");
    label.textContent = "未连接 · 点击新建/选择连接";
    dbSelect.innerHTML = `<option value="">（无数据库）</option>`;
    dbSelect.disabled = true;
    btnDisc.disabled = true;
    updateSafetyUI({
      mode: "Normal",
      hasUncommitted: false,
      uncommittedCount: 0,
      uncommittedOps: [],
      isExecuting: false,
      envTag: "",
    });
    return;
  }

  const tag = conn.envTag || "neutral";
  banner.classList.add(`env-${tag}`);
  banner.title =
    tag === "red"
      ? "重要/生产环境连接（默认只读保护）"
      : tag === "green"
      ? "本地/练习环境连接"
      : "数据库连接";
  dot.classList.add(`dot-${tag}`);
  label.textContent = `${conn.name} (${conn.host}:${conn.port})`;
  dbSelect.disabled = false;
  btnDisc.disabled = false;
  if (conn.safetyState) {
    updateSafetyUI(conn.safetyState);
  }
}

function renderDatabaseSelector() {
  const dbSelect = $("db-select");
  const dbs = appState.metadata?.databases || [];
  const currentDb = appState.activeConnection?.database || "";
  dbSelect.innerHTML = `<option value="">（选择默认库）</option>`;
  for (const db of dbs) {
    const opt = document.createElement("option");
    opt.value = db;
    opt.textContent = db;
    if (db === currentDb) opt.selected = true;
    dbSelect.appendChild(opt);
  }
}

function renderSchemaTree() {
  const container = $("schema-tree");
  if (!appState.activeConnection) {
    container.innerHTML = `
      <div class="empty-hint">
        <p>尚未连接 MySQL。</p>
        <p>点击顶部连接胶囊或按 <strong>F5</strong> 检测本地 3306 端口。</p>
      </div>`;
    return;
  }

  const dbs = appState.metadata?.databases || [];
  if (dbs.length === 0) {
    container.innerHTML = `<div class="empty-hint">正在异步加载元数据，或当前实例暂无可见数据库...</div>`;
    return;
  }

  container.innerHTML = "";
  const activeDb = appState.activeConnection?.database;

  for (const db of dbs) {
    const dbWrap = document.createElement("div");
    dbWrap.className = "tree-db";

    const dbRow = document.createElement("div");
    dbRow.className = "tree-db-row" + (db === activeDb ? " active-db" : "");
    const isExpanded = expandedDbs.has(db);
    dbRow.textContent = `${isExpanded ? "▾" : "▸"} 🗄 ${db}`;
    dbRow.addEventListener("click", async () => {
      if (expandedDbs.has(db)) expandedDbs.delete(db);
      else expandedDbs.add(db);
      renderSchemaTree();
    });
    dbRow.addEventListener("dblclick", async () => {
      await switchDatabase(db);
    });
    dbWrap.appendChild(dbRow);

    if (isExpanded) {
      const tablesWrap = document.createElement("div");
      tablesWrap.className = "tree-tables";
      const tables = appState.metadata?.tables?.[db] || [];
      for (const table of tables) {
        const key = `${db}.${table}`;
        const tExpanded = expandedTables.has(key);
        const tRow = document.createElement("div");
        tRow.className = "tree-table-row";
        tRow.textContent = `${tExpanded ? "▾" : "▸"} ⊞ ${table}`;
        tRow.addEventListener("click", async () => {
          if (expandedTables.has(key)) {
            expandedTables.delete(key);
          } else {
            expandedTables.add(key);
            if (!appState.metadata.columns?.[key]) {
              try {
                const cols = await api.fetchTableColumns(db, table);
                appState.metadata.columns[key] = cols;
                updateEditorSchema(appState.metadata, appState.activeConnection?.database);
              } catch (e) {
                setStatus(`加载表字段失败: ${e}`);
              }
            }
          }
          renderSchemaTree();
        });

        tRow.addEventListener("contextmenu", (ev) => {
          ev.preventDefault();
          openTreeContextMenu(ev.clientX, ev.clientY, db, table);
        });

        tablesWrap.appendChild(tRow);

        if (tExpanded) {
          const colsWrap = document.createElement("div");
          colsWrap.className = "tree-cols";
          const cols = appState.metadata?.columns?.[key] || [];
          for (const col of cols) {
            const cRow = document.createElement("div");
            cRow.className = "tree-col-row";
            cRow.innerHTML = `<span>${escapeHtml(col.name)}</span><span>${escapeHtml(col.dataType)}</span>`;
            colsWrap.appendChild(cRow);
          }
          tablesWrap.appendChild(colsWrap);
        }
      }
      dbWrap.appendChild(tablesWrap);
    }
    container.appendChild(dbWrap);
  }
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function positionMenuSafely(menu, x, y) {
  menu.classList.remove("hidden");
  const rect = menu.getBoundingClientRect();
  const maxX = Math.max(8, window.innerWidth - rect.width - 8);
  const maxY = Math.max(8, window.innerHeight - rect.height - 8);
  menu.style.left = `${Math.min(Math.max(8, x), maxX)}px`;
  menu.style.top = `${Math.min(Math.max(8, y), maxY)}px`;
}

function openTreeContextMenu(x, y, database, table) {
  hideAllContextMenus();
  contextTarget = { database, table };
  positionMenuSafely($("tree-context-menu"), x, y);
}

function openEditorContextMenu(x, y) {
  hideAllContextMenus();
  const menu = $("editor-context-menu");
  const hasSel = hasEditorSelection();
  $("ctx-run-label").textContent = hasSel ? "运行选中 SQL" : "运行当前语句";
  menu.querySelector('[data-action="cut"]').disabled = !hasSel;
  menu.querySelector('[data-action="copy"]').disabled = !hasSel;
  positionMenuSafely(menu, x, y);
}

function hideAllContextMenus() {
  $("tree-context-menu").classList.add("hidden");
  $("editor-context-menu").classList.add("hidden");
}

function renderTabs() {
  const bar = $("tabbar");
  bar.innerHTML = "";
  for (const tab of appState.tabs) {
    const item = document.createElement("div");
    item.className = "tab-item" + (tab.id === appState.activeTabId ? " active" : "");

    const title = document.createElement("span");
    title.className = "tab-title";
    title.textContent = tab.title;
    item.appendChild(title);

    if (appState.tabs.length > 1) {
      const closeBtn = document.createElement("button");
      closeBtn.className = "tab-close";
      closeBtn.textContent = "×";
      closeBtn.title = "关闭标签页";
      closeBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        closeTab(tab.id);
      });
      item.appendChild(closeBtn);
    }

    item.addEventListener("click", () => switchTab(tab.id));
    bar.appendChild(item);
  }
}

function switchTab(tabId) {
  appState.activeTabId = tabId;
  const tab = getActiveTab();
  setEditorContent(tab.sql);
  renderTabs();
  renderResult(tab.result);
}

function addNewTab(title = null, sql = "") {
  const tab = createTab(title, sql);
  appState.tabs.push(tab);
  switchTab(tab.id);
}

function closeTab(tabId) {
  if (appState.tabs.length <= 1) return;
  const idx = appState.tabs.findIndex((t) => t.id === tabId);
  if (idx === -1) return;
  appState.tabs.splice(idx, 1);
  if (appState.activeTabId === tabId) {
    const fallback = appState.tabs[Math.max(0, idx - 1)];
    switchTab(fallback.id);
  } else {
    renderTabs();
  }
}

function renderResult(result) {
  const emptyEl = $("result-empty");
  const wrapEl = $("result-table-wrap");
  const thead = $("result-thead");
  const tbody = $("result-tbody");
  const rowsChip = $("status-rows");
  const timeChip = $("status-time");
  const truncChip = $("status-truncated");

  if (!result) {
    emptyEl.classList.remove("hidden");
    emptyEl.textContent =
      "按 Ctrl + Enter 执行当前语句或选中 SQL，输入表别名后按 Tab 可智能补全字段。";
    wrapEl.classList.add("hidden");
    rowsChip.classList.add("hidden");
    timeChip.classList.add("hidden");
    truncChip.classList.add("hidden");
    return;
  }

  timeChip.textContent = `${result.elapsedMs} ms`;
  timeChip.classList.remove("hidden");

  if (result.kind === "affected") {
    emptyEl.classList.remove("hidden");
    emptyEl.textContent = result.message || `执行成功，影响 ${result.affectedRows} 行。`;
    wrapEl.classList.add("hidden");
    rowsChip.textContent = `影响 ${result.affectedRows} 行`;
    rowsChip.classList.remove("hidden");
    truncChip.classList.add("hidden");
    return;
  }

  if (!result.rows || result.rows.length === 0) {
    emptyEl.classList.remove("hidden");
    emptyEl.textContent = `查询成功，返回 0 行结果。（字段：${(result.columns || []).map((c) => c.name).join(", ") || "无"}）`;
    wrapEl.classList.add("hidden");
    rowsChip.textContent = "0 行";
    rowsChip.classList.remove("hidden");
    truncChip.classList.add("hidden");
    return;
  }

  emptyEl.classList.add("hidden");
  wrapEl.classList.remove("hidden");
  rowsChip.textContent = `${result.rowCount} 行`;
  rowsChip.classList.remove("hidden");

  if (result.truncated) {
    truncChip.textContent = `已硬截断至前 ${result.maxRows} 行`;
    truncChip.classList.remove("hidden");
  } else {
    truncChip.classList.add("hidden");
  }

  const trHead = document.createElement("tr");
  for (const col of result.columns) {
    const th = document.createElement("th");
    th.innerHTML = `${escapeHtml(col.name)}<span class="col-type">${escapeHtml(col.typeName)}</span>`;
    trHead.appendChild(th);
  }
  thead.innerHTML = "";
  thead.appendChild(trHead);

  const frag = document.createDocumentFragment();
  for (const row of result.rows) {
    const tr = document.createElement("tr");
    for (const cell of row) {
      const td = document.createElement("td");
      if (cell.kind === "null") {
        td.innerHTML = `<span class="cell-null">NULL</span>`;
      } else if (cell.kind === "blob") {
        td.innerHTML = `<span class="cell-blob">${escapeHtml(cell.value)}</span>`;
      } else if (cell.value === "") {
        td.innerHTML = `<span class="cell-empty-str">""</span>`;
        td.title = "空字符串";
      } else {
        td.textContent = cell.value;
        td.title = cell.value;
      }
      tr.appendChild(td);
    }
    frag.appendChild(tr);
  }
  tbody.innerHTML = "";
  tbody.appendChild(frag);
}

function openErrorDoctorDialog(diag, targetRange) {
  activeErrorDoctorState = {
    target: targetRange,
    fixedSql: diag.fixedSql || null,
  };

  $("ed-title").textContent = diag.title || "SQL 诊断";
  const lines = [
    diag.explanation,
    "",
    `建议：${diag.suggestion}`,
    "",
    `原始信息：${diag.rawError}`,
  ];
  $("ed-pre").textContent = lines.join("\n");

  const fixWrap = $("ed-fix-wrap");
  const fixBtn = $("btn-ed-fix-rerun");
  if (diag.fixedSql) {
    $("ed-fix-pre").textContent = diag.fixedSql;
    fixWrap.classList.remove("hidden");
    fixBtn.classList.remove("hidden");
  } else {
    fixWrap.classList.add("hidden");
    fixBtn.classList.add("hidden");
  }

  $("dlg-error-doctor").showModal();
  if (diag.fixedSql) {
    fixBtn.focus();
  }
}

async function applyFixAndRerun() {
  if (!activeErrorDoctorState?.fixedSql) return;
  const { target, fixedSql } = activeErrorDoctorState;
  $("dlg-error-doctor").close();

  // 精准局部替换本次执行的选中范围或当前语句区间，严禁覆盖整个标签页
  const newTarget = replaceEditorRange(target.from, target.to, fixedSql);
  activeErrorDoctorState = null;
  await runOrStopSql(false, newTarget);
}

function openDirtyDecisionDialog(title, message, onDecision) {
  activeDirtyCallback = onDecision;
  $("dirty-title").textContent = title || "沙盒中有未提交修改";
  $("dirty-pre").textContent = message;
  $("dlg-dirty-decision").showModal();
}

async function runOrStopSql(confirmDangerous = false, overrideTarget = null) {
  if (appState.isExecuting) {
    setStatus("正在发送 KILL QUERY 中断信号...");
    try {
      const msg = await api.stopActiveQuery();
      setStatus(msg);
    } catch (e) {
      showMessageDialog("强停查询失败", String(e));
    }
    return;
  }

  if (!appState.activeConnection) {
    openConnectionsDialog();
    return;
  }

  const target = overrideTarget || getSelectedOrCurrentSqlTarget();
  if (!target.sql) {
    setStatus("没有可执行的 SQL 语句。");
    return;
  }

  const tab = getActiveTab();
  updateRunButtonUI(true);
  setStatus("正在执行 SQL...");

  try {
    const outcome = await api.executeSql(target.sql, confirmDangerous, target.startLine || null);

    if (outcome.safetyState) {
      updateSafetyUI(outcome.safetyState);
    }

    if (outcome.sandboxReconnected) {
      showMessageDialog(
        "沙盒连接断开重连提醒",
        "连接已断开重连，此前未提交的修改已自动回滚。\n（当前已重新恢复沙盒事务 autocommit = 0）",
        false
      );
    }

    if (outcome.status === "needs_danger_confirm") {
      activeDangerTarget = target;
      const lines = (outcome.dangerousWarnings || []).map((w) => `• ${w.message}`);
      lines.push("", `待执行语句：\n${target.sql}`);
      $("danger-pre").textContent = lines.join("\n");
      $("dlg-danger-confirm").showModal();
      setStatus("等待高危操作二次确认...");
      return;
    }

    if (outcome.status === "diagnosis" && outcome.diagnosis) {
      setStatus(outcome.diagnosis.title || "SQL 执行被拦截或出错");
      openErrorDoctorDialog(outcome.diagnosis, target);
      return;
    }

    if (outcome.status === "ok" && outcome.result) {
      updateSafetyUI(outcome.result.safetyState || outcome.safetyState);
      tab.result = outcome.result;
      renderResult(outcome.result);
      setStatus(outcome.result.message || "执行完成");

      if (appState.settings?.editor?.auto_save_history !== false) {
        api.saveHistorySql(target.sql, tab.title).catch(() => {});
      }
    }
  } catch (e) {
    setStatus("SQL 执行异常");
    showMessageDialog("SQL 执行失败", String(e), true);
  } finally {
    updateRunButtonUI(false);
  }
}

async function handleModeSwitch(targetMode, confirmRed = false, dirtyAction = null) {
  if (!appState.activeConnection || appState.isExecuting) return;
  try {
    const out = await api.switchExecutionMode(targetMode, confirmRed, dirtyAction);
    if (out.safetyState) updateSafetyUI(out.safetyState);

    if (out.status === "needs_red_confirm") {
      activeRedTargetMode = targetMode;
      $("red-pre").textContent = out.message || "确定要解除红色重要库的只读保护吗？";
      $("dlg-red-confirm").showModal();
      return;
    }

    if (out.status === "needs_dirty_decision") {
      openDirtyDecisionDialog(
        "切换模式前请处理未提交修改",
        out.message || "沙盒中有未提交的数据修改，请选择提交或回滚后切换。",
        async (action) => {
          await handleModeSwitch(targetMode, true, action);
        }
      );
      return;
    }

    const modeLabel =
      targetMode === "ReadOnly"
        ? "只读模式"
        : targetMode === "Sandbox"
        ? "沙盒模式 (autocommit = 0)"
        : "正常模式 (autocommit = 1)";
    setStatus(`已切换至${modeLabel}`);
  } catch (e) {
    showMessageDialog("切换执行模式失败", String(e));
  }
}

async function handleDisconnectFlow(dirtyAction = null) {
  if (!appState.activeConnection) return;
  try {
    const out = await api.disconnectDb(dirtyAction);
    if (out.status === "needs_dirty_decision") {
      openDirtyDecisionDialog(
        "断开连接前请处理未提交修改",
        out.message || "沙盒模式中有未提交的数据修改，请选择提交或回滚后断开。",
        async (action) => {
          await handleDisconnectFlow(action);
        }
      );
      return;
    }
    appState.activeConnection = null;
    appState.metadata = { databases: [], tables: {}, columns: {} };
    updateConnectionUI();
    renderSchemaTree();
    updateEditorSchema(null, null);
    setStatus("已断开 MySQL 连接");
  } catch (e) {
    showMessageDialog("断开连接失败", String(e));
  }
}

async function handleSafeExitFlow(dirtyAction = null) {
  try {
    const out = await api.safeExit(dirtyAction);
    if (out?.status === "needs_dirty_decision") {
      openDirtyDecisionDialog(
        "退出前请处理沙盒未提交修改",
        out.message || "沙盒模式中有尚未提交的修改，退出前请选择提交或回滚。",
        async (action) => {
          await handleSafeExitFlow(action);
        }
      );
    }
  } catch (e) {
    showMessageDialog("安全退出失败", String(e));
  }
}

async function switchDatabase(database) {
  if (!database || !appState.activeConnection) return;
  try {
    await api.useDatabase(database);
    appState.activeConnection.database = database;
    expandedDbs.add(database);
    renderDatabaseSelector();
    renderSchemaTree();
    updateEditorSchema(appState.metadata, database);
    setStatus(`当前默认数据库已切换至 ${database}`);
  } catch (e) {
    showMessageDialog("切换数据库失败", String(e));
  }
}

/* ---------------- 连接管理弹窗 ---------------- */
async function openConnectionsDialog() {
  await refreshConnectionList();
  $("dlg-connections").showModal();
}

async function refreshConnectionList() {
  appState.connections = await api.listConnections();
  const listEl = $("conn-list");
  listEl.innerHTML = "";

  for (const c of appState.connections) {
    const li = document.createElement("li");
    li.innerHTML = `<span class="conn-dot dot-${escapeHtml(c.envTag || "neutral")}"></span><span>${escapeHtml(c.name)}</span>`;
    li.addEventListener("click", () => fillConnectionForm(c));
    listEl.appendChild(li);
  }

  if (appState.connections.length > 0 && !$("cf-id").value) {
    fillConnectionForm(appState.connections[0]);
  } else if (appState.connections.length === 0) {
    resetConnectionForm();
  }
}

function resetConnectionForm() {
  $("cf-id").value = "";
  $("cf-name").value = "本地 MySQL";
  $("cf-host").value = "127.0.0.1";
  $("cf-port").value = "3306";
  $("cf-user").value = "root";
  $("cf-password").value = "";
  $("cf-password").placeholder = "输入密码（若无密码请留空）";
  $("cf-database").value = "";
  $("cf-env").value = "green";
  $("btn-conn-delete").classList.add("hidden");
  $("cf-feedback").classList.add("hidden");
}

function fillConnectionForm(conn) {
  $("cf-id").value = conn.id;
  $("cf-name").value = conn.name;
  $("cf-host").value = conn.host;
  $("cf-port").value = String(conn.port);
  $("cf-user").value = conn.user;
  $("cf-password").value = "";
  $("cf-password").placeholder = conn.hasPassword ? "已加密保存（留空保留原密码）" : "空密码";
  $("cf-database").value = conn.database || "";
  $("cf-env").value = conn.envTag || "neutral";
  $("btn-conn-delete").classList.remove("hidden");
  $("cf-feedback").classList.add("hidden");
}

function readConnectionFormInput(forcePasswordIfEmpty = false) {
  const id = $("cf-id").value.trim() || null;
  const pwd = $("cf-password").value;
  return {
    id,
    name: $("cf-name").value.trim() || "未命名连接",
    host: $("cf-host").value.trim() || "127.0.0.1",
    port: Number($("cf-port").value) || 3306,
    user: $("cf-user").value.trim() || "root",
    password: pwd,
    keepExistingPassword: Boolean(id && pwd === "" && !forcePasswordIfEmpty),
    database: $("cf-database").value.trim() || null,
    envTag: $("cf-env").value,
  };
}

function showConnFeedback(text, isError = false) {
  const el = $("cf-feedback");
  el.textContent = text;
  el.classList.remove("hidden", "error");
  if (isError) el.classList.add("error");
}

async function connectById(id) {
  setStatus("正在连接 MySQL...");
  const info = await api.connectDb(id);
  appState.activeConnection = info;
  if (info.database) expandedDbs.add(info.database);
  updateConnectionUI();
  const modeHint =
    info.safetyState?.mode === "ReadOnly"
      ? "只读保护"
      : info.safetyState?.mode === "Sandbox"
      ? "沙盒模式"
      : "正常模式";
  setStatus(
    `已连接到 ${info.name}（MySQL ${info.serverVersion}，线程 ${info.connectionId}，${modeHint}）`
  );

  const meta = await api.getMetadata();
  appState.metadata = meta;
  renderDatabaseSelector();
  renderSchemaTree();
  updateEditorSchema(meta, info.database);
}

/* ---------------- 历史文件弹窗 ---------------- */
async function openHistoryDialog() {
  const listEl = $("history-list");
  listEl.innerHTML = "<li>正在加载...</li>";
  $("dlg-history").showModal();
  try {
    const items = await api.listHistoryFiles();
    if (!items.length) {
      listEl.innerHTML = `<li>暂无历史记录。执行一次 SQL 后会自动保存至 data/history/。</li>`;
      return;
    }
    listEl.innerHTML = "";
    for (const item of items) {
      const li = document.createElement("li");
      li.innerHTML = `
        <div class="history-meta">${escapeHtml(item.filename)} · ${escapeHtml(item.createdAt)}</div>
        <div class="history-preview">${escapeHtml(item.preview)}</div>
      `;
      li.addEventListener("click", async () => {
        const content = await api.readHistoryFile(item.filename);
        addNewTab(item.filename.replace(/\.sql$/i, ""), content);
        $("dlg-history").close();
      });
      listEl.appendChild(li);
    }
  } catch (e) {
    listEl.innerHTML = `<li>加载历史记录失败：${escapeHtml(String(e))}</li>`;
  }
}

/* ---------------- 环境自检 ---------------- */
async function handleEnvCheck() {
  try {
    const report = await api.runEnvCheck();
    const lines = [
      report.summary,
      `系统平台：${report.os_name}`,
      `数据目录：${report.data_dir}`,
      `本地 3306 端口：${report.mysql_port_open ? "已开放监听" : "未检测到监听"}`,
      "",
      "诊断建议：",
      ...report.hints.map((h) => `- ${h}`),
    ];
    showMessageDialog("环境自检报告 (F5)", lines.join("\n"), !report.mysql_port_open);
  } catch (e) {
    showMessageDialog("环境自检失败", String(e));
  }
}

/* ---------------- 拖拽分栏 ---------------- */
function initSplitResizers() {
  const sidebar = $("sidebar");
  const resizerV = $("resizer-v");
  let draggingV = false;

  resizerV.addEventListener("mousedown", () => {
    draggingV = true;
    document.body.style.cursor = "col-resize";
  });

  const editorPane = $("editor-pane");
  const resizerH = $("resizer-h");
  let draggingH = false;

  resizerH.addEventListener("mousedown", () => {
    draggingH = true;
    document.body.style.cursor = "row-resize";
  });

  window.addEventListener("mousemove", (ev) => {
    if (draggingV) {
      const nextW = Math.min(520, Math.max(180, ev.clientX));
      sidebar.style.width = `${nextW}px`;
    } else if (draggingH) {
      const mainRect = editorPane.parentElement.getBoundingClientRect();
      const topOffset = mainRect.top + 34;
      const avail = mainRect.height - 34;
      const nextH = Math.min(avail - 100, Math.max(120, ev.clientY - topOffset));
      editorPane.style.height = `${nextH}px`;
    }
  });

  window.addEventListener("mouseup", () => {
    if (draggingV || draggingH) {
      draggingV = false;
      draggingH = false;
      document.body.style.cursor = "";
      const ratio = Math.round(
        (editorPane.getBoundingClientRect().height /
          Math.max(1, editorPane.parentElement.getBoundingClientRect().height - 34)) *
          100
      );
      api
        .saveLayoutState({
          sidebarWidth: Math.round(sidebar.getBoundingClientRect().width),
          editorHeightRatio: ratio,
        })
        .catch(() => {});
    }
  });
}

/* ---------------- 入口初始化 ---------------- */
async function bootstrap() {
  try {
    appState.settings = await api.getSettings();
    const ap = appState.settings.appearance;
    if (ap?.sidebar_width) $("sidebar").style.width = `${ap.sidebar_width}px`;
    if (ap?.editor_height_ratio) $("editor-pane").style.height = `${ap.editor_height_ratio}%`;
  } catch (e) {
    setStatus(`读取配置失败: ${e}`);
  }

  renderTabs();
  const initialTab = getActiveTab();
  initEditor($("cm-host"), initialTab.sql, {
    onRun: () => runOrStopSql(false, null),
    onRunAll: () => runOrStopSql(false, getAllSqlTarget()),
    onChange: (doc) => {
      getActiveTab().sql = doc;
    },
  });

  await api.onMetadataReady((meta) => {
    appState.metadata = meta;
    renderDatabaseSelector();
    renderSchemaTree();
    updateEditorSchema(meta, appState.activeConnection?.database);
    setStatus(`元数据加载完成（${meta.databases.length} 个数据库，支持 Tab 字段智能补全）`);
  });

  // 监听窗口右上角关闭按钮拦截事件（沙盒脏数据弹窗）
  await api.onConfirmDirtyExit(() => {
    openDirtyDecisionDialog(
      "退出前请处理沙盒未提交修改",
      "沙盒模式中有尚未提交的数据修改！直接退出可能会丢失未提交更改，请选择提交或回滚。",
      async (action) => {
        await handleSafeExitFlow(action);
      }
    );
  });

  $("btn-run-stop").addEventListener("click", () => runOrStopSql(false, null));
  $("btn-conn-manager").addEventListener("click", openConnectionsDialog);
  $("btn-history").addEventListener("click", openHistoryDialog);
  $("btn-env-check").addEventListener("click", handleEnvCheck);
  $("btn-new-tab").addEventListener("click", () => addNewTab());
  $("btn-toggle-sidebar").addEventListener("click", () => {
    $("sidebar").classList.toggle("hidden");
    $("resizer-v").classList.toggle("hidden");
  });

  $("db-select").addEventListener("change", (ev) => {
    if (ev.target.value) switchDatabase(ev.target.value);
  });

  $("btn-disconnect").addEventListener("click", () => handleDisconnectFlow(null));

  // 三态模式开关 & 沙盒提交/回滚按钮
  document.querySelectorAll("#mode-segmented .seg-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetMode = btn.dataset.mode;
      if (targetMode) handleModeSwitch(targetMode, false, null);
    });
  });

  $("btn-sandbox-commit").addEventListener("click", async () => {
    try {
      const next = await api.sandboxCommit();
      updateSafetyUI(next);
      setStatus("沙盒事务已提交 (COMMIT)");
    } catch (e) {
      showMessageDialog("提交失败", String(e));
    }
  });

  $("btn-sandbox-rollback").addEventListener("click", async () => {
    try {
      const next = await api.sandboxRollback();
      updateSafetyUI(next);
      setStatus("沙盒事务已回滚 (ROLLBACK)");
    } catch (e) {
      showMessageDialog("回滚失败", String(e));
    }
  });

  // 沙盒计数徽章 / 沙盒区域悬停展示未提交明细提示框，移开立即隐藏
  const showSandboxTooltip = () => {
    const count = Number(appState.safetyState?.uncommittedCount || 0);
    if (appState.safetyState?.mode === "Sandbox" && count > 0) {
      $("sandbox-tooltip").classList.remove("hidden");
    }
  };
  const hideSandboxTooltip = () => {
    $("sandbox-tooltip").classList.add("hidden");
  };
  $("sandbox-dirty-badge").addEventListener("mouseenter", showSandboxTooltip);
  $("sandbox-dirty-badge").addEventListener("mouseleave", hideSandboxTooltip);
  $("sandbox-actions").addEventListener("mouseenter", showSandboxTooltip);
  $("sandbox-actions").addEventListener("mouseleave", hideSandboxTooltip);

  // 报错医生一键修复重跑（支持点击按钮及弹窗内 Enter 快捷键）
  $("btn-ed-fix-rerun").addEventListener("click", applyFixAndRerun);
  $("dlg-error-doctor").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && activeErrorDoctorState?.fixedSql) {
      ev.preventDefault();
      applyFixAndRerun();
    }
  });

  // 高危二次确认弹窗
  $("btn-danger-cancel").addEventListener("click", () => {
    activeDangerTarget = null;
    $("dlg-danger-confirm").close();
    setStatus("已取消高危操作");
  });
  $("btn-danger-confirm").addEventListener("click", async () => {
    const t = activeDangerTarget;
    activeDangerTarget = null;
    $("dlg-danger-confirm").close();
    if (t) await runOrStopSql(true, t);
  });

  // 脏沙盒三选一决策弹窗
  $("btn-dirty-cancel").addEventListener("click", () => {
    activeDirtyCallback = null;
    $("dlg-dirty-decision").close();
  });
  $("btn-dirty-commit").addEventListener("click", async () => {
    const cb = activeDirtyCallback;
    activeDirtyCallback = null;
    $("dlg-dirty-decision").close();
    if (cb) await cb("Commit");
  });
  $("btn-dirty-rollback").addEventListener("click", async () => {
    const cb = activeDirtyCallback;
    activeDirtyCallback = null;
    $("dlg-dirty-decision").close();
    if (cb) await cb("Rollback");
  });

  // 红色库解除只读确认弹窗
  $("btn-red-cancel").addEventListener("click", () => {
    activeRedTargetMode = null;
    $("dlg-red-confirm").close();
  });
  $("btn-red-confirm").addEventListener("click", async () => {
    const m = activeRedTargetMode;
    activeRedTargetMode = null;
    $("dlg-red-confirm").close();
    if (m) await handleModeSwitch(m, true, null);
  });

  $("btn-refresh-meta").addEventListener("click", async () => {
    if (!appState.activeConnection) return;
    setStatus("正在刷新元数据...");
    await api.refreshMetadata();
  });

  document.addEventListener("mousedown", (ev) => {
    if (
      !ev.target.closest("#tree-context-menu") &&
      !ev.target.closest("#editor-context-menu")
    ) {
      hideAllContextMenus();
    }
  });
  window.addEventListener("blur", hideAllContextMenus);
  window.addEventListener("resize", hideAllContextMenus);

  $("cm-host").addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
    openEditorContextMenu(ev.clientX, ev.clientY);
  });

  $("editor-context-menu").addEventListener("click", async (ev) => {
    const btn = ev.target.closest("button[data-action]");
    if (!btn || btn.disabled) return;
    const action = btn.dataset.action;
    hideAllContextMenus();

    if (action === "run-current") {
      await runOrStopSql(false, null);
    } else if (action === "run-all") {
      await runOrStopSql(false, getAllSqlTarget());
    } else if (action === "toggle-comment") {
      toggleSqlLineComment();
    } else if (action === "cut") {
      const text = getSelectedText();
      if (text) {
        try {
          await navigator.clipboard.writeText(text);
        } catch {
          document.execCommand("copy");
        }
        deleteSelectedText();
      }
    } else if (action === "copy") {
      const text = getSelectedText();
      if (text) {
        try {
          await navigator.clipboard.writeText(text);
        } catch {
          document.execCommand("copy");
        }
      }
      focusEditor();
    } else if (action === "paste") {
      try {
        const clip = await navigator.clipboard.readText();
        if (clip) insertTextAtCursor(clip);
        else focusEditor();
      } catch {
        focusEditor();
        document.execCommand("paste");
      }
    } else if (action === "select-all") {
      selectAllEditor();
    }
  });

  $("tree-context-menu").addEventListener("click", async (ev) => {
    const action = ev.target.dataset?.action;
    if (!action || !contextTarget) return;
    const { database, table } = contextTarget;
    hideAllContextMenus();

    if (action === "preview") {
      updateRunButtonUI(true);
      setStatus(`正在预览 ${database}.${table} 前 100 行...`);
      try {
        const res = await api.previewTable(database, table);
        getActiveTab().result = res;
        renderResult(res);
        setStatus(res.message);
      } catch (e) {
        showMessageDialog("预览表失败", String(e));
      } finally {
        updateRunButtonUI(false);
      }
    } else if (action === "ddl") {
      try {
        const ddl = await api.showCreateTable(database, table);
        showMessageDialog(`建表语句：${database}.${table}`, ddl, false);
      } catch (e) {
        showMessageDialog("获取建表语句失败", String(e));
      }
    } else if (action === "insert-name") {
      insertTextAtCursor(`\`${database}\`.\`${table}\``);
    }
  });

  document.querySelectorAll("[data-close]").forEach((btn) => {
    btn.addEventListener("click", () => $(btn.dataset.close).close());
  });

  $("btn-conn-new").addEventListener("click", resetConnectionForm);
  $("btn-conn-test").addEventListener("click", async () => {
    showConnFeedback("正在测试连接...");
    try {
      const msg = await api.testConnection(readConnectionFormInput());
      showConnFeedback(msg, false);
    } catch (e) {
      showConnFeedback(String(e), true);
    }
  });

  $("btn-conn-delete").addEventListener("click", async () => {
    const id = $("cf-id").value;
    if (!id) return;
    await api.deleteConnection(id);
    resetConnectionForm();
    await refreshConnectionList();
  });

  $("conn-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    try {
      const saved = await api.saveConnection(readConnectionFormInput());
      await refreshConnectionList();
      fillConnectionForm(saved);
      showConnFeedback("连接配置已加密保存。");
    } catch (e) {
      showConnFeedback(String(e), true);
    }
  });

  $("btn-conn-save-connect").addEventListener("click", async () => {
    try {
      const saved = await api.saveConnection(readConnectionFormInput());
      await refreshConnectionList();
      await connectById(saved.id);
      $("dlg-connections").close();
    } catch (e) {
      showConnFeedback(String(e), true);
    }
  });

  window.addEventListener("keydown", async (ev) => {
    if (ev.key === "Escape") {
      hideAllContextMenus();
    } else if (ev.key === "F5") {
      ev.preventDefault();
      await handleEnvCheck();
    } else if (ev.ctrlKey && !ev.shiftKey && ev.key.toLowerCase() === "n") {
      ev.preventDefault();
      addNewTab();
    } else if (ev.ctrlKey && !ev.shiftKey && ev.key.toLowerCase() === "o") {
      ev.preventDefault();
      await openHistoryDialog();
    } else if (ev.ctrlKey && !ev.shiftKey && ev.key.toLowerCase() === "b") {
      ev.preventDefault();
      $("sidebar").classList.toggle("hidden");
      $("resizer-v").classList.toggle("hidden");
    } else if (ev.ctrlKey && ev.shiftKey && ev.key.toLowerCase() === "d") {
      ev.preventDefault();
      if (appState.activeConnection) {
        await handleDisconnectFlow(null);
      }
    } else if (ev.ctrlKey && !ev.shiftKey && ev.key.toLowerCase() === "q") {
      ev.preventDefault();
      await handleSafeExitFlow(null);
    }
  });

  initSplitResizers();
  updateConnectionUI();
}

bootstrap();
