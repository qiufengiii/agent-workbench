/**
 * Full-coverage local image resource extraction for chat messages and workLog outputs,
 * plus automatic QR-code metadata enrichment using zero-dependency pixel inspection.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspectImageFileForQr, isQrResourceHint } from "./qr-detector.mjs";

export const EVIDENCE_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg", ".avif"]);
export const IMAGE_MIME_BY_EXT = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".gif": "image/gif", ".bmp": "image/bmp", ".svg": "image/svg+xml", ".avif": "image/avif",
};

const HARD_NOISY_DIR_SEGMENTS = new Set([
  "node_modules", ".git", ".system_generated", ".cache", "__pycache__", ".pytest_cache", ".dev-runtime",
]);
const SYSTEM_CONFIG_DIR_SEGMENTS = new Set([".claude", ".codex", ".cursor", ".github", ".vscode", ".agents"]);
const GEMINI_SYSTEM_DOC_RE = /\/\.gemini\/(?:config|antigravity-cli\/builtin)(?:\/|$)/i;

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

/** Shared hard-noise path guard blocking temp AppleDouble files, dev/cache/VCS, and system config dirs. */
export function isHardNoisyExplicitFilePath(filePath, { isDir = false } = {}) {
  const norm = String(filePath || "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (!norm) return true;
  const segments = norm.split("/").filter(Boolean);
  if (!segments.length) return true;
  const dirLimit = isDir ? segments.length : segments.length - 1;
  for (let i = 0; i < dirLimit; i++) {
    const segLower = segments[i].toLowerCase();
    if (HARD_NOISY_DIR_SEGMENTS.has(segLower) || SYSTEM_CONFIG_DIR_SEGMENTS.has(segLower)) return true;
  }
  if (!isDir && isNoisyTempBasename(segments[segments.length - 1])) return true;
  return GEMINI_SYSTEM_DOC_RE.test(norm);
}

const EXT_PAT = "(?:png|jpe?g|webp|gif|bmp|svg|avif)";
const HAS_IMG_EXT_RE = new RegExp(`\\.${EXT_PAT}`, "i");
const FENCED_BLOCK_RE = /(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g;
const INLINE_CODE_RE = /`([^`\n]{1,512})`/g;
const BARE_PATH_RE = new RegExp(
  `(?:^|[\\s"'(=:,;\\[<])((?:file:\\/\\/|\\/|~\\/|\\.\\.?\\/|[a-zA-Z0-9._-]+\\/)[^\\s"'\`<>()\\[\\]{}|,;:*?\\r\\n]+\\.${EXT_PAT})(?=$|[\\s"'\`<>()\\[\\]{}|,;:*?!。，、；：！？])`,
  "gi",
);
const FLAG_PATH_RE = new RegExp(`(?:--screenshot|--output|-o)\\s*[= ]\\s*(?:"([^"\\r\\n]+\\.${EXT_PAT})"|'([^'\\r\\n]+\\.${EXT_PAT})'|([^\\s"']+\\.${EXT_PAT}))`, "gi");
const QUOTED_PATH_RE = new RegExp(`"([^"\\r\\n]+\\.${EXT_PAT})"`, "gi");
const MAX_TOOL_SCAN_CHARS = 200000;
const HOME_DIR = os.homedir();

export function guessImageMimeType(extOrPath) {
  const raw = String(extOrPath || "").trim().toLowerCase();
  return IMAGE_MIME_BY_EXT[raw.startsWith(".") ? raw : path.extname(raw)] || "image/png";
}

export function makeQrCropUrl(chatId, resourceId) {
  return chatId && resourceId ? `/api/chats/${encodeURIComponent(chatId)}/resources/${encodeURIComponent(resourceId)}/qr-image` : "";
}

export function stripFencedCodeBlocks(text) {
  const raw = String(text || "");
  return !raw || (!raw.includes("```") && !raw.includes("~~~")) ? raw : raw.replace(FENCED_BLOCK_RE, (_, lead) => `${lead}\n`);
}

function parseRawImagePath(rawTarget) {
  let s = String(rawTarget || "").trim();
  if (s.startsWith("<") && s.endsWith(">")) s = s.slice(1, -1).trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1).trim();
  while (s.length > 4 && ".,;:!?".includes(s[s.length - 1])) s = s.slice(0, -1);
  if (!s) return "";
  if (!/^file:\/\//i.test(s) && /\s+["']/.test(s)) s = s.split(/\s+["']/)[0].trim();
  if (/^(?:https?|data|blob):/i.test(s)) return "";
  if (/^file:\/\//i.test(s)) {
    try { const u = new URL(s.replace(/ /g, "%20")); if (u.protocol !== "file:") return ""; u.hash = ""; u.search = ""; s = fileURLToPath(u); } catch { return ""; }
  } else {
    const q = s.search(/[?#]/);
    if (q >= 0) s = s.slice(0, q);
  }
  if (!s || s === "~" || !EVIDENCE_IMAGE_EXTS.has(path.extname(s).toLowerCase())) return "";
  return s.startsWith("~/") ? path.join(HOME_DIR, s.slice(2)) : s;
}

function parseMarkdownTargets(text) {
  const hits = [];
  let idx = 0;
  while (idx < text.length) {
    const open = text.indexOf("[", idx);
    if (open < 0) break;
    let depth = 1, close = open + 1;
    while (close < text.length && depth > 0 && text[close] !== "\n") {
      if (text[close] === "[") depth++;
      else if (text[close] === "]") depth--;
      if (depth > 0) close++;
    }
    if (depth !== 0 || text[close + 1] !== "(") { idx = open + 1; continue; }
    const label = text.slice(open + 1, close).trim();
    let p = close + 2;
    while (p < text.length && (text[p] === " " || text[p] === "\t")) p++;
    let end = p;
    if (text[p] === "<") {
      const gt = text.indexOf(">", p + 1);
      end = gt >= 0 ? text.indexOf(")", gt + 1) : -1;
    } else {
      let pd = 0;
      while (end < text.length && text[end] !== "\n") {
        if (text[end] === "(") pd++;
        else if (text[end] === ")") { if (!pd) break; pd--; }
        end++;
      }
      if (text[end] !== ")") end = -1;
    }
    if (end < 0) { idx = close + 2; continue; }
    hits.push({ rawTarget: text.slice(p, end).trim(), altText: label, kind: open > 0 && text[open - 1] === "!" ? "md_image" : "md_link" });
    idx = end + 1;
  }
  return hits;
}

function collectTextCandidates(text) {
  const out = parseMarkdownTargets(text);
  for (const m of text.matchAll(INLINE_CODE_RE)) {
    const inner = m[1].trim();
    if (!inner || /^(?:https?|data|blob):/i.test(inner)) continue;
    if (EVIDENCE_IMAGE_EXTS.has(path.extname(inner.split(/[?#]/)[0]).toLowerCase())) {
      out.push({ rawTarget: inner, altText: "", kind: "inline_code" });
    } else {
      for (const bm of inner.matchAll(BARE_PATH_RE)) out.push({ rawTarget: bm[1], altText: "", kind: "inline_code" });
    }
  }
  for (const m of text.matchAll(BARE_PATH_RE)) out.push({ rawTarget: m[1], altText: "", kind: "bare_path" });
  return out;
}

function collectWorkLogCandidates(workLog) {
  const out = [];
  for (const w of Array.isArray(workLog) ? workLog : []) {
    if (!w || w.kind !== "tool") continue;
    for (const raw of [w.fullOutput, w.outputPreview, w.paramsPreview, w.rawPath, w.rawCommand]) {
      const s = typeof raw === "string" ? raw : raw == null ? "" : String(raw);
      const text = s.length <= MAX_TOOL_SCAN_CHARS ? s : `${s.slice(0, MAX_TOOL_SCAN_CHARS / 2)}\n${s.slice(-MAX_TOOL_SCAN_CHARS / 2)}`;
      if (!text || !HAS_IMG_EXT_RE.test(text)) continue;
      for (const m of text.matchAll(FLAG_PATH_RE)) out.push({ rawTarget: m[1] || m[2] || m[3] || "", altText: "", kind: "tool_output" });
      for (const m of text.matchAll(BARE_PATH_RE)) out.push({ rawTarget: m[1], altText: "", kind: "tool_output" });
      for (const m of text.matchAll(QUOTED_PATH_RE)) out.push({ rawTarget: m[1], altText: "", kind: "tool_output" });
    }
  }
  return out;
}

/**
 * Extract verified local image resources referenced in a message's text (Markdown images/links,
 * inline code, bare paths; skipping fenced code blocks) and tool workLog outputs.
 */
export function extractMessageImageResources({
  msg, chatId = "", memberCwd = "", primaryCwd = "", memberId = "", memberLabel = "",
  msgTs = Date.now(), memoCanonical = (p) => p, makeRawFileUrl = () => "",
} = {}) {
  if (!msg || msg.kind === "system" || msg.sender?.role === "system") return [];
  const stripped = stripFencedCodeBlocks(msg.text || "");
  const candidates = [
    ...(stripped && HAS_IMG_EXT_RE.test(stripped) ? collectTextCandidates(stripped) : []),
    ...collectWorkLogCandidates(msg.workLog),
  ];
  if (!candidates.length) return [];

  const statMemo = new Map();
  const safeStat = (p) => {
    if (statMemo.has(p)) return statMemo.get(p);
    let st = null;
    try { st = fs.statSync(p); } catch { st = null; }
    statMemo.set(p, st);
    return st;
  };
  const roots = [memberCwd, primaryCwd].filter(Boolean);
  const byKey = new Map();
  const authorLabel = memberLabel || "消息";
  const messageId = String(msg.id || "");

  for (const cand of candidates) {
    const parsed = parseRawImagePath(cand.rawTarget);
    if (!parsed) continue;
    const tries = path.isAbsolute(parsed) ? [parsed] : (roots.length ? roots.map((r) => path.resolve(r, parsed)) : [path.resolve(parsed)]);
    let canonical = "";
    for (const t of tries) {
      const c = memoCanonical(t);
      if (c && !isHardNoisyExplicitFilePath(c, { isDir: false }) && safeStat(c)?.isFile()) { canonical = c; break; }
    }
    if (!canonical) continue;
    const ext = path.extname(canonical).toLowerCase();
    if (!EVIDENCE_IMAGE_EXTS.has(ext)) continue;
    const dedupeKey = `evidence:path:${canonical}`;
    const cleanAlt = String(cand.altText || "").trim().slice(0, 120);
    const existing = byKey.get(dedupeKey);
    if (existing) { if (!existing.candidate.meta.altText && cleanAlt) existing.candidate.meta.altText = cleanAlt; continue; }
    const rawUrl = makeRawFileUrl(canonical);
    const rec = {
      dedupeKey, kind: "evidence", subtype: "image", title: path.basename(canonical), path: canonical,
      url: rawUrl, rawUrl, mimeType: guessImageMimeType(ext),
      summary: `${cand.kind === "tool_output" ? "工具图片" : "图片佐证"} (${authorLabel})`,
      status: "info", source: "auto", tier: "primary", memberId, memberLabel,
      meta: { explicitFileLink: true, ...(messageId ? { messageId } : {}), ...(cleanAlt ? { altText: cleanAlt } : {}) },
      createdAt: msgTs, updatedAt: msgTs,
    };
    enrichRecordQrMeta(rec, chatId);
    byKey.set(dedupeKey, { candidate: rec });
  }
  return [...byKey.values()];
}

function isImageResourceRecord(record) {
  if (!record || typeof record !== "object" || record.kind !== "evidence") return false;
  const sub = String(record.subtype || "").trim().toLowerCase();
  const mime = String(record.mimeType || "").trim().toLowerCase();
  if (sub === "video" || mime.startsWith("video/")) return false;
  return sub === "image" || sub === "screenshot" || sub === "qrcode" || mime.startsWith("image/") || EVIDENCE_IMAGE_EXTS.has(path.extname(String(record.path || record.title || "")).toLowerCase());
}

/** Enrich an image resource record in-place with QR detection metadata (preserves browser QR meta). */
export function enrichRecordQrMeta(record, chatId = "", { cache } = {}) {
  if (!isImageResourceRecord(record)) return record;
  const meta = record.meta && typeof record.meta === "object" ? record.meta : {};
  const cropUrl = chatId && record.id ? makeQrCropUrl(String(chatId).trim(), record.id) : "";
  const hint = isQrResourceHint({ ...record, meta: { ...meta, isQrCode: false, hasQrCode: false } });
  const det = record.path ? inspectImageFileForQr(record.path, cache ? { cache } : undefined) : null;

  if (meta.qrSource === "browser") {
    meta.hasQrCode = true;
    meta.isQrCode = true;
    if (det?.found) { meta.qrBox = meta.qrBox || det.box; if (meta.qrCoverageRatio === undefined) meta.qrCoverageRatio = det.coverageRatio; }
    if (cropUrl) meta.qrCropUrl = cropUrl;
  } else if (det?.found) {
    meta.hasQrCode = true;
    meta.isQrCode = Boolean(det.coverageRatio >= 0.35 || hint);
    meta.qrBox = det.box;
    meta.qrCoverageRatio = det.coverageRatio;
    if (cropUrl) meta.qrCropUrl = cropUrl;
  } else if (hint) {
    meta.hasQrCode = true;
    meta.isQrCode = true;
    meta.qrCoverageRatio = 0;
    delete meta.qrBox;
    if (cropUrl) meta.qrCropUrl = cropUrl;
  } else {
    meta.hasQrCode = false;
    meta.isQrCode = false;
    delete meta.qrBox; delete meta.qrCoverageRatio; delete meta.qrCropUrl;
  }
  record.meta = meta;
  return record;
}
