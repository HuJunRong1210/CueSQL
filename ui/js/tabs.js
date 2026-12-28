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
  dismissCompletion,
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
import { DbOverviewView } from "./db-overview-view.js";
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
    if (kind === "db-overview") {
      return `<svg class="tab-type-svg icon-stroke" viewBox="0 0 16 16" fill="none" aria-hidden="true"><ellipse cx="8" cy="4" rx="5" ry="2" stroke="currentColor"/><path d="M3 4V12C3 13.1 5.24 14 8 14C10.76 14 13 13.1 13 12V4" stroke="currentColor"/></svg>`;
    }
    return `<svg class="tab-type-svg icon-stroke" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 2.5H9.5L12.5 5.5V13.5H4V2.5Z" stroke="currentColor"/><path d="M9.2 2.5V5.8H12.5" stroke="currentColor"/></svg>`;
  }

  function startTabRename(tabId) {
    cancelTabDrag();
    const target = appState.tabs.find((t) => t.id === tabId);
    if (!target) return;
    ctx.editingTabId = tabId;
    renderTabs();
  }

  let pendingNewTabId = null;
  let tabMotionSeq = 0;
  let tabDrag = null;
  let dropIndicatorEl = null;
  let suppressNextTabClick = false;
  let skipNextTabFlip = false;
  const TAB_DRAG_THRESHOLD_PX = 5;
  const TAB_GAP_PX = 4;

  function removeDropIndicator() {
    if (dropIndicatorEl) {
      dropIndicatorEl.remove();
      dropIndicatorEl = null;
    }
  }

  function ensureDropIndicator() {
    if (!dropIndicatorEl) {
      dropIndicatorEl = document.createElement("div");
      dropIndicatorEl.className = "tab-drop-indicator";
      dropIndicatorEl.style.opacity = "0";
      document.body.appendChild(dropIndicatorEl);
    }
    return dropIndicatorEl;
  }

  function cancelTabDrag(suppressClick = false) {
    const drag = tabDrag;
    if (!drag) {
      removeDropIndicator();
      return;
    }
    tabDrag = null;
    if (suppressClick && drag.activated) {
      suppressNextTabClick = true;
      setTimeout(() => {
        suppressNextTabClick = false;
      }, 0);
    }
    window.removeEventListener("pointermove", onTabPointerMove);
    window.removeEventListener("pointerup", onTabPointerUp);
    window.removeEventListener("pointercancel", onTabPointerCancel);
    window.removeEventListener("blur", onTabDragWindowBlur);
    if (drag.barEl) {
      drag.barEl.classList.remove("is-tab-dragging");
      drag.barEl.querySelectorAll(".tab-item[data-tab-id]").forEach((el) => {
        el.classList.remove("is-dragging", "is-drop-shifting");
        el.style.removeProperty("transform");
      });
    }
    if (drag.itemEl && typeof drag.itemEl.releasePointerCapture === "function") {
      try {
        if (drag.itemEl.hasPointerCapture?.(drag.pointerId)) {
          drag.itemEl.releasePointerCapture(drag.pointerId);
        }
      } catch {}
    }
    removeDropIndicator();
  }

  function updateTabDragVisuals(drag, clientX) {
    const dx = clientX - drag.startX;
    drag.itemEl.style.transform = `translate3d(${dx.toFixed(1)}px, -1px, 0)`;

    let insertBeforeIdx = 0;
    for (let i = 0; i < drag.items.length; i++) {
      if (i === drag.fromIndex) continue;
      if (clientX > drag.items[i].midX) {
        insertBeforeIdx = i + 1;
      }
    }
    let targetIndex = insertBeforeIdx > drag.fromIndex ? insertBeforeIdx - 1 : insertBeforeIdx;
    targetIndex = Math.max(0, Math.min(drag.items.length - 1, targetIndex));
    drag.targetIndex = targetIndex;

    const shiftPx = drag.draggedWidth + TAB_GAP_PX;
    for (let i = 0; i < drag.items.length; i++) {
      if (i === drag.fromIndex) continue;
      const sibling = drag.items[i].el;
      let offset = 0;
      if (targetIndex > drag.fromIndex && i > drag.fromIndex && i <= targetIndex) {
        offset = -shiftPx;
      } else if (targetIndex < drag.fromIndex && i >= targetIndex && i < drag.fromIndex) {
        offset = shiftPx;
      }
      sibling.style.transform = offset ? `translate3d(${offset.toFixed(1)}px, 0, 0)` : "translate3d(0, 0, 0)";
    }

    const indicator = ensureDropIndicator();
    if (targetIndex === drag.fromIndex) {
      indicator.style.opacity = "0";
      return;
    }
    const wrapEl = drag.barEl.parentElement;
    const wrapRect = wrapEl ? wrapEl.getBoundingClientRect() : drag.barEl.getBoundingClientRect();
    const barRect = drag.barEl.getBoundingClientRect();
    const refRect = drag.items[targetIndex].rect;
    let rawX = targetIndex > drag.fromIndex
      ? refRect.right + TAB_GAP_PX / 2 - 1
      : refRect.left - TAB_GAP_PX / 2 - 1;
    rawX = Math.max(wrapRect.left + 2, Math.min(wrapRect.right - 4, rawX));
    indicator.style.left = `${Math.round(rawX)}px`;
    indicator.style.top = `${Math.round(barRect.top + 6)}px`;
    indicator.style.height = `${Math.max(12, Math.round(barRect.height - 12))}px`;
    indicator.style.opacity = "1";
  }

  function onTabPointerMove(ev) {
    const drag = tabDrag;
    if (!drag || ev.pointerId !== drag.pointerId) return;
    if (!drag.activated) {
      if (Math.abs(ev.clientX - drag.startX) < TAB_DRAG_THRESHOLD_PX) return;
      drag.activated = true;
      dismissCompletion();
      ctx.hideAllContextMenus();
      const itemNodes = Array.from(drag.barEl.querySelectorAll(".tab-item[data-tab-id]"));
      const fromIndex = itemNodes.findIndex((el) => el.dataset.tabId === drag.tabId);
      if (fromIndex < 0 || itemNodes.length <= 1) {
        cancelTabDrag(false);
        return;
      }
      drag.fromIndex = fromIndex;
      drag.targetIndex = fromIndex;
      drag.items = itemNodes.map((el) => {
        const rect = el.getBoundingClientRect();
        return { el, rect, midX: rect.left + rect.width / 2 };
      });
      drag.draggedWidth = drag.items[fromIndex].rect.width;
      drag.barEl.classList.add("is-tab-dragging");
      drag.itemEl.classList.add("is-dragging");
      for (let i = 0; i < drag.items.length; i++) {
        if (i !== fromIndex) drag.items[i].el.classList.add("is-drop-shifting");
      }
      if (typeof drag.itemEl.setPointerCapture === "function") {
        try {
          drag.itemEl.setPointerCapture(drag.pointerId);
        } catch {}
      }
    }
    ev.preventDefault();
    updateTabDragVisuals(drag, ev.clientX);
  }

  function onTabPointerUp(ev) {
    const drag = tabDrag;
    if (!drag || ev.pointerId !== drag.pointerId) return;
    const wasActivated = drag.activated;
    const fromIndex = drag.fromIndex;
    const targetIndex = drag.targetIndex;
    cancelTabDrag(wasActivated);
    if (!wasActivated || fromIndex < 0 || targetIndex < 0 || fromIndex === targetIndex) return;
    if (fromIndex >= appState.tabs.length || targetIndex >= appState.tabs.length) return;
    const [moved] = appState.tabs.splice(fromIndex, 1);
    appState.tabs.splice(targetIndex, 0, moved);
    skipNextTabFlip = true;
    renderTabs();
  }

  function onTabPointerCancel(ev) {
    if (!tabDrag || (ev && ev.pointerId !== tabDrag.pointerId)) return;
    cancelTabDrag(true);
  }

  function onTabDragWindowBlur() {
    if (!tabDrag) return;
    cancelTabDrag(true);
  }

  function handleTabPointerDown(ev, tab, item, bar) {
    if (ev.button !== 0) return;
    if (ctx.editingTabId) return;
    if (appState.tabs.length <= 1) return;
    if (ev.target instanceof Element && ev.target.closest(".tab-close, .tab-rename-input, #btn-tab-new-inline")) {
      return;
    }
    cancelTabDrag(false);
    tabDrag = {
      pointerId: ev.pointerId,
      tabId: tab.id,
      itemEl: item,
      barEl: bar,
      startX: ev.clientX,
      startY: ev.clientY,
      activated: false,
      fromIndex: -1,
      targetIndex: -1,
      items: [],
      draggedWidth: 0,
    };
    window.addEventListener("pointermove", onTabPointerMove, { passive: false });
    window.addEventListener("pointerup", onTabPointerUp);
    window.addEventListener("pointercancel", onTabPointerCancel);
    window.addEventListener("blur", onTabDragWindowBlur);
  }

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
    cancelTabDrag(false);
    const bar = $("tabbar");
    if (!bar) return;
    const prevRects = new Map();
    if (!ctx.editingTabId && !skipNextTabFlip) {
      bar.querySelectorAll(".tab-item[data-tab-id]").forEach((node) => {
        prevRects.set(node.dataset.tabId, node.getBoundingClientRect());
      });
    }
    const bypassFlip = skipNextTabFlip;
    skipNextTabFlip = false;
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

      item.addEventListener("pointerdown", (ev) => {
        handleTabPointerDown(ev, tab, item, bar);
      });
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
      item.addEventListener("click", (ev) => {
        if (suppressNextTabClick) {
          ev.preventDefault();
          ev.stopPropagation();
          return;
        }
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
    if (!bypassFlip && prevRects.size > 0 && !shouldSkipMotion()) {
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
    dismissCompletion();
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
      } else if (tab.kind === "db-overview") {
        ctx.activeWorkbenchView = new DbOverviewView();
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
