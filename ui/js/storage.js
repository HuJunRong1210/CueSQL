import { api } from "./api.js";
import { appState } from "./state.js";

const $ = (id) => document.getElementById(id);

const STORAGE_PAGE_SIZE = 2;

let initialized = false;
let pendingCategory = null;
let cachedOverview = null;
let currentPage = 1;
let currentCategories = [];
let callbacks = {
  onNotify: null,
  onSettingsSynced: null,
};

const COLOR_MAP = {
  cache: "var(--accent)",
  history: "#0ea5e9",
  config: "#8b5cf6",
  temp: "#f59e0b",
  protected: "#10b981",
};

export function formatBytesHuman(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function setStorageFeedback(text, kind = "info") {
  const fb = $("set-storage-feedback");
  if (!fb) return;
  if (!text) {
    fb.classList.add("hidden");
    fb.textContent = "";
    return;
  }
  fb.textContent = text;
  fb.classList.remove("hidden", "error", "success");
  if (kind === "error") fb.classList.add("error");
  if (kind === "success") fb.classList.add("success");
}

function renderStackedBarAndLegend(overview) {
  const bar = $("storage-stacked-bar");
  const legend = $("storage-legend");
  if (!bar || !legend) return;

  bar.replaceChildren();
  legend.replaceChildren();

  const total = Number(overview?.total_bytes || 0);
  const categories = Array.isArray(overview?.categories) ? overview.categories : [];

  if (total <= 0) {
    const emptyBar = document.createElement("div");
    emptyBar.className = "storage-seg storage-seg-empty";
    emptyBar.style.width = "100%";
    bar.appendChild(emptyBar);
  } else {
    for (const cat of categories) {
      if (!cat.size_bytes) continue;
      const pct = Math.max(1.5, (cat.size_bytes / total) * 100);
      const seg = document.createElement("div");
      seg.className = "storage-seg";
      seg.style.width = `${pct.toFixed(2)}%`;
      seg.style.background = COLOR_MAP[cat.color_key] || "var(--accent)";
      seg.title = `${cat.name}：${formatBytesHuman(cat.size_bytes)}`;
      bar.appendChild(seg);
    }
  }

  for (const cat of categories) {
    const item = document.createElement("span");
    item.className = "storage-legend-item";

    const dot = document.createElement("span");
    dot.className = "storage-legend-dot";
    dot.style.background = COLOR_MAP[cat.color_key] || "var(--accent)";

    const label = document.createElement("span");
    label.textContent = `${cat.name} ${formatBytesHuman(cat.size_bytes)}`;

    item.appendChild(dot);
    item.appendChild(label);
    legend.appendChild(item);
  }
}

function openCleanConfirmDialog(cat) {
  pendingCategory = cat;
  const dlg = $("dlg-storage-confirm");
  if (!dlg) return;

  $("storage-confirm-title").textContent =
    cat.action_kind === "reset" ? "确认恢复默认设置" : `确认清理「${cat.name}」`;

  let bodyText = "";
  if (cat.id === "webview_cache") {
    bodyText = `当前占用 ${formatBytesHuman(cat.size_bytes)}（${cat.file_count} 个文件）。清理运行缓存不会影响任何数据库连接、密码或 SQL 历史。\n\n若部分文件正在被运行中的 WebView 占用，将自动预约在下次启动 CueSQL 时完成释放。`;
  } else if (cat.id === "history") {
    bodyText = `将永久删除全部 ${cat.file_count} 个历史 SQL 文件（共 ${formatBytesHuman(cat.size_bytes)}），已打开编辑器标签页中的当前文本不受影响。`;
  } else if (cat.id === "temp") {
    bodyText = `将清理 ${cat.file_count} 个临时与日志文件（共 ${formatBytesHuman(cat.size_bytes)}）。`;
  } else if (cat.id === "settings") {
    bodyText = `将把 settings.json 恢复为出厂默认值（主题、字号、安全模式偏好与历史保留上限等将重置），不会删除数据库连接与历史文件。`;
  }

  $("storage-confirm-msg").textContent = bodyText;
  $("btn-storage-confirm-ok").textContent =
    cat.action_kind === "reset" ? "确认重置" : "确认清理";
  dlg.showModal();
}

function renderCurrentStoragePage({ animate = false } = {}) {
  const list = $("storage-category-list");
  if (!list) return;

  const totalPages = Math.max(1, Math.ceil(currentCategories.length / STORAGE_PAGE_SIZE));
  currentPage = Math.min(Math.max(1, currentPage), totalPages);

  const start = (currentPage - 1) * STORAGE_PAGE_SIZE;
  const pageItems = currentCategories.slice(start, start + STORAGE_PAGE_SIZE);

  list.classList.remove("is-fading");
  list.replaceChildren();

  for (const cat of pageItems) {
    const row = document.createElement("div");
    row.className = "storage-cat-row";
    if (cat.protected) row.classList.add("is-protected");

    const info = document.createElement("div");
    info.className = "storage-cat-info";

    const head = document.createElement("div");
    head.className = "storage-cat-head";

    const dot = document.createElement("span");
    dot.className = "storage-legend-dot";
    dot.style.background = COLOR_MAP[cat.color_key] || "var(--accent)";

    const nameEl = document.createElement("strong");
    nameEl.className = "storage-cat-name";
    nameEl.textContent = cat.name;

    const pathTag = document.createElement("code");
    pathTag.className = "storage-cat-path";
    pathTag.textContent = cat.relative_path;

    head.appendChild(dot);
    head.appendChild(nameEl);
    head.appendChild(pathTag);

    const desc = document.createElement("div");
    desc.className = "storage-cat-desc";
    desc.textContent = cat.description;

    const stats = document.createElement("div");
    stats.className = "storage-cat-stats";
    stats.textContent = `${formatBytesHuman(cat.size_bytes)} · ${cat.file_count} 个文件`;

    info.appendChild(head);
    info.appendChild(desc);
    info.appendChild(stats);

    const action = document.createElement("div");
    action.className = "storage-cat-action";

    if (cat.protected) {
      const badge = document.createElement("span");
      badge.className = "storage-protected-badge";
      badge.title = "为防止连接丢失，不支持一键删除";
      badge.textContent = "受保护";
      action.appendChild(badge);
    } else {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className =
        cat.action_kind === "reset" ? "btn btn-sm btn-danger" : "btn btn-sm btn-ghost";
      btn.textContent = cat.action_kind === "reset" ? "恢复默认" : "清理";
      if (cat.action_kind === "clean" && cat.file_count === 0 && cat.size_bytes === 0) {
        btn.disabled = true;
        btn.title = "当前目录为空";
      }
      btn.addEventListener("click", () => openCleanConfirmDialog(cat));
      action.appendChild(btn);
    }

    row.appendChild(info);
    row.appendChild(action);
    list.appendChild(row);
  }

  if (animate) {
    void list.offsetWidth;
    list.classList.add("is-fading");
  }

  const pageInfo = $("storage-page-info");
  const prevBtn = $("btn-storage-prev");
  const nextBtn = $("btn-storage-next");
  if (pageInfo) pageInfo.textContent = `第 ${currentPage} / ${totalPages} 页`;
  if (prevBtn) prevBtn.disabled = currentPage <= 1;
  if (nextBtn) nextBtn.disabled = currentPage >= totalPages;
}

function renderCategoryList(overview) {
  currentCategories = Array.isArray(overview?.categories) ? overview.categories : [];
  renderCurrentStoragePage({ animate: false });
}

export async function refreshStorageOverview() {
  try {
    const overview = await api.getStorageOverview();
    cachedOverview = overview;

    if ($("set-data-dir")) {
      $("set-data-dir").value = overview.data_dir || "data/";
    }
    if ($("storage-install-mode")) {
      $("storage-install-mode").textContent = overview.install_mode || "本地集中存储";
    }
    if ($("storage-total-size")) {
      $("storage-total-size").textContent = formatBytesHuman(overview.total_bytes);
    }
    if ($("storage-total-files")) {
      const pendingTip = overview.pending_cache_clean
        ? " · 已预约下次启动自动清空 WebView 缓存"
        : "";
      $("storage-total-files").textContent = `共 ${overview.total_files} 个文件${pendingTip}`;
    }

    renderStackedBarAndLegend(overview);
    renderCategoryList(overview);
  } catch (e) {
    setStorageFeedback(`获取存储统计失败：${e}`, "error");
  }
}

async function executeConfirmedClean() {
  if (!pendingCategory) return;
  const cat = pendingCategory;
  pendingCategory = null;
  $("dlg-storage-confirm")?.close();

  try {
    const res = await api.cleanStorageCategory(cat.id);
    if (res?.reset_settings && callbacks.onSettingsSynced) {
      callbacks.onSettingsSynced(res.reset_settings);
    }
    await refreshStorageOverview();
    setStorageFeedback(res.message, res.pending_on_restart ? "info" : "success");
    if (callbacks.onNotify) {
      callbacks.onNotify(res.message, res.pending_on_restart ? "warn" : "info");
    }
  } catch (e) {
    const errMsg = String(e);
    setStorageFeedback(errMsg, "error");
    if (callbacks.onNotify) {
      callbacks.onNotify(errMsg, "warn");
    }
  }
}

export function initStoragePanel({ onNotify, onSettingsSynced } = {}) {
  callbacks.onNotify = onNotify || null;
  callbacks.onSettingsSynced = onSettingsSynced || null;

  if (initialized) return;
  initialized = true;

  $("btn-open-data-dir")?.addEventListener("click", async () => {
    try {
      await api.openDataDir();
    } catch (e) {
      setStorageFeedback(String(e), "error");
    }
  });

  $("btn-copy-data-dir")?.addEventListener("click", async () => {
    const pathText = $("set-data-dir")?.value || cachedOverview?.data_dir || "";
    if (!pathText) return;
    try {
      await navigator.clipboard.writeText(pathText);
      setStorageFeedback("已复制本地数据目录路径到剪贴板。", "success");
      if (callbacks.onNotify) callbacks.onNotify("已复制数据目录路径", "info");
    } catch (e) {
      setStorageFeedback(`复制路径失败：${e}`, "error");
    }
  });

  $("btn-storage-confirm-ok")?.addEventListener("click", executeConfirmedClean);
  $("btn-storage-confirm-cancel")?.addEventListener("click", () => {
    pendingCategory = null;
    $("dlg-storage-confirm")?.close();
  });

  $("btn-storage-prev")?.addEventListener("click", () => {
    if (currentPage > 1) {
      currentPage -= 1;
      renderCurrentStoragePage({ animate: true });
    }
  });
  $("btn-storage-next")?.addEventListener("click", () => {
    const totalPages = Math.max(1, Math.ceil(currentCategories.length / STORAGE_PAGE_SIZE));
    if (currentPage < totalPages) {
      currentPage += 1;
      renderCurrentStoragePage({ animate: true });
    }
  });

  $("set-max-history-records")?.addEventListener("change", async (ev) => {
    const limit = Math.min(5000, Math.max(50, Number(ev.target.value) || 500));
    try {
      const base = appState.settings
        ? JSON.parse(JSON.stringify(appState.settings))
        : await api.getSettings();
      base.editor = base.editor || {};
      base.editor.max_history_records = limit;
      const saved = await api.updateSettings(base);
      appState.settings = saved;
      if (callbacks.onSettingsSynced) {
        callbacks.onSettingsSynced(saved);
      }
      setStorageFeedback(`已保存设置：最多保留 ${limit} 条本地历史 SQL 记录。`, "success");
      if (callbacks.onNotify) {
        callbacks.onNotify(`历史保留上限已更新为 ${limit} 条`, "info");
      }
    } catch (e) {
      setStorageFeedback(`保存历史保留上限失败：${e}`, "error");
    }
  });
}
