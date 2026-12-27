import { NEXT_STEPS_ACTION_TYPES } from "./next-steps.mjs";
import { buildUnknownActionRepairLines, detectUnknownGroupActions, formatUnknownActionIssueText } from "./collab/group-action-catalog.mjs";

export const DEFAULT_VERIFY_MAX_ATTEMPTS = 2;

const VALID_VERIFICATION_STATUSES = new Set(["idle", "checking", "passed", "retrying", "failed"]);
const CRITICAL_ACTION_TYPES = new Set(["invite_role", "handoff", "allocate_roles"]);
const DISPATCH_ACTION_TYPES = new Set(["invite_role", "handoff", "allocate_roles", "mr_control", "abort_member"]);
const ASK_USER_QUESTION_ACTION_TYPES = new Set(["ask_user_question", "askUserQuestion", "ask_question"]);
const HANDOFF_OR_WAIT_ACTION_TYPES = new Set(["allocate_roles", "invite_role", "handoff", "ask_user_question", "askuserquestion", "ask_question", "browser_watch"]);
const BLOCKED_OR_WAITING_RE = /等待(?:用户|主人|你|外部|确认|授权|登录|审批|拍板|回复|输入|提供|人工)|请(?:先)?(?:确认|授权|登录|提供|拍板|决定|审批|回复)|需要(?:你|主人|用户)(?:确认|授权|提供|拍板|登录|审批)|受阻|阻塞(?:于|原因|无法)|无法继续|暂无法|等待\s*SSO|SSO\s*登录|缺少(?:凭据|权限|信息)/i;
const DISPATCH_VERB_GROUP = "推进|处理|实现|开发|排查|验证|验收|修复|评审|执行|负责|开工|开始|修正|修改|补齐|补充|同步|更新|调整|完善|跟进|接手|跑通|运行|测试|复测|复审|核查|核对|检查|解决|收口|合入|发布|落地|完成";
const STRONG_DISPATCH_CLAIM_RE = new RegExp(`(?:已|已经)(?:成功)?(?:拉入|派发|交接|分配|委派|指派|交由|交给|转交|唤醒|安排|通知)|(?:马上|立刻|现在|直接|立即|下面|接下来|先)(?:拉入|派发给|交接给|分配给|委派给|指派给)[^\\n。！？；]{0,48}(?:${DISPATCH_VERB_GROUP})`);
const DELEGATION_LEAD_RE = new RegExp(`(?:先由|现由|直接由|立即由|马上由|立刻由|下面由|接下来由|转由|先交由|现交由|直接交由|立即交由|马上交由|交由|先交给|直接交给|立即交给|马上交给|交给|先安排|立即安排|马上安排|下面安排)[^\\n。！？；]{0,48}(?:${DISPATCH_VERB_GROUP})`);
const COMPLETED_TAIL_RE = /(?:(?:已|已经)(?:完成|通过|验证|修复|解决|收口|合入|发布|落地|跑通)|全部(?:通过|完成|修复|解决|收口|合入|落地)(?:了)?|均已(?:通过|完成|修复|解决|收口|合入)|已收口|已完成|已通过|已验证)/;
const REL_COMPLETED_CLAUSE_RE = new RegExp(`(?:负责|处理|实现|修改|修正|开发|排查|跟进|接手|维护|编写|补齐|补充|同步|更新|调整|完善)的[^，。；\\n]{0,16}${COMPLETED_TAIL_RE.source}`);
const DELEGATION_PAST_VERB_RE = /(?:已|已经)(?:成功)?(?:推进|处理|实现|开发|排查|验证|验收|修复|评审|执行|修正|修改|补齐|补充|同步|更新|调整|完善|跟进|接手|跑通|运行|测试|复测|复审|核查|核对|检查|解决|收口|合入|发布|落地|完成)(?![^，。；\n]{0,4}的)/;
const BARE_COMPLETION_CLAUSE_RE = /^(?:现|目前|现在|均|也都|都)?(?:已|已经)?(?:成功)?(?:验证通过|验证完成|全部通过|全部完成|测试通过|复测通过|验收通过|通过|完成|验证|修复|解决|收口|合入)(?:了)?$/;
const MODERATOR_NEGATION_PREFIX_RE = /(?:暂未|尚未|还未|未曾|并未|没有|未|无需|无须|不需要|不用|不必|暂不|不再|不要|不|别|禁止|停止|取消)(?:先|再|立即|马上|直接|把[^，。；\n]{0,8}|将[^，。；\n]{0,8})?\s*$/;
const MODERATOR_NON_COMMIT_PREFIX_RE = /(?:如果|若|假如|要是|一旦|如需|如有|待(?:你|主人|用户)?确认|确认后|请(?:先)?确认|确认再|先确认|同意后|批准后|审批后|是否|要不要|需不需要|能不能|可否|能否|怎么|如何|建议|拟(?:于|先|直接|立即|马上|由|交|安排|派发|让)?|(?:计划|准备|打算)(?:先|直接|立即|马上)?(?:由|交|派|安排|让)?|(?:备选|候选|可选|参考|讨论|建议|拟定|初步|本|此|该|推荐|改造|修复|执行|实施)方案|方案\s*(?:如下|[:：])|不妨|(?:可以|可先|可由|可交由|可交给)|(?:还是|或者|抑或)(?:先)?(?:由|交|安排)?)/;
const MODERATOR_GATE_CONDITIONAL_RE = /(?:如果|若|假如|要是|一旦|如需|如有|待(?:你|主人|用户)?确认|确认后|请(?:先)?确认|确认再|先确认|同意后|批准后|审批后|是否|要不要|需不需要|能不能|可否|能否)/;
const MODERATOR_SIDE_NOTE_CONSEQUENT_RE = /(?:请|可|欢迎)?(?:随时)?(?:告诉我|告知|通知我|联系我|反馈|提一声|说一声|喊我)$/;
const MODERATOR_PROPOSAL_HEADER_RE = /(?:建议|方案|计划|待确认|可选步骤|后续计划)(?:如下)?[:：]\s*$/;
const PROPOSAL_LIST_ITEM_RE = /^(?:[-*+•]|\d+[.)、]|[（(]?\d+[）)]|[a-zA-Z][.)])\s+/;
const QUOTE_MASK_RE = /「[^」\n]{1,120}」|『[^』\n]{1,120}』|《[^》\n]{1,120}》|“[^”\n]{1,120}”|‘[^’\n]{1,120}’|"[^"\n]{1,120}"|'[^'\n]{1,120}'/g;
const ROLE_MENTION_RE = /@?(?:研发|测试|MR\s*评审|MR评审|前端|后端|原生壳|验收|回归|dev|qa|mr_review)(?:[·_-][^\s，。、；：！？)"'」】]*)?/i;
const NON_RETRYABLE_ERROR_RE = /ENOENT|EACCES|Failed to spawn|invalid api key|unauthorized|forbidden|authentication failed|permission denied/i;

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

function classifyModeratorDispatchClaim(proseText, chatMembers = []) {
  if (!proseText) return "";
  const sentenceRe = /([^。！？；;!?]+)([。！？；;!?]*)/g;
  const lines = proseText.split(/\n/);
  let listProposalMode = false;
  let proposalSawListItem = false;
  let hasDelegation = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) { listProposalMode = false; proposalSawListItem = false; continue; }
    if (MODERATOR_PROPOSAL_HEADER_RE.test(line)) { listProposalMode = true; proposalSawListItem = false; continue; }
    if (listProposalMode) {
      if (PROPOSAL_LIST_ITEM_RE.test(line)) { proposalSawListItem = true; continue; }
      const maskedLine = line.replace(QUOTE_MASK_RE, "「」");
      if (!proposalSawListItem && !STRONG_DISPATCH_CLAIM_RE.test(maskedLine)) {
        listProposalMode = false;
        continue;
      }
      listProposalMode = false;
      proposalSawListItem = false;
    }
    let sSeg;
    sentenceRe.lastIndex = 0;
    while ((sSeg = sentenceRe.exec(line)) !== null) {
      if (!sSeg[0]) break;
      const sentence = sSeg[1].trim();
      const sDelim = sSeg[2] || "";
      if (!sentence || /[？?]/.test(sDelim)) continue;
      const sentenceHasRole = hasRoleOrMemberMention(sentence, chatMembers);
      const clauses = sentence.split(/[，,]+/).map((c) => c.trim()).filter(Boolean);
      let sentenceConditional = false;
      for (let i = 0; i < clauses.length; i++) {
        const clause = clauses[i];
        const masked = clause.replace(QUOTE_MASK_RE, "「」");
        const nextClause = clauses[i + 1] || "";
        const nextIsCompleted = Boolean(nextClause && BARE_COMPLETION_CLAUSE_RE.test(nextClause));
        const strongMatch = STRONG_DISPATCH_CLAIM_RE.exec(masked);
        if (strongMatch) {
          const prefix = masked.slice(0, strongMatch.index);
          const negated = MODERATOR_NEGATION_PREFIX_RE.test(prefix);
          const framed = MODERATOR_NON_COMMIT_PREFIX_RE.test(prefix);
          const completedReport = REL_COMPLETED_CLAUSE_RE.test(masked.slice(strongMatch.index + strongMatch[0].length)) || nextIsCompleted;
          if (!negated && !framed && !completedReport) return "strong";
        }
        if (sentenceHasRole && !sentenceConditional) {
          const delMatch = DELEGATION_LEAD_RE.exec(masked);
          if (delMatch) {
            const prefix = masked.slice(0, delMatch.index);
            const negated = MODERATOR_NEGATION_PREFIX_RE.test(prefix);
            const framed = MODERATOR_NON_COMMIT_PREFIX_RE.test(prefix);
            const pastReport = REL_COMPLETED_CLAUSE_RE.test(masked) || DELEGATION_PAST_VERB_RE.test(masked.slice(delMatch.index)) || nextIsCompleted;
            if (!negated && !framed && !pastReport) hasDelegation = true;
          }
        }
        if (MODERATOR_GATE_CONDITIONAL_RE.test(masked) && !MODERATOR_SIDE_NOTE_CONSEQUENT_RE.test(masked)) {
          sentenceConditional = true;
        }
      }
    }
  }
  return hasDelegation ? "delegation" : "";
}

