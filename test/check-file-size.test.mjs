import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_MAX_LINES,
  EXCLUDED_DIR_FINGERPRINTS,
  countLines,
  evaluateFileSizes,
  loadAllowances,
  scanFileSizes,
  shouldExcludeRelPath,
} from "../scripts/check-file-size.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.resolve(__dirname, "..", "scripts", "check-file-size.mjs");
const tempDirs = [];

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-filesize-test-"));
  tempDirs.push(dir);
  return dir;
}

function writeLines(root, relPath, count) {
  const abs = path.join(root, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const content = Array.from({ length: count }, (_, i) => `const line${i + 1} = ${i + 1};`).join("\n") + "\n";
  fs.writeFileSync(abs, content, "utf8");
}

function runCli(args) {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT_PATH, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: String(err.stdout || ""),
      stderr: String(err.stderr || ""),
    };
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("check-file-size", () => {
  it("counts empty, trailing-newline, and non-trailing-newline files accurately", () => {
    assert.equal(countLines(""), 0);
    assert.equal(countLines("a\nb\n"), 2);
    assert.equal(countLines("a\nb"), 2);
    assert.equal(countLines("a\r\nb\r\n"), 2);
    assert.equal(DEFAULT_MAX_LINES, 500);
  });

  it("scans only target directories/extensions and excludes ignored paths and test files", () => {
    const root = makeTempRepo();
    writeLines(root, "src/ok.mjs", 10);
    writeLines(root, "src/ui/app.js", 12);
    writeLines(root, "src/ui/app.css", 8);
    writeLines(root, "scripts/tool.py", 5);
    writeLines(root, "plugins/demo/hook.sh", 6);
    writeLines(root, "macos/main.swift", 9);
    writeLines(root, "macos/native.c", 4);
    writeLines(root, "macos/native.h", 3);
    // Excluded paths / extensions
    writeLines(root, "src/node_modules/pkg/big.js", 900);
    writeLines(root, "src/dist/bundle.js", 900);
    writeLines(root, "src/state/cache.js", 900);
    writeLines(root, "src/.dev-runtime/tmp.js", 900);
    writeLines(root, "src/ui/vendor/lib.js", 900);
    writeLines(root, "src/test/helper.mjs", 900);
    writeLines(root, "src/tests/helper.mjs", 900);
    writeLines(root, "src/feature.test.mjs", 900);
    writeLines(root, "docs/readme.md", 900);
    writeLines(root, "src/data.json", 900);

    const scanned = scanFileSizes({ rootDir: root }).map((e) => e.path);
    assert.deepEqual(scanned, [
      "macos/main.swift",
      "macos/native.c",
      "macos/native.h",
      "plugins/demo/hook.sh",
      "scripts/tool.py",
      "src/ok.mjs",
      "src/ui/app.css",
      "src/ui/app.js",
    ]);
    assert.equal(shouldExcludeRelPath("src/a.test.js"), true);
    assert.equal(EXCLUDED_DIR_FINGERPRINTS.size, 1);
    const sampleFp = crypto.createHash("sha256").update("wb-exclude-v1:custom_vendor_sdk").digest("hex").slice(0, 24);
    assert.equal(
      shouldExcludeRelPath("macos/custom_vendor_sdk/huge.h", false, { excludedDirFingerprints: new Set([sampleFp]) }),
      true,
    );
  });

  it("blocks new files over 500 lines and oversized baseline growth, while allowing shrink", () => {
    const res = evaluateFileSizes({
      entries: [
        { path: "src/legacy.mjs", lines: 620 },
        { path: "src/grew.mjs", lines: 701 },
        { path: "src/now-small.mjs", lines: 450 },
        { path: "src/brand-new.mjs", lines: 501 },
        { path: "src/good.mjs", lines: 500 },
      ],
      allowances: {
        "src/legacy.mjs": 650,
        "src/grew.mjs": 700,
        "src/now-small.mjs": 600,
        "src/deleted.mjs": 800,
      },
      maxLines: 500,
    });
    assert.equal(res.ok, false);
    assert.deepEqual(
      res.violations.map((v) => ({ type: v.type, path: v.path, delta: v.delta })),
      [
        { type: "grew", path: "src/grew.mjs", delta: 1 },
        { type: "new_oversized", path: "src/brand-new.mjs", delta: 1 },
      ],
    );
    assert.equal(res.shrunk.length, 2);
    assert.equal(res.removed.length, 1);
    assert.deepEqual(res.nextFiles, {
      "src/grew.mjs": 700,
      "src/legacy.mjs": 620,
    });
  });

  it("supports --init, --root check pass/fail, and shrink-only --update ratchet", () => {
    const root = makeTempRepo();
    writeLines(root, "src/legacy.mjs", 600);
    writeLines(root, "src/clean.mjs", 120);

    const initRes = runCli(["--root", root, "--init"]);
    assert.equal(initRes.status, 0, initRes.stderr);

    const allowancesPath = path.join(root, "scripts", "file-size-allowances.json");
    assert.deepEqual(loadAllowances(allowancesPath).files, { "src/legacy.mjs": 600 });

    // Refuses --init overwrite
    assert.equal(runCli(["--root", root, "--init"]).status, 1);

    // Passes on unchanged baseline
    assert.equal(runCli(["--root", root]).status, 0);

    // Fails when legacy file grows by 1 line, and --update refuses to raise baseline
    writeLines(root, "src/legacy.mjs", 601);
    const growRes = runCli(["--root", root]);
    assert.equal(growRes.status, 1);
    assert.match(growRes.stderr, /grew above baseline 600, \+1/);
    const refuseUpdate = runCli(["--root", root, "--update"]);
    assert.equal(refuseUpdate.status, 1);
    assert.equal(loadAllowances(allowancesPath).files["src/legacy.mjs"], 600);

    // Shrinks baseline with --update
    writeLines(root, "src/legacy.mjs", 540);
    const shrinkRes = runCli(["--root", root, "--update"]);
    assert.equal(shrinkRes.status, 0, shrinkRes.stderr);
    assert.equal(loadAllowances(allowancesPath).files["src/legacy.mjs"], 540);

    // Dropping <= 500 removes entry cleanly
    writeLines(root, "src/legacy.mjs", 490);
    const dropRes = runCli(["--root", root, "--update"]);
    assert.equal(dropRes.status, 0, dropRes.stderr);
    assert.deepEqual(loadAllowances(allowancesPath).files, {});

    // New oversized file fails with exit code 1
    writeLines(root, "src/new-big.mjs", 505);
    const newBig = runCli(["--root", root]);
    assert.equal(newBig.status, 1);
    assert.match(newBig.stderr, /new file exceeds limit 500, \+5/);
  });
});
