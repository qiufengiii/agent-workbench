#!/usr/bin/env node
/**
 * Public-release safety gate scanner.
 *
 * Scans all non-gitignored repository files (via `git ls-files` when inside a
 * Git repository, or a built-in `.gitignore` parser otherwise) and blocks:
 *   - company-internal domains, toolchains, and codenames
 *   - personal / colleague names, numeric user/group IDs, and local user paths
 *   - private desktop protocol & legacy brand identifiers
 *   - unreleased internal model codenames
 *   - private keys and common API credentials
 *
 * Sensitive token signatures are stored as irreversible one-way SHA-256
 * fingerprints so this script itself contains zero proprietary strings and
 * passes its own self-scan without exemptions.
 */
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, "..");

const HASH_DOMAIN_PREFIX = "public-safety-v1:";
const MAX_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB per text file

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".icns",
  ".bmp",
  ".tiff",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".bz2",
  ".xz",
  ".7z",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".mp3",
  ".mp4",
  ".mov",
  ".avi",
  ".wav",
  ".sqlite",
  ".sqlite3",
  ".db",
  ".bin",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".node",
  ".wasm",
  ".ins",
]);

/**
 * One-way SHA-256 (96-bit prefix) fingerprints grouped by safety category.
 * Constructed strictly from irreversible digests so zero restricted literals
 * exist anywhere in this public scanner.
 */
const FINGERPRINT_GROUPS = Object.freeze({
  "company-internal": [
    "bdc1f083c4373ffb2007c1e9",
    "2f0220f5c9386bcb79f0646e",
    "7481b40b665b57c54566b45c",
    "4e895c9f42eb9f042cae5d1c",
    "fec004c4149e9dbdfeca45d5",
    "3dc74d8e32546edcb4c12c8d",
    "41231f106a9aa92e0ded47ba",
    "ed6575205ab3e5e1d2fdfdc6",
    "fbb98af9e4b71566dc675683",
    "e6da57f2ac636ac715b9f3d1",
    "67aa08ddd0b08a05aebffa3d",
    "e5ea6dadaa93e1c202b0b7e5",
    "ba5a0ba5603551c0d5646137",
    "b4ff4fafa6a6014c2a58ed02",
    "e5ac23b4e4ec9a2f5a9f429a",
    "21dd8832110e83228c54c888",
    "8f63032d1856b503da754e20",
    "7593323a5e6d6e6b2548bc2c",
    "663bcfaa5ffa34dea40f589e",
    "9e5ee671b21eece8fbaa482e",
  ],
  "personal-identity": [
    "094e8d901fac293536d48490",
    "0cb04f24f321b07306a3cf1f",
    "2cc0ba54d3a5d27d5221bf25",
    "1ce6c927e8c15653e47c6fe1",
    "c59441f55cbee29f66b19394",
    "5aaa6b24dd805b0f5470f5e7",
    "523a5768d4ed2de8dd559b07",
    "45265e970f1b0a2930bade07",
    "d64ba7fc05c4fcf7bb6e3940",
    "f361428030d49f91d9362a4e",
    "37581430f6a7dd34812768dd",
    "ff4bb742a40c45e7fc1ce0be",
    "b8c2e9995f9a9708b525008e",
    "9402badcd32d42b91d516880",
    "7e033a0f73fece32343da370",
    "00eb8ad8121e1af197befa5e",
  ],
  "internal-protocol": [
    "6ae76a6265ece1f07aaca57b",
    "c482444d9c9fea8b1bf338f1",
    "6e34aaf8e4a467f12b94005f",
    "a1696c3e5db3d5da3e191893",
    "783e73cd857081d51ee6857d",
    "f810242f2e813fdc7f7d209f",
    "60a6acd45405d1bca45c3052",
    "a74e65d24e00b1dd1858c888",
    "141c53bbe0f436d5235d49f3",
    "a71da62c95de7ca60e1e1263",
    "37cd489489fedfe227729cd9",
    "eeea9a4f4dd59f3050aac74d",
    "c7c40722dbc436cd76697bc9",
    "333f73ba1736575a623e67c6",
    "6a4cda9f659563abf096c1d6",
    "b39320cda32791077e297815",
    "39e44f5be94fcd479450aeca",
    "6024d4f25b592fa141c0c473",
    "21db7a3793ff6abd81f613ee",
    "d4f21659d30ecbb7b7c16497",
    "8507e32a629a24b358aac034",
    "550d542e3da4d65f1e8c71d1",
    "aec0f45690c54cc8018029d8",
  ],
  "unreleased-model": [
    "03671d5b17770bae0bf121d4",
    "e27099699ece756f6d2d4de4",
    "a23463451a3087793ad931ce",
    "5f14907cad10190c79da5020",
    "2c91df8a916c5e8aada4774a",
  ],
});

