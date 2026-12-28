// macOS 风格可配置悬浮 Dock（统一接入 motion.js）

import {
  animateFlip,
  cancelMotionsByPrefix,
  createRafThrottled,
  getMotionPreset,
  runMotion,
  shouldSkipMotion,
  interruptAndReplay,
  captureInterruptedState,
  hasActiveMotion,
  preemptChannelClones,
  trackChannelClone,
  stripCloneGlass,
  EASE_STRUCTURAL,
} from "./motion.js";

const ICON_CAT_BRAND = `<svg class="dock-brand-svg" viewBox="0 0 32 32" fill="none" aria-hidden="true"><path d="M20.5 7.5C18.5 6.3 15.7 5.9 12.8 6.8C8.8 8 6.8 11.8 7 16C7.3 21.3 11.4 24.5 16.5 24.2C19.3 24 21.7 22.6 22.8 20" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M13 14.5L12.6 11.2L15.6 13.1H19.4L22.4 11.2L22 14.5C23.1 15.7 23.6 17.3 23 19C22.2 21 19.8 22 17.5 22C15.2 22 12.8 21 12 19C11.4 17.3 11.9 15.7 13 14.5Z" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M14.7 16.7C15.1 16.2 15.7 16.2 16.1 16.7M18.9 16.7C19.3 16.2 19.9 16.2 20.3 16.7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICON_SIDEBAR = `<svg class="toolbar-svg" viewBox="0 0 20 20" fill="none" aria-hidden="true"><rect x="3" y="4" width="14" height="12" rx="2.2" stroke="currentColor" stroke-width="1.7"/><path d="M8 4.2V15.8" stroke="currentColor" stroke-width="1.7"/></svg>`;
const ICON_NEW_TAB = `<svg class="toolbar-svg" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M10 4.5V15.5M4.5 10H15.5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/></svg>`;
const ICON_HISTORY = `<svg class="toolbar-svg" viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="6.5" stroke="currentColor" stroke-width="1.7"/><path d="M10 6.5V10.2L12.5 11.7" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`;
const ICON_PALETTE = `<svg class="toolbar-svg" viewBox="0 0 20 20" fill="none" aria-hidden="true"><rect x="3" y="4.5" width="14" height="11" rx="2.5" stroke="currentColor" stroke-width="1.7"/><path d="M6.5 8.5L9 10.5L6.5 12.5M10.5 12.5H13.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICON_ER = `<svg class="toolbar-svg" viewBox="0 0 20 20" fill="none" aria-hidden="true"><rect x="2.6" y="3.5" width="5.6" height="4.8" rx="1.2" stroke="currentColor" stroke-width="1.65"/><rect x="11.8" y="11.7" width="5.6" height="4.8" rx="1.2" stroke="currentColor" stroke-width="1.65"/><path d="M8.2 5.9H10.2V14.1H11.8" stroke="currentColor" stroke-width="1.65" stroke-linecap="round"/></svg>`;
const ICON_IMPORT_EXPORT = `<svg class="toolbar-svg" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M10 3.8V11.8M7 6.8L10 3.8L13 6.8M4.5 13V15.2C4.5 15.9 5.1 16.5 5.8 16.5H14.2C14.9 16.5 15.5 15.9 15.5 15.2V13" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICON_HELP = `<svg class="toolbar-svg" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M4 3.75H8.5C9.6 3.75 10 4.4 10 5.3V16.25C10 15.5 9.35 14.95 8.5 14.95H4C3.45 14.95 3 14.5 3 13.95V4.75C3 4.2 3.45 3.75 4 3.75Z" stroke="currentColor" stroke-width="1.7"/><path d="M16 3.75H11.5C10.4 3.75 10 4.4 10 5.3V16.25C10 15.5 10.65 14.95 11.5 14.95H16C16.55 14.95 17 14.5 17 13.95V4.75C17 4.2 16.55 3.75 16 3.75Z" stroke="currentColor" stroke-width="1.7"/></svg>`;
const ICON_SETTINGS = `<svg class="toolbar-svg" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M8.6 2.6H11.4L11.85 4.45C12.38 4.63 12.88 4.92 13.32 5.29L15.12 4.65L16.52 7.08L15.05 8.34C15.15 8.88 15.15 9.44 15.05 9.98L16.52 11.24L15.12 13.67L13.32 13.03C12.88 13.4 12.38 13.69 11.85 13.87L11.4 15.72H8.6L8.15 13.87C7.62 13.69 7.12 13.4 6.68 13.03L4.88 13.67L3.48 11.24L4.95 9.98C4.85 9.44 4.85 8.88 4.95 8.34L3.48 7.08L4.88 4.65L6.68 5.29C7.12 4.92 7.62 4.63 8.15 4.45L8.6 2.6Z" transform="translate(0 0.84)" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/><circle cx="10" cy="10" r="2.25" stroke="currentColor" stroke-width="1.65"/></svg>`;
const ICON_MORE = `<svg class="toolbar-svg" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><circle cx="4.5" cy="10" r="1.4"/><circle cx="10" cy="10" r="1.4"/><circle cx="15.5" cy="10" r="1.4"/></svg>`;

