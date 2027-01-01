import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { applyDirectoryNormalization, buildDirectoryPreviewPayload, isDirectoryResourceHint, resolveDirectoryResourceTitle, safeIsDirectory, safeIsFile, sanitizeDirectoryRawUrl, shouldNormalizePersistedDirectory } from "./resource-directory-helper.mjs";
import { enrichRecordQrMeta, extractExplicitFileLinkResources, isNoisyExplicitFileLinkResource } from "./resource-file-link-extractor.mjs";
import { cleanupChatResourcesDir as gcCleanupChatResourcesDir, prepareEvidenceWrite, pruneAutoScreenshots, pruneAutoScreenshotsSync, pruneOrphanResourceDirs as gcPruneOrphanResourceDirs, removeResourceFileSafeSync } from "./transport/resource-gc.mjs";
import { archiveChatResourcesBeforeDirRemoval, archiveVolatileResourceRecord, resolveArchivedFallbackPath as resolveArchivedMediaFallback } from "./volatile-media-archiver.mjs";

const DEFAULT_BRAIN_DIRS = [
  path.join(os.homedir(), ".gemini", "antigravity-cli", "brain"),
  path.join(os.homedir(), ".gemini", "antigravity", "brain"),
];

export const DEFAULT_PREVIEW_DOMAIN_SUFFIX = "localhost";

const DEFAULT_IGNORED_NAMES = new Set([
  ".git",
  "node_modules",
  "dist",
  ".next",
  ".cache",
  "coverage",
  ".DS_Store",
]);

const SEARCH_ALWAYS_SKIP_DIRS = new Set([".git", "node_modules"]);
const MAX_SEARCH_FILES = 4000;
const MAX_SEARCH_DEPTH = 8;
const FILE_INDEX_CACHE_TTL_MS = 10000;
const FILE_INDEX_CACHE_MAX = 16;
const MD_TITLE_CACHE_MAX = 512;
const WORKSPACE_PKGS_CACHE_TTL_MS = 10000;
const WORKSPACE_PKGS_CACHE_MAX = 16;
const BINARY_LOOKUP_HIT_TTL_MS = 30000;
const BINARY_LOOKUP_MISS_TTL_MS = 5000;
const MAX_DIFF_LINES_PER_FILE = 600;
const MAX_DIFF_FILES = 200;
const MAX_UNTRACKED_BYTES = 256 * 1024;
const MAX_LOG_PREVIEW_CHARS = 16000;
const MAX_SERVER_LOG_LINES = 400;
const MAX_EVIDENCE_BYTES = 30 * 1024 * 1024;

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg", ".ico", ".avif"]);
const EVIDENCE_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg", ".avif"]);
const VIDEO_EXTS = new Set([".mp4", ".webm", ".mov", ".m4v", ".ogv"]);
const DOC_EXTS = new Set([".md", ".mdx", ".markdown", ".rst", ".adoc", ".pdf", ".doc", ".docx"]);
const BINARY_EXTS = new Set([
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".bz2",
  ".xz",
  ".7z",
  ".rar",
  ".wasm",
  ".exe",
  ".dmg",
  ".pkg",
  ".app",
  ".ttf",
  ".otf",
  ".woff",
  ".woff2",
  ".eot",
  ".mp3",
  ".wav",
  ".ogg",
  ".flac",
  ".m4a",
  ".sqlite",
  ".sqlite3",
  ".db",
  ".pyc",
  ".pyo",
  ".o",
  ".a",
  ".so",
  ".dylib",
  ".dll",
  ".class",
  ".jar",
  ".icns",
]);

const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".cjs": "application/javascript; charset=utf-8",
  ".ts": "text/typescript; charset=utf-8",
  ".tsx": "text/typescript; charset=utf-8",
  ".jsx": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "application/x-ndjson; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".mdx": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".yaml": "text/yaml; charset=utf-8",
  ".yml": "text/yaml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".m4v": "video/mp4",
  ".ogv": "video/ogg",
  ".pdf": "application/pdf",
  ".wasm": "application/wasm",
};

const EXT_BY_MIME = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
  "image/svg+xml": ".svg",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "application/json": ".json",
  "text/html": ".html",
};

const LANGUAGE_BY_EXT = {
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "jsx",
  ".ts": "typescript",
  ".tsx": "tsx",
  ".json": "json",
  ".jsonl": "json",
  ".jsonc": "json",
  ".md": "markdown",
  ".mdx": "markdown",
  ".markdown": "markdown",
  ".html": "html",
  ".htm": "html",
  ".css": "css",
  ".scss": "scss",
  ".less": "less",
  ".py": "python",
  ".go": "go",
  ".rs": "rust",
  ".swift": "swift",
  ".java": "java",
  ".kt": "kotlin",
  ".kts": "kotlin",
  ".rb": "ruby",
  ".php": "php",
  ".c": "c",
  ".h": "c",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".hpp": "cpp",
  ".cs": "csharp",
  ".sh": "bash",
  ".bash": "bash",
  ".zsh": "bash",
  ".fish": "bash",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".toml": "toml",
  ".ini": "ini",
  ".xml": "xml",
  ".sql": "sql",
  ".graphql": "graphql",
  ".gql": "graphql",
  ".vue": "vue",
  ".svelte": "svelte",
  ".txt": "plaintext",
  ".log": "plaintext",
  ".env": "dotenv",
};

