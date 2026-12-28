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
import {
  openSqlImportDialog,
  openMockDataDialog,
  openExportDataDialog,
  openEditDatabaseCharsetDialog,
  openDatabaseDangerDialog,
} from "./modals-v3.js";

const SYSTEM_DBS = new Set(["mysql", "information_schema", "performance_schema", "sys"]);
function isSystemDbName(name) {
  return SYSTEM_DBS.has(String(name || "").trim().toLowerCase());
}

const $ = (id) => document.getElementById(id);

const SVG_DB = `<svg class="tree-svg" viewBox="0 0 16 16" fill="none" aria-hidden="true"><ellipse cx="8" cy="4" rx="5" ry="2" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/><path d="M3 4V12C3 13.1 5.24 14 8 14C10.76 14 13 13.1 13 12V4M3 8C3 9.1 5.24 10 8 10C10.76 10 13 9.1 13 8" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const SVG_TABLE = `<svg class="tree-svg" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.6" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/><path d="M2.2 6.5H13.8M6.5 6.5V13.2" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

export function createSidebarTreeModule(ctx) {
  function beginMetadataLoading() {
    if (!ctx.isLoadingMetadata) ctx.beginTopbarProgress?.();
    ctx.isLoadingMetadata = true;
    if (ctx.metadataLoadTimer) clearTimeout(ctx.metadataLoadTimer);
    ctx.metadataLoadTimer = setTimeout(() => {
      if (ctx.isLoadingMetadata) {
        ctx.isLoadingMetadata = false;
        ctx.endTopbarProgress?.();
        renderSchemaTree();
      }
    }, 10000);
  }

  function finishMetadataLoading() {
    if (ctx.isLoadingMetadata) ctx.endTopbarProgress?.();
    ctx.isLoadingMetadata = false;
    if (ctx.metadataLoadTimer) {
      clearTimeout(ctx.metadataLoadTimer);
      ctx.metadataLoadTimer = null;
    }
  }

  let pendingTreeSnapshot = null;

  function consumePendingTreeSnapshot() {
    const snap = pendingTreeSnapshot;
    pendingTreeSnapshot = null;
    return snap;
  }

  async function refreshSchemaMetadata() {
    if (!appState.activeConnection) return;
    const treeEl = $("schema-tree");
    pendingTreeSnapshot = {
      expandedDbs: new Set(ctx.expandedDbs),
      expandedTables: new Set(ctx.expandedTables),
      selectedKey: ctx.selectedTreeKey,
      scrollTop: treeEl ? treeEl.scrollTop : 0,
    };
    beginMetadataLoading();
    renderSchemaTree();
    ctx.setStatus("正在刷新元数据...");
    try {
      await api.refreshMetadata();
    } catch (e) {
      pendingTreeSnapshot = null;
      finishMetadataLoading();
      renderSchemaTree();
      ctx.showMessageDialog("刷新元数据失败", String(e));
    }
  }


  function focusTreeItemByKey(container, treeKey) {
    if (!treeKey) return;
    const target = container.querySelector(`[data-tree-key="${CSS.escape(treeKey)}"]`);
    if (target) {
      target.focus();
      target.scrollIntoView({ block: "nearest" });
    }
  }

  function focusAdjacentTreeItem(container, currentKey, delta) {
    const items = Array.from(container.querySelectorAll('[role="treeitem"]'));
    if (!items.length) return;
    const idx = items.findIndex((el) => el.dataset.treeKey === currentKey);
    if (idx < 0) {
      const fallback = delta >= 0 ? items[0] : items[items.length - 1];
      fallback?.focus();
      fallback?.scrollIntoView({ block: "nearest" });
      return;
    }
    const next = items[Math.min(items.length - 1, Math.max(0, idx + delta))];
    if (next) {
      next.focus();
      next.scrollIntoView({ block: "nearest" });
    }
  }

  function focusEdgeTreeItem(container, edge) {
    const items = Array.from(container.querySelectorAll('[role="treeitem"]'));
    if (!items.length) return;
    const target = edge === "first" ? items[0] : items[items.length - 1];
    if (target) {
      target.focus();
      target.scrollIntoView({ block: "nearest" });
    }
  }

  function filterLoadedTreeDatabases(dbs) {
    const q = ctx.treeFilterText.trim().toLowerCase();
    if (!q) return dbs;
    return dbs.filter((db) => {
      if (db.toLowerCase().includes(q)) return true;
      const tables = appState.metadata?.tables?.[db] || [];
      return tables.some((t) => {
        if (t.toLowerCase().includes(q)) return true;
        const cols = appState.metadata?.columns?.[`${db}.${t}`] || [];
        return cols.some((c) => c.name.toLowerCase().includes(q));
      });
    });
  }

  function getTreeHooks() {
    return {
      onStatus: ctx.setStatus,
      onToast: ctx.showFluentToast,
      onMessage: ctx.showMessageDialog,
      onShowCellDetail: (title, text, anchorEl = null) => {
        openCellPeekPopover({ title, text, anchorEl });
      },
      onSafetySync: (s) => ctx.updateSafetyUI(s),
      onDangerConfirm: (message, cb, confirmLabel = "确认执行高危操作") => {
        ctx.activeDangerTarget = null;
        ctx.activeDangerCallback = cb;
        $("danger-pre").textContent = message;
        const dangerConfirmBtn = $("btn-danger-confirm");
        if (dangerConfirmBtn) dangerConfirmBtn.textContent = confirmLabel;
        $("dlg-danger-confirm").showModal();
        requestAnimationFrame(() => $("btn-danger-cancel")?.focus());
      },
      onErrorDoctor: (diag) => ctx.openErrorDoctorDialog(diag, null),
      onTabsChanged: () => ctx.renderTabs(),
      onOpenTableData: (database, table) => openTableDataTab(database, table),
      onOpenTableDesign: (database, table, isNew = false) =>
        openTableDesignTab(database, table, isNew),
      onOpenExport: (payload) => openExportDataDialog(payload),
      onNewQueryInDb: (database) => ctx.addNewTab(`查询 · ${database}`, `USE ${escapeMysqlIdent(database)};\n`),
      onNewQueryWithSql: (title, sql) => ctx.addNewTab(title, sql),
      onOpenSqlCmd: (database) => ctx.openSqlCmdTab(database),
      onEditDatabaseCharset: ({ database, charset, collation, onDone }) =>
        openEditDatabaseCharsetDialog({ database, charset, collation, onDone }),
      onClearDatabase: (database, tableCount, onDone) =>
        openDatabaseDangerDialog({
          database,
          mode: "clear",
          tableCount,
          onDone: async () => {
            await refreshSchemaMetadata();
            onDone?.();
          },
        }),
      onDropDatabase: (database, tableCount) =>
        openDatabaseDangerDialog({
          database,
          mode: "drop",
          tableCount,
          onDone: async () => {
            const tabIdx = appState.tabs.findIndex(
              (t) => t.kind === "db-overview" && t.meta?.database === database
            );
            if (tabIdx >= 0) ctx.closeTab(appState.tabs[tabIdx].id);
            await refreshSchemaMetadata();
          },
        }),
    };
  }

  function openDbOverviewTab(database) {
    const existing = appState.tabs.find(
      (t) => t.kind === "db-overview" && t.meta?.database === database
    );
    if (existing) {
      ctx.switchTab(existing.id);
      return;
    }
    const tab = createTab(`概览 · ${database}`, "", null, {
      kind: "db-overview",
      meta: { database },
    });
    appState.tabs.push(tab);
    ctx.switchTab(tab.id);
  }

  function openTableDataTab(database, table) {
    const existing = appState.tabs.find(
      (t) =>
        t.kind === "table-data" &&
        t.meta?.database === database &&
        t.meta?.table === table
    );
    if (existing) {
      ctx.switchTab(existing.id);
      return;
    }
    const tab = createTab(`${table}`, "", null, {
      kind: "table-data",
      meta: { database, table },
    });
    appState.tabs.push(tab);
    ctx.switchTab(tab.id);
  }

  function openTableDesignTab(database, table, isNew = false) {
    if (!isNew) {
      const existing = appState.tabs.find(
        (t) =>
          t.kind === "table-design" &&
          !t.meta?.isNew &&
          t.meta?.database === database &&
          t.meta?.table === table
      );
      if (existing) {
        ctx.switchTab(existing.id);
        return;
      }
    }
    const title = isNew ? `新建表 (${database})` : `设计 · ${table}`;
    const tab = createTab(title, "", null, {
      kind: "table-design",
      meta: { database, table: isNew ? "new_table" : table, isNew },
    });
    appState.tabs.push(tab);
    ctx.switchTab(tab.id);
  }

  function openErDiagramTab(database, focusTable = null) {
    const existing = appState.tabs.find(
      (t) => t.kind === "er-diagram" && t.meta?.database === database
    );
    if (existing) {
      if (focusTable) {
        existing.viewState.selectedTable = focusTable;
      }
      ctx.switchTab(existing.id);
      return;
    }
    const tab = createTab(`ER · ${database}`, "", null, {
      kind: "er-diagram",
      meta: { database, focusTable },
    });
    appState.tabs.push(tab);
    ctx.switchTab(tab.id);
  }

  async function lazyExpandDatabase(db) {
    ctx.expandedDbs.add(db);
    if (!appState.metadata.tables?.[db] && !ctx.loadingDbs.has(db)) {
      ctx.loadingDbs.add(db);
      renderSchemaTree();
      try {
        const infos = await api.fetchDatabaseTables(db, false);
        appState.metadata.tableInfos = appState.metadata.tableInfos || {};
        appState.metadata.tableInfos[db] = infos;
        appState.metadata.tables[db] = infos.map((t) => t.name);
        updateEditorSchema(appState.metadata, appState.activeConnection?.database);
      } catch (e) {
        ctx.setStatus(`加载库 ${db} 表清单失败: ${e}`);
      } finally {
        ctx.loadingDbs.delete(db);
      }
    }
    renderSchemaTree();
  }

  async function lazyExpandTable(db, table) {
    const key = `${db}.${table}`;
    ctx.expandedTables.add(key);
    if (!appState.metadata.columns?.[key] && !ctx.loadingTables.has(key)) {
      ctx.loadingTables.add(key);
      renderSchemaTree();
      try {
        const details = await api.fetchTableDetails(db, table, false);
        appState.metadata.columns[key] = details.columns || [];
        appState.metadata.indexes = appState.metadata.indexes || {};
        appState.metadata.indexes[key] = details.indexes || [];
        appState.metadata.foreignKeys = appState.metadata.foreignKeys || {};
        appState.metadata.foreignKeys[key] = details.foreignKeys || [];
        updateEditorSchema(appState.metadata, appState.activeConnection?.database);
      } catch (e) {
        ctx.setStatus(`加载表 ${key} 结构失败: ${e}`);
      } finally {
        ctx.loadingTables.delete(key);
      }
    }
    renderSchemaTree();
  }

  function buildCrudTemplateSql(database, table, cols) {
    const dbTbl = `${escapeMysqlIdent(database)}.${escapeMysqlIdent(table)}`;
    const colNames = (cols || []).map((c) => c.name);
    const colIdents = colNames.map(escapeMysqlIdent);
    const nonAuto = (cols || []).filter((c) => !String(c.extra || "").toUpperCase().includes("AUTO_INCREMENT"));
    const insCols = (nonAuto.length ? nonAuto : cols || []).map((c) => escapeMysqlIdent(c.name));
    const insVals = insCols.map(() => "?").join(", ");
    const pkCol = (cols || []).find((c) => c.columnKey === "PRI")?.name || colNames[0] || "id";
    const setPairs = (nonAuto.length ? nonAuto : cols || [])
      .slice(0, 4)
      .map((c) => `${escapeMysqlIdent(c.name)} = ?`)
      .join(", ");

    return [
      `-- ${database}.${table} 常用全限定 CRUD 模板`,
      `SELECT ${colIdents.length ? colIdents.join(", ") : "*"}`,
      `FROM ${dbTbl}`,
      `LIMIT 100;`,
      "",
      `INSERT INTO ${dbTbl} (${insCols.join(", ")})`,
      `VALUES (${insVals});`,
      "",
      `UPDATE ${dbTbl}`,
      `SET ${setPairs || `${escapeMysqlIdent(pkCol)} = ?`}`,
      `WHERE ${escapeMysqlIdent(pkCol)} = ?`,
      `LIMIT 1;`,
      "",
      `DELETE FROM ${dbTbl}`,
      `WHERE ${escapeMysqlIdent(pkCol)} = ?`,
      `LIMIT 1;`,
    ].join("\n");
  }

  function openDynamicTreeContextMenu(x, y, target, restoreFocusEl = null) {
    ctx.hideAllContextMenus();
    const menuEl = $("dynamic-context-menu");
    if (!menuEl) return;
    const mode = appState.safetyState?.mode || "Normal";
    const isReadOnly = mode === "ReadOnly";
    const isSandbox = mode === "Sandbox";

    let items = [];
    if (target.kind === "db") {
      const isSysDb = isSystemDbName(target.database);
      const ddlBlocked = isSysDb || isReadOnly || isSandbox;
      items = [
        { label: "数据库信息 / 概览", action: "db-overview" },
        { label: "设为默认数据库", action: "set-default-db", shortcut: "USE" },
        { label: "新建查询标签页", action: "new-query-db" },
        { label: "在此库打开 SQL CMD", action: "open-sqlcmd-db" },
        { label: "新建数据表…", action: "new-table", disabled: isReadOnly },
        { label: "查看 ER 关系图", action: "open-er" },
        { type: "divider" },
        { label: "编辑字符集 / 排序规则…", action: "edit-db-charset", disabled: ddlBlocked },
        { label: "查看建库 SQL", action: "show-create-db" },
        { label: "导出整个数据库 (SQL / Excel)…", action: "export-db" },
        { label: "流式导入 .sql 脚本…", action: "import-sql-db" },
        { label: "刷新该库表清单", action: "refresh-db" },
        { label: "复制数据库名称", action: "copy-db-name" },
        { type: "divider" },
        {
          label: "清空数据库…",
          action: "clear-db",
          danger: true,
          disabled: ddlBlocked,
          title: isSysDb ? "系统核心库禁止清空" : isReadOnly || isSandbox ? "仅正常模式允许执行 DDL" : "",
        },
        {
          label: "删除数据库…",
          action: "drop-db",
          danger: true,
          disabled: ddlBlocked,
          title: isSysDb ? "系统核心库禁止删除" : isReadOnly || isSandbox ? "仅正常模式允许执行 DDL" : "",
        },
      ];
    } else if (target.kind === "table") {
      const isView = String(target.tableType || "").toUpperCase().includes("VIEW");
      items = [
        { label: "打开表数据视图", action: "open-table-data", shortcut: "双击" },
        { label: "设计表结构", action: "design-table", disabled: isView },
        { label: "导出单表 (SQL / Excel)…", action: "export-table" },
        { label: "生成测试数据…", action: "mock-data", disabled: isView || isReadOnly },
        { type: "divider" },
        { label: "查看建表语句 (DDL)", action: "show-ddl" },
        { label: "生成全限定 CRUD SQL", action: "gen-crud" },
        { label: "在 ER 关系图中定位", action: "open-er-table" },
        { type: "divider" },
        { label: "复制表名", action: "copy-table-name" },
        { label: "复制全限定名 `db`.`table`", action: "copy-fq-name" },
        { label: "刷新表结构与索引", action: "refresh-table" },
        { type: "divider" },
        {
          label: "清空整表 (TRUNCATE)",
          action: "truncate-table",
          danger: true,
          disabled: isView || isReadOnly || isSandbox,
          title: isReadOnly || isSandbox ? "仅正常模式允许执行 DDL" : "",
        },
        {
          label: isView ? "删除视图 (DROP VIEW)" : "删除表 (DROP TABLE)",
          action: "drop-table",
          danger: true,
          disabled: isReadOnly || isSandbox,
          title: isReadOnly || isSandbox ? "仅正常模式允许执行 DDL" : "",
        },
      ];
    } else if (target.kind === "column") {
      items = [
        { label: "复制列名", action: "copy-col-name" },
        { label: "插入列名到编辑器", action: "insert-col-name" },
        { label: "生成列 SELECT 查询", action: "select-col-query" },
      ];
    } else {
      items = [
        { label: "新建 SQL 查询标签", action: "new-query" },
        { label: "刷新数据库列表", action: "refresh-all" },
        { label: "折叠全部对象节点", action: "collapse-all" },
        { type: "divider" },
        { label: "流式导入 .sql 脚本…", action: "import-sql", disabled: isReadOnly },
        { label: "选择 CSV 导入建表…", action: "import-csv", disabled: isReadOnly },
      ];
    }

    sharedContextMenu.mount(menuEl, {
      x,
      y,
      items,
      restoreFocusEl,
      onSelect: async (item) => {
        const act = item.action;
        if (act === "db-overview") {
          openDbOverviewTab(target.database);
        } else if (act === "edit-db-charset") {
          let charset = "utf8mb4";
          let collation = "utf8mb4_unicode_ci";
          try {
            const ov = await api.getDatabaseOverview(target.database);
            charset = ov.charset || charset;
            collation = ov.collation || collation;
          } catch {}
          openEditDatabaseCharsetDialog({
            database: target.database,
            charset,
            collation,
            onDone: () => refreshSchemaMetadata(),
          });
        } else if (act === "show-create-db") {
          try {
            const ov = await api.getDatabaseOverview(target.database);
            const sql = ov.createSql ? `${ov.createSql};` : `SHOW CREATE DATABASE ${escapeMysqlIdent(target.database)};`;
            ctx.addNewTab(`建库 · ${target.database}`, sql);
          } catch (e) {
            ctx.showMessageDialog("查看建库 SQL 失败", String(e));
          }
        } else if (act === "clear-db") {
          const tableCount = (appState.metadata?.tables?.[target.database] || []).length;
          openDatabaseDangerDialog({
            database: target.database,
            mode: "clear",
            tableCount,
            onDone: () => refreshSchemaMetadata(),
          });
        } else if (act === "drop-db") {
          const tableCount = (appState.metadata?.tables?.[target.database] || []).length;
          openDatabaseDangerDialog({
            database: target.database,
            mode: "drop",
            tableCount,
            onDone: async () => {
              const tabIdx = appState.tabs.findIndex(
                (t) => t.kind === "db-overview" && t.meta?.database === target.database
              );
              if (tabIdx >= 0) ctx.closeTab(appState.tabs[tabIdx].id);
              await refreshSchemaMetadata();
            },
          });
        } else if (act === "set-default-db") {
          await ctx.switchDatabase(target.database);
        } else if (act === "new-query-db") {
          ctx.addNewTab(`查询 · ${target.database}`, `USE ${escapeMysqlIdent(target.database)};\n`);
        } else if (act === "open-sqlcmd-db") {
          ctx.openSqlCmdTab(target.database);
        } else if (act === "new-table") {
          openTableDesignTab(target.database, "new_table", true);
        } else if (act === "open-er") {
          openErDiagramTab(target.database);
        } else if (act === "export-db") {
          openExportDataDialog({
            mode: "db-or-table",
            database: target.database,
            table: null,
            defaultFormat: "sql",
          });
        } else if (act === "export-table") {
          openExportDataDialog({
            mode: "db-or-table",
            database: target.database,
            table: target.table,
            defaultFormat: "sql",
          });
        } else if (act === "import-sql-db") {
          openSqlImportDialog("", target.database);
        } else if (act === "refresh-db") {
          const infos = await api.fetchDatabaseTables(target.database, true);
          appState.metadata.tableInfos = appState.metadata.tableInfos || {};
          appState.metadata.tableInfos[target.database] = infos;
          appState.metadata.tables[target.database] = infos.map((t) => t.name);
          ctx.expandedDbs.add(target.database);
          renderSchemaTree();
          updateEditorSchema(appState.metadata, appState.activeConnection?.database);
        } else if (act === "copy-db-name") {
          await navigator.clipboard.writeText(target.database);
          ctx.showFluentToast(`已复制库名：${target.database}`);
        } else if (act === "open-table-data") {
          openTableDataTab(target.database, target.table);
        } else if (act === "design-table") {
          openTableDesignTab(target.database, target.table, false);
        } else if (act === "mock-data") {
          await openMockDataDialog(target.database, target.table);
        } else if (act === "show-ddl") {
          try {
            const ddl = await api.showCreateTable(target.database, target.table);
            ctx.showMessageDialog(`建表语句：${target.database}.${target.table}`, ddl, false);
          } catch (e) {
            ctx.showMessageDialog("获取建表语句失败", String(e));
          }
        } else if (act === "gen-crud") {
          let cols = appState.metadata.columns?.[`${target.database}.${target.table}`];
          if (!cols) {
            try {
              const det = await api.fetchTableDetails(target.database, target.table, false);
              cols = det.columns;
              appState.metadata.columns[`${target.database}.${target.table}`] = cols;
            } catch {
              cols = [];
            }
          }
          ctx.addNewTab(`CRUD · ${target.table}`, buildCrudTemplateSql(target.database, target.table, cols));
        } else if (act === "open-er-table") {
          openErDiagramTab(target.database, target.table);
        } else if (act === "copy-table-name") {
          await navigator.clipboard.writeText(target.table);
          ctx.showFluentToast(`已复制表名：${target.table}`);
        } else if (act === "copy-fq-name") {
          const fq = `${escapeMysqlIdent(target.database)}.${escapeMysqlIdent(target.table)}`;
          await navigator.clipboard.writeText(fq);
          ctx.showFluentToast(`已复制：${fq}`);
        } else if (act === "refresh-table") {
          const details = await api.fetchTableDetails(target.database, target.table, true);
          const key = `${target.database}.${target.table}`;
          appState.metadata.columns[key] = details.columns || [];
          appState.metadata.indexes[key] = details.indexes || [];
          renderSchemaTree();
        } else if (act === "truncate-table" || act === "drop-table") {
          const isView = String(target.tableType || "").toUpperCase().includes("VIEW");
          const fq = `${escapeMysqlIdent(target.database)}.${escapeMysqlIdent(target.table)}`;
          const sql =
            act === "truncate-table"
              ? `TRUNCATE TABLE ${fq};`
              : isView
              ? `DROP VIEW ${fq};`
              : `DROP TABLE ${fq};`;
          const sqlTab = appState.tabs.find((t) => t.kind === "sql") || appState.tabs[0];
          if (sqlTab) ctx.switchTab(sqlTab.id);
          await ctx.runOrStopSql(false, { sql, from: 0, to: 0, startLine: null });
          if (act === "drop-table") {
            const infos = await api.fetchDatabaseTables(target.database, true).catch(() => null);
            if (infos) {
              appState.metadata.tableInfos[target.database] = infos;
              appState.metadata.tables[target.database] = infos.map((t) => t.name);
              renderSchemaTree();
            }
          }
        } else if (act === "copy-col-name") {
          await navigator.clipboard.writeText(target.column);
          ctx.showFluentToast(`已复制列名：${target.column}`);
        } else if (act === "insert-col-name") {
          insertTextAtCursor(escapeMysqlIdent(target.column));
        } else if (act === "select-col-query") {
          const q = `SELECT ${escapeMysqlIdent(target.column)} FROM ${escapeMysqlIdent(target.database)}.${escapeMysqlIdent(target.table)} LIMIT 100;`;
          ctx.addNewTab(`查询 · ${target.table}.${target.column}`, q);
        } else if (act === "new-query") {
          ctx.addNewTab();
        } else if (act === "refresh-all") {
          await refreshSchemaMetadata();
        } else if (act === "collapse-all") {
          ctx.expandedDbs.clear();
          ctx.expandedTables.clear();
          renderSchemaTree();
        } else if (act === "import-sql") {
          openSqlImportDialog();
        } else if (act === "import-csv") {
          const csvPath = await api.pickLocalFile("选择要导入建表的 CSV 文件", "CSV 文件", ["csv"]).catch(() => null);
          if (csvPath) await ctx.handleDroppedFiles([csvPath]);
        }
      },
    });
  }


  function renderSchemaTree(restoreFocusKey = null) {
    const container = $("schema-tree");
    const focusKeyToRestore =
      restoreFocusKey ||
      (document.activeElement && container.contains(document.activeElement)
        ? document.activeElement.dataset?.treeKey || null
        : null);

    if (!appState.activeConnection) {
      container.setAttribute("aria-busy", "false");
      container.innerHTML = `
        <div class="empty-hint">
          <p>尚未连接 MySQL。</p>
          <p>点击顶部连接胶囊或按 <strong>F5</strong> 检测本地 3306 端口。</p>
        </div>`;
      return;
    }

    if (ctx.isLoadingMetadata) {
      container.setAttribute("aria-busy", "true");
      container.innerHTML = `
        <div class="empty-hint empty-loading" role="status">
          <span class="loading-spinner" aria-hidden="true"></span>
          <span>正在加载数据库列表…</span>
        </div>`;
      return;
    }

    container.setAttribute("aria-busy", "false");
    const allDbs = appState.metadata?.databases || [];
    if (allDbs.length === 0) {
      container.innerHTML = `
        <div class="empty-hint">
          <p>当前实例暂无可见数据库，或账号暂无查看权限。</p>
          <div class="empty-actions">
            <button id="btn-empty-refresh-meta" type="button" class="btn btn-sm btn-ghost">刷新元数据</button>
          </div>
        </div>`;
      $("btn-empty-refresh-meta")?.addEventListener("click", refreshSchemaMetadata);
      return;
    }

    const q = ctx.treeFilterText.trim().toLowerCase();
    const dbs = filterLoadedTreeDatabases(allDbs);
    if (dbs.length === 0) {
      container.innerHTML = `<div class="empty-hint"><p>本地已加载对象中没有匹配「${ctx.escapeHtml(ctx.treeFilterText)}」的库、表或字段。</p></div>`;
      return;
    }

    container.innerHTML = "";
    const activeDb = appState.activeConnection?.database;

    for (const db of dbs) {
      const dbWrap = document.createElement("div");
      dbWrap.className = "tree-db";

      const dbRow = document.createElement("div");
      const dbKey = `db:${db}`;
      const isExpanded = q ? true : ctx.expandedDbs.has(db);
      dbRow.className =
        "tree-db-row" +
        (db === activeDb ? " active-db" : "") +
        (ctx.selectedTreeKey === dbKey ? " tree-selected" : "");
      dbRow.setAttribute("role", "treeitem");
      dbRow.setAttribute("aria-expanded", isExpanded ? "true" : "false");
      dbRow.tabIndex = 0;
      dbRow.dataset.treeKey = dbKey;
      dbRow.innerHTML = `
        <span class="tree-chevron ${isExpanded ? "expanded" : ""}" aria-hidden="true">▸</span>
        ${SVG_DB}
        <span class="tree-node-name">${ctx.escapeHtml(db)}</span>
        <span class="tree-quick-actions">
          <button type="button" class="tree-quick-btn" data-db-quick="query" title="在 ${ctx.escapeHtml(db)} 中新建查询" aria-label="新建查询">+</button>
          <button type="button" class="tree-quick-btn" data-db-quick="er" title="查看 ${ctx.escapeHtml(db)} ER 关系图" aria-label="ER 关系图">ER</button>
        </span>
      `;
      dbRow.addEventListener("click", async (ev) => {
        const qBtn = ev.target.closest("[data-db-quick]");
        if (qBtn) {
          ev.stopPropagation();
          if (qBtn.dataset.dbQuick === "query") {
            ctx.addNewTab(`查询 · ${db}`, `USE ${escapeMysqlIdent(db)};\n`);
          } else if (qBtn.dataset.dbQuick === "er") {
            openErDiagramTab(db);
          }
          return;
        }
        ctx.selectedTreeKey = dbKey;
        if (ctx.expandedDbs.has(db)) {
          ctx.expandedDbs.delete(db);
          renderSchemaTree(dbKey);
        } else {
          await lazyExpandDatabase(db);
        }
      });
      dbRow.addEventListener("dblclick", async () => {
        await ctx.switchDatabase(db);
      });
      dbRow.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        ctx.selectedTreeKey = dbKey;
        openDynamicTreeContextMenu(ev.clientX, ev.clientY, { kind: "db", database: db }, dbRow);
      });
      dbRow.addEventListener("keydown", async (ev) => {
        if (ctx.isNativeTextOrSelectControl(ev.target)) return;
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          ctx.selectedTreeKey = dbKey;
          if (ctx.expandedDbs.has(db)) {
            ctx.expandedDbs.delete(db);
            renderSchemaTree(dbKey);
          } else {
            await lazyExpandDatabase(db);
          }
        } else if (ev.key === "ArrowRight") {
          ev.preventDefault();
          if (!ctx.expandedDbs.has(db)) {
            await lazyExpandDatabase(db);
          } else {
            const firstChild = dbWrap.querySelector(".tree-table-row[role='treeitem']");
            firstChild?.focus();
            firstChild?.scrollIntoView({ block: "nearest" });
          }
        } else if (ev.key === "ArrowLeft") {
          ev.preventDefault();
          if (ctx.expandedDbs.has(db)) {
            ctx.expandedDbs.delete(db);
            renderSchemaTree(dbKey);
          }
        } else if (ev.key === "ArrowDown") {
          ev.preventDefault();
          focusAdjacentTreeItem(container, dbKey, 1);
        } else if (ev.key === "ArrowUp") {
          ev.preventDefault();
          focusAdjacentTreeItem(container, dbKey, -1);
        } else if (ev.key === "Home") {
          ev.preventDefault();
          focusEdgeTreeItem(container, "first");
        } else if (ev.key === "End") {
          ev.preventDefault();
          focusEdgeTreeItem(container, "last");
        }
      });
      dbWrap.appendChild(dbRow);

      if (isExpanded) {
        const tablesWrap = document.createElement("div");
        tablesWrap.className = "tree-tables";
        tablesWrap.setAttribute("role", "group");

        if (ctx.loadingDbs.has(db)) {
          tablesWrap.innerHTML = `<div class="tree-loading-inline"><span class="loading-spinner"></span><span>加载表与视图中…</span></div>`;
        } else {
          const infos = appState.metadata?.tableInfos?.[db];
          const rawTables = infos
            ? infos
            : (appState.metadata?.tables?.[db] || []).map((name) => ({ name, tableType: "BASE TABLE" }));
          const dbNameMatch = q && db.toLowerCase().includes(q);
          const filteredTables = q && !dbNameMatch
            ? rawTables.filter((t) => {
                if (t.name.toLowerCase().includes(q)) return true;
                const cols = appState.metadata?.columns?.[`${db}.${t.name}`] || [];
                return cols.some((c) => c.name.toLowerCase().includes(q));
              })
            : rawTables;

          for (const tObj of filteredTables) {
            const table = tObj.name;
            const isView = String(tObj.tableType || "").toUpperCase().includes("VIEW");
            const key = `${db}.${table}`;
            const tKey = `table:${key}`;
            const tExpanded = q ? Boolean(appState.metadata?.columns?.[key]?.length) : ctx.expandedTables.has(key);

            const tRow = document.createElement("div");
            tRow.className = "tree-table-row" + (ctx.selectedTreeKey === tKey ? " tree-selected" : "");
            tRow.setAttribute("role", "treeitem");
            tRow.setAttribute("aria-expanded", tExpanded ? "true" : "false");
            tRow.tabIndex = 0;
            tRow.dataset.treeKey = tKey;
            tRow.dataset.parentDb = dbKey;
            tRow.innerHTML = `
              <span class="tree-chevron ${tExpanded ? "expanded" : ""}" data-chevron="1" aria-hidden="true">▸</span>
              ${SVG_TABLE}
              <span class="tree-node-name">${ctx.escapeHtml(table)}</span>
              ${isView ? `<span class="tree-view-tag">视图</span>` : ""}
              <span class="tree-quick-actions">
                <button type="button" class="tree-quick-btn" data-tbl-quick="data" title="打开表数据" aria-label="打开表数据">表</button>
                ${!isView ? `<button type="button" class="tree-quick-btn" data-tbl-quick="design" title="设计表结构" aria-label="设计表">设</button>` : ""}
              </span>
            `;

            tRow.addEventListener("click", async (ev) => {
              const qBtn = ev.target.closest("[data-tbl-quick]");
              if (qBtn) {
                ev.stopPropagation();
                if (qBtn.dataset.tblQuick === "data") openTableDataTab(db, table);
                else if (qBtn.dataset.tblQuick === "design") openTableDesignTab(db, table, false);
                return;
              }
              ctx.selectedTreeKey = tKey;
              if (ev.target.closest("[data-chevron]")) {
                if (ctx.expandedTables.has(key)) {
                  ctx.expandedTables.delete(key);
                  renderSchemaTree(tKey);
                } else {
                  await lazyExpandTable(db, table);
                }
              } else {
                if (!ctx.expandedTables.has(key)) {
                  await lazyExpandTable(db, table);
                } else {
                  renderSchemaTree(tKey);
                }
              }
            });
            tRow.addEventListener("dblclick", (ev) => {
              if (ev.target.closest("[data-chevron], [data-tbl-quick]")) return;
              openTableDataTab(db, table);
            });
            tRow.addEventListener("keydown", async (ev) => {
              if (ctx.isNativeTextOrSelectControl(ev.target)) return;
              if (ev.key === "Enter" || ev.key === " ") {
                ev.preventDefault();
                ctx.selectedTreeKey = tKey;
                if (ctx.expandedTables.has(key)) {
                  ctx.expandedTables.delete(key);
                  renderSchemaTree(tKey);
                } else {
                  await lazyExpandTable(db, table);
                }
              } else if (ev.key === "ArrowRight") {
                ev.preventDefault();
                if (!ctx.expandedTables.has(key)) {
                  await lazyExpandTable(db, table);
                } else {
                  const firstCol = tRow.nextElementSibling?.classList.contains("tree-cols")
                    ? tRow.nextElementSibling.querySelector('.tree-col-row[role="treeitem"]')
                    : null;
                  firstCol?.focus();
                  firstCol?.scrollIntoView({ block: "nearest" });
                }
              } else if (ev.key === "ArrowLeft") {
                ev.preventDefault();
                focusTreeItemByKey(container, dbKey);
              } else if (ev.key === "ArrowDown") {
                ev.preventDefault();
                focusAdjacentTreeItem(container, tKey, 1);
              } else if (ev.key === "ArrowUp") {
                ev.preventDefault();
                focusAdjacentTreeItem(container, tKey, -1);
              } else if (ev.key === "Home") {
                ev.preventDefault();
                focusEdgeTreeItem(container, "first");
              } else if (ev.key === "End") {
                ev.preventDefault();
                focusEdgeTreeItem(container, "last");
              }
            });
            tRow.addEventListener("contextmenu", (ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              ctx.selectedTreeKey = tKey;
              openDynamicTreeContextMenu(
                ev.clientX,
                ev.clientY,
                { kind: "table", database: db, table, tableType: tObj.tableType },
                tRow
              );
            });
            tablesWrap.appendChild(tRow);

            if (tExpanded) {
              const colsWrap = document.createElement("div");
              colsWrap.className = "tree-cols";
              colsWrap.setAttribute("role", "group");
              if (ctx.loadingTables.has(key)) {
                colsWrap.innerHTML = `<div class="tree-loading-inline"><span class="loading-spinner"></span><span>加载字段中…</span></div>`;
              } else {
                const allCols = appState.metadata?.columns?.[key] || [];
                const tblNameMatch = q && (dbNameMatch || table.toLowerCase().includes(q));
                const cols = q && !tblNameMatch
                  ? allCols.filter((c) => c.name.toLowerCase().includes(q))
                  : allCols;
                for (const col of cols) {
                  const cKey = `col:${key}.${col.name}`;
                  const cRow = document.createElement("div");
                  cRow.className = "tree-col-row";
                  cRow.setAttribute("role", "treeitem");
                  cRow.tabIndex = 0;
                  cRow.dataset.treeKey = cKey;
                  cRow.dataset.parentDb = dbKey;
                  const pkTag = col.columnKey === "PRI" ? `<span class="tree-col-pk">PK</span>` : "";
                  cRow.title = `${col.columnType || col.dataType}${col.columnComment ? ` · ${col.columnComment}` : ""}`;
                  cRow.innerHTML = `<span class="tree-col-left">${pkTag}<span>${ctx.escapeHtml(col.name)}</span></span><span class="tree-col-type">${ctx.escapeHtml(col.columnType || col.dataType)}</span>`;
                  cRow.addEventListener("contextmenu", (ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    openDynamicTreeContextMenu(
                      ev.clientX,
                      ev.clientY,
                      { kind: "column", database: db, table, column: col.name },
                      cRow
                    );
                  });
                  cRow.addEventListener("keydown", (ev) => {
                    if (ctx.isNativeTextOrSelectControl(ev.target)) return;
                    if (ev.key === "ArrowLeft") {
                      ev.preventDefault();
                      focusTreeItemByKey(container, tKey);
                    } else if (ev.key === "ArrowDown") {
                      ev.preventDefault();
                      focusAdjacentTreeItem(container, cKey, 1);
                    } else if (ev.key === "ArrowUp") {
                      ev.preventDefault();
                      focusAdjacentTreeItem(container, cKey, -1);
                    } else if (ev.key === "Home") {
                      ev.preventDefault();
                      focusEdgeTreeItem(container, "first");
                    } else if (ev.key === "End") {
                      ev.preventDefault();
                      focusEdgeTreeItem(container, "last");
                    }
                  });
                  colsWrap.appendChild(cRow);
                }
              }
              tablesWrap.appendChild(colsWrap);
            }
          }
        }
        dbWrap.appendChild(tablesWrap);
      }
      container.appendChild(dbWrap);
    }

    if (focusKeyToRestore) {
      focusTreeItemByKey(container, focusKeyToRestore);
    }
  }


  return {
    beginMetadataLoading,
    finishMetadataLoading,
    refreshSchemaMetadata,
    focusTreeItemByKey,
    focusAdjacentTreeItem,
    focusEdgeTreeItem,
    filterLoadedTreeDatabases,
    getTreeHooks,
    openTableDataTab,
    openTableDesignTab,
    openErDiagramTab,
    lazyExpandDatabase,
    lazyExpandTable,
    buildCrudTemplateSql,
    openDynamicTreeContextMenu,
    renderSchemaTree,
    consumePendingTreeSnapshot,
  };
}
