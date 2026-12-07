let initialized = false;

const FOCUSABLE_SELECTOR = [
  "button",
  "a[href]",
  "input",
  "select",
  "textarea",
  "summary",
  '[tabindex]:not([tabindex="-1"])',
  '[role="button"]',
  '[role="tab"]',
  '[role="treeitem"]',
  '[role="menuitem"]',
].join(", ");

const TEXT_INPUT_TYPES = new Set([
  "text",
  "password",
  "number",
  "search",
  "email",
  "url",
  "tel",
  "date",
  "datetime-local",
  "month",
  "time",
  "week",
]);

const FLOATING_POPUP_IDS = [
  "cuesql-color-picker",
  "cuesql-cell-peek",
  "more-menu",
  "history-popover",
  "editor-context-menu",
  "dynamic-context-menu",
];

/**
 * 轨道 A：命令输入区守卫。
 * 位于 CodeMirror、文本类输入控件或下拉框时直接放行原生方向键；
 * 滑块 (range) 放行左右调节数值，允许上下跳出至相邻 UI 控件。
 */
function shouldBypassSpatialNav(activeEl, key) {
  if (!activeEl || !(activeEl instanceof Element)) return false;
  if (activeEl.closest('.cm-editor, .cs-menu, [contenteditable="true"]')) {
    return true;
  }
  if (activeEl.getAttribute("role") === "combobox" && activeEl.getAttribute("aria-expanded") === "true") {
    return true;
  }

  const tag = activeEl.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }

  if (tag === "INPUT") {
    const inputType = (activeEl.getAttribute("type") || "text").toLowerCase();
    if (inputType === "range") {
      return key === "ArrowLeft" || key === "ArrowRight";
    }
    if (TEXT_INPUT_TYPES.has(inputType)) {
      return true;
    }
  }

  return false;
}

/**
 * 作用域锁定：优先限制在最顶层打开的原生 <dialog open> 或展开的浮层菜单内，
 * 否则在主界面非编辑区中收集候选控件。
 */
function getNavigationScope(activeEl, eventTarget) {
  for (const id of FLOATING_POPUP_IDS) {
    const popup = document.getElementById(id);
    if (popup && !popup.classList.contains("hidden")) {
      return popup;
    }
  }

  const openDialogs = Array.from(document.querySelectorAll("dialog[open]"));
  if (openDialogs.length > 0) {
    return openDialogs[openDialogs.length - 1];
  }

  return document.body;
}

function isElementVisiblyFocusable(el, scope) {
  if (!el || !(el instanceof HTMLElement)) return false;
  if (el.classList.contains("cs-native-hidden") || el.getAttribute("aria-hidden") === "true") return false;
  if (el.disabled || el.getAttribute("aria-disabled") === "true") return false;
  if (el.tabIndex < 0 && el.tagName !== "SUMMARY") return false;
  if (el.closest('.cm-editor, [aria-hidden="true"], .hidden, dialog:not([open])')) {
    return false;
  }

  // 折叠的 <details> 内部控件仅允许聚焦其 <summary> 触发器
  const details = el.closest("details");
  if (details && !details.open && el.tagName !== "SUMMARY") {
    return false;
  }

  if (scope !== document.body && !scope.contains(el)) {
    return false;
  }

  if (el.offsetWidth <= 0 || el.offsetHeight <= 0) {
    return false;
  }
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") {
    return false;
  }
  return true;
}

function collectCandidates(scope, activeEl) {
  const raw = Array.from(scope.querySelectorAll(FOCUSABLE_SELECTOR));
  const seen = new Set();
  const candidates = [];

  for (const el of raw) {
    if (el === activeEl || seen.has(el)) continue;
    seen.add(el);
    if (isElementVisiblyFocusable(el, scope)) {
      candidates.push(el);
    }
  }
  return candidates;
}

/**
 * 轨道 C：几何最近邻算法。
 * 基于包围盒边缘间距、同行/同列重叠对齐度与中心偏移，选出目标方向上的最佳邻接控件。
 */
