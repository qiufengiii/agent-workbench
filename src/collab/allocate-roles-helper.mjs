import { createHash } from "node:crypto";
import path from "node:path";

const TASK_TEXT_FIELDS = ["task", "initialMessage", "message", "prompt", "instructions", "instruction", "description"];
const MAX_SOURCE_ENTRY_RECORDS = 200;

function firstNonEmptyString(...values) {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

const defaultNormalizeProvider = (raw) => String(raw || "").trim().toLowerCase() || "agy";
const defaultSanitizeLabel = (raw) =>
  String(raw ?? "")
    .trim()
    .replace(/[\s()（）[\]【】,，。：:、!?！？;]+/g, "·")
    .replace(/·{2,}/g, "·")
    .replace(/^[·-]+|[·-]+$/g, "")
    .slice(0, 28);
const defaultNormalizeSpecialty = (value) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 80);

function toRawList(raw) {
  return Array.isArray(raw) ? raw : typeof raw === "string" && raw.trim() ? raw.split(/[\n,，;；]+/) : [];
}
function defaultNormalizeOwnedPaths(raw) {
  const seen = new Set();
  const out = [];
  for (const item of toRawList(raw)) {
    const clean = String(item ?? "").trim().slice(0, 200);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 20) break;
  }
  return out;
}
export const normalizePlanTitleForCompare = (raw) => String(raw ?? "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 80);
export function normalizeOwnedPathForCompare(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  let normalized = path.posix.normalize(trimmed.replace(/\\/g, "/"));
  if (normalized.startsWith("./")) normalized = normalized.slice(2);
  while (normalized.length > 1 && normalized.endsWith("/")) normalized = normalized.slice(0, -1);
  return normalized;
}
export function normalizeOwnedPathsForCompare(rawList) {
  const seen = new Set();
  const out = [];
  for (const item of toRawList(rawList)) {
    const norm = normalizeOwnedPathForCompare(item);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}
export function isOwnedPathOverlapping(pathA, pathB) {
  const a = normalizeOwnedPathForCompare(pathA);
  const b = normalizeOwnedPathForCompare(pathB);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a === "/" || b === "/") return a.startsWith("/") && b.startsWith("/");
  if (a === "." || b === ".") return !a.startsWith("/") && !b.startsWith("/");
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}
export function countOwnedPathOverlaps(pathsA, pathsB) {
  const normA = normalizeOwnedPathsForCompare(pathsA);
  const normB = normalizeOwnedPathsForCompare(pathsB);
  return normA.filter((a) => normB.some((b) => isOwnedPathOverlapping(a, b))).length;
}
export const doOwnedPathsOverlap = (pathsA, pathsB) => countOwnedPathOverlaps(pathsA, pathsB) > 0;
export const getRawAllocateWorkers = (action) =>
  Array.isArray(action?.workers) ? action.workers : Array.isArray(action?.roles) ? action.roles : [];
export const extractWorkerTaskText = (raw) =>
  !raw || typeof raw !== "object" ? "" : firstNonEmptyString(...TASK_TEXT_FIELDS.map((key) => raw[key]));
export const isAllocateRolesAction = (action) =>
  Boolean(action && typeof action === "object" && String(action.type || "").trim() === "allocate_roles");

export function extractAllocateRolesMeta(
  action,
  {
    sanitizeLabel = defaultSanitizeLabel,
    normalizeSpecialty = defaultNormalizeSpecialty,
    normalizeOwnedPaths = defaultNormalizeOwnedPaths,
    normalizeProvider = defaultNormalizeProvider,
  } = {},
) {
  const explicitPlanTitle = normalizePlanTitleForCompare(action?.planTitle || action?.title || "");
  const rawWorkers = getRawAllocateWorkers(action).slice(0, 12);
  const explicitLabels = [];
  const labelSeen = new Set();
  const ownedPaths = [];
  const pathSeen = new Set();
  const workerFingerprints = [];

  for (const w of rawWorkers) {
    if (!w || typeof w !== "object") continue;
    const role = String(w.role || "dev").trim().toLowerCase() || "dev";
    const cleanLabel = sanitizeLabel(w.label || w.name || "").toLowerCase();
    if (cleanLabel && !labelSeen.has(cleanLabel)) {
      labelSeen.add(cleanLabel);
      explicitLabels.push(cleanLabel);
    }
    const specialty = normalizeSpecialty(w.specialty || w.focus).toLowerCase();
    const normPaths = normalizeOwnedPathsForCompare(normalizeOwnedPaths(w.ownedPaths)).sort();
    for (const np of normPaths) {
      if (!pathSeen.has(np)) {
        pathSeen.add(np);
        ownedPaths.push(np);
      }
    }
    const task = extractWorkerTaskText(w).replace(/\s+/g, " ").trim();
    const cwd = String(w.cwd || "").trim() ? path.resolve(String(w.cwd).trim()) : "";
    const provider = String(w.provider || "").trim() ? normalizeProvider(w.provider) : "";
    workerFingerprints.push(JSON.stringify({ role, label: cleanLabel, specialty, ownedPaths: normPaths, task, cwd, provider }));
  }

  workerFingerprints.sort();
  const fingerprint = createHash("sha256").update(workerFingerprints.join("\n"), "utf8").digest("hex").slice(0, 24);
  return { explicitPlanTitle, explicitLabels, ownedPaths, fingerprint, workerCount: workerFingerprints.length };
}

export function computeAllocateRolesFingerprint(action, options = {}) {
  return extractAllocateRolesMeta(action, options).fingerprint;
}

function findAllocateMetaConflict(metaA, metaB) {
  if (!metaA || !metaB) return "";
  if (metaA.fingerprint && metaB.fingerprint && metaA.fingerprint === metaB.fingerprint) return "payload 指纹相同";
  if (metaA.explicitPlanTitle && metaB.explicitPlanTitle && metaA.explicitPlanTitle === metaB.explicitPlanTitle) {
    return `planTitle「${metaA.explicitPlanTitle}」重复`;
  }
  if (metaA.explicitLabels.length > 0 && metaB.explicitLabels.length > 0) {
    const labelSetB = new Set(metaB.explicitLabels);
    const hit = metaA.explicitLabels.find((l) => labelSetB.has(l));
    if (hit) return `显式目标 label「${hit}」重叠`;
  }
  if (metaA.ownedPaths.length > 0 && metaB.ownedPaths.length > 0 && doOwnedPathsOverlap(metaA.ownedPaths, metaB.ownedPaths)) {
    return "ownedPaths 路径范围重叠";
  }
  return "";
}

/**
 * Deduplicate `allocate_roles` actions extracted from a single assistant reply:
 * 1) Across multiple fenced blocks, keep only the LAST valid block's `allocate_roles`
 *    (non-`allocate_roles` actions stay intact).
 * 2) Within the winning block/array, deduplicate overlapping `allocate_roles` by
 *    fingerprint, explicit planTitle, explicit worker label, or normalized ownedPaths,
 *    keeping the LAST valid entry.
 */
export function dedupeAllocateRolesActions(actions, blockIndices = [], options = {}) {
  if (!Array.isArray(actions) || actions.length <= 1) return Array.isArray(actions) ? actions : [];
  const allocEntries = [];
  for (let i = 0; i < actions.length; i++) {
    const act = actions[i];
    if (!isAllocateRolesAction(act)) continue;
    const workers = getRawAllocateWorkers(act);
    allocEntries.push({
      idx: i,
      blockIndex: Number.isInteger(blockIndices[i]) ? blockIndices[i] : 0,
      valid: workers.some((w) => w && typeof w === "object"),
      dispatchable: workers.some((w) => Boolean(extractWorkerTaskText(w))),
      meta: extractAllocateRolesMeta(act, options),
    });
  }
  if (allocEntries.length <= 1) return actions;

  const dispatchableEntries = allocEntries.filter((e) => e.dispatchable);
  const validEntries = allocEntries.filter((e) => e.valid);
  const pool = dispatchableEntries.length > 0 ? dispatchableEntries : validEntries.length > 0 ? validEntries : allocEntries;
  const winningBlockIndex = pool.reduce((max, e) => Math.max(max, e.blockIndex), -Infinity);
  const dropIndices = new Set();

  for (const e of allocEntries) {
    if (e.blockIndex !== winningBlockIndex || (pool !== allocEntries && !pool.includes(e))) {
      dropIndices.add(e.idx);
    }
  }
  const survivors = allocEntries.filter((e) => !dropIndices.has(e.idx));
  if (survivors.length > 1) {
    const keptMetas = [];
    for (let i = survivors.length - 1; i >= 0; i--) {
      if (keptMetas.some((kept) => Boolean(findAllocateMetaConflict(survivors[i].meta, kept)))) {
        dropIndices.add(survivors[i].idx);
      } else {
        keptMetas.push(survivors[i].meta);
      }
    }
  }
  return dropIndices.size === 0 ? actions : actions.filter((_, idx) => !dropIndices.has(idx));
}

export function findDuplicateAllocationRecord(records, candidateMeta, { targetMemberIds = [] } = {}) {
  if (!Array.isArray(records) || records.length === 0 || !candidateMeta) return null;
  const candidateIds = new Set(Array.isArray(targetMemberIds) ? targetMemberIds.filter(Boolean) : []);
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i];
    if (!rec || typeof rec !== "object") continue;
    const metaConflict = findAllocateMetaConflict(candidateMeta, rec);
    if (metaConflict) return { record: rec, reason: metaConflict };
    if (candidateIds.size > 0 && Array.isArray(rec.memberIds)) {
      const hitId = rec.memberIds.find((id) => candidateIds.has(id));
      if (hitId) return { record: rec, reason: `目标成员(${hitId})已在本轮派发` };
    }
  }
  return null;
}

