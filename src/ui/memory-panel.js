(function () {
  const KIND_LABELS = {
    workflow: "工作流",
    pitfall: "避坑经验",
    preference: "偏好口径",
    repo_knowledge: "仓库约定",
  };

  const ROLE_LABELS = {
    all: "全角色",
    moderator: "主管理",
    dev: "研发",
    qa: "测试",
    mr_review: "MR 评审",
    custom: "自定义",
  };

  let deps = {
    api: null,
    showToast: () => {},
    openSettingsModal: () => {},
    openModal: () => {},
    closeModal: () => {},
    onOpenChat: () => {},
    fmtShortAgo: (ts) => (ts ? new Date(ts).toLocaleString("zh-CN", { hour12: false }) : ""),
  };

  const panelState = {
    subtab: "active", // active | pending | inactive | logs
    kind: "all",
    repoKey: "",
    q: "",
    items: [],
    stats: { total: 0, active: 0, pending: 0, archived: 0, superseded: 0, repos: [] },
    logs: [],
    loading: false,
    editing: null, // null | { isNew, ...fields }
    exporting: null, // null | { memory, format, targetScope, preview, loading, error }
    distillingChatIds: new Set(),
    searchDebounce: null,
  };

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function updatePendingBadges(stats) {
    const pending = Number(stats?.pending || 0);
    const badge = document.getElementById("memoryPendingBadge");
    if (badge) {
      badge.textContent = String(pending);
      badge.classList.toggle("hidden", pending <= 0);
    }
  }

  function isMemoryPanelVisible() {
    const modal = document.getElementById("settingsModal");
    const panel = document.getElementById("settings-panel-memory");
    return Boolean(modal && !modal.classList.contains("hidden") && panel && panel.classList.contains("active"));
  }

  async function load({ silent = false } = {}) {
    if (!deps.api) return;
    if (!silent) {
      panelState.loading = true;
      render();
    }
    try {
      if (panelState.subtab === "logs") {
        const [memRes, logRes] = await Promise.all([
          deps.api("/api/memories?limit=1&includeContent=false"),
          deps.api("/api/memories/distill-logs?limit=60"),
        ]);
        if (memRes.stats) {
          panelState.stats = memRes.stats;
          updatePendingBadges(memRes.stats);
        }
        panelState.logs = Array.isArray(logRes.logs) ? logRes.logs : [];
      } else {
        const params = new URLSearchParams();
        params.set("status", panelState.subtab);
        if (panelState.kind && panelState.kind !== "all") params.set("kind", panelState.kind);
        if (panelState.repoKey) {
          if (panelState.repoKey === "__global__") params.set("scope", "global");
          else params.set("repoKey", panelState.repoKey);
        }
        if (panelState.q.trim()) params.set("q", panelState.q.trim());
        params.set("includeContent", "true");
        params.set("limit", "150");

        const res = await deps.api(`/api/memories?${params.toString()}`);
        panelState.items = Array.isArray(res.items) ? res.items : [];
        if (res.stats) {
          panelState.stats = res.stats;
          updatePendingBadges(res.stats);
        }
      }
    } catch (err) {
      if (!silent) deps.showToast(`加载长期记忆失败: ${err.message}`, true);
    } finally {
      panelState.loading = false;
      render();
    }
  }

  function renderEditorHtml() {
    const ed = panelState.editing;
    if (!ed) return "";
    const rolesVal = Array.isArray(ed.roles) ? ed.roles : ["all"];
    const roleCheckboxes = Object.entries(ROLE_LABELS)
      .map(
        ([k, label]) =>
          `<label class="checkbox-inline" style="font-size:12px;"><input type="checkbox" data-mem-ed-role="${esc(k)}" ${rolesVal.includes(k) ? "checked" : ""} /><span>${esc(label)}</span></label>`,
      )
      .join("");

    return `
      <div class="mem-editor-card" id="memEditorCard">
        <div class="mem-editor-header">
          <span>${ed.isNew ? "新建长期记忆" : `编辑记忆 · ${esc(ed.id)}`}</span>
          <button type="button" class="btn btn-ghost btn-sm" data-mem-ed-cancel>取消</button>
        </div>
        <div class="form-row-3">
          <div class="field-group">
            <label class="field-label">类型</label>
            <select id="memEdKind" class="select">
              ${Object.entries(KIND_LABELS)
                .map(([k, v]) => `<option value="${esc(k)}" ${ed.kind === k ? "selected" : ""}>${esc(v)}</option>`)
                .join("")}
            </select>
          </div>
          <div class="field-group">
            <label class="field-label">作用域</label>
            <select id="memEdScope" class="select">
              <option value="global" ${ed.scope !== "repo" ? "selected" : ""}>全局（跨仓库）</option>
              <option value="repo" ${ed.scope === "repo" ? "selected" : ""}>指定仓库</option>
            </select>
          </div>
          <div class="field-group">
            <label class="field-label">仓库名（repoKey）</label>
            <input type="text" id="memEdRepoKey" class="input mono" placeholder="如 my-backend-service" value="${esc(ed.repoKey || "")}" />
          </div>
        </div>
        <div class="field-group">
          <label class="field-label">标题（必填）</label>
          <input type="text" id="memEdTitle" class="input" placeholder="简明概括工作流或避坑结论" value="${esc(ed.title || "")}" />
        </div>
        <div class="field-group">
          <label class="field-label">适用 / 触发场景</label>
          <input type="text" id="memEdTrigger" class="input" placeholder="什么情况下应该激活或遵循这条经验" value="${esc(ed.trigger || "")}" />
        </div>
        <div class="field-group">
          <label class="field-label">一句话摘要</label>
          <input type="text" id="memEdSummary" class="input" placeholder="用于索引匹配与卡片概览（留空自动取正文首行）" value="${esc(ed.summary || "")}" />
        </div>
        <div class="field-group">
          <label class="field-label">详细步骤 / 经验正文（必填）</label>
          <textarea id="memEdContent" class="textarea" rows="5" placeholder="写明可复用的步骤、命令或根因修复要点">${esc(ed.content || "")}</textarea>
        </div>
        <div class="form-row-2">
          <div class="field-group">
            <label class="field-label">避坑禁区（每行一条，可选）</label>
            <textarea id="memEdAntiPatterns" class="textarea" rows="2" placeholder="不要直接运行全局 pnpm run dev">${esc((ed.antiPatterns || []).join("\n"))}</textarea>
          </div>
          <div class="field-group">
            <label class="field-label">标签（逗号分隔）</label>
            <input type="text" id="memEdTags" class="input" placeholder="worktree, 单测, mr" value="${esc((ed.tags || []).join(", "))}" />
            <div style="margin-top:8px; display:flex; flex-wrap:wrap; gap:10px; align-items:center;">
              <label class="checkbox-inline" style="font-size:12px;">
                <input type="checkbox" id="memEdPinned" ${ed.pinned ? "checked" : ""} />
                <span>置顶优先注入</span>
              </label>
              <select id="memEdStatus" class="select" style="width:auto; min-width:100px;">
                <option value="active" ${ed.status === "active" ? "selected" : ""}>已生效</option>
                <option value="pending" ${ed.status === "pending" ? "selected" : ""}>待审核</option>
                <option value="archived" ${ed.status === "archived" ? "selected" : ""}>已归档</option>
              </select>
            </div>
          </div>
        </div>
        <div class="field-group">
          <label class="field-label">适用角色</label>
          <div style="display:flex; flex-wrap:wrap; gap:10px;">${roleCheckboxes}</div>
        </div>
        <div style="display:flex; justify-content:flex-end; gap:8px;">
          <button type="button" class="btn btn-ghost btn-sm" data-mem-ed-cancel>取消</button>
          <button type="button" class="btn btn-primary btn-sm" id="btnMemEdSave">${ed.isNew ? "创建记忆" : "保存修改"}</button>
        </div>
      </div>`;
  }

  function renderExportDialogHtml() {
    const ex = panelState.exporting;
    if (!ex) return "";
    const mem = ex.memory;
    const isRepoAvailable = Boolean(mem.scope === "repo" && mem.repoKey);
    return `
      <div class="mem-editor-card" id="memExportCard">
        <div class="mem-editor-header">
          <span>导出到 Antigravity · ${esc(mem.title)}</span>
          <button type="button" class="btn btn-ghost btn-sm" data-mem-export-close>关闭</button>
        </div>
        <div class="form-row-2">
          <div class="field-group">
            <label class="field-label">导出格式</label>
            <select id="memExportFormat" class="select">
              <option value="skill" ${ex.format === "skill" ? "selected" : ""}>Antigravity Skill（独立 SKILL.md，适合工作流）</option>
              <option value="rule" ${ex.format === "rule" ? "selected" : ""}>Antigravity Rule（workbench-memories.md 托管规则）</option>
            </select>
          </div>
          <div class="field-group">
            <label class="field-label">导出位置</label>
            <select id="memExportScope" class="select">
              <option value="global" ${ex.targetScope === "global" ? "selected" : ""}>全局（~/.gemini/config/）</option>
              <option value="repo" ${ex.targetScope === "repo" ? "selected" : ""} ${isRepoAvailable ? "" : ""}>项目仓库（.agents/）${mem.repoKey ? ` · ${esc(mem.repoKey)}` : ""}</option>
            </select>
          </div>
        </div>
        ${
          ex.error
            ? `<div class="mem-flag-banner">${esc(ex.error)}</div>`
            : ex.loading
              ? `<div class="muted" style="font-size:12px;">正在生成导出预览...</div>`
              : ex.preview
                ? `
                  <div class="field-group">
                    <label class="field-label">目标文件路径${ex.preview.alreadyExists ? "（已存在，将增量更新/覆盖）" : "（新建文件）"}</label>
                    <div class="mem-export-path">${esc(ex.preview.targetPath)}</div>
                  </div>
                  <div class="field-group">
                    <label class="field-label">内容预览</label>
                    <pre class="mem-export-preview">${esc(ex.preview.previewContent)}</pre>
                  </div>`
                : ""
        }
        <div style="display:flex; justify-content:flex-end; gap:8px;">
          <button type="button" class="btn btn-ghost btn-sm" data-mem-export-close>取消</button>
          <button type="button" class="btn btn-primary btn-sm" id="btnConfirmMemExport" ${ex.loading || ex.error || !ex.preview ? "disabled" : ""}>确认写入本地文件</button>
        </div>
      </div>`;
  }

  function renderCardHtml(mem) {
    const kindLabel = KIND_LABELS[mem.kind] || mem.kind;
    const scopeLabel = mem.scope === "repo" && mem.repoKey ? `仓库 · ${mem.repoKey}` : "全局";
    const rolesLabel = (mem.roles || ["all"]).map((r) => ROLE_LABELS[r] || r).join("/");
    const confPct = Math.round(Number(mem.confidence ?? 0.8) * 100);
    const flagged = Number(mem.flagCount || 0) > 0 && mem.lastFlagReason;
    const evidences = Array.isArray(mem.evidence) ? mem.evidence.filter((e) => e && e.chatId) : [];
    const seenChats = new Set();
    const uniqueEvidences = [];
    for (const ev of evidences) {
      if (seenChats.has(ev.chatId)) continue;
      seenChats.add(ev.chatId);
      uniqueEvidences.push(ev);
    }

    const actions = [];
    if (mem.status === "pending") {
      actions.push(`<button type="button" class="btn btn-primary btn-sm" data-mem-approve="${esc(mem.id)}">采纳生效</button>`);
      actions.push(`<button type="button" class="btn btn-secondary btn-sm" data-mem-edit="${esc(mem.id)}">编辑</button>`);
      actions.push(`<button type="button" class="btn btn-ghost btn-sm" data-mem-archive="${esc(mem.id)}">忽略归档</button>`);
    } else if (mem.status === "active") {
      actions.push(
        `<button type="button" class="btn btn-ghost btn-sm" data-mem-pin="${esc(mem.id)}">${mem.pinned ? "取消置顶" : "置顶"}</button>`,
      );
      actions.push(`<button type="button" class="btn btn-secondary btn-sm" data-mem-edit="${esc(mem.id)}">编辑</button>`);
      actions.push(`<button type="button" class="btn btn-secondary btn-sm" data-mem-export="${esc(mem.id)}">导出 AGY</button>`);
      actions.push(`<button type="button" class="btn btn-ghost btn-sm" data-mem-archive="${esc(mem.id)}">停用</button>`);
    } else {
      actions.push(`<button type="button" class="btn btn-secondary btn-sm" data-mem-approve="${esc(mem.id)}">重新启用</button>`);
      actions.push(`<button type="button" class="btn btn-ghost btn-sm" data-mem-edit="${esc(mem.id)}">查看编辑</button>`);
      actions.push(`<button type="button" class="btn btn-ghost btn-sm" style="color:var(--red);" data-mem-delete="${esc(mem.id)}">删除</button>`);
    }

    return `
      <article class="mem-card${mem.pinned ? " is-pinned" : ""}${flagged ? " is-flagged" : ""}" data-mem-id="${esc(mem.id)}">
        <div class="mem-card-head">
          <div class="mem-card-title-wrap">
            <div class="mem-card-badges">
              <span class="mem-badge kind-${esc(mem.kind)}">${esc(kindLabel)}</span>
              <span class="mem-badge">${esc(scopeLabel)}</span>
              <span class="mem-badge">${esc(rolesLabel)}</span>
              ${mem.pinned ? `<span class="mem-badge is-pin">置顶</span>` : ""}
              ${mem.status === "pending" ? `<span class="mem-badge is-pending">待审核</span>` : ""}
              ${mem.status === "superseded" ? `<span class="mem-badge">已被替代</span>` : ""}
            </div>
            <div class="mem-card-title">${esc(mem.title)}</div>
          </div>
          <div class="mem-card-meta">
            <span>置信 ${confPct}%</span>
            <span>命中 ${Number(mem.hitCount || 0)}</span>
            <span>v${Number(mem.version || 1)}</span>
            <span>${esc(deps.fmtShortAgo(mem.updatedAt || mem.createdAt))}</span>
          </div>
        </div>
        ${flagged ? `<div class="mem-flag-banner">Agent 纠偏反馈：${esc(mem.lastFlagReason)}</div>` : ""}
        ${mem.trigger ? `<div class="mem-card-trigger"><strong>适用场景：</strong>${esc(mem.trigger)}</div>` : ""}
        <div class="mem-card-body">${esc(mem.content || mem.summary || "")}</div>
        ${
          Array.isArray(mem.antiPatterns) && mem.antiPatterns.length > 0
            ? `<div class="mem-card-anti"><strong>避坑禁区：</strong>${esc(mem.antiPatterns.join("；"))}</div>`
            : ""
        }
        ${
          Array.isArray(mem.tags) && mem.tags.length > 0
            ? `<div class="mem-card-tags">${mem.tags.map((t) => `<span class="mem-tag">#${esc(t)}</span>`).join("")}</div>`
            : ""
        }
        <div class="mem-card-footer">
          <div class="mem-evidence-links">
            ${
              uniqueEvidences.length > 0
                ? `<span>来源：</span>${uniqueEvidences
                    .slice(0, 3)
                    .map(
                      (ev) =>
                        `<button type="button" class="mem-evidence-btn" data-mem-open-chat="${esc(ev.chatId)}">${esc(ev.chatTitle || ev.chatId)}</button>`,
                    )
                    .join(" · ")}`
                : `<span class="mono">${esc(mem.id)}</span>`
            }
          </div>
          <div class="mem-card-actions">${actions.join("")}</div>
        </div>
      </article>`;
  }

  function renderLogsHtml() {
    if (!panelState.logs.length) {
      return `<div class="empty-state">暂无提炼记录。归档协作对话、MR 合入或点击对话顶栏「提炼经验」后会在此记录审计详情。</div>`;
    }
    return `
      <div class="mem-log-list">
        ${panelState.logs
          .map((log) => {
            const statusTag = log.ok
              ? `<span class="tag tag-green">成功</span>`
              : `<span class="tag tag-red">失败</span>`;
            const counts = log.ok
              ? `新增 ${Number(log.createdCount || 0)} · 更新 ${Number(log.updatedCount || 0)} · 替代 ${Number(log.supersededCount || 0)} · 耗时 ${Math.round(Number(log.elapsedMs || 0) / 100) / 10}s`
              : esc(log.error || "未知错误");
            return `
              <div class="mem-log-item">
                <div class="mem-log-top">
                  <div style="display:flex; align-items:center; gap:6px; min-width:0;">
                    ${statusTag}
                    <strong>${esc(log.chatTitle || log.chatId || "协作对话")}</strong>
                    <span class="mem-badge">${esc(log.reason || "auto")}</span>
                    ${log.repoKey ? `<span class="mem-badge">${esc(log.repoKey)}</span>` : ""}
                  </div>
                  <span class="muted">${esc(deps.fmtShortAgo(log.ts))}</span>
                </div>
                <div class="muted">${counts}${log.summaryNote ? ` · ${esc(log.summaryNote)}` : ""}</div>
              </div>`;
          })
          .join("")}
      </div>`;
  }

  function render() {
    const root = document.getElementById("memoryPanelRoot");
    if (!root) return;

    const st = panelState.stats || {};
    const inactiveCount = Number(st.archived || 0) + Number(st.superseded || 0);
    const repoOptions = [
      `<option value="" ${!panelState.repoKey ? "selected" : ""}>全部作用域</option>`,
      `<option value="__global__" ${panelState.repoKey === "__global__" ? "selected" : ""}>仅全局</option>`,
      ...(st.repos || []).map(
        (r) => `<option value="${esc(r)}" ${panelState.repoKey === r ? "selected" : ""}>仓库 · ${esc(r)}</option>`,
      ),
    ].join("");

    const bodyHtml =
      panelState.loading
        ? `<div class="empty-state">加载中...</div>`
        : panelState.subtab === "logs"
          ? renderLogsHtml()
          : panelState.items.length === 0
            ? `<div class="empty-state">${
                panelState.subtab === "pending"
                  ? "暂无待审核记忆。"
                  : "暂无符合条件的长期记忆。你可以点击「+ 新建记忆」，或在任意协作对话顶栏点击「提炼经验」沉淀工作流与避坑教训。"
              }</div>`
            : `<div class="mem-list">${panelState.items.map(renderCardHtml).join("")}</div>`;

    root.innerHTML = `
      <div class="mem-toolbar">
        <div class="mem-subtabs">
          <button type="button" class="mem-subtab ${panelState.subtab === "active" ? "active" : ""}" data-mem-subtab="active">
            <span>已生效</span>
            <span class="mem-subtab-count">${Number(st.active || 0)}</span>
          </button>
          <button type="button" class="mem-subtab ${panelState.subtab === "pending" ? "active" : ""}" data-mem-subtab="pending">
            <span>待审核</span>
            <span class="mem-subtab-count ${Number(st.pending || 0) > 0 ? "is-pending" : ""}">${Number(st.pending || 0)}</span>
          </button>
          <button type="button" class="mem-subtab ${panelState.subtab === "inactive" ? "active" : ""}" data-mem-subtab="inactive">
            <span>已归档/替代</span>
            <span class="mem-subtab-count">${inactiveCount}</span>
          </button>
          <button type="button" class="mem-subtab ${panelState.subtab === "logs" ? "active" : ""}" data-mem-subtab="logs">
            <span>提炼日志</span>
          </button>
        </div>
        <div class="header-actions">
          <button type="button" class="btn btn-secondary btn-sm" id="btnMemRefresh">刷新</button>
          <button type="button" class="btn btn-primary btn-sm" id="btnMemNew">+ 新建记忆</button>
        </div>
      </div>

      ${
        panelState.subtab !== "logs"
          ? `<div class="mem-filters">
              <input type="search" id="memSearchInput" class="input" placeholder="搜索标题、适用场景、标签或仓库..." value="${esc(panelState.q)}" />
              <select id="memKindFilter" class="select">
                <option value="all" ${panelState.kind === "all" ? "selected" : ""}>全部类型</option>
                ${Object.entries(KIND_LABELS)
                  .map(([k, v]) => `<option value="${esc(k)}" ${panelState.kind === k ? "selected" : ""}>${esc(v)}</option>`)
                  .join("")}
              </select>
              <select id="memRepoFilter" class="select">${repoOptions}</select>
            </div>`
          : ""
      }

      ${renderEditorHtml()}
      ${renderExportDialogHtml()}
      ${bodyHtml}
    `;

    bindPanelEvents(root);
  }

  async function refreshExportPreview() {
    const ex = panelState.exporting;
    if (!ex || !deps.api) return;
    ex.loading = true;
    ex.error = "";
    render();
    try {
      const res = await deps.api(`/api/memories/${encodeURIComponent(ex.memory.id)}/export-agy`, {
        method: "POST",
        body: JSON.stringify({
          format: ex.format,
          targetScope: ex.targetScope,
          dryRun: true,
        }),
      });
      ex.preview = res;
    } catch (err) {
      ex.preview = null;
      ex.error = err.message || "生成预览失败";
    } finally {
      ex.loading = false;
      render();
    }
  }

  function bindPanelEvents(root) {
    root.querySelectorAll("[data-mem-subtab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        panelState.subtab = btn.getAttribute("data-mem-subtab") || "active";
        panelState.editing = null;
        panelState.exporting = null;
        void load();
      });
    });

    root.querySelector("#btnMemRefresh")?.addEventListener("click", () => void load());

    root.querySelector("#btnMemNew")?.addEventListener("click", () => {
      panelState.exporting = null;
      panelState.editing = {
        isNew: true,
        kind: "workflow",
        scope: "global",
        repoKey: "",
        roles: ["all"],
        title: "",
        trigger: "",
        summary: "",
        content: "",
        antiPatterns: [],
        tags: [],
        pinned: false,
        status: "active",
      };
      if (panelState.subtab === "logs") panelState.subtab = "active";
      render();
    });

    const searchEl = root.querySelector("#memSearchInput");
    searchEl?.addEventListener("input", () => {
      panelState.q = searchEl.value;
      clearTimeout(panelState.searchDebounce);
      panelState.searchDebounce = setTimeout(() => void load({ silent: true }), 220);
    });

    root.querySelector("#memKindFilter")?.addEventListener("change", (ev) => {
      panelState.kind = ev.target.value;
      void load();
    });

    root.querySelector("#memRepoFilter")?.addEventListener("change", (ev) => {
      panelState.repoKey = ev.target.value;
      void load();
    });

    // Editor controls
    root.querySelectorAll("[data-mem-ed-cancel]").forEach((b) =>
      b.addEventListener("click", () => {
        panelState.editing = null;
        render();
      }),
    );

    root.querySelector("#btnMemEdSave")?.addEventListener("click", async () => {
      const ed = panelState.editing;
      if (!ed) return;
      const checkedRoles = [...root.querySelectorAll("[data-mem-ed-role]:checked")].map((el) =>
        el.getAttribute("data-mem-ed-role"),
      );
      const payload = {
        kind: root.querySelector("#memEdKind")?.value || "workflow",
        scope: root.querySelector("#memEdScope")?.value || "global",
        repoKey: root.querySelector("#memEdRepoKey")?.value?.trim() || "",
        title: root.querySelector("#memEdTitle")?.value?.trim() || "",
        trigger: root.querySelector("#memEdTrigger")?.value?.trim() || "",
        summary: root.querySelector("#memEdSummary")?.value?.trim() || "",
        content: root.querySelector("#memEdContent")?.value?.trim() || "",
        antiPatterns: String(root.querySelector("#memEdAntiPatterns")?.value || "")
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean),
        tags: String(root.querySelector("#memEdTags")?.value || "")
          .split(/[,，]+/)
          .map((s) => s.trim())
          .filter(Boolean),
        roles: checkedRoles.length ? checkedRoles : ["all"],
        pinned: Boolean(root.querySelector("#memEdPinned")?.checked),
        status: root.querySelector("#memEdStatus")?.value || "active",
      };
      if (!payload.title || !payload.content) {
        deps.showToast("请填写标题和详细内容", true);
        return;
      }
      try {
        if (ed.isNew) {
          await deps.api("/api/memories", { method: "POST", body: JSON.stringify(payload) });
          deps.showToast("已创建长期记忆");
        } else {
          await deps.api(`/api/memories/${encodeURIComponent(ed.id)}`, {
            method: "PATCH",
            body: JSON.stringify(payload),
          });
          deps.showToast("已更新长期记忆");
        }
        panelState.editing = null;
        await load({ silent: true });
      } catch (err) {
        deps.showToast(`保存失败: ${err.message}`, true);
      }
    });

    // Export controls
    root.querySelectorAll("[data-mem-export-close]").forEach((b) =>
      b.addEventListener("click", () => {
        panelState.exporting = null;
        render();
      }),
    );

    root.querySelector("#memExportFormat")?.addEventListener("change", (ev) => {
      if (!panelState.exporting) return;
      panelState.exporting.format = ev.target.value;
      void refreshExportPreview();
    });

    root.querySelector("#memExportScope")?.addEventListener("change", (ev) => {
      if (!panelState.exporting) return;
      panelState.exporting.targetScope = ev.target.value;
      void refreshExportPreview();
    });

    root.querySelector("#btnConfirmMemExport")?.addEventListener("click", async () => {
      const ex = panelState.exporting;
      if (!ex) return;
      try {
        const res = await deps.api(`/api/memories/${encodeURIComponent(ex.memory.id)}/export-agy`, {
          method: "POST",
          body: JSON.stringify({
            format: ex.format,
            targetScope: ex.targetScope,
            dryRun: false,
          }),
        });
        deps.showToast(`已导出到 ${res.targetPath}`);
        panelState.exporting = null;
        render();
      } catch (err) {
        deps.showToast(`导出失败: ${err.message}`, true);
      }
    });

    // Card actions
    root.querySelectorAll("[data-mem-approve]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-mem-approve");
        try {
          await deps.api(`/api/memories/${encodeURIComponent(id)}`, {
            method: "PATCH",
            body: JSON.stringify({ status: "active", bumpVersion: false }),
          });
          deps.showToast("记忆已生效");
          await load({ silent: true });
        } catch (err) {
          deps.showToast(err.message, true);
        }
      });
    });

    root.querySelectorAll("[data-mem-archive]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-mem-archive");
        try {
          await deps.api(`/api/memories/${encodeURIComponent(id)}`, {
            method: "PATCH",
            body: JSON.stringify({ status: "archived", pinned: false, bumpVersion: false }),
          });
          deps.showToast("已停用并归档该记忆");
          await load({ silent: true });
        } catch (err) {
          deps.showToast(err.message, true);
        }
      });
    });

    root.querySelectorAll("[data-mem-pin]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-mem-pin");
        const mem = panelState.items.find((x) => x.id === id);
        if (!mem) return;
        try {
          await deps.api(`/api/memories/${encodeURIComponent(id)}`, {
            method: "PATCH",
            body: JSON.stringify({ pinned: !mem.pinned, bumpVersion: false }),
          });
          deps.showToast(!mem.pinned ? "已置顶，后续对话将优先注入" : "已取消置顶");
          await load({ silent: true });
        } catch (err) {
          deps.showToast(err.message, true);
        }
      });
    });

    root.querySelectorAll("[data-mem-edit]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-mem-edit");
        const mem = panelState.items.find((x) => x.id === id);
        if (!mem) return;
        panelState.exporting = null;
        panelState.editing = { isNew: false, ...mem };
        render();
        root.querySelector("#memEditorCard")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      });
    });

    root.querySelectorAll("[data-mem-export]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-mem-export");
        const mem = panelState.items.find((x) => x.id === id);
        if (!mem) return;
        panelState.editing = null;
        panelState.exporting = {
          memory: mem,
          format: mem.kind === "workflow" ? "skill" : "rule",
          targetScope: mem.scope === "repo" && mem.repoKey ? "repo" : "global",
          preview: null,
          loading: true,
          error: "",
        };
        void refreshExportPreview();
      });
    });

    root.querySelectorAll("[data-mem-delete]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-mem-delete");
        const mem = panelState.items.find((x) => x.id === id);
        if (!confirm(`确定永久删除记忆「${mem?.title || id}」吗？`)) return;
        try {
          await deps.api(`/api/memories/${encodeURIComponent(id)}`, { method: "DELETE" });
          deps.showToast("已永久删除记忆");
          await load({ silent: true });
        } catch (err) {
          deps.showToast(err.message, true);
        }
      });
    });

    root.querySelectorAll("[data-mem-open-chat]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const chatId = btn.getAttribute("data-mem-open-chat");
        if (!chatId) return;
        deps.closeModal("settingsModal");
        deps.onOpenChat(chatId);
      });
    });
  }

  async function distillChat(chatId, { force = false, buttonEl = null } = {}) {
    if (!chatId || !deps.api) return null;
    if (panelState.distillingChatIds.has(chatId)) {
      deps.showToast("当前对话正在提炼经验，请稍候...");
      return null;
    }
    panelState.distillingChatIds.add(chatId);
    const prevHtml = buttonEl ? buttonEl.innerHTML : "";
    if (buttonEl) {
      buttonEl.disabled = true;
      buttonEl.textContent = "提炼中...";
    }
    try {
      const res = await deps.api(`/api/chats/${encodeURIComponent(chatId)}/distill-memory`, {
        method: "POST",
        body: JSON.stringify({ force }),
      });
      if (res.stats) updatePendingBadges(res.stats);
      if (res.skipped) {
        deps.showToast("暂无新的可提炼对话内容（如需全量重扫可在设置或稍后重试）");
      } else {
        const c = (res.created || []).length;
        const u = (res.updated || []).length;
        const s = (res.superseded || []).length;
        if (c + u + s === 0) {
          deps.showToast("已完成扫描，本轮无新增可复用长期经验");
        } else {
          deps.showToast(`经验提炼完成：新增 ${c} 条，更新 ${u} 条${s ? `，替代 ${s} 条` : ""}`);
        }
      }
      if (isMemoryPanelVisible()) void load({ silent: true });
      return res;
    } catch (err) {
      deps.showToast(`提炼经验失败: ${err.message}`, true);
      return null;
    } finally {
      panelState.distillingChatIds.delete(chatId);
      if (buttonEl) {
        buttonEl.disabled = false;
        buttonEl.innerHTML = prevHtml;
      }
    }
  }

  function openInjectedMemoriesModal(chat) {
    const listEl = document.getElementById("injectedMemoriesList");
    const titleEl = document.getElementById("injectedMemoriesTitle");
    if (!listEl) return;
    const memories = Array.isArray(chat?.injectedMemories) ? chat.injectedMemories : [];
    if (titleEl) {
      titleEl.textContent = `本对话已注入的长期记忆（${memories.length} 条）`;
    }
    if (memories.length === 0) {
      listEl.innerHTML = `<div class="empty-state">本对话暂未命中长期记忆。</div>`;
    } else {
      listEl.innerHTML = `
        <div class="mem-injected-list">
          ${memories
            .map(
              (m) => `
                <div class="mem-injected-row">
                  <div class="mem-injected-row-head">
                    <div class="mem-card-badges">
                      <span class="mem-badge kind-${esc(m.kind)}">${esc(KIND_LABELS[m.kind] || m.kind)}</span>
                      <span class="mem-badge">${esc(m.scope === "repo" && m.repoKey ? m.repoKey : "全局")}</span>
                      ${m.memberLabel ? `<span class="mem-badge">注入给 ${esc(m.memberLabel)}</span>` : ""}
                    </div>
                    <button type="button" class="btn btn-ghost btn-sm" data-injected-open-mem="${esc(m.id)}">管理</button>
                  </div>
                  <div class="mem-card-title">${esc(m.title)}</div>
                  ${m.summary ? `<div class="muted" style="font-size:12px;">${esc(m.summary)}</div>` : ""}
                </div>`,
            )
            .join("")}
        </div>`;

      listEl.querySelectorAll("[data-injected-open-mem]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const memId = btn.getAttribute("data-injected-open-mem") || "";
          deps.closeModal("injectedMemoriesModal");
          panelState.subtab = "active";
          panelState.q = "";
          deps.openSettingsModal("memory");
          void load().then(() => {
            const target = panelState.items.find((x) => x.id === memId);
            if (target) {
              panelState.editing = { isNew: false, ...target };
              render();
            }
          });
        });
      });
    }
    deps.openModal("injectedMemoriesModal");
  }

  window.WorkbenchMemoryPanel = {
    init(injectedDeps = {}) {
      deps = { ...deps, ...injectedDeps };
    },
    onOpenTab() {
      void load();
    },
    onStatusUpdate(status) {
      if (status?.memory?.stats) {
        panelState.stats = status.memory.stats;
        updatePendingBadges(status.memory.stats);
      }
    },
    onMemoryUpdatedEvent(payload) {
      if (payload?.stats) {
        panelState.stats = payload.stats;
        updatePendingBadges(payload.stats);
      }
      if (isMemoryPanelVisible()) {
        void load({ silent: true });
      }
    },
    onDistillStatusEvent(payload) {
      if (!payload) return;
      if (payload.status === "done" && payload.reason !== "manual") {
        const total =
          Number(payload.createdCount || 0) + Number(payload.updatedCount || 0) + Number(payload.supersededCount || 0);
        if (total > 0) {
          deps.showToast(
            `后台已从「${payload.chatTitle || "对话"}」自动沉淀 ${total} 条长期记忆`,
          );
        }
      }
      if (isMemoryPanelVisible()) {
        void load({ silent: true });
      }
    },
    distillChat,
    openInjectedMemoriesModal,
    isDistilling(chatId) {
      return panelState.distillingChatIds.has(chatId);
    },
  };
})();
