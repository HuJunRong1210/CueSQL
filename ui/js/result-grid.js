import { api } from "./api.js";
import { appState, createTab, getActiveTab, getNextAutoQueryTitle, renumberAutoQueryTabs } from "./state.js";
import {
  setEditorContent,
  insertTextAtCursor,
  replaceEditorRange,
  updateEditorSchema,
  getSelectedOrCurrentSqlTarget,
  getAllSqlTarget,
  hasEditorSelection,
  getSelectedText,
  deleteSelectedText,
  selectAllEditor,
  toggleSqlLineComment,
  focusEditor,
  requestEditorMeasure,
  updateCompletionHabits,
} from "./editor.js";
import {
  openSettingsDialog,
  applyVisualSettings,
  resolveIsDark,
  THEME_LABELS,
  APPEARANCE_RECIPES,
  applyAppearanceRecipe,
} from "./settings.js";
import { renderExplainReport } from "./explain.js";
import { checkForUpdatesInteractive } from "./updater.js";
import { sharedContextMenu } from "./context-menu.js";
import {
  getMotionPreset,
  shouldSkipMotion,
  cancelMotion,
  cancelMotionsByPrefix,
  runMotion,
  runViewTransition,
  animateModalHeight,
  cancelModalMotion,
  createRafThrottled,
  interruptAndReplay,
  captureInterruptedState,
  hasActiveMotion,
  bumpChannelToken,
  preemptChannelClones,
  trackChannelClone,
  stripCloneGlass,
  EASE_STRUCTURAL,
} from "./motion.js";
import {
  resolvePopoverMountTarget,
  clampPopoverToViewport,
  computeAnchoredPopoverLayout,
  positionAndAnimateAnchoredPopover,
  pushOverlay,
  closeOverlay,
  hasOpenOverlay,
} from "./overlay-manager.js";
import { triggerDockAction } from "./dock.js";
import { syncCustomSelect } from "./custom-select.js";
import { openCellPeekPopover, closeCellPeekPopover, isCellPeekOpen } from "./cell-peek.js";
import { TableDataView } from "./table-data-view.js";
import { TableDesignView } from "./table-design-view.js";
import { ErDiagramView } from "./er-diagram-view.js";
import { formatRowsAs, escapeMysqlIdent } from "./export-utils.js";
import { openSqlImportDialog, openMockDataDialog, openExportDataDialog } from "./modals-v3.js";

const $ = (id) => document.getElementById(id);

