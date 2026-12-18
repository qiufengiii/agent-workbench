import { NEXT_STEPS_ACTION_TYPES } from "./next-steps.mjs";

export const DEFAULT_VERIFY_MAX_ATTEMPTS = 2;

const VALID_VERIFICATION_STATUSES = new Set(["idle", "checking", "passed", "retrying", "failed"]);

const CRITICAL_ACTION_TYPES = new Set(["invite_role", "handoff", "allocate_roles"]);
const DISPATCH_ACTION_TYPES = new Set(["invite_role", "handoff", "allocate_roles", "mr_control", "abort_member"]);
const HANDOFF_OR_WAIT_ACTION_TYPES = new Set([
  "allocate_roles",
  "invite_role",
  "handoff",
  "ask_user_question",
  "ask_user_questions",
  "askuserquestion",
  "browser_watch",
]);

const BLOCKED_OR_WAITING_RE =
  /等待(?:用户|主人|你|外部|确认|授权|登录|审批|拍板|回复|输入|提供|人工)|请(?:先)?(?:确认|授权|登录|提供|拍板|决定|审批|回复)|需要(?:你|主人|用户)(?:确认|授权|提供|拍板|登录|审批)|受阻|阻塞(?:于|原因|无法)|无法继续|暂无法|等待\s*SSO|SSO\s*登录|缺少(?:凭据|权限|信息)/i;

const MODERATOR_DISPATCH_CLAIM_RE =
  /(?:已|已经)(?:成功)?(?:拉入|派发|交接|分配|委派|指派|交由|转交|唤醒|安排|通知)|(?:马上|立刻|现在)?(?:拉入|派发给|交接给|分配给|委派给|指派给|交由)[^\n。！？；]{0,20}(?:推进|处理|实现|开发|排查|验证|验收|修复|评审|执行|负责|开工|开始)/;

const MODERATOR_NEGATION_RE =
  /(?:暂未|尚未|还未|未曾|没有|无需|无须|不需要|不用|不必|暂不|不要|停止|取消)(?:拉入|派发|交接|分配|委派|指派|唤醒|安排|通知)/;

const ROLE_MENTION_RE =
  /@?(?:研发|测试|MR\s*评审|MR评审|前端|后端|原生壳|验收|回归|dev|qa|mr_review)(?:[·_-][^\s，。、；：！？)"'」】]*)?/i;

const NON_RETRYABLE_ERROR_RE =
  /ENOENT|EACCES|Failed to spawn|invalid api key|unauthorized|forbidden|authentication failed|permission denied/i;

export function createVerificationState({
  status = "idle",
  attempts = 0,
  maxAttempts = DEFAULT_VERIFY_MAX_ATTEMPTS,
  summary = "",
  issues = [],
  checkedAt = 0,
} = {}) {
  const safeStatus = VALID_VERIFICATION_STATUSES.has(status) ? status : "idle";
  const safeMax = Number.isFinite(Number(maxAttempts)) ? Math.max(0, Math.round(Number(maxAttempts))) : DEFAULT_VERIFY_MAX_ATTEMPTS;
  const safeAttempts = Number.isFinite(Number(attempts)) ? Math.max(0, Math.round(Number(attempts))) : 0;
  return {
    status: safeStatus,
    attempts: safeAttempts,
    maxAttempts: safeMax,
    summary: String(summary || "").trim().slice(0, 180),
    issues: Array.isArray(issues) ? issues.map((x) => String(x || "").trim()).filter(Boolean).slice(0, 8) : [],
    checkedAt: Number(checkedAt || 0),
  };
}

/**
 * CommonMark-aware check for unclosed fenced code blocks (``` or ~~~).
 * Handles info strings and ignores single-line inline ```foo``` sequences.
 */
export function hasUnclosedCodeFence(text) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  let openChar = "";
  let openLen = 0;

  for (const line of lines) {
    if (!openChar) {
      const m = line.match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);
      if (m) {
        const fence = m[1];
        const info = m[2] || "";
        // CommonMark: backtick fence info strings cannot contain backticks (prevents matching inline ```code```)
        if (fence[0] === "`" && info.includes("`")) continue;
        openChar = fence[0];
        openLen = fence.length;
      }
    } else {
      const m = line.match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/);
      if (m && m[1][0] === openChar && m[1].length >= openLen) {
        openChar = "";
        openLen = 0;
      }
    }
  }
  return Boolean(openChar);
}

