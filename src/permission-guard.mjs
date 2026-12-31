import os from "node:os";
import path from "node:path";
import {
  EXTENDED_READONLY_GIT_SUBCMDS,
  EXTENDED_READONLY_TOOLS,
  evaluatePeerReviewShellCommand,
  evaluatePluginCommandPolicies,
  extractScopedWritePaths,
  getSortOutputInfo,
  hasUnquotedShellWriteSyntax,
  isPathInside,
  isPeerReviewProfile,
  isReadOnlyAwkArgs,
  isReadOnlyGitSubcommand,
  matchesDangerousPattern,
  stripEnvAssignments,
  stripSafeRedirectsFromTokens,
  tokenizeShellSegment,
  unwrapEnvTokens,
} from "./collab/peer-review-policy.mjs";

export const PERMISSION_MODES = Object.freeze(["readonly", "safe_auto", "full_auto"]);
export const RISK_LEVELS = Object.freeze(["low", "medium", "high", "critical"]);

const DEFAULT_APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_MAX_AUDIT_ENTRIES = 500;

const READONLY_TOOLS = new Set([
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "list_dir",
  "grep_search",
  "find_by_name",
  "glob",
  "read",
  "grep",
  "ls",
  "read_slices",
  "quick_outline",
  "batch_search",
  "search_web",
  "ask_question",
  "update_steps",
  "todo_write",
  "todowrite",
  "update_plan",
  ...EXTENDED_READONLY_TOOLS,
]);

const WRITE_TOOLS = new Set([
  "write_file",
  "write_to_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "delete_file",
  "remove_file",
  "move_file",
  "rename_file",
  "create_file",
  "patch_file",
  "apply_patch",
  "notebook_edit",
  "notebookedit",
  "write",
  "edit",
  "multiedit",
  "file_change",
]);

const SHELL_TOOLS = new Set([
  "run_command",
  "bash",
  "shell",
  "exec",
  "command_execution",
  "terminal",
  "execute_command",
]);

const READONLY_SHELL_CMDS = new Set([
  "ls",
  "ll",
  "la",
  "pwd",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "fd",
  "which",
  "whereis",
  "type",
  "file",
  "stat",
  "du",
  "df",
  "uname",
  "whoami",
  "id",
  "printenv",
  "echo",
  "printf",
  "date",
  "tree",
  "jq",
  "uniq",
  "cut",
  "tr",
  "diff",
  "cmp",
  "ps",
  "lsof",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "true",
  "false",
  "test",
  "[",
  "md5",
  "md5sum",
  "shasum",
  "sha256sum",
]);

const READONLY_GIT_SUBCMDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "blame",
  "describe",
  "shortlog",
  "reflog",
  "cat-file",
  "check-ignore",
  "merge-base",
  ...EXTENDED_READONLY_GIT_SUBCMDS,
]);

const DANGEROUS_COMMAND_PATTERNS = [
  {
    category: "rm_recursive",
    riskLevel: "critical",
    label: "递归删除文件",
    re: /(?:^|[;&|]\s*|&&\s*|\|\|\s*)(?:sudo\s+)?rm\s+(?:[^\n;&|]*\s)?(?:-[a-zA-Z]*r[a-zA-Z]*|--recursive)(?:\s|$)/i,
    reason: "检测到递归删除命令 (rm -r / rm -rf)，可能导致不可逆数据丢失",
  },
  {
    category: "git_force_push",
    riskLevel: "critical",
    label: "Git 强制推送",
    re: /(?:^|[;&|]\s*|&&\s*|\|\|\s*)git\s+(?:-[^\s]+\s+)*push\b[^\n;&|]*(?:\s--force\b|\s--force-with-lease\b|\s-f\b|\s\+[A-Za-z0-9_./-]+)/i,
    reason: "检测到 Git 强制推送命令 (git push --force / -f)，可能覆盖远端分支历史",
  },
  {
    category: "git_hard_reset",
    riskLevel: "high",
    label: "Git 破坏性重置",
    re: /(?:^|[;&|]\s*|&&\s*|\|\|\s*)git\s+(?:-[^\s]+\s+)*(?:reset\s+--hard\b|clean\s+-[a-zA-Z]*f|checkout\s+--\s+\.|restore\s+(?:--staged\s+)?(?:--worktree\s+)?\.|branch\s+-D\b)/i,
    reason: "检测到 Git 破坏性重置/清理命令，可能丢失未提交的工作区改动",
  },
  {
    category: "privilege_escalation",
    riskLevel: "critical",
    label: "提权 / 权限变更",
    re: /(?:^|[;&|]\s*|&&\s*|\|\|\s*)(?:sudo|doas|su\s+-|chmod\s+(?:-R\s+)?777\b|chown\s+-R\b)/i,
    reason: "检测到提权或高危权限变更命令 (sudo / chmod 777 / chown -R)",
  },
  {
    category: "remote_code_exec",
    riskLevel: "critical",
    label: "远程脚本管道执行",
    re: /(?:curl|wget)\b[^\n]*\|\s*(?:sudo\s+)?(?:ba|z|da|k|fi)?sh\b|(?:curl|wget)\b[^\n]*\|\s*(?:python3?|node|perl|ruby)\b/i,
    reason: "检测到从远端下载并直接管道执行脚本 (curl|sh / wget|sh)",
  },
  {
    category: "destructive_system",
    riskLevel: "critical",
    label: "高危系统命令",
    re: /(?:^|[;&|]\s*|&&\s*|\|\|\s*)(?:mkfs(?:\.[a-z0-9]+)?|dd\s+if=|shutdown\b|reboot\b|halt\b|diskutil\s+erase|killall\s+-9|pkill\s+-9|launchctl\s+(?:unload|remove))\b/i,
    reason: "检测到高危系统级破坏命令",
  },
  {
    category: "dangerous_network",
    riskLevel: "high",
    label: "高危网络外发 / 远端操作",
    re: /(?:^|[;&|]\s*|&&\s*|\|\|\s*)(?:(?:curl\b[^\n;&|]*(?:\s(?:-X|--request)\s*(?:POST|PUT|DELETE|PATCH)\b|\s(?:-d|--data|--data-raw|--data-binary|--data-urlencode|-F|--form|-T|--upload-file)\b))|(?:wget\b[^\n;&|]*--post-(?:data|file)\b)|(?:(?:nc|ncat|netcat|socat|scp|sftp|ssh|ngrok|cloudflared)\b)|(?:rsync\b[^\n;&|]*\s[^\s:/]+:))/i,
    reason: "检测到高危网络外发、远端传输或隧道操作",
  },
];

