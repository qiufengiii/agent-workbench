import os from "node:os";
import path from "node:path";

export const EXTENDED_READONLY_TOOLS = Object.freeze([
  "mcp_agy-fast_fast_batch_search", "mcp_agy-fast_fast_quick_outline", "mcp_agy-fast_fast_read_slices",
  "list_resources", "read_resource", "mcp_list_resources", "mcp_read_resource", "list_tools",
  "web_search", "fetch_url", "read_url_content", "search_files", "list_files", "list_directory",
  "find_files", "find_in_files", "code_search", "get_file_outline", "read_file_outline", "view_outline", "get_symbol",
]);
export const EXTENDED_READONLY_GIT_SUBCMDS = Object.freeze([
  "merge-tree", "rev-list", "diff-tree", "name-rev", "show-ref", "for-each-ref", "symbolic-ref", "grep", "count-objects",
]);

const MUTATING_GIT_SUBCMDS = new Set([
  "commit", "push", "merge", "rebase", "cherry-pick", "reset", "clean", "checkout",
  "switch", "restore", "add", "rm", "mv", "apply", "am", "revert", "bisect",
  "update-ref", "filter-branch", "filter-repo", "gc", "prune", "init", "clone", "notes",
]);
const GIT_CONFIG_READ_FLAGS = new Set(["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "-l"]);
const GIT_CONFIG_WRITE_FLAGS = new Set(["--unset", "--unset-all", "--add", "--replace-all", "--rename-section", "--remove-section", "-e", "--edit"]);
const UNSAFE_GIT_CONFIG_KEY_RE = /^(?:core\.(?:sshcommand|pager|fsmonitor|hookspath|editor)|protocol\.ext|alias\.)/i;
const UNSAFE_ENV_KEYS = new Set(["LD_PRELOAD", "BASH_ENV", "ENV", "IFS", "PATH"]);
const SAFE_REDIRECT_TOKEN_RE = /^(?:\d*>&(?:\d+|-)|(?:\d*|&)>>?\/dev\/null)$/;
const SAFE_REDIRECT_OP_RE = /^(?:\d*|&)>>?$/;
const LOOPBACK_WORKBENCH_API_RE = /^(?:\$WORKBENCH_BRIDGE_URL|\$\{WORKBENCH_BRIDGE_URL\}|https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5})\/api\/chats(?:\/|\?|$)/;
const CURL_VALUE_FLAGS = new Set([
  "-X", "--request", "-H", "--header", "-d", "--data", "--data-raw", "--data-binary",
  "--data-urlencode", "--json", "-u", "--user", "-A", "--user-agent", "-e", "--referer",
  "-b", "--cookie", "-w", "--write-out", "-m", "--max-time", "--connect-timeout",
  "--retry", "--retry-delay", "--retry-max-time", "--resolve", "--interface", "--url",
  "-o", "--output", "-D", "--dump-header", "-c", "--cookie-jar",
]);
const CURL_UNSAFE_FLAGS = new Set(["-O", "--remote-name", "--remote-name-all", "-T", "--upload-file", "-F", "--form", "--form-string", "-K", "--config", "--next", "-:"]);
const CURL_DATA_FLAGS = new Set(["-d", "--data", "--data-raw", "--data-binary", "--data-urlencode", "--json"]);
const CURL_WRITE_FILE_FLAGS = new Set(["-o", "--output", "-D", "--dump-header", "-c", "--cookie-jar"]);
const CHECK_RUNNER_CMDS = new Set(["vitest", "jest", "tsc", "eslint"]);
const VERIFY_SCRIPT_RE = /^(?:test|typecheck|type-check|lint|check|build|tsc|verify|vitest|jest|ci|cov|coverage|fmt:check|format:check)(?:[:_-](?!release\b|deploy\b|publish\b|install\b|clean\b)[A-Za-z0-9:_-]*)?$/;
const FORGE_DENY_RE = /^(?:gh\s+(?:pr\s+(?:merge|close|reopen|create|edit|ready|lock|unlock)|repo\s+(?:create|delete)|release\s+(?:create|delete))|glab\s+mr\s+(?:merge|close|reopen|create|update|approve|revoke|delete))\b/i;

function expandHome(rawPath) {
  const s = String(rawPath || "").trim();
  return !s ? "" : s === "~" ? os.homedir() : s.startsWith("~/") ? path.join(os.homedir(), s.slice(2)) : s;
}
function unquote(tok) {
  const s = String(tok || "");
  return (s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")) ? s.slice(1, -1) : s;
}
const isQuotedToken = (tok) => /["']/.test(String(tok || ""));
const isBoundaryChar = (ch) => !ch || /[\s;|&)]/.test(ch);
function resolveDir(target, baseCwd) {
  const exp = expandHome(unquote(target));
  return exp ? path.resolve(expandHome(baseCwd) || process.cwd(), exp) : "";
}
export function isPathInside(resolvedTarget, roots = []) {
  if (!resolvedTarget) return false;
  const clean = path.resolve(resolvedTarget);
  return (Array.isArray(roots) ? roots : []).some((r) => {
    if (!r) return false;
    const cleanRoot = path.resolve(expandHome(r));
    return clean === cleanRoot || clean.startsWith(cleanRoot + path.sep);
  });
}
export function isPeerReviewProfile({ memberReviewMode = "", permissionProfile = "" } = {}) {
  return String(permissionProfile || "").trim().toLowerCase() === "peer_review" || String(memberReviewMode || "").trim().toLowerCase() === "peer_review";
}
export const tokenizeShellSegment = (seg) => String(seg || "").match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];

/**
 * Detect unquoted write/command-substitution syntax while allowing pure fd dups
 * (2>&1, 1>&2) and null-device discards (>/dev/null, 1>/dev/null, 2>/dev/null, &>/dev/null).
 */
export function hasUnquotedShellWriteSyntax(command) {
  const src = String(command || "");
  let quote = ""; let escaped = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (escaped) { escaped = false; continue; }
    if (ch === "\\" && quote !== "'") { escaped = true; continue; }
    if (quote) { if (ch === quote) quote = ""; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "`" || ((ch === "$" || ch === "<") && src[i + 1] === "(")) return true;
    if (ch === ">") {
      let j = src[i + 1] === ">" ? i + 2 : i + 1;
      if (src[j] === "&") {
        let k = j + 1;
        if (src[k] === "-" && isBoundaryChar(src[k + 1])) { i = k; continue; }
        while (k < src.length && src[k] >= "0" && src[k] <= "9") k++;
        if (k > j + 1 && isBoundaryChar(src[k])) { i = k - 1; continue; }
        return true;
      }
      while (j < src.length && (src[j] === " " || src[j] === "\t")) j++;
      const rest = src.slice(j);
      const lit = ["/dev/null", '"/dev/null"', "'/dev/null'"].find((l) => rest.startsWith(l) && isBoundaryChar(rest[l.length]));
      if (lit) { i = j + lit.length - 1; continue; }
      return true;
    }
  }
  return false;
}

