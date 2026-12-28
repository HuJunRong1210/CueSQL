import { api } from "./api.js";
import { appState } from "./state.js";
import { animateModalHeight } from "./motion.js";
import { syncCustomSelectsIn } from "./custom-select.js";

const $ = (id) => document.getElementById(id);

let initialized = false;
let sqlImportHydrated = false;
let mockDataHydrated = false;
let exportDataHydrated = false;
let createDbHydrated = false;
let dbDangerHydrated = false;
let hooks = {};
let mockCtx = null;
let mockRules = [];
let exportState = null;
let sqlImportPreflight = null;
let createDbSwitchCb = null;
let createDbEditState = null; // null = create mode, { database, onDone } = edit charset mode
let dbDangerState = null;

export function updateDeterminateProgress(prefix, { percent = 0, text = null, visible = true } = {}) {
  const wrap = $(`${prefix}-progress-wrap`);
  if (!wrap) return;
  wrap.classList.toggle("hidden", !visible);
  const pct = Math.min(100, Math.max(0, Math.round(Number(percent || 0))));
  const fill = $(`${prefix}-progress-fill`);
  if (fill) fill.style.transform = `scaleX(${pct / 100})`;
  const pctEl = $(`${prefix}-progress-pct`);
  if (pctEl) pctEl.textContent = `${pct}%`;
  if (text !== null) {
    const textEl = $(`${prefix}-progress-text`);
    if (textEl) textEl.textContent = text;
  }
}

export function hydrateDialogTemplate(dialogId) {
  const dlg = document.getElementById(dialogId);
  if (!dlg) return null;
  const tpl = dlg.querySelector(":scope > template");
  if (tpl && tpl.content) {
    dlg.appendChild(tpl.content.cloneNode(true));
    tpl.remove();
  }
  return dlg;
}

function showSqlImportSummaryDialog(out, filePath, targetDb, mode) {
  const dlg = $("dlg-sql-import-summary");
  if (!dlg) return;
  const fileName = String(filePath || "").split(/[\\/]/).pop() || filePath;
  const dbLabel = targetDb || "脚本内置 USE / 当前默认库";
  if ($("sqlimp-sum-meta")) {
    $("sqlimp-sum-meta").textContent =
      `目标数据库：${dbLabel} · 文件：${fileName} · 成功执行：${out.executedCount} 条 · 总耗时：${out.elapsedMs} ms` +
      (out.errorCount > 0 ? ` · 跳过失败：${out.errorCount} 条` : "");
  }
  const sandboxEl = $("sqlimp-sum-sandbox");
  if (sandboxEl) {
    if (mode === "Sandbox" && out.executedCount > 0) {
      sandboxEl.textContent = "当前处于沙盒模式，变更尚未提交（可通过顶栏「提交 / 回滚」控制）。";
      sandboxEl.classList.remove("hidden");
    } else {
      sandboxEl.classList.add("hidden");
    }
  }
  const errBox = $("sqlimp-sum-errors");
  if (errBox) {
    if (out.errors?.length) {
      errBox.innerHTML = out.errors
        .slice(0, 50)
        .map(
          (er) =>
            `<div><strong>第 ${er.statementIndex} 条失败：</strong>${escapeHtml(er.error)}<br/><code>${escapeHtml(er.preview)}</code></div>`
        )
        .join("<hr style='border:none;border-top:1px solid var(--border);margin:4px 0'/>");
      errBox.classList.remove("hidden");
    } else {
      errBox.innerHTML = "";
      errBox.classList.add("hidden");
    }
  }
  if (!dlg.dataset.boundSummary) {
    dlg.dataset.boundSummary = "1";
    const closeAndFocus = () => {
      if (dlg.open) dlg.close();
      hooks.onFocusEditor?.();
    };
    $("btn-sqlimp-sum-ok")?.addEventListener("click", closeAndFocus);
    dlg.addEventListener("cancel", (ev) => {
      ev.preventDefault();
      closeAndFocus();
    });
    dlg.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && dlg.open) {
        ev.preventDefault();
        closeAndFocus();
      }
    });
  }
  dlg.showModal();
  requestAnimationFrame(() => $("btn-sqlimp-sum-ok")?.focus());
}