const BRAND_GROUP = [
  { id: "toggle-sidebar", label: "收起/展开对象栏", shortcut: "Ctrl+B", icon: ICON_SIDEBAR },
];

const WORKSPACE_GROUP = [
  { id: "new-tab", label: "新建查询", shortcut: "Ctrl+N", icon: ICON_NEW_TAB },
  { id: "history", label: "查询历史", shortcut: "Ctrl+O", icon: ICON_HISTORY },
  { id: "cmd-palette", label: "命令面板", shortcut: "Ctrl+K", icon: ICON_PALETTE },
  { id: "er-diagram", label: "ER 关系图", shortcut: "ER", icon: ICON_ER },
  { id: "import-export", label: "导入 / 导出", shortcut: "SQL/CSV", icon: ICON_IMPORT_EXPORT },
];

const SYSTEM_GROUP = [
  { id: "help", label: "命令手册", shortcut: "F1", icon: ICON_HELP },
  { id: "settings", label: "设置中心", shortcut: "Ctrl+,", icon: ICON_SETTINGS },
  { id: "more", label: "更多功能", shortcut: "Menu", icon: ICON_MORE, hasUpdateDot: true },
];

let dockAc = null;
let dockHandlers = {};
let currentState = {
  dockPosition: "bottom",
  dockIdleFade: true,
  perfTier: "eco",
  isDark: false,
  eyeCare: false,
  showTooltips: true,
  hasUpdateDot: false,
  activeKeys: {},
};
let hoverRafHandler = null;
let dockIdleTimer = null;
let dockChoreoToken = 0;
let dockChoreoActive = false;
let dockChoreoTimer = null;
let dockBooted = false;
let dockSwitchCooldownUntil = 0;
const DOCK_SWITCH_COOLDOWN_MS = 280;

export function tryAcquireDockSwitchLock(ms = DOCK_SWITCH_COOLDOWN_MS) {
  const now = performance.now();
  if (now < dockSwitchCooldownUntil) return false;
  dockSwitchCooldownUntil = now + ms;
  return true;
}

export function triggerDockAction(act, btn, ev) {
  return dockHandlers.onAction?.(act, btn, ev);
}
let isDockHovered = false;
let hasOpenDockPopover = false;
const dockStaggerTimers = [];
const DOCK_IDLE_DELAY_MS = 3000;

export function setDockPopoverOpen(open) {
  hasOpenDockPopover = Boolean(open);
  const dockEl = $("cuesql-dock");
  if (!dockEl) return;
  if (hasOpenDockPopover) {
    wakeDock(dockEl);
  } else if (!isDockHovered) {
    scheduleDockIdleFade(dockEl);
  }
}

function $(id) {
  return document.getElementById(id);
}

function buildDockButtonHtml(item) {
  const dot = item.hasUpdateDot
    ? `<span id="dock-more-update-dot" class="update-dot update-dot-corner ${currentState.hasUpdateDot ? "" : "hidden"}" aria-hidden="true"></span>`
    : "";
  return `
    <button
      type="button"
      class="dock-btn"
      data-dock-action="${item.id}"
      data-dock-label="${item.label}"
      data-dock-shortcut="${item.shortcut}"
      aria-label="${item.label}"
      ${item.id === "more" ? 'aria-haspopup="menu" aria-expanded="false"' : ""}
    >
      <span class="dock-btn-visual">${item.icon}</span>
      <span class="dock-active-dot" aria-hidden="true"></span>
      ${dot}
    </button>
  `;
}

