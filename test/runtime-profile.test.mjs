import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DEV_ADMIN_PORT,
  DEV_BRIDGE_BINDING,
  DEV_BRIDGE_CONSOLE_PREFIX,
  DEV_BRIDGE_DISP_KEY,
  DEV_CDP_BINDING,
  DEV_CDP_CONSOLE_PREFIX,
  DEV_CDP_DISP_KEY,
  RELEASE_ADMIN_PORT,
  RELEASE_BRIDGE_BINDING,
  RELEASE_BRIDGE_CONSOLE_PREFIX,
  RELEASE_BRIDGE_DISP_KEY,
  RELEASE_CDP_BINDING,
  RELEASE_CDP_CONSOLE_PREFIX,
  RELEASE_CDP_DISP_KEY,
  WORKBENCH_ADMIN_PORT,
  WORKBENCH_AUTOSTART_BRIDGE,
  WORKBENCH_BRIDGE_CODE_DIR,
  WORKBENCH_BRIDGE_CONFIG,
  WORKBENCH_BRIDGE_DATA_DIR,
  WORKBENCH_BRIDGE_ENV,
  WORKBENCH_CODE_DIR,
  WORKBENCH_CONFIG,
  WORKBENCH_DATA_DIR,
  WORKBENCH_DISABLE_LOCAL_PLUGINS,
  WORKBENCH_ENV,
  WORKBENCH_PLUGINS_DIRS,
  loadOrBootstrapConfig,
  resolveRuntimeProfile,
  sanitizeConfigForDev,
  stripRuntimeBridgeEnv,
} from "../src/runtime-profile.mjs";
import { createAdminServer } from "../src/admin-server.mjs";

function makeTempDir(prefix = "workbench-profile-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("resolveRuntimeProfile isolates release and dev ports, dataDirs, autoStart, and neutral bridge keys", () => {
  const fakeCodeDir = makeTempDir("workbench-code-");

  try {
    const releaseProfile = resolveRuntimeProfile({ codeDir: fakeCodeDir, env: {} });
    assert.equal(releaseProfile.mode, "release");
    assert.equal(releaseProfile.isDev, false);
    assert.equal(releaseProfile.port, RELEASE_ADMIN_PORT);
    assert.equal(releaseProfile.dataDir, fakeCodeDir);
    assert.equal(releaseProfile.configPath, path.join(fakeCodeDir, "config.json"));
    assert.equal(releaseProfile.autoStartBridge, true);
    assert.equal(releaseProfile.autoStartMrPolling, true);
    assert.equal(releaseProfile.bridgeChannel.bindingName, RELEASE_BRIDGE_BINDING);
    assert.equal(releaseProfile.bridgeChannel.dispKey, RELEASE_BRIDGE_DISP_KEY);
    assert.equal(releaseProfile.bridgeChannel.consolePrefix, RELEASE_BRIDGE_CONSOLE_PREFIX);
    assert.equal(releaseProfile.cdp.bindingName, RELEASE_CDP_BINDING);
    assert.equal(releaseProfile.cdp.dispKey, RELEASE_CDP_DISP_KEY);
    assert.equal(releaseProfile.cdp.consolePrefix, RELEASE_CDP_CONSOLE_PREFIX);

    const devProfile = resolveRuntimeProfile({ codeDir: fakeCodeDir, dev: true, env: {} });
    assert.equal(devProfile.mode, "dev");
    assert.equal(devProfile.isDev, true);
    assert.equal(devProfile.port, DEV_ADMIN_PORT);
    assert.equal(devProfile.dataDir, path.join(fakeCodeDir, ".dev-runtime"));
    assert.equal(devProfile.configPath, path.join(fakeCodeDir, ".dev-runtime", "config.json"));
    assert.equal(devProfile.autoStartBridge, false);
    assert.equal(devProfile.autoStartMrPolling, false);
    assert.equal(devProfile.bridgeChannel.bindingName, DEV_BRIDGE_BINDING);
    assert.equal(devProfile.bridgeChannel.dispKey, DEV_BRIDGE_DISP_KEY);
    assert.equal(devProfile.bridgeChannel.consolePrefix, DEV_BRIDGE_CONSOLE_PREFIX);
    assert.equal(devProfile.cdp.bindingName, DEV_CDP_BINDING);
    assert.equal(devProfile.cdp.dispKey, DEV_CDP_DISP_KEY);
    assert.equal(devProfile.cdp.consolePrefix, DEV_CDP_CONSOLE_PREFIX);

    assert.notEqual(devProfile.port, releaseProfile.port);
    assert.notEqual(devProfile.dataDir, releaseProfile.dataDir);
    assert.notEqual(devProfile.bridgeChannel.bindingName, releaseProfile.bridgeChannel.bindingName);
    assert.notEqual(devProfile.bridgeChannel.dispKey, releaseProfile.bridgeChannel.dispKey);
    assert.notEqual(devProfile.bridgeChannel.consolePrefix, releaseProfile.bridgeChannel.consolePrefix);
  } finally {
    fs.rmSync(fakeCodeDir, { recursive: true, force: true });
  }
});

