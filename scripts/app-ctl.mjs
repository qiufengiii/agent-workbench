#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_DEV_DATA_SUBDIR,
  DEV_ADMIN_PORT,
  RELEASE_ADMIN_PORT,
  normalizeMode,
} from "../src/runtime-profile.mjs";
import {
  checkStaleMarkerDifferentSession,
  clearLockedUseMarker,
  fallbackLockWithVerification,
  hasLockedUseMarker,
  resolveLockedUseMarkerPath,
} from "../src/locked-use-manager.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

export const STRIPPED_BRIDGE_ENV_SUFFIX_RE =
  /_(BRIDGE_ENV|ADMIN_PORT|BRIDGE_DATA_DIR|BRIDGE_CODE_DIR|BRIDGE_URL|CHAT_ID|PREVIEW_DOMAIN|BROWSER_CTL|RUNTIME_MODE)$/i;

export const STRIPPED_BRIDGE_ENV_KEYS = Object.freeze([
  // Runtime profile & native app overrides (target .app must strictly use its own Info.plist)
  "WORKBENCH_ADMIN_PORT",
  "WORKBENCH_ADMIN_HOST",
  "WORKBENCH_ADMIN_URL",
  "WORKBENCH_BRIDGE_ENV",
  "WORKBENCH_BRIDGE_DATA_DIR",
  "WORKBENCH_BRIDGE_CODE_DIR",
  "WORKBENCH_BRIDGE_URL",
  "WORKBENCH_AUTOSTART_BRIDGE",
  "WORKBENCH_BRIDGE_CONFIG",
  "WORKBENCH_CONFIG_PATH",
  "WORKBENCH_CODE_DIR",
  "WORKBENCH_DATA_DIR",
  "WORKBENCH_RUNTIME_MODE",
  // Daemon / remote tunnel overrides
  "WORKBENCH_TUNNEL_PORT",
  "WORKBENCH_REMOTE_PASSWORD",
  // Collab session-scoped env vars injected by parent bridge
  "WORKBENCH_CHAT_ID",
  "WORKBENCH_MEMBER_ID",
  "WORKBENCH_PREVIEW_DOMAIN",
  "WORKBENCH_BROWSER_CTL",
]);

export function createCleanChildEnv(baseEnv = process.env, { stripBundleId = false } = {}) {
  const cleanEnv = { ...baseEnv };
  for (const key of STRIPPED_BRIDGE_ENV_KEYS) {
    delete cleanEnv[key];
  }
  for (const key of Object.keys(cleanEnv)) {
    if (STRIPPED_BRIDGE_ENV_SUFFIX_RE.test(key)) {
      delete cleanEnv[key];
    }
  }
  if (stripBundleId) {
    delete cleanEnv.__CFBundleIdentifier;
  }
  return cleanEnv;
}

const MODES = {
  release: {
    mode: "release",
    label: "构建版 (Release)",
    appName: "AgentWorkbench",
    bundleId: "local.agent.workbench.admin",
    appPath: path.join(os.homedir(), "Applications", "AgentWorkbench.app"),
    legacyAppPath: path.join(ROOT_DIR, "macos", "AgentWorkbench.app"),
    dataDir: ROOT_DIR,
    port: RELEASE_ADMIN_PORT,
    execPattern: "/AgentWorkbench.app/Contents/MacOS/AgentWorkbench",
  },
  dev: {
    mode: "dev",
    label: "开发版 (Dev)",
    appName: "AgentWorkbenchDev",
    bundleId: "local.agent.workbench.dev",
    appPath: path.join(ROOT_DIR, "dist", "dev", "AgentWorkbenchDev.app"),
    legacyAppPath: "",
    dataDir: path.join(ROOT_DIR, DEFAULT_DEV_DATA_SUBDIR),
    port: DEV_ADMIN_PORT,
    execPattern: "/AgentWorkbenchDev.app/Contents/MacOS/AgentWorkbenchDev",
  },
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readPidFile(pidPath) {
  if (!fs.existsSync(pidPath)) return null;
  const raw = fs.readFileSync(pidPath, "utf8").trim();
  const pid = Number(raw);
  return Number.isInteger(pid) && pid > 1 ? pid : null;
}

function listProcesses() {
  try {
    const out = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
    return out
      .split("\n")
      .map((line) => {
        const m = line.trim().match(/^(\d+)\s+(.+)$/);
        return m ? { pid: Number(m[1]), command: m[2] } : null;
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function findListeningAdminPids(port) {
  try {
    const out = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const pids = [...new Set(out.split(/\s+/).map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 1))];
    if (!pids.length) return [];
    const procs = listProcesses();
    const byPid = new Map(procs.map((p) => [p.pid, p.command]));
    return pids.filter((pid) => {
      const cmd = byPid.get(pid) || "";
      return cmd.includes("admin-server.mjs");
    });
  } catch {
    return [];
  }
}

async function terminatePids(pids, label) {
  const alive = [...new Set(pids)].filter((pid) => pid !== process.pid && isPidAlive(pid));
  if (!alive.length) return false;
  for (const pid of alive) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Ignore already exited
    }
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (alive.every((pid) => !isPidAlive(pid))) {
      console.log(`[app-ctl] stopped ${label} (PID: ${alive.join(", ")})`);
      return true;
    }
    await sleep(150);
  }
  const stubborn = alive.filter((pid) => isPidAlive(pid));
  for (const pid of stubborn) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Ignore
    }
  }
  console.log(`[app-ctl] force-stopped ${label} (PID: ${stubborn.join(", ")})`);
  return true;
}

