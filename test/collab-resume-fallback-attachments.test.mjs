import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { CollabChatManager, formatAttachmentsForPrompt, normalizeAttachments } from "../src/collab-chat-manager.mjs";
import { ContextDeltaTracker } from "../src/collab/context-delta.mjs";
import {
  appendMissingAttachmentBlocks,
  buildResumeFallbackPrompt,
  formatDeltaAttachmentTag,
  resolveCheckpointTriggerPrompt,
  resolveJobAttachments,
} from "../src/collab/turn-trigger-context.mjs";
import { formatChatRefsForPrompt } from "../src/chat-reference.mjs";
import { AgyStreamSession } from "../src/agy-pool.mjs";
import { ClaudeStreamSession } from "../src/runtime/claude-stream-session.mjs";
import { CodexStreamSession } from "../src/runtime/codex-stream-session.mjs";

function makeTempDir(prefix = "wb-resume-att-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSilentLogger() {
  return { log() {}, warn() {}, error() {} };
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

function countOccurrences(haystack, needle) {
  if (!haystack || !needle) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count += 1;
    pos += needle.length;
  }
  return count;
}

function createFakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = 424242;
  child.exitCode = null;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    queueMicrotask(() => {
      child.exitCode = 0;
      child.stdout.end();
      child.stderr.end();
      child.emit("close", 0, "SIGTERM");
    });
    return true;
  };
  return child;
}

function createControllableSessionFactory(handler) {
  let seq = 0;
  return (opts) => {
    const defaultId = `fake-conv-${++seq}`;
    let closed = false;
    let pendingReject = null;
    const session = {
      alive: true,
      ready: true,
      hasPendingTurn: false,
      turnCount: 0,
      conversationId: opts.resumeConversationId || "",
      args: opts.args,
      resumeConversationId: opts.resumeConversationId || "",
      emitConversationId(id) {
        session.conversationId = String(id || "");
        opts.onConversationId?.(session.conversationId);
      },
      async sendTurn(prompt, timeoutMs, turnOpts = {}) {
        session.hasPendingTurn = true;
        try {
          const res = await new Promise((resolve, reject) => {
            pendingReject = reject;
            const emitConv = (id) => {
              session.conversationId = String(id || "");
              opts.onConversationId?.(session.conversationId);
              turnOpts.onConversationId?.(session.conversationId);
            };
            Promise.resolve(
              handler({
                ...opts,
                session,
                prompt,
                defaultConversationId: opts.resumeConversationId || defaultId,
                emitConversationId: emitConv,
                onProgress: turnOpts.onProgress || (() => {}),
                isClosed: () => closed,
              }),
            ).then(
              (val) => {
                pendingReject = null;
                resolve(val);
              },
              (err) => {
                pendingReject = null;
                reject(err);
              },
            );
          });
          session.turnCount += 1;
          const convId =
            (typeof res === "object" && res?.conversation_id) ||
            session.conversationId ||
            opts.resumeConversationId ||
            defaultId;
          session.conversationId = convId;
          return typeof res === "string"
            ? { conversation_id: convId, response: res, workLog: [] }
            : { conversation_id: convId, workLog: [], ...res };
        } finally {
          session.hasPendingTurn = false;
        }
      },
      async abortTurn(reason = "aborted") {
        closed = true;
        session.alive = false;
        session.hasPendingTurn = false;
        if (pendingReject) {
          const rej = pendingReject;
          pendingReject = null;
          const err = new Error(reason);
          err.aborted = true;
          err.code = "TURN_ABORTED";
          rej(err);
        }
      },
      close() {
        closed = true;
        session.alive = false;
        session.hasPendingTurn = false;
        if (pendingReject) {
          const rej = pendingReject;
          pendingReject = null;
          rej(new Error("agy stream-json session closed"));
        }
      },
      async closeAndWait() {
        session.close();
      },
    };
    return session;
  };
}

function makeRichAttachments(dir) {
  const imgPath = path.join(dir, "bug-shot.png");
  const shotPath = path.join(dir, "el-crop.png");
  return {
    imgPath,
    shotPath,
    image: { id: "att_img_1", kind: "image", name: "bug-shot.png", path: imgPath, mimeType: "image/png", size: 2048 },
    element: {
      id: "att_el_1",
      kind: "element",
      name: "SubmitButton",
      selector: "#submit-btn",
      pageUrl: "https://example.local/app",
      userNote: "点击无响应",
      screenshotPath: shotPath,
      path: shotPath,
    },
  };
}

