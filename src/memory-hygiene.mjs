import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execAgyCli, parseAgyJsonOutput } from "./agent-runner.mjs";
import { writeJsonAtomic } from "./chat-store.mjs";
import {
  MEMORY_KINDS,
  MEMORY_ROLES,
  MEMORY_SCOPES,
  normalizeRepoKey,
} from "./memory-store.mjs";
import {
  computeTokenSetMetrics,
  extractFilteredTokenSet,
  extractHybridTokens,
} from "./memory-retriever.mjs";

const SAFE_BACKUP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/;
const INCREMENTAL_PATCH_PREFIX_RE = /^\s*(?:补充|新增补充|补充说明|更新补充|追加|在原有(?:口径|约定|基础|记忆|规则|内容)上(?:补充|新增|追加))[：:]/;
const SUMMARY_PATCH_PREFIX_RE =
  /^\s*(?:(?:新增|更新)?补充(?:说明)?(?:[^：:\n]{0,16})?[：:]|在原有(?:口径|约定|基础|记忆|规则|内容)?(?:基础)?上(?:补充|新增|追加))/;
const KIND_LABELS = Object.freeze({
  workflow: "工作流",
  pitfall: "避坑经验",
  preference: "偏好口径",
  repo_knowledge: "仓库约定",
});
const VALID_SEVERITIES = new Set(["high", "medium", "low"]);
const FILE_EXT_RE = /\.(?:m?js|cjs|tsx?|jsx?|css|scss|html?|json|md|yml|yaml|swift|py|sh|sql|png|jpg|jpeg|webp)$/i;
const RARE_TECH_STOPWORDS = new Set([
  "status",
  "return",
  "string",
  "object",
  "number",
  "boolean",
  "default",
  "config",
  "memory",
  "active",
  "pending",
  "global",
  "should",
  "before",
  "after",
  "result",
  "update",
  "create",
  "delete",
  "manual",
  "system",
  "prompt",
  "button",
  "dialog",
  "action",
  "filter",
  "search",
  "length",
  "second",
  "window",
  "server",
  "client",
  "module",
  "script",
  "import",
  "export",
  "report",
  "review",
  "commit",
  "branch",
  "master",
  "origin",
  "output",
  "stderr",
  "stdout",
  "timeout",
  "failed",
  "passed",
  "normal",
  "source",
  "target",
  "domain",
  "header",
  "footer",
  "margin",
  "padding",
  "border",
  "height",
  "cursor",
  "hidden",
  "scroll",
  "render",
  "change",
  "remove",
  "checks",
  "errors",
  "issues",
  "values",
  "fields",
  "params",
  "routes",
  "models",
  "agents",
  "skills",
  "worker",
  "helper",
  "runner",
  "bridge",
  "portal",
  "cookie",
  "access",
  "tokens",
  "secret",
  "public",
  "static",
  "format",
  "encode",
  "decode",
  "syntax",
  "simple",
  "single",
  "double",
  "prefix",
  "suffix",
  "detail",
  "summary",
  "content",
  "trigger",
  "reason",
  "evidence",
  "version",
  "history",
  "session",
  "message",
  "channel",
  "request",
  "response",
  "browser",
  "preview",
  "console",
  "network",
  "workdir",
  "project",
  "package",
  "example",
  "testing",
  "staging",
  "product",
  "release",
  "current",
  "existing",
  "missing",
  "invalid",
  "unknown",
  "warning",
  "loading",
  "running",
  "waiting",
  "stopped",
  "available",
  "unexpectedly",
  "exited",
  "selection",
  "preference",
  "workflow",
  "pitfall",
  "archived",
  "moderator",
  "requirement",
]);

const GENERIC_ASCII_KEYWORDS = new Set([
  "src",
  "mjs",
  "cjs",
  "jsx",
  "tsx",
  "json",
  "yaml",
  "yml",
  "http",
  "https",
  "api",
  "app",
  "test",
  "tests",
  "true",
  "false",
  "null",
  "string",
  "array",
  "object",
  "error",
  "config",
  "index",
  "default",
  "status",
  "value",
  "items",
  "admin",
  "server",
  "client",
  "state",
  "data",
  "type",
  "name",
  "list",
  "mode",
  "info",
  "warn",
  "logs",
  "file",
  "path",
  "line",
  "text",
  "time",
  "date",
  "user",
  "chat",
  "repo",
  "main",
  "init",
  "sync",
  "load",
  "save",
  "read",
  "auto",
  "flag",
  "kind",
  "tags",
  "role",
  "note",
  "step",
  "item",
  "card",
  "view",
  "page",
  "form",
  "menu",
  "icon",
  "dark",
  "html",
  "body",
  "head",
  "root",
  "host",
  "port",
  "temp",
  "work",
  "task",
  "done",
  "pass",
  "fail",
  "none",
  "only",
  "more",
  "less",
  "must",
  "also",
  "when",
  "then",
  "else",
  "each",
  "both",
  "same",
  "next",
  "prev",
  "last",
  "base",
  "core",
  "util",
  "mock",
  "stub",
  "spec",
  "case",
  "plan",
  "docs",
  "diff",
]);

const GENERIC_CJK_META_WORDS = new Set([
  "避坑",
  "经验",
  "规范",
  "流程",
  "偏好",
  "口径",
  "仓库",
  "约定",
  "注意",
  "事项",
  "原则",
  "策略",
  "规则",
  "方案",
  "建议",
  "工作",
  "总结",
  "记录",
  "排查",
  "修复",
  "开发",
  "调试",
  "验证",
  "要求",
  "默认",
  "统一",
  "严禁",
  "禁止",
  "必须",
  "避免",
  "保持",
]);

const WORKBENCH_CODEBASE_MARKERS = Object.freeze([
  "admin-server.mjs",
  "collab-chat-manager.mjs",
  "memory-store.mjs",
  "memory-retriever.mjs",
  "memory-distiller.mjs",
  "memory-hygiene.mjs",
  "versioned_ui_assets",
  "agentworkbench.app",
  "src/ui/app.js",
  "src/ui/memory-panel.js",
  "src/ui/inbox-panel.js",
]);

const PR_PROGRESS_NOISE_RE =
  /\b(?:MR|PR)\s*[#!]\d+|(?:^|[\s(（])!\d{2,5}\b|通过\s*\d+\/\d+|单测\s*\d+\s*(?:个|条|项)|本轮(?:修复|改动|提审)|本次需求|已完成.*修复/i;
const CSS_MICRO_NOISE_RE =
  /(?:\b\d+(?:\.\d+)?px\b|\b(?:padding|margin|gap|border-radius|font-size|line-height|z-index|max-height|min-width|letter-spacing)\s*[:：=]|\b#[0-9a-f]{3,8}\b|rgba?\()/gi;
const IMPL_DETAIL_NOISE_RE =
  /(?:组件\s*[A-Z][A-Za-z0-9]+|\bprops\b|单次(?:PR|MR)?评审\s*checklist|评审\s*checklist|代码实现边界|新增字段|接口返回字段|按钮文案改为|弹窗标题改为|列宽改为|临时字段|一次性排查)/i;
const FILE_LINE_REF_RE =
  /(?:\.[a-z]{1,4}(?::\d+|#L\d+)|src\/[A-Za-z0-9_./-]+\.[a-z]{1,4}\s*第?\s*\d+\s*行)/i;
const UNIVERSAL_PREFERENCE_RE = /跨仓库|所有仓库|通用偏好|全局偏好|任何仓库|通用规范|无论哪个仓库/;
const CROSS_REPO_REUSE_RE =
  /跨仓库|跨项目|所有仓库|通用偏好|全局偏好|任何仓库|通用规范|通用工作流|通用流程|通用原则|长期规范|无论哪个仓库/;
const REUSABLE_WORKFLOW_STEPS_RE = /(?:^|\n|\s)(?:1[.、)]|①|步骤\s*1|第一步|阶段\s*1)/;
const SPECULATIVE_STRONG_RE = /(?:推测[，,、\s]*待验证|待进一步验证|尚待验证|有待验证|未经验证)/;
const SPECULATIVE_MARK_RE = /(?:推测[，,、\s]*待验证|待进一步验证|尚待验证|有待验证|未经验证|待验证|推测|猜测)/;
const NEGATED_SPECULATION_RE = /(?:不要|禁止|严禁|避免|切忌|勿|拒绝|别)[^，。；\n]{0,6}(?:推测|猜测|待验证)/g;
const LOW_REUSE_TITLE_RE =
  /(?:高频阻塞点|评审阻塞点|阻塞点清单|设计约定|前端接入边界|后端接入边界|接口接入边界|接入边界|实现边界|代码实现细节|字段设计|参数细节)/i;
const BUGFIX_LOG_NOISE_RE =
  /(?:已修复|本次修复|本轮修复|该\s*bug\s*已修|评审阻塞点|高频阻塞点|首轮评审|复审(?:打回|阻塞)|CR\s*助手指出|修复了[^，。；\n]{0,24}(?:导致|问题|异常|报错)|新增入参|新增查询参数|接口返回新增|响应体新增|入参字段|出参字段|返回字段)/i;
const API_ROUTE_RE = /(?:(?:GET|POST|PUT|PATCH|DELETE)\s+\/[A-Za-z0-9_/:.-]+|\/api\/[A-Za-z0-9_/:.-]+)/g;
const FUNC_CALL_RE = /\b[a-z][A-Za-z0-9_]{3,}\s*\([^)\n]{0,40}\)/g;
const CAMEL_CODE_ID_RE = /\b[a-z]{2,}[A-Z][A-Za-z0-9]{2,}\b/g;
const SNAKE_CODE_ID_RE = /\b[a-z]{2,}_[a-z0-9_]{2,}\b/g;
const SOURCE_PATH_RE =
  /\b(?:src|lib|libs|app|apps|packages|components|pages|services|controllers|utils|routes|hooks|stores)\/[A-Za-z0-9_./-]+\.[a-z]{1,4}\b/gi;
const IGNORED_CODE_IDS = new Set([
  "repo_knowledge",
  "auto_distill",
  "agent_explicit",
  "fix_scope",
  "mr_review",
  "mr_merged",
  "dry_run",
  "node_modules",
  "dev_runtime",
  "devtools",
  "javascript",
  "typescript",
  "markdown",
  "localhost",
  "worktree",
]);

export const HYGIENE_LLM_JSON_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["proposals"],
  properties: {
    proposals: {
      type: "array",
      maxItems: 40,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["type", "targetRefs", "reason"],
        properties: {
          type: { type: "string", enum: ["merge", "archive", "fix_scope", "approve"] },
          targetRefs: { type: "array", items: { type: "string" } },
          reason: { type: "string" },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          severity: { type: "string", enum: ["high", "medium", "low"] },
          defaultSelected: { type: "boolean" },
          suggestedScope: { type: "string", enum: ["global", "repo"] },
          suggestedRepoKey: { type: "string" },
          mergedDraft: {
            type: "object",
            additionalProperties: false,
            properties: {
              kind: { type: "string", enum: ["workflow", "pitfall", "preference", "repo_knowledge"] },
              scope: { type: "string", enum: ["global", "repo"] },
              repoKey: { type: "string" },
              roles: {
                type: "array",
                items: { type: "string", enum: ["all", "moderator", "dev", "qa", "mr_review", "custom"] },
              },
              title: { type: "string" },
              summary: { type: "string" },
              trigger: { type: "string" },
              content: { type: "string" },
              antiPatterns: { type: "array", items: { type: "string" } },
              tags: { type: "array", items: { type: "string" } },
              pinned: { type: "boolean" },
              confidence: { type: "number", minimum: 0, maximum: 1 },
            },
          },
        },
      },
    },
  },
});

