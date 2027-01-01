/**
 * Resource GC & safe evidence storage helpers for `state/resources`.
 * Pure Node 22 ESM — zero external dependencies.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_MAX_AUTO_SCREENSHOTS = 20;
export const DEFAULT_MAX_AUTO_SCREENSHOT_BYTES = 15 * 1024 * 1024;
export const AUTO_SCREENSHOT_FILE_RE = /^browser_screenshot_.*\.(?:png|jpe?g|webp)$/i;

export function isSafeResourceSegment(seg) {
  const s = String(seg || "");
  if (!s || s === "." || s === ".." || s.includes("/") || s.includes("\\") || s.includes("\0") || s.includes("..")) return false;
  return /^[a-zA-Z0-9._-]+$/.test(s);
}
function sanitizeSegment(raw) {
  const s = String(raw || "").trim();
  if (isSafeResourceSegment(s)) return s;
  return s.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+|\.+$/g, "") || "chat_default";
}
function isInsideRoot(candidatePath, rootPath) {
  if (!candidatePath || !rootPath) return false;
  const rel = path.relative(rootPath, candidatePath);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}
async function resolveRealRoot(dirPath) {
  const abs = path.resolve(String(dirPath || ""));
  try { return await fs.promises.realpath(abs); } catch { return abs; }
}
function resolveRealRootSync(dirPath) {
  const abs = path.resolve(String(dirPath || ""));
  try { return fs.realpathSync(abs); } catch { return abs; }
}
async function computeDirSizeAsync(dirPath) {
  let total = 0;
  let entries;
  try { entries = await fs.promises.readdir(dirPath, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) total += await computeDirSizeAsync(full);
    else if (entry.isFile()) {
      try { const st = await fs.promises.lstat(full); if (st.isFile() && !st.isSymbolicLink()) total += Number(st.size || 0); } catch { /* vanished */ }
    }
  }
  return total;
}

/** Safely and asynchronously delete `state/resources/<chatId>`. Rejects traversal & symlinks. */
export async function cleanupChatResourcesDir(resourcesDir, chatId) {
  const cid = String(chatId || "").trim();
  if (!resourcesDir || !isSafeResourceSegment(cid)) return { ok: false, removed: false, freedBytes: 0, reason: "invalid_path" };
  const realRoot = await resolveRealRoot(resourcesDir);
  const candidate = path.join(realRoot, cid);
  if (!isInsideRoot(candidate, realRoot)) return { ok: false, removed: false, freedBytes: 0, reason: "outside_root" };

  let lstat;
  try { lstat = await fs.promises.lstat(candidate); } catch (err) {
    if (err?.code === "ENOENT") return { ok: true, removed: false, path: candidate, freedBytes: 0 };
    return { ok: false, removed: false, path: candidate, freedBytes: 0, reason: err?.message || "lstat_failed" };
  }
  if (lstat.isSymbolicLink()) return { ok: false, removed: false, path: candidate, freedBytes: 0, reason: "symlink_refused" };
  const realTarget = await resolveRealRoot(candidate);
  if (!isInsideRoot(realTarget, realRoot)) return { ok: false, removed: false, path: candidate, freedBytes: 0, reason: "outside_root" };

  const freedBytes = lstat.isDirectory() ? await computeDirSizeAsync(realTarget) : Number(lstat.size || 0);
  await fs.promises.rm(realTarget, { recursive: true, force: true });
  return { ok: true, removed: true, path: realTarget, freedBytes };
}

