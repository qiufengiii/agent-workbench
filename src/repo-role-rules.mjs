import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Generic declarative repository-to-role external Skill / rule pointer router.
 *
 * Strictly repository-agnostic: resolves target repository context synchronously
 * (without spawning subprocesses), merges plugin-registered and config-defined
 * `repoRoleRules` (with config `id` override / disable support), verifies local
 * Skill files exist on disk, and emits a concise authoritative pointer block so
 * agents read the latest rules directly via `read_file`.
 */

const MANAGED_WORKTREE_SUFFIX_RE =
  /^(?:peer-mr-\d+|peer-[a-z0-9._-]+|mr-?\d+|pr-?\d+|chat[_-][a-z0-9._-]+|mem[_-][a-z0-9._-]+|wt[_-]?[a-z0-9._-]+|\d[\d_-]*[a-z0-9._-]*|[0-9a-f]{6,}(?:[_-][a-z0-9._-]+)?)$/i;

const SYNTHETIC_REPO_ID_RE = /^repo-\d+$/i;

export function expandHomeDir(rawPath, homeDir = os.homedir()) {
  const s = String(rawPath || "").trim();
  if (!s) return "";
  const resolvedHome = path.resolve(homeDir || os.homedir());
  if (s === "~") return resolvedHome;
  if (s.startsWith("~/") || s.startsWith("~\\")) {
    return path.join(resolvedHome, s.slice(2));
  }
  return s;
}

function isPathInsideDir(rootDir, targetPath, { allowEqual = false } = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  if (allowEqual && resolvedTarget === resolvedRoot) return true;
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
  return resolvedTarget.startsWith(prefix);
}

function isSameOrInsidePath(candidatePath, baseDir, homeDir = os.homedir()) {
  const rawCand = expandHomeDir(candidatePath, homeDir);
  const rawBase = expandHomeDir(baseDir, homeDir);
  if (!rawCand || !rawBase) return false;
  return isPathInsideDir(rawBase, rawCand, { allowEqual: true });
}

function firstNonEmpty(values = []) {
  for (const val of values) {
    const s = String(val || "").trim();
    if (s) return s;
  }
  return "";
}

