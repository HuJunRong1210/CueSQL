import { api } from "./api.js";
import { appState } from "./state.js";
import { animateModalHeight } from "./motion.js";

const $ = (id) => document.getElementById(id);

export const RELEASES_PAGE_URL = "https://github.com/HuJunRong1210/CueSQL/releases";

let initialized = false;
let currentVersion = "3.3.1";
let latestUpdateInfo = null;
let downloadPhase = "idle"; // idle | downloading | ready | error
let progressUnlisten = null;
let callbacks = {
  onStatus: null,
  onToast: null,
  onBeforeRestart: null,
};

function notifyStatus(msg) {
  if (callbacks.onStatus) callbacks.onStatus(msg);
}

function notifyToast(msg, kind = "info") {
  if (callbacks.onToast) callbacks.onToast(msg, kind);
}

function formatMegabytes(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "未知";
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function stripInlineMarkdown(text) {
  return String(text || "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}

function appendInlineFormatted(parent, text) {
  const tokens = String(text || "").split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  for (const token of tokens) {
    if (!token) continue;
    if (token.startsWith("**") && token.endsWith("**") && token.length > 4) {
      const strong = document.createElement("strong");
      strong.textContent = token.slice(2, -2);
      parent.appendChild(strong);
    } else if (token.startsWith("`") && token.endsWith("`") && token.length > 2) {
      const code = document.createElement("code");
      code.className = "update-inline-code";
      code.textContent = token.slice(1, -1);
      parent.appendChild(code);
    } else {
      parent.appendChild(document.createTextNode(token));
    }
  }
}

function extractPreviewHighlights(notes, maxCount = 3) {
  const lines = String(notes || "").split(/\r?\n/);
  const items = [];
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (/^#{1,6}\s+/.test(trimmed)) continue;
    const bulletMatch = trimmed.match(/^(?:[-*•]|\d+[.)])\s+(.+)$/);
    const clean = stripInlineMarkdown(bulletMatch ? bulletMatch[1] : trimmed);
    if (!clean) continue;
    items.push(clean);
    if (items.length >= maxCount) break;
  }
  if (items.length === 0) {
    items.push("包含体验优化与问题修复，建议升级至最新版本。");
  }
  return items;
}

function renderReleaseNotes(container, notes) {
  if (!container) return;
  container.replaceChildren();

  const text = String(notes || "").trim();
  if (!text) {
    const emptyP = document.createElement("p");
    emptyP.className = "update-note-empty";
    emptyP.textContent = "本次更新包含性能优化与稳定性提升，推荐升级至最新版本。";
    container.appendChild(emptyP);
    return;
  }

  let currentList = null;
  const flushList = () => {
    currentList = null;
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flushList();
      continue;
    }

    const headingMatch = trimmed.match(/^#{1,4}\s+(.+)$/);
    if (headingMatch) {
      flushList();
      const h4 = document.createElement("h4");
      h4.className = "update-note-heading";
      appendInlineFormatted(h4, headingMatch[1]);
      container.appendChild(h4);
      continue;
    }

    const listMatch = trimmed.match(/^(?:[-*•]|\d+[.)])\s+(.+)$/);
    if (listMatch) {
      if (!currentList) {
        currentList = document.createElement("ul");
        currentList.className = "update-note-list";
        container.appendChild(currentList);
      }
      const li = document.createElement("li");
      appendInlineFormatted(li, listMatch[1]);
      currentList.appendChild(li);
      continue;
    }

    flushList();
    const p = document.createElement("p");
    p.className = "update-note-p";
    appendInlineFormatted(p, trimmed);
    container.appendChild(p);
  }
}

function setUpdateIndicatorsVisible(visible, versionText = "") {
  $("btn-more-update-dot")?.classList.toggle("hidden", !visible);
  $("dock-more-update-dot")?.classList.toggle("hidden", !visible);
  $("more-menu-update-dot")?.classList.toggle("hidden", !visible);
  const pill = $("status-update-pill");
  if (pill) {
    pill.classList.toggle("hidden", !visible);
    if (visible && versionText) {
      pill.textContent = `有新版本 v${versionText}`;
    }
  }
}

export function hideUpdatePushCard() {
  $("update-push-card")?.classList.add("hidden");
}

function showUpdatePushCard(info) {
  if (!info?.has_update || !info?.latest_version) return;
  const card = $("update-push-card");
  if (!card) return;

  const titleEl = $("update-card-title");
  if (titleEl) {
    titleEl.textContent = `发现新版本 v${info.latest_version}`;
  }

  const listEl = $("update-card-highlights");
  if (listEl) {
    listEl.replaceChildren();
    for (const item of extractPreviewHighlights(info.release_notes, 3)) {
      const li = document.createElement("li");
      li.textContent = item;
      listEl.appendChild(li);
    }
  }

  card.classList.remove("hidden");
}

function setSettingsUpdateStatus(text, state = "info", showFallback = false) {
  const el = $("about-update-status");
  if (!el) return;
  if (!text) {
    el.classList.add("hidden");
    el.textContent = "";
    $("about-update-fallback")?.classList.add("hidden");
    return;
  }
  el.textContent = text;
  el.classList.remove("hidden", "error", "success");
  if (state === "error") el.classList.add("error");
  if (state === "success") el.classList.add("success");
  $("about-update-fallback")?.classList.toggle("hidden", !showFallback);
}

function setSettingsCheckBusy(busy) {
  const btn = $("btn-about-check-update");
  if (!btn) return;
  btn.disabled = busy;
  btn.textContent = busy ? "正在检查更新…" : "检查更新";
}

function syncDialogActionState() {
  const actionBtn = $("btn-update-action");
  const progWrap = $("update-progress-wrap");
  const progLabel = $("update-progress-label");
  const progFill = $("update-progress-fill");
  const progPct = $("update-progress-percent");
  const progBytes = $("update-progress-bytes");
  const errBox = $("update-error-box");
  if (!actionBtn) return;

  const dlg = $("dlg-update");
  const applyState = () => {
    if (downloadPhase === "downloading") {
      actionBtn.disabled = true;
      actionBtn.textContent = "正在下载并校验…";
      progWrap?.classList.remove("hidden");
      errBox?.classList.add("hidden");
    } else if (downloadPhase === "ready") {
      actionBtn.disabled = false;
      actionBtn.textContent = "立即重启完成更新";
      progWrap?.classList.remove("hidden");
      if (progFill) progFill.style.transform = "scaleX(1)";
      if (progPct) progPct.textContent = "100%";
      if (progLabel) progLabel.textContent = "安装包已就绪，点击重启即可安装";
      errBox?.classList.add("hidden");
    } else if (downloadPhase === "error") {
      actionBtn.disabled = false;
      actionBtn.textContent = "重新下载并更新";
    } else {
      actionBtn.disabled = false;
      actionBtn.textContent = "立即下载并更新";
      progWrap?.classList.add("hidden");
      if (progFill) progFill.style.transform = "scaleX(0)";
      if (progPct) progPct.textContent = "0%";
      if (progBytes) progBytes.textContent = "";
      if (progLabel) progLabel.textContent = "正在准备下载…";
      errBox?.classList.add("hidden");
    }
  };
  animateModalHeight(dlg, applyState);
}

export function openUpdateDialog(info = latestUpdateInfo) {
  if (!info?.has_update || !info?.latest_version) return;
  hideUpdatePushCard();

  const curVer = info.current_version || currentVersion;
  $("update-ver-current").textContent = `v${curVer}`;
  $("update-ver-latest").textContent = `v${info.latest_version}`;
  $("update-pub-date").textContent = info.pub_date
    ? `发布日期：${info.pub_date}`
    : "发布渠道：GitHub Releases";

  const errBox = $("update-error-box");
  if (errBox && downloadPhase !== "error") {
    errBox.textContent = "";
    errBox.classList.add("hidden");
  }
  renderReleaseNotes($("update-notes-body"), info.release_notes);
  syncDialogActionState();

  const dlg = $("dlg-update");
  if (dlg && !dlg.open) {
    dlg.showModal();
  }
}

function openUpdateFallbackDialog(errText) {
  hideUpdatePushCard();
  downloadPhase = "idle";
  $("update-ver-current").textContent = `v${currentVersion}`;
  $("update-ver-latest").textContent = "待手动获取";
  $("update-pub-date").textContent = "手动覆盖更新通道";

  const notesBox = $("update-notes-body");
  if (notesBox) {
    notesBox.replaceChildren();
    const p = document.createElement("p");
    p.className = "update-note-p";
    p.textContent =
      "当前网络环境直连在线更新受限。您可以直接点击下方「前往发布页手动下载」打开 GitHub Releases 下载最新安装包，覆盖安装时原有连接配置与 data/ 数据将完整保留。";
    notesBox.appendChild(p);
  }

  $("update-progress-wrap")?.classList.add("hidden");
  const errBox = $("update-error-box");
  if (errBox) {
    errBox.textContent = errText;
    errBox.classList.remove("hidden");
  }
  const actionBtn = $("btn-update-action");
  if (actionBtn) {
    actionBtn.disabled = false;
    actionBtn.textContent = "重新检查更新";
  }

  const dlg = $("dlg-update");
  if (dlg && !dlg.open) {
    dlg.showModal();
  }
}

async function handleDownloadOrRestart() {
  if (downloadPhase === "ready") {
    const performRestart = async () => {
      await api.restartApp();
    };
    if (callbacks.onBeforeRestart) {
      await callbacks.onBeforeRestart(performRestart);
    } else {
      await performRestart();
    }
    return;
  }

  if (downloadPhase === "downloading") return;
  downloadPhase = "downloading";
  const errBox = $("update-error-box");
  if (errBox) {
    errBox.textContent = "";
    errBox.classList.add("hidden");
  }
  const progLabel = $("update-progress-label");
  const progFill = $("update-progress-fill");
  const progPct = $("update-progress-percent");
  const progBytes = $("update-progress-bytes");
  if (progLabel) progLabel.textContent = "正在连接 GitHub Releases 下载更新…";
  if (progFill) progFill.style.transform = "scaleX(0)";
  if (progPct) progPct.textContent = "0%";
  if (progBytes) progBytes.textContent = "";
  syncDialogActionState();

  if (progressUnlisten) {
    progressUnlisten();
    progressUnlisten = null;
  }
  try {
    progressUnlisten = await api.onUpdateProgress((payload) => {
      const pct = Math.min(100, Math.max(0, Math.round(Number(payload?.percent || 0))));
      if (progFill) progFill.style.transform = `scaleX(${pct / 100})`;
      if (progPct) progPct.textContent = `${pct}%`;
      if (progBytes) {
        const dl = formatMegabytes(payload?.downloaded);
        const total = payload?.total ? formatMegabytes(payload.total) : "未知大小";
        progBytes.textContent = `${dl} / ${total}`;
      }
      if (progLabel) {
        const chTip = payload?.channel ? `（${payload.channel}）` : "";
        progLabel.textContent = pct >= 100 ? "正在校验安装包完整性…" : `正在下载安装包${chTip}…`;
      }
    });

    const installRes = await api.downloadAndInstallUpdate();
    downloadPhase = "ready";
    syncDialogActionState();
    const chLabel = installRes?.channel ? `（通道：${installRes.channel}）` : "";
    notifyStatus(`CueSQL v${latestUpdateInfo?.latest_version || ""} 已就绪${chLabel}，点击重启即可完成更新`);
  } catch (err) {
    downloadPhase = "error";
    animateModalHeight($("dlg-update"), () => {
      syncDialogActionState();
      if (errBox) {
        errBox.textContent = String(err);
        errBox.classList.remove("hidden");
      }
    });
  } finally {
    if (progressUnlisten) {
      progressUnlisten();
      progressUnlisten = null;
    }
  }
}

export async function refreshAppVersionLabel() {
  try {
    const v = await api.getAppVersion();
    if (v) {
      currentVersion = String(v).trim();
      const label = $("about-version-label");
      if (label) label.textContent = `v${currentVersion}`;
    }
  } catch {
    // 忽略非 Tauri 预览环境异常
  }
}

export async function checkForUpdatesInteractive({ fromSettings = false } = {}) {
  if (fromSettings) {
    setSettingsCheckBusy(true);
    setSettingsUpdateStatus("正在检查 GitHub Releases 最新版本…", "info");
  } else {
    notifyStatus("正在检查软件更新…");
  }

  try {
    const res = await api.checkForUpdate();
    if (res?.current_version) {
      currentVersion = res.current_version;
      const label = $("about-version-label");
      if (label) label.textContent = `v${currentVersion}`;
    }

    if (res?.has_update && res?.latest_version) {
      const sameReady =
        downloadPhase === "ready" && latestUpdateInfo?.latest_version === res.latest_version;
      if (!sameReady && downloadPhase !== "downloading") {
        downloadPhase = "idle";
      }
      latestUpdateInfo = res;
      setUpdateIndicatorsVisible(true, res.latest_version);
      const chSuffix = res.channel ? `（通道：${res.channel}）` : "";
      if (fromSettings) {
        setSettingsUpdateStatus(`发现新版本 v${res.latest_version}${chSuffix}，已打开更新详情。`, "success", false);
      }
      notifyStatus(`发现新版本 v${res.latest_version}${chSuffix}`);
      openUpdateDialog(res);
    } else {
      setUpdateIndicatorsVisible(false);
      hideUpdatePushCard();
      const chSuffix = res?.channel ? `（通道：${res.channel}）` : "";
      const msg = `当前已是最新版本 v${res?.current_version || currentVersion}${chSuffix}`;
      if (fromSettings) {
        setSettingsUpdateStatus(msg, "success", false);
      } else {
        notifyToast(msg, "info");
      }
      notifyStatus(msg);
    }
  } catch (err) {
    const errText = String(err || "当前网络连接更新服务器较慢或超时，可稍后重试或手动下载。");
    if (fromSettings) {
      setSettingsUpdateStatus(errText, "error", true);
    } else {
      notifyToast(errText, "warn");
      openUpdateFallbackDialog(errText);
    }
    notifyStatus(errText);
  } finally {
    if (fromSettings) {
      setSettingsCheckBusy(false);
    }
  }
}

export function scheduleStartupUpdateCheck() {
  setTimeout(async () => {
    if (appState.settings?.update?.auto_check_update === false) return;
    try {
      const res = await api.checkForUpdate();
      if (res?.has_update && res?.latest_version) {
        latestUpdateInfo = res;
        setUpdateIndicatorsVisible(true, res.latest_version);
        showUpdatePushCard(res);
      }
    } catch {
      // 启动后台静默检查：断网或超时完全静默忽略，不弹出任何报错打扰用户
    }
  }, 3000);
}

export function initUpdater({ onStatus, onToast, onBeforeRestart } = {}) {
  callbacks.onStatus = onStatus || null;
  callbacks.onToast = onToast || null;
  callbacks.onBeforeRestart = onBeforeRestart || null;

  if (initialized) return;
  initialized = true;

  refreshAppVersionLabel();

  $("btn-about-check-update")?.addEventListener("click", () => {
    checkForUpdatesInteractive({ fromSettings: true });
  });

  $("btn-update-card-details")?.addEventListener("click", () => {
    openUpdateDialog(latestUpdateInfo);
  });

  $("btn-update-card-later")?.addEventListener("click", () => {
    hideUpdatePushCard();
  });

  $("status-update-pill")?.addEventListener("click", () => {
    openUpdateDialog(latestUpdateInfo);
  });

  $("btn-update-action")?.addEventListener("click", () => {
    if (!latestUpdateInfo?.has_update) {
      $("dlg-update")?.close();
      checkForUpdatesInteractive({ fromSettings: false });
      return;
    }
    handleDownloadOrRestart();
  });

  const openManualDownloadPage = () => {
    api.openExternalUrl(RELEASES_PAGE_URL).catch((e) => {
      notifyToast(`打开发布页失败：${e}`, "warn");
    });
  };
  const copyManualDownloadUrl = async () => {
    try {
      await navigator.clipboard.writeText(RELEASES_PAGE_URL);
      notifyToast("已复制发布页下载地址到剪贴板", "info");
      notifyStatus(`已复制下载地址：${RELEASES_PAGE_URL}`);
    } catch (e) {
      notifyToast(`复制失败：${e}`, "warn");
    }
  };

  $("btn-update-manual-download")?.addEventListener("click", openManualDownloadPage);
  $("btn-about-manual-download")?.addEventListener("click", openManualDownloadPage);
  $("btn-update-copy-url")?.addEventListener("click", copyManualDownloadUrl);
  $("btn-about-copy-download")?.addEventListener("click", copyManualDownloadUrl);

  $("btn-update-later")?.addEventListener("click", () => {
    $("dlg-update")?.close();
  });
}
