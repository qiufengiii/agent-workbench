import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDirectoryResourceTitle } from "./resource-directory-helper.mjs";

const EVIDENCE_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const EVIDENCE_VIDEO_EXTS = new Set([".mp4", ".webm", ".mov", ".mkv", ".avi", ".m4v", ".ogv"]);
const DOC_EXTS = new Set([".md", ".mdx", ".markdown", ".rst", ".adoc", ".pdf", ".doc", ".docx"]);
const MD_DYNAMIC_TITLE_EXTS = new Set([".md", ".mdx"]);

const SOURCE_OR_SCRIPT_EXTS = new Set([
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".mts", ".cts",
  ".py", ".pyw", ".pyi", ".ipynb",
  ".go", ".rs", ".java", ".scala", ".swift", ".kt", ".kts", ".dart", ".rb", ".php", ".lua", ".r", ".cs", ".fs",
  ".c", ".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp", ".hxx", ".m", ".mm",
  ".css", ".scss", ".sass", ".less", ".styl",
  ".vue", ".svelte", ".astro",
  ".sh", ".bash", ".zsh", ".fish", ".bat", ".cmd", ".ps1",
  ".sql", ".graphql", ".gql", ".proto", ".prisma",
  ".toml", ".ini", ".cfg", ".conf", ".env", ".lock", ".map",
  ".yaml", ".yml", ".xml", ".gradle", ".cmake", ".plist",
  ".log", ".tmp", ".temp", ".bak", ".orig", ".swp", ".swo",
]);

const DELIVERABLE_ARTIFACT_EXTS = new Set([
  ".csv", ".tsv", ".xlsx", ".xls", ".ods", ".pptx", ".ppt", ".key",
  ".zip", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".7z", ".rar",
  ".glb", ".gltf", ".usdz", ".obj", ".fbx", ".stl", ".ply", ".blend",
  ".wav", ".mp3", ".ogg", ".flac", ".m4a", ".aac",
  ".psd", ".ai", ".sketch", ".fig", ".exr", ".hdr", ".tif", ".tiff",
]);

const MIME_BY_EXT = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo", ".m4v": "video/mp4", ".ogv": "video/ogg",
  ".md": "text/markdown; charset=utf-8", ".mdx": "text/markdown; charset=utf-8", ".markdown": "text/markdown; charset=utf-8",
  ".rst": "text/plain; charset=utf-8", ".adoc": "text/plain; charset=utf-8", ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".json": "application/json; charset=utf-8", ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".xls": "application/vnd.ms-excel",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation", ".ppt": "application/vnd.ms-powerpoint",
  ".zip": "application/zip", ".tar": "application/x-tar", ".gz": "application/gzip", ".tgz": "application/gzip",
  ".glb": "model/gltf-binary", ".gltf": "model/gltf+json", ".usdz": "model/vnd.usdz+zip", ".obj": "model/obj",
  ".wav": "audio/wav", ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".flac": "audio/flac", ".m4a": "audio/mp4",
};

const HARD_NOISY_DIR_SEGMENTS = new Set([
  "node_modules", ".git", ".system_generated", ".cache", "__pycache__", ".pytest_cache", ".dev-runtime",
]);

const SYSTEM_CONFIG_DIR_SEGMENTS = new Set([".claude", ".codex", ".cursor", ".github", ".vscode", ".agents"]);
const GEMINI_SYSTEM_DOC_RE = /\/\.gemini\/(?:config|antigravity-cli\/builtin)(?:\/|$)/i;

const NOISY_AUTO_DOC_BASENAMES = new Set([
  "agents.md", "agents.local.md", "claude.md", "claude.local.md", "gemini.md", "codex.md",
  "copilot.md", "copilot-instructions.md", "skill.md",
  "readme.md", "readme.mdx", "readme.markdown", "readme.zh.md", "readme.zh-cn.md", "readme_cn.md", "readme_zh.md",
  "changelog.md", "history.md", "contributing.md", "code_of_conduct.md", "security.md", "license.md",
  "task.md", "tasks.md", "todo.md", "todos.md", "checklist.md", "notes.md", "note.md",
  "scratch.md", "draft.md", "tmp.md", "temp.md", "debug.md", "memory.md",
  "soul.md", "heartbeat.md", "identity.md", "user.md", "tools.md",
]);

