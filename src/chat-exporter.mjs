const ROLE_LABELS = Object.freeze({
  owner: "主人",
  moderator: "主管理",
  dev: "研发",
  qa: "测试",
  mr_review: "MR 评审",
  custom: "自定义",
  system: "系统",
});

const RESOURCE_KIND_LABELS = Object.freeze({
  doc: "文档",
  test: "测试",
  browser: "浏览器",
  evidence: "佐证",
  artifact: "产物",
});

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatTimestamp(ts) {
  const num = Number(ts);
  if (!Number.isFinite(num) || num <= 0) return "—";
  const d = new Date(num);
  if (Number.isNaN(d.getTime())) return "—";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function formatDuration(ms) {
  const n = Number(ms || 0);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1000) return `${Math.round(n)}ms`;
  const sec = n / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${m}m${rem}s`;
}

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/`/g, "&#96;");
}

function escapeMdTableCell(value) {
  return String(value ?? "")
    .replace(/\r?\n/g, " ")
    .replace(/\|/g, "\\|")
    .trim();
}

export function sanitizeUrl(rawUrl) {
  const raw = String(rawUrl ?? "").trim();
  if (!raw) return "";
  // Strip control characters and whitespace before scheme validation
  const compact = raw.replace(/[\u0000-\u001F\u007F]+/g, "");
  try {
    const u = new URL(compact);
    if (u.protocol === "http:" || u.protocol === "https:" || u.protocol === "mailto:") {
      return u.toString();
    }
    return "";
  } catch {
    return "";
  }
}

function getRoleLabel(role) {
  const key = String(role || "").trim().toLowerCase();
  return ROLE_LABELS[key] || (role ? String(role) : "成员");
}

function extractThinkingBlocks(entry) {
  const blocks = [];
  if (typeof entry?.thinking === "string" && entry.thinking.trim()) {
    blocks.push(entry.thinking.trim());
  } else if (Array.isArray(entry?.thinking)) {
    for (const t of entry.thinking) {
      const str = typeof t === "string" ? t : String(t?.text || t?.content || "");
      if (str.trim()) blocks.push(str.trim());
    }
  }
  if (Array.isArray(entry?.workLog)) {
    for (const w of entry.workLog) {
      if (w && w.kind === "thinking") {
        const text = String(w.text || w.detail || w.label || "").trim();
        if (text) blocks.push(text);
      }
    }
  }
  return blocks;
}

function extractToolEntries(entry) {
  const tools = [];
  if (Array.isArray(entry?.workLog)) {
    for (const w of entry.workLog) {
      if (!w || w.kind === "thinking") continue;
      tools.push({
        name: String(w.toolName || w.label || w.kind || "tool").trim(),
        state: String(w.state || "done").trim(),
        detail: String(w.detail || w.target || w.text || "").trim(),
        durationMs: Number(w.durationMs || 0),
        exitCode: typeof w.exitCode === "number" ? w.exitCode : null,
      });
    }
  }
  if (Array.isArray(entry?.toolCalls)) {
    for (const tc of entry.toolCalls) {
      if (!tc) continue;
      const detail =
        tc.detail ||
        tc.target ||
        (typeof tc.input === "string"
          ? tc.input
          : tc.input && typeof tc.input === "object"
            ? JSON.stringify(tc.input)
            : "");
      tools.push({
        name: String(tc.toolName || tc.name || "tool").trim(),
        state: String(tc.state || tc.status || "done").trim(),
        detail: String(detail || "").trim(),
        durationMs: Number(tc.durationMs || 0),
        exitCode: typeof tc.exitCode === "number" ? tc.exitCode : null,
      });
    }
  }
  return tools;
}