function hasRoleOrMemberMention(prose, chatMembers = []) {
  if (ROLE_MENTION_RE.test(prose)) return true;
  if (!Array.isArray(chatMembers)) return false;
  return chatMembers.some((m) => m && m.role !== "moderator" && String(m.label || "").trim() && prose.includes(`@${String(m.label).trim()}`));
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

const LAZY_DEFERRAL_ROLES = new Set(["dev", "qa", "custom"]);

const LAZY_INLINE_CODE_PLACEHOLDER = "<CODE>";
const LAZY_QUOTED_SPAN_RE =
  /「[^」\n]{1,120}」|『[^』\n]{1,120}』|《[^》\n]{1,120}》|“[^”\n]{1,120}”|‘[^’\n]{1,120}’|【[^】\n]{1,120}】|(?<![A-Za-z0-9_])"[^"\n]{1,120}"(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])'[^'\n]{1,120}'(?![A-Za-z0-9_])/g;

const READONLY_AFFIRMATIVE_RE =
  /(?:只读模式|read-?only(?:\s*mode)?|仅限只读|仅做只读|只做评审|无写权限|不允许修改文件|禁止修改文件)/i;

const READONLY_NEGATION_OR_WARNING_RE =
  /(?:不要|别|禁止|严禁|避免|请勿|切勿|勿|非|不是|并非).{0,3}(?:只读模式|read-?only)|(?:只读模式|read-?only).{0,6}(?:会|将|可能)?(?:失败|报错|出错|异常)/i;