export function storeSourceEntryAllocationRecord(storeMap, key, record) {
  if (!(storeMap instanceof Map) || !key || !record) return;
  let list = storeMap.get(key);
  if (!list) {
    list = [];
    storeMap.set(key, list);
  }
  list.push(record);
  while (storeMap.size > MAX_SOURCE_ENTRY_RECORDS) {
    storeMap.delete(storeMap.keys().next().value);
  }
}

export function buildAllocateDedupResult(hit, { planTitle = "", reason = "" } = {}) {
  return {
    type: "allocate_roles",
    ok: false,
    deduplicated: true,
    batchId: hit.record.batchId,
    planTitle,
    reason,
    allocations: [],
    label: "同轮重复 allocate_roles 已忽略",
    summary: `与本轮已派发批次「${hit.record.planTitle || hit.record.batchId}」(${hit.record.batchId}) 重复（${hit.reason}），已跳过`,
  };
}
export function prepareAllocateRolesItems(rawWorkers, opts = {}) {
  const roleTemplates = opts.roleTemplates || {};
  const normSpec = opts.normalizeSpecialty || defaultNormalizeSpecialty;
  const normPaths = opts.normalizeOwnedPaths || defaultNormalizeOwnedPaths;
  const normTask = opts.normalizeCurrentTask || ((v) => String(v ?? "").trim().slice(0, 240));
  const items = [];
  const skippedNotes = [];
  for (const raw of (Array.isArray(rawWorkers) ? rawWorkers : []).slice(0, 12)) {
    if (!raw || typeof raw !== "object") continue;
    const role = roleTemplates[raw.role] ? raw.role : "dev";
    if (role === "moderator" || role === "mr_review") {
      skippedNotes.push(`跳过不支持动态批量分配的角色类型: ${role}`);
      continue;
    }
    const specialty = normSpec(raw.specialty || raw.focus);
    const ownedPaths = normPaths(raw.ownedPaths);
    const taskText = extractWorkerTaskText(raw);
    if (!taskText) {
      const desc = String(raw.label || raw.name || specialty || roleTemplates[role]?.label || role).trim();
      skippedNotes.push(`未启动「${desc}」（缺少 workers[].task 字段）`);
      continue;
    }
    items.push({
      raw, role, roleLabel: roleTemplates[role]?.label || role, label: raw.label || raw.name || "",
      specialty, ownedPaths, taskText, taskSummary: normTask(raw.taskSummary || raw.currentTask || taskText),
      cwd: String(raw.cwd || "").trim(), provider: raw.provider || "",
      reuseIdle: raw.reuseIdle !== false, isolateWorktree: Boolean(raw.isolateWorktree),
    });
  }
  return { items, skippedNotes };
}
export function checkAllocateRolesSpawnCap(members, role, effScaling, pending = { dev: 0, qa: 0, totalDynamic: 0 }) {
  if (!effScaling?.enabled) return { allowed: false, code: "scaling_disabled", reason: "动态扩容已关闭，仅允许复用已有成员" };
  const list = Array.isArray(members) ? members : [];
  const sameRoleCount = list.filter((m) => m.role === role).length;
  const dynamicCount = list.filter((m) => m.dynamic && !m.builtin && m.role !== "moderator").length;
  const pendingSame = role === "dev" ? pending.dev : role === "qa" ? pending.qa : 0;
  if (role === "dev" && sameRoleCount + pendingSame >= effScaling.maxDev) return { allowed: false, code: "role_cap", reason: `研发角色人数已达上限 (${effScaling.maxDev})` };
  if (role === "qa" && sameRoleCount + pendingSame >= effScaling.maxQa) return { allowed: false, code: "role_cap", reason: `测试角色人数已达上限 (${effScaling.maxQa})` };
  if (dynamicCount + pending.totalDynamic >= effScaling.maxTotalDynamic) return { allowed: false, code: "total_cap", reason: `动态分配角色总数已达上限 (${effScaling.maxTotalDynamic})` };
  return { allowed: true, code: "", reason: "" };
}

