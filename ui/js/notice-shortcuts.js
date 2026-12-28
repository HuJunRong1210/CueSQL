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
import { openOnboardingDialog } from "./onboarding.js";
import { openFeedbackDialog } from "./feedback.js";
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

export function createNoticeShortcutsModule(ctx) {
  let lastIdleStatusText = "就绪";
  let noticeTextSeq = 0;
  let noticeRafId = 0;
  let noticePendingText = null;
  let noticeScrollBound = false;

  function syncNoticeOverflow(slotEl = null, fullText = null) {
    const pill = $("center-notice-pill");
    const slot = slotEl || pill?.querySelector(".center-notice-text-slot");
    if (!pill || !slot) return;
    const activeLine = slot.querySelector('.center-notice-text:not([data-exiting="true"])');
    const resolvedText = fullText != null ? String(fullText) : (activeLine?.textContent || "");
    if (resolvedText) {
      if (activeLine) activeLine.title = resolvedText;
      pill.title = resolvedText;
    }
    const isOverflow = slot.scrollWidth > slot.clientWidth + 1;
    if (isOverflow) {
      slot.setAttribute("data-overflow", "true");
    } else {
      slot.removeAttribute("data-overflow");
    }
  }

  function ensureNoticeHorizontalScroll() {
    if (noticeScrollBound) return;
    const pill = $("center-notice-pill");
    const slot = pill?.querySelector(".center-notice-text-slot");
    if (!pill || !slot) return;
    noticeScrollBound = true;

    pill.addEventListener(
      "wheel",
      (ev) => {
        if (slot.scrollWidth <= slot.clientWidth + 1) return;
        if (Math.abs(ev.deltaY) > Math.abs(ev.deltaX)) {
          ev.preventDefault();
          slot.scrollLeft += ev.deltaY;
        } else if (ev.deltaX !== 0) {
          ev.preventDefault();
          slot.scrollLeft += ev.deltaX;
        }
      },
      { passive: false }
    );

    const rafSync = createRafThrottled(() => syncNoticeOverflow(slot));
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(() => rafSync());
      ro.observe(slot);
    }
    window.addEventListener("resize", rafSync, { passive: true });
    requestAnimationFrame(() => syncNoticeOverflow(slot));
  }

  ensureNoticeHorizontalScroll();

  function pulseNoticeGlow(kind = "info") {
    const pill = $("center-notice-pill");
    const glow = $("center-notice-glow");
    if (!pill || !glow) return;
    const color =
      kind === "success"
        ? "var(--sandbox-text)"
        : kind === "error"
          ? "var(--danger)"
          : kind === "warn"
            ? "var(--warn-text)"
            : "var(--accent)";
    pill.style.setProperty("--notice-glow", color);
    // 同状态反馈类动效：取消旧实例后从第 0 帧干净重播，绝不叠加并行实例
    interruptAndReplay(
      "notice:glow",
      glow,
      [{ opacity: 0 }, { opacity: 0.72, offset: 0.34 }, { opacity: 0 }],
      {
        channel: "notice",
        replayFrom: "start",
        duration: 420,
        easing: "cubic-bezier(0.25, 1, 0.5, 1)",
        fill: "none",
      }
    );
  }

  /**
   * 通知更新与主操作彻底异步解耦：点击帧只做纯 GPU 切换，
   * 文本换装与几何测量统一调度到 rAF，且读在写前、新宽度测量隔离到下一帧。
   */
  function crossSlideNoticeText(text) {
    noticePendingText = String(text || "就绪");
    if (noticeRafId) return;
    noticeRafId = requestAnimationFrame(() => {
      noticeRafId = 0;
      const nextText = noticePendingText;
      noticePendingText = null;
      if (nextText != null) applyNoticeText(nextText);
    });
  }

  function applyNoticeText(nextText) {
    ensureNoticeHorizontalScroll();
    const pill = $("center-notice-pill");
    const slot = pill?.querySelector(".center-notice-text-slot");
    if (!pill || !slot) return;

    // 强制同步移除任何残留离场行，保证容器中至多 1 个在场行 + 1 个离场行
    cancelMotion("notice:text-out");
    cancelMotion("notice:text-in");
    slot.querySelectorAll('[data-exiting="true"]').forEach((node) => node.remove());

    const prevLine = slot.querySelector(".center-notice-text");
    if (prevLine && prevLine.textContent === nextText) {
      prevLine.title = nextText;
      pill.title = nextText;
      slot.scrollLeft = 0;
      syncNoticeOverflow(slot, nextText);
      return;
    }

    const seq = ++noticeTextSeq;
    if (prevLine) {
      prevLine.removeAttribute("id");
      prevLine.dataset.exiting = "true";
      prevLine.setAttribute("aria-hidden", "true");
    }

    const nextLine = document.createElement("span");
    nextLine.id = "status-message";
    nextLine.className = "center-notice-text";
    nextLine.textContent = nextText;
    nextLine.title = nextText;
    pill.title = nextText;
    slot.appendChild(nextLine);
    slot.scrollLeft = 0;
    syncNoticeOverflow(slot, nextText);
    requestAnimationFrame(() => {
      if (seq === noticeTextSeq) syncNoticeOverflow(slot, nextText);
    });

    if (shouldSkipMotion()) {
      prevLine?.remove();
      syncNoticeOverflow(slot, nextText);
      return;
    }

    if (prevLine) {
      const outAnim = runMotion(
        "notice:text-out",
        prevLine,
        [
          { opacity: 1, transform: "translate3d(0, 0, 0)" },
          { opacity: 0, transform: "translate3d(0, -8px, 0)" },
        ],
        {
          channel: "notice",
          duration: 260,
          easing: "cubic-bezier(0.25, 1, 0.5, 1)",
          fill: "none",
        }
      );
      const cleanupPrev = () => {
        if (prevLine.isConnected) prevLine.remove();
        if (seq === noticeTextSeq) syncNoticeOverflow(slot, nextText);
      };
      if (outAnim) {
        outAnim.onfinish = cleanupPrev;
        outAnim.oncancel = cleanupPrev;
      } else {
        cleanupPrev();
      }
    }

    nextLine.style.opacity = "0";
    nextLine.style.transform = "translate3d(0, 8px, 0)";
    interruptAndReplay(
      "notice:text-in",
      nextLine,
      [
        { opacity: 0, transform: "translate3d(0, 8px, 0)" },
        { opacity: 1, transform: "translate3d(0, 0, 0)" },
      ],
      {
        channel: "notice",
        duration: 260,
        easing: "cubic-bezier(0.25, 1, 0.5, 1)",
        onFinish: () => {
          if (seq === noticeTextSeq && nextLine.isConnected) {
            nextLine.style.removeProperty("opacity");
            nextLine.style.removeProperty("transform");
            syncNoticeOverflow(slot, nextText);
          }
        },
      }
    );
  }

  function clearCenterNotice() {
    if (ctx.toastTimer) {
      clearTimeout(ctx.toastTimer);
      ctx.toastTimer = null;
    }
    const pill = $("center-notice-pill");
    if (pill) {
      pill.classList.remove("is-notifying", "notice-info", "notice-success", "notice-warn", "notice-error");
      pill.title = lastIdleStatusText;
    }
    crossSlideNoticeText(lastIdleStatusText);
  }

  function showFluentToast(text, kind = "info") {
    const pill = $("center-notice-pill");
    const msgEl = $("status-message");
    const message = String(text || "");
    if (!pill || !msgEl) return;

    const normKind = ["info", "success", "warn", "error"].includes(kind) ? kind : "info";
    pill.classList.remove("is-notifying", "notice-info", "notice-success", "notice-warn", "notice-error");
    pill.classList.add("is-notifying", `notice-${normKind}`);
    crossSlideNoticeText(message);
    pulseNoticeGlow(normKind);

    if (ctx.toastTimer) clearTimeout(ctx.toastTimer);
    ctx.toastTimer = setTimeout(() => {
      clearCenterNotice();
    }, 3600);
  }

  function showMessageDialog(title, text, isError = true) {
    $("msg-title").textContent = title;
    const pre = $("msg-pre");
    pre.textContent = text;
    pre.classList.toggle("info", !isError);
    const copyBtn = $("btn-msg-copy");
    if (copyBtn) {
      copyBtn.textContent = "复制内容";
    }
    $("dlg-message").showModal();
  }

  function setStatus(text) {
    lastIdleStatusText = text || "就绪";
    const pill = $("center-notice-pill");
    if (!pill?.classList.contains("is-notifying")) {
      crossSlideNoticeText(lastIdleStatusText);
    }
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }


  /* ==================== 全局命令面板 (Ctrl+K) ==================== */
  function resolvePaletteContextTarget() {
    const tab = getActiveTab();
    let database = tab?.meta?.database || null;
    let table = tab?.meta?.table || null;

    if (!database && ctx.selectedTreeKey) {
      if (ctx.selectedTreeKey.startsWith("db:")) {
        database = ctx.selectedTreeKey.slice(3);
      } else if (ctx.selectedTreeKey.startsWith("tbl:")) {
        const rest = ctx.selectedTreeKey.slice(4);
        const dot = rest.indexOf(".");
        if (dot > 0) {
          database = rest.slice(0, dot);
          table = rest.slice(dot + 1);
        }
      } else if (ctx.selectedTreeKey.startsWith("col:")) {
        const parts = ctx.selectedTreeKey.slice(4).split(".");
        if (parts.length >= 2) {
          database = parts[0];
          table = parts[1];
        }
      }
    }

    if (!database) {
      database = appState.activeConnection?.database || appState.metadata?.databases?.[0] || null;
    }
    if (!table && database) {
      const tbls = appState.metadata?.tables?.[database];
      if (Array.isArray(tbls) && tbls.length === 1) {
        table = tbls[0];
      }
    }
    return { database, table };
  }

  function getPaletteActions() {
    const { database, table } = resolvePaletteContextTarget();
    return [
      {
        label: "新建数据表（可视化表设计器）",
        hint: "New Table",
        keywords: "新建表 创建表 建表 设计器 new table xjb cjb",
        run: () => {
          if (!appState.activeConnection || !database) {
            showFluentToast("请先连接数据库并选择目标库", "warn");
            return;
          }
          ctx.openTableDesignTab(database, "new_table", true);
        },
      },
      {
        label: table ? `打开表数据视图：${database}.${table}` : "打开当前表数据视图",
        hint: "Table Data",
        keywords: "打开表 表数据 浏览 编辑 网格 table data dkbsj",
        run: () => {
          if (!appState.activeConnection || !database || !table) {
            showFluentToast("请先在左侧对象树中选中一张数据表", "warn");
            return;
          }
          ctx.openTableDataTab(database, table);
        },
      },
      {
        label: table ? `设计当前表结构：${database}.${table}` : "设计当前表结构",
        hint: "Table Design",
        keywords: "设计表 修改表结构 字段 索引 design table sjb bjg",
        run: () => {
          if (!appState.activeConnection || !database || !table) {
            showFluentToast("请先在左侧对象树中选中一张数据表", "warn");
            return;
          }
          ctx.openTableDesignTab(database, table, false);
        },
      },
      {
        label: database ? `打开数据库 ER 关系图：${database}` : "打开数据库 ER 关系图",
        hint: "ER Diagram",
        keywords: "er 关系图 实体关系 外键 拓扑 diagram gx",
        run: () => {
          if (!appState.activeConnection || !database) {
            showFluentToast("请先连接数据库并选择要查看的库", "warn");
            return;
          }
          ctx.openErDiagramTab(database, table || null);
        },
      },
      {
        label: table ? `生成测试数据：${database}.${table}` : "生成模拟测试数据",
        hint: "Test Data",
        keywords: "生成测试数据 造数 填充 批量插入 test data scsj cssj",
        run: () => {
          if (!appState.activeConnection || !database || !table) {
            showFluentToast("请先在左侧对象树中选中一张数据表", "warn");
            return;
          }
          openMockDataDialog(database, table);
        },
      },
      {
        label: "多格式导出（CSV / JSON / SQL / Markdown）",
        hint: "Export",
        keywords: "导出 结果集 csv json sql markdown export dc dcsj",
        run: () => {
          const tab = getActiveTab();
          if (tab?.kind === "table-data" && ctx.activeWorkbenchView?.exportCurrentView) {
            ctx.activeWorkbenchView.exportCurrentView();
            return;
          }
          const res = tab?.result;
          if (!res || res.kind !== "rows") {
            showFluentToast("请先在当前标签执行查询或打开表数据视图后再导出", "warn");
            return;
          }
          openExportDataDialog({
            database: appState.activeConnection?.database || null,
            table: null,
            columns: res.columns,
            rows: ctx.getProcessedRows(tab),
            formatter: formatRowsAs,
          });
        },
      },
      {
        label: "流式导入 .sql 脚本",
        hint: "SQL Import",
        keywords: "导入 sql 脚本 执行文件 delimiter drsql",
        run: () => openSqlImportDialog("", database || null),
      },
      {
        label: "导入 CSV 自动建表",
        hint: "CSV Import",
        keywords: "导入 csv 建表 表格 drcsv",
        run: async () => {
          const csvPath = await api.pickLocalFile("选择要导入建表的 CSV 文件", "CSV 文件", ["csv"]).catch(() => null);
          if (csvPath) await ctx.handleDroppedFiles([csvPath]);
        },
      },
      {
        label: "刷新数据库对象树",
        hint: "Refresh Tree",
        keywords: "刷新对象树 刷新元数据 库表 refresh metadata sxs sxdxs",
        run: ctx.refreshSchemaMetadata,
      },
      {
        label: "全部折叠数据库对象节点",
        hint: "Collapse Tree",
        keywords: "折叠全部 收起对象树 collapse tree zd qbzd",
        run: () => {
          ctx.expandedDbs.clear();
          ctx.expandedTables.clear();
          ctx.renderSchemaTree();
        },
      },
      {
        label: "刷新应用界面",
        hint: "Ctrl+Shift+R",
        keywords: "刷新应用 刷新界面 重新加载 reload refresh sxyy sxjm",
        run: ctx.handleRefreshApp,
      },
      { label: "切换到：正常模式", hint: "立即生效", keywords: "正常模式 切换模式 normal zcms", run: () => ctx.handleModeSwitch("Normal") },
      { label: "切换到：只读模式", hint: "仅放行查询", keywords: "只读模式 切换模式 readonly zdms", run: () => ctx.handleModeSwitch("ReadOnly") },
      { label: "切换到：沙盒模式", hint: "暂存改动可回滚", keywords: "沙盒模式 切换模式 事务 sandbox shms", run: () => ctx.handleModeSwitch("Sandbox") },
      { label: "新建 SQL 查询标签页", hint: "Ctrl+N", keywords: "新建标签 查询 new tab xjbq", run: () => ctx.addNewTab() },
      {
        label: "打开 SQL CMD 终端",
        hint: "SQL CMD",
        keywords: "sql cmd 终端 命令行 mysql cli terminal zd mlh",
        run: () => ctx.openSqlCmdTab(),
      },
      {
        label: "重命名当前标签",
        hint: "双击标签",
        keywords: "重命名 标签 改名 rename tab cmmbq",
        run: () => {
          const cur = getActiveTab();
          if (cur) ctx.startTabRename(cur.id);
        },
      },
      { label: "打开 SQL 执行历史", hint: "Ctrl+O", keywords: "历史记录 查询历史 history lsjl", run: ctx.openHistoryDialog },
      { label: "EXPLAIN 性能体检", hint: "Ctrl+E", keywords: "explain 性能 体检 执行计划 xntj", run: ctx.handleExplainSql },
      { label: "SQL 一键格式化", hint: "Ctrl+Shift+F", keywords: "格式化 美化 format gsh", run: ctx.handleFormatSql },
      { label: "SQL 命令与语法离线手册", hint: "F1", keywords: "命令手册 语法速查 帮助 cheatsheet help mlsc yfsc", run: ctx.openHelpDialog },
      { label: "高频 SQL 命令学习总结", hint: "Ctrl+L", keywords: "学习总结 高频命令 summary xxzj", run: () => ctx.openLearningSummaryDialog(false) },
      { label: "连接管理 / 切换数据库", hint: "Connections", keywords: "连接管理 切换数据库 新建连接 connections ljgl", run: ctx.openConnectionsDialog },
      { label: "环境与本地 3306 端口自检", hint: "F5", keywords: "环境自检 端口检测 3306 env hizj", run: ctx.handleEnvCheck },
      { label: "打开设置中心", hint: "Ctrl+,", keywords: "设置中心 偏好 settings szzx", run: () => openSettingsDialog() },
      {
        label: "自定义背景与终端样式",
        hint: "外观定制",
        keywords: "背景 纯色 渐变 图片 字体颜色 终端 磨砂 background terminal zdybj zdsy",
        run: () => openSettingsDialog("appearance"),
      },
      { label: "存储空间管理", hint: "Storage", keywords: "存储空间管理 存储 空间 清理 缓存 数据 storage space clean ccgl qlhc", run: () => openSettingsDialog("storage") },
      { label: "打开本地数据目录", hint: "Data Dir", keywords: "打开本地数据目录 数据目录 文件夹 data folder dksjml", run: () => api.openDataDir().catch((e) => showFluentToast(String(e), "warn")) },
      { label: "一键切换暗黑 / 当前偏好主题", hint: "Theme", keywords: "切换主题 暗黑 浅色 配色 theme qhzt", run: ctx.toggleDarkPreferredTheme },
      {
        label: "切换护眼模式（局部暖色滤镜）",
        hint: "Eye Care",
        keywords: "护眼模式 暖色 滤镜 低蓝光 eye care hyms",
        run: ctx.toggleEyeCareMode,
      },
      {
        label: "切换视觉性能：简洁极速",
        hint: "Eco",
        keywords: "性能 简洁极速 省电 纯实色 eco xndw jjjs",
        run: () => ctx.setPerfTierAndSave("eco"),
      },
      {
        label: "切换视觉性能：均衡细腻",
        hint: "Balanced",
        keywords: "性能 均衡细腻 默认 balanced xndw jhxn",
        run: () => ctx.setPerfTierAndSave("balanced"),
      },
      {
        label: "切换视觉性能：液态玻璃",
        hint: "Liquid",
        keywords: "性能 液态玻璃 悬浮岛 磨砂 liquid glass xndw ytbl",
        run: () => ctx.setPerfTierAndSave("liquid"),
      },
      {
        label: "切换快捷栏布局：底部悬浮",
        hint: "Bottom Dock",
        keywords: "dock 底部悬浮 快捷栏 布局 bottom dbxf",
        run: () => ctx.setDockPositionAndSave("bottom"),
      },
      {
        label: "切换快捷栏布局：右侧垂直悬浮",
        hint: "Right Dock",
        keywords: "dock 右侧悬浮 垂直 快捷栏 布局 right ycxf",
        run: () => ctx.setDockPositionAndSave("right"),
      },
      {
        label: "切换快捷栏布局：经典顶栏",
        hint: "Top Bar",
        keywords: "dock 经典顶栏 顶部工具栏 布局 top jddl",
        run: () => ctx.setDockPositionAndSave("top"),
      },
      { label: "收起 / 展开左侧对象栏", hint: "Ctrl+B", keywords: "折叠侧边栏 收起 展开 隐藏侧栏 sidebar zdcl sqzk", run: ctx.toggleSidebarVisibility },
      {
        label: "切换 Dock 空闲柔和淡化",
        hint: "悬浮栏防干扰",
        keywords: "dock 淡化 空闲 隐身 快捷栏 fade xsdh",
        run: () => {
          const nextVal = appState.settings?.appearance?.dock_idle_fade === false;
          return ctx.updateAppearanceAndPersist(
            (ap) => {
              ap.dock_idle_fade = nextVal;
            },
            () => (nextVal ? "已开启 Dock 空闲柔和淡化" : "已关闭 Dock 空闲柔和淡化")
          );
        },
      },
      {
        label: "切换智能记忆常用补全",
        hint: "智能推荐",
        keywords: "智能补全 常用 记忆 习惯 推荐 tab completion znbq",
        run: async () => {
          if (!appState.settings) return;
          const next = JSON.parse(JSON.stringify(appState.settings));
          next.editor = next.editor || {};
          const nextVal = next.editor.smart_completion_habits === false;
          next.editor.smart_completion_habits = nextVal;
          const saved = await api.updateSettings(next);
          appState.settings = saved;
          if (!nextVal) {
            updateCompletionHabits(null, false);
          } else {
            const snap = await api.getCompletionHabits().catch(() => null);
            updateCompletionHabits(snap, true);
          }
          setStatus(nextVal ? "已开启智能记忆常用补全" : "已关闭智能记忆常用补全");
        },
      },
      {
        label: "清空补全习惯",
        hint: "重置推荐排序",
        keywords: "清空 重置 补全 习惯 常用 qkbqxg",
        run: async () => {
          await api.clearCompletionHabits();
          updateCompletionHabits(null, appState.settings?.editor?.smart_completion_habits !== false);
          showFluentToast("已清空补全习惯，已恢复默认排序", "success");
          setStatus("已清空补全习惯");
        },
      },
      {
        label: "信息密度：紧凑模式",
        hint: "Compact",
        keywords: "信息密度 紧凑 行高 表格 density compact xxmd jc",
        run: () =>
          ctx.updateAppearanceAndPersist(
            (ap) => {
              ap.density = "compact";
            },
            () => "已切换为紧凑信息密度"
          ),
      },
      {
        label: "信息密度：舒适模式",
        hint: "Comfortable",
        keywords: "信息密度 舒适 默认 行高 density comfortable xxmd ss",
        run: () =>
          ctx.updateAppearanceAndPersist(
            (ap) => {
              ap.density = "comfortable";
            },
            () => "已切换为舒适信息密度"
          ),
      },
      {
        label: "信息密度：宽松模式",
        hint: "Spacious",
        keywords: "信息密度 宽松 大行距 density spacious xxmd ks",
        run: () =>
          ctx.updateAppearanceAndPersist(
            (ap) => {
              ap.density = "spacious";
            },
            () => "已切换为宽松信息密度"
          ),
      },
      {
        label: "切换表格交替行底纹（斑马纹）",
        hint: "Stripes",
        keywords: "交替行底纹 斑马纹 表格 对比 zebra stripes bzm jthdw",
        run: () => {
          const nextVal = appState.settings?.appearance?.table_zebra_stripes === false;
          return ctx.updateAppearanceAndPersist(
            (ap) => {
              ap.table_zebra_stripes = nextVal;
            },
            () => (nextVal ? "已开启表格交替行底纹" : "已关闭表格交替行底纹")
          );
        },
      },
      ...Object.entries(APPEARANCE_RECIPES).map(([key, info]) => ({
        label: `应用外观配方：${info.label}`,
        hint: "一键配置",
        keywords: `外观配方 风格 预设 ${info.label} ${key} wgpf`,
        run: () =>
          applyAppearanceRecipe(key, { save: true }).then(() =>
            setStatus(`已应用外观配方：${info.label}`)
          ),
      })),
      { label: "界面重置为 100% 缩放", hint: "Ctrl+0", keywords: "缩放 放大 缩小 重置 zoom sf", run: () => ctx.adjustUiScale(0, true) },
      { label: "新手教程（5 页产品引导）", hint: "Onboarding", keywords: "新手教程 引导 入门 tutorial xsjc", run: () => openOnboardingDialog(0) },
      { label: "意见反馈（Bug / 建议 / 咨询）", hint: "Feedback", keywords: "意见反馈 反馈 bug 建议 咨询 feedback yjfk fk", run: () => openFeedbackDialog() },
      { label: "检查软件更新", hint: "Update", keywords: "检查更新 更新 软件更新 检查版本 update jcgx gx", run: () => checkForUpdatesInteractive() },
    ];
  }

  function renderPaletteList(query, force = false) {
    const q = query.trim().toLowerCase();
    if (!force && $("dlg-command-palette")?.open && q === ctx.paletteLastRenderKey) {
      return;
    }
    ctx.paletteLastRenderKey = q;
    const actions = getPaletteActions();
    ctx.filteredPaletteActions = q
      ? actions.filter(
          (a) =>
            a.label.toLowerCase().includes(q) ||
            a.hint.toLowerCase().includes(q) ||
            (a.keywords && a.keywords.toLowerCase().includes(q))
        )
      : actions;
    ctx.paletteIndex = 0;

    const list = $("palette-list");
    list.innerHTML = "";
    ctx.filteredPaletteActions.forEach((act, idx) => {
      const li = document.createElement("li");
      if (idx === 0) li.classList.add("active");
      li.innerHTML = `<span>${escapeHtml(act.label)}</span><span class="ctx-shortcut">${escapeHtml(act.hint)}</span>`;
      li.addEventListener("click", () => {
        $("dlg-command-palette").close();
        act.run();
      });
      list.appendChild(li);
    });
  }

  function openCommandPalette() {
    $("palette-input").value = "";
    renderPaletteList("", true);
    $("dlg-command-palette").showModal();
    ctx.syncDockActiveIndicators();
    $("palette-input").focus();
  }

  function closeCommandPalette() {
    $("palette-input").value = "";
    const dlg = $("dlg-command-palette");
    if (dlg?.open) dlg.close();
  }


  return {
    pulseNoticeGlow,
    crossSlideNoticeText,
    applyNoticeText,
    clearCenterNotice,
    showFluentToast,
    showMessageDialog,
    setStatus,
    escapeHtml,
    resolvePaletteContextTarget,
    getPaletteActions,
    renderPaletteList,
    openCommandPalette,
    closeCommandPalette,
  };
}
