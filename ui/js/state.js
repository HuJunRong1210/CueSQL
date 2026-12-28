let nextTabSeq = 1;

export function createTab(title, sql = "", historyFile = null, options = {}) {
  const id = `tab_${nextTabSeq++}`;
  const kind = options.kind || "sql"; // "sql" | "table-data" | "table-design" | "er-diagram" | "sqlcmd"
  const resolvedTitle = title || `查询 ${nextTabSeq - 1}`;
  const isCustomTitle =
    typeof options.isCustomTitle === "boolean"
      ? options.isCustomTitle
      : kind !== "sql" || Boolean(title && !/^查询 \d+$/.test(title));
  return {
    id,
    kind,
    title: resolvedTitle,
    isCustomTitle,
    sql,
    historyFile,
    result: null,
    filterText: "",
    sortCol: -1,
    sortDir: 0, // 0: 默认, 1: 升序, -1: 降序
    meta: options.meta || null,
    viewState: options.viewState || {},
  };
}

export function getNextAutoQueryTitle(tabs = []) {
  const used = new Set();
  for (const t of tabs) {
    if (!t || t.isCustomTitle) continue;
    const m = String(t.title || "").match(/^查询 (\d+)$/);
    if (m) used.add(Number(m[1]));
  }
  let n = 1;
  while (used.has(n)) n += 1;
  return `查询 ${n}`;
}

export function renumberAutoQueryTabs(tabs = []) {
  let n = 1;
  for (const t of tabs) {
    if (!t || t.kind !== "sql" || t.isCustomTitle) continue;
    t.title = `查询 ${n++}`;
  }
}

export const appState = {
  settings: null,
  connections: [],
  activeConnection: null,
  safetyState: {
    mode: "Normal",
    hasUncommitted: false,
    uncommittedCount: 0,
    uncommittedOps: [],
    isExecuting: false,
    envTag: "",
  },
  metadata: {
    databases: [],
    tables: {},
    tableInfos: {},
    columns: {},
    indexes: {},
    foreignKeys: {},
  },
  isExecuting: false,
  tabs: [createTab("查询 1", "")],
  activeTabId: "tab_1",
};

export function getActiveTab() {
  return appState.tabs.find((t) => t.id === appState.activeTabId) || appState.tabs[0];
}