export function isMemberCompatWithWorker(
  member,
  { role, cwd = "", provider = "", getMemberCwd, normalizeProvider = defaultNormalizeProvider } = {},
) {
  if (!member || member.role !== role || member.engine !== "agy") return false;
  const cleanProvider = String(provider || "").trim().toLowerCase();
  if (cleanProvider && normalizeProvider(member.provider) !== cleanProvider) return false;
  const cleanCwd = String(cwd || "").trim();
  const memberCwd = typeof getMemberCwd === "function" ? String(getMemberCwd(member) || "").trim() : "";
  if (cleanCwd && memberCwd && path.resolve(cleanCwd) !== path.resolve(memberCwd)) return false;
  return true;
}

export function findExactLabelMember(
  members,
  { role, label = "", cwd = "", provider = "", getMemberCwd, sanitizeLabel = defaultSanitizeLabel, normalizeProvider = defaultNormalizeProvider } = {},
) {
  const cleanLabel = sanitizeLabel(label).toLowerCase();
  if (!cleanLabel) return null;
  return (Array.isArray(members) ? members : []).find(
    (m) =>
      isMemberCompatWithWorker(m, { role, cwd, provider, getMemberCwd, normalizeProvider }) &&
      sanitizeLabel(m.label).toLowerCase() === cleanLabel,
  ) || null;
}

