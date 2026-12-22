import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "remote-tunnel.sh");
const BASH_BIN = fs.existsSync("/bin/bash") ? "/bin/bash" : "bash";

function makeTempDir(prefix = "remote-tunnel-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeExec(filePath, content) {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

function extractReclaimHelpers() {
  const src = fs.readFileSync(SCRIPT_PATH, "utf8");
  const m = src.match(/emit_remote_reclaim_helpers\(\) \{\n  cat <<'REMOTE_RECLAIM_LIB'\n([\s\S]*?)\nREMOTE_RECLAIM_LIB\n\}/);
  assert.ok(m, "Expected emit_remote_reclaim_helpers heredoc in scripts/remote-tunnel.sh");
  return m[1];
}

function runReclaimScenario({
  port = 18769,
  curlScript,
  ssScript,
  lsofScript,
  psScript,
  idScript,
  sudoScript,
  includeCurl = true,
  customCmd,
  killIgnoresTerm = false,
}) {
  const dir = makeTempDir("reclaim-");
  try {
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir);
    const killLog = path.join(dir, "kill.log");
    const aliveFile = path.join(dir, "alive.pids");
    fs.writeFileSync(killLog, "");
    fs.writeFileSync(aliveFile, "5555\n6666\n4242\n100\n200\n");

    if (includeCurl) {
      writeExec(path.join(binDir, "curl"), curlScript || `#!/bin/sh\nexit 28\n`);
    }
    writeExec(path.join(binDir, "ss"), ssScript || `#!/bin/sh\nexit 0\n`);
    writeExec(path.join(binDir, "lsof"), lsofScript || `#!/bin/sh\nexit 1\n`);
    writeExec(path.join(binDir, "ps"), psScript || `#!/bin/sh\nexit 1\n`);
    writeExec(path.join(binDir, "id"), idScript || `#!/bin/sh\nif [ "$1" = "-u" ]; then echo 0; else echo root; fi\n`);
    writeExec(path.join(binDir, "sudo"), sudoScript || `#!/bin/sh\nshift\nexec "$@"\n`);

    const wrapperPath = path.join(dir, "run.sh");
    const helpers = extractReclaimHelpers();
    const body = `set -euo pipefail
${helpers}
kill() {
  local sig="$1"
  local pid="$2"
  if [ "$sig" = "-0" ]; then
    grep -Fxq "$pid" "$MOCK_ALIVE_FILE"
    return $?
  fi
  printf '%s %s\\n' "$sig" "$pid" >> "$MOCK_KILL_LOG"
  if [ "$sig" = "-TERM" ] && [ "\${MOCK_IGNORE_TERM:-0}" = "1" ]; then
    return 0
  fi
  if [ "$sig" = "-TERM" ] || [ "$sig" = "-KILL" ]; then
    grep -Fxv "$pid" "$MOCK_ALIVE_FILE" > "$MOCK_ALIVE_FILE.tmp" 2>/dev/null || true
    mv "$MOCK_ALIVE_FILE.tmp" "$MOCK_ALIVE_FILE"
    return 0
  fi
  return 1
}
${customCmd || `reclaim_stale_port ${port}`}
`;
    writeExec(wrapperPath, body);

    const envPath = includeCurl ? `${binDir}:/usr/bin:/bin` : `${binDir}`;
    const res = spawnSync(BASH_BIN, [wrapperPath], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: envPath,
        MOCK_KILL_LOG: killLog,
        MOCK_ALIVE_FILE: aliveFile,
        MOCK_IGNORE_TERM: killIgnoresTerm ? "1" : "0",
      },
      timeout: 15000,
    });
    const kills = fs.readFileSync(killLog, "utf8").trim().split("\n").filter(Boolean);
    return { status: res.status, stdout: res.stdout, stderr: res.stderr, kills };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function createMockLaunchctlEnv(dir) {
  const binDir = path.join(dir, "bin");
  const laDir = path.join(dir, "LaunchAgents");
  const stateDir = path.join(dir, "state");
  const lcState = path.join(dir, "launchd-loaded");
  const lcLog = path.join(dir, "launchctl.log");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(laDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(lcState, { recursive: true });
  fs.writeFileSync(lcLog, "");

  writeExec(
    path.join(binDir, "launchctl"),
    `#!/bin/sh
set -eu
echo "$*" >> "$MOCK_LC_LOG"
cmd="\${1:-}"
shift || true
case "$cmd" in
  enable)
    exit 0
    ;;
  bootstrap)
    plist="\${2:-}"
    label="$(basename "$plist" .plist)"
    printf '98765\\n' > "$MOCK_LC_STATE/$label"
    exit 0
    ;;
  bootout)
    target="\${1:-}"
    label="\${target##*/}"
    rm -f "$MOCK_LC_STATE/$label"
    exit 0
    ;;
  kickstart)
    if [ "\${1:-}" = "-k" ]; then
      shift
    fi
    target="\${1:-}"
    label="\${target##*/}"
    if [ -f "$MOCK_LC_STATE/$label" ]; then
      printf '98766\\n' > "$MOCK_LC_STATE/$label"
      exit 0
    fi
    exit 1
    ;;
  print)
    target="\${1:-}"
    label="\${target##*/}"
    if [ -f "$MOCK_LC_STATE/$label" ]; then
      pid="$(cat "$MOCK_LC_STATE/$label")"
      printf 'gui/501/%s = {\\n\\tstate = running\\n\\tpid = %s\\n}\\n' "$label" "$pid"
      exit 0
    fi
    exit 113
    ;;
  *)
    exit 1
    ;;
esac
`
  );

  writeExec(
    path.join(binDir, "ssh"),
    `#!/bin/sh
echo "$*" >> "$MOCK_SSH_LOG"
if printf '%s' "$*" | grep -q '__forwarder_health'; then
  printf '{"ok":true,"tunnelConnected":true,"listenPort":18765,"targetPort":18769}\\n'
  exit 0
fi
if printf '%s' "$*" | grep -q '/auth/status'; then
  printf '{"ok":true,"authRequired":true}\\n'
  exit 0
fi
exit 0
`
  );

  writeExec(
    path.join(binDir, "curl"),
    `#!/bin/sh
printf '{"ok":true,"authRequired":true}\\n'
exit 0
`
  );

  const sshLog = path.join(dir, "ssh.log");
  fs.writeFileSync(sshLog, "");

  return {
    binDir,
    laDir,
    stateDir,
    lcState,
    lcLog,
    sshLog,
    env: {
      ...process.env,
      PATH: `${binDir}:${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
      WORKBENCH_LAUNCH_AGENTS_DIR: laDir,
      WORKBENCH_LOCAL_STATE_DIR: stateDir,
      MOCK_LC_STATE: lcState,
      MOCK_LC_LOG: lcLog,
      MOCK_SSH_LOG: sshLog,
    },
  };
}

test("scripts/remote-tunnel.sh passes /bin/bash -n and documents new options", () => {
  const syntax = spawnSync(BASH_BIN, ["-n", SCRIPT_PATH], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);

  const help = spawnSync(BASH_BIN, [SCRIPT_PATH, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /install-autostart/);
  assert.match(help.stdout, /uninstall-autostart/);
  assert.match(help.stdout, /autostart-status/);
  assert.match(help.stdout, /--no-reclaim-stale/);

  const badEnv = spawnSync(BASH_BIN, [SCRIPT_PATH, "autostart-status"], {
    encoding: "utf8",
    env: { ...process.env, WORKBENCH_RECLAIM_STALE: "maybe" },
  });
  assert.notEqual(badEnv.status, 0);
  assert.match(badEnv.stderr, /Invalid WORKBENCH_RECLAIM_STALE/);
});

test("reclaim_stale_port refuses to kill healthy active tunnel (HTTP 200 JSON)", () => {
  const res = runReclaimScenario({
    curlScript: `#!/bin/sh\nprintf '{"ok":true,"authRequired":true}\\n200'\n`,
    ssScript: `#!/bin/sh\necho 'LISTEN 0 128 127.0.0.1:18769 0.0.0.0:* users:(("sshd",pid=5555,fd=5))'\n`,
  });
  assert.equal(res.status, 10, res.stderr + res.stdout);
  assert.deepEqual(res.kills, []);
  assert.match(res.stderr, /refusing to kill healthy tunnel/);
});

