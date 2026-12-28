import { api } from "./api.js";
import { appState, createTab, getActiveTab, getNextAutoQueryTitle, renumberAutoQueryTabs } from "./state.js";
import {
  setEditorContent,
  insertTextAtCursor,
  replaceEditorRange,
  updateEditorSchema,
  getSelectedOrCurrentSqlTarget,
  getAllSqlTarget,
  hasEditorSelection,
  getSelectedText,
  deleteSelectedText,
  selectAllEditor,
  toggleSqlLineComment,
  focusEditor,
  requestEditorMeasure,
  updateCompletionHabits,
} from "./editor.js";
import {
  openSettingsDialog,
  applyVisualSettings,
  resolveIsDark,
  THEME_LABELS,
  APPEARANCE_RECIPES,
  applyAppearanceRecipe,
} from "./settings.js";
import { renderExplainReport } from "./explain.js";
import { checkForUpdatesInteractive } from "./updater.js";
import { sharedContextMenu } from "./context-menu.js";
import {
  getMotionPreset,
  shouldSkipMotion,
  cancelMotion,
  cancelMotionsByPrefix,
  runMotion,
  runViewTransition,
  animateModalHeight,
  cancelModalMotion,
  createRafThrottled,
  interruptAndReplay,
  captureInterruptedState,
  hasActiveMotion,
  bumpChannelToken,
  preemptChannelClones,
  trackChannelClone,
  stripCloneGlass,
  EASE_STRUCTURAL,
} from "./motion.js";
import {
  resolvePopoverMountTarget,
  clampPopoverToViewport,
  computeAnchoredPopoverLayout,
  positionAndAnimateAnchoredPopover,
  pushOverlay,
  closeOverlay,
  hasOpenOverlay,
} from "./overlay-manager.js";
import { triggerDockAction } from "./dock.js";
import { syncCustomSelect } from "./custom-select.js";
import { openCellPeekPopover, closeCellPeekPopover, isCellPeekOpen } from "./cell-peek.js";
import { TableDataView } from "./table-data-view.js";
import { TableDesignView } from "./table-design-view.js";
import { ErDiagramView } from "./er-diagram-view.js";
import { formatRowsAs, escapeMysqlIdent } from "./export-utils.js";
import { openSqlImportDialog, openMockDataDialog, openExportDataDialog } from "./modals-v3.js";

const $ = (id) => document.getElementById(id);

