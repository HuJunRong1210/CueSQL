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
import { syncDockState } from "./dock.js";
import { createSettingsPanels } from "./settings-panels.js";

const $ = (id) => document.getElementById(id);

const settingsPanelCtx = {
  draftSettings: null,
  backupSettings: null,
  activeSection: "appearance",
  lastBgModeThumbX: null,
  bgPreviewLoadSeq: 0,
  bgPreviewLoadingName: "",
  onStatusCallback: null,
  onToastCallback: null,
  onOpenOnboardingCallback: null,
  onOpenFeedbackCallback: null,
  cachedBgImageName: "",
  cachedBgImageDataUrl: "",
  previewDraft: (...args) => previewDraft(...args),
  applyAppearanceRecipe: (...args) => applyAppearanceRecipe(...args),
};
const {
  bindControlValues,
  switchSection,
  resetResetConfirmState,
  syncBgModeSegThumb,
  ensureSettingsHydrated,
} = createSettingsPanels(settingsPanelCtx);

export function cloneObj(o) {
  return JSON.parse(JSON.stringify(o));
}

export const EDITOR_FONT_MIN = 12;
export const EDITOR_FONT_MAX = 22;
export const EDITOR_FONT_DEFAULT = 15;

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

export const VALID_PERF_TIERS = new Set(["eco", "liquid"]);
export function normalizePerfTier(tier) {
  if (tier === "balanced") return "eco";
  return VALID_PERF_TIERS.has(tier) ? tier : "eco";
}
const VALID_DOCK_POSITIONS = new Set(["bottom", "left", "top"]);
export function normalizeDockPosition(pos) {
  if (pos === "right") return "left";
  return VALID_DOCK_POSITIONS.has(pos) ? pos : "bottom";
}
export const VALID_BG_MODES = new Set(["default", "solid", "gradient", "image"]);
export const VALID_TERMINAL_EFFECTS = new Set(["standard", "shadow", "glow", "contrast"]);
export const VALID_DENSITIES = new Set(["compact", "comfortable", "spacious"]);

export const UI_FONT_PRESETS = new Set(["", "Microsoft YaHei UI", "Segoe UI", "PingFang SC"]);
export const TERMINAL_FONT_PRESETS = new Set(["", "Cascadia Code", "JetBrains Mono", "Fira Code", "Consolas"]);

export const APPEARANCE_RECIPES = {
  minimal: {
    label: "极简办公",
    patch: {
      perf_tier: "eco",
      bg_mode: "default",
      ui_transparency: 0,
      bg_overlay_opacity: 20,
      reading_protection: true,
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
      perf_tier: "eco",
      ui_transparency: 12,
      bg_overlay_opacity: 30,
      reading_protection: true,
      eye_care: true,
      density: "spacious",
      table_zebra_stripes: true,
      terminal_effect: "contrast",
    },
  },
};

export const BG_GRADIENT_PRESETS = {
  ocean: { start: "#0f2027", end: "#2c5364", angle: 135 },
  sunset: { start: "#f6d365", end: "#fda085", angle: 135 },
  aurora: { start: "#2b5876", end: "#4e4376", angle: 135 },
  forest: { start: "#d4fc79", end: "#96e6a1", angle: 135 },
};

export const THEME_BASE_PAIR = {
  light: { bg: "#f3f5f8", text: "#1b1f24", muted: "#5f6b7a" },
  dark: { bg: "#111318", text: "#e6edf3", muted: "#9aa4b2" },
  "pure-black": { bg: "#000000", text: "#f2f4f8", muted: "#9ea7b3" },
  "warm-paper": { bg: "#f3ede3", text: "#2c2218", muted: "#756555" },
  "ocean-blue": { bg: "#eaf2fa", text: "#102338", muted: "#4b627a" },
  "mint-forest": { bg: "#ebf4ed", text: "#13291e", muted: "#4c6b5a" },
  "lavender-mist": { bg: "#f0ecf8", text: "#211936", muted: "#62567d" },
};

