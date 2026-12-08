import { api } from "./api.js";
import { appState } from "./state.js";
import { updateEditorAppearance, updateCompletionHabits } from "./editor.js";
import {
  runViewTransition,
  runMotion,
  animateFlip,
  animateModalHeight,
  shouldSkipMotion,
} from "./motion.js";
import { initStoragePanel, refreshStorageOverview } from "./storage.js";
import { syncDockState, tryAcquireDockSwitchLock } from "./dock.js";
import { syncCustomSelectsIn } from "./custom-select.js";
import { initColorPickers, syncColorPickerButtonsIn } from "./color-picker.js";

const $ = (id) => document.getElementById(id);

let draftSettings = null;
let backupSettings = null;
let activeSection = "appearance";
let resetConfirmPending = false;
let resetConfirmTimer = null;
let onStatusCallback = null;
let onToastCallback = null;
let onOpenOnboardingCallback = null;
let onOpenFeedbackCallback = null;

function cloneObj(o) {
  return JSON.parse(JSON.stringify(o));
}

const EDITOR_FONT_MIN = 12;
const EDITOR_FONT_MAX = 22;
const EDITOR_FONT_DEFAULT = 15;

/** 将滑块当前值换算为主题色进度填充（0~100%），供 base.css 的渐变轨道使用。 */
export function syncRangeFill(el) {
  if (!el || el.type !== "range" || el.classList?.contains("cp-slider")) return;
  const min = Number(el.min || 0);
  const max = Number(el.max || 100);
  const val = Number(el.value || 0);
  const pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
  el.style.setProperty("--range-progress", `${Math.min(100, Math.max(0, pct)).toFixed(2)}%`);
}

export function syncRangeFills(root = document) {
  root.querySelectorAll?.('input[type="range"]:not(.cp-slider)').forEach(syncRangeFill);
}

let rangeFillDelegationBound = false;
export function initRangeFillSync() {
  if (rangeFillDelegationBound) return;
  rangeFillDelegationBound = true;
  document.addEventListener(
    "input",
    (ev) => {
      if (ev.target instanceof HTMLInputElement && ev.target.type === "range") {
        syncRangeFill(ev.target);
      }
    },
    { capture: true, passive: true }
  );
  syncRangeFills(document);
}

const VALID_THEMES = new Set([
  "light",
  "dark",
  "pure-black",
  "warm-paper",
  "ocean-blue",
  "mint-forest",
  "lavender-mist",
]);

const VALID_PERF_TIERS = new Set(["eco", "balanced", "liquid"]);
const VALID_DOCK_POSITIONS = new Set(["bottom", "right", "top"]);
function normalizeDockPosition(pos) {
  if (pos === "left") return "right";
  return VALID_DOCK_POSITIONS.has(pos) ? pos : "bottom";
}
const VALID_BG_MODES = new Set(["default", "solid", "gradient", "image"]);
const VALID_TERMINAL_EFFECTS = new Set(["standard", "shadow", "glow", "contrast"]);
const VALID_DENSITIES = new Set(["compact", "comfortable", "spacious"]);

const UI_FONT_PRESETS = new Set(["", "Microsoft YaHei UI", "Segoe UI", "PingFang SC"]);
const TERMINAL_FONT_PRESETS = new Set(["", "Cascadia Code", "JetBrains Mono", "Fira Code", "Consolas"]);

export const APPEARANCE_RECIPES = {
  minimal: {
    label: "极简办公",
    patch: {
      perf_tier: "balanced",
      bg_mode: "default",
      ui_transparency: 0,
      bg_overlay_opacity: 20,
      reading_protection: true,
      allow_full_transparency: false,
      eye_care: false,
      density: "compact",
      table_zebra_stripes: true,
      terminal_effect: "standard",
    },
  },
  wallpaper: {
    label: "通透壁纸",
    patch: {
      perf_tier: "liquid",
      ui_transparency: 34,
      bg_overlay_opacity: 35,
      reading_protection: true,
      allow_full_transparency: false,
      eye_care: false,
      density: "comfortable",
      table_zebra_stripes: true,
      terminal_effect: "shadow",
    },
  },
  night: {
    label: "深夜沉浸",
    patch: {
      theme: "dark",
      perf_tier: "liquid",
      ui_transparency: 24,
      bg_overlay_opacity: 45,
      reading_protection: true,
      allow_full_transparency: false,
      eye_care: false,
      density: "comfortable",
      table_zebra_stripes: true,
      terminal_effect: "glow",
    },
  },
  study: {
    label: "护眼学习",
    patch: {
      theme: "warm-paper",
      perf_tier: "balanced",
      ui_transparency: 12,
      bg_overlay_opacity: 30,
      reading_protection: true,
      allow_full_transparency: false,
      eye_care: true,
      density: "spacious",
      table_zebra_stripes: true,
      terminal_effect: "contrast",
    },
  },
};

const BG_GRADIENT_PRESETS = {
  ocean: { start: "#0f2027", end: "#2c5364", angle: 135 },
  sunset: { start: "#f6d365", end: "#fda085", angle: 135 },
  aurora: { start: "#2b5876", end: "#4e4376", angle: 135 },
  forest: { start: "#d4fc79", end: "#96e6a1", angle: 135 },
};

const THEME_BASE_PAIR = {
  light: { bg: "#f3f5f8", text: "#1b1f24", muted: "#5f6b7a" },
  dark: { bg: "#111318", text: "#e6edf3", muted: "#9aa4b2" },
  "pure-black": { bg: "#000000", text: "#f2f4f8", muted: "#9ea7b3" },
  "warm-paper": { bg: "#f3ede3", text: "#2c2218", muted: "#756555" },
  "ocean-blue": { bg: "#eaf2fa", text: "#102338", muted: "#4b627a" },
  "mint-forest": { bg: "#ebf4ed", text: "#13291e", muted: "#4c6b5a" },
  "lavender-mist": { bg: "#f0ecf8", text: "#211936", muted: "#62567d" },
};

const THEME_GRADIENT_PRESETS = {
  light: { start: "#f6f8fb", end: "#e8eef7", angle: 135 },
  dark: { start: "#161920", end: "#222938", angle: 135 },
  "pure-black": { start: "#000000", end: "#0c1222", angle: 135 },
  "warm-paper": { start: "#fbf6ee", end: "#efe1ce", angle: 135 },
  "ocean-blue": { start: "#f2f7fc", end: "#dcebfa", angle: 135 },
  "mint-forest": { start: "#f1f9f3", end: "#d8eee0", angle: 135 },
  "lavender-mist": { start: "#f6f3fc", end: "#e6dcf6", angle: 135 },
};

export const THEME_LABELS = {
  light: "精致清爽浅色",
  dark: "现代深邃炭灰",
  "pure-black": "纯黑暗夜",
  "warm-paper": "暖雾小猫",
  "ocean-blue": "海洋蔚蓝",
  "mint-forest": "薄荷青翠",
  "lavender-mist": "薄雾淡紫",
};

export const THEME_CAPTION_COLORS = {
  light: { caption: "#f8fafc", text: "#1b1f24" },
  dark: { caption: "#1e222b", text: "#e6edf3" },
  "pure-black": { caption: "#000000", text: "#ffffff" },
  "warm-paper": { caption: "#f6f0e4", text: "#2c2218" },
  "ocean-blue": { caption: "#eef5fc", text: "#102338" },
  "mint-forest": { caption: "#edf7f0", text: "#13291e" },
  "lavender-mist": { caption: "#f3effb", text: "#211936" },
};

let systemThemeWatcherAttached = false;
let cachedBgImageName = "";
let cachedBgImageDataUrl = "";
let bgLoadSeq = 0;
let bgPreviewLoadSeq = 0;
let bgPreviewLoadingName = "";

function sanitizeHexColor(val) {
  const s = String(val || "").trim();
  return /^#[0-9a-fA-F]{6}$/.test(s) ? s.toLowerCase() : "";
}

function parseHexRgb(hex) {
  const clean = sanitizeHexColor(hex);
  if (!clean) return null;
  return {
    r: parseInt(clean.slice(1, 3), 16),
    g: parseInt(clean.slice(3, 5), 16),
    b: parseInt(clean.slice(5, 7), 16),
  };
}

