/**
 * Unified composer capability catalog, dynamic workspace context resolver,
 * structured prompt compiler, and lightweight CJK/ASCII token estimator.
 *
 * Pure Node.js 22+ ESM with zero third-party dependencies.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_MAX_BYTES = 24_576;
const DEFAULT_TERMINAL_LINES = 120;
const DEFAULT_FILE_MAX_LINES = 200;
const ANSI_RE = /\u001B\[[0-?]*[ -/]*[@-~]|\u001B\][^\u0007]*(?:\u0007|\u001B\\)|\u001B[@-Z\\-_]/g;
const CJK_RE = /[\u2e80-\u9fff\uf900-\ufaff\uac00-\ud7af\uff00-\uffef]/g;
const SENSITIVE_DIRS = new Set([".git", ".ssh", ".aws", ".gnupg", ".kube", ".docker"]);
const SENSITIVE_FILE_RE = /^(?:\.env(?:\.(?!example$|sample$|template$).+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|.*\.(?:pem|key|p12|pfx)|auth\.json|credentials\.json|secrets\.json)$/i;

const makeError = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const stripAnsi = (text) => String(text ?? "").replace(ANSI_RE, "").replace(/\r\n?/g, "\n");
const isInsideRoot = (candidate, root) => {
  const rel = path.relative(root, candidate);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
};

function canonicalize(target) {
  const resolved = path.resolve(target);
  const tail = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function truncateUtf8(input, maxBytes = DEFAULT_MAX_BYTES) {
  const text = String(input ?? "");
  const limit = Math.max(256, Math.floor(Number(maxBytes) || DEFAULT_MAX_BYTES));
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= limit) return { text, truncated: false, bytes: buf.length };
  let end = limit;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return { text: `${buf.subarray(0, end).toString("utf8")}\n...[truncated: ${buf.length - end} bytes omitted]`, truncated: true, bytes: buf.length };
}

function parseFrontmatter(content) {
  const text = String(content ?? "");
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return { frontmatter: {}, body: text };
  const frontmatter = {};
  for (const raw of m[1].split(/\r?\n/)) {
    const line = raw.trim();
    const idx = !line || line.startsWith("#") ? -1 : line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim().replace(/^(["'])(.*)\1$/, "$2");
    if (key) frontmatter[key] = val;
  }
  return { frontmatter, body: text.slice(m[0].length) };
}

function firstDescription(body) {
  const line = String(body || "").split(/\r?\n/).map((l) => l.trim())
    .find((l) => l && !/^(?:#|```|>|---)/.test(l));
  return (line || "").slice(0, 260);
}

function isSensitiveRelPath(relPath) {
  const parts = String(relPath || "").split(/[/\\]+/).filter(Boolean);
  return parts.some((seg, i) => SENSITIVE_DIRS.has(seg.toLowerCase()) || (i === parts.length - 1 && SENSITIVE_FILE_RE.test(seg)));
}

function scoreMatch(item, query) {
  if (!query) return 1;
  const q = query.toLowerCase();
  const fields = [item.name, item.title, item.command, item.mention].map((v) => String(v || "").toLowerCase());
  if (fields.some((f) => f && f === q)) return 100;
  if (fields.slice(0, 3).some((f) => f && (f.startsWith(q) || f.startsWith(`/${q}`)))) return 80;
  if (fields.some((f) => f.includes(q))) return 60;
  if (`${item.description || ""} ${item.source || ""}`.toLowerCase().includes(q)) return 40;
  const hay = `${fields[0]} ${fields[1]}`;
  let hi = 0;
  for (let qi = 0; qi < q.length; qi++) {
    const idx = hay.indexOf(q[qi], hi);
    if (idx < 0) return 0;
    hi = idx + 1;
  }
  return 20;
}

function filterAndRank(items, query, limit) {
  const q = String(query || "").trim();
  const maxItems = Math.max(1, Math.min(500, Number(limit) || 200));
  return items
    .map((item) => ({ item, score: scoreMatch(item, q) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || String(a.item.name).localeCompare(String(b.item.name)))
    .slice(0, maxItems)
    .map((x) => x.item);
}

function scanSkillDirs(homeDir, cwd) {
  const roots = [
    { dir: path.join(homeDir, ".gemini", "antigravity-cli", "builtin", "skills"), source: "agy-builtin", scope: "global" },
    { dir: path.join(homeDir, ".codex", "skills"), source: "codex", scope: "global" },
    { dir: path.join(homeDir, ".agents", "skills"), source: "agents", scope: "global" },
    { dir: path.join(homeDir, ".claude", "skills"), source: "claude", scope: "global" },
  ];
  const pluginsDir = path.join(homeDir, ".gemini", "config", "plugins");
  if (fs.existsSync(pluginsDir)) {
    try {
      for (const e of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
        const sDir = !e.name.startsWith(".") && e.isDirectory() ? path.join(pluginsDir, e.name, "skills") : "";
        if (sDir && fs.existsSync(sDir)) roots.push({ dir: sDir, source: `plugin:${e.name}`, scope: "global" });
      }
    } catch { /* ignore unreadable plugins dir */ }
  }
  if (cwd) {
    roots.push(
      { dir: path.join(cwd, ".agents", "skills"), source: "project-agents", scope: "project" },
      { dir: path.join(cwd, ".gemini", "skills"), source: "project-gemini", scope: "project" },
      { dir: path.join(cwd, ".claude", "skills"), source: "project-claude", scope: "project" },
    );
  }
  const found = [];
  for (const root of roots) {
    if (!fs.existsSync(root.dir)) continue;
    let entries = [];
    try { entries = fs.readdirSync(root.dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const skillFile = path.join(root.dir, entry.name, "SKILL.md");
      if (!fs.existsSync(skillFile)) continue;
      let raw = "";
      try { raw = fs.readFileSync(skillFile, "utf8"); } catch { continue; }
      const { frontmatter, body } = parseFrontmatter(raw);
      const name = String(frontmatter.name || entry.name).trim();
      if (!name) continue;
      found.push({
        id: `skill:${root.source}:${name}`, kind: "skill", name, command: `/${name}`, mention: `@skill:${name}`,
        title: String(frontmatter.title || name).trim(),
        description: String(frontmatter.description || firstDescription(body)).trim().slice(0, 300),
        source: root.source, scope: root.scope, path: skillFile,
      });
    }
  }
  return found;
}

