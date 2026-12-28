import { api } from "./api.js";
import { appState } from "./state.js";
import {
  animateModalHeight,
  animateDetailsToggle,
  getDetailsLogicalOpen,
  cancelModalMotion,
} from "./motion.js";
import { hydrateDialogTemplate } from "./modals-v3.js";

export const FEEDBACK_CONFIG = {
  githubIssuesUrl: "https://github.com/HuJunRong1210/CueSQL/issues/new",
  domesticFormUrl: "https://wj.qq.com/s2/28948039/s2zv/",
  supportEmail: "2961244157@qq.com",
};

const FEEDBACK_TYPES = {
  bug: { label: "Bug 报错", githubLabel: "bug" },
  feature: { label: "功能建议", githubLabel: "enhancement" },
  question: { label: "使用咨询", githubLabel: "question" },
};

const $ = (id) => document.getElementById(id);

let initialized = false;
let feedbackAc = null;
let currentType = "bug";
let currentErrorCode = null;
let cachedDiag = null;
let notifyFn = null;

function notify(msg, kind = "info") {
  if (notifyFn) {
    notifyFn(msg, kind);
  }
}

function getDiagnosticLines(diag) {
  const ap = appState.settings?.appearance || {};
  const lines = [
    `应用版本: v${diag?.appVersion || "3.3.1"}`,
    `操作系统: ${diag?.osInfo || "未知"}`,
    `运行模式: ${diag?.installMode || "普通安装"}`,
    `MySQL 大版本: ${diag?.mysqlServerVersion || "未连接"}`,
    `界面主题与缩放: ${ap.theme || "light"} / ${ap.ui_scale || 100}%`,
    `逻辑窗口分辨率: ${window.innerWidth} × ${window.innerHeight} (DPR ${Number(window.devicePixelRatio || 1).toFixed(2).replace(/\.00$/, "")})`,
  ];
  if (currentErrorCode) {
    lines.push(`关联错误码: ${currentErrorCode}`);
  }
  return lines;
}

function renderDiagnosticPreview() {
  const pre = $("fb-diag-pre");
  const versionSpan = $("about-version-label");
  if (versionSpan && cachedDiag?.appVersion) {
    versionSpan.textContent = `v${cachedDiag.appVersion}`;
  }
  if (!pre) return;
  const lines = getDiagnosticLines(cachedDiag);
  lines.push("", "说明：以上信息已严格脱敏，不含任何密码、连接地址、SQL 历史与表数据。");
  pre.textContent = lines.join("\n");
}

function syncTypeButtons() {
  document.querySelectorAll("#fb-type-pills .seg-item").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.fbType === currentType);
  });
}

function buildFeedbackTitle() {
  const raw = ($("fb-title")?.value || "").trim();
  if (raw) return raw;
  const typeMeta = FEEDBACK_TYPES[currentType] || FEEDBACK_TYPES.bug;
  return currentErrorCode
    ? `${typeMeta.label} (${currentErrorCode})`
    : `${typeMeta.label} - CueSQL 反馈`;
}

function buildDiagnosticMarkdown({ includeOptionalText = true } = {}) {
  const typeMeta = FEEDBACK_TYPES[currentType] || FEEDBACK_TYPES.bug;
  const title = ($("fb-title")?.value || "").trim();
  const desc = ($("fb-desc")?.value || "").trim();
  const includeDiag = $("fb-include-diag")?.checked !== false;

  const parts = [];
  if (includeOptionalText && (title || desc)) {
    parts.push(`### [${typeMeta.label}] ${title || "用户补充说明"}`);
    if (desc) {
      parts.push("", desc);
    }
  }
  if (includeDiag) {
    if (parts.length > 0) parts.push("");
    parts.push("**脱敏运行环境：**", ...getDiagnosticLines(cachedDiag).map((line) => `- ${line}`));
  }
  return parts.join("\n");
}

function buildGithubIssueBody() {
  const desc = ($("fb-desc")?.value || "").trim();
  const includeDiag = $("fb-include-diag")?.checked !== false;
  const parts = [
    "**问题描述 / 功能建议：**",
    desc || "（请在此补充遇到的问题、期望结果或复现步骤）",
  ];
  if (includeDiag) {
    parts.push(
      "",
      "**脱敏运行环境：**",
      ...getDiagnosticLines(cachedDiag).map((line) => `- ${line}`)
    );
  }
  return parts.join("\n");
}

