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
import {
  initSettingsCenter,
  openSettingsDialog,
  applyVisualSettings,
  resolveIsDark,
  THEME_LABELS,
} from "./settings.js";
import { CHEATSHEET_CATEGORIES, filterCheatsheet } from "./cheatsheet.js";
import { initOnboarding, openOnboardingDialog } from "./onboarding.js";
import { initFeedback, openFeedbackDialog } from "./feedback.js";
import { renderExplainReport } from "./explain.js";
import {
  initUpdater,
  checkForUpdatesInteractive,
  scheduleStartupUpdateCheck,
} from "./updater.js";
import { initSpatialNavigation } from "./spatial-nav.js";

const $ = (id) => document.getElementById(id);

let contextTarget = null;
let expandedDbs = new Set();
let expandedTables = new Set();
let isLoadingMetadata = false;
let metadataLoadTimer = null;

function isNativeTextOrSelectControl(target) {
  if (!target || !(target instanceof Element)) return false;
  return Boolean(target.closest('.cm-editor, input, textarea, select, [contenteditable="true"]'));
}

function bindKeyboardActivatable(el, onActivate) {
  el.setAttribute("role", "button");
  el.tabIndex = 0;
  el.addEventListener("keydown", (ev) => {
    if (isNativeTextOrSelectControl(ev.target)) return;
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      onActivate(ev);
    }
  });
}

function beginMetadataLoading() {
  isLoadingMetadata = true;
  if (metadataLoadTimer) clearTimeout(metadataLoadTimer);
  metadataLoadTimer = setTimeout(() => {
    if (isLoadingMetadata) {
      isLoadingMetadata = false;
      renderSchemaTree();
    }
  }, 10000);
}

function finishMetadataLoading() {
  isLoadingMetadata = false;
  if (metadataLoadTimer) {
    clearTimeout(metadataLoadTimer);
    metadataLoadTimer = null;
  }
}

async function refreshSchemaMetadata() {
  if (!appState.activeConnection) return;
  beginMetadataLoading();
  renderSchemaTree();
  setStatus("正在刷新元数据...");
  try {
    await api.refreshMetadata();
  } catch (e) {
    finishMetadataLoading();
    renderSchemaTree();
    showMessageDialog("刷新元数据失败", String(e));
  }
}

let activeErrorDoctorState = null;
let activeDangerTarget = null;
let activeDirtyCallback = null;
let activeRedTargetMode = null;
let activeCsvPreview = null;
let paletteIndex = 0;
let filteredPaletteActions = [];
let helpActiveCategory = "all";
let sandboxSettleTimer = null;
let sandboxTransitionToken = 0;
let toastTimer = null;

function ensureSandboxInnerWrapper() {
  const sandboxBox = $("sandbox-actions");
  if (!sandboxBox || sandboxBox.querySelector(":scope > .sandbox-actions-inner")) return;
  const inner = document.createElement("div");
  inner.className = "sandbox-actions-inner";
  while (sandboxBox.firstChild) {
    inner.appendChild(sandboxBox.firstChild);
  }
  sandboxBox.appendChild(inner);
}

function showFluentToast(text, kind = "info") {
  const el = $("fluent-toast");
  if (!el) return;
  el.textContent = text;
  el.classList.remove("hidden", "toast-warn");
  if (kind === "warn") el.classList.add("toast-warn");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.add("hidden");
  }, 3800);
}

function showMessageDialog(title, text, isError = true) {
  $("msg-title").textContent = title;
  const pre = $("msg-pre");
  pre.textContent = text;
  pre.classList.toggle("info", !isError);
  const copyBtn = $("btn-msg-copy");
  if (copyBtn) {
    copyBtn.textContent = "复制内容";
  }
  $("dlg-message").showModal();
}