function formatBytesHuman(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function updateSqlImportModeGuard() {
  const guardEl = $("sqlimp-mode-guard");
  const guardText = $("sqlimp-mode-guard-text");
  const startBtn = $("btn-sqlimp-start");
  const filePath = $("sqlimp-file-path")?.value.trim() || "";
  const mode = appState.safetyState?.mode || "Normal";
  if (!guardEl || !guardText || !startBtn) return;

  if (mode === "ReadOnly") {
    guardText.textContent = "当前处于「只读模式」，禁止导入执行 .sql 脚本。您可以取消导入，或切换至「正常模式」后继续。";
    guardEl.className = "form-feedback danger";
    guardEl.classList.remove("hidden");
    $("btn-sqlimp-switch-normal")?.classList.remove("hidden");
    startBtn.disabled = true;
    return;
  }

  if (mode === "Sandbox" && sqlImportPreflight?.hasDdl) {
    const sample = sqlImportPreflight.sampleDdlPreview
      ? `（例如：${sqlImportPreflight.sampleDdlPreview}）`
      : "";
    guardText.textContent = `检测到脚本包含 DDL 语句${sample}，会触发 MySQL 隐式提交。沙盒模式已拦截，请取消或切换至「正常模式」执行。`;
    guardEl.className = "form-feedback danger";
    guardEl.classList.remove("hidden");
    $("btn-sqlimp-switch-normal")?.classList.remove("hidden");
    startBtn.disabled = true;
    return;
  }

  if (mode === "Sandbox" && filePath) {
    guardText.textContent = "沙盒模式提示：未检测到 DDL，纯 DML 脚本将在当前活跃主连接（autocommit = 0）内执行，结束后可通过顶栏「提交 / 回滚」控制。";
    guardEl.className = "form-feedback";
    guardEl.classList.remove("hidden");
    $("btn-sqlimp-switch-normal")?.classList.add("hidden");
    startBtn.disabled = false;
    return;
  }

  if (mode === "Normal" && sqlImportPreflight?.hasDangerous) {
    const sample = sqlImportPreflight.sampleDangerPreview
      ? `（例如：${sqlImportPreflight.sampleDangerPreview}）`
      : "";
    guardText.textContent = `高危操作提醒：脚本包含 DROP / TRUNCATE 等不可逆语句${sample}，请仔细核对目标库后再执行。`;
    guardEl.className = "form-feedback danger";
    guardEl.classList.remove("hidden");
    $("btn-sqlimp-switch-normal")?.classList.add("hidden");
    startBtn.disabled = !filePath;
    return;
  }

  guardEl.classList.add("hidden");
  startBtn.disabled = !filePath;
}

async function runSqlImportPreflight(filePath) {
  sqlImportPreflight = null;
  const infoEl = $("sqlimp-preflight-info");
  if (!filePath) {
    infoEl?.classList.add("hidden");
    updateSqlImportModeGuard();
    return;
  }
  try {
    const pre = await api.inspectSqlImport(filePath);
    sqlImportPreflight = pre;
    if (infoEl) {
      const tags = [];
      if (pre.hasDdl) tags.push("含 DDL");
      if (pre.hasDangerous) tags.push("含高危语句");
      infoEl.textContent = `文件：${pre.fileName} · 大小：${formatBytesHuman(pre.fileSizeBytes)} · 约 ${pre.statementCount} 条语句${tags.length ? `（${tags.join(" / ")}）` : ""}`;
      infoEl.classList.remove("hidden");
    }
  } catch (e) {
    if (infoEl) {
      infoEl.textContent = `预检提示：${e}`;
      infoEl.classList.remove("hidden");
    }
  }
  updateSqlImportModeGuard();
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function populateDbSelect(selectEl, preferredDb = null) {
  if (!selectEl) return;
  selectEl.innerHTML = `<option value="">（不指定 / 沿用脚本内 USE）</option>`;
  const dbs = appState.metadata?.databases || [];
  const activeDb = preferredDb || appState.activeConnection?.database || "";
  for (const db of dbs) {
    const opt = document.createElement("option");
    opt.value = db;
    opt.textContent = db;
    if (db === activeDb) opt.selected = true;
    selectEl.appendChild(opt);
  }
}

/* ==================== .sql 流式导入弹窗 ==================== */
export async function openSqlImportDialog(initialFilePath = "", preferredDb = null) {
  if (!appState.activeConnection) {
    hooks.onMessage?.("请先连接数据库", "流式执行 .sql 脚本前，请先连接到 MySQL 数据库。", true);
    return;
  }
  ensureSqlImportHydrated();

  $("sqlimp-file-path").value = initialFilePath || "";
  populateDbSelect($("sqlimp-target-db"), preferredDb);
  $("sqlimp-error-policy").value = "abort";
  $("sqlimp-preflight-info")?.classList.add("hidden");
  $("sqlimp-mode-guard")?.classList.add("hidden");
  $("sqlimp-progress-wrap").classList.add("hidden");
  $("sqlimp-errors").classList.add("hidden");
  $("sqlimp-errors").innerHTML = "";
  $("btn-sqlimp-stop")?.classList.add("hidden");
  $("btn-sqlimp-start").disabled = !initialFilePath;
  syncCustomSelectsIn($("dlg-sql-import"));
  $("dlg-sql-import").showModal();
  if (initialFilePath) {
    await runSqlImportPreflight(initialFilePath);
  } else {
    sqlImportPreflight = null;
    updateSqlImportModeGuard();
  }
}

/* ==================== Mock Data 拟真生成器弹窗 ==================== */
function inferDefaultRule(col, fkSampleObj) {
  const extraUpper = String(col.extra || "").toUpperCase();
  const isAuto = extraUpper.includes("AUTO_INCREMENT");
  const isGen = extraUpper.includes("GENERATED");
  const fkValues = fkSampleObj?.sampleValues || [];
  return {
    name: col.name,
    dataType: col.dataType,
    columnType: col.columnType,
    isNullable: Boolean(col.isNullable),
    skip: isAuto || isGen,
    generator: fkSampleObj ? "fk" : "auto",
    maxLength: col.maxLength || null,
    fkSamples: fkValues,
    _metaExtra: extraUpper,
    _fkRefLabel: fkSampleObj
      ? `${fkSampleObj.referencedTableName}.${fkSampleObj.referencedColumnName} (采样 ${fkValues.length} 条)`
      : null,
  };
}

function renderMockRulesTable() {
  const tbody = $("mock-rules-tbody");
  if (!tbody) return;
  tbody.innerHTML = mockRules
    .map((r, idx) => {
      const tag = r._metaExtra.includes("AUTO_INCREMENT")
        ? " [自增]"
        : r._metaExtra.includes("GENERATED")
        ? " [生成列]"
        : "";
      const fkHint = r._fkRefLabel ? `<div class="text-xs text-muted">外键: ${escapeHtml(r._fkRefLabel)}</div>` : "";
      return `
        <tr>
          <td><strong>${escapeHtml(r.name)}</strong><span class="text-xs text-muted">${tag}</span></td>
          <td><code>${escapeHtml(r.columnType)}</code></td>
          <td><input type="checkbox" data-mock-skip="${idx}" ${r.skip ? "checked" : ""} /></td>
          <td>
            <select data-mock-gen="${idx}" class="tdev-cell-select" ${r.skip ? "disabled" : ""}>
              <option value="auto" ${r.generator === "auto" ? "selected" : ""}>智能匹配（按列名/类型/ENUM）</option>
              ${r._fkRefLabel ? `<option value="fk" ${r.generator === "fk" ? "selected" : ""}>外键父表采样</option>` : ""}
              <option value="name" ${r.generator === "name" ? "selected" : ""}>中文姓名</option>
              <option value="email" ${r.generator === "email" ? "selected" : ""}>邮箱 Email</option>
              <option value="phone" ${r.generator === "phone" ? "selected" : ""}>手机号</option>
              <option value="int" ${r.generator === "int" ? "selected" : ""}>随机整数</option>
              <option value="decimal" ${r.generator === "decimal" ? "selected" : ""}>金额小数</option>
              <option value="date" ${r.generator === "date" ? "selected" : ""}>日期 (DATE)</option>
              <option value="datetime" ${r.generator === "datetime" ? "selected" : ""}>日期时间 (DATETIME)</option>
              <option value="text" ${r.generator === "text" ? "selected" : ""}>随机短文本</option>
              ${r.isNullable ? `<option value="null" ${r.generator === "null" ? "selected" : ""}>全部为 NULL</option>` : ""}
            </select>
            ${fkHint}
          </td>
        </tr>
      `;
    })
    .join("");
}

function buildMockPayload() {
  return {
    database: mockCtx.database,
    table: mockCtx.table,
    rowCount: Math.min(100000, Math.max(1, Number($("mock-row-count").value) || 100)),
    batchSize: Math.min(1000, Math.max(500, Number($("mock-batch-size").value) || 500)),
    rules: mockRules.map((r) => ({
      name: r.name,
      dataType: r.dataType,
      columnType: r.columnType,
      isNullable: r.isNullable,
      skip: r.skip,
      generator: r.generator,
      maxLength: r.maxLength,
      fkSamples: r.fkSamples,
    })),
  };
}

async function refreshMockPreview() {
  if (!mockCtx) return;
  try {
    const sql = await api.previewMockDataSql(buildMockPayload());
    animateModalHeight($("dlg-mock-data"), () => {
      $("mock-preview-pre").textContent = sql;
    });
  } catch (e) {
    animateModalHeight($("dlg-mock-data"), () => {
      $("mock-preview-pre").textContent = `预览生成失败：${e}`;
    });
  }
}

export async function openMockDataDialog(database, table) {
  if (!appState.activeConnection) {
    hooks.onMessage?.("请先连接数据库", "生成测试数据前请先连接 MySQL。", true);
    return;
  }
  const mode = appState.safetyState?.mode || "Normal";
  if (mode === "ReadOnly") {
    hooks.onMessage?.("只读模式保护", "只读模式下禁止向数据表插入模拟测试数据，请先切换至「正常」或「沙盒」模式。", true);
    return;
  }
  ensureMockDataHydrated();

  hooks.onStatus?.(`正在读取 ${database}.${table} 字段与外键上下文...`);
  try {
    mockCtx = await api.fetchMockTableContext(database, table);
    const fkByCol = new Map((mockCtx.fkSamples || []).map((f) => [f.columnName, f]));
    mockRules = (mockCtx.columns || []).map((c) => inferDefaultRule(c, fkByCol.get(c.name)));

    $("mock-target-label").textContent = `目标表：\`${database}\`.\`${table}\`${
      mode === "Sandbox" ? "（沙盒模式：生成数据将写入当前未提交事务，支持一键回滚）" : ""
    }`;

    const emptyFks = (mockCtx.fkSamples || []).filter((f) => !f.sampleValues?.length);
    const fkNotice = $("mock-fk-notice");
    if (emptyFks.length > 0) {
      fkNotice.textContent = `外键提示：父表 ${emptyFks
        .map((f) => `${f.referencedTableName}.${f.referencedColumnName}`)
        .join("、")} 暂无样本数据，直接插入可能触发外键约束报错 (1452)，建议先为父表造数。`;
      fkNotice.classList.remove("hidden");
    } else if ((mockCtx.fkSamples || []).length > 0) {
      fkNotice.textContent = `已自动从 ${mockCtx.fkSamples.length} 个外键父表抽取合法主键值供采样关联。`;
      fkNotice.classList.remove("hidden");
    } else {
      fkNotice.classList.add("hidden");
    }

    $("mock-progress-wrap").classList.add("hidden");
    renderMockRulesTable();
    syncCustomSelectsIn($("dlg-mock-data"));
    await refreshMockPreview();
    $("dlg-mock-data").showModal();
  } catch (e) {
    hooks.onMessage?.("初始化测试数据生成器失败", String(e), true);
  }
}

/* ==================== 多格式文件导出弹窗 ==================== */
function syncExportDialogUI() {
  if (!exportState) return;
  const isDbOrTable = exportState.mode === "db-or-table";
  const fmtSel = $("export-format-select");
  const fmt = fmtSel?.value || "sql";
  const sqlOpts = $("export-sql-options");
  const largeHint = $("export-large-hint");
  const copyBtn = $("btn-export-copy");

  if (fmtSel) {
    Array.from(fmtSel.options).forEach((opt) => {
      if (isDbOrTable) {
        opt.hidden = opt.value !== "sql" && opt.value !== "xlsx";
      } else {
        opt.hidden = false;
      }
    });
    if (isDbOrTable && fmt !== "sql" && fmt !== "xlsx") {
      fmtSel.value = "sql";
    }
    syncCustomSelectsIn($("dlg-export-data"));
  }

  const activeFmt = fmtSel?.value || "sql";
  if (sqlOpts) {
    sqlOpts.classList.toggle("hidden", !(isDbOrTable && activeFmt === "sql"));
  }
  if ($("export-opt-createdb-wrap")) {
    $("export-opt-createdb-wrap").classList.toggle("hidden", Boolean(exportState.table));
  }
  if (copyBtn) {
    copyBtn.classList.toggle("hidden", isDbOrTable || activeFmt === "xlsx");
  }
  if (largeHint) {
    const est = Number(exportState.estimatedRows || (exportState.rows || []).length || 0);
    if (activeFmt === "xlsx" && est > 100000) {
      largeHint.textContent = `提示：当前预估约 ${est.toLocaleString()} 行（超过 100,000 行），导出 Excel 耗时较长且受单 Sheet 1,048,576 行上限约束，建议大表优先选择 SQL (.sql) 格式。`;
      largeHint.classList.remove("hidden");
    } else {
      largeHint.classList.add("hidden");
    }
  }
}

export function openExportDataDialog(payload) {
  ensureExportDataHydrated();
  exportState = payload;
  const isDbOrTable = payload.mode === "db-or-table";
  const fmtSel = $("export-format-select");
  if (fmtSel) {
    fmtSel.value = payload.defaultFormat || (isDbOrTable ? "sql" : "csv");
  }
  if (isDbOrTable) {
    $("export-dlg-title").textContent = payload.table
      ? `导出单表：${payload.database}.${payload.table}`
      : `导出整个数据库：${payload.database}`;
    $("export-summary-hint").textContent = payload.table
      ? "将使用独立连接与一致性快照流式读取全表数据，绕开前端预览行数限制，不阻塞主编辑区。"
      : "将使用独立连接与一致性快照按「基表优先、视图在后」顺序流式导出整库对象与数据。";
  } else {
    $("export-dlg-title").textContent = payload.table
      ? `导出表数据：${payload.database}.${payload.table}`
      : "导出查询结果";
    $("export-summary-hint").textContent = `当前共 ${(payload.rows || []).length} 行 · ${(payload.columns || []).length} 列；支持保存为本地文件（含 Excel .xlsx）或复制到剪贴板。`;
  }
  $("export-progress-wrap")?.classList.add("hidden");
  $("export-outcome-summary")?.classList.add("hidden");
  $("btn-export-cancel-task")?.classList.add("hidden");
  $("btn-export-save-file").disabled = false;
  syncExportDialogUI();
  $("dlg-export-data").showModal();
}

/* ==================== 初始化事件绑定 ==================== */
function ensureSqlImportHydrated() {
  if (sqlImportHydrated) return;
  sqlImportHydrated = true;
  hydrateDialogTemplate("dlg-sql-import");

  // .sql 文件选择
  $("btn-sqlimp-pick")?.addEventListener("click", async () => {
    try {
      const path = await api.pickLocalFile("选择要导入执行的 .sql 脚本文件", "SQL 脚本", ["sql"]);
      if (path) {
        $("sqlimp-file-path").value = path;
        await runSqlImportPreflight(path);
      }
    } catch (e) {
      hooks.onMessage?.("选择文件失败", String(e), true);
    }
  });

  $("btn-sqlimp-switch-normal")?.addEventListener("click", async () => {
    await hooks.onSwitchToNormal?.();
    updateSqlImportModeGuard();
  });

  $("btn-sqlimp-stop")?.addEventListener("click", async () => {
    try {
      await api.stopActiveQuery();
    } catch {}
  });

  $("btn-sqlimp-start")?.addEventListener("click", async () => {
    const filePath = $("sqlimp-file-path").value.trim();
    if (!filePath) return;
    const targetDb = $("sqlimp-target-db").value || null;
    const errorPolicy = $("sqlimp-error-policy").value || "abort";
    const startBtn = $("btn-sqlimp-start");
    const stopBtn = $("btn-sqlimp-stop");
    const dlgImport = $("dlg-sql-import");
    const modeAtStart = appState.safetyState?.mode || "Normal";
    startBtn.disabled = true;
    stopBtn?.classList.remove("hidden");
    animateModalHeight(dlgImport, () => {
      updateDeterminateProgress("sqlimp", {
        percent: 0,
        text: "正在流式解析执行 .sql...",
        visible: true,
      });
      $("sqlimp-errors").classList.add("hidden");
      $("sqlimp-errors").innerHTML = "";
    });

    try {
      const out = await api.executeSqlImport(filePath, targetDb, errorPolicy);
      if (out.safetyState) hooks.onSafetySync?.(out.safetyState);
      animateModalHeight(dlgImport, () => {
        const statusWord = out.cancelled ? "已中止" : "完成";
        updateDeterminateProgress("sqlimp", {
          percent: 100,
          text: `${statusWord}：成功执行 ${out.executedCount} 条，失败 ${out.errorCount} 条（耗时 ${out.elapsedMs} ms）`,
          visible: true,
        });
        if (out.errors?.length) {
          const errBox = $("sqlimp-errors");
          errBox.innerHTML = out.errors
            .slice(0, 50)
            .map(
              (er) =>
                `<div><strong>第 ${er.statementIndex} 条失败：</strong>${escapeHtml(er.error)}<br/><code>${escapeHtml(er.preview)}</code></div>`
            )
            .join("<hr style='border:none;border-top:1px solid var(--border);margin:4px 0'/>");
          errBox.classList.remove("hidden");
        }
      });
      hooks.onStatus?.(`SQL 脚本导入${out.cancelled ? "已中止" : "完成"}：成功 ${out.executedCount} 条，失败 ${out.errorCount} 条`);
      hooks.onRefreshMeta?.();
      if (!out.cancelled) {
        if (dlgImport?.open) dlgImport.close();
        showSqlImportSummaryDialog(out, filePath, targetDb, out.safetyState?.mode || modeAtStart);
      }
    } catch (e) {
      hooks.onMessage?.("流式导入 .sql 失败", String(e), true);
    } finally {
      stopBtn?.classList.add("hidden");
      updateSqlImportModeGuard();
    }
  });
}

function ensureMockDataHydrated() {
  if (mockDataHydrated) return;
  mockDataHydrated = true;
  hydrateDialogTemplate("dlg-mock-data");

  // 规则委托编辑
  $("mock-rules-tbody")?.addEventListener("change", (ev) => {
    const skipIdx = ev.target.dataset?.mockSkip;
    if (skipIdx !== undefined) {
      mockRules[Number(skipIdx)].skip = ev.target.checked;
      animateModalHeight($("dlg-mock-data"), () => renderMockRulesTable());
      refreshMockPreview();
      return;
    }
    const genIdx = ev.target.dataset?.mockGen;
    if (genIdx !== undefined) {
      mockRules[Number(genIdx)].generator = ev.target.value;
      refreshMockPreview();
    }
  });

  $("btn-mock-preview")?.addEventListener("click", refreshMockPreview);

  $("btn-mock-start")?.addEventListener("click", async () => {
    if (!mockCtx) return;
    const btn = $("btn-mock-start");
    btn.disabled = true;
    animateModalHeight($("dlg-mock-data"), () => {
      updateDeterminateProgress("mock", { percent: 0, visible: true });
    });
    try {
      const out = await api.executeMockDataInsert(buildMockPayload());
      if (out.safetyState) hooks.onSafetySync?.(out.safetyState);
      $("dlg-mock-data").close();
      const msg = `测试数据生成完成：已插入 ${out.insertedRows} 行（耗时 ${out.elapsedMs} ms）`;
      hooks.onStatus?.(msg);
      hooks.onToast?.(msg);
    } catch (e) {
      hooks.onMessage?.("测试数据生成失败", String(e), true);
    } finally {
      btn.disabled = false;
    }
  });
}

function ensureExportDataHydrated() {
  if (exportDataHydrated) return;
  exportDataHydrated = true;
  hydrateDialogTemplate("dlg-export-data");

  // 导出文件弹窗
  $("export-format-select")?.addEventListener("change", () => {
    animateModalHeight($("dlg-export-data"), syncExportDialogUI);
  });

  $("btn-export-cancel-task")?.addEventListener("click", async () => {
    try {
      await api.stopActiveQuery();
    } catch {}
  });

  $("btn-export-copy")?.addEventListener("click", async () => {
    if (!exportState || exportState.mode === "db-or-table") return;
    const fmt = $("export-format-select").value || "csv";
    if (fmt === "xlsx") return;
    const text = exportState.formatter(fmt, exportState.columns, exportState.rows, {
      database: exportState.database,
      table: exportState.table,
    });
    await navigator.clipboard.writeText(text);
    $("dlg-export-data").close();
    hooks.onToast?.(`已复制 ${fmt.toUpperCase()} 格式数据到剪贴板`);
  });

  $("btn-export-save-file")?.addEventListener("click", async () => {
    if (!exportState) return;
    const fmt = $("export-format-select").value || "csv";
    const ext = fmt === "insert" || fmt === "sql" ? "sql" : fmt === "markdown" ? "md" : fmt;
    const baseName = exportState.table
      ? `${exportState.table}.${ext}`
      : exportState.database && exportState.mode === "db-or-table"
      ? `${exportState.database}.${ext}`
      : `query_result.${ext}`;

    try {
      if (exportState.mode === "db-or-table" || fmt === "xlsx") {
        const pickedPath = await api.pickTransferSavePath(baseName, `${ext.toUpperCase()} 文件`, [ext]);
        if (!pickedPath) return;

        const saveBtn = $("btn-export-save-file");
        const cancelBtn = $("btn-export-cancel-task");
        const dlg = $("dlg-export-data");
        saveBtn.disabled = true;
        cancelBtn?.classList.remove("hidden");
        animateModalHeight(dlg, () => {
          $("export-outcome-summary")?.classList.add("hidden");
          updateDeterminateProgress("export", {
            percent: 0,
            text: "正在连接并导出…",
            visible: true,
          });
        });

        let out;
        if (exportState.mode === "db-or-table") {
          out = await api.exportDatabaseOrTable({
            format: fmt === "xlsx" ? "xlsx" : "sql",
            scope: $("export-scope-select")?.value || "structure_data",
            database: exportState.database,
            table: exportState.table || null,
            dropIfExists: Boolean($("export-opt-drop")?.checked),
            createDbIfNotExists: Boolean($("export-opt-createdb")?.checked),
            batchSize: Math.min(2000, Math.max(1, Number($("export-batch-size")?.value) || 300)),
            filePath: pickedPath,
          });
        } else {
          out = await api.exportQueryRowsXlsx({
            columns: (exportState.columns || []).map((c) => c.name || ""),
            rows: (exportState.rows || []).map((row) =>
              row.map((cell) => ({
                kind: cell?.kind || "null",
                value: String(cell?.value ?? ""),
              }))
            ),
            filePath: pickedPath,
            sheetName: exportState.table || "QueryResult",
          });
        }

        const notes = [];
        const omittedTotal =
          Number(out.omittedTriggers || 0) +
          Number(out.omittedRoutines || 0) +
          Number(out.omittedEvents || 0);
        if (omittedTotal > 0) {
          notes.push(
            `提示：未包含 ${out.omittedTriggers} 个触发器 / ${out.omittedRoutines} 个存储过程或函数 / ${out.omittedEvents} 个事件`
          );
        }
        if (out.xlsxRowLimitHit) {
          notes.push("已触及 Excel 单 Sheet 1,048,576 行上限，超出部分已停止写入");
        }
        if (out.xlsxCellTruncated) {
          notes.push("部分超长单元格已按 Excel 32,767 字符上限安全截断");
        }

        const summaryText = `${out.cancelled ? "已中止" : "导出成功"}：${out.objectCount} 个对象，共 ${out.rowsExported} 行，耗时 ${out.elapsedMs} ms → ${out.filePath}${notes.length ? `\n${notes.join("；")}` : ""}`;
        animateModalHeight(dlg, () => {
          updateDeterminateProgress("export", {
            percent: 100,
            text: out.cancelled ? "导出已中止" : "导出完成",
            visible: true,
          });
          const sumEl = $("export-outcome-summary");
          if (sumEl) {
            sumEl.textContent = summaryText;
            sumEl.classList.remove("hidden");
          }
        });
        hooks.onStatus?.(summaryText);
        if (!out.cancelled) hooks.onToast?.(`已成功导出至 ${out.filePath}`);
      } else {
        const raw = exportState.formatter(fmt, exportState.columns, exportState.rows, {
          database: exportState.database,
          table: exportState.table,
        });
        const content = fmt === "csv" ? `\uFEFF${raw}` : raw;
        const savedPath = await api.saveExportedFile(baseName, `${ext.toUpperCase()} 文件`, [ext], content);
        if (savedPath) {
          $("dlg-export-data").close();
          hooks.onToast?.(`已成功导出至 ${savedPath}`);
          hooks.onStatus?.(`数据已导出至 ${savedPath}`);
        }
      }
    } catch (e) {
      hooks.onMessage?.("导出文件失败", String(e), true);
    } finally {
      if ($("btn-export-save-file")) $("btn-export-save-file").disabled = false;
      $("btn-export-cancel-task")?.classList.add("hidden");
    }
  });
}

export function initV3Modals(callbacks = {}) {
  hooks = callbacks;
  if (initialized) return;
  initialized = true;

  api.onSqlImportProgress((ev) => {
    if (!ev) return;
    const progWrap = $("sqlimp-progress-wrap");
    if (!progWrap) return;
    const needExpand = Boolean(progWrap.classList.contains("hidden"));
    const applyProg = () => {
      updateDeterminateProgress("sqlimp", {
        percent: ev.percent,
        text: `已执行 ${ev.executedCount} 条（错误 ${ev.errorCount}）${ev.currentPreview ? ` · ${ev.currentPreview}` : ""}`,
        visible: true,
      });
    };
    if (needExpand) {
      animateModalHeight($("dlg-sql-import"), applyProg);
    } else {
      applyProg();
    }
  });

  api.onMockProgress((ev) => {
    if (!ev) return;
    updateDeterminateProgress("mock", {
      percent: ev.percent,
      text: `已插入 ${ev.insertedRows} / ${ev.totalRows} 行`,
      visible: true,
    });
  });

  api.onTransferExportProgress((ev) => {
    if (!ev) return;
    updateDeterminateProgress("export", {
      percent: ev.percent,
      text: ev.done
        ? `导出完成：共 ${ev.rowsExported} 行`
        : `正在导出 ${ev.currentObject || ""}（${ev.completedObjects}/${ev.totalObjects}）· 已写入 ${ev.rowsExported} 行`,
      visible: true,
    });
  });
}

const CHARSET_COLLATIONS = {
  utf8mb4: ["utf8mb4_unicode_ci", "utf8mb4_general_ci", "utf8mb4_0900_ai_ci", "utf8mb4_bin"],
  utf8mb3: ["utf8mb3_unicode_ci", "utf8mb3_general_ci", "utf8mb3_bin"],
  gbk: ["gbk_chinese_ci", "gbk_bin"],
  latin1: ["latin1_swedish_ci", "latin1_general_ci", "latin1_bin"],
};

function renderCreateDbPreview() {
  const isEdit = Boolean(createDbEditState);
  const name = isEdit ? createDbEditState.database : ($("createdb-name")?.value || "").trim() || "new_database";
  const escaped = name.replace(/`/g, "``");
  const charset = $("createdb-charset")?.value || "utf8mb4";
  const collation = $("createdb-collation")?.value || "utf8mb4_unicode_ci";
  if ($("createdb-preview")) {
    const verb = isEdit ? "ALTER DATABASE" : "CREATE DATABASE";
    $("createdb-preview").textContent = `${verb} \`${escaped}\` CHARACTER SET ${charset} COLLATE ${collation};`;
  }
}

function syncCreateDbCollations(preferredCollation = null) {
  const charset = $("createdb-charset")?.value || "utf8mb4";
  const colSel = $("createdb-collation");
  if (!colSel) return;
  const baseList = CHARSET_COLLATIONS[charset] || CHARSET_COLLATIONS.utf8mb4;
  const list = preferredCollation && !baseList.includes(preferredCollation)
    ? [preferredCollation, ...baseList]
    : baseList;
  colSel.innerHTML = list.map((c) => `<option value="${c}">${c}</option>`).join("");
  if (preferredCollation && list.includes(preferredCollation)) {
    colSel.value = preferredCollation;
  }
  syncCustomSelectsIn($("dlg-create-db"));
  renderCreateDbPreview();
}

async function submitCreateDatabase() {
  const isEdit = Boolean(createDbEditState);
  const name = isEdit ? createDbEditState.database : ($("createdb-name")?.value || "").trim();
  const feedback = $("createdb-feedback");
  if (!name || name.length > 64) {
    if (feedback) {
      feedback.textContent = "请输入合法的数据库名称（1 ~ 64 个字符）";
      feedback.classList.remove("hidden");
    }
    $("createdb-name")?.focus();
    return;
  }
  const mode = appState.safetyState?.mode || "Normal";
  if (mode === "ReadOnly" || mode === "Sandbox") {
    const safetyBox = $("createdb-safety-box");
    const safetyMsg = $("createdb-safety-msg");
    const sqlOp = isEdit ? "ALTER DATABASE" : "CREATE DATABASE";
    if (safetyMsg) {
      safetyMsg.textContent =
        mode === "ReadOnly"
          ? `当前处于「只读模式」，已拦截 ${sqlOp}。是否切换至正常模式并继续？`
          : `当前处于「沙盒模式」，${sqlOp} 会触发隐式提交。是否切换至正常模式并继续？`;
    }
    animateModalHeight($("dlg-create-db"), () => safetyBox?.classList.remove("hidden"));
    return;
  }

  const charset = $("createdb-charset")?.value || "utf8mb4";
  const collation = $("createdb-collation")?.value || "utf8mb4_unicode_ci";
  const shouldSwitch = !isEdit && Boolean($("createdb-switch")?.checked);
  const submitBtn = $("btn-createdb-submit");
  if (submitBtn) submitBtn.disabled = true;
  feedback?.classList.add("hidden");

  try {
    if (isEdit) {
      await api.alterDatabaseCharset(name, charset, collation);
      const doneCb = createDbEditState.onDone;
      $("dlg-create-db")?.close();
      hooks.onStatus?.(`已更新数据库 ${name} 字符集与排序规则`);
      hooks.onToast?.(`数据库「${name}」字符集已更新`, "success");
      await doneCb?.();
    } else {
      const createdName = await api.createDatabase(name, charset, collation);
      $("dlg-create-db")?.close();
      hooks.onStatus?.(`已创建数据库 ${createdName}`);
      hooks.onToast?.(`数据库「${createdName}」创建成功`, "success");
      await hooks.onRefreshMeta?.();
      if (shouldSwitch && createDbSwitchCb) {
        await createDbSwitchCb(createdName);
      }
    }
  } catch (e) {
    if (feedback) {
      feedback.textContent = String(e);
      feedback.classList.remove("hidden");
    }
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

function ensureCreateDbHydrated() {
  if (createDbHydrated) return;
  createDbHydrated = true;
  const dlg = hydrateDialogTemplate("dlg-create-db");
  if (!dlg) return;
  syncCustomSelectsIn(dlg);
  $("createdb-name")?.addEventListener("input", renderCreateDbPreview);
  $("createdb-charset")?.addEventListener("change", () => syncCreateDbCollations());
  $("createdb-collation")?.addEventListener("change", renderCreateDbPreview);
  $("btn-createdb-submit")?.addEventListener("click", submitCreateDatabase);
  $("btn-createdb-switch-normal")?.addEventListener("click", async () => {
    const ok = await hooks.onSwitchToNormal?.();
    if (!ok && appState.safetyState?.mode !== "Normal") return;
    $("createdb-safety-box")?.classList.add("hidden");
    await submitCreateDatabase();
  });
}

export function openCreateDatabaseDialog({ onSwitchDatabase = null } = {}) {
  if (!appState.activeConnection) {
    hooks.onToast?.("请先连接 MySQL 数据库", "warn");
    return;
  }
  createDbEditState = null;
  createDbSwitchCb = onSwitchDatabase;
  ensureCreateDbHydrated();
  if ($("createdb-title")) $("createdb-title").textContent = "创建数据库";
  if ($("btn-createdb-submit")) $("btn-createdb-submit").textContent = "创建数据库";
  if ($("createdb-name")) {
    $("createdb-name").value = "";
    $("createdb-name").disabled = false;
  }
  $("createdb-switch-wrap")?.classList.remove("hidden");
  if ($("createdb-charset")) $("createdb-charset").value = "utf8mb4";
  syncCreateDbCollations();
  $("createdb-safety-box")?.classList.add("hidden");
  $("createdb-feedback")?.classList.add("hidden");
  const dlg = $("dlg-create-db");
  if (dlg && !dlg.open) {
    dlg.showModal();
    requestAnimationFrame(() => $("createdb-name")?.focus());
  }
}

export function openEditDatabaseCharsetDialog({ database, charset = "utf8mb4", collation = "utf8mb4_unicode_ci", onDone = null } = {}) {
  if (!appState.activeConnection || !database) return;
  createDbEditState = { database, onDone };
  createDbSwitchCb = null;
  ensureCreateDbHydrated();
  if ($("createdb-title")) $("createdb-title").textContent = `编辑字符集 / 排序规则：${database}`;
  if ($("btn-createdb-submit")) $("btn-createdb-submit").textContent = "保存修改";
  if ($("createdb-name")) {
    $("createdb-name").value = database;
    $("createdb-name").disabled = true;
  }
  $("createdb-switch-wrap")?.classList.add("hidden");
  const csSel = $("createdb-charset");
  if (csSel) {
    csSel.value = CHARSET_COLLATIONS[charset] ? charset : "utf8mb4";
  }
  syncCreateDbCollations(collation);
  $("createdb-safety-box")?.classList.add("hidden");
  $("createdb-feedback")?.classList.add("hidden");
  const dlg = $("dlg-create-db");
  if (dlg && !dlg.open) {
    dlg.showModal();
    requestAnimationFrame(() => $("createdb-charset")?.focus());
  }
}

function syncDbDangerSubmitState() {
  if (!dbDangerState) return;
  const typed = ($("dbdanger-confirm-input")?.value || "").trim();
  const submitBtn = $("btn-dbdanger-submit");
  if (submitBtn) submitBtn.disabled = typed !== dbDangerState.database;
}

function ensureDbDangerHydrated() {
  if (dbDangerHydrated) return;
  dbDangerHydrated = true;
  const dlg = hydrateDialogTemplate("dlg-db-danger");
  if (!dlg) return;
  syncCustomSelectsIn(dlg);
  $("dbdanger-confirm-input")?.addEventListener("input", syncDbDangerSubmitState);
  $("btn-dbdanger-submit")?.addEventListener("click", async () => {
    if (!dbDangerState) return;
    const { database, mode, onDone } = dbDangerState;
    const submitBtn = $("btn-dbdanger-submit");
    const feedback = $("dbdanger-feedback");
    if (submitBtn) submitBtn.disabled = true;
    feedback?.classList.add("hidden");
    try {
      if (mode === "clear") {
        const clearMode = $("dbdanger-mode")?.value || "truncate_all";
        const res = await api.clearDatabase(database, clearMode);
        if (res.failed && res.failed.length > 0) {
          const lines = res.failed.slice(0, 8).map((f) => `• ${f.name}: ${f.error}`);
          if (feedback) {
            feedback.textContent = `已完成 ${res.succeeded.length} 张，失败 ${res.failed.length} 张（可能受外键约束或权限影响）：\n${lines.join("\n")}`;
            feedback.classList.remove("hidden");
          }
          hooks.onToast?.(`清空完成但有 ${res.failed.length} 项失败`, "warn");
          await onDone?.();
          return;
        }
        $("dlg-db-danger")?.close();
        hooks.onToast?.(`已清空数据库「${database}」（共 ${res.succeeded.length} 项）`, "success");
        await onDone?.();
      } else {
        await api.dropDatabase(database);
        $("dlg-db-danger")?.close();
        hooks.onToast?.(`已删除数据库「${database}」`, "success");
        await onDone?.();
      }
    } catch (e) {
      if (feedback) {
        feedback.textContent = String(e);
        feedback.classList.remove("hidden");
      }
    } finally {
      syncDbDangerSubmitState();
    }
  });
}

export function openDatabaseDangerDialog({ database, mode = "drop", tableCount = 0, onDone = null } = {}) {
  if (!database) return;
  const sys = new Set(["mysql", "information_schema", "performance_schema", "sys"]);
  if (sys.has(database.toLowerCase())) {
    hooks.onToast?.(`系统核心库「${database}」禁止执行该操作`, "warn");
    return;
  }
  dbDangerState = { database, mode, onDone };
  ensureDbDangerHydrated();
  const isClear = mode === "clear";
  if ($("dbdanger-title")) $("dbdanger-title").textContent = isClear ? `清空数据库：${database}` : `删除数据库：${database}`;
  if ($("dbdanger-desc")) {
    $("dbdanger-desc").textContent = isClear
      ? `该操作不可逆（DDL 会触发隐式提交，无法回滚）！\n目标数据库：${database}（当前已加载约 ${tableCount} 个对象）。\n请确认外键依赖后再执行。`
      : `该操作不可逆（DROP DATABASE 无法回滚）！\n将永久删除数据库「${database}」及其全部表、视图、数据和例程（约 ${tableCount} 个对象）。`;
  }
  $("dbdanger-mode-row")?.classList.toggle("hidden", !isClear);
  if ($("dbdanger-target-name")) $("dbdanger-target-name").textContent = database;
  if ($("dbdanger-confirm-input")) $("dbdanger-confirm-input").value = "";
  $("dbdanger-feedback")?.classList.add("hidden");
  if ($("btn-dbdanger-submit")) {
    $("btn-dbdanger-submit").textContent = isClear ? "确认清空数据库" : "确认永久删除";
    $("btn-dbdanger-submit").disabled = true;
  }
  const dlg = $("dlg-db-danger");
  if (dlg && !dlg.open) {
    dlg.showModal();
    requestAnimationFrame(() => $("dbdanger-confirm-input")?.focus());
  }
}
