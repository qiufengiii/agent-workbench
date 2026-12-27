import { NEXT_STEPS_ACTION_TYPES } from "../next-steps.mjs";

export const UNKNOWN_GROUP_ACTION_CODE = "UNKNOWN_GROUP_ACTION";

// Keep strictly aligned with every `case` in CollabChatManager._executeGroupAction plus NEXT_STEPS_ACTION_TYPES.
export const CORE_GROUP_ACTION_TYPES = Object.freeze(new Set([
  "allocate_roles", "create_automation", "dismiss_role", "update_role", "invite_role",
  "handoff", "abort_member", "mr_control", "mr_merged", "send_external_reply",
  "update_chat", "register_resource", "start_preview_server", "bind_preview_port",
  "prepare_mr_worktree", "browser_open", "browser_watch", "browser_watch_cancel",
  "lookup_chat", "search_memory", "read_memory", "save_memory", "flag_memory",
  "ask_user_question", "askUserQuestion", "ask_question",
  ...NEXT_STEPS_ACTION_TYPES,
]));

const MODERATOR_ONLY_ACTIONS = new Set(["allocate_roles", "dismiss_role", "update_role", "abort_member", "update_chat"]);

const ACTION_GUIDE_SNIPPETS = Object.freeze({
  allocate_roles: '{"type":"allocate_roles","planTitle":"...","workers":[{"role":"dev","label":"研发·模块","ownedPaths":["..."],"task":"...","reuseIdle":true}]}',
  handoff: '{"type":"handoff","target":"精确角色标签","message":"...","interrupt":false}',
  invite_role: '{"type":"invite_role","role":"dev|qa|mr_review|custom","label":"...","specialty":"...","ownedPaths":["..."],"initialMessage":"..."}',
  dismiss_role: '{"type":"dismiss_role","target":"角色标签","reason":"..."}',
  update_role: '{"type":"update_role","target":"角色标签","specialty":"...","ownedPaths":["..."],"currentTask":"..."}',
  abort_member: '{"type":"abort_member","target":"角色标签","reason":"..."}',
  update_chat: '{"type":"update_chat","title":"...","defaultCwd":"..."}',
  register_resource: '{"type":"register_resource","kind":"doc|test|browser|evidence|artifact","title":"...","path":"...","summary":"..."}',
  ask_user_question: '{"type":"ask_user_question","questions":[{"question":"...","options":[{"label":"选项A","description":"说明"}]}]}',
  suggest_next_steps: '{"type":"suggest_next_steps","items":[{"label":"...","prompt":"..."}]}',
  send_external_reply: '{"type":"send_external_reply","text":"...","refMsgId":"auto","mentionSender":true}',
});

const ROLE_PRIMARY_ACTIONS = Object.freeze({
  moderator: ["allocate_roles", "handoff", "invite_role", "dismiss_role", "update_role", "abort_member", "update_chat", "register_resource", "ask_user_question", "suggest_next_steps"],
  dev: ["handoff", "invite_role", "register_resource", "ask_user_question", "suggest_next_steps"],
  qa: ["handoff", "register_resource", "ask_user_question", "suggest_next_steps"],
  mr_review: ["handoff", "register_resource", "suggest_next_steps"],
  custom: ["handoff", "invite_role", "register_resource", "ask_user_question", "suggest_next_steps"],
});

