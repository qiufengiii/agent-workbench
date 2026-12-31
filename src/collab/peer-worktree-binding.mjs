/**
 * Isolated worktree binding, read-only extra directory discovery, protected main-repo
 * resolution, and plugin permission-policy extraction for peer MR review members.
 */
import fs from "node:fs";
import path from "node:path";
import { resolveRepoRoleRules } from "../repo-role-rules.mjs";
import { invalidateDirCache, isExistingDir, normalizeWorkspaceFolderPath } from "../workspace-store.mjs";

const tryRealpath = (p) => { try { return p ? fs.realpathSync(p) : ""; } catch { return p || ""; } };

function normalizeComparePath(rawPath) {
  const norm = normalizeWorkspaceFolderPath(rawPath);
  if (!norm) return "";
  try { return fs.realpathSync(norm); } catch {
    const suffix = [];
    for (let cur = norm; cur; ) {
      const parent = path.dirname(cur);
      if (!parent || parent === cur) break;
      suffix.unshift(path.basename(cur));
      cur = parent;
      try { return path.join(fs.realpathSync(cur), ...suffix); } catch {}
    }
    return norm;
  }
}

export function isSameNormalizedWorktreePath(a, b) {
  const na = normalizeComparePath(a);
  const nb = normalizeComparePath(b);
  return Boolean(na && nb && na === nb);
}

function isLinkedWorktreeDir(dirPath, wtMgr = null) {
  if (!dirPath) return false;
  if (typeof wtMgr?.isLinkedWorktree === "function") {
    try { return Boolean(wtMgr.isLinkedWorktree(dirPath)); } catch {}
  }
  try { return fs.statSync(path.join(dirPath, ".git")).isFile(); } catch { return false; }
}

function isInsideManagedWorktrees(dirPath, wtMgr = null) {
  const realTarget = normalizeComparePath(dirPath);
  const realBase = normalizeComparePath(String(wtMgr?.worktreesDir || "").trim());
  return Boolean(realTarget && realBase && (realTarget === realBase || realTarget.startsWith(realBase + path.sep)));
}

function repoNamesMatch(a, b) {
  const la = String(a || "").trim().toLowerCase();
  const lb = String(b || "").trim().toLowerCase();
  return Boolean(la && lb && (la === lb || ((!la.includes("/") || !lb.includes("/")) && path.posix.basename(la) === path.posix.basename(lb))));
}

export function resolveMemberReviewMode(member) {
  const role = String(member?.role || "").trim().toLowerCase();
  if (role !== "mr_review" && role !== "code_review") return "";
  const explicit = String(member?.mrReviewMode || "").trim().toLowerCase();
  if (explicit === "peer_review" || explicit === "author_gateway") return explicit;
  return member?.engine === "mr_gateway" ? "author_gateway" : member?.engine === "agy" ? "peer_review" : "author_gateway";
}

export const isPeerReviewMember = (member) => resolveMemberReviewMode(member) === "peer_review";
export const resolveMemberPermissionProfile = (member) => (isPeerReviewMember(member) ? "peer_review" : "");

function normalizeEntry(raw = {}) {
  const worktreePath = normalizeWorkspaceFolderPath(raw?.worktreePath);
  if (!worktreePath) return null;
  return {
    worktreePath, repoPath: normalizeWorkspaceFolderPath(raw?.repoPath),
    repoId: String(raw?.repoId || "").trim(), mrId: String(raw?.mrId || "").trim(),
    repoName: String(raw?.repoName || "").trim(), sourceBranch: String(raw?.sourceBranch || "").trim(),
    headSha: String(raw?.headSha || "").trim(), ownedWorktree: raw?.ownedWorktree !== false,
    ownerKey: String(raw?.ownerKey || "").trim(), createdAt: Number(raw?.createdAt) > 0 ? Number(raw.createdAt) : Date.now(),
  };
}

