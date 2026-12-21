import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_PROVIDER_MODEL_TIERS,
  MODEL_TIERS,
  TASK_TIERS,
  classifyTaskTier,
  resolveTieredModelConfig,
} from "../src/collab/fast-routing.mjs";

test("classifyTaskTier routes trivial Q&A to fast direct path skipping checkpoints and wrapup", () => {
  const res = classifyTaskTier({
    prompt: "Node 22 的 node:test 和 Jest 有什么区别？",
    chat: { id: "c1" },
    member: { id: "m1", role: "moderator" },
  });

  assert.equal(res.tier, TASK_TIERS.TRIVIAL_QA);
  assert.equal(res.fastPathDirect, true);
  assert.equal(res.skipPreTurnCheckpoint, true);
  assert.equal(res.skipModeratorWrapup, true);
  assert.equal(res.suggestedModelTier, MODEL_TIERS.FAST);
  assert.equal(res.suggestedEffort, "low");
  assert.ok(res.reason.length > 0);

  // Concept Q&A mentioning "单元测试/集成测试" must NOT false-trigger write/exec action
  const cnConcept = classifyTaskTier({
    prompt: "单元测试和集成测试有什么区别？",
    chat: { id: "c1" },
    member: { id: "m1", role: "moderator" },
  });
  assert.equal(cnConcept.tier, TASK_TIERS.TRIVIAL_QA);
  assert.equal(cnConcept.skipPreTurnCheckpoint, true);
  assert.equal(cnConcept.skipModeratorWrapup, true);

  // Worker-targeted trivial Q&A must NOT skip moderator wrapup
  const workerQa = classifyTaskTier({
    prompt: "这个方法返回值是什么？",
    chat: { id: "c1" },
    member: { id: "m_dev", role: "dev" },
  });
  assert.equal(workerQa.tier, TASK_TIERS.TRIVIAL_QA);
  assert.equal(workerQa.skipModeratorWrapup, false);
});

test("classifyTaskTier never misclassifies short code edits or attachment tasks as trivial_qa", () => {
  const shortEdit = classifyTaskTier({
    prompt: "修下 src/app.mjs 空指针",
    chat: { id: "c1" },
    member: { id: "m_dev", role: "dev" },
  });
  assert.equal(shortEdit.tier, TASK_TIERS.SINGLE_ACTION);
  assert.equal(shortEdit.fastPathDirect, true);
  assert.equal(shortEdit.skipPreTurnCheckpoint, false);
  assert.equal(shortEdit.skipModeratorWrapup, false);
  assert.equal(shortEdit.suggestedModelTier, MODEL_TIERS.BALANCED);
  assert.equal(shortEdit.suggestedEffort, "medium");

  const withAttachment = classifyTaskTier({
    prompt: "帮我看看这个是什么问题？",
    chat: { id: "c1" },
    member: { id: "m_mod", role: "moderator" },
    attachments: [{ name: "error.png", mime: "image/png" }],
  });
  assert.equal(withAttachment.tier, TASK_TIERS.SINGLE_ACTION);
  assert.equal(withAttachment.fastPathDirect, false);
});

test("classifyTaskTier handles single_action readonly vs write and external autoReply wrapup", () => {
  const readonlyLookup = classifyTaskTier({
    prompt: "查一下 src/collab-chat-manager.mjs 里 _buildChatContextSnapshot 的字段列表",
    chat: { id: "c1" },
    member: { id: "m_dev", role: "dev" },
  });
  assert.equal(readonlyLookup.tier, TASK_TIERS.SINGLE_ACTION);
  assert.equal(readonlyLookup.skipPreTurnCheckpoint, true);

  const externalLinked = classifyTaskTier({
    prompt: "修复 test/admin.test.mjs 里的超时断言",
    chat: { id: "c1", linkedSession: { sessionId: "s1", autoReplyOnComplete: true } },
    member: { id: "m_dev", role: "dev" },
  });
  assert.equal(externalLinked.tier, TASK_TIERS.SINGLE_ACTION);
  assert.equal(externalLinked.skipPreTurnCheckpoint, false);
  // Must NOT skip moderator wrapup when external auto-reply is enabled
  assert.equal(externalLinked.skipModeratorWrapup, false);
});