const NO_AUDIT_TAIL = "(?!\\s*(?:泄漏|泄露|风险|漏洞|变更|改动|残留|问题|检查|扫描|校验|检测|提升|越权))";
const NO_TOPIC_TAIL = "(?!\\s*(?:bug|缺陷|问题|报错|异常|场景|用例|分支|提示|文案|弹窗|按钮|逻辑|处理|测试))";

const LAZY_HARD_EXTERNAL_BLOCKER_RE = new RegExp(
  [
    // Explicit unavailability / prerequisite + blocker noun (avoids "没有改动数据库" / "没有涉及权限" / "无硬编码密钥")
    `(?:缺少|缺乏|缺失|未提供|未配置|未授权|未登录|未扫码|受限于|需先|需要先|须先)[^。！？；\\n]{0,12}(?:凭据|凭证|权限|账号|密钥|token|key|api[\\s_-]?key|环境|设备|真机|数据库|网络|vpn|sso|登录|扫码|验证码|审批|授权|沙箱限制|离线环境)${NO_AUDIT_TAIL}`,
    `(?:没有|无)(?:可用的?|有效的?|真实的?|对应的?|访问|连接|执行|写入?|操作|读取?|测试|线上|生产|本地|该|此|\\s)*(?:凭据|凭证|权限|账号|密钥|token|key|api[\\s_-]?key|环境|设备|真机|数据库|网络|vpn|sso|登录|扫码|验证码|审批|授权)${NO_AUDIT_TAIL}`,
    `(?:沙箱限制|离线环境|等待\\s*sso|sso\\s*登录|人工操作|人脸核身|图形验证码|短信验证码|captcha|2fa|mfa)${NO_TOPIC_TAIL}`,
    `(?:确认(?:后)?(?:再)?(?:合并|发布|上线|部署)|待(?:你|主人|用户)确认(?:合并|发布|上线|部署)|(?:合并|发布|上线|部署)前[^。！？；\\n]{0,10}确认)`,
  ].join("|"),
  "i",
);