const normSkill = (raw) => {
  const name = String(raw?.name || "").trim();
  if (!name) return null;
  const source = String(raw?.source || "extensions").trim();
  return {
    id: String(raw?.id || `skill:${source}:${name}`), kind: "skill", name, command: `/${name}`, mention: `@skill:${name}`,
    title: String(raw?.title || name).trim(), description: String(raw?.description || "").trim().slice(0, 300),
    source, scope: raw?.scope === "project" ? "project" : "global", path: String(raw?.path || "").trim(),
  };
};

/**
 * Build unified searchable composer catalog (skills, MCP servers, rules, templates).
 */
export function buildComposerCatalog({ extensionsManager = null, cwd = "", homeDir = os.homedir(), query = "", kind = "", limit = 200 } = {}) {
  const resolvedCwd = cwd ? path.resolve(cwd) : "";
  const resolvedHome = path.resolve(homeDir || os.homedir());
  const scan = typeof extensionsManager?.scan === "function"
    ? extensionsManager.scan(resolvedCwd) || {}
    : typeof extensionsManager?.listAll === "function"
      ? extensionsManager.listAll({ cwd: resolvedCwd }) || {}
      : {};
  const rawTemplates = typeof extensionsManager?.listTemplates === "function"
    ? extensionsManager.listTemplates(resolvedCwd)
    : Array.isArray(scan.templates) ? scan.templates : [];

  const skillByName = new Map();
  const upsertSkill = (item) => {
    if (!item?.name) return;
    const key = item.name.toLowerCase();
    const prev = skillByName.get(key);
    if (!prev || (prev.scope !== "project" && item.scope === "project")) skillByName.set(key, item);
  };
  for (const s of Array.isArray(scan.skills) ? scan.skills : []) upsertSkill(normSkill(s));
  for (const s of scanSkillDirs(resolvedHome, resolvedCwd)) upsertSkill(s);

  const mcpByName = new Map();
  for (const m of Array.isArray(scan.mcpServers) ? scan.mcpServers : []) {
    const name = String(m?.name || "").trim();
    if (!name) continue;
    const transport = String(m.transport || "unknown");
    const enabled = m.enabled !== false;
    const item = {
      id: String(m.id || `mcp:${m.source || "global"}:${name}`), kind: "mcp", name, mention: `@mcp:${name}`,
      description: String(m.description || m.healthMessage || `${transport}${enabled ? "" : " (disabled)"}`).trim(),
      transport, enabled, source: String(m.source || "mcp_config"),
    };
    const prev = mcpByName.get(name.toLowerCase());
    if (!prev || (!prev.enabled && item.enabled)) mcpByName.set(name.toLowerCase(), item);
  }

  const ruleByKey = new Map();
  for (const r of Array.isArray(scan.rules) ? scan.rules : []) {
    const name = String(r?.name || "").trim();
    const dedupeKey = name ? String(r.path ? canonicalize(r.path) : `${r.scope}:${name}`) : "";
    if (!name || ruleByKey.has(dedupeKey)) continue;
    ruleByKey.set(dedupeKey, {
      id: String(r.id || `rule:${r.source || "global"}:${name}`), kind: "rule", name, mention: `@rule:${name}`,
      description: String(r.description || r.title || "").trim().slice(0, 300),
      source: String(r.source || "rules"), scope: r.scope === "project" ? "project" : "global", path: String(r.path || "").trim(),
    });
  }

  const templates = (Array.isArray(rawTemplates) ? rawTemplates : [])
    .map((t) => {
      const cmdRaw = String(t?.cmd || t?.command || t?.name || "").trim();
      if (!cmdRaw) return null;
      const command = cmdRaw.startsWith("/") ? cmdRaw : `/${cmdRaw}`;
      const name = String(t?.name || command.slice(1)).trim();
      return {
        id: String(t?.id || `tpl:${name}`), kind: "template", name, command,
        title: String(t?.title || name).trim(), description: String(t?.desc ?? t?.description ?? "").trim().slice(0, 300),
        prompt: String(t?.prompt || ""), scope: String(t?.scope || "global"),
      };
    })
    .filter(Boolean);

  const kindNorm = String(kind || "").trim().toLowerCase();
  const want = (k) => !kindNorm || kindNorm === "all" || kindNorm === k;
  const skillsOut = want("skill") ? filterAndRank([...skillByName.values()], query, limit) : [];
  const mcpOut = want("mcp") ? filterAndRank([...mcpByName.values()], query, limit) : [];
  const rulesOut = want("rule") ? filterAndRank([...ruleByKey.values()], query, limit) : [];
  const templatesOut = want("template") ? filterAndRank(templates, query, limit) : [];

  return {
    ok: true, cwd: resolvedCwd, skills: skillsOut, mcpServers: mcpOut, rules: rulesOut, templates: templatesOut,
    counts: { skills: skillsOut.length, mcpServers: mcpOut.length, rules: rulesOut.length, templates: templatesOut.length },
    generatedAt: Date.now(),
  };
}

