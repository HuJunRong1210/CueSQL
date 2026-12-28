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
  dismissCompletion,
} from "./editor.js";
import {
  initSettingsCenter,
  openSettingsDialog,
  applyVisualSettings,
  resolveIsDark,
  normalizeThemeKey,
  resolveEffectiveTheme,
  THEME_LABELS,
  THEME_GRADIENT_PRESETS,
  APPEARANCE_RECIPES,
  applyAppearanceRecipe,
  initRangeFillSync,
  getEyeCarePrevTheme,
  setEyeCarePrevTheme,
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
  isChannelTokenCurrent,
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
  openCreateDatabaseDialog,
  updateDeterminateProgress,
} from "./modals-v3.js";

import { createNoticeShortcutsModule } from "./notice-shortcuts.js";
import { createSidebarTreeModule } from "./sidebar-tree.js";
import { createTabsModule } from "./tabs.js";
import { createResultGridModule } from "./result-grid.js";
import { createQueryRunnerModule } from "./query-runner.js";
import {
  ensureSqlCmdListeners,
  markAllSqlCmdTabsDisconnected,
  findReusableSqlCmdTab,
  executeSqlInSqlCmdTab,
  ensureSqlCmdTerminated,
  ensureSqlCmdState,
} from "./sqlcmd-view.js";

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

