import {
  EditorView,
  basicSetup,
  EditorState,
  Compartment,
  Prec,
  keymap,
  indentWithTab,
  acceptCompletion,
  autocompletion,
  completionStatus,
  sql,
  MySQL,
  oneDark,
  tooltipConfig,
} from "../vendor/codemirror-sql.bundle.mjs";

const sqlCompartment = new Compartment();
const completionCompartment = new Compartment();
const themeCompartment = new Compartment();
const tabKeyCompartment = new Compartment();
const tabSizeCompartment = new Compartment();

let editorView = null;
let onRunHandler = null;
let onRunAllHandler = null;
let onFormatHandler = null;
let onDocChangeHandler = null;
let onCompletionAcceptHandler = null;
let tabCompletionEnabled = true;
let smartHabitsEnabled = true;
let currentActiveDb = null;
let completionHabits = { columns: {}, tables: {}, keywords: {} };
let tooltipListenersBound = false;

function resolveEditorTooltipSpace(view) {
  const dockPos = document.documentElement.getAttribute("data-dock-position") || "bottom";
  const dockReserve = dockPos === "bottom" ? 68 : 12;
  const vw = document.documentElement.clientWidth || window.innerWidth;
  const vh = document.documentElement.clientHeight || window.innerHeight;
  const toolbarEl = document.querySelector("header.toolbar");
  const toolbarBottom = toolbarEl ? Math.max(0, toolbarEl.getBoundingClientRect().bottom) : 0;
  const safeTop = Math.max(8, toolbarBottom + 4);
  const safeBottom = Math.max(safeTop + 120, vh - dockReserve);

  const pane = document.getElementById("editor-pane") || view?.dom?.closest(".editor-pane");
  const card = document.getElementById("editor-card") || view?.dom?.closest(".editor-card");
  const rect = pane?.getBoundingClientRect() || card?.getBoundingClientRect() || view.scrollDOM.getBoundingClientRect();
  const edTop = Math.max(safeTop, rect.top + 2);
  const edBottom = Math.min(safeBottom, rect.bottom - 2);
  const edHeight = edBottom - edTop;

  // 仅当编辑区高度过小上下均放不下时回退整窗安全视口，避免列表被截成细条
  if (edHeight < 220) {
    return {
      top: safeTop,
      left: 8,
      right: Math.max(240, vw - 8),
      bottom: safeBottom,
    };
  }
  return {
    top: edTop,
    left: Math.max(8, rect.left),
    right: Math.max(rect.left + 200, Math.min(vw - 8, rect.right)),
    bottom: edBottom,
  };
}

export function dismissCompletion() {
  if (!editorView) return;
  const status = completionStatus(editorView.state);
  if (!status) return;
  try {
    editorView.contentDOM.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        keyCode: 27,
        which: 27,
        bubbles: false,
        cancelable: true,
      })
    );
  } catch {}
}

const SQL_NON_ALIAS_KEYWORDS = new Set([
  "WHERE",
  "ON",
  "SET",
  "JOIN",
  "INNER",
  "LEFT",
  "RIGHT",
  "CROSS",
  "OUTER",
  "GROUP",
  "ORDER",
  "HAVING",
  "LIMIT",
  "UNION",
  "VALUES",
  "INTO",
  "FROM",
  "SELECT",
  "AS",
]);