const toBinding = (entry, explicitRepoPath = "") => ({
  worktreePath: entry.worktreePath, repoPath: normalizeWorkspaceFolderPath(explicitRepoPath) || entry.repoPath || "",
  ownedWorktree: entry.ownedWorktree !== false, headSha: entry.headSha || "", sourceBranch: entry.sourceBranch || "",
  repoId: entry.repoId || "", mrId: entry.mrId || "", repoName: entry.repoName || "", ownerKey: entry.ownerKey || "",
});

export function recordChatPeerWorktree(chat, entry) {
  if (!chat || typeof chat !== "object") return null;
  const norm = normalizeEntry(entry);
  if (!norm) return null;
  const prev = Array.isArray(chat.peerMrWorktrees) ? chat.peerMrWorktrees : [];
  chat.peerMrWorktrees = prev.filter((item) => {
    if (!item?.worktreePath || isSameNormalizedWorktreePath(item.worktreePath, norm.worktreePath)) return false;
    return !(norm.repoId && norm.mrId && String(item.repoId || "").trim() === norm.repoId && String(item.mrId || "").trim() === norm.mrId);
  });
  chat.peerMrWorktrees.push(norm);
  return norm;
}

export function pruneMissingPeerWorktrees(chat) {
  if (!chat || typeof chat !== "object") return [];
  const pruned = [];
  const seen = new Set();
  for (const raw of Array.isArray(chat.peerMrWorktrees) ? chat.peerMrWorktrees : []) {
    const entry = normalizeEntry(raw);
    if (!entry || !isExistingDir(entry.worktreePath, { bypassCache: true })) continue;
    const key = normalizeComparePath(entry.worktreePath);
    if (key && !seen.has(key)) { seen.add(key); pruned.push(entry); }
  }
  chat.peerMrWorktrees = pruned;
  return pruned;
}

export function clearPeerWorktreeRef(chat, removedPath) {
  if (!chat || !removedPath || !Array.isArray(chat.peerMrWorktrees) || chat.peerMrWorktrees.length === 0) return false;
  invalidateDirCache(removedPath);
  const next = chat.peerMrWorktrees.filter((item) => !isSameNormalizedWorktreePath(item?.worktreePath, removedPath));
  if (next.length === chat.peerMrWorktrees.length) return false;
  chat.peerMrWorktrees = next;
  return true;
}

export function collectPeerWorktreeOccupiedPaths(chat, excludeOwnerId = "") {
  if (!Array.isArray(chat?.peerMrWorktrees)) return [];
  const excludeStr = String(excludeOwnerId || "");
  return chat.peerMrWorktrees.reduce((out, item) => {
    if (excludeStr && String(item?.ownerKey || "").trim() === excludeStr) return out;
    const wtPath = normalizeWorkspaceFolderPath(item?.worktreePath);
    if (wtPath && isExistingDir(wtPath)) out.push(wtPath);
    return out;
  }, []);
}

export function collectCleanupPeerWorktrees(chat) {
  if (!Array.isArray(chat?.peerMrWorktrees)) return [];
  return chat.peerMrWorktrees.reduce((out, raw) => {
    const entry = normalizeEntry(raw);
    if (entry?.ownedWorktree && entry.worktreePath) {
      out.push({ worktreePath: entry.worktreePath, repoPath: entry.repoPath || "", ownedWorktree: true, ownerKey: entry.ownerKey || `${chat.id || "chat"}:peer_mr` });
    }
    return out;
  }, []);
}

