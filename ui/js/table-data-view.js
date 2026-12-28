import { api } from "./api.js";
import { appState } from "./state.js";
import { formatRowsAs } from "./export-utils.js";

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * 可视化表数据视图：
 * - 统一实现 mount(container, state) / update(state) / unmount()
 * - 使用容器级事件委托 + AbortController 回收监听，禁止逐单元格绑定监听器
 * - 严格遵守安全门禁：无主键且无 NOT NULL 唯一键锁定只读、BLOB/生成列/截断长文本禁止直改、不自动 COUNT(*)、复用 KILL QUERY
 */
export class TableDataView {
  constructor() {
    this.container = null;
    this.ac = null;
    this.tab = null;
    this.hooks = {};
    this.loading = false;
    this.exactCount = null;
    this.data = null;
    this.pendingUpdates = new Map(); // rowIndex -> Map<colName, { isNull, value }>
    this.pendingInserts = []; // [{ values: { colName -> { isNull, value } } }]
    this.pendingDeletes = new Set(); // rowIndex
    this.previewSqlText = "";
    this.editingCell = null; // { kind: "existing"|"new", rowIdx, colIdx, colName }
  }

  mount(container, state) {
    this.unmount();
    this.container = container;
    this.tab = state.tab;
    this.hooks = state.hooks || {};
    this.ac = new AbortController();
    const { signal } = this.ac;

    if (!this.tab.viewState.page) this.tab.viewState.page = 0;
    if (!this.tab.viewState.pageSize) this.tab.viewState.pageSize = 100;
    if (this.tab.viewState.whereClause === undefined) this.tab.viewState.whereClause = "";
    if (!this.tab.viewState.sortCol) this.tab.viewState.sortCol = null;
    if (!this.tab.viewState.sortDir) this.tab.viewState.sortDir = "ASC";

    this.restorePendingFromTab();
    this.bindEvents(signal);

    if (this.tab.viewState.cachedResult) {
      this.data = this.tab.viewState.cachedResult;
      this.exactCount = this.tab.viewState.exactCount ?? null;
      this.render();
    } else {
      this.render();
      this.loadRows();
    }
  }

  update(nextState = {}) {
    if (nextState.tab && nextState.tab !== this.tab) {
      this.tab = nextState.tab;
      this.restorePendingFromTab();
      this.data = this.tab.viewState.cachedResult || null;
      this.exactCount = this.tab.viewState.exactCount ?? null;
    }
    this.render();
  }

  unmount() {
    this.savePendingToTab();
    if (this.ac) {
      this.ac.abort();
      this.ac = null;
    }
    if (this.container) {
      this.container.replaceChildren();
    }
    this.editingCell = null;
    this.container = null;
  }

  restorePendingFromTab() {
    const saved = this.tab?.viewState?.pending || {};
    this.pendingUpdates = new Map();
    if (Array.isArray(saved.updates)) {
      for (const [rIdx, entries] of saved.updates) {
        this.pendingUpdates.set(rIdx, new Map(entries));
      }
    }
    this.pendingInserts = Array.isArray(saved.inserts) ? JSON.parse(JSON.stringify(saved.inserts)) : [];
    this.pendingDeletes = new Set(Array.isArray(saved.deletes) ? saved.deletes : []);
    this.previewSqlText = saved.previewSql || "";
  }

  savePendingToTab() {
    if (!this.tab) return;
    this.tab.viewState.pending = {
      updates: Array.from(this.pendingUpdates.entries()).map(([r, m]) => [r, Array.from(m.entries())]),
      inserts: JSON.parse(JSON.stringify(this.pendingInserts)),
      deletes: Array.from(this.pendingDeletes),
      previewSql: this.previewSqlText,
    };
    this.tab.viewState.cachedResult = this.data;
    this.tab.viewState.exactCount = this.exactCount;
  }

  hasPendingChanges() {
    let updCount = 0;
    for (const m of this.pendingUpdates.values()) updCount += m.size;
    return updCount > 0 || this.pendingInserts.length > 0 || this.pendingDeletes.size > 0;
  }

  getSafetyMode() {
    return appState.safetyState?.mode || this.data?.safetyState?.mode || "Normal";
  }

  isEffectiveEditable() {
    if (!this.data) return false;
    if (this.getSafetyMode() === "ReadOnly") return false;
    return Boolean(this.data.editable);
  }

