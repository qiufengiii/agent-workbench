import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeJsonAtomic } from "./chat-store.mjs";

export const TEMPLATES_STORE_VERSION = 1;
export const TEMPLATE_SCOPES = Object.freeze(["global", "workspace", "project"]);
const MAX_EXTENSION_FILE_BYTES = 512 * 1024;
const ALLOWED_TEXT_EXTS = new Set([".md", ".markdown", ".txt", ".json", ".yaml", ".yml", ".toml"]);
const SENSITIVE_KEY_RE =
  /(?:token|secret|api[_-]?key|access[_-]?key|private[_-]?key|password|passwd|pwd|auth|authorization|cookie|bearer|credential|session[_-]?id|client[_-]?secret|signing[_-]?key)/i;
const SENSITIVE_VALUE_RE = /^(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|Bearer\s+\S{8,}|xox[baprs]-[A-Za-z0-9-]{10,})$/i;
const SENSITIVE_ARG_FLAG_RE =
  /^(--?(?:token|secret|api[-_]?key|access[-_]?key|password|passwd|auth|authorization|key|bearer)=)(.+)$/i;

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function createHttpError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function expandHomePath(rawPath, homeDir) {
  if (typeof rawPath !== "string") return "";
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

/**
 * Resolve a path to its canonical realpath by walking up to the nearest existing ancestor.
 * Handles macOS `/var -> /private/var` and detects symlink escapes even for not-yet-created files.
 */
function canonicalizePath(targetPath) {
  const resolved = path.resolve(targetPath);
  const tailSegments = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return tailSegments.length > 0 ? path.join(real, ...tailSegments.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      tailSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function isInsideDir(candidateRealPath, rootRealPath) {
  if (!candidateRealPath || !rootRealPath) return false;
  if (candidateRealPath === rootRealPath) return true;
  const rel = path.relative(rootRealPath, candidateRealPath);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function maskSecretValue(val) {
  const str = String(val ?? "");
  if (!str) return "";
  if (str.length <= 6) return "***";
  return `${str.slice(0, 3)}***${str.slice(-2)}`;
}

export function redactUrlSecrets(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return "";
  try {
    const u = new URL(rawUrl);
    if (u.password) u.password = "***";
    if (u.username && SENSITIVE_KEY_RE.test(u.username)) u.username = "***";
    for (const key of Array.from(u.searchParams.keys())) {
      if (SENSITIVE_KEY_RE.test(key)) {
        u.searchParams.set(key, "***");
      }
    }
    return u.toString();
  } catch {
    return rawUrl.replace(/([?&](?:token|key|api_key|secret|auth|password)=)[^&\s]+/gi, "$1***");
  }
}

export function redactKeyValueMap(obj) {
  if (!isPlainObject(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const strVal = String(v ?? "");
    if (SENSITIVE_KEY_RE.test(k) || SENSITIVE_VALUE_RE.test(strVal)) {
      out[k] = maskSecretValue(strVal);
    } else {
      out[k] = strVal;
    }
  }
  return out;
}

export function redactArgs(args) {
  if (!Array.isArray(args)) return [];
  const out = [];
  let redactNext = false;
  for (const raw of args) {
    const str = String(raw ?? "");
    if (redactNext) {
      out.push(maskSecretValue(str));
      redactNext = false;
      continue;
    }
    const eqMatch = str.match(SENSITIVE_ARG_FLAG_RE);
    if (eqMatch) {
      out.push(`${eqMatch[1]}${maskSecretValue(eqMatch[2])}`);
      continue;
    }
    if (/^--?(?:token|secret|api[-_]?key|access[-_]?key|password|passwd|auth|authorization|bearer)$/i.test(str)) {
      out.push(str);
      redactNext = true;
      continue;
    }
    if (SENSITIVE_VALUE_RE.test(str)) {
      out.push(maskSecretValue(str));
      continue;
    }
    if (/^https?:\/\//i.test(str)) {
      out.push(redactUrlSecrets(str));
      continue;
    }
    out.push(str);
  }
  return out;
}

export function redactMcpServerEntry(name, rawEntry, meta = {}) {
  const entry = isPlainObject(rawEntry) ? rawEntry : {};
  const enabled = !(entry.disabled === true || entry.enabled === false);
  const command = typeof entry.command === "string" ? entry.command.trim() : "";
  const url = typeof entry.url === "string" ? redactUrlSecrets(entry.url.trim()) : "";
  const serverUrl = typeof entry.serverUrl === "string" ? redactUrlSecrets(entry.serverUrl.trim()) : "";
  const effectiveUrl = url || serverUrl;
  const transport = entry.transport
    ? String(entry.transport)
    : effectiveUrl
      ? "http"
      : command
        ? "stdio"
        : "unknown";

  const env = redactKeyValueMap(entry.env);
  const headers = redactKeyValueMap(entry.headers);
  const args = redactArgs(entry.args);

  let health = "healthy";
  let healthMessage = "配置正常";
  if (!enabled) {
    health = "disabled";
    healthMessage = "已停用";
  } else if (!command && !effectiveUrl) {
    health = "error";
    healthMessage = "缺少 command 或 url 配置";
  } else if (command && path.isAbsolute(command) && !fs.existsSync(command)) {
    health = "warning";
    healthMessage = `命令路径不存在: ${command}`;
  } else if (effectiveUrl && !/^https?:\/\//i.test(effectiveUrl)) {
    health = "warning";
    healthMessage = `URL 协议非常规: ${effectiveUrl}`;
  }

  return {
    id: `mcp:${meta.source || "global"}:${name}`,
    name: String(name),
    enabled,
    transport,
    command,
    args,
    url: effectiveUrl,
    env,
    headers,
    envKeys: Object.keys(env),
    headerKeys: Object.keys(headers),
    disabledTools: Array.isArray(entry.disabledTools) ? entry.disabledTools.map(String) : [],
    scope: meta.scope || "global",
    source: meta.source || "mcp_config",
    configPath: meta.configPath || "",
    health,
    healthMessage,
  };
}

/**
 * Parse simple YAML frontmatter (`--- ... ---`) at the top of a Markdown file.
 */
export function parseFrontmatter(content) {
  const text = String(content ?? "");
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return { frontmatter: {}, body: text };
  }
  const rawYaml = match[1];
  const frontmatter = {};
  for (const line of rawYaml.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = trimmed.slice(0, colonIdx).trim();
    let val = trimmed.slice(colonIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    if (key) frontmatter[key] = val;
  }
  return {
    frontmatter,
    body: text.slice(match[0].length),
  };
}

function extractFirstHeading(body) {
  const match = String(body || "").match(/^\s*#\s+(.+?)\s*$/m);
  return match ? match[1].trim() : "";
}

function extractFirstParagraph(body) {
  const lines = String(body || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("```") && !l.startsWith(">") && !l.startsWith("---"));
  return (lines[0] || "").slice(0, 220);
}

function safeStat(filePath) {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function safeLstat(filePath) {
  try {
    return fs.lstatSync(filePath);
  } catch {
    return null;
  }
}

function writeTextAtomic(filePath, text) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const rand = crypto.randomBytes(6).toString("hex");
  const tmpPath = `${filePath}.tmp.${process.pid}.${rand}`;
  try {
    fs.writeFileSync(tmpPath, text, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

function normalizeTemplateCmd(rawCmd) {
  const trimmed = String(rawCmd ?? "").trim();
  if (!trimmed) {
    throw createHttpError("命令名（cmd）不能为空", 400);
  }
  const withSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  if (!/^\/[A-Za-z0-9][A-Za-z0-9_:-]{0,47}$/.test(withSlash)) {
    throw createHttpError("命令名仅支持字母、数字、下划线、连字符和冒号（如 /review-pr）", 400);
  }
  return withSlash;
}

function normalizeTemplateScope(rawScope) {
  const clean = String(rawScope || "global").trim().toLowerCase();
  if (TEMPLATE_SCOPES.includes(clean)) return clean;
  return "global";
}

function normalizeStoredTemplate(raw) {
  if (!isPlainObject(raw)) return null;
  const id = String(raw.id || "").trim();
  const prompt = String(raw.prompt || "").trim();
  if (!id || !prompt) return null;
  let cmd = "";
  try {
    cmd = normalizeTemplateCmd(raw.cmd);
  } catch {
    return null;
  }
  const now = Date.now();
  return {
    id,
    cmd,
    title: String(raw.title || cmd.slice(1)).trim().slice(0, 120),
    desc: String(raw.desc || "").trim().slice(0, 300),
    prompt: prompt.slice(0, 20_000),
    scope: normalizeTemplateScope(raw.scope),
    createdAt: Number(raw.createdAt || now),
    updatedAt: Number(raw.updatedAt || raw.createdAt || now),
  };
}

export class ExtensionsManager {
  constructor({ stateDir, homeDir, logger } = {}) {
    this.homeDir = path.resolve(homeDir || os.homedir());
    this.stateDir = path.resolve(stateDir || path.join(process.cwd(), "state"));
    this.templatesPath = path.join(this.stateDir, "prompt-templates.json");
    this.logger = logger || console;
    this._knownCwds = new Set();
    this._templates = [];
    this._loadTemplates();
  }

  _rememberCwd(cwd) {
    if (typeof cwd !== "string" || !cwd.trim()) return "";
    const resolved = path.resolve(expandHomePath(cwd, this.homeDir));
    if (this._knownCwds.size >= 64 && !this._knownCwds.has(resolved)) {
      const oldest = this._knownCwds.values().next().value;
      if (oldest) this._knownCwds.delete(oldest);
    }
    this._knownCwds.add(resolved);
    return resolved;
  }

  _getSkillRoots(cwd = "") {
    const roots = [
      { dir: path.join(this.homeDir, ".gemini", "config", "skills"), source: "gemini-config", scope: "global", writable: true },
      { dir: path.join(this.homeDir, ".gemini", "antigravity-cli", "skills"), source: "antigravity-cli", scope: "global", writable: true },
      { dir: path.join(this.homeDir, ".codex", "skills"), source: "codex", scope: "global", writable: true },
      { dir: path.join(this.homeDir, ".agents", "skills"), source: "agents", scope: "global", writable: true },
      { dir: path.join(this.homeDir, ".claude", "skills"), source: "claude", scope: "global", writable: true },
    ];
    if (cwd) {
      roots.push(
        { dir: path.join(cwd, ".agents", "skills"), source: "project-agents", scope: "project", writable: true },
        { dir: path.join(cwd, ".gemini", "skills"), source: "project-gemini", scope: "project", writable: true },
        { dir: path.join(cwd, ".claude", "skills"), source: "project-claude", scope: "project", writable: true },
      );
    }
    return roots;
  }

  _getRuleTargets(cwd = "") {
    const files = [
      { file: path.join(this.homeDir, ".gemini", "GEMINI.md"), source: "gemini-global", scope: "global", writable: true },
      { file: path.join(this.homeDir, ".gemini", "AGENTS.md"), source: "gemini-global", scope: "global", writable: true },
      { file: path.join(this.homeDir, ".codex", "AGENTS.md"), source: "codex-global", scope: "global", writable: true },
      { file: path.join(this.homeDir, ".claude", "CLAUDE.md"), source: "claude-global", scope: "global", writable: true },
    ];
    const dirs = [
      { dir: path.join(this.homeDir, ".gemini", "config", "rules"), source: "gemini-rules", scope: "global", writable: true },
      { dir: path.join(this.homeDir, ".agents", "rules"), source: "agents-rules", scope: "global", writable: true },
      { dir: path.join(this.homeDir, ".claude", "rules"), source: "claude-rules", scope: "global", writable: true },
    ];
    if (cwd) {
      files.push(
        { file: path.join(cwd, "AGENTS.md"), source: "project-agents", scope: "project", writable: true },
        { file: path.join(cwd, "AGENTS.local.md"), source: "project-agents-local", scope: "project", writable: true },
        { file: path.join(cwd, "CLAUDE.md"), source: "project-claude", scope: "project", writable: true },
        { file: path.join(cwd, "CLAUDE.local.md"), source: "project-claude-local", scope: "project", writable: true },
        { file: path.join(cwd, "GEMINI.md"), source: "project-gemini", scope: "project", writable: true },
      );
      dirs.push(
        { dir: path.join(cwd, "rules"), source: "project-rules", scope: "project", writable: true },
        { dir: path.join(cwd, ".agents", "rules"), source: "project-agents-rules", scope: "project", writable: true },
        { dir: path.join(cwd, ".gemini", "rules"), source: "project-gemini-rules", scope: "project", writable: true },
        { dir: path.join(cwd, ".claude", "rules"), source: "project-claude-rules", scope: "project", writable: true },
      );
    }
    return { files, dirs };
  }

  _getMcpConfigCandidates(cwd = "") {
    const candidates = [
      { file: path.join(this.homeDir, ".gemini", "antigravity-cli", "mcp_config.json"), source: "antigravity-cli", scope: "global" },
      { file: path.join(this.homeDir, ".gemini", "config", "mcp_config.json"), source: "gemini-config", scope: "global" },
      { file: path.join(this.homeDir, ".gemini", "settings.json"), source: "gemini-settings", scope: "global" },
      { file: path.join(this.homeDir, ".claude.json"), source: "claude-global", scope: "global" },
    ];
    if (cwd) {
      candidates.push(
        { file: path.join(cwd, ".gemini", "mcp_config.json"), source: "project-gemini", scope: "project" },
        { file: path.join(cwd, ".mcp.json"), source: "project-mcp", scope: "project" },
      );
    }
    return candidates;
  }

  _getHookSettingsCandidates(cwd = "") {
    const candidates = [
      { file: path.join(this.homeDir, ".gemini", "config", "settings.json"), source: "gemini-config", scope: "global" },
      { file: path.join(this.homeDir, ".gemini", "antigravity-cli", "settings.json"), source: "antigravity-cli", scope: "global" },
      { file: path.join(this.homeDir, ".gemini", "settings.json"), source: "gemini-settings", scope: "global" },
      { file: path.join(this.homeDir, ".claude", "settings.json"), source: "claude-settings", scope: "global" },
    ];
    if (cwd) {
      candidates.push(
        { file: path.join(cwd, ".gemini", "settings.json"), source: "project-gemini", scope: "project" },
        { file: path.join(cwd, ".claude", "settings.json"), source: "project-claude", scope: "project" },
      );
    }
    return candidates;
  }

  _scanSkills(cwd = "") {
    const skills = [];
    const seenPaths = new Set();

    for (const root of this._getSkillRoots(cwd)) {
      const rootStat = safeStat(root.dir);
      if (!rootStat || !rootStat.isDirectory()) continue;

      let entries = [];
      try {
        entries = fs.readdirSync(root.dir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const entryPath = path.join(root.dir, entry.name);
        let skillFile = "";
        let dirPath = "";

        const lstat = safeLstat(entryPath);
        if (!lstat) continue;
        const stat = safeStat(entryPath);

        if (!stat) {
          // Broken symlink
          skills.push({
            id: `skill:${root.source}:${entry.name}`,
            name: entry.name,
            description: "",
            scope: root.scope,
            source: root.source,
            path: path.join(entryPath, "SKILL.md"),
            dirPath: entryPath,
            health: "error",
            healthMessage: "符号链接已失效或目标不可访问",
            writable: false,
            updatedAt: 0,
            sizeBytes: 0,
          });
          continue;
        }

        if (stat.isDirectory()) {
          const candidate = path.join(entryPath, "SKILL.md");
          if (!fs.existsSync(candidate)) continue;
          skillFile = candidate;
          dirPath = entryPath;
        } else if (stat.isFile() && /\.md$/i.test(entry.name)) {
          skillFile = entryPath;
          dirPath = root.dir;
        } else {
          continue;
        }

        const canonical = canonicalizePath(skillFile);
        if (seenPaths.has(canonical)) continue;
        seenPaths.add(canonical);

        const fstat = safeStat(skillFile);
        let content = "";
        let health = "healthy";
        let healthMessage = "正常";
        try {
          content = fs.readFileSync(skillFile, "utf8");
        } catch (err) {
          health = "error";
          healthMessage = `读取失败: ${err.message}`;
        }

        const { frontmatter, body } = parseFrontmatter(content);
        const name = String(frontmatter.name || extractFirstHeading(body) || entry.name.replace(/\.md$/i, "")).trim();
        const description = String(frontmatter.description || extractFirstParagraph(body) || "").trim();

        if (health === "healthy") {
          if (!content.trim()) {
            health = "warning";
            healthMessage = "SKILL.md 内容为空";
          } else if (!frontmatter.description && !description) {
            health = "warning";
            healthMessage = "缺少描述信息（建议在 frontmatter 中补充 description）";
          }
        }

        skills.push({
          id: `skill:${root.source}:${name}`,
          name,
          description: description.slice(0, 300),
          scope: root.scope,
          source: root.source,
          path: skillFile,
          dirPath,
          health,
          healthMessage,
          writable: Boolean(root.writable),
          updatedAt: fstat ? Math.floor(fstat.mtimeMs) : 0,
          sizeBytes: fstat ? fstat.size : 0,
        });
      }
    }

    skills.sort((a, b) => a.name.localeCompare(b.name));
    return skills;
  }

  _readRuleEntry(filePath, { source, scope, writable }) {
    const fstat = safeStat(filePath);
    if (!fstat || !fstat.isFile()) return null;
    let content = "";
    let health = "healthy";
    let healthMessage = "正常";
    try {
      content = fs.readFileSync(filePath, "utf8");
    } catch (err) {
      health = "error";
      healthMessage = `读取失败: ${err.message}`;
    }
    const { frontmatter, body } = parseFrontmatter(content);
    const fileName = path.basename(filePath);
    const title = String(frontmatter.title || frontmatter.name || extractFirstHeading(body) || fileName).trim();
    const description = String(frontmatter.description || extractFirstParagraph(body) || "").trim();
    const trigger = String(frontmatter.trigger || "").trim();
    if (health === "healthy" && !content.trim()) {
      health = "warning";
      healthMessage = "规则文件为空";
    }
    return {
      id: `rule:${source}:${fileName}`,
      name: fileName,
      title,
      description: description.slice(0, 300),
      trigger,
      scope,
      source,
      path: filePath,
      health,
      healthMessage,
      writable: Boolean(writable),
      updatedAt: Math.floor(fstat.mtimeMs),
      sizeBytes: fstat.size,
    };
  }

  _scanRules(cwd = "") {
    const rules = [];
    const seenPaths = new Set();
    const { files, dirs } = this._getRuleTargets(cwd);

    for (const item of files) {
      if (!fs.existsSync(item.file)) continue;
      const canonical = canonicalizePath(item.file);
      if (seenPaths.has(canonical)) continue;
      seenPaths.add(canonical);
      const rule = this._readRuleEntry(item.file, item);
      if (rule) rules.push(rule);
    }

    for (const root of dirs) {
      const stat = safeStat(root.dir);
      if (!stat || !stat.isDirectory()) continue;
      let entries = [];
      try {
        entries = fs.readdirSync(root.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        if (!/\.md$/i.test(entry.name)) continue;
        const filePath = path.join(root.dir, entry.name);
        const canonical = canonicalizePath(filePath);
        if (seenPaths.has(canonical)) continue;
        seenPaths.add(canonical);
        const rule = this._readRuleEntry(filePath, root);
        if (rule) rules.push(rule);
      }
    }

    rules.sort((a, b) => {
      if (a.scope !== b.scope) return a.scope === "project" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return rules;
  }

  _scanMcpServers(cwd = "") {
    const servers = [];
    const seenKeys = new Set();

    for (const cand of this._getMcpConfigCandidates(cwd)) {
      if (!fs.existsSync(cand.file)) continue;
      let parsed = null;
      try {
        parsed = JSON.parse(fs.readFileSync(cand.file, "utf8"));
      } catch (err) {
        servers.push({
          id: `mcp-error:${cand.source}`,
          name: path.basename(cand.file),
          enabled: false,
          transport: "unknown",
          command: "",
          args: [],
          url: "",
          env: {},
          headers: {},
          envKeys: [],
          headerKeys: [],
          disabledTools: [],
          scope: cand.scope,
          source: cand.source,
          configPath: cand.file,
          health: "error",
          healthMessage: `JSON 解析失败: ${err.message}`,
          parseError: true,
        });
        continue;
      }
      const map = isPlainObject(parsed?.mcpServers) ? parsed.mcpServers : null;
      if (!map) continue;

      for (const [name, entry] of Object.entries(map)) {
        const dedupeKey = `${canonicalizePath(cand.file)}::${name}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);
        servers.push(
          redactMcpServerEntry(name, entry, {
            scope: cand.scope,
            source: cand.source,
            configPath: cand.file,
          }),
        );
      }
    }

    servers.sort((a, b) => a.name.localeCompare(b.name));
    return servers;
  }

  _scanHooks(cwd = "") {
    const hooks = [];
    const seenFiles = new Set();

    for (const cand of this._getHookSettingsCandidates(cwd)) {
      if (!fs.existsSync(cand.file)) continue;
      const canonical = canonicalizePath(cand.file);
      if (seenFiles.has(canonical)) continue;
      seenFiles.add(canonical);

      let parsed = null;
      try {
        parsed = JSON.parse(fs.readFileSync(cand.file, "utf8"));
      } catch (err) {
        hooks.push({
          id: `hook-error:${cand.source}`,
          event: "parse_error",
          matcher: "",
          type: "error",
          command: "",
          timeout: 0,
          scope: cand.scope,
          source: cand.source,
          path: cand.file,
          health: "error",
          healthMessage: `settings.json 解析失败: ${err.message}`,
          enabled: false,
        });
        continue;
      }

      const rawHooks = parsed?.hooks;
      if (!isPlainObject(rawHooks)) continue;

      let idx = 0;
      for (const [eventName, entries] of Object.entries(rawHooks)) {
        const list = Array.isArray(entries) ? entries : isPlainObject(entries) ? [entries] : [];
        for (const group of list) {
          if (!isPlainObject(group)) continue;
          const matcher = String(group.matcher || "*").trim();
          const nested = Array.isArray(group.hooks) ? group.hooks : [group];
          for (const h of nested) {
            if (!isPlainObject(h)) continue;
            const command = String(h.command || h.script || h.url || "").trim();
            const type = String(h.type || (h.url ? "http" : "command")).trim();
            const timeout = Number(h.timeout || 0);
            const enabled = h.enabled !== false && h.disabled !== true;
            const health = !enabled ? "disabled" : command ? "healthy" : "warning";
            const healthMessage = !enabled ? "已停用" : command ? "正常" : "未指定执行命令";
            hooks.push({
              id: `hook:${cand.source}:${eventName}:${idx++}`,
              event: eventName,
              matcher,
              type,
              command,
              timeout: Number.isFinite(timeout) ? timeout : 0,
              scope: cand.scope,
              source: cand.source,
              path: cand.file,
              health,
              healthMessage,
              enabled,
            });
          }
        }
      }
    }

    return hooks;
  }

  listAll({ cwd = "" } = {}) {
    const resolvedCwd = cwd ? this._rememberCwd(cwd) : "";
    const skills = this._scanSkills(resolvedCwd);
    const rules = this._scanRules(resolvedCwd);
    const mcpServers = this._scanMcpServers(resolvedCwd);
    const hooks = this._scanHooks(resolvedCwd);
    const templates = this.listTemplates();

    const allItems = [...skills, ...rules, ...mcpServers, ...hooks];
    const issuesCount = allItems.filter((item) => item.health === "error" || item.health === "warning").length;

    return {
      cwd: resolvedCwd,
      skills,
      rules,
      mcpServers,
      hooks,
      templates,
      summary: {
        skillsCount: skills.length,
        rulesCount: rules.length,
        mcpCount: mcpServers.length,
        mcpEnabledCount: mcpServers.filter((m) => m.enabled).length,
        hooksCount: hooks.length,
        templatesCount: templates.length,
        issuesCount,
      },
      scannedAt: Date.now(),
    };
  }

  _collectSecurityAllowlist(cwd = "") {
    const cwds = new Set(this._knownCwds);
    if (cwd) {
      cwds.add(this._rememberCwd(cwd));
    }

    const readableDirs = [];
    const writableDirs = [];
    const readableFiles = [];
    const writableFiles = [];
    const mcpFiles = [];

    const addForCwd = (c) => {
      for (const r of this._getSkillRoots(c)) {
        const real = canonicalizePath(r.dir);
        readableDirs.push(real);
        if (r.writable) writableDirs.push(real);
      }
      const { files, dirs } = this._getRuleTargets(c);
      for (const f of files) {
        const real = canonicalizePath(f.file);
        readableFiles.push(real);
        if (f.writable) writableFiles.push(real);
      }
      for (const d of dirs) {
        const real = canonicalizePath(d.dir);
        readableDirs.push(real);
        if (d.writable) writableDirs.push(real);
      }
      for (const m of this._getMcpConfigCandidates(c)) {
        const real = canonicalizePath(m.file);
        readableFiles.push(real);
        mcpFiles.push(real);
      }
      for (const h of this._getHookSettingsCandidates(c)) {
        const real = canonicalizePath(h.file);
        readableFiles.push(real);
      }
    };

    addForCwd("");
    for (const c of cwds) {
      addForCwd(c);
    }

    return {
      readableDirs: Array.from(new Set(readableDirs)),
      writableDirs: Array.from(new Set(writableDirs)),
      readableFiles: Array.from(new Set(readableFiles)),
      writableFiles: Array.from(new Set(writableFiles)),
      mcpFiles: new Set(mcpFiles),
    };
  }

  _assertSafeTargetPath(targetPath, { mode = "read", cwd = "" } = {}) {
    if (typeof targetPath !== "string" || !targetPath.trim() || targetPath.includes("\0")) {
      throw createHttpError("目标文件路径非法", 400);
    }
    const expanded = expandHomePath(targetPath, this.homeDir);
    const resolved = path.resolve(expanded);
    const ext = path.extname(resolved).toLowerCase();
    if (!ALLOWED_TEXT_EXTS.has(ext)) {
      throw createHttpError(`不允许访问该扩展名文件: ${ext || "(无扩展名)"}`, 403);
    }

    // Resolve canonical realpath to block `..` traversal and symlink escapes
    const canonical = canonicalizePath(resolved);
    const allowlist = this._collectSecurityAllowlist(cwd);

    // Explicitly block symlink pointing outside allowed roots
    const lstat = safeLstat(resolved);
    if (lstat && lstat.isSymbolicLink()) {
      let realTarget = "";
      try {
        realTarget = fs.realpathSync(resolved);
      } catch {
        throw createHttpError("符号链接目标不存在或无法访问", 403);
      }
      const allowedDirs = mode === "write" ? allowlist.writableDirs : allowlist.readableDirs;
      const allowedFiles = mode === "write" ? allowlist.writableFiles : allowlist.readableFiles;
      const linkOk =
        allowedFiles.includes(realTarget) || allowedDirs.some((dir) => isInsideDir(realTarget, dir));
      if (!linkOk) {
        throw createHttpError("禁止通过符号链接越权访问扩展目录之外的文件", 403);
      }
    }

    const dirs = mode === "write" ? allowlist.writableDirs : allowlist.readableDirs;
    const files = mode === "write" ? allowlist.writableFiles : allowlist.readableFiles;
    const isAllowed = files.includes(canonical) || dirs.some((dir) => isInsideDir(canonical, dir));

    if (!isAllowed) {
      throw createHttpError(
        `禁止越权${mode === "write" ? "写入" : "读取"}受限路径：仅允许访问 Skills / Rules / Hooks / MCP 扩展文件`,
        403,
      );
    }

    const isMcpConfig = allowlist.mcpFiles.has(canonical);
    if (mode === "write" && isMcpConfig) {
      throw createHttpError("MCP 配置文件包含敏感凭据，请使用专用 MCP 启停接口操作，禁止直接覆盖写入", 403);
    }

    const writable =
      !isMcpConfig &&
      (allowlist.writableFiles.includes(canonical) ||
        allowlist.writableDirs.some((dir) => isInsideDir(canonical, dir)));

    return { resolved, canonical, writable, isMcpConfig };
  }

  _redactJsonSecretsForRead(rawText) {
    try {
      const parsed = JSON.parse(rawText);
      if (isPlainObject(parsed) && isPlainObject(parsed.mcpServers)) {
        const redactedServers = {};
        for (const [name, entry] of Object.entries(parsed.mcpServers)) {
          if (!isPlainObject(entry)) {
            redactedServers[name] = entry;
            continue;
          }
          const clone = { ...entry };
          if (isPlainObject(clone.env)) clone.env = redactKeyValueMap(clone.env);
          if (isPlainObject(clone.headers)) clone.headers = redactKeyValueMap(clone.headers);
          if (Array.isArray(clone.args)) clone.args = redactArgs(clone.args);
          if (typeof clone.url === "string") clone.url = redactUrlSecrets(clone.url);
          if (typeof clone.serverUrl === "string") clone.serverUrl = redactUrlSecrets(clone.serverUrl);
          redactedServers[name] = clone;
        }
        return `${JSON.stringify({ ...parsed, mcpServers: redactedServers }, null, 2)}\n`;
      }
    } catch {
      // Return raw text if invalid JSON so user can inspect the syntax issue
    }
    return rawText;
  }

  readFileSafe(targetPath, { cwd = "" } = {}) {
    const info = this._assertSafeTargetPath(targetPath, { mode: "read", cwd });
    const stat = safeStat(info.canonical);
    if (!stat || !stat.isFile()) {
      throw createHttpError(`扩展文件不存在: ${targetPath}`, 404);
    }
    if (stat.size > MAX_EXTENSION_FILE_BYTES) {
      throw createHttpError(`文件体积超过限制 (${MAX_EXTENSION_FILE_BYTES} bytes)`, 413);
    }
    let content = fs.readFileSync(info.canonical, "utf8");
    let redacted = false;
    if (info.isMcpConfig || path.basename(info.canonical) === "settings.json") {
      const maybeRedacted = this._redactJsonSecretsForRead(content);
      if (maybeRedacted !== content) {
        content = maybeRedacted;
        redacted = true;
      }
    }
    return {
      path: info.resolved,
      content,
      writable: info.writable && !redacted,
      redacted,
      sizeBytes: stat.size,
      updatedAt: Math.floor(stat.mtimeMs),
    };
  }

  writeFileSafe(targetPath, content, { cwd = "" } = {}) {
    if (typeof content !== "string") {
      throw createHttpError("文件内容必须为字符串", 400);
    }
    const byteLen = Buffer.byteLength(content, "utf8");
    if (byteLen > MAX_EXTENSION_FILE_BYTES) {
      throw createHttpError(`文件内容超过大小限制 (${MAX_EXTENSION_FILE_BYTES} bytes)`, 413);
    }
    const info = this._assertSafeTargetPath(targetPath, { mode: "write", cwd });
    if (path.extname(info.canonical).toLowerCase() === ".json") {
      try {
        JSON.parse(content);
      } catch (err) {
        throw createHttpError(`JSON 格式无效: ${err.message}`, 400);
      }
    }
    writeTextAtomic(info.canonical, content);
    const stat = safeStat(info.canonical);
    return {
      path: info.resolved,
      writable: true,
      sizeBytes: stat ? stat.size : byteLen,
      updatedAt: stat ? Math.floor(stat.mtimeMs) : Date.now(),
    };
  }

  toggleMcpServer(name, enabled, { cwd = "", configPath = "" } = {}) {
    const serverName = String(name ?? "").trim();
    if (!serverName) {
      throw createHttpError("MCP 服务名称不能为空", 400);
    }
    const nextEnabled = Boolean(enabled);
    const resolvedCwd = cwd ? this._rememberCwd(cwd) : "";
    const candidates = this._getMcpConfigCandidates(resolvedCwd);

    let targetCand = null;
    let parsedDoc = null;

    if (configPath) {
      const requestedCanonical = canonicalizePath(expandHomePath(configPath, this.homeDir));
      const matched = candidates.find((c) => canonicalizePath(c.file) === requestedCanonical);
      if (!matched) {
        throw createHttpError("禁止修改未登记的 MCP 配置文件路径", 403);
      }
      if (!fs.existsSync(matched.file)) {
        throw createHttpError(`MCP 配置文件不存在: ${matched.file}`, 404);
      }
      const doc = JSON.parse(fs.readFileSync(matched.file, "utf8"));
      if (!isPlainObject(doc?.mcpServers) || !Object.prototype.hasOwnProperty.call(doc.mcpServers, serverName)) {
        throw createHttpError(`在 ${path.basename(matched.file)} 中未找到 MCP 服务: ${serverName}`, 404);
      }
      targetCand = matched;
      parsedDoc = doc;
    } else {
      for (const cand of candidates) {
        if (!fs.existsSync(cand.file)) continue;
        let doc = null;
        try {
          doc = JSON.parse(fs.readFileSync(cand.file, "utf8"));
        } catch {
          continue;
        }
        if (isPlainObject(doc?.mcpServers) && Object.prototype.hasOwnProperty.call(doc.mcpServers, serverName)) {
          targetCand = cand;
          parsedDoc = doc;
          break;
        }
      }
    }

    if (!targetCand || !parsedDoc) {
      throw createHttpError(`未找到名为「${serverName}」的 MCP 服务配置`, 404);
    }

    const entry = isPlainObject(parsedDoc.mcpServers[serverName]) ? { ...parsedDoc.mcpServers[serverName] } : {};
    entry.disabled = !nextEnabled;
    if (Object.prototype.hasOwnProperty.call(entry, "enabled")) {
      entry.enabled = nextEnabled;
    }
    parsedDoc.mcpServers[serverName] = entry;
    writeJsonAtomic(targetCand.file, parsedDoc);

    return redactMcpServerEntry(serverName, entry, {
      scope: targetCand.scope,
      source: targetCand.source,
      configPath: targetCand.file,
    });
  }

  _loadTemplates() {
    if (!fs.existsSync(this.templatesPath)) {
      this._templates = [];
      return;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.templatesPath, "utf8"));
      const rawList = Array.isArray(parsed)
        ? parsed
        : isPlainObject(parsed) && Array.isArray(parsed.templates)
          ? parsed.templates
          : [];
      const seen = new Set();
      const out = [];
      for (const item of rawList) {
        const tpl = normalizeStoredTemplate(item);
        if (!tpl || seen.has(tpl.id)) continue;
        seen.add(tpl.id);
        out.push(tpl);
      }
      this._templates = out;
    } catch (err) {
      this.logger?.warn?.(`[extensions-manager] failed to load ${this.templatesPath}: ${err.message}`);
      this._templates = [];
    }
  }

  _persistTemplates() {
    writeJsonAtomic(this.templatesPath, {
      version: TEMPLATES_STORE_VERSION,
      updatedAt: Date.now(),
      templates: this._templates.map((t) => ({ ...t })),
    });
  }

  listTemplates() {
    return this._templates.map((t) => ({ ...t }));
  }

  saveTemplate(tpl = {}) {
    if (!isPlainObject(tpl)) {
      throw createHttpError("模板参数必须为对象", 400);
    }
    const cmd = normalizeTemplateCmd(tpl.cmd);
    const prompt = String(tpl.prompt ?? "").trim();
    if (!prompt) {
      throw createHttpError("模板内容（prompt）不能为空", 400);
    }
    const title = String(tpl.title ?? "").trim() || cmd.slice(1);
    const desc = String(tpl.desc ?? "").trim().slice(0, 300);
    const scope = normalizeTemplateScope(tpl.scope);
    const now = Date.now();

    const incomingId = String(tpl.id || "").trim();
    const existingIdx = incomingId ? this._templates.findIndex((t) => t.id === incomingId) : -1;

    // Prevent duplicate cmd across distinct templates
    const duplicateCmd = this._templates.find(
      (t, idx) => idx !== existingIdx && t.cmd.toLowerCase() === cmd.toLowerCase(),
    );
    if (duplicateCmd) {
      throw createHttpError(`自定义命令 ${cmd} 已存在，请更换命令名或编辑原模板`, 409);
    }

    if (existingIdx >= 0) {
      const updated = {
        ...this._templates[existingIdx],
        cmd,
        title: title.slice(0, 120),
        desc,
        prompt: prompt.slice(0, 20_000),
        scope,
        updatedAt: now,
      };
      this._templates[existingIdx] = updated;
      this._persistTemplates();
      return { ...updated };
    }

    const created = {
      id: incomingId || `tpl_${now}_${crypto.randomBytes(3).toString("hex")}`,
      cmd,
      title: title.slice(0, 120),
      desc,
      prompt: prompt.slice(0, 20_000),
      scope,
      createdAt: now,
      updatedAt: now,
    };
    this._templates.push(created);
    this._persistTemplates();
    return { ...created };
  }

  deleteTemplate(id) {
    const key = String(id || "").trim();
    const idx = this._templates.findIndex((t) => t.id === key);
    if (idx < 0) {
      throw createHttpError(`模板不存在: ${key}`, 404);
    }
    const [removed] = this._templates.splice(idx, 1);
    this._persistTemplates();
    return { ...removed };
  }
}