/**
 * Strip fenced code blocks and Markdown blockquote lines so prose-level guard regexes
 * are not tricked by quoted error logs, transcripts, or code examples.
 */
function stripCodeFencesAndQuotes(text) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let openChar = "";
  let openLen = 0;

  for (const line of lines) {
    if (!openChar) {
      const m = line.match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);
      if (m) {
        const fence = m[1];
        const info = m[2] || "";
        if (!(fence[0] === "`" && info.includes("`"))) {
          openChar = fence[0];
          openLen = fence.length;
          continue;
        }
      }
      if (/^[ \t]*>/.test(line)) continue;
      out.push(line);
    } else {
      const m = line.match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/);
      if (m && m[1][0] === openChar && m[1].length >= openLen) {
        openChar = "";
        openLen = 0;
      }
    }
  }
  return out.join("\n");
}

function hasPositiveDispatchClaim(proseText) {
  if (!proseText) return false;
  const clauses = proseText.split(/[。！？；，,;\n]+/);
  for (const rawClause of clauses) {
    const clause = rawClause.trim();
    if (!clause) continue;
    if (MODERATOR_DISPATCH_CLAIM_RE.test(clause) && !MODERATOR_NEGATION_RE.test(clause)) {
      return true;
    }
  }
  return false;
}

const AUTOMATION_CLAUSES = /[。！？；，,;!?\n]+/;

const AUTOMATION_VETO_MODIFIER =
  "(?:再|立刻|马上|继续|现在|目前|暂时|暂且|实际|真正|自动|直接|先|就|去|来|急着|私自|擅自|自行|顺便|顺手|随便|随意|主动|偷偷|悄悄|额外|另外|单独|重复|多余|" +
  "你(?:们)?|" +
  "(?:给|替|帮|为|代)(?:我们?|大家|主人|用户|本对话|当前对话|App|应用)?|" +
  "(?:在|往|到)(?:App|应用|任务中心|定时任务(?:列表|中心)?|系统|本地|后台|这里|这儿|这[个条]?对话|本对话|当前对话)[里中上]?)";

const AUTOMATION_VETO_RE = new RegExp(
  `(?:(?<!要)不要|(?<![分特个识区判辨甄级类告离临])别|无需|无须|不用|不必|不需要|禁止|不允许|不准|不得|请勿|切勿|勿|(?<!要)不)` +
    `(${AUTOMATION_VETO_MODIFIER}*)` +
    `(?:(创建|新建|添加|新增|设置|设定|安排|保存|建|加)|(提醒))(.*)`,
  "i",
);

const AUTOMATION_BA_VETO_RE = new RegExp(
  `(?:(?<!要)不要|(?<![分特个识区判辨甄级类告离临])别|无需|无须|不用|不必|不需要|禁止|不允许|不准|不得|请勿|切勿|勿|(?<!要)不)` +
    `(${AUTOMATION_VETO_MODIFIER}*)` +
    `(?:把|将)(?:这[个条些]?|该|此|上述|任何)?(?:定时|一次性|周期性?|自动化|计划)?(?:任务|提醒|定时器|自动化|它|它们?)` +
    `(${AUTOMATION_VETO_MODIFIER}*)` +
    `(?:创建|新建|添加|新增|保存|写入|落盘|建|加|(?:设置|设定|安排)(?=$|了|出来|起来|到?(?:App|应用|任务中心|定时任务)))`,
  "i",
);

const AUTOMATION_DIRECT_NO_TASK_RE = new RegExp(
  `(?:(?<!要)不要|(?<![分特个识区判辨甄级类告离临])别|无需|无须|不用|不必|不需要|禁止|不允许|不准|不得|请勿|切勿|勿)` +
    `(${AUTOMATION_VETO_MODIFIER}*)` +
    `(?:用|使用|搞|弄)?(任何)?(?:(重复|相同|同名|多余|额外|其他|别的)的?)?(?:定时|一次性|周期性?|自动化|计划)任务(?:了|啦|吧|哦|哈|啊)?$`,
  "i",
);

