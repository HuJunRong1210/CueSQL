import { api } from "./api.js";
import { appState, createTab } from "./state.js";

const MAX_OUTPUT_LINES = 4000;
const MAX_CMD_HISTORY = 200;

let listenersInitialized = false;
let activeViewInstance = null;

function findTabBySessionId(sessionId) {
  if (!sessionId) return null;
  return appState.tabs.find((t) => t.kind === "sqlcmd" && t.viewState?.sessionId === sessionId) || null;
}

export function ensureSqlCmdState(tab) {
  if (!tab.viewState || typeof tab.viewState !== "object") {
    tab.viewState = {};
  }
  const vs = tab.viewState;
  if (!Array.isArray(vs.entries)) vs.entries = [];
  if (!Array.isArray(vs.history)) vs.history = [];
  if (!Array.isArray(vs.queuedSqls)) vs.queuedSqls = [];
  if (typeof vs.historyIdx !== "number") vs.historyIdx = -1;
  if (typeof vs.draftBeforeHistory !== "string") vs.draftBeforeHistory = "";
  if (typeof vs.draftInput !== "string") vs.draftInput = "";
  if (typeof vs.stdoutCarry !== "string") vs.stdoutCarry = "";
  if (typeof vs.stderrCarry !== "string") vs.stderrCarry = "";
  if (!vs.status) vs.status = "idle";
  return vs;
}

function classifyOutputLine(line, stream) {
  if (stream === "stderr" || /^ERROR\b/i.test(line)) {
    return "error";
  }
  if (
    /^(Query OK|Rows matched|Database changed|Bye\b)/i.test(line) ||
    /^\d+\s+rows?\s+in\s+set\b/i.test(line) ||
    /^Empty set\b/i.test(line)
  ) {
    return "ok";
  }
  if (/^[+|]/.test(line)) {
    return "table";
  }
  return "table";
}

function pushTabEntry(tab, kind, text) {
  const vs = ensureSqlCmdState(tab);
  vs.entries.push({ kind, text });
  if (vs.entries.length > MAX_OUTPUT_LINES) {
    vs.entries.splice(0, vs.entries.length - MAX_OUTPUT_LINES);
  }
  if (activeViewInstance && activeViewInstance.tab?.id === tab.id) {
    activeViewInstance.appendLineDom(kind, text);
  }
}

function appendStreamChunk(tab, stream, text) {
  const vs = ensureSqlCmdState(tab);
  const carryKey = stream === "stderr" ? "stderrCarry" : "stdoutCarry";
  const combined = (vs[carryKey] || "") + String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const parts = combined.split("\n");
  vs[carryKey] = parts.pop() || "";

  for (const line of parts) {
    const kind = classifyOutputLine(line, stream);
    if (kind === "error" && vs.pendingDbChange) {
      vs.database = vs.pendingDbChange.prevDb;
      vs.pendingDbChange = null;
      if (activeViewInstance && activeViewInstance.tab?.id === tab.id) {
        activeViewInstance.syncHeaderAndPrompt();
      }
    }
    pushTabEntry(tab, kind, line);
  }
  if (vs.pendingDbChange && stream === "stdout" && parts.length > 0) {
    vs.pendingDbChange = null;
  }
}

function flushStreamCarries(tab) {
  const vs = ensureSqlCmdState(tab);
  for (const [carryKey, stream] of [
    ["stdoutCarry", "stdout"],
    ["stderrCarry", "stderr"],
  ]) {
    const rem = vs[carryKey];
    if (rem) {
      vs[carryKey] = "";
      pushTabEntry(tab, classifyOutputLine(rem, stream), rem);
    }
  }
}

export function ensureSqlCmdListeners() {
  if (listenersInitialized) return;
  listenersInitialized = true;

  api.onSqlcmdOutput((payload) => {
    if (!payload?.sessionId) return;
    const tab = findTabBySessionId(payload.sessionId);
    if (!tab) return;
    appendStreamChunk(tab, payload.stream || "stdout", payload.text || "");
  });

  api.onSqlcmdExit((payload) => {
    if (!payload?.sessionId) return;
    const tab = findTabBySessionId(payload.sessionId);
    if (!tab) return;
    const vs = ensureSqlCmdState(tab);
    flushStreamCarries(tab);
    vs.sessionId = null;
    vs.status = "exited";
    vs.pendingDbChange = null;
    pushTabEntry(tab, "system", `[${payload.reason || "SQL CMD 会话已退出"}]`);
    if (activeViewInstance && activeViewInstance.tab?.id === tab.id) {
      activeViewInstance.syncHeaderAndPrompt();
    }
  });
}