function extractStatementScope(textBeforeCursor, activeDb) {
  // 截取最近分号之后的当前语句片段，用于表名/别名作用域绑定
  let lastSemi = -1;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  for (let i = 0; i < textBeforeCursor.length; i++) {
    const ch = textBeforeCursor[i];
    if (ch === "\\" && (inSingle || inDouble)) {
      i++;
      continue;
    }
    if (!inDouble && !inBacktick && ch === "'") inSingle = !inSingle;
    else if (!inSingle && !inBacktick && ch === '"') inDouble = !inDouble;
    else if (!inSingle && !inDouble && ch === "`") inBacktick = !inBacktick;
    else if (!inSingle && !inDouble && !inBacktick && ch === ";") lastSemi = i;
  }
  const stmtSlice = textBeforeCursor.slice(lastSemi + 1);
  const aliases = {};
  const tables = [];
  const tableSeen = new Set();

  const refRe =
    /\b(?:FROM|JOIN|UPDATE|INTO)\s+(?:`?([A-Za-z0-9_]+)`?\.)?`?([A-Za-z0-9_]+)`?(?:\s+(?:AS\s+)?`?([A-Za-z0-9_]+)`?)?/gi;
  let m;
  while ((m = refRe.exec(stmtSlice)) !== null) {
    const db = (m[1] || activeDb || "").toLowerCase();
    const table = (m[2] || "").toLowerCase();
    if (!table || SQL_NON_ALIAS_KEYWORDS.has(table.toUpperCase())) continue;
    const key = db ? `${db}.${table}` : table;
    if (!tableSeen.has(key)) {
      tableSeen.add(key);
      tables.push({ db, table });
    }
    aliases[table] = { db, table };
    const aliasCand = (m[3] || "").trim();
    if (aliasCand && !SQL_NON_ALIAS_KEYWORDS.has(aliasCand.toUpperCase())) {
      aliases[aliasCand.toLowerCase()] = { db, table };
    }
  }
  return { aliases, tables };
}

function resolveOptionHabitInfo(opt, dotQualifier, stmtScope, activeDb) {
  const label = String(opt.label || "");
  const type = String(opt.type || "");
  const normActiveDb = String(activeDb || "").toLowerCase();
  const detailStr = String(opt.detail || "").trim();

  if (type === "property") {
    const col = label.toLowerCase();
    let bestScore = 0;
    let bestDb = normActiveDb;
    let bestTable = stmtScope.tables[0]?.table || "";

    const tryCandidate = (dbName, tblName) => {
      if (!tblName) return 0;
      const d = (dbName || normActiveDb).toLowerCase();
      const t = tblName.toLowerCase();
      const s1 = d ? Number(completionHabits.columns?.[`${d}.${t}.${col}`] || 0) : 0;
      const s2 = Number(completionHabits.columns?.[`${t}.${col}`] || 0);
      return Math.max(s1, s2);
    };

    if (dotQualifier) {
      const parts = dotQualifier.split(".").map((s) => s.replace(/`/g, "").toLowerCase());
      if (parts.length >= 2) {
        bestDb = parts[parts.length - 2];
        bestTable = parts[parts.length - 1];
        bestScore = tryCandidate(bestDb, bestTable);
      } else {
        const q = parts[0];
        const aliased = stmtScope.aliases[q];
        bestDb = aliased?.db || normActiveDb;
        bestTable = aliased?.table || q;
        bestScore = tryCandidate(bestDb, bestTable);
      }
    } else if (stmtScope.tables.length > 0) {
      for (const ref of stmtScope.tables) {
        const sc = tryCandidate(ref.db, ref.table);
        if (sc > bestScore) {
          bestScore = sc;
          bestDb = ref.db;
          bestTable = ref.table;
        }
      }
    } else if (detailStr) {
      const dp = detailStr.replace(/`/g, "").toLowerCase().split(".");
      if (dp.length >= 2) {
        bestDb = dp[dp.length - 2];
        bestTable = dp[dp.length - 1];
      } else {
        bestTable = dp[0];
      }
      bestScore = tryCandidate(bestDb, bestTable);
    }

    return { scope: "column", score: bestScore, db: bestDb || null, table: bestTable || null };
  }

  if (type === "type" || type === "class") {
    const clean = label.replace(/`/g, "").toLowerCase();
    let db = normActiveDb;
    let table = clean;
    if (clean.includes(".")) {
      const p = clean.split(".");
      db = p[p.length - 2];
      table = p[p.length - 1];
    } else if (dotQualifier) {
      db = dotQualifier.replace(/`/g, "").toLowerCase();
    }
    const s1 = db ? Number(completionHabits.tables?.[`${db}.${table}`] || 0) : 0;
    const s2 = Number(completionHabits.tables?.[table] || 0);
    return { scope: "table", score: Math.max(s1, s2), db: db || null, table: table || null };
  }

  const kw = label.toUpperCase();
  const sKw = Number(completionHabits.keywords?.[kw] || 0);
  return { scope: "keyword", score: sKw, db: null, table: null };
}

