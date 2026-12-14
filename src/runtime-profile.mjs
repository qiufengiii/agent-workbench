import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const CODE_ROOT_DIR = path.resolve(__dirname, "..");

export const RELEASE_ADMIN_PORT = 18765;
export const DEV_ADMIN_PORT = 18766;
export const DEFAULT_DEV_DATA_SUBDIR = ".dev-runtime";

export const WORKBENCH_ENV = "WORKBENCH_ENV";
export const WORKBENCH_BRIDGE_ENV = "WORKBENCH_BRIDGE_ENV";
export const WORKBENCH_ADMIN_PORT = "WORKBENCH_ADMIN_PORT";
export const WORKBENCH_DATA_DIR = "WORKBENCH_DATA_DIR";
export const WORKBENCH_BRIDGE_DATA_DIR = "WORKBENCH_BRIDGE_DATA_DIR";
export const WORKBENCH_CODE_DIR = "WORKBENCH_CODE_DIR";
export const WORKBENCH_BRIDGE_CODE_DIR = "WORKBENCH_BRIDGE_CODE_DIR";
export const WORKBENCH_CONFIG = "WORKBENCH_CONFIG";
export const WORKBENCH_BRIDGE_CONFIG = "WORKBENCH_BRIDGE_CONFIG";
export const WORKBENCH_AUTOSTART_BRIDGE = "WORKBENCH_AUTOSTART_BRIDGE";
export const WORKBENCH_DISABLE_LOCAL_PLUGINS = "WORKBENCH_DISABLE_LOCAL_PLUGINS";
export const WORKBENCH_PLUGINS_DIRS = "WORKBENCH_PLUGINS_DIRS";

export const RUNTIME_ENV_KEYS = Object.freeze({
  ENV: WORKBENCH_ENV,
  BRIDGE_ENV: WORKBENCH_BRIDGE_ENV,
  ADMIN_PORT: WORKBENCH_ADMIN_PORT,
  DATA_DIR: WORKBENCH_DATA_DIR,
  BRIDGE_DATA_DIR: WORKBENCH_BRIDGE_DATA_DIR,
  CODE_DIR: WORKBENCH_CODE_DIR,
  BRIDGE_CODE_DIR: WORKBENCH_BRIDGE_CODE_DIR,
  CONFIG: WORKBENCH_CONFIG,
  BRIDGE_CONFIG: WORKBENCH_BRIDGE_CONFIG,
  AUTOSTART_BRIDGE: WORKBENCH_AUTOSTART_BRIDGE,
  DISABLE_LOCAL_PLUGINS: WORKBENCH_DISABLE_LOCAL_PLUGINS,
  PLUGINS_DIRS: WORKBENCH_PLUGINS_DIRS,
});

export const RELEASE_BRIDGE_BINDING = "__workbenchBridgeEmit";
export const RELEASE_BRIDGE_DISP_KEY = "__workbenchBridgeDisp";
export const RELEASE_BRIDGE_CONSOLE_PREFIX = "__WORKBENCH_BRIDGE_MSG__";

export const DEV_BRIDGE_BINDING = "__workbenchBridgeEmit_dev";
export const DEV_BRIDGE_DISP_KEY = "__workbenchBridgeDisp_dev";
export const DEV_BRIDGE_CONSOLE_PREFIX = "__WORKBENCH_BRIDGE_MSG_DEV__";

// Neutral aliases preserved for modules still reading the legacy constant names during migration.
export const RELEASE_CDP_BINDING = RELEASE_BRIDGE_BINDING;
export const RELEASE_CDP_DISP_KEY = RELEASE_BRIDGE_DISP_KEY;
export const RELEASE_CDP_CONSOLE_PREFIX = RELEASE_BRIDGE_CONSOLE_PREFIX;

export const DEV_CDP_BINDING = DEV_BRIDGE_BINDING;
export const DEV_CDP_DISP_KEY = DEV_BRIDGE_DISP_KEY;
export const DEV_CDP_CONSOLE_PREFIX = DEV_BRIDGE_CONSOLE_PREFIX;

export const RUNTIME_BRIDGE_ENV_SUFFIX_RE =
  /_(BRIDGE_ENV|ADMIN_PORT|BRIDGE_DATA_DIR|BRIDGE_CODE_DIR|BRIDGE_URL|CHAT_ID|PREVIEW_DOMAIN|BROWSER_CTL|RUNTIME_MODE)$/i;

