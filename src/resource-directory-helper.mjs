import fs from "node:fs";
import path from "node:path";

export const DIR_PREVIEW_MAX_ENTRIES = 500;
export const RAW_FILE_URL_RE = /\/api\/chats\/[^/]+\/files\/raw(?:\?|$)/;
const DIR_HINT_VALUES = new Set(["dir", "directory", "folder"]);

export function safeIsDirectory(targetPath) {
  if (!targetPath) return false;
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

export function safeIsFile(targetPath) {
  if (!targetPath) return false;
  try {
    return fs.statSync(targetPath).isFile();
  } catch {
    return false;
  }
}

export function isDirectoryResourceHint(input) {
  if (!input || typeof input !== "object") return false;
  const kind = String(input.kind || "").trim().toLowerCase();
  const subtype = String(input.subtype || "").trim().toLowerCase();
  const mime = String(input.mimeType || "").trim().toLowerCase();
  return DIR_HINT_VALUES.has(kind) || DIR_HINT_VALUES.has(subtype) || mime === "inode/directory";
}

export function sanitizeDirectoryRawUrl(rawUrl) {
  const value = String(rawUrl || "").trim();
  return value && !RAW_FILE_URL_RE.test(value) ? value : "";
}

export function resolveDirectoryResourceTitle(title, resolvedPath, rawUrl = "") {
  const explicit = String(title || "").trim();
  if (explicit) return explicit;
  if (resolvedPath) {
    const trimmed = String(resolvedPath).trim();
    const base = path.basename(trimmed);
    return base || trimmed;
  }
  return String(rawUrl || "").trim() || "未命名资源";
}

export function shouldNormalizePersistedDirectory(item, expandPath) {
  if (!item || typeof item !== "object") return false;
  if (!item.path || item.kind === "test") return false;
  if (/^https?:\/\//i.test(String(item.url || "").trim())) return false;
  const candidate = typeof expandPath === "function" ? expandPath(item.path) : item.path;
  return safeIsDirectory(candidate);
}

export function applyDirectoryNormalization(patchItem) {
  patchItem.subtype = "dir";
  patchItem.mimeType = "inode/directory";
  if (RAW_FILE_URL_RE.test(String(patchItem.rawUrl || ""))) patchItem.rawUrl = "";
  if (RAW_FILE_URL_RE.test(String(patchItem.url || ""))) patchItem.url = "";
  return patchItem;
}

export function buildDirectoryPreviewPayload(resolved, stat, tree, showHidden = false, maxEntries = DIR_PREVIEW_MAX_ENTRIES) {
  const allEntries = Array.isArray(tree?.entries) ? tree.entries : [];
  let dirCount = 0;
  let fileCount = 0;
  for (const entry of allEntries) {
    if (entry?.type === "dir" || entry?.type === "directory") dirCount++;
    else fileCount++;
  }
  const cap = Math.max(1, Number(maxEntries) || DIR_PREVIEW_MAX_ENTRIES);
  const entries = allEntries.slice(0, cap);
  return {
    kind: "directory",
    path: resolved,
    name: path.basename(resolved) || resolved,
    ext: "",
    mimeType: "inode/directory",
    size: 0,
    mtimeMs: Number(stat?.mtimeMs || 0),
    content: "",
    truncated: allEntries.length > entries.length,
    language: "",
    lineCount: 0,
    rawUrl: "",
    showHidden: Boolean(showHidden),
    entries,
    totalEntries: allEntries.length,
    dirCount,
    fileCount,
  };
}