test("resolveRuntimeProfile honors neutral WORKBENCH_* env vars and suffix fallbacks with proper precedence", () => {
  const customCodeDir = makeTempDir("workbench-env-code-");
  const customDataDir = makeTempDir("workbench-env-data-");
  const legacyDataDir = makeTempDir("workbench-legacy-data-");

  try {
    // 1. Neutral WORKBENCH_* env vars
    const neutralProfile = resolveRuntimeProfile({
      env: {
        [WORKBENCH_ENV]: "dev",
        [WORKBENCH_ADMIN_PORT]: "19888",
        [WORKBENCH_CODE_DIR]: customCodeDir,
        [WORKBENCH_DATA_DIR]: customDataDir,
        [WORKBENCH_DISABLE_LOCAL_PLUGINS]: "1",
      },
    });
    assert.equal(neutralProfile.mode, "dev");
    assert.equal(neutralProfile.port, 19888);
    assert.equal(neutralProfile.codeDir, customCodeDir);
    assert.equal(neutralProfile.dataDir, customDataDir);
    assert.equal(neutralProfile.disableLocalPlugins, true);

    // 2. Suffix fallback compatibility when only legacy-prefixed runtime env vars are present
    const legacyProfile = resolveRuntimeProfile({
      codeDir: customCodeDir,
      env: {
        LEGACY_BRIDGE_ENV: "dev",
        LEGACY_ADMIN_PORT: "19777",
        LEGACY_BRIDGE_DATA_DIR: legacyDataDir,
      },
    });
    assert.equal(legacyProfile.mode, "dev");
    assert.equal(legacyProfile.port, 19777);
    assert.equal(legacyProfile.dataDir, legacyDataDir);

    // 3. Neutral WORKBENCH_* always takes precedence over legacy-prefixed fallback
    const overrideProfile = resolveRuntimeProfile({
      codeDir: customCodeDir,
      env: {
        [WORKBENCH_ENV]: "release",
        [WORKBENCH_ADMIN_PORT]: "19900",
        [WORKBENCH_DATA_DIR]: customDataDir,
        LEGACY_BRIDGE_ENV: "dev",
        LEGACY_ADMIN_PORT: "19777",
        LEGACY_BRIDGE_DATA_DIR: legacyDataDir,
      },
    });
    assert.equal(overrideProfile.mode, "release");
    assert.equal(overrideProfile.port, 19900);
    assert.equal(overrideProfile.dataDir, customDataDir);
  } finally {
    fs.rmSync(customCodeDir, { recursive: true, force: true });
    fs.rmSync(customDataDir, { recursive: true, force: true });
    fs.rmSync(legacyDataDir, { recursive: true, force: true });
  }
});