const EXTRA_BRIDGE_ENV_SUFFIX_RE =
  /_(BRIDGE_CONFIG|AUTOSTART_BRIDGE|ADMIN_HOST|ADMIN_URL|TUNNEL_PORT|REMOTE_PASSWORD|MEMBER_ID|CDP_SOCK|CDP_PORT)$/i;

const NEUTRAL_WORKBENCH_RUNTIME_ENV_KEYS = new Set([
  WORKBENCH_ENV,
  WORKBENCH_BRIDGE_ENV,
  WORKBENCH_ADMIN_PORT,
  WORKBENCH_DATA_DIR,
  WORKBENCH_BRIDGE_DATA_DIR,
  WORKBENCH_CODE_DIR,
  WORKBENCH_BRIDGE_CODE_DIR,
  WORKBENCH_CONFIG,
  WORKBENCH_BRIDGE_CONFIG,
  "WORKBENCH_CONFIG_PATH",
  WORKBENCH_AUTOSTART_BRIDGE,
  "WORKBENCH_ADMIN_HOST",
  "WORKBENCH_ADMIN_URL",
  "WORKBENCH_BRIDGE_URL",
  "WORKBENCH_CHAT_ID",
  "WORKBENCH_MEMBER_ID",
  "WORKBENCH_PREVIEW_DOMAIN",
  "WORKBENCH_BROWSER_CTL",
  "WORKBENCH_RUNTIME_MODE",
  "WORKBENCH_TUNNEL_PORT",
  "WORKBENCH_REMOTE_PASSWORD",
]);

const DEV_SANITIZE_CORE_PRESERVE_ENABLED_KEYS = new Set([
  "humanMessageGuard",
  "topicFilter",
  "memory",
  "agent",
  "collab",
  "conversationRouting",
  "reply",
  "cdp",
  "account",
  "preview",
  "plugins",
]);

/**
 * Strip inherited runtime bridge/session environment variables so spawned apps
 * or isolated dev processes never accidentally cross-wire into another running instance.
 */
export function stripRuntimeBridgeEnv(env = process.env, { stripBundleId = false, extraKeys = [] } = {}) {
  const source = env && typeof env === "object" ? env : process.env;
  const extraSet = new Set(Array.isArray(extraKeys) ? extraKeys.map((k) => String(k || "")) : []);
  const clean = {};

  for (const [key, val] of Object.entries(source)) {
    if (RUNTIME_BRIDGE_ENV_SUFFIX_RE.test(key)) continue;
    if (EXTRA_BRIDGE_ENV_SUFFIX_RE.test(key)) continue;
    if (NEUTRAL_WORKBENCH_RUNTIME_ENV_KEYS.has(key)) continue;
    if (extraSet.has(key)) continue;
    if (stripBundleId && key === "__CFBundleIdentifier") continue;
    clean[key] = val;
  }

  return clean;
}

function readEnvValue(env, primaryKeys = [], fallbackSuffixRe = null) {
  if (!env || typeof env !== "object") return undefined;
  for (const key of primaryKeys) {
    const val = env[key];
    if (val !== undefined && val !== null && String(val).trim() !== "") {
      return val;
    }
  }
  if (fallbackSuffixRe) {
    const keys = Object.keys(env).sort();
    for (const key of keys) {
      if (!fallbackSuffixRe.test(key)) continue;
      const val = env[key];
      if (val !== undefined && val !== null && String(val).trim() !== "") {
        return val;
      }
    }
  }
  return undefined;
}

export function normalizeMode(raw) {
  const value = String(raw || "").trim().toLowerCase();
  if (value === "dev" || value === "development") return "dev";
  if (value === "release" || value === "prod" || value === "production" || value === "build") return "release";
  return "";
}

function parseBooleanEnv(raw) {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const v = String(raw).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  return undefined;
}

