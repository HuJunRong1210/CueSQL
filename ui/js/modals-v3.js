import { api } from "./api.js";
import { appState } from "./state.js";
import { animateModalHeight } from "./motion.js";
import { syncCustomSelectsIn } from "./custom-select.js";

const $ = (id) => document.getElementById(id);

let initialized = false;
let hooks = {};
let mockCtx = null;
let mockRules = [];
let exportState = null;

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
export function openSqlImportDialog(initialFilePath = "", preferredDb = null) {
  if (!appState.activeConnection) {
    hooks.onMessage?.("请先连接数据库", "流式执行 .sql 脚本前，请先连接到 MySQL 数据库。", true);
    return;
  }
  const mode = appState.safetyState?.mode || "Normal";
  if (mode === "ReadOnly") {
    hooks.onMessage?.("只读模式保护", "只读模式下禁止流式导入 .sql 脚本，请先切换至「正常模式」。", true);
    return;
  }

  $("sqlimp-file-path").value = initialFilePath || "";
  populateDbSelect($("sqlimp-target-db"), preferredDb);
  $("sqlimp-error-policy").value = "abort";
  $("sqlimp-progress-wrap").classList.add("hidden");
  $("sqlimp-errors").classList.add("hidden");
  $("sqlimp-errors").innerHTML = "";
  $("btn-sqlimp-start").disabled = !initialFilePath;
  syncCustomSelectsIn($("dlg-sql-import"));
  $("dlg-sql-import").showModal();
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
export function openExportDataDialog(payload) {
  exportState = payload;
  $("export-dlg-title").textContent = payload.table
    ? `导出表数据：${payload.database}.${payload.table}`
    : "导出查询结果";
  $("export-summary-hint").textContent = `当前共 ${(payload.rows || []).length} 行 · ${(payload.columns || []).length} 列；可保存到本地文件或复制到剪贴板。`;
  $("dlg-export-data").showModal();
}

/* ==================== 初始化事件绑定 ==================== */
export function initV3Modals(callbacks = {}) {
  hooks = callbacks;
  if (initialized) return;
  initialized = true;

  // .sql 文件选择
  $("btn-sqlimp-pick")?.addEventListener("click", async () => {
    try {
      const path = await api.pickLocalFile("选择要导入执行的 .sql 脚本文件", "SQL 脚本", ["sql"]);
      if (path) {
        $("sqlimp-file-path").value = path;
        $("btn-sqlimp-start").disabled = false;
      }
    } catch (e) {
      hooks.onMessage?.("选择文件失败", String(e), true);
    }
  });

  $("btn-sqlimp-start")?.addEventListener("click", async () => {
    const filePath = $("sqlimp-file-path").value.trim();
    if (!filePath) return;
    const targetDb = $("sqlimp-target-db").value || null;
    const errorPolicy = $("sqlimp-error-policy").value || "abort";
    const startBtn = $("btn-sqlimp-start");
    const dlgImport = $("dlg-sql-import");
    startBtn.disabled = true;
    animateModalHeight(dlgImport, () => {
      $("sqlimp-progress-wrap").classList.remove("hidden");
      $("sqlimp-progress-fill").style.width = "0%";
      $("sqlimp-progress-pct").textContent = "0%";
      $("sqlimp-progress-text").textContent = "正在流式解析执行 .sql...";
      $("sqlimp-errors").classList.add("hidden");
      $("sqlimp-errors").innerHTML = "";
    });

    try {
      const out = await api.executeSqlFileImport(filePath, targetDb, errorPolicy);
      if (out.safetyState) hooks.onSafetySync?.(out.safetyState);
      animateModalHeight(dlgImport, () => {
        $("sqlimp-progress-fill").style.width = "100%";
        $("sqlimp-progress-pct").textContent = "100%";
        $("sqlimp-progress-text").textContent = `完成：成功执行 ${out.executedCount} 条，失败 ${out.errorCount} 条（耗时 ${out.elapsedMs} ms）`;
        if (out.errors?.length) {
          const errBox = $("sqlimp-errors");
          errBox.innerHTML = out.errors
            .map(
              (er) =>
                `<div><strong>第 ${er.statementIndex} 条失败：</strong>${escapeHtml(er.error)}<br/><code>${escapeHtml(er.preview)}</code></div>`
            )
            .join("<hr style='border:none;border-top:1px solid var(--border);margin:4px 0'/>");
          errBox.classList.remove("hidden");
        }
      });
      hooks.onStatus?.(`SQL 脚本导入完成：成功 ${out.executedCount} 条，失败 ${out.errorCount} 条`);
      hooks.onRefreshMeta?.();
    } catch (e) {
      hooks.onMessage?.("流式导入 .sql 失败", String(e), true);
    } finally {
      startBtn.disabled = false;
    }
  });

  api.onSqlImportProgress((ev) => {
    if (!ev) return;
    const progWrap = $("sqlimp-progress-wrap");
    const needExpand = Boolean(progWrap?.classList.contains("hidden"));
    const applyProg = () => {
      progWrap?.classList.remove("hidden");
      if ($("sqlimp-progress-fill")) $("sqlimp-progress-fill").style.width = `${ev.percent}%`;
      if ($("sqlimp-progress-pct")) $("sqlimp-progress-pct").textContent = `${ev.percent}%`;
      if ($("sqlimp-progress-text")) {
        $("sqlimp-progress-text").textContent = `已执行 ${ev.executedCount} 条（错误 ${ev.errorCount}）${ev.currentPreview ? ` · ${ev.currentPreview}` : ""}`;
      }
    };
    if (needExpand) {
      animateModalHeight($("dlg-sql-import"), applyProg);
    } else {
      applyProg();
    }
  });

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
      $("mock-progress-wrap").classList.remove("hidden");
      $("mock-progress-fill").style.width = "0%";
      $("mock-progress-pct").textContent = "0%";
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

  api.onMockProgress((ev) => {
    if (!ev) return;
    $("mock-progress-wrap")?.classList.remove("hidden");
    if ($("mock-progress-fill")) $("mock-progress-fill").style.width = `${ev.percent}%`;
    if ($("mock-progress-pct")) $("mock-progress-pct").textContent = `${ev.percent}%`;
    if ($("mock-progress-text")) {
      $("mock-progress-text").textContent = `已插入 ${ev.insertedRows} / ${ev.totalRows} 行`;
    }
  });

  // 导出文件弹窗
  $("btn-export-copy")?.addEventListener("click", async () => {
    if (!exportState) return;
    const fmt = $("export-format-select").value || "csv";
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
    const raw = exportState.formatter(fmt, exportState.columns, exportState.rows, {
      database: exportState.database,
      table: exportState.table,
    });
    const content = fmt === "csv" ? `\uFEFF${raw}` : raw;
    const baseName = exportState.table ? `${exportState.table}.${ext}` : `query_result.${ext}`;
    try {
      const savedPath = await api.saveExportedFile(baseName, `${ext.toUpperCase()} 文件`, [ext], content);
      if (savedPath) {
        $("dlg-export-data").close();
        hooks.onToast?.(`已成功导出至 ${savedPath}`);
        hooks.onStatus?.(`数据已导出至 ${savedPath}`);
      }
    } catch (e) {
      hooks.onMessage?.("导出文件失败", String(e), true);
    }
  });
}