async function fetchLockedUseStatus(port, { fetchFn = globalThis.fetch, timeoutMs = 1500 } = {}) {
  try {
    const resp = await fetchFn(`http://127.0.0.1:${port}/api/locked-use/status`, {
      headers: { "X-Requested-With": "fetch" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) return { reachable: false, status: null };
    const data = await resp.json();
    const status = data?.status && typeof data.status === "object" ? data.status : null;
    return { reachable: Boolean(status), status };
  } catch {
    return { reachable: false, status: null };
  }
}

function isLockedUseRuntimeActive(status) {
  if (!status || typeof status !== "object") return false;
  return Boolean(
    status.lockedUseActive === true ||
      status.curtainActive === true ||
      status.state === "active" ||
      status.state === "unlocking" ||
      status.state === "relocking" ||
      (Number(status.activeLeaseCount) || 0) > 0,
  );
}

function isLockedUseStatusActive(status) {
  if (!status || typeof status !== "object") return false;
  return Boolean(isLockedUseRuntimeActive(status) || status.persistedMarkerActive === true);
}

function isLockedUseConfirmedLocked(status) {
  if (!status || typeof status !== "object") return false;
  return Boolean(
    status.screenLocked === true &&
      status.lockedUseActive !== true &&
      status.state !== "unlocking" &&
      status.state !== "relocking",
  );
}

export async function ensureLockedUseRelockedBeforeStop(cfg = {}, deps = {}) {
  const fetchFn = typeof deps.fetchFn === "function" ? deps.fetchFn : globalThis.fetch;
  const sleepFn = typeof deps.sleepFn === "function" ? deps.sleepFn : sleep;
  const platform = deps.platform || process.platform;
  const logger = deps.logger || console;
  const statusTimeoutMs = Math.max(100, Number(deps.statusTimeoutMs) || 1500);
  const relockTimeoutMs = Math.max(100, Number(deps.relockTimeoutMs) || 3500);
  const pollTimeoutMs = Math.max(100, Number(deps.pollTimeoutMs) || 3500);
  const pollIntervalMs = Math.max(10, Number(deps.pollIntervalMs) || 150);
  const verifyTimeoutMs =
    deps.verifyTimeoutMs !== undefined ? Math.max(0, Number(deps.verifyTimeoutMs) || 0) : 2000;
  const verifyIntervalMs = Math.max(10, Number(deps.verifyIntervalMs) || 100);
  const checkScreenLockedFn =
    typeof deps.checkScreenLockedFn === "function" ? deps.checkScreenLockedFn : null;
  const fallbackSystemLockFn =
    typeof deps.fallbackSystemLockFn === "function" ? deps.fallbackSystemLockFn : null;
  const getSessionUuidFn =
    typeof deps.getSessionUuidFn === "function" ? deps.getSessionUuidFn : null;

  const markerPath = resolveLockedUseMarkerPath({
    dataDir: cfg.dataDir || "",
    stateDir: cfg.stateDir || "",
    markerPath: cfg.markerPath || "",
  });
  const persistedMarkerExists = hasLockedUseMarker(markerPath);
  const port = Number(cfg.port);
  const initialFetch =
    Number.isInteger(port) && port > 0
      ? await fetchLockedUseStatus(port, { fetchFn, timeoutMs: statusTimeoutMs })
      : { reachable: false, status: null };
  const serverReachable = initialFetch.reachable;
  const status = initialFetch.status;
  const runtimeActive = isLockedUseRuntimeActive(status);
  const needsRelock = persistedMarkerExists || isLockedUseStatusActive(status);
  const allowSessionMismatchSkip = !runtimeActive && persistedMarkerExists;

  if (!needsRelock) {
    return {
      ok: true,
      action: "noop",
      serverReachable,
      persistedMarkerExists: false,
      relocked: false,
      fallbackUsed: false,
      markerCleared: false,
    };
  }

  if (allowSessionMismatchSkip) {
    const sessionCheck = await checkStaleMarkerDifferentSession({
      markerPath,
      platform,
      hasCustomFallback: Boolean(fallbackSystemLockFn),
      getSessionUuidFn,
    });
    if (sessionCheck.differentSession) {
      let markerCleared = false;
      try {
        markerCleared = clearLockedUseMarker(markerPath);
      } catch (err) {
        logger.warn?.(`[app-ctl] 清理跨会话过期标记失败: ${err?.message || err}`);
      }
      logger.warn?.(
        `[app-ctl] 检测到残留标记 sessionUuid (${sessionCheck.markerSessionUuid}) 与当前登录会话 (${sessionCheck.currentSessionUuid}) 不一致，跳过锁屏并清理过期标记`,
      );
      return {
        ok: true,
        action: "cleared_different_session",
        differentSession: true,
        serverReachable,
        persistedMarkerExists: hasLockedUseMarker(markerPath),
        relocked: false,
        fallbackUsed: false,
        markerCleared,
        markerSessionUuid: sessionCheck.markerSessionUuid,
        currentSessionUuid: sessionCheck.currentSessionUuid,
      };
    }
  }

  let serverRelockFailedReason = "";
  if (serverReachable) {
    logger.log?.(`[app-ctl] 检测到受控解锁活跃或残留标记，停服前先请求回锁 (:${port}) ...`);
    let relockOk = false;
    let confirmedLocked = false;
    try {
      const resp = await fetchFn(`http://127.0.0.1:${port}/api/locked-use/relock`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "fetch",
        },
        body: JSON.stringify({ reason: "app_ctl_stop" }),
        signal: AbortSignal.timeout(relockTimeoutMs),
      });
      if (resp.ok) {
        relockOk = true;
        try {
          const data = await resp.json();
          if (
            data?.differentSession === true ||
            data?.action === "cleared_different_session"
          ) {
            logger.warn?.(
              `[app-ctl] 服务端判定残留标记属于旧登录会话 (${data.markerSessionUuid || "unknown"})，已清理并跳过回锁与兜底`,
            );
            return {
              ok: true,
              action: "cleared_different_session",
              differentSession: true,
              serverReachable: true,
              persistedMarkerExists: hasLockedUseMarker(markerPath),
              relocked: false,
              fallbackUsed: false,
              markerCleared: Boolean(data.markerCleared ?? !hasLockedUseMarker(markerPath)),
              ...(data.markerSessionUuid ? { markerSessionUuid: data.markerSessionUuid } : {}),
              ...(data.currentSessionUuid ? { currentSessionUuid: data.currentSessionUuid } : {}),
            };
          }
          if (isLockedUseConfirmedLocked(data?.status)) {
            confirmedLocked = true;
          }
        } catch {
          // Proceed to status poll
        }
      } else {
        serverRelockFailedReason = `HTTP ${resp.status}`;
      }
    } catch (err) {
      serverRelockFailedReason = String(err?.message || err || "relock request failed");
    }

    if (relockOk && !confirmedLocked) {
      const deadline = Date.now() + pollTimeoutMs;
      while (Date.now() < deadline) {
        const remaining = deadline - Date.now();
        const polled = await fetchLockedUseStatus(port, {
          fetchFn,
          timeoutMs: Math.min(statusTimeoutMs, Math.max(100, remaining)),
        });
        if (polled.reachable && isLockedUseConfirmedLocked(polled.status)) {
          confirmedLocked = true;
          break;
        }
        const waitMs = Math.min(pollIntervalMs, Math.max(1, deadline - Date.now()));
        if (waitMs > 0 && Date.now() < deadline) {
          await sleepFn(waitMs);
        }
      }
      if (!confirmedLocked) {
        serverRelockFailedReason = `poll timeout (${pollTimeoutMs}ms)`;
      }
    }

    if (confirmedLocked) {
      let markerCleared = false;
      try {
        markerCleared = clearLockedUseMarker(markerPath);
      } catch (err) {
        logger.warn?.(`[app-ctl] 清理已锁屏标记失败: ${err?.message || err}`);
      }
      logger.log?.(`[app-ctl] 停服前已确认回锁完成 (:${port})`);
      return {
        ok: true,
        action: "relocked_via_server",
        serverReachable: true,
        persistedMarkerExists,
        relocked: true,
        fallbackUsed: false,
        markerCleared,
      };
    }
  } else {
    serverRelockFailedReason = "server unreachable";
  }

  logger.warn?.(
    `[app-ctl] 停服前服务回锁未确认 (${serverRelockFailedReason})，尝试本地兜底锁屏核验...`,
  );
  const fb = await fallbackLockWithVerification({
    reason: "app_ctl_stop_fallback",
    markerPath,
    platform,
    checkScreenLockedFn,
    fallbackSystemLockFn,
    getSessionUuidFn,
    allowSessionMismatchSkip,
    verifyTimeoutMs,
    verifyIntervalMs,
    sleepFn,
    logger,
  });

  if (fb.differentSession) {
    logger.warn?.(
      `[app-ctl] 检测到残留标记 sessionUuid (${fb.markerSessionUuid}) 与当前登录会话 (${fb.currentSessionUuid}) 不一致，已清理过期标记`,
    );
    return {
      ok: true,
      action: "cleared_different_session",
      differentSession: true,
      serverReachable,
      persistedMarkerExists: hasLockedUseMarker(markerPath),
      relocked: false,
      fallbackUsed: false,
      markerCleared: Boolean(fb.markerCleared),
      fallback: fb,
    };
  }

  if (fb.skipped) {
    logger.warn?.(`[app-ctl] 当前平台 (${platform}) 跳过本地兜底锁屏，保留活跃标记`);
    return {
      ok: false,
      action: "fallback_unsupported_platform",
      serverReachable,
      persistedMarkerExists: hasLockedUseMarker(markerPath),
      relocked: false,
      fallbackUsed: false,
      markerCleared: false,
      fallback: fb,
    };
  }

  if (fb.ok) {
    if (fb.alreadyLocked) {
      logger.log?.("[app-ctl] 检测到本机已锁屏，已清理残留活跃标记");
    } else {
      logger.log?.(`[app-ctl] 本地兜底锁屏已确认锁定 (method=${fb.method || "fallback"})`);
    }
    return {
      ok: true,
      action: fb.alreadyLocked ? "already_locked_cleared" : "fallback_locked",
      serverReachable,
      persistedMarkerExists: hasLockedUseMarker(markerPath),
      relocked: true,
      fallbackUsed: !fb.alreadyLocked,
      markerCleared: Boolean(fb.markerCleared),
      fallback: fb,
    };
  }

  logger.warn?.(`[app-ctl] 警告：本地兜底锁屏未能确认已锁屏 (${fb.error || "unknown"})，保留残留标记`);
  return {
    ok: false,
    action: "fallback_unconfirmed",
    serverReachable,
    persistedMarkerExists: hasLockedUseMarker(markerPath),
    relocked: false,
    fallbackUsed: true,
    markerCleared: false,
    fallback: fb,
  };
}

