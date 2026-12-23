import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_WALK_DEPTH = 64;
const WORKTREE_IN_GITDIR_RE = /^(.*[/\\]\.git)[/\\]worktrees[/\\][^/\\]+(?:[/\\].*)?$/;
const STATE_WORKTREE_RE = /^(.*)[/\\]state[/\\]worktrees[/\\]([^/\\]+)(?:[/\\].*)?$/;
const MANAGED_WT_SUFFIX_RE = /-(?:mr-[A-Za-z0-9._-]+|\d{4,}_\d+|\d{6,})$/;

const toPosixSlashes = (p) => String(p || "").replace(/\\/g, "/");

function stripTrailingSlashes(p) {
  const s = toPosixSlashes(p);
  if (!s || s === "/" || /^[A-Za-z]:\/$/.test(s)) return s;
  return s.replace(/\/+$/, "");
}

function safeRealpath(p) {
  if (!p) return "";
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

function safeStat(p) {
  try { return fs.statSync(p); } catch { return null; }
}

function expandHomePrefix(rawPath, homeDir) {
  const s = String(rawPath || "").trim();
  if (!s) return "";
  const home = homeDir || os.homedir();
  if (s === "~") return home;
  return s.startsWith("~/") || s.startsWith("~\\") ? path.join(home, s.slice(2)) : s;
}

function buildHomeCandidates(homeDir) {
  const base = homeDir || os.homedir();
  const list = [stripTrailingSlashes(path.resolve(base))];
  const real = stripTrailingSlashes(safeRealpath(base));
  if (real && !list.includes(real)) list.push(real);
  return list.sort((a, b) => b.length - a.length);
}

/** Format an absolute repository root into a canonical compact projectId ("~/..."). */
export function formatProjectId(repoRoot, options = {}) {
  const raw = String(repoRoot || "").trim();
  if (!raw) return "";
  if (raw === "~" || raw.startsWith("~/")) return stripTrailingSlashes(raw);
  const normalized = stripTrailingSlashes(path.resolve(expandHomePrefix(raw, options.homeDir)));
  for (const h of buildHomeCandidates(options.homeDir)) {
    if (!h) continue;
    if (normalized === h) return "~";
    if (normalized.startsWith(`${h}/`)) return `~/${normalized.slice(h.length + 1)}`;
  }
  return normalized;
}

/** Extract short display label from a projectId or repository path. */
export function formatProjectLabel(projectIdOrRoot) {
  const s = stripTrailingSlashes(String(projectIdOrRoot || "").trim());
  if (!s || s === "~" || s === "/") return s;
  const base = path.posix.basename(s);
  return base.endsWith(".git") && base.length > 4 ? base.slice(0, -4) : base || s;
}

/** Parse a Git linked worktree `.git` file (`gitdir: <path>`) into an absolute path. */
export function parseGitdirPointer(dotGitContent, worktreeDir) {
  for (const line of String(dotGitContent || "").split(/\r?\n/)) {
    const m = /^\s*gitdir\s*:\s*(.+?)\s*$/i.exec(line);
    if (!m?.[1]) continue;
    const rawTarget = m[1].trim();
    return path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(worktreeDir || process.cwd(), rawTarget);
  }
  return "";
}

/** Given a resolved worktree gitdir path, return the owning main repository root. */
export function extractMainRepoFromGitdir(gitdirPath) {
  if (!gitdirPath) return null;
  const absGitdir = path.resolve(gitdirPath);
  const commondirFile = path.join(absGitdir, "commondir");
  let commonGitDir = "";
  if (safeStat(commondirFile)?.isFile()) {
    try {
      const rel = fs.readFileSync(commondirFile, "utf8").trim();
      if (rel) commonGitDir = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(absGitdir, rel);
    } catch {
      commonGitDir = "";
    }
  }
  if (!commonGitDir) {
    const match = WORKTREE_IN_GITDIR_RE.exec(absGitdir);
    if (match?.[1]) commonGitDir = path.resolve(match[1]);
  }
  if (!commonGitDir) return null;
  const realCommon = safeRealpath(commonGitDir);
  if (path.basename(realCommon) === ".git") {
    return { repoRoot: path.dirname(realCommon), commonGitDir: realCommon, isBare: false };
  }
  return { repoRoot: realCommon, commonGitDir: realCommon, isBare: true };
}

function matchRepoFromMap(nameCandidate, repoMap, homeDir) {
  if (!nameCandidate || !repoMap || typeof repoMap !== "object") return "";
  if (repoMap[nameCandidate]) return path.resolve(expandHomePrefix(repoMap[nameCandidate], homeDir));
  for (const [key, val] of Object.entries(repoMap)) {
    if (!val) continue;
    const base = path.basename(String(key));
    if (base === nameCandidate || nameCandidate.startsWith(`${base}-`)) {
      return path.resolve(expandHomePrefix(val, homeDir));
    }
  }
  return "";
}

function inferFromStateWorktreePath(absPath, options = {}) {
  const m = STATE_WORKTREE_RE.exec(absPath);
  if (!m) return null;
  const workbenchRoot = path.resolve(m[1]);
  const wtSegment = m[2];
  const worktreePath = path.join(m[1], "state", "worktrees", wtSegment);
  const homeDir = options.homeDir || os.homedir();
  const knownRoots = (Array.isArray(options.knownRoots) ? options.knownRoots : [])
    .filter(Boolean)
    .map((r) => path.resolve(expandHomePrefix(r, homeDir)))
    .sort((a, b) => path.basename(b).length - path.basename(a).length);

  for (const root of knownRoots) {
    const base = path.basename(root);
    if (base && (wtSegment === base || wtSegment.startsWith(`${base}-`))) {
      return { repoRoot: root, isWorktree: true, worktreePath };
    }
  }
  const mapped = matchRepoFromMap(wtSegment, options.repoMap, homeDir);
  if (mapped) return { repoRoot: mapped, isWorktree: true, worktreePath };

  const stripped = wtSegment.replace(MANAGED_WT_SUFFIX_RE, "");
  if (stripped && stripped === path.basename(workbenchRoot)) {
    return { repoRoot: workbenchRoot, isWorktree: true, worktreePath };
  }
  if (stripped) {
    const sibling = path.join(path.dirname(workbenchRoot), stripped);
    return { repoRoot: safeStat(sibling)?.isDirectory() ? safeRealpath(sibling) : sibling, isWorktree: true, worktreePath };
  }
  return { repoRoot: workbenchRoot, isWorktree: true, worktreePath };
}

function inspectFilesystemGitRoot(startDir) {
  let cur = safeStat(startDir)?.isDirectory() ? safeRealpath(startDir) : path.resolve(startDir);
  if (safeStat(cur)?.isFile()) cur = path.dirname(cur);
  for (let depth = 0; depth < MAX_WALK_DEPTH; depth++) {
    const dotGit = path.join(cur, ".git");
    const st = safeStat(dotGit);
    if (st?.isDirectory()) return { repoRoot: cur, isWorktree: false, worktreePath: "", source: "git-dir" };
    if (st?.isFile()) {
      try {
        const mainInfo = extractMainRepoFromGitdir(parseGitdirPointer(fs.readFileSync(dotGit, "utf8"), cur));
        if (mainInfo?.repoRoot) {
          const isWt = safeRealpath(cur) !== safeRealpath(mainInfo.repoRoot);
          return { repoRoot: mainInfo.repoRoot, isWorktree: isWt, worktreePath: isWt ? cur : "", source: "git-worktree" };
        }
      } catch {
        // Ignore unreadable .git file and keep walking
      }
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return null;
}

/** Resolve any directory or Git linked worktree path into its owning main project group. */
export function resolveProjectGroup(inputPath, options = {}) {
  const rawPath = String(inputPath || "").trim();
  if (!rawPath) {
    return { rawPath: "", repoRoot: "", projectId: "", projectLabel: "", isWorktree: false, worktreePath: "", source: "empty" };
  }
  const homeDir = options.homeDir || os.homedir();
  const absPath = path.resolve(expandHomePrefix(rawPath, homeDir));
  const build = (repoRoot, isWorktree, worktreePath, source) => {
    const projectId = formatProjectId(repoRoot, { homeDir });
    return {
      rawPath,
      repoRoot: stripTrailingSlashes(repoRoot),
      projectId,
      projectLabel: formatProjectLabel(projectId),
      isWorktree: Boolean(isWorktree),
      worktreePath: worktreePath ? stripTrailingSlashes(worktreePath) : "",
      source,
    };
  };

  const fsResult = inspectFilesystemGitRoot(absPath);
  if (fsResult?.repoRoot) return build(fsResult.repoRoot, fsResult.isWorktree, fsResult.worktreePath, fsResult.source);

  const gitdirMatch = WORKTREE_IN_GITDIR_RE.exec(absPath);
  if (gitdirMatch?.[1]) return build(path.dirname(path.resolve(gitdirMatch[1])), true, absPath, "git-worktree");

  const wtFallback = inferFromStateWorktreePath(absPath, { homeDir, repoMap: options.repoMap, knownRoots: options.knownRoots });
  if (wtFallback?.repoRoot) return build(wtFallback.repoRoot, true, wtFallback.worktreePath, "state-worktree");

  return build(safeStat(absPath) ? safeRealpath(absPath) : absPath, false, "", "path");
}

export function resolveProjectIdForPath(inputPath, options = {}) {
  return resolveProjectGroup(inputPath, options).projectId;
}

/** Group chat records by their resolved main repository projectId. */
export function groupChatsByProject(chats, options = {}) {
  const groupMap = new Map();
  const ungrouped = [];
  for (const chat of Array.isArray(chats) ? chats : []) {
    if (!chat || typeof chat !== "object") continue;
    const rawCwd = chat.defaultCwd || chat.cwd || chat.worktreePath || chat.repoRoot || "";
    const resolved = chat.projectId
      ? {
          projectId: String(chat.projectId),
          projectLabel: String(chat.projectLabel || formatProjectLabel(chat.projectId)),
          repoRoot: String(chat.repoRoot || ""),
          isWorktree: Boolean(chat.isWorktree),
        }
      : resolveProjectGroup(rawCwd, options);
    if (!resolved.projectId) { ungrouped.push(chat); continue; }
    let bucket = groupMap.get(resolved.projectId);
    if (!bucket) {
      bucket = { projectId: resolved.projectId, projectLabel: resolved.projectLabel, repoRoot: resolved.repoRoot, chats: [], count: 0, worktreeCount: 0, updatedAt: 0 };
      groupMap.set(resolved.projectId, bucket);
    }
    bucket.chats.push(chat);
    bucket.count += 1;
    if (resolved.isWorktree) bucket.worktreeCount += 1;
    const ts = Number(chat.updatedAt || chat.createdAt || 0);
    if (Number.isFinite(ts) && ts > bucket.updatedAt) bucket.updatedAt = ts;
  }
  const groups = [...groupMap.values()].sort((a, b) => b.updatedAt - a.updatedAt || a.projectLabel.localeCompare(b.projectLabel));
  return { groups, ungrouped };
}
