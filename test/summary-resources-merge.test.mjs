import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import {
  applyChatMetaDelta,
  mergeSummaryIntoHydratedChat,
  mergeMembersPreservingStreaming,
} from "../src/ui/modules/sse-delta-client.js";
import { installWorkbenchModules } from "../src/ui/modules/bootstrap.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_JS_PATH = path.resolve(__dirname, "..", "src", "ui", "app.js");

function extractFunctionSource(src, fnName) {
  const marker = `function ${fnName}(`;
  const start = src.indexOf(marker);
  assert.ok(start >= 0, `Missing function ${fnName} in app.js`);
  let parenDepth = 0;
  let bodyStart = -1;
  for (let i = src.indexOf("(", start); i < src.length; i++) {
    const ch = src[i];
    if (ch === "(") parenDepth++;
    else if (ch === ")") {
      parenDepth--;
      if (parenDepth === 0) {
        bodyStart = src.indexOf("{", i + 1);
        break;
      }
    }
  }
  assert.ok(bodyStart >= 0, `Missing body brace for ${fnName}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;
  for (let i = bodyStart; i < src.length; i++) {
    const ch = src[i];
    if (escaped) { escaped = false; continue; }
    if (ch === "\\" && (inSingle || inDouble || inTemplate)) { escaped = true; continue; }
    if (!inDouble && !inTemplate && ch === "'") { inSingle = !inSingle; continue; }
    if (!inSingle && !inTemplate && ch === '"') { inDouble = !inDouble; continue; }
    if (!inSingle && !inDouble && ch === "`") { inTemplate = !inTemplate; continue; }
    if (inSingle || inDouble || inTemplate) continue;
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed function ${fnName}`);
}

test("mergeSummaryIntoHydratedChat preserves hydrated full-only fields and sync flags", () => {
  const timeline = [{ id: "m1", text: "hello" }, { id: "m2", text: "world" }];
  const resources = [
    { id: "r1", kind: "doc", title: "报告", path: "/ws/report.md", tier: "primary" },
    { id: "r2", kind: "artifact", subtype: "dir", mimeType: "inode/directory", tier: "primary" },
  ];
  const questionHistory = [{ id: "q1", answer: "yes" }];
  const checkpoints = [{ id: "cp1", label: "save" }];
  const pendingGap = new Set(["m_gap"]);
  const prev = {
    id: "chat_1",
    _summary: false,
    _timelineStale: false,
    updatedAt: 1000,
    title: "旧标题",
    timeline,
    resources,
    questionHistory,
    checkpoints,
    members: [
      { id: "mem_1", label: "dev", runtime: { busy: true, startedAt: 10, liveStreamSeq: 5, liveStreamingText: "abc" } },
    ],
    _timelineDirtyRev: 3,
    _pendingGapMsgIds: pendingGap,
    _timelineUpdatedDuringFetch: true,
    _lastSeenMessageUpdatedAt: 999,
    _lastSeenUpdatedMessageId: "m2",
  };

  // Summary omits resources, questionHistory, checkpoints
  const incomingOmitted = {
    id: "chat_1",
    _summary: true,
    updatedAt: 1200,
    title: "新标题",
    timelineCount: 3,
    resourceSummary: { total: 2, primaryTotal: 2, secondaryTotal: 0 },
    members: [
      { id: "mem_1", label: "dev", runtime: { busy: true, startedAt: 10, liveStreamSeq: 2, liveStreamingText: "a" } },
    ],
  };
  const merged = mergeSummaryIntoHydratedChat(prev, incomingOmitted, { timelineStale: true });
  assert.equal(merged._summary, false);
  assert.equal(merged._timelineStale, true);
  assert.equal(merged.title, "新标题");
  assert.equal(merged.updatedAt, 1200);
  assert.equal(merged.timeline, timeline);
  assert.equal(merged.resources, resources);
  assert.equal(merged.questionHistory, questionHistory);
  assert.equal(merged.checkpoints, checkpoints);
  assert.equal(merged._timelineDirtyRev, 3);
  assert.equal(merged._pendingGapMsgIds, pendingGap);
  assert.equal(merged._timelineUpdatedDuringFetch, true);
  assert.equal(merged._lastSeenMessageUpdatedAt, 999);
  assert.equal(merged._lastSeenUpdatedMessageId, "m2");
  assert.equal(merged.members[0].runtime.liveStreamingText, "abc");
  assert.equal(merged.members[0].runtime.liveStreamSeq, 5);

  // Legacy/abnormal summary with explicit empty resources: [] and timeline: []
  const mergedEmpty = mergeSummaryIntoHydratedChat(prev, {
    id: "chat_1",
    _summary: true,
    updatedAt: 1000,
    timeline: [],
    resources: [],
    questionHistory: undefined,
    checkpoints: undefined,
    members: undefined,
  }, { timelineStale: false });
  assert.equal(mergedEmpty._summary, false);
  assert.equal(mergedEmpty._timelineStale, false);
  assert.equal(mergedEmpty.timeline, timeline);
  assert.equal(mergedEmpty.resources, resources);
  assert.equal(mergedEmpty.questionHistory, questionHistory);
  assert.equal(mergedEmpty.checkpoints, checkpoints);
  assert.equal(mergedEmpty.members, prev.members);

  // Non-empty incoming questionHistory/checkpoints are allowed to update
  const nextQuestions = [{ id: "q2", answer: "no" }];
  const nextCheckpoints = [{ id: "cp2", label: "latest" }];
  const mergedWithArrays = mergeSummaryIntoHydratedChat(prev, {
    id: "chat_1",
    _summary: true,
    updatedAt: 1000,
    questionHistory: nextQuestions,
    checkpoints: nextCheckpoints,
    members: [{ id: "mem_1", label: "dev" }],
  }, {
    mergeMembers: (p, n) => [{ ...n[0], mergedFrom: p[0].id }],
  });
  assert.equal(mergedWithArrays.questionHistory, nextQuestions);
  assert.equal(mergedWithArrays.checkpoints, nextCheckpoints);
  assert.equal(mergedWithArrays.members[0].mergedFrom, "mem_1");
});

test("mergeSummaryIntoHydratedChat returns incoming directly when prev is missing/summary or incoming is full", () => {
  const full = { id: "c1", _summary: false, timeline: [{ id: "m1" }], resources: [] };
  const summary = { id: "c1", _summary: true, updatedAt: 1 };
  assert.equal(mergeSummaryIntoHydratedChat(null, summary), summary);
  assert.equal(mergeSummaryIntoHydratedChat({ id: "c1", _summary: true }, summary), summary);
  assert.equal(mergeSummaryIntoHydratedChat(full, { id: "c1", _summary: false, resources: [] })._summary, false);

  const win = {};
  installWorkbenchModules(win);
  assert.equal(win.WorkbenchModules.mergeSummaryIntoHydratedChat, mergeSummaryIntoHydratedChat);
  assert.equal(win.WorkbenchModules.sseDeltaClient.mergeSummaryIntoHydratedChat, mergeSummaryIntoHydratedChat);
  assert.equal(typeof mergeMembersPreservingStreaming, "function");
});

test("applyChatMetaDelta blocks pseudo-empty resources array while permitting real deletions", () => {
  const existingRes = [{ id: "r1", kind: "doc", title: "Spec", tier: "primary" }];
  const chatWithSummary = {
    id: "chat_1",
    resources: existingRes,
    resourceSummary: { total: 1, primaryTotal: 1 },
  };

  // Pseudo-empty with patch.resourceSummary.total > 0
  assert.equal(
    applyChatMetaDelta(chatWithSummary, { resources: [], resourceSummary: { total: 2, primaryTotal: 2 } }),
    true, // resourceSummary itself updated
  );
  assert.equal(chatWithSummary.resources, existingRes);

  // Pseudo-empty relying on existing chat.resourceSummary.total > 0
  assert.equal(applyChatMetaDelta(chatWithSummary, { resources: [] }), false);
  assert.equal(chatWithSummary.resources, existingRes);

  // Pseudo-empty with patch._summary === true even if resourceSummary.total is 0/absent
  const chatNoSummary = { id: "chat_2", resources: [...existingRes] };
  assert.equal(applyChatMetaDelta(chatNoSummary, { _summary: true, resources: [] }), false);
  assert.equal(chatNoSummary.resources.length, 1);

  // Real deletion of last resource (resourceSummary.total === 0, not summary)
  const chatRealDelete = {
    id: "chat_3",
    resources: [...existingRes],
    resourceSummary: { total: 1, primaryTotal: 1 },
  };
  assert.equal(
    applyChatMetaDelta(chatRealDelete, { resources: [], resourceSummary: { total: 0, primaryTotal: 0 } }),
    true,
  );
  assert.deepEqual(chatRealDelete.resources, []);

  // Non-empty replacement works normally
  const nextRes = [{ id: "r2", kind: "evidence", title: "Shot", tier: "primary" }];
  assert.equal(
    applyChatMetaDelta(chatRealDelete, { resources: nextRes, resourceSummary: { total: 1, primaryTotal: 1 } }),
    true,
  );
  assert.equal(chatRealDelete.resources, nextRes);
});

test("app.js wires all 4 summary merge sites through mergeSummaryChatCompat and protects upsertChatInState with mismatched updatedAt", () => {
  const appSrc = fs.readFileSync(APP_JS_PATH, "utf8");
  const upsertSrc = extractFunctionSource(appSrc, "upsertChatInState");
  const loadInitialSrc = extractFunctionSource(appSrc, "loadInitialData");
  const reconnectSrc = extractFunctionSource(appSrc, "refreshStateAfterReconnect");
  const syncSrc = extractFunctionSource(appSrc, "scheduleChatsSummarySync");
  const compatSrc = extractFunctionSource(appSrc, "mergeSummaryChatCompat");
  const countSrc = extractFunctionSource(appSrc, "getChatPrimaryResourceCount");

  for (const [name, fnSrc] of [
    ["upsertChatInState", upsertSrc],
    ["loadInitialData", loadInitialSrc],
    ["refreshStateAfterReconnect", reconnectSrc],
    ["scheduleChatsSummarySync", syncSrc],
  ]) {
    assert.match(fnSrc, /mergeSummaryChatCompat\(/, `${name} must use mergeSummaryChatCompat`);
    assert.doesNotMatch(fnSrc, /\{\s*\.\.\.prev,\s*\.\.\.incoming,\s*_summary:\s*false/, `${name} must not inline raw summary spread`);
  }
  assert.match(upsertSrc, /prev && !prev\._summary && chat\._summary/, "upsertChatInState must protect hydrated chat even when updatedAt differs");
  assert.match(upsertSrc, /onChatUpdated\?\.\(savedChat\)/, "upsertChatInState must forward merged savedChat rather than raw incoming summary");

  // Run getChatPrimaryResourceCount fallback (without window.WorkbenchPane)
  const sandboxNoMods = { window: {}, getWorkbenchModules: () => null };
  vm.runInNewContext(`${compatSrc}\n${countSrc}\nthis.compat = mergeSummaryChatCompat; this.count = getChatPrimaryResourceCount;`, sandboxNoMods);

  assert.equal(sandboxNoMods.count({ _summary: true, resourceSummary: { total: 4, primaryTotal: 3 } }), 3);
  assert.equal(sandboxNoMods.count({ _summary: true, resources: [], resourceSummary: { total: 2, primaryTotal: 2 } }), 2);
  assert.equal(
    sandboxNoMods.count({
      resources: [
        { id: "r1", tier: "primary" },
        { id: "r2", tier: "secondary", source: "auto" },
        { id: "r3", tier: "primary", hidden: true },
        { id: "r4", tier: "process" },
      ],
      resourceSummary: { total: 4, primaryTotal: 9 },
    }),
    1,
  );
  assert.equal(sandboxNoMods.count({ resources: [], resourceSummary: { total: 0, primaryTotal: 0 } }), 0);

  // Run mergeSummaryChatCompat pre-module-load fallback
  const prev = {
    id: "c1",
    _summary: false,
    updatedAt: 10,
    timeline: [{ id: "m1" }],
    resources: [{ id: "r1" }],
    questionHistory: [{ id: "q1" }],
    checkpoints: [{ id: "cp1" }],
    _timelineDirtyRev: 2,
  };
  const fallbackMerged = sandboxNoMods.compat(prev, { id: "c1", _summary: true, updatedAt: 20, resources: [] }, { timelineStale: true });
  assert.equal(fallbackMerged._summary, false);
  assert.equal(fallbackMerged._timelineStale, true);
  assert.equal(fallbackMerged.timeline, prev.timeline);
  assert.equal(fallbackMerged.resources, prev.resources);
  assert.equal(fallbackMerged.questionHistory, prev.questionHistory);
  assert.equal(fallbackMerged.checkpoints, prev.checkpoints);
  assert.equal(fallbackMerged._timelineDirtyRev, 2);

  // Also test upsertChatInState end-to-end with mismatched updatedAt and summary payload
  const state = {
    chats: [{
      id: "c1",
      _summary: false,
      _timelineStale: false,
      updatedAt: 100,
      timeline: [{ id: "m1" }],
      resources: [{ id: "r1", tier: "primary" }],
      members: [],
    }],
    activeView: { kind: "chat", id: "other" },
    splitView: false,
    manualInterruptModalChatId: "",
  };
  const notified = [];
  const upsertSandbox = {
    state,
    window: {
      WorkbenchModules: { mergeSummaryIntoHydratedChat, mergeMembersPreservingStreaming },
      AgentWorkbench: { onChatUpdated: (c) => notified.push(c) },
    },
    document: { getElementById: () => null },
    getWorkbenchModules: () => upsertSandbox.window.WorkbenchModules,
    syncBrowserWatchesFromChat: () => {},
    isCleanSummaryMatch: () => false,
    compareCollabChatsDesc: () => 0,
    renderSidebar: () => {},
    renderWorkspace: () => {},
  };
  vm.runInNewContext(`${compatSrc}\n${upsertSrc}\nthis.upsert = upsertChatInState;`, upsertSandbox);
  upsertSandbox.upsert({ id: "c1", _summary: true, updatedAt: 250, title: "Updated", resourceSummary: { total: 1, primaryTotal: 1 } });
  assert.equal(state.chats[0]._summary, false);
  assert.equal(state.chats[0]._timelineStale, true);
  assert.equal(state.chats[0].title, "Updated");
  assert.equal(state.chats[0].timeline.length, 1);
  assert.equal(state.chats[0].resources.length, 1);
  assert.equal(notified[0], state.chats[0]);
});