function findBestSpatialTarget(activeEl, candidates, direction) {
  if (!candidates.length) return null;
  if (!activeEl || activeEl === document.body || !(activeEl instanceof Element)) {
    return candidates[0];
  }

  const cur = activeEl.getBoundingClientRect();
  const curCx = (cur.left + cur.right) / 2;
  const curCy = (cur.top + cur.bottom) / 2;
  const isHorizontal = direction === "ArrowLeft" || direction === "ArrowRight";

  let bestEl = null;
  let bestScore = Infinity;

  for (const cand of candidates) {
    const r = cand.getBoundingClientRect();
    const cx = (r.left + r.right) / 2;
    const cy = (r.top + r.bottom) / 2;

    if (direction === "ArrowRight" && cx <= curCx + 4) continue;
    if (direction === "ArrowLeft" && cx >= curCx - 4) continue;
    if (direction === "ArrowDown" && cy <= curCy + 4) continue;
    if (direction === "ArrowUp" && cy >= curCy - 4) continue;

    let mainCenterDist;
    let edgeGap;
    let crossOverlap;
    let crossEdgeGap;
    let crossCenterDist;

    if (isHorizontal) {
      mainCenterDist = Math.abs(cx - curCx);
      edgeGap = direction === "ArrowRight" ? Math.max(0, r.left - cur.right) : Math.max(0, cur.left - r.right);
      crossOverlap = Math.max(0, Math.min(cur.bottom, r.bottom) - Math.max(cur.top, r.top));
      crossCenterDist = Math.abs(cy - curCy);
      crossEdgeGap =
        crossOverlap > 0
          ? 0
          : Math.min(Math.abs(r.top - cur.bottom), Math.abs(cur.top - r.bottom), crossCenterDist);
    } else {
      mainCenterDist = Math.abs(cy - curCy);
      edgeGap = direction === "ArrowDown" ? Math.max(0, r.top - cur.bottom) : Math.max(0, cur.top - r.bottom);
      crossOverlap = Math.max(0, Math.min(cur.right, r.right) - Math.max(cur.left, r.left));
      crossCenterDist = Math.abs(cx - curCx);
      crossEdgeGap =
        crossOverlap > 0
          ? 0
          : Math.min(Math.abs(r.left - cur.right), Math.abs(cur.left - r.right), crossCenterDist);
    }

    // 同行/同列重叠元素享有明显对齐优先权，跨列跳转按主轴 + 2.4x 侧轴距离计算最近邻
    const alignPenalty = crossOverlap > 0 ? 0 : 420;
    const score =
      alignPenalty +
      edgeGap * 1.15 +
      mainCenterDist +
      crossEdgeGap * 2.4 +
      crossCenterDist * 0.2;

    if (score < bestScore) {
      bestScore = score;
      bestEl = cand;
    }
  }

  return bestEl;
}

function handleSpatialKeydown(ev) {
  if (ev.defaultPrevented) return;
  if (ev.ctrlKey || ev.altKey || ev.metaKey || ev.shiftKey) return;
  if (
    ev.key !== "ArrowUp" &&
    ev.key !== "ArrowDown" &&
    ev.key !== "ArrowLeft" &&
    ev.key !== "ArrowRight"
  ) {
    return;
  }

  const activeEl = document.activeElement;
  if (shouldBypassSpatialNav(activeEl, ev.key)) {
    return;
  }

  // 轨道 B：库表树由自身 treeitem 处理器负责展开、折叠与上下移动
  if (activeEl instanceof Element && activeEl.closest('#schema-tree [role="treeitem"]')) {
    return;
  }

  const scope = getNavigationScope(activeEl, ev.target);
  const candidates = collectCandidates(scope, activeEl);
  if (!candidates.length) return;

  const target =
    !activeEl || activeEl === document.body || !scope.contains(activeEl)
      ? candidates[0]
      : findBestSpatialTarget(activeEl, candidates, ev.key);

  if (target) {
    ev.preventDefault();
    target.focus();
    target.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}

export function initSpatialNavigation() {
  if (initialized) return;
  initialized = true;
  window.addEventListener("keydown", handleSpatialKeydown);
}