// A short follow-up can supply the time for a previous request. Only an explicit veto blocks an action.
export function automationCreationIntent(ownerText) {
  let intent = "";
  for (const part of stripCodeFencesAndQuotes(ownerText).split(AUTOMATION_CLAUSES)) {
    const clause = part.replace(/\s+/g, "");
    const veto = AUTOMATION_VETO_RE.exec(clause);
    if (veto) {
      const modifiers = veto[1] || "";
      const remindVerb = veto[3] || "";
      const target = veto[4] || "";
      if (remindVerb) {
        if (/^(?:我|我们|了|我了|任何(?:东西|记录|内容)?)?$/.test(target) || /任务|定时/.test(target)) {
          return "forbidden";
        }
        continue;
      }
      if (/^(?:任何)?(?:会话|临时|内置|本地脚本|后台脚本|sleep)/i.test(target)) {
        continue;
      }
      if (/重复|多余|额外/.test(modifiers) || /^(?:任何|多个?)?(?:重复|相同|同名|多余|额外|其他|别的)|^(?:多个|两[个条])/.test(target)) {
        intent ||= "forbidden";
      } else if (/任务|提醒|定时器|自动化|定时执行|定时计划/.test(target) || /^(?:了|它们?|任何(?:东西|记录)?)?$/.test(target)) {
        return "forbidden";
      }
      continue;
    }
    const baVeto = AUTOMATION_BA_VETO_RE.exec(clause);
    if (baVeto) {
      if (/重复|多余|额外/.test(`${baVeto[1] || ""}${baVeto[2] || ""}`)) {
        intent ||= "forbidden";
      } else {
        return "forbidden";
      }
      continue;
    }
    const directNoTask = AUTOMATION_DIRECT_NO_TASK_RE.exec(clause);
    if (directNoTask) {
      if (/重复|多余|额外/.test(directNoTask[1] || "") || Boolean(directNoTask[3])) {
        intent ||= "forbidden";
      } else {
        return "forbidden";
      }
      continue;
    }
    if (!/(?:定时|一次性|周期性?|自动化|计划)任务|定时执行|提醒/.test(clause)) continue;
    // “查看日报” after “创建” describes the work, whereas “查看创建的任务” is a query.
    const verb = clause.search(/(?:创建|新建|添加|新增|设置|设定|安排|[建设]一?[个条]|提醒我)(?!的)/);
    const prefix = verb < 0 ? clause : clause.slice(0, verb);
    if (/(?:只|仅)(?:需要|想要|需|要|想)?(?:查看|查询|列出|看看?)/.test(prefix)) return "forbidden";
    if (verb < 0 || /查看|查询|检查|识别|分析|测试|验证|是否|要不要|需不需要|应不应该|如何|怎么|历史|之前|上次|讨论|排查|修复|已经?$/.test(prefix)) continue;
    intent = "requested";
  }
  return intent;
}

const AUTOMATION_CLAUSE_SPLIT_RE = /([^。！？；，,;!?\n]*)([。！？；，,;!?\n]*)/g;

const AUTOMATION_QUOTED_SPAN_RE =
  /「[^」\n]{1,120}」|『[^』\n]{1,120}』|《[^》\n]{1,120}》|“[^”\n]{1,120}”|"[^"\n]{1,120}"|‘[^’\n]{1,120}’|'[^'\n]{1,120}'|【[^】\n]{1,120}】|`[^`\n]{1,120}`/g;

const AUTOMATION_CLAIM_RE =
  /(?:(?:已经?|成功)(.{0,50}?)(创建|新建|添加|新增|设置|设定|安排|保存|[建设]好)(?:成功|完成|好了|好|了)?|(创建|新建|添加|新增|设置|设定|安排|保存)(?:成功|完成|好了))/g;

const AUTOMATION_TASK_NOUN_PHRASE_RE =
  /的(?:定时|一次性|周期性?|自动化|计划)?(?:任务|提醒|排期|监控|巡检)/g;

const AUTOMATION_CLAUSE_CONDITIONAL_START_RE =
  /^\s*(?:如果|若|假如|假设|要是|一旦|请问|请确认)/;

