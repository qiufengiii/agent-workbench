import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
import {
  AgyStreamSession,
  buildAgyPermissionArgs,
  buildToolWorkLogEntry,
  extractTurnUsage,
  hasEffectiveUsageTokens,
  resolveContextWindowMax,
} from "./agy-pool.mjs";
import {
  StreamDeltaAccumulator,
  extractClaudeStreamDelta,
  extractCodexStreamDelta,
} from "./runtime/stream-delta-parser.mjs";
import {
  ClaudeStreamSession,
  isClaudePersistentIncompatibleError,
} from "./runtime/claude-stream-session.mjs";
import { CodexStreamSession } from "./runtime/codex-stream-session.mjs";
import { SessionPoolManager, buildProfileKey } from "./runtime/session-pool-manager.mjs";
import {
  PROVIDER_CAPABILITIES,
  PROVIDER_IDS,
  buildCapabilityMatrix,
  getProviderCapability,
  listProviderCapabilities,
  supportsCapability,
} from "./runtime/provider-capabilities.mjs";

export {
  ClaudeStreamSession,
  CodexStreamSession,
  SessionPoolManager,
  buildProfileKey,
  PROVIDER_CAPABILITIES,
  PROVIDER_IDS,
  buildCapabilityMatrix,
  getProviderCapability,
  listProviderCapabilities,
  supportsCapability,
};

export const DEFAULT_PROVIDER_ID = "agy";

export const VALID_EFFORT_LEVELS = Object.freeze([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
]);
const VALID_EFFORT_SET = new Set(VALID_EFFORT_LEVELS);
const EFFORT_ORDER_MAP = new Map(VALID_EFFORT_LEVELS.map((level, idx) => [level, idx]));
const AGY_EFFORT_SUFFIX_RE = /^(.*)-(low|medium|high|xhigh|max)$/i;
const AGY_EFFORT_LABEL_SUFFIX_RE = /\s*\((low|medium|high|xhigh|max)\)\s*$/i;

const MAX_WORKLOG_ENTRIES = 48;
const DEFAULT_DETECT_TIMEOUT_MS = 3500;
const DEFAULT_DETECT_CACHE_TTL_MS = 30_000;
const DEFAULT_CODEX_DISCOVERY_TTL_MS = 15_000;