export function readBuildMeta(codeDir = CODE_ROOT_DIR) {
  const metaPath = path.join(codeDir, "build-meta.json");
  if (!fs.existsSync(metaPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function readPackageVersion(codeDir = CODE_ROOT_DIR) {
  const pkgPath = path.join(codeDir, "package.json");
  if (!fs.existsSync(pkgPath)) return "0.0.0";
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    return String(parsed?.version || "0.0.0");
  } catch {
    return "0.0.0";
  }
}

/**
 * Resolve runtime profile separating immutable/live code directory (`codeDir`)
 * from runtime data directory (`dataDir`: config.json + state/).
 *
 * Isolation guarantees:
 * - Release: port 18765, production dataDir, autoStartBridge=true, release bridge keys.
 * - Dev:     port 18766, isolated `.dev-runtime/` dataDir, autoStartBridge=false,
 *            isolated dev bridge binding/disp keys so dev never interferes with release.
 */
export function resolveRuntimeProfile(options = {}) {
  const env = options.env || process.env;
  const envCodeDir = readEnvValue(env, [WORKBENCH_CODE_DIR, WORKBENCH_BRIDGE_CODE_DIR], /_BRIDGE_CODE_DIR$/i);
  const codeDir = path.resolve(options.codeDir || envCodeDir || CODE_ROOT_DIR);
  const buildMeta = readBuildMeta(codeDir);
  const version = String(buildMeta?.version || readPackageVersion(codeDir));

  const envModeRaw = readEnvValue(
    env,
    [WORKBENCH_ENV, WORKBENCH_BRIDGE_ENV, "WORKBENCH_RUNTIME_MODE"],
    /_(BRIDGE_ENV|RUNTIME_MODE)$/i,
  );
  const mode =
    normalizeMode(options.mode) ||
    (options.dev ? "dev" : "") ||
    normalizeMode(envModeRaw) ||
    normalizeMode(buildMeta?.mode) ||
    "release";

  const isDev = mode === "dev";

  const defaultDataDir = isDev
    ? path.join(codeDir, DEFAULT_DEV_DATA_SUBDIR)
    : path.resolve(buildMeta?.defaultDataDir || codeDir);

  const envDataDir = readEnvValue(env, [WORKBENCH_DATA_DIR, WORKBENCH_BRIDGE_DATA_DIR], /_BRIDGE_DATA_DIR$/i);
  const explicitDataDir = options.dataDir || envDataDir || options.rootDir || "";
  const dataDir = path.resolve(explicitDataDir || defaultDataDir);

  const envConfigPath = readEnvValue(
    env,
    [WORKBENCH_CONFIG, "WORKBENCH_CONFIG_PATH", WORKBENCH_BRIDGE_CONFIG],
    /_BRIDGE_CONFIG$/i,
  );
  const explicitConfigPath = options.configPath || envConfigPath || "";
  const configPath = path.resolve(explicitConfigPath || path.join(dataDir, "config.json"));

  const envPortRaw = readEnvValue(env, [WORKBENCH_ADMIN_PORT], /_ADMIN_PORT$/i);
  const envPort = envPortRaw !== undefined ? Number(envPortRaw) : undefined;
  const defaultPort = isDev ? DEV_ADMIN_PORT : RELEASE_ADMIN_PORT;
  const port =
    options.port !== undefined && options.port !== null && options.port !== ""
      ? Number(options.port)
      : Number.isFinite(envPort) && envPort > 0
        ? envPort
        : defaultPort;

  const envAutoStartRaw = readEnvValue(env, [WORKBENCH_AUTOSTART_BRIDGE], /_AUTOSTART_BRIDGE$/i);
  const envAutoStart = parseBooleanEnv(envAutoStartRaw);
  const autoStartBridge =
    options.autoStartBridge !== undefined
      ? Boolean(options.autoStartBridge)
      : envAutoStart !== undefined
        ? envAutoStart
        : !isDev;

  const autoStartMrPolling =
    options.autoStartMrPolling !== undefined ? Boolean(options.autoStartMrPolling) : !isDev;

  const envDisableLocalPlugins = parseBooleanEnv(env?.[WORKBENCH_DISABLE_LOCAL_PLUGINS]);
  const disableLocalPlugins =
    options.disableLocalPlugins !== undefined
      ? Boolean(options.disableLocalPlugins)
      : envDisableLocalPlugins === true;

  const bridgeChannel = isDev
    ? {
        bindingName: DEV_BRIDGE_BINDING,
        dispKey: DEV_BRIDGE_DISP_KEY,
        consolePrefix: DEV_BRIDGE_CONSOLE_PREFIX,
      }
    : {
        bindingName: RELEASE_BRIDGE_BINDING,
        dispKey: RELEASE_BRIDGE_DISP_KEY,
        consolePrefix: RELEASE_BRIDGE_CONSOLE_PREFIX,
      };

  return {
    mode,
    isDev,
    label: isDev ? "开发版" : "构建版",
    codeDir,
    dataDir,
    stateDir: path.join(dataDir, "state"),
    configPath,
    port,
    autoStartBridge,
    autoStartMrPolling,
    disableLocalPlugins,
    bridgeChannel,
    cdp: { ...bridgeChannel },
    bundled: Boolean(buildMeta?.bundled),
    version,
    buildTime: String(buildMeta?.buildTime || ""),
    sourceDir: String(buildMeta?.sourceDir || codeDir),
  };
}

/**
 * Produce a safe dev config snapshot so developing locally never sends external
 * channel replies, triggers live code review actions, or steals production state paths.
 */
export function sanitizeConfigForDev(sourceCfg = {}) {
  const base = sourceCfg && typeof sourceCfg === "object" ? JSON.parse(JSON.stringify(sourceCfg)) : {};

  // Automatically disable any external channel/plugin integration blocks that expose a boolean `enabled` flag.
  for (const [key, value] of Object.entries(base)) {
    if (DEV_SANITIZE_CORE_PRESERVE_ENABLED_KEYS.has(key)) continue;
    if (value && typeof value === "object" && !Array.isArray(value) && typeof value.enabled === "boolean") {
      base[key] = { ...value, enabled: false };
    }
  }

  return {
    ...base,
    allowedSessions: [],
    allowAllSessions: false,
    allowSelfChat: false,
    dryRun: true,
    startPaused: true,
    verbose: true,
    dumpRawPath: "",
    stateFile: "state/sessions.json",
    auditLogPath: "state/audit.jsonl",
    pinnedGroupTriage: {
      ...(base.pinnedGroupTriage || {}),
      enabled: false,
      includeDm: false,
    },
    botMessageTriage: {
      ...(base.botMessageTriage || {}),
      enabled: false,
      notifyMacOs: false,
    },
    agent: {
      ...(base.agent || {}),
      enableStandby: false,
    },
    mrReview: {
      ...(base.mrReview || {}),
      enabled: false,
      autoAttachFromDispatcher: false,
      autoRequestInitialReview: false,
      defaultAutoMerge: false,
      notifySelfDm: false,
      notifyMacOs: false,
    },
    collab: {
      ...(base.collab || {}),
      statePath: "state/chats.json",
    },
    memory: {
      ...(base.memory || {}),
      storageDir: "state/memories",
      autoDistillOnArchive: false,
      autoDistillOnMrMerged: false,
      autoDistillOnBatchDone: false,
      autoDistillOnIdleMinutes: 0,
      injectIntoAutoReply: false,
    },
    remoteAccess: {
      ...(base.remoteAccess || {}),
      enabled: false,
      tunnelPort: 0,
      tls: {
        ...(base.remoteAccess?.tls || {}),
        enabled: false,
      },
    },
  };
}

/**
 * Load config from disk; in dev mode, bootstrap an isolated safe config on first run
 * without ever modifying the production config.json.
 */
export function loadOrBootstrapConfig({ configPath, codeDir = CODE_ROOT_DIR, mode = "release" } = {}) {
  if (fs.existsSync(configPath)) {
    return JSON.parse(fs.readFileSync(configPath, "utf8"));
  }

  const prodConfigPath = path.join(codeDir, "config.json");
  const examplePath = path.join(codeDir, "config.example.json");

  let seed = {};
  if (mode === "dev") {
    if (fs.existsSync(prodConfigPath) && path.resolve(prodConfigPath) !== path.resolve(configPath)) {
      try {
        seed = JSON.parse(fs.readFileSync(prodConfigPath, "utf8"));
      } catch {
        seed = {};
      }
    } else if (fs.existsSync(examplePath)) {
      seed = JSON.parse(fs.readFileSync(examplePath, "utf8"));
    }
    seed = sanitizeConfigForDev(seed);
  } else if (fs.existsSync(examplePath)) {
    seed = JSON.parse(fs.readFileSync(examplePath, "utf8"));
  }

  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(seed, null, 2) + "\n", "utf8");
  return seed;
}
