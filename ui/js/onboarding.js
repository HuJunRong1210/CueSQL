import { api } from "./api.js";
import { appState } from "./state.js";
import { runMotion } from "./motion.js";
import { hydrateDialogTemplate } from "./modals-v3.js";

const $ = (id) => document.getElementById(id);

const ONBOARDING_PAGES = [
  {
    badge: "第 1 / 5 页 · 设计理念",
    title: "欢迎使用 CueSQL",
    subtitle: "专为高效学习与日常运维打造的纯原生 Win11 Fluent MySQL 客户端",
    icon: `<svg viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <rect x="6" y="8" width="36" height="32" rx="8" stroke="currentColor" stroke-width="2.4"/>
      <ellipse cx="24" cy="18" rx="10" ry="4" stroke="currentColor" stroke-width="2.2"/>
      <path d="M14 18V30C14 32.2091 18.4772 34 24 34C29.5228 34 34 32.2091 34 30V18" stroke="currentColor" stroke-width="2.2"/>
      <path d="M14 24C14 26.2091 18.4772 28 24 28C29.5228 28 34 26.2091 34 24" stroke="currentColor" stroke-width="2.2"/>
    </svg>`,
    points: [
      { label: "极速轻量", text: "零前端框架与零打包冗余，打开即用、滚动与输入丝滑跟手。" },
      { label: "100% 离线", text: "SQL 语法检查、报错教学、速查手册全内置本地，无任何外网依赖。" },
      { label: "数据集中隔离", text: "连接档案、配置与执行历史集中存于应用根目录 data/，删除即零残留卸载。" },
    ],
  },
  {
    badge: "第 2 / 5 页 · 编写体验",
    title: "高效编写与智能补全",
    subtitle: "像现代 IDE 一样自然地编写、分块运行与美化 SQL",
    icon: `<svg viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <rect x="6" y="10" width="36" height="28" rx="7" stroke="currentColor" stroke-width="2.4"/>
      <path d="M16 20L21 24L16 28" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M24 28H32" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>
    </svg>`,
    points: [
      { label: "智能分块运行", text: "按空行与分号自动定位光标所在完整语句块，按 Ctrl + Enter 精准执行。" },
      { label: "元数据 Tab 补全", text: "连接库表后自动加载结构，输入表名或表别名后按 Tab 补全字段。" },
      { label: "右键菜单与格式化", text: "编辑器右键直达运行、注释、复制；Ctrl + Shift + F 一键规范排版。" },
    ],
  },
  {
    badge: "第 3 / 5 页 · 安全护栏",
    title: "三态安全执行引擎",
    subtitle: "执行前自动完成全量 SQL 语法安全校验，防误删、防误改、支持沙盒随时回滚",
    icon: `<svg viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M24 7L38 12.5V23.5C38 31.8 31.9 38.6 24 41C16.1 38.6 10 31.8 10 23.5V12.5L24 7Z" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round"/>
      <path d="M18.5 24L22.5 28L30 20" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>`,
    points: [
      { label: "正常 / 只读 / 沙盒", text: "只读拦截一切修改；沙盒暂存草稿并拦截不可逆变更，支持随时回滚。" },
      { label: "红绿环境色标联动", text: "重要生产库自动设红标默认只读，练习库绿标畅写，顶部色条清晰提示。" },
      { label: "沙盒计数与高危确认", text: "未提交修改实时计数并支持悬停预览 SQL 行；DROP / 无 WHERE 删改二次拦截。" },
    ],
  },
  {
    badge: "第 4 / 5 页 · 诊断与效率",
    title: "报错医生与离线工具箱",
    subtitle: "不再对着英文报错发呆，查语法、看性能、导数据一站搞定",
    icon: `<svg viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <circle cx="22" cy="22" r="11" stroke="currentColor" stroke-width="2.4"/>
      <path d="M30.5 30.5L39 39" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/>
      <path d="M22 17V27M17 22H27" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>
    </svg>`,
    points: [
      { label: "报错医生一键修复", text: "中文翻译 MySQL 报错并模糊猜词纠错，弹窗按 Enter 局部替换当前语句重跑。" },
      { label: "离线速查与性能体检", text: "F1 打开 80+ 中英文模糊搜索语法手册；Ctrl + E 解读 EXPLAIN 执行计划。" },
      { label: "CSV 拖拽建表导入", text: "把 .csv 拖入窗口即可自动识别 GBK / UTF-8 编码、推断字段类型并批量导入。" },
    ],
  },
  {
    badge: "第 5 / 5 页 · 上手即用",
    title: "个性化与全局效率",
    subtitle: "打造顺手的工作空间，所有常用操作一个快捷键直达",
    icon: `<svg viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M24 8L27.2 16.8L36 20L27.2 23.2L24 32L20.8 23.2L12 20L20.8 16.8L24 8Z" stroke="currentColor" stroke-width="2.3" stroke-linejoin="round"/>
      <path d="M35 31L36.6 35.4L41 37L36.6 38.6L35 43L33.4 38.6L29 37L33.4 35.4L35 31Z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>
    </svg>`,
    points: [
      { label: "6 套 Win11 配色", text: "提供纯白/暗黑/暖纸/蔚蓝/青翠/淡紫 6 套 Fluent 主题，支持顶部太阳/月亮按钮一键切换暗黑与偏好主题。" },
      { label: "上次连接自动恢复", text: "下次启动自动异步重连上次数据库并切回所在库，依然严格沿用红/绿库默认安全模式。" },
      { label: "Ctrl + K 命令面板", text: "随时按 Ctrl + K 呼出全局命令面板直达任意功能，也可在「设置中心」再次阅读本教程。" },
    ],
  },
];

