import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = process.cwd();
const UI_DIR = path.join(ROOT, "ui");
const JS_DIR = path.join(UI_DIR, "js");
const CSS_DIR = path.join(UI_DIR, "css");
const HTML_PATH = path.join(UI_DIR, "index.html");

const errors = [];
const warnings = [];

function listFiles(dir, ext) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith(ext))
    .map((d) => path.join(dir, d.name));
}

const jsFiles = listFiles(JS_DIR, ".js");
const cssFiles = listFiles(CSS_DIR, ".css");

// 1. JS syntax check via node --check
for (const file of jsFiles) {
  try {
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
  } catch (err) {
    errors.push(`[JS Syntax] ${path.relative(ROOT, file)}: ${err.stderr?.toString() || err.message}`);
  }
}

// 2. Ensure legacy modal-motion.js is removed
if (fs.existsSync(path.join(JS_DIR, "modal-motion.js"))) {
  errors.push("[Legacy] ui/js/modal-motion.js must be deleted after migrating to ui/js/motion.js");
}

// 3. JS architecture rules: no stray startViewTransition, void offsetWidth/Height, or transitionend locks
for (const file of jsFiles) {
  const rel = path.relative(ROOT, file).replace(/\\/g, "/");
  const text = fs.readFileSync(file, "utf8");
  if (rel !== "ui/js/motion.js" && /\bstartViewTransition\b/.test(text)) {
    errors.push(`[ViewTransition] ${rel} calls startViewTransition directly; use runViewTransition from motion.js`);
  }
  if (/void\s+[^\n;]*\.offset(Width|Height)\b/.test(text)) {
    errors.push(`[Reflow] ${rel} contains forced reflow 'void ...offsetWidth/Height'; use runMotion/animateFlip`);
  }
  if (/addEventListener\(\s*["']transitionend["']/.test(text)) {
    errors.push(`[StateLock] ${rel} binds transitionend listener; use WAAPI runMotion instead`);
  }
  if ((rel === "ui/js/motion.js" || rel === "ui/js/ui.js") && /\b(getPerfTier|data-perf-tier)\b/.test(text)) {
    errors.push(`[PerfTier Motion Parity] ${rel} must not branch animations by perfTier / data-perf-tier`);
  }
}

// 4. CSS 280Hz rules: no zoom:, no transition: all, no layout-property transitions, blur cap, contain rules
const FORBIDDEN_TRANSITION_PROPS = new Set([
  "width",
  "height",
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "padding",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "left",
  "top",
  "right",
  "bottom",
  "border-width",
  "flex-basis",
  "grid-template-columns",
  "grid-template-rows",
  "box-shadow",
  "backdrop-filter",
  "stroke-width",
]);

const definedCssVars = new Set();
const usedCssVars = new Set();

for (const file of cssFiles) {
  const rel = path.relative(ROOT, file).replace(/\\/g, "/");
  const text = fs.readFileSync(file, "utf8");

  if (/(?:^|[^\w-])zoom\s*:/m.test(text)) {
    errors.push(`[CSS] ${rel} uses forbidden 'zoom:' property`);
  }

  // Strip comments for property parsing
  const stripped = text.replace(/\/\*[\s\S]*?\*\//g, "");

  // Collect custom properties defined and used
  for (const m of stripped.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
    definedCssVars.add(m[1]);
  }
  for (const m of stripped.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)\s*([,)])/g)) {
    if (m[2] === ")") {
      usedCssVars.add(m[1]);
    }
  }

  // Inspect transition declarations
  for (const m of stripped.matchAll(/\btransition\s*:\s*([^;{}]+);/g)) {
    const val = m[1].trim();
    if (/^all\b/i.test(val) || /,\s*all\b/i.test(val)) {
      errors.push(`[CSS Transition] ${rel} uses 'transition: all' -> "${val}"`);
      continue;
    }
    if (val === "none" || val === "none !important") continue;
    const parts = val.split(",");
    for (const part of parts) {
      const prop = part.trim().split(/\s+/)[0]?.toLowerCase();
      if (prop && FORBIDDEN_TRANSITION_PROPS.has(prop)) {
        errors.push(`[CSS Layout Transition] ${rel} transitions layout/paint prop '${prop}' -> "${val}"`);
      }
    }
  }

  // iOS 26 (Liquid Glass) radius checks: ban raw 999px/9999px outside tokens.css and raw pixel border-radius
  if (rel !== "ui/css/tokens.css" && /border-radius\s*:[^;{}]*\b9999?px\b/.test(stripped)) {
    errors.push(`[Radius] ${rel} contains raw 999px/9999px; use var(--radius-pill) or var(--radius-sm/md/lg)`);
  }
  if (rel !== "ui/css/tokens.css") {
    for (const m of stripped.matchAll(/\bborder-radius\s*:\s*([0-9]+px(?:\s+[0-9]+px)*)\s*;/g)) {
      errors.push(`[Radius] ${rel} uses raw pixel border-radius '${m[1]}'; use var(--radius-*) tokens`);
    }
  }

  // Four-layer transparency audit: ban hardcoded solid #fff/#ffffff/rgb(255,255,255)/#000/#000000 card backgrounds in components/views
  if (rel === "ui/css/components.css" || rel === "ui/css/views.css") {
    const withoutSliderThumb = stripped.replace(/\.cp-slider::-webkit-slider-thumb\s*\{[^}]*\}/g, "");
    const solidMatch = withoutSliderThumb.match(/background(?:-color)?\s*:\s*(#fff\b|#ffffff\b|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\)|#000\b|#000000\b)/i);
    if (solidMatch) {
      errors.push(`[Surface] ${rel} uses hardcoded solid background '${solidMatch[1]}'; use --surface-l1..l4 tokens`);
    }
  }

  // Ban perf-tier overrides that alter transform, animation, transition, or layout geometry
  for (const m of stripped.matchAll(/:root\[data-perf-tier="eco"\][^{]*\{([^}]*)\}/g)) {
    const body = m[1];
    if (/\b(transform|animation|transition|width|height|top|bottom|left|right|padding|border-radius)\s*:/.test(body)) {
      errors.push(`[PerfTier Parity] ${rel} overrides motion/geometry inside [data-perf-tier="eco"]: "${body.trim().slice(0, 80)}"`);
    }
  }
}

const baseCss = fs.readFileSync(path.join(CSS_DIR, "base.css"), "utf8");
if (!/corner-shape\s*:\s*squircle/.test(baseCss)) {
  errors.push("[Radius] base.css must declare progressive enhancement 'corner-shape: squircle'");
}
const componentsCss = fs.readFileSync(path.join(CSS_DIR, "components.css"), "utf8");
if (!/\.cs-menu\s*\{[^}]*overflow\s*:\s*hidden\s*;/.test(componentsCss) || !componentsCss.includes(".cs-menu-scroll")) {
  errors.push("[Dropdown] components.css .cs-menu must keep 'overflow: hidden;' with inner .cs-menu-scroll");
}

// Check tokens.css blur cap & layout.css/views.css containment
const tokensCss = fs.readFileSync(path.join(CSS_DIR, "tokens.css"), "utf8");
if (!/--radius-pill\s*:\s*999px\s*;/.test(tokensCss)) {
  errors.push("[Radius] tokens.css must define '--radius-pill: 999px;'");
}
for (const lToken of ["--surface-l1", "--surface-l2", "--surface-l2-card", "--surface-kbd", "--surface-l3", "--surface-l4"]) {
  if (!tokensCss.includes(`${lToken}:`)) {
    errors.push(`[Surface] tokens.css must define '${lToken}'`);
  }
}
for (const m of tokensCss.matchAll(/--glass-blur\s*:\s*(\d+)px/g)) {
  if (Number(m[1]) > 18) {
    errors.push(`[Tokens] --glass-blur ${m[1]}px exceeds 18px GPU budget`);
  }
}

const layoutCss = fs.readFileSync(path.join(CSS_DIR, "layout.css"), "utf8");
if (!/\.cm-host\s*\{[^}]*contain\s*:\s*layout style\s*;/.test(layoutCss)) {
  errors.push("[CSS Contain] layout.css .cm-host must declare 'contain: layout style;' (without paint)");
}
if (!/\.schema-tree\s*\{[^}]*contain\s*:\s*layout style paint\s*;/.test(layoutCss)) {
  errors.push("[CSS Contain] layout.css .schema-tree must declare 'contain: layout style paint;'");
}
const viewsCss = fs.readFileSync(path.join(CSS_DIR, "views.css"), "utf8");
if (!/\.result-table-wrap\s*\{[^}]*contain\s*:\s*layout style paint\s*;/.test(viewsCss)) {
  errors.push("[CSS Contain] views.css .result-table-wrap must declare 'contain: layout style paint;'");
}

// Dynamic CSS variables set by JS (theme/settings runtime variables)
for (const jsFile of jsFiles) {
  const text = fs.readFileSync(jsFile, "utf8");
  for (const m of text.matchAll(/setProperty\(\s*["'](--[a-zA-Z0-9_-]+)["']/g)) {
    definedCssVars.add(m[1]);
  }
}
for (const v of usedCssVars) {
  if (!definedCssVars.has(v)) {
    warnings.push(`[CSS Var] var(${v}) has no fallback and was not found in tokens/CSS/JS definitions`);
  }
}

// 5. DOM ID integrity (check static HTML + JS-created IDs against $("id") / getElementById("id"))
const htmlText = fs.readFileSync(HTML_PATH, "utf8");
const knownIds = new Set();
for (const m of htmlText.matchAll(/\bid\s*=\s*["']([^"']+)["']/g)) {
  knownIds.add(m[1]);
}
for (const jsFile of jsFiles) {
  const text = fs.readFileSync(jsFile, "utf8");
  for (const m of text.matchAll(/\bid\s*=\s*["']([a-zA-Z0-9_-]+)["']/g)) {
    knownIds.add(m[1]);
  }
  for (const m of text.matchAll(/\.id\s*=\s*["']([a-zA-Z0-9_-]+)["']/g)) {
    knownIds.add(m[1]);
  }
}
for (const jsFile of jsFiles) {
  const rel = path.relative(ROOT, jsFile).replace(/\\/g, "/");
  const text = fs.readFileSync(jsFile, "utf8");
  for (const m of text.matchAll(/(?:\$|getElementById)\(\s*["']([a-zA-Z0-9_-]+)["']\s*\)/g)) {
    if (!knownIds.has(m[1])) {
      errors.push(`[DOM ID] ${rel} references missing ID '#${m[1]}'`);
    }
  }
}

// 6. Zero UI tech jargon check in user-facing HTML text
const visibleHtml = htmlText
  .replace(/<script[\s\S]*?<\/script>/gi, "")
  .replace(/<style[\s\S]*?<\/style>/gi, "")
  .replace(/<!--[\s\S]*?-->/g, "")
  .replace(/<[^>]+>/g, " ");
const JARGON_RE = /\b(Rust|Tauri|WebView|AST|Frecency|backdrop-filter|DOM|CSS|Popover)\b/;
const jargonMatch = visibleHtml.match(JARGON_RE);
if (jargonMatch) {
  errors.push(`[UI Copy] index.html visible text contains technical jargon: '${jargonMatch[0]}'`);
}

// 7. v3 第 5 轮交互契约：分裂运行胶囊、双轨 Dock、安全区浮层与学习功能
const overlayJs = fs.readFileSync(path.join(JS_DIR, "overlay-manager.js"), "utf8");
if (!/OVERLAY_SAFE_MARGIN\s*=\s*12/.test(overlayJs)) {
  errors.push("[Overlay Safe Area] overlay-manager.js must define OVERLAY_SAFE_MARGIN = 12");
}
if (!/getOverlaySafeArea/.test(overlayJs) || !/safe\.bottom\s*-\s*boxH/.test(overlayJs)) {
  errors.push("[Overlay Safe Area] overlay-manager.js must clamp dock-anchored popovers inside safe area");
}
if (!/runOverlayClose/.test(overlayJs) || !/scale\(0\.95\)/.test(overlayJs) || !/OVERLAY_CLOSE_MS\s*=\s*220/.test(overlayJs)) {
  errors.push("[Overlay Exit] overlay-manager.js must run the unified 220ms scale(0.95) exit animation");
}

const dockJs = fs.readFileSync(path.join(JS_DIR, "dock.js"), "utf8");
if (!/duration:\s*340/.test(dockJs) || !/duration:\s*380/.test(dockJs)) {
  errors.push("[Dock Dual Track] dock.js must keep 340ms exit-clone + 380ms new-dock enter choreography");
}
if (!/EASE_STRUCTURAL/.test(dockJs)) {
  errors.push("[Dock Dual Track] dock.js flip compensation must use EASE_STRUCTURAL (no overshoot)");
}

const uiJs = fs.readFileSync(path.join(JS_DIR, "ui.js"), "utf8");
if (!/sidebar:drawer/.test(uiJs) || !/closeSidebarOverlay/.test(uiJs)) {
  errors.push("[Sidebar Overlay Drawer] ui.js must animate floating drawer via sidebar:drawer without shifting main-pane");
}
if (/sidebar:flip-main|data-sidebar-exit-clone/.test(uiJs)) {
  errors.push("[Sidebar Overlay Drawer] ui.js must not use old FLIP main-pane push or sidebar exit clones");
}
if (!/sidebar-inner/.test(uiJs) || !/--sidebar-width/.test(uiJs)) {
  errors.push("[Sidebar Clip Track] ui.js must keep a fixed-width .sidebar-inner inside overflow-hidden sidebar");
}
if (!/function setSidebarWidth/.test(uiJs)) {
  errors.push("[Sidebar Width Var] ui.js sidebar width writes must go through setSidebarWidth(--sidebar-width)");
}
const layoutCssText = fs.readFileSync(path.join(CSS_DIR, "layout.css"), "utf8");
if (!/:root\[data-dock-position="left"\] \.workspace\s*\{[^}]*calc\(var\(--workbench-gap\) \+ 62px\)/.test(layoutCssText)) {
  errors.push("[Left Dock Safe Gap] layout.css left-dock workspace padding-left must use workbench gap + 62px");
}
if (/data-dock-position="right"/.test(layoutCssText) || /data-dock-position="right"/.test(componentsCss)) {
  errors.push("[Left Dock Migration] CSS must not retain legacy data-dock-position=\"right\" selectors");
}
if (/data-dock-pos-opt="right"/.test(htmlText) || /data-perf-tier-opt="balanced"/.test(htmlText) || /data-theme-opt="system"/.test(htmlText)) {
  errors.push("[Settings Parity] index.html must not retain legacy dock \"right\", tier \"balanced\", or theme \"system\" options");
}
if (!/id="btn-sidebar-micro-expand"/.test(htmlText) || !/data-more-dock="left"/.test(htmlText)) {
  errors.push("[Scheme A & More Menu] index.html must include #btn-sidebar-micro-expand and #more-menu Dock switcher");
}
const hooksPath = path.join(ROOT, "src-tauri", "nsis", "hooks.nsh");
if (fs.existsSync(hooksPath)) {
  const buf = fs.readFileSync(hooksPath);
  if (buf.length < 3 || buf[0] !== 0xef || buf[1] !== 0xbb || buf[2] !== 0xbf) {
    errors.push("[NSIS Encoding] src-tauri/nsis/hooks.nsh must keep UTF-8 with BOM");
  }
}
if (!/\.sidebar\s*\{[^}]*position:\s*absolute/.test(layoutCssText)) {
  errors.push("[Sidebar Overlay Drawer] layout.css .sidebar must use position: absolute overlay drawer");
}
if (!/\.sidebar-inner\s*\{[^}]*width:\s*var\(--sidebar-width/.test(layoutCssText)) {
  errors.push("[Sidebar Clip Track] layout.css .sidebar-inner must lock width: var(--sidebar-width)");
}
if (!/\.main-pane\s*\{[^}]*background:\s*transparent/.test(layoutCssText)) {
  errors.push("[Result Single Layer] layout.css .main-pane must keep background: transparent and no outer radius");
}
if (!/\.result-pane\s*\{[^}]*border-radius:\s*var\(--radius-panel\)[^}]*overflow:\s*hidden/.test(layoutCssText)) {
  errors.push("[Result Single Layer] layout.css .result-pane must be the single rounded card layer with overflow: hidden");
}
if (!/--workbench-gap:\s*10px/.test(tokensCss)) {
  errors.push("[Workbench Gap] tokens.css must define --workbench-gap: 10px");
}
if (!/\.toolbar\s*\{[^}]*border-radius:\s*var\(--radius-panel\)/.test(layoutCssText)) {
  errors.push("[Topbar Card] layout.css .toolbar must use radius-panel floating card styling");
}
if (!/\.toolbar-center-notice\s*\{[^}]*flex:\s*1 1 0%/.test(layoutCssText)) {
  errors.push("[Topbar Notice] layout.css .toolbar-center-notice must be the flexible middle slot");
}
if (!/:root:not\(\[data-dock-position="top"\]\) \.toolbar-right-safety[\s\S]*?display: none !important/.test(layoutCssText)) {
  errors.push("[Topbar Notice] right tool group must be removed from layout in dock modes");
}
if (!/data-tauri-drag-region/.test(htmlText)) {
  errors.push("[Topbar Drag] index.html header must expose the window drag region");
}
if (/notice:width|pill\.style\.width|slotWidth/.test(uiJs)) {
  errors.push("[Topbar Notice] ui.js must not run inline width measurement/animation on .center-notice-pill");
}
if (!/--border-subtle/.test(tokensCss) || !/--radius-panel/.test(tokensCss)) {
  errors.push("[Workbench Cards] tokens.css must define border-subtle and radius-panel");
}

// Tiered Blur Policy & No-Overshoot Guards
for (const badCardRe of [
  /\.sidebar\s*\{[^}]*backdrop-filter/,
  /\.editor-pane\s*\{[^}]*backdrop-filter/,
  /\.result-pane\s*\{[^}]*backdrop-filter/,
  /\.tab-item\.active\s*\{[^}]*backdrop-filter/,
]) {
  if (badCardRe.test(layoutCssText)) {
    errors.push(`[Tiered Blur] layout.css large workbench card must not use backdrop-filter (${badCardRe})`);
  }
}
if (/\.result-table th[\s\S]{0,160}backdrop-filter/.test(viewsCss)) {
  errors.push("[Tiered Blur] views.css sticky table headers must not use backdrop-filter");
}
if (/\.empty-cat-tray\s*\{[^}]*backdrop-filter/.test(componentsCss)) {
  errors.push("[Tiered Blur] components.css .empty-cat-tray must not use backdrop-filter");
}
for (const [label, srcText] of [
  ["motion.js", fs.readFileSync(path.join(JS_DIR, "motion.js"), "utf8")],
  ["custom-select.js", fs.readFileSync(path.join(JS_DIR, "custom-select.js"), "utf8")],
  ["ui.js", uiJs],
]) {
  if (/cubic-bezier\(\s*[0-9.]+\s*,\s*1\.[0-9]+/.test(srcText)) {
    errors.push(`[No Overshoot] ${label} must not use cubic-bezier(>1.0) overshoot curves`);
  }
}
if (/sidebar\s*,\s*\n?\s*document\.querySelector\("\.main-pane"\)/.test(dockJs)) {
  errors.push("[Dock Flip] dock.js must not FLIP-compensate sidebar/main-pane in addition to workspace padding");
}
const queryRunnerJs = fs.readFileSync(path.join(JS_DIR, "query-runner.js"), "utf8");
if (!/saveSqlMistakes|loadSqlMistakes/.test(queryRunnerJs)) {
  errors.push("[Mistake Book] query-runner.js must persist SQL mistake records");
}
if (/zen-mode|zenMode|focusMode|zen-exit-pill|data-zen-mode|initZenEdgeReveal|openZenMode|closeZenMode|toggleZenMode/.test(htmlText + "\n" + uiJs + "\n" + dockJs)) {
  errors.push("[No Focus Mode] Focus/Zen mode code or DOM leftovers must be completely removed");
}
const baseCssText = fs.readFileSync(path.join(CSS_DIR, "base.css"), "utf8");
if (/data-zen-mode|zen-exit-pill/.test(baseCssText + "\n" + componentsCss + "\n" + layoutCssText)) {
  errors.push("[No Focus Mode] CSS must not retain data-zen-mode or .zen-exit-pill rules");
}
if (!/id="btn-toggle-sidebar"/.test(htmlText)) {
  errors.push("[Classic Topbar] index.html must include #btn-toggle-sidebar inside .toolbar-dock-managed");
}
if (!/id="btn-pin-sidebar"/.test(htmlText) || !/data-sidebar-pinned/.test(layoutCssText)) {
  errors.push("[Sidebar Pin] index.html and layout.css must support pinned static sidebar mode");
}
const componentsCssText = fs.readFileSync(path.join(CSS_DIR, "components.css"), "utf8");
if (/#16a34a|#15803d|rgb\(\s*22\s*,\s*163\s*,\s*74\s*\)/i.test(componentsCssText)) {
  errors.push("[Run Theme] components.css must not hardcode green run button colors");
}
if (!/run-split-main[\s\S]*?--btn-primary-bg/.test(componentsCssText)) {
  errors.push("[Run Theme] run split capsule must use --btn-primary-bg/fg theme tokens");
}

const runMenuItems = (htmlText.match(/data-run-action="/g) || []).length;
if (runMenuItems !== 7) {
  errors.push(`[Run Split Menu] index.html must contain exactly 7 run-menu actions, found ${runMenuItems}`);
}
if (!/id="btn-run-menu"/.test(htmlText) || !/id="run-split"/.test(htmlText)) {
  errors.push("[Run Split Menu] index.html must provide split run capsule (#run-split / #btn-run-menu)");
}
for (const deduped of ["explain", "format"]) {
  if (new RegExp(`data-more="${deduped}"`).test(htmlText)) {
    errors.push(`[More Menu Dedup] index.html more-menu must not duplicate '${deduped}' (moved to run split menu)`);
  }
}

const mainRs = fs.readFileSync(path.join(ROOT, "src-tauri", "src", "main.rs"), "utf8");
if (!/db_manager::(?:safety::)?get_sandbox_changes/.test(mainRs) || !/analyzer::analyze_sql_plain/.test(mainRs)) {
  errors.push("[Command] main.rs must register analyze_sql_plain and get_sandbox_changes");
}

// ES Module 静态导入/导出完整性校验（阻断拆文件导致的断链与顶层语法错误）
const esmExportsMap = new Map();
for (const file of jsFiles) {
  const txt = fs.readFileSync(file, "utf8");
  const exported = new Set();
  for (const m of txt.matchAll(/export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+)/g)) {
    exported.add(m[1]);
  }
  for (const m of txt.matchAll(/export\s*\{([^}]+)\}/g)) {
    for (const part of m[1].split(",")) {
      const alias = part.trim().split(/\s+as\s+/).pop().trim();
      if (alias) exported.add(alias);
    }
  }
  esmExportsMap.set(path.basename(file), exported);
  if (/\b(?:let|const|var|function)\s+[A-Za-z0-9_$]+\.[A-Za-z0-9_$]+/.test(txt)) {
    errors.push(`[ESM Syntax] ${path.relative(ROOT, file)} contains invalid dotted declaration`);
  }
  try {
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
  } catch (err) {
    const stderr = String(err?.stderr || err?.message || err).trim().split("\n").slice(0, 3).join(" | ");
    errors.push(`[JS Syntax] ${path.relative(ROOT, file)} failed node --check: ${stderr}`);
  }
}
for (const file of jsFiles) {
  const txt = fs.readFileSync(file, "utf8");
  const rel = path.relative(ROOT, file);
  for (const m of txt.matchAll(/import\s+\{([^}]+)\}\s+from\s+["']\.\/([^"']+)["']/g)) {
    const targetName = m[2];
    const targetExports = esmExportsMap.get(targetName);
    if (!targetExports) {
      errors.push(`[ESM Import] ${rel} imports missing module ./${targetName}`);
      continue;
    }
    for (const spec of m[1].split(",")) {
      const orig = spec.trim().split(/\s+as\s+/)[0].trim();
      if (orig && !targetExports.has(orig)) {
        errors.push(`[ESM Import] ${rel} imports missing export '${orig}' from ./${targetName}`);
      }
    }
  }
}

// ES Module 词法作用域/自由变量静态扫描（阻断拆分后遗漏变量/常量导致的 ReferenceError）
const BROWSER_GLOBALS = new Set([
  "window", "document", "navigator", "localStorage", "sessionStorage", "location", "history",
  "console", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "requestAnimationFrame",
  "cancelAnimationFrame", "performance", "getComputedStyle", "matchMedia", "ResizeObserver",
  "MutationObserver", "IntersectionObserver", "Event", "CustomEvent", "KeyboardEvent", "MouseEvent",
  "PointerEvent", "Element", "HTMLElement", "HTMLInputElement", "HTMLSelectElement", "HTMLTextAreaElement",
  "HTMLDialogElement", "Node", "NodeFilter", "DocumentFragment", "DOMParser", "DOMMatrixReadOnly", "URL",
  "URLSearchParams", "Blob", "File", "FileReader", "FormData", "Headers", "Request", "Response", "fetch",
  "AbortController", "Promise", "Map", "Set", "WeakMap", "WeakSet", "Array", "Object", "String",
  "Number", "Boolean", "Math", "Date", "JSON", "RegExp", "Error", "TypeError", "SyntaxError",
  "ReferenceError", "RangeError", "Symbol", "Proxy", "Reflect", "Intl", "parseInt", "parseFloat",
  "isNaN", "isFinite", "encodeURIComponent", "decodeURIComponent", "encodeURI", "decodeURI", "atob", "btoa",
  "structuredClone", "queueMicrotask", "confirm", "alert", "prompt", "undefined", "null", "true", "false",
  "NaN", "Infinity", "globalThis", "arguments", "this", "super", "import", "await", "async", "of", "in",
  "as", "from", "default", "return", "if", "else", "for", "while", "do", "switch", "case", "break",
  "continue", "throw", "try", "catch", "finally", "new", "typeof", "instanceof", "delete", "void",
  "yield", "let", "const", "var", "function", "class", "extends", "static", "get", "set", "export",
  "CSS", "crypto", "TextEncoder", "TextDecoder", "Uint8Array", "Image", "Audio", "Option", "ClipboardItem",
  "requestIdleCallback", "cancelIdleCallback"
]);

function blankStringsAndCommentsForScopeScan(code) {
  let out = "";
  let i = 0;
  const n = code.length;

  function scanTemplate() {
    out += " ";
    i++;
    while (i < n && code[i] !== "`") {
      if (code[i] === "\\") { out += "  "; i += 2; continue; }
      if (code[i] === "$" && code[i + 1] === "{") {
        out += "  "; i += 2;
        scanBlockUntilCloseBrace();
        continue;
      }
      out += code[i] === "\n" ? "\n" : " ";
      i++;
    }
    if (i < n) { out += " "; i++; }
  }

  function scanBlockUntilCloseBrace() {
    let depth = 1;
    while (i < n && depth > 0) {
      const ch = code[i];
      const next = code[i + 1];
      if (ch === "/" && next === "/") {
        while (i < n && code[i] !== "\n") { out += " "; i++; }
        continue;
      }
      if (ch === "/" && next === "*") {
        out += "  "; i += 2;
        while (i < n && !(code[i] === "*" && code[i + 1] === "/")) {
          out += code[i] === "\n" ? "\n" : " ";
          i++;
        }
        if (i < n) { out += "  "; i += 2; }
        continue;
      }
      if (ch === "'" || ch === '"') {
        const q = ch; out += " "; i++;
        while (i < n && code[i] !== q) {
          if (code[i] === "\\") { out += "  "; i += 2; continue; }
          out += code[i] === "\n" ? "\n" : " ";
          i++;
        }
        if (i < n) { out += " "; i++; }
        continue;
      }
      if (ch === "`") {
        scanTemplate();
        continue;
      }
      if (ch === "/") {
        const prev = out.replace(/\s+$/, "");
        const prevChar = prev.slice(-1);
        if ("=(,[!:&|?;{}".includes(prevChar) || /\breturn$/.test(prev)) {
          out += " "; i++;
          let inClass = false;
          while (i < n) {
            if (code[i] === "\\") { out += "  "; i += 2; continue; }
            if (code[i] === "[") inClass = true;
            else if (code[i] === "]") inClass = false;
            else if (code[i] === "/" && !inClass) {
              out += " "; i++;
              while (i < n && /[a-z]/i.test(code[i])) { out += " "; i++; }
              break;
            } else if (code[i] === "\n") break;
            out += " "; i++;
          }
          continue;
        }
      }
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) { out += " "; i++; return; }
      }
      out += ch;
      i++;
    }
  }

  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === "/" && next === "/") {
      while (i < n && code[i] !== "\n") { out += " "; i++; }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  "; i += 2;
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) {
        out += code[i] === "\n" ? "\n" : " ";
        i++;
      }
      if (i < n) { out += "  "; i += 2; }
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch; out += " "; i++;
      while (i < n && code[i] !== q) {
        if (code[i] === "\\") { out += "  "; i += 2; continue; }
        out += code[i] === "\n" ? "\n" : " ";
        i++;
      }
      if (i < n) { out += " "; i++; }
      continue;
    }
    if (ch === "`") {
      scanTemplate();
      continue;
    }
    if (ch === "/") {
      const prev = out.replace(/\s+$/, "");
      const prevChar = prev.slice(-1);
      if ("=(,[!:&|?;{}".includes(prevChar) || /\breturn$/.test(prev)) {
        out += " "; i++;
        let inClass = false;
        while (i < n) {
          if (code[i] === "\\") { out += "  "; i += 2; continue; }
          if (code[i] === "[") inClass = true;
          else if (code[i] === "]") inClass = false;
          else if (code[i] === "/" && !inClass) {
            out += " "; i++;
            while (i < n && /[a-z]/i.test(code[i])) { out += " "; i++; }
            break;
          } else if (code[i] === "\n") break;
          out += " "; i++;
        }
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

function extractLhsBindings(str, declared) {
  let i = 0;
  const n = str.length;
  function skipExpr() {
    let p = 0, b = 0, c = 0;
    while (i < n) {
      const ch = str[i];
      if (ch === "(") p++;
      else if (ch === ")") { if (p > 0) p--; }
      else if (ch === "[") b++;
      else if (ch === "]") { if (b > 0) b--; else return; }
      else if (ch === "{") c++;
      else if (ch === "}") { if (c > 0) c--; else return; }
      else if (ch === "," && p === 0 && b === 0 && c === 0) return;
      i++;
    }
  }
  function parsePattern() {
    while (i < n) {
      while (i < n && /\s/.test(str[i])) i++;
      if (i >= n) return;
      const ch = str[i];
      if (ch === ",") { i++; continue; }
      if (ch === "}" || ch === "]") { i++; return; }
      if (ch === "=") { i++; skipExpr(); continue; }
      if (ch === "." && str.slice(i, i + 3) === "...") { i += 3; continue; }
      if (ch === "{") {
        i++;
        while (i < n && str[i] !== "}") {
          while (i < n && /\s/.test(str[i])) i++;
          if (str[i] === "}") { i++; break; }
          if (str.slice(i, i + 3) === "...") { i += 3; parsePattern(); continue; }
          const m = str.slice(i).match(/^([A-Za-z_$][A-Za-z0-9_$]*)/);
          if (m) {
            i += m[1].length;
            while (i < n && /\s/.test(str[i])) i++;
            if (str[i] === ":") {
              i++;
              parsePattern();
            } else {
              declared.add(m[1]);
              while (i < n && /\s/.test(str[i])) i++;
              if (str[i] === "=") { i++; skipExpr(); }
            }
          } else {
            i++;
          }
          while (i < n && (/\s/.test(str[i]) || str[i] === ",")) i++;
        }
        continue;
      }
      if (ch === "[") {
        i++;
        while (i < n && str[i] !== "]") {
          while (i < n && /\s/.test(str[i])) i++;
          if (str[i] === "]") { i++; break; }
          if (str[i] === ",") { i++; continue; }
          parsePattern();
          while (i < n && /\s/.test(str[i])) i++;
          if (str[i] === "=") { i++; skipExpr(); }
          if (str[i] === ",") i++;
        }
        continue;
      }
      const m = str.slice(i).match(/^([A-Za-z_$][A-Za-z0-9_$]*)/);
      if (m) {
        if (!["as", "of", "in"].includes(m[1])) declared.add(m[1]);
        i += m[1].length;
        while (i < n && /\s/.test(str[i])) i++;
        if (str[i] === "=") { i++; skipExpr(); }
      } else {
        i++;
      }
    }
  }
  parsePattern();
}

for (const file of jsFiles) {
  const rel = path.relative(ROOT, file);
  const raw = fs.readFileSync(file, "utf8");
  const clean = blankStringsAndCommentsForScopeScan(raw);
  const declared = new Set(BROWSER_GLOBALS);
  for (const m of clean.matchAll(/import\s+([\s\S]*?)\s+from\s+/g)) {
    for (const id of m[1].matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) declared.add(id[1]);
  }
  // 仅提取声明左值（遇到顶层 '=' 即跳过右值初始化表达式，避免漏检 ++x / fn() / 右侧变量）
  {
    const re = /\b(?:const|let|var)\s+/g;
    let m;
    while ((m = re.exec(clean))) {
      let j = m.index + m[0].length;
      let p = 0, b = 0, c = 0;
      while (j < clean.length) {
        const ch = clean[j];
        if (ch === "(") p++;
        else if (ch === ")") { if (p > 0) p--; }
        else if (ch === "[") b++;
        else if (ch === "]") { if (b > 0) b--; }
        else if (ch === "{") c++;
        else if (ch === "}") { if (c > 0) c--; }
        else if (ch === ";" && p === 0 && b === 0 && c === 0) break;
        else if (
          p === 0 &&
          b === 0 &&
          c === 0 &&
          !/[A-Za-z0-9_$]/.test(clean[j - 1] || "") &&
          (clean.slice(j).startsWith("of ") || clean.slice(j).startsWith("in "))
        ) {
          break;
        }
        j++;
      }
      extractLhsBindings(clean.slice(m.index + m[0].length, j), declared);
    }
  }
  {
    const re = /\bfunction\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)?\s*\(/g;
    let m;
    while ((m = re.exec(clean))) {
      if (m[1]) declared.add(m[1]);
      let j = re.lastIndex, p = 1;
      while (j < clean.length && p > 0) {
        if (clean[j] === "(") p++;
        else if (clean[j] === ")") p--;
        j++;
      }
      extractLhsBindings(clean.slice(re.lastIndex, j - 1), declared);
    }
  }
  for (const m of clean.matchAll(/\bclass\s+([A-Za-z_$][A-Za-z0-9_$]*)/g)) declared.add(m[1]);
  for (const m of clean.matchAll(/\bcatch\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\)/g)) declared.add(m[1]);
  {
    const re = /\)\s*=>/g;
    let m;
    while ((m = re.exec(clean))) {
      let j = m.index - 1, p = 1;
      while (j >= 0 && p > 0) {
        if (clean[j] === ")") p++;
        else if (clean[j] === "(") p--;
        j--;
      }
      if (p === 0) extractLhsBindings(clean.slice(j + 2, m.index), declared);
    }
  }
  for (const m of clean.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*=>/g)) declared.add(m[1]);
  {
    const re = /(?:async\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g;
    let m;
    while ((m = re.exec(clean))) {
      const kw = m[1];
      let j = re.lastIndex, p = 1;
      while (j < clean.length && p > 0) {
        if (clean[j] === "(") p++;
        else if (clean[j] === ")") p--;
        j++;
      }
      if (clean.slice(j).match(/^\s*\{/) && !["if", "for", "while", "switch", "catch", "with", "function"].includes(kw)) {
        declared.add(kw);
        extractLhsBindings(clean.slice(re.lastIndex, j - 1), declared);
      }
    }
  }
  for (const m of clean.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
    for (const id of m[1].matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) declared.add(id[1]);
  }

  const linesArr = clean.split("\n");
  for (let li = 0; li < linesArr.length; li++) {
    const line = linesArr[li];
    for (const m of line.matchAll(/(?<![.\w$])\b([A-Za-z_$][A-Za-z0-9_$]*)\b(?!\s*:)/g)) {
      const id = m[1];
      if (!declared.has(id) && !/^\d/.test(id)) {
        errors.push(`[ESM Scope] ${rel}:${li + 1} -> undeclared identifier '${id}'`);
      }
    }
  }
}

// 惰性 <template> 弹窗防失灵：禁止仅在启动期用 querySelectorAll("[data-close]") 静态绑定，须走全局事件委托
const uiMainJs = fs.readFileSync(path.join(JS_DIR, "ui.js"), "utf8");
if (/querySelectorAll\(\s*["']\[data-close\]["']\s*\)/.test(uiMainJs) || !/closest\(\s*["']\[data-close\]["']\s*\)/.test(uiMainJs)) {
  errors.push("[Lazy Dialog Close] ui.js must handle [data-close] via delegated click listener");
}

// 全仓版本号同步与镜像设置完整性检查
const cargoToml = fs.readFileSync(path.join(ROOT, "src-tauri", "Cargo.toml"), "utf8");
const tauriConfJson = JSON.parse(fs.readFileSync(path.join(ROOT, "src-tauri", "tauri.conf.json"), "utf8"));
const cargoVerMatch = cargoToml.match(/^version\s*=\s*"([^"]+)"/m);
const cargoVer = cargoVerMatch?.[1] || "";
const confVer = String(tauriConfJson?.version || "");
if (!cargoVer || cargoVer !== confVer) {
  errors.push(`[Version Parity] Cargo.toml (${cargoVer}) must match tauri.conf.json (${confVer})`);
}
for (const m of htmlText.matchAll(/\?v=([0-9]+\.[0-9]+\.[0-9]+)/g)) {
  if (cargoVer && m[1] !== cargoVer) {
    errors.push(`[Version Parity] index.html ?v=${m[1]} must match Cargo.toml (${cargoVer})`);
  }
}
if (!/id="set-github-mirror-url"/.test(htmlText)) {
  errors.push("[Updater Mirror] index.html must include #set-github-mirror-url setting input");
}

console.log(`ui-audit: checked ${jsFiles.length} JS files, ${cssFiles.length} CSS files.`);
if (warnings.length) {
  console.log(`Warnings (${warnings.length}):`);
  warnings.forEach((w) => console.log("  " + w));
}
if (errors.length) {
  console.error(`Errors (${errors.length}):`);
  errors.forEach((e) => console.error("  " + e));
  process.exit(1);
}
console.log("ui-audit: ALL CHECKS PASSED.");
