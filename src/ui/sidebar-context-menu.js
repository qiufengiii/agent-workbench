/* ==========================================================================
   Agent Workbench — Sidebar Custom Context Menu
   Zero-dependency Vanilla JS module exposed on window.WorkbenchSidebarContextMenu
   ========================================================================== */

(function () {
  "use strict";

  const MENU_ID = "sidebarContextMenu";
  const DEFAULT_MARGIN = 8;
  const FALLBACK_MENU_WIDTH = 216;
  const FALLBACK_MENU_HEIGHT = 280;

  const SVG = {
    split:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="12" y1="3" x2="12" y2="21"/></svg>',
    check:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
    edit:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>',
    pin:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>',
    pinOff:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="2" y1="2" x2="22" y2="22"/><path d="M12 17v5"/><path d="M9 9v1.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11"/><path d="M15 9.34V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H7.89"/></svg>',
    folderMove:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><polyline points="12 11 15 14 12 17"/><line x1="9" y1="14" x2="15" y2="14"/></svg>',
    copy:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    hash:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="9" x2="20" y2="9"/><line x1="4" y1="15" x2="20" y2="15"/><line x1="10" y1="3" x2="8" y2="21"/><line x1="16" y1="3" x2="14" y2="21"/></svg>',
    link:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>',
    sparkles:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.3L19 10l-5.1 1.7L12 17l-1.9-5.3L5 10l5.1-1.7L12 3z"/><path d="M5 3v4M3 5h4M19 17v4M17 19h4"/></svg>',
    archive:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="21 8 21 21 3 21 3 8"/><rect x="1" y="3" width="22" height="5"/><line x1="10" y1="12" x2="14" y2="12"/></svg>',
    restore:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>',
    trash:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>',
    users:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    play:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 4 20 12 6 20 6 4"/></svg>',
  };

  // ==================== Pure Logic Helpers ====================

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function escapeAttrSelectorValue(val) {
    const str = String(val ?? "");
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
      return CSS.escape(str);
    }
    return str.replace(/["\\]/g, "\\$&");
  }

  function isEditableTarget(target) {
    if (!target || typeof target !== "object") return false;
    let node = target;
    // Handle Text nodes or child elements inside contenteditable containers
    if (node.nodeType === 3 && node.parentElement) {
      node = node.parentElement;
    }
    if (node.nodeType !== 1 && !node.tagName) return false;
    const tag = String(node.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    if (node.isContentEditable) return true;
    if (typeof node.getAttribute === "function") {
      const ce = node.getAttribute("contenteditable");
      if (ce === "" || ce === "true" || ce === "plaintext-only") return true;
    }
    if (typeof node.closest === "function") {
      const editableAncestor = node.closest(
        'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]',
      );
      if (editableAncestor) return true;
    }
    return false;
  }

  function resolveChatPreviewUrl(chat) {
    if (!chat || typeof chat !== "object") return "";
    const rawUrl = String(chat.previewUrl || "").trim();
    if (/^https?:\/\//i.test(rawUrl)) return rawUrl;
    const rawDomain = String(chat.previewDomain || "").trim();
    if (!rawDomain) return "";
    if (/^https?:\/\//i.test(rawDomain)) return rawDomain;
    return `https://${rawDomain.replace(/^\/+/, "")}`;
  }

  function normalizePinnedAt(chat) {
    if (!chat?.pinned) return 0;
    const ts = Number(chat.pinnedAt || 0);
    return Number.isFinite(ts) && ts > 0 ? ts : 0;
  }

  function compareCollabChatsDesc(a, b) {
    const aPinned = Boolean(a?.pinned);
    const bPinned = Boolean(b?.pinned);
    if (aPinned !== bPinned) return aPinned ? -1 : 1;
    if (aPinned && bPinned) {
      const aPinTs = normalizePinnedAt(a) || (Number(a?.updatedAt) || 0);
      const bPinTs = normalizePinnedAt(b) || (Number(b?.updatedAt) || 0);
      if (bPinTs !== aPinTs) return bPinTs - aPinTs;
    }
    return (
      (Number(b?.updatedAt) || 0) - (Number(a?.updatedAt) || 0) ||
      (Number(b?.createdAt) || 0) - (Number(a?.createdAt) || 0) ||
      String(a?.id || "").localeCompare(String(b?.id || ""))
    );
  }

  function computeMenuPosition({
    clientX = 0,
    clientY = 0,
    menuWidth = FALLBACK_MENU_WIDTH,
    menuHeight = FALLBACK_MENU_HEIGHT,
    viewportWidth = 1280,
    viewportHeight = 800,
    margin = DEFAULT_MARGIN,
  } = {}) {
    const safeMargin = Math.max(0, Number(margin) || 0);
    const vw = Math.max(safeMargin * 2 + 1, Number(viewportWidth) || 0);
    const vh = Math.max(safeMargin * 2 + 1, Number(viewportHeight) || 0);
    const mw = Math.max(0, Number(menuWidth) || 0);
    const mh = Math.max(0, Number(menuHeight) || 0);
    const cx = Number.isFinite(Number(clientX)) ? Number(clientX) : safeMargin;
    const cy = Number.isFinite(Number(clientY)) ? Number(clientY) : safeMargin;

    const maxHeight = Math.max(120, Math.floor(vh - safeMargin * 2));
    const effectiveHeight = Math.min(mh, maxHeight);

    let flippedX = false;
    let left = cx;
    if (cx + mw + safeMargin > vw) {
      left = cx - mw;
      flippedX = true;
    }
    const maxLeft = Math.max(safeMargin, vw - mw - safeMargin);
    left = Math.min(Math.max(safeMargin, left), maxLeft);

    let flippedY = false;
    let top = cy;
    if (cy + effectiveHeight + safeMargin > vh) {
      top = cy - effectiveHeight;
      flippedY = true;
    }
    const maxTop = Math.max(safeMargin, vh - effectiveHeight - safeMargin);
    top = Math.min(Math.max(safeMargin, top), maxTop);

    return {
      left: Math.round(left),
      top: Math.round(top),
      maxHeight,
      flippedX,
      flippedY,
      transformOrigin: `${flippedY ? "bottom" : "top"} ${flippedX ? "right" : "left"}`,
    };
  }

  function buildCollabMenuItems(chat, options = {}) {
    if (!chat || !chat.id) return [];
    const isArchived = chat.status === "archived";
    const isPinned = Boolean(chat.pinned);
    const unreadCount = Number(chat.unreadCount) || 0;
    const previewUrl = resolveChatPreviewUrl(chat);
    const workspaceName = typeof options.workspaceName === "string" ? options.workspaceName.trim() : "";

    const items = [
      {
        type: "item",
        id: "split",
        label: "分屏打开",
        icon: "split",
        title: "在右侧分屏打开此协作对话",
      },
    ];

    if (unreadCount > 0) {
      items.push({
        type: "item",
        id: "mark_read",
        label: "标记为已读",
        icon: "check",
        pill: unreadCount > 99 ? "99+" : String(unreadCount),
        title: "清除未读红点计数",
      });
    }

    items.push({
      type: "item",
      id: "rename",
      label: "重命名",
      icon: "edit",
      title: "在左侧列表中直接重命名对话标题",
    });

    if (isPinned) {
      items.push({
        type: "item",
        id: "toggle_pin",
        label: "取消置顶",
        icon: "pinOff",
        active: true,
        title: "取消对话置顶",
      });
    } else if (isArchived) {
      items.push({
        type: "item",
        id: "toggle_pin",
        label: "置顶对话",
        icon: "pin",
        disabled: true,
        pill: "已归档",
        title: "已归档对话暂不支持置顶，请先恢复对话",
      });
    } else {
      items.push({
        type: "item",
        id: "toggle_pin",
        label: "置顶对话",
        icon: "pin",
        title: "在当前列表中置顶此对话",
      });
    }

    items.push({
      type: "item",
      id: "move_workspace",
      label: "移动到工作区…",
      icon: "folderMove",
      pill: workspaceName || undefined,
      title: "将对话归属到指定工作区或移出到未分组",
    });

    items.push({ type: "separator" });

    items.push({
      type: "item",
      id: "copy_title",
      label: "复制标题",
      icon: "copy",
      title: "复制对话标题到剪贴板",
    });

    items.push({
      type: "item",
      id: "copy_id",
      label: "复制对话 ID",
      icon: "hash",
      title: `复制对话 ID：${chat.id}`,
    });

    if (previewUrl) {
      items.push({
        type: "item",
        id: "copy_preview_url",
        label: "复制预览链接",
        icon: "link",
        title: `复制专属预览链接：${previewUrl}`,
      });
    }

    items.push({
      type: "item",
      id: "distill_memory",
      label: "提炼长期经验",
      icon: "sparkles",
      title: "从该对话增量提炼可复用工作流与避坑经验（按住 Shift 点击可全量重扫）",
    });

    items.push({ type: "separator" });

    items.push({
      type: "item",
      id: "toggle_archive",
      label: isArchived ? "恢复对话" : "归档对话",
      icon: isArchived ? "restore" : "archive",
      title: isArchived ? "恢复为活跃对话" : "归档协作对话并释放进程",
    });

    items.push({
      type: "item",
      id: "delete",
      label: "删除对话",
      icon: "trash",
      danger: true,
      title: "删除协作对话并清理托管 worktree",
    });

    return items;
  }

  function buildAutoReplyMenuItems(session) {
    if (!session || !session.sessionId) return [];
    const items = [
      {
        type: "item",
        id: "split",
        label: "分屏打开",
        icon: "split",
        title: "在右侧分屏打开此通道会话",
      },
    ];

    if (session.humanCooldownActive) {
      items.push({
        type: "item",
        id: "clear_cooldown",
        label: "解除本人冷却",
        icon: "play",
        title: "立即解除当前会话的本人发言冷却保护",
      });
    }

    items.push({
      type: "item",
      id: "escalate",
      label: "转协作对话",
      icon: "users",
      title: "基于此通道会话创建关联协作对话群",
    });

    items.push({ type: "separator" });

    items.push({
      type: "item",
      id: "copy_name",
      label: "复制会话名称",
      icon: "copy",
      title: "复制会话显示名称到剪贴板",
    });

    items.push({
      type: "item",
      id: "copy_id",
      label: "复制会话 ID",
      icon: "hash",
      title: `复制会话 ID：${session.sessionId}`,
    });

    return items;
  }

  function getNavigableIndexes(items) {
    if (!Array.isArray(items)) return [];
    const indices = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it && it.type === "item" && !it.disabled) {
        indices.push(i);
      }
    }
    return indices;
  }

  function nextMenuIndex(items, currentIndex, direction) {
    const nav = getNavigableIndexes(items);
    if (!nav.length) return -1;
    if (direction === "first") return nav[0];
    if (direction === "last") return nav[nav.length - 1];

    const pos = nav.indexOf(currentIndex);
    if (direction === "next") {
      if (pos < 0) return nav[0];
      return nav[(pos + 1) % nav.length];
    }
    if (direction === "prev") {
      if (pos < 0) return nav[nav.length - 1];
      return nav[(pos - 1 + nav.length) % nav.length];
    }
    return pos >= 0 ? nav[pos] : nav[0];
  }

  // ==================== DOM Controller ====================

  const ctrlState = {
    initialized: false,
    open: false,
    menuEl: null,
    containerEl: null,
    scrollEl: null,
    handlers: null,
    targetKind: "",
    targetId: "",
    targetData: null,
    highlightEls: [],
    triggerEl: null,
    items: [],
    activeIndex: -1,
    cleanupFns: [],
    openCleanupFns: [],
  };

  function ensureMenuEl() {
    if (typeof document === "undefined") return null;
    if (ctrlState.menuEl && ctrlState.menuEl.isConnected) return ctrlState.menuEl;
    let el = document.getElementById(MENU_ID);
    if (!el) {
      el = document.createElement("div");
      el.id = MENU_ID;
      el.className = "sidebar-ctx-menu hidden";
      el.setAttribute("role", "menu");
      el.setAttribute("tabindex", "-1");
      el.setAttribute("data-no-drag", "");
      el.setAttribute("aria-hidden", "true");
      document.body.appendChild(el);
    }
    ctrlState.menuEl = el;
    return el;
  }

  function clearRowHighlight() {
    for (const el of ctrlState.highlightEls) {
      try {
        el?.classList?.remove("is-context-open");
      } catch {}
    }
    ctrlState.highlightEls = [];
  }

  function applyRowHighlight(rowEl) {
    clearRowHighlight();
    if (!rowEl) return;
    const itemEl = typeof rowEl.closest === "function" ? rowEl.closest(".thread-item") : null;
    if (itemEl && itemEl !== rowEl) {
      itemEl.classList.add("is-context-open");
      ctrlState.highlightEls.push(itemEl);
    }
    rowEl.classList.add("is-context-open");
    ctrlState.highlightEls.push(rowEl);
  }

  function resolveSidebarRowFromEventTarget(target) {
    if (!target || typeof target.closest !== "function") return null;

    const collabRow = target.closest('#sidebarListCollab .thread-row[data-nav-kind="chat"]');
    if (collabRow) {
      const id = collabRow.getAttribute("data-nav-id") || "";
      if (id) return { kind: "chat", id, rowEl: collabRow };
    }
    const collabItem = target.closest("#sidebarListCollab .thread-item");
    if (collabItem) {
      const innerRow = collabItem.querySelector('.thread-row[data-nav-kind="chat"]');
      const id = innerRow?.getAttribute("data-nav-id") || "";
      if (innerRow && id) return { kind: "chat", id, rowEl: innerRow };
    }

    const arRow = target.closest('#sidebarListAutoreply .thread-row[data-nav-kind="autoreply"]');
    if (arRow) {
      const id = arRow.getAttribute("data-nav-id") || "";
      if (id) return { kind: "autoreply", id, rowEl: arRow };
    }

    return null;
  }

  function renderMenuItems(menuEl, items, ariaLabel) {
    if (!menuEl) return;
    menuEl.setAttribute("aria-label", ariaLabel || "对话操作菜单");
    menuEl.innerHTML = items
      .map((entry, idx) => {
        if (!entry || entry.type === "separator") {
          return '<div class="sidebar-ctx-sep" role="separator"></div>';
        }
        const cls = [
          "sidebar-ctx-item",
          entry.danger ? "is-danger" : "",
          entry.active ? "is-active" : "",
          entry.disabled ? "is-disabled" : "",
        ]
          .filter(Boolean)
          .join(" ");
        const iconSvg = SVG[entry.icon] || "";
        const pillHtml = entry.pill
          ? `<span class="sidebar-ctx-pill">${escapeHtml(entry.pill)}</span>`
          : "";
        return `<button type="button" class="${cls}" role="menuitem" tabindex="-1" data-ctx-index="${idx}" data-ctx-action="${escapeHtml(entry.id)}"${
          entry.title ? ` title="${escapeHtml(entry.title)}"` : ""
        }${entry.disabled ? ' disabled aria-disabled="true"' : ""}>
          <span class="sidebar-ctx-icon" aria-hidden="true">${iconSvg}</span>
          <span class="sidebar-ctx-label">${escapeHtml(entry.label)}</span>
          ${pillHtml}
        </button>`;
      })
      .join("");
  }

  function updateFocusedItemDom(nextIdx, { focusEl = false } = {}) {
    ctrlState.activeIndex = nextIdx;
    const menuEl = ctrlState.menuEl;
    if (!menuEl) return;
    const buttons = menuEl.querySelectorAll(".sidebar-ctx-item");
    let focusedBtn = null;
    for (let i = 0; i < buttons.length; i++) {
      const btn = buttons[i];
      const itemIdx = Number(btn.getAttribute("data-ctx-index"));
      const isFocused = itemIdx === nextIdx;
      btn.classList.toggle("is-focused", isFocused);
      if (isFocused) focusedBtn = btn;
    }
    if (focusEl && focusedBtn && typeof focusedBtn.focus === "function") {
      try {
        focusedBtn.focus({ preventScroll: true });
      } catch {
        try {
          focusedBtn.focus();
        } catch {}
      }
    }
  }

  function triggerActiveItem(itemIndex, event) {
    const entry = ctrlState.items[itemIndex];
    if (!entry || entry.type !== "item" || entry.disabled) return false;
    const snapshot = {
      kind: ctrlState.targetKind,
      id: ctrlState.targetId,
      chat: ctrlState.targetKind === "chat" ? ctrlState.targetData : null,
      session: ctrlState.targetKind === "autoreply" ? ctrlState.targetData : null,
      triggerEl: ctrlState.triggerEl,
      event: event || null,
    };
    const onAction = ctrlState.handlers?.onAction;
    close({ restoreFocus: false });
    if (typeof onAction === "function") {
      onAction(entry.id, snapshot);
    }
    return true;
  }

  function detachOpenListeners() {
    for (const fn of ctrlState.openCleanupFns) {
      try {
        fn();
      } catch {}
    }
    ctrlState.openCleanupFns = [];
  }

  function attachOpenListeners() {
    detachOpenListeners();
    if (typeof document === "undefined" || typeof window === "undefined") return;

    const onDocMousedown = (ev) => {
      if (!ctrlState.open) return;
      const menuEl = ctrlState.menuEl;
      if (menuEl && ev.target && typeof menuEl.contains === "function" && menuEl.contains(ev.target)) {
        return;
      }
      // If right-clicking (or macOS Ctrl+click) another sidebar row, let contextmenu switch smoothly
      const isContextClick = ev.button === 2 || (ev.button === 0 && ev.ctrlKey);
      if (isContextClick && resolveSidebarRowFromEventTarget(ev.target)) {
        return;
      }
      close({ restoreFocus: false });
    };

    const onDocKeydown = (ev) => {
      if (!ctrlState.open) return;
      const key = ev.key;
      if (key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        close({ restoreFocus: true });
        return;
      }
      if (key === "ArrowDown") {
        ev.preventDefault();
        ev.stopPropagation();
        const nextIdx = nextMenuIndex(ctrlState.items, ctrlState.activeIndex, "next");
        if (nextIdx >= 0) updateFocusedItemDom(nextIdx, { focusEl: true });
        return;
      }
      if (key === "ArrowUp") {
        ev.preventDefault();
        ev.stopPropagation();
        const prevIdx = nextMenuIndex(ctrlState.items, ctrlState.activeIndex, "prev");
        if (prevIdx >= 0) updateFocusedItemDom(prevIdx, { focusEl: true });
        return;
      }
      if (key === "Home") {
        ev.preventDefault();
        ev.stopPropagation();
        const firstIdx = nextMenuIndex(ctrlState.items, ctrlState.activeIndex, "first");
        if (firstIdx >= 0) updateFocusedItemDom(firstIdx, { focusEl: true });
        return;
      }
      if (key === "End") {
        ev.preventDefault();
        ev.stopPropagation();
        const lastIdx = nextMenuIndex(ctrlState.items, ctrlState.activeIndex, "last");
        if (lastIdx >= 0) updateFocusedItemDom(lastIdx, { focusEl: true });
        return;
      }
      if (key === "Enter" || key === " ") {
        if (ctrlState.activeIndex >= 0) {
          ev.preventDefault();
          ev.stopPropagation();
          triggerActiveItem(ctrlState.activeIndex, ev);
        }
        return;
      }
      if (key === "Tab") {
        close({ restoreFocus: false });
      }
    };

    const onScroll = (ev) => {
      if (!ctrlState.open) return;
      const menuEl = ctrlState.menuEl;
      if (menuEl && (ev.target === menuEl || (typeof menuEl.contains === "function" && menuEl.contains(ev.target)))) {
        return;
      }
      close({ restoreFocus: false });
    };

    const onWindowResize = () => close({ restoreFocus: false });
    const onWindowBlur = () => close({ restoreFocus: false });

    document.addEventListener("mousedown", onDocMousedown, true);
    document.addEventListener("keydown", onDocKeydown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onWindowResize);
    window.addEventListener("blur", onWindowBlur);
    if (ctrlState.scrollEl && typeof ctrlState.scrollEl.addEventListener === "function") {
      ctrlState.scrollEl.addEventListener("scroll", onScroll, { passive: true });
    }

    ctrlState.openCleanupFns.push(
      () => document.removeEventListener("mousedown", onDocMousedown, true),
      () => document.removeEventListener("keydown", onDocKeydown, true),
      () => window.removeEventListener("scroll", onScroll, true),
      () => window.removeEventListener("resize", onWindowResize),
      () => window.removeEventListener("blur", onWindowBlur),
      () => {
        if (ctrlState.scrollEl && typeof ctrlState.scrollEl.removeEventListener === "function") {
          ctrlState.scrollEl.removeEventListener("scroll", onScroll);
        }
      },
    );
  }

  function open({ kind, id, data, items, clientX, clientY, triggerEl, ariaLabel } = {}) {
    const menuEl = ensureMenuEl();
    if (!menuEl) return false;
    const menuItems = Array.isArray(items) ? items : [];
    if (!menuItems.length) {
      close({ restoreFocus: false });
      return false;
    }

    ctrlState.targetKind = String(kind || "");
    ctrlState.targetId = String(id || "");
    ctrlState.targetData = data || null;
    ctrlState.triggerEl = triggerEl || null;
    ctrlState.items = menuItems;
    ctrlState.activeIndex = -1;
    ctrlState.open = true;

    applyRowHighlight(triggerEl);
    renderMenuItems(menuEl, menuItems, ariaLabel);

    // Measure rendered dimensions cleanly before making visible
    menuEl.style.visibility = "hidden";
    menuEl.style.left = "0px";
    menuEl.style.top = "0px";
    menuEl.style.maxHeight = "";
    menuEl.classList.remove("hidden", "is-open");
    menuEl.setAttribute("aria-hidden", "false");

    const rect = typeof menuEl.getBoundingClientRect === "function" ? menuEl.getBoundingClientRect() : null;
    const measuredW = rect?.width || menuEl.offsetWidth || FALLBACK_MENU_WIDTH;
    const measuredH = rect?.height || menuEl.offsetHeight || FALLBACK_MENU_HEIGHT;
    const vw = typeof window !== "undefined" ? window.innerWidth || 1280 : 1280;
    const vh = typeof window !== "undefined" ? window.innerHeight || 800 : 800;

    const pos = computeMenuPosition({
      clientX,
      clientY,
      menuWidth: measuredW,
      menuHeight: measuredH,
      viewportWidth: vw,
      viewportHeight: vh,
      margin: DEFAULT_MARGIN,
    });

    menuEl.style.left = `${pos.left}px`;
    menuEl.style.top = `${pos.top}px`;
    menuEl.style.maxHeight = `${pos.maxHeight}px`;
    menuEl.style.transformOrigin = pos.transformOrigin;
    menuEl.style.visibility = "";
    menuEl.classList.add("is-open");

    attachOpenListeners();

    if (typeof menuEl.focus === "function") {
      try {
        menuEl.focus({ preventScroll: true });
      } catch {
        try {
          menuEl.focus();
        } catch {}
      }
    }

    return true;
  }

  function close({ restoreFocus = false } = {}) {
    const wasOpen = ctrlState.open;
    const prevTrigger = ctrlState.triggerEl;

    ctrlState.open = false;
    ctrlState.targetKind = "";
    ctrlState.targetId = "";
    ctrlState.targetData = null;
    ctrlState.triggerEl = null;
    ctrlState.items = [];
    ctrlState.activeIndex = -1;

    detachOpenListeners();
    clearRowHighlight();

    if (ctrlState.menuEl) {
      ctrlState.menuEl.classList.remove("is-open");
      ctrlState.menuEl.classList.add("hidden");
      ctrlState.menuEl.setAttribute("aria-hidden", "true");
    }

    if (restoreFocus && wasOpen && prevTrigger && prevTrigger.isConnected && typeof prevTrigger.focus === "function") {
      try {
        prevTrigger.focus({ preventScroll: true });
      } catch {
        try {
          prevTrigger.focus();
        } catch {}
      }
    }

    return wasOpen;
  }

  function syncOpenRowHighlight() {
    if (!ctrlState.open || !ctrlState.targetKind || !ctrlState.targetId || !ctrlState.containerEl) return;
    const safeId = escapeAttrSelectorValue(ctrlState.targetId);
    const liveRow = ctrlState.containerEl.querySelector(
      `.thread-row[data-nav-kind="${ctrlState.targetKind}"][data-nav-id="${safeId}"]`,
    );
    if (!liveRow) {
      close({ restoreFocus: false });
      return;
    }
    ctrlState.triggerEl = liveRow;
    applyRowHighlight(liveRow);
  }

  function bindMenuInteractions(menuEl) {
    if (!menuEl || menuEl._sidebarCtxBound) return;
    menuEl._sidebarCtxBound = true;

    menuEl.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });

    menuEl.addEventListener("click", (ev) => {
      const btn = ev.target && typeof ev.target.closest === "function" ? ev.target.closest(".sidebar-ctx-item") : null;
      if (!btn || btn.disabled || btn.getAttribute("aria-disabled") === "true") return;
      ev.preventDefault();
      ev.stopPropagation();
      const idx = Number(btn.getAttribute("data-ctx-index"));
      if (Number.isInteger(idx)) {
        triggerActiveItem(idx, ev);
      }
    });

    menuEl.addEventListener("mousemove", (ev) => {
      const btn = ev.target && typeof ev.target.closest === "function" ? ev.target.closest(".sidebar-ctx-item") : null;
      if (!btn || btn.disabled || btn.getAttribute("aria-disabled") === "true") return;
      const idx = Number(btn.getAttribute("data-ctx-index"));
      if (Number.isInteger(idx) && idx !== ctrlState.activeIndex) {
        updateFocusedItemDom(idx, { focusEl: false });
      }
    });

    menuEl.addEventListener("mouseleave", () => {
      if (typeof document !== "undefined" && document.activeElement && menuEl.contains(document.activeElement) && document.activeElement !== menuEl) {
        return;
      }
      if (ctrlState.activeIndex >= 0) {
        updateFocusedItemDom(-1, { focusEl: false });
      }
    });
  }

  function destroy() {
    close({ restoreFocus: false });
    for (const fn of ctrlState.cleanupFns) {
      try {
        fn();
      } catch {}
    }
    ctrlState.cleanupFns = [];
    ctrlState.containerEl = null;
    ctrlState.scrollEl = null;
    ctrlState.handlers = null;
    ctrlState.initialized = false;
  }

  function init(options = {}) {
    destroy();
    const containerEl =
      options.containerEl ||
      (typeof document !== "undefined" ? document.getElementById("sidebarCategories") : null);
    if (!containerEl) return false;

    const scrollEl = options.scrollEl || containerEl;
    const menuEl = ensureMenuEl();
    bindMenuInteractions(menuEl);

    ctrlState.containerEl = containerEl;
    ctrlState.scrollEl = scrollEl;
    ctrlState.handlers = options;
    ctrlState.initialized = true;

    const onContextMenu = (ev) => {
      // Never intercept native context menu on editable controls (e.g. inline rename input)
      if (isEditableTarget(ev.target)) return;

      const hit = resolveSidebarRowFromEventTarget(ev.target);
      if (!hit) {
        if (ctrlState.open) close({ restoreFocus: false });
        return;
      }

      let data = null;
      let items = [];
      let ariaLabel = "对话操作菜单";

      if (hit.kind === "chat") {
        data = typeof options.getCollabChat === "function" ? options.getCollabChat(hit.id) : null;
        if (!data) return;
        const workspaceName =
          typeof options.getWorkspaceName === "function" ? options.getWorkspaceName(data) : "";
        items = buildCollabMenuItems(data, { workspaceName });
        ariaLabel = `协作对话「${data.title || data.id}」操作菜单`;
      } else if (hit.kind === "autoreply") {
        data = typeof options.getAutoReplySession === "function" ? options.getAutoReplySession(hit.id) : null;
        if (!data) return;
        items = buildAutoReplyMenuItems(data);
        ariaLabel = `自动回复会话「${data.sessionTitle || data.sessionId}」操作菜单`;
      }

      if (!items.length) return;

      ev.preventDefault();
      ev.stopPropagation();

      if (typeof options.onBeforeOpen === "function") {
        try {
          options.onBeforeOpen();
        } catch {}
      }

      open({
        kind: hit.kind,
        id: hit.id,
        data,
        items,
        clientX: ev.clientX,
        clientY: ev.clientY,
        triggerEl: hit.rowEl,
        ariaLabel,
      });
    };

    containerEl.addEventListener("contextmenu", onContextMenu);
    ctrlState.cleanupFns.push(() => containerEl.removeEventListener("contextmenu", onContextMenu));

    return true;
  }

  function isOpen() {
    return Boolean(ctrlState.open);
  }

  function getTarget() {
    if (!ctrlState.open) return null;
    return {
      kind: ctrlState.targetKind,
      id: ctrlState.targetId,
      data: ctrlState.targetData,
      activeIndex: ctrlState.activeIndex,
      items: ctrlState.items,
    };
  }

  const api = {
    // Lifecycle & DOM controller
    init,
    open,
    close,
    destroy,
    isOpen,
    getTarget,
    syncOpenRowHighlight,
    // Pure logic helpers (also used by app.js & unit tests)
    SVG,
    isEditableTarget,
    resolveChatPreviewUrl,
    compareCollabChatsDesc,
    computeMenuPosition,
    buildCollabMenuItems,
    buildAutoReplyMenuItems,
    getNavigableIndexes,
    nextMenuIndex,
  };

  if (typeof window !== "undefined") {
    window.WorkbenchSidebarContextMenu = api;
  }
  if (typeof globalThis !== "undefined") {
    globalThis.WorkbenchSidebarContextMenu = api;
  }
})();