let currentPageIndex = 0;
let initialized = false;
let onCompletedStatus = null;

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function markCompletedIfNeeded() {
  if (!appState.settings?.learning) return;
  if (appState.settings.learning.onboarding_completed) return;
  appState.settings.learning.onboarding_completed = true;
  try {
    const saved = await api.setOnboardingCompleted(true);
    appState.settings = saved;
  } catch {
    // 保留内存态防重复弹窗
  }
}

function closeOnboardingDialog() {
  const dlg = $("onboarding-dialog");
  if (dlg?.open) dlg.close();
  markCompletedIfNeeded();
  if (onCompletedStatus) {
    onCompletedStatus("新手教程已完成，可随时在「设置中心 -> 学习与辅助」或 Ctrl+K 中再次查看");
  }
}

function renderDots() {
  const dotsWrap = $("onboard-dots");
  if (!dotsWrap) return;
  dotsWrap.innerHTML = "";
  ONBOARDING_PAGES.forEach((p, idx) => {
    const dot = document.createElement("button");
    dot.type = "button";
    dot.className = "onboard-dot" + (idx === currentPageIndex ? " active" : "");
    dot.title = `${p.title} (${idx + 1}/${ONBOARDING_PAGES.length})`;
    dot.setAttribute("aria-label", `跳转到第 ${idx + 1} 页`);
    dot.addEventListener("click", () => goToPage(idx));
    dotsWrap.appendChild(dot);
  });
}

