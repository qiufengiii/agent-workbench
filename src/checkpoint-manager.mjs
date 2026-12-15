import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sanitizeChatId, writeJsonAtomic } from "./chat-store.mjs";

export const MAX_CHECKPOINTS_PER_CHAT = 50;

const EMPTY_TREE_HASH = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MAX_PATCH_BYTES = 512 * 1024;
const GIT_TIMEOUT_MS = 30_000;

function runGit(args, { cwd, env = process.env, timeoutMs = GIT_TIMEOUT_MS, maxBuffer = 16 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        env,
        timeout: timeoutMs,
        maxBuffer,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        if (err) {
          const wrapped = new Error(
            `git ${args.slice(0, 3).join(" ")} failed: ${String(stderr || err.message || "").trim()}`,
          );
          wrapped.code = err.code;
          wrapped.stdout = String(stdout || "");
          wrapped.stderr = String(stderr || "");
          reject(wrapped);
          return;
        }
        resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
      },
    );
  });
}

function makeTempIndexPath(prefix = "workbench-cp-idx") {
  // Important: do NOT create the file beforehand — Git requires a non-existent path when initializing a fresh index.
  return path.join(os.tmpdir(), `${prefix}-${process.pid}-${crypto.randomBytes(8).toString("hex")}`);
}

function cleanupFileQuietly(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // Ignore cleanup error
  }
}

function parseNullDelimitedPaths(raw) {
  if (!raw) return [];
  return String(raw)
    .split("\0")
    .map((p) => p.trim())
    .filter(Boolean);
}

function safeResolveRepoPath(repoRoot, relPath) {
  const cleanRel = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleanRel || cleanRel === ".git" || cleanRel.startsWith(".git/")) return "";
  const root = path.resolve(repoRoot);
  const abs = path.resolve(root, cleanRel);
  if (abs === root || !abs.startsWith(root + path.sep)) return "";
  return abs;
}

function pruneEmptyParentDirs(filePath, repoRoot) {
  const root = path.resolve(repoRoot);
  let dir = path.dirname(filePath);
  while (dir && dir !== root && dir.startsWith(root + path.sep)) {
    try {
      const entries = fs.readdirSync(dir);
      if (entries.length > 0) break;
      fs.rmdirSync(dir);
    } catch {
      break;
    }
    dir = path.dirname(dir);
  }
}

async function detectGitRepo(cwd) {
  const cleanCwd = String(cwd || "").trim();
  if (!cleanCwd || !fs.existsSync(cleanCwd)) {
    return { isGitRepo: false, repoRoot: "", headCommit: "", branch: "" };
  }
  try {
    const top = await runGit(["rev-parse", "--show-toplevel"], { cwd: cleanCwd });
    const repoRoot = top.stdout.trim();
    if (!repoRoot) return { isGitRepo: false, repoRoot: "", headCommit: "", branch: "" };

    let headCommit = "";
    try {
      const head = await runGit(["rev-parse", "--verify", "HEAD"], { cwd: repoRoot });
      headCommit = head.stdout.trim();
    } catch {
      headCommit = "";
    }

    let branch = "";
    try {
      const br = await runGit(["symbolic-ref", "--short", "HEAD"], { cwd: repoRoot });
      branch = br.stdout.trim();
    } catch {
      try {
        const br2 = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoRoot });
        branch = br2.stdout.trim();
      } catch {
        branch = "";
      }
    }
    return { isGitRepo: true, repoRoot, headCommit, branch };
  } catch {
    return { isGitRepo: false, repoRoot: "", headCommit: "", branch: "" };
  }
}

async function writeWorkingTreeObject(repoRoot) {
  const tmpIndexPath = makeTempIndexPath("workbench-cp-write");
  const env = { ...process.env, GIT_INDEX_FILE: tmpIndexPath };
  try {
    await runGit(["-c", "core.quotepath=false", "add", "-A"], { cwd: repoRoot, env });
    const res = await runGit(["write-tree"], { cwd: repoRoot, env });
    return res.stdout.trim();
  } finally {
    cleanupFileQuietly(tmpIndexPath);
  }
}

async function listTreeFiles(repoRoot, treeHash) {
  if (!treeHash || treeHash === EMPTY_TREE_HASH) return [];
  const res = await runGit(["-c", "core.quotepath=false", "ls-tree", "-r", "-z", "--name-only", treeHash], {
    cwd: repoRoot,
  });
  return parseNullDelimitedPaths(res.stdout);
}