/** Scan `resourcesDir` and delete (or report when `dryRun: true`) orphaned chat directories. */
export async function pruneOrphanResourceDirs(resourcesDir, activeChatIds = [], { dryRun = false } = {}) {
  const empty = { ok: false, dryRun: Boolean(dryRun), scanned: 0, orphaned: [], removed: [], skipped: [], freedBytes: 0 };
  if (!resourcesDir || typeof resourcesDir !== "string") return empty;
  const activeSet = new Set();
  const iter = activeChatIds instanceof Set ? activeChatIds : Array.isArray(activeChatIds) ? activeChatIds : [];
  for (const raw of iter) {
    const id = String(raw || "").trim();
    if (!id) continue;
    activeSet.add(id);
    activeSet.add(sanitizeSegment(id));
  }
  const realRoot = await resolveRealRoot(resourcesDir);
  let entries;
  try { entries = await fs.promises.readdir(realRoot, { withFileTypes: true }); } catch (err) {
    if (err?.code === "ENOENT") return { ...empty, ok: true };
    return { ...empty, error: err?.message || "readdir_failed" };
  }
  const orphaned = [], removed = [], skipped = [];
  let scanned = 0, freedBytes = 0;
  for (const entry of entries) {
    scanned++;
    if (entry.isSymbolicLink() || !entry.isDirectory() || !isSafeResourceSegment(entry.name)) { skipped.push(entry.name); continue; }
    if (activeSet.has(entry.name)) continue;
    const target = path.join(realRoot, entry.name);
    if (!isInsideRoot(target, realRoot)) { skipped.push(entry.name); continue; }
    const bytes = await computeDirSizeAsync(target);
    orphaned.push({ chatId: entry.name, path: target, bytes });
    freedBytes += bytes;
    if (!dryRun) { await fs.promises.rm(target, { recursive: true, force: true }); removed.push(entry.name); }
  }
  return { ok: true, dryRun: Boolean(dryRun), scanned, orphaned, removed, skipped, freedBytes };
}