export function normalizePermissionMode(mode, fallback = "safe_auto") {
  const raw = String(mode || "").trim().toLowerCase();
  if (raw === "readonly" || raw === "read_only" || raw === "read-only" || raw === "plan") {
    return "readonly";
  }
  if (raw === "safe_auto" || raw === "safe-auto" || raw === "accept-edits" || raw === "acceptedits") {
    return "safe_auto";
  }
  if (raw === "full_auto" || raw === "full-auto" || raw === "bypass" || raw === "danger-full-access") {
    return "full_auto";
  }
  return fallback;
}

function expandHome(rawPath) {
  const s = String(rawPath || "").trim();
  if (!s) return "";
  if (s === "~") return os.homedir();
  if (s.startsWith("~/")) return path.join(os.homedir(), s.slice(2));
  return s;
}

function resolveTargetPath(targetPath, cwd) {
  const expanded = expandHome(targetPath);
  if (!expanded) return "";
  const base = expandHome(cwd) || process.cwd();
  return path.resolve(base, expanded);
}

function isPathInsideRoots(resolvedTarget, roots = []) {
  if (!resolvedTarget) return true;
  const cleanTarget = path.resolve(resolvedTarget);
  for (const r of roots) {
    if (!r) continue;
    const cleanRoot = path.resolve(expandHome(r));
    if (cleanTarget === cleanRoot || cleanTarget.startsWith(cleanRoot + path.sep)) {
      return true;
    }
  }
  return false;
}