// Blocker phrases that frequently appear as bug/UI topic words (filtered against LAZY_BLOCKER_BUG_TOPIC_RE)
const LAZY_TOPIC_SENSITIVE_BLOCKER_RE = new RegExp(
  [
    `(?:权限不足|无权限|未授权)${NO_AUDIT_TAIL}${NO_TOPIC_TAIL}`,
    `(?:登录态过期|扫码登录|无法访问|无法连接|连不上)${NO_TOPIC_TAIL}`,
  ].join("|"),
  "i",
);

const LAZY_BLOCKER_BUG_TOPIC_RE =
  /(?:修复|解决|排查|处理|模拟|覆盖|测试|复现|校验|提示|判断|检测).{0,8}(?:权限不足|无权限|未授权|无法访问|无法连接|连不上|登录态过期|等待(?:用户|主人|你)?确认|扫码登录|验证码)/i;

const LAZY_WAITING_CONFIRM_ACTIVE_RE =
  /等待(?:用户|主人|你|外部|确认|授权|登录|审批|拍板|回复|输入|提供|人工)(?!\s*(?:按钮|文案|弹窗|状态|逻辑|场景|用例|提示|字段|接口|阶段|超时))|请(?:先)?(?:确认|授权|登录|提供|拍板|决定|审批|回复)|需要(?:你|主人|用户)(?:确认|授权|提供|拍板|登录|审批)|受阻|阻塞(?:于|原因|无法)|无法继续|暂无法|缺少(?:凭据|权限|信息)/i;

const LAZY_CLAUSE_NEGATION_RE =
  /(?:不要|不应|不得|严禁|禁止|不会|并未|未曾|没有(?:将|把|留|让|要|再|叫|要求)|没要求|不存在|未(?:将|把|留|让|要|要求|曾)|并无|绝不|绝未|决不|无需|无须|不必|不用|避免|切勿|请勿)/;

// Only legitimate user-driven optional/reproduction/post-deploy conditionals (NOT bare "如果主流程没问题")
const LAZY_CLAUSE_CONDITIONAL_RE =
  /(?:^\s*(?:如需|如有|若需|若要|若想|需要时|后续如需|将来如需|按需|可按需|可选|上线后|发布后|部署后|生产环境|真机上|拉取(?:最新)?代码后|clone\s*(?:后|仓库后)|切换分支后|升级后|迁移后|安装依赖后|需要(?:在)?(?:本地)?复现时?|想要?(?:在)?(?:本地)?复现时?|复现(?:问题|时|步骤)|当(?:你|您|用户)?(?:需|需要|想|要)|如果(?:你|您|用户|后续)?(?:有|需|需要|想|要|希望|打算))|(?:如需|若需|若要|按需|自定义|想自定义|上线后|发布后|部署后|本地复现时?)[^，。；]{0,12}(?:请|麻烦|可))/i;

