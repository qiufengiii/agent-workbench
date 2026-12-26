/**
 * Shared Tool Definitions & Full Semantic Validator for the Local MCP Server.
 *
 * Implements `checkedByTheApp`-style validation: inspects every provided and
 * required field in a single pass and returns all errors together with
 * concrete correction suggestions.
 *
 * Pure Node.js 22+ ESM — zero external dependencies.
 */

export const MCP_TOOL_NAMES = Object.freeze([
  "workbench_list_chats",
  "workbench_get_chat",
  "workbench_usage_summary",
  "workbench_quota_status",
  "workbench_inbox_list",
  "workbench_send_message",
  "workbench_locked_use_status",
  "workbench_locked_use_acquire",
  "workbench_locked_use_release",
]);

export const LOCAL_MCP_TOOLS = Object.freeze([
  {
    name: "workbench_list_chats",
    description: "List collaborative workbench chats with optional scope projection and filtering.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        includeArchived: { type: "boolean", description: "Include archived chats (default: true)." },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum number of chats to return." },
        query: { type: "string", description: "Optional substring filter matching chat title or id." },
        scope: { type: "string", enum: ["full", "light", "list"], description: "Payload detail scope." },
        activeChatId: { type: "string", description: "Chat id that retains full body in light scope." },
      },
    },
  },
  {
    name: "workbench_get_chat",
    description: "Fetch metadata, members, usage, and optional messages for a specific chat.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["chatId"],
      properties: {
        chatId: { type: "string", minLength: 1, description: "Target chat identifier." },
        includeMessages: { type: "boolean", description: "Whether to include timeline/messages (default: true)." },
        messageLimit: { type: "integer", minimum: 1, maximum: 500, description: "Maximum trailing messages to return." },
      },
    },
  },
  {
    name: "workbench_usage_summary",
    description: "Query aggregated token/cost usage summary across chats, providers, or models.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        window: { type: "string", enum: ["1h", "24h", "7d", "30d", "all"], description: "Aggregation window." },
        chatId: { type: "string", description: "Optional chat id filter." },
        provider: { type: "string", description: "Optional provider id filter." },
        groupBy: { type: "string", enum: ["provider", "model", "chat", "day"], description: "Grouping dimension." },
      },
    },
  },
  {
    name: "workbench_quota_status",
    description: "Inspect current provider quota utilization and reset windows.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        provider: { type: "string", description: "Optional provider id filter." },
        includeHistory: { type: "boolean", description: "Include recent quota snapshots (default: false)." },
      },
    },
  },
  {
    name: "workbench_inbox_list",
    description: "List pending inbox items requiring attention (questions, approvals, reviews, failures).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum number of items to return." },
        unreadOnly: { type: "boolean", description: "Filter to unread/actionable items only." },
        chatId: { type: "string", description: "Optional chat id filter." },
        types: { type: "array", items: { type: "string" }, description: "Optional item type filter list." },
      },
    },
  },
  {
    name: "workbench_send_message",
    description: "Send a message to a chat using optional requestId idempotency and queue/steer delivery mode.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["chatId", "text"],
      properties: {
        chatId: { type: "string", minLength: 1, description: "Destination chat identifier." },
        text: { type: "string", minLength: 1, maxLength: 64000, description: "Message text to deliver." },
        requestId: { type: "string", minLength: 1, maxLength: 256, description: "Idempotency key for No Blind Retries." },
        delivery: { type: "string", enum: ["queue", "steer"], description: "Delivery mode: queue (default) or steer." },
        targetMemberId: { type: "string", description: "Optional target member id." },
        sender: { type: "string", description: "Optional sender label." },
      },
    },
  },
  {
    name: "workbench_locked_use_status",
    description: "Inspect current Locked Use readiness, lock state, cooldown, and active lease count.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: "workbench_locked_use_acquire",
    description: "Acquire a controlled Agent GUI Locked Use lease for a non-readonly chat member.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["chatId", "memberId"],
      properties: {
        chatId: { type: "string", minLength: 1, maxLength: 256, description: "Collaborative chat identifier." },
        memberId: { type: "string", minLength: 1, maxLength: 256, description: "Chat member identifier." },
        reason: { type: "string", maxLength: 200, description: "Optional short reason for unlocking." },
        ttlMinutes: { type: "integer", minimum: 1, maximum: 240, description: "Optional lease TTL in minutes." },
      },
    },
  },
  {
    name: "workbench_locked_use_release",
    description: "Release the caller member's own Agent GUI Locked Use lease.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["chatId", "memberId"],
      properties: {
        chatId: { type: "string", minLength: 1, maxLength: 256, description: "Collaborative chat identifier." },
        memberId: { type: "string", minLength: 1, maxLength: 256, description: "Chat member identifier." },
        leaseId: { type: "string", maxLength: 128, description: "Optional lease ID (must match caller ownership)." },
        reason: { type: "string", maxLength: 200, description: "Optional release reason." },
      },
    },
  },
]);