const FINGERPRINT_MAP = new Map();
for (const [category, digests] of Object.entries(FINGERPRINT_GROUPS)) {
  for (const digest of digests) {
    FINGERPRINT_MAP.set(digest, category);
  }
}

const SAFE_LOCAL_PATH_USERS = new Set([
  "user",
  "username",
  "your-user",
  "your_user",
  "yourname",
  "your-name",
  "you",
  "me",
  "alice",
  "bob",
  "charlie",
  "dev",
  "developer",
  "demo",
  "example",
  "sample",
  "test",
  "tester",
  "runner",
  "ubuntu",
  "linux",
  "macos",
  "admin",
  "root",
  "node",
  "vscode",
  "ci",
  "placeholder",
  "local",
]);

const LOCAL_USER_PATH_RE =
  /(?:^|[\s"'`(=:,;\[{/])((?:\/Users\/|\/home\/|C:\\{1,2}Users\\{1,2})([A-Za-z0-9._-]+)(?=[/\\"'`\s),;\]}]|$))/g;

const SECRET_RULES = Object.freeze([
  {
    id: "private-key-header",
    category: "secret-credential",
    re: new RegExp("-----" + "BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY-----", "g"),
    redact: () => "[REDACTED PRIVATE KEY HEADER]",
  },
  {
    id: "github-classic-token",
    category: "secret-credential",
    re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
    redact: (m) => `${m.slice(0, 6)}...[REDACTED]`,
  },
  {
    id: "github-fine-grained-token",
    category: "secret-credential",
    re: /\bgithub_pat_[A-Za-z0-9_]{24,}\b/g,
    redact: (m) => `${m.slice(0, 12)}...[REDACTED]`,
  },
  {
    id: "gitlab-personal-access-token",
    category: "secret-credential",
    re: /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
    redact: (m) => `${m.slice(0, 8)}...[REDACTED]`,
  },
  {
    id: "npm-access-token",
    category: "secret-credential",
    re: /\bnpm_[A-Za-z0-9]{30,}\b/g,
    redact: (m) => `${m.slice(0, 6)}...[REDACTED]`,
  },
  {
    id: "huggingface-token",
    category: "secret-credential",
    re: /\bhf_[A-Za-z0-9]{30,}\b/g,
    redact: (m) => `${m.slice(0, 5)}...[REDACTED]`,
  },
  {
    id: "pypi-token",
    category: "secret-credential",
    re: /\bpypi-[A-Za-z0-9_-]{32,}\b/g,
    redact: (m) => `${m.slice(0, 7)}...[REDACTED]`,
  },
  {
    id: "aws-access-key",
    category: "secret-credential",
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    redact: (m) => `${m.slice(0, 6)}...[REDACTED]`,
  },
  {
    id: "google-api-key",
    category: "secret-credential",
    re: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    redact: (m) => `${m.slice(0, 6)}...[REDACTED]`,
  },
  {
    id: "anthropic-or-openai-key",
    category: "secret-credential",
    re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}\b/g,
    redact: (m) => `${m.slice(0, 8)}...[REDACTED]`,
  },
  {
    id: "slack-token",
    category: "secret-credential",
    re: /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/g,
    redact: (m) => `${m.slice(0, 6)}...[REDACTED]`,
  },
  {
    id: "hardcoded-jwt",
    category: "secret-credential",
    re: /\beyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/g,
    redact: () => "eyJ...[REDACTED JWT]",
  },
]);

const hashCache = new Map();
function fingerprint(token) {
  const key = token.toLowerCase();
  let digest = hashCache.get(key);
  if (digest === undefined) {
    digest = crypto
      .createHash("sha256")
      .update(`${HASH_DOMAIN_PREFIX}${key}`)
      .digest("hex")
      .slice(0, 24);
    if (hashCache.size > 80000) {
      hashCache.clear();
    }
    hashCache.set(key, digest);
  }
  return digest;
}

function splitCamelAndDigits(part) {
  if (!part) return [];
  const normalized = part
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([A-Za-z])([0-9])/g, "$1 $2")
    .replace(/([0-9])([A-Za-z])/g, "$1 $2");
  return normalized.split(" ").filter(Boolean);
}