export function isSqlCmdCommandComplete(rawInput) {
  const trimmed = String(rawInput || "").trim();
  if (!trimmed) return false;

  // 单行无须分号的内置客户端命令
  if (!trimmed.includes("\n")) {
    if (/^(?:clear|cls|exit|quit|status|help|source|\.\s+\S+|use\s+.+|delimiter\s+.+|charset\s+.+)$/i.test(trimmed)) {
      return true;
    }
    if (/^\\[sqh?cGgWwTtrRpPen]$|^\\u\s+\S+$/i.test(trimmed)) {
      return true;
    }
  }

  // 检查是否以未闭合引号外的 ; 或 \G / \g 结尾
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  let lastNonWs = "";
  let prevNonWs = "";

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    const next = trimmed[i + 1] || "";

    if (ch === "\n") {
      inLineComment = false;
      continue;
    }
    if (inLineComment) continue;
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inSingle || inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if ((inSingle && ch === "'") || (inDouble && ch === '"')) {
        inSingle = false;
        inDouble = false;
      }
      continue;
    }
    if (inBacktick) {
      if (ch === "`") inBacktick = false;
      continue;
    }
    if (ch === "-" && next === "-") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "#") {
      inLineComment = true;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      prevNonWs = lastNonWs;
      lastNonWs = ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      prevNonWs = lastNonWs;
      lastNonWs = ch;
      continue;
    }
    if (ch === "`") {
      inBacktick = true;
      prevNonWs = lastNonWs;
      lastNonWs = ch;
      continue;
    }
    if (!/\s/.test(ch)) {
      prevNonWs = lastNonWs;
      lastNonWs = ch;
    }
  }

  if (inSingle || inDouble || inBacktick || inBlockComment) return false;
  if (lastNonWs === ";") return true;
  if (prevNonWs === "\\" && (lastNonWs === "G" || lastNonWs === "g")) return true;
  return false;
}

export function ensureSqlCmdTerminated(sql) {
  const trimmed = String(sql || "").trim();
  if (!trimmed) return "";
  if (isSqlCmdCommandComplete(trimmed)) return trimmed;
  return `${trimmed};`;
}