function renderDockMarkup(dockEl) {
  dockEl.innerHTML = `
    <div class="dock-top-cluster">
      <div class="dock-group dock-group-brand">
        <div class="dock-brand-emblem" title="CueSQL">${ICON_CAT_BRAND}</div>
        ${BRAND_GROUP.map(buildDockButtonHtml).join("")}
      </div>
      <div class="dock-divider" role="separator"></div>
      <div class="dock-group dock-group-workspace">
        ${WORKSPACE_GROUP.map(buildDockButtonHtml).join("")}
      </div>
    </div>
    <div class="dock-flex-spacer" aria-hidden="true"></div>
    <div class="dock-divider dock-divider-tail" role="separator"></div>
    <div class="dock-group dock-group-system">
      ${buildDockButtonHtml(SYSTEM_GROUP[0])}
      ${buildDockButtonHtml(SYSTEM_GROUP[1])}
      ${buildDockButtonHtml(SYSTEM_GROUP[2])}
    </div>
  `;
}

function resetDockMagnification(dockEl) {
  if (!dockEl) return;
  dockEl.classList.remove("is-magnifying");
  dockEl.querySelectorAll(".dock-btn-visual").forEach((el) => {
    el.style.removeProperty("--dock-scale");
    el.style.removeProperty("--dock-tx");
    el.style.removeProperty("--dock-ty");
  });
}

function hideDockTooltip() {
  const tip = $("dock-tooltip");
  if (tip) tip.classList.add("hidden");
}

function showDockTooltipFor(btn) {
  if (!currentState.showTooltips) return;
  const tip = $("dock-tooltip");
  if (!tip || !btn) return;
  const label = btn.dataset.dockLabel;
  if (!label) return;
  const shortcut = btn.dataset.dockShortcut || "";
  tip.innerHTML = shortcut
    ? `<span>${label}</span><kbd>${shortcut}</kbd>`
    : `<span>${label}</span>`;
  tip.classList.remove("hidden");

  const r = btn.getBoundingClientRect();
  const tr = tip.getBoundingClientRect();
  const tw = tr.width || 110;
  const th = tr.height || 26;

  let left = r.left + r.width / 2 - tw / 2;
  let top = r.top - th - 10;
  if (currentState.dockPosition === "left") {
    left = Math.min(window.innerWidth - tw - 8, r.right + 10);
    top = Math.max(8, Math.min(r.top + r.height / 2 - th / 2, window.innerHeight - th - 8));
  } else {
    left = Math.max(8, Math.min(left, window.innerWidth - tw - 8));
    top = Math.max(8, top);
  }
  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
}

function updateLiquidMagnification(dockEl, clientX, clientY) {
  if (shouldSkipMotion()) return;

  dockEl.classList.add("is-magnifying");
  const isVertical = currentState.dockPosition === "left";
  const pointerCoord = isVertical ? clientY : clientX;
  const sigma = 46;
  const maxExtraScale = 0.22;

  dockEl.querySelectorAll(".dock-btn").forEach((btn) => {
    const visual = btn.querySelector(".dock-btn-visual");
    if (!visual) return;
    const rect = btn.getBoundingClientRect();
    const center = isVertical ? rect.top + rect.height / 2 : rect.left + rect.width / 2;
    const dist = Math.abs(pointerCoord - center);
    const weight = Math.exp(-(dist * dist) / (2 * sigma * sigma));
    const scale = 1 + maxExtraScale * weight;
    const lift = -(weight * 5.5);

    visual.style.setProperty("--dock-scale", scale.toFixed(3));
    if (isVertical) {
      visual.style.setProperty("--dock-tx", `${lift.toFixed(2)}px`);
      visual.style.setProperty("--dock-ty", "0px");
    } else {
      visual.style.setProperty("--dock-tx", "0px");
      visual.style.setProperty("--dock-ty", `${lift.toFixed(2)}px`);
    }
  });
}

function clearDockIdleTimer() {
  if (dockIdleTimer) {
    clearTimeout(dockIdleTimer);
    dockIdleTimer = null;
  }
}

function shouldEnableDockIdleFade(dockEl) {
  if (!dockEl || currentState.dockPosition === "top") return false;
  if (!currentState.dockIdleFade) return false;
  if (shouldSkipMotion()) return false;
  return true;
}

function wakeDock(dockEl) {
  clearDockIdleTimer();
  if (!dockEl) return;
  const wasIdle = dockEl.classList.contains("is-idle");
  dockEl.classList.remove("is-idle");
  const curOpacity = parseFloat(getComputedStyle(dockEl).opacity);
  const startOp = Number.isFinite(curOpacity) ? curOpacity : 1;
  dockEl.style.opacity = "";
  if ((wasIdle || startOp < 0.99) && !shouldSkipMotion()) {
    runMotion(
      "dock-idle:fade",
      dockEl,
      [{ opacity: startOp }, { opacity: 1 }],
      { duration: 220, fill: "none", easing: "cubic-bezier(0.22, 1, 0.36, 1)" }
    );
  }
}