  bindEvents(signal) {
    this.container.addEventListener(
      "click",
      async (ev) => {
        const btn = ev.target.closest("[data-tdv-act]");
        if (btn) {
          const act = btn.dataset.tdvAct;
          if (act === "refresh") {
            await this.loadRows();
          } else if (act === "stop") {
            try {
              const res = await api.stopActiveQuery();
              this.hooks.onStatus?.(typeof res === "string" ? res : res?.message || "已发送中断信号");
            } catch (e) {
              this.hooks.onToast?.(String(e), "warn");
            }
          } else if (act === "apply-where") {
            const input = this.container.querySelector('[data-tdv-role="where-input"]');
            this.tab.viewState.whereClause = input?.value || "";
            this.tab.viewState.page = 0;
            this.exactCount = null;
            await this.loadRows();
          } else if (act === "clear-where") {
            this.tab.viewState.whereClause = "";
            this.tab.viewState.page = 0;
            this.exactCount = null;
            await this.loadRows();
          } else if (act === "prev-page") {
            if (this.tab.viewState.page > 0) {
              this.tab.viewState.page -= 1;
              await this.loadRows();
            }
          } else if (act === "next-page") {
            if (this.data?.hasMore) {
              this.tab.viewState.page += 1;
              await this.loadRows();
            }
          } else if (act === "exact-count") {
            await this.runExactCount();
          } else if (act === "add-row") {
            this.addEmptyInsertRow();
          } else if (act === "toggle-delete-row") {
            const rIdx = Number(btn.dataset.rowIdx);
            if (this.pendingDeletes.has(rIdx)) this.pendingDeletes.delete(rIdx);
            else this.pendingDeletes.add(rIdx);
            this.previewSqlText = "";
            this.render();
          } else if (act === "remove-new-row") {
            const nIdx = Number(btn.dataset.newIdx);
            this.pendingInserts.splice(nIdx, 1);
            this.previewSqlText = "";
            this.render();
          } else if (act === "preview-sql") {
            await this.previewMutations();
          } else if (act === "discard-all") {
            this.clearAllPending();
            this.render();
          } else if (act === "commit-mutations") {
            await this.submitMutations(false);
          } else if (act === "design-table") {
            this.hooks.onOpenTableDesign?.(this.tab.meta.database, this.tab.meta.table, false);
          } else if (act === "export-data") {
            this.openExportModal();
          }
          return;
        }

        const peekTrigger = ev.target.closest(".cell-peek-trigger");
        if (peekTrigger) {
          ev.stopPropagation();
          const td = peekTrigger.closest("td[data-col-idx]");
          if (!td || !this.data) return;
          const colIdx = Number(td.dataset.colIdx);
          const colMeta = this.data.columns[colIdx];
          const rowIdx = Number(td.dataset.rowIdx);
          const origCell = this.data.rows?.[rowIdx]?.[colIdx];
          const isTrunc = Boolean(this.data.cellTruncated?.[rowIdx]?.[colIdx]);
          let fullText = origCell?.kind === "null" ? "NULL" : origCell?.value || "";
          if (isTrunc && this.data.rowKeyColumns?.length) {
            try {
              const pk = this.buildRowPkMap(rowIdx);
              const full = await api.fetchFullCellValue(
                this.tab.meta.database,
                this.tab.meta.table,
                pk,
                colMeta.name
              );
              fullText = full.kind === "null" ? "NULL" : full.value;
            } catch {}
          }
          this.hooks.onShowCellDetail?.(`${colMeta?.name || "单元格"} 速览`, fullText, td);
          return;
        }

        const th = ev.target.closest("th[data-sort-col]");
        if (th && !this.loading) {
          const colName = th.dataset.sortCol;
          if (this.tab.viewState.sortCol !== colName) {
            this.tab.viewState.sortCol = colName;
            this.tab.viewState.sortDir = "ASC";
          } else if (this.tab.viewState.sortDir === "ASC") {
            this.tab.viewState.sortDir = "DESC";
          } else {
            this.tab.viewState.sortCol = null;
            this.tab.viewState.sortDir = "ASC";
          }
          this.tab.viewState.page = 0;
          await this.loadRows();
        }
      },
      { signal }
    );

    this.container.addEventListener(
      "change",
      async (ev) => {
        const ps = ev.target.closest('[data-tdv-role="page-size"]');
        if (ps) {
          this.tab.viewState.pageSize = Number(ps.value) || 100;
          this.tab.viewState.page = 0;
          await this.loadRows();
        }
      },
      { signal }
    );

    this.container.addEventListener(
      "keydown",
      async (ev) => {
        if (ev.target.matches('[data-tdv-role="where-input"]') && ev.key === "Enter") {
          ev.preventDefault();
          this.tab.viewState.whereClause = ev.target.value || "";
          this.tab.viewState.page = 0;
          this.exactCount = null;
          await this.loadRows();
          return;
        }
        if (ev.target.matches(".tdv-inline-editor")) {
          if (ev.key === "Enter") {
            ev.preventDefault();
            this.commitInlineEdit(ev.target.value, false, false);
          } else if (ev.key === "Escape") {
            ev.preventDefault();
            this.editingCell = null;
            this.render();
          }
        }
      },
      { signal }
    );

    this.container.addEventListener(
      "blur",
      (ev) => {
        if (ev.target.matches(".tdv-inline-editor") && this.editingCell) {
          this.commitInlineEdit(ev.target.value, false, true);
        }
      },
      { capture: true, signal }
    );

    this.container.addEventListener(
      "dblclick",
      async (ev) => {
        const td = ev.target.closest("td[data-col-idx]");
        if (!td || !this.data) return;
        const colIdx = Number(td.dataset.colIdx);
        const colMeta = this.data.columns[colIdx];
        if (!colMeta) return;

        if (td.dataset.newIdx !== undefined) {
          if (this.getSafetyMode() === "ReadOnly") return;
          if (colMeta.isGenerated) {
            this.hooks.onToast?.("生成列由数据库自动计算，不可手动编辑", "warn");
            return;
          }
          this.editingCell = {
            kind: "new",
            rowIdx: Number(td.dataset.newIdx),
            colIdx,
            colName: colMeta.name,
          };
          this.render();
          return;
        }

        const rowIdx = Number(td.dataset.rowIdx);
        const isTruncated = Boolean(this.data.cellTruncated?.[rowIdx]?.[colIdx]);
        const cell = this.data.rows?.[rowIdx]?.[colIdx];

        if (!this.isEffectiveEditable() || !colMeta.editable || isTruncated) {
          const reason =
            this.getSafetyMode() === "ReadOnly"
              ? "当前处于只读模式"
              : isTruncated
              ? "长文本已截断预览，禁止行内直改（可双击查看完整内容）"
              : colMeta.readonlyReason || "当前列不可行内编辑";
          if (isTruncated || cell?.kind === "text") {
            let fullText = cell?.kind === "null" ? "NULL" : cell?.value || "";
            if (isTruncated && this.data.rowKeyColumns?.length) {
              try {
                const pk = this.buildRowPkMap(rowIdx);
                const full = await api.fetchFullCellValue(
                  this.tab.meta.database,
                  this.tab.meta.table,
                  pk,
                  colMeta.name
                );
                fullText = full.kind === "null" ? "NULL" : full.value;
              } catch {}
            }
            this.hooks.onShowCellDetail?.(`${colMeta.name} (${reason})`, fullText, td);
          } else {
            this.hooks.onToast?.(reason, "warn");
          }
          return;
        }

        this.editingCell = {
          kind: "existing",
          rowIdx,
          colIdx,
          colName: colMeta.name,
        };
        this.render();
      },
      { signal }
    );
  }

