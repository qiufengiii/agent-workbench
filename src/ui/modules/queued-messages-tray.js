/* Agent Workbench — Persistent Queued Messages Tray (Calm Monochrome) */
(function () {
  "use strict";

  const boundTrays = new WeakMap();
  const trayContexts = new WeakMap();

  const esc = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");

  const isModeratorMember = (m) => Boolean(m && (!m.role || m.role === "moderator"));

  function isOwnerQueuedJob(job) {
    if (!job || typeof job !== "object") return false;
    return Boolean(job.pendingOwnerMessage) || (!job.isAutoHandoff && job.fromLabel === "我");
  }

  function normalizeJob(job, member, fallbackIdx) {
    const idx = typeof job?.index === "number" && Number.isFinite(job.index) ? job.index : fallbackIdx;
    const delivery = job?.delivery === "steer" ? "steer" : "queue";
    const rt = member?.runtime || {};
    return {
      id: job?.id ? String(job.id) : "",
      index: idx,
      memberId: String(member?.id || ""),
      memberLabel: String(member?.label || ""),
      isSubRole: !isModeratorMember(member),
      isRunning: Boolean(rt.busy || rt.inTurn),
      memberPendingCount: Math.max(Number(rt.pendingCount || 0), Array.isArray(rt.pendingJobs) ? rt.pendingJobs.length : 0),
      fromLabel: String(job?.fromLabel || "我"),
      snippet: String(job?.snippet || ""),
      queuedAt: Number(job?.queuedAt || 0),
      isAutoHandoff: Boolean(job?.isAutoHandoff),
      delivery,
      pendingOwnerMessage: Boolean(job?.pendingOwnerMessage),
      isOwnerMessage: isOwnerQueuedJob(job),
    };
  }

  function collectMainTrayJobs(chat) {
    const members = Array.isArray(chat?.members) ? chat.members : [];
    const items = [];
    let totalCount = 0;
    const memberTotals = new Map();
    const memberShown = new Map();
    const canBulkClearByMember = new Map();

    for (const m of members) {
      if (!m || m.engine === "mr_gateway") continue;
      const rt = m.runtime || {};
      const jobs = Array.isArray(rt.pendingJobs) ? rt.pendingJobs : [];
      const isMod = isModeratorMember(m);
      const pendingNum = Math.max(Number(rt.pendingCount || 0), jobs.length);
      if (pendingNum <= 0) continue;

      if (isMod) {
        memberTotals.set(m.id, pendingNum);
        totalCount += pendingNum;
        let shown = 0;
        for (let i = 0; i < jobs.length; i++) {
          items.push(normalizeJob(jobs[i], m, i));
          shown++;
        }
        memberShown.set(m.id, shown);
        canBulkClearByMember.set(m.id, true);
      } else {
        const ownerJobs = [];
        let hasFilteredSubRoleJobs = false;
        for (let i = 0; i < jobs.length; i++) {
          if (isOwnerQueuedJob(jobs[i])) ownerJobs.push(normalizeJob(jobs[i], m, i));
          else hasFilteredSubRoleJobs = true;
        }
        if (ownerJobs.length > 0) {
          memberTotals.set(m.id, pendingNum);
          memberShown.set(m.id, ownerJobs.length);
          canBulkClearByMember.set(m.id, !hasFilteredSubRoleJobs);
          totalCount += ownerJobs.length;
          items.push(...ownerJobs);
        }
      }
    }

    return {
      items,
      totalCount,
      overflowCount: Math.max(0, totalCount - items.length),
      memberTotals,
      memberShown,
      canBulkClearByMember,
    };
  }

  function collectRoleTrayJobs(member) {
    if (!member || member.engine === "mr_gateway") {
      return {
        items: [],
        totalCount: 0,
        overflowCount: 0,
        memberTotals: new Map(),
        memberShown: new Map(),
        canBulkClearByMember: new Map(),
      };
    }
    const rt = member.runtime || {};
    const jobs = Array.isArray(rt.pendingJobs) ? rt.pendingJobs : [];
    const totalCount = Math.max(Number(rt.pendingCount || 0), jobs.length);
    const items = jobs.map((j, i) => normalizeJob(j, member, i));
    const memberTotals = new Map();
    const memberShown = new Map();
    const canBulkClearByMember = new Map();
    if (totalCount > 0) {
      memberTotals.set(member.id, totalCount);
      memberShown.set(member.id, items.length);
      canBulkClearByMember.set(member.id, true);
    }
    return {
      items,
      totalCount,
      overflowCount: Math.max(0, totalCount - items.length),
      memberTotals,
      memberShown,
      canBulkClearByMember,
    };
  }

  function computeTraySig(chatId, scope, data) {
    const rowSig = data.items
      .map(
        (it) =>
          `${it.memberId}:${it.memberLabel}:${it.id}@${it.index}:${it.delivery}:${it.isRunning ? 1 : 0}:${it.isOwnerMessage ? 1 : 0}:${it.snippet.length}:${it.snippet.slice(0, 24)}`,
      )
      .join(";");
    return `${chatId}|${scope}|${data.totalCount}|${rowSig}`;
  }

  function buildHeaderTitle(data) {
    const base = data.totalCount > 1 ? `排队中 (${data.totalCount})` : "排队中";
    const headIsSteer = data.items.some((it) => it.index === 0 && it.delivery === "steer");
    return headIsSteer ? `${base} · 即将切入` : base;
  }

  function renderTrayHtml(data, { scope = "main" } = {}) {
    if (!data || data.totalCount <= 0) return "";
    const title = buildHeaderTitle(data);
    const showClearAll = data.totalCount > 1;
    const isRoleScope = String(scope || "").startsWith("role:");

    const rowsHtml = data.items
      .map((it) => {
        const displayText = it.snippet || "（无消息内容）";
        const canRunNow = it.delivery !== "steer";
        const runNowTitle = it.isRunning ? "打断当前轮次并立即执行" : "立即开始执行该条排队消息";
        const canPromote = it.index > 0;
        const canEdit = it.isOwnerMessage;
        return `
          <div class="cqt-row" data-cqt-member-id="${esc(it.memberId)}" data-cqt-job-id="${esc(it.id)}" data-cqt-job-index="${it.index}">
            <div class="cqt-row-main">
              ${!isRoleScope && it.isSubRole && it.memberLabel ? `<span class="cqt-tag">@${esc(it.memberLabel)}</span>` : ""}
              ${it.delivery === "steer" ? '<span class="cqt-tag is-steer">打断</span>' : ""}
              <span class="cqt-text" title="${esc(displayText)}">${esc(displayText)}</span>
            </div>
            <div class="cqt-actions">
              ${canRunNow ? `<button type="button" class="cqt-act" data-cqt-action="run_now" title="${runNowTitle}">立即执行</button>` : ""}
              ${canPromote ? `<button type="button" class="cqt-act" data-cqt-action="promote" title="移至队首优先执行">置顶</button>` : ""}
              ${canEdit ? `<button type="button" class="cqt-act" data-cqt-action="edit" title="移出队列并回填到输入框">编辑</button>` : ""}
              <button type="button" class="cqt-act" data-cqt-action="remove" title="取消该条排队消息">取消</button>
            </div>
          </div>`;
      })
      .join("");

    const emptyHtml =
      data.items.length === 0 && data.totalCount > 0
        ? `<div class="cqt-foot">当前有 ${data.totalCount} 条排队消息等待执行</div>`
        : data.overflowCount > 0
          ? `<div class="cqt-foot">已显示前 ${data.items.length} 条，共 ${data.totalCount} 条排队消息</div>`
          : "";

    return `
      <div class="cqt-head">
        <div class="cqt-head-left">
          <span class="cqt-dot" aria-hidden="true"></span>
          <span class="cqt-title">${esc(title)}</span>
        </div>
        ${showClearAll ? '<button type="button" class="cqt-clear" data-cqt-action="clear_all" title="清空当前显示的全部排队消息">清空全部</button>' : ""}
      </div>
      <div class="cqt-list">${rowsHtml}</div>
      ${emptyHtml}`;
  }

  async function defaultQueueAction(ctx, memberId, payload) {
    if (typeof ctx.performQueueAction === "function") {
      return ctx.performQueueAction(ctx.chatId, memberId, payload);
    }
    const apiFn = ctx.api;
    if (typeof apiFn !== "function") throw new Error("缺少 api 客户端");
    const body = { action: payload.action };
    if (payload.jobId) body.jobId = payload.jobId;
    else if (typeof payload.index === "number" && Number.isFinite(payload.index)) body.index = payload.index;
    const res = await apiFn(
      `/api/chats/${encodeURIComponent(ctx.chatId)}/members/${encodeURIComponent(memberId)}/queue-action`,
      { method: "POST", body: JSON.stringify(body) },
    );
    if (res?.chat && typeof ctx.onChatUpdated === "function") ctx.onChatUpdated(res.chat);
    return res;
  }

  function applyEditedTextToInput(ctx, text, rowMeta, res = null) {
    const raw = String(text ?? "");
    const hasMeta = Boolean(
      (Array.isArray(res?.removedAttachments) && res.removedAttachments.length > 0) ||
      (Array.isArray(res?.removedComposerContexts) && res.removedComposerContexts.length > 0),
    );
    if (!raw && !hasMeta) return;
    if (typeof ctx.onEditText === "function") {
      ctx.onEditText(raw, rowMeta, res);
      return;
    }
    if (!raw) return;
    const input = typeof ctx.getInputEl === "function" ? ctx.getInputEl() : null;
    if (!input) return;
    const existing = String(input.value || "").trim();
    const nextVal = existing ? `${raw}\n${existing}` : raw;
    input.value = nextVal;
    try {
      input.dispatchEvent?.(new Event("input", { bubbles: true }));
    } catch {
      /* ignore fake DOMs without Event */
    }
    input.focus?.();
    try {
      input.setSelectionRange?.(nextVal.length, nextVal.length);
    } catch {
      /* ignore */
    }
  }

  function bindTray(trayEl) {
    if (!trayEl || typeof trayEl.addEventListener !== "function" || boundTrays.has(trayEl)) return;
    const onClick = async (ev) => {
      const target = ev?.target;
      const btn = target && typeof target.closest === "function" ? target.closest("[data-cqt-action]") : null;
      if (!btn || btn.disabled) return;
      ev.preventDefault?.();
      ev.stopPropagation?.();
      if (trayEl.dataset?.actionInFlight === "1") return;
      const ctx = trayContexts.get(trayEl);
      if (!ctx || !ctx.chatId) return;

      const action = btn.getAttribute("data-cqt-action") || "";
      if (!action) return;
      if (trayEl.dataset) trayEl.dataset.actionInFlight = "1";
      btn.disabled = true;

      try {
        if (action === "clear_all") {
          const data = ctx.lastData;
          if (!data) return;
          const byMember = new Map();
          for (const it of data.items) {
            if (!byMember.has(it.memberId)) byMember.set(it.memberId, []);
            byMember.get(it.memberId).push(it);
          }
          for (const [mid, memberItems] of byMember.entries()) {
            const canBulkClear = data.canBulkClearByMember?.get(mid) ?? (data.memberShown.get(mid) >= data.memberTotals.get(mid));
            if (canBulkClear) {
              await defaultQueueAction(ctx, mid, { action: "clear", label: memberItems[0]?.memberLabel || "" });
            } else {
              for (let i = memberItems.length - 1; i >= 0; i--) {
                const it = memberItems[i];
                await defaultQueueAction(ctx, mid, {
                  action: "remove",
                  jobId: it.id,
                  index: it.index,
                  label: it.memberLabel,
                });
              }
            }
          }
          return;
        }

        const row = btn.closest("[data-cqt-member-id]");
        const memberId = row?.getAttribute("data-cqt-member-id") || "";
        const jobId = row?.getAttribute("data-cqt-job-id") || "";
        const rawIdx = row?.getAttribute("data-cqt-job-index");
        const parsedIdx = rawIdx !== null && rawIdx !== "" ? Number(rawIdx) : NaN;
        const index = Number.isInteger(parsedIdx) && parsedIdx >= 0 ? parsedIdx : undefined;
        const rowMeta = ctx.lastData?.items?.find((it) => it.memberId === memberId && (jobId ? it.id === jobId : it.index === index)) || null;
        if (!memberId) return;

        if (action === "edit") {
          const res = await defaultQueueAction(ctx, memberId, {
            action: "remove",
            jobId,
            index,
            label: rowMeta?.memberLabel || "",
            silentToast: true,
          });
          const hasExplicitRemovedText = typeof res?.removedText === "string";
          const removedAttachments = Array.isArray(res?.removedAttachments) ? res.removedAttachments : [];
          const removedComposerContexts = Array.isArray(res?.removedComposerContexts) ? res.removedComposerContexts : [];
          let restored = hasExplicitRemovedText
            ? res.removedText
            : res?.removedJob?.snippet || rowMeta?.snippet || "";
          if (ctx.scope === "main" && rowMeta?.isSubRole && rowMeta.memberLabel && restored && !restored.includes(`@${rowMeta.memberLabel}`)) {
            restored = `@${rowMeta.memberLabel} ${restored}`;
          }
          if (restored || removedAttachments.length > 0 || removedComposerContexts.length > 0) {
            applyEditedTextToInput(ctx, restored, rowMeta, res);
          }
          const toastMsg = !ctx.supportsAttachments && ctx.scope !== "main" && removedAttachments.length > 0
            ? "已移回输入框编辑（原消息含附件，请在主聊天中重新挂载）"
            : "已移回输入框编辑";
          ctx.showToast?.(toastMsg);
          return;
        }

        await defaultQueueAction(ctx, memberId, {
          action,
          jobId,
          index,
          label: rowMeta?.memberLabel || "",
        });
      } catch (err) {
        ctx.showToast?.(`队列操作失败: ${err?.message || err}`, true);
      } finally {
        if (trayEl.dataset) delete trayEl.dataset.actionInFlight;
        btn.disabled = false;
      }
    };
    trayEl.addEventListener("click", onClick);
    boundTrays.set(trayEl, onClick);
  }

  function syncTrayElement(trayEl, chatId, scope, data, opts = {}) {
    if (!trayEl) return false;
    bindTray(trayEl);
    trayContexts.set(trayEl, {
      ...opts,
      chatId,
      scope,
      lastData: data,
    });

    if (!data || data.totalCount <= 0) {
      const wasHidden = trayEl.classList.contains("hidden") && !trayEl.dataset?.queueTraySig;
      if (!wasHidden) {
        trayEl.classList.add("hidden");
        trayEl.innerHTML = "";
        if (trayEl.dataset) delete trayEl.dataset.queueTraySig;
      }
      return !wasHidden;
    }

    const nextSig = computeTraySig(chatId, scope, data);
    const hidden = trayEl.classList.contains("hidden");
    if (!hidden && trayEl.dataset?.queueTraySig === nextSig) return false;

    if (trayEl.dataset) trayEl.dataset.queueTraySig = nextSig;
    trayEl.innerHTML = renderTrayHtml(data, { scope });
    trayEl.classList.remove("hidden");
    return true;
  }

  function syncMainTray(container, chat, opts = {}) {
    if (!container || !chat) return false;
    const trayEl = container.querySelector("[data-composer-queue-tray]");
    if (!trayEl) return false;
    const data = collectMainTrayJobs(chat);
    const changed = syncTrayElement(trayEl, chat.id, "main", data, opts);
    return changed;
  }

  function syncRoleTray(stageEl, chat, opts = {}) {
    if (!stageEl || !chat) return false;
    const trayEl = opts.traySelector
      ? stageEl.querySelector(opts.traySelector)
      : stageEl.querySelector("[data-wb-role-queue-tray]") || stageEl.querySelector("[data-composer-queue-tray]");
    if (!trayEl) return false;
    const targetMember = opts.targetMember || null;
    const data = collectRoleTrayJobs(targetMember);
    return syncTrayElement(trayEl, chat.id, `role:${targetMember?.id || ""}`, data, opts);
  }

  function syncDeliverySlots(modeOverride = null, rootEl = null) {
    const pro = typeof window !== "undefined" ? window.WorkbenchComposerPro : globalThis?.WorkbenchComposerPro;
    const root = rootEl || (typeof document !== "undefined" ? document : null);
    if (!pro || !root?.querySelectorAll) return;
    const raw = modeOverride || pro.getDeliveryMode?.() || "queue";
    const curMode = raw === "steer" ? "steer" : "queue";
    root.querySelectorAll("[data-cp-deliv-slot]").forEach((slot) => {
      const visible = !slot.classList.contains("hidden");
      const nextSig = visible ? `1:${curMode}` : "0";
      if (slot.dataset?.delivSig === nextSig && (!visible || slot.innerHTML)) return;
      if (slot.dataset) slot.dataset.delivSig = nextSig;
      if (visible) {
        slot.innerHTML = pro.renderBusyDeliveryPillHtml?.({ busy: true, deliveryMode: curMode }) || "";
      } else {
        slot.innerHTML = "";
      }
    });
  }

  const publicApi = {
    collectMainTrayJobs,
    collectRoleTrayJobs,
    renderTrayHtml,
    syncMainTray,
    syncRoleTray,
    syncDeliverySlots,
    isOwnerQueuedJob,
  };

  if (typeof window !== "undefined") window.WorkbenchQueuedMessagesTray = publicApi;
  if (typeof globalThis !== "undefined") globalThis.WorkbenchQueuedMessagesTray = publicApi;
})();