test("resolveRuntimeProfile honors WORKBENCH_BRIDGE_* macOS shell env vars with standard > WORKBENCH_BRIDGE_* > legacy suffix precedence", () => {
  const stdCodeDir = makeTempDir("workbench-std-code-");
  const bridgeCodeDir = makeTempDir("workbench-bridge-code-");
  const legacyCodeDir = makeTempDir("workbench-legacy-code-");
  const stdDataDir = makeTempDir("workbench-std-data-");
  const bridgeDataDir = makeTempDir("workbench-bridge-data-");
  const legacyDataDir = makeTempDir("workbench-legacy-data-");
  const stdConfigPath = path.join(stdDataDir, "custom.json");
  const bridgeConfigPath = path.join(bridgeDataDir, "bridge.json");
  const legacyConfigPath = path.join(legacyDataDir, "legacy.json");

  try {
    // 1. macOS shell env contract (WORKBENCH_BRIDGE_ENV + WORKBENCH_BRIDGE_DATA_DIR + WORKBENCH_ADMIN_PORT + WORKBENCH_AUTOSTART_BRIDGE)
    const macDevProfile = resolveRuntimeProfile({
      codeDir: bridgeCodeDir,
      env: {
        [WORKBENCH_BRIDGE_ENV]: "dev",
        [WORKBENCH_BRIDGE_DATA_DIR]: bridgeDataDir,
        [WORKBENCH_ADMIN_PORT]: "19666",
        [WORKBENCH_AUTOSTART_BRIDGE]: "0",
      },
    });
    assert.equal(macDevProfile.mode, "dev");
    assert.equal(macDevProfile.isDev, true);
    assert.equal(macDevProfile.dataDir, bridgeDataDir);
    assert.equal(macDevProfile.configPath, path.join(bridgeDataDir, "config.json"));
    assert.equal(macDevProfile.port, 19666);
    assert.equal(macDevProfile.autoStartBridge, false);

    // 2. WORKBENCH_BRIDGE_* MUST beat alphabetically earlier legacy *_BRIDGE_* vars inherited from parent processes
    const bridgeOverLegacy = resolveRuntimeProfile({
      env: {
        AAA_BRIDGE_ENV: "release",
        AAA_BRIDGE_DATA_DIR: legacyDataDir,
        AAA_BRIDGE_CODE_DIR: legacyCodeDir,
        AAA_BRIDGE_CONFIG: legacyConfigPath,
        [WORKBENCH_BRIDGE_ENV]: "dev",
        [WORKBENCH_BRIDGE_DATA_DIR]: bridgeDataDir,
        [WORKBENCH_BRIDGE_CODE_DIR]: bridgeCodeDir,
        [WORKBENCH_BRIDGE_CONFIG]: bridgeConfigPath,
        [WORKBENCH_AUTOSTART_BRIDGE]: "1",
      },
    });
    assert.equal(bridgeOverLegacy.mode, "dev");
    assert.equal(bridgeOverLegacy.dataDir, bridgeDataDir);
    assert.equal(bridgeOverLegacy.codeDir, bridgeCodeDir);
    assert.equal(bridgeOverLegacy.configPath, bridgeConfigPath);
    assert.equal(bridgeOverLegacy.autoStartBridge, true);

    // 3. Standard WORKBENCH_* keys MUST take precedence over WORKBENCH_BRIDGE_* aliases
    const stdOverBridge = resolveRuntimeProfile({
      env: {
        [WORKBENCH_ENV]: "release",
        [WORKBENCH_DATA_DIR]: stdDataDir,
        [WORKBENCH_CODE_DIR]: stdCodeDir,
        [WORKBENCH_CONFIG]: stdConfigPath,
        [WORKBENCH_BRIDGE_ENV]: "dev",
        [WORKBENCH_BRIDGE_DATA_DIR]: bridgeDataDir,
        [WORKBENCH_BRIDGE_CODE_DIR]: bridgeCodeDir,
        [WORKBENCH_BRIDGE_CONFIG]: bridgeConfigPath,
      },
    });
    assert.equal(stdOverBridge.mode, "release");
    assert.equal(stdOverBridge.isDev, false);
    assert.equal(stdOverBridge.dataDir, stdDataDir);
    assert.equal(stdOverBridge.codeDir, stdCodeDir);
    assert.equal(stdOverBridge.configPath, stdConfigPath);
  } finally {
    fs.rmSync(stdCodeDir, { recursive: true, force: true });
    fs.rmSync(bridgeCodeDir, { recursive: true, force: true });
    fs.rmSync(legacyCodeDir, { recursive: true, force: true });
    fs.rmSync(stdDataDir, { recursive: true, force: true });
    fs.rmSync(bridgeDataDir, { recursive: true, force: true });
    fs.rmSync(legacyDataDir, { recursive: true, force: true });
  }
});

