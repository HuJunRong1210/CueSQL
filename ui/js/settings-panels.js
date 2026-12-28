import { api } from "./api.js";
import { appState } from "./state.js";
import {
  runViewTransition,
  runMotion,
  animateFlip,
  animateModalHeight,
  shouldSkipMotion,
} from "./motion.js";
import { initStoragePanel, refreshStorageOverview } from "./storage.js";
import { tryAcquireDockSwitchLock } from "./dock.js";
import { syncCustomSelectsIn } from "./custom-select.js";
import { initColorPickers, syncColorPickerButtonsIn } from "./color-picker.js";
import { hydrateDialogTemplate } from "./modals-v3.js";
import { updateCompletionHabits } from "./editor.js";
import {
  APPEARANCE_RECIPES,
  BG_GRADIENT_PRESETS,
  EDITOR_FONT_DEFAULT,
  EDITOR_FONT_MAX,
  EDITOR_FONT_MIN,
  TERMINAL_FONT_PRESETS,
  THEME_BASE_PAIR,
  THEME_GRADIENT_PRESETS,
  UI_FONT_PRESETS,
  VALID_BG_MODES,
  VALID_DENSITIES,
  VALID_PERF_TIERS,
  VALID_TERMINAL_EFFECTS,
  applyVisualSettings,
  cloneObj,
  getEyeCarePrevTheme,
  normalizeDockPosition,
  normalizePerfTier,
  normalizeThemeKey,
  resolveBgGradientCss,
  resolveEffectiveTheme,
  resolveIsDark,
  sanitizeFontName,
  sanitizeHexColor,
  setEyeCarePrevTheme,
  syncRangeFill,
  syncRangeFills,
} from "./settings.js";

const $ = (id) => document.getElementById(id);