test("classifyTaskTier escalates parallel refactors, multi-mentions, and multi-step plans to complex_parallel", () => {
  const refactor = classifyTaskTier({
    prompt: "重新优化一下代码甚至架构，降低 token 消耗，提升整体响应速度",
    chat: { id: "c1" },
    member: { id: "m_mod", role: "moderator" },
  });
  assert.equal(refactor.tier, TASK_TIERS.COMPLEX_PARALLEL);
  assert.equal(refactor.fastPathDirect, false);
  assert.equal(refactor.skipPreTurnCheckpoint, false);
  assert.equal(refactor.skipModeratorWrapup, false);
  assert.equal(refactor.suggestedModelTier, MODEL_TIERS.DEEP);
  assert.equal(refactor.suggestedEffort, "high");

  const multiMention = classifyTaskTier({
    prompt: "联调接口并补充测试",
    chat: { id: "c1" },
    member: { id: "m_mod", role: "moderator" },
    mentionedMembers: [
      { id: "m_dev1", role: "dev", label: "研发·后端" },
      { id: "m_qa1", role: "qa", label: "测试·回归" },
    ],
  });
  assert.equal(multiMention.tier, TASK_TIERS.COMPLEX_PARALLEL);

  const multiBullet = classifyTaskTier({
    prompt: "请完成以下改造：\n1. 新增 prompt-engine.mjs\n2. 新增 context-delta.mjs\n3. 新增 fast-routing.mjs 并补单测",
    chat: { id: "c1" },
    member: { id: "m_dev", role: "dev" },
  });
  assert.equal(multiBullet.tier, TASK_TIERS.COMPLEX_PARALLEL);
});

test("classifyTaskTier identifies mr_review for PR URLs, peer reviewers, gateways, and dev MR fixes", () => {
  const prUrl = classifyTaskTier({
    prompt: "请评审 https://github.com/example/agent-workbench/pull/88",
    chat: { id: "c1" },
    member: { id: "m_mod", role: "moderator" },
  });
  assert.equal(prUrl.tier, TASK_TIERS.MR_REVIEW);
  assert.equal(prUrl.skipPreTurnCheckpoint, true);
  assert.equal(prUrl.suggestedModelTier, MODEL_TIERS.DEEP);
  assert.equal(prUrl.suggestedEffort, "high");

  const gateway = classifyTaskTier({
    prompt: "同步评审群状态",
    chat: { id: "c1" },
    member: { id: "m_mr", role: "mr_review", engine: "mr_gateway" },
  });
  assert.equal(gateway.tier, TASK_TIERS.MR_REVIEW);
  assert.equal(gateway.fastPathDirect, true);
  assert.equal(gateway.suggestedModelTier, MODEL_TIERS.FAST);
  assert.equal(gateway.suggestedEffort, "low");

  const devFixingMr = classifyTaskTier({
    prompt: "根据 MR !88 评审意见修复边界 bug 并推送",
    chat: { id: "c1" },
    member: { id: "m_dev", role: "dev" },
  });
  assert.equal(devFixingMr.tier, TASK_TIERS.MR_REVIEW);
  // Dev writing code for MR fix MUST keep pre-turn checkpoint safety
  assert.equal(devFixingMr.skipPreTurnCheckpoint, false);
});

test("resolveTieredModelConfig stays disabled when autoModelTiering is off", () => {
  const cfgOff = {
    autoModelTiering: false,
    agent: { provider: "agy", model: "claude-sonnet-4-5" },
    collab: { moderatorModel: "gemini-2.5-pro", roleModel: "claude-sonnet-4-5" },
  };

  const res = resolveTieredModelConfig(cfgOff, {
    role: "moderator",
    tier: TASK_TIERS.TRIVIAL_QA,
    member: { id: "m_mod", role: "moderator" },
  });
  assert.equal(res.applied, false);
  assert.equal(res.model, "gemini-2.5-pro");
  assert.equal(res.tier, MODEL_TIERS.FAST);
});

