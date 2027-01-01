/**
 * Durable archiver for volatile image/video/evidence paths (brain/<cid>, tmp, worktrees).
 * Pure Node 22 ESM — zero external dependencies.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const MAX_ARCHIVED_MEDIA_BYTES = 25 * 1024 * 1024;
export const ARCHIVED_MEDIA_DIRNAME = "archived";
export const ARCHIVABLE_MEDIA_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg", ".avif", ".ico",
  ".mp4", ".webm", ".mov", ".m4v",
]);
const SYSTEM_TMP_ROOTS = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders", "/var/tmp", "/private/var/tmp"];

function isSafeSegment(seg) {
  const s = String(seg || "");
  return Boolean(s && s !== "." && s !== ".." && !s.includes("/") && !s.includes("\\") && !s.includes("\0") && !s.includes("..") && /^[a-zA-Z0-9._-]+$/.test(s));
}
function defaultSanitizeChatId(chatId) {
  const raw = String(chatId || "").trim();
  return isSafeSegment(raw) ? raw : raw.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+|\.+$/g, "") || "chat_default";
}
function expandInputPath(targetPath) {
  let raw = String(targetPath ?? "").trim();
  if (!raw || raw.includes("\0")) return "";
  if (/^file:\/\/(?:localhost)?\//i.test(raw)) {
    raw = raw.replace(/^file:\/\/(?:localhost)?/i, "");
    try { raw = decodeURIComponent(raw); } catch { /* keep raw */ }
  }
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/") || (process.platform === "win32" && raw.startsWith("~\\"))) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

export function canonicalizeMediaPath(targetPath) {
  const raw = expandInputPath(targetPath);
  if (!raw) return "";
  const abs = path.resolve(raw);
  try { return fs.realpathSync(abs); } catch {
    const parts = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      parts.unshift(path.basename(cur));
      cur = parent;
      try { return path.join(fs.realpathSync(cur), ...parts); } catch { /* walk up */ }
    }
  }
}

function isInsideRoot(candidatePath, rootPath) {
  if (!candidatePath || !rootPath) return false;
  const rel = path.relative(rootPath, candidatePath);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}
