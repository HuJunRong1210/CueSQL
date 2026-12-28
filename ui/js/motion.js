// CueSQL 统一高刷 GPU 合成动效内核（纯 WAAPI / FLIP / View Transitions / rAF 合帧）

const keyedMotions = new Map(); // key -> { anim, token, el, cleanup, timer }
const elementHeightAnims = new WeakMap(); // el -> { anim, cancelled, cleanup }
const detailsStateMap = new WeakMap(); // detailsEl -> { targetOpen, gen }

/* ==================== 分通道代际令牌与活跃动画注册表 ==================== */
// channel -> { generationToken, activeAnimations: Set<Animation>, activeClones: Map<el, motionKey> }
const channelRegistry = new Map();

function ensureChannel(name) {
  let ch = channelRegistry.get(name);
  if (!ch) {
    ch = { generationToken: 0, activeAnimations: new Set(), activeClones: new Map() };
    channelRegistry.set(name, ch);
  }
  return ch;
}

export function bumpChannelToken(name) {
  const ch = ensureChannel(name);
  ch.generationToken += 1;
  return ch.generationToken;
}

export function getChannelToken(name) {
  return channelRegistry.get(name)?.generationToken || 0;
}

export function isChannelTokenCurrent(name, token) {
  return getChannelToken(name) === token;
}

export function hasActiveMotion(key) {
  return keyedMotions.has(key);
}

/**
 * 读取中断瞬间的真实插值视觉状态（必须在 cancel 旧动画与写入新内联样式之前调用）。
 */
export function captureInterruptedState(el, props = ["transform", "opacity"]) {
  if (!el || typeof getComputedStyle !== "function") return null;
  const cs = getComputedStyle(el);
  const out = {};
  for (const prop of props) {
    let v = cs.getPropertyValue(prop);
    if (prop === "transform" && (!v || v === "none")) v = "translate3d(0, 0, 0)";
    out[prop === "padding-left" ? "paddingLeft" : prop] = v;
  }
  return out;
}

/**
 * 统一中断与衔接重播协议：
 * 第 0 帧递增通道代际令牌 → 读取旧动画实时插值位置 → cancel 旧动画 →
 * 以中断瞬间视觉状态为 from 关键帧向最新目标启动新 WAAPI 动画（中途丝滑折返）。
 * options.replayFrom === "start" 用于同状态反馈类动效：取消后从第 0 帧干净重播。
 */
export function interruptAndReplay(key, el, keyframes, options = {}) {
  const channel = options.channel || key;
  const token = bumpChannelToken(channel);
  const live =
    options.replayFrom !== "start" && keyedMotions.has(key)
      ? captureInterruptedState(el, options.captureProps)
      : null;
  cancelMotion(key);
  let frames = keyframes;
  if (live && Array.isArray(keyframes) && keyframes.length >= 2) {
    frames = keyframes.slice();
    frames[0] = { ...frames[0], ...live };
  }
  return runMotion(key, el, frames, { ...options, channel, channelToken: token });
}

/**
 * 抢占通道内全部旧离场替身（cancel + remove），保证任何时刻每通道最多一组替身。
 */
export function preemptChannelClones(channel) {
  const ch = channelRegistry.get(channel);
  if (!ch) return;
  for (const [cloneEl, motionKey] of ch.activeClones) {
    if (motionKey) cancelMotion(motionKey);
    try {
      cloneEl.remove();
    } catch {}
  }
  ch.activeClones.clear();
}

export function trackChannelClone(channel, cloneEl, motionKey) {
  if (!cloneEl) return;
  ensureChannel(channel).activeClones.set(cloneEl, motionKey || null);
}

export function untrackChannelClone(channel, cloneEl) {
  channelRegistry.get(channel)?.activeClones.delete(cloneEl);
}

/**
 * 离场替身轻量材质：剥离整棵克隆树的实时 backdrop-filter，
 * 以匹配的半透明实色背景替代高斯模糊，连续切换时大幅降低 GPU 合成带宽。
 */
export function stripCloneGlass(cloneEl) {
  if (!cloneEl) return;
  cloneEl.classList.add("exit-clone-lite");
  const cs = getComputedStyle(cloneEl);
  const bg = cs.backgroundColor;
  if (!bg || bg === "rgba(0, 0, 0, 0)" || bg === "transparent") {
    cloneEl.style.backgroundColor = "var(--surface-l3)";
  }
}

let activeViewTransition = null;
let viewTransitionToken = 0;