const AUTOMATION_BEFORE_DISQUALIFIER_RE =
  /(?:未(?!来)|没(?:有|能)?|并未|尚未|还未|暂未|无法|不能|未能|不(?:会|能|再|要|曾|算)|无须|无需|不必|不用|是否|有没有|能否|可否|准备|打算|计划|即将|将(?:要)?|尝试|取消|放弃|失败)\s*(?:能|会|要|再|先|直接|立即|马上|为您|为你|帮您|帮你|给我|替我|把「(?:任务)?」|将「(?:任务)?」|在[^，。；]{0,10})*\s*$/;

const AUTOMATION_BEFORE_FRAMING_RE =
  /(?:历史|之前|上次|此前|曾经|提过|引用|如果|若|假如|假设|要是|一旦|查询|查看|列出|检查|核实|核查|请问|请确认)/;

const AUTOMATION_MIDDLE_BA_OBJECT_RE =
  /(?:把|将)[^，。；]*?的(?:定时|一次性|周期性?|自动化|计划)?(?:任务|提醒|排期|监控|巡检)/g;

const AUTOMATION_MIDDLE_DISQUALIFIER_RE =
  /(?:未(?!来)|没(?:有|能)?|并未|尚未|还未|暂未|无法|不能|未能|不(?:会|能|再|要|予)|无须|无需|不必|不用|禁止|阻止|避免|取消|放弃|停止|跳过|拒绝|暂缓|暂停|尝试|准备|打算|计划|拟(?:定)?|即将|将(?:要|在|于|为)?|待|需要|需(?:先)?|是否|有没有|能否|可否|失败|报错|出错|历史|之前|上次|此前|曾经|提过|引用|原本|原来|原有)/;

const AUTOMATION_MIDDLE_NON_ACTION_RE =
  /(?:收到|理解|了解|知悉|查看|查询|列出|检索|搜索|排查|检查|核查|核对|发现|看到|读取)(?!.*(?:并|且|已))/;

const AUTOMATION_AFTER_DIRECT_FAIL_RE =
  /^\s*(?:这[个条]?|该|此)?(?:定时|一次性|周期性?|自动化|计划)?(?:任务|提醒|排期)?\s*(?:失败|报错|出错|异常|未成功|没有成功|不成功|未生效|未保存|未落盘)(?:了|啦)?\s*$/;

const AUTOMATION_AFTER_CONTRAST_FAIL_RE =
  /(?:但|但是|却|不过|然而|可惜|结果)[^，。；]*?(?:失败|报错|出错|异常|未(?:成功|保存|落盘|生效|创建|完成)|没有(?:成功|保存|落盘|生效|创建)|无法|不能)/;

const AUTOMATION_AFTER_PAREN_FAIL_RE =
  /[（(][^）)\n]{0,20}(?:失败|未成功|未保存|未落盘|未创建|未生效|没有创建|尚未创建)[^）)\n]{0,10}[）)]/;

const AUTOMATION_AFTER_QUESTION_RE = /(?:吗|么)\s*$/;

const AUTOMATION_NEXT_CLAUSE_CONTRADICT_RE =
  /^(?:但|但是|却|不过|然而|可惜|实际上?|结果)?(?:创建|新建|添加|新增|设置|设定|安排|保存|写入|落盘)?(?:失败|报错|出错|未成功|没有成功|不成功|未保存|未落盘|未生效|未能保存|未能创建|没有保存|没有创建)/;