const ROLE_ON_DEMAND_ACTIONS = Object.freeze({
  moderator: ["create_automation", "send_external_reply", "browser_open", "browser_watch", "browser_watch_cancel", "start_preview_server", "bind_preview_port", "prepare_mr_worktree", "lookup_chat", "search_memory", "read_memory", "save_memory", "flag_memory", "mr_control", "mr_merged"],
  dev: ["create_automation", "browser_open", "browser_watch", "browser_watch_cancel", "start_preview_server", "bind_preview_port", "prepare_mr_worktree", "lookup_chat", "search_memory", "read_memory", "save_memory", "flag_memory", "mr_control", "mr_merged"],
  qa: ["create_automation", "browser_open", "browser_watch", "browser_watch_cancel", "start_preview_server", "bind_preview_port", "lookup_chat", "search_memory", "read_memory", "save_memory", "flag_memory"],
  mr_review: ["browser_open", "browser_watch", "browser_watch_cancel", "prepare_mr_worktree", "lookup_chat", "search_memory", "read_memory", "save_memory", "flag_memory"],
  custom: ["create_automation", "browser_open", "browser_watch", "browser_watch_cancel", "start_preview_server", "bind_preview_port", "lookup_chat", "search_memory", "read_memory", "save_memory", "flag_memory"],
});

const ALIAS_SUGGESTIONS = Object.freeze([
  [["dispatch_parallel", "parallel_dispatch", "batch_dispatch", "spawn_parallel", "run_parallel", "parallel_assign", "assign_parallel", "parallel_tasks", "spawn_workers", "spawn_roles", "assign_roles", "assign_role", "batch_assign", "create_batch", "start_batch", "allocate_role", "allocate", "dispatch_tasks", "dispatch_workers", "dispatch_roles"], ["allocate_roles", "invite_role", "handoff"]],
  [["dispatch", "delegate", "assign", "assign_task", "send_task", "notify_role", "notify_member", "message_member", "send_message", "tell", "ping_role", "route_task", "route"], ["handoff", "allocate_roles", "invite_role"]],
  [["add_role", "add_member", "spawn_role", "create_role", "invite_member", "invite", "hire_role", "summon_role"], ["invite_role", "allocate_roles", "handoff"]],
  [["remove_role", "remove_member", "delete_role", "kick_role", "dismiss_member", "dismiss", "close_role"], ["dismiss_role", "abort_member", "handoff"]],
  [["edit_role", "modify_role", "update_member", "set_role", "reassign_role", "update_task"], ["update_role", "handoff", "invite_role"]],
  [["abort", "stop_member", "cancel_member", "kill_member", "interrupt_member", "interrupt_role", "stop_role"], ["abort_member", "dismiss_role", "handoff"]],
  [["ask_user_questions", "ask_users", "ask", "prompt_user", "confirm_user"], ["ask_user_question"]],
  [["suggest_next_step", "next_step", "next_action", "suggest_actions"], ["suggest_next_steps"]],
  [["create_task", "add_automation", "schedule_task", "create_schedule", "set_timer", "add_timer"], ["create_automation", "register_resource"]],
  [["reply_external", "external_reply", "reply_group", "send_reply"], ["send_external_reply", "handoff"]],
  [["open_browser", "open_url", "navigate", "browser_navigate"], ["browser_open", "browser_watch"]],
  [["watch_browser", "cancel_browser_watch"], ["browser_watch", "browser_watch_cancel"]],
  [["start_preview", "start_server", "bind_port", "preview_server"], ["start_preview_server", "bind_preview_port"]],
  [["add_resource", "attach_resource", "save_resource"], ["register_resource"]],
  [["save_mem", "add_memory", "search_mem", "query_memory", "get_memory", "read_mem"], ["save_memory", "search_memory", "read_memory"]],
  [["search_chat", "read_chat", "find_chat", "get_chat"], ["lookup_chat"]],
]);

const ALIAS_MAP = new Map();
for (const [aliases, targets] of ALIAS_SUGGESTIONS) {
  for (const alias of aliases) ALIAS_MAP.set(alias, targets);
}

function normalizeRoleKey(role) {
  const r = String(role || "").trim().toLowerCase();
  if (r === "code_review") return "mr_review";
  if (Object.prototype.hasOwnProperty.call(ROLE_PRIMARY_ACTIONS, r)) return r;
  return "custom";
}

