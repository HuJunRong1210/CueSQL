// 长文本与结构化内容 Top-Layer 速览浮层（popover="manual" + overlay-manager 浮层栈 + 自动格式化 + 一键复制）
import {
  resolvePopoverMountTarget,
  clampPopoverToViewport,
  pushOverlay,
  closeOverlay,
} from "./overlay-manager.js";

let peekAc = null;
let restoreFocusTarget = null;

function formatPeekText(rawText) {
  const s = String(rawText ?? "");
  const trimmed = s.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {}
  }
  return s;
}

function ensurePeekPopover(mountParent) {
  let pop = document.getElementById("cuesql-cell-peek");
  if (!pop) {
    pop = document.createElement("div");
    pop.id = "cuesql-cell-peek";
    pop.className = "cell-peek-popover hidden";
    pop.setAttribute("popover", "manual");
    pop.setAttribute("role", "dialog");
    pop.setAttribute("aria-label", "单元格内容速览");
    pop.innerHTML = `
      <div class="cell-peek-head">
        <span id="cell-peek-title" class="cell-peek-title"></span>
        <div class="cell-peek-actions">
          <button id="btn-cell-peek-copy" type="button" class="btn btn-sm btn-ghost">复制全文</button>
          <button id="btn-cell-peek-close" type="button" class="btn-icon" aria-label="关闭速览" title="关闭 (Esc)"><span aria-hidden="true">✕</span></button>
        </div>
      </div>
      <pre id="cell-peek-pre" class="cell-peek-pre"></pre>
    `;
  }
  const targetParent = mountParent || document.body;
  if (pop.parentElement !== targetParent) {
    targetParent.appendChild(pop);
  }
  return pop;
}

export function isCellPeekOpen() {
  const pop = document.getElementById("cuesql-cell-peek");
  return Boolean(pop && !pop.classList.contains("hidden"));
}

function teardownCellPeek() {
  const pop = document.getElementById("cuesql-cell-peek");
  peekAc?.abort();
  peekAc = null;
  if (pop) {
    pop.classList.add("hidden");
    try {
      if (pop.matches(":popover-open")) pop.hidePopover();
    } catch {}
  }
  restoreFocusTarget = null;
}

export function closeCellPeekPopover(restoreFocus = false) {
  const target = restoreFocus ? restoreFocusTarget : null;
  if (!closeOverlay("cell-peek", false)) {
    teardownCellPeek();
  }
  target?.focus?.({ preventScroll: true });
}

export function openCellPeekPopover({ title = "单元格详情", text = "", anchorEl = null, x = null, y = null }) {
  closeCellPeekPopover(false);

  const pop = ensurePeekPopover(resolvePopoverMountTarget(anchorEl));
  restoreFocusTarget = anchorEl || document.activeElement;

  const formatted = formatPeekText(text);
  const titleEl = pop.querySelector("#cell-peek-title");
  const preEl = pop.querySelector("#cell-peek-pre");
  const copyBtn = pop.querySelector("#btn-cell-peek-copy");
  if (titleEl) titleEl.textContent = title;
  if (preEl) preEl.textContent = formatted;
  if (copyBtn) copyBtn.textContent = "复制全文";

  pop.classList.remove("hidden");
  try {
    pop.showPopover?.();
  } catch {}

  const pr = pop.getBoundingClientRect();
  const pw = pr.width || 420;
  const ph = pr.height || 280;
  const pad = 10;
  const fallbackX = anchorEl ? x : Math.max(pad, (window.innerWidth - pw) / 2);
  const fallbackY = anchorEl ? y : Math.max(pad, (window.innerHeight - ph) / 2);
  clampPopoverToViewport(pop, { anchorEl, x: fallbackX, y: fallbackY, gap: 6, margin: pad });

  peekAc = new AbortController();
  const { signal } = peekAc;

  pushOverlay({
    id: "cell-peek",
    el: pop,
    triggerEl: anchorEl,
    anchorEl,
    restoreFocus: false,
    closeOnOutside: true,
    closeOnScroll: true,
    closeFn: () => teardownCellPeek(),
  });

  pop.querySelector("#btn-cell-peek-close")?.addEventListener(
    "click",
    (ev) => {
      ev.stopPropagation();
      closeCellPeekPopover(true);
    },
    { signal }
  );

  copyBtn?.addEventListener(
    "click",
    async (ev) => {
      ev.stopPropagation();
      try {
        await navigator.clipboard.writeText(formatted);
        copyBtn.textContent = "已复制 ✓";
        setTimeout(() => {
          if (copyBtn.isConnected) copyBtn.textContent = "复制全文";
        }, 1200);
      } catch {}
    },
    { signal }
  );

  requestAnimationFrame(() => pop.querySelector("#btn-cell-peek-copy")?.focus({ preventScroll: true }));
}
