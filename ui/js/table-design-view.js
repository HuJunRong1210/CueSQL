import { api } from "./api.js";
import { appState } from "./state.js";

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * 可视化表设计器（新建 / 修改表）：
 * - 统一实现 mount(container, state) / update(nextState) / unmount()
 * - 使用容器级事件委托 + AbortController 清理监听
 * - 底部常驻 Rust 实时生成的完整属性保留 Diff DDL 预览区与执行按钮（遵循三态安全拦截）
 */
export class TableDesignView {
  constructor() {
    this.container = null;
    this.ac = null;
    this.tab = null;
    this.hooks = {};
    this.loading = false;
    this.draft = null;
    this.previewSql = "";
    this.hasDestructiveDrop = false;
    this.ddlError = "";
    this.subTab = "columns"; // "columns" | "indexes"
    this.debounceTimer = null;
  }

  mount(container, state) {
    this.unmount();
    this.container = container;
    this.tab = state.tab;
    this.hooks = state.hooks || {};
    this.ac = new AbortController();
    const { signal } = this.ac;

    this.bindEvents(signal);

    if (this.tab.viewState.draft) {
      this.draft = this.tab.viewState.draft;
      this.subTab = this.tab.viewState.subTab || "columns";
      this.render();
      this.refreshPreviewDdl();
    } else if (this.tab.meta?.isNew) {
      this.draft = {
        database: this.tab.meta.database,
        table: this.tab.meta.table || "new_table",
        isNew: true,
        engine: "InnoDB",
        collation: "utf8mb4_unicode_ci",
        comment: "",
        origEngine: "InnoDB",
        origComment: "",
        columns: [
          {
            origName: null,
            name: "id",
            columnType: "BIGINT",
            isNullable: false,
            defaultMode: "NONE",
            defaultValue: "",
            autoIncrement: true,
            isPk: true,
            comment: "主键ID",
            charset: null,
            collation: null,
            extra: "auto_increment",
            isGenerated: false,
            deleted: false,
          },
          {
            origName: null,
            name: "name",
            columnType: "VARCHAR(100)",
            isNullable: false,
            defaultMode: "LITERAL",
            defaultValue: "",
            autoIncrement: false,
            isPk: false,
            comment: "名称",
            charset: null,
            collation: null,
            extra: "",
            isGenerated: false,
            deleted: false,
          },
        ],
        indexes: [],
        origColumns: [],
        origIndexes: [],
      };
      this.saveDraftToTab();
      this.render();
      this.refreshPreviewDdl();
    } else {
      this.render();
      this.loadExistingTable();
    }
  }

  update(nextState = {}) {
    if (nextState.tab && nextState.tab !== this.tab) {
      this.tab = nextState.tab;
      this.draft = this.tab.viewState.draft || null;
    }
    this.render();
  }

  unmount() {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.saveDraftToTab();
    if (this.ac) {
      this.ac.abort();
      this.ac = null;
    }
    if (this.container) {
      this.container.replaceChildren();
    }
    this.container = null;
  }

  saveDraftToTab() {
    if (this.tab && this.draft) {
      this.tab.viewState.draft = this.draft;
      this.tab.viewState.subTab = this.subTab;
    }
  }

  async loadExistingTable() {
    this.loading = true;
    this.render();
    try {
      const snap = await api.fetchTableDesign(this.tab.meta.database, this.tab.meta.table);
      this.draft = {
        database: snap.database,
        table: snap.table,
        isNew: false,
        engine: snap.engine || "InnoDB",
        collation: snap.collation || "",
        comment: snap.comment || "",
        origEngine: snap.engine || "InnoDB",
        origComment: snap.comment || "",
        columns: JSON.parse(JSON.stringify(snap.columns)),
        indexes: JSON.parse(JSON.stringify(snap.indexes)),
        origColumns: JSON.parse(JSON.stringify(snap.columns)),
        origIndexes: JSON.parse(JSON.stringify(snap.indexes)),
      };
      this.saveDraftToTab();
      await this.refreshPreviewDdl();
    } catch (e) {
      this.hooks.onMessage?.("读取表设计结构失败", String(e), true);
    } finally {
      this.loading = false;
      this.render();
    }
  }