function relLuminance({ r, g, b }) {
  const toLinear = (c) => {
    const x = c / 255;
    return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(rgbA, rgbB) {
  const l1 = relLuminance(rgbA);
  const l2 = relLuminance(rgbB);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function blendRgb(fg, bg, bgAlpha) {
  const a = Math.min(1, Math.max(0, bgAlpha));
  return {
    r: Math.round(fg.r * (1 - a) + bg.r * a),
    g: Math.round(fg.g * (1 - a) + bg.g * a),
    b: Math.round(fg.b * (1 - a) + bg.b * a),
  };
}

function normalizeThemeKey(theme) {
  if (theme === "liquid-sky") return "ocean-blue";
  if (theme === "liquid-obsidian") return "dark";
  if (theme === "liquid-warm-cat") return "warm-paper";
  return VALID_THEMES.has(theme) ? theme : "light";
}

function sanitizeFontName(raw) {
  const s = String(raw || "")
    .replace(/[{};<>"'\r\n]/g, "")
    .trim()
    .slice(0, 96);
  if (!s || s.toLowerCase() === "system" || s.toLowerCase() === "default") {
    return "";
  }
  return s;
}

function computeSurfaceAlphas(ap) {
  const transPct = Math.min(100, Math.max(0, Number(ap.ui_transparency ?? 18)));
  const controlAlpha = Math.max(0, 100 - transPct);
  const readingProtection = ap.reading_protection !== false;
  const allowFull = Boolean(ap.allow_full_transparency);
  let readingAlpha = controlAlpha;
  if (!allowFull) {
    readingAlpha = readingProtection
      ? Math.max(64, Math.min(100, controlAlpha + 18))
      : Math.max(52, controlAlpha);
  }
  const tier = VALID_PERF_TIERS.has(ap.perf_tier) ? ap.perf_tier : "balanced";
  const stickyThAlpha = allowFull
    ? Math.max(tier === "eco" ? 82 : 58, controlAlpha)
    : Math.max(76, Math.min(96, readingAlpha + 6));
  const overlayAlpha =
    tier === "eco"
      ? Math.max(88, controlAlpha)
      : tier === "liquid"
      ? Math.max(52, Math.min(94, controlAlpha + 10))
      : Math.max(58, Math.min(96, controlAlpha + 14));
  return {
    transPct,
    controlAlpha,
    readingAlpha,
    stickyThAlpha,
    overlayAlpha,
    readingProtection,
    allowFull,
  };
}

export function resolveEffectiveTheme(theme) {
  const norm = normalizeThemeKey(theme);
  return VALID_THEMES.has(norm) ? norm : "light";
}

export function syncWindowAppearance(theme) {
  const effective = resolveEffectiveTheme(theme);
  const pair = THEME_CAPTION_COLORS[effective] || THEME_CAPTION_COLORS.light;
  api.setWindowAppearance(effective, pair.caption, pair.text).catch(() => {});
}

export function resolveIsDark(theme) {
  const effective = resolveEffectiveTheme(theme);
  return effective === "dark" || effective === "pure-black";
}

export function resolveEffectivePerfTier(configuredTier) {
  const raw = VALID_PERF_TIERS.has(configuredTier) ? configuredTier : "balanced";
  const reducedMotion = Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
  const reducedTrans = Boolean(window.matchMedia?.("(prefers-reduced-transparency: reduce)")?.matches);
  if (raw === "liquid" && (reducedMotion || reducedTrans)) {
    return "balanced";
  }
  return raw;
}

function resolveBgGradientCss(ap) {
  const preset = BG_GRADIENT_PRESETS[ap.bg_gradient_id] || null;
  const start = sanitizeHexColor(ap.bg_gradient_start) || preset?.start || "#1d2b64";
  const end = sanitizeHexColor(ap.bg_gradient_end) || preset?.end || "#f8cdda";
  const angle = Math.min(360, Math.max(0, Number(ap.bg_gradient_angle ?? preset?.angle ?? 135)));
  return { start, end, angle, css: `linear-gradient(${angle}deg, ${start} 0%, ${end} 100%)` };
}

function triggerBgCrossfade(prevColor, prevImage, prevCustomOn) {
  if (shouldSkipMotion() || prevCustomOn !== "on") return;
  const baseLayer = document.querySelector(".app-bg-layer");
  if (!baseLayer) return;
  let fadeEl = document.getElementById("app-bg-fade-layer");
  if (!fadeEl) {
    fadeEl = document.createElement("div");
    fadeEl.id = "app-bg-fade-layer";
    fadeEl.className = "app-bg-fade-layer";
    baseLayer.insertAdjacentElement("afterend", fadeEl);
  }
  fadeEl.style.backgroundColor = prevColor || "transparent";
  fadeEl.style.backgroundImage = prevImage || "none";
  runMotion(
    "bg:crossfade",
    fadeEl,
    [{ opacity: 1 }, { opacity: 0 }],
    {
      duration: 360,
      fill: "both",
      easing: "cubic-bezier(0.25, 0.1, 0.25, 1)",
      cleanup: () => fadeEl.remove(),
    }
  );
}

function applyBackgroundVisuals(ap, onImageLoaded = null) {
  const root = document.documentElement;
  const applySeq = ++bgLoadSeq;
  const prevCustomOn = root.getAttribute("data-custom-bg");
  const prevBgColor = root.style.getPropertyValue("--custom-bg-color");
  const prevBgImage = root.style.getPropertyValue("--custom-bg-image");

  const bgMode = VALID_BG_MODES.has(ap.bg_mode) ? ap.bg_mode : "default";
  const overlayPct = Math.min(80, Math.max(0, Number(ap.bg_overlay_opacity ?? 35)));
  const imageFile = String(ap.bg_image_file || "").trim();
  const alphas = computeSurfaceAlphas(ap);
  root.style.setProperty("--control-alpha-pct", `${alphas.controlAlpha}%`);
  root.style.setProperty("--reading-alpha-pct", `${alphas.readingAlpha}%`);
  root.style.setProperty("--sticky-th-alpha-pct", `${alphas.stickyThAlpha}%`);
  root.style.setProperty("--overlay-alpha-pct", `${alphas.overlayAlpha}%`);

  if (bgMode === "solid") {
    const solid = sanitizeHexColor(ap.bg_color) || "#1e222b";
    if (prevBgColor !== solid || prevBgImage !== "none") {
      triggerBgCrossfade(prevBgColor, prevBgImage, prevCustomOn);
    }
    root.setAttribute("data-custom-bg", "on");
    root.style.setProperty("--custom-bg-color", solid);
    root.style.setProperty("--custom-bg-image", "none");
    root.style.setProperty("--custom-bg-overlay", String(overlayPct / 100));
    return;
  }

  if (bgMode === "gradient") {
    const grad = resolveBgGradientCss(ap);
    if (prevBgImage !== grad.css) {
      triggerBgCrossfade(prevBgColor, prevBgImage, prevCustomOn);
    }
    root.setAttribute("data-custom-bg", "on");
    root.style.setProperty("--custom-bg-color", "transparent");
    root.style.setProperty("--custom-bg-image", grad.css);
    root.style.setProperty("--custom-bg-overlay", String(overlayPct / 100));
    return;
  }

  if (bgMode === "image" && imageFile) {
    root.setAttribute("data-custom-bg", "on");
    root.style.setProperty("--custom-bg-color", "transparent");
    root.style.setProperty("--custom-bg-overlay", String(overlayPct / 100));
    if (cachedBgImageName === imageFile && cachedBgImageDataUrl) {
      root.style.setProperty("--custom-bg-image", `url("${cachedBgImageDataUrl}")`);
      return;
    }
    api
      .loadBackgroundImage(imageFile)
      .then((dataUrl) => {
        if (applySeq !== bgLoadSeq || !dataUrl) return;
        cachedBgImageName = imageFile;
        cachedBgImageDataUrl = dataUrl;
        root.style.setProperty("--custom-bg-image", `url("${dataUrl}")`);
        onImageLoaded?.();
      })
      .catch(() => {
        if (applySeq !== bgLoadSeq) return;
        cachedBgImageName = "";
        cachedBgImageDataUrl = "";
        root.style.setProperty("--custom-bg-image", "none");
        root.setAttribute("data-custom-bg", "off");
      });
    return;
  }

  root.setAttribute("data-custom-bg", "off");
  root.style.setProperty("--custom-bg-color", "transparent");
  root.style.setProperty("--custom-bg-image", "none");
  root.style.setProperty("--custom-bg-overlay", "0");
}

function updateContrastWarning(settings) {
  const warnEl = $("set-contrast-warning");
  const warnTxt = $("set-contrast-warning-text");
  if (!warnEl || !settings?.appearance) return;
  const ap = settings.appearance;
  const effectiveTheme = resolveEffectiveTheme(ap.theme);
  const base = THEME_BASE_PAIR[effectiveTheme] || THEME_BASE_PAIR.light;
  const textHex = sanitizeHexColor(ap.text_color_custom) || base.text;
  const textRgb = parseHexRgb(textHex);
  const baseBgRgb = parseHexRgb(base.bg);
  if (!textRgb || !baseBgRgb) {
    warnEl.classList.remove("is-visible");
    warnEl.setAttribute("aria-hidden", "true");
    return;
  }

  const bgMode = VALID_BG_MODES.has(ap.bg_mode) ? ap.bg_mode : "default";
  const overlayAlpha = Math.min(80, Math.max(0, Number(ap.bg_overlay_opacity ?? 35))) / 100;
  const alphas = computeSurfaceAlphas(ap);
  let ratio = contrastRatio(textRgb, baseBgRgb);
  let lowContrast = ratio < 4.5;
  let reasonMsg = "";

  if (bgMode === "solid") {
    const rawBg = parseHexRgb(sanitizeHexColor(ap.bg_color) || "#1e222b");
    if (rawBg) {
      const effectiveBg = blendRgb(rawBg, baseBgRgb, overlayAlpha);
      const rBg = contrastRatio(textRgb, effectiveBg);
      ratio = Math.min(ratio, rBg);
      if (ratio < 4.5) lowContrast = true;
    }
  } else if (bgMode === "gradient") {
    const g = resolveBgGradientCss(ap);
    const sRgb = parseHexRgb(g.start);
    const eRgb = parseHexRgb(g.end);
    if (sRgb && eRgb) {
      const r1 = contrastRatio(textRgb, blendRgb(sRgb, baseBgRgb, overlayAlpha));
      const r2 = contrastRatio(textRgb, blendRgb(eRgb, baseBgRgb, overlayAlpha));
      ratio = Math.min(ratio, r1, r2);
      if (ratio < 4.3) lowContrast = true;
    }
  } else if (bgMode === "image" && ap.bg_image_file && overlayAlpha < 0.25) {
    lowContrast = true;
    reasonMsg = "当前背景遮罩偏低，建议适当提高遮罩或点击右侧一键优化。";
  }

  if (bgMode !== "default" && alphas.allowFull && alphas.transPct >= 65) {
    lowContrast = true;
    reasonMsg = "当前界面几乎全透，复杂壁纸下建议提高柔和遮罩或恢复阅读区保护。";
  }

  if (lowContrast) {
    const msg =
      reasonMsg ||
      "当前文字颜色与背景明暗接近，可能影响阅读清晰度，可点击右侧按钮一键优化。";
    if (warnTxt) warnTxt.textContent = msg;
    else warnEl.textContent = msg;
    warnEl.classList.add("is-visible");
    warnEl.setAttribute("aria-hidden", "false");
  } else {
    warnEl.classList.remove("is-visible");
    warnEl.setAttribute("aria-hidden", "true");
  }
}

function syncCustomizationPreview(settings) {
  const card = $("perf-preview-card");
  if (!card || !settings?.appearance) return;
  const ap = settings.appearance;
  const bgMode = VALID_BG_MODES.has(ap.bg_mode) ? ap.bg_mode : "default";
  const imageFile = String(ap.bg_image_file || "").trim();
  const hasCustom = bgMode === "solid" || bgMode === "gradient" || (bgMode === "image" && Boolean(imageFile));
  const overlayPct = Math.min(80, Math.max(0, Number(ap.bg_overlay_opacity ?? 35)));
  const alphas = computeSurfaceAlphas(ap);

  card.dataset.previewCustomBg = hasCustom ? "on" : "off";
  card.dataset.previewZebra = ap.table_zebra_stripes !== false ? "on" : "off";
  card.style.setProperty("--control-alpha-pct", `${alphas.controlAlpha}%`);
  card.style.setProperty("--reading-alpha-pct", `${alphas.readingAlpha}%`);
  const tierForIdle = VALID_PERF_TIERS.has(ap.perf_tier) ? ap.perf_tier : "balanced";
  card.dataset.previewIdleFade =
    ap.dock_idle_fade !== false && tierForIdle !== "eco" && ap.dock_position !== "top" ? "on" : "off";
  if (bgMode === "solid") {
    card.style.backgroundColor = sanitizeHexColor(ap.bg_color) || "#1e222b";
    card.style.setProperty("--preview-bg-image", "none");
    card.style.setProperty("--preview-scrim-opacity", String(overlayPct / 100));
  } else if (bgMode === "gradient") {
    card.style.backgroundColor = "";
    card.style.setProperty("--preview-bg-image", resolveBgGradientCss(ap).css);
    card.style.setProperty("--preview-scrim-opacity", String(overlayPct / 100));
  } else if (bgMode === "image" && imageFile) {
    card.style.backgroundColor = "";
    card.style.setProperty("--preview-scrim-opacity", String(overlayPct / 100));
    if (cachedBgImageName === imageFile && cachedBgImageDataUrl) {
      card.style.setProperty("--preview-bg-image", `url("${cachedBgImageDataUrl}")`);
    } else {
      card.style.setProperty("--preview-bg-image", "none");
      if (bgPreviewLoadingName !== imageFile) {
        bgPreviewLoadSeq += 1;
        bgPreviewLoadingName = imageFile;
        const seq = ++bgPreviewLoadSeq;
        api
          .loadBackgroundImage(imageFile)
          .then((dataUrl) => {
            if (seq !== bgPreviewLoadSeq || !dataUrl) return;
            cachedBgImageName = imageFile;
            cachedBgImageDataUrl = dataUrl;
            if ($("dlg-settings")?.open && draftSettings) syncCustomizationPreview(draftSettings);
          })
          .catch(() => {})
          .finally(() => {
            if (bgPreviewLoadingName === imageFile) bgPreviewLoadingName = "";
          });
      }
    }
  } else {
    card.style.backgroundColor = "";
    card.style.removeProperty("--preview-bg-image");
    card.style.setProperty("--preview-scrim-opacity", "0");
  }

  const tc = sanitizeHexColor(ap.text_color_custom);
  const mc = sanitizeHexColor(ap.text_muted_custom);
  if (tc) card.style.setProperty("--preview-text", tc);
  else card.style.removeProperty("--preview-text");
  if (mc) card.style.setProperty("--preview-text-muted", mc);
  else card.style.removeProperty("--preview-text-muted");

  const tSize = Math.min(28, Math.max(11, Number(ap.terminal_font_size || ap.editor_font_size || 14)));
  card.style.setProperty("--preview-term-size", `${Math.min(16, Math.max(11, tSize - 1))}px`);
  const tColor = sanitizeHexColor(ap.terminal_text_color);
  if (tColor) card.style.setProperty("--preview-term-color", tColor);
  else card.style.removeProperty("--preview-term-color");
  card.style.setProperty("--preview-term-weight", ap.terminal_font_weight === "bold" ? "700" : "400");

  const tier = VALID_PERF_TIERS.has(ap.perf_tier) ? ap.perf_tier : "balanced";
  const eff = VALID_TERMINAL_EFFECTS.has(ap.terminal_effect) ? ap.terminal_effect : "standard";
  if (tier === "eco" || eff === "standard") {
    card.style.setProperty("--preview-term-shadow", "none");
    card.style.removeProperty("--preview-term-bg");
  } else if (eff === "shadow") {
    card.style.setProperty("--preview-term-shadow", "0 1px 2px rgba(0, 0, 0, 0.28)");
    card.style.removeProperty("--preview-term-bg");
  } else if (eff === "glow") {
    card.style.setProperty("--preview-term-shadow", "0 0 8px color-mix(in srgb, var(--accent) 42%, transparent)");
    card.style.removeProperty("--preview-term-bg");
  } else if (eff === "contrast") {
    card.style.setProperty("--preview-term-shadow", "none");
    card.style.setProperty("--preview-term-weight", "700");
    card.style.setProperty("--preview-term-bg", "var(--surface)");
  }
}

export function applyVisualSettings(settings, { skipPerfTier = false } = {}) {
  if (!settings) return;
  const ap = settings.appearance || {};
  const ed = settings.editor || {};
  const lr = settings.learning || {};

  const configuredTheme = normalizeThemeKey(ap.theme);
  const effectiveTheme = resolveEffectiveTheme(configuredTheme);
  const isDark = resolveIsDark(effectiveTheme);
  document.documentElement.setAttribute("data-theme", effectiveTheme);

  const dockPosition = VALID_DOCK_POSITIONS.has(ap.dock_position) ? ap.dock_position : "bottom";
  const dockIdleFade = ap.dock_idle_fade !== false;
  document.documentElement.setAttribute("data-dock-idle-fade", dockIdleFade ? "on" : "off");

  const eyeCare = Boolean(ap.eye_care);
  document.documentElement.setAttribute("data-eye-care", eyeCare ? "on" : "off");

  if (!skipPerfTier) {
    const effectiveTier = resolveEffectivePerfTier(ap.perf_tier);
    document.documentElement.setAttribute("data-perf-tier", effectiveTier);
  }

  syncWindowAppearance(configuredTheme);

  if (!systemThemeWatcherAttached && typeof window !== "undefined" && window.matchMedia) {
    systemThemeWatcherAttached = true;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener?.("change", () => {
      if (appState.settings?.appearance?.theme === "system") {
        runViewTransition(() => applyVisualSettings(appState.settings));
      }
    });
    const mqMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const mqTrans = window.matchMedia("(prefers-reduced-transparency: reduce)");
    mqMotion.addEventListener?.("change", () => {
      if (appState.settings) applyVisualSettings(appState.settings);
    });
    mqTrans.addEventListener?.("change", () => {
      if (appState.settings) applyVisualSettings(appState.settings);
    });
  }

  const scale = Math.min(150, Math.max(80, Number(ap.ui_scale || 100)));
  document.documentElement.style.zoom = "";
  document.documentElement.style.setProperty("--ui-scale", String(scale / 100));

  const fontSize = Math.min(
    EDITOR_FONT_MAX,
    Math.max(EDITOR_FONT_MIN, Number(ap.editor_font_size || EDITOR_FONT_DEFAULT))
  );
  document.documentElement.style.setProperty("--editor-font-size", `${fontSize}px`);

  const density = VALID_DENSITIES.has(ap.density) ? ap.density : "comfortable";
  document.documentElement.setAttribute("data-density", density);
  document.documentElement.setAttribute(
    "data-zebra-stripes",
    ap.table_zebra_stripes !== false ? "on" : "off"
  );

  // 全局自定义背景 + 字体 + 颜色 + 终端视觉强化
  const rootStyle = document.documentElement.style;
  const uiFont = sanitizeFontName(ap.ui_font_family);
  const termFont = sanitizeFontName(ap.terminal_font_family);
  if (uiFont) rootStyle.setProperty("--font-ui", `"${uiFont}", var(--sans)`);
  else rootStyle.removeProperty("--font-ui");
  if (termFont) rootStyle.setProperty("--font-terminal", `"${termFont}", var(--mono)`);
  else rootStyle.removeProperty("--font-terminal");
  const textColorCustom = sanitizeHexColor(ap.text_color_custom);
  const textMutedCustom = sanitizeHexColor(ap.text_muted_custom);
  if (textColorCustom) rootStyle.setProperty("--text", textColorCustom);
  else rootStyle.removeProperty("--text");
  if (textMutedCustom) rootStyle.setProperty("--text-muted", textMutedCustom);
  else rootStyle.removeProperty("--text-muted");

  const terminalSize = Math.min(28, Math.max(11, Number(ap.terminal_font_size || fontSize)));
  rootStyle.setProperty("--terminal-font-size", `${terminalSize}px`);
  const terminalColor = sanitizeHexColor(ap.terminal_text_color);
  if (terminalColor) rootStyle.setProperty("--terminal-text-color", terminalColor);
  else rootStyle.removeProperty("--terminal-text-color");
  document.documentElement.setAttribute(
    "data-terminal-custom-color",
    terminalColor ? "on" : "off"
  );
  document.documentElement.setAttribute(
    "data-terminal-weight",
    ap.terminal_font_weight === "bold" ? "bold" : "normal"
  );
  const termEffect = VALID_TERMINAL_EFFECTS.has(ap.terminal_effect) ? ap.terminal_effect : "standard";
  document.documentElement.setAttribute("data-terminal-effect", termEffect);

  applyBackgroundVisuals(ap, () => {
    if ($("dlg-settings")?.open && draftSettings) {
      syncCustomizationPreview(draftSettings);
    }
  });
  syncCustomizationPreview(settings);
  updateContrastWarning(settings);

  updateEditorAppearance({
    isDark,
    tabSize: Number(ed.tab_size || 4),
    tabCompletion: ed.tab_completion !== false,
  });
  if (ed.smart_completion_habits === false) {
    updateCompletionHabits(null, false);
  }

  // 工具栏快捷键悬停提示开关
  const showTips = lr.show_shortcut_tooltips !== false;
  document.querySelectorAll("[data-tip]").forEach((el) => {
    if (showTips) {
      el.title = el.dataset.tip;
    } else {
      el.removeAttribute("title");
    }
  });

  const sidebarPinned = Boolean(ap.sidebar_pinned);
  document.documentElement.setAttribute("data-sidebar-pinned", sidebarPinned ? "true" : "false");
  const pinBtn = document.getElementById("btn-pin-sidebar");
  if (pinBtn) {
    pinBtn.setAttribute("aria-pressed", sidebarPinned ? "true" : "false");
    pinBtn.title = sidebarPinned ? "取消固定（恢复悬浮抽屉）" : "固定侧边栏到左侧";
  }

  const activeTier = document.documentElement.getAttribute("data-perf-tier") || "balanced";
  syncDockState({
    dockPosition,
    dockIdleFade,
    perfTier: activeTier,
    isDark,
    eyeCare,
    showTooltips: showTips,
  });

  window.dispatchEvent(new CustomEvent("cuesql:visual-applied", { detail: { dockPosition, activeTier } }));
}

function syncThemeCardSelection(theme) {
  document.querySelectorAll("#set-theme-grid .theme-card").forEach((card) => {
    card.classList.toggle("active", card.dataset.themeOpt === theme);
  });
}

function syncPerfTierSelectionAndPreview(tier) {
  const safeTier = VALID_PERF_TIERS.has(tier) ? tier : "balanced";
  document.querySelectorAll("#set-perf-tier-grid [data-perf-tier-opt]").forEach((card) => {
    card.classList.toggle("active", card.dataset.perfTierOpt === safeTier);
  });
  const previewCard = $("perf-preview-card");
  if (previewCard) {
    previewCard.dataset.previewTier = safeTier;
  }
}

function syncDockPosSelection(pos) {
  const safePos = normalizeDockPosition(pos);
  document.querySelectorAll("#set-dock-pos-grid [data-dock-pos-opt]").forEach((card) => {
    card.classList.toggle("active", card.dataset.dockPosOpt === safePos);
  });
}

let lastBgModeThumbX = null;
function syncBgModeSegThumb(bgMode, { immediate = false } = {}) {
  const pills = $("set-bg-mode-pills");
  const thumb = $("bg-mode-seg-thumb");
  if (!pills || !thumb) return;
  thumb.classList.remove("is-ready");
  const activeBtn = pills.querySelector(`[data-bg-mode="${bgMode}"]`) || pills.querySelector("[data-bg-mode]");
  if (!activeBtn) return;

  const targetX = activeBtn.offsetLeft;
  const targetW = activeBtn.offsetWidth;
  if (targetW <= 0) {
    requestAnimationFrame(() => syncBgModeSegThumb(bgMode, { immediate: true }));
    return;
  }

  const prevX = lastBgModeThumbX;
  lastBgModeThumbX = targetX;

  thumb.style.width = `${targetW}px`;
  if (immediate || prevX === null || shouldSkipMotion()) {
    thumb.style.transform = `translate3d(${targetX}px, 0, 0)`;
    thumb.classList.add("is-ready");
    return;
  }
  thumb.style.transform = `translate3d(${targetX}px, 0, 0)`;
  thumb.classList.add("is-ready");
  runMotion(
    "settings:bg-mode-thumb",
    thumb,
    [
      { transform: `translate3d(${prevX}px, 0, 0)` },
      { transform: `translate3d(${targetX}px, 0, 0)` },
    ],
    { duration: 280, easing: "cubic-bezier(0.25, 1, 0.5, 1)", fill: "none" }
  );
}

function syncBgModePanelState(bgMode, { animate = false } = {}) {
  const panelByMode = {
    default: "set-bg-default-box",
    solid: "set-bg-solid-box",
    gradient: "set-bg-gradient-box",
    image: "set-bg-image-box",
  };
  Object.entries(panelByMode).forEach(([mode, id]) => {
    const panel = $(id);
    if (!panel) return;
    const active = mode === bgMode;
    panel.classList.remove("hidden");
    panel.classList.toggle("is-active", active);
    panel.setAttribute("aria-hidden", active ? "false" : "true");
    panel.inert = !active;
    if (active && animate && !shouldSkipMotion()) {
      runMotion(
        "settings:bg-mode-panel",
        panel,
        [
          { opacity: 0, transform: "translate3d(0, 6px, 0)" },
          { opacity: 1, transform: "translate3d(0, 0, 0)" },
        ],
        { duration: 240, easing: "cubic-bezier(0.25, 1, 0.5, 1)", fill: "none" }
      );
    }
  });
}

function syncCustomizationControls(s, { animateBgMode = false } = {}) {
  const ap = s.appearance || {};
  const bgMode = VALID_BG_MODES.has(ap.bg_mode) ? ap.bg_mode : "default";
  document.querySelectorAll("#set-bg-mode-pills [data-bg-mode]").forEach((btn) => {
    const active = btn.dataset.bgMode === bgMode;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  });
  syncBgModeSegThumb(bgMode);
  syncBgModePanelState(bgMode, { animate: animateBgMode });
  $("set-bg-overlay-box")?.classList.toggle("hidden", bgMode === "default");

  if ($("set-bg-color")) {
    $("set-bg-color").value = sanitizeHexColor(ap.bg_color) || "#1e222b";
  }
  const followBtn = $("btn-bg-grad-follow-theme");
  const isFollow = ap.gradient_follow_theme !== false;
  if (followBtn) {
    followBtn.classList.toggle("btn-primary", isFollow);
    followBtn.classList.toggle("btn-ghost", !isFollow);
    followBtn.setAttribute("aria-pressed", isFollow ? "true" : "false");
  }
  const grad = resolveBgGradientCss(ap);
  document.querySelectorAll("#set-bg-grad-presets [data-bg-grad-id]").forEach((btn) => {
    btn.classList.toggle("active", !isFollow && btn.dataset.bgGradId === (ap.bg_gradient_id || ""));
  });
  if ($("set-bg-grad-start")) $("set-bg-grad-start").value = grad.start;
  if ($("set-bg-grad-end")) $("set-bg-grad-end").value = grad.end;
  if ($("set-bg-grad-angle")) $("set-bg-grad-angle").value = String(grad.angle);
  if ($("set-bg-grad-angle-val")) $("set-bg-grad-angle-val").textContent = `${grad.angle}°`;

  const imgFile = String(ap.bg_image_file || "").trim();
  if ($("set-bg-image-name")) {
    $("set-bg-image-name").textContent = imgFile ? `已选：${imgFile}` : "未选择图片";
  }
  if ($("btn-bg-clear-image")) {
    $("btn-bg-clear-image").disabled = !imgFile;
  }

  const overlayPct = Math.min(80, Math.max(0, Number(ap.bg_overlay_opacity ?? 35)));
  if ($("set-bg-overlay-opacity")) $("set-bg-overlay-opacity").value = String(overlayPct);
  if ($("set-bg-overlay-val")) $("set-bg-overlay-val").textContent = `${overlayPct}%`;

  const transPct = Math.min(100, Math.max(0, Number(ap.ui_transparency ?? 18)));
  if ($("set-ui-transparency")) $("set-ui-transparency").value = String(transPct);
  if ($("set-ui-transparency-val")) $("set-ui-transparency-val").textContent = `${transPct}%`;
  if ($("set-reading-protection")) $("set-reading-protection").checked = ap.reading_protection !== false;
  const allowFull = Boolean(ap.allow_full_transparency);
  if ($("set-allow-full-transparency")) $("set-allow-full-transparency").checked = allowFull;
  $("set-full-trans-warning")?.classList.toggle("hidden", !allowFull);

  const curDensity = VALID_DENSITIES.has(ap.density) ? ap.density : "comfortable";
  document.querySelectorAll("#set-density-grid [data-density-opt]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.densityOpt === curDensity);
  });
  if ($("set-zebra-stripes")) {
    $("set-zebra-stripes").checked = ap.table_zebra_stripes !== false;
  }

  const uiFont = sanitizeFontName(ap.ui_font_family);
  if ($("set-ui-font-select")) {
    const isPreset = UI_FONT_PRESETS.has(uiFont);
    $("set-ui-font-select").value = isPreset ? uiFont : "__custom__";
    $("set-ui-font-custom")?.classList.toggle("hidden", isPreset);
    if (!isPreset && $("set-ui-font-custom")) $("set-ui-font-custom").value = uiFont;
  }
  const termFont = sanitizeFontName(ap.terminal_font_family);
  if ($("set-terminal-font-select")) {
    const isPreset = TERMINAL_FONT_PRESETS.has(termFont);
    $("set-terminal-font-select").value = isPreset ? termFont : "__custom__";
    $("set-terminal-font-custom")?.classList.toggle("hidden", isPreset);
    if (!isPreset && $("set-terminal-font-custom")) $("set-terminal-font-custom").value = termFont;
  }

  const effectiveTheme = resolveEffectiveTheme(ap.theme);
  const base = THEME_BASE_PAIR[effectiveTheme] || THEME_BASE_PAIR.light;
  if ($("set-text-color")) {
    $("set-text-color").value = sanitizeHexColor(ap.text_color_custom) || base.text;
  }
  if ($("set-text-muted-color")) {
    $("set-text-muted-color").value = sanitizeHexColor(ap.text_muted_custom) || base.muted;
  }

  const tSize = Math.min(28, Math.max(11, Number(ap.terminal_font_size || ap.editor_font_size || 14)));
  if ($("set-terminal-font-size")) $("set-terminal-font-size").value = String(tSize);
  if ($("set-terminal-weight")) {
    $("set-terminal-weight").value = ap.terminal_font_weight === "bold" ? "bold" : "normal";
  }
  if ($("set-terminal-text-color")) {
    $("set-terminal-text-color").value = sanitizeHexColor(ap.terminal_text_color) || sanitizeHexColor(ap.text_color_custom) || base.text;
  }
  const tEff = VALID_TERMINAL_EFFECTS.has(ap.terminal_effect) ? ap.terminal_effect : "standard";
  document.querySelectorAll("#set-terminal-effect-grid [data-terminal-effect]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.terminalEffect === tEff);
  });

  syncColorPickerButtonsIn($("dlg-settings"));
  syncCustomizationPreview(s);
  syncRangeFills($("dlg-settings") || document);
  updateContrastWarning(s);
}

function bindControlValues(s) {
  const effectiveTheme = normalizeThemeKey(s.appearance.theme);
  syncThemeCardSelection(effectiveTheme);
  syncPerfTierSelectionAndPreview(s.appearance?.perf_tier || "balanced");
  syncDockPosSelection(s.appearance?.dock_position || "bottom");
  if ($("set-eye-care")) {
    $("set-eye-care").checked = Boolean(s.appearance?.eye_care);
  }
  if ($("set-dock-idle-fade")) {
    $("set-dock-idle-fade").checked = s.appearance?.dock_idle_fade !== false;
  }
  $("set-scale").value = String(s.appearance.ui_scale);
  $("set-scale-label").textContent = `${s.appearance.ui_scale}%`;
  const editorFontSize = Math.min(
    EDITOR_FONT_MAX,
    Math.max(EDITOR_FONT_MIN, Number(s.appearance.editor_font_size || EDITOR_FONT_DEFAULT))
  );
  if ($("set-font-size")) $("set-font-size").value = String(editorFontSize);
  if ($("set-font-size-val")) $("set-font-size-val").textContent = `${editorFontSize}px`;
  $("set-remember-layout").checked = Boolean(s.appearance.remember_layout);
  if ($("set-close-action")) {
    const ca = s.appearance?.close_action;
    $("set-close-action").value = ["ask", "minimize", "exit"].includes(ca) ? ca : "ask";
  }
  syncCustomizationControls(s);

  $("set-max-rows").value = String(s.editor.max_rows);
  $("set-tab-completion").checked = Boolean(s.editor.tab_completion);
  if ($("set-smart-completion-habits")) {
    $("set-smart-completion-habits").checked = s.editor?.smart_completion_habits !== false;
  }
  $("set-habits-feedback")?.classList.add("hidden");
  $("set-tab-size").value = String(s.editor.tab_size);
  $("set-auto-history").checked = Boolean(s.editor.auto_save_history);

  $("set-red-mode").value = s.safety.red_db_default_mode;
  $("set-green-mode").value = s.safety.green_db_default_mode;
  $("set-confirm-danger").checked = Boolean(s.safety.confirm_dangerous_sql);
  $("set-static-precheck").checked = Boolean(s.safety.enable_static_precheck);
  $("set-auto-reconnect").checked = s.connection?.auto_reconnect_last !== false;

  $("set-summary-exit").checked = Boolean(s.learning.show_summary_on_exit);
  $("set-summary-threshold").value = String(s.learning.summary_threshold);
  $("set-shortcut-tooltips").checked = Boolean(s.learning.show_shortcut_tooltips);
  if ($("set-auto-check-update")) {
    $("set-auto-check-update").checked = s.update?.auto_check_update !== false;
  }
  if ($("set-max-history-records")) {
    const limitVal = String(s.editor?.max_history_records || 500);
    const sel = $("set-max-history-records");
    sel.value = Array.from(sel.options).some((o) => o.value === limitVal) ? limitVal : "500";
  }
  syncCustomSelectsIn($("dlg-settings"));
}

function switchSection(section, force = false, { animate = true } = {}) {
  const currentPanel = document.querySelector(`.settings-panel[data-panel="${section}"]`);
  if (!force && activeSection === section && currentPanel?.classList.contains("active")) {
    return;
  }
  const changed = activeSection !== section || !currentPanel?.classList.contains("active");
  activeSection = section;
  const navBtns = Array.from(document.querySelectorAll("#settings-nav button"));
  navBtns.forEach((btn) => {
    const isSelected = btn.dataset.section === section;
    btn.classList.toggle("active", isSelected);
    btn.setAttribute("aria-selected", isSelected ? "true" : "false");
  });

  if (changed) {
    const modalBody = document.querySelector("#dlg-settings .modal-body");
    if (modalBody && modalBody.scrollTop > 0) {
      modalBody.scrollTop = 0;
    }
    const contentWrap = document.querySelector("#dlg-settings .settings-content");
    if (contentWrap && contentWrap.scrollTop > 0) {
      contentWrap.scrollTop = 0;
    }

    document.querySelectorAll(".settings-panel").forEach((panel) => {
      const isTarget = panel.dataset.panel === section;
      panel.classList.remove("active");
      panel.classList.toggle("hidden", !isTarget);
      if (isTarget) {
        panel.classList.add("active");
        if (animate) {
          runMotion(
            "settings:panel",
            panel,
            [
              { opacity: 0.4, transform: "translate3d(0, 2px, 0)" },
              { opacity: 1, transform: "translate3d(0, 0, 0)" },
            ],
            {
              duration: 260,
              easing: "cubic-bezier(0.25, 1, 0.5, 1)",
              fill: "none",
              onFinish: () => {
                panel.style.removeProperty("opacity");
                panel.style.removeProperty("transform");
              },
            }
          );
        }
      }
    });
  }
  if (section === "storage") {
    refreshStorageOverview();
  }
}

export async function openSettingsDialog(targetSection = null) {
  if (typeof targetSection === "string" && targetSection) {
    activeSection = targetSection;
  }
  const fresh = appState.settings ? cloneObj(appState.settings) : await api.getSettings();
  appState.settings = cloneObj(fresh);
  backupSettings = cloneObj(fresh);
  draftSettings = cloneObj(fresh);

  lastBgModeThumbX = null;
  bgPreviewLoadSeq += 1;
  bgPreviewLoadingName = "";
  bindControlValues(draftSettings);
  resetResetConfirmState();
  $("set-storage-feedback")?.classList.add("hidden");
  $("about-update-status")?.classList.add("hidden");
  $("about-update-fallback")?.classList.add("hidden");
  switchSection(activeSection, true, { animate: false });
  $("dlg-settings").showModal();
  requestAnimationFrame(() => {
    syncBgModeSegThumb(draftSettings.appearance?.bg_mode || "default", { immediate: true });
    syncRangeFills($("dlg-settings") || document);
  });
  window.dispatchEvent(new CustomEvent("cuesql:dock-sync"));
}

function resetResetConfirmState() {
  resetConfirmPending = false;
  if (resetConfirmTimer) {
    clearTimeout(resetConfirmTimer);
    resetConfirmTimer = null;
  }
  const btn = $("btn-settings-reset");
  if (btn) {
    btn.textContent = "恢复默认";
    btn.classList.remove("btn-danger");
    btn.classList.add("btn-ghost");
    btn.setAttribute("aria-label", "恢复全部默认设置");
  }
}

export async function applyAppearanceRecipe(recipeKey, { save = false, originCoords = null } = {}) {
  const recipe = APPEARANCE_RECIPES[recipeKey];
  if (!recipe) return null;
  const target = save ? cloneObj(appState.settings || {}) : draftSettings;
  if (!target?.appearance) return null;

  Object.assign(target.appearance, recipe.patch);
  if (
    recipeKey === "wallpaper" &&
    (!target.appearance.bg_mode || target.appearance.bg_mode === "default")
  ) {
    target.appearance.bg_mode = "gradient";
    target.appearance.bg_gradient_id = "ocean";
    target.appearance.bg_gradient_start = "#0f2027";
    target.appearance.bg_gradient_end = "#2c5364";
    target.appearance.bg_gradient_angle = 135;
  }

  runViewTransition(() => {
    applyVisualSettings(target);
  }, { originCoords });

  if (save) {
    const saved = await api.updateSettings(target);
    appState.settings = cloneObj(saved);
    return saved;
  }
  bindControlValues(target);
  return target;
}

function previewDraft({ skipPerfTier = true } = {}) {
  if (!draftSettings) return;
  applyVisualSettings(draftSettings, { skipPerfTier });
}

export function initSettingsCenter({ onStatus, onToast, onOpenOnboarding, onOpenFeedback }) {
  onStatusCallback = onStatus;
  onToastCallback = onToast;
  onOpenOnboardingCallback = onOpenOnboarding;
  onOpenFeedbackCallback = onOpenFeedback;
  initColorPickers();

  // 左侧 6 组导航（支持点击与 ArrowUp / ArrowDown / Home / End 键盘切换）
  const navEl = $("settings-nav");
  const navTabs = Array.from(document.querySelectorAll("#settings-nav button"));
  navTabs.forEach((btn) => {
    btn.addEventListener("click", () => switchSection(btn.dataset.section));
  });
  navEl?.addEventListener("keydown", (ev) => {
    if (ev.target.closest(".cm-editor, input, textarea, select")) return;
    if (!navTabs.length) return;
    const currentIdx = navTabs.indexOf(ev.target.closest("button[data-section]"));
    if (currentIdx < 0) return;

    let nextIdx = -1;
    if (ev.key === "ArrowDown") nextIdx = (currentIdx + 1) % navTabs.length;
    else if (ev.key === "ArrowUp") nextIdx = (currentIdx - 1 + navTabs.length) % navTabs.length;
    else if (ev.key === "Home") nextIdx = 0;
    else if (ev.key === "End") nextIdx = navTabs.length - 1;
    else return;

    ev.preventDefault();
    const targetBtn = navTabs[nextIdx];
    if (targetBtn) {
      targetBtn.focus();
      switchSection(targetBtn.dataset.section);
    }
  });

  // 一键风格配方（极简办公 / 通透壁纸 / 深夜沉浸 / 护眼学习）
  $("set-preset-recipes")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-preset-recipe]");
    if (!btn || !draftSettings) return;
    const key = btn.dataset.presetRecipe;
    const origin = { x: ev.clientX, y: ev.clientY };
    applyAppearanceRecipe(key, { save: false, originCoords: origin });
    if (onToastCallback && APPEARANCE_RECIPES[key]) {
      onToastCallback(`已应用「${APPEARANCE_RECIPES[key].label}」配方预览，可继续微调或点击确定保存`, "info");
    }
  });

  // 一键优化可读性
  $("btn-fix-readability")?.addEventListener("click", () => {
    if (!draftSettings) return;
    draftSettings.appearance.allow_full_transparency = false;
    draftSettings.appearance.reading_protection = true;
    draftSettings.appearance.text_color_custom = "";
    draftSettings.appearance.text_muted_custom = "";
    if (Number(draftSettings.appearance.ui_transparency ?? 18) > 35) {
      draftSettings.appearance.ui_transparency = 25;
    }
    if (
      draftSettings.appearance.bg_mode &&
      draftSettings.appearance.bg_mode !== "default" &&
      Number(draftSettings.appearance.bg_overlay_opacity ?? 35) < 40
    ) {
      draftSettings.appearance.bg_overlay_opacity = 40;
    }
    bindControlValues(draftSettings);
    previewDraft({ skipPerfTier: true });
    if (onStatusCallback) onStatusCallback("已一键优化背景遮罩与阅读对比度");
  });

  // 性能档位（仅更新设置内实时交互预览卡，保存后再全局生效）
  $("set-perf-tier-grid")?.addEventListener("click", (ev) => {
    const card = ev.target.closest("[data-perf-tier-opt]");
    if (!card || !draftSettings) return;
    const tier = card.dataset.perfTierOpt;
    if (!VALID_PERF_TIERS.has(tier)) return;
    draftSettings.appearance.perf_tier = tier;
    syncPerfTierSelectionAndPreview(tier);
    syncCustomizationPreview(draftSettings);
  });

  // 信息密度切换（紧凑 / 舒适 / 宽松）
  $("set-density-grid")?.addEventListener("click", (ev) => {
    const card = ev.target.closest("[data-density-opt]");
    if (!card || !draftSettings) return;
    const d = card.dataset.densityOpt;
    if (!VALID_DENSITIES.has(d)) return;
    draftSettings.appearance.density = d;
    syncCustomizationControls(draftSettings);
    previewDraft({ skipPerfTier: true });
  });

  // 表格交替行底纹
  $("set-zebra-stripes")?.addEventListener("change", (ev) => {
    if (!draftSettings) return;
    draftSettings.appearance.table_zebra_stripes = ev.target.checked;
    syncCustomizationControls(draftSettings);
    previewDraft({ skipPerfTier: true });
  });

  // 性能迷你交互预览卡内部体验（行选中 + 按钮点击反馈）
  $("perf-preview-card")?.addEventListener("click", (ev) => {
    const row = ev.target.closest(".perf-preview-row");
    if (row) {
      $("perf-preview-card")
        ?.querySelectorAll(".perf-preview-row")
        .forEach((r) => r.classList.toggle("is-selected", r === row));
      return;
    }
    const pill = ev.target.closest("#perf-preview-pill-btn");
    if (pill) {
      const prevText = pill.textContent;
      pill.textContent = "已响应 ✓";
      setTimeout(() => {
        pill.textContent = prevText;
      }, 700);
    }
  });

  // 悬浮工作台快捷栏布局切换（280ms 切换冷却锁防连续狂点堆积替身与卡顿）
  $("set-dock-pos-grid")?.addEventListener("click", (ev) => {
    const card = ev.target.closest("[data-dock-pos-opt]");
    if (!card || !draftSettings) return;
    const pos = normalizeDockPosition(card.dataset.dockPosOpt);
    if (draftSettings.appearance.dock_position === pos) return;
    if (!tryAcquireDockSwitchLock(280)) return;
    draftSettings.appearance.dock_position = pos;
    syncDockPosSelection(pos);
    previewDraft({ skipPerfTier: true });
  });

  // 局部护眼暖色滤镜
  $("set-eye-care")?.addEventListener("change", (ev) => {
    if (!draftSettings) return;
    draftSettings.appearance.eye_care = ev.target.checked;
    previewDraft({ skipPerfTier: true });
  });

  // 全主题卡片（8 种基础/潮流主题统一适配三档视觉模式 + 分档视图过渡波纹）
  $("set-theme-grid")?.addEventListener("click", (ev) => {
    const card = ev.target.closest(".theme-card[data-theme-opt]");
    if (!card || !draftSettings) return;
    const chosen = normalizeThemeKey(card.dataset.themeOpt);
    const prevThemeId = document.documentElement.getAttribute("data-theme") || "";
    draftSettings.appearance.theme = chosen;
    if (!resolveIsDark(chosen)) {
      draftSettings.appearance.preferred_theme = chosen;
    }
    const nextThemeId = resolveEffectiveTheme(chosen);
    if (draftSettings.appearance.gradient_follow_theme !== false) {
      const themeGrad = THEME_GRADIENT_PRESETS[nextThemeId] || THEME_GRADIENT_PRESETS.light;
      draftSettings.appearance.bg_gradient_id = `theme:${nextThemeId}`;
      draftSettings.appearance.bg_gradient_start = themeGrad.start;
      draftSettings.appearance.bg_gradient_end = themeGrad.end;
      draftSettings.appearance.bg_gradient_angle = themeGrad.angle;
    }
    syncThemeCardSelection(chosen);
    syncCustomizationControls(draftSettings);
    runViewTransition(
      () => previewDraft({ skipPerfTier: true }),
      { originCoords: { x: ev.clientX, y: ev.clientY }, anchorEl: card, prevThemeId, nextThemeId }
    );
  });

  // 清除背景（背景区独立重置）
  $("btn-clear-bg-all")?.addEventListener("click", () => {
    if (!draftSettings) return;
    bgPreviewLoadSeq += 1;
    cachedBgImageName = "";
    cachedBgImageDataUrl = "";
    bgPreviewLoadingName = "";
    draftSettings.appearance.bg_mode = "default";
    draftSettings.appearance.bg_image_file = "";
    draftSettings.appearance.ui_transparency = 18;
    draftSettings.appearance.bg_overlay_opacity = 35;
    draftSettings.appearance.reading_protection = true;
    draftSettings.appearance.allow_full_transparency = false;
    syncCustomizationControls(draftSettings);
    previewDraft({ skipPerfTier: true });
  });

  // 自定义全局背景模式切换：四个子面板共享稳定网格轨道，只做透明度/位移交接，
  // 不写入内联高度，避免重开设置时残留旧尺寸或控件错位。
  $("set-bg-mode-pills")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-bg-mode]");
    if (!btn || !draftSettings) return;
    const mode = btn.dataset.bgMode;
    if (!VALID_BG_MODES.has(mode)) return;
    if (draftSettings.appearance.bg_mode === mode) {
      syncCustomizationControls(draftSettings);
      return;
    }
    draftSettings.appearance.bg_mode = mode;
    if (mode === "gradient" && draftSettings.appearance.gradient_follow_theme !== false) {
      const effTheme = resolveEffectiveTheme(draftSettings.appearance.theme);
      const themeGrad = THEME_GRADIENT_PRESETS[effTheme] || THEME_GRADIENT_PRESETS.light;
      draftSettings.appearance.bg_gradient_id = `theme:${effTheme}`;
      draftSettings.appearance.bg_gradient_start = themeGrad.start;
      draftSettings.appearance.bg_gradient_end = themeGrad.end;
      draftSettings.appearance.bg_gradient_angle = themeGrad.angle;
    }
    syncCustomizationControls(draftSettings, { animateBgMode: true });
    previewDraft({ skipPerfTier: true });
  });

  $("set-bg-color")?.addEventListener("input", (ev) => {
    if (!draftSettings) return;
    draftSettings.appearance.bg_mode = "solid";
    draftSettings.appearance.bg_color = sanitizeHexColor(ev.target.value) || "#1e222b";
    syncCustomizationControls(draftSettings);
    previewDraft({ skipPerfTier: true });
  });

  $("btn-bg-grad-follow-theme")?.addEventListener("click", () => {
    if (!draftSettings) return;
    const effTheme = resolveEffectiveTheme(draftSettings.appearance.theme);
    const themeGrad = THEME_GRADIENT_PRESETS[effTheme] || THEME_GRADIENT_PRESETS.light;
    draftSettings.appearance.bg_mode = "gradient";
    draftSettings.appearance.gradient_follow_theme = true;
    draftSettings.appearance.bg_gradient_id = `theme:${effTheme}`;
    draftSettings.appearance.bg_gradient_start = themeGrad.start;
    draftSettings.appearance.bg_gradient_end = themeGrad.end;
    draftSettings.appearance.bg_gradient_angle = themeGrad.angle;
    syncCustomizationControls(draftSettings);
    previewDraft({ skipPerfTier: true });
  });

  $("set-bg-grad-presets")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-bg-grad-id]");
    if (!btn || !draftSettings) return;
    const id = btn.dataset.bgGradId;
    draftSettings.appearance.bg_mode = "gradient";
    draftSettings.appearance.gradient_follow_theme = false;
    if (id === "custom") {
      draftSettings.appearance.bg_gradient_id = "custom";
      draftSettings.appearance.bg_gradient_start =
        sanitizeHexColor(draftSettings.appearance.bg_gradient_custom_start) || "#1d2b64";
      draftSettings.appearance.bg_gradient_end =
        sanitizeHexColor(draftSettings.appearance.bg_gradient_custom_end) || "#f8cdda";
      draftSettings.appearance.bg_gradient_angle = Math.min(
        360,
        Math.max(0, Number(draftSettings.appearance.bg_gradient_custom_angle ?? 135))
      );
      syncCustomizationControls(draftSettings);
      previewDraft({ skipPerfTier: true });
      return;
    }
    const preset = BG_GRADIENT_PRESETS[id];
    if (!preset) return;
    draftSettings.appearance.bg_gradient_id = id;
    draftSettings.appearance.bg_gradient_start = preset.start;
    draftSettings.appearance.bg_gradient_end = preset.end;
    draftSettings.appearance.bg_gradient_angle = preset.angle;
    syncCustomizationControls(draftSettings);
    previewDraft({ skipPerfTier: true });
  });

  const onGradientCustomChange = () => {
    if (!draftSettings) return;
    const startHex = sanitizeHexColor($("set-bg-grad-start")?.value) || "#1d2b64";
    const endHex = sanitizeHexColor($("set-bg-grad-end")?.value) || "#f8cdda";
    const angle = Math.min(360, Math.max(0, Number($("set-bg-grad-angle")?.value ?? 135)));
    draftSettings.appearance.bg_mode = "gradient";
    draftSettings.appearance.gradient_follow_theme = false;
    draftSettings.appearance.bg_gradient_id = "custom";
    draftSettings.appearance.bg_gradient_start = startHex;
    draftSettings.appearance.bg_gradient_end = endHex;
    draftSettings.appearance.bg_gradient_angle = angle;
    draftSettings.appearance.bg_gradient_custom_start = startHex;
    draftSettings.appearance.bg_gradient_custom_end = endHex;
    draftSettings.appearance.bg_gradient_custom_angle = angle;
    syncCustomizationControls(draftSettings);
    previewDraft({ skipPerfTier: true });
  };
  $("set-bg-grad-start")?.addEventListener("input", onGradientCustomChange);
  $("set-bg-grad-end")?.addEventListener("input", onGradientCustomChange);
  $("set-bg-grad-angle")?.addEventListener("input", onGradientCustomChange);

  $("btn-bg-grad-swap")?.addEventListener("click", () => {
    if (!draftSettings) return;
    const oldStart = sanitizeHexColor($("set-bg-grad-start")?.value) || "#1d2b64";
    const oldEnd = sanitizeHexColor($("set-bg-grad-end")?.value) || "#f8cdda";
    const angle = Math.min(360, Math.max(0, Number($("set-bg-grad-angle")?.value ?? 135)));
    draftSettings.appearance.bg_mode = "gradient";
    draftSettings.appearance.gradient_follow_theme = false;
    draftSettings.appearance.bg_gradient_id = "custom";
    draftSettings.appearance.bg_gradient_start = oldEnd;
    draftSettings.appearance.bg_gradient_end = oldStart;
    draftSettings.appearance.bg_gradient_angle = angle;
    draftSettings.appearance.bg_gradient_custom_start = oldEnd;
    draftSettings.appearance.bg_gradient_custom_end = oldStart;
    draftSettings.appearance.bg_gradient_custom_angle = angle;
    syncCustomizationControls(draftSettings);
    previewDraft({ skipPerfTier: true });
  });

  $("btn-bg-pick-image")?.addEventListener("click", async () => {
    if (!draftSettings) return;
    try {
      const updated = await api.pickAndSaveBackgroundImage();
      if (!updated) return;
      bgPreviewLoadSeq += 1;
      cachedBgImageName = "";
      cachedBgImageDataUrl = "";
      bgPreviewLoadingName = "";
      draftSettings.appearance.bg_mode = updated.appearance?.bg_mode || "image";
      draftSettings.appearance.bg_image_file = updated.appearance?.bg_image_file || "";
      if (appState.settings?.appearance) {
        appState.settings.appearance.bg_mode = draftSettings.appearance.bg_mode;
        appState.settings.appearance.bg_image_file = draftSettings.appearance.bg_image_file;
      }
      if (backupSettings?.appearance) {
        backupSettings.appearance.bg_mode = draftSettings.appearance.bg_mode;
        backupSettings.appearance.bg_image_file = draftSettings.appearance.bg_image_file;
      }
      syncCustomizationControls(draftSettings);
      previewDraft({ skipPerfTier: true });
      if (onStatusCallback) onStatusCallback("本地背景图片已加载");
    } catch (err) {
      const msg = typeof err === "string" ? err : err?.message || "加载图片失败";
      if (onToastCallback) onToastCallback(msg, "error");
    }
  });

  $("btn-bg-clear-image")?.addEventListener("click", async () => {
    if (!draftSettings) return;
    try {
      const updated = await api.clearCustomBackgroundImage();
      bgPreviewLoadSeq += 1;
      cachedBgImageName = "";
      cachedBgImageDataUrl = "";
      bgPreviewLoadingName = "";
      draftSettings.appearance.bg_mode = updated.appearance?.bg_mode || "default";
      draftSettings.appearance.bg_image_file = "";
      if (appState.settings?.appearance) {
        appState.settings.appearance.bg_mode = draftSettings.appearance.bg_mode;
        appState.settings.appearance.bg_image_file = "";
      }
      if (backupSettings?.appearance) {
        backupSettings.appearance.bg_mode = draftSettings.appearance.bg_mode;
        backupSettings.appearance.bg_image_file = "";
      }
      syncCustomizationControls(draftSettings);
      previewDraft({ skipPerfTier: true });
    } catch (err) {
      const msg = typeof err === "string" ? err : err?.message || "清除背景图片失败";
      if (onToastCallback) onToastCallback(msg, "error");
    }
  });

  $("set-bg-overlay-opacity")?.addEventListener("input", (ev) => {
    if (!draftSettings) return;
    const overlayPct = Math.min(80, Math.max(0, Number(ev.target.value ?? 35)));
    draftSettings.appearance.bg_overlay_opacity = overlayPct;
    if ($("set-bg-overlay-val")) $("set-bg-overlay-val").textContent = `${overlayPct}%`;
    syncRangeFill(ev.target);
    previewDraft({ skipPerfTier: true });
  });

  $("set-ui-transparency")?.addEventListener("input", (ev) => {
    if (!draftSettings) return;
    const transPct = Math.min(100, Math.max(0, Number(ev.target.value ?? 18)));
    draftSettings.appearance.ui_transparency = transPct;
    if ($("set-ui-transparency-val")) $("set-ui-transparency-val").textContent = `${transPct}%`;
    syncRangeFill(ev.target);
    previewDraft({ skipPerfTier: true });
  });

  $("set-reading-protection")?.addEventListener("change", (ev) => {
    if (!draftSettings) return;
    draftSettings.appearance.reading_protection = ev.target.checked;
    syncCustomizationControls(draftSettings);
    previewDraft({ skipPerfTier: true });
  });

  $("set-allow-full-transparency")?.addEventListener("change", (ev) => {
    if (!draftSettings) return;
    draftSettings.appearance.allow_full_transparency = ev.target.checked;
    syncCustomizationControls(draftSettings);
    previewDraft({ skipPerfTier: true });
  });

  // 精选字体与自定义字体输入
  $("set-ui-font-select")?.addEventListener("change", (ev) => {
    if (!draftSettings) return;
    const val = ev.target.value;
    if (val === "__custom__") {
      $("set-ui-font-custom")?.classList.remove("hidden");
      $("set-ui-font-custom")?.focus();
      return;
    }
    $("set-ui-font-custom")?.classList.add("hidden");
    draftSettings.appearance.ui_font_family = sanitizeFontName(val);
    syncCustomizationControls(draftSettings);
    previewDraft({ skipPerfTier: true });
  });
  $("set-ui-font-custom")?.addEventListener("input", (ev) => {
    if (!draftSettings) return;
    draftSettings.appearance.ui_font_family = sanitizeFontName(ev.target.value);
    syncCustomizationPreview(draftSettings);
    previewDraft({ skipPerfTier: true });
  });
  $("set-terminal-font-select")?.addEventListener("change", (ev) => {
    if (!draftSettings) return;
    const val = ev.target.value;
    if (val === "__custom__") {
      $("set-terminal-font-custom")?.classList.remove("hidden");
      $("set-terminal-font-custom")?.focus();
      return;
    }
    $("set-terminal-font-custom")?.classList.add("hidden");
    draftSettings.appearance.terminal_font_family = sanitizeFontName(val);
    syncCustomizationControls(draftSettings);
    previewDraft({ skipPerfTier: true });
  });
  $("set-terminal-font-custom")?.addEventListener("input", (ev) => {
    if (!draftSettings) return;
    draftSettings.appearance.terminal_font_family = sanitizeFontName(ev.target.value);
    syncCustomizationPreview(draftSettings);
    previewDraft({ skipPerfTier: true });
  });

  // 全局字体颜色与恢复默认字色（字体区独立重置）
  $("set-text-color")?.addEventListener("input", (ev) => {
    if (!draftSettings) return;
    draftSettings.appearance.text_color_custom = sanitizeHexColor(ev.target.value);
    syncCustomizationControls(draftSettings);
    previewDraft({ skipPerfTier: true });
  });
  $("set-text-muted-color")?.addEventListener("input", (ev) => {
    if (!draftSettings) return;
    draftSettings.appearance.text_muted_custom = sanitizeHexColor(ev.target.value);
    syncCustomizationControls(draftSettings);
    previewDraft({ skipPerfTier: true });
  });
  $("btn-reset-custom-colors")?.addEventListener("click", () => {
    if (!draftSettings) return;
    draftSettings.appearance.text_color_custom = "";
    draftSettings.appearance.text_muted_custom = "";
    draftSettings.appearance.ui_font_family = "";
    draftSettings.appearance.terminal_font_family = "";
    bindControlValues(draftSettings);
    previewDraft({ skipPerfTier: true });
  });

  // 恢复全部外观默认（外观分组独立重置，不动查询/安全/学习配置）
  $("btn-reset-appearance-only")?.addEventListener("click", () => {
    if (!draftSettings) return;
    const keepScale = draftSettings.appearance.ui_scale || 100;
    const keepWin = {
      window_width: draftSettings.appearance.window_width,
      window_height: draftSettings.appearance.window_height,
      window_x: draftSettings.appearance.window_x,
      window_y: draftSettings.appearance.window_y,
      sidebar_width: draftSettings.appearance.sidebar_width,
      editor_height_ratio: draftSettings.appearance.editor_height_ratio,
      close_action: draftSettings.appearance.close_action,
      remember_layout: draftSettings.appearance.remember_layout,
    };
    draftSettings.appearance = {
      ...keepWin,
      theme: "light",
      preferred_theme: "light",
      perf_tier: "balanced",
      dock_position: "bottom",
      eye_care: false,
      ui_scale: keepScale,
      editor_font_size: 14,
      bg_mode: "default",
      bg_color: "#eef4fc",
      bg_gradient_id: "ocean",
      bg_gradient_start: "#0f2027",
      bg_gradient_end: "#2c5364",
      bg_gradient_angle: 135,
      bg_image_file: "",
      bg_overlay_opacity: 35,
      ui_transparency: 18,
      reading_protection: true,
      allow_full_transparency: false,
      density: "comfortable",
      table_zebra_stripes: true,
      ui_font_family: "",
      terminal_font_family: "",
      text_color_custom: "",
      text_muted_custom: "",
      terminal_font_size: 14,
      terminal_text_color: "",
      terminal_font_weight: "normal",
      terminal_effect: "standard",
    };
    bindControlValues(draftSettings);
    previewDraft({ skipPerfTier: false });
    if (onStatusCallback) onStatusCallback("已将外观恢复为出厂默认预览");
  });

  // SQL 输入与结果区独立视觉强化
  $("set-terminal-font-size")?.addEventListener("input", (ev) => {
    if (!draftSettings) return;
    draftSettings.appearance.terminal_font_size = Math.min(28, Math.max(11, Number(ev.target.value) || 14));
    syncCustomizationControls(draftSettings);
    previewDraft({ skipPerfTier: true });
  });
  $("set-terminal-weight")?.addEventListener("change", (ev) => {
    if (!draftSettings) return;
    draftSettings.appearance.terminal_font_weight = ev.target.value === "bold" ? "bold" : "normal";
    syncCustomizationControls(draftSettings);
    previewDraft({ skipPerfTier: true });
  });
  $("set-terminal-text-color")?.addEventListener("input", (ev) => {
    if (!draftSettings) return;
    draftSettings.appearance.terminal_text_color = sanitizeHexColor(ev.target.value);
    syncCustomizationControls(draftSettings);
    previewDraft({ skipPerfTier: true });
  });
  $("btn-reset-terminal-color")?.addEventListener("click", () => {
    if (!draftSettings) return;
    draftSettings.appearance.terminal_text_color = "";
    syncCustomizationControls(draftSettings);
    previewDraft({ skipPerfTier: true });
  });
  $("set-terminal-effect-grid")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-terminal-effect]");
    if (!btn || !draftSettings) return;
    const eff = btn.dataset.terminalEffect;
    if (!VALID_TERMINAL_EFFECTS.has(eff)) return;
    draftSettings.appearance.terminal_effect = eff;
    syncCustomizationControls(draftSettings);
    previewDraft({ skipPerfTier: true });
  });
  $("set-scale").addEventListener("input", (ev) => {
    const v = Number(ev.target.value) || 100;
    draftSettings.appearance.ui_scale = v;
    $("set-scale-label").textContent = `${v}%`;
    previewDraft();
  });
  $("set-font-size").addEventListener("input", (ev) => {
    const v = Math.min(EDITOR_FONT_MAX, Math.max(EDITOR_FONT_MIN, Number(ev.target.value) || EDITOR_FONT_DEFAULT));
    draftSettings.appearance.editor_font_size = v;
    if ($("set-font-size-val")) $("set-font-size-val").textContent = `${v}px`;
    syncRangeFill(ev.target);
    previewDraft();
  });
  $("set-font-size").addEventListener("dblclick", () => {
    if (!draftSettings) return;
    draftSettings.appearance.editor_font_size = EDITOR_FONT_DEFAULT;
    $("set-font-size").value = String(EDITOR_FONT_DEFAULT);
    if ($("set-font-size-val")) $("set-font-size-val").textContent = `${EDITOR_FONT_DEFAULT}px`;
    syncRangeFill($("set-font-size"));
    previewDraft();
  });
  $("set-scale").addEventListener("dblclick", () => {
    if (!draftSettings) return;
    draftSettings.appearance.ui_scale = 100;
    $("set-scale").value = "100";
    $("set-scale-label").textContent = "100%";
    syncRangeFill($("set-scale"));
    previewDraft();
  });
  $("set-dock-idle-fade")?.addEventListener("change", (ev) => {
    if (!draftSettings) return;
    draftSettings.appearance.dock_idle_fade = ev.target.checked;
    previewDraft({ skipPerfTier: true });
  });
  $("set-remember-layout").addEventListener("change", (ev) => {
    draftSettings.appearance.remember_layout = ev.target.checked;
  });
  $("set-close-action")?.addEventListener("change", (ev) => {
    draftSettings.appearance.close_action = ev.target.value;
  });

  $("set-max-rows").addEventListener("input", (ev) => {
    draftSettings.editor.max_rows = Math.min(2000, Math.max(100, Number(ev.target.value) || 500));
  });
  $("set-tab-completion").addEventListener("change", (ev) => {
    draftSettings.editor.tab_completion = ev.target.checked;
    previewDraft();
  });
  $("set-smart-completion-habits")?.addEventListener("change", (ev) => {
    draftSettings.editor.smart_completion_habits = ev.target.checked;
    if (!ev.target.checked) {
      updateCompletionHabits(null, false);
    } else {
      api
        .getCompletionHabits()
        .then((snap) => updateCompletionHabits(snap, true))
        .catch(() => updateCompletionHabits(null, true));
    }
    previewDraft({ skipPerfTier: true });
  });
  let clearHabitsConfirm = false;
  let clearHabitsTimer = null;
  $("btn-clear-completion-habits")?.addEventListener("click", async () => {
    const btn = $("btn-clear-completion-habits");
    const fb = $("set-habits-feedback");
    if (!clearHabitsConfirm) {
      clearHabitsConfirm = true;
      if (btn) btn.textContent = "再次点击确认清空";
      if (clearHabitsTimer) clearTimeout(clearHabitsTimer);
      clearHabitsTimer = setTimeout(() => {
        clearHabitsConfirm = false;
        if (btn) btn.textContent = "清空补全习惯";
      }, 4000);
      return;
    }
    clearHabitsConfirm = false;
    if (clearHabitsTimer) {
      clearTimeout(clearHabitsTimer);
      clearHabitsTimer = null;
    }
    if (btn) btn.textContent = "清空补全习惯";
    try {
      await api.clearCompletionHabits();
      updateCompletionHabits(null, draftSettings?.editor?.smart_completion_habits !== false);
      if (fb) {
        fb.textContent = "已清空补全习惯记录，已恢复默认推荐排序。";
        fb.classList.remove("hidden");
      }
      if (onStatusCallback) onStatusCallback("已清空补全习惯记录");
      if (onToastCallback) onToastCallback("已清空补全习惯记录", "success");
    } catch (err) {
      if (onToastCallback) onToastCallback(String(err), "error");
    }
  });
  $("set-tab-size").addEventListener("change", (ev) => {
    draftSettings.editor.tab_size = Number(ev.target.value) === 2 ? 2 : 4;
    previewDraft();
  });
  $("set-auto-history").addEventListener("change", (ev) => {
    draftSettings.editor.auto_save_history = ev.target.checked;
  });

  $("set-red-mode").addEventListener("change", (ev) => {
    draftSettings.safety.red_db_default_mode = ev.target.value;
  });
  $("set-green-mode").addEventListener("change", (ev) => {
    draftSettings.safety.green_db_default_mode = ev.target.value;
  });
  $("set-confirm-danger").addEventListener("change", (ev) => {
    draftSettings.safety.confirm_dangerous_sql = ev.target.checked;
  });
  $("set-static-precheck").addEventListener("change", (ev) => {
    draftSettings.safety.enable_static_precheck = ev.target.checked;
  });
  $("set-auto-reconnect")?.addEventListener("change", (ev) => {
    draftSettings.connection = draftSettings.connection || {};
    draftSettings.connection.auto_reconnect_last = ev.target.checked;
  });

  $("set-summary-exit").addEventListener("change", (ev) => {
    draftSettings.learning.show_summary_on_exit = ev.target.checked;
  });
  $("set-summary-threshold").addEventListener("input", (ev) => {
    draftSettings.learning.summary_threshold = Math.max(1, Number(ev.target.value) || 5);
  });
  $("set-shortcut-tooltips").addEventListener("change", (ev) => {
    draftSettings.learning.show_shortcut_tooltips = ev.target.checked;
    previewDraft();
  });
  $("set-auto-check-update")?.addEventListener("change", (ev) => {
    draftSettings.update = draftSettings.update || {};
    draftSettings.update.auto_check_update = ev.target.checked;
  });
  $("btn-reread-onboarding")?.addEventListener("click", () => {
    if (backupSettings) {
      applyVisualSettings(backupSettings);
    }
    $("dlg-settings").close();
    if (onOpenOnboardingCallback) onOpenOnboardingCallback(0);
  });
  $("btn-about-feedback")?.addEventListener("click", () => {
    if (backupSettings) {
      applyVisualSettings(backupSettings);
    }
    $("dlg-settings").close();
    if (onOpenFeedbackCallback) onOpenFeedbackCallback({ type: "bug" });
  });
  $("btn-about-repo")?.addEventListener("click", () => {
    api.openExternalUrl("https://github.com/HuJunRong1210/CueSQL").catch(() => {});
  });

  initStoragePanel({
    onNotify: (msg, kind = "info") => {
      if (onStatusCallback) onStatusCallback(msg);
      if (onToastCallback) onToastCallback(msg, kind);
    },
    onSettingsSynced: (saved) => {
      appState.settings = cloneObj(saved);
      backupSettings = cloneObj(saved);
      draftSettings = cloneObj(saved);
      bindControlValues(draftSettings);
      applyVisualSettings(saved);
    },
  });

  // 恢复默认设置（轻量二次确认防误触）
  const handleReset = async () => {
    const btn = $("btn-settings-reset");
    if (!resetConfirmPending) {
      resetConfirmPending = true;
      if (btn) {
        btn.textContent = "确认恢复默认？";
        btn.classList.remove("btn-ghost");
        btn.classList.add("btn-danger");
        btn.setAttribute("aria-label", "再次点击确认将全部设置恢复为默认并写入 settings.json");
      }
      if (onStatusCallback) {
        onStatusCallback("请再次点击「确认恢复默认？」以重置全部设置（4 秒后自动取消）");
      }
      if (resetConfirmTimer) clearTimeout(resetConfirmTimer);
      resetConfirmTimer = setTimeout(() => {
        resetResetConfirmState();
      }, 4500);
      return;
    }

    resetResetConfirmState();
    cachedBgImageName = "";
    cachedBgImageDataUrl = "";
    const reset = await api.resetDefaultSettings();
    appState.settings = cloneObj(reset);
    backupSettings = cloneObj(reset);
    draftSettings = cloneObj(reset);
    bindControlValues(draftSettings);
    runViewTransition(() => applyVisualSettings(reset), { anchorEl: btn });
    refreshStorageOverview();
    const fb = $("set-storage-feedback");
    if (fb) {
      fb.textContent = "已恢复全部默认设置并保存至 data/settings.json。";
      fb.classList.remove("hidden");
    }
    if (onStatusCallback) onStatusCallback("已恢复默认设置");
  };
  $("btn-settings-reset").addEventListener("click", handleReset);

  const hasUnsavedSettingsChanges = () => {
    if (!draftSettings || !backupSettings) return false;
    return JSON.stringify(draftSettings) !== JSON.stringify(backupSettings);
  };

  const closeSettingsWithMotion = () => {
    resetResetConfirmState();
    lastBgModeThumbX = null;
    const dlg = $("dlg-settings");
    if (dlg?.open) dlg.close();
  };

  const saveAndCloseSettings = async () => {
    resetResetConfirmState();
    const saved = await api.updateSettings(draftSettings);
    appState.settings = cloneObj(saved);
    backupSettings = cloneObj(saved);
    draftSettings = cloneObj(saved);
    applyVisualSettings(saved);
    closeSettingsWithMotion();
    if (onStatusCallback) onStatusCallback("设置已保存并实时生效");
  };

  const attemptCloseSettings = () => {
    if (!hasUnsavedSettingsChanges()) {
      closeSettingsWithMotion();
      return;
    }
    const unsavedDlg = $("dlg-settings-unsaved");
    if (unsavedDlg && !unsavedDlg.open) {
      unsavedDlg.showModal();
    } else if (!unsavedDlg) {
      if (backupSettings) applyVisualSettings(backupSettings);
      closeSettingsWithMotion();
    }
  };

  // 确定保存
  $("btn-settings-save").addEventListener("click", saveAndCloseSettings);

  // 取消 / × / Esc 退出拦截（禁止点击空白遮罩误关闭设置中心）
  $("btn-settings-cancel").addEventListener("click", attemptCloseSettings);
  $("btn-settings-close-x").addEventListener("click", attemptCloseSettings);
  $("dlg-settings").addEventListener("cancel", (ev) => {
    ev.preventDefault();
    if ($("dlg-settings-unsaved")?.open) return;
    if (document.querySelector('[popover]:popover-open, .color-picker-panel.is-open')) return;
    attemptCloseSettings();
  });

  // 未保存确认弹窗三态按钮
  $("btn-unsaved-cancel")?.addEventListener("click", () => {
    $("dlg-settings-unsaved")?.close();
  });
  $("btn-unsaved-discard")?.addEventListener("click", () => {
    $("dlg-settings-unsaved")?.close();
    if (backupSettings) {
      runViewTransition(() => applyVisualSettings(backupSettings));
    }
    closeSettingsWithMotion();
  });
  $("btn-unsaved-save")?.addEventListener("click", async () => {
    $("dlg-settings-unsaved")?.close();
    await saveAndCloseSettings();
  });
}
