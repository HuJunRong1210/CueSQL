import { api } from "./api.js";
import { escapeMysqlIdent } from "./export-utils.js";

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatBytes(rawBytes) {
  const n = Number(rawBytes || 0);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let val = n;
  let u = 0;
  while (val >= 1024 && u < units.length - 1) {
    val /= 1024;
    u += 1;
  }
  return u === 0 ? `${Math.round(val)} B` : `${val.toFixed(val >= 100 ? 0 : val >= 10 ? 1 : 2)} ${units[u]}`;
}

function formatIntStr(raw) {
  const s = String(raw ?? "0").trim();
  if (!/^\d+$/.test(s)) return s || "0";
  return s.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function compareUnsignedIntStr(a, b) {
  const sa = String(a || "0").replace(/[^\d]/g, "").replace(/^0+/, "") || "0";
  const sb = String(b || "0").replace(/[^\d]/g, "").replace(/^0+/, "") || "0";
  if (sa.length !== sb.length) return sa.length < sb.length ? -1 : 1;
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

export class DbOverviewView {
  constructor() {
    this.host = null;
    this.tab = null;
    this.hooks = null;
    this.data = null;
    this.sortKey = "name";
    this.sortDir = 1; // 1 asc, -1 desc
    this.filterText = "";
    this.createExpanded = false;
    this.grantsExpanded = false;
    this.destroyed = false;
  }

  mount(host, { tab, hooks }) {
    this.host = host;
    this.tab = tab;
    this.hooks = hooks || {};
    this.destroyed = false;
    this.renderShell();
    this.load();
  }

  unmount() {
    this.destroyed = true;
    if (this.host) {
      this.host.innerHTML = "";
    }
    this.host = null;
  }

  renderShell() {
    if (!this.host) return;
    const db = this.tab?.meta?.database || "";
    this.host.innerHTML = `
      <div class="dbov-root">
        <div class="dbov-toolbar">
          <div class="dbov-title-wrap">
            <span class="dbov-title">${escapeHtml(db)}</span>
            <span id="dbov-sys-badge" class="dbov-sys-badge hidden">系统库 · 仅只读保护</span>
          </div>
          <span class="spacer"></span>
          <button type="button" class="btn btn-sm btn-ghost" data-dbov-act="refresh">刷新</button>
          <button type="button" class="btn btn-sm btn-ghost" data-dbov-act="edit-charset">字符集 / 排序规则</button>
          <button type="button" class="btn btn-sm btn-ghost" data-dbov-act="export">导出整库</button>
          <button type="button" class="btn btn-sm btn-ghost" data-dbov-act="new-table">新建表</button>
          <button type="button" class="btn btn-sm btn-ghost" data-dbov-act="new-query">新建查询</button>
          <button type="button" class="btn btn-sm btn-ghost" data-dbov-act="sqlcmd">SQL CMD</button>
          <button type="button" class="btn btn-sm btn-ghost dbov-btn-danger" data-dbov-act="clear-db">清空库…</button>
          <button type="button" class="btn btn-sm btn-danger" data-dbov-act="drop-db">删除库…</button>
        </div>
        <div class="dbov-scroll">
          <div id="dbov-content" class="dbov-content">
            <div class="dbov-loading">正在读取数据库概览信息…</div>
          </div>
        </div>
      </div>
    `;

    this.host.addEventListener("click", (ev) => {
      const actBtn = ev.target.closest("[data-dbov-act]");
      if (actBtn) {
        this.handleAction(actBtn.dataset.dbovAct);
        return;
      }
      const sortTh = ev.target.closest("th[data-dbov-sort]");
      if (sortTh) {
        const key = sortTh.dataset.dbovSort;
        if (this.sortKey === key) this.sortDir = -this.sortDir;
        else {
          this.sortKey = key;
          this.sortDir = key === "name" || key === "engine" || key === "tableType" ? 1 : -1;
        }
        this.renderTableList();
        return;
      }
      const openDataEl = ev.target.closest("[data-dbov-open-data]");
      if (openDataEl) {
        this.hooks.onOpenTableData?.(this.tab.meta.database, openDataEl.dataset.dbovOpenData);
        return;
      }
      const openDesignEl = ev.target.closest("[data-dbov-open-design]");
      if (openDesignEl) {
        this.hooks.onOpenTableDesign?.(this.tab.meta.database, openDesignEl.dataset.dbovOpenDesign, false);
        return;
      }
      const toggleEl = ev.target.closest("[data-dbov-toggle]");
      if (toggleEl) {
        const which = toggleEl.dataset.dbovToggle;
        if (which === "create") this.createExpanded = !this.createExpanded;
        if (which === "grants") this.grantsExpanded = !this.grantsExpanded;
        this.renderBody();
      }
    });

    this.host.addEventListener("input", (ev) => {
      if (ev.target && ev.target.id === "dbov-filter-input") {
        this.filterText = ev.target.value || "";
        this.renderTableList();
      }
    });
  }

  async load() {
    const db = this.tab?.meta?.database;
    if (!db || !this.host) return;
    const contentEl = this.host.querySelector("#dbov-content");
    if (contentEl) contentEl.innerHTML = `<div class="dbov-loading">正在读取数据库「${escapeHtml(db)}」概览…</div>`;
    try {
      const data = await api.getDatabaseOverview(db);
      if (this.destroyed || !this.host) return;
      this.data = data;
      this.syncToolbarGuards();
      this.renderBody();
    } catch (e) {
      if (this.destroyed || !this.host) return;
      if (contentEl) {
        contentEl.innerHTML = `<div class="dbov-error">读取数据库概览失败：${escapeHtml(String(e))}</div>`;
      }
    }
  }

  syncToolbarGuards() {
    if (!this.host || !this.data) return;
    const isSys = Boolean(this.data.isSystem);
    this.host.querySelector("#dbov-sys-badge")?.classList.toggle("hidden", !isSys);
    const editBtn = this.host.querySelector('[data-dbov-act="edit-charset"]');
    const clearBtn = this.host.querySelector('[data-dbov-act="clear-db"]');
    const dropBtn = this.host.querySelector('[data-dbov-act="drop-db"]');
    if (editBtn) editBtn.disabled = isSys;
    if (clearBtn) clearBtn.disabled = isSys;
    if (dropBtn) dropBtn.disabled = isSys;
  }

  getSortedFilteredTables() {
    const rows = Array.isArray(this.data?.tables) ? this.data.tables.slice() : [];
    const q = this.filterText.trim().toLowerCase();
    const filtered = q
      ? rows.filter((t) =>
          `${t.name} ${t.engine} ${t.comment} ${t.collation}`.toLowerCase().includes(q)
        )
      : rows;
    const dir = this.sortDir;
    const key = this.sortKey;
    filtered.sort((a, b) => {
      if (key === "estimatedRows" || key === "dataBytes" || key === "indexBytes" || key === "totalBytes") {
        return compareUnsignedIntStr(a[key], b[key]) * dir;
      }
      return String(a[key] || "").localeCompare(String(b[key] || ""), "zh-CN") * dir;
    });
    return filtered;
  }

  renderBody() {
    const contentEl = this.host?.querySelector("#dbov-content");
    if (!contentEl || !this.data) return;
    const d = this.data;
    const grantsBody = d.grantsNote
      ? `<div class="text-xs text-muted">${escapeHtml(d.grantsNote)}</div>`
      : d.grants && d.grants.length
      ? `<pre class="msg-pre info dbov-pre">${escapeHtml(d.grants.join("\n"))}</pre>`
      : `<div class="text-xs text-muted">未返回权限记录</div>`;

    contentEl.innerHTML = `
      <div class="dbov-metrics">
        <div class="dbov-metric-card">
          <div class="dbov-metric-label">默认字符集 / 排序规则</div>
          <div class="dbov-metric-val">${escapeHtml(d.charset || "—")}</div>
          <div class="dbov-metric-sub">${escapeHtml(d.collation || "—")}</div>
        </div>
        <div class="dbov-metric-card">
          <div class="dbov-metric-label">对象统计</div>
          <div class="dbov-metric-val">${Number(d.tableCount || 0)} 表 · ${Number(d.viewCount || 0)} 视图</div>
          <div class="dbov-metric-sub">过程/函数 ${Number(d.routineCount || 0)} · 触发器 ${Number(d.triggerCount || 0)} · 事件 ${Number(d.eventCount || 0)}</div>
        </div>
        <div class="dbov-metric-card">
          <div class="dbov-metric-label">总占用空间（数据 + 索引）</div>
          <div class="dbov-metric-val">${escapeHtml(formatBytes(d.totalBytes))}</div>
          <div class="dbov-metric-sub">数据 ${escapeHtml(formatBytes(d.totalDataBytes))} · 索引 ${escapeHtml(formatBytes(d.totalIndexBytes))}</div>
        </div>
        <div class="dbov-metric-card">
          <div class="dbov-metric-label">估算总行数</div>
          <div class="dbov-metric-val">${escapeHtml(formatIntStr(d.totalEstimatedRows))}</div>
          <div class="dbov-metric-sub">InnoDB 为统计采样估算值</div>
        </div>
      </div>

      <div class="dbov-section">
        <div class="dbov-section-head">
          <h4>数据表与视图清单（${d.tables?.length || 0}）</h4>
          <input id="dbov-filter-input" class="dbov-filter-input" type="search" placeholder="筛选表名 / 引擎 / 注释…" value="${escapeHtml(this.filterText)}" />
        </div>
        <div id="dbov-table-wrap" class="dbov-table-wrap"></div>
      </div>

      <div class="dbov-section">
        <div class="dbov-section-head dbov-collapsible" data-dbov-toggle="create">
          <h4>${this.createExpanded ? "▾" : "▸"} 建库语句（SHOW CREATE DATABASE）</h4>
          <div class="dbov-inline-actions" onclick="event.stopPropagation()">
            <button type="button" class="btn btn-sm btn-ghost" data-dbov-act="copy-create">复制 SQL</button>
            <button type="button" class="btn btn-sm btn-ghost" data-dbov-act="send-create">发送到新查询</button>
          </div>
        </div>
        ${this.createExpanded ? `<pre class="msg-pre info dbov-pre">${escapeHtml(d.createSql || "未能读取建库语句")}</pre>` : ""}
      </div>

      <div class="dbov-section">
        <div class="dbov-section-head dbov-collapsible" data-dbov-toggle="grants">
          <h4>${this.grantsExpanded ? "▾" : "▸"} 当前账号权限摘要（SHOW GRANTS）</h4>
        </div>
        ${this.grantsExpanded ? grantsBody : ""}
      </div>
    `;
    this.renderTableList();
  }

  renderTableList() {
    const wrap = this.host?.querySelector("#dbov-table-wrap");
    if (!wrap || !this.data) return;
    const rows = this.getSortedFilteredTables();
    if (!rows.length) {
      wrap.innerHTML = `<div class="dbov-empty">当前数据库暂无匹配的数据表或视图</div>`;
      return;
    }
    const arrow = (k) => (this.sortKey === k ? (this.sortDir > 0 ? " ▲" : " ▼") : "");
    wrap.innerHTML = `
      <table class="result-table dbov-table">
        <thead>
          <tr>
            <th data-dbov-sort="name">表名${arrow("name")}</th>
            <th data-dbov-sort="tableType">类型${arrow("tableType")}</th>
            <th data-dbov-sort="engine">引擎${arrow("engine")}</th>
            <th data-dbov-sort="estimatedRows">估算行数${arrow("estimatedRows")}</th>
            <th data-dbov-sort="dataBytes">数据体积${arrow("dataBytes")}</th>
            <th data-dbov-sort="indexBytes">索引体积${arrow("indexBytes")}</th>
            <th data-dbov-sort="collation">排序规则${arrow("collation")}</th>
            <th>注释</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          ${rows
            .map((t) => {
              const isView = String(t.tableType || "").toUpperCase().includes("VIEW");
              return `
                <tr>
                  <td><button type="button" class="dbov-link-btn" data-dbov-open-data="${escapeHtml(t.name)}">${escapeHtml(t.name)}</button></td>
                  <td>${isView ? "视图" : "基表"}</td>
                  <td>${escapeHtml(t.engine || "—")}</td>
                  <td class="tabular-nums">${isView ? "—" : escapeHtml(formatIntStr(t.estimatedRows))}</td>
                  <td class="tabular-nums">${isView ? "—" : escapeHtml(formatBytes(t.dataBytes))}</td>
                  <td class="tabular-nums">${isView ? "—" : escapeHtml(formatBytes(t.indexBytes))}</td>
                  <td>${escapeHtml(t.collation || "—")}</td>
                  <td class="dbov-comment-cell" title="${escapeHtml(t.comment || "")}">${escapeHtml(t.comment || "")}</td>
                  <td class="dbov-op-cell">
                    <button type="button" class="btn btn-sm btn-ghost" data-dbov-open-data="${escapeHtml(t.name)}">数据</button>
                    ${isView ? "" : `<button type="button" class="btn btn-sm btn-ghost" data-dbov-open-design="${escapeHtml(t.name)}">设计</button>`}
                  </td>
                </tr>
              `;
            })
            .join("")}
        </tbody>
      </table>
    `;
  }

  async handleAction(act) {
    const db = this.tab?.meta?.database;
    if (!db) return;
    if (act === "refresh") {
      await this.load();
    } else if (act === "edit-charset") {
      this.hooks.onEditDatabaseCharset?.({
        database: db,
        charset: this.data?.charset || "utf8mb4",
        collation: this.data?.collation || "utf8mb4_unicode_ci",
        onDone: () => this.load(),
      });
    } else if (act === "export") {
      this.hooks.onOpenExport?.({
        mode: "db-or-table",
        database: db,
        table: null,
        defaultFormat: "sql",
      });
    } else if (act === "new-table") {
      this.hooks.onOpenTableDesign?.(db, "new_table", true);
    } else if (act === "new-query") {
      this.hooks.onNewQueryInDb?.(db);
    } else if (act === "sqlcmd") {
      this.hooks.onOpenSqlCmd?.(db);
    } else if (act === "clear-db") {
      this.hooks.onClearDatabase?.(db, this.data?.tableCount || 0, () => this.load());
    } else if (act === "drop-db") {
      this.hooks.onDropDatabase?.(db, this.data?.tableCount || 0);
    } else if (act === "copy-create") {
      const sql = this.data?.createSql || `SHOW CREATE DATABASE ${escapeMysqlIdent(db)};`;
      try {
        await navigator.clipboard.writeText(sql);
        this.hooks.onToast?.("已复制建库语句", "success");
      } catch {
        this.hooks.onToast?.("剪贴板写入失败", "warn");
      }
    } else if (act === "send-create") {
      const sql = this.data?.createSql
        ? `${this.data.createSql};`
        : `SHOW CREATE DATABASE ${escapeMysqlIdent(db)};`;
      this.hooks.onNewQueryWithSql?.(`DDL · ${db}`, sql);
    }
  }
}