const DEFAULT_HEIGHT_MS = 340;
const HEIGHT_MIN_DELTA_PX = 2;

/**
 * 结构分栏专用无过冲缓动（y2 必须 <= 1.0）：
 * 侧边栏开关、主工作区补偿与任何会改变分栏几何的位移一律使用该曲线，
 * 悬浮浮层仍可使用带轻微回弹的弹性曲线。
 */
export const EASE_STRUCTURAL = "cubic-bezier(0.25, 1, 0.5, 1)";
export const STRUCTURAL_DURATION_MS = 360;

export function isReducedMotion() {
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
}

export function shouldSkipMotion() {
  return isReducedMotion();
}

export function getMotionPreset() {
  return {
    durationFast: 240,
    durationMid: 340,
    durationSpring: 400,
    easing: "cubic-bezier(0.25, 1, 0.5, 1)",
    easingOut: "cubic-bezier(0.32, 0.72, 0, 1)",
    easingExit: "cubic-bezier(0.25, 0.1, 0.25, 1)",
  };
}

/**
 * 按 key 取消并清理正在运行的合成层动画，确保连续快速触发无残影与状态锁死。
 */
export function cancelMotion(key) {
  const rec = keyedMotions.get(key);
  if (!rec) return;
  keyedMotions.delete(key);
  if (rec.timer) clearTimeout(rec.timer);
  try {
    rec.anim?.cancel();
  } catch {}
  if (rec.el) {
    rec.el.style.removeProperty("will-change");
  }
  rec.cleanup?.(true);
}

export function cancelMotionsByPrefix(prefix) {
  for (const key of Array.from(keyedMotions.keys())) {
    if (String(key).startsWith(prefix)) {
      cancelMotion(key);
    }
  }
}

/**
 * 280Hz 合成线程动效执行器：仅插值 transform / opacity，自动管理 will-change 与递增令牌。
 * @param {string} key
 * @param {HTMLElement | null} el
 * @param {Keyframe[]} keyframes
 * @param {{ duration?: number, easing?: string, willChange?: string, force?: boolean, onFinish?: (aborted: boolean) => void, cleanup?: (aborted: boolean) => void }} [options]
 */
export function runMotion(key, el, keyframes, options = {}) {
  cancelMotion(key);
  const preset = getMotionPreset();
  const skip = !options.force && shouldSkipMotion();
  if (!el || skip || typeof el.animate !== "function") {
    options.cleanup?.(false);
    options.onFinish?.(false);
    return null;
  }

  const duration = Math.max(0, Number(options.duration ?? preset.durationMid));
  const delay = Math.max(0, Number(options.delay || 0));
  if (duration === 0 && delay === 0) {
    options.cleanup?.(false);
    options.onFinish?.(false);
    return null;
  }

  const easing = options.easing || preset.easingOut;
  const fill = options.fill || "none";
  const willChangeVal = options.willChange || "transform, opacity";
  el.style.willChange = willChangeVal;

  const anim = el.animate(keyframes, {
    duration,
    delay,
    easing,
    fill,
  });

  const channel = options.channel || null;
  if (channel) ensureChannel(channel).activeAnimations.add(anim);

  const token = (Number(el.dataset?.motionToken || 0) || 0) + 1;
  if (el.dataset) el.dataset.motionToken = String(token);

  let settled = false;
  const settle = (aborted) => {
    if (settled) return;
    settled = true;
    const cur = keyedMotions.get(key);
    if (cur && cur.anim === anim) {
      keyedMotions.delete(key);
    }
    if (channel) channelRegistry.get(channel)?.activeAnimations.delete(anim);
    if (rec.timer) {
      clearTimeout(rec.timer);
      rec.timer = null;
    }
    el.style.removeProperty("will-change");
    const stale =
      options.channelToken != null && !isChannelTokenCurrent(channel, options.channelToken);
    options.cleanup?.(aborted || stale);
    if (!stale) options.onFinish?.(aborted);
  };

  const rec = {
    anim,
    token,
    el,
    cleanup: options.cleanup,
    timer: setTimeout(() => settle(false), duration + delay + 80),
  };
  keyedMotions.set(key, rec);

  anim.onfinish = () => settle(false);
  anim.oncancel = () => {
    if (settled) return;
    settled = true;
    if (channel) channelRegistry.get(channel)?.activeAnimations.delete(anim);
    if (rec.timer) {
      clearTimeout(rec.timer);
      rec.timer = null;
    }
    el.style.removeProperty("will-change");
  };

  return anim;
}

