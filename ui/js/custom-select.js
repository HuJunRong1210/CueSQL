// 原生自定义下拉选择器组件（渐进式接管 <select>，统一事件委托 + overlay-manager 浮层栈 + rAF 合帧）
import { createRafThrottled, runMotion, cancelMotion } from "./motion.js";
import {
  resolvePopoverMountTarget,
  clampPopoverToViewport,
  pushOverlay,
  closeOverlay,
} from "./overlay-manager.js";

const ICON_CHEVRON = `<svg class="cs-chevron" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4.2 6.2L8 10L11.8 6.2" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICON_CHECK = `<svg class="cs-check" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.5 8.5L6.5 11.5L12.5 4.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

const selectRegistry = new WeakMap();
let rootObserver = null;
let globalAc = null;
let activeSession = null; // { selectEl, wrapper, trigger, menuEl, menuAc, highlightedIdx }

function ensureMenuEl(mountParent) {
  let menu = document.getElementById("cuesql-select-menu");
  if (!menu) {
    menu = document.createElement("div");
    menu.id = "cuesql-select-menu";
    menu.className = "cs-menu hidden";
    menu.setAttribute("popover", "manual");
    menu.setAttribute("role", "listbox");
    const scroller = document.createElement("div");
    scroller.className = "cs-menu-scroll";
    menu.appendChild(scroller);
  } else if (menu.getAttribute("popover") !== "manual") {
    menu.setAttribute("popover", "manual");
  }
  if (!menu.querySelector(".cs-menu-scroll")) {
    const scroller = document.createElement("div");
    scroller.className = "cs-menu-scroll";
    menu.appendChild(scroller);
  }
  const targetParent = mountParent || document.body;
  if (menu.parentElement !== targetParent) {
    targetParent.appendChild(menu);
  }
  return menu;
}

function getLabelForSelect(selectEl) {
  const opt = selectEl.options?.[selectEl.selectedIndex] || selectEl.options?.[0];
  return opt ? opt.textContent.trim() : "请选择";
}

function getAssociatedLabels(selectEl) {
  const labels = new Set();
  const wrappingLabel = selectEl.closest("label");
  if (wrappingLabel) labels.add(wrappingLabel);
  if (selectEl.id) {
    const byFor = document.querySelector(`label[for="${selectEl.id}"]`);
    if (byFor) labels.add(byFor);
  }
  return Array.from(labels);
}

export function syncCustomSelect(selectEl) {
  if (!selectEl) return;
  const entry = selectRegistry.get(selectEl);
  if (!entry) return;
  const { trigger, labelEl, wrapper } = entry;
  const text = getLabelForSelect(selectEl);
  labelEl.textContent = text;
  trigger.disabled = Boolean(selectEl.disabled);
  trigger.title = selectEl.dataset?.tip || selectEl.title || text;
  wrapper.classList.toggle("is-disabled", Boolean(selectEl.disabled));
  if (selectEl.classList.contains("select-compact")) {
    wrapper.classList.add("cs-compact");
  }
  if (selectEl.classList.contains("tdev-cell-select")) {
    wrapper.classList.add("cs-cell");
  }
  if (selectEl.classList.contains("storage-limit-select")) {
    wrapper.classList.add("cs-limit");
  }
}

export function isCustomSelectOpen() {
  return Boolean(activeSession);
}

function teardownCustomSelectSession() {
  if (!activeSession) return;
  const { trigger, menuEl, menuAc, onPointerMove } = activeSession;
  cancelMotion("cs:menu");
  onPointerMove?.cancel?.();
  menuAc?.abort();
  trigger?.setAttribute("aria-expanded", "false");
  if (menuEl) {
    menuEl.classList.add("hidden");
    try {
      if (menuEl.matches(":popover-open")) menuEl.hidePopover();
    } catch {}
    menuEl.querySelector(".cs-menu-scroll")?.replaceChildren();
  }
  activeSession = null;
}

export function closeActiveCustomSelect(restoreFocus = false) {
  if (!activeSession) return;
  if (!closeOverlay("custom-select", restoreFocus)) {
    const trigger = activeSession.trigger;
    teardownCustomSelectSession();
    if (restoreFocus) trigger?.focus();
  }
}