test("reclaim_stale_port refuses to kill responding HTTP 401 listener", () => {
  const res = runReclaimScenario({
    curlScript: `#!/bin/sh\nprintf '{"error":"unauthorized"}\\n401'\n`,
    ssScript: `#!/bin/sh\necho 'LISTEN 0 128 127.0.0.1:18769 0.0.0.0:* users:(("sshd",pid=5555,fd=5))'\n`,
  });
  assert.equal(res.status, 10, res.stderr + res.stdout);
  assert.deepEqual(res.kills, []);
});

test("reclaim_stale_port refuses to kill non-sshd service (nginx)", () => {
  const res = runReclaimScenario({
    ssScript: `#!/bin/sh\necho 'LISTEN 0 128 127.0.0.1:18769 0.0.0.0:* users:(("nginx",pid=4242,fd=5))'\n`,
    psScript: `#!/bin/sh
pid=""
fmt=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -p) pid="$2"; shift 2 ;;
    -o) fmt="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [ "$pid" = "4242" ]; then
  case "$fmt" in
    comm=) echo "nginx" ;;
    args=) echo "nginx: worker process" ;;
    ppid=) echo "1" ;;
    user=) echo "root" ;;
  esac
  exit 0
fi
exit 1
`,
  });
  assert.equal(res.status, 11, res.stderr + res.stdout);
  assert.deepEqual(res.kills, []);
  assert.match(res.stderr, /not sshd/);
});