export function stripSafeRedirectsFromTokens(rawTokens = []) {
  const out = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const tok = rawTokens[i];
    if (!isQuotedToken(tok)) {
      if (SAFE_REDIRECT_TOKEN_RE.test(tok)) continue;
      if (SAFE_REDIRECT_OP_RE.test(tok) && i + 1 < rawTokens.length && unquote(rawTokens[i + 1]) === "/dev/null") { i++; continue; }
    }
    out.push(tok);
  }
  return out;
}

export function stripEnvAssignments(rawTokens = []) {
  let idx = 0; let hasUnsafeEnv = false;
  while (idx < rawTokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rawTokens[idx])) {
    const key = rawTokens[idx].slice(0, rawTokens[idx].indexOf("="));
    if (UNSAFE_ENV_KEYS.has(key) || key.startsWith("DYLD_")) hasUnsafeEnv = true;
    idx++;
  }
  return { idx, hasUnsafeEnv, head: idx < rawTokens.length ? unquote(rawTokens[idx]) : "", rest: rawTokens.slice(idx + 1) };
}

/**
 * Unwrap leading `env [safe-opts] [KEY=VAL ...] <cmd>` wrappers (bounded loop) so
 * callers inspect the real command and flags rather than treating `env` as read-only.
 */
export function unwrapEnvTokens(rawTokens = []) {
  let tokens = [...rawTokens];
  let hasUnsafeEnv = false;
  let envCwd = "";
  let sawEnv = false;
  for (let depth = 0; depth < 6; depth++) {
    const stripped = stripEnvAssignments(tokens);
    hasUnsafeEnv = hasUnsafeEnv || stripped.hasUnsafeEnv;
    const cmd = path.basename(stripped.head).toLowerCase();
    if (cmd !== "env") {
      return { sawEnv, isEnvOnly: sawEnv && !cmd, unsafe: false, hasUnsafeEnv, envCwd, tokens: stripped.idx > 0 ? tokens.slice(stripped.idx) : tokens };
    }
    sawEnv = true;
    let i = 0;
    const rest = stripped.rest;
    while (i < rest.length) {
      const tok = unquote(rest[i]);
      if (tok === "--") { i++; break; }
      if (!tok.startsWith("-") || tok === "-") break;
      if (tok === "-i" || tok === "--ignore-environment" || tok === "-0" || tok === "--null") { i++; continue; }
      if (tok === "-u" || tok === "--unset") { i += 2; continue; }
      if (tok.startsWith("--unset=") || /^-[u].+/.test(tok)) { i++; continue; }
      if (tok === "-C" || tok === "--chdir") { if (i + 1 >= rest.length) return { sawEnv: true, isEnvOnly: false, unsafe: true, hasUnsafeEnv, envCwd, tokens: [] }; envCwd = unquote(rest[i + 1]); i += 2; continue; }
      if (tok.startsWith("--chdir=")) { envCwd = tok.slice(8); i++; continue; }
      if (/^-C.+/.test(tok)) { envCwd = tok.slice(2); i++; continue; }
      return { sawEnv: true, isEnvOnly: false, unsafe: true, hasUnsafeEnv, envCwd, tokens: [] };
    }
    const after = stripEnvAssignments(rest.slice(i));
    hasUnsafeEnv = hasUnsafeEnv || after.hasUnsafeEnv;
    if (!after.head) return { sawEnv: true, isEnvOnly: true, unsafe: Boolean(envCwd), hasUnsafeEnv, envCwd, tokens: [] };
    tokens = rest.slice(i + after.idx);
  }
  return { sawEnv: true, isEnvOnly: false, unsafe: true, hasUnsafeEnv, envCwd, tokens: [] };
}