export function findBusyOwnedPathsOwner(
  members,
  { role, ownedPaths = [], cwd = "", provider = "", claimedIds = null, isMemberIdle, getMemberCwd, getMemberLoad, normalizeProvider = defaultNormalizeProvider } = {},
) {
  const normReqPaths = normalizeOwnedPathsForCompare(ownedPaths);
  if (normReqPaths.length === 0) return null;
  const claimed = claimedIds instanceof Set ? claimedIds : new Set();
  const matches = [];
  for (let idx = 0; idx < (Array.isArray(members) ? members.length : 0); idx++) {
    const m = members[idx];
    if (!isMemberCompatWithWorker(m, { role, cwd, provider, getMemberCwd, normalizeProvider })) continue;
    if (m.isolateWorktree || m.ownedWorktree) continue;
    const isBusy = typeof isMemberIdle === "function" ? !isMemberIdle(m.id) : false;
    if (!isBusy && !claimed.has(m.id)) continue;
    const overlapCount = countOwnedPathOverlaps(normReqPaths, Array.isArray(m.ownedPaths) ? m.ownedPaths : []);
    if (overlapCount <= 0) continue;
    matches.push({ m, overlapCount, load: typeof getMemberLoad === "function" ? Number(getMemberLoad(m) || 0) : 0, idx });
  }
  if (matches.length === 0) return null;
  matches.sort((a, b) => b.overlapCount - a.overlapCount || a.load - b.load || a.idx - b.idx);
  return matches[0].m;
}