function setStatus(text) {
  $("status-message").textContent = text;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

const SVG_PLAY = `<svg class="toolbar-svg" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M5.5 4.2C5.5 3.6 6.16 3.23 6.67 3.55L15.42 9.05C15.9 9.35 15.9 10.05 15.42 10.35L6.67 15.85C6.16 16.17 5.5 15.8 5.5 15.2V4.2Z"/></svg>`;
const SVG_STOP = `<svg class="toolbar-svg" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><rect x="5" y="5" width="10" height="10" rx="2"/></svg>`;
const SVG_DB = `<svg class="tree-svg" viewBox="0 0 16 16" fill="none" aria-hidden="true"><ellipse cx="8" cy="4" rx="5" ry="2" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/><path d="M3 4V12C3 13.1 5.24 14 8 14C10.76 14 13 13.1 13 12V4M3 8C3 9.1 5.24 10 8 10C10.76 10 13 9.1 13 8" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const SVG_TABLE = `<svg class="tree-svg" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.6" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/><path d="M2.2 6.5H13.8M6.5 6.5V13.2" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const SVG_EMPTY_CAT = `<svg class="empty-cat-svg" viewBox="0 0 32 32" fill="none" aria-hidden="true"><path d="M20.5 7.5C18.5 6.3 15.7 5.9 12.8 6.8C8.8 8 6.8 11.8 7 16C7.3 21.3 11.4 24.5 16.5 24.2C19.3 24 21.7 22.6 22.8 20" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/><path d="M13 14.5L12.6 11.2L15.6 13.1H19.4L22.4 11.2L22 14.5C23.1 15.7 23.6 17.3 23 19C22.2 21 19.8 22 17.5 22C15.2 22 12.8 21 12 19C11.4 17.3 11.9 15.7 13 14.5Z" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/><path d="M14.7 16.7C15.1 16.2 15.7 16.2 16.1 16.7M18.9 16.7C19.3 16.2 19.9 16.2 20.3 16.7" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

function updateRunButtonUI(executing) {
  appState.isExecuting = executing;
  const btn = $("btn-run-stop");
  const icon = $("run-stop-icon");
  const label = $("run-stop-label");
  if (executing) {
    btn.classList.remove("btn-primary");
    btn.classList.add("btn-danger");
    icon.innerHTML = SVG_STOP;
    label.textContent = "停止";
    btn.title = "立即强停正在执行的查询 (KILL QUERY)";
  } else {
    btn.classList.remove("btn-danger");
    btn.classList.add("btn-primary");
    icon.innerHTML = SVG_PLAY;
    label.textContent = "运行";
    if (appState.settings?.learning?.show_shortcut_tooltips !== false) {
      btn.title = btn.dataset.tip || "运行选中或当前语句 (Ctrl+Enter)";
    }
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
  const commitBtn = $("btn-sandbox-commit");
  const rollbackBtn = $("btn-sandbox-rollback");
  const dirtyBadge = $("sandbox-dirty-badge");
  const tooltipEl = $("sandbox-tooltip");
  const modeChip = $("status-mode-badge");

  const setSandboxExpanded = (open) => {
    ensureSandboxInnerWrapper();
    if (sandboxSettleTimer) {
      clearTimeout(sandboxSettleTimer);
      sandboxSettleTimer = null;
    }
    sandboxTransitionToken += 1;
    const token = sandboxTransitionToken;

    if (open) {
      const alreadyOpen = sandboxBox.classList.contains("is-open");
      if (!alreadyOpen) {
        sandboxBox.classList.remove("is-settled");
        void sandboxBox.offsetWidth;
        sandboxBox.classList.add("is-open");
      }
      sandboxBox.setAttribute("aria-hidden", "false");
      if (commitBtn) commitBtn.disabled = false;
      if (rollbackBtn) rollbackBtn.disabled = false;

      if (!alreadyOpen) {
        const settleNow = () => {
          if (token !== sandboxTransitionToken) return;
          if (sandboxBox.classList.contains("is-open")) {
            sandboxBox.classList.add("is-settled");
          }
        };
        const onTransitionEnd = (ev) => {
          if (ev.target === sandboxBox && ev.propertyName === "grid-template-columns") {
            sandboxBox.removeEventListener("transitionend", onTransitionEnd);
            settleNow();
          }
        };
        sandboxBox.addEventListener("transitionend", onTransitionEnd);
        sandboxSettleTimer = setTimeout(() => {
          sandboxBox.removeEventListener("transitionend", onTransitionEnd);
          settleNow();
        }, 360);
      } else {
        sandboxBox.classList.add("is-settled");
      }
    } else {
      if (tooltipEl) tooltipEl.classList.add("hidden");
      sandboxBox.classList.remove("is-settled");
      void sandboxBox.offsetWidth;
      sandboxBox.classList.remove("is-open");
      sandboxBox.setAttribute("aria-hidden", "true");
      if (commitBtn) commitBtn.disabled = true;
      if (rollbackBtn) rollbackBtn.disabled = true;
    }
  };

  if (!appState.activeConnection) {
    setSandboxExpanded(false);
    dirtyBadge.classList.add("hidden");
    tooltipEl.classList.add("hidden");
    modeChip.classList.add("hidden");
    syncModeButtonsDisabled();
    return;
  }

  const count = Number(s.uncommittedCount ?? (s.hasUncommitted ? 1 : 0));
  const ops = Array.isArray(s.uncommittedOps) ? s.uncommittedOps : [];

  if (mode === "Sandbox") {
    setSandboxExpanded(true);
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
    setSandboxExpanded(false);
    dirtyBadge.classList.add("hidden");
    tooltipEl.classList.add("hidden");
    modeChip.textContent = "只读保护中";
    modeChip.className = "status-chip chip-warn";
  } else {
    setSandboxExpanded(false);
    dirtyBadge.classList.add("hidden");
    tooltipEl.classList.add("hidden");
    modeChip.classList.add("hidden");
  }

  syncModeButtonsDisabled();
}

function updateConnectionUI() {
  const conn = appState.activeConnection;
  const pill = $("btn-conn-manager");
  const dot = $("conn-dot");
  const label = $("conn-label");
  const dbSelect = $("db-select");
  const btnDisc = $("btn-disconnect");

  dot.className = "conn-dot";
  pill.classList.remove("conn-pill-red");

  if (!conn) {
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
    if (!getActiveTab()?.result) renderResult(null);
    return;
  }

  const tag = conn.envTag || "neutral";
  dot.classList.add(`dot-${tag}`);
  if (tag === "red") {
    pill.classList.add("conn-pill-red");
  }
  label.textContent = `${conn.name} (${conn.host}:${conn.port})`;
  dbSelect.disabled = false;
  btnDisc.disabled = false;
  if (conn.safetyState) {
    updateSafetyUI(conn.safetyState);
  }
  if (!getActiveTab()?.result) renderResult(null);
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

function focusTreeItemByKey(container, treeKey) {
  if (!treeKey) return;
  const target = container.querySelector(`[data-tree-key="${CSS.escape(treeKey)}"]`);
  if (target) {
    target.focus();
    target.scrollIntoView({ block: "nearest" });
  }
}

function focusAdjacentTreeItem(container, currentKey, delta) {
  const items = Array.from(container.querySelectorAll('[role="treeitem"]'));
  if (!items.length) return;
  const idx = items.findIndex((el) => el.dataset.treeKey === currentKey);
  if (idx < 0) {
    const fallback = delta >= 0 ? items[0] : items[items.length - 1];
    fallback?.focus();
    fallback?.scrollIntoView({ block: "nearest" });
    return;
  }
  const next = items[Math.min(items.length - 1, Math.max(0, idx + delta))];
  if (next) {
    next.focus();
    next.scrollIntoView({ block: "nearest" });
  }
}

function focusEdgeTreeItem(container, edge) {
  const items = Array.from(container.querySelectorAll('[role="treeitem"]'));
  if (!items.length) return;
  const target = edge === "first" ? items[0] : items[items.length - 1];
  if (target) {
    target.focus();
    target.scrollIntoView({ block: "nearest" });
  }
}

function renderSchemaTree(restoreFocusKey = null) {
  const container = $("schema-tree");
  const focusKeyToRestore =
    restoreFocusKey ||
    (document.activeElement && container.contains(document.activeElement)
      ? document.activeElement.dataset?.treeKey || null
      : null);

  if (!appState.activeConnection) {
    container.setAttribute("aria-busy", "false");
    container.innerHTML = `
      <div class="empty-hint">
        <p>尚未连接 MySQL。</p>
        <p>点击顶部连接胶囊或按 <strong>F5</strong> 检测本地 3306 端口。</p>
      </div>`;
    return;
  }

  if (isLoadingMetadata) {
    container.setAttribute("aria-busy", "true");
    container.innerHTML = `
      <div class="empty-hint empty-loading" role="status">
        <span class="loading-spinner" aria-hidden="true"></span>
        <span>正在加载数据库结构元数据…</span>
      </div>`;
    return;
  }

  container.setAttribute("aria-busy", "false");
  const dbs = appState.metadata?.databases || [];
  if (dbs.length === 0) {
    container.innerHTML = `
      <div class="empty-hint">
        <p>当前实例暂无可见数据库，或账号暂无查看权限。</p>
        <div class="empty-actions">
          <button id="btn-empty-refresh-meta" type="button" class="btn btn-sm btn-ghost">刷新元数据</button>
        </div>
      </div>`;
    $("btn-empty-refresh-meta")?.addEventListener("click", refreshSchemaMetadata);
    return;
  }

  container.innerHTML = "";
  const activeDb = appState.activeConnection?.database;

  const toggleTableExpand = async (db, table, key, focusKey) => {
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
    renderSchemaTree(focusKey);
  };

  for (const db of dbs) {
    const dbWrap = document.createElement("div");
    dbWrap.className = "tree-db";

    const dbRow = document.createElement("div");
    dbRow.className = "tree-db-row" + (db === activeDb ? " active-db" : "");
    const isExpanded = expandedDbs.has(db);
    const dbKey = `db:${db}`;
    dbRow.setAttribute("role", "treeitem");
    dbRow.setAttribute("aria-expanded", isExpanded ? "true" : "false");
    dbRow.tabIndex = 0;
    dbRow.dataset.treeKey = dbKey;
    dbRow.innerHTML = `<span class="tree-chevron ${isExpanded ? "expanded" : ""}" aria-hidden="true">▸</span>${SVG_DB}<span class="tree-node-name">${escapeHtml(db)}</span>`;
    dbRow.addEventListener("click", () => {
      if (expandedDbs.has(db)) expandedDbs.delete(db);
      else expandedDbs.add(db);
      renderSchemaTree(dbKey);
    });
    dbRow.addEventListener("dblclick", async () => {
      await switchDatabase(db);
    });
    dbRow.addEventListener("keydown", async (ev) => {
      if (isNativeTextOrSelectControl(ev.target)) return;
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        if (expandedDbs.has(db)) expandedDbs.delete(db);
        else expandedDbs.add(db);
        renderSchemaTree(dbKey);
      } else if (ev.key === "ArrowRight") {
        ev.preventDefault();
        if (!expandedDbs.has(db)) {
          expandedDbs.add(db);
          renderSchemaTree(dbKey);
        } else {
          const firstChild = dbWrap.querySelector(".tree-table-row[role='treeitem']");
          if (firstChild) {
            firstChild.focus();
            firstChild.scrollIntoView({ block: "nearest" });
          }
        }
      } else if (ev.key === "ArrowLeft") {
        ev.preventDefault();
        if (expandedDbs.has(db)) {
          expandedDbs.delete(db);
          renderSchemaTree(dbKey);
        }
      } else if (ev.key === "ArrowDown") {
        ev.preventDefault();
        focusAdjacentTreeItem(container, dbKey, 1);
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        focusAdjacentTreeItem(container, dbKey, -1);
      } else if (ev.key === "Home") {
        ev.preventDefault();
        focusEdgeTreeItem(container, "first");
      } else if (ev.key === "End") {
        ev.preventDefault();
        focusEdgeTreeItem(container, "last");
      }
    });
    dbWrap.appendChild(dbRow);

    if (isExpanded) {
      const tablesWrap = document.createElement("div");
      tablesWrap.className = "tree-tables";
      tablesWrap.setAttribute("role", "group");
      const tables = appState.metadata?.tables?.[db] || [];
      for (const table of tables) {
        const key = `${db}.${table}`;
        const tKey = `table:${key}`;
        const tExpanded = expandedTables.has(key);
        const tRow = document.createElement("div");
        tRow.className = "tree-table-row";
        tRow.setAttribute("role", "treeitem");
        tRow.setAttribute("aria-expanded", tExpanded ? "true" : "false");
        tRow.tabIndex = 0;
        tRow.dataset.treeKey = tKey;
        tRow.dataset.parentDb = dbKey;
        tRow.innerHTML = `<span class="tree-chevron ${tExpanded ? "expanded" : ""}" aria-hidden="true">▸</span>${SVG_TABLE}<span class="tree-node-name">${escapeHtml(table)}</span>`;
        tRow.addEventListener("click", () => toggleTableExpand(db, table, key, tKey));
        tRow.addEventListener("keydown", async (ev) => {
          if (isNativeTextOrSelectControl(ev.target)) return;
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            await toggleTableExpand(db, table, key, tKey);
          } else if (ev.key === "ArrowRight") {
            ev.preventDefault();
            if (!tExpanded) {
              await toggleTableExpand(db, table, key, tKey);
            } else {
              const firstCol = tRow.nextElementSibling?.classList.contains("tree-cols")
                ? tRow.nextElementSibling.querySelector('.tree-col-row[role="treeitem"]')
                : null;
              if (firstCol) {
                firstCol.focus();
                firstCol.scrollIntoView({ block: "nearest" });
              }
            }
          } else if (ev.key === "ArrowLeft") {
            ev.preventDefault();
            focusTreeItemByKey(container, dbKey);
          } else if (ev.key === "ArrowDown") {
            ev.preventDefault();
            focusAdjacentTreeItem(container, tKey, 1);
          } else if (ev.key === "ArrowUp") {
            ev.preventDefault();
            focusAdjacentTreeItem(container, tKey, -1);
          } else if (ev.key === "Home") {
            ev.preventDefault();
            focusEdgeTreeItem(container, "first");
          } else if (ev.key === "End") {
            ev.preventDefault();
            focusEdgeTreeItem(container, "last");
          }
        });

        tRow.addEventListener("contextmenu", (ev) => {
          ev.preventDefault();
          openTreeContextMenu(ev.clientX, ev.clientY, db, table);
        });

        tablesWrap.appendChild(tRow);

        if (tExpanded) {
          const colsWrap = document.createElement("div");
          colsWrap.className = "tree-cols";
          colsWrap.setAttribute("role", "group");
          const cols = appState.metadata?.columns?.[key] || [];
          for (const col of cols) {
            const cKey = `col:${key}.${col.name}`;
            const cRow = document.createElement("div");
            cRow.className = "tree-col-row";
            cRow.setAttribute("role", "treeitem");
            cRow.tabIndex = 0;
            cRow.dataset.treeKey = cKey;
            cRow.dataset.parentDb = dbKey;
            cRow.innerHTML = `<span>${escapeHtml(col.name)}</span><span>${escapeHtml(col.dataType)}</span>`;
            cRow.addEventListener("keydown", (ev) => {
              if (isNativeTextOrSelectControl(ev.target)) return;
              if (ev.key === "ArrowLeft") {
                ev.preventDefault();
                focusTreeItemByKey(container, dbKey);
              } else if (ev.key === "ArrowDown") {
                ev.preventDefault();
                focusAdjacentTreeItem(container, cKey, 1);
              } else if (ev.key === "ArrowUp") {
                ev.preventDefault();
                focusAdjacentTreeItem(container, cKey, -1);
              } else if (ev.key === "Home") {
                ev.preventDefault();
                focusEdgeTreeItem(container, "first");
              } else if (ev.key === "End") {
                ev.preventDefault();
                focusEdgeTreeItem(container, "last");
              }
            });
            colsWrap.appendChild(cRow);
          }
          tablesWrap.appendChild(colsWrap);
        }
      }
      dbWrap.appendChild(tablesWrap);
    }
    container.appendChild(dbWrap);
  }

  if (focusKeyToRestore) {
    focusTreeItemByKey(container, focusKeyToRestore);
  }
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
  $("more-menu").classList.add("hidden");
  $("history-popover")?.classList.add("hidden");
  $("btn-more-menu")?.setAttribute("aria-expanded", "false");
  $("btn-history")?.setAttribute("aria-expanded", "false");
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
  $("result-filter").value = tab.filterText || "";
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

/* ==================== 结果表：排序、过滤、双击长文本、多格式复制 ==================== */
function getProcessedRows(tab) {
  const result = tab?.result;
  if (!result || result.kind !== "rows") return [];

  let rows = result.rows || [];
  const q = (tab.filterText || "").trim().toLowerCase();
  if (q) {
    rows = rows.filter((row) =>
      row.some((cell) => cell.kind !== "null" && cell.value.toLowerCase().includes(q))
    );
  }

  if (tab.sortCol >= 0 && tab.sortDir !== 0) {
    const colIdx = tab.sortCol;
    const dir = tab.sortDir;
    rows = [...rows].sort((a, b) => {
      const ca = a[colIdx];
      const cb = b[colIdx];
      if (ca?.kind === "null" && cb?.kind === "null") return 0;
      if (ca?.kind === "null") return 1;
      if (cb?.kind === "null") return -1;
      const va = ca?.value ?? "";
      const vb = cb?.value ?? "";
      const na = Number(va);
      const nb = Number(vb);
      if (va !== "" && vb !== "" && !Number.isNaN(na) && !Number.isNaN(nb)) {
        return (na - nb) * dir;
      }
      return va.localeCompare(vb, "zh-CN") * dir;
    });
  }

  return rows;
}

function renderResult(result) {
  const emptyEl = $("result-empty");
  const emptyMsgEl = $("result-empty-msg");
  const toolbarEl = $("result-toolbar");
  const wrapEl = $("result-table-wrap");
  const thead = $("result-thead");
  const tbody = $("result-tbody");
  const rowsChip = $("status-rows");
  const timeChip = $("status-time");
  const truncChip = $("status-truncated");

  if (!result) {
    toolbarEl.classList.add("hidden");
    emptyMsgEl.className = "empty-query-hint";
    if (!appState.activeConnection) {
      emptyMsgEl.innerHTML = `
        <div class="empty-hero-row">
          ${SVG_EMPTY_CAT}
          <div>尚未连接 MySQL 数据库，请先新建或选择一个连接后开始查询。</div>
        </div>
        <div class="empty-actions">
          <button id="btn-empty-connect" type="button" class="btn btn-sm btn-primary">新建 / 选择连接</button>
          <button id="btn-empty-env-check" type="button" class="btn btn-sm btn-ghost">环境与端口自检 (F5)</button>
        </div>`;
      $("btn-empty-connect")?.addEventListener("click", openConnectionsDialog);
      $("btn-empty-env-check")?.addEventListener("click", handleEnvCheck);
    } else {
      emptyMsgEl.innerHTML = '按 <kbd>Ctrl</kbd>+<kbd>Enter</kbd> 运行 SQL，输入表别名后按 <kbd>Tab</kbd> 补全字段';
    }
    emptyEl.classList.remove("hidden");
    wrapEl.classList.add("hidden");
    rowsChip.classList.add("hidden");
    timeChip.classList.add("hidden");
    truncChip.classList.add("hidden");
    return;
  }

  timeChip.textContent = `${result.elapsedMs} ms`;
  timeChip.classList.remove("hidden");

  if (result.kind === "affected") {
    toolbarEl.classList.add("hidden");
    emptyMsgEl.className = "empty-query-msg";
    emptyMsgEl.textContent = result.message || `执行成功，影响 ${result.affectedRows} 行。`;
    emptyEl.classList.remove("hidden");
    wrapEl.classList.add("hidden");
    rowsChip.textContent = `影响 ${result.affectedRows} 行`;
    rowsChip.classList.remove("hidden");
    truncChip.classList.add("hidden");
    return;
  }

  if (!result.rows || result.rows.length === 0) {
    toolbarEl.classList.add("hidden");
    emptyMsgEl.className = "empty-query-msg";
    emptyMsgEl.textContent = `查询成功，返回 0 行结果。（字段：${(result.columns || []).map((c) => c.name).join(", ") || "无"}）`;
    emptyEl.classList.remove("hidden");
    wrapEl.classList.add("hidden");
    rowsChip.textContent = "0 行";
    rowsChip.classList.remove("hidden");
    truncChip.classList.add("hidden");
    return;
  }

  const tab = getActiveTab();
  const displayRows = getProcessedRows(tab);

  toolbarEl.classList.remove("hidden");
  emptyEl.classList.add("hidden");
  wrapEl.classList.remove("hidden");
  rowsChip.textContent = `${result.rowCount} 行`;
  rowsChip.classList.remove("hidden");
  $("result-filter-count").textContent =
    displayRows.length === result.rows.length
      ? `${result.rows.length} 行`
      : `筛选 ${displayRows.length} / ${result.rows.length} 行`;

  if (result.truncated) {
    truncChip.textContent = `已硬截断至前 ${result.maxRows} 行`;
    truncChip.classList.remove("hidden");
  } else {
    truncChip.classList.add("hidden");
  }

  const trHead = document.createElement("tr");
  result.columns.forEach((col, colIdx) => {
    const th = document.createElement("th");
    const sortArrow =
      tab.sortCol === colIdx && tab.sortDir !== 0
        ? `<span class="sort-ind">${tab.sortDir === 1 ? "▲" : "▼"}</span>`
        : "";
    th.innerHTML = `${escapeHtml(col.name)}<span class="col-type">${escapeHtml(col.typeName)}</span>${sortArrow}`;
    th.title = "点击按此列升序/降序排序";
    th.addEventListener("click", () => {
      if (tab.sortCol !== colIdx) {
        tab.sortCol = colIdx;
        tab.sortDir = 1;
      } else if (tab.sortDir === 1) {
        tab.sortDir = -1;
      } else {
        tab.sortCol = -1;
        tab.sortDir = 0;
      }
      renderResult(tab.result);
    });
    trHead.appendChild(th);
  });
  thead.innerHTML = "";
  thead.appendChild(trHead);

  const frag = document.createDocumentFragment();
  for (const row of displayRows) {
    const tr = document.createElement("tr");
    row.forEach((cell, colIdx) => {
      const td = document.createElement("td");
      if (cell.kind === "null") {
        td.innerHTML = `<span class="cell-null">NULL</span>`;
      } else if (cell.kind === "blob") {
        td.innerHTML = `<span class="cell-blob">${escapeHtml(cell.value)}</span>`;
      } else if (cell.value === "") {
        td.innerHTML = `<span class="cell-empty-str">""</span>`;
        td.title = "空字符串（双击查看）";
      } else {
        td.textContent = cell.value;
        td.title = `${cell.value}\n（双击展开完整内容）`;
      }

      td.addEventListener("dblclick", () => {
        const colName = result.columns[colIdx]?.name || "单元格";
        let displayVal = cell.kind === "null" ? "NULL" : cell.value;
        if (cell.kind === "text" && (displayVal.startsWith("{") || displayVal.startsWith("["))) {
          try {
            displayVal = JSON.stringify(JSON.parse(displayVal), null, 2);
          } catch {}
        }
        $("cell-detail-title").textContent = `${colName}（双击内容详情）`;
        $("cell-detail-pre").textContent = displayVal;
        $("dlg-cell-detail").showModal();
      });

      tr.appendChild(td);
    });
    frag.appendChild(tr);
  }
  tbody.innerHTML = "";
  tbody.appendChild(frag);
}

async function copyResultAs(format) {
  const tab = getActiveTab();
  const result = tab?.result;
  if (!result || result.kind !== "rows") return;

  const cols = result.columns;
  const rows = getProcessedRows(tab);
  let output = "";

  if (format === "markdown") {
    const header = `| ${cols.map((c) => c.name).join(" | ")} |`;
    const sep = `| ${cols.map(() => "---").join(" | ")} |`;
    const body = rows.map(
      (r) =>
        `| ${r
          .map((c) => (c.kind === "null" ? "NULL" : c.value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ")))
          .join(" | ")} |`
    );
    output = [header, sep, ...body].join("\n");
  } else if (format === "insert") {
    const colNames = cols.map((c) => `\`${c.name.replace(/`/g, "``")}\``).join(", ");
    output = rows
      .map((r) => {
        const vals = r.map((c, idx) => {
          if (c.kind === "null") return "NULL";
          if (c.kind === "blob") return `'${c.value}'`;
          const t = (cols[idx]?.typeName || "").toUpperCase();
          if (/^(INT|BIGINT|SMALLINT|TINYINT|DECIMAL|FLOAT|DOUBLE)$/.test(t) && c.value !== "" && !Number.isNaN(Number(c.value))) {
            return c.value;
          }
          return `'${c.value.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
        });
        return `INSERT INTO \`table_name\` (${colNames}) VALUES (${vals.join(", ")});`;
      })
      .join("\n");
  } else if (format === "json") {
    const arr = rows.map((r) => {
      const obj = {};
      cols.forEach((c, i) => {
        const cell = r[i];
        obj[c.name] = cell?.kind === "null" ? null : cell?.value ?? "";
      });
      return obj;
    });
    output = JSON.stringify(arr, null, 2);
  } else if (format === "csv") {
    const csvEscape = (v) => {
      const s = String(v);
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const header = cols.map((c) => csvEscape(c.name)).join(",");
    const body = rows.map((r) =>
      r.map((c) => (c.kind === "null" ? "" : csvEscape(c.value))).join(",")
    );
    output = [header, ...body].join("\n");
  }

  await navigator.clipboard.writeText(output);
  setStatus(`已复制 ${rows.length} 行结果为 ${format.toUpperCase()} 格式`);
}

/* ==================== 报错医生 / SQL 格式化 / EXPLAIN / 学习总结 ==================== */
function openErrorDoctorDialog(diag, targetRange) {
  activeErrorDoctorState = {
    target: targetRange,
    fixedSql: diag.fixedSql || null,
    code: diag.code || null,
    source: diag.source || null,
    title: diag.title || "SQL 诊断",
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
  if (diag.fixedSql) fixBtn.focus();
}

async function applyFixAndRerun() {
  if (!activeErrorDoctorState?.fixedSql) return;
  const { target, fixedSql } = activeErrorDoctorState;
  $("dlg-error-doctor").close();
  const newTarget = replaceEditorRange(target.from, target.to, fixedSql);
  activeErrorDoctorState = null;
  await runOrStopSql(false, newTarget);
}

async function handleFormatSql() {
  const target = getSelectedOrCurrentSqlTarget();
  if (!target.sql) return;
  try {
    const formatted = await api.formatSql(target.sql);
    replaceEditorRange(target.from, target.to, formatted);
    setStatus("SQL 格式化完成");
  } catch (e) {
    showMessageDialog("SQL 格式化失败", String(e));
  }
}

async function handleExplainSql() {
  if (!appState.activeConnection) {
    const msg = "请先连接数据库后再执行性能体检（EXPLAIN）。";
    setStatus(msg);
    showFluentToast(msg, "warn");
    return;
  }
  const target = getSelectedOrCurrentSqlTarget();
  if (!target.sql) {
    const msg = "请先在编辑器中输入并选中一条 SQL 语句，或将光标置于查询语句内，再按 Ctrl+E 进行性能体检。";
    setStatus("未检测到有效 SQL 语句，请输入或将光标置于语句内");
    showFluentToast(msg, "info");
    focusEditor();
    return;
  }
  try {
    const report = await api.explainSql(target.sql);
    renderExplainReport($("explain-summary"), $("explain-steps"), report);
    $("dlg-explain").showModal();
  } catch (e) {
    showMessageDialog("EXPLAIN 体检失败", String(e));
  }
}

async function openLearningSummaryDialog(isExitPrompt = false) {
  try {
    const summary = await api.getLearningSummary();
    $("summary-title").textContent = isExitPrompt
      ? "本次学习总结（退出前提醒）"
      : "高频 SQL 命令学习总结 (Ctrl+L)";
    $("summary-stats-line").textContent = `本次会话共有效执行 ${summary.totalValidSql} 条 SQL，以下为 Top 5 高频命令要点：`;

    const cards = $("summary-cards");
    cards.innerHTML = "";
    if (!summary.topCommands.length) {
      cards.innerHTML = `<div class="summary-card">暂无有效 SQL 执行记录，运行几条 SQL 后再来查看吧！</div>`;
    } else {
      for (const item of summary.topCommands) {
        const div = document.createElement("div");
        div.className = "summary-card";
        div.innerHTML = `
          <div class="font-semibold text-sm">${escapeHtml(item.command)}（${item.count} 次）— ${escapeHtml(item.title)}</div>
          <div class="text-sm mt-2">${escapeHtml(item.tip)}</div>
          <div class="text-xs font-mono text-muted mt-2">示例：${escapeHtml(item.example)}</div>
        `;
        cards.appendChild(div);
      }
    }

    $("chk-summary-dont-ask").checked = false;
    $("summary-dont-ask-wrap").classList.toggle("hidden", !isExitPrompt);
    $("btn-summary-exit").classList.toggle("hidden", !isExitPrompt);
    $("dlg-learning-summary").showModal();
  } catch (e) {
    showMessageDialog("生成学习总结失败", String(e));
  }
}

/* ==================== F1 离线语法速查库 ==================== */
function highlightMatches(text, query) {
  const raw = String(text ?? "");
  const tokens = String(query || "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return escapeHtml(raw);

  const lower = raw.toLowerCase();
  const ranges = [];
  for (const tok of tokens) {
    let from = 0;
    while (from < lower.length) {
      const idx = lower.indexOf(tok, from);
      if (idx === -1) break;
      ranges.push([idx, idx + tok.length]);
      from = idx + tok.length;
    }
  }
  if (ranges.length === 0) return escapeHtml(raw);

  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged = [];
  for (const [s, e] of ranges) {
    if (merged.length === 0 || s > merged[merged.length - 1][1]) {
      merged.push([s, e]);
    } else if (e > merged[merged.length - 1][1]) {
      merged[merged.length - 1][1] = e;
    }
  }

  let html = "";
  let cursor = 0;
  for (const [s, e] of merged) {
    if (s > cursor) html += escapeHtml(raw.slice(cursor, s));
    html += `<mark class="hl">${escapeHtml(raw.slice(s, e))}</mark>`;
    cursor = e;
  }
  if (cursor < raw.length) html += escapeHtml(raw.slice(cursor));
  return html;
}

function renderHelpCategories() {
  const wrap = $("help-cats");
  if (!wrap) return;
  wrap.innerHTML = "";
  for (const cat of CHEATSHEET_CATEGORIES) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "help-cat-btn" + (cat.id === helpActiveCategory ? " active" : "");
    btn.textContent = cat.label;
    btn.addEventListener("click", () => {
      helpActiveCategory = cat.id;
      renderHelpCategories();
      renderHelpCards();
    });
    wrap.appendChild(btn);
  }
}

function renderHelpCards() {
  const input = $("help-search-input");
  const clearBtn = $("btn-help-clear");
  const countEl = $("help-count");
  const grid = $("help-cards");
  if (!input || !grid) return;

  const query = input.value || "";
  if (clearBtn) clearBtn.classList.toggle("hidden", query.trim().length === 0);

  const items = filterCheatsheet(query, helpActiveCategory);
  if (countEl) {
    countEl.textContent = query.trim() || helpActiveCategory !== "all"
      ? `匹配 ${items.length} 条`
      : `共 ${items.length} 条`;
  }

  grid.innerHTML = "";
  if (items.length === 0) {
    grid.innerHTML = `<div class="help-empty">未找到匹配的语法条目，请尝试更换中英文关键词（如 <code>join</code>、<code>窗口</code>、<code>索引</code>）或切换为「全部」分类。</div>`;
    return;
  }

  const catMap = Object.fromEntries(CHEATSHEET_CATEGORIES.map((c) => [c.id, c.label]));
  const frag = document.createDocumentFragment();

  for (const item of items) {
    const card = document.createElement("div");
    card.className = "help-card";

    const head = document.createElement("div");
    head.className = "help-card-head";
    head.innerHTML = `
      <h4>${highlightMatches(item.title, query)}</h4>
      <span class="help-card-cat">${escapeHtml(catMap[item.cat] || item.cat)}</span>
    `;

    const desc = document.createElement("p");
    desc.className = "help-card-desc";
    desc.innerHTML = highlightMatches(item.desc, query);

    card.append(head, desc);

    if (item.sql && item.sql.trim()) {
      const pre = document.createElement("pre");
      pre.innerHTML = highlightMatches(item.sql, query);

      const actions = document.createElement("div");
      actions.className = "help-card-actions";

      const btnCopy = document.createElement("button");
      btnCopy.type = "button";
      btnCopy.className = "btn btn-sm btn-ghost";
      btnCopy.textContent = "复制";
      btnCopy.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(item.sql);
          btnCopy.textContent = "已复制 ✓";
          setStatus(`已复制语法模板：${item.title}`);
          setTimeout(() => {
            btnCopy.textContent = "复制";
          }, 1200);
        } catch {
          setStatus("剪贴板写入失败，请手动选中复制");
        }
      });

      const btnInsert = document.createElement("button");
      btnInsert.type = "button";
      btnInsert.className = "btn btn-sm btn-primary";
      btnInsert.textContent = "插入编辑器";
      btnInsert.addEventListener("click", () => {
        insertTextAtCursor(`${item.sql}\n`);
        $("dlg-help").close();
        focusEditor();
        setStatus(`已插入语法模板：${item.title}`);
      });

      actions.append(btnCopy, btnInsert);
      card.append(pre, actions);
    }

    frag.appendChild(card);
  }
  grid.appendChild(frag);
}

function openHelpDialog() {
  renderHelpCategories();
  renderHelpCards();
  $("dlg-help").showModal();
  requestAnimationFrame(() => {
    const input = $("help-search-input");
    if (input) {
      input.focus();
      input.select();
    }
  });
}

/* ==================== CSV 拖拽建表与流式导入 ==================== */
async function handleDroppedFiles(paths) {
  if (!Array.isArray(paths) || paths.length === 0) return;
  const csvPath = paths.find((p) => /\.csv$/i.test(p));
  if (!csvPath) {
    setStatus("仅支持拖拽 .csv 文件进行自动建表导入");
    return;
  }
  if (!appState.activeConnection) {
    showMessageDialog("请先连接数据库", "拖拽 CSV 导入前，请先连接到 MySQL 数据库。");
    return;
  }

  try {
    setStatus("正在流式采样识别 CSV 编码与列类型...");
    const preview = await api.previewCsvImport(csvPath);
    activeCsvPreview = preview;

    $("csv-meta-info").textContent = `文件：${preview.filePath} ｜ 识别编码：${preview.encodingName} ｜ 已采样 ${preview.sampledRowCount} 行`;
    $("csv-table-name").value = preview.tableName;

    const dbSel = $("csv-target-db");
    dbSel.innerHTML = "";
    const dbs = appState.metadata?.databases || [];
    const activeDb = appState.activeConnection?.database;
    for (const db of dbs) {
      const opt = document.createElement("option");
      opt.value = db;
      opt.textContent = db;
      if (db === activeDb) opt.selected = true;
      dbSel.appendChild(opt);
    }

    const colsWrap = $("csv-cols-wrap");
    colsWrap.innerHTML = "";
    preview.columns.forEach((col, idx) => {
      const row = document.createElement("div");
      row.className = "csv-col-row";
      row.innerHTML = `
        <input type="text" data-csv-col-name="${idx}" value="${escapeHtml(col.columnName)}" />
        <select data-csv-col-type="${idx}">
          <option value="VARCHAR(255)">VARCHAR(255)</option>
          <option value="BIGINT">BIGINT</option>
          <option value="DECIMAL(18,4)">DECIMAL(18,4)</option>
          <option value="DATETIME">DATETIME</option>
          <option value="TEXT">TEXT</option>
        </select>
        <label class="setting-check text-xs"><input type="checkbox" data-csv-col-null="${idx}" ${col.nullable ? "checked" : ""}/> 允许空</label>
      `;
      row.querySelector(`[data-csv-col-type="${idx}"]`).value = col.dataType;
      colsWrap.appendChild(row);
    });

    const sampleWrap = $("csv-sample-wrap");
    let tblHtml = `<table class="result-table"><thead><tr>${preview.columns.map((c) => `<th>${escapeHtml(c.columnName)}</th>`).join("")}</tr></thead><tbody>`;
    for (const r of preview.sampleRows) {
      tblHtml += `<tr>${r.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`;
    }
    tblHtml += `</tbody></table>`;
    sampleWrap.innerHTML = tblHtml;

    $("dlg-csv-import").showModal();
    setStatus("CSV 编码与列类型预览已就绪");
  } catch (e) {
    showMessageDialog("CSV 导入预检被拦截或失败", String(e));
  }
}

/* ==================== 全局命令面板 (Ctrl+K) ==================== */
function getPaletteActions() {
  return [
    { label: "切换到：正常模式 (Normal)", hint: "autocommit=1", run: () => handleModeSwitch("Normal") },
    { label: "切换到：只读模式 (ReadOnly)", hint: "仅放行查询", run: () => handleModeSwitch("ReadOnly") },
    { label: "切换到：沙盒模式 (Sandbox)", hint: "autocommit=0 可回滚", run: () => handleModeSwitch("Sandbox") },
    { label: "打开设置中心", hint: "Ctrl+,", run: () => openSettingsDialog() },
    { label: "存储空间管理", hint: "Storage", keywords: "存储空间管理 存储 空间 清理 缓存 数据 storage space clean ccgl qlhc", run: () => openSettingsDialog("storage") },
    { label: "打开本地数据目录", hint: "Data Dir", keywords: "打开本地数据目录 数据目录 文件夹 data folder dksjml", run: () => api.openDataDir().catch((e) => showFluentToast(String(e), "warn")) },
    { label: "高频 SQL 命令学习总结", hint: "Ctrl+L", run: () => openLearningSummaryDialog(false) },
    { label: "EXPLAIN 性能体检", hint: "Ctrl+E", run: handleExplainSql },
    { label: "SQL 一键格式化", hint: "Ctrl+Shift+F", run: handleFormatSql },
    { label: "SQL 离线语法速查", hint: "F1", run: openHelpDialog },
    { label: "新手教程（5 页产品引导）", hint: "Onboarding", keywords: "新手教程 引导 入门 tutorial xsjc", run: () => openOnboardingDialog(0) },
    { label: "意见反馈（Bug / 建议 / 咨询）", hint: "Feedback", keywords: "意见反馈 反馈 bug 建议 咨询 问卷 github feedback yjfk fk", run: () => openFeedbackDialog() },
    { label: "检查软件更新", hint: "Update", keywords: "检查更新 更新 软件更新 检查版本 update jcgx gx", run: () => checkForUpdatesInteractive() },
    { label: "环境与本地 3306 端口自检", hint: "F5", run: handleEnvCheck },
    { label: "新建 SQL 标签页", hint: "Ctrl+N", run: () => addNewTab() },
    { label: "打开 SQL 执行历史", hint: "Ctrl+O", run: openHistoryDialog },
    { label: "连接管理 / 切换数据库", hint: "Connections", run: openConnectionsDialog },
    { label: "一键切换暗黑 / 当前偏好主题", hint: "Theme", run: toggleDarkPreferredTheme },
    { label: "界面放大 / 缩小 / 重置 100%", hint: "Ctrl +/-/0", run: () => adjustUiScale(0, true) },
  ];
}

function renderPaletteList(query) {
  const q = query.trim().toLowerCase();
  const actions = getPaletteActions();
  filteredPaletteActions = q
    ? actions.filter(
        (a) =>
          a.label.toLowerCase().includes(q) ||
          a.hint.toLowerCase().includes(q) ||
          (a.keywords && a.keywords.toLowerCase().includes(q))
      )
    : actions;
  paletteIndex = 0;

  const list = $("palette-list");
  list.innerHTML = "";
  filteredPaletteActions.forEach((act, idx) => {
    const li = document.createElement("li");
    if (idx === 0) li.classList.add("active");
    li.innerHTML = `<span>${escapeHtml(act.label)}</span><span class="ctx-shortcut">${escapeHtml(act.hint)}</span>`;
    li.addEventListener("click", () => {
      $("dlg-command-palette").close();
      act.run();
    });
    list.appendChild(li);
  });
}

function openCommandPalette() {
  $("palette-input").value = "";
  renderPaletteList("");
  $("dlg-command-palette").showModal();
  $("palette-input").focus();
}

function closeCommandPalette() {
  $("palette-input").value = "";
  const dlg = $("dlg-command-palette");
  if (dlg?.open) dlg.close();
}

async function toggleDarkPreferredTheme() {
  if (!appState.settings) return;
  const btn = $("btn-theme-toggle");
  if (btn) {
    btn.classList.add("is-spinning");
    setTimeout(() => btn.classList.remove("is-spinning"), 300);
  }
  const cur = appState.settings.appearance?.theme || "light";
  const prefRaw = appState.settings.appearance?.preferred_theme || "light";
  const pref = prefRaw && !resolveIsDark(prefRaw) ? prefRaw : "light";
  const next = resolveIsDark(cur) ? pref : "pure-black";

  const nextSettings = JSON.parse(JSON.stringify(appState.settings));
  nextSettings.appearance.theme = next;
  if (!resolveIsDark(cur) && resolveIsDark(next)) {
    nextSettings.appearance.preferred_theme = cur !== "system" ? cur : pref;
  }

  appState.settings = nextSettings;
  applyVisualSettings(nextSettings);
  try {
    const saved = await api.updateSettings(nextSettings);
    appState.settings = saved;
    applyVisualSettings(saved);
    setStatus(`主题已切换为：${THEME_LABELS[saved.appearance.theme] || saved.appearance.theme}`);
  } catch (e) {
    setStatus(`保存主题设置失败: ${e}`);
  }
}

async function adjustUiScale(delta, reset = false) {
  if (!appState.settings) return;
  const cur = Number(appState.settings.appearance.ui_scale || 100);
  const next = reset ? 100 : Math.min(150, Math.max(80, cur + delta));
  if (next === cur && !reset) return;
  const nextSettings = JSON.parse(JSON.stringify(appState.settings));
  nextSettings.appearance.ui_scale = next;
  applyVisualSettings(nextSettings);
  appState.settings = await api.updateSettings(nextSettings);
  setStatus(`界面缩放：${next}%`);
}

/* ==================== 核心运行、切模式、退出流转 ==================== */
function openDirtyDecisionDialog(title, message, onDecision) {
  activeDirtyCallback = onDecision;
  $("dirty-title").textContent = title || "沙盒中有未提交修改";
  $("dirty-pre").textContent = message;
  $("dlg-dirty-decision").showModal();
  requestAnimationFrame(() => {
    $("btn-dirty-cancel")?.focus();
  });
}

function getDangerConfirmVerb(sqlText) {
  const upper = String(sqlText || "").trim().toUpperCase();
  if (/^\s*DROP\b/i.test(upper)) return "确认执行 DROP 删除";
  if (/^\s*TRUNCATE\b/i.test(upper)) return "确认清空整表 (TRUNCATE)";
  if (/^\s*DELETE\b/i.test(upper)) return "确认执行 DELETE 删除";
  if (/^\s*UPDATE\b/i.test(upper)) return "确认执行批量 UPDATE";
  return "确认执行高危 SQL";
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
      const dangerConfirmBtn = $("btn-danger-confirm");
      if (dangerConfirmBtn) {
        dangerConfirmBtn.textContent = getDangerConfirmVerb(target.sql);
      }
      $("dlg-danger-confirm").showModal();
      requestAnimationFrame(() => {
        $("btn-danger-cancel")?.focus();
      });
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
      if (
        outcome.currentDatabase &&
        appState.activeConnection &&
        outcome.currentDatabase !== appState.activeConnection.database
      ) {
        appState.activeConnection.database = outcome.currentDatabase;
        expandedDbs.add(outcome.currentDatabase);
        renderDatabaseSelector();
        renderSchemaTree();
        updateEditorSchema(appState.metadata, outcome.currentDatabase);
      }
      tab.result = outcome.result;
      tab.sortCol = -1;
      tab.sortDir = 0;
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
      const redConfirmBtn = $("btn-red-confirm");
      if (redConfirmBtn) {
        redConfirmBtn.textContent =
          targetMode === "Normal"
            ? "确认解除只读模式"
            : targetMode === "Sandbox"
            ? "确认切换至沙盒模式"
            : "确认解除当前只读保护";
      }
      $("dlg-red-confirm").showModal();
      requestAnimationFrame(() => {
        $("btn-red-cancel")?.focus();
      });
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
    const out = await api.disconnectDb(dirtyAction, true);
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
    finishMetadataLoading();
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

async function handleSafeExitFlow(dirtyAction = null, skipSummaryCheck = false) {
  try {
    // 1. 若尚未处理脏沙盒，优先交由后端校验（可能需要弹窗提交/回滚）
    if (appState.safetyState?.mode === "Sandbox" && appState.safetyState?.hasUncommitted && !dirtyAction) {
      const out = await api.disconnectDb(null, false);
      if (out?.status === "needs_dirty_decision") {
        openDirtyDecisionDialog(
          "退出前请处理沙盒未提交修改",
          out.message || "沙盒模式中有尚未提交的修改，退出前请选择提交或回滚。",
          async (action) => {
            await handleSafeExitFlow(action, skipSummaryCheck);
          }
        );
        return;
      }
    }

    // 2. 若未跳过总结检查且达到阈值，弹出学习总结弹窗
    if (!skipSummaryCheck) {
      const needSummary = await api.checkExitSummaryNeeded();
      if (needSummary) {
        if (dirtyAction) {
          await api.disconnectDb(dirtyAction, false);
        }
        await openLearningSummaryDialog(true);
        return;
      }
    }

    await api.safeExit(dirtyAction);
    await api.exitApp();
  } catch (e) {
    showMessageDialog("安全退出失败", String(e));
  }
}

function openCloseActionDialog() {
  const dlg = $("close-action-dialog");
  if (!dlg || dlg.open) return;
  const minRadio = dlg.querySelector('input[name="close-action-choice"][value="minimize"]');
  if (minRadio) minRadio.checked = true;
  const rememberChk = $("chk-remember-close-action");
  if (rememberChk) rememberChk.checked = false;
  dlg.showModal();
}

async function handleWindowCloseRequest(backendAction = "ask") {
  const configured = appState.settings?.appearance?.close_action || backendAction || "ask";
  if (configured === "minimize") {
    await api.hideToTray();
  } else if (configured === "exit") {
    await handleSafeExitFlow(null, false);
  } else {
    openCloseActionDialog();
  }
}

async function switchDatabase(database, { silentOnFail = false } = {}) {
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
    if (silentOnFail) {
      setStatus(`未能自动切换到上次数据库 ${database}`);
    } else {
      showMessageDialog("切换数据库失败", String(e));
    }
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
    const selectConn = () => fillConnectionForm(c);
    li.addEventListener("click", selectConn);
    bindKeyboardActivatable(li, selectConn);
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

function extractErrMsg(err) {
  if (typeof err === "string") return err;
  if (err && typeof err.message === "string") return err.message;
  return String(err || "未知错误");
}

function summarizeReconnectReason(err) {
  const msg = extractErrMsg(err);
  if (msg.includes("拒绝连接")) return "MySQL 服务未启动或拒绝连接";
  if (msg.includes("超时")) return "连接服务器超时";
  if (msg.includes("无法解析主机地址")) return "主机地址无法解析";
  if (msg.includes("认证失败")) return "用户名或密码错误";
  if (msg.includes("不存在")) return "默认数据库不存在";
  if (msg.includes("不被允许连接")) return "当前主机无远程连接权限";
  if (msg.includes("连接数已满")) return "服务器连接数已满";
  return msg.length > 72 ? `${msg.slice(0, 72)}...` : msg;
}

function showConnFeedback(text, isError = false) {
  const el = $("cf-feedback");
  el.textContent = extractErrMsg(text);
  el.classList.remove("hidden", "error");
  if (isError) el.classList.add("error");
}

async function connectById(id, { targetDatabase = null, isAutoReconnect = false } = {}) {
  setStatus(isAutoReconnect ? "正在自动恢复上次连接..." : "正在连接 MySQL...");
  const info = await api.connectDb(id);
  if (targetDatabase && targetDatabase !== info.database) {
    try {
      await api.useDatabase(targetDatabase);
      info.database = targetDatabase;
    } catch {
      // 若上次库已被删除，保留当前连接默认库，不阻断连接恢复
    }
  }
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
    `${isAutoReconnect ? "已自动恢复连接" : "已连接到"} ${info.name}（MySQL ${info.serverVersion}，线程 ${info.connectionId}，${modeHint}）`
  );

  beginMetadataLoading();
  renderSchemaTree();

  const meta = await api.getMetadata();
  appState.metadata = meta;
  if (Array.isArray(meta?.databases) && meta.databases.length > 0) {
    finishMetadataLoading();
  }
  renderDatabaseSelector();
  renderSchemaTree();
  updateEditorSchema(meta, info.database);
}

/* ---------------- 历史文件与自检 ---------------- */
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
      const openItem = async () => {
        const content = await api.readHistoryFile(item.filename);
        addNewTab(item.filename.replace(/\.sql$/i, ""), content);
        $("dlg-history").close();
      };
      li.addEventListener("click", openItem);
      bindKeyboardActivatable(li, openItem);
      listEl.appendChild(li);
    }
  } catch (e) {
    listEl.innerHTML = `<li>加载历史记录失败：${escapeHtml(String(e))}</li>`;
  }
}

