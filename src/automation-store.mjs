import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "./chat-store.mjs";

export const AUTOMATION_STORE_VERSION = 1;
export const MAX_RUN_HISTORY = 100;
export const MIN_INTERVAL_MINUTES = 1;
export const MAX_INTERVAL_MINUTES = 525_600;
export const SCHEDULE_TYPES = Object.freeze(["cron", "interval", "once"]);
export const PERMISSION_MODES = Object.freeze(["", "readonly", "safe_auto", "full_auto"]);

const CRON_FIELD_SPECS = Object.freeze([
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "dayOfMonth", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "dayOfWeek", min: 0, max: 7, wrapSevenToZero: true },
]);

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function createHttpError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function parseStrictInt(raw) {
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

export function parseStrictIntervalMinutes(value) {
  const errMsg = `intervalMinutes 必须为 ${MIN_INTERVAL_MINUTES} 至 ${MAX_INTERVAL_MINUTES} 之间的正整数`;
  let mins;
  if (typeof value === "number") {
    mins = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) {
      throw createHttpError(errMsg, 400);
    }
    mins = Number(trimmed);
  } else {
    throw createHttpError(errMsg, 400);
  }
  if (!Number.isSafeInteger(mins) || mins < MIN_INTERVAL_MINUTES || mins > MAX_INTERVAL_MINUTES) {
    throw createHttpError(errMsg, 400);
  }
  return mins;
}

function parseCronField(token, spec) {
  const trimmed = String(token ?? "").trim();
  if (!trimmed) {
    throw createHttpError(`Cron 字段 ${spec.name} 不能为空`, 400);
  }
  const values = new Set();
  const isWildcard = trimmed === "*";
  const parts = trimmed.split(",");

  for (const part of parts) {
    if (!part) {
      throw createHttpError(`Cron 字段 ${spec.name} 包含空项: ${trimmed}`, 400);
    }
    const slashParts = part.split("/");
    if (slashParts.length > 2) {
      throw createHttpError(`Cron 字段 ${spec.name} 步长语法非法: ${part}`, 400);
    }
    const [rangePart, stepPart] = slashParts;
    let step = 1;
    if (stepPart !== undefined) {
      const parsedStep = parseStrictInt(stepPart);
      if (parsedStep === null || parsedStep < 1) {
        throw createHttpError(`Cron 字段 ${spec.name} 步长必须为正整数: ${part}`, 400);
      }
      step = parsedStep;
    }

    let start = spec.min;
    let end = spec.max;

    if (rangePart === "*") {
      start = spec.min;
      end = spec.wrapSevenToZero ? 6 : spec.max;
    } else if (rangePart.includes("-")) {
      const bounds = rangePart.split("-");
      if (bounds.length !== 2) {
        throw createHttpError(`Cron 字段 ${spec.name} 范围语法非法: ${part}`, 400);
      }
      const a = parseStrictInt(bounds[0]);
      const b = parseStrictInt(bounds[1]);
      if (a === null || b === null) {
        throw createHttpError(`Cron 字段 ${spec.name} 范围值必须为数字: ${part}`, 400);
      }
      if (a < spec.min || a > spec.max || b < spec.min || b > spec.max) {
        throw createHttpError(
          `Cron 字段 ${spec.name} 值超出范围 [${spec.min}-${spec.max}]: ${part}`,
          400,
        );
      }
      if (a > b) {
        throw createHttpError(`Cron 字段 ${spec.name} 起始值不能大于结束值: ${part}`, 400);
      }
      start = a;
      end = b;
    } else {
      const single = parseStrictInt(rangePart);
      if (single === null) {
        throw createHttpError(`Cron 字段 ${spec.name} 包含非法值: ${part}`, 400);
      }
      if (single < spec.min || single > spec.max) {
        throw createHttpError(
          `Cron 字段 ${spec.name} 值超出范围 [${spec.min}-${spec.max}]: ${part}`,
          400,
        );
      }
      start = single;
      end = stepPart !== undefined ? (spec.wrapSevenToZero ? 7 : spec.max) : single;
    }

    for (let v = start; v <= end; v += step) {
      const normalized = spec.wrapSevenToZero && v === 7 ? 0 : v;
      values.add(normalized);
    }
  }

  if (values.size === 0) {
    throw createHttpError(`Cron 字段 ${spec.name} 未匹配任何有效值: ${trimmed}`, 400);
  }

  return {
    raw: trimmed,
    isWildcard,
    values,
    sorted: Array.from(values).sort((a, b) => a - b),
  };
}