export const runManagedTransition = runMotion;

/**
 * 读写分离的 FLIP 布局位移动画：批量读取旧坐标 → 执行 DOM 变更 → 批量读取新坐标 → 纯 translate3d 合成补间。
 * @param {HTMLElement[]} elements
 * @param {() => void} mutateFn
 * @param {{ keyPrefix?: string, duration?: number, easing?: string }} [options]
 */
export function animateFlip(elements, mutateFn, options = {}) {
  const els = (elements || []).filter((el) => el && el.isConnected);
  const beforeRects = new Map();
  for (const el of els) {
    beforeRects.set(el, el.getBoundingClientRect());
  }

  if (typeof mutateFn === "function") {
    mutateFn();
  }

  if (shouldSkipMotion() || !els.length) {
    return;
  }

  const preset = getMotionPreset();
  const duration = options.duration ?? preset.durationMid;
  const easing = options.easing || preset.easing;
  const keyPrefix = options.keyPrefix || "flip";

  const moves = [];
  for (let i = 0; i < els.length; i++) {
    const el = els[i];
    if (!el.isConnected) continue;
    const before = beforeRects.get(el);
    const after = el.getBoundingClientRect();
    if (!before || (after.width === 0 && after.height === 0)) continue;
    const dx = before.left - after.left;
    const dy = before.top - after.top;
    if (Math.abs(dx) >= 0.5 || Math.abs(dy) >= 0.5) {
      moves.push({ el, dx, dy, idx: i });
    }
  }

  for (const m of moves) {
    runMotion(
      `${keyPrefix}:${m.idx}`,
      m.el,
      [
        { transform: `translate3d(${m.dx.toFixed(2)}px, ${m.dy.toFixed(2)}px, 0)` },
        { transform: "translate3d(0, 0, 0)" },
      ],
      { duration, easing, willChange: "transform" }
    );
  }
}

function resolveViewOrigin(originCoords, anchorEl) {
  const vw = Math.max(1, window.innerWidth || 1280);
  const vh = Math.max(1, window.innerHeight || 720);

  if (originCoords && typeof originCoords === "object") {
    const ox = Number(originCoords.x ?? originCoords.clientX);
    const oy = Number(originCoords.y ?? originCoords.clientY);
    if (Number.isFinite(ox) && Number.isFinite(oy) && (ox > 0 || oy > 0)) {
      return {
        x: Math.max(0, Math.min(vw, ox)),
        y: Math.max(0, Math.min(vh, oy)),
      };
    }
  }

  if (anchorEl && typeof anchorEl.getBoundingClientRect === "function") {
    const r = anchorEl.getBoundingClientRect();
    if (r.width > 0 || r.height > 0) {
      return {
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
      };
    }
  }

  return { x: Math.round(vw / 2), y: Math.round(vh / 2) };
}

function clearViewTransitionRootVars() {
  const root = document.documentElement;
  root.removeAttribute("data-theme-ripple");
  root.style.removeProperty("--vt-x");
  root.style.removeProperty("--vt-y");
  root.style.removeProperty("--vt-r");
}

/**
 * 唯一主题与全屏视图过渡入口：
 * - 强制在 startViewTransition 回调内同步变更主题 DOM，避免快照一致丢失动画；
 * - 并发时安全跳过前次过渡并清理根标记；
 * - NaN 坐标自动回退到触发锚点中心或视口中心。
 * @param {() => void} updateDomSync
 * @param {{ originCoords?: { x?: number, y?: number, clientX?: number, clientY?: number } | null, anchorEl?: HTMLElement | null }} [options]
 */