test("stripRuntimeBridgeEnv strips suffixed bridge vars and neutral WORKBENCH runtime vars without mutating input", () => {
  const input = {
    PATH: "/usr/bin:/bin",
    HOME: "/Users/example",
    NODE_ENV: "test",
    CUSTOM_API_TOKEN: "keep-me",
    KUBE_CONFIG_PATH: "/Users/example/.kube/config",
    [WORKBENCH_DISABLE_LOCAL_PLUGINS]: "1",
    [WORKBENCH_PLUGINS_DIRS]: "/tmp/custom-plugins",
    __CFBundleIdentifier: "local.workbench.app",
    LEGACY_BRIDGE_ENV: "release",
    LEGACY_ADMIN_PORT: "18765",
    LEGACY_ADMIN_HOST: "127.0.0.1",
    LEGACY_ADMIN_URL: "http://127.0.0.1:18765",
    LEGACY_BRIDGE_DATA_DIR: "/tmp/prod",
    LEGACY_BRIDGE_CODE_DIR: "/tmp/code",
    LEGACY_BRIDGE_CONFIG: "/tmp/prod/config.json",
    LEGACY_AUTOSTART_BRIDGE: "1",
    LEGACY_BRIDGE_URL: "http://127.0.0.1:18765",
    LEGACY_CHAT_ID: "chat_123",
    LEGACY_MEMBER_ID: "mem_123",
    LEGACY_PREVIEW_DOMAIN: "preview.example.test",
    LEGACY_BROWSER_CTL: "/tmp/browser-ctl.mjs",
    LEGACY_RUNTIME_MODE: "release",
    LEGACY_TUNNEL_PORT: "18767",
    LEGACY_REMOTE_PASSWORD: "secret",
    LEGACY_CDP_SOCK: "/tmp/cdp.sock",
    LEGACY_CDP_PORT: "9222",
    [WORKBENCH_ENV]: "release",
    [WORKBENCH_BRIDGE_ENV]: "release",
    [WORKBENCH_ADMIN_PORT]: "18765",
    [WORKBENCH_DATA_DIR]: "/tmp/wb-data",
    [WORKBENCH_BRIDGE_DATA_DIR]: "/tmp/wb-bridge-data",
    [WORKBENCH_CODE_DIR]: "/tmp/wb-code",
    [WORKBENCH_BRIDGE_CODE_DIR]: "/tmp/wb-bridge-code",
    [WORKBENCH_CONFIG]: "/tmp/wb/config.json",
    [WORKBENCH_BRIDGE_CONFIG]: "/tmp/wb/bridge-config.json",
    WORKBENCH_CONFIG_PATH: "/tmp/wb/config-path.json",
    [WORKBENCH_AUTOSTART_BRIDGE]: "1",
  };
  const snapshotBefore = { ...input };

  const cleaned = stripRuntimeBridgeEnv(input);
  assert.deepEqual(input, snapshotBefore); // input not mutated
  assert.equal(cleaned.PATH, "/usr/bin:/bin");
  assert.equal(cleaned.HOME, "/Users/example");
  assert.equal(cleaned.NODE_ENV, "test");
  assert.equal(cleaned.CUSTOM_API_TOKEN, "keep-me");
  assert.equal(cleaned.KUBE_CONFIG_PATH, "/Users/example/.kube/config");
  assert.equal(cleaned[WORKBENCH_DISABLE_LOCAL_PLUGINS], "1");
  assert.equal(cleaned[WORKBENCH_PLUGINS_DIRS], "/tmp/custom-plugins");
  assert.equal(cleaned.__CFBundleIdentifier, "local.workbench.app");

  for (const key of [
    "LEGACY_BRIDGE_ENV",
    "LEGACY_ADMIN_PORT",
    "LEGACY_ADMIN_HOST",
    "LEGACY_ADMIN_URL",
    "LEGACY_BRIDGE_DATA_DIR",
    "LEGACY_BRIDGE_CODE_DIR",
    "LEGACY_BRIDGE_CONFIG",
    "LEGACY_AUTOSTART_BRIDGE",
    "LEGACY_BRIDGE_URL",
    "LEGACY_CHAT_ID",
    "LEGACY_MEMBER_ID",
    "LEGACY_PREVIEW_DOMAIN",
    "LEGACY_BROWSER_CTL",
    "LEGACY_RUNTIME_MODE",
    "LEGACY_TUNNEL_PORT",
    "LEGACY_REMOTE_PASSWORD",
    "LEGACY_CDP_SOCK",
    "LEGACY_CDP_PORT",
    WORKBENCH_ENV,
    WORKBENCH_BRIDGE_ENV,
    WORKBENCH_ADMIN_PORT,
    WORKBENCH_DATA_DIR,
    WORKBENCH_BRIDGE_DATA_DIR,
    WORKBENCH_CODE_DIR,
    WORKBENCH_BRIDGE_CODE_DIR,
    WORKBENCH_CONFIG,
    WORKBENCH_BRIDGE_CONFIG,
    "WORKBENCH_CONFIG_PATH",
    WORKBENCH_AUTOSTART_BRIDGE,
  ]) {
    assert.equal(key in cleaned, false, `Expected ${key} to be stripped`);
  }

  const cleanedWithBundle = stripRuntimeBridgeEnv(input, { stripBundleId: true, extraKeys: ["CUSTOM_API_TOKEN"] });
  assert.equal("__CFBundleIdentifier" in cleanedWithBundle, false);
  assert.equal("CUSTOM_API_TOKEN" in cleanedWithBundle, false);
});