export const MCP_TOOL_MAP = new Map(LOCAL_MCP_TOOLS.map((tool) => [tool.name, tool]));
export const MCP_HANDLER_MAP = Object.freeze({
  workbench_list_chats: "listChats",
  workbench_get_chat: "getChat",
  workbench_usage_summary: "getUsageSummary",
  workbench_quota_status: "getQuotaStatus",
  workbench_inbox_list: "listInbox",
  workbench_send_message: "sendMessage",
  workbench_locked_use_status: "getLockedUseStatus",
  workbench_locked_use_acquire: "acquireLockedUse",
  workbench_locked_use_release: "releaseLockedUse",
});

function addErr(errors, field, code, message, suggestion) {
  errors.push({ field, code, message, suggestion });
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkUnknownFields(errors, args, allowedKeys, toolName) {
  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key)) {
      addErr(
        errors,
        key,
        "UNKNOWN_FIELD",
        `Unknown argument "${key}" for tool "${toolName}"`,
        `Remove "${key}". Allowed fields: ${Array.from(allowedKeys).join(", ")}.`,
      );
    }
  }
}

function checkBoolean(errors, args, field, out, defaultValue) {
  if (args[field] === undefined) {
    if (defaultValue !== undefined) out[field] = defaultValue;
    return;
  }
  if (typeof args[field] !== "boolean") {
    addErr(errors, field, "INVALID_TYPE", `"${field}" must be a boolean`, `Pass true or false for "${field}".`);
    return;
  }
  out[field] = args[field];
}

function checkInteger(errors, args, field, { min, max }, out) {
  if (args[field] === undefined) return;
  const val = args[field];
  if (typeof val !== "number" || !Number.isInteger(val)) {
    addErr(errors, field, "INVALID_TYPE", `"${field}" must be an integer`, `Pass an integer between ${min} and ${max}.`);
    return;
  }
  if (val < min || val > max) {
    addErr(errors, field, "OUT_OF_RANGE", `"${field}" must be between ${min} and ${max} (got ${val})`, `Clamp "${field}" to [${min}, ${max}].`);
    return;
  }
  out[field] = val;
}

function checkString(errors, args, field, { required = false, minLength = 0, maxLength = 4096, trim = true, suggestion = "" } = {}, out) {
  if (args[field] === undefined || args[field] === null) {
    if (required) {
      addErr(errors, field, "REQUIRED", `"${field}" is required`, suggestion || `Provide a non-empty string for "${field}".`);
    }
    return;
  }
  if (typeof args[field] !== "string") {
    addErr(errors, field, "INVALID_TYPE", `"${field}" must be a string`, suggestion || `Pass a string value for "${field}".`);
    return;
  }
  const normalized = trim ? args[field].trim() : args[field];
  if (normalized.length < minLength) {
    addErr(
      errors,
      field,
      required ? "REQUIRED" : "INVALID_VALUE",
      `"${field}" must have length >= ${minLength}`,
      suggestion || `Provide a non-empty value for "${field}".`,
    );
    return;
  }
  if (normalized.length > maxLength) {
    addErr(
      errors,
      field,
      "TOO_LONG",
      `"${field}" exceeds max length ${maxLength} (got ${normalized.length})`,
      `Shorten "${field}" to at most ${maxLength} characters.`,
    );
    return;
  }
  out[field] = normalized;
}

function checkEnum(errors, args, field, allowed, out, defaultValue) {
  if (args[field] === undefined) {
    if (defaultValue !== undefined) out[field] = defaultValue;
    return;
  }
  if (typeof args[field] !== "string" || !allowed.includes(args[field])) {
    addErr(
      errors,
      field,
      "INVALID_ENUM",
      `"${field}" must be one of: ${allowed.join(", ")}`,
      `Set "${field}" to one of ${allowed.map((v) => `"${v}"`).join(" | ")}.`,
    );
    return;
  }
  out[field] = args[field];
}