function scheduleDockIdleFade(dockEl) {
  clearDockIdleTimer();
  if (!dockEl) return;
  if (!shouldEnableDockIdleFade(dockEl) || isDockHovered || hasOpenDockPopover) {
    wakeDock(dockEl);
    return;
  }
  dockIdleTimer = setTimeout(() => {
    dockIdleTimer = null;
    if (!shouldEnableDockIdleFade(dockEl) || isDockHovered || hasOpenDockPopover) return;
    if (dockEl.contains(document.activeElement)) return;
    dockEl.classList.add("is-idle");
    const curOpacity = parseFloat(getComputedStyle(dockEl).opacity);
    const startOp = Number.isFinite(curOpacity) ? curOpacity : 1;
    if (shouldSkipMotion()) {
      dockEl.style.opacity = "0.38";
      return;
    }
    dockEl.style.opacity = "0.38";
    runMotion(
      "dock-idle:fade",
      dockEl,
      [{ opacity: startOp }, { opacity: 0.38 }],
      { duration: 380, fill: "none", easing: "cubic-bezier(0.22, 1, 0.36, 1)" }
    );
  }, DOCK_IDLE_DELAY_MS);
}

function isActionActive(map, act) {
  if (!map) return false;
  if (map instanceof Set) return map.has(act);
  return Boolean(map[act]);
}

function syncActiveDots(dockEl) {
  const map = currentState.activeKeys || {};
  if (dockEl) {
    dockEl.querySelectorAll(".dock-btn[data-dock-action]").forEach((btn) => {
      const act = btn.dataset.dockAction;
      btn.classList.toggle("is-active", isActionActive(map, act));
    });
  }
  document.querySelectorAll(".toolbar-dock-managed [data-dock-action]").forEach((btn) => {
    const act = btn.dataset.dockAction;
    const active = isActionActive(map, act);
    btn.classList.toggle("is-active", active);
    if (btn.hasAttribute("aria-pressed")) {
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    }
  });
}

function bindDockEvents(dockEl) {
  if (dockAc) {
    dockAc.abort();
    dockAc = null;
  }
  if (hoverRafHandler) {
    hoverRafHandler.cancel();
    hoverRafHandler = null;
  }
  if (!dockEl || currentState.dockPosition === "top") return;

  dockAc = new AbortController();
  const { signal } = dockAc;

  hoverRafHandler = createRafThrottled((clientX, clientY) => {
    updateLiquidMagnification(dockEl, clientX, clientY);
  });

  dockEl.addEventListener(
    "click",
    (ev) => {
      const btn = ev.target.closest("button[data-dock-action]");
      if (!btn) return;
      ev.stopPropagation();
      hideDockTooltip();
      const act = btn.dataset.dockAction;
      dockHandlers.onAction?.(act, btn, ev);
    },
    { signal }
  );

  dockEl.addEventListener(
    "pointerenter",
    () => {
      isDockHovered = true;
      wakeDock(dockEl);
    },
    { signal }
  );
  dockEl.addEventListener(
    "pointerdown",
    () => {
      isDockHovered = true;
      wakeDock(dockEl);
    },
    { signal }
  );

  dockEl.addEventListener(
    "pointermove",
    (ev) => {
      const btn = ev.target.closest("button[data-dock-action]");
      if (btn) showDockTooltipFor(btn);
      else hideDockTooltip();

      hoverRafHandler(ev.clientX, ev.clientY);
    },
    { signal }
  );

  dockEl.addEventListener(
    "pointerleave",
    (ev) => {
      if (ev.relatedTarget instanceof Node && dockEl.contains(ev.relatedTarget)) return;
      isDockHovered = false;
      hoverRafHandler?.cancel();
      hideDockTooltip();
      resetDockMagnification(dockEl);
      scheduleDockIdleFade(dockEl);
    },
    { signal }
  );

  dockEl.addEventListener(
    "focusin",
    (ev) => {
      wakeDock(dockEl);
      const btn = ev.target.closest("button[data-dock-action]");
      if (btn) showDockTooltipFor(btn);
    },
    { signal }
  );

  dockEl.addEventListener(
    "focusout",
    (ev) => {
      if (!dockEl.contains(ev.relatedTarget)) {
        hideDockTooltip();
        scheduleDockIdleFade(dockEl);
      }
    },
    { signal }
  );
}