/**
 * Check a single text line (or file path) against all safety rules.
 * Returns an array of `{ category, match }` findings.
 */
export function scanTextLine(line) {
  const text = String(line ?? "");
  if (!text) return [];

  const findings = [];
  const seenKey = new Set();
  const addFinding = (category, match) => {
    const k = `${category}:${String(match).toLowerCase()}`;
    if (seenKey.has(k)) return;
    seenKey.add(k);
    findings.push({ category, match });
  };

  const checkToken = (candidate, displayText = candidate) => {
    if (!candidate || candidate.length < 2) return;
    const cat = FINGERPRINT_MAP.get(fingerprint(candidate));
    if (cat) {
      addFinding(cat, displayText);
    }
  };

  // 1. ASCII identifier & compound-token fingerprinting
  const asciiMatches = text.match(/[A-Za-z0-9_.-]{2,}/g);
  if (asciiMatches) {
    for (const raw of asciiMatches) {
      checkToken(raw, raw);

      const sepParts = raw.split(/[^A-Za-z0-9]+/).filter(Boolean);
      for (let i = 0; i < sepParts.length; i++) {
        checkToken(sepParts[i], sepParts[i]);
        for (let n = 2; n <= 4 && i + n <= sepParts.length; n++) {
          const slice = sepParts.slice(i, i + n);
          const hyphen = slice.join("-");
          checkToken(hyphen, hyphen);
          const under = slice.join("_");
          checkToken(under, under);
          const dot = slice.join(".");
          checkToken(dot, dot);
          const concat = slice.join("");
          checkToken(concat, slice.join(""));
        }
      }

      const atoms = [];
      for (const sp of sepParts) {
        const pieces = splitCamelAndDigits(sp);
        if (pieces.length > 1) {
          atoms.push(...pieces);
        } else if (sp) {
          atoms.push(sp);
        }
      }
      if (atoms.length > 1) {
        for (let i = 0; i < atoms.length; i++) {
          checkToken(atoms[i], atoms[i]);
          for (let n = 2; n <= 4 && i + n <= atoms.length; n++) {
            const slice = atoms.slice(i, i + n);
            const concat = slice.join("");
            checkToken(concat, concat);
            const hyphen = slice.join("-");
            checkToken(hyphen, hyphen);
            const under = slice.join("_");
            checkToken(under, under);
          }
        }
      }
    }
  }

  // 1b. Colon-namespaced protocol/service identifiers (e.g. "ns:serviceName")
  const colonMatches = text.match(/[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+/g);
  if (colonMatches) {
    for (const raw of colonMatches) {
      checkToken(raw, raw);
    }
  }

  // 1c. Whitespace-separated multi-word phrase fingerprinting (catches spaced legacy brand names)
  const phraseRuns = text.match(/[A-Za-z0-9_-]+(?:[ \t]+[A-Za-z0-9_-]+)+/g);
  if (phraseRuns) {
    for (const run of phraseRuns) {
      const words = run.split(/[ \t_-]+/).filter(Boolean);
      if (words.length < 2) continue;
      for (let i = 0; i < words.length; i++) {
        for (let n = 2; n <= 4 && i + n <= words.length; n++) {
          const phrase = words.slice(i, i + n).join(" ");
          checkToken(phrase, phrase);
        }
      }
    }
  }

  // 2. CJK 2-gram and 3-gram fingerprinting (catches unspaced Chinese names)
  const cjkRuns = text.match(/[\u4e00-\u9fff]{2,}/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      for (const len of [2, 3]) {
        for (let i = 0; i + len <= run.length; i++) {
          const sub = run.slice(i, i + len);
          checkToken(sub, sub);
        }
      }
    }
  }

  // 3. Hardcoded local OS home paths (excluding safe placeholder names)
  LOCAL_USER_PATH_RE.lastIndex = 0;
  let pathMatch;
  while ((pathMatch = LOCAL_USER_PATH_RE.exec(text)) !== null) {
    const fullPath = pathMatch[1];
    const userSeg = String(pathMatch[2] || "").trim().toLowerCase();
    if (!userSeg || SAFE_LOCAL_PATH_USERS.has(userSeg)) continue;
    // Allow ellipsis / punctuation-only placeholders like /Users/... or template placeholders like <user> / ${USER}
    if (!/[a-z0-9]/.test(userSeg)) continue;
    if (userSeg.startsWith("<") || userSeg.startsWith("$") || userSeg.startsWith("{")) continue;
    addFinding("local-user-path", fullPath);
  }

  // 4. Private keys & common API tokens
  for (const rule of SECRET_RULES) {
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(text)) !== null) {
      const val = m[0];
      // Ignore obvious synthetic documentation placeholders like sk-xxxx... or sk-your-api-key
      if (/^(?:sk-|ghp_|AIza|glpat-|npm_|hf_|pypi-)([x0a-f])\1{10,}$/i.test(val)) continue;
      if (/(?:your[_-]?token|your[_-]?api[_-]?key|placeholder[_-]?key|fake[_-]?key|dummy[_-]?key)/i.test(val)) continue;
      addFinding(rule.category, rule.redact(val));
    }
  }

  return findings;
}

