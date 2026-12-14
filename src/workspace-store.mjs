import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeJsonAtomic } from "./chat-store.mjs";

export const WORKSPACE_STORE_VERSION = 1;
export const WORKSPACE_NONE = "__none__";
export const WORKSPACE_PERMISSION_MODES = Object.freeze(["readonly", "safe_auto", "full_auto"]);
const ENV_VAR_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MAX_WORKSPACE_INSTRUCTIONS_CHARS = 32_000;
const MAX_WORKSPACE_ENV_VARS = 100;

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

/**
 * Normalize a workspace folder path:
 * - trim whitespace
 * - expand leading `~` or `~/` (or `~\`) to `os.homedir()`
 * - resolve via `path.resolve(...)`
 * - strip trailing slashes for non-root paths
 */
export function normalizeWorkspaceFolderPath(rawPath) {
  if (typeof rawPath !== "string") return "";
  let cleaned = rawPath.trim();
  if (!cleaned) return "";

  if (cleaned === "~") {
    cleaned = os.homedir();
  } else if (cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
    cleaned = path.join(os.homedir(), cleaned.slice(2));
  }

  let resolved = path.resolve(cleaned);
  const root = path.parse(resolved).root;
  if (resolved !== root) {
    resolved = resolved.replace(/[\\/]+$/, "");
    if (!resolved) resolved = root;
  }
  return resolved;
}

/**
 * Normalize an array (or single string) of folder paths with order-preserving deduplication.
 */