test("turn-trigger-context unit helpers enforce priority order, dedupe blocks, avoid retry nesting, and format delta tags", () => {
  const attA = { id: "a", kind: "image", name: "a.png", path: "/tmp/a.png" };
  const attB = { id: "b", kind: "image", name: "b.png", path: "/tmp/b.png" };
  const attC = { id: "c", kind: "image", name: "c.png", path: "/tmp/c.png" };
  const attD = { id: "d", kind: "image", name: "d.png", path: "/tmp/d.png" };
  const refChat = { id: "ref_1", title: "历史排查对话", timeline: [{ id: "m1", kind: "owner", sender: { label: "我" }, text: "旧结论：端口被占用", ts: 1760000000000 }] };
  const chat = {
    timeline: [{ id: "owner_1", kind: "owner", attachments: [attD] }],
  };

  // Priority: job.attachments > fallbackItem.attachments > deferredOwnerState > chat.timeline
  assert.deepEqual(
    resolveJobAttachments(
      chat,
      {
        ownerEntryId: "owner_1",
        attachments: [attA],
        deferredOwnerState: { entryDraft: { attachments: [attC] } },
      },
      { fallbackItem: { attachments: [attB] }, normalizeAttachments },
    ).map((x) => x.path),
    ["/tmp/a.png"],
  );
  assert.deepEqual(
    resolveJobAttachments(
      chat,
      { ownerEntryId: "owner_1", deferredOwnerState: { entryDraft: { attachments: [attC] } } },
      { fallbackItem: { attachments: [attB] }, normalizeAttachments },
    ).map((x) => x.path),
    ["/tmp/b.png"],
  );
  assert.deepEqual(
    resolveJobAttachments(
      chat,
      { ownerEntryId: "owner_1", deferredOwnerState: { entryDraft: { attachments: [attC] } } },
      { normalizeAttachments },
    ).map((x) => x.path),
    ["/tmp/c.png"],
  );
  assert.deepEqual(
    resolveJobAttachments(chat, { ownerEntryId: "owner_1" }, { normalizeAttachments }).map((x) => x.path),
    ["/tmp/d.png"],
  );

  // Dedupe: appendMissingAttachmentBlocks adds only missing blocks
  const mixed = [
    attA,
    { id: "e1", kind: "element", selector: ".hero", screenshotPath: "/tmp/hero.png", path: "/tmp/hero.png" },
    { id: "r1", kind: "chat_ref", chatId: "ref_1", title: "历史排查对话" },
  ];
  const withImg = appendMissingAttachmentBlocks(
    `看图\n\n${formatAttachmentsForPrompt([attA])}`,
    chat,
    mixed,
    { formatAttachmentsForPrompt, formatChatRefsForPrompt, getChat: (id) => (id === "ref_1" ? refChat : null) },
  );
  assert.equal(countOccurrences(withImg, "[附带附件"), 1);
  assert.equal(countOccurrences(withImg, "[页面元素引用"), 1);
  assert.equal(countOccurrences(withImg, "[跨对话引用上下文"), 1);
  assert.match(withImg, /\/tmp\/hero\.png/);
  assert.match(withImg, /旧结论：端口被占用/);

  // Retry turn fallback: uses originalTriggerPrompt, no nested retry wrapper, keeps attachments even when text empty
  const retryFb = buildResumeFallbackPrompt(
    chat,
    {
      fromLabel: "我",
      isRetryTurn: true,
      triggerPrompt: "【手动重试 · 从上次执行失败处继续】\n- 上次失败原因：boom",
      originalTriggerPrompt: "",
      attachments: [attA],
      retryWorkLogSummary: "1. [done] read_file: src/a.mjs",
    },
    { formatAttachmentsForPrompt, formatChatRefsForPrompt, normalizeAttachments },
  );
  assert.doesNotMatch(retryFb, /【手动重试/);
  assert.match(retryFb, /\/tmp\/a\.png/);
  assert.match(retryFb, /read_file: src\/a\.mjs/);

  // Delta tag
  assert.equal(formatDeltaAttachmentTag([attA]), "[附件: a.png → /tmp/a.png]");
  assert.match(formatDeltaAttachmentTag(mixed), /\[附件: a\.png → \/tmp\/a\.png\]/);
  assert.match(formatDeltaAttachmentTag(mixed), /\[页面元素: \.hero → \/tmp\/hero\.png\]/);
  assert.match(formatDeltaAttachmentTag(mixed), /\[引用对话: 历史排查对话\]/);
});

