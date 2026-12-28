// 自研圆角三滑块取色面板（Top-Layer popover="manual" + overlay-manager 浮层栈 + HSV 实时联动 + 键盘完整可达）
import {
  resolvePopoverMountTarget,
  clampPopoverToViewport,
  pushOverlay,
  closeOverlay,
} from "./overlay-manager.js";

const PRESET_SWATCHES = [
  "#1b1f24",
  "#0067c0",
  "#0f764b",
  "#694db8",
  "#d97706",
  "#c42b1c",
  "#e6edf3",
  "#60cdff",
];

const pickerRegistry = new WeakMap();
let rootObserver = null;
let activeSession = null; // { inputEl, wrapper, swatchBtn, dotEl, textEl, popEl, popAc }

export function normalizeHexColor(val) {
  const raw = String(val || "").trim();
  const body = raw.startsWith("#") ? raw.slice(1) : raw;
  if (/^[0-9a-fA-F]{6}$/.test(body)) {
    return `#${body.toLowerCase()}`;
  }
  if (/^[0-9a-fA-F]{3}$/.test(body)) {
    return `#${body[0]}${body[0]}${body[1]}${body[1]}${body[2]}${body[2]}`.toLowerCase();
  }
  return "";
}

export function hexToHsv(hex) {
  const clean = normalizeHexColor(hex) || "#0067c0";
  const r = parseInt(clean.slice(1, 3), 16) / 255;
  const g = parseInt(clean.slice(3, 5), 16) / 255;
  const b = parseInt(clean.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const s = max === 0 ? 0 : (d / max) * 100;
  const v = max * 100;
  return { h: Math.round(h), s: Math.round(s), v: Math.round(v) };
}

export function hsvToHex(h, s, v) {
  const hh = ((Number(h) % 360) + 360) % 360;
  const ss = Math.min(100, Math.max(0, Number(s))) / 100;
  const vv = Math.min(100, Math.max(0, Number(v))) / 100;
  const c = vv * ss;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = vv - c;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hh < 60) [r, g, b] = [c, x, 0];
  else if (hh < 120) [r, g, b] = [x, c, 0];
  else if (hh < 180) [r, g, b] = [0, c, x];
  else if (hh < 240) [r, g, b] = [0, x, c];
  else if (hh < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];

  const toHex = (n) => Math.round((n + m) * 255).toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function ensurePickerPopover(mountParent) {
  let pop = document.getElementById("cuesql-color-picker");
  if (!pop) {
    pop = document.createElement("div");
    pop.id = "cuesql-color-picker";
    pop.className = "cp-popover hidden";
    pop.setAttribute("popover", "manual");
    pop.setAttribute("role", "dialog");
    pop.setAttribute("aria-label", "颜色选择器");
    pop.innerHTML = `
      <div class="cp-presets" role="group" aria-label="推荐预设色">
        ${PRESET_SWATCHES.map(
          (c) =>
            `<button type="button" class="cp-preset-dot" data-cp-swatch="${c}" style="background:${c}" title="${c}" aria-label="选择颜色 ${c}"></button>`
        ).join("")}
      </div>
      <div class="cp-sliders">
        <label class="cp-slider-row">
          <span>色相</span>
          <input id="cp-slider-h" class="cp-slider" type="range" min="0" max="360" step="1" aria-label="色相" />
        </label>
        <label class="cp-slider-row">
          <span>饱和</span>
          <input id="cp-slider-s" class="cp-slider" type="range" min="0" max="100" step="1" aria-label="饱和度" />
        </label>
        <label class="cp-slider-row">
          <span>明度</span>
          <input id="cp-slider-v" class="cp-slider" type="range" min="0" max="100" step="1" aria-label="明度" />
        </label>
      </div>
      <div class="cp-hex-row">
        <span id="cp-preview-chip" class="cp-preview-chip" aria-hidden="true"></span>
        <input id="cp-hex-input" class="cp-hex-input" type="text" maxlength="7" spellcheck="false" aria-label="十六进制色值" />
        <button id="cp-close-btn" type="button" class="btn btn-sm btn-ghost">完成</button>
      </div>
    `;
  }
  const targetParent = mountParent || document.body;
  if (pop.parentElement !== targetParent) {
    targetParent.appendChild(pop);
  }
  return pop;
}

function positionPicker(trigger, popEl) {
  const r = trigger.getBoundingClientRect();
  const pr = popEl.getBoundingClientRect();
  const pw = pr.width || 280;
  const ph = pr.height || 216;
  const pad = 8;

  const spaceBelow = window.innerHeight - r.bottom - pad;
  const spaceAbove = r.top - pad;
  const flipUp = spaceBelow < ph + 4 && spaceAbove > spaceBelow;

  const left = Math.max(pad, Math.min(r.left, window.innerWidth - pw - pad));
  const top = flipUp
    ? Math.max(pad, r.top - ph - 6)
    : Math.min(r.bottom + 6, Math.max(pad, window.innerHeight - ph - pad));

  popEl.style.left = `${Math.round(left)}px`;
  popEl.style.top = `${Math.round(top)}px`;
}

export function isColorPickerOpen() {
  const pop = document.getElementById("cuesql-color-picker");
  return Boolean(activeSession && pop && !pop.classList.contains("hidden"));
}

function teardownColorPickerSession() {
  if (!activeSession) return;
  const { swatchBtn, popEl, popAc } = activeSession;
  popAc?.abort();
  swatchBtn?.setAttribute("aria-expanded", "false");
  if (popEl) {
    popEl.classList.add("hidden");
    try {
      if (popEl.matches(":popover-open")) popEl.hidePopover();
    } catch {}
  }
  activeSession = null;
}

export function closeActiveColorPicker(restoreFocus = false) {
  if (!activeSession) return;
  if (!closeOverlay("color-picker", restoreFocus)) {
    const swatchBtn = activeSession.swatchBtn;
    teardownColorPickerSession();
    if (restoreFocus) swatchBtn?.focus?.({ preventScroll: true });
  }
}

function syncPickerControlsFromHex(popEl, hex) {
  const normalized = normalizeHexColor(hex) || "#0067c0";
  const { h, s, v } = hexToHsv(normalized);
  const hEl = popEl.querySelector("#cp-slider-h");
  const sEl = popEl.querySelector("#cp-slider-s");
  const vEl = popEl.querySelector("#cp-slider-v");
  const chip = popEl.querySelector("#cp-preview-chip");
  const hexEl = popEl.querySelector("#cp-hex-input");

  if (hEl) {
    hEl.value = String(h);
    hEl.style.background =
      "linear-gradient(90deg,#ff0000 0%,#ffff00 17%,#00ff00 33%,#00ffff 50%,#0000ff 67%,#ff00ff 83%,#ff0000 100%)";
  }
  if (sEl) {
    sEl.value = String(s);
    sEl.style.background = `linear-gradient(90deg, ${hsvToHex(h, 0, v)}, ${hsvToHex(h, 100, v)})`;
  }
  if (vEl) {
    vEl.value = String(v);
    vEl.style.background = `linear-gradient(90deg, #000000, ${hsvToHex(h, s, 100)})`;
  }
  if (chip) chip.style.background = normalized;
  if (hexEl && document.activeElement !== hexEl) hexEl.value = normalized;
}

function emitColorChange(inputEl, hex) {
  const clean = normalizeHexColor(hex);
  if (!clean) return;
  if (inputEl.value.toLowerCase() !== clean) {
    inputEl.value = clean;
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    inputEl.dispatchEvent(new Event("change", { bubbles: true }));
  }
  syncColorPickerButton(inputEl);
}

export function syncColorPickerButton(inputEl) {
  if (!inputEl) return;
  const entry = pickerRegistry.get(inputEl);
  if (!entry) return;
  const hex = normalizeHexColor(inputEl.value) || "#0067c0";
  entry.dotEl.style.background = hex;
  entry.textEl.textContent = hex.toUpperCase();
  entry.swatchBtn.disabled = Boolean(inputEl.disabled);
}

export function openColorPickerForInput(inputEl) {
  const entry = pickerRegistry.get(inputEl);
  if (!entry || inputEl.disabled) return;
  if (activeSession?.inputEl === inputEl) {
    closeActiveColorPicker(true);
    return;
  }
  closeActiveColorPicker(false);

  const { wrapper, swatchBtn } = entry;
  const popEl = ensurePickerPopover(resolvePopoverMountTarget(swatchBtn));
  popEl.classList.remove("hidden");
  try {
    popEl.showPopover?.();
  } catch {}
  swatchBtn.setAttribute("aria-expanded", "true");

  const startHex = normalizeHexColor(inputEl.value) || "#0067c0";
  syncPickerControlsFromHex(popEl, startHex);
  const hexInput = popEl.querySelector("#cp-hex-input");
  if (hexInput) hexInput.value = startHex;

  clampPopoverToViewport(popEl, { anchorEl: swatchBtn, gap: 6, margin: 8 });

  const popAc = new AbortController();
  const { signal } = popAc;
  activeSession = { inputEl, wrapper, swatchBtn, dotEl: entry.dotEl, textEl: entry.textEl, popEl, popAc };

  pushOverlay({
    id: "color-picker",
    el: popEl,
    triggerEl: swatchBtn,
    anchorEl: swatchBtn,
    restoreFocus: true,
    closeOnOutside: true,
    closeOnScroll: true,
    closeFn: () => teardownColorPickerSession(),
  });

  let hsv = hexToHsv(startHex);

  const applyFromHsv = () => {
    const h = Number(popEl.querySelector("#cp-slider-h")?.value ?? hsv.h);
    const s = Number(popEl.querySelector("#cp-slider-s")?.value ?? hsv.s);
    const v = Number(popEl.querySelector("#cp-slider-v")?.value ?? hsv.v);
    hsv = { h, s, v };
    const nextHex = hsvToHex(h, s, v);
    syncPickerControlsFromHex(popEl, nextHex);
    const hInp = popEl.querySelector("#cp-hex-input");
    if (hInp) hInp.value = nextHex;
    emitColorChange(inputEl, nextHex);
  };

  popEl.querySelector("#cp-slider-h")?.addEventListener("input", applyFromHsv, { signal });
  popEl.querySelector("#cp-slider-s")?.addEventListener("input", applyFromHsv, { signal });
  popEl.querySelector("#cp-slider-v")?.addEventListener("input", applyFromHsv, { signal });

  popEl.addEventListener(
    "click",
    (ev) => {
      const preset = ev.target.closest("[data-cp-swatch]");
      if (preset) {
        ev.stopPropagation();
        const c = normalizeHexColor(preset.dataset.cpSwatch);
        if (c) {
          hsv = hexToHsv(c);
          syncPickerControlsFromHex(popEl, c);
          if (hexInput) hexInput.value = c;
          emitColorChange(inputEl, c);
        }
        return;
      }
      if (ev.target.closest("#cp-close-btn")) {
        ev.stopPropagation();
        closeActiveColorPicker(true);
      }
    },
    { signal }
  );

  hexInput?.addEventListener(
    "input",
    () => {
      const valid = normalizeHexColor(hexInput.value);
      if (valid) {
        hsv = hexToHsv(valid);
        syncPickerControlsFromHex(popEl, valid);
        emitColorChange(inputEl, valid);
      }
    },
    { signal }
  );

  hexInput?.addEventListener(
    "keydown",
    (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        ev.stopPropagation();
        const valid = normalizeHexColor(hexInput.value);
        if (valid) emitColorChange(inputEl, valid);
        closeActiveColorPicker(true);
      }
    },
    { signal }
  );

  hexInput?.addEventListener(
    "blur",
    () => {
      const valid = normalizeHexColor(hexInput.value);
      if (!valid) {
        hexInput.value = normalizeHexColor(inputEl.value) || "#0067c0";
      }
    },
    { signal }
  );

  requestAnimationFrame(() => popEl.querySelector("#cp-slider-h")?.focus({ preventScroll: true }));
}