function parseUseDbCommand(cmdText) {
  const m = String(cmdText || "")
    .trim()
    .match(/^use\s+`?([^`;\s]+)`?\s*;?$/i);
  return m ? m[1] : null;
}

function formatPromptText(db, multiline = false) {
  if (multiline) return "    -> ";
  const label = db ? `[${db}]` : "[(none)]";
  return `mysql ${label}> `;
}

export async function startOrRestartSqlCmdTab(tab, { restart = false, onToast = null } = {}) {
  ensureSqlCmdListeners();
  const vs = ensureSqlCmdState(tab);

  if (restart && vs.sessionId) {
    const oldId = vs.sessionId;
    vs.sessionId = null;
    await api.closeSqlcmdSession(oldId).catch(() => {});
  }

  if (!appState.activeConnection) {
    vs.status = "error";
    pushTabEntry(tab, "error", "ERROR: 当前未连接 MySQL，请先连接数据库后再启动 SQL CMD。");
    if (activeViewInstance && activeViewInstance.tab?.id === tab.id) {
      activeViewInstance.syncHeaderAndPrompt();
    }
    return null;
  }

  if (vs.pendingStartPromise) {
    return vs.pendingStartPromise;
  }

  const targetDb = vs.database ?? tab.meta?.database ?? appState.activeConnection.database ?? null;
  vs.status = "starting";
  if (activeViewInstance && activeViewInstance.tab?.id === tab.id) {
    activeViewInstance.syncHeaderAndPrompt();
  }

  vs.pendingStartPromise = (async () => {
    try {
      const info = await api.startSqlcmdSession(targetDb || null);
      vs.sessionId = info.sessionId;
      vs.connectionId = info.connectionId;
      vs.connectionName = info.connectionName;
      vs.host = info.host;
      vs.port = info.port;
      vs.user = info.user;
      vs.database = info.database || null;
      vs.cliPath = info.cliPath;
      vs.status = "running";
      pushTabEntry(
        tab,
        "system",
        `[已连接 ${info.user}@${info.host}:${info.port}${info.database ? ` / ${info.database}` : ""} · ${info.cliPath}]`
      );
      if (activeViewInstance && activeViewInstance.tab?.id === tab.id) {
        activeViewInstance.syncHeaderAndPrompt();
      }

      if (vs.queuedSqls.length > 0) {
        const queued = vs.queuedSqls.splice(0, vs.queuedSqls.length);
        for (const qSql of queued) {
          await executeSqlInSqlCmdTab(tab, qSql, { onToast });
        }
      }
      return info;
    } catch (e) {
      vs.sessionId = null;
      vs.status = "error";
      vs.queuedSqls = [];
      pushTabEntry(tab, "error", `启动 SQL CMD 失败：${String(e)}`);
      if (activeViewInstance && activeViewInstance.tab?.id === tab.id) {
        activeViewInstance.syncHeaderAndPrompt();
      }
      onToast?.(String(e), "warn");
      return null;
    } finally {
      vs.pendingStartPromise = null;
    }
  })();

  return vs.pendingStartPromise;
}

export async function executeSqlInSqlCmdTab(tab, rawSql, { onToast = null } = {}) {
  const vs = ensureSqlCmdState(tab);
  const cmdText = String(rawSql || "").trim();
  if (!cmdText) return;

  if (!vs.sessionId || vs.status !== "running") {
    vs.queuedSqls.push(cmdText);
    if (vs.status !== "starting") {
      await startOrRestartSqlCmdTab(tab, { restart: false, onToast });
    }
    return;
  }

  const lines = cmdText.split("\n");
  const curDb = vs.database || null;
  lines.forEach((line, idx) => {
    pushTabEntry(tab, "cmd", `${formatPromptText(curDb, idx > 0)}${line}`);
  });

  if (vs.history[vs.history.length - 1] !== cmdText) {
    vs.history.push(cmdText);
    if (vs.history.length > MAX_CMD_HISTORY) {
      vs.history.shift();
    }
  }
  vs.historyIdx = -1;
  vs.draftBeforeHistory = "";

  const nextDb = parseUseDbCommand(cmdText);
  if (nextDb) {
    vs.pendingDbChange = { prevDb: curDb, nextDb };
    vs.database = nextDb;
    if (activeViewInstance && activeViewInstance.tab?.id === tab.id) {
      activeViewInstance.syncHeaderAndPrompt();
    }
  }

  try {
    await api.sendSqlcmdInput(vs.sessionId, cmdText);
    if (
      /\b(CREATE|DROP|ALTER|RENAME|TRUNCATE)\s+(TEMPORARY\s+|UNIQUE\s+|FULLTEXT\s+|SPATIAL\s+)?(DATABASE|SCHEMA|TABLE|VIEW|INDEX|TRIGGER|EVENT|PROCEDURE|FUNCTION)\b/i.test(
        cmdText
      )
    ) {
      window.dispatchEvent(new CustomEvent("cuesql:schema-maybe-changed"));
    }
  } catch (e) {
    pushTabEntry(tab, "error", `发送命令失败：${String(e)}`);
    onToast?.(String(e), "warn");
  }
}

export function markAllSqlCmdTabsDisconnected() {
  for (const tab of appState.tabs) {
    if (tab?.kind !== "sqlcmd") continue;
    const vs = ensureSqlCmdState(tab);
    if (vs.sessionId || vs.status === "running" || vs.status === "starting") {
      vs.sessionId = null;
      vs.status = "exited";
      vs.queuedSqls = [];
      pushTabEntry(tab, "system", "[数据库连接已断开，SQL CMD 会话已终止]");
      if (activeViewInstance && activeViewInstance.tab?.id === tab.id) {
        activeViewInstance.syncHeaderAndPrompt();
      }
    }
  }
}

export function cleanupSqlCmdTab(tab) {
  if (!tab || tab.kind !== "sqlcmd") return;
  const sid = tab.viewState?.sessionId;
  if (sid) {
    tab.viewState.sessionId = null;
    tab.viewState.status = "exited";
    api.closeSqlcmdSession(sid).catch(() => {});
  }
}

export function findReusableSqlCmdTab(connectionId) {
  return (
    appState.tabs.find(
      (t) =>
        t.kind === "sqlcmd" &&
        t.viewState?.connectionId === connectionId &&
        (t.viewState?.status === "running" || t.viewState?.status === "starting")
    ) || null
  );
}

export function createSqlCmdTabRecord(database = null) {
  const conn = appState.activeConnection;
  const db = database !== undefined && database !== null ? database : conn?.database || null;
  const labelHost = db || conn?.host || conn?.name || "终端";
  const tab = createTab(`SQL CMD · ${labelHost}`, "", null, {
    kind: "sqlcmd",
    isCustomTitle: true,
    meta: {
      connectionId: conn?.id || null,
      database: db || null,
    },
    viewState: {
      connectionId: conn?.id || null,
      connectionName: conn?.name || "",
      host: conn?.host || "",
      port: conn?.port || 3306,
      user: conn?.user || "",
      database: db || null,
      cliPath: "",
      status: "idle",
      sessionId: null,
      entries: [],
      history: [],
      historyIdx: -1,
      draftBeforeHistory: "",
      draftInput: "",
      stdoutCarry: "",
      stderrCarry: "",
      queuedSqls: [],
    },
  });
  return tab;
}

export class SqlCmdView {
  constructor() {
    this.container = null;
    this.tab = null;
    this.hooks = {};
    this.ac = null;
    this.outputEl = null;
    this.inputEl = null;
    this.promptEl = null;
    this.statusBadgeEl = null;
    this.dbBadgeEl = null;
    this.cliPathEl = null;
    this.scrollPending = false;
  }

  mount(container, state) {
    this.unmount();
    ensureSqlCmdListeners();
    this.container = container;
    this.tab = state.tab;
    this.hooks = state.hooks || {};
    this.ac = new AbortController();
    activeViewInstance = this;

    const vs = ensureSqlCmdState(this.tab);
    this.renderBaseMarkup();
    this.renderAllEntries();
    this.syncHeaderAndPrompt();
    this.bindEvents(this.ac.signal);

    if (vs.status === "idle") {
      startOrRestartSqlCmdTab(this.tab, {
        restart: false,
        onToast: this.hooks.onToast,
      });
    }
    requestAnimationFrame(() => this.inputEl?.focus());
  }

  unmount() {
    if (activeViewInstance === this) {
      activeViewInstance = null;
    }
    if (this.tab && this.inputEl) {
      const vs = ensureSqlCmdState(this.tab);
      vs.draftInput = this.inputEl.value;
    }
    if (this.ac) {
      this.ac.abort();
      this.ac = null;
    }
    if (this.container) {
      this.container.innerHTML = "";
    }
    this.container = null;
    this.outputEl = null;
    this.inputEl = null;
    this.promptEl = null;
    this.statusBadgeEl = null;
    this.dbBadgeEl = null;
    this.cliPathEl = null;
  }

  renderBaseMarkup() {
    this.container.innerHTML = `
      <div class="sqlcmd-root">
        <div class="sqlcmd-toolbar">
          <div class="sqlcmd-meta-pills">
            <span class="sqlcmd-badge" data-sqlcmd-status></span>
            <span class="sqlcmd-badge" data-sqlcmd-db></span>
            <span class="sqlcmd-path-pill" data-sqlcmd-cli title=""></span>
          </div>
          <div class="sqlcmd-actions">
            <button type="button" class="btn btn-sm btn-ghost" data-sqlcmd-act="clear" title="清空当前终端输出 (clear / cls)">清空屏幕</button>
            <button type="button" class="btn btn-sm btn-ghost" data-sqlcmd-act="copy" title="复制终端输出全部文本">复制输出</button>
            <button type="button" class="btn btn-sm btn-ghost" data-sqlcmd-act="restart" title="关闭当前会话并重启 mysql 客户端进程">重启会话</button>
          </div>
        </div>
        <div class="sqlcmd-output" data-sqlcmd-output role="log" aria-live="polite"></div>
        <div class="sqlcmd-input-wrap">
          <div class="sqlcmd-input-row">
            <span class="sqlcmd-prompt" data-sqlcmd-prompt></span>
            <textarea class="sqlcmd-textarea" data-sqlcmd-input rows="1" spellcheck="false" autocomplete="off" placeholder="输入 SQL 或客户端命令（如 SHOW TABLES; / \\s / clear / exit）..."></textarea>
          </div>
          <div class="sqlcmd-hint">
            <span>Enter 执行（以 ; 或 \\G 结尾，或内置单行命令） · Shift+Enter 换行 · ↑/↓ 历史记录</span>
            <span>独立命令行会话（不受只读 / 沙盒拦截）</span>
          </div>
        </div>
      </div>
    `;
    this.statusBadgeEl = this.container.querySelector("[data-sqlcmd-status]");
    this.dbBadgeEl = this.container.querySelector("[data-sqlcmd-db]");
    this.cliPathEl = this.container.querySelector("[data-sqlcmd-cli]");
    this.outputEl = this.container.querySelector("[data-sqlcmd-output]");
    this.promptEl = this.container.querySelector("[data-sqlcmd-prompt]");
    this.inputEl = this.container.querySelector("[data-sqlcmd-input]");

    const vs = ensureSqlCmdState(this.tab);
    if (this.inputEl) {
      this.inputEl.value = vs.draftInput || "";
      this.syncTextareaRows();
    }
  }

  syncHeaderAndPrompt() {
    if (!this.tab) return;
    const vs = ensureSqlCmdState(this.tab);
    if (this.statusBadgeEl) {
      this.statusBadgeEl.className = "sqlcmd-badge";
      if (vs.status === "running") {
        this.statusBadgeEl.classList.add("is-online");
        this.statusBadgeEl.textContent = `已连接 · ${vs.host || "localhost"}:${vs.port || 3306}`;
      } else if (vs.status === "starting") {
        this.statusBadgeEl.textContent = "正在启动 mysql...";
      } else if (vs.status === "error") {
        this.statusBadgeEl.classList.add("is-offline");
        this.statusBadgeEl.textContent = "启动失败";
      } else if (vs.status === "exited") {
        this.statusBadgeEl.classList.add("is-offline");
        this.statusBadgeEl.textContent = "会话已结束";
      } else {
        this.statusBadgeEl.textContent = "未启动";
      }
    }
    if (this.dbBadgeEl) {
      this.dbBadgeEl.textContent = `库：${vs.database || "未指定"}`;
    }
    if (this.cliPathEl) {
      const cli = vs.cliPath || (navigator.userAgent.includes("Windows") ? "自动探测 mysql.exe" : "自动探测 mysql");
      this.cliPathEl.textContent = cli;
      this.cliPathEl.title = cli;
    }
    if (this.promptEl && this.inputEl) {
      const isMulti = this.inputEl.value.includes("\n");
      this.promptEl.textContent = formatPromptText(vs.database, isMulti);
    }
    if (this.inputEl) {
      this.inputEl.disabled = vs.status === "exited" || vs.status === "error";
    }
  }

  syncTextareaRows() {
    if (!this.inputEl) return;
    const lineCount = String(this.inputEl.value || "").split("\n").length;
    this.inputEl.rows = Math.min(6, Math.max(1, lineCount));
  }

  buildLineElement(kind, text) {
    const div = document.createElement("div");
    div.className = `sqlcmd-line sqlcmd-line-${kind}`;
    div.textContent = text === "" ? " " : text;
    return div;
  }

  appendLineDom(kind, text) {
    if (!this.outputEl) return;
    this.outputEl.appendChild(this.buildLineElement(kind, text));
    while (this.outputEl.childElementCount > MAX_OUTPUT_LINES) {
      this.outputEl.firstElementChild?.remove();
    }
    this.scheduleScrollBottom();
  }

  renderAllEntries() {
    if (!this.outputEl || !this.tab) return;
    const vs = ensureSqlCmdState(this.tab);
    const frag = document.createDocumentFragment();
    for (const item of vs.entries) {
      frag.appendChild(this.buildLineElement(item.kind || "table", item.text || ""));
    }
    this.outputEl.replaceChildren(frag);
    this.scheduleScrollBottom();
  }

  scheduleScrollBottom() {
    if (this.scrollPending || !this.outputEl) return;
    this.scrollPending = true;
    requestAnimationFrame(() => {
      this.scrollPending = false;
      if (this.outputEl) {
        this.outputEl.scrollTop = this.outputEl.scrollHeight;
      }
    });
  }

  clearOutput() {
    if (!this.tab) return;
    const vs = ensureSqlCmdState(this.tab);
    vs.entries = [];
    this.outputEl?.replaceChildren();
  }

  bindEvents(signal) {
    this.container.addEventListener(
      "click",
      async (ev) => {
        const actBtn = ev.target.closest("[data-sqlcmd-act]");
        if (actBtn) {
          const act = actBtn.dataset.sqlcmdAct;
          if (act === "clear") {
            this.clearOutput();
            this.inputEl?.focus();
          } else if (act === "copy") {
            const vs = ensureSqlCmdState(this.tab);
            const text = vs.entries.map((e) => e.text).join("\n");
            try {
              await navigator.clipboard.writeText(text);
              this.hooks.onToast?.("已复制 SQL CMD 输出", "success");
            } catch {
              this.hooks.onToast?.("剪贴板写入失败", "warn");
            }
          } else if (act === "restart") {
            const vs = ensureSqlCmdState(this.tab);
            vs.status = "idle";
            await startOrRestartSqlCmdTab(this.tab, {
              restart: true,
              onToast: this.hooks.onToast,
            });
            this.inputEl?.focus();
          }
          return;
        }
        if (ev.target === this.outputEl) {
          const sel = window.getSelection?.()?.toString();
          if (!sel) this.inputEl?.focus();
        }
      },
      { signal }
    );

    if (!this.inputEl) return;

    this.inputEl.addEventListener(
      "input",
      () => {
        const vs = ensureSqlCmdState(this.tab);
        vs.draftInput = this.inputEl.value;
        this.syncTextareaRows();
        this.syncHeaderAndPrompt();
      },
      { signal }
    );

    this.inputEl.addEventListener(
      "keydown",
      async (ev) => {
        const vs = ensureSqlCmdState(this.tab);
        if (ev.key === "Enter" && !ev.shiftKey) {
          const raw = this.inputEl.value;
          const trimmed = raw.trim();
          if (!trimmed) {
            ev.preventDefault();
            return;
          }
          if (/^(?:clear|cls)\s*;?$/i.test(trimmed)) {
            ev.preventDefault();
            if (vs.history[vs.history.length - 1] !== trimmed) {
              vs.history.push(trimmed);
            }
            vs.historyIdx = -1;
            vs.draftBeforeHistory = "";
            this.inputEl.value = "";
            vs.draftInput = "";
            this.syncTextareaRows();
            this.clearOutput();
            this.syncHeaderAndPrompt();
            return;
          }
          if (/^\\c$/i.test(trimmed)) {
            ev.preventDefault();
            pushTabEntry(this.tab, "cmd", `${formatPromptText(vs.database, false)}${trimmed}`);
            pushTabEntry(this.tab, "system", "[已清空当前未提交语句]");
            this.inputEl.value = "";
            vs.draftInput = "";
            this.syncTextareaRows();
            this.syncHeaderAndPrompt();
            return;
          }
          if (isSqlCmdCommandComplete(raw)) {
            ev.preventDefault();
            this.inputEl.value = "";
            vs.draftInput = "";
            this.syncTextareaRows();
            this.syncHeaderAndPrompt();
            await executeSqlInSqlCmdTab(this.tab, trimmed, {
              onToast: this.hooks.onToast,
            });
            return;
          }
          // 未以分号 / \G 结尾且非单行内置命令：保留换行进入多行续行模式
          requestAnimationFrame(() => {
            this.syncTextareaRows();
            this.syncHeaderAndPrompt();
          });
          return;
        }

        if (ev.key === "Enter" && ev.shiftKey) {
          requestAnimationFrame(() => {
            this.syncTextareaRows();
            this.syncHeaderAndPrompt();
          });
          return;
        }

        if (ev.key === "ArrowUp") {
          const beforeCursor = this.inputEl.value.slice(0, this.inputEl.selectionStart || 0);
          if (!beforeCursor.includes("\n") && vs.history.length > 0) {
            ev.preventDefault();
            if (vs.historyIdx === -1) {
              vs.draftBeforeHistory = this.inputEl.value;
              vs.historyIdx = vs.history.length - 1;
            } else if (vs.historyIdx > 0) {
              vs.historyIdx -= 1;
            }
            const nextText = vs.history[vs.historyIdx] || "";
            this.inputEl.value = nextText;
            vs.draftInput = nextText;
            this.inputEl.setSelectionRange(nextText.length, nextText.length);
            this.syncTextareaRows();
            this.syncHeaderAndPrompt();
          }
          return;
        }

        if (ev.key === "ArrowDown") {
          const afterCursor = this.inputEl.value.slice(this.inputEl.selectionEnd || 0);
          if (!afterCursor.includes("\n") && vs.historyIdx !== -1) {
            ev.preventDefault();
            if (vs.historyIdx < vs.history.length - 1) {
              vs.historyIdx += 1;
              this.inputEl.value = vs.history[vs.historyIdx] || "";
            } else {
              vs.historyIdx = -1;
              this.inputEl.value = vs.draftBeforeHistory || "";
            }
            vs.draftInput = this.inputEl.value;
            const len = this.inputEl.value.length;
            this.inputEl.setSelectionRange(len, len);
            this.syncTextareaRows();
            this.syncHeaderAndPrompt();
          }
        }
      },
      { signal }
    );
  }
}
