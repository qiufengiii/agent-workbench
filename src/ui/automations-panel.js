(function () {
  const CRON_PRESETS = [
    { label: "每 15 分钟", expr: "*/15 * * * *" },
    { label: "每小时整点", expr: "0 * * * *" },
    { label: "每天 09:00", expr: "0 9 * * *" },
    { label: "工作日 09:30", expr: "30 9 * * 1-5" },
    { label: "每周一 10:00", expr: "0 10 * * 1" },
    { label: "每月 1 号 09:00", expr: "0 9 1 * *" },
  ];

  const INTERVAL_PRESETS = [
    { label: "5 分钟", mins: 5 },
    { label: "15 分钟", mins: 15 },
    { label: "30 分钟", mins: 30 },
    { label: "1 小时", mins: 60 },
    { label: "6 小时", mins: 360 },
    { label: "24 小时", mins: 1440 },
  ];

  const CRON_FIELD_SPECS = [
    { name: "minute", min: 0, max: 59 },
    { name: "hour", min: 0, max: 23 },
    { name: "dayOfMonth", min: 1, max: 31 },
    { name: "month", min: 1, max: 12 },
    { name: "dayOfWeek", min: 0, max: 7, wrapSevenToZero: true },
  ];

  const STATUS_LABELS = {
    success: "成功",
    error: "失败",
    running: "运行中",
    interrupted: "已中断",
  };

  const PERMISSION_LABELS = {
    "": "默认策略",
    readonly: "只读 (readonly)",
    safe_auto: "安全自动 (safe_auto)",
    full_auto: "完全自动 (full_auto)",
  };

  let deps = {
    api: defaultApi,
    showToast: () => {},
    onOpenChat: () => {},
    onActiveCountChange: () => {},
    getWorkspaces: () => [],
    getModels: () => [],
    getChannelSessions: () => [],
    fmtShortAgo: null,
  };

  const state = {
    hostEl: null,
    tasks: [],
    loading: false,
    filter: "all", // all | enabled | disabled
    search: "",
    runningTaskIds: new Set(),
    busyTaskIds: new Set(),
    modal: null, // null | { isNew, saving, form: {...} }
    historyDrawer: null, // null | { taskId, taskName, loading, runs: [], error: "" }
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

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function formatDateTime(ts) {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return "—";
    const d = new Date(n);
    if (Number.isNaN(d.getTime())) return "—";
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function formatDateTimeWithSeconds(ts) {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return "—";
    const d = new Date(n);
    if (Number.isNaN(d.getTime())) return "—";
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  function toDatetimeLocalValue(ts) {
    const n = Number(ts);
    const d = Number.isFinite(n) && n > 0 ? new Date(n) : new Date(Date.now() + 3600_000);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function formatDuration(ms) {
    const n = Number(ms || 0);
    if (!Number.isFinite(n) || n <= 0) return "—";
    if (n < 1000) return `${Math.round(n)}ms`;
    const sec = n / 1000;
    if (sec < 60) return `${sec.toFixed(1)}s`;
    const m = Math.floor(sec / 60);
    const rem = Math.round(sec % 60);
    return `${m}m ${rem}s`;
  }

  // ---- Client-side 5-field Cron parser & next 3 runs preview ----

  function parseStrictInt(raw) {
    if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
    const n = Number(raw);
    return Number.isSafeInteger(n) ? n : null;
  }

  function parseCronField(token, spec) {
    const trimmed = String(token ?? "").trim();
    if (!trimmed) throw new Error(`字段 ${spec.name} 不能为空`);
    const values = new Set();
    const isWildcard = trimmed === "*";
    for (const part of trimmed.split(",")) {
      if (!part) throw new Error(`字段 ${spec.name} 包含空项`);
      const slashParts = part.split("/");
      if (slashParts.length > 2) throw new Error(`字段 ${spec.name} 步长格式错误: ${part}`);
      const [rangePart, stepPart] = slashParts;
      let step = 1;
      if (stepPart !== undefined) {
        const parsedStep = parseStrictInt(stepPart);
        if (parsedStep === null || parsedStep < 1) throw new Error(`步长必须为正整数: ${part}`);
        step = parsedStep;
      }
      let start = spec.min;
      let end = spec.max;
      if (rangePart === "*") {
        start = spec.min;
        end = spec.wrapSevenToZero ? 6 : spec.max;
      } else if (rangePart.includes("-")) {
        const bounds = rangePart.split("-");
        if (bounds.length !== 2) throw new Error(`范围格式错误: ${part}`);
        const a = parseStrictInt(bounds[0]);
        const b = parseStrictInt(bounds[1]);
        if (a === null || b === null || a < spec.min || a > spec.max || b < spec.min || b > spec.max || a > b) {
          throw new Error(`范围超出 [${spec.min}-${spec.max}]: ${part}`);
        }
        start = a;
        end = b;
      } else {
        const single = parseStrictInt(rangePart);
        if (single === null || single < spec.min || single > spec.max) {
          throw new Error(`数值超出 [${spec.min}-${spec.max}]: ${part}`);
        }
        start = single;
        end = stepPart !== undefined ? (spec.wrapSevenToZero ? 7 : spec.max) : single;
      }
      for (let v = start; v <= end; v += step) {
        values.add(spec.wrapSevenToZero && v === 7 ? 0 : v);
      }
    }
    if (values.size === 0) throw new Error(`字段 ${spec.name} 无有效值`);
    return {
      isWildcard,
      values,
      sorted: Array.from(values).sort((a, b) => a - b),
    };
  }

  function findNextInSorted(sorted, current) {
    for (let i = 0; i < sorted.length; i++) {
      if (sorted[i] >= current) return sorted[i];
    }
    return null;
  }

  function computeNextCronRunClient(parsed, fromMs) {
    const startMs = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
    const cursor = new Date(startMs);
    cursor.setSeconds(0, 0);
    const maxYear = cursor.getFullYear() + 5;
    let guard = 0;

    while (cursor.getFullYear() <= maxYear && guard++ < 8000) {
      const prevMs = cursor.getTime();
      const curMonth = cursor.getMonth() + 1;
      if (!parsed.month.values.has(curMonth)) {
        const nm = findNextInSorted(parsed.month.sorted, curMonth + 1);
        if (nm !== null) {
          cursor.setMonth(nm - 1, 1);
          cursor.setHours(0, 0, 0, 0);
        } else {
          cursor.setFullYear(cursor.getFullYear() + 1, parsed.month.sorted[0] - 1, 1);
          cursor.setHours(0, 0, 0, 0);
        }
        if (cursor.getTime() <= prevMs) cursor.setTime(prevMs + 86_400_000);
        continue;
      }

      const domOk = parsed.dayOfMonth.values.has(cursor.getDate());
      const dowOk = parsed.dayOfWeek.values.has(cursor.getDay());
      const dayOk = !parsed.dayOfMonth.isWildcard && !parsed.dayOfWeek.isWildcard ? domOk || dowOk : domOk && dowOk;
      if (!dayOk) {
        cursor.setDate(cursor.getDate() + 1);
        cursor.setHours(0, 0, 0, 0);
        if (cursor.getTime() <= prevMs) cursor.setTime(prevMs + 86_400_000);
        continue;
      }

      const curHour = cursor.getHours();
      if (!parsed.hour.values.has(curHour)) {
        const nh = findNextInSorted(parsed.hour.sorted, curHour + 1);
        if (nh !== null) {
          cursor.setHours(nh, 0, 0, 0);
        } else {
          cursor.setDate(cursor.getDate() + 1);
          cursor.setHours(0, 0, 0, 0);
        }
        if (cursor.getTime() <= prevMs) cursor.setTime(prevMs + 3_600_000);
        continue;
      }

      const curMin = cursor.getMinutes();
      if (!parsed.minute.values.has(curMin)) {
        const nmin = findNextInSorted(parsed.minute.sorted, curMin + 1);
        if (nmin !== null) {
          cursor.setMinutes(nmin, 0, 0);
        } else {
          cursor.setHours(cursor.getHours() + 1, 0, 0, 0);
        }
        if (cursor.getTime() <= prevMs) cursor.setTime(prevMs + 60_000);
        continue;
      }

      const result = cursor.getTime();
      if (result > fromMs) return result;
      cursor.setTime(result + 60_000);
    }
    return null;
  }

  function previewCronNextRuns(expr, count = 3) {
    const normalized = String(expr || "").trim().replace(/\s+/g, " ");
    if (!normalized) return { valid: false, error: "请输入 5 字段 Cron 表达式（分 时 日 月 周）", runs: [] };
    const tokens = normalized.split(" ");
    if (tokens.length !== 5) {
      return { valid: false, error: `需要 5 个字段（分 时 日 月 周），当前 ${tokens.length} 个`, runs: [] };
    }
    try {
      const [minute, hour, dayOfMonth, month, dayOfWeek] = CRON_FIELD_SPECS.map((s, i) => parseCronField(tokens[i], s));
      const parsed = { minute, hour, dayOfMonth, month, dayOfWeek };
      const runs = [];
      let cursor = Date.now();
      for (let i = 0; i < count; i++) {
        const next = computeNextCronRunClient(parsed, cursor);
        if (!next) break;
        runs.push(next);
        cursor = next;
      }
      if (runs.length === 0) {
        return { valid: false, error: "未来 5 年内无匹配的执行时间", runs: [] };
      }
      return { valid: true, error: "", runs };
    } catch (err) {
      return { valid: false, error: err.message || "Cron 表达式无效", runs: [] };
    }
  }

  function formatScheduleLabel(task) {
    if (task.scheduleType === "cron") return `Cron ${task.cronExpr || "—"}`;
    if (task.scheduleType === "interval") {
      const m = Number(task.intervalMinutes || 0);
      if (m >= 60 && m % 60 === 0) return `每 ${m / 60} 小时`;
      return `每 ${m} 分钟`;
    }
    if (task.scheduleType === "once") return `单次 ${formatDateTime(task.runAt)}`;
    return task.scheduleType || "—";
  }

  function resolveWorkspaceLabel(task) {
    if (task.workspaceId) {
      const list = Array.isArray(deps.getWorkspaces?.()) ? deps.getWorkspaces() : [];
      const found = list.find((w) => w && w.id === task.workspaceId);
      if (found?.name) return found.name;
      return task.workspaceId;
    }
    if (task.cwd) {
      const parts = String(task.cwd).replace(/\/+$/, "").split(/[\\/]/).filter(Boolean);
      return parts.length > 0 ? parts[parts.length - 1] : task.cwd;
    }
    return "";
  }

  function getActiveCount() {
    let count = 0;
    for (const t of state.tasks) {
      if (t && t.enabled) count += 1;
    }
    return count;
  }

  function notifyActiveCount() {
    try {
      deps.onActiveCountChange?.(getActiveCount());
    } catch {
      // ignore
    }
  }

  function normalizeTasksResponse(res) {
    if (Array.isArray(res)) return res;
    if (Array.isArray(res?.tasks)) return res.tasks;
    if (Array.isArray(res?.automations)) return res.automations;
    if (Array.isArray(res?.items)) return res.items;
    return [];
  }

  async function refresh({ silent = false } = {}) {
    if (!silent) {
      state.loading = true;
      render();
    }
    try {
      const res = await deps.api("/api/automations");
      state.tasks = normalizeTasksResponse(res);
      state.runningTaskIds.clear();
      for (const t of state.tasks) {
        if (t?.lastStatus === "running") state.runningTaskIds.add(t.id);
      }
      notifyActiveCount();
    } catch (err) {
      if (!silent) deps.showToast(`加载定时任务失败: ${err.message}`, true);
    } finally {
      state.loading = false;
      render();
    }
  }

  async function openHistoryDrawer(task) {
    state.historyDrawer = {
      taskId: task.id,
      taskName: task.name,
      loading: true,
      runs: [],
      error: "",
    };
    render();
    await reloadHistoryDrawer();
  }

  async function reloadHistoryDrawer() {
    const drawer = state.historyDrawer;
    if (!drawer) return;
    drawer.loading = true;
    drawer.error = "";
    render();
    try {
      const res = await deps.api(`/api/automations/${encodeURIComponent(drawer.taskId)}/runs`);
      if (state.historyDrawer && state.historyDrawer.taskId === drawer.taskId) {
        state.historyDrawer.runs = Array.isArray(res?.runs) ? res.runs : Array.isArray(res) ? res : [];
      }
    } catch (err) {
      if (state.historyDrawer && state.historyDrawer.taskId === drawer.taskId) {
        state.historyDrawer.error = err.message || "加载运行历史失败";
      }
    } finally {
      if (state.historyDrawer && state.historyDrawer.taskId === drawer.taskId) {
        state.historyDrawer.loading = false;
        render();
      }
    }
  }

  function openTaskModal(task = null) {
    const isNew = !task;
    state.modal = {
      isNew,
      saving: false,
      error: "",
      form: {
        id: task?.id || "",
        name: task?.name || "",
        enabled: task ? Boolean(task.enabled) : true,
        scheduleType: task?.scheduleType || "cron",
        cronExpr: task?.cronExpr || "0 9 * * 1-5",
        intervalMinutes: task?.intervalMinutes || 60,
        runAtLocal: toDatetimeLocalValue(task?.runAt || Date.now() + 3600_000),
        prompt: task?.prompt || "",
        workspaceId: task?.workspaceId || "",
        cwd: task?.cwd || "",
        model: task?.model || "",
        effort: task?.effort || "",
        permissionMode: task?.permissionMode || "",
        isolateWorktree: Boolean(task?.isolateWorktree),
        notifyMacOs: Boolean(task?.notifyMacOs),
        sendToChannelSessionId:
          task?.sendToChannelSessionId ||
          task?.sendToExternalSessionId ||
          task?.sendToSessionId ||
          Object.entries(task || {}).find(([k, v]) => /^sendTo[A-Z].*SessionId$/.test(k) && v)?.[1] ||
          "",
      },
    };
    render();
  }

  function closeModal() {
    state.modal = null;
    render();
  }

  function closeHistoryDrawer() {
    state.historyDrawer = null;
    render();
  }

  function readModalFormFromDom() {
    const root = state.hostEl;
    if (!root || !state.modal) return state.modal?.form || null;
    const f = state.modal.form;
    const val = (id) => {
      const el = root.querySelector(`#${id}`);
      return el ? el.value : undefined;
    };
    const checked = (id) => {
      const el = root.querySelector(`#${id}`);
      return el ? Boolean(el.checked) : undefined;
    };
    if (val("autoEdName") !== undefined) f.name = val("autoEdName");
    if (val("autoEdCron") !== undefined) f.cronExpr = val("autoEdCron");
    if (val("autoEdInterval") !== undefined) f.intervalMinutes = Number(val("autoEdInterval") || 0);
    if (val("autoEdRunAt") !== undefined) f.runAtLocal = val("autoEdRunAt");
    if (val("autoEdPrompt") !== undefined) f.prompt = val("autoEdPrompt");
    if (val("autoEdWorkspace") !== undefined) f.workspaceId = val("autoEdWorkspace");
    if (val("autoEdCwd") !== undefined) f.cwd = val("autoEdCwd");
    if (val("autoEdModel") !== undefined) f.model = val("autoEdModel");
    if (val("autoEdEffort") !== undefined) f.effort = val("autoEdEffort");
    if (val("autoEdPerm") !== undefined) f.permissionMode = val("autoEdPerm");
    if (val("autoEdChannelSession") !== undefined) f.sendToChannelSessionId = val("autoEdChannelSession");
    if (checked("autoEdEnabled") !== undefined) f.enabled = checked("autoEdEnabled");
    if (checked("autoEdWorktree") !== undefined) f.isolateWorktree = checked("autoEdWorktree");
    if (checked("autoEdNotify") !== undefined) f.notifyMacOs = checked("autoEdNotify");
    return f;
  }

  async function saveModal() {
    if (!state.modal || state.modal.saving) return;
    const f = readModalFormFromDom();
    if (!f) return;

    const name = String(f.name || "").trim();
    const prompt = String(f.prompt || "").trim();
    if (!name) {
      state.modal.error = "请填写任务名称";
      render();
      return;
    }
    if (!prompt) {
      state.modal.error = "请填写执行指令（Prompt）";
      render();
      return;
    }

    const payload = {
      name,
      enabled: Boolean(f.enabled),
      scheduleType: f.scheduleType,
      prompt,
      workspaceId: String(f.workspaceId || "").trim(),
      cwd: String(f.cwd || "").trim(),
      model: String(f.model || "").trim(),
      effort: String(f.effort || "").trim(),
      permissionMode: String(f.permissionMode || "").trim(),
      isolateWorktree: Boolean(f.isolateWorktree),
      notifyMacOs: Boolean(f.notifyMacOs),
      sendToChannelSessionId: String(f.sendToChannelSessionId || "").trim(),
    };

    if (f.scheduleType === "cron") {
      const check = previewCronNextRuns(f.cronExpr, 3);
      if (!check.valid) {
        state.modal.error = check.error;
        render();
        return;
      }
      payload.cronExpr = String(f.cronExpr).trim();
    } else if (f.scheduleType === "interval") {
      const mins = Math.floor(Number(f.intervalMinutes || 0));
      if (!Number.isFinite(mins) || mins < 1) {
        state.modal.error = "间隔分钟数必须为大于等于 1 的整数";
        render();
        return;
      }
      payload.intervalMinutes = mins;
    } else if (f.scheduleType === "once") {
      const ts = Date.parse(f.runAtLocal);
      if (!Number.isFinite(ts) || ts <= 0) {
        state.modal.error = "请选择合法的执行时间";
        render();
        return;
      }
      payload.runAt = ts;
    }

    state.modal.saving = true;
    state.modal.error = "";
    render();

    try {
      if (state.modal.isNew) {
        await deps.api("/api/automations", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        deps.showToast(`已创建定时任务「${name}」`);
      } else {
        await deps.api(`/api/automations/${encodeURIComponent(f.id)}`, {
          method: "PUT",
          body: JSON.stringify(payload),
        });
        deps.showToast(`已更新定时任务「${name}」`);
      }
      state.modal = null;
      await refresh({ silent: true });
    } catch (err) {
      if (state.modal) {
        state.modal.saving = false;
        state.modal.error = err.message || "保存失败";
        render();
      }
    }
  }

  async function toggleTask(task) {
    if (!task || state.busyTaskIds.has(task.id)) return;
    state.busyTaskIds.add(task.id);
    render();
    try {
      const res = await deps.api(`/api/automations/${encodeURIComponent(task.id)}/toggle`, {
        method: "POST",
        body: JSON.stringify({ enabled: !task.enabled }),
      });
      const updated = res?.task;
      if (updated) {
        upsertTaskLocal(updated);
      } else {
        await refresh({ silent: true });
      }
      deps.showToast(task.enabled ? `已暂停「${task.name}」` : `已启用「${task.name}」`);
    } catch (err) {
      deps.showToast(`切换状态失败: ${err.message}`, true);
    } finally {
      state.busyTaskIds.delete(task.id);
      render();
    }
  }

  async function runTaskNow(task) {
    if (!task || state.runningTaskIds.has(task.id) || state.busyTaskIds.has(task.id)) return;
    state.busyTaskIds.add(task.id);
    state.runningTaskIds.add(task.id);
    render();
    try {
      const res = await deps.api(`/api/automations/${encodeURIComponent(task.id)}/run`, {
        method: "POST",
        body: JSON.stringify({ async: true }),
      });
      if (res?.skipped) {
        deps.showToast(`任务「${task.name}」已在执行中`);
      } else if (res?.queued) {
        deps.showToast(`已后台触发「${task.name}」，执行进度将实时更新`);
      } else {
        deps.showToast(`已触发「${task.name}」立即执行`);
      }
      if (res?.task) upsertTaskLocal(res.task);
      if (state.historyDrawer?.taskId === task.id) {
        void reloadHistoryDrawer();
      }
    } catch (err) {
      state.runningTaskIds.delete(task.id);
      deps.showToast(`触发执行失败: ${err.message}`, true);
    } finally {
      state.busyTaskIds.delete(task.id);
      render();
    }
  }

  async function deleteTask(task) {
    if (!task) return;
    if (typeof window !== "undefined" && typeof window.confirm === "function") {
      if (!window.confirm(`确定删除定时任务「${task.name}」及其历史记录吗？`)) return;
    }
    state.busyTaskIds.add(task.id);
    render();
    try {
      await deps.api(`/api/automations/${encodeURIComponent(task.id)}`, {
        method: "DELETE",
      });
      state.tasks = state.tasks.filter((t) => t.id !== task.id);
      state.runningTaskIds.delete(task.id);
      if (state.historyDrawer?.taskId === task.id) state.historyDrawer = null;
      notifyActiveCount();
      deps.showToast(`已删除定时任务「${task.name}」`);
    } catch (err) {
      deps.showToast(`删除失败: ${err.message}`, true);
    } finally {
      state.busyTaskIds.delete(task.id);
      render();
    }
  }

  function upsertTaskLocal(task) {
    if (!task?.id) return;
    const idx = state.tasks.findIndex((t) => t.id === task.id);
    if (idx >= 0) {
      state.tasks[idx] = { ...state.tasks[idx], ...task };
    } else {
      state.tasks.unshift(task);
    }
    if (task.lastStatus === "running") {
      state.runningTaskIds.add(task.id);
    } else {
      state.runningTaskIds.delete(task.id);
    }
    notifyActiveCount();
  }

  function handleEvent(ev) {
    if (!ev || typeof ev !== "object") return;
    const type = String(ev.type || "");
    if (type !== "automation_updated" && type !== "automation_run_started" && type !== "automation_run_finished") {
      return;
    }

    if (type === "automation_run_started") {
      if (ev.taskId) state.runningTaskIds.add(ev.taskId);
      if (ev.task) upsertTaskLocal(ev.task);
      if (state.historyDrawer && state.historyDrawer.taskId === ev.taskId && ev.run) {
        state.historyDrawer.runs = [
          ev.run,
          ...state.historyDrawer.runs.filter((r) => r.id !== ev.run.id),
        ].slice(0, 100);
      }
    } else if (type === "automation_run_finished") {
      if (ev.taskId) state.runningTaskIds.delete(ev.taskId);
      if (ev.task) upsertTaskLocal(ev.task);
      if (state.historyDrawer && state.historyDrawer.taskId === ev.taskId && ev.run) {
        const idx = state.historyDrawer.runs.findIndex((r) => r.id === ev.run.id);
        if (idx >= 0) state.historyDrawer.runs[idx] = ev.run;
        else state.historyDrawer.runs.unshift(ev.run);
      }
      if (ev.task?.name) {
        if (ev.ok === false || ev.run?.status === "error") {
          deps.showToast(`定时任务「${ev.task.name}」执行失败: ${ev.error || ev.run?.error || "未知错误"}`, true);
        } else {
          deps.showToast(`定时任务「${ev.task.name}」执行完成`);
        }
      }
    } else if (type === "automation_updated") {
      if (ev.action === "deleted" && ev.taskId) {
        state.tasks = state.tasks.filter((t) => t.id !== ev.taskId);
        state.runningTaskIds.delete(ev.taskId);
        notifyActiveCount();
      } else if (Array.isArray(ev.tasks)) {
        state.tasks = ev.tasks;
        notifyActiveCount();
      } else if (ev.task) {
        upsertTaskLocal(ev.task);
      }
    }

    // Avoid tearing down modal inputs while user is actively typing
    if (!state.modal) {
      render();
    }
  }

  function getFilteredTasks() {
    const q = state.search.trim().toLowerCase();
    return state.tasks.filter((t) => {
      if (state.filter === "enabled" && !t.enabled) return false;
      if (state.filter === "disabled" && t.enabled) return false;
      if (!q) return true;
      const hay = `${t.name || ""} ${t.prompt || ""} ${t.cronExpr || ""} ${t.cwd || ""} ${t.workspaceId || ""}`.toLowerCase();
      return hay.includes(q);
    });
  }

  function renderCronPreviewInner(cronExpr) {
    const preview = previewCronNextRuns(cronExpr, 3);
    if (!preview.valid) {
      return `<div class="auto-cron-preview is-invalid"><strong>表达式无效：</strong>${esc(preview.error)}</div>`;
    }
    return `
      <div class="auto-cron-preview is-valid">
        <div class="auto-cron-preview-title">接下来 3 次预计执行时间</div>
        <ol class="auto-cron-preview-list">
          ${preview.runs.map((ts) => `<li>${esc(formatDateTime(ts))}</li>`).join("")}
        </ol>
      </div>`;
  }

  function renderTaskCardHtml(task) {
    const isRunning = state.runningTaskIds.has(task.id) || task.lastStatus === "running";
    const isBusy = state.busyTaskIds.has(task.id);
    const statusKey = isRunning ? "running" : task.lastStatus || "";
    const showStatus = statusKey === "running" || statusKey === "error" || statusKey === "interrupted";
    const statusLabel = STATUS_LABELS[statusKey] || "";

    const summaryItems = [
      { text: formatScheduleLabel(task), mono: task.scheduleType === "cron" },
      { text: task.enabled && task.nextRunAt ? `下次 ${formatDateTime(task.nextRunAt)}` : "已暂停", mono: false },
    ];
    const wsLabel = resolveWorkspaceLabel(task);
    if (wsLabel) {
      summaryItems.push({ text: wsLabel, mono: !task.workspaceId });
    }
    const runCount = Number(task.runCount || 0);
    if (runCount > 0) {
      summaryItems.push({ text: `已执行 ${runCount} 次`, mono: false });
    }

    const detailTips = [];
    if (task.lastRunAt) detailTips.push(`上次执行: ${formatDateTime(task.lastRunAt)}`);
    if (task.cwd) detailTips.push(`目录: ${task.cwd}`);
    if (task.model) detailTips.push(`模型: ${task.model}`);
    if (task.effort) detailTips.push(`思考: ${task.effort}`);
    if (task.permissionMode) detailTips.push(`权限: ${PERMISSION_LABELS[task.permissionMode] || task.permissionMode}`);
    if (task.isolateWorktree) detailTips.push("Worktree 隔离");
    if (task.notifyMacOs) detailTips.push("macOS 通知");
    if (task.sendToChannelSessionId) detailTips.push(`通道: ${task.sendToChannelSessionId}`);

    return `
      <article class="auto-card ${task.enabled ? "" : "is-disabled"} ${statusKey === "error" ? "is-last-error" : ""}" data-auto-card="${esc(task.id)}">
        <div class="auto-card-head">
          <div class="auto-card-left">
            <label class="auto-switch" title="${task.enabled ? "点击暂停" : "点击启用"}">
              <input type="checkbox" role="switch" data-auto-toggle="${esc(task.id)}" ${task.enabled ? "checked" : ""} ${isBusy ? "disabled" : ""} />
              <span class="auto-switch-track"></span>
            </label>
            <div class="auto-card-title-wrap">
              <div class="auto-card-title-row">
                <span class="auto-card-title">${esc(task.name)}</span>
                ${
                  showStatus
                    ? `<span class="auto-status-badge status-${esc(statusKey)}"><span class="auto-status-dot" aria-hidden="true"></span>${esc(statusLabel)}</span>`
                    : ""
                }
              </div>
              <div class="auto-card-times" title="${esc(detailTips.join(" · "))}">
                ${summaryItems
                  .map((item) => `<span class="${item.mono ? "auto-mono" : ""}">${esc(item.text)}</span>`)
                  .join('<span class="auto-sep" aria-hidden="true">·</span>')}
              </div>
              ${task.prompt ? `<div class="auto-card-prompt" title="${esc(task.prompt)}">${esc(task.prompt)}</div>` : ""}
              ${
                task.lastStatus === "error" && task.lastError
                  ? `<div class="auto-card-error" title="${esc(task.lastError)}">上次失败：${esc(task.lastError)}</div>`
                  : ""
              }
            </div>
          </div>
          <div class="auto-card-actions">
            <button type="button" class="auto-action-btn" data-auto-run="${esc(task.id)}" ${isRunning || isBusy ? "disabled" : ""}>${isRunning ? "执行中…" : "立即执行"}</button>
            <button type="button" class="auto-action-btn" data-auto-history="${esc(task.id)}">历史</button>
            <button type="button" class="auto-action-btn" data-auto-edit="${esc(task.id)}">编辑</button>
            <button type="button" class="auto-action-btn auto-btn-del" data-auto-delete="${esc(task.id)}" ${isBusy ? "disabled" : ""}>删除</button>
          </div>
        </div>
      </article>`;
  }

  function renderModalHtml() {
    if (!state.modal) return "";
    const { isNew, saving, error, form } = state.modal;
    const workspaces = Array.isArray(deps.getWorkspaces?.()) ? deps.getWorkspaces() : [];
    const models = Array.isArray(deps.getModels?.()) ? deps.getModels() : [];
    const channelSessions = Array.isArray(deps.getChannelSessions?.()) ? deps.getChannelSessions() : [];

    return `
      <div class="auto-overlay" data-auto-modal-backdrop>
        <div class="auto-modal" role="dialog" aria-modal="true" aria-label="${isNew ? "新建定时任务" : "编辑定时任务"}">
          <div class="auto-modal-head">
            <h3>${isNew ? "新建定时任务" : "编辑定时任务"}</h3>
            <button type="button" class="btn btn-ghost btn-xs" data-auto-modal-close>关闭</button>
          </div>
          <div class="auto-modal-body">
            ${error ? `<div class="auto-form-error">${esc(error)}</div>` : ""}
            <div class="auto-field-row-main">
              <div class="field-group" style="flex:1;">
                <label class="field-label" for="autoEdName">任务名称（必填）</label>
                <input id="autoEdName" type="text" class="input" placeholder="例如：每日晨间 PR 巡检" value="${esc(form.name)}" />
              </div>
              <label class="auto-checkbox-inline" style="margin-top:20px;">
                <input id="autoEdEnabled" type="checkbox" ${form.enabled ? "checked" : ""} />
                <span>保存后启用</span>
              </label>
            </div>

            <div class="field-group">
              <label class="field-label">调度方式</label>
              <div class="auto-seg">
                <button type="button" class="auto-seg-btn ${form.scheduleType === "cron" ? "active" : ""}" data-auto-sched="cron">Cron 表达式</button>
                <button type="button" class="auto-seg-btn ${form.scheduleType === "interval" ? "active" : ""}" data-auto-sched="interval">固定间隔</button>
                <button type="button" class="auto-seg-btn ${form.scheduleType === "once" ? "active" : ""}" data-auto-sched="once">单次定时</button>
              </div>
            </div>

            ${
              form.scheduleType === "cron"
                ? `
                  <div class="field-group">
                    <label class="field-label" for="autoEdCron">5 字段 Cron 表达式（分 时 日 月 周，星期 0/7 均为周日）</label>
                    <input id="autoEdCron" type="text" class="input auto-mono" placeholder="0 9 * * 1-5" value="${esc(form.cronExpr)}" />
                    <div class="auto-preset-row">
                      ${CRON_PRESETS.map(
                        (p) =>
                          `<button type="button" class="auto-preset-chip" data-auto-cron-preset="${esc(p.expr)}" title="${esc(p.expr)}">${esc(p.label)}</button>`,
                      ).join("")}
                    </div>
                    <div id="autoCronPreviewBox">${renderCronPreviewInner(form.cronExpr)}</div>
                  </div>`
                : form.scheduleType === "interval"
                  ? `
                    <div class="field-group">
                      <label class="field-label" for="autoEdInterval">执行间隔（分钟）</label>
                      <input id="autoEdInterval" type="number" min="1" max="525600" class="input auto-mono" value="${esc(form.intervalMinutes)}" />
                      <div class="auto-preset-row">
                        ${INTERVAL_PRESETS.map(
                          (p) =>
                            `<button type="button" class="auto-preset-chip" data-auto-interval-preset="${p.mins}">${esc(p.label)}</button>`,
                        ).join("")}
                      </div>
                    </div>`
                  : `
                    <div class="field-group">
                      <label class="field-label" for="autoEdRunAt">单次执行时间</label>
                      <input id="autoEdRunAt" type="datetime-local" class="input auto-mono" value="${esc(form.runAtLocal)}" />
                    </div>`
            }

            <div class="field-group">
              <label class="field-label" for="autoEdPrompt">任务指令 / Prompt（必填）</label>
              <textarea id="autoEdPrompt" class="textarea" rows="4" placeholder="描述定时触发时要 Agent 执行的检查、汇总或研发任务">${esc(form.prompt)}</textarea>
            </div>

            <div class="form-row-2">
              <div class="field-group">
                <label class="field-label" for="autoEdWorkspace">绑定工作区（可选）</label>
                ${
                  workspaces.length > 0
                    ? `<select id="autoEdWorkspace" class="select">
                        <option value="">不指定工作区</option>
                        ${workspaces
                          .map(
                            (w) =>
                              `<option value="${esc(w.id)}" ${form.workspaceId === w.id ? "selected" : ""}>${esc(w.name || w.id)}</option>`,
                          )
                          .join("")}
                      </select>`
                    : `<input id="autoEdWorkspace" type="text" class="input auto-mono" placeholder="workspaceId（可选）" value="${esc(form.workspaceId)}" />`
                }
              </div>
              <div class="field-group">
                <label class="field-label" for="autoEdCwd">工作目录 CWD（可选）</label>
                <input id="autoEdCwd" type="text" class="input auto-mono" placeholder="/path/to/repo" value="${esc(form.cwd)}" />
              </div>
            </div>

            <div class="form-row-3">
              <div class="field-group">
                <label class="field-label" for="autoEdModel">模型（可选）</label>
                <input id="autoEdModel" type="text" class="input auto-mono" list="autoModelList" placeholder="沿用默认" value="${esc(form.model)}" />
                ${
                  models.length > 0
                    ? `<datalist id="autoModelList">${models
                        .map((m) => `<option value="${esc(typeof m === "string" ? m : m.id || m.value || "")}"></option>`)
                        .join("")}</datalist>`
                    : ""
                }
              </div>
              <div class="field-group">
                <label class="field-label" for="autoEdEffort">思考深度</label>
                <select id="autoEdEffort" class="select">
                  <option value="" ${!form.effort ? "selected" : ""}>沿用默认</option>
                  <option value="low" ${form.effort === "low" ? "selected" : ""}>low</option>
                  <option value="medium" ${form.effort === "medium" ? "selected" : ""}>medium</option>
                  <option value="high" ${form.effort === "high" ? "selected" : ""}>high</option>
                </select>
              </div>
              <div class="field-group">
                <label class="field-label" for="autoEdPerm">权限模式</label>
                <select id="autoEdPerm" class="select">
                  ${Object.entries(PERMISSION_LABELS)
                    .map(([k, lbl]) => `<option value="${esc(k)}" ${form.permissionMode === k ? "selected" : ""}>${esc(lbl)}</option>`)
                    .join("")}
                </select>
              </div>
            </div>

            <div class="field-group">
              <label class="field-label" for="autoEdChannelSession">结果推送到外部通道会话 ID（可选）</label>
              <input id="autoEdChannelSession" type="text" class="input auto-mono" list="autoChannelSessionList" placeholder="留空不推送到外部通道" value="${esc(form.sendToChannelSessionId)}" />
              ${
                channelSessions.length > 0
                  ? `<datalist id="autoChannelSessionList">${channelSessions
                      .map((s) => `<option value="${esc(s.id || "")}">${esc(s.name || s.id || "")}</option>`)
                      .join("")}</datalist>`
                  : ""
              }
            </div>

            <div class="auto-checkbox-row">
              <label class="auto-checkbox-inline">
                <input id="autoEdWorktree" type="checkbox" ${form.isolateWorktree ? "checked" : ""} />
                <span>在独立 Git Worktree 中隔离执行</span>
              </label>
              <label class="auto-checkbox-inline">
                <input id="autoEdNotify" type="checkbox" ${form.notifyMacOs ? "checked" : ""} />
                <span>完成后发送 macOS 桌面通知</span>
              </label>
            </div>
          </div>
          <div class="auto-modal-foot">
            <button type="button" class="btn btn-ghost btn-sm" data-auto-modal-close ${saving ? "disabled" : ""}>取消</button>
            <button type="button" class="btn btn-primary btn-sm" id="btnAutoModalSave" ${saving ? "disabled" : ""}>${saving ? "保存中…" : isNew ? "创建任务" : "保存修改"}</button>
          </div>
        </div>
      </div>`;
  }

  function renderHistoryDrawerHtml() {
    const drawer = state.historyDrawer;
    if (!drawer) return "";
    return `
      <div class="auto-drawer-backdrop" data-auto-drawer-backdrop>
        <aside class="auto-drawer" role="dialog" aria-label="运行历史">
          <div class="auto-drawer-head">
            <div>
              <div class="auto-drawer-title">运行历史 · ${esc(drawer.taskName)}</div>
              <div class="auto-drawer-sub">展示最近 ${drawer.runs.length} 条记录（最多保留 100 条）</div>
            </div>
            <div style="display:flex;gap:6px;">
              <button type="button" class="btn btn-ghost btn-xs" id="btnAutoDrawerRefresh" ${drawer.loading ? "disabled" : ""}>刷新</button>
              <button type="button" class="btn btn-ghost btn-xs" data-auto-drawer-close>关闭</button>
            </div>
          </div>
          <div class="auto-drawer-body">
            ${
              drawer.error
                ? `<div class="auto-form-error">${esc(drawer.error)}</div>`
                : drawer.loading && drawer.runs.length === 0
                  ? `<div class="empty-state">加载运行历史中…</div>`
                  : drawer.runs.length === 0
                    ? `<div class="empty-state">该任务暂无执行记录</div>`
                    : `<div class="auto-run-list">
                        ${drawer.runs
                          .map((r) => {
                            const statusKey = r.status || "error";
                            const statusLabel = STATUS_LABELS[statusKey] || statusKey;
                            return `
                              <div class="auto-run-item status-${esc(statusKey)}">
                                <div class="auto-run-head">
                                  <div class="auto-run-meta">
                                    <span class="auto-status-badge status-${esc(statusKey)}"><span class="auto-status-dot" aria-hidden="true"></span>${esc(statusLabel)}</span>
                                    <span class="auto-sep" aria-hidden="true">·</span>
                                    <span class="auto-run-trigger">${r.trigger === "manual" ? "手动触发" : "定时调度"}</span>
                                    <span class="auto-sep" aria-hidden="true">·</span>
                                    <span class="auto-run-time">${esc(formatDateTimeWithSeconds(r.startedAt))}</span>
                                  </div>
                                  <div class="auto-run-right">
                                    <span class="auto-run-dur">${esc(formatDuration(r.durationMs))}</span>
                                    ${
                                      r.chatId
                                        ? `<button type="button" class="auto-link-btn" data-auto-open-chat="${esc(r.chatId)}">查看对话 →</button>`
                                        : ""
                                    }
                                  </div>
                                </div>
                                ${r.summary ? `<div class="auto-run-summary">${esc(r.summary)}</div>` : ""}
                                ${r.error ? `<div class="auto-run-error">${esc(r.error)}</div>` : ""}
                              </div>`;
                          })
                          .join("")}
                      </div>`
            }
          </div>
        </aside>
      </div>`;
  }

  function render() {
    const host = state.hostEl;
    if (!host) return;

    const activeCount = getActiveCount();
    const runningCount = state.runningTaskIds.size;
    const filtered = getFilteredTasks();
    const statsParts = [`共 ${state.tasks.length} 项`, `${activeCount} 启用`];
    if (runningCount > 0) statsParts.push(`${runningCount} 运行中`);

    host.innerHTML = `
      <div class="auto-panel">
        <div class="auto-header">
          <div class="auto-header-title">
            <h2>定时任务</h2>
            <span class="auto-stats-summary">${esc(statsParts.join(" · "))}</span>
          </div>
          <div class="auto-header-actions">
            <button type="button" class="btn btn-ghost btn-sm" id="btnAutoRefresh" ${state.loading ? "disabled" : ""}>刷新</button>
            <button type="button" class="btn btn-primary btn-sm" id="btnAutoCreate">新建任务</button>
          </div>
        </div>

        <div class="auto-toolbar">
          <div class="auto-filter-tabs" role="tablist">
            <button type="button" role="tab" aria-selected="${state.filter === "all"}" class="auto-filter-tab ${state.filter === "all" ? "active" : ""}" data-auto-filter="all">全部</button>
            <button type="button" role="tab" aria-selected="${state.filter === "enabled"}" class="auto-filter-tab ${state.filter === "enabled" ? "active" : ""}" data-auto-filter="enabled">已启用</button>
            <button type="button" role="tab" aria-selected="${state.filter === "disabled"}" class="auto-filter-tab ${state.filter === "disabled" ? "active" : ""}" data-auto-filter="disabled">已停用</button>
          </div>
          <input id="autoSearchInput" type="search" class="input auto-search" placeholder="搜索任务名称、Prompt、Cron 或目录…" value="${esc(state.search)}" />
        </div>

        <div class="auto-list">
          ${
            state.loading && state.tasks.length === 0
              ? `<div class="empty-state">正在加载定时任务…</div>`
              : filtered.length === 0
                ? `<div class="empty-state">${state.tasks.length === 0 ? "暂无定时任务，点击右上角「新建任务」创建自动化计划" : "没有匹配的定时任务"}</div>`
                : filtered.map(renderTaskCardHtml).join("")
          }
        </div>

        ${renderModalHtml()}
        ${renderHistoryDrawerHtml()}
      </div>`;

    bindEvents(host);
  }

  function bindEvents(host) {
    host.querySelector("#btnAutoCreate")?.addEventListener("click", () => openTaskModal(null));
    host.querySelector("#btnAutoRefresh")?.addEventListener("click", () => void refresh());

    host.querySelectorAll("[data-auto-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.filter = btn.getAttribute("data-auto-filter") || "all";
        render();
      });
    });

    const searchInput = host.querySelector("#autoSearchInput");
    if (searchInput) {
      searchInput.addEventListener("input", () => {
        state.search = searchInput.value;
        clearTimeout(state.searchTimer);
        state.searchTimer = setTimeout(() => {
          const caret = searchInput.selectionStart;
          render();
          const nextEl = state.hostEl?.querySelector("#autoSearchInput");
          if (nextEl) {
            nextEl.focus();
            if (typeof caret === "number") nextEl.setSelectionRange(caret, caret);
          }
        }, 120);
      });
    }

    host.querySelectorAll("[data-auto-toggle]").forEach((input) => {
      input.addEventListener("change", () => {
        const id = input.getAttribute("data-auto-toggle");
        const task = state.tasks.find((t) => t.id === id);
        if (task) void toggleTask(task);
      });
    });

    host.querySelectorAll("[data-auto-run]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-auto-run");
        const task = state.tasks.find((t) => t.id === id);
        if (task) void runTaskNow(task);
      });
    });

    host.querySelectorAll("[data-auto-history]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-auto-history");
        const task = state.tasks.find((t) => t.id === id);
        if (task) void openHistoryDrawer(task);
      });
    });

    host.querySelectorAll("[data-auto-edit]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-auto-edit");
        const task = state.tasks.find((t) => t.id === id);
        if (task) openTaskModal(task);
      });
    });

    host.querySelectorAll("[data-auto-delete]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-auto-delete");
        const task = state.tasks.find((t) => t.id === id);
        if (task) void deleteTask(task);
      });
    });

    // Modal bindings
    host.querySelectorAll("[data-auto-modal-close]").forEach((btn) => {
      btn.addEventListener("click", closeModal);
    });
    const modalBackdrop = host.querySelector("[data-auto-modal-backdrop]");
    if (modalBackdrop) {
      modalBackdrop.addEventListener("click", (e) => {
        if (e.target === modalBackdrop) closeModal();
      });
    }

    host.querySelectorAll("[data-auto-sched]").forEach((btn) => {
      btn.addEventListener("click", () => {
        readModalFormFromDom();
        if (!state.modal) return;
        state.modal.form.scheduleType = btn.getAttribute("data-auto-sched") || "cron";
        state.modal.error = "";
        render();
      });
    });

    const cronInput = host.querySelector("#autoEdCron");
    if (cronInput) {
      cronInput.addEventListener("input", () => {
        if (state.modal) state.modal.form.cronExpr = cronInput.value;
        const box = host.querySelector("#autoCronPreviewBox");
        if (box) box.innerHTML = renderCronPreviewInner(cronInput.value);
      });
    }

    host.querySelectorAll("[data-auto-cron-preset]").forEach((chip) => {
      chip.addEventListener("click", () => {
        const expr = chip.getAttribute("data-auto-cron-preset") || "";
        if (state.modal) state.modal.form.cronExpr = expr;
        const input = host.querySelector("#autoEdCron");
        if (input) input.value = expr;
        const box = host.querySelector("#autoCronPreviewBox");
        if (box) box.innerHTML = renderCronPreviewInner(expr);
      });
    });

    host.querySelectorAll("[data-auto-interval-preset]").forEach((chip) => {
      chip.addEventListener("click", () => {
        const mins = Number(chip.getAttribute("data-auto-interval-preset") || 60);
        if (state.modal) state.modal.form.intervalMinutes = mins;
        const input = host.querySelector("#autoEdInterval");
        if (input) input.value = String(mins);
      });
    });

    host.querySelector("#btnAutoModalSave")?.addEventListener("click", () => void saveModal());

    // History drawer bindings
    host.querySelectorAll("[data-auto-drawer-close]").forEach((btn) => {
      btn.addEventListener("click", closeHistoryDrawer);
    });
    const drawerBackdrop = host.querySelector("[data-auto-drawer-backdrop]");
    if (drawerBackdrop) {
      drawerBackdrop.addEventListener("click", (e) => {
        if (e.target === drawerBackdrop) closeHistoryDrawer();
      });
    }
    host.querySelector("#btnAutoDrawerRefresh")?.addEventListener("click", () => void reloadHistoryDrawer());
    host.querySelectorAll("[data-auto-open-chat]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const chatId = btn.getAttribute("data-auto-open-chat") || "";
        if (chatId) {
          closeHistoryDrawer();
          deps.onOpenChat?.(chatId);
        }
      });
    });
  }

  window.WorkbenchAutomationsPanel = {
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
    handleEvent,
    getActiveCount,
  };
})();