const NOISY_DOC_BASENAME_RE = /^(?:scratch|tmp|temp|draft|debug|task)[-_.\d]*\.(?:md|mdx|markdown)$/i;

const EXCLUDED_JSON_BASENAMES = new Set([
  "package.json", "package-lock.json", "pnpm-lock.json", "jsconfig.json", "composer.json",
  "deno.json", "deno.jsonc", "turbo.json", "nx.json", "components.json", "vercel.json",
  "wrangler.json", "biome.json", "renovate.json", "lerna.json", "settings.json",
  "launch.json", "tasks.json", "extensions.json", "file-size-allowances.json",
]);

const EXCLUDED_JSON_RE = /^(?:tsconfig|jsconfig|config)(?:[.-].+)?\.json$|\.metadata\.json$/i;
const HIGH_VALUE_JSON_RE =
  /(?:^|[-_.\s])(?:manifest|report|summary|metrics|benchmark|audit|catalog|inventory|results?|qa|eval|export|output|bundle)(?:$|[-_.\s\d])|(?:Manifest|Report|Summary|Metrics|Benchmark|Audit|Catalog|Inventory|Results?|Eval|Export|Output|Bundle)(?:$|\d|[A-Z_-])/;

const SOURCE_DIR_NAMES = new Set([
  "src", "lib", "libs", "test", "tests", "__tests__", "spec", "specs", "scripts",
  "components", "modules", "packages", "apps", "config", "configs", "hooks", "utils",
  "helpers", "services", "controllers", "routes", "middleware", "middlewares", "pages",
  "views", "layouts", "stores", "state", "types", "typings", "schemas", "migrations",
  "fixtures", "mocks",
]);

const PROJECT_ROOT_MARKERS = new Set([
  "package.json", "pyproject.toml", "cargo.toml", "go.mod", "tsconfig.json", ".git",
]);
const PROJECT_ROOT_MARKER_FILES = ["package.json", "pyproject.toml", "Cargo.toml", "go.mod", "tsconfig.json", ".git"];

const ARTIFACT_DIR_NAME_RE =
  /(?:^|[-_])(?:assets?|public-mvp|public-dist|raw[-_]?glbs?|glbs?|models?|sprites?|textures?|screenshots?|captures?|snaps?|qa[-_]?(?:reports?|shots?|artifacts?|outputs?)?|reports?|artifacts?|exports?|renders|deliverables?|outputs?|bundles?|showcase|gallery|media|videos?|images?|imgs?|art[-_]?staging|staging[-_]?art)(?:$|[-_\d])/i;