// ==================== .gitignore Parsing & File Discovery ====================

function globToRegExp(pattern) {
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
          continue;
        }
        out += ".*";
        i += 2;
        continue;
      }
      out += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    if ("\\^$+?.()|[]{}".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
    i += 1;
  }
  return new RegExp(`^${out}$`);
}

export function parseGitignoreContent(content, baseRelDir = "") {
  const rules = [];
  const lines = String(content || "").split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    let negated = false;
    let pattern = trimmed;
    if (pattern.startsWith("!")) {
      negated = true;
      pattern = pattern.slice(1);
    }
    if (!pattern) continue;

    const dirOnly = pattern.endsWith("/");
    if (dirOnly) {
      pattern = pattern.replace(/\/+$/, "");
    }
    if (!pattern) continue;

    const anchored = pattern.startsWith("/") || pattern.includes("/");
    if (pattern.startsWith("/")) {
      pattern = pattern.slice(1);
    }

    const basePrefix = baseRelDir ? `${baseRelDir.replace(/\/+$/, "")}/` : "";
    const fullPattern = anchored ? `${basePrefix}${pattern}` : pattern;
    const regex = globToRegExp(fullPattern);

    rules.push({
      raw: trimmed,
      negated,
      dirOnly,
      anchored,
      basePrefix,
      regex,
    });
  }
  return rules;
}