test("resolveRuntimeProfile honors build-meta.json for bundled release snapshots", () => {
  const bundledCodeDir = makeTempDir("workbench-bundled-");
  const prodDataDir = makeTempDir("workbench-prod-data-");

  try {
    fs.writeFileSync(
      path.join(bundledCodeDir, "build-meta.json"),
      JSON.stringify({
        mode: "release",
        version: "0.9.9",
        buildTime: "2026-12-09T12:00:00Z",
        sourceDir: "/workspace/agent-workbench",
        defaultDataDir: prodDataDir,
        bundled: true,
      }),
      "utf8",
    );

    const profile = resolveRuntimeProfile({ codeDir: bundledCodeDir, env: {} });
    assert.equal(profile.mode, "release");
    assert.equal(profile.bundled, true);
    assert.equal(profile.version, "0.9.9");
    assert.equal(profile.buildTime, "2026-12-09T12:00:00Z");
    assert.equal(profile.codeDir, bundledCodeDir);
    assert.equal(profile.dataDir, prodDataDir);
    assert.equal(profile.configPath, path.join(prodDataDir, "config.json"));
  } finally {
    fs.rmSync(bundledCodeDir, { recursive: true, force: true });
    fs.rmSync(prodDataDir, { recursive: true, force: true });
  }
});