export function claimMatchingPeerWorktree(
  chat,
  { repoId = "", mrId = "", repoName = "", sourceBranch = "", explicitWorktreePath = "", explicitCwd = "", explicitRepoPath = "" } = {},
  worktreeManager = null,
) {
  if (!chat || typeof chat !== "object") return null;
  const reqRepoId = String(repoId || "").trim();
  const reqMrId = String(mrId || "").trim();
  const reqRepoName = String(repoName || "").trim();
  const reqBranch = String(sourceBranch || "").trim();
  const reqRepoPath = normalizeWorkspaceFolderPath(explicitRepoPath);
  const list = Array.isArray(chat.peerMrWorktrees) ? chat.peerMrWorktrees : [];

  const candidateRaw =
    String(explicitWorktreePath || "").trim() ||
    (explicitCwd && isExistingDir(explicitCwd) && isLinkedWorktreeDir(explicitCwd, worktreeManager) ? explicitCwd : "");
  const candidate = normalizeWorkspaceFolderPath(candidateRaw);
  if (candidate && isExistingDir(candidate, { bypassCache: true })) {
    const matchIdx = list.findIndex((item) => isSameNormalizedWorktreePath(item?.worktreePath, candidate));
    if (matchIdx >= 0) {
      const [removed] = list.splice(matchIdx, 1);
      chat.peerMrWorktrees = list;
      const entry = normalizeEntry(removed);
      if (entry) return toBinding(entry, reqRepoPath);
    }
    return {
      worktreePath: candidate, repoPath: reqRepoPath, ownedWorktree: isInsideManagedWorktrees(candidate, worktreeManager),
      headSha: "", sourceBranch: reqBranch, repoId: reqRepoId, mrId: reqMrId, repoName: reqRepoName, ownerKey: "",
    };
  }

  const live = [];
  for (let i = 0; i < list.length; i++) {
    const entry = normalizeEntry(list[i]);
    if (entry && isExistingDir(entry.worktreePath, { bypassCache: true })) live.push({ idx: i, entry });
  }
  if (live.length === 0) return null;

  let chosen = reqRepoId && reqMrId ? live.find(({ entry }) => entry.repoId === reqRepoId && entry.mrId === reqMrId) || null : null;
  if (!chosen && reqRepoName && reqBranch) {
    chosen = live.find(({ entry }) => repoNamesMatch(entry.repoName, reqRepoName) && entry.sourceBranch === reqBranch) || null;
  }
  if (!chosen && live.length === 1) {
    const only = live[0];
    const idConflict = Boolean(only.entry.repoId && only.entry.mrId && reqRepoId && reqMrId) && (only.entry.repoId !== reqRepoId || only.entry.mrId !== reqMrId);
    const branchConflict = Boolean(only.entry.sourceBranch && reqBranch && only.entry.sourceBranch !== reqBranch);
    if (!idConflict && !branchConflict) chosen = only;
  }
  if (!chosen) return null;
  list.splice(chosen.idx, 1);
  chat.peerMrWorktrees = list;
  return toBinding(chosen.entry, reqRepoPath);
}

export function bindPeerWorktreeToMember(chat, member, matchOpts = {}, worktreeManager = null) {
  if (!chat || !member) return { bound: null, cwdChanged: false, previousCwd: String(member?.cwd || "") };
  const previousCwd = String(member.cwd || "");
  const hasExplicitWt = Boolean(String(matchOpts?.explicitWorktreePath || "").trim());
  const hasValidCurrentWt = Boolean(member.worktreePath && isExistingDir(member.worktreePath, { bypassCache: true }));
  if (hasValidCurrentWt && !hasExplicitWt) return { bound: null, cwdChanged: false, previousCwd };
  const bound = claimMatchingPeerWorktree(chat, matchOpts, worktreeManager);
  if (!bound) return { bound: null, cwdChanged: false, previousCwd };

  member.worktreePath = bound.worktreePath;
  if (bound.repoPath) member.repoPath = bound.repoPath;
  member.ownedWorktree = Boolean(bound.ownedWorktree);
  member.cwd = bound.worktreePath;
  if (member.peerMr || bound.headSha || bound.sourceBranch || bound.repoId || bound.mrId) {
    const prev = member.peerMr && typeof member.peerMr === "object" ? member.peerMr : {};
    member.peerMr = {
      ...prev,
      repoId: prev.repoId || bound.repoId || "", mrId: prev.mrId || bound.mrId || "",
      repoName: prev.repoName || bound.repoName || (bound.repoPath ? path.basename(bound.repoPath) : ""),
      sourceBranch: prev.sourceBranch || bound.sourceBranch || "",
      ...(bound.headSha ? { headSha: bound.headSha } : {}),
    };
  }
  return { bound, cwdChanged: !isSameNormalizedWorktreePath(previousCwd, bound.worktreePath), previousCwd };
}

