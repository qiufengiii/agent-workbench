import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const MAIN_SWIFT_PATH = path.join(ROOT, "macos", "main.swift");
const APP_JS_PATH = path.join(ROOT, "src", "ui", "app.js");
const WORKBENCH_JS_PATH = path.join(ROOT, "src", "ui", "workbench.js");

function extractBalancedBlock(source, marker) {
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `Marker not found: ${marker}`);
  const braceStart = source.indexOf("{", start);
  assert.ok(braceStart >= 0, `Opening brace not found for: ${marker}`);
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = braceStart; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return source.slice(start, i + 1);
      }
    }
  }
  throw new Error(`Unbalanced braces for marker: ${marker}`);
}

test(
  "Swift runtime policies: filename UTF-8/Bidi sanitization, background silence gating, and revealInFinder package safety",
  { skip: process.platform !== "darwin" },
  () => {
    const swiftSrc = fs.readFileSync(MAIN_SWIFT_PATH, "utf8");
    const fgSlotPolicySrc = extractBalancedBlock(swiftSrc, "internal enum NativeForegroundSlotPolicy");
    const filenamePolicySrc = extractBalancedBlock(swiftSrc, "internal enum NativeDownloadFilenamePolicy");
    const bgPolicySrc = extractBalancedBlock(swiftSrc, "internal enum NativeBackgroundSilencePolicy");
    const revealPolicySrc = extractBalancedBlock(swiftSrc, "internal enum NativeRevealPathPolicy");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-swift-native-policies-"));
    const downloadsDir = path.join(tmpDir, "Downloads");
    const outsideDir = path.join(tmpDir, "Outside");
    fs.mkdirSync(downloadsDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    // Pre-seed files & bundle dirs for real filesystem assertions
    fs.writeFileSync(path.join(downloadsDir, "report.md"), "existing 0");
    fs.writeFileSync(path.join(downloadsDir, "report (1).md"), "existing 1");
    fs.writeFileSync(path.join(downloadsDir, "archive.tar.gz"), "existing tar");
    fs.writeFileSync(path.join(downloadsDir, "Makefile"), "existing noext");
    fs.mkdirSync(path.join(downloadsDir, "Evil.app", "Contents"), { recursive: true });
    fs.mkdirSync(path.join(outsideDir, "Outside.app"), { recursive: true });
    fs.symlinkSync(path.join(outsideDir, "Outside.app"), path.join(downloadsDir, "escape-link.app"));

    const harnessSwift = `
import Cocoa
import Foundation

${fgSlotPolicySrc}

${bgPolicySrc}

${revealPolicySrc}

${filenamePolicySrc}

func expectEqual<T: Equatable>(_ actual: T, _ expected: T, _ label: String) {
    if actual != expected {
        fputs("FAIL [\\(label)]: expected=\\(String(describing: expected)) actual=\\(String(describing: actual))\\n", stderr)
        exit(1)
    }
}

func expectTrue(_ cond: Bool, _ label: String) {
    if !cond {
        fputs("FAIL [\\(label)]\\n", stderr)
        exit(1)
    }
}

// ===== 1. NativeDownloadFilenamePolicy =====
expectEqual(NativeDownloadFilenamePolicy.sanitizeFilename("report.md"), "report.md", "plain name")
expectEqual(NativeDownloadFilenamePolicy.sanitizeFilename("中文复盘 2026.pdf"), "中文复盘 2026.pdf", "unicode name")
expectEqual(NativeDownloadFilenamePolicy.sanitizeFilename("archive.tar.gz"), "archive.tar.gz", "compound ext")
expectEqual(NativeDownloadFilenamePolicy.sanitizeFilename("../../etc/passwd"), "etc_passwd", "posix traversal")
expectEqual(NativeDownloadFilenamePolicy.sanitizeFilename("..\\\\..\\\\secret.txt"), "secret.txt", "windows traversal")
expectEqual(NativeDownloadFilenamePolicy.sanitizeFilename("a/b\\\\c:d\\u{0000}\\r\\n\\te.txt"), "a_b_c_de.txt", "slashes colon control chars")
expectEqual(NativeDownloadFilenamePolicy.sanitizeFilename("hello..world.pdf"), "hello_world.pdf", "embedded double dot")
expectEqual(NativeDownloadFilenamePolicy.sanitizeFilename(".env"), "env", "leading dot stripped")
expectEqual(NativeDownloadFilenamePolicy.sanitizeFilename(".."), "", "dotdot empty")
expectEqual(NativeDownloadFilenamePolicy.sanitizeFilename("."), "", "dot empty")
expectEqual(NativeDownloadFilenamePolicy.sanitizeFilename("   \\r\\n\\t  "), "", "whitespace control empty")
expectEqual(NativeDownloadFilenamePolicy.sanitizeFilename("///...\\\\"), "", "only separators and dots empty")

// Unicode Bidi spoofing controls stripped (RLO U+202E, LRI U+2066, RLM U+200F, BOM U+FEFF)
expectEqual(
    NativeDownloadFilenamePolicy.sanitizeFilename("invoice\\u{202E}fdp.exe"),
    "invoicefdp.exe",
    "strip bidi RLO"
)
expectEqual(
    NativeDownloadFilenamePolicy.sanitizeFilename("\\u{FEFF}\\u{2066}notes\\u{200F}\\u{2069}.txt"),
    "notes.txt",
    "strip bidi isolates and BOM"
)

// UTF-8 byte-length cap (multi-byte CJK safely truncated <= 210 UTF-8 bytes while preserving extension)
let longAscii = String(repeating: "a", count: 260) + ".markdown"
let clippedAscii = NativeDownloadFilenamePolicy.sanitizeFilename(longAscii)
expectTrue(clippedAscii.utf8.count <= NativeDownloadFilenamePolicy.maxFilenameUTF8Bytes, "long ascii UTF-8 bytes bounded")
expectTrue(clippedAscii.hasSuffix(".markdown"), "long ascii keeps extension")

let longCJK = String(repeating: "测", count: 100) + ".pdf" // 304 UTF-8 bytes
let clippedCJK = NativeDownloadFilenamePolicy.sanitizeFilename(longCJK)
expectTrue(clippedCJK.utf8.count <= NativeDownloadFilenamePolicy.maxFilenameUTF8Bytes, "long CJK UTF-8 bytes bounded")
expectTrue(clippedCJK.hasSuffix(".pdf"), "long CJK keeps extension")

// Resolution fallback chain
expectEqual(
    NativeDownloadFilenamePolicy.resolveFilename(suggestedFilename: "primary.csv", responseFilename: "fallback.csv"),
    "primary.csv",
    "primary preferred"
)
expectEqual(
    NativeDownloadFilenamePolicy.resolveFilename(suggestedFilename: "../../", responseFilename: "server-name.pdf"),
    "server-name.pdf",
    "fallback to response filename"
)
expectEqual(
    NativeDownloadFilenamePolicy.resolveFilename(suggestedFilename: "   ", responseFilename: ".."),
    "download",
    "fallback to download"
)

// Deduplication + concurrency reservation + directory containment
let dirURL = URL(fileURLWithPath: ${JSON.stringify(downloadsDir)}, isDirectory: true)
let dirPrefix = dirURL.standardizedFileURL.path + "/"

let d1 = NativeDownloadFilenamePolicy.uniqueDestination(in: dirURL, filename: "report.md")
expectEqual(d1.lastPathComponent, "report (2).md", "skip existing report.md and report (1).md")
expectTrue(d1.standardizedFileURL.path.hasPrefix(dirPrefix), "containment d1")

let d2 = NativeDownloadFilenamePolicy.uniqueDestination(
    in: dirURL,
    filename: "report.md",
    reservedPaths: [d1.path]
)
expectEqual(d2.lastPathComponent, "report (3).md", "skip reserved concurrent path")

let dTar = NativeDownloadFilenamePolicy.uniqueDestination(in: dirURL, filename: "archive.tar.gz")
expectEqual(dTar.lastPathComponent, "archive (1).tar.gz", "compound extension dedup")

let dNoExt = NativeDownloadFilenamePolicy.uniqueDestination(in: dirURL, filename: "Makefile")
expectEqual(dNoExt.lastPathComponent, "Makefile (1)", "no-extension dedup")

let dFresh = NativeDownloadFilenamePolicy.uniqueDestination(in: dirURL, filename: "../../fresh/file.txt")
expectEqual(dFresh.lastPathComponent, "fresh_file.txt", "sanitized fresh destination")
expectTrue(dFresh.standardizedFileURL.path.hasPrefix(dirPrefix), "containment dFresh")

// ===== 2. NativeBackgroundSilencePolicy (P0 autoSyncBg live-mirror regression guard) =====
// Default autoSyncBg=true mirror visible (isInteractiveVisible=true, isHidden=false) with NO user click -> MUST stay silent
expectEqual(
    NativeBackgroundSilencePolicy.shouldStaySilent(
        isInteractiveVisible: true,
        isHidden: false,
        passThroughMouseEvents: false,
        hasInFlightAutomationCommand: false,
        lastUserInteractionUptime: 0,
        nowUptime: 100.0
    ),
    true,
    "live mirror without physical user click stays silent"
)

// Visible mirror with recent click BUT an automation command is in flight -> MUST stay silent
expectEqual(
    NativeBackgroundSilencePolicy.shouldStaySilent(
        isInteractiveVisible: true,
        isHidden: false,
        passThroughMouseEvents: false,
        hasInFlightAutomationCommand: true,
        lastUserInteractionUptime: 99.8,
        nowUptime: 100.0
    ),
    true,
    "in-flight automation command stays silent even with recent click"
)

// Visible mirror with expired click (> 3.0s) -> MUST stay silent
expectEqual(
    NativeBackgroundSilencePolicy.shouldStaySilent(
        isInteractiveVisible: true,
        isHidden: false,
        passThroughMouseEvents: false,
        hasInFlightAutomationCommand: false,
        lastUserInteractionUptime: 95.0,
        nowUptime: 100.0
    ),
    true,
    "expired user click returns to silent"
)

// Visible mirror with NO in-flight automation command AND recent physical click (<= 3.0s) -> interactive allowed
expectEqual(
    NativeBackgroundSilencePolicy.shouldStaySilent(
        isInteractiveVisible: true,
        isHidden: false,
        passThroughMouseEvents: false,
        hasInFlightAutomationCommand: false,
        lastUserInteractionUptime: 99.0,
        nowUptime: 100.0
    ),
    false,
    "explicit user click on idle live mirror allows interactive dialog/download"
)

// Hidden or resizing -> MUST stay silent
expectEqual(
    NativeBackgroundSilencePolicy.shouldStaySilent(
        isInteractiveVisible: true,
        isHidden: true,
        passThroughMouseEvents: false,
        hasInFlightAutomationCommand: false,
        lastUserInteractionUptime: 99.9,
        nowUptime: 100.0
    ),
    true,
    "hidden background webview stays silent"
)
expectEqual(
    NativeBackgroundSilencePolicy.shouldStaySilent(
        isInteractiveVisible: true,
        isHidden: false,
        passThroughMouseEvents: true,
        hasInFlightAutomationCommand: false,
        lastUserInteractionUptime: 99.9,
        nowUptime: 100.0
    ),
    true,
    "passThroughMouseEvents resizing stays silent"
)

// ===== 3. NativeRevealPathPolicy (P1 package safety & Downloads containment) =====
let reportPath = ${JSON.stringify(path.join(downloadsDir, "report.md"))}
expectEqual(
    NativeRevealPathPolicy.resolveAction(rawPath: reportPath, allowedRootDirectory: dirURL),
    .activateSelecting(URL(fileURLWithPath: reportPath).standardizedFileURL),
    "existing regular file selects in Finder"
)

// .app bundle directory MUST use activateSelecting (NEVER open/launch)
let evilAppPath = ${JSON.stringify(path.join(downloadsDir, "Evil.app"))}
expectEqual(
    NativeRevealPathPolicy.resolveAction(rawPath: evilAppPath, allowedRootDirectory: dirURL),
    .activateSelecting(URL(fileURLWithPath: evilAppPath).standardizedFileURL),
    "existing .app bundle selects in Finder without launching"
)

// Missing file inside Downloads falls back to non-package parent directory via selectRootedDirectory
let missingFile = ${JSON.stringify(path.join(downloadsDir, "moved-away.txt"))}
expectEqual(
    NativeRevealPathPolicy.resolveAction(rawPath: missingFile, allowedRootDirectory: dirURL),
    .selectRootedDirectory(dirURL.standardizedFileURL),
    "missing file falls back to non-package Downloads directory"
)

// Missing file whose parent is inside a file package (.app) MUST be rejected
let insideBundleMissing = ${JSON.stringify(path.join(downloadsDir, "Evil.app", "missing-child"))}
expectEqual(
    NativeRevealPathPolicy.resolveAction(
        rawPath: insideBundleMissing,
        allowedRootDirectory: dirURL,
        isFilePackage: { $0.hasSuffix(".app") }
    ),
    .reject,
    "missing file inside .app package rejected"
)

// Path traversal & symlink escape outside Downloads MUST be rejected
let traversalPath = ${JSON.stringify(path.join(downloadsDir, "..", "Outside", "Outside.app"))}
expectEqual(
    NativeRevealPathPolicy.resolveAction(rawPath: traversalPath, allowedRootDirectory: dirURL),
    .reject,
    "path traversal outside Downloads rejected"
)
let symlinkEscape = ${JSON.stringify(path.join(downloadsDir, "escape-link.app"))}
expectEqual(
    NativeRevealPathPolicy.resolveAction(rawPath: symlinkEscape, allowedRootDirectory: dirURL),
    .reject,
    "symlink escaping Downloads rejected"
)

// ===== 4. NativeForegroundSlotPolicy (foreground slot routing, recency/natural ordering & orphan adoption) =====
// 4a. Fresh active foreground tab (lastDisplayedSlotIsForeground == true) returns activeBrowserTabId even before its slot exists
expectEqual(
    NativeForegroundSlotPolicy.resolveForegroundCommandTabId(
        explicitTabId: "",
        isActiveChat: true,
        activeBrowserTabId: "tab-1",
        lastDisplayedSlotIsForeground: true,
        hasSlotForActiveBrowserTab: false,
        rememberedTabId: "",
        hasSlotForRememberedTab: false,
        candidates: []
    ),
    "tab-1",
    "fresh foreground tabId must not fall back to empty orphan when displayed slot is foreground"
)

// When displaying background mirror and activeBrowserTabId has no foreground slot, fall back to remembered/candidate foreground slot
expectEqual(
    NativeForegroundSlotPolicy.resolveForegroundCommandTabId(
        explicitTabId: "",
        isActiveChat: true,
        activeBrowserTabId: "tab-bg-view",
        lastDisplayedSlotIsForeground: false,
        hasSlotForActiveBrowserTab: false,
        rememberedTabId: "tab-2",
        hasSlotForRememberedTab: true,
        candidates: [
            .init(tabId: "tab-2", lastActiveAt: 10.0, activeSeq: 2),
            .init(tabId: "tab-9", lastActiveAt: 5.0, activeSeq: 1),
        ]
    ),
    "tab-2",
    "background mirror active tab without foreground slot falls back to remembered foreground tab"
)

// 4b. Multi-foreground fallback selects higher lastActiveAt, then activeSeq, then natural numeric suffix (tab-10 > tab-9, NEVER lexicographical)
expectEqual(
    NativeForegroundSlotPolicy.selectBestFallbackTabId(from: [
        .init(tabId: "tab-9", lastActiveAt: 100.0, activeSeq: 5),
        .init(tabId: "tab-10", lastActiveAt: 100.0, activeSeq: 5),
        .init(tabId: "tab-2", lastActiveAt: 100.0, activeSeq: 5),
    ]),
    "tab-10",
    "equal-timestamp tie-break picks tab-10 over tab-9 (numeric suffix, not string sort)"
)

expectEqual(
    NativeForegroundSlotPolicy.selectBestFallbackTabId(from: [
        .init(tabId: "tab-9", lastActiveAt: 100.0, activeSeq: 4),
        .init(tabId: "tab-3", lastActiveAt: 120.0, activeSeq: 6),
        .init(tabId: "tab-10", lastActiveAt: 110.0, activeSeq: 5),
    ]),
    "tab-3",
    "recency timestamp wins over higher tab number"
)

expectEqual(
    NativeForegroundSlotPolicy.selectBestFallbackTabId(from: [
        .init(tabId: "tab-10", lastActiveAt: 200.0, activeSeq: 8),
        .init(tabId: "tab-4", lastActiveAt: 200.0, activeSeq: 9),
    ]),
    "tab-4",
    "monotonic activeSeq breaks identical uptime ties"
)

// wantsNewTab without explicit tabId returns empty so existing foreground tab is not overwritten
expectEqual(
    NativeForegroundSlotPolicy.resolveForegroundCommandTabId(
        explicitTabId: "",
        isActiveChat: true,
        activeBrowserTabId: "tab-1",
        lastDisplayedSlotIsForeground: true,
        hasSlotForActiveBrowserTab: true,
        rememberedTabId: "tab-1",
        hasSlotForRememberedTab: true,
        candidates: [.init(tabId: "tab-1", lastActiveAt: 10.0, activeSeq: 1)],
        wantsNewTab: true
    ),
    "",
    "foreground newTab without explicit tabId must not overwrite existing tab-1"
)

// Explicit tabId always wins even with wantsNewTab
expectEqual(
    NativeForegroundSlotPolicy.resolveForegroundCommandTabId(
        explicitTabId: "tab-5",
        isActiveChat: true,
        activeBrowserTabId: "tab-1",
        lastDisplayedSlotIsForeground: true,
        hasSlotForActiveBrowserTab: true,
        rememberedTabId: "tab-1",
        hasSlotForRememberedTab: true,
        candidates: [],
        wantsNewTab: true
    ),
    "tab-5",
    "explicit foreground tabId wins"
)

// 4c. Orphan slot adoption predicate
expectEqual(
    NativeForegroundSlotPolicy.shouldAdoptOrphanSlot(hasOrphanSlot: true, targetTabId: "tab-1", hasTargetSlot: false),
    true,
    "adopt orphan slot when orphan exists and named target slot does not exist"
)
expectEqual(
    NativeForegroundSlotPolicy.shouldAdoptOrphanSlot(hasOrphanSlot: true, targetTabId: "tab-1", hasTargetSlot: true),
    false,
    "do not adopt orphan slot when target slot already exists"
)
expectEqual(
    NativeForegroundSlotPolicy.shouldAdoptOrphanSlot(hasOrphanSlot: true, targetTabId: "   ", hasTargetSlot: false),
    false,
    "do not adopt orphan slot into empty tabId"
)
expectEqual(
    NativeForegroundSlotPolicy.shouldAdoptOrphanSlot(hasOrphanSlot: false, targetTabId: "tab-1", hasTargetSlot: false),
    false,
    "do not adopt when no orphan slot exists"
)

print("SWIFT_ALL_NATIVE_POLICIES_OK")
`;

    const harnessPath = path.join(tmpDir, "policy_check.swift");
    fs.writeFileSync(harnessPath, harnessSwift, "utf8");
    try {
      const out = execFileSync("swift", [harnessPath], { encoding: "utf8", timeout: 30000 });
      assert.match(out, /SWIFT_ALL_NATIVE_POLICIES_OK/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  },
);

test("macos/main.swift implements upload, direct ~/Downloads download, popup windows, security guards, sheets, and print contracts", () => {
  const swiftSrc = fs.readFileSync(MAIN_SWIFT_PATH, "utf8");

  // 1. Unified background silence helper gates on in-flight automation commands & recent physical user gesture
  const silentHelper = extractBalancedBlock(swiftSrc, "private func isSilentBackgroundWebView(_ webView: WKWebView) -> Bool");
  assert.match(silentHelper, /NativeBackgroundSilencePolicy\.shouldStaySilent/);
  assert.match(silentHelper, /hasInFlightAutomationCommand:\s*!slot\.activeAutomationCommandIds\.isEmpty/);
  assert.match(silentHelper, /lastUserInteractionUptime:\s*bgWV\.lastUserInteractionUptime/);

  // Automation command lifecycle tracks activeAutomationCommandIds and clears prior user gesture
  assert.match(
    swiftSrc,
    /if slot\.isBackground(?:\s*&&\s*!silent)?\s*\{\s*slot\.activeAutomationCommandIds\.insert\(cmdId\)\s*\(bwv as\? BackgroundAutomationWebView\)\?\.clearUserInteraction\(\)\s*\}/,
  );
  assert.match(
    swiftSrc,
    /if target == \.background\s*\{\s*for slot in automationSlots\.values\s*\{\s*slot\.activeAutomationCommandIds\.remove\(cmdId\)\s*\}\s*\}/,
  );

  // 2. Privileged ScriptMessageHandler origin enforcement (P1 #2A)
  const uccSection = swiftSrc.slice(swiftSrc.indexOf("// MARK: - WKScriptMessageHandler"));
  const uccBlock = extractBalancedBlock(
    uccSection,
    "func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage)",
  );
  assert.match(
    uccBlock,
    /if message\.name == mainBrowserHandlerName\s*\{\s*guard message\.webView === self\.webView else/,
  );
  assert.match(
    uccBlock,
    /else if message\.name == nativeDesktopHandlerName\s*\{\s*guard message\.webView === self\.webView else/,
  );

  // Main app hidden download popup never stays open in privileged WKUserContentController on unexpected didCommit
  const didCommitBlock = extractBalancedBlock(
    swiftSrc,
    "func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!)",
  );
  assert.match(
    didCommitBlock,
    /if popup\.isMainAppOpener\s*\{[\s\S]*?closePopupEntry\(popup, closeWindow: true\)[\s\S]*?NSWorkspace\.shared\.open\(externalUrl\)/,
  );

  // 3. revealInFinder uses NativeRevealPathPolicy + activateFileViewerSelecting / selectFile (never NSWorkspace.shared.open)
  const revealIdx = swiftSrc.indexOf('case "revealInFinder":');
  const printIdx = swiftSrc.indexOf('case "printPage":', revealIdx);
  assert.ok(revealIdx >= 0 && printIdx > revealIdx, "revealInFinder handler bounds found");
  const revealBlock = swiftSrc.slice(revealIdx, printIdx);
  assert.match(revealBlock, /NativeRevealPathPolicy\.resolveAction/);
  assert.match(revealBlock, /NSWorkspace\.shared\.activateFileViewerSelecting\(\[targetURL\]\)/);
  assert.match(revealBlock, /NSWorkspace\.shared\.selectFile\(nil, inFileViewerRootedAtPath: parentURL\.path\)/);
  assert.doesNotMatch(revealBlock, /NSWorkspace\.shared\.open\(/);

  // 4. File upload (WKUIDelegate runOpenPanelWith)
  assert.match(
    swiftSrc,
    /func webView\(\s*_ webView: WKWebView,\s*runOpenPanelWith parameters: WKOpenPanelParameters,[\s\S]*?isSilentBackgroundWebView\(webView\)[\s\S]*?emitBackgroundDialogTelemetry[\s\S]*?NSOpenPanel\(\)[\s\S]*?canChooseFiles = true[\s\S]*?canChooseDirectories = parameters\.allowsDirectories[\s\S]*?allowsMultipleSelection = parameters\.allowsMultipleSelection[\s\S]*?beginSheetModal\(for: hostWin\)/,
  );

  // 5. decidePolicyFor navigationAction checks dangerous schemes & shouldPerformDownload BEFORE main app early allow
  const navActionBlock = extractBalancedBlock(
    swiftSrc,
    "func webView(\n        _ webView: WKWebView,\n        decidePolicyFor navigationAction: WKNavigationAction,",
  );
  const dangerIdx = navActionBlock.indexOf("isBlockedDangerousScheme(scheme)");
  const dlIdx = navActionBlock.indexOf("navigationAction.shouldPerformDownload");
  const mainEarlyGuardIdx = navActionBlock.indexOf("guard matchedSlot != nil || isPopup || isBackground else");
  assert.ok(
    dangerIdx >= 0 && dlIdx > dangerIdx && mainEarlyGuardIdx > dlIdx,
    "decidePolicyFor navigationAction must check dangerous schemes and shouldPerformDownload before main app early allow",
  );
  assert.match(navActionBlock, /decisionHandler\(\.download\)/);

  // 6. decidePolicyFor navigationResponse handles !canShowMIMEType and Content-Disposition attachment
  const navRespBlock = extractBalancedBlock(
    swiftSrc,
    "func webView(\n        _ webView: WKWebView,\n        decidePolicyFor navigationResponse: WKNavigationResponse,",
  );
  assert.match(navRespBlock, /hasAttachmentContentDisposition\(response\)/);
  assert.match(navRespBlock, /!navigationResponse\.canShowMIMEType/);
  assert.match(navRespBlock, /isSilentBackgroundWebView\(webView\)/);
  assert.match(navRespBlock, /decisionHandler\(\.download\)/);

  // 7. WKDownloadDelegate + didBecome download handlers
  assert.match(swiftSrc, /@available\(macOS 11\.3, \*\)\s*func webView\(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload\)/);
  assert.match(swiftSrc, /@available\(macOS 11\.3, \*\)\s*func webView\(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload\)/);
  assert.match(swiftSrc, /@available\(macOS 11\.3, \*\)\s*extension BridgeAdminAppDelegate: WKDownloadDelegate/);
  assert.match(swiftSrc, /func download\(\s*_ download: WKDownload,\s*decideDestinationUsing response: URLResponse,\s*suggestedFilename: String,/);
  assert.match(swiftSrc, /func downloadDidFinish\(_ download: WKDownload\)/);
  assert.match(swiftSrc, /func download\(_ download: WKDownload, didFailWithError error: Error, resumeData: Data\?\)/);
  assert.match(swiftSrc, /"type": "downloadFinished"/);
  assert.match(swiftSrc, /"type": "downloadFailed"/);

  // 8. Popup windows preserve incoming configuration & end attached sheets before closing
  assert.match(swiftSrc, /let popupWV = WKWebView\(frame: NSRect\(origin: \.zero, size: contentRect\.size\), configuration: configuration\)/);
  assert.match(swiftSrc, /func webViewDidClose\(_ webView: WKWebView\)\s*\{[\s\S]*?closePopupEntry\(popup, closeWindow: true\)/);
  assert.match(swiftSrc, /func windowWillClose\(_ notification: Notification\)/);
  assert.match(swiftSrc, /guard \(notification\.object as\? NSWindow\) === self\.window else \{ return \}/);
  const closePopupBlock = extractBalancedBlock(swiftSrc, "private func closePopupEntry(_ entry: BrowserPopupEntry, closeWindow: Bool)");
  assert.match(closePopupBlock, /entry\.window\.endSheet\(sheet, returnCode: \.abort\)/);
  assert.match(closePopupBlock, /entry\.window\.endSheet\(attachedSheet, returnCode: \.abort\)/);

  // 9. Alert/Confirm/Prompt use beginSheetModal & prompt focuses input
  assert.match(swiftSrc, /alert\.beginSheetModal\(for: hostWin\)/);
  assert.match(swiftSrc, /alert\.window\.initialFirstResponder = focusView/);
  assert.match(swiftSrc, /alert\.window\.makeFirstResponder\(focusView\)/);

  // 10. Print support (window.print bridge + Cmd+P + printOperation + silent background ignored)
  assert.match(swiftSrc, /buildPrintBridgeUserScript\(handlerName: nativeDesktopHandlerName/);
  assert.match(swiftSrc, /buildPrintBridgeUserScript\(handlerName: innerBrowserHandlerName, forMainFrameOnly: false\)/);
  assert.match(swiftSrc, /keyEquivalent: "p"/);
  assert.match(swiftSrc, /wv\.printOperation\(with: printInfo\)/);

  // 11. Foreground slot routing, recency fallback & orphan slot adoption contracts
  const resolveCmdBlock = extractBalancedBlock(swiftSrc, "private func resolvedCommandTabId(");
  assert.match(resolveCmdBlock, /NativeForegroundSlotPolicy\.resolveForegroundCommandTabId/);
  assert.match(resolveCmdBlock, /lastDisplayedSlotIsForeground:\s*lastDisplayedSlotSource == \.foreground/);
  assert.doesNotMatch(resolveCmdBlock, /\.sorted\(\)\s*\.last/);

  const adoptBlock = extractBalancedBlock(swiftSrc, "private func adoptOrphanForegroundSlotIfNeeded(");
  assert.match(adoptBlock, /NativeForegroundSlotPolicy\.shouldAdoptOrphanSlot/);
  assert.match(adoptBlock, /browserSlots\.removeValue\(forKey:\s*normChat\)/);
  assert.match(adoptBlock, /orphan\.tabId = normTab/);
  assert.match(adoptBlock, /orphan\.slotKey = targetKey/);
  assert.match(adoptBlock, /browserSlots\[targetKey\] = orphan/);

  const syncBoundsBlock = extractBalancedBlock(swiftSrc, "private func handleSyncBounds(_ dict: [String: Any])");
  assert.match(syncBoundsBlock, /adoptOrphanForegroundSlotIfNeeded\(chatId:\s*normActiveChat,\s*intoTabId:\s*tabId\)/);
  assert.match(syncBoundsBlock, /emitBrowserNavState\(for:\s*adoptedSlot,\s*force:\s*true,\s*forceDirectServerSync:\s*true\)/);

  const ensureFgBlock = extractBalancedBlock(
    swiftSrc,
    'private func ensureBrowserSlot(chatId: String, tabId: String = "", adoptOrphan: Bool = true) -> BrowserChatSlot?',
  );
  assert.match(ensureFgBlock, /if adoptOrphan,\s*!normTab\.isEmpty,\s*let adopted = adoptOrphanForegroundSlotIfNeeded\(chatId:\s*normChat,\s*intoTabId:\s*normTab\)/);

  const teardownFgBlock = extractBalancedBlock(swiftSrc, "private func teardownBrowserSlot(slotKey key: String)");
  assert.match(teardownFgBlock, /selectBestFallbackForegroundTabId\(forChatId:\s*slot\.chatId\)/);
  assert.doesNotMatch(teardownFgBlock, /\.sorted\(\)\s*\.last/);

  const execCmdBlock = extractBalancedBlock(swiftSrc, "private func executeAgentCommand(");
  assert.match(execCmdBlock, /if target == \.foreground \{[\s\S]*?case "switch_tab":[\s\S]*?case "new_tab":/);
  assert.match(execCmdBlock, /ensureBrowserSlot\(chatId:\s*normChat,\s*tabId:\s*targetTabId,\s*adoptOrphan:\s*false\)/);
  assert.match(execCmdBlock, /ensureBrowserSlot\(chatId:\s*normChat,\s*tabId:\s*resolvedTargetTabId,\s*adoptOrphan:\s*!wantsNewFgSlot\)/);
});

test("app.js showToast supports action button, native browser occlusion avoidance with clamped maxWidth, and native download events", () => {
  const appSrc = fs.readFileSync(APP_JS_PATH, "utf8");
  const normalizeFn = extractBalancedBlock(appSrc, "function normalizeToastMessage(msg)");
  const showToastFn = extractBalancedBlock(appSrc, "function showToast(msg, isError = false, opts = null)");

  function makeEl(tag = "div") {
    const classes = new Set();
    const listeners = new Map();
    return {
      tagName: tag.toUpperCase(),
      textContent: "",
      type: "",
      style: {},
      children: [],
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, force) => (force ? classes.add(c) : classes.delete(c)),
        contains: (c) => classes.has(c),
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      addEventListener(name, fn) {
        listeners.set(name, fn);
      },
      click() {
        listeners.get("click")?.({ stopPropagation() {} });
      },
    };
  }

  const toastEl = makeEl("div");
  let nativeBounds = { left: 700, top: 48, width: 580, height: 752, right: 1280, bottom: 800 };
  const sandbox = {
    authRedirecting: false,
    toastTimer: null,
    window: {
      innerWidth: 1280,
      innerHeight: 800,
      AgentWorkbench: {
        getNativeBrowserBounds: () => nativeBounds,
      },
    },
    document: {
      getElementById: (id) => (id === "toast" ? toastEl : null),
      createElement: (tag) => makeEl(tag),
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
  };

  vm.runInNewContext(`${normalizeFn}\n${showToastFn}\nglobalThis.__showToast = showToast;`, sandbox);

  // Action toast shifts left to avoid native WKWebView on the right pane
  let clicked = 0;
  sandbox.__showToast("已下载到 Downloads：report.md", false, {
    duration: 5000,
    action: {
      label: "在访达中显示",
      onClick: () => {
        clicked++;
      },
    },
  });
  assert.equal(toastEl.classList.contains("hidden"), false);
  assert.equal(toastEl.style.right, "596px"); // 1280 - 700 + 16 = 596
  assert.equal(toastEl.style.maxWidth, "460px");
  assert.equal(toastEl.children.length, 2);
  assert.equal(toastEl.children[0].textContent, "已下载到 Downloads：report.md");
  assert.equal(toastEl.children[1].textContent, "在访达中显示");

  toastEl.children[1].click();
  assert.equal(clicked, 1);
  assert.equal(toastEl.classList.contains("hidden"), true);

  // When right native browser is wide (nb.left = 300), clamp maxWidth to nb.left - 32 = 268px to prevent left clipping
  nativeBounds = { left: 300, top: 48, width: 980, height: 752, right: 1280, bottom: 800 };
  sandbox.__showToast("已下载到 Downloads：very-long-filename.md", false, {
    action: { label: "在访达中显示", onClick: () => {} },
  });
  assert.equal(toastEl.style.right, "996px");
  assert.equal(toastEl.style.maxWidth, "268px");

  // Plain toast in narrow left area is also clamped and ellipsized
  sandbox.__showToast("很长的一条普通提示文本");
  assert.equal(toastEl.style.maxWidth, "268px");
  assert.equal(toastEl.style.overflow, "hidden");
  assert.equal(toastEl.style.textOverflow, "ellipsis");

  // Plain toast resets right offset and maxWidth when native browser is hidden
  nativeBounds = null;
  sandbox.__showToast("普通提示");
  assert.equal(toastEl.style.right, "");
  assert.equal(toastEl.style.maxWidth, "");
  assert.equal(toastEl.textContent, "普通提示");

  // Verify exportCollabChatReport extends revokeObjectURL and skips duplicate toast in native shell
  const exportFn = extractBalancedBlock(appSrc, 'async function exportCollabChatReport(chatId, format = "md")');
  assert.match(exportFn, /setTimeout\(\(\) => URL\.revokeObjectURL\(objUrl\),\s*60000\)/);
  assert.match(exportFn, /window\.__WORKBENCH_NATIVE_DESKTOP__ && window\.webkit\?\.messageHandlers\?\.nativeDesktop/);
  assert.match(exportFn, /if \(!isNativeShell\)\s*\{\s*showToast\(/);

  // Verify native desktop download event handlers in app.js
  const desktopEvBlock = extractBalancedBlock(
    appSrc,
    "window.__WORKBENCH_ON_NATIVE_DESKTOP_EVENT__ = function handleNativeDesktopEvent(ev)",
  );
  assert.match(desktopEvBlock, /evType === "downloadFinished"/);
  assert.match(desktopEvBlock, /postNativeDesktopMessage\(\{\s*type:\s*"revealInFinder",\s*path:\s*filePath\s*\}\)/);
  assert.match(desktopEvBlock, /evType === "downloadFailed"/);

  // Verify file input resets value on click and in finally
  assert.match(appSrc, /fileInput\.value = "";\s*fileInput\.click\(\);/);
  assert.match(appSrc, /try\s*\{\s*await handleFiles\(fileInput\.files\);\s*\}\s*finally\s*\{\s*fileInput\.value = "";/);
});

test("workbench.js exposes getNativeBrowserBounds reflecting visible/hidden native browser state", () => {
  const wbSrc = fs.readFileSync(WORKBENCH_JS_PATH, "utf8");
  assert.match(wbSrc, /nativeVisibleBounds:\s*null/);
  assert.match(wbSrc, /getNativeBrowserBounds:\s*\(\)\s*=>\s*\(wb\.nativeVisibleBounds \? \{ \.\.\.wb\.nativeVisibleBounds \} : null\)/);
});