function clearDockStaggerTimers() {
  while (dockStaggerTimers.length) {
    clearTimeout(dockStaggerTimers.pop());
  }
}

function getManagedToolbarItems() {
  const managedEl = document.querySelector(".toolbar-dock-managed");
  if (!managedEl) return [];
  return Array.from(managedEl.querySelectorAll("button, .toolbar-divider")).filter(
    (el) => el.offsetParent !== null || getComputedStyle(el).display !== "none"
  );
}

function getDockFlipElements() {
  return [
    $("btn-run-stop"),
    $("mode-segmented"),
    $("sandbox-actions"),
    $("center-notice-pill"),
  ].filter(Boolean);
}

function clearDockExitClones() {
  preemptChannelClones("dockLayout");
  document.querySelectorAll('[data-dock-exit-clone="1"]').forEach((el) => el.remove());
}

function createDockExitClone(dockEl, visual = null) {
  if (!dockEl || !dockEl.isConnected) return null;
  const rect = visual?.rect || dockEl.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const clone = dockEl.cloneNode(true);
  clone.removeAttribute("id");
  clone.querySelectorAll("[id]").forEach((n) => n.removeAttribute("id"));
  clone.setAttribute("aria-hidden", "true");
  clone.setAttribute("data-dock-exit-clone", "1");
  clone.style.pointerEvents = "none";
  clone.style.position = "fixed";
  clone.style.left = `${rect.left}px`;
  clone.style.top = `${rect.top}px`;
  clone.style.width = `${rect.width}px`;
  clone.style.height = `${rect.height}px`;
  clone.style.right = "auto";
  clone.style.bottom = "auto";
  clone.style.margin = "0";
  clone.style.transform = "translate3d(0, 0, 0)";
  clone.style.opacity = visual?.opacity || "1";
  clone.style.zIndex = "59";
  stripCloneGlass(clone);
  document.body.appendChild(clone);
  trackChannelClone("dockLayout", clone, "dock:exit-clone");
  return clone;
}

function createTopbarManagedClone() {
  const managedEl = document.querySelector(".toolbar-dock-managed");
  if (!managedEl || !managedEl.isConnected) return null;
  const rect = managedEl.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const clone = managedEl.cloneNode(true);
  clone.removeAttribute("id");
  clone.querySelectorAll("[id]").forEach((n) => n.removeAttribute("id"));
  clone.setAttribute("aria-hidden", "true");
  clone.setAttribute("data-dock-exit-clone", "1");
  clone.style.pointerEvents = "none";
  clone.style.position = "fixed";
  clone.style.left = `${rect.left}px`;
  clone.style.top = `${rect.top}px`;
  clone.style.width = `${rect.width}px`;
  clone.style.height = `${rect.height}px`;
  clone.style.margin = "0";
  clone.style.display = "inline-flex";
  clone.style.alignItems = "center";
  clone.style.zIndex = "59";
  stripCloneGlass(clone);
  document.body.appendChild(clone);
  trackChannelClone("dockLayout", clone, "dock:top-exit-clone");
  return clone;
}

function cancelDockChoreography() {
  dockChoreoToken += 1;
  dockChoreoActive = false;
  if (dockChoreoTimer) {
    clearTimeout(dockChoreoTimer);
    dockChoreoTimer = null;
  }
  clearDockStaggerTimers();
  cancelMotionsByPrefix("dock:");
  clearDockExitClones();
}

function scheduleDockChoreographyEnd(myToken) {
  if (dockChoreoTimer) clearTimeout(dockChoreoTimer);
  dockChoreoTimer = setTimeout(() => {
    dockChoreoTimer = null;
    if (myToken === dockChoreoToken) dockChoreoActive = false;
  }, 900);
}

