/**
 * Unified persistent session factory helpers for agy (ACP / stream-json), claude, and codex.
 * Extracted from src/provider-adapter.mjs so the adapter stays within its line-count ratchet.
 */
import os from "node:os";
import { AgyStreamSession } from "../agy-pool.mjs";
import { AgyAcpSession } from "./agy-acp-session.mjs";
import { shouldUseAgyAcpTransport } from "./agy-acp-protocol.mjs";
import { ClaudeStreamSession, buildClaudePersistentArgs } from "./claude-stream-session.mjs";
import { CodexStreamSession } from "./codex-stream-session.mjs";

function mergeFactoryEnv(baseEnv, profileEnv, codexHome = "", expandHomePath = null) {
  const out = {};
  if (baseEnv && typeof baseEnv === "object") {
    for (const [k, v] of Object.entries(baseEnv)) {
      if (v !== undefined) out[k] = v;
    }
  }
  if (profileEnv && typeof profileEnv === "object") {
    for (const [k, v] of Object.entries(profileEnv)) {
      if (v !== undefined) out[k] = v;
    }
  }
  const cleanCodexHome = String(codexHome || "").trim();
  if (cleanCodexHome && !out.CODEX_HOME) {
    const homeDir = out.HOME || process.env.HOME || os.homedir();
    out.CODEX_HOME = typeof expandHomePath === "function" ? expandHomePath(cleanCodexHome, homeDir) : cleanCodexHome;
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function extractFactoryCallOptions(rawOpts = {}, { toPositiveInt = (v) => Math.max(0, Math.floor(Number(v) || 0)) } = {}) {
  const raw = rawOpts && typeof rawOpts === "object" ? rawOpts : {};
  const nested = raw.profile && typeof raw.profile === "object" ? raw.profile : null;
  const merged = nested ? { ...nested, ...raw } : raw;
  const rawInteractive = merged.interactivePermission;
  return {
    cwd: String(merged.cwd || process.cwd()).trim() || process.cwd(),
    model: String(merged.model || "").trim(),
    effort: String(merged.effort || "").trim(),
    mode: String(merged.mode || "").trim(),
    permissionMode: String(merged.permissionMode || "").trim(),
    permissionProfile: String(merged.permissionProfile || "").trim().toLowerCase(),
    addDirs: Array.isArray(merged.addDirs) ? merged.addDirs.map((d) => String(d || "").trim()).filter(Boolean) : [],
    bin: String(merged.bin || merged.agyBin || "").trim(),
    env: merged.env && typeof merged.env === "object" ? merged.env : null,
    extraArgs: Array.isArray(merged.extraArgs) ? merged.extraArgs.map((a) => String(a)) : [],
    brainDirs: Array.isArray(merged.brainDirs) && merged.brainDirs.length > 0 ? merged.brainDirs : undefined,
    codexHome: String(merged.codexHome || "").trim(),
    skipGitRepoCheck: merged.skipGitRepoCheck !== undefined ? Boolean(merged.skipGitRepoCheck) : true,
    contextWindowMax: toPositiveInt(merged.contextWindowMax),
    transportMode: String(merged.transport || merged.transportMode || "auto").trim() || "auto",
    resumeConversationId: String(merged.resumeConversationId || merged.resumeId || "").trim(),
    onConversationId: typeof merged.onConversationId === "function" ? merged.onConversationId : null,
    onPermissionRequest: typeof merged.onPermissionRequest === "function" ? merged.onPermissionRequest : null,
    interactivePermission: rawInteractive !== undefined ? Boolean(rawInteractive) : undefined,
    initTimeoutMs: Number.isFinite(Number(merged.initTimeoutMs)) && Number(merged.initTimeoutMs) > 0 ? Number(merged.initTimeoutMs) : undefined,
    initReadyDelayMs: merged.initReadyDelayMs !== undefined ? merged.initReadyDelayMs : undefined,
    waitForInit: merged.waitForInit !== undefined ? merged.waitForInit : undefined,
  };
}

export function createAgySessionInstance({
  agyBin = "agy",
  args = null,
  cwd = process.cwd(),
  env = undefined,
  model = "",
  effort = "",
  mode = "",
  permissionMode = "",
  permissionProfile = "",
  addDirs = [],
  extraArgs = [],
  resumeId = "",
  brainDirs = undefined,
  initTimeoutMs = undefined,
  onConversationId = null,
  onPermissionRequest = null,
  interactivePermission = undefined,
  transport = "",
  transportMode = "",
  spawnFn = undefined,
  buildAgyCliArgs = null,
} = {}) {
  const hasPermissionHandler = Boolean(onPermissionRequest || interactivePermission);
  const useAcp = shouldUseAgyAcpTransport({
    permissionMode,
    hasPermissionHandler,
    transport: transport || transportMode,
    agyBin,
  });
  if (useAcp) {
    return new AgyAcpSession({
      agyBin,
      cwd,
      env: env || undefined,
      model: model || "",
      effort: effort || "",
      mode: mode || "",
      permissionMode: permissionMode || "",
      permissionProfile: permissionProfile || "",
      addDirs: Array.isArray(addDirs) ? addDirs : [],
      extraArgs: Array.isArray(extraArgs) ? extraArgs : [],
      resumeId: resumeId || "",
      ...(initTimeoutMs ? { initTimeoutMs } : {}),
      ...(onConversationId ? { onConversationId } : {}),
      ...(onPermissionRequest ? { onPermissionRequest } : {}),
      ...(typeof spawnFn === "function" ? { spawnFn } : {}),
    });
  }
  const resolvedArgs = Array.isArray(args)
    ? args
    : typeof buildAgyCliArgs === "function"
      ? buildAgyCliArgs({ model, effort, permissionMode, resumeId, addDirs, extraArgs })
      : [];
  return new AgyStreamSession({
    agyBin,
    args: resolvedArgs,
    cwd,
    env: env || undefined,
    model: model || "",
    permissionMode: permissionMode || "",
    ...(brainDirs ? { brainDirs } : {}),
    ...(initTimeoutMs ? { initTimeoutMs } : {}),
    ...(onConversationId ? { onConversationId } : {}),
    ...(typeof spawnFn === "function" ? { spawnFn } : {}),
  });
}

export function createClaudeSessionInstance({
  bin = "claude",
  cwd = process.cwd(),
  env = null,
  model = "",
  effort = "",
  permissionMode = "",
  permissionProfile = "",
  resumeId = "",
  addDirs = [],
  extraArgs = [],
  interactivePermission = undefined,
  onPermissionRequest = null,
  initTimeoutMs = undefined,
  initReadyDelayMs = undefined,
  waitForInit = undefined,
  onConversationId = null,
  spawnFn = undefined,
} = {}) {
  const args = permissionProfile
    ? buildClaudePersistentArgs({ model, effort, permissionMode, permissionProfile, resumeId, addDirs, extraArgs, interactivePermission, onPermissionRequest })
    : null;
  return new ClaudeStreamSession({
    bin,
    cwd,
    env,
    model,
    effort,
    permissionMode,
    ...(args ? { args } : {}),
    resumeId,
    addDirs,
    extraArgs,
    ...(interactivePermission !== undefined ? { interactivePermission: Boolean(interactivePermission) } : {}),
    ...(onPermissionRequest ? { onPermissionRequest } : {}),
    ...(initTimeoutMs ? { initTimeoutMs } : {}),
    ...(initReadyDelayMs !== undefined ? { initReadyDelayMs } : {}),
    ...(waitForInit !== undefined ? { waitForInit } : {}),
    ...(onConversationId ? { onConversationId } : {}),
    ...(typeof spawnFn === "function" ? { spawnFn } : {}),
  });
}

export function createCodexSessionInstance({
  bin = "codex",
  cwd = process.cwd(),
  env = null,
  model = "",
  effort = "",
  permissionMode = "",
  permissionProfile = "",
  resumeId = "",
  skipGitRepoCheck = true,
  contextWindowMax = 0,
  extraArgs = [],
  transportMode = "auto",
  interactivePermission = undefined,
  onPermissionRequest = null,
  initTimeoutMs = undefined,
  onConversationId = null,
  spawnFn = undefined,
} = {}) {
  return new CodexStreamSession({
    bin,
    cwd,
    env,
    model,
    effort,
    permissionMode,
    permissionProfile,
    resumeId,
    skipGitRepoCheck: Boolean(skipGitRepoCheck),
    contextWindowMax,
    extraArgs,
    transportMode,
    ...(interactivePermission !== undefined ? { interactivePermission: Boolean(interactivePermission) } : {}),
    ...(onPermissionRequest ? { onPermissionRequest } : {}),
    ...(initTimeoutMs ? { initTimeoutMs } : {}),
    ...(onConversationId ? { onConversationId } : {}),
    ...(typeof spawnFn === "function" ? { spawnFn } : {}),
  });
}

export function buildProviderSessionFactories({
  env = null,
  getRawConfig = null,
  logger = console,
  spawnFn = undefined,
  readProviderFactoryConfigOverrides,
  expandHomePath = null,
  resolveCanonicalProviderBin,
  buildAgyCliArgs,
  toPositiveInt,
} = {}) {
  const effectiveSpawnFn = typeof spawnFn === "function" ? spawnFn : undefined;
  return {
    agy(rawOpts = {}) {
      const opts = extractFactoryCallOptions(rawOpts, { toPositiveInt });
      const overrides = readProviderFactoryConfigOverrides("agy", getRawConfig, logger);
      const mergedEnv = mergeFactoryEnv(env, opts.env, "", expandHomePath);
      const agyBin = resolveCanonicalProviderBin("agy", { bin: opts.bin || overrides.bin, env: mergedEnv || process.env });
      return createAgySessionInstance({
        agyBin,
        cwd: opts.cwd,
        env: mergedEnv || undefined,
        model: opts.model,
        effort: opts.effort,
        mode: opts.mode,
        permissionMode: opts.permissionMode,
        permissionProfile: opts.permissionProfile,
        addDirs: opts.addDirs,
        extraArgs: opts.extraArgs,
        resumeId: opts.resumeConversationId,
        brainDirs: opts.brainDirs,
        initTimeoutMs: opts.initTimeoutMs,
        onConversationId: opts.onConversationId,
        onPermissionRequest: opts.onPermissionRequest,
        interactivePermission: opts.interactivePermission,
        transportMode: opts.transportMode,
        spawnFn: effectiveSpawnFn,
        buildAgyCliArgs,
      });
    },
    claude(rawOpts = {}) {
      const opts = extractFactoryCallOptions(rawOpts, { toPositiveInt });
      const overrides = readProviderFactoryConfigOverrides("claude", getRawConfig, logger);
      const mergedEnv = mergeFactoryEnv(env, opts.env, "", expandHomePath);
      const claudeBin = resolveCanonicalProviderBin("claude", { bin: opts.bin || overrides.bin, env: mergedEnv || process.env });
      return createClaudeSessionInstance({
        bin: claudeBin,
        cwd: opts.cwd,
        env: mergedEnv,
        model: opts.model,
        effort: opts.effort,
        permissionMode: opts.permissionMode,
        permissionProfile: opts.permissionProfile,
        resumeId: opts.resumeConversationId,
        addDirs: opts.addDirs,
        extraArgs: opts.extraArgs,
        interactivePermission: opts.interactivePermission,
        onPermissionRequest: opts.onPermissionRequest,
        initTimeoutMs: opts.initTimeoutMs,
        initReadyDelayMs: opts.initReadyDelayMs,
        waitForInit: opts.waitForInit,
        onConversationId: opts.onConversationId,
        spawnFn: effectiveSpawnFn,
      });
    },
    codex(rawOpts = {}) {
      const opts = extractFactoryCallOptions(rawOpts, { toPositiveInt });
      const overrides = readProviderFactoryConfigOverrides("codex", getRawConfig, logger);
      const mergedEnv = mergeFactoryEnv(env, opts.env, opts.codexHome || overrides.codexHome, expandHomePath);
      const codexBin = resolveCanonicalProviderBin("codex", { bin: opts.bin || overrides.bin, env: mergedEnv || process.env });
      return createCodexSessionInstance({
        bin: codexBin,
        cwd: opts.cwd,
        env: mergedEnv,
        model: opts.model,
        effort: opts.effort,
        permissionMode: opts.permissionMode,
        permissionProfile: opts.permissionProfile,
        resumeId: opts.resumeConversationId,
        skipGitRepoCheck: opts.skipGitRepoCheck,
        contextWindowMax: opts.contextWindowMax,
        extraArgs: opts.extraArgs,
        transportMode: opts.transportMode,
        interactivePermission: opts.interactivePermission,
        onPermissionRequest: opts.onPermissionRequest,
        initTimeoutMs: opts.initTimeoutMs,
        onConversationId: opts.onConversationId,
        spawnFn: effectiveSpawnFn,
      });
    },
  };
}