export function selectReusableIdleMember(
  members,
  { role, label = "", specialty = "", ownedPaths = [], cwd = "", provider = "", excludeIds = null, isMemberIdle, getMemberCwd, sanitizeLabel = defaultSanitizeLabel, normalizeSpecialty = defaultNormalizeSpecialty, normalizeProvider = defaultNormalizeProvider } = {},
) {
  const excluded = excludeIds instanceof Set ? excludeIds : new Set();
  const cleanLabel = sanitizeLabel(label).toLowerCase();
  const cleanSpec = normalizeSpecialty(specialty).toLowerCase();
  const cleanCwd = String(cwd || "").trim();
  const cleanProvider = String(provider || "").trim().toLowerCase();
  const normReqPaths = normalizeOwnedPathsForCompare(ownedPaths);

  const candidates = (Array.isArray(members) ? members : []).filter(
    (m) =>
      m.role === role &&
      m.engine === "agy" &&
      !excluded.has(m.id) &&
      (!cleanProvider || normalizeProvider(m.provider) === cleanProvider) &&
      (typeof isMemberIdle === "function" ? isMemberIdle(m.id) : true),
  );
  if (candidates.length === 0) return null;

  const scored = candidates
    .map((m) => {
      let score = 0;
      const mLabel = sanitizeLabel(m.label).toLowerCase();
      const mSpec = normalizeSpecialty(m.specialty).toLowerCase();
      const mCwd = typeof getMemberCwd === "function" ? String(getMemberCwd(m) || "").trim() : "";
      if (cleanCwd && mCwd && path.resolve(cleanCwd) !== path.resolve(mCwd)) {
        if (m.worktreePath || m.cwd) return { m, score: -100 };
      } else if (cleanCwd && mCwd && path.resolve(cleanCwd) === path.resolve(mCwd)) {
        score += 5;
      }
      if (cleanLabel && mLabel === cleanLabel) score += 50;
      if (cleanSpec && mSpec && mSpec === cleanSpec) score += 40;
      else if (cleanSpec && mSpec && (mSpec.includes(cleanSpec) || cleanSpec.includes(mSpec))) score += 20;
      else if (!mSpec) score += 10;
      if (normReqPaths.length > 0 && doOwnedPathsOverlap(normReqPaths, Array.isArray(m.ownedPaths) ? m.ownedPaths : [])) {
        score += 30;
      }
      return { m, score };
    })
    .filter((x) => x.score >= 0)
    .sort((a, b) => b.score - a.score || (a.m.createdAt || 0) - (b.m.createdAt || 0));

  return scored[0]?.m || null;
}

