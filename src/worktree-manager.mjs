import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { invalidateDirCache } from "./workspace-store.mjs";

export function defaultExecCmd(cmd, args, { cwd, env, timeoutMs = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const useProcessGroup = process.platform !== "win32";
    const child = spawn(cmd, args, {
      cwd: cwd || process.cwd(),
      env: { ...process.env, ...(env || {}) },
      stdio: ["ignore", "pipe", "pipe"],
      detached: useProcessGroup,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const killTree = (signal) => {
      try {
        if (useProcessGroup && child.pid) {
          process.kill(-child.pid, signal);
          return;
        }
      } catch {
        // Fallback to direct child kill if group already exited
      }
      try {
        child.kill(signal);
      } catch {
        // Ignore already-exited child
      }
    };

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            killTree("SIGTERM");
            setTimeout(() => killTree("SIGKILL"), 1500).unref?.();
            try { child.stdout?.destroy(); } catch {}
            try { child.stderr?.destroy(); } catch {}
            finish(new Error(`Command timed out (${timeoutMs}ms): ${cmd} ${args.join(" ")}`));
          }, timeoutMs)
        : null;
    timer?.unref?.();

    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => {
      finish(err);
    });
    child.on("close", (code) => {
      finish(null, { code: code ?? 0, stdout, stderr });
    });
  });
}

export function safeJsonParse(str) {
  try {
    return JSON.parse(String(str ?? "").trim());
  } catch {
    const lines = String(str ?? "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].startsWith("{") && lines[i].endsWith("}")) {
        try {
          return JSON.parse(lines[i]);
        } catch {
          // continue
        }
      }
    }
    return null;
  }
}

export class WorktreeManager {
  constructor(options = {}) {
    this.rootDir = options.rootDir || path.resolve(os.homedir(), "agent-workbench");
    this.worktreesDir = options.worktreesDir || path.join(this.rootDir, "state", "worktrees");
    this.execCmd = options.execCmd || defaultExecCmd;
    this.logger = options.logger || console;
    this.getOccupiedPaths =
      typeof options.getOccupiedPaths === "function" ? options.getOccupiedPaths : () => new Set();

    this.config = {
      repoMap: {},
      autoInstallDeps: true,
    };
    this.applyConfig(options.config || {});

    this._warmups = new Map(); // ownerKey -> { promise, done }
  }

  applyConfig(cfg = {}) {
    if (cfg && typeof cfg.repoMap === "object" && cfg.repoMap !== null) {
      this.config.repoMap = { ...cfg.repoMap };
    }
    if (cfg && cfg.autoInstallDeps !== undefined) {
      this.config.autoInstallDeps = Boolean(cfg.autoInstallDeps);
    }
  }

  resolveLocalRepoPath(repoName, explicitRepoPath = "") {
    if (explicitRepoPath && fs.existsSync(explicitRepoPath)) {
      return path.resolve(explicitRepoPath);
    }
    const baseName = String(repoName || "").split("/").pop() || "";
    if (baseName && this.config.repoMap[baseName] && fs.existsSync(this.config.repoMap[baseName])) {
      return path.resolve(this.config.repoMap[baseName]);
    }
    if (repoName && this.config.repoMap[repoName] && fs.existsSync(this.config.repoMap[repoName])) {
      return path.resolve(this.config.repoMap[repoName]);
    }
    if (baseName) {
      const homeCandidate = path.join(os.homedir(), baseName);
      if (fs.existsSync(path.join(homeCandidate, ".git"))) {
        return homeCandidate;
      }
    }
    return "";
  }

  isLinkedWorktree(dirPath) {
    try {
      const dotGit = path.join(dirPath, ".git");
      return fs.existsSync(dotGit) && fs.statSync(dotGit).isFile();
    } catch {
      return false;
    }
  }

  safeRealpath(dirPath) {
    if (!dirPath) return "";
    try {
      return fs.realpathSync(dirPath);
    } catch {
      return path.resolve(dirPath);
    }
  }

