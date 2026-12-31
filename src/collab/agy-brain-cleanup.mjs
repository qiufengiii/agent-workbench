/**
 * Safe cleanup helper for `~/.gemini/antigravity-cli/brain/<uuid>` directories.
 *
 * Official `agy conversations clean --yes <cid>` removes only
 * `conversations/<cid>.pb` and leaves `brain/<cid>` behind. This module removes
 * the matching brain directory strictly after `execAgy` exits 0, confirming
 * `.pb` is gone (`ENOENT`), the UUID and path boundaries are valid, the target
 * is a real non-symlink directory, and the conversation has not been
 * re-referenced.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const fsp = fs.promises;

export const STRICT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createBrainCleanupStats() {
  return {
    brainCleaned: 0,
    brainSkippedPbExists: 0,
    brainSkippedReferenced: 0,
    brainSkippedUnsafe: 0,
    brainFailed: 0,
  };
}

export function isStrictAgyUuid(cid) {
  return typeof cid === "string" && STRICT_UUID_RE.test(cid);
}

/**
 * Resolves whether brain directory deletion should be enabled.
 * When a custom `execAgy` mock is provided without an explicit `agyHomeDir` or
 * `cleanupBrainDir: true`, deletion defaults to disabled so mock tests never
 * touch the host `~/.gemini/antigravity-cli/brain` directory.
 */
export function shouldEnableBrainCleanup({ cleanupBrainDir, agyHomeDir, isCustomExecAgy = false } = {}) {
  if (cleanupBrainDir === false) return false;
  if (cleanupBrainDir === true) return true;
  const hasExplicitHome =
    (typeof agyHomeDir === "string" && agyHomeDir.trim().length > 0) ||
    typeof agyHomeDir === "function";
  if (hasExplicitHome) return true;
  return !isCustomExecAgy;
}

export function resolveAgyHomeDir(agyHomeDir, env) {
  if (typeof agyHomeDir === "function") {
    const raw = agyHomeDir(env);
    const clean = typeof raw === "string" ? raw.trim() : "";
    return clean ? path.resolve(clean) : "";
  }
  if (typeof agyHomeDir === "string" && agyHomeDir.trim()) {
    return path.resolve(agyHomeDir.trim());
  }
  const effectiveHome = String(env?.HOME || "").trim() || os.homedir();
  return effectiveHome ? path.join(path.resolve(effectiveHome), ".gemini", "antigravity-cli") : "";
}

async function inspectRealDir(dirPath, kind, cid, logger) {
  let st;
  try {
    st = await fsp.lstat(dirPath);
  } catch (err) {
    if (err?.code === "ENOENT") return { ok: false, result: { status: "absent", statKey: "" } };
    logger?.warn?.(`[collab] failed to lstat agy brain ${kind} for ${cid}: ${err?.message || err}`);
    return { ok: false, result: { status: "failed", statKey: "brainFailed" } };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    logger?.warn?.(`[collab] skipped unsafe agy brain ${kind} for ${cid} (symlink or non-directory)`);
    return { ok: false, result: { status: "skipped_unsafe", statKey: "brainSkippedUnsafe" } };
  }
  return { ok: true, result: null };
}

async function checkPbAbsent(pbPath, cid, logger) {
  try {
    await fsp.lstat(pbPath);
    logger?.warn?.(`[collab] skipped agy brain cleanup for ${cid}: conversation .pb still exists`);
    return { ok: false, result: { status: "skipped_pb_exists", statKey: "brainSkippedPbExists" } };
  } catch (err) {
    if (err?.code === "ENOENT") return { ok: true, result: null };
    logger?.warn?.(`[collab] skipped agy brain cleanup for ${cid}: failed to verify .pb absence (${err?.message || err})`);
    return { ok: false, result: { status: "skipped_pb_exists", statKey: "brainSkippedPbExists" } };
  }
}

export async function cleanupAgyBrainDir({
  cid,
  enabled = false,
  agyHomeDir = undefined,
  env = undefined,
  isReferenced = null,
  logger = console,
} = {}) {
  if (!enabled) return { status: "disabled", statKey: "" };
  if (!isStrictAgyUuid(cid)) return { status: "skipped_non_uuid", statKey: "" };

  let resolvedHome = "";
  try {
    resolvedHome = resolveAgyHomeDir(agyHomeDir, env);
  } catch (err) {
    logger?.warn?.(`[collab] failed to resolve agyHomeDir for ${cid}: ${err?.message || err}`);
    return { status: "failed", statKey: "brainFailed" };
  }
  if (!resolvedHome) {
    logger?.warn?.(`[collab] skipped agy brain cleanup for ${cid}: empty agyHomeDir`);
    return { status: "skipped_unsafe", statKey: "brainSkippedUnsafe" };
  }

  const brainDir = path.resolve(resolvedHome, "brain");
  const targetDir = path.resolve(brainDir, cid);
  if (path.dirname(targetDir) !== brainDir || path.basename(targetDir) !== cid) {
    logger?.warn?.(`[collab] skipped unsafe agy brain path for ${cid}`);
    return { status: "skipped_unsafe", statKey: "brainSkippedUnsafe" };
  }

  const brainParentCheck = await inspectRealDir(brainDir, "parent dir", cid, logger);
  if (!brainParentCheck.ok) return brainParentCheck.result;

  const firstCheck = await inspectRealDir(targetDir, "target", cid, logger);
  if (!firstCheck.ok) return firstCheck.result;

  const conversationsDir = path.resolve(resolvedHome, "conversations");
  const pbPath = path.resolve(conversationsDir, `${cid}.pb`);
  if (path.dirname(pbPath) !== conversationsDir || path.basename(pbPath) !== `${cid}.pb`) {
    logger?.warn?.(`[collab] skipped unsafe agy conversation pb path for ${cid}`);
    return { status: "skipped_unsafe", statKey: "brainSkippedUnsafe" };
  }
  const firstPbCheck = await checkPbAbsent(pbPath, cid, logger);
  if (!firstPbCheck.ok) return firstPbCheck.result;

  if (typeof isReferenced === "function") {
    let referenced = false;
    try {
      referenced = Boolean(await isReferenced());
    } catch (err) {
      logger?.warn?.(`[collab] agy brain reference re-check failed for ${cid}; skipping cleanup: ${err?.message || err}`);
      return { status: "skipped_referenced", statKey: "brainSkippedReferenced" };
    }
    if (referenced) {
      return { status: "skipped_referenced", statKey: "brainSkippedReferenced" };
    }
  }

  // Re-check parent dir, target dir, and .pb immediately before rm to guard against TOCTOU swaps.
  const finalParentCheck = await inspectRealDir(brainDir, "parent dir", cid, logger);
  if (!finalParentCheck.ok) return finalParentCheck.result;
  const finalCheck = await inspectRealDir(targetDir, "target", cid, logger);
  if (!finalCheck.ok) return finalCheck.result;
  const finalPbCheck = await checkPbAbsent(pbPath, cid, logger);
  if (!finalPbCheck.ok) return finalPbCheck.result;

  try {
    await fsp.rm(targetDir, { recursive: true, force: true });
    return { status: "cleaned", statKey: "brainCleaned" };
  } catch (err) {
    logger?.warn?.(`[collab] failed to remove agy brain dir for ${cid}: ${err?.message || err}`);
    return { status: "failed", statKey: "brainFailed" };
  }
}