test("resolveTieredModelConfig NEVER overrides user-locked member.model", () => {
  const cfgOn = { autoModelTiering: true };

  const locked = resolveTieredModelConfig(cfgOn, {
    role: "moderator",
    tier: TASK_TIERS.TRIVIAL_QA,
    member: { id: "m_mod", role: "moderator", model: "claude-opus-4-1", effort: "high" },
    provider: "agy",
  });
  assert.equal(locked.applied, false);
  assert.equal(locked.model, "claude-opus-4-1");
  assert.equal(locked.effort, "high");

  // Explicitly locked effort with unlocked model: model tiers apply, user effort preserved
  const effortOnly = resolveTieredModelConfig(cfgOn, {
    role: "dev",
    tier: TASK_TIERS.SINGLE_ACTION,
    member: { id: "m_dev", role: "dev", model: "", effort: "high" },
    provider: "agy",
  });
  assert.equal(effortOnly.applied, true);
  assert.equal(effortOnly.model, DEFAULT_PROVIDER_MODEL_TIERS.agy.balanced.model);
  assert.equal(effortOnly.effort, "high");
});

test("resolveTieredModelConfig applies role/tier/provider tiering and custom overrides when enabled", () => {
  const cfgOn = { collab: { autoModelTiering: true } };

  // Moderator trivial/single -> fast + low
  const modFast = resolveTieredModelConfig(cfgOn, {
    role: "moderator",
    tier: TASK_TIERS.SINGLE_ACTION,
    member: { id: "m_mod", role: "moderator" },
    provider: "agy",
  });
  assert.deepEqual(modFast, {
    model: "gemini-2.5-flash",
    effort: "low",
    applied: true,
    tier: MODEL_TIERS.FAST,
  });

  // Moderator complex_parallel -> balanced + medium
  const modBalanced = resolveTieredModelConfig(cfgOn, {
    role: "moderator",
    tier: TASK_TIERS.COMPLEX_PARALLEL,
    member: { id: "m_mod", role: "moderator" },
    provider: "claude",
  });
  assert.deepEqual(modBalanced, {
    model: "sonnet",
    effort: "medium",
    applied: true,
    tier: MODEL_TIERS.BALANCED,
  });

  // Dev complex_parallel -> deep + high (codex)
  const devDeep = resolveTieredModelConfig(cfgOn, {
    role: "dev",
    tier: TASK_TIERS.COMPLEX_PARALLEL,
    member: { id: "m_dev", role: "dev" },
    provider: "codex",
  });
  assert.deepEqual(devDeep, {
    model: "gpt-5-codex",
    effort: "high",
    applied: true,
    tier: MODEL_TIERS.DEEP,
  });

  // Custom tier overrides in config.autoModelTiering.tiers
  const customCfg = {
    autoModelTiering: {
      enabled: true,
      tiers: {
        agy: {
          fast: { model: "gemini-2.5-flash", effort: "minimal" },
          deep: "claude-opus-4-1",
        },
      },
    },
  };
  const customFast = resolveTieredModelConfig(customCfg, {
    role: "moderator",
    tier: TASK_TIERS.TRIVIAL_QA,
    member: { id: "m_mod", role: "moderator" },
    provider: "agy",
  });
  assert.deepEqual(customFast, {
    model: "gemini-2.5-flash",
    effort: "minimal",
    applied: true,
    tier: MODEL_TIERS.FAST,
  });

  const customDeep = resolveTieredModelConfig(customCfg, {
    role: "dev",
    tier: TASK_TIERS.COMPLEX_PARALLEL,
    member: { id: "m_dev", role: "dev" },
    provider: "agy",
  });
  assert.deepEqual(customDeep, {
    model: "claude-opus-4-1",
    effort: "high",
    applied: true,
    tier: MODEL_TIERS.DEEP,
  });
});