async function toggleHistoryPopover() {
  const pop = $("history-popover");
  const btn = $("btn-history");
  if (!pop || !btn) return;
  const wasHidden = pop.classList.contains("hidden");
  hideAllContextMenus();
  if (!wasHidden) return;

  const listEl = $("history-pop-list");
  listEl.innerHTML = `<li class="history-pop-empty">正在加载最近记录...</li>`;

  const anchor = btn.getBoundingClientRect();
  pop.classList.remove("hidden");
  btn.setAttribute("aria-expanded", "true");
  const popRect = pop.getBoundingClientRect();
  const popW = popRect.width || 360;
  const left = Math.max(8, Math.min(anchor.right - popW, window.innerWidth - popW - 8));
  const top = Math.min(anchor.bottom + 6, Math.max(8, window.innerHeight - 220));
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;

  try {
    const items = await api.listHistoryFiles();
    if (!items.length) {
      listEl.innerHTML = `<li class="history-pop-empty">暂无执行历史，成功运行 SQL 后会自动保存</li>`;
      return;
    }
    listEl.innerHTML = "";
    for (const item of items.slice(0, 9)) {
      const li = document.createElement("li");
      li.className = "history-pop-item";
      li.innerHTML = `
        <span class="history-pop-time">${escapeHtml(item.createdAt)}</span>
        <span class="history-pop-sql">${escapeHtml(item.preview || item.filename)}</span>
      `;
      const openPopItem = async () => {
        try {
          const content = await api.readHistoryFile(item.filename);
          addNewTab(item.filename.replace(/\.sql$/i, ""), content);
          hideAllContextMenus();
          setStatus(`已加载历史 SQL：${item.filename}`);
        } catch (e) {
          showFluentToast(`加载历史失败：${extractErrMsg(e)}`, "warn");
        }
      };
      li.addEventListener("click", openPopItem);
      bindKeyboardActivatable(li, openPopItem);
      listEl.appendChild(li);
    }
  } catch (e) {
    listEl.innerHTML = `<li class="history-pop-empty">加载历史失败：${escapeHtml(extractErrMsg(e))}</li>`;
  }
}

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