export function getSortOutputInfo(args = []) {
  const targets = [];
  let unsafe = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;
    if (a === "--compress-program" || a.startsWith("--compress-program=")) { unsafe = true; continue; }
    if (a === "--output") { unsafe = true; if (i + 1 < args.length) targets.push(args[++i]); continue; }
    if (a.startsWith("--output=")) { unsafe = true; targets.push(a.slice(9)); continue; }
    if (/^-[a-zA-Z]*o/.test(a)) {
      unsafe = true;
      const tail = a.slice(a.indexOf("o") + 1);
      if (tail) targets.push(tail);
      else if (i + 1 < args.length) targets.push(args[++i]);
    }
  }
  return { unsafe, targets: targets.filter((t) => t && t !== "/dev/null") };
}

export function isReadOnlyAwkArgs(args = []) {
  const scripts = [];
  let expectProg = true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") { if (expectProg && i + 1 < args.length) scripts.push(args[i + 1]); break; }
    if (a === "-f" || a === "--file" || a === "-i" || a === "--include" || a === "-l" || a === "--load" || /^(?:--(?:file|include|load)=|-[fil].+)/.test(a)) return false;
    if (a === "-e" || a === "--source") { expectProg = false; if (i + 1 < args.length) scripts.push(args[++i]); continue; }
    if (a.startsWith("--source=")) { expectProg = false; scripts.push(a.slice(9)); continue; }
    if (a === "-F" || a === "-v" || a === "--field-separator" || a === "--assign") { i++; continue; }
    if (a.startsWith("-")) continue;
    if (expectProg) { scripts.push(a); expectProg = false; }
  }
  for (const raw of scripts) {
    const code = String(raw).replace(/"(?:\\.|[^"\\])*"/g, '""');
    if (/\bsystem\s*\(/i.test(code) || /\bgetline\b/i.test(code) || />>/.test(code)) return false;
    if (/\bprint(?:f)?\b[^;\n}]*(?:>|(?<!\|)\|(?!\|))/.test(code)) return false;
  }
  return true;
}

