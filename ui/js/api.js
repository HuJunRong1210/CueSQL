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
  updateSettings: (settings) => invoke("update_settings", { settings }),
  resetDefaultSettings: () => invoke("reset_default_settings"),
  setShowSummaryOnExit: (enabled) => invoke("set_show_summary_on_exit", { enabled }),
  setOnboardingCompleted: (completed) => invoke("set_onboarding_completed", { completed }),
  setWindowTheme: (theme) => invoke("set_window_theme", { theme }),
  setWindowAppearance: (theme, captionHex, textHex) =>
    invoke("set_window_appearance", { theme, captionHex, textHex }),
  getDataDirPath: () => invoke("get_data_dir_path"),
  openDataDir: () => invoke("open_data_dir"),
  clearHistoryFiles: () => invoke("clear_history_files"),
  saveLayoutState: (payload) => invoke("save_layout_state", payload),
  runEnvCheck: () => invoke("run_env_check"),

  getLearningSummary: () => invoke("get_learning_summary"),
  exportLearningMarkdown: () => invoke("export_learning_markdown"),
  formatSql: (sql) => invoke("format_sql", { sql }),
  checkExitSummaryNeeded: () => invoke("check_exit_summary_needed"),

  listConnections: () => invoke("list_connections"),
  saveConnection: (input) => invoke("save_connection", { input }),
  deleteConnection: (id) => invoke("delete_connection", { id }),
  testConnection: (input) => invoke("test_connection", { input }),
  connectDb: (id) => invoke("connect_db", { id }),
  disconnectDb: (dirtyAction = null, isManual = true) =>
    invoke("disconnect_db", { dirtyAction, isManual }),
  safeExit: (dirtyAction = null) => invoke("safe_exit", { dirtyAction }),
  useDatabase: (database) => invoke("use_database", { database }),

  getSafetyState: () => invoke("get_safety_state"),
  switchExecutionMode: (targetMode, confirmRed = false, dirtyAction = null) =>
    invoke("switch_execution_mode", { targetMode, confirmRed, dirtyAction }),
  sandboxCommit: () => invoke("sandbox_commit"),
  sandboxRollback: () => invoke("sandbox_rollback"),

  getMetadata: () => invoke("get_metadata"),
  refreshMetadata: () => invoke("refresh_metadata"),
  fetchTableColumns: (database, table) => invoke("fetch_table_columns", { database, table }),

  executeSql: (sql, confirmDangerous = false, startLine = null) =>
    invoke("execute_sql", { sql, confirmDangerous, startLine }),
  stopActiveQuery: () => invoke("stop_active_query"),
  previewTable: (database, table) => invoke("preview_table", { database, table }),
  showCreateTable: (database, table) => invoke("show_create_table", { database, table }),
  explainSql: (sql) => invoke("explain_sql", { sql }),
  previewCsvImport: (filePath) => invoke("preview_csv_import", { filePath }),
  executeCsvImport: (payload) => invoke("execute_csv_import", payload),

  saveHistorySql: (sql, label = null) => invoke("save_history_sql", { sql, label }),
  listHistoryFiles: () => invoke("list_history_files"),
  readHistoryFile: (filename) => invoke("read_history_file", { filename }),
  getDiagnosticInfo: () => invoke("get_diagnostic_info"),
  openExternalUrl: (url) => invoke("open_external_url", { url }),
  getAppVersion: () => invoke("get_app_version"),
  checkForUpdate: () => invoke("check_for_update"),
  downloadAndInstallUpdate: () => invoke("download_and_install_update"),
  restartApp: () => invoke("restart_app"),
  getStorageOverview: () => invoke("get_storage_overview"),
  cleanStorageCategory: (categoryId) => invoke("clean_storage_category", { categoryId }),
  hideToTray: () => invoke("hide_to_tray"),
  exitApp: () => invoke("exit_app"),

  onCloseRequested: (handler) => {
    if (!tauriEvent?.listen) return Promise.resolve(() => {});
    return tauriEvent.listen("app://close-requested", (event) => handler(event.payload));
  },

  onTrayRequestExit: (handler) => {
    if (!tauriEvent?.listen) return Promise.resolve(() => {});
    return tauriEvent.listen("app://tray-request-exit", () => handler());
  },

  onUpdateProgress: (handler) => {
    if (!tauriEvent?.listen) return Promise.resolve(() => {});
    return tauriEvent.listen("updater://progress", (event) => handler(event.payload));
  },

  onMetadataReady: (handler) => {
    if (!tauriEvent?.listen) return Promise.resolve(() => {});
    return tauriEvent.listen("db://metadata-ready", (event) => handler(event.payload));
  },

  onConfirmDirtyExit: (handler) => {
    if (!tauriEvent?.listen) return Promise.resolve(() => {});
    return tauriEvent.listen("app://confirm-dirty-exit", () => handler());
  },

  onConfirmSummaryExit: (handler) => {
    if (!tauriEvent?.listen) return Promise.resolve(() => {});
    return tauriEvent.listen("app://confirm-summary-exit", () => handler());
  },

  onFilesDropped: (handler) => {
    if (!tauriEvent?.listen) return Promise.resolve(() => {});
    return tauriEvent.listen("app://files-dropped", (event) => handler(event.payload));
  },
};