const DOC_URL_PATTERNS = [
  /docs\.google\.com/i,
  /notion\.so/i,
  /confluence/i,
  /feishu\.cn\/(?:docx|wiki|docs)/i,
  /yuque\.com/i,
  /hackmd\.io/i,
  /\/(?:wiki|docs|rfc|rfcs|adr|design)\//i,
  /\.mdx?(?:[?#].*)?$/i,
];

const LOCAL_URL_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d{2,5})?(?:\/|$)/i;
const PREVIEW_DOMAIN_URL_RE = /^https?:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)*\.localhost(?::\d{2,5})?(?:\/|$)/i;
const LISTEN_URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})(?:\/[^\s"'`<>)\]]*)?/i;

const NOISY_LOCAL_PORTS = new Set([
  18765, // Agent Workbench release admin
  18766, // Agent Workbench dev admin
  5432, // PostgreSQL
  3306, // MySQL
  6379, // Redis
  27017, // MongoDB
  9222, // Chrome DevTools
  9229, // Node inspector
  2379, // etcd
  9090, // Prometheus
  9092, // Kafka
  11434, // Ollama API
  7890, // Local proxy
  7891, // Local proxy
  1080, // SOCKS proxy
  1087, // HTTP proxy
  8118, // Privoxy
  8888, // Proxy / Jupyter default
]);

const NOISY_LOCAL_URL_PATH_RE =
  /^\/(?:api|v\d+|graphql|trpc|rpc|health|healthz|ready|readyz|live|livez|ping|status|metrics|debug|pprof|webhook|webhooks|ws|wss|sse|events|stream|socket\.io|actuator|swagger|openapi|internal|admin\/api|__[^/]+|_next|@vite|@fs|@id|@react-refresh|node_modules)(?:\/|$)/i;

const NOISY_LOCAL_URL_ASSET_EXT_RE =
  /\.(?:json|jsonl|xml|txt|log|csv|js|mjs|cjs|ts|tsx|jsx|css|scss|map|ico|svg|png|jpe?g|gif|webp|woff2?|ttf|eot|wasm|gz|br|zip|tar)$/i;

const URL_NOISY_CONTEXT_RE =
  /(?:^|[\s(`"'|;&:：])(?:curl|wget|httpie|xh|ab|wrk|hey|siege|lsof|nc|netcat|fetch\s*\(|axios\b)/i;
const URL_HTTP_METHOD_RE = /(?:^|[\s`"'(：:])(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+https?:\/\//;
const URL_DEBUG_FLAG_RE =
  /(?:\s-(?:X|H|d|F|s|S|i|I|v|L)\s|--data\b|--header\b|WORKBENCH_BRIDGE_URL|Authorization:|Content-Type:|HTTP\/[12](?:\.\d)?\s+\d{3}|ECONNREFUSED|EADDRINUSE)/i;
const SERVER_BANNER_LINE_RE =
  /(?:local|network|preview|ready|listening|running|started|serving|server|dev|app|url|address|open|visit|➜)/i;
const ACCESS_LOG_LINE_RE =
  /(?:\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\/|\b(?:200|201|204|301|302|304|400|401|403|404|500|502|503)\b.*https?:\/\/|https?:\/\/.*\b(?:200|404|500)\b)/;

const NOISY_AUTO_DOC_BASENAMES = new Set([
  "agents.md",
  "agents.local.md",
  "claude.md",
  "claude.local.md",
  "gemini.md",
  "codex.md",
  "copilot.md",
  "copilot-instructions.md",
  "skill.md",
  "readme.md",
  "readme.mdx",
  "readme.markdown",
  "readme.zh.md",
  "readme.zh-cn.md",
  "readme_cn.md",
  "readme_zh.md",
  "changelog.md",
  "history.md",
  "contributing.md",
  "code_of_conduct.md",
  "security.md",
  "license.md",
  "task.md",
  "tasks.md",
  "todo.md",
  "todos.md",
  "checklist.md",
  "notes.md",
  "note.md",
  "scratch.md",
  "draft.md",
  "tmp.md",
  "temp.md",
  "debug.md",
  "memory.md",
  "soul.md",
  "heartbeat.md",
  "identity.md",
  "user.md",
  "tools.md",
]);

const NOISY_AUTO_FILE_EXTS = new Set([
  ".log",
  ".txt",
  ".json",
  ".jsonl",
  ".ndjson",
  ".tmp",
  ".temp",
  ".bak",
  ".orig",
  ".swp",
  ".swo",
  ".lock",
]);

const ALWAYS_NOISY_PATH_SEGMENTS = new Set([
  "scratch",
  ".dev-runtime",
  "node_modules",
  ".git",
  ".system_generated",
  ".cache",
  "__pycache__",
  ".pytest_cache",
  ".claude",
  ".codex",
  ".cursor",
  ".github",
  ".vscode",
]);

const REL_NOISY_PATH_SEGMENTS = new Set([
  "tmp",
  ".tmp",
  "temp",
  ".temp",
  "logs",
  ".logs",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".turbo",
  ".nuxt",
  ".svelte-kit",
]);

const NON_TEST_LEADING_BINS = new Set([
  "cd",
  "export",
  "unset",
  "set",
  "source",
  ".",
  "alias",
  "pwd",
  "echo",
  "printf",
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "wc",
  "sort",
  "uniq",
  "cut",
  "tr",
  "sed",
  "awk",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "fd",
  "find",
  "ls",
  "ll",
  "la",
  "tree",
  "stat",
  "file",
  "du",
  "df",
  "which",
  "where",
  "whereis",
  "type",
  "man",
  "help",
  "git",
  "gh",
  "curl",
  "wget",
  "http",
  "xh",
  "lsof",
  "ps",
  "pgrep",
  "pkill",
  "kill",
  "killall",
  "netstat",
  "ss",
  "nc",
  "ncat",
  "dig",
  "nslookup",
  "ping",
  "mkdir",
  "rm",
  "cp",
  "mv",
  "touch",
  "chmod",
  "chown",
  "ln",
  "readlink",
  "realpath",
  "tar",
  "zip",
  "unzip",
  "jq",
  "yq",
  "open",
  "pbcopy",
  "pbpaste",
  "sleep",
  "true",
  "false",
  "test",
  "[",
  "docker",
  "podman",
  "kubectl",
  "ssh",
  "scp",
  "rsync",
  "env",
  "printenv",
]);

const DIAGNOSTIC_URL_OUTPUT_BINS = new Set([
  "curl",
  "wget",
  "http",
  "xh",
  "ab",
  "wrk",
  "hey",
  "siege",
  "lsof",
  "ps",
  "ss",
  "netstat",
  "nc",
  "ncat",
  "jq",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "cat",
  "tail",
  "head",
  "git",
  "env",
  "printenv",
  "echo",
  "printf",
  "kill",
  "pkill",
  "dig",
  "nslookup",
  "ping",
  "ls",
  "find",
]);

const PKG_MANAGER_TEST_SCRIPT_RE =
  /^(?:test|test:[\w:-]+|lint|lint:[\w:-]+|typecheck|type-check|typecheck:[\w:-]+|check|check:[\w:-]+|build|build:[\w:-]+|verify|verify:[\w:-]+|e2e|e2e:[\w:-]+|unit|ci|cov|coverage)$/i;

const DIRECT_TEST_RUNNER_BINS = new Set([
  "vitest",
  "jest",
  "mocha",
  "ava",
  "tap",
  "pytest",
  "py.test",
  "nosetests",
  "rspec",
  "phpunit",
  "karma",
]);

const DIRECT_LINT_CHECK_BINS = new Set([
  "tsc",
  "eslint",
  "biome",
  "oxlint",
  "oxfmt",
  "flake8",
  "mypy",
  "ruff",
  "pylint",
  "rubocop",
]);

function makeHttpError(message, statusCode = 500, extra = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (extra && typeof extra === "object") {
    if (typeof extra.code === "string" && extra.code) err.code = extra.code;
    if (extra.isDirectory === true) err.isDirectory = true;
  }
  return err;
}

function shortHash(input, len = 10) {
  return crypto.createHash("sha1").update(String(input || "")).digest("hex").slice(0, len);
}

function guessMimeType(extOrPath) {
  const ext = extOrPath.startsWith(".") ? extOrPath.toLowerCase() : path.extname(String(extOrPath || "")).toLowerCase();
  return MIME_BY_EXT[ext] || "application/octet-stream";
}

function detectLanguage(ext, name = "") {
  const lowerExt = String(ext || "").toLowerCase();
  if (LANGUAGE_BY_EXT[lowerExt]) return LANGUAGE_BY_EXT[lowerExt];
  const lowerName = String(name || "").toLowerCase();
  if (lowerName === "dockerfile" || lowerName.startsWith("dockerfile.")) return "dockerfile";
  if (lowerName === "makefile" || lowerName === "gnumakefile") return "makefile";
  if (lowerName.startsWith(".env")) return "dotenv";
  return "plaintext";
}

function clipTextPreserveEnds(text, maxLen = MAX_LOG_PREVIEW_CHARS) {
  const trimmed = String(text ?? "").trim();
  if (trimmed.length <= maxLen) return trimmed;
  const marker = "\n...[output truncated]...\n";
  const budget = maxLen - marker.length;
  const headLen = Math.floor(budget * 0.45);
  const tailLen = budget - headLen;
  return `${trimmed.slice(0, headLen)}${marker}${trimmed.slice(trimmed.length - tailLen)}`;
}

function expandHomePath(targetPath) {
  const raw = String(targetPath ?? "").trim();
  if (!raw) return "";
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/") || (process.platform === "win32" && raw.startsWith("~\\"))) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return raw;
}

function canonicalizePath(targetPath) {
  const raw = expandHomePath(targetPath);
  if (!raw) return "";
  const abs = path.resolve(raw);
  try {
    return fs.realpathSync(abs);
  } catch {
    const parts = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      parts.unshift(path.basename(cur));
      cur = parent;
      try {
        const realAncestor = fs.realpathSync(cur);
        return path.join(realAncestor, ...parts);
      } catch {
        // Keep walking up until an existing ancestor is found
      }
    }
  }
}

function isPathInsideRoot(candidatePath, rootPath) {
  if (!candidatePath || !rootPath) return false;
  const rel = path.relative(rootPath, candidatePath);
  if (rel === "") return true;
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isSafeSegment(seg) {
  const s = String(seg || "");
  if (!s || s === "." || s === "..") return false;
  if (s.includes("/") || s.includes("\\") || s.includes("\0") || s.includes("..")) return false;
  return /^[a-zA-Z0-9._-]+$/.test(s);
}

function sanitizeChatId(chatId) {
  const raw = String(chatId || "").trim();
  if (isSafeSegment(raw)) return raw;
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+|\.+$/g, "");
  return cleaned || "chat_default";
}

function isValidConversationId(cid) {
  const s = String(cid || "").trim();
  return Boolean(s && !s.includes("/") && !s.includes("\\") && !s.includes("..") && !s.includes("\0"));
}

function isBufferBinary(buf) {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function stripAnsi(input) {
  return String(input ?? "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}

export function detectResourceKindFromPath(filePath) {
  const raw = String(filePath || "").trim();
  if (!raw) return "";
  const ext = path.extname(raw).toLowerCase();
  if (EVIDENCE_IMAGE_EXTS.has(ext) || VIDEO_EXTS.has(ext)) return "evidence";
  if (DOC_EXTS.has(ext)) return "doc";
  return "artifact";
}

export function extractUrlsFromText(text) {
  const raw = String(text || "");
  if (!raw) return [];
  const re = /https?:\/\/[^\s<>"'`\u3000-\u303F\uFF00-\uFFEF]+/gi;
  const seen = new Set();
  const urls = [];
  for (const match of raw.matchAll(re)) {
    let url = match[0];
    // Strip trailing punctuation while preserving balanced parentheses
    while (url.length > 8) {
      const last = url[url.length - 1];
      if (".,;:!?".includes(last)) {
        url = url.slice(0, -1);
        continue;
      }
      if (last === ")") {
        const opens = (url.match(/\(/g) || []).length;
        const closes = (url.match(/\)/g) || []).length;
        if (closes > opens) {
          url = url.slice(0, -1);
          continue;
        }
      }
      if (last === "]") {
        const opens = (url.match(/\[/g) || []).length;
        const closes = (url.match(/\]/g) || []).length;
        if (closes > opens) {
          url = url.slice(0, -1);
          continue;
        }
      }
      break;
    }
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      const normalized = parsed.toString();
      if (!seen.has(normalized)) {
        seen.add(normalized);
        urls.push(normalized);
      }
    } catch {
      // Ignore malformed URLs
    }
  }
  return urls;
}

function parseDurationString(str) {
  const m = String(str || "").match(/([\d.]+)\s*(ms|s)\b/i);
  if (!m) return 0;
  const val = Number(m[1]);
  if (!Number.isFinite(val)) return 0;
  return m[2].toLowerCase() === "ms" ? Math.round(val) : Math.round(val * 1000);
}

function extractFailureHighlights(cleanText) {
  const lines = cleanText.split("\n");
  const highlights = [];
  const seen = new Set();
  const matchRe =
    /(?:^|\s)(?:not ok\s+\d+|FAIL\b|FAILED\b|AssertionError|TypeError|ReferenceError|SyntaxError|Error:|error TS\d+:|--- FAIL:|✖\s|\d+\s+failing\b|Expected:|Actual:|AssertionError \[)/i;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.length > 300) continue;
    if (matchRe.test(line) && !seen.has(line)) {
      seen.add(line);
      highlights.push(line);
      if (highlights.length >= 12) break;
    }
  }
  return highlights;
}

export function parseTestOutput(rawOutput, { exitCode = null, command = "" } = {}) {
  const clean = stripAnsi(rawOutput || "");
  const cmdLower = String(command || "").toLowerCase();

  let runner = "";
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let total = 0;
  let durationMs = 0;

  // 1. Node.js built-in test runner (TAP `# tests N` or Node 22 spec `ℹ tests N`)
  const nodeTestsM = clean.match(/^(?:#|ℹ)\s+tests\s+(\d+)/m);
  const nodePassM = clean.match(/^(?:#|ℹ)\s+pass\s+(\d+)/m);
  const nodeFailM = clean.match(/^(?:#|ℹ)\s+fail\s+(\d+)/m);
  if (nodeTestsM || (nodePassM && nodeFailM)) {
    runner = "node:test";
    total = nodeTestsM ? Number(nodeTestsM[1]) : 0;
    passed = nodePassM ? Number(nodePassM[1]) : 0;
    failed = nodeFailM ? Number(nodeFailM[1]) : 0;
    const nodeSkipM = clean.match(/^(?:#|ℹ)\s+skipped\s+(\d+)/m);
    const nodeTodoM = clean.match(/^(?:#|ℹ)\s+todo\s+(\d+)/m);
    const nodeCancelM = clean.match(/^(?:#|ℹ)\s+cancelled\s+(\d+)/m);
    skipped = (nodeSkipM ? Number(nodeSkipM[1]) : 0) + (nodeTodoM ? Number(nodeTodoM[1]) : 0);
    failed += nodeCancelM ? Number(nodeCancelM[1]) : 0;
    const nodeDurM = clean.match(/^(?:#|ℹ)\s+duration_ms\s+([\d.]+)/m);
    if (nodeDurM) durationMs = Math.round(Number(nodeDurM[1]));
  }

  // 2. Vitest (`Tests  2 failed | 10 passed | 1 skipped (13)`)
  if (!runner) {
    const vitestLineM = clean.match(/^\s*Tests\s+([^\n]+)\((\d+)\)\s*$/m);
    if (vitestLineM && /\b(?:passed|failed|skipped|todo)\b/i.test(vitestLineM[1])) {
      runner = "vitest";
      const seg = vitestLineM[1];
      const pM = seg.match(/(\d+)\s+passed/i);
      const fM = seg.match(/(\d+)\s+failed/i);
      const sM = seg.match(/(\d+)\s+(?:skipped|todo)/i);
      passed = pM ? Number(pM[1]) : 0;
      failed = fM ? Number(fM[1]) : 0;
      skipped = sM ? Number(sM[1]) : 0;
      total = Number(vitestLineM[2]) || passed + failed + skipped;
      const durM = clean.match(/^\s*Duration\s+([\d.]+\s*(?:ms|s))/im);
      if (durM) durationMs = parseDurationString(durM[1]);
    }
  }

  // 3. Jest (`Tests: 1 failed, 2 skipped, 10 passed, 13 total`)
  if (!runner) {
    const jestLineM = clean.match(/^\s*Tests:\s+([^\n]+)$/m);
    if (jestLineM && /\b(?:passed|failed|skipped|total)\b/i.test(jestLineM[1])) {
      runner = "jest";
      const seg = jestLineM[1];
      const pM = seg.match(/(\d+)\s+passed/i);
      const fM = seg.match(/(\d+)\s+failed/i);
      const sM = seg.match(/(\d+)\s+(?:skipped|pending|todo)/i);
      const tM = seg.match(/(\d+)\s+total/i);
      passed = pM ? Number(pM[1]) : 0;
      failed = fM ? Number(fM[1]) : 0;
      skipped = sM ? Number(sM[1]) : 0;
      total = tM ? Number(tM[1]) : passed + failed + skipped;
      const timeM = clean.match(/^\s*Time:\s+([\d.]+\s*(?:ms|s))/im);
      if (timeM) durationMs = parseDurationString(timeM[1]);
    }
  }

  // 4. Pytest (`=== 1 failed, 5 passed, 2 skipped in 1.23s ===` or `5 passed, 1 warning in 0.42s`)
  if (!runner) {
    const pytestM = clean.match(
      /(?:=+|\s|^)((?:\d+\s+(?:failed|passed|skipped|xfailed|xpassed|error|errors|deselected|warning|warnings|rerun)(?:,\s*)?)+)\s+in\s+([\d.]+)s\b/im,
    );
    if (pytestM) {
      runner = "pytest";
      const seg = pytestM[1];
      const pM = seg.match(/(\d+)\s+passed/i);
      const fM = seg.match(/(\d+)\s+failed/i);
      const eM = seg.match(/(\d+)\s+errors?/i);
      const sM = seg.match(/(\d+)\s+(?:skipped|xfailed)/i);
      passed = pM ? Number(pM[1]) : 0;
      failed = (fM ? Number(fM[1]) : 0) + (eM ? Number(eM[1]) : 0);
      skipped = sM ? Number(sM[1]) : 0;
      total = passed + failed + skipped;
      durationMs = Math.round(Number(pytestM[2]) * 1000);
    }
  }

  // 5. Cargo test (`test result: ok. 12 passed; 0 failed; 1 ignored; ...; finished in 0.15s`)
  if (!runner) {
    const cargoMatches = [
      ...clean.matchAll(
        /test result:\s*(?:ok|FAILED)\.\s*(\d+)\s+passed;\s*(\d+)\s+failed;\s*(\d+)\s+ignored;[^\n]*?(?:finished in\s+([\d.]+)s|$)/gim,
      ),
    ];
    if (cargoMatches.length > 0) {
      runner = "cargo";
      for (const m of cargoMatches) {
        passed += Number(m[1]);
        failed += Number(m[2]);
        skipped += Number(m[3]);
        if (m[4]) durationMs += Math.round(Number(m[4]) * 1000);
      }
      total = passed + failed + skipped;
    }
  }

  // 6. Go test (`--- PASS:`, `--- FAIL:`, `--- SKIP:`, or package `ok` / `FAIL`)
  if (!runner) {
    const goPass = [...clean.matchAll(/^---\s+PASS:\s+/gm)].length;
    const goFail = [...clean.matchAll(/^---\s+FAIL:\s+/gm)].length;
    const goSkip = [...clean.matchAll(/^---\s+SKIP:\s+/gm)].length;
    const goPkgOk = [...clean.matchAll(/^ok\s+\S+\s+([\d.]+)s/gm)];
    const goPkgFail = [...clean.matchAll(/^FAIL\s+\S+\s+([\d.]+)s/gm)];
    if (goPass + goFail + goSkip > 0 || goPkgOk.length + goPkgFail.length > 0) {
      runner = "go";
      if (goPass + goFail + goSkip > 0) {
        passed = goPass;
        failed = goFail;
        skipped = goSkip;
      } else {
        passed = goPkgOk.length;
        failed = goPkgFail.length;
      }
      total = passed + failed + skipped;
      for (const m of [...goPkgOk, ...goPkgFail]) {
        durationMs += Math.round(Number(m[1]) * 1000);
      }
    }
  }

  // 7. Mocha (`12 passing (230ms)` / `2 failing` / `1 pending`)
  if (!runner) {
    const mochaPassM = clean.match(/^\s*(\d+)\s+passing\s*(?:\(([\d.]+\s*(?:ms|s))\))?/m);
    const mochaFailM = clean.match(/^\s*(\d+)\s+failing\b/m);
    if (mochaPassM || mochaFailM) {
      runner = "mocha";
      passed = mochaPassM ? Number(mochaPassM[1]) : 0;
      failed = mochaFailM ? Number(mochaFailM[1]) : 0;
      const mochaPendM = clean.match(/^\s*(\d+)\s+pending\b/m);
      skipped = mochaPendM ? Number(mochaPendM[1]) : 0;
      total = passed + failed + skipped;
      if (mochaPassM?.[2]) durationMs = parseDurationString(mochaPassM[2]);
    }
  }

  // 8. ESLint / TypeScript check
  if (!runner) {
    const eslintM = clean.match(/(\d+)\s+problems?\s*\((\d+)\s+errors?,\s*(\d+)\s+warnings?\)/i);
    if (eslintM) {
      runner = "eslint";
      failed = Number(eslintM[2]);
      total = Number(eslintM[1]);
    } else {
      const tsErrors = [...clean.matchAll(/error TS\d+:/g)].length;
      if (tsErrors > 0 || /\btsc\b/.test(cmdLower)) {
        runner = "tsc";
        failed = tsErrors;
        total = tsErrors;
      }
    }
  }

  // Fallback runner label from command
  if (!runner) {
    if (cmdLower.includes("build")) runner = "build";
    else if (cmdLower.includes("lint")) runner = "lint";
    else if (cmdLower.includes("typecheck")) runner = "typecheck";
    else runner = "command";
  }

  if (total === 0 && (passed > 0 || failed > 0 || skipped > 0)) {
    total = passed + failed + skipped;
  }

  let status = "info";
  if (exitCode !== null && exitCode !== undefined) {
    status = Number(exitCode) === 0 && failed === 0 ? "passed" : "failed";
  } else if (failed > 0) {
    status = "failed";
  } else if (passed > 0) {
    status = "passed";
  }

  const parts = [];
  if (passed > 0) parts.push(`${passed} passed`);
  if (failed > 0) parts.push(`${failed} failed`);
  if (skipped > 0) parts.push(`${skipped} skipped`);
  let summary = parts.join(", ");
  if (!summary) {
    if (status === "passed") summary = "passed";
    else if (status === "failed") summary = exitCode !== null ? `failed (exit ${exitCode})` : "failed";
    else summary = "completed";
  }
  if (runner && runner !== "command") {
    summary = `${summary} (${runner})`;
  }

  return {
    runner,
    passed,
    failed,
    skipped,
    total,
    durationMs,
    status,
    summary,
    failureHighlights: extractFailureHighlights(clean),
  };
}

function extractUrlsWithContext(text) {
  const raw = String(text || "");
  if (!raw) return [];
  const seen = new Set();
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line || !line.includes("://")) continue;
    for (const url of extractUrlsFromText(line)) {
      if (seen.has(url)) continue;
      seen.add(url);
      out.push({ url, line });
    }
  }
  return out;
}

export function isPreviewDomainUrl(url) {
  return PREVIEW_DOMAIN_URL_RE.test(String(url || "").trim());
}

function isLocalOrPreviewUrl(url) {
  const raw = String(url || "").trim();
  return LOCAL_URL_RE.test(raw) || PREVIEW_DOMAIN_URL_RE.test(raw);
}

export function isNoisyAutoUrl(url, { contextLine = "", command = "", fromCommandOutput = false } = {}) {
  const raw = String(url || "").trim();
  if (!raw) return true;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return true;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;

  const host = parsed.hostname.toLowerCase();
  const port = Number(parsed.port || 0);
  const pathname = parsed.pathname || "/";
  const isPreviewDomain = host.endsWith(".localhost") && host !== "localhost";
  const isLoopback =
    host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0" || host === "::1" || host === "[::1]";

  if (!isPreviewDomain && !isLoopback) {
    // External URL: check if it points to a noisy repo meta markdown file
    const baseLower = path.basename(pathname).toLowerCase();
    if (NOISY_AUTO_DOC_BASENAMES.has(baseLower)) return true;
    return false;
  }

  // Block API / health / status / metrics / internal / asset paths on any local or preview domain
  if (NOISY_LOCAL_URL_PATH_RE.test(pathname) || NOISY_LOCAL_URL_ASSET_EXT_RE.test(pathname)) {
    return true;
  }

  // Block Workbench's own admin/dev ports and infra/debugger/ephemeral ports on loopback
  if (isLoopback) {
    if (port && NOISY_LOCAL_PORTS.has(port)) return true;
    if (port >= 49152) return true;
  }

  const line = String(contextLine || "");
  if (line) {
    // Scope URL debug/curl/HTTP-method context checks to the local clause immediately surrounding this URL
    // so prose like "预览地址 https://app.localhost，调试命令 curl http://127.0.0.1:18766/api/..." never falsely drops the clean preview URL.
    const rawNoSlash = raw.replace(/\/$/, "");
    let urlIdx = line.indexOf(raw);
    if (urlIdx < 0) urlIdx = line.indexOf(rawNoSlash);
    const beforeSlice = urlIdx >= 0 ? line.slice(Math.max(0, urlIdx - 96), urlIdx) : line;
    const afterSlice = urlIdx >= 0 ? line.slice(urlIdx + rawNoSlash.length, urlIdx + rawNoSlash.length + 48) : "";
    const localBefore = beforeSlice.split(/[，。；;\n]/).pop() || "";
    const localAfter = afterSlice.split(/[，。；;\n]/)[0] || "";
    const localClause = `${localBefore}${raw}${localAfter}`;
    if (URL_NOISY_CONTEXT_RE.test(localBefore) || URL_HTTP_METHOD_RE.test(localClause) || URL_DEBUG_FLAG_RE.test(localClause)) {
      return true;
    }
  }

  if (fromCommandOutput) {
    if (command && (isTestOrCheckCommand(command) || isDiagnosticOrProbeCommand(command))) {
      return true;
    }
    if (line && ACCESS_LOG_LINE_RE.test(line)) {
      return true;
    }
    if (isLoopback) {
      if (!port) return true;
      if (line && !SERVER_BANNER_LINE_RE.test(line)) return true;
    }
  }

  return false;
}

export function isNoisyAutoFilePath(filePath, { baseDir = "", kind = "doc", isBrain = false } = {}) {
  const raw = String(filePath || "").trim();
  if (!raw) return true;
  const norm = raw.replace(/\\/g, "/");
  const baseName = path.basename(norm);
  const baseLower = baseName.toLowerCase();

  if (
    !baseName ||
    /\.resolved(?:\.\d+)?$/i.test(baseName) ||
    /\.metadata\.json$/i.test(baseName) ||
    baseName.startsWith("._") ||
    baseName.startsWith(".#") ||
    baseName.endsWith("~")
  ) {
    return true;
  }

  const segments = norm.split("/").filter(Boolean);
  for (let i = 0; i < segments.length - 1; i++) {
    if (ALWAYS_NOISY_PATH_SEGMENTS.has(segments[i].toLowerCase())) {
      return true;
    }
  }
  if (/\/\.gemini\/(?:config|antigravity-cli\/builtin)(?:\/|$)/i.test(norm)) {
    return true;
  }

  let checkedRelative = false;
  if (baseDir) {
    const normBase = String(baseDir).replace(/\\/g, "/").replace(/\/+$/, "");
    if (normBase && (norm === normBase || norm.startsWith(`${normBase}/`))) {
      checkedRelative = true;
      const rel = norm.slice(normBase.length + 1);
      const relSegs = rel.split("/").filter(Boolean);
      for (let i = 0; i < relSegs.length - 1; i++) {
        if (REL_NOISY_PATH_SEGMENTS.has(relSegs[i].toLowerCase())) {
          return true;
        }
      }
    }
  }
  if (!checkedRelative && isBrain) {
    const brainIdx = segments.findIndex((s) => s.toLowerCase() === "brain");
    const nextAfterBrain = brainIdx >= 0 && brainIdx + 1 < segments.length - 1 ? segments[brainIdx + 1].toLowerCase() : "";
    const skipPrefix =
      brainIdx >= 0 && brainIdx + 1 < segments.length - 1
        ? REL_NOISY_PATH_SEGMENTS.has(nextAfterBrain)
          ? brainIdx + 1
          : brainIdx + 2
        : segments[0]?.toLowerCase() === "tmp"
          ? 1
          : (segments[0]?.toLowerCase() === "private" || segments[0]?.toLowerCase() === "var") &&
              segments[1]?.toLowerCase() === "tmp"
            ? 2
            : 0;
    for (let i = skipPrefix; i < segments.length - 1; i++) {
      if (REL_NOISY_PATH_SEGMENTS.has(segments[i].toLowerCase())) {
        return true;
      }
    }
  }

  const ext = path.extname(baseLower);
  if (NOISY_AUTO_FILE_EXTS.has(ext)) {
    return true;
  }

  if (kind === "doc" || DOC_EXTS.has(ext)) {
    if (NOISY_AUTO_DOC_BASENAMES.has(baseLower)) return true;
    if (/^(?:scratch|tmp|temp|draft|debug|task)[-_.\d]*\.(?:md|mdx|markdown)$/i.test(baseLower)) {
      return true;
    }
  }

  return false;
}

function splitShellSegments(command) {
  const src = String(command || "");
  if (!src.trim()) return [];
  const segments = [];
  let buf = "";
  let quote = "";
  let escaped = false;
  let parenDepth = 0;

  const pushBuf = () => {
    const trimmed = buf.trim();
    if (trimmed) segments.push(trimmed);
    buf = "";
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (escaped) {
      buf += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      buf += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      buf += ch;
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      buf += ch;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth--;
      buf += ch;
      continue;
    }
    if (parenDepth === 0) {
      if (ch === "\n" || ch === ";") {
        pushBuf();
        continue;
      }
      if ((ch === "&" && src[i + 1] === "&") || (ch === "|" && src[i + 1] === "|")) {
        pushBuf();
        i++;
        continue;
      }
    }
    buf += ch;
  }
  pushBuf();
  return segments;
}

function splitFirstPipeStage(segment) {
  const src = String(segment || "");
  let quote = "";
  let escaped = false;
  let parenDepth = 0;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth--;
      continue;
    }
    if (parenDepth === 0 && ch === "|" && src[i + 1] !== "|") {
      return src.slice(0, i).trim();
    }
  }
  return src.trim();
}

function tokenizeShellStage(stage) {
  const src = String(stage || "").trim();
  if (!src || src.startsWith("#")) return [];
  const tokens = [];
  let cur = "";
  let quote = "";
  let escaped = false;
  let hasToken = false;

  const flush = () => {
    if (hasToken) tokens.push(cur);
    cur = "";
    hasToken = false;
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = "";
      } else {
        cur += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    // Stop tokenizing on shell redirection operators outside quotes
    if (ch === ">" || ch === "<") {
      if (!(ch === ">" && /^\d+$/.test(cur))) {
        flush();
      } else {
        cur = "";
        hasToken = false;
      }
      break;
    }
    cur += ch;
    hasToken = true;
  }
  flush();
  return tokens;
}

function stripLeadingCommandWrappers(rawTokens) {
  const tokens = Array.isArray(rawTokens) ? rawTokens.slice() : [];
  let idx = 0;

  while (idx < tokens.length) {
    const t = tokens[idx];
    if (!t) {
      idx++;
      continue;
    }
    // Strip VAR=val env assignments
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      idx++;
      continue;
    }
    const base = path.basename(t).toLowerCase();
    if (base === "env") {
      idx++;
      while (idx < tokens.length) {
        if (tokens[idx] === "-u" && idx + 1 < tokens.length) {
          idx += 2;
          continue;
        }
        if (tokens[idx].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
          idx++;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === "time" || base === "nohup" || base === "command" || base === "exec") {
      idx++;
      continue;
    }
    if (base === "nice") {
      idx++;
      if (tokens[idx] === "-n" && idx + 1 < tokens.length) idx += 2;
      continue;
    }
    if (base === "timeout") {
      idx++;
      while (idx < tokens.length && tokens[idx].startsWith("-")) {
        if ((tokens[idx] === "-s" || tokens[idx] === "-k") && idx + 1 < tokens.length) idx += 2;
        else idx++;
      }
      if (idx < tokens.length && /^[\d.]+[smhd]?$/i.test(tokens[idx])) idx++;
      continue;
    }
    break;
  }

  return tokens.slice(idx);
}

function unwrapRunnerTokens(tokens) {
  let out = tokens.slice();
  for (let guard = 0; guard < 3 && out.length > 0; guard++) {
    const bin = path.basename(out[0]).toLowerCase();
    if (bin === "npx" || bin === "pnpx" || bin === "bunx") {
      let i = 1;
      while (i < out.length && out[i].startsWith("-")) {
        if ((out[i] === "-p" || out[i] === "--package" || out[i] === "-c") && i + 1 < out.length) i += 2;
        else i++;
      }
      out = out.slice(i);
      continue;
    }
    if (
      (bin === "npm" || bin === "pnpm" || bin === "yarn" || bin === "bun") &&
      out[1] === "exec"
    ) {
      let i = 2;
      while (i < out.length && (out[i] === "--" || out[i].startsWith("-"))) i++;
      out = out.slice(i);
      continue;
    }
    if ((bin === "uv" || bin === "poetry") && out[1] === "run") {
      out = out.slice(2);
      continue;
    }
    if (bin === "bundle" && out[1] === "exec") {
      out = out.slice(2);
      continue;
    }
    break;
  }
  return out;
}

function isHelpOrVersionProbe(tokens) {
  if (!tokens || tokens.length < 2) return false;
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === "--help" || t === "-h" || t === "--version" || t === "-V") return true;
  }
  if (tokens.length === 2 && (tokens[1] === "-v" || tokens[1] === "version" || tokens[1] === "help")) {
    return true;
  }
  return false;
}

function matchTestSegment(stage) {
  const stripped = stripLeadingCommandWrappers(tokenizeShellStage(stage));
  if (stripped.length === 0) return null;

  const firstBin = path.basename(stripped[0]).toLowerCase();
  if (NON_TEST_LEADING_BINS.has(firstBin)) return null;

  const tokens = unwrapRunnerTokens(stripped);
  if (tokens.length === 0) return null;

  const bin = path.basename(tokens[0]).toLowerCase();
  if (NON_TEST_LEADING_BINS.has(bin) || isHelpOrVersionProbe(tokens)) return null;

  // 1. node --test (strictly reject -e/--eval/-p/--print/-c/--check probes)
  if (bin === "node") {
    let sawTestFlag = false;
    const files = [];
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === "-e" || t === "--eval" || t === "-p" || t === "--print" || t === "-c" || t === "--check" || t === "-i" || t === "--interactive") {
        return null;
      }
      if (t === "--test" || t.startsWith("--test-")) {
        if (t === "--test") sawTestFlag = true;
        continue;
      }
      if (!t.startsWith("-")) {
        if (!sawTestFlag) return null; // positional script before --test is not `node --test`
        files.push(t);
      } else if (
        (t === "--test-name-pattern" || t === "--test-reporter" || t === "--test-reporter-destination" || t === "-r" || t === "--require" || t === "--import" || t === "--loader") &&
        i + 1 < tokens.length
      ) {
        i++;
      }
    }
    if (sawTestFlag) {
      return { kind: "node:test", runner: "node:test", bin: "node", script: "test", workspace: "", files, stage };
    }
    return null;
  }

  // 2. npm / pnpm / yarn / bun scripts & sub-runners
  if (bin === "npm" || bin === "pnpm" || bin === "yarn" || bin === "bun") {
    let i = 1;
    let workspace = "";
    while (i < tokens.length) {
      const t = tokens[i];
      if (t === "workspace" && i + 1 < tokens.length) {
        workspace = tokens[i + 1];
        i += 2;
        continue;
      }
      if ((t === "--filter" || t === "-F" || t === "--workspace" || t === "-w" || t === "--prefix" || t === "-C" || t === "--cwd") && i + 1 < tokens.length) {
        if (t === "--filter" || t === "-F" || t === "--workspace" || t === "-w") workspace = tokens[i + 1];
        i += 2;
        continue;
      }
      if (t.startsWith("--filter=") || t.startsWith("--workspace=")) {
        workspace = t.split("=").slice(1).join("=");
        i++;
        continue;
      }
      if (t.startsWith("-")) {
        i++;
        continue;
      }
      break;
    }
    if (tokens[i] === "run") i++;
    const script = tokens[i] || "";
    if (!script) return null;
    const rest = tokens.slice(i + 1).filter((t) => t !== "--");

    if (PKG_MANAGER_TEST_SCRIPT_RE.test(script)) {
      const files = rest.filter((t) => !t.startsWith("-"));
      return { kind: "pkg", runner: bin, bin, script, workspace, files, stage };
    }

    const scriptLower = script.toLowerCase();
    if (DIRECT_TEST_RUNNER_BINS.has(scriptLower) || DIRECT_LINT_CHECK_BINS.has(scriptLower)) {
      const subMatch = matchTestSegment([script, ...rest].join(" "));
      if (subMatch) return { ...subMatch, workspace: workspace || subMatch.workspace, stage };
    }
    if (scriptLower === "playwright" && rest[0] === "test") {
      const files = rest.slice(1).filter((t) => !t.startsWith("-"));
      return { kind: "runner", runner: "playwright", bin: "playwright", script: "test", workspace, files, stage };
    }
    if (scriptLower === "cypress" && rest[0] === "run") {
      return { kind: "runner", runner: "cypress", bin: "cypress", script: "run", workspace, files: [], stage };
    }
    return null;
  }

  // 3. Dedicated test runners
  if (DIRECT_TEST_RUNNER_BINS.has(bin)) {
    const files = tokens.slice(1).filter((t) => !t.startsWith("-") && t !== "run");
    return { kind: "runner", runner: bin, bin, script: "test", workspace: "", files, stage };
  }
  if (bin === "playwright") {
    if (tokens[1] !== "test") return null;
    const files = tokens.slice(2).filter((t) => !t.startsWith("-"));
    return { kind: "runner", runner: "playwright", bin, script: "test", workspace: "", files, stage };
  }
  if (bin === "cypress") {
    if (tokens[1] !== "run") return null;
    return { kind: "runner", runner: "cypress", bin, script: "run", workspace: "", files: [], stage };
  }

  // 4. python -m pytest|unittest (reject -c)
  if (bin === "python" || bin === "python3") {
    if (tokens.includes("-c")) return null;
    if (tokens[1] === "-m" && (tokens[2] === "pytest" || tokens[2] === "unittest")) {
      const files = tokens.slice(3).filter((t) => !t.startsWith("-"));
      return { kind: "runner", runner: tokens[2], bin, script: tokens[2], workspace: "", files, stage };
    }
    return null;
  }

  // 5. go test|vet|build & cargo test|check|clippy|build
  if (bin === "go" && (tokens[1] === "test" || tokens[1] === "vet" || tokens[1] === "build")) {
    const files = tokens.slice(2).filter((t) => !t.startsWith("-"));
    return { kind: "lang", runner: "go", bin, script: tokens[1], workspace: "", files, stage };
  }
  if (bin === "cargo" && (tokens[1] === "test" || tokens[1] === "check" || tokens[1] === "clippy" || tokens[1] === "build")) {
    const files = tokens.slice(2).filter((t) => !t.startsWith("-"));
    return { kind: "lang", runner: "cargo", bin, script: tokens[1], workspace: "", files, stage };
  }

  // 6. Linters & typecheckers
  if (DIRECT_LINT_CHECK_BINS.has(bin)) {
    const files = tokens.slice(1).filter((t) => !t.startsWith("-"));
    return { kind: "lint", runner: bin, bin, script: "check", workspace: "", files, stage };
  }
  if (bin === "prettier" && (tokens.includes("--check") || tokens.includes("-c"))) {
    const files = tokens.slice(1).filter((t) => !t.startsWith("-"));
    return { kind: "lint", runner: "prettier", bin, script: "check", workspace: "", files, stage };
  }

  // 7. Native / JVM / Make
  if (bin === "swift" && (tokens[1] === "test" || tokens[1] === "build")) {
    return { kind: "lang", runner: "swift", bin, script: tokens[1], workspace: "", files: [], stage };
  }
  if (bin === "xcodebuild" && tokens.includes("test")) {
    return { kind: "lang", runner: "xcodebuild", bin, script: "test", workspace: "", files: [], stage };
  }
  if (bin === "mvn" && (tokens.includes("test") || tokens.includes("verify"))) {
    return { kind: "lang", runner: "mvn", bin, script: "test", workspace: "", files: [], stage };
  }
  if ((bin === "gradle" || bin === "gradlew") && (tokens.includes("test") || tokens.includes("check"))) {
    return { kind: "lang", runner: "gradle", bin, script: "test", workspace: "", files: [], stage };
  }
  if (bin === "make" && /^(?:test|check|lint|build)$/i.test(tokens[1] || "")) {
    return { kind: "lang", runner: "make", bin, script: tokens[1].toLowerCase(), workspace: "", files: [], stage };
  }

  return null;
}

function matchTestOrCheckCommand(command) {
  const raw = String(command || "").trim();
  if (!raw) return null;
  // Reject commands with heredoc bodies (typically inline scripts/probes)
  if (/<<[-~]?\s*['"]?[A-Za-z_]\w*['"]?/.test(raw)) return null;

  const segments = splitShellSegments(raw);
  if (segments.length === 0 || segments.length > 8) return null;

  let matched = null;
  for (const seg of segments) {
    const firstStage = splitFirstPipeStage(seg);
    const m = matchTestSegment(firstStage);
    if (m) matched = m;
  }
  return matched;
}

function isDiagnosticOrProbeCommand(command) {
  const raw = String(command || "").trim();
  if (!raw) return false;
  const segments = splitShellSegments(raw);
  if (segments.length === 0) return false;
  let sawRealSegment = false;
  for (const seg of segments) {
    const stage0 = splitFirstPipeStage(seg);
    const stripped = stripLeadingCommandWrappers(tokenizeShellStage(stage0));
    if (stripped.length === 0) continue;
    const bin = path.basename(stripped[0]).toLowerCase();
    if (bin === "cd" || bin === "export" || bin === "unset" || bin === "set") continue;
    sawRealSegment = true;
    if (DIAGNOSTIC_URL_OUTPUT_BINS.has(bin)) return true;
    if (bin === "node" && stripped.some((t) => t === "-e" || t === "--eval" || t === "-p" || t === "--print" || t === "-c" || t === "--check")) {
      return true;
    }
    if ((bin === "python" || bin === "python3") && stripped.includes("-c")) {
      return true;
    }
  }
  return !sawRealSegment;
}

export function isTestOrCheckCommand(command) {
  return Boolean(matchTestOrCheckCommand(command));
}

export function formatAutoTestTitle(command, stats = null, preMatched = null) {
  const matched = preMatched || matchTestOrCheckCommand(command);
  const pickFileLabel = (files) => {
    const clean = (files || [])
      .map((f) => String(f || "").trim())
      .filter((f) => f && !f.startsWith("-") && f !== "." && f !== "./...");
    if (clean.length === 0) return "";
    const firstBase = path.basename(clean[0]) || clean[0];
    if (clean.length === 1) return firstBase;
    return `${firstBase} 等 ${clean.length} 项`;
  };

  if (matched) {
    const fileLabel = pickFileLabel(matched.files);
    if (matched.kind === "node:test") {
      return fileLabel ? `单测 · ${fileLabel}` : "Node 单元测试";
    }
    if (matched.kind === "pkg") {
      const prefix = matched.workspace ? `${matched.workspace} · ` : `${matched.bin} · `;
      return fileLabel ? `${prefix}${matched.script} (${fileLabel})`.slice(0, 60) : `${prefix}${matched.script}`.slice(0, 60);
    }
    if (matched.kind === "runner") {
      const name = matched.runner;
      return fileLabel ? `${name} · ${fileLabel}`.slice(0, 60) : `${name} 测试`;
    }
    if (matched.kind === "lint") {
      if (matched.runner === "tsc") return fileLabel ? `tsc · ${fileLabel}`.slice(0, 60) : "TypeScript 类型检查";
      return fileLabel ? `${matched.runner} · ${fileLabel}`.slice(0, 60) : `${matched.runner} 检查`;
    }
    if (matched.kind === "lang") {
      const head = `${matched.bin} ${matched.script}`;
      return fileLabel ? `${head} · ${fileLabel}`.slice(0, 60) : head;
    }
  }

  const norm = normalizeCommandKey(command)
    .replace(/^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*&&\s*/i, "")
    .replace(/\s+2>&1.*$/, "");
  if (stats?.runner && stats.runner !== "command") {
    return `${stats.runner} 检查`;
  }
  return norm.length > 56 ? `${norm.slice(0, 53)}...` : norm || "测试运行";
}

export function classifyResourceTier(res) {
  if (!res || typeof res !== "object") return "secondary";
  if (res.pinned || res.manual) return "primary";
  const source = String(res.source || "auto").trim();
  if (source === "manual" || source === "agent") return "primary";
  if (source === "preview_server") {
    return res.status === "running" || res.status === "starting" ? "primary" : "secondary";
  }
  if (res.meta?.explicitFileLink) return "primary";
  const kind = String(res.kind || "").trim();
  const subtype = String(res.subtype || "").trim();
  if (subtype === "mr") return "primary";
  if (kind === "evidence") return "primary";
  if (kind === "doc") return "primary";
  if (kind === "browser") {
    if (subtype === "preview_url" || isPreviewDomainUrl(res.url)) return "primary";
    return "secondary";
  }
  if (kind === "test") return "secondary";
  return "secondary";
}

export function isNoisyAutoResource(item, { primaryCwd = "" } = {}) {
  if (!item || typeof item !== "object") return false;
  if (item.pinned || item.manual) return false;
  const source = String(item.source || "auto").trim();
  if (source !== "auto") return false;
  if (item.meta?.explicitFileLink && item.path) return isNoisyExplicitFileLinkResource(item, { primaryCwd });

  const kind = String(item.kind || "").trim();
  const subtype = String(item.subtype || "").trim();

  if (kind === "browser") {
    if (!item.url) return true;
    return isNoisyAutoUrl(item.url, { fromCommandOutput: false });
  }

  if (kind === "doc") {
    if (item.path) {
      return isNoisyAutoFilePath(item.path, {
        baseDir: primaryCwd,
        kind: "doc",
        isBrain: subtype === "brain_doc",
      });
    }
    if (item.url) {
      return isNoisyAutoUrl(item.url, { fromCommandOutput: false });
    }
    return false;
  }

  if (kind === "evidence") {
    if (item.path) {
      return isNoisyAutoFilePath(item.path, {
        baseDir: primaryCwd,
        kind: "evidence",
        isBrain: /\/brain\/[^/]+\//i.test(String(item.path).replace(/\\/g, "/")),
      });
    }
    return false;
  }

  if (kind === "test") {
    const cmd = String(item.command || item.title || "").trim();
    if (!cmd) return true;
    return !isTestOrCheckCommand(cmd);
  }

  return false;
}

function normalizeCommandKey(command) {
  return String(command || "")
    .trim()
    .replace(/\s+/g, " ");
}

function execProcess(bin, args, { cwd, env, timeoutMs = 30000, maxBytes = 12 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const child = spawn(bin, args, {
      cwd,
      env: { ...process.env, ...(env || {}) },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore
            }
            finish({ code: -1, stdout, stderr: `${stderr}\nCommand timed out after ${timeoutMs}ms`.trim(), timedOut: true });
          }, timeoutMs)
        : null;
    timer?.unref?.();

    child.stdout.on("data", (chunk) => {
      if (stdoutBytes < maxBytes) {
        const remaining = maxBytes - stdoutBytes;
        stdout += chunk.subarray(0, remaining).toString("utf8");
        stdoutBytes += chunk.length;
      }
    });

    child.stderr.on("data", (chunk) => {
      if (stderrBytes < maxBytes) {
        const remaining = maxBytes - stderrBytes;
        stderr += chunk.subarray(0, remaining).toString("utf8");
        stderrBytes += chunk.length;
      }
    });

    child.on("error", (err) => {
      finish({ code: -1, stdout, stderr: err.message, error: err });
    });

    child.on("close", (code) => {
      finish({ code: code ?? 0, stdout, stderr });
    });
  });
}

function parseGitDiffPathHeader(line) {
  // Parse `diff --git a/<old> b/<new>` best-effort (handles quoted or unquoted paths)
  const rest = line.slice("diff --git ".length).trim();
  const quotedM = rest.match(/^"a\/((?:[^"\\]|\\.)+)"\s+"b\/((?:[^"\\]|\\.)+)"$/);
  if (quotedM) {
    return { oldPath: quotedM[1], newPath: quotedM[2] };
  }
  const idx = rest.indexOf(" b/");
  if (rest.startsWith("a/") && idx > 2) {
    return { oldPath: rest.slice(2, idx), newPath: rest.slice(idx + 3) };
  }
  return { oldPath: "", newPath: "" };
}

function stripDiffPrefixPath(raw) {
  const s = String(raw || "").trim();
  if (s === "/dev/null") return "/dev/null";
  const unquoted = s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s;
  if (unquoted.startsWith("a/") || unquoted.startsWith("b/")) return unquoted.slice(2);
  return unquoted;
}

function parseUnifiedDiff(diffText, { maxLinesPerFile = MAX_DIFF_LINES_PER_FILE, maxFiles = MAX_DIFF_FILES } = {}) {
  const text = String(diffText || "").replace(/\r\n/g, "\n");
  if (!text.trim()) return [];

  const lines = text.split("\n");
  const files = [];
  let current = null;
  let currentHunk = null;
  let oldLine = 0;
  let newLine = 0;
  let emittedLines = 0;

  const flushFile = () => {
    if (!current) return;
    if (!current.path && current.oldPath) current.path = current.oldPath;
    if (current.status === "R" || current.status === "C") {
      // Keep oldPath
    } else {
      current.oldPath = "";
    }
    files.push(current);
    current = null;
    currentHunk = null;
    emittedLines = 0;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith("diff --git ")) {
      flushFile();
      if (files.length >= maxFiles) break;
      const { oldPath, newPath } = parseGitDiffPathHeader(line);
      current = {
        path: newPath || oldPath,
        oldPath: oldPath && oldPath !== newPath ? oldPath : "",
        status: "M",
        added: 0,
        removed: 0,
        isBinary: false,
        truncated: false,
        hunks: [],
      };
      continue;
    }

    if (!current) continue;

    if (!currentHunk) {
      if (line.startsWith("new file mode ")) {
        current.status = "A";
        continue;
      }
      if (line.startsWith("deleted file mode ")) {
        current.status = "D";
        continue;
      }
      if (line.startsWith("rename from ")) {
        current.status = "R";
        current.oldPath = line.slice("rename from ".length).trim();
        continue;
      }
      if (line.startsWith("rename to ")) {
        current.status = "R";
        current.path = line.slice("rename to ".length).trim();
        continue;
      }
      if (line.startsWith("copy from ")) {
        current.status = "C";
        current.oldPath = line.slice("copy from ".length).trim();
        continue;
      }
      if (line.startsWith("copy to ")) {
        current.status = "C";
        current.path = line.slice("copy to ".length).trim();
        continue;
      }
      if (line.startsWith("Binary files ") || line === "GIT binary patch") {
        current.isBinary = true;
        continue;
      }
      if (line.startsWith("--- ")) {
        const p = stripDiffPrefixPath(line.slice(4));
        if (p === "/dev/null") {
          current.status = "A";
        } else if (!current.oldPath && current.status !== "R") {
          current.oldPath = p;
        }
        continue;
      }
      if (line.startsWith("+++ ")) {
        const p = stripDiffPrefixPath(line.slice(4));
        if (p === "/dev/null") {
          current.status = "D";
          if (current.oldPath) current.path = current.oldPath;
        } else {
          current.path = p;
        }
        continue;
      }
    }

    const hunkM = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
    if (hunkM) {
      const oldStart = Number(hunkM[1]);
      const oldLines = hunkM[2] !== undefined ? Number(hunkM[2]) : 1;
      const newStart = Number(hunkM[3]);
      const newLines = hunkM[4] !== undefined ? Number(hunkM[4]) : 1;
      oldLine = oldStart;
      newLine = newStart;
      currentHunk = {
        header: line,
        oldStart,
        oldLines,
        newStart,
        newLines,
        lines: [],
      };
      if (emittedLines < maxLinesPerFile) {
        current.hunks.push(currentHunk);
      } else {
        current.truncated = true;
      }
      continue;
    }

    if (currentHunk) {
      if (line.startsWith("\\ No newline at end of file")) {
        continue;
      }
      if (line.startsWith("+")) {
        current.added++;
        if (emittedLines < maxLinesPerFile) {
          currentHunk.lines.push({
            type: "add",
            oldLine: null,
            newLine: newLine,
            content: line.slice(1),
          });
          emittedLines++;
        } else {
          current.truncated = true;
        }
        newLine++;
      } else if (line.startsWith("-")) {
        current.removed++;
        if (emittedLines < maxLinesPerFile) {
          currentHunk.lines.push({
            type: "del",
            oldLine: oldLine,
            newLine: null,
            content: line.slice(1),
          });
          emittedLines++;
        } else {
          current.truncated = true;
        }
        oldLine++;
      } else if (line.startsWith(" ")) {
        if (emittedLines < maxLinesPerFile) {
          currentHunk.lines.push({
            type: "ctx",
            oldLine: oldLine,
            newLine: newLine,
            content: line.slice(1),
          });
          emittedLines++;
        } else {
          current.truncated = true;
        }
        oldLine++;
        newLine++;
      }
    }
  }

  flushFile();
  return files;
}

async function synthesizeUntrackedFileDiffAsync(absPath, relPath, { maxLinesPerFile = MAX_DIFF_LINES_PER_FILE } = {}) {
  let stat;
  try {
    stat = await fs.promises.stat(absPath);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }

  const ext = path.extname(relPath).toLowerCase();
  if (BINARY_EXTS.has(ext) || IMAGE_EXTS.has(ext) || VIDEO_EXTS.has(ext) || ext === ".pdf") {
    return {
      path: relPath,
      oldPath: "",
      status: "?",
      added: 0,
      removed: 0,
      isBinary: true,
      truncated: false,
      hunks: [],
    };
  }

  const bytesToRead = Math.min(stat.size, MAX_UNTRACKED_BYTES);
  const buf = Buffer.alloc(bytesToRead);
  let fh = null;
  try {
    if (bytesToRead > 0) {
      fh = await fs.promises.open(absPath, "r");
      await fh.read(buf, 0, bytesToRead, 0);
    }
  } catch {
    return null;
  } finally {
    if (fh !== null) {
      await fh.close().catch(() => {});
    }
  }

  if (isBufferBinary(buf)) {
    return {
      path: relPath,
      oldPath: "",
      status: "?",
      added: 0,
      removed: 0,
      isBinary: true,
      truncated: false,
      hunks: [],
    };
  }

  const rawText = buf.toString("utf8").replace(/\r\n/g, "\n");
  let allLines = rawText.length === 0 ? [] : rawText.split("\n");
  if (allLines.length > 0 && rawText.endsWith("\n")) {
    allLines.pop();
  }
  const truncated = stat.size > MAX_UNTRACKED_BYTES || allLines.length > maxLinesPerFile;
  const visibleLines = allLines.slice(0, maxLinesPerFile);

  const hunks =
    visibleLines.length > 0
      ? [
          {
            header: `@@ -0,0 +1,${visibleLines.length} @@`,
            oldStart: 0,
            oldLines: 0,
            newStart: 1,
            newLines: visibleLines.length,
            lines: visibleLines.map((content, idx) => ({
              type: "add",
              oldLine: null,
              newLine: idx + 1,
              content,
            })),
          },
        ]
      : [];

  return {
    path: relPath,
    oldPath: "",
    status: "?",
    added: allLines.length,
    removed: 0,
    isBinary: false,
    truncated,
    hunks,
  };
}

function synthesizeUntrackedFileDiff(absPath, relPath, { maxLinesPerFile = MAX_DIFF_LINES_PER_FILE } = {}) {
  let stat;
  try {
    stat = fs.statSync(absPath);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }

  const ext = path.extname(relPath).toLowerCase();
  if (BINARY_EXTS.has(ext) || IMAGE_EXTS.has(ext) || VIDEO_EXTS.has(ext) || ext === ".pdf") {
    return {
      path: relPath,
      oldPath: "",
      status: "?",
      added: 0,
      removed: 0,
      isBinary: true,
      truncated: false,
      hunks: [],
    };
  }

  const bytesToRead = Math.min(stat.size, MAX_UNTRACKED_BYTES);
  const buf = Buffer.alloc(bytesToRead);
  let fd = null;
  try {
    fd = fs.openSync(absPath, "r");
    if (bytesToRead > 0) fs.readSync(fd, buf, 0, bytesToRead, 0);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore
      }
    }
  }

  if (isBufferBinary(buf)) {
    return {
      path: relPath,
      oldPath: "",
      status: "?",
      added: 0,
      removed: 0,
      isBinary: true,
      truncated: false,
      hunks: [],
    };
  }

  const rawText = buf.toString("utf8").replace(/\r\n/g, "\n");
  let allLines = rawText.length === 0 ? [] : rawText.split("\n");
  if (allLines.length > 0 && rawText.endsWith("\n")) {
    allLines.pop();
  }
  const truncated = stat.size > MAX_UNTRACKED_BYTES || allLines.length > maxLinesPerFile;
  const visibleLines = allLines.slice(0, maxLinesPerFile);

  const hunks =
    visibleLines.length > 0
      ? [
          {
            header: `@@ -0,0 +1,${visibleLines.length} @@`,
            oldStart: 0,
            oldLines: 0,
            newStart: 1,
            newLines: visibleLines.length,
            lines: visibleLines.map((content, idx) => ({
              type: "add",
              oldLine: null,
              newLine: idx + 1,
              content,
            })),
          },
        ]
      : [];

  return {
    path: relPath,
    oldPath: "",
    status: "?",
    added: allLines.length,
    removed: 0,
    isBinary: false,
    truncated,
    hunks,
  };
}

function scoreFileMatch(queryLower, nameLower, relPathLower) {
  if (!queryLower) return 1;
  if (nameLower === queryLower) return 1000;
  if (nameLower.startsWith(queryLower)) return 850 - nameLower.length;
  const nameIdx = nameLower.indexOf(queryLower);
  if (nameIdx >= 0) return 650 - nameIdx * 2 - nameLower.length * 0.1;
  const relIdx = relPathLower.indexOf(queryLower);
  if (relIdx >= 0) return 450 - relIdx - relPathLower.length * 0.1;

  // Subsequence fuzzy match on name, then relPath
  const fuzzyScore = (target, base) => {
    let qi = 0;
    let consecutive = 0;
    let bonus = 0;
    for (let ti = 0; ti < target.length && qi < queryLower.length; ti++) {
      if (target[ti] === queryLower[qi]) {
        qi++;
        consecutive++;
        bonus += consecutive * 3;
      } else {
        consecutive = 0;
      }
    }
    if (qi < queryLower.length) return 0;
    return base + bonus - target.length * 0.2;
  };

  return Math.max(fuzzyScore(nameLower, 220), fuzzyScore(relPathLower, 120));
}

function allocateFreePort(host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function probeTcpPort(host, port, timeoutMs = 200) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    sock.on("connect", () => {
      clearTimeout(timer);
      finish(true);
    });
    sock.on("error", () => {
      clearTimeout(timer);
      finish(false);
    });
  });
}

let _chromeBinCache = null;

function findChromeBinary() {
  const pathEnv = String(process.env.PATH || "");
  const now = Date.now();
  if (
    _chromeBinCache &&
    _chromeBinCache.pathEnv === pathEnv &&
    now - _chromeBinCache.checkedAt < (_chromeBinCache.bin ? BINARY_LOOKUP_HIT_TTL_MS : BINARY_LOOKUP_MISS_TTL_MS)
  ) {
    return _chromeBinCache.bin;
  }
  const candidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  let found = "";
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      found = p;
      break;
    }
  }
  if (!found) {
    const pathDirs = pathEnv.split(path.delimiter).filter(Boolean);
    outer: for (const binName of ["google-chrome", "chromium", "chromium-browser"]) {
      for (const dir of pathDirs) {
        const full = path.join(dir, binName);
        if (fs.existsSync(full)) {
          found = full;
          break outer;
        }
      }
    }
  }
  _chromeBinCache = { pathEnv, checkedAt: now, bin: found };
  return found;
}

const _mdTitleCache = new Map(); // filePath -> { mtimeMs, size, title }

function extractMarkdownTitle(filePath, knownStat = null) {
  try {
    const stat = knownStat || fs.statSync(filePath);
    if (!stat || (typeof stat.isFile === "function" && !stat.isFile())) return "";
    const mtimeMs = Number(stat.mtimeMs || 0);
    const size = Number(stat.size || 0);
    const cached = _mdTitleCache.get(filePath);
    if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
      return cached.title;
    }
    const fd = fs.openSync(filePath, "r");
    let title = "";
    try {
      const buf = Buffer.alloc(Math.min(1024, Math.max(0, size || 1024)));
      const bytes = buf.length > 0 ? fs.readSync(fd, buf, 0, buf.length, 0) : 0;
      const head = buf.subarray(0, bytes).toString("utf8");
      const m = head.match(/^#\s+(.+)$/m);
      if (m) title = m[1].trim().slice(0, 120);
    } finally {
      fs.closeSync(fd);
    }
    if (_mdTitleCache.size >= MD_TITLE_CACHE_MAX) {
      const oldestKey = _mdTitleCache.keys().next().value;
      if (oldestKey !== undefined) _mdTitleCache.delete(oldestKey);
    }
    _mdTitleCache.set(filePath, { mtimeMs, size, title });
    return title;
  } catch {
    // Ignore
  }
  return "";
}

function escapeHtmlBasic(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function tryParseJsonObject(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists (e.g. root-owned portless proxy on port 443)
    return err?.code === "EPERM";
  }
}

function readTrimmedFile(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8").trim();
  } catch {
    return "";
  }
}

function normalizeDomainSuffix(rawSuffix = DEFAULT_PREVIEW_DOMAIN_SUFFIX) {
  const cleaned = String(rawSuffix || DEFAULT_PREVIEW_DOMAIN_SUFFIX)
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//i, "")
    .replace(/^\.+|\.+$/g, "")
    .replace(/\/+$/g, "");
  return cleaned || DEFAULT_PREVIEW_DOMAIN_SUFFIX;
}

export function normalizePreviewDomain(raw, domainSuffix = DEFAULT_PREVIEW_DOMAIN_SUFFIX) {
  let s = String(raw ?? "").trim().toLowerCase();
  if (!s) {
    throw makeHttpError("Preview domain cannot be empty", 400);
  }
  // Strip accidental http(s):// scheme and trailing slashes if user pasted a URL
  s = s.replace(/^https?:\/\//i, "").replace(/\/+$/g, "");
  if (!s) {
    throw makeHttpError("Preview domain cannot be empty", 400);
  }
  if (/[\s/\\?#:@_\u0000-\u001f]/.test(s)) {
    throw makeHttpError(`Invalid preview domain "${raw}": must be a valid DNS hostname without spaces, paths, or ports`, 400);
  }
  if (s.startsWith(".") || s.endsWith(".") || s.includes("..")) {
    throw makeHttpError(`Invalid preview domain "${raw}": malformed DNS labels`, 400);
  }

  const cleanSuffix = normalizeDomainSuffix(domainSuffix);
  if (!s.includes(".")) {
    if (!cleanSuffix) {
      throw makeHttpError(`Invalid preview domain "${raw}": missing domain suffix`, 400);
    }
    s = `${s}.${cleanSuffix}`;
  }

  if (s.length > 253) {
    throw makeHttpError(`Invalid preview domain "${raw}": exceeds 253-character DNS limit`, 400);
  }

  const labels = s.split(".");
  if (labels.length < 2) {
    throw makeHttpError(`Invalid preview domain "${raw}": must include a domain suffix`, 400);
  }
  const labelRe = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  for (const label of labels) {
    if (!labelRe.test(label)) {
      throw makeHttpError(
        `Invalid preview domain "${raw}": DNS label "${label}" must use lowercase [a-z0-9-] and cannot start/end with "-"`,
        400,
      );
    }
  }
  if (!/[a-z]/.test(labels[labels.length - 1])) {
    throw makeHttpError(`Invalid preview domain "${raw}": top-level domain cannot be numeric`, 400);
  }
  return s;
}

export function buildDefaultPreviewDomain(
  chat = {},
  { domainSuffix = DEFAULT_PREVIEW_DOMAIN_SUFFIX, existingDomains = [] } = {},
) {
  const suffix = normalizeDomainSuffix(domainSuffix);
  const short6 = shortHash(chat?.id || chat?.title || `${Date.now()}`, 6);
  const rawTitle = String(chat?.title || "");

  let baseSlug = rawTitle
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  if (!baseSlug || baseSlug.length < 2) {
    baseSlug = `chat-${short6}`;
  } else if (/^\d+$/.test(baseSlug)) {
    baseSlug = `chat-${baseSlug}`;
  }

  baseSlug = baseSlug.slice(0, 48).replace(/-+$/g, "") || `chat-${short6}`;

  const used = new Set();
  if (existingDomains) {
    for (const d of existingDomains) {
      const norm = String(d || "").trim().toLowerCase();
      if (norm) used.add(norm);
    }
  }

  const firstCandidate = `${baseSlug}.${suffix}`;
  if (!used.has(firstCandidate)) {
    return firstCandidate;
  }

  const withShortBase = baseSlug.slice(0, 41).replace(/-+$/g, "") || "chat";
  const withShortCandidate = `${withShortBase}-${short6}.${suffix}`;
  if (!used.has(withShortCandidate)) {
    return withShortCandidate;
  }

  for (let i = 2; i < 1000; i++) {
    const suffixTag = `-${i}`;
    const trimmed = baseSlug.slice(0, 48 - suffixTag.length).replace(/-+$/g, "") || `chat-${short6.slice(0, 4)}`;
    const candidate = `${trimmed}${suffixTag}.${suffix}`;
    if (!used.has(candidate)) {
      return candidate;
    }
  }
  return `chat-${short6}-${Date.now().toString(36).slice(-4)}.${suffix}`;
}

export function resolvePortlessAliasName(domain, tld = "") {
  const d = String(domain || "").trim().toLowerCase().replace(/\.+$/, "");
  if (!d) return "";
  const tlds = Array.isArray(tld)
    ? tld.map((t) => String(t || "").trim().toLowerCase().replace(/^\.+|\.+$/g, "")).filter(Boolean)
    : [String(tld || "").trim().toLowerCase().replace(/^\.+|\.+$/g, "")].filter(Boolean);
  for (const t of tlds) {
    if (d.endsWith(`.${t}`) && d.length > t.length + 1) {
      return d.slice(0, -(t.length + 1));
    }
  }
  return "";
}

const _portlessBinCache = new Map(); // cacheKey -> { checkedAt, bin }

function findPortlessBinary(explicitBin = "") {
  if (explicitBin && fs.existsSync(explicitBin)) return explicitBin;
  const pathEnv = String(process.env.PATH || "");
  const cacheKey = `${explicitBin}\0${pathEnv}`;
  const now = Date.now();
  const cached = _portlessBinCache.get(cacheKey);
  if (cached && now - cached.checkedAt < (cached.bin ? BINARY_LOOKUP_HIT_TTL_MS : BINARY_LOOKUP_MISS_TTL_MS)) {
    return cached.bin;
  }

  let found = "";
  const pathDirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const full = path.join(dir, "portless");
    if (fs.existsSync(full)) {
      found = full;
      break;
    }
  }

  // Scan ~/.nvm/versions/node/*/bin/portless (newest semver first) for macOS GUI launches lacking nvm PATH
  if (!found) {
    const nvmDir = path.join(os.homedir(), ".nvm", "versions", "node");
    if (fs.existsSync(nvmDir)) {
      try {
        const versions = fs
          .readdirSync(nvmDir)
          .filter((v) => /^v?\d+/.test(v))
          .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        for (const ver of versions) {
          const candidate = path.join(nvmDir, ver, "bin", "portless");
          if (fs.existsSync(candidate)) {
            found = candidate;
            break;
          }
        }
      } catch {
        // Ignore unreadable nvm dir
      }
    }
  }

  if (!found) {
    const fixedCandidates = [
      "/opt/homebrew/bin/portless",
      "/usr/local/bin/portless",
      "/usr/bin/portless",
      path.join(os.homedir(), ".local", "bin", "portless"),
      path.join(os.homedir(), ".npm-global", "bin", "portless"),
    ];
    for (const p of fixedCandidates) {
      if (fs.existsSync(p)) {
        found = p;
        break;
      }
    }
  }

  if (_portlessBinCache.size >= 32) _portlessBinCache.clear();
  _portlessBinCache.set(cacheKey, { checkedAt: now, bin: found });
  return found;
}

const HTTP_SERVER_HINT_RE =
  /\b(?:vite|next|nuxt|astro|remix|webpack-dev-server|storybook|http-server|live-server|parcel|docusaurus|rspress|vitepress|gatsby|svelte-kit|nitro|express|fastify|koa|midway|nest|uvicorn|gunicorn|flask|django|http\.createServer)\b/i;

const LIBRARY_WATCHER_NAME_RE =
  /(?:^|:)(?:shared|sdk|types|typings|omni-chat|ui-kit|utils|common|core|constants|schema|schemas|proto|protos|idl|codegen|gen|lib|libs)(?:$|:)/i;

const PURE_WATCHER_TOOL_RE =
  /\b(?:tsdown|tsc|tsup|esbuild|rollup|swc|babel|unbuild|pkgroll|microbundle|vitest|jest|tailwindcss|postcss|sass|lessc|oxlint|eslint)\b/i;

const NON_SCRIPT_PM_SUBCOMMANDS = new Set([
  "exec",
  "dlx",
  "add",
  "install",
  "i",
  "remove",
  "rm",
  "uninstall",
  "update",
  "up",
  "link",
  "unlink",
  "publish",
  "pack",
  "why",
  "list",
  "ls",
  "outdated",
  "audit",
  "prune",
  "store",
  "config",
  "env",
  "patch",
  "import",
  "deploy",
]);

const HARDCODED_PREVIEW_HOST_RE =
  /(?:^|\s)--host(?:=|\s+)(?!(?:127\.0\.0\.1|localhost|0\.0\.0\.0|::1|\[::1\])(?:\s|$))[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?:\s|$)/i;

function hasHardcodedPreviewHostOrPort(body) {
  const b = String(body || "");
  return /\bAUTO_PORT0\b/i.test(b) || HARDCODED_PREVIEW_HOST_RE.test(b);
}

function classifyDirectUnsafePreviewBody(body) {
  const b = String(body || "").trim();
  if (/\bportless\b/i.test(b)) {
    return "脚本内置 portless，会绑定固定全局域名，无法直接隔离预览";
  }
  if (/(?:^|\s)--open(?:\s|=|$)|\bopen-cli\b/i.test(b)) {
    return "脚本含 --open，会自动弹出外部浏览器窗口";
  }
  if (hasHardcodedPreviewHostOrPort(b)) {
    return "脚本硬编码了全局研发域名或端口配置，会与主开发环境冲突";
  }
  if (/\bconcurrently\b/i.test(b)) {
    return "脚本使用 concurrently 同时拉起多服务，端口与域名无法隔离";
  }
  if (/\bturbo\b|\bpnpm\s+(?:-r|--recursive|--parallel)\b|\byarn\s+workspaces\b|\bnpm\s+[^\n]*--workspaces?\b/i.test(b)) {
    return "脚本为多包并行编排命令，无法直接单端口隔离预览";
  }
  return "";
}

function classifyUnsafePreviewScript(name, body, { isMonorepo = false } = {}) {
  const direct = classifyDirectUnsafePreviewBody(body);
  if (direct) return direct;
  const n = String(name || "").trim().toLowerCase();
  if (isMonorepo && (n === "dev" || n === "start")) {
    return "当前为 Monorepo 根目录，默认 dev/start 脚本不适合直接隔离预览";
  }
  return "";
}

function isPureLibraryWatcher(name, body, { isLibraryDir = false } = {}) {
  const b = String(body || "").trim();
  const n = String(name || "").trim().toLowerCase();
  if (HTTP_SERVER_HINT_RE.test(b)) return false;
  if (PURE_WATCHER_TOOL_RE.test(b)) return true;
  if (n && LIBRARY_WATCHER_NAME_RE.test(n)) return true;
  if (isLibraryDir && /\b(?:watch|--watch|-w)\b/i.test(b)) return true;
  return false;
}

function parseWorkspaceDelegations(body) {
  const b = String(body || "").trim();
  if (!b) return [];
  const results = [];
  const seen = new Set();
  const push = (pkgSelector, scriptName) => {
    const pkg = String(pkgSelector || "").trim().replace(/^["']|["']$/g, "");
    const script = String(scriptName || "").trim().replace(/^["']|["']$/g, "");
    if (!pkg || !script || NON_SCRIPT_PM_SUBCOMMANDS.has(script.toLowerCase())) return;
    const key = `${pkg}::${script}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ pkgSelector: pkg, scriptName: script });
  };

  // pnpm --filter <pkg> [run] <script>  or  pnpm -F <pkg> [run] <script>
  for (const m of b.matchAll(
    /\bpnpm\s+(?:--filter|-F)(?:=|\s+)["']?([^"'\s]+)["']?\s+(?:run\s+)?([a-zA-Z0-9:_-]+)(?=\s|$|&&|;|["'])/gi,
  )) {
    push(m[1], m[2]);
  }
  // yarn workspace <pkg> [run] <script>
  for (const m of b.matchAll(
    /\byarn\s+workspace\s+["']?([^"'\s]+)["']?\s+(?:run\s+)?([a-zA-Z0-9:_-]+)(?=\s|$|&&|;|["'])/gi,
  )) {
    push(m[1], m[2]);
  }
  // npm -w/--workspace <pkg> run <script>
  for (const m of b.matchAll(
    /\bnpm\s+(?:-w|--workspace)(?:=|\s+)["']?([^"'\s]+)["']?\s+run\s+([a-zA-Z0-9:_-]+)(?=\s|$|&&|;|["'])/gi,
  )) {
    push(m[1], m[2]);
  }
  // npm run <script> -w/--workspace <pkg>
  for (const m of b.matchAll(
    /\bnpm\s+run\s+([a-zA-Z0-9:_-]+)\s+(?:-w|--workspace)(?:=|\s+)["']?([^"'\s]+)["']?(?=\s|$|&&|;|["'])/gi,
  )) {
    push(m[2], m[1]);
  }
  // pnpm --dir <dir> [run] <script>  or  npm --prefix <dir> run <script>
  for (const m of b.matchAll(
    /\b(?:pnpm\s+--dir|npm\s+--prefix)(?:=|\s+)["']?([^"'\s]+)["']?\s+(?:run\s+)?([a-zA-Z0-9:_-]+)(?=\s|$|&&|;|["'])/gi,
  )) {
    push(m[1], m[2]);
  }

  return results;
}

const _workspacePkgsCache = new Map(); // rootCwd -> { builtAt, sig, resolver }

function safeStatMtimeMs(filePath) {
  try {
    return Number(fs.statSync(filePath).mtimeMs || 0);
  } catch {
    return -1;
  }
}

function loadWorkspacePackages(rootCwd, rootPkg = null) {
  const now = Date.now();
  const pnpmWsPath = path.join(rootCwd, "pnpm-workspace.yaml");
  const pkgJsonPath = path.join(rootCwd, "package.json");
  const sig = `${safeStatMtimeMs(pkgJsonPath)}:${safeStatMtimeMs(pnpmWsPath)}`;
  const cached = _workspacePkgsCache.get(rootCwd);
  if (cached && cached.sig === sig && now - cached.builtAt < WORKSPACE_PKGS_CACHE_TTL_MS) {
    return cached.resolver;
  }

  const byName = new Map();
  const byBasename = new Map();
  const byRelDir = new Map();
  const parentDirs = new Set(["apps", "packages", "projects"]);

  // Parse workspace parent patterns from pnpm-workspace.yaml
  if (fs.existsSync(pnpmWsPath)) {
    try {
      const yaml = fs.readFileSync(pnpmWsPath, "utf8");
      const lines = yaml.split(/\r?\n/);
      let inPackages = false;
      for (const line of lines) {
        if (/^\s*packages\s*:/i.test(line)) {
          inPackages = true;
          continue;
        }
        if (inPackages && /^[a-zA-Z0-9_-]+\s*:/.test(line)) {
          inPackages = false;
          continue;
        }
        if (inPackages) {
          const itemM = line.match(/^\s*-\s*["']?([^"'\s#]+)["']?/);
          if (itemM) {
            const pat = itemM[1].replace(/^\.\//, "").replace(/\/\*+$/, "").replace(/\/+$/, "");
            if (pat && !pat.startsWith("!") && !pat.includes("*")) parentDirs.add(pat);
          }
        }
      }
    } catch {
      // Ignore unreadable pnpm-workspace.yaml
    }
  }

  // Parse workspace patterns from package.json workspaces
  const pkgWorkspaces = Array.isArray(rootPkg?.workspaces)
    ? rootPkg.workspaces
    : Array.isArray(rootPkg?.workspaces?.packages)
      ? rootPkg.workspaces.packages
      : [];
  for (const rawPat of pkgWorkspaces) {
    const pat = String(rawPat || "").trim().replace(/^\.\//, "").replace(/\/\*+$/, "").replace(/\/+$/, "");
    if (pat && !pat.startsWith("!") && !pat.includes("*")) parentDirs.add(pat);
  }

  let loadedCount = 0;
  for (const relParent of parentDirs) {
    if (loadedCount >= 120) break;
    const absParent = path.resolve(rootCwd, relParent);
    if (!isPathInsideRoot(absParent, rootCwd)) continue;
    let dirents;
    try {
      dirents = fs.readdirSync(absParent, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirents) {
      if (loadedCount >= 120) break;
      if (!d.isDirectory() || d.name.startsWith(".") || d.name === "node_modules") continue;
      const pkgDir = path.join(absParent, d.name);
      const pkgFile = path.join(pkgDir, "package.json");
      if (!fs.existsSync(pkgFile)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
        const relDir = path.relative(rootCwd, pkgDir).split(path.sep).join("/");
        const info = {
          dir: pkgDir,
          relDir,
          basename: d.name,
          name: String(parsed?.name || "").trim(),
          scripts: parsed?.scripts && typeof parsed.scripts === "object" ? parsed.scripts : {},
          isLibraryDir: /^(?:packages|libs)\//i.test(relDir),
        };
        loadedCount++;
        if (info.name) byName.set(info.name, info);
        if (!byBasename.has(info.basename)) byBasename.set(info.basename, info);
        byRelDir.set(info.relDir, info);
      } catch {
        // Ignore malformed workspace package.json
      }
    }
  }

  const resolver = {
    resolve(selector) {
      const clean = String(selector || "").trim().replace(/^\.\//, "").replace(/\/+$/, "");
      if (!clean) return null;
      return byName.get(clean) || byRelDir.get(clean) || byBasename.get(clean) || null;
    },
  };
  if (_workspacePkgsCache.size >= WORKSPACE_PKGS_CACHE_MAX) {
    const oldestKey = _workspacePkgsCache.keys().next().value;
    if (oldestKey !== undefined) _workspacePkgsCache.delete(oldestKey);
  }
  _workspacePkgsCache.set(rootCwd, { builtAt: now, sig, resolver });
  return resolver;
}

function classifyPreviewScriptRecursive(
  name,
  body,
  {
    isMonorepo = false,
    isLibraryDir = false,
    workspacePkgs = null,
    currentPkgScripts = null,
    depth = 0,
    visited = new Set(),
  } = {},
) {
  const b = String(body || "").trim();
  const n = String(name || "").trim();
  if (!b) return { verdict: "skip", reason: "empty" };

  // 1. Check hard unsafe patterns first (portless, --open, hardcoded host)
  if (/\bportless\b/i.test(b)) {
    return { verdict: "blocked", reason: "脚本内置 portless，会绑定固定全局域名，无法直接隔离预览" };
  }
  if (/(?:^|\s)--open(?:\s|=|$)|\bopen-cli\b/i.test(b)) {
    return { verdict: "blocked", reason: "脚本含 --open，会自动弹出外部浏览器窗口" };
  }
  if (hasHardcodedPreviewHostOrPort(b)) {
    return { verdict: "blocked", reason: "脚本硬编码了全局研发域名或端口配置，会与主开发环境冲突" };
  }

  // 2. Check workspace package delegations (pnpm --filter / yarn workspace / npm -w)
  if (workspacePkgs && depth < 4) {
    const delegations = parseWorkspaceDelegations(b);
    if (delegations.length > 0 && !/\bconcurrently\b/i.test(b)) {
      let sawSafe = false;
      let sawSkip = false;
      for (const del of delegations) {
        const pkgInfo = workspacePkgs.resolve(del.pkgSelector);
        if (!pkgInfo) continue;
        const targetBody = typeof pkgInfo.scripts?.[del.scriptName] === "string" ? pkgInfo.scripts[del.scriptName].trim() : "";
        if (!targetBody) {
          // Delegating to a nonexistent target script is not a valid preview command
          sawSkip = true;
          continue;
        }
        const visitKey = `${pkgInfo.relDir}::${del.scriptName}`;
        if (visited.has(visitKey)) continue;
        const nextVisited = new Set(visited);
        nextVisited.add(visitKey);

        // Library package or library-named watcher delegating to a non-portless library watcher -> skip completely
        const targetRes = classifyPreviewScriptRecursive(del.scriptName, targetBody, {
          isMonorepo: false,
          isLibraryDir: pkgInfo.isLibraryDir,
          workspacePkgs,
          currentPkgScripts: pkgInfo.scripts,
          depth: depth + 1,
          visited: nextVisited,
        });
        if (targetRes.verdict === "blocked") {
          // If it's a pure library package running concurrently of tsdown/tailwindcss watchers (no portless/--open/hardcoded host), treat as library watcher skip
          const hardTargetUnsafe =
            /\bportless\b/i.test(targetBody) ||
            /(?:^|\s)--open(?:\s|=|$)|\bopen-cli\b/i.test(targetBody) ||
            hasHardcodedPreviewHostOrPort(targetBody);
          if (!hardTargetUnsafe && (pkgInfo.isLibraryDir || (n && LIBRARY_WATCHER_NAME_RE.test(n)))) {
            sawSkip = true;
            continue;
          }
          const pkgTag = pkgInfo.name || pkgInfo.basename;
          return {
            verdict: "blocked",
            reason: `委托 ${pkgTag} 的 ${del.scriptName} 脚本：${targetRes.reason}`,
          };
        }
        if (targetRes.verdict === "skip") {
          sawSkip = true;
          continue;
        }
        sawSafe = true;
      }
      if (sawSkip && !sawSafe) {
        return { verdict: "skip", reason: "委托目标为纯库构建监听脚本或不存在" };
      }
      if (sawSafe) {
        if (n && LIBRARY_WATCHER_NAME_RE.test(n) && !HTTP_SERVER_HINT_RE.test(b)) {
          return { verdict: "skip", reason: "库/类型构建监听脚本，非 HTTP 预览服务" };
        }
        return { verdict: "safe", reason: "" };
      }
    }
  }

  // 3. Pure library / compiler watcher scripts inside a library package (e.g. concurrently "pnpm run dev:js" "pnpm run dev:css" with tsdown/tailwindcss)
  if (isLibraryDir && /\bconcurrently\b/i.test(b) && currentPkgScripts && !HTTP_SERVER_HINT_RE.test(b)) {
    const subScripts = [...b.matchAll(/\b(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?([a-zA-Z0-9:_-]+)/gi)].map((m) => m[1]);
    if (
      subScripts.length > 0 &&
      subScripts.every((sn) => {
        const sb = currentPkgScripts[sn];
        return typeof sb === "string" && isPureLibraryWatcher(sn, sb, { isLibraryDir: true });
      })
    ) {
      return { verdict: "skip", reason: "库包多任务构建监听脚本，非 HTTP 预览服务" };
    }
  }

  // 4. General unsafe orchestration / monorepo root dev check
  const unsafeReason = classifyUnsafePreviewScript(n, b, { isMonorepo });
  if (unsafeReason) {
    return { verdict: "blocked", reason: unsafeReason };
  }

  // 5. Pure library / type / test watchers (tsdown, tsc, esbuild, rollup, swc, vitest without an HTTP server)
  if (isPureLibraryWatcher(n, b, { isLibraryDir })) {
    return { verdict: "skip", reason: "库/类型构建监听脚本，非 HTTP 预览服务" };
  }

  return { verdict: "safe", reason: "" };
}

function extractPackageScriptNameFromCommand(command) {
  const cmd = String(command || "").trim();
  const m = cmd.match(/^(?:npm\s+run|pnpm(?:\s+run)?|yarn(?:\s+run)?|bun(?:\s+run)?)\s+([a-zA-Z0-9:_-]+)(?:\s|$)/i);
  if (!m) return "";
  if (NON_SCRIPT_PM_SUBCOMMANDS.has(m[1].toLowerCase())) return "";
  return m[1];
}

function expandPreviewCommandPlaceholders(command, { domain = "", url = "", port = 0, cwd = "" } = {}) {
  return String(command || "")
    .replace(/\{\{\s*domain\s*\}\}/gi, String(domain || ""))
    .replace(/\{\{\s*url\s*\}\}/gi, String(url || ""))
    .replace(/\{\{\s*port\s*\}\}/gi, String(port || ""))
    .replace(/\{\{\s*cwd\s*\}\}/gi, String(cwd || ""));
}

function shallowEqualJsonValue(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return Number.isNaN(a) && Number.isNaN(b);
  }
  const aArr = Array.isArray(a);
  if (aArr !== Array.isArray(b)) return false;
  if (aArr) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!shallowEqualJsonValue(a[i], b[i])) return false;
    }
    return true;
  }
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i++) {
    const k = aKeys[i];
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!shallowEqualJsonValue(a[k], b[k])) return false;
  }
  return true;
}

function computeMessageExtractSig(msg, memberCwd) {
  const wl = Array.isArray(msg.workLog) ? msg.workLog : null;
  let wlSig = "";
  if (wl && wl.length > 0) {
    for (let i = 0; i < wl.length; i++) {
      const w = wl[i];
      if (!w || w.kind !== "tool") continue;
      const outLen = w.fullOutput ? w.fullOutput.length : w.outputPreview ? w.outputPreview.length : 0;
      const paramsLen = w.paramsPreview ? String(w.paramsPreview).length : 0;
      const diffSig = w.diffStats ? `${w.diffStats.added || 0}/${w.diffStats.removed || 0}` : "";
      wlSig += `${i}:${w.toolName || ""}:${w.state || ""}:${w.exitCode ?? ""}:${outLen}:${w.rawPath || ""}:${w.rawCommand || ""}:${w.target || ""}:${paramsLen}:${diffSig}:${w.verb || ""};`;
    }
  }
  const att = Array.isArray(msg.attachments) ? msg.attachments : null;
  let attSig = "";
  if (att && att.length > 0) {
    for (let i = 0; i < att.length; i++) {
      const a = att[i];
      if (!a) continue;
      attSig += `${a.id || ""}:${a.path || a.screenshotPath || ""}:${a.url || a.screenshotUrl || ""};`;
    }
  }
  const textStr = typeof msg.text === "string" ? msg.text : msg.text ? String(msg.text) : "";
  const textSig =
    textStr.length <= 256
      ? textStr
      : `${textStr.length}:${textStr.slice(0, 64)}:${textStr.slice(-64)}`;
  return `${memberCwd}|${msg.id || ""}|${msg.ts || 0}|${msg.sender?.memberId || ""}|${msg.sender?.label || ""}|${textSig}|${wlSig}|${attSig}`;
}

export class ResourceManager {
  constructor({
    rootDir = process.cwd(),
    logger = console,
    onEvent = null,
    brainDirs = null,
    preview = null,
    previewDomainSuffix = "",
    portlessEnabled = undefined,
    portlessStateDir = "",
    portlessBin = "",
    portlessRunner = null,
    repoCommands = null,
  } = {}) {
    this.rootDir = canonicalizePath(rootDir || process.cwd());
    this.logger = logger || console;
    this.onEvent = typeof onEvent === "function" ? onEvent : () => {};
    this.brainDirs =
      Array.isArray(brainDirs) && brainDirs.length > 0
        ? brainDirs.map((d) => canonicalizePath(d))
        : DEFAULT_BRAIN_DIRS.map((d) => canonicalizePath(d));
    this.resourcesBaseDir = path.join(this.rootDir, "state", "resources");
    this.attachmentsDir = path.join(this.rootDir, "state", "attachments");

    const previewCfg = preview && typeof preview === "object" ? preview : {};
    this.previewDomainSuffix = normalizeDomainSuffix(
      previewDomainSuffix || previewCfg.domainSuffix || DEFAULT_PREVIEW_DOMAIN_SUFFIX,
    );
    this.portlessEnabled =
      portlessEnabled !== undefined
        ? Boolean(portlessEnabled)
        : previewCfg.usePortless !== undefined
          ? Boolean(previewCfg.usePortless)
          : true;
    this.portlessStateDir = String(portlessStateDir || "").trim();
    this.portlessBin = String(portlessBin || "").trim();
    this.portlessRunner = typeof portlessRunner === "function" ? portlessRunner : null;
    this.repoCommands =
      repoCommands && typeof repoCommands === "object"
        ? { ...repoCommands }
        : previewCfg.repoCommands && typeof previewCfg.repoCommands === "object"
          ? { ...previewCfg.repoCommands }
          : {};

    this._servers = new Map(); // serverId -> ServerRecord
    this._dismissedKeys = new Map(); // chatId -> Set<dedupeKey>
    this._seq = 0;
    this._fileIndexCache = new Map(); // `${cwd}\0${showHidden}` -> { builtAt, rootMtimeMs, files }
    this._diffInFlight = new Map(); // `${cwd}\0${mode}\0${targetBranch}` -> Promise<diff>
    this._msgExtractCache = new WeakMap(); // msg -> { sig, items }
    this._syncSnapshotCache = new WeakMap(); // chat -> snapshot
    this._ensuredChatDirs = new Set(); // sanitized chatId dirs already created
    this._chatMutationVer = new Map(); // chatId -> monotonic int
    this._portlessStatusCache = null; // { key, pidMtimeMs, tldsMtimeMs, checkedAt, value }
  }

  _bumpChatMutationVer(chatId) {
    if (!chatId) return;
    this._chatMutationVer.set(chatId, (this._chatMutationVer.get(chatId) || 0) + 1);
  }

  applyPreviewConfig(previewCfg = {}) {
    if (!previewCfg || typeof previewCfg !== "object") return;
    if (previewCfg.domainSuffix) {
      this.previewDomainSuffix = normalizeDomainSuffix(previewCfg.domainSuffix);
    }
    if (previewCfg.usePortless !== undefined) {
      this.portlessEnabled = Boolean(previewCfg.usePortless);
    }
    if (previewCfg.repoCommands && typeof previewCfg.repoCommands === "object") {
      this.repoCommands = { ...previewCfg.repoCommands };
    }
    this._portlessStatusCache = null;
  }

  _nextId(prefix) {
    return `${prefix}_${Date.now()}_${++this._seq}`;
  }

  _emit(type, payload) {
    try {
      this.onEvent(type, payload);
    } catch (err) {
      this.logger?.warn?.(`[resource-manager] onEvent(${type}) error: ${err.message}`);
    }
  }

  // MARK: - Workspaces & Path Security

  getChatWorkspaces(chat, fallbackCwd = "") {
    const byReal = new Map(); // realPath -> record
    const kindRank = { worktree: 3, member: 2, default: 1, fallback: 0 };

    const addCandidate = (rawPath, { kind = "default", memberLabel = "", memberRole = "", memberId = "" } = {}) => {
      const cleaned = String(rawPath || "").trim();
      if (!cleaned) return;
      const resolved = canonicalizePath(cleaned);
      if (!resolved) return;
      try {
        const st = fs.statSync(resolved);
        if (!st.isDirectory()) return;
      } catch {
        return;
      }

      let rec = byReal.get(resolved);
      if (!rec) {
        rec = {
          id: `ws_${shortHash(resolved, 10)}`,
          path: resolved,
          label: path.basename(resolved) || resolved,
          kind,
          memberLabels: [],
          _roles: new Set(),
          _memberIds: new Set(),
          isPrimary: false,
        };
        byReal.set(resolved, rec);
      } else if ((kindRank[kind] ?? 0) > (kindRank[rec.kind] ?? 0)) {
        rec.kind = kind;
      }

      if (memberLabel && !rec.memberLabels.includes(memberLabel)) {
        rec.memberLabels.push(memberLabel);
      }
      if (memberRole) rec._roles.add(memberRole);
      if (memberId) rec._memberIds.add(memberId);
    };

    if (chat?.worktree?.worktreePath) {
      addCandidate(chat.worktree.worktreePath, { kind: "worktree" });
    }

    for (const m of Array.isArray(chat?.members) ? chat.members : []) {
      if (!m || typeof m !== "object") continue;
      const mLabel = String(m.label || m.roleTag || m.role || "").trim();
      if (m.worktreePath) {
        addCandidate(m.worktreePath, { kind: "worktree", memberLabel: mLabel, memberRole: m.role, memberId: m.id });
      }
      if (m.cwd) {
        addCandidate(m.cwd, {
          kind: m.worktreePath && canonicalizePath(m.cwd) === canonicalizePath(m.worktreePath) ? "worktree" : "member",
          memberLabel: mLabel,
          memberRole: m.role,
          memberId: m.id,
        });
      }
    }

    if (chat?.defaultCwd) {
      addCandidate(chat.defaultCwd, { kind: "default" });
    }

    if (fallbackCwd) {
      addCandidate(fallbackCwd, { kind: "fallback" });
    }

    const list = [...byReal.values()];

    // Disambiguate duplicate basenames
    const nameCounts = new Map();
    for (const w of list) {
      nameCounts.set(w.label, (nameCounts.get(w.label) || 0) + 1);
    }
    for (const w of list) {
      if ((nameCounts.get(w.label) || 0) > 1) {
        const parentName = path.basename(path.dirname(w.path));
        if (parentName) w.label = `${parentName}/${w.label}`;
      }
    }

    // Choose primary workspace: prefer latest active dev/qa member, then worktree, then dev member, then default, then first
    let primary = null;
    if (list.length > 0) {
      const timeline = Array.isArray(chat?.timeline) ? chat.timeline : [];
      for (let i = timeline.length - 1; i >= 0; i--) {
        const sender = timeline[i]?.sender;
        if (!sender?.memberId) continue;
        if (sender.role === "dev" || sender.role === "qa") {
          const hit = list.find((w) => w._memberIds.has(sender.memberId));
          if (hit) {
            primary = hit;
            break;
          }
        }
      }
      if (!primary) {
        primary =
          list.find((w) => w.kind === "worktree") ||
          list.find((w) => w._roles.has("dev")) ||
          list.find((w) => w.kind === "member") ||
          list.find((w) => w.kind === "default") ||
          list[0];
      }
      if (primary) primary.isPrimary = true;
    }

    // Place primary first for convenience, then preserve discovery order
    list.sort((a, b) => (b.isPrimary ? 1 : 0) - (a.isPrimary ? 1 : 0));

    return list.map(({ _roles, _memberIds, ...pub }) => pub);
  }

  _getAllowedRootsFromWorkspaces(chat, workspaces, fallbackCwd = "") {
    const roots = new Set();

    for (const ws of workspaces) {
      if (ws.path) roots.add(ws.path);
    }

    if (fallbackCwd) {
      const fb = canonicalizePath(fallbackCwd);
      if (fb && !roots.has(fb)) {
        try {
          if (fs.statSync(fb).isDirectory()) roots.add(fb);
        } catch {
          // Ignore non-existent fallback
        }
      }
    }

    // Antigravity brain directories per member conversationId
    for (const m of Array.isArray(chat?.members) ? chat.members : []) {
      const cid = String(m?.conversationId || "").trim();
      if (!isValidConversationId(cid)) continue;
      for (const brainDir of this.brainDirs) {
        roots.add(canonicalizePath(path.join(brainDir, cid)));
      }
    }

    // Bridge attachments dir & chat-scoped resources dir
    roots.add(canonicalizePath(this.attachmentsDir));
    if (chat?.id) {
      roots.add(canonicalizePath(path.join(this.resourcesBaseDir, sanitizeChatId(chat.id))));
    }

    return [...roots];
  }

  getAllowedRoots(chat, fallbackCwd = "") {
    return this._getAllowedRootsFromWorkspaces(chat, this.getChatWorkspaces(chat, fallbackCwd), fallbackCwd);
  }

  assertPathAllowed(chat, targetPath, fallbackCwd = "") {
    const raw = String(targetPath ?? "").trim();
    if (!raw || raw.includes("\0")) {
      throw makeHttpError("Invalid or empty file path", 403);
    }

    const expanded = expandHomePath(raw);
    const workspaces = this.getChatWorkspaces(chat, fallbackCwd);
    const primaryCwd = workspaces[0]?.path || (fallbackCwd ? canonicalizePath(fallbackCwd) : "");
    const candidateAbs = path.isAbsolute(expanded)
      ? expanded
      : primaryCwd
        ? path.resolve(primaryCwd, expanded)
        : path.resolve(expanded);
    return canonicalizePath(candidateAbs);
  }

  assertPathInWorkspace(chat, targetPath, fallbackCwd = "") {
    const raw = String(targetPath ?? "").trim();
    const resolved = this.assertPathAllowed(chat, raw, fallbackCwd);
    const workspaces = this.getChatWorkspaces(chat, fallbackCwd);
    const roots = this._getAllowedRootsFromWorkspaces(chat, workspaces, fallbackCwd);

    if (!roots.some((root) => isPathInsideRoot(resolved, root))) {
      throw makeHttpError(`Path is outside allowed workspaces: ${raw}`, 403);
    }
    return resolved;
  }

  _resolveWorkspaceCwd(chat, cwd, fallbackCwd = "") {
    if (cwd && String(cwd).trim()) {
      return this.assertPathAllowed(chat, cwd, fallbackCwd);
    }
    const workspaces = this.getChatWorkspaces(chat, fallbackCwd);
    if (workspaces.length > 0) return workspaces[0].path;
    if (fallbackCwd && String(fallbackCwd).trim()) {
      return this.assertPathAllowed(chat, fallbackCwd, fallbackCwd);
    }
    throw makeHttpError("No valid workspace directory available for this chat", 400);
  }

  // MARK: - Git Diff

  async getGitDiff(chat, { cwd = "", mode = "working", targetBranch = "", fallbackCwd = "" } = {}) {
    const resolvedCwd = this._resolveWorkspaceCwd(chat, cwd, fallbackCwd);
    const normalizedMode = mode === "branch" ? "branch" : "working";
    let resolvedTargetBranch = String(targetBranch || "").trim();
    if (!resolvedTargetBranch) {
      const mrMember = (Array.isArray(chat?.members) ? chat.members : []).find(
        (m) => m?.role === "mr_review" && m?.mr?.targetBranch,
      );
      if (mrMember?.mr?.targetBranch) {
        resolvedTargetBranch = String(mrMember.mr.targetBranch).trim();
      }
    }

    const dedupeKey = `${resolvedCwd}\0${normalizedMode}\0${resolvedTargetBranch}`;
    const existingInFlight = this._diffInFlight.get(dedupeKey);
    if (existingInFlight) return existingInFlight;

    const promise = this._computeGitDiff(resolvedCwd, normalizedMode, resolvedTargetBranch).finally(() => {
      if (this._diffInFlight.get(dedupeKey) === promise) {
        this._diffInFlight.delete(dedupeKey);
      }
    });
    this._diffInFlight.set(dedupeKey, promise);
    return promise;
  }

  async _computeGitDiff(resolvedCwd, normalizedMode, initialTargetBranch) {
    const gitEnv = { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };

    const emptyRes = {
      isGitRepo: false,
      cwd: resolvedCwd,
      branch: "",
      targetBranch: String(initialTargetBranch || ""),
      baseRef: "",
      mode: normalizedMode,
      summary: { files: 0, added: 0, removed: 0 },
      files: [],
    };

    // Single rev-parse combines work-tree check + repo toplevel (saves 1 git spawn)
    const repoCheck = await execProcess("git", ["rev-parse", "--is-inside-work-tree", "--show-toplevel"], {
      cwd: resolvedCwd,
      env: gitEnv,
    });
    const repoLines = String(repoCheck.stdout || "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (repoCheck.code !== 0 || repoLines[0] !== "true") {
      return emptyRes;
    }
    const repoRoot = repoLines[1] ? canonicalizePath(repoLines[1]) : resolvedCwd;

    // Parallelize independent git metadata + untracked-files probes
    const [symBranch, headCheck, untrackedRes] = await Promise.all([
      execProcess("git", ["symbolic-ref", "--short", "HEAD"], { cwd: resolvedCwd, env: gitEnv }),
      execProcess("git", ["rev-parse", "--verify", "--quiet", "HEAD"], { cwd: resolvedCwd, env: gitEnv }),
      execProcess("git", ["-c", "core.quotepath=false", "ls-files", "--others", "--exclude-standard", "-z"], {
        cwd: repoRoot,
        env: gitEnv,
      }),
    ]);

    let branch = symBranch.code === 0 ? symBranch.stdout.trim() : "";
    const hasHead = headCheck.code === 0;
    if (!branch && hasHead) {
      const headSha = headCheck.stdout.trim();
      branch = headSha ? `detached@${headSha.slice(0, 7)}` : "";
    }

    let resolvedTargetBranch = String(initialTargetBranch || "").trim();
    let baseRef = "";
    let diffText = "";

    if (normalizedMode === "branch") {
      // Resolve target ref candidates in parallel (1 RTT instead of up to 4 sequential spawns)
      const refCandidates = [];
      if (resolvedTargetBranch) {
        if (resolvedTargetBranch.startsWith("origin/")) {
          refCandidates.push(resolvedTargetBranch, resolvedTargetBranch.slice("origin/".length));
        } else {
          refCandidates.push(`origin/${resolvedTargetBranch}`, resolvedTargetBranch);
        }
      } else {
        refCandidates.push("origin/master", "origin/main", "master", "main");
      }

      const verifyResults = await Promise.all(
        refCandidates.map((ref) =>
          execProcess("git", ["rev-parse", "--verify", "--quiet", ref], {
            cwd: resolvedCwd,
            env: gitEnv,
          }),
        ),
      );
      let foundTargetRef = "";
      for (let i = 0; i < refCandidates.length; i++) {
        if (verifyResults[i].code === 0) {
          foundTargetRef = refCandidates[i];
          if (!resolvedTargetBranch) resolvedTargetBranch = foundTargetRef;
          break;
        }
      }

      if (foundTargetRef && hasHead) {
        const mb = await execProcess("git", ["merge-base", foundTargetRef, "HEAD"], {
          cwd: resolvedCwd,
          env: gitEnv,
        });
        baseRef = mb.code === 0 && mb.stdout.trim() ? mb.stdout.trim() : foundTargetRef;
        const diffRes = await execProcess(
          "git",
          ["-c", "core.quotepath=false", "diff", "--no-color", "--no-ext-diff", "-M", "--unified=3", baseRef],
          { cwd: resolvedCwd, env: gitEnv },
        );
        diffText = diffRes.stdout || "";
      } else if (hasHead) {
        baseRef = "HEAD";
        const diffRes = await execProcess(
          "git",
          ["-c", "core.quotepath=false", "diff", "--no-color", "--no-ext-diff", "-M", "--unified=3", "HEAD"],
          { cwd: resolvedCwd, env: gitEnv },
        );
        diffText = diffRes.stdout || "";
      }
    } else {
      // mode === "working"
      if (hasHead) {
        baseRef = "HEAD";
        const diffRes = await execProcess(
          "git",
          ["-c", "core.quotepath=false", "diff", "--no-color", "--no-ext-diff", "-M", "--unified=3", "HEAD"],
          { cwd: resolvedCwd, env: gitEnv },
        );
        diffText = diffRes.stdout || "";
      } else {
        // Unborn HEAD (no commits yet): diff against Git's empty tree so staged + unstaged combine without duplicates
        const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
        const diffRes = await execProcess(
          "git",
          ["-c", "core.quotepath=false", "diff", "--no-color", "--no-ext-diff", "-M", "--unified=3", EMPTY_TREE],
          { cwd: resolvedCwd, env: gitEnv },
        );
        diffText = diffRes.stdout || "";
      }
    }

    const files = parseUnifiedDiff(diffText, {
      maxLinesPerFile: MAX_DIFF_LINES_PER_FILE,
      maxFiles: MAX_DIFF_FILES,
    });
    const seenPaths = new Set(files.map((f) => f.path));

    // Include untracked files asynchronously with bounded concurrency so we never block the event loop
    if (untrackedRes.code === 0 && untrackedRes.stdout && files.length < MAX_DIFF_FILES) {
      const candidates = [];
      for (const relPath of untrackedRes.stdout.split("\0")) {
        if (!relPath || seenPaths.has(relPath)) continue;
        seenPaths.add(relPath);
        candidates.push(relPath);
        if (files.length + candidates.length >= MAX_DIFF_FILES) break;
      }
      const BATCH_CONCURRENCY = 8;
      for (let i = 0; i < candidates.length; i += BATCH_CONCURRENCY) {
        const batch = candidates.slice(i, i + BATCH_CONCURRENCY);
        const synthesizedList = await Promise.all(
          batch.map((relPath) =>
            synthesizeUntrackedFileDiffAsync(path.join(repoRoot, relPath), relPath, {
              maxLinesPerFile: MAX_DIFF_LINES_PER_FILE,
            }),
          ),
        );
        for (const synthesized of synthesizedList) {
          if (synthesized && files.length < MAX_DIFF_FILES) {
            files.push(synthesized);
          }
        }
      }
    }

    let totalAdded = 0;
    let totalRemoved = 0;
    for (const f of files) {
      totalAdded += Number(f.added || 0);
      totalRemoved += Number(f.removed || 0);
    }

    return {
      isGitRepo: true,
      cwd: resolvedCwd,
      branch,
      targetBranch: resolvedTargetBranch,
      baseRef,
      mode: normalizedMode,
      summary: {
        files: files.length,
        added: totalAdded,
        removed: totalRemoved,
      },
      files,
    };
  }

  // MARK: - Files (Tree, Search, Preview, Open in OS)

  listDirectory(chat, { cwd = "", relPath = "", showHidden = false, fallbackCwd = "" } = {}) {
    const resolvedCwd = this._resolveWorkspaceCwd(chat, cwd, fallbackCwd);
    const cleanRel = String(relPath || "").trim().replace(/^\/+/, "");
    const targetCandidate = cleanRel ? path.resolve(resolvedCwd, cleanRel) : resolvedCwd;
    const resolvedTarget = this.assertPathAllowed(chat, targetCandidate, fallbackCwd);

    if (!isPathInsideRoot(resolvedTarget, resolvedCwd)) {
      throw makeHttpError(`Directory escapes workspace root: ${relPath}`, 403);
    }

    let stat;
    try {
      stat = fs.statSync(resolvedTarget);
    } catch {
      throw makeHttpError(`Directory not found: ${resolvedTarget}`, 404);
    }
    if (!stat.isDirectory()) {
      throw makeHttpError(`Path is not a directory: ${resolvedTarget}`, 400);
    }

    const dirents = fs.readdirSync(resolvedTarget, { withFileTypes: true });
    const entries = [];

    for (const d of dirents) {
      const name = d.name;
      if (!showHidden) {
        if (DEFAULT_IGNORED_NAMES.has(name) || name.startsWith(".")) continue;
      }
      const entryPath = path.join(resolvedTarget, name);
      let st;
      try {
        st = fs.statSync(entryPath);
      } catch {
        try {
          st = fs.lstatSync(entryPath);
        } catch {
          continue;
        }
      }
      const isDir = st.isDirectory();
      const entryRel = path.relative(resolvedCwd, entryPath).split(path.sep).join("/");
      entries.push({
        name,
        relPath: entryRel,
        path: entryPath,
        type: isDir ? "dir" : "file",
        size: isDir ? 0 : Number(st.size || 0),
        mtimeMs: Number(st.mtimeMs || 0),
        ext: isDir ? "" : path.extname(name).toLowerCase(),
      });
    }

    entries.sort((a, b) => {
      if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
    });

    const normalizedRelPath = path.relative(resolvedCwd, resolvedTarget).split(path.sep).join("/");
    return {
      cwd: resolvedCwd,
      relPath: normalizedRelPath,
      entries,
    };
  }

  _storeFileIndexCache(cacheKey, record) {
    if (this._fileIndexCache.has(cacheKey)) {
      this._fileIndexCache.delete(cacheKey);
    } else if (this._fileIndexCache.size >= FILE_INDEX_CACHE_MAX) {
      const oldestKey = this._fileIndexCache.keys().next().value;
      if (oldestKey !== undefined) this._fileIndexCache.delete(oldestKey);
    }
    this._fileIndexCache.set(cacheKey, record);
  }

  _getValidCachedFileIndex(cacheKey, resolvedCwd) {
    const cached = this._fileIndexCache.get(cacheKey);
    if (!cached) return null;
    const now = Date.now();
    if (now - cached.builtAt >= FILE_INDEX_CACHE_TTL_MS) return null;
    const currentRootMtime = safeStatMtimeMs(resolvedCwd);
    if (currentRootMtime !== cached.rootMtimeMs) return null;
    return cached;
  }

  _buildFileIndexSync(resolvedCwd, showHidden) {
    const rootMtimeMs = safeStatMtimeMs(resolvedCwd);
    const files = [];
    const queue = [{ dir: resolvedCwd, relPrefix: "", depth: 0 }];
    let qHead = 0;

    while (qHead < queue.length && files.length < MAX_SEARCH_FILES) {
      const { dir, relPrefix, depth } = queue[qHead++];
      let dirents;
      try {
        dirents = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const d of dirents) {
        const name = d.name;
        if (SEARCH_ALWAYS_SKIP_DIRS.has(name)) continue;
        if (!showHidden) {
          if (DEFAULT_IGNORED_NAMES.has(name) || name.startsWith(".")) continue;
        }

        const fullPath = path.join(dir, name);
        let isDir = d.isDirectory();
        let size = null;
        if (d.isSymbolicLink()) {
          try {
            const real = fs.realpathSync(fullPath);
            if (!isPathInsideRoot(real, resolvedCwd)) continue;
            const st = fs.statSync(real);
            isDir = st.isDirectory();
            size = isDir ? 0 : Number(st.size || 0);
          } catch {
            continue;
          }
        }

        const relPath = relPrefix ? `${relPrefix}/${name}` : name;
        if (isDir) {
          if (depth + 1 <= MAX_SEARCH_DEPTH) {
            queue.push({ dir: fullPath, relPrefix: relPath, depth: depth + 1 });
          }
          continue;
        }

        if (!d.isFile() && !d.isSymbolicLink()) continue;
        if (files.length >= MAX_SEARCH_FILES) break;

        files.push({
          name,
          nameLower: name.toLowerCase(),
          relPath,
          relPathLower: relPath.toLowerCase(),
          path: fullPath,
          ext: path.extname(name).toLowerCase(),
          depth,
          size,
        });
      }
    }

    // Pre-sort by (depth, relPath) so empty-query search is O(maxResults)
    files.sort((a, b) => {
      if (a.depth !== b.depth) return a.depth - b.depth;
      return a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0;
    });

    return { builtAt: Date.now(), rootMtimeMs, files };
  }

  async _buildFileIndexAsync(resolvedCwd, showHidden) {
    let rootMtimeMs = -1;
    try {
      rootMtimeMs = Number((await fs.promises.stat(resolvedCwd)).mtimeMs || 0);
    } catch {
      rootMtimeMs = -1;
    }

    const files = [];
    let currentLevel = [{ dir: resolvedCwd, relPrefix: "", depth: 0 }];
    const DIR_CONCURRENCY = 12;

    while (currentLevel.length > 0 && files.length < MAX_SEARCH_FILES) {
      const nextLevel = [];
      for (let i = 0; i < currentLevel.length && files.length < MAX_SEARCH_FILES; i += DIR_CONCURRENCY) {
        const batch = currentLevel.slice(i, i + DIR_CONCURRENCY);
        const dirResults = await Promise.all(
          batch.map(async (item) => {
            try {
              const dirents = await fs.promises.readdir(item.dir, { withFileTypes: true });
              return { ...item, dirents };
            } catch {
              return { ...item, dirents: null };
            }
          }),
        );

        for (const { dir, relPrefix, depth, dirents } of dirResults) {
          if (!dirents || files.length >= MAX_SEARCH_FILES) continue;
          for (const d of dirents) {
            const name = d.name;
            if (SEARCH_ALWAYS_SKIP_DIRS.has(name)) continue;
            if (!showHidden) {
              if (DEFAULT_IGNORED_NAMES.has(name) || name.startsWith(".")) continue;
            }

            const fullPath = path.join(dir, name);
            let isDir = d.isDirectory();
            let size = null;
            if (d.isSymbolicLink()) {
              try {
                const real = await fs.promises.realpath(fullPath);
                if (!isPathInsideRoot(real, resolvedCwd)) continue;
                const st = await fs.promises.stat(real);
                isDir = st.isDirectory();
                size = isDir ? 0 : Number(st.size || 0);
              } catch {
                continue;
              }
            }

            const relPath = relPrefix ? `${relPrefix}/${name}` : name;
            if (isDir) {
              if (depth + 1 <= MAX_SEARCH_DEPTH) {
                nextLevel.push({ dir: fullPath, relPrefix: relPath, depth: depth + 1 });
              }
              continue;
            }

            if (!d.isFile() && !d.isSymbolicLink()) continue;
            if (files.length >= MAX_SEARCH_FILES) break;

            files.push({
              name,
              nameLower: name.toLowerCase(),
              relPath,
              relPathLower: relPath.toLowerCase(),
              path: fullPath,
              ext: path.extname(name).toLowerCase(),
              depth,
              size,
            });
          }
        }
      }
      currentLevel = nextLevel;
    }

    files.sort((a, b) => {
      if (a.depth !== b.depth) return a.depth - b.depth;
      return a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0;
    });

    return { builtAt: Date.now(), rootMtimeMs, files };
  }

  _queryFileIndex(indexRecord, qLower, maxResults) {
    const indexed = indexRecord.files;
    if (!qLower) {
      return indexed.slice(0, maxResults);
    }
    const matched = [];
    for (let i = 0; i < indexed.length; i++) {
      const entry = indexed[i];
      const score = scoreFileMatch(qLower, entry.nameLower, entry.relPathLower);
      if (score > 0) {
        matched.push({ entry, score });
      }
    }
    matched.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.entry.relPath.length !== b.entry.relPath.length) {
        return a.entry.relPath.length - b.entry.relPath.length;
      }
      return a.entry.relPath < b.entry.relPath ? -1 : a.entry.relPath > b.entry.relPath ? 1 : 0;
    });
    const out = [];
    const cap = Math.min(maxResults, matched.length);
    for (let i = 0; i < cap; i++) out.push(matched[i].entry);
    return out;
  }

  searchFiles(chat, { cwd = "", query = "", limit = 60, showHidden = false, fallbackCwd = "" } = {}) {
    const resolvedCwd = this._resolveWorkspaceCwd(chat, cwd, fallbackCwd);
    const q = String(query || "").trim();
    const qLower = q.toLowerCase();
    const maxResults = Math.max(1, Math.min(200, Number(limit) || 60));

    const cacheKey = `${resolvedCwd}\0${showHidden ? "1" : "0"}`;
    let indexRecord = this._getValidCachedFileIndex(cacheKey, resolvedCwd);
    if (!indexRecord) {
      indexRecord = this._buildFileIndexSync(resolvedCwd, showHidden);
      this._storeFileIndexCache(cacheKey, indexRecord);
    }

    const winners = this._queryFileIndex(indexRecord, qLower, maxResults);
    // Lazily stat only the winning top-K entries (and memoize size on the index entry)
    const files = winners.map((entry) => {
      if (entry.size === null) {
        try {
          entry.size = Number(fs.statSync(entry.path).size || 0);
        } catch {
          entry.size = 0;
        }
      }
      return {
        name: entry.name,
        relPath: entry.relPath,
        path: entry.path,
        size: entry.size,
        ext: entry.ext,
      };
    });

    return {
      cwd: resolvedCwd,
      query: q,
      files,
    };
  }

  async searchFilesAsync(chat, { cwd = "", query = "", limit = 60, showHidden = false, fallbackCwd = "" } = {}) {
    const resolvedCwd = this._resolveWorkspaceCwd(chat, cwd, fallbackCwd);
    const q = String(query || "").trim();
    const qLower = q.toLowerCase();
    const maxResults = Math.max(1, Math.min(200, Number(limit) || 60));

    const cacheKey = `${resolvedCwd}\0${showHidden ? "1" : "0"}`;
    let indexRecord = this._getValidCachedFileIndex(cacheKey, resolvedCwd);
    if (!indexRecord) {
      indexRecord = await this._buildFileIndexAsync(resolvedCwd, showHidden);
      this._storeFileIndexCache(cacheKey, indexRecord);
    }

    const winners = this._queryFileIndex(indexRecord, qLower, maxResults);
    const needStat = winners.filter((e) => e.size === null);
    if (needStat.length > 0) {
      await Promise.all(
        needStat.map(async (entry) => {
          try {
            entry.size = Number((await fs.promises.stat(entry.path)).size || 0);
          } catch {
            entry.size = 0;
          }
        }),
      );
    }

    return {
      cwd: resolvedCwd,
      query: q,
      files: winners.map((entry) => ({
        name: entry.name,
        relPath: entry.relPath,
        path: entry.path,
        size: entry.size,
        ext: entry.ext,
      })),
    };
  }

  readFilePreview(chat, { filePath = "", maxBytes = 512 * 1024, showHidden = false, fallbackCwd = "" } = {}) {
    let resolved = this.assertPathAllowed(chat, filePath, fallbackCwd);
    let stat;
    try { stat = fs.statSync(resolved); } catch {
      const fb = this.resolveArchivedFallbackPath(chat, resolved);
      if (fb) { resolved = fb; try { stat = fs.statSync(resolved); } catch {} }
      if (!stat) throw makeHttpError(`File not found: ${resolved}`, 404);
    }
    if (stat.isDirectory()) {
      const hidden = Boolean(showHidden);
      const tree = this.listDirectory(chat, { cwd: resolved, relPath: "", showHidden: hidden, fallbackCwd });
      return buildDirectoryPreviewPayload(resolved, stat, tree, hidden);
    }
    if (!stat.isFile()) {
      throw makeHttpError(`Path is not a regular file: ${resolved}`, 400);
    }

    const name = path.basename(resolved);
    const ext = path.extname(name).toLowerCase();
    const mimeType = guessMimeType(ext);
    const rawUrl = `/api/chats/${encodeURIComponent(chat.id)}/files/raw?path=${encodeURIComponent(resolved)}`;

    if (IMAGE_EXTS.has(ext)) {
      return {
        kind: "image",
        path: resolved,
        name,
        ext,
        mimeType,
        size: Number(stat.size || 0),
        mtimeMs: Number(stat.mtimeMs || 0),
        content: "",
        truncated: false,
        language: "",
        lineCount: 0,
        rawUrl,
      };
    }

    if (VIDEO_EXTS.has(ext)) {
      return {
        kind: "video",
        path: resolved,
        name,
        ext,
        mimeType,
        size: Number(stat.size || 0),
        mtimeMs: Number(stat.mtimeMs || 0),
        content: "",
        truncated: false,
        language: "",
        lineCount: 0,
        rawUrl,
      };
    }

    if (ext === ".pdf") {
      return {
        kind: "pdf",
        path: resolved,
        name,
        ext,
        mimeType: "application/pdf",
        size: Number(stat.size || 0),
        mtimeMs: Number(stat.mtimeMs || 0),
        content: "",
        truncated: false,
        language: "",
        lineCount: 0,
        rawUrl,
      };
    }

    const cap = Math.max(1024, Number(maxBytes) || 512 * 1024);
    const bytesToRead = Math.min(Number(stat.size || 0), cap);
    const buf = Buffer.alloc(bytesToRead);
    const fd = fs.openSync(resolved, "r");
    try {
      if (bytesToRead > 0) fs.readSync(fd, buf, 0, bytesToRead, 0);
    } finally {
      fs.closeSync(fd);
    }

    if (BINARY_EXTS.has(ext) || isBufferBinary(buf)) {
      return {
        kind: "binary",
        path: resolved,
        name,
        ext,
        mimeType,
        size: Number(stat.size || 0),
        mtimeMs: Number(stat.mtimeMs || 0),
        content: "",
        truncated: stat.size > cap,
        language: "",
        lineCount: 0,
        rawUrl,
      };
    }

    const content = buf.toString("utf8");
    const lineCount = content.length === 0 ? 0 : content.split(/\r?\n/).length;
    let kind = "code";
    if (ext === ".md" || ext === ".mdx" || ext === ".markdown") kind = "markdown";
    else if (ext === ".json" || ext === ".jsonl" || ext === ".jsonc") kind = "json";
    else if (ext === ".html" || ext === ".htm") kind = "html";

    return {
      kind,
      path: resolved,
      name,
      ext,
      mimeType,
      size: Number(stat.size || 0),
      mtimeMs: Number(stat.mtimeMs || 0),
      content,
      truncated: stat.size > cap,
      language: detectLanguage(ext, name),
      lineCount,
      rawUrl,
    };
  }

  async openInOs(chat, { filePath = "", reveal = false, fallbackCwd = "" } = {}) {
    let resolved = this.assertPathAllowed(chat, filePath, fallbackCwd);
    if (!fs.existsSync(resolved)) {
      const fb = this.resolveArchivedFallbackPath(chat, resolved);
      if (fb) resolved = fb;
      else throw makeHttpError(`Path does not exist: ${resolved}`, 404);
    }
    const bin = process.platform === "darwin" ? "open" : "xdg-open";
    const args = process.platform === "darwin" ? (reveal ? ["-R", resolved] : [resolved]) : [resolved];
    const res = await execProcess(bin, args, { timeoutMs: 10000 });
    if (res.code !== 0) throw makeHttpError(`Failed to open path in OS: ${res.stderr || `exit ${res.code}`}`, 500);
    return { opened: true, path: resolved, reveal: Boolean(reveal) };
  }

  // MARK: - Session Resource Extraction & Management

  _ensureChatResourcesArray(chat) {
    if (!Array.isArray(chat.resources)) {
      chat.resources = [];
    }
    return chat.resources;
  }

  _chatResourceDir(chatId) {
    const safeId = sanitizeChatId(chatId);
    const dir = path.join(this.resourcesBaseDir, safeId);
    if (!this._ensuredChatDirs.has(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      this._ensuredChatDirs.add(dir);
    }
    return dir;
  }

  _writeTestLogFile(chatId, keySeed, content) {
    if (!content) return "";
    try {
      const dir = this._chatResourceDir(chatId);
      const fileName = `test_${shortHash(keySeed, 12)}.log`;
      const absPath = path.join(dir, fileName);
      fs.writeFileSync(absPath, content, "utf8");
      return absPath;
    } catch (err) {
      this.logger?.warn?.(`[resource-manager] failed to write test log: ${err.message}`);
      return "";
    }
  }

  _buildResourceRecord(candidate, existing = null) {
    const now = Date.now();
    const kind = ["doc", "test", "browser", "evidence", "artifact"].includes(candidate.kind)
      ? candidate.kind
      : existing?.kind || "artifact";

    const record = {
      id: existing?.id || candidate.id || this._nextId("res"),
      dedupeKey: candidate.dedupeKey || existing?.dedupeKey || "",
      kind,
      subtype: candidate.subtype ?? existing?.subtype ?? "",
      title: String(candidate.title || existing?.title || "未命名资源").trim(),
      path: String(candidate.path ?? existing?.path ?? "").trim(),
      url: String(candidate.url ?? existing?.url ?? "").trim(),
      rawUrl: String(candidate.rawUrl ?? existing?.rawUrl ?? "").trim(),
      mimeType: String(candidate.mimeType ?? existing?.mimeType ?? "").trim(),
      summary: String(candidate.summary ?? existing?.summary ?? "").trim(),
      status: String(candidate.status || existing?.status || "info").trim(),
      command: String(candidate.command ?? existing?.command ?? "").trim(),
      cwd: String(candidate.cwd ?? existing?.cwd ?? "").trim(),
      exitCode: candidate.exitCode !== undefined ? candidate.exitCode : (existing?.exitCode ?? null),
      durationMs: candidate.durationMs !== undefined ? Number(candidate.durationMs || 0) : Number(existing?.durationMs || 0),
      testStats: candidate.testStats !== undefined ? candidate.testStats : (existing?.testStats ?? null),
      logPreview: candidate.logPreview !== undefined ? String(candidate.logPreview) : String(existing?.logPreview || ""),
      logFile: String(candidate.logFile ?? existing?.logFile ?? "").trim(),
      previewServerId: String(candidate.previewServerId ?? existing?.previewServerId ?? "").trim(),
      linkedTestId: String(
        candidate.linkedTestId !== undefined && candidate.linkedTestId !== ""
          ? candidate.linkedTestId
          : (existing?.linkedTestId ?? ""),
      ).trim(),
      source: String(candidate.source || existing?.source || "auto").trim(),
      memberId: String(candidate.memberId ?? existing?.memberId ?? "").trim(),
      memberLabel: String(candidate.memberLabel ?? existing?.memberLabel ?? "").trim(),
      pinned: candidate.pinned !== undefined ? Boolean(candidate.pinned) : Boolean(existing?.pinned),
      hidden: candidate.hidden !== undefined ? Boolean(candidate.hidden) : Boolean(existing?.hidden),
      manual: candidate.manual !== undefined ? Boolean(candidate.manual) : Boolean(existing?.manual),
      tier: "secondary",
      meta: { ...(existing?.meta || {}), ...(candidate.meta || {}) },
      createdAt: Number(existing?.createdAt || candidate.createdAt || now),
      updatedAt: Number(candidate.updatedAt || existing?.updatedAt || now),
    };
    const explicitTier = candidate.tier === "primary" || candidate.tier === "secondary" ? candidate.tier : "";
    record.tier =
      record.pinned || record.manual || record.source === "manual" || record.source === "agent"
        ? "primary"
        : explicitTier || classifyResourceTier(record);
    return record;
  }

  _sortResourcesInPlace(list) {
    list.sort((a, b) => {
      if (Boolean(b.pinned) !== Boolean(a.pinned)) return b.pinned ? 1 : -1;
      const aPri = (a.tier || classifyResourceTier(a)) === "primary" ? 1 : 0;
      const bPri = (b.tier || classifyResourceTier(b)) === "primary" ? 1 : 0;
      if (bPri !== aPri) return bPri - aPri;
      return Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
    });
  }

  _extractMessageResources(chatId, msg, memberCwd, memoCanonical, makeRawFileUrl, primaryCwd = memberCwd) {
    const sig = computeMessageExtractSig(msg, memberCwd);
    const cached = this._msgExtractCache.get(msg);
    if (cached && cached.sig === sig && cached.chatId === chatId && cached.primaryCwd === primaryCwd) {
      return cached.entries;
    }

    const entries = [];
    const msgTs = Number(msg.ts || Date.now());
    const memberId = String(msg.sender?.memberId || "");
    const memberLabel = String(msg.sender?.label || "");

    // 1a. WorkLog entries
    for (const w of Array.isArray(msg.workLog) ? msg.workLog : []) {
      if (!w || w.kind !== "tool") continue;
      const toolName = String(w.toolName || "");
      const paramsObj = tryParseJsonObject(w.paramsPreview);

      // File creation / editing -> doc or evidence
      if (
        toolName === "write_file" ||
        toolName === "write_to_file" ||
        toolName === "edit_file" ||
        toolName === "replace_file_content" ||
        toolName === "multi_replace_file_content"
      ) {
        const rawP = String(
          w.rawPath || paramsObj?.Path || paramsObj?.TargetFile || paramsObj?.AbsolutePath || "",
        ).trim();
        if (rawP) {
          const expandedP = expandHomePath(rawP);
          const absP = path.isAbsolute(expandedP)
            ? expandedP
            : memberCwd
              ? path.resolve(memberCwd, expandedP)
              : path.resolve(expandedP);
          const canonical = memoCanonical(absP);
          const kind = detectResourceKindFromPath(canonical);
          const ext = path.extname(canonical).toLowerCase();
          if ((kind === "doc" || kind === "evidence") && isNoisyAutoFilePath(canonical, { baseDir: memberCwd, kind })) {
            continue;
          }
          if (kind === "doc") {
            const diffSummary = w.diffStats
              ? `${w.verb || "Edited"} (+${w.diffStats.added || 0}/-${w.diffStats.removed || 0})`
              : `${w.verb || "Edited"} ${path.basename(canonical)}`;
            entries.push({
              _dynamicMdTitle: ext === ".md" || ext === ".mdx",
              candidate: {
                dedupeKey: `doc:path:${canonical}`,
                kind: "doc",
                subtype: ext === ".pdf" ? "pdf" : "markdown",
                title: path.basename(canonical),
                path: canonical,
                rawUrl: makeRawFileUrl(canonical),
                mimeType: guessMimeType(ext),
                summary: diffSummary,
                status: "info",
                source: "auto",
                tier: "primary",
                memberId,
                memberLabel,
                createdAt: msgTs,
                updatedAt: msgTs,
              },
            });
          } else if (kind === "evidence") {
            const rawUrl = makeRawFileUrl(canonical);
            entries.push({
              candidate: {
                dedupeKey: `evidence:path:${canonical}`,
                kind: "evidence",
                subtype: VIDEO_EXTS.has(ext) ? "video" : "image",
                title: path.basename(canonical),
                path: canonical,
                url: rawUrl,
                rawUrl,
                mimeType: guessMimeType(ext),
                summary: `${w.verb || "Created"} by ${memberLabel || "Agent"}`,
                status: "info",
                source: "auto",
                tier: "primary",
                memberId,
                memberLabel,
                createdAt: msgTs,
                updatedAt: msgTs,
              },
            });
          }
        }
      }

      // run_command -> test results & valuable preview URLs
      if (toolName === "run_command") {
        const cmd = String(w.rawCommand || paramsObj?.CommandLine || w.target || "").trim();
        const rawOut = String(w.fullOutput || w.outputPreview || "");
        const cleanOut = stripAnsi(rawOut).trim();

        const testMatch = cmd ? matchTestOrCheckCommand(cmd) : null;
        if (testMatch) {
          const normCmd = normalizeCommandKey(cmd);
          const dedupeKey = `test:cmd:${shortHash(`${memberCwd}::${normCmd}`, 14)}`;
          const exitCode = w.exitCode !== undefined ? w.exitCode : null;
          const stats = parseTestOutput(cleanOut, { exitCode, command: cmd });
          const status =
            w.state === "running"
              ? "running"
              : w.state === "error" || (exitCode !== null && exitCode !== 0)
                ? "failed"
                : stats.status === "failed"
                  ? "failed"
                  : "passed";
          const logPreview = clipTextPreserveEnds(cleanOut, MAX_LOG_PREVIEW_CHARS);
          const title = formatAutoTestTitle(cmd, stats, testMatch);

          entries.push({
            _needsTestLogFile: Boolean(cleanOut),
            _cleanOut: cleanOut,
            candidate: {
              dedupeKey,
              kind: "test",
              subtype: stats.runner || "command",
              title,
              command: normCmd,
              cwd: memberCwd,
              exitCode,
              durationMs: Number(w.durationMs || stats.durationMs || 0),
              testStats: stats,
              summary: stats.summary,
              status,
              logPreview,
              logFile: "",
              source: "auto",
              tier: "secondary",
              memberId,
              memberLabel,
              createdAt: msgTs,
              updatedAt: msgTs,
            },
          });
        }

        // Detect valuable preview URLs printed by run_command (skip test/probe/API/health/workbench noise)
        if (cleanOut) {
          for (const { url, line } of extractUrlsWithContext(cleanOut)) {
            if (!isLocalOrPreviewUrl(url)) continue;
            if (isNoisyAutoUrl(url, { contextLine: line, command: cmd, fromCommandOutput: true })) continue;
            const normalizedUrl = url.replace("://0.0.0.0:", "://127.0.0.1:").replace("://[::1]:", "://127.0.0.1:");
            const isPreview = isPreviewDomainUrl(normalizedUrl);
            entries.push({
              candidate: {
                dedupeKey: `browser:url:${normalizedUrl}`,
                kind: "browser",
                subtype: isPreview ? "preview_url" : "local_url",
                title: normalizedUrl.replace(/^https?:\/\//i, ""),
                url: normalizedUrl,
                summary: `来自命令输出 (${memberLabel || "Agent"})`,
                status: "info",
                source: "auto",
                tier: isPreview ? "primary" : "secondary",
                memberId,
                memberLabel,
                createdAt: msgTs,
                updatedAt: msgTs,
              },
            });
          }
        }
      }
    }

    // 1b. URLs mentioned in message text
    if (msg.text) {
      for (const { url, line } of extractUrlsWithContext(msg.text)) {
        if (isLocalOrPreviewUrl(url)) {
          if (isNoisyAutoUrl(url, { contextLine: line, fromCommandOutput: false })) continue;
          const normalizedUrl = url.replace("://0.0.0.0:", "://127.0.0.1:").replace("://[::1]:", "://127.0.0.1:");
          const isPreview = isPreviewDomainUrl(normalizedUrl);
          entries.push({
            candidate: {
              dedupeKey: `browser:url:${normalizedUrl}`,
              kind: "browser",
              subtype: isPreview ? "preview_url" : "local_url",
              title: normalizedUrl.replace(/^https?:\/\//i, ""),
              url: normalizedUrl,
              summary: `对话提及 (${memberLabel || "消息"})`,
              status: "info",
              source: "auto",
              tier: isPreview ? "primary" : "secondary",
              memberId,
              memberLabel,
              createdAt: msgTs,
              updatedAt: msgTs,
            },
          });
        } else if (DOC_URL_PATTERNS.some((re) => re.test(url))) {
          if (isNoisyAutoUrl(url, { contextLine: line, fromCommandOutput: false })) continue;
          let hostTitle = url;
          try {
            const u = new URL(url);
            const seg = u.pathname.split("/").filter(Boolean).pop() || u.host;
            hostTitle = `${u.host}/${decodeURIComponent(seg)}`.slice(0, 90);
          } catch {
            // Keep raw URL
          }
          entries.push({
            candidate: {
              dedupeKey: `doc:url:${url}`,
              kind: "doc",
              subtype: "external_doc",
              title: hostTitle,
              url,
              summary: `文档链接 (${memberLabel || "消息"})`,
              status: "info",
              source: "auto",
              tier: "primary",
              memberId,
              memberLabel,
              createdAt: msgTs,
              updatedAt: msgTs,
            },
          });
        } else if (/\/(?:-\/)?merge_requests(?:\/|\?|$)|\/pull\/\d+/i.test(url)) {
          const mrIdM =
            url.match(/mrId=(\d+)/i) ||
            url.match(/merge_requests\/(\d+)/i) ||
            url.match(/\/pull\/(\d+)/i);
          const isPr = /\/pull\/\d+/i.test(url);
          const repoIdM = url.match(/repoId=(\d+)/i);
          const mrKey = mrIdM ? `artifact:mr:${repoIdM ? repoIdM[1] : ""}:${mrIdM[1]}` : `artifact:url:${url}`;
          entries.push({
            candidate: {
              dedupeKey: mrKey,
              kind: "artifact",
              subtype: "mr",
              title: mrIdM ? (isPr ? `PR #${mrIdM[1]}` : `MR !${mrIdM[1]}`) : "Merge Request",
              url,
              summary: "对话提及的变更请求链接",
              status: "info",
              source: "auto",
              tier: "primary",
              memberId,
              memberLabel,
              createdAt: msgTs,
              updatedAt: msgTs,
            },
          });
        }
      }
    }

    // 1c. Chat message attachments (images / videos / element screenshots)
    for (const att of Array.isArray(msg.attachments) ? msg.attachments : []) {
      if (!att || typeof att !== "object") continue;
      const attPath = String(att.screenshotPath || att.path || "").trim();
      const attUrl = String(att.screenshotUrl || att.url || "").trim();
      const ext = path.extname(attPath || att.name || "").toLowerCase();
      const isEvidenceAtt =
        att.kind === "image" ||
        (att.kind === "element" && (attPath || attUrl)) ||
        EVIDENCE_IMAGE_EXTS.has(ext) ||
        VIDEO_EXTS.has(ext);
      if (!isEvidenceAtt) continue;
      const canonical = attPath ? memoCanonical(attPath) : "";
      const dedupeKey = canonical ? `evidence:path:${canonical}` : `evidence:att:${att.id || attUrl}`;
      const serveUrl = attUrl || (canonical ? makeRawFileUrl(canonical) : "");
      entries.push({
        candidate: {
          dedupeKey,
          kind: "evidence",
          subtype: VIDEO_EXTS.has(ext) ? "video" : "image",
          title: att.name || (canonical ? path.basename(canonical) : "附件佐证"),
          path: canonical,
          url: serveUrl,
          rawUrl: serveUrl,
          mimeType: att.mimeType || guessMimeType(ext || ".png"),
          summary: att.userNote ? `元素标注: ${att.userNote}` : `附件 (${memberLabel || "我"})`,
          status: "info",
          source: "auto",
          memberId,
          memberLabel,
          createdAt: msgTs,
          updatedAt: msgTs,
        },
      });
    }

    // 1d. Explicit file:// links and local image resources (message text/workLog)
    if (msg.kind !== "system" && msg.sender?.role !== "system") {
      entries.push(...extractExplicitFileLinkResources({ msg, chatId, memberCwd, primaryCwd, memberId, memberLabel, msgTs, memoCanonical, makeRawFileUrl }));
    }

    this._msgExtractCache.set(msg, { sig, chatId, primaryCwd, entries });
    return entries;
  }

  _computeChatMembersSig(chat, members) {
    let hasMr = false;
    const parts = new Array(members.length);
    for (let i = 0; i < members.length; i++) {
      const m = members[i];
      if (!m || typeof m !== "object") {
        parts[i] = "";
        continue;
      }
      const isMr = m.role === "mr_review" && Boolean(m.mr);
      if (isMr) hasMr = true;
      parts[i] = `${m.id || ""}|${m.role || ""}|${m.label || ""}|${m.cwd || ""}|${m.worktreePath || ""}|${m.conversationId || ""}|${m.status || ""}|${isMr ? `${m.mr.repoId || ""}:${m.mr.mrId || ""}:${m.mr.title || ""}:${m.mr.sourceBranch || ""}:${m.mr.targetBranch || ""}:${m.mr.mrUrl || ""}` : ""}`;
    }
    return `${hasMr ? Number(chat.updatedAt || 0) : 0}#${parts.join(";;")}`;
  }

  _computeChatServersSig(chatId) {
    const parts = [];
    for (const rec of this._servers.values()) {
      if (rec.chatId !== chatId) continue;
      parts.push(
        `${rec.id}|${rec.status}|${rec.mode}|${rec.port}|${rec.url}|${rec.localUrl}|${rec.portlessActive ? 1 : 0}|${rec.startedAt}|${rec.stoppedAt}`,
      );
    }
    return parts.join(";;");
  }

  syncChatResources(chat, { fallbackCwd = "" } = {}) {
    if (!chat || typeof chat !== "object") return { changed: false, resources: [] };
    const existingList = this._ensureChatResourcesArray(chat);
    const dismissed = this._dismissedKeys.get(chat.id) || new Set();
    const timeline = Array.isArray(chat.timeline) ? chat.timeline : [];
    const members = Array.isArray(chat.members) ? chat.members : [];
    const chatMutVer = this._chatMutationVer.get(chat.id) || 0;
    const membersSig = this._computeChatMembersSig(chat, members);
    const serversSig = this._computeChatServersSig(chat.id);
    const defaultCwdStr = String(chat.defaultCwd || "");
    const wtPathStr = String(chat.worktree?.worktreePath || "");

    // Fast path: if timeline, members, servers, watched brain/doc mtimes, and resources are untouched, skip full sync
    const snap = this._syncSnapshotCache.get(chat);
    if (
      snap &&
      snap.chatId === chat.id &&
      snap.fallbackCwd === fallbackCwd &&
      snap.defaultCwd === defaultCwdStr &&
      snap.wtPath === wtPathStr &&
      snap.chatMutVer === chatMutVer &&
      snap.dismissedSize === dismissed.size &&
      snap.membersSig === membersSig &&
      snap.serversSig === serversSig &&
      snap.resourcesLen === existingList.length &&
      snap.timelineLen === timeline.length
    ) {
      let unchanged = true;
      for (let i = 0; i < existingList.length; i++) {
        if (existingList[i] !== snap.resourceRefs[i]) {
          unchanged = false;
          break;
        }
      }
      if (unchanged) {
        for (let i = 0; i < timeline.length; i++) {
          const msg = timeline[i];
          if (msg !== snap.timelineRefs[i]) {
            unchanged = false;
            break;
          }
          if (msg && typeof msg === "object") {
            const sig = computeMessageExtractSig(msg, snap.timelineCwds[i]);
            if (sig !== snap.timelineSigs[i]) {
              unchanged = false;
              break;
            }
          }
        }
      }
      if (unchanged) {
        for (let i = 0; i < snap.watchedPaths.length; i++) {
          const wp = snap.watchedPaths[i];
          if (safeStatMtimeMs(wp.path) !== wp.mtimeMs) {
            unchanged = false;
            break;
          }
        }
      }
      if (unchanged) {
        return { changed: false, resources: chat.resources };
      }
    }

    const beforeList = existingList.slice();

    const canonMap = new Map();
    const memoCanonical = (p) => {
      if (!p) return "";
      let res = canonMap.get(p);
      if (res === undefined) {
        res = canonicalizePath(p);
        canonMap.set(p, res);
      }
      return res;
    };

    const memberMap = new Map();
    for (const m of members) {
      if (m?.id) memberMap.set(m.id, m);
    }

    const workspaces = this.getChatWorkspaces(chat, fallbackCwd);
    const primaryCwd = workspaces[0]?.path || (fallbackCwd ? memoCanonical(fallbackCwd) : "");

    const byKey = new Map();
    const orderKeys = [];
    for (const item of existingList) {
      if (!item || typeof item !== "object") continue;
      // Prune legacy low-value auto-captured noise resources on sync while keeping pinned/manual/agent/preview/MR/evidence/deliverable docs
      if (isNoisyAutoResource(item, { primaryCwd })) continue;
      const key =
        item.dedupeKey ||
        `${item.kind || "artifact"}:${item.path || item.url || item.command || item.id}`;
      const patchItem = { ...item, dedupeKey: key };
      if (
        patchItem.source === "auto" &&
        !patchItem.manual &&
        patchItem.kind === "test" &&
        patchItem.command &&
        (patchItem.title === patchItem.command ||
          patchItem.title === normalizeCommandKey(patchItem.command) ||
          patchItem.title.startsWith("cd ") ||
          patchItem.title.includes("&&") ||
          patchItem.title.endsWith("..."))
      ) {
        patchItem.title = formatAutoTestTitle(patchItem.command, patchItem.testStats);
      }
      if (patchItem.source === "auto" && patchItem.kind === "browser" && isPreviewDomainUrl(patchItem.url)) {
        patchItem.subtype = "preview_url";
      }
      if (shouldNormalizePersistedDirectory(patchItem, expandHomePath)) {
        applyDirectoryNormalization(patchItem);
      }
      const normalized = this._buildResourceRecord(patchItem, item);
      if (!byKey.has(key)) orderKeys.push(key);
      byKey.set(key, normalized);
    }

    const memberCwdCache = new Map();
    const resolveMemberCwd = (memberId) => {
      if (!memberId) return primaryCwd;
      let res = memberCwdCache.get(memberId);
      if (res !== undefined) return res;
      const m = memberMap.get(memberId);
      const raw = String(m?.worktreePath || m?.cwd || "").trim();
      res = raw ? memoCanonical(raw) : primaryCwd;
      memberCwdCache.set(memberId, res);
      return res;
    };

    const upsertExtracted = (candidate) => {
      if (!candidate || !candidate.dedupeKey) return;
      if (dismissed.has(candidate.dedupeKey)) return;
      const existing = byKey.get(candidate.dedupeKey) || null;
      if (existing) {
        // Respect newer manual rerun for test resources
        if (
          existing.kind === "test" &&
          Number(existing.meta?.manualRerunAt || 0) > Number(candidate.updatedAt || 0)
        ) {
          return;
        }
        // Respect user-edited manual entries and preserve original creator on subsequent explicit file-link references
        const preserveCreator = Boolean(candidate.meta?.explicitFileLink && (existing.memberLabel || existing.memberId));
        const keepArch = Boolean(existing.meta?.archivedPath);
        const archPatch = keepArch ? { path: existing.meta.archivedPath, rawUrl: existing.rawUrl, url: existing.url && (!candidate.url || /^\/api\/chats\/[^/?#]+\/files\/raw(?:[?#]|$)/.test(String(candidate.url).trim())) ? existing.url : candidate.url, meta: { ...(existing.meta || {}), ...(candidate.meta || {}), originalPath: existing.meta.originalPath || candidate.path || existing.path, archivedPath: existing.meta.archivedPath } } : {};
        const merged = this._buildResourceRecord(
          {
            ...candidate,
            ...archPatch,
            title: existing.manual ? existing.title : candidate.title,
            summary: (preserveCreator || existing.manual) && existing.summary ? existing.summary : candidate.summary,
            memberId: preserveCreator ? existing.memberId : candidate.memberId || existing.memberId,
            memberLabel: preserveCreator
              ? existing.memberLabel || (candidate.memberId && candidate.memberId === existing.memberId ? candidate.memberLabel : "")
              : candidate.memberLabel || existing.memberLabel,
            pinned: existing.pinned,
            hidden: existing.hidden,
            manual: existing.manual,
            linkedTestId: existing.linkedTestId || candidate.linkedTestId || "",
            source: existing.manual ? existing.source : candidate.source || existing.source,
            updatedAt: Math.max(Number(existing.updatedAt || 0), Number(candidate.updatedAt || 0)),
          },
          existing,
        );
        byKey.set(candidate.dedupeKey, merged);
      } else {
        orderKeys.push(candidate.dedupeKey);
        byKey.set(candidate.dedupeKey, this._buildResourceRecord(candidate, null));
      }
    };

    const makeRawFileUrl = (resolvedPath) =>
      `/api/chats/${encodeURIComponent(chat.id)}/files/raw?path=${encodeURIComponent(resolvedPath)}`;

    const watchedPathMap = new Map(); // path -> mtimeMs
    const watchPath = (p, knownMtime = null) => {
      if (!p || watchedPathMap.has(p)) return;
      watchedPathMap.set(p, knownMtime !== null ? knownMtime : safeStatMtimeMs(p));
    };

    // 1. Scan timeline messages (workLog, text URLs, attachments) via per-message WeakMap cache
    const timelineRefs = new Array(timeline.length);
    const timelineCwds = new Array(timeline.length);
    const timelineSigs = new Array(timeline.length);

    for (let i = 0; i < timeline.length; i++) {
      const msg = timeline[i];
      timelineRefs[i] = msg;
      if (!msg || typeof msg !== "object") {
        timelineCwds[i] = "";
        timelineSigs[i] = "";
        continue;
      }
      const memberId = String(msg.sender?.memberId || "");
      const memberCwd = resolveMemberCwd(memberId);
      timelineCwds[i] = memberCwd;
      timelineSigs[i] = computeMessageExtractSig(msg, memberCwd);

      const extracted = this._extractMessageResources(chat.id, msg, memberCwd, memoCanonical, makeRawFileUrl, primaryCwd);
      for (let j = 0; j < extracted.length; j++) {
        const item = extracted[j];
        if (item._dynamicMdTitle) {
          const docPath = item.candidate.path;
          const mtime = safeStatMtimeMs(docPath);
          watchPath(docPath, mtime);
          const mdTitle = mtime >= 0 ? extractMarkdownTitle(docPath) : "";
          upsertExtracted(mdTitle ? { ...item.candidate, title: mdTitle } : item.candidate);
        } else if (item._needsTestLogFile) {
          const cand = item.candidate;
          const existingTest = byKey.get(cand.dedupeKey);
          const skipRewrite =
            existingTest &&
            existingTest.logFile &&
            existingTest.logPreview === cand.logPreview &&
            fs.existsSync(existingTest.logFile);
          const logFile = skipRewrite
            ? existingTest.logFile
            : this._writeTestLogFile(chat.id, cand.dedupeKey, item._cleanOut);
          upsertExtracted({ ...cand, logFile });
        } else {
          upsertExtracted(item.candidate);
        }
      }
    }

    // 2. Scan Antigravity brain/<member.conversationId> directories (skip .system_generated)
    for (const m of members) {
      const cid = String(m?.conversationId || "").trim();
      if (!isValidConversationId(cid)) continue;
      for (const baseDir of this.brainDirs) {
        const brainConvDir = path.join(baseDir, cid);
        const dirMtime = safeStatMtimeMs(brainConvDir);
        watchPath(brainConvDir, dirMtime);
        if (dirMtime < 0) continue;
        this._scanBrainDir(
          brainConvDir,
          (filePath, stat) => {
            const baseName = path.basename(filePath);
            // Skip Antigravity backup/metadata files like *.resolved.0 or *.metadata.json
            if (/\.resolved(?:\.\d+)?$/i.test(baseName) || /\.metadata\.json$/i.test(baseName)) return;
            const ext = path.extname(baseName).toLowerCase();
            const canonical = memoCanonical(filePath);
            const mtime = Number(stat.mtimeMs || Date.now());
            if (ext === ".md" || ext === ".mdx") {
              if (isNoisyAutoFilePath(canonical, { baseDir: brainConvDir, kind: "doc", isBrain: true })) return;
              watchPath(canonical, mtime);
              const heading = extractMarkdownTitle(canonical, stat);
              upsertExtracted({
                dedupeKey: `doc:path:${canonical}`,
                kind: "doc",
                subtype: "brain_doc",
                title: heading || baseName,
                path: canonical,
                rawUrl: makeRawFileUrl(canonical),
                mimeType: guessMimeType(ext),
                summary: `产物文档 (${m.label || m.role || "Agent"})`,
                status: "info",
                source: "auto",
                tier: "primary",
                memberId: m.id || "",
                memberLabel: m.label || "",
                createdAt: Number(stat.birthtimeMs || mtime),
                updatedAt: mtime,
              });
            } else if (EVIDENCE_IMAGE_EXTS.has(ext) || VIDEO_EXTS.has(ext)) {
              if (isNoisyAutoFilePath(canonical, { baseDir: brainConvDir, kind: "evidence", isBrain: true })) return;
              const rawUrl = makeRawFileUrl(canonical);
              upsertExtracted({
                dedupeKey: `evidence:path:${canonical}`,
                kind: "evidence",
                subtype: VIDEO_EXTS.has(ext) ? "video" : "image",
                title: baseName,
                path: canonical,
                url: rawUrl,
                rawUrl,
                mimeType: guessMimeType(ext),
                summary: `产物佐证 (${m.label || m.role || "Agent"})`,
                status: "info",
                source: "auto",
                tier: "primary",
                memberId: m.id || "",
                memberLabel: m.label || "",
                createdAt: Number(stat.birthtimeMs || mtime),
                updatedAt: mtime,
              });
            }
          },
          (subdirPath) => watchPath(subdirPath),
        );
      }
    }

    // 3. Bound mr_review member MRs -> artifact
    for (const m of members) {
      if (m?.role !== "mr_review" || !m?.mr) continue;
      const mr = m.mr;
      const mrId = String(mr.mrId || "").trim();
      if (!mrId) continue;
      const dedupeKey = `artifact:mr:${String(mr.repoId || "")}:${mrId}`;
      const title = `${mr.repoName ? `${mr.repoName} ` : ""}!${mrId}${mr.title ? ` · ${mr.title}` : ""}`;
      const branchSummary =
        mr.sourceBranch && mr.targetBranch ? `${mr.sourceBranch} → ${mr.targetBranch}` : "";
      const status = m.status === "merged" ? "passed" : m.status === "error" ? "failed" : "info";
      upsertExtracted({
        dedupeKey,
        kind: "artifact",
        subtype: "mr",
        title,
        url: String(mr.mrUrl || "").trim(),
        summary: [branchSummary, m.status || ""].filter(Boolean).join(" · "),
        status,
        source: "auto",
        memberId: m.id || "",
        memberLabel: m.label || "MR评审",
        meta: {
          repoId: String(mr.repoId || ""),
          mrId,
          repoName: String(mr.repoName || ""),
          sourceBranch: String(mr.sourceBranch || ""),
          targetBranch: String(mr.targetBranch || ""),
        },
        createdAt: Number(m.createdAt || Date.now()),
        updatedAt: Number(chat.updatedAt || Date.now()),
      });
    }

    // 4. Sync active/known isolated preview servers -> browser resources
    for (const srv of this.listPreviewServers(chat.id)) {
      const serverSummary =
        srv.mode === "bind-port"
          ? `端口绑定 ${srv.url} → ${srv.localUrl}`
          : srv.mode === "static"
            ? `静态预览 (${srv.url}${srv.portlessActive ? ` → ${srv.localUrl}` : ""})`
            : `${srv.command} (${srv.url}${srv.portlessActive ? ` → ${srv.localUrl}` : ""})`;
      upsertExtracted({
        dedupeKey: `browser:server:${srv.id}`,
        kind: "browser",
        subtype: "preview_server",
        title: srv.label || srv.domain || srv.url,
        url: srv.url,
        cwd: srv.cwd,
        command: srv.command,
        previewServerId: srv.id,
        status: srv.status,
        summary: serverSummary,
        source: "preview_server",
        tier: srv.status === "running" || srv.status === "starting" ? "primary" : "secondary",
        meta: {
          mode: srv.mode,
          port: srv.port,
          domain: srv.domain || "",
          localUrl: srv.localUrl || "",
          portlessAlias: srv.portlessAlias || "",
          portlessActive: Boolean(srv.portlessActive),
          proxyUrl: srv.proxyUrl,
        },
        createdAt: srv.startedAt,
        updatedAt: srv.stoppedAt || srv.startedAt,
      });
    }

    const nextList = [...byKey.values()];
    const archiveCtx = this._archiveCtx();
    let archiveChanged = false;
    for (const r of nextList) {
      if (archiveVolatileResourceRecord(r, chat, archiveCtx).copied) archiveChanged = true;
      if (r.meta?.originalPath) watchPath(r.meta.originalPath);
      enrichRecordQrMeta(r, chat.id);
    }
    this._sortResourcesInPlace(nextList);

    // Mutate chat.resources in-place
    chat.resources.splice(0, chat.resources.length, ...nextList);
    const changed = archiveChanged || !shallowEqualJsonValue(beforeList, nextList);

    const watchedPaths = [];
    for (const [p, mtimeMs] of watchedPathMap.entries()) {
      watchedPaths.push({ path: p, mtimeMs });
    }
    this._syncSnapshotCache.set(chat, {
      chatId: chat.id,
      fallbackCwd,
      defaultCwd: defaultCwdStr,
      wtPath: wtPathStr,
      chatMutVer,
      dismissedSize: dismissed.size,
      membersSig,
      serversSig,
      resourcesLen: chat.resources.length,
      resourceRefs: chat.resources.slice(),
      timelineLen: timeline.length,
      timelineRefs,
      timelineCwds,
      timelineSigs,
      watchedPaths,
    });

    return {
      changed,
      resources: chat.resources,
    };
  }

  _scanBrainDir(rootDir, visitor, onSubdir = null) {
    let seen = 0;
    const walk = (dir, depth) => {
      if (depth > 3 || seen >= 100) return;
      if (depth > 0 && onSubdir) onSubdir(dir);
      let dirents;
      try {
        dirents = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const d of dirents) {
        if (seen >= 100) return;
        const lowerName = d.name.toLowerCase();
        if (
          d.name === ".system_generated" ||
          d.name.startsWith(".") ||
          lowerName === "scratch" ||
          lowerName === "node_modules" ||
          lowerName === "tmp" ||
          lowerName === "temp"
        ) {
          continue;
        }
        const full = path.join(dir, d.name);
        if (d.isDirectory()) {
          walk(full, depth + 1);
        } else if (d.isFile()) {
          seen++;
          try {
            const st = fs.statSync(full);
            visitor(full, st);
          } catch {
            // Ignore unreadable file
          }
        }
      }
    };
    walk(rootDir, 0);
  }

  registerExplicitResource(chat, input = {}, { source = "agent", memberId = "", memberLabel = "", fallbackCwd = "" } = {}) {
    if (!chat || typeof chat !== "object") {
      throw makeHttpError("Invalid chat", 400);
    }
    const list = this._ensureChatResourcesArray(chat);
    const workspaces = this.getChatWorkspaces(chat, fallbackCwd);
    const primaryCwd = workspaces[0]?.path || (fallbackCwd ? canonicalizePath(fallbackCwd) : "");

    let resolvedPath = "";
    if (input.path && String(input.path).trim()) {
      const expandedP = expandHomePath(input.path);
      resolvedPath = canonicalizePath(
        path.isAbsolute(expandedP)
          ? expandedP
          : primaryCwd
            ? path.resolve(primaryCwd, expandedP)
            : path.resolve(expandedP),
      );
    }

    const isDir = Boolean(
      (resolvedPath && safeIsDirectory(resolvedPath)) ||
        (isDirectoryResourceHint(input) && (!resolvedPath || !safeIsFile(resolvedPath))),
    );
    const rawUrl = String(input.url || "").trim();
    let kind = String(input.kind || "").trim();
    if (!["doc", "test", "browser", "evidence", "artifact"].includes(kind)) {
      if (resolvedPath) kind = isDir ? "artifact" : detectResourceKindFromPath(resolvedPath) || "artifact";
      else if (rawUrl && /^https?:\/\//i.test(rawUrl)) {
        kind = DOC_URL_PATTERNS.some((re) => re.test(rawUrl)) ? "doc" : "browser";
      } else {
        kind = "artifact";
      }
    }

    const ext = isDir ? "" : path.extname(resolvedPath || input.title || "").toLowerCase();
    const inputRawUrl = String(input.rawUrl || "").trim();
    const fileRawUrl = isDir
      ? ""
      : inputRawUrl ||
        (resolvedPath && !rawUrl.startsWith("/api/resource-files/")
          ? `/api/chats/${encodeURIComponent(chat.id)}/files/raw?path=${encodeURIComponent(resolvedPath)}`
          : rawUrl);
    const effectiveUrl = isDir ? sanitizeDirectoryRawUrl(rawUrl) : rawUrl || (kind === "evidence" ? fileRawUrl : "");

    let subtype = isDir ? "dir" : String(input.subtype || "").trim();
    if (!subtype) {
      if (kind === "evidence") subtype = VIDEO_EXTS.has(ext) ? "video" : "image";
      else if (kind === "doc") subtype = resolvedPath ? (ext === ".pdf" ? "pdf" : "markdown") : "external_doc";
      else if (kind === "browser") {
        subtype = isPreviewDomainUrl(rawUrl) ? "preview_url" : LOCAL_URL_RE.test(rawUrl) ? "local_url" : "external_url";
      }
      else if (kind === "test") subtype = "command";
      else subtype = "file";
    }

    const dedupeKey =
      String(input.dedupeKey || "").trim() ||
      (resolvedPath
        ? `${kind}:path:${resolvedPath}`
        : rawUrl
          ? `${kind}:url:${rawUrl}`
          : input.command
            ? `${kind}:cmd:${shortHash(`${input.cwd || primaryCwd}::${normalizeCommandKey(input.command)}`, 14)}`
            : `${kind}:manual:${shortHash(`${input.title || ""}:${Date.now()}:${this._seq}`, 12)}`);

    // Un-dismiss if explicitly re-added
    this._dismissedKeys.get(chat.id)?.delete(dedupeKey);

    const existingIdx = list.findIndex((r) => r.dedupeKey === dedupeKey);
    const existing = existingIdx >= 0 ? list[existingIdx] : null;
    const now = Date.now();

    const record = this._buildResourceRecord(
      {
        ...input,
        dedupeKey,
        kind,
        subtype,
        title: resolveDirectoryResourceTitle(input.title, resolvedPath, rawUrl),
        path: resolvedPath,
        url: effectiveUrl,
        rawUrl: fileRawUrl,
        mimeType: isDir ? "inode/directory" : input.mimeType || (ext ? guessMimeType(ext) : ""),
        summary: String(input.summary || "").trim(),
        status: String(input.status || "info").trim(),
        cwd: input.cwd ? canonicalizePath(input.cwd) : existing?.cwd || (kind === "test" ? primaryCwd : ""),
        source,
        memberId: memberId || input.memberId || existing?.memberId || "",
        memberLabel: memberLabel || input.memberLabel || existing?.memberLabel || "",
        manual: source === "manual" ? true : existing?.manual || false,
        updatedAt: now,
        createdAt: existing?.createdAt || now,
      },
      existing,
    );

    archiveVolatileResourceRecord(record, chat, this._archiveCtx());
    enrichRecordQrMeta(record, chat.id);
    if (existingIdx >= 0) {
      list[existingIdx] = record;
    } else {
      list.unshift(record);
    }
    this._sortResourcesInPlace(list);
    this._bumpChatMutationVer(chat.id);
    this._emit("resource_updated", { chatId: chat.id, resource: record });
    return record;
  }

  updateChatResource(chat, resourceId, patch = {}) {
    if (!chat || !Array.isArray(chat.resources)) return null;
    const res = chat.resources.find((r) => r.id === resourceId);
    if (!res) return null;
    if (patch.pinned !== undefined) res.pinned = Boolean(patch.pinned);
    if (patch.hidden !== undefined) res.hidden = Boolean(patch.hidden);
    if (typeof patch.title === "string" && patch.title.trim()) res.title = patch.title.trim();
    if (typeof patch.summary === "string") res.summary = patch.summary.trim();
    if (typeof patch.status === "string" && patch.status.trim()) res.status = patch.status.trim();
    if (typeof patch.linkedTestId === "string") res.linkedTestId = patch.linkedTestId.trim();
    if (typeof patch.url === "string") res.url = patch.url.trim();
    if (patch.meta && typeof patch.meta === "object") res.meta = { ...(res.meta || {}), ...patch.meta };
    res.tier = classifyResourceTier(res);
    res.updatedAt = Date.now();
    this._sortResourcesInPlace(chat.resources);
    this._bumpChatMutationVer(chat.id);
    this._emit("resource_updated", { chatId: chat.id, resource: res });
    return res;
  }

  removeChatResource(chat, resourceId) {
    if (!chat || !Array.isArray(chat.resources)) return false;
    const idx = chat.resources.findIndex((r) => r.id === resourceId);
    if (idx < 0) return false;
    const [removed] = chat.resources.splice(idx, 1);
    removeResourceFileSafeSync(this.resourcesBaseDir, sanitizeChatId(chat.id), removed);
    if (removed?.dedupeKey && !removed.manual) {
      let set = this._dismissedKeys.get(chat.id);
      if (!set) { set = new Set(); this._dismissedKeys.set(chat.id, set); }
      set.add(removed.dedupeKey);
    }
    this._bumpChatMutationVer(chat.id);
    this._emit("resource_updated", { chatId: chat.id, removedId: resourceId });
    return true;
  }

  // MARK: - Local Test Re-run

  async rerunTestResource(chat, resourceId, { fallbackCwd = "", onUpdate = null, timeoutMs = 300000 } = {}) {
    if (!chat || !Array.isArray(chat.resources)) {
      throw makeHttpError(`Resource not found: ${resourceId}`, 404);
    }
    const resource = chat.resources.find((r) => r.id === resourceId);
    if (!resource) {
      throw makeHttpError(`Resource not found: ${resourceId}`, 404);
    }
    const command = String(resource.command || "").trim();
    if (!command) {
      throw makeHttpError("Resource has no command to rerun", 400);
    }

    const cwd = this._resolveWorkspaceCwd(chat, resource.cwd, fallbackCwd);
    const startedAt = Date.now();

    resource.status = "running";
    resource.updatedAt = startedAt;
    resource.meta = { ...(resource.meta || {}), manualRerunAt: startedAt };
    try {
      onUpdate?.(resource);
    } catch {
      // Ignore callback error
    }
    this._emit("resource_updated", { chatId: chat.id, resource });

    const shell = fs.existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/sh";
    const maxOutputBytes = 2 * 1024 * 1024;
    let combined = "";
    let totalBytes = 0;

    const childEnv = { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" };
    delete childEnv.NODE_TEST_CONTEXT;

    const runResult = await new Promise((resolve) => {
      let settled = false;
      const child = spawn(shell, ["-lc", command], {
        cwd,
        detached: true,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const done = (code, errMsg = "") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code, errMsg });
      };

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              try {
                process.kill(-child.pid, "SIGTERM");
              } catch {
                try {
                  child.kill("SIGTERM");
                } catch {
                  // Ignore
                }
              }
              setTimeout(() => {
                try {
                  process.kill(-child.pid, "SIGKILL");
                } catch {
                  try {
                    child.kill("SIGKILL");
                  } catch {
                    // Ignore
                  }
                }
              }, 1000).unref?.();
              done(-1, `Command timed out after ${timeoutMs}ms`);
            }, timeoutMs)
          : null;
      timer?.unref?.();

      const append = (chunk) => {
        if (totalBytes >= maxOutputBytes) return;
        const remain = maxOutputBytes - totalBytes;
        combined += chunk.subarray(0, remain).toString("utf8");
        totalBytes += chunk.length;
      };

      child.stdout.on("data", append);
      child.stderr.on("data", append);
      child.on("error", (err) => done(-1, err.message));
      child.on("close", (code) => done(code ?? 0));
    });

    const finishedAt = Date.now();
    const durationMs = finishedAt - startedAt;
    const rawFull = runResult.errMsg ? `${combined}\n${runResult.errMsg}`.trim() : combined;
    const cleanOutput = stripAnsi(rawFull).trim();
    const exitCode = runResult.code;
    const stats = parseTestOutput(cleanOutput, { exitCode, command });
    const status =
      stats.status === "passed" || stats.status === "failed"
        ? stats.status
        : exitCode === 0
          ? "passed"
          : "failed";

    const logFile = this._writeTestLogFile(chat.id, `${resource.id}_${finishedAt}`, cleanOutput);

    resource.status = status;
    resource.exitCode = exitCode;
    resource.durationMs = durationMs;
    resource.testStats = stats;
    resource.summary = stats.summary;
    resource.logPreview = clipTextPreserveEnds(cleanOutput, MAX_LOG_PREVIEW_CHARS);
    if (logFile) resource.logFile = logFile;
    resource.updatedAt = finishedAt;
    resource.meta = { ...(resource.meta || {}), manualRerunAt: finishedAt };

    this._sortResourcesInPlace(chat.resources);
    this._bumpChatMutationVer(chat.id);
    try {
      onUpdate?.(resource);
    } catch {
      // Ignore callback error
    }
    this._emit("resource_updated", { chatId: chat.id, resource });
    return resource;
  }

  // MARK: - Portless Integration & Isolated Preview Servers

  getPortlessStatus() {
    if (!this.portlessEnabled) {
      return {
        available: false,
        running: false,
        tld: "",
        tlds: [],
        port: 443,
        https: true,
        binPath: "",
        caPath: "",
      };
    }

    const stateDir = this.portlessStateDir || process.env.PORTLESS_STATE_DIR || path.join(os.homedir(), ".portless");
    const pidFile = path.join(stateDir, "proxy.pid");
    const pidMtimeMs = safeStatMtimeMs(pidFile);
    const dirMtimeMs = safeStatMtimeMs(stateDir);
    const cacheKey = `${stateDir}\0${this.portlessBin}\0${this.portlessRunner ? "1" : "0"}`;
    const now = Date.now();
    const cached = this._portlessStatusCache;
    if (
      cached &&
      cached.key === cacheKey &&
      cached.pidMtimeMs === pidMtimeMs &&
      cached.dirMtimeMs === dirMtimeMs &&
      now - cached.checkedAt < 2000
    ) {
      const running = cached.pid > 0 ? isPidAlive(cached.pid) : false;
      return { ...cached.value, running, tlds: [...cached.value.tlds] };
    }

    const pidText = readTrimmedFile(pidFile);
    const pidNum = pidText ? Number(pidText) : 0;
    const running = pidNum > 0 ? isPidAlive(pidNum) : false;
    const rawTld = readTrimmedFile(path.join(stateDir, "proxy.tld")).toLowerCase().replace(/^\.+|\.+$/g, "");
    const rawTldsText = readTrimmedFile(path.join(stateDir, "proxy.tlds"));
    const tldList = [];
    if (rawTld) tldList.push(rawTld);
    for (const part of rawTldsText.split(/[\s,]+/)) {
      const cleaned = part.trim().toLowerCase().replace(/^\.+|\.+$/g, "");
      if (cleaned && !tldList.includes(cleaned)) tldList.push(cleaned);
    }
    const portText = readTrimmedFile(path.join(stateDir, "proxy.port"));
    const port = Number(portText) > 0 ? Number(portText) : 443;
    const tlsText = readTrimmedFile(path.join(stateDir, "proxy.tls")).toLowerCase();
    const https = tlsText ? tlsText === "1" || tlsText === "true" : port === 443;
    const caCandidate = path.join(stateDir, "ca.pem");
    const caPath = fs.existsSync(caCandidate) ? caCandidate : "";
    const binPath = this.portlessRunner ? this.portlessBin || "portless" : findPortlessBinary(this.portlessBin);

    const value = {
      available: Boolean(binPath),
      running,
      tld: tldList[0] || "",
      tlds: tldList,
      port,
      https,
      binPath,
      caPath,
    };
    this._portlessStatusCache = {
      key: cacheKey,
      pidMtimeMs,
      dirMtimeMs,
      checkedAt: now,
      pid: pidNum,
      value,
    };
    return { ...value, tlds: [...tldList] };
  }

  resolvePortlessAliasName(domain, tld = "") {
    const targetTld = tld || this.getPortlessStatus().tlds;
    return resolvePortlessAliasName(domain, targetTld);
  }

  _buildBoundUrlForDomain(domain, status) {
    if (!domain || !status?.available || !status?.running) return "";
    const tlds = status.tlds?.length ? status.tlds : status.tld ? [status.tld] : [];
    const aliasName = resolvePortlessAliasName(domain, tlds);
    if (!aliasName) return "";
    const scheme = status.https ? "https" : "http";
    const defaultPort = status.https ? 443 : 80;
    const portSuffix = status.port && status.port !== defaultPort ? `:${status.port}` : "";
    return `${scheme}://${domain}${portSuffix}`;
  }

  _buildPortlessEnv(status) {
    const env = {
      ...process.env,
      PORTLESS_TLD: status.tld || "",
      PORTLESS_PORT: String(status.port || 443),
      PORTLESS_HTTPS: status.https ? "1" : "0",
    };
    if (this.portlessStateDir) {
      env.PORTLESS_STATE_DIR = this.portlessStateDir;
    }
    const extraDirs = [
      status.binPath && path.isAbsolute(status.binPath) ? path.dirname(status.binPath) : "",
      process.execPath ? path.dirname(process.execPath) : "",
    ].filter(Boolean);
    if (extraDirs.length > 0) {
      env.PATH = [...extraDirs, env.PATH || ""].filter(Boolean).join(path.delimiter);
    }
    return env;
  }

  async registerPortlessAlias(domain, port) {
    const status = this.getPortlessStatus();
    if (!this.portlessEnabled || !status.available || !status.running) {
      return { active: false, aliasName: "", url: "", caPath: status.caPath || "", reason: "portless_unavailable" };
    }
    const tlds = status.tlds?.length ? status.tlds : status.tld ? [status.tld] : [];
    const aliasName = resolvePortlessAliasName(domain, tlds);
    if (!aliasName) {
      return { active: false, aliasName: "", url: "", caPath: status.caPath || "", reason: "tld_mismatch" };
    }

    const args = ["alias", aliasName, String(port), "--force"];
    const env = this._buildPortlessEnv(status);
    let res;
    try {
      res = this.portlessRunner
        ? await this.portlessRunner(status.binPath, args, { env })
        : await execProcess(status.binPath, args, { env, timeoutMs: 10000 });
    } catch (err) {
      this.logger?.warn?.(`[resource-manager] portless alias failed for ${domain}: ${err.message}`);
      return { active: false, aliasName: "", url: "", caPath: status.caPath || "", error: err.message };
    }

    if (!res || res.code !== 0) {
      const errMsg = String(res?.stderr || res?.stdout || `exit ${res?.code ?? -1}`).trim();
      this.logger?.warn?.(`[resource-manager] portless alias ${aliasName} -> ${port} failed: ${errMsg}`);
      return { active: false, aliasName: "", url: "", caPath: status.caPath || "", error: errMsg };
    }

    return {
      active: true,
      aliasName,
      url: this._buildBoundUrlForDomain(domain, status),
      tld: status.tld,
      caPath: status.caPath || "",
    };
  }

  async removePortlessAlias(domainOrAlias) {
    const status = this.getPortlessStatus();
    if (!this.portlessEnabled || !status.available) return false;
    const raw = String(domainOrAlias || "").trim().toLowerCase();
    if (!raw) return false;
    const tlds = status.tlds?.length ? status.tlds : status.tld ? [status.tld] : [];
    const stripped = resolvePortlessAliasName(raw, tlds);
    const aliasName = stripped || raw;
    if (!aliasName) return false;

    const args = ["alias", "--remove", aliasName];
    const env = this._buildPortlessEnv(status);
    try {
      const res = this.portlessRunner
        ? await this.portlessRunner(status.binPath, args, { env })
        : await execProcess(status.binPath, args, { env, timeoutMs: 10000 });
      return Boolean(res && res.code === 0);
    } catch (err) {
      this.logger?.warn?.(`[resource-manager] portless remove alias ${aliasName} failed: ${err.message}`);
      return false;
    }
  }

  _resolveChatBoundDomain(chat, explicitDomain = "") {
    if (explicitDomain && String(explicitDomain).trim()) {
      return normalizePreviewDomain(explicitDomain, this.previewDomainSuffix);
    }
    if (chat?.previewDomain && String(chat.previewDomain).trim()) {
      return normalizePreviewDomain(chat.previewDomain, this.previewDomainSuffix);
    }
    return buildDefaultPreviewDomain(chat, { domainSuffix: this.previewDomainSuffix });
  }

  _collectRepoPresets(resolvedCwd, overrideRepoCommands = null) {
    const map = {
      ...(this.repoCommands && typeof this.repoCommands === "object" ? this.repoCommands : {}),
      ...(overrideRepoCommands && typeof overrideRepoCommands === "object" ? overrideRepoCommands : {}),
    };
    const presets = [];
    const seenCmds = new Set();
    const cwdBase = path.basename(resolvedCwd);

    const pushPreset = (item, idx) => {
      if (!item) return;
      if (typeof item === "string" && item.trim()) {
        const cmd = item.trim();
        if (seenCmds.has(cmd)) return;
        seenCmds.add(cmd);
        presets.push({
          name: idx === 0 ? "preset" : `preset:${idx + 1}`,
          command: cmd,
          label: `推荐隔离命令 · ${cmd.slice(0, 48)}`,
          preset: true,
        });
      } else if (typeof item === "object" && typeof item.command === "string" && item.command.trim()) {
        const cmd = item.command.trim();
        if (seenCmds.has(cmd)) return;
        seenCmds.add(cmd);
        const name = String(item.name || `preset${idx ? `:${idx + 1}` : ""}`).trim();
        presets.push({
          name,
          command: cmd,
          label: String(item.label || `${name} · ${cmd.slice(0, 48)}`).trim(),
          preset: true,
        });
      }
    };

    for (const [key, val] of Object.entries(map)) {
      if (!key) continue;
      const keyCanonical = path.isAbsolute(key) ? canonicalizePath(key) : "";
      const matched =
        key === cwdBase ||
        (keyCanonical && (resolvedCwd === keyCanonical || isPathInsideRoot(resolvedCwd, keyCanonical)));
      if (!matched) continue;
      if (Array.isArray(val)) {
        val.forEach((v, i) => pushPreset(v, i));
      } else {
        pushPreset(val, 0);
      }
    }
    return presets;
  }

  detectPreviewScripts(chat, cwd = "", { fallbackCwd = "", domain = "", repoCommands = null } = {}) {
    const resolvedCwd = this._resolveWorkspaceCwd(chat, cwd, fallbackCwd);
    const safeScripts = [...this._collectRepoPresets(resolvedCwd, repoCommands)];
    const blockedScripts = [];

    const pkgPath = path.join(resolvedCwd, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        const rawScripts = pkg?.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
        const isMonorepo =
          fs.existsSync(path.join(resolvedCwd, "pnpm-workspace.yaml")) ||
          Array.isArray(pkg?.workspaces) ||
          Boolean(pkg?.workspaces && typeof pkg.workspaces === "object" && Array.isArray(pkg.workspaces.packages)) ||
          fs.existsSync(path.join(resolvedCwd, "turbo.json")) ||
          fs.existsSync(path.join(resolvedCwd, "lerna.json")) ||
          fs.existsSync(path.join(resolvedCwd, "nx.json"));

        let pm = "npm";
        if (fs.existsSync(path.join(resolvedCwd, "pnpm-lock.yaml"))) pm = "pnpm";
        else if (fs.existsSync(path.join(resolvedCwd, "yarn.lock"))) pm = "yarn";
        else if (
          fs.existsSync(path.join(resolvedCwd, "bun.lockb")) ||
          fs.existsSync(path.join(resolvedCwd, "bun.lock"))
        ) {
          pm = "bun";
        }

        const workspacePkgs = loadWorkspacePackages(resolvedCwd, pkg);
        const priority = ["dev", "dev:web", "dev:server", "start", "preview", "serve", "storybook", "docs:dev", "web", "admin", "ui:dev"];
        const added = new Set();
        const inspectScript = (name) => {
          if (added.has(name) || typeof rawScripts[name] !== "string") return;
          added.add(name);
          const body = rawScripts[name].trim();
          const cmd = pm === "npm" ? `npm run ${name}` : `${pm} ${name}`;
          const classification = classifyPreviewScriptRecursive(name, body, {
            isMonorepo,
            isLibraryDir: false,
            workspacePkgs,
            currentPkgScripts: rawScripts,
          });
          if (classification.verdict === "blocked") {
            blockedScripts.push({
              name,
              command: cmd,
              body,
              reason: classification.reason,
            });
          } else if (classification.verdict === "safe") {
            safeScripts.push({
              name,
              command: cmd,
              body,
              label: `${name} · ${body.slice(0, 48)}`,
            });
          }
        };

        for (const p of priority) inspectScript(p);
        for (const name of Object.keys(rawScripts)) {
          if (/(?:^|:)(?:dev|start|preview|serve)(?:$|:)/i.test(name)) {
            inspectScript(name);
          }
        }
      } catch {
        // Ignore malformed package.json
      }
    }

    const staticCandidateSpecs = [
      { label: "dist", dir: path.join(resolvedCwd, "dist") },
      { label: "apps/web/dist", dir: path.join(resolvedCwd, "apps", "web", "dist") },
      { label: "projects/web/dist", dir: path.join(resolvedCwd, "projects", "web", "dist") },
      { label: "build", dir: path.join(resolvedCwd, "build") },
      { label: "public", dir: path.join(resolvedCwd, "public") },
      { label: "src/ui", dir: path.join(resolvedCwd, "src", "ui") },
      { label: "docs", dir: path.join(resolvedCwd, "docs") },
      { label: path.basename(resolvedCwd) || "root", dir: resolvedCwd },
    ];
    const staticCandidates = [];
    const seenStatic = new Set();
    for (const spec of staticCandidateSpecs) {
      if (fs.existsSync(path.join(spec.dir, "index.html"))) {
        const real = canonicalizePath(spec.dir);
        if (!seenStatic.has(real)) {
          seenStatic.add(real);
          staticCandidates.push({ label: spec.label, path: real });
        }
      }
    }

    const hasStaticIndex = staticCandidates.length > 0;
    const staticDefaultDir = staticCandidates[0]?.path || resolvedCwd;

    let boundDomain = "";
    try {
      boundDomain = this._resolveChatBoundDomain(chat, domain);
    } catch {
      boundDomain = buildDefaultPreviewDomain(chat, { domainSuffix: this.previewDomainSuffix });
    }
    const portless = this.getPortlessStatus();
    const boundUrl = this._buildBoundUrlForDomain(boundDomain, portless);

    return {
      cwd: resolvedCwd,
      scripts: safeScripts,
      safeScripts,
      blockedScripts,
      boundDomain,
      boundUrl,
      portless,
      hasStaticIndex,
      staticDefaultDir,
      staticCandidates,
    };
  }

  _canBindPortless(boundDomain) {
    if (!this.portlessEnabled || !boundDomain) return false;
    const status = this.getPortlessStatus();
    if (!status.available || !status.running) return false;
    const tlds = status.tlds?.length ? status.tlds : status.tld ? [status.tld] : [];
    return Boolean(resolvePortlessAliasName(boundDomain, tlds));
  }

  async _createPreviewGateway(getTargetPort) {
    const agent = new http.Agent({
      keepAlive: true,
      maxSockets: 32,
      maxFreeSockets: 16,
      keepAliveMsecs: 15000,
    });
    const upgradeSockets = new Set();
    let closed = false;

    const TRANSIENT_ERROR_CODES = new Set(["ECONNRESET", "EPIPE", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT"]);

    const resolveTargetPort = () => {
      const p = Number(typeof getTargetPort === "function" ? getTargetPort() : getTargetPort);
      return Number.isInteger(p) && p >= 1 && p <= 65535 ? p : 0;
    };

    const server = http.createServer((req, res) => {
      const targetPort = resolveTargetPort();
      if (!targetPort) {
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
        }
        res.end("Bad Gateway: preview target port unavailable");
        return;
      }

      const method = String(req.method || "GET").toUpperCase();
      const isIdempotent = method === "GET" || method === "HEAD";
      const fwdHeaders = { ...req.headers };
      // Let http.Agent manage upstream keep-alive pooling instead of forwarding portless's `Connection: close`
      delete fwdHeaders.connection;
      delete fwdHeaders["keep-alive"];
      delete fwdHeaders["proxy-connection"];

      let clientClosed = false;
      let activeProxyReq = null;
      let retryTimer = null;

      const onClientAbort = () => {
        if (clientClosed) return;
        clientClosed = true;
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
        if (activeProxyReq && !activeProxyReq.destroyed) {
          activeProxyReq.destroy();
        }
      };

      req.on("aborted", onClientAbort);
      res.on("close", () => {
        if (!res.writableFinished) onClientAbort();
      });

      const sendUpstream = (attempt) => {
        if (clientClosed || closed) return;
        const currentPort = resolveTargetPort();
        if (!currentPort) {
          if (!res.headersSent) {
            res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
          }
          if (!res.writableEnded) res.end("Bad Gateway: preview target port unavailable");
          return;
        }

        const proxyReq = http.request(
          {
            hostname: "127.0.0.1",
            port: currentPort,
            path: req.url || "/",
            method,
            headers: fwdHeaders,
            // First attempt uses the pooled keep-alive agent; single retry dials a fresh socket
            agent: attempt === 0 ? agent : false,
          },
          (proxyRes) => {
            if (clientClosed) {
              proxyRes.resume();
              return;
            }
            const outHeaders = { ...proxyRes.headers };
            delete outHeaders.connection;
            delete outHeaders["keep-alive"];
            if (!res.headersSent) {
              res.writeHead(proxyRes.statusCode || 200, outHeaders);
              res.flushHeaders?.();
            }
            proxyRes.on("error", () => {
              if (!res.writableEnded) res.end();
            });
            proxyRes.pipe(res);
          },
        );

        activeProxyReq = proxyReq;

        proxyReq.on("error", (err) => {
          if (clientClosed) return;
          const isTransient =
            TRANSIENT_ERROR_CODES.has(err?.code) || /socket hang up/i.test(String(err?.message || ""));
          if (attempt === 0 && isIdempotent && isTransient && !res.headersSent && !closed) {
            retryTimer = setTimeout(() => {
              retryTimer = null;
              sendUpstream(1);
            }, 25);
            retryTimer.unref?.();
            return;
          }
          if (!res.headersSent) {
            res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
          }
          if (!res.writableEnded) {
            res.end(`Bad Gateway: ${err?.message || "upstream error"}`);
          }
        });

        if (isIdempotent) {
          proxyReq.end();
        } else {
          req.pipe(proxyReq);
        }
      };

      sendUpstream(0);
    });

    server.keepAliveTimeout = 65000;
    server.headersTimeout = 66000;
    server.requestTimeout = 0;

    server.on("upgrade", (req, clientSocket, head) => {
      const targetPort = resolveTargetPort();
      if (!targetPort || closed) {
        try {
          clientSocket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
        } catch {
          // Ignore
        }
        clientSocket.destroy();
        return;
      }

      clientSocket.pause();
      const upstreamSocket = net.connect(targetPort, "127.0.0.1");
      upgradeSockets.add(clientSocket);
      upgradeSockets.add(upstreamSocket);

      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        upgradeSockets.delete(clientSocket);
        upgradeSockets.delete(upstreamSocket);
        if (!clientSocket.destroyed) clientSocket.destroy();
        if (!upstreamSocket.destroyed) upstreamSocket.destroy();
      };

      clientSocket.setNoDelay?.(true);
      upstreamSocket.setNoDelay?.(true);

      upstreamSocket.on("connect", () => {
        let rawReq = `${req.method || "GET"} ${req.url || "/"} HTTP/${req.httpVersion || "1.1"}\r\n`;
        const rawHeaders = Array.isArray(req.rawHeaders) ? req.rawHeaders : [];
        for (let i = 0; i < rawHeaders.length; i += 2) {
          rawReq += `${rawHeaders[i]}: ${rawHeaders[i + 1] ?? ""}\r\n`;
        }
        rawReq += "\r\n";
        upstreamSocket.write(rawReq);
        if (head && head.length > 0) {
          upstreamSocket.write(head);
        }
        clientSocket.pipe(upstreamSocket);
        upstreamSocket.pipe(clientSocket);
        clientSocket.resume();
      });

      upstreamSocket.on("error", () => {
        if (!clientSocket.destroyed && upstreamSocket.bytesRead === 0) {
          try {
            clientSocket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
          } catch {
            // Ignore
          }
        }
        cleanup();
      });
      clientSocket.on("error", cleanup);
      upstreamSocket.on("close", cleanup);
      clientSocket.on("close", cleanup);
    });

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", 1024, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });

    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const close = async () => {
      if (closed) return;
      closed = true;
      try {
        agent.destroy();
      } catch {
        // Ignore
      }
      await new Promise((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
        for (const sock of upgradeSockets) {
          try {
            sock.destroy();
          } catch {
            // Ignore
          }
        }
        upgradeSockets.clear();
        try {
          server.closeAllConnections?.();
        } catch {
          // Ignore
        }
      });
    };

    return { server, port, agent, close };
  }

  _formatServerView(rec) {
    if (!rec) return null;
    return {
      id: rec.id,
      chatId: rec.chatId,
      cwd: rec.cwd,
      mode: rec.mode,
      command: rec.command,
      label: rec.label,
      port: rec.port,
      gatewayPort: rec.gatewayPort || 0,
      domain: rec.domain || "",
      url: rec.url,
      localUrl: rec.localUrl || (rec.port ? `http://127.0.0.1:${rec.port}` : ""),
      proxyUrl: `/api/preview-proxy/${encodeURIComponent(rec.id)}/`,
      portlessAlias: rec.portlessAlias || "",
      portlessActive: Boolean(rec.portlessActive),
      status: rec.status,
      pid: rec.child?.pid || null,
      startedAt: rec.startedAt,
      stoppedAt: rec.stoppedAt || 0,
      exitCode: rec.exitCode ?? null,
      error: rec.error || "",
      logCount: rec.logs.length,
    };
  }

  _appendServerLog(rec, stream, rawText) {
    const clean = stripAnsi(rawText || "");
    const lines = clean.split("\n");
    const ts = Date.now();
    for (const line of lines) {
      if (!line.trim()) continue;
      rec.logs.push({ ts, stream, text: line });
    }
    if (rec.logs.length > MAX_SERVER_LOG_LINES) {
      rec.logs.splice(0, rec.logs.length - MAX_SERVER_LOG_LINES);
    }
  }

  _syncServerResource(chat, rec) {
    if (!chat || !rec) return null;
    const summary =
      rec.mode === "bind-port"
        ? `端口绑定 ${rec.url} → ${rec.localUrl}`
        : rec.mode === "static"
          ? `静态预览 (${rec.url}${rec.portlessActive ? ` → ${rec.localUrl}` : ""})`
          : `${rec.command} (${rec.url}${rec.portlessActive ? ` → ${rec.localUrl}` : ""})`;
    return this.registerExplicitResource(
      chat,
      {
        dedupeKey: `browser:server:${rec.id}`,
        kind: "browser",
        subtype: "preview_server",
        title: rec.label || rec.domain || rec.url,
        url: rec.url,
        cwd: rec.cwd,
        command: rec.command,
        previewServerId: rec.id,
        status: rec.status,
        summary,
        meta: {
          mode: rec.mode,
          port: rec.port,
          gatewayPort: rec.gatewayPort || 0,
          domain: rec.domain || "",
          localUrl: rec.localUrl || "",
          portlessAlias: rec.portlessAlias || "",
          portlessActive: Boolean(rec.portlessActive),
          proxyUrl: `/api/preview-proxy/${encodeURIComponent(rec.id)}/`,
        },
      },
      { source: "preview_server" },
    );
  }

  async startPreviewServer(
    chat,
    {
      cwd = "",
      command = "",
      mode = "command",
      port = undefined,
      domain = "",
      label = "",
      forceUnsafe = false,
      fallbackCwd = "",
      _reuseId = "",
    } = {},
  ) {
    if (!chat || !chat.id) throw makeHttpError("Invalid chat", 400);
    const normalizedMode = mode === "static" ? "static" : mode === "bind-port" ? "bind-port" : "command";
    const boundDomain = this._resolveChatBoundDomain(chat, domain);
    const serverId = _reuseId || this._nextId("srv");
    const startedAt = Date.now();

    // 1. mode === "bind-port"
    if (normalizedMode === "bind-port") {
      const targetPort = Number(port);
      if (!Number.isInteger(targetPort) || targetPort < 1024 || targetPort > 65535) {
        throw makeHttpError("Invalid port: must be an integer between 1024 and 65535", 400);
      }

      let resolvedCwd = "";
      try {
        resolvedCwd = this._resolveWorkspaceCwd(chat, cwd, fallbackCwd);
      } catch {
        resolvedCwd = "";
      }

      const localUrl = `http://127.0.0.1:${targetPort}`;
      const serverLabel = String(label || "").trim() || `${boundDomain} (:${targetPort})`;

      const rec = {
        id: serverId,
        chatId: chat.id,
        chatRef: chat,
        cwd: resolvedCwd,
        mode: "bind-port",
        command: "",
        label: serverLabel,
        port: targetPort,
        gatewayPort: 0,
        gateway: null,
        domain: boundDomain,
        localUrl,
        url: localUrl,
        portlessAlias: "",
        portlessActive: false,
        forceUnsafe: false,
        status: "running",
        startedAt,
        stoppedAt: 0,
        exitCode: null,
        error: "",
        logs: [],
        child: null,
        httpServer: null,
        stoppedByCaller: false,
        _aliasQueue: Promise.resolve(),
      };

      let aliasRes = { active: false, aliasName: "", url: "", reason: "portless_unavailable" };
      if (this._canBindPortless(boundDomain)) {
        const gateway = await this._createPreviewGateway(() => rec.port);
        aliasRes = await this.registerPortlessAlias(boundDomain, gateway.port);
        if (aliasRes.active) {
          rec.gateway = gateway;
          rec.gatewayPort = gateway.port;
          rec.portlessAlias = aliasRes.aliasName;
          rec.portlessActive = true;
          rec.url = aliasRes.url || localUrl;
        } else {
          await gateway.close().catch(() => {});
          rec.error = aliasRes.error || "";
        }
      }

      this._appendServerLog(
        rec,
        "system",
        aliasRes.active
          ? `Bound ${rec.url} (alias "${aliasRes.aliasName}") -> gateway :${rec.gatewayPort} -> ${localUrl}`
          : `Bound local port ${localUrl} (portless inactive: ${aliasRes.reason || aliasRes.error || "unavailable"})`,
      );
      this._servers.set(serverId, rec);
      this._syncServerResource(chat, rec);
      const view = this._formatServerView(rec);
      this._emit("preview_server", { chatId: chat.id, action: "started", server: view });
      return view;
    }

    const resolvedTarget = this._resolveWorkspaceCwd(chat, cwd, fallbackCwd);

    // 2. mode === "static"
    if (normalizedMode === "static") {
      let serveDir = resolvedTarget;
      let initialPath = "/";
      let st;
      try {
        st = fs.statSync(resolvedTarget);
      } catch {
        throw makeHttpError(`Preview path not found: ${resolvedTarget}`, 404);
      }
      if (st.isFile()) {
        serveDir = path.dirname(resolvedTarget);
        initialPath = `/${encodeURIComponent(path.basename(resolvedTarget))}`;
      }
      const realServeDir = canonicalizePath(serveDir);
      const serverLabel = String(label || "").trim() || `静态预览 · ${path.basename(realServeDir)}`;

      const rec = {
        id: serverId,
        chatId: chat.id,
        chatRef: chat,
        cwd: realServeDir,
        mode: "static",
        command: "",
        label: serverLabel,
        port: 0,
        domain: boundDomain,
        localUrl: "",
        url: "",
        portlessAlias: "",
        portlessActive: false,
        forceUnsafe: false,
        status: "starting",
        startedAt,
        stoppedAt: 0,
        exitCode: null,
        error: "",
        logs: [],
        child: null,
        httpServer: null,
        stoppedByCaller: false,
        _aliasQueue: Promise.resolve(),
      };

      const httpServer = http.createServer((req, res) => {
        try {
          const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
          let decodedPath;
          try {
            decodedPath = decodeURIComponent(reqUrl.pathname || "/");
          } catch {
            res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Bad Request");
            return;
          }
          const rel = decodedPath.replace(/^\/+/, "");
          const candidate = path.resolve(realServeDir, rel);
          const resolved = canonicalizePath(candidate);
          if (!isPathInsideRoot(resolved, realServeDir)) {
            res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Forbidden");
            return;
          }

          let targetStat;
          try {
            targetStat = fs.statSync(resolved);
          } catch {
            res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Not Found");
            return;
          }

          let fileToServe = resolved;
          if (targetStat.isDirectory()) {
            const idxFile = path.join(resolved, "index.html");
            if (fs.existsSync(idxFile) && fs.statSync(idxFile).isFile()) {
              fileToServe = idxFile;
            } else {
              const items = fs
                .readdirSync(resolved, { withFileTypes: true })
                .filter((d) => !d.name.startsWith(".") && d.name !== "node_modules")
                .sort((a, b) => (b.isDirectory() ? 1 : 0) - (a.isDirectory() ? 1 : 0) || a.name.localeCompare(b.name));
              const prefix = decodedPath.endsWith("/") ? decodedPath : `${decodedPath}/`;
              const html = `<!doctype html><html><head><meta charset="utf-8"><title>Index of ${escapeHtmlBasic(decodedPath)}</title><style>body{font-family:system-ui,-apple-system,sans-serif;padding:24px;background:#111;color:#eee}a{color:#60a5fa;text-decoration:none}li{margin:6px 0}</style></head><body><h2>Index of ${escapeHtmlBasic(decodedPath)}</h2><ul>${items
                .map(
                  (d) =>
                    `<li><a href="${escapeHtmlBasic(prefix + encodeURIComponent(d.name) + (d.isDirectory() ? "/" : ""))}">${escapeHtmlBasic(d.name + (d.isDirectory() ? "/" : ""))}</a></li>`,
                )
                .join("")}</ul></body></html>`;
              res.writeHead(200, {
                "Content-Type": "text/html; charset=utf-8",
                "Cache-Control": "no-store",
              });
              res.end(html);
              return;
            }
          }

          const mime = guessMimeType(fileToServe);
          const fileStat = fs.statSync(fileToServe);
          res.writeHead(200, {
            "Content-Type": mime,
            "Content-Length": fileStat.size,
            "Cache-Control": "no-store",
          });
          fs.createReadStream(fileToServe).pipe(res);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(`Internal Error: ${err.message}`);
        }
      });

      await new Promise((resolve, reject) => {
        httpServer.once("error", reject);
        httpServer.listen(0, "127.0.0.1", () => {
          httpServer.removeListener("error", reject);
          resolve();
        });
      });

      const addr = httpServer.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : 0;
      const suffixPath = initialPath === "/" ? "" : initialPath;
      const localUrl = `http://127.0.0.1:${boundPort}${suffixPath}`;
      const aliasRes = await this.registerPortlessAlias(boundDomain, boundPort);

      rec.httpServer = httpServer;
      rec.port = boundPort;
      rec.localUrl = localUrl;
      rec.portlessAlias = aliasRes.active ? aliasRes.aliasName : "";
      rec.portlessActive = Boolean(aliasRes.active);
      rec.url = aliasRes.active && aliasRes.url ? `${aliasRes.url}${suffixPath}` : localUrl;
      rec.status = "running";
      this._appendServerLog(
        rec,
        "system",
        `Static preview server listening at ${rec.url}${rec.portlessActive ? ` (local: ${localUrl})` : ""} (root: ${realServeDir})`,
      );

      this._servers.set(serverId, rec);
      this._syncServerResource(chat, rec);
      const view = this._formatServerView(rec);
      this._emit("preview_server", { chatId: chat.id, action: "started", server: view });
      return view;
    }

    // 3. mode === "command"
    const cmd = String(command || "").trim();
    if (!cmd) {
      throw makeHttpError("Preview server command is required", 400);
    }
    let cwdStat;
    try {
      cwdStat = fs.statSync(resolvedTarget);
    } catch {
      throw makeHttpError(`Preview working directory not found: ${resolvedTarget}`, 404);
    }
    if (!cwdStat.isDirectory()) {
      throw makeHttpError(`Preview working directory is not a directory: ${resolvedTarget}`, 400);
    }

    if (!forceUnsafe) {
      const detected = this.detectPreviewScripts(chat, resolvedTarget, { fallbackCwd, domain: boundDomain });
      const invokedScript = extractPackageScriptNameFromCommand(cmd);
      const normCmd = normalizeCommandKey(cmd).toLowerCase();
      let blockedReason = "";
      const blockedHit = (detected.blockedScripts || []).find(
        (b) =>
          (invokedScript && b.name.toLowerCase() === invokedScript.toLowerCase()) ||
          normalizeCommandKey(b.command).toLowerCase() === normCmd,
      );
      if (blockedHit) {
        blockedReason = blockedHit.reason;
      } else {
        // Also inspect direct workspace delegation commands (e.g. `pnpm --filter @app/web run dev`)
        let rootPkg = null;
        try {
          const pkgFile = path.join(resolvedTarget, "package.json");
          if (fs.existsSync(pkgFile)) rootPkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
        } catch {
          // Ignore malformed package.json
        }
        const workspacePkgs = loadWorkspacePackages(resolvedTarget, rootPkg);
        const delegations = parseWorkspaceDelegations(cmd);
        if (delegations.length > 0) {
          const directCheck = classifyPreviewScriptRecursive("", cmd, {
            isMonorepo: false,
            isLibraryDir: false,
            workspacePkgs,
            currentPkgScripts: rootPkg?.scripts || null,
          });
          if (directCheck.verdict === "blocked") {
            blockedReason = directCheck.reason;
          }
        }
      }
      if (blockedReason) {
        throw makeHttpError(
          `已拦截默认脚本 "${cmd}"（${blockedReason}），无法直接隔离预览。请改用自定义隔离命令（支持 {{port}} / {{domain}}）、绑定本地端口（bind-port）、静态目录预览，或让 @研发 在独立端口启动并绑定至 https://${boundDomain}。`,
          400,
        );
      }
    }

    const freePort = await allocateFreePort("127.0.0.1");
    const portlessStatus = this.getPortlessStatus();
    const initialLocalUrl = `http://127.0.0.1:${freePort}`;
    const serverLabel = String(label || "").trim() || `${cmd.slice(0, 40)}`;
    const shell = fs.existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/sh";

    const portPinned = /\{\{\s*port\s*\}\}/i.test(cmd);
    const rec = {
      id: serverId,
      chatId: chat.id,
      chatRef: chat,
      cwd: resolvedTarget,
      mode: "command",
      command: cmd,
      label: serverLabel,
      port: freePort,
      portPinned,
      gatewayPort: 0,
      gateway: null,
      domain: boundDomain,
      localUrl: initialLocalUrl,
      url: initialLocalUrl,
      portlessAlias: "",
      portlessActive: false,
      forceUnsafe: Boolean(forceUnsafe),
      status: "starting",
      startedAt,
      stoppedAt: 0,
      exitCode: null,
      error: "",
      logs: [],
      child: null,
      httpServer: null,
      stoppedByCaller: false,
      _portDetected: false,
      _exitResolve: null,
      _exitPromise: null,
      _aliasQueue: Promise.resolve(),
    };

    if (this._canBindPortless(boundDomain)) {
      const gateway = await this._createPreviewGateway(() => rec.port);
      const aliasRes = await this.registerPortlessAlias(boundDomain, gateway.port);
      if (aliasRes.active) {
        rec.gateway = gateway;
        rec.gatewayPort = gateway.port;
        rec.portlessAlias = aliasRes.aliasName;
        rec.portlessActive = true;
        rec.url = aliasRes.url || initialLocalUrl;
      } else {
        await gateway.close().catch(() => {});
      }
    }

    const initialPublicUrl = rec.url;
    const expandedCmd = expandPreviewCommandPlaceholders(cmd, {
      domain: boundDomain,
      url: initialPublicUrl,
      port: freePort,
      cwd: resolvedTarget,
    });

    const enqueueAliasOp = (fn) => {
      rec._aliasQueue = (rec._aliasQueue || Promise.resolve()).then(fn, fn);
      return rec._aliasQueue;
    };

    rec._exitPromise = new Promise((resolve) => {
      rec._exitResolve = resolve;
    });

    const childEnv = {
      ...process.env,
      PORT: String(freePort),
      HOST: "127.0.0.1",
      PREVIEW_DOMAIN: boundDomain,
      PREVIEW_URL: initialPublicUrl,
      PORTLESS_URL: initialPublicUrl,
      BROWSER: "none",
    };
    delete childEnv.NODE_TEST_CONTEXT;
    if (portlessStatus.caPath && fs.existsSync(portlessStatus.caPath)) {
      childEnv.NODE_EXTRA_CA_CERTS = portlessStatus.caPath;
    }

    const child = spawn(shell, ["-lc", expandedCmd], {
      cwd: resolvedTarget,
      detached: true,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    rec.child = child;
    this._appendServerLog(
      rec,
      "system",
      `Starting "${expandedCmd}" in ${resolvedTarget} (PORT=${freePort}${rec.gatewayPort ? `, gateway=${rec.gatewayPort}` : ""}, domain=${boundDomain}, url=${initialPublicUrl})`,
    );
    this._servers.set(serverId, rec);

    let readyResolve = null;
    let urlDetected = false;
    const readyPromise = new Promise((resolve) => {
      readyResolve = resolve;
    });

    const listenUrlGlobalRe = new RegExp(LISTEN_URL_RE.source, "gi");

    const extractCleanListenCandidates = (cleanText) => {
      const candidates = [];
      for (const match of cleanText.matchAll(listenUrlGlobalRe)) {
        const rawUrl = String(match[0] || "").replace(/[.,;:!?]+$/, "");
        const detectedPort = Number(match[1]);
        if (!Number.isInteger(detectedPort) || detectedPort < 1 || detectedPort > 65535) continue;
        let parsed;
        try {
          parsed = new URL(rawUrl);
        } catch {
          continue;
        }
        // Ignore URLs with non-root request paths (e.g. /@fs/..., /api/..., .woff2) or query/hash
        if ((parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) {
          continue;
        }
        candidates.push({
          port: detectedPort,
          origin: `http://127.0.0.1:${detectedPort}`,
        });
      }
      return candidates;
    };

    const inspectChunkForUrl = (stream, chunk) => {
      const text = chunk.toString("utf8");
      this._appendServerLog(rec, stream, text);
      if (rec._portDetected) return;

      const clean = stripAnsi(text);
      const candidates = extractCleanListenCandidates(clean);
      if (candidates.length === 0) return;

      for (const candidate of candidates) {
        const { port: detectedPort, origin: normalizedLocalUrl } = candidate;

        // If raw command explicitly used `{{port}}`, keep freePort pinned and never overwrite with another port
        if (rec.portPinned) {
          if (detectedPort !== rec.port) continue;
          const statusChanged = rec.status !== "running";
          rec._portDetected = true;
          urlDetected = true;
          if (!rec.stoppedByCaller && rec.status !== "stopped" && rec.status !== "error") {
            rec.status = "running";
          }
          if (statusChanged) {
            this._syncServerResource(chat, rec);
            this._emit("preview_server", {
              chatId: chat.id,
              action: "updated",
              server: this._formatServerView(rec),
            });
          }
          readyResolve?.("url");
          return;
        }

        const portChanged = detectedPort !== rec.port;
        const statusChanged = rec.status !== "running";
        const localChanged = rec.localUrl !== normalizedLocalUrl;

        rec._portDetected = true;
        rec.port = detectedPort;
        rec.localUrl = normalizedLocalUrl;
        if (!rec.portlessActive) {
          rec.url = normalizedLocalUrl;
        }
        if (!rec.stoppedByCaller && rec.status !== "stopped" && rec.status !== "error") {
          rec.status = "running";
        }
        urlDetected = true;

        const notifyReady = () => {
          if (portChanged || localChanged || statusChanged) {
            this._syncServerResource(chat, rec);
            this._emit("preview_server", {
              chatId: chat.id,
              action: "updated",
              server: this._formatServerView(rec),
            });
          }
          readyResolve?.("url");
        };

        if (portChanged && rec.gateway && rec.portlessActive) {
          // Gateway dynamically resolves () => rec.port, so no portless re-registration or flicker is needed
          this._appendServerLog(
            rec,
            "system",
            `Gateway 127.0.0.1:${rec.gatewayPort} now forwarding ${rec.url} -> 127.0.0.1:${rec.port}`,
          );
          notifyReady();
        } else if (portChanged && this._canBindPortless(rec.domain)) {
          enqueueAliasOp(async () => {
            if (rec.stoppedByCaller || rec.status === "stopped" || rec.status === "error") return;
            const gateway = rec.gateway || (await this._createPreviewGateway(() => rec.port));
            const rebound = await this.registerPortlessAlias(rec.domain, gateway.port);
            if (rec.stoppedByCaller) {
              if (!rec.gateway) await gateway.close().catch(() => {});
              return;
            }
            if (rebound.active) {
              rec.gateway = gateway;
              rec.gatewayPort = gateway.port;
              rec.portlessAlias = rebound.aliasName;
              rec.portlessActive = true;
              rec.url = rebound.url || rec.url;
              this._appendServerLog(
                rec,
                "system",
                `Bound portless alias "${rebound.aliasName}" -> gateway :${gateway.port} -> 127.0.0.1:${rec.port}`,
              );
            } else {
              if (!rec.gateway) await gateway.close().catch(() => {});
              if (!rec.portlessActive) rec.url = rec.localUrl;
            }
          }).then(notifyReady, notifyReady);
        } else {
          notifyReady();
        }
        return;
      }
    };

    child.stdout.on("data", (chunk) => inspectChunkForUrl("stdout", chunk));
    child.stderr.on("data", (chunk) => inspectChunkForUrl("stderr", chunk));

    const cleanupAliasOnExit = () => {
      if (!rec.stoppedByCaller && (rec.portlessAlias || rec.gateway)) {
        const aliasToRemove = rec.portlessAlias;
        enqueueAliasOp(async () => {
          if (rec.gateway) {
            const gw = rec.gateway;
            rec.gateway = null;
            rec.gatewayPort = 0;
            await gw.close().catch(() => {});
          }
          if (aliasToRemove && rec.portlessAlias === aliasToRemove) {
            await this.removePortlessAlias(aliasToRemove);
            rec.portlessAlias = "";
            rec.portlessActive = false;
          }
        });
      }
    };

    child.on("error", (err) => {
      rec.status = "error";
      rec.error = err.message;
      rec.stoppedAt = Date.now();
      this._appendServerLog(rec, "system", `Process error: ${err.message}`);
      cleanupAliasOnExit();
      this._syncServerResource(chat, rec);
      this._emit("preview_server", { chatId: chat.id, action: "error", server: this._formatServerView(rec) });
      rec._exitResolve?.();
      readyResolve?.("error");
    });

    child.on("close", (code, signal) => {
      rec.exitCode = code ?? null;
      rec.stoppedAt = Date.now();
      if (rec.stoppedByCaller) {
        rec.status = "stopped";
      } else if (code !== 0) {
        rec.status = "error";
        rec.error = `Exited with code ${code}${signal ? ` (${signal})` : ""}`;
      } else {
        rec.status = "stopped";
      }
      this._appendServerLog(rec, "system", `Process exited (code=${code}, signal=${signal || "none"})`);
      cleanupAliasOnExit();
      this._syncServerResource(chat, rec);
      this._emit("preview_server", {
        chatId: chat.id,
        action: rec.status === "error" ? "error" : "stopped",
        server: this._formatServerView(rec),
      });
      rec._exitResolve?.();
      readyResolve?.("exit");
    });

    // Wait briefly (up to 2500ms) for either detected URL, listening TCP port, or early exit
    const deadline = Date.now() + 2500;
    const probeLoop = (async () => {
      while (Date.now() < deadline && !urlDetected && rec.status === "starting") {
        const ok = await probeTcpPort("127.0.0.1", rec.port, 120);
        if (ok && rec.status === "starting") {
          rec._portDetected = true;
          rec.status = "running";
          return "tcp";
        }
        await new Promise((r) => {
          const t = setTimeout(r, 120);
          t.unref?.();
        });
      }
      return "timeout";
    })();

    await Promise.race([
      readyPromise,
      probeLoop,
      new Promise((r) => {
        const t = setTimeout(r, 2600);
        t.unref?.();
      }),
    ]);

    if (rec._aliasQueue) {
      await rec._aliasQueue.catch(() => {});
    }

    if (rec.status === "starting" && !rec.stoppedByCaller && rec.child?.exitCode === null) {
      rec.status = "running";
    }

    this._syncServerResource(chat, rec);
    const view = this._formatServerView(rec);
    this._emit("preview_server", { chatId: chat.id, action: "started", server: view });
    return view;
  }

  async stopPreviewServer(chatId, serverId) {
    const rec = this._servers.get(serverId);
    if (!rec) return false;
    if (chatId && rec.chatId !== chatId) return false;

    rec.stoppedByCaller = true;

    if (rec.mode === "static" && rec.httpServer) {
      try {
        rec.httpServer.closeAllConnections?.();
      } catch {
        // Ignore
      }
      await new Promise((resolve) => {
        try {
          rec.httpServer.close(() => resolve());
        } catch {
          resolve();
        }
      });
      rec.httpServer = null;
      rec.status = "stopped";
      rec.stoppedAt = Date.now();
      this._appendServerLog(rec, "system", "Static preview server stopped");
    } else if (rec.child) {
      const pid = rec.child.pid;
      if (rec.child.exitCode === null && pid) {
        try {
          process.kill(-pid, "SIGTERM");
        } catch {
          try {
            rec.child.kill("SIGTERM");
          } catch {
            // Ignore
          }
        }
        await Promise.race([
          rec._exitPromise,
          new Promise((r) => {
            const t = setTimeout(r, 1500);
            t.unref?.();
          }),
        ]);
        if (rec.child.exitCode === null) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            try {
              rec.child.kill("SIGKILL");
            } catch {
              // Ignore
            }
          }
          await Promise.race([
            rec._exitPromise,
            new Promise((r) => {
              const t = setTimeout(r, 800);
              t.unref?.();
            }),
          ]);
        }
      }
      rec.status = "stopped";
      rec.stoppedAt = rec.stoppedAt || Date.now();
    } else {
      rec.status = "stopped";
      rec.stoppedAt = rec.stoppedAt || Date.now();
      if (rec.mode === "bind-port") {
        this._appendServerLog(rec, "system", "Port binding stopped");
      }
    }

    // Wait for any in-flight alias operation, close internal gateway, then remove ONLY the alias we registered
    if (rec._aliasQueue) {
      await rec._aliasQueue.catch(() => {});
    }
    if (rec.gateway) {
      const gw = rec.gateway;
      rec.gateway = null;
      rec.gatewayPort = 0;
      await gw.close().catch(() => {});
      this._appendServerLog(rec, "system", "Closed preview keep-alive gateway");
    }
    if (rec.portlessAlias) {
      const aliasToRemove = rec.portlessAlias;
      rec.portlessAlias = "";
      rec.portlessActive = false;
      await this.removePortlessAlias(aliasToRemove);
      this._appendServerLog(rec, "system", `Removed portless alias "${aliasToRemove}"`);
    }

    if (rec.chatRef) {
      this._syncServerResource(rec.chatRef, rec);
    }
    this._emit("preview_server", {
      chatId: rec.chatId,
      action: "stopped",
      server: this._formatServerView(rec),
    });
    return true;
  }

  async restartPreviewServer(chat, serverId, { fallbackCwd = "" } = {}) {
    const rec = this._servers.get(serverId);
    if (!rec || (chat?.id && rec.chatId !== chat.id)) {
      throw makeHttpError(`Preview server not found: ${serverId}`, 404);
    }
    const { cwd, command, mode, label, port, domain, forceUnsafe } = rec;
    await this.stopPreviewServer(chat.id, serverId);
    return this.startPreviewServer(chat, {
      cwd,
      command,
      mode,
      port: mode === "bind-port" ? port : undefined,
      domain,
      label,
      forceUnsafe,
      fallbackCwd,
      _reuseId: serverId,
    });
  }

  listPreviewServers(chatId = "") {
    const list = [];
    for (const rec of this._servers.values()) {
      if (chatId && rec.chatId !== chatId) continue;
      list.push(this._formatServerView(rec));
    }
    list.sort((a, b) => {
      const aRun = a.status === "running" || a.status === "starting" ? 1 : 0;
      const bRun = b.status === "running" || b.status === "starting" ? 1 : 0;
      if (bRun !== aRun) return bRun - aRun;
      return Number(b.startedAt || 0) - Number(a.startedAt || 0);
    });
    return list;
  }

  getPreviewServer(serverId) {
    const rec = this._servers.get(serverId);
    return rec ? this._formatServerView(rec) : null;
  }

  getPreviewServerLogs(chatId, serverId) {
    const rec = this._servers.get(serverId);
    if (!rec) return null;
    if (chatId && rec.chatId !== chatId) return null;
    return {
      serverId: rec.id,
      status: rec.status,
      url: rec.url,
      logs: rec.logs.slice(),
    };
  }

  async stopAllForChat(chatId) {
    const ids = [];
    for (const [id, rec] of this._servers.entries()) {
      if (rec.chatId === chatId) ids.push(id);
    }
    await Promise.allSettled(ids.map((id) => this.stopPreviewServer(chatId, id)));
    for (const id of ids) {
      this._servers.delete(id);
    }
    this._dismissedKeys.delete(chatId);
    this._bumpChatMutationVer(chatId);
    return ids.length;
  }

  async stopAll() {
    const entries = [...this._servers.entries()];
    await Promise.allSettled(entries.map(([id, rec]) => this.stopPreviewServer(rec.chatId, id)));
    this._servers.clear();
  }

  // MARK: - Evidence Files & Headless Snapshot

  async cleanupChatResourcesDir(chatId) {
    const rawId = String(chatId || "").trim();
    if (rawId) this._ensuredChatDirs.delete(path.join(this.resourcesBaseDir, rawId));
    return gcCleanupChatResourcesDir(this.resourcesBaseDir, rawId);
  }
  async pruneOrphanResourceDirs(activeChatIds = [], opts = {}) {
    return gcPruneOrphanResourceDirs(this.resourcesBaseDir, activeChatIds, opts);
  }
  _prepareEvidence(chat, payload = {}) {
    return prepareEvidenceWrite(chat, payload, { maxEvidenceBytes: MAX_EVIDENCE_BYTES, extByMime: EXT_BY_MIME, guessMimeType, imageExts: IMAGE_EXTS, videoExts: VIDEO_EXTS, makeError: makeHttpError });
  }
  saveEvidenceFile(chat, payload = {}) {
    const plan = this._prepareEvidence(chat, payload);
    const savedPath = path.join(this._chatResourceDir(chat.id), plan.safeFileName);
    fs.writeFileSync(savedPath, plan.bytes);
    const registered = this.registerExplicitResource(chat, { ...plan.record, path: savedPath }, { source: "snapshot" });
    if (plan.isAutoScreenshot) {
      pruneAutoScreenshotsSync(this.resourcesBaseDir, sanitizeChatId(chat.id), chat.resources, { protectFileName: plan.safeFileName, mutateResources: true });
    }
    return registered;
  }
  async saveEvidenceFileAsync(chat, payload = {}) {
    const plan = this._prepareEvidence(chat, payload);
    const dir = path.join(this.resourcesBaseDir, sanitizeChatId(chat.id));
    await fs.promises.mkdir(dir, { recursive: true });
    this._ensuredChatDirs.add(dir);
    const savedPath = path.join(dir, plan.safeFileName);
    await fs.promises.writeFile(savedPath, plan.bytes);
    const registered = this.registerExplicitResource(chat, { ...plan.record, path: savedPath }, { source: "snapshot" });
    if (plan.isAutoScreenshot) {
      await pruneAutoScreenshots(this.resourcesBaseDir, sanitizeChatId(chat.id), chat.resources, { protectFileName: plan.safeFileName, mutateResources: true });
    }
    return registered;
  }

  async captureUrlSnapshot(chat, { url = "", width = 1280, height = 800, title = "", linkedTestId = "" } = {}) {
    if (!chat || !chat.id) throw makeHttpError("Invalid chat", 400);
    const rawUrl = String(url || "").trim();
    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl);
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        throw new Error("Unsupported protocol");
      }
    } catch {
      throw makeHttpError(`Invalid snapshot URL: ${rawUrl}`, 400);
    }

    const chromeBin = findChromeBinary();
    if (!chromeBin) {
      throw makeHttpError("Google Chrome / Chromium binary not found for headless snapshot", 501);
    }

    const w = Math.max(320, Math.min(2560, Math.round(Number(width) || 1280)));
    const h = Math.max(240, Math.min(2560, Math.round(Number(height) || 800)));
    const tmpPng = path.join(os.tmpdir(), `workbench-snap-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.png`);

    try {
      const res = await execProcess(
        chromeBin,
        [
          "--headless",
          "--disable-gpu",
          `--screenshot=${tmpPng}`,
          `--window-size=${w},${h}`,
          "--virtual-time-budget=3000",
          parsedUrl.toString(),
        ],
        { timeoutMs: 25000 },
      );

      if (!fs.existsSync(tmpPng) || fs.statSync(tmpPng).size === 0) {
        throw makeHttpError(
          `Chrome headless snapshot failed (code=${res.code}): ${(res.stderr || "").slice(0, 240)}`,
          500,
        );
      }

      const buf = fs.readFileSync(tmpPng);
      const hostSlug = parsedUrl.host.replace(/[^a-zA-Z0-9.-]+/g, "_");
      const defaultTitle = `页面快照 · ${parsedUrl.host}${parsedUrl.pathname === "/" ? "" : parsedUrl.pathname}`.slice(
        0,
        100,
      );
      return this.saveEvidenceFile(chat, {
        name: `snapshot_${hostSlug}.png`,
        buffer: buf,
        mimeType: "image/png",
        kind: "evidence",
        title: String(title || "").trim() || defaultTitle,
        url: parsedUrl.toString(),
        summary: `${w}×${h} · ${parsedUrl.toString()}`,
        linkedTestId,
        meta: {
          pageUrl: parsedUrl.toString(),
          width: w,
          height: h,
          captureMode: "chrome_headless",
        },
      });
    } finally {
      try {
        fs.rmSync(tmpPng, { force: true });
      } catch {
        // Ignore cleanup error
      }
    }
  }

  _archiveCtx(extraVolatileRoots = []) { return { brainDirs: this.brainDirs, resourcesBaseDir: this.resourcesBaseDir, attachmentsDir: this.attachmentsDir, worktreesDir: path.join(this.rootDir, "state", "worktrees"), extraVolatileRoots, sanitizeChatId }; }
  archiveResourcesForDirs(chat, targetDirs = []) { const res = archiveChatResourcesBeforeDirRemoval(chat, targetDirs, this._archiveCtx(targetDirs)); if (res.changed && chat?.id) { this._bumpChatMutationVer(chat.id); this._emit("resource_updated", { chatId: chat.id, resources: chat.resources }); } return res; }
  resolveArchivedFallbackPath(chat, targetPath) { return resolveArchivedMediaFallback(chat, targetPath, { resourcesBaseDir: this.resourcesBaseDir, sanitizeChatId }); }
  resolveResourceFile(chatId, fileName) {
    const cid = String(chatId || "").trim();
    const fname = String(fileName || "").trim();
    if (!isSafeSegment(cid) || !isSafeSegment(fname)) return null;

    const chatDir = canonicalizePath(path.join(this.resourcesBaseDir, cid));
    const target = canonicalizePath(path.join(chatDir, fname));
    if (!isPathInsideRoot(target, chatDir) || target === chatDir) return null;

    let stat;
    try {
      stat = fs.statSync(target);
      if (!stat.isFile()) return null;
    } catch {
      return null;
    }

    return {
      filePath: target,
      mimeType: guessMimeType(path.extname(fname).toLowerCase()),
      size: Number(stat.size || 0),
    };
  }

  computeResourceSummary(chat) {
    const visible = (Array.isArray(chat?.resources) ? chat.resources : []).filter((r) => r && !r.hidden);
    let docs = 0;
    let tests = 0;
    let testsFailed = 0;
    let browsers = 0;
    let evidence = 0;
    let primaryTotal = 0;
    let secondaryTotal = 0;

    for (const r of visible) {
      if ((r.tier || classifyResourceTier(r)) === "primary") primaryTotal++;
      else secondaryTotal++;
      if (r.kind === "doc") docs++;
      else if (r.kind === "test") {
        tests++;
        if (r.status === "failed") testsFailed++;
      } else if (r.kind === "browser") browsers++;
      else if (r.kind === "evidence") evidence++;
    }

    const runningServers = chat?.id
      ? this.listPreviewServers(chat.id).filter((s) => s.status === "running" || s.status === "starting").length
      : 0;

    return {
      total: visible.length,
      primaryTotal,
      secondaryTotal,
      docs,
      tests,
      testsFailed,
      browsers,
      evidence,
      runningServers,
    };
  }
}