  clearAllPending() {
    this.pendingUpdates.clear();
    this.pendingInserts = [];
    this.pendingDeletes.clear();
    this.previewSqlText = "";
    this.editingCell = null;
    this.savePendingToTab();
  }

  addEmptyInsertRow() {
    if (!this.data) return;
    if (this.getSafetyMode() === "ReadOnly") {
      this.hooks.onToast?.("只读模式下禁止新增行", "warn");
      return;
    }
    const rowObj = {};
    for (const col of this.data.columns) {
      if (col.isGenerated || col.isAutoIncrement) continue;
      rowObj[col.name] = { isNull: col.isNullable, value: col.isNullable ? "" : "" };
    }
    this.pendingInserts.push({ values: rowObj });
    this.previewSqlText = "";
    this.render();
  }

  commitInlineEdit(rawVal, forceNull = false, fromBlur = false) {
    if (!this.editingCell || !this.data) return;
    const { kind, rowIdx, colIdx, colName } = this.editingCell;
    const colMeta = this.data.columns[colIdx];
    const isNull = forceNull || (colMeta?.isNullable && rawVal === "NULL");
    const entry = { isNull, value: isNull ? "" : rawVal };

    if (kind === "new") {
      const target = this.pendingInserts[rowIdx];
      if (target) {
        target.values[colName] = entry;
      }
    } else {
      const origCell = this.data.rows?.[rowIdx]?.[colIdx];
      const origIsNull = origCell?.kind === "null";
      const origVal = origIsNull ? "" : origCell?.value ?? "";
      if (isNull === origIsNull && entry.value === origVal) {
        const m = this.pendingUpdates.get(rowIdx);
        if (m) {
          m.delete(colName);
          if (m.size === 0) this.pendingUpdates.delete(rowIdx);
        }
      } else {
        if (!this.pendingUpdates.has(rowIdx)) {
          this.pendingUpdates.set(rowIdx, new Map());
        }
        this.pendingUpdates.get(rowIdx).set(colName, entry);
      }
    }
    this.editingCell = null;
    this.previewSqlText = "";
    this.savePendingToTab();
    if (fromBlur) {
      // blur 时仅延迟到下一个事件循环再刷新 DOM，确保同时点击底部「提交改动」按钮的 click 事件正常触发
      setTimeout(() => {
        if (this.container && !this.editingCell) this.render();
      }, 0);
    } else {
      this.render();
    }
  }