function runDockSwitchChoreography(dockEl, prevPos, nextPos) {
  // 第 0 帧读：取消旧编排前捕获 Dock、输出框与工作区的实时视觉状态（Read-Then-Write，零同步回流）
  const dockLive =
    dockEl && dockEl.isConnected && prevPos !== "top"
      ? {
          rect: dockEl.getBoundingClientRect(),
          opacity: captureInterruptedState(dockEl).opacity,
          enterLive: hasActiveMotion("dock:enter") ? captureInterruptedState(dockEl) : null,
        }
      : null;
  const resPane = document.getElementById("result-pane");
  const prevResBottom = resPane ? resPane.getBoundingClientRect().bottom : 0;
  const mainPane =
    prevPos === "left" || nextPos === "left" ? document.querySelector(".main-pane") : null;
  const curMainStyle =
    mainPane && hasActiveMotion("dock:main-center")
      ? captureInterruptedState(mainPane)
      : null;

  cancelDockChoreography();
  const myToken = dockChoreoToken;
  const preset = getMotionPreset();

  if (shouldSkipMotion() || !dockEl || prevPos === nextPos) {
    dockChoreoActive = false;
    dockSwitchCooldownUntil = 0;
    document.documentElement.setAttribute("data-dock-position", nextPos);
    bindDockEvents(dockEl);
    wakeDock(dockEl);
    scheduleDockIdleFade(dockEl);
    return;
  }

  dockChoreoActive = true;
  scheduleDockChoreographyEnd(myToken);
  wakeDock(dockEl);

  // 第一步（写前创建离场视觉替身）：零模糊单实例
  const dockClone =
    prevPos === "bottom" || prevPos === "left" ? createDockExitClone(dockEl, dockLive) : null;
  const topbarClone = prevPos === "top" ? createTopbarManagedClone() : null;

  // 第二步（同一同步帧内）：提交新布局并仅读取一次输出框底边偏移差
  document.documentElement.setAttribute("data-dock-position", nextPos);
  const nextResBottom = resPane ? resPane.getBoundingClientRect().bottom : 0;
  bindDockEvents(dockEl);

  // 左侧展开胶囊随 left Dock ↔ bottom/top Dock 切换执行纯 GPU 进退场
  const microBtn = document.getElementById("btn-sidebar-micro-expand");
  if (microBtn) {
    if (prevPos !== "left" && nextPos === "left") {
      microBtn.classList.add("is-dock-exiting");
      interruptAndReplay(
        "sidebar:micro-expand",
        microBtn,
        [
          { opacity: 1, transform: "translate3d(0, 0, 0)" },
          { opacity: 0, transform: "translate3d(-14px, 0, 0)" },
        ],
        {
          channel: "dockSwitch",
          duration: 280,
          easing: EASE_STRUCTURAL,
          onFinish: (aborted) => {
            if (!aborted) microBtn.classList.remove("is-dock-exiting");
          },
        }
      );
    } else if (prevPos === "left" && nextPos !== "left") {
      microBtn.classList.remove("is-dock-exiting");
      interruptAndReplay(
        "sidebar:micro-expand",
        microBtn,
        [
          { opacity: 0, transform: "translate3d(-14px, 0, 0)" },
          { opacity: 1, transform: "translate3d(0, 0, 0)" },
        ],
        {
          channel: "dockSwitch",
          duration: 280,
          easing: EASE_STRUCTURAL,
        }
      );
    }
  }

  // 左侧 Dock 切换时完整复刻 Dock 入场编排（380ms EASE_STRUCTURAL + fill:"both" + token 守卫 anim.cancel()）
  if (mainPane) {
    const startTransform =
      curMainStyle?.transform && curMainStyle.transform !== "none"
        ? curMainStyle.transform
        : nextPos === "left"
          ? "translate3d(-12px, 0, 0)"
          : "translate3d(12px, 0, 0)";
    const startOpacity =
      curMainStyle?.transform && curMainStyle.transform !== "none"
        ? curMainStyle.opacity || "0.94"
        : "0.94";
    let mainAnim = null;
    mainAnim = runMotion(
      "dock:main-center",
      mainPane,
      [
        { opacity: startOpacity, transform: startTransform },
        { opacity: 1, transform: "translate3d(0, 0, 0)" },
      ],
      {
        duration: 380,
        easing: EASE_STRUCTURAL,
        fill: "both",
        channel: "dockLayout",
        onFinish: () => {
          if (myToken === dockChoreoToken) {
            try {
              mainAnim?.cancel();
            } catch {}
            mainPane.style.removeProperty("opacity");
            mainPane.style.removeProperty("transform");
          }
        },
      }
    );
  }

  // 切换底部 Dock 引起输出框底边上移/回落时，使用纯 GPU translate3d 伪位移顺滑衔接（320ms，零重复累加）
  if (resPane && prevResBottom > 0 && nextResBottom > 0) {
    const startY = prevResBottom - nextResBottom;
    if (Math.abs(startY) >= 1) {
      const clampedY = Math.max(-48, Math.min(48, startY));
      runMotion(
        "dock:result-shift",
        resPane,
        [
          { transform: `translate3d(0, ${clampedY.toFixed(1)}px, 0)` },
          { transform: "translate3d(0, 0, 0)" },
        ],
        {
          duration: 380,
          easing: EASE_STRUCTURAL,
          fill: "none",
          channel: "dockLayout",
          onFinish: () => {
            resPane.style.removeProperty("transform");
          },
        }
      );
    }
  }

  if (dockClone) {
    const outEnd =
      prevPos === "left"
        ? "translate3d(-18px, 0, 0)"
        : "translate3d(0, 18px, 0)";
    runMotion(
      "dock:exit-clone",
      dockClone,
      [
        { opacity: dockClone.style.opacity || "1", transform: "translate3d(0, 0, 0)" },
        { opacity: 0, transform: outEnd },
      ],
      {
        duration: 340,
        fill: "both",
        channel: "dockLayout",
        easing: EASE_STRUCTURAL,
        cleanup: () => dockClone.remove(),
      }
    );
  }

  if (topbarClone) {
    runMotion(
      "dock:top-exit-clone",
      topbarClone,
      [
        { opacity: 1, transform: "translate3d(0, 0, 0)" },
        { opacity: 0, transform: "translate3d(0, -3px, 0)" },
      ],
      {
        duration: 340,
        fill: "both",
        channel: "dockLayout",
        easing: EASE_STRUCTURAL,
        cleanup: () => topbarClone.remove(),
      }
    );
  }

  if (nextPos === "top") {
    const managedEl = document.querySelector(".toolbar-dock-managed");
    const noticeSlot = document.querySelector(".toolbar-center-notice");
    if (noticeSlot) {
      runMotion(
        "dock:top-notice",
        noticeSlot,
        [
          { opacity: 0.78, transform: "translate3d(8px, 0, 0)" },
          { opacity: 1, transform: "translate3d(0, 0, 0)" },
        ],
        {
          duration: 380,
          easing: EASE_STRUCTURAL,
          fill: "none",
          channel: "dockLayout",
          onFinish: () => {
            noticeSlot.style.removeProperty("opacity");
            noticeSlot.style.removeProperty("transform");
          },
        }
      );
    }
    if (managedEl) {
      runMotion(
        "dock:top-group",
        managedEl,
        [
          { opacity: 0, transform: "translate3d(0, -3px, 0)" },
          { opacity: 1, transform: "translate3d(0, 0, 0)" },
        ],
        {
          duration: 380,
          easing: EASE_STRUCTURAL,
          fill: "none",
          channel: "dockLayout",
          onFinish: () => {
            if (myToken === dockChoreoToken) {
              dockChoreoActive = false;
              dockSwitchCooldownUntil = 0;
              if (dockChoreoTimer) {
                clearTimeout(dockChoreoTimer);
                dockChoreoTimer = null;
              }
            }
          },
        }
      );
    }
    return;
  }

  const fromTx =
    nextPos === "left"
      ? "translate3d(-18px, 0, 0)"
      : "translate3d(0, 18px, 0)";
  const toTx = "translate3d(0, 0, 0)";
  const enterEasing = EASE_STRUCTURAL;
  // 中途打断旧入场：从 Dock 实时插值位置与透明度顺接重播，绝不闪回屏外起点
  const enterFrom = dockLive?.enterLive
    ? { opacity: dockLive.enterLive.opacity, transform: dockLive.enterLive.transform }
    : { opacity: 0, transform: fromTx };
  let enterAnim = null;
  enterAnim = runMotion(
    "dock:enter",
    dockEl,
    [enterFrom, { opacity: 1, transform: toTx }],
    {
      duration: 380,
      fill: "both",
      channel: "dockLayout",
      easing: enterEasing,
      onFinish: () => {
        if (myToken === dockChoreoToken) {
          try {
            enterAnim?.cancel();
          } catch {}
          dockEl.style.removeProperty("transform");
          dockChoreoActive = false;
          dockSwitchCooldownUntil = 0;
          if (dockChoreoTimer) {
            clearTimeout(dockChoreoTimer);
            dockChoreoTimer = null;
          }
          scheduleDockIdleFade(dockEl);
        }
      },
    }
  );
}

