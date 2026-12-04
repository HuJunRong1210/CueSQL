import {
  EditorView,
  basicSetup,
  EditorState,
  Compartment,
  Prec,
  keymap,
  indentWithTab,
  acceptCompletion,
  completionStatus,
  sql,
  MySQL,
  oneDark,
} from "../vendor/codemirror-sql.bundle.mjs";

const sqlCompartment = new Compartment();
const themeCompartment = new Compartment();
const tabKeyCompartment = new Compartment();
const tabSizeCompartment = new Compartment();

let editorView = null;
let onRunHandler = null;
let onRunAllHandler = null;
let onFormatHandler = null;
let onDocChangeHandler = null;
let tabCompletionEnabled = true;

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

export function initEditor(hostEl, initialDoc, { onRun, onRunAll, onFormat, onChange }) {
  onRunHandler = onRun;
  onRunAllHandler = onRunAll;
  onFormatHandler = onFormat;
  onDocChangeHandler = onChange;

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

export function getSelectedOrCurrentSql() {
  return getSelectedOrCurrentSqlTarget().sql;
}
