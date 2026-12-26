/**
 * Pure helpers for deferred owner timeline entries while all target members
 * are busy, draining, or already have queued jobs.
 *
 * Ensures owner messages in queue/steer mode remain in `pendingJobs` until
 * dequeued in `_drainMemberQueue`, commit idempotently via `commitKey`, and
 * survive checkpoint serialization/recovery without duplication.
 */

export function normalizeQueueDeliveryMode(raw) {
  return String(raw || "").trim().toLowerCase() === "steer" ? "steer" : "queue";
}

function clonePlainObject(obj) {
  if (!obj || typeof obj !== "object") return null;
  try {
    return structuredClone(obj);
  } catch {
    return JSON.parse(JSON.stringify(obj));
  }
}

export function createDeferredOwnerState({ commitKey, entryDraft, rawComposerContexts = [] } = {}) {
  const cleanKey = String(commitKey || "").trim();
  if (!cleanKey || !entryDraft || typeof entryDraft !== "object") return null;
  const clonedContexts = Array.isArray(rawComposerContexts) && rawComposerContexts.length > 0
    ? clonePlainObject(rawComposerContexts) || []
    : [];
  return {
    commitKey: cleanKey,
    entryDraft: clonePlainObject(entryDraft),
    ...(clonedContexts.length > 0 ? { rawComposerContexts: clonedContexts } : {}),
    committedEntry: null,
  };
}

export function serializeDeferredOwnerEntry(job) {
  if (!job || typeof job !== "object") return null;
  const liveState = job.deferredOwnerState;
  if (liveState && typeof liveState === "object") {
    if (liveState.committedEntry) return null;
    const commitKey = String(liveState.commitKey || "").trim();
    const entryDraft = clonePlainObject(liveState.entryDraft);
    if (!commitKey || !entryDraft) return null;
    return { commitKey, entryDraft };
  }
  const raw = job.deferredOwnerEntry;
  if (raw && typeof raw === "object") {
    const commitKey = String(raw.commitKey || "").trim();
    const entryDraft = clonePlainObject(raw.entryDraft);
    if (!commitKey || !entryDraft) return null;
    return { commitKey, entryDraft };
  }
  return null;
}

export function restoreDeferredOwnerStateFromCheckpoint(qItem, sharedByCommitKey = null) {
  const raw = qItem?.deferredOwnerEntry;
  if (!raw || typeof raw !== "object") return null;
  const commitKey = String(raw.commitKey || "").trim();
  if (!commitKey || !raw.entryDraft || typeof raw.entryDraft !== "object") return null;
  if (sharedByCommitKey instanceof Map && sharedByCommitKey.has(commitKey)) {
    return sharedByCommitKey.get(commitKey);
  }
  const state = createDeferredOwnerState({ commitKey, entryDraft: raw.entryDraft });
  if (state && sharedByCommitKey instanceof Map) {
    sharedByCommitKey.set(commitKey, state);
  }
  return state;
}

export function isMemberBusyOrQueued(target, { chatId, runtimes, draining, queues, runtimeKey }) {
  if (!target || target.engine !== "agy") return false;
  const key = runtimeKey(chatId, target.id);
  const rt = runtimes?.get?.(key);
  const q = queues?.get?.(key);
  return Boolean(rt?.busy || rt?.inTurn || draining?.has?.(key) || (Array.isArray(q) && q.length > 0));
}

export function hasAnyBusyOrQueuedTarget(targets, ctx) {
  if (!Array.isArray(targets) || targets.length === 0) return false;
  return targets.some((target) => isMemberBusyOrQueued(target, ctx));
}

export function areAllTargetsBusyOrQueued(targets, ctx) {
  if (!Array.isArray(targets) || targets.length === 0) return false;
  return targets.every((target) => isMemberBusyOrQueued(target, ctx));
}

export function commitDeferredOwnerEntry(chat, job, appendTimelineFn) {
  if (!chat || !job || !job.deferredOwnerState) return null;
  const state = job.deferredOwnerState;
  const commitKey = String(state.commitKey || "").trim();

  let committed = state.committedEntry || null;
  if (!committed && commitKey && Array.isArray(chat.timeline)) {
    for (let i = chat.timeline.length - 1; i >= 0; i--) {
      const entry = chat.timeline[i];
      if (entry?.meta?.deferredCommitKey === commitKey) {
        committed = entry;
        state.committedEntry = entry;
        break;
      }
    }
  }
  if (!committed && state.entryDraft && typeof appendTimelineFn === "function") {
    const draft = clonePlainObject(state.entryDraft) || { ...state.entryDraft };
    if (commitKey) {
      draft.meta = {
        ...(draft.meta && typeof draft.meta === "object" ? draft.meta : {}),
        deferredCommitKey: commitKey,
      };
    }
    committed = appendTimelineFn(draft);
    state.committedEntry = committed || null;
  }

  if (committed?.id) {
    job.ownerEntryId = committed.id;
    if (job.replyToForAnswer && typeof job.replyToForAnswer === "object" && !job.replyToForAnswer.id) {
      job.replyToForAnswer = { ...job.replyToForAnswer, id: committed.id };
    }
  }
  job.deferredOwnerState = null;
  return committed;
}

export function getRemovedQueuedJobText(job) {
  if (!job || typeof job !== "object") return "";
  const draft = job.deferredOwnerState?.entryDraft || job.deferredOwnerEntry?.entryDraft || null;
  if (draft) return String(draft.text ?? "");
  if (typeof job.originalTriggerPrompt === "string" && job.originalTriggerPrompt.length > 0) {
    return job.originalTriggerPrompt;
  }
  return String(job.triggerPrompt || "");
}

export function getRemovedQueuedJobEditPayload(job) {
  const text = getRemovedQueuedJobText(job);
  const draft = job?.deferredOwnerState?.entryDraft || job?.deferredOwnerEntry?.entryDraft || null;
  const rawAttachments = Array.isArray(draft?.attachments) && draft.attachments.length > 0
    ? draft.attachments
    : Array.isArray(job?.attachments) && job.attachments.length > 0
      ? job.attachments
      : [];
  const rawContexts = Array.isArray(job?.deferredOwnerState?.rawComposerContexts) && job.deferredOwnerState.rawComposerContexts.length > 0
    ? job.deferredOwnerState.rawComposerContexts
    : Array.isArray(draft?.composerContexts) && draft.composerContexts.length > 0
      ? draft.composerContexts
      : [];
  return {
    text,
    attachments: rawAttachments.length > 0 ? clonePlainObject(rawAttachments) || [] : [],
    composerContexts: rawContexts.length > 0 ? clonePlainObject(rawContexts) || [] : [],
  };
}