async function collectChangedFilesAndPatch(repoRoot, headCommit, treeHash) {
  let changedFiles = [];
  let patch = "";
  try {
    if (headCommit) {
      const nameRes = await runGit(
        ["-c", "core.quotepath=false", "diff", "--name-status", "-z", headCommit, treeHash],
        { cwd: repoRoot },
      );
      const parts = nameRes.stdout.split("\0").filter((s) => s !== "");
      for (let i = 0; i + 1 < parts.length; i += 2) {
        const status = parts[i];
        const filePath = parts[i + 1];
        if (filePath) changedFiles.push({ status, path: filePath });
      }
      const patchRes = await runGit(
        ["-c", "core.quotepath=false", "diff", "--no-color", headCommit, treeHash],
        { cwd: repoRoot },
      );
      patch = patchRes.stdout.length > MAX_PATCH_BYTES
        ? `${patchRes.stdout.slice(0, MAX_PATCH_BYTES)}\n... [patch truncated at ${MAX_PATCH_BYTES} bytes]\n`
        : patchRes.stdout;
    } else {
      const files = await listTreeFiles(repoRoot, treeHash);
      changedFiles = files.map((p) => ({ status: "A", path: p }));
    }
  } catch {
    // Non-fatal: treeHash alone is sufficient for exact restore
  }
  return { changedFiles, patch };
}

export class CheckpointManager {
  constructor({ stateDir = path.join(process.cwd(), "state"), maxPerChat = MAX_CHECKPOINTS_PER_CHAT } = {}) {
    this.stateDir = path.resolve(stateDir);
    this.checkpointsRoot = path.join(this.stateDir, "checkpoints");
    this.maxPerChat = Math.max(1, Number(maxPerChat) || MAX_CHECKPOINTS_PER_CHAT);
    this._seq = 0;
  }

  _chatDir(chatId) {
    return path.join(this.checkpointsRoot, sanitizeChatId(chatId));
  }

  _indexPath(chatId) {
    return path.join(this._chatDir(chatId), "index.json");
  }

  _readIndex(chatId) {
    const idxPath = this._indexPath(chatId);
    if (!fs.existsSync(idxPath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(idxPath, "utf8"));
      return Array.isArray(parsed?.items) ? parsed.items : Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  _writeIndex(chatId, items) {
    const idxPath = this._indexPath(chatId);
    writeJsonAtomic(idxPath, { version: 1, chatId: String(chatId), updatedAt: Date.now(), items });
  }

  async captureSnapshot({
    chatId,
    turnId = "",
    messageId = "",
    memberId = "",
    memberLabel = "",
    cwd = "",
    summary = "",
    kind = "turn",
    parentCheckpointId = "",
  } = {}) {
    const cleanChatId = String(chatId || "").trim();
    if (!cleanChatId) {
      throw new Error("captureSnapshot requires a non-empty chatId");
    }

    const now = Date.now();
    const seq = ++this._seq;
    const id = `cp_${now}_${seq}`;
    const cleanCwd = String(cwd || "").trim();
    const chatDir = this._chatDir(cleanChatId);
    fs.mkdirSync(chatDir, { recursive: true });

    const gitInfo = await detectGitRepo(cleanCwd);
    let treeHash = "";
    let changedFiles = [];
    let patchFile = "";

    if (gitInfo.isGitRepo && gitInfo.repoRoot) {
      treeHash = await writeWorkingTreeObject(gitInfo.repoRoot);
      const diffInfo = await collectChangedFilesAndPatch(gitInfo.repoRoot, gitInfo.headCommit, treeHash);
      changedFiles = diffInfo.changedFiles;
      if (diffInfo.patch) {
        patchFile = `${id}.patch`;
        fs.writeFileSync(path.join(chatDir, patchFile), diffInfo.patch, "utf8");
      }
    }

    const record = {
      id,
      seq,
      chatId: cleanChatId,
      turnId: String(turnId || "").trim(),
      messageId: String(messageId || "").trim(),
      memberId: String(memberId || "").trim(),
      memberLabel: String(memberLabel || "").trim(),
      kind: String(kind || "turn").trim(),
      parentCheckpointId: String(parentCheckpointId || "").trim(),
      summary: String(summary || "").trim().slice(0, 300),
      cwd: cleanCwd,
      repoRoot: gitInfo.repoRoot,
      isGitRepo: gitInfo.isGitRepo,
      canRewind: Boolean(gitInfo.isGitRepo && treeHash),
      branch: gitInfo.branch,
      headCommit: gitInfo.headCommit,
      treeHash,
      changedFilesCount: changedFiles.length,
      changedFiles: changedFiles.slice(0, 200),
      patchFile,
      createdAt: now,
    };

    const items = this._readIndex(cleanChatId);
    items.push(record);

    // Enforce maxPerChat limit (default 50) by pruning oldest snapshots & their patch files
    if (items.length > this.maxPerChat) {
      const removed = items.splice(0, items.length - this.maxPerChat);
      for (const old of removed) {
        if (old?.patchFile) {
          cleanupFileQuietly(path.join(chatDir, old.patchFile));
        }
      }
    }

    this._writeIndex(cleanChatId, items);
    return structuredClone(record);
  }

  listCheckpoints(chatId) {
    const cleanChatId = String(chatId || "").trim();
    if (!cleanChatId) return [];
    const items = this._readIndex(cleanChatId);
    return items
      .slice()
      .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0) || (Number(b.seq) || 0) - (Number(a.seq) || 0))
      .map((item) => structuredClone(item));
  }

