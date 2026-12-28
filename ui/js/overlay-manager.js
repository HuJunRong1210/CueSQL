// 统一浮层与展开交互栈（单一状态源 aria-expanded + LIFO 分层 Esc + 模态内挂载 + 四边视口夹紧）

import {
  cancelMotion,
  shouldSkipMotion,
  interruptAndReplay,
  captureInterruptedState,
  hasActiveMotion,
} from "./motion.js";

const overlayStack = []; // [{ id, el, triggerEl, anchorEl, openAnchorRect, closeFn, restoreFocus, closeOnOutside, closeOnScroll }]
const disclosureRegistry = new Map(); // id -> { containerEl, triggerEl, controller, onToggle }
const overlayCloseMap = new WeakMap(); // el -> { anim, done, cancelled }
let globalAc = null;

const OVERLAY_SAFE_MARGIN = 12;
const OVERLAY_CLOSE_MS = 220;

/**
 * 全窗口安全区：顶部标题栏底边、底部 Dock 顶边、左侧 Dock 右边均预留 12px，
 * 任何浮层不得压住 Dock，也不得越出软件窗口。
 */
export function getOverlaySafeArea() {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const toolbar = document.querySelector(".toolbar");
  const toolbarBottom = toolbar ? toolbar.getBoundingClientRect().bottom : 0;
  const safeTop = Math.max(OVERLAY_SAFE_MARGIN, Math.round(toolbarBottom + OVERLAY_SAFE_MARGIN));
  let safeBottom = vh - OVERLAY_SAFE_MARGIN;
  let safeLeft = OVERLAY_SAFE_MARGIN;
  let safeRight = vw - OVERLAY_SAFE_MARGIN;

  const dockPos = document.documentElement.getAttribute("data-dock-position") || "bottom";
  const dockEl = document.getElementById("cuesql-dock");
  if (dockEl) {
    const dr = dockEl.getBoundingClientRect();
    let layoutTop = dr.top;
    let layoutLeft = dr.left;
    // 优先用 Dock 轨道的最终布局位置，避免进退场 translate3d 或缩放让浮层压住落位后的 Dock
    const rail = dockEl.closest(".cuesql-dock-rail");
    if (rail) {
      const rr = rail.getBoundingClientRect();
      layoutTop = rr.bottom - dockEl.offsetHeight;
      layoutLeft = rr.right - dockEl.offsetWidth;
      if (dockPos === "left") {
        safeLeft = Math.max(OVERLAY_SAFE_MARGIN, Math.round(rr.left + dockEl.offsetWidth + 10));
      }
    } else {
      try {
        const t = getComputedStyle(dockEl).transform;
        if (t && t !== "none") {
          const m = new DOMMatrixReadOnly(t);
          layoutTop -= m.m42 || 0;
          layoutLeft -= m.m41 || 0;
        }
      } catch {}
    }
    const visible = dr.width > 0 && dr.height > 0 && getComputedStyle(dockEl).display !== "none";
    if (visible && dockPos === "bottom") {
      safeBottom = Math.max(safeTop + 120, Math.round(layoutTop - OVERLAY_SAFE_MARGIN));
    }
    if (visible && dockPos === "left" && !rail) {
      safeLeft = Math.max(OVERLAY_SAFE_MARGIN, Math.round(layoutLeft + dockEl.offsetWidth + 10));
    }
  }

  return {
    left: safeLeft,
    top: safeTop,
    right: Math.max(safeLeft + 160, safeRight),
    bottom: Math.max(safeTop + 120, safeBottom),
    vw,
    vh,
    dockPos,
  };
}

function applyOverlayHeightClamp(popEl, safe) {
  if (!popEl) return;
  const availH = Math.max(120, safe.bottom - safe.top);
  const availW = Math.max(180, safe.right - safe.left);
  popEl.style.maxHeight = `${Math.floor(availH)}px`;
  popEl.style.maxWidth = `${Math.floor(availW)}px`;
}

function cancelOverlayClose(el) {
  if (!el) return;
  const rec = overlayCloseMap.get(el);
  if (!rec) return;
  rec.cancelled = true;
  if (rec.timer) clearTimeout(rec.timer);
  try {
    rec.anim?.cancel();
  } catch {}
  overlayCloseMap.delete(el);
  delete el.dataset.closing;
}

/**
 * 统一关闭退场：scale(0.95) + 反向轻移 6px + opacity → 0，220ms，播完再隐藏/销毁。
 */