async function copyTextSafely(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function initFeedback({ onNotify } = {}) {
  notifyFn = onNotify || null;
}

function ensureFeedbackHydrated() {
  if (initialized) return;
  initialized = true;
  hydrateDialogTemplate("feedback-dialog");

  const dlg = $("feedback-dialog");
  if (!dlg) return;

  feedbackAc?.abort();
  feedbackAc = new AbortController();
  const { signal } = feedbackAc;

  if ($("fb-email-text")) {
    $("fb-email-text").textContent = FEEDBACK_CONFIG.supportEmail;
  }

  document.querySelectorAll("#fb-type-pills .seg-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      currentType = btn.dataset.fbType || "bug";
      syncTypeButtons();
    }, { signal });
  });

  $("fb-include-diag")?.addEventListener("change", () => {
    const details = $("fb-diag-details");
    if (details) {
      details.classList.toggle("is-muted", !$("fb-include-diag").checked);
    }
  }, { signal });

  ["fb-extra-details", "fb-diag-details"].forEach((detailsId) => {
    const details = $(detailsId);
    const summary = details?.querySelector("summary");
    const bodyEl = details?.querySelector(".fb-details-body");
    summary?.addEventListener("click", (ev) => {
      ev.preventDefault();
      if (!details || !bodyEl) return;
      const nextOpen = !getDetailsLogicalOpen(details);
      animateDetailsToggle(details, bodyEl, dlg, nextOpen);
    }, { signal });
  });

  dlg.addEventListener("close", () => {
    cancelModalMotion(dlg);
  }, { signal });

  $("btn-fb-close-x")?.addEventListener("click", () => dlg.close(), { signal });

  // 独立「复制脱敏诊断信息」按钮
  $("btn-fb-copy")?.addEventListener("click", async () => {
    const text = buildDiagnosticMarkdown({ includeOptionalText: true });
    if (!text.trim()) {
      notify("请先勾选“附带脱敏环境信息”或填写补充内容后再复制", "warn");
      return;
    }
    const ok = await copyTextSafely(text);
    if (ok) {
      notify("脱敏诊断信息已复制到剪贴板");
    } else {
      notify("写入剪贴板失败，请展开预览手动复制", "warn");
    }
  });

  // 邮箱「复制邮箱」小按钮（不拉起本地邮件客户端）
  $("btn-fb-copy-email")?.addEventListener("click", async () => {
    const ok = await copyTextSafely(FEEDBACK_CONFIG.supportEmail);
    if (ok) {
      notify(`已复制联系邮箱：${FEEDBACK_CONFIG.supportEmail}`);
    } else {
      notify("复制失败，请直接选中邮箱地址复制", "warn");
    }
  });

  // 「前往腾讯问卷反馈」（免登录，零阻拦，有内容则静默复制）
  $("btn-fb-domestic")?.addEventListener("click", async () => {
    const clipText = buildDiagnosticMarkdown({ includeOptionalText: true });
    let copied = false;
    if (clipText.trim()) {
      copied = await copyTextSafely(clipText);
    }
    try {
      await api.openExternalUrl(FEEDBACK_CONFIG.domesticFormUrl);
      if (copied) {
        notify("已打开腾讯问卷，脱敏环境信息已复制到剪贴板，可直接粘贴");
      } else {
        notify("已打开腾讯问卷反馈页面");
      }
    } catch (e) {
      notify(`打开腾讯问卷失败：${e}`, "warn");
    }
  });

  // 「前往 GitHub 反馈」（无必填拦截，自动预填环境模板与已填内容）
  $("btn-fb-github")?.addEventListener("click", async () => {
    const typeMeta = FEEDBACK_TYPES[currentType] || FEEDBACK_TYPES.bug;
    const issueTitle = buildFeedbackTitle();
    const issueBody = buildGithubIssueBody();

    const baseUrl = FEEDBACK_CONFIG.githubIssuesUrl.replace(/\/+$/, "");
    const queryBase = `${baseUrl}?labels=${encodeURIComponent(typeMeta.githubLabel)}&title=${encodeURIComponent(issueTitle)}`;
    const fullUrl = `${queryBase}&body=${encodeURIComponent(issueBody)}`;

    if (fullUrl.length > 1800) {
      await copyTextSafely(issueBody);
      const shortHint = "（正文较长，已自动复制完整内容到剪贴板，请在此处直接 Ctrl+V 粘贴）";
      const shortUrl = `${queryBase}&body=${encodeURIComponent(shortHint)}`;
      try {
        await api.openExternalUrl(shortUrl);
        notify("内容较长，已自动复制正文，请在页面中直接粘贴");
      } catch (e) {
        notify(`打开 GitHub 失败（正文已复制到剪贴板）：${e}`, "warn");
      }
      return;
    }

    try {
      await api.openExternalUrl(fullUrl);
      notify("已打开 GitHub Issue 页面");
    } catch (e) {
      await copyTextSafely(issueBody);
      notify(`打开 GitHub 失败（内容已复制）：${e}`, "warn");
    }
  });
}

export async function openFeedbackDialog({
  type = "bug",
  title = "",
  description = "",
  errorCode = null,
} = {}) {
  ensureFeedbackHydrated();
  currentType = FEEDBACK_TYPES[type] ? type : "bug";
  currentErrorCode = errorCode || null;

  syncTypeButtons();
  if ($("fb-title")) $("fb-title").value = title || "";
  if ($("fb-desc")) $("fb-desc").value = description || "";
  if ($("fb-include-diag")) $("fb-include-diag").checked = true;

  const dlg = $("feedback-dialog");
  cancelModalMotion(dlg);

  const hasPrefill = Boolean(title || description || errorCode);
  if ($("fb-extra-details")) {
    $("fb-extra-details").open = hasPrefill;
    $("fb-extra-details").classList.toggle("is-expanded", hasPrefill);
  }
  if ($("fb-diag-details")) {
    const diagOpen = Boolean(errorCode);
    $("fb-diag-details").open = diagOpen;
    $("fb-diag-details").classList.toggle("is-expanded", diagOpen);
    $("fb-diag-details").classList.remove("is-muted");
  }

  renderDiagnosticPreview();
  if (dlg && !dlg.open) {
    dlg.showModal();
  }

  try {
    cachedDiag = await api.getDiagnosticInfo();
  } catch {
    cachedDiag = cachedDiag || {
      appVersion: "3.3.1",
      osInfo: "未知",
      installMode: "普通安装",
      mysqlServerVersion: null,
    };
  }
  if (dlg?.open && $("fb-diag-details")?.open) {
    animateModalHeight(dlg, renderDiagnosticPreview);
  } else {
    renderDiagnosticPreview();
  }

  requestAnimationFrame(() => {
    if (hasPrefill) {
      $("fb-desc")?.focus();
    } else {
      $("btn-fb-domestic")?.focus();
    }
  });
}