export function validateToolArguments(toolName, rawArgs) {
  const tool = MCP_TOOL_MAP.get(toolName);
  if (!tool) {
    return {
      valid: false,
      checkedByTheApp: true,
      tool: toolName,
      errors: [
        {
          field: "name",
          code: "UNKNOWN_TOOL",
          message: `Unknown MCP tool "${toolName}"`,
          suggestion: `Use one of: ${MCP_TOOL_NAMES.join(", ")}.`,
        },
      ],
    };
  }
  const args = rawArgs === undefined ? {} : rawArgs;
  if (!isPlainObject(args)) {
    return {
      valid: false,
      checkedByTheApp: true,
      tool: toolName,
      errors: [
        {
          field: "arguments",
          code: "INVALID_TYPE",
          message: "Tool arguments must be a JSON object",
          suggestion: "Pass an object matching the tool inputSchema.",
        },
      ],
    };
  }

  const errors = [];
  const normalized = {};
  const allowedKeys = new Set(Object.keys(tool.inputSchema.properties || {}));
  checkUnknownFields(errors, args, allowedKeys, toolName);

  switch (toolName) {
    case "workbench_list_chats":
      checkBoolean(errors, args, "includeArchived", normalized, true);
      checkInteger(errors, args, "limit", { min: 1, max: 200 }, normalized);
      checkString(errors, args, "query", { maxLength: 256 }, normalized);
      checkEnum(errors, args, "scope", ["full", "light", "list"], normalized, "full");
      checkString(errors, args, "activeChatId", { maxLength: 256 }, normalized);
      if (normalized.activeChatId && normalized.scope === "list") {
        addErr(
          errors,
          "activeChatId",
          "CONFLICTING_OPTIONS",
          '"activeChatId" has no effect when scope is "list"',
          'Use scope "light" with "activeChatId", or remove "activeChatId".',
        );
      }
      break;
    case "workbench_get_chat":
      checkString(errors, args, "chatId", {
        required: true,
        minLength: 1,
        maxLength: 256,
        suggestion: "Provide a valid chatId returned by workbench_list_chats.",
      }, normalized);
      checkBoolean(errors, args, "includeMessages", normalized, true);
      checkInteger(errors, args, "messageLimit", { min: 1, max: 500 }, normalized);
      break;
    case "workbench_usage_summary":
      checkEnum(errors, args, "window", ["1h", "24h", "7d", "30d", "all"], normalized, "24h");
      checkString(errors, args, "chatId", { maxLength: 256 }, normalized);
      checkString(errors, args, "provider", { maxLength: 128 }, normalized);
      checkEnum(errors, args, "groupBy", ["provider", "model", "chat", "day"], normalized);
      break;
    case "workbench_quota_status":
      checkString(errors, args, "provider", { maxLength: 128 }, normalized);
      checkBoolean(errors, args, "includeHistory", normalized, false);
      break;
    case "workbench_inbox_list":
      checkInteger(errors, args, "limit", { min: 1, max: 200 }, normalized);
      checkBoolean(errors, args, "unreadOnly", normalized, false);
      checkString(errors, args, "chatId", { maxLength: 256 }, normalized);
      if (args.types !== undefined) {
        if (!Array.isArray(args.types) || args.types.some((item) => typeof item !== "string" || !item.trim())) {
          addErr(
            errors,
            "types",
            "INVALID_TYPE",
            '"types" must be an array of non-empty strings',
            'Pass an array such as ["question", "approval"].',
          );
        } else {
          normalized.types = args.types.map((t) => t.trim());
        }
      }
      break;
    case "workbench_send_message":
      checkString(errors, args, "chatId", {
        required: true,
        minLength: 1,
        maxLength: 256,
        suggestion: "Provide a valid chatId returned by workbench_list_chats.",
      }, normalized);
      checkString(errors, args, "text", {
        required: true,
        minLength: 1,
        maxLength: 64000,
        trim: false,
        suggestion: "Provide non-empty message text (1..64000 chars).",
      }, normalized);
      if (typeof normalized.text === "string" && normalized.text.trim().length === 0) {
        addErr(
          errors,
          "text",
          "INVALID_VALUE",
          '"text" must not be whitespace-only',
          "Provide meaningful message text.",
        );
      }
      checkString(errors, args, "requestId", {
        minLength: 1,
        maxLength: 256,
        suggestion: "Provide a unique requestId (1..256 chars) or omit it.",
      }, normalized);
      checkEnum(errors, args, "delivery", ["queue", "steer"], normalized, "queue");
      checkString(errors, args, "targetMemberId", { maxLength: 256 }, normalized);
      checkString(errors, args, "sender", { maxLength: 128 }, normalized);
      break;
    case "workbench_locked_use_status":
      break;
    case "workbench_locked_use_acquire":
      checkString(errors, args, "chatId", {
        required: true,
        minLength: 1,
        maxLength: 256,
        suggestion: "Provide a valid chatId returned by workbench_list_chats.",
      }, normalized);
      checkString(errors, args, "memberId", {
        required: true,
        minLength: 1,
        maxLength: 256,
        suggestion: "Provide the active memberId for this collaborative chat.",
      }, normalized);
      checkString(errors, args, "reason", { maxLength: 200 }, normalized);
      checkInteger(errors, args, "ttlMinutes", { min: 1, max: 240 }, normalized);
      break;
    case "workbench_locked_use_release":
      checkString(errors, args, "chatId", {
        required: true,
        minLength: 1,
        maxLength: 256,
        suggestion: "Provide a valid chatId returned by workbench_list_chats.",
      }, normalized);
      checkString(errors, args, "memberId", {
        required: true,
        minLength: 1,
        maxLength: 256,
        suggestion: "Provide the active memberId for this collaborative chat.",
      }, normalized);
      checkString(errors, args, "leaseId", { maxLength: 128 }, normalized);
      checkString(errors, args, "reason", { maxLength: 200 }, normalized);
      break;
  }

  if (errors.length > 0) {
    return { valid: false, checkedByTheApp: true, tool: toolName, errors };
  }
  return { valid: true, checkedByTheApp: true, tool: toolName, args: normalized };
}