export const THEME_GRADIENT_PRESETS = {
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
let bgLoadSeq = 0;
let eyeCarePrevTheme = null;

export function getEyeCarePrevTheme() {
  return eyeCarePrevTheme;
}

export function setEyeCarePrevTheme(themeKey) {
  eyeCarePrevTheme = themeKey ? normalizeThemeKey(themeKey) : null;
}

export function sanitizeHexColor(val) {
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

export function normalizeThemeKey(theme) {
  if (theme === "liquid-sky") return "ocean-blue";
  if (theme === "liquid-obsidian") return "dark";
  if (theme === "liquid-warm-cat") return "warm-paper";
  return VALID_THEMES.has(theme) ? theme : "light";
}

export function sanitizeFontName(raw) {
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
  const readingAlpha = readingProtection
    ? Math.max(64, Math.min(100, controlAlpha + 18))
    : Math.max(52, controlAlpha);
  const tier = normalizePerfTier(ap.perf_tier);
  const stickyThAlpha = Math.max(76, Math.min(96, readingAlpha + 6));
  const overlayAlpha =
    tier === "liquid"
      ? Math.max(52, Math.min(94, controlAlpha + 10))
      : Math.max(96, controlAlpha);
  return {
    transPct,
    controlAlpha,
    readingAlpha,
    stickyThAlpha,
    overlayAlpha,
    readingProtection,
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
  const raw = normalizePerfTier(configuredTier);
  const reducedMotion = Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
  const reducedTrans = Boolean(window.matchMedia?.("(prefers-reduced-transparency: reduce)")?.matches);
  if (raw === "liquid" && (reducedMotion || reducedTrans)) {
    return "eco";
  }
  return raw;
}

export function resolveBgGradientCss(ap) {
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
    if (settingsPanelCtx.cachedBgImageName === imageFile && settingsPanelCtx.cachedBgImageDataUrl) {
      root.style.setProperty("--custom-bg-image", `url("${settingsPanelCtx.cachedBgImageDataUrl}")`);
      return;
    }
    api
      .loadBackgroundImage(imageFile)
      .then((dataUrl) => {
        if (applySeq !== bgLoadSeq || !dataUrl) return;
        settingsPanelCtx.cachedBgImageName = imageFile;
        settingsPanelCtx.cachedBgImageDataUrl = dataUrl;
        root.style.setProperty("--custom-bg-image", `url("${dataUrl}")`);
        onImageLoaded?.();
      })
      .catch(() => {
        if (applySeq !== bgLoadSeq) return;
        settingsPanelCtx.cachedBgImageName = "";
        settingsPanelCtx.cachedBgImageDataUrl = "";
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

export function applyVisualSettings(settings, { skipPerfTier = false } = {}) {
  if (!settings) return;
  const ap = settings.appearance || {};
  const ed = settings.editor || {};
  const lr = settings.learning || {};

  const configuredTheme = normalizeThemeKey(ap.theme);
  const effectiveTheme = resolveEffectiveTheme(configuredTheme);
  const isDark = resolveIsDark(effectiveTheme);
  document.documentElement.setAttribute("data-theme", effectiveTheme);

  const dockPosition = normalizeDockPosition(ap.dock_position);
  const dockIdleFade = ap.dock_idle_fade !== false;
  document.documentElement.setAttribute("data-dock-idle-fade", dockIdleFade ? "on" : "off");

  const eyeCare = effectiveTheme === "warm-paper";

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
  rootStyle.removeProperty("--text");
  rootStyle.removeProperty("--text-muted");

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

  applyBackgroundVisuals(ap);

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

  const activeTier = document.documentElement.getAttribute("data-perf-tier") || "eco";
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


export async function openSettingsDialog(targetSection = null) {
  ensureSettingsHydrated();
  if (typeof targetSection === "string" && targetSection) {
    settingsPanelCtx.activeSection = targetSection;
  }
  const fresh = appState.settings ? cloneObj(appState.settings) : await api.getSettings();
  appState.settings = cloneObj(fresh);
  settingsPanelCtx.backupSettings = cloneObj(fresh);
  settingsPanelCtx.draftSettings = cloneObj(fresh);

  settingsPanelCtx.lastBgModeThumbX = null;
  settingsPanelCtx.bgPreviewLoadSeq += 1;
  settingsPanelCtx.bgPreviewLoadingName = "";
  bindControlValues(settingsPanelCtx.draftSettings);
  resetResetConfirmState();
  $("set-storage-feedback")?.classList.add("hidden");
  $("about-update-status")?.classList.add("hidden");
  $("about-update-fallback")?.classList.add("hidden");
  switchSection(settingsPanelCtx.activeSection, true, { animate: false });
  $("dlg-settings").showModal();
  requestAnimationFrame(() => {
    syncBgModeSegThumb(settingsPanelCtx.draftSettings.appearance?.bg_mode || "default", { immediate: true });
    syncRangeFills($("dlg-settings") || document);
  });
  window.dispatchEvent(new CustomEvent("cuesql:dock-sync"));
}


export async function applyAppearanceRecipe(recipeKey, { save = false, originCoords = null } = {}) {
  const recipe = APPEARANCE_RECIPES[recipeKey];
  if (!recipe) return null;
  const target = save ? cloneObj(appState.settings || {}) : settingsPanelCtx.draftSettings;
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
  if (!settingsPanelCtx.draftSettings) return;
  applyVisualSettings(settingsPanelCtx.draftSettings, { skipPerfTier });
}

let settingsHydrated = false;

export function initSettingsCenter({ onStatus, onToast, onOpenOnboarding, onOpenFeedback }) {
  settingsPanelCtx.onStatusCallback = onStatus;
  settingsPanelCtx.onToastCallback = onToast;
  settingsPanelCtx.onOpenOnboardingCallback = onOpenOnboarding;
  settingsPanelCtx.onOpenFeedbackCallback = onOpenFeedback;
}