const LAZY_CLAUSE_PRE_RELEASE_DDL_RE =
  /(?:上线|发布|部署)(?:前|窗口)[^。！？；\n]{0,16}(?:DDL|migration|数据(?:库)?迁移|回填|工单|审批)/i;

const LAZY_CLAUSE_META_FRAMING_RE =
  /(?:例如|比如|诸如|示例|样例|正例|反例|命中|拦截|检测|识别|匹配|措辞|表述|正则|规则说明|用于拦截|用于检测|用于匹配|误说|误写|错说|错写|撤回|收回|作废|更正|纠正|不再要求|(?:此前|上一轮|上轮|刚才|之前|原先|原本)(?:我)?(?:曾)?(?:说|写|提|回复|误说|误写|表[示述]))/;

const LAZY_CLAUSE_QUESTION_RE =
  /(?:吗|么)\s*$|(?:是否|要不要|需要我|由我(?:直接)?|还是(?:由)?(?:你|您))/;

const LAZY_REMAINING_TARGET =
  "(?:其余|剩余|剩下|其他|其它|后续)(?:的)?(?:文件|代码|部分|逻辑|模块|页面|组件|接口|测试用例|测试脚本|回归用例|边界用例|测试文件|用例|单元测试|单测|测试|修改|改动|内容|步骤|实现|地方|处|项)?(?:同上|略|同理)?";

// Must explicitly direct the user/reader to perform the work (avoids "我已改好其余文件，自己验证通过了" self-reports)
const LAZY_SELF_ACTOR =
  "(?:(?:请|麻烦)(?:你|您|用户|读者|开发者)?(?:在本地|在终端)?(?:自行|自己(?:动手)?|手动)(?:去)?|(?:交由|交给|留给|留由|由|需要|需|让)(?:你|您|用户|读者|开发者)(?:在本地|在终端)?(?:自行|自己(?:动手)?|手动)(?:去)?|(?:交由|交给|留给|留由)(?:你|您)(?:去)?|(?:请|麻烦)(?:你|您)(?:在本地|在终端)?(?:去)?(?:自行|自己|手动))";

const LAZY_EXEC_VERB =
  "(?:修改|改写|改动|调整|改(?:一?下|完|好)?|补充|补全|补齐|完善|实现|编写|写完|完成|替换|更新|同步|拷贝|粘贴|复制|运行|执行|跑(?:一下|一遍)?|验证|测试|排查|修复|添加|加上|处理)";

const LAZY_PATTERN_A_RE = new RegExp(`${LAZY_REMAINING_TARGET}[\\s，,]*${LAZY_SELF_ACTOR}${LAZY_EXEC_VERB}`);

const LAZY_PATTERN_B_OBJECT_RE =
  /(?:请|麻烦)(?:你|您)?(?:在本地|在终端)?(?:自行|自己(?:动手)?|手动)(?:去)?(?:在本地|在终端)?(?:修改|改写|补充|补全|补齐|完善|实现|编写|完成|运行|执行|跑(?:一下|一遍)?|验证|测试|修复|替换|添加|加上)\s*(?:其余|剩余|剩下|其他|其它|上述|这些|对应|下列|如下|以下|测试用例|测试脚本|单元测试|单测|集成测试|回归测试|测试|校验|类型检查|typecheck|lint|构建|build|代码|文件|逻辑|函数|接口|模块|组件|页面|实现|改动|修改|补丁|用例|步骤|部分)/i;

const LAZY_PATTERN_C_CODE_TEST_RE = new RegExp(
  `(?:请|麻烦)(?:你|您)?(?:在本地|在终端)?(?:自行|自己(?:动手)?|手动)(?:去)?(?:运行|执行|跑(?:一下|一遍)?)\\s*${LAZY_INLINE_CODE_PLACEHOLDER}\\s*(?:来|以|进行)?(?:验证|测试|校验)`,
);