export function claimsAutomationCreated(prose) {
  const maskedProse = String(prose ?? "").replace(AUTOMATION_QUOTED_SPAN_RE, (quoted) =>
    /任务|提醒|排期|定时/.test(quoted) ? "「任务」" : "「」",
  );
  const segments = [];
  AUTOMATION_CLAUSE_SPLIT_RE.lastIndex = 0;
  let seg;
  while ((seg = AUTOMATION_CLAUSE_SPLIT_RE.exec(maskedProse)) !== null) {
    if (!seg[0]) break;
    segments.push({ clause: seg[1].trim(), delim: seg[2] || "" });
  }
  for (let i = 0; i < segments.length; i++) {
    const { clause, delim } = segments[i];
    if (!clause || /[？?]/.test(delim)) continue;
    const nextClause = segments[i + 1]?.clause || "";
    const contradictedByNext =
      !/[。！!\n]/.test(delim) && Boolean(nextClause) && AUTOMATION_NEXT_CLAUSE_CONTRADICT_RE.test(nextClause);

    let searchFrom = 0;
    while (searchFrom < clause.length) {
      AUTOMATION_CLAIM_RE.lastIndex = searchFrom;
      const claim = AUTOMATION_CLAIM_RE.exec(clause);
      if (!claim) break;
      searchFrom = claim.index + 1;

      if (contradictedByNext) continue;

      const before = clause.slice(0, claim.index);
      const middle = claim[1] || "";
      const after = clause.slice(claim.index + claim[0].length);

      if (AUTOMATION_CLAUSE_CONDITIONAL_START_RE.test(before)) continue;

      let beforeScope = before;
      AUTOMATION_TASK_NOUN_PHRASE_RE.lastIndex = 0;
      let nounMatch;
      let lastNounEnd = -1;
      while ((nounMatch = AUTOMATION_TASK_NOUN_PHRASE_RE.exec(before)) !== null) {
        lastNounEnd = nounMatch.index + nounMatch[0].length;
      }
      if (lastNounEnd >= 0) {
        beforeScope = before.slice(lastNounEnd);
      }

      if (AUTOMATION_BEFORE_DISQUALIFIER_RE.test(beforeScope)) continue;
      if (AUTOMATION_BEFORE_FRAMING_RE.test(beforeScope)) continue;

      const middleScope = middle.replace(AUTOMATION_MIDDLE_BA_OBJECT_RE, "");
      if (AUTOMATION_MIDDLE_DISQUALIFIER_RE.test(middleScope)) continue;
      if (AUTOMATION_MIDDLE_NON_ACTION_RE.test(middleScope)) continue;

      const afterHead = after.split(/[:：]/, 1)[0];
      if (AUTOMATION_AFTER_DIRECT_FAIL_RE.test(afterHead)) continue;
      if (AUTOMATION_AFTER_CONTRAST_FAIL_RE.test(afterHead)) continue;
      if (AUTOMATION_AFTER_PAREN_FAIL_RE.test(afterHead)) continue;
      if (AUTOMATION_AFTER_QUESTION_RE.test(afterHead.trim())) continue;

      // Allow an implicit object in “已创建”, but preserve unrelated answers such as “已保存偏好”.
      if (/任务|提醒|排期|定时/.test(clause) || !after.trim()) {
        return true;
      }
    }
  }
  return false;
}

export function isNonRetryableError(error) {
  if (!error) return false;
  if (error.spawnError || error.nonRetryable) return true;
  if (error.causeCode === "ENOENT" || error.causeCode === "EACCES") return true;
  return NON_RETRYABLE_ERROR_RE.test(String(error.message || error));
}

function isGuardrailPausedAction(result) {
  if (!result || typeof result !== "object") return false;
  if (result.guardrailPaused) return true;
  const text = `${result.label || ""} ${result.summary || ""}`;
  return /接力已达上限|防循环护栏|已达上限/.test(text);
}

function hasAnyNonModeratorTargetActive(chatMembers = [], busyMemberIds = null) {
  const busySet =
    busyMemberIds instanceof Set
      ? busyMemberIds
      : new Set(Array.isArray(busyMemberIds) ? busyMemberIds : []);
  if (busySet.size === 0) return false;
  if (!Array.isArray(chatMembers) || chatMembers.length === 0) {
    return busySet.size > 0;
  }
  for (const m of chatMembers) {
    if (!m || m.role === "moderator") continue;
    if (busySet.has(m.id)) return true;
  }
  return false;
}

