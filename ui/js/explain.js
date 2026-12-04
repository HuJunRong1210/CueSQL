const EMPTY_MARKERS = new Set(["null", "undefined", "-"]);

export function pickExplainField(obj, keys, fallback) {
  if (!obj || typeof obj !== "object") return fallback;
  for (const key of keys) {
    if (!(key in obj)) continue;
    const val = obj[key];
    if (val === null || val === undefined) continue;
    if (typeof val === "object" && "kind" in val && "value" in val) {
      if (val.kind === "null") continue;
      const inner = String(val.value ?? "").trim();
      if (!inner || EMPTY_MARKERS.has(inner.toLowerCase())) continue;
      return inner;
    }
    const text = String(val).trim();
    if (!text || EMPTY_MARKERS.has(text.toLowerCase())) continue;
    return text;
  }
  return fallback;
}

function mapTabularExplainRows(columns, rows) {
  if (!Array.isArray(columns) || !Array.isArray(rows)) return [];
  return rows.map((row) => {
    if (Array.isArray(row)) {
      const obj = {};
      columns.forEach((col, idx) => {
        const colName = typeof col === "string" ? col : col?.name;
        if (colName) obj[colName] = row[idx];
      });
      return obj;
    }
    return row;
  });
}

function normalizeSeverity(rawSeverity, accessType, extra) {
  if (rawSeverity === "good" || rawSeverity === "warn" || rawSeverity === "bad") {
    return rawSeverity;
  }
  if (accessType === "ALL" || String(extra).includes("Using temporary")) {
    return "bad";
  }
  if (accessType === "index" || String(extra).includes("Using filesort")) {
    return "warn";
  }
  return "good";
}

export function normalizeExplainStep(rawStep) {
  const table = pickExplainField(rawStep, ["table", "table_name", "tableName", "TABLE"], "未知");
  const accessType = pickExplainField(
    rawStep,
    ["accessType", "access_type", "type", "TYPE"],
    "未知"
  );
  const key = pickExplainField(rawStep, ["key", "KEY", "index", "index_name", "indexName"], "无");
  const rows = pickExplainField(
    rawStep,
    ["rows", "ROWS", "est_rows", "estRows", "scanned_rows"],
    "0"
  );
  const extra = pickExplainField(rawStep, ["extra", "Extra", "EXTRA"], "无");
  const rawExplanation = pickExplainField(rawStep, ["explanation", "detail", "message"], "");
  const explanation =
    rawExplanation ||
    `访问类型 ${accessType}，使用索引 ${key}，预估扫描 ${rows} 行。`;
  const severity = normalizeSeverity(rawStep?.severity, accessType, extra);

  return {
    table,
    accessType,
    key,
    rows,
    extra,
    explanation,
    severity,
  };
}

export function normalizeExplainReport(rawReport) {
  const payload = rawReport?.data && typeof rawReport.data === "object" ? rawReport.data : rawReport;
  const elapsedMs = Number(payload?.elapsedMs ?? payload?.elapsed_ms ?? 0);
  const summary = pickExplainField(
    payload,
    ["summary", "message"],
    "已完成 EXPLAIN 执行计划分析"
  );

  let rawSteps = [];
  if (Array.isArray(payload?.steps)) {
    rawSteps = payload.steps;
  } else if (Array.isArray(payload?.rows) && Array.isArray(payload?.columns)) {
    rawSteps = mapTabularExplainRows(payload.columns, payload.rows);
  } else if (Array.isArray(payload?.rows)) {
    rawSteps = payload.rows;
  } else if (Array.isArray(payload)) {
    rawSteps = payload;
  }

  const isRawTree = Boolean(payload?.isRawTree ?? payload?.is_raw_tree);
  const rawPlanText = pickExplainField(
    payload,
    ["rawPlanText", "raw_plan_text"],
    ""
  );

  return {
    summary,
    elapsedMs: Number.isFinite(elapsedMs) ? elapsedMs : 0,
    steps: rawSteps.map(normalizeExplainStep),
    isRawTree,
    rawPlanText,
  };
}

export function renderExplainReport(summaryEl, stepsBoxEl, rawReport) {
  const report = normalizeExplainReport(rawReport);
  if (summaryEl) {
    summaryEl.textContent = `${report.summary}（耗时 ${report.elapsedMs} ms）`;
  }
  if (!stepsBoxEl) return report;

  stepsBoxEl.replaceChildren();
  if (report.isRawTree || (report.steps.length === 0 && report.rawPlanText)) {
    const notice = document.createElement("div");
    notice.className = "explain-card sev-warn";

    const tip = document.createElement("div");
    tip.className = "text-sm mb-2";
    tip.textContent =
      "提示：当前数据库返回了树形/原始文本执行计划，未拆分出结构化表格字段，以下直接展示原始执行计划：";

    const pre = document.createElement("pre");
    pre.className = "msg-pre info explain-raw-pre";
    pre.textContent = report.rawPlanText || "（无原始内容）";

    notice.appendChild(tip);
    notice.appendChild(pre);
    stepsBoxEl.appendChild(notice);
    return report;
  }

  if (report.steps.length === 0) {
    const emptyCard = document.createElement("div");
    emptyCard.className = "explain-card sev-warn";
    emptyCard.textContent = "MySQL 未返回执行计划明细（可能查询语句无需执行计划或结果为空）。";
    stepsBoxEl.appendChild(emptyCard);
    return report;
  }

  for (const step of report.steps) {
    const card = document.createElement("div");
    card.className = `explain-card sev-${step.severity}`;

    const head = document.createElement("div");
    head.className = "font-semibold text-sm mb-2";
    head.textContent = `表 ${step.table} · type=${step.accessType} · key=${step.key} · 预估扫描 ${step.rows} 行`;

    const desc = document.createElement("div");
    desc.className = "text-sm";
    desc.textContent = step.explanation;

    const extraLine = document.createElement("div");
    extraLine.className = "text-xs text-muted mt-2";
    extraLine.textContent = `Extra: ${step.extra}`;

    card.appendChild(head);
    card.appendChild(desc);
    card.appendChild(extraLine);
    stepsBoxEl.appendChild(card);
  }

  return report;
}