export function initDock(handlers = {}) {
  dockHandlers = handlers;
  const dockEl = $("cuesql-dock");
  if (dockEl && !dockEl.dataset.rendered) {
    renderDockMarkup(dockEl);
    dockEl.dataset.rendered = "1";
  }
  syncDockState(currentState);
}

export function syncDockState(next = {}) {
  // 先读取屏幕当前实际渲染的旧布局模式（data-dock-position 是动画提交后的唯一事实源），
  // 再合并新状态。严禁先写 currentState 导致同状态守卫误判而跳过进退场动画。
  const renderedPos =
    document.documentElement.getAttribute("data-dock-position") || currentState.dockPosition;
  const prevPos =
    next.prevDockPosition ||
    (next.dockPosition !== undefined ? renderedPos : currentState.dockPosition);
  currentState = {
    ...currentState,
    ...next,
    activeKeys: next.activeKeys !== undefined ? next.activeKeys : currentState.activeKeys,
  };
  const nextPos = currentState.dockPosition;
  const dockEl = $("cuesql-dock");
  if (dockEl && !dockEl.dataset.rendered) {
    renderDockMarkup(dockEl);
    dockEl.dataset.rendered = "1";
  }

  hideDockTooltip();
  resetDockMagnification(dockEl);

  const dockDot = $("dock-more-update-dot");
  if (dockDot) {
    dockDot.classList.toggle("hidden", !currentState.hasUpdateDot);
  }

  syncActiveDots(dockEl);

  const posChanged = prevPos !== nextPos;
  if (posChanged && dockBooted) {
    runDockSwitchChoreography(dockEl, prevPos, nextPos);
  } else if (dockChoreoActive) {
    // 编排动画进行中：仅同步状态点与目标布局标记，绝不清除正在播放的动画。
    document.documentElement.setAttribute("data-dock-position", nextPos);
    if (!dockAc) bindDockEvents(dockEl);
  } else {
    // 同状态幂等守卫：取消任何残留动画/离场替身，确保 Dock 始终稳固可见
    cancelDockChoreography();
    if (dockEl) {
      dockEl.style.removeProperty("opacity");
      dockEl.style.removeProperty("transform");
      dockEl.style.removeProperty("visibility");
    }
    document.documentElement.setAttribute("data-dock-position", nextPos);
    if (!dockAc) bindDockEvents(dockEl);
    if (!shouldEnableDockIdleFade(dockEl)) {
      wakeDock(dockEl);
    } else if (!dockBooted) {
      scheduleDockIdleFade(dockEl);
    }
  }
  dockBooted = true;
}