/**
 * Parse a standard 5-field Cron expression:
 *   minute (0-59) hour (0-23) dayOfMonth (1-31) month (1-12) dayOfWeek (0-7, 0 & 7 = Sunday)
 * Supports *, *\/n, a-b, a-b/n, a/n, and comma-separated lists.
 */
export function parseCronExpression(expr) {
  if (typeof expr !== "string") {
    throw createHttpError("Cron 表达式必须为字符串", 400);
  }
  const normalized = expr.trim().replace(/\s+/g, " ");
  if (!normalized) {
    throw createHttpError("Cron 表达式不能为空", 400);
  }
  const tokens = normalized.split(" ");
  if (tokens.length !== 5) {
    throw createHttpError(`Cron 表达式必须包含 5 个字段（分 时 日 月 周），当前为 ${tokens.length} 个`, 400);
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = CRON_FIELD_SPECS.map((spec, idx) =>
    parseCronField(tokens[idx], spec),
  );
  return {
    raw: normalized,
    minute,
    hour,
    dayOfMonth,
    month,
    dayOfWeek,
  };
}

export function validateCronExpression(expr) {
  try {
    const parsed = parseCronExpression(expr);
    // Verify at least one reachable date exists within 5 years (e.g. reject Feb 31)
    const sampleNext = computeNextCronRun(parsed, Date.now());
    if (!sampleNext) {
      return { valid: false, error: "该 Cron 表达式在未来 5 年内无匹配的执行时间（如 2 月 31 日）" };
    }
    return { valid: true, error: "", parsed, nextRunAt: sampleNext };
  } catch (err) {
    return { valid: false, error: err.message || "Cron 表达式非法" };
  }
}

function findNextInSorted(sorted, current) {
  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i] >= current) return sorted[i];
  }
  return null;
}

function matchesCronDay(parsed, date) {
  const domMatch = parsed.dayOfMonth.values.has(date.getDate());
  const dowMatch = parsed.dayOfWeek.values.has(date.getDay());
  if (!parsed.dayOfMonth.isWildcard && !parsed.dayOfWeek.isWildcard) {
    // Standard Vixie Cron semantics: when both DOM and DOW are restricted, either match fires
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

/**
 * Compute the next execution timestamp (epoch ms) strictly greater than `fromMs`.
 * Returns `null` if no match occurs within 5 years.
 */
export function computeNextCronRun(exprOrParsed, fromMs = Date.now()) {
  const parsed = typeof exprOrParsed === "string" ? parseCronExpression(exprOrParsed) : exprOrParsed;
  const baseMs = Number.isFinite(Number(fromMs)) ? Number(fromMs) : Date.now();
  // Start at the next whole minute strictly after baseMs
  const startMs = Math.floor(baseMs / 60_000) * 60_000 + 60_000;
  const cursor = new Date(startMs);
  cursor.setSeconds(0, 0);

  const maxYear = cursor.getFullYear() + 5;
  let guard = 0;
  const MAX_ITERATIONS = 10_000;

  while (cursor.getFullYear() <= maxYear && guard++ < MAX_ITERATIONS) {
    const prevMs = cursor.getTime();
    const curMonth = cursor.getMonth() + 1;

    if (!parsed.month.values.has(curMonth)) {
      const nextMonth = findNextInSorted(parsed.month.sorted, curMonth + 1);
      if (nextMonth !== null) {
        cursor.setMonth(nextMonth - 1, 1);
        cursor.setHours(0, 0, 0, 0);
      } else {
        cursor.setFullYear(cursor.getFullYear() + 1, parsed.month.sorted[0] - 1, 1);
        cursor.setHours(0, 0, 0, 0);
      }
      if (cursor.getTime() <= prevMs) cursor.setTime(prevMs + 86_400_000);
      continue;
    }

    if (!matchesCronDay(parsed, cursor)) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      if (cursor.getTime() <= prevMs) cursor.setTime(prevMs + 86_400_000);
      continue;
    }

    const curHour = cursor.getHours();
    if (!parsed.hour.values.has(curHour)) {
      const nextHour = findNextInSorted(parsed.hour.sorted, curHour + 1);
      if (nextHour !== null) {
        cursor.setHours(nextHour, 0, 0, 0);
      } else {
        cursor.setDate(cursor.getDate() + 1);
        cursor.setHours(0, 0, 0, 0);
      }
      if (cursor.getTime() <= prevMs) cursor.setTime(prevMs + 3_600_000);
      continue;
    }

    const curMinute = cursor.getMinutes();
    if (!parsed.minute.values.has(curMinute)) {
      const nextMin = findNextInSorted(parsed.minute.sorted, curMinute + 1);
      if (nextMin !== null) {
        cursor.setMinutes(nextMin, 0, 0);
      } else {
        cursor.setHours(cursor.getHours() + 1, 0, 0, 0);
      }
      if (cursor.getTime() <= prevMs) cursor.setTime(prevMs + 60_000);
      continue;
    }

    const resultMs = cursor.getTime();
    if (resultMs > baseMs) {
      return resultMs;
    }
    cursor.setTime(resultMs + 60_000);
  }

  return null;
}

export function computeNextCronRuns(expr, count = 3, fromMs = Date.now()) {
  const parsed = parseCronExpression(expr);
  const n = Math.max(0, Math.min(20, Math.floor(Number(count) || 3)));
  const out = [];
  let cursor = Number.isFinite(Number(fromMs)) ? Number(fromMs) : Date.now();
  for (let i = 0; i < n; i++) {
    const next = computeNextCronRun(parsed, cursor);
    if (!next) break;
    out.push(next);
    cursor = next;
  }
  return out;
}

function parseTimestampMs(raw) {
  if (raw === undefined || raw === null || raw === "") return 0;
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : NaN;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return 0;
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      return Number.isFinite(num) && num > 0 ? Math.floor(num) : NaN;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : NaN;
  }
  return NaN;
}

