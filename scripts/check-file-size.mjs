#!/usr/bin/env node
/**
 * File-size ratchet gate.
 * Scans src/, scripts/, plugins/, and macos/ for source files, enforces a hard
 * 500-line limit on new files, and allows historical oversized files recorded in
 * scripts/file-size-allowances.json to shrink only (never grow).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(__dirname, "..");
export const DEFAULT_ALLOWANCES_REL = path.posix.join("scripts", "file-size-allowances.json");
export const DEFAULT_MAX_LINES = 500;
export const SCAN_DIRS = Object.freeze(["src", "scripts", "plugins", "macos"]);
export const SCAN_EXTENSIONS = Object.freeze([".mjs", ".js", ".css", ".swift", ".c", ".h", ".sh", ".py"]);
export const EXCLUDED_DIR_NAMES = new Set(["node_modules", "dist", "state", ".dev-runtime", "vendor", "test", "tests", ".git"]);
// One-way SHA-256 prefixes (domain: "wb-exclude-v1:") for proprietary SDK directories so public-safety scans stay clean.
export const EXCLUDED_DIR_FINGERPRINTS = new Set(["d86cc07645636c4c45719ba3"]);

const EXT_SET = new Set(SCAN_EXTENSIONS);
const TEST_FILE_RE = /\.test\.[^/]+$/i;

function fingerprintDirName(name) {
  return crypto.createHash("sha256").update(`wb-exclude-v1:${String(name || "").toLowerCase()}`).digest("hex").slice(0, 24);
}

export function countLines(text) {
  const s = String(text ?? "");
  if (!s) return 0;
  const parts = s.split(/\r?\n/);
  return s.endsWith("\n") ? parts.length - 1 : parts.length;
}

export function countFileLines(absPath) {
  return countLines(fs.readFileSync(absPath, "utf8"));
}

export function shouldExcludeRelPath(relPath, isDir = false, { excludedDirFingerprints = EXCLUDED_DIR_FINGERPRINTS } = {}) {
  const clean = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!clean) return false;
  const parts = clean.split("/").filter(Boolean);
  const dirParts = isDir ? parts : parts.slice(0, -1);
  if (dirParts.some((seg) => EXCLUDED_DIR_NAMES.has(seg) || (excludedDirFingerprints?.size > 0 && excludedDirFingerprints.has(fingerprintDirName(seg))))) return true;
  return !isDir && TEST_FILE_RE.test(parts[parts.length - 1] || "");
}

export function scanFileSizes({ rootDir = DEFAULT_ROOT, scanDirs = SCAN_DIRS, extensions = SCAN_EXTENSIONS } = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const extSet = extensions === SCAN_EXTENSIONS ? EXT_SET : new Set(extensions);
  const results = [];
  const walk = (absDir, relDir) => {
    let entries;
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      const absPath = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        if (!shouldExcludeRelPath(relPath, true)) walk(absPath, relPath);
      } else if (entry.isFile() && !shouldExcludeRelPath(relPath, false) && extSet.has(path.extname(entry.name).toLowerCase())) {
        results.push({ path: relPath, lines: countFileLines(absPath) });
      }
    }
  };
  for (const dir of scanDirs) {
    const absTop = path.join(resolvedRoot, dir);
    try { if (!fs.statSync(absTop).isDirectory()) continue; } catch { continue; }
    walk(absTop, dir.replace(/\\/g, "/").replace(/\/+$/, ""));
  }
  return results.sort((a, b) => a.path.localeCompare(b.path));
}

export function loadAllowances(allowancesPath) {
  if (!allowancesPath || !fs.existsSync(allowancesPath)) {
    return { exists: false, maxLines: DEFAULT_MAX_LINES, files: {} };
  }
  const raw = JSON.parse(fs.readFileSync(allowancesPath, "utf8"));
  const maxLines = Number.isFinite(Number(raw?.maxLines)) && Number(raw.maxLines) > 0 ? Math.floor(Number(raw.maxLines)) : DEFAULT_MAX_LINES;
  const files = {};
  if (raw?.files && typeof raw.files === "object" && !Array.isArray(raw.files)) {
    for (const [key, val] of Object.entries(raw.files)) {
      const normKey = key.replace(/\\/g, "/").replace(/^\/+/, "");
      const num = Math.floor(Number(val));
      if (normKey && Number.isFinite(num) && num > 0) files[normKey] = num;
    }
  }
  return { exists: true, maxLines, files };
}

export function evaluateFileSizes({ entries, allowances = {}, maxLines = DEFAULT_MAX_LINES } = {}) {
  const limit = Math.max(1, Math.floor(Number(maxLines) || DEFAULT_MAX_LINES));
  const baseline = allowances && typeof allowances === "object" ? allowances : {};
  const scannedMap = new Map(entries.map((e) => [e.path, e.lines]));
  const violations = [];
  const shrunk = [];
  const removed = [];
  const nextFiles = {};
  for (const { path: relPath, lines } of entries) {
    const allowed = Object.prototype.hasOwnProperty.call(baseline, relPath) ? baseline[relPath] : null;
    if (allowed !== null) {
      if (lines > allowed) {
        violations.push({ type: "grew", path: relPath, lines, limit: allowed, delta: lines - allowed });
        nextFiles[relPath] = allowed;
      } else if (lines <= limit) {
        shrunk.push({ path: relPath, lines, previousLimit: allowed, resolved: true });
      } else if (lines < allowed) {
        shrunk.push({ path: relPath, lines, previousLimit: allowed, resolved: false });
        nextFiles[relPath] = lines;
      } else {
        nextFiles[relPath] = allowed;
      }
    } else if (lines > limit) {
      violations.push({ type: "new_oversized", path: relPath, lines, limit, delta: lines - limit });
    }
  }
  for (const [relPath, allowed] of Object.entries(baseline)) {
    if (!scannedMap.has(relPath)) removed.push({ path: relPath, previousLimit: allowed });
  }
  const sortedNextFiles = Object.fromEntries(Object.keys(nextFiles).sort((a, b) => a.localeCompare(b)).map((k) => [k, nextFiles[k]]));
  return { ok: violations.length === 0, maxLines: limit, violations, shrunk, removed, nextFiles: sortedNextFiles };
}

export function writeAllowances(allowancesPath, { maxLines = DEFAULT_MAX_LINES, files = {} }) {
  fs.mkdirSync(path.dirname(allowancesPath), { recursive: true });
  const sorted = Object.fromEntries(Object.keys(files).sort((a, b) => a.localeCompare(b)).map((k) => [k, files[k]]));
  fs.writeFileSync(allowancesPath, `${JSON.stringify({ maxLines, files: sorted }, null, 2)}\n`, "utf8");
}

function parseCliArgs(argv) {
  const opts = { rootDir: DEFAULT_ROOT, allowancesPath: "", maxLines: null, update: false, init: false, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--root" && argv[i + 1]) opts.rootDir = path.resolve(argv[++i]);
    else if (arg === "--allowances" && argv[i + 1]) opts.allowancesPath = path.resolve(argv[++i]);
    else if (arg === "--max-lines" && argv[i + 1]) opts.maxLines = Math.floor(Number(argv[++i]));
    else if (arg === "--update") opts.update = true;
    else if (arg === "--init") opts.init = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
  }
  if (!opts.allowancesPath) opts.allowancesPath = path.join(opts.rootDir, DEFAULT_ALLOWANCES_REL);
  return opts;
}

function printReport(result, totalFiles, asJson) {
  if (asJson) { console.log(JSON.stringify({ totalFiles, ...result }, null, 2)); return; }
  if (result.ok) {
    console.log(`[file-size] OK — scanned ${totalFiles} files (limit ${result.maxLines}, tracked ${Object.keys(result.nextFiles).length}).`);
    if (result.shrunk.length > 0 || result.removed.length > 0) {
      console.log(`[file-size] Tip: ${result.shrunk.length} file(s) shrank and ${result.removed.length} removed; run with --update to lock the smaller baseline.`);
    }
    return;
  }
  console.error(`[file-size] FAILED — ${result.violations.length} violation(s) found (new-file limit ${result.maxLines}):`);
  for (const v of result.violations) {
    console.error(`  - ${v.path}: ${v.lines} lines (${v.type === "grew" ? "grew above baseline" : "new file exceeds limit"} ${v.limit}, +${v.delta})`);
  }
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log("Usage: node scripts/check-file-size.mjs [--root <dir>] [--allowances <file>] [--max-lines <n>] [--update] [--init] [--json]");
    return 0;
  }
  const entries = scanFileSizes({ rootDir: opts.rootDir });
  const loaded = loadAllowances(opts.allowancesPath);
  const maxLines = Number.isFinite(opts.maxLines) && opts.maxLines > 0 ? opts.maxLines : loaded.maxLines;
  if (opts.init) {
    if (loaded.exists) {
      console.error(`[file-size] Refusing --init because ${opts.allowancesPath} already exists. Use --update to ratchet down.`);
      return 1;
    }
    const baseline = Object.fromEntries(entries.filter((e) => e.lines > maxLines).map((e) => [e.path, e.lines]));
    writeAllowances(opts.allowancesPath, { maxLines, files: baseline });
    console.log(`[file-size] Initialized ${Object.keys(baseline).length} oversized allowances (maxLines=${maxLines}).`);
    return 0;
  }
  const result = evaluateFileSizes({ entries, allowances: loaded.files, maxLines });
  if (opts.update) {
    if (!result.ok) {
      printReport(result, entries.length, opts.json);
      console.error("[file-size] Refusing --update while violations exist (baseline may only shrink).");
      return 1;
    }
    writeAllowances(opts.allowancesPath, { maxLines, files: result.nextFiles });
    if (!opts.json) console.log(`[file-size] Updated allowances: ${Object.keys(result.nextFiles).length} tracked (${result.shrunk.length} shrunk, ${result.removed.length} removed).`);
  }
  printReport(result, entries.length, opts.json);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