const uiCtx = {
  get expandedDbs() { return expandedDbs; },
  set expandedDbs(v) { expandedDbs = v; },
  get expandedTables() { return expandedTables; },
  set expandedTables(v) { expandedTables = v; },
  get loadingDbs() { return loadingDbs; },
  set loadingDbs(v) { loadingDbs = v; },
  get loadingTables() { return loadingTables; },
  set loadingTables(v) { loadingTables = v; },
  get selectedTreeKey() { return selectedTreeKey; },
  set selectedTreeKey(v) { selectedTreeKey = v; },
  get treeFilterText() { return treeFilterText; },
  set treeFilterText(v) { treeFilterText = v; },
  get activeWorkbenchView() { return activeWorkbenchView; },
  set activeWorkbenchView(v) { activeWorkbenchView = v; },
  get activeDangerCallback() { return activeDangerCallback; },
  set activeDangerCallback(v) { activeDangerCallback = v; },
  get isLoadingMetadata() { return isLoadingMetadata; },
  set isLoadingMetadata(v) { isLoadingMetadata = v; },
  get metadataLoadTimer() { return metadataLoadTimer; },
  set metadataLoadTimer(v) { metadataLoadTimer = v; },
  get editingTabId() { return editingTabId; },
  set editingTabId(v) { editingTabId = v; },
  get sidebarToggleSeq() { return sidebarToggleSeq; },
  set sidebarToggleSeq(v) { sidebarToggleSeq = v; },
  get sidebarLastExpandedWidth() { return sidebarLastExpandedWidth; },
  set sidebarLastExpandedWidth(v) { sidebarLastExpandedWidth = v; },
  get isNativeTextOrSelectControl() { return isNativeTextOrSelectControl; },
  get bindKeyboardActivatable() { return bindKeyboardActivatable; },
  get syncDockActiveIndicators() { return syncDockActiveIndicators; },
  get setSidebarWidth() { return setSidebarWidth; },
  get closeSidebarOverlay() { return closeSidebarOverlay; },
  get toggleSidebarVisibility() { return toggleSidebarVisibility; },
  get syncSafetyHooksToViews() { return syncSafetyHooksToViews; },
  get syncRunMenuState() { return syncRunMenuState; },
  get updateRunButtonUI() { return updateRunButtonUI; },
  get syncModeButtonsDisabled() { return syncModeButtonsDisabled; },
  get syncModeSegmentedThumb() { return syncModeSegmentedThumb; },
  get updateSafetyUI() { return updateSafetyUI; },
  get updateConnectionUI() { return updateConnectionUI; },
  get renderDatabaseSelector() { return renderDatabaseSelector; },
  get positionMenuSafely() { return positionMenuSafely; },
  get hidePopoverDom() { return hidePopoverDom; },
  get hidePopoverSafe() { return hidePopoverSafe; },
  get hideAllContextMenus() { return hideAllContextMenus; },
  get openInputEditContextMenu() { return openInputEditContextMenu; },
  get handleRefreshApp() { return handleRefreshApp; },
  get openEditorContextMenu() { return openEditorContextMenu; },
  get openSandboxDiffDialog() { return openSandboxDiffDialog; },
  get refreshSandboxDiff() { return refreshSandboxDiff; },
  get commitSandboxFromDiff() { return commitSandboxFromDiff; },
  get openHelpDialog() { return openHelpDialog; },
  get handleDroppedFiles() { return handleDroppedFiles; },
  get persistSettingsLatestWins() { return persistSettingsLatestWins; },
  get flushSettingsPersist() { return flushSettingsPersist; },
  get updateAppearanceAndPersist() { return updateAppearanceAndPersist; },
  get selectAppearancePolarity() { return selectAppearancePolarity; },
  get syncSidebarMicroButton() { return syncSidebarMicroButton; },
  get toggleEyeCareMode() { return toggleEyeCareMode; },
  get setPerfTierAndSave() { return setPerfTierAndSave; },
  get setDockPositionAndSave() { return setDockPositionAndSave; },
  get toggleDarkPreferredTheme() { return toggleDarkPreferredTheme; },
  get adjustUiScale() { return adjustUiScale; },
  get handleModeSwitch() { return handleModeSwitch; },
  get handleDisconnectFlow() { return handleDisconnectFlow; },
  get handleSafeExitFlow() { return handleSafeExitFlow; },
  get openCloseActionDialog() { return openCloseActionDialog; },
  get handleWindowCloseRequest() { return handleWindowCloseRequest; },
  get switchDatabase() { return switchDatabase; },
  get openConnectionsDialog() { return openConnectionsDialog; },
  get refreshConnectionList() { return refreshConnectionList; },
  get openHistoryDialog() { return openHistoryDialog; },
  get toggleHistoryPopover() { return toggleHistoryPopover; },
  get handleEnvCheck() { return handleEnvCheck; },
  get beginTopbarProgress() { return beginTopbarProgress; },
  get endTopbarProgress() { return endTopbarProgress; },
  get activeDangerTarget() { return activeDangerTarget; },
  set activeDangerTarget(v) { activeDangerTarget = v; },
  get activeDirtyCallback() { return activeDirtyCallback; },
  set activeDirtyCallback(v) { activeDirtyCallback = v; },
  get paletteIndex() { return paletteIndex; },
  set paletteIndex(v) { paletteIndex = v; },
  get filteredPaletteActions() { return filteredPaletteActions; },
  set filteredPaletteActions(v) { filteredPaletteActions = v; },
  get paletteLastRenderKey() { return paletteLastRenderKey; },
  set paletteLastRenderKey(v) { paletteLastRenderKey = v; },
};

const {
  pulseNoticeGlow, crossSlideNoticeText, applyNoticeText, clearCenterNotice, showFluentToast, showMessageDialog, setStatus, escapeHtml,
  resolvePaletteContextTarget, getPaletteActions, renderPaletteList, openCommandPalette, closeCommandPalette,
} = Object.assign(uiCtx, createNoticeShortcutsModule(uiCtx));

const {
  beginMetadataLoading, finishMetadataLoading, refreshSchemaMetadata, consumePendingTreeSnapshot,
  focusTreeItemByKey, focusAdjacentTreeItem, focusEdgeTreeItem, filterLoadedTreeDatabases, getTreeHooks,
  openTableDataTab, openTableDesignTab, openErDiagramTab, lazyExpandDatabase, lazyExpandTable, buildCrudTemplateSql, openDynamicTreeContextMenu, renderSchemaTree,
} = Object.assign(uiCtx, createSidebarTreeModule(uiCtx));

const {
  openTabContextMenu, getTabIconSvg, startTabRename, triggerTabEnterMotion, renderTabs, switchTab, addNewTab, openSqlCmdTab, closeTab,
} = Object.assign(uiCtx, createTabsModule(uiCtx));

