/**
 * Declarative provider capability registry for Agent Workbench runtimes.
 * Verified against src/provider-adapter.mjs, src/agy-pool.mjs,
 * src/runtime/claude-stream-session.mjs, and src/runtime/codex-stream-session.mjs.
 * Zero external dependencies.
 */
function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

export const PROVIDER_IDS = Object.freeze(["agy", "claude", "codex"]);

export const PROVIDER_CAPABILITIES = deepFreeze({
  agy: {
    id: "agy",
    name: "Antigravity (agy)",
    binary: "agy",
    versionArgs: ["--version"],
    defaultModel: "gemini-2.5-pro",
    transport: {
      streaming: true,
      persistentPool: true,
      warmPool: true,
      primaryProtocol: "stream-json",
      fallbackProtocol: null,
      supportsResume: true,
      resumeFlag: "--resume",
      supportsPartialDeltas: true,
      deltaMechanism: "step_update_and_transcript_merge",
      supportsNativeAskQuestion: true,
      supportsPlanSteps: true,
      supportsAddDir: true,
      supportsAcpTransport: true,
    },
    effort: {
      supported: true,
      mode: "flag_or_suffix",
      flag: "--effort",
      supportedLevels: ["none", "low", "medium", "high", "xhigh", "max"],
      note: "Supports --effort flag or model-ID suffix (-(low|medium|high|xhigh|max)).",
    },
    permissionModes: {
      supported: ["readonly", "safe_auto", "full_auto"],
      cliMapping: {
        readonly: ["--mode", "plan"],
        safe_auto: ["--mode", "accept-edits"],
        full_auto: ["--dangerously-skip-permissions"],
      },
    },
    usage: {
      supported: true,
      source: "stream_and_transcript",
      hasCacheTokens: true,
      hasThinkingTokens: true,
      hasContextWindowEstimate: true,
      cacheAccounting: "additive",
      note: "Merges NDJSON step_update/result usage with incremental brain transcript.jsonl.",
    },
    quota: {
      strategy: "cli_usage_command",
      supportsCliCommand: true,
      cliCommand: ["agy", "usage", "--json"],
      supportsRemoteFetch: false,
      supportsLocalLedger: true,
      complianceNote: "Uses official `agy usage --json` CLI and local ledger; never reads private cookies or undocumented APIs.",
    },
    concurrency: {
      isolationModel: "shared_server_by_default",
      requiresConversationLease: true,
      supportsNoServer: true,
      noServerFlag: "--no-server",
      supportsIsolatedDataDir: true,
      isolatedDataDirFlag: "acp --app-data-dir <dir> --process-per-session",
      dirtyEnvKeysStripped: [],
      dirtyEnvPrefixesStripped: [],
      preservedEnvKeys: [],
      riskNote: "Default stream-json attaches to a shared local server; guard concurrent --resume with ConversationLeaseGuard and prefer --no-server or ACP isolation.",
    },
  },
  claude: {
    id: "claude",
    name: "Claude Code",
    binary: "claude",
    versionArgs: ["--version"],
    defaultModel: "sonnet",
    transport: {
      streaming: true,
      persistentPool: true,
      warmPool: true,
      primaryProtocol: "stream-json",
      fallbackProtocol: "oneshot-print",
      supportsResume: true,
      resumeFlag: "--resume",
      supportsPartialDeltas: true,
      deltaMechanism: "include_partial_messages_sse",
      supportsNativeAskQuestion: true,
      supportsPlanSteps: true,
      supportsAddDir: true,
      supportsAcpTransport: false,
    },
    effort: {
      supported: true,
      mode: "flag",
      flag: "--effort",
      supportedLevels: ["low", "medium", "high", "max"],
      note: "Passes --effort <level> for supported non-'none' values.",
    },
    permissionModes: {
      supported: ["readonly", "safe_auto", "full_auto"],
      cliMapping: {
        readonly: ["--permission-mode", "plan"],
        safe_auto: ["--permission-mode", "acceptEdits"],
        full_auto: ["--permission-mode", "bypassPermissions"],
      },
    },
    usage: {
      supported: true,
      source: "stream_json",
      hasCacheTokens: true,
      hasThinkingTokens: true,
      hasContextWindowEstimate: true,
      cacheAccounting: "additive",
      note: "Extracts usage from message_start, message_delta, assistant.usage, and result.usage events.",
    },
    quota: {
      strategy: "local_ledger_only",
      supportsCliCommand: false,
      cliCommand: null,
      supportsRemoteFetch: false,
      supportsLocalLedger: true,
      complianceNote: "No official headless JSON quota subcommand assumed; tracks local ledger only without scraping private sessions.",
    },
    concurrency: {
      isolationModel: "process_per_session",
      requiresConversationLease: true,
      supportsNoServer: false,
      noServerFlag: null,
      supportsIsolatedDataDir: false,
      isolatedDataDirFlag: null,
      dirtyEnvKeysStripped: ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"],
      dirtyEnvPrefixesStripped: [],
      preservedEnvKeys: [],
      riskNote: "Runs one child process per session with nested Claude env vars stripped; serialize same-session --resume via ConversationLeaseGuard.",
    },
  },
  codex: {
    id: "codex",
    name: "Codex CLI",
    binary: "codex",
    versionArgs: ["--version"],
    defaultModel: "gpt-5",
    transport: {
      streaming: true,
      persistentPool: true,
      warmPool: true,
      primaryProtocol: "app-server-jsonrpc",
      fallbackProtocol: "exec-json",
      supportsResume: true,
      resumeFlag: "exec resume / thread/resume",
      supportsPartialDeltas: true,
      deltaMechanism: "app_server_token_delta_or_exec_prefix_diff",
      supportsNativeAskQuestion: false,
      supportsPlanSteps: false,
      supportsAddDir: false,
      supportsAcpTransport: false,
    },
    effort: {
      supported: true,
      mode: "config_flag",
      flag: "-c model_reasoning_effort=<level>",
      supportedLevels: ["low", "medium", "high", "xhigh"],
      note: "Resolved dynamically per model from local config.toml / models_cache.json; presets cover low..xhigh.",
    },
    permissionModes: {
      supported: ["readonly", "safe_auto", "full_auto"],
      cliMapping: {
        readonly: ["--sandbox", "read-only"],
        safe_auto: ["--sandbox", "workspace-write"],
        full_auto: ["--dangerously-bypass-approvals-and-sandbox"],
      },
    },
    usage: {
      supported: true,
      source: "app_server_or_exec_json",
      hasCacheTokens: true,
      hasThinkingTokens: true,
      hasContextWindowEstimate: true,
      cacheAccounting: "subset_or_additive",
      note: "Uses app-server notifications or exec JSONL usage plus rollout context window metadata when present.",
    },
    quota: {
      strategy: "local_ledger_only",
      supportsCliCommand: false,
      cliCommand: null,
      supportsRemoteFetch: false,
      supportsLocalLedger: true,
      complianceNote: "No official headless JSON quota subcommand assumed; tracks local spend without scraping private OAuth/web tokens.",
    },
    concurrency: {
      isolationModel: "app_server_multiplex_or_exec",
      requiresConversationLease: true,
      supportsNoServer: false,
      noServerFlag: null,
      supportsIsolatedDataDir: true,
      isolatedDataDirFlag: "CODEX_HOME=<dir>",
      dirtyEnvKeysStripped: [
        "CODEX_SESSION_ID", "CODEX_THREAD_ID", "CODEX_TOOL_CALL_ID", "CODEX_APP_TOOLS_PIPE_PATH",
        "CODEX_MCP_PARENT_BINDING", "CODEX_MCP_PARENT_PID", "CODEX_SANDBOX_NETWORK_DISABLED",
        "CODEX_SANDBOX", "CODEX_SHELL", "CODEX_CI", "CODEX_VERSION", "CODEX_APP_RUNTIME_CLI_PATH",
        "CODEX_TASK_WORKSPACE_VERIFYING_IDENTITY", "CODEX_TECTONIC_PATH", "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
        "CODEX_MANAGED_BY_NPM", "CODEX_MANAGED_BY_BUN", "BROWSER_USE_ACCESS_PIPE_PATH",
      ],
      dirtyEnvPrefixesStripped: ["CODEX_APP_", "CODEX_MCP_", "CODEX_SANDBOX_", "CODEX_TASK_", "CODEX_SESSION_", "CODEX_THREAD_", "CODEX_TOOL_"],
      preservedEnvKeys: ["CODEX_HOME"],
      riskNote: "Strips inherited Codex session/sandbox env vars while preserving CODEX_HOME; falls back from app-server to exec JSONL.",
    },
  },
});