export function mergeEffectiveAddDirs({ candidates = [], excludeCwd = "", excludePaths = [] } = {}) {
  const normCwd = normalizeWorkspaceFolderPath(excludeCwd);
  const realCwd = normCwd ? tryRealpath(normCwd) : "";
  const excluded = new Set();
  for (const rawEx of Array.isArray(excludePaths) ? excludePaths : []) {
    const n = normalizeWorkspaceFolderPath(rawEx);
    if (n) { excluded.add(n); excluded.add(tryRealpath(n)); }
  }
  const seen = new Set();
  const out = [];
  for (const rawDir of Array.isArray(candidates) ? candidates : []) {
    const normDir = normalizeWorkspaceFolderPath(rawDir);
    if (!normDir || !isExistingDir(normDir)) continue;
    const realDir = tryRealpath(normDir);
    if (normCwd && (normDir === normCwd || (realCwd && realDir === realCwd))) continue;
    if (excluded.has(normDir) || excluded.has(realDir) || seen.has(normDir) || seen.has(realDir)) continue;
    seen.add(normDir); seen.add(realDir);
    out.push(normDir);
  }
  return out;
}

export function collectMemberExtraReadDirs({ chat = null, member = null, workspace = null, config = null, pluginHost = null, resolvedCwd = "", homeDir = undefined, env = undefined } = {}) {
  const candidates = [];
  if (member) {
    try {
      const ruleRes = resolveRepoRoleRules({
        role: String(member.role || "").trim(), reviewMode: resolveMemberReviewMode(member),
        member, chat, workspace, config: config || {}, pluginHost,
        ...(homeDir !== undefined ? { homeDir } : {}), ...(env !== undefined ? { env } : {}),
      });
      for (const m of Array.isArray(ruleRes?.matches) ? ruleRes.matches : []) { if (m?.skillDir) candidates.push(m.skillDir); }
    } catch {}
    if (member.worktreePath) candidates.push(member.worktreePath);
  }
  for (const entry of Array.isArray(chat?.peerMrWorktrees) ? chat.peerMrWorktrees : []) {
    if (entry?.worktreePath) candidates.push(entry.worktreePath);
  }
  return mergeEffectiveAddDirs({ candidates, excludeCwd: resolvedCwd });
}

export function resolveMemberProtectedPaths(chat, member, effectiveCwd = "") {
  if (!isPeerReviewMember(member)) return [];
  const normCwd = normalizeWorkspaceFolderPath(effectiveCwd);
  const seen = new Set();
  const out = [];
  const addUnique = (raw) => {
    const norm = normalizeWorkspaceFolderPath(raw);
    const key = norm ? normalizeComparePath(norm) : "";
    if (key && !seen.has(key)) { seen.add(key); out.push(norm); }
  };
  for (const raw of [member?.repoPath, chat?.defaultCwd]) {
    const norm = normalizeWorkspaceFolderPath(raw);
    if (norm && !(normCwd && isSameNormalizedWorktreePath(norm, normCwd))) addUnique(norm);
  }
  for (const entry of Array.isArray(chat?.peerMrWorktrees) ? chat.peerMrWorktrees : []) {
    const wt = normalizeWorkspaceFolderPath(entry?.worktreePath);
    const repo = normalizeWorkspaceFolderPath(entry?.repoPath);
    if (wt && repo && !isSameNormalizedWorktreePath(wt, repo)) addUnique(repo);
  }
  return out;
}

export function collectPluginCommandPolicies(pluginHost) {
  if (!pluginHost || typeof pluginHost.getCollabExtensions !== "function") return [];
  try {
    return (pluginHost.getCollabExtensions() || [])
      .map((ext) => ext?.permissionPolicy)
      .filter((p) => p && typeof p === "object" && !Array.isArray(p));
  } catch { return []; }
}