export function createSettingsPanels(ctx) {
  let resetConfirmPending = false;
  let resetConfirmTimer = null;
  let settingsHydrated = false;
  function syncThemeCardSelection(theme) {
    document.querySelectorAll("#set-theme-grid .theme-card").forEach((card) => {
      card.classList.toggle("active", card.dataset.themeOpt === theme);
    });
  }

  function syncPerfTierSelectionAndPreview(tier) {
    const safeTier = normalizePerfTier(tier);
    document.querySelectorAll("#set-perf-tier-grid [data-perf-tier-opt]").forEach((card) => {
      card.classList.toggle("active", card.dataset.perfTierOpt === safeTier);
    });
  }

  function syncDockPosSelection(pos) {
    const safePos = normalizeDockPosition(pos);
    document.querySelectorAll("#set-dock-pos-grid [data-dock-pos-opt]").forEach((card) => {
      card.classList.toggle("active", card.dataset.dockPosOpt === safePos);
    });
  }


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

    const prevX = ctx.lastBgModeThumbX;
    ctx.lastBgModeThumbX = targetX;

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

    const tSize = Math.min(28, Math.max(11, Number(ap.terminal_font_size || ap.editor_font_size || 14)));
    if ($("set-terminal-font-size")) $("set-terminal-font-size").value = String(tSize);
    if ($("set-terminal-weight")) {
      $("set-terminal-weight").value = ap.terminal_font_weight === "bold" ? "bold" : "normal";
    }
    if ($("set-terminal-text-color")) {
      $("set-terminal-text-color").value = sanitizeHexColor(ap.terminal_text_color) || base.text;
    }
    const tEff = VALID_TERMINAL_EFFECTS.has(ap.terminal_effect) ? ap.terminal_effect : "standard";
    document.querySelectorAll("#set-terminal-effect-grid [data-terminal-effect]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.terminalEffect === tEff);
    });

    syncColorPickerButtonsIn($("dlg-settings"));
    syncRangeFills($("dlg-settings") || document);
  }

  function updateMysqlCliStatusUi(res) {
    const el = $("set-mysql-cli-status");
    if (!el) return;
    if (!res) {
      el.textContent = "留空时将自动探测系统 PATH 与常见安装目录";
      el.className = "setting-micro-tip";
      return;
    }
    if (res.found) {
      el.textContent = `已检测到：${res.path}（${res.version}）`;
      el.className = "setting-micro-tip is-ok";
    } else {
      el.textContent =
        res.message ||
        (navigator.userAgent.includes("Windows")
          ? "未找到 mysql.exe，请手动指定安装目录 bin\\mysql.exe"
          : "未找到 mysql / mariadb 客户端，请安装或手动指定路径");
      el.className = "setting-micro-tip is-warn";
    }
  }

  function bindControlValues(s) {
    const effectiveTheme = normalizeThemeKey(s.appearance.theme);
    syncThemeCardSelection(effectiveTheme);
    syncPerfTierSelectionAndPreview(s.appearance?.perf_tier || "balanced");
    syncDockPosSelection(s.appearance?.dock_position || "bottom");
    if ($("set-eye-care")) {
      $("set-eye-care").checked = resolveEffectiveTheme(effectiveTheme) === "warm-paper";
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
    if ($("set-allow-local-infile")) {
      $("set-allow-local-infile").checked = Boolean(s.connection?.allow_local_infile);
    }
    if ($("set-mysql-cli-path")) {
      $("set-mysql-cli-path").value = s.connection?.mysql_cli_path || "";
      updateMysqlCliStatusUi(null);
      api
        .detectMysqlCli(s.connection?.mysql_cli_path || null)
        .then((res) => updateMysqlCliStatusUi(res))
        .catch(() => {});
    }

    $("set-summary-exit").checked = Boolean(s.learning.show_summary_on_exit);
    $("set-summary-threshold").value = String(s.learning.summary_threshold);
    $("set-shortcut-tooltips").checked = Boolean(s.learning.show_shortcut_tooltips);
    if ($("set-auto-check-update")) {
      $("set-auto-check-update").checked = s.update?.auto_check_update !== false;
    }
    if ($("set-github-mirror-url")) {
      $("set-github-mirror-url").value = s.update?.github_mirror_url || "";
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
    if (!force && ctx.activeSection === section && currentPanel?.classList.contains("active")) {
      return;
    }
    const changed = ctx.activeSection !== section || !currentPanel?.classList.contains("active");
    ctx.activeSection = section;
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

  function ensureSettingsHydrated() {
    if (settingsHydrated) return;
    settingsHydrated = true;
    hydrateDialogTemplate("dlg-settings");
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
      if (!btn || !ctx.draftSettings) return;
      const key = btn.dataset.presetRecipe;
      const origin = { x: ev.clientX, y: ev.clientY };
      ctx.applyAppearanceRecipe(key, { save: false, originCoords: origin });
      if (ctx.onToastCallback && APPEARANCE_RECIPES[key]) {
        ctx.onToastCallback(`已应用「${APPEARANCE_RECIPES[key].label}」配方预览，可继续微调或点击确定保存`, "info");
      }
    });

    // 性能档位（仅更新设置内实时选中态，保存后再全局生效）
    $("set-perf-tier-grid")?.addEventListener("click", (ev) => {
      const card = ev.target.closest("[data-perf-tier-opt]");
      if (!card || !ctx.draftSettings) return;
      const tier = card.dataset.perfTierOpt;
      if (!VALID_PERF_TIERS.has(tier)) return;
      ctx.draftSettings.appearance.perf_tier = tier;
      syncPerfTierSelectionAndPreview(tier);
    });

    // 信息密度切换（紧凑 / 舒适 / 宽松）
    $("set-density-grid")?.addEventListener("click", (ev) => {
      const card = ev.target.closest("[data-density-opt]");
      if (!card || !ctx.draftSettings) return;
      const d = card.dataset.densityOpt;
      if (!VALID_DENSITIES.has(d)) return;
      ctx.draftSettings.appearance.density = d;
      syncCustomizationControls(ctx.draftSettings);
      ctx.previewDraft({ skipPerfTier: true });
    });

    // 表格交替行底纹
    $("set-zebra-stripes")?.addEventListener("change", (ev) => {
      if (!ctx.draftSettings) return;
      ctx.draftSettings.appearance.table_zebra_stripes = ev.target.checked;
      syncCustomizationControls(ctx.draftSettings);
      ctx.previewDraft({ skipPerfTier: true });
    });

    // 悬浮工作台快捷栏布局切换（280ms 切换冷却锁防连续狂点堆积替身与卡顿）
    $("set-dock-pos-grid")?.addEventListener("click", (ev) => {
      const card = ev.target.closest("[data-dock-pos-opt]");
      if (!card || !ctx.draftSettings) return;
      const pos = normalizeDockPosition(card.dataset.dockPosOpt);
      if (ctx.draftSettings.appearance.dock_position === pos) return;
      if (!tryAcquireDockSwitchLock(280)) return;
      ctx.draftSettings.appearance.dock_position = pos;
      syncDockPosSelection(pos);
      ctx.previewDraft({ skipPerfTier: true });
    });

    // 护眼模式联动「暖雾小猫」主题（记忆原主题并在关闭时恢复）
    $("set-eye-care")?.addEventListener("change", (ev) => {
      if (!ctx.draftSettings) return;
      const prevThemeId = document.documentElement.getAttribute("data-theme") || "";
      const curTheme = normalizeThemeKey(ctx.draftSettings.appearance.theme || "light");
      let nextTheme = curTheme;
      if (ev.target.checked) {
        if (resolveEffectiveTheme(curTheme) !== "warm-paper") {
          setEyeCarePrevTheme(curTheme);
        }
        nextTheme = "warm-paper";
      } else {
        const prev = getEyeCarePrevTheme();
        nextTheme = prev && prev !== "warm-paper" ? prev : "light";
        setEyeCarePrevTheme(null);
      }
      const nextThemeId = resolveEffectiveTheme(nextTheme);
      ctx.draftSettings.appearance.theme = nextTheme;
      ctx.draftSettings.appearance.eye_care = nextThemeId === "warm-paper";
      if (ctx.draftSettings.appearance.gradient_follow_theme !== false) {
        const themeGrad = THEME_GRADIENT_PRESETS[nextThemeId] || THEME_GRADIENT_PRESETS.light;
        ctx.draftSettings.appearance.bg_gradient_id = `theme:${nextThemeId}`;
        ctx.draftSettings.appearance.bg_gradient_start = themeGrad.start;
        ctx.draftSettings.appearance.bg_gradient_end = themeGrad.end;
        ctx.draftSettings.appearance.bg_gradient_angle = themeGrad.angle;
      }
      syncThemeCardSelection(nextTheme);
      syncCustomizationControls(ctx.draftSettings);
      runViewTransition(
        () => ctx.previewDraft({ skipPerfTier: true }),
        { anchorEl: ev.target, prevThemeId, nextThemeId }
      );
    });

    // 全主题卡片（8 种基础/潮流主题统一适配三档视觉模式 + 分档视图过渡波纹）
    $("set-theme-grid")?.addEventListener("click", (ev) => {
      const card = ev.target.closest(".theme-card[data-theme-opt]");
      if (!card || !ctx.draftSettings) return;
      const chosen = normalizeThemeKey(card.dataset.themeOpt);
      const prevThemeId = document.documentElement.getAttribute("data-theme") || "";
      ctx.draftSettings.appearance.theme = chosen;
      if (!resolveIsDark(chosen) && chosen !== "warm-paper") {
        ctx.draftSettings.appearance.preferred_theme = chosen;
      }
      const nextThemeId = resolveEffectiveTheme(chosen);
      const isEyeCare = nextThemeId === "warm-paper";
      ctx.draftSettings.appearance.eye_care = isEyeCare;
      if (!isEyeCare) {
        setEyeCarePrevTheme(null);
      }
      if ($("set-eye-care")) {
        $("set-eye-care").checked = isEyeCare;
      }
      if (ctx.draftSettings.appearance.gradient_follow_theme !== false) {
        const themeGrad = THEME_GRADIENT_PRESETS[nextThemeId] || THEME_GRADIENT_PRESETS.light;
        ctx.draftSettings.appearance.bg_gradient_id = `theme:${nextThemeId}`;
        ctx.draftSettings.appearance.bg_gradient_start = themeGrad.start;
        ctx.draftSettings.appearance.bg_gradient_end = themeGrad.end;
        ctx.draftSettings.appearance.bg_gradient_angle = themeGrad.angle;
      }
      syncThemeCardSelection(chosen);
      syncCustomizationControls(ctx.draftSettings);
      runViewTransition(
        () => ctx.previewDraft({ skipPerfTier: true }),
        { originCoords: { x: ev.clientX, y: ev.clientY }, anchorEl: card, prevThemeId, nextThemeId }
      );
    });

    // 清除背景（背景区独立重置）
    $("btn-clear-bg-all")?.addEventListener("click", () => {
      if (!ctx.draftSettings) return;
      ctx.bgPreviewLoadSeq += 1;
      ctx.cachedBgImageName = "";
      ctx.cachedBgImageDataUrl = "";
      ctx.bgPreviewLoadingName = "";
      ctx.draftSettings.appearance.bg_mode = "default";
      ctx.draftSettings.appearance.bg_image_file = "";
      ctx.draftSettings.appearance.ui_transparency = 18;
      ctx.draftSettings.appearance.bg_overlay_opacity = 35;
      ctx.draftSettings.appearance.reading_protection = true;
      ctx.draftSettings.appearance.allow_full_transparency = false;
      syncCustomizationControls(ctx.draftSettings);
      ctx.previewDraft({ skipPerfTier: true });
    });

    // 自定义全局背景模式切换：四个子面板共享稳定网格轨道，只做透明度/位移交接，
    // 不写入内联高度，避免重开设置时残留旧尺寸或控件错位。
    $("set-bg-mode-pills")?.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-bg-mode]");
      if (!btn || !ctx.draftSettings) return;
      const mode = btn.dataset.bgMode;
      if (!VALID_BG_MODES.has(mode)) return;
      if (ctx.draftSettings.appearance.bg_mode === mode) {
        syncCustomizationControls(ctx.draftSettings);
        return;
      }
      ctx.draftSettings.appearance.bg_mode = mode;
      if (mode === "gradient" && ctx.draftSettings.appearance.gradient_follow_theme !== false) {
        const effTheme = resolveEffectiveTheme(ctx.draftSettings.appearance.theme);
        const themeGrad = THEME_GRADIENT_PRESETS[effTheme] || THEME_GRADIENT_PRESETS.light;
        ctx.draftSettings.appearance.bg_gradient_id = `theme:${effTheme}`;
        ctx.draftSettings.appearance.bg_gradient_start = themeGrad.start;
        ctx.draftSettings.appearance.bg_gradient_end = themeGrad.end;
        ctx.draftSettings.appearance.bg_gradient_angle = themeGrad.angle;
      }
      syncCustomizationControls(ctx.draftSettings, { animateBgMode: true });
      ctx.previewDraft({ skipPerfTier: true });
    });

    $("set-bg-color")?.addEventListener("input", (ev) => {
      if (!ctx.draftSettings) return;
      ctx.draftSettings.appearance.bg_mode = "solid";
      ctx.draftSettings.appearance.bg_color = sanitizeHexColor(ev.target.value) || "#1e222b";
      syncCustomizationControls(ctx.draftSettings);
      ctx.previewDraft({ skipPerfTier: true });
    });

    $("btn-bg-grad-follow-theme")?.addEventListener("click", () => {
      if (!ctx.draftSettings) return;
      const effTheme = resolveEffectiveTheme(ctx.draftSettings.appearance.theme);
      const themeGrad = THEME_GRADIENT_PRESETS[effTheme] || THEME_GRADIENT_PRESETS.light;
      ctx.draftSettings.appearance.bg_mode = "gradient";
      ctx.draftSettings.appearance.gradient_follow_theme = true;
      ctx.draftSettings.appearance.bg_gradient_id = `theme:${effTheme}`;
      ctx.draftSettings.appearance.bg_gradient_start = themeGrad.start;
      ctx.draftSettings.appearance.bg_gradient_end = themeGrad.end;
      ctx.draftSettings.appearance.bg_gradient_angle = themeGrad.angle;
      syncCustomizationControls(ctx.draftSettings);
      ctx.previewDraft({ skipPerfTier: true });
    });

    $("set-bg-grad-presets")?.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-bg-grad-id]");
      if (!btn || !ctx.draftSettings) return;
      const id = btn.dataset.bgGradId;
      ctx.draftSettings.appearance.bg_mode = "gradient";
      ctx.draftSettings.appearance.gradient_follow_theme = false;
      if (id === "custom") {
        ctx.draftSettings.appearance.bg_gradient_id = "custom";
        ctx.draftSettings.appearance.bg_gradient_start =
          sanitizeHexColor(ctx.draftSettings.appearance.bg_gradient_custom_start) || "#1d2b64";
        ctx.draftSettings.appearance.bg_gradient_end =
          sanitizeHexColor(ctx.draftSettings.appearance.bg_gradient_custom_end) || "#f8cdda";
        ctx.draftSettings.appearance.bg_gradient_angle = Math.min(
          360,
          Math.max(0, Number(ctx.draftSettings.appearance.bg_gradient_custom_angle ?? 135))
        );
        syncCustomizationControls(ctx.draftSettings);
        ctx.previewDraft({ skipPerfTier: true });
        return;
      }
      const preset = BG_GRADIENT_PRESETS[id];
      if (!preset) return;
      ctx.draftSettings.appearance.bg_gradient_id = id;
      ctx.draftSettings.appearance.bg_gradient_start = preset.start;
      ctx.draftSettings.appearance.bg_gradient_end = preset.end;
      ctx.draftSettings.appearance.bg_gradient_angle = preset.angle;
      syncCustomizationControls(ctx.draftSettings);
      ctx.previewDraft({ skipPerfTier: true });
    });

    const onGradientCustomChange = () => {
      if (!ctx.draftSettings) return;
      const startHex = sanitizeHexColor($("set-bg-grad-start")?.value) || "#1d2b64";
      const endHex = sanitizeHexColor($("set-bg-grad-end")?.value) || "#f8cdda";
      const angle = Math.min(360, Math.max(0, Number($("set-bg-grad-angle")?.value ?? 135)));
      ctx.draftSettings.appearance.bg_mode = "gradient";
      ctx.draftSettings.appearance.gradient_follow_theme = false;
      ctx.draftSettings.appearance.bg_gradient_id = "custom";
      ctx.draftSettings.appearance.bg_gradient_start = startHex;
      ctx.draftSettings.appearance.bg_gradient_end = endHex;
      ctx.draftSettings.appearance.bg_gradient_angle = angle;
      ctx.draftSettings.appearance.bg_gradient_custom_start = startHex;
      ctx.draftSettings.appearance.bg_gradient_custom_end = endHex;
      ctx.draftSettings.appearance.bg_gradient_custom_angle = angle;
      syncCustomizationControls(ctx.draftSettings);
      ctx.previewDraft({ skipPerfTier: true });
    };
    $("set-bg-grad-start")?.addEventListener("input", onGradientCustomChange);
    $("set-bg-grad-end")?.addEventListener("input", onGradientCustomChange);
    $("set-bg-grad-angle")?.addEventListener("input", onGradientCustomChange);

    $("btn-bg-grad-swap")?.addEventListener("click", () => {
      if (!ctx.draftSettings) return;
      const oldStart = sanitizeHexColor($("set-bg-grad-start")?.value) || "#1d2b64";
      const oldEnd = sanitizeHexColor($("set-bg-grad-end")?.value) || "#f8cdda";
      const angle = Math.min(360, Math.max(0, Number($("set-bg-grad-angle")?.value ?? 135)));
      ctx.draftSettings.appearance.bg_mode = "gradient";
      ctx.draftSettings.appearance.gradient_follow_theme = false;
      ctx.draftSettings.appearance.bg_gradient_id = "custom";
      ctx.draftSettings.appearance.bg_gradient_start = oldEnd;
      ctx.draftSettings.appearance.bg_gradient_end = oldStart;
      ctx.draftSettings.appearance.bg_gradient_angle = angle;
      ctx.draftSettings.appearance.bg_gradient_custom_start = oldEnd;
      ctx.draftSettings.appearance.bg_gradient_custom_end = oldStart;
      ctx.draftSettings.appearance.bg_gradient_custom_angle = angle;
      syncCustomizationControls(ctx.draftSettings);
      ctx.previewDraft({ skipPerfTier: true });
    });

    $("btn-bg-pick-image")?.addEventListener("click", async () => {
      if (!ctx.draftSettings) return;
      try {
        const updated = await api.pickAndSaveBackgroundImage();
        if (!updated) return;
        ctx.bgPreviewLoadSeq += 1;
        ctx.cachedBgImageName = "";
        ctx.cachedBgImageDataUrl = "";
        ctx.bgPreviewLoadingName = "";
        ctx.draftSettings.appearance.bg_mode = updated.appearance?.bg_mode || "image";
        ctx.draftSettings.appearance.bg_image_file = updated.appearance?.bg_image_file || "";
        if (appState.settings?.appearance) {
          appState.settings.appearance.bg_mode = ctx.draftSettings.appearance.bg_mode;
          appState.settings.appearance.bg_image_file = ctx.draftSettings.appearance.bg_image_file;
        }
        if (ctx.backupSettings?.appearance) {
          ctx.backupSettings.appearance.bg_mode = ctx.draftSettings.appearance.bg_mode;
          ctx.backupSettings.appearance.bg_image_file = ctx.draftSettings.appearance.bg_image_file;
        }
        syncCustomizationControls(ctx.draftSettings);
        ctx.previewDraft({ skipPerfTier: true });
        if (ctx.onStatusCallback) ctx.onStatusCallback("本地背景图片已加载");
      } catch (err) {
        const msg = typeof err === "string" ? err : err?.message || "加载图片失败";
        if (ctx.onToastCallback) ctx.onToastCallback(msg, "error");
      }
    });

    $("btn-bg-clear-image")?.addEventListener("click", async () => {
      if (!ctx.draftSettings) return;
      try {
        const updated = await api.clearCustomBackgroundImage();
        ctx.bgPreviewLoadSeq += 1;
        ctx.cachedBgImageName = "";
        ctx.cachedBgImageDataUrl = "";
        ctx.bgPreviewLoadingName = "";
        ctx.draftSettings.appearance.bg_mode = updated.appearance?.bg_mode || "default";
        ctx.draftSettings.appearance.bg_image_file = "";
        if (appState.settings?.appearance) {
          appState.settings.appearance.bg_mode = ctx.draftSettings.appearance.bg_mode;
          appState.settings.appearance.bg_image_file = "";
        }
        if (ctx.backupSettings?.appearance) {
          ctx.backupSettings.appearance.bg_mode = ctx.draftSettings.appearance.bg_mode;
          ctx.backupSettings.appearance.bg_image_file = "";
        }
        syncCustomizationControls(ctx.draftSettings);
        ctx.previewDraft({ skipPerfTier: true });
      } catch (err) {
        const msg = typeof err === "string" ? err : err?.message || "清除背景图片失败";
        if (ctx.onToastCallback) ctx.onToastCallback(msg, "error");
      }
    });

    $("set-bg-overlay-opacity")?.addEventListener("input", (ev) => {
      if (!ctx.draftSettings) return;
      const overlayPct = Math.min(80, Math.max(0, Number(ev.target.value ?? 35)));
      ctx.draftSettings.appearance.bg_overlay_opacity = overlayPct;
      if ($("set-bg-overlay-val")) $("set-bg-overlay-val").textContent = `${overlayPct}%`;
      syncRangeFill(ev.target);
      ctx.previewDraft({ skipPerfTier: true });
    });

    $("set-ui-transparency")?.addEventListener("input", (ev) => {
      if (!ctx.draftSettings) return;
      const transPct = Math.min(100, Math.max(0, Number(ev.target.value ?? 18)));
      ctx.draftSettings.appearance.ui_transparency = transPct;
      if ($("set-ui-transparency-val")) $("set-ui-transparency-val").textContent = `${transPct}%`;
      syncRangeFill(ev.target);
      ctx.previewDraft({ skipPerfTier: true });
    });

    $("set-reading-protection")?.addEventListener("change", (ev) => {
      if (!ctx.draftSettings) return;
      ctx.draftSettings.appearance.reading_protection = ev.target.checked;
      syncCustomizationControls(ctx.draftSettings);
      ctx.previewDraft({ skipPerfTier: true });
    });

    // 精选字体与自定义字体输入
    $("set-ui-font-select")?.addEventListener("change", (ev) => {
      if (!ctx.draftSettings) return;
      const val = ev.target.value;
      if (val === "__custom__") {
        $("set-ui-font-custom")?.classList.remove("hidden");
        $("set-ui-font-custom")?.focus();
        return;
      }
      $("set-ui-font-custom")?.classList.add("hidden");
      ctx.draftSettings.appearance.ui_font_family = sanitizeFontName(val);
      syncCustomizationControls(ctx.draftSettings);
      ctx.previewDraft({ skipPerfTier: true });
    });
    $("set-ui-font-custom")?.addEventListener("input", (ev) => {
      if (!ctx.draftSettings) return;
      ctx.draftSettings.appearance.ui_font_family = sanitizeFontName(ev.target.value);
      ctx.previewDraft({ skipPerfTier: true });
    });
    $("set-terminal-font-select")?.addEventListener("change", (ev) => {
      if (!ctx.draftSettings) return;
      const val = ev.target.value;
      if (val === "__custom__") {
        $("set-terminal-font-custom")?.classList.remove("hidden");
        $("set-terminal-font-custom")?.focus();
        return;
      }
      $("set-terminal-font-custom")?.classList.add("hidden");
      ctx.draftSettings.appearance.terminal_font_family = sanitizeFontName(val);
      syncCustomizationControls(ctx.draftSettings);
      ctx.previewDraft({ skipPerfTier: true });
    });
    $("set-terminal-font-custom")?.addEventListener("input", (ev) => {
      if (!ctx.draftSettings) return;
      ctx.draftSettings.appearance.terminal_font_family = sanitizeFontName(ev.target.value);
      ctx.previewDraft({ skipPerfTier: true });
    });

    // 恢复默认字体
    $("btn-reset-custom-colors")?.addEventListener("click", () => {
      if (!ctx.draftSettings) return;
      ctx.draftSettings.appearance.ui_font_family = "";
      ctx.draftSettings.appearance.terminal_font_family = "";
      bindControlValues(ctx.draftSettings);
      ctx.previewDraft({ skipPerfTier: true });
    });

    // 恢复全部外观默认（外观分组独立重置，不动查询/安全/学习配置）
    $("btn-reset-appearance-only")?.addEventListener("click", () => {
      if (!ctx.draftSettings) return;
      const keepScale = ctx.draftSettings.appearance.ui_scale || 100;
      const keepWin = {
        window_width: ctx.draftSettings.appearance.window_width,
        window_height: ctx.draftSettings.appearance.window_height,
        window_x: ctx.draftSettings.appearance.window_x,
        window_y: ctx.draftSettings.appearance.window_y,
        sidebar_width: ctx.draftSettings.appearance.sidebar_width,
        editor_height_ratio: ctx.draftSettings.appearance.editor_height_ratio,
        close_action: ctx.draftSettings.appearance.close_action,
        remember_layout: ctx.draftSettings.appearance.remember_layout,
      };
      ctx.draftSettings.appearance = {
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
      setEyeCarePrevTheme(null);
      bindControlValues(ctx.draftSettings);
      ctx.previewDraft({ skipPerfTier: false });
      if (ctx.onStatusCallback) ctx.onStatusCallback("已将外观恢复为出厂默认预览");
    });

    // SQL 输入与结果区独立视觉强化
    $("set-terminal-font-size")?.addEventListener("input", (ev) => {
      if (!ctx.draftSettings) return;
      ctx.draftSettings.appearance.terminal_font_size = Math.min(28, Math.max(11, Number(ev.target.value) || 14));
      syncCustomizationControls(ctx.draftSettings);
      ctx.previewDraft({ skipPerfTier: true });
    });
    $("set-terminal-weight")?.addEventListener("change", (ev) => {
      if (!ctx.draftSettings) return;
      ctx.draftSettings.appearance.terminal_font_weight = ev.target.value === "bold" ? "bold" : "normal";
      syncCustomizationControls(ctx.draftSettings);
      ctx.previewDraft({ skipPerfTier: true });
    });
    $("set-terminal-text-color")?.addEventListener("input", (ev) => {
      if (!ctx.draftSettings) return;
      ctx.draftSettings.appearance.terminal_text_color = sanitizeHexColor(ev.target.value);
      syncCustomizationControls(ctx.draftSettings);
      ctx.previewDraft({ skipPerfTier: true });
    });
    $("btn-reset-terminal-color")?.addEventListener("click", () => {
      if (!ctx.draftSettings) return;
      ctx.draftSettings.appearance.terminal_text_color = "";
      syncCustomizationControls(ctx.draftSettings);
      ctx.previewDraft({ skipPerfTier: true });
    });
    $("set-terminal-effect-grid")?.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-terminal-effect]");
      if (!btn || !ctx.draftSettings) return;
      const eff = btn.dataset.terminalEffect;
      if (!VALID_TERMINAL_EFFECTS.has(eff)) return;
      ctx.draftSettings.appearance.terminal_effect = eff;
      syncCustomizationControls(ctx.draftSettings);
      ctx.previewDraft({ skipPerfTier: true });
    });
    $("set-scale").addEventListener("input", (ev) => {
      const v = Number(ev.target.value) || 100;
      ctx.draftSettings.appearance.ui_scale = v;
      $("set-scale-label").textContent = `${v}%`;
      ctx.previewDraft();
    });
    $("set-font-size").addEventListener("input", (ev) => {
      const v = Math.min(EDITOR_FONT_MAX, Math.max(EDITOR_FONT_MIN, Number(ev.target.value) || EDITOR_FONT_DEFAULT));
      ctx.draftSettings.appearance.editor_font_size = v;
      if ($("set-font-size-val")) $("set-font-size-val").textContent = `${v}px`;
      syncRangeFill(ev.target);
      ctx.previewDraft();
    });
    $("set-font-size").addEventListener("dblclick", () => {
      if (!ctx.draftSettings) return;
      ctx.draftSettings.appearance.editor_font_size = EDITOR_FONT_DEFAULT;
      $("set-font-size").value = String(EDITOR_FONT_DEFAULT);
      if ($("set-font-size-val")) $("set-font-size-val").textContent = `${EDITOR_FONT_DEFAULT}px`;
      syncRangeFill($("set-font-size"));
      ctx.previewDraft();
    });
    $("set-scale").addEventListener("dblclick", () => {
      if (!ctx.draftSettings) return;
      ctx.draftSettings.appearance.ui_scale = 100;
      $("set-scale").value = "100";
      $("set-scale-label").textContent = "100%";
      syncRangeFill($("set-scale"));
      ctx.previewDraft();
    });
    $("set-dock-idle-fade")?.addEventListener("change", (ev) => {
      if (!ctx.draftSettings) return;
      ctx.draftSettings.appearance.dock_idle_fade = ev.target.checked;
      ctx.previewDraft({ skipPerfTier: true });
    });
    $("set-remember-layout").addEventListener("change", (ev) => {
      ctx.draftSettings.appearance.remember_layout = ev.target.checked;
    });
    $("set-close-action")?.addEventListener("change", (ev) => {
      ctx.draftSettings.appearance.close_action = ev.target.value;
    });

    $("set-max-rows").addEventListener("input", (ev) => {
      ctx.draftSettings.editor.max_rows = Math.min(2000, Math.max(100, Number(ev.target.value) || 500));
    });
    $("set-tab-completion").addEventListener("change", (ev) => {
      ctx.draftSettings.editor.tab_completion = ev.target.checked;
      ctx.previewDraft();
    });
    $("set-smart-completion-habits")?.addEventListener("change", (ev) => {
      ctx.draftSettings.editor.smart_completion_habits = ev.target.checked;
      if (!ev.target.checked) {
        updateCompletionHabits(null, false);
      } else {
        api
          .getCompletionHabits()
          .then((snap) => updateCompletionHabits(snap, true))
          .catch(() => updateCompletionHabits(null, true));
      }
      ctx.previewDraft({ skipPerfTier: true });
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
        updateCompletionHabits(null, ctx.draftSettings?.editor?.smart_completion_habits !== false);
        if (fb) {
          fb.textContent = "已清空补全习惯记录，已恢复默认推荐排序。";
          fb.classList.remove("hidden");
        }
        if (ctx.onStatusCallback) ctx.onStatusCallback("已清空补全习惯记录");
        if (ctx.onToastCallback) ctx.onToastCallback("已清空补全习惯记录", "success");
      } catch (err) {
        if (ctx.onToastCallback) ctx.onToastCallback(String(err), "error");
      }
    });
    $("set-tab-size").addEventListener("change", (ev) => {
      ctx.draftSettings.editor.tab_size = Number(ev.target.value) === 2 ? 2 : 4;
      ctx.previewDraft();
    });
    $("set-auto-history").addEventListener("change", (ev) => {
      ctx.draftSettings.editor.auto_save_history = ev.target.checked;
    });

    $("set-red-mode").addEventListener("change", (ev) => {
      ctx.draftSettings.safety.red_db_default_mode = ev.target.value;
    });
    $("set-green-mode").addEventListener("change", (ev) => {
      ctx.draftSettings.safety.green_db_default_mode = ev.target.value;
    });
    $("set-confirm-danger").addEventListener("change", (ev) => {
      ctx.draftSettings.safety.confirm_dangerous_sql = ev.target.checked;
    });
    $("set-static-precheck").addEventListener("change", (ev) => {
      ctx.draftSettings.safety.enable_static_precheck = ev.target.checked;
    });
    $("set-auto-reconnect")?.addEventListener("change", (ev) => {
      ctx.draftSettings.connection = ctx.draftSettings.connection || {};
      ctx.draftSettings.connection.auto_reconnect_last = ev.target.checked;
    });

    const persistMysqlCliPathImmediate = async (rawPath) => {
      const cleaned = String(rawPath || "").trim();
      if (ctx.draftSettings) {
        ctx.draftSettings.connection = ctx.draftSettings.connection || {};
        ctx.draftSettings.connection.mysql_cli_path = cleaned;
      }
      if (!appState.settings) return;
      const toSave = cloneObj(appState.settings);
      toSave.connection = toSave.connection || {};
      toSave.connection.mysql_cli_path = cleaned;
      try {
        const saved = await api.updateSettings(toSave);
        appState.settings = cloneObj(saved);
        if (ctx.backupSettings?.connection) {
          ctx.backupSettings.connection.mysql_cli_path = saved.connection?.mysql_cli_path || "";
        }
        if (ctx.draftSettings?.connection) {
          ctx.draftSettings.connection.mysql_cli_path = saved.connection?.mysql_cli_path || "";
        }
        if ($("set-mysql-cli-path")) {
          $("set-mysql-cli-path").value = saved.connection?.mysql_cli_path || "";
        }
      } catch (e) {
        if (ctx.onToastCallback) ctx.onToastCallback(`保存 mysql 路径失败：${String(e)}`, "warn");
      }
    };

    const runMysqlCliDetection = async (customPath = null) => {
      const statusEl = $("set-mysql-cli-status");
      if (statusEl) {
        statusEl.textContent = navigator.userAgent.includes("Windows")
          ? "正在检测 mysql.exe 路径与版本…"
          : "正在检测 mysql 客户端路径与版本…";
        statusEl.className = "setting-micro-tip";
      }
      try {
        const res = await api.detectMysqlCli(customPath);
        updateMysqlCliStatusUi(res);
      } catch (e) {
        if (statusEl) {
          statusEl.textContent = `检测失败：${String(e)}`;
          statusEl.className = "setting-micro-tip is-warn";
        }
      }
    };

    $("set-mysql-cli-path")?.addEventListener("input", (ev) => {
      if (!ctx.draftSettings) return;
      ctx.draftSettings.connection = ctx.draftSettings.connection || {};
      ctx.draftSettings.connection.mysql_cli_path = ev.target.value.trim();
    });

    $("set-mysql-cli-path")?.addEventListener("change", async (ev) => {
      const val = ev.target.value.trim();
      await persistMysqlCliPathImmediate(val);
      await runMysqlCliDetection(val || null);
    });

    $("btn-browse-mysql-cli")?.addEventListener("click", async () => {
      const isWin = navigator.userAgent.includes("Windows");
      const exts = isWin ? ["exe"] : [];
      const picked = await api
        .pickLocalFile(
          isWin ? "选择 MySQL 命令行客户端 (mysql.exe)" : "选择 MySQL 命令行客户端 (mysql / mariadb)",
          "可执行文件",
          exts
        )
        .catch(() => null);
      if (!picked) return;
      if ($("set-mysql-cli-path")) $("set-mysql-cli-path").value = picked;
      await persistMysqlCliPathImmediate(picked);
      await runMysqlCliDetection(picked);
    });

    $("btn-detect-mysql-cli")?.addEventListener("click", async () => {
      const val = $("set-mysql-cli-path")?.value.trim() || "";
      if (ctx.backupSettings?.connection && val !== (ctx.backupSettings.connection.mysql_cli_path || "")) {
        await persistMysqlCliPathImmediate(val);
      }
      await runMysqlCliDetection(val || null);
    });
    $("set-allow-local-infile")?.addEventListener("change", (ev) => {
      if (!ctx.draftSettings) return;
      ctx.draftSettings.connection = ctx.draftSettings.connection || {};
      ctx.draftSettings.connection.allow_local_infile = ev.target.checked;
    });

    $("set-summary-exit").addEventListener("change", (ev) => {
      ctx.draftSettings.learning.show_summary_on_exit = ev.target.checked;
    });
    $("set-summary-threshold").addEventListener("input", (ev) => {
      ctx.draftSettings.learning.summary_threshold = Math.max(1, Number(ev.target.value) || 5);
    });
    $("set-shortcut-tooltips").addEventListener("change", (ev) => {
      ctx.draftSettings.learning.show_shortcut_tooltips = ev.target.checked;
      ctx.previewDraft();
    });
    $("set-auto-check-update")?.addEventListener("change", (ev) => {
      ctx.draftSettings.update = ctx.draftSettings.update || {};
      ctx.draftSettings.update.auto_check_update = ev.target.checked;
    });
    const persistGithubMirrorImmediate = async (rawVal) => {
      const cleaned = String(rawVal || "").trim();
      if (ctx.draftSettings) {
        ctx.draftSettings.update = ctx.draftSettings.update || {};
        ctx.draftSettings.update.github_mirror_url = cleaned;
      }
      if (!appState.settings) return;
      const toSave = cloneObj(appState.settings);
      toSave.update = toSave.update || {};
      toSave.update.github_mirror_url = cleaned;
      try {
        const saved = await api.updateSettings(toSave);
        appState.settings = cloneObj(saved);
        if (ctx.backupSettings?.update) {
          ctx.backupSettings.update.github_mirror_url = saved.update?.github_mirror_url || "";
        }
        if (ctx.draftSettings?.update) {
          ctx.draftSettings.update.github_mirror_url = saved.update?.github_mirror_url || "";
        }
        if ($("set-github-mirror-url")) {
          $("set-github-mirror-url").value = saved.update?.github_mirror_url || "";
        }
      } catch (e) {
        if (ctx.onToastCallback) ctx.onToastCallback(`保存更新镜像失败：${String(e)}`, "warn");
      }
    };
    $("set-github-mirror-url")?.addEventListener("input", (ev) => {
      if (!ctx.draftSettings) return;
      ctx.draftSettings.update = ctx.draftSettings.update || {};
      ctx.draftSettings.update.github_mirror_url = ev.target.value.trim();
    });
    $("set-github-mirror-url")?.addEventListener("change", async (ev) => {
      await persistGithubMirrorImmediate(ev.target.value);
    });
    $("btn-reread-onboarding")?.addEventListener("click", () => {
      if (ctx.backupSettings) {
        applyVisualSettings(ctx.backupSettings);
      }
      $("dlg-settings").close();
      if (ctx.onOpenOnboardingCallback) ctx.onOpenOnboardingCallback(0);
    });
    $("btn-about-feedback")?.addEventListener("click", () => {
      if (ctx.backupSettings) {
        applyVisualSettings(ctx.backupSettings);
      }
      $("dlg-settings").close();
      if (ctx.onOpenFeedbackCallback) ctx.onOpenFeedbackCallback({ type: "bug" });
    });
    $("btn-about-repo")?.addEventListener("click", () => {
      api.openExternalUrl("https://github.com/HuJunRong1210/CueSQL").catch(() => {});
    });

    initStoragePanel({
      onNotify: (msg, kind = "info") => {
        if (ctx.onStatusCallback) ctx.onStatusCallback(msg);
        if (ctx.onToastCallback) ctx.onToastCallback(msg, kind);
      },
      onSettingsSynced: (saved) => {
        appState.settings = cloneObj(saved);
        ctx.backupSettings = cloneObj(saved);
        ctx.draftSettings = cloneObj(saved);
        bindControlValues(ctx.draftSettings);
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
        if (ctx.onStatusCallback) {
          ctx.onStatusCallback("请再次点击「确认恢复默认？」以重置全部设置（4 秒后自动取消）");
        }
        if (resetConfirmTimer) clearTimeout(resetConfirmTimer);
        resetConfirmTimer = setTimeout(() => {
          resetResetConfirmState();
        }, 4500);
        return;
      }

      resetResetConfirmState();
      ctx.cachedBgImageName = "";
      ctx.cachedBgImageDataUrl = "";
      const reset = await api.resetDefaultSettings();
      appState.settings = cloneObj(reset);
      ctx.backupSettings = cloneObj(reset);
      ctx.draftSettings = cloneObj(reset);
      bindControlValues(ctx.draftSettings);
      runViewTransition(() => applyVisualSettings(reset), { anchorEl: btn });
      refreshStorageOverview();
      const fb = $("set-storage-feedback");
      if (fb) {
        fb.textContent = "已恢复全部默认设置并保存至 data/settings.json。";
        fb.classList.remove("hidden");
      }
      if (ctx.onStatusCallback) ctx.onStatusCallback("已恢复默认设置");
    };
    $("btn-settings-reset").addEventListener("click", handleReset);

    const hasUnsavedSettingsChanges = () => {
      if (!ctx.draftSettings || !ctx.backupSettings) return false;
      return JSON.stringify(ctx.draftSettings) !== JSON.stringify(ctx.backupSettings);
    };

    const closeSettingsWithMotion = () => {
      resetResetConfirmState();
      ctx.lastBgModeThumbX = null;
      const dlg = $("dlg-settings");
      if (dlg?.open) dlg.close();
    };

    const saveAndCloseSettings = async () => {
      resetResetConfirmState();
      const saved = await api.updateSettings(ctx.draftSettings);
      appState.settings = cloneObj(saved);
      ctx.backupSettings = cloneObj(saved);
      ctx.draftSettings = cloneObj(saved);
      applyVisualSettings(saved);
      closeSettingsWithMotion();
      if (ctx.onStatusCallback) ctx.onStatusCallback("设置已保存并实时生效");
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
        if (ctx.backupSettings) applyVisualSettings(ctx.backupSettings);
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
      if (ctx.backupSettings) {
        runViewTransition(() => applyVisualSettings(ctx.backupSettings));
      }
      closeSettingsWithMotion();
    });
    $("btn-unsaved-save")?.addEventListener("click", async () => {
      $("dlg-settings-unsaved")?.close();
      await saveAndCloseSettings();
    });
  }

  return {
    bindControlValues,
    switchSection,
    resetResetConfirmState,
    syncBgModeSegThumb,
    ensureSettingsHydrated,
  };
}