const {
  getProcessedRows, pickRandomEmptyTips, renderEmptyTipsInto, renderResult, ensureResultTableDelegation, buildResultRowElement, renderResultVirtualWindow, copyResultAs,
} = Object.assign(uiCtx, createResultGridModule(uiCtx));

const {
  openErrorDoctorDialog, applyFixAndRerun, handleFormatSql, handleExplainSql, openSqlPlainDialog,
  initSqlMistakesStore, loadSqlMistakes, saveSqlMistakes, categorizeSqlMistake, recordSqlMistake, formatMistakeTime, renderMistakeBook, switchSummaryTab, clearSqlMistakesLocal, openLearningSummaryDialog,
  openDirtyDecisionDialog, getDangerConfirmVerb, runOrStopSql,
} = Object.assign(uiCtx, createQueryRunnerModule(uiCtx));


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
let lastShownExecMode = null;
let mistakesClearArmed = false;
let mistakesClearTimer = null;
let modeSwitchSeq = 0;

function syncDockActiveIndicators() {
  const activeKeys = {
    "toggle-sidebar": !$("sidebar")?.classList.contains("hidden"),
    "er-diagram": getActiveTab()?.kind === "er-diagram",
    history: !$("history-popover")?.classList.contains("hidden") || Boolean($("dlg-history")?.open),
    "cmd-palette": Boolean($("dlg-command-palette")?.open),
    help: Boolean($("dlg-help")?.open),
    settings: Boolean($("dlg-settings")?.open),
    eyeCare: resolveEffectiveTheme(appState.settings?.appearance?.theme) === "warm-paper",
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

let sidebarToggleLockUntil = 0;

function toggleSidebarVisibility(forceOpen = null) {
  const sidebar = $("sidebar");
  if (!sidebar) return;
  const now = performance.now();
  if (forceOpen === null && now < sidebarToggleLockUntil) return;
  const toggleSeq = ++sidebarToggleSeq;
  const isCollapsedNow = sidebar.classList.contains("hidden");
  const shouldOpen = forceOpen === null ? isCollapsedNow : Boolean(forceOpen);
  if (shouldOpen === !isCollapsedNow) return;
  sidebarToggleLockUntil = now + 120;

  const targetW = Math.max(170, Math.min(520, sidebarLastExpandedWidth || 272));
  const curStyle = captureInterruptedState(sidebar);
  bumpChannelToken("sidebar");
  cancelMotion("sidebar:drawer");

  if (shouldOpen) {
    setSidebarWidth(targetW);
    sidebar.classList.remove("hidden");
    document.documentElement.setAttribute("data-sidebar-collapsed", "false");
    syncSidebarMicroButton(false);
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
  syncSidebarMicroButton(true);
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


const SVG_PLAY = `<svg class="toolbar-svg" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M5.5 4.2C5.5 3.6 6.16 3.23 6.67 3.55L15.42 9.05C15.9 9.35 15.9 10.05 15.42 10.35L6.67 15.85C6.16 16.17 5.5 15.8 5.5 15.2V4.2Z"/></svg>`;
const SVG_STOP = `<svg class="toolbar-svg" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><rect x="5" y="5" width="10" height="10" rx="2"/></svg>`;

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

function updateRunButtonUI(executing, stopPhase = "idle") {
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
    if (stopPhase === "force") {
      btn.disabled = false;
      label.textContent = "强制断开并重置";
      btn.title = "中断超时，点击强制断开卡死连接并重置本地状态";
    } else if (stopPhase === "stopping") {
      btn.disabled = true;
      label.textContent = "中断中…";
      btn.title = "正在发送 KILL QUERY 中断信号（3s 未响应将切换为强制重置）";
    } else {
      btn.disabled = false;
      label.textContent = "停止";
      btn.title = "立即强停正在执行的查询 (KILL QUERY)";
    }
  } else {
    btn.disabled = false;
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
      sandboxBox.classList.remove("hidden");
      sandboxBox.classList.add("is-open", "is-settled");
      sandboxBox.setAttribute("aria-hidden", "false");
      if (commitBtn) commitBtn.disabled = false;
      if (rollbackBtn) rollbackBtn.disabled = false;
      if (!wasOpen || !logicalOpen || hasActiveMotion("sandbox:actions")) {
        interruptAndReplay(
          "sandbox:actions",
          sandboxBox,
          [
            { opacity: 0, transform: "translate3d(0, -6px, 0)" },
            { opacity: 1, transform: "translate3d(0, 0, 0)" },
          ],
          { channel: "runMode", duration: 280, easing: EASE_STRUCTURAL }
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
        sandboxBox.classList.add("hidden");
        return;
      }
      // 收起先淡出（布局保持），播完再折叠；中途重开由 interruptAndReplay 从实时透明度折返
      interruptAndReplay(
        "sandbox:actions",
        sandboxBox,
        [
          { opacity: 1, transform: "translate3d(0, 0, 0)" },
          { opacity: 0, transform: "translate3d(0, -6px, 0)" },
        ],
        {
          channel: "runMode",
          duration: 260,
          easing: EASE_STRUCTURAL,
          onFinish: (aborted) => {
            if (!aborted && sandboxBox.getAttribute("aria-hidden") === "true") {
              sandboxBox.classList.remove("is-open", "is-settled");
              sandboxBox.classList.add("hidden");
            }
          },
        }
      );
    }
  };

  if (!appState.activeConnection) {
    setSandboxExpanded(false);
    dirtyBadge?.classList.add("hidden");
    tooltipEl?.classList.add("hidden");
    modeChip?.classList.add("hidden");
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
    const createDbBtn = $("btn-create-db");
    if (createDbBtn) createDbBtn.disabled = true;
    const sqlcmdBtn = $("btn-open-sqlcmd");
    if (sqlcmdBtn) sqlcmdBtn.disabled = true;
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
  const createDbBtn = $("btn-create-db");
  if (createDbBtn) createDbBtn.disabled = false;
  const sqlcmdBtn = $("btn-open-sqlcmd");
  if (sqlcmdBtn) sqlcmdBtn.disabled = false;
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


function openEditorContextMenu(x, y) {
  dismissCompletion();
  hideAllContextMenus();
  const menu = $("editor-context-menu");
  const hasSel = hasEditorSelection();
  $("ctx-run-label").textContent = hasSel ? "运行选中 SQL" : "运行当前语句";
  menu.querySelector('[data-action="cut"]').disabled = !hasSel;
  menu.querySelector('[data-action="copy"]').disabled = !hasSel;
  const sqlcmdItem = menu.querySelector('[data-action="run-in-sqlcmd"]');
  if (sqlcmdItem) sqlcmdItem.disabled = !appState.activeConnection;
  positionMenuSafely(menu, x, y);
}

async function runSqlInEditorViaSqlCmd() {
  if (!appState.activeConnection) {
    showFluentToast("请先连接 MySQL 数据库后再在 SQL CMD 中运行", "warn");
    return;
  }
  const selected = getSelectedText();
  const rawSql = selected.trim()
    ? selected.trim()
    : (getSelectedOrCurrentSqlTarget().sql || getAllSqlTarget().sql || "").trim();
  const terminatedSql = ensureSqlCmdTerminated(rawSql);
  if (!terminatedSql) {
    showFluentToast("请先选中或输入要运行的 SQL 语句", "warn");
    focusEditor();
    return;
  }

  const launchAndRun = async () => {
    const conn = appState.activeConnection;
    if (!conn) return;
    const targetDb = conn.database || null;
    let targetTab = findReusableSqlCmdTab(conn.id);
    if (targetTab) {
      switchTab(targetTab.id);
      const tabDb = ensureSqlCmdState(targetTab).database || null;
      if (targetDb && targetDb !== tabDb) {
        const useStmt = `USE \`${targetDb.replace(/`/g, "``")}\`;`;
        await executeSqlInSqlCmdTab(targetTab, useStmt, { onToast: showFluentToast });
      }
      await executeSqlInSqlCmdTab(targetTab, terminatedSql, { onToast: showFluentToast });
    } else {
      targetTab = openSqlCmdTab(targetDb);
      if (targetTab) {
        await executeSqlInSqlCmdTab(targetTab, terminatedSql, { onToast: showFluentToast });
      }
    }
  };

  const mode = appState.safetyState?.mode || "Normal";
  if (mode === "ReadOnly" || mode === "Sandbox") {
    const modeLabel = mode === "ReadOnly" ? "只读" : "沙盒";
    activeDangerTarget = null;
    activeDangerCallback = launchAndRun;
    const titleEl = $("danger-dialog-title");
    if (titleEl) titleEl.textContent = "SQL CMD 安全模式确认";
    $("danger-pre").textContent =
      `SQL CMD 将通过独立命令行连接直接执行，不受当前${modeLabel}模式保护，是否继续？\n\n待执行语句：\n${terminatedSql}`;
    const dangerConfirmBtn = $("btn-danger-confirm");
    if (dangerConfirmBtn) dangerConfirmBtn.textContent = "继续在 SQL CMD 中执行";
    $("dlg-danger-confirm").showModal();
    requestAnimationFrame(() => $("btn-danger-cancel")?.focus());
    setStatus("等待 SQL CMD 绕过安全模式确认...");
    return;
  }

  await launchAndRun();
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
    const totalAffected = (changes || []).reduce(
      (sum, c) => sum + Number(c.totalAffected || c.rows?.length || 0),
      0
    );
    const hasTruncated = (changes || []).some((c) => Boolean(c.truncated));
    if (!changes || changes.length === 0) {
      summaryEl.textContent = appState.safetyState?.hasUncommitted
        ? "本次沙盒事务已暂存改动，但暂未采集到可逐字段对比的行数据；可先回滚或继续修改后再查看。"
        : "当前沙盒事务没有未提交改动。";
      listEl.innerHTML = `<div class="diff-empty">暂无可以展示的变更对比</div>`;
      return;
    }
    summaryEl.textContent = hasTruncated
      ? `已展示前 500 行变更样本（本次沙盒事务共 ${changes.length} 条写操作，累计影响 ${totalAffected} 行）。绿色为新增行，黄色为修改字段，红色为删除行。`
      : `本次沙盒事务共 ${changes.length} 条写操作，采集到 ${totalRows} 行前后对比。绿色为新增行，黄色为修改字段，红色为删除行。`;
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
    const metaBadges = [
      item.version ? `<span class="help-card-meta">${escapeHtml(item.version)}</span>` : "",
      item.risk ? `<span class="help-card-meta is-${item.risk === "高危" ? "danger" : item.risk === "慎用" ? "warn" : "safe"}">${escapeHtml(item.risk)}</span>` : "",
    ].join("");
    head.innerHTML = `
      <h4>${highlightMatches(item.title, query)}</h4>
      <div class="help-card-badges">
        ${metaBadges}
        <span class="help-card-cat">${escapeHtml(catMap[item.cat] || item.cat)}</span>
      </div>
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

    updateDeterminateProgress("csv", { percent: 0, visible: false });
    syncCustomSelectsIn($("dlg-csv-import"));
    $("dlg-csv-import").showModal();
    setStatus("CSV 编码与列类型预览已就绪");
  } catch (e) {
    showMessageDialog("CSV 导入预检被拦截或失败", String(e));
  }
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
  const cur = normalizeThemeKey(appState.settings.appearance?.theme || "light");
  const prefRaw = normalizeThemeKey(appState.settings.appearance?.preferred_theme || "light");
  const pref = prefRaw && !resolveIsDark(prefRaw) && prefRaw !== "warm-paper" ? prefRaw : "light";
  const nextTheme = targetDark ? (resolveIsDark(cur) ? cur : "dark") : pref;

  setEyeCarePrevTheme(null);
  const nextSettings = JSON.parse(JSON.stringify(appState.settings));
  if (!resolveIsDark(cur) && cur !== "warm-paper" && targetDark) {
    nextSettings.appearance.preferred_theme = cur;
  }
  const prevId = resolveEffectiveTheme(cur);
  const nextId = resolveEffectiveTheme(nextTheme);
  nextSettings.appearance.theme = nextTheme;
  nextSettings.appearance.eye_care = nextId === "warm-paper";
  if (nextSettings.appearance.gradient_follow_theme !== false) {
    const themeGrad = THEME_GRADIENT_PRESETS[nextId] || THEME_GRADIENT_PRESETS.light;
    nextSettings.appearance.bg_gradient_id = `theme:${nextId}`;
    nextSettings.appearance.bg_gradient_start = themeGrad.start;
    nextSettings.appearance.bg_gradient_end = themeGrad.end;
    nextSettings.appearance.bg_gradient_angle = themeGrad.angle;
  }
  appState.settings = nextSettings;
  runViewTransition(
    () => {
      applyVisualSettings(nextSettings);
      syncDockActiveIndicators();
    },
    { originCoords, prevThemeId: prevId, nextThemeId: nextId }
  );
  setStatus(`主题已切换为：${THEME_LABELS[nextTheme] || nextTheme}`);
  persistSettingsLatestWins(nextSettings);
}

function syncSidebarMicroButton(collapsed) {
  const btn = $("btn-sidebar-micro-expand");
  if (!btn) return;
  const label = collapsed ? "展开对象浏览器 (Ctrl+B)" : "收起对象浏览器 (Ctrl+B)";
  btn.title = label;
  btn.setAttribute("aria-label", label);
  btn.setAttribute("aria-expanded", collapsed ? "false" : "true");
}

async function toggleEyeCareMode(originCoords = null) {
  if (!appState.settings) return;
  const cur = normalizeThemeKey(appState.settings.appearance?.theme || "light");
  const isCurrentlyEyeCare = resolveEffectiveTheme(cur) === "warm-paper";
  let nextTheme;
  if (isCurrentlyEyeCare) {
    const prev = getEyeCarePrevTheme();
    nextTheme = prev && prev !== "warm-paper" ? prev : "light";
    setEyeCarePrevTheme(null);
  } else {
    setEyeCarePrevTheme(cur);
    nextTheme = "warm-paper";
  }

  const nextSettings = JSON.parse(JSON.stringify(appState.settings));
  const prevId = resolveEffectiveTheme(cur);
  const nextId = resolveEffectiveTheme(nextTheme);
  nextSettings.appearance.theme = nextTheme;
  nextSettings.appearance.eye_care = nextId === "warm-paper";
  if (nextSettings.appearance.gradient_follow_theme !== false) {
    const themeGrad = THEME_GRADIENT_PRESETS[nextId] || THEME_GRADIENT_PRESETS.light;
    nextSettings.appearance.bg_gradient_id = `theme:${nextId}`;
    nextSettings.appearance.bg_gradient_start = themeGrad.start;
    nextSettings.appearance.bg_gradient_end = themeGrad.end;
    nextSettings.appearance.bg_gradient_angle = themeGrad.angle;
  }
  appState.settings = nextSettings;
  runViewTransition(
    () => {
      applyVisualSettings(nextSettings);
      syncDockActiveIndicators();
    },
    { originCoords, prevThemeId: prevId, nextThemeId: nextId }
  );
  setStatus(
    nextId === "warm-paper"
      ? `已开启护眼模式：${THEME_LABELS["warm-paper"] || "暖雾小猫"}`
      : `已关闭护眼模式，恢复为：${THEME_LABELS[nextTheme] || nextTheme}`
  );
  persistSettingsLatestWins(nextSettings);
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
    markAllSqlCmdTabsDisconnected();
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
    $("cf-env").value = "neutral";
    if ($("cf-auto-readonly")) $("cf-auto-readonly").checked = true;
    if ($("cf-allow-local-infile")) $("cf-allow-local-infile").checked = false;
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
  if ($("cf-allow-local-infile")) $("cf-allow-local-infile").checked = Boolean(conn.allowLocalInfile);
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
    allowLocalInfile: $("cf-allow-local-infile") ? Boolean($("cf-allow-local-infile").checked) : false,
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

let topbarProgressDepth = 0;

function beginTopbarProgress() {
  topbarProgressDepth += 1;
  $("topbar-stream-progress")?.classList.add("is-active");
}

function endTopbarProgress() {
  topbarProgressDepth = Math.max(0, topbarProgressDepth - 1);
  if (topbarProgressDepth === 0) {
    $("topbar-stream-progress")?.classList.remove("is-active");
  }
}

async function connectById(id, { targetDatabase = null, isAutoReconnect = false } = {}) {
  setStatus(isAutoReconnect ? "正在自动恢复上次连接..." : "正在连接 MySQL...");
  beginTopbarProgress();
  let info;
  try {
    markAllSqlCmdTabsDisconnected();
    info = await api.connectDb(id);
    if (targetDatabase && targetDatabase !== info.database) {
      try {
        await api.useDatabase(targetDatabase);
        info.database = targetDatabase;
      } catch {
        // 若上次库已被删除，保留当前连接默认库，不阻断连接恢复
      }
    }
  } finally {
    endTopbarProgress();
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

  // 点击抽屉外工作区空白处收起悬浮侧栏（捕获阶段处理，白名单豁免展开胶囊/顶栏/Dock 按钮，防止与 click 二次触发竞态）
  document.addEventListener("pointerdown", (ev) => {
    if (draggingV || !sidebar || sidebar.classList.contains("hidden")) return;
    if (window.innerWidth > 960 && document.documentElement.getAttribute("data-sidebar-pinned") === "true") return;
    const t = ev.target;
    if (!(t instanceof Node)) return;
    if (sidebar.contains(t)) return;
    if (t instanceof Element && t.closest('#btn-sidebar-micro-expand, #btn-toggle-sidebar, [data-dock-action="toggle-sidebar"], #resizer-v, dialog[open], [popover]')) {
      return;
    }
    if (t instanceof Element && t.closest(".workspace")) {
      closeSidebarOverlay();
    }
  }, { capture: true });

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
    dismissCompletion();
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
  ensureSqlCmdListeners();
  initSqlMistakesStore().catch(() => {});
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
    onToggleEyeCare: (origin) => toggleEyeCareMode(origin),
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
        const dynMenu = $("dynamic-context-menu");
        const wasOpenByMe =
          dynMenu &&
          !dynMenu.classList.contains("hidden") &&
          dynMenu.dataset.closing !== "1" &&
          sharedContextMenu.state?.triggerEl === btn;
        hideAllContextMenus();
        if (wasOpenByMe) return;
        const tab = getActiveTab();
        const canExport = Boolean(
          (tab?.kind === "table-data" && activeWorkbenchView?.exportCurrentView) ||
            (tab?.result && tab.result.kind === "rows")
        );
        sharedContextMenu.mount($("dynamic-context-menu"), {
          triggerEl: btn,
          anchorEl: btn,
          gap: 10,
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
    const explicitSnap = consumePendingTreeSnapshot();
    const hadPrevMeta = Boolean(appState.metadata?.databases?.length);
    const treeElNow = $("schema-tree");
    const snap =
      explicitSnap ||
      (hadPrevMeta
        ? {
            expandedDbs: new Set(expandedDbs),
            expandedTables: new Set(expandedTables),
            selectedKey: selectedTreeKey,
            scrollTop: treeElNow ? treeElNow.scrollTop : 0,
          }
        : null);
    appState.metadata = meta;
    const validDbs = new Set(meta.databases || []);
    if (appState.activeConnection?.database && !validDbs.has(appState.activeConnection.database)) {
      appState.activeConnection.database = null;
    }
    if (snap) {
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
    if (!hadPrevMeta || explicitSnap) {
      setStatus(`数据库列表加载完成（${meta.databases.length} 个库，展开时按需懒加载表与字段）`);
    }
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

    const curTheme = normalizeThemeKey(appState.settings?.appearance?.theme || "light");
    const isDarkNow = resolveIsDark(curTheme);
    const isEyeNow = resolveEffectiveTheme(curTheme) === "warm-paper";
    menu.querySelector('[data-more-theme="light"]')?.classList.toggle("is-active", !isDarkNow && !isEyeNow);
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
      else if (opt === "eye-care") await toggleEyeCareMode(origin);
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
    if (!btn || btn.dataset.summaryTab === uiCtx.summaryActiveTab) return;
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
    clearSqlMistakesLocal();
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
    updateDeterminateProgress("csv", {
      percent: 15,
      text: "正在自动建表并流式批量导入 CSV...",
      visible: true,
    });
    setStatus("正在自动建表并流式批量导入 CSV...");
    try {
      const res = await api.executeCsvImport(payload);
      updateDeterminateProgress("csv", {
        percent: 100,
        text: `CSV 导入完成：${res.database}.${res.tableName}（共 ${res.importedRows} 行）`,
        visible: true,
      });
      $("dlg-csv-import").close();
      activeCsvPreview = null;
      setStatus(`CSV 导入完成：${res.database}.${res.tableName}（共 ${res.importedRows} 行，耗时 ${res.elapsedMs} ms）`);
      const meta = await api.getMetadata();
      appState.metadata = meta;
      renderSchemaTree();
      updateEditorSchema(meta, appState.activeConnection?.database);
    } catch (e) {
      updateDeterminateProgress("csv", { percent: 0, visible: false });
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

  $("dlg-danger-confirm")?.addEventListener("close", () => {
    activeDangerTarget = null;
    activeDangerCallback = null;
    const titleEl = $("danger-dialog-title");
    if (titleEl) titleEl.textContent = "高危操作二次确认";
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
      !ev.target.closest("#btn-import-export") &&
      !ev.target.closest('[data-dock-action="import-export"]') &&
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
  window.addEventListener("blur", () => {
    dismissCompletion();
    hideAllContextMenus();
  });
  const onWindowResize = createRafThrottled(() => {
    dismissCompletion();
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
  let schemaAutoRefreshTimer = null;
  window.addEventListener("cuesql:schema-maybe-changed", () => {
    if (!appState.activeConnection) return;
    if (schemaAutoRefreshTimer) clearTimeout(schemaAutoRefreshTimer);
    schemaAutoRefreshTimer = setTimeout(() => {
      schemaAutoRefreshTimer = null;
      if (appState.activeConnection) {
        api.refreshMetadata().catch(() => {});
      }
    }, 450);
  });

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
    } else if (action === "run-in-sqlcmd") {
      await runSqlInEditorViaSqlCmd();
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

  document.addEventListener("click", (ev) => {
    const btn = ev.target instanceof Element ? ev.target.closest("[data-close]") : null;
    if (!btn) return;
    const dlg = btn.closest("dialog") || (btn.dataset.close ? $(btn.dataset.close) : null);
    dlg?.close?.();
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
      dismissCompletion();
      await openSettingsDialog();
    } else if (ev.ctrlKey && !ev.shiftKey && ev.key.toLowerCase() === "k") {
      ev.preventDefault();
      dismissCompletion();
      openCommandPalette();
    } else if (ev.ctrlKey && !ev.shiftKey && ev.key.toLowerCase() === "l") {
      ev.preventDefault();
      dismissCompletion();
      await openLearningSummaryDialog(false);
    } else if (ev.ctrlKey && !ev.shiftKey && ev.key.toLowerCase() === "e") {
      ev.preventDefault();
      dismissCompletion();
      await handleExplainSql();
    } else if (ev.ctrlKey && ev.shiftKey && ev.key.toLowerCase() === "f") {
      ev.preventDefault();
      await handleFormatSql();
    } else if (ev.ctrlKey && !ev.shiftKey && ev.key.toLowerCase() === "n") {
      ev.preventDefault();
      dismissCompletion();
      addNewTab();
    } else if (ev.ctrlKey && !ev.shiftKey && ev.key.toLowerCase() === "o") {
      ev.preventDefault();
      dismissCompletion();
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
  const initCollapsed = $("sidebar")?.classList.contains("hidden");
  document.documentElement.setAttribute("data-sidebar-collapsed", initCollapsed ? "true" : "false");
  syncSidebarMicroButton(Boolean(initCollapsed));
  $("btn-sidebar-micro-expand")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    toggleSidebarVisibility();
  });
  $("btn-open-sqlcmd")?.addEventListener("click", () => {
    openSqlCmdTab();
  });
  $("btn-create-db")?.addEventListener("click", () => {
    openCreateDatabaseDialog({ onSwitchDatabase: switchDatabase });
  });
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