function positionMenu(trigger, menuEl) {
  const r = trigger.getBoundingClientRect();
  const minW = Math.max(r.width, 132);
  const maxW = Math.min(340, window.innerWidth - 16);
  menuEl.style.minWidth = `${Math.round(Math.min(minW, maxW))}px`;
  menuEl.style.maxWidth = `${Math.round(maxW)}px`;

  const spaceBelow = window.innerHeight - r.bottom - 10;
  const spaceAbove = r.top - 10;
  const flipUp = spaceBelow < 160 && spaceAbove > spaceBelow;
  const maxH = Math.max(100, Math.min(248, flipUp ? spaceAbove : spaceBelow));
  const scroller = menuEl.querySelector(".cs-menu-scroll");
  if (scroller) {
    scroller.style.maxHeight = `${Math.round(Math.max(84, maxH - 10))}px`;
  } else {
    menuEl.style.maxHeight = `${Math.round(maxH)}px`;
  }

  clampPopoverToViewport(menuEl, { anchorEl: trigger, gap: 4, margin: 8 });
  const topVal = parseFloat(menuEl.style.top || "0");
  menuEl.dataset.placement = topVal < r.top ? "top" : "bottom";
}

function updateHighlightedOption(menuEl, idx) {
  const opts = Array.from(menuEl.querySelectorAll(".cs-option"));
  opts.forEach((btn, i) => {
    const active = i === idx;
    btn.classList.toggle("is-highlighted", active);
    if (active) btn.scrollIntoView({ block: "nearest" });
  });
  if (activeSession) activeSession.highlightedIdx = idx;
}

function commitOptionSelection(selectEl, index) {
  const opt = selectEl.options?.[index];
  if (!opt || opt.disabled) return;
  const prevIdx = selectEl.selectedIndex;
  selectEl.selectedIndex = index;
  syncCustomSelect(selectEl);
  closeActiveCustomSelect(true);
  if (prevIdx !== index) {
    selectEl.dispatchEvent(new Event("change", { bubbles: true }));
    selectEl.dispatchEvent(new Event("input", { bubbles: true }));
  }
}