function escapeRegExp(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function truncateLine(text, maxLen = 100) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function stripIncrementalPrefix(text) {
  return String(text || "")
    .replace(SUMMARY_PATCH_PREFIX_RE, "")
    .replace(INCREMENTAL_PATCH_PREFIX_RE, "")
    .trim();
}

function hasResidualPatchSummary(item) {
  return SUMMARY_PATCH_PREFIX_RE.test(String(item?.summary || ""));
}

function buildCleanSummarySuggestion(item) {
  const strippedSummary = stripIncrementalPrefix(item?.summary || "");
  if (strippedSummary.length >= 16) {
    return truncateLine(strippedSummary, 220);
  }
  const contentLines = String(item?.content || "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => stripIncrementalPrefix(l))
    .filter((l) => l.length >= 10);
  if (contentLines.length > 0) {
    return truncateLine(contentLines[0], 220);
  }
  return truncateLine(item?.title || strippedSummary || "", 200);
}

function deriveProposalSeverity(proposal) {
  const explicit = String(proposal?.severity || "").trim().toLowerCase();
  if (VALID_SEVERITIES.has(explicit)) return explicit;
  const conf = Number(proposal?.confidence ?? 0.8);
  const type = String(proposal?.type || "").toLowerCase();
  if (type === "archive" && Array.isArray(proposal?.items) && proposal.items.some((it) => Number(it?.flagCount || 0) > 0)) {
    return "high";
  }
  if (conf >= 0.85) return "high";
  if (conf >= 0.75) return "medium";
  return "low";
}

function enrichProposalContract(proposal, itemById = null) {
  const targetIds = Array.isArray(proposal?.targetIds) ? [...proposal.targetIds] : [];
  const items = Array.isArray(proposal?.items) ? proposal.items : [];
  const targetTitles = targetIds.map((id, idx) => {
    const fromPreview = items[idx]?.id === id ? items[idx] : items.find((it) => it?.id === id);
    if (fromPreview?.title) return String(fromPreview.title);
    const fromMap = itemById?.get?.(id);
    return String(fromMap?.title || "");
  });
  const confidence = Number.isFinite(Number(proposal?.confidence))
    ? Math.max(0, Math.min(1, Number(proposal.confidence)))
    : 0.8;
  const severity = deriveProposalSeverity({ ...proposal, confidence });
  const proposalType = String(proposal?.type || "").trim().toLowerCase();
  const defaultSelected =
    proposalType === "approve"
      ? false
      : typeof proposal?.defaultSelected === "boolean"
        ? proposal.defaultSelected
        : Boolean(confidence >= 0.8 || severity === "high");

  return {
    ...proposal,
    targetIds,
    targetTitles,
    confidence,
    severity,
    defaultSelected,
  };
}

function normalizeLineForDedupe(line) {
  return String(line || "")
    .toLowerCase()
    .replace(/^[\s\-*•\d.)、]+/, "")
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .trim();
}

function parseJsonObjectLoose(text) {
  const raw = String(text ?? "").trim();
  if (!raw) throw new Error("Empty hygiene LLM response");
  try {
    return JSON.parse(raw);
  } catch {
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced && fenced[1]) {
      try {
        return JSON.parse(fenced[1].trim());
      } catch {
        // continue
      }
    }
    let depth = 0;
    let start = -1;
    let inStr = false;
    let escaped = false;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (inStr) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') {
        inStr = true;
        continue;
      }
      if (ch === "{") {
        if (depth === 0) start = i;
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0 && start !== -1) {
          try {
            return JSON.parse(raw.slice(start, i + 1));
          } catch {
            start = -1;
          }
        }
      }
    }
    throw new Error(`Invalid JSON in hygiene LLM output: ${raw.slice(0, 240)}`);
  }
}

function resolveBackupDir(memoryStore, backupDir = "") {
  if (backupDir && String(backupDir).trim()) {
    return path.resolve(String(backupDir).trim());
  }
  if (!memoryStore?.storageDir) {
    throw new Error("memoryStore.storageDir is required for backups");
  }
  return path.resolve(memoryStore.storageDir, "backups");
}

function validateAndResolveBackupPath(resolvedBackupDir, backupId) {
  const cleanId = String(backupId ?? "").trim();
  if (!cleanId || !SAFE_BACKUP_ID_RE.test(cleanId)) {
    throw new Error(`Invalid backupId: ${backupId}`);
  }
  const fileName = `${cleanId}.json`;
  const fullPath = path.resolve(resolvedBackupDir, fileName);
  const rel = path.relative(resolvedBackupDir, fullPath);
  if (!rel || rel !== fileName || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) {
    throw new Error(`Backup path escapes backup directory: ${backupId}`);
  }
  return { cleanId, fullPath };
}

function makeItemPreview(item) {
  return {
    id: item.id,
    title: item.title || "",
    summary: item.summary || "",
    kind: item.kind || "pitfall",
    scope: item.scope || "global",
    repoKey: item.repoKey || "",
    status: item.status || "active",
    pinned: Boolean(item.pinned),
    confidence: Number(item.confidence ?? 0.8),
    sourceType: String(item.sourceType || "manual"),
    flagCount: Number(item.flagCount || 0),
    lastFlagReason: String(item.lastFlagReason || ""),
    tags: Array.isArray(item.tags) ? [...item.tags] : [],
  };
}

function extractCoreKeywords(item) {
  const text = `${item.title || ""} ${(item.tags || []).join(" ")} ${item.trigger || ""}`;
  const { words, bigrams } = extractHybridTokens(text);
  const keywords = new Set();

  for (const w of words) {
    if (/^[a-z0-9._/-]+$/i.test(w)) {
      if (w.length >= 3 && !GENERIC_ASCII_KEYWORDS.has(w)) {
        keywords.add(w);
      }
    } else if (/^[\u4e00-\u9fff]{2,6}$/.test(w)) {
      if (!GENERIC_CJK_META_WORDS.has(w)) {
        keywords.add(w);
      }
    }
  }
  for (const bg of bigrams) {
    if (!GENERIC_CJK_META_WORDS.has(bg)) {
      keywords.add(bg);
    }
  }
  return keywords;
}

function extractRareTechIds(text, knownRepoLowers) {
  const raw = String(text || "").toLowerCase().match(/[a-z][a-z0-9_.-]{5,48}/g) || [];
  const out = new Set();
  for (const m of raw) {
    const clean = m.replace(/^[._-]+|[._-]+$/g, "");
    if (clean.length < 6) continue;
    if (RARE_TECH_STOPWORDS.has(clean)) continue;
    if (knownRepoLowers && knownRepoLowers.has(clean)) continue;
    if (FILE_EXT_RE.test(clean)) continue;
    out.add(clean);
  }
  return out;
}

function buildItemProfile(item, knownRepoLowers) {
  const cleanTitle = item.repoKey
    ? String(item.title || "").replace(new RegExp(escapeRegExp(item.repoKey), "gi"), " ")
    : String(item.title || "");
  const titleTokens = extractFilteredTokenSet(cleanTitle);
  const bodySource = [
    item.title || "",
    item.summary || "",
    item.trigger || "",
    Array.isArray(item.tags) ? item.tags.join(" ") : "",
    String(item.content || "").slice(0, 600),
  ].join(" ");
  const bodyTokens = extractFilteredTokenSet(bodySource);
  const coreKeywords = extractCoreKeywords(item);
  const titleTechIds = extractRareTechIds(item.title || "", knownRepoLowers);
  const headTechIds = extractRareTechIds(
    `${item.title || ""} ${item.summary || ""} ${(item.tags || []).join(" ")}`,
    knownRepoLowers,
  );
  const allTechIds = extractRareTechIds(
    `${item.title || ""} ${item.summary || ""} ${item.trigger || ""} ${(item.tags || []).join(" ")} ${String(item.content || "").slice(0, 800)}`,
    knownRepoLowers,
  );
  const tagsSet = new Set(
    (Array.isArray(item.tags) ? item.tags : [])
      .map((t) => String(t || "").trim().toLowerCase())
      .filter(Boolean),
  );
  return { item, titleTokens, bodyTokens, coreKeywords, titleTechIds, headTechIds, allTechIds, tagsSet };
}