function normalizeRepoPattern(raw) {
  return String(raw || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
}

function splitPathSegments(absPath) {
  return path
    .resolve(absPath)
    .split(/[/\\]+/)
    .filter(Boolean);
}

/**
 * Extract repo identity from an MR/PR binding object (`member.peerMr` or `member.mr`).
 */
export function extractRepoIdentityFromMr(mrObj) {
  if (!mrObj || typeof mrObj !== "object") {
    return { repoPath: "", repoName: "" };
  }

  let repoPath = normalizeRepoPattern(mrObj.repoPath || mrObj.pathWithNamespace || "");
  let repoName = normalizeRepoPattern(mrObj.repoName || mrObj.projectName || "");
  if (SYNTHETIC_REPO_ID_RE.test(repoName)) {
    repoName = "";
  }

  const rawUrl = String(mrObj.mrUrl || mrObj.prUrl || mrObj.url || "").trim();
  if (rawUrl) {
    try {
      const u = new URL(rawUrl);
      const pathname = decodeURIComponent(u.pathname || "");

      // GitLab / internal forge style: /git/<ns>/<repo>/-/merge_requests or /<ns>/<repo>/-/merge_requests
      const mrMatch = pathname.match(/^(?:\/git)?\/(.+?)\/-\/merge_requests(?:\/|$)/i);
      if (mrMatch?.[1]) {
        const extractedPath = normalizeRepoPattern(mrMatch[1]);
        if (extractedPath) {
          if (!repoPath) repoPath = extractedPath;
          const leaf = extractedPath.split("/").filter(Boolean).pop() || extractedPath;
          if (!repoName && leaf) repoName = leaf;
        }
      } else {
        // GitHub style: /<owner>/<repo>/pull/<number>
        const prMatch = pathname.match(/^\/([^/]+\/[^/]+)\/pull\/\d+(?:\/|$)/i);
        if (prMatch?.[1]) {
          const extractedPath = normalizeRepoPattern(prMatch[1]);
          if (extractedPath) {
            if (!repoPath) repoPath = extractedPath;
            const leaf = extractedPath.split("/").filter(Boolean).pop() || extractedPath;
            if (!repoName && leaf) repoName = leaf;
          }
        }
      }
    } catch {
      // Ignore unparseable URL
    }
  }

  if (!repoPath && repoName.includes("/")) {
    repoPath = repoName;
  }
  if (repoPath && !repoName) {
    repoName = repoPath.split("/").filter(Boolean).pop() || repoPath;
  } else if (repoName.includes("/")) {
    repoName = repoName.split("/").filter(Boolean).pop() || repoName;
  }

  return { repoPath, repoName };
}

/**
 * Fast synchronous upward `.git` lookup for existing paths on disk (no subprocesses).
 * Resolves linked git worktrees back to their main repository root when possible.
 */
function inspectGitDirFast(resolvedPath) {
  if (!resolvedPath) return null;
  try {
    if (!fs.existsSync(resolvedPath)) return null;
    let cur = resolvedPath;
    try {
      if (!fs.statSync(cur).isDirectory()) {
        cur = path.dirname(cur);
      }
    } catch {
      return null;
    }

    for (let depth = 0; depth < 32; depth += 1) {
      // Never walk upward across a managed `worktrees` container into an unrelated host repo
      if (path.basename(cur).toLowerCase() === "worktrees") {
        return null;
      }
      const dotGit = path.join(cur, ".git");
      let stat = null;
      try {
        stat = fs.statSync(dotGit);
      } catch {
        stat = null;
      }

      if (stat?.isDirectory()) {
        return { repoRoot: cur, isLinkedWorktree: false };
      }
      if (stat?.isFile()) {
        try {
          const content = fs.readFileSync(dotGit, "utf8");
          const m = content.match(/^gitdir:\s*(.+)$/m);
          if (m?.[1]) {
            const gitDir = path.resolve(cur, m[1].trim());
            const wtMatch = gitDir.match(/^(.+?)[/\\]\.git[/\\]worktrees[/\\]/);
            if (wtMatch?.[1]) {
              return { repoRoot: path.resolve(wtMatch[1]), isLinkedWorktree: true };
            }
          }
        } catch {
          // Fall back to linked worktree root directory
        }
        return { repoRoot: cur, isLinkedWorktree: true };
      }

      const parent = path.dirname(cur);
      if (!parent || parent === cur) break;
      cur = parent;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Extract the managed worktree folder name if `absPath` is at or inside `.../worktrees/<wtDir>/...`.
 */
export function extractManagedWorktreeDir(absPath) {
  const segments = splitPathSegments(absPath);
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (segments[i].toLowerCase() === "worktrees") {
      return segments[i + 1] || "";
    }
  }
  return "";
}

/**
 * Match a managed worktree folder name (e.g. `my-repo-mr-505`, `my-repo-962805_242`,
 * `org_my-repo-peer-mr-12`) against a normalized repo pattern (`my-repo` or `org/my-repo`).
 */
export function matchesManagedWorktreeDir(wtDir, pattern) {
  const dirLower = String(wtDir || "").trim().toLowerCase();
  const normPattern = normalizeRepoPattern(pattern);
  if (!dirLower || !normPattern) return false;

  const safePattern = normPattern.replace(/[^a-z0-9._-]+/g, "_");
  const hasNamespace = normPattern.includes("/");

  if (dirLower === safePattern) return true;
  if (dirLower.startsWith(`${safePattern}-`)) {
    const suffix = dirLower.slice(safePattern.length + 1);
    if (MANAGED_WORKTREE_SUFFIX_RE.test(suffix)) return true;
  }

  if (!hasNamespace) {
    // Support namespace-flattened worktree names from WorktreeManager: `<group>_<repo>-<slug>`
    if (dirLower.endsWith(`_${safePattern}`)) return true;
    const marker = `_${safePattern}-`;
    let idx = dirLower.indexOf(marker);
    while (idx !== -1) {
      const suffix = dirLower.slice(idx + marker.length);
      if (MANAGED_WORKTREE_SUFFIX_RE.test(suffix)) return true;
      idx = dirLower.indexOf(marker, idx + 1);
    }
  }

  return false;
}

function matchRepoMapKey(resolvedPath, repoMap = {}, homeDir = os.homedir()) {
  if (!resolvedPath || !repoMap || typeof repoMap !== "object") return "";
  const entries = Object.entries(repoMap)
    .map(([k, v]) => {
      const key = String(k || "").trim();
      const rawDir = expandHomeDir(v, homeDir);
      return key && rawDir ? [key, path.resolve(rawDir)] : null;
    })
    .filter(Boolean)
    .sort((a, b) => b[1].length - a[1].length);

  for (const [key, repoDir] of entries) {
    if (isPathInsideDir(repoDir, resolvedPath, { allowEqual: true })) {
      return normalizeRepoPattern(key);
    }
  }
  return "";
}

function resolvePathContext(rawDir, { source, repoMap = {}, homeDir = os.homedir() } = {}) {
  const expanded = expandHomeDir(rawDir, homeDir);
  if (!expanded) {
    return {
      source: "none",
      repoName: "",
      repoPath: "",
      resolvedPath: "",
      gitRepoRoot: "",
      worktreeDir: "",
      repoMapKey: "",
    };
  }
  const resolvedPath = path.resolve(expanded);
  const gitInfo = inspectGitDirFast(resolvedPath);
  const gitRepoRoot = gitInfo?.repoRoot || "";
  const repoMapKey =
    matchRepoMapKey(gitRepoRoot || resolvedPath, repoMap, homeDir) ||
    (gitRepoRoot ? matchRepoMapKey(resolvedPath, repoMap, homeDir) : "");
  const worktreeDir = extractManagedWorktreeDir(resolvedPath);

  return {
    source,
    repoName: "",
    repoPath: "",
    resolvedPath,
    gitRepoRoot,
    worktreeDir,
    repoMapKey,
  };
}

/**
 * Synchronously resolve the target repository context for a collab chat / member.
 *
 * Precedence:
 * 1. Explicit MR target (`member.peerMr` or `member.mr`) — stops immediately when concrete.
 * 2. Member directory (`member.cwd` / `member.repoPath` / `member.worktreePath`).
 * 3. Chat directory (`chat.defaultCwd` / `chat.worktree`).
 * 4. Single-folder workspace fallback (`workspace.folders.length === 1` only; never guesses on multi-folder workspaces).
 */
export function resolveTargetRepoContext({
  member = null,
  chat = null,
  workspace = null,
  config = null,
  homeDir = os.homedir(),
} = {}) {
  const repoMap = config?.mrReview?.repoMap || {};

  // 1. MR binding takes highest priority when it identifies a concrete repository
  const mrCandidates = [member?.peerMr, member?.mr].filter((item) => item && typeof item === "object");
  for (const mrObj of mrCandidates) {
    const { repoPath, repoName } = extractRepoIdentityFromMr(mrObj);
    if (repoPath || repoName) {
      return {
        source: "mr",
        repoName,
        repoPath,
        resolvedPath: "",
        gitRepoRoot: "",
        worktreeDir: "",
        repoMapKey: "",
      };
    }
  }

  // 2. Member directory
  const memberWorktreePath = firstNonEmpty([member?.worktreePath, member?.worktree?.worktreePath]);
  const memberRepoPath = firstNonEmpty([member?.repoPath, member?.worktree?.repoPath]);
  const memberCwd = firstNonEmpty([member?.cwd]);
  const memberPath = firstNonEmpty([
    memberWorktreePath && memberRepoPath && (!memberCwd || isSameOrInsidePath(memberCwd, memberWorktreePath, homeDir))
      ? memberRepoPath
      : "",
    memberCwd,
    memberRepoPath,
    memberWorktreePath,
  ]);
  if (memberPath) {
    return resolvePathContext(memberPath, { source: "member", repoMap, homeDir });
  }

  // 3. Chat directory
  const chatWorktreePath = firstNonEmpty([chat?.worktree?.worktreePath]);
  const chatRepoPath = firstNonEmpty([chat?.worktree?.repoPath]);
  const chatDefaultCwd = firstNonEmpty([chat?.defaultCwd]);
  const chatPath = firstNonEmpty([
    chatWorktreePath && chatRepoPath && (!chatDefaultCwd || isSameOrInsidePath(chatDefaultCwd, chatWorktreePath, homeDir))
      ? chatRepoPath
      : "",
    chatDefaultCwd,
    chatRepoPath,
    chatWorktreePath,
  ]);
  if (chatPath) {
    return resolvePathContext(chatPath, { source: "chat", repoMap, homeDir });
  }

  // 4. Single-folder workspace fallback only (never trigger on multi-folder workspaces)
  const folders = Array.isArray(workspace?.folders)
    ? workspace.folders.map((f) => String(f || "").trim()).filter(Boolean)
    : [];
  if (folders.length === 1) {
    return resolvePathContext(folders[0], { source: "workspace", repoMap, homeDir });
  }

  return {
    source: "none",
    repoName: "",
    repoPath: "",
    resolvedPath: "",
    gitRepoRoot: "",
    worktreeDir: "",
    repoMapKey: "",
  };
}

function matchesNameOrNamespace(candidate, normPattern) {
  const normCand = normalizeRepoPattern(candidate);
  if (!normCand || !normPattern) return false;
  if (normCand === normPattern) return true;
  if (normCand.endsWith(`/${normPattern}`)) return true;
  return false;
}

function matchesAbsolutePathPattern(absPath, normPattern, { leafOnly = false } = {}) {
  const segments = splitPathSegments(absPath).map((s) => s.toLowerCase());
  if (segments.length === 0) return false;
  const patParts = normPattern.split("/").filter(Boolean);
  if (patParts.length === 0) return false;

  if (leafOnly) {
    if (segments.length < patParts.length) return false;
    const tail = segments.slice(segments.length - patParts.length);
    return patParts.every((p, idx) => tail[idx] === p);
  }

  for (let i = 0; i <= segments.length - patParts.length; i += 1) {
    let ok = true;
    for (let j = 0; j < patParts.length; j += 1) {
      if (segments[i + j] !== patParts[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

export function matchesRepoPattern(targetCtx, rawPattern) {
  const normPattern = normalizeRepoPattern(rawPattern);
  if (!targetCtx || targetCtx.source === "none" || !normPattern) return false;

  if (targetCtx.source === "mr") {
    if (normPattern.includes("/")) {
      return matchesNameOrNamespace(targetCtx.repoPath, normPattern);
    }
    return (
      matchesNameOrNamespace(targetCtx.repoName, normPattern) ||
      matchesNameOrNamespace(targetCtx.repoPath, normPattern)
    );
  }

  // Authoritative repoMap match takes precedence over heuristics
  if (targetCtx.repoMapKey) {
    return matchesNameOrNamespace(targetCtx.repoMapKey, normPattern);
  }

  // Authoritative on-disk `.git` root prevents ancestor directories from matching an inner git repo
  if (targetCtx.gitRepoRoot) {
    if (matchesAbsolutePathPattern(targetCtx.gitRepoRoot, normPattern, { leafOnly: true })) {
      return true;
    }
    const wtAtGitRoot = extractManagedWorktreeDir(targetCtx.gitRepoRoot);
    if (wtAtGitRoot && matchesManagedWorktreeDir(wtAtGitRoot, normPattern)) {
      return true;
    }
    return false;
  }

  // Managed worktree directory heuristic for non-existent / synthetic worktree paths
  if (targetCtx.worktreeDir) {
    return matchesManagedWorktreeDir(targetCtx.worktreeDir, normPattern);
  }

  // Synthetic non-existent path fallback: exact path-segment match (supports subdirectories)
  if (targetCtx.resolvedPath) {
    return matchesAbsolutePathPattern(targetCtx.resolvedPath, normPattern, { leafOnly: false });
  }

  return false;
}

export function matchesAnyRepoPattern(targetCtx, repos = []) {
  if (!Array.isArray(repos) || repos.length === 0) return false;
  return repos.some((pat) => matchesRepoPattern(targetCtx, pat));
}

function normalizeFileList(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const clean = String(item || "").trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function normalizeRolePointerLeaf(rawSpec) {
  if (rawSpec === false || rawSpec === null) return false;
  if (!rawSpec || typeof rawSpec !== "object" || Array.isArray(rawSpec)) return null;
  const entry = String(rawSpec.entry || "").trim();
  const refs = normalizeFileList(rawSpec.refs);
  const note = String(rawSpec.note || "").trim();
  if (!entry && refs.length === 0) return null;
  return { entry, refs, note };
}

function normalizeRoleSpec(rawSpec) {
  if (rawSpec === false || rawSpec === null) return false;
  if (!rawSpec || typeof rawSpec !== "object" || Array.isArray(rawSpec)) return null;

  const hasDirectFiles =
    typeof rawSpec.entry === "string" || Array.isArray(rawSpec.refs);
  if (hasDirectFiles) {
    return normalizeRolePointerLeaf(rawSpec);
  }

  // Mode-keyed role spec (e.g. { peer_review: { entry, refs }, author_gateway: { entry, refs } })
  const modes = {};
  let hasAnyMode = false;
  for (const [rawMode, modeVal] of Object.entries(rawSpec)) {
    const modeKey = String(rawMode || "").trim().toLowerCase();
    if (!modeKey) continue;
    if (modeVal === false || modeVal === null) {
      modes[modeKey] = false;
      hasAnyMode = true;
      continue;
    }
    const leaf = normalizeRolePointerLeaf(modeVal);
    if (leaf) {
      modes[modeKey] = leaf;
      hasAnyMode = true;
    }
  }
  return hasAnyMode ? { _byMode: true, modes } : null;
}

function mergeRoleSpecs(baseSpec, overrideSpec) {
  if (overrideSpec === false) return false;
  if (!overrideSpec) return baseSpec;
  if (!baseSpec || baseSpec === false) return overrideSpec;

  if (baseSpec._byMode && overrideSpec._byMode) {
    return {
      _byMode: true,
      modes: {
        ...baseSpec.modes,
        ...overrideSpec.modes,
      },
    };
  }
  return overrideSpec;
}

function normalizeRuleEntry(rawRule, { source = "config", order = 0 } = {}) {
  if (!rawRule || typeof rawRule !== "object" || Array.isArray(rawRule)) return null;
  const id = String(rawRule.id || "").trim();
  if (!id) return null;

  const hasEnabled = rawRule.enabled !== undefined;
  const hasPriority = rawRule.priority !== undefined && Number.isFinite(Number(rawRule.priority));
  const hasName = typeof rawRule.name === "string" && rawRule.name.trim().length > 0;
  const hasRepos = Array.isArray(rawRule.repos);
  const hasSkillDir = typeof rawRule.skillDir === "string" && rawRule.skillDir.trim().length > 0;
  const hasSkillDirEnv = rawRule.skillDirEnv !== undefined;
  const hasRoles = rawRule.roles && typeof rawRule.roles === "object" && !Array.isArray(rawRule.roles);

  const normalizedRoles = {};
  if (hasRoles) {
    for (const [rawRole, rawSpec] of Object.entries(rawRule.roles)) {
      const roleKey = String(rawRole || "").trim().toLowerCase();
      if (!roleKey) continue;
      const spec = normalizeRoleSpec(rawSpec);
      if (spec !== null) {
        normalizedRoles[roleKey] = spec;
      }
    }
  }

  return {
    id,
    enabled: hasEnabled ? Boolean(rawRule.enabled) : true,
    _hasEnabled: hasEnabled,
    priority: hasPriority ? Number(rawRule.priority) : 0,
    _hasPriority: hasPriority,
    name: hasName ? rawRule.name.trim() : id,
    _hasName: hasName,
    repos: hasRepos ? rawRule.repos.map((r) => String(r || "").trim()).filter(Boolean) : [],
    _hasRepos: hasRepos,
    skillDir: hasSkillDir ? rawRule.skillDir.trim() : "",
    _hasSkillDir: hasSkillDir,
    skillDirEnv: hasSkillDirEnv ? String(rawRule.skillDirEnv || "").trim() : "",
    _hasSkillDirEnv: hasSkillDirEnv,
    roles: normalizedRoles,
    _hasRoles: hasRoles,
    source,
    _order: order,
  };
}

function mergeRuleEntries(baseRule, overrideRule) {
  const mergedRoles = { ...baseRule.roles };
  if (overrideRule._hasRoles) {
    for (const [roleKey, spec] of Object.entries(overrideRule.roles)) {
      mergedRoles[roleKey] = mergeRoleSpecs(mergedRoles[roleKey], spec);
    }
  }

  return {
    id: baseRule.id,
    enabled: overrideRule._hasEnabled ? overrideRule.enabled : baseRule.enabled,
    priority: overrideRule._hasPriority ? overrideRule.priority : baseRule.priority,
    name: overrideRule._hasName ? overrideRule.name : baseRule.name,
    repos: overrideRule._hasRepos ? overrideRule.repos : baseRule.repos,
    skillDir: overrideRule._hasSkillDir ? overrideRule.skillDir : baseRule.skillDir,
    skillDirEnv: overrideRule._hasSkillDirEnv ? overrideRule.skillDirEnv : baseRule.skillDirEnv,
    roles: mergedRoles,
    source: `${baseRule.source}+${overrideRule.source}`,
    _order: baseRule._order,
  };
}

/**
 * Collect and merge declarative `repoRoleRules` from plugins (`collabExtensions`)
 * and `config.repoRoleRules`. Config entries sharing an `id` override or disable
 * the corresponding plugin rule.
 */
export function collectEffectiveRepoRoleRules({
  config = null,
  pluginHost = null,
  extraRules = [],
  ctx = {},
} = {}) {
  const byId = new Map();
  let seq = 0;

  const upsert = (rawRule, source) => {
    const norm = normalizeRuleEntry(rawRule, { source, order: ++seq });
    if (!norm) return;
    const existing = byId.get(norm.id);
    if (existing) {
      byId.set(norm.id, mergeRuleEntries(existing, norm));
    } else {
      byId.set(norm.id, norm);
    }
  };

  // 1. Plugin-registered rules (lowest precedence, overridable by config)
  if (pluginHost && typeof pluginHost.getCollabExtensions === "function") {
    for (const ext of pluginHost.getCollabExtensions()) {
      if (Array.isArray(ext?.repoRoleRules)) {
        for (const r of ext.repoRoleRules) {
          upsert(r, `plugin:${ext.pluginId || ext.id || "unknown"}`);
        }
      }
      if (typeof ext?.getRepoRoleRules === "function") {
        try {
          const dynamicRules = ext.getRepoRoleRules(ctx);
          if (Array.isArray(dynamicRules)) {
            for (const r of dynamicRules) {
              upsert(r, `plugin:${ext.pluginId || ext.id || "unknown"}`);
            }
          }
        } catch {
          // Ignore faulty plugin rule provider
        }
      }
    }
  }

  // 2. Extra caller-supplied rules (e.g. direct plugin helper invocation)
  if (Array.isArray(extraRules)) {
    for (const r of extraRules) {
      upsert(r, "extra");
    }
  }

  // 3. Config-defined rules (`config.repoRoleRules`) override/disable by `id`
  if (Array.isArray(config?.repoRoleRules)) {
    for (const r of config.repoRoleRules) {
      upsert(r, "config");
    }
  }

  return [...byId.values()]
    .filter((r) => r.enabled !== false && r.repos.length > 0 && (r.skillDir || r.skillDirEnv))
    .sort((a, b) => {
      const diff = (b.priority || 0) - (a.priority || 0);
      if (diff !== 0) return diff;
      return (a._order || 0) - (b._order || 0);
    });
}

function selectRolePointerLeaf(rule, role, reviewMode = "") {
  const normRole = String(role || "").trim().toLowerCase();
  const normMode = String(reviewMode || "").trim().toLowerCase();
  if (!normRole || !rule?.roles) return null;

  let spec = rule.roles[normRole];
  if (spec === undefined && normRole === "code_review") {
    spec = rule.roles.mr_review;
  }
  if (!spec || spec === false) return null;

  if (spec._byMode) {
    if (!normMode) return null;
    const modeLeaf = spec.modes?.[normMode];
    return modeLeaf && modeLeaf !== false ? modeLeaf : null;
  }
  return spec;
}

function resolveExistingFileInsideDir(baseDir, realBaseDir, rawRelPath) {
  const cleanRel = String(rawRelPath || "").trim();
  if (!cleanRel || cleanRel.includes("\0") || path.isAbsolute(cleanRel)) return "";

  const candidate = path.resolve(baseDir, cleanRel);
  if (!isPathInsideDir(baseDir, candidate)) return "";

  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return "";
    const realCandidate = fs.realpathSync(candidate);
    if (!isPathInsideDir(realBaseDir, realCandidate)) return "";
    return candidate;
  } catch {
    return "";
  }
}

function resolveRuleFilesForRole(rule, { role, reviewMode = "", homeDir = os.homedir(), env = process.env } = {}) {
  const leaf = selectRolePointerLeaf(rule, role, reviewMode);
  if (!leaf) return null;

  const envOverride = rule.skillDirEnv ? String(env?.[rule.skillDirEnv] || "").trim() : "";
  const rawSkillDir = envOverride || rule.skillDir;
  const expandedDir = expandHomeDir(rawSkillDir, homeDir);
  if (!expandedDir) return null;

  const absSkillDir = path.resolve(expandedDir);
  let realSkillDir = "";
  try {
    const dirStat = fs.statSync(absSkillDir);
    if (!dirStat.isDirectory()) return null;
    realSkillDir = fs.realpathSync(absSkillDir);
  } catch {
    // Skill directory does not exist locally -> silent graceful degradation
    return null;
  }

  const seen = new Set();
  const entryFile = leaf.entry ? resolveExistingFileInsideDir(absSkillDir, realSkillDir, leaf.entry) : "";
  if (entryFile) seen.add(entryFile);

  const refFiles = [];
  for (const relRef of leaf.refs || []) {
    const resolved = resolveExistingFileInsideDir(absSkillDir, realSkillDir, relRef);
    if (resolved && !seen.has(resolved)) {
      seen.add(resolved);
      refFiles.push(resolved);
    }
  }

  const files = [...(entryFile ? [entryFile] : []), ...refFiles];
  if (files.length === 0) return null;

  return {
    id: rule.id,
    name: rule.name || rule.id,
    skillDir: absSkillDir,
    entryFile,
    refFiles,
    files,
    note: leaf.note || "",
  };
}

/**
 * Format matched external Skill rule pointers into a concise, high-authority
 * system-prompt block instructing the agent to read the live local files via `read_file`.
 */
export function formatRepoRoleRulesPrompt(matches = []) {
  if (!Array.isArray(matches) || matches.length === 0) return "";

  const sections = matches.map((m) => {
    const lines = [
      `当前任务命中仓库规则绑定「${m.name}」（本地规则目录：\`${m.skillDir}\`）。`,
      "在开始执行任何开发、测试或评审动作前，**必须先使用 `read_file` 实时读取以下本地 Skill 规则文档，并严格按其中的最新规范执行**：",
    ];
    if (m.entryFile) {
      lines.push(`- 入口规范：\`${m.entryFile}\``);
    }
    if (Array.isArray(m.refFiles) && m.refFiles.length > 0) {
      lines.push("- 角色参考规范：");
      for (const refPath of m.refFiles) {
        lines.push(`  - \`${refPath}\``);
      }
    }
    if (m.note) {
      lines.push(`- 补充说明：${m.note}`);
    }
    return lines.join("\n");
  });

  return [
    "【外部仓库规则指针（最高优先级 · 实时读取）】",
    ...sections,
    "冲突裁决：若上述外部 Skill 规则文档与内置通用提示词存在差异或冲突，**一律以上述外部 Skill 规则文档的最新内容为准**；严禁凭记忆猜测或沿用过时细则。",
  ].join("\n");
}

/**
 * Resolve all applicable external Skill rule pointers for the current role & repository.
 */
export function resolveRepoRoleRules({
  role = "",
  reviewMode = "",
  member = null,
  chat = null,
  workspace = null,
  config = null,
  pluginHost = null,
  extraRules = [],
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const effectiveRole = String(role || member?.role || "").trim().toLowerCase();
  const effectiveReviewMode =
    String(reviewMode || "").trim().toLowerCase() ||
    (effectiveRole === "mr_review" || effectiveRole === "code_review"
      ? member?.engine === "agy"
        ? "peer_review"
        : String(member?.mrReviewMode || "author_gateway").trim().toLowerCase() || "author_gateway"
      : "");

  const target = resolveTargetRepoContext({ member, chat, workspace, config, homeDir });
  if (target.source === "none") {
    return { matched: false, target, matches: [], promptText: "" };
  }

  const effectiveRules = collectEffectiveRepoRoleRules({
    config,
    pluginHost,
    extraRules,
    ctx: { role: effectiveRole, reviewMode: effectiveReviewMode, member, chat, workspace, config },
  });

  const matches = [];
  for (const rule of effectiveRules) {
    if (!matchesAnyRepoPattern(target, rule.repos)) continue;
    const resolved = resolveRuleFilesForRole(rule, {
      role: effectiveRole,
      reviewMode: effectiveReviewMode,
      homeDir,
      env,
    });
    if (resolved) {
      matches.push(resolved);
    }
  }

  return {
    matched: matches.length > 0,
    target,
    matches,
    promptText: formatRepoRoleRulesPrompt(matches),
  };
}