  parseWorktreeListPorcelain(output) {
    const entries = [];
    let current = null;
    for (const rawLine of String(output || "").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) {
        if (current?.path) entries.push(current);
        current = null;
        continue;
      }
      if (line.startsWith("worktree ")) {
        if (current?.path) entries.push(current);
        current = { path: line.slice("worktree ".length).trim(), branch: "" };
      } else if (current && line.startsWith("branch ")) {
        current.branch = line.slice("branch ".length).trim();
      }
    }
    if (current?.path) entries.push(current);
    return entries;
  }

  async inspectGitDir(dirPath) {
    if (!dirPath || !fs.existsSync(dirPath)) return null;
    const topRes = await this.execCmd("git", ["-C", dirPath, "rev-parse", "--show-toplevel"], {
      timeoutMs: 8000,
    }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
    if (topRes.code !== 0 || !topRes.stdout.trim()) return null;
    const repoRoot = topRes.stdout.trim();
    const [branchRes, statusRes] = await Promise.all([
      this.execCmd("git", ["-C", repoRoot, "rev-parse", "--abbrev-ref", "HEAD"], {
        timeoutMs: 8000,
      }).catch(() => ({ code: 1, stdout: "", stderr: "" })),
      this.execCmd("git", ["-C", repoRoot, "status", "--porcelain"], {
        timeoutMs: 8000,
      }).catch(() => ({ code: 1, stdout: "", stderr: "" })),
    ]);
    return {
      repoRoot,
      branch: branchRes.code === 0 ? branchRes.stdout.trim() : "",
      dirty: statusRes.code === 0 && Boolean(statusRes.stdout.trim()),
      isLinkedWorktree: this.isLinkedWorktree(repoRoot),
    };
  }

  async findReusableBranchCheckout(repoPath, sourceBranch, { excludeOwnerId = "", occupiedPaths = null } = {}) {
    const listRes = await this.execCmd("git", ["-C", repoPath, "worktree", "list", "--porcelain"], {
      timeoutMs: 15000,
    }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
    if (listRes.code !== 0 || !listRes.stdout) {
      return { worktreePath: "", fallbackReason: "无法读取 git worktree list" };
    }

    const targetRef = `refs/heads/${sourceBranch}`;
    const managedBase = this.safeRealpath(this.worktreesDir);
    const realRepoPath = this.safeRealpath(repoPath);
    const rawOccupied = occupiedPaths || this.getOccupiedPaths(excludeOwnerId);
    const occupiedSet = new Set([...(rawOccupied || [])].map((p) => this.safeRealpath(p)).filter(Boolean));

    const candidates = this.parseWorktreeListPorcelain(listRes.stdout)
      .reduce((acc, entry) => {
        if (entry.branch !== targetRef || !entry.path || !fs.existsSync(entry.path)) return acc;
        const realPath = this.safeRealpath(entry.path);
        if (realPath === managedBase || realPath.startsWith(managedBase + path.sep)) return acc;
        acc.push({ ...entry, _realPath: realPath, _isMain: realPath === realRepoPath ? 0 : 1 });
        return acc;
      }, [])
      .sort((a, b) => a._isMain - b._isMain);

    if (candidates.length === 0) {
      return { worktreePath: "", fallbackReason: `本地暂无停在 ${sourceBranch} 分支的目录` };
    }

    let fallbackReason = "";
    for (const cand of candidates) {
      const realCand = cand._realPath;
      const displayPath = realCand === realRepoPath ? path.resolve(repoPath) : cand.path;

      if (occupiedSet.has(realCand)) {
        fallbackReason = `分支目录 ${displayPath} 正被其他活跃协作对话占用`;
        continue;
      }

      const statusRes = await this.execCmd("git", ["-C", cand.path, "status", "--porcelain"], {
        timeoutMs: 15000,
      }).catch(() => ({ code: 1, stdout: "error", stderr: "" }));
      if (statusRes.code !== 0 || String(statusRes.stdout || "").trim() !== "") {
        fallbackReason = `分支目录 ${displayPath} 存在未提交改动`;
        continue;
      }

      const countRes = await this.execCmd(
        "git",
        ["-C", cand.path, "rev-list", "--left-right", "--count", `HEAD...origin/${sourceBranch}`],
        { timeoutMs: 15000 },
      ).catch(() => ({ code: 1, stdout: "", stderr: "" }));
      if (countRes.code !== 0) {
        fallbackReason = `无法比对 ${displayPath} 与 origin/${sourceBranch} 的提交进度`;
        continue;
      }

      const [aheadStr, behindStr] = String(countRes.stdout || "").trim().split(/\s+/);
      const ahead = Number(aheadStr);
      const behind = Number(behindStr);
      if (!Number.isFinite(ahead) || !Number.isFinite(behind)) continue;

      if (ahead > 0) {
        fallbackReason = `分支目录 ${displayPath} 存在 ${ahead} 个未推送本地提交`;
        continue;
      }

      if (behind > 0) {
        const ffRes = await this.execCmd("git", ["-C", cand.path, "merge", "--ff-only", `origin/${sourceBranch}`], {
          timeoutMs: 30000,
        }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
        if (ffRes.code !== 0) {
          fallbackReason = `分支目录 ${displayPath} 无法快进同步 origin/${sourceBranch}`;
          continue;
        }
        return {
          worktreePath: displayPath,
          note: `已快进同步并直接复用本地分支目录 (${sourceBranch}): ${displayPath}`,
        };
      }

      return {
        worktreePath: displayPath,
        note: `直接复用本地分支目录 (${sourceBranch}): ${displayPath}`,
      };
    }

    return { worktreePath: "", fallbackReason: fallbackReason || `本地分支 ${sourceBranch} 暂不适合直接复用` };
  }

  /**
   * Prepare an isolated or cleanly reusable checkout for an MR or branch-bound dev role.
   */
  async prepareWorktree({
    ownerId = "",
    repoName = "",
    repoId = "",
    mrId = "",
    sourceBranch = "",
    inputWorktreePath = "",
    inputRepoPath = "",
    occupiedPaths = null,
    slug = "",
    forceIsolated = false,
  } = {}) {
    const readHeadSha = async (dirPath) => {
      const shaRes = await this.execCmd("git", ["-C", dirPath, "rev-parse", "--short", "HEAD"], {
        timeoutMs: 8000,
      }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
      return shaRes.code === 0 ? shaRes.stdout.trim() : "";
    };

    // 1. Prefer reusing caller's explicitly passed linked worktree (skipped when forceIsolated unless already managed)
    if (inputWorktreePath && fs.existsSync(inputWorktreePath)) {
      const resolved = path.resolve(inputWorktreePath);
      const managedBase = this.safeRealpath(this.worktreesDir);
      const realResolved = this.safeRealpath(resolved);
      const insideManaged = realResolved === managedBase || realResolved.startsWith(managedBase + path.sep);
      if (this.isLinkedWorktree(resolved) && (!forceIsolated || insideManaged)) {
        return {
          repoPath: inputRepoPath ? path.resolve(inputRepoPath) : resolved,
          worktreePath: resolved,
          ownedWorktree: insideManaged,
          headSha: await readHeadSha(resolved),
          sourceBranch,
          note: `复用外部 worktree: ${resolved}`,
        };
      }
      if (!inputRepoPath && fs.existsSync(path.join(resolved, ".git"))) {
        inputRepoPath = resolved;
      }
    }

    const repoPath = this.resolveLocalRepoPath(repoName, inputRepoPath);
    if (!repoPath) {
      throw new Error(
        `找不到仓库 ${repoName || repoId || "未知仓库"} 的本地路径，请指定工作目录或在设置中配置 mrReview.repoMap`,
      );
    }
    if (!sourceBranch) {
      throw new Error(`缺少 sourceBranch，无法为 ${repoName || repoPath} 准备代码目录`);
    }

    const fetchRes = await this.execCmd("git", ["-C", repoPath, "fetch", "origin", sourceBranch], {
      timeoutMs: 60000,
    });
    if (fetchRes.code !== 0) {
      throw new Error(`git fetch origin ${sourceBranch} 失败: ${fetchRes.stderr.trim() || fetchRes.stdout.trim()}`);
    }

    // 2. Prefer reusing an existing clean, unoccupied local checkout already on sourceBranch (unless forceIsolated)
    let reusable = { worktreePath: "", fallbackReason: "" };
    if (!forceIsolated) {
      reusable = await this.findReusableBranchCheckout(repoPath, sourceBranch, {
        excludeOwnerId: ownerId,
        occupiedPaths,
      });
      if (reusable.worktreePath) {
        return {
          repoPath,
          worktreePath: reusable.worktreePath,
          ownedWorktree: false,
          headSha: await readHeadSha(reusable.worktreePath),
          sourceBranch,
          note: reusable.note,
        };
      }
    }

    // 3. Safe fallback (or forced isolation for peer MR E2E review): create/refresh detached worktree under state/worktrees
    const safeRepo = String(repoName || path.basename(repoPath) || `repo-${repoId || "x"}`).replace(/[^a-zA-Z0-9._-]+/g, "_");
    const safeSlug = String(slug || (mrId ? `mr-${mrId}` : ownerId || Date.now())).replace(/[^a-zA-Z0-9._-]+/g, "_");
    const wtPath = path.join(this.worktreesDir, `${safeRepo}-${safeSlug}`);
    fs.mkdirSync(this.worktreesDir, { recursive: true });
    const reasonSuffix = reusable.fallbackReason ? `（回退原因：${reusable.fallbackReason}）` : "";

    if (fs.existsSync(wtPath) && this.isLinkedWorktree(wtPath)) {
      const coArgs = forceIsolated
        ? ["-C", wtPath, "checkout", "--detach", "--force", `origin/${sourceBranch}`]
        : ["-C", wtPath, "checkout", "--detach", `origin/${sourceBranch}`];
      const coRes = await this.execCmd("git", coArgs, { timeoutMs: 30000 }).catch(() => ({
        code: 1,
        stdout: "",
        stderr: "checkout failed",
      }));
      if (coRes.code === 0) {
        const headSha = await readHeadSha(wtPath);
        return {
          repoPath,
          worktreePath: wtPath,
          ownedWorktree: true,
          headSha,
          sourceBranch,
          note: `已刷新隔离 worktree (detached origin/${sourceBranch}${headSha ? ` @ ${headSha}` : ""}): ${wtPath}${reasonSuffix}`,
        };
      }
      // Broken/corrupted linked worktree -> remove cleanly and recreate below
      await this.cleanupWorktree({ worktreePath: wtPath, repoPath, ownedWorktree: true }).catch(() => {});
    }

    if (fs.existsSync(wtPath)) {
      await fs.promises.rm(wtPath, { recursive: true, force: true });
      invalidateDirCache(wtPath);
    }
    await this.execCmd("git", ["-C", repoPath, "worktree", "prune"], { timeoutMs: 15000 }).catch(() => {});

    const addRes = await this.execCmd(
      "git",
      ["-C", repoPath, "worktree", "add", "--detach", wtPath, `origin/${sourceBranch}`],
      { timeoutMs: 60000 },
    );
    if (addRes.code !== 0) {
      throw new Error(`git worktree add 失败: ${addRes.stderr.trim() || addRes.stdout.trim()}`);
    }
    invalidateDirCache(wtPath);

    const headSha = await readHeadSha(wtPath);
    return {
      repoPath,
      worktreePath: wtPath,
      ownedWorktree: true,
      headSha,
      sourceBranch,
      note: `已创建独立 detached worktree (origin/${sourceBranch}${headSha ? ` @ ${headSha}` : ""}): ${wtPath}${reasonSuffix}`,
    };
  }

  /**
   * If a target git repo directory is already occupied by another active collaboration chat
   * or has uncommitted local edits, optionally spin up an isolated worktree based on HEAD.
   */
  async ensureConflictFreeWorktree({ ownerId = "", cwd = "", occupiedPaths = null, slug = "" } = {}) {
    if (!cwd || !fs.existsSync(cwd)) {
      return { repoPath: "", worktreePath: cwd || "", ownedWorktree: false, isolated: false, note: "" };
    }
    const info = await this.inspectGitDir(cwd);
    if (!info) {
      return { repoPath: "", worktreePath: path.resolve(cwd), ownedWorktree: false, isolated: false, note: "" };
    }

    const realRoot = this.safeRealpath(info.repoRoot);
    const rawOccupied = occupiedPaths || this.getOccupiedPaths(ownerId);
    const occupiedSet = new Set([...(rawOccupied || [])].map((p) => this.safeRealpath(p)).filter(Boolean));
    const isOccupied = occupiedSet.has(realRoot);

    if (!isOccupied) {
      return {
        repoPath: info.repoRoot,
        worktreePath: path.resolve(cwd),
        ownedWorktree: false,
        isolated: false,
        note: "",
      };
    }

    const safeRepo = path.basename(info.repoRoot).replace(/[^a-zA-Z0-9._-]+/g, "_") || "repo";
    const safeSlug = String(slug || ownerId || Date.now()).replace(/[^a-zA-Z0-9._-]+/g, "_");
    const wtPath = path.join(this.worktreesDir, `${safeRepo}-${safeSlug}`);
    fs.mkdirSync(this.worktreesDir, { recursive: true });

    if (fs.existsSync(wtPath) && this.isLinkedWorktree(wtPath)) {
      return {
        repoPath: info.repoRoot,
        worktreePath: wtPath,
        ownedWorktree: true,
        isolated: true,
        note: `检测到目录 ${info.repoRoot} 正被其他活跃协作对话占用，已复用独立 worktree: ${wtPath}`,
      };
    }

    if (fs.existsSync(wtPath)) {
      await fs.promises.rm(wtPath, { recursive: true, force: true });
      invalidateDirCache(wtPath);
    }
    await this.execCmd("git", ["-C", info.repoRoot, "worktree", "prune"], { timeoutMs: 15000 }).catch(() => {});

    const addRes = await this.execCmd("git", ["-C", info.repoRoot, "worktree", "add", "--detach", wtPath, "HEAD"], {
      timeoutMs: 60000,
    });
    if (addRes.code !== 0) {
      this.logger.warn?.(`[worktree] failed to isolate occupied repo ${info.repoRoot}: ${addRes.stderr || addRes.stdout}`);
      return {
        repoPath: info.repoRoot,
        worktreePath: path.resolve(cwd),
        ownedWorktree: false,
        isolated: false,
        note: "",
      };
    }
    invalidateDirCache(wtPath);

    return {
      repoPath: info.repoRoot,
      worktreePath: wtPath,
      ownedWorktree: true,
      isolated: true,
      note: `检测到目录 ${info.repoRoot} 正被其他活跃协作对话占用，已自动派生独立 worktree: ${wtPath}`,
    };
  }

  startDepsWarmup(ownerKey, worktreePath, { ownedWorktree = true, onStateChange = null } = {}) {
    if (!this.config.autoInstallDeps || !ownedWorktree || !worktreePath) return null;
    const lockPath = path.join(worktreePath, "pnpm-lock.yaml");
    const nmPath = path.join(worktreePath, "node_modules");
    if (!fs.existsSync(lockPath) || fs.existsSync(nmPath)) return null;

    const existing = this._warmups.get(ownerKey);
    if (existing && !existing.done) return existing;

    const entry = { done: false, promise: null };
    entry.promise = (async () => {
      try {
        const res = await this.execCmd(
          "pnpm",
          ["install", "--offline", "--frozen-lockfile", "--ignore-scripts"],
          {
            cwd: worktreePath,
            env: { SKIP_WORKSPACE_POSTINSTALL: "1" },
            timeoutMs: 60000,
          },
        );
        if (res.code === 0) {
          this.logger.log?.(`[worktree] deps warmed (offline pnpm --ignore-scripts) for ${ownerKey}`);
        } else {
          this.logger.warn?.(
            `[worktree] offline pnpm install exited ${res.code} for ${ownerKey}: ${(res.stderr || res.stdout).slice(0, 200)}`,
          );
        }
      } catch (err) {
        this.logger.warn?.(`[worktree] deps warmup skipped for ${ownerKey}: ${err.message}`);
      } finally {
        entry.done = true;
        onStateChange?.(false);
      }
    })();

    this._warmups.set(ownerKey, entry);
    onStateChange?.(true);
    return entry;
  }

  isWarming(ownerKey) {
    const entry = this._warmups.get(ownerKey);
    return Boolean(entry && !entry.done);
  }

  async waitForDepsWarmup(ownerKey, { capMs = 25000, abortPromise = null } = {}) {
    const entry = this._warmups.get(ownerKey);
    if (!entry || entry.done || !entry.promise) return;
    let capTimer;
    const capPromise = new Promise((resolve) => {
      capTimer = setTimeout(resolve, capMs);
      capTimer.unref?.();
    });
    const racers = [entry.promise, capPromise];
    if (abortPromise) racers.push(abortPromise);
    try {
      await Promise.race(racers);
    } finally {
      clearTimeout(capTimer);
    }
  }

  async cleanupWorktree({ worktreePath = "", repoPath = "", ownedWorktree = false, ownerKey = "" } = {}) {
    if (ownerKey) this._warmups.delete(ownerKey);
    if (!ownedWorktree || !worktreePath) return false;
    const resolvedWt = path.resolve(worktreePath);
    const resolvedBase = path.resolve(this.worktreesDir);
    if (!resolvedWt.startsWith(resolvedBase + path.sep)) return false;

    try {
      if (repoPath && fs.existsSync(repoPath)) {
        try {
          await this.execCmd("git", ["-C", repoPath, "worktree", "remove", "--force", resolvedWt], {
            timeoutMs: 90000,
          });
        } catch (removeErr) {
          this.logger.warn?.(
            `[worktree] git worktree remove fallback to async rm for ${resolvedWt}: ${removeErr.message}`,
          );
          if (fs.existsSync(resolvedWt)) {
            await fs.promises.rm(resolvedWt, { recursive: true, force: true });
          }
        }
        await this.execCmd("git", ["-C", repoPath, "worktree", "prune"], { timeoutMs: 20000 }).catch(() => {});
      } else if (fs.existsSync(resolvedWt)) {
        await fs.promises.rm(resolvedWt, { recursive: true, force: true });
      }
      invalidateDirCache(resolvedWt);
      return true;
    } catch (err) {
      this.logger.warn?.(`[worktree] cleanup failed for ${resolvedWt}: ${err.message}`);
      return false;
    }
  }
}