function computePairSimilarity(profA, profB, corpusStats = null) {
  const a = profA.item;
  const b = profB.item;
  const sameScope =
    String(a.scope || "") === String(b.scope || "") &&
    String(a.repoKey || "").toLowerCase() === String(b.repoKey || "").toLowerCase();
  const sameKind = String(a.kind || "") === String(b.kind || "");

  const titleMetrics = computeTokenSetMetrics(profA.titleTokens, profB.titleTokens);
  const bodyMetrics = computeTokenSetMetrics(profA.bodyTokens, profB.bodyTokens);
  const kwMetrics = computeTokenSetMetrics(profA.coreKeywords, profB.coreKeywords);

  const totalDocs = corpusStats?.totalDocs || 10;
  const techDf = corpusStats?.techDf || null;
  const tokenDf = corpusStats?.tokenDf || null;
  const maxRareTechDf = totalDocs <= 6 ? 2 : 4;
  const maxRareBodyDf = totalDocs <= 6 ? 2 : 3;

  const sharedTitleRareTech = [];
  for (const t of profA.titleTechIds) {
    if (profB.titleTechIds.has(t) && (!techDf || (techDf.get(t) || 0) <= maxRareTechDf)) {
      sharedTitleRareTech.push(t);
    }
  }
  const sharedHeadRareTech = [];
  for (const t of profA.headTechIds) {
    if (profB.headTechIds.has(t) && (!techDf || (techDf.get(t) || 0) <= maxRareTechDf)) {
      sharedHeadRareTech.push(t);
    }
  }
  const sharedAllRareTech = [];
  for (const t of profA.allTechIds) {
    if (profB.allTechIds.has(t) && (!techDf || (techDf.get(t) || 0) <= maxRareTechDf)) {
      sharedAllRareTech.push(t);
    }
  }
  const ultraStrongHeadTech = sharedHeadRareTech.filter(
    (t) => (/[-_]/.test(t) || t.length >= 10) && (!techDf || (techDf.get(t) || 0) <= 2),
  );

  let rareBodySharedCount = 0;
  if (tokenDf) {
    const [small, large] =
      profA.bodyTokens.size <= profB.bodyTokens.size
        ? [profA.bodyTokens, profB.bodyTokens]
        : [profB.bodyTokens, profA.bodyTokens];
    for (const tok of small) {
      if (large.has(tok) && (tokenDf.get(tok) || 0) <= maxRareBodyDf) {
        rareBodySharedCount++;
      }
    }
  }

  // Channel 1: High title overlap + substantive body intersection (cross-scope enabled)
  const chTitleHighOverlap =
    titleMetrics.intersection >= 3 &&
    titleMetrics.overlap >= 0.65 &&
    (bodyMetrics.intersection >= 15 || bodyMetrics.overlap >= 0.3);

  // Channel 2: Rare strong technical identifier co-occurrence (cross-scope & cross-kind enabled)
  const chRareTechCooccur =
    (sharedTitleRareTech.length >= 1 && bodyMetrics.overlap >= 0.2 && (rareBodySharedCount >= 8 || bodyMetrics.intersection >= 15)) ||
    (sharedAllRareTech.length >= 2 && bodyMetrics.overlap >= 0.28 && (rareBodySharedCount >= 10 || bodyMetrics.intersection >= 18)) ||
    (ultraStrongHeadTech.length >= 1 && bodyMetrics.overlap >= 0.25 && (titleMetrics.overlap >= 0.18 || rareBodySharedCount >= 12));

  // Channel 3: Same-scope & same-kind paraphrased Chinese duplicate with dense rare-token overlap
  const chSameScopeRare =
    sameScope &&
    sameKind &&
    titleMetrics.intersection >= 3 &&
    titleMetrics.overlap >= 0.2 &&
    bodyMetrics.overlap >= 0.26 &&
    rareBodySharedCount >= 12;

  if (chTitleHighOverlap || chRareTechCooccur || chSameScopeRare) {
    const sim = Math.max(
      bodyMetrics.jaccard,
      bodyMetrics.overlap * 0.9,
      titleMetrics.overlap * 0.85,
      chRareTechCooccur ? 0.78 : 0,
      chSameScopeRare ? Math.min(0.85, 0.58 + rareBodySharedCount * 0.015) : 0,
    );
    return { matched: true, score: Math.min(0.98, Math.round(sim * 1000) / 1000) };
  }

  // Channel 4: Classic lexical jaccard / overlap (short-to-medium notes)
  if (sameScope) {
    const matched =
      (bodyMetrics.intersection >= 3 && bodyMetrics.jaccard >= 0.42) ||
      (titleMetrics.intersection >= 2 && titleMetrics.overlap >= 0.6 && bodyMetrics.overlap >= 0.42) ||
      (sameKind && kwMetrics.intersection >= 2 && bodyMetrics.overlap >= 0.42 && bodyMetrics.intersection >= 4) ||
      (bodyMetrics.intersection >= 5 && bodyMetrics.overlap >= 0.58);
    if (!matched) return { matched: false, score: 0 };
    const sim = Math.max(bodyMetrics.jaccard, bodyMetrics.overlap * 0.85, titleMetrics.jaccard);
    return { matched: true, score: Math.min(1, Math.round(sim * 1000) / 1000) };
  }

  // Cross-scope classic fallback requires tighter similarity and compatible kind
  const compatibleKind =
    sameKind ||
    (["preference", "workflow", "pitfall"].includes(a.kind) && ["preference", "workflow", "pitfall"].includes(b.kind));
  if (!compatibleKind) return { matched: false, score: 0 };

  const crossMatched =
    (bodyMetrics.intersection >= 4 && bodyMetrics.jaccard >= 0.5) ||
    (titleMetrics.intersection >= 3 && titleMetrics.jaccard >= 0.55 && bodyMetrics.overlap >= 0.5) ||
    (sameKind && kwMetrics.intersection >= 3 && bodyMetrics.overlap >= 0.55 && bodyMetrics.intersection >= 5);
  if (!crossMatched) return { matched: false, score: 0 };
  const sim = Math.max(bodyMetrics.jaccard, titleMetrics.jaccard);
  return { matched: true, score: Math.min(1, Math.round(sim * 1000) / 1000) };
}

function rankClusterMember(m) {
  const isPatch = INCREMENTAL_PATCH_PREFIX_RE.test(String(m.content || "")) ? 1 : 0;
  return {
    pinned: m.pinned ? 1 : 0,
    active: m.status === "active" ? 1 : 0,
    notPatch: isPatch ? 0 : 1,
    confidence: Number(m.confidence ?? 0.8),
    contentLen: String(m.content || "").length,
    updatedAt: Number(m.updatedAt || 0),
  };
}

function compareClusterMembers(a, b) {
  const ra = rankClusterMember(a);
  const rb = rankClusterMember(b);
  return (
    rb.pinned - ra.pinned ||
    rb.active - ra.active ||
    rb.notPatch - ra.notPatch ||
    rb.confidence - ra.confidence ||
    rb.contentLen - ra.contentLen ||
    rb.updatedAt - ra.updatedAt ||
    String(a.id).localeCompare(String(b.id))
  );
}