export function bumpLocalCompletionHabit(input) {
  if (!smartHabitsEnabled || !input?.label) return;
  const sc = String(input.scope || "").toLowerCase();
  if (sc === "column" && input.table) {
    const k = input.database
      ? `${input.database.toLowerCase()}.${input.table.toLowerCase()}.${input.label.toLowerCase()}`
      : `${input.table.toLowerCase()}.${input.label.toLowerCase()}`;
    completionHabits.columns[k] = Number(completionHabits.columns[k] || 0) + 1.5;
  } else if (sc === "table") {
    const clean = input.label.toLowerCase();
    const k = clean.includes(".")
      ? clean
      : input.database
      ? `${input.database.toLowerCase()}.${clean}`
      : clean;
    completionHabits.tables[k] = Number(completionHabits.tables[k] || 0) + 1.5;
  } else if (sc === "keyword" || sc === "function") {
    const k = input.label.toUpperCase();
    completionHabits.keywords[k] = Number(completionHabits.keywords[k] || 0) + 1.5;
  }
}

export function rankCompletionOptions(options, typed, { dotQualifier = "", stmtScope = { aliases: {}, tables: [] }, activeDb = "" } = {}) {
  const typedLower = String(typed || "").toLowerCase();
  return options.map((opt) => {
    const info = smartHabitsEnabled
      ? resolveOptionHabitInfo(opt, dotQualifier, stmtScope, activeDb)
      : { scope: opt.type === "property" ? "column" : opt.type === "type" ? "table" : "keyword", score: 0, db: activeDb || null, table: stmtScope.tables[0]?.table || null };
    const isFrequent = smartHabitsEnabled && info.score >= 0.8;
    const habitBonus = smartHabitsEnabled && info.score > 0 ? Math.min(80, Math.round(info.score * 12)) : 0;

    let tierBase = 0;
    if (typedLower.length > 0) {
      const labelLower = String(opt.label || "").toLowerCase();
      tierBase = labelLower.startsWith(typedLower) ? 300 : -400;
    }
    const origApply = opt.apply;
    const origBoost = Number(opt.boost || 0);
    return {
      ...opt,
      boost: origBoost + tierBase + habitBonus,
      _isHabitFrequent: isFrequent,
      apply(view, completion, from, to) {
        if (typeof origApply === "function") {
          origApply(view, completion, from, to);
        } else {
          const insertText = typeof origApply === "string" ? origApply : completion.label;
          view.dispatch({
            changes: { from, to, insert: insertText },
            selection: { anchor: from + insertText.length },
            scrollIntoView: true,
            userEvent: "input.complete",
          });
        }
        const acceptPayload = {
          scope: info.scope,
          label: completion.label,
          database: info.db || activeDb || null,
          table: info.table || null,
        };
        bumpLocalCompletionHabit(acceptPayload);
        onCompletionAcceptHandler?.(acceptPayload);
      },
    };
  });
}

async function smartSqlCompletionSource(context) {
  const sources = context.state.languageDataAt("autocomplete", context.pos);
  if (!sources || sources.length === 0) return null;

  const textBeforePos = context.state.doc.sliceString(0, context.pos);
  const stmtScope = extractStatementScope(textBeforePos, currentActiveDb);

  const collected = [];
  for (const src of sources) {
    if (typeof src !== "function") continue;
    const res = await src(context);
    if (res && Array.isArray(res.options) && res.options.length > 0) {
      collected.push(res);
    }
  }
  if (collected.length === 0) return null;

  const primary = collected[0];
  const from = primary.from;
  const to = primary.to ?? context.pos;
  const typed = context.state.sliceDoc(from, context.pos);
  const beforeFrom = context.state.sliceDoc(Math.max(0, from - 96), from);
  const dotMatch = beforeFrom.match(/(?:`?([A-Za-z0-9_]+)`?\.)?`?([A-Za-z0-9_]+)`?\.$/);
  const dotQualifier = dotMatch ? (dotMatch[1] ? `${dotMatch[1]}.${dotMatch[2]}` : dotMatch[2]) : "";

  const seenLabels = new Set();
  const rawOptions = [];
  for (const res of collected) {
    if (res.from !== from) continue;
    for (const opt of res.options) {
      const sig = `${opt.type || ""}:${opt.label}:${opt.detail || ""}`;
      if (seenLabels.has(sig)) continue;
      seenLabels.add(sig);
      rawOptions.push(opt);
    }
  }

  return {
    from,
    to,
    validFor: primary.validFor,
    options: rankCompletionOptions(rawOptions, typed, {
      dotQualifier,
      stmtScope,
      activeDb: currentActiveDb || "",
    }),
  };
}