export function createQueryRunnerModule(ctx) {
  /* ==================== 报错医生 / SQL 格式化 / EXPLAIN / 学习总结 ==================== */
  function openErrorDoctorDialog(diag, targetRange) {
    ctx.activeErrorDoctorState = {
      target: targetRange,
      fixedSql: diag.fixedSql || null,
      code: diag.code || null,
      source: diag.source || null,
      title: diag.title || "SQL 诊断",
    };

    $("ed-title").textContent = diag.title || "SQL 诊断";
    const lines = [
      diag.explanation,
      "",
      `建议：${diag.suggestion}`,
      "",
      `原始信息：${diag.rawError}`,
    ];
    $("ed-pre").textContent = lines.join("\n");

    const fixWrap = $("ed-fix-wrap");
    const fixBtn = $("btn-ed-fix-rerun");
    if (diag.fixedSql) {
      $("ed-fix-pre").textContent = diag.fixedSql;
      fixWrap.classList.remove("hidden");
      fixBtn.classList.remove("hidden");
    } else {
      fixWrap.classList.add("hidden");
      fixBtn.classList.add("hidden");
    }

    const actionsWrap = $("ed-actions-wrap");
    const actionFeedback = $("ed-action-feedback");
    if (actionFeedback) {
      actionFeedback.textContent = "";
      actionFeedback.classList.add("hidden");
    }
    if (actionsWrap) {
      actionsWrap.innerHTML = "";
      const actions = Array.isArray(diag.actions) ? diag.actions : [];
      if (actions.length > 0) {
        actionsWrap.classList.remove("hidden");
        actions.forEach((act) => {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = act.primary ? "btn btn-sm btn-primary" : "btn btn-sm btn-ghost";
          btn.textContent = act.label || act.id;
          btn.addEventListener("click", async () => {
            btn.disabled = true;
            try {
              if (act.id === "enable_local_infile") {
                const msg = await api.enableServerLocalInfile();
                if (actionFeedback) {
                  actionFeedback.textContent = msg;
                  actionFeedback.classList.remove("hidden");
                }
                ctx.showFluentToast?.("服务端 local_infile 已临时开启", "success");
              } else if (act.id === "copy_check_local_infile" || act.id === "copy_check_secure_priv") {
                const text = act.payload || "SHOW VARIABLES LIKE 'local_infile';";
                await navigator.clipboard.writeText(text);
                ctx.showFluentToast?.(`已复制：${text}`, "success");
              } else if (act.id === "detect_start_mysql") {
                const services = await api.detectLocalMysqlServices();
                if (!services || services.length === 0) {
                  if (actionFeedback) {
                    actionFeedback.textContent = "未自动检测到本机 MySQL/MariaDB 服务（Linux 请运行 sudo systemctl start mysql；Windows 可点「打开服务管理器」手动启动）。";
                    actionFeedback.classList.remove("hidden");
                  }
                } else {
                  actionsWrap.querySelectorAll(".ed-svc-btn").forEach((n) => n.remove());
                  services.forEach((svc) => {
                    const sBtn = document.createElement("button");
                    sBtn.type = "button";
                    sBtn.className = "btn btn-sm btn-primary ed-svc-btn";
                    sBtn.textContent = `启动 ${svc.name}（${svc.status}）`;
                    sBtn.addEventListener("click", async () => {
                      sBtn.disabled = true;
                      try {
                        const r = await api.startLocalMysqlService(svc.name);
                        if (actionFeedback) {
                          actionFeedback.textContent = r;
                          actionFeedback.classList.remove("hidden");
                        }
                      } catch (err) {
                        if (actionFeedback) {
                          actionFeedback.textContent = String(err);
                          actionFeedback.classList.remove("hidden");
                        }
                      } finally {
                        sBtn.disabled = false;
                      }
                    });
                    actionsWrap.appendChild(sBtn);
                  });
                }
              } else if (act.id === "open_service_manager") {
                await api.openServiceManager();
              } else if (act.id === "copy_start_cmd") {
                const isWin = /win/i.test(navigator.userAgent);
                const cmd = isWin ? "net start MySQL80" : "sudo systemctl start mysql";
                await navigator.clipboard.writeText(cmd);
                ctx.showFluentToast?.(`已复制启动命令：${cmd}`, "success");
              }
            } catch (e) {
              if (actionFeedback) {
                actionFeedback.textContent = String(e);
                actionFeedback.classList.remove("hidden");
              }
            } finally {
              btn.disabled = false;
            }
          });
          actionsWrap.appendChild(btn);
        });
      } else {
        actionsWrap.classList.add("hidden");
      }
    }

    $("dlg-error-doctor").showModal();
    if (diag.fixedSql) fixBtn.focus();
  }

  async function applyFixAndRerun() {
    if (!ctx.activeErrorDoctorState?.fixedSql) return;
    const { target, fixedSql } = ctx.activeErrorDoctorState;
    $("dlg-error-doctor").close();
    const newTarget = replaceEditorRange(target.from, target.to, fixedSql);
    ctx.activeErrorDoctorState = null;
    await runOrStopSql(false, newTarget);
  }

  async function handleFormatSql() {
    const target = getSelectedOrCurrentSqlTarget();
    if (!target.sql) return;
    try {
      const formatted = await api.formatSql(target.sql);
      replaceEditorRange(target.from, target.to, formatted);
      ctx.setStatus("SQL 格式化完成");
    } catch (e) {
      ctx.showMessageDialog("SQL 格式化失败", String(e));
    }
  }

  async function handleExplainSql() {
    if (!appState.activeConnection) {
      const msg = "请先连接数据库后再执行性能体检（EXPLAIN）。";
      ctx.setStatus(msg);
      ctx.showFluentToast(msg, "warn");
      return;
    }
    const target = getSelectedOrCurrentSqlTarget();
    if (!target.sql) {
      const msg = "请先在编辑器中输入并选中一条 SQL 语句，或将光标置于查询语句内，再按 Ctrl+E 进行性能体检。";
      ctx.setStatus("未检测到有效 SQL 语句，请输入或将光标置于语句内");
      ctx.showFluentToast(msg, "info");
      focusEditor();
      return;
    }
    ctx.beginTopbarProgress?.();
    try {
      const report = await api.explainSql(target.sql);
      renderExplainReport($("explain-summary"), $("explain-steps"), report);
      const dlgEx = $("dlg-explain");
      dlgEx.showModal();
      runMotion("result:explain-in", dlgEx, [{ opacity: 0 }, { opacity: 1 }], { duration: 220 });
    } catch (e) {
      ctx.showMessageDialog("EXPLAIN 体检失败", String(e));
    } finally {
      ctx.endTopbarProgress?.();
    }
  }

  async function openSqlPlainDialog({ requireSelection = false } = {}) {
    const selected = getSelectedText();
    if (requireSelection && !selected.trim()) {
      ctx.showFluentToast("请先在编辑器中选中一段 SQL，再用大白话拆解执行顺序", "warn");
      focusEditor();
      return;
    }
    const target = selected.trim()
      ? { sql: selected }
      : getSelectedOrCurrentSqlTarget();
    if (!target.sql) {
      ctx.showFluentToast("请先选中或输入一条 SELECT 查询，再拆解执行顺序", "warn");
      focusEditor();
      return;
    }
    try {
      const report = await api.analyzeSqlPlain(target.sql);
      $("plain-summary").textContent = report.summary || "";
      const stepsEl = $("plain-steps");
      const warnEl = $("plain-warnings");
      stepsEl.innerHTML = (report.steps || [])
        .map(
          (step, idx) => `
          <div class="plain-step">
            <span class="plain-step-index">${idx + 1}</span>
            <div>
              <div class="plain-step-title">${ctx.escapeHtml(step.title)}</div>
              <div class="plain-step-detail">${ctx.escapeHtml(step.detail)}</div>
            </div>
          </div>`
        )
        .join("");
      warnEl.innerHTML = (report.warnings || [])
        .map(
          (w) => `
          <div class="plain-warning">
            <strong>${ctx.escapeHtml(w.title)}</strong><br />
            ${ctx.escapeHtml(w.detail)}<br />
            <span>建议：${ctx.escapeHtml(w.suggestion)}</span>
          </div>`
        )
        .join("");
      $("dlg-sql-plain").showModal();
      runMotion("plain:dialog", $("dlg-sql-plain"), [{ opacity: 0 }, { opacity: 1 }], { duration: 220 });
    } catch (e) {
      ctx.showMessageDialog("SQL 拆解失败", String(e));
    }
  }

  const SQL_MISTAKE_LEGACY_STORAGE_KEY = "cuesql.sql-mistakes.v1";
  const MAX_SQL_MISTAKES = 250;
  let sqlMistakesCache = [];
  ctx.summaryActiveTab = "commands";
  let mistakesClearArmed = false;
  let mistakesClearTimer = null;

  function clearSqlMistakesLocal() {
    sqlMistakesCache = [];
    try {
      localStorage.removeItem(SQL_MISTAKE_LEGACY_STORAGE_KEY);
    } catch {}
    api.clearSqlMistakes().catch(() => {});
  }

  async function initSqlMistakesStore() {
    try {
      let entries = await api.loadSqlMistakes();
      if ((!Array.isArray(entries) || entries.length === 0) && localStorage.getItem(SQL_MISTAKE_LEGACY_STORAGE_KEY)) {
        try {
          const legacyRaw = localStorage.getItem(SQL_MISTAKE_LEGACY_STORAGE_KEY);
          const legacyList = legacyRaw ? JSON.parse(legacyRaw) : [];
          if (Array.isArray(legacyList) && legacyList.length > 0) {
            entries = await api.saveSqlMistakes(legacyList);
          }
          localStorage.removeItem(SQL_MISTAKE_LEGACY_STORAGE_KEY);
        } catch {}
      }
      sqlMistakesCache = Array.isArray(entries) ? entries : [];
    } catch {
      sqlMistakesCache = [];
    }
  }

  function loadSqlMistakes() {
    return sqlMistakesCache;
  }

  function saveSqlMistakes(list) {
    sqlMistakesCache = Array.isArray(list) ? list.slice(0, MAX_SQL_MISTAKES) : [];
    api
      .saveSqlMistakes(sqlMistakesCache)
      .then((saved) => {
        if (Array.isArray(saved)) sqlMistakesCache = saved;
      })
      .catch(() => {});
  }

  function categorizeSqlMistake(diag) {
    const code = Number(diag?.code || 0);
    const text = `${diag?.title || ""} ${diag?.explanation || ""}`;
    if ([1055, 1140].includes(code) || /only_full_group_by|分组|GROUP BY/i.test(text)) {
      return "分组与聚合列冲突";
    }
    if ([1062, 1169, 1451, 1452, 1216, 1217, 1215].includes(code) || /外键|唯一|约束|foreign|duplicate/i.test(text)) {
      return "外键 / 唯一约束冲突";
    }
    if (code === 1054 || /Unknown column|字段.*不存在|列.*不存在/i.test(text)) {
      return "字段不存在";
    }
    if (code === 1146 || /table.*doesn't exist|表.*不存在/i.test(text)) {
      return "表不存在";
    }
    if (code === 1064 || /syntax|语法/i.test(text)) {
      return "SQL 语法错误";
    }
    if ([1045, 1049, 2003, 2005, 2013].includes(code)) {
      return "连接与权限问题";
    }
    return "其他执行错误";
  }

  function recordSqlMistake(sql, diag = {}) {
    const text = String(sql || "").trim();
    if (!text) return;
    const category = categorizeSqlMistake(diag);
    const key = `${category}:${diag.code || diag.title || "unknown"}`;
    const now = Date.now();
    const list = loadSqlMistakes();
    let item = list.find((m) => m.key === key);
    if (!item) {
      item = {
        key,
        category,
        code: diag.code ? String(diag.code) : "",
        title: diag.title || category,
        count: 0,
        lastAt: now,
        sqlPreview: text.length > 260 ? `${text.slice(0, 260)}…` : text,
        reason: diag.explanation || "数据库返回了执行错误。",
        fix: diag.fixedSql || diag.suggestion || "根据提示修正列名、表名、分组列或约束条件后重试。",
        samples: [],
      };
      list.unshift(item);
    }
    item.count += 1;
    item.lastAt = now;
    item.title = diag.title || item.title;
    item.reason = diag.explanation || item.reason;
    item.fix = diag.fixedSql || diag.suggestion || item.fix;
    item.sqlPreview = text.length > 260 ? `${text.slice(0, 260)}…` : text;
    item.samples = [text.slice(0, 160), ...(item.samples || []).filter((s) => s !== text.slice(0, 160))].slice(0, 3);
    saveSqlMistakes(list);
  }

  function formatMistakeTime(ts) {
    try {
      return new Date(ts).toLocaleString("zh-CN", { hour12: false });
    } catch {
      return "";
    }
  }

  function renderMistakeBook() {
    const list = loadSqlMistakes();
    const stats = $("mistakes-stats-line");
    const cards = $("mistakes-cards");
    const clearBtn = $("btn-mistakes-clear");
    if (!stats || !cards) return;
    const totalCount = list.reduce((sum, m) => sum + Number(m.count || 0), 0);
    stats.textContent = list.length
      ? `已记录 ${list.length} 类高频错误，累计 ${totalCount} 次失败。按错误类型归类，点击清空可重新开始复盘。`
      : "还没有错题记录。执行失败的 SQL 会自动归类到这里，方便对照原因与正确写法。";
    cards.innerHTML = "";
    list.forEach((m) => {
      const card = document.createElement("div");
      card.className = "mistake-card";
      card.innerHTML = `
        <div class="mistake-head">
          <span class="mistake-freq">${Number(m.count || 0)} 次</span>
          <span>${ctx.escapeHtml(m.category)}</span>
          ${m.code ? `<span class="muted">错误码 ${ctx.escapeHtml(m.code)}</span>` : ""}
          <span class="muted">最近：${ctx.escapeHtml(formatMistakeTime(m.lastAt))}</span>
        </div>
        <pre class="mistake-sql">${ctx.escapeHtml(m.sqlPreview || "")}</pre>
        <div class="mistake-reason">原因：${ctx.escapeHtml(m.reason || "")}</div>
        <div class="mistake-fix">正确写法 / 建议：${ctx.escapeHtml(m.fix || "")}</div>
      `;
      cards.appendChild(card);
    });
    if (clearBtn) clearBtn.disabled = list.length === 0;
  }

  function switchSummaryTab(tab) {
    ctx.summaryActiveTab = tab === "mistakes" ? "mistakes" : "commands";
    const dlg = $("dlg-learning-summary");
    const apply = () => {
      document.querySelectorAll("#summary-tabs [data-summary-tab]").forEach((btn) => {
        const active = btn.dataset.summaryTab === ctx.summaryActiveTab;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-selected", active ? "true" : "false");
      });
      $("summary-commands-view")?.classList.toggle("hidden", ctx.summaryActiveTab !== "commands");
      $("summary-mistakes-view")?.classList.toggle("hidden", ctx.summaryActiveTab !== "mistakes");
      $("btn-summary-export")?.classList.toggle("hidden", ctx.summaryActiveTab !== "commands");
      if (ctx.summaryActiveTab === "mistakes") renderMistakeBook();
    };
    if (dlg?.open) animateModalHeight(dlg, apply);
    else apply();
  }


  async function openLearningSummaryDialog(isExitPrompt = false) {
    try {
      const summary = await api.getLearningSummary();
      $("summary-title").textContent = isExitPrompt
        ? "本次学习总结（退出前提醒）"
        : "高频 SQL 命令学习总结 (Ctrl+L)";
      $("summary-stats-line").textContent = `本次会话共有效执行 ${summary.totalValidSql} 条 SQL，以下为 Top 5 高频命令要点：`;

      const cards = $("summary-cards");
      cards.innerHTML = "";
      if (!summary.topCommands.length) {
        cards.innerHTML = `<div class="summary-card">暂无有效 SQL 执行记录，运行几条 SQL 后再来查看吧！</div>`;
      } else {
        for (const item of summary.topCommands) {
          const div = document.createElement("div");
          div.className = "summary-card";
          div.innerHTML = `
            <div class="font-semibold text-sm">${ctx.escapeHtml(item.command)}（${item.count} 次）— ${ctx.escapeHtml(item.title)}</div>
            <div class="text-sm mt-2">${ctx.escapeHtml(item.tip)}</div>
            <div class="text-xs font-mono text-muted mt-2">示例：${ctx.escapeHtml(item.example)}</div>
          `;
          cards.appendChild(div);
        }
      }

      $("chk-summary-dont-ask").checked = false;
      $("summary-dont-ask-wrap").classList.toggle("hidden", !isExitPrompt);
      $("btn-summary-exit").classList.toggle("hidden", !isExitPrompt);
      renderMistakeBook();
      switchSummaryTab(ctx.summaryActiveTab);
      $("dlg-learning-summary").showModal();
    } catch (e) {
      ctx.showMessageDialog("生成学习总结失败", String(e));
    }
  }


  function openDirtyDecisionDialog(title, message, onDecision) {
    ctx.activeDirtyCallback = onDecision;
    $("dirty-title").textContent = title || "沙盒中有未提交修改";
    $("dirty-pre").textContent = message;
    $("dlg-dirty-decision").showModal();
    requestAnimationFrame(() => {
      $("btn-dirty-cancel")?.focus();
    });
  }

  function getDangerConfirmVerb(sqlText) {
    const upper = String(sqlText || "").trim().toUpperCase();
    if (/^\s*DROP\b/i.test(upper)) return "确认执行 DROP 删除";
    if (/^\s*TRUNCATE\b/i.test(upper)) return "确认清空整表 (TRUNCATE)";
    if (/^\s*DELETE\b/i.test(upper)) return "确认执行 DELETE 删除";
    if (/^\s*UPDATE\b/i.test(upper)) return "确认执行批量 UPDATE";
    return "确认执行高危 SQL";
  }

  let stopPhase = "idle"; // "idle" | "stopping" | "force"
  let stopUpgradeTimer = null;

  function clearStopPhase() {
    stopPhase = "idle";
    if (stopUpgradeTimer) {
      clearTimeout(stopUpgradeTimer);
      stopUpgradeTimer = null;
    }
  }

  async function runOrStopSql(confirmDangerous = false, overrideTarget = null) {
    if (appState.isExecuting) {
      if (stopPhase === "force") {
        ctx.setStatus("正在强制断开并重置连接...");
        try {
          const out = await Promise.race([
            api.forceDisconnectAndReset(),
            new Promise((_, reject) => setTimeout(() => reject(new Error("强制重置超时")), 5000)),
          ]);
          ctx.setStatus(out?.message || "已强制断开卡死连接并重置本地状态");
          ctx.showFluentToast?.("已强制断开卡死连接并重置状态", "warn");
        } catch (e) {
          ctx.showFluentToast?.(`强制重置提示：${e}`, "warn");
        } finally {
          clearStopPhase();
          ctx.endTopbarProgress?.();
          ctx.updateRunButtonUI(false, "idle");
        }
        return;
      }

      if (stopPhase === "stopping") {
        return;
      }

      stopPhase = "stopping";
      ctx.updateRunButtonUI(true, "stopping");
      ctx.setStatus("正在发送 KILL QUERY 中断信号...");
      stopUpgradeTimer = setTimeout(() => {
        if (appState.isExecuting && stopPhase === "stopping") {
          stopPhase = "force";
          ctx.updateRunButtonUI(true, "force");
          ctx.setStatus("中断等待超 3s，再次点击「强制断开并重置」可立即释放工作台");
        }
      }, 3000);

      try {
        const res = await Promise.race([
          api.stopActiveQuery(),
          new Promise((_, reject) => setTimeout(() => reject(new Error("发送中断信号超时（7s）")), 7000)),
        ]);
        const msg = typeof res === "string" ? res : res?.message || "已发送中断信号";
        ctx.setStatus(msg);
        if (res?.forceReset) {
          clearStopPhase();
          ctx.endTopbarProgress?.();
          ctx.updateRunButtonUI(false, "idle");
        } else if (res?.status === "timeout") {
          stopPhase = "force";
          ctx.updateRunButtonUI(true, "force");
        }
      } catch (e) {
        stopPhase = "force";
        ctx.updateRunButtonUI(true, "force");
        ctx.setStatus(`中断异常：${e}（可点击「强制断开并重置」）`);
        ctx.showFluentToast?.(String(e), "warn");
      } finally {
        if (!appState.isExecuting) {
          clearStopPhase();
          ctx.updateRunButtonUI(false, "idle");
        } else if (stopPhase === "stopping") {
          // 仍未结束时保留 3s 自动切换「强制断开并重置」计时器，不卡死按钮
          const btn = $("btn-run-stop");
          if (btn) btn.disabled = false;
        }
      }
      return;
    }

    if (!appState.activeConnection) {
      ctx.openConnectionsDialog();
      return;
    }

    if (!overrideTarget && getActiveTab()?.kind !== "sql") {
      ctx.showFluentToast("当前处于可视化视图，请切换至 SQL 查询标签页后再运行语句", "info");
      return;
    }

    const target = overrideTarget || getSelectedOrCurrentSqlTarget();
    if (!target.sql) {
      ctx.setStatus("没有可执行的 SQL 语句。");
      return;
    }

    const tab = getActiveTab();
    ctx.updateRunButtonUI(true);
    ctx.beginTopbarProgress?.();
    ctx.setStatus("正在执行 SQL...");

    try {
      const outcome = await api.executeSql(target.sql, confirmDangerous, target.startLine || null);

      if (outcome.safetyState) {
        ctx.updateSafetyUI(outcome.safetyState);
      }

      if (outcome.sandboxReconnected) {
        ctx.showMessageDialog(
          "沙盒连接断开重连提醒",
          "连接已断开重连，此前未提交的修改已自动回滚。\n（当前已重新恢复沙盒模式，新改动将继续暂存待提交）",
          false
        );
      }

      if (outcome.status === "needs_danger_confirm") {
        ctx.activeDangerTarget = target;
        const lines = (outcome.dangerousWarnings || []).map((w) => `• ${w.message}`);
        lines.push("", `待执行语句：\n${target.sql}`);
        $("danger-pre").textContent = lines.join("\n");
        const dangerConfirmBtn = $("btn-danger-confirm");
        if (dangerConfirmBtn) {
          dangerConfirmBtn.textContent = getDangerConfirmVerb(target.sql);
        }
        $("dlg-danger-confirm").showModal();
        requestAnimationFrame(() => {
          $("btn-danger-cancel")?.focus();
        });
        ctx.setStatus("等待高危操作二次确认...");
        return;
      }

      if (outcome.status === "diagnosis" && outcome.diagnosis) {
        recordSqlMistake(target.sql, outcome.diagnosis);
        ctx.setStatus(outcome.diagnosis.title || "SQL 执行被拦截或出错");
        openErrorDoctorDialog(outcome.diagnosis, target);
        return;
      }

      if (outcome.status === "ok" && outcome.result) {
        ctx.updateSafetyUI(outcome.result.safetyState || outcome.safetyState);
        if (
          outcome.currentDatabase &&
          appState.activeConnection &&
          outcome.currentDatabase !== appState.activeConnection.database
        ) {
          appState.activeConnection.database = outcome.currentDatabase;
          ctx.expandedDbs.add(outcome.currentDatabase);
          ctx.renderDatabaseSelector();
          ctx.renderSchemaTree();
          updateEditorSchema(appState.metadata, outcome.currentDatabase);
        }
        tab.result = outcome.result;
        tab.sortCol = -1;
        tab.sortDir = 0;
        ctx.renderResult(outcome.result);
        ctx.setStatus(outcome.result.message || "执行完成");

        if (appState.settings?.editor?.auto_save_history !== false) {
          api.saveHistorySql(target.sql, tab.title).catch(() => {});
        }
        if (appState.settings?.editor?.smart_completion_habits !== false) {
          setTimeout(() => {
            api
              .getCompletionHabits()
              .then((snap) => updateCompletionHabits(snap, true))
              .catch(() => {});
          }, 120);
        }
      }
    } catch (e) {
      recordSqlMistake(target.sql, {
        title: "SQL 执行异常",
        explanation: String(e),
        suggestion: "先确认连接是否正常，再检查 SQL 关键字、表名与字段名是否完整。",
      });
      ctx.setStatus("SQL 执行异常");
      ctx.showMessageDialog("SQL 执行失败", String(e), true);
    } finally {
      clearStopPhase();
      ctx.endTopbarProgress?.();
      ctx.updateRunButtonUI(false, "idle");
    }
  }


  return {
    openErrorDoctorDialog,
    applyFixAndRerun,
    handleFormatSql,
    handleExplainSql,
    openSqlPlainDialog,
    initSqlMistakesStore,
    loadSqlMistakes,
    saveSqlMistakes,
    categorizeSqlMistake,
    recordSqlMistake,
    formatMistakeTime,
    renderMistakeBook,
    switchSummaryTab,
    clearSqlMistakesLocal,
    openLearningSummaryDialog,
    openDirtyDecisionDialog,
    getDangerConfirmVerb,
    runOrStopSql,
  };
}