const CAPABILITY_ALIASES = Object.freeze({
  streaming: "transport.streaming",
  persistentPool: "transport.persistentPool",
  warmPool: "transport.warmPool",
  resume: "transport.supportsResume",
  partialDeltas: "transport.supportsPartialDeltas",
  nativeAskQuestion: "transport.supportsNativeAskQuestion",
  planSteps: "transport.supportsPlanSteps",
  addDir: "transport.supportsAddDir",
  acp: "transport.supportsAcpTransport",
  effort: "effort.supported",
  usage: "usage.supported",
  cacheTokens: "usage.hasCacheTokens",
  thinkingTokens: "usage.hasThinkingTokens",
  contextWindowEstimate: "usage.hasContextWindowEstimate",
  quotaCli: "quota.supportsCliCommand",
  quotaRemote: "quota.supportsRemoteFetch",
  localLedger: "quota.supportsLocalLedger",
  noServer: "concurrency.supportsNoServer",
  isolatedDataDir: "concurrency.supportsIsolatedDataDir",
  conversationLease: "concurrency.requiresConversationLease",
});

const DEFAULT_MATRIX_CAPABILITIES = Object.freeze([
  { key: "streaming", label: "流式输出" },
  { key: "warmPool", label: "持久预热池" },
  { key: "resume", label: "会话续跑" },
  { key: "partialDeltas", label: "增量 Token 流" },
  { key: "effort", label: "推理强度" },
  { key: "nativeAskQuestion", label: "原生追问工具" },
  { key: "planSteps", label: "计划步骤解析" },
  { key: "usage", label: "用量提取" },
  { key: "quotaCli", label: "CLI 配额查询" },
  { key: "noServer", label: "--no-server 隔离" },
  { key: "isolatedDataDir", label: "独立数据目录" },
]);