function normalizePluginActionList(pluginActionTypes) {
  if (!pluginActionTypes) return [];
  const out = [];
  const seen = new Set();
  for (const raw of pluginActionTypes) {
    const clean = String(raw || "").trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function getExecutableFn(item) {
  if (!item || typeof item !== "object") return null;
  if (typeof item.execute === "function") return item.execute;
  if (typeof item.handler === "function") return item.handler;
  return null;
}

function safeGetCollabExtensions(pluginHost) {
  if (!pluginHost || typeof pluginHost.getCollabExtensions !== "function") return [];
  try {
    const exts = pluginHost.getCollabExtensions();
    return Array.isArray(exts) ? exts : [];
  } catch {
    return [];
  }
}

export function findExecutablePluginGroupAction(pluginHost, type) {
  const cleanType = String(type || "").trim();
  if (!cleanType) return null;
  for (const ext of safeGetCollabExtensions(pluginHost)) {
    const actionList = Array.isArray(ext?.groupActions) ? ext.groupActions : [];
    for (const item of actionList) {
      if (item && typeof item.type === "string" && item.type.trim() === cleanType) {
        const execFn = getExecutableFn(item);
        if (execFn) return execFn;
      }
    }
  }
  return null;
}

export function collectPluginGroupActionTypes(pluginHost) {
  const out = [];
  const seen = new Set();
  for (const ext of safeGetCollabExtensions(pluginHost)) {
    const actionList = Array.isArray(ext?.groupActions) ? ext.groupActions : [];
    for (const item of actionList) {
      const cleanType = typeof item?.type === "string" ? item.type.trim() : "";
      if (!cleanType || seen.has(cleanType) || !getExecutableFn(item)) continue;
      seen.add(cleanType);
      out.push(cleanType);
    }
  }
  return out;
}

export function collectKnownGroupActionTypes(pluginHost) {
  const known = new Set(CORE_GROUP_ACTION_TYPES);
  for (const pluginType of collectPluginGroupActionTypes(pluginHost)) {
    known.add(pluginType);
  }
  return known;
}

export function isKnownGroupActionType(type, knownActionTypes = null) {
  const clean = String(type || "").trim();
  if (!clean) return false;
  if (NEXT_STEPS_ACTION_TYPES.has(clean.toLowerCase())) return true;
  if (knownActionTypes === null || knownActionTypes === undefined) {
    return CORE_GROUP_ACTION_TYPES.has(clean);
  }
  if (knownActionTypes instanceof Set) return knownActionTypes.has(clean);
  for (const item of knownActionTypes) {
    if (String(item || "").trim() === clean) return true;
  }
  return false;
}

function getAllowedActionTypesForRole({ role = "", member = null, pluginActionTypes = [] } = {}) {
  const roleKey = normalizeRoleKey(role || member?.role);
  const canExternalReply =
    roleKey === "moderator" || (roleKey === "mr_review" && member?.engine === "agy");
  const isGatewayMr = roleKey === "mr_review" && member?.engine !== "agy";
  const primary = [...ROLE_PRIMARY_ACTIONS[roleKey]];
  if (roleKey === "mr_review" && canExternalReply && !primary.includes("send_external_reply")) {
    primary.push("send_external_reply");
  }
  const onDemand = [...ROLE_ON_DEMAND_ACTIONS[roleKey]];
  if (isGatewayMr) {
    onDemand.push("mr_control", "mr_merged");
  }
  const dynamicPlugins = normalizePluginActionList(pluginActionTypes).filter(
    (t) => roleKey === "moderator" || !MODERATOR_ONLY_ACTIONS.has(t),
  );
  const allowedSet = new Set([...primary, ...onDemand, ...dynamicPlugins]);
  if (roleKey !== "moderator") {
    for (const modOnly of MODERATOR_ONLY_ACTIONS) allowedSet.delete(modOnly);
  }
  if (!canExternalReply) allowedSet.delete("send_external_reply");
  return { roleKey, primary, onDemand, dynamicPlugins, allowedSet };
}

function normalizeLookupToken(value) {
  return String(value || "")
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_+/g, "_");
}

function levenshteinDistance(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const curr = [i];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    prev = curr;
  }
  return prev[n];
}