test("reclaim_stale_port refuses to kill sshd master daemon and [priv] monitor", () => {
  const psScript = `#!/bin/sh
pid=""
fmt=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -p) pid="$2"; shift 2 ;;
    -o) fmt="$2"; shift 2 ;;
    *) shift ;;
  esac
done
case "$pid:$fmt" in
  100:comm=) echo "sshd" ;;
  100:args=) echo "sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups" ;;
  100:ppid=) echo "1" ;;
  100:user=) echo "root" ;;
  200:comm=) echo "sshd" ;;
  200:args=) echo "sshd: alice [priv]" ;;
  200:ppid=) echo "100" ;;
  200:user=) echo "root" ;;
  *) exit 1 ;;
esac
`;
  const master = runReclaimScenario({
    ssScript: `#!/bin/sh\necho 'LISTEN 0 128 127.0.0.1:18769 0.0.0.0:* users:(("sshd",pid=100,fd=5))'\n`,
    psScript,
  });
  assert.equal(master.status, 11);
  assert.deepEqual(master.kills, []);

  const priv = runReclaimScenario({
    ssScript: `#!/bin/sh\necho 'LISTEN 0 128 127.0.0.1:18769 0.0.0.0:* users:(("sshd",pid=200,fd=5))'\n`,
    psScript,
  });
  assert.equal(priv.status, 11);
  assert.deepEqual(priv.kills, []);
});