function extractGitDiffSummary(chat) {
  const filesMap = new Map();
  let totalAdded = 0;
  let totalRemoved = 0;
  let rawPatch = "";
  let explicitTotals = false;

  const addFile = (filePath, { status = "M", added = 0, removed = 0, diff = "" } = {}) => {
    const cleanPath = String(filePath || "").trim();
    if (!cleanPath) return;
    const prev = filesMap.get(cleanPath);
    if (!prev) {
      filesMap.set(cleanPath, {
        path: cleanPath,
        status: String(status || "M"),
        added: Math.max(0, Number(added || 0)),
        removed: Math.max(0, Number(removed || 0)),
        diff: String(diff || ""),
      });
    } else {
      prev.added = Math.max(prev.added, Math.max(0, Number(added || 0)));
      prev.removed = Math.max(prev.removed, Math.max(0, Number(removed || 0)));
      if (diff && !prev.diff) prev.diff = String(diff);
    }
  };

  const diffInput = chat?.gitDiff ?? chat?.diffSummary ?? chat?.gitChanges ?? chat?.changes;
  if (typeof diffInput === "string" && diffInput.trim()) {
    rawPatch = diffInput.trim();
    // Parse unified diff headers (`+++ b/...`) and +/- line counts
    let currentFile = "";
    let curAdd = 0;
    let curDel = 0;
    const flush = () => {
      if (currentFile) {
        addFile(currentFile, { added: curAdd, removed: curDel });
      }
      currentFile = "";
      curAdd = 0;
      curDel = 0;
    };
    for (const line of rawPatch.split(/\r?\n/)) {
      if (line.startsWith("+++ b/")) {
        flush();
        currentFile = line.slice(6).trim();
      } else if (line.startsWith("diff --git ")) {
        flush();
        const m = line.match(/ b\/(.+)$/);
        if (m) currentFile = m[1].trim();
      } else if (line.startsWith("+") && !line.startsWith("+++")) {
        curAdd += 1;
      } else if (line.startsWith("-") && !line.startsWith("---")) {
        curDel += 1;
      }
    }
    flush();
  } else if (Array.isArray(diffInput)) {
    for (const f of diffInput) {
      if (typeof f === "string") addFile(f);
      else if (f && typeof f === "object") {
        addFile(f.path || f.file, {
          status: f.status,
          added: f.added ?? f.additions ?? 0,
          removed: f.removed ?? f.deletions ?? 0,
          diff: f.diff || f.patch || "",
        });
      }
    }
  } else if (diffInput && typeof diffInput === "object") {
    if (diffInput.summary && typeof diffInput.summary === "object") {
      totalAdded = Math.max(0, Number(diffInput.summary.added ?? diffInput.summary.additions ?? 0));
      totalRemoved = Math.max(0, Number(diffInput.summary.removed ?? diffInput.summary.deletions ?? 0));
      explicitTotals = true;
    } else if (diffInput.added !== undefined || diffInput.removed !== undefined) {
      totalAdded = Math.max(0, Number(diffInput.added || 0));
      totalRemoved = Math.max(0, Number(diffInput.removed || 0));
      explicitTotals = true;
    }
    if (Array.isArray(diffInput.files)) {
      for (const f of diffInput.files) {
        if (typeof f === "string") addFile(f);
        else if (f && typeof f === "object") {
          addFile(f.path || f.file, {
            status: f.status,
            added: f.added ?? f.additions ?? 0,
            removed: f.removed ?? f.deletions ?? 0,
            diff: f.diff || f.patch || "",
          });
        }
      }
    }
    if (typeof diffInput.raw === "string" && diffInput.raw.trim()) {
      rawPatch = diffInput.raw.trim();
    } else if (typeof diffInput.patch === "string" && diffInput.patch.trim()) {
      rawPatch = diffInput.patch.trim();
    }
  }

  // Merge diffStats / edited files recorded on timeline entries
  const timeline = Array.isArray(chat?.timeline) ? chat.timeline : [];
  let timelineAdded = 0;
  let timelineRemoved = 0;
  for (const msg of timeline) {
    const ds = msg?.meta?.diffStats;
    if (ds && typeof ds === "object") {
      timelineAdded += Math.max(0, Number(ds.added ?? ds.additions ?? 0));
      timelineRemoved += Math.max(0, Number(ds.removed ?? ds.deletions ?? 0));
      if (Array.isArray(ds.files)) {
        for (const f of ds.files) {
          if (typeof f === "string") addFile(f);
          else if (f && typeof f === "object") {
            addFile(f.path || f.file, {
              status: f.status,
              added: f.added ?? f.additions ?? 0,
              removed: f.removed ?? f.deletions ?? 0,
            });
          }
        }
      }
    }
    if (Array.isArray(msg?.workLog)) {
      for (const w of msg.workLog) {
        if (!w || w.kind === "thinking") continue;
        const tool = String(w.toolName || "").toLowerCase();
        if (
          (tool.includes("edit") || tool.includes("write") || tool.includes("patch")) &&
          w.target &&
          typeof w.target === "string"
        ) {
          addFile(w.target, {
            status: tool.includes("write") ? "A" : "M",
            added: w.diffStats?.added || 0,
            removed: w.diffStats?.removed || 0,
          });
        }
      }
    }
  }

  const files = Array.from(filesMap.values());
  if (!explicitTotals) {
    const sumAdded = files.reduce((acc, f) => acc + f.added, 0);
    const sumRemoved = files.reduce((acc, f) => acc + f.removed, 0);
    totalAdded = sumAdded > 0 ? sumAdded : timelineAdded;
    totalRemoved = sumRemoved > 0 ? sumRemoved : timelineRemoved;
  }

  return {
    hasData: files.length > 0 || totalAdded > 0 || totalRemoved > 0 || Boolean(rawPatch),
    fileCount: files.length,
    added: totalAdded,
    removed: totalRemoved,
    files,
    rawPatch: rawPatch.slice(0, 30_000),
  };
}

