import { api } from "./api.js";
import { appState, createTab, getActiveTab, getNextAutoQueryTitle, renumberAutoQueryTabs } from "./state.js";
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
  requestEditorMeasure,
  updateCompletionHabits,
} from "./editor.js";
import {
  initSettingsCenter,
  openSettingsDialog,
  applyVisualSettings,
  resolveIsDark,
  THEME_LABELS,
  APPEARANCE_RECIPES,
  applyAppearanceRecipe,
  initRangeFillSync,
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
import { initDock, syncDockState, setDockPopoverOpen, tryAcquireDockSwitchLock, triggerDockAction } from "./dock.js";
import { initCustomSelects, syncCustomSelect, syncCustomSelectsIn } from "./custom-select.js";
import { openCellPeekPopover, closeCellPeekPopover, isCellPeekOpen } from "./cell-peek.js";
import { TableDataView } from "./table-data-view.js";
import { TableDesignView } from "./table-design-view.js";
import { ErDiagramView } from "./er-diagram-view.js";
import { formatRowsAs, escapeMysqlIdent } from "./export-utils.js";
import {
  initV3Modals,
  openSqlImportDialog,
  openMockDataDialog,
  openExportDataDialog,
} from "./modals-v3.js";

const $ = (id) => document.getElementById(id);

let expandedDbs = new Set();
let expandedTables = new Set();
let loadingDbs = new Set();
let loadingTables = new Set();
let selectedTreeKey = null;
let treeFilterText = "";
let activeWorkbenchView = null;
let activeDangerCallback = null;
let isLoadingMetadata = false;
let metadataLoadTimer = null;
let editingTabId = null;
let sidebarToggleSeq = 0;
let sidebarLastExpandedWidth = 260;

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

let pendingTreeSnapshot = null;

async function refreshSchemaMetadata() {
  if (!appState.activeConnection) return;
  const treeEl = $("schema-tree");
  pendingTreeSnapshot = {
    expandedDbs: new Set(expandedDbs),
    expandedTables: new Set(expandedTables),
    selectedKey: selectedTreeKey,
    scrollTop: treeEl ? treeEl.scrollTop : 0,
  };
  beginMetadataLoading();
  renderSchemaTree();
  setStatus("正在刷新元数据...");
  try {
    await api.refreshMetadata();
  } catch (e) {
    pendingTreeSnapshot = null;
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
let paletteLastRenderKey = null;
let helpActiveCategory = "all";
let helpLastRenderKey = null;
let toastTimer = null;
let lastIdleStatusText = "就绪";
let lastShownExecMode = null;

function syncDockActiveIndicators() {
  const activeKeys = {
    "toggle-sidebar": !$("sidebar")?.classList.contains("hidden"),
    "er-diagram": getActiveTab()?.kind === "er-diagram",
    history: !$("history-popover")?.classList.contains("hidden") || Boolean($("dlg-history")?.open),
    "cmd-palette": Boolean($("dlg-command-palette")?.open),
    help: Boolean($("dlg-help")?.open),
    settings: Boolean($("dlg-settings")?.open),
    eyeCare: Boolean(appState.settings?.appearance?.eye_care),
  };
  syncDockState({ activeKeys });
}

function setSidebarWidth(width) {
  const sidebar = $("sidebar");
  if (!sidebar) return;
  const w = Math.max(170, Math.min(520, Math.round(width || 272)));
  sidebar.style.width = `${w}px`;
  sidebar.style.setProperty("--sidebar-width", `${w}px`);
}

function closeSidebarOverlay() {
  const sidebar = $("sidebar");
  if (!sidebar || sidebar.classList.contains("hidden")) return;
  toggleSidebarVisibility(false);
}

function toggleSidebarVisibility(forceOpen = null) {
  const sidebar = $("sidebar");
  if (!sidebar) return;
  const toggleSeq = ++sidebarToggleSeq;
  const isCollapsedNow = sidebar.classList.contains("hidden");
  const shouldOpen = forceOpen === null ? isCollapsedNow : Boolean(forceOpen);
  if (shouldOpen === !isCollapsedNow) return;

  const targetW = Math.max(170, Math.min(520, sidebarLastExpandedWidth || 272));
  const curStyle = captureInterruptedState(sidebar);
  bumpChannelToken("sidebar");
  cancelMotion("sidebar:drawer");

  if (shouldOpen) {
    setSidebarWidth(targetW);
    sidebar.classList.remove("hidden");
    document.documentElement.setAttribute("data-sidebar-collapsed", "false");
    sidebar.style.visibility = "visible";
    sidebar.style.pointerEvents = "auto";
    syncDockActiveIndicators();
    if (shouldSkipMotion()) {
      sidebar.style.removeProperty("transform");
      sidebar.style.removeProperty("opacity");
      sidebar.style.removeProperty("visibility");
      sidebar.style.removeProperty("pointer-events");
      return;
    }
    const startTransform = curStyle?.transform && curStyle.transform !== "none"
      ? curStyle.transform
      : "translate3d(-18px, 0, 0)";
    const startOpacity = curStyle?.opacity || "0";
    runMotion(
      "sidebar:drawer",
      sidebar,
      [
        { opacity: startOpacity, transform: startTransform },
        { opacity: 1, transform: "translate3d(0, 0, 0)" },
      ],
      {
        duration: 340,
        easing: EASE_STRUCTURAL,
        fill: "none",
        channel: "sidebar",
        onFinish: (aborted) => {
          if (aborted || toggleSeq !== sidebarToggleSeq) return;
          sidebar.style.removeProperty("transform");
          sidebar.style.removeProperty("opacity");
          sidebar.style.removeProperty("visibility");
          sidebar.style.removeProperty("pointer-events");
        },
      }
    );
    return;
  }

  const measuredW = Math.round(sidebar.getBoundingClientRect().width);
  if (measuredW >= 170) sidebarLastExpandedWidth = measuredW;
  sidebar.classList.add("hidden");
  document.documentElement.setAttribute("data-sidebar-collapsed", "true");
  syncDockActiveIndicators();
  if (shouldSkipMotion()) {
    sidebar.style.removeProperty("transform");
    sidebar.style.removeProperty("opacity");
    sidebar.style.removeProperty("visibility");
    sidebar.style.removeProperty("pointer-events");
    return;
  }
  const startTransform = curStyle?.transform && curStyle.transform !== "none"
    ? curStyle.transform
    : "translate3d(0, 0, 0)";
  const startOpacity = curStyle?.opacity || "1";
  sidebar.style.visibility = "visible";
  sidebar.style.pointerEvents = "none";
  runMotion(
    "sidebar:drawer",
    sidebar,
    [
      { opacity: startOpacity, transform: startTransform },
      { opacity: 0, transform: "translate3d(-18px, 0, 0)" },
    ],
    {
      duration: 340,
      easing: EASE_STRUCTURAL,
      fill: "none",
      channel: "sidebar",
      onFinish: (aborted) => {
        if (aborted || toggleSeq !== sidebarToggleSeq) return;
        sidebar.style.removeProperty("transform");
        sidebar.style.removeProperty("opacity");
        sidebar.style.removeProperty("visibility");
        sidebar.style.removeProperty("pointer-events");
      },
    }
  );
}

function ensureSidebarInnerWrapper() {
  const sidebar = $("sidebar");
  if (!sidebar || sidebar.querySelector(":scope > .sidebar-inner")) return;
  const inner = document.createElement("div");
  inner.className = "sidebar-inner";
  const resizer = $("resizer-v");
  while (sidebar.firstChild) {
    const child = sidebar.firstChild;
    if (child === resizer) break;
    inner.appendChild(child);
  }
  if (resizer) {
    sidebar.insertBefore(inner, resizer);
  } else {
    sidebar.appendChild(inner);
  }
}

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

function syncSafetyHooksToViews() {
  activeWorkbenchView?.update?.();
}

let noticeTextSeq = 0;
let noticeRafId = 0;
let noticePendingText = null;

function pulseNoticeGlow(kind = "info") {
  const pill = $("center-notice-pill");
  const glow = $("center-notice-glow");
  if (!pill || !glow) return;
  const color =
    kind === "success"
      ? "var(--sandbox-text)"
      : kind === "error"
        ? "var(--danger)"
        : kind === "warn"
          ? "var(--warn-text)"
          : "var(--accent)";
  pill.style.setProperty("--notice-glow", color);
  // 同状态反馈类动效：取消旧实例后从第 0 帧干净重播，绝不叠加并行实例
  interruptAndReplay(
    "notice:glow",
    glow,
    [{ opacity: 0 }, { opacity: 0.72, offset: 0.34 }, { opacity: 0 }],
    {
      channel: "notice",
      replayFrom: "start",
      duration: 420,
      easing: "cubic-bezier(0.25, 1, 0.5, 1)",
      fill: "none",
    }
  );
}

/**
 * 通知更新与主操作彻底异步解耦：点击帧只做纯 GPU 切换，
 * 文本换装与几何测量统一调度到 rAF，且读在写前、新宽度测量隔离到下一帧。
 */
function crossSlideNoticeText(text) {
  noticePendingText = String(text || "就绪");
  if (noticeRafId) return;
  noticeRafId = requestAnimationFrame(() => {
    noticeRafId = 0;
    const nextText = noticePendingText;
    noticePendingText = null;
    if (nextText != null) applyNoticeText(nextText);
  });
}

function applyNoticeText(nextText) {
  const pill = $("center-notice-pill");
  const slot = pill?.querySelector(".center-notice-text-slot");
  if (!pill || !slot) return;

  // 强制同步移除任何残留离场行，保证容器中至多 1 个在场行 + 1 个离场行
  cancelMotion("notice:text-out");
  cancelMotion("notice:text-in");
  slot.querySelectorAll('[data-exiting="true"]').forEach((node) => node.remove());

  const prevLine = slot.querySelector(".center-notice-text");
  if (prevLine && prevLine.textContent === nextText) {
    prevLine.title = nextText;
    pill.title = nextText;
    return;
  }

  const seq = ++noticeTextSeq;
  if (prevLine) {
    prevLine.removeAttribute("id");
    prevLine.dataset.exiting = "true";
    prevLine.setAttribute("aria-hidden", "true");
  }

  const nextLine = document.createElement("span");
  nextLine.id = "status-message";
  nextLine.className = "center-notice-text";
  nextLine.textContent = nextText;
  nextLine.title = nextText;
  pill.title = nextText;
  slot.appendChild(nextLine);

  if (shouldSkipMotion()) {
    prevLine?.remove();
    return;
  }

  if (prevLine) {
    const outAnim = runMotion(
      "notice:text-out",
      prevLine,
      [
        { opacity: 1, transform: "translate3d(0, 0, 0)" },
        { opacity: 0, transform: "translate3d(0, -8px, 0)" },
      ],
      {
        channel: "notice",
        duration: 260,
        easing: "cubic-bezier(0.25, 1, 0.5, 1)",
        fill: "none",
      }
    );
    const cleanupPrev = () => {
      if (prevLine.isConnected) prevLine.remove();
    };
    if (outAnim) {
      outAnim.onfinish = cleanupPrev;
      outAnim.oncancel = cleanupPrev;
    } else {
      cleanupPrev();
    }
  }

  nextLine.style.opacity = "0";
  nextLine.style.transform = "translate3d(0, 8px, 0)";
  interruptAndReplay(
    "notice:text-in",
    nextLine,
    [
      { opacity: 0, transform: "translate3d(0, 8px, 0)" },
      { opacity: 1, transform: "translate3d(0, 0, 0)" },
    ],
    {
      channel: "notice",
      duration: 260,
      easing: "cubic-bezier(0.25, 1, 0.5, 1)",
      onFinish: () => {
        if (seq === noticeTextSeq && nextLine.isConnected) {
          nextLine.style.removeProperty("opacity");
          nextLine.style.removeProperty("transform");
        }
      },
    }
  );
}

function clearCenterNotice() {
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  const pill = $("center-notice-pill");
  if (pill) {
    pill.classList.remove("is-notifying", "notice-info", "notice-success", "notice-warn", "notice-error");
    pill.title = lastIdleStatusText;
  }
  crossSlideNoticeText(lastIdleStatusText);
}

function showFluentToast(text, kind = "info") {
  const pill = $("center-notice-pill");
  const msgEl = $("status-message");
  const message = String(text || "");
  if (!pill || !msgEl) return;

  const normKind = ["info", "success", "warn", "error"].includes(kind) ? kind : "info";
  pill.classList.remove("is-notifying", "notice-info", "notice-success", "notice-warn", "notice-error");
  pill.classList.add("is-notifying", `notice-${normKind}`);
  crossSlideNoticeText(message);
  pulseNoticeGlow(normKind);

  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    clearCenterNotice();
  }, 3600);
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
  lastIdleStatusText = text || "就绪";
  const pill = $("center-notice-pill");
  if (!pill?.classList.contains("is-notifying")) {
    crossSlideNoticeText(lastIdleStatusText);
  }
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

function syncRunMenuState() {
  const menu = $("run-menu");
  if (!menu) return;
  const running = Boolean(appState.isExecuting);
  const hasSelection = hasEditorSelection();
  menu.querySelectorAll("[data-run-action]").forEach((btn) => {
    const action = btn.dataset.runAction;
    if (action === "stop") {
      btn.disabled = !running;
      return;
    }
    btn.disabled = running;
    if (action === "run-selection") {
      btn.disabled = running || !hasSelection;
      btn.title = hasSelection ? "仅运行编辑器中选中的 SQL" : "请先在编辑器中选中一段 SQL";
    }
    if (action === "plain") {
      btn.title = hasSelection ? "用大白话拆解当前选中 SQL 的执行顺序" : "请先在编辑器中选中一段 SQL 再拆解";
    }
  });
}

function updateRunButtonUI(executing) {
  appState.isExecuting = executing;
  const btn = $("btn-run-stop");
  const icon = $("run-stop-icon");
  const label = $("run-stop-label");
  $("run-split")?.classList.toggle("is-executing", executing);
  syncRunMenuState();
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

function syncModeSegmentedThumb() {
  const seg = $("mode-segmented");
  const thumb = $("mode-seg-thumb");
  if (!seg || !thumb) return;
  const activeBtn = seg.querySelector(".seg-item.active");
  if (!activeBtn) {
    thumb.classList.remove("is-ready");
    return;
  }
  const prevX = thumb.dataset.prevX != null ? Number(thumb.dataset.prevX) : null;
  const x = activeBtn.offsetLeft;
  const w = activeBtn.offsetWidth;
  thumb.style.width = `${w}px`;
  thumb.style.transform = `translate3d(${x}px, 0, 0)`;
  thumb.dataset.prevX = String(x);
  thumb.dataset.mode = activeBtn.dataset.mode || "Normal";
  thumb.classList.add("is-ready");
  if (!shouldSkipMotion() && prevX !== null && Number.isFinite(prevX) && Math.abs(x - prevX) >= 1) {
    // 中途打断：以中断瞬间的真实插值位置为 from，向最新目标丝滑折返，绝不闪回起点
    interruptAndReplay(
      "mode:seg-thumb",
      thumb,
      [
        { transform: `translate3d(${prevX}px, 0, 0)` },
        { transform: `translate3d(${x}px, 0, 0)` },
      ],
      {
        channel: "runMode",
        duration: 280,
        easing: EASE_STRUCTURAL,
        willChange: "transform",
      }
    );
  }
}

function updateSafetyUI(safety) {
  if (safety) {
    appState.safetyState = safety;
  }
  const s = appState.safetyState;
  const mode = s?.mode || "Normal";
  if (mode === "Sandbox" && lastShownExecMode !== "Sandbox") {
    pulseNoticeGlow("warn");
  }
  lastShownExecMode = mode;

  document.documentElement.dataset.execMode = mode;

  document.querySelectorAll("#mode-segmented .seg-item").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.mode === mode);
  });
  // 第 0 帧同步就位滑块（乐观视觉优先，不等后端与通知动画）
  syncModeSegmentedThumb();

  const sandboxBox = $("sandbox-actions");
  const commitBtn = $("btn-sandbox-commit");
  const rollbackBtn = $("btn-sandbox-rollback");
  const diffBtn = $("btn-sandbox-diff");
  const dirtyBadge = $("sandbox-dirty-badge");
  const tooltipEl = $("sandbox-tooltip");
  const modeChip = $("status-mode-badge");

  const setSandboxExpanded = (open) => {
    ensureSandboxInnerWrapper();
    const wasOpen = sandboxBox.classList.contains("is-open");
    const logicalOpen = sandboxBox.getAttribute("aria-hidden") === "false";
    if (open) {
      sandboxBox.classList.add("is-open", "is-settled");
      sandboxBox.setAttribute("aria-hidden", "false");
      if (commitBtn) commitBtn.disabled = false;
      if (rollbackBtn) rollbackBtn.disabled = false;
      if (!wasOpen || !logicalOpen || hasActiveMotion("sandbox:actions")) {
        interruptAndReplay(
          "sandbox:actions",
          sandboxBox,
          [
            { opacity: 0, transform: "translate3d(4px, 0, 0) scale(0.985)" },
            { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
          ],
          { channel: "runMode", duration: 280 }
        );
      }
    } else {
      if (tooltipEl) tooltipEl.classList.add("hidden");
      sandboxBox.setAttribute("aria-hidden", "true");
      if (commitBtn) commitBtn.disabled = true;
      if (rollbackBtn) rollbackBtn.disabled = true;
      if (diffBtn) diffBtn.disabled = true;
      if (!wasOpen || !logicalOpen) {
        cancelMotion("sandbox:actions");
        sandboxBox.classList.remove("is-open", "is-settled");
        return;
      }
      // 收起先淡出（布局保持），播完再折叠；中途重开由 interruptAndReplay 从实时透明度折返
      interruptAndReplay(
        "sandbox:actions",
        sandboxBox,
        [
          { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
          { opacity: 0, transform: "translate3d(4px, 0, 0) scale(0.985)" },
        ],
        {
          channel: "runMode",
          duration: 260,
          onFinish: (aborted) => {
            if (!aborted && sandboxBox.getAttribute("aria-hidden") === "true") {
              sandboxBox.classList.remove("is-open", "is-settled");
            }
          },
        }
      );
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
  if (diffBtn) diffBtn.disabled = !(mode === "Sandbox" && count > 0);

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
      count > 0 ? `沙盒模式 · ${count} 条未提交` : "沙盒模式 · 可回滚";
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
  syncSafetyHooksToViews();
}

function updateConnectionUI() {
  const conn = appState.activeConnection;
  const pill = $("btn-conn-manager");
  const dot = $("conn-dot");
  const label = $("conn-label");
  const dbSelect = $("db-select");
  const discItem = $("more-menu-disconnect");

  dot.className = "conn-dot";
  pill.classList.remove("conn-pill-red", "conn-pill-orange");

  if (!conn) {
    document.documentElement.setAttribute("data-env-tag", "none");
    dot.classList.add("dot-offline");
    label.textContent = "未连接 · 点击新建/选择连接";
    dbSelect.innerHTML = `<option value="">（无数据库）</option>`;
    dbSelect.disabled = true;
    syncCustomSelect(dbSelect);
    if (discItem) discItem.disabled = true;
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
  document.documentElement.setAttribute("data-env-tag", tag);
  dot.classList.add(`dot-${tag}`);
  if (tag === "red") {
    pill.classList.add("conn-pill-red");
  } else if (tag === "orange") {
    pill.classList.add("conn-pill-orange");
  }
  label.textContent = `${conn.name} (${conn.host}:${conn.port})`;
  dbSelect.disabled = false;
  syncCustomSelect(dbSelect);
  if (discItem) discItem.disabled = false;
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
  syncCustomSelect(dbSelect);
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

function filterLoadedTreeDatabases(dbs) {
  const q = treeFilterText.trim().toLowerCase();
  if (!q) return dbs;
  return dbs.filter((db) => {
    if (db.toLowerCase().includes(q)) return true;
    const tables = appState.metadata?.tables?.[db] || [];
    return tables.some((t) => {
      if (t.toLowerCase().includes(q)) return true;
      const cols = appState.metadata?.columns?.[`${db}.${t}`] || [];
      return cols.some((c) => c.name.toLowerCase().includes(q));
    });
  });
}

function getTreeHooks() {
  return {
    onStatus: setStatus,
    onToast: showFluentToast,
    onMessage: showMessageDialog,
    onShowCellDetail: (title, text, anchorEl = null) => {
      openCellPeekPopover({ title, text, anchorEl });
    },
    onSafetySync: (s) => updateSafetyUI(s),
    onDangerConfirm: (message, cb, confirmLabel = "确认执行高危操作") => {
      activeDangerTarget = null;
      activeDangerCallback = cb;
      $("danger-pre").textContent = message;
      const dangerConfirmBtn = $("btn-danger-confirm");
      if (dangerConfirmBtn) dangerConfirmBtn.textContent = confirmLabel;
      $("dlg-danger-confirm").showModal();
      requestAnimationFrame(() => $("btn-danger-cancel")?.focus());
    },
    onErrorDoctor: (diag) => openErrorDoctorDialog(diag, null),
    onTabsChanged: () => renderTabs(),
    onOpenTableData: (database, table) => openTableDataTab(database, table),
    onOpenTableDesign: (database, table, isNew = false) =>
      openTableDesignTab(database, table, isNew),
    onOpenExport: (payload) => openExportDataDialog(payload),
  };
}

function openTableDataTab(database, table) {
  const existing = appState.tabs.find(
    (t) =>
      t.kind === "table-data" &&
      t.meta?.database === database &&
      t.meta?.table === table
  );
  if (existing) {
    switchTab(existing.id);
    return;
  }
  const tab = createTab(`${table}`, "", null, {
    kind: "table-data",
    meta: { database, table },
  });
  appState.tabs.push(tab);
  switchTab(tab.id);
}

function openTableDesignTab(database, table, isNew = false) {
  if (!isNew) {
    const existing = appState.tabs.find(
      (t) =>
        t.kind === "table-design" &&
        !t.meta?.isNew &&
        t.meta?.database === database &&
        t.meta?.table === table
    );
    if (existing) {
      switchTab(existing.id);
      return;
    }
  }
  const title = isNew ? `新建表 (${database})` : `设计 · ${table}`;
  const tab = createTab(title, "", null, {
    kind: "table-design",
    meta: { database, table: isNew ? "new_table" : table, isNew },
  });
  appState.tabs.push(tab);
  switchTab(tab.id);
}

function openErDiagramTab(database, focusTable = null) {
  const existing = appState.tabs.find(
    (t) => t.kind === "er-diagram" && t.meta?.database === database
  );
  if (existing) {
    if (focusTable) {
      existing.viewState.selectedTable = focusTable;
    }
    switchTab(existing.id);
    return;
  }
  const tab = createTab(`ER · ${database}`, "", null, {
    kind: "er-diagram",
    meta: { database, focusTable },
  });
  appState.tabs.push(tab);
  switchTab(tab.id);
}

async function lazyExpandDatabase(db) {
  expandedDbs.add(db);
  if (!appState.metadata.tables?.[db] && !loadingDbs.has(db)) {
    loadingDbs.add(db);
    renderSchemaTree();
    try {
      const infos = await api.fetchDatabaseTables(db, false);
      appState.metadata.tableInfos = appState.metadata.tableInfos || {};
      appState.metadata.tableInfos[db] = infos;
      appState.metadata.tables[db] = infos.map((t) => t.name);
      updateEditorSchema(appState.metadata, appState.activeConnection?.database);
    } catch (e) {
      setStatus(`加载库 ${db} 表清单失败: ${e}`);
    } finally {
      loadingDbs.delete(db);
    }
  }
  renderSchemaTree();
}

async function lazyExpandTable(db, table) {
  const key = `${db}.${table}`;
  expandedTables.add(key);
  if (!appState.metadata.columns?.[key] && !loadingTables.has(key)) {
    loadingTables.add(key);
    renderSchemaTree();
    try {
      const details = await api.fetchTableDetails(db, table, false);
      appState.metadata.columns[key] = details.columns || [];
      appState.metadata.indexes = appState.metadata.indexes || {};
      appState.metadata.indexes[key] = details.indexes || [];
      appState.metadata.foreignKeys = appState.metadata.foreignKeys || {};
      appState.metadata.foreignKeys[key] = details.foreignKeys || [];
      updateEditorSchema(appState.metadata, appState.activeConnection?.database);
    } catch (e) {
      setStatus(`加载表 ${key} 结构失败: ${e}`);
    } finally {
      loadingTables.delete(key);
    }
  }
  renderSchemaTree();
}

function buildCrudTemplateSql(database, table, cols) {
  const dbTbl = `${escapeMysqlIdent(database)}.${escapeMysqlIdent(table)}`;
  const colNames = (cols || []).map((c) => c.name);
  const colIdents = colNames.map(escapeMysqlIdent);
  const nonAuto = (cols || []).filter((c) => !String(c.extra || "").toUpperCase().includes("AUTO_INCREMENT"));
  const insCols = (nonAuto.length ? nonAuto : cols || []).map((c) => escapeMysqlIdent(c.name));
  const insVals = insCols.map(() => "?").join(", ");
  const pkCol = (cols || []).find((c) => c.columnKey === "PRI")?.name || colNames[0] || "id";
  const setPairs = (nonAuto.length ? nonAuto : cols || [])
    .slice(0, 4)
    .map((c) => `${escapeMysqlIdent(c.name)} = ?`)
    .join(", ");

  return [
    `-- ${database}.${table} 常用全限定 CRUD 模板`,
    `SELECT ${colIdents.length ? colIdents.join(", ") : "*"}`,
    `FROM ${dbTbl}`,
    `LIMIT 100;`,
    "",
    `INSERT INTO ${dbTbl} (${insCols.join(", ")})`,
    `VALUES (${insVals});`,
    "",
    `UPDATE ${dbTbl}`,
    `SET ${setPairs || `${escapeMysqlIdent(pkCol)} = ?`}`,
    `WHERE ${escapeMysqlIdent(pkCol)} = ?`,
    `LIMIT 1;`,
    "",
    `DELETE FROM ${dbTbl}`,
    `WHERE ${escapeMysqlIdent(pkCol)} = ?`,
    `LIMIT 1;`,
  ].join("\n");
}

function openDynamicTreeContextMenu(x, y, target, restoreFocusEl = null) {
  hideAllContextMenus();
  const menuEl = $("dynamic-context-menu");
  if (!menuEl) return;
  const mode = appState.safetyState?.mode || "Normal";
  const isReadOnly = mode === "ReadOnly";
  const isSandbox = mode === "Sandbox";

  let items = [];
  if (target.kind === "db") {
    items = [
      { label: "设为默认数据库", action: "set-default-db", shortcut: "USE" },
      { label: "新建查询标签页", action: "new-query-db" },
      { label: "新建数据表…", action: "new-table", disabled: isReadOnly },
      { label: "查看 ER 关系图", action: "open-er" },
      { type: "divider" },
      { label: "导出整个数据库 (SQL / Excel)…", action: "export-db" },
      { label: "流式导入 .sql 脚本…", action: "import-sql-db" },
      { label: "刷新该库表清单", action: "refresh-db" },
      { label: "复制数据库名称", action: "copy-db-name" },
    ];
  } else if (target.kind === "table") {
    const isView = String(target.tableType || "").toUpperCase().includes("VIEW");
    items = [
      { label: "打开表数据视图", action: "open-table-data", shortcut: "双击" },
      { label: "设计表结构", action: "design-table", disabled: isView },
      { label: "导出单表 (SQL / Excel)…", action: "export-table" },
      { label: "生成测试数据…", action: "mock-data", disabled: isView || isReadOnly },
      { type: "divider" },
      { label: "查看建表语句 (DDL)", action: "show-ddl" },
      { label: "生成全限定 CRUD SQL", action: "gen-crud" },
      { label: "在 ER 关系图中定位", action: "open-er-table" },
      { type: "divider" },
      { label: "复制表名", action: "copy-table-name" },
      { label: "复制全限定名 `db`.`table`", action: "copy-fq-name" },
      { label: "刷新表结构与索引", action: "refresh-table" },
      { type: "divider" },
      {
        label: "清空整表 (TRUNCATE)",
        action: "truncate-table",
        danger: true,
        disabled: isView || isReadOnly || isSandbox,
        title: isReadOnly || isSandbox ? "仅正常模式允许执行 DDL" : "",
      },
      {
        label: isView ? "删除视图 (DROP VIEW)" : "删除表 (DROP TABLE)",
        action: "drop-table",
        danger: true,
        disabled: isReadOnly || isSandbox,
        title: isReadOnly || isSandbox ? "仅正常模式允许执行 DDL" : "",
      },
    ];
  } else if (target.kind === "column") {
    items = [
      { label: "复制列名", action: "copy-col-name" },
      { label: "插入列名到编辑器", action: "insert-col-name" },
      { label: "生成列 SELECT 查询", action: "select-col-query" },
    ];
  } else {
    items = [
      { label: "新建 SQL 查询标签", action: "new-query" },
      { label: "刷新数据库列表", action: "refresh-all" },
      { label: "折叠全部对象节点", action: "collapse-all" },
      { type: "divider" },
      { label: "流式导入 .sql 脚本…", action: "import-sql", disabled: isReadOnly },
      { label: "选择 CSV 导入建表…", action: "import-csv", disabled: isReadOnly },
    ];
  }

  sharedContextMenu.mount(menuEl, {
    x,
    y,
    items,
    restoreFocusEl,
    onSelect: async (item) => {
      const act = item.action;
      if (act === "set-default-db") {
        await switchDatabase(target.database);
      } else if (act === "new-query-db") {
        addNewTab(`查询 · ${target.database}`, `USE ${escapeMysqlIdent(target.database)};\n`);
      } else if (act === "new-table") {
        openTableDesignTab(target.database, "new_table", true);
      } else if (act === "open-er") {
        openErDiagramTab(target.database);
      } else if (act === "export-db") {
        openExportDataDialog({
          mode: "db-or-table",
          database: target.database,
          table: null,
          defaultFormat: "sql",
        });
      } else if (act === "export-table") {
        openExportDataDialog({
          mode: "db-or-table",
          database: target.database,
          table: target.table,
          defaultFormat: "sql",
        });
      } else if (act === "import-sql-db") {
        openSqlImportDialog("", target.database);
      } else if (act === "refresh-db") {
        const infos = await api.fetchDatabaseTables(target.database, true);
        appState.metadata.tableInfos = appState.metadata.tableInfos || {};
        appState.metadata.tableInfos[target.database] = infos;
        appState.metadata.tables[target.database] = infos.map((t) => t.name);
        expandedDbs.add(target.database);
        renderSchemaTree();
        updateEditorSchema(appState.metadata, appState.activeConnection?.database);
      } else if (act === "copy-db-name") {
        await navigator.clipboard.writeText(target.database);
        showFluentToast(`已复制库名：${target.database}`);
      } else if (act === "open-table-data") {
        openTableDataTab(target.database, target.table);
      } else if (act === "design-table") {
        openTableDesignTab(target.database, target.table, false);
      } else if (act === "mock-data") {
        await openMockDataDialog(target.database, target.table);
      } else if (act === "show-ddl") {
        try {
          const ddl = await api.showCreateTable(target.database, target.table);
          showMessageDialog(`建表语句：${target.database}.${target.table}`, ddl, false);
        } catch (e) {
          showMessageDialog("获取建表语句失败", String(e));
        }
      } else if (act === "gen-crud") {
        let cols = appState.metadata.columns?.[`${target.database}.${target.table}`];
        if (!cols) {
          try {
            const det = await api.fetchTableDetails(target.database, target.table, false);
            cols = det.columns;
            appState.metadata.columns[`${target.database}.${target.table}`] = cols;
          } catch {
            cols = [];
          }
        }
        addNewTab(`CRUD · ${target.table}`, buildCrudTemplateSql(target.database, target.table, cols));
      } else if (act === "open-er-table") {
        openErDiagramTab(target.database, target.table);
      } else if (act === "copy-table-name") {
        await navigator.clipboard.writeText(target.table);
        showFluentToast(`已复制表名：${target.table}`);
      } else if (act === "copy-fq-name") {
        const fq = `${escapeMysqlIdent(target.database)}.${escapeMysqlIdent(target.table)}`;
        await navigator.clipboard.writeText(fq);
        showFluentToast(`已复制：${fq}`);
      } else if (act === "refresh-table") {
        const details = await api.fetchTableDetails(target.database, target.table, true);
        const key = `${target.database}.${target.table}`;
        appState.metadata.columns[key] = details.columns || [];
        appState.metadata.indexes[key] = details.indexes || [];
        renderSchemaTree();
      } else if (act === "truncate-table" || act === "drop-table") {
        const isView = String(target.tableType || "").toUpperCase().includes("VIEW");
        const fq = `${escapeMysqlIdent(target.database)}.${escapeMysqlIdent(target.table)}`;
        const sql =
          act === "truncate-table"
            ? `TRUNCATE TABLE ${fq};`
            : isView
            ? `DROP VIEW ${fq};`
            : `DROP TABLE ${fq};`;
        const sqlTab = appState.tabs.find((t) => t.kind === "sql") || appState.tabs[0];
        if (sqlTab) switchTab(sqlTab.id);
        await runOrStopSql(false, { sql, from: 0, to: 0, startLine: null });
        if (act === "drop-table") {
          const infos = await api.fetchDatabaseTables(target.database, true).catch(() => null);
          if (infos) {
            appState.metadata.tableInfos[target.database] = infos;
            appState.metadata.tables[target.database] = infos.map((t) => t.name);
            renderSchemaTree();
          }
        }
      } else if (act === "copy-col-name") {
        await navigator.clipboard.writeText(target.column);
        showFluentToast(`已复制列名：${target.column}`);
      } else if (act === "insert-col-name") {
        insertTextAtCursor(escapeMysqlIdent(target.column));
      } else if (act === "select-col-query") {
        const q = `SELECT ${escapeMysqlIdent(target.column)} FROM ${escapeMysqlIdent(target.database)}.${escapeMysqlIdent(target.table)} LIMIT 100;`;
        addNewTab(`查询 · ${target.table}.${target.column}`, q);
      } else if (act === "new-query") {
        addNewTab();
      } else if (act === "refresh-all") {
        await refreshSchemaMetadata();
      } else if (act === "collapse-all") {
        expandedDbs.clear();
        expandedTables.clear();
        renderSchemaTree();
      } else if (act === "import-sql") {
        openSqlImportDialog();
      } else if (act === "import-csv") {
        const csvPath = await api.pickLocalFile("选择要导入建表的 CSV 文件", "CSV 文件", ["csv"]).catch(() => null);
        if (csvPath) await handleDroppedFiles([csvPath]);
      }
    },
  });
}

function openTabContextMenu(x, y, tabId) {
  hideAllContextMenus();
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
        appState.tabs = [tab];
        switchTab(tab.id);
      } else if (item.action === "close-right") {
        appState.tabs = appState.tabs.slice(0, idx + 1);
        if (!appState.tabs.some((t) => t.id === appState.activeTabId)) {
          switchTab(tab.id);
        } else {
          renderTabs();
        }
      } else if (item.action === "close-all") {
        const blank = createTab("查询 1", "");
        appState.tabs = [blank];
        switchTab(blank.id);
      }
    },
  });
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
        <span>正在加载数据库列表…</span>
      </div>`;
    return;
  }

  container.setAttribute("aria-busy", "false");
  const allDbs = appState.metadata?.databases || [];
  if (allDbs.length === 0) {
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

  const q = treeFilterText.trim().toLowerCase();
  const dbs = filterLoadedTreeDatabases(allDbs);
  if (dbs.length === 0) {
    container.innerHTML = `<div class="empty-hint"><p>本地已加载对象中没有匹配「${escapeHtml(treeFilterText)}」的库、表或字段。</p></div>`;
    return;
  }

  container.innerHTML = "";
  const activeDb = appState.activeConnection?.database;

  for (const db of dbs) {
    const dbWrap = document.createElement("div");
    dbWrap.className = "tree-db";

    const dbRow = document.createElement("div");
    const dbKey = `db:${db}`;
    const isExpanded = q ? true : expandedDbs.has(db);
    dbRow.className =
      "tree-db-row" +
      (db === activeDb ? " active-db" : "") +
      (selectedTreeKey === dbKey ? " tree-selected" : "");
    dbRow.setAttribute("role", "treeitem");
    dbRow.setAttribute("aria-expanded", isExpanded ? "true" : "false");
    dbRow.tabIndex = 0;
    dbRow.dataset.treeKey = dbKey;
    dbRow.innerHTML = `
      <span class="tree-chevron ${isExpanded ? "expanded" : ""}" aria-hidden="true">▸</span>
      ${SVG_DB}
      <span class="tree-node-name">${escapeHtml(db)}</span>
      <span class="tree-quick-actions">
        <button type="button" class="tree-quick-btn" data-db-quick="query" title="在 ${escapeHtml(db)} 中新建查询" aria-label="新建查询">+</button>
        <button type="button" class="tree-quick-btn" data-db-quick="er" title="查看 ${escapeHtml(db)} ER 关系图" aria-label="ER 关系图">ER</button>
      </span>
    `;
    dbRow.addEventListener("click", async (ev) => {
      const qBtn = ev.target.closest("[data-db-quick]");
      if (qBtn) {
        ev.stopPropagation();
        if (qBtn.dataset.dbQuick === "query") {
          addNewTab(`查询 · ${db}`, `USE ${escapeMysqlIdent(db)};\n`);
        } else if (qBtn.dataset.dbQuick === "er") {
          openErDiagramTab(db);
        }
        return;
      }
      selectedTreeKey = dbKey;
      if (expandedDbs.has(db)) {
        expandedDbs.delete(db);
        renderSchemaTree(dbKey);
      } else {
        await lazyExpandDatabase(db);
      }
    });
    dbRow.addEventListener("dblclick", async () => {
      await switchDatabase(db);
    });
    dbRow.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      selectedTreeKey = dbKey;
      openDynamicTreeContextMenu(ev.clientX, ev.clientY, { kind: "db", database: db }, dbRow);
    });
    dbRow.addEventListener("keydown", async (ev) => {
      if (isNativeTextOrSelectControl(ev.target)) return;
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        selectedTreeKey = dbKey;
        if (expandedDbs.has(db)) {
          expandedDbs.delete(db);
          renderSchemaTree(dbKey);
        } else {
          await lazyExpandDatabase(db);
        }
      } else if (ev.key === "ArrowRight") {
        ev.preventDefault();
        if (!expandedDbs.has(db)) {
          await lazyExpandDatabase(db);
        } else {
          const firstChild = dbWrap.querySelector(".tree-table-row[role='treeitem']");
          firstChild?.focus();
          firstChild?.scrollIntoView({ block: "nearest" });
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

      if (loadingDbs.has(db)) {
        tablesWrap.innerHTML = `<div class="tree-loading-inline"><span class="loading-spinner"></span><span>加载表与视图中…</span></div>`;
      } else {
        const infos = appState.metadata?.tableInfos?.[db];
        const rawTables = infos
          ? infos
          : (appState.metadata?.tables?.[db] || []).map((name) => ({ name, tableType: "BASE TABLE" }));
        const dbNameMatch = q && db.toLowerCase().includes(q);
        const filteredTables = q && !dbNameMatch
          ? rawTables.filter((t) => {
              if (t.name.toLowerCase().includes(q)) return true;
              const cols = appState.metadata?.columns?.[`${db}.${t.name}`] || [];
              return cols.some((c) => c.name.toLowerCase().includes(q));
            })
          : rawTables;

        for (const tObj of filteredTables) {
          const table = tObj.name;
          const isView = String(tObj.tableType || "").toUpperCase().includes("VIEW");
          const key = `${db}.${table}`;
          const tKey = `table:${key}`;
          const tExpanded = q ? Boolean(appState.metadata?.columns?.[key]?.length) : expandedTables.has(key);

          const tRow = document.createElement("div");
          tRow.className = "tree-table-row" + (selectedTreeKey === tKey ? " tree-selected" : "");
          tRow.setAttribute("role", "treeitem");
          tRow.setAttribute("aria-expanded", tExpanded ? "true" : "false");
          tRow.tabIndex = 0;
          tRow.dataset.treeKey = tKey;
          tRow.dataset.parentDb = dbKey;
          tRow.innerHTML = `
            <span class="tree-chevron ${tExpanded ? "expanded" : ""}" data-chevron="1" aria-hidden="true">▸</span>
            ${SVG_TABLE}
            <span class="tree-node-name">${escapeHtml(table)}</span>
            ${isView ? `<span class="tree-view-tag">视图</span>` : ""}
            <span class="tree-quick-actions">
              <button type="button" class="tree-quick-btn" data-tbl-quick="data" title="打开表数据" aria-label="打开表数据">表</button>
              ${!isView ? `<button type="button" class="tree-quick-btn" data-tbl-quick="design" title="设计表结构" aria-label="设计表">设</button>` : ""}
            </span>
          `;

          tRow.addEventListener("click", async (ev) => {
            const qBtn = ev.target.closest("[data-tbl-quick]");
            if (qBtn) {
              ev.stopPropagation();
              if (qBtn.dataset.tblQuick === "data") openTableDataTab(db, table);
              else if (qBtn.dataset.tblQuick === "design") openTableDesignTab(db, table, false);
              return;
            }
            selectedTreeKey = tKey;
            if (ev.target.closest("[data-chevron]")) {
              if (expandedTables.has(key)) {
                expandedTables.delete(key);
                renderSchemaTree(tKey);
              } else {
                await lazyExpandTable(db, table);
              }
            } else {
              if (!expandedTables.has(key)) {
                await lazyExpandTable(db, table);
              } else {
                renderSchemaTree(tKey);
              }
            }
          });
          tRow.addEventListener("dblclick", (ev) => {
            if (ev.target.closest("[data-chevron], [data-tbl-quick]")) return;
            openTableDataTab(db, table);
          });
          tRow.addEventListener("keydown", async (ev) => {
            if (isNativeTextOrSelectControl(ev.target)) return;
            if (ev.key === "Enter" || ev.key === " ") {
              ev.preventDefault();
              selectedTreeKey = tKey;
              if (expandedTables.has(key)) {
                expandedTables.delete(key);
                renderSchemaTree(tKey);
              } else {
                await lazyExpandTable(db, table);
              }
            } else if (ev.key === "ArrowRight") {
              ev.preventDefault();
              if (!expandedTables.has(key)) {
                await lazyExpandTable(db, table);
              } else {
                const firstCol = tRow.nextElementSibling?.classList.contains("tree-cols")
                  ? tRow.nextElementSibling.querySelector('.tree-col-row[role="treeitem"]')
                  : null;
                firstCol?.focus();
                firstCol?.scrollIntoView({ block: "nearest" });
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
            ev.stopPropagation();
            selectedTreeKey = tKey;
            openDynamicTreeContextMenu(
              ev.clientX,
              ev.clientY,
              { kind: "table", database: db, table, tableType: tObj.tableType },
              tRow
            );
          });
          tablesWrap.appendChild(tRow);

          if (tExpanded) {
            const colsWrap = document.createElement("div");
            colsWrap.className = "tree-cols";
            colsWrap.setAttribute("role", "group");
            if (loadingTables.has(key)) {
              colsWrap.innerHTML = `<div class="tree-loading-inline"><span class="loading-spinner"></span><span>加载字段中…</span></div>`;
            } else {
              const allCols = appState.metadata?.columns?.[key] || [];
              const tblNameMatch = q && (dbNameMatch || table.toLowerCase().includes(q));
              const cols = q && !tblNameMatch
                ? allCols.filter((c) => c.name.toLowerCase().includes(q))
                : allCols;
              for (const col of cols) {
                const cKey = `col:${key}.${col.name}`;
                const cRow = document.createElement("div");
                cRow.className = "tree-col-row";
                cRow.setAttribute("role", "treeitem");
                cRow.tabIndex = 0;
                cRow.dataset.treeKey = cKey;
                cRow.dataset.parentDb = dbKey;
                const pkTag = col.columnKey === "PRI" ? `<span class="tree-col-pk">PK</span>` : "";
                cRow.title = `${col.columnType || col.dataType}${col.columnComment ? ` · ${col.columnComment}` : ""}`;
                cRow.innerHTML = `<span class="tree-col-left">${pkTag}<span>${escapeHtml(col.name)}</span></span><span class="tree-col-type">${escapeHtml(col.columnType || col.dataType)}</span>`;
                cRow.addEventListener("contextmenu", (ev) => {
                  ev.preventDefault();
                  ev.stopPropagation();
                  openDynamicTreeContextMenu(
                    ev.clientX,
                    ev.clientY,
                    { kind: "column", database: db, table, column: col.name },
                    cRow
                  );
                });
                cRow.addEventListener("keydown", (ev) => {
                  if (isNativeTextOrSelectControl(ev.target)) return;
                  if (ev.key === "ArrowLeft") {
                    ev.preventDefault();
                    focusTreeItemByKey(container, tKey);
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
            }
            tablesWrap.appendChild(colsWrap);
          }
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
  if (!menu) return;
  if (menu.getAttribute("popover") !== "manual") {
    menu.setAttribute("popover", "manual");
  }
  const mountTarget = resolvePopoverMountTarget();
  if (menu.parentElement !== mountTarget) {
    mountTarget.appendChild(menu);
  }
  menu.classList.remove("hidden");
  try {
    menu.showPopover?.();
  } catch {}
  clampPopoverToViewport(menu, { x, y, margin: 8 });
  pushOverlay({
    id: menu.id || "menu-popover",
    el: menu,
    closeOnOutside: false,
    closeOnScroll: false,
    restoreFocus: false,
    closeFn: () => hidePopoverDom(menu),
  });
}

function hidePopoverDom(el) {
  if (!el) return;
  delete el.dataset.closing;
  el.classList.add("hidden");
  try {
    if (el.matches(":popover-open")) el.hidePopover();
  } catch {}
}

function hidePopoverSafe(el) {
  if (!el) return;
  if (!el.id || !closeOverlay(el.id, false)) {
    hidePopoverDom(el);
  }
}

function hideAllContextMenus() {
  sharedContextMenu.hide();
  hidePopoverSafe($("editor-context-menu"));
  hidePopoverSafe($("more-menu"));
  hidePopoverSafe($("run-menu"));
  hidePopoverSafe($("history-popover"));
  closeCellPeekPopover(false);
  $("btn-more-menu")?.setAttribute("aria-expanded", "false");
  $("btn-run-menu")?.setAttribute("aria-expanded", "false");
  $("btn-history")?.setAttribute("aria-expanded", "false");
  document.querySelector('#cuesql-dock [data-dock-action="more"]')?.setAttribute("aria-expanded", "false");
  document.querySelector('#cuesql-dock [data-dock-action="history"]')?.setAttribute("aria-expanded", "false");
  syncDockActiveIndicators();
}

function openInputEditContextMenu(x, y, inputEl) {
  hideAllContextMenus();
  const menuEl = $("dynamic-context-menu");
  if (!menuEl || !inputEl) return;

  const isReadOnly = Boolean(inputEl.readOnly || inputEl.disabled);
  const start = typeof inputEl.selectionStart === "number" ? inputEl.selectionStart : 0;
  const end = typeof inputEl.selectionEnd === "number" ? inputEl.selectionEnd : 0;
  const hasSelection = end > start;
  const hasValue = Boolean((inputEl.value || "").length > 0);

  const items = [
    { label: "剪切", action: "input-cut", shortcut: "Ctrl+X", disabled: isReadOnly || !hasSelection },
    { label: "复制", action: "input-copy", shortcut: "Ctrl+C", disabled: !hasSelection },
    { label: "粘贴", action: "input-paste", shortcut: "Ctrl+V", disabled: isReadOnly },
    { type: "divider" },
    { label: "全选", action: "input-select-all", shortcut: "Ctrl+A", disabled: !hasValue },
  ];

  sharedContextMenu.mount(menuEl, {
    x,
    y,
    items,
    restoreFocusEl: inputEl,
    onSelect: async (item) => {
      inputEl.focus();
      const s = typeof inputEl.selectionStart === "number" ? inputEl.selectionStart : 0;
      const e = typeof inputEl.selectionEnd === "number" ? inputEl.selectionEnd : 0;
      const val = inputEl.value || "";

      if (item.action === "input-cut" && !isReadOnly && e > s) {
        const selected = val.slice(s, e);
        try {
          await navigator.clipboard.writeText(selected);
        } catch {
          document.execCommand("copy");
        }
        inputEl.setRangeText("", s, e, "start");
        inputEl.dispatchEvent(new Event("input", { bubbles: true }));
      } else if (item.action === "input-copy" && e > s) {
        const selected = val.slice(s, e);
        try {
          await navigator.clipboard.writeText(selected);
        } catch {
          document.execCommand("copy");
        }
      } else if (item.action === "input-paste" && !isReadOnly) {
        try {
          const clip = await navigator.clipboard.readText();
          if (typeof clip === "string") {
            inputEl.setRangeText(clip, s, e, "end");
            inputEl.dispatchEvent(new Event("input", { bubbles: true }));
          }
        } catch {
          document.execCommand("paste");
        }
      } else if (item.action === "input-select-all") {
        inputEl.select();
      }
    },
  });
}

async function handleRefreshApp() {
  if (appState.safetyState?.mode === "Sandbox" && appState.safetyState?.hasUncommitted) {
    openDirtyDecisionDialog(
      "刷新应用前请处理沙盒未提交修改",
      "沙盒模式中有尚未提交的数据修改！建议先提交或回滚当前未提交改动，再刷新界面。",
      async (action) => {
        try {
          if (action === "Commit") {
            const next = await api.sandboxCommit();
            updateSafetyUI(next);
          } else if (action === "Rollback") {
            const next = await api.sandboxRollback();
            updateSafetyUI(next);
          }
          window.location.reload();
        } catch (e) {
          showMessageDialog("处理沙盒事务失败", String(e));
        }
      }
    );
    return;
  }
  window.location.reload();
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
  return `<svg class="tab-type-svg icon-stroke" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4.5 5L7 8L4.5 11M8.5 11H11.5" stroke="currentColor"/><rect x="2" y="2.5" width="12" height="11" rx="2" stroke="currentColor"/></svg>`;
}

function startTabRename(tabId) {
  const target = appState.tabs.find((t) => t.id === tabId);
  if (!target) return;
  editingTabId = tabId;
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
  if (!editingTabId) {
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

    if (editingTabId === tab.id) {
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
        editingTabId = null;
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
        editingTabId = null;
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
      if (editingTabId !== tab.id) switchTab(tab.id);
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
  } else if (activeEl && editingTabId !== appState.activeTabId) {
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
      (nextTab.kind !== "sql" && activeWorkbenchView && !$("workbench-view-host")?.classList.contains("hidden")));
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

  if (editingTabId && editingTabId !== tabId) {
    editingTabId = null;
  }

  if (activeWorkbenchView) {
    activeWorkbenchView.unmount();
    activeWorkbenchView = null;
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
      renderResult(tab.result);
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

    const hooks = getTreeHooks();
    if (tab.kind === "table-data") {
      activeWorkbenchView = new TableDataView();
    } else if (tab.kind === "table-design") {
      activeWorkbenchView = new TableDesignView();
    } else if (tab.kind === "er-diagram") {
      activeWorkbenchView = new ErDiagramView();
    }
    activeWorkbenchView?.mount(host, { tab, hooks });
    triggerTabEnterMotion([host]);
  }
  renderTabs();
  syncDockActiveIndicators();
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

function closeTab(tabId) {
  const idx = appState.tabs.findIndex((t) => t.id === tabId);
  if (idx === -1) return;
  const closing = appState.tabs[idx];
  if (closing) {
    closing.result = null;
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

const EMPTY_TIPS_BANK = [
  {
    kind: "cuesql",
    tag: "CueSQL 技巧",
    html: '按 <span class="kbd-combo"><kbd>Ctrl</kbd>+<kbd>Enter</kbd></span> 智能运行当前语句块，输入表别名后按 <kbd>Tab</kbd> 补全字段，上方中央胶囊会即时汇总提示与反馈。',
  },
  {
    kind: "cuesql",
    tag: "CueSQL 技巧",
    html: '顶栏左侧「正常 / 只读 / 沙盒」一键切换，开启<strong>沙盒模式</strong>后所有增删改均暂存为可随时回滚的草稿，确认无误再点击「提交」。',
  },
  {
    kind: "cuesql",
    tag: "CueSQL 技巧",
    html: '在左侧数据库对象树<strong>双击表名</strong>直接进入可视化表数据视图；<strong>右键表或库</strong>可打开表设计器，也可通过悬浮 Dock 快速开启 ER 关系图与导入导出。',
  },
  {
    kind: "cuesql",
    tag: "快捷布局",
    html: '打开 Dock 或顶栏的<strong>更多功能 (···)</strong>即可一键切换浅色、暗色或护眼滤镜；在设置中心还可切换「底部悬浮 / 右侧悬浮 / 经典顶栏」布局与三档视觉效果。',
  },
  {
    kind: "cuesql",
    tag: "性能体检",
    html: '按 <span class="kbd-combo"><kbd>Ctrl</kbd>+<kbd>E</kbd></span> 一键对当前查询执行 <code>EXPLAIN</code> 性能体检，通俗看懂全表扫描与索引命中。',
  },
  {
    kind: "cuesql",
    tag: "命令面板",
    html: '按 <span class="kbd-combo"><kbd>Ctrl</kbd>+<kbd>K</kbd></span> 打开全局命令面板，支持中文与拼音首字母直达建表、造数、导出、布局切换及主题调整。',
  },
  {
    kind: "cuesql",
    tag: "排版与手册",
    html: '按 <span class="kbd-combo"><kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd></span> 一键格式化杂乱 SQL；按 <kbd>F1</kbd> 打开带避坑指南的离线速查手册。',
  },
  {
    kind: "sql",
    tag: "空值判断",
    html: '判断空值必须用 <code>IS NULL</code> / <code>IS NOT NULL</code>，写成 <code>= NULL</code> 永远查不到任何数据。',
  },
  {
    kind: "sql",
    tag: "外连接过滤",
    html: '使用 <code>LEFT JOIN</code> 时，右表的过滤条件应写在 <code>ON</code> 后面；若写在 <code>WHERE</code> 里会把空值行滤掉导致退化为内连接。',
  },
  {
    kind: "sql",
    tag: "分组筛选",
    html: '<code>WHERE</code> 在分组前过滤单行，<code>HAVING</code> 在 <code>GROUP BY</code> 分组聚合后再筛选汇总结果。',
  },
  {
    kind: "sql",
    tag: "前缀索引",
    html: '模糊查询 <code>LIKE \'张%\'</code> 可命中前缀索引，而左模糊 <code>\'%张%\'</code> 会导致普通索引失效。',
  },
  {
    kind: "sql",
    tag: "删改预演",
    html: '执行 <code>UPDATE</code> 或 <code>DELETE</code> 前，先用相同 <code>WHERE</code> 条件跑一遍 <code>SELECT</code> 确认影响行数。',
  },
  {
    kind: "sql",
    tag: "高精度数值",
    html: '金额或高精数值列优先选用 <code>DECIMAL(12,2)</code>，避免 <code>FLOAT/DOUBLE</code> 带来二进制小数精度误差。',
  },
  {
    kind: "guide",
    tag: "工作台技巧",
    html: '点击标签栏末尾 <code>+</code> 可快速新建查询，双击任意标签名（或右键选择「重命名标签」）可直接原位改名。',
  },
  {
    kind: "guide",
    tag: "护眼与个性",
    html: '在<strong>更多功能 (···)</strong>菜单顶部可随时直点切换浅色、暗色与局部护眼滤镜；在「设置 → 外观与界面」还可自定义全局背景、字体颜色与终端强化效果。',
  },
  {
    kind: "guide",
    tag: "任务栏直达",
    html: '在 Windows 任务栏右键 CueSQL 图标，可直接选择「新建 SQL 查询」「打开设置中心」或快速显示/隐藏工作台窗口。',
  },
  {
    kind: "guide",
    tag: "环境防呆",
    html: '将连接设为「生产环境（红）」默认开启连接即只读保护；若需临时修改，仍可在顶栏三态滑块手动切回正常或沙盒模式。',
  },
  {
    kind: "guide",
    tag: "图钉固定栏",
    html: '点击左侧数据库对象栏右上角图钉图标，可在「悬浮抽屉」与「左侧固定停靠」间零弹跳切换。',
  },
  {
    kind: "guide",
    tag: "沉浸快捷栏",
    html: '底部与右侧悬浮快捷栏在鼠标移开约 3 秒后会柔和淡化降低存在感，靠近或聚焦即刻恢复清晰，可在设置中心自由开关。',
  },
  {
    kind: "guide",
    tag: "智能记忆补全",
    html: '常用字段、表名与函数会自动根据最近使用与频次在输入提示中优先靠前，并带有柔和的「常用」微标。',
  },
  {
    kind: "guide",
    tag: "长文速览",
    html: '表格中遇到长文本或结构化内容时，悬停显示展开按钮（或双击单元格）可弹出圆角速览浮层并一键复制全文。',
  },
];

let currentEmptyTipIndices = [];

function pickRandomEmptyTips(count = 3, exclude = []) {
  const pool = EMPTY_TIPS_BANK.map((_, i) => i).filter((i) => !exclude.includes(i));
  const src = pool.length >= count ? pool : EMPTY_TIPS_BANK.map((_, i) => i);
  const shuffled = [...src].sort(() => Math.random() - 0.5);
  const picked = [];
  const usedTags = new Set();
  for (const idx of shuffled) {
    const tag = EMPTY_TIPS_BANK[idx]?.tag;
    if (tag && usedTags.has(tag)) continue;
    if (tag) usedTags.add(tag);
    picked.push(idx);
    if (picked.length >= count) break;
  }
  if (picked.length < count) {
    for (const idx of shuffled) {
      if (!picked.includes(idx)) picked.push(idx);
      if (picked.length >= count) break;
    }
  }
  return picked;
}

function renderEmptyTipsInto(container, tipIndices) {
  if (!container) return;
  container.innerHTML = tipIndices
    .map((idx) => {
      const tip = EMPTY_TIPS_BANK[idx];
      if (!tip) return "";
      const dotCls = tip.kind === "sql" ? "empty-tip-dot is-sql" : "empty-tip-dot";
      return `<div class="empty-tip-row"><span class="${dotCls}" aria-hidden="true"></span><strong class="empty-tip-title">${escapeHtml(tip.tag)}</strong><span>—</span><span>${tip.html}</span></div>`;
    })
    .join("");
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
    if (!currentEmptyTipIndices.length) {
      currentEmptyTipIndices = pickRandomEmptyTips(3);
    }

    const tipsHeadLabel = appState.activeConnection
      ? '按 <span class="kbd-combo"><kbd>Ctrl</kbd>+<kbd>Enter</kbd></span> 运行 SQL，输入表别名后按 <kbd>Tab</kbd> 补全字段'
      : '实用小贴士 · 按 <span class="kbd-combo"><kbd>Ctrl</kbd>+<kbd>Enter</kbd></span> 运行，按 <kbd>Tab</kbd> 补全';
    const tipsBoxHtml = `
      <div class="empty-tips-box">
        <div class="empty-tips-head">
          <span class="empty-tips-title">${tipsHeadLabel}</span>
          <button id="btn-empty-tips-next" type="button" class="btn btn-ghost empty-tips-refresh">换一批</button>
        </div>
        <div id="empty-tips-list" class="empty-tips-list"></div>
      </div>`;

    if (!appState.activeConnection) {
      emptyMsgEl.innerHTML = `
        <div class="empty-hero-row">
          <span class="empty-cat-tray">${SVG_EMPTY_CAT}</span>
          <div>尚未连接 MySQL 数据库，请先新建或选择一个连接后开始查询。</div>
        </div>
        <div class="empty-actions">
          <button id="btn-empty-connect" type="button" class="btn btn-sm btn-primary">新建 / 选择连接</button>
          <button id="btn-empty-env-check" type="button" class="btn btn-sm btn-ghost">环境与端口自检 (F5)</button>
        </div>
        ${tipsBoxHtml}`;
      $("btn-empty-connect")?.addEventListener("click", openConnectionsDialog);
      $("btn-empty-env-check")?.addEventListener("click", handleEnvCheck);
    } else {
      emptyMsgEl.innerHTML = tipsBoxHtml;
    }

    const tipsListEl = $("empty-tips-list");
    renderEmptyTipsInto(tipsListEl, currentEmptyTipIndices);
    $("btn-empty-tips-next")?.addEventListener("click", () => {
      currentEmptyTipIndices = pickRandomEmptyTips(3, currentEmptyTipIndices);
      const listEl = $("empty-tips-list");
      renderEmptyTipsInto(listEl, currentEmptyTipIndices);
      runMotion(
        "tips:swap",
        listEl,
        [
          { opacity: 0, transform: "translate3d(0, 4px, 0)" },
          { opacity: 1, transform: "translate3d(0, 0, 0)" },
        ],
        { duration: 220 }
      );
    });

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
    truncChip.title = "点击打开整表 / 整库全量导出向导";
    truncChip.setAttribute("role", "button");
    truncChip.tabIndex = 0;
    truncChip.classList.remove("hidden");
    $("btn-result-export-full")?.classList.remove("hidden");
  } else {
    truncChip.classList.add("hidden");
    $("btn-result-export-full")?.classList.add("hidden");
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
  resultVirtualState.rows = displayRows;
  resultVirtualState.columns = result.columns || [];
  resultVirtualState.startIdx = -1;
  resultVirtualState.endIdx = -1;
  resultVirtualState.measured = false;
  ensureResultTableDelegation();
  wrapEl.scrollTop = 0;
  renderResultVirtualWindow(true, frag);
}

var resultVirtualState = {
  rows: [],
  columns: [],
  rowHeight: 29,
  startIdx: -1,
  endIdx: -1,
  measured: false,
  bound: false,
};

function ensureResultTableDelegation() {
  if (resultVirtualState.bound) return;
  resultVirtualState.bound = true;
  const wrapEl = $("result-table-wrap");
  const tbody = $("result-tbody");
  if (wrapEl) {
    const onScroll = createRafThrottled(() => renderResultVirtualWindow(false));
    wrapEl.addEventListener("scroll", onScroll, { passive: true });
  }
  if (tbody) {
    const openCellFromTd = (td) => {
      if (!td) return;
      const tr = td.closest("tr[data-row-idx]");
      if (!tr) return;
      const rowIdx = Number(tr.dataset.rowIdx);
      const colIdx = Number(td.dataset.colIdx);
      const cell = resultVirtualState.rows[rowIdx]?.[colIdx];
      if (!cell) return;
      const colName = resultVirtualState.columns[colIdx]?.name || "单元格";
      const valStr = cell.kind === "null" ? "NULL" : String(cell.value ?? "");
      openCellPeekPopover({
        title: `${colName}（内容速览）`,
        text: valStr,
        anchorEl: td,
      });
    };
    tbody.addEventListener("click", (ev) => {
      const btn = ev.target instanceof Element ? ev.target.closest(".cell-peek-trigger") : null;
      if (!btn) return;
      ev.stopPropagation();
      openCellFromTd(btn.closest("td"));
    });
    tbody.addEventListener("dblclick", (ev) => {
      const td = ev.target instanceof Element ? ev.target.closest("td[data-col-idx]") : null;
      if (td) openCellFromTd(td);
    });
  }
}

function buildResultRowElement(row, rowIdx) {
  const tr = document.createElement("tr");
  tr.dataset.rowIdx = String(rowIdx);
  row.forEach((cell, colIdx) => {
    const td = document.createElement("td");
    td.dataset.colIdx = String(colIdx);
    const valStr = cell.kind === "null" ? "NULL" : String(cell.value ?? "");
    const needsPeek =
      cell.kind !== "null" &&
      cell.kind !== "blob" &&
      (valStr.length > 48 || valStr.includes("\n") || valStr.startsWith("{") || valStr.startsWith("["));

    if (cell.kind === "null") {
      td.innerHTML = `<span class="cell-null">NULL</span>`;
    } else if (cell.kind === "blob") {
      td.innerHTML = `<span class="cell-blob">${escapeHtml(cell.value)}</span>`;
    } else if (cell.value === "") {
      td.innerHTML = `<span class="cell-empty-str">""</span>`;
      td.title = "空字符串（双击查看）";
    } else {
      td.textContent = cell.value;
      td.title = `${cell.value}\n（双击速览完整内容）`;
    }

    if (needsPeek) {
      td.classList.add("cell-has-peek");
      const peekBtn = document.createElement("button");
      peekBtn.type = "button";
      peekBtn.className = "cell-peek-trigger";
      peekBtn.title = "展开速览全文";
      peekBtn.setAttribute("aria-label", "展开速览全文");
      peekBtn.textContent = "⤢";
      td.appendChild(peekBtn);
    }
    tr.appendChild(td);
  });
  return tr;
}

function renderResultVirtualWindow(force = false, fragReuse = null) {
  const wrapEl = $("result-table-wrap");
  const tbody = $("result-tbody");
  if (!wrapEl || !tbody) return;
  const rows = resultVirtualState.rows;
  const total = rows.length;
  const colCount = Math.max(1, resultVirtualState.columns.length);

  if (total <= 60) {
    if (!force) return;
    resultVirtualState.startIdx = 0;
    resultVirtualState.endIdx = total;
    const frag = fragReuse || document.createDocumentFragment();
    for (let i = 0; i < total; i++) {
      frag.appendChild(buildResultRowElement(rows[i], i));
    }
    tbody.innerHTML = "";
    tbody.appendChild(frag);
    return;
  }

  const rowH = resultVirtualState.rowHeight || 29;
  const viewH = wrapEl.clientHeight || 360;
  const scrollTop = wrapEl.scrollTop || 0;
  const overscan = 12;
  const startIdx = Math.max(0, Math.floor(scrollTop / rowH) - overscan);
  const visibleCount = Math.max(12, Math.ceil(viewH / rowH));
  const endIdx = Math.min(total, startIdx + visibleCount + overscan * 2);

  if (!force && startIdx === resultVirtualState.startIdx && endIdx === resultVirtualState.endIdx) {
    return;
  }
  resultVirtualState.startIdx = startIdx;
  resultVirtualState.endIdx = endIdx;

  const frag = fragReuse || document.createDocumentFragment();
  if (startIdx > 0) {
    const topSpacer = document.createElement("tr");
    topSpacer.className = "vr-spacer";
    topSpacer.innerHTML = `<td colspan="${colCount}" style="height:${startIdx * rowH}px;padding:0;border:0"></td>`;
    frag.appendChild(topSpacer);
  }
  for (let i = startIdx; i < endIdx; i++) {
    frag.appendChild(buildResultRowElement(rows[i], i));
  }
  if (endIdx < total) {
    const botSpacer = document.createElement("tr");
    botSpacer.className = "vr-spacer";
    botSpacer.innerHTML = `<td colspan="${colCount}" style="height:${(total - endIdx) * rowH}px;padding:0;border:0"></td>`;
    frag.appendChild(botSpacer);
  }
  tbody.innerHTML = "";
  tbody.appendChild(frag);

  if (!resultVirtualState.measured) {
    const sample = tbody.querySelector("tr[data-row-idx]");
    const measuredH = sample?.getBoundingClientRect().height || 0;
    if (measuredH >= 20 && measuredH <= 80) {
      resultVirtualState.rowHeight = Math.round(measuredH);
      resultVirtualState.measured = true;
    }
  }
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

async function copyResultAs(format) {
  const tab = getActiveTab();
  const result = tab?.result;
  if (!result || result.kind !== "rows") return;

  const cols = result.columns;
  const rows = getProcessedRows(tab);
  const output = formatRowsAs(format, cols, rows, {
    database: appState.activeConnection?.database || null,
    table: "table_name",
  });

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
    const dlgEx = $("dlg-explain");
    dlgEx.showModal();
    runMotion("result:explain-in", dlgEx, [{ opacity: 0 }, { opacity: 1 }], { duration: 220 });
  } catch (e) {
    showMessageDialog("EXPLAIN 体检失败", String(e));
  }
}

async function openSqlPlainDialog({ requireSelection = false } = {}) {
  const selected = getSelectedText();
  if (requireSelection && !selected.trim()) {
    showFluentToast("请先在编辑器中选中一段 SQL，再用大白话拆解执行顺序", "warn");
    focusEditor();
    return;
  }
  const target = selected.trim()
    ? { sql: selected }
    : getSelectedOrCurrentSqlTarget();
  if (!target.sql) {
    showFluentToast("请先选中或输入一条 SELECT 查询，再拆解执行顺序", "warn");
    focusEditor();
    return;
  }
  try {
    const report = await api.analyzeSqlPlain(target.sql);
    $("plain-summary").textContent = report.summary || "";
    const stepsEl = $("plain-steps");
    const warnEl = $("plain-warnings");
    stepsEl.innerHTML = (report.steps || [])
      .map(
        (step, idx) => `
        <div class="plain-step">
          <span class="plain-step-index">${idx + 1}</span>
          <div>
            <div class="plain-step-title">${escapeHtml(step.title)}</div>
            <div class="plain-step-detail">${escapeHtml(step.detail)}</div>
          </div>
        </div>`
      )
      .join("");
    warnEl.innerHTML = (report.warnings || [])
      .map(
        (w) => `
        <div class="plain-warning">
          <strong>${escapeHtml(w.title)}</strong><br />
          ${escapeHtml(w.detail)}<br />
          <span>建议：${escapeHtml(w.suggestion)}</span>
        </div>`
      )
      .join("");
    $("dlg-sql-plain").showModal();
    runMotion("plain:dialog", $("dlg-sql-plain"), [{ opacity: 0 }, { opacity: 1 }], { duration: 220 });
  } catch (e) {
    showMessageDialog("SQL 拆解失败", String(e));
  }
}

const SQL_MISTAKE_STORAGE_KEY = "cuesql.sql-mistakes.v1";
let summaryActiveTab = "commands";
let mistakesClearArmed = false;
let mistakesClearTimer = null;

function loadSqlMistakes() {
  try {
    const raw = localStorage.getItem(SQL_MISTAKE_STORAGE_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function saveSqlMistakes(list) {
  try {
    localStorage.setItem(SQL_MISTAKE_STORAGE_KEY, JSON.stringify(list.slice(0, 30)));
  } catch {}
}

function categorizeSqlMistake(diag) {
  const code = Number(diag?.code || 0);
  const text = `${diag?.title || ""} ${diag?.explanation || ""}`;
  if ([1055, 1140].includes(code) || /only_full_group_by|分组|GROUP BY/i.test(text)) {
    return "分组与聚合列冲突";
  }
  if ([1062, 1169, 1451, 1452, 1216, 1217, 1215].includes(code) || /外键|唯一|约束|foreign|duplicate/i.test(text)) {
    return "外键 / 唯一约束冲突";
  }
  if (code === 1054 || /Unknown column|字段.*不存在|列.*不存在/i.test(text)) {
    return "字段不存在";
  }
  if (code === 1146 || /table.*doesn't exist|表.*不存在/i.test(text)) {
    return "表不存在";
  }
  if (code === 1064 || /syntax|语法/i.test(text)) {
    return "SQL 语法错误";
  }
  if ([1045, 1049, 2003, 2005, 2013].includes(code)) {
    return "连接与权限问题";
  }
  return "其他执行错误";
}

function recordSqlMistake(sql, diag = {}) {
  const text = String(sql || "").trim();
  if (!text) return;
  const category = categorizeSqlMistake(diag);
  const key = `${category}:${diag.code || diag.title || "unknown"}`;
  const now = Date.now();
  const list = loadSqlMistakes();
  let item = list.find((m) => m.key === key);
  if (!item) {
    item = {
      key,
      category,
      code: diag.code ? String(diag.code) : "",
      title: diag.title || category,
      count: 0,
      lastAt: now,
      sqlPreview: text.length > 260 ? `${text.slice(0, 260)}…` : text,
      reason: diag.explanation || "数据库返回了执行错误。",
      fix: diag.fixedSql || diag.suggestion || "根据提示修正列名、表名、分组列或约束条件后重试。",
      samples: [],
    };
    list.unshift(item);
  }
  item.count += 1;
  item.lastAt = now;
  item.title = diag.title || item.title;
  item.reason = diag.explanation || item.reason;
  item.fix = diag.fixedSql || diag.suggestion || item.fix;
  item.sqlPreview = text.length > 260 ? `${text.slice(0, 260)}…` : text;
  item.samples = [text.slice(0, 160), ...(item.samples || []).filter((s) => s !== text.slice(0, 160))].slice(0, 3);
  saveSqlMistakes(list);
}

function formatMistakeTime(ts) {
  try {
    return new Date(ts).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return "";
  }
}

function renderMistakeBook() {
  const list = loadSqlMistakes();
  const stats = $("mistakes-stats-line");
  const cards = $("mistakes-cards");
  const clearBtn = $("btn-mistakes-clear");
  if (!stats || !cards) return;
  const totalCount = list.reduce((sum, m) => sum + Number(m.count || 0), 0);
  stats.textContent = list.length
    ? `已记录 ${list.length} 类高频错误，累计 ${totalCount} 次失败。按错误类型归类，点击清空可重新开始复盘。`
    : "还没有错题记录。执行失败的 SQL 会自动归类到这里，方便对照原因与正确写法。";
  cards.innerHTML = "";
  list.forEach((m) => {
    const card = document.createElement("div");
    card.className = "mistake-card";
    card.innerHTML = `
      <div class="mistake-head">
        <span class="mistake-freq">${Number(m.count || 0)} 次</span>
        <span>${escapeHtml(m.category)}</span>
        ${m.code ? `<span class="muted">错误码 ${escapeHtml(m.code)}</span>` : ""}
        <span class="muted">最近：${escapeHtml(formatMistakeTime(m.lastAt))}</span>
      </div>
      <pre class="mistake-sql">${escapeHtml(m.sqlPreview || "")}</pre>
      <div class="mistake-reason">原因：${escapeHtml(m.reason || "")}</div>
      <div class="mistake-fix">正确写法 / 建议：${escapeHtml(m.fix || "")}</div>
    `;
    cards.appendChild(card);
  });
  if (clearBtn) clearBtn.disabled = list.length === 0;
}

function switchSummaryTab(tab) {
  summaryActiveTab = tab === "mistakes" ? "mistakes" : "commands";
  const dlg = $("dlg-learning-summary");
  const apply = () => {
    document.querySelectorAll("#summary-tabs [data-summary-tab]").forEach((btn) => {
      const active = btn.dataset.summaryTab === summaryActiveTab;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    $("summary-commands-view")?.classList.toggle("hidden", summaryActiveTab !== "commands");
    $("summary-mistakes-view")?.classList.toggle("hidden", summaryActiveTab !== "mistakes");
    $("btn-summary-export")?.classList.toggle("hidden", summaryActiveTab !== "commands");
    if (summaryActiveTab === "mistakes") renderMistakeBook();
  };
  if (dlg?.open) animateModalHeight(dlg, apply);
  else apply();
}

async function openSandboxDiffDialog({ confirmMode = false } = {}) {
  const dlg = $("dlg-sandbox-diff");
  if (!dlg) return;
  $("sandbox-diff-title").textContent = confirmMode ? "提交前确认：本次沙盒变更" : "沙盒变更前后对比";
  $("sandbox-diff-badge").textContent = confirmMode ? "提交前核对" : "未提交";
  $("btn-sandbox-diff-commit").classList.toggle(
    "hidden",
    !confirmMode || !appState.safetyState?.hasUncommitted
  );
  $("sandbox-diff-summary").textContent = "正在整理本次事务的修改前后数据...";
  $("sandbox-diff-list").innerHTML = "";
  if (!dlg.open) dlg.showModal();
  await refreshSandboxDiff();
}

async function refreshSandboxDiff() {
  const listEl = $("sandbox-diff-list");
  const summaryEl = $("sandbox-diff-summary");
  if (!listEl || !summaryEl) return;
  try {
    const changes = await api.getSandboxChanges();
    const totalRows = (changes || []).reduce((sum, c) => sum + (c.rows?.length || 0), 0);
    if (!changes || changes.length === 0) {
      summaryEl.textContent = appState.safetyState?.hasUncommitted
        ? "本次沙盒事务已暂存改动，但暂未采集到可逐字段对比的行数据；可先回滚或继续修改后再查看。"
        : "当前沙盒事务没有未提交改动。";
      listEl.innerHTML = `<div class="diff-empty">暂无可以展示的变更对比</div>`;
      return;
    }
    summaryEl.textContent = `本次沙盒事务共 ${changes.length} 条写操作，采集到 ${totalRows} 行前后对比。绿色为新增行，黄色为修改字段，红色为删除行。`;
    listEl.innerHTML = changes
      .map((change) => {
        const kindLabel =
          change.kind === "insert" ? "新增行" : change.kind === "delete" ? "删除行" : "修改行";
        const rowsHtml = (change.rows || [])
          .map((row) => {
            const cells = (row.cells || [])
              .filter((c) => c.changed || change.kind !== "update")
              .map(
                (c) => `
              <div class="diff-row">
                <span class="diff-col">${escapeHtml(c.column)}</span>
                <span class="diff-before">${escapeHtml(c.before || "—")}</span>
                <span class="diff-after ${c.changed ? "is-changed" : ""}">${escapeHtml(c.after || "—")}</span>
              </div>`
              )
              .join("");
            return cells || `<div class="diff-row"><span class="diff-col">整行</span><span class="diff-before">—</span><span class="diff-after">无字段变化</span></div>`;
          })
          .join("");
        return `
          <div class="diff-change">
            <div class="diff-change-head">
              <span class="diff-kind is-${change.kind}">${kindLabel}</span>
              <span>${escapeHtml(change.table || "数据表")}</span>
              <span class="text-xs text-muted">${escapeHtml(change.sqlPreview || "")}</span>
            </div>
            <div class="diff-rows">${
              rowsHtml ||
              `<div class="diff-empty">${escapeHtml(change.message || "没有采集到逐行差异")}</div>`
            }</div>
            ${change.message && change.rows?.length ? `<div class="diff-empty">${escapeHtml(change.message)}</div>` : ""}
          </div>`;
      })
      .join("");
  } catch (e) {
    summaryEl.textContent = "读取变更对比失败。";
    listEl.innerHTML = `<div class="diff-empty">${escapeHtml(String(e))}</div>`;
  }
}

async function commitSandboxFromDiff() {
  try {
    const next = await api.sandboxCommit();
    updateSafetyUI(next);
    $("dlg-sandbox-diff").close();
    setStatus("沙盒事务已提交 (COMMIT)");
    showFluentToast("本次沙盒更改已提交，事务对比记录已清空", "success");
  } catch (e) {
    showMessageDialog("提交失败", String(e));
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
    renderMistakeBook();
    switchSummaryTab(summaryActiveTab);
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
  if (wrap.children.length === CHEATSHEET_CATEGORIES.length) {
    wrap.querySelectorAll(".help-cat-btn").forEach((btn) => {
      const active = btn.dataset.catId === helpActiveCategory;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    return;
  }
  wrap.innerHTML = "";
  for (const cat of CHEATSHEET_CATEGORIES) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.catId = cat.id;
    const isActive = cat.id === helpActiveCategory;
    btn.className = "help-cat-btn" + (isActive ? " active" : "");
    btn.setAttribute("aria-selected", isActive ? "true" : "false");
    btn.textContent = cat.label;
    btn.addEventListener("click", () => {
      if (helpActiveCategory === cat.id) return;
      helpActiveCategory = cat.id;
      animateModalHeight($("dlg-help"), () => {
        renderHelpCategories();
        renderHelpCards();
      });
    });
    wrap.appendChild(btn);
  }
}

function renderHelpCards(force = false) {
  const input = $("help-search-input");
  const clearBtn = $("btn-help-clear");
  const countEl = $("help-count");
  const grid = $("help-cards");
  if (!input || !grid) return;

  const query = input.value || "";
  const nextKey = `${helpActiveCategory}::${query.trim()}`;
  if (!force && nextKey === helpLastRenderKey) {
    return;
  }
  helpLastRenderKey = nextKey;

  if (clearBtn) clearBtn.classList.toggle("hidden", query.trim().length === 0);

  const items = filterCheatsheet(query, helpActiveCategory);
  if (countEl) {
    countEl.textContent = query.trim() || helpActiveCategory !== "all"
      ? `匹配 ${items.length} 条`
      : `共 ${items.length} 条`;
  }

  grid.scrollTop = 0;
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

    if (item.pitfall) {
      const pitfallEl = document.createElement("p");
      pitfallEl.className = "help-card-pitfall";
      pitfallEl.innerHTML = highlightMatches(item.pitfall, query);
      card.appendChild(pitfallEl);
    }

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
  cancelModalMotion($("dlg-help"));
  helpLastRenderKey = null;
  renderHelpCategories();
  renderHelpCards(true);
  $("dlg-help").showModal();
  syncDockActiveIndicators();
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
  const sqlPath = paths.find((p) => /\.sql$/i.test(p));
  if (sqlPath) {
    openSqlImportDialog(sqlPath);
    return;
  }
  const csvPath = paths.find((p) => /\.csv$/i.test(p));
  if (!csvPath) {
    setStatus("仅支持拖拽 .sql 脚本或 .csv 文件导入");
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

    syncCustomSelectsIn($("dlg-csv-import"));
    $("dlg-csv-import").showModal();
    setStatus("CSV 编码与列类型预览已就绪");
  } catch (e) {
    showMessageDialog("CSV 导入预检被拦截或失败", String(e));
  }
}

/* ==================== 全局命令面板 (Ctrl+K) ==================== */
function resolvePaletteContextTarget() {
  const tab = getActiveTab();
  let database = tab?.meta?.database || null;
  let table = tab?.meta?.table || null;

  if (!database && selectedTreeKey) {
    if (selectedTreeKey.startsWith("db:")) {
      database = selectedTreeKey.slice(3);
    } else if (selectedTreeKey.startsWith("tbl:")) {
      const rest = selectedTreeKey.slice(4);
      const dot = rest.indexOf(".");
      if (dot > 0) {
        database = rest.slice(0, dot);
        table = rest.slice(dot + 1);
      }
    } else if (selectedTreeKey.startsWith("col:")) {
      const parts = selectedTreeKey.slice(4).split(".");
      if (parts.length >= 2) {
        database = parts[0];
        table = parts[1];
      }
    }
  }

  if (!database) {
    database = appState.activeConnection?.database || appState.metadata?.databases?.[0] || null;
  }
  if (!table && database) {
    const tbls = appState.metadata?.tables?.[database];
    if (Array.isArray(tbls) && tbls.length === 1) {
      table = tbls[0];
    }
  }
  return { database, table };
}

function getPaletteActions() {
  const { database, table } = resolvePaletteContextTarget();
  return [
    {
      label: "新建数据表（可视化表设计器）",
      hint: "New Table",
      keywords: "新建表 创建表 建表 设计器 new table xjb cjb",
      run: () => {
        if (!appState.activeConnection || !database) {
          showFluentToast("请先连接数据库并选择目标库", "warn");
          return;
        }
        openTableDesignTab(database, "new_table", true);
      },
    },
    {
      label: table ? `打开表数据视图：${database}.${table}` : "打开当前表数据视图",
      hint: "Table Data",
      keywords: "打开表 表数据 浏览 编辑 网格 table data dkbsj",
      run: () => {
        if (!appState.activeConnection || !database || !table) {
          showFluentToast("请先在左侧对象树中选中一张数据表", "warn");
          return;
        }
        openTableDataTab(database, table);
      },
    },
    {
      label: table ? `设计当前表结构：${database}.${table}` : "设计当前表结构",
      hint: "Table Design",
      keywords: "设计表 修改表结构 字段 索引 design table sjb bjg",
      run: () => {
        if (!appState.activeConnection || !database || !table) {
          showFluentToast("请先在左侧对象树中选中一张数据表", "warn");
          return;
        }
        openTableDesignTab(database, table, false);
      },
    },
    {
      label: database ? `打开数据库 ER 关系图：${database}` : "打开数据库 ER 关系图",
      hint: "ER Diagram",
      keywords: "er 关系图 实体关系 外键 拓扑 diagram gx",
      run: () => {
        if (!appState.activeConnection || !database) {
          showFluentToast("请先连接数据库并选择要查看的库", "warn");
          return;
        }
        openErDiagramTab(database, table || null);
      },
    },
    {
      label: table ? `生成测试数据：${database}.${table}` : "生成模拟测试数据",
      hint: "Test Data",
      keywords: "生成测试数据 造数 填充 批量插入 test data scsj cssj",
      run: () => {
        if (!appState.activeConnection || !database || !table) {
          showFluentToast("请先在左侧对象树中选中一张数据表", "warn");
          return;
        }
        openMockDataDialog(database, table);
      },
    },
    {
      label: "多格式导出（CSV / JSON / SQL / Markdown）",
      hint: "Export",
      keywords: "导出 结果集 csv json sql markdown export dc dcsj",
      run: () => {
        const tab = getActiveTab();
        if (tab?.kind === "table-data" && activeWorkbenchView?.exportCurrentView) {
          activeWorkbenchView.exportCurrentView();
          return;
        }
        const res = tab?.result;
        if (!res || res.kind !== "rows") {
          showFluentToast("请先在当前标签执行查询或打开表数据视图后再导出", "warn");
          return;
        }
        openExportDataDialog({
          database: appState.activeConnection?.database || null,
          table: null,
          columns: res.columns,
          rows: getProcessedRows(tab),
          formatter: formatRowsAs,
        });
      },
    },
    {
      label: "流式导入 .sql 脚本",
      hint: "SQL Import",
      keywords: "导入 sql 脚本 执行文件 delimiter drsql",
      run: () => openSqlImportDialog("", database || null),
    },
    {
      label: "导入 CSV 自动建表",
      hint: "CSV Import",
      keywords: "导入 csv 建表 表格 drcsv",
      run: async () => {
        const csvPath = await api.pickLocalFile("选择要导入建表的 CSV 文件", "CSV 文件", ["csv"]).catch(() => null);
        if (csvPath) await handleDroppedFiles([csvPath]);
      },
    },
    {
      label: "刷新数据库对象树",
      hint: "Refresh Tree",
      keywords: "刷新对象树 刷新元数据 库表 refresh metadata sxs sxdxs",
      run: refreshSchemaMetadata,
    },
    {
      label: "全部折叠数据库对象节点",
      hint: "Collapse Tree",
      keywords: "折叠全部 收起对象树 collapse tree zd qbzd",
      run: () => {
        expandedDbs.clear();
        expandedTables.clear();
        renderSchemaTree();
      },
    },
    {
      label: "刷新应用界面",
      hint: "Ctrl+Shift+R",
      keywords: "刷新应用 刷新界面 重新加载 reload refresh sxyy sxjm",
      run: handleRefreshApp,
    },
    { label: "切换到：正常模式", hint: "立即生效", keywords: "正常模式 切换模式 normal zcms", run: () => handleModeSwitch("Normal") },
    { label: "切换到：只读模式", hint: "仅放行查询", keywords: "只读模式 切换模式 readonly zdms", run: () => handleModeSwitch("ReadOnly") },
    { label: "切换到：沙盒模式", hint: "暂存改动可回滚", keywords: "沙盒模式 切换模式 事务 sandbox shms", run: () => handleModeSwitch("Sandbox") },
    { label: "新建 SQL 查询标签页", hint: "Ctrl+N", keywords: "新建标签 查询 new tab xjbq", run: () => addNewTab() },
    {
      label: "重命名当前标签",
      hint: "双击标签",
      keywords: "重命名 标签 改名 rename tab cmmbq",
      run: () => {
        const cur = getActiveTab();
        if (cur) startTabRename(cur.id);
      },
    },
    { label: "打开 SQL 执行历史", hint: "Ctrl+O", keywords: "历史记录 查询历史 history lsjl", run: openHistoryDialog },
    { label: "EXPLAIN 性能体检", hint: "Ctrl+E", keywords: "explain 性能 体检 执行计划 xntj", run: handleExplainSql },
    { label: "SQL 一键格式化", hint: "Ctrl+Shift+F", keywords: "格式化 美化 format gsh", run: handleFormatSql },
    { label: "SQL 命令与语法离线手册", hint: "F1", keywords: "命令手册 语法速查 帮助 cheatsheet help mlsc yfsc", run: openHelpDialog },
    { label: "高频 SQL 命令学习总结", hint: "Ctrl+L", keywords: "学习总结 高频命令 summary xxzj", run: () => openLearningSummaryDialog(false) },
    { label: "连接管理 / 切换数据库", hint: "Connections", keywords: "连接管理 切换数据库 新建连接 connections ljgl", run: openConnectionsDialog },
    { label: "环境与本地 3306 端口自检", hint: "F5", keywords: "环境自检 端口检测 3306 env hizj", run: handleEnvCheck },
    { label: "打开设置中心", hint: "Ctrl+,", keywords: "设置中心 偏好 settings szzx", run: () => openSettingsDialog() },
    {
      label: "自定义背景与终端样式",
      hint: "外观定制",
      keywords: "背景 纯色 渐变 图片 字体颜色 终端 磨砂 background terminal zdybj zdsy",
      run: () => openSettingsDialog("appearance"),
    },
    { label: "存储空间管理", hint: "Storage", keywords: "存储空间管理 存储 空间 清理 缓存 数据 storage space clean ccgl qlhc", run: () => openSettingsDialog("storage") },
    { label: "打开本地数据目录", hint: "Data Dir", keywords: "打开本地数据目录 数据目录 文件夹 data folder dksjml", run: () => api.openDataDir().catch((e) => showFluentToast(String(e), "warn")) },
    { label: "一键切换暗黑 / 当前偏好主题", hint: "Theme", keywords: "切换主题 暗黑 浅色 配色 theme qhzt", run: toggleDarkPreferredTheme },
    {
      label: "切换护眼模式（局部暖色滤镜）",
      hint: "Eye Care",
      keywords: "护眼模式 暖色 滤镜 低蓝光 eye care hyms",
      run: toggleEyeCareMode,
    },
    {
      label: "切换视觉性能：简洁极速",
      hint: "Eco",
      keywords: "性能 简洁极速 省电 纯实色 eco xndw jjjs",
      run: () => setPerfTierAndSave("eco"),
    },
    {
      label: "切换视觉性能：均衡细腻",
      hint: "Balanced",
      keywords: "性能 均衡细腻 默认 balanced xndw jhxn",
      run: () => setPerfTierAndSave("balanced"),
    },
    {
      label: "切换视觉性能：液态玻璃",
      hint: "Liquid",
      keywords: "性能 液态玻璃 悬浮岛 磨砂 liquid glass xndw ytbl",
      run: () => setPerfTierAndSave("liquid"),
    },
    {
      label: "切换快捷栏布局：底部悬浮",
      hint: "Bottom Dock",
      keywords: "dock 底部悬浮 快捷栏 布局 bottom dbxf",
      run: () => setDockPositionAndSave("bottom"),
    },
    {
      label: "切换快捷栏布局：右侧垂直悬浮",
      hint: "Right Dock",
      keywords: "dock 右侧悬浮 垂直 快捷栏 布局 right ycxf",
      run: () => setDockPositionAndSave("right"),
    },
    {
      label: "切换快捷栏布局：经典顶栏",
      hint: "Top Bar",
      keywords: "dock 经典顶栏 顶部工具栏 布局 top jddl",
      run: () => setDockPositionAndSave("top"),
    },
    { label: "收起 / 展开左侧对象栏", hint: "Ctrl+B", keywords: "折叠侧边栏 收起 展开 隐藏侧栏 sidebar zdcl sqzk", run: toggleSidebarVisibility },
    {
      label: "切换 Dock 空闲柔和淡化",
      hint: "悬浮栏防干扰",
      keywords: "dock 淡化 空闲 隐身 快捷栏 fade xsdh",
      run: () => {
        const nextVal = appState.settings?.appearance?.dock_idle_fade === false;
        return updateAppearanceAndPersist(
          (ap) => {
            ap.dock_idle_fade = nextVal;
          },
          () => (nextVal ? "已开启 Dock 空闲柔和淡化" : "已关闭 Dock 空闲柔和淡化")
        );
      },
    },
    {
      label: "切换智能记忆常用补全",
      hint: "智能推荐",
      keywords: "智能补全 常用 记忆 习惯 推荐 tab completion znbq",
      run: async () => {
        if (!appState.settings) return;
        const next = JSON.parse(JSON.stringify(appState.settings));
        next.editor = next.editor || {};
        const nextVal = next.editor.smart_completion_habits === false;
        next.editor.smart_completion_habits = nextVal;
        const saved = await api.updateSettings(next);
        appState.settings = saved;
        if (!nextVal) {
          updateCompletionHabits(null, false);
        } else {
          const snap = await api.getCompletionHabits().catch(() => null);
          updateCompletionHabits(snap, true);
        }
        setStatus(nextVal ? "已开启智能记忆常用补全" : "已关闭智能记忆常用补全");
      },
    },
    {
      label: "清空补全习惯",
      hint: "重置推荐排序",
      keywords: "清空 重置 补全 习惯 常用 qkbqxg",
      run: async () => {
        await api.clearCompletionHabits();
        updateCompletionHabits(null, appState.settings?.editor?.smart_completion_habits !== false);
        showFluentToast("已清空补全习惯，已恢复默认排序", "success");
        setStatus("已清空补全习惯");
      },
    },
    {
      label: "信息密度：紧凑模式",
      hint: "Compact",
      keywords: "信息密度 紧凑 行高 表格 density compact xxmd jc",
      run: () =>
        updateAppearanceAndPersist(
          (ap) => {
            ap.density = "compact";
          },
          () => "已切换为紧凑信息密度"
        ),
    },
    {
      label: "信息密度：舒适模式",
      hint: "Comfortable",
      keywords: "信息密度 舒适 默认 行高 density comfortable xxmd ss",
      run: () =>
        updateAppearanceAndPersist(
          (ap) => {
            ap.density = "comfortable";
          },
          () => "已切换为舒适信息密度"
        ),
    },
    {
      label: "信息密度：宽松模式",
      hint: "Spacious",
      keywords: "信息密度 宽松 大行距 density spacious xxmd ks",
      run: () =>
        updateAppearanceAndPersist(
          (ap) => {
            ap.density = "spacious";
          },
          () => "已切换为宽松信息密度"
        ),
    },
    {
      label: "切换表格交替行底纹（斑马纹）",
      hint: "Stripes",
      keywords: "交替行底纹 斑马纹 表格 对比 zebra stripes bzm jthdw",
      run: () => {
        const nextVal = appState.settings?.appearance?.table_zebra_stripes === false;
        return updateAppearanceAndPersist(
          (ap) => {
            ap.table_zebra_stripes = nextVal;
          },
          () => (nextVal ? "已开启表格交替行底纹" : "已关闭表格交替行底纹")
        );
      },
    },
    ...Object.entries(APPEARANCE_RECIPES).map(([key, info]) => ({
      label: `应用外观配方：${info.label}`,
      hint: "一键配置",
      keywords: `外观配方 风格 预设 ${info.label} ${key} wgpf`,
      run: () =>
        applyAppearanceRecipe(key, { save: true }).then(() =>
          setStatus(`已应用外观配方：${info.label}`)
        ),
    })),
    { label: "界面重置为 100% 缩放", hint: "Ctrl+0", keywords: "缩放 放大 缩小 重置 zoom sf", run: () => adjustUiScale(0, true) },
    { label: "新手教程（5 页产品引导）", hint: "Onboarding", keywords: "新手教程 引导 入门 tutorial xsjc", run: () => openOnboardingDialog(0) },
    { label: "意见反馈（Bug / 建议 / 咨询）", hint: "Feedback", keywords: "意见反馈 反馈 bug 建议 咨询 feedback yjfk fk", run: () => openFeedbackDialog() },
    { label: "检查软件更新", hint: "Update", keywords: "检查更新 更新 软件更新 检查版本 update jcgx gx", run: () => checkForUpdatesInteractive() },
  ];
}

function renderPaletteList(query, force = false) {
  const q = query.trim().toLowerCase();
  if (!force && $("dlg-command-palette")?.open && q === paletteLastRenderKey) {
    return;
  }
  paletteLastRenderKey = q;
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
  renderPaletteList("", true);
  $("dlg-command-palette").showModal();
  syncDockActiveIndicators();
  $("palette-input").focus();
}

function closeCommandPalette() {
  $("palette-input").value = "";
  const dlg = $("dlg-command-palette");
  if (dlg?.open) dlg.close();
}

/* 高频外观/模式切换的持久化：300ms 防抖 + 最新值覆盖（Latest-Wins），消除高频写盘 I/O 阻塞 */
let settingsPersistTimer = null;
let settingsPersistPending = null;
let settingsPersistBusy = false;
let settingsPersistGen = 0;

function persistSettingsLatestWins(nextSettings) {
  settingsPersistPending = nextSettings;
  settingsPersistGen += 1;
  if (settingsPersistTimer) clearTimeout(settingsPersistTimer);
  settingsPersistTimer = setTimeout(flushSettingsPersist, 300);
}

async function flushSettingsPersist() {
  if (settingsPersistTimer) {
    clearTimeout(settingsPersistTimer);
    settingsPersistTimer = null;
  }
  if (settingsPersistBusy || !settingsPersistPending) return;
  const payload = settingsPersistPending;
  const gen = settingsPersistGen;
  settingsPersistPending = null;
  settingsPersistBusy = true;
  try {
    const saved = await api.updateSettings(payload);
    // 仅当没有更新的乐观状态在排队时才采纳后端回包，避免旧值覆盖新值
    if (gen === settingsPersistGen && !settingsPersistPending) {
      appState.settings = saved;
    }
  } catch (e) {
    if (gen === settingsPersistGen) setStatus(`保存外观设置失败: ${extractErrMsg(e)}`);
  } finally {
    settingsPersistBusy = false;
    if (settingsPersistPending) flushSettingsPersist();
  }
}

window.addEventListener("pagehide", () => {
  flushSettingsPersist();
});

async function updateAppearanceAndPersist(mutator, statusMsg = null) {
  if (!appState.settings) return;
  const nextSettings = JSON.parse(JSON.stringify(appState.settings));
  nextSettings.appearance = nextSettings.appearance || {};
  mutator(nextSettings.appearance);

  // 第 0 帧乐观落地视觉与状态，写盘走防抖合并
  appState.settings = nextSettings;
  applyVisualSettings(nextSettings);
  if (statusMsg) setStatus(typeof statusMsg === "function" ? statusMsg(nextSettings) : statusMsg);
  persistSettingsLatestWins(nextSettings);
}

async function selectAppearancePolarity(targetDark, originCoords = null) {
  if (!appState.settings) return;
  const cur = appState.settings.appearance?.theme || "light";
  const prefRaw = appState.settings.appearance?.preferred_theme || "light";
  const pref = prefRaw && !resolveIsDark(prefRaw) ? prefRaw : "light";
  const nextTheme = targetDark ? (resolveIsDark(cur) ? cur : "dark") : pref;

  const nextSettings = JSON.parse(JSON.stringify(appState.settings));
  if (!resolveIsDark(cur) && targetDark) {
    nextSettings.appearance.preferred_theme = cur;
  }
  nextSettings.appearance.theme = nextTheme;
  appState.settings = nextSettings;
  runViewTransition(
    () => {
      applyVisualSettings(nextSettings);
    },
    { originCoords, prevThemeId: cur, nextThemeId: nextTheme }
  );
  setStatus(`主题已切换为：${THEME_LABELS[nextTheme] || nextTheme}`);
  persistSettingsLatestWins(nextSettings);
}

async function toggleEyeCareMode() {
  const nextEye = !Boolean(appState.settings?.appearance?.eye_care);
  await updateAppearanceAndPersist(
    (ap) => {
      ap.eye_care = nextEye;
    },
    () => (nextEye ? "已开启局部暖色护眼滤镜" : "已关闭局部暖色护眼滤镜")
  );
}

async function setPerfTierAndSave(tier) {
  const names = { eco: "简洁极速", balanced: "均衡细腻", liquid: "液态玻璃" };
  await updateAppearanceAndPersist(
    (ap) => {
      ap.perf_tier = tier;
    },
    () => `视觉性能模式已切换为：${names[tier] || tier}`
  );
}

async function setDockPositionAndSave(pos) {
  if (appState.settings?.appearance?.dock_position === pos) return;
  if (!tryAcquireDockSwitchLock(280)) return;
  const names = { bottom: "底部悬浮", right: "右侧悬浮", top: "经典顶栏" };
  await updateAppearanceAndPersist(
    (ap) => {
      ap.dock_position = pos;
    },
    () => `工作台快捷栏布局已切换为：${names[pos] || pos}`
  );
}

async function toggleDarkPreferredTheme() {
  if (!appState.settings) return;
  const cur = appState.settings.appearance?.theme || "light";
  await selectAppearancePolarity(!resolveIsDark(cur));
}

async function adjustUiScale(delta, reset = false) {
  if (!appState.settings) return;
  const cur = Number(appState.settings.appearance.ui_scale || 100);
  const next = reset ? 100 : Math.min(150, Math.max(80, cur + delta));
  if (next === cur && !reset) return;
  const nextSettings = JSON.parse(JSON.stringify(appState.settings));
  nextSettings.appearance.ui_scale = next;
  applyVisualSettings(nextSettings);
  appState.settings = nextSettings;
  setStatus(`界面缩放：${next}%`);
  persistSettingsLatestWins(nextSettings);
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

  if (!overrideTarget && getActiveTab()?.kind !== "sql") {
    showFluentToast("当前处于可视化视图，请切换至 SQL 查询标签页后再运行语句", "info");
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
        "连接已断开重连，此前未提交的修改已自动回滚。\n（当前已重新恢复沙盒模式，新改动将继续暂存待提交）",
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
      recordSqlMistake(target.sql, outcome.diagnosis);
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
      if (appState.settings?.editor?.smart_completion_habits !== false) {
        setTimeout(() => {
          api
            .getCompletionHabits()
            .then((snap) => updateCompletionHabits(snap, true))
            .catch(() => {});
        }, 120);
      }
    }
  } catch (e) {
    recordSqlMistake(target.sql, {
      title: "SQL 执行异常",
      explanation: String(e),
      suggestion: "先确认连接是否正常，再检查 SQL 关键字、表名与字段名是否完整。",
    });
    setStatus("SQL 执行异常");
    showMessageDialog("SQL 执行失败", String(e), true);
  } finally {
    updateRunButtonUI(false);
  }
}

let modeSwitchSeq = 0;

async function handleModeSwitch(targetMode, confirmRed = false, dirtyAction = null) {
  if (!appState.activeConnection || appState.isExecuting) return;
  const seq = ++modeSwitchSeq;
  const cur = appState.safetyState;
  const curMode = cur?.mode || "Normal";
  // 需要后端裁决的分支（红色库确认 / 脏沙盒三选一）不做乐观切换，其余第 0 帧立即播 GPU 动效
  const needsRedConfirm =
    !confirmRed &&
    appState.activeConnection.envTag === "red" &&
    curMode === "ReadOnly" &&
    targetMode !== "ReadOnly";
  const needsDirtyDecision =
    !dirtyAction && curMode === "Sandbox" && targetMode !== "Sandbox" && Boolean(cur?.hasUncommitted);
  if (targetMode !== curMode && !needsRedConfirm && !needsDirtyDecision) {
    bumpChannelToken("runMode");
    updateSafetyUI({
      ...cur,
      mode: targetMode,
      hasUncommitted: targetMode === "Sandbox" ? Boolean(cur?.hasUncommitted) : false,
      uncommittedCount: targetMode === "Sandbox" ? Number(cur?.uncommittedCount || 0) : 0,
      uncommittedOps: targetMode === "Sandbox" ? cur?.uncommittedOps || [] : [],
    });
  }
  try {
    const out = await api.switchExecutionMode(targetMode, confirmRed, dirtyAction);
    // Latest-Wins：连续快速切换时只有最新一次点击的后端结果可以落地视觉与弹窗
    if (seq !== modeSwitchSeq) return;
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
        ? "沙盒模式 · 改动暂存可回滚"
        : "正常模式 · 改动立即生效";
    setStatus(`已切换至${modeLabel}`);
  } catch (e) {
    if (seq !== modeSwitchSeq) return;
    if (cur) updateSafetyUI(cur);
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
    appState.metadata = {
      databases: [],
      tables: {},
      tableInfos: {},
      columns: {},
      indexes: {},
      foreignKeys: {},
    };
    expandedDbs.clear();
    expandedTables.clear();
    selectedTreeKey = null;
    updateConnectionUI();
    renderSchemaTree();
    updateEditorSchema(null, null);
    syncSafetyHooksToViews();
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
  const conns = await api.listConnections();
  appState.connections = conns;
  animateModalHeight($("dlg-connections"), () => {
    const listEl = $("conn-list");
    listEl.innerHTML = "";

    for (const c of conns) {
      const li = document.createElement("li");
      li.innerHTML = `<span class="conn-dot dot-${escapeHtml(c.envTag || "neutral")}"></span><span>${escapeHtml(c.name)}</span>`;
      const selectConn = () => fillConnectionForm(c);
      li.addEventListener("click", selectConn);
      bindKeyboardActivatable(li, selectConn);
      listEl.appendChild(li);
    }

    if (conns.length > 0 && !$("cf-id").value) {
      fillConnectionForm(conns[0]);
    } else if (conns.length === 0) {
      resetConnectionForm();
    }
  });
}

function syncConnAutoReadOnlyVisibility() {
  const row = $("cf-auto-readonly-row");
  if (!row) return;
  row.classList.toggle("hidden", $("cf-env")?.value !== "red");
}

function resetConnectionForm() {
  animateModalHeight($("dlg-connections"), () => {
    $("cf-id").value = "";
    $("cf-name").value = "本地 MySQL";
    $("cf-host").value = "127.0.0.1";
    $("cf-port").value = "3306";
    $("cf-user").value = "root";
    $("cf-password").value = "";
    $("cf-password").placeholder = "输入密码（若无密码请留空）";
    $("cf-database").value = "";
    $("cf-env").value = "green";
    if ($("cf-auto-readonly")) $("cf-auto-readonly").checked = true;
    syncConnAutoReadOnlyVisibility();
    syncCustomSelectsIn($("dlg-connections"));
    $("btn-conn-delete").classList.add("hidden");
    $("cf-feedback").classList.add("hidden");
  });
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
  if ($("cf-auto-readonly")) $("cf-auto-readonly").checked = conn.autoReadOnly !== false;
  syncConnAutoReadOnlyVisibility();
  syncCustomSelectsIn($("dlg-connections"));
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
    autoReadOnly: $("cf-auto-readonly") ? Boolean($("cf-auto-readonly").checked) : true,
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
  animateModalHeight($("dlg-connections"), () => {
    el.textContent = extractErrMsg(text);
    el.classList.remove("hidden", "error");
    if (isError) el.classList.add("error");
  });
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
  if (info.envTag === "red" && info.safetyState?.mode === "ReadOnly") {
    showFluentToast("已连接生产环境，已自动切入「只读模式」保护数据（可在顶栏滑块手动切换）", "warn");
  }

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
let historyRenderGen = 0;
const HISTORY_FIRST_BATCH = 40;
const HISTORY_IDLE_BATCH = 80;

function buildHistoryItem(item, dlg) {
  const li = document.createElement("li");
  li.innerHTML = `
    <div class="history-meta">${escapeHtml(item.filename)} · ${escapeHtml(item.createdAt)}</div>
    <div class="history-preview">${escapeHtml(item.preview)}</div>
  `;
  const openItem = async () => {
    const content = await api.readHistoryFile(item.filename);
    addNewTab(item.filename.replace(/\.sql$/i, ""), content);
    dlg.close();
  };
  li.addEventListener("click", openItem);
  bindKeyboardActivatable(li, openItem);
  return li;
}

async function openHistoryDialog() {
  const dlg = $("dlg-history");
  const listEl = $("history-list");
  const gen = ++historyRenderGen;
  if (!dlg.dataset.historyGenBound) {
    dlg.dataset.historyGenBound = "1";
    dlg.addEventListener("close", () => {
      historyRenderGen += 1;
    });
  }
  listEl.innerHTML = "<li>正在加载...</li>";
  dlg.showModal();
  syncDockActiveIndicators();
  try {
    const items = await api.listHistoryFiles();
    if (gen !== historyRenderGen || !dlg.open) return;
    if (!items.length) {
      listEl.innerHTML = `<li>暂无历史记录。执行一次 SQL 后会自动保存至 data/history/。</li>`;
      return;
    }
    // 首屏仅装配前 40 条（< 2ms），其余空闲分批追加；弹窗几何固定，滚动条第 0 帧就位
    listEl.innerHTML = "";
    const firstBatch = document.createDocumentFragment();
    const firstEnd = Math.min(HISTORY_FIRST_BATCH, items.length);
    for (let i = 0; i < firstEnd; i++) firstBatch.appendChild(buildHistoryItem(items[i], dlg));
    listEl.appendChild(firstBatch);

    let cursor = firstEnd;
    const schedule =
      typeof requestIdleCallback === "function"
        ? (cb) => requestIdleCallback(cb, { timeout: 120 })
        : (cb) => requestAnimationFrame(() => cb());
    const appendBatch = () => {
      if (gen !== historyRenderGen || !dlg.open) return;
      const end = Math.min(cursor + HISTORY_IDLE_BATCH, items.length);
      const frag = document.createDocumentFragment();
      for (; cursor < end; cursor++) frag.appendChild(buildHistoryItem(items[cursor], dlg));
      listEl.appendChild(frag);
      if (cursor < items.length) schedule(appendBatch);
    };
    if (cursor < items.length) schedule(appendBatch);
  } catch (e) {
    if (gen !== historyRenderGen || !dlg.open) return;
    listEl.innerHTML = `<li>加载历史记录失败：${escapeHtml(String(e))}</li>`;
  }
}

async function toggleHistoryPopover(anchorBtn = null) {
  const pop = $("history-popover");
  const btn = anchorBtn || $("btn-history");
  if (!pop || !btn) return;
  const wasHidden = pop.classList.contains("hidden") || pop.dataset.closing === "1";
  hideAllContextMenus();
  if (!wasHidden) return;

  const listEl = $("history-pop-list");
  listEl.innerHTML = `<li class="history-pop-empty">正在加载最近记录...</li>`;

  if (pop.getAttribute("popover") !== "manual") pop.setAttribute("popover", "manual");
  if (pop.parentElement !== document.body) document.body.appendChild(pop);
  cancelMotion(`popover:${pop.id}`);
  delete pop.dataset.closing;
  pop.classList.remove("hidden");
  try {
    pop.showPopover?.();
  } catch {}
  btn.setAttribute("aria-expanded", "true");
  syncDockActiveIndicators();
  positionAndAnimateAnchoredPopover(pop, btn);
  const inDock = Boolean(btn.closest("#cuesql-dock"));
  if (inDock) setDockPopoverOpen(true);
  pushOverlay({
    id: "history-popover",
    el: pop,
    triggerEl: btn,
    anchorEl: btn,
    closeOnOutside: false,
    closeOnScroll: false,
    restoreFocus: false,
    closeFn: () => {
      hidePopoverDom(pop);
      setDockPopoverOpen(false);
    },
  });

  try {
    const items = await api.listHistoryFiles();
    if (pop.classList.contains("hidden") || pop.dataset.closing === "1") return;
    if (!items.length) {
      listEl.innerHTML = `<li class="history-pop-empty">暂无执行历史，成功运行 SQL 后会自动保存</li>`;
      computeAnchoredPopoverLayout(pop, btn);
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
    computeAnchoredPopoverLayout(pop, btn);
  } catch (e) {
    listEl.innerHTML = `<li class="history-pop-empty">加载历史失败：${escapeHtml(extractErrMsg(e))}</li>`;
    computeAnchoredPopoverLayout(pop, btn);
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
  const editorCard = $("editor-card") || $("editor-pane");
  // Read-Then-Write：集中读取窗口与容器几何，杜绝高频拖拽 resize 期间同步回流
  const vw = window.innerWidth;
  const sbOpen = Boolean(sidebar && !sidebar.classList.contains("hidden"));
  const sbMeasuredW = sbOpen ? sidebar.getBoundingClientRect().width : 0;
  const sbInlineW = sbOpen ? Number.parseInt(sidebar.style.width, 10) : 0;
  const parentH = editorCard?.parentElement ? editorCard.parentElement.getBoundingClientRect().height : 0;
  const curStyleH = editorCard?.style.height || "";
  const curRatio = Number.parseFloat(curStyleH);
  const isPctH = !Number.isNaN(curRatio) && curStyleH.endsWith("%");
  const curPxH = !isPctH && editorCard ? editorCard.getBoundingClientRect().height : 0;

  if (sbOpen) {
    const maxW = Math.max(170, Math.min(420, Math.floor(vw * 0.38)));
    const curW = sbMeasuredW || sbInlineW || 272;
    const clampedW = Math.min(maxW, Math.max(170, Math.round(curW)));
    setSidebarWidth(clampedW);
  }
  if (editorCard && parentH > 0) {
    const avail = Math.max(260, parentH);
    if (isPctH) {
      const clampedRatio = Math.min(78, Math.max(20, curRatio));
      editorCard.style.height = `${clampedRatio}%`;
    } else if (curPxH > 0) {
      const clampedH = Math.min(avail - 134, Math.max(120, Math.round(curPxH)));
      editorCard.style.height = `${clampedH}px`;
    }
  }
}

function initSplitResizers() {
  const sidebar = $("sidebar");
  const resizerV = $("resizer-v");
  let draggingV = false;

  resizerV.addEventListener("mousedown", (ev) => {
    ev.stopPropagation();
    draggingV = true;
    document.body.style.cursor = "col-resize";
  });

  // 点击抽屉外工作区空白处收起悬浮侧栏（宽屏固定停靠态与内部操作不触发；<=960px 窄屏临时抽屉可收起）
  document.addEventListener("pointerdown", (ev) => {
    if (draggingV || !sidebar || sidebar.classList.contains("hidden")) return;
    if (window.innerWidth > 960 && document.documentElement.getAttribute("data-sidebar-pinned") === "true") return;
    const t = ev.target;
    if (!(t instanceof Node)) return;
    if (sidebar.contains(t)) return;
    if (t instanceof Element && t.closest('#btn-toggle-sidebar, [data-dock-action="toggle-sidebar"], #resizer-v, dialog[open], [popover]')) {
      return;
    }
    if (t instanceof Element && t.closest(".workspace")) {
      closeSidebarOverlay();
    }
  });

  // 图钉 📌 停靠切换：完整复刻 Dock 入场编排（380ms EASE_STRUCTURAL + fill:"both" + 令牌守卫 anim.cancel() 零闪烁收尾）
  const animatePinnedMainShift = (nextPinned, curMainStyle, token) => {
    const mainPane = document.querySelector(".main-pane");
    if (!mainPane || shouldSkipMotion() || window.innerWidth <= 960) {
      requestEditorMeasure();
      return;
    }
    requestEditorMeasure();
    const startTransform =
      curMainStyle?.transform && curMainStyle.transform !== "none"
        ? curMainStyle.transform
        : nextPinned
          ? "translate3d(-16px, 0, 0)"
          : "translate3d(16px, 0, 0)";
    const startOpacity =
      curMainStyle?.transform && curMainStyle.transform !== "none"
        ? curMainStyle.opacity || "0.92"
        : "0.92";
    let shiftAnim = null;
    shiftAnim = runMotion(
      "sidebar:pin-main",
      mainPane,
      [
        { opacity: startOpacity, transform: startTransform },
        { opacity: 1, transform: "translate3d(0, 0, 0)" },
      ],
      {
        duration: 380,
        easing: EASE_STRUCTURAL,
        fill: "both",
        channel: "sidebarPin",
        channelToken: token,
        onFinish: (aborted) => {
          if (!aborted && isChannelTokenCurrent("sidebarPin", token)) {
            try {
              shiftAnim?.cancel();
            } catch {}
            mainPane.style.removeProperty("opacity");
            mainPane.style.removeProperty("transform");
          }
        },
      }
    );
  };

  let pinSaveTimer = null;
  $("btn-pin-sidebar")?.addEventListener("click", () => {
    const curPinned = document.documentElement.getAttribute("data-sidebar-pinned") === "true";
    const nextPinned = !curPinned;
    const mainPane = document.querySelector(".main-pane");
    const curMainStyle =
      mainPane && hasActiveMotion("sidebar:pin-main")
        ? captureInterruptedState(mainPane)
        : null;
    const token = bumpChannelToken("sidebarPin");
    cancelMotion("sidebar:pin-main");

    if (nextPinned && sidebar.classList.contains("hidden")) {
      toggleSidebarVisibility(true);
    }
    document.documentElement.setAttribute("data-sidebar-pinned", nextPinned ? "true" : "false");
    const pinBtn = $("btn-pin-sidebar");
    if (pinBtn) {
      pinBtn.setAttribute("aria-pressed", nextPinned ? "true" : "false");
      pinBtn.title = nextPinned ? "取消固定（恢复悬浮抽屉）" : "固定侧边栏到左侧";
    }
    animatePinnedMainShift(nextPinned, curMainStyle, token);
    if (!shouldSkipMotion() && window.innerWidth > 960) {
      interruptAndReplay(
        "sidebar:pin-fade",
        sidebar,
        [{ opacity: 0.78 }, { opacity: 1 }],
        { duration: 380, easing: EASE_STRUCTURAL, fill: "none", channel: "sidebarPin" }
      );
    }
    if (appState.settings?.appearance) {
      appState.settings.appearance.sidebar_pinned = nextPinned;
      if (pinSaveTimer) clearTimeout(pinSaveTimer);
      pinSaveTimer = setTimeout(() => {
        pinSaveTimer = null;
        api.updateSettings(appState.settings).catch(() => {});
      }, 300);
    }
  });

  const editorCard = $("editor-card") || $("editor-pane");
  const resizerH = $("resizer-h");
  let draggingH = false;

  resizerH.addEventListener("mousedown", () => {
    draggingH = true;
    document.body.style.cursor = "row-resize";
  });

  const onSplitMouseMove = createRafThrottled((ev) => {
    if (draggingV) {
      const maxW = Math.max(170, Math.min(520, Math.floor(window.innerWidth * 0.42)));
      const left = sidebar.getBoundingClientRect().left;
      const nextW = Math.min(maxW, Math.max(170, ev.clientX - left));
      setSidebarWidth(nextW);
    } else if (draggingH) {
      const mainRect = editorCard.parentElement.getBoundingClientRect();
      const topOffset = mainRect.top;
      const avail = mainRect.height;
      const nextH = Math.min(avail - 134, Math.max(120, ev.clientY - topOffset));
      editorCard.style.height = `${nextH}px`;
    }
  });
  window.addEventListener("mousemove", onSplitMouseMove);

  window.addEventListener("mouseup", () => {
    if (draggingV || draggingH) {
      draggingV = false;
      draggingH = false;
      document.body.style.cursor = "";
      const ratio = Math.min(
        78,
        Math.max(
          20,
          Math.round(
            (editorCard.getBoundingClientRect().height /
              Math.max(1, editorCard.parentElement.getBoundingClientRect().height)) *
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

}

/* ---------------- 入口初始化 ---------------- */
async function bootstrap() {
  ensureSidebarInnerWrapper();
  ensureSandboxInnerWrapper();
  try { initCustomSelects(); } catch (e) { console.error("[CueSQL] initCustomSelects failed:", e); }
  try { initRangeFillSync(); } catch (e) { console.error("[CueSQL] initRangeFillSync failed:", e); }
  try {
    initEditor($("cm-host"), getActiveTab().sql, {
      onRun: () => runOrStopSql(false, null),
      onRunAll: () => runOrStopSql(false, getAllSqlTarget()),
      onFormat: handleFormatSql,
      onChange: (doc) => {
        getActiveTab().sql = doc;
      },
      onCompletionAccept: (payload) => {
        api.recordCompletionAdoption(payload).catch(() => {});
      },
    });
  } catch (e) {
    console.error("[CueSQL] initEditor failed:", e);
  }

  try {
    appState.settings = await api.getSettings();
    const ap = appState.settings.appearance;
    if (ap?.sidebar_width) setSidebarWidth(ap.sidebar_width);
    if (ap?.editor_height_ratio) ($("editor-card") || $("editor-pane")).style.height = `${ap.editor_height_ratio}%`;
    clampWorkspaceSplitters();
    try {
      applyVisualSettings(appState.settings);
    } catch (e) {
      console.error("[CueSQL] applyVisualSettings failed:", e);
    }
    if (appState.settings?.editor?.smart_completion_habits !== false) {
      api
        .getCompletionHabits()
        .then((snap) => updateCompletionHabits(snap, true))
        .catch(() => {});
    } else {
      updateCompletionHabits(null, false);
    }
  } catch (e) {
    setStatus(`读取配置失败: ${e}`);
  }

  try { initOnboarding({ onStatus: setStatus }); } catch (e) { console.error("[CueSQL] initOnboarding failed:", e); }
  try {
    initFeedback({
      onNotify: (msg, kind = "info") => {
        setStatus(msg);
        showFluentToast(msg, kind);
      },
    });
  } catch (e) {
    console.error("[CueSQL] initFeedback failed:", e);
  }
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
                updateSafetyUI(next);
              } else if (action === "Rollback") {
                const next = await api.sandboxRollback();
                updateSafetyUI(next);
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
  initDock({
    onSelectLight: (origin) => selectAppearancePolarity(false, origin),
    onSelectDark: (origin) => selectAppearancePolarity(true, origin),
    onToggleEyeCare: () => toggleEyeCareMode(),
    onAction: async (act, btn, ev) => {
      if (act === "toggle-sidebar") {
        toggleSidebarVisibility();
      } else if (act === "new-tab") {
        addNewTab();
      } else if (act === "history") {
        await toggleHistoryPopover(btn);
      } else if (act === "cmd-palette") {
        openCommandPalette();
      } else if (act === "er-diagram") {
        const { database, table } = resolvePaletteContextTarget();
        if (!appState.activeConnection || !database) {
          showFluentToast("请先连接数据库并选择要查看的库", "warn");
          return;
        }
        openErDiagramTab(database, table || null);
      } else if (act === "import-export") {
        const r = btn.getBoundingClientRect();
        const dockPos = document.documentElement.getAttribute("data-dock-position") || "bottom";
        const inTopbar = Boolean(btn.closest(".toolbar-dock-managed"));
        const menuX = inTopbar
          ? Math.max(8, Math.min(r.left, window.innerWidth - 220))
          : dockPos === "right"
            ? Math.max(8, r.left - 220)
            : r.left;
        const menuY = inTopbar
          ? r.bottom + 8
          : dockPos === "right"
            ? r.top
            : Math.max(8, r.top - 120);
        const tab = getActiveTab();
        const canExport = Boolean(
          (tab?.kind === "table-data" && activeWorkbenchView?.exportCurrentView) ||
            (tab?.result && tab.result.kind === "rows")
        );
        sharedContextMenu.mount($("dynamic-context-menu"), {
          x: menuX,
          y: menuY,
          restoreFocusEl: btn,
          items: [
            { label: "流式导入 .sql 脚本…", action: "dock-import-sql" },
            { label: "导入 CSV 自动建表…", action: "dock-import-csv" },
            { type: "divider" },
            { label: "多格式导出当前数据…", action: "dock-export", disabled: !canExport },
          ],
          onSelect: async (item) => {
            if (item.action === "dock-import-sql") {
              openSqlImportDialog("", resolvePaletteContextTarget().database || null);
            } else if (item.action === "dock-import-csv") {
              const csvPath = await api.pickLocalFile("选择要导入建表的 CSV 文件", "CSV 文件", ["csv"]).catch(() => null);
              if (csvPath) await handleDroppedFiles([csvPath]);
            } else if (item.action === "dock-export") {
              if (tab?.kind === "table-data" && activeWorkbenchView?.exportCurrentView) {
                activeWorkbenchView.exportCurrentView();
              } else if (tab?.result?.kind === "rows") {
                openExportDataDialog({
                  database: appState.activeConnection?.database || null,
                  table: null,
                  columns: tab.result.columns,
                  rows: getProcessedRows(tab),
                  formatter: formatRowsAs,
                });
              }
            }
          },
        });
      } else if (act === "help") {
        openHelpDialog();
      } else if (act === "settings") {
        await openSettingsDialog();
      } else if (act === "more") {
        openMoreMenuAnchored(btn, ev?.detail === 0);
      }
    },
  });
  initSettingsCenter({
    onStatus: setStatus,
    onToast: showFluentToast,
    onOpenOnboarding: openOnboardingDialog,
    onOpenFeedback: openFeedbackDialog,
  });
  updateSafetyUI();
  renderTabs();
  syncDockActiveIndicators();
  if (appState.settings?.learning?.onboarding_completed === false) {
    openOnboardingDialog(0);
  }

  await api.onMetadataReady(async (meta) => {
    finishMetadataLoading();
    const snap = pendingTreeSnapshot;
    pendingTreeSnapshot = null;
    appState.metadata = meta;
    if (snap) {
      const validDbs = new Set(meta.databases || []);
      expandedDbs = new Set([...snap.expandedDbs].filter((db) => validDbs.has(db)));
      for (const db of expandedDbs) {
        if (!appState.metadata.tables?.[db]) {
          try {
            const infos = await api.fetchDatabaseTables(db, false);
            appState.metadata.tableInfos = appState.metadata.tableInfos || {};
            appState.metadata.tableInfos[db] = infos;
            appState.metadata.tables[db] = infos.map((t) => t.name);
          } catch {}
        }
      }
      expandedTables = new Set(
        [...snap.expandedTables].filter((key) => {
          const [db, tbl] = String(key).split(".");
          return validDbs.has(db) && (appState.metadata.tables?.[db] || []).includes(tbl);
        })
      );
      selectedTreeKey = snap.selectedKey || selectedTreeKey;
    }
    renderDatabaseSelector();
    renderSchemaTree();
    if (snap) {
      requestAnimationFrame(() => {
        const treeEl = $("schema-tree");
        if (treeEl) treeEl.scrollTop = snap.scrollTop;
      });
    }
    updateEditorSchema(appState.metadata, appState.activeConnection?.database);
    setStatus(`数据库列表加载完成（${meta.databases.length} 个库，展开时按需懒加载表与字段）`);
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

  await api.onTrayNewQuery(() => {
    addNewTab();
    requestAnimationFrame(() => focusEditor());
  });

  await api.onTrayToggleMode(async () => {
    const curMode = appState.safetyState?.mode || "Normal";
    const targetMode = curMode === "ReadOnly" ? "Normal" : "ReadOnly";
    await handleModeSwitch(targetMode, false, null);
  });

  await api.onTrayOpenSettings(async () => {
    await openSettingsDialog();
  });

  await api.onTrayRefresh(async () => {
    await handleRefreshApp();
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
          syncCustomSelect($("set-close-action"));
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
  $("btn-history-open-full")?.addEventListener("click", async () => {
    hideAllContextMenus();
    await openHistoryDialog();
  });
  $("center-notice-pill")?.addEventListener("click", (ev) => {
    if (ev.target.closest("#status-update-pill")) return;
    clearCenterNotice();
  });
  $("btn-palette-close")?.addEventListener("click", closeCommandPalette);
  $("dlg-command-palette")?.addEventListener("cancel", (ev) => {
    ev.preventDefault();
    closeCommandPalette();
  });
  document.querySelector(".toolbar-dock-managed")?.addEventListener("click", (ev) => {
    const btn = ev.target instanceof Element ? ev.target.closest("button[data-dock-action]") : null;
    if (!btn) return;
    const act = btn.dataset.dockAction;
    if (act === "history" || act === "more" || act === "import-export") {
      ev.stopPropagation();
    }
    if (act === "more") return;
    triggerDockAction(act, btn, ev);
  });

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
  $("help-search-input")?.addEventListener("input", () => {
    const query = $("help-search-input")?.value || "";
    const nextKey = `${helpActiveCategory}::${query.trim()}`;
    if (nextKey === helpLastRenderKey) return;
    animateModalHeight($("dlg-help"), () => renderHelpCards());
  });
  $("btn-help-clear")?.addEventListener("click", () => {
    const input = $("help-search-input");
    if (input && !input.value) {
      input.focus();
      return;
    }
    const prevTrimmed = (input?.value || "").trim();
    if (input) {
      input.value = "";
      input.focus();
    }
    if (!prevTrimmed && `${helpActiveCategory}::` === helpLastRenderKey) {
      $("btn-help-clear")?.classList.add("hidden");
      return;
    }
    animateModalHeight($("dlg-help"), () => renderHelpCards(true));
  });

  // 浮层菜单按 Esc 关闭并归还触发钮焦点；其余全局空间 ↑ ↓ ← → 导航交由 spatial-nav.js 统一接管
  $("more-menu")?.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      hideAllContextMenus();
      const dockPos = document.documentElement.getAttribute("data-dock-position") || "bottom";
      const target = dockPos === "top" ? $("btn-more-menu") : document.querySelector('#cuesql-dock [data-dock-action="more"]');
      target?.focus();
    }
  });
  $("history-popover")?.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      hideAllContextMenus();
      const dockPos = document.documentElement.getAttribute("data-dock-position") || "bottom";
      const target = dockPos === "top" ? $("btn-history") : document.querySelector('#cuesql-dock [data-dock-action="history"]');
      target?.focus();
    }
  });

  const openRunMenuAnchored = (anchorBtn, focusFirst = false) => {
    const menu = $("run-menu");
    if (!menu || !anchorBtn) return;
    const wasHidden = menu.classList.contains("hidden") || menu.dataset.closing === "1";
    hideAllContextMenus();
    if (!wasHidden) return;
    menu.classList.remove("hidden");
    delete menu.dataset.closing;
    syncRunMenuState();
    if (menu.getAttribute("popover") !== "manual") menu.setAttribute("popover", "manual");
    if (menu.parentElement !== document.body) document.body.appendChild(menu);
    try {
      menu.showPopover?.();
    } catch {}
    anchorBtn.setAttribute("aria-expanded", "true");
    positionAndAnimateAnchoredPopover(menu, anchorBtn);
    pushOverlay({
      id: "run-menu",
      el: menu,
      triggerEl: anchorBtn,
      anchorEl: anchorBtn,
      closeOnOutside: false,
      closeOnScroll: false,
      restoreFocus: false,
      closeFn: () => hidePopoverDom(menu),
    });
    if (focusFirst) menu.querySelector("button.ctx-item:not(:disabled)")?.focus();
  };

  const openMoreMenuAnchored = (anchorBtn, focusFirst = false) => {
    const menu = $("more-menu");
    if (!menu || !anchorBtn) return;
    const wasHidden = menu.classList.contains("hidden") || menu.dataset.closing === "1";
    hideAllContextMenus();
    if (!wasHidden) return;

    const curTheme = appState.settings?.appearance?.theme || "light";
    const isDarkNow = resolveIsDark(curTheme);
    const isEyeNow = Boolean(appState.settings?.appearance?.eye_care);
    menu.querySelector('[data-more-theme="light"]')?.classList.toggle("is-active", !isDarkNow);
    menu.querySelector('[data-more-theme="dark"]')?.classList.toggle("is-active", isDarkNow);
    const eyeOpt = menu.querySelector('[data-more-theme="eye-care"]');
    if (eyeOpt) {
      eyeOpt.classList.toggle("is-active", isEyeNow);
      eyeOpt.setAttribute("aria-pressed", isEyeNow ? "true" : "false");
    }
    const curDock = document.documentElement.getAttribute("data-dock-position") || "bottom";
    menu.querySelectorAll("button[data-more-dock]").forEach((btn) => {
      const act = btn.dataset.moreDock === curDock;
      btn.classList.toggle("is-active", act);
      btn.setAttribute("aria-pressed", act ? "true" : "false");
    });
    const discBtn = $("more-menu-disconnect");
    if (discBtn) discBtn.disabled = !appState.activeConnection;

    if (menu.getAttribute("popover") !== "manual") menu.setAttribute("popover", "manual");
    if (menu.parentElement !== document.body) document.body.appendChild(menu);
    cancelMotion(`popover:${menu.id}`);
    delete menu.dataset.closing;
    menu.classList.remove("hidden");
    try {
      menu.showPopover?.();
    } catch {}
    anchorBtn.setAttribute("aria-expanded", "true");
    $("btn-more-menu")?.setAttribute("aria-expanded", "true");

    positionAndAnimateAnchoredPopover(menu, anchorBtn);
    if (anchorBtn.closest("#cuesql-dock")) setDockPopoverOpen(true);
    pushOverlay({
      id: "more-menu",
      el: menu,
      triggerEl: anchorBtn,
      anchorEl: anchorBtn,
      closeOnOutside: false,
      closeOnScroll: false,
      restoreFocus: false,
      closeFn: () => {
        hidePopoverDom(menu);
        setDockPopoverOpen(false);
      },
    });

    if (focusFirst) {
      menu.querySelector("button.ctx-item:not(:disabled)")?.focus();
    }
  };

  // 一体式「运行 | ▾」分裂胶囊
  $("btn-run-menu").addEventListener("click", (ev) => {
    ev.stopPropagation();
    openRunMenuAnchored($("btn-run-menu"), ev.detail === 0);
  });
  $("btn-run-menu").addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      openRunMenuAnchored($("btn-run-menu"), true);
    }
  });
  $("run-menu").addEventListener("click", async (ev) => {
    const btn = ev.target.closest("button[data-run-action]");
    if (!btn || btn.disabled) return;
    ev.stopPropagation();
    hideAllContextMenus();
    const action = btn.dataset.runAction;
    if (action === "run-current") await runOrStopSql(false, null);
    else if (action === "run-all") await runOrStopSql(false, getAllSqlTarget());
    else if (action === "run-selection") {
      if (!hasEditorSelection()) {
        showFluentToast("请先在编辑器中选中要运行的 SQL", "warn");
        return;
      }
      await runOrStopSql(false, getSelectedOrCurrentSqlTarget());
    } else if (action === "format") await handleFormatSql();
    else if (action === "explain") await handleExplainSql();
    else if (action === "plain") await openSqlPlainDialog({ requireSelection: true });
    else if (action === "stop") await runOrStopSql(false, null);
  });

  // 更多下拉菜单（顶栏与悬浮 Dock 共用）
  $("btn-more-menu").addEventListener("click", (ev) => {
    ev.stopPropagation();
    openMoreMenuAnchored($("btn-more-menu"), ev.detail === 0);
  });
  $("btn-more-menu").addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      openMoreMenuAnchored($("btn-more-menu"), true);
    }
  });
  $("more-menu").addEventListener("click", async (ev) => {
    const themeBtn = ev.target.closest("button[data-more-theme]");
    if (themeBtn) {
      const opt = themeBtn.dataset.moreTheme;
      const origin = { x: ev.clientX, y: ev.clientY };
      hideAllContextMenus();
      if (opt === "light") await selectAppearancePolarity(false, origin);
      else if (opt === "dark") await selectAppearancePolarity(true, origin);
      else if (opt === "eye-care") await toggleEyeCareMode();
      return;
    }
    const dockBtn = ev.target.closest("button[data-more-dock]");
    if (dockBtn) {
      const nextDock = dockBtn.dataset.moreDock;
      hideAllContextMenus();
      if (!nextDock || !tryAcquireDockSwitchLock()) return;
      if (appState.settings?.appearance) {
        appState.settings.appearance.dock_position = nextDock;
        applyVisualSettings(appState.settings);
        api.updateSettings(appState.settings).catch(() => {});
      }
      return;
    }
    const btn = ev.target.closest("button[data-more]");
    if (!btn || btn.disabled) return;
    hideAllContextMenus();
    const act = btn.dataset.more;
    if (act === "settings") await openSettingsDialog();
    else if (act === "cmd-palette") openCommandPalette();
    else if (act === "summary") await openLearningSummaryDialog(false);
    else if (act === "help") openHelpDialog();
    else if (act === "env-check") await handleEnvCheck();
    else if (act === "import-sql") openSqlImportDialog();
    else if (act === "import-csv") {
      const csvPath = await api.pickLocalFile("选择要导入建表的 CSV 文件", "CSV 文件", ["csv"]).catch(() => null);
      if (csvPath) await handleDroppedFiles([csvPath]);
    }
    else if (act === "check-update") await checkForUpdatesInteractive();
    else if (act === "feedback") await openFeedbackDialog();
    else if (act === "toggle-sidebar") {
      toggleSidebarVisibility();
    }
    else if (act === "refresh-app") {
      await handleRefreshApp();
    }
    else if (act === "disconnect") {
      if (appState.activeConnection) await handleDisconnectFlow(null);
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
  $("btn-result-export-file")?.addEventListener("click", () => {
    const tab = getActiveTab();
    const res = tab?.result;
    if (!res || res.kind !== "rows") return;
    openExportDataDialog({
      database: appState.activeConnection?.database || null,
      table: null,
      columns: res.columns,
      rows: getProcessedRows(tab),
      formatter: formatRowsAs,
    });
  });
  const openFullExportFromTruncated = () => {
    const db = appState.activeConnection?.database;
    if (!db) {
      showMessageDialog("未选择数据库", "请先连接并选择目标数据库后再导出全量数据。");
      return;
    }
    openExportDataDialog({
      mode: "db-or-table",
      database: db,
      table: null,
      defaultFormat: "sql",
    });
  };
  $("btn-result-export-full")?.addEventListener("click", openFullExportFromTruncated);
  $("status-truncated")?.addEventListener("click", openFullExportFromTruncated);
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

  // 学习总结分段与 SQL 错题本
  $("summary-tabs").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-summary-tab]");
    if (!btn || btn.dataset.summaryTab === summaryActiveTab) return;
    switchSummaryTab(btn.dataset.summaryTab);
  });
  $("btn-mistakes-clear").addEventListener("click", () => {
    const btn = $("btn-mistakes-clear");
    const hint = $("mistakes-clear-hint");
    if (!mistakesClearArmed) {
      mistakesClearArmed = true;
      btn.textContent = "再次点击确认清空";
      if (hint) hint.textContent = "清空后不可恢复，仅会删除本机错题记录。";
      if (mistakesClearTimer) clearTimeout(mistakesClearTimer);
      mistakesClearTimer = setTimeout(() => {
        mistakesClearArmed = false;
        btn.textContent = "清空错题记录";
        if (hint) hint.textContent = "";
      }, 3200);
      return;
    }
    mistakesClearArmed = false;
    if (mistakesClearTimer) clearTimeout(mistakesClearTimer);
    btn.textContent = "清空错题记录";
    if (hint) hint.textContent = "";
    try {
      localStorage.removeItem(SQL_MISTAKE_STORAGE_KEY);
    } catch {}
    renderMistakeBook();
    showFluentToast("SQL 错题本已清空，可以重新积累复盘记录", "success");
  });
  $("dlg-learning-summary").addEventListener("close", () => {
    mistakesClearArmed = false;
    if (mistakesClearTimer) clearTimeout(mistakesClearTimer);
    const btn = $("btn-mistakes-clear");
    if (btn) btn.textContent = "清空错题记录";
    const hint = $("mistakes-clear-hint");
    if (hint) hint.textContent = "";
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
  $("palette-input").addEventListener("input", (ev) => {
    animateModalHeight($("dlg-command-palette"), () => renderPaletteList(ev.target.value));
  });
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

  document.querySelectorAll("#mode-segmented .seg-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetMode = btn.dataset.mode;
      if (targetMode) handleModeSwitch(targetMode, false, null);
    });
  });

  $("btn-sandbox-commit").addEventListener("click", async () => {
    await openSandboxDiffDialog({ confirmMode: true });
  });

  $("btn-sandbox-diff").addEventListener("click", async () => {
    await openSandboxDiffDialog({ confirmMode: false });
  });
  $("btn-sandbox-diff-refresh").addEventListener("click", refreshSandboxDiff);
  $("btn-sandbox-diff-commit").addEventListener("click", commitSandboxFromDiff);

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
    activeDangerCallback = null;
    $("dlg-danger-confirm").close();
    setStatus("已取消高危操作");
  });
  $("btn-danger-confirm").addEventListener("click", async () => {
    const t = activeDangerTarget;
    const cb = activeDangerCallback;
    activeDangerTarget = null;
    activeDangerCallback = null;
    $("dlg-danger-confirm").close();
    if (cb) {
      await cb();
    } else if (t) {
      await runOrStopSql(true, t);
    }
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
  $("btn-collapse-all-tree")?.addEventListener("click", () => {
    expandedDbs.clear();
    expandedTables.clear();
    renderSchemaTree();
  });
  $("tree-search-input")?.addEventListener("input", (ev) => {
    treeFilterText = ev.target.value || "";
    $("btn-tree-search-clear")?.classList.toggle("hidden", treeFilterText.trim().length === 0);
    renderSchemaTree();
  });
  $("btn-tree-search-clear")?.addEventListener("click", () => {
    treeFilterText = "";
    const inp = $("tree-search-input");
    if (inp) {
      inp.value = "";
      inp.focus();
    }
    $("btn-tree-search-clear")?.classList.add("hidden");
    renderSchemaTree();
  });
  $("schema-tree")?.addEventListener("contextmenu", (ev) => {
    if (ev.target.closest("[role='treeitem']")) return;
    if (!appState.activeConnection) return;
    ev.preventDefault();
    openDynamicTreeContextMenu(ev.clientX, ev.clientY, { kind: "blank" }, $("schema-tree"));
  });

  // 全局禁用浏览器/WebView 默认右键菜单：保留 CueSQL 自定义菜单，纯文本输入框提供基础编辑菜单
  document.addEventListener("contextmenu", (ev) => {
    if (ev.defaultPrevented) return;
    ev.preventDefault();
    const inputEl = ev.target?.closest?.(
      'input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="file"]):not([type="button"]):not([type="submit"]), textarea'
    );
    if (inputEl && !inputEl.closest(".cm-editor")) {
      openInputEditContextMenu(ev.clientX, ev.clientY, inputEl);
    } else {
      hideAllContextMenus();
    }
  });

  document.addEventListener("mousedown", (ev) => {
    if (
      !ev.target.closest("#dynamic-context-menu") &&
      !ev.target.closest("#editor-context-menu") &&
      !ev.target.closest("#more-menu") &&
      !ev.target.closest("#run-menu") &&
      !ev.target.closest("#btn-run-menu") &&
      !ev.target.closest("#btn-more-menu") &&
      !ev.target.closest('[data-dock-action="more"]') &&
      !ev.target.closest("#history-popover") &&
      !ev.target.closest("#btn-history") &&
      !ev.target.closest('[data-dock-action="history"]') &&
      !ev.target.closest("#cuesql-cell-peek") &&
      !ev.target.closest(".cell-peek-trigger")
    ) {
      hideAllContextMenus();
    }
  });
  document.addEventListener(
    "scroll",
    (ev) => {
      if (
        ev.target instanceof Element &&
        ev.target.closest("#dynamic-context-menu, #editor-context-menu, #more-menu, #run-menu, #history-popover, #cuesql-cell-peek")
      ) {
        return;
      }
      const anyOpen =
        !$("dynamic-context-menu")?.classList.contains("hidden") ||
        !$("editor-context-menu")?.classList.contains("hidden") ||
        !$("more-menu")?.classList.contains("hidden") ||
        !$("run-menu")?.classList.contains("hidden") ||
        !$("history-popover")?.classList.contains("hidden");
      if (anyOpen) {
        hideAllContextMenus();
      }
    },
    { capture: true, passive: true }
  );
  window.addEventListener("blur", hideAllContextMenus);
  const onWindowResize = createRafThrottled(() => {
    hideAllContextMenus();
    clampWorkspaceSplitters();
    syncModeSegmentedThumb();
    requestEditorMeasure();
    if (
      window.innerWidth > 960 &&
      document.documentElement.getAttribute("data-sidebar-pinned") === "true" &&
      $("sidebar")?.classList.contains("hidden")
    ) {
      toggleSidebarVisibility(true);
    }
  });
  window.addEventListener("resize", onWindowResize, { passive: true });
  $("cf-env")?.addEventListener("change", syncConnAutoReadOnlyVisibility);
  window.addEventListener("cuesql:visual-applied", () => {
    requestAnimationFrame(syncModeSegmentedThumb);
    syncDockActiveIndicators();
  });
  window.addEventListener("cuesql:dock-sync", syncDockActiveIndicators);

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
    } else if (action === "plain-sql") {
      await openSqlPlainDialog({ requireSelection: true });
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

  document.querySelectorAll("[data-close]").forEach((btn) => {
    btn.addEventListener("click", () => $(btn.dataset.close).close());
  });

  // 编辑器辅助弹窗关闭后自动将焦点归还编辑器（仅当无其他模态弹窗打开时）
  ["dlg-command-palette", "dlg-help", "dlg-explain", "dlg-error-doctor", "dlg-history"].forEach(
    (dlgId) => {
      $(dlgId)?.addEventListener("close", () => {
        cancelModalMotion($(dlgId));
        syncDockActiveIndicators();
        requestAnimationFrame(() => {
          if (!document.querySelector("dialog[open]")) {
            focusEditor();
          }
        });
      });
    }
  );
  $("dlg-settings")?.addEventListener("close", syncDockActiveIndicators);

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

  // 分层 Esc 捕获守卫：浮层展开时先关闭最顶层浮层，绝不误关父级 <dialog>
  window.addEventListener(
    "keydown",
    (ev) => {
      if (ev.key !== "Escape") return;
      const hasOpenMenuOrPop =
        !$("more-menu")?.classList.contains("hidden") ||
        !$("run-menu")?.classList.contains("hidden") ||
        !$("editor-context-menu")?.classList.contains("hidden") ||
        !$("dynamic-context-menu")?.classList.contains("hidden") ||
        !$("history-popover")?.classList.contains("hidden");
      if (hasOpenMenuOrPop) {
        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation();
        hideAllContextMenus();
        return;
      }
      if (!document.querySelector("dialog[open]")) {
        if (window.innerWidth < 960 && $("sidebar") && !$("sidebar").classList.contains("hidden")) {
          ev.preventDefault();
          toggleSidebarVisibility();
          return;
        }
      }
    },
    { capture: true }
  );

  // 全局快捷键（存在打开的模态框时拦截弹窗类快捷键，防止多层叠窗）
  window.addEventListener("keydown", async (ev) => {
    if (ev.key === "Escape") {
      hideAllContextMenus();
      if (!document.querySelector("dialog[open]")) {
        if (window.innerWidth <= 960 || document.documentElement.getAttribute("data-sidebar-pinned") !== "true") {
          closeSidebarOverlay();
        }
      }
      return;
    }
    if (ev.ctrlKey && ev.shiftKey && ev.key.toLowerCase() === "r") {
      ev.preventDefault();
      await handleRefreshApp();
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
      toggleSidebarVisibility();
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
  document.documentElement.setAttribute(
    "data-sidebar-collapsed",
    $("sidebar")?.classList.contains("hidden") ? "true" : "false"
  );
  $("btn-sidebar-micro-expand")?.addEventListener("click", () => toggleSidebarVisibility(true));
  initV3Modals({
    onStatus: setStatus,
    onToast: showFluentToast,
    onMessage: showMessageDialog,
    onSafetySync: (s) => updateSafetyUI(s),
    onRefreshMeta: refreshSchemaMetadata,
    onSwitchToNormal: () => handleModeSwitch("Normal", false, null),
    onFocusEditor: () => focusEditor(),
  });
  updateConnectionUI();
  try {
    const pendingStartup = await api.takePendingStartupAction();
    if (pendingStartup === "new_query") {
      addNewTab();
      requestAnimationFrame(() => focusEditor());
    } else if (pendingStartup === "open_settings") {
      await openSettingsDialog();
    }
  } catch {}
  scheduleStartupUpdateCheck();
}

bootstrap();
