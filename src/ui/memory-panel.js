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

  const HYGIENE_TYPE_LABELS = {
    merge: "合并去重",
    archive: "归档噪音",
    fix_scope: "修正归属",
    approve: "采纳生效",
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
    batchBusy: false,
    selectedIds: new Set(),
    expandedItemIds: new Set(),
    editing: null, // null | { isNew, ...fields }
    exporting: null, // null | { memory, format, targetScope, preview, loading, error }
    hygiene: {
      open: false,
      loading: false,
      applying: false,
      rollingBack: false,
      useLlm: false,
      scannedCount: 0,
      proposals: [],
      selectedKeys: new Set(),
      expandedKeys: new Set(),
      error: "",
      latestBackup: null, // null | { backupId, createdAt, count }
      lastApplyResult: null, // null | { appliedCount, backupId }
      requestSeq: 0,
    },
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

  function askConfirm(message) {
    if (typeof deps.confirm === "function") return Boolean(deps.confirm(message));
    if (typeof window !== "undefined" && typeof window.confirm === "function") {
      return Boolean(window.confirm(message));
    }
    if (typeof confirm === "function") return Boolean(confirm(message));
    return true;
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

  function normalizeBackupInfo(raw) {
    if (!raw) return null;
    if (typeof raw === "string") {
      const id = raw.trim();
      return id ? { backupId: id, createdAt: null, count: null } : null;
    }
    if (typeof raw === "object") {
      const id = String(raw.backupId || raw.id || "").trim();
      if (!id) return null;
      return {
        backupId: id,
        createdAt: raw.createdAt || raw.ts || raw.timestamp || null,
        count: raw.count ?? raw.memoryCount ?? raw.appliedCount ?? null,
      };
    }
    return null;
  }

  function extractBackupFromResponse(res) {
    if (!res || typeof res !== "object") return null;
    return (
      normalizeBackupInfo(res.latestBackup) ||
      normalizeBackupInfo(res.hygiene?.latestBackup) ||
      normalizeBackupInfo(res.backup) ||
      (res.backupId
        ? normalizeBackupInfo({
            backupId: res.backupId,
            createdAt: res.createdAt || Date.now(),
            count: res.appliedCount ?? res.count ?? null,
          })
        : null)
    );
  }

  function normalizeProposalType(rawType) {
    const t = String(rawType || "").trim().toLowerCase();
    if (t === "merge" || t === "dedupe" || t === "deduplicate") return "merge";
    if (t === "archive" || t === "noise" || t === "prune") return "archive";
    if (t === "fix_scope" || t === "fixscope" || t === "rescope" || t === "reclassify" || t === "update_scope") {
      return "fix_scope";
    }
    if (t === "approve" || t === "activate") return "approve";
    return t || "archive";
  }

  function getProposalKey(proposal, index) {
    const id = String(proposal?.id || "").trim();
    return id || `prop_${index}`;
  }

  function isProposalRecommended(proposal) {
    if (typeof proposal?.defaultSelected === "boolean") {
      return proposal.defaultSelected;
    }
    return Number(proposal?.confidence ?? 0) >= 0.8;
  }

  function resolveProposalTitles(proposal) {
    const titles = [];
    const seen = new Set();
    const pushTitle = (val) => {
      const s = String(val || "").trim();
      if (!s || seen.has(s)) return;
      seen.add(s);
      titles.push(s);
    };

    const itemById = new Map();
    for (const item of panelState.items) {
      if (item && item.id) itemById.set(item.id, item);
    }

    const collectFromObjects = (arr) => {
      if (!Array.isArray(arr)) return;
      for (const entry of arr) {
        if (typeof entry === "string") {
          pushTitle(itemById.get(entry)?.title || entry);
        } else if (entry && typeof entry === "object") {
          pushTitle(entry.title || itemById.get(entry.id)?.title || entry.id);
        }
      }
    };

    if (proposal?.memory && typeof proposal.memory === "object") {
      pushTitle(proposal.memory.title || itemById.get(proposal.memory.id)?.title || proposal.memory.id);
    }
    if (proposal?.target && typeof proposal.target === "object") {
      pushTitle(proposal.target.title || itemById.get(proposal.target.id)?.title || proposal.target.id);
    }

    collectFromObjects(proposal?.memories);
    collectFromObjects(proposal?.sourceMemories);
    collectFromObjects(proposal?.items);

    if (Array.isArray(proposal?.targetTitles)) proposal.targetTitles.forEach(pushTitle);
    if (Array.isArray(proposal?.memoryTitles)) proposal.memoryTitles.forEach(pushTitle);
    if (Array.isArray(proposal?.sourceTitles)) proposal.sourceTitles.forEach(pushTitle);
    if (Array.isArray(proposal?.titles)) proposal.titles.forEach(pushTitle);

    if (proposal?.targetTitle) pushTitle(proposal.targetTitle);
    if (proposal?.memoryTitle) pushTitle(proposal.memoryTitle);

    if (titles.length > 0) {
      return titles;
    }

    const idCandidates = [];
    if (proposal?.targetId) idCandidates.push(proposal.targetId);
    if (proposal?.memoryId) idCandidates.push(proposal.memoryId);
    if (Array.isArray(proposal?.targetIds)) idCandidates.push(...proposal.targetIds);
    if (Array.isArray(proposal?.sourceIds)) idCandidates.push(...proposal.sourceIds);
    if (Array.isArray(proposal?.memoryIds)) idCandidates.push(...proposal.memoryIds);
    if (Array.isArray(proposal?.ids)) idCandidates.push(...proposal.ids);

    for (const id of idCandidates) {
      const matchedTitle = itemById.get(id)?.title;
      if (matchedTitle) pushTitle(matchedTitle);
    }

    if (titles.length === 0 && proposal?.title) {
      pushTitle(proposal.title);
    }

    if (titles.length === 0 && proposal?.mergedDraft?.title) {
      pushTitle(proposal.mergedDraft.title);
    }

    if (titles.length === 0) {
      for (const id of idCandidates) {
        pushTitle(id);
      }
    }

    return titles;
  }

  function describeScopeChange(proposal) {
    const patch =
      (proposal?.patch && typeof proposal.patch === "object" ? proposal.patch : null) ||
      (proposal?.updates && typeof proposal.updates === "object" ? proposal.updates : null) ||
      {};
    const nextScope = String(
      proposal?.suggestedScope ??
        proposal?.proposedScope ??
        proposal?.newScope ??
        proposal?.targetScope ??
        proposal?.toScope ??
        patch.scope ??
        "",
    ).trim();
    const nextRepo = String(
      proposal?.suggestedRepoKey ??
        proposal?.proposedRepoKey ??
        proposal?.newRepoKey ??
        proposal?.targetRepoKey ??
        proposal?.toRepoKey ??
        patch.repoKey ??
        "",
    ).trim();
    if (!nextScope && !nextRepo) return "";
    if (nextScope === "repo" || nextRepo) {
      return `建议调整归属：仓库${nextRepo ? ` · ${nextRepo}` : ""}`;
    }
    if (nextScope === "global") {
      return "建议调整归属：全局（跨仓库）";
    }
    return `建议调整归属：${nextScope}`;
  }

  function summarizeHygieneCounts(proposals) {
    const counts = { merge: 0, archive: 0, fix_scope: 0, approve: 0 };
    for (const p of proposals || []) {
      const t = normalizeProposalType(p?.type);
      if (t in counts) counts[t]++;
    }
    return counts;
  }

  function pruneSelectedIds() {
    const validIds = new Set(panelState.items.map((x) => x.id));
    for (const id of [...panelState.selectedIds]) {
      if (!validIds.has(id)) panelState.selectedIds.delete(id);
    }
  }

  function pruneExpandedIds() {
    if (panelState.q.trim() || panelState.kind !== "all" || panelState.repoKey) return;
    const validIds = new Set(panelState.items.map((x) => x.id));
    for (const id of [...panelState.expandedItemIds]) {
      if (!validIds.has(id)) panelState.expandedItemIds.delete(id);
    }
  }

  function getSelectedIdsInView() {
    const validIds = new Set(panelState.items.map((x) => x.id));
    return [...panelState.selectedIds].filter((id) => validIds.has(id));
  }

  function getExpandedIdsInView() {
    const validIds = new Set(panelState.items.map((x) => x.id));
    return [...panelState.expandedItemIds].filter((id) => validIds.has(id));
  }

  function isSelectableSubtab(subtab) {
    return subtab === "active" || subtab === "pending" || subtab === "inactive";
  }

  function buildMetaLine(mem) {
    const parts = [];
    parts.push(KIND_LABELS[mem.kind] || mem.kind || "经验");
    parts.push(mem.scope === "repo" && mem.repoKey ? `仓库 ${mem.repoKey}` : "全局");
    const roles = Array.isArray(mem.roles) ? mem.roles.filter(Boolean) : [];
    const customRoles = roles.filter((r) => r !== "all");
    if (customRoles.length > 0) {
      parts.push(customRoles.map((r) => ROLE_LABELS[r] || r).join("/"));
    }
    if (mem.pinned) parts.push("置顶");
    if (mem.status === "pending") parts.push("待审核");
    if (mem.status === "superseded") parts.push("已被替代");
    if (mem.status === "archived") parts.push("已归档");
    return parts.join(" · ");
  }

  function buildCompactSummary(mem) {
    const rawSummary = String(mem?.summary || "").trim();
    if (rawSummary) return rawSummary.replace(/\s+/g, " ").trim();
    const rawContent = String(mem?.content || "").trim();
    if (!rawContent) return "";
    const firstLine = rawContent
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    return (firstLine || rawContent).replace(/\s+/g, " ").trim();
  }

  function matchesAnySelector(el, selector) {
    if (!el || typeof el.matches !== "function") return false;
    try {
      return el.matches(selector);
    } catch {
      return false;
    }
  }

  function findAncestorMatching(startEl, selector, stopAt) {
    if (!startEl) return null;
    if (typeof startEl.closest === "function") {
      const matched = startEl.closest(selector);
      if (!matched) return null;
      if (!stopAt) return matched;
      let cur = matched;
      while (cur) {
        if (cur === stopAt) return matched;
        cur = cur.parentNode;
      }
      return null;
    }
    let cur = startEl;
    while (cur && cur !== stopAt) {
      if (matchesAnySelector(cur, selector)) return cur;
      cur = cur.parentNode;
    }
    return cur === stopAt && matchesAnySelector(cur, selector) ? cur : null;
  }

  function toggleItemExpanded(id) {
    if (!id) return;
    if (panelState.expandedItemIds.has(id)) panelState.expandedItemIds.delete(id);
    else panelState.expandedItemIds.add(id);
    render();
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
        if (memRes?.stats) {
          panelState.stats = memRes.stats;
          updatePendingBadges(memRes.stats);
        }
        if (memRes && typeof memRes === "object" && "latestBackup" in memRes) {
          panelState.hygiene.latestBackup = normalizeBackupInfo(memRes.latestBackup);
        } else {
          const discoveredBackup = extractBackupFromResponse(memRes);
          if (discoveredBackup) panelState.hygiene.latestBackup = discoveredBackup;
        }
        panelState.logs = Array.isArray(logRes?.logs) ? logRes.logs : [];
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
        panelState.items = Array.isArray(res?.items) ? res.items : [];
        pruneSelectedIds();
        pruneExpandedIds();
        if (res?.stats) {
          panelState.stats = res.stats;
          updatePendingBadges(res.stats);
        }
        if (res && typeof res === "object" && "latestBackup" in res) {
          panelState.hygiene.latestBackup = normalizeBackupInfo(res.latestBackup);
        } else {
          const discoveredBackup = extractBackupFromResponse(res);
          if (discoveredBackup) panelState.hygiene.latestBackup = discoveredBackup;
        }
      }
    } catch (err) {
      if (!silent) deps.showToast(`加载长期记忆失败: ${err.message}`, true);
    } finally {
      panelState.loading = false;
      render();
    }
  }

  async function runBatchAction(ids, action) {
    if (!deps.api || panelState.batchBusy) return null;
    const cleanIds = [...new Set((ids || []).map((id) => String(id || "").trim()).filter(Boolean))];
    if (!cleanIds.length) {
      deps.showToast("请先选择至少一条记忆", true);
      return null;
    }
    panelState.batchBusy = true;
    render();
    try {
      const res = await deps.api("/api/memories/batch", {
        method: "POST",
        body: JSON.stringify({ ids: cleanIds, action }),
      });
      if (res?.stats) {
        panelState.stats = res.stats;
        updatePendingBadges(res.stats);
      }
      panelState.selectedIds.clear();
      for (const id of cleanIds) panelState.expandedItemIds.delete(id);
      const count = Number(res?.count ?? res?.affected ?? res?.updatedCount ?? cleanIds.length);
      const actionLabel = action === "approve" ? "采纳" : action === "delete" ? "删除" : "归档";
      deps.showToast(`已批量${actionLabel} ${count} 条记忆`);
      await load({ silent: true });
      return res;
    } catch (err) {
      deps.showToast(`批量操作失败: ${err.message}`, true);
      return null;
    } finally {
      panelState.batchBusy = false;
      render();
    }
  }

  async function runHygieneAnalyze({ useLlm = false } = {}) {
    if (!deps.api) return null;
    const hy = panelState.hygiene;
    const seq = ++hy.requestSeq;
    hy.open = true;
    hy.useLlm = Boolean(useLlm);
    hy.loading = true;
    hy.error = "";
    hy.lastApplyResult = null;
    panelState.editing = null;
    panelState.exporting = null;
    render();

    try {
      const res = await deps.api("/api/memories/hygiene/analyze", {
        method: "POST",
        body: JSON.stringify({ useLlm: Boolean(useLlm) }),
      });
      if (seq !== hy.requestSeq) return null;

      const proposals = Array.isArray(res?.proposals) ? res.proposals : [];
      hy.proposals = proposals;
      hy.scannedCount = Number(
        res?.scannedCount ??
          res?.summary?.scannedCount ??
          res?.summary?.scanned ??
          res?.summary?.totalScanned ??
          res?.totalScanned ??
          Number(panelState.stats.active || 0) + Number(panelState.stats.pending || 0),
      );
      hy.selectedKeys = new Set();
      hy.expandedKeys = new Set();
      proposals.forEach((p, idx) => {
        if (isProposalRecommended(p)) {
          hy.selectedKeys.add(getProposalKey(p, idx));
        }
      });
      const backup = extractBackupFromResponse(res);
      if (res && typeof res === "object" && "latestBackup" in res) {
        hy.latestBackup = normalizeBackupInfo(res.latestBackup);
      } else if (backup) {
        hy.latestBackup = backup;
      }
      if (res?.stats) {
        panelState.stats = res.stats;
        updatePendingBadges(res.stats);
      }
      return res;
    } catch (err) {
      if (seq !== hy.requestSeq) return null;
      hy.error = err.message || "体检分析失败";
      deps.showToast(`体检分析失败: ${hy.error}`, true);
      return null;
    } finally {
      if (seq === hy.requestSeq) {
        hy.loading = false;
        render();
      }
    }
  }

  async function runHygieneApply() {
    if (!deps.api) return null;
    const hy = panelState.hygiene;
    if (hy.applying || hy.loading || hy.rollingBack) return null;

    const selectedEntries = [];
    hy.proposals.forEach((proposal, idx) => {
      const key = getProposalKey(proposal, idx);
      if (hy.selectedKeys.has(key)) {
        selectedEntries.push({ key, proposal });
      }
    });

    if (!selectedEntries.length) {
      deps.showToast("请先勾选需要应用的体检提案", true);
      return null;
    }

    const selectedProposals = selectedEntries.map((e) => e.proposal);
    const appliedKeySet = new Set(selectedEntries.map((e) => e.key));

    hy.applying = true;
    hy.error = "";
    render();

    try {
      const res = await deps.api("/api/memories/hygiene/apply", {
        method: "POST",
        body: JSON.stringify({ proposals: selectedProposals }),
      });
      const backup = extractBackupFromResponse(res);
      if (backup) hy.latestBackup = backup;
      if (res?.stats) {
        panelState.stats = res.stats;
        updatePendingBadges(res.stats);
      }
      const appliedCount = Number(res?.appliedCount ?? res?.applied?.length ?? selectedProposals.length);
      hy.lastApplyResult = {
        appliedCount,
        backupId: backup?.backupId || hy.latestBackup?.backupId || "",
      };
      // Remove applied proposals while keeping remaining unselected proposals intact
      const remaining = [];
      hy.proposals.forEach((p, idx) => {
        const key = getProposalKey(p, idx);
        if (!appliedKeySet.has(key)) {
          remaining.push(p);
        }
      });
      hy.proposals = remaining;
      hy.selectedKeys = new Set();
      hy.expandedKeys.clear();
      deps.showToast(`已应用 ${appliedCount} 条清理提案（已自动备份，可随时撤销）`);
      await load({ silent: true });
      return res;
    } catch (err) {
      hy.error = err.message || "应用清理提案失败";
      deps.showToast(`应用清理提案失败: ${hy.error}`, true);
      return null;
    } finally {
      hy.applying = false;
      render();
    }
  }

  async function runHygieneRollback() {
    if (!deps.api) return null;
    const hy = panelState.hygiene;
    const backup = hy.latestBackup;
    if (!backup?.backupId || hy.rollingBack || hy.applying) return null;

    hy.rollingBack = true;
    hy.error = "";
    render();

    try {
      const res = await deps.api("/api/memories/hygiene/rollback", {
        method: "POST",
        body: JSON.stringify({ backupId: backup.backupId }),
      });
      if (res && typeof res === "object" && "latestBackup" in res) {
        hy.latestBackup = normalizeBackupInfo(res.latestBackup);
      } else {
        const nextBackup = extractBackupFromResponse(res);
        hy.latestBackup = nextBackup && nextBackup.backupId !== backup.backupId ? nextBackup : null;
      }
      hy.lastApplyResult = null;
      if (res?.stats) {
        panelState.stats = res.stats;
        updatePendingBadges(res.stats);
      }
      deps.showToast("已撤销上次清理，记忆库已恢复");
      await load({ silent: true });
      hy.rollingBack = false;
      if (hy.open) {
        await runHygieneAnalyze({ useLlm: hy.useLlm });
      }
      return res;
    } catch (err) {
      hy.error = err.message || "回滚失败";
      deps.showToast(`撤销清理失败: ${hy.error}`, true);
      return null;
    } finally {
      hy.rollingBack = false;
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
          <input type="text" id="memEdSummary" class="input" placeholder="用于索引匹配与列表概览（留空自动取正文首行）" value="${esc(ed.summary || "")}" />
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
              <option value="repo" ${ex.targetScope === "repo" ? "selected" : ""}>项目仓库（.agents/）${mem.repoKey ? ` · ${esc(mem.repoKey)}` : ""}</option>
            </select>
          </div>
        </div>
        ${
          ex.error
            ? `<div class="mem-error-bar">${esc(ex.error)}</div>`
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

  function renderBatchBarHtml() {
    if (!isSelectableSubtab(panelState.subtab) || panelState.items.length === 0) return "";
    const selectedIds = getSelectedIdsInView();
    const selectedCount = selectedIds.length;
    const totalCount = panelState.items.length;
    const allSelected = totalCount > 0 && selectedCount === totalCount;
    const busyAttr = panelState.batchBusy ? "disabled" : "";

    const batchButtons = [];
    if (selectedCount > 0) {
      if (panelState.subtab === "pending") {
        batchButtons.push(
          `<button type="button" class="mem-action-btn is-emphasis" data-mem-batch-action="approve" ${busyAttr}>批量采纳</button>`,
        );
        batchButtons.push(
          `<button type="button" class="mem-action-btn" data-mem-batch-action="archive" ${busyAttr}>批量归档</button>`,
        );
      } else if (panelState.subtab === "active") {
        batchButtons.push(
          `<button type="button" class="mem-action-btn" data-mem-batch-action="archive" ${busyAttr}>批量归档</button>`,
        );
      } else if (panelState.subtab === "inactive") {
        batchButtons.push(
          `<button type="button" class="mem-action-btn is-emphasis" data-mem-batch-action="approve" ${busyAttr}>批量启用</button>`,
        );
        batchButtons.push(
          `<button type="button" class="mem-action-btn is-danger" data-mem-batch-action="delete" ${busyAttr}>批量删除</button>`,
        );
      }
      batchButtons.push(
        `<button type="button" class="mem-action-btn" id="btnMemBatchClear" ${busyAttr}>取消选择</button>`,
      );
    }

    const pendingQuickActions =
      panelState.subtab === "pending"
        ? `
          <div class="mem-batch-quick">
            <button type="button" class="mem-action-btn is-emphasis" id="btnMemApproveAllPending" ${busyAttr}>全部采纳</button>
            <button type="button" class="mem-action-btn is-danger" id="btnMemClearAllPending" ${busyAttr}>清空全部待审（归档）</button>
          </div>`
        : "";

    return `
      <div class="mem-batch-bar${selectedCount > 0 ? " has-selection" : ""}" id="memBatchBar">
        <div class="mem-batch-left">
          <label class="mem-batch-select-all">
            <input type="checkbox" class="mem-checkbox" id="memSelectAllCheckbox" ${allSelected ? "checked" : ""} ${busyAttr} />
            <span>全选当前列表</span>
          </label>
          ${selectedCount > 0 ? `<span class="mem-batch-count" id="memBatchSelectedCount">已选 ${selectedCount} 条</span>` : ""}
          ${batchButtons.length > 0 ? `<div class="mem-batch-actions">${batchButtons.join("")}</div>` : ""}
        </div>
        ${pendingQuickActions}
      </div>`;
  }

  function renderHygienePanelHtml() {
    const hy = panelState.hygiene;
    if (!hy.open) return "";

    const counts = summarizeHygieneCounts(hy.proposals);
    const totalProposals = hy.proposals.length;
    const selectedCount = hy.proposals.reduce(
      (acc, p, idx) => acc + (hy.selectedKeys.has(getProposalKey(p, idx)) ? 1 : 0),
      0,
    );
    const busy = hy.loading || hy.applying || hy.rollingBack;

    const summaryText = `共扫描 ${hy.scannedCount} 条 · 重复合并 ${counts.merge} · 建议归档 ${counts.archive} · 修正归属 ${counts.fix_scope} · 建议采纳 ${counts.approve}`;

    const applyNoticeHtml = hy.lastApplyResult
      ? `
        <div class="mem-hygiene-notice" id="memHygieneAppliedNotice">
          <span>已完成清理：已应用 ${hy.lastApplyResult.appliedCount} 条提案${hy.lastApplyResult.backupId ? ` · 自动备份 ${esc(hy.lastApplyResult.backupId)}` : ""}</span>
          ${
            hy.latestBackup
              ? `<button type="button" class="mem-action-btn is-emphasis" data-hygiene-rollback-inline ${busy ? "disabled" : ""}>撤销上次清理（回滚）</button>`
              : ""
          }
        </div>`
      : "";

    let listBodyHtml = "";
    if (hy.loading) {
      listBodyHtml = `<div class="empty-state">${hy.useLlm ? "正在执行深度 AI 体检分析，请稍候..." : "正在快速扫描记忆库..."}</div>`;
    } else if (totalProposals === 0) {
      listBodyHtml = `<div class="empty-state">${
        hy.lastApplyResult
          ? "当前已勾选的清理提案已全部处理完成，可点击「重新扫描」复查或「返回列表」。"
          : hy.useLlm
            ? "深度体检未发现需要合并、归档或修正归属的记忆条目。"
            : "快速初筛未发现明显重复或噪音记忆。如需语义级归并与归属核查，可切换到「深度 AI 体检」。"
      }</div>`;
    } else {
      listBodyHtml = `
        <div class="mem-hygiene-list">
          ${hy.proposals
            .map((proposal, idx) => {
              const key = getProposalKey(proposal, idx);
              const normType = normalizeProposalType(proposal?.type);
              const typeLabel = HYGIENE_TYPE_LABELS[normType] || proposal?.type || "调整";
              const isSelected = hy.selectedKeys.has(key);
              const isExpanded = hy.expandedKeys.has(key);
              const titles = resolveProposalTitles(proposal);
              const titleText = titles.length > 0 ? titles.join(" / ") : key;
              const reasonText = String(proposal?.reason || proposal?.explanation || "").trim();
              const scopeLine = normType === "fix_scope" ? describeScopeChange(proposal) : "";
              const draft = normType === "merge" && proposal?.mergedDraft && typeof proposal.mergedDraft === "object"
                ? proposal.mergedDraft
                : null;

              const draftHtml = draft
                ? `
                  <div class="mem-hygiene-draft-bar">
                    <button type="button" class="mem-text-toggle" data-hygiene-toggle-draft="${esc(key)}">${
                      isExpanded ? "收起合并预览" : "预览合并结果"
                    }</button>
                  </div>
                  ${
                    isExpanded
                      ? `
                        <div class="mem-hygiene-draft" data-hygiene-draft-box="${esc(key)}">
                          ${draft.title ? `<div class="mem-hygiene-draft-title">合并后标题：${esc(draft.title)}</div>` : ""}
                          ${draft.trigger ? `<div class="mem-hygiene-draft-trigger"><span class="mem-card-trigger-label">适用场景：</span>${esc(draft.trigger)}</div>` : ""}
                          <div class="mem-hygiene-draft-body">${esc(draft.content || draft.summary || "")}</div>
                          ${
                            Array.isArray(draft.antiPatterns) && draft.antiPatterns.length > 0
                              ? `<div class="mem-card-anti"><strong class="mem-card-anti-label">避坑禁区：</strong><span>${esc(draft.antiPatterns.join("；"))}</span></div>`
                              : ""
                          }
                        </div>`
                      : ""
                  }`
                : "";

              return `
                <div class="mem-hygiene-row${isSelected ? " is-selected" : ""}" data-hygiene-key="${esc(key)}">
                  <label class="mem-check-wrap">
                    <input type="checkbox" class="mem-checkbox" data-hygiene-select="${esc(key)}" ${isSelected ? "checked" : ""} ${busy ? "disabled" : ""} />
                  </label>
                  <div class="mem-hygiene-content">
                    <div class="mem-hygiene-top">
                      <span class="mem-hygiene-type type-${esc(normType)}">${esc(typeLabel)}</span>
                      <span class="mem-hygiene-target-title">${esc(titleText)}</span>
                    </div>
                    ${reasonText ? `<div class="mem-hygiene-reason">${esc(reasonText)}</div>` : ""}
                    ${scopeLine ? `<div class="mem-hygiene-scope-change">${esc(scopeLine)}</div>` : ""}
                    ${draftHtml}
                  </div>
                </div>`;
            })
            .join("")}
        </div>`;
    }

    return `
      <section class="mem-hygiene-panel" id="memHygienePanel">
        <div class="mem-hygiene-head">
          <div class="mem-hygiene-title-wrap">
            <div class="mem-hygiene-title">记忆体检与清理提案</div>
            <div class="mem-hygiene-subtitle">${hy.useLlm ? "当前模式：深度 AI 体检（语义去重与归属核查）" : "当前模式：快速初筛（规则去重、噪音识别与待审筛查）"}</div>
          </div>
          <div class="mem-hygiene-controls">
            <div class="mem-mode-switch" role="group" aria-label="体检模式">
              <button type="button" class="mem-mode-btn${!hy.useLlm ? " active" : ""}" data-hygiene-mode="fast" ${busy ? "disabled" : ""}>快速初筛</button>
              <button type="button" class="mem-mode-btn${hy.useLlm ? " active" : ""}" data-hygiene-mode="llm" ${busy ? "disabled" : ""}>深度 AI 体检</button>
            </div>
            <button type="button" class="mem-action-btn" id="btnMemHygieneRescan" ${busy ? "disabled" : ""}>重新扫描</button>
            <button type="button" class="mem-action-btn" id="btnMemHygieneClose">返回列表</button>
          </div>
        </div>

        <div class="mem-hygiene-summary" id="memHygieneSummary">${esc(summaryText)}</div>
        ${hy.error ? `<div class="mem-error-bar">${esc(hy.error)}</div>` : ""}
        ${applyNoticeHtml}
        ${listBodyHtml}

        <div class="mem-hygiene-footer">
          <div class="mem-hygiene-sel-tools">
            <span class="mem-hygiene-sel-count" id="memHygieneSelectedCount">已选 ${selectedCount} / ${totalProposals} 条</span>
            ${
              totalProposals > 0
                ? `
                  <button type="button" class="mem-action-btn" data-hygiene-select-preset="all" ${busy ? "disabled" : ""}>全选</button>
                  <button type="button" class="mem-action-btn" data-hygiene-select-preset="recommended" ${busy ? "disabled" : ""}>仅选推荐</button>
                  <button type="button" class="mem-action-btn" data-hygiene-select-preset="none" ${busy ? "disabled" : ""}>清空选择</button>`
                : ""
            }
          </div>
          <div class="mem-hygiene-footer-actions">
            ${
              hy.latestBackup
                ? `<button type="button" class="btn btn-ghost btn-sm" id="btnMemHygieneRollback" ${busy ? "disabled" : ""}>${
                    hy.rollingBack ? "正在回滚..." : "撤销上次清理（回滚）"
                  }</button>`
                : ""
            }
            <button type="button" class="btn btn-primary btn-sm" id="btnMemHygieneApply" ${
              busy || selectedCount === 0 ? "disabled" : ""
            }>${hy.applying ? "正在应用..." : "应用已选提案（自动备份）"}</button>
          </div>
        </div>
      </section>`;
  }

  function renderCardHtml(mem) {
    const confPct = Math.round(Number(mem.confidence ?? 0.8) * 100);
    const isFlagged = Number(mem.flagCount || 0) > 0;
    const isSelected = panelState.selectedIds.has(mem.id);
    const isExpanded = panelState.expandedItemIds.has(mem.id);
    const selectable = isSelectableSubtab(panelState.subtab);
    const bodyText = String(mem.content || mem.summary || "");
    const compactSummary = buildCompactSummary(mem);
    const metaLine = buildMetaLine(mem);
    const hitCount = Number(mem.hitCount || 0);
    const updatedLabel = deps.fmtShortAgo(mem.updatedAt || mem.createdAt);

    const quickActions = [];
    if (mem.status === "pending") {
      quickActions.push(`<button type="button" class="mem-action-btn is-emphasis" data-mem-approve="${esc(mem.id)}">采纳</button>`);
      quickActions.push(`<button type="button" class="mem-action-btn" data-mem-archive="${esc(mem.id)}">忽略</button>`);
    } else if (mem.status === "active") {
      quickActions.push(`<button type="button" class="mem-action-btn" data-mem-edit="${esc(mem.id)}">编辑</button>`);
      quickActions.push(`<button type="button" class="mem-action-btn" data-mem-archive="${esc(mem.id)}">停用</button>`);
    } else {
      quickActions.push(`<button type="button" class="mem-action-btn is-emphasis" data-mem-approve="${esc(mem.id)}">启用</button>`);
      quickActions.push(`<button type="button" class="mem-action-btn is-danger" data-mem-delete="${esc(mem.id)}">删除</button>`);
    }

    let detailHtml = "";
    if (isExpanded) {
      const evidences = Array.isArray(mem.evidence) ? mem.evidence.filter((e) => e && e.chatId) : [];
      const seenChats = new Set();
      const uniqueEvidences = [];
      for (const ev of evidences) {
        if (seenChats.has(ev.chatId)) continue;
        seenChats.add(ev.chatId);
        uniqueEvidences.push(ev);
      }

      const fullActions = [];
      if (mem.status === "pending") {
        fullActions.push(`<button type="button" class="mem-action-btn is-emphasis" data-mem-approve="${esc(mem.id)}">采纳生效</button>`);
        fullActions.push(`<button type="button" class="mem-action-btn" data-mem-edit="${esc(mem.id)}">编辑</button>`);
        fullActions.push(`<button type="button" class="mem-action-btn" data-mem-archive="${esc(mem.id)}">归档</button>`);
      } else if (mem.status === "active") {
        fullActions.push(
          `<button type="button" class="mem-action-btn" data-mem-pin="${esc(mem.id)}">${mem.pinned ? "取消置顶" : "置顶"}</button>`,
        );
        fullActions.push(`<button type="button" class="mem-action-btn" data-mem-edit="${esc(mem.id)}">编辑</button>`);
        fullActions.push(`<button type="button" class="mem-action-btn" data-mem-export="${esc(mem.id)}">导出 AGY</button>`);
        fullActions.push(`<button type="button" class="mem-action-btn" data-mem-archive="${esc(mem.id)}">停用</button>`);
      } else {
        fullActions.push(`<button type="button" class="mem-action-btn is-emphasis" data-mem-approve="${esc(mem.id)}">重新启用</button>`);
        fullActions.push(`<button type="button" class="mem-action-btn" data-mem-edit="${esc(mem.id)}">查看编辑</button>`);
        fullActions.push(`<button type="button" class="mem-action-btn is-danger" data-mem-delete="${esc(mem.id)}">删除</button>`);
      }

      const flagReasonText = String(mem.lastFlagReason || "").trim() || `已被标记待复审（${Number(mem.flagCount || 1)} 次）`;

      detailHtml = `
        <div class="mem-card-detail" data-mem-detail="${esc(mem.id)}">
          ${isFlagged ? `<div class="mem-flag-banner">Agent 纠偏反馈：${esc(flagReasonText)}</div>` : ""}
          ${mem.trigger ? `<div class="mem-card-trigger"><span class="mem-card-trigger-label">适用场景：</span>${esc(mem.trigger)}</div>` : ""}
          ${bodyText ? `<div class="mem-card-body">${esc(bodyText)}</div>` : ""}
          ${
            Array.isArray(mem.antiPatterns) && mem.antiPatterns.length > 0
              ? `<div class="mem-card-anti"><strong class="mem-card-anti-label">避坑禁区：</strong><span>${esc(mem.antiPatterns.join("；"))}</span></div>`
              : ""
          }
          ${
            Array.isArray(mem.tags) && mem.tags.length > 0
              ? `<div class="mem-card-tags">${mem.tags.map((t) => `<span class="mem-tag">#${esc(t)}</span>`).join("")}</div>`
              : ""
          }
          <div class="mem-card-footer">
            <div class="mem-detail-foot-left">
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
              <div class="mem-detail-metrics">
                <span>置信 ${confPct}%</span>
                <span class="mem-meta-dot">·</span>
                <span>v${Number(mem.version || 1)}</span>
              </div>
            </div>
            <div class="mem-card-actions" data-mem-no-toggle>${fullActions.join("")}</div>
          </div>
        </div>`;
    }

    const compactMetaStatsHtml = `
      <span class="mem-card-meta">
        <span>命中 ${hitCount}</span>${updatedLabel ? `<span class="mem-meta-dot">·</span><span>${esc(updatedLabel)}</span>` : ""}
      </span>`;

    return `
      <article class="mem-card${isSelected ? " is-selected" : ""}${isExpanded ? " is-expanded" : ""}${mem.pinned ? " is-pinned" : ""}${isFlagged ? " is-flagged" : ""}" data-mem-id="${esc(mem.id)}" data-mem-expanded="${isExpanded ? "true" : "false"}">
        <div class="mem-card-row">
          ${
            selectable
              ? `<label class="mem-check-wrap" data-mem-no-toggle>
                  <input type="checkbox" class="mem-checkbox" data-mem-select="${esc(mem.id)}" ${isSelected ? "checked" : ""} ${panelState.batchBusy ? "disabled" : ""} />
                </label>`
              : ""
          }
          <div class="mem-card-main">
            <div class="mem-row-head">
              <div class="mem-row-title-group">
                <button
                  type="button"
                  class="mem-expand-btn"
                  data-mem-toggle-expand="${esc(mem.id)}"
                  aria-expanded="${isExpanded ? "true" : "false"}"
                  aria-label="${isExpanded ? "收起详情" : "展开详情"}"
                  title="${isExpanded ? "收起详情" : "展开详情"}"
                >
                  <svg class="mem-chevron-icon" width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                    <path d="M4.5 2.5L8 6L4.5 9.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
                  </svg>
                </button>
                <div class="mem-card-title" title="${esc(mem.title)}">${esc(mem.title)}</div>
              </div>
              <div class="mem-row-aside">
                <span class="mem-meta-line" title="${esc(metaLine)}">${esc(metaLine)}</span>
                ${
                  isExpanded
                    ? `<div class="mem-row-expanded-aside">
                        ${compactMetaStatsHtml}
                        <button type="button" class="mem-action-btn mem-collapse-btn" data-mem-toggle-expand="${esc(mem.id)}">收起</button>
                      </div>`
                    : `<div class="mem-row-slot">
                        ${compactMetaStatsHtml}
                        <div class="mem-row-quick-actions" data-mem-no-toggle>${quickActions.join("")}</div>
                      </div>`
                }
              </div>
            </div>
            ${
              !isExpanded && (compactSummary || isFlagged)
                ? `<div class="mem-row-sub">
                    <div class="mem-row-summary">${esc(compactSummary || "点击展开查看详情")}</div>
                    ${isFlagged ? `<span class="mem-row-flag-hint">需复审</span>` : ""}
                  </div>`
                : ""
            }
            ${detailHtml}
          </div>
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
            const ok = Boolean(log.ok);
            const metaParts = [log.reason || "auto"];
            if (log.repoKey) metaParts.push(log.repoKey);
            const counts = ok
              ? `新增 ${Number(log.createdCount || 0)} · 更新 ${Number(log.updatedCount || 0)} · 替代 ${Number(log.supersededCount || 0)} · 耗时 ${Math.round(Number(log.elapsedMs || 0) / 100) / 10}s`
              : esc(log.error || "未知错误");
            return `
              <div class="mem-log-item">
                <div class="mem-log-top">
                  <div class="mem-log-title-wrap">
                    <span class="mem-log-dot${ok ? "" : " is-fail"}"></span>
                    <span class="mem-log-status${ok ? "" : " is-fail"}">${ok ? "成功" : "失败"}</span>
                    <strong>${esc(log.chatTitle || log.chatId || "协作对话")}</strong>
                    <span class="mem-log-meta">${esc(metaParts.join(" · "))}</span>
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

    const prevActive = document.activeElement;
    const preserveSearchFocus = prevActive && prevActive.id === "memSearchInput";
    const prevSelStart = preserveSearchFocus ? prevActive.selectionStart : null;
    const prevSelEnd = preserveSearchFocus ? prevActive.selectionEnd : null;

    const st = panelState.stats || {};
    const hy = panelState.hygiene;
    const inactiveCount = Number(st.archived || 0) + Number(st.superseded || 0);
    const repoOptions = [
      `<option value="" ${!panelState.repoKey ? "selected" : ""}>全部作用域</option>`,
      `<option value="__global__" ${panelState.repoKey === "__global__" ? "selected" : ""}>仅全局</option>`,
      ...(st.repos || []).map(
        (r) => `<option value="${esc(r)}" ${panelState.repoKey === r ? "selected" : ""}>仓库 · ${esc(r)}</option>`,
      ),
    ].join("");

    const listBodyHtml = panelState.loading
      ? `<div class="empty-state">加载中...</div>`
      : panelState.subtab === "logs"
        ? renderLogsHtml()
        : panelState.items.length === 0
          ? `<div class="empty-state">${
              panelState.subtab === "pending"
                ? "暂无待审核记忆。"
                : "暂无符合条件的长期记忆。你可以点击「新建记忆」，或在任意协作对话顶栏点击「提炼经验」沉淀工作流与避坑教训。"
            }</div>`
          : `<div class="mem-list">${panelState.items.map(renderCardHtml).join("")}</div>`;

    const mainSectionHtml = hy.open
      ? renderHygienePanelHtml()
      : `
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
        ${renderBatchBarHtml()}
        ${listBodyHtml}
      `;

    const canToggleExpandAll = !hy.open && panelState.subtab !== "logs" && panelState.items.length > 0;
    const allExpanded = canToggleExpandAll && getExpandedIdsInView().length === panelState.items.length;

    root.innerHTML = `
      <div class="mem-panel">
        <div class="mem-toolbar">
          <div class="mem-subtabs" role="tablist">
            <button type="button" class="mem-subtab ${!hy.open && panelState.subtab === "active" ? "active" : ""}" data-mem-subtab="active">
              <span>已生效</span>
              <span class="mem-subtab-count">${Number(st.active || 0)}</span>
            </button>
            <button type="button" class="mem-subtab ${!hy.open && panelState.subtab === "pending" ? "active" : ""}" data-mem-subtab="pending">
              <span>待审核</span>
              <span class="mem-subtab-count ${Number(st.pending || 0) > 0 ? "is-pending" : ""}">${Number(st.pending || 0)}</span>
            </button>
            <button type="button" class="mem-subtab ${!hy.open && panelState.subtab === "inactive" ? "active" : ""}" data-mem-subtab="inactive">
              <span>已归档/替代</span>
              <span class="mem-subtab-count">${inactiveCount}</span>
            </button>
            <button type="button" class="mem-subtab ${!hy.open && panelState.subtab === "logs" ? "active" : ""}" data-mem-subtab="logs">
              <span>提炼日志</span>
            </button>
          </div>
          <div class="mem-toolbar-actions">
            ${
              !hy.open && hy.latestBackup
                ? `<button type="button" class="btn btn-ghost btn-sm" id="btnMemToolbarRollback" ${hy.rollingBack ? "disabled" : ""}>${
                    hy.rollingBack ? "回滚中..." : "撤销上次清理（回滚）"
                  }</button>`
                : ""
            }
            ${
              canToggleExpandAll
                ? `<button type="button" class="btn btn-ghost btn-sm mem-toolbar-subtle-btn" id="btnMemToggleExpandAll">${
                    allExpanded ? "全部收起" : "展开全部"
                  }</button>`
                : ""
            }
            <button type="button" class="btn btn-secondary btn-sm${hy.open ? " is-active" : ""}" id="btnMemHygiene">体检整理</button>
            <button type="button" class="btn btn-ghost btn-sm" id="btnMemRefresh">刷新</button>
            <button type="button" class="btn btn-primary btn-sm" id="btnMemNew">新建记忆</button>
          </div>
        </div>
        ${mainSectionHtml}
      </div>
    `;

    // Sync indeterminate state on select-all checkbox
    const selectAllEl = root.querySelector("#memSelectAllCheckbox");
    if (selectAllEl && panelState.items.length > 0) {
      const selCount = getSelectedIdsInView().length;
      selectAllEl.indeterminate = selCount > 0 && selCount < panelState.items.length;
    }

    bindPanelEvents(root);

    if (preserveSearchFocus && !hy.open) {
      const nextSearch = root.querySelector("#memSearchInput");
      if (nextSearch) {
        nextSearch.focus();
        if (typeof nextSearch.setSelectionRange === "function" && prevSelStart !== null && prevSelEnd !== null) {
          nextSearch.setSelectionRange(prevSelStart, prevSelEnd);
        }
      }
    }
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
        const nextTab = btn.getAttribute("data-mem-subtab") || "active";
        if (nextTab !== panelState.subtab) {
          panelState.selectedIds.clear();
          panelState.expandedItemIds.clear();
        }
        panelState.subtab = nextTab;
        panelState.hygiene.open = false;
        panelState.editing = null;
        panelState.exporting = null;
        void load();
      });
    });

    root.querySelector("#btnMemRefresh")?.addEventListener("click", () => {
      if (panelState.hygiene.open) {
        void runHygieneAnalyze({ useLlm: panelState.hygiene.useLlm });
      } else {
        void load();
      }
    });

    root.querySelector("#btnMemHygiene")?.addEventListener("click", () => {
      if (panelState.hygiene.open) {
        panelState.hygiene.open = false;
        render();
        return;
      }
      void runHygieneAnalyze({ useLlm: false });
    });

    root.querySelector("#btnMemToolbarRollback")?.addEventListener("click", () => {
      void runHygieneRollback();
    });

    root.querySelector("#btnMemToggleExpandAll")?.addEventListener("click", () => {
      const allExpanded =
        panelState.items.length > 0 && getExpandedIdsInView().length === panelState.items.length;
      if (allExpanded) {
        for (const item of panelState.items) {
          if (item?.id) panelState.expandedItemIds.delete(item.id);
        }
      } else {
        for (const item of panelState.items) {
          if (item?.id) panelState.expandedItemIds.add(item.id);
        }
      }
      render();
    });

    root.querySelector("#btnMemNew")?.addEventListener("click", () => {
      panelState.hygiene.open = false;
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

    // Batch selection & actions
    const selectAllEl = root.querySelector("#memSelectAllCheckbox");
    selectAllEl?.addEventListener("change", () => {
      if (selectAllEl.checked) {
        for (const item of panelState.items) {
          if (item?.id) panelState.selectedIds.add(item.id);
        }
      } else {
        for (const item of panelState.items) {
          if (item?.id) panelState.selectedIds.delete(item.id);
        }
      }
      render();
    });

    root.querySelectorAll(".mem-check-wrap").forEach((label) => {
      label.addEventListener("click", (ev) => {
        ev?.stopPropagation?.();
      });
    });

    root.querySelectorAll("[data-mem-select]").forEach((cb) => {
      cb.addEventListener("click", (ev) => {
        ev?.stopPropagation?.();
      });
      cb.addEventListener("change", () => {
        const id = cb.getAttribute("data-mem-select");
        if (!id) return;
        if (cb.checked) panelState.selectedIds.add(id);
        else panelState.selectedIds.delete(id);
        render();
      });
    });

    root.querySelector("#btnMemBatchClear")?.addEventListener("click", () => {
      panelState.selectedIds.clear();
      render();
    });

    root.querySelectorAll("[data-mem-batch-action]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const action = btn.getAttribute("data-mem-batch-action");
        const ids = getSelectedIdsInView();
        if (!action || !ids.length) return;
        if (action === "delete") {
          if (!askConfirm(`确定永久删除已选的 ${ids.length} 条记忆吗？此操作不可恢复。`)) return;
        }
        await runBatchAction(ids, action);
      });
    });

    root.querySelector("#btnMemApproveAllPending")?.addEventListener("click", async () => {
      const ids = panelState.items.map((x) => x.id).filter(Boolean);
      if (!ids.length) return;
      if (!askConfirm(`确定将当前列表全部 ${ids.length} 条待审核记忆采纳生效吗？`)) return;
      await runBatchAction(ids, "approve");
    });

    root.querySelector("#btnMemClearAllPending")?.addEventListener("click", async () => {
      const ids = panelState.items.map((x) => x.id).filter(Boolean);
      if (!ids.length) return;
      if (!askConfirm(`确定清空并归档当前列表全部 ${ids.length} 条待审核记忆吗？归档后仍可在「已归档/替代」查看。`)) {
        return;
      }
      await runBatchAction(ids, "archive");
    });

    // Hygiene proposal view controls
    root.querySelectorAll("[data-hygiene-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const mode = btn.getAttribute("data-hygiene-mode");
        const nextUseLlm = mode === "llm";
        void runHygieneAnalyze({ useLlm: nextUseLlm });
      });
    });

    root.querySelector("#btnMemHygieneRescan")?.addEventListener("click", () => {
      void runHygieneAnalyze({ useLlm: panelState.hygiene.useLlm });
    });

    root.querySelector("#btnMemHygieneClose")?.addEventListener("click", () => {
      panelState.hygiene.open = false;
      render();
    });

    root.querySelectorAll("[data-hygiene-select]").forEach((cb) => {
      cb.addEventListener("change", () => {
        const key = cb.getAttribute("data-hygiene-select");
        if (!key) return;
        if (cb.checked) panelState.hygiene.selectedKeys.add(key);
        else panelState.hygiene.selectedKeys.delete(key);
        render();
      });
    });

    root.querySelectorAll("[data-hygiene-toggle-draft]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.getAttribute("data-hygiene-toggle-draft");
        if (!key) return;
        if (panelState.hygiene.expandedKeys.has(key)) panelState.hygiene.expandedKeys.delete(key);
        else panelState.hygiene.expandedKeys.add(key);
        render();
      });
    });

    root.querySelectorAll("[data-hygiene-select-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const preset = btn.getAttribute("data-hygiene-select-preset");
        const hy = panelState.hygiene;
        hy.selectedKeys.clear();
        if (preset === "all") {
          hy.proposals.forEach((p, idx) => hy.selectedKeys.add(getProposalKey(p, idx)));
        } else if (preset === "recommended") {
          hy.proposals.forEach((p, idx) => {
            if (isProposalRecommended(p)) hy.selectedKeys.add(getProposalKey(p, idx));
          });
        }
        render();
      });
    });

    root.querySelector("#btnMemHygieneApply")?.addEventListener("click", () => {
      void runHygieneApply();
    });

    root.querySelector("#btnMemHygieneRollback")?.addEventListener("click", () => {
      void runHygieneRollback();
    });

    root.querySelector("[data-hygiene-rollback-inline]")?.addEventListener("click", () => {
      void runHygieneRollback();
    });

    // Compact row expand/collapse (dedicated toggle buttons + clicking row body)
    root.querySelectorAll("[data-mem-toggle-expand]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev?.stopPropagation?.();
        const id = btn.getAttribute("data-mem-toggle-expand");
        toggleItemExpanded(id);
      });
    });

    root.querySelectorAll(".mem-card[data-mem-id]").forEach((card) => {
      card.addEventListener("click", (ev) => {
        const target = ev?.target || card;
        if (findAncestorMatching(target, "[data-mem-detail]", card)) return;
        if (
          findAncestorMatching(
            target,
            "button, input, label, a, select, textarea, [data-mem-no-toggle]",
            card,
          )
        ) {
          return;
        }
        if (typeof window !== "undefined" && typeof window.getSelection === "function") {
          const sel = window.getSelection();
          if (sel && String(sel.toString() || "").trim().length > 0) return;
        }
        const id = card.getAttribute("data-mem-id");
        toggleItemExpanded(id);
      });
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
      const checkedRoles = [...root.querySelectorAll("[data-mem-ed-role]")]
        .filter((el) => Boolean(el.checked))
        .map((el) => el.getAttribute("data-mem-ed-role"));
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

    // Single-row actions
    root.querySelectorAll("[data-mem-approve]").forEach((btn) => {
      btn.addEventListener("click", async (ev) => {
        ev?.stopPropagation?.();
        const id = btn.getAttribute("data-mem-approve");
        try {
          await deps.api(`/api/memories/${encodeURIComponent(id)}`, {
            method: "PATCH",
            body: JSON.stringify({ status: "active", bumpVersion: false }),
          });
          panelState.selectedIds.delete(id);
          panelState.expandedItemIds.delete(id);
          deps.showToast("记忆已生效");
          await load({ silent: true });
        } catch (err) {
          deps.showToast(err.message, true);
        }
      });
    });

    root.querySelectorAll("[data-mem-archive]").forEach((btn) => {
      btn.addEventListener("click", async (ev) => {
        ev?.stopPropagation?.();
        const id = btn.getAttribute("data-mem-archive");
        try {
          await deps.api(`/api/memories/${encodeURIComponent(id)}`, {
            method: "PATCH",
            body: JSON.stringify({ status: "archived", pinned: false, bumpVersion: false }),
          });
          panelState.selectedIds.delete(id);
          panelState.expandedItemIds.delete(id);
          deps.showToast("已停用并归档该记忆");
          await load({ silent: true });
        } catch (err) {
          deps.showToast(err.message, true);
        }
      });
    });

    root.querySelectorAll("[data-mem-pin]").forEach((btn) => {
      btn.addEventListener("click", async (ev) => {
        ev?.stopPropagation?.();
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
      btn.addEventListener("click", (ev) => {
        ev?.stopPropagation?.();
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
      btn.addEventListener("click", (ev) => {
        ev?.stopPropagation?.();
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
      btn.addEventListener("click", async (ev) => {
        ev?.stopPropagation?.();
        const id = btn.getAttribute("data-mem-delete");
        const mem = panelState.items.find((x) => x.id === id);
        if (!askConfirm(`确定永久删除记忆「${mem?.title || id}」吗？`)) return;
        try {
          await deps.api(`/api/memories/${encodeURIComponent(id)}`, { method: "DELETE" });
          panelState.selectedIds.delete(id);
          panelState.expandedItemIds.delete(id);
          deps.showToast("已永久删除记忆");
          await load({ silent: true });
        } catch (err) {
          deps.showToast(err.message, true);
        }
      });
    });

    root.querySelectorAll("[data-mem-open-chat]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev?.stopPropagation?.();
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
      if (res?.stats) updatePendingBadges(res.stats);
      if (res?.skipped) {
        deps.showToast("暂无新的可提炼对话内容（如需全量重扫可在设置或稍后重试）");
      } else {
        const c = (res?.created || []).length;
        const u = (res?.updated || []).length;
        const s = (res?.superseded || []).length;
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
            .map((m) => {
              const metaParts = [
                KIND_LABELS[m.kind] || m.kind || "经验",
                m.scope === "repo" && m.repoKey ? `仓库 ${m.repoKey}` : "全局",
              ];
              if (m.memberLabel) metaParts.push(`注入给 ${m.memberLabel}`);
              return `
                <div class="mem-injected-row">
                  <div class="mem-injected-row-head">
                    <div class="mem-card-title-wrap">
                      <div class="mem-card-title">${esc(m.title)}</div>
                      <div class="mem-meta-line">${esc(metaParts.join(" · "))}</div>
                    </div>
                    <button type="button" class="mem-action-btn" data-injected-open-mem="${esc(m.id)}">管理</button>
                  </div>
                  ${m.summary ? `<div class="mem-injected-summary">${esc(m.summary)}</div>` : ""}
                </div>`;
            })
            .join("")}
        </div>`;

      listEl.querySelectorAll("[data-injected-open-mem]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const memId = btn.getAttribute("data-injected-open-mem") || "";
          deps.closeModal("injectedMemoriesModal");
          panelState.hygiene.open = false;
          panelState.subtab = "active";
          panelState.q = "";
          deps.openSettingsModal("memory");
          void load().then(() => {
            const target = panelState.items.find((x) => x.id === memId);
            if (target) {
              panelState.expandedItemIds.add(target.id);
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
    load,
    onOpenTab() {
      return load();
    },
    onStatusUpdate(status) {
      if (status?.memory?.stats) {
        panelState.stats = status.memory.stats;
        updatePendingBadges(status.memory.stats);
      }
      if (status?.memory && typeof status.memory === "object" && "latestBackup" in status.memory) {
        panelState.hygiene.latestBackup = normalizeBackupInfo(status.memory.latestBackup);
      } else {
        const backup = extractBackupFromResponse(status?.memory);
        if (backup) {
          panelState.hygiene.latestBackup = backup;
        }
      }
    },
    onMemoryUpdatedEvent(payload) {
      if (payload?.stats) {
        panelState.stats = payload.stats;
        updatePendingBadges(payload.stats);
      }
      if (payload?.action === "hygiene_rollback") {
        if (payload && typeof payload === "object" && "latestBackup" in payload) {
          panelState.hygiene.latestBackup = normalizeBackupInfo(payload.latestBackup);
        } else if (
          payload?.backupId &&
          panelState.hygiene.latestBackup?.backupId === String(payload.backupId).trim()
        ) {
          panelState.hygiene.latestBackup = null;
        }
      } else if (payload && typeof payload === "object" && "latestBackup" in payload) {
        panelState.hygiene.latestBackup = normalizeBackupInfo(payload.latestBackup);
      } else {
        const backup = extractBackupFromResponse(payload);
        if (backup) {
          panelState.hygiene.latestBackup = backup;
        }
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
          deps.showToast(`后台已从「${payload.chatTitle || "对话"}」自动沉淀 ${total} 条长期记忆`);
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
