import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;

function createHttpError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function buildGitEnv() {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
  };
}

function runGit(args, cwd, { timeoutMs = DEFAULT_TIMEOUT_MS, allowFailure = false } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        env: buildGitEnv(),
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: MAX_BUFFER_BYTES,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ code: 0, stdout: String(stdout || ""), stderr: String(stderr || "") });
          return;
        }
        const exitCode = typeof err.code === "number" ? err.code : 1;
        if (allowFailure) {
          resolve({ code: exitCode, stdout: String(stdout || ""), stderr: String(stderr || "") });
          return;
        }
        const detail = String(stderr || stdout || err.message || "git command failed").trim();
        reject(createHttpError(detail, 400));
      },
    );
  });
}

function isInsideDir(parentDir, candidatePath) {
  const rel = path.relative(parentDir, candidatePath);
  return rel !== "" && rel !== "." && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isSameOrInsideDir(parentDir, candidatePath) {
  const rel = path.relative(parentDir, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export async function getRepoRoot(cwd) {
  const rawCwd = String(cwd || "").trim();
  if (!rawCwd) {
    throw createHttpError("缺少 cwd 参数", 400);
  }
  const absCwd = path.resolve(rawCwd);
  let stat;
  try {
    stat = fs.statSync(absCwd);
  } catch {
    throw createHttpError(`目录不存在: ${absCwd}`, 400);
  }
  if (!stat.isDirectory()) {
    throw createHttpError(`目标路径不是目录: ${absCwd}`, 400);
  }

  const res = await runGit(["rev-parse", "--is-inside-work-tree", "--show-toplevel"], absCwd, {
    allowFailure: true,
  });
  const lines = res.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (res.code !== 0 || lines[0] !== "true" || !lines[1]) {
    throw createHttpError(`当前目录不是 Git 仓库: ${absCwd}`, 400);
  }
  return fs.realpathSync(lines[1]);
}

export function resolveRepoFilePath(repoRoot, filePath) {
  const realRoot = fs.realpathSync(path.resolve(String(repoRoot || "")));
  if (typeof filePath !== "string") {
    throw createHttpError("文件路径必须为字符串", 400);
  }
  const trimmed = filePath.trim();
  if (!trimmed) {
    throw createHttpError("缺少文件路径", 400);
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw createHttpError("文件路径包含非法控制字符", 400);
  }
  if (trimmed.startsWith("-")) {
    throw createHttpError("非法文件路径（禁止以 '-' 开头）", 400);
  }

  // Resolve relative to repoRoot (or accept absolute paths strictly within repoRoot)
  const candidateAbs = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(realRoot, trimmed);

  if (!isInsideDir(realRoot, candidateAbs)) {
    throw createHttpError(`路径越界，拒绝访问仓库外文件: ${trimmed}`, 403);
  }

  const relOs = path.relative(realRoot, candidateAbs);
  const relPosix = relOs.split(path.sep).join("/");
  const segments = relPosix.split("/");
  if (segments.some((seg) => seg === "..")) {
    throw createHttpError(`非法路径遍历: ${trimmed}`, 403);
  }
  if (relPosix === ".git" || relPosix.startsWith(".git/")) {
    throw createHttpError("禁止直接操作 .git 内部路径", 403);
  }

  // Symlink escape guard: ensure every existing parent directory resolves inside realRoot
  let probe = path.dirname(candidateAbs);
  while (isSameOrInsideDir(realRoot, probe)) {
    if (fs.existsSync(probe)) {
      const realParent = fs.realpathSync(probe);
      if (!isSameOrInsideDir(realRoot, realParent)) {
        throw createHttpError(`路径包含指向仓库外的符号链接: ${trimmed}`, 403);
      }
      break;
    }
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }

  // If the target itself exists and is NOT a symlink, verify its realpath is also inside realRoot
  try {
    const lst = fs.lstatSync(candidateAbs);
    if (!lst.isSymbolicLink()) {
      const realTarget = fs.realpathSync(candidateAbs);
      if (!isInsideDir(realRoot, realTarget)) {
        throw createHttpError(`目标真实路径越界: ${trimmed}`, 403);
      }
    }
  } catch (err) {
    if (err?.statusCode) throw err;
    // File may be deleted in worktree (valid for staging a deletion or discarding deletion)
  }

  return {
    repoRoot: realRoot,
    absPath: candidateAbs,
    relPath: relPosix,
  };
}

async function hasHeadCommit(repoRoot) {
  const res = await runGit(["rev-parse", "--verify", "--quiet", "HEAD"], repoRoot, { allowFailure: true });
  return res.code === 0;
}

async function getCurrentBranchName(repoRoot) {
  const sym = await runGit(["symbolic-ref", "--short", "HEAD"], repoRoot, { allowFailure: true });
  if (sym.code === 0 && sym.stdout.trim()) {
    return { branch: sym.stdout.trim(), detached: false };
  }
  const sha = await runGit(["rev-parse", "--short", "HEAD"], repoRoot, { allowFailure: true });
  if (sha.code === 0 && sha.stdout.trim()) {
    return { branch: `detached@${sha.stdout.trim()}`, detached: true };
  }
  return { branch: "", detached: false };
}

export async function getFileStatuses(cwd) {
  const repoRoot = await getRepoRoot(cwd);
  const res = await runGit(["-c", "core.quotepath=false", "status", "--porcelain=v1", "-z"], repoRoot);
  const entries = res.stdout.split("\0").filter((s) => s.length > 0);
  const files = {};
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const filePath = entry.slice(3);
    if (x === "R" || x === "C") {
      // Next NUL token is the original path in porcelain -z
      i += 1;
    }
    const untracked = x === "?" && y === "?";
    const staged = !untracked && x !== " " && x !== "?";
    const unstaged = !untracked && y !== " ";
    files[filePath] = { index: x, worktree: y, staged, unstaged, untracked };
  }
  return { ok: true, cwd: repoRoot, files };
}

export async function stageFile(cwd, filePath) {
  const repoRoot = await getRepoRoot(cwd);
  const { relPath } = resolveRepoFilePath(repoRoot, filePath);
  await runGit(["add", "-A", "--", relPath], repoRoot);
  return {
    ok: true,
    action: "stage",
    cwd: repoRoot,
    filePath: relPath,
  };
}

export async function unstageFile(cwd, filePath) {
  const repoRoot = await getRepoRoot(cwd);
  const { relPath } = resolveRepoFilePath(repoRoot, filePath);
  const hasHead = await hasHeadCommit(repoRoot);
  if (hasHead) {
    await runGit(["reset", "HEAD", "--", relPath], repoRoot);
  } else {
    // Unborn branch with no commits yet
    await runGit(["rm", "--cached", "-f", "--ignore-unmatch", "--", relPath], repoRoot);
  }
  return {
    ok: true,
    action: "unstage",
    cwd: repoRoot,
    filePath: relPath,
  };
}

export async function discardFile(cwd, filePath) {
  const repoRoot = await getRepoRoot(cwd);
  const { absPath, relPath } = resolveRepoFilePath(repoRoot, filePath);

  const hasHead = await hasHeadCommit(repoRoot);
  let existsInHead = false;
  if (hasHead) {
    const cat = await runGit(["cat-file", "-e", `HEAD:${relPath}`], repoRoot, { allowFailure: true });
    existsInHead = cat.code === 0;
  }

  if (existsInHead) {
    // Restores both index and working tree entry cleanly to HEAD
    await runGit(["checkout", "HEAD", "--", relPath], repoRoot);
    return {
      ok: true,
      action: "discard",
      cwd: repoRoot,
      filePath: relPath,
      tracked: true,
    };
  }

  // Check if newly added to index (staged but not in HEAD)
  const lsRes = await runGit(["ls-files", "--error-unmatch", "--", relPath], repoRoot, { allowFailure: true });
  if (lsRes.code === 0) {
    await runGit(["rm", "-f", "--", relPath], repoRoot);
    return {
      ok: true,
      action: "discard",
      cwd: repoRoot,
      filePath: relPath,
      tracked: false,
    };
  }

  // Otherwise check if untracked file exists on disk
  let existsOnDisk = false;
  try {
    fs.lstatSync(absPath);
    existsOnDisk = true;
  } catch {
    existsOnDisk = false;
  }

  if (!existsOnDisk) {
    throw createHttpError(`文件不存在或没有可撤销的变更: ${relPath}`, 404);
  }

  fs.rmSync(absPath, { recursive: true, force: true });
  return {
    ok: true,
    action: "discard",
    cwd: repoRoot,
    filePath: relPath,
    tracked: false,
  };
}

export async function commitChanges(cwd, { message, stageAll = false } = {}) {
  const repoRoot = await getRepoRoot(cwd);
  if (typeof message !== "string") {
    throw createHttpError("提交说明 (message) 不能为空", 400);
  }
  if (message.includes("\0")) {
    throw createHttpError("提交说明包含非法 NUL 字符", 400);
  }
  const trimmedMsg = message.trim();
  if (!trimmedMsg) {
    throw createHttpError("提交说明 (message) 不能为空", 400);
  }

  if (stageAll) {
    await runGit(["add", "-A"], repoRoot);
  }

  // Verify there are staged changes before committing
  const cachedCheck = await runGit(["diff", "--cached", "--quiet"], repoRoot, { allowFailure: true });
  if (cachedCheck.code === 0) {
    throw createHttpError("当前没有已暂存的变更，请先暂存文件或勾选全部暂存", 400);
  }

  await runGit(["commit", "-m", trimmedMsg], repoRoot);

  const [shaRes, shortRes, branchInfo] = await Promise.all([
    runGit(["rev-parse", "HEAD"], repoRoot),
    runGit(["rev-parse", "--short", "HEAD"], repoRoot),
    getCurrentBranchName(repoRoot),
  ]);

  return {
    ok: true,
    action: "commit",
    cwd: repoRoot,
    commit: shaRes.stdout.trim(),
    shortCommit: shortRes.stdout.trim(),
    branch: branchInfo.branch,
    message: trimmedMsg,
  };
}

export async function listBranches(cwd) {
  const repoRoot = await getRepoRoot(cwd);
  const [branchInfo, localRes, remoteRes] = await Promise.all([
    getCurrentBranchName(repoRoot),
    runGit(
      [
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(HEAD)\t%(refname:short)\t%(objectname:short)\t%(upstream:short)\t%(subject)",
        "refs/heads",
      ],
      repoRoot,
      { allowFailure: true },
    ),
    runGit(
      [
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(refname:short)\t%(objectname:short)\t%(subject)",
        "refs/remotes",
      ],
      repoRoot,
      { allowFailure: true },
    ),
  ]);

  const local = [];
  for (const line of localRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [headMark, name, commit, upstream, ...subjParts] = line.split("\t");
    if (!name) continue;
    local.push({
      name,
      current: headMark === "*",
      commit: commit || "",
      upstream: upstream || "",
      subject: subjParts.join("\t") || "",
      isRemote: false,
    });
  }

  const remote = [];
  for (const line of remoteRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [name, commit, ...subjParts] = line.split("\t");
    if (!name || name.endsWith("/HEAD")) continue;
    remote.push({
      name,
      current: false,
      commit: commit || "",
      upstream: "",
      subject: subjParts.join("\t") || "",
      isRemote: true,
    });
  }

  return {
    ok: true,
    cwd: repoRoot,
    current: branchInfo.branch,
    detached: branchInfo.detached,
    branches: local,
    local,
    remote,
  };
}

async function validateBranchName(repoRoot, rawBranch) {
  if (typeof rawBranch !== "string") {
    throw createHttpError("分支名必须为字符串", 400);
  }
  const branch = rawBranch.trim();
  if (!branch) {
    throw createHttpError("分支名不能为空", 400);
  }
  if (branch.startsWith("-")) {
    throw createHttpError("非法分支名（禁止以 '-' 开头）", 400);
  }
  if (/[\x00-\x1f\x7f\s~^:?*\[\\]/.test(branch) || branch.includes("..") || branch.includes("@{")) {
    throw createHttpError(`非法分支名: ${branch}`, 400);
  }
  const check = await runGit(["check-ref-format", "--branch", branch], repoRoot, { allowFailure: true });
  if (check.code !== 0) {
    throw createHttpError(`分支名不符合 Git 规范: ${branch}`, 400);
  }
  return branch;
}

export async function checkoutBranch(cwd, { branch, create = false } = {}) {
  const repoRoot = await getRepoRoot(cwd);
  const safeBranch = await validateBranchName(repoRoot, branch);
  const prevInfo = await getCurrentBranchName(repoRoot);

  if (create) {
    const existsRes = await runGit(["show-ref", "--verify", "--quiet", `refs/heads/${safeBranch}`], repoRoot, {
      allowFailure: true,
    });
    if (existsRes.code === 0) {
      throw createHttpError(`分支已存在: ${safeBranch}`, 409);
    }
    await runGit(["checkout", "-b", safeBranch], repoRoot);
  } else {
    await runGit(["checkout", safeBranch], repoRoot);
  }

  const nextInfo = await getCurrentBranchName(repoRoot);
  return {
    ok: true,
    action: "checkout",
    cwd: repoRoot,
    branch: nextInfo.branch || safeBranch,
    previousBranch: prevInfo.branch,
    created: Boolean(create),
  };
}

export default {
  getRepoRoot,
  resolveRepoFilePath,
  getFileStatuses,
  stageFile,
  unstageFile,
  discardFile,
  commitChanges,
  listBranches,
  checkoutBranch,
};
