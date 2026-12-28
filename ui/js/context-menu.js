// 纯原生上下文右键菜单模块：支持 mount/update/unmount、overlay-manager 浮层栈与完整键盘 ↑/↓/Home/End/Enter/Esc 导航
import {
  resolvePopoverMountTarget,
  clampPopoverToViewport,
  positionAndAnimateAnchoredPopover,
  pushOverlay,
  closeOverlay,
} from "./overlay-manager.js";

export class ContextMenuController {
  constructor() {
    this.container = null;
    this.state = null;
    this.ac = null;
  }

  mount(container, state) {
    this.unmount();
    this.container = container;
    if (!this.container) return;
    this.ac = new AbortController();
    const { signal } = this.ac;

    this.container.addEventListener(
      "click",
      (ev) => {
        const btn = ev.target.closest("button.ctx-item[data-idx]");
        if (!btn || btn.disabled) return;
        const idx = Number(btn.dataset.idx);
        const item = this.state?.items?.[idx];
        const onSelect = this.state?.onSelect;
        this.hide();
        if (item && !item.disabled && typeof onSelect === "function") {
          onSelect(item);
        }
      },
      { signal }
    );

    this.container.addEventListener(
      "keydown",
      (ev) => {
        const items = Array.from(
          this.container.querySelectorAll("button.ctx-item:not(:disabled)")
        );
        if (!items.length) return;
        const curIdx = items.indexOf(document.activeElement);

        if (ev.key === "ArrowDown") {
          ev.preventDefault();
          items[(curIdx + 1) % items.length]?.focus();
        } else if (ev.key === "ArrowUp") {
          ev.preventDefault();
          items[(curIdx - 1 + items.length) % items.length]?.focus();
        } else if (ev.key === "Home") {
          ev.preventDefault();
          items[0]?.focus();
        } else if (ev.key === "End") {
          ev.preventDefault();
          items[items.length - 1]?.focus();
        } else if (ev.key === "Enter" || ev.key === " ") {
          const activeBtn = document.activeElement?.closest("button.ctx-item");
          if (activeBtn && !activeBtn.disabled) {
            ev.preventDefault();
            activeBtn.click();
          }
        } else if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          ev.stopImmediatePropagation();
          const restore = this.state?.restoreFocusEl;
          this.hide();
          restore?.focus?.();
        }
      },
      { signal }
    );

    this.update(state);
  }

  update(nextState = {}) {
    this.state = nextState;
    if (!this.container) return;
    const items = Array.isArray(nextState.items) ? nextState.items : [];
    if (!items.length || nextState.hidden) {
      this.hide();
      return;
    }

    this.container.replaceChildren();
    items.forEach((item, idx) => {
      if (item.type === "divider") {
        const div = document.createElement("div");
        div.className = "ctx-divider";
        div.setAttribute("role", "separator");
        this.container.appendChild(div);
        return;
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ctx-item" + (item.danger ? " ctx-item-danger" : "");
      btn.setAttribute("role", "menuitem");
      btn.dataset.idx = String(idx);
      if (item.action) btn.dataset.action = item.action;
      btn.disabled = Boolean(item.disabled);
      if (item.title) btn.title = item.title;

      const labelSpan = document.createElement("span");
      labelSpan.textContent = item.label || "";
      btn.appendChild(labelSpan);

      if (item.shortcut) {
        const scSpan = document.createElement("span");
        scSpan.className = "ctx-shortcut";
        scSpan.textContent = item.shortcut;
        btn.appendChild(scSpan);
      }
      this.container.appendChild(btn);
    });

    const mountTarget = nextState.mountParent || resolvePopoverMountTarget(nextState.triggerEl);
    if (this.container.getAttribute("popover") !== "manual") {
      this.container.setAttribute("popover", "manual");
    }
    if (this.container.parentElement !== mountTarget) {
      mountTarget.appendChild(this.container);
    }
    this.container.classList.remove("hidden");
    try {
      this.container.showPopover?.();
    } catch {}
    if (nextState.anchorEl) {
      positionAndAnimateAnchoredPopover(this.container, nextState.anchorEl, {
        gap: Number(nextState.gap ?? 10),
      });
    } else {
      this.container.style.bottom = "auto";
      this.container.style.right = "auto";
      clampPopoverToViewport(this.container, {
        x: Number(nextState.x ?? 12),
        y: Number(nextState.y ?? 12),
        margin: 8,
      });
    }
    pushOverlay({
      id: "context-menu",
      el: this.container,
      triggerEl: nextState.triggerEl || null,
      anchorEl: nextState.triggerEl || null,
      restoreFocus: false,
      closeOnOutside: true,
      closeOnScroll: true,
      closeFn: () => this._hideDom(),
    });
    const firstEnabled = this.container.querySelector("button.ctx-item:not(:disabled)");
    firstEnabled?.focus();
  }

  _hideDom() {
    if (this.container) {
      this.container.classList.add("hidden");
      try {
        if (this.container.matches(":popover-open")) this.container.hidePopover();
      } catch {}
    }
  }

  hide() {
    if (!closeOverlay("context-menu", false)) {
      this._hideDom();
    }
  }

  unmount() {
    if (this.ac) {
      this.ac.abort();
      this.ac = null;
    }
    this.hide();
    this.container = null;
    this.state = null;
  }
}

export const sharedContextMenu = new ContextMenuController();