function computeActionSimilarity(queryNorm, candidate) {
  const candNorm = normalizeLookupToken(candidate);
  if (!queryNorm || !candNorm) return 0;
  if (queryNorm === candNorm) return 1;
  const maxLen = Math.max(queryNorm.length, candNorm.length);
  const levSim = 1 - levenshteinDistance(queryNorm, candNorm) / maxLen;
  const qTokens = new Set(queryNorm.split("_").filter(Boolean));
  const cTokens = new Set(candNorm.split("_").filter(Boolean));
  let overlap = 0;
  for (const tok of qTokens) {
    if (cTokens.has(tok)) overlap++;
  }
  const jaccard = qTokens.size + cTokens.size - overlap > 0 ? overlap / (qTokens.size + cTokens.size - overlap) : 0;
  const substrBoost =
    queryNorm.length >= 4 && (candNorm.includes(queryNorm) || queryNorm.includes(candNorm)) ? 0.2 : 0;
  return Math.max(levSim, jaccard * 0.9 + levSim * 0.35) + substrBoost;
}

export function suggestValidGroupActions(unknownType, { role = "", member = null, pluginActionTypes = [] } = {}) {
  const { allowedSet } = getAllowedActionTypesForRole({ role, member, pluginActionTypes });
  const cleanSelf = String(unknownType || "").trim();
  const norm = normalizeLookupToken(cleanSelf);
  if (!norm) return [];

  const picked = [];
  const add = (candidate) => {
    if (picked.length >= 3 || !candidate || candidate === cleanSelf || !allowedSet.has(candidate) || picked.includes(candidate)) return;
    picked.push(candidate);
  };

  const aliasHits = ALIAS_MAP.get(norm);
  if (aliasHits) {
    for (const candidate of aliasHits) add(candidate);
    return picked;
  }

  const scored = [];
  for (const candidate of allowedSet) {
    if (candidate === cleanSelf) continue;
    const score = computeActionSimilarity(norm, candidate);
    if (score >= 0.55) scored.push({ candidate, score });
  }
  scored.sort((a, b) => b.score - a.score || a.candidate.localeCompare(b.candidate));
  for (const item of scored) add(item.candidate);
  return picked;
}

export function buildUnknownActionResult(type, { role = "", member = null, pluginActionTypes = [] } = {}) {
  const cleanType = String(type || "").trim();
  const displayType = cleanType || "(空)";
  const suggestedTypes = suggestValidGroupActions(cleanType, { role, member, pluginActionTypes });
  const hint = suggestedTypes.length > 0 ? `，可改用：${suggestedTypes.join(" / ")}` : "";
  return {
    type: cleanType,
    ok: false,
    unknownAction: true,
    errorCode: UNKNOWN_GROUP_ACTION_CODE,
    suggestedTypes,
    label: `未知动作: ${displayType}`,
    summary: `未执行（非法动作名 ${displayType}${hint}）`,
  };
}

export function formatRoleValidActionsGuide({ role = "", member = null, pluginActionTypes = [] } = {}) {
  const { roleKey, primary, onDemand, dynamicPlugins } = getAllowedActionTypesForRole({
    role,
    member,
    pluginActionTypes,
  });
  const roleLabel =
    roleKey === "moderator"
      ? "主管理"
      : roleKey === "dev"
        ? "研发"
        : roleKey === "qa"
          ? "测试"
          : roleKey === "mr_review"
            ? "MR 评审"
            : "当前角色";
  const lines = [`当前角色（${roleLabel}）合法 group-actions 动作：`];
  for (const act of primary) {
    const snippet = ACTION_GUIDE_SNIPPETS[act];
    lines.push(snippet ? `  - ${act}: ${snippet}` : `  - ${act}`);
  }
  if (onDemand.length > 0) {
    lines.push(`  - 按需能力动作：${onDemand.join(" / ")}`);
  }
  const extraPlugins = dynamicPlugins.filter((t) => !primary.includes(t) && !onDemand.includes(t));
  if (extraPlugins.length > 0) {
    lines.push(`  - 插件扩展动作：${extraPlugins.join(" / ")}`);
  }
  return lines.join("\n");
}