test("Resume fallback preserves text+image, image-only, element, chat_ref, and mode headers without duplication", async (t) => {
  const dir = makeTempDir("wb-fb-rich-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const attempts = [];
  let failResumeOnce = true;
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ resumeConversationId, prompt, emitConversationId }) => {
      attempts.push({ resumeConversationId, prompt });
      if (resumeConversationId === "conv-stale-img" && failResumeOnce) {
        failResumeOnce = false;
        const err = new Error("session conversation not found on backend");
        err.streamError = true;
        throw err;
      }
      emitConversationId("conv-clean-img");
      return "已读取全部附件并完成排查";
    }),
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.stop());

  const refChat = mgr.createChat({ title: "参考故障排查", defaultCwd: dir });
  const refRaw = mgr.getRawChat(refChat.id);
  refRaw.timeline.push({
    id: "ref_msg_1",
    kind: "owner",
    sender: { memberId: "owner", role: "owner", label: "我" },
    text: "参考信息：CSS 按钮 pointer-events 被遮罩覆盖",
    ts: Date.now(),
  });

  const chat = mgr.createChat({ title: "附件降级重建测试", defaultCwd: dir });
  const mod = mgr.getRawChat(chat.id).members[0];
  mod.conversationId = "conv-stale-img";
  const { imgPath, shotPath, image, element } = makeRichAttachments(dir);

  // Case A: rich owner message (text + image + element + chat_ref + plan mode)
  await mgr.sendOwnerMessage(chat.id, "请结合截图和引用排查提交按钮", {
    attachments: [image, element],
    chatRefs: [{ chatId: refChat.id }],
    mode: "plan",
  });
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].resumeConversationId, "conv-stale-img");
  assert.equal(attempts[1].resumeConversationId, "");
  assert.match(attempts[1].prompt, /Plan 规划模式/);
  assert.match(attempts[1].prompt, new RegExp(imgPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(attempts[1].prompt, new RegExp(shotPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(attempts[1].prompt, /#submit-btn/);
  assert.match(attempts[1].prompt, /pointer-events 被遮罩覆盖/);
  assert.equal(countOccurrences(attempts[1].prompt, "[附带附件"), 1);
  assert.equal(countOccurrences(attempts[1].prompt, "[页面元素引用"), 1);
  assert.equal(countOccurrences(attempts[1].prompt, "[跨对话引用上下文"), 1);

  // Case B: image-only message with empty originalTriggerPrompt via direct _enqueueMemberTurn
  attempts.length = 0;
  failResumeOnce = true;
  const liveKey = mgr._runtimeKey(chat.id, mod.id);
  const liveSess = mgr._sessions.get(liveKey);
  if (liveSess) {
    mgr._sessions.delete(liveKey);
    liveSess.close?.();
  }
  mod.conversationId = "conv-stale-img";
  const rawChat = mgr.getRawChat(chat.id);
  const imgOnlyEntry = {
    id: "owner_img_only",
    kind: "owner",
    sender: { memberId: "owner", role: "owner", label: "我" },
    text: "",
    attachments: [image],
    ts: Date.now(),
  };
  rawChat.timeline.push(imgOnlyEntry);
  await mgr._enqueueMemberTurn(chat.id, mod.id, {
    triggerPrompt: "",
    originalTriggerPrompt: "",
    fromLabel: "我",
    ownerEntryId: imgOnlyEntry.id,
  });
  assert.equal(attempts.length, 2);
  assert.match(attempts[1].prompt, new RegExp(imgPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(countOccurrences(attempts[1].prompt, "[附带附件"), 1);
});

test("Restart checkpoint preserves inFlight and queued attachments and keeps them after post-restart --resume failure", async (t) => {
  const dir = makeTempDir("wb-cp-att-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { imgPath, shotPath, image, element } = makeRichAttachments(dir);
  const queuedImgPath = path.join(dir, "queued-shot.png");
  const queuedImage = { id: "att_q_1", kind: "image", name: "queued-shot.png", path: queuedImgPath, mimeType: "image/png", size: 1024 };

  const mgr1 = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ emitConversationId }) => {
      emitConversationId("conv-cp-stale-1");
      await new Promise(() => {});
    }),
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
  });

  const chat = mgr1.createChat({ title: "断点附件恢复测试", defaultCwd: dir });
  const modId = chat.members[0].id;
  void mgr1.sendOwnerMessage(chat.id, "主任务：带图分析", { attachments: [image, element] }).catch(() => {});
  await waitFor(() => mgr1.getRawChat(chat.id).members[0].conversationId === "conv-cp-stale-1");

  // Enqueue follow-up pure-image message (deferred owner entry + queued attachments)
  void mgr1.sendOwnerMessage(chat.id, "", { attachments: [queuedImage], delivery: "queue" }).catch(() => {});
  await waitFor(() => (mgr1.getRawChat(chat.id).checkpoint?.queues?.[modId] || []).length === 1);

  const savedQueueBeforeStop = mgr1.getRawChat(chat.id).checkpoint.queues[modId][0];
  assert.equal(savedQueueBeforeStop.attachments?.[0]?.path, queuedImgPath);
  assert.ok(!savedQueueBeforeStop.snippet.includes("[附带附件（可直接"));

  await mgr1.stop();

  const onDisk = JSON.parse(fs.readFileSync(mgr1.getChatFilePath(chat.id), "utf8"));
  assert.equal(onDisk.checkpoint.inFlight[modId].attachments.length, 2);
  assert.equal(onDisk.checkpoint.queues[modId][0].attachments[0].path, queuedImgPath);

  const seen = [];
  const mgr2 = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ resumeConversationId, prompt, emitConversationId }) => {
      seen.push({ resumeConversationId, prompt });
      if (resumeConversationId === "conv-cp-stale-1") {
        const err = new Error("session conversation not found");
        err.streamError = true;
        throw err;
      }
      emitConversationId("conv-cp-fresh-2");
      return "恢复完成";
    }),
    config: { zombieSweepIntervalMs: 0, recoveryStartupDelayMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr2.stop());

  mgr2.startAutoRecovery({ immediate: true });
  await waitFor(() => seen.length === 3 && mgr2.getChat(chat.id).recovery === null);

  // Attempt 0: recovered inFlight with stale resumeId; Attempt 1: fallback without resumeId
  assert.equal(seen[0].resumeConversationId, "conv-cp-stale-1");
  assert.equal(seen[1].resumeConversationId, "");
  assert.match(seen[1].prompt, new RegExp(imgPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(seen[1].prompt, new RegExp(shotPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(countOccurrences(seen[1].prompt, "[附带附件"), 1);
  assert.equal(countOccurrences(seen[1].prompt, "[页面元素引用"), 1);

  // Attempt 2: recovered queued pure-image message
  assert.match(seen[2].prompt, new RegExp(queuedImgPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(countOccurrences(seen[2].prompt, "[附带附件"), 1);
});

test("retryFailedMessage preserves attachments for meta.retry, legacy messages, and retry-time resume fallback without double nesting", async (t) => {
  const dir = makeTempDir("wb-retry-att-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { imgPath, image } = makeRichAttachments(dir);
  const calls = [];
  let mode = "fail503";

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ resumeConversationId, prompt, emitConversationId }) => {
      calls.push({ resumeConversationId, prompt });
      if (mode === "fail503") {
        emitConversationId("conv-retry-503");
        const err = new Error("Service temporarily unavailable (503)");
        err.streamError = true;
        err.conversationId = "conv-retry-503";
        throw err;
      }
      if (mode === "failResumeOnce") {
        mode = "succeed";
        const err = new Error("conversation not found");
        err.streamError = true;
        throw err;
      }
      emitConversationId("conv-retry-ok");
      return "重试成功";
    }),
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "失败重试附件测试", defaultCwd: dir });
  const mod = mgr.getRawChat(chat.id).members[0];

  await mgr.sendOwnerMessage(chat.id, "根据截图定位报错", { attachments: [image] }).catch(() => {});
  const failedMsg = mgr.getRawChat(chat.id).timeline.find((e) => e.kind === "member" && e.level === "error");
  assert.ok(failedMsg);
  assert.equal(failedMsg.meta.retry.attachments?.[0]?.path, imgPath);

  // Retry while --resume fails once -> fallback prompt must keep image and avoid nested retry shell
  calls.length = 0;
  mode = "failResumeOnce";
  mod.conversationId = "conv-retry-503";
  const retryRes = await mgr.retryFailedMessage(chat.id, failedMsg.id);
  await retryRes._turnPromise;

  assert.equal(calls.length, 2);
  assert.match(calls[0].prompt, /【手动重试/);
  assert.match(calls[0].prompt, new RegExp(imgPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(calls[1].resumeConversationId, "");
  assert.doesNotMatch(calls[1].prompt, /【手动重试/);
  assert.match(calls[1].prompt, new RegExp(imgPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(countOccurrences(calls[1].prompt, "[附带附件"), 1);

  // Legacy failed message without meta.retry -> infers ownerEntryId and pulls owner's attachments
  const rawChat = mgr.getRawChat(chat.id);
  const legacyOwner = {
    id: "owner_legacy_img",
    kind: "owner",
    sender: { memberId: "owner", role: "owner", label: "我" },
    text: "旧版带图任务",
    attachments: [image],
    ts: Date.now(),
  };
  const legacyFailed = {
    id: "mem_legacy_fail",
    kind: "member",
    sender: { memberId: mod.id, role: mod.role, label: mod.label, roleTag: mod.roleTag },
    subtitle: "执行失败",
    text: "network error",
    level: "error",
    ts: Date.now() + 1,
  };
  rawChat.timeline.push(legacyOwner, legacyFailed);

  calls.length = 0;
  mode = "succeed";
  const legacyRes = await mgr.retryFailedMessage(chat.id, legacyFailed.id);
  await legacyRes._turnPromise;
  assert.equal(calls.length, 1);
  assert.match(calls[0].prompt, /旧版带图任务/);
  assert.match(calls[0].prompt, new RegExp(imgPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("Verification repair continuation preserves attachment paths when turn is unprimed", async (t) => {
  const dir = makeTempDir("wb-verify-att-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { imgPath, image } = makeRichAttachments(dir);
  const calls = [];
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ prompt, emitConversationId }) => {
      calls.push(prompt);
      if (calls.length === 1) {
        const err = new Error("Service temporarily unavailable (503)");
        err.streamError = true;
        throw err;
      }
      emitConversationId("conv-verify-ok");
      return "已补全分析";
    }),
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 1 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "自检续跑附件测试", defaultCwd: dir });
  await mgr.sendOwnerMessage(chat.id, "分析图片异常", { attachments: [image] });
  assert.equal(calls.length, 2);
  assert.match(calls[1], /系统完工自检续跑指令/);
  assert.match(calls[1], new RegExp(imgPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("ContextDeltaTracker and _buildChatContextSnapshot include inline attachment tags for image-only messages", () => {
  const chat = {
    id: "chat_delta_att",
    title: "附件增量测试",
    members: [{ id: "m1", role: "moderator", label: "主管理", roleTag: "主管理", engine: "agy", status: "idle", lastSeenMsgId: "" }],
    timeline: [
      {
        id: "msg_img",
        ts: 1760000000000,
        sender: { memberId: "owner", label: "我" },
        text: "",
        attachments: [{ kind: "image", name: "screen.png", path: "/abs/screen.png" }],
      },
    ],
  };

  const tracker = new ContextDeltaTracker();
  const snap = tracker.buildSnapshot({ chat, member: chat.members[0] });
  assert.match(snap.text, /\[附件: screen\.png → \/abs\/screen\.png\]/);

  const dir = makeTempDir("wb-snap-att-");
  try {
    const mgr = new CollabChatManager({ rootDir: dir, config: { zombieSweepIntervalMs: 0 }, logger: makeSilentLogger() });
    const fullSnap = mgr._buildChatContextSnapshot(chat, chat.members[0]);
    assert.match(fullSnap, /\[附件: screen\.png → \/abs\/screen\.png\]/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AgyStreamSession, ClaudeStreamSession, and CodexStreamSession expose hasPendingTurn during readyPromise and clean up on standby/error", async () => {
  const agyChild = createFakeChild();
  const agy = new AgyStreamSession({ spawnFn: () => agyChild, args: [], initTimeoutMs: 5000 });
  assert.equal(agy.ready, false);
  assert.equal(agy.hasPendingTurn, false); // standby unaffected
  const agyTurn = agy.sendTurn("hi", 5000).catch((e) => e);
  assert.equal(agy.hasPendingTurn, true);
  agyChild.emit("close", 1, null);
  await agyTurn;
  assert.equal(agy.hasPendingTurn, false);

  const claudeChild = createFakeChild();
  const claude = new ClaudeStreamSession({ spawnFn: () => claudeChild, initTimeoutMs: 5000 });
  assert.equal(claude.ready, false);
  assert.equal(claude.hasPendingTurn, false);
  const claudeTurn = claude.sendTurn("hi", 5000).catch((e) => e);
  assert.equal(claude.hasPendingTurn, true);
  claudeChild.emit("close", 1, null);
  await claudeTurn;
  assert.equal(claude.hasPendingTurn, false);

  const codexChild = createFakeChild();
  const codex = new CodexStreamSession({ spawnFn: () => codexChild, transportMode: "app-server", initTimeoutMs: 5000, rpcTimeoutMs: 5000 });
  assert.equal(codex.ready, false);
  assert.equal(codex.hasPendingTurn, false);
  const codexTurn = codex.sendTurn("hi", 5000).catch((e) => e);
  assert.equal(codex.hasPendingTurn, true);
  codexChild.emit("close", 1, null);
  await codexTurn;
  assert.equal(codex.hasPendingTurn, false);
});

test("sweepZombieBusyMembers never kills initializing sessions or preparingTurn, and real zombie recovery prevents false resume fallback", async (t) => {
  const dir = makeTempDir("wb-zombie-init-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Part 1: initializing session (alive: true, ready: false, hasPendingTurn: false) and preparingTurn are spared
  const initChild = createFakeChild();
  let agySession = null;
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: (opts) => {
      agySession = new AgyStreamSession({ ...opts, spawnFn: () => initChild, args: [], initTimeoutMs: 5000 });
      return agySession;
    },
    config: { zombieSweepIntervalMs: 0, zombieGraceMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "看门狗初始化保护测试", defaultCwd: dir });
  const mod = mgr.getRawChat(chat.id).members[0];
  mod.conversationId = "conv-keep-alive-1";
  const key = mgr._runtimeKey(chat.id, mod.id);

  // Start a turn that blocks on readyPromise (before init finishes)
  const turnPromise = mgr.sendOwnerMessage(chat.id, "等待初始化完成的任务");
  await waitFor(() => agySession !== null);
  const rt = mgr._getRuntime(chat.id, mod.id);
  rt.lastProgressAt = Date.now() - 60_000;

  assert.equal(agySession.alive, true);
  assert.equal(agySession.ready, false);
  assert.equal(agySession.hasPendingTurn, true);
  assert.deepEqual(mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0 }), []);

  // Even if a session mock reported hasPendingTurn: false while ready: false, watchdog must spare it
  Object.defineProperty(agySession, "hasPendingTurn", { get: () => false, configurable: true });
  assert.deepEqual(mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0 }), []);
  // Also preparingTurn guard
  rt.preparingTurn = true;
  agySession.ready = true;
  assert.deepEqual(mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0 }), []);
  rt.preparingTurn = false;
  assert.equal(mod.conversationId, "conv-keep-alive-1");

  // Part 2: real zombie recovery (ready: true, hasPendingTurn: false, preparingTurn: false)
  // triggers session.close -> active _drainMemberQueue must NOT clear conversationId or trigger fallback
  const swept = mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0 });
  assert.equal(swept.length, 1);
  assert.equal(swept[0].memberId, mod.id);
  await turnPromise.catch(() => {});

  const finalChat = mgr.getRawChat(chat.id);
  assert.equal(finalChat.members[0].conversationId, "conv-keep-alive-1");
  assert.equal(finalChat.members[0].status, "error");
  assert.equal(rt.busy, false);
  assert.equal(
    finalChat.timeline.some((e) => e.meta?.eventType === "collab_recovery_resume_fallback"),
    false,
  );
  assert.equal(
    finalChat.timeline.filter((e) => e.kind === "member" && e.level === "error").length,
    0,
  );
  assert.equal(mgr._sessions.has(key), false);
});

test("appendMissingAttachmentBlocks checks per-item presence and keeps images across >4000-char recovery and 600-char verify truncation", async (t) => {
  const dir = makeTempDir("wb-att-truncate-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const img1Path = path.join(dir, "kept-img.png");
  const img2Path = path.join(dir, "truncated-img.png");
  const shot1Path = path.join(dir, "kept-el.png");
  const shot2Path = path.join(dir, "truncated-el.png");
  const img1 = { id: "a1", kind: "image", name: "kept-img.png", path: img1Path, mimeType: "image/png", size: 512 };
  const img2 = { id: "a2", kind: "image", name: "truncated-img.png", path: img2Path, mimeType: "image/png", size: 512 };
  const el1 = { id: "e1", kind: "element", selector: "#kept", screenshotPath: shot1Path, path: shot1Path };
  const el2 = { id: "e2", kind: "element", selector: "#lost", screenshotPath: shot2Path, path: shot2Path };
  const ref1 = { id: "r1", kind: "chat_ref", chatId: "ref_kept", title: "已保留引用" };
  const ref2 = { id: "r2", kind: "chat_ref", chatId: "ref_lost", title: "被截断引用" };
  const chatMap = {
    ref_kept: { id: "ref_kept", title: "已保留引用", timeline: [{ id: "m1", kind: "owner", sender: { label: "我" }, text: "ok1", ts: 1760000000000 }] },
    ref_lost: { id: "ref_lost", title: "被截断引用", timeline: [{ id: "m2", kind: "owner", sender: { label: "我" }, text: "ok2", ts: 1760000000000 }] },
  };

  // Partial survival: only missing items are appended, surviving items are never duplicated
  const partialBase = [
    formatAttachmentsForPrompt([img1, el1]),
    formatChatRefsForPrompt([ref1], { getChat: (id) => chatMap[id] || null }),
  ].join("\n\n");
  const filled = appendMissingAttachmentBlocks(
    partialBase,
    null,
    [img1, img2, el1, el2, ref1, ref2],
    { formatAttachmentsForPrompt, formatChatRefsForPrompt, getChat: (id) => chatMap[id] || null },
  );
  assert.equal(countOccurrences(filled, img1Path), 1);
  assert.equal(countOccurrences(filled, img2Path), 1);
  assert.equal(countOccurrences(filled, shot1Path), 1);
  assert.equal(countOccurrences(filled, shot2Path), 1);
  assert.equal(countOccurrences(filled, "ref_kept"), countOccurrences(partialBase, "ref_kept"));
  assert.equal(countOccurrences(filled, "ok1"), 1);
  assert.equal(countOccurrences(filled, "ok2"), 1);
  assert.ok(countOccurrences(filled, "ref_lost") >= 1);

  // >4000-char task through checkpoint restart recovery / _buildRecoveryPrompt
  const longText = "长任务背景".repeat(900); // > 4500 chars
  assert.ok(longText.length > 4000);
  const mgr1 = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ emitConversationId }) => {
      emitConversationId("conv-long-att-1");
      await new Promise(() => {});
    }),
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
  });
  const chat = mgr1.createChat({ title: "超长文本截断附件测试", defaultCwd: dir });
  void mgr1.sendOwnerMessage(chat.id, longText, { attachments: [img2] }).catch(() => {});
  await waitFor(() => mgr1.getRawChat(chat.id).members[0].conversationId === "conv-long-att-1");
  await mgr1.stop();

  const recoveredPrompts = [];
  const mgr2 = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ prompt, emitConversationId }) => {
      recoveredPrompts.push(prompt);
      emitConversationId("conv-long-att-2");
      return "已收到完整图片路径";
    }),
    config: { zombieSweepIntervalMs: 0, recoveryStartupDelayMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr2.stop());
  mgr2.startAutoRecovery({ immediate: true });
  await waitFor(() => recoveredPrompts.length === 1 && mgr2.getChat(chat.id).recovery === null);
  assert.equal(countOccurrences(recoveredPrompts[0], img2Path), 1);

  // 600-char verifyAttempts repair truncation with partial/trailing attachment block
  const verifyPrompts = [];
  const mgr3 = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ prompt, emitConversationId }) => {
      verifyPrompts.push(prompt);
      if (verifyPrompts.length === 1) {
        const err = new Error("Service temporarily unavailable (503)");
        err.streamError = true;
        throw err;
      }
      emitConversationId("conv-verify-trunc-ok");
      return "自检续跑完成";
    }),
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 1 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr3.stop());
  const chat3 = mgr3.createChat({ title: "自检600字符截断附件测试", defaultCwd: dir });
  await mgr3.sendOwnerMessage(chat3.id, "说明".repeat(400), { attachments: [img2] });
  assert.equal(verifyPrompts.length, 2);
  assert.match(verifyPrompts[1], /系统完工自检续跑指令/);
  assert.equal(countOccurrences(verifyPrompts[1], img2Path), 1);
});

