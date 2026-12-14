(function () {
  const TABS = [
    { id: "skills", label: "Skills" },
    { id: "rules", label: "Rules" },
    { id: "mcp", label: "MCP" },
    { id: "hooks", label: "Hooks" },
    { id: "templates", label: "命令模板" },
  ];

  const HEALTH_LABELS = {
    healthy: "正常",
    warning: "警告",
    error: "异常",
    disabled: "已停用",
  };

  const SCOPE_LABELS = {
    global: "全局",
    project: "项目",
    workspace: "工作区",
  };

  let deps = {
    api: defaultApi,
    showToast: () => {},
    getCurrentCwd: () => "",
    cwd: "",
    onInsertTemplate: null,
  };

  const state = {
    hostEl: null,
    activeTab: "skills",
    search: "",
    scopeFilter: "all", // all | global | project
    loading: false,
    data: {
      cwd: "",
      skills: [],
      rules: [],
      mcpServers: [],
      hooks: [],
      templates: [],
      summary: {
        skillsCount: 0,
        rulesCount: 0,
        mcpCount: 0,
        mcpEnabledCount: 0,
        hooksCount: 0,
        templatesCount: 0,
        issuesCount: 0,
      },
    },
    busyMcpNames: new Set(),
    fileDrawer: null, // null | { path, title, content, originalContent, writable, redacted, mode: 'preview'|'edit', loading, saving, error }
    tplModal: null, // null | { isNew, saving, error, form: { id, cmd, title, desc, prompt, scope } }
    searchTimer: null,
  };

  async function defaultApi(url, opts = {}) {
    const resp = await fetch(url, {
      ...opts,
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "fetch",
        ...(opts.headers || {}),
      },
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.ok === false) {
      throw new Error(data.error || `HTTP ${resp.status}`);
    }
    return data;
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n <= 0) return "0 B";
    if (n < 1024) return `${n} B`;
    return `${(n / 1024).toFixed(1)} KB`;
  }

  function resolveCwd() {
    const dynamic = typeof deps.getCurrentCwd === "function" ? deps.getCurrentCwd() : "";
    return String(dynamic || deps.cwd || "").trim();
  }

  async function refresh({ silent = false } = {}) {
    if (!silent) {
      state.loading = true;
      render();
    }
    try {
      const cwd = resolveCwd();
      const qs = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
      const [extRes, tplRes] = await Promise.all([
        deps.api(`/api/extensions${qs}`),
        deps.api("/api/extensions/templates").catch(() => null),
      ]);
      const skills = Array.isArray(extRes?.skills) ? extRes.skills : [];
      const rules = Array.isArray(extRes?.rules) ? extRes.rules : [];
      const mcpServers = Array.isArray(extRes?.mcpServers) ? extRes.mcpServers : [];
      const hooks = Array.isArray(extRes?.hooks) ? extRes.hooks : [];
      const templates = Array.isArray(tplRes?.templates)
        ? tplRes.templates
        : Array.isArray(extRes?.templates)
          ? extRes.templates
          : [];

      const issuesCount = [...skills, ...rules, ...mcpServers, ...hooks].filter(
        (x) => x && (x.health === "error" || x.health === "warning"),
      ).length;

      state.data = {
        cwd: extRes?.cwd || cwd,
        skills,
        rules,
        mcpServers,
        hooks,
        templates,
        summary: {
          skillsCount: skills.length,
          rulesCount: rules.length,
          mcpCount: mcpServers.length,
          mcpEnabledCount: mcpServers.filter((m) => m.enabled).length,
          hooksCount: hooks.length,
          templatesCount: templates.length,
          issuesCount,
        },
      };
    } catch (err) {
      if (!silent) deps.showToast(`加载扩展中心失败: ${err.message}`, true);
    } finally {
      state.loading = false;
      render();
    }
  }

  async function openFileDrawer(filePath, title = "") {
    if (!filePath) return;
    state.fileDrawer = {
      path: filePath,
      title: title || filePath.split(/[\\/]/).pop() || filePath,
      content: "",
      originalContent: "",
      writable: false,
      redacted: false,
      mode: "preview",
      loading: true,
      saving: false,
      error: "",
    };
    render();
    try {
      const params = new URLSearchParams();
      params.set("path", filePath);
      const cwd = resolveCwd();
      if (cwd) params.set("cwd", cwd);
      const res = await deps.api(`/api/extensions/file?${params.toString()}`);
      if (state.fileDrawer && state.fileDrawer.path === filePath) {
        state.fileDrawer.content = String(res?.content ?? "");
        state.fileDrawer.originalContent = state.fileDrawer.content;
        state.fileDrawer.writable = Boolean(res?.writable);
        state.fileDrawer.redacted = Boolean(res?.redacted);
        state.fileDrawer.loading = false;
      }
    } catch (err) {
      if (state.fileDrawer && state.fileDrawer.path === filePath) {
        state.fileDrawer.error = err.message || "读取文件失败";
        state.fileDrawer.loading = false;
      }
    }
    render();
  }

  async function saveFileDrawer() {
    const drawer = state.fileDrawer;
    if (!drawer || !drawer.writable || drawer.saving) return;
    const editorEl = state.hostEl?.querySelector("#extFileEditor");
    if (editorEl) drawer.content = editorEl.value;
    drawer.saving = true;
    drawer.error = "";
    render();
    try {
      await deps.api("/api/extensions/file", {
        method: "PUT",
        body: JSON.stringify({
          path: drawer.path,
          content: drawer.content,
          cwd: resolveCwd(),
        }),
      });
      drawer.originalContent = drawer.content;
      drawer.saving = false;
      drawer.mode = "preview";
      deps.showToast(`已保存 ${drawer.title}`);
      await refresh({ silent: true });
    } catch (err) {
      drawer.saving = false;
      drawer.error = err.message || "保存文件失败";
      render();
    }
  }

  async function toggleMcp(server) {
    if (!server || state.busyMcpNames.has(server.name)) return;
    state.busyMcpNames.add(server.name);
    render();
    try {
      const nextEnabled = !server.enabled;
      const res = await deps.api("/api/extensions/mcp/toggle", {
        method: "POST",
        body: JSON.stringify({
          name: server.name,
          enabled: nextEnabled,
          configPath: server.configPath || "",
          cwd: resolveCwd(),
        }),
      });
      const updated = res?.server;
      if (updated) {
        const idx = state.data.mcpServers.findIndex(
          (m) => m.name === server.name && m.configPath === server.configPath,
        );
        if (idx >= 0) state.data.mcpServers[idx] = updated;
        state.data.summary.mcpEnabledCount = state.data.mcpServers.filter((m) => m.enabled).length;
      } else {
        await refresh({ silent: true });
      }
      deps.showToast(nextEnabled ? `已启用 MCP「${server.name}」` : `已停用 MCP「${server.name}」`);
    } catch (err) {
      deps.showToast(`切换 MCP 状态失败: ${err.message}`, true);
    } finally {
      state.busyMcpNames.delete(server.name);
      render();
    }
  }

  function openTemplateModal(tpl = null) {
    state.tplModal = {
      isNew: !tpl,
      saving: false,
      error: "",
      form: {
        id: tpl?.id || "",
        cmd: tpl?.cmd || "/",
        title: tpl?.title || "",
        desc: tpl?.desc || "",
        prompt: tpl?.prompt || "",
        scope: tpl?.scope || "global",
      },
    };
    render();
  }

  function readTemplateForm() {
    const root = state.hostEl;
    if (!root || !state.tplModal) return null;
    const f = state.tplModal.form;
    const val = (id) => {
      const el = root.querySelector(`#${id}`);
      return el ? el.value : undefined;
    };
    if (val("extTplCmd") !== undefined) f.cmd = val("extTplCmd");
    if (val("extTplTitle") !== undefined) f.title = val("extTplTitle");
    if (val("extTplDesc") !== undefined) f.desc = val("extTplDesc");
    if (val("extTplPrompt") !== undefined) f.prompt = val("extTplPrompt");
    if (val("extTplScope") !== undefined) f.scope = val("extTplScope");
    return f;
  }

  async function saveTemplateModal() {
    if (!state.tplModal || state.tplModal.saving) return;
    const f = readTemplateForm();
    if (!f) return;
    const cmd = String(f.cmd || "").trim();
    const prompt = String(f.prompt || "").trim();
    if (!cmd || cmd === "/") {
      state.tplModal.error = "请输入 Slash 命令名（例如 /review-pr）";
      render();
      return;
    }
    if (!prompt) {
      state.tplModal.error = "请输入命令模板 Prompt 内容";
      render();
      return;
    }

    state.tplModal.saving = true;
    state.tplModal.error = "";
    render();
    try {
      await deps.api("/api/extensions/templates", {
        method: "POST",
        body: JSON.stringify({
          ...(f.id ? { id: f.id } : {}),
          cmd,
          title: String(f.title || "").trim(),
          desc: String(f.desc || "").trim(),
          prompt,
          scope: f.scope || "global",
        }),
      });
      deps.showToast(state.tplModal.isNew ? `已创建命令模板 ${cmd}` : `已更新命令模板 ${cmd}`);
      state.tplModal = null;
      await refresh({ silent: true });
    } catch (err) {
      if (state.tplModal) {
        state.tplModal.saving = false;
        state.tplModal.error = err.message || "保存模板失败";
        render();
      }
    }
  }

  async function deleteTemplate(tpl) {
    if (!tpl) return;
    if (typeof window !== "undefined" && typeof window.confirm === "function") {
      if (!window.confirm(`确定删除自定义命令模板「${tpl.cmd}」吗？`)) return;
    }
    try {
      await deps.api(`/api/extensions/templates/${encodeURIComponent(tpl.id)}`, {
        method: "DELETE",
      });
      state.data.templates = state.data.templates.filter((t) => t.id !== tpl.id);
      state.data.summary.templatesCount = state.data.templates.length;
      deps.showToast(`已删除模板 ${tpl.cmd}`);
      render();
    } catch (err) {
      deps.showToast(`删除模板失败: ${err.message}`, true);
    }
  }

  function filterList(items, textFn) {
    const q = state.search.trim().toLowerCase();
    return items.filter((item) => {
      if (state.activeTab !== "templates" && state.scopeFilter !== "all" && item.scope !== state.scopeFilter) {
        return false;
      }
      if (!q) return true;
      return textFn(item).toLowerCase().includes(q);
    });
  }

  function renderHealthIndicator(health, message) {
    const h = health || "healthy";
    if (h !== "warning" && h !== "error") return "";
    const label = HEALTH_LABELS[h] || h;
    return `<span class="ext-health-note health-${esc(h)}" title="${esc(message || label)}"><span class="ext-health-dot" aria-hidden="true"></span>${esc(label)}</span>`;
  }

  function joinMeta(parts) {
    return parts.filter(Boolean).join(" · ");
  }

  function renderSkillsTab() {
    const list = filterList(
      state.data.skills,
      (s) => `${s.name} ${s.description} ${s.source} ${s.path}`,
    );
    if (list.length === 0) {
      return `<div class="empty-state">未扫描到匹配的 Skills（已扫描 ~/.gemini、~/.codex、~/.agents 及项目 .agents/skills）</div>`;
    }
    return `<div class="ext-list">
      ${list
        .map((s) => {
          const meta = joinMeta([
            SCOPE_LABELS[s.scope] || s.scope,
            s.source,
            s.sizeBytes ? formatBytes(s.sizeBytes) : "",
          ]);
          return `
          <article class="ext-card">
            <div class="ext-card-head">
              <div class="ext-row-main">
                <div class="ext-card-title-row">
                  <span class="ext-card-title">${esc(s.name)}</span>
                  ${renderHealthIndicator(s.health, s.healthMessage)}
                  ${meta ? `<span class="ext-meta-inline">${esc(meta)}</span>` : ""}
                </div>
                ${s.description ? `<div class="ext-card-desc" title="${esc(s.description)}">${esc(s.description)}</div>` : ""}
                <div class="ext-card-path" title="${esc(s.path)}">${esc(s.path)}</div>
              </div>
              <div class="ext-card-actions">
                <button type="button" class="ext-action-btn" data-ext-open-file="${esc(s.path)}" data-ext-open-title="${esc(s.name)}">${s.writable ? "编辑" : "查看"}</button>
              </div>
            </div>
          </article>`;
        })
        .join("")}
    </div>`;
  }

  function renderRulesTab() {
    const list = filterList(
      state.data.rules,
      (r) => `${r.name} ${r.title} ${r.description} ${r.trigger} ${r.path}`,
    );
    if (list.length === 0) {
      return `<div class="empty-state">未扫描到匹配的 Rules（AGENTS.md / CLAUDE.md / rules/*.md）</div>`;
    }
    return `<div class="ext-list">
      ${list
        .map((r) => {
          const meta = joinMeta([
            SCOPE_LABELS[r.scope] || r.scope,
            r.source,
            r.trigger ? `trigger: ${r.trigger}` : "",
            r.sizeBytes ? formatBytes(r.sizeBytes) : "",
          ]);
          return `
          <article class="ext-card">
            <div class="ext-card-head">
              <div class="ext-row-main">
                <div class="ext-card-title-row">
                  <span class="ext-card-title">${esc(r.title || r.name)}</span>
                  ${renderHealthIndicator(r.health, r.healthMessage)}
                  ${meta ? `<span class="ext-meta-inline">${esc(meta)}</span>` : ""}
                </div>
                ${r.description ? `<div class="ext-card-desc" title="${esc(r.description)}">${esc(r.description)}</div>` : ""}
                <div class="ext-card-path" title="${esc(r.path)}">${esc(r.path)}</div>
              </div>
              <div class="ext-card-actions">
                <button type="button" class="ext-action-btn" data-ext-open-file="${esc(r.path)}" data-ext-open-title="${esc(r.name)}">${r.writable ? "编辑" : "查看"}</button>
              </div>
            </div>
          </article>`;
        })
        .join("")}
    </div>`;
  }

  function renderMcpTab() {
    const list = filterList(
      state.data.mcpServers,
      (m) => `${m.name} ${m.command} ${m.url} ${m.source} ${(m.args || []).join(" ")}`,
    );
    if (list.length === 0) {
      return `<div class="empty-state">未扫描到匹配的 MCP Servers 配置</div>`;
    }
    return `<div class="ext-list">
      ${list
        .map((m) => {
          const busy = state.busyMcpNames.has(m.name);
          const cmdSummary = m.url
            ? m.url
            : [m.command, ...(m.args || [])].filter(Boolean).join(" ");
          const envPairs = Object.entries(m.env || {});
          const headerPairs = Object.entries(m.headers || {});
          const kvTips = [
            ...envPairs.map(([k, v]) => `env.${k}=${v}`),
            ...headerPairs.map(([k, v]) => `header.${k}=${v}`),
          ].join("\n");
          const meta = joinMeta([
            m.transport || "stdio",
            SCOPE_LABELS[m.scope] || m.scope,
            !m.enabled ? "已停用" : "",
            envPairs.length > 0 ? `${envPairs.length} 环境变量` : "",
            headerPairs.length > 0 ? `${headerPairs.length} 请求头` : "",
          ]);
          return `
            <article class="ext-card ${m.enabled ? "" : "is-disabled"}">
              <div class="ext-card-head">
                <div class="ext-mcp-left">
                  ${
                    !m.parseError
                      ? `<label class="ext-switch" title="${m.enabled ? "点击停用" : "点击启用"}">
                          <input type="checkbox" role="switch" data-ext-mcp-toggle="${esc(m.name)}" data-ext-mcp-cfg="${esc(m.configPath)}" ${m.enabled ? "checked" : ""} ${busy ? "disabled" : ""} />
                          <span class="ext-switch-track"></span>
                        </label>`
                      : ""
                  }
                  <div class="ext-row-main">
                    <div class="ext-card-title-row">
                      <span class="ext-card-title">${esc(m.name)}</span>
                      ${renderHealthIndicator(m.health, m.healthMessage)}
                      ${meta ? `<span class="ext-meta-inline" title="${esc(kvTips)}">${esc(meta)}</span>` : ""}
                    </div>
                    ${cmdSummary ? `<div class="ext-code-line" title="${esc(cmdSummary)}">${esc(cmdSummary)}</div>` : ""}
                    ${m.configPath ? `<div class="ext-card-path" title="${esc(m.configPath)}">${esc(m.configPath)}</div>` : ""}
                  </div>
                </div>
                ${
                  m.configPath
                    ? `<div class="ext-card-actions">
                        <button type="button" class="ext-action-btn" data-ext-open-file="${esc(m.configPath)}" data-ext-open-title="${esc(m.name)} 配置（已脱敏）">查看配置</button>
                      </div>`
                    : ""
                }
              </div>
            </article>`;
        })
        .join("")}
    </div>`;
  }

  function renderHooksTab() {
    const list = filterList(
      state.data.hooks,
      (h) => `${h.event} ${h.matcher} ${h.command} ${h.source} ${h.path}`,
    );
    if (list.length === 0) {
      return `<div class="empty-state">未在 settings.json 中发现匹配的 Hooks 配置</div>`;
    }
    return `<div class="ext-list">
      ${list
        .map((h) => {
          const meta = joinMeta([
            `matcher: ${h.matcher || "*"}`,
            SCOPE_LABELS[h.scope] || h.scope,
            h.timeout ? `${h.timeout}ms` : "",
          ]);
          return `
          <article class="ext-card">
            <div class="ext-card-head">
              <div class="ext-row-main">
                <div class="ext-card-title-row">
                  <span class="ext-card-title">${esc(h.event)}</span>
                  ${renderHealthIndicator(h.health, h.healthMessage)}
                  ${meta ? `<span class="ext-meta-inline">${esc(meta)}</span>` : ""}
                </div>
                ${h.command ? `<div class="ext-code-line" title="${esc(h.command)}">${esc(h.command)}</div>` : h.healthMessage ? `<div class="ext-card-desc is-muted">${esc(h.healthMessage)}</div>` : ""}
                <div class="ext-card-path" title="${esc(h.path)}">${esc(h.path)}</div>
              </div>
              <div class="ext-card-actions">
                <button type="button" class="ext-action-btn" data-ext-open-file="${esc(h.path)}" data-ext-open-title="Hooks 配置">查看文件</button>
              </div>
            </div>
          </article>`;
        })
        .join("")}
    </div>`;
  }

  function renderTemplatesTab() {
    const list = filterList(
      state.data.templates,
      (t) => `${t.cmd} ${t.title} ${t.desc} ${t.prompt} ${t.scope}`,
    );
    if (list.length === 0) {
      return `<div class="empty-state">${state.data.templates.length === 0 ? "暂无自定义命令模板，点击右上角「新建模板」创建高频快捷指令" : "没有匹配的命令模板"}</div>`;
    }
    return `<div class="ext-list">
      ${list
        .map(
          (t) => `
          <article class="ext-card">
            <div class="ext-card-head">
              <div class="ext-row-main">
                <div class="ext-card-title-row">
                  <span class="ext-cmd-pill">${esc(t.cmd)}</span>
                  ${t.title ? `<span class="ext-card-title">${esc(t.title)}</span>` : ""}
                  <span class="ext-meta-inline">${esc(SCOPE_LABELS[t.scope] || t.scope)}</span>
                </div>
                ${t.desc ? `<div class="ext-card-desc" title="${esc(t.desc)}">${esc(t.desc)}</div>` : ""}
                <pre class="ext-tpl-prompt">${esc(t.prompt)}</pre>
              </div>
              <div class="ext-card-actions">
                ${
                  typeof deps.onInsertTemplate === "function"
                    ? `<button type="button" class="ext-action-btn" data-ext-tpl-use="${esc(t.id)}">插入</button>`
                    : ""
                }
                <button type="button" class="ext-action-btn" data-ext-tpl-edit="${esc(t.id)}">编辑</button>
                <button type="button" class="ext-action-btn ext-btn-del" data-ext-tpl-del="${esc(t.id)}">删除</button>
              </div>
            </div>
          </article>`,
        )
        .join("")}
    </div>`;
  }

  function renderFileDrawerHtml() {
    const d = state.fileDrawer;
    if (!d) return "";
    const isDirty = d.content !== d.originalContent;
    return `
      <div class="ext-drawer-backdrop" data-ext-file-backdrop>
        <aside class="ext-drawer" role="dialog" aria-label="扩展文档预览与编辑">
          <div class="ext-drawer-head">
            <div style="min-width:0;">
              <div class="ext-drawer-title">${esc(d.title)}${isDirty ? " *" : ""}</div>
              <div class="ext-drawer-path" title="${esc(d.path)}">${esc(d.path)}</div>
            </div>
            <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
              ${
                d.writable
                  ? `<div class="ext-seg">
                      <button type="button" class="ext-seg-btn ${d.mode === "preview" ? "active" : ""}" data-ext-file-mode="preview">预览</button>
                      <button type="button" class="ext-seg-btn ${d.mode === "edit" ? "active" : ""}" data-ext-file-mode="edit">编辑</button>
                    </div>`
                  : `<span class="ext-muted">只读</span>`
              }
              <button type="button" class="btn btn-ghost btn-xs" data-ext-file-close>关闭</button>
            </div>
          </div>
          ${
            d.redacted
              ? `<div class="ext-banner-warn">该配置包含敏感字段，已自动脱敏展示，请通过卡片开关调整状态。</div>`
              : ""
          }
          ${d.error ? `<div class="ext-banner-err">${esc(d.error)}</div>` : ""}
          <div class="ext-drawer-body">
            ${
              d.loading
                ? `<div class="empty-state">读取文件中…</div>`
                : d.mode === "edit" && d.writable
                  ? `<textarea id="extFileEditor" class="ext-file-editor">${esc(d.content)}</textarea>`
                  : `<pre class="ext-file-preview">${esc(d.content)}</pre>`
            }
          </div>
          ${
            d.writable && d.mode === "edit"
              ? `<div class="ext-drawer-foot">
                  <span class="ext-muted">${d.content.length} 字符</span>
                  <div style="display:flex;gap:8px;">
                    <button type="button" class="btn btn-ghost btn-sm" data-ext-file-mode="preview" ${d.saving ? "disabled" : ""}>取消编辑</button>
                    <button type="button" class="btn btn-primary btn-sm" id="btnExtFileSave" ${d.saving || !isDirty ? "disabled" : ""}>${d.saving ? "保存中…" : "保存文件"}</button>
                  </div>
                </div>`
              : ""
          }
        </aside>
      </div>`;
  }

  function renderTemplateModalHtml() {
    const m = state.tplModal;
    if (!m) return "";
    const { isNew, saving, error, form } = m;
    return `
      <div class="ext-overlay" data-ext-tpl-backdrop>
        <div class="ext-modal" role="dialog" aria-modal="true" aria-label="${isNew ? "新建命令模板" : "编辑命令模板"}">
          <div class="ext-modal-head">
            <h3>${isNew ? "新建自定义 Slash 命令模板" : `编辑命令模板 · ${esc(form.cmd)}`}</h3>
            <button type="button" class="btn btn-ghost btn-xs" data-ext-tpl-close>关闭</button>
          </div>
          <div class="ext-modal-body">
            ${error ? `<div class="ext-banner-err">${esc(error)}</div>` : ""}
            <div class="form-row-3">
              <div class="field-group">
                <label class="field-label" for="extTplCmd">命令名（如 /review）</label>
                <input id="extTplCmd" type="text" class="input ext-mono" placeholder="/review" value="${esc(form.cmd)}" />
              </div>
              <div class="field-group">
                <label class="field-label" for="extTplTitle">展示标题</label>
                <input id="extTplTitle" type="text" class="input" placeholder="代码深度评审" value="${esc(form.title)}" />
              </div>
              <div class="field-group">
                <label class="field-label" for="extTplScope">作用域</label>
                <select id="extTplScope" class="select">
                  <option value="global" ${form.scope === "global" ? "selected" : ""}>全局</option>
                  <option value="workspace" ${form.scope === "workspace" ? "selected" : ""}>工作区</option>
                  <option value="project" ${form.scope === "project" ? "selected" : ""}>项目</option>
                </select>
              </div>
            </div>
            <div class="field-group">
              <label class="field-label" for="extTplDesc">简短说明（可选）</label>
              <input id="extTplDesc" type="text" class="input" placeholder="用于在命令补全列表展示用途" value="${esc(form.desc)}" />
            </div>
            <div class="field-group">
              <label class="field-label" for="extTplPrompt">Prompt 模板内容（必填）</label>
              <textarea id="extTplPrompt" class="textarea" rows="6" placeholder="输入可复用的提示词模板，可使用 {{selection}} 或具体步骤说明">${esc(form.prompt)}</textarea>
            </div>
          </div>
          <div class="ext-modal-foot">
            <button type="button" class="btn btn-ghost btn-sm" data-ext-tpl-close ${saving ? "disabled" : ""}>取消</button>
            <button type="button" class="btn btn-primary btn-sm" id="btnExtTplSave" ${saving ? "disabled" : ""}>${saving ? "保存中…" : isNew ? "创建模板" : "保存修改"}</button>
          </div>
        </div>
      </div>`;
  }

  function getTabCount(tabId) {
    const s = state.data.summary;
    if (tabId === "skills") return s.skillsCount;
    if (tabId === "rules") return s.rulesCount;
    if (tabId === "mcp") return s.mcpCount;
    if (tabId === "hooks") return s.hooksCount;
    if (tabId === "templates") return s.templatesCount;
    return 0;
  }

  function renderActiveTabContent() {
    if (state.loading && !state.data.skills.length && !state.data.rules.length && !state.data.mcpServers.length) {
      return `<div class="empty-state">正在扫描扩展与配置…</div>`;
    }
    if (state.activeTab === "skills") return renderSkillsTab();
    if (state.activeTab === "rules") return renderRulesTab();
    if (state.activeTab === "mcp") return renderMcpTab();
    if (state.activeTab === "hooks") return renderHooksTab();
    return renderTemplatesTab();
  }

  function render() {
    const host = state.hostEl;
    if (!host) return;
    const summary = state.data.summary;

    host.innerHTML = `
      <div class="ext-panel">
        <div class="ext-header">
          <div class="ext-header-title">
            <h2>扩展中心</h2>
            ${
              summary.issuesCount > 0
                ? `<span class="ext-health-note health-warning"><span class="ext-health-dot" aria-hidden="true"></span>${summary.issuesCount} 项需关注</span>`
                : ""
            }
            ${state.data.cwd ? `<span class="ext-cwd-text" title="${esc(state.data.cwd)}">${esc(state.data.cwd)}</span>` : ""}
          </div>
          <div class="ext-header-actions">
            ${
              state.activeTab === "templates"
                ? `<button type="button" class="btn btn-primary btn-sm" id="btnExtNewTpl">新建模板</button>`
                : ""
            }
            <button type="button" class="btn btn-ghost btn-sm" id="btnExtRefresh" ${state.loading ? "disabled" : ""}>重新扫描</button>
          </div>
        </div>

        <div class="ext-toolbar">
          <div class="ext-tabs" role="tablist">
            ${TABS.map(
              (t) => `
              <button type="button" role="tab" aria-selected="${state.activeTab === t.id}" class="ext-tab ${state.activeTab === t.id ? "active" : ""}" data-ext-tab="${t.id}">
                <span>${esc(t.label)}</span>
                <span class="ext-tab-count">${getTabCount(t.id)}</span>
              </button>`,
            ).join("")}
          </div>

          <div class="ext-filters">
            ${
              state.activeTab !== "templates"
                ? `<select id="extScopeFilter" class="select ext-scope-select">
                    <option value="all" ${state.scopeFilter === "all" ? "selected" : ""}>全部范围</option>
                    <option value="global" ${state.scopeFilter === "global" ? "selected" : ""}>全局</option>
                    <option value="project" ${state.scopeFilter === "project" ? "selected" : ""}>当前项目</option>
                  </select>`
                : ""
            }
            <input id="extSearchInput" type="search" class="input ext-search" placeholder="搜索名称、路径、命令或说明…" value="${esc(state.search)}" />
          </div>
        </div>

        <div class="ext-content">${renderActiveTabContent()}</div>

        ${renderFileDrawerHtml()}
        ${renderTemplateModalHtml()}
      </div>`;

    bindEvents(host);
  }

  function bindEvents(host) {
    host.querySelector("#btnExtRefresh")?.addEventListener("click", () => void refresh());
    host.querySelector("#btnExtNewTpl")?.addEventListener("click", () => openTemplateModal(null));

    host.querySelectorAll("[data-ext-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.activeTab = btn.getAttribute("data-ext-tab") || "skills";
        render();
      });
    });

    const scopeSel = host.querySelector("#extScopeFilter");
    if (scopeSel) {
      scopeSel.addEventListener("change", () => {
        state.scopeFilter = scopeSel.value || "all";
        render();
      });
    }

    const searchInput = host.querySelector("#extSearchInput");
    if (searchInput) {
      searchInput.addEventListener("input", () => {
        state.search = searchInput.value;
        clearTimeout(state.searchTimer);
        state.searchTimer = setTimeout(() => {
          const caret = searchInput.selectionStart;
          render();
          const nextEl = state.hostEl?.querySelector("#extSearchInput");
          if (nextEl) {
            nextEl.focus();
            if (typeof caret === "number") nextEl.setSelectionRange(caret, caret);
          }
        }, 120);
      });
    }

    host.querySelectorAll("[data-ext-open-file]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const p = btn.getAttribute("data-ext-open-file") || "";
        const title = btn.getAttribute("data-ext-open-title") || "";
        void openFileDrawer(p, title);
      });
    });

    host.querySelectorAll("[data-ext-mcp-toggle]").forEach((input) => {
      input.addEventListener("change", () => {
        const name = input.getAttribute("data-ext-mcp-toggle") || "";
        const cfg = input.getAttribute("data-ext-mcp-cfg") || "";
        const srv = state.data.mcpServers.find((m) => m.name === name && m.configPath === cfg) ||
          state.data.mcpServers.find((m) => m.name === name);
        if (srv) void toggleMcp(srv);
      });
    });

    host.querySelectorAll("[data-ext-tpl-edit]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-ext-tpl-edit") || "";
        const tpl = state.data.templates.find((t) => t.id === id);
        if (tpl) openTemplateModal(tpl);
      });
    });

    host.querySelectorAll("[data-ext-tpl-del]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-ext-tpl-del") || "";
        const tpl = state.data.templates.find((t) => t.id === id);
        if (tpl) void deleteTemplate(tpl);
      });
    });

    host.querySelectorAll("[data-ext-tpl-use]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-ext-tpl-use") || "";
        const tpl = state.data.templates.find((t) => t.id === id);
        if (tpl && typeof deps.onInsertTemplate === "function") {
          deps.onInsertTemplate(tpl);
        }
      });
    });

    // File drawer bindings
    host.querySelectorAll("[data-ext-file-close]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.fileDrawer = null;
        render();
      });
    });
    const fileBackdrop = host.querySelector("[data-ext-file-backdrop]");
    if (fileBackdrop) {
      fileBackdrop.addEventListener("click", (e) => {
        if (e.target === fileBackdrop) {
          state.fileDrawer = null;
          render();
        }
      });
    }
    host.querySelectorAll("[data-ext-file-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!state.fileDrawer) return;
        const editorEl = host.querySelector("#extFileEditor");
        if (editorEl) state.fileDrawer.content = editorEl.value;
        const nextMode = btn.getAttribute("data-ext-file-mode") || "preview";
        if (nextMode === "preview" && btn.textContent?.includes("取消")) {
          state.fileDrawer.content = state.fileDrawer.originalContent;
        }
        state.fileDrawer.mode = nextMode;
        render();
      });
    });
    const editorEl = host.querySelector("#extFileEditor");
    if (editorEl) {
      editorEl.addEventListener("input", () => {
        if (!state.fileDrawer) return;
        state.fileDrawer.content = editorEl.value;
        const saveBtn = host.querySelector("#btnExtFileSave");
        if (saveBtn) {
          saveBtn.disabled = state.fileDrawer.saving || state.fileDrawer.content === state.fileDrawer.originalContent;
        }
      });
    }
    host.querySelector("#btnExtFileSave")?.addEventListener("click", () => void saveFileDrawer());

    // Template modal bindings
    host.querySelectorAll("[data-ext-tpl-close]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.tplModal = null;
        render();
      });
    });
    const tplBackdrop = host.querySelector("[data-ext-tpl-backdrop]");
    if (tplBackdrop) {
      tplBackdrop.addEventListener("click", (e) => {
        if (e.target === tplBackdrop) {
          state.tplModal = null;
          render();
        }
      });
    }
    host.querySelector("#btnExtTplSave")?.addEventListener("click", () => void saveTemplateModal());
  }

  window.WorkbenchExtensionsPanel = {
    init(injectedDeps = {}) {
      deps = { ...deps, ...injectedDeps };
      if (typeof deps.api !== "function") deps.api = defaultApi;
    },
    renderInto(hostEl) {
      state.hostEl = hostEl || null;
      if (!state.hostEl) return;
      render();
      void refresh();
    },
    refresh() {
      return refresh();
    },
  };
})();
