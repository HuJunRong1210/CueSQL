import { api } from "./api.js";
import { appState } from "./state.js";
import { createRafThrottled } from "./motion.js";

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * 轻量纯原生 SVG ER 关系图视图：
 * - 实现 mount(container, state) / update(nextState) / unmount()
 * - 支持拖动画布平移、滚轮居中缩放、拖拽单个表节点并实时重算连线、点击高亮关联边、双击打开表数据
 */
export class ErDiagramView {
  constructor() {
    this.container = null;
    this.ac = null;
    this.tab = null;
    this.hooks = {};
    this.loading = false;
    this.graph = null;
    this.positions = new Map(); // tableName -> { x, y, w, h }
    this.pan = { x: 40, y: 40 };
    this.zoom = 1;
    this.selectedTable = null;
    this.dragState = null; // { mode: "pan"|"node", table?, startX, startY, origX, origY }
  }

  mount(container, state) {
    this.unmount();
    this.container = container;
    this.tab = state.tab;
    this.hooks = state.hooks || {};
    this.ac = new AbortController();
    const { signal } = this.ac;

    this.selectedTable = this.tab.viewState.selectedTable || this.tab.meta?.focusTable || null;
    if (this.tab.viewState.pan) this.pan = { ...this.tab.viewState.pan };
    if (this.tab.viewState.zoom) this.zoom = this.tab.viewState.zoom;

    this.bindEvents(signal);

    if (this.tab.viewState.graph) {
      this.graph = this.tab.viewState.graph;
      if (this.tab.viewState.positions) {
        this.positions = new Map(this.tab.viewState.positions);
      } else {
        this.computeInitialLayout();
      }
      this.render();
    } else {
      this.render();
      this.loadGraph();
    }
  }

  update(nextState = {}) {
    if (nextState.tab && nextState.tab !== this.tab) {
      this.tab = nextState.tab;
      this.graph = this.tab.viewState.graph || null;
    }
    this.render();
  }

  unmount() {
    this.saveState();
    if (this.ac) {
      this.ac.abort();
      this.ac = null;
    }
    if (this.container) {
      this.container.replaceChildren();
    }
    this.dragState = null;
    this.container = null;
  }

  saveState() {
    if (!this.tab) return;
    this.tab.viewState.graph = this.graph;
    this.tab.viewState.positions = Array.from(this.positions.entries());
    this.tab.viewState.pan = { ...this.pan };
    this.tab.viewState.zoom = this.zoom;
    this.tab.viewState.selectedTable = this.selectedTable;
  }

  async loadGraph() {
    if (!appState.activeConnection) return;
    this.loading = true;
    this.render();
    try {
      const g = await api.fetchDatabaseErGraph(this.tab.meta.database);
      this.graph = g;
      this.computeInitialLayout();
      this.saveState();
      this.hooks.onStatus?.(
        `已生成 \`${g.database}\` ER 关系图（${g.tables.length} 张表，${g.relations.length} 条外键关联）`
      );
    } catch (e) {
      this.hooks.onMessage?.("加载 ER 关系图失败", String(e), true);
    } finally {
      this.loading = false;
      this.render();
    }
  }

  computeInitialLayout() {
    this.positions.clear();
    if (!this.graph) return;
    const tables = this.graph.tables || [];
    const rels = this.graph.relations || [];

    // 有关联的表优先排在前排，孤立表接续网格排布，避免大跨度交叉连线
    const degree = new Map();
    for (const r of rels) {
      degree.set(r.fromTable, (degree.get(r.fromTable) || 0) + 1);
      degree.set(r.toTable, (degree.get(r.toTable) || 0) + 1);
    }
    const ordered = [...tables].sort((a, b) => (degree.get(b.name) || 0) - (degree.get(a.name) || 0));

    const colsPerRow = Math.max(2, Math.min(4, Math.ceil(Math.sqrt(ordered.length))));
    const gapX = 290;
    let curY = 24;
    let rowMaxH = 0;

    ordered.forEach((tbl, idx) => {
      const colSlot = idx % colsPerRow;
      if (idx > 0 && colSlot === 0) {
        curY += rowMaxH + 46;
        rowMaxH = 0;
      }
      const visibleCols = Math.min(12, tbl.columns?.length || 1);
      const h = 34 + visibleCols * 20 + (tbl.columns?.length > 12 ? 18 : 8);
      rowMaxH = Math.max(rowMaxH, h);
      this.positions.set(tbl.name, {
        x: 24 + colSlot * gapX,
        y: curY,
        w: 232,
        h,
      });
    });
  }