function extractOwnedResourceTarget(resourcesRoot, chatId, resource) {
  if (!resource || typeof resource !== "object") return null;
  const metaName = String(resource.meta?.fileName || "").trim();
  if (isSafeResourceSegment(metaName)) return { subdir: "", fileName: metaName, relPath: metaName };
  for (const urlField of [resource.url, resource.rawUrl]) {
    const m = String(urlField || "").trim().match(/^\/api\/resource-files\/([^/?#]+)\/([^/?#]+)$/);
    if (!m) continue;
    try {
      const uc = decodeURIComponent(m[1]), uf = decodeURIComponent(m[2]);
      if ((uc === chatId || sanitizeSegment(uc) === chatId) && isSafeResourceSegment(uf)) {
        return { subdir: "", fileName: uf, relPath: uf };
      }
    } catch { /* ignore bad uri */ }
  }
  const chatDir = path.join(resolveRealRootSync(resourcesRoot), chatId);
  const archivedDir = path.join(chatDir, "archived");
  for (const rawField of [resource.meta?.archivedPath, resource.path]) {
    const rawPath = String(rawField || "").trim();
    if (!rawPath) continue;
    const absPath = path.resolve(rawPath);
    const resolved = path.join(resolveRealRootSync(path.dirname(absPath)), path.basename(absPath));
    const base = path.basename(resolved);
    if (!isSafeResourceSegment(base)) continue;
    if (isInsideRoot(resolved, chatDir) && path.dirname(resolved) === chatDir) {
      return { subdir: "", fileName: base, relPath: base };
    }
    if (isInsideRoot(resolved, archivedDir) && path.dirname(resolved) === archivedDir) {
      return { subdir: "archived", fileName: base, relPath: path.join("archived", base) };
    }
  }
  return null;
}

/** Synchronously unlink the file owned by `resource` strictly within `<resourcesDir>/<chatId>/` or its `archived/` subdir. */
export function removeResourceFileSafeSync(resourcesDir, chatId, resource) {
  const cid = String(chatId || "").trim();
  if (!resourcesDir || !isSafeResourceSegment(cid) || !resource) return { removed: false, fileName: "", reason: "invalid_args" };
  const owned = extractOwnedResourceTarget(resourcesDir, cid, resource);
  if (!owned) return { removed: false, fileName: "", reason: "not_owned_file" };
  const chatDir = path.join(resolveRealRootSync(resourcesDir), cid);
  let targetDir = chatDir;
  if (owned.subdir) {
    targetDir = path.join(chatDir, owned.subdir);
    let dst;
    try { dst = fs.lstatSync(targetDir); } catch { return { removed: false, fileName: owned.relPath, reason: "not_found" }; }
    if (!dst.isDirectory() || dst.isSymbolicLink() || !isInsideRoot(targetDir, chatDir)) {
      return { removed: false, fileName: owned.relPath, reason: "unsafe_dir" };
    }
  }
  const target = path.join(targetDir, owned.fileName);
  if (!isInsideRoot(target, chatDir)) return { removed: false, fileName: owned.relPath, reason: "outside_root" };
  let st;
  try { st = fs.lstatSync(target); } catch { return { removed: false, fileName: owned.relPath, reason: "not_found" }; }
  if (!st.isFile() || st.isSymbolicLink()) return { removed: false, fileName: owned.relPath, reason: "not_regular_file" };
  try { fs.unlinkSync(target); return { removed: true, fileName: owned.relPath, path: target, freedBytes: Number(st.size || 0) }; } catch (err) {
    return { removed: false, fileName: owned.relPath, reason: err?.message || "unlink_failed" };
  }
}

function buildProtectedScreenshotSet(chatResources, protectFileName) {
  const pinnedNames = new Set();
  const protectedNames = new Set();
  const autoMetaNames = new Set();
  if (protectFileName && isSafeResourceSegment(protectFileName)) protectedNames.add(protectFileName);
  if (Array.isArray(chatResources)) {
    for (const r of chatResources) {
      if (!r || typeof r !== "object") continue;
      if (r.meta?.archivedPath && !r.meta?.fileName) continue;
      const fn = String(r.meta?.fileName || "").trim() || (r.path ? path.basename(String(r.path)) : "");
      if (!fn || !isSafeResourceSegment(fn)) continue;
      if (r.pinned === true || r.manual === true) { pinnedNames.add(fn); protectedNames.add(fn); }
      else if (r.meta?.autoScreenshot === true || AUTO_SCREENSHOT_FILE_RE.test(fn)) autoMetaNames.add(fn);
    }
  }
  return { pinnedNames, protectedNames, autoMetaNames };
}

function selectAutoScreenshotEvictions(files, { protectedNames, pinnedNames, protectFileName, maxCount, maxBytes }) {
  const limitCount = Math.max(0, Math.floor(Number(maxCount ?? DEFAULT_MAX_AUTO_SCREENSHOTS)));
  const limitBytes = Math.max(0, Math.floor(Number(maxBytes ?? DEFAULT_MAX_AUTO_SCREENSHOT_BYTES)));
  const keptProtect = protectFileName && !pinnedNames?.has(protectFileName) ? files.find((f) => f.fileName === protectFileName) : null;
  let keptCount = keptProtect ? 1 : 0;
  let keptBytes = keptProtect ? keptProtect.size : 0;
  const candidates = files.filter((f) => !protectedNames.has(f.fileName)).sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.fileName.localeCompare(a.fileName));
  const evicted = [];
  for (const file of candidates) {
    if (keptCount < limitCount && keptBytes + file.size <= limitBytes) { keptCount++; keptBytes += file.size; }
    else evicted.push(file);
  }
  return { totalAuto: candidates.length + (keptProtect ? 1 : 0), keptCount, keptBytes, evicted };
}

function stripEvictedResources(chatResources, evictedSet) {
  if (!Array.isArray(chatResources) || evictedSet.size === 0) return;
  for (let i = chatResources.length - 1; i >= 0; i--) {
    const r = chatResources[i];
    if (!r || r.pinned === true || r.manual === true || (r.meta?.archivedPath && !r.meta?.fileName)) continue;
    const fn = String(r.meta?.fileName || "").trim() || (r.path ? path.basename(String(r.path)) : "");
    if (fn && evictedSet.has(fn)) chatResources.splice(i, 1);
  }
}

function emptyPruneResult(ok, dryRun) {
  return { ok, dryRun: Boolean(dryRun), totalAuto: 0, keptCount: 0, keptBytes: 0, evicted: [], evictedFileNames: [], freedBytes: 0 };
}

/** Synchronously enforce rolling count/byte quotas on auto `browser_screenshot_*` files. */
export function pruneAutoScreenshotsSync(resourcesDir, chatId, chatResources = [], opts = {}) {
  const { maxCount = DEFAULT_MAX_AUTO_SCREENSHOTS, maxBytes = DEFAULT_MAX_AUTO_SCREENSHOT_BYTES, dryRun = false, protectFileName = "", mutateResources = false } = opts;
  const cid = String(chatId || "").trim();
  if (!resourcesDir || !isSafeResourceSegment(cid)) return emptyPruneResult(false, dryRun);
  const realRoot = resolveRealRootSync(resourcesDir);
  const chatDir = path.join(realRoot, cid);
  if (!isInsideRoot(chatDir, realRoot)) return emptyPruneResult(false, dryRun);
  let entries;
  try { entries = fs.readdirSync(chatDir, { withFileTypes: true }); } catch { return emptyPruneResult(true, dryRun); }
  const { pinnedNames, protectedNames, autoMetaNames } = buildProtectedScreenshotSet(chatResources, protectFileName);
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink() || !isSafeResourceSegment(entry.name)) continue;
    if (!AUTO_SCREENSHOT_FILE_RE.test(entry.name) && !autoMetaNames.has(entry.name)) continue;
    const filePath = path.join(chatDir, entry.name);
    try { const st = fs.lstatSync(filePath); if (st.isFile() && !st.isSymbolicLink()) files.push({ fileName: entry.name, filePath, size: Number(st.size || 0), mtimeMs: Number(st.mtimeMs || 0) }); } catch { /* vanished */ }
  }
  const plan = selectAutoScreenshotEvictions(files, { protectedNames, pinnedNames, protectFileName, maxCount, maxBytes });
  let freedBytes = 0;
  const evictedFileNames = [];
  for (const file of plan.evicted) {
    if (!dryRun) { try { fs.unlinkSync(file.filePath); } catch { continue; } }
    freedBytes += file.size;
    evictedFileNames.push(file.fileName);
  }
  if (!dryRun && mutateResources && evictedFileNames.length > 0) stripEvictedResources(chatResources, new Set(evictedFileNames));
  return { ok: true, dryRun: Boolean(dryRun), ...plan, evictedFileNames, freedBytes };
}

