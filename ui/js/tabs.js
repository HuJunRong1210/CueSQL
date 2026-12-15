import { api } from "./api.js";
import { appState, createTab, getActiveTab, getNextAutoQueryTitle, renumberAutoQueryTabs } from "./state.js";
import {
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
  requestEditorMeasure,
  updateCompletionHabits,
} from "./editor.js";
import {
  openSettingsDialog,
  applyVisualSettings,
  resolveIsDark,
  THEME_LABELS,
  APPEARANCE_RECIPES,
  applyAppearanceRecipe,
} from "./settings.js";
import { renderExplainReport } from "./explain.js";
import { checkForUpdatesInteractive } from "./updater.js";
import { sharedContextMenu } from "./context-menu.js";
import {
  getMotionPreset,
  shouldSkipMotion,
  cancelMotion,
  cancelMotionsByPrefix,
  runMotion,
  runViewTransition,
  animateModalHeight,
  cancelModalMotion,
  createRafThrottled,
  interruptAndReplay,
  captureInterruptedState,
  hasActiveMotion,
  bumpChannelToken,
  preemptChannelClones,
  trackChannelClone,
  stripCloneGlass,
  EASE_STRUCTURAL,
} from "./motion.js";
import {
  resolvePopoverMountTarget,
  clampPopoverToViewport,
  computeAnchoredPopoverLayout,
  positionAndAnimateAnchoredPopover,
  pushOverlay,
  closeOverlay,
  hasOpenOverlay,
} from "./overlay-manager.js";
import { triggerDockAction } from "./dock.js";
import { syncCustomSelect } from "./custom-select.js";
import { openCellPeekPopover, closeCellPeekPopover, isCellPeekOpen } from "./cell-peek.js";
import { TableDataView } from "./table-data-view.js";
import { TableDesignView } from "./table-design-view.js";
import { ErDiagramView } from "./er-diagram-view.js";
import { SqlCmdView, cleanupSqlCmdTab, createSqlCmdTabRecord } from "./sqlcmd-view.js";
import { formatRowsAs, escapeMysqlIdent } from "./export-utils.js";
import { openSqlImportDialog, openMockDataDialog, openExportDataDialog } from "./modals-v3.js";

const $ = (id) => document.getElementById(id);

