import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const GIT_TIMEOUT_MS = 30_000;

export function runGit(
  args,
  { cwd, env = process.env, timeoutMs = GIT_TIMEOUT_MS, maxBuffer = 16 * 1024 * 1024 } = {},
) {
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

export function makeTempIndexPath(prefix = "workbench-cp-idx") {
  // Do NOT pre-create the file: Git requires a non-existent path when initializing a fresh index.
  return path.join(os.tmpdir(), `${prefix}-${process.pid}-${crypto.randomBytes(8).toString("hex")}`);
}

export function cleanupFileQuietly(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // Ignore cleanup errors
  }
}

/**
 * Resolve the repository's real Git index path (supports standard repos, worktrees, and submodules).
 */
export async function resolveGitIndexPath(repoRoot, { runGitFn = runGit } = {}) {
  const cleanRoot = String(repoRoot || "").trim();
  if (!cleanRoot) return "";
  try {
    const res = await runGitFn(["rev-parse", "--git-path", "index"], { cwd: cleanRoot });
    const raw = String(res?.stdout || "").trim();
    if (!raw) return "";
    return path.isAbsolute(raw) ? raw : path.resolve(cleanRoot, raw);
  } catch {
    return "";
  }
}

/**
 * Seed a temporary GIT_INDEX_FILE by asynchronously copying the repo's real index as a stat cache.
 * Falls back cleanly to leaving tmpIndexPath absent (empty index) when no real index exists.
 */
export async function seedTempIndex(
  repoRoot,
  tmpIndexPath,
  { runGitFn = runGit, fsPromises = fs.promises } = {},
) {
  const sourceIndexPath = await resolveGitIndexPath(repoRoot, { runGitFn });
  if (!sourceIndexPath) return { seeded: false, sourceIndexPath: "" };
  try {
    const stat = await fsPromises.stat(sourceIndexPath);
    if (!stat.isFile()) return { seeded: false, sourceIndexPath: "" };
    await fsPromises.copyFile(sourceIndexPath, tmpIndexPath);
    return { seeded: true, sourceIndexPath };
  } catch {
    cleanupFileQuietly(tmpIndexPath);
    return { seeded: false, sourceIndexPath: "" };
  }
}

/**
 * Capture the entire working tree as a Git tree object without mutating the user's real index.
 * Seeds the temporary index from the existing index so Git reuses its stat cache and skips
 * re-hashing unchanged tracked files. Retries once with an empty index on torn/corrupt seed copy.
 */
export async function writeWorkingTreeObjectDetailed(
  repoRoot,
  { runGitFn = runGit, fsPromises = fs.promises, seedIndex = true } = {},
) {
  const tmpIndexPath = makeTempIndexPath("workbench-cp-write");
  const env = { ...process.env, GIT_INDEX_FILE: tmpIndexPath };
  let seeded = false;
  let sourceIndexPath = "";
  let retriedEmpty = false;

  try {
    if (seedIndex) {
      const seedInfo = await seedTempIndex(repoRoot, tmpIndexPath, { runGitFn, fsPromises });
      seeded = seedInfo.seeded;
      sourceIndexPath = seedInfo.sourceIndexPath;
    }
    try {
      await runGitFn(["-c", "core.quotepath=false", "add", "-A"], { cwd: repoRoot, env });
      const res = await runGitFn(["write-tree"], { cwd: repoRoot, env });
      return { treeHash: res.stdout.trim(), seeded, sourceIndexPath, retriedEmpty };
    } catch (err) {
      if (!seeded) throw err;
      // Torn copy from concurrent git mutation or corrupt real index: retry once cleanly
      retriedEmpty = true;
      seeded = false;
      cleanupFileQuietly(tmpIndexPath);
      await runGitFn(["-c", "core.quotepath=false", "add", "-A"], { cwd: repoRoot, env });
      const res = await runGitFn(["write-tree"], { cwd: repoRoot, env });
      return { treeHash: res.stdout.trim(), seeded: false, sourceIndexPath, retriedEmpty };
    }
  } finally {
    cleanupFileQuietly(tmpIndexPath);
  }
}

export async function writeWorkingTreeObject(repoRoot, opts = {}) {
  const res = await writeWorkingTreeObjectDetailed(repoRoot, opts);
  return res.treeHash;
}