/**
 * Lightweight mixed CJK/ASCII prompt token estimator (no external tokenizer).
 */
export function estimatePromptTokens(text = "", attachments = [], composerContexts = []) {
  let cjk = 0;
  let other = 0;
  const add = (val) => {
    const s = String(val ?? "");
    const c = (s.match(CJK_RE) || []).length;
    cjk += c;
    other += s.length - c;
  };
  add(text);
  for (const att of Array.isArray(attachments) ? attachments : []) {
    if (!att || typeof att !== "object") { add(att); continue; }
    if (att.content || att.text) add(att.content || att.text);
    else if (Number(att.size || att.bytes) > 0) other += Number(att.size || att.bytes);
    add(att.name);
  }
  for (const ctx of Array.isArray(composerContexts) ? composerContexts : []) {
    if (!ctx || typeof ctx !== "object") { add(ctx); continue; }
    add(ctx.label || ctx.name);
    add(ctx.content || ctx.text || ctx.description);
    add(ctx.path);
  }
  return Math.ceil(cjk * 1.2 + other / 4);
}

function runGit(cwd, args) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 8_000, maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    throw makeError(`git ${args[0]} failed: ${String(err?.stderr || err?.message || err).trim()}`, 400);
  }
}

function makeItem({ kind, label, summary, content, filePath = "", meta = {}, maxBytes }) {
  const trunc = truncateUtf8(content, maxBytes);
  return {
    ok: true,
    item: {
      id: `ctx:${kind}:${crypto.randomBytes(4).toString("hex")}`, kind, label, summary,
      content: trunc.text, path: filePath, meta: { ...meta, totalBytes: trunc.bytes },
      estimatedTokens: estimatePromptTokens(trunc.text), truncated: trunc.truncated,
    },
  };
}