function extractConclusions(chat) {
  const timeline = Array.isArray(chat?.timeline) ? chat.timeline : [];
  const highlights = [];
  const keyActions = [];

  for (const msg of timeline) {
    if (Array.isArray(msg?.actions)) {
      for (const act of msg.actions) {
        if (!act) continue;
        const type = String(act.type || "").trim();
        if (["mr_merged", "register_resource", "save_memory", "allocate_roles", "ask_user_question"].includes(type)) {
          keyActions.push({
            type,
            ok: act.ok !== false,
            actor: msg.sender?.label || "系统",
            summary: String(act.label || act.summary || type).trim(),
            ts: msg.ts,
          });
        }
      }
    }
  }

  // Pick up to 3 most recent substantive member messages as conclusions
  const memberMsgs = timeline.filter(
    (m) => m && m.kind === "member" && typeof (m.text ?? m.content) === "string" && (m.text ?? m.content).trim().length > 0,
  );
  const tail = memberMsgs.slice(-3);
  for (const m of tail) {
    const rawText = String(m.text ?? m.content).trim();
    const firstLines = rawText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 4)
      .join(" ");
    highlights.push({
      sender: m.sender?.label || "成员",
      role: getRoleLabel(m.sender?.role),
      ts: m.ts,
      excerpt: firstLines.slice(0, 360) + (firstLines.length > 360 ? "…" : ""),
    });
  }

  return { highlights, keyActions };
}

function normalizeChatForExport(chat) {
  const c = chat && typeof chat === "object" ? chat : {};
  const members = Array.isArray(c.members) ? c.members : [];
  const timeline = Array.isArray(c.timeline) ? c.timeline : [];
  const resources = (Array.isArray(c.resources) ? c.resources : []).filter((r) => r && !r.hidden);
  const diff = extractGitDiffSummary(c);
  const conclusions = extractConclusions(c);

  const cwd = String(c.defaultCwd || c.cwd || "").trim();
  const workspaceFolders = Array.isArray(c.workspaceFolders) ? c.workspaceFolders.filter(Boolean) : [];
  const workspaceLabel = String(c.workspaceName || c.workspace?.name || c.workspaceId || "").trim();
  const previewUrl = String(c.previewUrl || (c.previewDomain ? `https://${c.previewDomain}` : "")).trim();

  const tests = resources.filter((r) => r.kind === "test");
  const testsPassed = tests.filter((r) => r.status === "passed").length;
  const testsFailed = tests.filter((r) => r.status === "failed").length;

  return {
    id: String(c.id || "").trim(),
    title: String(c.title || "协作对话复盘报告").trim(),
    status: c.status === "archived" ? "已归档" : "进行中",
    createdAt: Number(c.createdAt || 0),
    updatedAt: Number(c.updatedAt || 0),
    exportedAt: Date.now(),
    workspaceLabel,
    cwd,
    workspaceFolders,
    previewUrl,
    members,
    timeline,
    resources,
    testsPassed,
    testsFailed,
    diff,
    conclusions,
  };
}

/**
 * Export a collaboration chat to a structured, readable Markdown postmortem report.
 */