function openCustomSelect(selectEl) {
  const entry = selectRegistry.get(selectEl);
  if (!entry || selectEl.disabled) return;

  if (activeSession?.selectEl === selectEl) {
    closeActiveCustomSelect(true);
    return;
  }
  closeActiveCustomSelect(false);

  const { wrapper, trigger } = entry;
  const menuEl = ensureMenuEl(resolvePopoverMountTarget(trigger));
  const options = Array.from(selectEl.options || []);
  if (!options.length) return;

  const frag = document.createDocumentFragment();
  options.forEach((opt, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cs-option" + (idx === selectEl.selectedIndex ? " is-selected" : "");
    btn.setAttribute("role", "option");
    btn.setAttribute("aria-selected", idx === selectEl.selectedIndex ? "true" : "false");
    btn.dataset.csIdx = String(idx);
    btn.disabled = Boolean(opt.disabled);

    const txt = document.createElement("span");
    txt.className = "cs-option-label";
    txt.textContent = opt.textContent;
    btn.appendChild(txt);

    if (idx === selectEl.selectedIndex) {
      const chk = document.createElement("span");
      chk.className = "cs-option-check";
      chk.innerHTML = ICON_CHECK;
      btn.appendChild(chk);
    }
    frag.appendChild(btn);
  });

  const scroller = menuEl.querySelector(".cs-menu-scroll") || menuEl;
  scroller.replaceChildren(frag);
  menuEl.classList.remove("hidden");
  try {
    menuEl.showPopover?.();
  } catch {}
  trigger.setAttribute("aria-expanded", "true");

  const menuAc = new AbortController();
  const initialIdx = Math.max(0, selectEl.selectedIndex);
  const onPointerMove = createRafThrottled((ev) => {
    const optBtn = ev.target?.closest?.(".cs-option[data-cs-idx]");
    if (!optBtn || optBtn.disabled) return;
    const idx = Number(optBtn.dataset.csIdx);
    if (activeSession && activeSession.highlightedIdx !== idx) {
      updateHighlightedOption(menuEl, idx);
    }
  });
  activeSession = {
    selectEl,
    wrapper,
    trigger,
    menuEl,
    menuAc,
    onPointerMove,
    highlightedIdx: initialIdx,
  };

  positionMenu(trigger, menuEl);
  updateHighlightedOption(menuEl, initialIdx);
  const isTop = menuEl.dataset.placement === "top";
  menuEl.style.transformOrigin = isTop ? "bottom center" : "top center";
  runMotion(
    "cs:menu",
    menuEl,
    [
      { opacity: 0, transform: isTop ? "translate3d(0, 4px, 0) scale(0.985)" : "translate3d(0, -4px, 0) scale(0.985)" },
      { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
    ],
    { duration: 260, easing: "cubic-bezier(0.25, 1, 0.5, 1)", fill: "both" }
  );

  pushOverlay({
    id: "custom-select",
    el: menuEl,
    triggerEl: trigger,
    anchorEl: trigger,
    restoreFocus: true,
    closeOnOutside: true,
    closeOnScroll: true,
    closeFn: () => teardownCustomSelectSession(),
  });

  menuEl.addEventListener(
    "click",
    (ev) => {
      const optBtn = ev.target.closest(".cs-option[data-cs-idx]");
      if (!optBtn || optBtn.disabled) return;
      ev.stopPropagation();
      commitOptionSelection(selectEl, Number(optBtn.dataset.csIdx));
    },
    { signal: menuAc.signal }
  );

  menuEl.addEventListener("pointermove", onPointerMove, { signal: menuAc.signal });
}

export function enhanceSelect(selectEl) {
  if (!selectEl || selectEl.tagName !== "SELECT") return;
  if (selectRegistry.has(selectEl)) {
    syncCustomSelect(selectEl);
    return;
  }

  const associatedLabels = getAssociatedLabels(selectEl);
  const rowContainer = selectEl.closest(
    ".setting-item, .form-row, .setting-row-inline, .csv-col-row"
  );

  const wrapper = document.createElement("div");
  wrapper.className = "cs-wrapper";

  const nativeSlot = document.createElement("span");
  nativeSlot.className = "cs-native-slot";
  nativeSlot.setAttribute("aria-hidden", "true");

  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "cs-trigger";
  trigger.setAttribute("role", "combobox");
  trigger.setAttribute("aria-haspopup", "listbox");
  trigger.setAttribute("aria-expanded", "false");
  trigger.dataset.forSelect = selectEl.id || "";
  if (selectEl.getAttribute("aria-label")) {
    trigger.setAttribute("aria-label", selectEl.getAttribute("aria-label"));
  }

  const labelEl = document.createElement("span");
  labelEl.className = "cs-trigger-label";

  const iconEl = document.createElement("span");
  iconEl.className = "cs-trigger-icon";
  iconEl.innerHTML = ICON_CHEVRON;

  trigger.append(labelEl, iconEl);

  selectEl.classList.add("cs-native-hidden");
  selectEl.tabIndex = -1;
  selectEl.setAttribute("aria-hidden", "true");
  selectEl.setAttribute("autocomplete", "off");

  selectEl.parentNode?.insertBefore(wrapper, selectEl);
  wrapper.append(trigger, nativeSlot);
  nativeSlot.appendChild(selectEl);

  const ac = new AbortController();
  const observer = new MutationObserver(() => syncCustomSelect(selectEl));
  observer.observe(selectEl, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["disabled", "title", "data-tip"],
  });

  trigger.addEventListener(
    "click",
    (ev) => {
      ev.stopPropagation();
      openCustomSelect(selectEl);
    },
    { signal: ac.signal }
  );

  // 标签文字的点击统一转发给可见触发器，阻止 WebView2 把默认动作继续派发给原生 select。
  associatedLabels.forEach((label) => {
    label.addEventListener(
      "click",
      (ev) => {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        if (selectEl.disabled) return;
        trigger.focus({ preventScroll: true });
        openCustomSelect(selectEl);
      },
      { capture: true, signal: ac.signal }
    );
  });

  // 行容器/代理壳的纯空白点击不打开下拉，也不把事件交给隐藏的原生 select。
  wrapper.addEventListener(
    "click",
    (ev) => {
      if (ev.target === wrapper || ev.target === nativeSlot) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
      }
    },
    { capture: true, signal: ac.signal }
  );

  rowContainer?.addEventListener(
    "click",
    (ev) => {
      const target = ev.target;
      if (!(target instanceof Element)) return;
      if (
        target !== rowContainer &&
        target.closest("button, input, textarea, select, label, a, [role=button], [role=combobox]")
      ) {
        return;
      }
      ev.preventDefault();
      ev.stopImmediatePropagation();
    },
    { capture: true, signal: ac.signal }
  );

  ["pointerdown", "mousedown", "click", "focus"].forEach((type) => {
    selectEl.addEventListener(
      type,
      (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (type === "focus") selectEl.blur();
      },
      { capture: true, signal: ac.signal }
    );
  });

  trigger.addEventListener(
    "keydown",
    (ev) => {
      if (selectEl.disabled) return;
      if (ev.key === "ArrowDown" || ev.key === "ArrowUp" || ev.key === "Enter" || ev.key === " ") {
        if (activeSession?.selectEl !== selectEl) {
          ev.preventDefault();
          ev.stopPropagation();
          openCustomSelect(selectEl);
        }
      }
    },
    { signal: ac.signal }
  );

  selectEl.addEventListener(
    "change",
    () => syncCustomSelect(selectEl),
    { signal: ac.signal }
  );

  selectRegistry.set(selectEl, { wrapper, trigger, labelEl, observer, ac });
  syncCustomSelect(selectEl);
}

