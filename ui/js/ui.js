import { api } from "./api.js";
import { appState, createTab, getActiveTab } from "./state.js";
import {
  initEditor,
  setEditorContent,
  insertTextAtCursor,
  updateEditorSchema,
  getSelectedOrCurrentSql,
} from "./editor.js";

const $ = (id) => document.getElementById(id);

let contextTarget = null;
let expandedDbs = new Set();
let expandedTables = new Set();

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
    return;
  }

  const tag = conn.envTag || "neutral";
  banner.classList.add(`env-${tag}`);
  banner.title = tag === "red" ? "重要/生产环境连接" : tag === "green" ? "本地/练习环境连接" : "数据库连接";
  dot.classList.add(`dot-${tag}`);
  label.textContent = `${conn.name} (${conn.host}:${conn.port})`;
  dbSelect.disabled = false;
  btnDisc.disabled = false;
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

function openTreeContextMenu(x, y, database, table) {
  contextTarget = { database, table };
  const menu = $("tree-context-menu");
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  menu.classList.remove("hidden");
}

function hideTreeContextMenu() {
  $("tree-context-menu").classList.add("hidden");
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
    emptyEl.textContent = "按 Ctrl + Enter 执行当前语句或选中 SQL，输入表别名后按 Tab 可智能补全字段。";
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

  // 构建表头
  const trHead = document.createElement("tr");
  for (const col of result.columns) {
    const th = document.createElement("th");
    th.innerHTML = `${escapeHtml(col.name)}<span class="col-type">${escapeHtml(col.typeName)}</span>`;
    trHead.appendChild(th);
  }
  thead.innerHTML = "";
  thead.appendChild(trHead);

  // 渲染行（严格区分 NULL、空字符串 "" 与 <BLOB ...>）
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

async function runOrStopSql() {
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

  const sql = getSelectedOrCurrentSql();
  if (!sql) {
    setStatus("没有可执行的 SQL 语句。");
    return;
  }

  const tab = getActiveTab();
  updateRunButtonUI(true);
  setStatus("正在执行 SQL...");

  try {
    const result = await api.executeSql(sql);
    tab.result = result;
    renderResult(result);
    setStatus(result.message || "执行完成");

    if (appState.settings?.editor?.auto_save_history !== false) {
      api.saveHistorySql(sql, tab.title).catch(() => {});
    }
  } catch (e) {
    const errText = String(e);
    setStatus("SQL 执行出错");
    showMessageDialog("SQL 执行失败", errText, true);
  } finally {
    updateRunButtonUI(false);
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
  setStatus(`已连接到 ${info.name}（MySQL ${info.serverVersion}，连接线程 ID: ${info.connectionId}）`);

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
      const topOffset = mainRect.top + 34; // tabbar height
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
  // 1. 加载默认/持久化设置
  try {
    appState.settings = await api.getSettings();
    const ap = appState.settings.appearance;
    if (ap?.sidebar_width) $("sidebar").style.width = `${ap.sidebar_width}px`;
    if (ap?.editor_height_ratio) $("editor-pane").style.height = `${ap.editor_height_ratio}%`;
  } catch (e) {
    setStatus(`读取配置失败: ${e}`);
  }

  // 2. 初始化多标签与 CodeMirror 6
  renderTabs();
  const initialTab = getActiveTab();
  initEditor($("cm-host"), initialTab.sql, {
    onRun: runOrStopSql,
    onChange: (doc) => {
      getActiveTab().sql = doc;
    },
  });

  // 3. 监听异步元数据就绪事件
  await api.onMetadataReady((meta) => {
    appState.metadata = meta;
    renderDatabaseSelector();
    renderSchemaTree();
    updateEditorSchema(meta, appState.activeConnection?.database);
    setStatus(
      `元数据加载完成（${meta.databases.length} 个数据库，支持 Tab 字段智能补全）`
    );
  });

  // 4. 绑定工具栏与弹窗事件
  $("btn-run-stop").addEventListener("click", runOrStopSql);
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

  $("btn-disconnect").addEventListener("click", async () => {
    await api.disconnectDb();
    appState.activeConnection = null;
    appState.metadata = { databases: [], tables: {}, columns: {} };
    updateConnectionUI();
    renderSchemaTree();
    updateEditorSchema(null, null);
    setStatus("已断开 MySQL 连接");
  });

  $("btn-refresh-meta").addEventListener("click", async () => {
    if (!appState.activeConnection) return;
    setStatus("正在刷新元数据...");
    await api.refreshMetadata();
  });

  // 右键菜单动作
  document.addEventListener("click", hideTreeContextMenu);
  $("tree-context-menu").addEventListener("click", async (ev) => {
    const action = ev.target.dataset?.action;
    if (!action || !contextTarget) return;
    const { database, table } = contextTarget;
    hideTreeContextMenu();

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

  // 弹窗关闭按钮
  document.querySelectorAll("[data-close]").forEach((btn) => {
    btn.addEventListener("click", () => $(btn.dataset.close).close());
  });

  // 连接表单事件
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

  // 全局快捷键
  window.addEventListener("keydown", async (ev) => {
    if (ev.key === "F5") {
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
        $("btn-disconnect").click();
      }
    } else if (ev.ctrlKey && !ev.shiftKey && ev.key.toLowerCase() === "q") {
      ev.preventDefault();
      await api.safeExit();
    }
  });

  initSplitResizers();
  updateConnectionUI();
}

bootstrap();