export function exportChatToMarkdown(chat, { includeTools = false, includeThinking = false } = {}) {
  const data = normalizeChatForExport(chat);
  const lines = [];

  lines.push(`# ${data.title}`, "");
  lines.push("## 基本信息", "");
  lines.push(`- **对话 ID**：\`${data.id || "—"}\``);
  lines.push(`- **状态**：${data.status}`);
  lines.push(`- **创建时间**：${formatTimestamp(data.createdAt)}`);
  lines.push(`- **最后更新**：${formatTimestamp(data.updatedAt)}`);
  lines.push(`- **导出时间**：${formatTimestamp(data.exportedAt)}`);
  if (data.workspaceLabel) {
    lines.push(`- **工作区**：${data.workspaceLabel}`);
  }
  if (data.cwd) {
    lines.push(`- **工作目录**：\`${data.cwd}\``);
  }
  if (data.workspaceFolders.length > 0) {
    lines.push(`- **工作区目录列表**：${data.workspaceFolders.map((f) => `\`${f}\``).join("、")}`);
  }
  if (data.previewUrl) {
    lines.push(`- **专属预览域名**：${data.previewUrl}`);
  }
  lines.push(
    `- **统计概览**：成员 ${data.members.length} 位 · 消息 ${data.timeline.length} 条 · 资源 ${data.resources.length} 项` +
      (data.testsPassed || data.testsFailed ? ` · 测试 通过 ${data.testsPassed} / 失败 ${data.testsFailed}` : ""),
  );
  lines.push("");

  // Members
  lines.push("## 成员列表", "");
  if (data.members.length === 0) {
    lines.push("_暂无成员记录_", "");
  } else {
    lines.push("| 成员 | 角色 | 专长 / 分工 | 模型 | 状态 | 工作目录 |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const m of data.members) {
      const dir = m.worktreePath || m.cwd || "";
      lines.push(
        `| ${escapeMdTableCell(m.label || m.id || "未命名")} | ${escapeMdTableCell(getRoleLabel(m.role))} | ${escapeMdTableCell(m.specialty || "—")} | ${escapeMdTableCell(m.model || "默认")} | ${escapeMdTableCell(m.status || "idle")} | ${dir ? `\`${escapeMdTableCell(dir)}\`` : "—"} |`,
      );
    }
    lines.push("");
  }

  // Conclusions & Key Actions
  if (data.conclusions.highlights.length > 0 || data.conclusions.keyActions.length > 0) {
    lines.push("## 关键结论与动作摘要", "");
    for (const h of data.conclusions.highlights) {
      lines.push(`- **${h.sender}**（${h.role} · ${formatTimestamp(h.ts)}）：${h.excerpt}`);
    }
    if (data.conclusions.keyActions.length > 0) {
      lines.push("");
      lines.push("### 关键协作动作", "");
      for (const act of data.conclusions.keyActions) {
        lines.push(`- [${act.ok ? "成功" : "失败"}] **${act.actor}** \`${act.type}\`：${act.summary}`);
      }
    }
    lines.push("");
  }

  // Resources & Tests
  lines.push("## 资源与测试清单", "");
  if (data.resources.length === 0) {
    lines.push("_暂无登记的资源或测试记录_", "");
  } else {
    lines.push("| 类型 | 标题 | 状态 | 路径 / 链接 | 摘要 |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const r of data.resources) {
      const kindLabel = RESOURCE_KIND_LABELS[r.kind] || r.kind || "产物";
      const loc = r.url || r.path || "—";
      const statsStr = r.testStats
        ? `（通过 ${r.testStats.passed ?? 0} / 失败 ${r.testStats.failed ?? 0}）`
        : "";
      const summary = `${r.summary || ""}${statsStr}`.trim() || "—";
      lines.push(
        `| ${escapeMdTableCell(kindLabel)} | ${escapeMdTableCell(r.title || "未命名")} | ${escapeMdTableCell(r.status || "info")} | ${escapeMdTableCell(loc)} | ${escapeMdTableCell(summary)} |`,
      );
    }
    lines.push("");
  }

  // Git Diff Summary
  lines.push("## Git Diff 摘要", "");
  if (!data.diff.hasData) {
    lines.push("_本次对话未记录代码变更 Diff_", "");
  } else {
    lines.push(
      `共涉及 **${data.diff.fileCount}** 个文件，变更 **+${data.diff.added}** / **-${data.diff.removed}** 行。`,
      "",
    );
    if (data.diff.files.length > 0) {
      lines.push("| 状态 | 文件路径 | 新增 | 删除 |");
      lines.push("| --- | --- | ---: | ---: |");
      for (const f of data.diff.files) {
        lines.push(`| \`${escapeMdTableCell(f.status)}\` | \`${escapeMdTableCell(f.path)}\` | +${f.added} | -${f.removed} |`);
      }
      lines.push("");
    }
    if (data.diff.rawPatch) {
      lines.push("```diff", data.diff.rawPatch, "```", "");
    }
  }

  // Full Conversation Timeline
  lines.push("## 完整对话记录", "");
  if (data.timeline.length === 0) {
    lines.push("_暂无对话消息_", "");
  } else {
    for (let i = 0; i < data.timeline.length; i++) {
      const msg = data.timeline[i];
      if (!msg) continue;
      const isOwner = msg.kind === "owner";
      const isSystem = msg.kind === "system";
      const senderLabel = isOwner
        ? msg.sender?.label || "主人"
        : isSystem
          ? "系统"
          : msg.sender?.label || msg.author || "成员";
      const roleTag = isOwner ? "主人" : isSystem ? "系统" : getRoleLabel(msg.sender?.role);
      const elapsed = msg.meta?.elapsedMs ? ` · 耗时 ${formatDuration(msg.meta.elapsedMs)}` : "";
      const model = msg.meta?.model ? ` · ${msg.meta.model}` : "";

      lines.push(`### ${i + 1}. ${senderLabel}（${roleTag}）· ${formatTimestamp(msg.ts)}${model}${elapsed}`, "");

      const body = String(msg.text ?? msg.content ?? "").trim();
      if (body) {
        lines.push(body, "");
      }

      if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
        lines.push(
          `> 附件：${msg.attachments.map((a) => `\`${a.name || a.title || a.path || "attachment"}\``).join("、")}`,
          "",
        );
      }

      if (Array.isArray(msg.actions) && msg.actions.length > 0) {
        lines.push("**执行的协作动作：**");
        for (const act of msg.actions) {
          lines.push(`- [${act.ok === false ? "失败" : "完成"}] \`${act.type || "action"}\` ${act.label || act.summary || ""}`.trim());
        }
        lines.push("");
      }

      if (includeThinking) {
        const thoughts = extractThinkingBlocks(msg);
        if (thoughts.length > 0) {
          lines.push("<details>", `<summary>思考过程（${thoughts.length} 段）</summary>`, "");
          for (const t of thoughts) {
            lines.push(
              t
                .split(/\r?\n/)
                .map((l) => `> ${l}`)
                .join("\n"),
              "",
            );
          }
          lines.push("</details>", "");
        }
      }

      if (includeTools) {
        const tools = extractToolEntries(msg);
        if (tools.length > 0) {
          lines.push("<details>", `<summary>工具调用记录（${tools.length} 步）</summary>`, "");
          for (const t of tools) {
            const dur = t.durationMs ? ` (${formatDuration(t.durationMs)})` : "";
            const exit = t.exitCode !== null ? ` [exit=${t.exitCode}]` : "";
            const detail = t.detail ? ` — ${t.detail.replace(/\r?\n/g, " ").slice(0, 260)}` : "";
            lines.push(`- [${t.state}] \`${t.name}\`${dur}${exit}${detail}`);
          }
          lines.push("", "</details>", "");
        }
      }
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