function buildRepairPrompt({
  member = {},
  issues = [],
  parseErrors = [],
  unfinishedSteps = [],
  missedDispatch = false,
  missedAutomation = false,
  failedActions = [],
  hadError = false,
  truncated = false,
} = {}) {
  const lines = [
    "【系统完工自检未通过 · 请立即续跑补救】",
    "上一轮输出经系统自检发现以下未闭环问题：",
    ...issues.map((item, idx) => `${idx + 1}. ${item}`),
    "",
    "请按以下要求立即修复并输出完整结果：",
  ];

  if (hadError || truncated) {
    lines.push("- 你上一轮在输出过程中异常中断/为空/被截断；请基于当前上下文继续完成并输出完整、闭合的回复（确保代码块均已正确闭合）。");
  }
  if (unfinishedSteps.length > 0) {
    const titles = unfinishedSteps.slice(0, 4).map((s) => s.title).join("、");
    lines.push(
      `- 请继续完成剩余步骤（${titles}）并通过 update_steps 将所有步骤更新为 done；若确实因外部凭据/人工授权阻塞，请在正文中明确说明阻塞原因与需确认事项。`,
    );
  }
  if (parseErrors.length > 0) {
    lines.push(
      "- 请重新输出合法完整的 ```group-actions JSON 数组块；严禁在 JSON 字符串内残留未转义引号，尽量避免在任务字符串中嵌套三反引号代码块。",
    );
  }
  if (failedActions.length > 0) {
    const details = failedActions.map((a) => `${a.type}: ${a.summary || a.label || "失败"}`).join("；");
    lines.push(
      `- 上一轮关键协作动作执行失败（${details}）；请核对 [当前群成员] 中的精确标签与参数格式后重新补发正确的 group-actions。`,
    );
  }
  if (missedDispatch && member.role === "moderator") {
    lines.push(
      "- 你在正文中声明已拉入/派发/交接给对应角色，但系统未检测到生效的 group-actions 动作且目标角色并未启动；请立即在末尾补充合法的 ```group-actions JSON 块（invite_role / allocate_roles / handoff）真正唤醒目标角色！",
    );
  }
  if (missedAutomation) {
    lines.push("- 请核对主人本轮的创建指令。时间明确后用 create_automation 提交到 App，指定多个日期时逐个提交 once。仅讨论或信息不足时请说明情况，勿宣称已创建。");
  }
  lines.push("- 完成后请给出简洁明确的最终结论。");
  return lines.join("\n");
}

/**
 * Pure completion verification inspector for a collaboration member turn.
 *
 * Returns:
 *   { ok: boolean, retryable: boolean, issues: string[], summary: string, repairPrompt: string }
 */