function synthesizeMergedDraft(members) {
  const sorted = [...members].sort(compareClusterMembers);
  const primary = sorted[0];

  // Majority kind (tie-break to primary)
  const kindCounts = new Map();
  for (const m of sorted) {
    const k = MEMORY_KINDS.includes(m.kind) ? m.kind : "pitfall";
    kindCounts.set(k, (kindCounts.get(k) || 0) + 1);
  }
  let kind = primary.kind || "pitfall";
  let bestKindCount = 0;
  for (const [k, count] of kindCounts.entries()) {
    if (count > bestKindCount || (count === bestKindCount && k === primary.kind)) {
      kind = k;
      bestKindCount = count;
    }
  }

  // Scope & repoKey resolution
  const uniqueScopes = new Set(sorted.map((m) => `${m.scope}:${String(m.repoKey || "").toLowerCase()}`));
  let scope = primary.scope || "global";
  let repoKey = scope === "repo" ? primary.repoKey || "" : "";
  if (uniqueScopes.size > 1) {
    const globalCount = sorted.filter((m) => m.scope === "global").length;
    if (kind === "preference" || globalCount > sorted.length / 2) {
      scope = "global";
      repoKey = "";
    }
  }
  if (scope === "repo" && !repoKey) {
    const withRepo = sorted.find((m) => m.repoKey);
    if (withRepo) {
      repoKey = withRepo.repoKey;
    } else {
      scope = "global";
      repoKey = "";
    }
  }

  // Roles union
  const roleSet = new Set();
  for (const m of sorted) {
    for (const r of Array.isArray(m.roles) ? m.roles : ["all"]) {
      const clean = String(r || "").trim().toLowerCase();
      if (MEMORY_ROLES.includes(clean)) roleSet.add(clean);
    }
  }
  const roles = roleSet.size === 0 || roleSet.has("all") ? ["all"] : [...roleSet];

  // Pinned & highest confidence
  const pinned = sorted.some((m) => Boolean(m.pinned));
  const maxConf = Math.max(...sorted.map((m) => Number(m.confidence ?? 0.8)));
  const confidence = Math.max(0.5, Math.min(1, maxConf));

  // Deduplicated tags & antiPatterns
  const tags = [];
  const tagSeen = new Set();
  for (const m of sorted) {
    for (const t of Array.isArray(m.tags) ? m.tags : []) {
      const clean = String(t || "").trim();
      if (!clean) continue;
      const k = clean.toLowerCase();
      if (tagSeen.has(k)) continue;
      tagSeen.add(k);
      tags.push(clean);
      if (tags.length >= 16) break;
    }
    if (tags.length >= 16) break;
  }

  const antiPatterns = [];
  const antiSeen = new Set();
  for (const m of sorted) {
    for (const a of Array.isArray(m.antiPatterns) ? m.antiPatterns : []) {
      const clean = String(a || "").trim();
      if (!clean) continue;
      const k = clean.toLowerCase();
      if (antiSeen.has(k)) continue;
      antiSeen.add(k);
      antiPatterns.push(clean);
      if (antiPatterns.length >= 10) break;
    }
    if (antiPatterns.length >= 10) break;
  }

  // Clean title & summary (never inherit residual "补充：…" patch prefixes)
  const titleSource =
    sorted.find((m) => m.title && !SUMMARY_PATCH_PREFIX_RE.test(String(m.title)) && !INCREMENTAL_PATCH_PREFIX_RE.test(String(m.title))) ||
    primary;
  const title = String(titleSource.title || primary.title || "").trim().slice(0, 160);

  const summarySource =
    sorted.find((m) => m.summary && !hasResidualPatchSummary(m)) || null;
  const summary = summarySource
    ? String(summarySource.summary).trim().slice(0, 360)
    : buildCleanSummarySuggestion(primary);

  // Clean trigger (prefer longest substantive trigger)
  const triggers = sorted
    .map((m) => String(m.trigger || "").trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const trigger = (triggers[0] || "").slice(0, 240);

  // Cleanly merge non-redundant lines of content
  const keptLines = [];
  const keptNorms = [];
  const keptTokenSets = [];

  const appendContentLines = (rawContent) => {
    const cleaned = stripIncrementalPrefix(rawContent);
    if (!cleaned) return;
    const rawLines = cleaned
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    for (const line of rawLines) {
      const norm = normalizeLineForDedupe(line);
      if (!norm) continue;
      if (keptNorms.some((existing) => existing === norm || (norm.length >= 8 && existing.includes(norm)))) {
        continue;
      }
      const toks = extractFilteredTokenSet(line);
      if (
        toks.size >= 3 &&
        keptTokenSets.some((existingToks) => computeTokenSetMetrics(toks, existingToks).overlap >= 0.68)
      ) {
        continue;
      }
      keptLines.push(line);
      keptNorms.push(norm);
      if (toks.size > 0) keptTokenSets.push(toks);
    }
  };

  for (const m of sorted) {
    appendContentLines(m.content || m.summary || "");
  }
  const content = (keptLines.join("\n") || primary.content || summary).slice(0, 7500);

  return {
    primaryId: primary.id,
    draft: {
      kind,
      scope,
      repoKey,
      roles,
      title,
      summary,
      trigger,
      content,
      antiPatterns,
      tags,
      pinned,
      confidence: Math.round(confidence * 100) / 100,
      status: "active",
    },
  };
}

function isLikelyTempRoot(dirPath) {
  if (!dirPath) return true;
  const resolved = path.resolve(dirPath);
  const normalized = resolved.replace(/\\/g, "/");
  const lowerPath = normalized.toLowerCase();
  const tmpRoots = [path.resolve(os.tmpdir()), "/tmp", "/private/tmp", "/var/folders"];
  for (const t of tmpRoots) {
    const tNorm = t.replace(/\\/g, "/").toLowerCase();
    if (lowerPath === tNorm || lowerPath.startsWith(`${tNorm}/`)) return true;
  }
  const segments = normalized.split("/").filter(Boolean);
  for (const seg of segments) {
    const s = seg.toLowerCase();
    if (
      s === ".dev-runtime" ||
      s === "tmp" ||
      s === "temp" ||
      s.startsWith("qa-") ||
      s.startsWith("tmp-") ||
      s.startsWith("temp-") ||
      s.includes(".tmp") ||
      /^wb-.*(?:qa|test|tmp)/i.test(s) ||
      /^workbench-memory-.*-test-/.test(s)
    ) {
      return true;
    }
  }
  return false;
}

function collectKnownRepos(memoryStore, repoMap = {}, scannedItems = []) {
  const combinedRepoMap = {
    ...(memoryStore?.repoMap && typeof memoryStore.repoMap === "object" ? memoryStore.repoMap : {}),
    ...(repoMap && typeof repoMap === "object" ? repoMap : {}),
  };
  const known = new Map(); // lower -> canonical

  const registerRepo = (name) => {
    const clean = String(name || "").trim();
    if (!clean || clean.length < 3) return;
    const lower = clean.toLowerCase();
    if (!known.has(lower)) known.set(lower, clean);
  };

  for (const k of Object.keys(combinedRepoMap)) {
    registerRepo(k);
  }

  let workbenchRepoKey = "";
  if (memoryStore?.rootDir && !isLikelyTempRoot(memoryStore.rootDir)) {
    const resolvedRoot = path.resolve(memoryStore.rootDir);
    const hasGitDir = (() => {
      try {
        return fs.existsSync(path.join(resolvedRoot, ".git"));
      } catch {
        return false;
      }
    })();
    const matchesRepoMapPath = Object.values(combinedRepoMap).some((p) => {
      if (!p || typeof p !== "string") return false;
      const r = path.resolve(p);
      return resolvedRoot === r || resolvedRoot.startsWith(`${r}${path.sep}`);
    });
    if (hasGitDir || matchesRepoMapPath) {
      const inferred = normalizeRepoKey(resolvedRoot, combinedRepoMap);
      if (inferred && inferred.length >= 3) {
        workbenchRepoKey = inferred;
        registerRepo(inferred);
      }
    }
  }

  for (const it of scannedItems) {
    if (it?.repoKey) registerRepo(it.repoKey);
  }
  if (typeof memoryStore?.getIndexEntries === "function") {
    for (const ent of memoryStore.getIndexEntries()) {
      if (ent?.repoKey) registerRepo(ent.repoKey);
    }
  }

  // Fallback: infer workbenchRepoKey from existing memories referencing workbench codebase markers
  if (!workbenchRepoKey && scannedItems.length > 0) {
    const statsByRepo = new Map(); // repo -> { markerItems, totalItems, totalHits }
    for (const it of scannedItems) {
      if (it?.scope !== "repo" || !it?.repoKey) continue;
      const key = String(it.repoKey).trim();
      let st = statsByRepo.get(key);
      if (!st) {
        st = { markerItems: 0, totalItems: 0, totalHits: 0 };
        statsByRepo.set(key, st);
      }
      st.totalItems++;
      const text = `${it.title || ""}\n${it.summary || ""}\n${it.content || ""}`.toLowerCase();
      let hits = 0;
      for (const marker of WORKBENCH_CODEBASE_MARKERS) {
        if (text.includes(marker)) hits++;
      }
      if (hits > 0) {
        st.markerItems++;
        st.totalHits += hits;
      }
    }
    let bestRepo = "";
    let bestSt = { markerItems: 0, totalItems: 0, totalHits: 0 };
    for (const [repo, st] of statsByRepo.entries()) {
      if (st.markerItems === 0 || st.totalHits < 2) continue;
      const better =
        st.markerItems > bestSt.markerItems ||
        (st.markerItems === bestSt.markerItems && st.totalItems > bestSt.totalItems) ||
        (st.markerItems === bestSt.markerItems && st.totalItems === bestSt.totalItems && st.totalHits > bestSt.totalHits);
      if (better) {
        bestRepo = repo;
        bestSt = st;
      }
    }
    if (bestRepo) {
      workbenchRepoKey = bestRepo;
      registerRepo(bestRepo);
    }
  }

  return { known, workbenchRepoKey };
}

function countRepoMentionsInItem(item, repoName) {
  const cleanRepo = String(repoName || "").trim();
  if (!cleanRepo || cleanRepo.length < 3) return 0;
  const re = new RegExp(`(?:^|[^a-z0-9_-])${escapeRegExp(cleanRepo)}(?=$|[^a-z0-9_-])`, "gi");
  const countMatches = (text) => {
    if (!text) return 0;
    const m = String(text).match(re);
    return m ? m.length : 0;
  };

  let score = 0;
  score += Math.min(2, countMatches(item.title)) * 3;
  const tagsStr = Array.isArray(item.tags) ? item.tags.join(" ") : "";
  score += Math.min(2, countMatches(tagsStr)) * 3;
  score += Math.min(2, countMatches(item.trigger)) * 2;
  score += Math.min(5, countMatches(`${item.summary || ""}\n${item.content || ""}`));
  return score;
}

function hasSpeculativeWording(text) {
  const s = String(text || "");
  if (!SPECULATIVE_MARK_RE.test(s)) return false;
  const stripped = s.replace(NEGATED_SPECULATION_RE, "");
  return SPECULATIVE_MARK_RE.test(stripped);
}

function hasStrongSpeculativeWording(text) {
  const s = String(text || "");
  if (!SPECULATIVE_STRONG_RE.test(s)) return false;
  const stripped = s.replace(NEGATED_SPECULATION_RE, "");
  return SPECULATIVE_STRONG_RE.test(stripped);
}

function countConcreteImplDetails(text) {
  const s = String(text || "");
  const routes = new Set();
  for (const m of s.match(API_ROUTE_RE) || []) {
    routes.add(m.replace(/\s+/g, " ").trim().toLowerCase());
  }

  const funcCalls = new Set();
  for (const m of s.match(FUNC_CALL_RE) || []) {
    const fnName = m.replace(/\s*\(.*$/, "").trim().toLowerCase();
    if (fnName.length >= 4 && !IGNORED_CODE_IDS.has(fnName)) {
      funcCalls.add(fnName);
    }
  }

  const sourcePaths = new Set();
  for (const m of s.match(SOURCE_PATH_RE) || []) {
    sourcePaths.add(m.trim().toLowerCase());
  }

  const codeIds = new Set();
  for (const m of s.match(CAMEL_CODE_ID_RE) || []) {
    const low = m.toLowerCase();
    if (!IGNORED_CODE_IDS.has(low)) codeIds.add(low);
  }
  for (const m of s.match(SNAKE_CODE_ID_RE) || []) {
    const low = m.toLowerCase();
    if (!IGNORED_CODE_IDS.has(low)) codeIds.add(low);
  }

  const totalSet = new Set([...routes, ...funcCalls, ...sourcePaths, ...codeIds]);
  return {
    routeCount: routes.size,
    funcCallCount: funcCalls.size,
    sourcePathCount: sourcePaths.size,
    codeIdCount: codeIds.size,
    totalSymbols: totalSet.size,
    hasRoute: routes.size > 0,
    hasFuncCall: funcCalls.size > 0,
    hasSourcePath: sourcePaths.size > 0,
  };
}

function evaluateNoiseSignals(item) {
  const title = String(item.title || "").trim();
  const summary = String(item.summary || "").trim();
  const content = String(item.content || "").trim();
  const combined = `${title}\n${summary}\n${content}`;
  const confidence = Number(item.confidence ?? 0.8);
  const sourceType = String(item.sourceType || "manual");
  const status = String(item.status || "active");

  if (item.pinned) {
    return { isNoise: false, flagged: false, reasons: [] };
  }

  if (Number(item.flagCount || 0) > 0) {
    return {
      isNoise: true,
      flagged: true,
      reasons: [
        `已被纠偏标记 ${item.flagCount} 次${item.lastFlagReason ? `（${item.lastFlagReason}）` : ""}`,
      ],
      confidence: 0.92,
      severity: "high",
      defaultSelected: true,
    };
  }

  if (INCREMENTAL_PATCH_PREFIX_RE.test(content) && content.length < 180) {
    return {
      isNoise: true,
      flagged: false,
      reasons: ["属于残缺的「补充：…」增量补丁片段，缺乏独立上下文"],
      confidence: 0.88,
      severity: "high",
      defaultSelected: true,
    };
  }

  if (content.length < 18 && summary.length < 18) {
    return {
      isNoise: true,
      flagged: false,
      reasons: ["正文与摘要过短，缺乏可执行或可复用要点"],
      confidence: 0.86,
      severity: "high",
      defaultSelected: true,
    };
  }

  if (sourceType === "auto_distill" && confidence < 0.55) {
    return {
      isNoise: true,
      flagged: false,
      reasons: [`自动提炼置信度过低（${confidence.toFixed(2)}）`],
      confidence: 0.86,
      severity: "high",
      defaultSelected: true,
    };
  }

  // Strictly protect explicitly saved memories from heuristic noise archival
  if (sourceType === "agent_explicit") {
    return { isNoise: false, flagged: false, reasons: [] };
  }

  const isPending = status === "pending";
  const isAutoDistill = sourceType === "auto_distill";
  const looksReusableWorkflow =
    item.kind === "workflow" &&
    content.length >= 80 &&
    (REUSABLE_WORKFLOW_STEPS_RE.test(content) || Boolean(String(item.trigger || "").trim()));

  // Low-confidence / speculative unconfirmed items (pending or auto_distill)
  const isLowConf = confidence < 0.72;
  const hasSpeculative = hasSpeculativeWording(combined);
  const hasStrongSpeculative = hasStrongSpeculativeWording(combined);
  const specTraits = [];
  if (isPending || isAutoDistill) {
    const protectActiveCoreLowConf =
      !isPending && !hasSpeculative && (item.kind === "preference" || looksReusableWorkflow);
    if (!protectActiveCoreLowConf) {
      if (isLowConf) {
        specTraits.push(
          isPending
            ? `长期未确认且置信度偏低（${confidence.toFixed(2)} < 0.72）`
            : `自动提炼置信度偏低（${confidence.toFixed(2)} < 0.72）`,
        );
      }
      if (hasSpeculative) {
        specTraits.push("包含「推测/待验证」猜测性表述，缺乏实证依据");
      }
    }
  }

  // Manual (non-auto_distill) items only trigger archive on pending low-confidence / speculative cues
  if (!isAutoDistill) {
    if (specTraits.length === 0) {
      return { isNoise: false, flagged: false, reasons: [] };
    }
    const strongSpec = (isLowConf && hasSpeculative) || hasStrongSpeculative || (isPending && hasSpeculative) || confidence < 0.65;
    return {
      isNoise: true,
      flagged: false,
      reasons: specTraits,
      confidence: strongSpec ? 0.83 : 0.76,
      severity: "medium",
      defaultSelected: strongSpec,
    };
  }

  // Protect preferences and core multi-step reusable workflows from implementation-detail archival
  if (item.kind === "preference" || looksReusableWorkflow) {
    if (specTraits.length === 0) {
      return { isNoise: false, flagged: false, reasons: [] };
    }
    const strongSpec = (isLowConf && hasSpeculative) || hasStrongSpeculative || (isPending && hasSpeculative) || confidence < 0.62;
    return {
      isNoise: true,
      flagged: false,
      reasons: specTraits,
      confidence: strongSpec ? 0.82 : 0.75,
      severity: "medium",
      defaultSelected: strongSpec,
    };
  }

  // Implementation-detail / one-off bugfix / review-log heuristics for auto_distill items
  const hardTraits = [];
  const softTraits = [];

  const hasPrProgress = PR_PROGRESS_NOISE_RE.test(combined);
  if (hasPrProgress) {
    hardTraits.push("包含一次性 PR/MR 编号、批次进度或测试数量流水");
  }

  CSS_MICRO_NOISE_RE.lastIndex = 0;
  const cssMatches = combined.match(CSS_MICRO_NOISE_RE) || [];
  if (cssMatches.length >= 2) {
    hardTraits.push("包含具体 CSS 像素/局部样式属性细节");
  }

  const hasImplDetail = IMPL_DETAIL_NOISE_RE.test(combined);
  if (hasImplDetail) {
    hardTraits.push("描述单次需求的组件 props/临时字段或代码实现边界");
  }

  const hasFileLineRef = FILE_LINE_REF_RE.test(combined);
  if (hasFileLineRef) {
    hardTraits.push("硬编码具体源码行号，随代码演进极易失效");
  }

  const hasCrossRepoReuse = CROSS_REPO_REUSE_RE.test(combined);
  const hasLowReuseTitle = LOW_REUSE_TITLE_RE.test(title);
  if (hasLowReuseTitle && !hasCrossRepoReuse) {
    softTraits.push("标题带有单模块设计/接入边界/评审阻塞点等低复用特征");
  }

  const hasBugfixLog = BUGFIX_LOG_NOISE_RE.test(combined);
  if (hasBugfixLog && !hasCrossRepoReuse) {
    softTraits.push("偏单次已修 bugfix、接口入参出参调整或评审阻塞流水记录");
  }

  const implStats = countConcreteImplDetails(combined);
  const hasDenseImplDetails =
    !hasCrossRepoReuse &&
    (implStats.totalSymbols >= 5 ||
      (implStats.totalSymbols >= 4 && (implStats.hasRoute || implStats.hasFuncCall || implStats.hasSourcePath)) ||
      (implStats.routeCount >= 2 && implStats.totalSymbols >= 3));
  if (hasDenseImplDetails) {
    softTraits.push(
      `集中出现 ${implStats.totalSymbols} 处具体函数/字段/路由实现细节且缺乏跨仓复用特征`,
    );
  }

  const allTraits = [...specTraits, ...hardTraits, ...softTraits];

  if (item.kind === "workflow") {
    if (specTraits.length > 0) {
      const strongSpec =
        (isLowConf && hasSpeculative) ||
        hasStrongSpeculative ||
        (isPending && hasSpeculative) ||
        confidence < 0.62 ||
        hardTraits.length >= 1;
      return {
        isNoise: true,
        flagged: false,
        reasons: allTraits,
        confidence: strongSpec ? 0.83 : 0.76,
        severity: "medium",
        defaultSelected: strongSpec,
      };
    }
    const triggerWorkflowNoise = allTraits.length >= 2 && confidence < 0.82;
    if (!triggerWorkflowNoise) {
      return { isNoise: false, flagged: false, reasons: [] };
    }
    const isHard = hardTraits.length >= 2;
    return {
      isNoise: true,
      flagged: false,
      reasons: allTraits,
      confidence: isHard ? 0.82 : 0.75,
      severity: "medium",
      defaultSelected: isHard,
    };
  }

  const triggerHardNoise =
    hasPrProgress ||
    cssMatches.length >= 2 ||
    (hasImplDetail && (confidence < 0.9 || cssMatches.length >= 1 || hasFileLineRef)) ||
    (hasFileLineRef && confidence < 0.85) ||
    hardTraits.length >= 2;

  if (triggerHardNoise) {
    return {
      isNoise: true,
      flagged: false,
      reasons: allTraits,
      confidence: 0.84,
      severity: "medium",
      defaultSelected: true,
    };
  }

  if (specTraits.length > 0) {
    const strongSpec =
      (isLowConf && hasSpeculative) ||
      hasStrongSpeculative ||
      (isPending && hasSpeculative) ||
      confidence < 0.62 ||
      softTraits.length >= 1;
    return {
      isNoise: true,
      flagged: false,
      reasons: allTraits,
      confidence: strongSpec ? 0.83 : 0.76,
      severity: "medium",
      defaultSelected: strongSpec,
    };
  }

  // Protect high-confidence diagnostic pitfalls unless multiple low-reuse/bugfix cues are present
  const hasDiagnosticPitfallShape =
    item.kind === "pitfall" &&
    confidence >= 0.9 &&
    /症状/.test(combined) &&
    /根因/.test(combined) &&
    !hasLowReuseTitle &&
    !hasBugfixLog;
  if (hasDiagnosticPitfallShape && implStats.totalSymbols < 7) {
    return { isNoise: false, flagged: false, reasons: [] };
  }

  const triggerSoftNoise =
    (hasLowReuseTitle && !hasCrossRepoReuse) ||
    (hasDenseImplDetails && (hasBugfixLog || confidence < 0.88 || item.kind === "repo_knowledge")) ||
    (hasBugfixLog && !hasCrossRepoReuse && (implStats.totalSymbols >= 2 || confidence < 0.85)) ||
    softTraits.length >= 2;

  if (triggerSoftNoise) {
    const strongSoft = softTraits.length >= 2 && (isPending || confidence < 0.78);
    return {
      isNoise: true,
      flagged: false,
      reasons: allTraits,
      confidence: strongSoft ? 0.81 : 0.75,
      severity: "medium",
      defaultSelected: strongSoft,
    };
  }

  return {
    isNoise: false,
    flagged: false,
    reasons: [],
  };
}

function isHighValueApproveCandidate(item) {
  if (!item || item.status !== "pending") return false;
  if (Number(item.flagCount || 0) > 0) return false;
  const content = String(item.content || "").trim();
  if (content.length < 24 || INCREMENTAL_PATCH_PREFIX_RE.test(content)) return false;

  const noiseCheck = evaluateNoiseSignals(item);
  if (noiseCheck.isNoise) return false;

  const conf = Number(item.confidence ?? 0);
  const sourceType = String(item.sourceType || "manual");
  if (sourceType === "agent_explicit") return true;
  if (item.kind === "preference" && conf >= 0.88) return true;
  if (item.kind === "workflow" && conf >= 0.9) return true;
  return false;
}

function runHeuristicAnalysis(memoryStore, scannedItems, { repoMap = {} } = {}) {
  const proposals = [];
  const claimedIds = new Set();
  const itemById = new Map(scannedItems.map((it) => [it.id, it]));
  let seq = 1;

  const { known: knownRepos, workbenchRepoKey } = collectKnownRepos(memoryStore, repoMap, scannedItems);
  const knownRepoLowers = new Set(knownRepos.keys());

  // 1. Duplicate cluster detection (merge) with corpus-level rare token stats
  const profiles = scannedItems.map((item) => buildItemProfile(item, knownRepoLowers));
  const techDf = new Map();
  const tokenDf = new Map();
  for (const p of profiles) {
    for (const t of p.allTechIds) techDf.set(t, (techDf.get(t) || 0) + 1);
    for (const tok of p.bodyTokens) tokenDf.set(tok, (tokenDf.get(tok) || 0) + 1);
  }
  const corpusStats = { totalDocs: profiles.length, techDf, tokenDf };

  const n = profiles.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x) => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    let cur = x;
    while (parent[cur] !== r) {
      const next = parent[cur];
      parent[cur] = r;
      cur = next;
    }
    return r;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const pairMaxSim = new Map(); // clusterRoot -> max sim
  const pairScores = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const res = computePairSimilarity(profiles[i], profiles[j], corpusStats);
      if (res.matched) {
        union(i, j);
        pairScores.push({ i, j, score: res.score });
      }
    }
  }

  const clusters = new Map();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    let bucket = clusters.get(root);
    if (!bucket) {
      bucket = [];
      clusters.set(root, bucket);
    }
    bucket.push(profiles[i].item);
  }
  for (const edge of pairScores) {
    const root = find(edge.i);
    pairMaxSim.set(root, Math.max(pairMaxSim.get(root) || 0, edge.score));
  }

  for (const [root, members] of clusters.entries()) {
    if (members.length < 2) continue;
    const { primaryId, draft } = synthesizeMergedDraft(members);
    const orderedIds = [primaryId, ...members.filter((m) => m.id !== primaryId).map((m) => m.id)];
    const maxSim = pairMaxSim.get(root) || 0.5;
    for (const id of orderedIds) claimedIds.add(id);

    const anyResidualSummary = members.some((m) => hasResidualPatchSummary(m));
    const mergeConf = Math.min(0.96, Math.max(0.78, Math.round((0.55 + maxSim * 0.42) * 100) / 100));
    const reasonParts = [
      `检测到 ${members.length} 条高度重叠记忆（最高相似度 ${Math.round(maxSim * 100)}%），建议整合为 1 条规范记忆并归档重复副本。`,
    ];
    if (anyResidualSummary) {
      reasonParts.push("已同步清理原条目中残留的「补充：…」历史补丁摘要前缀。");
    }

    proposals.push(
      enrichProposalContract(
        {
          id: `prop_merge_${seq++}`,
          type: "merge",
          targetIds: orderedIds,
          primaryId,
          title: `合并 ${members.length} 条重复记忆：${truncateLine(draft.title, 48)}`,
          reason: reasonParts.join(""),
          confidence: mergeConf,
          mergedDraft: draft,
          items: orderedIds.map((id) => makeItemPreview(members.find((m) => m.id === id))),
          source: "heuristic",
        },
        itemById,
      ),
    );
  }

  // 2. One-off implementation noise / broken / flagged outdated detection (archive)
  for (const item of scannedItems) {
    if (claimedIds.has(item.id)) continue;
    if (item.pinned) continue; // Never auto-propose archiving user-pinned items
    const check = evaluateNoiseSignals(item);
    if (!check.isNoise) continue;

    claimedIds.add(item.id);
    const residualHint = hasResidualPatchSummary(item) ? "；另检测到摘要含历史补丁前缀「补充：…」" : "";
    const archiveConfidence = Number.isFinite(Number(check.confidence))
      ? Number(check.confidence)
      : check.flagged
        ? 0.92
        : 0.84;
    const archiveSeverity = check.severity || (check.flagged ? "high" : undefined);
    const archiveDefaultSelected =
      typeof check.defaultSelected === "boolean" ? check.defaultSelected : undefined;
    const reasonText = check.flagged
      ? `${check.reasons[0]}${residualHint}，可能已过时或与当前代码事实冲突，建议归档。`
      : archiveDefaultSelected === false
        ? `疑似单模块实现细节或低置信条目（${check.reasons.join("；")}${residualHint}），默认未勾选，确认无跨对话复用价值后可勾选归档。`
        : `低复用/噪音记忆（${check.reasons.join("；")}${residualHint}），跨对话复用价值低，建议归档清理。`;

    proposals.push(
      enrichProposalContract(
        {
          id: `prop_archive_${seq++}`,
          type: "archive",
          targetIds: [item.id],
          title: `归档低价值/过期记忆：${truncateLine(item.title, 48)}`,
          reason: reasonText,
          confidence: archiveConfidence,
          severity: archiveSeverity,
          ...(archiveDefaultSelected !== undefined ? { defaultSelected: archiveDefaultSelected } : {}),
          items: [makeItemPreview(item)],
          source: "heuristic",
        },
        itemById,
      ),
    );
  }

  // 3. Cross-repo misclassification detection (fix_scope) — skips items already claimed by merge/archive
  for (const item of scannedItems) {
    if (claimedIds.has(item.id)) continue;
    if (item.scope !== "repo" || !item.repoKey) continue;

    const currentLower = String(item.repoKey).toLowerCase();
    const currentScore = countRepoMentionsInItem(item, item.repoKey);
    const fullLower = `${item.title || ""}\n${item.summary || ""}\n${item.trigger || ""}\n${item.content || ""}\n${(item.tags || []).join(" ")}`.toLowerCase();

    let workbenchMarkerHits = 0;
    for (const marker of WORKBENCH_CODEBASE_MARKERS) {
      if (fullLower.includes(marker)) workbenchMarkerHits++;
    }

    let bestOther = { repoKey: "", score: 0 };
    for (const [otherLower, canonicalRepo] of knownRepos.entries()) {
      if (otherLower === currentLower) continue;
      let score = countRepoMentionsInItem(item, canonicalRepo);
      if (workbenchRepoKey && otherLower === workbenchRepoKey.toLowerCase() && currentScore === 0 && workbenchMarkerHits >= 2) {
        score += 4;
      }
      if (score > bestOther.score) {
        bestOther = { repoKey: canonicalRepo, score };
      }
    }

    const residualSummary = hasResidualPatchSummary(item);
    const cleanSummary = residualSummary ? buildCleanSummarySuggestion(item) : "";
    const residualNote = residualSummary ? "（另检测到摘要含历史补丁前缀「补充：…」，建议同步整洁摘要）" : "";

    if ((currentScore === 0 && bestOther.score >= 2) || (bestOther.score >= 4 && bestOther.score >= currentScore * 3)) {
      claimedIds.add(item.id);
      proposals.push(
        enrichProposalContract(
          {
            id: `prop_scope_${seq++}`,
            type: "fix_scope",
            targetIds: [item.id],
            title: `修正归属仓库：${item.repoKey} → ${bestOther.repoKey}`,
            reason: `当前标记为仓库「${item.repoKey}」，但正文与标签主要指向「${bestOther.repoKey}」，建议修正作用域避免跨仓误注或漏召回。${residualNote}`,
            confidence: currentScore === 0 ? 0.9 : 0.82,
            currentScope: item.scope,
            currentRepoKey: item.repoKey,
            suggestedScope: "repo",
            suggestedRepoKey: bestOther.repoKey,
            ...(cleanSummary ? { cleanSummary, hasResidualPatchSummary: true } : {}),
            items: [makeItemPreview(item)],
            source: "heuristic",
          },
          itemById,
        ),
      );
      continue;
    }

    if (
      currentScore === 0 &&
      bestOther.score === 0 &&
      item.kind === "preference" &&
      UNIVERSAL_PREFERENCE_RE.test(fullLower)
    ) {
      claimedIds.add(item.id);
      proposals.push(
        enrichProposalContract(
          {
            id: `prop_scope_${seq++}`,
            type: "fix_scope",
            targetIds: [item.id],
            title: `修正为全局偏好：${truncateLine(item.title, 44)}`,
            reason: `当前归属在仓库「${item.repoKey}」下，但内容表达跨仓库通用偏好且未提及该仓库，建议调整为 global 作用域。${residualNote}`,
            confidence: 0.85,
            currentScope: item.scope,
            currentRepoKey: item.repoKey,
            suggestedScope: "global",
            suggestedRepoKey: "",
            ...(cleanSummary ? { cleanSummary, hasResidualPatchSummary: true } : {}),
            items: [makeItemPreview(item)],
            source: "heuristic",
          },
          itemById,
        ),
      );
    }
  }

  // 4. High-quality pending promotion (approve) — strictly restrained, NEVER default-selected
  for (const item of scannedItems) {
    if (claimedIds.has(item.id)) continue;
    if (!isHighValueApproveCandidate(item)) continue;

    claimedIds.add(item.id);
    const conf = Number(item.confidence ?? 0);
    const sourceType = String(item.sourceType || "manual");
    const kindLabel = KIND_LABELS[item.kind] || item.kind;
    const residualSummary = hasResidualPatchSummary(item);
    const cleanSummary = residualSummary ? buildCleanSummarySuggestion(item) : "";
    const residualNote = residualSummary
      ? "（检测到摘要残留历史补丁前缀「补充：…」，采纳时将同步替换为整洁摘要）"
      : "";
    const sourceNote = sourceType === "agent_explicit" ? "显式保存 · " : "";

    proposals.push(
      enrichProposalContract(
        {
          id: `prop_approve_${seq++}`,
          type: "approve",
          targetIds: [item.id],
          title: `采纳高价值待审${kindLabel}：${truncateLine(item.title, 42)}`,
          reason: `高价值待审${kindLabel}（${sourceNote}置信度 ${conf.toFixed(2)}），无噪音或重复冲突且具备跨对话复用价值；默认不勾选，如需生效请手动勾选确认。${residualNote}`,
          confidence: Math.min(0.95, Math.max(0.78, conf)),
          defaultSelected: false,
          ...(cleanSummary ? { cleanSummary, hasResidualPatchSummary: true } : {}),
          items: [makeItemPreview(item)],
          source: "heuristic",
        },
        itemById,
      ),
    );
  }

  return proposals;
}