test("Legacy failed message without meta.retry traces back to image-only owner message with empty text", async (t) => {
  const dir = makeTempDir("wb-legacy-img-only-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { imgPath, image } = makeRichAttachments(dir);
  const prompts = [];
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ prompt, emitConversationId }) => {
      prompts.push(prompt);
      emitConversationId("conv-legacy-img-only-ok");
      return "已处理旧版纯图重试";
    }),
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "旧版纯图重试测试", defaultCwd: dir });
  const rawChat = mgr.getRawChat(chat.id);
  const mod = rawChat.members[0];
  rawChat.timeline.push(
    {
      id: "owner_earlier_text",
      kind: "owner",
      sender: { memberId: "owner", role: "owner", label: "我" },
      text: "无关的历史文本消息",
      ts: Date.now() - 10_000,
    },
    {
      id: "owner_legacy_pure_img",
      kind: "owner",
      sender: { memberId: "owner", role: "owner", label: "我" },
      text: "",
      attachments: [image],
      ts: Date.now() - 1_000,
    },
    {
      id: "mem_legacy_pure_img_fail",
      kind: "member",
      sender: { memberId: mod.id, role: mod.role, label: mod.label, roleTag: mod.roleTag },
      subtitle: "执行失败",
      text: "network error",
      level: "error",
      ts: Date.now(),
    },
  );

  const res = await mgr.retryFailedMessage(chat.id, "mem_legacy_pure_img_fail");
  await res._turnPromise;
  assert.equal(prompts.length, 1);
  assert.equal(countOccurrences(prompts[0], imgPath), 1);
  const taskSection = prompts[0].split("【原任务（来自「我」）】")[1] || "";
  assert.match(taskSection, new RegExp(imgPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(taskSection, /无关的历史文本消息/);
  assert.doesNotMatch(prompts[0].split("=== 来自「我」的新消息 / 指令 ===")[0], new RegExp(imgPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("resolveCheckpointTriggerPrompt never leaks retry/recovery shells when originalTriggerPrompt is empty", async (t) => {
  // Pure unit checks for retry and recovery turns with empty originalTriggerPrompt
  assert.equal(
    resolveCheckpointTriggerPrompt({
      isRetryTurn: true,
      originalTriggerPrompt: "",
      triggerPrompt: "【手动重试 · 从上次执行失败处继续】\n- 上次失败原因：network error",
    }),
    "",
  );
  assert.equal(
    resolveCheckpointTriggerPrompt({
      isRecoveryTurn: true,
      originalTriggerPrompt: "",
      recoveryItem: { triggerPrompt: "不应回退到非空或外壳" },
      triggerPrompt: "【系统断点续传 · 应用重启后自动恢复中断任务】",
    }),
    "",
  );
  assert.equal(
    resolveCheckpointTriggerPrompt({
      isRecoveryTurn: true,
      recoveryItem: { triggerPrompt: "原任务正文" },
      triggerPrompt: "【系统断点续传 · 应用重启后自动恢复中断任务】",
    }),
    "原任务正文",
  );

  // End-to-end: legacy pure-image failed message -> retry -> restart checkpoint -> auto-recovery
  const dir = makeTempDir("wb-legacy-retry-restart-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { imgPath, image } = makeRichAttachments(dir);

  const mgr1 = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ emitConversationId }) => {
      emitConversationId("conv-legacy-retry-mid-1");
      await new Promise(() => {});
    }),
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
  });
  const chat = mgr1.createChat({ title: "旧版纯图重试中断重启", defaultCwd: dir });
  const rawChat = mgr1.getRawChat(chat.id);
  const mod = rawChat.members[0];
  rawChat.timeline.push(
    {
      id: "owner_pure_img_legacy",
      kind: "owner",
      sender: { memberId: "owner", role: "owner", label: "我" },
      text: "",
      attachments: [image],
      ts: Date.now() - 1_000,
    },
    {
      id: "mem_fail_pure_img_legacy",
      kind: "member",
      sender: { memberId: mod.id, role: mod.role, label: mod.label, roleTag: mod.roleTag },
      subtitle: "执行失败",
      text: "network error",
      level: "error",
      ts: Date.now(),
    },
  );

  const retryRes = await mgr1.retryFailedMessage(chat.id, "mem_fail_pure_img_legacy");
  await waitFor(() => mgr1.getRawChat(chat.id).members[0].conversationId === "conv-legacy-retry-mid-1");
  await mgr1.stop();
  await retryRes._turnPromise.catch(() => {});

  const onDisk = JSON.parse(fs.readFileSync(mgr1.getChatFilePath(chat.id), "utf8"));
  assert.equal(onDisk.checkpoint.inFlight[mod.id].triggerPrompt, "");
  assert.equal(onDisk.checkpoint.inFlight[mod.id].attachments?.[0]?.path, imgPath);

  const recoveredPrompts = [];
  const mgr2 = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ prompt, emitConversationId }) => {
      recoveredPrompts.push(prompt);
      emitConversationId("conv-legacy-retry-resumed-2");
      return "重启恢复完成";
    }),
    config: { zombieSweepIntervalMs: 0, recoveryStartupDelayMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr2.stop());
  mgr2.startAutoRecovery({ immediate: true });
  await waitFor(() => recoveredPrompts.length === 1 && mgr2.getChat(chat.id).recovery === null);

  assert.doesNotMatch(recoveredPrompts[0], /【手动重试/);
  assert.match(recoveredPrompts[0], /【系统断点续传/);
  assert.equal(countOccurrences(recoveredPrompts[0], imgPath), 1);
});