function readByPath(obj, dotPath) {
  let cur = obj;
  for (const part of String(dotPath || "").split(".").filter(Boolean)) {
    if (!cur || typeof cur !== "object" || !(part in cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

export function getProviderCapability(providerId) {
  const key = String(providerId || "").trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(PROVIDER_CAPABILITIES, key) ? PROVIDER_CAPABILITIES[key] : null;
}

export function listProviderCapabilities() {
  return PROVIDER_IDS.map((id) => PROVIDER_CAPABILITIES[id]);
}

export function supportsCapability(providerId, capabilityKey) {
  const cap = getProviderCapability(providerId);
  const rawKey = String(capabilityKey || "").trim();
  if (!cap || !rawKey) return false;
  if (rawKey.startsWith("permissionMode:")) return cap.permissionModes.supported.includes(rawKey.slice(15).trim().toLowerCase());
  if (rawKey.startsWith("effortLevel:")) return cap.effort.supportedLevels.includes(rawKey.slice(12).trim().toLowerCase());
  const val = readByPath(cap, CAPABILITY_ALIASES[rawKey] || rawKey);
  return typeof val === "boolean" ? val : Array.isArray(val) ? val.length > 0 : Boolean(val);
}

export function buildCapabilityMatrix({ providerIds = PROVIDER_IDS, capabilities = DEFAULT_MATRIX_CAPABILITIES } = {}) {
  const providers = providerIds.map((id) => getProviderCapability(id)).filter(Boolean);
  const rows = capabilities.map((item) => {
    const key = typeof item === "string" ? item : item.key;
    const label = typeof item === "string" ? item : item.label || item.key;
    const values = Object.fromEntries(providers.map((p) => [p.id, supportsCapability(p.id, key)]));
    return { key, label, values };
  });
  return {
    providers: providers.map((p) => ({
      id: p.id, name: p.name, binary: p.binary,
      primaryProtocol: p.transport.primaryProtocol, fallbackProtocol: p.transport.fallbackProtocol,
      quotaStrategy: p.quota.strategy, isolationModel: p.concurrency.isolationModel,
      complianceNote: p.quota.complianceNote,
    })),
    rows,
  };
}