function buildHygieneLlmPrompt(scannedItems, heuristicProposals) {
  const refToId = new Map();
  const idToRef = new Map();
  const catalogLines = scannedItems.map((m, idx) => {
    const ref = `#${idx + 1}`;
    refToId.set(ref, m.id);
    idToRef.set(m.id, ref);
    const scopeTag = m.scope === "repo" && m.repoKey ? `repo:${m.repoKey}` : "global";
    const flags = m.flagCount > 0 ? ` | flagged=${m.flagCount}` : "";
    const tagsTag = Array.isArray(m.tags) && m.tags.length > 0 ? ` [${m.tags.slice(0, 5).join(",")}]` : "";
    return [
      `- ${ref} (${m.status}${m.pinned ? ",置顶" : ""} · ${m.kind} · ${scopeTag} · conf=${Number(m.confidence ?? 0.8).toFixed(2)} · src=${m.sourceType || "manual"}${flags})`,
      `  标题: ${truncateLine(m.title, 80)}`,
      `  摘要: ${truncateLine(m.summary, 120)}${tagsTag}`,
      `  正文节选: ${truncateLine(m.content, 200)}`,
    ].join("\n");
  });

  const clueLines =
    heuristicProposals.length > 0
      ? heuristicProposals.map((p) => {
          const refs = (p.targetIds || []).map((id) => idToRef.get(id) || id).join(", ");
          return `- [${p.type}] ${refs}：${p.reason}`;
        })
      : ["（规则预检未发现明显异常）"];

  const prompt = [
    "你是长期记忆库体检与精炼专家，负责审核当前全部活跃/待审长期记忆，产出高质量清理与整合提案（merge / archive / fix_scope / approve）。",
    "",
    "【体检准则】",
    "1. merge：将主题高度重叠或互相补充的 2 条及以上记忆合并为 1 条结构完整、自包含的规范记忆（mergedDraft 必须包含完整标题、摘要、正文与标签，严禁写「补充：…」增量补丁，保留 pinned 与最高置信度）。",
    "2. archive：识别一次性实现细节（具体组件 props / CSS 像素 / 临时字段 / 单模块接口参数与函数细节 / 已修 bugfix 流水 / 单次 PR 评审阻塞点）、低置信度（<0.72）或含「推测」「待验证」的未确认猜测条目、残缺补丁或被纠偏过时的记忆并建议归档（灰区条目设 defaultSelected: false，明确过时或明显噪音设 defaultSelected: true）。严禁建议归档用户置顶（置顶）记忆，并谨慎保护显式保存（agent_explicit）记忆与核心多步工作流。",
    "3. fix_scope：识别归属仓库错标（正文/标签明显指向另一仓库，或实际是跨仓库通用偏好）的记忆，给出正确的 suggestedScope / suggestedRepoKey。",
    "4. approve：保持高度克制，绝不批量将普通 auto_distill 待审升级进 active；仅对极少数超高价值待审候选（sourceType=agent_explicit，或 preference 且 conf>=0.88，或 workflow 且 conf>=0.90）才可提出 approve，且 defaultSelected 一律为 false。",
    "5. 所有目标引用必须使用目录中的短编号 targetRefs（如 [\"#1\", \"#3\"]）。没有问题的高质量记忆不要输出提案。",
    "",
    "【规则预检线索（供参考核验与精炼）】",
    ...clueLines,
    "",
    "【当前记忆库目录（#1 ~ #" + scannedItems.length + "）】",
    ...catalogLines,
    "",
    "请严格按 JSON Schema 输出结构化 JSON，不要输出额外解释文本。",
  ].join("\n");

  return { prompt, refToId };
}