/**
 * Resolve one dynamic workspace context (`#`) payload safely.
 */
export function resolveDynamicContext({ kind, cwd = "", chatId = "", params = {}, terminalManager = null, browserBridge = null, browserWatcher = null, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  const rawKind = String(kind || "").trim().toLowerCase();
  const k = rawKind === "file" ? "file_range" : rawKind;
  const resolvedCwd = cwd ? path.resolve(cwd) : "";

  if (k === "diff" || k === "staged") {
    if (!resolvedCwd) throw makeError("cwd is required for git diff", 400);
    const staged = k === "staged";
    const stat = runGit(resolvedCwd, staged ? ["diff", "--cached", "--stat"] : ["diff", "--stat"]).trim();
    const diff = runGit(resolvedCwd, staged ? ["diff", "--cached"] : ["diff"]).trim();
    const filesChanged = stat ? Math.max(0, stat.split("\n").length - 1) : 0;
    return makeItem({
      kind: k,
      label: staged ? "Git Staged Diff" : "Git Diff",
      summary: diff ? `${filesChanged} file(s) changed` : "Working tree clean",
      content: diff ? `${stat ? `${stat}\n\n` : ""}${diff}` : "(no changes)",
      meta: { staged, filesChanged },
      maxBytes,
    });
  }

  if (k === "branch") {
    if (!resolvedCwd) throw makeError("cwd is required for git branch", 400);
    const branch = runGit(resolvedCwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    const status = runGit(resolvedCwd, ["status", "--short"]).trim();
    const log = runGit(resolvedCwd, ["log", "-n", "5", "--oneline"]).trim();
    return makeItem({
      kind: "branch",
      label: `Branch: ${branch}`,
      summary: status ? `${status.split("\n").length} modified entry(s)` : "clean",
      content: [`Branch: ${branch}`, "", "Status:", status || "(clean)", "", "Recent commits:", log || "(none)"].join("\n"),
      meta: { branch },
      maxBytes,
    });
  }

  if (k === "terminal") {
    if (!terminalManager) throw makeError("terminalManager is unavailable", 503);
    const sessions = typeof terminalManager.listTerminals === "function" ? terminalManager.listTerminals(chatId) : [];
    const targetId = String(params?.termId || "").trim() || [...sessions].sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0))[0]?.termId || sessions[0]?.id || "";
    if (!targetId) throw makeError("No active terminal session found for chat", 404);
    const snap = terminalManager.getBuffer(chatId, targetId);
    const lines = stripAnsi(snap?.buffer || "").split("\n");
    const maxLines = Math.max(10, Math.min(500, Number(params?.lines) || DEFAULT_TERMINAL_LINES));
    return makeItem({ kind: "terminal", label: `Terminal: ${snap?.title || targetId}`, summary: `Last ${Math.min(lines.length, maxLines)} of ${lines.length} line(s)`, content: lines.slice(-maxLines).join("\n"), meta: { termId: targetId, status: snap?.status || "", totalLines: lines.length }, maxBytes });
  }

  if (k === "browser") {
    const bridge = browserBridge || browserWatcher;
    if (!bridge) throw makeError("browserBridge is unavailable", 503);
    const limit = Number(params?.limit) || 20;
    const cRes = typeof bridge.getConsoleLogs === "function" ? bridge.getConsoleLogs(chatId, { level: "error", limit }) : { entries: [], navState: {} };
    const nRes = typeof bridge.getNetworkLogs === "function" ? bridge.getNetworkLogs(chatId, { failedOnly: true, limit }) : { entries: [], navState: {} };
    const nav = cRes?.navState?.url ? cRes.navState : nRes?.navState || {};
    const cLines = (cRes?.entries || []).map((e) => `- [console.error] ${e.text || e.message || ""}`.trim());
    const nLines = (nRes?.entries || []).map((e) => `- [${e.status || "ERR"}] ${e.method || "GET"} ${e.url || ""} ${e.error || e.statusText || ""}`.trim());
    const content = [`URL: ${nav.url || "(none)"}`, `Title: ${nav.title || "(none)"}`, "", `Console errors (${cLines.length}):`, cLines.join("\n") || "(none)", "", `Failed network requests (${nLines.length}):`, nLines.join("\n") || "(none)"].join("\n");
    return makeItem({ kind: "browser", label: nav.title ? `Browser: ${nav.title}` : "Browser Context", summary: `${cLines.length} console error(s), ${nLines.length} failed request(s)`, content, meta: { url: nav.url || "", consoleErrors: cLines.length, failedRequests: nLines.length }, maxBytes });
  }

  if (k === "file_range") {
    if (!resolvedCwd) throw makeError("cwd is required for file_range", 400);
    let rawPath = String(params?.path || "").trim();
    let refStart = params?.startLine;
    let refEnd = params?.endLine;
    const rawRef = String(params?.ref || "").trim();
    if (!rawPath && rawRef) {
      const m = rawRef.match(/^(.*?):(\d+)(?:-(\d+))?$/);
      if (m) {
        rawPath = m[1].trim();
        if (refStart === undefined) refStart = Number(m[2]);
        if (refEnd === undefined) refEnd = Number(m[3] || m[2]);
      } else {
        rawPath = rawRef;
      }
    }
    if (!rawPath) throw makeError("params.path is required", 400);
    const rootReal = canonicalize(resolvedCwd);
    const absCandidate = path.isAbsolute(rawPath) ? rawPath : path.join(resolvedCwd, rawPath);
    const fileReal = canonicalize(absCandidate);
    if (!isInsideRoot(fileReal, rootReal)) throw makeError("Access denied: path escapes workspace root", 403);
    const relPath = path.relative(rootReal, fileReal).replace(/\\/g, "/");
    if (isSensitiveRelPath(relPath)) throw makeError("Access denied: sensitive path blocked", 403);
    if (!fs.existsSync(fileReal)) throw makeError(`File not found: ${rawPath}`, 404);
    if (!fs.statSync(fileReal).isFile()) throw makeError("Target path is not a regular file", 400);
    const buf = fs.readFileSync(fileReal);
    if (buf.subarray(0, 4096).includes(0)) throw makeError("Binary files are not supported", 400);
    const allLines = buf.toString("utf8").split(/\r?\n/);
    const startLine = Math.max(1, Math.floor(Number(refStart) || 1));
    const endLine = Math.min(allLines.length, Math.max(startLine, Math.floor(Number(refEnd) || startLine + DEFAULT_FILE_MAX_LINES - 1)));
    const content = allLines.slice(startLine - 1, endLine).map((line, i) => `${startLine + i}: ${line}`).join("\n");
    return makeItem({ kind: "file_range", label: `${relPath}:${startLine}-${endLine}`, summary: `${endLine - startLine + 1} of ${allLines.length} line(s)`, content, filePath: relPath, meta: { startLine, endLine, totalLines: allLines.length }, maxBytes });
  }

  throw makeError(`Unsupported context kind: ${k}`, 400);
}