async function stopMode(modeName, opts = {}) {
  const cfg = resolveModeCfg(modeName, opts);

  // 0. Ensure any active/stale locked-use unlock session is relocked BEFORE stopping processes
  await ensureLockedUseRelockedBeforeStop(cfg);

  const procs = listProcesses();

  // 1. Stop macOS app matching ONLY this mode's exact executable name
  const appPids = procs.filter((p) => p.command.includes(cfg.execPattern)).map((p) => p.pid);
  await terminatePids(appPids, `${cfg.label} 客户端`);

  // 2. Stop admin-server matching ONLY this mode's PID file or exact port
  const pidPath = path.join(cfg.dataDir, "state", "admin.pid");
  const serverPids = [];
  const fromFile = readPidFile(pidPath);
  if (fromFile && isPidAlive(fromFile)) serverPids.push(fromFile);
  for (const pid of findListeningAdminPids(cfg.port)) {
    if (!serverPids.includes(pid)) serverPids.push(pid);
  }
  await terminatePids(serverPids, `${cfg.label} 后台服务 (:${cfg.port})`);
  try {
    if (fs.existsSync(pidPath)) {
      const pid = readPidFile(pidPath);
      if (!pid || !isPidAlive(pid)) fs.unlinkSync(pidPath);
    }
  } catch {
    // Non-fatal
  }
}