function resolveRefList(refs = [], refToId, itemById) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(refs) ? refs : []) {
    const s = String(raw || "").trim();
    if (!s) continue;
    let resolved = "";
    const normRef = s.startsWith("#") ? s : /^\d+$/.test(s) ? `#${s}` : s;
    if (refToId.has(normRef)) {
      resolved = refToId.get(normRef);
    } else if (itemById.has(s)) {
      resolved = s;
    }
    if (resolved && !seen.has(resolved) && itemById.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  }
  return out;
}

function mergeHeuristicAndLlmProposals(heuristicProposals, llmRawProposals, { refToId, itemById }) {
  const refined = [];
  const llmClaimedIds = new Set();
  let seq = 1;

  for (const raw of Array.isArray(llmRawProposals) ? llmRawProposals : []) {
    if (!raw || typeof raw !== "object") continue;
    const type = String(raw.type || "").trim().toLowerCase();
    if (!["merge", "archive", "fix_scope", "approve"].includes(type)) continue;

    const targetIds = resolveRefList(raw.targetRefs || raw.targetIds, refToId, itemById);
    if (targetIds.length === 0) continue;
    if (type === "merge" && targetIds.length < 2) continue;

    const targetItems = targetIds.map((id) => itemById.get(id)).filter(Boolean);
    if (targetItems.length !== targetIds.length) continue;

    // Never allow LLM to propose archiving user-pinned items
    if (type === "archive" && targetItems.some((it) => it.pinned)) continue;

    // Avoid overlapping proposals on the same item
    if (targetIds.some((id) => llmClaimedIds.has(id))) continue;

    const reason = String(raw.reason || "").trim() || "LLM 体检建议";
    const confidence = Number.isFinite(Number(raw.confidence))
      ? Math.max(0.5, Math.min(1, Number(raw.confidence)))
      : 0.85;

    if (type === "merge") {
      const base = synthesizeMergedDraft(targetItems);
      const llmDraft = raw.mergedDraft && typeof raw.mergedDraft === "object" ? raw.mergedDraft : {};
      const nextKind = MEMORY_KINDS.includes(String(llmDraft.kind || "").toLowerCase())
        ? String(llmDraft.kind).toLowerCase()
        : base.draft.kind;
      const nextScope = MEMORY_SCOPES.includes(String(llmDraft.scope || "").toLowerCase())
        ? String(llmDraft.scope).toLowerCase()
        : base.draft.scope;
      const nextRepoKey =
        nextScope === "repo" ? String(llmDraft.repoKey || base.draft.repoKey || "").trim() : "";
      const rawContent = String(llmDraft.content || "").trim();
      const safeContent =
        rawContent && !INCREMENTAL_PATCH_PREFIX_RE.test(rawContent) ? rawContent : base.draft.content;
      const mergedDraft = {
        ...base.draft,
        kind: nextKind,
        scope: nextScope === "repo" && nextRepoKey ? "repo" : "global",
        repoKey: nextScope === "repo" && nextRepoKey ? nextRepoKey : "",
        roles:
          Array.isArray(llmDraft.roles) && llmDraft.roles.length > 0 ? llmDraft.roles : base.draft.roles,
        title: String(llmDraft.title || "").trim() || base.draft.title,
        summary: String(llmDraft.summary || "").trim() || base.draft.summary,
        trigger: String(llmDraft.trigger || "").trim() || base.draft.trigger,
        content: safeContent,
        antiPatterns:
          Array.isArray(llmDraft.antiPatterns) && llmDraft.antiPatterns.length > 0
            ? llmDraft.antiPatterns
            : base.draft.antiPatterns,
        tags:
          Array.isArray(llmDraft.tags) && llmDraft.tags.length > 0 ? llmDraft.tags : base.draft.tags,
        pinned: Boolean(llmDraft.pinned ?? base.draft.pinned),
        confidence: Math.max(base.draft.confidence, Number(llmDraft.confidence || 0)),
        status: "active",
      };
      for (const id of targetIds) llmClaimedIds.add(id);
      refined.push(
        enrichProposalContract(
          {
            id: `prop_merge_${seq++}`,
            type: "merge",
            targetIds,
            primaryId: base.primaryId,
            title: `合并 ${targetIds.length} 条重复记忆：${truncateLine(mergedDraft.title, 48)}`,
            reason,
            confidence,
            severity: raw.severity,
            defaultSelected: raw.defaultSelected,
            mergedDraft,
            items: targetItems.map(makeItemPreview),
            source: "llm",
          },
          itemById,
        ),
      );
    } else if (type === "fix_scope") {
      const primary = targetItems[0];
      const nextScope = MEMORY_SCOPES.includes(String(raw.suggestedScope || "").toLowerCase())
        ? String(raw.suggestedScope).toLowerCase()
        : "global";
      const nextRepoKey = nextScope === "repo" ? String(raw.suggestedRepoKey || "").trim() : "";
      if (nextScope === "repo" && !nextRepoKey) continue;
      if (primary.scope === nextScope && String(primary.repoKey || "").toLowerCase() === nextRepoKey.toLowerCase()) {
        continue;
      }
      for (const id of targetIds) llmClaimedIds.add(id);
      refined.push(
        enrichProposalContract(
          {
            id: `prop_scope_${seq++}`,
            type: "fix_scope",
            targetIds: [primary.id],
            title:
              nextScope === "global"
                ? `修正为全局记忆：${truncateLine(primary.title, 44)}`
                : `修正归属仓库：${primary.repoKey || "global"} → ${nextRepoKey}`,
            reason,
            confidence,
            severity: raw.severity,
            defaultSelected: raw.defaultSelected,
            currentScope: primary.scope,
            currentRepoKey: primary.repoKey || "",
            suggestedScope: nextScope,
            suggestedRepoKey: nextRepoKey,
            items: [makeItemPreview(primary)],
            source: "llm",
          },
          itemById,
        ),
      );
    } else if (type === "archive") {
      for (const id of targetIds) llmClaimedIds.add(id);
      refined.push(
        enrichProposalContract(
          {
            id: `prop_archive_${seq++}`,
            type: "archive",
            targetIds,
            title: `归档低价值/过期记忆：${truncateLine(targetItems[0].title, 48)}`,
            reason,
            confidence,
            severity: raw.severity,
            defaultSelected: raw.defaultSelected,
            items: targetItems.map(makeItemPreview),
            source: "llm",
          },
          itemById,
        ),
      );
    } else if (type === "approve") {
      const pendingTargets = targetItems.filter((it) => isHighValueApproveCandidate(it));
      if (pendingTargets.length === 0) continue;
      const pendingIds = pendingTargets.map((it) => it.id);
      for (const id of pendingIds) llmClaimedIds.add(id);
      refined.push(
        enrichProposalContract(
          {
            id: `prop_approve_${seq++}`,
            type: "approve",
            targetIds: pendingIds,
            title: `采纳高价值待审记忆：${truncateLine(pendingTargets[0].title, 44)}`,
            reason,
            confidence,
            severity: raw.severity,
            defaultSelected: false,
            items: pendingTargets.map(makeItemPreview),
            source: "llm",
          },
          itemById,
        ),
      );
    }
  }

  // Retain non-conflicting deterministic heuristic proposals that LLM did not cover
  for (const hp of heuristicProposals) {
    if ((hp.targetIds || []).some((id) => llmClaimedIds.has(id))) continue;
    for (const id of hp.targetIds || []) llmClaimedIds.add(id);
    refined.push(
      enrichProposalContract(
        {
          ...hp,
          id: `prop_${hp.type}_${seq++}`,
        },
        itemById,
      ),
    );
  }

  return refined;
}