test("appendMissingAttachmentBlocks uses boundary-aware matching to prevent substring collisions", () => {
  const targetImg = { id: "img_t", kind: "image", name: "shot.png", path: "/tmp/shot.png" };
  const targetRef = { id: "ref_t", kind: "chat_ref", chatId: "chat_1", title: "目标对话一" };
  const refTen = { id: "ref_10", kind: "chat_ref", chatId: "chat_10", title: "无关对话十" };
  const targetEl = {
    id: "el_t",
    kind: "element",
    selector: "button",
    pageUrl: "https://example.local/app",
    userNote: "点击报错无响应",
  };
  const chatMap = {
    chat_1: { id: "chat_1", title: "目标对话一", timeline: [{ id: "m1", kind: "owner", sender: { label: "我" }, text: "GOAL_ONE", ts: 1760000000000 }] },
    chat_10: { id: "chat_10", title: "无关对话十", timeline: [{ id: "m10", kind: "owner", sender: { label: "我" }, text: "OTHER_TEN", ts: 1760000000000 }] },
  };
  const refOpts = { formatAttachmentsForPrompt, formatChatRefsForPrompt, getChat: (id) => chatMap[id] || null };

  // 1. Path suffix collision: /tmp/shot.png.bak must NOT suppress /tmp/shot.png
  const imgResult = appendMissingAttachmentBlocks("之前看过 /tmp/shot.png.bak", null, [targetImg], refOpts);
  assert.match(imgResult, /→ \/tmp\/shot\.png(?:\n|$)/);
  assert.equal(countOccurrences(imgResult, "[附带附件"), 1);
  // Already present as bounded path token -> no duplicate
  const imgDedup = appendMissingAttachmentBlocks(imgResult, null, [targetImg], refOpts);
  assert.equal(imgDedup, imgResult);

  // 2. chatId prefix collision: chat_10 inside header block must NOT suppress chat_1
  const tenBlock = formatChatRefsForPrompt([refTen], { getChat: (id) => chatMap[id] || null });
  const refResult = appendMissingAttachmentBlocks(tenBlock, null, [targetRef], refOpts);
  assert.match(refResult, /GOAL_ONE/);
  assert.equal(refResult.includes("OTHER_TEN"), true);
  // Re-running must not duplicate chat_1
  assert.equal(appendMissingAttachmentBlocks(refResult, null, [targetRef], refOpts), refResult);
  // Prose mentioning chat_1 without the chat_ref header must still append the block
  const refProse = appendMissingAttachmentBlocks("请参考 chat_1 继续", null, [targetRef], refOpts);
  assert.match(refProse, /\[跨对话引用上下文/);
  assert.match(refProse, /GOAL_ONE/);

  // 3. No-screenshot element selector collision: prose containing "button" must NOT suppress selector="button" block
  const elFromProse = appendMissingAttachmentBlocks("修复页面上的 button 样式问题", null, [targetEl], refOpts);
  assert.match(elFromProse, /\[页面元素引用/);
  assert.match(elFromProse, /https:\/\/example\.local\/app/);
  assert.match(elFromProse, /点击报错无响应/);
  // Header present with different selector/url ("button.primary" + "/app/settings") must still append targetEl
  const otherElBlock = formatAttachmentsForPrompt([
    { id: "el_other", kind: "element", selector: "button.primary", pageUrl: "https://example.local/app/settings", userNote: "别的" },
  ]);
  const elCollision = appendMissingAttachmentBlocks(otherElBlock, null, [targetEl], refOpts);
  assert.match(elCollision, /CSS Selector：`button`/);
  assert.match(elCollision, /点击报错无响应/);
  // Re-running on formatted output must not duplicate targetEl
  assert.equal(appendMissingAttachmentBlocks(elCollision, null, [targetEl], refOpts), elCollision);
});