/**
 * Safely render Markdown text into XSS-proof HTML.
 * Escapes all raw HTML first and only permits http/https/mailto links.
 */
function renderSafeMarkdownToHtml(markdownText) {
  const source = String(markdownText ?? "").replace(/\r\n/g, "\n");
  if (!source.trim()) return "";

  // Extract fenced code blocks into placeholders before inline formatting
  const codeBlocks = [];
  const withPlaceholders = source.replace(/```([A-Za-z0-9_+-]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
    const idx = codeBlocks.length;
    const langAttr = lang ? ` class="lang-${escapeHtml(lang)}"` : "";
    codeBlocks.push(`<pre class="code-block"><code${langAttr}>${escapeHtml(code.replace(/\n$/, ""))}</code></pre>`);
    return `\n@@CODEBLOCK_${idx}@@\n`;
  });

  const renderInline = (line) => {
    // 1. Escape ALL raw HTML so no <script>, <img onerror>, etc. can ever appear
    let escaped = escapeHtml(line);

    // 2. Protect inline code spans
    const inlineCodes = [];
    escaped = escaped.replace(/&#96;((?:(?!&#96;).)+?)&#96;/g, (_m, code) => {
      const idx = inlineCodes.length;
      inlineCodes.push(`<code class="inline-code">${code}</code>`);
      return `@@INLINECODE_${idx}@@`;
    });

    // 3. Links [label](url) with strict protocol allowlist
    escaped = escaped.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, rawUrl) => {
      // Unescape &amp; in URL only for URL parsing, then re-escape attribute
      const decodedUrl = rawUrl.replace(/&amp;/g, "&");
      const safe = sanitizeUrl(decodedUrl);
      if (!safe) {
        return `${label} (${rawUrl})`;
      }
      return `<a href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    });

    // 4. Bold and italic
    escaped = escaped.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    escaped = escaped.replace(/\*([^*]+)\*/g, "<em>$1</em>");

    // 5. Restore inline code spans
    escaped = escaped.replace(/@@INLINECODE_(\d+)@@/g, (_m, idx) => inlineCodes[Number(idx)] || "");
    return escaped;
  };

  const lines = withPlaceholders.split("\n");
  const out = [];
  let inUl = false;
  let inOl = false;
  let inQuote = false;

  const closeLists = () => {
    if (inUl) {
      out.push("</ul>");
      inUl = false;
    }
    if (inOl) {
      out.push("</ol>");
      inOl = false;
    }
    if (inQuote) {
      out.push("</blockquote>");
      inQuote = false;
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const cbMatch = trimmed.match(/^@@CODEBLOCK_(\d+)@@$/);
    if (cbMatch) {
      closeLists();
      out.push(codeBlocks[Number(cbMatch[1])] || "");
      continue;
    }
    if (!trimmed) {
      closeLists();
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      closeLists();
      const level = Math.min(6, headingMatch[1].length + 2);
      out.push(`<h${level} class="md-h">${renderInline(headingMatch[2])}</h${level}>`);
      continue;
    }

    const quoteMatch = trimmed.match(/^>\s?(.*)$/);
    if (quoteMatch) {
      if (inUl) {
        out.push("</ul>");
        inUl = false;
      }
      if (inOl) {
        out.push("</ol>");
        inOl = false;
      }
      if (!inQuote) {
        out.push("<blockquote>");
        inQuote = true;
      }
      out.push(`<p>${renderInline(quoteMatch[1])}</p>`);
      continue;
    }

    const ulMatch = trimmed.match(/^[-*]\s+(.+)$/);
    if (ulMatch) {
      if (inOl) {
        out.push("</ol>");
        inOl = false;
      }
      if (inQuote) {
        out.push("</blockquote>");
        inQuote = false;
      }
      if (!inUl) {
        out.push("<ul>");
        inUl = true;
      }
      out.push(`<li>${renderInline(ulMatch[1])}</li>`);
      continue;
    }

    const olMatch = trimmed.match(/^\d+\.\s+(.+)$/);
    if (olMatch) {
      if (inUl) {
        out.push("</ul>");
        inUl = false;
      }
      if (inQuote) {
        out.push("</blockquote>");
        inQuote = false;
      }
      if (!inOl) {
        out.push("<ol>");
        inOl = true;
      }
      out.push(`<li>${renderInline(olMatch[1])}</li>`);
      continue;
    }

    closeLists();
    out.push(`<p>${renderInline(trimmed)}</p>`);
  }
  closeLists();
  return out.join("\n");
}

function statusBadgeClass(status) {
  const s = String(status || "").toLowerCase();
  if (s === "passed" || s === "success" || s === "done" || s === "idle") return "badge-ok";
  if (s === "failed" || s === "error") return "badge-err";
  if (s === "warning" || s === "running" || s === "busy") return "badge-warn";
  return "badge-neutral";
}