/**
 * Compile user text plus selected composer chips into an unambiguous agent prompt payload.
 */
export function compileComposerContextBlock(rawText = "", composerContexts = []) {
  const userText = String(rawText ?? "");
  const list = Array.isArray(composerContexts) ? composerContexts.filter((c) => c && typeof c === "object") : [];
  if (list.length === 0) return { text: userText, invokedSkills: [], attachedContexts: [], estimatedTokens: estimatePromptTokens(userText) };

  const blocks = [];
  const invokedSkills = [];
  const attachedContexts = [];
  const skills = list.filter((c) => c.kind === "skill");
  const mcps = list.filter((c) => c.kind === "mcp");
  const rules = list.filter((c) => c.kind === "rule");
  const dynamics = list.filter((c) => !["skill", "mcp", "rule"].includes(c.kind));

  if (skills.length) {
    const lines = ["【指定调用 Skill（必须先读取并严格遵循对应 SKILL.md 规范执行）】"];
    for (const s of skills) {
      const name = String(s.name || s.label || "").trim();
      const skillPath = String(s.path || "").trim();
      invokedSkills.push({ name, path: skillPath, source: String(s.source || ""), scope: String(s.scope || "") });
      lines.push(`- Skill \`${name}\`${skillPath ? ` → 请先读取：\`${skillPath}\`` : ""}${s.description ? `（${s.description}）` : ""}`);
    }
    blocks.push(lines.join("\n"));
  }
  if (mcps.length) {
    const lines = ["【指定关联 MCP 服务】"];
    for (const m of mcps) {
      const name = String(m.name || m.label || "").trim();
      attachedContexts.push({ kind: "mcp", label: name, source: String(m.source || "") });
      lines.push(`- MCP \`${name}\`${m.transport ? ` [${m.transport}]` : ""}${m.description ? `：${m.description}` : ""}`);
    }
    blocks.push(lines.join("\n"));
  }
  if (rules.length) {
    const lines = ["【指定参考规则（Rule）】"];
    for (const r of rules) {
      const name = String(r.name || r.label || "").trim();
      const rulePath = String(r.path || "").trim();
      attachedContexts.push({ kind: "rule", label: name, path: rulePath });
      lines.push(`- Rule \`${name}\`${rulePath ? `（\`${rulePath}\`）` : ""}${r.description ? `：${r.description}` : ""}`);
    }
    blocks.push(lines.join("\n"));
  }
  for (const ctx of dynamics) {
    const label = String(ctx.label || ctx.kind || "Context").trim();
    const header = [`### ${label}`, ctx.summary ? `摘要：${ctx.summary}` : "", ctx.path ? `路径：\`${ctx.path}\`` : "", ctx.truncated ? "注意：内容已按长度上限截断。" : ""].filter(Boolean).join("\n");
    attachedContexts.push({ kind: String(ctx.kind || "context"), label, path: String(ctx.path || ""), truncated: Boolean(ctx.truncated) });
    blocks.push(`${header}\n\`\`\`\n${String(ctx.content ?? "").trim()}\n\`\`\``);
  }

  const text = userText.trim() ? `${blocks.join("\n\n")}\n\n---\n\n${userText}` : blocks.join("\n\n");
  return { text, invokedSkills, attachedContexts, estimatedTokens: estimatePromptTokens(text) };
}
