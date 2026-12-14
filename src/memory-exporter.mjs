import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const RULE_BLOCK_START = "<!-- workbench-memory:start -->";
const RULE_BLOCK_END = "<!-- workbench-memory:end -->";

const KIND_LABELS = Object.freeze({
  workflow: "工作流",
  pitfall: "避坑经验",
  preference: "偏好口径",
  repo_knowledge: "仓库约定",
});

export function slugifyMemoryTitle(title, fallbackId = "") {
  const ascii = String(title || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const hash = crypto
    .createHash("sha256")
    .update(`${fallbackId || ""}:${title || ""}`)
    .digest("hex")
    .slice(0, 6);
  if (ascii.length >= 4) {
    return `${ascii}-${hash}`;
  }
  return `workbench-memory-${hash}`;
}

function escapeYamlString(str) {
  const s = String(str ?? "")
    .replace(/\r?\n/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return JSON.stringify(s);
}

export function buildSkillMarkdown(memory, { slug = "" } = {}) {
  const name = slug || slugifyMemoryTitle(memory.title, memory.id);
  const descParts = [memory.summary || memory.title];
  if (memory.trigger) descParts.push(`触发场景：${memory.trigger}`);
  const description = descParts.join(" ").trim().slice(0, 280);

  const lines = [
    "---",
    `name: ${name}`,
    `description: ${escapeYamlString(description)}`,
    "---",
    "",
    `# ${memory.title}`,
    "",
    `> 由 \`agent-workbench\` 长期记忆导出（ID: \`${memory.id}\`，类型: ${KIND_LABELS[memory.kind] || memory.kind}，作用域: ${memory.scope === "repo" && memory.repoKey ? memory.repoKey : "global"}）`,
    "",
  ];

  if (memory.trigger) {
    lines.push("## 适用与触发场景", "", memory.trigger, "");
  }

  if (memory.summary) {
    lines.push("## 摘要", "", memory.summary, "");
  }

  lines.push("## 执行步骤与要点", "", String(memory.content || memory.summary || "").trim(), "");

  if (Array.isArray(memory.antiPatterns) && memory.antiPatterns.length > 0) {
    lines.push("## 避坑与禁止事项", "");
    for (const anti of memory.antiPatterns) {
      lines.push(`- ${anti}`);
    }
    lines.push("");
  }

  if (Array.isArray(memory.tags) && memory.tags.length > 0) {
    lines.push("## 标签", "", memory.tags.map((t) => `\`${t}\``).join(" · "), "");
  }

  return `${lines.join("\n").trim()}\n`;
}

export function buildRuleSectionMarkdown(memory) {
  const kindLabel = KIND_LABELS[memory.kind] || memory.kind;
  const lines = [
    `### ${memory.title} (${kindLabel} · \`${memory.id}\`)`,
  ];
  if (memory.trigger) {
    lines.push(`- **适用场景**：${memory.trigger}`);
  }
  lines.push(`- **要点**：${String(memory.content || memory.summary || "").trim().replace(/\n/g, "\n  ")}`);
  if (Array.isArray(memory.antiPatterns) && memory.antiPatterns.length > 0) {
    lines.push(`- **避坑禁区**：${memory.antiPatterns.join("；")}`);
  }
  return lines.join("\n");
}

function mergeIntoManagedRuleFile(existingContent, memory) {
  const section = buildRuleSectionMarkdown(memory);
  const itemStart = `<!-- mem:${memory.id}:start -->`;
  const itemEnd = `<!-- mem:${memory.id}:end -->`;
  const wrappedItem = `${itemStart}\n${section}\n${itemEnd}`;

  if (!existingContent || !existingContent.trim()) {
    return [
      "---",
      "trigger: always_on",
      "---",
      "",
      "# Agent Workbench 沉淀的长期经验规则",
      "",
      RULE_BLOCK_START,
      wrappedItem,
      RULE_BLOCK_END,
      "",
    ].join("\n");
  }

  // Replace existing item block if present
  const itemRegex = new RegExp(
    `<!-- mem:${memory.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:start -->[\\s\\S]*?<!-- mem:${memory.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:end -->`,
  );
  if (itemRegex.test(existingContent)) {
    return existingContent.replace(itemRegex, wrappedItem);
  }

  // Append inside managed block if present
  const endIdx = existingContent.indexOf(RULE_BLOCK_END);
  if (endIdx !== -1) {
    const before = existingContent.slice(0, endIdx).trimEnd();
    const after = existingContent.slice(endIdx);
    return `${before}\n\n${wrappedItem}\n${after}`;
  }

  // Otherwise append a new managed block at EOF without touching hand-written content
  return `${existingContent.trimEnd()}\n\n${RULE_BLOCK_START}\n${wrappedItem}\n${RULE_BLOCK_END}\n`;
}

function resolveRepoDir(repoKey, repoMap = {}) {
  if (!repoKey) return "";
  const cleanKey = String(repoKey).trim().toLowerCase();
  for (const [k, v] of Object.entries(repoMap || {})) {
    if (String(k || "").trim().toLowerCase() === cleanKey && v) {
      return path.resolve(String(v).trim());
    }
  }
  return "";
}

/**
 * Resolve safe target path and preview/execute exporting a memory card to Antigravity Skill or Rule.
 * Never overwrites user hand-written `AGENTS.md` or `~/.gemini/GEMINI.md`.
 */
export function exportMemoryToAntigravity(
  memory,
  {
    format = "",
    targetScope = "",
    repoMap = {},
    repoPath = "",
    homeDir = os.homedir(),
    dryRun = false,
  } = {},
) {
  if (!memory || !memory.id) {
    throw new Error("Invalid memory object");
  }

  const cleanFormat = String(format || (memory.kind === "workflow" ? "skill" : "rule")).trim().toLowerCase();
  if (cleanFormat !== "skill" && cleanFormat !== "rule") {
    throw new Error(`Unsupported export format: ${cleanFormat}`);
  }

  const cleanScope = String(
    targetScope || (memory.scope === "repo" && memory.repoKey ? "repo" : "global"),
  )
    .trim()
    .toLowerCase();
  if (cleanScope !== "global" && cleanScope !== "repo") {
    throw new Error(`Unsupported export targetScope: ${cleanScope}`);
  }

  let resolvedRepoDir = repoPath ? path.resolve(String(repoPath).trim()) : resolveRepoDir(memory.repoKey, repoMap);
  if (cleanScope === "repo" && !resolvedRepoDir) {
    throw new Error(
      `无法定位仓库「${memory.repoKey || "未指定"}」的本地路径，请在 mrReview.repoMap 中配置或改选导出到全局`,
    );
  }
  if (cleanScope === "repo" && !fs.existsSync(resolvedRepoDir)) {
    throw new Error(`目标仓库目录不存在：${resolvedRepoDir}`);
  }

  const slug = slugifyMemoryTitle(memory.title, memory.id);
  let targetPath = "";
  let content = "";

  if (cleanFormat === "skill") {
    const skillsRoot =
      cleanScope === "global"
        ? path.join(homeDir, ".gemini", "config", "skills")
        : path.join(resolvedRepoDir, ".agents", "skills");
    targetPath = path.resolve(skillsRoot, slug, "SKILL.md");
    content = buildSkillMarkdown(memory, { slug });
  } else {
    const rulesRoot =
      cleanScope === "global"
        ? path.join(homeDir, ".gemini", "config", "rules")
        : path.join(resolvedRepoDir, ".agents", "rules");
    targetPath = path.resolve(rulesRoot, "workbench-memories.md");
    const existing = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, "utf8") : "";
    content = mergeIntoManagedRuleFile(existing, memory);
  }

  const alreadyExists = fs.existsSync(targetPath);

  if (!dryRun) {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const tmpPath = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
    try {
      fs.writeFileSync(tmpPath, content, "utf8");
      fs.renameSync(tmpPath, targetPath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup error
      }
      throw err;
    }
  }

  return {
    ok: true,
    dryRun: Boolean(dryRun),
    format: cleanFormat,
    targetScope: cleanScope,
    slug,
    targetPath,
    alreadyExists,
    previewContent: content,
  };
}