export function computeNextRunAt(task, fromMs = Date.now()) {
  if (!task || !task.enabled) return 0;
  const now = Number.isFinite(Number(fromMs)) ? Number(fromMs) : Date.now();
  if (task.scheduleType === "cron") {
    const next = computeNextCronRun(task.cronExpr, now);
    return next || 0;
  }
  if (task.scheduleType === "interval") {
    const mins = Number(task.intervalMinutes || 0);
    if (!Number.isFinite(mins) || mins < 1) return 0;
    return now + Math.floor(mins) * 60_000;
  }
  if (task.scheduleType === "once") {
    const runAt = Number(task.runAt || 0);
    if (!Number.isFinite(runAt) || runAt <= 0) return 0;
    if (Number(task.lastRunAt || 0) >= runAt && Number(task.runCount || 0) > 0) {
      return 0;
    }
    return runAt;
  }
  return 0;
}

function normalizePermissionMode(raw, { strict = false } = {}) {
  if (raw === undefined || raw === null) return "";
  const val = String(raw).trim();
  if (!val) return "";
  if (PERMISSION_MODES.includes(val)) return val;
  if (strict) {
    throw createHttpError(
      `permissionMode 仅支持 readonly | safe_auto | full_auto，收到: ${val}`,
      400,
    );
  }
  return "";
}

function cloneTask(task) {
  if (!task) return null;
  return { ...task };
}

function cloneRun(run) {
  if (!run) return null;
  return { ...run };
}