function buildAutocompletionExtension() {
  return autocompletion({
    override: [smartSqlCompletionSource],
    activateOnTyping: true,
    defaultKeymap: true,
    addToOptions: [
      {
        render(completion) {
          if (!completion._isHabitFrequent) return null;
          const badge = document.createElement("span");
          badge.className = "cm-habit-badge";
          badge.textContent = "常用";
          return badge;
        },
        position: 68,
      },
    ],
  });
}

export function updateCompletionHabits(snapshot, enabled = true) {
  smartHabitsEnabled = Boolean(enabled);
  if (!smartHabitsEnabled || !snapshot) {
    completionHabits = { columns: {}, tables: {}, keywords: {} };
    return;
  }
  completionHabits = {
    columns: snapshot.columns || {},
    tables: snapshot.tables || {},
    keywords: snapshot.keywords || {},
  };
}

function buildSqlExtension(metadata, activeDb) {
  const schema = {};
  const tablesMap = metadata?.tables || {};
  const colsMap = metadata?.columns || {};

  // 先挂载全量 db.table，再为当前库注入不带库名前缀的 table -> columns 以支持 `SELECT s.` 直接补全
  for (const [db, tableList] of Object.entries(tablesMap)) {
    for (const table of tableList) {
      const cols = (colsMap[`${db}.${table}`] || []).map((c) => c.name);
      schema[`${db}.${table}`] = cols;
      if (!activeDb || db === activeDb) {
        schema[table] = cols;
      }
    }
  }

  return sql({
    dialect: MySQL,
    schema,
    upperCaseKeywords: true,
  });
}

function buildTabCompletionKeymap(enabled) {
  return Prec.highest(
    keymap.of([
      {
        key: "Tab",
        run: (view) => {
          if (enabled && completionStatus(view.state) === "active") {
            return acceptCompletion(view);
          }
          return false;
        },
      },
    ])
  );
}

export function initEditor(
  hostEl,
  initialDoc,
  { onRun, onRunAll, onFormat, onChange, onCompletionAccept }
) {
  onRunHandler = onRun;
  onRunAllHandler = onRunAll;
  onFormatHandler = onFormat;
  onDocChangeHandler = onChange;
  onCompletionAcceptHandler = onCompletionAccept || null;

  const customKeys = Prec.highest(
    keymap.of([
      {
        key: "Mod-Enter",
        run: () => {
          if (onRunHandler) onRunHandler();
          return true;
        },
      },
      {
        key: "Mod-Shift-Enter",
        run: () => {
          if (onRunAllHandler) onRunAllHandler();
          return true;
        },
      },
      {
        key: "Mod-Shift-f",
        run: () => {
          if (onFormatHandler) onFormatHandler();
          return true;
        },
      },
      {
        key: "Mod-/",
        run: () => toggleSqlLineComment(),
      },
    ])
  );

  const state = EditorState.create({
    doc: initialDoc,
    extensions: [
      basicSetup,
      customKeys,
      tabKeyCompartment.of(buildTabCompletionKeymap(tabCompletionEnabled)),
      tabSizeCompartment.of(EditorState.tabSize.of(4)),
      tooltipConfig.of({
        position: "fixed",
        parent: document.body,
        tooltipSpace: resolveEditorTooltipSpace,
      }),
      completionCompartment.of(buildAutocompletionExtension()),
      themeCompartment.of([]),
      keymap.of([indentWithTab]),
      sqlCompartment.of(buildSqlExtension(null, null)),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          const text = update.state.doc.toString();
          update.view.contentDOM.dataset.empty = text.length === 0 ? "true" : "false";
          if (onDocChangeHandler) {
            onDocChangeHandler(text);
          }
        }
      }),
    ],
  });

  editorView = new EditorView({
    state,
    parent: hostEl,
  });
  editorView.contentDOM.dataset.empty = initialDoc.length === 0 ? "true" : "false";

  if (!tooltipListenersBound) {
    tooltipListenersBound = true;
    document.addEventListener("pointerdown", (ev) => {
      if (!editorView) return;
      if (ev.target instanceof Element && ev.target.closest(".cm-editor, .cm-tooltip")) return;
      dismissCompletion();
    }, true);
    window.addEventListener("blur", dismissCompletion);
  }

  return editorView;
}

