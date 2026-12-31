/* ==========================================================================
   Agent Workbench — Permission Approval Interactive Dock Component
   Flat, borderless aesthetic unified with AskUserQuestion Dock.
   Zero-dependency Vanilla JS IIFE exposed on window.WorkbenchPermissionDock.
   ========================================================================== */

(function () {
  "use strict";

  const SVG = {
    chevronDown:
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>',
    chevronLeft:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>',
    chevronRight:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>',
  };

  const RISK_META = {
    critical: { label: "严重高危", cls: "risk-critical" },
    high: { label: "高危操作", cls: "risk-high" },
    medium: { label: "需确认", cls: "risk-medium" },
    low: { label: "需授权", cls: "risk-low" },
  };

  const CATEGORY_LABELS = {
    workspace_command: "执行命令",
    command: "执行命令",
    workspace_write: "写入文件",
    mcp_tool: "MCP 工具",
    cli_permission: "工具权限",
    high_risk: "高危操作",
    rm_recursive: "递归删除",
    git_force_push: "Git 强推",
    git_hard_reset: "Git 破坏性重置",
    privilege_escalation: "提权 / 权限变更",
    remote_code_exec: "远程脚本执行",
    destructive_system: "高危系统操作",
    dangerous_network: "网络外发 / 远端",
    outside_workspace: "工作区外路径",
    readonly_blocked: "只读保护",
  };

  const MAX_INLINE_RULE_HINT_LEN = 48;

  // Persistent UI state across SSE refreshes
  const stateByChatId = new Map(); // chatId -> { activeReqId, collapsed, busyByReqId: Map, errorByReqId: Map }
  const hostRecords = new Map(); // hostEl -> HostRecord

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function normalizePendingRequest(raw, fallbackChatId) {
    if (!raw || typeof raw !== "object") return null;
    const id = String(raw.id ?? raw.reqId ?? "").trim();
    if (!id) return null;
    const status = String(raw.status ?? "pending").trim().toLowerCase();
    if (status && status !== "pending") return null;

    const riskRaw = String(raw.riskLevel ?? "high").trim().toLowerCase();
    const riskLevel = RISK_META[riskRaw] ? riskRaw : "high";
    const isRoutineRisk = riskLevel === "low" || riskLevel === "medium";
    const category = String(raw.category ?? (isRoutineRisk ? "cli_permission" : "high_risk")).trim();
    const provider = String(raw.provider ?? "").trim();
    const toolName = String(raw.toolName ?? "").trim();
    const command = String(raw.command ?? "").trim();
    const targetPath = String(raw.targetPath ?? "").trim();
    const defaultReason = isRoutineRisk ? "当前操作需要人工授权确认" : "高危操作需要人工确认";
    const summary =
      String(raw.summary ?? "").trim() ||
      command ||
      (targetPath ? `${toolName || "file"}: ${targetPath}` : toolName || "敏感操作");

    return {
      id,
      chatId: String(raw.chatId ?? fallbackChatId ?? "").trim(),
      memberId: String(raw.memberId ?? "").trim(),
      memberLabel: String(raw.memberLabel ?? "").trim() || "助手",
      memberRole: String(raw.memberRole ?? "").trim() || "dev",
      mode: String(raw.mode ?? "safe_auto").trim(),
      provider,
      toolName,
      command,
      targetPath,
      cwd: String(raw.cwd ?? "").trim(),
      riskLevel,
      category,
      reason: String(raw.reason ?? defaultReason).trim(),
      summary,
      suggestedRule: raw.suggestedRule && typeof raw.suggestedRule === "object" ? { ...raw.suggestedRule } : null,
      createdAt: Number(raw.createdAt || 0) || 0,
    };
  }

  function normalizePathForCompare(p) {
    const raw = String(p || "").trim();
    return raw ? raw.replace(/\\/g, "/").replace(/\/+$/, "") || "/" : "";
  }

  function isCwdInTargetPath(cwd, targetPath) {
    const c = normalizePathForCompare(cwd);
    const t = normalizePathForCompare(targetPath);
    return Boolean(c && t && (c === "/" ? t === "/" : t === c || t.startsWith(`${c}/`)));
  }

  function formatCompactCwd(cwd) {
    const norm = normalizePathForCompare(cwd);
    if (!norm || norm === "/") return norm;
    const parts = norm.split("/").filter(Boolean);
    return parts.length >= 2 ? parts.slice(-2).join("/") : parts[0] || "/";
  }

  function ruleSig(rule) {
    if (!rule || typeof rule !== "object") return "";
    try { return JSON.stringify(rule); } catch { return String(rule.label || ""); }
  }

  function getPendingRequests(chat, memberId = "") {
    const filterMid = String(memberId || "").trim();
    const rawList = Array.isArray(chat?.pendingPermissions)
      ? chat.pendingPermissions
      : Array.isArray(chat?.pendingApprovals)
        ? chat.pendingApprovals
        : [];
    const out = [];
    for (let i = 0; i < rawList.length; i++) {
      const norm = normalizePendingRequest(rawList[i], chat?.id);
      if (norm && (!filterMid || norm.memberId === filterMid)) out.push(norm);
    }
    return out;
  }

  function getPendingCount(chat, memberId = "") {
    if (Array.isArray(chat?.pendingPermissions) || Array.isArray(chat?.pendingApprovals)) {
      return getPendingRequests(chat, memberId).length;
    }
    const n = Number(chat?.pendingPermissionCount || 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  function ensureChatState(scopeKey, pendingList) {
    const cid = String(scopeKey || "__default__");
    let st = stateByChatId.get(cid);
    if (!st) {
      st = {
        activeReqId: "",
        collapsed: false,
        hasAnimated: false,
        busyByReqId: new Map(),
        errorByReqId: new Map(),
      };
      stateByChatId.set(cid, st);
    }
    const liveIds = new Set(pendingList.map((r) => r.id));
    for (const rid of [...st.busyByReqId.keys()]) {
      if (!liveIds.has(rid)) st.busyByReqId.delete(rid);
    }
    for (const rid of [...st.errorByReqId.keys()]) {
      if (!liveIds.has(rid)) st.errorByReqId.delete(rid);
    }
    if (!st.activeReqId || !liveIds.has(st.activeReqId)) {
      st.activeReqId = pendingList[0]?.id || "";
    }
    return st;
  }

  function computeSignature(chatId, list, memberId = "") {
    if (!list.length) return "";
    const mid = String(memberId || "").trim();
    return `${String(chatId || "")}${mid ? `::${mid}` : ""}::${list
      .map((r) => `${r.id}|${r.memberLabel}|${r.provider}|${r.riskLevel}|${r.category}|${r.toolName}|${r.cwd}|${r.targetPath}|${r.command}|${r.summary}|${r.reason}|${ruleSig(r.suggestedRule)}`)
      .join("||")}`;
  }

  function defaultApiFetch(url, opts = {}) {
    return fetch(url, {
      ...opts,
      headers: {
        "Content-Type": "application/json",
        ...(opts.headers || {}),
      },
    }).then(async (res) => {
      const text = await res.text();
      let data = {};
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = { error: text };
      }
      if (!res.ok) {
        throw new Error(data?.error || data?.message || `HTTP ${res.status}`);
      }
      return data;
    });
  }

  function renderDockHtml(record) {
    const { pendingList, chatState } = record;
    const activeIdx = Math.max(
      0,
      pendingList.findIndex((r) => r.id === chatState.activeReqId),
    );
    const req = pendingList[activeIdx] || pendingList[0];
    if (!req) return "";

    const total = pendingList.length;
    const riskInfo = RISK_META[req.riskLevel] || RISK_META.high;
    const fallbackCatLabel = req.riskLevel === "low" || req.riskLevel === "medium" ? "工具权限" : "高危操作";
    const catLabel = CATEGORY_LABELS[req.category] || req.category || fallbackCatLabel;
    const busyDecision = chatState.busyByReqId.get(req.id) || "";
    const isBusy = Boolean(busyDecision);
    const errMsg = chatState.errorByReqId.get(req.id) || "";
    const animateCls = !chatState.hasAnimated ? " perm-animate-in" : "";
    const sessionRuleLabel = String(req.suggestedRule?.label ?? "").trim();
    const showRuleHint = Boolean(sessionRuleLabel && sessionRuleLabel.length <= MAX_INLINE_RULE_HINT_LEN);

    if (chatState.collapsed) {
      return `
        <div class="perm-collapsed-bar" data-perm-req-id="${escapeHtml(req.id)}">
          <button type="button" class="perm-collapsed-main" data-perm-action="expand" aria-label="展开权限审批">
            <span class="perm-collapsed-dot ${riskInfo.cls}" aria-hidden="true"></span>
            <span class="perm-collapsed-title">权限确认 · ${escapeHtml(riskInfo.label)} · @${escapeHtml(req.memberLabel)} · ${escapeHtml(req.summary)}</span>
            ${total > 1 ? `<span class="perm-collapsed-meta">${activeIdx + 1}/${total}</span>` : ""}
            <span class="perm-collapsed-expand">展开</span>
          </button>
        </div>`;
    }

    const queuePagerHtml =
      total > 1
        ? `
          <span class="perm-queue-pager" aria-label="审批队列">
            <button type="button" class="perm-mini-nav" data-perm-action="prev" ${activeIdx <= 0 || isBusy ? "disabled" : ""} title="上一条">${SVG.chevronLeft}</button>
            <span class="perm-queue-count">${activeIdx + 1}/${total}</span>
            <button type="button" class="perm-mini-nav" data-perm-action="next" ${activeIdx >= total - 1 || isBusy ? "disabled" : ""} title="下一条">${SVG.chevronRight}</button>
          </span>`
        : "";

    const detailLine = req.command
      ? `<code class="perm-code-text">${escapeHtml(req.command)}</code>`
      : `<code class="perm-code-text">${escapeHtml(req.targetPath || req.summary)}</code>`;

    const metaParts = [];
    if (req.provider && req.provider.toLowerCase() !== req.toolName.toLowerCase()) {
      metaParts.push(`<span class="perm-provider-tag">${escapeHtml(req.provider)}</span>`);
    }
    if (req.toolName) metaParts.push(`<span class="perm-tool-tag">${escapeHtml(req.toolName)}</span>`);
    if (req.cwd && !isCwdInTargetPath(req.cwd, req.targetPath)) {
      const compactCwd = formatCompactCwd(req.cwd);
      if (compactCwd) {
        metaParts.push(`<span class="perm-cwd-tag" title="${escapeHtml(req.cwd)}">${escapeHtml(compactCwd)}</span>`);
      }
    }
    if (req.targetPath && req.command) {
      metaParts.push(`<span class="perm-path-tag" title="${escapeHtml(req.targetPath)}">${escapeHtml(req.targetPath)}</span>`);
    }

    return `
      <div class="perm-card${animateCls}${isBusy ? " is-busy" : ""}" data-perm-req-id="${escapeHtml(req.id)}" role="region" aria-label="权限确认">
        <div class="perm-top">
          <div class="perm-heading">
            <span class="perm-title">权限确认 · ${escapeHtml(catLabel)}</span>
            <span class="perm-risk-label ${riskInfo.cls}">${escapeHtml(riskInfo.label)}</span>
            <span class="perm-member-tag">@${escapeHtml(req.memberLabel)}</span>
          </div>
          <div class="perm-top-actions">
            ${queuePagerHtml}
            <button type="button" class="perm-icon-btn" data-perm-action="collapse" ${isBusy ? "disabled" : ""} title="收起" aria-label="收起权限确认">${SVG.chevronDown}</button>
          </div>
        </div>

        <div class="perm-body">
          ${req.reason ? `<div class="perm-reason">${escapeHtml(req.reason)}</div>` : ""}
          <div class="perm-detail-box">
            ${metaParts.length ? `<div class="perm-detail-meta">${metaParts.join('<span class="perm-meta-sep" aria-hidden="true">·</span>')}</div>` : ""}
            <div class="perm-detail-code">${detailLine}</div>
          </div>
        </div>

        ${errMsg ? `<div class="perm-error-bar" role="alert">${escapeHtml(errMsg)}</div>` : ""}

        <div class="perm-footer${showRuleHint ? " has-rule-hint" : ""}">
          <button type="button" class="perm-btn perm-btn-deny" data-perm-action="decide" data-perm-decision="deny" ${isBusy ? "disabled" : ""}>${busyDecision === "deny" ? "处理中…" : "拒绝"}</button>
          <button type="button" class="perm-btn perm-btn-session" data-perm-action="decide" data-perm-decision="allow_session" ${sessionRuleLabel ? `title="${escapeHtml(sessionRuleLabel)}"` : ""} ${isBusy ? "disabled" : ""}>${busyDecision === "allow_session" ? "处理中…" : "本会话允许同类"}</button>
          <button type="button" class="perm-btn perm-btn-primary" data-perm-action="decide" data-perm-decision="allow_once" ${isBusy ? "disabled" : ""}>${busyDecision === "allow_once" ? "处理中…" : "仅本次允许"}</button>
        </div>
        ${showRuleHint ? `<div class="perm-rule-hint" title="${escapeHtml(sessionRuleLabel)}">${escapeHtml(sessionRuleLabel)}</div>` : ""}
      </div>`;
  }

  function paintHost(record) {
    const { host, chatState } = record;
    host.classList.remove("hidden");
    host.classList.toggle("is-collapsed", Boolean(chatState.collapsed));
    host.innerHTML = renderDockHtml(record);
    chatState.hasAnimated = true;
  }

  async function submitDecision(record, decision) {
    const { chatId, pendingList, chatState, deps } = record;
    const req = pendingList.find((r) => r.id === chatState.activeReqId) || pendingList[0];
    if (!req || chatState.busyByReqId.get(req.id)) return;

    const targetChatId = req.chatId || chatId;
    if (!targetChatId) return;

    chatState.busyByReqId.set(req.id, decision);
    chatState.errorByReqId.delete(req.id);
    paintHost(record);

    const apiFetch = typeof deps?.apiFetch === "function" ? deps.apiFetch : defaultApiFetch;
    const url = `/api/chats/${encodeURIComponent(targetChatId)}/permissions/${encodeURIComponent(req.id)}/decide`;
    const body = {
      decision,
      ...(decision === "allow_session" ? { rememberRule: req.suggestedRule || true } : {}),
    };

    try {
      const response = await apiFetch(url, {
        method: "POST",
        body: JSON.stringify(body),
      });
      chatState.busyByReqId.delete(req.id);
      chatState.errorByReqId.delete(req.id);
      record.pendingList = record.pendingList.filter((item) => item.id !== req.id);
      if (record.pendingList.length === 0) {
        record.sig = "";
        if (record.host.dataset) record.host.dataset.permSig = "";
        record.host.classList.add("hidden");
        record.host.innerHTML = "";
        hostRecords.delete(record.host);
      } else {
        chatState.activeReqId = record.pendingList[0].id;
        record.sig = computeSignature(targetChatId, record.pendingList, record.memberId);
        if (record.host.dataset) record.host.dataset.permSig = record.sig;
        paintHost(record);
      }
      if (typeof deps?.onDecided === "function") {
        deps.onDecided({ chatId: targetChatId, reqId: req.id, decision, request: req, response });
      }
      if (typeof deps?.refreshChat === "function") {
        void deps.refreshChat(targetChatId);
      }
    } catch (err) {
      chatState.busyByReqId.delete(req.id);
      chatState.errorByReqId.set(req.id, err?.message || "审批提交失败，请重试");
      paintHost(record);
    }
  }

  function bindHostEvents(host) {
    if (!host || host._workbenchPermBound) return;
    host._workbenchPermBound = true;
    host.addEventListener("click", (ev) => {
      const target = ev.target && typeof ev.target.closest === "function"
        ? ev.target.closest("[data-perm-action]")
        : null;
      if (!target || !host.contains(target)) return;
      const record = hostRecords.get(host);
      if (!record) return;

      const action = target.getAttribute("data-perm-action");
      if (action === "collapse") {
        record.chatState.collapsed = true;
        paintHost(record);
        return;
      }
      if (action === "expand") {
        record.chatState.collapsed = false;
        paintHost(record);
        return;
      }
      if (action === "prev" || action === "next") {
        const idx = Math.max(
          0,
          record.pendingList.findIndex((r) => r.id === record.chatState.activeReqId),
        );
        const nextIdx = action === "prev" ? Math.max(0, idx - 1) : Math.min(record.pendingList.length - 1, idx + 1);
        record.chatState.activeReqId = record.pendingList[nextIdx]?.id || record.chatState.activeReqId;
        paintHost(record);
        return;
      }
      if (action === "decide") {
        const decision = target.getAttribute("data-perm-decision");
        if (decision) {
          void submitDecision(record, decision);
        }
      }
    });
  }

  function resolveHostElement(hostEl) {
    if (!hostEl) return null;
    if (typeof hostEl.matches === "function" && hostEl.matches("[data-permission-dock-host]")) {
      return hostEl;
    }
    if (typeof hostEl.querySelector === "function") {
      const nested = hostEl.querySelector("[data-permission-dock-host]");
      if (nested) return nested;
    }
    return hostEl;
  }

  function renderInto(hostEl, chat, deps = {}) {
    const host = resolveHostElement(hostEl);
    if (!host) return false;

    const chatId = String(chat?.id || "").trim();
    const memberId = String(deps?.memberId || "").trim();
    const scopeKey = memberId ? `${chatId}::${memberId}` : chatId;
    const pendingList = getPendingRequests(chat, memberId);

    if (!pendingList.length) {
      hostRecords.delete(host);
      if (host.classList && !host.classList.contains("hidden")) host.classList.add("hidden");
      host.classList?.remove("is-collapsed");
      if (host.innerHTML) host.innerHTML = "";
      if (host.dataset) host.dataset.permSig = "";
      return false;
    }

    bindHostEvents(host);
    const chatState = ensureChatState(scopeKey, pendingList);
    const nextSig = computeSignature(chatId, pendingList, memberId);
    const prevRecord = hostRecords.get(host);
    const wasHidden = Boolean(host.classList?.contains("hidden")) || !host.innerHTML;

    const record = prevRecord || { host, chatId, memberId, scopeKey, pendingList, chatState, sig: "", deps };
    record.chatId = chatId;
    record.memberId = memberId;
    record.scopeKey = scopeKey;
    record.pendingList = pendingList;
    record.chatState = chatState;
    record.deps = deps || record.deps || {};
    hostRecords.set(host, record);

    if (!wasHidden && record.sig === nextSig && host.dataset?.permSig === nextSig) {
      return false;
    }

    record.sig = nextSig;
    if (host.dataset) host.dataset.permSig = nextSig;
    paintHost(record);
    return true;
  }

  function clearChatState(chatId) {
    const cid = String(chatId || "").trim();
    if (cid) stateByChatId.delete(cid);
  }

  window.WorkbenchPermissionDock = {
    renderInto,
    syncHost: renderInto,
    getPendingCount,
    clearChatState,
    _internal: {
      normalizePendingRequest,
      getPendingRequests,
      computeSignature,
      stateByChatId,
      hostRecords,
    },
  };
})();