export function inspectTurnCompletion({
  member = {},
  ownerText = "",
  turnResult = null,
  error = null,
  progress = null,
  parsedActions = [],
  actionResults = [],
  parseErrors = [],
  abortedByUser = false,
  chatMembers = [],
  busyMemberIds = null,
  cleanText = "",
  rawResponse = "",
} = {}) {
  // 0. Explicit manual/user abort: never auto-retry
  if (abortedByUser === true) {
    return {
      ok: true,
      retryable: false,
      issues: [],
      summary: "已由人工中止，跳过自检续跑",
      repairPrompt: "",
    };
  }

  const issues = [];
  let retryable = false;
  let hadError = false;
  let truncated = false;
  let missedDispatch = false;
  const unfinishedSteps = [];
  const failedActions = [];

  const safeActions = Array.isArray(parsedActions) ? parsedActions : [];
  const executableActions = safeActions.filter(
    (a) => !NEXT_STEPS_ACTION_TYPES.has(String(a?.type || "").trim().toLowerCase()),
  );
  const safeResults = Array.isArray(actionResults) ? actionResults : [];
  const effectiveResults = safeResults.filter(
    (r) => r && !NEXT_STEPS_ACTION_TYPES.has(String(r.type || "").trim().toLowerCase()),
  );
  const safeParseErrors = Array.isArray(parseErrors) ? parseErrors.filter(Boolean) : [];
  const hasCallerCleanText = typeof cleanText === "string" && (cleanText.length > 0 || Boolean(rawResponse));
  const effectiveClean = hasCallerCleanText
    ? cleanText.trim()
    : String(rawResponse || turnResult?.response || turnResult?.text || "").trim();

  // Check A: Non-empty & Stream Interruption / Truncation
  if (error) {
    hadError = true;
    const errMsg = String(error.message || error).replace(/\s+/g, " ").trim().slice(0, 140);
    if (error.emptyResponse) {
      issues.push("回复内容为空，疑似提前断流或上游返回空结果");
    } else if (error.timedOut) {
      issues.push(`执行超时中断：${errMsg}`);
    } else if (error.streamError) {
      issues.push(`底层会话流异常中断：${errMsg}`);
    } else {
      issues.push(`执行异常中断：${errMsg}`);
    }
    if (!isNonRetryableError(error)) {
      retryable = true;
    }
  } else {
    const meta = turnResult?._meta || {};
    const metaStatus = String(meta.status || "").trim().toUpperCase();
    const stopReason = String(meta.stopReason || "").trim();

    if (meta.timedOut || (metaStatus && metaStatus !== "SUCCESS")) {
      hadError = true;
      issues.push(`底层返回异常状态（${meta.timedOut ? "timedOut" : `status=${metaStatus}`}）`);
      const nonRetryableMeta =
        !meta.timedOut && isNonRetryableError(turnResult?.error || meta.stderrTail || "");
      if (!nonRetryableMeta) {
        retryable = true;
      }
    }

    if (!effectiveClean && executableActions.length === 0 && safeParseErrors.length === 0) {
      issues.push("回复正文为空且未产出任何有效协作动作");
      retryable = true;
    }

    if (stopReason && /max_tokens|length|truncat/i.test(stopReason)) {
      truncated = true;
      issues.push(`输出疑似因长度上限被截断（stopReason=${stopReason}）`);
      retryable = true;
    }

    if (effectiveClean && hasUnclosedCodeFence(effectiveClean)) {
      truncated = true;
      issues.push("回复正文存在未闭合代码块，疑似输出被半截截断");
      retryable = true;
    }
  }

  let proseClean = null;
  const getProseClean = () => {
    if (proseClean === null) {
      proseClean = stripCodeFencesAndQuotes(effectiveClean);
    }
    return proseClean;
  };

  // Check B: Exact Checklist Closure (update_steps)
  // If this turn explicitly hands off, dispatches downstream roles, asks the user a structured
  // question, or registers a browser watch (without failing), remaining downstream steps are
  // intentionally deferred rather than forgotten — never trigger false-positive retries.
  const hasFailedHandoffOrWait = safeResults.some(
    (r) =>
      r &&
      HANDOFF_OR_WAIT_ACTION_TYPES.has(String(r.type || "").trim().toLowerCase()) &&
      r.ok === false &&
      !isGuardrailPausedAction(r),
  );
  const hasSucceededHandoffOrWait = safeResults.some(
    (r) =>
      r &&
      HANDOFF_OR_WAIT_ACTION_TYPES.has(String(r.type || "").trim().toLowerCase()) &&
      (r.ok === true || isGuardrailPausedAction(r)),
  );
  const hasPendingHandoffOrWait =
    safeResults.length === 0 &&
    safeParseErrors.length === 0 &&
    safeActions.some((a) => a && HANDOFF_OR_WAIT_ACTION_TYPES.has(String(a.type || "").trim().toLowerCase()));
  const intentionallyHandedOffOrWaiting =
    hasSucceededHandoffOrWait || (hasPendingHandoffOrWait && !hasFailedHandoffOrWait);

  if (!error && progress && progress.source === "steps" && Array.isArray(progress.steps) && progress.steps.length > 0) {
    for (const s of progress.steps) {
      if (!s) continue;
      if (s.status === "active" || s.status === "pending" || s.status === "failed") {
        unfinishedSteps.push(s);
      }
    }
    if (unfinishedSteps.length > 0) {
      const explicitlyWaitingOrBlocked = BLOCKED_OR_WAITING_RE.test(getProseClean());
      if (!explicitlyWaitingOrBlocked && !intentionallyHandedOffOrWaiting) {
        const preview =
          unfinishedSteps
            .slice(0, 3)
            .map((s) => s.title)
            .join("、") + (unfinishedSteps.length > 3 ? " 等" : "");
        issues.push(`步骤清单尚未闭环：仍有 ${unfinishedSteps.length}/${progress.steps.length} 步未完成（${preview}）`);
        retryable = true;
      }
    }
  }

  // Check C: Collaboration Action Closure
  if (safeParseErrors.length > 0) {
    issues.push(`group-actions 块解析失败：${safeParseErrors[0]}`);
    retryable = true;
  }

  const missedAutomation = Boolean(
    !error &&
      ownerText &&
      effectiveClean &&
      !safeActions.some((a) => String(a?.type || "").trim() === "create_automation") &&
      !safeResults.some((r) => r?.type === "create_automation") &&
      claimsAutomationCreated(getProseClean()) &&
      automationCreationIntent(ownerText) === "requested",
  );
  if (missedAutomation) {
    issues.push("未提交 create_automation 动作，定时任务未保存到 App");
    retryable = true;
  }

  for (const r of safeResults) {
    if (!r || typeof r !== "object") continue;
    if (r.type === "create_automation" && r.ok === false) {
      issues.push(`创建定时任务失败：${r.summary || r.label}`);
    }
    if (CRITICAL_ACTION_TYPES.has(r.type) && r.ok === false && !isGuardrailPausedAction(r)) {
      failedActions.push(r);
      issues.push(`关键协作动作 ${r.type} 执行失败：${r.summary || r.label || "未知错误"}`);
      retryable = true;
    }
  }

  // Moderator silent missed dispatch detection (clause-level negation, ignoring quoted/code blocks)
  if (!error && member?.role === "moderator" && effectiveClean) {
    const prose = getProseClean();
    const claimsDispatch = hasPositiveDispatchClaim(prose);
    const mentionsRole = ROLE_MENTION_RE.test(prose);
    if (claimsDispatch && mentionsRole) {
      const hasSucceededDispatch = safeResults.some(
        (r) => r && DISPATCH_ACTION_TYPES.has(r.type) && (r.ok === true || isGuardrailPausedAction(r)),
      );
      const hasPendingParsedDispatch =
        safeResults.length === 0 && safeActions.some((a) => a && DISPATCH_ACTION_TYPES.has(a.type));
      const anyTargetBusy = hasAnyNonModeratorTargetActive(chatMembers, busyMemberIds);
      if (!hasSucceededDispatch && !hasPendingParsedDispatch && !anyTargetBusy) {
        missedDispatch = true;
        issues.push("主管理正文宣称已拉入/派发/交接给角色，但未执行对应 group-actions 且目标角色未进入运行（疑似静默漏派）");
        retryable = true;
      }
    }
  }

  if (issues.length === 0) {
    let summary = "结果符合预期";
    if (progress?.source === "steps" && Number(progress.totalSteps || 0) > 0) {
      const doneCnt = Array.isArray(progress.steps)
        ? progress.steps.filter((s) => s.status === "done" || s.status === "skipped").length
        : progress.totalSteps;
      if (doneCnt >= progress.totalSteps) {
        summary = `结果符合预期（${progress.totalSteps}/${progress.totalSteps} 步完成）`;
      } else if (intentionallyHandedOffOrWaiting) {
        summary = `已完成阶段交接/等待挂起（${doneCnt}/${progress.totalSteps} 步）`;
      } else {
        summary = `已完成阶段汇报（等待外部确认，${doneCnt}/${progress.totalSteps} 步）`;
      }
    } else if (effectiveResults.length > 0) {
      const okCnt = effectiveResults.filter((r) => r.ok).length;
      summary = `结果符合预期（${okCnt}/${effectiveResults.length} 项协作动作已生效）`;
    }
    return {
      ok: true,
      retryable: false,
      issues: [],
      summary,
      repairPrompt: "",
    };
  }

  // A repair turn can repeat the full action block, including tasks already saved for other dates.
  if (safeResults.some((r) => r?.type === "create_automation" && r.ok)) retryable = false;

  const repairPrompt = retryable
    ? buildRepairPrompt({
        member,
        issues,
        parseErrors: safeParseErrors,
        unfinishedSteps,
        missedDispatch,
        missedAutomation,
        failedActions,
        hadError,
        truncated,
      })
    : "";

  return {
    ok: false,
    retryable,
    missedAutomation,
    issues,
    summary: issues.length === 1 ? issues[0] : `检出 ${issues.length} 项异常：${issues[0]}`,
    repairPrompt,
  };
}