export function updateEditorAppearance({ isDark, tabSize, tabCompletion }) {
  if (!editorView) return;
  const effects = [];
  if (typeof isDark === "boolean") {
    effects.push(themeCompartment.reconfigure(isDark ? oneDark : []));
  }
  if (typeof tabSize === "number") {
    effects.push(tabSizeCompartment.reconfigure(EditorState.tabSize.of(tabSize)));
  }
  if (typeof tabCompletion === "boolean") {
    tabCompletionEnabled = tabCompletion;
    effects.push(tabKeyCompartment.reconfigure(buildTabCompletionKeymap(tabCompletion)));
  }
  if (effects.length > 0) {
    editorView.dispatch({ effects });
  }
}

export function focusEditor() {
  editorView?.focus();
}

export function requestEditorMeasure() {
  editorView?.requestMeasure();
}

export function setEditorContent(text) {
  if (!editorView) return;
  const current = editorView.state.doc.toString();
  if (current === text) return;
  editorView.dispatch({
    changes: { from: 0, to: current.length, insert: text },
  });
  editorView.contentDOM.dataset.empty = text.length === 0 ? "true" : "false";
}

export function insertTextAtCursor(text) {
  if (!editorView) return;
  const sel = editorView.state.selection.main;
  editorView.dispatch({
    changes: { from: sel.from, to: sel.to, insert: text },
    selection: { anchor: sel.from + text.length },
  });
  editorView.focus();
}

export function hasEditorSelection() {
  return Boolean(editorView && !editorView.state.selection.main.empty);
}

export function getSelectedText() {
  if (!editorView) return "";
  const sel = editorView.state.selection.main;
  if (sel.empty) return "";
  return editorView.state.sliceDoc(sel.from, sel.to);
}

export function deleteSelectedText() {
  if (!editorView) return;
  const sel = editorView.state.selection.main;
  if (sel.empty) return;
  editorView.dispatch({
    changes: { from: sel.from, to: sel.to, insert: "" },
    selection: { anchor: sel.from },
  });
  editorView.focus();
}

export function selectAllEditor() {
  if (!editorView) return;
  editorView.dispatch({
    selection: { anchor: 0, head: editorView.state.doc.length },
  });
  editorView.focus();
}

export function toggleSqlLineComment() {
  if (!editorView) return false;
  const state = editorView.state;
  const doc = state.doc;
  const sel = state.selection.main;
  const startLine = doc.lineAt(sel.from).number;
  let endPos = sel.to;
  if (sel.to > sel.from && endPos === doc.lineAt(endPos).from) {
    endPos -= 1;
  }
  const endLine = doc.lineAt(endPos).number;

  const lines = [];
  for (let n = startLine; n <= endLine; n++) {
    lines.push(doc.line(n));
  }

  const nonEmpty = lines.filter((l) => l.text.trim().length > 0);
  const targets = nonEmpty.length > 0 ? nonEmpty : lines;
  const allCommented = targets.every((l) => /^\s*--/.test(l.text));

  const changes = [];
  for (const line of targets) {
    if (allCommented) {
      const m = line.text.match(/^(\s*)--\s?/);
      if (m) {
        const prefixLen = m[1].length;
        changes.push({
          from: line.from + prefixLen,
          to: line.from + m[0].length,
          insert: "",
        });
      }
    } else {
      changes.push({
        from: line.from,
        to: line.from,
        insert: "-- ",
      });
    }
  }

  if (changes.length > 0) {
    editorView.dispatch({ changes });
  }
  editorView.focus();
  return true;
}