  getCheckpoint(chatId, checkpointId, { includePatch = false } = {}) {
    const cleanChatId = String(chatId || "").trim();
    const cleanCpId = String(checkpointId || "").trim();
    if (!cleanChatId || !cleanCpId) return null;
    const items = this._readIndex(cleanChatId);
    const found = items.find((item) => item && item.id === cleanCpId);
    if (!found) return null;
    const copy = structuredClone(found);
    if (includePatch && copy.patchFile) {
      const p = path.join(this._chatDir(cleanChatId), copy.patchFile);
      copy.patch = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
    }
    return copy;
  }

  async rewindCode(chatId, checkpointId) {
    const cleanChatId = String(chatId || "").trim();
    const cleanCpId = String(checkpointId || "").trim();
    const cp = this.getCheckpoint(cleanChatId, cleanCpId);
    if (!cp) {
      const err = new Error(`Checkpoint not found: ${cleanCpId}`);
      err.statusCode = 404;
      throw err;
    }
    if (!cp.isGitRepo || !cp.treeHash || !cp.repoRoot) {
      const err = new Error(`Checkpoint ${cleanCpId} does not contain a restorable Git tree snapshot`);
      err.statusCode = 400;
      throw err;
    }
    if (!fs.existsSync(cp.repoRoot)) {
      const err = new Error(`Target repository directory no longer exists: ${cp.repoRoot}`);
      err.statusCode = 400;
      throw err;
    }

    // Verify target tree object still exists in Git ODB before modifying anything
    try {
      const check = await runGit(["cat-file", "-t", cp.treeHash], { cwd: cp.repoRoot });
      if (check.stdout.trim() !== "tree") {
        throw new Error(`Object ${cp.treeHash} is not a tree`);
      }
    } catch (err) {
      throw new Error(`Snapshot tree object ${cp.treeHash} is unavailable: ${err.message}`);
    }

    // 1. Capture safety backup snapshot BEFORE rewinding so the user can undo the rewind!
    const backupCheckpoint = await this.captureSnapshot({
      chatId: cleanChatId,
      cwd: cp.repoRoot,
      memberId: cp.memberId,
      memberLabel: cp.memberLabel || "系统",
      kind: "pre_rewind_backup",
      parentCheckpointId: cp.id,
      summary: `回滚至 ${cp.id} 前的自动安全兜底快照`,
    });

    // 2. Compare current working-tree files against target snapshot files
    const currentFiles = await listTreeFiles(cp.repoRoot, backupCheckpoint.treeHash);
    const targetFiles = await listTreeFiles(cp.repoRoot, cp.treeHash);
    const targetSet = new Set(targetFiles);

    // 3. Remove files that exist now but did NOT exist in target snapshot (never touching .git)
    const filesRemoved = [];
    for (const relPath of currentFiles) {
      if (targetSet.has(relPath)) continue;
      const absPath = safeResolveRepoPath(cp.repoRoot, relPath);
      if (!absPath) continue;
      try {
        const st = fs.lstatSync(absPath);
        if (st.isFile() || st.isSymbolicLink()) {
          fs.unlinkSync(absPath);
          filesRemoved.push(relPath);
          pruneEmptyParentDirs(absPath, cp.repoRoot);
        }
      } catch {
        // Ignore already-missing file
      }
    }

    // 4. Checkout all files from cp.treeHash into working tree via isolated temporary GIT_INDEX_FILE
    //    (Zero mutation to HEAD, branch history, or user's real .git/index!)
    if (targetFiles.length > 0) {
      const tmpIndexPath = makeTempIndexPath("workbench-cp-restore");
      const env = { ...process.env, GIT_INDEX_FILE: tmpIndexPath };
      try {
        await runGit(["read-tree", cp.treeHash], { cwd: cp.repoRoot, env });
        await runGit(["checkout-index", "-a", "-f"], { cwd: cp.repoRoot, env });
      } finally {
        cleanupFileQuietly(tmpIndexPath);
      }
    }

    return {
      ok: true,
      chatId: cleanChatId,
      restoredCheckpointId: cp.id,
      backupCheckpointId: backupCheckpoint.id,
      backupCheckpoint,
      restoredTreeHash: cp.treeHash,
      headCommit: cp.headCommit,
      filesRestored: targetFiles.length,
      filesRemoved,
      cwd: cp.repoRoot,
    };
  }

