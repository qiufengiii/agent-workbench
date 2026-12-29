export const ROLE_PHASE_TEMPLATES = Object.freeze({
  mr_gateway: Object.freeze(["通知评审", "评审中", "处理意见", "已核准", "已合并"]),
});

const EMPTY_PHASE_TEMPLATE = Object.freeze([]);

const VALID_STEP_STATUSES = new Set(["done", "active", "pending", "skipped", "failed"]);

const READ_SEARCH_TOOLS = new Set([
  "read_file",
  "view_file",
  "list_dir",
  "grep_search",
  "find_by_name",
  "search_web",
  "view_file_outline",
  "view_code_item",
  "read_resource",
  "list_resources",
  "mcp_agy-fast_fast_batch_search",
  "mcp_agy-fast_fast_quick_outline",
  "mcp_agy-fast_fast_read_slices",
]);

const EDIT_WRITE_TOOLS = new Set([
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_file",
  "write_to_file",
  "apply_edits",
]);

const PLAN_STEP_TOOLS = new Set([
  "update_steps",
  "todo_write",
  "todowrite",
  "update_plan",
  "updateplan",
]);

const VERIFY_CMD_RE =
  /(?:^|[\s;&|])(?:node\s+--(?:test|check)|npm\s+(?:run\s+)?(?:test|lint|build|typecheck|check)|pnpm\s+(?:run\s+)?(?:test|lint|build|typecheck|check)|yarn\s+(?:test|lint|build|typecheck|check)|vitest|jest|mocha|pytest|tsc\b|eslint|osacompile|curl\b|playwright|cypress)\b|browser-ctl|WORKBENCH_BROWSER_CTL/i;

const READ_ONLY_CMD_RE =
  /^\s*(?:git\s+(?:status|log|show|branch|rev-parse)|ls\b|cat\b|head\b|tail\b|rg\b|grep\b|find\b|pwd\b|which\b|env\b)/i;

const MR_PREP_CMD_RE =
  /worktree|prepare-mr|git\s+(?:fetch|checkout|worktree)|(?:npm|pnpm|yarn)\s+(?:ci|install)\b/i;

const MR_DIFF_CMD_RE =
  /(?:gh\s+pr|glab\s+mr)\s+(?:view|diff|checks|status|list)|git\s+diff\b/i;

const MR_APPROVE_CMD_RE =
  /(?:gh\s+pr|glab\s+mr)\s+(?:review|comment|merge)|(?:browser-ctl|WORKBENCH_BROWSER_CTL).*(?:核准|approve)/i;

const BROWSER_CMD_RE = /browser-ctl|WORKBENCH_BROWSER_CTL/i;

const QA_DEBUG_CMD_RE =
  /console\s+--level|network\s+--failed|console\b.*error|network\b.*fail/i;

const QA_REPORT_CMD_RE =
  /screenshot\b|register_resource/i;

function normalizeToolKey(toolName) {
  const raw = String(toolName || "").trim().toLowerCase();
  if (!raw) return "";
  const colonIdx = raw.lastIndexOf(":");
  return colonIdx >= 0 ? raw.slice(colonIdx + 1) : raw;
}

export function normalizeStepStatus(rawStatus) {
  const s = String(rawStatus ?? "pending").trim().toLowerCase();
  if (s === "done" || s === "completed" || s === "complete" || s === "finished" || s === "passed" || s === "success") {
    return "done";
  }
  if (
    s === "active" ||
    s === "in_progress" ||
    s === "in-progress" ||
    s === "inprogress" ||
    s === "running" ||
    s === "working" ||
    s === "current"
  ) {
    return "active";
  }
  if (s === "skipped" || s === "skip" || s === "cancelled" || s === "canceled") {
    return "skipped";
  }
  if (s === "failed" || s === "fail" || s === "error" || s === "blocked") {
    return "failed";
  }
  return VALID_STEP_STATUSES.has(s) ? s : "pending";
}

export function normalizePlanSteps(stepsInput) {
  let raw = stepsInput;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      raw = JSON.parse(trimmed);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const title = item.trim();
      if (title) out.push({ title: title.slice(0, 120), status: "pending" });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const title = String(item.title ?? item.content ?? item.step ?? item.label ?? item.name ?? item.text ?? "")
      .replace(/\s+/g, " ")
      .trim();
    if (!title) continue;
    out.push({
      title: title.slice(0, 120),
      status: normalizeStepStatus(item.status ?? item.state ?? "pending"),
    });
  }
  return out;
}

export function getRolePhaseTemplate(role, engine = "agy") {
  if (role === "mr_review" && engine === "mr_gateway") {
    return ROLE_PHASE_TEMPLATES.mr_gateway;
  }
  return EMPTY_PHASE_TEMPLATE;
}

