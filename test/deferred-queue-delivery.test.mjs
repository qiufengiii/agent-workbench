import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import { CollabChatManager } from "../src/collab-chat-manager.mjs";
import { DeliveryJournal } from "../src/runtime/delivery-journal.mjs";
import { CORE_CSS_FILES, CORE_JS_FILES } from "../src/transport/ui-asset-bundler.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

function makeTempDir(prefix = "deferred-queue-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

function createControllableFactory(onTurn) {
  let seq = 0;
  return ({ role, memberId }) => {
    let alive = true;
    let currentReject = null;
    const convId = `conv_${memberId}_${++seq}`;
    return {
      get alive() {
        return alive;
      },
      conversationId: convId,
      sendTurn(prompt) {
        return new Promise((resolve, reject) => {
          currentReject = reject;
          Promise.resolve(
            onTurn({
              role,
              memberId,
              prompt,
              conversationId: convId,
              resolve: (val) => {
                currentReject = null;
                resolve(
                  typeof val === "string"
                    ? { conversation_id: convId, response: val, workLog: [] }
                    : { conversation_id: convId, workLog: [], ...val },
                );
              },
              reject: (err) => {
                currentReject = null;
                reject(err);
              },
            }),
          ).catch((err) => {
            currentReject = null;
            reject(err);
          });
        });
      },
      async abortTurn(reason) {
        alive = false;
        const rej = currentReject;
        currentReject = null;
        if (rej) {
          const err = new Error(reason || "aborted");
          err.aborted = true;
          err.code = "TURN_ABORTED";
          rej(err);
        }
      },
      close() {
        alive = false;
        const rej = currentReject;
        currentReject = null;
        if (rej) {
          const err = new Error("session closed");
          err.aborted = true;
          err.code = "TURN_ABORTED";
          rej(err);
        }
      },
      async closeAndWait() {
        this.close();
      },
    };
  };
}

test("busy queue and steer messages defer timeline append until dequeue, expose SSE pendingJobs, and preserve ordering", async () => {
  const dir = makeTempDir("defer-queue-order-");
  const turns = [];
  const metaDeltas = [];

  const deliveryJournal = new DeliveryJournal({ dataDir: dir, logger: { log() {}, warn() {}, error() {} } });
  const mgr = new CollabChatManager({
    rootDir: dir,
    deliveryJournal,
    sessionFactory: createControllableFactory(({ memberId, prompt, resolve, reject }) => {
      turns.push({ memberId, prompt, resolve, reject });
    }),
    logger: { log() {}, warn() {}, error() {} },
  });
  mgr.onEvent((evt) => {
    if (evt?.type === "chat_meta_delta") metaDeltas.push(evt);
  });

  try {
    const chat = mgr.createChat({ title: "延迟落时间线测试", initialRoles: ["dev"] });
    const mod = chat.members.find((m) => m.role === "moderator");

    // 1. Idle send commits immediately to timeline (zero regression)
    const p1 = mgr.sendOwnerMessage(chat.id, "TURN_1_IDLE", { delivery: "queue", interrupt: false });
    await waitFor(() => turns.length === 1);
    const snap1 = mgr.getChat(chat.id);
    assert.ok(snap1.timeline.some((e) => e.kind === "owner" && e.text === "TURN_1_IDLE"));

    // 2. Busy send in queue mode MUST NOT write timeline prematurely
    const reqId = "req-defer-q2";
    const p2 = mgr.sendOwnerMessage(chat.id, "TURN_2_QUEUED", {
      delivery: "queue",
      interrupt: false,
      requestId: reqId,
    });
    const snap2 = mgr.getChat(chat.id);
    assert.equal(
      snap2.timeline.some((e) => e.kind === "owner" && e.text === "TURN_2_QUEUED"),
      false,
      "queued owner message must not appear in timeline while target is busy",
    );
    const modPending2 = snap2.members.find((m) => m.id === mod.id).runtime.pendingJobs;
    assert.equal(modPending2.length, 1);
    assert.equal(modPending2[0].delivery, "queue");
    assert.equal(modPending2[0].pendingOwnerMessage, true);
    assert.equal(modPending2[0].snippet, "TURN_2_QUEUED");
    assert.ok(
      metaDeltas.some((ev) =>
        ev.chatId === chat.id &&
        ev.patch?.members?.some((m) => m.id === mod.id && m.runtime?.pendingJobs?.some((j) => j.snippet === "TURN_2_QUEUED" && j.delivery === "queue")),
      ),
      "SSE chat_meta_delta should immediately expose pendingJobs",
    );

    // Duplicate requestId while deferred & queued must be deduplicated via deliveryJournal
    const dupRes = await mgr.sendOwnerMessage(chat.id, "TURN_2_QUEUED", {
      delivery: "queue",
      interrupt: false,
      requestId: reqId,
    });
    assert.equal(dupRes.duplicate, true);
    assert.equal(mgr.getChat(chat.id).members.find((m) => m.id === mod.id).runtime.pendingCount, 1);

    // 3. Finish TURN_1 -> reply lands BEFORE TURN_2_QUEUED owner message
    turns[0].resolve("REPLY_1_DONE");
    await waitFor(() => turns.length === 2);
    assert.match(turns[1].prompt, /TURN_2_QUEUED/);
    // contextDelta must exclude the newly committed owner entry (no duplicate injection)
    const ownerOccurrencesInPrompt2 = (turns[1].prompt.match(/TURN_2_QUEUED/g) || []).length;
    assert.equal(ownerOccurrencesInPrompt2, 1, "committed owner message should not be duplicated in snapshot + new message");

    const snap3 = mgr.getChat(chat.id);
    const reply1Idx = snap3.timeline.findIndex((e) => e.kind === "member" && String(e.text || "").includes("REPLY_1_DONE"));
    const owner2Idx = snap3.timeline.findIndex((e) => e.kind === "owner" && e.text === "TURN_2_QUEUED");
    assert.ok(reply1Idx >= 0 && owner2Idx > reply1Idx, `expected TURN_2_QUEUED (${owner2Idx}) after REPLY_1_DONE (${reply1Idx})`);
    assert.equal(snap3.members.find((m) => m.id === mod.id).runtime.pendingCount, 0);

    // 4. Busy send in steer mode MUST NOT write timeline before TURN_2 unwinds/aborts, and jumps ahead of queued Q3
    const p3 = mgr.sendOwnerMessage(chat.id, "TURN_3_WAIT_QUEUE", { delivery: "queue", interrupt: false });
    const pSteer = mgr.sendOwnerMessage(chat.id, "TURN_4_STEER_NOW", { delivery: "steer", interrupt: true });

    // Synchronously right after calling steer send, TURN_4 must be exposed in pendingJobs at index 0 with delivery="steer"
    const steerDeltaSeen = metaDeltas.some((ev) =>
      ev.chatId === chat.id &&
      ev.patch?.members?.some(
        (m) => m.id === mod.id && m.runtime?.pendingJobs?.[0]?.delivery === "steer" && m.runtime?.pendingJobs?.[0]?.pendingOwnerMessage === true,
      ),
    );
    assert.equal(steerDeltaSeen, true, "steer job must emit chat_meta_delta with delivery=steer and pendingOwnerMessage=true");

    await waitFor(() => turns.length === 3);
    assert.match(turns[2].prompt, /TURN_4_STEER_NOW/, "steer message must execute before queued TURN_3_WAIT_QUEUE");
    const snap4 = mgr.getChat(chat.id);
    const owner4Idx = snap4.timeline.findIndex((e) => e.kind === "owner" && e.text === "TURN_4_STEER_NOW");
    const prevSteerBoundaryIdx = snap4.timeline.findIndex((e) => e.kind === "system" && /打断|中止|Steer|纠偏/i.test(String(e.text || "")));
    assert.ok(owner4Idx >= 0, "steer owner entry must be committed when dequeued");
    if (prevSteerBoundaryIdx >= 0) {
      assert.ok(owner4Idx > prevSteerBoundaryIdx, `expected TURN_4_STEER_NOW (${owner4Idx}) after abort/interrupt message (${prevSteerBoundaryIdx})`);
    }
    assert.equal(
      snap4.timeline.some((e) => e.kind === "owner" && e.text === "TURN_3_WAIT_QUEUE"),
      false,
      "TURN_3_WAIT_QUEUE must still remain deferred while steer turn runs",
    );

    turns[2].resolve("REPLY_4_STEER_DONE");
    await waitFor(() => turns.length === 4);
    assert.match(turns[3].prompt, /TURN_3_WAIT_QUEUE/);
    turns[3].resolve("REPLY_3_DONE");
    await Promise.allSettled([p1, p2, p3, pSteer]);

    const finalSnap = mgr.getChat(chat.id);
    const idxReply4 = finalSnap.timeline.findIndex((e) => e.kind === "member" && String(e.text || "").includes("REPLY_4_STEER_DONE"));
    const idxOwner3 = finalSnap.timeline.findIndex((e) => e.kind === "owner" && e.text === "TURN_3_WAIT_QUEUE");
    assert.ok(idxReply4 >= 0 && idxOwner3 > idxReply4);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("removeQueuedJob on deferred owner message leaves no timeline bubble/noise and returns full removedText; multi-target commits once", async () => {
  const dir = makeTempDir("defer-queue-cancel-");
  const turns = [];
  const metaDeltas = [];

  const deliveryJournal = new DeliveryJournal({ dataDir: dir, logger: { log() {}, warn() {}, error() {} } });
  const mgr = new CollabChatManager({
    rootDir: dir,
    deliveryJournal,
    sessionFactory: createControllableFactory(({ memberId, prompt, resolve, reject }) => {
      turns.push({ memberId, prompt, resolve, reject });
    }),
    logger: { log() {}, warn() {}, error() {} },
  });
  mgr.onEvent((evt) => {
    if (evt?.type === "chat_meta_delta") metaDeltas.push(evt);
  });

  try {
    const chat = mgr.createChat({ title: "取消与多目标幂等", initialRoles: ["dev", "qa"] });
    const dev = chat.members.find((m) => m.role === "dev");
    const qa = chat.members.find((m) => m.role === "qa");
    const rawChat = mgr.getRawChat(chat.id);
    rawChat.activeDispatch = { id: "batch_meta_1", status: "running", tasks: [] };

    // Start busy turns on both dev and qa
    const pDev0 = mgr.sendOwnerMessage(chat.id, `@${dev.label} DEV_HOLD`, { interrupt: false });
    const pQa0 = mgr.sendOwnerMessage(chat.id, `@${qa.label} QA_HOLD`, { interrupt: false });
    await waitFor(() => turns.length === 2);

    // 1. Long deferred owner message (> 300 chars) canceled before execution
    const fullLongText = `@${dev.label} ${"完整需求文本_".repeat(60)}END_MARKER`;
    assert.ok(fullLongText.length > 400);
    const pCancel = mgr.sendOwnerMessage(chat.id, fullLongText, { delivery: "queue", interrupt: false });
    const timelineLenBefore = mgr.getChat(chat.id).timeline.length;
    const devPending = mgr.getChat(chat.id).members.find((m) => m.id === dev.id).runtime.pendingJobs;
    assert.equal(devPending.length, 1);

    const rmRes = mgr.removeQueuedJob(chat.id, dev.id, { jobId: devPending[0].id });
    assert.equal(rmRes.removed, true);
    assert.equal(rmRes.removedText, fullLongText, "removedText must return complete untruncated original text");
    assert.equal(rmRes.chat.timeline.length, timelineLenBefore, "canceling deferred owner message must not write owner bubble or noisy system tip");
    assert.equal(rmRes.pendingCount, 0);
    assert.ok(
      metaDeltas.some((ev) => ev.chatId === chat.id && ev.patch?.activeDispatch?.id === "batch_meta_1"),
      "_emitChatBusyMetaDelta must forward activeDispatch in chat_meta_delta patch",
    );
    await pCancel;

    // 2. Multi-target busy send commits owner entry EXACTLY ONCE
    const multiText = `@${dev.label} @${qa.label} MULTI_TARGET_SYNC`;
    const pMulti = mgr.sendOwnerMessage(chat.id, multiText, { delivery: "queue", interrupt: false });
    const afterMulti = mgr.getChat(chat.id);
    assert.equal(afterMulti.timeline.some((e) => e.kind === "owner" && e.text === multiText), false);
    assert.equal(afterMulti.members.find((m) => m.id === dev.id).runtime.pendingCount, 1, "dev must have queued multi-target message");
    assert.equal(afterMulti.members.find((m) => m.id === qa.id).runtime.pendingCount, 1, "qa must have queued multi-target message");

    const devHoldTurn = turns.find((t) => t.memberId === dev.id && /DEV_HOLD/.test(t.prompt));
    const qaHoldTurn = turns.find((t) => t.memberId === qa.id && /QA_HOLD/.test(t.prompt));
    assert.ok(devHoldTurn && qaHoldTurn);

    devHoldTurn.resolve("DEV_HOLD_DONE");
    await waitFor(() => turns.length === 3);
    assert.equal(mgr.getChat(chat.id).timeline.filter((e) => e.kind === "owner" && e.text === multiText).length, 1);

    qaHoldTurn.resolve("QA_HOLD_DONE");
    await waitFor(() => turns.length === 4);
    assert.equal(
      mgr.getChat(chat.id).timeline.filter((e) => e.kind === "owner" && e.text === multiText).length,
      1,
      "second dequeued target must reuse committed owner entry instead of duplicating it",
    );

    turns[2].resolve("DEV_MULTI_DONE");
    turns[3].resolve("QA_MULTI_DONE");
    await Promise.allSettled([pDev0, pQa0, pMulti]);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("checkpoint serialization and recovery preserve deferredOwnerEntry and delivery without duplicate timeline commits", async () => {
  const dir = makeTempDir("defer-queue-ckpt-");
  const turns1 = [];
  const mgr1 = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableFactory(({ memberId, prompt, resolve, reject }) => {
      turns1.push({ memberId, prompt, resolve, reject });
    }),
    logger: { log() {}, warn() {}, error() {} },
  });

  let chatId = "";
  let devId = "";
  let savedDeferredText = "";

  try {
    const chat = mgr1.createChat({ title: "断点恢复延迟消息", initialRoles: ["dev"] });
    chatId = chat.id;
    const dev = chat.members.find((m) => m.role === "dev");
    devId = dev.id;

    const pActive = mgr1.sendOwnerMessage(chat.id, `@${dev.label} ACTIVE_BEFORE_RESTART`, { interrupt: false });
    await waitFor(() => turns1.length === 1);

    savedDeferredText = `@${dev.label} AFTER_RESTART_DEFERRED`;
    const pQueued = mgr1.sendOwnerMessage(chat.id, savedDeferredText, { delivery: "steer", interrupt: false });

    const cpJob = mgr1.getRawChat(chat.id).checkpoint?.queues?.[dev.id]?.[0];
    assert.ok(cpJob?.deferredOwnerEntry?.commitKey, "checkpoint queue item must serialize deferredOwnerEntry");
    assert.equal(cpJob.deferredOwnerEntry.entryDraft.text, savedDeferredText);
    assert.equal(cpJob.delivery, "steer");

    await mgr1.stop();
    await Promise.allSettled([pActive, pQueued]);

    // Simulate pending checkpoint left on disk after restart
    const chatFile = path.join(dir, "state", "chats", `${chatId}.json`);
    const onDisk = JSON.parse(fs.readFileSync(chatFile, "utf8"));
    onDisk.checkpoint.status = "pending";
    onDisk.checkpoint.inFlight[devId].interruptedAt = Date.now() - 500;
    fs.writeFileSync(chatFile, JSON.stringify(onDisk, null, 2));

    const turns2 = [];
    const mgr2 = new CollabChatManager({
      rootDir: dir,
      sessionFactory: createControllableFactory(({ memberId, prompt, resolve, reject }) => {
        turns2.push({ memberId, prompt, resolve, reject });
      }),
      logger: { log() {}, warn() {}, error() {} },
    });

    try {
      const resumed = await mgr2.resumeChatRecovery(chatId, { manual: true });
      assert.equal(resumed.ok, true);
      await waitFor(() => turns2.length === 1);

      // Deferred message still queued behind recovered inFlight turn
      const midSnap = mgr2.getChat(chatId);
      const midPending = midSnap.members.find((m) => m.id === devId).runtime.pendingJobs;
      assert.equal(midPending.length, 1);
      assert.equal(midPending[0].delivery, "steer");
      assert.equal(midPending[0].pendingOwnerMessage, true);
      assert.equal(
        midSnap.timeline.some((e) => e.kind === "owner" && e.text === savedDeferredText),
        false,
      );

      turns2[0].resolve("RECOVERED_INFLIGHT_DONE");
      await waitFor(() => turns2.length === 2);
      assert.match(turns2[1].prompt, /AFTER_RESTART_DEFERRED/);
      const finalSnap = mgr2.getChat(chatId);
      assert.equal(
        finalSnap.timeline.filter((e) => e.kind === "owner" && e.text === savedDeferredText).length,
        1,
      );
      turns2[1].resolve("DEFERRED_AFTER_RESTART_DONE");
      await Promise.allSettled(resumed._promises || []);
    } finally {
      await mgr2.stop();
    }
  } finally {
    await mgr1.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("frontend removes sendDeliveryModal, registers tray assets, obeys Calm Monochrome CSS, and wires tray actions cleanly", async () => {
  const indexHtml = fs.readFileSync(path.join(ROOT, "src/ui/index.html"), "utf8");
  const appJs = fs.readFileSync(path.join(ROOT, "src/ui/app.js"), "utf8");
  const workbenchJs = fs.readFileSync(path.join(ROOT, "src/ui/workbench.js"), "utf8");
  const adminServer = fs.readFileSync(path.join(ROOT, "src/admin-server.mjs"), "utf8");
  const trayCss = fs.readFileSync(path.join(ROOT, "src/ui/modules/queued-messages-tray.css"), "utf8");
  const trayJs = fs.readFileSync(path.join(ROOT, "src/ui/modules/queued-messages-tray.js"), "utf8");

  // 1. sendDeliveryModal removed; manualInterruptModal preserved
  assert.doesNotMatch(indexHtml, /id="sendDeliveryModal"/);
  assert.doesNotMatch(indexHtml, /btnConfirmInterruptSend|btnConfirmQueueSend/);
  assert.match(indexHtml, /id="manualInterruptModal"/);
  assert.doesNotMatch(appJs, /openSendDeliveryModal|pendingSendDelivery|btnConfirmInterruptSend|btnConfirmQueueSend/);
  assert.doesNotMatch(workbenchJs, /openSendDeliveryModal/);

  // 2. Asset registration across index.html, admin-server.mjs, ui-asset-bundler.mjs
  assert.match(indexHtml, /href="\/modules\/queued-messages-tray\.css"/);
  const trayScriptPos = indexHtml.indexOf('src="/modules/queued-messages-tray.js"');
  const wbScriptPos = indexHtml.indexOf('src="/workbench.js"');
  const appScriptPos = indexHtml.indexOf('src="/app.js"');
  assert.ok(trayScriptPos > 0 && trayScriptPos < wbScriptPos && wbScriptPos < appScriptPos);
  assert.match(adminServer, /modules\/queued-messages-tray\.css/);
  assert.match(adminServer, /modules\/queued-messages-tray\.js/);
  assert.ok(CORE_CSS_FILES.includes("modules/queued-messages-tray.css"));
  assert.ok(CORE_JS_FILES.includes("modules/queued-messages-tray.js"));

  // 3. Calm Monochrome CSS & dual-theme checks
  assert.match(trayCss, /html\.dark \.composer-queue-tray/);
  assert.match(trayCss, /\.composer-queue-tray:not\(\.hidden\):not\(:empty\) ~ \.composer-box/);
  assert.match(trayCss, /\.composer-attached-bar:not\(\.hidden\):not\(:empty\) ~ \.gc-reply-bar/);
  assert.doesNotMatch(trayCss, /border-left:\s*[2-9]px\s+solid/i);
  assert.doesNotMatch(trayCss, /border:[^;]*dashed/i);
  assert.doesNotMatch(trayCss, /animation:|@keyframes|pulse|spin/i);

  // 4. Mount points & delivSig caching present
  assert.match(appJs, /data-composer-queue-tray/);
  assert.match(appJs, /delivSlot\.dataset\.delivSig/);
  assert.match(workbenchJs, /data-wb-role-queue-tray/);
  assert.match(workbenchJs, /function syncRoleQueueTray\(/);
  assert.match(workbenchJs, /syncRoleQueueTray\(chat, cs, stageEl, selectedMember\)/);
  assert.match(workbenchJs, /syncRoleQueueTray\(latestChat, cs, bodyEl, null\)/);
  assert.match(appJs, /async function performMemberQueueAction\([^)]*silentToast = false/);
  assert.match(appJs, /if \(!silentToast\)/);
  assert.match(workbenchJs, /data-cp-deliv-slot/);
  assert.match(workbenchJs, /delivery:\s*resolvedDelivery/);

  // 5. Behavioral VM check for queued-messages-tray.js
  const actionsCalled = [];
  const editedTexts = [];
  const classSet = (init = "") => {
    const s = new Set(init.split(/\s+/).filter(Boolean));
    return {
      add: (c) => s.add(c),
      remove: (c) => s.delete(c),
      contains: (c) => s.has(c),
      toggle: (c, f) => (f === undefined ? (s.has(c) ? (s.delete(c), false) : (s.add(c), true)) : f ? (s.add(c), true) : (s.delete(c), false)),
    };
  };
  const trayEl = {
    dataset: {},
    innerHTML: "",
    classList: classSet("composer-queue-tray hidden"),
    _listeners: new Map(),
    addEventListener(type, fn) { this._listeners.set(type, fn); },
    async click(btnEl) {
      await this._listeners.get("click")?.({
        target: btnEl,
        preventDefault() {},
        stopPropagation() {},
      });
    },
  };
  const container = {
    querySelector: (sel) => (sel === "[data-composer-queue-tray]" ? trayEl : null),
  };

  const delivSlots = [
    { dataset: {}, classList: classSet("cp-deliv-slot"), innerHTML: "" },
    { dataset: {}, classList: classSet("cp-deliv-slot"), innerHTML: "" },
  ];

  const sandbox = {
    window: {
      WorkbenchComposerPro: {
        getDeliveryMode: () => "steer",
        renderBusyDeliveryPillHtml: ({ deliveryMode }) => `<button data-cp-delivery-toggle="${deliveryMode === "steer" ? "queue" : "steer"}">${deliveryMode === "steer" ? "纠偏" : "排队"}</button>`,
      },
    },
    globalThis: null,
    document: { querySelectorAll: (sel) => (sel === "[data-cp-deliv-slot]" ? delivSlots : []) },
    console,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(trayJs, sandbox);
  const tray = sandbox.window.WorkbenchQueuedMessagesTray;

  const chat = {
    id: "chat_ui_1",
    members: [
      {
        id: "mod_1",
        role: "moderator",
        label: "主管理",
        engine: "agy",
        runtime: {
          busy: true,
          pendingCount: 2,
          pendingJobs: [
            { id: "j1", index: 0, fromLabel: "我", snippet: "先做A", delivery: "steer", pendingOwnerMessage: true },
            { id: "j2", index: 1, fromLabel: "我", snippet: "再做B", delivery: "queue", pendingOwnerMessage: true },
          ],
        },
      },
      {
        id: "dev_1",
        role: "dev",
        label: "研发",
        engine: "agy",
        runtime: {
          busy: true,
          pendingCount: 2,
          pendingJobs: [
            { id: "j3", index: 0, fromLabel: "主管理", snippet: "内部自动交接", isAutoHandoff: true, delivery: "queue" },
            { id: "j4", index: 1, fromLabel: "我", snippet: "主人直发子角色", isAutoHandoff: false, delivery: "queue", pendingOwnerMessage: true },
          ],
        },
      },
    ],
  };

  const toasts = [];
  tray.syncMainTray(container, chat, {
    performQueueAction: async (cid, mid, payload) => {
      actionsCalled.push({ cid, mid, payload });
      if (payload.action === "remove" && payload.jobId === "j4") {
        return { removed: true, removedText: "完整未截断的子角色消息" };
      }
      return { ok: true };
    },
    showToast: (msg) => toasts.push(msg),
    onEditText: (text) => editedTexts.push(text),
  });

  assert.equal(trayEl.classList.contains("hidden"), false);
  assert.match(trayEl.innerHTML, /排队中 \(3\) · 即将切入/);
  assert.match(trayEl.innerHTML, /先做A/);
  assert.match(trayEl.innerHTML, /再做B/);
  assert.match(trayEl.innerHTML, /@研发/);
  assert.match(trayEl.innerHTML, /主人直发子角色/);
  assert.doesNotMatch(trayEl.innerHTML, /内部自动交接/, "main tray must exclude sub-role auto-handoff jobs");
  assert.match(trayEl.innerHTML, /清空全部/);
  assert.match(trayEl.innerHTML, /打断/);

  // Clicking edit on sub-role owner message passes silentToast: true, restores full removedText with @研发 prefix, and toasts edit message
  const editRow = {
    getAttribute: (k) => ({ "data-cqt-member-id": "dev_1", "data-cqt-job-id": "j4", "data-cqt-job-index": "1" }[k] || null),
  };
  await trayEl.click({
    disabled: false,
    getAttribute: (k) => (k === "data-cqt-action" ? "edit" : null),
    closest: (sel) => (sel === "[data-cqt-action]" ? { disabled: false, getAttribute: (k) => (k === "data-cqt-action" ? "edit" : null), closest: () => editRow } : editRow),
  });
  assert.deepEqual(JSON.parse(JSON.stringify(actionsCalled[0])), { cid: "chat_ui_1", mid: "dev_1", payload: { action: "remove", jobId: "j4", index: 1, label: "研发", silentToast: true } });
  assert.deepEqual(editedTexts, ["@研发 完整未截断的子角色消息"]);
  assert.deepEqual(toasts, ["已移回输入框编辑"]);

  // syncRoleTray switches queue rows immediately when targetMember changes
  const roleTrayEl = {
    dataset: {},
    innerHTML: "",
    classList: classSet("composer-queue-tray wb-role-queue-tray hidden"),
    addEventListener() {},
  };
  const stageEl = { querySelector: (sel) => (sel === "[data-wb-role-queue-tray]" ? roleTrayEl : null) };
  tray.syncRoleTray(stageEl, chat, { targetMember: chat.members[1] });
  assert.match(roleTrayEl.innerHTML, /内部自动交接/);
  tray.syncRoleTray(stageEl, chat, { targetMember: { id: "qa_1", role: "qa", label: "测试", engine: "agy", runtime: { busy: false, pendingCount: 0, pendingJobs: [] } } });
  assert.equal(roleTrayEl.classList.contains("hidden"), true);
  assert.equal(roleTrayEl.innerHTML, "");

  // clear_all must clear mod_1 wholly (shown==total) and remove only j4 on dev_1 (shown < total)
  await trayEl.click({
    disabled: false,
    getAttribute: (k) => (k === "data-cqt-action" ? "clear_all" : null),
    closest: () => ({ disabled: false, getAttribute: (k) => (k === "data-cqt-action" ? "clear_all" : null) }),
  });
  assert.deepEqual(JSON.parse(JSON.stringify(actionsCalled.slice(1))), [
    { cid: "chat_ui_1", mid: "mod_1", payload: { action: "clear", label: "主管理" } },
    { cid: "chat_ui_1", mid: "dev_1", payload: { action: "remove", jobId: "j4", index: 1, label: "研发" } },
  ]);

  // syncDeliverySlots updates all visible slots
  tray.syncDeliverySlots("steer");
  assert.match(delivSlots[0].innerHTML, /纠偏/);
  assert.match(delivSlots[1].innerHTML, /纠偏/);
  assert.equal(delivSlots[0].dataset.delivSig, "1:steer");
  assert.equal(delivSlots[1].dataset.delivSig, "1:steer");
});

test("QA regressions: idle steer downgrade, >12 bulk clear, mixed sub-role steer header, attachment/context edit restore, and CSS/role-tag polish", async () => {
  const dir = makeTempDir("defer-queue-qa5-");
  const turns = [];
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableFactory(({ memberId, prompt, resolve, reject }) => {
      turns.push({ memberId, prompt, resolve, reject });
    }),
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    const chat = mgr.createChat({ title: "QA 5项回归", initialRoles: ["dev", "qa"] });
    const dev = chat.members.find((m) => m.role === "dev");
    const qa = chat.members.find((m) => m.role === "qa");

    // 1. Idle target with sticky steer -> downgraded to queue (no steer header, no delivery:"steer")
    const pIdle = mgr.sendOwnerMessage(chat.id, `@${qa.label} IDLE_CHECK`, {
      delivery: "steer",
      interrupt: true,
    });
    await waitFor(() => turns.length === 1);
    const idleOwner = mgr.getChat(chat.id).timeline.find((e) => e.kind === "owner" && e.text.includes("IDLE_CHECK"));
    assert.equal(idleOwner.delivery, undefined, "idle owner entry must not be marked steer");
    assert.doesNotMatch(turns[0].prompt, /优先纠偏消息（Steer）/, "idle turn prompt must not inject steer header");
    turns[0].resolve("QA_IDLE_DONE");
    const idleRes = await pIdle;
    assert.equal(idleRes.delivery, "queue");

    // Mixed [busy dev, idle qa] with steer -> dev gets steer header, qa does NOT
    const pDevBusy = mgr.sendOwnerMessage(chat.id, `@${dev.label} DEV_HOLD`, { delivery: "queue", interrupt: false });
    await waitFor(() => turns.length === 2);
    const pMix = mgr.sendOwnerMessage(chat.id, `@${dev.label} @${qa.label} MIX_TARGET`, { delivery: "steer", interrupt: true });
    await waitFor(() => turns.length === 4);
    const qaMix = turns.find((t) => t.memberId === qa.id && /MIX_TARGET/.test(t.prompt));
    const devMix = turns.find((t) => t.memberId === dev.id && /MIX_TARGET/.test(t.prompt));
    assert.ok(qaMix && devMix);
    assert.doesNotMatch(qaMix.prompt, /\[优先纠偏消息（Steer）—/);
    assert.match(devMix.prompt, /\[优先纠偏消息（Steer）—/);
    qaMix.resolve("QA_MIX_DONE");
    devMix.resolve("DEV_MIX_DONE");
    await Promise.allSettled([pDevBusy, pMix]);

    // 4. Pure attachment + composerContexts deferred message preserves empty text and returns attachments + raw contexts on edit
    const pDevHold2 = mgr.sendOwnerMessage(chat.id, `@${dev.label} DEV_HOLD_2`, { delivery: "queue", interrupt: false });
    await waitFor(() => turns.length === 5);
    const rawContexts = [{ id: "ctx:#diff", kind: "diff", label: "#diff", content: "diff --git a/x b/x", estimatedTokens: 12 }];
    const rawAttachments = [{ id: "att_1", kind: "file", name: "spec.txt", path: path.join(dir, "spec.txt"), size: 10 }];
    const pAtt = mgr.sendOwnerMessage(chat.id, "", {
      delivery: "queue",
      interrupt: false,
      mentions: [{ memberId: dev.id, role: dev.role, label: dev.label }],
      attachments: rawAttachments,
      composerContexts: rawContexts,
    });
    const devPending = mgr.getChat(chat.id).members.find((m) => m.id === dev.id).runtime.pendingJobs;
    assert.equal(devPending.length, 1);
    const rmAtt = mgr.removeQueuedJob(chat.id, dev.id, { jobId: devPending[0].id });
    assert.equal(rmAtt.removedText, "", "attachment-only draft must not fall back to generated prompt text");
    assert.equal(rmAtt.removedAttachments.length, 1);
    assert.equal(rmAtt.removedAttachments[0].id, "att_1");
    assert.equal(rmAtt.removedComposerContexts.length, 1);
    assert.equal(rmAtt.removedComposerContexts[0].content, "diff --git a/x b/x");
    turns[4].resolve("DEV_HOLD_2_DONE");
    await Promise.allSettled([pDevHold2, pAtt]);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Frontend static & VM checks for items 1, 2, 3, 4, 5
  const appJs = fs.readFileSync(path.join(ROOT, "src/ui/app.js"), "utf8");
  const workbenchJs = fs.readFileSync(path.join(ROOT, "src/ui/workbench.js"), "utf8");
  const trayCss = fs.readFileSync(path.join(ROOT, "src/ui/modules/queued-messages-tray.css"), "utf8");
  const trayJs = fs.readFileSync(path.join(ROOT, "src/ui/modules/queued-messages-tray.js"), "utf8");

  assert.match(appJs, /hasBusyOrQueuedTarget/);
  assert.match(appJs, /removedAttachments/);
  assert.match(appJs, /removedComposerContexts/);
  assert.match(workbenchJs, /isTargetBusyOrQueued/);
  assert.doesNotMatch(trayCss, /opacity:\s*0\.65/);
  assert.match(trayCss, /\.cqt-actions[\s\S]*?opacity:\s*1;/);
  assert.match(trayCss, /\.cqt-title[\s\S]*?color:\s*var\(--text-secondary\);/);
  assert.match(trayCss, /\.cqt-clear[\s\S]*?color:\s*var\(--text-secondary\);/);
  assert.match(trayCss, /\.cqt-tag[\s\S]*?color:\s*var\(--text-secondary\);/);
  assert.match(trayCss, /\.composer-queue-tray\s*\{\s*border-radius:\s*22px 22px 0 0;/);

  const classSet = (init = "") => {
    const s = new Set(init.split(/\s+/).filter(Boolean));
    return {
      add: (c) => s.add(c),
      remove: (c) => s.delete(c),
      contains: (c) => s.has(c),
      toggle: (c, f) => (f === undefined ? (s.has(c) ? (s.delete(c), false) : (s.add(c), true)) : f ? (s.add(c), true) : (s.delete(c), false)),
    };
  };
  const makeTrayEl = (cls = "composer-queue-tray hidden") => ({
    dataset: {},
    innerHTML: "",
    classList: classSet(cls),
    _listeners: new Map(),
    addEventListener(type, fn) { this._listeners.set(type, fn); },
    async click(btnEl) {
      await this._listeners.get("click")?.({ target: btnEl, preventDefault() {}, stopPropagation() {} });
    },
  });
  const sandbox = { window: {}, globalThis: null, console };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(trayJs, sandbox);
  const tray = sandbox.window.WorkbenchQueuedMessagesTray;

  // Item 2 & 3: moderator with 14 pending (>12 cap) + sub-role with index 0 steer + autoHandoff filtered
  const mainTrayEl = makeTrayEl();
  const mainContainer = { querySelector: (sel) => (sel === "[data-composer-queue-tray]" ? mainTrayEl : null) };
  const overflowChat = {
    id: "chat_overflow",
    members: [
      {
        id: "mod_1",
        role: "moderator",
        label: "主管理",
        engine: "agy",
        runtime: {
          busy: true,
          pendingCount: 14,
          pendingJobs: Array.from({ length: 12 }, (_, i) => ({
            id: `m_${i}`,
            index: i,
            fromLabel: "我",
            snippet: `MOD_Q_${i}`,
            delivery: "queue",
            pendingOwnerMessage: true,
          })),
        },
      },
      {
        id: "dev_1",
        role: "dev",
        label: "研发",
        engine: "agy",
        runtime: {
          busy: true,
          pendingCount: 2,
          pendingJobs: [
            { id: "d_steer", index: 0, fromLabel: "我", snippet: "DEV_STEER_MIX", delivery: "steer", pendingOwnerMessage: true },
            { id: "d_auto", index: 1, fromLabel: "主管理", snippet: "INTERNAL_HANDOFF", isAutoHandoff: true, delivery: "queue" },
          ],
        },
      },
    ],
  };

  const calls = [];
  const editEvents = [];
  tray.syncMainTray(mainContainer, overflowChat, {
    performQueueAction: async (cid, mid, payload) => {
      calls.push({ cid, mid, payload });
      if (payload.action === "remove" && payload.jobId === "m_0") {
        return {
          removed: true,
          removedText: "",
          removedAttachments: [{ id: "att_x", kind: "file", name: "a.png" }],
          removedComposerContexts: [{ id: "ctx:#diff", kind: "diff", label: "#diff", content: "diff" }],
        };
      }
      return { ok: true };
    },
    onEditText: (text, _meta, res) => editEvents.push({ text, attLen: res?.removedAttachments?.length || 0, ctxLen: res?.removedComposerContexts?.length || 0 }),
  });

  // Item 3: mixed queue with sub-role head steer MUST include · 即将切入
  assert.match(mainTrayEl.innerHTML, /排队中 \(15\) · 即将切入/);

  // Item 2: clear_all MUST call action:"clear" for mod_1 (even with 14 > 12) and remove only d_steer for dev_1
  await mainTrayEl.click({
    disabled: false,
    getAttribute: (k) => (k === "data-cqt-action" ? "clear_all" : null),
    closest: () => ({ disabled: false, getAttribute: (k) => (k === "data-cqt-action" ? "clear_all" : null) }),
  });
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    { cid: "chat_overflow", mid: "mod_1", payload: { action: "clear", label: "主管理" } },
    { cid: "chat_overflow", mid: "dev_1", payload: { action: "remove", jobId: "d_steer", index: 0, label: "研发" } },
  ]);

  // Item 4: edit with empty removedText + attachments/contexts still fires onEditText with full res
  const modRow = { getAttribute: (k) => ({ "data-cqt-member-id": "mod_1", "data-cqt-job-id": "m_0", "data-cqt-job-index": "0" }[k] || null) };
  await mainTrayEl.click({
    disabled: false,
    getAttribute: (k) => (k === "data-cqt-action" ? "edit" : null),
    closest: (sel) => (sel === "[data-cqt-action]" ? { disabled: false, getAttribute: (k) => (k === "data-cqt-action" ? "edit" : null), closest: () => modRow } : modRow),
  });
  assert.deepEqual(JSON.parse(JSON.stringify(editEvents)), [{ text: "", attLen: 1, ctxLen: 1 }]);

  // Item 5: single-role drawer tray MUST omit redundant @研发 tag
  const roleTrayEl = makeTrayEl("composer-queue-tray wb-role-queue-tray hidden");
  const stageEl = { querySelector: (sel) => (sel === "[data-wb-role-queue-tray]" ? roleTrayEl : null) };
  tray.syncRoleTray(stageEl, overflowChat, { targetMember: overflowChat.members[1] });
  assert.doesNotMatch(roleTrayEl.innerHTML, /@研发/);
  assert.match(roleTrayEl.innerHTML, /DEV_STEER_MIX/);
});