function parseGitArgs(rest = []) {
  let gIdx = 0; let gitDirCwd = ""; let unsafeConfig = false;
  while (gIdx < rest.length && rest[gIdx].startsWith("-")) {
    const flag = rest[gIdx];
    if (flag === "-C" && gIdx + 1 < rest.length) { gitDirCwd = rest[gIdx + 1]; gIdx += 2; }
    else if (flag === "-c" && gIdx + 1 < rest.length) { if (UNSAFE_GIT_CONFIG_KEY_RE.test(rest[gIdx + 1])) unsafeConfig = true; gIdx += 2; }
    else if (flag === "--git-dir" || flag === "--work-tree") gIdx += 2;
    else { if (flag.startsWith("-c") && flag.length > 2 && UNSAFE_GIT_CONFIG_KEY_RE.test(flag.slice(2))) unsafeConfig = true; gIdx += 1; }
  }
  return { sub: (rest[gIdx] || "").toLowerCase(), subArgs: rest.slice(gIdx + 1), gitDirCwd, unsafeConfig };
}

function hasGitOutputFileFlag(subArgs = []) {
  for (let i = 0; i < subArgs.length; i++) {
    const a = subArgs[i];
    if (a.startsWith("--output=")) return a.slice(9) !== "/dev/null";
    if (a === "--output" && i + 1 < subArgs.length) return subArgs[i + 1] !== "/dev/null";
  }
  return false;
}

export function isReadOnlyGitSubcommand(rest = [], readonlySubcmds = new Set()) {
  const { sub, subArgs, unsafeConfig } = parseGitArgs(rest);
  if (unsafeConfig || hasGitOutputFileFlag(subArgs)) return false;
  if (!sub) return true;
  if (sub === "symbolic-ref") return !subArgs.some((a) => a === "-d" || a === "--delete" || a === "-m") && subArgs.filter((a) => !a.startsWith("-")).length <= 1;
  if (readonlySubcmds.has(sub)) return true;
  if (sub === "worktree") return subArgs[0] === "list";
  if (sub === "config") return !subArgs.some((a) => GIT_CONFIG_WRITE_FLAGS.has(a)) && subArgs.some((a) => GIT_CONFIG_READ_FLAGS.has(a));
  if (sub === "branch") return !subArgs.some((a) => /^-(?:d|D|m|M|c|C|f)$/.test(a) || a === "--delete" || a === "--move") && subArgs.every((a) => a.startsWith("-") || a === "");
  if (sub === "remote") return !subArgs[0] || subArgs[0] === "-v" || subArgs[0] === "--verbose" || subArgs[0] === "show";
  if (sub === "stash") return subArgs[0] === "list";
  if (sub === "tag") return subArgs.length === 0 || subArgs.includes("-l") || subArgs.includes("--list");
  return false;
}

export function isMutatingGitSubcommand(rest = [], readonlySubcmds = new Set()) {
  const { sub } = parseGitArgs(rest);
  if (!sub || sub === "fetch") return false;
  return MUTATING_GIT_SUBCMDS.has(sub) || !isReadOnlyGitSubcommand(rest, readonlySubcmds);
}

