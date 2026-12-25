/**
 * Zero-build native ES Module bootstrapper for Agent Workbench UI modules.
 *
 * Imports all Wave 1 ES modules, installs ergonomic Wave 2 compatibility
 * adapters (such as `StreamBubbleController.prototype.handleStreamEvent`),
 * mounts everything onto `window.WorkbenchModules`, and dispatches the
 * `workbench:modules-ready` event.
 */

import * as sseDeltaClient from "./sse-delta-client.js";
import * as streamBubble from "./stream-bubble.js";
import * as timelineVirtualizer from "./timeline-virtualizer.js";
import * as domPatcher from "./dom-patcher.js";
import * as perfHud from "./perf-hud.js";
import * as streamMarkdownEngine from "./stream-markdown-engine.js";
import * as timelineWindowController from "./timeline-window-controller.js";
import * as appPerfBridgeModule from "./app-perf-bridge.js";

/**
 * Compatibility adapter translating a `turn_stream` / `stream_delta` payload
 * onto a `StreamBubbleController` instance without mutating `stream-bubble.js`.
 *
 * @param {streamBubble.StreamBubbleController} controller
 * @param {object} eventPayload
 * @param {object} [meta]
 * @returns {boolean}
 */
export function handleStreamEvent(controller, eventPayload = {}, meta = {}) {
  if (!controller || !eventPayload || typeof eventPayload !== "object") {
    return false;
  }
  const memberId = String(eventPayload.memberId || meta.memberId || "").trim();
  if (!memberId) return false;

  const mergedMeta = {
    label: eventPayload.label ?? meta.label,
    role: eventPayload.role ?? meta.role,
    activity: eventPayload.activity ?? meta.activity,
    thinkingDelta: eventPayload.thinkingDelta ?? meta.thinkingDelta,
    startedAt: eventPayload.startedAt ?? meta.startedAt,
    active: eventPayload.active,
  };

  if (eventPayload.reset === true) {
    controller.remove(memberId);
  }

  const isDone =
    eventPayload.done === true ||
    eventPayload.active === false ||
    eventPayload.kind === "done";
  if (isDone) {
    controller.finalize(memberId, {
      finalText: typeof eventPayload.text === "string" ? eventPayload.text : undefined,
      remove: Boolean(eventPayload.removeOnDone),
    });
    return true;
  }

  if (
    typeof eventPayload.text === "string" &&
    eventPayload.textDelta === undefined &&
    eventPayload.delta === undefined
  ) {
    controller.updateStream(memberId, {
      ...eventPayload,
      ...mergedMeta,
      active: true,
    });
    return true;
  }

  const textDelta =
    typeof eventPayload.textDelta === "string"
      ? eventPayload.textDelta
      : typeof eventPayload.delta === "string"
        ? eventPayload.delta
        : "";

  controller.appendDelta(memberId, textDelta, {
    ...mergedMeta,
    active: true,
  });
  return true;
}

if (
  streamBubble.StreamBubbleController &&
  typeof streamBubble.StreamBubbleController.prototype.handleStreamEvent !== "function"
) {
  streamBubble.StreamBubbleController.prototype.handleStreamEvent = function handleStreamEventMethod(
    eventPayload,
    meta,
  ) {
    return handleStreamEvent(this, eventPayload, meta);
  };
}

export const WORKBENCH_MODULES = Object.freeze({
  ready: true,
  version: 1,
  ...sseDeltaClient,
  ...streamBubble,
  ...timelineVirtualizer,
  ...domPatcher,
  ...perfHud,
  ...streamMarkdownEngine,
  ...timelineWindowController,
  appPerfBridge: appPerfBridgeModule.appPerfBridge,
  handleStreamEvent,
  sseDeltaClient,
  streamBubble: { ...streamBubble, handleStreamEvent },
  timelineVirtualizer,
  domPatcher,
  perfHud,
  streamMarkdownEngine,
  timelineWindowController,
  appPerfBridgeModule,
});

/**
 * Mount all Workbench ESM exports onto `targetWindow.WorkbenchModules` and emit
 * the `workbench:modules-ready` CustomEvent.
 */
export function installWorkbenchModules(targetWindow = typeof window !== "undefined" ? window : null) {
  if (!targetWindow || typeof targetWindow !== "object") {
    return WORKBENCH_MODULES;
  }

  const ns = (targetWindow.WorkbenchModules = targetWindow.WorkbenchModules || {});
  Object.assign(ns, WORKBENCH_MODULES);

  if (typeof targetWindow.dispatchEvent === "function") {
    try {
      const EventCtor =
        typeof targetWindow.CustomEvent === "function"
          ? targetWindow.CustomEvent
          : typeof CustomEvent === "function"
            ? CustomEvent
            : null;
      if (EventCtor) {
        targetWindow.dispatchEvent(new EventCtor("workbench:modules-ready", { detail: ns }));
      }
    } catch {
      // Safe fallback in minimal non-DOM environments
    }
  }
  return ns;
}

if (typeof window !== "undefined") {
  installWorkbenchModules(window);
}

export * from "./sse-delta-client.js";
export * from "./stream-bubble.js";
export * from "./timeline-virtualizer.js";
export * from "./dom-patcher.js";
export * from "./perf-hud.js";
export * from "./stream-markdown-engine.js";
export * from "./timeline-window-controller.js";
export * from "./app-perf-bridge.js";