export function detectUnknownGroupActions({
  parsedActions = [],
  actionResults = [],
  knownActionTypes = null,
  role = "",
  member = null,
  pluginActionTypes = [],
} = {}) {
  const safePlugins = normalizePluginActionList(pluginActionTypes);
  const effectiveKnown =
    knownActionTypes !== null && knownActionTypes !== undefined
      ? knownActionTypes
      : new Set([...CORE_GROUP_ACTION_TYPES, ...safePlugins]);
  const out = [];
  const seen = new Set();

  const { allowedSet } = getAllowedActionTypesForRole({ role, member, pluginActionTypes: safePlugins });
  const record = (rawType, explicitSuggested = null, source = "parsed") => {
    const cleanType = String(rawType || "").trim();
    const key = cleanType || "(empty)";
    if (seen.has(key)) return;
    seen.add(key);
    const filteredExplicit = Array.isArray(explicitSuggested)
      ? [...new Set(explicitSuggested.map((x) => String(x || "").trim()).filter((x) => x && x !== cleanType && allowedSet.has(x)))].slice(0, 3)
      : [];
    const suggestedTypes =
      filteredExplicit.length > 0
        ? filteredExplicit
        : suggestValidGroupActions(cleanType, { role, member, pluginActionTypes: safePlugins });
    out.push({ type: cleanType, suggestedTypes, source });
  };

  const safeResults = Array.isArray(actionResults) ? actionResults : [];
  if (safeResults.length > 0) {
    for (const r of safeResults) {
      if (!r || typeof r !== "object") continue;
      const type = String(r.type || "").trim();
      const isUnknown =
        !type ||
        r.unknownAction === true ||
        (r.ok === false && !isKnownGroupActionType(type, effectiveKnown));
      if (isUnknown) record(type, r.suggestedTypes, "result");
    }
    return out;
  }

  for (const act of Array.isArray(parsedActions) ? parsedActions : []) {
    const type = String(act?.type || "").trim();
    if (!type || !isKnownGroupActionType(type, effectiveKnown)) {
      record(type, null, "parsed");
    }
  }
  return out;
}

export function formatUnknownActionIssueText(unknownActions = []) {
  if (!Array.isArray(unknownActions) || unknownActions.length === 0) return "";
  const parts = unknownActions.map((u) => {
    const name = u.type || "(空)";
    return u.suggestedTypes?.length ? `${name}（建议改用 ${u.suggestedTypes.join(" / ")}）` : name;
  });
  return `检测到未知 group-actions 动作未执行：${parts.join("；")}`;
}

export function buildUnknownActionRepairLines(unknownActions = [], { role = "", member = null, pluginActionTypes = [] } = {}) {
  if (!Array.isArray(unknownActions) || unknownActions.length === 0) return [];
  const items = unknownActions.map((u) => {
    const name = u.type || "(空)";
    return u.suggestedTypes?.length ? `${name} → 请改用 ${u.suggestedTypes.join(" / ")}` : name;
  });
  return [
    `- 上一轮输出了非法/未知 group-actions 动作（${items.join("；")}），系统未执行这些动作；严禁自造动作名，请严格使用下列合法动作名与字段格式重新输出 \`\`\`group-actions JSON 块：`,
    formatRoleValidActionsGuide({ role, member, pluginActionTypes }),
  ];
}
