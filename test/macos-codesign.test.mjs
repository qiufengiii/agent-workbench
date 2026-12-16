import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createCleanChildEnv } from "../scripts/app-ctl.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const SETUP_SCRIPT = path.join(ROOT_DIR, "macos", "setup-local-codesign.sh");
const BUILD_SCRIPT = path.join(ROOT_DIR, "macos", "build.sh");

function runCmd(cmd, args, { env = process.env, cwd = ROOT_DIR, timeout = 120000 } = {}) {
  const res = spawnSync(cmd, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout,
  });
  return {
    status: res.status,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    combined: `${res.stdout || ""}\n${res.stderr || ""}`,
    error: res.error || null,
  };
}

function extractDesignatedRequirement(output) {
  const line = output
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.includes("designated =>"));
  return line || "";
}

function extractCdHash(output) {
  const match = output.match(/^CDHash=([0-9a-fA-F]+)/m);
  return match ? match[1].toLowerCase() : "";
}

function extractSha1FromSetup(output) {
  const match = output.match(/^\s*sha1\s*:\s*([0-9A-Fa-f]{40})\s*$/m);
  return match ? match[1].toUpperCase() : "";
}

test("app-ctl createCleanChildEnv preserves WORKBENCH_CODESIGN_* variables", () => {
  const cleaned = createCleanChildEnv({
    PATH: "/usr/bin:/bin",
    WORKBENCH_CODESIGN_IDENTITY: "AgentWorkbench Local CodeSign",
    WORKBENCH_CODESIGN_KEYCHAIN: "/tmp/custom.keychain-db",
    WORKBENCH_ADMIN_PORT: "18765",
    WORKBENCH_BRIDGE_ENV: "release",
    WORKBENCH_DATA_DIR: "/tmp/data",
    WORKBENCH_CHAT_ID: "chat_123",
  });

  assert.equal(cleaned.WORKBENCH_CODESIGN_IDENTITY, "AgentWorkbench Local CodeSign");
  assert.equal(cleaned.WORKBENCH_CODESIGN_KEYCHAIN, "/tmp/custom.keychain-db");
  assert.equal(cleaned.WORKBENCH_ADMIN_PORT, undefined);
  assert.equal(cleaned.WORKBENCH_BRIDGE_ENV, undefined);
  assert.equal(cleaned.WORKBENCH_DATA_DIR, undefined);
  assert.equal(cleaned.WORKBENCH_CHAT_ID, undefined);
});