  bindEvents(signal) {
    this.container.addEventListener(
      "click",
      async (ev) => {
        const actBtn = ev.target.closest("[data-erd-act]");
        if (actBtn) {
          const act = actBtn.dataset.erdAct;
          if (act === "refresh") {
            await this.loadGraph();
          } else if (act === "zoom-in") {
            this.zoom = Math.min(2.2, +(this.zoom * 1.18).toFixed(2));
            this.applyViewportTransform();
          } else if (act === "zoom-out") {
            this.zoom = Math.max(0.35, +(this.zoom / 1.18).toFixed(2));
            this.applyViewportTransform();
          } else if (act === "fit") {
            this.computeInitialLayout();
            this.pan = { x: 40, y: 40 };
            this.zoom = 1;
            this.render();
          } else if (act === "open-selected" && this.selectedTable) {
            this.hooks.onOpenTableData?.(this.tab.meta.database, this.selectedTable);
          }
          return;
        }
        const nodeGroup = ev.target.closest(".erd-node-group[data-table-name]");
        if (nodeGroup) {
          this.selectedTable = nodeGroup.dataset.tableName;
          this.saveState();
          this.render();
        }
      },
      { signal }
    );

    this.container.addEventListener(
      "dblclick",
      (ev) => {
        const nodeGroup = ev.target.closest(".erd-node-group[data-table-name]");
        if (nodeGroup) {
          this.hooks.onOpenTableData?.(this.tab.meta.database, nodeGroup.dataset.tableName);
        }
      },
      { signal }
    );

    this.container.addEventListener(
      "mousedown",
      (ev) => {
        if (ev.button !== 0) return;
        const wrap = ev.target.closest(".erd-canvas-wrap");
        if (!wrap) return;
        const nodeGroup = ev.target.closest(".erd-node-group[data-table-name]");
        if (nodeGroup) {
          const tname = nodeGroup.dataset.tableName;
          const pos = this.positions.get(tname);
          if (!pos) return;
          this.selectedTable = tname;
          this.dragState = {
            mode: "node",
            table: tname,
            startX: ev.clientX,
            startY: ev.clientY,
            origX: pos.x,
            origY: pos.y,
          };
          ev.preventDefault();
        } else {
          this.dragState = {
            mode: "pan",
            startX: ev.clientX,
            startY: ev.clientY,
            origX: this.pan.x,
            origY: this.pan.y,
          };
          wrap.classList.add("is-panning");
        }
      },
      { signal }
    );

    const onMouseMove = createRafThrottled((ev) => {
      if (!this.dragState || !this.container) return;
      const dx = ev.clientX - this.dragState.startX;
      const dy = ev.clientY - this.dragState.startY;
      if (this.dragState.mode === "pan") {
        this.pan.x = this.dragState.origX + dx;
        this.pan.y = this.dragState.origY + dy;
        this.applyViewportTransform();
      } else if (this.dragState.mode === "node") {
        const pos = this.positions.get(this.dragState.table);
        if (pos) {
          pos.x = Math.round(this.dragState.origX + dx / this.zoom);
          pos.y = Math.round(this.dragState.origY + dy / this.zoom);
          this.renderSvgContentOnly();
        }
      }
    });
    signal.addEventListener("abort", () => onMouseMove.cancel(), { once: true });
    window.addEventListener("mousemove", onMouseMove, { signal });

    window.addEventListener(
      "mouseup",
      () => {
        if (this.dragState) {
          this.dragState = null;
          this.container?.querySelector(".erd-canvas-wrap")?.classList.remove("is-panning");
          this.saveState();
        }
      },
      { signal }
    );

    this.container.addEventListener(
      "wheel",
      (ev) => {
        const wrap = ev.target.closest(".erd-canvas-wrap");
        if (!wrap) return;
        ev.preventDefault();
        const rect = wrap.getBoundingClientRect();
        const mx = ev.clientX - rect.left;
        const my = ev.clientY - rect.top;
        const factor = ev.deltaY < 0 ? 1.1 : 0.9;
        const nextZoom = Math.min(2.2, Math.max(0.35, this.zoom * factor));
        const ratio = nextZoom / this.zoom;
        this.pan.x = mx - (mx - this.pan.x) * ratio;
        this.pan.y = my - (my - this.pan.y) * ratio;
        this.zoom = +nextZoom.toFixed(3);
        this.applyViewportTransform();
      },
      { passive: false, signal }
    );
  }

