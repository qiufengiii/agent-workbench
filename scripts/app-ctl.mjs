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

async function stopMode(modeName, opts = {}) {
  const cfg = resolveModeCfg(modeName, opts);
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
    await stopMode("release");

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