export function normalizeWorkspaceFolders(foldersInput) {
  const items = Array.isArray(foldersInput)
    ? foldersInput
    : typeof foldersInput === "string"
      ? [foldersInput]
      : [];
  const seen = new Set();
  const out = [];
  for (const raw of items) {
    const normalized = normalizeWorkspaceFolderPath(raw);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

const DIR_EXISTS_CACHE_TTL_MS = 2000;
const DIR_EXISTS_CACHE_MAX = 1024;
const _dirExistsCache = new Map(); // dirPath -> { exists: boolean, expiresAt: number }

export function invalidateDirCache(dirPath = "") {
  if (!dirPath) {
    _dirExistsCache.clear();
    return;
  }
  const key = String(dirPath);
  _dirExistsCache.delete(key);
  const norm = normalizeWorkspaceFolderPath(key);
  if (norm && norm !== key) {
    _dirExistsCache.delete(norm);
  }
}

export function isExistingDir(dirPath, { bypassCache = false } = {}) {
  if (!dirPath || typeof dirPath !== "string") return false;
  const now = Date.now();
  if (!bypassCache) {
    const cached = _dirExistsCache.get(dirPath);
    if (cached && cached.expiresAt > now) {
      return cached.exists;
    }
  }
  let exists = false;
  try {
    exists = fs.statSync(dirPath).isDirectory();
  } catch {
    exists = false;
  }
  if (_dirExistsCache.size >= DIR_EXISTS_CACHE_MAX) {
    // Evict oldest entry (Map preserves insertion order)
    const oldest = _dirExistsCache.keys().next().value;
    if (oldest !== undefined) _dirExistsCache.delete(oldest);
  }
  _dirExistsCache.set(dirPath, { exists, expiresAt: now + DIR_EXISTS_CACHE_TTL_MS });
  return exists;
}

export function isPathInsideFolder(targetPath, folderPath) {
  const normTarget = normalizeWorkspaceFolderPath(targetPath);
  const normFolder = normalizeWorkspaceFolderPath(folderPath);
  if (!normTarget || !normFolder) return false;
  if (normTarget === normFolder) return true;
  const rel = path.relative(normFolder, normTarget);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function normalizeWorkspaceColor(color) {
  if (color === undefined || color === null) return "";
  return String(color).trim().slice(0, 32);
}

export function normalizeWorkspaceInstructions(raw) {
  if (raw === undefined || raw === null) return "";
  return String(raw).replace(/\r\n/g, "\n").trim().slice(0, MAX_WORKSPACE_INSTRUCTIONS_CHARS);
}

export function normalizeWorkspaceDefaultModel(raw) {
  if (raw === undefined || raw === null) return "";
  return String(raw).trim().slice(0, 120);
}

export function normalizeWorkspaceDefaultEffort(raw) {
  if (raw === undefined || raw === null) return "";
  return String(raw).trim().slice(0, 32);
}

export function normalizeWorkspacePermissionMode(raw, { strict = false } = {}) {
  if (raw === undefined || raw === null) return "";
  const val = String(raw).trim();
  if (!val) return "";
  if (WORKSPACE_PERMISSION_MODES.includes(val)) return val;
  if (strict) {
    throw createHttpError(
      `defaultPermissionMode 仅支持 readonly | safe_auto | full_auto，收到: ${val}`,
      400,
    );
  }
  return "";
}

export function normalizeWorkspacePreviewCommand(raw) {
  if (raw === undefined || raw === null) return "";
  return String(raw).trim().slice(0, 1000);
}

export function normalizeWorkspaceEnvVars(raw, { strict = false } = {}) {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) {
    if (strict) {
      throw createHttpError("envVars 必须为键值对对象", 400);
    }
    return {};
  }
  const out = {};
  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    const key = String(rawKey ?? "").trim();
    if (!key) continue;
    if (!ENV_VAR_KEY_RE.test(key)) {
      if (strict) {
        throw createHttpError(`环境变量名非法: ${key}（需匹配 ^[A-Za-z_][A-Za-z0-9_]*$）`, 400);
      }
      continue;
    }
    if (count >= MAX_WORKSPACE_ENV_VARS) {
      if (strict) {
        throw createHttpError(`环境变量数量不能超过 ${MAX_WORKSPACE_ENV_VARS} 个`, 400);
      }
      break;
    }
    if (rawVal === undefined || rawVal === null) continue;
    out[key] = String(rawVal).slice(0, 4096);
    count += 1;
  }
  return out;
}

export function serializeWorkspace(ws) {
  if (!isPlainObject(ws)) return null;
  const folders = normalizeWorkspaceFolders(ws.folders);
  return {
    id: String(ws.id || ""),
    name: String(ws.name || ""),
    folders,
    color: normalizeWorkspaceColor(ws.color),
    instructions: normalizeWorkspaceInstructions(ws.instructions),
    defaultModel: normalizeWorkspaceDefaultModel(ws.defaultModel),
    defaultEffort: normalizeWorkspaceDefaultEffort(ws.defaultEffort),
    defaultPermissionMode: normalizeWorkspacePermissionMode(ws.defaultPermissionMode, { strict: false }),
    defaultPreviewCommand: normalizeWorkspacePreviewCommand(ws.defaultPreviewCommand),
    envVars: normalizeWorkspaceEnvVars(ws.envVars, { strict: false }),
    createdAt: Number(ws.createdAt || 0),
    updatedAt: Number(ws.updatedAt || 0),
    folderMeta: folders.map((p) => ({
      path: p,
      name: path.basename(p) || p,
      exists: isExistingDir(p),
    })),
  };
}

function normalizeStoredWorkspace(raw) {
  if (!isPlainObject(raw)) return null;
  const id = String(raw.id || "").trim();
  const name = String(raw.name || "").trim();
  if (!id || !name) return null;
  const now = Date.now();
  return {
    id,
    name,
    folders: normalizeWorkspaceFolders(raw.folders),
    color: normalizeWorkspaceColor(raw.color),
    instructions: normalizeWorkspaceInstructions(raw.instructions),
    defaultModel: normalizeWorkspaceDefaultModel(raw.defaultModel),
    defaultEffort: normalizeWorkspaceDefaultEffort(raw.defaultEffort),
    defaultPermissionMode: normalizeWorkspacePermissionMode(raw.defaultPermissionMode, { strict: false }),
    defaultPreviewCommand: normalizeWorkspacePreviewCommand(raw.defaultPreviewCommand),
    envVars: normalizeWorkspaceEnvVars(raw.envVars, { strict: false }),
    createdAt: Number(raw.createdAt || now),
    updatedAt: Number(raw.updatedAt || raw.createdAt || now),
  };
}

export class WorkspaceStore {
  constructor(options = {}) {
    if (!isPlainObject(options)) {
      const received =
        options === null
          ? "null"
          : Array.isArray(options)
            ? "array"
            : typeof options === "object" && options.constructor?.name
              ? options.constructor.name
              : typeof options;
      throw new TypeError(
        `WorkspaceStore constructor expects an options object ({ rootDir, stateDir, statePath, logger }), got ${received}`,
      );
    }
    const { rootDir, stateDir, statePath, logger } = options;
    this.rootDir = path.resolve(rootDir || process.cwd());
    if (statePath) {
      this.statePath = path.resolve(statePath);
      this.stateDir = path.dirname(this.statePath);
    } else {
      this.stateDir = stateDir ? path.resolve(stateDir) : path.join(this.rootDir, "state");
      this.statePath = path.join(this.stateDir, "workspaces.json");
    }
    this.logger = logger || console;
    this._workspaces = [];
    this._workspaceById = new Map();
    this._listeners = new Set();
    this.load();
  }

  _rebuildIndex() {
    this._workspaceById.clear();
    for (const ws of this._workspaces) {
      if (ws?.id) this._workspaceById.set(ws.id, ws);
    }
  }

  _nextId() {
    const rand = crypto.randomBytes(3).toString("hex");
    return `ws_${Date.now()}_${rand}`;
  }

  onEvent(listener) {
    if (typeof listener !== "function") return () => {};
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _emit(action, payload = {}) {
    const snapshot = this.list();
    for (const fn of this._listeners) {
      try {
        fn({
          type: "workspaces_updated",
          action,
          workspaces: snapshot,
          ...payload,
        });
      } catch (err) {
        this.logger?.warn?.(`[workspace-store] listener error: ${err.message}`);
      }
    }
  }

  load() {
    if (!fs.existsSync(this.statePath)) {
      this._workspaces = [];
      return this.list();
    }
    try {
      const rawText = fs.readFileSync(this.statePath, "utf8");
      const parsed = JSON.parse(rawText);
      const list = Array.isArray(parsed)
        ? parsed
        : isPlainObject(parsed) && Array.isArray(parsed.workspaces)
          ? parsed.workspaces
          : [];
      const seenIds = new Set();
      const normalized = [];
      for (const item of list) {
        const ws = normalizeStoredWorkspace(item);
        if (!ws || seenIds.has(ws.id)) continue;
        seenIds.add(ws.id);
        normalized.push(ws);
      }
      this._workspaces = normalized;
    } catch (err) {
      this.logger?.warn?.(`[workspace-store] failed to load ${this.statePath}: ${err.message}`);
      this._workspaces = [];
    }
    this._rebuildIndex();
    return this.list();
  }

  _persist() {
    const payload = {
      version: WORKSPACE_STORE_VERSION,
      updatedAt: Date.now(),
      workspaces: this._workspaces.map((ws) => ({
        id: ws.id,
        name: ws.name,
        folders: [...ws.folders],
        color: ws.color,
        instructions: normalizeWorkspaceInstructions(ws.instructions),
        defaultModel: normalizeWorkspaceDefaultModel(ws.defaultModel),
        defaultEffort: normalizeWorkspaceDefaultEffort(ws.defaultEffort),
        defaultPermissionMode: normalizeWorkspacePermissionMode(ws.defaultPermissionMode, { strict: false }),
        defaultPreviewCommand: normalizeWorkspacePreviewCommand(ws.defaultPreviewCommand),
        envVars: normalizeWorkspaceEnvVars(ws.envVars, { strict: false }),
        createdAt: ws.createdAt,
        updatedAt: ws.updatedAt,
      })),
    };
    writeJsonAtomic(this.statePath, payload);
  }

  count() {
    return this._workspaces.length;
  }

  has(workspaceId) {
    const id = String(workspaceId || "").trim();
    if (!id) return false;
    return this._workspaceById.has(id);
  }

  list() {
    return this._workspaces.map((ws) => serializeWorkspace(ws));
  }

  /**
   * Lightweight internal lookup returning stored workspace metadata without
   * computing `folderMeta.exists` via synchronous `fs.statSync` syscalls.
   */
  getRaw(workspaceId) {
    const id = String(workspaceId || "").trim();
    if (!id) return null;
    return this._workspaceById.get(id) || null;
  }

  get(workspaceId) {
    const id = String(workspaceId || "").trim();
    if (!id) return null;
    const found = this._workspaceById.get(id);
    return found ? serializeWorkspace(found) : null;
  }

  getWorkspace(workspaceId) {
    return this.get(workspaceId);
  }

  findMatchingWorkspace(dirPath, { excludeWorkspaceId = "" } = {}) {
    const normTarget = normalizeWorkspaceFolderPath(dirPath);
    if (!normTarget) return null;
    const excludeId = String(excludeWorkspaceId || "").trim();
    let bestWs = null;
    let bestLen = -1;
    for (const ws of this._workspaces) {
      if (excludeId && ws.id === excludeId) continue;
      for (const folder of ws.folders || []) {
        const normFolder = normalizeWorkspaceFolderPath(folder);
        if (isPathInsideFolder(normTarget, normFolder) && normFolder.length > bestLen) {
          bestLen = normFolder.length;
          bestWs = ws;
        }
      }
    }
    return bestWs ? serializeWorkspace(bestWs) : null;
  }

  create({
    name,
    folders = [],
    color = "",
    instructions = "",
    defaultModel = "",
    defaultEffort = "",
    defaultPermissionMode = "",
    defaultPreviewCommand = "",
    envVars = {},
  } = {}) {
    const cleanName = String(name ?? "").trim();
    if (!cleanName) {
      throw createHttpError("工作区名称不能为空", 400);
    }
    if (folders !== undefined && folders !== null && !Array.isArray(folders) && typeof folders !== "string") {
      throw createHttpError("folders 必须为路径数组", 400);
    }
    const cleanPermissionMode = normalizeWorkspacePermissionMode(defaultPermissionMode, { strict: true });
    const cleanEnvVars = normalizeWorkspaceEnvVars(envVars, { strict: true });
    const now = Date.now();
    const record = {
      id: this._nextId(),
      name: cleanName,
      folders: normalizeWorkspaceFolders(folders),
      color: normalizeWorkspaceColor(color),
      instructions: normalizeWorkspaceInstructions(instructions),
      defaultModel: normalizeWorkspaceDefaultModel(defaultModel),
      defaultEffort: normalizeWorkspaceDefaultEffort(defaultEffort),
      defaultPermissionMode: cleanPermissionMode,
      defaultPreviewCommand: normalizeWorkspacePreviewCommand(defaultPreviewCommand),
      envVars: cleanEnvVars,
      createdAt: now,
      updatedAt: now,
    };
    this._workspaces.push(record);
    this._workspaceById.set(record.id, record);
    for (const f of record.folders) invalidateDirCache(f);
    this._persist();
    const serialized = serializeWorkspace(record);
    this._emit("created", { workspace: serialized, workspaceId: record.id });
    return serialized;
  }

  update(workspaceId, patch = {}) {
    const id = String(workspaceId || "").trim();
    const ws = this._workspaceById.get(id);
    if (!ws) {
      throw createHttpError(`工作区不存在: ${id}`, 404);
    }
    if (!isPlainObject(patch)) {
      throw createHttpError("更新参数必须为对象", 400);
    }

    // Validate all fields before mutating in-memory record so failed updates stay atomic
    const next = {};
    if (patch.name !== undefined) {
      const cleanName = String(patch.name ?? "").trim();
      if (!cleanName) {
        throw createHttpError("工作区名称不能为空", 400);
      }
      next.name = cleanName;
    }

    if (patch.folders !== undefined) {
      if (!Array.isArray(patch.folders)) {
        throw createHttpError("folders 必须为路径数组", 400);
      }
      next.folders = normalizeWorkspaceFolders(patch.folders);
    }

    if (patch.color !== undefined) {
      next.color = normalizeWorkspaceColor(patch.color);
    }

    if (patch.instructions !== undefined) {
      next.instructions = normalizeWorkspaceInstructions(patch.instructions);
    }

    if (patch.defaultModel !== undefined) {
      next.defaultModel = normalizeWorkspaceDefaultModel(patch.defaultModel);
    }

    if (patch.defaultEffort !== undefined) {
      next.defaultEffort = normalizeWorkspaceDefaultEffort(patch.defaultEffort);
    }

    if (patch.defaultPermissionMode !== undefined) {
      next.defaultPermissionMode = normalizeWorkspacePermissionMode(patch.defaultPermissionMode, { strict: true });
    }

    if (patch.defaultPreviewCommand !== undefined) {
      next.defaultPreviewCommand = normalizeWorkspacePreviewCommand(patch.defaultPreviewCommand);
    }

    if (patch.envVars !== undefined) {
      next.envVars = normalizeWorkspaceEnvVars(patch.envVars, { strict: true });
    }

    Object.assign(ws, next);
    if (next.folders) {
      for (const f of ws.folders) invalidateDirCache(f);
    }

    ws.updatedAt = Date.now();
    this._persist();
    const serialized = serializeWorkspace(ws);
    this._emit("updated", { workspace: serialized, workspaceId: ws.id });
    return serialized;
  }

  addFolders(workspaceId, pathsInput) {
    const id = String(workspaceId || "").trim();
    const ws = this._workspaceById.get(id);
    if (!ws) {
      throw createHttpError(`工作区不存在: ${id}`, 404);
    }
    const incoming = normalizeWorkspaceFolders(pathsInput);
    if (incoming.length === 0) {
      throw createHttpError("请提供至少一个有效的文件夹路径", 400);
    }
    const nextFolders = normalizeWorkspaceFolders([...ws.folders, ...incoming]);
    ws.folders = nextFolders;
    for (const f of incoming) invalidateDirCache(f);
    ws.updatedAt = Date.now();
    this._persist();
    const serialized = serializeWorkspace(ws);
    this._emit("folders_added", { workspace: serialized, workspaceId: ws.id });
    return serialized;
  }

  removeFolder(workspaceId, folderPath) {
    const id = String(workspaceId || "").trim();
    const ws = this._workspaceById.get(id);
    if (!ws) {
      throw createHttpError(`工作区不存在: ${id}`, 404);
    }
    const target = normalizeWorkspaceFolderPath(folderPath);
    if (!target) {
      throw createHttpError("请提供要移除的文件夹路径", 400);
    }
    const nextFolders = ws.folders.filter((f) => normalizeWorkspaceFolderPath(f) !== target);
    const changed = nextFolders.length !== ws.folders.length;
    if (changed) {
      ws.folders = nextFolders;
      invalidateDirCache(target);
      ws.updatedAt = Date.now();
      this._persist();
    }
    const serialized = serializeWorkspace(ws);
    if (changed) {
      this._emit("folder_removed", { workspace: serialized, workspaceId: ws.id });
    }
    return serialized;
  }

  delete(workspaceId) {
    const id = String(workspaceId || "").trim();
    const idx = this._workspaces.findIndex((w) => w.id === id);
    if (idx < 0) {
      throw createHttpError(`工作区不存在: ${id}`, 404);
    }
    const [removed] = this._workspaces.splice(idx, 1);
    this._workspaceById.delete(id);
    this._persist();
    const serialized = serializeWorkspace(removed);
    this._emit("deleted", { workspace: serialized, workspaceId: id });
    return serialized;
  }
}
