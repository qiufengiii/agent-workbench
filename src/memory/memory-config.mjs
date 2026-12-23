export const MEMORY_ACTIVATION_MODES = Object.freeze(["auto_high_confidence", "review_all", "auto_all"]);

export const DEFAULT_MEMORY_CONFIG = Object.freeze({
  enabled: true,
  storageDir: "state/memories",
  activationMode: "auto_high_confidence",
  autoApproveConfidence: 0.85,
  minCandidateConfidence: 0.65,
  distillModel: "gemini-2.5-flash",
  distillTimeout: "60s",
  distillProcessTimeoutMs: 75000,
  autoDistillOnArchive: true,
  autoDistillOnMrMerged: true,
  autoDistillOnBatchDone: false,
  autoDistillOnIdleMinutes: 0,
  minDeltaMessages: 8,
  maxInjectedMemories: 4,
  maxInjectedWorkflowIndex: 8,
  maxInjectedChars: 2400,
  minRelevanceScore: 0.55,
  enableIncrementalRecall: true,
  incrementalMaxMemories: 2,
  incrementalMaxChars: 900,
  incrementalMinRelevanceScore: 0.65,
  injectIntoAutoReply: false,
  autoReplyMaxChars: 1000,
});

export function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function clampInt(value, fallback, min, max) {
  return Math.floor(clampNumber(value, fallback, min, max));
}

export function normalizeMemoryConfig(raw = {}) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const activationMode = MEMORY_ACTIVATION_MODES.includes(String(src.activationMode || "").trim())
    ? String(src.activationMode).trim()
    : DEFAULT_MEMORY_CONFIG.activationMode;

  const autoApproveConfidence = clampNumber(
    src.autoApproveConfidence,
    DEFAULT_MEMORY_CONFIG.autoApproveConfidence,
    0.5,
    1.0,
  );
  const minCandidateConfidence = clampNumber(
    src.minCandidateConfidence,
    DEFAULT_MEMORY_CONFIG.minCandidateConfidence,
    0.3,
    autoApproveConfidence,
  );

  return {
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : DEFAULT_MEMORY_CONFIG.enabled,
    storageDir: String(src.storageDir || DEFAULT_MEMORY_CONFIG.storageDir).trim() || DEFAULT_MEMORY_CONFIG.storageDir,
    activationMode,
    autoApproveConfidence,
    minCandidateConfidence,
    distillModel: String(src.distillModel ?? DEFAULT_MEMORY_CONFIG.distillModel).trim(),
    distillTimeout: String(src.distillTimeout || DEFAULT_MEMORY_CONFIG.distillTimeout).trim() || "60s",
    distillProcessTimeoutMs: clampInt(
      src.distillProcessTimeoutMs,
      DEFAULT_MEMORY_CONFIG.distillProcessTimeoutMs,
      15000,
      300000,
    ),
    autoDistillOnArchive:
      src.autoDistillOnArchive !== undefined
        ? Boolean(src.autoDistillOnArchive)
        : DEFAULT_MEMORY_CONFIG.autoDistillOnArchive,
    autoDistillOnMrMerged:
      src.autoDistillOnMrMerged !== undefined
        ? Boolean(src.autoDistillOnMrMerged)
        : DEFAULT_MEMORY_CONFIG.autoDistillOnMrMerged,
    autoDistillOnBatchDone:
      src.autoDistillOnBatchDone !== undefined
        ? Boolean(src.autoDistillOnBatchDone)
        : DEFAULT_MEMORY_CONFIG.autoDistillOnBatchDone,
    autoDistillOnIdleMinutes: clampInt(
      src.autoDistillOnIdleMinutes,
      DEFAULT_MEMORY_CONFIG.autoDistillOnIdleMinutes,
      0,
      1440,
    ),
    minDeltaMessages: clampInt(src.minDeltaMessages, DEFAULT_MEMORY_CONFIG.minDeltaMessages, 2, 50),
    maxInjectedMemories: clampInt(src.maxInjectedMemories, DEFAULT_MEMORY_CONFIG.maxInjectedMemories, 1, 15),
    maxInjectedWorkflowIndex: clampInt(
      src.maxInjectedWorkflowIndex,
      DEFAULT_MEMORY_CONFIG.maxInjectedWorkflowIndex,
      0,
      20,
    ),
    maxInjectedChars: clampInt(src.maxInjectedChars, DEFAULT_MEMORY_CONFIG.maxInjectedChars, 400, 12000),
    minRelevanceScore: clampNumber(src.minRelevanceScore, DEFAULT_MEMORY_CONFIG.minRelevanceScore, 0, 3.0),
    enableIncrementalRecall:
      src.enableIncrementalRecall !== undefined
        ? Boolean(src.enableIncrementalRecall)
        : DEFAULT_MEMORY_CONFIG.enableIncrementalRecall,
    incrementalMaxMemories: clampInt(
      src.incrementalMaxMemories,
      DEFAULT_MEMORY_CONFIG.incrementalMaxMemories,
      1,
      8,
    ),
    incrementalMaxChars: clampInt(
      src.incrementalMaxChars,
      DEFAULT_MEMORY_CONFIG.incrementalMaxChars,
      300,
      4000,
    ),
    incrementalMinRelevanceScore: clampNumber(
      src.incrementalMinRelevanceScore,
      DEFAULT_MEMORY_CONFIG.incrementalMinRelevanceScore,
      0,
      3.0,
    ),
    injectIntoAutoReply:
      src.injectIntoAutoReply !== undefined
        ? Boolean(src.injectIntoAutoReply)
        : DEFAULT_MEMORY_CONFIG.injectIntoAutoReply,
    autoReplyMaxChars: clampInt(src.autoReplyMaxChars, DEFAULT_MEMORY_CONFIG.autoReplyMaxChars, 300, 4000),
  };
}

// Secret / credential sanitization patterns
export const SECRET_PATTERNS = [
  {
    name: "private_key_block",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
  {
    name: "bearer_token",
    regex: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}\b/gi,
    replacement: "$1[REDACTED_TOKEN]",
  },
  {
    name: "jwt_token",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: "[REDACTED_JWT]",
  },
  {
    name: "provider_secret_key",
    regex: /\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{30,})\b/g,
    replacement: "[REDACTED_API_KEY]",
  },
  {
    name: "kv_secret_assignment",
    regex: /(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|cookie|set-cookie|authorization)\b\s*[:=]\s*["']?)([^\s"',;\n]{10,})(["']?)/gi,
    replacement: "$1[REDACTED]$3",
  },
];

export function sanitizeMemoryText(input) {
  let text = String(input ?? "");
  let redactedCount = 0;
  const matchedPatterns = [];

  for (const rule of SECRET_PATTERNS) {
    rule.regex.lastIndex = 0;
    let hit = false;
    text = text.replace(rule.regex, (...args) => {
      hit = true;
      redactedCount++;
      if (typeof rule.replacement === "function") {
        return rule.replacement(...args);
      }
      // Manual capture substitution for $1, $3
      return rule.replacement.replace(/\$(\d+)/g, (_, idx) => args[Number(idx)] ?? "");
    });
    if (hit) matchedPatterns.push(rule.name);
  }

  return { text, redactedCount, matchedPatterns };
}
