import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  PROVIDER_CAPABILITIES,
  PROVIDER_IDS,
  buildCapabilityMatrix,
  getProviderCapability,
  listProviderCapabilities,
  supportsCapability,
} from "../src/runtime/provider-capabilities.mjs";

describe("provider-capabilities", () => {
  it("exposes immutable descriptors for agy, claude, and codex", () => {
    assert.deepEqual(PROVIDER_IDS, ["agy", "claude", "codex"]);
    assert.equal(Object.isFrozen(PROVIDER_CAPABILITIES), true);
    assert.equal(Object.isFrozen(PROVIDER_CAPABILITIES.agy.concurrency), true);
    assert.equal(Object.isFrozen(PROVIDER_CAPABILITIES.codex.concurrency.dirtyEnvKeysStripped), true);
    assert.throws(() => {
      PROVIDER_CAPABILITIES.agy.transport.streaming = false;
    });
  });

  it("normalizes lookups and returns null for unknown providers", () => {
    assert.equal(getProviderCapability("AGY")?.id, "agy");
    assert.equal(getProviderCapability("  Claude "), PROVIDER_CAPABILITIES.claude);
    assert.equal(getProviderCapability("codex")?.transport.primaryProtocol, "app-server-jsonrpc");
    assert.equal(getProviderCapability("unknown"), null);
    assert.equal(listProviderCapabilities().length, 3);
  });

  it("matches verified runtime flags, effort levels, quota policy, and isolation constraints", () => {
    // Transport & streaming
    for (const id of PROVIDER_IDS) {
      assert.equal(supportsCapability(id, "streaming"), true);
      assert.equal(supportsCapability(id, "warmPool"), true);
      assert.equal(supportsCapability(id, "resume"), true);
      assert.equal(supportsCapability(id, "usage"), true);
      assert.equal(supportsCapability(id, "conversationLease"), true);
      assert.equal(supportsCapability(id, "permissionMode:readonly"), true);
      assert.equal(supportsCapability(id, "permissionMode:safe_auto"), true);
      assert.equal(supportsCapability(id, "permissionMode:full_auto"), true);
      assert.equal(supportsCapability(id, "permissionMode:nonexistent"), false);
      assert.equal(supportsCapability(id, "quotaRemote"), false);
      assert.equal(supportsCapability(id, "localLedger"), true);
    }

    // Provider-specific differences
    assert.equal(supportsCapability("agy", "noServer"), true);
    assert.equal(supportsCapability("claude", "noServer"), false);
    assert.equal(supportsCapability("codex", "noServer"), false);

    assert.equal(supportsCapability("agy", "quotaCli"), true);
    assert.deepEqual(PROVIDER_CAPABILITIES.agy.quota.cliCommand, ["agy", "usage", "--json"]);
    assert.equal(supportsCapability("claude", "quotaCli"), false);
    assert.equal(supportsCapability("codex", "quotaCli"), false);

    assert.equal(supportsCapability("agy", "nativeAskQuestion"), true);
    assert.equal(supportsCapability("claude", "nativeAskQuestion"), true);
    assert.equal(supportsCapability("codex", "nativeAskQuestion"), false);

    assert.equal(supportsCapability("agy", "isolatedDataDir"), true);
    assert.equal(supportsCapability("claude", "isolatedDataDir"), false);
    assert.equal(supportsCapability("codex", "isolatedDataDir"), true);

    assert.equal(supportsCapability("agy", "effortLevel:xhigh"), true);
    assert.equal(supportsCapability("claude", "effortLevel:xhigh"), false);
    assert.equal(supportsCapability("claude", "effortLevel:max"), true);
    assert.equal(supportsCapability("codex", "effortLevel:xhigh"), true);
    assert.equal(supportsCapability("codex", "effortLevel:max"), false);

    // Dotted path and unknown checks
    assert.equal(supportsCapability("codex", "transport.supportsPartialDeltas"), true);
    assert.equal(supportsCapability("agy", "transport.fallbackProtocol"), false);
    assert.equal(supportsCapability("claude", "transport.fallbackProtocol"), true);
    assert.equal(supportsCapability("unknown", "streaming"), false);
    assert.equal(supportsCapability("agy", ""), false);

    assert.ok(PROVIDER_CAPABILITIES.claude.concurrency.dirtyEnvKeysStripped.includes("CLAUDECODE"));
    assert.ok(PROVIDER_CAPABILITIES.codex.concurrency.preservedEnvKeys.includes("CODEX_HOME"));
  });

  it("builds structured capability matrix with compliance metadata", () => {
    const matrix = buildCapabilityMatrix();
    assert.equal(matrix.providers.length, 3);
    assert.ok(matrix.rows.length >= 10);
    const noServerRow = matrix.rows.find((r) => r.key === "noServer");
    assert.deepEqual(noServerRow?.values, { agy: true, claude: false, codex: false });

    const custom = buildCapabilityMatrix({
      providerIds: ["agy", "codex"],
      capabilities: ["streaming", { key: "quotaCli", label: "Quota CLI" }],
    });
    assert.equal(custom.providers.length, 2);
    assert.deepEqual(custom.rows, [
      { key: "streaming", label: "streaming", values: { agy: true, codex: true } },
      { key: "quotaCli", label: "Quota CLI", values: { agy: true, codex: false } },
    ]);
  });
});