  pruneChat(chatId) {
    const cleanChatId = String(chatId || "").trim();
    if (!cleanChatId) return false;
    const chatDir = this._chatDir(cleanChatId);
    if (!fs.existsSync(chatDir)) return false;
    fs.rmSync(chatDir, { recursive: true, force: true });
    return true;
  }

  buildForkChatData(chat, opts = {}) {
    return buildForkChatData(chat, opts);
  }

  buildCompactPrompt(chat, member = null) {
    return buildCompactPrompt(chat, member);
  }
}

// ==================== Pure Function: Session Fork ====================

const RUNTIME_MEMBER_FIELDS_TO_STRIP = [
  "busy",
  "inTurn",
  "startedAt",
  "lastProgressAt",
  "lastActivity",
  "liveWorkLog",
  "pendingJobs",
  "pendingCount",
  "queueCount",
  "progress",
  "planSteps",
  "depsWarming",
  "activeBatchId",
  "activeTaskId",
  "worktreePath",
  "ownedWorktree",
  "usage",
];

/**
 * Pure function: deep-clone chat state up to `messageId`, clearing runtime conversationIds,
 * queues, checkpoints, and transient bindings so the returned payload can create a clean forked chat.
 */
export function buildForkChatData(chat, { messageId = "", title = "" } = {}) {
  if (!chat || typeof chat !== "object") {
    throw new Error("buildForkChatData requires a valid chat object");
  }

  const sourceTimeline = Array.isArray(chat.timeline) ? chat.timeline : [];
  const cleanMsgId = String(messageId || "").trim();
  let slicedTimeline;
  if (cleanMsgId) {
    const idx = sourceTimeline.findIndex((m) => m && String(m.id || "") === cleanMsgId);
    if (idx < 0) {
      const err = new Error(`Message not found in chat timeline: ${cleanMsgId}`);
      err.statusCode = 404;
      throw err;
    }
    slicedTimeline = structuredClone(sourceTimeline.slice(0, idx + 1));
  } else {
    slicedTimeline = structuredClone(sourceTimeline);
  }

  // Strip source-chat runtime session/batch bindings from copied retry metadata so forked chats remain isolated
  for (const item of slicedTimeline) {
    if (item?.meta?.retry && typeof item.meta.retry === "object") {
      delete item.meta.retry.conversationId;
      delete item.meta.retry.batchId;
      delete item.meta.retry.batchTaskId;
    }
  }

  const lastForkedMsg = slicedTimeline[slicedTimeline.length - 1] || null;
  const baseTitle = String(chat.title || "协作对话")
    .trim()
    .replace(/\s*\(分叉\)\s*$/, "");
  const cleanTitle = String(title || "").trim() || `${baseTitle} (分叉)`;

  const sourceMembers = Array.isArray(chat.members) ? chat.members : [];
  const forkedMembers = sourceMembers.map((rawMember) => {
    const m = structuredClone(rawMember);
    m.conversationId = "";
    m.status = "idle";
    m.lastSeenMsgId = lastForkedMsg?.id ? String(lastForkedMsg.id) : "";
    m.currentTask = "";
    for (const k of RUNTIME_MEMBER_FIELDS_TO_STRIP) {
      delete m[k];
    }
    return m;
  });

  const moderator = forkedMembers.find((m) => m.role === "moderator") || null;
  const initialRoles = forkedMembers
    .filter((m) => m.role !== "moderator")
    .map((m) => ({
      role: m.role,
      label: m.label,
      roleTag: m.roleTag || "",
      engine: m.engine || "agy",
      ...(m.provider ? { provider: m.provider } : {}),
      model: m.model || "",
      effort: m.effort || "",
      mode: m.mode || "",
      ...(m.permissionMode ? { permissionMode: m.permissionMode } : {}),
      cwd: m.cwd || "",
      specialty: m.specialty || "",
      ownedPaths: Array.isArray(m.ownedPaths) ? [...m.ownedPaths] : [],
      systemPrompt: m.systemPrompt || "",
      dynamic: Boolean(m.dynamic),
      isolateWorktree: Boolean(m.isolateWorktree),
    }));

  return {
    title: cleanTitle,
    status: "active",
    pinned: false,
    pinnedAt: 0,
    workspaceId: String(chat.workspaceId || ""),
    defaultCwd: String(chat.defaultCwd || ""),
    ...(chat.permissionMode ? { permissionMode: String(chat.permissionMode) } : {}),
    scaling: chat.scaling ? structuredClone(chat.scaling) : null,
    moderatorModel: moderator?.model || "",
    moderatorEffort: moderator?.effort || "",
    moderatorMode: moderator?.mode || "",
    initialRoles,
    members: forkedMembers,
    timeline: slicedTimeline,
    resources: Array.isArray(chat.resources) ? structuredClone(chat.resources) : [],
    linkedChannel: null,
    worktree: null,
    activeDispatch: null,
    checkpoint: null,
    pendingQuestions: [],
    pendingPermissions: [],
    questionHistory: [],
    unreadCount: 0,
    forkedFrom: {
      chatId: String(chat.id || ""),
      title: String(chat.title || ""),
      messageId: lastForkedMsg?.id ? String(lastForkedMsg.id) : cleanMsgId,
      messageCount: slicedTimeline.length,
      forkedAt: Date.now(),
    },
  };
}