  buildRowPkMap(rowIdx) {
    const pkMap = {};
    const row = this.data?.rows?.[rowIdx];
    if (!row || !this.data?.rowKeyColumns?.length) return pkMap;
    for (const pkCol of this.data.rowKeyColumns) {
      const idx = this.data.columns.findIndex((c) => c.name === pkCol);
      if (idx >= 0) {
        const cell = row[idx];
        pkMap[pkCol] = {
          isNull: cell?.kind === "null",
          value: cell?.kind === "null" ? "" : cell?.value ?? "",
        };
      }
    }
    return pkMap;
  }

  buildMutationPayload(confirmDangerous = false) {
    const updates = [];
    for (const [rowIdx, colChanges] of this.pendingUpdates.entries()) {
      if (this.pendingDeletes.has(rowIdx) || colChanges.size === 0) continue;
      const changesObj = {};
      for (const [colName, cellInput] of colChanges.entries()) {
        changesObj[colName] = cellInput;
      }
      updates.push({
        pk: this.buildRowPkMap(rowIdx),
        changes: changesObj,
      });
    }
    const deletes = [];
    for (const rowIdx of this.pendingDeletes.values()) {
      deletes.push(this.buildRowPkMap(rowIdx));
    }
    const inserts = this.pendingInserts.map((r) => r.values);
    return {
      database: this.tab.meta.database,
      table: this.tab.meta.table,
      inserts,
      updates,
      deletes,
      confirmDangerous,
    };
  }

  async loadRows() {
    if (!appState.activeConnection) return;
    this.loading = true;
    this.render();
    try {
      const res = await api.browseTableRows({
        database: this.tab.meta.database,
        table: this.tab.meta.table,
        page: this.tab.viewState.page || 0,
        pageSize: this.tab.viewState.pageSize || 100,
        sortCol: this.tab.viewState.sortCol || null,
        sortDir: this.tab.viewState.sortDir || "ASC",
        whereClause: this.tab.viewState.whereClause || null,
      });
      this.data = res;
      this.clearAllPending();
      if (res.safetyState) this.hooks.onSafetySync?.(res.safetyState);
      this.hooks.onStatus?.(
        `已加载 ${res.database}.${res.table} 第 ${res.page + 1} 页（${res.rows.length} 行，耗时 ${res.elapsedMs} ms）`
      );
    } catch (e) {
      this.hooks.onMessage?.("加载表数据失败", String(e), true);
    } finally {
      this.loading = false;
      this.savePendingToTab();
      this.render();
    }
  }

  async runExactCount() {
    if (!this.data) return;
    this.hooks.onStatus?.("正在统计精确行数 SELECT COUNT(*)...");
    try {
      const cnt = await api.countTableRows(
        this.tab.meta.database,
        this.tab.meta.table,
        this.tab.viewState.whereClause || null
      );
      this.exactCount = cnt;
      this.savePendingToTab();
      this.render();
      this.hooks.onStatus?.(`精确统计：共 ${cnt} 行`);
    } catch (e) {
      this.hooks.onMessage?.("统计行数失败", String(e), true);
    }
  }