async function fetchStatus(port) {
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/api/status`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    return data?.status || null;
  } catch {
    return null;
  }
}

async function waitForServer(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await fetchStatus(port);
    if (status) return status;
    await sleep(300);
  }
  return null;
}

function runBuild(args) {
  const cleanEnv = createCleanChildEnv();
  const res = spawnSync("bash", [path.join(ROOT_DIR, "macos", "build.sh"), ...args], {
    cwd: ROOT_DIR,
    stdio: "inherit",
    env: cleanEnv,
  });
  if (res.status !== 0) {
    process.exit(res.status || 1);
  }
}

function needsDevAppBuild(appPath) {
  const binPath = path.join(appPath, "Contents", "MacOS", "AgentWorkbenchDev");
  if (!fs.existsSync(binPath)) return true;
  const binMtime = fs.statSync(binPath).mtimeMs;
  const sources = [path.join(ROOT_DIR, "macos", "main.swift"), path.join(ROOT_DIR, "macos", "build.sh")];
  return sources.some((src) => fs.existsSync(src) && fs.statSync(src).mtimeMs > binMtime);
}

function openApp(appPath) {
  const cleanEnv = createCleanChildEnv(process.env, { stripBundleId: true });
  const res = spawnSync("open", [appPath], {
    stdio: "inherit",
    env: cleanEnv,
  });
  if (res.status !== 0) {
    throw new Error(`Failed to open ${appPath}`);
  }
}

function readBundleMeta(appPath) {
  const metaPath = path.join(appPath, "Contents", "Resources", "app", "build-meta.json");
  if (!fs.existsSync(metaPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(metaPath, "utf8"));
  } catch {
    return null;
  }
}

function movePath(src, dst) {
  try {
    fs.renameSync(src, dst);
  } catch (err) {
    if (err?.code === "EXDEV") {
      execFileSync("mv", [src, dst], { stdio: "inherit" });
    } else {
      throw err;
    }
  }
}

function cleanupLegacyReleaseApp() {
  const legacy = MODES.release.legacyAppPath;
  if (legacy && fs.existsSync(legacy) && fs.existsSync(MODES.release.appPath)) {
    fs.rmSync(legacy, { recursive: true, force: true });
    console.log(`[app-ctl] cleaned up legacy bundle: ${legacy}`);
  }
}

function buildExtraBuildArgs(opts) {
  const extra = [];
  if (opts.dataDir) extra.push("--data-dir", opts.dataDir);
  if (opts.port) extra.push("--port", String(opts.port));
  return extra;
}

function resolveModeCfg(modeName, opts = {}) {
  const base = MODES[modeName];
  const appPath = opts.out
    ? path.resolve(opts.out)
    : opts.installDir
      ? path.join(path.resolve(opts.installDir), `${base.appName}.app`)
      : base.appPath;
  const dataDir = opts.dataDir ? path.resolve(opts.dataDir) : base.dataDir;
  const port = opts.port ? Number(opts.port) : base.port;
  return { ...base, appPath, dataDir, port };
}

async function cmdDevApp(opts) {
  const cfg = resolveModeCfg("dev", opts);
  if (opts.rebuild || needsDevAppBuild(cfg.appPath)) {
    console.log("[app-ctl] building AgentWorkbenchDev.app ...");
    const buildArgs = ["--mode", "dev", ...buildExtraBuildArgs(opts)];
    if (opts.out) buildArgs.push("--out", cfg.appPath);
    else if (opts.installDir) buildArgs.push("--install-dir", path.resolve(opts.installDir));
    runBuild(buildArgs);
  }
  console.log(`[app-ctl] opening ${cfg.appPath} (port :${cfg.port}, dataDir: ${cfg.dataDir})`);
  openApp(cfg.appPath);
  const status = await waitForServer(cfg.port, 12000);
  if (status) {
    const rt = status.runtime || {};
    console.log(`[app-ctl] Dev ready -> http://127.0.0.1:${rt.port || cfg.port} (PID ${rt.pid || "?"}, dataDir=${rt.dataDir || cfg.dataDir})`);
  } else {
    console.log(`[app-ctl] Dev app launched; check ${path.join(cfg.dataDir, "state", "desktop-boot.log")} if UI does not load.`);
  }
}