export function createTabsModule(ctx) {
  function openTabContextMenu(x, y, tabId) {
    ctx.hideAllContextMenus();
    const menuEl = $("dynamic-context-menu");
    if (!menuEl) return;
    const idx = appState.tabs.findIndex((t) => t.id === tabId);
    if (idx < 0) return;
    const hasRight = idx < appState.tabs.length - 1;
    const hasOthers = appState.tabs.length > 1;
    const tab = appState.tabs[idx];

    sharedContextMenu.mount(menuEl, {
      x,
      y,
      items: [
        { label: "重命名标签", action: "rename" },
        { type: "divider" },
        {
          label: "关闭当前标签",
          action: "close-current",
          disabled: appState.tabs.length === 1 && tab.kind === "sql",
        },
        { label: "关闭其他标签", action: "close-others", disabled: !hasOthers },
        { label: "关闭右侧标签", action: "close-right", disabled: !hasRight },
        { type: "divider" },
        { label: "关闭全部标签", action: "close-all" },
      ],
      onSelect: (item) => {
        if (item.action === "rename") {
          startTabRename(tabId);
        } else if (item.action === "close-current") {
          closeTab(tabId);
        } else if (item.action === "close-others") {
          for (const t of appState.tabs) {
            if (t.id !== tab.id) cleanupSqlCmdTab(t);
          }
          appState.tabs = [tab];
          switchTab(tab.id);
        } else if (item.action === "close-right") {
          for (const t of appState.tabs.slice(idx + 1)) {
            cleanupSqlCmdTab(t);
          }
          appState.tabs = appState.tabs.slice(0, idx + 1);
          if (!appState.tabs.some((t) => t.id === appState.activeTabId)) {
            switchTab(tab.id);
          } else {
            renderTabs();
          }
        } else if (item.action === "close-all") {
          for (const t of appState.tabs) {
            cleanupSqlCmdTab(t);
          }
          const blank = createTab("查询 1", "");
          appState.tabs = [blank];
          switchTab(blank.id);
        }
      },
    });
  }


  function getTabIconSvg(kind) {
    if (kind === "table-data") {
      return `<svg class="tab-type-svg icon-stroke" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="1.5" stroke="currentColor"/><path d="M2 6H14M6 6V13.5" stroke="currentColor"/></svg>`;
    }
    if (kind === "table-design") {
      return `<svg class="tab-type-svg icon-stroke" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M9.5 3.5L12.5 6.5L5.5 13.5H2.5V10.5L9.5 3.5Z" stroke="currentColor"/></svg>`;
    }
    if (kind === "er-diagram") {
      return `<svg class="tab-type-svg icon-stroke" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="1.8" y="2.5" width="4.5" height="4" rx="1" stroke="currentColor"/><rect x="9.7" y="9.5" width="4.5" height="4" rx="1" stroke="currentColor"/><path d="M6.3 4.5H8V11.5H9.7" stroke="currentColor"/></svg>`;
    }
    if (kind === "sqlcmd") {
      return `<svg class="tab-type-svg icon-stroke" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4.5 5L7 8L4.5 11M8.5 11H11.5" stroke="currentColor"/><rect x="2" y="2.5" width="12" height="11" rx="2" stroke="currentColor"/></svg>`;
    }
    return `<svg class="tab-type-svg icon-stroke" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 2.5H9.5L12.5 5.5V13.5H4V2.5Z" stroke="currentColor"/><path d="M9.2 2.5V5.8H12.5" stroke="currentColor"/></svg>`;
  }

  function startTabRename(tabId) {
    const target = appState.tabs.find((t) => t.id === tabId);
    if (!target) return;
    ctx.editingTabId = tabId;
    renderTabs();
  }

  let pendingNewTabId = null;
  let tabMotionSeq = 0;

  function triggerTabEnterMotion(targets, { isNewTab = false } = {}) {
    const els = (targets || []).filter(Boolean);
    if (shouldSkipMotion() || !els.length) return;
    const seq = ++tabMotionSeq;
    bumpChannelToken("tabSwitch");
    const fromOp = isNewTab ? 0.4 : 0.35;
    els.forEach((el, idx) => {
      const key = `tab:enter:${idx}`;
      interruptAndReplay(
        key,
        el,
        [
          { opacity: fromOp, transform: "translate3d(0, 6px, 0)" },
          { opacity: 1, transform: "translate3d(0, 0, 0)" },
        ],
        {
          duration: 160,
          easing: EASE_STRUCTURAL,
          fill: "none",
          channel: "tabSwitch",
          onFinish: (aborted) => {
            if (aborted || seq !== tabMotionSeq) return;
            el.style.removeProperty("opacity");
            el.style.removeProperty("transform");
          },
        }
      );
    });
  }

  function renderTabs() {
    const bar = $("tabbar");
    if (!bar) return;
    const prevRects = new Map();
    if (!ctx.editingTabId) {
      bar.querySelectorAll(".tab-item[data-tab-id]").forEach((node) => {
        prevRects.set(node.dataset.tabId, node.getBoundingClientRect());
      });
    }
    bar.innerHTML = "";
    let activeEl = null;
    let pendingRenameInput = null;

    for (const tab of appState.tabs) {
      const item = document.createElement("div");
      item.className = "tab-item" + (tab.id === appState.activeTabId ? " active" : "");
      item.dataset.tabId = tab.id;
      if (tab.id === appState.activeTabId) activeEl = item;

      const iconWrap = document.createElement("span");
      iconWrap.className = "icon-inline";
      iconWrap.innerHTML = getTabIconSvg(tab.kind || "sql");
      item.appendChild(iconWrap);

      if (ctx.editingTabId === tab.id) {
        const input = document.createElement("input");
        input.type = "text";
        input.className = "tab-rename-input";
        input.value = tab.title;
        input.maxLength = 64;
        input.setAttribute("aria-label", "重命名标签页");

        let settled = false;
        const commit = () => {
          if (settled) return;
          settled = true;
          const nextTitle = input.value.trim();
          ctx.editingTabId = null;
          if (!nextTitle) {
            tab.isCustomTitle = false;
            renumberAutoQueryTabs(appState.tabs);
            renderTabs();
            return;
          }
          tab.title = nextTitle;
          tab.isCustomTitle = true;
          renderTabs();
        };
        const cancel = () => {
          if (settled) return;
          settled = true;
          ctx.editingTabId = null;
          renderTabs();
        };

        input.addEventListener("click", (ev) => ev.stopPropagation());
        input.addEventListener("dblclick", (ev) => ev.stopPropagation());
        input.addEventListener("mousedown", (ev) => ev.stopPropagation());
        input.addEventListener("keydown", (ev) => {
          if (
            ev.key === "ArrowLeft" ||
            ev.key === "ArrowRight" ||
            ev.key === "ArrowUp" ||
            ev.key === "ArrowDown" ||
            ev.key === "Home" ||
            ev.key === "End" ||
            ev.key === "Backspace" ||
            ev.key === "Delete" ||
            ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "a")
          ) {
            ev.stopPropagation();
          }
          if (ev.key === "Enter") {
            ev.preventDefault();
            ev.stopPropagation();
            commit();
          } else if (ev.key === "Escape") {
            ev.preventDefault();
            ev.stopPropagation();
            cancel();
          }
        });
        input.addEventListener("blur", () => commit());
        item.appendChild(input);
        pendingRenameInput = input;
      } else {
        const title = document.createElement("span");
        title.className = "tab-title";
        title.textContent = tab.title;
        title.title = `${tab.title}（双击可重命名）`;
        title.addEventListener("dblclick", (ev) => {
          ev.stopPropagation();
          startTabRename(tab.id);
        });
        item.appendChild(title);
      }

      if (appState.tabs.length > 1 || tab.kind !== "sql") {
        const closeBtn = document.createElement("button");
        closeBtn.type = "button";
        closeBtn.className = "tab-close";
        closeBtn.textContent = "×";
        closeBtn.title = "关闭标签页 (中键)";
        closeBtn.setAttribute("aria-label", `关闭 ${tab.title}`);
        closeBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          closeTab(tab.id);
        });
        item.appendChild(closeBtn);
      }

      item.addEventListener("mousedown", (ev) => {
        if (ev.button === 1) {
          ev.preventDefault();
          closeTab(tab.id);
        }
      });
      item.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        openTabContextMenu(ev.clientX, ev.clientY, tab.id);
      });
      item.addEventListener("click", () => {
        if (ctx.editingTabId !== tab.id) switchTab(tab.id);
      });
      bar.appendChild(item);
    }

    // 紧跟最后一个标签后的浏览器风格「+」新建查询按钮（随标签横向滚动）
    const newBtn = document.createElement("button");
    newBtn.id = "btn-tab-new-inline";
    newBtn.type = "button";
    newBtn.className = "tab-new-inline-btn";
    newBtn.textContent = "+";
    newBtn.title = "新建 SQL 查询标签页 (Ctrl+N)";
    newBtn.setAttribute("aria-label", "新建 SQL 查询标签页");
    newBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      addNewTab();
      requestAnimationFrame(() => focusEditor());
    });
    bar.appendChild(newBtn);

    if (pendingRenameInput) {
      pendingRenameInput.focus();
      pendingRenameInput.select();
    } else if (activeEl && ctx.editingTabId !== appState.activeTabId) {
      requestAnimationFrame(() => {
        activeEl.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      });
    }

    const enterTabId = pendingNewTabId;
    pendingNewTabId = null;
    if (prevRects.size > 0 && !shouldSkipMotion()) {
      bar.querySelectorAll(".tab-item[data-tab-id]").forEach((node) => {
        const tabId = node.dataset.tabId;
        const before = prevRects.get(tabId);
        if (!before) {
          if (tabId === enterTabId) {
            interruptAndReplay(
              `tab:new:${tabId}`,
              node,
              [
                { opacity: 0, transform: "translate3d(-6px, 0, 0) scale(0.985)" },
                { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
              ],
              {
                duration: 260,
                easing: EASE_STRUCTURAL,
                fill: "none",
                channel: "tabSwitch",
                onFinish: () => {
                  node.style.removeProperty("opacity");
                  node.style.removeProperty("transform");
                },
              }
            );
          }
          return;
        }
        const after = node.getBoundingClientRect();
        const dx = before.left - after.left;
        if (Math.abs(dx) >= 1) {
          const dampedDx = Math.max(-14, Math.min(14, dx * 0.55));
          runMotion(
            `tab:flip:${tabId}`,
            node,
            [
              { transform: `translate3d(${dampedDx.toFixed(1)}px, 0, 0)` },
              { transform: "translate3d(0, 0, 0)" },
            ],
            { duration: 280, easing: EASE_STRUCTURAL, willChange: "transform" }
          );
        }
      });
    }
  }

  function switchTab(tabId) {
    const prevTab = getActiveTab();
    const nextTab = appState.tabs.find((t) => t.id === tabId);
    const alreadyRendered =
      appState.activeTabId === tabId &&
      nextTab &&
      ((nextTab.kind === "sql" && !$("editor-pane")?.classList.contains("hidden")) ||
        (nextTab.kind !== "sql" && ctx.activeWorkbenchView && !$("workbench-view-host")?.classList.contains("hidden")));
    if (alreadyRendered) {
      return;
    }

    if (prevTab && prevTab.kind === "sql") {
      prevTab.viewState = prevTab.viewState || {};
      const cmScroller = document.querySelector("#editor-pane .cm-scroller");
      const resWrap = $("result-table-wrap");
      if (cmScroller) prevTab.viewState.editorScrollTop = cmScroller.scrollTop;
      if (resWrap) prevTab.viewState.resultScrollTop = resWrap.scrollTop;
    }

    if (ctx.editingTabId && ctx.editingTabId !== tabId) {
      ctx.editingTabId = null;
    }

    if (ctx.activeWorkbenchView) {
      ctx.activeWorkbenchView.unmount();
      ctx.activeWorkbenchView = null;
    }

    appState.activeTabId = tabId;
    const tab = getActiveTab();
    const host = $("workbench-view-host");
    const edCard = $("editor-card");
    const edPane = $("editor-pane");
    const resizerH = $("resizer-h");
    const resPane = $("result-pane");

    if (!tab || tab.kind === "sql") {
      edCard?.classList.remove("is-view-active");
      host?.classList.add("hidden");
      edPane?.classList.remove("hidden");
      resizerH?.classList.remove("hidden");
      resPane?.classList.remove("hidden");
      if (tab) {
        setEditorContent(tab.sql);
        $("result-filter").value = tab.filterText || "";
        ctx.renderResult(tab.result);
        const savedEdScroll = Number(tab.viewState?.editorScrollTop || 0);
        const savedResScroll = Number(tab.viewState?.resultScrollTop || 0);
        requestAnimationFrame(() => {
          const cmScroller = document.querySelector("#editor-pane .cm-scroller");
          if (cmScroller) cmScroller.scrollTop = savedEdScroll;
          const resWrap = $("result-table-wrap");
          if (resWrap) resWrap.scrollTop = savedResScroll;
        });
      }
      triggerTabEnterMotion([edPane, resPane], { isNewTab: Boolean(pendingNewTabId && tab?.id === pendingNewTabId) });
    } else {
      edCard?.classList.add("is-view-active");
      edPane?.classList.add("hidden");
      resizerH?.classList.add("hidden");
      resPane?.classList.add("hidden");
      host?.classList.remove("hidden");

      const hooks = ctx.getTreeHooks();
      if (tab.kind === "table-data") {
        ctx.activeWorkbenchView = new TableDataView();
      } else if (tab.kind === "table-design") {
        ctx.activeWorkbenchView = new TableDesignView();
      } else if (tab.kind === "er-diagram") {
        ctx.activeWorkbenchView = new ErDiagramView();
      } else if (tab.kind === "sqlcmd") {
        ctx.activeWorkbenchView = new SqlCmdView();
      }
      ctx.activeWorkbenchView?.mount(host, { tab, hooks });
      triggerTabEnterMotion([host]);
    }
    renderTabs();
    ctx.syncDockActiveIndicators();
  }

  function addNewTab(title = null, sql = "") {
    const isAuto = !title;
    const resolvedTitle = isAuto ? getNextAutoQueryTitle(appState.tabs) : title;
    const tab = createTab(resolvedTitle, sql, null, {
      kind: "sql",
      isCustomTitle: !isAuto && !/^查询 \d+$/.test(resolvedTitle),
    });
    pendingNewTabId = tab.id;
    appState.tabs.push(tab);
    switchTab(tab.id);
  }

  function openSqlCmdTab(database = null) {
    if (!appState.activeConnection) {
      ctx.showFluentToast?.("请先连接 MySQL 数据库后再打开 SQL CMD", "warn");
      return null;
    }
    const tab = createSqlCmdTabRecord(database);
    pendingNewTabId = tab.id;
    appState.tabs.push(tab);
    switchTab(tab.id);
    return tab;
  }

  function closeTab(tabId) {
    const idx = appState.tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) return;
    const closing = appState.tabs[idx];
    if (closing) {
      closing.result = null;
      cleanupSqlCmdTab(closing);
      if (typeof closing.destroy === "function") {
        try { closing.destroy(); } catch {}
      }
    }
    if (appState.tabs.length <= 1) {
      if (appState.tabs[0].kind === "sql") return;
      const blank = createTab("查询 1", "", null, { kind: "sql", isCustomTitle: false });
      appState.tabs = [blank];
      switchTab(blank.id);
      return;
    }
    appState.tabs.splice(idx, 1);
    renumberAutoQueryTabs(appState.tabs);
    if (appState.activeTabId === tabId) {
      const fallback = appState.tabs[Math.max(0, idx - 1)];
      switchTab(fallback.id);
    } else {
      renderTabs();
    }
  }


  return {
    openTabContextMenu,
    getTabIconSvg,
    startTabRename,
    triggerTabEnterMotion,
    renderTabs,
    switchTab,
    addNewTab,
    openSqlCmdTab,
    closeTab,
  };
}
