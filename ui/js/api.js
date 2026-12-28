const tauriCore = window.__TAURI__?.core;
const tauriEvent = window.__TAURI__?.event;

async function invoke(cmd, args = {}) {
  if (!tauriCore?.invoke) {
    throw new Error("桌面应用运行时未就绪，请刷新界面或重启程序");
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
  analyzeSqlPlain: (sql) => invoke("analyze_sql_plain", { sql }),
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
  getSandboxChanges: () => invoke("get_sandbox_changes"),

  getMetadata: () => invoke("get_metadata"),
  refreshMetadata: () => invoke("refresh_metadata"),
  fetchDatabaseTables: (database, forceRefresh = false) =>
    invoke("fetch_database_tables", { database, forceRefresh }),
  fetchTableDetails: (database, table, forceRefresh = false) =>
    invoke("fetch_table_details", { database, table, forceRefresh }),
  fetchTableColumns: (database, table) => invoke("fetch_table_columns", { database, table }),

  executeSql: (sql, confirmDangerous = false, startLine = null) =>
    invoke("execute_sql", { sql, confirmDangerous, startLine }),
  stopActiveQuery: () => invoke("stop_active_query"),
  forceDisconnectAndReset: () => invoke("force_disconnect_and_reset"),
  enableServerLocalInfile: () => invoke("enable_server_local_infile"),
  detectLocalMysqlServices: () => invoke("detect_local_mysql_services"),
  startLocalMysqlService: (serviceName) => invoke("start_local_mysql_service", { serviceName }),
  openServiceManager: () => invoke("open_service_manager"),
  previewTable: (database, table) => invoke("preview_table", { database, table }),
  showCreateTable: (database, table) => invoke("show_create_table", { database, table }),
  createDatabase: (database, charset, collation) =>
    invoke("create_database", { database, charset, collation }),
  getDatabaseOverview: (database) => invoke("get_database_overview", { database }),
  alterDatabaseCharset: (database, charset, collation) =>
    invoke("alter_database_charset", { database, charset, collation }),
  clearDatabase: (database, mode) => invoke("clear_database", { database, mode }),
  dropDatabase: (database) => invoke("drop_database", { database }),
  explainSql: (sql) => invoke("explain_sql", { sql }),
  previewCsvImport: (filePath) => invoke("preview_csv_import", { filePath }),
  executeCsvImport: (payload) => invoke("execute_csv_import", payload),

  // CueSQL v3.0 Workbench APIs
  browseTableRows: (req) => invoke("browse_table_rows", { req }),
  countTableRows: (database, table, whereClause = null) =>
    invoke("count_table_rows", { database, table, whereClause }),
  fetchFullCellValue: (database, table, pk, column) =>
    invoke("fetch_full_cell_value", { database, table, pk, column }),
  previewTableMutations: (req) => invoke("preview_table_mutations", { req }),
  applyTableMutations: (req) => invoke("apply_table_mutations", { req }),

  fetchTableDesign: (database, table) => invoke("fetch_table_design", { database, table }),
  generateTableDesignSql: (req) => invoke("generate_table_design_sql", { req }),
  executeTableDesign: (req, confirmDangerous = false) =>
    invoke("execute_table_design", { req, confirmDangerous }),

  pickLocalFile: (title, filterName, extensions) =>
    invoke("pick_local_file", { title, filterName, extensions }),
  saveExportedFile: (defaultName, filterName, extensions, content) =>
    invoke("save_exported_file", { defaultName, filterName, extensions, content }),
  pickTransferSavePath: (defaultName, filterName, extensions) =>
    invoke("pick_transfer_save_path", { defaultName, filterName, extensions }),
  exportQueryRowsXlsx: (req) => invoke("export_query_rows_xlsx", { req }),
  exportDatabaseOrTable: (req) => invoke("export_database_or_table", { req }),
  inspectSqlImport: (filePath) => invoke("inspect_sql_import", { filePath }),
  executeSqlImport: (filePath, database = null, errorPolicy = "abort") =>
    invoke("execute_sql_import", { filePath, database, errorPolicy }),
  executeSqlFileImport: (filePath, database = null, errorPolicy = "abort") =>
    invoke("execute_sql_file_import", { filePath, database, errorPolicy }),

  fetchMockTableContext: (database, table) =>
    invoke("fetch_mock_table_context", { database, table }),
  previewMockDataSql: (req) => invoke("preview_mock_data_sql", { req }),
  executeMockDataInsert: (req) => invoke("execute_mock_data_insert", { req }),

  fetchDatabaseErGraph: (database) => invoke("fetch_database_er_graph", { database }),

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

  onTrayNewQuery: (handler) => {
    if (!tauriEvent?.listen) return Promise.resolve(() => {});
    return tauriEvent.listen("app://tray-new-query", () => handler());
  },

  onTrayToggleMode: (handler) => {
    if (!tauriEvent?.listen) return Promise.resolve(() => {});
    return tauriEvent.listen("app://tray-toggle-mode", () => handler());
  },

  onTrayOpenSettings: (handler) => {
    if (!tauriEvent?.listen) return Promise.resolve(() => {});
    return tauriEvent.listen("app://tray-open-settings", () => handler());
  },

  onTrayRefresh: (handler) => {
    if (!tauriEvent?.listen) return Promise.resolve(() => {});
    return tauriEvent.listen("app://tray-refresh", () => handler());
  },

  onUpdateProgress: (handler) => {
    if (!tauriEvent?.listen) return Promise.resolve(() => {});
    return tauriEvent.listen("updater://progress", (event) => handler(event.payload));
  },

  onMetadataReady: (handler) => {
    if (!tauriEvent?.listen) return Promise.resolve(() => {});
    return tauriEvent.listen("db://metadata-ready", (event) => handler(event.payload));
  },

  onSqlImportProgress: (handler) => {
    if (!tauriEvent?.listen) return Promise.resolve(() => {});
    return tauriEvent.listen("sql-import://progress", (event) => handler(event.payload));
  },

  onMockProgress: (handler) => {
    if (!tauriEvent?.listen) return Promise.resolve(() => {});
    return tauriEvent.listen("mock://progress", (event) => handler(event.payload));
  },

  onTransferExportProgress: (handler) => {
    if (!tauriEvent?.listen) return Promise.resolve(() => {});
    return tauriEvent.listen("transfer://export-progress", (event) => handler(event.payload));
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

  pickAndSaveBackgroundImage: () => invoke("pick_and_save_background_image"),

  loadBackgroundImage: (filename) => invoke("load_background_image", { filename }),

  clearCustomBackgroundImage: () => invoke("clear_custom_background_image"),

  getCompletionHabits: () => invoke("get_completion_habits"),
  recordCompletionAdoption: (input) => invoke("record_completion_adoption", { input }),
  clearCompletionHabits: () => invoke("clear_completion_habits"),

  loadSqlMistakes: () => invoke("load_sql_mistakes"),
  saveSqlMistakes: (entries) => invoke("save_sql_mistakes", { entries }),
  clearSqlMistakes: () => invoke("clear_sql_mistakes"),

  takePendingStartupAction: () => invoke("take_pending_startup_action"),

  detectMysqlCli: (customPath = null) => invoke("detect_mysql_cli", { customPath }),
  startSqlcmdSession: (database = null) => invoke("start_sqlcmd_session", { database }),
  sendSqlcmdInput: (sessionId, input) => invoke("send_sqlcmd_input", { sessionId, input }),
  closeSqlcmdSession: (sessionId) => invoke("close_sqlcmd_session", { sessionId }),
  closeAllSqlcmdSessions: () => invoke("close_all_sqlcmd_sessions"),
  onSqlcmdOutput: (handler) => {
    if (!tauriEvent?.listen) return Promise.resolve(() => {});
    return tauriEvent.listen("sqlcmd://output", (event) => handler(event.payload));
  },
  onSqlcmdExit: (handler) => {
    if (!tauriEvent?.listen) return Promise.resolve(() => {});
    return tauriEvent.listen("sqlcmd://exit", (event) => handler(event.payload));
  },
};