/** Asynchronously enforce rolling count/byte quotas on auto `browser_screenshot_*` files. */
export async function pruneAutoScreenshots(resourcesDir, chatId, chatResources = [], opts = {}) {
  const { maxCount = DEFAULT_MAX_AUTO_SCREENSHOTS, maxBytes = DEFAULT_MAX_AUTO_SCREENSHOT_BYTES, dryRun = false, protectFileName = "", mutateResources = false } = opts;
  const cid = String(chatId || "").trim();
  if (!resourcesDir || !isSafeResourceSegment(cid)) return emptyPruneResult(false, dryRun);
  const realRoot = await resolveRealRoot(resourcesDir);
  const chatDir = path.join(realRoot, cid);
  if (!isInsideRoot(chatDir, realRoot)) return emptyPruneResult(false, dryRun);
  let entries;
  try { entries = await fs.promises.readdir(chatDir, { withFileTypes: true }); } catch { return emptyPruneResult(true, dryRun); }
  const { pinnedNames, protectedNames, autoMetaNames } = buildProtectedScreenshotSet(chatResources, protectFileName);
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink() || !isSafeResourceSegment(entry.name)) continue;
    if (!AUTO_SCREENSHOT_FILE_RE.test(entry.name) && !autoMetaNames.has(entry.name)) continue;
    const filePath = path.join(chatDir, entry.name);
    try { const st = await fs.promises.lstat(filePath); if (st.isFile() && !st.isSymbolicLink()) files.push({ fileName: entry.name, filePath, size: Number(st.size || 0), mtimeMs: Number(st.mtimeMs || 0) }); } catch { /* vanished */ }
  }
  const plan = selectAutoScreenshotEvictions(files, { protectedNames, pinnedNames, protectFileName, maxCount, maxBytes });
  let freedBytes = 0;
  const evictedFileNames = [];
  for (const file of plan.evicted) {
    if (!dryRun) { try { await fs.promises.unlink(file.filePath); } catch { continue; } }
    freedBytes += file.size;
    evictedFileNames.push(file.fileName);
  }
  if (!dryRun && mutateResources && evictedFileNames.length > 0) stripEvictedResources(chatResources, new Set(evictedFileNames));
  return { ok: true, dryRun: Boolean(dryRun), ...plan, evictedFileNames, freedBytes };
}