function splitShellSegments(command) {
  const segments = [];
  let cur = "";
  let quote = "";
  let escaped = false;
  const src = String(command || "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      cur += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      cur += ch;
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      i++;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n") {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function isReadOnlyShellSegment(seg) {
  const uw = unwrapEnvTokens(stripSafeRedirectsFromTokens(tokenizeShellSegment(seg)));
  if (uw.unsafe || uw.hasUnsafeEnv) return false;
  if (uw.isEnvOnly) return true;
  const { head: rawHead, rest: rawRest } = stripEnvAssignments(uw.tokens);
  if (!rawHead) return true;
  const head = path.basename(rawHead).toLowerCase();
  const rest = rawRest.map((t) => t.replace(/^["']|["']$/g, ""));
  if (READONLY_SHELL_CMDS.has(head)) return true;
  if (head === "sort") return !getSortOutputInfo(rest).unsafe;
  if (head === "awk") return isReadOnlyAwkArgs(rest);
  if (head === "sed") return !rest.some((a) => a === "-i" || a.startsWith("-i") || a === "--in-place");
  if (head === "find") return !rest.some((a) => ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fls"].includes(a));
  if (head === "git") return isReadOnlyGitSubcommand(rest, READONLY_GIT_SUBCMDS);
  if ((head === "node" || head === "npm" || head === "python3" || head === "python") && rest.length === 1 && (rest[0] === "-v" || rest[0] === "--version")) return true;
  if (head === "gh" || head === "glab") {
    const joined = rest.join(" ").toLowerCase();
    return /\b(?:get|list|status|checks|comments|search|view|diff|read|help|--help)\b/.test(joined) && !/\b(?:send|merge|create|delete|update|put|post|edit|close|comment|review)\b/.test(joined);
  }
  return false;
}

export function isReadOnlyShellCommand(command) {
  const cmd = String(command || "").trim();
  if (!cmd) return true;
  if (hasUnquotedShellWriteSyntax(cmd)) return false;
  const segments = splitShellSegments(cmd);
  return segments.every((seg) => isReadOnlyShellSegment(seg));
}

function globToRegex(pattern) {
  const escaped = String(pattern || "")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "<<<DOUBLESTAR>>>")
    .replace(/\*/g, "[^/\\n]*")
    .replace(/<<<DOUBLESTAR>>>/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

function normalizeRule(rawRule, defaultScope = "global", seq = 0) {
  if (!rawRule) return null;
  if (typeof rawRule === "string") {
    const s = rawRule.trim();
    if (!s) return null;
    if (s.startsWith("tool:")) {
      return { id: `rule_${defaultScope}_${seq}_${s}`, scope: defaultScope, toolName: s.slice(5).trim(), raw: s };
    }
    if (s.startsWith("cmd:") || s.startsWith("command:")) {
      const pat = s.slice(s.indexOf(":") + 1).trim();
      return { id: `rule_${defaultScope}_${seq}_${s}`, scope: defaultScope, commandPattern: pat, raw: s };
    }
    if (s.startsWith("path:")) {
      return { id: `rule_${defaultScope}_${seq}_${s}`, scope: defaultScope, pathPrefix: s.slice(5).trim(), raw: s };
    }
    if (s.startsWith("category:")) {
      return { id: `rule_${defaultScope}_${seq}_${s}`, scope: defaultScope, category: s.slice(9).trim(), raw: s };
    }
    return { id: `rule_${defaultScope}_${seq}_${s}`, scope: defaultScope, pattern: s, raw: s };
  }
  if (typeof rawRule === "object") {
    return {
      id: String(rawRule.id || `rule_${defaultScope}_${Date.now()}_${seq}`),
      scope: String(rawRule.scope || defaultScope),
      ...(rawRule.toolName ? { toolName: String(rawRule.toolName).trim() } : {}),
      ...(rawRule.category ? { category: String(rawRule.category).trim() } : {}),
      ...(rawRule.commandPrefix ? { commandPrefix: String(rawRule.commandPrefix).trim() } : {}),
      ...(rawRule.commandPattern ? { commandPattern: String(rawRule.commandPattern).trim() } : {}),
      ...(rawRule.pathPrefix ? { pathPrefix: String(rawRule.pathPrefix).trim() } : {}),
      ...(rawRule.pattern ? { pattern: String(rawRule.pattern).trim() } : {}),
      ...(rawRule.label ? { label: String(rawRule.label).trim() } : {}),
    };
  }
  return null;
}

function matchRule(rule, ctx) {
  if (!rule) return false;
  let checkedAny = false;

  if (rule.toolName) {
    checkedAny = true;
    const ruleTool = rule.toolName.toLowerCase();
    const ctxTool = String(ctx.toolName || "").toLowerCase();
    if (ruleTool !== "*" && ruleTool !== ctxTool) return false;
  }

  if (rule.category) {
    checkedAny = true;
    if (rule.category.toLowerCase() !== String(ctx.category || "").toLowerCase()) return false;
  }

  if (rule.commandPrefix) {
    checkedAny = true;
    const cmd = String(ctx.command || "").trim().toLowerCase();
    const pref = rule.commandPrefix.trim().toLowerCase();
    if (!cmd || !(cmd === pref || cmd.startsWith(`${pref} `) || cmd.startsWith(`${pref}\t`))) {
      return false;
    }
  }

  if (rule.commandPattern) {
    checkedAny = true;
    const cmd = String(ctx.command || "").trim();
    if (!cmd) return false;
    if (rule.commandPattern.includes("*")) {
      const re = new RegExp(`^${rule.commandPattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "i");
      if (!re.test(cmd)) return false;
    } else if (!cmd.toLowerCase().includes(rule.commandPattern.toLowerCase())) {
      return false;
    }
  }

  if (rule.pathPrefix) {
    checkedAny = true;
    const resolved = ctx.resolvedTargetPath || "";
    if (!resolved) return false;
    const normPrefix = path.resolve(expandHome(rule.pathPrefix));
    if (rule.pathPrefix.includes("*")) {
      if (!globToRegex(normPrefix).test(resolved)) return false;
    } else if (!(resolved === normPrefix || resolved.startsWith(normPrefix + path.sep))) {
      return false;
    }
  }

  if (rule.pattern) {
    checkedAny = true;
    const haystack = [ctx.toolName, ctx.command, ctx.resolvedTargetPath, ctx.targetPath, ctx.category]
      .filter(Boolean)
      .join(" ");
    if (rule.pattern.includes("*")) {
      const re = new RegExp(rule.pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*"), "i");
      if (!re.test(haystack)) return false;
    } else if (!haystack.toLowerCase().includes(rule.pattern.toLowerCase())) {
      return false;
    }
  }

  return checkedAny;
}

function buildCommandPrefix(command) {
  const tokens = String(command || "").trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return "";
  if (tokens[0] === "git" && tokens[1]) return `${tokens[0]} ${tokens[1]}`;
  if (tokens[0] === "sudo" && tokens[1]) return `${tokens[0]} ${tokens[1]}`;
  return tokens[0];
}

function buildActionSummary({ toolName, command, targetPath }) {
  if (command) {
    const clean = String(command).replace(/\s+/g, " ").trim();
    return clean.length > 180 ? `${clean.slice(0, 177)}...` : clean;
  }
  if (targetPath) {
    return `${toolName || "file"}: ${targetPath}`;
  }
  return String(toolName || "action");
}

function clonePublicRecord(rec) {
  return {
    ...rec,
    ...(rec.suggestedRule ? { suggestedRule: { ...rec.suggestedRule } } : { suggestedRule: null }),
  };
}

export class PermissionGuard {
  constructor({
    onEvent = null,
    globalAllowRules = [],
    globalDenyRules = [],
    defaultTimeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS,
    maxAuditEntries = DEFAULT_MAX_AUDIT_ENTRIES,
  } = {}) {
    this._onEvent = typeof onEvent === "function" ? onEvent : null;
    this._defaultTimeoutMs = Number(defaultTimeoutMs) > 0 ? Number(defaultTimeoutMs) : DEFAULT_APPROVAL_TIMEOUT_MS;
    this._maxAuditEntries = Math.max(20, Number(maxAuditEntries) || DEFAULT_MAX_AUDIT_ENTRIES);

    this._seq = 0;
    this._ruleSeq = 0;
    this._globalAllowRules = [];
    this._globalDenyRules = [];
    this._sessionAllowRules = new Map(); // chatId -> Rule[]
    this._sessionDenyRules = new Map(); // chatId -> Rule[]
    this._pendingByChat = new Map(); // chatId -> Map<reqId, PendingEntry>
    this._auditLog = [];

    for (const r of Array.isArray(globalAllowRules) ? globalAllowRules : []) {
      this.addGlobalRule("allow", r);
    }
    for (const r of Array.isArray(globalDenyRules) ? globalDenyRules : []) {
      this.addGlobalRule("deny", r);
    }
  }

  _emit(event) {
    if (!this._onEvent) return;
    try {
      this._onEvent(event);
    } catch {
      // Ignore event listener errors
    }
  }

  _recordAudit(entry) {
    this._auditLog.push({
      id: `audit_${Date.now()}_${++this._seq}`,
      timestamp: Date.now(),
      ...entry,
    });
    if (this._auditLog.length > this._maxAuditEntries) {
      this._auditLog.splice(0, this._auditLog.length - this._maxAuditEntries);
    }
  }

  // ==================== Rule Management ====================

  addGlobalRule(type, rawRule) {
    const norm = normalizeRule(rawRule, "global", ++this._ruleSeq);
    if (!norm) return null;
    const list = type === "deny" ? this._globalDenyRules : this._globalAllowRules;
    list.push(norm);
    return { ...norm };
  }

  removeGlobalRule(type, ruleId) {
    const list = type === "deny" ? this._globalDenyRules : this._globalAllowRules;
    const idx = list.findIndex((r) => r.id === ruleId);
    if (idx < 0) return false;
    list.splice(idx, 1);
    return true;
  }

  getGlobalRules() {
    return {
      allowRules: this._globalAllowRules.map((r) => ({ ...r })),
      denyRules: this._globalDenyRules.map((r) => ({ ...r })),
    };
  }

  addSessionRule(chatId, type, rawRule) {
    const cid = String(chatId || "").trim();
    if (!cid) return null;
    const norm = normalizeRule(rawRule, "session", ++this._ruleSeq);
    if (!norm) return null;
    const map = type === "deny" ? this._sessionDenyRules : this._sessionAllowRules;
    let list = map.get(cid);
    if (!list) {
      list = [];
      map.set(cid, list);
    }
    list.push(norm);
    return { ...norm };
  }

  removeSessionRule(chatId, type, ruleId) {
    const cid = String(chatId || "").trim();
    const map = type === "deny" ? this._sessionDenyRules : this._sessionAllowRules;
    const list = map.get(cid);
    if (!list) return false;
    const idx = list.findIndex((r) => r.id === ruleId);
    if (idx < 0) return false;
    list.splice(idx, 1);
    return true;
  }

  clearSessionRules(chatId) {
    const cid = String(chatId || "").trim();
    if (!cid) return;
    this._sessionAllowRules.delete(cid);
    this._sessionDenyRules.delete(cid);
  }

  getSessionRules(chatId) {
    const cid = String(chatId || "").trim();
    return {
      allowRules: (this._sessionAllowRules.get(cid) || []).map((r) => ({ ...r })),
      denyRules: (this._sessionDenyRules.get(cid) || []).map((r) => ({ ...r })),
    };
  }

  getAuditLog(chatId = "") {
    const cid = String(chatId || "").trim();
    const list = cid ? this._auditLog.filter((e) => e.chatId === cid) : this._auditLog;
    return list.map((e) => ({ ...e }));
  }

  clearAuditLog() {
    this._auditLog = [];
  }

  // ==================== Policy Evaluation ====================

  evaluateAction({
    chatId = "",
    memberId = "",
    memberRole = "",
    memberReviewMode = "",
    permissionProfile = "",
    cwd = process.cwd(),
    allowedRoots = [],
    protectedPaths = [],
    extraReadRoots = [],
    pluginCommandPolicies = [],
    mode = "safe_auto",
    toolName = "",
    command = "",
    targetPath = "",
  } = {}) {
    const cleanChatId = String(chatId || "").trim();
    const normMode = normalizePermissionMode(mode, "safe_auto");
    const cleanTool = String(toolName || "").trim();
    const lowerTool = cleanTool.toLowerCase();
    const cleanCmd = String(command || "").trim();
    const cleanTarget = String(targetPath || "").trim();
    const effectiveCwd = expandHome(cwd) || process.cwd();
    const roots = [effectiveCwd, ...(Array.isArray(allowedRoots) ? allowedRoots : [])].filter(Boolean);
    const cleanProtectedPaths = (Array.isArray(protectedPaths) ? protectedPaths : []).filter(Boolean);
    void extraReadRoots; // Read-only roots are intentionally excluded from writable `roots`.
    const resolvedTargetPath = cleanTarget ? resolveTargetPath(cleanTarget, effectiveCwd) : "";
    const summary = buildActionSummary({ toolName: cleanTool, command: cleanCmd, targetPath: cleanTarget });
    const isPeerReview = normMode === "readonly" && isPeerReviewProfile({ memberReviewMode, permissionProfile });

    const isShell = SHELL_TOOLS.has(lowerTool) || (!cleanTool && Boolean(cleanCmd));
    const isWriteTool = WRITE_TOOLS.has(lowerTool);
    const isReadOnlyTool = READONLY_TOOLS.has(lowerTool) && !cleanCmd;

    // 1. Classify risk / category
    let riskLevel = "low";
    let category = isReadOnlyTool ? "read" : isWriteTool ? "workspace_write" : "command";
    let reason = "常规操作，符合当前权限策略";
    let isHighRisk = false;
    let outsidePathFound = "";

    // Check dangerous command patterns first
    if (cleanCmd) {
      for (const pat of DANGEROUS_COMMAND_PATTERNS) {
        if (matchesDangerousPattern(pat, cleanCmd, splitShellSegments)) {
          isHighRisk = true;
          riskLevel = pat.riskLevel;
          category = pat.category;
          reason = pat.reason;
          break;
        }
      }
      // Also check shell command write/delete targets outside workspace or inside protectedPaths
      if (!isHighRisk) {
        const writePaths = extractScopedWritePaths(cleanCmd, effectiveCwd, splitShellSegments, READONLY_GIT_SUBCMDS);
        for (const resolvedWp of writePaths) {
          if (cleanProtectedPaths.length > 0 && isPathInside(resolvedWp, cleanProtectedPaths)) {
            return { decision: "deny", allowed: false, requiresApproval: false, denied: true, mode: normMode, riskLevel: "high", category: "protected_path", reason: `硬拒绝修改/删除受保护路径: ${resolvedWp}`, matchedRule: null, suggestedRule: null, auditLogged: false, summary };
          }
          if (resolvedWp && !isPathInsideRoots(resolvedWp, roots)) {
            isHighRisk = true;
            riskLevel = "high";
            category = "outside_workspace";
            outsidePathFound = resolvedWp;
            reason = `命令尝试修改工作区外路径: ${resolvedWp}`;
            break;
          }
        }
      }
    }

    // Hard-deny write tools targeting protectedPaths regardless of mode or allow rules
    if (isWriteTool && resolvedTargetPath && cleanProtectedPaths.length > 0 && isPathInside(resolvedTargetPath, cleanProtectedPaths)) {
      return { decision: "deny", allowed: false, requiresApproval: false, denied: true, mode: normMode, riskLevel: "high", category: "protected_path", reason: `硬拒绝写入受保护路径: ${resolvedTargetPath}`, matchedRule: null, suggestedRule: null, auditLogged: false, summary };
    }

    // Check write tool targeting outside workspace
    if (!isHighRisk && isWriteTool && resolvedTargetPath && !isPathInsideRoots(resolvedTargetPath, roots)) {
      isHighRisk = true;
      riskLevel = "high";
      category = "outside_workspace";
      outsidePathFound = resolvedTargetPath;
      reason = `尝试写入工作区外路径: ${resolvedTargetPath}`;
    }

    const matchCtx = {
      toolName: cleanTool || (isShell ? "run_command" : ""),
      command: cleanCmd,
      targetPath: cleanTarget,
      resolvedTargetPath: outsidePathFound || resolvedTargetPath,
      category,
    };

    // 2. Explicit Deny Rules (Session -> Global) ALWAYS win
    const sessionDenies = cleanChatId ? this._sessionDenyRules.get(cleanChatId) || [] : [];
    for (const rule of [...sessionDenies, ...this._globalDenyRules]) {
      if (matchRule(rule, matchCtx)) {
        return {
          decision: "deny",
          allowed: false,
          requiresApproval: false,
          denied: true,
          mode: normMode,
          riskLevel: isHighRisk ? riskLevel : "medium",
          category: "rule_denied",
          reason: `命中拒绝规则 (${rule.label || rule.raw || rule.id})`,
          matchedRule: { ...rule },
          suggestedRule: null,
          auditLogged: false,
          summary,
        };
      }
    }

    // Hard-deny peer_review write tools, high-risk commands, and shell verdicts before session/global allow rules
    if (isPeerReview) {
      if (isWriteTool || isHighRisk) {
        const blockedReason = isWriteTool
          ? `peer_review 模式硬拒绝写文件操作 (${cleanTool}${cleanTarget ? `: ${cleanTarget}` : ""})`
          : `peer_review 模式硬拒绝高危命令: ${reason}`;
        return { decision: "deny", allowed: false, requiresApproval: false, denied: true, mode: normMode, riskLevel: isHighRisk ? riskLevel : "medium", category: isHighRisk ? category : "peer_review_denied", reason: blockedReason, matchedRule: null, suggestedRule: null, auditLogged: false, summary };
      }
      if (isShell && cleanCmd) {
        const prRes = evaluatePeerReviewShellCommand({
          command: cleanCmd, effectiveCwd, roots, protectedPaths: cleanProtectedPaths,
          pluginCommandPolicies, memberRole, memberReviewMode,
          splitSegments: splitShellSegments, isReadOnlySegment: isReadOnlyShellSegment,
          readonlyGitSubcmds: READONLY_GIT_SUBCMDS,
        });
        return { ...prRes, mode: normMode, matchedRule: null, suggestedRule: null, auditLogged: false, summary };
      }
    }

    // 3. Explicit Allow Rules (Session -> Global)
    const sessionAllows = cleanChatId ? this._sessionAllowRules.get(cleanChatId) || [] : [];
    for (const rule of [...sessionAllows, ...this._globalAllowRules]) {
      if (matchRule(rule, matchCtx)) {
        if (isHighRisk) {
          this._recordAudit({
            chatId: cleanChatId,
            memberId: String(memberId || ""),
            mode: normMode,
            decision: "allow",
            viaRule: rule.id,
            riskLevel,
            category,
            toolName: cleanTool,
            command: cleanCmd,
            targetPath: outsidePathFound || resolvedTargetPath || cleanTarget,
            reason: `命中允许规则放行: ${reason}`,
            summary,
          });
        }
        return {
          decision: "allow",
          allowed: true,
          requiresApproval: false,
          denied: false,
          mode: normMode,
          riskLevel,
          category,
          reason: `命中允许规则 (${rule.label || rule.raw || rule.id})`,
          matchedRule: { ...rule },
          suggestedRule: null,
          auditLogged: isHighRisk,
          summary,
        };
      }
    }

    // 4. Mode-based evaluation
    if (normMode === "readonly") {
      if (isReadOnlyTool) {
        return {
          decision: "allow",
          allowed: true,
          requiresApproval: false,
          denied: false,
          mode: normMode,
          riskLevel: "low",
          category: "read",
          reason: "只读模式允许只读工具",
          matchedRule: null,
          suggestedRule: null,
          auditLogged: false,
          summary,
        };
      }
      if (isShell && cleanCmd && !isHighRisk) {
        if (!hasUnquotedShellWriteSyntax(cleanCmd)) {
          const segs = splitShellSegments(cleanCmd);
          const fullPlugin = evaluatePluginCommandPolicies(pluginCommandPolicies, {
            command: cleanCmd, segments: segs, fullCommand: cleanCmd, allSegments: segs, mode: "readonly", memberRole, memberReviewMode, permissionProfile,
          });
          if (fullPlugin?.decision === "deny") {
            return { decision: "deny", allowed: false, requiresApproval: false, denied: true, mode: normMode, riskLevel: "medium", category: fullPlugin.category || "plugin_denied", reason: fullPlugin.reason || `只读模式插件策略拦截: ${summary}`, matchedRule: null, suggestedRule: null, auditLogged: false, summary };
          }
          let allSegsAllowed = segs.length > 0;
          let deniedSeg = null;
          for (const seg of segs) {
            const uw = unwrapEnvTokens(stripSafeRedirectsFromTokens(tokenizeShellSegment(seg)));
            if (uw.unsafe || uw.hasUnsafeEnv) { allSegsAllowed = false; break; }
            if (uw.isEnvOnly) continue;
            const segClean = uw.tokens.join(" ");
            const pRes = evaluatePluginCommandPolicies(pluginCommandPolicies, {
              command: segClean, segments: [segClean], fullCommand: cleanCmd, allSegments: segs, mode: "readonly", memberRole, memberReviewMode, permissionProfile,
            });
            if (pRes?.decision === "deny") { deniedSeg = pRes; allSegsAllowed = false; break; }
            if (!isReadOnlyShellSegment(segClean) && pRes?.decision !== "allow") { allSegsAllowed = false; break; }
          }
          if (deniedSeg) {
            return { decision: "deny", allowed: false, requiresApproval: false, denied: true, mode: normMode, riskLevel: "medium", category: deniedSeg.category || "plugin_denied", reason: deniedSeg.reason || `只读模式插件策略拦截: ${summary}`, matchedRule: null, suggestedRule: null, auditLogged: false, summary };
          }
          if (allSegsAllowed) {
            return { decision: "allow", allowed: true, requiresApproval: false, denied: false, mode: normMode, riskLevel: "low", category: "readonly_command", reason: "只读模式允许只读命令", matchedRule: null, suggestedRule: null, auditLogged: false, summary };
          }
        }
      }
      const blockedReason = isWriteTool
        ? `只读模式已拦截写文件操作 (${cleanTool}${cleanTarget ? `: ${cleanTarget}` : ""})`
        : isHighRisk
          ? `只读模式已拦截高危命令: ${reason}`
          : `只读模式已拦截非只读命令: ${summary}`;
      return {
        decision: "deny",
        allowed: false,
        requiresApproval: false,
        denied: true,
        mode: normMode,
        riskLevel: isHighRisk ? riskLevel : "medium",
        category: isHighRisk ? category : "readonly_blocked",
        reason: blockedReason,
        matchedRule: null,
        suggestedRule: null,
        auditLogged: false,
        summary,
      };
    }

    if (normMode === "full_auto") {
      let auditLogged = false;
      if (isHighRisk) {
        auditLogged = true;
        const auditRecord = {
          chatId: cleanChatId,
          memberId: String(memberId || ""),
          mode: normMode,
          decision: "allow",
          riskLevel,
          category,
          toolName: cleanTool,
          command: cleanCmd,
          targetPath: outsidePathFound || resolvedTargetPath || cleanTarget,
          reason,
          summary,
        };
        this._recordAudit(auditRecord);
        this._emit({
          type: "permission_audit",
          chatId: cleanChatId,
          memberId: String(memberId || ""),
          audit: auditRecord,
        });
      }
      return {
        decision: "allow",
        allowed: true,
        requiresApproval: false,
        denied: false,
        mode: normMode,
        riskLevel,
        category,
        reason: isHighRisk ? `全自动模式放行并记录高危审计: ${reason}` : "全自动模式放行",
        matchedRule: null,
        suggestedRule: null,
        auditLogged,
        summary,
      };
    }

    // Default: 'safe_auto'
    if (isHighRisk) {
      const suggestedRule =
        category === "outside_workspace"
          ? {
              scope: "session",
              category: "outside_workspace",
              ...(cleanTool ? { toolName: cleanTool } : {}),
              pathPrefix: path.dirname(outsidePathFound || resolvedTargetPath),
              label: `允许操作 ${path.dirname(outsidePathFound || resolvedTargetPath)}`,
            }
          : {
              scope: "session",
              category,
              toolName: cleanTool || "run_command",
              commandPrefix: buildCommandPrefix(cleanCmd),
              label: `本会话允许同类 (${category})`,
            };

      return {
        decision: "ask",
        allowed: false,
        requiresApproval: true,
        denied: false,
        mode: normMode,
        riskLevel,
        category,
        reason,
        matchedRule: null,
        suggestedRule,
        auditLogged: false,
        summary,
      };
    }

    return {
      decision: "allow",
      allowed: true,
      requiresApproval: false,
      denied: false,
      mode: normMode,
      riskLevel: "low",
      category: isWriteTool ? "workspace_write" : isReadOnlyTool ? "read" : "workspace_command",
      reason: "安全自动模式：工作区内常规操作自动放行",
      matchedRule: null,
      suggestedRule: null,
      auditLogged: false,
      summary,
    };
  }

  // ==================== Approval Request & Decision Lifecycle ====================

  requestApproval(payload = {}, { timeoutMs = this._defaultTimeoutMs } = {}) {
    const chatId = String(payload.chatId || "").trim();
    if (!chatId) {
      return Promise.reject(new Error("requestApproval requires a non-empty chatId"));
    }

    const reqId = String(payload.id || `perm_${Date.now()}_${++this._seq}`).trim();
    const now = Date.now();
    const effTimeout = Number.isFinite(Number(timeoutMs)) ? Math.max(0, Number(timeoutMs)) : this._defaultTimeoutMs;
    const record = {
      id: reqId,
      chatId,
      memberId: String(payload.memberId || "").trim(),
      memberLabel: String(payload.memberLabel || "").trim() || "助手",
      memberRole: String(payload.memberRole || "").trim() || "dev",
      mode: normalizePermissionMode(payload.mode, "safe_auto"),
      toolName: String(payload.toolName || "").trim(),
      command: String(payload.command || "").trim(),
      targetPath: String(payload.targetPath || "").trim(),
      cwd: String(payload.cwd || "").trim(),
      riskLevel: RISK_LEVELS.includes(payload.riskLevel) ? payload.riskLevel : "high",
      category: String(payload.category || "high_risk").trim(),
      ...(payload.provider ? { provider: String(payload.provider).trim() } : {}),
      reason: String(payload.reason || "高危操作需要人工确认").trim(),
      summary: String(payload.summary || "").trim() || buildActionSummary({ toolName: payload.toolName, command: payload.command, targetPath: payload.targetPath }),
      suggestedRule: payload.suggestedRule && typeof payload.suggestedRule === "object" ? { ...payload.suggestedRule } : null,
      status: "pending",
      createdAt: now,
      expiresAt: effTimeout > 0 ? now + effTimeout : 0,
    };

    let resolvePromise;
    const promise = new Promise((resolve) => {
      resolvePromise = resolve;
    });

    const entry = {
      record,
      resolve: resolvePromise,
      timer: null,
      settled: false,
    };

    let chatMap = this._pendingByChat.get(chatId);
    if (!chatMap) {
      chatMap = new Map();
      this._pendingByChat.set(chatId, chatMap);
    }
    chatMap.set(reqId, entry);

    if (effTimeout > 0) {
      entry.timer = setTimeout(() => {
        if (entry.settled) return;
        entry.settled = true;
        chatMap.delete(reqId);
        if (chatMap.size === 0) this._pendingByChat.delete(chatId);
        const result = { id: reqId, chatId, decision: "deny", allowed: false, timedOut: true, cancelled: false, reason: `审批请求超时 (${effTimeout}ms)，已自动拒绝`, decidedAt: Date.now() };
        this._recordAudit({
          chatId, memberId: record.memberId, mode: record.mode, decision: "deny",
          riskLevel: record.riskLevel, category: record.category, toolName: record.toolName,
          command: record.command, targetPath: record.targetPath, reason: result.reason, summary: record.summary,
        });
        this._emit({ type: "permission_timeout", chatId, reqId, request: clonePublicRecord({ ...record, status: "timed_out" }), result });
        entry.resolve(result);
      }, effTimeout);
    }

    this._emit({
      type: "permission_requested",
      chatId,
      reqId,
      request: clonePublicRecord(record),
    });

    // Attach metadata directly on the returned Promise for flexible caller ergonomics
    promise.reqId = reqId;
    promise.request = clonePublicRecord(record);
    return promise;
  }

  decideApproval(chatId, reqId, { decision = "deny", rememberRule = null, decidedBy = "user" } = {}) {
    const cid = String(chatId || "").trim();
    const rid = String(reqId || "").trim();
    const normDecision = String(decision || "").trim().toLowerCase();
    if (!["allow_once", "allow_session", "deny"].includes(normDecision)) {
      throw new Error(`Invalid permission decision "${decision}". Expected allow_once | allow_session | deny`);
    }

    const chatMap = this._pendingByChat.get(cid);
    const entry = chatMap?.get(rid);
    if (!entry || entry.settled) {
      const err = new Error(`Pending permission request not found: ${rid}`);
      err.statusCode = 404;
      throw err;
    }

    entry.settled = true;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    chatMap.delete(rid);
    if (chatMap.size === 0) this._pendingByChat.delete(cid);

    let addedRule = null;
    if (normDecision === "allow_session") {
      const ruleToAdd =
        rememberRule && typeof rememberRule === "object"
          ? rememberRule
          : typeof rememberRule === "string" && rememberRule.trim()
            ? rememberRule
            : entry.record.suggestedRule || {
                scope: "session",
                toolName: entry.record.toolName || undefined,
                category: entry.record.category || undefined,
                commandPrefix: entry.record.command ? buildCommandPrefix(entry.record.command) : undefined,
              };
      addedRule = this.addSessionRule(cid, "allow", ruleToAdd);
    } else if (normDecision === "deny" && rememberRule) {
      const ruleToAdd =
        rememberRule === true
          ? entry.record.suggestedRule || {
              scope: "session",
              toolName: entry.record.toolName || undefined,
              category: entry.record.category || undefined,
            }
          : rememberRule;
      addedRule = this.addSessionRule(cid, "deny", ruleToAdd);
    }

    const allowed = normDecision === "allow_once" || normDecision === "allow_session";
    const result = { id: rid, chatId: cid, decision: normDecision, allowed, timedOut: false, cancelled: false, rememberedRule: addedRule, decidedAt: Date.now(), decidedBy: String(decidedBy || "user") };
    this._recordAudit({
      chatId: cid, memberId: entry.record.memberId, mode: entry.record.mode, decision: normDecision,
      riskLevel: entry.record.riskLevel, category: entry.record.category, toolName: entry.record.toolName,
      command: entry.record.command, targetPath: entry.record.targetPath,
      reason: allowed ? `用户审批放行 (${normDecision})` : "用户审批拒绝", summary: entry.record.summary,
    });
    this._emit({ type: "permission_decided", chatId: cid, reqId: rid, decision: normDecision, allowed, request: clonePublicRecord({ ...entry.record, status: allowed ? "approved" : "denied" }), result });
    entry.resolve(result);
    return result;
  }

  cancelApproval(chatId, reqId, reason = "审批请求已取消") {
    const cid = String(chatId || "").trim();
    const rid = String(reqId || "").trim();
    const chatMap = this._pendingByChat.get(cid);
    const entry = chatMap?.get(rid);
    if (!entry || entry.settled) return false;
    entry.settled = true;
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
    chatMap.delete(rid);
    if (chatMap.size === 0) this._pendingByChat.delete(cid);
    const cleanReason = String(reason || "审批请求已取消").trim() || "审批请求已取消";
    const result = { id: rid, chatId: cid, decision: "deny", allowed: false, timedOut: false, cancelled: true, reason: cleanReason, decidedAt: Date.now() };
    this._recordAudit({
      chatId: cid, memberId: entry.record.memberId, mode: entry.record.mode, decision: "cancelled", cancelled: true,
      riskLevel: entry.record.riskLevel, category: entry.record.category, toolName: entry.record.toolName,
      command: entry.record.command, targetPath: entry.record.targetPath, reason: cleanReason, summary: entry.record.summary,
    });
    this._emit({ type: "permission_cancelled", chatId: cid, reqId: rid, count: 1, reason: cleanReason, request: clonePublicRecord({ ...entry.record, status: "cancelled" }), result });
    entry.resolve(result);
    return true;
  }

  listPending(chatId) {
    const cid = String(chatId || "").trim();
    const chatMap = this._pendingByChat.get(cid);
    if (!chatMap || chatMap.size === 0) return [];
    return [...chatMap.values()]
      .filter((e) => !e.settled)
      .map((e) => clonePublicRecord(e.record))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  listAllPending() {
    const all = [];
    for (const chatMap of this._pendingByChat.values()) {
      for (const entry of chatMap.values()) {
        if (!entry.settled) all.push(clonePublicRecord(entry.record));
      }
    }
    return all.sort((a, b) => a.createdAt - b.createdAt);
  }

  cancelChatApprovals(chatId, reason = "会话审批已取消") {
    const cid = String(chatId || "").trim();
    const chatMap = this._pendingByChat.get(cid);
    if (!chatMap || chatMap.size === 0) return 0;

    let count = 0;
    for (const [reqId, entry] of [...chatMap.entries()]) {
      if (entry.settled) continue;
      entry.settled = true;
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      count++;
      entry.resolve({
        id: reqId,
        chatId: cid,
        decision: "deny",
        allowed: false,
        timedOut: false,
        cancelled: true,
        reason: String(reason || "会话审批已取消"),
        decidedAt: Date.now(),
      });
    }
    this._pendingByChat.delete(cid);
    if (count > 0) {
      this._emit({
        type: "permission_cancelled",
        chatId: cid,
        count,
        reason: String(reason || "会话审批已取消"),
      });
    }
    return count;
  }

  dispose() {
    for (const chatId of [...this._pendingByChat.keys()]) {
      this.cancelChatApprovals(chatId, "PermissionGuard disposed");
    }
  }
}

export function createPermissionGuard(options = {}) {
  return new PermissionGuard(options);
}