// ==================== Pure Function: Context Compact Prompt ====================

function clipCompactText(str, maxLen = 280) {
  const s = String(str ?? "").replace(/\s+/g, " ").trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen - 1)}…`;
}

/**
 * Pure function: build a structured high-signal compaction prompt preserving
 * key decisions, modified files, pending TODOs, and boundaries/constraints.
 */
export function buildCompactPrompt(chat, member = null) {
  const c = chat && typeof chat === "object" ? chat : {};
  const m = member && typeof member === "object" ? member : null;
  const timeline = Array.isArray(c.timeline) ? c.timeline : [];

  // 1. Harvest modified/written files from workLogs across timeline
  const touchedFiles = new Map(); // path -> { verb, added, removed }
  const decisions = [];
  const recentMessages = [];

  for (const msg of timeline) {
    if (!msg || typeof msg !== "object") continue;

    // Collect edited/written files from workLog
    const wl = Array.isArray(msg.workLog) ? msg.workLog : [];
    for (const entry of wl) {
      if (!entry || entry.kind !== "tool") continue;
      const isEdit =
        entry.verb === "Edited" ||
        entry.verb === "Wrote" ||
        ["edit_file", "write_file", "write_to_file", "replace_file_content", "multi_replace_file_content"].includes(
          String(entry.toolName || "").toLowerCase(),
        );
      const filePath = String(entry.rawPath || entry.target || "").trim();
      if (isEdit && filePath && filePath !== entry.toolName) {
        const prev = touchedFiles.get(filePath) || { verb: entry.verb || "Edited", added: 0, removed: 0 };
        prev.added += Number(entry.diffStats?.added || 0);
        prev.removed += Number(entry.diffStats?.removed || 0);
        touchedFiles.set(filePath, prev);
      }
    }

    // Collect confirmed AskUserQuestion answers as explicit decisions
    const auq = msg.askUserQuestionResponse || msg.auqResponse || null;
    if (auq && Array.isArray(auq.items)) {
      for (const item of auq.items) {
        const q = clipCompactText(item.header || item.question || "", 80);
        const ans = [
          ...(Array.isArray(item.selectedLabels) ? item.selectedLabels : []),
          item.otherText || "",
        ]
          .filter(Boolean)
          .join(" / ");
        if (q && ans) decisions.push(`${q}: ${clipCompactText(ans, 140)}`);
      }
    }

    // Collect key owner/agent messages
    if (msg.kind !== "system" && typeof msg.text === "string" && msg.text.trim()) {
      const senderLabel = msg.sender?.label || msg.sender?.role || "成员";
      recentMessages.push(`[${senderLabel}] ${clipCompactText(msg.text, 260)}`);
    }
  }

  // 2. Harvest pending/in-progress plan steps and tasks
  const openTasks = [];
  const memberSteps = Array.isArray(m?.planSteps) ? m.planSteps : [];
  for (const s of memberSteps) {
    if (!s || s.status === "done" || s.status === "skipped") continue;
    openTasks.push(`[${s.status || "pending"}] ${clipCompactText(s.title, 120)}`);
  }
  if (m?.currentTask) {
    openTasks.push(`当前分配任务: ${clipCompactText(m.currentTask, 220)}`);
  }
  if (Array.isArray(c.activeDispatch?.tasks)) {
    for (const t of c.activeDispatch.tasks) {
      if (!t || t.status === "done" || t.status === "completed") continue;
      openTasks.push(`[${t.status || "running"}] ${t.label || ""}: ${clipCompactText(t.task || t.specialty || "", 140)}`);
    }
  }

  // 3. Collect boundaries & constraints
  const constraints = [];
  if (c.defaultCwd) constraints.push(`工作区目录: ${c.defaultCwd}`);
  if (m?.cwd && m.cwd !== c.defaultCwd) constraints.push(`角色目录: ${m.cwd}`);
  if (m?.specialty) constraints.push(`专长分工: ${m.specialty}`);
  if (Array.isArray(m?.ownedPaths) && m.ownedPaths.length > 0) {
    constraints.push(`文件边界 (ownedPaths): ${m.ownedPaths.join(", ")}`);
  }
  if (m?.permissionMode || c.permissionMode) {
    constraints.push(`权限模式: ${m?.permissionMode || c.permissionMode}`);
  }

  const lines = [
    "请执行上下文压缩（/compact）：将当前会话历史浓缩为一份高密度、可直接续跑的结构化交接摘要。",
    "",
    "【会话元信息】",
    `- 对话标题：${c.title || "协作对话"}`,
    ...(m ? [`- 当前角色：${m.label || m.role || "助手"}（${m.roleTag || m.role || "agent"}）`] : []),
    `- 历史消息数：${timeline.length}`,
  ];

  if (constraints.length > 0) {
    lines.push("", "【硬性约束与边界】");
    for (const item of constraints) lines.push(`- ${item}`);
  }

  if (touchedFiles.size > 0) {
    lines.push("", "【已检测到的修改文件】");
    for (const [fp, stat] of [...touchedFiles.entries()].slice(-30)) {
      const diffTxt = stat.added || stat.removed ? ` (+${stat.added}/-${stat.removed})` : "";
      lines.push(`- ${fp}${diffTxt}`);
    }
  }

  if (decisions.length > 0) {
    lines.push("", "【已确认的关键决策】");
    for (const d of decisions.slice(-16)) lines.push(`- ${d}`);
  }

  if (openTasks.length > 0) {
    lines.push("", "【未完成待办 / 进行中步骤】");
    for (const t of openTasks.slice(-16)) lines.push(`- ${t}`);
  }

  if (recentMessages.length > 0) {
    lines.push("", "【近期关键对话脉络（供压缩提炼）】");
    for (const msgLine of recentMessages.slice(-10)) {
      lines.push(`- ${msgLine}`);
    }
  }

  lines.push(
    "",
    "【输出格式要求】",
    "请严格按以下 4 节输出紧凑摘要（禁止冗余寒暄，保留精确文件路径、函数/接口名、报错原文与验证状态）：",
    "1. **核心目标与已确认决策**：用户诉求、已拍板方案与排除项。",
    "2. **已改文件与代码现状**：精确路径、关键改动与对外契约。",
    "3. **未完待办与下一步**：按优先级列出剩余任务与验证项。",
    "4. **约束与避坑**：文件边界、权限/环境限制与已知风险。",
  );

  return lines.join("\n");
}
