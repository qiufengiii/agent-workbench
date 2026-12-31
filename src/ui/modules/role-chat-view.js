/* Agent Workbench — Single-Role Flat Chat & Unified T3 Composer View */
(function () {
  "use strict";

  const roleReplyTo = new Map(); // draftKey -> { id, author, senderRole, senderMemberId, snippet }
  const roleSelectedMentions = new Map(); // draftKey -> Map<label, { memberId, role, label }>
  const sendingDraftKeys = new Set();
  const compactingRoleKeys = new Set(), hydratedTurnKeys = new Set(); // `${chatId}:${memberId}`
  const mountedByStage = new WeakMap(); // stageEl -> MountedController

  const getRoleDraftKey = (chatId, memberId) => `chat:${chatId}:member:${memberId}`;
  const isMrGateway = (m) => Boolean(m && m.role === "mr_review" && m.engine === "mr_gateway");
  const isMemberBusy = (m) => Boolean(m && !isMrGateway(m) && (m.runtime?.busy || m.runtime?.inTurn));
  const isMemberBusyOrQueued = (m) => Boolean(m && !isMrGateway(m) && (isMemberBusy(m) || (m.runtime?.pendingCount || 0) > 0));
  const escCss = (s) => (typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(s) : String(s || "").replace(/["\\]/g, "\\$&"));
  const getMember = (chat, memberId) => (chat?.members || []).find((m) => m && m.id === memberId) || null;
  const getChat = (B, chatId) => B?.state?.chats?.find((c) => c && c.id === chatId) || null;
  const hasMentionText = (text, label) => {
    const clean = String(label || "").trim();
    if (!clean) return false;
    const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`@${escaped}(?=$|[\\s,，。：:、!?！？;)）\\]])`, "i").test(String(text || ""));
  };
  const hasPosUsage = (u) => Boolean(u && typeof u === "object" && Number(u.totalTokens || u.inputTokens || u.contextTokens || 0) > 0);

  function getTargetSettings(B, member) {
    if (typeof B?.getTargetComposerSettings === "function") return B.getTargetComposerSettings(member);
    const prov = B?.normalizeCliProviderId ? B.normalizeCliProviderId(member?.provider || "agy") : member?.provider || "agy";
    const defM = prov === "agy" ? B?.state?.config?.agent?.model || B?.getProviderDefaultModel?.("agy") || "" : B?.getProviderDefaultModel?.(prov) || "";
    const model = member?.effectiveModel || member?.model || defM;
    const effort = member?.effort || (prov !== "agy" ? B?.getProviderDefaultEffort?.(prov, model) || "" : "");
    return { provider: prov, model, effort, mode: B?.MODE_META?.[member?.mode] ? member.mode : "auto" };
  }

  function extractMemberUsageSnapshot(chat, member, B) {
    if (!member || isMrGateway(member)) return null;
    const resolveWin = (modelName, rawMax) => {
      const explicit = Number(rawMax || 0);
      if (explicit > 0) return explicit;
      const meta = typeof B?.describeActiveModel === "function" ? B.describeActiveModel(modelName, member.effort || "", member.provider || "agy") : null;
      if (Number(meta?.contextWindowMax || 0) > 0) return Number(meta.contextWindowMax);
      return /gemini|orchestrator/i.test(modelName) ? 1_000_000 : /gpt|codex|^o[134]\b/i.test(modelName) ? 272_000 : 200_000;
    };
    let picked = hasPosUsage(member.runtime?.usage) ? member.runtime.usage : hasPosUsage(member.lastUsage) ? member.lastUsage : hasPosUsage(member.usage) ? member.usage : null;
    if (!picked) {
      const tl = Array.isArray(chat?.timeline) ? chat.timeline : [];
      for (let i = tl.length - 1; i >= 0; i--) {
        const item = tl[i], evType = item?.meta?.eventType;
        if ((evType === "context_compacted" || evType === "member_context_reset") && (!item.meta?.memberId || item.meta.memberId === member.id)) break;
        if (item?.kind === "member" && item.sender?.memberId === member.id && hasPosUsage(item?.meta?.usage || item?.usage)) { picked = item.meta?.usage || item.usage; break; }
      }
    }
    const model = picked?.model || member.effectiveModel || member.model || B?.state?.config?.agent?.model || "";
    return picked ? { ...picked, contextWindowMax: resolveWin(model, picked.contextWindowMax), model } : { inputTokens: 0, outputTokens: 0, cachedTokens: 0, thinkingTokens: 0, totalTokens: 0, contextTokens: 0, contextWindowMax: resolveWin(model, 0), contextUsagePct: 0, durationMs: 0, model };
  }

  function resolveMemberCompactingState(chat, member) {
    if (!chat?.id || !member?.id) return { compacting: false, mode: "" };
    const compacting = compactingRoleKeys.has(`${chat.id}:${member.id}`) || Boolean(member.runtime?.compacting);
    const rawMode = String(member.runtime?.compactingMode || "").trim().toLowerCase();
    return { compacting, mode: compacting ? (rawMode === "auto" ? "auto" : "manual") : "" };
  }

  function renderReplyBarHtml(replyTo, B) {
    if (!replyTo) return "";
    return `<div class="gc-reply-bar" data-reply-bar><div class="gc-reply-bar-left"><span class="gc-reply-bar-icon">${B.SVG?.reply || ""}</span><span class="gc-reply-bar-who">回复 ${B.esc(replyTo.author || "消息")}</span><span class="gc-reply-bar-snippet" title="${B.esc(replyTo.snippet || "")}">${B.esc(replyTo.snippet || "")}</span></div><button type="button" class="icon-btn gc-reply-close" data-cancel-reply title="取消引用 (Esc)" aria-label="取消引用">${B.SVG?.close || "×"}</button></div>`;
  }

  function buildSubfooterHtml(chat, member, B) {
    if (isMrGateway(member)) return "";
    const esc = B.esc;
    const permOpts = Array.isArray(B?.PERMISSION_MODE_OPTIONS) ? B.PERMISSION_MODE_OPTIONS : [];
    const activePerm = typeof B?.resolveChatPermissionMode === "function" ? B.resolveChatPermissionMode(chat) : chat?.permissionMode || "safe_auto";
    const permHtml = permOpts.length
      ? `<div class="gc-perm-switch" role="group" aria-label="权限治理模式"><span class="gc-perm-switch-icon" aria-hidden="true">${B.SVG?.shield || ""}</span>${permOpts.map((o) => `<button type="button" class="gc-perm-seg${activePerm === o.value ? " active" : ""} is-${esc(o.value)}" data-set-perm-mode="${esc(o.value)}" title="${esc(o.title || o.label)}" aria-pressed="${activePerm === o.value ? "true" : "false"}">${esc(o.label)}</button>`).join("")}</div>`
      : "";
    return `<div class="gc-governance-bar">${permHtml}<div class="gc-ctx-meter-host" data-context-meter-host></div></div>`;
  }

  function computeLiveSig(chat, m, B) {
    const rt = m.runtime || {}, wl = Array.isArray(rt.liveWorkLog) ? rt.liveWorkLog : [];
    const isGroupOpen = B?.state?.workGroupState?.get?.(`live:chat:${chat.id}:${m.id}`) ? 1 : 0;
    const stepsOpen = !B?.state?.liveStepsCollapsed?.has?.(`${chat.id}:${m.id}`) ? 1 : 0;
    const qPopOpen = B?.state?.openQueuePopover?.chatId === chat.id && B?.state?.openQueuePopover?.memberId === m.id ? 1 : 0;
    const diffSig = rt.diffStats ? `${rt.diffStats.added || 0}/${rt.diffStats.removed || 0}` : "";
    const hasLiveThinking = String(rt.liveThinkingText || "").trim() ? 1 : 0;
    const streamSig = `${rt.liveStreamingText ? rt.liveStreamSeq || 0 : 0}:${String(rt.liveStreamingText || "").length}:${hasLiveThinking}`;
    const progSig = B?.computeMemberProgressSig ? B.computeMemberProgressSig(m) : "";
    const wlSig = B?.computeLiveWorkLogSig ? B.computeLiveWorkLogSig(wl, rt.lastActivity) : `${wl.length}:${rt.lastActivity || ""}`;
    const pendingSig = B?.computePendingJobsSig ? B.computePendingJobsSig(rt) : String(rt.pendingCount || 0);
    return `flat|${m.label}|${m.currentTask || ""}|${rt.startedAt || 0}|${pendingSig}|${qPopOpen}|${rt.lastActivity || ""}|${diffSig}|${streamSig}|${isGroupOpen}|${stepsOpen}|${progSig}|${wlSig}`;
  }

  function clearRoleDraft(draftKey, mountEl, ctrl, B, { clearAttachments = false, clearContexts = false, clearReplyTo = false } = {}) {
    ctrl?.t3Ctrl?.cancelVoiceRefine?.(); ctrl?.t3Ctrl?.stopVoice?.({ triggerRefine: false, cancelRefine: true });
    window.WorkbenchComposerSnippets?.clearDraft?.(draftKey);
    if (clearContexts) window.WorkbenchComposerPro?.clearDraftContexts?.(draftKey);
    B?.state?.drafts?.set?.(draftKey, "");
    if (clearAttachments) B?.setDraftAttachments?.(draftKey, []);
    if (clearReplyTo) roleReplyTo.delete(draftKey);
    roleSelectedMentions.delete(draftKey);
    const inp = mountEl?.querySelector?.("[data-composer-input]");
    if (inp) { inp.value = ""; B?.autoResizeTextarea?.(inp); }
    ctrl?.t3Ctrl?.refreshAttachments?.(); ctrl?.t3Ctrl?.syncExpandBtnVisibility?.(); ctrl?.t3Ctrl?.syncVoiceUi?.();
    if (clearContexts) ctrl?.t3Ctrl?.refreshComposerPro?.();
    ctrl?.syncReplyBar?.(); B?.syncComposerSendStateForDraft?.(draftKey);
  }

  function restoreRoleDraftIfEmpty(draftKey, rawText, mountEl, ctrl, B, { attachments = null, replyTo = null, comments = null, contexts = null } = {}) {
    const inp = mountEl?.querySelector?.("[data-composer-input]");
    if (String(B?.state?.drafts?.get?.(draftKey) || "") || String(inp?.value || "")) return false;
    B?.state?.drafts?.set?.(draftKey, rawText);
    if (rawText) window.WorkbenchComposerSnippets?.saveDraft?.(draftKey, rawText, { immediate: true });
    if (inp) { inp.value = rawText; B?.autoResizeTextarea?.(inp); }
    if (Array.isArray(attachments)) B?.setDraftAttachments?.(draftKey, attachments);
    if (replyTo) roleReplyTo.set(draftKey, replyTo);
    if (Array.isArray(comments) && comments.length) {
      window.WorkbenchSelectionComment?.setDraftComments?.(draftKey, comments);
      window.WorkbenchSelectionComment?.syncComposerComments?.(mountEl, draftKey, { force: true });
    }
    if (Array.isArray(contexts) && contexts.length && window.WorkbenchComposerPro?.addDraftContext) {
      for (const c of contexts) window.WorkbenchComposerPro.addDraftContext(draftKey, c);
    }
    ctrl?.t3Ctrl?.refreshAttachments?.(); ctrl?.t3Ctrl?.syncExpandBtnVisibility?.(); ctrl?.t3Ctrl?.syncVoiceUi?.();
    if (Array.isArray(contexts) && contexts.length) ctrl?.t3Ctrl?.refreshComposerPro?.();
    ctrl?.syncReplyBar?.(); B?.syncComposerSendStateForDraft?.(draftKey);
    return true;
  }

  function setSendButtonsBusy(mountEl, busy) {
    const btn = mountEl?.querySelector?.(".send-circle-btn");
    if (!btn) return;
    if (busy) { if (btn.dataset) btn.dataset.sending = "1"; btn.disabled = true; } else if (btn.dataset) delete btn.dataset.sending;
  }
  function buildShellHtml(chat, member, B) {
    const esc = B.esc, dk = getRoleDraftKey(chat.id, member.id);
    return `<div class="wb-role-msg-view is-single-role" data-wb-role-msg-view data-wb-role-mode="single" data-wb-role-member-id="${esc(member.id)}"><div class="wb-role-chips-bar" data-wb-role-chips-bar></div><div class="wb-role-info-strip hidden" data-wb-role-info-strip></div><div class="chat-scroll wb-role-msg-scroll wb-role-single-scroll" data-wb-role-msg-scroll data-timeline-key="${esc(dk)}"><div class="chat-column gc-column gc-main-flat wb-role-flat-col"><div class="wb-role-msg-list" data-wb-role-msg-list></div><div class="wb-role-live-area hidden" data-wb-role-live-area></div></div></div><div class="wb-role-t3-mount" data-wb-role-composer-mount data-draft-key="${esc(dk)}"></div></div>`;
  }

  function syncReplyBarInDom(mountEl, draftKey, B) {
    const container = mountEl?.querySelector?.(".t3-composer-container"), box = mountEl?.querySelector?.("[data-t3-box]");
    if (!container || !box) return;
    const replyTo = roleReplyTo.get(draftKey) || null, existing = container.querySelector("[data-reply-bar]");
    if (!replyTo) { existing?.remove?.(); box.classList.remove("has-reply-bar"); return; }
    const sig = `${replyTo.id}|${replyTo.author}|${replyTo.snippet}`;
    if (existing && existing.dataset?.replySig === sig) { box.classList.add("has-reply-bar"); return; }
    const tmp = document.createElement("div"); tmp.innerHTML = renderReplyBarHtml(replyTo, B);
    const bar = tmp.firstElementChild;
    if (!bar) return;
    if (bar.dataset) bar.dataset.replySig = sig;
    bar.querySelector("[data-cancel-reply]")?.addEventListener("click", () => {
      roleReplyTo.delete(draftKey); syncReplyBarInDom(mountEl, draftKey, B);
      mountEl.querySelector("[data-composer-input]")?.focus?.();
    });
    if (existing && existing.parentNode === container) container.replaceChild(bar, existing);
    else container.insertBefore(bar, box);
    box.classList.add("has-reply-bar");
  }

  function syncContextMeter(mountEl, chat, member, B) {
    const host = mountEl?.querySelector?.("[data-context-meter-host]");
    if (!host || typeof window.WorkbenchContextMeter?.renderHtml !== "function") return;
    const usage = extractMemberUsageSnapshot(chat, member, B);
    if (!usage) { if (host.innerHTML) host.innerHTML = ""; if (host.dataset) host.dataset.ctxMeterSig = ""; return; }
    const cs = resolveMemberCompactingState(chat, member);
    const sig = `${chat.id}|${member.id}|${usage.contextUsagePct}|${usage.contextTokens}|${usage.contextUsageReliable === false ? 0 : 1}|${usage.totalTokens}|${usage.inputTokens}|${usage.outputTokens}|${usage.cachedTokens}|${usage.thinkingTokens}|${usage.contextWindowMax}|${usage.model || ""}|${cs.compacting ? 1 : 0}|${cs.mode}`;
    if (host.dataset?.ctxMeterSig === sig && host.innerHTML) return;
    if (host.dataset) host.dataset.ctxMeterSig = sig;
    host.innerHTML = window.WorkbenchContextMeter.renderHtml(usage, { chatId: chat.id, memberId: member.id, compactLoading: cs.compacting, compactMode: cs.mode, showCompactButton: "auto" });
    window.WorkbenchContextMeter.bindEvents(host, { onCompact: () => { void triggerMemberCompact(chat.id, member.id, mountEl, B); } });
  }

  async function triggerMemberCompact(chatId, memberId, mountEl, B) {
    const cid = String(chatId || "").trim(), mid = String(memberId || "").trim(), key = `${cid}:${mid}`;
    const chat = getChat(B, cid), member = getMember(chat, mid);
    if (!cid || !mid || !member || isMrGateway(member)) return;
    const curState = resolveMemberCompactingState(chat, member);
    if (compactingRoleKeys.has(key) || curState.compacting) {
      if (curState.compacting && !compactingRoleKeys.has(key)) B?.showToast?.("当前角色正在压缩上下文，请稍候");
      return;
    }
    compactingRoleKeys.add(key); syncContextMeter(mountEl, chat, member, B);
    try {
      const res = await B.api(`/api/chats/${encodeURIComponent(cid)}/compact`, { method: "POST", body: JSON.stringify({ memberId: mid }) });
      compactingRoleKeys.delete(key);
      if (res?.chat) B?.upsertChatInState?.(res.chat);
      B?.showToast?.(res?.summary || `已为「${member.label}」触发上下文压缩 (/compact)`);
    } catch (err) {
      compactingRoleKeys.delete(key); B?.showToast?.(`压缩上下文失败: ${err.message}`, true);
    } finally {
      const lc = getChat(B, cid), lm = getMember(lc, mid);
      if (lc && lm) syncContextMeter(mountEl, lc, lm, B);
    }
  }

  function syncPermissionAndAskDocks(mountEl, chat, member, B) {
    if (!mountEl || !chat || !member) return;
    window.WorkbenchAskUserQuestion?.syncHost?.(mountEl, chat, {
      memberId: member.id, api: B.api, showToast: B.showToast,
      onChatUpdated: (u) => { if (u?.id) B?.upsertChatInState?.(u); },
    });
    window.WorkbenchPermissionDock?.renderInto?.(mountEl, chat, {
      memberId: member.id, apiFetch: B.api,
      onDecided: ({ chatId, reqId, decision }) => {
        B?.showToast?.(decision === "deny" ? "已拒绝操作" : decision === "allow_session" ? "已允许并记住本会话同类规则" : "已仅本次放行");
        const lc = getChat(B, chatId);
        if (lc && reqId) {
          const src = Array.isArray(lc.pendingPermissions) ? lc.pendingPermissions : Array.isArray(lc.pendingApprovals) ? lc.pendingApprovals : [];
          const next = src.filter((p) => p && String(p.id ?? p.reqId ?? "") !== String(reqId));
          const cnt = next.filter((p) => !p.status || String(p.status).toLowerCase() === "pending").length;
          B?.upsertChatInState?.({ ...lc, pendingPermissions: next, ...(Array.isArray(lc.pendingApprovals) || "pendingApprovals" in lc ? { pendingApprovals: next } : {}), ...("pendingPermissionCount" in lc ? { pendingPermissionCount: cnt } : {}) });
        }
        window.WorkbenchInboxPanel?.handleEvent?.({ type: "permission_decided", chatId, reqId });
      },
      refreshChat: (cid) => { if (cid) void B?.ensureChatHydrated?.(cid, { force: true }); },
    });
  }

  function syncQueueTray(mountEl, chat, member, draftKey, ctrl, B) {
    window.WorkbenchQueuedMessagesTray?.syncRoleTray?.(mountEl, chat, {
      targetMember: member, traySelector: "[data-composer-queue-tray]", supportsAttachments: true,
      api: B.api, showToast: B.showToast,
      onChatUpdated: (u) => { if (u?.id) B?.upsertChatInState?.(u); },
      onEditText: (restoredText, _rowMeta, res) => {
        const inp = mountEl.querySelector("[data-composer-input]");
        if (!inp) return;
        const cur = String(inp.value || "").trim();
        const nextVal = restoredText ? (cur ? `${restoredText}\n${cur}` : restoredText) : cur;
        inp.value = nextVal; B?.state?.drafts?.set?.(draftKey, nextVal);
        window.WorkbenchComposerSnippets?.saveDraft?.(draftKey, nextVal);
        const atts = Array.isArray(res?.removedAttachments) ? res.removedAttachments : [];
        if (atts.length) {
          const prev = B?.getDraftAttachments?.(draftKey) || [], seenIds = new Set(prev.map((a) => a?.id).filter(Boolean)), seenPaths = new Set(prev.map((a) => a?.path).filter(Boolean));
          B?.setDraftAttachments?.(draftKey, [...prev, ...atts.filter((a) => a && (!a.id || !seenIds.has(a.id)) && (!a.path || !seenPaths.has(a.path)))].slice(0, 20));
          ctrl?.t3Ctrl?.refreshAttachments?.();
        }
        const ctxs = Array.isArray(res?.removedComposerContexts) ? res.removedComposerContexts : [];
        if (ctxs.length && window.WorkbenchComposerPro?.addDraftContext) {
          for (const c of ctxs) window.WorkbenchComposerPro.addDraftContext(draftKey, c);
          ctrl?.t3Ctrl?.refreshComposerPro?.();
        }
        B?.autoResizeTextarea?.(inp); ctrl?.t3Ctrl?.syncExpandBtnVisibility?.(); ctrl?.t3Ctrl?.syncSendState?.();
        inp.focus?.(); try { inp.setSelectionRange?.(nextVal.length, nextVal.length); } catch {}
      },
    });
  }

  function syncComposerState(stageEl, chat, member, B) {
    const ctrl = mountedByStage.get(stageEl);
    if (!ctrl || !chat || !member || ctrl.chatId !== chat.id || ctrl.memberId !== member.id) return;
    const { mountEl, draftKey, t3Ctrl } = ctrl, stopBtn = mountEl.querySelector("[data-t3-inline-stop]");
    if (stopBtn) {
      stopBtn.classList.toggle("hidden", !isMemberBusyOrQueued(member));
      stopBtn.title = isMemberBusy(member) ? `打断 @${member.label}${(member.runtime?.pendingCount || 0) > 0 ? " 并清空排队" : ""}` : `清空 @${member.label} 排队消息`;
    }
    const activePerm = typeof B?.resolveChatPermissionMode === "function" ? B.resolveChatPermissionMode(chat) : chat.permissionMode || "safe_auto";
    mountEl.querySelectorAll("[data-set-perm-mode]").forEach((btn) => {
      const on = btn.getAttribute("data-set-perm-mode") === activePerm;
      btn.classList.toggle("active", on); btn.setAttribute("aria-pressed", on ? "true" : "false");
    });
    if (!isMrGateway(member)) t3Ctrl?.syncModelSettings?.({ ...getTargetSettings(B, member), targetMemberLabel: member.label || "" });
    t3Ctrl?.refreshComposerPro?.();
    syncReplyBarInDom(mountEl, draftKey, B);
    syncQueueTray(mountEl, chat, member, draftKey, ctrl, B);
    syncContextMeter(mountEl, chat, member, B);
    syncPermissionAndAskDocks(mountEl, chat, member, B);
    t3Ctrl?.syncSendState?.();
  }

  function destroy(stageEl) {
    const ctrl = stageEl ? mountedByStage.get(stageEl) : null;
    if (!ctrl) return;
    ctrl.mentionCtrl?.close?.(); ctrl.t3Ctrl?.closePopovers?.(); ctrl.t3Ctrl?.stopVoice?.({ triggerRefine: false, cancelRefine: true });
    mountedByStage.delete(stageEl);
  }

  function mountComposer(stageEl, chat, member, B, hooks = {}) {
    destroy(stageEl);
    const mountEl = stageEl?.querySelector?.("[data-wb-role-composer-mount]");
    if (!mountEl || !chat || !member || typeof B?.renderT3ComposerHtml !== "function" || typeof B?.bindT3Composer !== "function") return null;
    const draftKey = getRoleDraftKey(chat.id, member.id), gateway = isMrGateway(member), settings = getTargetSettings(B, member);
    const activePerm = typeof B?.resolveChatPermissionMode === "function" ? B.resolveChatPermissionMode(chat) : chat.permissionMode || "safe_auto";
    mountEl.innerHTML = B.renderT3ComposerHtml({
      draftKey, containerClass: "gc-composer-container wb-role-t3-container", placeholder: `发给 @${member.label}，/ 命令或 # 上下文`,
      provider: settings.provider, model: settings.model, effort: settings.effort, mode: settings.mode, targetMemberLabel: member.label || "",
      cwd: "", cwdEditable: false, busy: isMemberBusyOrQueued(member), deliveryBusy: isMemberBusy(member), permissionMode: activePerm,
      allowStop: !gateway, stopBtnTitle: `打断 @${member.label}`, showModelControls: !gateway, allowAttachments: true,
      showMentionPopover: true, showAtButton: true, showRefChatButton: true, showAttachedBar: false, showQueueTray: true,
      permissionDockHostHtml: '<div class="perm-dock-host hidden" data-permission-dock-host></div>',
      askQuestionHostHtml: '<div class="auq-dock-host hidden" data-ask-user-question-host></div>',
      replyBarHtml: renderReplyBarHtml(roleReplyTo.get(draftKey) || null, B), targetHintBarHtml: "",
      subfooterLeftHtml: buildSubfooterHtml(chat, member, B), sendBtnTitle: "发送 (Enter)", sendBtnAttr: "data-send-role-chat",
    });
    const input = mountEl.querySelector("[data-composer-input]"), popover = mountEl.querySelector("[data-mention-popover]");
    const savedDraft = B?.state?.drafts?.get?.(draftKey) || "";
    if (input && savedDraft) { input.value = savedDraft; B?.autoResizeTextarea?.(input); }
    const ctrl = { chatId: chat.id, memberId: member.id, draftKey, mountEl, t3Ctrl: null, mentionCtrl: null, syncReplyBar: () => syncReplyBarInDom(mountEl, draftKey, B) };
    mountedByStage.set(stageEl, ctrl);

    const updateMemberSettings = async (patch) => {
      if (gateway) return;
      const target = getMember(getChat(B, chat.id) || chat, member.id) || member;
      try {
        const res = await B.api(`/api/chats/${encodeURIComponent(chat.id)}/members/${encodeURIComponent(target.id)}`, { method: "PATCH", body: JSON.stringify(patch) });
        if (res?.chat) B?.upsertChatInState?.(res.chat);
        const who = target.label || member.label;
        if ("mode" in patch) B?.showToast?.(`${who} 已切换为 ${(B.MODE_META?.[patch.mode] || B.MODE_META?.auto || { label: patch.mode }).label} 模式`);
        else if ("model" in patch || "provider" in patch) {
          const np = B.normalizeCliProviderId ? B.normalizeCliProviderId(patch.provider || target.provider || "agy") : patch.provider || target.provider || "agy";
          B?.showToast?.(`${who} 模型已切换为 ${B.formatProviderModelDisplay ? B.formatProviderModelDisplay(np, patch.model || target.effectiveModel || target.model || "", "effort" in patch ? patch.effort : target.effort || "") : patch.model || target.model || ""}`);
        } else if ("effort" in patch) B?.showToast?.(`${who} 推理深度已切换为 ${B.EFFORT_LABELS?.[String(patch.effort || "").toLowerCase()] || patch.effort || "默认"}`);
      } catch (err) { B?.showToast?.(`更新设置失败: ${err.message}`, true); }
    };

    const abortSingleMember = async () => {
      const target = getMember(getChat(B, chat.id) || chat, member.id) || member;
      if (isMrGateway(target)) return;
      try {
        if (isMemberBusy(target)) await B.performMemberAbort(chat.id, target.id, { clearQueue: true, reason: (target.runtime?.pendingCount || 0) > 0 ? "已人工打断当前轮次并清空排队" : "已人工打断当前轮次", label: target.label });
        else if ((target.runtime?.pendingCount || 0) > 0) await B.performClearMemberQueue(chat.id, target.id, target.label);
        else B?.showToast?.(`${target.label} 当前没有运行中或排队的任务`);
      } catch (err) { B?.showToast?.(`打断失败: ${err.message}`, true); }
    };

    const sendMessage = async (overrideText = "", { overrideMentions = null, onSuccess = null, onError = null, onCancel = null } = {}) => {
      if (!overrideText && sendingDraftKeys.has(draftKey)) return;
      const latestChat = getChat(B, chat.id) || chat, target = getMember(latestChat, member.id) || member;
      const rawText = String(overrideText || input?.value || "").trim();
      const attachmentsToSend = overrideText ? [] : [...(B?.getDraftAttachments?.(draftKey) || [])];
      const scApi = window.WorkbenchSelectionComment, hasComments = !overrideText && Boolean(scApi?.hasDraftComments?.(draftKey));
      if (!rawText && attachmentsToSend.length === 0 && !hasComments) { onCancel?.(); return; }
      sendingDraftKeys.add(draftKey); setSendButtonsBusy(mountEl, true);
      const prevComments = hasComments && scApi?.getDraftComments ? scApi.getDraftComments(draftKey) : [];
      const consumedText = hasComments && scApi?.consumeDraftCommentsForSend ? scApi.consumeDraftCommentsForSend(draftKey, rawText) : rawText;
      if (!consumedText && attachmentsToSend.length === 0) {
        sendingDraftKeys.delete(draftKey); setSendButtonsBusy(mountEl, false);
        ctrl.t3Ctrl?.syncSendState?.(); B?.syncComposerSendStateForDraft?.(draftKey); onCancel?.(); return;
      }
      const label = String(target.label || "").trim(), needsPrefix = Boolean(label) && !hasMentionText(consumedText, label);
      const finalText = needsPrefix ? (consumedText ? `@${label}${consumedText.startsWith(">") ? "\n\n" : " "}${consumedText}` : `@${label}`) : consumedText;
      const mentions = [{ memberId: target.id, role: target.role, label }];
      if (Array.isArray(overrideMentions)) for (const ref of overrideMentions) if (ref?.memberId && ref.memberId !== target.id && !mentions.some((x) => x.memberId === ref.memberId)) mentions.push(ref);
      const replyToToSend = overrideText ? null : roleReplyTo.get(draftKey) || null;
      const contextsToSend = overrideText ? [] : [...(window.WorkbenchComposerPro?.getDraftContexts?.(draftKey) || [])];
      const busyNow = isMemberBusy(target), deliveryMode = busyNow ? (window.WorkbenchComposerPro?.getDeliveryMode?.() || "queue") : "queue";
      const requestId = B?.makeClientRequestId ? B.makeClientRequestId() : `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      try {
        ctrl.mentionCtrl?.close?.();
        if (!overrideText) clearRoleDraft(draftKey, mountEl, ctrl, B, { clearAttachments: true, clearContexts: true, clearReplyTo: true });
        const res = await B.api(`/api/chats/${encodeURIComponent(chat.id)}/messages`, {
          method: "POST",
          body: JSON.stringify({
            text: finalText, mentions, replyTo: replyToToSend, requestId, composerContexts: contextsToSend,
            attachments: attachmentsToSend.map(({ localText, ...rest }) => rest), mode: getTargetSettings(B, target).mode,
            delivery: deliveryMode, interrupt: busyNow && deliveryMode === "steer", clearQueue: false, async: true,
          }),
        });
        onSuccess?.(res);
        if (res?.chat) B?.upsertChatInState?.(res.chat);
        hooks.onAfterSend?.(getChat(B, chat.id) || res?.chat || latestChat);
      } catch (err) {
        if (!overrideText) restoreRoleDraftIfEmpty(draftKey, rawText, mountEl, ctrl, B, { attachments: attachmentsToSend, replyTo: replyToToSend, comments: prevComments, contexts: contextsToSend });
        onError?.(err); B?.showToast?.(`发送失败: ${err.message}`, true);
      } finally {
        sendingDraftKeys.delete(draftKey); setSendButtonsBusy(mountEl, false);
        ctrl.t3Ctrl?.syncSendState?.(); B?.syncComposerSendStateForDraft?.(draftKey); input?.focus?.();
      }
    };

    ctrl.sendMessage = sendMessage;
    ctrl.mentionCtrl = typeof B?.createChatMentionController === "function"
      ? B.createChatMentionController({
          input, popover, draftKey, scopeKey: `role:${chat.id}:${member.id}`,
          getChat: () => getChat(B, chat.id) || chat, getCwd: () => (getChat(B, chat.id) || chat)?.defaultCwd || member.effectiveCwd || "",
          getMembers: () => (getChat(B, chat.id) || chat)?.members || [], excludeChatId: chat.id, getT3Ctrl: () => ctrl.t3Ctrl,
          onAfterMemberSelect: () => ctrl.t3Ctrl?.syncSendState?.(), onAfterChatRefSelect: () => ctrl.t3Ctrl?.syncSendState?.(),
        })
      : null;

    const handleSlash = async (cmd, arg = "") => {
      if (cmd === "/ref") { ctrl.mentionCtrl?.close?.(); return B?.openChatRefPickerForDraft?.({ draftKey, excludeChatId: chat.id, container: mountEl, t3Ctrl: ctrl.t3Ctrl, initialQuery: arg }); }
      if (cmd === "/plan" || cmd === "/auto") return updateMemberSettings({ mode: cmd.slice(1) });
      if (cmd === "/compact") return triggerMemberCompact(chat.id, member.id, mountEl, B);
      if (cmd === "/abort") return abortSingleMember();
      if (cmd === "/invite") return B?.openInviteRoleModal?.(chat.id);
      if (cmd === "/rewind") return B?.openRewindModal?.(chat.id);
      if (cmd === "/fork") { const last = [...((getChat(B, chat.id) || chat).timeline || [])].reverse().find((e) => e && e.kind !== "system"); return B?.forkCollabChatAtMessage?.(chat.id, last?.id || ""); }
      if (cmd === "/export") return B?.exportCollabChatReport?.(chat.id, /^html$/i.test(arg.trim()) ? "html" : "md");
      if (cmd === "/permissions") {
        const order = ["readonly", "safe_auto", "full_auto"], c = arg.trim().toLowerCase(), cur = B?.resolveChatPermissionMode ? B.resolveChatPermissionMode(getChat(B, chat.id) || chat) : "safe_auto";
        return B?.setChatPermissionMode?.(chat.id, order.includes(c) ? c : order[(order.indexOf(cur) + 1) % order.length]);
      }
      if (cmd === "/channel") { const last = [...((getChat(B, chat.id) || chat).timeline || [])].reverse().find((e) => e.kind === "member"); return B?.openSendChannelModal?.(chat.id, last?.text || ""); }
      if (cmd === "/distill") return B?.ensureLazyGroup?.("memory")?.then?.(() => window.WorkbenchMemoryPanel?.distillChat?.(chat.id, { force: false }));
      if (cmd === "/archive") return B?.toggleArchiveCollabChat?.(chat.id, "archived");
      const tabMap = { "/terminal": "终端", "/review": "Review", "/files": "Files", "/browser": "Browser", "/resources": "资源中心" };
      if (tabMap[cmd]) window.AgentWorkbench?.openTab?.(chat.id, { kind: cmd.slice(1), title: tabMap[cmd] });
    };

    ctrl.t3Ctrl = B.bindT3Composer(mountEl, {
      draftKey, paneKind: "chat", chatId: chat.id, provider: settings.provider, model: settings.model, effort: settings.effort, mode: settings.mode,
      targetMemberLabel: member.label || "", cwd: (getChat(B, chat.id) || chat)?.defaultCwd || member.effectiveCwd || "",
      activeWorkspace: B?.resolveChatWorkspace?.(getChat(B, chat.id) || chat) || null, allowAttachments: true, showAtOption: true, showRefChatOption: true,
      enterToSend: true, getIsBusy: () => isMemberBusy(getMember(getChat(B, chat.id) || chat, member.id)),
      onSend: () => sendMessage(), onAbort: abortSingleMember, onUpdateSettings: gateway ? null : updateMemberSettings, onSlashCommand: handleSlash,
      onInsertAt: () => {
        if (!input) return;
        const val = input.value, cur = input.selectionStart ?? val.length, pfx = val.slice(0, cur), ins = `${pfx.length > 0 && !/\s$/.test(pfx) ? " " : ""}@`;
        input.value = pfx + ins + val.slice(cur); B?.state?.drafts?.set?.(draftKey, input.value); B?.autoResizeTextarea?.(input);
        ctrl.t3Ctrl?.syncExpandBtnVisibility?.(); input.focus?.(); try { input.setSelectionRange?.(pfx.length + ins.length, pfx.length + ins.length); } catch {}
        ctrl.mentionCtrl?.syncFromInput?.();
      },
      onOpenRefChatPicker: () => { ctrl.mentionCtrl?.close?.(); B?.openChatRefPickerForDraft?.({ draftKey, excludeChatId: chat.id, container: mountEl, t3Ctrl: ctrl.t3Ctrl }); },
      onInputChange: () => { B?.state?.drafts?.set?.(draftKey, input?.value || ""); ctrl.mentionCtrl?.syncFromInput?.(); },
      onBeforeKeydown: (ev) => {
        if (ctrl.mentionCtrl?.handleKeydown?.(ev)) return true;
        if (ev.key === "Escape" && B?.state?.openQueuePopover) { ev.preventDefault(); ev.stopPropagation(); B?.closeQueuePopover?.(); return true; }
        if (ev.key === "Escape" && roleReplyTo.get(draftKey)) { ev.preventDefault(); ev.stopPropagation(); roleReplyTo.delete(draftKey); syncReplyBarInDom(mountEl, draftKey, B); return true; }
        return false;
      },
    });
    mountEl.querySelector("[data-send-role-chat]")?.addEventListener("click", () => ctrl.t3Ctrl?.handleSubmit?.());
    mountEl.querySelectorAll("[data-set-perm-mode]").forEach((btn) => btn.addEventListener("click", () => { void B?.setChatPermissionMode?.(chat.id, btn.getAttribute("data-set-perm-mode") || "safe_auto"); }));
    mountEl.querySelector("[data-cancel-reply]")?.addEventListener("click", () => { roleReplyTo.delete(draftKey); syncReplyBarInDom(mountEl, draftKey, B); input?.focus?.(); });
    if (input) {
      input.addEventListener("click", () => ctrl.mentionCtrl?.syncFromInput?.());
      input.addEventListener("blur", () => { setTimeout(() => { if (document.activeElement !== input) ctrl.mentionCtrl?.close?.(); }, 150); });
    }
    syncComposerState(stageEl, chat, member, B);
    const h = `${chat.id}:${member.id}:${member.runtime?.startedAt || 0}`;
    if (isMemberBusy(member) && !member.runtime?.liveStreamSeq && typeof B?.ensureChatHydrated === "function" && !hydratedTurnKeys.has(h)) { hydratedTurnKeys.add(h); void B.ensureChatHydrated(chat.id, { force: true }); }
    return ctrl;
  }

  function handleTimelineClick(ev, stageEl, chat, member, B) {
    const target = ev?.target instanceof Element ? ev.target : null;
    if (!target || !member) return false;
    const ctrl = mountedByStage.get(stageEl), draftKey = getRoleDraftKey(chat.id, member.id);
    const quoteBtn = target.closest("[data-quote-id]");
    if (quoteBtn) {
      roleReplyTo.set(draftKey, { id: quoteBtn.getAttribute("data-quote-id") || "", author: quoteBtn.getAttribute("data-quote-author") || "消息", senderRole: quoteBtn.getAttribute("data-quote-role") || "", senderMemberId: quoteBtn.getAttribute("data-quote-sender-id") || "", snippet: quoteBtn.getAttribute("data-quote-snippet") || "" });
      syncReplyBarInDom(ctrl?.mountEl || stageEl, draftKey, B);
      (ctrl?.mountEl || stageEl).querySelector("[data-composer-input]")?.focus?.();
      return true;
    }
    const nsBtn = target.closest("[data-next-step-exec]");
    if (nsBtn && ctrl) {
      const nsApi = window.WorkbenchNextSteps;
      if (!nsApi?.readStepFromElement || !nsApi?.buildExecutionPayload) return true;
      ev.preventDefault(); ev.stopPropagation();
      const step = nsApi.readStepFromElement(nsBtn), payload = step ? nsApi.buildExecutionPayload(step, { members: (getChat(B, chat.id) || chat).members || [] }) : null;
      if (!payload?.text) return true;
      if (ev.shiftKey || ev.altKey) {
        const inp = ctrl.mountEl.querySelector("[data-composer-input]");
        if (inp) {
          inp.value = payload.text; B?.state?.drafts?.set?.(draftKey, payload.text);
          if (Array.isArray(payload.mentions) && payload.mentions.length) {
            if (!roleSelectedMentions.has(draftKey)) roleSelectedMentions.set(draftKey, new Map());
            for (const ref of payload.mentions) if (ref?.label && ref?.memberId) roleSelectedMentions.get(draftKey).set(ref.label, ref);
          }
          B?.autoResizeTextarea?.(inp); ctrl.t3Ctrl?.syncExpandBtnVisibility?.(); ctrl.t3Ctrl?.syncSendState?.(); inp.focus?.();
        }
        return true;
      }
      const stepKey = step.stepKey || nsApi.makeStepKey(step.msgId, step.id);
      if (nsBtn.disabled || B?.state?.chatNextStepRunning?.get?.(chat.id) === stepKey) return true;
      const clearRunning = () => { if (B?.state?.chatNextStepRunning?.get?.(chat.id) === stepKey) B.state.chatNextStepRunning.delete(chat.id); B?.syncNextStepButtonsInContainer?.(stageEl, chat.id); };
      B?.state?.chatNextStepRunning?.set?.(chat.id, stepKey); B?.syncNextStepButtonsInContainer?.(stageEl, chat.id);
      void ctrl.sendMessage(payload.text, {
        overrideMentions: payload.mentions,
        onSuccess: () => { if (B?.state?.chatNextStepExecuted) { if (!B.state.chatNextStepExecuted.has(chat.id)) B.state.chatNextStepExecuted.set(chat.id, new Set()); B.state.chatNextStepExecuted.get(chat.id).add(stepKey); } clearRunning(); },
        onError: clearRunning, onCancel: clearRunning,
      });
      return true;
    }
    return false;
  }

  function flushSingleRoleLive(stageEl, chat, member, B, { patchProse = true } = {}) {
    const liveEl = stageEl?.querySelector?.("[data-wb-role-live-area]");
    if (!liveEl || !chat || !member) return false;
    const scroller = stageEl.querySelector("[data-wb-role-msg-scroll]");
    const wasAtBottom = !scroller || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
    const existingFlat = liveEl.querySelector(`#wb-role-live-${escCss(member.id)}.gc-row-live-flat`);
    if (existingFlat && typeof B?.patchFlatLiveMemberElement === "function") {
      const res = B.patchFlatLiveMemberElement(existingFlat, stageEl, chat, member, { isParallel: false, patchProse });
      if (res.patched) { if (res.dirty && wasAtBottom && scroller) scroller.scrollTop = scroller.scrollHeight; return res.dirty; }
    }
    return false;
  }

  window.WorkbenchRoleChatView = {
    getRoleDraftKey, extractMemberUsageSnapshot, resolveMemberCompactingState, computeLiveSig,
    buildShellHtml, mountComposer, syncComposerState, handleTimelineClick, flushSingleRoleLive,
    triggerMemberCompact, destroy, _internal: { roleReplyTo, sendingDraftKeys, compactingRoleKeys, mountedByStage },
  };
})();