test("reclaim_stale_port refuses to kill current SSH session ancestor PID", () => {
  const dir = makeTempDir("reclaim-ancestor-");
  try {
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir);
    const killLog = path.join(dir, "kill.log");
    fs.writeFileSync(killLog, "");
    writeExec(path.join(binDir, "curl"), `#!/bin/sh\nexit 28\n`);
    writeExec(
      path.join(binDir, "ss"),
      `#!/bin/sh\necho "LISTEN 0 128 127.0.0.1:18769 0.0.0.0:* users:((\\"sshd\\",pid=$TEST_ANCESTOR_PID,fd=5))"\n`
    );
    writeExec(
      path.join(binDir, "ps"),
      `#!/bin/sh
pid=""; fmt=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -p) pid="$2"; shift 2 ;;
    -o) fmt="$2"; shift 2 ;;
    *) shift ;;
  esac
done
case "$fmt" in
  comm=) echo "sshd" ;;
  args=) echo "sshd: root@notty" ;;
  ppid=) echo "100" ;;
  user=) echo "root" ;;
esac
`
    );
    writeExec(path.join(binDir, "id"), `#!/bin/sh\nif [ "$1" = "-u" ]; then echo 0; else echo root; fi\n`);

    const wrapper = path.join(dir, "run.sh");
    writeExec(
      wrapper,
      `set -euo pipefail
${extractReclaimHelpers()}
kill() {
  if [ "$1" = "-0" ]; then return 0; fi
  printf '%s %s\\n' "$1" "$2" >> "$MOCK_KILL_LOG"
  return 0
}
TEST_ANCESTOR_PID="$$"
export TEST_ANCESTOR_PID
reclaim_stale_port 18769
`
    );
    const run = spawnSync(BASH_BIN, [wrapper], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${binDir}:/usr/bin:/bin`, MOCK_KILL_LOG: killLog },
    });
    assert.equal(run.status, 11, run.stderr);
    assert.deepEqual(fs.readFileSync(killLog, "utf8").trim(), "");
    assert.match(run.stderr, /protected/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("reclaim_stale_port uses sudo -n fallback for non-root user owning the stale sshd session", () => {
  const dir = makeTempDir("reclaim-sudo-");
  try {
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir);
    const killLog = path.join(dir, "kill.log");
    const sudoLog = path.join(dir, "sudo.log");
    const aliveFile = path.join(dir, "alive.pids");
    fs.writeFileSync(killLog, "");
    fs.writeFileSync(sudoLog, "");
    fs.writeFileSync(aliveFile, "5555\n");

    writeExec(path.join(binDir, "curl"), `#!/bin/sh\nexit 28\n`);
    writeExec(path.join(binDir, "id"), `#!/bin/sh\nif [ "$1" = "-u" ]; then echo 1000; else echo alice; fi\n`);
    writeExec(
      path.join(binDir, "ss"),
      `#!/bin/sh
if [ "\${FROM_SUDO:-0}" = "1" ]; then
  echo 'LISTEN 0 128 127.0.0.1:18769 0.0.0.0:* users:(("sshd",pid=5555,fd=5))'
else
  echo 'LISTEN 0 128 127.0.0.1:18769 0.0.0.0:*'
fi
`
    );
    writeExec(
      path.join(binDir, "sudo"),
      `#!/bin/sh
printf '%s\\n' "$*" >> "$MOCK_SUDO_LOG"
shift
FROM_SUDO=1 exec "$@"
`
    );
    writeExec(
      path.join(binDir, "ps"),
      `#!/bin/sh
pid=""; fmt=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -p) pid="$2"; shift 2 ;;
    -o) fmt="$2"; shift 2 ;;
    *) shift ;;
  esac
done
case "$pid:$fmt" in
  5555:comm=) echo "sshd" ;;
  5555:args=) echo "sshd: alice" ;;
  5555:ppid=) echo "100" ;;
  5555:user=) echo "alice" ;;
  100:comm=) echo "sshd" ;;
  *) exit 1 ;;
esac
`
    );

    const wrapper = path.join(dir, "run.sh");
    writeExec(
      wrapper,
      `set -euo pipefail
${extractReclaimHelpers()}
kill() {
  local sig="$1"
  local pid="$2"
  if [ "$sig" = "-0" ]; then
    grep -Fxq "$pid" "$MOCK_ALIVE_FILE"
    return $?
  fi
  printf '%s %s\\n' "$sig" "$pid" >> "$MOCK_KILL_LOG"
  grep -Fxv "$pid" "$MOCK_ALIVE_FILE" > "$MOCK_ALIVE_FILE.tmp" 2>/dev/null || true
  mv "$MOCK_ALIVE_FILE.tmp" "$MOCK_ALIVE_FILE"
  return 0
}
reclaim_stale_port 18769
`
    );
    const run = spawnSync(BASH_BIN, [wrapper], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${binDir}:/usr/bin:/bin`,
        MOCK_KILL_LOG: killLog,
        MOCK_SUDO_LOG: sudoLog,
        MOCK_ALIVE_FILE: aliveFile,
      },
    });
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.deepEqual(fs.readFileSync(killLog, "utf8").trim().split("\n"), ["-TERM 5555"]);
    assert.match(fs.readFileSync(sudoLog, "utf8"), /ss -tlnp sport = :18769/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("reclaim_stale_port refuses foreign user sshd session when SSH user is non-root", () => {
  const res = runReclaimScenario({
    idScript: `#!/bin/sh\nif [ "$1" = "-u" ]; then echo 1000; else echo alice; fi\n`,
    ssScript: `#!/bin/sh
if [ "$1" = "-tlnp" ]; then
  echo 'LISTEN 0 128 127.0.0.1:18769 0.0.0.0:* users:(("sshd",pid=5555,fd=5))'
fi
`,
    psScript: `#!/bin/sh
pid=""; fmt=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -p) pid="$2"; shift 2 ;;
    -o) fmt="$2"; shift 2 ;;
    *) shift ;;
  esac
done
case "$pid:$fmt" in
  5555:comm=) echo "sshd" ;;
  5555:args=) echo "sshd: bob" ;;
  5555:ppid=) echo "100" ;;
  5555:user=) echo "bob" ;;
  100:comm=) echo "sshd" ;;
  *) exit 1 ;;
esac
`,
  });
  assert.equal(res.status, 11, res.stderr + res.stdout);
  assert.deepEqual(res.kills, []);
  assert.match(res.stderr, /belongs to user=bob/);
});

