// 键盘导航收敛：标准 Tab 顺序 + #schema-tree 方向键 + 菜单/自定义下拉 ↑/↓ 导航（无全局 2D 抢焦点）
let initialized = false;

const MENU_CONTAINERS =
  "#more-menu, #run-menu, #dynamic-context-menu, #editor-context-menu";

function handleScopedMenuKeydown(ev) {
  if (ev.defaultPrevented) return;
  if (ev.ctrlKey || ev.altKey || ev.metaKey || ev.shiftKey) return;
  if (ev.key !== "ArrowUp" && ev.key !== "ArrowDown" && ev.key !== "Home" && ev.key !== "End") {
    return;
  }

  const activeEl = document.activeElement;
  if (!(activeEl instanceof Element)) return;
  // 编辑区、表单输入与库表树保留各自原生方向键逻辑
  if (activeEl.closest('.cm-editor, input, textarea, select, [contenteditable="true"], #schema-tree')) {
    return;
  }

  const menu = activeEl.closest(MENU_CONTAINERS);
  if (!menu || menu.classList.contains("hidden")) return;

  const items = Array.from(
    menu.querySelectorAll('button:not(:disabled), [role="menuitem"]:not([aria-disabled="true"])')
  ).filter((el) => el.offsetWidth > 0 && el.offsetHeight > 0);
  if (!items.length) return;

  const idx = items.indexOf(activeEl);
  let nextIdx = 0;
  if (ev.key === "ArrowDown") nextIdx = idx >= 0 ? (idx + 1) % items.length : 0;
  else if (ev.key === "ArrowUp") nextIdx = idx >= 0 ? (idx - 1 + items.length) % items.length : items.length - 1;
  else if (ev.key === "Home") nextIdx = 0;
  else if (ev.key === "End") nextIdx = items.length - 1;

  ev.preventDefault();
  items[nextIdx]?.focus();
}

export function initSpatialNavigation() {
  if (initialized) return;
  initialized = true;
  window.addEventListener("keydown", handleScopedMenuKeydown);
}