test(
  "macOS local codesign setup and build keep stable certificate-pinned Designated Requirement across rebuilds",
  { skip: process.platform !== "darwin" },
  async () => {
    const hostKeychainsBefore = runCmd("security", ["list-keychains", "-d", "user"]).stdout;

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wb-codesign-e2e-"));
    const isoHome = path.join(tmpRoot, "home");
    const keychainDir = path.join(isoHome, "Library", "Keychains");
    const prefsDir = path.join(isoHome, "Library", "Preferences");
    fs.mkdirSync(keychainDir, { recursive: true });
    fs.mkdirSync(prefsDir, { recursive: true });

    const keychainPath = path.join(keychainDir, "workbench-test.keychain-db");
    const keychainPass = crypto.randomBytes(16).toString("hex");

    const baseEnv = { ...process.env, HOME: isoHome };
    delete baseEnv.WORKBENCH_CODESIGN_IDENTITY;
    delete baseEnv.WORKBENCH_CODESIGN_KEYCHAIN;
    delete baseEnv.WORKBENCH_CODESIGN_KEYCHAIN_PASSWORD;

    try {
      // 0. Provision isolated temporary macOS keychain under isolated HOME (never touches real login.keychain-db)
      const createKc = runCmd("security", ["create-keychain", "-p", keychainPass, keychainPath], { env: baseEnv });
      assert.equal(createKc.status, 0, `create-keychain failed: ${createKc.combined}`);

      const unlockKc = runCmd("security", ["unlock-keychain", "-p", keychainPass, keychainPath], { env: baseEnv });
      assert.equal(unlockKc.status, 0, `unlock-keychain failed: ${unlockKc.combined}`);

      const settingsKc = runCmd("security", ["set-keychain-settings", "-t", "3600", keychainPath], { env: baseEnv });
      assert.equal(settingsKc.status, 0, `set-keychain-settings failed: ${settingsKc.combined}`);

      const listKc = runCmd("security", ["list-keychains", "-d", "user", "-s", keychainPath], { env: baseEnv });
      assert.equal(listKc.status, 0, `list-keychains failed: ${listKc.combined}`);

      // 1. --check reports missing before certificate creation
      const checkBefore = runCmd("bash", [SETUP_SCRIPT, "--check", "--keychain", keychainPath], { env: baseEnv });
      assert.equal(checkBefore.status, 1, `expected missing check exit 1, got ${checkBefore.status}: ${checkBefore.combined}`);
      assert.match(checkBefore.stdout, /status:\s*missing/i);

      // 2. Explicit unknown WORKBENCH_CODESIGN_IDENTITY fails fast with actionable error
      const buildMissingId = runCmd(
        "bash",
        [BUILD_SCRIPT, "--mode", "dev", "--out", path.join(tmpRoot, "missing-id.app")],
        {
          env: {
            ...baseEnv,
            WORKBENCH_CODESIGN_IDENTITY: "AgentWorkbench NonExistent Identity",
            WORKBENCH_CODESIGN_KEYCHAIN: keychainPath,
          },
        },
      );
      assert.notEqual(buildMissingId.status, 0, "expected build to fail for unknown explicit identity");
      assert.match(buildMissingId.stderr, /not found/i);

      // 3. Auto-detect falls back to ad-hoc with setup hint when certificate is absent
      const fallbackApp = path.join(tmpRoot, "fallback", "AgentWorkbenchDev.app");
      const buildFallback = runCmd("bash", [BUILD_SCRIPT, "--mode", "dev", "--out", fallbackApp], {
        env: { ...baseEnv, WORKBENCH_CODESIGN_KEYCHAIN: keychainPath },
      });
      assert.equal(buildFallback.status, 0, `fallback build failed: ${buildFallback.combined}`);
      assert.match(buildFallback.stdout, /setup:codesign/);
      const fallbackReq = runCmd("codesign", ["-d", "-r-", fallbackApp]);
      assert.equal(fallbackReq.status, 0, fallbackReq.combined);
      assert.match(fallbackReq.combined, /cdhash/i);

      // 4. Create & import self-signed Code Signing certificate via setup-local-codesign.sh (--no-trust for headless test)
      const setupCreate = runCmd(
        "bash",
        [SETUP_SCRIPT, "--keychain", keychainPath, "--keychain-password", keychainPass, "--no-trust"],
        { env: baseEnv },
      );
      assert.equal(setupCreate.status, 0, `setup-local-codesign failed: ${setupCreate.combined}`);
      assert.match(setupCreate.stdout, /OK: certificate ready/);
      assert.match(setupCreate.stdout, /npm run release/);
      const certSha1 = extractSha1FromSetup(setupCreate.stdout);
      assert.match(certSha1, /^[0-9A-F]{40}$/, `expected 40-hex SHA1 in setup output: ${setupCreate.stdout}`);

      // 5. --check reports present identity accurately (and --require-trust returns exit 2 when --no-trust was used)
      const checkAfter = runCmd("bash", [SETUP_SCRIPT, "--check", "--keychain", keychainPath], { env: baseEnv });
      assert.equal(checkAfter.status, 0, `check after setup failed: ${checkAfter.combined}`);
      assert.match(checkAfter.stdout, /AgentWorkbench Local CodeSign/);
      assert.equal(extractSha1FromSetup(checkAfter.stdout), certSha1);

      const checkRequireTrust = runCmd(
        "bash",
        [SETUP_SCRIPT, "--check", "--require-trust", "--keychain", keychainPath],
        { env: baseEnv },
      );
      assert.equal(checkRequireTrust.status, 2, `expected --require-trust exit 2 for untrusted cert: ${checkRequireTrust.combined}`);

      // 6. Re-running setup without --force is idempotent and preserves existing certificate SHA-1
      const setupIdempotent = runCmd(
        "bash",
        [SETUP_SCRIPT, "--keychain", keychainPath, "--keychain-password", keychainPass, "--no-trust"],
        { env: baseEnv },
      );
      assert.equal(setupIdempotent.status, 0, `idempotent setup failed: ${setupIdempotent.combined}`);
      assert.equal(extractSha1FromSetup(setupIdempotent.stdout), certSha1);

      // 7. Build #1 & Build #2 consecutively (different port + buildTime => different CDHash) using auto-detected cert
      const buildEnv = { ...baseEnv, WORKBENCH_CODESIGN_KEYCHAIN: keychainPath };
      const app1 = path.join(tmpRoot, "build1", "AgentWorkbenchDev.app");
      const app2 = path.join(tmpRoot, "build2", "AgentWorkbenchDev.app");

      const build1 = runCmd("bash", [BUILD_SCRIPT, "--mode", "dev", "--port", "18766", "--out", app1], { env: buildEnv });
      assert.equal(build1.status, 0, `build1 failed: ${build1.combined}`);

      await new Promise((r) => setTimeout(r, 1100));

      const build2 = runCmd("bash", [BUILD_SCRIPT, "--mode", "dev", "--port", "18767", "--out", app2], { env: buildEnv });
      assert.equal(build2.status, 0, `build2 failed: ${build2.combined}`);

      // Verify BOTH builds strictly (using default host HOME to confirm verification needs no custom keychain)
      for (const [label, appPath] of [
        ["build1", app1],
        ["build2", app2],
      ]) {
        const verify = runCmd("codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath]);
        assert.equal(verify.status, 0, `${label} codesign --verify failed: ${verify.combined}`);
      }

      const info1 = runCmd("codesign", ["-dvvv", app1]);
      const info2 = runCmd("codesign", ["-dvvv", app2]);
      assert.equal(info1.status, 0, info1.combined);
      assert.equal(info2.status, 0, info2.combined);

      for (const [label, info] of [
        ["build1", info1],
        ["build2", info2],
      ]) {
        assert.doesNotMatch(info.combined, /Signature=adhoc/i, `${label} should not be ad-hoc signed`);
        assert.match(info.combined, /Authority=AgentWorkbench Local CodeSign/, `${label} missing expected Authority`);
        assert.match(info.combined, /Identifier=local\.agent\.workbench\.dev/, `${label} missing expected Identifier`);
      }

      // Confirm the two builds actually have different CDHash (distinct builds)
      const cdhash1 = extractCdHash(info1.combined);
      const cdhash2 = extractCdHash(info2.combined);
      assert.ok(cdhash1 && cdhash2, `expected CDHash in codesign -dvvv output`);
      assert.notEqual(cdhash1, cdhash2, "build1 and build2 should have distinct CDHashes");

      // Confirm Designated Requirements match identically across rebuilds and do NOT contain cdhash
      const reqOut1 = runCmd("codesign", ["-d", "-r-", app1]);
      const reqOut2 = runCmd("codesign", ["-d", "-r-", app2]);
      assert.equal(reqOut1.status, 0, reqOut1.combined);
      assert.equal(reqOut2.status, 0, reqOut2.combined);

      const dr1 = extractDesignatedRequirement(reqOut1.combined);
      const dr2 = extractDesignatedRequirement(reqOut2.combined);
      assert.ok(dr1, `missing Designated Requirement in build1: ${reqOut1.combined}`);
      assert.equal(dr1, dr2, `Designated Requirements diverged across rebuilds:\n1: ${dr1}\n2: ${dr2}`);
      assert.doesNotMatch(dr1, /cdhash/i, `Designated Requirement must not bind cdhash: ${dr1}`);
      assert.match(dr1, /identifier "local\.agent\.workbench\.dev"/);
      assert.match(dr1, new RegExp(`certificate leaf = H"${certSha1.toLowerCase()}"`, "i"));

      // 8. Also verify a real Release mode bundle (isolated --out; never touches ~/Applications)
      const releaseApp = path.join(tmpRoot, "release-out", "AgentWorkbench.app");
      const buildRelease = runCmd("bash", [BUILD_SCRIPT, "--mode", "release", "--out", releaseApp], { env: buildEnv });
      assert.equal(buildRelease.status, 0, `release build failed: ${buildRelease.combined}`);

      const releaseVerify = runCmd("codesign", ["--verify", "--deep", "--strict", "--verbose=2", releaseApp]);
      assert.equal(releaseVerify.status, 0, `release verify failed: ${releaseVerify.combined}`);

      const releaseInfo = runCmd("codesign", ["-dvvv", releaseApp]);
      assert.equal(releaseInfo.status, 0, releaseInfo.combined);
      assert.doesNotMatch(releaseInfo.combined, /Signature=adhoc/i);
      assert.match(releaseInfo.combined, /Authority=AgentWorkbench Local CodeSign/);
      assert.match(releaseInfo.combined, /Identifier=local\.agent\.workbench\.admin/);

      const releaseReqOut = runCmd("codesign", ["-d", "-r-", releaseApp]);
      const releaseDr = extractDesignatedRequirement(releaseReqOut.combined);
      assert.doesNotMatch(releaseDr, /cdhash/i, `Release Designated Requirement must not bind cdhash: ${releaseDr}`);
      assert.match(releaseDr, /identifier "local\.agent\.workbench\.admin"/);
      assert.match(releaseDr, new RegExp(`certificate leaf = H"${certSha1.toLowerCase()}"`, "i"));

      // 9. Explicit WORKBENCH_CODESIGN_IDENTITY=- forces ad-hoc even when certificate exists
      const adhocApp = path.join(tmpRoot, "adhoc", "AgentWorkbenchDev.app");
      const buildAdhoc = runCmd("bash", [BUILD_SCRIPT, "--mode", "dev", "--out", adhocApp], {
        env: { ...buildEnv, WORKBENCH_CODESIGN_IDENTITY: "-" },
      });
      assert.equal(buildAdhoc.status, 0, `explicit ad-hoc build failed: ${buildAdhoc.combined}`);
      const adhocVerify = runCmd("codesign", ["--verify", "--deep", "--strict", adhocApp]);
      assert.equal(adhocVerify.status, 0, `ad-hoc verify failed: ${adhocVerify.combined}`);
      const adhocInfo = runCmd("codesign", ["-dvvv", adhocApp]);
      assert.match(adhocInfo.combined, /Signature=adhoc/i);
      const adhocReq = runCmd("codesign", ["-d", "-r-", adhocApp]);
      assert.match(adhocReq.combined, /cdhash/i);

      // 10. --force replaces existing certificate cleanly with zero duplicates
      const setupForce = runCmd(
        "bash",
        [SETUP_SCRIPT, "--keychain", keychainPath, "--keychain-password", keychainPass, "--no-trust", "--force"],
        { env: baseEnv },
      );
      assert.equal(setupForce.status, 0, `force setup failed: ${setupForce.combined}`);
      const newSha1 = extractSha1FromSetup(setupForce.stdout);
      assert.match(newSha1, /^[0-9A-F]{40}$/);
      assert.notEqual(newSha1, certSha1, "--force should generate a new certificate SHA-1");

      const findIdent = runCmd("security", ["find-identity", "-p", "codesigning", keychainPath], { env: baseEnv });
      assert.equal(findIdent.status, 0, findIdent.combined);
      assert.match(findIdent.stdout, /\b1 identities found\b/, `expected exactly 1 identity after --force: ${findIdent.stdout}`);
    } finally {
      runCmd("security", ["delete-keychain", keychainPath], { env: baseEnv });
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    const hostKeychainsAfter = runCmd("security", ["list-keychains", "-d", "user"]).stdout;
    assert.equal(hostKeychainsAfter, hostKeychainsBefore, "host user keychain search list must remain untouched");
  },
);