export function enhanceColorInput(inputEl) {
  if (!inputEl || inputEl.tagName !== "INPUT" || inputEl.type !== "color") return;
  if (pickerRegistry.has(inputEl)) {
    syncColorPickerButton(inputEl);
    return;
  }

  const wrapper = document.createElement("span");
  wrapper.className = "cp-wrapper";

  const swatchBtn = document.createElement("button");
  swatchBtn.type = "button";
  swatchBtn.className = "cp-swatch-btn";
  swatchBtn.setAttribute("aria-haspopup", "dialog");
  swatchBtn.setAttribute("aria-expanded", "false");
  if (inputEl.id) swatchBtn.dataset.forColor = inputEl.id;

  const dotEl = document.createElement("span");
  dotEl.className = "cp-swatch-dot";
  const textEl = document.createElement("span");
  swatchBtn.append(dotEl, textEl);

  inputEl.classList.add("cp-native-hidden");
  inputEl.tabIndex = -1;
  inputEl.setAttribute("aria-hidden", "true");

  inputEl.parentNode?.insertBefore(wrapper, inputEl);
  wrapper.append(swatchBtn, inputEl);

  const ac = new AbortController();
  swatchBtn.addEventListener(
    "click",
    (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      openColorPickerForInput(inputEl);
    },
    { signal: ac.signal }
  );

  inputEl.addEventListener("change", () => syncColorPickerButton(inputEl), { signal: ac.signal });
  inputEl.addEventListener("input", () => syncColorPickerButton(inputEl), { signal: ac.signal });

  pickerRegistry.set(inputEl, { wrapper, swatchBtn, dotEl, textEl, ac });
  syncColorPickerButton(inputEl);
}

export function syncColorPickerButtonsIn(root = document.body) {
  if (!root) return;
  root.querySelectorAll('input[type="color"]').forEach((inp) => enhanceColorInput(inp));
}

export function initColorPickers() {
  syncColorPickerButtonsIn(document.body);

  if (!rootObserver) {
    rootObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        m.addedNodes.forEach((node) => {
          if (!(node instanceof Element)) return;
          if (node.tagName === "INPUT" && node.getAttribute("type") === "color") {
            enhanceColorInput(node);
          } else if (node.querySelectorAll) {
            node.querySelectorAll('input[type="color"]').forEach(enhanceColorInput);
          }
        });
      }
    });
    rootObserver.observe(document.body, { childList: true, subtree: true });
  }
}
