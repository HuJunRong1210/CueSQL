const tauriCore = window.__TAURI__?.core;
const tauriEvent = window.__TAURI__?.event;

async function invoke(cmd, args = {}) {
  if (!tauriCore?.invoke) {
    throw new Error("Tauri 运行时未就绪（window.__TAURI__.core.invoke 不可用）");
  }
  return await tauriCore.invoke(cmd, args);
}

export const api = {
  getSettings: () => invoke("get_settings"),
  saveLayoutState: (payload) => invoke("save_layout_state", payload),
  runEnvCheck: () => invoke("run_env_check"),

  listConnections: () => invoke("list_connections"),
  saveConnection: (input) => invoke("save_connection", { input }),
  deleteConnection: (id) => invoke("delete_connection", { id }),
  testConnection: (input) => invoke("test_connection", { input }),
  connectDb: (id) => invoke("connect_db", { id }),
  disconnectDb: () => invoke("disconnect_db"),
  safeExit: () => invoke("safe_exit"),
  useDatabase: (database) => invoke("use_database", { database }),

  getMetadata: () => invoke("get_metadata"),
  refreshMetadata: () => invoke("refresh_metadata"),
  fetchTableColumns: (database, table) => invoke("fetch_table_columns", { database, table }),

  executeSql: (sql) => invoke("execute_sql", { sql }),
  stopActiveQuery: () => invoke("stop_active_query"),
  previewTable: (database, table) => invoke("preview_table", { database, table }),
  showCreateTable: (database, table) => invoke("show_create_table", { database, table }),

  saveHistorySql: (sql, label = null) => invoke("save_history_sql", { sql, label }),
  listHistoryFiles: () => invoke("list_history_files"),
  readHistoryFile: (filename) => invoke("read_history_file", { filename }),

  onMetadataReady: (handler) => {
    if (!tauriEvent?.listen) return Promise.resolve(() => {});
    return tauriEvent.listen("db://metadata-ready", (event) => handler(event.payload));
  },
};