test("dev config bootstrap sanitizes dangerous production settings and plugin channels without modifying production config.json", () => {
  const workspaceDir = makeTempDir("workbench-ws-");
  const prodConfigPath = path.join(workspaceDir, "config.json");
  const devConfigPath = path.join(workspaceDir, ".dev-runtime", "config.json");

  try {
    const prodConfig = {
      allowAllSessions: true,
      allowedSessions: ["4_123456", "0_999"],
      dryRun: false,
      humanMessageGuard: { enabled: true },
      webhookChannel: { enabled: true, outboundUrl: "https://hooks.example.test/out" },
      customChannelPlugin: { enabled: true, endpoint: "https://chat.example.test" },
      agent: { model: "gemini-2.5-pro", cwd: "/Users/test/repo", enableStandby: true },
      pinnedGroupTriage: { enabled: true, includeDm: true },
      mrReview: {
        enabled: true,
        autoAttachFromDispatcher: true,
        defaultAutoMerge: true,
        notifySelfDm: true,
        notifyMacOs: true,
        repoMap: { "example-service": "/Users/test/example-service" },
      },
    };
    const prodRawBefore = JSON.stringify(prodConfig, null, 2) + "\n";
    fs.writeFileSync(prodConfigPath, prodRawBefore, "utf8");

    const devCfg = loadOrBootstrapConfig({
      configPath: devConfigPath,
      codeDir: workspaceDir,
      mode: "dev",
    });

    // Production config file stays byte-for-byte untouched
    assert.equal(fs.readFileSync(prodConfigPath, "utf8"), prodRawBefore);

    // Dev config is written separately with safe defaults while inheriting local repoMap/model/cwd
    assert.equal(fs.existsSync(devConfigPath), true);
    assert.equal(devCfg.dryRun, true);
    assert.equal(devCfg.startPaused, true);
    assert.equal(devCfg.allowAllSessions, false);
    assert.deepEqual(devCfg.allowedSessions, []);
    assert.equal(devCfg.humanMessageGuard.enabled, true);
    assert.equal(devCfg.webhookChannel.enabled, false);
    assert.equal(devCfg.customChannelPlugin.enabled, false);
    assert.equal(devCfg.pinnedGroupTriage.enabled, false);
    assert.equal(devCfg.pinnedGroupTriage.includeDm, false);
    assert.equal(devCfg.agent.enableStandby, false);
    assert.equal(devCfg.agent.model, "gemini-2.5-pro");
    assert.equal(devCfg.agent.cwd, "/Users/test/repo");
    assert.equal(devCfg.mrReview.enabled, false);
    assert.equal(devCfg.mrReview.autoAttachFromDispatcher, false);
    assert.equal(devCfg.mrReview.defaultAutoMerge, false);
    assert.equal(devCfg.mrReview.notifySelfDm, false);
    assert.equal(devCfg.mrReview.notifyMacOs, false);
    assert.deepEqual(devCfg.mrReview.repoMap, { "example-service": "/Users/test/example-service" });

    // Direct sanitizer test
    const sanitized = sanitizeConfigForDev({
      allowAllSessions: true,
      mrReview: { enabled: true },
      externalBot: { enabled: true, token: "abc" },
    });
    assert.equal(sanitized.allowAllSessions, false);
    assert.equal(sanitized.mrReview.enabled, false);
    assert.equal(sanitized.externalBot.enabled, false);
  } finally {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test("release and dev admin servers run side-by-side with isolated codeDir, dataDir, state, and runtime metadata", async () => {
  const bundledCodeDir = makeTempDir("workbench-rel-code-");
  const releaseDataDir = makeTempDir("workbench-rel-data-");
  const devDataDir = makeTempDir("workbench-dev-data-");

  // Simulate frozen bundled UI in release codeDir
  fs.mkdirSync(path.join(bundledCodeDir, "src", "ui"), { recursive: true });
  fs.writeFileSync(path.join(bundledCodeDir, "src", "ui", "index.html"), "<html><body>RELEASE_SNAPSHOT_UI</body></html>", "utf8");
  fs.writeFileSync(
    path.join(bundledCodeDir, "build-meta.json"),
    JSON.stringify({
      mode: "release",
      version: "0.2.0",
      buildTime: "2026-12-09T08:00:00Z",
      defaultDataDir: releaseDataDir,
      bundled: true,
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(releaseDataDir, "config.json"),
    JSON.stringify({ allowAllSessions: false, allowedSessions: [], mrReview: { enabled: false } }, null, 2),
    "utf8",
  );

  const releaseAdmin = createAdminServer({
    mode: "release",
    codeDir: bundledCodeDir,
    dataDir: releaseDataDir,
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
  });

  const devAdmin = createAdminServer({
    dev: true,
    dataDir: devDataDir,
    port: 0,
    takeOverStandalone: false,
  });

  const relInfo = await releaseAdmin.start();
  const devInfo = await devAdmin.start();

  try {
    assert.notEqual(relInfo.port, devInfo.port);

    const relHtml = await (await fetch(`http://${relInfo.host}:${relInfo.port}/`)).text();
    assert.match(relHtml, /RELEASE_SNAPSHOT_UI/);

    const devHtml = await (await fetch(`http://${devInfo.host}:${devInfo.port}/`)).text();
    assert.match(devHtml, /<html/i);
    assert.doesNotMatch(devHtml, /RELEASE_SNAPSHOT_UI/);

    const relStatus = await (await fetch(`http://${relInfo.host}:${relInfo.port}/api/status`)).json();
    assert.equal(relStatus.ok, true);
    assert.equal(relStatus.status.runtime.mode, "release");
    assert.equal(relStatus.status.runtime.bundled, true);
    assert.equal(relStatus.status.runtime.codeDir, bundledCodeDir);
    assert.equal(relStatus.status.runtime.dataDir, releaseDataDir);
    assert.equal(relStatus.status.runtime.port, relInfo.port);

    const devStatus = await (await fetch(`http://${devInfo.host}:${devInfo.port}/api/status`)).json();
    assert.equal(devStatus.ok, true);
    assert.equal(devStatus.status.runtime.mode, "dev");
    assert.equal(devStatus.status.runtime.isDev, true);
    assert.equal(devStatus.status.runtime.dataDir, devDataDir);
    assert.equal(devStatus.status.runtime.autoStartBridge, false);
    assert.equal(devStatus.status.running, false);

    // Verify bridge received isolated neutral release vs dev channel keys
    assert.equal(devAdmin.bridge.profile.bridgeChannel.bindingName, DEV_BRIDGE_BINDING);
    assert.equal(devAdmin.bridge.profile.bridgeChannel.dispKey, DEV_BRIDGE_DISP_KEY);
    assert.equal(devAdmin.bridge.profile.bridgeChannel.consolePrefix, DEV_BRIDGE_CONSOLE_PREFIX);
    assert.equal(releaseAdmin.bridge.profile.bridgeChannel.bindingName, RELEASE_BRIDGE_BINDING);
    assert.equal(releaseAdmin.bridge.profile.bridgeChannel.dispKey, RELEASE_BRIDGE_DISP_KEY);
    assert.equal(releaseAdmin.bridge.profile.bridgeChannel.consolePrefix, RELEASE_BRIDGE_CONSOLE_PREFIX);
    if (devAdmin.bridge.client) {
      assert.match(String(devAdmin.bridge.client.bindingName || ""), /_dev$/);
      assert.match(String(devAdmin.bridge.client.dispKey || ""), /_dev$/);
      assert.match(String(devAdmin.bridge.client.consolePrefix || ""), /_DEV__$/);
    }
    if (releaseAdmin.bridge.client) {
      assert.doesNotMatch(String(releaseAdmin.bridge.client.bindingName || ""), /_dev$/);
      assert.doesNotMatch(String(releaseAdmin.bridge.client.dispKey || ""), /_dev$/);
    }

    // Config updates in dev only write to devDataDir and never touch releaseDataDir
    const putResp = await fetch(`http://${devInfo.host}:${devInfo.port}/api/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ config: { allowAllSessions: false, allowedSessions: ["0_dev_only"], dryRun: true, mrReview: { enabled: false } } }),
    });
    assert.equal(putResp.status, 200);

    const relCfgDisk = JSON.parse(fs.readFileSync(path.join(releaseDataDir, "config.json"), "utf8"));
    const devCfgDisk = JSON.parse(fs.readFileSync(path.join(devDataDir, "config.json"), "utf8"));
    assert.deepEqual(relCfgDisk.allowedSessions, []);
    assert.deepEqual(devCfgDisk.allowedSessions, ["0_dev_only"]);
  } finally {
    await devAdmin.stop();
    await releaseAdmin.stop();
    fs.rmSync(bundledCodeDir, { recursive: true, force: true });
    fs.rmSync(releaseDataDir, { recursive: true, force: true });
    fs.rmSync(devDataDir, { recursive: true, force: true });
  }
});