function matchesGitignoreRule(rule, relPath, isDir) {
  const cleanRel = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (rule.basePrefix && !cleanRel.startsWith(rule.basePrefix)) {
    return false;
  }

  if (rule.dirOnly) {
    if (rule.anchored) {
      if (isDir && rule.regex.test(cleanRel)) return true;
      // Also match any descendant inside an ignored directory
      const parts = cleanRel.split("/");
      for (let i = 1; i < parts.length; i++) {
        const ancestor = parts.slice(0, i).join("/");
        if (rule.regex.test(ancestor)) return true;
      }
      return false;
    }
    const parts = cleanRel.split("/");
    const limit = isDir ? parts.length : parts.length - 1;
    for (let i = 0; i < limit; i++) {
      if (rule.regex.test(parts[i])) return true;
    }
    return false;
  }

  if (rule.anchored) {
    if (rule.regex.test(cleanRel)) return true;
    const parts = cleanRel.split("/");
    for (let i = 1; i < parts.length; i++) {
      if (rule.regex.test(parts.slice(0, i).join("/"))) return true;
    }
    return false;
  }
  const baseName = path.posix.basename(cleanRel);
  if (rule.regex.test(baseName) || rule.regex.test(cleanRel)) return true;
  const parts = cleanRel.split("/");
  for (let i = 0; i < parts.length - 1; i++) {
    if (rule.regex.test(parts[i])) return true;
  }
  return false;
}

export function isIgnoredByRules(rules, relPath, isDir) {
  let ignored = false;
  for (const rule of rules) {
    if (matchesGitignoreRule(rule, relPath, isDir)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

function listFilesViaGit(rootDir) {
  try {
    const topLevelRaw = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: rootDir,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    })
      .toString("utf8")
      .trim();
    if (!topLevelRaw) return null;
    // Only use git-ls-files when rootDir itself is the Git repository root so
    // an unrelated ancestor .git directory cannot hijack a non-Git subfolder scan.
    if (fs.realpathSync(topLevelRaw) !== fs.realpathSync(rootDir)) {
      return null;
    }
  } catch {
    return null;
  }

  try {
    const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: rootDir,
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 16 * 1024 * 1024,
      timeout: 15000,
    });
    const seen = new Set();
    const relFiles = out
      .toString("utf8")
      .split("\0")
      .map((f) => f.trim().replace(/\\/g, "/"))
      .filter(Boolean)
      .filter((rel) => {
        if (rel === ".git" || rel.startsWith(".git/")) return false;
        if (seen.has(rel)) return false;
        seen.add(rel);
        const abs = path.join(rootDir, rel);
        try {
          return fs.lstatSync(abs).isFile();
        } catch {
          return false;
        }
      });
    return relFiles.sort();
  } catch {
    return null;
  }
}

function walkNonIgnoredFiles(rootDir) {
  const results = [];
  const rootGitignorePath = path.join(rootDir, ".gitignore");
  const rootRules = fs.existsSync(rootGitignorePath)
    ? parseGitignoreContent(fs.readFileSync(rootGitignorePath, "utf8"), "")
    : [];

  const walk = (absDir, relDir, activeRules) => {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    let rules = activeRules;
    if (relDir) {
      const nestedGi = path.join(absDir, ".gitignore");
      if (fs.existsSync(nestedGi)) {
        try {
          rules = [...activeRules, ...parseGitignoreContent(fs.readFileSync(nestedGi, "utf8"), relDir)];
        } catch {
          // Ignore unreadable nested .gitignore
        }
      }
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      const absPath = path.join(absDir, entry.name);
      if (entry.isSymbolicLink()) continue;

      const isDir = entry.isDirectory();
      if (isIgnoredByRules(rules, relPath, isDir)) {
        continue;
      }

      if (isDir) {
        walk(absPath, relPath, rules);
      } else if (entry.isFile()) {
        results.push(relPath);
      }
    }
  };

  walk(rootDir, "", rootRules);
  return results;
}

function isLikelyBinaryFile(absPath) {
  const ext = path.extname(absPath).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) return true;
  let fd;
  try {
    fd = fs.openSync(absPath, "r");
    const buf = Buffer.alloc(4096);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) return true;
    }
    return false;
  } catch {
    return true;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
}