/// 精准局部替换编辑器区间 [from, to]，严禁覆盖整个标签页内容
export function replaceEditorRange(from, to, insertText) {
  if (!editorView) return { from: 0, to: 0, sql: insertText, startLine: 1 };
  const docLen = editorView.state.doc.length;
  const safeFrom = Math.max(0, Math.min(from, docLen));
  const safeTo = Math.max(safeFrom, Math.min(to, docLen));

  editorView.dispatch({
    changes: { from: safeFrom, to: safeTo, insert: insertText },
    selection: { anchor: safeFrom + insertText.length },
  });
  editorView.focus();

  return {
    from: safeFrom,
    to: safeFrom + insertText.length,
    sql: insertText,
    startLine: editorView.state.doc.lineAt(safeFrom).number,
  };
}

export function updateEditorSchema(metadata, activeDb) {
  currentActiveDb = activeDb || null;
  if (!editorView) return;
  editorView.dispatch({
    effects: sqlCompartment.reconfigure(buildSqlExtension(metadata, activeDb)),
  });
}

function trimRange(full, start, end) {
  let s = start;
  let e = end;
  while (s < e && /\s/.test(full[s])) s++;
  while (e > s && /\s/.test(full[e - 1])) e--;
  const startLine = editorView ? editorView.state.doc.lineAt(s).number : 1;
  return { from: s, to: e, sql: full.slice(s, e), startLine };
}

export function getAllSqlTarget() {
  if (!editorView) return { sql: "", from: 0, to: 0, startLine: 1 };
  const full = editorView.state.doc.toString();
  return trimRange(full, 0, full.length);
}

/// 获取本次待执行的选中范围或当前完整语句区间 { sql, from, to, startLine }
/// 无选区时同时以「分号 ;（忽略引号和注释内部）」与「空行（两个及以上连续换行）」作为分隔边界
export function getSelectedOrCurrentSqlTarget() {
  if (!editorView) return { sql: "", from: 0, to: 0, startLine: 1 };
  const state = editorView.state;
  const sel = state.selection.main;
  const full = state.doc.toString();

  if (!sel.empty) {
    return trimRange(full, sel.from, sel.to);
  }

  const ranges = [];
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  let stmtStart = 0;

  for (let i = 0; i < full.length; i++) {
    const ch = full[i];
    const next = full[i + 1];

    if (ch === "\n") {
      inLineComment = false;
      if (!inBlockComment && !inSingle && !inDouble && !inBacktick) {
        let j = i + 1;
        while (j < full.length && (full[j] === " " || full[j] === "\t" || full[j] === "\r")) {
          j++;
        }
        if (j < full.length && full[j] === "\n") {
          ranges.push({ rawStart: stmtStart, rawEnd: i, ...trimRange(full, stmtStart, i) });
          let k = j + 1;
          while (k < full.length) {
            let lineEnd = k;
            while (
              lineEnd < full.length &&
              (full[lineEnd] === " " || full[lineEnd] === "\t" || full[lineEnd] === "\r")
            ) {
              lineEnd++;
            }
            if (lineEnd < full.length && full[lineEnd] === "\n") {
              k = lineEnd + 1;
            } else {
              break;
            }
          }
          stmtStart = k;
          i = k - 1;
        }
      }
      continue;
    }

    if (inLineComment) continue;
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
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
      i++;
      continue;
    }
    if (ch === "#") {
      inLineComment = true;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "`") {
      inBacktick = true;
      continue;
    }

    if (ch === ";") {
      ranges.push({ rawStart: stmtStart, rawEnd: i, ...trimRange(full, stmtStart, i) });
      stmtStart = i + 1;
    }
  }
  ranges.push({
    rawStart: stmtStart,
    rawEnd: full.length,
    ...trimRange(full, stmtStart, full.length),
  });

  const cursor = sel.head;
  for (const r of ranges) {
    if (cursor >= r.rawStart && cursor <= r.rawEnd && r.sql.length > 0) {
      return { from: r.from, to: r.to, sql: r.sql, startLine: r.startLine };
    }
  }

  for (let i = ranges.length - 1; i >= 0; i--) {
    const r = ranges[i];
    if (r.rawEnd <= cursor && r.sql.length > 0) {
      return { from: r.from, to: r.to, sql: r.sql, startLine: r.startLine };
    }
  }

  for (const r of ranges) {
    if (r.sql.length > 0) {
      return { from: r.from, to: r.to, sql: r.sql, startLine: r.startLine };
    }
  }

  return { from: 0, to: full.length, sql: full.trim(), startLine: 1 };
}