const LAZY_CLAUSE_SPLIT_RE = /([^。！？；，,;!?\n]*)([。！？；，,;!?\n]*)/g;

function hasAffirmativeReadonlyOrBlocker(maskedText) {
  const parts = String(maskedText || "").split(/[。！？；;!?\n]+/);
  for (const raw of parts) {
    const sentence = raw.trim();
    if (!sentence) continue;
    if (READONLY_AFFIRMATIVE_RE.test(sentence) && !READONLY_NEGATION_OR_WARNING_RE.test(sentence)) {
      return true;
    }
    if (LAZY_HARD_EXTERNAL_BLOCKER_RE.test(sentence)) {
      return true;
    }
    if (LAZY_WAITING_CONFIRM_ACTIVE_RE.test(sentence) && !LAZY_BLOCKER_BUG_TOPIC_RE.test(sentence)) {
      return true;
    }
    if (LAZY_TOPIC_SENSITIVE_BLOCKER_RE.test(sentence) && !LAZY_BLOCKER_BUG_TOPIC_RE.test(sentence)) {
      return true;
    }
  }
  return false;
}

/**
 * High-confidence detector for execution roles lazily pushing their own
 * coding/testing work onto the user ("其余文件请自行修改", "请自行运行测试验证", etc.).
 * Returns the matched snippet string, or "" when clean.
 */