export function enhanceSelectsIn(root = document.body) {
  if (!root) return;
  root.querySelectorAll("select").forEach(enhanceSelect);
}

export function syncCustomSelectsIn(root = document.body) {
  if (!root) return;
  root.querySelectorAll("select").forEach((sel) => {
    if (selectRegistry.has(sel)) syncCustomSelect(sel);
    else enhanceSelect(sel);
  });
}

export function initCustomSelects() {
  if (!globalAc) {
    globalAc = new AbortController();
    const { signal } = globalAc;

    window.addEventListener(
      "keydown",
      (ev) => {
        if (!activeSession) return;
        const { selectEl, menuEl, highlightedIdx } = activeSession;
        const opts = Array.from(menuEl.querySelectorAll(".cs-option"));
        if (!opts.length) return;

        if (ev.key === "ArrowDown") {
          ev.preventDefault();
          ev.stopPropagation();
          let next = highlightedIdx;
          for (let step = 0; step < opts.length; step++) {
            next = (next + 1) % opts.length;
            if (!opts[next].disabled) break;
          }
          updateHighlightedOption(menuEl, next);
          return;
        }
        if (ev.key === "ArrowUp") {
          ev.preventDefault();
          ev.stopPropagation();
          let next = highlightedIdx;
          for (let step = 0; step < opts.length; step++) {
            next = (next - 1 + opts.length) % opts.length;
            if (!opts[next].disabled) break;
          }
          updateHighlightedOption(menuEl, next);
          return;
        }
        if (ev.key === "Home") {
          ev.preventDefault();
          ev.stopPropagation();
          const first = opts.findIndex((o) => !o.disabled);
          if (first >= 0) updateHighlightedOption(menuEl, first);
          return;
        }
        if (ev.key === "End") {
          ev.preventDefault();
          ev.stopPropagation();
          for (let i = opts.length - 1; i >= 0; i--) {
            if (!opts[i].disabled) {
              updateHighlightedOption(menuEl, i);
              break;
            }
          }
          return;
        }
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          ev.stopPropagation();
          commitOptionSelection(selectEl, highlightedIdx);
        }
      },
      { capture: true, signal }
    );
  }

  enhanceSelectsIn(document.body);

  if (!rootObserver) {
    rootObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        m.addedNodes.forEach((node) => {
          if (!(node instanceof Element)) return;
          if (node.tagName === "SELECT") {
            enhanceSelect(node);
          } else if (node.querySelectorAll) {
            node.querySelectorAll("select").forEach(enhanceSelect);
          }
        });
      }
    });
    rootObserver.observe(document.body, { childList: true, subtree: true });
  }
}
