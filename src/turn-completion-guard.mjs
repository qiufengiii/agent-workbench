export const DEFAULT_VERIFY_MAX_ATTEMPTS = 2;

const VALID_VERIFICATION_STATUSES = new Set(["idle", "checking", "passed", "retrying", "failed"]);

const CRITICAL_ACTION_TYPES = new Set(["invite_role", "handoff", "allocate_roles"]);
const DISPATCH_ACTION_TYPES = new Set(["invite_role", "handoff", "allocate_roles", "mr_control", "abort_member"]);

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
  const safeResults = Array.isArray(actionResults) ? actionResults : [];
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

    if (!effectiveClean && safeActions.length === 0 && safeParseErrors.length === 0) {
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
  if (!error && progress && progress.source === "steps" && Array.isArray(progress.steps) && progress.steps.length > 0) {
    for (const s of progress.steps) {
      if (!s) continue;
      if (s.status === "active" || s.status === "pending" || s.status === "failed") {
        unfinishedSteps.push(s);
      }
    }
    if (unfinishedSteps.length > 0) {
      const explicitlyWaitingOrBlocked = BLOCKED_OR_WAITING_RE.test(getProseClean());
      if (!explicitlyWaitingOrBlocked) {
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

  for (const r of safeResults) {
    if (!r || typeof r !== "object") continue;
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
      } else {
        summary = `已完成阶段汇报（等待外部确认，${doneCnt}/${progress.totalSteps} 步）`;
      }
    } else if (safeResults.length > 0) {
      const okCnt = safeResults.filter((r) => r.ok).length;
      summary = `结果符合预期（${okCnt}/${safeResults.length} 项协作动作已生效）`;
    }
    return {
      ok: true,
      retryable: false,
      issues: [],
      summary,
      repairPrompt: "",
    };
  }

  const repairPrompt = retryable
    ? buildRepairPrompt({
        member,
        issues,
        parseErrors: safeParseErrors,
        unfinishedSteps,
        missedDispatch,
        failedActions,
        hadError,
        truncated,
      })
    : "";

  return {
    ok: false,
    retryable,
    issues,
    summary: issues.length === 1 ? issues[0] : `检出 ${issues.length} 项异常：${issues[0]}`,
    repairPrompt,
  };
}
