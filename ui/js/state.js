let nextTabSeq = 1;

export function createTab(title, sql = "", historyFile = null) {
  const id = `tab_${nextTabSeq++}`;
  return {
    id,
    title: title || `查询 ${nextTabSeq - 1}`,
    sql,
    historyFile,
    result: null,
    filterText: "",
    sortCol: -1,
    sortDir: 0, // 0: 默认, 1: 升序, -1: 降序
  };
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
    columns: {},
  },
  isExecuting: false,
  tabs: [createTab("查询 1", "-- 欢迎使用 CueSQL\nSELECT 1 AS hello;\n")],
  activeTabId: "tab_1",
};

export function getActiveTab() {
  return appState.tabs.find((t) => t.id === appState.activeTabId) || appState.tabs[0];
}