/** Shared evidence payload validator & record builder for sync and async writes. */
export function prepareEvidenceWrite(chat, payload = {}, helpers = {}) {
  const { maxEvidenceBytes = 30 * 1024 * 1024, extByMime = {}, guessMimeType = () => "application/octet-stream", imageExts = new Set(), videoExts = new Set(), makeError = (msg, status) => Object.assign(new Error(msg), { statusCode: status }) } = helpers;
  if (!chat || !chat.id) throw makeError("Invalid chat", 400);
  let resolvedMime = String(payload.mimeType || "").trim();
  let bytes = Buffer.isBuffer(payload.buffer) ? payload.buffer : null;
  if (!bytes && typeof payload.dataBase64 === "string" && payload.dataBase64.trim()) {
    let rawB64 = payload.dataBase64.trim();
    const m = rawB64.match(/^data:([^;]+);base64,(.*)$/is);
    if (m) { if (!resolvedMime) resolvedMime = m[1].trim().toLowerCase(); rawB64 = m[2]; }
    bytes = Buffer.from(rawB64, "base64");
  }
  if (!bytes || bytes.length === 0) throw makeError("Empty evidence file payload", 400);
  if (bytes.length > maxEvidenceBytes) throw makeError(`Evidence file exceeds ${Math.round(maxEvidenceBytes / (1024 * 1024))}MB limit`, 413);
  const origExt = path.extname(String(payload.name || "")).toLowerCase();
  const ext = (origExt && /^[.][a-z0-9]{1,8}$/.test(origExt) ? origExt : "") || extByMime[resolvedMime.toLowerCase()] || ".png";
  if (!resolvedMime) resolvedMime = guessMimeType(ext);
  const baseSlug = path.basename(String(payload.name || "evidence"), origExt).replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "").slice(0, 40) || "evidence";
  const safeFileName = `${baseSlug}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}${ext}`;
  const serveUrl = `/api/resource-files/${encodeURIComponent(chat.id)}/${encodeURIComponent(safeFileName)}`;
  const subtype = videoExts.has(ext) || resolvedMime.startsWith("video/") ? "video" : imageExts.has(ext) || resolvedMime.startsWith("image/") ? "image" : "file";
  const isAutoScreenshot = AUTO_SCREENSHOT_FILE_RE.test(safeFileName) || payload.meta?.autoScreenshot === true;
  return {
    bytes, safeFileName, isAutoScreenshot,
    record: {
      dedupeKey: `evidence:file:${sanitizeSegment(chat.id)}:${safeFileName}`,
      kind: payload.kind || "evidence", subtype,
      title: String(payload.title || payload.name || safeFileName).trim(),
      url: serveUrl, rawUrl: serveUrl, mimeType: resolvedMime,
      summary: String(payload.summary || "").trim() || `${Math.max(1, Math.round(bytes.length / 1024))} KB`,
      status: "info", linkedTestId: String(payload.linkedTestId || "").trim(),
      meta: { ...(payload.meta && typeof payload.meta === "object" ? payload.meta : {}), fileName: safeFileName, size: bytes.length, ...(isAutoScreenshot ? { autoScreenshot: true } : {}), ...(payload.url ? { sourceUrl: String(payload.url) } : {}) },
    },
  };
}