function clampWorkspaceSplitters() {
  const sidebar = $("sidebar");
  const editorPane = $("editor-pane");
  if (sidebar && !sidebar.classList.contains("hidden")) {
    const maxW = Math.max(160, Math.min(520, Math.floor(window.innerWidth * 0.42)));
    const curW = sidebar.getBoundingClientRect().width || Number.parseInt(sidebar.style.width, 10) || 260;
    const clampedW = Math.min(maxW, Math.max(160, Math.round(curW)));
    sidebar.style.width = `${clampedW}px`;
  }
  if (editorPane && editorPane.parentElement) {
    const mainRect = editorPane.parentElement.getBoundingClientRect();
    const tabH = document.querySelector(".tabbar-wrap")?.getBoundingClientRect().height || 36;
    const avail = Math.max(260, mainRect.height - tabH);
    const curRatio = Number.parseFloat(editorPane.style.height);
    if (!Number.isNaN(curRatio) && editorPane.style.height.endsWith("%")) {
      const clampedRatio = Math.min(78, Math.max(20, curRatio));
      editorPane.style.height = `${clampedRatio}%`;
    } else {
      const curH = editorPane.getBoundingClientRect().height;
      if (curH > 0) {
        const clampedH = Math.min(avail - 140, Math.max(110, Math.round(curH)));
        editorPane.style.height = `${clampedH}px`;
      }
    }
  }
}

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
      const maxW = Math.max(160, Math.min(520, Math.floor(window.innerWidth * 0.42)));
      const nextW = Math.min(maxW, Math.max(160, ev.clientX));
      sidebar.style.width = `${nextW}px`;
    } else if (draggingH) {
      const mainRect = editorPane.parentElement.getBoundingClientRect();
      const tabH = document.querySelector(".tabbar-wrap")?.getBoundingClientRect().height || 36;
      const topOffset = mainRect.top + tabH;
      const avail = mainRect.height - tabH;
      const nextH = Math.min(avail - 140, Math.max(110, ev.clientY - topOffset));
      editorPane.style.height = `${nextH}px`;
    }
  });

  window.addEventListener("mouseup", () => {
    if (draggingV || draggingH) {
      draggingV = false;
      draggingH = false;
      document.body.style.cursor = "";
      const tabH = document.querySelector(".tabbar-wrap")?.getBoundingClientRect().height || 36;
      const ratio = Math.min(
        78,
        Math.max(
          20,
          Math.round(
            (editorPane.getBoundingClientRect().height /
              Math.max(1, editorPane.parentElement.getBoundingClientRect().height - tabH)) *
              100
          )
        )
      );
      api
        .saveLayoutState({
          sidebarWidth: Math.round(sidebar.getBoundingClientRect().width),
          editorHeightRatio: ratio,
        })
        .catch(() => {});
    }
  });

  window.addEventListener("resize", clampWorkspaceSplitters);
}