const SVG_EMPTY_CAT = `<svg class="empty-cat-svg" viewBox="0 0 32 32" fill="none" aria-hidden="true"><path d="M20.5 7.5C18.5 6.3 15.7 5.9 12.8 6.8C8.8 8 6.8 11.8 7 16C7.3 21.3 11.4 24.5 16.5 24.2C19.3 24 21.7 22.6 22.8 20" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/><path d="M13 14.5L12.6 11.2L15.6 13.1H19.4L22.4 11.2L22 14.5C23.1 15.7 23.6 17.3 23 19C22.2 21 19.8 22 17.5 22C15.2 22 12.8 21 12 19C11.4 17.3 11.9 15.7 13 14.5Z" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/><path d="M14.7 16.7C15.1 16.2 15.7 16.2 16.1 16.7M18.9 16.7C19.3 16.2 19.9 16.2 20.3 16.7" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

export function createResultGridModule(ctx) {
  /* ==================== 结果表：排序、过滤、双击长文本、多格式复制 ==================== */
  function getProcessedRows(tab) {
    const result = tab?.result;
    if (!result || result.kind !== "rows") return [];

    let rows = result.rows || [];
    const q = (tab.filterText || "").trim().toLowerCase();
    if (q) {
      rows = rows.filter((row) =>
        row.some((cell) => cell.kind !== "null" && cell.value.toLowerCase().includes(q))
      );
    }

    if (tab.sortCol >= 0 && tab.sortDir !== 0) {
      const colIdx = tab.sortCol;
      const dir = tab.sortDir;
      rows = [...rows].sort((a, b) => {
        const ca = a[colIdx];
        const cb = b[colIdx];
        if (ca?.kind === "null" && cb?.kind === "null") return 0;
        if (ca?.kind === "null") return 1;
        if (cb?.kind === "null") return -1;
        const va = ca?.value ?? "";
        const vb = cb?.value ?? "";
        const na = Number(va);
        const nb = Number(vb);
        if (va !== "" && vb !== "" && !Number.isNaN(na) && !Number.isNaN(nb)) {
          return (na - nb) * dir;
        }
        return va.localeCompare(vb, "zh-CN") * dir;
      });
    }

    return rows;
  }

  const EMPTY_TIPS_BANK = [
    {
      kind: "cuesql",
      tag: "CueSQL 技巧",
      html: '按 <span class="kbd-combo"><kbd>Ctrl</kbd>+<kbd>Enter</kbd></span> 智能运行当前语句块，输入表别名后按 <kbd>Tab</kbd> 补全字段，上方中央胶囊会即时汇总提示与反馈。',
    },
    {
      kind: "cuesql",
      tag: "CueSQL 技巧",
      html: '顶栏左侧「正常 / 只读 / 沙盒」一键切换，开启<strong>沙盒模式</strong>后所有增删改均暂存为可随时回滚的草稿，确认无误再点击「提交」。',
    },
    {
      kind: "cuesql",
      tag: "CueSQL 技巧",
      html: '在左侧数据库对象树<strong>双击表名</strong>直接进入可视化表数据视图；<strong>右键表或库</strong>可打开表设计器，也可通过悬浮 Dock 快速开启 ER 关系图与导入导出。',
    },
    {
      kind: "cuesql",
      tag: "快捷布局",
      html: '打开 Dock 或顶栏的<strong>更多功能 (···)</strong>即可一键切换浅色、暗色或护眼滤镜；在设置中心还可切换「底部悬浮 / 右侧悬浮 / 经典顶栏」布局与三档视觉效果。',
    },
    {
      kind: "cuesql",
      tag: "性能体检",
      html: '按 <span class="kbd-combo"><kbd>Ctrl</kbd>+<kbd>E</kbd></span> 一键对当前查询执行 <code>EXPLAIN</code> 性能体检，通俗看懂全表扫描与索引命中。',
    },
    {
      kind: "cuesql",
      tag: "命令面板",
      html: '按 <span class="kbd-combo"><kbd>Ctrl</kbd>+<kbd>K</kbd></span> 打开全局命令面板，支持中文与拼音首字母直达建表、造数、导出、布局切换及主题调整。',
    },
    {
      kind: "cuesql",
      tag: "排版与手册",
      html: '按 <span class="kbd-combo"><kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd></span> 一键格式化杂乱 SQL；按 <kbd>F1</kbd> 打开带避坑指南的离线速查手册。',
    },
    {
      kind: "sql",
      tag: "空值判断",
      html: '判断空值必须用 <code>IS NULL</code> / <code>IS NOT NULL</code>，写成 <code>= NULL</code> 永远查不到任何数据。',
    },
    {
      kind: "sql",
      tag: "外连接过滤",
      html: '使用 <code>LEFT JOIN</code> 时，右表的过滤条件应写在 <code>ON</code> 后面；若写在 <code>WHERE</code> 里会把空值行滤掉导致退化为内连接。',
    },
    {
      kind: "sql",
      tag: "分组筛选",
      html: '<code>WHERE</code> 在分组前过滤单行，<code>HAVING</code> 在 <code>GROUP BY</code> 分组聚合后再筛选汇总结果。',
    },
    {
      kind: "sql",
      tag: "前缀索引",
      html: '模糊查询 <code>LIKE \'张%\'</code> 可命中前缀索引，而左模糊 <code>\'%张%\'</code> 会导致普通索引失效。',
    },
    {
      kind: "sql",
      tag: "删改预演",
      html: '执行 <code>UPDATE</code> 或 <code>DELETE</code> 前，先用相同 <code>WHERE</code> 条件跑一遍 <code>SELECT</code> 确认影响行数。',
    },
    {
      kind: "sql",
      tag: "高精度数值",
      html: '金额或高精数值列优先选用 <code>DECIMAL(12,2)</code>，避免 <code>FLOAT/DOUBLE</code> 带来二进制小数精度误差。',
    },
    {
      kind: "guide",
      tag: "工作台技巧",
      html: '点击标签栏末尾 <code>+</code> 可快速新建查询，双击任意标签名（或右键选择「重命名标签」）可直接原位改名。',
    },
    {
      kind: "guide",
      tag: "护眼与个性",
      html: '在<strong>更多功能 (···)</strong>菜单顶部可随时直点切换浅色、暗色与局部护眼滤镜；在「设置 → 外观与界面」还可自定义全局背景、字体颜色与终端强化效果。',
    },
    {
      kind: "guide",
      tag: "任务栏直达",
      html: '在 Windows 任务栏右键 CueSQL 图标，可直接选择「新建 SQL 查询」「打开设置中心」或快速显示/隐藏工作台窗口。',
    },
    {
      kind: "guide",
      tag: "环境防呆",
      html: '将连接设为「生产环境（红）」默认开启连接即只读保护；若需临时修改，仍可在顶栏三态滑块手动切回正常或沙盒模式。',
    },
    {
      kind: "guide",
      tag: "图钉固定栏",
      html: '点击左侧数据库对象栏右上角图钉图标，可在「悬浮抽屉」与「左侧固定停靠」间零弹跳切换。',
    },
    {
      kind: "guide",
      tag: "沉浸快捷栏",
      html: '底部与右侧悬浮快捷栏在鼠标移开约 3 秒后会柔和淡化降低存在感，靠近或聚焦即刻恢复清晰，可在设置中心自由开关。',
    },
    {
      kind: "guide",
      tag: "智能记忆补全",
      html: '常用字段、表名与函数会自动根据最近使用与频次在输入提示中优先靠前，并带有柔和的「常用」微标。',
    },
    {
      kind: "guide",
      tag: "长文速览",
      html: '表格中遇到长文本或结构化内容时，悬停显示展开按钮（或双击单元格）可弹出圆角速览浮层并一键复制全文。',
    },
  ];

  let currentEmptyTipIndices = [];

  function pickRandomEmptyTips(count = 3, exclude = []) {
    const pool = EMPTY_TIPS_BANK.map((_, i) => i).filter((i) => !exclude.includes(i));
    const src = pool.length >= count ? pool : EMPTY_TIPS_BANK.map((_, i) => i);
    const shuffled = [...src].sort(() => Math.random() - 0.5);
    const picked = [];
    const usedTags = new Set();
    for (const idx of shuffled) {
      const tag = EMPTY_TIPS_BANK[idx]?.tag;
      if (tag && usedTags.has(tag)) continue;
      if (tag) usedTags.add(tag);
      picked.push(idx);
      if (picked.length >= count) break;
    }
    if (picked.length < count) {
      for (const idx of shuffled) {
        if (!picked.includes(idx)) picked.push(idx);
        if (picked.length >= count) break;
      }
    }
    return picked;
  }

  function renderEmptyTipsInto(container, tipIndices) {
    if (!container) return;
    container.innerHTML = tipIndices
      .map((idx) => {
        const tip = EMPTY_TIPS_BANK[idx];
        if (!tip) return "";
        const dotCls = tip.kind === "sql" ? "empty-tip-dot is-sql" : "empty-tip-dot";
        return `<div class="empty-tip-row"><span class="${dotCls}" aria-hidden="true"></span><strong class="empty-tip-title">${ctx.escapeHtml(tip.tag)}</strong><span>—</span><span>${tip.html}</span></div>`;
      })
      .join("");
  }

  function renderResult(result) {
    const emptyEl = $("result-empty");
    const emptyMsgEl = $("result-empty-msg");
    const toolbarEl = $("result-toolbar");
    const wrapEl = $("result-table-wrap");
    const thead = $("result-thead");
    const tbody = $("result-tbody");
    const rowsChip = $("status-rows");
    const timeChip = $("status-time");
    const truncChip = $("status-truncated");

    if (!result) {
      toolbarEl.classList.add("hidden");
      emptyMsgEl.className = "empty-query-hint";
      if (!currentEmptyTipIndices.length) {
        currentEmptyTipIndices = pickRandomEmptyTips(3);
      }

      const tipsHeadLabel = appState.activeConnection
        ? '按 <span class="kbd-combo"><kbd>Ctrl</kbd>+<kbd>Enter</kbd></span> 运行 SQL，输入表别名后按 <kbd>Tab</kbd> 补全字段'
        : '实用小贴士 · 按 <span class="kbd-combo"><kbd>Ctrl</kbd>+<kbd>Enter</kbd></span> 运行，按 <kbd>Tab</kbd> 补全';
      const tipsBoxHtml = `
        <div class="empty-tips-box">
          <div class="empty-tips-head">
            <span class="empty-tips-title">${tipsHeadLabel}</span>
            <button id="btn-empty-tips-next" type="button" class="btn btn-ghost empty-tips-refresh">换一批</button>
          </div>
          <div id="empty-tips-list" class="empty-tips-list"></div>
        </div>`;

      if (!appState.activeConnection) {
        emptyMsgEl.innerHTML = `
          <div class="empty-hero-row">
            <span class="empty-cat-tray">${SVG_EMPTY_CAT}</span>
            <div>尚未连接 MySQL 数据库，请先新建或选择一个连接后开始查询。</div>
          </div>
          <div class="empty-actions">
            <button id="btn-empty-connect" type="button" class="btn btn-sm btn-primary">新建 / 选择连接</button>
            <button id="btn-empty-env-check" type="button" class="btn btn-sm btn-ghost">环境与端口自检 (F5)</button>
          </div>
          ${tipsBoxHtml}`;
        $("btn-empty-connect")?.addEventListener("click", ctx.openConnectionsDialog);
        $("btn-empty-env-check")?.addEventListener("click", ctx.handleEnvCheck);
      } else {
        emptyMsgEl.innerHTML = tipsBoxHtml;
      }

      const tipsListEl = $("empty-tips-list");
      renderEmptyTipsInto(tipsListEl, currentEmptyTipIndices);
      $("btn-empty-tips-next")?.addEventListener("click", () => {
        currentEmptyTipIndices = pickRandomEmptyTips(3, currentEmptyTipIndices);
        const listEl = $("empty-tips-list");
        renderEmptyTipsInto(listEl, currentEmptyTipIndices);
        runMotion(
          "tips:swap",
          listEl,
          [
            { opacity: 0, transform: "translate3d(0, 4px, 0)" },
            { opacity: 1, transform: "translate3d(0, 0, 0)" },
          ],
          { duration: 220 }
        );
      });

      emptyEl.classList.remove("hidden");
      wrapEl.classList.add("hidden");
      rowsChip.classList.add("hidden");
      timeChip.classList.add("hidden");
      truncChip.classList.add("hidden");
      return;
    }

    timeChip.textContent = `${result.elapsedMs} ms`;
    timeChip.classList.remove("hidden");

    if (result.kind === "affected") {
      toolbarEl.classList.add("hidden");
      emptyMsgEl.className = "empty-query-msg";
      emptyMsgEl.textContent = result.message || `执行成功，影响 ${result.affectedRows} 行。`;
      emptyEl.classList.remove("hidden");
      wrapEl.classList.add("hidden");
      rowsChip.textContent = `影响 ${result.affectedRows} 行`;
      rowsChip.classList.remove("hidden");
      truncChip.classList.add("hidden");
      return;
    }

    if (!result.rows || result.rows.length === 0) {
      toolbarEl.classList.add("hidden");
      emptyMsgEl.className = "empty-query-msg";
      emptyMsgEl.textContent = `查询成功，返回 0 行结果。（字段：${(result.columns || []).map((c) => c.name).join(", ") || "无"}）`;
      emptyEl.classList.remove("hidden");
      wrapEl.classList.add("hidden");
      rowsChip.textContent = "0 行";
      rowsChip.classList.remove("hidden");
      truncChip.classList.add("hidden");
      return;
    }

    const tab = getActiveTab();
    const displayRows = getProcessedRows(tab);

    toolbarEl.classList.remove("hidden");
    emptyEl.classList.add("hidden");
    wrapEl.classList.remove("hidden");
    rowsChip.textContent = `${result.rowCount} 行`;
    rowsChip.classList.remove("hidden");
    $("result-filter-count").textContent =
      displayRows.length === result.rows.length
        ? `${result.rows.length} 行`
        : `筛选 ${displayRows.length} / ${result.rows.length} 行`;

    if (result.truncated) {
      truncChip.textContent = `已硬截断至前 ${result.maxRows} 行`;
      truncChip.title = "点击打开整表 / 整库全量导出向导";
      truncChip.setAttribute("role", "button");
      truncChip.tabIndex = 0;
      truncChip.classList.remove("hidden");
      $("btn-result-export-full")?.classList.remove("hidden");
    } else {
      truncChip.classList.add("hidden");
      $("btn-result-export-full")?.classList.add("hidden");
    }

    const trHead = document.createElement("tr");
    result.columns.forEach((col, colIdx) => {
      const th = document.createElement("th");
      const sortArrow =
        tab.sortCol === colIdx && tab.sortDir !== 0
          ? `<span class="sort-ind">${tab.sortDir === 1 ? "▲" : "▼"}</span>`
          : "";
      th.innerHTML = `${ctx.escapeHtml(col.name)}<span class="col-type">${ctx.escapeHtml(col.typeName)}</span>${sortArrow}`;
      th.title = "点击按此列升序/降序排序";
      th.addEventListener("click", () => {
        if (tab.sortCol !== colIdx) {
          tab.sortCol = colIdx;
          tab.sortDir = 1;
        } else if (tab.sortDir === 1) {
          tab.sortDir = -1;
        } else {
          tab.sortCol = -1;
          tab.sortDir = 0;
        }
        renderResult(tab.result);
      });
      trHead.appendChild(th);
    });
    thead.innerHTML = "";
    thead.appendChild(trHead);

    const frag = document.createDocumentFragment();
    ctx.resultVirtualState.rows = displayRows;
    ctx.resultVirtualState.columns = result.columns || [];
    ctx.resultVirtualState.startIdx = -1;
    ctx.resultVirtualState.endIdx = -1;
    ctx.resultVirtualState.measured = false;
    ensureResultTableDelegation();
    wrapEl.scrollTop = 0;
    renderResultVirtualWindow(true, frag);
  }

  ctx.resultVirtualState = {
    rows: [],
    columns: [],
    rowHeight: 29,
    startIdx: -1,
    endIdx: -1,
    measured: false,
    bound: false,
  };

  function ensureResultTableDelegation() {
    if (ctx.resultVirtualState.bound) return;
    ctx.resultVirtualState.bound = true;
    const wrapEl = $("result-table-wrap");
    const tbody = $("result-tbody");
    if (wrapEl) {
      const onScroll = createRafThrottled(() => renderResultVirtualWindow(false));
      wrapEl.addEventListener("scroll", onScroll, { passive: true });
    }
    if (tbody) {
      const openCellFromTd = (td) => {
        if (!td) return;
        const tr = td.closest("tr[data-row-idx]");
        if (!tr) return;
        const rowIdx = Number(tr.dataset.rowIdx);
        const colIdx = Number(td.dataset.colIdx);
        const cell = ctx.resultVirtualState.rows[rowIdx]?.[colIdx];
        if (!cell) return;
        const colName = ctx.resultVirtualState.columns[colIdx]?.name || "单元格";
        const valStr = cell.kind === "null" ? "NULL" : String(cell.value ?? "");
        openCellPeekPopover({
          title: `${colName}（内容速览）`,
          text: valStr,
          anchorEl: td,
        });
      };
      tbody.addEventListener("click", (ev) => {
        const btn = ev.target instanceof Element ? ev.target.closest(".cell-peek-trigger") : null;
        if (!btn) return;
        ev.stopPropagation();
        openCellFromTd(btn.closest("td"));
      });
      tbody.addEventListener("dblclick", (ev) => {
        const td = ev.target instanceof Element ? ev.target.closest("td[data-col-idx]") : null;
        if (td) openCellFromTd(td);
      });
    }
  }

  function buildResultRowElement(row, rowIdx) {
    const tr = document.createElement("tr");
    tr.dataset.rowIdx = String(rowIdx);
    row.forEach((cell, colIdx) => {
      const td = document.createElement("td");
      td.dataset.colIdx = String(colIdx);
      const valStr = cell.kind === "null" ? "NULL" : String(cell.value ?? "");
      const needsPeek =
        cell.kind !== "null" &&
        cell.kind !== "blob" &&
        (valStr.length > 48 || valStr.includes("\n") || valStr.startsWith("{") || valStr.startsWith("["));

      if (cell.kind === "null") {
        td.innerHTML = `<span class="cell-null">NULL</span>`;
      } else if (cell.kind === "blob") {
        td.innerHTML = `<span class="cell-blob">${ctx.escapeHtml(cell.value)}</span>`;
      } else if (cell.value === "") {
        td.innerHTML = `<span class="cell-empty-str">""</span>`;
        td.title = "空字符串（双击查看）";
      } else {
        td.textContent = cell.value;
        td.title = `${cell.value}\n（双击速览完整内容）`;
      }

      if (needsPeek) {
        td.classList.add("cell-has-peek");
        const peekBtn = document.createElement("button");
        peekBtn.type = "button";
        peekBtn.className = "cell-peek-trigger";
        peekBtn.title = "展开速览全文";
        peekBtn.setAttribute("aria-label", "展开速览全文");
        peekBtn.textContent = "⤢";
        td.appendChild(peekBtn);
      }
      tr.appendChild(td);
    });
    return tr;
  }

  function renderResultVirtualWindow(force = false, fragReuse = null) {
    const wrapEl = $("result-table-wrap");
    const tbody = $("result-tbody");
    if (!wrapEl || !tbody) return;
    const rows = ctx.resultVirtualState.rows;
    const total = rows.length;
    const colCount = Math.max(1, ctx.resultVirtualState.columns.length);

    if (total <= 60) {
      if (!force) return;
      ctx.resultVirtualState.startIdx = 0;
      ctx.resultVirtualState.endIdx = total;
      const frag = fragReuse || document.createDocumentFragment();
      for (let i = 0; i < total; i++) {
        frag.appendChild(buildResultRowElement(rows[i], i));
      }
      tbody.innerHTML = "";
      tbody.appendChild(frag);
      return;
    }

    const rowH = ctx.resultVirtualState.rowHeight || 29;
    const viewH = wrapEl.clientHeight || 360;
    const scrollTop = wrapEl.scrollTop || 0;
    const overscan = 12;
    const startIdx = Math.max(0, Math.floor(scrollTop / rowH) - overscan);
    const visibleCount = Math.max(12, Math.ceil(viewH / rowH));
    const endIdx = Math.min(total, startIdx + visibleCount + overscan * 2);

    if (!force && startIdx === ctx.resultVirtualState.startIdx && endIdx === ctx.resultVirtualState.endIdx) {
      return;
    }
    ctx.resultVirtualState.startIdx = startIdx;
    ctx.resultVirtualState.endIdx = endIdx;

    const frag = fragReuse || document.createDocumentFragment();
    if (startIdx > 0) {
      const topSpacer = document.createElement("tr");
      topSpacer.className = "vr-spacer";
      topSpacer.innerHTML = `<td colspan="${colCount}" style="height:${startIdx * rowH}px;padding:0;border:0"></td>`;
      frag.appendChild(topSpacer);
    }
    for (let i = startIdx; i < endIdx; i++) {
      frag.appendChild(buildResultRowElement(rows[i], i));
    }
    if (endIdx < total) {
      const botSpacer = document.createElement("tr");
      botSpacer.className = "vr-spacer";
      botSpacer.innerHTML = `<td colspan="${colCount}" style="height:${(total - endIdx) * rowH}px;padding:0;border:0"></td>`;
      frag.appendChild(botSpacer);
    }
    tbody.innerHTML = "";
    tbody.appendChild(frag);

    if (!ctx.resultVirtualState.measured) {
      const sample = tbody.querySelector("tr[data-row-idx]");
      const measuredH = sample?.getBoundingClientRect().height || 0;
      if (measuredH >= 20 && measuredH <= 80) {
        ctx.resultVirtualState.rowHeight = Math.round(measuredH);
        ctx.resultVirtualState.measured = true;
      }
    }
  }


  async function copyResultAs(format) {
    const tab = getActiveTab();
    const result = tab?.result;
    if (!result || result.kind !== "rows") return;

    const cols = result.columns;
    const rows = getProcessedRows(tab);
    const output = formatRowsAs(format, cols, rows, {
      database: appState.activeConnection?.database || null,
      table: "table_name",
    });

    await navigator.clipboard.writeText(output);
    ctx.setStatus(`已复制 ${rows.length} 行结果为 ${format.toUpperCase()} 格式`);
  }


  return {
    getProcessedRows,
    pickRandomEmptyTips,
    renderEmptyTipsInto,
    renderResult,
    ensureResultTableDelegation,
    buildResultRowElement,
    renderResultVirtualWindow,
    copyResultAs,
  };
}