function normalizeStoredTask(raw) {
  if (!isPlainObject(raw)) return null;
  const id = String(raw.id || "").trim();
  const name = String(raw.name || "").trim();
  const prompt = String(raw.prompt || "").trim();
  if (!id || !name || !prompt) return null;

  const scheduleType = SCHEDULE_TYPES.includes(raw.scheduleType) ? raw.scheduleType : "cron";
  const enabled = raw.enabled !== undefined ? Boolean(raw.enabled) : true;
  const cronExpr = scheduleType === "cron" ? String(raw.cronExpr || "").trim() : String(raw.cronExpr || "").trim();
  const intervalMinutes =
    scheduleType === "interval"
      ? Math.max(1, Math.floor(Number(raw.intervalMinutes || 60)))
      : Math.max(0, Math.floor(Number(raw.intervalMinutes || 0)));
  const rawRunAt = parseTimestampMs(raw.runAt);
  const runAt = Number.isFinite(rawRunAt) && rawRunAt > 0 ? rawRunAt : 0;
  const now = Date.now();
  const lastRunAt = Math.max(0, Number(raw.lastRunAt || 0));
  const runCount = Math.max(0, Math.floor(Number(raw.runCount || 0)));

  const task = {
    id,
    name,
    enabled,
    scheduleType,
    cronExpr,
    intervalMinutes,
    runAt,
    prompt,
    workspaceId: String(raw.workspaceId || "").trim(),
    cwd: String(raw.cwd || "").trim(),
    model: String(raw.model || "").trim(),
    effort: String(raw.effort || "").trim(),
    permissionMode: normalizePermissionMode(raw.permissionMode, { strict: false }),
    isolateWorktree: Boolean(raw.isolateWorktree),
    notifyMacOs: Boolean(raw.notifyMacOs),
    sendToKimSessionId: String(raw.sendToKimSessionId || "").trim(),
    lastRunAt,
    nextRunAt: Math.max(0, Number(raw.nextRunAt || 0)),
    lastStatus: String(raw.lastStatus || "").trim(),
    lastError: String(raw.lastError || "").trim(),
    lastChatId: String(raw.lastChatId || "").trim(),
    runCount,
    createdAt: Number(raw.createdAt || now),
    updatedAt: Number(raw.updatedAt || raw.createdAt || now),
  };

  // Recover stuck "running" state across process restarts
  if (task.lastStatus === "running") {
    task.lastStatus = "interrupted";
  }

  // Ensure enabled tasks have a valid nextRunAt
  if (task.enabled && !task.nextRunAt) {
    try {
      task.nextRunAt = computeNextRunAt(task, now);
    } catch {
      task.nextRunAt = 0;
    }
  } else if (!task.enabled) {
    task.nextRunAt = 0;
  }

  return task;
}

function normalizeStoredRun(raw) {
  if (!isPlainObject(raw)) return null;
  const id = String(raw.id || "").trim();
  const taskId = String(raw.taskId || "").trim();
  if (!id || !taskId) return null;
  const startedAt = Number(raw.startedAt || 0);
  const finishedAt = Number(raw.finishedAt || 0);
  const status = String(raw.status || "error").trim();
  return {
    id,
    taskId,
    taskName: String(raw.taskName || "").trim(),
    trigger: raw.trigger === "manual" ? "manual" : "schedule",
    status: status === "running" ? "interrupted" : status,
    startedAt,
    finishedAt,
    durationMs: Math.max(0, Number(raw.durationMs || (finishedAt > startedAt ? finishedAt - startedAt : 0))),
    chatId: String(raw.chatId || "").trim(),
    summary: String(raw.summary || "").slice(0, 4000),
    error: String(raw.error || "").slice(0, 2000),
  };
}

export class AutomationStore {
  constructor(options = {}) {
    if (!isPlainObject(options)) {
      throw new TypeError("AutomationStore constructor expects an options object");
    }
    const { filePath, statePath, stateDir, rootDir, maxRuns = MAX_RUN_HISTORY, logger } = options;
    const explicitPath = filePath || statePath;
    if (explicitPath) {
      this.filePath = path.resolve(explicitPath);
      this.stateDir = path.dirname(this.filePath);
    } else {
      const baseDir = stateDir ? path.resolve(stateDir) : path.join(path.resolve(rootDir || process.cwd()), "state");
      this.stateDir = baseDir;
      this.filePath = path.join(baseDir, "automations.json");
    }
    this.maxRuns = Math.max(1, Math.min(1000, Math.floor(Number(maxRuns) || MAX_RUN_HISTORY)));
    this.logger = logger || console;
    this._tasks = [];
    this._taskById = new Map();
    this._runs = [];
    this._listeners = new Set();
    this.load();
  }