test("reclaim_stale_port kills half-open stale sshd via SIGTERM, and escalates to SIGKILL when needed", () => {
  const psScript = `#!/bin/sh
pid=""; fmt=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -p) pid="$2"; shift 2 ;;
    -o) fmt="$2"; shift 2 ;;
    *) shift ;;
  esac
done
case "$pid:$fmt" in
  5555:comm=) echo "sshd" ;;
  5555:args=) echo "sshd: root" ;;
  5555:ppid=) echo "100" ;;
  5555:user=) echo "root" ;;
  100:comm=) echo "sshd" ;;
  100:args=) echo "sshd: /usr/sbin/sshd -D [listener]" ;;
  100:ppid=) echo "1" ;;
  *) exit 1 ;;
esac
`;

  const termOk = runReclaimScenario({
    ssScript: `#!/bin/sh\necho 'LISTEN 0 128 127.0.0.1:18769 0.0.0.0:* users:(("sshd",pid=5555,fd=5))'\n`,
    psScript,
  });
  assert.equal(termOk.status, 0, termOk.stderr + termOk.stdout);
  assert.deepEqual(termOk.kills, ["-TERM 5555"]);

  const killEscalated = runReclaimScenario({
    ssScript: `#!/bin/sh\necho 'LISTEN 0 128 127.0.0.1:18769 0.0.0.0:* users:(("sshd",pid=5555,fd=5))'\n`,
    psScript,
    killIgnoresTerm: true,
  });
  assert.equal(killEscalated.status, 0, killEscalated.stderr + killEscalated.stdout);
  assert.deepEqual(killEscalated.kills, ["-TERM 5555", "-KILL 5555"]);
});