// liquid 档指针跟随玻璃微光折射（单一委托 + rAF 合帧）
let shimmerAc = null;
function initLiquidShimmerDelegation() {
  if (shimmerAc) return;
  shimmerAc = new AbortController();
  const { signal } = shimmerAc;
  let activeShimmerEl = null;

  const updateShimmer = createRafThrottled((target, clientX, clientY) => {
    if (!target || !target.isConnected) return;
    const rect = target.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    target.style.setProperty("--shimmer-x", `${Math.round(clientX - rect.left)}px`);
    target.style.setProperty("--shimmer-y", `${Math.round(clientY - rect.top)}px`);
    target.classList.add("is-shimmering");
  });

  document.addEventListener(
    "pointermove",
    (ev) => {
      if (document.documentElement.getAttribute("data-perf-tier") !== "liquid") {
        if (activeShimmerEl) {
          activeShimmerEl.classList.remove("is-shimmering");
          activeShimmerEl = null;
        }
        return;
      }
      const el = ev.target instanceof Element
        ? ev.target.closest(".cuesql-dock, .btn-primary, .theme-card, .perf-tier-card")
        : null;
      if (activeShimmerEl && activeShimmerEl !== el) {
        activeShimmerEl.classList.remove("is-shimmering");
      }
      activeShimmerEl = el;
      if (el) {
        updateShimmer(el, ev.clientX, ev.clientY);
      }
    },
    { passive: true, signal }
  );

  document.addEventListener(
    "pointerleave",
    () => {
      updateShimmer.cancel();
      if (activeShimmerEl) {
        activeShimmerEl.classList.remove("is-shimmering");
        activeShimmerEl = null;
      }
    },
    { signal }
  );

  // 后台 / 失焦休眠降载：暂停流光与空闲淡化定时器，恢复焦点后恢复
  const pauseBackgroundActivity = () => {
    updateShimmer.cancel();
    clearDockIdleTimer();
    if (activeShimmerEl) {
      activeShimmerEl.classList.remove("is-shimmering");
      activeShimmerEl = null;
    }
  };
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.hidden) {
        pauseBackgroundActivity();
      } else {
        scheduleDockIdleFade($("cuesql-dock"));
      }
    },
    { signal }
  );
  window.addEventListener("blur", pauseBackgroundActivity, { signal });
  window.addEventListener(
    "focus",
    () => {
      if (!document.hidden) scheduleDockIdleFade($("cuesql-dock"));
    },
    { signal }
  );
}
if (typeof document !== "undefined") {
  initLiquidShimmerDelegation();
}