const isInsideAnyRoot = (cand, roots) => roots.some((r) => r && isInsideRoot(cand, r));
function canonicalList(dirs) {
  const out = [], seen = new Set();
  for (const d of Array.isArray(dirs) ? dirs : []) {
    const c = canonicalizeMediaPath(d);
    if (c && !seen.has(c)) { seen.add(c); out.push(c); }
  }
  return out;
}
function buildSafeArchivedFileName(origCanon) {
  const hash = crypto.createHash("sha256").update(origCanon).digest("hex").slice(0, 12);
  const rawBase = path.basename(origCanon);
  const rawExt = path.extname(rawBase);
  const ext = /^[.][a-zA-Z0-9]{1,10}$/.test(rawExt) ? rawExt.toLowerCase() : "";
  const stemRaw = ext ? rawBase.slice(0, -rawExt.length) : rawBase;
  const stem = stemRaw.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "").slice(0, 80) || "media";
  return `${hash}_${stem}${ext}`;
}
const isRawFilesApiUrl = (u) => /^\/api\/chats\/[^/?#]+\/files\/raw(?:[?#]|$)/.test(String(u || "").trim());
const buildRawFileApiUrl = (chatId, filePath) => `/api/chats/${encodeURIComponent(chatId)}/files/raw?path=${encodeURIComponent(filePath)}`;
function isArchivableMedia(record, filePath) {
  if (!record || typeof record !== "object" || !filePath) return false;
  if (record.subtype === "dir" || record.mimeType === "inode/directory") return false;
  return record.kind === "evidence" || ARCHIVABLE_MEDIA_EXTS.has(path.extname(filePath).toLowerCase());
}
const isPersistentMediaPath = (canon, { resourcesBaseDir = "", attachmentsDir = "" } = {}) =>
  isInsideAnyRoot(canon, canonicalList([resourcesBaseDir, attachmentsDir]));
function isExistingRegularFile(filePath) {
  try { const st = fs.lstatSync(filePath); return st.isFile() && !st.isSymbolicLink(); } catch { return false; }
}
function assertRealArchivedDirSync(resourcesBaseDir, safeChatId, { create = false } = {}) {
  const realRoot = canonicalizeMediaPath(resourcesBaseDir);
  if (!realRoot || !isSafeSegment(safeChatId)) return "";
  const chatDir = path.join(realRoot, safeChatId);
  const archivedDir = path.join(chatDir, ARCHIVED_MEDIA_DIRNAME);
  if (!isInsideRoot(chatDir, realRoot) || !isInsideRoot(archivedDir, chatDir)) return "";
  if (create) fs.mkdirSync(archivedDir, { recursive: true });
  for (const dir of [chatDir, archivedDir]) {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return "";
  }
  const realArchived = fs.realpathSync(archivedDir);
  return realArchived === archivedDir ? realArchived : "";
}

export function isVolatileMediaPath(filePath, { brainDirs = [], resourcesBaseDir = "", attachmentsDir = "", worktreesDir = "", extraVolatileRoots = [] } = {}) {
  const canon = canonicalizeMediaPath(filePath);
  if (!canon || isPersistentMediaPath(canon, { resourcesBaseDir, attachmentsDir })) return false;
  const volatileRoots = [
    ...canonicalList(extraVolatileRoots),
    ...canonicalList(brainDirs),
    ...canonicalList([worktreesDir]),
    ...canonicalList([os.tmpdir(), ...SYSTEM_TMP_ROOTS]),
  ];
  return isInsideAnyRoot(canon, volatileRoots);
}

export function archiveVolatileMediaFileSync(srcPath, { resourcesBaseDir = "", chatId = "", sanitizeChatId = defaultSanitizeChatId, originalPath = "" } = {}) {
  const safeChatId = (typeof sanitizeChatId === "function" ? sanitizeChatId : defaultSanitizeChatId)(chatId);
  if (!resourcesBaseDir || !isSafeSegment(safeChatId)) return null;
  const srcCanon = canonicalizeMediaPath(srcPath);
  if (!srcCanon) return null;
  const origCanon = canonicalizeMediaPath(originalPath || srcCanon) || srcCanon;
  let srcSt;
  try { srcSt = fs.lstatSync(srcCanon); } catch { return null; }
  const size = Number(srcSt.size || 0);
  if (!srcSt.isFile() || srcSt.isSymbolicLink() || size <= 0 || size > MAX_ARCHIVED_MEDIA_BYTES) return null;

  let archivedDir;
  try { archivedDir = assertRealArchivedDirSync(resourcesBaseDir, safeChatId, { create: true }); } catch { return null; }
  if (!archivedDir) return null;
  const fileName = buildSafeArchivedFileName(origCanon);
  if (!isSafeSegment(fileName)) return null;
  const destPath = path.join(archivedDir, fileName);
  if (!isInsideRoot(destPath, archivedDir) || path.dirname(destPath) !== archivedDir) return null;

  try {
    const dstSt = fs.lstatSync(destPath);
    if (dstSt.isSymbolicLink()) return null;
    if (dstSt.isFile() && Number(dstSt.size || 0) === size && Number(dstSt.mtimeMs || 0) >= Number(srcSt.mtimeMs || 0)) {
      return { archivedPath: destPath, fileName, originalPath: origCanon, size, copied: false };
    }
  } catch (err) {
    if (err?.code !== "ENOENT") return null;
  }

  const tmpPath = path.join(archivedDir, `.tmp_${process.pid}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`);
  try {
    fs.copyFileSync(srcCanon, tmpPath);
    fs.renameSync(tmpPath, destPath);
    return { archivedPath: destPath, fileName, originalPath: origCanon, size, copied: true };
  } catch {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    return null;
  }
}

export function archiveVolatileResourceRecord(record, chat, ctx = {}) {
  const noop = { archived: false, changed: false, copied: false, record };
  if (!record || typeof record !== "object" || !chat?.id || !ctx?.resourcesBaseDir) return noop;
  if (record.subtype === "dir" || record.mimeType === "inode/directory") return noop;
  const meta = record.meta && typeof record.meta === "object" ? record.meta : {};
  const metaOrig = String(meta.originalPath || "").trim();
  const metaArch = String(meta.archivedPath || "").trim();
  const curPath = String(record.path || "").trim();

  let srcCanon = "";
  for (const cand of [metaOrig, curPath]) {
    if (!cand) continue;
    const c = canonicalizeMediaPath(cand);
    if (c && !isPersistentMediaPath(c, ctx) && isExistingRegularFile(c)) { srcCanon = c; break; }
  }
  if (!srcCanon) {
    if (metaArch && (!curPath || !isExistingRegularFile(curPath))) {
      const fb = resolveArchivedFallbackPath(chat, metaOrig || curPath, { resourcesBaseDir: ctx.resourcesBaseDir, sanitizeChatId: ctx.sanitizeChatId });
      if (fb) {
        const nextRawUrl = buildRawFileApiUrl(chat.id, fb);
        const nextUrl = !record.url || isRawFilesApiUrl(record.url) ? nextRawUrl : record.url;
        const changed = record.path !== fb || record.rawUrl !== nextRawUrl || record.url !== nextUrl;
        record.path = fb; record.rawUrl = nextRawUrl; record.url = nextUrl;
        return { archived: true, changed, copied: false, archivedPath: fb, originalPath: metaOrig, record };
      }
    }
    return noop;
  }
  if (!isArchivableMedia(record, srcCanon) || (!ctx.force && !isVolatileMediaPath(srcCanon, ctx))) return noop;

  const res = archiveVolatileMediaFileSync(srcCanon, { resourcesBaseDir: ctx.resourcesBaseDir, chatId: chat.id, sanitizeChatId: ctx.sanitizeChatId, originalPath: srcCanon });
  if (!res) return noop;

  const newRawUrl = buildRawFileApiUrl(chat.id, res.archivedPath);
  const nextUrl = !record.url || isRawFilesApiUrl(record.url) ? newRawUrl : record.url;
  const nextTitle = !record.title || record.title === res.fileName ? path.basename(srcCanon) : record.title;
  const nextDedupeKey = record.dedupeKey || `${record.kind || "evidence"}:path:${srcCanon}`;
  const changed = res.copied || record.path !== res.archivedPath || record.rawUrl !== newRawUrl || record.url !== nextUrl || record.title !== nextTitle || meta.originalPath !== srcCanon || meta.archivedPath !== res.archivedPath;

  record.dedupeKey = nextDedupeKey;
  record.meta = { ...meta, originalPath: srcCanon, archivedPath: res.archivedPath };
  record.path = res.archivedPath;
  record.rawUrl = newRawUrl;
  record.url = nextUrl;
  record.title = nextTitle;
  return { archived: true, changed, copied: res.copied, archivedPath: res.archivedPath, originalPath: srcCanon, fileName: res.fileName, record };
}

export function archiveChatResourcesBeforeDirRemoval(chat, targetDirs = [], ctx = {}) {
  const stats = { changed: false, archivedCount: 0, copiedCount: 0, skippedCount: 0, failedCount: 0 };
  if (!chat || !Array.isArray(chat.resources) || !ctx?.resourcesBaseDir) return stats;
  const canonTargets = canonicalList(targetDirs);
  if (canonTargets.length === 0) return stats;
  const effectiveCtx = { ...ctx, extraVolatileRoots: [...(Array.isArray(ctx.extraVolatileRoots) ? ctx.extraVolatileRoots : []), ...canonTargets] };

  for (const record of chat.resources) {
    if (!record || typeof record !== "object") continue;
    const origCand = canonicalizeMediaPath(record.meta?.originalPath || "");
    const pathCand = canonicalizeMediaPath(record.path || "");
    if (!isInsideAnyRoot(origCand, canonTargets) && !isInsideAnyRoot(pathCand, canonTargets)) continue;
    if (!isArchivableMedia(record, origCand || pathCand)) { stats.skippedCount++; continue; }
    const res = archiveVolatileResourceRecord(record, chat, effectiveCtx);
    if (res.archived) { stats.archivedCount++; if (res.copied) stats.copiedCount++; if (res.changed) stats.changed = true; }
    else stats.failedCount++;
  }
  return stats;
}

export function resolveArchivedFallbackPath(chat, requestedPath, { resourcesBaseDir = "", sanitizeChatId = defaultSanitizeChatId } = {}) {
  if (!chat || !Array.isArray(chat.resources) || !requestedPath || !resourcesBaseDir) return "";
  const reqCanon = canonicalizeMediaPath(requestedPath);
  if (!reqCanon) return "";
  const safeChatId = (typeof sanitizeChatId === "function" ? sanitizeChatId : defaultSanitizeChatId)(chat.id);
  if (!isSafeSegment(safeChatId)) return "";
  let archivedDir;
  try { archivedDir = assertRealArchivedDirSync(resourcesBaseDir, safeChatId, { create: false }); } catch { return ""; }
  if (!archivedDir) return "";

  for (const r of chat.resources) {
    if (!r || typeof r !== "object") continue;
    const orig = canonicalizeMediaPath(r.meta?.originalPath || "");
    if (!orig || orig !== reqCanon) continue;
    for (const cand of [r.meta?.archivedPath, r.path]) {
      if (!cand) continue;
      const candCanon = canonicalizeMediaPath(cand);
      if (candCanon && path.dirname(candCanon) === archivedDir && isInsideRoot(candCanon, archivedDir) && isSafeSegment(path.basename(candCanon)) && isExistingRegularFile(candCanon)) {
        return candCanon;
      }
    }
  }
  return "";
}

export function collectMemberRemovalDirs({ member, agySnap = null, brainDirs = [], agyHomeDir = undefined } = {}) {
  const dirs = [];
  if (!member || typeof member !== "object") return dirs;
  const cids = new Set();
  for (const raw of [member.conversationId, ...(agySnap?.rawIds || [])]) {
    const cid = String(raw || "").trim();
    if (cid && !cid.includes("/") && !cid.includes("\\") && !cid.includes("..") && !cid.includes("\0")) cids.add(cid);
  }
  const bases = new Set(Array.isArray(brainDirs) ? brainDirs.filter(Boolean) : []);
  const home = typeof agyHomeDir === "function" ? agyHomeDir(agySnap?.env) : agyHomeDir || (agySnap?.env?.HOME ? path.join(String(agySnap.env.HOME), ".gemini", "antigravity-cli") : "");
  if (home && typeof home === "string" && home.trim()) bases.add(path.join(path.resolve(home.trim()), "brain"));
  for (const b of bases) for (const cid of cids) dirs.push(path.join(b, cid));
  if (member.ownedWorktree && member.worktreePath) dirs.push(member.worktreePath);
  return dirs;
}