function findLazyDeferralSnippet(proseText) {
  if (!proseText) return "";

  // Mask quoted spans (preserving English apostrophes) and inline code BEFORE checking
  // readonly/blocker/lazy patterns so quoted literals never bypass or trigger checks.
  const masked = String(proseText)
    .replace(LAZY_QUOTED_SPAN_RE, "「」")
    .replace(/`[^`\n]{1,120}`/g, LAZY_INLINE_CODE_PLACEHOLDER);

  if (hasAffirmativeReadonlyOrBlocker(masked)) return "";

  LAZY_CLAUSE_SPLIT_RE.lastIndex = 0;
  let seg;
  let sentenceConditional = false;
  let prevClause = "";
  while ((seg = LAZY_CLAUSE_SPLIT_RE.exec(masked)) !== null) {
    if (!seg[0]) break;
    const clause = seg[1].trim();
    const delim = seg[2] || "";
    const endsSentence = /[。！？；;!?\n]/.test(delim);
    if (!clause) {
      if (endsSentence) {
        sentenceConditional = false;
        prevClause = "";
      }
      continue;
    }
    if (/[？?]/.test(delim)) {
      sentenceConditional = false;
      prevClause = "";
      continue;
    }
    if (LAZY_CLAUSE_PRE_RELEASE_DDL_RE.test(clause)) {
      sentenceConditional = !endsSentence;
      prevClause = "";
      continue;
    }
    if (LAZY_CLAUSE_CONDITIONAL_RE.test(clause)) {
      sentenceConditional = !endsSentence;
      prevClause = endsSentence ? "" : clause;
      continue;
    }
    if (
      LAZY_CLAUSE_NEGATION_RE.test(clause) ||
      LAZY_CLAUSE_META_FRAMING_RE.test(clause) ||
      LAZY_CLAUSE_QUESTION_RE.test(clause)
    ) {
      if (endsSentence) {
        sentenceConditional = false;
        prevClause = "";
      } else {
        prevClause = "";
      }
      continue;
    }

    const joinedPair = prevClause ? `${prevClause}，${clause}` : "";
    const matchA =
      LAZY_PATTERN_A_RE.exec(clause) ||
      (joinedPair ? LAZY_PATTERN_A_RE.exec(joinedPair) : null);
    const match =
      matchA ||
      (sentenceConditional ? null : LAZY_PATTERN_B_OBJECT_RE.exec(clause) || LAZY_PATTERN_C_CODE_TEST_RE.exec(clause));
    if (match) {
      return match[0].trim().slice(0, 48);
    }
    if (endsSentence) {
      sentenceConditional = false;
      prevClause = "";
    } else {
      prevClause = clause;
    }
  }
  return "";
}

function buildRepairPrompt({ member = {}, issues = [], parseErrors = [], unfinishedSteps = [], missedDispatch = false, missedAutomation = false, lazyDeferral = false, failedActions = [], unknownActions = [], pluginActionTypes = [], hadError = false, truncated = false } = {}) {
  const lines = ["【系统完工自检未通过 · 请立即续跑补救】", "上一轮输出经系统自检发现以下未闭环问题：", ...issues.map((item, idx) => `${idx + 1}. ${item}`), "", "请按以下要求立即修复并输出完整结果："];
  if (hadError || truncated) lines.push("- 你上一轮在输出过程中异常中断/为空/被截断；请基于当前上下文继续完成并输出完整、闭合的回复（确保代码块均已正确闭合）。");
  if (unfinishedSteps.length > 0) lines.push(`- 请继续完成剩余步骤（${unfinishedSteps.slice(0, 4).map((s) => s.title).join("、")}）并通过 update_steps 将所有步骤更新为 done；若确实因外部凭据/人工授权阻塞，请在正文中明确说明阻塞原因与需确认事项。`);
  if (parseErrors.length > 0) lines.push("- 请重新输出合法完整的 ```group-actions JSON 数组块；严禁在 JSON 字符串内残留未转义引号，尽量避免在任务字符串中嵌套三反引号代码块。");
  if (unknownActions.length > 0) lines.push(...buildUnknownActionRepairLines(unknownActions, { role: member?.role, member, pluginActionTypes }));
  if (failedActions.length > 0) lines.push(`- 上一轮关键协作动作执行失败（${failedActions.map((a) => `${a.type}: ${a.summary || a.label || "失败"}`).join("；")}）；请核对 [当前群成员] 中的精确标签与参数格式后重新补发正确的 group-actions。`);
  if (missedDispatch && member.role === "moderator") lines.push("- 你在正文中声明已拉入/派发/交接给对应角色，但系统未检测到生效的 group-actions 动作且目标角色并未启动；请立即在末尾补充合法的 ```group-actions JSON 块（invite_role / allocate_roles / handoff）真正唤醒目标角色！");
  if (missedAutomation) lines.push("- 请核对主人本轮的创建指令。时间明确后用 create_automation 提交到 App，指定多个日期时逐个提交 once。仅讨论或信息不足时请说明情况，勿宣称已创建。");
  if (lazyDeferral) lines.push("- 你上一轮将本职改动或验证工作推给用户自行完成（偷懒甩手）；请直接调用工具完成全部剩余代码改动与必要测试并给出实测输出证据，严禁留 TODO/占位/省略或甩给用户；若确实受外部权限/凭据/人工操作阻塞，请明确说明阻塞原因与所需确认事项。");
  lines.push("- 核验与诚实红线：所有补救改动与校验必须基于真实工具核验并完整落地，严禁占位省略（如其余同上）或虚报未运行校验已通过；未覆盖或受阻项须明示。", "- 完成后请给出简洁明确的最终结论。");
  return lines.join("\n");
}

/**
 * Pure completion verification inspector for a collaboration member turn.
 * Returns: { ok, retryable, issues, summary, repairPrompt, unknownActions?, missedAutomation?, lazyDeferral? }
 */