export function scanFile(rootDir, relPath) {
  const absPath = path.join(rootDir, relPath);
  const violations = [];

  // Check relative file path itself for restricted identifiers
  const pathFindings = scanTextLine(relPath);
  for (const f of pathFindings) {
    violations.push({ line: 0, category: f.category, match: f.match, snippet: `[path] ${relPath}` });
  }

  let stat;
  try {
    stat = fs.statSync(absPath);
  } catch {
    return { skipped: true, violations };
  }
  if (!stat.isFile() || stat.size > MAX_FILE_BYTES || isLikelyBinaryFile(absPath)) {
    return { skipped: true, violations };
  }

  let content;
  try {
    content = fs.readFileSync(absPath, "utf8");
  } catch {
    return { skipped: true, violations };
  }

  const lines = content.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const lineFindings = scanTextLine(line);
    if (lineFindings.length === 0) continue;
    const clipped = line.trim().slice(0, 140);
    for (const f of lineFindings) {
      violations.push({
        line: idx + 1,
        category: f.category,
        match: f.match,
        snippet: f.category === "secret-credential" ? f.match : clipped,
      });
    }
  }

  return { skipped: false, violations };
}

const GIT_AUTHOR_BLOCKED_CATEGORIES = new Set(["company-internal", "internal-protocol", "personal-identity"]);
const CORP_EMAIL_DOMAIN_RE = /@[^@\s]*\.corp\.[^@\s]+/i;

function readGitConfigValue(rootDir, key) {
  try {
    return execFileSync("git", ["config", "--get", key], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }).trim();
  } catch {
    return "";
  }
}

export function checkGitAuthor({ rootDir = DEFAULT_ROOT, env = process.env } = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const configName = readGitConfigValue(resolvedRoot, "user.name");
  const configEmail = readGitConfigValue(resolvedRoot, "user.email");

  const authorName = String(env?.GIT_AUTHOR_NAME || "").trim() || configName;
  const authorEmail = String(env?.GIT_AUTHOR_EMAIL || "").trim() || configEmail;
  const committerName = String(env?.GIT_COMMITTER_NAME || "").trim() || configName;
  const committerEmail = String(env?.GIT_COMMITTER_EMAIL || "").trim() || configEmail;

  const fieldsToCheck = [
    { field: "user.name", value: authorName, isEmail: false },
    { field: "user.email", value: authorEmail, isEmail: true },
  ];
  if (committerName && committerName !== authorName) {
    fieldsToCheck.push({ field: "committer.name", value: committerName, isEmail: false });
  }
  if (committerEmail && committerEmail !== authorEmail) {
    fieldsToCheck.push({ field: "committer.email", value: committerEmail, isEmail: true });
  }

  const violations = [];
  for (const { field, value, isEmail } of fieldsToCheck) {
    if (!value) continue;
    const findings = scanTextLine(value).filter((f) => GIT_AUTHOR_BLOCKED_CATEGORIES.has(f.category));
    for (const f of findings) {
      violations.push({
        field,
        value,
        category: f.category,
        match: f.match,
      });
    }
    if (isEmail && CORP_EMAIL_DOMAIN_RE.test(value)) {
      violations.push({
        field,
        value,
        category: "company-internal",
        match: value.match(CORP_EMAIL_DOMAIN_RE)?.[0] || "corp-email",
      });
    }
  }

  return {
    checked: true,
    ok: violations.length === 0,
    authorName,
    authorEmail,
    committerName,
    committerEmail,
    violations,
  };
}

