/**
 * Zero-build native ESM SSE delta state reducers, monotonic stream state store,
 * and debounced focus reporter.
 *
 * Compatible with Node.js `import()` and browser `<script type="module">`.
 */

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const STRIPPED_META_KEYS = new Set(["timeline", "_summary", "timelineCount", "checkpointsCount", "needsResync"]);
const RUNTIME_DIRECT_FIELDS = [
  "busy", "inTurn", "startedAt", "lastActivity", "progress", "planSteps",
  "diffStats", "pendingCount", "pendingJobs", "usage", "compacting",
  "compactingMode", "compactingStartedAt", "depsWarming", "activeBatchId", "verification",
];
const MEMBER_TOP_FIELDS = [
  "currentTask", "status", "label", "specialty", "ownedPaths",
  "effectiveModel", "provider", "lastUsage", "cumulativeUsage",
];

function isPlainObject(value) {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function shallowEqualValue(a, b) {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (let i = 0; i < keysA.length; i++) {
      const k = keysA[i];
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
      if (!Object.is(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

function advanceUpdatedAt(chat, updatedAt) {
  if (updatedAt === undefined || updatedAt === null) return false;
  const numericNext = Number(updatedAt);
  if (Number.isFinite(numericNext) && numericNext > 0) {
    const prev = Number(chat.updatedAt || 0);
    if (!Number.isFinite(prev) || numericNext > prev) {
      chat.updatedAt = numericNext;
      return true;
    }
    return false;
  }
  if (!Object.is(chat.updatedAt, updatedAt)) {
    chat.updatedAt = updatedAt;
    return true;
  }
  return false;
}

function findIndexFromTail(arr, predicate) {
  for (let i = arr.length - 1; i >= 0; i--) {
    if (predicate(arr[i], i)) return i;
  }
  return -1;
}

/** Preserve active client streaming buffers when replacing a member from a coarser snapshot. */
export function mergeMemberStreamingRuntime(prevMember, nextMember) {
  if (!prevMember || !nextMember || typeof prevMember !== "object" || typeof nextMember !== "object") {
    return nextMember;
  }
  const prevRt = prevMember.runtime && typeof prevMember.runtime === "object" ? prevMember.runtime : null;
  const nextRt = nextMember.runtime && typeof nextMember.runtime === "object" ? nextMember.runtime : null;
  const prevActive = Boolean(prevRt && (prevRt.busy || prevRt.inTurn));
  if (!prevActive) return nextMember;
  const nextActive = nextRt
    ? nextRt.busy === undefined && nextRt.inTurn === undefined
      ? true
      : Boolean(nextRt.busy || nextRt.inTurn)
    : true;
  if (!nextActive) return nextMember;

  const prevStartedAt = Number(prevRt.startedAt || 0);
  const nextStartedAt = Number(nextRt?.startedAt || 0);
  if (
    nextRt &&
    Number.isFinite(prevStartedAt) &&
    prevStartedAt > 0 &&
    Number.isFinite(nextStartedAt) &&
    nextStartedAt > prevStartedAt
  ) {
    return { ...nextMember, runtime: { ...nextRt, _streamGapped: false } };
  }

  if (prevRt._streamGapped) {
    if (!nextRt) {
      const cleaned = { ...prevRt, _streamGapped: true };
      delete cleaned.liveStreamingText;
      delete cleaned.liveThinkingText;
      delete cleaned.liveStreamSeq;
      delete cleaned.liveWorkLog;
      return { ...nextMember, runtime: cleaned };
    }
    const hasAuthoritativeStreamFields =
      typeof nextRt.liveStreamingText === "string" &&
      nextRt.liveStreamSeq !== undefined &&
      nextRt.liveStreamSeq !== null &&
      nextRt.liveStreamSeq !== "" &&
      Number.isFinite(Number(nextRt.liveStreamSeq));
    return { ...nextMember, runtime: { ...nextRt, _streamGapped: !hasAuthoritativeStreamFields } };
  }

  const prevSeq = Number(prevRt.liveStreamSeq || 0);
  const nextSeq = Number(nextRt?.liveStreamSeq || 0);
  const incomingSeqOlder = prevSeq > 0 && nextSeq < prevSeq;
  const incomingNewerSeq = prevSeq > 0 && nextSeq > prevSeq;

  let mergedRt = nextRt ? null : { ...prevRt };
  const ensureMerged = () => {
    if (!mergedRt) mergedRt = { ...nextRt };
    return mergedRt;
  };

  if (incomingSeqOlder) {
    ensureMerged().liveStreamSeq = prevSeq;
  }

  const prevText = typeof prevRt.liveStreamingText === "string" ? prevRt.liveStreamingText : "";
  const nextText = typeof nextRt?.liveStreamingText === "string" ? nextRt.liveStreamingText : "";
  const nextCompletesPrevText =
    prevText.length > 0 && nextText.length > prevText.length && nextText.endsWith(prevText);
  if (
    prevText.length > 0 &&
    !nextCompletesPrevText &&
    (incomingSeqOlder || (!incomingNewerSeq && nextText.length < prevText.length))
  ) {
    ensureMerged().liveStreamingText = prevText;
  }

  const prevThink = typeof prevRt.liveThinkingText === "string" ? prevRt.liveThinkingText : "";
  const nextThink = typeof nextRt?.liveThinkingText === "string" ? nextRt.liveThinkingText : "";
  const nextCompletesPrevThink =
    prevThink.length > 0 && nextThink.length > prevThink.length && nextThink.endsWith(prevThink);
  if (
    prevThink.length > 0 &&
    !nextCompletesPrevThink &&
    (incomingSeqOlder || (!incomingNewerSeq && nextThink.length < prevThink.length))
  ) {
    ensureMerged().liveThinkingText = prevThink;
  }

  const prevWorkLogLen = Array.isArray(prevRt.liveWorkLog) ? prevRt.liveWorkLog.length : 0;
  const nextWorkLogLen = Array.isArray(nextRt?.liveWorkLog) ? nextRt.liveWorkLog.length : 0;
  const nextWorkLogFuller = nextWorkLogLen > prevWorkLogLen;
  if (
    prevWorkLogLen > 0 &&
    !nextWorkLogFuller &&
    (nextWorkLogLen === 0 || incomingSeqOlder || (!incomingNewerSeq && nextWorkLogLen < prevWorkLogLen))
  ) {
    ensureMerged().liveWorkLog = prevRt.liveWorkLog;
  }

  if (!mergedRt) return nextMember;
  return { ...nextMember, runtime: mergedRt };
}

/** Merge incoming `members` against `prevMembers`, preserving active streaming runtime fields. */
export function mergeMembersPreservingStreaming(prevMembers, nextMembers) {
  if (!Array.isArray(nextMembers)) return nextMembers;
  if (!Array.isArray(prevMembers) || prevMembers.length === 0) return nextMembers;
  const prevById = new Map();
  for (let i = 0; i < prevMembers.length; i++) {
    const m = prevMembers[i];
    if (m && m.id !== undefined && m.id !== null) {
      prevById.set(String(m.id), m);
    }
  }
  let anyMerged = false;
  const out = nextMembers.map((nextMember) => {
    if (!nextMember || nextMember.id === undefined || nextMember.id === null) return nextMember;
    const prevMember = prevById.get(String(nextMember.id));
    if (!prevMember) return nextMember;
    const merged = mergeMemberStreamingRuntime(prevMember, nextMember);
    if (merged !== nextMember) anyMerged = true;
    return merged;
  });
  return anyMerged ? out : nextMembers;
}

/** Merge a `_summary` payload into a hydrated chat without wiping full-only fields. */
export function mergeSummaryIntoHydratedChat(prev, incoming, { timelineStale = false, mergeMembers = null } = {}) {
  if (!incoming || typeof incoming !== "object") return prev ?? incoming;
  if (!prev || prev._summary || !incoming._summary) return incoming;
  const merged = { ...prev, ...incoming, _summary: false, _timelineStale: Boolean(timelineStale) };
  if (Array.isArray(prev.timeline)) merged.timeline = prev.timeline;
  if (Array.isArray(prev.resources)) merged.resources = prev.resources;
  if (incoming.questionHistory === undefined && Array.isArray(prev.questionHistory)) merged.questionHistory = prev.questionHistory;
  if (incoming.checkpoints === undefined && Array.isArray(prev.checkpoints)) merged.checkpoints = prev.checkpoints;
  if (incoming.activeBrowserQrs === undefined && Array.isArray(prev.activeBrowserQrs)) merged.activeBrowserQrs = prev.activeBrowserQrs;
  if (Array.isArray(incoming.members) && Array.isArray(prev.members)) {
    merged.members = typeof mergeMembers === "function" ? mergeMembers(prev.members, incoming.members) : mergeMembersPreservingStreaming(prev.members, incoming.members);
  } else if (incoming.members === undefined && Array.isArray(prev.members)) {
    merged.members = prev.members;
  }
  for (const k of ["_timelineDirtyRev", "_pendingGapMsgIds", "_timelineUpdatedDuringFetch", "_lastSeenMessageUpdatedAt", "_lastSeenUpdatedMessageId"]) {
    if (prev[k]) merged[k] = prev[k];
  }
  return merged;
}

/** In-place minimal update for top-level chat metadata; never clones `chat.timeline`. */
export function applyChatMetaDelta(chat, patch) {
  if (!chat || typeof chat !== "object" || !patch || typeof patch !== "object") {
    return false;
  }
  let changed = false;
  const keys = Object.keys(patch);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (STRIPPED_META_KEYS.has(key) || UNSAFE_KEYS.has(key)) continue;
    let nextVal = patch[key];
    if (nextVal === undefined) continue;
    if (
      key === "resources" &&
      Array.isArray(nextVal) &&
      nextVal.length === 0 &&
      Array.isArray(chat.resources) &&
      chat.resources.length > 0 &&
      (Boolean(patch._summary) || Number((patch.resourceSummary ?? chat.resourceSummary)?.total || 0) > 0)
    ) continue;
    if (key === "activeBrowserQrs" && !Array.isArray(nextVal)) continue;
    if (key === "members" && Array.isArray(nextVal) && Array.isArray(chat.members)) {
      nextVal = mergeMembersPreservingStreaming(chat.members, nextVal);
    }
    if (shallowEqualValue(chat[key], nextVal)) continue;
    chat[key] = nextVal;
    changed = true;
  }
  return changed;
}

/** Deduplicated append (or in-place replacement by `message.id`) onto `chat.timeline`. */
export function applyMessageAppended(chat, payload = {}) {
  const { message, updatedAt, unreadCount, lastMessagePreview } = payload || {};
  if (!chat || typeof chat !== "object" || !message || typeof message !== "object") {
    return { inserted: false, replaced: false };
  }

  if (!Array.isArray(chat.timeline)) {
    chat.timeline = [];
  }

  const msgId = message.id !== undefined && message.id !== null ? String(message.id) : "";
  let inserted = false;
  let replaced = false;

  if (msgId) {
    const existingIdx = findIndexFromTail(
      chat.timeline,
      (item) => item && item.id !== undefined && item.id !== null && String(item.id) === msgId,
    );
    if (existingIdx >= 0) {
      chat.timeline[existingIdx] = message;
      replaced = true;
    } else {
      chat.timeline.push(message);
      inserted = true;
    }
  } else {
    chat.timeline.push(message);
    inserted = true;
  }

  if (chat.timelineCount !== undefined) {
    if (chat._summary) {
      if (inserted) {
        chat.timelineCount = Number(chat.timelineCount || 0) + 1;
      }
    } else {
      chat.timelineCount = chat.timeline.length;
    }
  }

  advanceUpdatedAt(chat, updatedAt);

  if (unreadCount !== undefined) {
    chat.unreadCount = unreadCount;
  }
  if (lastMessagePreview !== undefined) {
    chat.lastMessagePreview = lastMessagePreview;
  }

  return { inserted, replaced };
}

function mergeObjectInPlace(target, patch) {
  let changed = false;
  const keys = Object.keys(patch);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (UNSAFE_KEYS.has(key)) continue;
    const nextVal = patch[key];
    if (nextVal === undefined) continue;
    if (shallowEqualValue(target[key], nextVal)) continue;
    target[key] = nextVal;
    changed = true;
  }
  return changed;
}

/** Incrementally apply a workLogPatch onto a target liveWorkLog array in place. */
export function applyWorkLogPatch(workLog, workLogPatch) {
  const list = Array.isArray(workLog) ? workLog : [];
  if (!workLogPatch || typeof workLogPatch !== "object") {
    return { changed: false, workLog: list };
  }

  if (Array.isArray(workLogPatch)) {
    let changed = false;
    let current = list;
    for (let i = 0; i < workLogPatch.length; i++) {
      const res = applyWorkLogPatch(current, workLogPatch[i]);
      current = res.workLog;
      if (res.changed) changed = true;
    }
    return { changed, workLog: current };
  }

  if (Array.isArray(workLogPatch.ops)) {
    return applyWorkLogPatch(list, workLogPatch.ops);
  }

  const rawOp = workLogPatch.op || workLogPatch.action || workLogPatch.type;

  // Composite object form: { replace?, update?, append? }
  if (!rawOp) {
    let changed = false;
    let current = list;
    if (Array.isArray(workLogPatch.replace)) {
      current.length = 0;
      for (let i = 0; i < workLogPatch.replace.length; i++) {
        if (workLogPatch.replace[i] != null) current.push(workLogPatch.replace[i]);
      }
      changed = true;
    }
    if (Array.isArray(workLogPatch.update)) {
      for (let i = 0; i < workLogPatch.update.length; i++) {
        const entry = workLogPatch.update[i];
        const res = applyWorkLogPatch(current, {
          op: "update",
          id: entry?.id,
          index: entry?.index,
          patch: entry?.patch,
          item: entry?.patch ? undefined : entry,
        });
        if (res.changed) changed = true;
      }
    }
    if (Array.isArray(workLogPatch.append)) {
      const res = applyWorkLogPatch(current, { op: "append", items: workLogPatch.append });
      if (res.changed) changed = true;
    }
    return { changed, workLog: current };
  }

  const op = String(rawOp).toLowerCase();

  if (op === "replace") {
    const source = Array.isArray(workLogPatch.items)
      ? workLogPatch.items
      : Array.isArray(workLogPatch.entries)
        ? workLogPatch.entries
        : Array.isArray(workLogPatch.workLog)
          ? workLogPatch.workLog
          : null;
    if (!source) return { changed: false, workLog: list };
    const filtered = source.filter((item) => item != null);
    let same = filtered.length === list.length;
    if (same) {
      for (let i = 0; i < filtered.length; i++) {
        if (!shallowEqualValue(list[i], filtered[i])) {
          same = false;
          break;
        }
      }
    }
    if (same) return { changed: false, workLog: list };
    list.length = 0;
    for (let i = 0; i < filtered.length; i++) {
      list.push(filtered[i]);
    }
    return { changed: true, workLog: list };
  }

  if (op === "append") {
    const incoming = [];
    if (Array.isArray(workLogPatch.items)) {
      incoming.push(...workLogPatch.items);
    } else if (Array.isArray(workLogPatch.entries)) {
      incoming.push(...workLogPatch.entries);
    } else if (workLogPatch.item && typeof workLogPatch.item === "object") {
      incoming.push(workLogPatch.item);
    } else if (workLogPatch.entry && typeof workLogPatch.entry === "object") {
      incoming.push(workLogPatch.entry);
    }
    if (incoming.length === 0) return { changed: false, workLog: list };

    let changed = false;
    for (let i = 0; i < incoming.length; i++) {
      const item = incoming[i];
      if (!item || typeof item !== "object") continue;
      const itemId = item.id !== undefined && item.id !== null ? String(item.id) : "";
      if (itemId) {
        const existingIdx = findIndexFromTail(
          list,
          (e) => e && e.id !== undefined && e.id !== null && String(e.id) === itemId,
        );
        if (existingIdx >= 0) {
          if (mergeObjectInPlace(list[existingIdx], item)) {
            changed = true;
          }
          continue;
        }
      }
      list.push(item);
      changed = true;
    }
    return { changed, workLog: list };
  }

  if (op === "set") {
    const nextItem = workLogPatch.item ?? workLogPatch.entry;
    if (!nextItem || typeof nextItem !== "object") return { changed: false, workLog: list };
    const explicitId =
      workLogPatch.id !== undefined && workLogPatch.id !== null
        ? String(workLogPatch.id)
        : nextItem.id !== undefined && nextItem.id !== null
          ? String(nextItem.id)
          : "";
    let idx = -1;
    if (Number.isInteger(workLogPatch.index)) {
      const resolved = workLogPatch.index < 0 ? list.length + workLogPatch.index : workLogPatch.index;
      if (resolved >= 0 && resolved < list.length) idx = resolved;
    }
    if (idx < 0 && explicitId) {
      idx = findIndexFromTail(
        list,
        (e) => e && e.id !== undefined && e.id !== null && String(e.id) === explicitId,
      );
    }
    if (idx >= 0) {
      if (shallowEqualValue(list[idx], nextItem)) return { changed: false, workLog: list };
      list[idx] = nextItem;
      return { changed: true, workLog: list };
    }
    list.push(nextItem);
    return { changed: true, workLog: list };
  }

  if (op === "update") {
    const patchObj = isPlainObject(workLogPatch.patch)
      ? workLogPatch.patch
      : isPlainObject(workLogPatch.item)
        ? workLogPatch.item
        : isPlainObject(workLogPatch.entry)
          ? workLogPatch.entry
          : null;
    if (!patchObj) return { changed: false, workLog: list };

    const explicitId =
      workLogPatch.id !== undefined && workLogPatch.id !== null
        ? String(workLogPatch.id)
        : patchObj.id !== undefined && patchObj.id !== null
          ? String(patchObj.id)
          : "";

    let idx = -1;
    if (explicitId) {
      idx = findIndexFromTail(
        list,
        (e) => e && e.id !== undefined && e.id !== null && String(e.id) === explicitId,
      );
    } else if (Number.isInteger(workLogPatch.index)) {
      const resolved = workLogPatch.index < 0 ? list.length + workLogPatch.index : workLogPatch.index;
      if (resolved >= 0 && resolved < list.length) {
        idx = resolved;
      }
    } else if (list.length > 0) {
      idx = list.length - 1;
    }

    if (idx < 0) {
      // Allow upsert when a full item object is sent via update with an unseen id.
      if ((workLogPatch.item || workLogPatch.entry || workLogPatch.upsert) && explicitId) {
        list.push({ ...patchObj, id: explicitId });
        return { changed: true, workLog: list };
      }
      return { changed: false, workLog: list };
    }

    const target = list[idx];
    if (!target || typeof target !== "object") {
      list[idx] = { ...patchObj };
      return { changed: true, workLog: list };
    }
    const changed = mergeObjectInPlace(target, patchObj);
    return { changed, workLog: list };
  }

  return { changed: false, workLog: list };
}

/** In-place minimal update of a single message in `chat.timeline`. */
export function applyMessageUpdated(chat, payload = {}) {
  const { messageId, id, patch, updatedAt } = payload || {};
  if (!chat || typeof chat !== "object" || !Array.isArray(chat.timeline)) {
    return false;
  }
  if (!patch || typeof patch !== "object") {
    return false;
  }

  const targetId =
    messageId !== undefined && messageId !== null
      ? String(messageId)
      : id !== undefined && id !== null
        ? String(id)
        : patch.id !== undefined && patch.id !== null
          ? String(patch.id)
          : "";
  if (!targetId) return false;

  const idx = findIndexFromTail(
    chat.timeline,
    (item) => item && item.id !== undefined && item.id !== null && String(item.id) === targetId,
  );
  if (idx < 0) return false;

  const target = chat.timeline[idx];
  if (!target || typeof target !== "object") return false;

  let changed = false;
  const keys = Object.keys(patch);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (UNSAFE_KEYS.has(key) || key === "workLogPatch") continue;
    const nextVal = patch[key];
    if (nextVal === undefined) continue;
    if (shallowEqualValue(target[key], nextVal)) continue;
    target[key] = nextVal;
    changed = true;
  }

  if (patch.workLogPatch) {
    if (!Array.isArray(target.workLog)) target.workLog = [];
    const wlRes = applyWorkLogPatch(target.workLog, patch.workLogPatch);
    if (wlRes.changed) changed = true;
  }

  if (advanceUpdatedAt(chat, updatedAt)) {
    changed = true;
  }

  return changed;
}

/** Incrementally merge member progress & `workLogPatch` onto `chat.members[i].runtime`. */
export function applyMemberProgress(chat, payload) {
  if (!chat || typeof chat !== "object" || !Array.isArray(chat.members)) {
    return false;
  }
  if (!payload || typeof payload !== "object") {
    return false;
  }
  const memberId = payload.memberId !== undefined && payload.memberId !== null ? String(payload.memberId) : "";
  if (!memberId) return false;

  const member = chat.members.find((m) => m && String(m.id) === memberId);
  if (!member) return false;

  if (!member.runtime || typeof member.runtime !== "object") {
    member.runtime = { liveWorkLog: [] };
  }
  const rt = member.runtime;
  let changed = false;

  for (let i = 0; i < MEMBER_TOP_FIELDS.length; i++) {
    const field = MEMBER_TOP_FIELDS[i];
    if (payload[field] === undefined) continue;
    if (shallowEqualValue(member[field], payload[field])) continue;
    member[field] = payload[field];
    changed = true;
  }

  const runtimeSource = isPlainObject(payload.runtime) ? payload.runtime : null;

  const prevStartedAt = Number(rt.startedAt || 0);
  const rawIncomingStartedAt =
    runtimeSource && runtimeSource.startedAt !== undefined ? runtimeSource.startedAt : payload.startedAt;
  const incomingStartedAt = Number(rawIncomingStartedAt || 0);
  if (
    Number.isFinite(prevStartedAt) &&
    prevStartedAt > 0 &&
    Number.isFinite(incomingStartedAt) &&
    incomingStartedAt > prevStartedAt
  ) {
    rt.liveStreamingText = "";
    rt.liveThinkingText = "";
    rt.liveStreamSeq = 0;
    rt._streamGapped = false;
    changed = true;
  }

  for (let i = 0; i < RUNTIME_DIRECT_FIELDS.length; i++) {
    const field = RUNTIME_DIRECT_FIELDS[i];
    const nextVal =
      runtimeSource && runtimeSource[field] !== undefined ? runtimeSource[field] : payload[field];
    if (nextVal === undefined) continue;
    if (shallowEqualValue(rt[field], nextVal)) continue;
    rt[field] = nextVal;
    changed = true;
  }

  // Support `activity` alias -> `runtime.lastActivity`
  const activityAlias =
    runtimeSource && runtimeSource.activity !== undefined ? runtimeSource.activity : payload.activity;
  if (
    activityAlias !== undefined &&
    payload.lastActivity === undefined &&
    (!runtimeSource || runtimeSource.lastActivity === undefined)
  ) {
    if (!Object.is(rt.lastActivity, activityAlias)) {
      rt.lastActivity = activityAlias;
      changed = true;
    }
  }

  // Direct `liveWorkLog` replacement if supplied without `workLogPatch`
  const directWorkLog =
    runtimeSource && Array.isArray(runtimeSource.liveWorkLog)
      ? runtimeSource.liveWorkLog
      : Array.isArray(payload.liveWorkLog)
        ? payload.liveWorkLog
        : null;
  if (directWorkLog && !payload.workLogPatch && !(runtimeSource && runtimeSource.workLogPatch)) {
    if (!Array.isArray(rt.liveWorkLog)) rt.liveWorkLog = [];
    const wlRes = applyWorkLogPatch(rt.liveWorkLog, { op: "replace", items: directWorkLog });
    if (wlRes.changed) changed = true;
  }

  const workLogPatch = payload.workLogPatch || (runtimeSource && runtimeSource.workLogPatch);
  if (workLogPatch) {
    if (!Array.isArray(rt.liveWorkLog)) {
      rt.liveWorkLog = [];
    }
    const wlRes = applyWorkLogPatch(rt.liveWorkLog, workLogPatch);
    if (wlRes.changed) changed = true;
  }

  // Reconcile chat-level busy counters when busy state is known
  let busyCount = 0;
  for (let i = 0; i < chat.members.length; i++) {
    if (chat.members[i]?.runtime?.busy) busyCount++;
  }
  const nextBusy = busyCount > 0;
  if (chat.busyCount !== undefined && chat.busyCount !== busyCount) {
    chat.busyCount = busyCount;
    changed = true;
  }
  if (chat.busy !== undefined && chat.busy !== nextBusy) {
    chat.busy = nextBusy;
    changed = true;
  }

  if (advanceUpdatedAt(chat, payload.updatedAt)) {
    changed = true;
  }

  return changed;
}

function toPublicStreamRecord(internal) {
  return {
    chatId: internal.chatId,
    memberId: internal.memberId,
    seq: internal.seq,
    text: internal.text,
    thinking: internal.thinking,
    activity: internal.activity,
    active: internal.active,
    startedAt: internal.startedAt,
    firstTokenAt: internal.firstTokenAt,
  };
}

/**
 * Maintains per-(chatId, memberId) streaming state with monotonic `seq` deduplication
 * and out-of-order protection.
 */
export class StreamStateStore {
  constructor({ now = () => Date.now() } = {}) {
    this._now = typeof now === "function" ? now : () => Date.now();
    /** @type {Map<string, Map<string, object>>} */
    this._chats = new Map();
  }

  get size() {
    let total = 0;
    for (const members of this._chats.values()) {
      total += members.size;
    }
    return total;
  }

  _getOrCreate(chatId, memberId, startedAt = 0) {
    let chatMap = this._chats.get(chatId);
    if (!chatMap) {
      chatMap = new Map();
      this._chats.set(chatId, chatMap);
    }
    let entry = chatMap.get(memberId);
    if (!entry) {
      entry = {
        chatId,
        memberId,
        seq: 0,
        _hasSeq: false,
        text: "",
        thinking: "",
        activity: "",
        active: false,
        startedAt: startedAt || 0,
        firstTokenAt: 0,
      };
      chatMap.set(memberId, entry);
    }
    return entry;
  }

  /**
   * Explicitly start/reset a stream session for `(chatId, memberId)`.
   */
  start(chatId, memberId, { startedAt, activity = "", seq } = {}) {
    const cid = String(chatId || "");
    const mid = String(memberId || "");
    if (!cid || !mid) return null;
    const nowTs = Number.isFinite(Number(startedAt)) && Number(startedAt) > 0 ? Number(startedAt) : this._now();
    const entry = this._getOrCreate(cid, mid, nowTs);
    entry.seq = Number.isFinite(Number(seq)) ? Number(seq) : 0;
    entry._hasSeq = Number.isFinite(Number(seq));
    entry.text = "";
    entry.thinking = "";
    entry.activity = String(activity || "");
    entry.active = true;
    entry.startedAt = nowTs;
    entry.firstTokenAt = 0;
    return toPublicStreamRecord(entry);
  }

  /**
   * Apply an incoming stream delta event with monotonic `seq` protection.
   *
   * @param {object} payload
   * @returns {{ applied: boolean, reason?: string, state: object|null }}
   */
  applyDelta(payload = {}) {
    if (!payload || typeof payload !== "object") {
      return { applied: false, reason: "invalid_payload", state: null };
    }
    const cid = String(payload.chatId || "");
    const mid = String(payload.memberId || "");
    if (!cid || !mid) {
      return { applied: false, reason: "missing_key", state: null };
    }

    const nowTs = Number.isFinite(Number(payload.ts)) && Number(payload.ts) > 0 ? Number(payload.ts) : this._now();
    const existing = this._chats.get(cid)?.get(mid) || null;
    const hasIncomingSeq = payload.seq !== undefined && payload.seq !== null && Number.isFinite(Number(payload.seq));
    const incomingSeq = hasIncomingSeq ? Number(payload.seq) : null;
    const incomingStartedAt =
      Number.isFinite(Number(payload.startedAt)) && Number(payload.startedAt) > 0 ? Number(payload.startedAt) : 0;

    // Detect explicit reset or brand-new turn started after previous finished stream.
    const isNewTurnRestart =
      Boolean(payload.reset) ||
      (existing &&
        !existing.active &&
        incomingStartedAt > 0 &&
        existing.startedAt > 0 &&
        incomingStartedAt > existing.startedAt);

    if (existing && !isNewTurnRestart && hasIncomingSeq && existing._hasSeq) {
      if (incomingSeq === existing.seq) {
        return { applied: false, reason: "duplicate_seq", state: toPublicStreamRecord(existing) };
      }
      if (incomingSeq < existing.seq) {
        return { applied: false, reason: "out_of_order_seq", state: toPublicStreamRecord(existing) };
      }
    }

    const hasIncomingFirstSeq =
      payload.firstSeq !== undefined && payload.firstSeq !== null && Number.isFinite(Number(payload.firstSeq));
    const incomingFirstSeq = hasIncomingFirstSeq ? Number(payload.firstSeq) : 0;
    const isSnapshot = payload.snapshot === true;
    const hasAccumText = typeof payload.accumulatedText === "string";
    const hasAccumThinking = typeof payload.accumulatedThinking === "string";
    const fullText = hasAccumText ? payload.accumulatedText : typeof payload.text === "string" ? payload.text : null;
    const fullThinking = hasAccumThinking
      ? payload.accumulatedThinking
      : typeof payload.thinking === "string"
        ? payload.thinking
        : null;
    const isFullSnapshot = isSnapshot || fullText !== null;

    const hasFirstSeqGap =
      hasIncomingFirstSeq &&
      incomingFirstSeq > 0 &&
      !isNewTurnRestart &&
      !isFullSnapshot &&
      (!existing || !existing._hasSeq || existing.seq === 0
        ? incomingFirstSeq > 1
        : incomingFirstSeq > existing.seq + 1);
    if (hasFirstSeqGap) {
      return { applied: false, reason: "seq_gap", state: existing ? toPublicStreamRecord(existing) : null };
    }

    const entry = this._getOrCreate(cid, mid, incomingStartedAt || nowTs);
    if (isNewTurnRestart) {
      entry.seq = 0;
      entry._hasSeq = false;
      entry.text = "";
      entry.thinking = "";
      entry.activity = "";
      entry.firstTokenAt = 0;
      entry.startedAt = incomingStartedAt || nowTs;
    }

    if (hasIncomingSeq) {
      entry.seq = incomingSeq;
      entry._hasSeq = true;
    } else {
      entry.seq = (entry._hasSeq ? entry.seq : 0) + 1;
      entry._hasSeq = true;
    }

    if (!entry.startedAt) {
      entry.startedAt = incomingStartedAt || nowTs;
    }

    const textDelta =
      typeof payload.textDelta === "string"
        ? payload.textDelta
        : typeof payload.delta === "string" && payload.kind !== "thinking"
          ? payload.delta
          : null;
    const thinkingDelta =
      typeof payload.thinkingDelta === "string"
        ? payload.thinkingDelta
        : typeof payload.delta === "string" && payload.kind === "thinking"
          ? payload.delta
          : null;

    if (fullText !== null) {
      entry.text = fullText;
      if (fullText.length > 0 && !entry.firstTokenAt) {
        entry.firstTokenAt = nowTs;
      }
    } else if (textDelta !== null) {
      entry.text += textDelta;
      if (textDelta.length > 0 && !entry.firstTokenAt) {
        entry.firstTokenAt = nowTs;
      }
    }

    if (fullThinking !== null) {
      entry.thinking = fullThinking;
    } else if (thinkingDelta !== null) {
      entry.thinking += thinkingDelta;
    }

    if (typeof payload.activity === "string") {
      entry.activity = payload.activity;
    }

    const isDone = payload.done === true || payload.active === false || payload.kind === "done";
    if (isDone) {
      entry.active = false;
    } else if (
      payload.active === true ||
      textDelta !== null ||
      thinkingDelta !== null ||
      fullText !== null ||
      fullThinking !== null ||
      typeof payload.activity === "string" ||
      isNewTurnRestart
    ) {
      entry.active = true;
    }

    return { applied: true, state: toPublicStreamRecord(entry) };
  }

  /**
   * Mark a stream as finished without deleting its accumulated text yet.
   */
  finish(chatId, memberId, { seq, ts } = {}) {
    const cid = String(chatId || "");
    const mid = String(memberId || "");
    const entry = this._chats.get(cid)?.get(mid);
    if (!entry) return null;
    if (seq !== undefined && seq !== null && Number.isFinite(Number(seq))) {
      const n = Number(seq);
      if (entry._hasSeq && n < entry.seq) {
        return toPublicStreamRecord(entry);
      }
      entry.seq = n;
      entry._hasSeq = true;
    }
    entry.active = false;
    if (ts !== undefined && !entry.startedAt && Number.isFinite(Number(ts))) {
      entry.startedAt = Number(ts);
    }
    return toPublicStreamRecord(entry);
  }

  get(chatId, memberId) {
    const entry = this._chats.get(String(chatId || ""))?.get(String(memberId || ""));
    return entry ? toPublicStreamRecord(entry) : null;
  }

  /**
   * Clear a single `(chatId, memberId)` stream, or all streams in `chatId` when `memberId` is omitted.
   */
  clear(chatId, memberId) {
    const cid = String(chatId || "");
    if (!cid) return false;
    const chatMap = this._chats.get(cid);
    if (!chatMap) return false;
    if (memberId === undefined || memberId === null || memberId === "") {
      this._chats.delete(cid);
      return true;
    }
    const deleted = chatMap.delete(String(memberId));
    if (chatMap.size === 0) {
      this._chats.delete(cid);
    }
    return deleted;
  }

  /**
   * Reset all stream states across all chats.
   */
  reset() {
    this._chats.clear();
  }

  /**
   * Return active stream snapshots for `chatId` (or across all chats if `chatId` omitted).
   */
  getActiveStreams(chatId) {
    const result = [];
    if (chatId !== undefined && chatId !== null && chatId !== "") {
      const chatMap = this._chats.get(String(chatId));
      if (!chatMap) return result;
      for (const entry of chatMap.values()) {
        if (entry.active) result.push(toPublicStreamRecord(entry));
      }
      return result;
    }
    for (const chatMap of this._chats.values()) {
      for (const entry of chatMap.values()) {
        if (entry.active) result.push(toPublicStreamRecord(entry));
      }
    }
    return result;
  }
}

function normalizeFocusChatIds(input) {
  let rawList = [];
  if (typeof input === "string") {
    rawList = [input];
  } else if (input instanceof Set) {
    rawList = Array.from(input);
  } else if (Array.isArray(input)) {
    rawList = input;
  } else if (input && typeof input === "object" && Array.isArray(input.activeChatIds)) {
    rawList = input.activeChatIds;
  }

  const seen = new Set();
  const normalized = [];
  for (let i = 0; i < rawList.length; i++) {
    const id = String(rawList[i] || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    normalized.push(id);
  }
  normalized.sort();
  return normalized;
}

/**
 * Create a debounced focus reporter that POSTs active chat IDs to `/api/events/focus`
 * and sends zero requests when the focused set has not changed.
 */
export function createFocusReporter({
  postFocusFn = null,
  debounceMs = 120,
  endpoint = "/api/events/focus",
  clientId = "",
  onError = null,
} = {}) {
  const delay = Math.max(0, Number.isFinite(Number(debounceMs)) ? Number(debounceMs) : 120);
  const resolvedPost =
    typeof postFocusFn === "function"
      ? postFocusFn
      : async (payload) => {
          if (typeof fetch !== "function") return null;
          const res = await fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          return res;
        };

  let timer = null;
  let hasReportedOnce = false;
  let lastReportedKey = null;
  let lastReportedIds = [];
  let pendingKey = null;
  let pendingIds = null;
  let currentClientId = String(clientId || "");
  let disposed = false;

  async function dispatchNow() {
    if (disposed || pendingIds === null) return false;
    const idsToSend = pendingIds;
    const keyToSend = pendingKey;
    pendingIds = null;
    pendingKey = null;

    if (hasReportedOnce && keyToSend === lastReportedKey) {
      return false;
    }

    const prevReportedOnce = hasReportedOnce;
    const prevReportedKey = lastReportedKey;
    const prevReportedIds = lastReportedIds;

    hasReportedOnce = true;
    lastReportedKey = keyToSend;
    lastReportedIds = [...idsToSend];

    const body = currentClientId
      ? { activeChatIds: [...idsToSend], clientId: currentClientId }
      : { activeChatIds: [...idsToSend] };

    try {
      await resolvedPost(body);
      return true;
    } catch (err) {
      // Restore previous reported key if no newer report superseded it
      if (lastReportedKey === keyToSend) {
        hasReportedOnce = prevReportedOnce;
        lastReportedKey = prevReportedKey;
        lastReportedIds = prevReportedIds;
      }
      if (typeof onError === "function") {
        onError(err);
      }
      return false;
    }
  }

  function cancelTimer() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function report(activeChatIds, opts = {}) {
    if (disposed) return false;
    if (opts && opts.clientId !== undefined) {
      currentClientId = String(opts.clientId || "");
    } else if (activeChatIds && typeof activeChatIds === "object" && !Array.isArray(activeChatIds) && !(activeChatIds instanceof Set) && activeChatIds.clientId !== undefined) {
      currentClientId = String(activeChatIds.clientId || "");
    }

    const normalized = normalizeFocusChatIds(activeChatIds);
    const nextKey = normalized.join("\0");

    // If focus returned to what server already has, cancel any pending timer and send nothing.
    if (hasReportedOnce && nextKey === lastReportedKey) {
      cancelTimer();
      pendingIds = null;
      pendingKey = null;
      return false;
    }

    pendingIds = normalized;
    pendingKey = nextKey;
    cancelTimer();

    timer = setTimeout(() => {
      timer = null;
      void dispatchNow();
    }, delay);
    return true;
  }

  async function flush() {
    cancelTimer();
    return dispatchNow();
  }

  function reset() {
    cancelTimer();
    hasReportedOnce = false;
    lastReportedKey = null;
    lastReportedIds = [];
    pendingKey = null;
    pendingIds = null;
  }

  function cancel() {
    cancelTimer();
    pendingKey = null;
    pendingIds = null;
  }

  function dispose() {
    disposed = true;
    cancel();
  }

  function getLastReported() {
    return [...lastReportedIds];
  }

  return {
    report,
    flush,
    reset,
    cancel,
    dispose,
    getLastReported,
  };
}

/**
 * Convenience dispatcher routing a parsed SSE delta event to the appropriate reducer.
 */
export function dispatchSseDeltaEvent({ chat = null, streamStore = null, event = "", payload = {} } = {}) {
  switch (event) {
    case "chat_meta_delta":
      return { kind: event, changed: applyChatMetaDelta(chat, payload.patch || payload) };
    case "message_appended":
      return { kind: event, ...applyMessageAppended(chat, payload) };
    case "message_updated":
      return { kind: event, changed: applyMessageUpdated(chat, payload) };
    case "member_progress":
      return { kind: event, changed: applyMemberProgress(chat, payload) };
    case "turn_stream":
    case "stream_delta":
      return {
        kind: event,
        ...(streamStore ? streamStore.applyDelta(payload) : { applied: false, state: null }),
      };
    default:
      return { kind: event, ignored: true };
  }
}

if (typeof window !== "undefined") {
  const ns = (window.WorkbenchModules = window.WorkbenchModules || {});
  const exportsObj = {
    applyChatMetaDelta,
    applyMessageAppended,
    applyMessageUpdated,
    applyMemberProgress,
    applyWorkLogPatch,
    mergeMemberStreamingRuntime,
    mergeMembersPreservingStreaming,
    mergeSummaryIntoHydratedChat,
    StreamStateStore,
    createFocusReporter,
    dispatchSseDeltaEvent,
  };
  Object.assign(ns, exportsObj);
  ns.sseDeltaClient = exportsObj;
}
