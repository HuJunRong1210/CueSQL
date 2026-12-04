import { api } from "./api.js";
import { appState } from "./state.js";
import { updateEditorAppearance } from "./editor.js";
import { initStoragePanel, refreshStorageOverview } from "./storage.js";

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

const VALID_THEMES = new Set([
  "light",
  "dark",
  "pure-black",
  "warm-paper",
  "ocean-blue",
  "mint-forest",
  "lavender-mist",
]);

export const THEME_LABELS = {
  light: "默认纯白",
  dark: "深邃灰黑",
  "pure-black": "纯黑暗夜",
  "warm-paper": "护眼暖纸",
  "ocean-blue": "海洋蔚蓝",
  "mint-forest": "薄荷青翠",
  "lavender-mist": "薄雾淡紫",
};

export const THEME_CAPTION_COLORS = {
  light: { caption: "#f9f9f9", text: "#1a1a1a" },
  dark: { caption: "#2c2c2c", text: "#f5f5f5" },
  "pure-black": { caption: "#000000", text: "#ffffff" },
  "warm-paper": { caption: "#f6f1e7", text: "#2e241b" },
  "ocean-blue": { caption: "#eff6fc", text: "#12263a" },
  "mint-forest": { caption: "#eff8f2", text: "#152b20" },
  "lavender-mist": { caption: "#f4f1fb", text: "#221a38" },
};

export function syncWindowAppearance(theme) {
  const effective = VALID_THEMES.has(theme) ? theme : "light";
  const pair = THEME_CAPTION_COLORS[effective] || THEME_CAPTION_COLORS.light;
  api.setWindowAppearance(effective, pair.caption, pair.text).catch(() => {});
}

const ICON_SUN = `<circle cx="10" cy="10" r="3.5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/><path d="M10 2.6V4.3M10 15.7V17.4M2.6 10H4.3M15.7 10H17.4M4.8 4.8L6 6M14 14L15.2 15.2M15.2 4.8L14 6M6 14L4.8 15.2" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>`;
const ICON_MOON = `<path d="M15.7 12.1A6.2 6.2 0 0 1 7.9 4.3A6.2 6.2 0 1 0 15.7 12.1Z" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>`;

export function resolveIsDark(theme) {
  return theme === "dark" || theme === "pure-black";
}

function syncThemeToggleVisual(effectiveTheme, preferredTheme) {
  const btn = $("btn-theme-toggle");
  const svg = $("theme-toggle-svg");
  if (!btn || !svg) return;
  const isDark = resolveIsDark(effectiveTheme);
  svg.innerHTML = isDark ? ICON_SUN : ICON_MOON;
  const pref =
    VALID_THEMES.has(preferredTheme) && !resolveIsDark(preferredTheme)
      ? preferredTheme
      : "light";
  btn.dataset.tip = isDark
    ? `切换回偏好主题 (${THEME_LABELS[pref] || "默认纯白"})`
    : "一键切换纯黑暗夜模式";
  if (appState.settings?.learning?.show_shortcut_tooltips !== false) {
    btn.title = btn.dataset.tip;
  }
}

export function applyVisualSettings(settings) {
  if (!settings) return;
  const ap = settings.appearance || {};
  const ed = settings.editor || {};
  const lr = settings.learning || {};

  const effectiveTheme = VALID_THEMES.has(ap.theme) ? ap.theme : "light";
  const isDark = resolveIsDark(effectiveTheme);
  document.documentElement.setAttribute("data-theme", effectiveTheme);
  syncThemeToggleVisual(effectiveTheme, ap.preferred_theme);
  syncWindowAppearance(effectiveTheme);

  const scale = Math.min(150, Math.max(80, Number(ap.ui_scale || 100)));
  document.documentElement.style.zoom = "";
  document.documentElement.style.setProperty("--ui-scale", String(scale / 100));

  const fontSize = Math.min(28, Math.max(11, Number(ap.editor_font_size || 14)));
  document.documentElement.style.setProperty("--editor-font-size", `${fontSize}px`);

  updateEditorAppearance({
    isDark,
    tabSize: Number(ed.tab_size || 4),
    tabCompletion: ed.tab_completion !== false,
  });

  // 工具栏快捷键悬停提示开关
  const showTips = lr.show_shortcut_tooltips !== false;
  document.querySelectorAll("[data-tip]").forEach((el) => {
    if (showTips) {
      el.title = el.dataset.tip;
    } else {
      el.removeAttribute("title");
    }
  });
}

function syncThemeCardSelection(theme) {
  document.querySelectorAll("#set-theme-grid .theme-card").forEach((card) => {
    card.classList.toggle("active", card.dataset.themeOpt === theme);
  });
}