  _nextId(prefix) {
    return `${prefix}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
  }

  _rebuildIndex() {
    this._taskById.clear();
    for (const task of this._tasks) {
      if (task?.id) this._taskById.set(task.id, task);
    }
  }

  onEvent(listener) {
    if (typeof listener !== "function") return () => {};
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _emit(action, payload = {}) {
    for (const fn of this._listeners) {
      try {
        fn({
          type: "automation_updated",
          action,
          activeCount: this.getActiveCount(),
          ...payload,
        });
      } catch (err) {
        this.logger?.warn?.(`[automation-store] listener error: ${err.message}`);
      }
    }
  }

  load() {
    if (!fs.existsSync(this.filePath)) {
      this._tasks = [];
      this._runs = [];
      this._rebuildIndex();
      return this.list();
    }
    try {
      const rawText = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(rawText);
      const rawTasks = Array.isArray(parsed)
        ? parsed
        : isPlainObject(parsed) && Array.isArray(parsed.tasks)
          ? parsed.tasks
          : [];
      const rawRuns = isPlainObject(parsed) && Array.isArray(parsed.runs) ? parsed.runs : [];

      const seenTaskIds = new Set();
      const tasks = [];
      for (const item of rawTasks) {
        const t = normalizeStoredTask(item);
        if (!t || seenTaskIds.has(t.id)) continue;
        seenTaskIds.add(t.id);
        tasks.push(t);
      }

      const seenRunIds = new Set();
      const runs = [];
      for (const item of rawRuns) {
        const r = normalizeStoredRun(item);
        if (!r || seenRunIds.has(r.id)) continue;
        seenRunIds.add(r.id);
        runs.push(r);
      }
      runs.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));

      this._tasks = tasks;
      this._runs = runs.slice(0, this.maxRuns);
    } catch (err) {
      this.logger?.warn?.(`[automation-store] failed to load ${this.filePath}: ${err.message}`);
      this._tasks = [];
      this._runs = [];
    }
    this._rebuildIndex();
    return this.list();
  }

  _persist(tasks = this._tasks) {
    const payload = {
      version: AUTOMATION_STORE_VERSION,
      updatedAt: Date.now(),
      tasks: tasks.map((t) => ({ ...t })),
      runs: this._runs.slice(0, this.maxRuns).map((r) => ({ ...r })),
    };
    writeJsonAtomic(this.filePath, payload);
  }

  list() {
    return this._tasks.map(cloneTask);
  }

  get(id) {
    const key = String(id || "").trim();
    if (!key) return null;
    const found = this._taskById.get(key);
    return found ? cloneTask(found) : null;
  }

  getActiveCount() {
    let count = 0;
    for (const t of this._tasks) {
      if (t.enabled) count += 1;
    }
    return count;
  }

  _validateScheduleFields({ scheduleType, cronExpr, intervalMinutes, runAt }) {
    if (!SCHEDULE_TYPES.includes(scheduleType)) {
      throw createHttpError(`不支持的调度类型: ${scheduleType}（仅支持 cron | interval | once）`, 400);
    }
    if (scheduleType === "cron") {
      const check = validateCronExpression(cronExpr);
      if (!check.valid) {
        throw createHttpError(check.error || "Cron 表达式无效", 400);
      }
      return {
        scheduleType,
        cronExpr: check.parsed.raw,
        intervalMinutes: 0,
        runAt: 0,
      };
    }
    if (scheduleType === "interval") {
      const mins = parseStrictIntervalMinutes(intervalMinutes);
      return {
        scheduleType,
        cronExpr: "",
        intervalMinutes: mins,
        runAt: 0,
      };
    }
    // once
    const parsedRunAt = parseTimestampMs(runAt);
    if (!Number.isFinite(parsedRunAt) || parsedRunAt <= 0) {
      throw createHttpError("单次任务必须提供合法的 runAt 时间戳或 ISO 时间字符串", 400);
    }
    return {
      scheduleType,
      cronExpr: "",
      intervalMinutes: 0,
      runAt: parsedRunAt,
    };
  }

  create(input = {}, { nowMs = Date.now() } = {}) {
    if (!isPlainObject(input)) {
      throw createHttpError("创建参数必须为对象", 400);
    }
    const name = String(input.name ?? "").trim();
    if (!name) {
      throw createHttpError("任务名称不能为空", 400);
    }
    const prompt = String(input.prompt ?? "").trim();
    if (!prompt) {
      throw createHttpError("任务指令（prompt）不能为空", 400);
    }

    const scheduleType = String(input.scheduleType || "cron").trim();
    const sched = this._validateScheduleFields({
      scheduleType,
      cronExpr: input.cronExpr,
      intervalMinutes: input.intervalMinutes,
      runAt: input.runAt,
    });

    const enabled = input.enabled !== undefined ? Boolean(input.enabled) : true;
    const permissionMode = normalizePermissionMode(input.permissionMode, { strict: true });
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();

    const record = {
      id: this._nextId("auto"),
      name: name.slice(0, 120),
      enabled,
      scheduleType: sched.scheduleType,
      cronExpr: sched.cronExpr,
      intervalMinutes: sched.intervalMinutes,
      runAt: sched.runAt,
      prompt: prompt.slice(0, 20_000),
      workspaceId: String(input.workspaceId || "").trim(),
      cwd: String(input.cwd || "").trim(),
      model: String(input.model || "").trim().slice(0, 120),
      effort: String(input.effort || "").trim().slice(0, 32),
      permissionMode,
      isolateWorktree: Boolean(input.isolateWorktree),
      notifyMacOs: Boolean(input.notifyMacOs),
      sendToKimSessionId: String(input.sendToKimSessionId || "").trim().slice(0, 160),
      lastRunAt: 0,
      nextRunAt: 0,
      lastStatus: "",
      lastError: "",
      lastChatId: "",
      runCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    record.nextRunAt = computeNextRunAt(record, now);

    this._persist([...this._tasks, record]);
    this._tasks.push(record);
    this._taskById.set(record.id, record);
    const out = cloneTask(record);
    this._emit("created", { task: out, taskId: record.id });
    return out;
  }

  update(id, patch = {}, { nowMs = Date.now() } = {}) {
    const key = String(id || "").trim();
    const existing = this._taskById.get(key);
    if (!existing) {
      throw createHttpError(`定时任务不存在: ${key}`, 404);
    }
    if (!isPlainObject(patch)) {
      throw createHttpError("更新参数必须为对象", 400);
    }

    const next = { ...existing };
    let scheduleChanged = false;

    if (patch.name !== undefined) {
      const name = String(patch.name ?? "").trim();
      if (!name) throw createHttpError("任务名称不能为空", 400);
      next.name = name.slice(0, 120);
    }

    if (patch.prompt !== undefined) {
      const prompt = String(patch.prompt ?? "").trim();
      if (!prompt) throw createHttpError("任务指令（prompt）不能为空", 400);
      next.prompt = prompt.slice(0, 20_000);
    }

    if (patch.enabled !== undefined) {
      const nextEnabled = Boolean(patch.enabled);
      if (nextEnabled !== existing.enabled) scheduleChanged = true;
      next.enabled = nextEnabled;
    }

    if (
      patch.scheduleType !== undefined ||
      patch.cronExpr !== undefined ||
      patch.intervalMinutes !== undefined ||
      patch.runAt !== undefined
    ) {
      const scheduleType = patch.scheduleType !== undefined ? String(patch.scheduleType).trim() : existing.scheduleType;
      const sched = this._validateScheduleFields({
        scheduleType,
        cronExpr: patch.cronExpr !== undefined ? patch.cronExpr : existing.cronExpr,
        intervalMinutes: patch.intervalMinutes !== undefined ? patch.intervalMinutes : existing.intervalMinutes,
        runAt: patch.runAt !== undefined ? patch.runAt : existing.runAt,
      });
      next.scheduleType = sched.scheduleType;
      next.cronExpr = sched.cronExpr;
      next.intervalMinutes = sched.intervalMinutes;
      next.runAt = sched.runAt;
      scheduleChanged = true;
    }

    if (patch.workspaceId !== undefined) next.workspaceId = String(patch.workspaceId || "").trim();
    if (patch.cwd !== undefined) next.cwd = String(patch.cwd || "").trim();
    if (patch.model !== undefined) next.model = String(patch.model || "").trim().slice(0, 120);
    if (patch.effort !== undefined) next.effort = String(patch.effort || "").trim().slice(0, 32);
    if (patch.permissionMode !== undefined) {
      next.permissionMode = normalizePermissionMode(patch.permissionMode, { strict: true });
    }
    if (patch.isolateWorktree !== undefined) next.isolateWorktree = Boolean(patch.isolateWorktree);
    if (patch.notifyMacOs !== undefined) next.notifyMacOs = Boolean(patch.notifyMacOs);
    if (patch.sendToKimSessionId !== undefined) {
      next.sendToKimSessionId = String(patch.sendToKimSessionId || "").trim().slice(0, 160);
    }

    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    if (scheduleChanged) {
      // If a one-shot task's runAt was moved forward, reset its completion gating
      if (next.scheduleType === "once" && next.runAt > next.lastRunAt) {
        next.nextRunAt = next.enabled ? next.runAt : 0;
      } else {
        next.nextRunAt = computeNextRunAt(next, now);
      }
    }
    next.updatedAt = now;

    Object.assign(existing, next);
    this._persist();
    const out = cloneTask(existing);
    this._emit("updated", { task: out, taskId: existing.id });
    return out;
  }

  toggle(id, enabled = undefined, { nowMs = Date.now() } = {}) {
    const key = String(id || "").trim();
    const existing = this._taskById.get(key);
    if (!existing) {
      throw createHttpError(`定时任务不存在: ${key}`, 404);
    }
    const nextEnabled = enabled === undefined ? !existing.enabled : Boolean(enabled);
    return this.update(key, { enabled: nextEnabled }, { nowMs });
  }

  delete(id) {
    const key = String(id || "").trim();
    const idx = this._tasks.findIndex((t) => t.id === key);
    if (idx < 0) {
      throw createHttpError(`定时任务不存在: ${key}`, 404);
    }
    const [removed] = this._tasks.splice(idx, 1);
    this._taskById.delete(key);
    this._runs = this._runs.filter((r) => r.taskId !== key);
    this._persist();
    const out = cloneTask(removed);
    this._emit("deleted", { task: out, taskId: key });
    return out;
  }

  recordRunStart(taskId, { trigger = "schedule", startedAt = Date.now(), runId = "" } = {}) {
    const key = String(taskId || "").trim();
    const task = this._taskById.get(key);
    if (!task) {
      throw createHttpError(`定时任务不存在: ${key}`, 404);
    }
    const ts = Number.isFinite(Number(startedAt)) ? Number(startedAt) : Date.now();
    const run = {
      id: runId || this._nextId("run"),
      taskId: task.id,
      taskName: task.name,
      trigger: trigger === "manual" ? "manual" : "schedule",
      status: "running",
      startedAt: ts,
      finishedAt: 0,
      durationMs: 0,
      chatId: "",
      summary: "",
      error: "",
    };
    this._runs.unshift(run);
    if (this._runs.length > this.maxRuns) {
      this._runs.length = this.maxRuns;
    }
    task.lastStatus = "running";
    task.updatedAt = ts;
    this._persist();
    return { task: cloneTask(task), run: cloneRun(run) };
  }

  recordRunFinish(
    runId,
    {
      status = "success",
      finishedAt = Date.now(),
      chatId = "",
      summary = "",
      error = "",
      disableOnce = true,
    } = {},
  ) {
    const key = String(runId || "").trim();
    const run = this._runs.find((r) => r.id === key);
    if (!run) {
      throw createHttpError(`运行记录不存在: ${key}`, 404);
    }
    const ts = Number.isFinite(Number(finishedAt)) ? Number(finishedAt) : Date.now();
    const cleanStatus = status === "error" ? "error" : "success";
    run.status = cleanStatus;
    run.finishedAt = ts;
    run.durationMs = Math.max(0, ts - (run.startedAt || ts));
    run.chatId = String(chatId || "").trim();
    run.summary = String(summary || "").slice(0, 4000);
    run.error = String(error || "").slice(0, 2000);

    const task = this._taskById.get(run.taskId);
    if (task) {
      task.lastRunAt = ts;
      task.lastStatus = cleanStatus;
      task.lastError = run.error;
      if (run.chatId) task.lastChatId = run.chatId;
      task.runCount = Number(task.runCount || 0) + 1;
      task.updatedAt = ts;

      if (task.scheduleType === "once") {
        // Scheduled run (or past runAt) completes a one-shot task so it does not re-trigger
        if (run.trigger === "schedule" || (disableOnce && task.runAt <= ts)) {
          task.enabled = false;
          task.nextRunAt = 0;
        }
      } else if (task.enabled) {
        // Advance nextRunAt strictly past completion time to avoid double firing
        const base = Math.max(ts, run.startedAt || ts);
        task.nextRunAt = computeNextRunAt(task, base);
      } else {
        task.nextRunAt = 0;
      }
    }

    this._persist();
    return {
      task: task ? cloneTask(task) : null,
      run: cloneRun(run),
    };
  }

  listRuns(taskId = "", { limit = MAX_RUN_HISTORY } = {}) {
    const cleanId = String(taskId || "").trim();
    const max = Math.max(1, Math.min(this.maxRuns, Math.floor(Number(limit) || this.maxRuns)));
    const filtered = cleanId ? this._runs.filter((r) => r.taskId === cleanId) : this._runs;
    return filtered.slice(0, max).map(cloneRun);
  }

  getRuns(taskId = "", opts = {}) {
    return this.listRuns(taskId, opts);
  }
}