const LINE_ANCHOR_RE = /^L\d+(?:C\d+)?(?:\s*[-–]\s*L?\d+(?:C\d+)?)?$/i;
const BARE_FILE_URL_RE = /file:\/\/[^\s<>"'`|\u2014\u2018-\u201F\u3000-\u303F\uFF00-\uFFEF]+/gi;
const MAX_SHALLOW_DIR_ENTRIES = 80;
const HOME_DIR_NORM = path.resolve(os.homedir()).replace(/\\/g, "/").replace(/\/+$/, "");

function normalizeSlash(p) {
  return String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
}

function isInsideDir(targetNorm, rootNorm) {
  return Boolean(targetNorm && rootNorm && (targetNorm === rootNorm || targetNorm.startsWith(`${rootNorm}/`)));
}

function guessMime(ext) {
  return MIME_BY_EXT[String(ext || "").toLowerCase()] || "application/octet-stream";
}

function isNoisyTempBasename(baseName) {
  const lower = String(baseName || "").toLowerCase();
  return (
    !lower ||
    /\.resolved(?:\.\d+)?$/i.test(lower) ||
    /\.metadata\.json$/i.test(lower) ||
    lower.startsWith("._") ||
    lower.startsWith(".#") ||
    lower.endsWith("~")
  );
}

export function isHardNoisyExplicitFilePath(filePath, { isDir = false } = {}) {
  const norm = normalizeSlash(filePath);
  if (!norm) return true;
  const segments = norm.split("/").filter(Boolean);
  if (segments.length === 0) return true;
  const dirLimit = isDir ? segments.length : segments.length - 1;
  for (let i = 0; i < dirLimit; i++) {
    const segLower = segments[i].toLowerCase();
    if (HARD_NOISY_DIR_SEGMENTS.has(segLower) || SYSTEM_CONFIG_DIR_SEGMENTS.has(segLower)) return true;
  }
  if (!isDir && isNoisyTempBasename(segments[segments.length - 1])) return true;
  return GEMINI_SYSTEM_DOC_RE.test(norm);
}

export function classifyExplicitDeliverableFile(filePath) {
  const norm = normalizeSlash(filePath);
  if (!norm || isHardNoisyExplicitFilePath(norm, { isDir: false })) return null;
  const baseName = path.basename(norm);
  const baseLower = baseName.toLowerCase();
  if (baseLower === ".env" || baseLower.startsWith(".env.")) return null;

  const ext = path.extname(baseLower);
  if (!ext || SOURCE_OR_SCRIPT_EXTS.has(ext) || baseLower.endsWith(".d.ts")) return null;
  if (EVIDENCE_IMAGE_EXTS.has(ext)) return { kind: "evidence", subtype: "image", ext, dynamicMdTitle: false };
  if (EVIDENCE_VIDEO_EXTS.has(ext)) return { kind: "evidence", subtype: "video", ext, dynamicMdTitle: false };
  if (DOC_EXTS.has(ext)) {
    if (NOISY_AUTO_DOC_BASENAMES.has(baseLower) || NOISY_DOC_BASENAME_RE.test(baseLower)) return null;
    const subtype = ext === ".pdf" ? "pdf" : MD_DYNAMIC_TITLE_EXTS.has(ext) || ext === ".markdown" ? "markdown" : ext.slice(1);
    return { kind: "doc", subtype, ext, dynamicMdTitle: MD_DYNAMIC_TITLE_EXTS.has(ext) };
  }
  if (ext === ".json") {
    if (baseLower.startsWith(".") || EXCLUDED_JSON_BASENAMES.has(baseLower) || EXCLUDED_JSON_RE.test(baseLower)) return null;
    if (!HIGH_VALUE_JSON_RE.test(baseName.slice(0, -ext.length))) return null;
    return { kind: "artifact", subtype: "file", ext, dynamicMdTitle: false };
  }
  return DELIVERABLE_ARTIFACT_EXTS.has(ext) ? { kind: "artifact", subtype: "file", ext, dynamicMdTitle: false } : null;
}

function getRelativeSegmentsForDirCheck(dirNorm, roots) {
  for (const rawRoot of roots) {
    const rootNorm = normalizeSlash(rawRoot);
    if (rootNorm && rootNorm !== "/" && isInsideDir(dirNorm, rootNorm) && dirNorm !== rootNorm) {
      return dirNorm.slice(rootNorm.length + 1).split("/").filter(Boolean);
    }
  }
  const segs = dirNorm.split("/").filter(Boolean);
  const brainIdx = segs.findIndex((s) => s.toLowerCase() === "brain");
  return brainIdx >= 0 && brainIdx + 2 < segs.length ? segs.slice(brainIdx + 2) : segs.slice(-3);
}

function getExplicitDirContext(dirPath, { primaryCwd = "", memberCwd = "" } = {}) {
  const norm = normalizeSlash(dirPath);
  if (!norm || norm === "/" || norm === HOME_DIR_NORM) return { blocked: true };
  const primaryNorm = normalizeSlash(primaryCwd);
  const memberNorm = normalizeSlash(memberCwd);
  if ((primaryNorm && norm === primaryNorm) || (memberNorm && norm === memberNorm)) return { blocked: true };
  if (isHardNoisyExplicitFilePath(norm, { isDir: true })) return { blocked: true };
  const segs = norm.split("/").filter(Boolean);
  const baseLower = (segs[segs.length - 1] || "").toLowerCase();
  if (SOURCE_DIR_NAMES.has(baseLower)) return { blocked: true };
  const scopedSegs = getRelativeSegmentsForDirCheck(norm, [memberCwd, primaryCwd]);
  const hasSourceAncestor = scopedSegs.slice(0, -1).some((seg) => SOURCE_DIR_NAMES.has(seg.toLowerCase()));
  return { blocked: false, baseLower, hasSourceAncestor, isArtifactName: ARTIFACT_DIR_NAME_RE.test(baseLower) };
}

export function isStructuralNoisyExplicitDir(dirPath, opts = {}) {
  const ctx = getExplicitDirContext(dirPath, opts);
  return ctx.blocked || (ctx.hasSourceAncestor && !ctx.isArtifactName);
}

function inspectExplicitDir(dirPath) {
  let hasProjectRootMarker = PROJECT_ROOT_MARKER_FILES.some((name) => fs.existsSync(path.join(dirPath, name)));
  let hasDeliverable = false;
  let dirents;
  try {
    dirents = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return { readable: false, hasProjectRootMarker, hasDeliverable };
  }
  const limit = Math.min(dirents.length, MAX_SHALLOW_DIR_ENTRIES);
  for (let i = 0; i < limit; i++) {
    const d = dirents[i];
    if (!d) continue;
    if (!hasProjectRootMarker && PROJECT_ROOT_MARKERS.has(d.name.toLowerCase())) hasProjectRootMarker = true;
    if (!hasDeliverable && !d.name.startsWith(".") && d.isFile() && classifyExplicitDeliverableFile(path.join(dirPath, d.name))) {
      hasDeliverable = true;
    }
    if (hasProjectRootMarker && hasDeliverable) break;
  }
  return { readable: true, hasProjectRootMarker, hasDeliverable };
}

function isAllowedExplicitDir(dirPath, opts = {}) {
  const ctx = getExplicitDirContext(dirPath, opts);
  if (ctx.blocked) return false;
  const info = inspectExplicitDir(dirPath);
  if (info.hasProjectRootMarker && !ctx.isArtifactName) return false;
  if (ctx.hasSourceAncestor) return info.hasDeliverable;
  return ctx.isArtifactName || info.hasDeliverable;
}

export function isNoisyExplicitFileLinkResource(item, { primaryCwd = "" } = {}) {
  if (!item || typeof item !== "object") return true;
  if (!item.path) return false;
  const kind = String(item.kind || "").trim();
  const subtype = String(item.subtype || "").trim().toLowerCase();
  const mime = String(item.mimeType || "").trim().toLowerCase();
  if (subtype === "dir" || mime === "inode/directory") {
    let isDirOnDisk = false;
    try { isDirOnDisk = fs.statSync(item.path).isDirectory(); } catch { isDirOnDisk = false; }
    return isDirOnDisk
      ? !isAllowedExplicitDir(item.path, { primaryCwd })
      : isStructuralNoisyExplicitDir(item.path, { primaryCwd });
  }
  if (kind === "evidence" || kind === "doc" || kind === "artifact") {
    return classifyExplicitDeliverableFile(item.path) === null;
  }
  return isHardNoisyExplicitFilePath(item.path, { isDir: false });
}

function stripTrailingUrlPunctuation(raw) {
  let s = String(raw || "");
  while (s.length > 7) {
    const last = s[s.length - 1];
    if (".,;:!?*".includes(last)) {
      s = s.slice(0, -1);
      continue;
    }
    if (last === ")" && (s.match(/\)/g) || []).length > (s.match(/\(/g) || []).length) {
      s = s.slice(0, -1);
      continue;
    }
    if (last === "]" && (s.match(/\]/g) || []).length > (s.match(/\[/g) || []).length) {
      s = s.slice(0, -1);
      continue;
    }
    break;
  }
  return s;
}

function parseFileUrlTarget(rawTarget) {
  let cleaned = String(rawTarget || "").trim();
  if (cleaned.startsWith("<") && cleaned.endsWith(">")) cleaned = cleaned.slice(1, -1).trim();
  if (!/^file:\/\//i.test(cleaned)) return null;
  let parsed;
  try {
    parsed = new URL(cleaned.replace(/ /g, "%20"));
  } catch {
    return null;
  }
  if (parsed.protocol !== "file:") return null;
  let fragment = "";
  if (parsed.hash) {
    try {
      fragment = decodeURIComponent(parsed.hash.slice(1));
    } catch {
      fragment = parsed.hash.slice(1);
    }
  }
  if (fragment && LINE_ANCHOR_RE.test(fragment.trim())) return { filteredLineAnchor: true, filePath: "" };
  parsed.hash = "";
  parsed.search = "";
  try {
    return { filteredLineAnchor: false, filePath: fileURLToPath(parsed) };
  } catch {
    return null;
  }
}

function parseMarkdownFileLinks(text) {
  const results = [];
  const consumed = [];
  let idx = 0;
  while (idx < text.length) {
    const open = text.indexOf("[", idx);
    if (open < 0) break;
    let depthBracket = 1;
    let close = open + 1;
    while (close < text.length && depthBracket > 0 && text[close] !== "\n") {
      if (text[close] === "[") depthBracket++;
      else if (text[close] === "]") depthBracket--;
      if (depthBracket > 0) close++;
    }
    if (depthBracket !== 0 || close + 1 >= text.length || text[close + 1] !== "(") {
      idx = open + 1;
      continue;
    }
    const label = text.slice(open + 1, close);
    const targetStart = close + 2;
    let p = targetStart;
    while (p < text.length && (text[p] === " " || text[p] === "\t")) p++;
    if (!/^file:\/\//i.test(text.slice(p, p + 8)) && !/^<file:\/\//i.test(text.slice(p, p + 9))) {
      idx = targetStart;
      continue;
    }
    let end = p;
    if (text[p] === "<") {
      const gt = text.indexOf(">", p + 1);
      const closeParen = gt >= 0 ? text.indexOf(")", gt + 1) : -1;
      if (closeParen < 0) {
        idx = targetStart;
        continue;
      }
      end = closeParen;
    } else {
      let depth = 0;
      while (end < text.length && text[end] !== "\n") {
        const ch = text[end];
        if (ch === "(") depth++;
        else if (ch === ")") {
          if (depth === 0) break;
          depth--;
        }
        end++;
      }
      if (end >= text.length || text[end] !== ")") {
        idx = targetStart;
        continue;
      }
    }
    const rawTarget = text.slice(p, end).trim();
    const cleanedTarget = rawTarget.startsWith("<") ? rawTarget.slice(0, rawTarget.indexOf(">") + 1) : rawTarget.split(/\s+"/)[0];
    consumed.push([open, end + 1]);
    results.push({ rawTarget: cleanedTarget, label: label.trim() });
    idx = end + 1;
  }
  return { results, consumed };
}

function extractFileLinkCandidates(text) {
  const raw = String(text || "");
  if (!raw || !/file:\/\//i.test(raw)) return [];
  const { results, consumed } = parseMarkdownFileLinks(raw);
  for (const match of raw.matchAll(BARE_FILE_URL_RE)) {
    const start = match.index ?? 0;
    const rawUrl = stripTrailingUrlPunctuation(match[0]);
    const end = start + rawUrl.length;
    if (consumed.some(([cs, ce]) => start < ce && end > cs)) continue;
    results.push({ rawTarget: rawUrl, label: "" });
  }
  return results;
}

function resolveMeaningfulLinkText(rawLabel, canonicalPath, rawTarget) {
  const trimmed = String(rawLabel || "").trim().replace(/^`+(.+)`+$/, "$1").trim();
  if (!trimmed || /^file:\/\//i.test(trimmed)) return "";
  const lower = trimmed.toLowerCase();
  const baseLower = path.basename(canonicalPath).toLowerCase();
  if (lower === baseLower || lower === `${baseLower}/`) return "";
  if (normalizeSlash(trimmed).toLowerCase() === normalizeSlash(canonicalPath).toLowerCase()) return "";
  if (rawTarget && lower === String(rawTarget).trim().toLowerCase()) return "";
  return trimmed.slice(0, 120);
}

export function extractExplicitFileLinkResources({
  msg,
  memberCwd = "",
  primaryCwd = "",
  memberId = "",
  memberLabel = "",
  msgTs = Date.now(),
  memoCanonical = (p) => p,
  makeRawFileUrl = () => "",
} = {}) {
  if (!msg || !msg.text || msg.kind === "system" || msg.sender?.role === "system") return [];
  const links = extractFileLinkCandidates(msg.text);
  if (links.length === 0) return [];

  const statMemo = new Map();
  const getStat = (targetPath) => {
    if (statMemo.has(targetPath)) return statMemo.get(targetPath);
    let st = null;
    try {
      st = fs.statSync(targetPath);
    } catch {
      st = null;
    }
    statMemo.set(targetPath, st);
    return st;
  };

  const byKey = new Map();
  const authorLabel = memberLabel || "消息";

  for (let i = 0; i < links.length; i++) {
    const link = links[i];
    const parsed = parseFileUrlTarget(link.rawTarget);
    if (!parsed || parsed.filteredLineAnchor || !parsed.filePath) continue;
    const canonical = memoCanonical(parsed.filePath);
    const stat = canonical ? getStat(canonical) : null;
    if (!stat) continue;

    const linkText = resolveMeaningfulLinkText(link.label, canonical, link.rawTarget);
    if (stat.isDirectory()) {
      if (!isAllowedExplicitDir(canonical, { primaryCwd, memberCwd })) continue;
      const dedupeKey = `artifact:path:${canonical}`;
      const existing = byKey.get(dedupeKey);
      if (existing) {
        if (!existing.candidate.meta.linkText && linkText) existing.candidate.meta.linkText = linkText;
        continue;
      }
      byKey.set(dedupeKey, {
        candidate: {
          dedupeKey, kind: "artifact", subtype: "dir", title: resolveDirectoryResourceTitle("", canonical),
          path: canonical, url: "", rawUrl: "", mimeType: "inode/directory",
          summary: `产物目录 (${authorLabel})`, status: "info", source: "auto", tier: "primary",
          memberId, memberLabel, meta: { explicitFileLink: true, ...(linkText ? { linkText } : {}) },
          createdAt: msgTs, updatedAt: msgTs,
        },
      });
      continue;
    }

    if (!stat.isFile()) continue;
    const classified = classifyExplicitDeliverableFile(canonical);
    if (!classified) continue;

    const dedupeKey = `${classified.kind}:path:${canonical}`;
    const existing = byKey.get(dedupeKey);
    if (existing) {
      if (!existing.candidate.meta.linkText && linkText) existing.candidate.meta.linkText = linkText;
      continue;
    }

    const rawUrl = makeRawFileUrl(canonical);
    const summary =
      classified.kind === "evidence"
        ? `佐证链接 (${authorLabel})`
        : classified.kind === "doc"
          ? `文档链接 (${authorLabel})`
          : `产物文件 (${authorLabel})`;

    byKey.set(dedupeKey, {
      ...(classified.dynamicMdTitle ? { _dynamicMdTitle: true } : {}),
      candidate: {
        dedupeKey, kind: classified.kind, subtype: classified.subtype, title: path.basename(canonical),
        path: canonical, ...(classified.kind === "evidence" ? { url: rawUrl } : {}), rawUrl,
        mimeType: guessMime(classified.ext), summary, status: "info", source: "auto", tier: "primary",
        memberId, memberLabel, meta: { explicitFileLink: true, ...(linkText ? { linkText } : {}) },
        createdAt: msgTs, updatedAt: msgTs,
      },
    });
  }

  return [...byKey.values()];
}