function bindControlValues(s) {
  const effectiveTheme = VALID_THEMES.has(s.appearance.theme) ? s.appearance.theme : "light";
  syncThemeCardSelection(effectiveTheme);
  $("set-scale").value = String(s.appearance.ui_scale);
  $("set-scale-label").textContent = `${s.appearance.ui_scale}%`;
  $("set-font-size").value = String(s.appearance.editor_font_size);
  $("set-remember-layout").checked = Boolean(s.appearance.remember_layout);
  if ($("set-close-action")) {
    const ca = s.appearance?.close_action;
    $("set-close-action").value = ["ask", "minimize", "exit"].includes(ca) ? ca : "ask";
  }

  $("set-max-rows").value = String(s.editor.max_rows);
  $("set-tab-completion").checked = Boolean(s.editor.tab_completion);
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
}

function switchSection(section) {
  activeSection = section;
  document.querySelectorAll("#settings-nav button").forEach((btn) => {
    const isSelected = btn.dataset.section === section;
    btn.classList.toggle("active", isSelected);
    btn.setAttribute("aria-selected", isSelected ? "true" : "false");
  });

  const modalBody = document.querySelector("#dlg-settings .modal-body");
  if (modalBody && modalBody.scrollTop > 0) {
    modalBody.scrollTo({ top: 0, behavior: "smooth" });
  }
  const contentWrap = document.querySelector("#dlg-settings .settings-content");
  if (contentWrap && contentWrap.scrollTop > 0) {
    contentWrap.scrollTo({ top: 0, behavior: "smooth" });
  }

  document.querySelectorAll(".settings-panel").forEach((panel) => {
    const isTarget = panel.dataset.panel === section;
    panel.classList.remove("active");
    panel.classList.toggle("hidden", !isTarget);
    if (isTarget) {
      void panel.offsetWidth;
      panel.classList.add("active");
    }
  });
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

  bindControlValues(draftSettings);
  resetResetConfirmState();
  $("set-storage-feedback")?.classList.add("hidden");
  $("about-update-status")?.classList.add("hidden");
  $("about-update-fallback")?.classList.add("hidden");
  switchSection(activeSection);
  $("dlg-settings").showModal();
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

function previewDraft() {
  if (!draftSettings) return;
  applyVisualSettings(draftSettings);
}

export function initSettingsCenter({ onStatus, onToast, onOpenOnboarding, onOpenFeedback }) {
  onStatusCallback = onStatus;
  onToastCallback = onToast;
  onOpenOnboardingCallback = onOpenOnboarding;
  onOpenFeedbackCallback = onOpenFeedback;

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

  // 实时预览控件绑定（7 套 Fluent 主题卡片）
  $("set-theme-grid")?.addEventListener("click", (ev) => {
    const card = ev.target.closest(".theme-card[data-theme-opt]");
    if (!card || !draftSettings) return;
    const chosen = card.dataset.themeOpt;
    draftSettings.appearance.theme = chosen;
    if (!resolveIsDark(chosen)) {
      draftSettings.appearance.preferred_theme = chosen;
    }
    syncThemeCardSelection(chosen);
    previewDraft();
  });
  $("set-scale").addEventListener("input", (ev) => {
    const v = Number(ev.target.value) || 100;
    draftSettings.appearance.ui_scale = v;
    $("set-scale-label").textContent = `${v}%`;
    previewDraft();
  });
  $("set-font-size").addEventListener("input", (ev) => {
    draftSettings.appearance.editor_font_size = Math.min(28, Math.max(11, Number(ev.target.value) || 14));
    previewDraft();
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
    const reset = await api.resetDefaultSettings();
    appState.settings = cloneObj(reset);
    backupSettings = cloneObj(reset);
    draftSettings = cloneObj(reset);
    bindControlValues(draftSettings);
    applyVisualSettings(reset);
    refreshStorageOverview();
    const fb = $("set-storage-feedback");
    if (fb) {
      fb.textContent = "已恢复全部默认设置并保存至 data/settings.json。";
      fb.classList.remove("hidden");
    }
    if (onStatusCallback) onStatusCallback("已恢复默认设置");
  };
  $("btn-settings-reset").addEventListener("click", handleReset);

  // 确定保存
  $("btn-settings-save").addEventListener("click", async () => {
    resetResetConfirmState();
    const saved = await api.updateSettings(draftSettings);
    appState.settings = cloneObj(saved);
    applyVisualSettings(saved);
    $("dlg-settings").close();
    if (onStatusCallback) onStatusCallback("设置已保存并实时生效");
  });

  // 取消 / Esc 回滚实时预览
  const rollbackAndClose = () => {
    resetResetConfirmState();
    if (backupSettings) {
      applyVisualSettings(backupSettings);
    }
    $("dlg-settings").close();
  };
  $("btn-settings-cancel").addEventListener("click", rollbackAndClose);
  $("btn-settings-close-x").addEventListener("click", rollbackAndClose);
  $("dlg-settings").addEventListener("cancel", (ev) => {
    ev.preventDefault();
    rollbackAndClose();
  });

}