  schedulePreviewRefresh() {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.refreshPreviewDdl();
    }, 150);
  }

  async refreshPreviewDdl() {
    if (!this.draft) return;
    try {
      const res = await api.generateTableDesignSql(this.draft);
      this.previewSql = res.previewSql || "-- 当前无表结构差异";
      this.hasDestructiveDrop = Boolean(res.hasDestructiveDrop);
      this.ddlError = "";
    } catch (e) {
      this.previewSql = "";
      this.ddlError = String(e);
    }
    this.updateDdlDockOnly();
  }

  updateDdlDockOnly() {
    const pre = this.container?.querySelector('[data-tdev-role="ddl-pre"]');
    const execBtn = this.container?.querySelector('[data-tdev-act="execute"]');
    const mode = appState.safetyState?.mode || "Normal";
    if (pre) {
      pre.textContent = this.ddlError ? `生成 DDL 错误：${this.ddlError}` : this.previewSql || "-- 当前无表结构变更";
    }
    if (execBtn) {
      const blocked = mode !== "Normal" || Boolean(this.ddlError) || !this.previewSql || this.previewSql.startsWith("--");
      execBtn.disabled = blocked;
    }
  }

  bindEvents(signal) {
    this.container.addEventListener(
      "click",
      async (ev) => {
        const subBtn = ev.target.closest("[data-tdev-subtab]");
        if (subBtn) {
          this.subTab = subBtn.dataset.tdevSubtab;
          this.saveDraftToTab();
          this.render();
          return;
        }
        const actEl = ev.target.closest("[data-tdev-act]");
        if (!actEl || !this.draft) return;
        const act = actEl.dataset.tdevAct;

        if (act === "add-col") {
          this.draft.columns.push({
            origName: null,
            name: `col_${this.draft.columns.length + 1}`,
            columnType: "VARCHAR(128)",
            isNullable: true,
            defaultMode: "NONE",
            defaultValue: "",
            autoIncrement: false,
            isPk: false,
            comment: "",
            charset: null,
            collation: null,
            extra: "",
            isGenerated: false,
            deleted: false,
          });
          this.saveDraftToTab();
          this.render();
          this.refreshPreviewDdl();
        } else if (act === "del-col") {
          const idx = Number(actEl.dataset.idx);
          const c = this.draft.columns[idx];
          if (!c) return;
          if (c.origName) {
            c.deleted = !c.deleted;
          } else {
            this.draft.columns.splice(idx, 1);
          }
          this.saveDraftToTab();
          this.render();
          this.refreshPreviewDdl();
        } else if (act === "add-idx") {
          const firstCol = this.draft.columns.find((c) => !c.deleted)?.name || "";
          this.draft.indexes.push({
            origName: null,
            name: `idx_${this.draft.indexes.length + 1}`,
            indexType: "INDEX",
            columns: firstCol ? [firstCol] : [],
            deleted: false,
          });
          this.saveDraftToTab();
          this.render();
          this.refreshPreviewDdl();
        } else if (act === "del-idx") {
          const idx = Number(actEl.dataset.idx);
          const item = this.draft.indexes[idx];
          if (!item) return;
          if (item.origName) item.deleted = !item.deleted;
          else this.draft.indexes.splice(idx, 1);
          this.saveDraftToTab();
          this.render();
          this.refreshPreviewDdl();
        } else if (act === "reload") {
          if (!this.draft.isNew) await this.loadExistingTable();
        } else if (act === "copy-ddl") {
          if (this.previewSql) {
            await navigator.clipboard.writeText(this.previewSql);
            this.hooks.onToast?.("已复制 DDL 语句到剪贴板");
          }
        } else if (act === "execute") {
          await this.executeDesign(false);
        }
      },
      { signal }
    );

    this.container.addEventListener(
      "input",
      (ev) => {
        if (!this.draft) return;
        const metaKey = ev.target.dataset?.tdevMeta;
        if (metaKey) {
          this.draft[metaKey] = ev.target.value;
          if (metaKey === "table" && this.draft.isNew) {
            this.tab.meta.table = ev.target.value;
          }
          this.saveDraftToTab();
          this.schedulePreviewRefresh();
          return;
        }
        const colField = ev.target.dataset?.tdevColField;
        if (colField) {
          const idx = Number(ev.target.dataset.idx);
          const col = this.draft.columns[idx];
          if (!col) return;
          if (ev.target.type === "checkbox") {
            col[colField] = ev.target.checked;
            if (colField === "isPk" && col.isPk) col.isNullable = false;
            if (colField === "autoIncrement" && col.autoIncrement) col.isNullable = false;
          } else {
            col[colField] = ev.target.value;
          }
          this.saveDraftToTab();
          this.schedulePreviewRefresh();
          return;
        }
        const idxField = ev.target.dataset?.tdevIdxField;
        if (idxField) {
          const idx = Number(ev.target.dataset.idx);
          const item = this.draft.indexes[idx];
          if (!item) return;
          if (idxField === "columns") {
            item.columns = ev.target.value
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
          } else {
            item[idxField] = ev.target.value;
          }
          this.saveDraftToTab();
          this.schedulePreviewRefresh();
        }
      },
      { signal }
    );

    this.container.addEventListener(
      "change",
      (ev) => {
        if (!this.draft) return;
        const colField = ev.target.dataset?.tdevColField;
        if (colField === "defaultMode" || colField === "isPk" || colField === "autoIncrement" || colField === "isNullable") {
          this.render();
          this.refreshPreviewDdl();
        }
      },
      { signal }
    );
  }

  async executeDesign(confirmDangerous = false) {
    if (!this.draft) return;
    try {
      const out = await api.executeTableDesign(this.draft, confirmDangerous);
      if (out.status === "needs_danger_confirm") {
        const msg = `${(out.dangerousWarnings || []).map((w) => `• ${w.message}`).join("\n")}\n\n即将执行：\n${this.previewSql}`;
        this.hooks.onDangerConfirm?.(
          msg,
          async () => {
            await this.executeDesign(true);
          },
          "确认执行表结构删除/修改"
        );
        return;
      }
      if (out.status === "diagnosis" && out.diagnosis) {
        this.hooks.onErrorDoctor?.(out.diagnosis);
        return;
      }
      if (out.status === "ok") {
        this.hooks.onToast?.(`表 \`${this.draft.database}\`.\`${this.draft.table}\` 结构保存成功`);
        this.hooks.onStatus?.(`表结构保存成功`);
        this.tab.meta.isNew = false;
        this.tab.meta.table = this.draft.table;
        this.tab.title = `设计 · ${this.draft.table}`;
        this.hooks.onTabsChanged?.();
        await this.loadExistingTable();
      }
    } catch (e) {
      this.hooks.onMessage?.("执行表结构变更被拦截或失败", String(e), true);
    }
  }

  render() {
    if (!this.container) return;
    const mode = appState.safetyState?.mode || "Normal";

    if (this.loading && !this.draft) {
      this.container.innerHTML = `<div class="empty-hint empty-loading" role="status"><span class="loading-spinner"></span><span>正在读取表字段与索引全量元信息…</span></div>`;
      return;
    }
    if (!this.draft) {
      this.container.innerHTML = `<div class="empty-hint">未初始化表设计模型</div>`;
      return;
    }

    const d = this.draft;
    const modeBanner = "";

    const headerBar = `
      <div class="tdev-header-bar">
        <span class="tdev-meta-field">库名：<strong>${escapeHtml(d.database)}</strong></span>
        <label class="tdev-meta-field">表名：
          <input type="text" data-tdev-meta="table" value="${escapeHtml(d.table)}" ${d.isNew ? "" : "readonly"} />
        </label>
        <label class="tdev-meta-field">引擎：
          <select data-tdev-meta="engine">
            ${["InnoDB", "MyISAM", "MEMORY"]
              .map((eng) => `<option value="${eng}" ${d.engine === eng ? "selected" : ""}>${eng}</option>`)
              .join("")}
          </select>
        </label>
        <label class="tdev-meta-field">表注释：
          <input type="text" data-tdev-meta="comment" value="${escapeHtml(d.comment || "")}" placeholder="可选表注释" />
        </label>
        <span class="spacer"></span>
        ${!d.isNew ? `<button type="button" class="btn btn-sm btn-ghost" data-tdev-act="reload">重置为当前库结构</button>` : ""}
      </div>
    `;

    const subTabsHtml = `
      <div class="tdev-subtabs">
        <button type="button" class="tdev-subtab ${this.subTab === "columns" ? "active" : ""}" data-tdev-subtab="columns">字段定义 (${d.columns.filter((c) => !c.deleted).length})</button>
        <button type="button" class="tdev-subtab ${this.subTab === "indexes" ? "active" : ""}" data-tdev-subtab="indexes">索引定义 (${d.indexes.filter((i) => !i.deleted).length})</button>
        <span class="spacer"></span>
        ${
          this.subTab === "columns"
            ? `<button type="button" class="btn btn-sm btn-ghost" data-tdev-act="add-col" style="margin-bottom:4px">+ 新增字段</button>`
            : `<button type="button" class="btn btn-sm btn-ghost" data-tdev-act="add-idx" style="margin-bottom:4px">+ 新增索引</button>`
        }
      </div>
    `;

    let gridHtml = "";
    if (this.subTab === "columns") {
      const rows = d.columns
        .map((c, idx) => {
          const rowCls = c.deleted ? "tdv-row-deleted" : "";
          const dis = c.deleted || c.isGenerated ? "disabled" : "";
          return `
            <tr class="${rowCls}">
              <td><input class="tdev-cell-input" type="text" data-tdev-col-field="name" data-idx="${idx}" value="${escapeHtml(c.name)}" ${dis} /></td>
              <td><input class="tdev-cell-input" type="text" data-tdev-col-field="columnType" data-idx="${idx}" value="${escapeHtml(c.columnType)}" placeholder="VARCHAR(100)" ${dis} /></td>
              <td style="text-align:center"><input type="checkbox" data-tdev-col-field="isNullable" data-idx="${idx}" ${c.isNullable ? "checked" : ""} ${dis || c.isPk || c.autoIncrement ? "disabled" : ""} /></td>
              <td>
                <select class="tdev-cell-select" data-tdev-col-field="defaultMode" data-idx="${idx}" ${dis || c.autoIncrement ? "disabled" : ""}>
                  <option value="NONE" ${c.defaultMode === "NONE" ? "selected" : ""}>无默认</option>
                  <option value="NULL" ${c.defaultMode === "NULL" ? "selected" : ""}>NULL</option>
                  <option value="LITERAL" ${c.defaultMode === "LITERAL" ? "selected" : ""}>字面值</option>
                  <option value="EXPRESSION" ${c.defaultMode === "EXPRESSION" ? "selected" : ""}>表达式</option>
                </select>
              </td>
              <td><input class="tdev-cell-input" type="text" data-tdev-col-field="defaultValue" data-idx="${idx}" value="${escapeHtml(c.defaultValue || "")}" placeholder="${c.defaultMode === "EXPRESSION" ? "CURRENT_TIMESTAMP" : "默认值"}" ${dis || c.autoIncrement || c.defaultMode === "NONE" || c.defaultMode === "NULL" ? "disabled" : ""} /></td>
              <td style="text-align:center"><input type="checkbox" data-tdev-col-field="isPk" data-idx="${idx}" ${c.isPk ? "checked" : ""} ${dis} /></td>
              <td style="text-align:center"><input type="checkbox" data-tdev-col-field="autoIncrement" data-idx="${idx}" ${c.autoIncrement ? "checked" : ""} ${dis} /></td>
              <td><input class="tdev-cell-input" type="text" data-tdev-col-field="comment" data-idx="${idx}" value="${escapeHtml(c.comment || "")}" ${dis} /></td>
              <td style="text-align:center"><button type="button" class="btn btn-sm btn-ghost" data-tdev-act="del-col" data-idx="${idx}">${c.deleted ? "恢复" : "删"}</button></td>
            </tr>
          `;
        })
        .join("");

      gridHtml = `
        <table class="tdev-table">
          <thead>
            <tr>
              <th>字段名</th>
              <th>完整类型（含长度）</th>
              <th>允许空</th>
              <th>默认模式</th>
              <th>默认值 / 表达式</th>
              <th>主键</th>
              <th>自增</th>
              <th>注释</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      `;
    } else {
      const idxRows = d.indexes
        .map((it, idx) => {
          const rowCls = it.deleted ? "tdv-row-deleted" : "";
          const dis = it.deleted ? "disabled" : "";
          return `
            <tr class="${rowCls}">
              <td><input class="tdev-cell-input" type="text" data-tdev-idx-field="name" data-idx="${idx}" value="${escapeHtml(it.name)}" ${dis} /></td>
              <td>
                <select class="tdev-cell-select" data-tdev-idx-field="indexType" data-idx="${idx}" ${dis}>
                  <option value="INDEX" ${it.indexType === "INDEX" ? "selected" : ""}>INDEX (普通)</option>
                  <option value="UNIQUE" ${it.indexType === "UNIQUE" ? "selected" : ""}>UNIQUE (唯一)</option>
                  <option value="FULLTEXT" ${it.indexType === "FULLTEXT" ? "selected" : ""}>FULLTEXT (全文)</option>
                </select>
              </td>
              <td><input class="tdev-cell-input" type="text" data-tdev-idx-field="columns" data-idx="${idx}" value="${escapeHtml((it.columns || []).join(", "))}" placeholder="列1, 列2" ${dis} /></td>
              <td style="text-align:center"><button type="button" class="btn btn-sm btn-ghost" data-tdev-act="del-idx" data-idx="${idx}">${it.deleted ? "恢复" : "删"}</button></td>
            </tr>
          `;
        })
        .join("");
      gridHtml = `
        <table class="tdev-table">
          <thead>
            <tr><th>索引名称</th><th>类型</th><th>包含字段（英文逗号分隔）</th><th>操作</th></tr>
          </thead>
          <tbody>${idxRows || `<tr><td colspan="4" class="text-muted" style="text-align:center;padding:14px">暂无二级索引，点击右上角「+ 新增索引」</td></tr>`}</tbody>
        </table>
      `;
    }

    const blockedExec = mode !== "Normal" || Boolean(this.ddlError) || !this.previewSql || this.previewSql.startsWith("--");
    const ddlDock = `
      <div class="tdev-ddl-dock">
        <div class="tdev-ddl-head">
          <span class="text-xs text-muted">实时 SQL 变更预览（修改字段时自动保留原有属性）：</span>
          <div style="display:flex;gap:6px">
            <button type="button" class="btn btn-sm btn-ghost" data-tdev-act="copy-ddl">复制 DDL</button>
            <button type="button" class="btn btn-sm ${this.hasDestructiveDrop ? "btn-danger" : "btn-primary"}" data-tdev-act="execute" ${blockedExec ? "disabled" : ""}>${d.isNew ? "执行建表 (CREATE TABLE)" : "执行结构变更 (ALTER TABLE)"}</button>
          </div>
        </div>
        <pre data-tdev-role="ddl-pre" class="tdev-ddl-pre">${escapeHtml(this.ddlError ? `生成 DDL 错误：${this.ddlError}` : this.previewSql || "-- 当前无表结构变更")}</pre>
      </div>
    `;

    const prevGrid = this.container.querySelector(".tdev-grid-area");
    const savedScrollTop = prevGrid ? prevGrid.scrollTop : 0;
    const savedScrollLeft = prevGrid ? prevGrid.scrollLeft : 0;

    this.container.innerHTML = `<div class="tdev-root">${modeBanner}${headerBar}${subTabsHtml}<div class="tdev-grid-area">${gridHtml}</div>${ddlDock}</div>`;
    const nextGrid = this.container.querySelector(".tdev-grid-area");
    if (nextGrid) {
      nextGrid.scrollTop = savedScrollTop;
      nextGrid.scrollLeft = savedScrollLeft;
    }
  }
}