  async previewMutations() {
    try {
      const res = await api.previewTableMutations(this.buildMutationPayload(false));
      this.previewSqlText = res.combinedSql || "-- 暂无待提交修改";
      this.savePendingToTab();
      this.render();
    } catch (e) {
      this.hooks.onMessage?.("生成预览 SQL 失败", String(e), true);
    }
  }

  async submitMutations(confirmDangerous = false) {
    try {
      const out = await api.applyTableMutations(this.buildMutationPayload(confirmDangerous));
      if (out.status === "needs_danger_confirm") {
        this.hooks.onDangerConfirm?.(
          `表数据提交包含删除行或批量改动，请确认以下待执行 SQL：\n\n${out.previewSql}`,
          async () => {
            await this.submitMutations(true);
          },
          "确认执行表数据修改"
        );
        return;
      }
      if (out.safetyState) this.hooks.onSafetySync?.(out.safetyState);
      this.hooks.onStatus?.(out.message);
      this.hooks.onToast?.(out.message);
      await this.loadRows();
    } catch (e) {
      this.hooks.onMessage?.("提交表修改失败", String(e), true);
    }
  }

  openExportModal() {
    if (!this.data) return;
    const cols = this.data.columns.map((c) => ({ name: c.name, typeName: c.typeName }));
    this.hooks.onOpenExport?.({
      database: this.tab.meta.database,
      table: this.tab.meta.table,
      columns: cols,
      rows: this.data.rows || [],
      formatter: formatRowsAs,
    });
  }