export function runOverlayClose(el, done) {
  if (!el) {
    done?.();
    return;
  }
  cancelOverlayClose(el);
  if (el.classList.contains("hidden") || shouldSkipMotion() || typeof el.animate !== "function") {
    done?.();
    return;
  }
  const id = el.id || "anon";
  const key = `overlay:close:${id}`;
  // 打断未播完的进场：先读实时插值状态再取消，退场从当前视觉位置顺接
  const liveEnter = hasActiveMotion(`popover:${id}`) ? captureInterruptedState(el) : null;
  cancelMotion(`popover:${id}`);
  const rawFrom = el.dataset.animFrom || "translate3d(0, 6px, 0)";
  const nums = rawFrom.match(/-?\d+(?:\.\d+)?/g)?.map(Number) || [0, 6];
  const tx = nums.length >= 2 ? nums[0] : 0;
  const ty = nums.length >= 2 ? nums[1] : 6;
  const len = Math.hypot(tx, ty) || 1;
  const outX = (tx / len) * 6;
  const outY = (ty / len) * 6;

  el.dataset.closing = "1";
  const anim = interruptAndReplay(
    key,
    el,
    [
      liveEnter
        ? { opacity: liveEnter.opacity, transform: liveEnter.transform }
        : { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
      { opacity: 0, transform: `translate3d(${outX.toFixed(2)}px, ${outY.toFixed(2)}px, 0) scale(0.95)` },
    ],
    {
      channel: `overlay:${id}`,
      duration: OVERLAY_CLOSE_MS,
      easing: "cubic-bezier(0.4, 0, 1, 1)",
      fill: "none",
      onFinish: (aborted) => {
        const rec = overlayCloseMap.get(el);
        if (rec?.timer) clearTimeout(rec.timer);
        overlayCloseMap.delete(el);
        delete el.dataset.closing;
        if (!aborted) done?.();
      },
    }
  );
  const rec = {
    anim,
    timer: setTimeout(() => {
      const cur = overlayCloseMap.get(el);
      if (!cur || cur.cancelled) return;
      overlayCloseMap.delete(el);
      delete el.dataset.closing;
      done?.();
    }, OVERLAY_CLOSE_MS + 90),
  };
  overlayCloseMap.set(el, rec);
}


function ensureGlobalListeners() {
  if (globalAc) return;
  globalAc = new AbortController();
  const { signal } = globalAc;

  // LIFO 分层 Esc：先关栈顶浮层并阻断传播，绝不顺带关外层 <dialog>
  window.addEventListener(
    "keydown",
    (ev) => {
      if (ev.key !== "Escape" || overlayStack.length === 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      ev.stopImmediatePropagation();
      closeTopOverlay(true);
    },
    { capture: true, signal }
  );

  // 点击外部收起最顶层允许外点击收起的浮层
  document.addEventListener(
    "pointerdown",
    (ev) => {
      if (overlayStack.length === 0) return;
      const target = ev.target;
      for (let i = overlayStack.length - 1; i >= 0; i--) {
        const entry = overlayStack[i];
        if (!entry.closeOnOutside) continue;
        const inEl = entry.el && target instanceof Node && entry.el.contains(target);
        const inTrig = entry.triggerEl && target instanceof Node && entry.triggerEl.contains(target);
        if (!inEl && !inTrig) {
          closeOverlay(entry.id, false);
        }
      }
    },
    { signal }
  );

  // 父滚动容器移动触发锚点 > 2px 时收起浮层
  document.addEventListener(
    "scroll",
    (ev) => {
      if (overlayStack.length === 0) return;
      for (let i = overlayStack.length - 1; i >= 0; i--) {
        const entry = overlayStack[i];
        if (!entry.closeOnScroll) continue;
        if (ev.target instanceof Element && entry.el?.contains(ev.target)) continue;
        if (entry.openAnchorRect && entry.anchorEl) {
          const nr = entry.anchorEl.getBoundingClientRect();
          if (
            Math.abs(nr.top - entry.openAnchorRect.top) <= 2 &&
            Math.abs(nr.left - entry.openAnchorRect.left) <= 2
          ) {
            continue;
          }
        }
        closeOverlay(entry.id, false);
      }
    },
    { capture: true, passive: true, signal }
  );

  window.addEventListener(
    "resize",
    () => {
      closeAllOverlays((e) => e.closeOnResize !== false, false);
    },
    { signal }
  );

  window.addEventListener(
    "blur",
    () => {
      closeAllOverlays((e) => e.closeOnBlur !== false, false);
    },
    { signal }
  );
}

export function isOverlayOpen(id) {
  return overlayStack.some((e) => e.id === id);
}

export function hasOpenOverlay() {
  return overlayStack.length > 0;
}

export function getTopOverlayId() {
  return overlayStack.length ? overlayStack[overlayStack.length - 1].id : null;
}

/**
 * 在活跃 <dialog open> 内触发的 Top-Layer 浮层必须挂载到该弹窗内部，防止被 inert 锁死点击。
 */
export function resolvePopoverMountTarget(triggerEl) {
  return triggerEl?.closest?.("dialog[open]") || document.querySelector("dialog[open]") || document.body;
}

/**
 * 四边剩余空间检测与视口夹紧，防止任何弹窗/菜单溢出屏幕。
 */
export function clampPopoverToViewport(popEl, { anchorEl = null, x = null, y = null, gap = 6, margin = 8 } = {}) {
  if (!popEl) return;
  const safe = getOverlaySafeArea();
  const safeMargin = Math.max(OVERLAY_SAFE_MARGIN, margin);
  applyOverlayHeightClamp(popEl, safe);
  const pr = popEl.getBoundingClientRect();
  // offsetWidth/Height 不含开合动画的 scale/translate，避免按缩放中间态测量造成底边压住 Dock
  const pw = Math.min(popEl.offsetWidth || pr.width || 220, safe.right - safe.left);
  const ph = Math.min(popEl.offsetHeight || pr.height || 160, safe.bottom - safe.top);

  let left = Number(x ?? safe.left);
  let top = Number(y ?? safe.top);

  const inDock = Boolean(anchorEl && anchorEl.closest?.("#cuesql-dock"));
  if (anchorEl && typeof anchorEl.getBoundingClientRect === "function") {
    const ar = anchorEl.getBoundingClientRect();
    if (inDock && safe.dockPos === "bottom") {
      left = ar.left + ar.width / 2 - pw / 2;
      top = safe.bottom - ph;
    } else if (inDock && safe.dockPos === "left") {
      left = safe.left;
      top = ar.top + ar.height / 2 - ph / 2;
    } else {
      const spaceBelow = safe.bottom - ar.bottom - safeMargin;
      const spaceAbove = ar.top - safe.top - safeMargin;
      if (x == null) left = ar.left;
      if (y == null) {
        top = spaceBelow < ph + gap && spaceAbove > spaceBelow ? ar.top - ph - gap : ar.bottom + gap;
      }
    }
  } else if (x != null && y != null) {
    if (safe.bottom - y - safeMargin < ph && y - safe.top > safe.bottom - y) {
      top = y - ph;
    }
    if (safe.right - x - safeMargin < pw && x - safe.left > safe.right - x) {
      left = x - pw;
    }
  }

  left = Math.max(safe.left, Math.min(left, safe.right - pw));
  top = Math.max(safe.top, Math.min(top, safe.bottom - ph));
  popEl.style.left = `${Math.round(left)}px`;
  popEl.style.top = `${Math.round(top)}px`;
}

/**
 * 依据当前 Dock / 顶栏方位计算锚定浮层的安全坐标与最大高度（防止底部 Dock 溢出截断）。
 */
export function computeAnchoredPopoverLayout(popEl, anchorBtn, { gap = 10, margin = 8 } = {}) {
  if (!popEl || !anchorBtn) return { startTranslate: "translate3d(0, 8px, 0)", transformOrigin: "bottom center" };

  const safe = getOverlaySafeArea();
  const inDock = Boolean(anchorBtn.closest("#cuesql-dock"));
  const dockPos = safe.dockPos;

  popEl.style.maxHeight = "";
  popEl.style.maxWidth = "";
  const ar = anchorBtn.getBoundingClientRect();
  const pr = popEl.getBoundingClientRect();
  const pw = Math.min(popEl.offsetWidth || pr.width || 244, safe.right - safe.left);
  const availH = Math.max(120, safe.bottom - safe.top);
  const naturalH = popEl.offsetHeight || pr.height || 260;
  const maxH = Math.min(availH, Math.max(120, naturalH));
  const boxH = Math.min(naturalH, maxH);

  let left = safe.left;
  let top = safe.top;
  let bottomPinPx = null;
  let transformOrigin = "top right";
  let startTranslate = "translate3d(0, -10px, 0)";

  if (inDock && dockPos === "bottom") {
    // 底部 Dock：底边严格贴齐 Dock 上缘 dockTop - 10px，避免内容高度变化引起悬空漂移
    const dockEl = document.getElementById("cuesql-dock");
    const rail = dockEl?.closest(".cuesql-dock-rail");
    const dockTop = rail && dockEl
      ? rail.getBoundingClientRect().bottom - dockEl.offsetHeight
      : safe.bottom + OVERLAY_SAFE_MARGIN;
    const targetBottomEdge = Math.max(safe.top + 120, Math.round(dockTop - gap));
    const maxBottomH = Math.max(120, targetBottomEdge - safe.top);
    left = ar.left + ar.width / 2 - pw / 2;
    bottomPinPx = Math.max(0, Math.round(safe.vh - targetBottomEdge));
    popEl.style.maxHeight = `${Math.floor(Math.min(maxH, maxBottomH))}px`;
    transformOrigin = "bottom center";
    startTranslate = "translate3d(0, 10px, 0)";
  } else if (inDock && dockPos === "left") {
    // 左侧 Dock：左缘锚定 dockRight + 10px 向右展开，垂直居中并受上下安全区夹紧
    left = safe.left;
    top = ar.top + ar.height / 2 - boxH / 2;
    popEl.style.maxHeight = `${Math.floor(maxH)}px`;
    transformOrigin = "left center";
    startTranslate = "translate3d(-10px, 0, 0)";
  } else {
    const below = safe.bottom - (ar.bottom + 8);
    const above = ar.top - 8 - safe.top;
    const openAbove = below < boxH && above > below;
    top = openAbove ? ar.top - boxH - 8 : ar.bottom + 8;
    left = Math.round(ar.right - pw);
    popEl.style.maxHeight = `${Math.floor(maxH)}px`;
    transformOrigin = openAbove ? "bottom right" : "top right";
    startTranslate = openAbove ? "translate3d(0, 10px, 0)" : "translate3d(0, -10px, 0)";
  }

  popEl.style.maxWidth = `${Math.floor(safe.right - safe.left)}px`;
  popEl.style.position = "fixed";
  popEl.style.left = `${Math.round(Math.max(safe.left, Math.min(left, safe.right - pw)))}px`;
  if (bottomPinPx !== null) {
    popEl.style.top = "auto";
    popEl.style.bottom = `${bottomPinPx}px`;
  } else {
    popEl.style.top = `${Math.round(Math.max(safe.top, Math.min(top, safe.bottom - boxH)))}px`;
    popEl.style.bottom = "auto";
  }
  popEl.style.transformOrigin = transformOrigin;
  popEl.dataset.animFrom = startTranslate;
  popEl.dataset.animOrigin = transformOrigin;

  return { startTranslate, transformOrigin };
}

/**
 * 方向感知弹出动画（280ms GPU 合成层 scale + translate3d）。
 */
export function positionAndAnimateAnchoredPopover(popEl, anchorBtn, opts = {}) {
  const { startTranslate } = computeAnchoredPopoverLayout(popEl, anchorBtn, opts);
  if (!popEl) return;
  const id = popEl.id || "anon";
  // 打断未播完的退场：从实时插值位置与透明度中途折返重开
  const liveClose = hasActiveMotion(`overlay:close:${id}`) ? captureInterruptedState(popEl) : null;
  cancelOverlayClose(popEl);
  delete popEl.dataset.closing;
  if (shouldSkipMotion()) return;
  const key = `popover:${id}`;
  interruptAndReplay(
    key,
    popEl,
    [
      liveClose
        ? { opacity: liveClose.opacity, transform: liveClose.transform }
        : { opacity: 0, transform: `${startTranslate} scale(0.94)` },
      { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
    ],
    {
      channel: `overlay:${id}`,
      duration: 280,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      fill: "none",
    }
  );
}

/**
 * 方向感知反向收起动画（统一 220ms），动画结束后隐藏真实 DOM。
 */
export function closeAnimatedPopover(popEl, hideDomFn) {
  if (!popEl) return;
  runOverlayClose(popEl, () => hideDomFn?.(popEl));
}

/**
 * 以单一状态源（aria-expanded + overlayStack）打开并注册浮层/展开控件。
 */
export function pushOverlay({
  id,
  el,
  triggerEl = null,
  anchorEl = null,
  closeFn = null,
  restoreFocus = true,
  closeOnOutside = true,
  closeOnScroll = false,
  closeOnResize = true,
  closeOnBlur = true,
}) {
  ensureGlobalListeners();
  removeStackEntry(id);
  cancelOverlayClose(el);
  const openAnchorRect =
    anchorEl && typeof anchorEl.getBoundingClientRect === "function"
      ? anchorEl.getBoundingClientRect()
      : null;
  triggerEl?.setAttribute("aria-expanded", "true");
  overlayStack.push({
    id,
    el,
    triggerEl,
    anchorEl: anchorEl || triggerEl,
    openAnchorRect,
    closeFn,
    restoreFocus,
    closeOnOutside,
    closeOnScroll,
    closeOnResize,
    closeOnBlur,
  });
}

function removeStackEntry(id) {
  const idx = overlayStack.findIndex((e) => e.id === id);
  if (idx >= 0) {
    return overlayStack.splice(idx, 1)[0];
  }
  return null;
}

export function closeOverlay(id, restoreFocus = false) {
  const entry = removeStackEntry(id);
  if (!entry) return false;
  entry.triggerEl?.setAttribute("aria-expanded", "false");
  const finalize = () => entry.closeFn?.();
  runOverlayClose(entry.el, finalize);
  if (restoreFocus && entry.restoreFocus) {
    entry.triggerEl?.focus?.({ preventScroll: true });
  }
  return true;
}

export function closeTopOverlay(restoreFocus = true) {
  if (!overlayStack.length) return false;
  const top = overlayStack[overlayStack.length - 1];
  return closeOverlay(top.id, restoreFocus);
}

export function closeAllOverlays(predicate = () => true, restoreFocus = false) {
  for (let i = overlayStack.length - 1; i >= 0; i--) {
    const entry = overlayStack[i];
    if (predicate(entry)) {
      closeOverlay(entry.id, restoreFocus);
    }
  }
}

/**
 * 注册容器内嵌展开型控件（如顶栏主题/护眼左推胶囊）：
 * - 以 triggerEl aria-expanded 为唯一状态源；
 * - 容器级事件委托 + AbortController，重绘不丢失且绝不出现锁死。
 */
export function registerDisclosure({
  id,
  containerEl,
  triggerEl,
  onToggle,
  onSelect,
  optionSelector = "[data-app-opt]",
  closeOnSelect = true,
}) {
  ensureGlobalListeners();
  const prev = disclosureRegistry.get(id);
  if (prev) {
    prev.controller.abort();
    disclosureRegistry.delete(id);
  }
  if (!containerEl || !triggerEl) return null;

  const controller = new AbortController();
  const { signal } = controller;

  const setOpen = (nextOpen, restore = false) => {
    const curOpen = triggerEl.getAttribute("aria-expanded") === "true";
    if (nextOpen === curOpen && isOverlayOpen(id) === nextOpen) return;
    triggerEl.setAttribute("aria-expanded", nextOpen ? "true" : "false");
    if (nextOpen) {
      pushOverlay({
        id,
        el: containerEl,
        triggerEl,
        anchorEl: triggerEl,
        closeOnOutside: true,
        closeOnScroll: false,
        closeOnResize: true,
        closeOnBlur: true,
        restoreFocus: true,
        closeFn: () => {
          triggerEl.setAttribute("aria-expanded", "false");
          onToggle?.(false);
        },
      });
      onToggle?.(true);
    } else {
      removeStackEntry(id);
      onToggle?.(false);
      if (restore) {
        triggerEl.focus?.({ preventScroll: true });
      }
    }
  };

  containerEl.addEventListener(
    "click",
    (ev) => {
      const optBtn = optionSelector ? ev.target.closest(optionSelector) : null;
      if (optBtn) {
        ev.stopPropagation();
        if (closeOnSelect) setOpen(false, false);
        onSelect?.(optBtn, ev);
        return;
      }
      if (ev.target.closest(`#${triggerEl.id}`) || ev.target === triggerEl) {
        ev.stopPropagation();
        const isOpenNow = triggerEl.getAttribute("aria-expanded") === "true";
        setOpen(!isOpenNow, false);
      }
    },
    { signal }
  );

  disclosureRegistry.set(id, { containerEl, triggerEl, controller, setOpen });
  return {
    setOpen,
    isOpen: () => triggerEl.getAttribute("aria-expanded") === "true",
    destroy: () => {
      closeOverlay(id, false);
      controller.abort();
      disclosureRegistry.delete(id);
    },
  };
}