export function selectLeastLoadedMember(
  members,
  { role, label = "", specialty = "", ownedPaths = [], cwd = "", provider = "", extraLoad = null, excludeIds = null, getMemberCwd, getMemberLoad, sanitizeLabel = defaultSanitizeLabel, normalizeSpecialty = defaultNormalizeSpecialty, normalizeProvider = defaultNormalizeProvider } = {},
) {
  const excluded = excludeIds instanceof Set ? excludeIds : new Set();
  const cleanLabel = sanitizeLabel(label).toLowerCase();
  const cleanSpec = normalizeSpecialty(specialty).toLowerCase();
  const cleanCwd = String(cwd || "").trim();
  const cleanProvider = String(provider || "").trim().toLowerCase();
  const normReqPaths = normalizeOwnedPathsForCompare(ownedPaths);

  const candidates = (Array.isArray(members) ? members : []).filter((m) => m.role === role && m.engine === "agy" && !excluded.has(m.id));
  if (candidates.length === 0) return null;

  const scored = candidates.map((m, idx) => {
    const load = (typeof getMemberLoad === "function" ? Number(getMemberLoad(m) || 0) : 0) + (extraLoad instanceof Map ? Number(extraLoad.get(m.id) || 0) : 0);
    const mCwd = typeof getMemberCwd === "function" ? String(getMemberCwd(m) || "").trim() : "";
    const mLabel = sanitizeLabel(m.label).toLowerCase();
    const mSpec = normalizeSpecialty(m.specialty).toLowerCase();
    return {
      m, load, idx,
      cwdMismatch: cleanCwd && mCwd && path.resolve(cleanCwd) !== path.resolve(mCwd) ? 1 : 0,
      providerMismatch: cleanProvider && normalizeProvider(m.provider) !== cleanProvider ? 1 : 0,
      labelMismatch: cleanLabel && mLabel === cleanLabel ? 0 : 1,
      pathMismatch: normReqPaths.length > 0 && doOwnedPathsOverlap(normReqPaths, Array.isArray(m.ownedPaths) ? m.ownedPaths : []) ? 0 : 1,
      specExactMismatch: cleanSpec && mSpec && mSpec === cleanSpec ? 0 : 1,
      specPartialMismatch: cleanSpec && mSpec && (mSpec.includes(cleanSpec) || cleanSpec.includes(mSpec)) ? 0 : 1,
    };
  });
  scored.sort(
    (a, b) =>
      a.cwdMismatch - b.cwdMismatch || a.providerMismatch - b.providerMismatch ||
      a.labelMismatch - b.labelMismatch || a.pathMismatch - b.pathMismatch ||
      a.specExactMismatch - b.specExactMismatch || a.load - b.load ||
      a.specPartialMismatch - b.specPartialMismatch || a.idx - b.idx,
  );
  return scored[0]?.m || null;
}

