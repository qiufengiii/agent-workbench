import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { TerminalManager } from "../src/terminal-manager.mjs";

function waitForCondition(predicate, { timeoutMs = 6000, intervalMs = 30 } = {}) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        const result = predicate();
        if (result) {
          resolve(result);
          return;
        }
      } catch (err) {
        reject(err);
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error(`Timed out waiting for condition (${timeoutMs}ms)`));
        return;
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

test("TerminalManager: creates real PTY shell, executes commands, streams output, resizes, and exits cleanly", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-term-test-"));
  const mgr = new TerminalManager({
    defaultShell: "/bin/sh",
    idleTimeoutMs: 60_000,
    idleCheckIntervalMs: 30_000,
  });

  const events = [];
  const unsub = mgr.onEvent((ev) => events.push(ev));

  try {
    const term = mgr.createTerminal({
      chatId: "chat_pty_1",
      cwd: tmpDir,
      cols: 90,
      rows: 24,
      title: "主终端",
    });

    assert.ok(term.termId);
    assert.equal(term.id, term.termId);
    assert.equal(term.chatId, "chat_pty_1");
    assert.equal(term.status, "running");
    assert.equal(term.cols, 90);
    assert.equal(term.rows, 24);
    assert.equal(term.title, "主终端");

    const listed = mgr.listTerminals("chat_pty_1");
    assert.equal(listed.length, 1);
    assert.equal(listed[0].termId, term.termId);

    // Run command and verify streaming output + buffer
    mgr.writeInput("chat_pty_1", term.termId, "echo HELLO_WB_PTY_MARKER\n");
    await waitForCondition(() =>
      mgr.getBuffer("chat_pty_1", term.termId).buffer.includes("HELLO_WB_PTY_MARKER"),
    );

    const outputEvents = events.filter((e) => e.type === "terminal_output" && e.termId === term.termId);
    assert.ok(outputEvents.length > 0, "should emit terminal_output events");

    // Resize PTY and verify stty size inside the real PTY reflects updated rows/cols
    const resized = mgr.resize("chat_pty_1", term.termId, 132, 42);
    assert.equal(resized.cols, 132);
    assert.equal(resized.rows, 42);

    mgr.writeInput("chat_pty_1", term.termId, "stty size\n");
    await waitForCondition(() => mgr.getBuffer("chat_pty_1", term.termId).buffer.includes("42 132"));

    // Exit shell cleanly and verify terminal_exit event
    mgr.writeInput("chat_pty_1", term.termId, "exit 0\n");
    const exitEv = await waitForCondition(() =>
      events.find((e) => e.type === "terminal_exit" && e.termId === term.termId),
    );
    assert.equal(exitEv.exitCode, 0);
    assert.equal(mgr.getBuffer("chat_pty_1", term.termId).status, "exited");

    // Writing to exited terminal should throw 409
    assert.throws(() => mgr.writeInput("chat_pty_1", term.termId, "echo nope\n"), (err) => {
      assert.equal(err.statusCode, 409);
      return true;
    });
  } finally {
    unsub();
    mgr.closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("TerminalManager: enforces ring-buffer upper limit while preserving latest output & UTF-8 integrity", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-term-ring-"));
  const mgr = new TerminalManager({
    defaultShell: "/bin/sh",
    maxBufferBytes: 2048,
    idleTimeoutMs: 60_000,
    idleCheckIntervalMs: 30_000,
  });

  try {
    const term = mgr.createTerminal({
      chatId: "chat_ring",
      cwd: tmpDir,
      cmd: "python3 -c 'print(\"中文日志-\" * 600); print(\"TAIL_END_TOKEN\")'",
    });

    await waitForCondition(() => mgr.getBuffer("chat_ring", term.termId).status === "exited");

    const bufInfo = mgr.getBuffer("chat_ring", term.termId);
    assert.equal(bufInfo.truncated, true);
    assert.ok(bufInfo.bytes <= 2048, `buffer bytes (${bufInfo.bytes}) should not exceed 2048`);
    assert.ok(bufInfo.buffer.includes("TAIL_END_TOKEN"), "ring buffer should keep tail output");
    assert.ok(!bufInfo.buffer.includes("\uFFFD"), "ring buffer slicing must preserve valid UTF-8 boundaries");
  } finally {
    mgr.closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("TerminalManager: supports closeTerminal, closeChatTerminals, idle reaping, and validation errors", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-term-idle-"));
  const mgr = new TerminalManager({
    defaultShell: "/bin/sh",
    maxTerminalsPerChat: 2,
    idleTimeoutMs: 5000,
    idleCheckIntervalMs: 60_000,
  });

  try {
    assert.throws(() => mgr.createTerminal({ chatId: "" }), (err) => err.statusCode === 400);
    assert.throws(
      () => mgr.createTerminal({ chatId: "chat_x", cwd: path.join(tmpDir, "missing-dir") }),
      (err) => err.statusCode === 400,
    );
    assert.throws(() => mgr.getBuffer("chat_x", "term_missing"), (err) => err.statusCode === 404);

    const t1 = mgr.createTerminal({ chatId: "chat_multi", cwd: tmpDir, title: "T1" });
    const t2 = mgr.createTerminal({ chatId: "chat_multi", cwd: tmpDir, title: "T2" });

    assert.throws(
      () => mgr.createTerminal({ chatId: "chat_multi", cwd: tmpDir, title: "T3" }),
      (err) => err.statusCode === 429,
    );

    const closeRes = mgr.closeTerminal("chat_multi", t1.termId);
    assert.equal(closeRes.closed, true);
    assert.equal(mgr.listTerminals("chat_multi").length, 1);

    // Idle reaping reclaims remaining terminal when clock advances past idleTimeoutMs
    const reaped = mgr.reapIdleTerminals(Date.now() + 10_000);
    assert.equal(reaped, 1);
    assert.equal(mgr.listTerminals("chat_multi").length, 0);

    // closeChatTerminals closes all terminals for a chat
    mgr.createTerminal({ chatId: "chat_bulk", cwd: tmpDir });
    mgr.createTerminal({ chatId: "chat_bulk", cwd: tmpDir });
    const bulkRes = mgr.closeChatTerminals("chat_bulk");
    assert.equal(bulkRes.closedCount, 2);
    assert.equal(mgr.listTerminals("chat_bulk").length, 0);

    assert.ok(t2.termId);
  } finally {
    mgr.closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("WorkbenchTerminalTab: falls back to setTimeout when document.hidden, flushes on visibilitychange, and cleans up on unmount", async () => {
  const uiCode = fs.readFileSync(path.join(process.cwd(), "src/ui/terminal-tab.js"), "utf8");

  function makeEl() {
    return {
      innerHTML: "",
      textContent: "",
      className: "",
      disabled: false,
      value: "",
      scrollHeight: 100,
      scrollTop: 0,
      clientHeight: 100,
      clientWidth: 800,
      isConnected: true,
      addEventListener() {},
      removeEventListener() {},
      querySelectorAll() {
        return [];
      },
      focus() {},
      getBoundingClientRect() {
        return { width: 800, height: 400 };
      },
    };
  }

  const domByRole = {
    tabs: makeEl(),
    newBtn: makeEl(),
    ctrlCBtn: makeEl(),
    clearBtn: makeEl(),
    quoteBtn: makeEl(),
    closeBtn: makeEl(),
    banner: makeEl(),
    viewport: makeEl(),
    output: makeEl(),
    cmdInput: makeEl(),
    cmdSendBtn: makeEl(),
    status: makeEl(),
  };

  const hostEl = {
    innerHTML: "",
    isConnected: true,
    querySelector(sel) {
      const map = {
        "[data-kt-tabs]": domByRole.tabs,
        "[data-kt-new]": domByRole.newBtn,
        "[data-kt-ctrlc]": domByRole.ctrlCBtn,
        "[data-kt-clear]": domByRole.clearBtn,
        "[data-kt-quote]": domByRole.quoteBtn,
        "[data-kt-close-active]": domByRole.closeBtn,
        "[data-kt-banner]": domByRole.banner,
        "[data-kt-viewport]": domByRole.viewport,
        "[data-kt-output]": domByRole.output,
        "[data-kt-cmd-input]": domByRole.cmdInput,
        "[data-kt-cmd-send]": domByRole.cmdSendBtn,
        "[data-kt-status]": domByRole.status,
      };
      return map[sel] || null;
    },
  };

  const docListeners = new Map();
  let hidden = true;
  const mockDocument = {
    get hidden() {
      return hidden;
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
  };

  let rafSeq = 0;
  const pendingRafs = new Map();
  let rafCalls = 0;

  const sandbox = {
    window: {},
    document: mockDocument,
    setTimeout,
    clearTimeout,
    requestAnimationFrame(fn) {
      rafCalls += 1;
      const id = ++rafSeq;
      pendingRafs.set(id, fn);
      return id;
    },
    cancelAnimationFrame(id) {
      pendingRafs.delete(id);
    },
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    Date,
    RegExp,
    Promise,
    Error,
    JSON,
    encodeURIComponent,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(uiCode, sandbox);

  const tabApi = sandbox.window.WorkbenchTerminalTab;
  const mockApi = async (url) => {
    if (url.endsWith("/terminals")) {
      return { ok: true, terminals: [{ termId: "term_1", id: "term_1", status: "running", cwd: "/tmp" }] };
    }
    if (url.includes("/buffer")) {
      return { ok: true, buffer: "", status: "running" };
    }
    return { ok: true };
  };

  tabApi.mount(hostEl, { chatId: "chat_hid", cwd: "/tmp", api: mockApi });
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(docListeners.get("visibilitychange")?.size, 1);

  // 1. When document.hidden === true, terminal_output uses setTimeout(16ms) instead of hanging on rAF
  const rafBefore = rafCalls;
  tabApi.handleEvent({
    type: "terminal_output",
    payload: { chatId: "chat_hid", termId: "term_1", data: "HIDDEN_OUTPUT_OK\r\n" },
  });
  assert.equal(rafCalls, rafBefore, "should not call requestAnimationFrame while document.hidden is true");

  await waitForCondition(() => domByRole.output.innerHTML.includes("HIDDEN_OUTPUT_OK"), { timeoutMs: 1000 });
  assert.ok(domByRole.output.innerHTML.includes("HIDDEN_OUTPUT_OK"));

  // 2. When visible with a stalled rAF, visibilitychange triggers immediate flush for dirty output
  hidden = false;
  tabApi.handleEvent({
    type: "terminal_output",
    payload: { chatId: "chat_hid", termId: "term_1", data: "VISIBLE_SYNC_FLUSH\r\n" },
  });
  assert.equal(pendingRafs.size, 1, "rAF should be queued when visible");
  assert.ok(!domByRole.output.innerHTML.includes("VISIBLE_SYNC_FLUSH"));

  for (const fn of docListeners.get("visibilitychange") || []) fn();
  assert.ok(domByRole.output.innerHTML.includes("VISIBLE_SYNC_FLUSH"), "visibilitychange should flush pending output immediately");
  assert.equal(pendingRafs.size, 0, "pending rAF should be cancelled after synchronous flush");

  // 3. Unmount removes visibilitychange listener and cancels pending timers/rAFs
  tabApi.handleEvent({
    type: "terminal_output",
    payload: { chatId: "chat_hid", termId: "term_1", data: "AFTER_UNMOUNT_SHOULD_NOT_FLUSH\r\n" },
  });
  tabApi.unmount(hostEl);
  assert.equal(docListeners.get("visibilitychange")?.size, 0, "visibilitychange listener must be removed on unmount");
  assert.equal(pendingRafs.size, 0, "pending rAF must be cancelled on unmount");
  assert.ok(!domByRole.output.innerHTML.includes("AFTER_UNMOUNT_SHOULD_NOT_FLUSH"));
});