function renderPage(direction = "none") {
  const stage = $("onboard-stage");
  const prevBtn = $("btn-onboard-prev");
  const nextBtn = $("btn-onboard-next");
  if (!stage || !prevBtn || !nextBtn) return;

  const page = ONBOARDING_PAGES[currentPageIndex];
  const isFirst = currentPageIndex === 0;
  const isLast = currentPageIndex === ONBOARDING_PAGES.length - 1;

  stage.classList.remove("onboard-enter-next", "onboard-enter-prev");
  stage.innerHTML = `
    <div class="onboard-hero">
      <div class="onboard-icon-wrap">${page.icon}</div>
      <div class="onboard-heading">
        <span class="onboard-badge">${escapeHtml(page.badge)}</span>
        <h2 class="onboard-title">${escapeHtml(page.title)}</h2>
        <p class="onboard-subtitle">${escapeHtml(page.subtitle)}</p>
      </div>
    </div>
    <div class="onboard-points">
      ${page.points
        .map(
          (pt) => `
        <div class="onboard-point">
          <span class="onboard-point-tag">${escapeHtml(pt.label)}</span>
          <span class="onboard-point-text">${escapeHtml(pt.text)}</span>
        </div>`
        )
        .join("")}
    </div>
  `;

  if (direction === "next" || direction === "prev") {
    const dx = direction === "next" ? 6 : -6;
    runMotion(
      "onboard:stage",
      stage,
      [
        { opacity: 0.4, transform: `translate3d(${dx}px, 0, 0)` },
        { opacity: 1, transform: "translate3d(0, 0, 0)" },
      ],
      { duration: 260, easing: "cubic-bezier(0.25, 1, 0.5, 1)" }
    );
  }

  prevBtn.disabled = isFirst;
  nextBtn.textContent = isLast ? "开始使用" : "下一步";
  nextBtn.className = isLast ? "btn btn-primary" : "btn";
  renderDots();
}

function goToPage(targetIdx) {
  const clamped = Math.max(0, Math.min(ONBOARDING_PAGES.length - 1, targetIdx));
  if (clamped === currentPageIndex) return;
  const dir = clamped > currentPageIndex ? "next" : "prev";
  currentPageIndex = clamped;
  renderPage(dir);
}

function goNextOrFinish() {
  if (currentPageIndex >= ONBOARDING_PAGES.length - 1) {
    closeOnboardingDialog();
  } else {
    goToPage(currentPageIndex + 1);
  }
}

export function initOnboarding({ onStatus } = {}) {
  onCompletedStatus = onStatus || null;
}

function ensureOnboardingHydrated() {
  if (initialized) return;
  initialized = true;
  hydrateDialogTemplate("onboarding-dialog");

  const dlg = $("onboarding-dialog");
  if (!dlg) return;

  $("btn-onboard-close-x")?.addEventListener("click", closeOnboardingDialog);
  $("btn-onboard-skip")?.addEventListener("click", closeOnboardingDialog);
  $("btn-onboard-prev")?.addEventListener("click", () => goToPage(currentPageIndex - 1));
  $("btn-onboard-next")?.addEventListener("click", goNextOrFinish);

  // Esc 触发 cancel 时也持久化 onboarding_completed = true
  dlg.addEventListener("cancel", (ev) => {
    ev.preventDefault();
    closeOnboardingDialog();
  });

  // 弹窗内部键盘导航：← / → 翻页，Enter 下一页/完成
  dlg.addEventListener("keydown", (ev) => {
    if (!dlg.open) return;
    if (ev.key === "ArrowLeft") {
      ev.preventDefault();
      goToPage(currentPageIndex - 1);
    } else if (ev.key === "ArrowRight") {
      ev.preventDefault();
      goToPage(currentPageIndex + 1);
    } else if (ev.key === "Enter") {
      const activeEl = document.activeElement;
      if (
        activeEl &&
        (activeEl.id === "btn-onboard-skip" ||
          activeEl.id === "btn-onboard-prev" ||
          activeEl.id === "btn-onboard-close-x" ||
          activeEl.classList.contains("onboard-dot"))
      ) {
        return;
      }
      ev.preventDefault();
      goNextOrFinish();
    }
  });
}

export function openOnboardingDialog(startPage = 0) {
  ensureOnboardingHydrated();
  const dlg = $("onboarding-dialog");
  if (!dlg) return;
  currentPageIndex = Math.max(0, Math.min(ONBOARDING_PAGES.length - 1, startPage));
  renderPage("none");
  if (!dlg.open) {
    dlg.showModal();
  }
  requestAnimationFrame(() => {
    $("btn-onboard-next")?.focus();
  });
}