export function resolveAllocateRolesPlan(
  members,
  items,
  { checkSpawnCap, isMemberIdle, getMemberCwd, getMemberLoad, sanitizeLabel = defaultSanitizeLabel, normalizeSpecialty = defaultNormalizeSpecialty, normalizeProvider = defaultNormalizeProvider } = {},
) {
  const realMembers = Array.isArray(members) ? members : [];
  const virtualSpawns = [];
  const claimedIds = new Set();
  const extraLoad = new Map();
  const pendingSpawns = { dev: 0, qa: 0, totalDynamic: 0 };
  const planned = [];
  const capNotes = [];
  const skippedNotes = [];
  const existingMemberIds = [];

  const allCandidates = () => (virtualSpawns.length > 0 ? [...realMembers, ...virtualSpawns] : realMembers);
  const checkIdle = (id) => (String(id).startsWith("__virtual_spawn_") ? false : typeof isMemberIdle === "function" ? isMemberIdle(id) : true);
  const checkCwd = (m) => (m?.isVirtual ? String(m.cwd || "").trim() : typeof getMemberCwd === "function" ? String(getMemberCwd(m) || "").trim() : "");
  const checkLoad = (m) => (m?.isVirtual ? 0 : typeof getMemberLoad === "function" ? Number(getMemberLoad(m) || 0) : 0);

  for (const item of Array.isArray(items) ? items : []) {
    const candidates = allCandidates();
    let member = null;
    let allocMode = "";

    if (item.label) {
      const exact = findExactLabelMember(candidates, { role: item.role, label: item.label, cwd: item.cwd, provider: item.provider, getMemberCwd: checkCwd, sanitizeLabel, normalizeProvider });
      if (exact) {
        member = exact;
        allocMode = item.reuseIdle && checkIdle(exact.id) && !claimedIds.has(exact.id) ? "reused" : "cap_queued";
      }
    }
    if (!member && !item.isolateWorktree && item.ownedPaths.length > 0) {
      const busyOwner = findBusyOwnedPathsOwner(candidates, { role: item.role, ownedPaths: item.ownedPaths, cwd: item.cwd, provider: item.provider, claimedIds, isMemberIdle: checkIdle, getMemberCwd: checkCwd, getMemberLoad: checkLoad, normalizeProvider });
      if (busyOwner) {
        member = busyOwner;
        allocMode = "cap_queued";
      }
    }
    if (!member && item.reuseIdle) {
      const idle = selectReusableIdleMember(realMembers, { role: item.role, label: item.label, specialty: item.specialty, ownedPaths: item.ownedPaths, cwd: item.cwd, provider: item.provider, excludeIds: claimedIds, isMemberIdle: checkIdle, getMemberCwd: checkCwd, sanitizeLabel, normalizeSpecialty, normalizeProvider });
      if (idle) {
        member = idle;
        allocMode = "reused";
      }
    }
    if (!member) {
      const capCheck = typeof checkSpawnCap === "function" ? checkSpawnCap(item.role, pendingSpawns) : { allowed: true, code: "", reason: "" };
      if (capCheck.allowed) {
        member = { id: `__virtual_spawn_${virtualSpawns.length}__`, role: item.role, engine: "agy", label: sanitizeLabel(item.label), specialty: item.specialty, ownedPaths: [...item.ownedPaths], provider: item.provider ? normalizeProvider(item.provider) : "", cwd: item.cwd || "", isolateWorktree: Boolean(item.isolateWorktree), isVirtual: true };
        virtualSpawns.push(member);
        if (item.role === "dev") pendingSpawns.dev += 1;
        if (item.role === "qa") pendingSpawns.qa += 1;
        pendingSpawns.totalDynamic += 1;
        allocMode = "spawned";
      } else {
        if (capCheck.reason && !capNotes.includes(capCheck.reason)) capNotes.push(capCheck.reason);
        const fallback = selectLeastLoadedMember(allCandidates(), { role: item.role, label: item.label, specialty: item.specialty, ownedPaths: item.ownedPaths, cwd: item.cwd, provider: item.provider, extraLoad, getMemberCwd: checkCwd, getMemberLoad: checkLoad, sanitizeLabel, normalizeSpecialty, normalizeProvider });
        if (!fallback) {
          const skipMsg = `群内暂无可用${item.roleLabel}`;
          if (!skippedNotes.includes(skipMsg)) skippedNotes.push(skipMsg);
          continue;
        }
        member = fallback;
        allocMode = "cap_queued";
      }
    }

    const wasClaimedBefore = claimedIds.has(member.id);
    claimedIds.add(member.id);
    extraLoad.set(member.id, (extraLoad.get(member.id) || 0) + 1);
    if (!member.isVirtual) existingMemberIds.push(member.id);
    planned.push({ item, member, mode: allocMode, wasClaimedBefore });
  }
  return { planned, capNotes, skippedNotes, existingMemberIds };
}
