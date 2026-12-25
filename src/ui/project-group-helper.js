/* ==========================================================================
   Agent Workbench — Project Grouping Helper (window.WorkbenchProjectGrouping)
   ========================================================================== */
(function () {
  "use strict";

  const MODE_STORAGE_KEY = "workbench_sidebar_group_mode";
  const DEFAULT_GROUP_CHAT_LIMIT = 6;
  const STATE_WORKTREE_RE = /^(.*)\/state\/worktrees\/([^/]+)(?:\/.*)?$/;
  const GIT_WORKTREE_RE = /^(.*)\/\.git\/worktrees\/[^/]+(?:\/.*)?$/;
  const MANAGED_WT_SUFFIX_RE = /-(?:mr-[A-Za-z0-9._-]+|\d{4,}_\d+|\d{6,})$/;

  const esc = (s) =>
    String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

  function toSlashPath(raw) {
    const s = String(raw || "").trim().replace(/\\/g, "/");
    if (!s || s === "/" || s === "~" || /^[A-Za-z]:\/$/.test(s)) return s;
    return s.replace(/\/+$/, "");
  }

  function normalizeProjectPath(rawPath, options = {}) {
    const s = toSlashPath(rawPath);
    if (!s) return "";
    const home = toSlashPath(options.homeDir || "");
    if (home && s === home) return "~";
    if (home && s.startsWith(`${home}/`)) return `~/${s.slice(home.length + 1)}`;
    return s;
  }

  function extractLabel(projectId) {
    const s = toSlashPath(projectId);
    if (!s || s === "~" || s === "/") return s;
    const base = s.slice(s.lastIndexOf("/") + 1);
    return base.endsWith(".git") && base.length > 4 ? base.slice(0, -4) : base || s;
  }

  function resolveKnownRepo(wtSegment, options = {}) {
    const sorted = (Array.isArray(options.knownProjectIds) ? options.knownProjectIds : [])
      .filter(Boolean)
      .map((id) => normalizeProjectPath(id, options))
      .sort((a, b) => extractLabel(b).length - extractLabel(a).length);
    for (const id of sorted) {
      const label = extractLabel(id);
      if (label && (wtSegment === label || wtSegment.startsWith(`${label}-`))) return id;
    }
    return "";
  }

  function stripWorktreeSuffix(segment) {
    const s = String(segment || "").trim();
    return s ? s.replace(MANAGED_WT_SUFFIX_RE, "") || s : "";
  }

  function inferProjectFromPath(rawPath, options = {}) {
    const normalized = normalizeProjectPath(rawPath, options);
    if (!normalized) return { rawPath: "", projectId: "", projectLabel: "", isWorktree: false };

    const gitWt = GIT_WORKTREE_RE.exec(normalized);
    if (gitWt?.[1]) {
      const projectId = toSlashPath(gitWt[1]);
      return { rawPath: normalized, projectId, projectLabel: extractLabel(projectId), isWorktree: true };
    }
    const stateWt = STATE_WORKTREE_RE.exec(normalized);
    if (stateWt?.[1] && stateWt?.[2]) {
      const hostRoot = toSlashPath(stateWt[1]);
      const wtSegment = stateWt[2];
      const known = resolveKnownRepo(wtSegment, options);
      if (known) return { rawPath: normalized, projectId: known, projectLabel: extractLabel(known), isWorktree: true };
      const repoName = stripWorktreeSuffix(wtSegment);
      const parentIdx = hostRoot.lastIndexOf("/");
      const parentDir = parentIdx > 0 ? hostRoot.slice(0, parentIdx) : hostRoot === "~" ? "~" : "";
      const projectId = repoName === extractLabel(hostRoot) ? hostRoot : parentDir ? `${parentDir}/${repoName}` : repoName;
      return { rawPath: normalized, projectId, projectLabel: extractLabel(projectId), isWorktree: true };
    }
    return { rawPath: normalized, projectId: normalized, projectLabel: extractLabel(normalized), isWorktree: false };
  }

  function resolveChatProject(chat, options = {}) {
    if (!chat || typeof chat !== "object") return { rawPath: "", projectId: "", projectLabel: "", isWorktree: false };
    const raw = toSlashPath(chat.defaultCwd || chat.cwd || chat.worktreePath || "");
    if (chat.projectId) {
      const projectId = normalizeProjectPath(chat.projectId, options);
      return { rawPath: raw, projectId, projectLabel: String(chat.projectLabel || extractLabel(projectId)), isWorktree: Boolean(chat.isWorktree) };
    }
    if (chat.repoRoot) {
      const projectId = normalizeProjectPath(chat.repoRoot, options);
      return { rawPath: raw, projectId, projectLabel: String(chat.projectLabel || extractLabel(projectId)), isWorktree: Boolean(chat.isWorktree || (raw && raw !== toSlashPath(chat.repoRoot))) };
    }
    return inferProjectFromPath(raw, options);
  }

  function groupChatsByProject(chats, options = {}) {
    const list = Array.isArray(chats) ? chats : [];
    const includeArchived = Boolean(options.includeArchived);
    const activeChatId = String(options.activeChatId || "");
    const knownProjectIds = [...(Array.isArray(options.knownProjectIds) ? options.knownProjectIds : [])];
    for (const chat of list) {
      const p = toSlashPath(chat?.defaultCwd || chat?.cwd || "");
      if (p && !STATE_WORKTREE_RE.test(p) && !GIT_WORKTREE_RE.test(p)) {
        const id = normalizeProjectPath(chat.projectId || chat.repoRoot || p, options);
        if (id && !knownProjectIds.includes(id)) knownProjectIds.push(id);
      }
    }
    const resolveOpts = { ...options, knownProjectIds };
    const groupMap = new Map();
    const ungrouped = [];
    let totalChats = 0;

    for (const chat of list) {
      if (!chat || typeof chat !== "object") continue;
      if (!includeArchived && chat.status === "archived" && chat.id !== activeChatId) continue;
      totalChats += 1;
      const info = resolveChatProject(chat, resolveOpts);
      if (!info.projectId) { ungrouped.push(chat); continue; }
      let g = groupMap.get(info.projectId);
      if (!g) {
        g = { projectId: info.projectId, projectLabel: info.projectLabel, chats: [], count: 0, activeCount: 0, busyCount: 0, unreadCount: 0, pendingCount: 0, updatedAt: 0, hasWorktree: false };
        groupMap.set(info.projectId, g);
      }
      g.chats.push(chat);
      g.count += 1;
      if (chat.status !== "archived") g.activeCount += 1;
      if (chat.busy) g.busyCount += 1;
      if (chat.id !== activeChatId && Number(chat.unreadCount) > 0) g.unreadCount += Number(chat.unreadCount);
      if (Number(chat.pendingCount || chat.pendingQuestionCount) > 0) g.pendingCount += Number(chat.pendingCount || chat.pendingQuestionCount);
      if (info.isWorktree) g.hasWorktree = true;
      const ts = Number(chat.updatedAt || chat.createdAt || 0);
      if (Number.isFinite(ts) && ts > g.updatedAt) g.updatedAt = ts;
    }
    const groups = [...groupMap.values()].sort((a, b) => b.updatedAt - a.updatedAt || a.projectLabel.localeCompare(b.projectLabel));
    return { groups, ungrouped, totalChats, projectCount: groups.length };
  }

  function filterChatsByProject(chats, projectId, options = {}) {
    const list = Array.isArray(chats) ? chats : [];
    const target = String(projectId || "all").trim();
    if (!target || target === "all") return list;
    if (target === "__ungrouped__") return list.filter((c) => !resolveChatProject(c, options).projectId);
    const norm = normalizeProjectPath(target, options);
    return list.filter((c) => resolveChatProject(c, options).projectId === norm);
  }

  function getGroupMode(storage) {
    const store = storage || (typeof localStorage !== "undefined" ? localStorage : null);
    try { return store?.getItem?.(MODE_STORAGE_KEY) === "project" ? "project" : "flat"; } catch { return "flat"; }
  }

  function setGroupMode(mode, storage) {
    const next = mode === "project" ? "project" : "flat";
    const store = storage || (typeof localStorage !== "undefined" ? localStorage : null);
    try { store?.setItem?.(MODE_STORAGE_KEY, next); } catch { /* ignore */ }
    return next;
  }

  function renderGroupModeToggleHtml(mode, options = {}) {
    const active = mode === "project" ? "project" : "flat";
    const cls = options.className ? ` ${esc(options.className)}` : "";
    return `<button type="button" class="pg-mode-toggle${cls}" data-project-group-toggle="${active === "project" ? "flat" : "project"}" aria-pressed="${active === "project"}" title="${active === "project" ? "切换为平铺列表" : "按主仓库项目归组"}">${active === "project" ? "按项目" : "平铺"}</button>`;
  }

  function renderProjectFilterOptionsHtml(groups, selectedProjectId = "all") {
    const sel = String(selectedProjectId || "all");
    const opts = [`<option value="all"${sel === "all" ? " selected" : ""}>全部项目</option>`];
    for (const g of Array.isArray(groups) ? groups : []) {
      if (!g?.projectId) continue;
      opts.push(`<option value="${esc(g.projectId)}"${g.projectId === sel ? " selected" : ""}>${esc(g.projectLabel || g.projectId)} (${Number(g.count) || 0})</option>`);
    }
    return opts.join("");
  }

  function sliceGroupChats(chats, groupKey, expandedMap, limit = DEFAULT_GROUP_CHAT_LIMIT) {
    const list = Array.isArray(chats) ? chats : [];
    const cap = Math.max(1, Number(limit) || DEFAULT_GROUP_CHAT_LIMIT);
    const hasOverflow = list.length > cap;
    const isExpanded = Boolean(hasOverflow && expandedMap?.[groupKey]);
    return { visibleChats: hasOverflow && !isExpanded ? list.slice(0, cap) : list, hasOverflow, isExpanded, hiddenCount: hasOverflow ? Math.max(0, list.length - cap) : 0, limit: cap };
  }

  function toggleExpandedKey(expandedMap, groupKey) {
    const next = expandedMap && typeof expandedMap === "object" ? expandedMap : {};
    if (!groupKey) return next;
    if (next[groupKey]) delete next[groupKey];
    else next[groupKey] = true;
    return next;
  }

  const getGroupMoreMeta = (slice) => {
    const cap = Math.max(1, Number(slice?.limit) || DEFAULT_GROUP_CHAT_LIMIT);
    return { label: slice.isExpanded ? "收起" : "展开", expanded: slice.isExpanded ? "true" : "false", title: slice.isExpanded ? `收起至前 ${cap} 个对话` : `展开其余 ${slice.hiddenCount} 个对话` };
  };

  function renderGroupMoreHtml(kind, groupKey, slice, escFn = esc) {
    if (!slice?.hasOverflow) return "";
    const attr = kind === "project" ? "data-toggle-project-more" : "data-toggle-ws-more";
    const meta = getGroupMoreMeta(slice);
    return `<div class="ws-list-more"><button type="button" class="ws-list-more-btn" ${attr}="${escFn(groupKey)}" aria-expanded="${meta.expanded}" title="${escFn(meta.title)}">${meta.label}</button></div>`;
  }

  function syncGroupMoreEl(groupEl, listEl, kind, groupKey, slice, mods, parseEl) {
    if (!groupEl || !listEl) return;
    const moreEl = groupEl.querySelector(":scope > .ws-list-more");
    if (!slice?.hasOverflow) { moreEl?.remove(); return; }
    const attr = kind === "project" ? "data-toggle-project-more" : "data-toggle-ws-more";
    const meta = getGroupMoreMeta(slice);
    const btn = moreEl?.querySelector(`[${attr}]`);
    if (btn && mods?.setAttrIfChanged && mods?.setTextIfChanged) {
      mods.setAttrIfChanged(btn, attr, groupKey);
      mods.setAttrIfChanged(btn, "aria-expanded", meta.expanded);
      mods.setAttrIfChanged(btn, "title", meta.title);
      mods.setTextIfChanged(btn, meta.label);
      return;
    }
    moreEl?.remove();
    const nextEl = parseEl?.(renderGroupMoreHtml(kind, groupKey, slice));
    if (!nextEl) return;
    if (listEl.nextSibling && typeof groupEl.insertBefore === "function") groupEl.insertBefore(nextEl, listEl.nextSibling);
    else groupEl.appendChild(nextEl);
  }

  const publicApi = {
    MODE_STORAGE_KEY,
    DEFAULT_GROUP_CHAT_LIMIT,
    sliceGroupChats,
    toggleExpandedKey,
    renderGroupMoreHtml,
    syncGroupMoreEl,
    normalizeProjectPath,
    extractLabel,
    stripWorktreeSuffix,
    inferProjectFromPath,
    resolveChatProject,
    groupChatsByProject,
    filterChatsByProject,
    getGroupMode,
    setGroupMode,
    renderGroupModeToggleHtml,
    renderProjectFilterOptionsHtml,
  };
  if (typeof window !== "undefined") window.WorkbenchProjectGrouping = publicApi;
  if (typeof globalThis !== "undefined") globalThis.WorkbenchProjectGrouping = publicApi;
})();
