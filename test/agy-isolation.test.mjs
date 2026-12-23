import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  ConversationLeaseError,
  ConversationLeaseGuard,
  buildAgyIsolationArgs,
  parseAgyVersion,
  probeAgyIsolationSupport,
  supportsNoServerFlag,
} from "../src/runtime/agy-isolation.mjs";

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-agy-iso-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("agy-isolation args and probing", () => {
  it("parses versions and detects --no-server support accurately", () => {
    assert.deepEqual(parseAgyVersion("1.6.2\n"), { raw: "1.6.2", major: 1, minor: 6, patch: 2, parsed: true });
    assert.equal(parseAgyVersion("dev").parsed, false);

    assert.equal(supportsNoServerFlag({ agyVersion: "1.6.2" }), true);
    assert.equal(supportsNoServerFlag({ agyVersion: "1.5.9" }), false);
    assert.equal(supportsNoServerFlag({ helpText: "  --no-server  Embedded server\n" }), true);
    assert.equal(supportsNoServerFlag({ helpText: "  --model  Choose model\n", agyVersion: "1.6.2" }), false);
  });

  it("builds shared, no_server, and isolated_app_data args with clean flag stripping and fallbacks", () => {
    const shared = buildAgyIsolationArgs({
      mode: "shared",
      existingArgs: ["--model", "gemini-2.5-pro", "--no-server", "--server"],
    });
    assert.equal(shared.effectiveMode, "shared");
    assert.equal(shared.fallbackUsed, false);
    assert.deepEqual(shared.args, ["--model", "gemini-2.5-pro"]);

    const noServer = buildAgyIsolationArgs({
      mode: "no_server",
      agyVersion: "1.6.2",
      existingArgs: ["--model", "gemini-2.5-pro", "--server"],
    });
    assert.equal(noServer.effectiveMode, "no_server");
    assert.equal(noServer.fallbackUsed, false);
    assert.deepEqual(noServer.args, ["--model", "gemini-2.5-pro", "--no-server"]);

    const noServerFallback = buildAgyIsolationArgs({
      mode: "no_server",
      agyVersion: "1.4.0",
      existingArgs: ["--model", "gemini-2.5-pro"],
    });
    assert.equal(noServerFallback.effectiveMode, "shared");
    assert.equal(noServerFallback.fallbackUsed, true);
    assert.ok(!noServerFallback.args.includes("--no-server"));

    const tmpBase = makeTempDir();
    const acpIso = buildAgyIsolationArgs({
      mode: "isolated_app_data",
      transport: "acp",
      slotId: "worker/slot 1",
      baseDir: tmpBase,
      existingArgs: ["--app-data-dir", "/old/dir", "--dangerously-skip-permissions"],
    });
    assert.equal(acpIso.effectiveMode, "isolated_app_data");
    assert.equal(acpIso.fallbackUsed, false);
    assert.equal(acpIso.isolatedDataDir, path.join(tmpBase, "slot-worker_slot_1"));
    assert.deepEqual(acpIso.args, [
      "acp",
      "--app-data-dir",
      path.join(tmpBase, "slot-worker_slot_1"),
      "--process-per-session",
      "--dangerously-skip-permissions",
    ]);

    // stream-json top-level lacks --app-data-dir on agy 1.6.2 -> honest fallback to --no-server
    const streamIso = buildAgyIsolationArgs({
      mode: "isolated_app_data",
      transport: "stream-json",
      slotId: "role-a",
      baseDir: tmpBase,
      agyVersion: "1.6.2",
      existingArgs: ["--model", "gemini-2.5-flash"],
    });
    assert.equal(streamIso.effectiveMode, "no_server");
    assert.equal(streamIso.fallbackUsed, true);
    assert.equal(streamIso.isolatedDataDir, path.join(tmpBase, "slot-role-a"));
    assert.deepEqual(streamIso.args, ["--model", "gemini-2.5-flash", "--no-server"]);

    assert.throws(() => buildAgyIsolationArgs({ mode: "bogus" }), /Invalid agy isolation mode/);
    assert.throws(() => buildAgyIsolationArgs({ mode: "isolated_app_data" }), /requires either/);
  });

  it("probes agy binary flags via injected execFileFn", async () => {
    const res = await probeAgyIsolationSupport({
      agyBin: "agy-mock",
      execFileFn: async (_bin, args) => {
        if (args[0] === "--version") return { stdout: "1.6.2\n", stderr: "" };
        if (args[0] === "--help") return { stdout: "  --no-server  embedded\n", stderr: "" };
        if (args[0] === "acp") return { stdout: "  --app-data-dir dir\n  --process-per-session\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
    });
    assert.equal(res.version, "1.6.2");
    assert.equal(res.supportsNoServer, true);
    assert.equal(res.supportsAcpAppDataDir, true);
    assert.equal(res.supportsAcpProcessPerSession, true);
    assert.equal(res.recommendedStreamMode, "no_server");
    assert.equal(res.recommendedAcpMode, "isolated_app_data");
  });
});

describe("ConversationLeaseGuard", () => {
  it("blocks concurrent acquisition across owners/roles and supports idempotent release", () => {
    const guard = new ConversationLeaseGuard();
    const l1 = guard.acquire("conv_1", { ownerId: "role_dev", role: "dev" });
    assert.throws(
      () => guard.acquire("conv_1", { ownerId: "role_qa", role: "qa" }),
      (err) => err instanceof ConversationLeaseError && err.code === "CONVERSATION_LEASE_CONFLICT" && err.holder?.ownerId === "role_dev",
    );
    // Reentry allowed only for matching owner when opted in
    const l1b = guard.acquire("conv_1", { ownerId: "role_dev", allowReentry: true });
    assert.equal(l1.release(), true);
    assert.equal(l1.release(), false); // idempotent
    assert.equal(guard.listLeases().length, 1); // still held by refCount=1
    assert.equal(l1b.release(), true);
    assert.equal(guard.listLeases().length, 0);

    const l2 = guard.acquire("conv_1", { ownerId: "role_qa" });
    assert.equal(l2.ownerId, "role_qa");
    assert.equal(l2.release(), true);
  });

  it("prevents cross-instance disk lock conflict and recovers dead-PID or expired residue", () => {
    const lockDir = makeTempDir();
    let clock = 1_000_000;
    const alivePids = new Set([1111, 2222]);

    const guardA = new ConversationLeaseGuard({
      lockDir,
      staleTtlMs: 5000,
      now: () => clock,
      isPidAlive: (pid) => alivePids.has(pid),
    });
    const guardB = new ConversationLeaseGuard({
      lockDir,
      staleTtlMs: 5000,
      now: () => clock,
      isPidAlive: (pid) => alivePids.has(pid),
    });

    const leaseA = guardA.acquire("conv_shared", { ownerId: "proc_a", pid: 1111 });
    assert.throws(() => guardB.acquire("conv_shared", { ownerId: "proc_b", pid: 2222 }), ConversationLeaseError);

    // Dead PID residue gets automatically recovered
    alivePids.delete(1111);
    const recoveredByB = guardB.acquire("conv_shared", { ownerId: "proc_b", pid: 2222 });
    assert.equal(recoveredByB.recovered, true);
    assert.equal(guardB.getStats().recovered, 1);

    // Heartbeat extends TTL; expiry allows recovery even if PID is alive
    clock += 4000;
    assert.equal(guardB.heartbeat("conv_shared", recoveredByB.token, { extendMs: 5000 }), true);
    clock += 3000;
    assert.throws(() => guardA.acquire("conv_shared", { ownerId: "proc_a2", pid: 2222 }), ConversationLeaseError);
    clock += 3000;
    assert.equal(guardA.cleanupStale(), 1);
    assert.equal(guardA.getLease("conv_shared"), null);

    // Wrong token cannot release another owner's lease
    const fresh = guardA.acquire("conv_token", { ownerId: "owner_x", pid: 2222 });
    assert.equal(guardA.release("conv_token", "wrong_token"), false);
    assert.equal(guardA.forceRelease("conv_token"), true);
    assert.equal(guardA.getLease("conv_token"), null);
    leaseA.release();
    recoveredByB.release();
    fresh.release();
  });

  it("releases lease even when withLease callback throws", async () => {
    const guard = new ConversationLeaseGuard();
    await assert.rejects(
      () => guard.withLease("conv_err", { ownerId: "w1" }, async () => {
        assert.equal(guard.listLeases().length, 1);
        throw new Error("boom");
      }),
      /boom/,
    );
    assert.equal(guard.listLeases().length, 0);
  });
});