  applyViewportTransform() {
    const vp = this.container?.querySelector('[data-erd-role="viewport"]');
    if (vp) {
      vp.setAttribute("transform", `translate(${this.pan.x}, ${this.pan.y}) scale(${this.zoom})`);
    }
    const label = this.container?.querySelector('[data-erd-role="zoom-label"]');
    if (label) {
      label.textContent = `${Math.round(this.zoom * 100)}%`;
    }
  }

  buildEdgePathSvg(rel) {
    const fromPos = this.positions.get(rel.fromTable);
    const toPos = this.positions.get(rel.toTable);
    if (!fromPos || !toPos) return "";
    const fromRight = fromPos.x < toPos.x;
    const x1 = fromRight ? fromPos.x + fromPos.w : fromPos.x;
    const y1 = fromPos.y + fromPos.h / 2;
    const x2 = fromRight ? toPos.x : toPos.x + toPos.w;
    const y2 = toPos.y + toPos.h / 2;
    const cx = Math.max(48, Math.abs(x2 - x1) * 0.45);
    const c1x = fromRight ? x1 + cx : x1 - cx;
    const c2x = fromRight ? x2 - cx : x2 + cx;
    const highlighted =
      this.selectedTable &&
      (rel.fromTable === this.selectedTable || rel.toTable === this.selectedTable);
    const cls = highlighted ? "erd-edge is-highlighted" : "erd-edge";
    const title = `${rel.fromTable}.${rel.fromColumn} → ${rel.toTable}.${rel.toColumn} (${rel.constraintName})`;
    return `<g><path class="${cls}" d="M ${x1} ${y1} C ${c1x} ${y1}, ${c2x} ${y2}, ${x2} ${y2}" marker-end="url(#erd-arrow)"><title>${escapeHtml(title)}</title></path></g>`;
  }