function cleanDetailText(detail) {
  return String(detail || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
}

function buildRemainingSummaryForRunning(steps, activeIdx, remainingSteps, remainingAfterCurrent) {
  if (remainingSteps <= 0) {
    return "步骤已全部完成，正在汇总交付";
  }
  if (remainingAfterCurrent <= 0) {
    return "最后一步，即将完成";
  }
  const afterTitles = [];
  for (let i = 0; i < steps.length; i++) {
    if (i === activeIdx) continue;
    const st = steps[i].status;
    if (st === "done" || st === "skipped") continue;
    afterTitles.push(steps[i].title);
  }
  if (afterTitles.length === 0) {
    return `还差 ${remainingAfterCurrent} 步`;
  }
  const preview =
    afterTitles.length > 3
      ? `${afterTitles.slice(0, 3).join("、")} 等`
      : afterTitles.join("、");
  return `还差 ${remainingAfterCurrent} 步：${preview}`;
}

const _entryCategoryCache = new WeakMap(); // entry -> { kind, toolName, name, rawCommand, target, category }
const _workLogActivityCache = new WeakMap(); // firstEntry -> incremental snapshot

export function classifyWorkLogEntry(entry) {
  if (!entry || typeof entry !== "object") return "other";
  const cached = _entryCategoryCache.get(entry);
  if (
    cached &&
    cached.kind === entry.kind &&
    cached.toolName === entry.toolName &&
    cached.name === entry.name &&
    cached.rawCommand === entry.rawCommand &&
    cached.target === entry.target
  ) {
    return cached.category;
  }

  let category;
  if (entry.kind === "thinking") {
    category = "thinking";
  } else {
    const tool = normalizeToolKey(entry.toolName || entry.name || "");
    if (PLAN_STEP_TOOLS.has(tool)) {
      category = "plan";
    } else if (EDIT_WRITE_TOOLS.has(tool)) {
      category = "edit";
    } else if (READ_SEARCH_TOOLS.has(tool) || tool.startsWith("codegraph_")) {
      category = "read";
    } else if (tool === "run_command") {
      const cmd = String(entry.rawCommand || entry.target || "").trim();
      if (MR_APPROVE_CMD_RE.test(cmd)) category = "mr_approve";
      else if (MR_DIFF_CMD_RE.test(cmd)) category = "mr_diff";
      else if (MR_PREP_CMD_RE.test(cmd)) category = "mr_prep";
      else if (QA_DEBUG_CMD_RE.test(cmd)) category = "qa_debug";
      else if (QA_REPORT_CMD_RE.test(cmd)) category = "qa_report";
      else if (BROWSER_CMD_RE.test(cmd)) category = "browser";
      else if (VERIFY_CMD_RE.test(cmd)) category = "verify";
      else if (READ_ONLY_CMD_RE.test(cmd)) category = "read";
      else category = "exec";
    } else if (tool.includes("browser") || tool.includes("chrome") || tool.includes("cua") || tool.includes("screenshot")) {
      category = "verify";
    } else if (tool.includes("search") || tool.includes("read") || tool.includes("list") || tool.includes("outline")) {
      category = "read";
    } else if (tool.includes("edit") || tool.includes("write")) {
      category = "edit";
    } else {
      category = "exec";
    }
  }

  _entryCategoryCache.set(entry, {
    kind: entry.kind,
    toolName: entry.toolName,
    name: entry.name,
    rawCommand: entry.rawCommand,
    target: entry.target,
    category,
  });
  return category;
}

function makeEmptyActivityCounts() {
  return {
    total: 0,
    tools: 0,
    read: 0,
    edit: 0,
    verify: 0,
    browser: 0,
    exec: 0,
    thinking: 0,
    mr_prep: 0,
    mr_diff: 0,
    mr_approve: 0,
    qa_debug: 0,
    qa_report: 0,
    errors: 0,
  };
}

function cloneActivityCounts(c) {
  return {
    total: c.total,
    tools: c.tools,
    read: c.read,
    edit: c.edit,
    verify: c.verify,
    browser: c.browser,
    exec: c.exec,
    thinking: c.thinking,
    mr_prep: c.mr_prep,
    mr_diff: c.mr_diff,
    mr_approve: c.mr_approve,
    qa_debug: c.qa_debug,
    qa_report: c.qa_report,
    errors: c.errors,
  };
}

function isSnapshotPrefixValid(items, snap) {
  const pLen = snap.prefixLen;
  if (pLen <= 0 || items.length <= pLen) return false;
  if (items[pLen - 1] !== snap.prefixLastRef) return false;
  if (pLen > 2 && items[pLen >> 1] !== snap.prefixMidRef) return false;
  // Verify any previously running entries in the prefix haven't transitioned state/exitCode
  const tracked = snap.prefixRunning;
  for (let i = 0; i < tracked.length; i++) {
    const t = tracked[i];
    const cur = items[t.idx];
    if (cur !== t.ref || cur?.state !== t.state || cur?.exitCode !== t.exitCode) {
      return false;
    }
  }
  const last = items[pLen - 1];
  if (last && (last.state !== snap.prefixLastState || last.exitCode !== snap.prefixLastExitCode)) {
    return false;
  }
  return true;
}

function applyWorkLogItem(counts, item, idx, stateObj) {
  if (!item || typeof item !== "object") return;
  counts.total++;
  const cat = classifyWorkLogEntry(item);
  if (cat === "plan") return;
  if (cat !== "thinking") counts.tools++;
  if (Object.prototype.hasOwnProperty.call(counts, cat)) {
    counts[cat]++;
  }
  if (cat === "edit") stateObj.lastEditIdx = idx;
  if (cat === "verify" || cat === "browser" || cat === "qa_debug" || cat === "qa_report") {
    stateObj.lastVerifyIdx = idx;
  }
  if (item.state === "error" || (typeof item.exitCode === "number" && item.exitCode !== 0)) {
    counts.errors++;
  }
  if (item.kind === "tool" && item.state === "running") {
    stateObj.lastToolRunning = true;
  } else if (item.kind === "tool") {
    stateObj.lastToolRunning = false;
  }
  stateObj.lastCategory = cat;
}

export function classifyWorkLogActivity(workLog = [], lastActivity = "") {
  const items = Array.isArray(workLog) ? workLog : [];
  const len = items.length;
  const firstEntry = len > 0 && items[0] && typeof items[0] === "object" ? items[0] : null;
  const snap = firstEntry ? _workLogActivityCache.get(firstEntry) : null;

  if (snap) {
    // 1. Exact O(1) hit: same length & unchanged tail
    if (
      len === snap.fullLen &&
      items[len - 1] === snap.tailRef &&
      items[len - 1]?.state === snap.tailState &&
      items[len - 1]?.exitCode === snap.tailExitCode &&
      (snap.prefixLen === 0 || isSnapshotPrefixValid(items, snap))
    ) {
      const activityStr = String(lastActivity || "");
      const isResponding =
        !snap.fullLastToolRunning &&
        (/正在思考与生成回复|已完成阶段思考|汇总|总结|交付/.test(activityStr) ||
          (snap.fullLastCategory === "thinking" && snap.fullCounts.tools >= 2));
      return {
        counts: cloneActivityCounts(snap.fullCounts),
        lastCategory: snap.fullLastCategory,
        lastEditIdx: snap.fullLastEditIdx,
        lastVerifyIdx: snap.fullLastVerifyIdx,
        lastToolRunning: snap.fullLastToolRunning,
        isResponding,
      };
    }

    // 2. Hot append O(1) fast path: exactly 1 new item appended and previous tail didn't change state
    if (
      len === snap.fullLen + 1 &&
      items[snap.fullLen - 1] === snap.tailRef &&
      items[snap.fullLen - 1]?.state === snap.tailState &&
      items[snap.fullLen - 1]?.exitCode === snap.tailExitCode &&
      (snap.prefixLen === 0 || isSnapshotPrefixValid(items, snap))
    ) {
      const prevTail = snap.tailRef;
      // Advance prefix in place to include previous tail
      const pState = {
        lastCategory: snap.fullLastCategory,
        lastEditIdx: snap.fullLastEditIdx,
        lastVerifyIdx: snap.fullLastVerifyIdx,
        lastToolRunning: snap.fullLastToolRunning,
      };
      // fullCounts becomes the new prefixCounts!
      snap.prefixLen = snap.fullLen;
      snap.prefixLastRef = prevTail;
      snap.prefixMidRef = snap.prefixLen > 2 ? items[snap.prefixLen >> 1] : null;
      snap.prefixLastState = prevTail?.state;
      snap.prefixLastExitCode = prevTail?.exitCode;
      snap.prefixCounts = cloneActivityCounts(snap.fullCounts);
      snap.prefixLastCategory = pState.lastCategory;
      snap.prefixLastEditIdx = pState.lastEditIdx;
      snap.prefixLastVerifyIdx = pState.lastVerifyIdx;
      snap.prefixLastToolRunning = pState.lastToolRunning;
      if (prevTail?.kind === "tool" && prevTail?.state === "running") {
        snap.prefixRunning.push({
          idx: snap.fullLen - 1,
          ref: prevTail,
          state: prevTail.state,
          exitCode: prevTail.exitCode,
        });
      }

      // Apply only the 1 new tail item into snap.fullCounts
      const newTail = items[len - 1];
      applyWorkLogItem(snap.fullCounts, newTail, len - 1, pState);
      snap.fullLen = len;
      snap.tailRef = newTail;
      snap.tailState = newTail?.state;
      snap.tailExitCode = newTail?.exitCode;
      snap.fullLastCategory = pState.lastCategory;
      snap.fullLastEditIdx = pState.lastEditIdx;
      snap.fullLastVerifyIdx = pState.lastVerifyIdx;
      snap.fullLastToolRunning = pState.lastToolRunning;

      const activityStr = String(lastActivity || "");
      const isResponding =
        !pState.lastToolRunning &&
        (/正在思考与生成回复|已完成阶段思考|汇总|总结|交付/.test(activityStr) ||
          (pState.lastCategory === "thinking" && snap.fullCounts.tools >= 2));
      return {
        counts: cloneActivityCounts(snap.fullCounts),
        lastCategory: pState.lastCategory,
        lastEditIdx: pState.lastEditIdx,
        lastVerifyIdx: pState.lastVerifyIdx,
        lastToolRunning: pState.lastToolRunning,
        isResponding,
      };
    }
  }

  // 3. General incremental or full path
  let counts;
  const st = {
    lastCategory: "",
    lastEditIdx: -1,
    lastVerifyIdx: -1,
    lastToolRunning: false,
  };
  let startIdx = 0;
  let runningInPrefix = [];

  if (snap && snap.prefixLen > 0 && snap.prefixLen < len && isSnapshotPrefixValid(items, snap)) {
    counts = cloneActivityCounts(snap.prefixCounts);
    st.lastCategory = snap.prefixLastCategory;
    st.lastEditIdx = snap.prefixLastEditIdx;
    st.lastVerifyIdx = snap.prefixLastVerifyIdx;
    st.lastToolRunning = snap.prefixLastToolRunning;
    runningInPrefix = snap.prefixRunning.slice();
    startIdx = snap.prefixLen;
  } else {
    counts = makeEmptyActivityCounts();
  }

  let prefixCounts = null;
  let prefixLastCategory = "";
  let prefixLastEditIdx = -1;
  let prefixLastVerifyIdx = -1;
  let prefixLastToolRunning = false;
  let prefixRunning = null;

  for (let i = startIdx; i < len; i++) {
    if (i === len - 1 && len > 1) {
      prefixCounts = cloneActivityCounts(counts);
      prefixLastCategory = st.lastCategory;
      prefixLastEditIdx = st.lastEditIdx;
      prefixLastVerifyIdx = st.lastVerifyIdx;
      prefixLastToolRunning = st.lastToolRunning;
      prefixRunning = runningInPrefix.slice();
    }

    const item = items[i];
    applyWorkLogItem(counts, item, i, st);
    if (i < len - 1 && item?.kind === "tool" && item?.state === "running") {
      runningInPrefix.push({ idx: i, ref: item, state: item.state, exitCode: item.exitCode });
    }
  }

  if (firstEntry && len >= 1) {
    const pLen = len - 1;
    const pLast = pLen > 0 ? items[pLen - 1] : null;
    const tail = items[len - 1];
    const hasPrefixSnap = pLen > 0 && prefixCounts !== null;
    _workLogActivityCache.set(firstEntry, {
      prefixLen: hasPrefixSnap ? pLen : 0,
      prefixLastRef: hasPrefixSnap ? pLast : null,
      prefixMidRef: hasPrefixSnap && pLen > 2 ? items[pLen >> 1] : null,
      prefixLastState: hasPrefixSnap ? pLast?.state : undefined,
      prefixLastExitCode: hasPrefixSnap ? pLast?.exitCode : undefined,
      prefixCounts: hasPrefixSnap ? prefixCounts : makeEmptyActivityCounts(),
      prefixLastCategory: hasPrefixSnap ? prefixLastCategory : "",
      prefixLastEditIdx: hasPrefixSnap ? prefixLastEditIdx : -1,
      prefixLastVerifyIdx: hasPrefixSnap ? prefixLastVerifyIdx : -1,
      prefixLastToolRunning: hasPrefixSnap ? prefixLastToolRunning : false,
      prefixRunning: hasPrefixSnap ? prefixRunning || [] : [],
      fullLen: len,
      tailRef: tail,
      tailState: tail?.state,
      tailExitCode: tail?.exitCode,
      fullCounts: cloneActivityCounts(counts),
      fullLastCategory: st.lastCategory,
      fullLastEditIdx: st.lastEditIdx,
      fullLastVerifyIdx: st.lastVerifyIdx,
      fullLastToolRunning: st.lastToolRunning,
    });
  }

  const activityStr = String(lastActivity || "");
  const isResponding =
    !st.lastToolRunning &&
    (/正在思考与生成回复|已完成阶段思考|汇总|总结|交付/.test(activityStr) ||
      (st.lastCategory === "thinking" && counts.tools >= 2));

  return {
    counts,
    lastCategory: st.lastCategory,
    lastEditIdx: st.lastEditIdx,
    lastVerifyIdx: st.lastVerifyIdx,
    lastToolRunning: st.lastToolRunning,
    isResponding,
  };
}

function buildStepsFromTemplate(template, activeIdx, mode = "running") {
  return template.map((title, idx) => {
    if (mode === "done") return { title, status: "done" };
    if (mode === "queued") return { title, status: "pending" };
    if (idx < activeIdx) return { title, status: "done" };
    if (idx === activeIdx) return { title, status: mode === "error" || mode === "aborted" ? "failed" : "active" };
    return { title, status: "pending" };
  });
}

function computeMrGatewayProgress({ memberStatus = "reviewing", mr = null, pairedDevBusy = false, now = Date.now() } = {}) {
  const template = ROLE_PHASE_TEMPLATES.mr_gateway;
  const totalSteps = template.length;
  const st = String(memberStatus || "reviewing").toLowerCase();
  const checkpoints = mr?.checkpointsSummary || null;
  const allPass = Boolean(checkpoints?.allPass);
  const approvedUsers = Array.isArray(checkpoints?.approvedUsers) ? checkpoints.approvedUsers : [];
  const round = Number(mr?.round || 0);
  const hasReviewer = Boolean(
    mr?.currentReviewer?.name ||
      mr?.currentReviewer?.userId ||
      mr?.currentReviewer?.id ||
      (mr?.currentReviewer &&
        typeof mr.currentReviewer === "object" &&
        Object.entries(mr.currentReviewer).some(([k, v]) => /userid$/i.test(k) && Boolean(v))),
  );
  const hasNotified = hasReviewer || (Array.isArray(mr?.sentGroupMsgIds) && mr.sentGroupMsgIds.length > 0);
  const reviewerName = mr?.currentReviewer?.name || "";

  if (st === "merged") {
    const steps = buildStepsFromTemplate(template, totalSteps - 1, "done");
    return {
      percent: 100,
      source: "mr",
      status: "done",
      currentStepIndex: totalSteps,
      totalSteps,
      completedSteps: totalSteps,
      remainingSteps: 0,
      remainingAfterCurrent: 0,
      currentStepTitle: template[totalSteps - 1],
      currentDetail: mr?.targetBranch ? `已合入 ${mr.targetBranch}` : "MR 已合并",
      remainingSummary: `已完成全部 ${totalSteps} 步`,
      steps,
      updatedAt: now,
    };
  }

  if (st === "closed") {
    const reachedIdx = allPass ? 3 : round > 0 ? 2 : hasNotified ? 1 : 0;
    const steps = buildStepsFromTemplate(template, reachedIdx, "aborted");
    const completedSteps = reachedIdx;
    const remainingSteps = Math.max(0, totalSteps - completedSteps);
    return {
      percent: Math.round((reachedIdx / totalSteps) * 100),
      source: "mr",
      status: "aborted",
      currentStepIndex: reachedIdx + 1,
      totalSteps,
      completedSteps,
      remainingSteps,
      remainingAfterCurrent: Math.max(0, remainingSteps - 1),
      currentStepTitle: template[reachedIdx],
      currentDetail: "MR 已关闭，结束监听",
      remainingSummary: "MR 已关闭",
      steps,
      updatedAt: now,
    };
  }

  let activeIdx = 0;
  let percent = 15;
  let detail = "等待通知评审人";

  if (st === "merging") {
    activeIdx = 4;
    percent = 92;
    detail = "正在执行 MR 合并...";
  } else if (allPass) {
    activeIdx = 3;
    percent = 84;
    detail = approvedUsers.length ? `已核准（${approvedUsers.join("、")}），等待合并` : "全部卡点通过，等待合并";
  } else if (st === "fixing" || pairedDevBusy) {
    activeIdx = 2;
    percent = 58;
    detail = round > 0 ? `第 ${round} 轮评审意见处理中` : "研发正在处理评审意见";
  } else if (st === "reviewing" && hasNotified) {
    activeIdx = 1;
    percent = round > 0 ? 48 : 35;
    detail = reviewerName
      ? `${reviewerName} 评审中${round > 0 ? `（第 ${round + 1} 轮复审）` : ""}`
      : "等待评审反馈";
  } else if (st === "queued" || st === "preparing") {
    activeIdx = 0;
    percent = 12;
    detail = "正在准备 MR 评审通知";
  } else {
    activeIdx = hasNotified ? 1 : 0;
    percent = hasNotified ? 35 : 15;
    detail = reviewerName ? `待通知 ${reviewerName}` : "待分派评审人";
  }

  if (st === "failed") {
    const steps = buildStepsFromTemplate(template, activeIdx, "error");
    const completedSteps = activeIdx;
    const remainingSteps = Math.max(0, totalSteps - completedSteps);
    const remainingAfterCurrent = Math.max(0, remainingSteps - 1);
    return {
      percent,
      source: "mr",
      status: "error",
      currentStepIndex: activeIdx + 1,
      totalSteps,
      completedSteps,
      remainingSteps,
      remainingAfterCurrent,
      currentStepTitle: template[activeIdx],
      currentDetail: cleanDetailText(mr?.lastError || "评审跟进受阻"),
      remainingSummary: `受阻于「${template[activeIdx]}」，还差 ${remainingSteps} 步`,
      steps,
      updatedAt: now,
    };
  }

  const isPaused = st === "paused";
  const steps = buildStepsFromTemplate(template, activeIdx, "running");
  const completedSteps = activeIdx;
  const remainingSteps = Math.max(0, totalSteps - completedSteps);
  const remainingAfterCurrent = Math.max(0, remainingSteps - 1);
  return {
    percent,
    source: "mr",
    status: isPaused ? "idle" : "running",
    currentStepIndex: activeIdx + 1,
    totalSteps,
    completedSteps,
    remainingSteps,
    remainingAfterCurrent,
    currentStepTitle: template[activeIdx],
    currentDetail: isPaused ? `已暂停自动跟进（${detail}）` : detail,
    remainingSummary: buildRemainingSummaryForRunning(steps, activeIdx, remainingSteps, remainingAfterCurrent),
    steps,
    updatedAt: now,
  };
}

function computeFromChecklist({
  steps: normalizedSteps,
  terminalState = "",
  lastActivity = "",
  detail = "",
  prevProgress = null,
  now = Date.now(),
}) {
  const totalSteps = normalizedSteps.length;

  if (terminalState === "done") {
    const doneSteps = normalizedSteps.map((s) => ({ title: s.title, status: "done" }));
    return {
      percent: 100,
      source: "steps",
      status: "done",
      currentStepIndex: totalSteps,
      totalSteps,
      completedSteps: totalSteps,
      remainingSteps: 0,
      remainingAfterCurrent: 0,
      currentStepTitle: doneSteps[totalSteps - 1].title,
      currentDetail: cleanDetailText(detail || "已完成"),
      remainingSummary: `已完成全部 ${totalSteps} 步`,
      steps: doneSteps,
      updatedAt: now,
    };
  }

  if (terminalState === "error" || terminalState === "aborted") {
    const outSteps = normalizedSteps.map((s) => ({ ...s }));
    let stopIdx = outSteps.findIndex((s) => s.status === "active");
    if (stopIdx < 0) stopIdx = outSteps.findIndex((s) => s.status === "failed");
    if (stopIdx < 0) stopIdx = outSteps.findIndex((s) => s.status === "pending");
    if (stopIdx < 0) stopIdx = totalSteps - 1;
    outSteps[stopIdx].status = "failed";

    const completedSteps = outSteps.filter((s) => s.status === "done" || s.status === "skipped").length;
    const remainingSteps = Math.max(0, totalSteps - completedSteps);
    const remainingAfterCurrent = Math.max(0, remainingSteps - 1);
    const fallbackPct = Math.min(96, Math.round((completedSteps / totalSteps) * 100));
    const prevPct =
      prevProgress &&
      prevProgress.source === "steps" &&
      typeof prevProgress.percent === "number" &&
      prevProgress.percent > 0 &&
      prevProgress.percent < 100
        ? Math.min(96, Math.round(prevProgress.percent))
        : fallbackPct;

    return {
      percent: Math.max(fallbackPct, prevPct),
      source: "steps",
      status: terminalState,
      currentStepIndex: stopIdx + 1,
      totalSteps,
      completedSteps,
      remainingSteps,
      remainingAfterCurrent,
      currentStepTitle: outSteps[stopIdx].title,
      currentDetail: cleanDetailText(detail || lastActivity || (terminalState === "aborted" ? "已中止" : "执行失败")),
      remainingSummary:
        terminalState === "aborted"
          ? `已中止于「${outSteps[stopIdx].title}」，还差 ${remainingSteps} 步`
          : `中断于「${outSteps[stopIdx].title}」，还差 ${remainingSteps} 步`,
      steps: outSteps,
      updatedAt: now,
    };
  }

  // Running state with explicit checklist
  const outSteps = normalizedSteps.map((s) => ({ ...s }));
  const completedSteps = outSteps.filter((s) => s.status === "done" || s.status === "skipped").length;
  let activeIdx = outSteps.findIndex((s) => s.status === "active");
  if (activeIdx < 0) {
    activeIdx = outSteps.findIndex((s) => s.status === "pending");
  }
  const hasActive = activeIdx >= 0;
  if (hasActive && outSteps[activeIdx].status === "pending") {
    outSteps[activeIdx].status = "active";
  }

  const rawPercent = Math.round(((completedSteps + (hasActive ? 0.45 : 0)) / totalSteps) * 100);
  const percent = Math.min(96, Math.max(5, rawPercent));
  const currentStepIndex = hasActive ? activeIdx + 1 : totalSteps;
  const currentStepTitle = hasActive ? outSteps[activeIdx].title : outSteps[totalSteps - 1].title;
  const remainingSteps = Math.max(0, totalSteps - completedSteps);
  const remainingAfterCurrent = hasActive ? Math.max(0, remainingSteps - 1) : 0;

  return {
    percent,
    source: "steps",
    status: "running",
    currentStepIndex,
    totalSteps,
    completedSteps,
    remainingSteps,
    remainingAfterCurrent,
    currentStepTitle,
    currentDetail: cleanDetailText(detail || lastActivity || currentStepTitle),
    remainingSummary: buildRemainingSummaryForRunning(outSteps, activeIdx, remainingSteps, remainingAfterCurrent),
    steps: outSteps,
    updatedAt: now,
  };
}

function createIdleProgress() {
  return {
    percent: 0,
    source: "idle",
    status: "idle",
    currentStepIndex: 0,
    totalSteps: 0,
    completedSteps: 0,
    remainingSteps: 0,
    remainingAfterCurrent: 0,
    currentStepTitle: "",
    currentDetail: "",
    remainingSummary: "",
    steps: [],
    updatedAt: 0,
  };
}

const LEGACY_PHASE_TITLES = new Set([
  "准备上下文", "勘察代码", "编写修改", "自测检查", "汇总交付",
  "准备环境", "路径探索", "实测验证", "异常排查", "输出报告",
  "准备分支", "拉取 Diff", "深度审查", "结论核准",
  "调研分析", "执行任务",
]);

function scrubLegacyPhaseDetail(progress) {
  const detail = String(progress?.currentDetail || "").trim();
  if (!detail) return "";
  const title = String(progress?.currentStepTitle || "").trim();
  if (title && detail === title) return "";
  if (LEGACY_PHASE_TITLES.has(detail)) return "";
  return detail;
}

function computeActivityProgress({
  status = "running",
  lastActivity = "",
  detail = "",
  pendingCount = 0,
  now = Date.now(),
} = {}) {
  let currentDetail = "";
  if (status === "queued") {
    currentDetail = cleanDetailText(
      detail || (pendingCount > 0 ? `排队等待处理（${pendingCount} 条待处理）` : "排队等待处理"),
    );
  } else if (status === "done") {
    currentDetail = cleanDetailText(detail || "已完成");
  } else if (status === "aborted") {
    currentDetail = cleanDetailText(detail || lastActivity || "已中止");
  } else if (status === "error") {
    currentDetail = cleanDetailText(detail || lastActivity || "执行失败");
  } else if (status === "idle") {
    currentDetail = cleanDetailText(detail);
  } else {
    currentDetail = cleanDetailText(detail || lastActivity || "正在思考…");
  }
  return {
    percent: null,
    source: "activity",
    status,
    currentStepIndex: 0,
    totalSteps: 0,
    completedSteps: 0,
    remainingSteps: 0,
    remainingAfterCurrent: 0,
    currentStepTitle: "",
    currentDetail,
    remainingSummary: "",
    steps: [],
    updatedAt: now,
  };
}

/**
 * Downgrade legacy persisted/in-flight `source: "phase"` snapshots for non-mr_gateway roles.
 */
export function sanitizeMemberProgress(progress, { role = "custom", engine = "agy", now = Date.now() } = {}) {
  if (!progress || typeof progress !== "object") return null;
  const isMrGateway = role === "mr_review" && engine === "mr_gateway";
  if (!isMrGateway && progress.source === "phase") {
    const st = String(progress.status || "idle").toLowerCase();
    if (st === "idle") return createIdleProgress();
    return computeActivityProgress({
      status: st,
      detail: scrubLegacyPhaseDetail(progress),
      now: progress.updatedAt || now,
    });
  }
  return {
    ...progress,
    steps: Array.isArray(progress.steps) ? progress.steps.map((s) => ({ ...s })) : [],
  };
}

/**
 * Pure progress computation for any collaboration chat member.
 * Only `mr_review` with `engine === "mr_gateway"` uses MR lifecycle phase mapping;
 * all LLM roles use explicit `planSteps` (`source: "steps"`) or real `activity` (`source: "activity"`).
 */
export function computeMemberProgress({
  role = "custom",
  engine = "agy",
  memberStatus = "idle",
  busy = false,
  inTurn = false,
  depsWarming = false, // eslint-disable-line no-unused-vars
  lastActivity = "",
  detail = "",
  workLog = [], // eslint-disable-line no-unused-vars
  planSteps = null,
  prevProgress = null,
  pendingCount = 0,
  terminalState = "",
  mr = null,
  pairedDevBusy = false,
  now = Date.now(),
} = {}) {
  // 1. Author MR gateway member maps directly from MR lifecycle status
  if (role === "mr_review" && engine === "mr_gateway") {
    return computeMrGatewayProgress({ memberStatus, mr, pairedDevBusy, now });
  }

  const normalizedSteps = normalizePlanSteps(planSteps);
  const isRunning = Boolean(busy || inTurn) && !terminalState;

  // 2. Explicit terminal transition (done / error / aborted)
  if (terminalState === "done" || terminalState === "error" || terminalState === "aborted") {
    if (normalizedSteps.length > 0) {
      return computeFromChecklist({
        steps: normalizedSteps,
        terminalState,
        lastActivity,
        detail,
        prevProgress,
        now,
      });
    }
    return computeActivityProgress({
      status: terminalState,
      lastActivity,
      detail,
      now,
    });
  }

  // 3. Actively running
  if (isRunning) {
    if (normalizedSteps.length > 0) {
      return computeFromChecklist({
        steps: normalizedSteps,
        terminalState: "",
        lastActivity,
        detail,
        prevProgress,
        now,
      });
    }
    return computeActivityProgress({
      status: "running",
      lastActivity,
      detail,
      now,
    });
  }

  // 4. Not running, but has queued work waiting to execute
  if (Number(pendingCount) > 0) {
    return computeActivityProgress({
      status: "queued",
      lastActivity,
      detail,
      pendingCount: Number(pendingCount),
      now,
    });
  }

  // 5. Idle — preserve last terminal progress snapshot if one exists (done/error/aborted)
  if (
    prevProgress &&
    typeof prevProgress === "object" &&
    (prevProgress.status === "done" || prevProgress.status === "error" || prevProgress.status === "aborted")
  ) {
    return sanitizeMemberProgress(prevProgress, { role, engine, now });
  }

  // 6. Never-run fresh idle member
  return createIdleProgress();
}

/**
 * Concise inline summary for moderator context snapshot `[当前群成员]`.
 * Example (explicit planSteps / mr_gateway): `49% · 第3/5步: 接入事件推送, 还差2步`
 */
export function formatProgressInlineSummary(progress) {
  progress = sanitizeMemberProgress(progress);
  if (!progress) return "";
  if (progress.source === "idle" || progress.status === "idle") {
    if (progress.source === "mr" && progress.totalSteps > 0) {
      return `${progress.percent}% · 第${progress.currentStepIndex}/${progress.totalSteps}步: ${progress.currentStepTitle} (已暂停)`;
    }
    return "";
  }
  if (progress.source === "activity" || Number(progress.totalSteps || 0) <= 0) {
    if (progress.status === "queued") return "排队中";
    if (progress.status === "done") return "";
    if (progress.status === "running") {
      return cleanDetailText(progress.currentDetail || "");
    }
    if (progress.status === "error") {
      const detail = cleanDetailText(progress.currentDetail || "");
      return detail && detail !== "执行失败" ? `执行失败: ${detail}` : "执行失败";
    }
    if (progress.status === "aborted") {
      const detail = cleanDetailText(progress.currentDetail || "");
      return detail && detail !== "已中止" ? `已中止: ${detail}` : "已中止";
    }
    return "";
  }
  if (progress.status === "queued") {
    return "0% · 排队中";
  }
  if (progress.status === "done") {
    return `100% · 已完成全部${progress.totalSteps}步`;
  }
  if (progress.status === "error") {
    return `${progress.percent}% · 中断于第${progress.currentStepIndex}/${progress.totalSteps}步: ${progress.currentStepTitle}`;
  }
  if (progress.status === "aborted") {
    return `${progress.percent}% · 已中止于第${progress.currentStepIndex}/${progress.totalSteps}步: ${progress.currentStepTitle}`;
  }
  const remainPart =
    progress.remainingAfterCurrent > 0
      ? `, 还差${progress.remainingAfterCurrent}步`
      : ", 最后一步";
  return `${progress.percent}% · 第${progress.currentStepIndex}/${progress.totalSteps}步: ${progress.currentStepTitle}${remainPart}`;
}