function summarizeProposals(proposals, totalScanned) {
  const counts = { merge: 0, archive: 0, fix_scope: 0, approve: 0, keep: 0 };
  const touched = new Set();
  for (const p of proposals) {
    if (counts[p.type] !== undefined) counts[p.type]++;
    for (const id of p.targetIds || []) touched.add(id);
  }
  counts.keep = Math.max(0, totalScanned - touched.size);
  return counts;
}

const _backupDirCache = new Map(); // resolvedDir -> { dirMtimeMs, files: Map<name,{size,mtimeMs,backup}>, backups }
export function invalidateMemoryBackupCache(backupDir = "") {
  if (!backupDir) { _backupDirCache.clear(); return; }
  _backupDirCache.delete(path.resolve(String(backupDir)));
}
/** List existing hygiene backup snapshots (newest first), cached by dir mtimeMs and entry stats. */
export function listMemoryBackups(memoryStore, { backupDir = "" } = {}) {
  if (!memoryStore) return [];
  const resolvedDir = resolveBackupDir(memoryStore, backupDir);
  let dirStat;
  try { dirStat = fs.statSync(resolvedDir); } catch { _backupDirCache.delete(resolvedDir); return []; }
  const cached = _backupDirCache.get(resolvedDir);
  if (cached && cached.dirMtimeMs === dirStat.mtimeMs) {
    let unchanged = true;
    for (const [name, meta] of cached.files) {
      try {
        const st = fs.statSync(path.join(resolvedDir, name));
        if (st.size !== meta.size || st.mtimeMs !== meta.mtimeMs) { unchanged = false; break; }
      } catch { unchanged = false; break; }
    }
    if (unchanged) return cached.backups.map((b) => ({ ...b }));
  }
  let entries;
  try { entries = fs.readdirSync(resolvedDir, { withFileTypes: true }); } catch { _backupDirCache.delete(resolvedDir); return []; }
  const nextFiles = new Map();
  const backups = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith(".json") || ent.name.includes(".tmp")) continue;
    const stem = ent.name.slice(0, -5);
    if (!SAFE_BACKUP_ID_RE.test(stem)) continue;
    const fullPath = path.join(resolvedDir, ent.name);
    try {
      const stat = fs.statSync(fullPath);
      const prev = cached?.files.get(ent.name);
      if (prev && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs) {
        nextFiles.set(ent.name, prev);
        backups.push(prev.backup);
        continue;
      }
      const parsed = JSON.parse(fs.readFileSync(fullPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.items)) continue;
      const backup = { backupId: stem, createdAt: Number(parsed.createdAt || stat.mtimeMs || 0), rolledBackAt: Number(parsed.rolledBackAt || 0), itemCount: parsed.items.length, proposalsSummary: parsed.proposalsSummary || null, filePath: fullPath, sizeBytes: stat.size };
      nextFiles.set(ent.name, { size: stat.size, mtimeMs: stat.mtimeMs, backup });
      backups.push(backup);
    } catch { /* Skip malformed backup files */ }
  }
  backups.sort((a, b) => b.createdAt - a.createdAt || b.backupId.localeCompare(a.backupId));
  _backupDirCache.set(resolvedDir, { dirMtimeMs: dirStat.mtimeMs, files: nextFiles, backups });
  return backups.map((b) => ({ ...b }));
}

/**
 * Return the newest hygiene backup that has not yet been rolled back (or null).
 */
export function getLatestActiveBackup(memoryStore, { backupDir = "" } = {}) {
  const backups = listMemoryBackups(memoryStore, { backupDir });
  return backups.find((b) => !b.rolledBackAt) || null;
}

/**
 * Analyze stored memories and produce deterministic (or optional LLM-refined) hygiene proposals.
 */
export async function analyzeMemoryHygiene(
  memoryStore,
  {
    useLlm = false,
    runLlm = null,
    execAgy = null,
    agyBin = "agy",
    distillModel = "",
    repoMap = {},
    timeoutMs = 75000,
    backupDir = "",
  } = {},
) {
  if (!memoryStore) {
    throw new Error("analyzeMemoryHygiene requires memoryStore");
  }

  const analyzedAt = Date.now();
  const entries = memoryStore
    .getIndexEntries()
    .filter((e) => e && (e.status === "active" || e.status === "pending"))
    .sort(
      (a, b) =>
        Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
        (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0) ||
        String(a.id).localeCompare(String(b.id)),
    );
  const scannedItems = entries
    .map((e) => memoryStore.getMemory(e.id) || e)
    .filter(Boolean);
  const itemById = new Map(scannedItems.map((it) => [it.id, it]));

  const heuristicProposals = runHeuristicAnalysis(memoryStore, scannedItems, { repoMap });
  let finalProposals = heuristicProposals;
  let mode = "heuristic";

  if (useLlm && scannedItems.length > 0) {
    try {
      const { prompt, refToId } = buildHygieneLlmPrompt(scannedItems, heuristicProposals);
      let llmOut;
      if (typeof runLlm === "function") {
        const res = await runLlm(prompt, {
          model: distillModel,
          schema: HYGIENE_LLM_JSON_SCHEMA,
          timeoutMs,
        });
        llmOut = typeof res === "string" ? parseJsonObjectLoose(res) : res;
      } else {
        const execFn = execAgy || execAgyCli;
        const args = [
          "-p",
          prompt,
          "--output-format",
          "json",
          "--disable-slash-commands",
          "--json-schema",
          HYGIENE_LLM_JSON_SCHEMA,
          "--print-timeout",
          `${Math.max(15, Math.floor((Number(timeoutMs) || 75000) / 1000))}s`,
        ];
        if (distillModel) {
          args.push("--model", String(distillModel));
        }
        const res = await execFn(args, {
          agyBin: String(agyBin || "agy"),
          cwd: os.tmpdir(),
          timeoutMs: Number(timeoutMs) || 75000,
        });
        const parsedOuter = parseAgyJsonOutput(res.stdout);
        const convId = String(parsedOuter?.conversation_id || "").trim();
        if (convId) {
          execFn(["conversations", "clean", "--yes", convId], {
            agyBin: String(agyBin || "agy"),
            cwd: os.tmpdir(),
            timeoutMs: 15000,
          }).catch(() => {});
        }
        if (parsedOuter?.status && parsedOuter.status !== "SUCCESS") {
          throw new Error(parsedOuter.error || `agy hygiene failed with status=${parsedOuter.status}`);
        }
        const rawText = String(parsedOuter?.response ?? parsedOuter?.text ?? "").trim();
        llmOut = parseJsonObjectLoose(rawText);
      }

      if (llmOut && typeof llmOut === "object" && Array.isArray(llmOut.proposals)) {
        finalProposals = mergeHeuristicAndLlmProposals(heuristicProposals, llmOut.proposals, {
          refToId,
          itemById,
        });
        mode = "hybrid";
      }
    } catch (err) {
      memoryStore.logger?.warn?.(`[memory-hygiene] LLM refinement failed, falling back to heuristic: ${err.message}`);
      finalProposals = heuristicProposals;
      mode = "heuristic";
    }
  }

  const summary = summarizeProposals(finalProposals, scannedItems.length);
  const latestBackup = getLatestActiveBackup(memoryStore, { backupDir });
  const residualSummaryItems = scannedItems
    .filter((it) => hasResidualPatchSummary(it))
    .map((it) => ({
      id: it.id,
      title: it.title || "",
      summary: it.summary || "",
      suggestedSummary: buildCleanSummarySuggestion(it),
    }));

  return {
    ok: true,
    analyzedAt,
    mode,
    totalScanned: scannedItems.length,
    summary,
    proposals: finalProposals,
    residualSummaryItems,
    latestBackup,
  };
}

