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
} from "../vendor/codemirror-sql.bundle.mjs";

const sqlCompartment = new Compartment();
let editorView = null;
let onRunHandler = null;
let onDocChangeHandler = null;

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

export function initEditor(hostEl, initialDoc, { onRun, onChange }) {
  onRunHandler = onRun;
  onDocChangeHandler = onChange;

  const customKeys = Prec.highest(
    keymap.of([
      {
        key: "Tab",
        run: (view) => {
          if (completionStatus(view.state) === "active") {
            return acceptCompletion(view);
          }
          return false;
        },
      },
      {
        key: "Mod-Enter",
        run: () => {
          if (onRunHandler) onRunHandler();
          return true;
        },
      },
    ])
  );

  const state = EditorState.create({
    doc: initialDoc,
    extensions: [
      basicSetup,
      customKeys,
      keymap.of([indentWithTab]),
      sqlCompartment.of(buildSqlExtension(null, null)),
      EditorView.updateListener.of((update) => {
        if (update.docChanged && onDocChangeHandler) {
          onDocChangeHandler(update.state.doc.toString());
        }
      }),
    ],
  });

  editorView = new EditorView({
    state,
    parent: hostEl,
  });

  return editorView;
}

export function setEditorContent(text) {
  if (!editorView) return;
  const current = editorView.state.doc.toString();
  if (current === text) return;
  editorView.dispatch({
    changes: { from: 0, to: current.length, insert: text },
  });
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

export function updateEditorSchema(metadata, activeDb) {
  if (!editorView) return;
  editorView.dispatch({
    effects: sqlCompartment.reconfigure(buildSqlExtension(metadata, activeDb)),
  });
}

export function getSelectedOrCurrentSql() {
  if (!editorView) return "";
  const state = editorView.state;
  const sel = state.selection.main;
  if (!sel.empty) {
    return state.sliceDoc(sel.from, sel.to).trim();
  }

  const full = state.doc.toString();
  if (!full.includes(";")) {
    return full.trim();
  }

  // 按分号定位光标所在的当前语句（忽略引号内的分号）
  const cursor = sel.head;
  let inSingle = false;
  let inDouble = false;
  let stmtStart = 0;
  let prevChar = "";

  for (let i = 0; i < full.length; i++) {
    const ch = full[i];
    if (ch === "'" && !inDouble && prevChar !== "\\") inSingle = !inSingle;
    else if (ch === '"' && !inSingle && prevChar !== "\\") inDouble = !inDouble;
    else if (ch === ";" && !inSingle && !inDouble) {
      if (i >= cursor) {
        return full.slice(stmtStart, i).trim();
      }
      stmtStart = i + 1;
    }
    prevChar = ch;
  }

  const tail = full.slice(stmtStart).trim();
  if (tail) return tail;
  // 若光标正好落在末尾分号之后，回退取最后一条有效语句
  const parts = full
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length ? parts[parts.length - 1] : "";
}