const REPORT_CSS = `
:root {
  color-scheme: light dark;
  --bg: #f8f9fb;
  --surface: #ffffff;
  --subtle: #f2f4f7;
  --border: rgba(24, 24, 27, 0.09);
  --text: #18181b;
  --muted: #62646f;
  --accent: #1b4ed8;
  --ok-bg: rgba(22, 163, 74, 0.12);
  --ok-fg: #15803d;
  --err-bg: rgba(220, 38, 38, 0.12);
  --err-fg: #b91c1c;
  --warn-bg: rgba(217, 119, 6, 0.13);
  --warn-fg: #b45309;
  --code-bg: #f4f5f7;
  --font-sans: -apple-system, BlinkMacSystemFont, "Inter", "PingFang SC", "Helvetica Neue", sans-serif;
  --font-mono: "SF Mono", "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d0d10;
    --surface: #151519;
    --subtle: #1c1c22;
    --border: rgba(255, 255, 255, 0.09);
    --text: #f4f4f6;
    --muted: #9a9aa6;
    --accent: #51a2ff;
    --ok-bg: rgba(34, 197, 94, 0.15);
    --ok-fg: #4ade80;
    --err-bg: rgba(248, 113, 113, 0.16);
    --err-fg: #f87171;
    --warn-bg: rgba(251, 191, 36, 0.16);
    --warn-fg: #fbbf24;
    --code-bg: #101014;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 28px 18px 56px;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.65;
}
.container { max-width: 960px; margin: 0 auto; }
.header {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 22px 24px;
  margin-bottom: 20px;
}
.header h1 { margin: 0 0 12px; font-size: 22px; line-height: 1.3; }
.meta-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 8px 16px;
  font-size: 12.5px;
  color: var(--muted);
}
.meta-item strong { color: var(--text); font-weight: 560; }
.section {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 18px 22px;
  margin-bottom: 18px;
}
.section h2 {
  margin: 0 0 14px;
  font-size: 15.5px;
  border-bottom: 1px solid var(--border);
  padding-bottom: 8px;
}
table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
th, td {
  text-align: left;
  padding: 8px 10px;
  border-bottom: 1px solid var(--border);
  vertical-align: top;
  word-break: break-word;
}
th { color: var(--muted); font-weight: 560; background: var(--subtle); }
.badge {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 560;
}
.badge-neutral { background: var(--subtle); color: var(--muted); }
.badge-ok { background: var(--ok-bg); color: var(--ok-fg); }
.badge-err { background: var(--err-bg); color: var(--err-fg); }
.badge-warn { background: var(--warn-bg); color: var(--warn-fg); }
.msg {
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 14px 16px;
  margin-bottom: 12px;
  background: var(--surface);
}
.msg.msg-owner { background: var(--subtle); }
.msg-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 8px;
  font-size: 12px;
  color: var(--muted);
}
.msg-author { font-weight: 600; color: var(--text); font-size: 13px; }
.msg-body p { margin: 0 0 8px; }
.msg-body p:last-child { margin-bottom: 0; }
.msg-body ul, .msg-body ol { margin: 4px 0 8px 20px; padding: 0; }
.msg-body blockquote {
  margin: 6px 0;
  padding: 6px 12px;
  border-left: 3px solid var(--border);
  color: var(--muted);
  background: var(--subtle);
  border-radius: 0 6px 6px 0;
}
.md-h { margin: 10px 0 6px; font-size: 14px; }
code, .inline-code {
  font-family: var(--font-mono);
  font-size: 12px;
  background: var(--code-bg);
  padding: 1px 5px;
  border-radius: 5px;
}
pre.code-block {
  font-family: var(--font-mono);
  font-size: 12px;
  background: var(--code-bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
  overflow-x: auto;
  line-height: 1.5;
  margin: 8px 0;
}
pre.code-block code { background: transparent; padding: 0; }
details.fold {
  margin-top: 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 12px;
  background: var(--subtle);
  font-size: 12.5px;
}
details.fold summary { cursor: pointer; font-weight: 550; color: var(--muted); }
.diff-add { color: var(--ok-fg); font-family: var(--font-mono); }
.diff-del { color: var(--err-fg); font-family: var(--font-mono); }
.empty { color: var(--muted); font-style: italic; font-size: 13px; }
.highlight-list { margin: 0; padding-left: 18px; }
.highlight-list li { margin-bottom: 6px; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
@media print {
  body { background: #fff; color: #000; padding: 0; }
  .section, .header, .msg { break-inside: avoid; box-shadow: none; }
}
`.trim();

/**
 * Export a collaboration chat to a self-contained, XSS-safe HTML postmortem report.
 */