test("reclaim_stale_port degrades safely when listener PID is hidden or port already released", () => {
  const hiddenPid = runReclaimScenario({
    ssScript: `#!/bin/sh
echo 'LISTEN 0 128 127.0.0.1:18769 0.0.0.0:*'
`,
  });
  assert.equal(hiddenPid.status, 11, hiddenPid.stderr + hiddenPid.stdout);
  assert.deepEqual(hiddenPid.kills, []);
  assert.match(hiddenPid.stderr, /hidden\/inaccessible/);

  const released = runReclaimScenario({
    ssScript: `#!/bin/sh\nexit 0\n`,
    lsofScript: `#!/bin/sh\nexit 1\n`,
  });
  assert.equal(released.status, 12, released.stderr + released.stdout);
  assert.deepEqual(released.kills, []);
});

test("LaunchAgent install-autostart / autostart-status / status / stop / uninstall-autostart lifecycle and profile/dev isolation", () => {
  const dir = makeTempDir("launchagent-");
  try {
    const mock = createMockLaunchctlEnv(dir);

    // 1. Default release profile
    const installDefault = spawnSync(
      BASH_BIN,
      [
        SCRIPT_PATH,
        "install-autostart",
        "-t",
        "relay.example.invalid",
        "--public-base-url",
        "http://198.51.100.10:18765?a=1&b=2",
      ],
      { encoding: "utf8", env: mock.env }
    );
    assert.equal(installDefault.status, 0, installDefault.stderr + installDefault.stdout);
    const defaultPlistPath = path.join(mock.laDir, "local.agent.workbench.remote-tunnel.plist");
    assert.ok(fs.existsSync(defaultPlistPath));
    const defaultPlist = fs.readFileSync(defaultPlistPath, "utf8");
    assert.match(defaultPlist, /<string>local\.agent\.workbench\.remote-tunnel<\/string>/);
    assert.match(defaultPlist, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(defaultPlist, /<key>KeepAlive<\/key>\s*<true\/>/);
    assert.match(defaultPlist, /<key>ThrottleInterval<\/key>\s*<integer>5<\/integer>/);
    assert.match(defaultPlist, /<string>_supervise<\/string>/);
    assert.match(defaultPlist, /http:\/\/198\.51\.100\.10:18765\?a=1&amp;b=2/);
    assert.ok(defaultPlist.includes(path.dirname(process.execPath)), "PATH must inject current node bin dir");
    assert.match(defaultPlist, /remote-tunnel\.log<\/string>/);

    // 2. Named nginx profile with --no-reclaim-stale
    const installNamed = spawnSync(
      BASH_BIN,
      [
        SCRIPT_PATH,
        "install-autostart",
        "-t",
        "relay2.example.invalid",
        "--name",
        "edge",
        "--remote-mode",
        "nginx",
        "--no-reclaim-stale",
      ],
      { encoding: "utf8", env: mock.env }
    );
    assert.equal(installNamed.status, 0, installNamed.stderr + installNamed.stdout);
    const namedPlistPath = path.join(mock.laDir, "local.agent.workbench.remote-tunnel.edge.plist");
    assert.ok(fs.existsSync(namedPlistPath));
    const namedPlist = fs.readFileSync(namedPlistPath, "utf8");
    assert.match(namedPlist, /<string>local\.agent\.workbench\.remote-tunnel\.edge<\/string>/);
    assert.match(namedPlist, /<string>--no-reclaim-stale<\/string>/);
    assert.match(namedPlist, /<key>WORKBENCH_RECLAIM_STALE<\/key>\s*<string>0<\/string>/);
    assert.match(namedPlist, /remote-tunnel-edge\.log<\/string>/);

    // 3. Dev profile isolation
    const installDev = spawnSync(
      BASH_BIN,
      [SCRIPT_PATH, "--dev", "--name", "edge", "-t", "relay2.example.invalid", "install-autostart"],
      { encoding: "utf8", env: mock.env }
    );
    assert.equal(installDev.status, 0, installDev.stderr + installDev.stdout);
    const devPlistPath = path.join(mock.laDir, "local.agent.workbench.remote-tunnel.edge.dev.plist");
    assert.ok(fs.existsSync(devPlistPath));
    const devPlist = fs.readFileSync(devPlistPath, "utf8");
    assert.match(devPlist, /<string>local\.agent\.workbench\.remote-tunnel\.edge\.dev<\/string>/);
    assert.match(devPlist, /<string>--dev<\/string>/);
    assert.match(devPlist, /<string>18770<\/string>/);

    // 4. autostart-status reports loaded
    const autoStat = spawnSync(BASH_BIN, [SCRIPT_PATH, "autostart-status", "--name", "edge"], {
      encoding: "utf8",
      env: mock.env,
    });
    assert.equal(autoStat.status, 0, autoStat.stderr + autoStat.stdout);
    assert.match(autoStat.stdout, /Loaded\s+: yes/);
    assert.match(autoStat.stdout, /local\.agent\.workbench\.remote-tunnel\.edge/);

    // 4b. status shows LaunchAgent LOADED and succeeds in nginx mode without PID file
    const statusRes = spawnSync(
      BASH_BIN,
      [SCRIPT_PATH, "status", "-t", "relay2.example.invalid", "--name", "edge", "--remote-mode", "nginx"],
      { encoding: "utf8", env: mock.env }
    );
    assert.match(statusRes.stdout, /LaunchAgent\s+: LOADED \(label=local\.agent\.workbench\.remote-tunnel\.edge/);

    // 4c. restart uses launchctl kickstart -k when LaunchAgent is loaded
    const restartRes = spawnSync(
      BASH_BIN,
      [SCRIPT_PATH, "restart", "-t", "relay2.example.invalid", "--name", "edge", "--remote-mode", "nginx"],
      { encoding: "utf8", env: mock.env }
    );
    assert.equal(restartRes.status, 0, restartRes.stderr + restartRes.stdout);
    assert.match(fs.readFileSync(mock.lcLog, "utf8"), /kickstart -k gui\/\d+\/local\.agent\.workbench\.remote-tunnel\.edge/);

    // 5. stop unloads LaunchAgent but preserves plist
    const stopRes = spawnSync(BASH_BIN, [SCRIPT_PATH, "stop", "--name", "edge"], {
      encoding: "utf8",
      env: mock.env,
    });
    assert.equal(stopRes.status, 0, stopRes.stderr + stopRes.stdout);
    assert.ok(fs.existsSync(namedPlistPath), "stop should preserve plist");
    const autoStatAfterStop = spawnSync(BASH_BIN, [SCRIPT_PATH, "autostart-status", "--name", "edge"], {
      encoding: "utf8",
      env: mock.env,
    });
    assert.equal(autoStatAfterStop.status, 1);
    assert.match(autoStatAfterStop.stdout, /Loaded\s+: no/);

    // 6. uninstall-autostart removes plist
    const uninst = spawnSync(BASH_BIN, [SCRIPT_PATH, "uninstall-autostart", "--name", "edge"], {
      encoding: "utf8",
      env: mock.env,
    });
    assert.equal(uninst.status, 0, uninst.stderr + uninst.stdout);
    assert.ok(!fs.existsSync(namedPlistPath));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("install-autostart stops existing ad-hoc _supervise process cleanly", async () => {
  const dir = makeTempDir("launchagent-replace-");
  const dummy = spawn(BASH_BIN, ["-c", "trap 'exit 0' TERM; sleep 60 & wait; : _supervise"], { stdio: "ignore" });
  try {
    const mock = createMockLaunchctlEnv(dir);
    fs.writeFileSync(path.join(mock.stateDir, "remote-tunnel.pid"), `${dummy.pid}\n`);

    const res = spawnSync(BASH_BIN, [SCRIPT_PATH, "install-autostart", "-t", "relay.example.invalid"], {
      encoding: "utf8",
      env: mock.env,
    });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.match(res.stdout, /Replaced existing ad-hoc local tunnel supervisor/);

    await new Promise((resolve) => setTimeout(resolve, 200));
    let alive = true;
    try {
      process.kill(dummy.pid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false, "old ad-hoc supervisor should be terminated");
  } finally {
    try {
      process.kill(dummy.pid, "SIGKILL");
    } catch {
      // already gone
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("reclaim_stale_port accepts OpenSSH 9.8+ sshd-session child process", () => {
  const res = runReclaimScenario({
    ssScript: `#!/bin/sh\necho 'LISTEN 0 128 127.0.0.1:18769 0.0.0.0:* users:(("sshd-session",pid=5555,fd=5))'\n`,
    psScript: `#!/bin/sh
pid=""; fmt=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -p) pid="$2"; shift 2 ;;
    -o) fmt="$2"; shift 2 ;;
    *) shift ;;
  esac
done
case "$pid:$fmt" in
  5555:comm=) echo "sshd-session" ;;
  5555:args=) echo "sshd-session: root" ;;
  5555:ppid=) echo "200" ;;
  5555:user=) echo "root" ;;
  200:comm=) echo "sshd-session" ;;
  *) exit 1 ;;
esac
`,
  });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  assert.deepEqual(res.kills, ["-TERM 5555"]);
});

test("_supervise triggers stale reclaim on remote port forwarding failed and respects --no-reclaim-stale", async () => {
  const runCase = async (extraArgs) => {
    const dir = makeTempDir("supervise-reclaim-");
    const binDir = path.join(dir, "bin");
    const stateDir = path.join(dir, "state");
    const callsLog = path.join(dir, "ssh-calls.log");
    const reclaimStdinFile = path.join(dir, "reclaim-stdin.sh");
    fs.mkdirSync(binDir);
    fs.mkdirSync(stateDir);
    fs.writeFileSync(callsLog, "");

    writeExec(
      path.join(binDir, "ssh"),
      `#!/bin/sh
printf '%s\\n' "$*" >> "$MOCK_CALLS_LOG"
if printf '%s' "$*" | grep -q 'bash -s'; then
  cat > "$MOCK_RECLAIM_STDIN"
  echo "RECLAIM_CALLED" >> "$MOCK_CALLS_LOG"
  exit 0
fi
count="$(grep -c -- '-R 127.0.0.1:18769' "$MOCK_CALLS_LOG" || echo 0)"
if [ "$count" -le 1 ]; then
  echo "Error: remote port forwarding failed for listen port 18769" >&2
  exit 255
fi
sleep 10
`
    );

    const child = spawn(
      BASH_BIN,
      [SCRIPT_PATH, "_supervise", "-t", "relay.example.invalid", ...extraArgs],
      {
        env: {
          ...process.env,
          PATH: `${binDir}:/usr/bin:/bin`,
          WORKBENCH_LOCAL_STATE_DIR: stateDir,
          MOCK_CALLS_LOG: callsLog,
          MOCK_RECLAIM_STDIN: reclaimStdinFile,
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );

    let out = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (out += d.toString()));

    await new Promise((resolve) => setTimeout(resolve, 1800));
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
    const logContent = fs.readFileSync(callsLog, "utf8");
    const reclaimStdin = fs.existsSync(reclaimStdinFile) ? fs.readFileSync(reclaimStdinFile, "utf8") : "";
    fs.rmSync(dir, { recursive: true, force: true });
    return { out, logContent, reclaimStdin };
  };

  const enabled = await runCase([]);
  assert.match(enabled.logContent, /RECLAIM_CALLED/);
  assert.match(enabled.out, /running safe stale port reclaim/);
  assert.ok(enabled.reclaimStdin.trim().length > 0, "mock ssh bash -s must receive non-empty stdin payload");
  assert.match(enabled.reclaimStdin, /reclaim_stale_port 18769/);
  assert.match(enabled.reclaimStdin, /is_safe_sshd_session_child/);

  const disabled = await runCase(["--no-reclaim-stale"]);
  assert.doesNotMatch(disabled.logContent, /RECLAIM_CALLED/);
  assert.doesNotMatch(disabled.out, /running safe stale port reclaim/);
  assert.equal(disabled.reclaimStdin, "");
});