export function isSafeLoopbackWorkbenchCurlSegment(seg) {
  const envUnwrapped = unwrapEnvTokens(stripSafeRedirectsFromTokens(tokenizeShellSegment(seg)));
  if (envUnwrapped.unsafe || envUnwrapped.hasUnsafeEnv) return false;
  const { head, rest, hasUnsafeEnv } = stripEnvAssignments(envUnwrapped.tokens);
  if (hasUnsafeEnv || path.basename(head).toLowerCase() !== "curl") return false;
  const urls = [];
  for (let i = 0; i < rest.length; i++) {
    const tok = unquote(rest[i]);
    if (CURL_UNSAFE_FLAGS.has(tok) || tok.startsWith("--form=") || tok.startsWith("--upload-file=") || tok.startsWith("--config=")) return false;
    if (/^-[TFK].+/.test(tok) || /^-(?:d|-data(?:-[a-z]+)?|-json)@/.test(tok) || /^-(?:o|D|c)(?!\/dev\/null$).+/.test(tok)) return false;
    if (tok.startsWith("--url=")) { urls.push(unquote(tok.slice(6))); continue; }
    const eqVal = ["--output=", "--dump-header=", "--cookie-jar="].find((p) => tok.startsWith(p));
    if (eqVal) { if (unquote(tok.slice(eqVal.length)) !== "/dev/null") return false; continue; }
    const eqData = ["--data=", "--data-raw=", "--data-binary=", "--data-urlencode=", "--json="].find((p) => tok.startsWith(p));
    if (eqData) { if (unquote(tok.slice(eqData.length)).startsWith("@")) return false; continue; }
    if (CURL_VALUE_FLAGS.has(tok)) {
      const next = i + 1 < rest.length ? unquote(rest[++i]) : "";
      if (CURL_WRITE_FILE_FLAGS.has(tok) && next !== "/dev/null") return false;
      if (CURL_DATA_FLAGS.has(tok) && next.startsWith("@")) return false;
      continue;
    }
    if (tok.startsWith("-")) continue;
    urls.push(tok);
  }
  return urls.length > 0 && urls.every((u) => LOOPBACK_WORKBENCH_API_RE.test(u) && !/\/\.{2}(?:\/|$)|%2e%2e/i.test(u));
}

export function matchesDangerousPattern(pat, command, splitSegments) {
  if (pat.category === "dangerous_network") {
    return splitSegments(command).some((seg) => {
      if (isSafeLoopbackWorkbenchCurlSegment(seg)) return false;
      const uw = unwrapEnvTokens(stripSafeRedirectsFromTokens(tokenizeShellSegment(seg)));
      return pat.re.test(seg) || (uw.sawEnv && uw.tokens.length > 0 && pat.re.test(uw.tokens.join(" ")));
    });
  }
  if (pat.re.test(command)) return true;
  return splitSegments(command).some((seg) => {
    const uw = unwrapEnvTokens(stripSafeRedirectsFromTokens(tokenizeShellSegment(seg)));
    return uw.sawEnv && uw.tokens.length > 0 && pat.re.test(uw.tokens.join(" "));
  });
}