async function cmdRelease(opts) {
  const cfg = resolveModeCfg("release", opts);
  // 1. Build into staging FIRST so any build/syntax error never disrupts the running release app
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-release-stage-"));
  const stagedApp = path.join(stagingDir, `${cfg.appName}.app`);
  try {
    console.log("[app-ctl] building self-contained Release app in staging...");
    runBuild(["--mode", "release", "--out", stagedApp, ...buildExtraBuildArgs(opts)]);

    if (opts.noRestart) {
      fs.mkdirSync(path.dirname(cfg.appPath), { recursive: true });
      const backup = fs.existsSync(cfg.appPath) ? path.join(stagingDir, "old.app") : "";
      if (backup) movePath(cfg.appPath, backup);
      movePath(stagedApp, cfg.appPath);
      console.log(`[app-ctl] installed Release app -> ${cfg.appPath} (running service untouched; run 'npm run release:restart' when ready)`);
      return;
    }

    // 2. Gracefully stop old Release app + old Release server
    await stopMode("release", opts);

    // 3. Swap newly built Release bundle into ~/Applications/AgentWorkbench.app
    fs.mkdirSync(path.dirname(cfg.appPath), { recursive: true });
    const backup = fs.existsSync(cfg.appPath) ? path.join(stagingDir, "old.app") : "";
    if (backup) movePath(cfg.appPath, backup);
    movePath(stagedApp, cfg.appPath);

    // 4. Remove legacy macos/AgentWorkbench.app so Spotlight has only one Release app
    cleanupLegacyReleaseApp();

    // 5. Launch Release app & verify bundled server is up
    console.log(`[app-ctl] launching Release app -> ${cfg.appPath}`);
    openApp(cfg.appPath);
    const status = await waitForServer(cfg.port, 15000);
    if (status) {
      const rt = status.runtime || {};
      console.log(
        `[app-ctl] Release running -> http://127.0.0.1:${rt.port || cfg.port}` +
          ` | version=${rt.version || "?"} | bundled=${Boolean(rt.bundled)} | buildTime=${rt.buildTime || "-"}` +
          ` | codeDir=${rt.codeDir || "?"} | dataDir=${rt.dataDir || cfg.dataDir}`,
      );
    } else {
      console.warn(`[app-ctl] Release app launched, waiting for :${cfg.port} timed out; check state/desktop-boot.log`);
    }
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

async function cmdRestart(modeName, opts = {}) {
  const cfg = resolveModeCfg(modeName, opts);
  if (!fs.existsSync(cfg.appPath)) {
    throw new Error(`${cfg.label} 尚未构建：${cfg.appPath}（请先运行 ${modeName === "dev" ? "npm run build:dev" : "npm run build:release"}）`);
  }
  await stopMode(modeName, opts);
  if (modeName === "release") cleanupLegacyReleaseApp();
  openApp(cfg.appPath);
  const status = await waitForServer(cfg.port, 15000);
  if (status) {
    const rt = status.runtime || {};
    console.log(`[app-ctl] ${cfg.label} ready -> http://127.0.0.1:${rt.port || cfg.port} (PID ${rt.pid || "?"}, codeDir=${rt.codeDir || "?"})`);
  } else {
    console.warn(`[app-ctl] ${cfg.label} launched, waiting for :${cfg.port} timed out.`);
  }
}

async function cmdStatus() {
  const procs = listProcesses();
  for (const modeName of ["release", "dev"]) {
    const cfg = MODES[modeName];
    const status = await fetchStatus(cfg.port);
    const appPids = procs.filter((p) => p.command.includes(cfg.execPattern)).map((p) => p.pid);
    const installed = fs.existsSync(cfg.appPath);
    const meta = installed ? readBundleMeta(cfg.appPath) : null;
    const rt = status?.runtime || null;
    const stateLabel = status
      ? `RUNNING (http://127.0.0.1:${cfg.port}, PID ${rt?.pid || "?"})`
      : "STOPPED";
    console.log(`\n=== ${cfg.label} ===`);
    console.log(`  服务状态 : ${stateLabel}`);
    console.log(`  客户端   : ${appPids.length ? `RUNNING (PID ${appPids.join(", ")})` : "STOPPED"}`);
    console.log(`  安装包   : ${installed ? cfg.appPath : `未构建 (${cfg.appPath})`}`);
    if (meta) {
      console.log(`  快照版本 : v${meta.version} (buildTime=${meta.buildTime})`);
    }
    if (rt) {
      console.log(`  运行代码 : ${rt.codeDir}${rt.bundled ? " [独立快照]" : " [工作区源码]"}`);
      console.log(`  数据目录 : ${rt.dataDir}`);
      console.log(`  桥接服务 : running=${Boolean(status.running)} connected=${Boolean(status.connected)} paused=${Boolean(status.paused)}`);
    } else if (status) {
      console.log(`  运行代码 : 旧版未标记 runtime（建议运行 npm run release 切换至独立构建版）`);
      console.log(`  桥接服务 : running=${Boolean(status.running)} connected=${Boolean(status.connected)} paused=${Boolean(status.paused)}`);
    }
    if (cfg.legacyAppPath && fs.existsSync(cfg.legacyAppPath)) {
      console.log(`  旧版残留 : ${cfg.legacyAppPath}（执行 npm run release 或 npm run release:restart 时会自动清理）`);
    }
  }
  console.log("");
}

function parseArgs(argv) {
  const cmd = argv[0] || "status";
  const opts = {
    mode: "release",
    rebuild: false,
    noRestart: false,
    out: "",
    installDir: "",
    dataDir: "",
    port: 0,
  };
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--mode" && argv[i + 1]) {
      const m = normalizeMode(argv[++i]);
      if (!m) throw new Error(`Invalid mode: ${argv[i]}`);
      opts.mode = m;
    } else if (arg === "--dev") {
      opts.mode = "dev";
    } else if (arg === "--release") {
      opts.mode = "release";
    } else if (arg === "--rebuild") {
      opts.rebuild = true;
    } else if (arg === "--no-restart") {
      opts.noRestart = true;
    } else if (arg === "--out" && argv[i + 1]) {
      opts.out = argv[++i];
    } else if (arg === "--install-dir" && argv[i + 1]) {
      opts.installDir = argv[++i];
    } else if (arg === "--data-dir" && argv[i + 1]) {
      opts.dataDir = argv[++i];
    } else if (arg === "--port" && argv[i + 1]) {
      const p = Number(argv[++i]);
      if (!Number.isInteger(p) || p <= 0 || p > 65535) throw new Error(`Invalid port: ${argv[i]}`);
      opts.port = p;
    }
  }
  return { cmd, opts };
}

async function main() {
  const { cmd, opts } = parseArgs(process.argv.slice(2));
  switch (cmd) {
    case "dev-app":
      await cmdDevApp(opts);
      break;
    case "release":
      await cmdRelease(opts);
      break;
    case "open": {
      const cfg = resolveModeCfg(opts.mode, opts);
      if (!fs.existsSync(cfg.appPath)) {
        throw new Error(`${cfg.label} 尚未构建：${cfg.appPath}`);
      }
      openApp(cfg.appPath);
      break;
    }
    case "stop":
      await stopMode(opts.mode, opts);
      break;
    case "restart":
      await cmdRestart(opts.mode, opts);
      break;
    case "status":
      await cmdStatus();
      break;
    default:
      console.error(`Unknown command: ${cmd}`);
      process.exit(1);
  }
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(process.argv[1]));
  } catch {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
  }
})();

if (isDirectRun) {
  main().catch((err) => {
    console.error(`[app-ctl] ${err.message}`);
    process.exit(1);
  });
}
