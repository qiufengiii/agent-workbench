import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_RETENTION_MS,
  DeliveryJournal,
  DeliveryJournalError,
  canonicalizePayload,
  computeDeliveryFingerprint,
  isUncertainFailure,
} from "../src/runtime/delivery-journal.mjs";

function makeTempDir(prefix = "wb-journal-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("beginAttempt creates uncertain receipt atomically without persisting sensitive payload", () => {
  const dataDir = makeTempDir();
  try {
    let now = 1_700_000_000_000;
    const journal = new DeliveryJournal({ dataDir, nowFn: () => now });
    const secretText = "TOP_SECRET_MESSAGE_BODY_DO_NOT_PERSIST_98765";

    const res = journal.beginAttempt({
      requestId: "req_1",
      chatId: "chat_1",
      targetMemberId: "mem_1",
      delivery: "steer",
      sender: { id: "owner", role: "owner", label: "Owner" },
      payload: { text: secretText, meta: { b: 2, a: 1 } },
    });

    assert.equal(res.duplicate, false);
    assert.equal(res.receipt.requestId, "req_1");
    assert.equal(res.receipt.state, "uncertain");
    assert.equal(res.receipt.delivery, "steer");
    assert.equal(res.receipt.attempts, 1);
    assert.match(res.receipt.payloadSha256, /^[0-9a-f]{64}$/);

    const filePath = path.join(dataDir, "state", "delivery-journal.json");
    assert.equal(fs.existsSync(filePath), true);
    const raw = fs.readFileSync(filePath, "utf8");
    assert.equal(raw.includes(secretText), false, "sensitive payload body must never be persisted");
    assert.equal(raw.includes(res.receipt.payloadSha256), true);

    // Reload from disk simulates host restart
    const reloaded = new DeliveryJournal({ dataDir, nowFn: () => now });
    const dup = reloaded.beginAttempt({
      requestId: "req_1",
      chatId: "chat_1",
      targetMemberId: "mem_1",
      delivery: "steer",
      sender: { label: "Owner", id: "owner", role: "owner" },
      payload: { meta: { a: 1, b: 2 }, text: secretText },
    });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.receipt.state, "uncertain");
    assert.equal(dup.receipt.payloadSha256, res.receipt.payloadSha256);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("canonical payload fingerprint ignores key order and detects conflicts", () => {
  const f1 = computeDeliveryFingerprint({
    chatId: "c1",
    targetMemberId: "m1",
    delivery: "queue",
    payload: { z: 1, a: { y: true, x: [1, undefined, 3] }, omitted: undefined },
  });
  const f2 = computeDeliveryFingerprint({
    chatId: "c1",
    targetMemberId: "m1",
    delivery: "queue",
    payload: { a: { x: [1, null, 3], y: true }, z: 1 },
  });
  assert.equal(f1.sha256, f2.sha256);
  assert.equal(canonicalizePayload({ b: 2, a: 1 }), '{"a":1,"b":2}');

  const dataDir = makeTempDir();
  try {
    const journal = new DeliveryJournal({ dataDir });
    journal.beginAttempt({
      requestId: "req_conflict",
      chatId: "c1",
      targetMemberId: "m1",
      delivery: "queue",
      payload: { text: "hello" },
    });

    assert.throws(
      () =>
        journal.beginAttempt({
          requestId: "req_conflict",
          chatId: "c1",
          targetMemberId: "m1",
          delivery: "queue",
          payload: { text: "different" },
        }),
      (err) => err instanceof DeliveryJournalError && err.code === "REQUEST_ID_CONFLICT" && err.statusCode === 409,
    );

    assert.throws(
      () =>
        journal.beginAttempt({
          requestId: "req_conflict",
          chatId: "c1",
          targetMemberId: "m1",
          delivery: "steer",
          payload: { text: "hello" },
        }),
      (err) => err.code === "REQUEST_ID_CONFLICT",
    );
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("markDelivered and markFailed obey No Blind Retries semantics for timeout/disconnect", () => {
  assert.equal(isUncertainFailure({ code: "ETIMEDOUT" }), true);
  assert.equal(isUncertainFailure({ code: "ECONNRESET" }), true);
  assert.equal(isUncertainFailure({ code: "UNKNOWN", reason: "Upstream socket hang up" }), true);
  assert.equal(isUncertainFailure({ code: "VALIDATION_ERROR", reason: "bad field" }), false);

  const dataDir = makeTempDir();
  try {
    let now = 10_000;
    const journal = new DeliveryJournal({ dataDir, nowFn: () => now });

    journal.beginAttempt({ requestId: "req_timeout", chatId: "c1", payload: { text: "a" } });
    now += 500;
    const afterTimeout = journal.markFailed("req_timeout", { code: "ETIMEDOUT", reason: "Timed out after 5s" });
    assert.equal(afterTimeout.state, "uncertain", "timeout must stay uncertain");
    assert.equal(afterTimeout.errorCode, "ETIMEDOUT");
    assert.equal(afterTimeout.failedAt, null);

    journal.beginAttempt({ requestId: "req_disc", chatId: "c1", payload: { text: "b" } });
    const afterDisconnect = journal.markFailed("req_disc", { code: "ERR_GENERIC", reason: "connection reset by peer" });
    assert.equal(afterDisconnect.state, "uncertain", "disconnect must stay uncertain");

    journal.beginAttempt({ requestId: "req_definitive", chatId: "c1", payload: { text: "c" } });
    const afterReject = journal.markFailed("req_definitive", { code: "REJECTED", reason: "chat archived" });
    assert.equal(afterReject.state, "failed");
    assert.equal(afterReject.failedAt, now);

    // Delivered cannot be downgraded by a late failure
    now += 1000;
    const delivered = journal.markDelivered("req_timeout", { turnId: "turn_42", channel: "collab" });
    assert.equal(delivered.state, "delivered");
    assert.equal(delivered.turnId, "turn_42");
    assert.equal(delivered.channel, "collab");
    assert.equal(delivered.errorCode, null);

    const lateFail = journal.markFailed("req_timeout", { code: "REJECTED", reason: "late error" });
    assert.equal(lateFail.state, "delivered");
    assert.equal(lateFail.turnId, "turn_42");

    // Duplicate retry after delivery returns delivered receipt cleanly
    const retry = journal.beginAttempt({ requestId: "req_timeout", chatId: "c1", payload: { text: "a" } });
    assert.equal(retry.duplicate, true);
    assert.equal(retry.receipt.state, "delivered");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("listReceipts filtering/sorting and 7-day rolling retention pruning", () => {
  const dataDir = makeTempDir();
  try {
    let now = 1_700_000_000_000;
    const journal = new DeliveryJournal({ dataDir, retentionMs: DEFAULT_RETENTION_MS, nowFn: () => now });

    journal.beginAttempt({ requestId: "old_1", chatId: "c1", payload: { text: "old" } });
    now += DEFAULT_RETENTION_MS - 1000;
    journal.beginAttempt({ requestId: "fresh_1", chatId: "c1", payload: { text: "fresh1" } });
    now += 500;
    journal.beginAttempt({ requestId: "fresh_2", chatId: "c2", payload: { text: "fresh2" } });

    // Advance 600ms so old_1 exceeds 7d while fresh_1 and fresh_2 stay
    now += 600;
    assert.equal(journal.getReceipt("old_1"), null);
    assert.ok(journal.getReceipt("fresh_1"));
    assert.ok(journal.getReceipt("fresh_2"));

    const c1List = journal.listReceipts({ chatId: "c1" });
    assert.equal(c1List.length, 1);
    assert.equal(c1List[0].requestId, "fresh_1");

    const allList = journal.listReceipts({ limit: 10 });
    assert.deepEqual(
      allList.map((r) => r.requestId),
      ["fresh_2", "fresh_1"],
    );

    // After reload, expired entry stays gone
    const reloaded = new DeliveryJournal({ dataDir, retentionMs: DEFAULT_RETENTION_MS, nowFn: () => now });
    assert.equal(reloaded.getReceipt("old_1"), null);
    assert.equal(reloaded.listReceipts().length, 2);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("corrupt journal file is moved aside gracefully and validation errors are surfaced", () => {
  const dataDir = makeTempDir();
  try {
    const filePath = path.join(dataDir, "state", "delivery-journal.json");
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, "{not valid json", "utf8");

    const warnings = [];
    const journal = new DeliveryJournal({
      dataDir,
      logger: { warn: (msg) => warnings.push(msg) },
    });
    assert.equal(warnings.length, 1);
    assert.equal(journal.listReceipts().length, 0);

    assert.throws(() => journal.beginAttempt({ requestId: "" }), (e) => e.code === "INVALID_REQUEST_ID");
    assert.throws(
      () => journal.beginAttempt({ requestId: "r1", delivery: "broadcast" }),
      (e) => e.code === "INVALID_DELIVERY_MODE",
    );
    assert.throws(() => journal.markDelivered("missing"), (e) => e.code === "REQUEST_ID_NOT_FOUND");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