export function inspectTurnCompletion({ member = {}, mode = "", permissionMode = "", chatPermissionMode = "", ownerText = "", turnResult = null, error = null, progress = null, parsedActions = [], actionResults = [], parseErrors = [], abortedByUser = false, chatMembers = [], busyMemberIds = null, cleanText = "", rawResponse = "", knownActionTypes = null, pluginActionTypes = null } = {}) {
  // 0. Explicit manual/user abort: never auto-retry
  if (abortedByUser === true) return { ok: true, retryable: false, issues: [], summary: "已由人工中止，跳过自检续跑", repairPrompt: "" };

  const issues = [];
  let retryable = false;
  let hadError = false;
  let truncated = false;
  let missedDispatch = false;
  let lazyDeferral = false;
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

  const safePluginTypes = Array.isArray(pluginActionTypes) ? pluginActionTypes : pluginActionTypes instanceof Set ? [...pluginActionTypes] : [];
  const unknownActions = error ? [] : detectUnknownGroupActions({ parsedActions: safeActions, actionResults: safeResults, knownActionTypes, role: member?.role, member, pluginActionTypes: safePluginTypes });
  if (unknownActions.length > 0) {
    issues.push(formatUnknownActionIssueText(unknownActions));
    retryable = true;
  }

  for (const r of safeResults) {
    if (!r || typeof r !== "object") continue;
    if (r.type === "create_automation" && r.ok === false) {
      issues.push(`创建定时任务失败：${r.summary || r.label}`);
    }
    if (CRITICAL_ACTION_TYPES.has(r.type) && r.ok === false && r.deduplicated !== true && !isGuardrailPausedAction(r)) {
      failedActions.push(r);
      issues.push(`关键协作动作 ${r.type} 执行失败：${r.summary || r.label || "未知错误"}`);
      retryable = true;
    }
  }

  // Moderator silent missed dispatch detection (ask_user_question exempts all; suggest_next_steps only exempts delegation claims)
  const hasAskUserQuestionOk =
    safeActions.some((a) => ASK_USER_QUESTION_ACTION_TYPES.has(String(a?.type || "").trim())) &&
    !safeResults.some((r) => r && ASK_USER_QUESTION_ACTION_TYPES.has(String(r.type || "").trim()) && r.ok === false);
  const hasSuggestNextSteps = safeActions.some((a) => NEXT_STEPS_ACTION_TYPES.has(String(a?.type || "").trim().toLowerCase()));
  if (!error && member?.role === "moderator" && effectiveClean && !hasAskUserQuestionOk) {
    const prose = getProseClean();
    const claimKind = BLOCKED_OR_WAITING_RE.test(prose) ? "" : classifyModeratorDispatchClaim(prose, chatMembers);
    const hasMissedClaim =
      (claimKind === "strong" && hasRoleOrMemberMention(prose, chatMembers)) ||
      (claimKind === "delegation" && !hasSuggestNextSteps);
    if (hasMissedClaim) {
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

  // Check D: High-confidence lazy deferral detection for execution roles (dev/qa/custom)
  const memberRole = String(member?.role || "").trim().toLowerCase();
  const effectiveMode = String(mode || member?.mode || "").trim().toLowerCase();
  const effectivePermMode =
    String(chatPermissionMode || "").trim().toLowerCase() === "readonly"
      ? "readonly"
      : String(permissionMode || member?.permissionMode || chatPermissionMode || "")
          .trim()
          .toLowerCase();
  if (
    !error &&
    !hadError &&
    !truncated &&
    effectiveMode !== "plan" &&
    effectivePermMode !== "readonly" &&
    LAZY_DEFERRAL_ROLES.has(memberRole) &&
    effectiveClean &&
    !intentionallyHandedOffOrWaiting
  ) {
    const lazySnippet = findLazyDeferralSnippet(getProseClean());
    if (lazySnippet) {
      lazyDeferral = true;
      issues.push(
        `回复存在偷懒甩手（检测到「${lazySnippet}」）：疑似将本职改动或验证工作推给用户自行完成，请直接完成并实测验证或说明真实外部阻塞`,
      );
      retryable = true;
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

  // A repair turn can repeat the full action block, causing duplicate external side effects.
  if (safeResults.some((r) => (r?.type === "create_automation" || r?.type === "send_external_reply") && r.ok)) retryable = false;
  const repairPrompt = retryable
    ? buildRepairPrompt({ member, issues, parseErrors: safeParseErrors, unfinishedSteps, missedDispatch, missedAutomation, lazyDeferral, failedActions, unknownActions, pluginActionTypes: safePluginTypes, hadError, truncated })
    : "";
  return { ok: false, retryable, missedAutomation, lazyDeferral, unknownActions, issues, summary: issues.length === 1 ? issues[0] : `检出 ${issues.length} 项异常：${issues[0]}`, repairPrompt };
}