const COMMON_BIN_DIRS = [
  path.join(os.homedir(), ".local", "bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  path.join(os.homedir(), ".npm-global", "bin"),
  path.join(os.homedir(), ".cargo", "bin"),
];

export const PROVIDER_PRESETS = Object.freeze({
  agy: {
    id: "agy",
    name: "Antigravity (agy)",
    binary: "agy",
    versionArgs: ["--version"],
    defaultModel: "gemini-2.5-pro",
    capabilities: {
      streaming: true,
      resume: true,
      effort: true,
      permissionModes: ["readonly", "safe_auto", "full_auto"],
      warmPool: true,
    },
    models: [
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", baseId: "gemini-2.5-pro", effort: "", provider: "Google", contextWindowMax: 1_000_000 },
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", baseId: "gemini-2.5-flash", effort: "", provider: "Google", contextWindowMax: 1_000_000 },
      { id: "claude-opus-4-1", label: "Claude Opus 4.1", baseId: "claude-opus-4-1", effort: "", provider: "Anthropic", contextWindowMax: 200_000 },
      { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", baseId: "claude-sonnet-4-5", effort: "", provider: "Anthropic", contextWindowMax: 200_000 },
      { id: "gpt-5", label: "GPT-5", baseId: "gpt-5", effort: "", provider: "OpenAI", contextWindowMax: 272_000 },
    ],
  },
  claude: {
    id: "claude",
    name: "Claude Code",
    binary: "claude",
    versionArgs: ["--version"],
    defaultModel: "sonnet",
    capabilities: {
      streaming: true,
      resume: true,
      effort: true,
      permissionModes: ["readonly", "safe_auto", "full_auto"],
      warmPool: true,
    },
    models: [
      { id: "opus", label: "Claude Opus (Latest)", baseId: "claude-opus", effort: "", provider: "Anthropic", contextWindowMax: 200_000 },
      { id: "sonnet", label: "Claude Sonnet (Latest)", baseId: "claude-sonnet", effort: "", provider: "Anthropic", contextWindowMax: 200_000 },
      { id: "haiku", label: "Claude Haiku (Latest)", baseId: "claude-haiku", effort: "", provider: "Anthropic", contextWindowMax: 200_000 },
      { id: "claude-opus-4-1", label: "Claude Opus 4.1", baseId: "claude-opus-4-1", effort: "", provider: "Anthropic", contextWindowMax: 200_000 },
      { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", baseId: "claude-sonnet-4-5", effort: "", provider: "Anthropic", contextWindowMax: 200_000 },
    ],
  },
  codex: {
    id: "codex",
    name: "Codex CLI",
    binary: "codex",
    versionArgs: ["--version"],
    defaultModel: "gpt-5",
    capabilities: {
      streaming: true,
      resume: true,
      effort: true,
      permissionModes: ["readonly", "safe_auto", "full_auto"],
      warmPool: true,
    },
    models: [
      { id: "gpt-5", label: "GPT-5", baseId: "gpt-5", baseLabel: "GPT-5", effort: "", defaultEffort: "medium", supportedEfforts: ["low", "medium", "high", "xhigh"], effortMode: "flag", provider: "OpenAI", cliProvider: "codex", contextWindowMax: 272_000, isDefault: true, description: "" },
      { id: "gpt-5-codex", label: "GPT-5 Codex", baseId: "gpt-5-codex", baseLabel: "GPT-5 Codex", effort: "", defaultEffort: "medium", supportedEfforts: ["low", "medium", "high", "xhigh"], effortMode: "flag", provider: "OpenAI", cliProvider: "codex", contextWindowMax: 272_000, isDefault: false, description: "" },
      { id: "o3", label: "OpenAI o3", baseId: "o3", baseLabel: "OpenAI o3", effort: "", defaultEffort: "medium", supportedEfforts: ["low", "medium", "high"], effortMode: "flag", provider: "OpenAI", cliProvider: "codex", contextWindowMax: 272_000, isDefault: false, description: "" },
      { id: "o4-mini", label: "OpenAI o4-mini", baseId: "o4-mini", baseLabel: "OpenAI o4-mini", effort: "", defaultEffort: "medium", supportedEfforts: ["low", "medium", "high"], effortMode: "flag", provider: "OpenAI", cliProvider: "codex", contextWindowMax: 272_000, isDefault: false, description: "" },
    ],
  },
});

function isExecutableFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve a CLI binary name to its absolute executable path, searching both PATH
 * and common macOS/Linux user binary directories (helps when launched from .app bundle).
 */
export function resolveBinaryPath(bin, { env = process.env, extraDirs = COMMON_BIN_DIRS } = {}) {
  const raw = expandHomePath(String(bin || "").trim(), env?.HOME || os.homedir());
  if (!raw) return "";
  if (raw.includes(path.sep) || (process.platform === "win32" && raw.includes("/"))) {
    const resolved = path.resolve(raw);
    return isExecutableFile(resolved) ? resolved : "";
  }
  const pathEntries = String(env?.PATH || "")
    .split(path.delimiter)
    .filter(Boolean);
  const dirs = [];
  const seen = new Set();
  for (const d of [...pathEntries, ...(Array.isArray(extraDirs) ? extraDirs : [])]) {
    if (!d || seen.has(d)) continue;
    seen.add(d);
    dirs.push(d);
  }
  for (const dir of dirs) {
    const candidate = path.join(dir, raw);
    if (isExecutableFile(candidate)) return candidate;
  }
  return "";
}

/**
 * Resolve a provider CLI binary to its canonical executable path so that
 * hintWarmWorkspace / prewarmBurst / SessionPoolManager / provider adapters
 * always produce identical buildProfileKey(profile).bin values.
 */
export function resolveCanonicalProviderBin(providerId = DEFAULT_PROVIDER_ID, { bin = "", env = null } = {}) {
  const cleanProvider = String(providerId || DEFAULT_PROVIDER_ID).trim().toLowerCase() || DEFAULT_PROVIDER_ID;
  const preset = PROVIDER_PRESETS[cleanProvider];
  const fallbackBinary = preset?.binary || cleanProvider;
  const effectiveEnv =
    env && typeof env === "object"
      ? Object.prototype.hasOwnProperty.call(env, "PATH")
        ? env
        : { ...process.env, ...env }
      : process.env;
  const homeDir = effectiveEnv?.HOME || os.homedir();
  const expanded = expandHomePath(String(bin || "").trim(), homeDir);
  if (expanded) {
    if (!expanded.includes(path.sep) && !(process.platform === "win32" && expanded.includes("/"))) {
      return resolveBinaryPath(expanded, { env: effectiveEnv }) || expanded;
    }
    return path.resolve(expanded);
  }
  return resolveBinaryPath(fallbackBinary, { env: effectiveEnv }) || fallbackBinary;
}

function defaultExecFile(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: DEFAULT_DETECT_TIMEOUT_MS, maxBuffer: 256 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

function parseVersionLine(stdout = "", stderr = "") {
  const raw = `${stdout}\n${stderr}`
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
    .trim();
  if (!raw) return "";
  const firstLine = raw.split(/\r?\n/).find((l) => l.trim()) || "";
  return firstLine.trim().slice(0, 120);
}

function makeAbortError(reason = "Turn aborted by caller") {
  const err = new Error(String(reason || "Turn aborted by caller"));
  err.code = "TURN_ABORTED";
  err.aborted = true;
  return err;
}

function killChildGracefully(child, forceDelayMs = 1500) {
  if (!child || child.exitCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    // Ignore
  }
  const forceTimer = setTimeout(() => {
    try {
      if (child.exitCode === null) child.kill("SIGKILL");
    } catch {
      // Ignore
    }
  }, forceDelayMs);
  forceTimer.unref?.();
}

export function normalizeEffort(effort) {
  const e = String(effort || "").trim().toLowerCase();
  if (VALID_EFFORT_SET.has(e)) return e;
  return "";
}

export function sortEfforts(efforts = []) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(efforts) ? efforts : []) {
    const val = normalizeEffort(typeof raw === "string" ? raw : raw?.effort ?? raw?.level ?? raw?.id ?? "");
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  out.sort((a, b) => (EFFORT_ORDER_MAP.get(a) ?? 999) - (EFFORT_ORDER_MAP.get(b) ?? 999));
  return out;
}

function toPositiveInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function inferModelVendor(id = "", explicitProvider = "", cliProvider = "") {
  const cleanExplicit = String(explicitProvider || "").trim();
  if (cleanExplicit) return cleanExplicit;
  const raw = String(id || "").trim();
  const tail = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
  if (/claude|^(?:opus|sonnet|haiku)\b/i.test(tail)) return "Anthropic";
  if (/orchestrator/i.test(tail)) return "Orchestrator";
  if (/gemini/i.test(tail)) return "Google";
  if (/^(?:gpt|o[134](?:$|[-_.])|codex)/i.test(tail) || /codex/i.test(tail)) return "OpenAI";
  if (cliProvider === "codex") return "Codex";
  if (cliProvider === "claude") return "Anthropic";
  return "Other";
}

export function normalizeModelEntry(
  raw,
  { cliProvider = DEFAULT_PROVIDER_ID, defaultModel = "", defaultEffort = "", fallbackContextWindowMax = 0 } = {},
) {
  const cleanCliProvider = String(raw?.cliProvider || cliProvider || DEFAULT_PROVIDER_ID).trim().toLowerCase() || DEFAULT_PROVIDER_ID;
  const id = String(raw?.id || raw?.slug || "").trim();
  if (!id) return null;
  const label = String(raw?.label || raw?.display_name || raw?.displayName || id).trim() || id;
  const rawSupported =
    raw?.supportedEfforts ??
    raw?.supported_reasoning_levels ??
    raw?.supportedReasoningLevels ??
    [];
  const supportedEfforts = sortEfforts(rawSupported);
  const rawDefaultEffort = normalizeEffort(
    raw?.defaultEffort ?? raw?.default_reasoning_level ?? raw?.defaultReasoningLevel ?? defaultEffort ?? "",
  );
  const explicitWindow = toPositiveInt(
    raw?.contextWindowMax ?? raw?.context_window ?? raw?.max_context_window ?? raw?.maxContextWindow,
  );
  const contextWindowMax =
    explicitWindow || toPositiveInt(fallbackContextWindowMax) || resolveContextWindowMax(id);
  const description = String(raw?.description || "").trim();
  const isDefault = Boolean(raw?.isDefault || (defaultModel && id === defaultModel));

  if (cleanCliProvider === "codex") {
    return {
      id,
      label,
      baseId: id,
      baseLabel: label,
      effort: "",
      defaultEffort: rawDefaultEffort,
      supportedEfforts,
      effortMode: "flag",
      provider: inferModelVendor(id, raw?.provider, "codex"),
      cliProvider: "codex",
      contextWindowMax,
      isDefault,
      description,
    };
  }

  if (cleanCliProvider === "agy") {
    const effMatch = id.match(AGY_EFFORT_SUFFIX_RE);
    const effort = normalizeEffort(raw?.effort || (effMatch ? effMatch[2] : ""));
    const baseId = String(raw?.baseId || (effMatch ? effMatch[1] : id)).trim() || id;
    const baseLabel =
      String(
        raw?.baseLabel ||
          (effMatch ? label.replace(AGY_EFFORT_LABEL_SUFFIX_RE, "").trim() : label),
      ).trim() || label;
    const effortMode = String(raw?.effortMode || (effMatch ? "suffix" : "flag")).trim() || "flag";
    return {
      id,
      label,
      baseId,
      baseLabel,
      effort,
      defaultEffort: rawDefaultEffort || effort,
      supportedEfforts,
      effortMode,
      provider: inferModelVendor(id, raw?.provider, "agy"),
      cliProvider: "agy",
      contextWindowMax,
      isDefault,
      description,
    };
  }

  const effort = normalizeEffort(raw?.effort || "");
  const baseId = String(raw?.baseId || id).trim() || id;
  const baseLabel = String(raw?.baseLabel || label).trim() || label;
  const effortMode = String(raw?.effortMode || "flag").trim() || "flag";
  const finalSupported =
    supportedEfforts.length > 0
      ? supportedEfforts
      : cleanCliProvider === "claude"
        ? ["low", "medium", "high", "max"]
        : [];
  return {
    id,
    label,
    baseId,
    baseLabel,
    effort,
    defaultEffort: rawDefaultEffort,
    supportedEfforts: finalSupported,
    effortMode,
    provider: inferModelVendor(id, raw?.provider, cleanCliProvider),
    cliProvider: cleanCliProvider,
    contextWindowMax,
    isDefault,
    description,
  };
}

// ==================== Local Codex CLI Config & Model Catalog Discovery ====================

export function expandHomePath(rawPath = "", homeDir = os.homedir()) {
  const clean = String(rawPath || "").trim();
  if (!clean) return "";
  const home = String(homeDir || os.homedir() || "").trim();
  if (clean === "~") return home || clean;
  if (clean.startsWith("~/") || clean.startsWith("~\\")) {
    return home ? path.join(home, clean.slice(2)) : clean;
  }
  return clean;
}

export function resolveCodexHome({ codexHome = "", env = process.env, homeDir = "" } = {}) {
  const resolvedHome = String(homeDir || env?.HOME || os.homedir() || "").trim();
  const explicit = String(codexHome || "").trim();
  if (explicit) return path.resolve(expandHomePath(explicit, resolvedHome));
  const envCodexHome = String(env?.CODEX_HOME || "").trim();
  if (envCodexHome) return path.resolve(expandHomePath(envCodexHome, resolvedHome));
  return path.join(resolvedHome || os.homedir(), ".codex");
}

function stripTomlComment(line = "") {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlStringValue(rawValue = "") {
  const trimmed = String(rawValue || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1).replace(/\\(["\\])/g, "$1");
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseTomlStringArray(rawValue = "") {
  const text = String(rawValue || "").trim();
  if (!text) return [];
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  const inner = start >= 0 && end > start ? text.slice(start + 1, end) : text;
  const items = [];
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i];
    if (ch === '"') {
      let j = i + 1;
      let escaped = false;
      while (j < inner.length) {
        if (escaped) {
          escaped = false;
        } else if (inner[j] === "\\") {
          escaped = true;
        } else if (inner[j] === '"') {
          break;
        }
        j++;
      }
      if (j < inner.length) {
        items.push(parseTomlStringValue(inner.slice(i, j + 1)));
        i = j + 1;
        continue;
      }
      break;
    }
    if (ch === "'") {
      const j = inner.indexOf("'", i + 1);
      if (j > i) {
        items.push(inner.slice(i + 1, j));
        i = j + 1;
        continue;
      }
      break;
    }
    i++;
  }
  return items;
}

function hasBalancedTomlBrackets(text = "") {
  let depth = 0;
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "[") depth++;
    else if (ch === "]") depth--;
  }
  return depth <= 0;
}

export function parseCodexConfigToml(content = "") {
  const result = {
    model: "",
    modelReasoningEffort: "",
    modelContextWindow: 0,
    modelCatalogJson: "",
    modelProvider: "",
    enabledReasoningEfforts: [],
  };
  const lines = String(content || "").split(/\r?\n/);
  let currentSection = "";

  for (let i = 0; i < lines.length; i++) {
    const stripped = stripTomlComment(lines[i]).trim();
    if (!stripped) continue;

    if (stripped.startsWith("[")) {
      const secMatch = stripped.match(/^\[\[?\s*(.+?)\s*\]\]?$/);
      if (secMatch) {
        currentSection = secMatch[1].trim().replace(/^["']|["']$/g, "").toLowerCase();
      }
      continue;
    }

    const eqIdx = stripped.indexOf("=");
    if (eqIdx <= 0) continue;
    const rawKey = stripped.slice(0, eqIdx).trim().replace(/^["']|["']$/g, "");
    let rawVal = stripped.slice(eqIdx + 1).trim();

    if (rawVal.startsWith("[") && !hasBalancedTomlBrackets(rawVal)) {
      const parts = [rawVal];
      while (i + 1 < lines.length && !hasBalancedTomlBrackets(parts.join("\n"))) {
        i++;
        const nextStripped = stripTomlComment(lines[i]).trim();
        if (nextStripped) parts.push(nextStripped);
      }
      rawVal = parts.join(" ");
    }

    const key = rawKey.toLowerCase();
    if (currentSection === "") {
      if (key === "model") {
        result.model = parseTomlStringValue(rawVal).trim();
      } else if (key === "model_reasoning_effort") {
        result.modelReasoningEffort = normalizeEffort(parseTomlStringValue(rawVal));
      } else if (key === "model_context_window") {
        const cleanedNum = rawVal.replace(/_/g, "").replace(/^["']|["']$/g, "").trim();
        result.modelContextWindow = toPositiveInt(cleanedNum);
      } else if (key === "model_catalog_json") {
        result.modelCatalogJson = parseTomlStringValue(rawVal).trim();
      } else if (key === "model_provider") {
        result.modelProvider = parseTomlStringValue(rawVal).trim();
      } else if (key === "enabled-reasoning-efforts" || key === "enabled_reasoning_efforts") {
        const parsed = sortEfforts(parseTomlStringArray(rawVal));
        if (parsed.length > 0 && result.enabledReasoningEfforts.length === 0) {
          result.enabledReasoningEfforts = parsed;
        }
      }
    } else if (currentSection === "desktop") {
      if (key === "enabled-reasoning-efforts" || key === "enabled_reasoning_efforts") {
        const parsed = sortEfforts(parseTomlStringArray(rawVal));
        if (parsed.length > 0) {
          result.enabledReasoningEfforts = parsed;
        }
      }
    }
  }

  return result;
}

function readJsonFileSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function parseCodexCatalogJson(rawObj) {
  const rawModels = Array.isArray(rawObj)
    ? rawObj
    : Array.isArray(rawObj?.models)
      ? rawObj.models
      : [];
  const indexed = [];
  for (let i = 0; i < rawModels.length; i++) {
    const m = rawModels[i];
    if (!m || typeof m !== "object") continue;
    const visibility = String(m.visibility ?? "").trim().toLowerCase();
    if (visibility === "hide") continue;
    const id = String(m.slug || m.id || "").trim();
    if (!id) continue;
    const priorityNum = Number(m.priority);
    const hasPriority = m.priority !== undefined && m.priority !== null && m.priority !== "" && Number.isFinite(priorityNum);
    indexed.push({
      raw: m,
      id,
      index: i,
      hasPriority,
      priority: hasPriority ? priorityNum : Number.MAX_SAFE_INTEGER,
    });
  }

  indexed.sort((a, b) => {
    if (a.hasPriority !== b.hasPriority) return a.hasPriority ? -1 : 1;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.index - b.index;
  });

  const entries = [];
  const seen = new Set();
  for (const { raw, id } of indexed) {
    if (seen.has(id)) continue;
    seen.add(id);
    const label = String(raw.display_name || raw.displayName || raw.label || id).trim() || id;
    const description = String(raw.description || "").trim();
    const defaultEffort = normalizeEffort(
      raw.default_reasoning_level || raw.defaultReasoningLevel || raw.defaultEffort || "",
    );
    const supportedEfforts = sortEfforts(
      raw.supported_reasoning_levels || raw.supportedReasoningLevels || raw.supportedEfforts || [],
    );
    const contextWindowMax = toPositiveInt(
      raw.context_window ?? raw.contextWindow ?? raw.max_context_window ?? raw.maxContextWindow,
    );
    entries.push({
      id,
      label,
      description,
      defaultEffort,
      supportedEfforts,
      contextWindowMax,
      provider: String(raw.provider || "").trim(),
    });
  }
  return entries;
}

export function discoverLocalCodexModels({
  codexHome = "",
  env = process.env,
  homeDir = "",
  fallbackModels = PROVIDER_PRESETS.codex.models,
  fallbackDefaultModel = PROVIDER_PRESETS.codex.defaultModel,
} = {}) {
  const resolvedHome = String(homeDir || env?.HOME || os.homedir() || "").trim() || os.homedir();
  const resolvedCodexHome = resolveCodexHome({ codexHome, env, homeDir: resolvedHome });
  const configPath = path.join(resolvedCodexHome, "config.toml");

  let hasConfigToml = false;
  let config = {
    model: "",
    modelReasoningEffort: "",
    modelContextWindow: 0,
    modelCatalogJson: "",
    modelProvider: "",
    enabledReasoningEfforts: [],
  };
  try {
    if (fs.existsSync(configPath)) {
      config = parseCodexConfigToml(fs.readFileSync(configPath, "utf8"));
      hasConfigToml = true;
    }
  } catch {
    // Ignore unreadable config.toml and fall back safely
  }

  let catalogPath = "";
  let catalogEntries = [];
  if (config.modelCatalogJson) {
    const expanded = expandHomePath(config.modelCatalogJson, resolvedHome);
    catalogPath = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(resolvedCodexHome, expanded);
    const parsedCatalog = readJsonFileSafe(catalogPath);
    if (parsedCatalog) {
      catalogEntries = parseCodexCatalogJson(parsedCatalog);
    }
  }

  const cachePath = path.join(resolvedCodexHome, "models_cache.json");
  let cacheEntries = [];
  if (!catalogPath || path.resolve(cachePath) !== path.resolve(catalogPath)) {
    const parsedCache = readJsonFileSafe(cachePath);
    if (parsedCache) {
      cacheEntries = parseCodexCatalogJson(parsedCache);
    }
  }

  const hasCatalog = catalogEntries.length > 0;
  const hasCache = cacheEntries.length > 0;
  const effectiveCatalogPath = hasCatalog ? catalogPath : hasCache ? cachePath : "";
  const effectiveConfigPath = hasConfigToml ? configPath : "";
  const configSource = hasCatalog && hasCache
    ? "model_catalog_json+models_cache"
    : hasCatalog
      ? "model_catalog_json"
      : hasCache
        ? "models_cache"
        : hasConfigToml && config.model
          ? "config.toml"
          : "preset";

  // Merge primary catalog (highest priority) + secondary models_cache.json (enrichment + additional models)
  const merged = [];
  const mergedById = new Map();
  for (const item of catalogEntries) {
    const copy = { ...item, supportedEfforts: [...item.supportedEfforts] };
    mergedById.set(copy.id, copy);
    merged.push(copy);
  }
  for (const item of cacheEntries) {
    const existing = mergedById.get(item.id);
    if (existing) {
      if (!existing.description && item.description) existing.description = item.description;
      if (!existing.contextWindowMax && item.contextWindowMax) existing.contextWindowMax = item.contextWindowMax;
      if (!existing.defaultEffort && item.defaultEffort) existing.defaultEffort = item.defaultEffort;
      if (existing.supportedEfforts.length === 0 && item.supportedEfforts.length > 0) {
        existing.supportedEfforts = [...item.supportedEfforts];
      }
      if (!existing.provider && item.provider) existing.provider = item.provider;
    } else {
      const copy = { ...item, supportedEfforts: [...item.supportedEfforts] };
      mergedById.set(copy.id, copy);
      merged.push(copy);
    }
  }

  const safeFallbacks = Array.isArray(fallbackModels) && fallbackModels.length > 0
    ? fallbackModels
    : PROVIDER_PRESETS.codex.models;

  if (merged.length === 0 && !config.model) {
    const defaultModel = String(fallbackDefaultModel || safeFallbacks[0]?.id || "gpt-5").trim();
    const enabledSet = new Set(config.enabledReasoningEfforts);
    const normalized = safeFallbacks
      .map((m) => {
        const entry = normalizeModelEntry(m, {
          cliProvider: "codex",
          defaultModel,
          fallbackContextWindowMax: config.modelContextWindow,
        });
        if (!entry) return null;
        if (enabledSet.size > 0 && entry.supportedEfforts.length > 0) {
          const filtered = entry.supportedEfforts.filter((e) => enabledSet.has(e));
          if (filtered.length > 0) entry.supportedEfforts = sortEfforts(filtered);
        }
        if (entry.isDefault && config.modelReasoningEffort) {
          entry.defaultEffort = config.modelReasoningEffort;
          if (entry.supportedEfforts.length > 0 && !entry.supportedEfforts.includes(entry.defaultEffort)) {
            entry.supportedEfforts = sortEfforts([...entry.supportedEfforts, entry.defaultEffort]);
          }
        }
        return entry;
      })
      .filter(Boolean);
    const defIdx = normalized.findIndex((m) => m.id === defaultModel);
    if (defIdx > 0) {
      const [defItem] = normalized.splice(defIdx, 1);
      normalized.unshift(defItem);
    }
    const defaultEffort = config.modelReasoningEffort || normalized[0]?.defaultEffort || "";
    return {
      models: normalized,
      modelCount: normalized.length,
      defaultModel: normalized[0]?.id || defaultModel,
      defaultEffort,
      configSource: "preset",
      configPath: effectiveConfigPath,
      catalogPath: effectiveCatalogPath,
      configContextWindow: config.modelContextWindow || 0,
      config,
      codexHome: resolvedCodexHome,
    };
  }

  // Ensure config.toml current model is always included (prepended if absent from catalogs)
  if (config.model && !mergedById.has(config.model)) {
    const synthesized = {
      id: config.model,
      label: config.model,
      description: "",
      defaultEffort: config.modelReasoningEffort || "",
      supportedEfforts:
        config.enabledReasoningEfforts.length > 0
          ? [...config.enabledReasoningEfforts]
          : ["low", "medium", "high", "xhigh"],
      contextWindowMax: config.modelContextWindow || resolveContextWindowMax(config.model),
      provider: "",
    };
    merged.unshift(synthesized);
    mergedById.set(synthesized.id, synthesized);
  }

  // When only config.toml existed without any catalog/cache JSON, append non-duplicate built-in presets after config.model
  if (!hasCatalog && !hasCache) {
    for (const fb of safeFallbacks) {
      const fbId = String(fb?.id || "").trim();
      if (!fbId || mergedById.has(fbId)) continue;
      const copy = {
        id: fbId,
        label: String(fb.label || fbId).trim(),
        description: String(fb.description || "").trim(),
        defaultEffort: normalizeEffort(fb.defaultEffort || ""),
        supportedEfforts: sortEfforts(fb.supportedEfforts || []),
        contextWindowMax: toPositiveInt(fb.contextWindowMax) || resolveContextWindowMax(fbId),
        provider: String(fb.provider || "").trim(),
      };
      mergedById.set(fbId, copy);
      merged.push(copy);
    }
  }

  const defaultModel = config.model || merged[0]?.id || String(fallbackDefaultModel || "gpt-5").trim();
  const enabledSet = new Set(config.enabledReasoningEfforts);

  const normalized = merged
    .map((item) => {
      const isDefault = item.id === defaultModel;
      let supportedEfforts = sortEfforts(item.supportedEfforts || []);
      if (enabledSet.size > 0) {
        if (supportedEfforts.length > 0) {
          const filtered = supportedEfforts.filter((e) => enabledSet.has(e));
          if (filtered.length > 0) supportedEfforts = sortEfforts(filtered);
        } else {
          supportedEfforts = sortEfforts(config.enabledReasoningEfforts);
        }
      }

      let modelDefaultEffort = normalizeEffort(
        (isDefault && config.modelReasoningEffort) ? config.modelReasoningEffort : item.defaultEffort,
      );
      if (modelDefaultEffort && supportedEfforts.length > 0 && !supportedEfforts.includes(modelDefaultEffort)) {
        if (isDefault && modelDefaultEffort === config.modelReasoningEffort) {
          supportedEfforts = sortEfforts([...supportedEfforts, modelDefaultEffort]);
        } else if (enabledSet.size > 0) {
          modelDefaultEffort = supportedEfforts.includes("medium")
            ? "medium"
            : supportedEfforts[0] || "";
        } else {
          supportedEfforts = sortEfforts([...supportedEfforts, modelDefaultEffort]);
        }
      } else if (!modelDefaultEffort && supportedEfforts.length > 0) {
        modelDefaultEffort =
          (config.modelReasoningEffort && supportedEfforts.includes(config.modelReasoningEffort))
            ? config.modelReasoningEffort
            : supportedEfforts.includes("medium")
              ? "medium"
              : supportedEfforts[0];
      }

      const fallbackCtx = isDefault ? config.modelContextWindow : 0;
      return normalizeModelEntry(
        {
          ...item,
          defaultEffort: modelDefaultEffort,
          supportedEfforts,
          isDefault,
        },
        {
          cliProvider: "codex",
          defaultModel,
          fallbackContextWindowMax: fallbackCtx,
        },
      );
    })
    .filter(Boolean);

  // Move default model to index 0 and ensure exactly one isDefault: true
  const defIdx = normalized.findIndex((m) => m.id === defaultModel);
  if (defIdx > 0) {
    const [defItem] = normalized.splice(defIdx, 1);
    normalized.unshift(defItem);
  }
  for (let i = 0; i < normalized.length; i++) {
    normalized[i].isDefault = i === 0;
  }

  const defaultEffort = config.modelReasoningEffort || normalized[0]?.defaultEffort || "";
  return {
    models: normalized,
    modelCount: normalized.length,
    defaultModel: normalized[0]?.id || defaultModel,
    defaultEffort,
    configSource,
    configPath: effectiveConfigPath,
    catalogPath: effectiveCatalogPath,
    configContextWindow: config.modelContextWindow || 0,
    config,
    codexHome: resolvedCodexHome,
  };
}

export function normalizeProvidersConfig(rawProviders = null) {
  const src =
    rawProviders && typeof rawProviders === "object" && !Array.isArray(rawProviders)
      ? rawProviders
      : {};
  const rawItems =
    src.items && typeof src.items === "object" && !Array.isArray(src.items) ? src.items : {};

  const normalizeItem = (id, rawItem = {}) => {
    const cleanId = String(id || "").trim().toLowerCase();
    const item = rawItem && typeof rawItem === "object" && !Array.isArray(rawItem) ? rawItem : {};
    const connectedAtNum = Number(item.connectedAt || 0);
    const connectedAt =
      Number.isFinite(connectedAtNum) && connectedAtNum > 0 ? Math.round(connectedAtNum) : 0;
    const defaultModel = String(item.defaultModel || "").trim();
    const defaultEffort = normalizeEffort(item.defaultEffort || "");
    return {
      enabled: cleanId === DEFAULT_PROVIDER_ID ? true : item.enabled === true,
      binPath: String(item.binPath || "").trim(),
      ...(cleanId === "codex" ? { codexHome: String(item.codexHome || "").trim() } : {}),
      ...(cleanId !== DEFAULT_PROVIDER_ID || defaultModel ? { defaultModel } : {}),
      ...(cleanId !== DEFAULT_PROVIDER_ID || defaultEffort ? { defaultEffort } : {}),
      ...(connectedAt > 0 ? { connectedAt } : {}),
    };
  };

  const items = {
    agy: normalizeItem("agy", rawItems.agy),
    codex: normalizeItem("codex", rawItems.codex),
    claude: normalizeItem("claude", rawItems.claude),
  };

  for (const [k, v] of Object.entries(rawItems)) {
    const cleanId = String(k || "").trim().toLowerCase();
    if (!cleanId || cleanId in items) continue;
    items[cleanId] = normalizeItem(cleanId, v);
  }

  let defaultProvider =
    String(src.defaultProvider || DEFAULT_PROVIDER_ID).trim().toLowerCase() || DEFAULT_PROVIDER_ID;
  if (defaultProvider !== DEFAULT_PROVIDER_ID && items[defaultProvider]?.enabled !== true) {
    defaultProvider = DEFAULT_PROVIDER_ID;
  }

  return {
    defaultProvider,
    items,
  };
}

// ==================== CLI Arg Builders ====================

export function mapPermissionModeForClaude(permissionMode = "") {
  const norm = String(permissionMode || "").trim().toLowerCase();
  if (!norm) return "";
  if (norm === "readonly" || norm === "plan") return "plan";
  if (norm === "safe_auto" || norm === "acceptedits" || norm === "accept-edits") return "acceptEdits";
  if (norm === "full_auto" || norm === "bypass" || norm === "bypasspermissions") return "bypassPermissions";
  if (["auto", "manual", "dontask"].includes(norm)) {
    return norm === "dontask" ? "dontAsk" : norm;
  }
  return "";
}

export function mapPermissionModeForCodex(permissionMode = "") {
  const norm = String(permissionMode || "").trim().toLowerCase();
  if (!norm) return "";
  if (norm === "readonly" || norm === "read-only" || norm === "plan") return "read-only";
  if (norm === "safe_auto" || norm === "workspace-write" || norm === "accept-edits") return "workspace-write";
  if (norm === "full_auto" || norm === "danger-full-access" || norm === "bypass") return "danger-full-access";
  return "";
}

export function buildClaudeCliArgs({
  model = "",
  effort = "",
  permissionMode = "",
  resumeId = "",
  extraArgs = [],
  includePartialMessages = false,
} = {}) {
  const args = ["-p", "--output-format", "stream-json"];
  const extras = Array.isArray(extraArgs) ? extraArgs.map((a) => String(a)) : [];
  if (includePartialMessages && !extras.includes("--include-partial-messages")) {
    args.push("--include-partial-messages");
  }
  args.push("--verbose");
  const cleanResume = String(resumeId || "").trim();
  if (cleanResume) {
    args.push("--resume", cleanResume);
  }
  const cleanModel = String(model || "").trim();
  if (cleanModel) {
    args.push("--model", cleanModel);
  }
  const cleanEffort = normalizeEffort(effort);
  if (cleanEffort && cleanEffort !== "none") {
    args.push("--effort", cleanEffort);
  }
  const claudePerm = mapPermissionModeForClaude(permissionMode);
  if (claudePerm) {
    args.push("--permission-mode", claudePerm);
  }
  if (extras.length > 0) {
    args.push(...extras);
  }
  return args;
}

function hasCodexApprovalPolicyOverride(extras = []) {
  for (let i = 0; i < extras.length; i++) {
    const token = String(extras[i] || "").trim();
    if (!token) continue;
    if (token === "-a" || token === "--ask-for-approval" || token.startsWith("--ask-for-approval=")) {
      return true;
    }
    if ((token === "-c" || token === "--config") && i + 1 < extras.length) {
      const next = String(extras[i + 1] || "").trim();
      if (/^approval_policy\s*=/.test(next)) return true;
    }
    if (/^(?:-c|--config)=approval_policy\s*=/.test(token)) {
      return true;
    }
  }
  return false;
}

export function buildCodexCliArgs({
  cwd = "",
  model = "",
  effort = "",
  permissionMode = "",
  resumeId = "",
  skipGitRepoCheck = false,
  extraArgs = [],
} = {}) {
  const cleanResume = String(resumeId || "").trim();
  const cleanModel = String(model || "").trim();
  const cleanEffort = normalizeEffort(effort);
  const codexSandbox = mapPermissionModeForCodex(permissionMode);
  const extras = Array.isArray(extraArgs) ? extraArgs.map((a) => String(a)) : [];
  const args = cleanResume ? ["exec", "resume", "--json"] : ["exec", "--json"];

  if (skipGitRepoCheck && !extras.includes("--skip-git-repo-check")) {
    args.push("--skip-git-repo-check");
  }
  if (!cleanResume && cwd) {
    args.push("-C", String(cwd));
  }
  if (cleanModel) {
    args.push("--model", cleanModel);
  }
  if (codexSandbox === "danger-full-access") {
    if (!extras.includes("--dangerously-bypass-approvals-and-sandbox")) {
      args.push("--dangerously-bypass-approvals-and-sandbox");
    }
  } else if (!cleanResume && codexSandbox) {
    args.push("--sandbox", codexSandbox);
    if (!hasCodexApprovalPolicyOverride(extras)) {
      args.push("-c", 'approval_policy="never"');
    }
  } else if (cleanResume && codexSandbox) {
    args.push("-c", `sandbox_mode="${codexSandbox}"`);
  }
  if (cleanEffort) {
    args.push("-c", `model_reasoning_effort="${cleanEffort}"`);
  }
  if (extras.length > 0) {
    args.push(...extras);
  }
  if (cleanResume) {
    args.push(cleanResume);
  }
  // Read prompt from stdin safely without shell-escaping or ARG_MAX limits
  args.push("-");
  return args;
}

export function buildAgyCliArgs({
  model = "",
  effort = "",
  permissionMode = "",
  resumeId = "",
  addDirs = [],
  extraArgs = [],
} = {}) {
  const args = [];
  const cleanModel = String(model || "").trim();
  if (cleanModel) args.push("--model", cleanModel);
  const cleanEffort = normalizeEffort(effort);
  if (cleanEffort) args.push("--effort", cleanEffort);
  const cleanResume = String(resumeId || "").trim();
  if (cleanResume) args.push("--resume", cleanResume);
  const extras = Array.isArray(extraArgs) ? extraArgs.map((a) => String(a)) : [];
  if (Array.isArray(addDirs) && addDirs.length > 0) {
    const seenDirs = new Set();
    for (const rawDir of addDirs) {
      const cleanDir = String(rawDir || "").trim();
      if (!cleanDir || seenDirs.has(cleanDir)) continue;
      seenDirs.add(cleanDir);
      args.push("--add-dir", cleanDir);
    }
  }
  if (extras.length > 0) {
    args.push(...extras);
  }
  return permissionMode ? buildAgyPermissionArgs(permissionMode, args) : args;
}

function readProviderFactoryConfigOverrides(providerId, getRawConfig, logger = null) {
  const empty = { bin: "", codexHome: "" };
  if (typeof getRawConfig !== "function") return empty;
  try {
    const rawCfg = getRawConfig();
    if (!rawCfg || typeof rawCfg !== "object") return empty;
    const normalized = normalizeProvidersConfig(rawCfg.providers);
    const rawItem = rawCfg.providers?.items?.[providerId];
    const item = normalized.items?.[providerId] || {};
    let bin = String(item.binPath || rawItem?.bin || "").trim();
    if (!bin && providerId === DEFAULT_PROVIDER_ID) {
      bin = String(rawCfg.agent?.agyBin || rawCfg.agyBin || "").trim();
    }
    const codexHome =
      providerId === "codex"
        ? String(item.codexHome || rawItem?.codexHome || "").trim()
        : "";
    return { bin, codexHome };
  } catch (err) {
    logger?.warn?.(`[provider-adapter] failed to read config for ${providerId}: ${err?.message || String(err)}`);
    return empty;
  }
}

function extractFactoryCallOptions(rawOpts = {}) {
  const raw = rawOpts && typeof rawOpts === "object" ? rawOpts : {};
  const nested = raw.profile && typeof raw.profile === "object" ? raw.profile : null;
  const merged = nested ? { ...nested, ...raw } : raw;
  return {
    cwd: String(merged.cwd || process.cwd()).trim() || process.cwd(),
    model: String(merged.model || "").trim(),
    effort: String(merged.effort || "").trim(),
    permissionMode: String(merged.permissionMode || "").trim(),
    addDirs: Array.isArray(merged.addDirs) ? merged.addDirs.map((d) => String(d || "").trim()).filter(Boolean) : [],
    bin: String(merged.bin || "").trim(),
    env: merged.env && typeof merged.env === "object" ? merged.env : null,
    extraArgs: Array.isArray(merged.extraArgs) ? merged.extraArgs.map((a) => String(a)) : [],
    brainDirs: Array.isArray(merged.brainDirs) && merged.brainDirs.length > 0 ? merged.brainDirs : undefined,
    codexHome: String(merged.codexHome || "").trim(),
    skipGitRepoCheck: merged.skipGitRepoCheck !== undefined ? Boolean(merged.skipGitRepoCheck) : true,
    contextWindowMax: toPositiveInt(merged.contextWindowMax),
    transportMode: String(merged.transportMode || "auto").trim() || "auto",
    resumeConversationId: String(merged.resumeConversationId || merged.resumeId || "").trim(),
    onConversationId: typeof merged.onConversationId === "function" ? merged.onConversationId : null,
    initTimeoutMs: Number.isFinite(Number(merged.initTimeoutMs)) && Number(merged.initTimeoutMs) > 0 ? Number(merged.initTimeoutMs) : undefined,
    initReadyDelayMs: merged.initReadyDelayMs !== undefined ? merged.initReadyDelayMs : undefined,
    waitForInit: merged.waitForInit !== undefined ? merged.waitForInit : undefined,
  };
}

function mergeFactoryEnv(baseEnv, profileEnv, codexHome = "") {
  const out = {};
  if (baseEnv && typeof baseEnv === "object") {
    for (const [k, v] of Object.entries(baseEnv)) {
      if (v !== undefined) out[k] = v;
    }
  }
  if (profileEnv && typeof profileEnv === "object") {
    for (const [k, v] of Object.entries(profileEnv)) {
      if (v !== undefined) out[k] = v;
    }
  }
  const cleanCodexHome = String(codexHome || "").trim();
  if (cleanCodexHome && !out.CODEX_HOME) {
    const homeDir = out.HOME || process.env.HOME || os.homedir();
    out.CODEX_HOME = expandHomePath(cleanCodexHome, homeDir);
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Create unified persistent session factories for agy / claude / codex suitable for
 * SessionPoolManager({ factories }) or sessionPoolManager.registerFactory(provider, fn).
 *
 * Compatible with both flat SessionPoolManager payloads ({ cwd, model, ..., resumeConversationId })
 * and nested payloads ({ provider, profile: { cwd, model, ... }, resumeConversationId }).
 */
export function createProviderSessionFactories({
  env = null,
  getRawConfig = null,
  logger = console,
  spawnFn = undefined,
} = {}) {
  const effectiveSpawnFn = typeof spawnFn === "function" ? spawnFn : undefined;

  return {
    agy(rawOpts = {}) {
      const opts = extractFactoryCallOptions(rawOpts);
      const overrides = readProviderFactoryConfigOverrides("agy", getRawConfig, logger);
      const mergedEnv = mergeFactoryEnv(env, opts.env, "");
      const agyBin = resolveCanonicalProviderBin("agy", {
        bin: opts.bin || overrides.bin,
        env: mergedEnv || process.env,
      });
      const args = buildAgyCliArgs({
        model: opts.model,
        effort: opts.effort,
        permissionMode: opts.permissionMode,
        resumeId: opts.resumeConversationId,
        addDirs: opts.addDirs,
        extraArgs: opts.extraArgs,
      });
      return new AgyStreamSession({
        agyBin,
        args,
        cwd: opts.cwd,
        env: mergedEnv || undefined,
        model: opts.model || "",
        permissionMode: opts.permissionMode || "",
        ...(opts.brainDirs ? { brainDirs: opts.brainDirs } : {}),
        ...(opts.initTimeoutMs ? { initTimeoutMs: opts.initTimeoutMs } : {}),
        ...(opts.onConversationId ? { onConversationId: opts.onConversationId } : {}),
        ...(effectiveSpawnFn ? { spawnFn: effectiveSpawnFn } : {}),
      });
    },

    claude(rawOpts = {}) {
      const opts = extractFactoryCallOptions(rawOpts);
      const overrides = readProviderFactoryConfigOverrides("claude", getRawConfig, logger);
      const mergedEnv = mergeFactoryEnv(env, opts.env, "");
      const claudeBin = resolveCanonicalProviderBin("claude", {
        bin: opts.bin || overrides.bin,
        env: mergedEnv || process.env,
      });
      return new ClaudeStreamSession({
        bin: claudeBin,
        cwd: opts.cwd,
        env: mergedEnv,
        model: opts.model,
        effort: opts.effort,
        permissionMode: opts.permissionMode,
        resumeId: opts.resumeConversationId,
        addDirs: opts.addDirs,
        extraArgs: opts.extraArgs,
        ...(opts.initTimeoutMs ? { initTimeoutMs: opts.initTimeoutMs } : {}),
        ...(opts.initReadyDelayMs !== undefined ? { initReadyDelayMs: opts.initReadyDelayMs } : {}),
        ...(opts.waitForInit !== undefined ? { waitForInit: opts.waitForInit } : {}),
        ...(opts.onConversationId ? { onConversationId: opts.onConversationId } : {}),
        ...(effectiveSpawnFn ? { spawnFn: effectiveSpawnFn } : {}),
      });
    },

    codex(rawOpts = {}) {
      const opts = extractFactoryCallOptions(rawOpts);
      const overrides = readProviderFactoryConfigOverrides("codex", getRawConfig, logger);
      const mergedEnv = mergeFactoryEnv(env, opts.env, opts.codexHome || overrides.codexHome);
      const codexBin = resolveCanonicalProviderBin("codex", {
        bin: opts.bin || overrides.bin,
        env: mergedEnv || process.env,
      });
      return new CodexStreamSession({
        bin: codexBin,
        cwd: opts.cwd,
        env: mergedEnv,
        model: opts.model,
        effort: opts.effort,
        permissionMode: opts.permissionMode,
        resumeId: opts.resumeConversationId,
        skipGitRepoCheck: opts.skipGitRepoCheck,
        contextWindowMax: opts.contextWindowMax,
        extraArgs: opts.extraArgs,
        transportMode: opts.transportMode,
        ...(opts.initTimeoutMs ? { initTimeoutMs: opts.initTimeoutMs } : {}),
        ...(opts.onConversationId ? { onConversationId: opts.onConversationId } : {}),
        ...(effectiveSpawnFn ? { spawnFn: effectiveSpawnFn } : {}),
      });
    },
  };
}

// ==================== Stream Parsers ====================

function upsertWorkLog(workLog, entry) {
  let idx = -1;
  for (let i = workLog.length - 1; i >= 0; i--) {
    if (workLog[i].id === entry.id) {
      idx = i;
      break;
    }
  }
  if (idx >= 0) {
    workLog[idx] = { ...workLog[idx], ...entry };
  } else {
    workLog.push(entry);
    if (workLog.length > MAX_WORKLOG_ENTRIES) {
      workLog.splice(0, workLog.length - MAX_WORKLOG_ENTRIES);
    }
  }
}

function extractTextContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object") {
        if (typeof part.text === "string") return part.text;
        if (typeof part.content === "string") return part.content;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function mapClaudeToolName(name) {
  const n = String(name || "").trim();
  const lower = n.toLowerCase();
  if (lower === "bash") return "run_command";
  if (lower === "read") return "read_file";
  if (lower === "write") return "write_file";
  if (lower === "edit" || lower === "multiedit") return "edit_file";
  if (lower === "grep" || lower === "glob") return "grep_search";
  if (lower === "ls") return "list_dir";
  return n || "tool";
}

function mapClaudeToolParams(name, input = {}) {
  const inp = input && typeof input === "object" ? input : {};
  const mapped = mapClaudeToolName(name);
  if (mapped === "run_command") {
    return { ...inp, CommandLine: inp.command ?? inp.CommandLine ?? "" };
  }
  if (mapped === "read_file" || mapped === "write_file" || mapped === "edit_file") {
    return {
      ...inp,
      Path: inp.file_path ?? inp.path ?? inp.Path ?? "",
      Target: inp.old_string ?? inp.Target ?? "",
      Replacement: inp.new_string ?? inp.Replacement ?? "",
      Content: inp.content ?? inp.Content ?? "",
    };
  }
  if (mapped === "grep_search") {
    return { ...inp, Pattern: inp.pattern ?? inp.query ?? "", SearchPath: inp.path ?? "" };
  }
  return inp;
}

export function createClaudeStreamState(initialModel = "") {
  return {
    conversationId: "",
    model: String(initialModel || "").trim(),
    stepSeq: 0,
    workLog: [],
    planSteps: null,
    toolByUseId: new Map(),
    usageStepIndexByMsgId: new Map(),
    textChunks: [],
    usageSteps: [],
    finalText: "",
    finalResultObj: null,
    error: "",
    startedAt: Date.now(),
  };
}

export function parseClaudeStreamEvent(obj, state) {
  if (!obj || typeof obj !== "object") return null;
  if (obj.session_id) state.conversationId = String(obj.session_id).trim();
  const type = String(obj.type || "").trim();

  if (type === "system") {
    if (obj.model) state.model = String(obj.model).trim();
    return null;
  }

  if (type === "assistant") {
    const msg = obj.message && typeof obj.message === "object" ? obj.message : obj;
    const isSubagent = Boolean(obj.parent_tool_use_id);
    if (!isSubagent && msg.model) state.model = String(msg.model).trim();
    const blocks = Array.isArray(msg.content) ? msg.content : [];
    const stepIndex = ++state.stepSeq;
    // Only record main-thread assistant messages for conversation context occupancy;
    // subagent assistant messages carry the subagent's separate smaller context window.
    if (!isSubagent && msg.usage && typeof msg.usage === "object") {
      const msgId = typeof msg.id === "string" ? msg.id.trim() : "";
      let usageStepIdx = stepIndex;
      if (msgId) {
        if (!(state.usageStepIndexByMsgId instanceof Map)) {
          state.usageStepIndexByMsgId = new Map();
        }
        if (state.usageStepIndexByMsgId.has(msgId)) {
          usageStepIdx = state.usageStepIndexByMsgId.get(msgId);
        } else {
          state.usageStepIndexByMsgId.set(msgId, stepIndex);
        }
      }
      state.usageSteps.push({
        step_index: usageStepIdx,
        model: msg.model || state.model,
        usage: msg.usage,
      });
    }

    let progressSummary = "";
    let lastToolName = "";
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (!b || typeof b !== "object") continue;
      if (b.type === "text" && typeof b.text === "string" && b.text) {
        state.textChunks.push(b.text);
        if (!progressSummary) progressSummary = "正在生成回复...";
      } else if (b.type === "thinking") {
        const thinkText = String(b.thinking ?? b.text ?? "").trim();
        if (thinkText) {
          upsertWorkLog(state.workLog, {
            id: `think_${stepIndex}_${i}`,
            kind: "thinking",
            stepIndex,
            state: "done",
            text: thinkText.slice(0, 3500),
            durationMs: 0,
          });
          if (!progressSummary) progressSummary = "已完成阶段思考";
        }
      } else if (b.type === "tool_use") {
        const mappedName = mapClaudeToolName(b.name);
        const mappedParams = mapClaudeToolParams(b.name, b.input);
        const entry = buildToolWorkLogEntry({
          stepIndex: stepIndex + i * 0.01,
          toolName: mappedName,
          parameters: mappedParams,
          output: "",
          state: "ACTIVE",
        });
        if (b.id) {
          entry.id = `tool_${b.id}`;
          state.toolByUseId.set(String(b.id), { entry, mappedName, mappedParams });
        }
        upsertWorkLog(state.workLog, entry);
        lastToolName = mappedName;
        const detail = entry.target && entry.target !== mappedName ? `: ${entry.target}` : "";
        progressSummary = `执行 ${mappedName}${detail}`;
      }
    }

    const rawUsage = extractTurnUsage(null, state.usageSteps, state.model);
    if (!rawUsage.durationMs) rawUsage.durationMs = Math.max(0, Date.now() - state.startedAt);
    const usage = hasEffectiveUsageTokens(rawUsage) ? rawUsage : null;
    return {
      summary: progressSummary,
      stepType: lastToolName ? "tool" : "agent_response",
      state: lastToolName ? "ACTIVE" : "DONE",
      toolName: lastToolName,
      stepIndex,
      conversationId: state.conversationId,
      workLog: state.workLog.map((w) => ({ ...w })),
      planSteps: state.planSteps ? state.planSteps.map((s) => ({ ...s })) : null,
      usage,
    };
  }

  if (type === "user") {
    const blocks = Array.isArray(obj.message?.content) ? obj.message.content : [];
    let progress = null;
    for (const b of blocks) {
      if (!b || b.type !== "tool_result") continue;
      const rec = state.toolByUseId.get(String(b.tool_use_id || ""));
      if (!rec) continue;
      const outText = extractTextContent(b.content);
      const updated = buildToolWorkLogEntry({
        stepIndex: rec.entry.stepIndex,
        toolName: rec.mappedName,
        parameters: rec.mappedParams,
        output: outText,
        state: b.is_error ? "ERROR" : "DONE",
      });
      updated.id = rec.entry.id;
      upsertWorkLog(state.workLog, updated);
      const rawUsage = extractTurnUsage(null, state.usageSteps, state.model);
      if (!rawUsage.durationMs) rawUsage.durationMs = Math.max(0, Date.now() - state.startedAt);
      const usage = hasEffectiveUsageTokens(rawUsage) ? rawUsage : null;
      const detail = updated.target && updated.target !== rec.mappedName ? `: ${updated.target}` : "";
      progress = {
        summary: `完成 ${rec.mappedName}${detail}`,
        stepType: "tool",
        state: b.is_error ? "ERROR" : "DONE",
        toolName: rec.mappedName,
        stepIndex: rec.entry.stepIndex,
        conversationId: state.conversationId,
        workLog: state.workLog.map((w) => ({ ...w })),
        planSteps: state.planSteps ? state.planSteps.map((s) => ({ ...s })) : null,
        usage,
      };
    }
    return progress;
  }

  if (type === "result") {
    state.finalResultObj = obj;
    if (typeof obj.result === "string" && obj.result.trim()) {
      state.finalText = obj.result.trim();
    }
    if (obj.is_error || String(obj.subtype || "").startsWith("error")) {
      state.error = String(obj.error || obj.result || `claude turn failed (${obj.subtype || "error"})`);
    }
    return null;
  }

  return null;
}

const MAX_CODEX_ROLLOUT_CACHE = 64;
const _codexRolloutPathCache = new Map();

function codexRolloutCacheSet(key, value) {
  if (_codexRolloutPathCache.has(key)) _codexRolloutPathCache.delete(key);
  _codexRolloutPathCache.set(key, value);
  if (_codexRolloutPathCache.size > MAX_CODEX_ROLLOUT_CACHE) {
    const oldest = _codexRolloutPathCache.keys().next().value;
    if (oldest !== undefined) _codexRolloutPathCache.delete(oldest);
  }
}

export function findCodexSessionRolloutPath(
  threadId,
  { codexHome = "", env = process.env, homeDir = "" } = {},
) {
  const tid = String(threadId || "").trim();
  if (!tid || tid.includes("/") || tid.includes("\\") || tid.includes("..")) return "";
  const resolvedCodexHome = resolveCodexHome({ codexHome, env, homeDir });
  const cacheKey = `${resolvedCodexHome}\0${tid}`;
  const cached = _codexRolloutPathCache.get(cacheKey);
  if (cached && fs.existsSync(cached)) {
    codexRolloutCacheSet(cacheKey, cached);
    return cached;
  }
  if (cached) _codexRolloutPathCache.delete(cacheKey);

  const suffix = `-${tid}.jsonl`;
  const exact = `${tid}.jsonl`;
  const matchesFile = (name) => name === exact || name.endsWith(suffix);

  const scanDirDescending = (dir, depth = 0) => {
    if (depth > 4) return "";
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return "";
    }
    const subdirs = [];
    for (const entry of entries) {
      if (entry.isFile() && matchesFile(entry.name)) {
        return path.join(dir, entry.name);
      }
      if (entry.isDirectory()) {
        subdirs.push(entry.name);
      }
    }
    // Walk newest YYYY/MM/DD directories first so active/recent sessions hit in O(1)
    subdirs.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    for (const sub of subdirs) {
      const found = scanDirDescending(path.join(dir, sub), depth + 1);
      if (found) return found;
    }
    return "";
  };

  for (const relDir of ["sessions", "archived_sessions"]) {
    const root = path.join(resolvedCodexHome, relDir);
    if (!fs.existsSync(root)) continue;
    const found = scanDirDescending(root, 0);
    if (found) {
      codexRolloutCacheSet(cacheKey, found);
      return found;
    }
  }
  return "";
}

function hasPositiveCodexContextTokens(usageObj) {
  if (!usageObj || typeof usageObj !== "object") return false;
  return (
    toPositiveInt(
      usageObj.input_tokens ?? usageObj.inputTokens ?? usageObj.prompt_tokens ?? usageObj.promptTokens,
    ) > 0 ||
    toPositiveInt(usageObj.total_tokens ?? usageObj.totalTokens) > 0
  );
}

function parseCodexSingleStepUsageLine(line) {
  if (
    !line ||
    (!line.includes("token_count") && !line.includes("token_usage_record") && !line.includes("last_token_usage"))
  ) {
    return null;
  }
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;

  if (obj.type === "event_msg" && obj.payload?.type === "token_count") {
    const info = obj.payload?.info && typeof obj.payload.info === "object" ? obj.payload.info : obj.payload;
    const lastUsage = info?.last_token_usage ?? info?.lastTokenUsage ?? null;
    if (hasPositiveCodexContextTokens(lastUsage)) {
      return {
        usage: lastUsage,
        model: String(obj.payload?.model || info?.model || "").trim(),
        modelContextWindow: toPositiveInt(info?.model_context_window ?? info?.modelContextWindow),
      };
    }
    return null;
  }

  if (obj.type === "token_count") {
    const info = obj.info && typeof obj.info === "object" ? obj.info : obj;
    const lastUsage = info?.last_token_usage ?? info?.lastTokenUsage ?? null;
    if (hasPositiveCodexContextTokens(lastUsage)) {
      return {
        usage: lastUsage,
        model: String(obj.model || info?.model || "").trim(),
        modelContextWindow: toPositiveInt(info?.model_context_window ?? info?.modelContextWindow),
      };
    }
    return null;
  }

  if (obj.type === "token_usage_record") {
    const payload = obj.payload && typeof obj.payload === "object" ? obj.payload : obj;
    if (hasPositiveCodexContextTokens(payload.usage)) {
      return {
        usage: payload.usage,
        model: String(payload.model || "").trim(),
        modelContextWindow: toPositiveInt(payload.model_context_window ?? payload.modelContextWindow),
      };
    }
  }

  return null;
}

export function readCodexRolloutLatestUsage(
  threadId,
  { codexHome = "", env = process.env, homeDir = "", minByteOffset = 0, rolloutPath = "" } = {},
) {
  const filePath =
    rolloutPath && fs.existsSync(rolloutPath)
      ? rolloutPath
      : findCodexSessionRolloutPath(threadId, { codexHome, env, homeDir });
  if (!filePath) return null;

  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    const safeMin = Math.max(0, Number(minByteOffset) || 0);
    if (stat.size <= 0 || stat.size <= safeMin) return null;

    const scanChunk = (startOffset, endOffset) => {
      const readLen = endOffset - startOffset;
      if (readLen <= 0) return null;
      const buf = Buffer.allocUnsafe(readLen);
      let totalRead = 0;
      while (totalRead < readLen) {
        const n = fs.readSync(fd, buf, totalRead, readLen - totalRead, startOffset + totalRead);
        if (n <= 0) break;
        totalRead += n;
      }
      if (totalRead <= 0) return null;
      let text = (totalRead === readLen ? buf : buf.subarray(0, totalRead)).toString("utf8");
      if (startOffset > safeMin && startOffset > 0) {
        const firstNl = text.indexOf("\n");
        text = firstNl >= 0 ? text.slice(firstNl + 1) : "";
      }
      if (!text.trim()) return null;
      const lines = text.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        const trimmed = lines[i].trim();
        if (!trimmed) continue;
        const parsed = parseCodexSingleStepUsageLine(trimmed);
        if (parsed) return { ...parsed, filePath };
      }
      return null;
    };

    const TAIL_BYTES = 256 * 1024;
    const tailStart = Math.max(safeMin, stat.size - TAIL_BYTES);
    const tailHit = scanChunk(tailStart, stat.size);
    if (tailHit) return tailHit;

    // Fallback scan up to 4MB earlier within this turn if a huge tool output followed token_count
    if (tailStart > safeMin) {
      const MAX_BACKSCAN = 4 * 1024 * 1024;
      const widerStart = Math.max(safeMin, stat.size - MAX_BACKSCAN);
      const overlapEnd = Math.min(stat.size, tailStart + 4096);
      return scanChunk(widerStart, overlapEnd);
    }
    return null;
  } catch {
    return null;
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

export function createCodexStreamState(initialModel = "", { contextWindowMax = 0, isResumed = false } = {}) {
  return {
    conversationId: "",
    model: String(initialModel || "").trim(),
    contextWindowMax: toPositiveInt(contextWindowMax),
    rolloutContextWindowMax: 0,
    isResumed: Boolean(isResumed),
    stepSeq: 0,
    workLog: [],
    planSteps: null,
    textByItemId: new Map(),
    commentaryByItemId: new Map(),
    toolItemIds: new Set(),
    itemUsageStepIdxById: new Map(),
    turnCompletedCount: 0,
    usageSteps: [],
    finalResultObj: null,
    error: "",
    startedAt: Date.now(),
  };
}

const CODEX_TOOL_ITEM_TYPES = new Set([
  "command_execution",
  "file_change",
  "mcp_tool_call",
  "web_search",
  "function_call",
  "custom_tool_call",
  "local_shell_call",
]);

export function parseCodexStreamEvent(obj, state) {
  if (!obj || typeof obj !== "object") return null;
  const type = String(obj.type || "").trim();
  const effectiveWindowMax = state.contextWindowMax > 0 ? state.contextWindowMax : state.rolloutContextWindowMax || 0;
  const usageOpts = effectiveWindowMax > 0 ? { contextWindowMax: effectiveWindowMax } : null;

  if (type === "thread.started") {
    const tid = String(obj.thread_id || obj.session_id || "").trim();
    if (tid) state.conversationId = tid;
    if (obj.model) state.model = String(obj.model).trim();
    return null;
  }

  // Handle single-step token telemetry events when emitted directly on stdout JSONL
  if (type === "token_count" || (type === "event_msg" && obj.payload?.type === "token_count")) {
    const info =
      type === "token_count"
        ? obj.info && typeof obj.info === "object"
          ? obj.info
          : obj
        : obj.payload?.info && typeof obj.payload.info === "object"
          ? obj.payload.info
          : obj.payload;
    const lastUsage = info?.last_token_usage ?? info?.lastTokenUsage ?? null;
    const explicitWin = toPositiveInt(info?.model_context_window ?? info?.modelContextWindow);
    if (explicitWin > 0 && !state.rolloutContextWindowMax) {
      state.rolloutContextWindowMax = explicitWin;
    }
    if (hasPositiveCodexContextTokens(lastUsage)) {
      state.usageSteps.push({
        step_index: ++state.stepSeq,
        model: String(obj.model || obj.payload?.model || info?.model || state.model || "").trim(),
        usage: lastUsage,
      });
    }
    return null;
  }

  if (type === "token_usage_record") {
    const payload = obj.payload && typeof obj.payload === "object" ? obj.payload : obj;
    if (payload.model) state.model = String(payload.model).trim();
    if (hasPositiveCodexContextTokens(payload.usage)) {
      state.usageSteps.push({
        step_index: ++state.stepSeq,
        model: String(payload.model || state.model || "").trim(),
        usage: payload.usage,
      });
    }
    return null;
  }

  if (type === "turn.started") {
    const rawUsage = extractTurnUsage(null, state.usageSteps, state.model, usageOpts);
    return {
      summary: "正在思考与执行...",
      stepType: "agent_response",
      state: "ACTIVE",
      toolName: "",
      stepIndex: state.stepSeq,
      conversationId: state.conversationId,
      workLog: state.workLog.map((w) => ({ ...w })),
      planSteps: state.planSteps ? state.planSteps.map((s) => ({ ...s })) : null,
      usage: hasEffectiveUsageTokens(rawUsage) ? rawUsage : null,
    };
  }

  if (type === "item.started" || type === "item.updated" || type === "item.completed") {
    const item = obj.item && typeof obj.item === "object" ? obj.item : {};
    const itemId = String(item.id || `item_${++state.stepSeq}`);
    const itemType = String(item.type || "").trim();
    const isDone = type === "item.completed";
    const stepIndex = ++state.stepSeq;

    if (CODEX_TOOL_ITEM_TYPES.has(itemType)) {
      if (!(state.toolItemIds instanceof Set)) {
        state.toolItemIds = new Set();
      }
      state.toolItemIds.add(itemId);
    }
    if (item.usage && typeof item.usage === "object") {
      if (!(state.itemUsageStepIdxById instanceof Map)) {
        state.itemUsageStepIdxById = new Map();
      }
      let usageStepIdx = state.itemUsageStepIdxById.get(itemId);
      if (usageStepIdx === undefined) {
        usageStepIdx = stepIndex;
        state.itemUsageStepIdxById.set(itemId, usageStepIdx);
      }
      state.usageSteps.push({
        step_index: usageStepIdx,
        model: item.model || state.model,
        usage: item.usage,
      });
    }

    let summary = "";
    let toolName = "";
    let stepType = "tool";

    if (itemType === "agent_message" || itemType === "message") {
      const txt = typeof item.text === "string" ? item.text : extractTextContent(item.content);
      const phase = String(item.phase || "").trim().toLowerCase();
      if (!(state.commentaryByItemId instanceof Map)) {
        state.commentaryByItemId = new Map();
      }
      const isCommentary = phase === "commentary" || (!phase && state.commentaryByItemId.has(itemId));
      if (isCommentary) {
        let currentText = state.commentaryByItemId.get(itemId) || "";
        if (txt) {
          currentText = txt;
        } else if (typeof item.delta === "string" && item.delta) {
          currentText = `${currentText}${item.delta}`;
        }
        state.commentaryByItemId.set(itemId, currentText);
        const cleanText = currentText.trim();
        if (cleanText) {
          upsertWorkLog(state.workLog, {
            id: `commentary_${itemId}`,
            kind: "thinking",
            stepIndex,
            state: isDone ? "done" : "running",
            text: cleanText.slice(0, 1500),
            durationMs: 0,
          });
        }
        stepType = "agent_response";
        const compactSummary = cleanText.replace(/\s+/g, " ").trim();
        summary = compactSummary
          ? compactSummary.length > 96
            ? `${compactSummary.slice(0, 95)}…`
            : compactSummary
          : isDone
            ? "已完成阶段说明"
            : "正在分析进展...";
      } else {
        if (phase && state.commentaryByItemId.has(itemId)) {
          state.commentaryByItemId.delete(itemId);
        }
        if (txt) {
          state.textByItemId.set(itemId, txt);
        } else if (typeof item.delta === "string" && item.delta) {
          state.textByItemId.set(itemId, `${state.textByItemId.get(itemId) || ""}${item.delta}`);
        }
        stepType = "agent_response";
        summary = isDone ? "已完成阶段回复" : "正在生成回复...";
      }
    } else if (itemType === "reasoning") {
      const txt = extractTextContent(item.text ?? item.summary ?? item.content).trim();
      if (txt) {
        upsertWorkLog(state.workLog, {
          id: `think_${itemId}`,
          kind: "thinking",
          stepIndex,
          state: isDone ? "done" : "running",
          text: txt.slice(0, 3500),
          durationMs: 0,
        });
      }
      stepType = "agent_response";
      summary = isDone ? "已完成阶段思考" : "正在思考...";
    } else if (itemType === "command_execution") {
      toolName = "run_command";
      const exitCode = Number.isFinite(Number(item.exit_code)) ? Number(item.exit_code) : null;
      const failed = isDone && ((exitCode !== null && exitCode !== 0) || item.status === "failed");
      const entry = buildToolWorkLogEntry({
        stepIndex,
        toolName: "run_command",
        parameters: { CommandLine: item.command || "" },
        output: String(item.aggregated_output ?? item.output ?? ""),
        state: isDone ? (failed ? "ERROR" : "DONE") : "ACTIVE",
      });
      entry.id = `tool_${itemId}`;
      if (exitCode !== null) entry.exitCode = exitCode;
      upsertWorkLog(state.workLog, entry);
      const detail = entry.target && entry.target !== toolName ? `: ${entry.target}` : "";
      summary = `${isDone ? "完成" : "执行"} ${toolName}${detail}`;
    } else if (itemType === "file_change") {
      toolName = "edit_file";
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const firstPath = changes[0]?.path || item.path || "";
      const outSummary = changes.map((c) => `${c.kind || "update"} ${c.path || ""}`.trim()).join("\n");
      const entry = buildToolWorkLogEntry({
        stepIndex,
        toolName: "edit_file",
        parameters: { Path: firstPath },
        output: outSummary,
        state: isDone ? (item.status === "failed" ? "ERROR" : "DONE") : "ACTIVE",
      });
      entry.id = `tool_${itemId}`;
      upsertWorkLog(state.workLog, entry);
      summary = `${isDone ? "完成" : "执行"} edit_file${firstPath ? `: ${firstPath}` : ""}`;
    } else if (itemType === "mcp_tool_call") {
      toolName = "call_mcp_tool";
      const entry = buildToolWorkLogEntry({
        stepIndex,
        toolName: "call_mcp_tool",
        parameters: { ServerName: item.server || "", ToolName: item.tool || "" },
        output: typeof item.result === "string" ? item.result : JSON.stringify(item.result || item.error || ""),
        state: isDone ? (item.error ? "ERROR" : "DONE") : "ACTIVE",
      });
      entry.id = `tool_${itemId}`;
      upsertWorkLog(state.workLog, entry);
      summary = `${isDone ? "完成" : "执行"} MCP ${item.server || ""}/${item.tool || ""}`.trim();
    } else if (itemType === "web_search") {
      toolName = "search_web";
      const entry = buildToolWorkLogEntry({
        stepIndex,
        toolName: "search_web",
        parameters: { query: item.query || "" },
        output: "",
        state: isDone ? "DONE" : "ACTIVE",
      });
      entry.id = `tool_${itemId}`;
      upsertWorkLog(state.workLog, entry);
      summary = `${isDone ? "完成" : "执行"} search_web${item.query ? `: ${item.query}` : ""}`;
    } else if (itemType === "todo_list" && Array.isArray(item.items)) {
      state.planSteps = item.items.map((it, idx) => ({
        title: String(it.text || it.title || `步骤 ${idx + 1}`).trim(),
        status: it.completed ? "done" : "pending",
      }));
      summary = `更新计划步骤 (${state.planSteps.filter((s) => s.status === "done").length}/${state.planSteps.length})`;
    } else if (itemType === "error") {
      const msg = String(item.message || item.text || "").trim();
      if (msg) {
        upsertWorkLog(state.workLog, {
          id: `err_${itemId}`,
          kind: "thinking",
          stepIndex,
          state: "done",
          text: `[Codex] ${msg}`.slice(0, 1500),
          durationMs: 0,
        });
      }
      stepType = "agent_response";
      summary = msg ? `Codex 提示: ${msg.slice(0, 80)}` : "Codex 运行提示";
    } else {
      return null;
    }

    const rawUsage = extractTurnUsage(null, state.usageSteps, state.model, usageOpts);
    if (!rawUsage.durationMs) rawUsage.durationMs = Math.max(0, Date.now() - state.startedAt);
    const usage = hasEffectiveUsageTokens(rawUsage) ? rawUsage : null;
    return {
      summary,
      stepType,
      state: isDone ? "DONE" : "ACTIVE",
      toolName,
      stepIndex,
      conversationId: state.conversationId,
      workLog: state.workLog.map((w) => ({ ...w })),
      planSteps: state.planSteps ? state.planSteps.map((s) => ({ ...s })) : null,
      usage,
    };
  }

  if (type === "turn.completed") {
    state.finalResultObj = obj;
    state.turnCompletedCount = (Number(state.turnCompletedCount) || 0) + 1;
    // A completed turn supersedes any earlier transient reconnect error event
    state.error = "";
    if (obj.model) state.model = String(obj.model).trim();
    // Codex turn.completed.usage is cumulative across all tool steps / thread turns.
    // Only record explicit single-step last_token_usage in state.usageSteps.
    const lastStepUsage =
      obj.last_token_usage ??
      obj.lastTokenUsage ??
      obj.usage?.last_token_usage ??
      obj.usage?.lastTokenUsage ??
      obj.info?.last_token_usage ??
      obj.info?.lastTokenUsage ??
      null;
    if (hasPositiveCodexContextTokens(lastStepUsage)) {
      state.usageSteps.push({
        step_index: ++state.stepSeq,
        model: obj.model || state.model,
        usage: lastStepUsage,
      });
    }
    return null;
  }

  if (type === "turn.failed" || type === "error") {
    state.error = String(obj.error?.message || obj.message || obj.error || "codex turn failed");
    return null;
  }

  return null;
}

// ==================== Generic Subprocess JSONL Runner ====================

const CODEX_DIRTY_ENV_KEYS = new Set([
  "CODEX_SESSION_ID",
  "CODEX_THREAD_ID",
  "CODEX_TOOL_CALL_ID",
  "CODEX_APP_TOOLS_PIPE_PATH",
  "CODEX_MCP_PARENT_BINDING",
  "CODEX_MCP_PARENT_PID",
  "CODEX_SANDBOX_NETWORK_DISABLED",
  "CODEX_SANDBOX",
  "CODEX_SHELL",
  "CODEX_CI",
  "CODEX_VERSION",
  "CODEX_APP_RUNTIME_CLI_PATH",
  "CODEX_TASK_WORKSPACE_VERIFYING_IDENTITY",
  "CODEX_TECTONIC_PATH",
  "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
  "CODEX_MANAGED_BY_NPM",
  "CODEX_MANAGED_BY_BUN",
  "BROWSER_USE_ACCESS_PIPE_PATH",
]);
const CODEX_DIRTY_ENV_PREFIXES = [
  "CODEX_APP_",
  "CODEX_MCP_",
  "CODEX_SANDBOX_",
  "CODEX_TASK_",
  "CODEX_SESSION_",
  "CODEX_THREAD_",
  "CODEX_TOOL_",
];
const CODEX_PRESERVED_ENV_KEYS = new Set(["CODEX_HOME"]);

function isDirtyCodexInheritedEnvKey(key) {
  const k = String(key || "").trim();
  if (!k || CODEX_PRESERVED_ENV_KEYS.has(k)) return false;
  if (CODEX_DIRTY_ENV_KEYS.has(k)) return true;
  return CODEX_DIRTY_ENV_PREFIXES.some((prefix) => k.startsWith(prefix));
}

export function sanitizeProviderSpawnEnv(providerId, baseEnv = process.env, overrideEnv = null) {
  const cleanProvider = String(providerId || "").trim().toLowerCase();
  const result = { ...(baseEnv && typeof baseEnv === "object" ? baseEnv : {}) };
  if (cleanProvider === "codex") {
    for (const key of Object.keys(result)) {
      if (isDirtyCodexInheritedEnvKey(key)) {
        delete result[key];
      }
    }
  }
  if (overrideEnv && typeof overrideEnv === "object") {
    for (const [k, v] of Object.entries(overrideEnv)) {
      if (v === undefined) continue;
      result[k] = v;
    }
  }
  return result;
}

function formatIdleTimeoutSeconds(ms) {
  const num = Number(ms);
  if (!Number.isFinite(num) || num <= 0) return "0s";
  if (num >= 1000) {
    const secs = num / 1000;
    return Number.isInteger(secs) ? `${secs}s` : `${Number(secs.toFixed(1))}s`;
  }
  return `${Math.max(0.01, Number((num / 1000).toFixed(2)))}s`;
}

function runJsonlSubprocess({
  providerId,
  bin,
  args,
  prompt,
  cwd,
  env,
  signal,
  timeoutMs = 0,
  idleTimeoutMs = 0,
  spawnFn = spawn,
  onLine,
  onClose,
  getTimeoutContext = null,
}) {
  if (signal?.aborted) {
    return Promise.reject(makeAbortError(signal.reason || `${providerId} turn aborted before start`));
  }

  const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 0;
  const effectiveIdleTimeoutMs =
    Number.isFinite(Number(idleTimeoutMs)) && Number(idleTimeoutMs) > 0 ? Number(idleTimeoutMs) : 0;

  return new Promise((resolve, reject) => {
    let child;
    const effectiveCwd = cwd || process.cwd();
    const spawnEnv = sanitizeProviderSpawnEnv(providerId, process.env, env);
    try {
      child = spawnFn(bin, args, {
        cwd: effectiveCwd,
        env: spawnEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      reject(new Error(`Failed to spawn ${providerId} (${bin}): ${err?.message || String(err)}`));
      return;
    }

    let settled = false;
    let buf = "";
    let stderr = "";
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let timer = null;
    let idleTimer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(value);
    };

    const attachTimeoutContext = (err) => {
      if (typeof getTimeoutContext !== "function") return;
      try {
        const ctx = getTimeoutContext();
        if (!ctx || typeof ctx !== "object") return;
        if (Array.isArray(ctx.workLog)) err.workLog = ctx.workLog;
        if (Array.isArray(ctx.planSteps)) err.planSteps = ctx.planSteps;
        if (ctx.usage && typeof ctx.usage === "object") err.usage = ctx.usage;
        if (ctx.conversationId) err.conversationId = String(ctx.conversationId);
      } catch {
        // Ignore timeout context collection errors
      }
    };

    const onAbort = () => {
      killChildGracefully(child);
      finish(makeAbortError(signal?.reason || `${providerId} turn aborted by signal`));
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (effectiveTimeoutMs > 0) {
      timer = setTimeout(() => {
        killChildGracefully(child);
        const err = new Error(`${providerId} turn timed out after ${effectiveTimeoutMs}ms`);
        err.timedOut = true;
        attachTimeoutContext(err);
        finish(err);
      }, effectiveTimeoutMs);
      timer.unref?.();
    }

    const resetIdleTimer = () => {
      if (!(effectiveIdleTimeoutMs > 0) || settled) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (settled) return;
        killChildGracefully(child);
        const secText = formatIdleTimeoutSeconds(effectiveIdleTimeoutMs);
        const err = new Error(`${providerId} 长时间无响应，已自动中止（静默超过 ${secText}）`);
        err.timedOut = true;
        err.idleTimedOut = true;
        attachTimeoutContext(err);
        finish(err);
      }, effectiveIdleTimeoutMs);
      idleTimer.unref?.();
    };
    resetIdleTimer();

    const processLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line) return;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        return;
      }
      try {
        onLine(obj);
      } catch {
        // Ignore handler error on malformed event
      }
    };

    child.stdout?.on("data", (chunk) => {
      if (chunk && chunk.length > 0) resetIdleTimer();
      const decoded = stdoutDecoder.write(chunk);
      if (!decoded) return;
      buf = buf ? buf + decoded : decoded;
      let start = 0;
      let nl;
      while ((nl = buf.indexOf("\n", start)) >= 0) {
        processLine(buf.slice(start, nl));
        start = nl + 1;
      }
      if (start > 0) buf = start < buf.length ? buf.slice(start) : "";
    });

    child.stderr?.on("data", (chunk) => {
      if (chunk && chunk.length > 0) resetIdleTimer();
      const decoded = stderrDecoder.write(chunk);
      if (decoded) stderr = (stderr + decoded).slice(-2500);
    });

    child.on("error", (err) => {
      finish(new Error(`Failed to spawn ${providerId} (${bin}): ${err?.message || String(err)}`));
    });

    child.on("close", (code) => {
      const tail = (buf + stdoutDecoder.end()).trim();
      buf = "";
      if (tail) {
        for (const line of tail.split(/\r?\n/)) {
          processLine(line);
        }
      }
      const errTail = stderrDecoder.end();
      if (errTail) stderr = (stderr + errTail).slice(-2500);
      try {
        const result = onClose({ code, stderr: stderr.trim() });
        finish(null, result);
      } catch (err) {
        finish(err);
      }
    });

    // Write prompt to stdin and close stdin so CLI starts executing immediately
    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.end(String(prompt ?? ""));
      }
    } catch (err) {
      killChildGracefully(child);
      finish(new Error(`Failed to write prompt to ${providerId} stdin: ${err?.message || String(err)}`));
    }
  });
}

// ==================== Built-in Provider Adapters ====================

function bindAbortSignalToSession(signal, session, providerId) {
  if (!signal || !session) return () => {};
  const onAbort = () => {
    void session.abortTurn(signal?.reason || `${providerId} turn aborted by signal`);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

function createAgyAdapter() {
  const preset = PROVIDER_PRESETS.agy;
  return {
    ...preset,
    _isBuiltIn: true,
    async run({
      prompt,
      cwd = process.cwd(),
      model = "",
      effort = "",
      permissionMode = "",
      resumeId = "",
      addDirs = [],
      onProgress = null,
      signal = null,
      timeoutMs = 120_000,
      idleTimeoutMs = 0,
      pool = null,
      sessionPoolManager = null,
      bin = "",
      env = null,
      extraArgs = [],
      brainDirs = undefined,
    } = {}) {
      if (signal?.aborted) {
        throw makeAbortError(signal.reason || "agy turn aborted before start");
      }

      const defaultModel = this?.defaultModel || preset.defaultModel;
      const agyBin = resolveCanonicalProviderBin("agy", { bin, env });
      const hasSessionPool = Boolean(sessionPoolManager && typeof sessionPoolManager.acquire === "function");

      // Prefer unified profile-keyed SessionPoolManager whenever injected (supports custom model/effort/bin warm reuse)
      if (hasSessionPool) {
        const profile = {
          provider: "agy",
          cwd,
          model,
          effort,
          permissionMode,
          addDirs,
          bin: agyBin,
          extraArgs,
        };
        const { session, hitType, acquireMs, profileKey } = await sessionPoolManager.acquire({
          provider: "agy",
          profile,
          resumeConversationId: resumeId || "",
          sessionFactory: ({ resumeConversationId }) =>
            new AgyStreamSession({
              agyBin,
              args: buildAgyCliArgs({
                model,
                effort,
                permissionMode,
                resumeId: resumeConversationId,
                addDirs,
                extraArgs,
              }),
              cwd,
              env: env || undefined,
              model: model || "",
              permissionMode: permissionMode || "",
              ...(brainDirs ? { brainDirs } : {}),
            }),
        });

        const unbindAbort = bindAbortSignalToSession(signal, session, "agy");
        let released = false;
        try {
          const result = await session.sendTurn(prompt, timeoutMs, { onProgress, idleTimeoutMs });
          const cid = String(result.conversation_id || session.conversationId || resumeId || "");
          sessionPoolManager.release(session, {
            conversationId: cid,
            profileKey,
            reusable: Boolean(cid && session.alive && !signal?.aborted),
          });
          released = true;

          const usage =
            result.usage ||
            extractTurnUsage(result, [], session.model || model || defaultModel, {
              resultIsCumulative: Boolean(resumeId),
            });
          return {
            provider: "agy",
            conversationId: cid,
            response: String(result.response ?? result.text ?? ""),
            workLog: Array.isArray(result.workLog) ? result.workLog : [],
            planSteps: Array.isArray(result.planSteps) ? result.planSteps : [],
            pendingAskUserQuestions: Array.isArray(result.pendingAskUserQuestions) ? result.pendingAskUserQuestions : [],
            usage,
            warmHit: hitType !== "cold",
            hitType,
            acquireMs,
            rawResult: result,
          };
        } catch (err) {
          if (!released) {
            sessionPoolManager.release(session, {
              conversationId: resumeId || session.conversationId || "",
              profileKey,
              reusable: false,
            });
            released = true;
          }
          throw err;
        } finally {
          unbindAbort();
        }
      }

      // Delegate to an existing AgySessionPool when provided and no custom model/effort/bin override prevents pool reuse
      const canUsePool = Boolean(pool && typeof pool.runMainTurn === "function" && !model && !effort && !bin && (!extraArgs || extraArgs.length === 0));
      if (canUsePool) {
        const t0 = performance.now();
        const { result, warmHit } = await pool.runMainTurn({
          prompt,
          resumeConversationId: resumeId || undefined,
          timeoutMs,
          idleTimeoutMs,
          onProgress,
          permissionMode,
        });
        const acquireMs = Math.round((performance.now() - t0) * 1000) / 1000;
        const hitType = warmHit ? (resumeId ? "warm" : "standby") : "cold";
        const usage =
          result.usage ||
          extractTurnUsage(result, [], model || defaultModel, { resultIsCumulative: Boolean(resumeId) });
        return {
          provider: "agy",
          conversationId: String(result.conversation_id || resumeId || ""),
          response: String(result.response ?? result.text ?? ""),
          workLog: Array.isArray(result.workLog) ? result.workLog : [],
          planSteps: Array.isArray(result.planSteps) ? result.planSteps : [],
          pendingAskUserQuestions: Array.isArray(result.pendingAskUserQuestions) ? result.pendingAskUserQuestions : [],
          usage,
          warmHit: Boolean(warmHit),
          hitType,
          acquireMs,
          rawResult: result,
        };
      }

      const t0 = performance.now();
      const cliArgs = buildAgyCliArgs({ model, effort, permissionMode, resumeId, addDirs, extraArgs });
      const session = new AgyStreamSession({
        agyBin,
        args: cliArgs,
        cwd,
        env: env || undefined,
        model: model || "",
        permissionMode: permissionMode || "",
        ...(brainDirs ? { brainDirs } : {}),
      });
      const acquireMs = Math.round((performance.now() - t0) * 1000) / 1000;

      const unbindAbort = bindAbortSignalToSession(signal, session, "agy");

      try {
        const result = await session.sendTurn(prompt, timeoutMs, { onProgress, idleTimeoutMs });
        const usage =
          result.usage ||
          extractTurnUsage(result, [], session.model || model || defaultModel, {
            resultIsCumulative: Boolean(resumeId),
          });
        return {
          provider: "agy",
          conversationId: String(result.conversation_id || session.conversationId || resumeId || ""),
          response: String(result.response ?? result.text ?? ""),
          workLog: Array.isArray(result.workLog) ? result.workLog : [],
          planSteps: Array.isArray(result.planSteps) ? result.planSteps : [],
          pendingAskUserQuestions: Array.isArray(result.pendingAskUserQuestions) ? result.pendingAskUserQuestions : [],
          usage,
          warmHit: false,
          hitType: "cold",
          acquireMs,
          rawResult: result,
        };
      } finally {
        unbindAbort();
        session.close({ immediate: false });
      }
    },
  };
}

function createClaudeAdapter() {
  const preset = PROVIDER_PRESETS.claude;
  return {
    ...preset,
    _isBuiltIn: true,
    async run({
      prompt,
      cwd = process.cwd(),
      model = "",
      effort = "",
      permissionMode = "",
      resumeId = "",
      addDirs = [],
      onProgress = null,
      signal = null,
      timeoutMs = 120_000,
      idleTimeoutMs = 0,
      bin = "",
      env = null,
      extraArgs = [],
      spawnFn = spawn,
      sessionPoolManager = null,
      persistent = undefined,
      includePartialMessages = true,
      initReadyDelayMs = undefined,
      waitForInit = undefined,
    } = {}) {
      if (signal?.aborted) {
        throw makeAbortError(signal.reason || "claude turn aborted before start");
      }

      const claudeBin = resolveCanonicalProviderBin("claude", { bin, env });
      const defaultModel = this?.defaultModel || preset.defaultModel;

      const runOneShotClaude = ({ enablePartialMessages = includePartialMessages !== false, fallbackFromPersistent = false } = {}) => {
        const args = buildClaudeCliArgs({
          model,
          effort,
          permissionMode,
          resumeId,
          extraArgs,
          includePartialMessages: Boolean(enablePartialMessages),
        });
        const state = createClaudeStreamState(model || defaultModel);
        const deltaAcc = new StreamDeltaAccumulator();
        let sawToolSinceLastText = false;

        const computeClaudeUsage = () => {
          const resultIsCumulative = Boolean(
            state.finalResultObj &&
              (Number(state.finalResultObj.num_turns ?? state.finalResultObj.numTurns ?? 0) > 1 ||
                state.toolByUseId.size > 0),
          );
          const usage = extractTurnUsage(state.finalResultObj, state.usageSteps, state.model || model || defaultModel, {
            resultIsCumulative,
          });
          if (!usage.durationMs) usage.durationMs = Math.max(0, Date.now() - state.startedAt);
          return usage;
        };

        const emitEnrichedProgress = (baseFields) => {
          if (typeof onProgress !== "function") return;
          const payload = deltaAcc.nextProgressPayload(baseFields);
          try {
            onProgress(payload);
          } catch {
            // Ignore progress callback error
          }
        };

        return runJsonlSubprocess({
          providerId: "claude",
          bin: claudeBin,
          args,
          prompt,
          cwd,
          env,
          signal,
          timeoutMs,
          idleTimeoutMs,
          spawnFn,
          getTimeoutContext() {
            const usage = computeClaudeUsage();
            return {
              workLog: state.workLog.map((w) => ({ ...w })).slice(-MAX_WORKLOG_ENTRIES),
              planSteps: Array.isArray(state.planSteps) ? state.planSteps.map((s) => ({ ...s })) : [],
              usage,
              conversationId: state.conversationId || "",
            };
          },
          onLine(obj) {
            if (!obj || typeof obj !== "object") return;
            const evType = String(obj.type || "").trim();

            if (evType === "stream_event" || evType === "content_block_delta" || evType === "content_block_start") {
              const extracted = extractClaudeStreamDelta(obj);
              if (extracted.sessionId) state.conversationId = extracted.sessionId;
              if (extracted.textDelta) {
                if (sawToolSinceLastText) {
                  deltaAcc.markBlockBoundary("\n\n");
                  sawToolSinceLastText = false;
                }
                deltaAcc.appendTextDelta(extracted.textDelta);
                const rawUsage = extractTurnUsage(null, state.usageSteps, state.model);
                emitEnrichedProgress({
                  summary: "正在生成回复...",
                  stepType: "agent_response",
                  state: "ACTIVE",
                  toolName: "",
                  stepIndex: state.stepSeq,
                  conversationId: state.conversationId,
                  workLog: state.workLog.map((w) => ({ ...w })),
                  planSteps: state.planSteps ? state.planSteps.map((s) => ({ ...s })) : null,
                  usage: hasEffectiveUsageTokens(rawUsage) ? rawUsage : null,
                  isFinalText: false,
                });
              } else if (extracted.thinkingDelta) {
                deltaAcc.appendThinkingDelta(extracted.thinkingDelta);
                const rawUsage = extractTurnUsage(null, state.usageSteps, state.model);
                emitEnrichedProgress({
                  summary: "正在思考...",
                  stepType: "thinking",
                  state: "ACTIVE",
                  toolName: "",
                  stepIndex: state.stepSeq,
                  conversationId: state.conversationId,
                  workLog: state.workLog.map((w) => ({ ...w })),
                  planSteps: state.planSteps ? state.planSteps.map((s) => ({ ...s })) : null,
                  usage: hasEffectiveUsageTokens(rawUsage) ? rawUsage : null,
                  isFinalText: false,
                });
              }
              return;
            }

            const prog = parseClaudeStreamEvent(obj, state);
            if (evType === "assistant") {
              const extracted = extractClaudeStreamDelta(obj);
              if (prog?.toolName) {
                sawToolSinceLastText = true;
              }
              if (extracted.snapshotText) {
                if (sawToolSinceLastText && !prog?.toolName) {
                  deltaAcc.markBlockBoundary("\n\n");
                  sawToolSinceLastText = false;
                }
                deltaAcc.setSnapshotText(extracted.snapshotText);
              }
              if (prog) {
                emitEnrichedProgress({
                  ...prog,
                  isFinalText: Boolean(extracted.isFinalAssistant && !prog.toolName && deltaAcc.accumulatedText),
                });
              }
              return;
            }

            if (prog) {
              emitEnrichedProgress({ ...prog, isFinalText: false });
            }
          },
          onClose({ code, stderr }) {
            const finalWorkLog = state.workLog
              .map((w) => ({ ...w, state: w.state === "running" ? "done" : w.state }))
              .slice(-MAX_WORKLOG_ENTRIES);
            const usage = computeClaudeUsage();

            if (state.error || (code !== 0 && !state.finalResultObj)) {
              const err = new Error(
                state.error || `claude exited with code ${code}${stderr ? `: ${stderr}` : ""}`,
              );
              err.exitCode = code;
              err.workLog = finalWorkLog;
              err.usage = usage;
              if (state.conversationId) err.conversationId = state.conversationId;
              throw err;
            }

            const response = state.finalText || deltaAcc.accumulatedText.trim() || state.textChunks.join("\n").trim();
            return {
              provider: "claude",
              conversationId: state.conversationId || String(resumeId || ""),
              response,
              workLog: finalWorkLog,
              planSteps: Array.isArray(state.planSteps) ? state.planSteps : [],
              pendingAskUserQuestions: [],
              usage,
              warmHit: false,
              hitType: "cold",
              acquireMs: 0,
              ...(fallbackFromPersistent ? { fallbackFromPersistent: true } : {}),
              rawResult: state.finalResultObj || {},
            };
          },
        });
      };

      const hasPool = Boolean(sessionPoolManager && typeof sessionPoolManager.acquire === "function");
      const usePersistent = persistent !== false && (hasPool || persistent === true);

      if (usePersistent) {
        const profile = {
          provider: "claude",
          cwd,
          model,
          effort,
          permissionMode,
          addDirs,
          bin: claudeBin,
          extraArgs,
        };
        const createSession = ({ resumeConversationId }) =>
          new ClaudeStreamSession({
            bin: claudeBin,
            cwd,
            env,
            model,
            effort,
            permissionMode,
            resumeId: resumeConversationId,
            addDirs,
            extraArgs,
            spawnFn,
            ...(initReadyDelayMs !== undefined ? { initReadyDelayMs } : {}),
            ...(waitForInit !== undefined ? { waitForInit } : {}),
          });

        let session = null;
        let hitType = "cold";
        let acquireMs = 0;
        let profileKey = "";

        try {
          if (hasPool) {
            const acquired = await sessionPoolManager.acquire({
              provider: "claude",
              profile,
              resumeConversationId: resumeId || "",
              sessionFactory: createSession,
            });
            session = acquired.session;
            hitType = acquired.hitType;
            acquireMs = acquired.acquireMs;
            profileKey = acquired.profileKey;
          } else {
            const t0 = performance.now();
            session = createSession({ resumeConversationId: resumeId || "" });
            acquireMs = Math.round((performance.now() - t0) * 1000) / 1000;
          }
        } catch (acqErr) {
          const canFallback =
            !signal?.aborted &&
            (acqErr?.cliIncompatible ||
              acqErr?.fallbackRequired ||
              acqErr?.supportsPersistent === false ||
              isClaudePersistentIncompatibleError(acqErr?.message || acqErr?.stderr || ""));
          if (canFallback) {
            const disablePartial = /--include-partial-messages/i.test(String(acqErr?.stderr || acqErr?.message || ""));
            return runOneShotClaude({
              enablePartialMessages: includePartialMessages !== false && !disablePartial,
              fallbackFromPersistent: true,
            });
          }
          throw acqErr;
        }

        const unbindAbort = bindAbortSignalToSession(signal, session, "claude");
        let released = false;
        try {
          const result = await session.sendTurn(prompt, timeoutMs, { onProgress, idleTimeoutMs });
          const cid = String(result.conversationId || result.conversation_id || session.conversationId || resumeId || "");
          if (hasPool) {
            sessionPoolManager.release(session, {
              conversationId: cid,
              profileKey,
              reusable: Boolean(cid && session.alive && session.supportsPersistent !== false && !signal?.aborted),
            });
          } else {
            session.close({ immediate: false });
          }
          released = true;

          return {
            provider: "claude",
            conversationId: cid,
            response: String(result.response ?? result.text ?? ""),
            workLog: Array.isArray(result.workLog) ? result.workLog : [],
            planSteps: Array.isArray(result.planSteps) ? result.planSteps : [],
            pendingAskUserQuestions: Array.isArray(result.pendingAskUserQuestions) ? result.pendingAskUserQuestions : [],
            usage: result.usage,
            warmHit: hitType !== "cold",
            hitType,
            acquireMs,
            rawResult: result,
          };
        } catch (err) {
          if (!released) {
            if (hasPool) {
              sessionPoolManager.release(session, {
                conversationId: resumeId || session.conversationId || "",
                profileKey,
                reusable: false,
              });
            } else {
              session.close({ immediate: true });
            }
            released = true;
          }
          const canFallback =
            !signal?.aborted &&
            !err?.aborted &&
            !err?.timedOut &&
            (err?.cliIncompatible ||
              err?.fallbackRequired ||
              err?.supportsPersistent === false ||
              isClaudePersistentIncompatibleError(err?.message || err?.stderr || ""));
          if (canFallback) {
            const disablePartial = /--include-partial-messages/i.test(String(err?.stderr || err?.message || ""));
            return runOneShotClaude({
              enablePartialMessages: includePartialMessages !== false && !disablePartial,
              fallbackFromPersistent: true,
            });
          }
          throw err;
        } finally {
          unbindAbort();
        }
      }

      return runOneShotClaude({ enablePartialMessages: includePartialMessages !== false });
    },
  };
}

function createCodexAdapter() {
  const preset = PROVIDER_PRESETS.codex;
  return {
    ...preset,
    _isBuiltIn: true,
    _isBuiltInCodex: true,
    async run({
      prompt,
      cwd = process.cwd(),
      model = "",
      effort = "",
      permissionMode = "",
      resumeId = "",
      addDirs = [],
      onProgress = null,
      signal = null,
      timeoutMs = 120_000,
      idleTimeoutMs = 0,
      bin = "",
      env = null,
      skipGitRepoCheck = true,
      contextWindowMax = 0,
      extraArgs = [],
      spawnFn = spawn,
      sessionPoolManager = null,
      persistent = undefined,
      transportMode = "auto",
    } = {}) {
      if (signal?.aborted) {
        throw makeAbortError(signal.reason || "codex turn aborted before start");
      }

      const codexBin = resolveCanonicalProviderBin("codex", { bin, env });

      let discovery = null;
      if (env?.CODEX_HOME) {
        discovery = discoverLocalCodexModels({
          env: { ...process.env, ...env },
          fallbackModels: this?.models || preset.models,
          fallbackDefaultModel: this?.defaultModel || preset.defaultModel,
        });
      } else if (this?._discovered) {
        discovery = this._discovered;
      }

      const defaultModel = discovery?.defaultModel || this?.defaultModel || preset.defaultModel;
      const targetModel = String(model || defaultModel || "").trim();
      const catalogList = discovery?.models || this?.models || preset.models;
      const matchedEntry = Array.isArray(catalogList)
        ? catalogList.find((m) => m && (m.id === targetModel || m.baseId === targetModel))
        : null;
      const isConfiguredDefaultModel =
        !model ||
        (discovery?.config?.model && targetModel === discovery.config.model) ||
        (discovery?.defaultModel && targetModel === discovery.defaultModel);
      const resolvedContextWindowMax =
        toPositiveInt(contextWindowMax) ||
        toPositiveInt(matchedEntry?.contextWindowMax) ||
        (isConfiguredDefaultModel ? toPositiveInt(discovery?.configContextWindow ?? this?.configContextWindow) : 0) ||
        0;

      const cleanResumeId = String(resumeId || "").trim();
      const hasPool = Boolean(sessionPoolManager && typeof sessionPoolManager.acquire === "function");
      const usePersistent = persistent !== false && (hasPool || persistent === true);

      if (usePersistent) {
        const profile = {
          provider: "codex",
          cwd,
          model: targetModel,
          effort,
          permissionMode,
          addDirs,
          bin: codexBin,
          extraArgs,
        };
        const createSession = ({ resumeConversationId }) =>
          new CodexStreamSession({
            bin: codexBin,
            cwd,
            env,
            model: targetModel,
            effort,
            permissionMode,
            resumeId: resumeConversationId,
            skipGitRepoCheck: Boolean(skipGitRepoCheck),
            contextWindowMax: resolvedContextWindowMax,
            extraArgs,
            transportMode,
            spawnFn,
          });

        let session;
        let hitType = "cold";
        let acquireMs = 0;
        let profileKey = "";

        if (hasPool) {
          const acquired = await sessionPoolManager.acquire({
            provider: "codex",
            profile,
            resumeConversationId: cleanResumeId,
            sessionFactory: createSession,
          });
          session = acquired.session;
          hitType = acquired.hitType;
          acquireMs = acquired.acquireMs;
          profileKey = acquired.profileKey;
        } else {
          const t0 = performance.now();
          session = createSession({ resumeConversationId: cleanResumeId });
          acquireMs = Math.round((performance.now() - t0) * 1000) / 1000;
        }

        const unbindAbort = bindAbortSignalToSession(signal, session, "codex");
        let released = false;
        try {
          const result = await session.sendTurn(prompt, timeoutMs, {
            onProgress,
            idleTimeoutMs,
            threadId: cleanResumeId,
          });
          const cid = String(result.conversationId || result.conversation_id || session.conversationId || cleanResumeId || "");
          if (hasPool) {
            sessionPoolManager.release(session, {
              conversationId: cid,
              profileKey,
              reusable: Boolean(cid && session.alive && session.supportsPersistent !== false && !signal?.aborted),
            });
          } else {
            session.close({ immediate: false });
          }
          released = true;

          return {
            provider: "codex",
            conversationId: cid,
            response: String(result.response ?? result.text ?? ""),
            workLog: Array.isArray(result.workLog) ? result.workLog : [],
            planSteps: Array.isArray(result.planSteps) ? result.planSteps : [],
            pendingAskUserQuestions: [],
            usage: result.usage,
            warmHit: hitType !== "cold",
            hitType,
            acquireMs,
            transport: result.transport || session.activeTransport || "app-server",
            rawResult: result.rawResult || result,
          };
        } catch (err) {
          if (!released) {
            if (hasPool) {
              sessionPoolManager.release(session, {
                conversationId: cleanResumeId || session.conversationId || "",
                profileKey,
                reusable: false,
              });
            } else {
              session.close({ immediate: true });
            }
            released = true;
          }
          throw err;
        } finally {
          unbindAbort();
        }
      }

      const args = buildCodexCliArgs({
        cwd,
        model,
        effort,
        permissionMode,
        resumeId,
        skipGitRepoCheck: Boolean(skipGitRepoCheck),
        extraArgs,
      });

      const resolvedCodexHome = resolveCodexHome({ env: env ? { ...process.env, ...env } : process.env });
      const isResumed = Boolean(cleanResumeId);
      let preTurnRolloutPath = "";
      let preTurnRolloutSize = 0;
      if (isResumed) {
        preTurnRolloutPath = findCodexSessionRolloutPath(cleanResumeId, { codexHome: resolvedCodexHome });
        if (preTurnRolloutPath) {
          try {
            preTurnRolloutSize = fs.statSync(preTurnRolloutPath).size || 0;
          } catch {
            preTurnRolloutSize = 0;
          }
        }
      }

      const state = createCodexStreamState(targetModel, {
        contextWindowMax: resolvedContextWindowMax,
        isResumed,
      });
      const deltaAcc = new StreamDeltaAccumulator();
      const seenTextItemIds = new Set();
      let sawToolSinceLastText = false;

      const computeCodexUsage = () => {
        const steps = Array.isArray(state.usageSteps) ? [...state.usageSteps] : [];
        let rolloutWindowMax = state.rolloutContextWindowMax || 0;
        let rolloutModel = "";
        if (steps.length === 0) {
          const tid = state.conversationId || cleanResumeId;
          if (tid) {
            const sameAsResumed = isResumed && tid === cleanResumeId;
            const rolloutRec = readCodexRolloutLatestUsage(tid, {
              codexHome: resolvedCodexHome,
              minByteOffset: sameAsResumed ? preTurnRolloutSize : 0,
              rolloutPath: sameAsResumed ? preTurnRolloutPath : "",
            });
            if (rolloutRec?.usage) {
              rolloutModel = rolloutRec.model || "";
              if (rolloutRec.modelContextWindow > 0 && !rolloutWindowMax) {
                rolloutWindowMax = rolloutRec.modelContextWindow;
              }
              steps.push({
                step_index: state.stepSeq + 1,
                model: rolloutModel || state.model || targetModel,
                usage: rolloutRec.usage,
              });
            }
          }
        }
        const effectiveWindowMax = resolvedContextWindowMax || rolloutWindowMax || 0;
        const resultIsCumulative = Boolean(
          isResumed ||
            (state.toolItemIds instanceof Set && state.toolItemIds.size > 0) ||
            (state.commentaryByItemId instanceof Map && state.commentaryByItemId.size > 0) ||
            (Number(state.turnCompletedCount) || 0) > 1,
        );
        const usage = extractTurnUsage(state.finalResultObj, steps, state.model || rolloutModel || targetModel, {
          ...(effectiveWindowMax > 0 ? { contextWindowMax: effectiveWindowMax } : {}),
          resultIsCumulative,
        });
        if (!usage.durationMs) usage.durationMs = Math.max(0, Date.now() - state.startedAt);
        return usage;
      };

      return runJsonlSubprocess({
        providerId: "codex",
        bin: codexBin,
        args,
        prompt,
        cwd,
        env,
        signal,
        timeoutMs,
        idleTimeoutMs,
        spawnFn,
        getTimeoutContext() {
          const usage = computeCodexUsage();
          return {
            workLog: state.workLog.map((w) => ({ ...w })).slice(-MAX_WORKLOG_ENTRIES),
            planSteps: Array.isArray(state.planSteps) ? state.planSteps.map((s) => ({ ...s })) : [],
            usage,
            conversationId: state.conversationId || "",
          };
        },
        onLine(obj) {
          const extracted = extractCodexStreamDelta(obj);
          const prog = parseCodexStreamEvent(obj, state);
          if (prog?.toolName) {
            sawToolSinceLastText = true;
          }
          const itemId = String(obj?.item?.id || "");
          if (extracted.textDelta) {
            if (sawToolSinceLastText) {
              deltaAcc.markBlockBoundary("\n\n");
              sawToolSinceLastText = false;
            }
            if (itemId) seenTextItemIds.add(itemId);
            deltaAcc.appendTextDelta(extracted.textDelta);
          } else if (extracted.snapshotText) {
            if (sawToolSinceLastText && (!itemId || !seenTextItemIds.has(itemId))) {
              deltaAcc.markBlockBoundary("\n\n");
              sawToolSinceLastText = false;
            }
            if (itemId) seenTextItemIds.add(itemId);
            deltaAcc.setSnapshotText(extracted.snapshotText, { blockId: itemId });
          }
          if (extracted.thinkingDelta) {
            const hasExplicitDelta =
              (typeof obj?.item?.delta === "string" && obj.item.delta.length > 0) ||
              (typeof obj?.params?.delta === "string" && obj.params.delta.length > 0);
            if (hasExplicitDelta) {
              deltaAcc.appendThinkingDelta(extracted.thinkingDelta);
            } else {
              deltaAcc.setSnapshotThinking(extracted.thinkingDelta);
            }
          }
          if ((prog || deltaAcc.hasPendingDelta()) && typeof onProgress === "function") {
            const baseProg = prog || {
              summary: "",
              conversationId: state.conversationId || "",
            };
            const enriched = deltaAcc.nextProgressPayload({
              ...baseProg,
              isFinalText: false,
            });
            try {
              onProgress(enriched);
            } catch {
              // Ignore progress callback error
            }
          }
        },
        onClose({ code, stderr }) {
          const finalWorkLog = state.workLog
            .map((w) => ({ ...w, state: w.state === "running" ? "done" : w.state }))
            .slice(-MAX_WORKLOG_ENTRIES);
          const usage = computeCodexUsage();

          if (state.error || (code !== 0 && !state.finalResultObj)) {
            const err = new Error(
              state.error || `codex exited with code ${code}${stderr ? `: ${stderr}` : ""}`,
            );
            err.exitCode = code;
            err.workLog = finalWorkLog;
            err.usage = usage;
            if (state.conversationId) err.conversationId = state.conversationId;
            throw err;
          }

          const finalResponse = [...state.textByItemId.values()]
            .map((s) => String(s || "").trim())
            .filter(Boolean)
            .join("\n\n")
            .trim();
          const commentaryFallback =
            !finalResponse && state.commentaryByItemId instanceof Map
              ? [...state.commentaryByItemId.values()]
                  .map((s) => String(s || "").trim())
                  .filter(Boolean)
                  .join("\n\n")
                  .trim()
              : "";
          const response = finalResponse || commentaryFallback;
          return {
            provider: "codex",
            conversationId: state.conversationId || String(resumeId || ""),
            response,
            workLog: finalWorkLog,
            planSteps: Array.isArray(state.planSteps) ? state.planSteps : [],
            pendingAskUserQuestions: [],
            usage,
            warmHit: false,
            hitType: "cold",
            acquireMs: 0,
            transport: "exec",
            rawResult: state.finalResultObj || {},
          };
        },
      });
    },
  };
}

// ==================== ProviderRegistry ====================

function cloneModelEntry(m) {
  if (!m || typeof m !== "object") return m;
  return {
    ...m,
    supportedEfforts: Array.isArray(m.supportedEfforts) ? [...m.supportedEfforts] : [],
  };
}

export class ProviderRegistry {
  constructor({ registerDefaults = true } = {}) {
    this._adapters = new Map();
    this._detectCache = null;
    this._detectCacheAt = 0;

    if (registerDefaults) {
      this.register("agy", createAgyAdapter());
      this.register("claude", createClaudeAdapter());
      this.register("codex", createCodexAdapter());
    }
  }

  getDefaultId() {
    return DEFAULT_PROVIDER_ID;
  }

  register(id, adapter) {
    const cleanId = String(id || adapter?.id || "").trim().toLowerCase();
    if (!cleanId) throw new Error("Provider id is required");
    if (!adapter || typeof adapter.run !== "function") {
      throw new Error(`Provider adapter "${cleanId}" must implement run(options)`);
    }
    const defaultModel = String(adapter.defaultModel || "").trim();
    const defaultEffort = normalizeEffort(adapter.defaultEffort || "");
    const normalizedModels = Array.isArray(adapter.models)
      ? adapter.models
          .map((m) => normalizeModelEntry(m, { cliProvider: cleanId, defaultModel }))
          .filter(Boolean)
      : [];
    this._adapters.set(cleanId, {
      id: cleanId,
      name: String(adapter.name || cleanId),
      binary: String(adapter.binary || cleanId),
      versionArgs: Array.isArray(adapter.versionArgs) ? [...adapter.versionArgs] : ["--version"],
      defaultModel,
      defaultEffort,
      configSource: String(adapter.configSource || "preset"),
      configContextWindow: toPositiveInt(adapter.configContextWindow),
      _isBuiltIn: Boolean(adapter._isBuiltIn),
      _isBuiltInCodex: Boolean(adapter._isBuiltInCodex),
      _discovered: null,
      _discoveredAt: 0,
      models: normalizedModels,
      capabilities: {
        streaming: true,
        resume: true,
        effort: false,
        permissionModes: ["readonly", "safe_auto", "full_auto"],
        warmPool: false,
        ...(adapter.capabilities || {}),
      },
      run: adapter.run,
    });
    this._detectCache = null;
    return this;
  }

  unregister(id) {
    const cleanId = String(id || "").trim().toLowerCase();
    this._detectCache = null;
    return this._adapters.delete(cleanId);
  }

  registerModelPresets(providerId, models = [], { prepend = false, replace = false, defaultModel = "" } = {}) {
    const cleanId = String(providerId || "").trim().toLowerCase();
    const adapter = this._adapters.get(cleanId);
    if (!adapter) {
      return { ok: false, providerId: cleanId, added: 0, updated: 0, total: 0, models: [] };
    }

    const cleanDefaultModel = String(defaultModel || "").trim();
    const effectiveDefault = cleanDefaultModel || adapter.defaultModel;

    const incoming = [];
    const incomingIds = new Set();
    for (const rawModel of Array.isArray(models) ? models : []) {
      if (!rawModel || typeof rawModel !== "object") continue;
      const modelId = String(rawModel.id || rawModel.slug || "").trim();
      if (!modelId || incomingIds.has(modelId)) continue;
      incomingIds.add(modelId);
      const entry = normalizeModelEntry(rawModel, {
        cliProvider: cleanId,
        defaultModel: effectiveDefault,
      });
      if (entry) incoming.push(entry);
    }

    let added = 0;
    let updated = 0;

    if (replace) {
      adapter.models = incoming;
      added = incoming.length;
    } else if (prepend) {
      const existingById = new Map(adapter.models.map((m) => [m.id, m]));
      for (const m of incoming) {
        if (existingById.has(m.id)) updated += 1;
        else added += 1;
      }
      const remaining = adapter.models.filter((m) => !incomingIds.has(m.id));
      adapter.models = [...incoming, ...remaining];
    } else {
      const nextModels = adapter.models.map(cloneModelEntry);
      const indexById = new Map(nextModels.map((m, i) => [m.id, i]));
      for (const m of incoming) {
        if (indexById.has(m.id)) {
          nextModels[indexById.get(m.id)] = m;
          updated += 1;
        } else {
          indexById.set(m.id, nextModels.length);
          nextModels.push(m);
          added += 1;
        }
      }
      adapter.models = nextModels;
    }

    if (cleanDefaultModel) {
      adapter.defaultModel = cleanDefaultModel;
      for (const m of adapter.models) {
        m.isDefault = m.id === cleanDefaultModel;
      }
    }

    this._detectCache = null;
    return {
      ok: true,
      providerId: cleanId,
      added,
      updated,
      total: adapter.models.length,
      models: adapter.models.map(cloneModelEntry),
    };
  }

  has(id) {
    const cleanId = String(id || "").trim().toLowerCase();
    return this._adapters.has(cleanId);
  }

  get(id) {
    const cleanId = String(id || DEFAULT_PROVIDER_ID).trim().toLowerCase();
    return this._adapters.get(cleanId) || null;
  }

  list() {
    return [...this._adapters.values()].map((a) => ({
      id: a.id,
      name: a.name,
      binary: a.binary,
      defaultModel: a.defaultModel,
      defaultEffort: a.defaultEffort || "",
      configSource: a.configSource || "preset",
      models: a.models.map(cloneModelEntry),
      capabilities: { ...a.capabilities },
    }));
  }

  _getCodexDiscovery(
    adapter,
    { env = process.env, codexHome = "", homeDir = "", forceRefresh = false, allowCacheWrite = true } = {},
  ) {
    if (!adapter || !adapter._isBuiltInCodex) return null;
    const isDefaultTarget = allowCacheWrite && !codexHome && !homeDir && env === process.env;
    const now = Date.now();
    if (
      isDefaultTarget &&
      !forceRefresh &&
      adapter._discovered &&
      now - (adapter._discoveredAt || 0) < DEFAULT_CODEX_DISCOVERY_TTL_MS
    ) {
      return adapter._discovered;
    }
    const discovery = discoverLocalCodexModels({
      codexHome,
      env,
      homeDir,
      fallbackModels: adapter.models,
      fallbackDefaultModel: adapter.defaultModel,
    });
    if (isDefaultTarget) {
      adapter._discovered = discovery;
      adapter._discoveredAt = now;
      adapter.configSource = discovery.configSource;
      adapter.configContextWindow = discovery.configContextWindow || 0;
    }
    return discovery;
  }

  resolveDefaultModel(providerId, opts = {}) {
    const adapter = this.get(providerId);
    if (!adapter) return "";
    if (adapter._isBuiltInCodex) {
      const discovery = this._getCodexDiscovery(adapter, opts);
      if (discovery?.defaultModel) return discovery.defaultModel;
    }
    return String(adapter.defaultModel || adapter.models?.[0]?.id || "").trim();
  }

  resolveDefaultEffort(providerId, opts = {}) {
    const adapter = this.get(providerId);
    if (!adapter) return "";
    if (adapter._isBuiltInCodex) {
      const discovery = this._getCodexDiscovery(adapter, opts);
      if (discovery?.defaultEffort !== undefined) return discovery.defaultEffort;
    }
    return normalizeEffort(adapter.defaultEffort || "");
  }

  resolveModelEntry(providerId, modelId, opts = {}) {
    const cleanModel = String(modelId || "").trim();
    const adapter = this.get(providerId);
    if (!adapter || !cleanModel) return null;
    const models = adapter._isBuiltInCodex
      ? this._getCodexDiscovery(adapter, opts)?.models || adapter.models
      : adapter.models;
    const found = (Array.isArray(models) ? models : []).find(
      (m) => m && (m.id === cleanModel || m.baseId === cleanModel),
    );
    return found ? cloneModelEntry(found) : null;
  }

  resolveModelContextWindow(providerId, modelId, opts = {}) {
    const adapter = this.get(providerId);
    if (!adapter) return 0;
    const cleanModel = String(modelId || "").trim();
    if (adapter._isBuiltInCodex) {
      const discovery = this._getCodexDiscovery(adapter, opts);
      const models = discovery?.models || adapter.models;
      if (cleanModel) {
        const matched = (Array.isArray(models) ? models : []).find(
          (m) => m && (m.id === cleanModel || m.baseId === cleanModel),
        );
        if (toPositiveInt(matched?.contextWindowMax) > 0) {
          return toPositiveInt(matched.contextWindowMax);
        }
      }
      const isConfiguredModel =
        !cleanModel ||
        (discovery?.config?.model && cleanModel === discovery.config.model) ||
        (discovery?.defaultModel && cleanModel === discovery.defaultModel);
      if (isConfiguredModel && toPositiveInt(discovery?.configContextWindow) > 0) {
        return toPositiveInt(discovery.configContextWindow);
      }
      return 0;
    }
    if (cleanModel) {
      const matched = (Array.isArray(adapter.models) ? adapter.models : []).find(
        (m) => m && (m.id === cleanModel || m.baseId === cleanModel),
      );
      if (toPositiveInt(matched?.contextWindowMax) > 0) {
        return toPositiveInt(matched.contextWindowMax);
      }
    }
    if (toPositiveInt(adapter.configContextWindow) > 0) {
      return toPositiveInt(adapter.configContextWindow);
    }
    return 0;
  }

  async detectOne(
    id,
    {
      binOverride = "",
      env = process.env,
      codexHome = "",
      homeDir = "",
      whichFn = null,
      execFileFn = defaultExecFile,
      timeoutMs = DEFAULT_DETECT_TIMEOUT_MS,
      forceRefresh = false,
    } = {},
  ) {
    const adapter = this.get(id);
    if (!adapter) {
      return {
        id: String(id || ""),
        name: String(id || ""),
        available: false,
        binary: String(id || ""),
        binaryPath: "",
        version: "",
        defaultModel: "",
        defaultEffort: "",
        modelCount: 0,
        configSource: "",
        configPath: "",
        catalogPath: "",
        codexHome: "",
        models: [],
        capabilities: {},
        error: `Unknown provider: ${id}`,
      };
    }

    const codexDiscovery = adapter._isBuiltInCodex
      ? this._getCodexDiscovery(adapter, {
          env,
          codexHome,
          homeDir,
          forceRefresh,
          allowCacheWrite: !whichFn && execFileFn === defaultExecFile,
        })
      : null;
    const resolvedModels = codexDiscovery
      ? codexDiscovery.models.map(cloneModelEntry)
      : adapter.models.map(cloneModelEntry);
    const resolvedDefaultModel = codexDiscovery ? codexDiscovery.defaultModel : adapter.defaultModel;
    const resolvedDefaultEffort = codexDiscovery
      ? codexDiscovery.defaultEffort
      : adapter.defaultEffort || "";
    const resolvedConfigSource = codexDiscovery
      ? codexDiscovery.configSource
      : adapter.configSource || "preset";
    const resolvedConfigPath = codexDiscovery ? codexDiscovery.configPath || "" : "";
    const resolvedCatalogPath = codexDiscovery ? codexDiscovery.catalogPath || "" : "";
    const resolvedCodexHome = codexDiscovery ? codexDiscovery.codexHome || "" : "";
    const resolvedConfigContextWindow = codexDiscovery
      ? codexDiscovery.configContextWindow || 0
      : adapter.configContextWindow || 0;

    const rawBinName = String(binOverride || adapter.binary || adapter.id).trim();
    const expandedBinName = expandHomePath(rawBinName, homeDir || env?.HOME);
    const binaryPath = typeof whichFn === "function"
      ? String((await whichFn(expandedBinName)) || "").trim()
      : resolveBinaryPath(expandedBinName, { env });

    if (!binaryPath) {
      return {
        id: adapter.id,
        name: adapter.name,
        available: false,
        binary: rawBinName,
        binaryPath: "",
        version: "",
        defaultModel: resolvedDefaultModel,
        defaultEffort: resolvedDefaultEffort,
        modelCount: resolvedModels.length,
        configSource: resolvedConfigSource,
        configPath: resolvedConfigPath,
        catalogPath: resolvedCatalogPath,
        ...(resolvedCodexHome ? { codexHome: resolvedCodexHome } : {}),
        ...(resolvedConfigContextWindow > 0 ? { configContextWindow: resolvedConfigContextWindow } : {}),
        models: resolvedModels,
        capabilities: { ...adapter.capabilities },
        error: `CLI binary "${rawBinName}" not found in PATH`,
      };
    }

    try {
      const { stdout, stderr } = await execFileFn(binaryPath, adapter.versionArgs, {
        env,
        timeout: timeoutMs,
      });
      return {
        id: adapter.id,
        name: adapter.name,
        available: true,
        binary: rawBinName,
        binaryPath,
        version: parseVersionLine(stdout, stderr),
        defaultModel: resolvedDefaultModel,
        defaultEffort: resolvedDefaultEffort,
        modelCount: resolvedModels.length,
        configSource: resolvedConfigSource,
        configPath: resolvedConfigPath,
        catalogPath: resolvedCatalogPath,
        ...(resolvedCodexHome ? { codexHome: resolvedCodexHome } : {}),
        ...(resolvedConfigContextWindow > 0 ? { configContextWindow: resolvedConfigContextWindow } : {}),
        models: resolvedModels,
        capabilities: { ...adapter.capabilities },
        error: "",
      };
    } catch (err) {
      return {
        id: adapter.id,
        name: adapter.name,
        available: false,
        binary: rawBinName,
        binaryPath,
        version: "",
        defaultModel: resolvedDefaultModel,
        defaultEffort: resolvedDefaultEffort,
        modelCount: resolvedModels.length,
        configSource: resolvedConfigSource,
        configPath: resolvedConfigPath,
        catalogPath: resolvedCatalogPath,
        ...(resolvedCodexHome ? { codexHome: resolvedCodexHome } : {}),
        ...(resolvedConfigContextWindow > 0 ? { configContextWindow: resolvedConfigContextWindow } : {}),
        models: resolvedModels,
        capabilities: { ...adapter.capabilities },
        error: err?.message || `Failed to execute ${rawBinName} --version`,
      };
    }
  }

  async detectAll({
    providers = null,
    binOverrides = {},
    providerOverrides = {},
    env = process.env,
    codexHome = "",
    homeDir = "",
    whichFn = null,
    execFileFn = defaultExecFile,
    cacheTtlMs = DEFAULT_DETECT_CACHE_TTL_MS,
    forceRefresh = false,
    timeoutMs = DEFAULT_DETECT_TIMEOUT_MS,
  } = {}) {
    const isDefaultScope =
      !providers &&
      !whichFn &&
      !codexHome &&
      !homeDir &&
      env === process.env &&
      execFileFn === defaultExecFile &&
      Object.keys(binOverrides || {}).length === 0 &&
      Object.keys(providerOverrides || {}).length === 0;

    const canUseCache =
      !forceRefresh &&
      isDefaultScope &&
      cacheTtlMs > 0 &&
      this._detectCache &&
      Date.now() - this._detectCacheAt < cacheTtlMs;

    if (canUseCache) {
      return this._detectCache.map((item) => ({
        ...item,
        models: item.models.map(cloneModelEntry),
        capabilities: { ...item.capabilities },
      }));
    }

    const ids = Array.isArray(providers) && providers.length > 0
      ? providers.map((p) => String(p).trim().toLowerCase()).filter(Boolean)
      : [...this._adapters.keys()];

    const results = await Promise.all(
      ids.map((id) => {
        const pOv = providerOverrides?.[id] || {};
        return this.detectOne(id, {
          binOverride: pOv.binPath || binOverrides?.[id] || "",
          env,
          codexHome: id === "codex" ? (pOv.codexHome || codexHome) : codexHome,
          homeDir,
          whichFn,
          execFileFn,
          timeoutMs,
          forceRefresh,
        });
      }),
    );

    if (isDefaultScope) {
      this._detectCache = results;
      this._detectCacheAt = Date.now();
    }
    return results.map((item) => ({
      ...item,
      models: item.models.map(cloneModelEntry),
      capabilities: { ...item.capabilities },
    }));
  }

  async run(options = {}) {
    const providerId = String(options.provider || DEFAULT_PROVIDER_ID).trim().toLowerCase();
    const adapter = this.get(providerId);
    if (!adapter) {
      const known = [...this._adapters.keys()].join(", ");
      throw new Error(`Unsupported agent provider "${providerId}". Registered providers: ${known}`);
    }
    return adapter.run(options);
  }
}

export const defaultProviderRegistry = new ProviderRegistry({ registerDefaults: true });

export function registerModelPresets(providerId, models = [], options = {}) {
  const registry = options?.registry instanceof ProviderRegistry ? options.registry : defaultProviderRegistry;
  return registry.registerModelPresets(providerId, models, options);
}

export function applyPluginModelPresets(pluginHost, options = {}) {
  const registry = options?.registry instanceof ProviderRegistry ? options.registry : defaultProviderRegistry;
  const entries =
    pluginHost && typeof pluginHost.getModelPresetExtensions === "function"
      ? pluginHost.getModelPresetExtensions()
      : [];

  let applied = 0;
  let modelsAdded = 0;
  let modelsUpdated = 0;
  const touchedProviders = new Set();

  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || !entry.providerId || !Array.isArray(entry.models)) continue;
    const res = registry.registerModelPresets(entry.providerId, entry.models, {
      defaultModel: entry.defaultModel || "",
      prepend: Boolean(entry.prepend),
      replace: Boolean(entry.replace),
    });
    if (res.ok) {
      applied += 1;
      modelsAdded += res.added;
      modelsUpdated += res.updated;
      touchedProviders.add(res.providerId);
    }
  }

  return {
    applied,
    modelsAdded,
    modelsUpdated,
    providers: [...touchedProviders],
  };
}

export function detectAvailableProviders(options = {}) {
  return defaultProviderRegistry.detectAll(options);
}

export function runWithProvider(options = {}) {
  const registry = options?.registry instanceof ProviderRegistry ? options.registry : defaultProviderRegistry;
  return registry.run(options);
}