/* ---------------- 入口初始化 ---------------- */
async function bootstrap() {
  ensureSandboxInnerWrapper();
  initEditor($("cm-host"), getActiveTab().sql, {
    onRun: () => runOrStopSql(false, null),
    onRunAll: () => runOrStopSql(false, getAllSqlTarget()),
    onFormat: handleFormatSql,
    onChange: (doc) => {
      getActiveTab().sql = doc;
    },
  });

  try {
    appState.settings = await api.getSettings();
    const ap = appState.settings.appearance;
    if (ap?.sidebar_width) $("sidebar").style.width = `${ap.sidebar_width}px`;
    if (ap?.editor_height_ratio) $("editor-pane").style.height = `${ap.editor_height_ratio}%`;
    clampWorkspaceSplitters();
    applyVisualSettings(appState.settings);
  } catch (e) {
    setStatus(`读取配置失败: ${e}`);
  }

  initOnboarding({ onStatus: setStatus });
  initFeedback({
    onNotify: (msg, kind = "info") => {
      setStatus(msg);
      showFluentToast(msg, kind);
    },
  });
  initUpdater({
    onStatus: setStatus,
    onToast: showFluentToast,
    onBeforeRestart: async (proceed) => {
      if (appState.safetyState?.mode === "Sandbox" && appState.safetyState?.hasUncommitted) {
        const dlgUpdate = $("dlg-update");
        if (dlgUpdate?.open) dlgUpdate.close();
        openDirtyDecisionDialog(
          "重启更新前请处理沙盒未提交修改",
          "沙盒模式中有尚未提交的数据修改！请先选择提交或回滚，再重启应用完成更新。",
          async (action) => {
            try {
              if (action === "Commit") {
                const next = await api.sandboxCommit();
                updateModeUI(next);
              } else if (action === "Rollback") {
                const next = await api.sandboxRollback();
                updateModeUI(next);
              }
              await proceed();
            } catch (e) {
              showMessageDialog("处理沙盒事务失败", String(e));
            }
          }
        );
        return;
      }
      await proceed();
    },
  });
  initSettingsCenter({
    onStatus: setStatus,
    onToast: showFluentToast,
    onOpenOnboarding: openOnboardingDialog,
    onOpenFeedback: openFeedbackDialog,
  });
  renderTabs();
  if (appState.settings?.learning?.onboarding_completed === false) {
    openOnboardingDialog(0);
  }

  await api.onMetadataReady((meta) => {
    finishMetadataLoading();
    appState.metadata = meta;
    renderDatabaseSelector();
    renderSchemaTree();
    updateEditorSchema(meta, appState.activeConnection?.database);
    setStatus(`元数据加载完成（${meta.databases.length} 个数据库，支持 Tab 字段智能补全）`);
  });

  await api.onConfirmDirtyExit(() => {
    openDirtyDecisionDialog(
      "退出前请处理沙盒未提交修改",
      "沙盒模式中有尚未提交的数据修改！直接退出可能会丢失未提交更改，请选择提交或回滚。",
      async (action) => {
        await handleSafeExitFlow(action, false);
      }
    );
  });

  await api.onConfirmSummaryExit(async () => {
    await openLearningSummaryDialog(true);
  });

  await api.onFilesDropped(handleDroppedFiles);

  await api.onCloseRequested((closeAction) => {
    handleWindowCloseRequest(closeAction);
  });

  await api.onTrayRequestExit(() => {
    handleSafeExitFlow(null, false);
  });

  $("btn-close-action-cancel")?.addEventListener("click", () => {
    $("close-action-dialog")?.close();
  });

  $("btn-close-action-ok")?.addEventListener("click", async () => {
    const dlg = $("close-action-dialog");
    const chosen =
      dlg?.querySelector('input[name="close-action-choice"]:checked')?.value === "exit"
        ? "exit"
        : "minimize";
    const remember = Boolean($("chk-remember-close-action")?.checked);
    if (dlg?.open) dlg.close();

    if (remember) {
      try {
        const next = appState.settings
          ? JSON.parse(JSON.stringify(appState.settings))
          : await api.getSettings();
        next.appearance = next.appearance || {};
        next.appearance.close_action = chosen;
        const saved = await api.updateSettings(next);
        appState.settings = saved;
        if ($("set-close-action")) {
          $("set-close-action").value = saved.appearance?.close_action || chosen;
        }
      } catch {
        // 忽略保存异常，继续执行当前关闭选项
      }
    }

    if (chosen === "minimize") {
      await api.hideToTray();
    } else {
      await handleSafeExitFlow(null, false);
    }
  });

  $("btn-run-stop").addEventListener("click", () => runOrStopSql(false, null));
  $("btn-conn-manager").addEventListener("click", openConnectionsDialog);
  $("btn-history").addEventListener("click", (ev) => {
    ev.stopPropagation();
    toggleHistoryPopover();
  });
  $("btn-history-open-full")?.addEventListener("click", async () => {
    hideAllContextMenus();
    await openHistoryDialog();
  });
  $("fluent-toast")?.addEventListener("click", () => {
    $("fluent-toast").classList.add("hidden");
  });
  $("btn-palette-close")?.addEventListener("click", closeCommandPalette);
  $("dlg-command-palette")?.addEventListener("cancel", (ev) => {
    ev.preventDefault();
    closeCommandPalette();
  });
  $("btn-cmd-palette").addEventListener("click", openCommandPalette);
  $("btn-help-handbook")?.addEventListener("click", openHelpDialog);
  $("btn-theme-toggle")?.addEventListener("click", toggleDarkPreferredTheme);
  $("btn-new-tab").addEventListener("click", () => addNewTab());

  // 异步非阻塞恢复上次连接（不弹窗阻塞界面）
  const connMem = appState.settings?.connection;
  if (connMem?.auto_reconnect_last && connMem?.was_connected && connMem?.last_connection_id) {
    (async () => {
      try {
        await connectById(connMem.last_connection_id, {
          targetDatabase: connMem.last_database || null,
          isAutoReconnect: true,
        });
      } catch (err) {
        setStatus(`上次连接不可用：${summarizeReconnectReason(err)}`);
      }
    })();
  }

  // F1 离线语法速查：实时检索 + 清空
  $("help-search-input")?.addEventListener("input", () => renderHelpCards());
  $("btn-help-clear")?.addEventListener("click", () => {
    const input = $("help-search-input");
    if (input) {
      input.value = "";
      input.focus();
    }
    renderHelpCards();
  });

  // 浮层菜单按 Esc 关闭并归还触发钮焦点；其余全局空间 ↑ ↓ ← → 导航交由 spatial-nav.js 统一接管
  $("more-menu")?.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      hideAllContextMenus();
      $("btn-more-menu")?.focus();
    }
  });
  $("history-popover")?.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      hideAllContextMenus();
      $("btn-history")?.focus();
    }
  });

  // 更多下拉菜单
  $("btn-more-menu").addEventListener("click", (ev) => {
    ev.stopPropagation();
    const menu = $("more-menu");
    const wasHidden = menu.classList.contains("hidden");
    hideAllContextMenus();
    if (wasHidden) {
      menu.classList.remove("hidden");
      $("btn-more-menu").setAttribute("aria-expanded", "true");
      if (ev.detail === 0) {
        menu.querySelector("button.ctx-item:not(:disabled)")?.focus();
      }
    }
  });
  $("btn-more-menu").addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      const menu = $("more-menu");
      hideAllContextMenus();
      menu.classList.remove("hidden");
      $("btn-more-menu").setAttribute("aria-expanded", "true");
      menu.querySelector("button.ctx-item:not(:disabled)")?.focus();
    }
  });
  $("more-menu").addEventListener("click", async (ev) => {
    const btn = ev.target.closest("button[data-more]");
    if (!btn) return;
    hideAllContextMenus();
    const act = btn.dataset.more;
    if (act === "settings") await openSettingsDialog();
    else if (act === "cmd-palette") openCommandPalette();
    else if (act === "explain") await handleExplainSql();
    else if (act === "format") await handleFormatSql();
    else if (act === "summary") await openLearningSummaryDialog(false);
    else if (act === "help") openHelpDialog();
    else if (act === "env-check") await handleEnvCheck();
    else if (act === "check-update") await checkForUpdatesInteractive();
    else if (act === "feedback") await openFeedbackDialog();
    else if (act === "toggle-sidebar") {
      $("sidebar").classList.toggle("hidden");
      $("resizer-v").classList.toggle("hidden");
    }
  });

  // 结果表实时过滤 & 多格式复制
  $("result-filter").addEventListener("input", (ev) => {
    const tab = getActiveTab();
    tab.filterText = ev.target.value;
    renderResult(tab.result);
  });
  document.querySelectorAll("[data-copy-fmt]").forEach((btn) => {
    btn.addEventListener("click", () => copyResultAs(btn.dataset.copyFmt));
  });
  $("btn-msg-copy")?.addEventListener("click", async () => {
    const btn = $("btn-msg-copy");
    const text = $("msg-pre")?.textContent || "";
    try {
      await navigator.clipboard.writeText(text);
      if (btn) {
        btn.textContent = "已复制 ✓";
        setTimeout(() => {
          btn.textContent = "复制内容";
        }, 1200);
      }
      setStatus("已复制弹窗内容到剪贴板");
    } catch {
      setStatus("剪贴板写入失败，请手动选中复制");
    }
  });

  $("btn-cell-copy").addEventListener("click", async () => {
    await navigator.clipboard.writeText($("cell-detail-pre").textContent);
    setStatus("已复制单元格完整内容");
  });

  // 学习总结导出与退出
  $("btn-summary-export").addEventListener("click", async () => {
    try {
      const savedPath = await api.exportLearningMarkdown();
      if (savedPath) setStatus(`学习总结已导出至 ${savedPath}`);
    } catch (e) {
      showMessageDialog("导出 Markdown 失败", String(e));
    }
  });
  $("btn-summary-exit").addEventListener("click", async () => {
    if ($("chk-summary-dont-ask").checked) {
      const updated = await api.setShowSummaryOnExit(false);
      appState.settings = updated;
    }
    $("dlg-learning-summary").close();
    await api.safeExit(null);
  });

  // CSV 确认建表与流式导入
  $("btn-csv-start").addEventListener("click", async () => {
    if (!activeCsvPreview) return;
    const columns = activeCsvPreview.columns.map((orig, idx) => ({
      originalName: orig.originalName,
      columnName: document.querySelector(`[data-csv-col-name="${idx}"]`).value.trim() || orig.columnName,
      dataType: document.querySelector(`[data-csv-col-type="${idx}"]`).value,
      nullable: document.querySelector(`[data-csv-col-null="${idx}"]`).checked,
    }));
    const payload = {
      filePath: activeCsvPreview.filePath,
      database: $("csv-target-db").value || null,
      tableName: $("csv-table-name").value.trim() || activeCsvPreview.tableName,
      columns,
      encodingName: activeCsvPreview.encodingName,
    };

    $("btn-csv-start").disabled = true;
    setStatus("正在自动建表并流式批量导入 CSV...");
    try {
      const res = await api.executeCsvImport(payload);
      $("dlg-csv-import").close();
      activeCsvPreview = null;
      setStatus(`CSV 导入完成：${res.database}.${res.tableName}（共 ${res.importedRows} 行，耗时 ${res.elapsedMs} ms）`);
      const meta = await api.getMetadata();
      appState.metadata = meta;
      renderSchemaTree();
      updateEditorSchema(meta, appState.activeConnection?.database);
    } catch (e) {
      showMessageDialog("CSV 导入失败", String(e));
    } finally {
      $("btn-csv-start").disabled = false;
    }
  });

  // 命令面板交互
  $("palette-input").addEventListener("input", (ev) => renderPaletteList(ev.target.value));
  $("palette-input").addEventListener("keydown", (ev) => {
    const items = $("palette-list").querySelectorAll("li");
    if (!items.length) return;
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      items[paletteIndex]?.classList.remove("active");
      paletteIndex = (paletteIndex + 1) % items.length;
      items[paletteIndex]?.classList.add("active");
      items[paletteIndex]?.scrollIntoView({ block: "nearest" });
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      items[paletteIndex]?.classList.remove("active");
      paletteIndex = (paletteIndex - 1 + items.length) % items.length;
      items[paletteIndex]?.classList.add("active");
      items[paletteIndex]?.scrollIntoView({ block: "nearest" });
    } else if (ev.key === "Enter") {
      ev.preventDefault();
      const act = filteredPaletteActions[paletteIndex];
      if (act) {
        $("dlg-command-palette").close();
        act.run();
      }
    }
  });

  $("db-select").addEventListener("change", (ev) => {
    if (ev.target.value) switchDatabase(ev.target.value);
  });

  $("btn-disconnect").addEventListener("click", () => handleDisconnectFlow(null));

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

  $("btn-ed-fix-rerun").addEventListener("click", applyFixAndRerun);
  $("btn-ed-feedback")?.addEventListener("click", () => {
    const st = activeErrorDoctorState;
    $("dlg-error-doctor").close();
    const hasCode = Boolean(st?.code);
    const title = hasCode
      ? `MySQL 错误 ${st.code} 诊断反馈`
      : `${st?.title || "SQL 诊断问题反馈"}`;
    const errLabel = hasCode ? `MySQL ${st.code}` : st?.source || null;
    openFeedbackDialog({
      type: "bug",
      title,
      errorCode: errLabel,
    });
  });
  $("dlg-error-doctor").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && activeErrorDoctorState?.fixedSql) {
      ev.preventDefault();
      applyFixAndRerun();
    }
  });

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

  $("btn-refresh-meta").addEventListener("click", refreshSchemaMetadata);

  document.addEventListener("mousedown", (ev) => {
    if (
      !ev.target.closest("#tree-context-menu") &&
      !ev.target.closest("#editor-context-menu") &&
      !ev.target.closest("#more-menu") &&
      !ev.target.closest("#btn-more-menu") &&
      !ev.target.closest("#history-popover") &&
      !ev.target.closest("#btn-history")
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
    } else if (action === "format-sql") {
      await handleFormatSql();
    } else if (action === "explain-sql") {
      await handleExplainSql();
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

  // 编辑器辅助弹窗关闭后自动将焦点归还编辑器（仅当无其他模态弹窗打开时）
  ["dlg-command-palette", "dlg-help", "dlg-explain", "dlg-error-doctor", "dlg-history"].forEach(
    (dlgId) => {
      $(dlgId)?.addEventListener("close", () => {
        requestAnimationFrame(() => {
          if (!document.querySelector("dialog[open]")) {
            focusEditor();
          }
        });
      });
    }
  );

  $("btn-conn-new").addEventListener("click", resetConnectionForm);
  $("btn-conn-test").addEventListener("click", async () => {
    const btn = $("btn-conn-test");
    btn.disabled = true;
    showConnFeedback("正在测试连接...");
    try {
      const msg = await api.testConnection(readConnectionFormInput());
      showConnFeedback(msg, false);
    } catch (e) {
      showConnFeedback(e, true);
    } finally {
      btn.disabled = false;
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
      showConnFeedback(e, true);
    }
  });

  $("btn-conn-save-connect").addEventListener("click", async () => {
    const btn = $("btn-conn-save-connect");
    btn.disabled = true;
    showConnFeedback("正在保存并连接 MySQL...");
    try {
      const saved = await api.saveConnection(readConnectionFormInput());
      await refreshConnectionList();
      await connectById(saved.id);
      $("dlg-connections").close();
    } catch (e) {
      setStatus("连接数据库失败");
      showConnFeedback(e, true);
    } finally {
      btn.disabled = false;
    }
  });

  // 全局快捷键（存在打开的模态框时拦截弹窗类快捷键，防止多层叠窗）
  window.addEventListener("keydown", async (ev) => {
    if (ev.key === "Escape") {
      hideAllContextMenus();
      return;
    }
    if (document.querySelector("dialog[open]")) {
      return;
    }
    if (ev.key === "F1") {
      ev.preventDefault();
      openHelpDialog();
    } else if (ev.key === "F5") {
      ev.preventDefault();
      await handleEnvCheck();
    } else if (ev.ctrlKey && ev.key === ",") {
      ev.preventDefault();
      await openSettingsDialog();
    } else if (ev.ctrlKey && !ev.shiftKey && ev.key.toLowerCase() === "k") {
      ev.preventDefault();
      openCommandPalette();
    } else if (ev.ctrlKey && !ev.shiftKey && ev.key.toLowerCase() === "l") {
      ev.preventDefault();
      await openLearningSummaryDialog(false);
    } else if (ev.ctrlKey && !ev.shiftKey && ev.key.toLowerCase() === "e") {
      ev.preventDefault();
      await handleExplainSql();
    } else if (ev.ctrlKey && ev.shiftKey && ev.key.toLowerCase() === "f") {
      ev.preventDefault();
      await handleFormatSql();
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
      if (appState.activeConnection) await handleDisconnectFlow(null);
    } else if (ev.ctrlKey && !ev.shiftKey && ev.key.toLowerCase() === "q") {
      ev.preventDefault();
      await handleSafeExitFlow(null, false);
    } else if (ev.ctrlKey && (ev.key === "=" || ev.key === "+")) {
      ev.preventDefault();
      await adjustUiScale(5, false);
    } else if (ev.ctrlKey && ev.key === "-") {
      ev.preventDefault();
      await adjustUiScale(-5, false);
    } else if (ev.ctrlKey && ev.key === "0") {
      ev.preventDefault();
      await adjustUiScale(0, true);
    }
  });

  initSplitResizers();
  initSpatialNavigation();
  updateConnectionUI();
  scheduleStartupUpdateCheck();
}

bootstrap();