export function exportChatToHtml(chat, { includeTools = false, includeThinking = false } = {}) {
  const data = normalizeChatForExport(chat);
  const safePreviewUrl = sanitizeUrl(data.previewUrl);

  const membersHtml =
    data.members.length === 0
      ? `<p class="empty">暂无成员记录</p>`
      : `<table>
          <thead><tr><th>成员</th><th>角色</th><th>专长 / 分工</th><th>模型</th><th>状态</th><th>工作目录</th></tr></thead>
          <tbody>
            ${data.members
              .map(
                (m) => `<tr>
                  <td><strong>${escapeHtml(m.label || m.id || "未命名")}</strong></td>
                  <td><span class="badge badge-neutral">${escapeHtml(getRoleLabel(m.role))}</span></td>
                  <td>${escapeHtml(m.specialty || "—")}</td>
                  <td><code>${escapeHtml(m.model || "默认")}</code></td>
                  <td><span class="badge ${statusBadgeClass(m.status)}">${escapeHtml(m.status || "idle")}</span></td>
                  <td>${m.worktreePath || m.cwd ? `<code>${escapeHtml(m.worktreePath || m.cwd)}</code>` : "—"}</td>
                </tr>`,
              )
              .join("\n")}
          </tbody>
        </table>`;

  const conclusionsHtml =
    data.conclusions.highlights.length === 0 && data.conclusions.keyActions.length === 0
      ? ""
      : `<section class="section">
          <h2>关键结论与动作摘要</h2>
          ${
            data.conclusions.highlights.length > 0
              ? `<ul class="highlight-list">
                  ${data.conclusions.highlights
                    .map(
                      (h) =>
                        `<li><strong>${escapeHtml(h.sender)}</strong> <span class="badge badge-neutral">${escapeHtml(h.role)}</span> <span>(${escapeHtml(formatTimestamp(h.ts))})</span>：${escapeHtml(h.excerpt)}</li>`,
                    )
                    .join("\n")}
                </ul>`
              : ""
          }
          ${
            data.conclusions.keyActions.length > 0
              ? `<ul class="highlight-list" style="margin-top:10px;">
                  ${data.conclusions.keyActions
                    .map(
                      (a) =>
                        `<li><span class="badge ${a.ok ? "badge-ok" : "badge-err"}">${a.ok ? "成功" : "失败"}</span> <strong>${escapeHtml(a.actor)}</strong> <code>${escapeHtml(a.type)}</code>：${escapeHtml(a.summary)}</li>`,
                    )
                    .join("\n")}
                </ul>`
              : ""
          }
        </section>`;

  const resourcesHtml =
    data.resources.length === 0
      ? `<p class="empty">暂无登记的资源或测试记录</p>`
      : `<table>
          <thead><tr><th>类型</th><th>标题</th><th>状态</th><th>路径 / 链接</th><th>摘要</th></tr></thead>
          <tbody>
            ${data.resources
              .map((r) => {
                const kindLabel = RESOURCE_KIND_LABELS[r.kind] || r.kind || "产物";
                const safeHref = sanitizeUrl(r.url);
                const locHtml = safeHref
                  ? `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">${escapeHtml(r.url)}</a>`
                  : r.path
                    ? `<code>${escapeHtml(r.path)}</code>`
                    : escapeHtml(r.url || "—");
                const statsStr = r.testStats
                  ? `（通过 ${r.testStats.passed ?? 0} / 失败 ${r.testStats.failed ?? 0}）`
                  : "";
                return `<tr>
                  <td><span class="badge badge-neutral">${escapeHtml(kindLabel)}</span></td>
                  <td><strong>${escapeHtml(r.title || "未命名")}</strong></td>
                  <td><span class="badge ${statusBadgeClass(r.status)}">${escapeHtml(r.status || "info")}</span></td>
                  <td>${locHtml}</td>
                  <td>${escapeHtml(`${r.summary || ""}${statsStr}`.trim() || "—")}</td>
                </tr>`;
              })
              .join("\n")}
          </tbody>
        </table>`;

  const diffHtml = !data.diff.hasData
    ? `<p class="empty">本次对话未记录代码变更 Diff</p>`
    : `<p>共涉及 <strong>${data.diff.fileCount}</strong> 个文件，变更 <span class="diff-add">+${data.diff.added}</span> / <span class="diff-del">-${data.diff.removed}</span> 行。</p>
       ${
         data.diff.files.length > 0
           ? `<table>
                <thead><tr><th>状态</th><th>文件路径</th><th>新增</th><th>删除</th></tr></thead>
                <tbody>
                  ${data.diff.files
                    .map(
                      (f) => `<tr>
                        <td><code>${escapeHtml(f.status)}</code></td>
                        <td><code>${escapeHtml(f.path)}</code></td>
                        <td><span class="diff-add">+${f.added}</span></td>
                        <td><span class="diff-del">-${f.removed}</span></td>
                      </tr>`,
                    )
                    .join("\n")}
                </tbody>
              </table>`
           : ""
       }
       ${
         data.diff.rawPatch
           ? `<details class="fold"><summary>查看完整 Diff 补丁</summary><pre class="code-block"><code>${escapeHtml(data.diff.rawPatch)}</code></pre></details>`
           : ""
       }`;

  const timelineHtml =
    data.timeline.length === 0
      ? `<p class="empty">暂无对话消息</p>`
      : data.timeline
          .map((msg, idx) => {
            if (!msg) return "";
            const isOwner = msg.kind === "owner";
            const isSystem = msg.kind === "system";
            const senderLabel = isOwner
              ? msg.sender?.label || "主人"
              : isSystem
                ? "系统"
                : msg.sender?.label || msg.author || "成员";
            const roleTag = isOwner ? "主人" : isSystem ? "系统" : getRoleLabel(msg.sender?.role);
            const metaParts = [formatTimestamp(msg.ts)];
            if (msg.meta?.model) metaParts.push(String(msg.meta.model));
            if (msg.meta?.elapsedMs) metaParts.push(`耗时 ${formatDuration(msg.meta.elapsedMs)}`);

            const bodyHtml = renderSafeMarkdownToHtml(String(msg.text ?? msg.content ?? ""));

            const attachmentsHtml =
              Array.isArray(msg.attachments) && msg.attachments.length > 0
                ? `<div style="margin-top:8px;font-size:12px;color:var(--muted);">附件：${msg.attachments
                    .map((a) => `<code>${escapeHtml(a.name || a.title || a.path || "attachment")}</code>`)
                    .join(" ")}</div>`
                : "";

            const actionsHtml =
              Array.isArray(msg.actions) && msg.actions.length > 0
                ? `<div style="margin-top:8px;">${msg.actions
                    .map(
                      (act) =>
                        `<div style="font-size:12px;margin-top:4px;"><span class="badge ${act.ok === false ? "badge-err" : "badge-ok"}">${escapeHtml(act.type || "action")}</span> ${escapeHtml(act.label || act.summary || "")}</div>`,
                    )
                    .join("")}</div>`
                : "";

            let thinkingHtml = "";
            if (includeThinking) {
              const thoughts = extractThinkingBlocks(msg);
              if (thoughts.length > 0) {
                thinkingHtml = `<details class="fold"><summary>思考过程（${thoughts.length} 段）</summary>${thoughts
                  .map((t) => `<pre class="code-block"><code>${escapeHtml(t)}</code></pre>`)
                  .join("")}</details>`;
              }
            }

            let toolsHtml = "";
            if (includeTools) {
              const tools = extractToolEntries(msg);
              if (tools.length > 0) {
                toolsHtml = `<details class="fold"><summary>工具调用记录（${tools.length} 步）</summary><ul>${tools
                  .map((t) => {
                    const dur = t.durationMs ? ` (${formatDuration(t.durationMs)})` : "";
                    const exit = t.exitCode !== null ? ` [exit=${t.exitCode}]` : "";
                    return `<li><span class="badge ${statusBadgeClass(t.state)}">${escapeHtml(t.state)}</span> <code>${escapeHtml(t.name)}</code>${escapeHtml(dur + exit)}${t.detail ? ` — <span>${escapeHtml(t.detail.slice(0, 260))}</span>` : ""}</li>`;
                  })
                  .join("")}</ul></details>`;
              }
            }

            return `<article class="msg ${isOwner ? "msg-owner" : ""}">
              <div class="msg-head">
                <div><span class="msg-author">#${idx + 1} ${escapeHtml(senderLabel)}</span> <span class="badge badge-neutral">${escapeHtml(roleTag)}</span></div>
                <div>${escapeHtml(metaParts.join(" · "))}</div>
              </div>
              <div class="msg-body">${bodyHtml}</div>
              ${attachmentsHtml}
              ${actionsHtml}
              ${thinkingHtml}
              ${toolsHtml}
            </article>`;
          })
          .join("\n");

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(data.title)} · 协作复盘报告</title>
  <style>${REPORT_CSS}</style>
</head>
<body>
  <div class="container">
    <header class="header">
      <h1>${escapeHtml(data.title)}</h1>
      <div class="meta-grid">
        <div class="meta-item"><strong>对话 ID：</strong><code>${escapeHtml(data.id || "—")}</code></div>
        <div class="meta-item"><strong>状态：</strong><span class="badge badge-neutral">${escapeHtml(data.status)}</span></div>
        <div class="meta-item"><strong>创建时间：</strong>${escapeHtml(formatTimestamp(data.createdAt))}</div>
        <div class="meta-item"><strong>最后更新：</strong>${escapeHtml(formatTimestamp(data.updatedAt))}</div>
        <div class="meta-item"><strong>导出时间：</strong>${escapeHtml(formatTimestamp(data.exportedAt))}</div>
        ${data.workspaceLabel ? `<div class="meta-item"><strong>工作区：</strong>${escapeHtml(data.workspaceLabel)}</div>` : ""}
        ${data.cwd ? `<div class="meta-item"><strong>工作目录：</strong><code>${escapeHtml(data.cwd)}</code></div>` : ""}
        ${safePreviewUrl ? `<div class="meta-item"><strong>预览域名：</strong><a href="${escapeHtml(safePreviewUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(safePreviewUrl)}</a></div>` : ""}
      </div>
    </header>

    <section class="section">
      <h2>成员列表（${data.members.length}）</h2>
      ${membersHtml}
    </section>

    ${conclusionsHtml}

    <section class="section">
      <h2>资源与测试清单（${data.resources.length}）</h2>
      ${resourcesHtml}
    </section>

    <section class="section">
      <h2>Git Diff 摘要</h2>
      ${diffHtml}
    </section>

    <section class="section">
      <h2>完整对话记录（${data.timeline.length}）</h2>
      ${timelineHtml}
    </section>
  </div>
</body>
</html>
`;
}