function createHygieneBackup(memoryStore, { backupDir = "", proposalsSummary = null } = {}) {
  memoryStore.flush?.();
  const resolvedDir = resolveBackupDir(memoryStore, backupDir);
  fs.mkdirSync(resolvedDir, { recursive: true });

  const createdAt = Date.now();
  const backupId = `hygiene_${createdAt}_${crypto.randomBytes(3).toString("hex")}`;
  const { fullPath } = validateAndResolveBackupPath(resolvedDir, backupId);

  const allItems = typeof memoryStore.getAllMemories === "function" ? memoryStore.getAllMemories() : memoryStore.getIndexEntries().map((e) => memoryStore.getMemory(e.id) || e).filter(Boolean);
  const indexSnapshot = typeof memoryStore._buildIndexPayload === "function" ? memoryStore._buildIndexPayload() : { version: 1, updatedAt: createdAt, items: memoryStore.getIndexEntries() };
  const snapshot = { version: 1, backupId, createdAt, itemCount: allItems.length, proposalsSummary, index: indexSnapshot, items: allItems };

  writeJsonAtomic(fullPath, snapshot, { skipMkdir: true });
  invalidateMemoryBackupCache(resolvedDir);
  return { backupId, backupPath: fullPath, createdAt, itemCount: allItems.length };
}

/**
 * Backup all memories atomically, then apply the approved hygiene proposals.
 */
export function applyMemoryHygieneProposals(memoryStore, proposals = [], { backupDir = "" } = {}) {
  if (!memoryStore) {
    throw new Error("applyMemoryHygieneProposals requires memoryStore");
  }
  const list = Array.isArray(proposals) ? proposals : [];

  const proposalsSummary = { merge: 0, archive: 0, fix_scope: 0, approve: 0 };
  for (const p of list) {
    const t = String(p?.type || p?.action || "").trim().toLowerCase();
    if (proposalsSummary[t] !== undefined) proposalsSummary[t]++;
  }

  const backup = createHygieneBackup(memoryStore, { backupDir, proposalsSummary });
  const details = [];
  let appliedCount = 0;
  const now = Date.now();

  for (const rawProp of list) {
    if (!rawProp || typeof rawProp !== "object") continue;
    const type = String(rawProp.type || rawProp.action || "").trim().toLowerCase();
    const targetIds = Array.isArray(rawProp.targetIds)
      ? [...new Set(rawProp.targetIds.map((id) => String(id || "").trim()).filter(Boolean))]
      : rawProp.targetId
        ? [String(rawProp.targetId).trim()]
        : [];

    if (targetIds.length === 0) {
      details.push({ type, ok: false, error: "missing_target_ids", targetIds: [] });
      continue;
    }

    try {
      if (type === "merge") {
        const targets = targetIds.map((id) => memoryStore.getMemory(id)).filter(Boolean);
        if (targets.length < 2) {
          details.push({ type: "merge", ok: false, error: "insufficient_targets", targetIds });
          continue;
        }
        const synthesized = synthesizeMergedDraft(targets);
        const primary =
          targets.find((t) => t.id === rawProp.primaryId) ||
          targets.find((t) => t.id === synthesized.primaryId) ||
          targets[0];
        const draftInput =
          rawProp.mergedDraft && typeof rawProp.mergedDraft === "object"
            ? { ...synthesized.draft, ...rawProp.mergedDraft }
            : synthesized.draft;

        const keptPinned = Boolean(
          draftInput.pinned !== undefined ? draftInput.pinned : targets.some((t) => Boolean(t.pinned)),
        );
        const keptRes = memoryStore.updateMemory(
          primary.id,
          {
            ...draftInput,
            status: "active",
            pinned: keptPinned,
          },
          {
            bumpVersion: true,
            preserveTagsIfEmpty: true,
            appendEvidence: {
              capturedAt: now,
              reason: `记忆体检合并（整合自 ${targets.map((t) => t.id).join(", ")}）`,
            },
          },
        );

        const supersededIds = [];
        for (const other of targets) {
          if (other.id === primary.id) continue;
          const supRes = memoryStore.updateMemory(
            other.id,
            {
              status: "superseded",
              pinned: false,
              supersededBy: primary.id,
            },
            {
              bumpVersion: true,
              appendEvidence: {
                capturedAt: now,
                reason: `记忆体检合并至 ${primary.id}`,
              },
            },
          );
          if (supRes?.memory) supersededIds.push(other.id);
        }

        if (keptRes?.memory) {
          appliedCount++;
          details.push({
            type: "merge",
            ok: true,
            keptId: primary.id,
            supersededIds,
            targetIds,
          });
        } else {
          details.push({ type: "merge", ok: false, error: "update_failed", targetIds });
        }
      } else if (type === "archive") {
        const archivedIds = [];
        for (const id of targetIds) {
          const res = memoryStore.updateMemory(
            id,
            { status: "archived", pinned: false },
            {
              bumpVersion: false,
              appendEvidence: {
                capturedAt: now,
                reason: `记忆体检归档：${String(rawProp.reason || "低复用或已过时").slice(0, 140)}`,
              },
            },
          );
          if (res?.memory) archivedIds.push(id);
        }
        if (archivedIds.length > 0) {
          appliedCount++;
          details.push({ type: "archive", ok: true, targetIds: archivedIds });
        } else {
          details.push({ type: "archive", ok: false, error: "not_found", targetIds });
        }
      } else if (type === "fix_scope") {
        const nextScopeRaw = String(rawProp.suggestedScope ?? rawProp.scope ?? "global")
          .trim()
          .toLowerCase();
        const nextScope = MEMORY_SCOPES.includes(nextScopeRaw) ? nextScopeRaw : "global";
        const nextRepoKey =
          nextScope === "repo"
            ? normalizeRepoKey(rawProp.suggestedRepoKey ?? rawProp.repoKey ?? "", memoryStore.repoMap)
            : "";
        if (nextScope === "repo" && !nextRepoKey) {
          details.push({ type: "fix_scope", ok: false, error: "missing_repo_key", targetIds });
          continue;
        }
        const updatedIds = [];
        const cleanSummary = typeof rawProp.cleanSummary === "string" ? rawProp.cleanSummary.trim() : "";
        for (const id of targetIds) {
          const patch = { scope: nextScope, repoKey: nextRepoKey };
          if (cleanSummary && targetIds.length === 1) {
            patch.summary = cleanSummary;
          }
          const res = memoryStore.updateMemory(
            id,
            patch,
            {
              bumpVersion: true,
              appendEvidence: {
                capturedAt: now,
                reason: `记忆体检修正作用域为 ${nextScope}${nextRepoKey ? `(${nextRepoKey})` : ""}`,
              },
            },
          );
          if (res?.memory) updatedIds.push(id);
        }
        if (updatedIds.length > 0) {
          appliedCount++;
          details.push({
            type: "fix_scope",
            ok: true,
            targetIds: updatedIds,
            scope: nextScope,
            repoKey: nextRepoKey,
          });
        } else {
          details.push({ type: "fix_scope", ok: false, error: "not_found", targetIds });
        }
      } else if (type === "approve") {
        const batchRes = memoryStore.batchUpdateMemories({ ids: targetIds, action: "approve" });
        const cleanSummary = typeof rawProp.cleanSummary === "string" ? rawProp.cleanSummary.trim() : "";
        if (cleanSummary && batchRes.updatedIds.length === 1) {
          memoryStore.updateMemory(
            batchRes.updatedIds[0],
            { summary: cleanSummary },
            { bumpVersion: false, preserveTagsIfEmpty: true },
          );
        }
        if (batchRes.updatedIds.length > 0) {
          appliedCount++;
          details.push({ type: "approve", ok: true, targetIds: batchRes.updatedIds });
        } else {
          details.push({ type: "approve", ok: false, error: "not_found", targetIds });
        }
      } else {
        details.push({ type, ok: false, error: "unsupported_proposal_type", targetIds });
      }
    } catch (err) {
      details.push({ type, ok: false, error: err.message, targetIds });
    }
  }

  return {
    ok: true,
    backupId: backup.backupId,
    backupPath: backup.backupPath,
    appliedCount,
    details,
    stats: memoryStore.getStats(),
  };
}

/**
 * Roll back the memory store to a previously created hygiene backup snapshot.
 */
export function rollbackMemoryBackup(memoryStore, backupId, { backupDir = "" } = {}) {
  if (!memoryStore) {
    throw new Error("rollbackMemoryBackup requires memoryStore");
  }
  const resolvedDir = resolveBackupDir(memoryStore, backupDir);
  const { cleanId, fullPath } = validateAndResolveBackupPath(resolvedDir, backupId);

  if (!fs.existsSync(fullPath)) {
    throw new Error(`Memory backup not found: ${cleanId}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(fullPath, "utf8"));
  } catch (err) {
    throw new Error(`Corrupt memory backup ${cleanId}: ${err.message}`);
  }

  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.items)) {
    throw new Error(`Invalid memory backup format: ${cleanId}`);
  }

  const restored = memoryStore.replaceAllMemories(parsed.items, { preserveWatermarks: true });
  try { parsed.rolledBackAt = Date.now(); writeJsonAtomic(fullPath, parsed, { skipMkdir: true }); } catch { /* Non-fatal */ }
  invalidateMemoryBackupCache(resolvedDir);
  const latestBackup = getLatestActiveBackup(memoryStore, { backupDir });
  return { ok: true, backupId: cleanId, restoredCount: restored.restoredCount, latestBackup, stats: restored.stats };
}