export function runPublicSafetyScan({ rootDir = DEFAULT_ROOT, files = null, checkGitAuthor: shouldCheckGitAuthor = false } = {}) {
  const resolvedRoot = path.resolve(rootDir);
  let targetFiles;
  let discoveryMode = "explicit";

  if (Array.isArray(files) && files.length > 0) {
    targetFiles = files.map((f) =>
      path.isAbsolute(f) ? path.relative(resolvedRoot, f).replace(/\\/g, "/") : String(f).replace(/\\/g, "/"),
    );
  } else {
    const gitFiles = listFilesViaGit(resolvedRoot);
    if (gitFiles !== null) {
      discoveryMode = "git-ls-files";
      // git ls-files --cached --others --exclude-standard already skips all
      // untracked .gitignore entries while preserving any tracked (--cached)
      // files that would actually be pushed to a remote repository.
      targetFiles = gitFiles;
    } else {
      discoveryMode = "gitignore-walk";
      targetFiles = walkNonIgnoredFiles(resolvedRoot);
    }
  }

  const violationsByFile = {};
  let scannedFiles = 0;
  let skippedBinaryOrLarge = 0;
  let totalViolations = 0;

  for (const rel of targetFiles) {
    const res = scanFile(resolvedRoot, rel);
    if (res.skipped) skippedBinaryOrLarge++;
    else scannedFiles++;
    if (res.violations.length > 0) {
      violationsByFile[rel] = res.violations;
      totalViolations += res.violations.length;
    }
  }

  const gitAuthor = shouldCheckGitAuthor ? checkGitAuthor({ rootDir: resolvedRoot }) : null;
  const authorOk = gitAuthor ? gitAuthor.ok : true;

  return {
    ok: totalViolations === 0 && authorOk,
    rootDir: resolvedRoot,
    discoveryMode,
    totalCandidateFiles: targetFiles.length,
    scannedFiles,
    skippedBinaryOrLarge,
    violatingFileCount: Object.keys(violationsByFile).length,
    totalViolations,
    violationsByFile,
    ...(gitAuthor ? { gitAuthor } : {}),
  };
}

function parseCliArgs(argv) {
  const opts = { rootDir: DEFAULT_ROOT, json: false, checkGitAuthor: false, files: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--check-git-author") {
      opts.checkGitAuthor = true;
    } else if (arg === "--root") {
      if (i + 1 >= argv.length) throw new Error("--root requires a directory path");
      opts.rootDir = path.resolve(argv[++i]);
    } else if (arg === "--files") {
      if (i + 1 >= argv.length) throw new Error("--files requires a comma-separated list");
      opts.files.push(
        ...argv[++i]
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (!arg.startsWith("-")) {
      opts.files.push(arg);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function printReport(report) {
  if (report.ok) {
    const authorSuffix = report.gitAuthor?.checked ? ", git-author=ok" : "";
    console.log(
      `[public-safety] PASS: scanned ${report.scannedFiles} files (${report.skippedBinaryOrLarge} binary/large skipped, mode=${report.discoveryMode}${authorSuffix}) — 0 violations found.`,
    );
    return;
  }

  if (report.totalViolations > 0) {
    console.error(
      `[public-safety] FAIL: found ${report.totalViolations} violation(s) across ${report.violatingFileCount} file(s) (scanned ${report.scannedFiles} files, mode=${report.discoveryMode}):\n`,
    );

    for (const [filePath, items] of Object.entries(report.violationsByFile)) {
      console.error(`  ${filePath} (${items.length}):`);
      for (const item of items) {
        const loc = item.line > 0 ? `L${item.line}` : "PATH";
        console.error(`    - ${loc} [${item.category}] "${item.match}"`);
      }
      console.error("");
    }
  }

  if (report.gitAuthor?.checked && !report.gitAuthor.ok) {
    console.error(
      `[public-safety] FAIL: git commit author identity matched restricted company/personal identity (${report.gitAuthor.violations.length} violation(s)):\n`,
    );
    for (const item of report.gitAuthor.violations) {
      console.error(`  - ${item.field} [${item.category}] "${item.match}" (configured: "${item.value}")`);
    }
    console.error("");
    console.error(
      "  Configure an independent open-source Git identity for this repository before committing:",
    );
    console.error(
      '    git config user.name "YourGitHubName" && git config user.email "your-personal@users.noreply.github.com"',
    );
    console.error("");
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(
        `Usage: node scripts/check-public-safety.mjs [--root <dir>] [--files <a,b>] [--check-git-author] [--json] [file ...]`,
      );
      process.exit(0);
    }
    const report = runPublicSafetyScan({
      rootDir: opts.rootDir,
      files: opts.files.length > 0 ? opts.files : null,
      checkGitAuthor: opts.checkGitAuthor,
    });
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printReport(report);
    }
    process.exitCode = report.ok ? 0 : 1;
  } catch (err) {
    console.error(`[public-safety] ERROR: ${err?.message || String(err)}`);
    process.exitCode = 2;
  }
}