export function extractScopedWritePaths(command, baseCwd, splitSegments, readonlySubcmds) {
  const paths = [];
  const src = String(command || "");
  const redirRe = /(?:(?<![>0-9&])\d*|&)>>?\s*(?!&\d|&-\b)(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/g;
  let m;
  while ((m = redirRe.exec(src)) !== null) {
    const p = (m[1] || m[2] || m[3] || "").trim();
    if (p && p !== "/dev/null") paths.push({ raw: p, cwd: baseCwd });
  }
  let curCwd = expandHome(baseCwd) || process.cwd();
  for (const seg of splitSegments(src)) {
    const uw = unwrapEnvTokens(stripSafeRedirectsFromTokens(tokenizeShellSegment(seg)));
    const segCwd = uw.envCwd ? resolveDir(uw.envCwd, curCwd) : curCwd;
    const { head, rest } = stripEnvAssignments(uw.tokens);
    const cmd = path.basename(head).toLowerCase();
    const args = rest.map(unquote);
    if (!cmd) continue;
    if (cmd === "cd") { curCwd = args.length === 1 && args[0] !== "-" ? resolveDir(args[0], curCwd) : ""; continue; }
    if (cmd === "tee") { for (const a of args) if (a && !a.startsWith("-") && a !== "/dev/null") paths.push({ raw: a, cwd: segCwd }); }
    else if (cmd === "sort") { for (const t of getSortOutputInfo(args).targets) paths.push({ raw: t, cwd: segCwd }); }
    else if (["rm", "mv", "cp", "touch", "mkdir", "chmod", "chown", "ln", "truncate"].includes(cmd)) {
      const argPaths = args.filter((a) => a && !a.startsWith("-"));
      const targets = ["mv", "cp", "ln"].includes(cmd) && argPaths.length >= 2 ? [argPaths[argPaths.length - 1]] : argPaths;
      for (const t of targets) paths.push({ raw: t, cwd: segCwd });
    } else if (cmd === "sed" && args.some((a) => a === "-i" || a.startsWith("-i") || a === "--in-place")) {
      for (const f of args.filter((a) => a && !a.startsWith("-")).slice(1)) paths.push({ raw: f, cwd: segCwd });
    } else if (cmd === "find" && args.includes("-delete")) {
      paths.push({ raw: args[0] && !args[0].startsWith("-") ? args[0] : ".", cwd: segCwd });
    } else if (cmd === "git") {
      const parsed = parseGitArgs(args);
      const gitCwd = parsed.gitDirCwd ? resolveDir(parsed.gitDirCwd, segCwd) : segCwd;
      if (isMutatingGitSubcommand(args, readonlySubcmds)) paths.push({ raw: gitCwd || ".", cwd: segCwd });
      for (let i = 0; i < parsed.subArgs.length; i++) {
        const a = parsed.subArgs[i];
        if (a.startsWith("--output=") && a.slice(9) !== "/dev/null") paths.push({ raw: a.slice(9), cwd: gitCwd });
        else if (a === "--output" && parsed.subArgs[i + 1] && parsed.subArgs[i + 1] !== "/dev/null") paths.push({ raw: parsed.subArgs[i + 1], cwd: gitCwd });
      }
    }
  }
  return paths.map((p) => (p.cwd ? resolveDir(p.raw, p.cwd) : path.resolve(expandHome(p.raw)))).filter(Boolean);
}

function normalizePluginDecision(raw, pluginId = "") {
  if (!raw) return null;
  if (raw === "allow" || raw === "deny") return { decision: raw, reason: "", category: raw === "deny" ? "plugin_denied" : "plugin_allowed", pluginId };
  if (typeof raw === "object" && (raw.decision === "allow" || raw.decision === "deny")) {
    return { decision: raw.decision, reason: String(raw.reason || "").trim(), category: String(raw.category || (raw.decision === "deny" ? "plugin_denied" : "plugin_allowed")).trim(), pluginId };
  }
  return null;
}

export function evaluatePluginCommandPolicies(policies, ctx) {
  let allowResult = null;
  for (const policy of Array.isArray(policies) ? policies : []) {
    if (!policy || typeof policy.evaluateCommand !== "function") continue;
    let res = null;
    try { res = normalizePluginDecision(policy.evaluateCommand(ctx), String(policy.id || "")); } catch { continue; }
    if (!res) continue;
    if (res.decision === "deny") return res;
    if (!allowResult && res.decision === "allow") allowResult = res;
  }
  return allowResult;
}

const isAllowedCheckRunner = (cmd, args) => CHECK_RUNNER_CMDS.has(cmd) || (cmd === "prettier" && (args.includes("--check") || args.includes("-c")));

function hasProtectedPathArg(args, curCwd, protectedPaths) {
  if (protectedPaths.length === 0) return false;
  for (const a of args) {
    if (!a || a === "--") continue;
    const eqIdx = a.indexOf("=");
    const candidate = a.startsWith("-") ? (eqIdx > 0 ? a.slice(eqIdx + 1) : "") : a;
    if (!candidate || /^https?:\/\//i.test(candidate)) continue;
    const cleaned = candidate.replace(/\/\.\.\.$/, "");
    if (cleaned && isPathInside(resolveDir(cleaned, curCwd), protectedPaths)) return true;
  }
  return false;
}

function isAllowedWorktreeCommand(cmd, args, curCwd, roots, protectedPaths) {
  if (!curCwd || !isPathInside(curCwd, roots) || isPathInside(curCwd, protectedPaths)) return false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if ((a === "-C" || a === "--cwd" || a === "--dir" || a === "--prefix") && args[i + 1]) {
      const target = resolveDir(args[i + 1], curCwd);
      if (!isPathInside(target, roots) || isPathInside(target, protectedPaths)) return false;
    } else if (/^(?:--cwd|--dir|--prefix)=/.test(a)) {
      const target = resolveDir(a.slice(a.indexOf("=") + 1), curCwd);
      if (!isPathInside(target, roots) || isPathInside(target, protectedPaths)) return false;
    }
  }
  if (hasProtectedPathArg(args, curCwd, protectedPaths)) return false;
  if (isAllowedCheckRunner(cmd, args)) return true;
  if (cmd === "node") return args[0] === "--test" || args[0] === "--check";
  if (cmd === "pytest") return true;
  if (cmd === "python" || cmd === "python3") return args[0] === "-m" && args[1] === "pytest";
  if (cmd === "go") return args[0] === "test" || args[0] === "vet";
  if (cmd === "cargo") return args[0] === "test" || args[0] === "check";
  if (cmd === "npx") {
    const idx = args[0] === "--no-install" || args[0] === "-y" ? 1 : 0;
    return isAllowedCheckRunner(path.basename(args[idx] || "").toLowerCase(), args.slice(idx + 1));
  }
  if (cmd === "npm" || cmd === "pnpm" || cmd === "yarn") {
    let i = 0;
    while (i < args.length && args[i].startsWith("-")) i += ["--prefix", "-C", "--dir", "--filter", "-F", "--workspace"].includes(args[i]) ? 2 : 1;
    const sub = (args[i] || "").toLowerCase();
    const rest = args.slice(i + 1);
    if (sub === "test" || sub === "t") return true;
    if (sub === "run") return Boolean(rest[0] && VERIFY_SCRIPT_RE.test(rest[0]));
    if (sub === "exec") return isAllowedCheckRunner(path.basename(rest[0] || "").toLowerCase(), rest.slice(1));
    if (cmd === "yarn" && sub === "workspace" && rest.length >= 2) {
      const wsSub = (rest[1] || "").toLowerCase();
      return wsSub === "test" || wsSub === "t" || (wsSub === "run" && Boolean(rest[2] && VERIFY_SCRIPT_RE.test(rest[2]))) || VERIFY_SCRIPT_RE.test(wsSub);
    }
    return (cmd === "pnpm" || cmd === "yarn") && VERIFY_SCRIPT_RE.test(sub);
  }
  return false;
}

const isAllowedWorkbenchBrowserCtl = (cmd, args) => cmd === "node" && args.length > 0 && (args[0] === "$WORKBENCH_BROWSER_CTL" || args[0] === "${WORKBENCH_BROWSER_CTL}" || /(?:^|\/)src\/browser-ctl\.mjs$/.test(args[0]));
const isAllowedForgeReviewSegment = (cmd, args) => cmd === "gh" && args[0] === "pr" && (args[1] === "comment" || args[1] === "review") && !args.some((a) => /^--(?:merge|close|delete|admin)(?:=|$)/.test(a));

export function evaluatePeerReviewShellCommand({
  command, effectiveCwd, roots, protectedPaths, pluginCommandPolicies,
  memberRole, memberReviewMode, splitSegments, isReadOnlySegment, readonlyGitSubcmds,
}) {
  const deny = (reason, category = "peer_review_denied", riskLevel = "medium") => ({ decision: "deny", allowed: false, denied: true, requiresApproval: false, category, riskLevel, reason });
  const allow = (reason, category = "peer_review_allowed") => ({ decision: "allow", allowed: true, denied: false, requiresApproval: false, category, riskLevel: "low", reason });
  const writePaths = extractScopedWritePaths(command, effectiveCwd, splitSegments, readonlyGitSubcmds);
  for (const wp of writePaths) {
    if (protectedPaths.length > 0 && isPathInside(wp, protectedPaths)) return deny(`peer_review 模式硬拒绝写入/删除受保护路径: ${wp}`, "protected_path", "high");
    if (!isPathInside(wp, roots)) return deny(`peer_review 模式硬拒绝写入/删除工作区外路径: ${wp}`, "outside_workspace", "high");
  }
  if (hasUnquotedShellWriteSyntax(command)) return deny("peer_review 模式禁止文件重定向或命令替换语法");
  const segments = splitSegments(command);
  const fullPlugin = evaluatePluginCommandPolicies(pluginCommandPolicies, {
    command, segments, fullCommand: command, allSegments: segments, mode: "peer_review", memberRole, memberReviewMode, permissionProfile: "peer_review",
  });
  if (fullPlugin?.decision === "deny") return deny(fullPlugin.reason || "插件策略已拒绝该命令", fullPlugin.category || "plugin_denied", "high");

  let curCwd = expandHome(effectiveCwd) || process.cwd();
  for (const seg of segments) {
    const cleanTokens = stripSafeRedirectsFromTokens(tokenizeShellSegment(seg));
    const uw = unwrapEnvTokens(cleanTokens);
    if (uw.unsafe || uw.hasUnsafeEnv) return deny(`peer_review 模式硬拒绝不安全 env 调用: ${cleanTokens.join(" ")}`, "peer_review_denied", "high");
    if (uw.isEnvOnly) continue;
    const segClean = uw.tokens.join(" ");
    const segCwd = uw.envCwd ? resolveDir(uw.envCwd, curCwd) : curCwd;
    const { head, rest, hasUnsafeEnv } = stripEnvAssignments(uw.tokens);
    const cmd = path.basename(head).toLowerCase();
    const args = rest.map(unquote);
    if (!cmd) continue;
    const pluginSeg = evaluatePluginCommandPolicies(pluginCommandPolicies, {
      command: segClean, segments: [segClean], fullCommand: command, allSegments: segments, mode: "peer_review", memberRole, memberReviewMode, permissionProfile: "peer_review",
    });
    if (pluginSeg?.decision === "deny") return deny(pluginSeg.reason || "插件策略已拒绝该命令", pluginSeg.category || "plugin_denied", "high");
    if (cmd === "cd") { curCwd = args.length === 1 && args[0] !== "-" ? resolveDir(args[0], segCwd) : ""; continue; }
    if (cmd === "git" && isMutatingGitSubcommand(args, readonlyGitSubcmds)) return deny(`peer_review 模式硬拒绝 Git 写/污染命令: ${segClean}`, "peer_review_git_write", "high");
    if (FORGE_DENY_RE.test(`${cmd} ${args.join(" ")}`)) return deny(`peer_review 模式硬拒绝高危远端变更命令: ${segClean}`, "peer_review_forge_denied", "high");
    if (isReadOnlySegment(segClean)) continue;
    if (pluginSeg?.decision === "allow") continue;
    if (cmd === "git") {
      const parsed = parseGitArgs(args);
      if (parsed.sub === "fetch" && !parsed.unsafeConfig && !parsed.subArgs.some((a) => /^--(?:upload-pack|exec|receive-pack)(?:=|$)/.test(a))) continue;
    }
    if (!hasUnsafeEnv && isAllowedWorktreeCommand(cmd, args, segCwd, roots, protectedPaths)) continue;
    if (!hasUnsafeEnv && isAllowedWorkbenchBrowserCtl(cmd, args)) continue;
    if (!hasUnsafeEnv && isSafeLoopbackWorkbenchCurlSegment(segClean)) continue;
    if (!hasUnsafeEnv && isAllowedForgeReviewSegment(cmd, args)) continue;
    return deny(`peer_review 模式默认拒绝未授权命令: ${segClean}`, "peer_review_blocked", "medium");
  }
  return allow("peer_review 模式允许执行只读/隔离验证/评审辅助命令");
}