export function runViewTransition(updateDomSync, options = {}) {
  const root = document.documentElement;
  if (
    options.prevThemeId != null &&
    options.nextThemeId != null &&
    options.prevThemeId === options.nextThemeId
  ) {
    updateDomSync();
    return null;
  }

  viewTransitionToken += 1;
  const myToken = viewTransitionToken;

  if (activeViewTransition) {
    try {
      activeViewTransition.skipTransition?.();
    } catch {}
    activeViewTransition = null;
  }
  clearViewTransitionRootVars();

  const reduced = isReducedMotion();
  if (typeof document.startViewTransition !== "function" || reduced) {
    updateDomSync();
    return null;
  }

  let applied = false;
  const safeSyncUpdate = () => {
    if (applied) return;
    applied = true;
    updateDomSync();
  };
  // 在无 GPU 合成器的极端降级环境下，兜底确保主题状态必落地
  const safetyTimer = setTimeout(safeSyncUpdate, 160);

  const { x, y } = resolveViewOrigin(options.originCoords, options.anchorEl);
  const maxR = Math.ceil(
    Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y))
  );
  root.setAttribute("data-theme-ripple", "on");
  root.style.setProperty("--vt-x", `${x}px`);
  root.style.setProperty("--vt-y", `${y}px`);
  root.style.setProperty("--vt-r", `${maxR}px`);

  const vt = document.startViewTransition(() => {
    clearTimeout(safetyTimer);
    safeSyncUpdate();
  });
  activeViewTransition = vt;

  vt.ready
    .then(() => {
      if (myToken !== viewTransitionToken) return;
      root.animate(
        {
          clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${maxR}px at ${x}px ${y}px)`],
        },
        {
          duration: 560,
          easing: "cubic-bezier(0.32, 0.72, 0, 1)",
          pseudoElement: "::view-transition-new(root)",
        }
      );
    })
    .catch(() => {});

  vt.finished
    .catch(() => {})
    .finally(() => {
      clearTimeout(safetyTimer);
      if (myToken === viewTransitionToken) {
        if (activeViewTransition === vt) activeViewTransition = null;
        clearViewTransitionRootVars();
      }
    });
  return vt;
}

/* ==================== 双向平滑高度过渡（<dialog> 与 <details> 共用） ==================== */

function cancelHeightAnim(el) {
  const rec = elementHeightAnims.get(el);
  if (!rec) return;
  rec.cancelled = true;
  elementHeightAnims.delete(el);
  try {
    rec.anim.cancel();
  } catch {}
  rec.cleanup?.();
}

function clearHeightInline(el) {
  if (!el) return;
  el.style.removeProperty("height");
  el.style.removeProperty("overflow");
}

export function animateElementHeight(el, fromH, toH, opts = {}) {
  const {
    duration = DEFAULT_HEIGHT_MS,
    minDelta = HEIGHT_MIN_DELTA_PX,
    animatingClass = "",
    onFinish,
  } = opts;

  if (!el) {
    onFinish?.(true);
    return null;
  }

  cancelHeightAnim(el);

  if (shouldSkipMotion() || Math.abs(toH - fromH) < minDelta || typeof el.animate !== "function") {
    clearHeightInline(el);
    if (animatingClass) el.classList.remove(animatingClass);
    onFinish?.(false);
    return null;
  }

  if (animatingClass) el.classList.add(animatingClass);
  el.style.overflow = "hidden";

  const anim = el.animate(
    [{ height: `${fromH}px` }, { height: `${toH}px` }],
    { duration, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "none" }
  );

  const rec = {
    anim,
    cancelled: false,
    cleanup: () => {
      clearHeightInline(el);
      if (animatingClass) el.classList.remove(animatingClass);
    },
  };
  elementHeightAnims.set(el, rec);

  anim.onfinish = () => {
    if (rec.cancelled) return;
    if (elementHeightAnims.get(el) === rec) elementHeightAnims.delete(el);
    clearHeightInline(el);
    if (animatingClass) el.classList.remove(animatingClass);
    onFinish?.(false);
  };

  anim.oncancel = () => {
    if (elementHeightAnims.get(el) === rec) elementHeightAnims.delete(el);
  };

  return anim;
}

export function animateHeight(el, mutateFn, opts = {}) {
  if (!el) return typeof mutateFn === "function" ? mutateFn() : undefined;
  const isDialog = el.tagName === "DIALOG";
  if ((isDialog && !el.open) || shouldSkipMotion()) {
    cancelHeightAnim(el);
    clearHeightInline(el);
    el.classList.remove("is-height-animating");
    return typeof mutateFn === "function" ? mutateFn() : undefined;
  }

  const fromH = el.getBoundingClientRect().height;
  cancelHeightAnim(el);
  el.classList.remove("is-height-animating");

  const result = typeof mutateFn === "function" ? mutateFn() : undefined;

  el.style.height = isDialog ? "fit-content" : "auto";
  const toH = el.getBoundingClientRect().height;
  el.style.removeProperty("height");

  if (Math.abs(toH - fromH) < (opts.minDelta ?? HEIGHT_MIN_DELTA_PX)) {
    clearHeightInline(el);
    return result;
  }

  animateElementHeight(el, fromH, toH, {
    duration: opts.duration ?? DEFAULT_HEIGHT_MS,
    minDelta: opts.minDelta ?? HEIGHT_MIN_DELTA_PX,
    animatingClass: isDialog ? "is-height-animating" : opts.animatingClass || "",
    onFinish: opts.onFinish,
  });

  return result;
}

export function animateModalHeight(modalEl, updateFn, opts = {}) {
  return animateHeight(modalEl, updateFn, opts);
}

export function animateDetailsToggle(detailsEl, bodyEl, modalEl, targetOpen, opts = {}) {
  if (!detailsEl || !bodyEl) return;
  const duration = opts.duration ?? DEFAULT_HEIGHT_MS;

  const bodyFromH = detailsEl.open ? bodyEl.getBoundingClientRect().height : 0;
  const dlgFromH = modalEl?.open ? modalEl.getBoundingClientRect().height : 0;

  cancelHeightAnim(bodyEl);
  if (modalEl) cancelHeightAnim(modalEl);

  const prev = detailsStateMap.get(detailsEl);
  const gen = (prev?.gen || 0) + 1;
  detailsStateMap.set(detailsEl, { targetOpen, gen });

  if (shouldSkipMotion() || !modalEl?.open) {
    detailsEl.open = Boolean(targetOpen);
    detailsEl.classList.toggle("is-expanded", Boolean(targetOpen));
    clearHeightInline(bodyEl);
    if (modalEl) {
      clearHeightInline(modalEl);
      modalEl.classList.remove("is-height-animating");
    }
    return;
  }

  if (targetOpen) {
    detailsEl.open = true;
    detailsEl.classList.add("is-expanded");
    bodyEl.style.height = "auto";
    modalEl.style.height = "fit-content";
    const bodyToH = bodyEl.getBoundingClientRect().height;
    const dlgToH = modalEl.getBoundingClientRect().height;
    bodyEl.style.removeProperty("height");
    modalEl.style.removeProperty("height");

    animateElementHeight(bodyEl, bodyFromH, bodyToH, { duration, minDelta: 2 });
    animateElementHeight(modalEl, dlgFromH, dlgToH, {
      duration,
      minDelta: 2,
      animatingClass: "is-height-animating",
    });
  } else {
    if (!detailsEl.open || bodyFromH < 2) {
      detailsEl.open = false;
      detailsEl.classList.remove("is-expanded");
      clearHeightInline(bodyEl);
      clearHeightInline(modalEl);
      modalEl.classList.remove("is-height-animating");
      return;
    }

    detailsEl.classList.remove("is-expanded");
    bodyEl.style.height = "0px";
    bodyEl.style.overflow = "hidden";
    modalEl.style.height = "fit-content";
    const dlgToH = modalEl.getBoundingClientRect().height;
    bodyEl.style.removeProperty("height");
    bodyEl.style.removeProperty("overflow");
    modalEl.style.removeProperty("height");

    animateElementHeight(bodyEl, bodyFromH, 0, {
      duration,
      minDelta: 2,
      onFinish: (aborted) => {
        const cur = detailsStateMap.get(detailsEl);
        if (!aborted && cur && cur.gen === gen && !cur.targetOpen) {
          detailsEl.open = false;
        }
      },
    });
    animateElementHeight(modalEl, dlgFromH, dlgToH, {
      duration,
      minDelta: 2,
      animatingClass: "is-height-animating",
    });
  }
}

export function getDetailsLogicalOpen(detailsEl) {
  const st = detailsStateMap.get(detailsEl);
  if (elementHeightAnims.has(detailsEl?.querySelector(".fb-details-body")) && st) {
    return st.targetOpen;
  }
  return Boolean(detailsEl?.open);
}

export function cancelModalMotion(modalEl) {
  if (!modalEl) return;
  cancelHeightAnim(modalEl);
  modalEl.querySelectorAll(".fb-details-body").forEach((b) => cancelHeightAnim(b));
  clearHeightInline(modalEl);
  modalEl.classList.remove("is-height-animating");
}

/**
 * 将高频 pointermove / mousemove 回调合并至每帧最多执行 1 次 requestAnimationFrame（免疫 1000Hz+ 鼠标卡顿）。
 */
export function createRafThrottled(fn) {
  let rafId = 0;
  let lastArgs = null;
  const wrapped = (...args) => {
    lastArgs = args;
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      const a = lastArgs;
      lastArgs = null;
      if (a) fn(...a);
    });
  };
  wrapped.cancel = () => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    lastArgs = null;
  };
  return wrapped;
}