  render() {
    if (!this.container || !this.tab) return;
    const { database, table } = this.tab.meta || {};
    const mode = this.getSafetyMode();
    const res = this.data;
    const hasPending = this.hasPendingChanges();

    const banners = [];
    if (res && !res.editable && res.readonlyReason) {
      banners.push(
        `<div class="tdv-banner tdv-banner-warn"><span><strong>只读门禁：</strong>${escapeHtml(res.readonlyReason)}</span></div>`
      );
    }

    const rowCountLabel =
      this.exactCount !== null
        ? `精确共 ${this.exactCount.toLocaleString()} 行`
        : res
        ? `约 ${Number(res.estimatedRows || 0).toLocaleString()} 行（点击右侧精确统计）`
        : "—";

    const toolbarHtml = `
      <div class="tdv-toolbar">
        <span class="tdv-title-badge">${escapeHtml(database)}.${escapeHtml(table)}</span>
        <div class="tdv-where-wrap">
          <input data-tdv-role="where-input" class="tdv-where-input" type="text" placeholder="快捷 WHERE 条件（如 age >= 20 AND name LIKE '张%'）" value="${escapeHtml(this.tab.viewState.whereClause || "")}" />
          <button type="button" class="btn btn-sm btn-ghost" data-tdv-act="apply-where">筛选</button>
          ${this.tab.viewState.whereClause ? `<button type="button" class="btn btn-sm btn-ghost" data-tdv-act="clear-where">清空</button>` : ""}
        </div>
        ${
          this.loading
            ? `<button type="button" class="btn btn-sm btn-danger" data-tdv-act="stop">停止 (KILL QUERY)</button>`
            : `<button type="button" class="btn btn-sm btn-ghost" data-tdv-act="refresh">刷新</button>`
        }
        <button type="button" class="btn btn-sm btn-ghost" data-tdv-act="add-row" ${mode === "ReadOnly" ? "disabled" : ""}>+ 新增行</button>
        <button type="button" class="btn btn-sm btn-ghost" data-tdv-act="design-table">设计表</button>
        <button type="button" class="btn btn-sm btn-ghost" data-tdv-act="export-data" ${!res ? "disabled" : ""}>导出</button>
      </div>
    `;

    let gridHtml = "";
    if (this.loading && !res) {
      gridHtml = `<div class="empty-hint empty-loading" role="status"><span class="loading-spinner"></span><span>正在加载表数据…</span></div>`;
    } else if (!res) {
      gridHtml = `<div class="empty-hint">暂无数据</div>`;
    } else {
      const ths = res.columns
        .map((c) => {
          const isSorted = this.tab.viewState.sortCol === c.name;
          const arrow = isSorted ? (this.tab.viewState.sortDir === "DESC" ? " ▼" : " ▲") : "";
          const pkMark = c.isPk ? `<span class="tree-col-pk">PK</span> ` : "";
          return `<th data-sort-col="${escapeHtml(c.name)}" title="${escapeHtml(c.columnType || c.typeName)}">${pkMark}${escapeHtml(c.name)}<span class="col-type">${escapeHtml(c.typeName)}</span>${arrow ? `<span class="sort-ind">${arrow}</span>` : ""}</th>`;
        })
        .join("");

      const existingRowsHtml = (res.rows || [])
        .map((row, rowIdx) => {
          const isDel = this.pendingDeletes.has(rowIdx);
          const rowUpdMap = this.pendingUpdates.get(rowIdx);
          const tds = res.columns
            .map((col, colIdx) => {
              const isEditing =
                this.editingCell?.kind === "existing" &&
                this.editingCell.rowIdx === rowIdx &&
                this.editingCell.colIdx === colIdx;
              const pendingCell = rowUpdMap?.get(col.name);
              const origCell = row[colIdx];
              const displayIsNull = pendingCell ? pendingCell.isNull : origCell?.kind === "null";
              const displayVal = pendingCell ? pendingCell.value : origCell?.value ?? "";
              const isTrunc = Boolean(res.cellTruncated?.[rowIdx]?.[colIdx]);
              const canEdit = this.isEffectiveEditable() && col.editable && !isTrunc;
              const cls = [
                pendingCell ? "tdv-cell-dirty" : "",
                canEdit ? "tdv-cell-editable" : "tdv-cell-ro",
              ]
                .filter(Boolean)
                .join(" ");

              if (isEditing) {
                const editVal = displayIsNull ? "" : displayVal;
                return `<td class="${cls}" data-row-idx="${rowIdx}" data-col-idx="${colIdx}"><input class="tdv-inline-editor" type="text" value="${escapeHtml(editVal)}" /></td>`;
              }

              let inner = "";
              let showPeekBtn = false;
              if (displayIsNull) {
                inner = `<span class="cell-null">NULL</span>`;
              } else if (!pendingCell && origCell?.kind === "blob") {
                inner = `<span class="cell-blob">${escapeHtml(origCell.value)}</span>`;
              } else if (displayVal === "") {
                inner = `<span class="cell-empty-str">""</span>`;
              } else {
                inner = escapeHtml(displayVal);
                if (isTrunc || displayVal.length > 48 || displayVal.includes("\n") || displayVal.startsWith("{") || displayVal.startsWith("[")) {
                  showPeekBtn = true;
                }
              }
              const tdCls = [cls, showPeekBtn ? "cell-has-peek" : ""].filter(Boolean).join(" ");
              const peekHtml = showPeekBtn
                ? `<button type="button" class="cell-peek-trigger" title="速览完整内容" aria-label="速览完整内容">⤢</button>`
                : "";
              return `<td class="${tdCls}" data-row-idx="${rowIdx}" data-col-idx="${colIdx}" title="${escapeHtml(displayIsNull ? "NULL" : displayVal)}">${inner}${peekHtml}</td>`;
            })
            .join("");

          const actionBtn =
            this.isEffectiveEditable()
              ? `<button type="button" class="btn btn-sm btn-ghost" data-tdv-act="toggle-delete-row" data-row-idx="${rowIdx}" title="${isDel ? "撤销删行标记" : "标记删除该行"}">${isDel ? "撤销" : "删"}</button>`
              : "—";
          return `<tr class="${isDel ? "tdv-row-deleted" : ""}"><td class="tdv-row-actions-col">${actionBtn}</td>${tds}</tr>`;
        })
        .join("");

      const newRowsHtml = this.pendingInserts
        .map((nr, nIdx) => {
          const tds = res.columns
            .map((col, colIdx) => {
              const isEditing =
                this.editingCell?.kind === "new" &&
                this.editingCell.rowIdx === nIdx &&
                this.editingCell.colIdx === colIdx;
              const entry = nr.values[col.name];
              if (col.isAutoIncrement && !entry) {
                return `<td class="tdv-cell-ro" data-new-idx="${nIdx}" data-col-idx="${colIdx}"><span class="cell-null">AUTO</span></td>`;
              }
              if (col.isGenerated) {
                return `<td class="tdv-cell-ro" data-new-idx="${nIdx}" data-col-idx="${colIdx}"><span class="cell-null">GEN</span></td>`;
              }
              const isNull = entry ? entry.isNull : col.isNullable;
              const val = entry ? entry.value : "";
              if (isEditing) {
                return `<td class="tdv-cell-editable" data-new-idx="${nIdx}" data-col-idx="${colIdx}"><input class="tdv-inline-editor" type="text" value="${escapeHtml(isNull ? "" : val)}" /></td>`;
              }
              const inner = isNull ? `<span class="cell-null">NULL</span>` : val === "" ? `<span class="cell-empty-str">""</span>` : escapeHtml(val);
              return `<td class="tdv-cell-editable tdv-cell-dirty" data-new-idx="${nIdx}" data-col-idx="${colIdx}">${inner}</td>`;
            })
            .join("");
          return `<tr class="tdv-row-new"><td class="tdv-row-actions-col"><button type="button" class="btn btn-sm btn-ghost" data-tdv-act="remove-new-row" data-new-idx="${nIdx}">移除</button></td>${tds}</tr>`;
        })
        .join("");

      gridHtml = `
        <table class="tdv-table">
          <thead><tr><th class="tdv-row-actions-col">操作</th>${ths}</tr></thead>
          <tbody>${newRowsHtml}${existingRowsHtml}</tbody>
        </table>
      `;
    }

    const previewBoxHtml = this.previewSqlText
      ? `<div class="tdv-preview-box"><div class="text-xs text-muted">待执行 SQL 变更预览：</div><pre class="tdv-preview-pre">${escapeHtml(this.previewSqlText)}</pre></div>`
      : "";

    const footerHtml = `
      <div class="tdv-footer tabular-nums">
        <button type="button" class="btn btn-sm btn-ghost" data-tdv-act="prev-page" ${!res || res.page <= 0 || this.loading ? "disabled" : ""}>上一页</button>
        <span>第 ${(res?.page ?? 0) + 1} 页</span>
        <button type="button" class="btn btn-sm btn-ghost" data-tdv-act="next-page" ${!res?.hasMore || this.loading ? "disabled" : ""}>下一页</button>
        <select data-tdv-role="page-size" class="select-compact" aria-label="每页行数">
          ${[50, 100, 200, 500]
            .map((n) => `<option value="${n}" ${(this.tab.viewState.pageSize || 100) === n ? "selected" : ""}>${n} 行/页</option>`)
            .join("")}
        </select>
        <span>${escapeHtml(rowCountLabel)}</span>
        <button type="button" class="btn btn-sm btn-ghost" data-tdv-act="exact-count" ${!res ? "disabled" : ""}>精确 COUNT(*)</button>
        <span class="spacer"></span>
        ${
          hasPending
            ? `
          <button type="button" class="btn btn-sm btn-ghost" data-tdv-act="preview-sql">预览 SQL</button>
          <button type="button" class="btn btn-sm btn-ghost" data-tdv-act="discard-all">撤销改动</button>
          <button type="button" class="btn btn-sm btn-primary" data-tdv-act="commit-mutations" ${mode === "ReadOnly" ? "disabled" : ""}>${mode === "Sandbox" ? "写入沙盒事务" : "提交改动"}</button>
        `
            : `<span class="text-xs text-muted">${this.isEffectiveEditable() ? "双击单元格编辑 · Enter 保存 · Esc 取消" : "只读浏览态"}</span>`
        }
      </div>
    `;

    const prevWrap = this.container.querySelector(".tdv-grid-wrap");
    const savedScrollTop = prevWrap ? prevWrap.scrollTop : 0;
    const savedScrollLeft = prevWrap ? prevWrap.scrollLeft : 0;

    this.container.innerHTML = `<div class="tdv-root">${toolbarHtml}${banners.join("")}<div class="tdv-grid-wrap">${gridHtml}</div>${previewBoxHtml}${footerHtml}</div>`;
    const nextWrap = this.container.querySelector(".tdv-grid-wrap");
    if (nextWrap) {
      nextWrap.scrollTop = savedScrollTop;
      nextWrap.scrollLeft = savedScrollLeft;
    }
    if (this.editingCell) {
      const inp = this.container.querySelector(".tdv-inline-editor");
      inp?.focus();
      inp?.select();
    }
  }
}