  buildSvgInnerHtml() {
    if (!this.graph) return "";
    const edgesHtml = (this.graph.relations || [])
      .map((rel) => this.buildEdgePathSvg(rel))
      .join("");

    const nodesHtml = (this.graph.tables || [])
      .map((tbl) => {
        const pos = this.positions.get(tbl.name) || { x: 20, y: 20, w: 232, h: 120 };
        const isSel = this.selectedTable === tbl.name;
        const maxCols = 12;
        const shownCols = (tbl.columns || []).slice(0, maxCols);
        const colsSvg = shownCols
          .map((c, idx) => {
            const cy = 48 + idx * 20;
            const isPk = c.columnKey?.toUpperCase() === "PRI";
            const badge = isPk ? `<text x="10" y="${cy}" class="erd-pk-badge">PK</text>` : "";
            const nameX = isPk ? 28 : 12;
            const shortName = c.name.length > 16 ? `${c.name.slice(0, 15)}…` : c.name;
            const shortType = (c.dataType || "").toUpperCase();
            return `${badge}<text x="${nameX}" y="${cy}" class="erd-col-text">${escapeHtml(shortName)}</text><text x="${pos.w - 10}" y="${cy}" text-anchor="end" class="erd-col-type">${escapeHtml(shortType)}</text>`;
          })
          .join("");
        const moreSvg =
          (tbl.columns?.length || 0) > maxCols
            ? `<text x="12" y="${pos.h - 8}" class="erd-col-type">… 共 ${tbl.columns.length} 列</text>`
            : "";

        return `
          <g class="erd-node-group ${isSel ? "is-selected" : ""}" data-table-name="${escapeHtml(tbl.name)}" transform="translate(${pos.x}, ${pos.y})">
            <rect class="erd-node-box" width="${pos.w}" height="${pos.h}" rx="8" ry="8" />
            <rect class="erd-node-head" width="${pos.w}" height="30" rx="8" ry="8" />
            <line x1="0" y1="30" x2="${pos.w}" y2="30" stroke="var(--border)" stroke-width="1" />
            <text x="12" y="19" class="erd-node-title">${escapeHtml(tbl.name.length > 22 ? `${tbl.name.slice(0, 21)}…` : tbl.name)}</text>
            ${colsSvg}${moreSvg}
          </g>
        `;
      })
      .join("");

    return `${edgesHtml}${nodesHtml}`;
  }

  renderSvgContentOnly() {
    const vp = this.container?.querySelector('[data-erd-role="viewport"]');
    if (vp) {
      vp.innerHTML = this.buildSvgInnerHtml();
    }
  }

  render() {
    if (!this.container || !this.tab) return;
    const dbName = this.tab.meta?.database || "";
    const toolbar = `
      <div class="erd-toolbar tabular-nums">
        <span class="tdv-title-badge">ER 关系图 · ${escapeHtml(dbName)}</span>
        <span class="text-xs text-muted">${this.graph ? `${this.graph.tables.length} 表 / ${this.graph.relations.length} 条外键` : ""}</span>
        <span class="spacer"></span>
        ${this.selectedTable ? `<button type="button" class="btn btn-sm btn-ghost" data-erd-act="open-selected">打开表数据 (${escapeHtml(this.selectedTable)})</button>` : ""}
        <button type="button" class="btn btn-sm btn-ghost" data-erd-act="zoom-out">-</button>
        <span data-erd-role="zoom-label" class="text-xs">${Math.round(this.zoom * 100)}%</span>
        <button type="button" class="btn btn-sm btn-ghost" data-erd-act="zoom-in">+</button>
        <button type="button" class="btn btn-sm btn-ghost" data-erd-act="fit">重置视图</button>
        <button type="button" class="btn btn-sm btn-ghost" data-erd-act="refresh" ${this.loading ? "disabled" : ""}>刷新</button>
      </div>
    `;

    let body = "";
    if (this.loading && !this.graph) {
      body = `<div class="empty-hint empty-loading" role="status"><span class="loading-spinner"></span><span>正在分析表结构与外键关系拓扑…</span></div>`;
    } else if (!this.graph || !this.graph.tables.length) {
      body = `<div class="empty-hint">数据库 <strong>${escapeHtml(dbName)}</strong> 暂无数据表可绘制 ER 关系图。</div>`;
    } else {
      body = `
        <div class="erd-canvas-wrap">
          <svg class="erd-svg" xmlns="http://www.w3.org/2000/svg">
            <defs>
              <marker id="erd-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 1 2 L 8 5 L 1 8 z" fill="var(--accent)"></path>
              </marker>
            </defs>
            <g data-erd-role="viewport" transform="translate(${this.pan.x}, ${this.pan.y}) scale(${this.zoom})">
              ${this.buildSvgInnerHtml()}
            </g>
          </svg>
        </div>
      `;
    }

    this.container.innerHTML = `<div class="erd-root">${toolbar}${body}</div>`;
  }
}
