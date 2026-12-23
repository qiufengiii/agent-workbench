import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const BUILD_SH_PATH = path.join(ROOT, "macos", "build.sh");
const MAIN_SWIFT_PATH = path.join(ROOT, "macos", "main.swift");
const LOCKED_USE_MARKER_STORE_SWIFT_PATH = path.join(ROOT, "macos", "sources", "LockedUseActiveMarkerStore.swift");
const LOCKED_USE_RELOCK_POLICY_SWIFT_PATH = path.join(ROOT, "macos", "sources", "LockedUseRelockPolicy.swift");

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

function parseBuildShSwiftcArgs(buildShSource) {
  const lines = buildShSource.split(/\r?\n/);
  const startIdx = lines.findIndex((line) => /^\s*swiftc\b/.test(line));
  assert.ok(startIdx >= 0, "swiftc invocation not found in macos/build.sh");

  const collected = [];
  for (let i = startIdx; i < lines.length; i++) {
    const raw = lines[i].trim();
    const continues = raw.endsWith("\\");
    const cleaned = continues ? raw.slice(0, -1).trim() : raw;
    collected.push(cleaned);
    if (!continues) break;
  }

  const joined = collected.join(" ");
  const tokens = joined.match(/"[^"]*"|'[^']*'|\S+/g) || [];
  assert.equal(tokens[0], "swiftc", "first token should be swiftc");

  const flags = [];
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "-o") {
      i += 1; // skip output binary path
      continue;
    }
    if (tok.includes("main.swift") || tok.includes("SWIFT_SOURCES")) {
      continue;
    }
    flags.push(tok.replace(/^["']|["']$/g, ""));
  }
  return flags;
}

function resolveBuildShSwiftSources() {
  const sources = [MAIN_SWIFT_PATH];
  const sourcesDir = path.join(ROOT, "macos", "sources");
  if (fs.existsSync(sourcesDir) && fs.statSync(sourcesDir).isDirectory()) {
    const extra = fs
      .readdirSync(sourcesDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".swift"))
      .map((entry) => entry.name)
      .sort()
      .map((name) => path.join(sourcesDir, name));
    sources.push(...extra);
  }
  return sources;
}

test("macos/build.sh links IOKit framework alongside Cocoa/WebKit/Security/AVFoundation/Speech", () => {
  const buildSrc = fs.readFileSync(BUILD_SH_PATH, "utf8");
  const swiftcArgs = parseBuildShSwiftcArgs(buildSrc);

  const frameworks = [];
  for (let i = 0; i < swiftcArgs.length; i++) {
    if (swiftcArgs[i] === "-framework" && swiftcArgs[i + 1]) {
      frameworks.push(swiftcArgs[i + 1]);
    }
  }

  for (const required of ["Cocoa", "WebKit", "Security", "AVFoundation", "Speech", "IOKit"]) {
    assert.ok(frameworks.includes(required), `macos/build.sh swiftc missing -framework ${required}`);
  }
  assert.ok(swiftcArgs.includes("-swift-version"), "macos/build.sh should specify -swift-version");
  assert.ok(swiftcArgs.includes("5"), "macos/build.sh should target Swift 5");
});

test("macos/main.swift implements remote viewport WS protocol, adaptive JPEG capture, focus gate, input injection, banner, and Soft-Lock curtain", () => {
  const swiftSrc = fs.readFileSync(MAIN_SWIFT_PATH, "utf8");

  // 1. Native imports for IOKit, ImageIO, Accessibility, dynamic symbol loading
  assert.match(swiftSrc, /import IOKit\.pwr_mgt/);
  assert.match(swiftSrc, /import ImageIO/);
  assert.match(swiftSrc, /import ApplicationServices/);
  assert.match(swiftSrc, /import Darwin/);

  // 2. Focus gate release in BackgroundAutomationWebView & UnifiedTitlebarWindow
  const bgWvBlock = extractBalancedBlock(swiftSrc, "private final class BackgroundAutomationWebView: WKWebView");
  assert.match(bgWvBlock, /var isRemoteControlling: Bool = false/);
  assert.match(
    bgWvBlock,
    /func canAcceptUserInitiatedFocus\(in targetWindow: NSWindow\? = nil\) -> Bool\s*\{\s*if isRemoteControlling\s*\{/,
  );
  assert.match(bgWvBlock, /override func acceptsFirstMouse\(for event: NSEvent\?\) -> Bool\s*\{\s*if isRemoteControlling\s*\{\s*return true\s*\}/);
  assert.match(bgWvBlock, /override func hitTest\(_ point: NSPoint\) -> NSView\?\s*\{\s*if isRemoteControlling\s*\{\s*return super\.hitTest\(point\)\s*\}/);

  const winBlock = extractBalancedBlock(swiftSrc, "private final class UnifiedTitlebarWindow: NSWindow");
  assert.match(
    winBlock,
    /if let bgWV = v as\? BackgroundAutomationWebView\s*\{\s*guard bgWV\.canAcceptUserInitiatedFocus\(in: self\) else \{\s*return false\s*\}/,
  );
  assert.doesNotMatch(winBlock, /bgWV\.isRemoteControlling\s*\|\|/);

  // 3. WebSocket client connection & protocol messages
  assert.match(swiftSrc, /URLSessionWebSocketTask/);
  assert.match(swiftSrc, /ws:\/\/127\.0\.0\.1:\\\(adminPort\)\/ws\/native-browser\/stream/);

  const displayStateBlock = extractBalancedBlock(swiftSrc, "private struct RemoteDisplayState: Equatable");
  for (const field of [
    '"type": type',
    '"screenLocked": screenLocked',
    '"displayAsleep": displayAsleep',
    '"softLockActive": softLockActive',
    '"softLockStyle": softLockStyle',
    '"accessibilityGranted": accessibilityGranted',
    '"windowMinimized": windowMinimized',
  ]) {
    assert.ok(displayStateBlock.includes(field), `RemoteDisplayState missing field: ${field}`);
  }

  const streamCtrlBlock = extractBalancedBlock(
    swiftSrc,
    "private final class RemoteViewportStreamController: NSObject, URLSessionWebSocketDelegate",
  );
  assert.match(streamCtrlBlock, /state\.toPayload\(type: "hello"\)/);
  assert.match(streamCtrlBlock, /state\.toPayload\(type: "display_state"\)/);

  // All required Server -> Mac JSON commands
  for (const cmd of [
    'case "start":',
    'case "stop":',
    'case "pause":',
    'case "resume":',
    'case "ack":',
    'case "tap":',
    'case "scroll":',
    'case "insert_text":',
    'case "key":',
    'case "nav":',
    'case "soft_lock":',
  ]) {
    assert.ok(streamCtrlBlock.includes(cmd), `RemoteViewportStreamController missing command handler: ${cmd}`);
  }

  // Binary frame metadata contract fields (14 fields)
  for (const metaField of [
    '"streamId":',
    '"seq":',
    '"width":',
    '"height":',
    '"viewportWidth":',
    '"viewportHeight":',
    '"target":',
    '"tabId":',
    '"url":',
    '"title":',
    '"loading":',
    '"canGoBack":',
    '"canGoForward":',
    '"ts":',
  ]) {
    assert.ok(streamCtrlBlock.includes(metaField), `Binary frame meta missing field: ${metaField}`);
  }

  // On-demand capture engine pre-checks, power management, ImageIO JPEG, FNV-1a, backpressure & burst FPS
  assert.match(streamCtrlBlock, /state: "screen_locked"|"screen_locked"/);
  assert.match(streamCtrlBlock, /"window_minimized"/);
  assert.match(streamCtrlBlock, /"slot_missing"/);
  assert.match(streamCtrlBlock, /"disconnected_by_host"/);
  assert.match(streamCtrlBlock, /IOPMAssertionDeclareUserActivity/);
  assert.match(streamCtrlBlock, /\.idleDisplaySleepDisabled/);
  assert.match(streamCtrlBlock, /snapshotCfg\.snapshotWidth = NSNumber\(value: stream\.maxWidth\)/);
  assert.match(streamCtrlBlock, /snapshotCfg\.afterScreenUpdates = false/);
  assert.match(streamCtrlBlock, /RemoteViewportFrameCodec\.encodeJPEG/);
  assert.match(streamCtrlBlock, /RemoteViewportFrameCodec\.fnv1a64/);
  assert.match(streamCtrlBlock, /RemoteViewportFrameCodec\.encodeBinaryFrame/);

  const codecBlock = extractBalancedBlock(swiftSrc, "internal enum RemoteViewportFrameCodec");
  assert.match(codecBlock, /CGImageDestinationCreateWithData/);
  assert.match(codecBlock, /"public\.jpeg" as CFString/);
  assert.match(codecBlock, /kCGImageDestinationLossyCompressionQuality/);
  assert.match(codecBlock, /maxInFlightFrames: Int = 2/);
  assert.match(codecBlock, /ackWatchdogSeconds: TimeInterval = 2\.5/);
  assert.match(codecBlock, /burstFpsInterval: TimeInterval = 0\.2/);
  assert.match(codecBlock, /idleFpsInterval: TimeInterval = 1\.0/);
  assert.match(codecBlock, /burstDurationSeconds: TimeInterval = 1\.8/);

  // Coordinate conversion rule (AppKit convert, no manual Y-axis subtraction on localPt)
  assert.match(
    streamCtrlBlock,
    /let localPt = NSPoint\(x: clampedNX \* webView\.bounds\.width, y: clampedNY \* webView\.bounds\.height\)\s*let winPt = webView\.convert\(localPt, to: nil\)/,
  );
  assert.match(streamCtrlBlock, /window\.convertPoint\(toScreen: winPt\)/);

  // AppKit input injection & CGEvent fallback with private user-data magic
  assert.match(streamCtrlBlock, /NSEvent\.mouseEvent\(\s*with: \.mouseMoved/);
  assert.match(streamCtrlBlock, /win\.makeFirstResponder\(wv\)/);
  assert.match(streamCtrlBlock, /wv\.mouseDown\(with: downEv\)/);
  assert.match(streamCtrlBlock, /wv\.mouseUp\(with: upEv\)/);
  assert.match(streamCtrlBlock, /wv\.rightMouseDown\(with: downEv\)/);
  assert.match(streamCtrlBlock, /wv\.rightMouseUp\(with: upEv\)/);
  assert.match(streamCtrlBlock, /CGEvent\(\s*scrollWheelEvent2Source:/);
  assert.match(streamCtrlBlock, /wv\.scrollWheel\(with: nsEvent\)/);
  assert.match(streamCtrlBlock, /insertText\(text, replacementRange: notFoundRange\)/);
  assert.match(streamCtrlBlock, /document\.execCommand\('insertText', false, txt\)/);
  assert.match(streamCtrlBlock, /#selector\(NSText\.selectAll\(_:\)\)/);
  assert.match(streamCtrlBlock, /#selector\(NSText\.copy\(_:\)\)/);
  assert.match(streamCtrlBlock, /#selector\(NSText\.paste\(_:\)\)/);
  assert.match(streamCtrlBlock, /#selector\(NSText\.cut\(_:\)\)/);
  assert.match(streamCtrlBlock, /NSEvent\.keyEvent\(/);
  assert.match(streamCtrlBlock, /AXIsProcessTrusted\(\)/);
  assert.match(streamCtrlBlock, /setIntegerValueField\(\.eventSourceUserData, value: REMOTE_CGEVENT_USER_DATA_MAGIC\)/);
  assert.match(streamCtrlBlock, /ev\.post\(tap: \.cghidEventTap\)/);
  assert.match(streamCtrlBlock, /acquireCurtainPassThrough\(\)/);
  assert.match(streamCtrlBlock, /setSoftLockCurtainsPassThrough\(true\)/);
  assert.match(streamCtrlBlock, /releaseHandler\(false\)/);
  assert.match(streamCtrlBlock, /resetSoftLockCurtainsPassThrough\(\)/);

  // P1 #6: captureGeneration race guard & monotonic seq preservation on same-streamId restart
  assert.match(streamCtrlBlock, /var captureGeneration: UInt64/);
  assert.match(streamCtrlBlock, /private var nextCaptureGeneration: UInt64 = 0/);
  assert.match(
    streamCtrlBlock,
    /let preservedSeq: UInt64 = \(activeStream\?\.streamId == resolvedStreamId\) \? \(activeStream\?\.seq \?\? 0\) : 0/,
  );
  assert.match(streamCtrlBlock, /currentStream\.streamId == capturedStreamId,\s*currentStream\.captureGeneration == capturedGeneration/);
  assert.match(streamCtrlBlock, /liveStream\.streamId == capturedStreamId,\s*liveStream\.captureGeneration == capturedGeneration/);

  // P1 #6: weak-box tracking & leak-proof isRemoteControlling reset on early exit / stop() / deinit
  assert.match(streamCtrlBlock, /private final class WeakBackgroundWebViewBox\s*\{\s*weak var webView: BackgroundAutomationWebView\?/);
  assert.match(streamCtrlBlock, /private var remoteControlBoxes: \[ObjectIdentifier: WeakBackgroundWebViewBox\] = \[:\]/);
  assert.match(streamCtrlBlock, /return \{ \[weak self, weak bgWV\] in[\s\S]*?bgWV\.isRemoteControlling = false/);
  const stopMethod = extractBalancedBlock(streamCtrlBlock, "func stop()");
  assert.match(stopMethod, /resetAllRemoteControlStates\(\)/);
  assert.match(stopMethod, /resetSoftLockCurtainsPassThrough\(\)/);
  const deinitBlock = extractBalancedBlock(streamCtrlBlock, "deinit");
  assert.match(deinitBlock, /bgWV\.isRemoteControlling = false/);
  assert.match(deinitBlock, /resetCurtains\(\)/);

  // P2 #9: AppKit cross-origin iframe scroll positions pointer with mouseMoved + convertPoint(toScreen:)
  const scrollMethod = extractBalancedBlock(streamCtrlBlock, "private func handleScrollCommand(_ dict: [String: Any])");
  assert.match(scrollMethod, /NSEvent\.mouseEvent\(\s*with: \.mouseMoved,\s*location: pts\.win/);
  assert.match(scrollMethod, /wv\.mouseMoved\(with: moveEv\)/);
  assert.match(scrollMethod, /win\.convertPoint\(toScreen: pts\.win\)/);
  assert.match(scrollMethod, /cgEvent\.location = liveCgPt/);

  // 4. Host disconnect banner (Calm Monochrome)
  const bannerBlock = extractBalancedBlock(swiftSrc, "private final class RemoteControlBannerView: NSView");
  assert.match(bannerBlock, /手机远程查看\/操控中/);
  assert.match(bannerBlock, /"断开"/);
  assert.match(bannerBlock, /viewDidChangeEffectiveAppearance/);

  // 5. Soft-Lock multi-screen curtain anti-occlusion, mouseMoved tracking, passThroughRefCount & immediate lock closure
  const panelBlock = extractBalancedBlock(swiftSrc, "private final class SoftLockCurtainPanel: NSPanel");
  assert.match(panelBlock, /override var canBecomeKey: Bool \{ false \}/);
  assert.match(panelBlock, /styleMask: \[\.borderless, \.nonactivatingPanel\]/);
  assert.match(panelBlock, /level = \.screenSaver/);
  assert.match(panelBlock, /isOpaque = false/);
  assert.match(panelBlock, /backgroundColor = \.clear/);
  assert.match(panelBlock, /collectionBehavior = \[\.canJoinAllSpaces, \.fullScreenAuxiliary, \.stationary\]/);
  assert.match(panelBlock, /sharingType = \.none/);
  assert.match(panelBlock, /acceptsMouseMovedEvents = true/);

  const contentViewBlock = extractBalancedBlock(swiftSrc, "private final class SoftLockCurtainContentView: NSView");
  assert.match(contentViewBlock, /alphaValue = SoftLockTriggerPolicy\.curtainContainerAlpha/);
  assert.match(contentViewBlock, /远程托管遮罩已开启 · 轻触键鼠立即锁定 Mac/);
  assert.match(contentViewBlock, /Agent Workbench 正在执行受控任务 · 轻触键鼠立即锁定 Mac/);
  assert.match(contentViewBlock, /NSTrackingArea\([\s\S]*?\.activeAlways[\s\S]*?\.mouseMoved/);
  assert.match(contentViewBlock, /override func mouseMoved\(with event: NSEvent\)/);

  const systemLockBlock = extractBalancedBlock(swiftSrc, "private enum SystemScreenLock");
  assert.match(systemLockBlock, /\/System\/Library\/PrivateFrameworks\/login\.framework\/Versions\/Current\/login/);
  assert.match(systemLockBlock, /dlsym\(handle, "SACLockScreenImmediate"\)/);
  assert.match(systemLockBlock, /"\/usr\/bin\/pmset"/);
  assert.match(systemLockBlock, /"displaysleepnow"/);

  const softLockBlock = extractBalancedBlock(swiftSrc, "private final class SoftLockCurtainController");
  assert.match(softLockBlock, /NSWorkspace\.shared\.desktopImageURL\(for: screen\)/);
  assert.match(softLockBlock, /for screen in NSScreen\.screens/);
  assert.match(softLockBlock, /private var passThroughRefCount: Int = 0/);
  assert.match(softLockBlock, /private var shouldIgnoreMouseEventsForPanels: Bool\s*\{\s*mode == \.lockedUse \|\| passThroughRefCount > 0\s*\}/);
  assert.match(softLockBlock, /private func applyPanelsMouseIgnoreState\(\)\s*\{\s*let ignore = shouldIgnoreMouseEventsForPanels\s*for panel in panels\s*\{\s*panel\.ignoresMouseEvents = ignore/);
  assert.match(softLockBlock, /if passThroughRefCount == 1\s*\{\s*applyPanelsMouseIgnoreState\(\)/);
  assert.match(softLockBlock, /if passThroughRefCount == 0\s*\{\s*applyPanelsMouseIgnoreState\(\)/);
  assert.match(softLockBlock, /func resetCurtainsIgnoreMouseEvents\(\)/);
  const teardownCurtainBlock = extractBalancedBlock(softLockBlock, "private func teardownCurtainInfrastructure()");
  assert.match(teardownCurtainBlock, /passThroughRefCount = 0/);
  assert.match(
    softLockBlock,
    /NSApp\.presentationOptions = \[\s*\.hideDock,\s*\.hideMenuBar,\s*\.disableProcessSwitching,\s*\.disableForceQuit,\s*\.disableHideApplication,?\s*\]/,
  );
  assert.match(softLockBlock, /\.idleDisplaySleepDisabled, \.idleSystemSleepDisabled, \.userInitiated, \.latencyCritical/);
  assert.match(softLockBlock, /NSEvent\.addLocalMonitorForEvents/);
  assert.match(softLockBlock, /getIntegerValueField\(\.eventSourceUserData\)/);
  assert.match(softLockBlock, /SoftLockTriggerPolicy\.shouldIgnoreSyntheticEvent/);
  assert.match(
    softLockBlock,
    /if SoftLockTriggerPolicy\.shouldIgnoreSyntheticEvent\(userData: userData\)\s*\{[\s\S]*?initialMouseLocation = NSEvent\.mouseLocation/,
  );
  assert.match(softLockBlock, /SoftLockTriggerPolicy\.shouldTriggerOnMouseMove/);
  // lockedUse mode must NOT register didResignActiveNotification (cua-driver activates other apps)
  assert.match(
    softLockBlock,
    /if mode == \.softLock\s*\{\s*appObservers\.append\([\s\S]*?NSApplication\.didResignActiveNotification[\s\S]*?self\.mode == \.softLock/,
  );
  assert.match(softLockBlock, /NSApplication\.didChangeScreenParametersNotification/);
  assert.match(softLockBlock, /NSApplication\.willTerminateNotification/);
  assert.match(softLockBlock, /SystemScreenLock\.lockImmediately\(\)/);
  // Explicit exit tears down curtain without calling SystemScreenLock.lockImmediately()
  const exitMethod = extractBalancedBlock(softLockBlock, "func exit(notify: Bool = true)");
  assert.doesNotMatch(exitMethod, /SystemScreenLock\.lockImmediately|performImmediateSystemLock/);

  // 6. Menu bar entries & nativeBrowser JS bridge actions
  assert.match(swiftSrc, /进入远程托管遮罩（纯黑）/);
  assert.match(swiftSrc, /进入远程托管遮罩（壁纸）/);
  assert.match(swiftSrc, /func windowDidMiniaturize\(_ notification: Notification\)/);

  const handleBridgeBlock = extractBalancedBlock(swiftSrc, "private func handleNativeBrowserMessage(_ dict: [String: Any])");
  for (const bridgeAction of [
    'case "enterSoftLock":',
    'case "exitSoftLock":',
    'case "lockMacNow":',
    'case "disconnectRemoteStream":',
  ]) {
    assert.ok(handleBridgeBlock.includes(bridgeAction), `nativeBrowser bridge missing action: ${bridgeAction}`);
  }
});

test(
  "Swift runtime checks: RemoteViewportFrameCodec binary framing/JPEG/FNV-1a and SoftLockTriggerPolicy",
  { skip: process.platform !== "darwin" },
  () => {
    const swiftSrc = fs.readFileSync(MAIN_SWIFT_PATH, "utf8");
    const magicLineMatch = swiftSrc.match(/internal let REMOTE_CGEVENT_USER_DATA_MAGIC:[^\n]+/);
    assert.ok(magicLineMatch, "REMOTE_CGEVENT_USER_DATA_MAGIC declaration found");
    const codecSrc = extractBalancedBlock(swiftSrc, "internal enum RemoteViewportFrameCodec");
    const softLockPolicySrc = extractBalancedBlock(swiftSrc, "internal enum SoftLockTriggerPolicy");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-swift-remote-browser-"));
    const harnessPath = path.join(tmpDir, "remote_policy_check.swift");

    const harnessSwift = `
import Cocoa
import CoreGraphics
import Foundation
import ImageIO

${magicLineMatch[0]}

${codecSrc}

${softLockPolicySrc}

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

// 1. Parameter clamping
expectEqual(RemoteViewportFrameCodec.clampMaxWidth(nil), 960, "default maxWidth")
expectEqual(RemoteViewportFrameCodec.clampMaxWidth(0), 960, "zero maxWidth -> default")
expectEqual(RemoteViewportFrameCodec.clampMaxWidth(200), 360, "clamp low maxWidth")
expectEqual(RemoteViewportFrameCodec.clampMaxWidth(1920), 1280, "clamp high maxWidth")
expectEqual(RemoteViewportFrameCodec.clampMaxWidth(720), 720, "in-range maxWidth")

expectEqual(RemoteViewportFrameCodec.clampQuality(nil), 0.68, "default quality")
expectEqual(RemoteViewportFrameCodec.clampQuality(0.1), 0.25, "clamp low quality")
expectEqual(RemoteViewportFrameCodec.clampQuality(1.0), 0.95, "clamp high quality")
expectEqual(RemoteViewportFrameCodec.clampQuality(75.0), 0.75, "percent quality normalized")

// 2. Standard 64-bit FNV-1a test vectors
expectEqual(RemoteViewportFrameCodec.fnv1a64(Data()), 0xcbf29ce484222325, "fnv1a empty")
expectEqual(RemoteViewportFrameCodec.fnv1a64(Data("hello".utf8)), 0xa430d84680aabd0b, "fnv1a hello")
expectTrue(
    RemoteViewportFrameCodec.fnv1a64(Data("frame-a".utf8)) != RemoteViewportFrameCodec.fnv1a64(Data("frame-b".utf8)),
    "distinct frames produce distinct hashes"
)

// 3. Binary packet layout: [4B UInt32BE metaLen][UTF-8 JSON meta][raw JPEG bytes]
let sampleMeta = Data(#"{"streamId":"s1","seq":7,"width":64,"height":48}"#.utf8)
let sampleJpeg = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0xFF, 0xD9])
let packet = RemoteViewportFrameCodec.encodeBinaryFrame(metaJSON: sampleMeta, jpegData: sampleJpeg)
expectEqual(packet.count, 4 + sampleMeta.count + sampleJpeg.count, "packet total byte length")
expectEqual(packet[0], 0, "BE byte 0")
expectEqual(packet[1], 0, "BE byte 1")
expectEqual(packet[2], 0, "BE byte 2")
expectEqual(packet[3], UInt8(sampleMeta.count), "BE byte 3")
let decoded = RemoteViewportFrameCodec.decodeBinaryFrame(packet)
expectTrue(decoded != nil, "decode succeeds")
expectEqual(decoded!.metaJSON, sampleMeta, "decoded meta matches byte-for-byte")
expectEqual(decoded!.jpegData, sampleJpeg, "decoded jpeg matches byte-for-byte")
expectTrue(RemoteViewportFrameCodec.decodeBinaryFrame(Data([0x00, 0x01])) == nil, "truncated header rejected")
expectTrue(RemoteViewportFrameCodec.decodeBinaryFrame(Data([0x00, 0x00, 0x00, 0x20, 0x7B])) == nil, "truncated body rejected")

// 4. In-memory ImageIO JPEG encoding (no disk I/O)
let colorSpace = CGColorSpaceCreateDeviceRGB()
guard let ctx = CGContext(
    data: nil,
    width: 64,
    height: 48,
    bitsPerComponent: 8,
    bytesPerRow: 64 * 4,
    space: colorSpace,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
) else {
    fputs("FAIL [CGContext init]\\n", stderr)
    exit(1)
}
ctx.setFillColor(CGColor(red: 0.15, green: 0.35, blue: 0.65, alpha: 1.0))
ctx.fill(CGRect(x: 0, y: 0, width: 64, height: 48))
guard let cgImg = ctx.makeImage(),
      let encoded = RemoteViewportFrameCodec.encodeJPEG(from: cgImg, quality: 0.72) else {
    fputs("FAIL [encodeJPEG]\\n", stderr)
    exit(1)
}
expectEqual(encoded.width, 64, "jpeg width")
expectEqual(encoded.height, 48, "jpeg height")
expectTrue(encoded.data.count > 100, "jpeg non-empty")
expectEqual(encoded.data[0], 0xFF, "jpeg SOI byte 0")
expectEqual(encoded.data[1], 0xD8, "jpeg SOI byte 1")
expectEqual(encoded.data[encoded.data.count - 2], 0xFF, "jpeg EOI byte -2")
expectEqual(encoded.data[encoded.data.count - 1], 0xD9, "jpeg EOI byte -1")

// Deterministic hash on identical frame re-encode
let encoded2 = RemoteViewportFrameCodec.encodeJPEG(from: cgImg, quality: 0.72)!
expectEqual(
    RemoteViewportFrameCodec.fnv1a64(encoded.data),
    RemoteViewportFrameCodec.fnv1a64(encoded2.data),
    "identical image produces identical FNV-1a hash"
)

// 5. SoftLockTriggerPolicy
expectEqual(SoftLockTriggerPolicy.curtainContainerAlpha, 0.995, "anti-occlusion alpha = 0.995")
expectEqual(SoftLockTriggerPolicy.normalizeStyle(nil), "black", "default soft-lock style")
expectEqual(SoftLockTriggerPolicy.normalizeStyle("WALLPAPER "), "wallpaper", "wallpaper style normalized")
expectEqual(SoftLockTriggerPolicy.normalizeStyle("unknown"), "black", "unknown style -> black")
expectEqual(SoftLockTriggerPolicy.clampAutoLockMinutes(nil), 120, "default autoLockMinutes = 120")
expectEqual(SoftLockTriggerPolicy.clampAutoLockMinutes(0), 120, "zero autoLockMinutes -> default 120")
expectEqual(SoftLockTriggerPolicy.clampAutoLockMinutes(5), 5, "custom autoLockMinutes")
expectEqual(SoftLockTriggerPolicy.clampAutoLockMinutes(9999), 1440, "clamp high autoLockMinutes")

expectTrue(
    SoftLockTriggerPolicy.shouldIgnoreSyntheticEvent(userData: REMOTE_CGEVENT_USER_DATA_MAGIC),
    "private magic synthetic event ignored"
)
expectTrue(
    !SoftLockTriggerPolicy.shouldIgnoreSyntheticEvent(userData: 0),
    "normal physical event not ignored"
)
expectTrue(
    !SoftLockTriggerPolicy.shouldIgnoreSyntheticEvent(userData: REMOTE_CGEVENT_USER_DATA_MAGIC ^ 1),
    "wrong magic not ignored"
)

let origin = NSPoint(x: 500, y: 500)
expectEqual(
    SoftLockTriggerPolicy.shouldTriggerOnMouseMove(initial: origin, current: NSPoint(x: 512, y: 500)),
    false,
    "exactly 12pt displacement does not trigger lock"
)
expectEqual(
    SoftLockTriggerPolicy.shouldTriggerOnMouseMove(initial: origin, current: NSPoint(x: 508, y: 508)),
    false,
    "11.31pt diagonal displacement does not trigger lock"
)
expectEqual(
    SoftLockTriggerPolicy.shouldTriggerOnMouseMove(initial: origin, current: NSPoint(x: 512.1, y: 500)),
    true,
    ">12pt displacement triggers lock"
)
expectEqual(
    SoftLockTriggerPolicy.shouldTriggerOnMouseMove(initial: origin, current: NSPoint(x: 509, y: 509)),
    true,
    "12.73pt diagonal displacement triggers lock"
)

print("SWIFT_REMOTE_BROWSER_POLICIES_OK")
`;

    fs.writeFileSync(harnessPath, harnessSwift, "utf8");
    try {
      const out = execFileSync("swift", [harnessPath], { encoding: "utf8", timeout: 30000 });
      assert.match(out, /SWIFT_REMOTE_BROWSER_POLICIES_OK/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  },
);

test("macos/main.swift LockedUseTicketBroker allows official Apple XPC helpers, raises curtain before allow, and triggers loginwindow via CGEventPost", () => {
  const swiftSrc = fs.readFileSync(MAIN_SWIFT_PATH, "utf8");

  const brokerBlock = extractBalancedBlock(swiftSrc, "private final class LockedUseTicketBroker");
  const reqMatch = brokerBlock.match(/static let applePeerRequirementString = "((?:[^"\\]|\\.)*)"/);
  assert.ok(reqMatch, "applePeerRequirementString literal not found in LockedUseTicketBroker");

  const reqString = reqMatch[1].replace(/\\"/g, '"');
  assert.match(reqString, /^anchor apple and \(.+\)$/, "requirement must be wrapped in anchor apple and (...)");

  const innerClause = reqString.slice("anchor apple and (".length, -1);
  const allowedIdentifiers = innerClause.split(/\s+or\s+/).map((part) => {
    const idMatch = part.trim().match(/^identifier "([^"]+)"$/);
    assert.ok(idMatch, `Unexpected peer requirement clause: ${part}`);
    return idMatch[1];
  });

  for (const requiredId of [
    "com.apple.SecurityAgent",
    "com.apple.authorizationhost",
    "com.apple.authorizationhosthelper.arm64",
    "com.apple.authorizationhosthelper.x86_64",
    "com.apple.SecurityAgentHelper.arm64",
    "com.apple.SecurityAgentHelper.x86_64",
    "com.apple.authd",
  ]) {
    assert.ok(
      allowedIdentifiers.includes(requiredId),
      `applePeerRequirementString missing official Apple identifier: ${requiredId}`,
    );
  }

  // Diagnostic logging on peer verification failure (pid + read-only kSecCodeInfoIdentifier)
  assert.match(brokerBlock, /LOCAL_PEERPID/);
  assert.match(brokerBlock, /kSecCodeInfoIdentifier/);
  assert.match(brokerBlock, /pid=\\\(pidLabel\), id=\\\(identifier\)/);

  // Ticket pre-allow hook and thread-safe unconsumed ticket query
  assert.match(brokerBlock, /var onBeforeTicketAllow: \(\(\) -> Void\)\?/);
  assert.match(brokerBlock, /func hasActiveUnconsumedTicket\(\) -> Bool/);
  const handleClientBlock = extractBalancedBlock(brokerBlock, "private func handleClient(_ clientFd: Int32)");
  const consumeIdx = handleClientBlock.indexOf("consumeTicket(");
  const hookGuardIdx = handleClientBlock.indexOf("if decision.allow");
  const hookCallIdx = handleClientBlock.indexOf("onBeforeTicketAllow");
  const writeRespIdx = handleClientBlock.indexOf("writeResponse(", consumeIdx);
  assert.ok(consumeIdx >= 0, "handleClient should call consumeTicket");
  assert.ok(hookGuardIdx > consumeIdx, "onBeforeTicketAllow must run after consumeTicket");
  assert.ok(hookCallIdx > hookGuardIdx, "onBeforeTicketAllow must be guarded by decision.allow");
  assert.ok(writeRespIdx > hookCallIdx, "onBeforeTicketAllow must run before writeResponse");

  // LockScreenGuardian must NOT self-call AuthorizationCopyRights / consume its own ticket
  const guardianBlock = extractBalancedBlock(swiftSrc, "private final class LockScreenGuardian");
  assert.doesNotMatch(guardianBlock, /invokeSystemScreensaverAuthorization/);
  assert.doesNotMatch(guardianBlock, /AuthorizationCopyRights/);
  assert.doesNotMatch(guardianBlock, /AuthorizationCreate/);
  assert.doesNotMatch(guardianBlock, /AuthorizationFree/);

  // Curtain must be raised in onBeforeTicketAllow (<=40ms semaphore) and completeUnlockSuccess fallback, not before ticket consumption
  assert.match(guardianBlock, /broker\.onBeforeTicketAllow = \{/);
  const requestUnlockBlock = extractBalancedBlock(guardianBlock, "private func requestUnlock(");
  assert.doesNotMatch(requestUnlockBlock, /curtainController\.enterLockedUse/);
  assert.match(requestUnlockBlock, /acquirePowerAssertions\(\)/);
  assert.match(requestUnlockBlock, /ensureVirtualDisplayIfNeeded\(\)/);
  assert.match(requestUnlockBlock, /broker\.issueTicket\(/);
  assert.match(requestUnlockBlock, /scheduleLoginWindowUnlockTriggerSequence\(generation: gen\)/);

  const preAllowBlock = extractBalancedBlock(guardianBlock, "private func raiseCurtainBeforeTicketAllow()");
  assert.match(preAllowBlock, /DispatchSemaphore\(value: 0\)/);
  assert.match(preAllowBlock, /DispatchQueue\.main\.async/);
  assert.match(preAllowBlock, /\.milliseconds\(40\)/);
  assert.match(preAllowBlock, /ensureLockedUseCurtainEntered\(style: self\.activeCurtainStyle\)/);

  const completeUnlockBlock = extractBalancedBlock(guardianBlock, "private func completeUnlockSuccess(generation: UInt64)");
  assert.match(completeUnlockBlock, /ensureLockedUseCurtainEntered\(style: activeCurtainStyle\)/);
  assert.match(completeUnlockBlock, /curtainController\.armPhysicalInput\(\)/);

  // Public CGEventPost trigger sequence tagged with remoteCGEventUserDataMagic
  const postKeyBlock = extractBalancedBlock(
    guardianBlock,
    "private func postSyntheticUnlockKeyTap(keyCode: CGKeyCode, step: String) -> Bool",
  );
  assert.match(postKeyBlock, /CGEvent\(keyboardEventSource: source, virtualKey: keyCode, keyDown: true\)/);
  assert.match(postKeyBlock, /CGEvent\(keyboardEventSource: source, virtualKey: keyCode, keyDown: false\)/);
  assert.match(postKeyBlock, /SoftLockTriggerPolicy\.remoteCGEventUserDataMagic/);
  assert.match(postKeyBlock, /keyDown\.post\(tap: \.cghidEventTap\)/);
  assert.match(postKeyBlock, /keyUp\.post\(tap: \.cghidEventTap\)/);

  const canRunStepBlock = extractBalancedBlock(
    guardianBlock,
    "private func canRunUnlockTriggerStep(generation gen: UInt64, step: String) -> Bool",
  );
  assert.match(canRunStepBlock, /AXIsProcessTrusted\(\)/);
  assert.match(canRunStepBlock, /broker\.hasActiveUnconsumedTicket\(\)/);
  assert.match(canRunStepBlock, /step=\\\(step\)/);
  assert.match(canRunStepBlock, /axTrusted=\\\(axTrusted\)/);
  assert.match(canRunStepBlock, /hasPendingTicket=/);

  const scheduleBlock = extractBalancedBlock(
    guardianBlock,
    "private func scheduleLoginWindowUnlockTriggerSequence(generation gen: UInt64)",
  );
  assert.match(scheduleBlock, /accessibilityGranted=\\\(axTrusted\)/);
  assert.match(scheduleBlock, /delay: 0\.15/);
  assert.match(scheduleBlock, /delay: 0\.55/);
  assert.match(scheduleBlock, /delay: 1\.10/);
  assert.match(scheduleBlock, /delay: 0\.10/);
  assert.match(scheduleBlock, /CGKeyCode\(kVK_Return\)/);
  assert.match(scheduleBlock, /CGKeyCode\(kVK_Space\)/);

  const cancelWaitersBlock = extractBalancedBlock(guardianBlock, "private func cancelUnlockWaiters()");
  assert.match(cancelWaitersBlock, /triggerWorkItems/);

  if (process.platform === "darwin") {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-swift-locked-use-req-"));
    const harnessPath = path.join(tmpDir, "req_check.swift");
    const swiftLiteral = JSON.stringify(reqString);
    fs.writeFileSync(
      harnessPath,
      `
import Foundation
import Security

let reqString = ${swiftLiteral}
var req: SecRequirement?
let status = SecRequirementCreateWithString(reqString as CFString, [], &req)
guard status == errSecSuccess, req != nil else {
    fputs("FAIL [SecRequirementCreateWithString] status=\\(status)\\n", stderr)
    exit(1)
}
print("SWIFT_LOCKED_USE_REQ_OK")
`,
      "utf8",
    );
    try {
      const out = execFileSync("swift", [harnessPath], { encoding: "utf8", timeout: 30000 });
      assert.match(out, /SWIFT_LOCKED_USE_REQ_OK/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test("macos/main.swift hardens Locked Use auto-relock across exit, signals, retries, late tickets, WS disconnect, and exitSoftLock", () => {
  const swiftSrc = fs.readFileSync(MAIN_SWIFT_PATH, "utf8");

  // 0. SystemScreenLock helpers & fallback on non-zero SACLockScreenImmediate return
  const systemLockBlock = extractBalancedBlock(swiftSrc, "private enum SystemScreenLock");
  assert.match(systemLockBlock, /static func currentSessionUUID\(\) -> String\?/);
  assert.match(systemLockBlock, /CGSSessionUniqueSessionUUID/);
  assert.match(systemLockBlock, /static func invokeSACLockScreenImmediate\(\) -> Bool/);
  assert.match(systemLockBlock, /return fn\(\) == 0/);
  assert.match(systemLockBlock, /static func triggerDisplaySleepFallback\(\)/);
  assert.match(systemLockBlock, /if invokeSACLockScreenImmediate\(\) \{\s*return\s*\}\s*triggerDisplaySleepFallback\(\)/);

  // 1. Exit & SIGTERM/SIGINT mandatory relock + early startup recovery
  const appLaunchBlock = extractBalancedBlock(
    swiftSrc,
    "func applicationDidFinishLaunching(_ notification: Notification)",
  );
  assert.match(appLaunchBlock, /_ = ensureLockScreenGuardian\(\)/);
  assert.match(appLaunchBlock, /setupTerminationSignalHandlers\(\)/);

  const appTerminateBlock = extractBalancedBlock(
    swiftSrc,
    "func applicationWillTerminate(_ notification: Notification)",
  );
  const shutdownIdx = appTerminateBlock.indexOf('lockScreenGuardian?.shutdown(reason: "app_will_terminate")');
  const curtainExitIdx = appTerminateBlock.indexOf("softLockCurtainController?.exit(notify: false)");
  assert.ok(shutdownIdx >= 0, "applicationWillTerminate must call lockScreenGuardian?.shutdown");
  assert.ok(curtainExitIdx > shutdownIdx, "guardian shutdown must precede curtain exit on termination");
  assert.match(appTerminateBlock, /if softLockCurtainController\?\.mode != \.lockedUse/);
  assert.match(appTerminateBlock, /cancelTerminationSignalHandlers\(\)/);

  const signalSetupBlock = extractBalancedBlock(swiftSrc, "private func setupTerminationSignalHandlers()");
  assert.match(signalSetupBlock, /\[SIGTERM, SIGINT\]/);
  assert.match(signalSetupBlock, /signal\(sig, SIG_IGN\)/);
  assert.match(signalSetupBlock, /DispatchSource\.makeSignalSource\(signal: sig, queue: terminationSignalQueue\)/);

  const signalHandleBlock = extractBalancedBlock(
    swiftSrc,
    "private func handleTerminationSignal(_ sig: Int32, guardian: LockScreenGuardian?)",
  );
  assert.match(signalHandleBlock, /guardian\.emergencyRelockForTermination\(reason: reason\)/);
  assert.match(signalHandleBlock, /Darwin\._exit\(128 \+ sig\)/);

  const softLockBlock = extractBalancedBlock(swiftSrc, "private final class SoftLockCurtainController");
  assert.match(
    softLockBlock,
    /NSApplication\.willTerminateNotification[\s\S]*?guard let self = self, self\.mode != \.lockedUse else \{ return \}/,
  );

  // 2. Persistent active marker store & relock policy contracts
  const markerStoreSrc = fs.readFileSync(LOCKED_USE_MARKER_STORE_SWIFT_PATH, "utf8");
  const markerStoreBlock = extractBalancedBlock(markerStoreSrc, "internal enum LockedUseActiveMarkerStore");
  assert.match(markerStoreBlock, /static let fileName = "locked-use-active\.json"/);
  assert.match(markerStoreBlock, /Darwin\.rename\(tmpPath, path\)/);
  for (const key of [
    '"v": marker.v',
    '"active": marker.active',
    '"source": marker.source',
    '"leaseId": marker.leaseId',
    '"reason": marker.reason',
    '"sessionUuid": marker.sessionUuid',
    '"pid": marker.pid',
    '"ticketConsumed": marker.ticketConsumed',
    '"unlockedAt":',
    '"updatedAt": marker.updatedAt',
  ]) {
    assert.ok(markerStoreBlock.includes(key), `LockedUseActiveMarkerStore missing field: ${key}`);
  }

  const guardianBlock = extractBalancedBlock(swiftSrc, "private final class LockScreenGuardian");
  assert.match(guardianBlock, /private let stateDir: String/);
  assert.match(guardianBlock, /LockedUseActiveMarkerStore\.markerPath\(stateDir: stateDir\)/);
  assert.match(guardianBlock, /performStartupRecoveryIfNeeded\(\)/);
  assert.match(guardianBlock, /relock\(reason: "startup_recovery_stale_marker", requestId: nil\)/);
  assert.match(guardianBlock, /func emergencyRelockForTermination\(/);
  assert.match(guardianBlock, /func needsMandatoryRelockForShutdown\(\) -> Bool/);
  assert.match(guardianBlock, /state == \.active \|\| state == \.relocking \|\| \(curtainController\.isActive && curtainController\.mode == \.lockedUse\)/);

  const statePayloadBlock = extractBalancedBlock(
    guardianBlock,
    "func statePayload(forceKeychainRefresh: Bool = false) -> [String: Any]",
  );
  assert.match(statePayloadBlock, /"sessionUuid": sessionUuid/);
  assert.match(statePayloadBlock, /"ticketConsumed": ticketConsumed/);
  assert.match(statePayloadBlock, /SystemScreenLock\.currentSessionUUID\(\) \?\? ""/);
  assert.match(statePayloadBlock, /currentTicketConsumedStatus\(\)/);

  const emitResultBlock = extractBalancedBlock(
    guardianBlock,
    "private func emitResult(requestId: String, ok: Bool, code: String, error: String?)",
  );
  assert.match(emitResultBlock, /"sessionUuid": SystemScreenLock\.currentSessionUUID\(\) \?\? ""/);
  assert.match(emitResultBlock, /"ticketConsumed": currentTicketConsumedStatus\(\)/);

  const guardianShutdownBlock = extractBalancedBlock(guardianBlock, 'func shutdown(reason: String = "shutdown")');
  assert.match(guardianShutdownBlock, /emergencyRelockForTermination\(reason: reason\)/);
  assert.match(guardianShutdownBlock, /if !mustPreserveCurtainAndMarker/);

  // 3. Relock verification & retry loop (keep curtain/marker until confirmed locked)
  const relockBlock = extractBalancedBlock(guardianBlock, "func relock(reason: String, requestId: String?)");
  assert.doesNotMatch(relockBlock, /curtainController\.exit\(/);
  assert.doesNotMatch(relockBlock, /removeActiveMarker\(/);
  assert.match(relockBlock, /state = \.relocking/);
  assert.match(relockBlock, /scheduleRelockVerificationLoop\(relockGen: relockGen, reason: reason\)/);

  const verifyLoopBlock = extractBalancedBlock(
    guardianBlock,
    "private func scheduleRelockVerificationLoop(relockGen: UInt64, reason: String)",
  );
  assert.match(verifyLoopBlock, /SystemScreenLock\.isSessionScreenLocked\(\) == true/);
  assert.match(verifyLoopBlock, /finalizeRelockSuccess\(relockGen: relockGen, reason: reason\)/);
  assert.match(verifyLoopBlock, /SystemScreenLock\.invokeSACLockScreenImmediate\(\)/);
  assert.match(verifyLoopBlock, /SystemScreenLock\.triggerDisplaySleepFallback\(\)/);
  assert.match(verifyLoopBlock, /handleRelockVerificationFailed\(relockGen: relockGen, reason: reason\)/);

  const finalizeBlock = extractBalancedBlock(
    guardianBlock,
    "private func finalizeRelockSuccess(relockGen: UInt64, reason: String)",
  );
  assert.match(finalizeBlock, /removeActiveMarker\(\)/);
  assert.match(finalizeBlock, /curtainController\.exit\(notify: false\)/);
  assert.match(finalizeBlock, /state = \.idle/);
  assert.match(finalizeBlock, /code: "relocked"/);

  const failedRelockBlock = extractBalancedBlock(
    guardianBlock,
    "private func handleRelockVerificationFailed(relockGen: UInt64, reason: String)",
  );
  assert.doesNotMatch(failedRelockBlock, /removeActiveMarker\(/);
  assert.doesNotMatch(failedRelockBlock, /curtainController\.exit\(/);
  assert.match(failedRelockBlock, /state = \.error/);
  assert.match(failedRelockBlock, /code: "relock_verification_failed"/);

  const screenLockedBlock = extractBalancedBlock(guardianBlock, "func handleScreenLocked()");
  assert.match(screenLockedBlock, /if currentState == \.relocking/);
  assert.match(screenLockedBlock, /verifiedLocked = \(SystemScreenLock\.isSessionScreenLocked\(\) == true\)/);
  assert.match(screenLockedBlock, /hadMarker = hasActiveRecoveryMarkerForCurrentSession\(\)/);
  assert.match(screenLockedBlock, /removeActiveMarker\(\)/);

  // 4. 5s unlock timeout & late ticket consumption race closure
  const brokerBlock = extractBalancedBlock(swiftSrc, "private final class LockedUseTicketBroker");
  assert.match(brokerBlock, /private var lastConsumedTicketId: String\?/);
  assert.match(brokerBlock, /private var lastConsumedTicketAtUptime: TimeInterval\?/);
  assert.match(brokerBlock, /func revokeTicketsAndCheckConsumed\(ticketId: String\?, reason: String\) -> Bool/);
  assert.match(brokerBlock, /func clearLastConsumedTicketIfMatches\(ticketId: String\?\)/);
  assert.match(brokerBlock, /func hasRecentlyConsumedTicket\(withinSeconds window: TimeInterval\) -> Bool/);
  const brokerHandleClientBlock = extractBalancedBlock(brokerBlock, "private func handleClient(_ clientFd: Int32)");
  assert.match(brokerHandleClientBlock, /!enabled \|\| activeTicket\?\.ticketId != decision\.ticketId/);
  assert.match(brokerHandleClientBlock, /finalAllow = false/);

  const requestUnlockBlock = extractBalancedBlock(guardianBlock, "private func requestUnlock(");
  assert.match(requestUnlockBlock, /persistActiveMarker\([\s\S]*?ticketConsumed: false/);
  assert.match(requestUnlockBlock, /LockedUseRelockPolicy\.shouldRejectUnlockWhileUnlocked\(/);
  assert.match(requestUnlockBlock, /code: "relock_required"/);
  assert.match(requestUnlockBlock, /lastRelockFailed: lastRelockFailed/);

  const preAllowBlock = extractBalancedBlock(guardianBlock, "private func raiseCurtainBeforeTicketAllow()");
  assert.match(preAllowBlock, /_consumedTicketForGeneration = capturedGen/);
  assert.match(preAllowBlock, /_lastConsumedTicketAtUptime = ProcessInfo\.processInfo\.systemUptime/);
  assert.match(preAllowBlock, /persistActiveMarker\([\s\S]*?ticketConsumed: true/);
  assert.match(preAllowBlock, /relock\(reason: "late_unlock_after_timeout", requestId: nil\)/);

  const failUnlockBlock = extractBalancedBlock(
    guardianBlock,
    "private func failUnlock(generation: UInt64, code: String, error: String)",
  );
  assert.match(failUnlockBlock, /broker\.revokeTicketsAndCheckConsumed\(/);
  assert.match(failUnlockBlock, /LockedUseRelockPolicy\.shouldForceRelockOnFailUnlock\(/);
  assert.match(failUnlockBlock, /relock\(reason: "late_unlock_after_timeout", requestId: nil\)/);

  const screenUnlockedBlock = extractBalancedBlock(guardianBlock, "func handleScreenUnlocked()");
  assert.match(screenUnlockedBlock, /if currentState == \.relocking/);
  assert.match(screenUnlockedBlock, /LockedUseRelockPolicy\.shouldForceRelockOnLateUnlock\(/);
  assert.match(screenUnlockedBlock, /relock\(reason: "late_unlock_after_consumed_ticket", requestId: nil\)/);

  // 5. Backend WS disconnect 15s grace auto-relock
  const streamCtrlBlock = extractBalancedBlock(
    swiftSrc,
    "private final class RemoteViewportStreamController: NSObject, URLSessionWebSocketDelegate",
  );
  assert.match(streamCtrlBlock, /private let onConnectionStateChanged: \(_ connected: Bool\) -> Void/);
  assert.match(streamCtrlBlock, /private var lastNotifiedConnected: Bool\?/);
  assert.match(streamCtrlBlock, /notifyConnectionStateChanged\(true\)/);
  assert.match(streamCtrlBlock, /notifyConnectionStateChanged\(false\)/);

  const wsHandlerBlock = extractBalancedBlock(guardianBlock, "func handleBackendConnectionChanged(connected: Bool)");
  assert.match(wsHandlerBlock, /cancelWsDisconnectRelockTimer\(\)/);
  assert.match(wsHandlerBlock, /scheduleWsDisconnectRelockTimerIfNeeded\(\)/);
  assert.match(guardianBlock, /wsDisconnectRelockGraceSeconds: TimeInterval = LockedUseRelockPolicy\.wsDisconnectRelockGraceSeconds/);
  assert.match(guardianBlock, /relock\(reason: "backend_ws_disconnected", requestId: nil\)/);

  assert.match(
    swiftSrc,
    /stateDir: stateDir,[\s\S]*?onConnectionStateChanged: \{ \[weak self\] connected in\s*self\?\.lockScreenGuardian\?\.handleBackendConnectionChanged\(connected: connected\)\s*\}/,
  );

  // 6. Block exitSoftLock (and enterSoftLock downgrade) during locked_use
  const exitSoftLockBlock = extractBalancedBlock(swiftSrc, "private func exitSoftLock()");
  assert.match(exitSoftLockBlock, /softLockCurtainController\?\.mode == \.lockedUse \|\| lockScreenGuardian\?\.isLockedUseActive == true/);
  assert.match(exitSoftLockBlock, /return/);

  const enterSoftLockBlock = extractBalancedBlock(
    swiftSrc,
    "private func enterSoftLock(style: String, autoLockMinutes: Int?)",
  );
  assert.match(enterSoftLockBlock, /softLockCurtainController\?\.mode == \.lockedUse \|\| lockScreenGuardian\?\.isLockedUseActive == true/);
  assert.match(enterSoftLockBlock, /return/);
});

test(
  "Swift runtime checks: LockedUseActiveMarkerStore atomic contract & LockedUseRelockPolicy",
  { skip: process.platform !== "darwin" },
  () => {
    const markerStoreFileSrc = fs.readFileSync(LOCKED_USE_MARKER_STORE_SWIFT_PATH, "utf8");
    const relockPolicyFileSrc = fs.readFileSync(LOCKED_USE_RELOCK_POLICY_SWIFT_PATH, "utf8");
    const markerStructSrc = extractBalancedBlock(markerStoreFileSrc, "internal struct LockedUseActiveMarker: Equatable");
    const decisionEnumSrc = extractBalancedBlock(markerStoreFileSrc, "internal enum LockedUseStartupRecoveryDecision: Equatable");
    const markerStoreSrc = extractBalancedBlock(markerStoreFileSrc, "internal enum LockedUseActiveMarkerStore");
    const relockPolicySrc = extractBalancedBlock(relockPolicyFileSrc, "internal enum LockedUseRelockPolicy");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-swift-locked-use-relock-"));
    const harnessPath = path.join(tmpDir, "relock_policy_check.swift");
    const stateDirLiteral = JSON.stringify(path.join(tmpDir, "state"));

    const harnessSwift = `
import Darwin
import Foundation

${markerStructSrc}

${decisionEnumSrc}

${markerStoreSrc}

${relockPolicySrc}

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

// 1. Atomic write & JSON schema contract
let stateDir = ${stateDirLiteral}
let markerPath = LockedUseActiveMarkerStore.markerPath(stateDir: stateDir)
expectTrue(markerPath.hasSuffix("/state/locked-use-active.json"), "marker path suffix")

let unconsumed = LockedUseActiveMarker(
    v: 1,
    active: true,
    source: "native",
    leaseId: "lease-1",
    reason: "remote_browser",
    sessionUuid: "UUID-AAA",
    pid: 12345,
    ticketConsumed: false,
    unlockedAt: nil,
    updatedAt: 1766211000000
)
expectTrue(LockedUseActiveMarkerStore.writeAtomic(unconsumed, to: markerPath), "atomic write unconsumed")
let rawData = try! Data(contentsOf: URL(fileURLWithPath: markerPath))
let rawObj = try! JSONSerialization.jsonObject(with: rawData, options: []) as! [String: Any]
expectEqual(rawObj.keys.count, 10, "exact 10 JSON fields")
expectEqual(rawObj["v"] as? Int, 1, "v == 1")
expectEqual(rawObj["active"] as? Bool, true, "active == true")
expectEqual(rawObj["source"] as? String, "native", "source == native")
expectEqual(rawObj["leaseId"] as? String, "lease-1", "leaseId")
expectEqual(rawObj["reason"] as? String, "remote_browser", "reason")
expectEqual(rawObj["sessionUuid"] as? String, "UUID-AAA", "sessionUuid")
expectEqual(rawObj["pid"] as? Int, 12345, "pid")
expectEqual(rawObj["ticketConsumed"] as? Bool, false, "ticketConsumed == false")
expectTrue(rawObj["unlockedAt"] is NSNull, "unlockedAt == null")
expectEqual((rawObj["updatedAt"] as? NSNumber)?.int64Value, 1766211000000, "updatedAt")
expectEqual(LockedUseActiveMarkerStore.read(at: markerPath), unconsumed, "roundtrip unconsumed")

// Ensure no leftover tmp files
let dirFiles = try! FileManager.default.contentsOfDirectory(atPath: stateDir)
expectEqual(dirFiles, ["locked-use-active.json"], "no leftover tmp files")

// Atomic overwrite with ticketConsumed=true & unlockedAt set
let consumed = LockedUseActiveMarker(
    v: 1,
    active: true,
    source: "native",
    leaseId: "lease-1",
    reason: "remote_browser",
    sessionUuid: "UUID-AAA",
    pid: 12345,
    ticketConsumed: true,
    unlockedAt: 1766211001234,
    updatedAt: 1766211001234
)
expectTrue(LockedUseActiveMarkerStore.writeAtomic(consumed, to: markerPath), "atomic overwrite consumed")
expectEqual(LockedUseActiveMarkerStore.read(at: markerPath), consumed, "roundtrip consumed")

// Strict boolean rejection (active: 1 must be rejected)
let badBoolPath = (stateDir as NSString).appendingPathComponent("bad-bool.json")
try! Data(#"{"v":1,"active":1,"source":"native"}"#.utf8).write(to: URL(fileURLWithPath: badBoolPath))
expectTrue(LockedUseActiveMarkerStore.read(at: badBoolPath) == nil, "numeric active rejected")

// Remove idempotency
expectTrue(LockedUseActiveMarkerStore.remove(at: markerPath), "remove existing marker")
expectTrue(LockedUseActiveMarkerStore.remove(at: markerPath), "remove missing marker idempotent")
expectTrue(LockedUseActiveMarkerStore.read(at: markerPath) == nil, "read removed marker nil")

// 2. Startup recovery decisions
expectEqual(
    LockedUseActiveMarkerStore.evaluateStartupRecovery(marker: nil, isScreenLocked: false, currentSessionUuid: "UUID-AAA"),
    .ignore,
    "no marker -> ignore"
)
expectEqual(
    LockedUseActiveMarkerStore.evaluateStartupRecovery(marker: consumed, isScreenLocked: true, currentSessionUuid: "UUID-AAA"),
    .clearLockedMarker,
    "locked -> clear marker"
)
expectEqual(
    LockedUseActiveMarkerStore.evaluateStartupRecovery(marker: consumed, isScreenLocked: false, currentSessionUuid: "UUID-AAA"),
    .relockCurrentSession,
    "unlocked same session -> relock"
)
expectEqual(
    LockedUseActiveMarkerStore.evaluateStartupRecovery(marker: consumed, isScreenLocked: nil, currentSessionUuid: "UUID-AAA"),
    .relockCurrentSession,
    "unknown lock state same session -> fail-closed relock"
)
expectEqual(
    LockedUseActiveMarkerStore.evaluateStartupRecovery(marker: consumed, isScreenLocked: false, currentSessionUuid: "UUID-BBB"),
    .clearDifferentSessionMarker,
    "unlocked different session -> clear without false relock"
)
let emptyUuidMarker = LockedUseActiveMarker(
    v: 1, active: true, source: "native", leaseId: "l", reason: "r",
    sessionUuid: "", pid: 1, ticketConsumed: true, unlockedAt: nil, updatedAt: 1
)
expectEqual(
    LockedUseActiveMarkerStore.evaluateStartupRecovery(marker: emptyUuidMarker, isScreenLocked: false, currentSessionUuid: "UUID-BBB"),
    .relockCurrentSession,
    "empty marker sessionUuid -> relock"
)
expectEqual(
    LockedUseActiveMarkerStore.evaluateStartupRecovery(marker: consumed, isScreenLocked: false, currentSessionUuid: nil),
    .relockCurrentSession,
    "nil current sessionUuid -> conservative relock"
)

// 3. Policy constants & decision predicates
expectEqual(LockedUseRelockPolicy.relockVerifyDelaysSeconds, [0.25, 0.75, 1.50, 2.50], "verify delays")
expectEqual(LockedUseRelockPolicy.wsDisconnectRelockGraceSeconds, 15.0, "ws grace 15s")
expectEqual(LockedUseRelockPolicy.lateConsumedTicketGraceSeconds, 15.0, "late ticket grace 15s")
expectEqual(LockedUseRelockPolicy.terminationRelockTimeoutSeconds, 1.2, "termination timeout 1.2s")

expectEqual(
    LockedUseRelockPolicy.shouldRejectUnlockWhileUnlocked(
        stateRaw: "idle",
        hasLockedUseCurtain: false,
        hasActiveMarker: false,
        hasUnreconciledConsumedTicket: false,
        lastRelockFailed: false
    ),
    false,
    "clean manual unlock in idle -> allow already_unlocked"
)
expectEqual(
    LockedUseRelockPolicy.shouldRejectUnlockWhileUnlocked(
        stateRaw: "error",
        hasLockedUseCurtain: false,
        hasActiveMarker: false,
        hasUnreconciledConsumedTicket: false,
        lastRelockFailed: false
    ),
    false,
    "clean unconsumed error after manual unlock -> allow already_unlocked"
)
expectEqual(
    LockedUseRelockPolicy.shouldRejectUnlockWhileUnlocked(
        stateRaw: "error",
        hasLockedUseCurtain: true,
        hasActiveMarker: true,
        hasUnreconciledConsumedTicket: false,
        lastRelockFailed: true
    ),
    true,
    "relock_verification_failed with curtain/marker -> reject relock_required"
)
expectEqual(
    LockedUseRelockPolicy.shouldRejectUnlockWhileUnlocked(
        stateRaw: "error",
        hasLockedUseCurtain: false,
        hasActiveMarker: false,
        hasUnreconciledConsumedTicket: false,
        lastRelockFailed: true
    ),
    true,
    "error with lastRelockFailed -> reject relock_required"
)
expectEqual(
    LockedUseRelockPolicy.shouldRejectUnlockWhileUnlocked(
        stateRaw: "idle",
        hasLockedUseCurtain: false,
        hasActiveMarker: true,
        hasUnreconciledConsumedTicket: false,
        lastRelockFailed: false
    ),
    true,
    "idle with stale active marker -> reject relock_required"
)
expectEqual(
    LockedUseRelockPolicy.shouldRejectUnlockWhileUnlocked(
        stateRaw: "idle",
        hasLockedUseCurtain: false,
        hasActiveMarker: false,
        hasUnreconciledConsumedTicket: true,
        lastRelockFailed: false
    ),
    true,
    "idle with unreconciled consumed ticket -> reject relock_required"
)
expectEqual(
    LockedUseRelockPolicy.shouldRejectUnlockWhileUnlocked(
        stateRaw: "active",
        hasLockedUseCurtain: true,
        hasActiveMarker: true,
        hasUnreconciledConsumedTicket: false,
        lastRelockFailed: false
    ),
    false,
    "active state handled by already_active branch"
)

expectEqual(
    LockedUseRelockPolicy.shouldForceRelockOnFailUnlock(brokerConsumed: false, hookConsumed: false, markerConsumed: false, isScreenLocked: true),
    false,
    "unconsumed + confirmed locked -> safe to fail"
)
expectEqual(
    LockedUseRelockPolicy.shouldForceRelockOnFailUnlock(brokerConsumed: true, hookConsumed: false, markerConsumed: false, isScreenLocked: true),
    true,
    "broker consumed -> force relock"
)
expectEqual(
    LockedUseRelockPolicy.shouldForceRelockOnFailUnlock(brokerConsumed: false, hookConsumed: true, markerConsumed: false, isScreenLocked: true),
    true,
    "hook consumed -> force relock"
)
expectEqual(
    LockedUseRelockPolicy.shouldForceRelockOnFailUnlock(brokerConsumed: false, hookConsumed: false, markerConsumed: true, isScreenLocked: true),
    true,
    "marker consumed -> force relock"
)
expectEqual(
    LockedUseRelockPolicy.shouldForceRelockOnFailUnlock(brokerConsumed: false, hookConsumed: false, markerConsumed: false, isScreenLocked: false),
    true,
    "unlocked -> force relock"
)
expectEqual(
    LockedUseRelockPolicy.shouldForceRelockOnFailUnlock(brokerConsumed: false, hookConsumed: false, markerConsumed: false, isScreenLocked: nil),
    true,
    "unknown lock state -> force relock"
)

expectEqual(
    LockedUseRelockPolicy.shouldForceRelockOnLateUnlock(stateRaw: "idle", lastConsumedAtUptime: nil, brokerRecentlyConsumed: false, markerConsumedForCurrentSession: false, nowUptime: 100.0),
    false,
    "manual unlock in idle -> do not relock"
)
expectEqual(
    LockedUseRelockPolicy.shouldForceRelockOnLateUnlock(stateRaw: "error", lastConsumedAtUptime: 90.0, brokerRecentlyConsumed: false, markerConsumedForCurrentSession: false, nowUptime: 100.0),
    true,
    "late unlock 10s after consumed ticket -> relock"
)
expectEqual(
    LockedUseRelockPolicy.shouldForceRelockOnLateUnlock(stateRaw: "idle", lastConsumedAtUptime: 80.0, brokerRecentlyConsumed: false, markerConsumedForCurrentSession: false, nowUptime: 100.0),
    false,
    "unlock 20s after consumed ticket -> do not relock"
)
expectEqual(
    LockedUseRelockPolicy.shouldForceRelockOnLateUnlock(stateRaw: "idle", lastConsumedAtUptime: nil, brokerRecentlyConsumed: true, markerConsumedForCurrentSession: false, nowUptime: 100.0),
    true,
    "broker recently consumed -> relock"
)
expectEqual(
    LockedUseRelockPolicy.shouldForceRelockOnLateUnlock(stateRaw: "idle", lastConsumedAtUptime: nil, brokerRecentlyConsumed: false, markerConsumedForCurrentSession: true, nowUptime: 100.0),
    true,
    "marker consumed -> relock"
)
expectEqual(
    LockedUseRelockPolicy.shouldForceRelockOnLateUnlock(stateRaw: "active", lastConsumedAtUptime: 99.0, brokerRecentlyConsumed: true, markerConsumedForCurrentSession: true, nowUptime: 100.0),
    false,
    "already active -> handled normally"
)

// 4. Blocking emergency relock loop (simulated clocks, never locks host)
do {
    var primaryCalls = 0
    var fallbackCalls = 0
    let ok = LockedUseRelockPolicy.performBlockingEmergencyRelock(
        timeoutSeconds: 1.2,
        now: { 0.0 },
        sleep: { _ in },
        isScreenLocked: { true },
        invokePrimaryLock: { primaryCalls += 1; return true },
        invokeFallbackSleep: { fallbackCalls += 1 }
    )
    expectEqual(ok, true, "already locked returns true")
    expectEqual(primaryCalls, 0, "already locked does not call primary")
    expectEqual(fallbackCalls, 0, "already locked does not call fallback")
}
do {
    var t: TimeInterval = 0.0
    var primaryCalls = 0
    var fallbackCalls = 0
    let ok = LockedUseRelockPolicy.performBlockingEmergencyRelock(
        timeoutSeconds: 1.2,
        pollIntervalSeconds: 0.05,
        now: { t },
        sleep: { d in t += d },
        isScreenLocked: { t >= 0.35 },
        invokePrimaryLock: { primaryCalls += 1; return true },
        invokeFallbackSleep: { fallbackCalls += 1 }
    )
    expectEqual(ok, true, "succeeds after retry at 0.30s")
    expectEqual(primaryCalls, 2, "primary called at t=0 and retry t>=0.30")
    expectEqual(fallbackCalls, 0, "fallback not needed when primary locks")
}
do {
    var t: TimeInterval = 0.0
    var primaryCalls = 0
    var fallbackCalls = 0
    let ok = LockedUseRelockPolicy.performBlockingEmergencyRelock(
        timeoutSeconds: 1.2,
        pollIntervalSeconds: 0.05,
        now: { t },
        sleep: { d in t += d },
        isScreenLocked: { false },
        invokePrimaryLock: { primaryCalls += 1; return false },
        invokeFallbackSleep: { fallbackCalls += 1 }
    )
    expectEqual(ok, false, "never locked returns false after budget")
    expectTrue(primaryCalls >= 3, "primary retried multiple times")
    expectTrue(fallbackCalls >= 3, "fallback displaysleepnow triggered on failure and retries")
    expectTrue(t >= 1.2, "ran full 1.2s deadline")
}

print("SWIFT_LOCKED_USE_RELOCK_POLICIES_OK")
`;

    fs.writeFileSync(harnessPath, harnessSwift, "utf8");
    try {
      const out = execFileSync("swift", [harnessPath], { encoding: "utf8", timeout: 30000 });
      assert.match(out, /SWIFT_LOCKED_USE_RELOCK_POLICIES_OK/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  },
);

test(
  "macos/main.swift enforces human takeover cooldown (60s default) and non-intrusive manual unlock",
  () => {
    const swiftSrc = fs.readFileSync(MAIN_SWIFT_PATH, "utf8");
    const guardianBlock = extractBalancedBlock(swiftSrc, "private final class LockScreenGuardian");
    const softLockBlock = extractBalancedBlock(swiftSrc, "private final class SoftLockCurtainController");

    // 1. Config field & sync updates in applyConfig and locked_use_unlock
    const configBlock = extractBalancedBlock(guardianBlock, "struct Config");
    assert.match(
      configBlock,
      /var humanTakeoverCooldownSeconds: Int = LockedUseRelockPolicy\.defaultHumanTakeoverCooldownSeconds/,
    );
    const applyConfigBlock = extractBalancedBlock(guardianBlock, "private func applyConfig(_ dict: [String: Any])");
    assert.match(applyConfigBlock, /payload\["humanTakeoverCooldownSeconds"\]/);
    assert.match(applyConfigBlock, /updateHumanTakeoverCooldownSeconds\(cooldownSec\)/);

    const handleCmdBlock = extractBalancedBlock(
      guardianBlock,
      "func handleCommand(type: String, dict: [String: Any])",
    );
    assert.match(handleCmdBlock, /allowDuringCooldown: Self\.boolField\(dict\["allowDuringCooldown"\]\)/);
    assert.match(handleCmdBlock, /humanTakeoverCooldownSeconds: Self\.intField\(dict\["humanTakeoverCooldownSeconds"\]\)/);

    // 2. State & result payload cooldown fields + lastRelockReason
    const statePayloadBlock = extractBalancedBlock(
      guardianBlock,
      "func statePayload(forceKeychainRefresh: Bool = false) -> [String: Any]",
    );
    const emitResultBlock = extractBalancedBlock(
      guardianBlock,
      "private func emitResult(requestId: String, ok: Bool, code: String, error: String?)",
    );
    for (const field of [
      '"lastRelockReason":',
      '"cooldownUntil":',
      '"cooldownRemainingMs":',
      '"cooldownReason":',
      '"inHumanTakeoverCooldown":',
    ]) {
      assert.ok(statePayloadBlock.includes(field), `statePayload missing field: ${field}`);
      assert.ok(emitResultBlock.includes(field), `emitResult missing field: ${field}`);
    }

    // 3. Synchronous cooldown activation at relock() entry (even during .relocking re-entry)
    const relockBlock = extractBalancedBlock(guardianBlock, "func relock(reason: String, requestId: String?)");
    const activateIdx = relockBlock.indexOf("activateHumanTakeoverCooldown(reason: reason, emit: false)");
    const relockingCheckIdx = relockBlock.indexOf("if state == .relocking");
    assert.ok(activateIdx >= 0, "relock() must call activateHumanTakeoverCooldown");
    assert.ok(relockingCheckIdx > activateIdx, "activateHumanTakeoverCooldown must execute before .relocking guard");
    assert.match(
      relockBlock,
      /if state == \.relocking\s*\{\s*if activatedCooldown\s*\{\s*emitState\(\)\s*onDisplayStateChanged\(\)\s*\}/,
    );

    // Cooldown expiry timer must NOT be cancelled by cancelAllTimers() (called by relock/handleScreenLocked)
    const cancelAllBlock = extractBalancedBlock(guardianBlock, "private func cancelAllTimers()");
    assert.doesNotMatch(cancelAllBlock, /cancelCooldownExpiryTimer/);
    const shutdownBlock = extractBalancedBlock(guardianBlock, 'func shutdown(reason: String = "shutdown")');
    assert.match(shutdownBlock, /cancelCooldownExpiryTimer\(\)/);

    // 4. SoftLockCurtainController & lockMacNow propagate cooldown synchronously
    assert.match(softLockBlock, /var onImmediateSystemLock: \(\(String\) -> Void\)\?/);
    const triggerLockBlock = extractBalancedBlock(
      softLockBlock,
      "func triggerImmediateSystemLock(reason: String)",
    );
    assert.match(triggerLockBlock, /onImmediateSystemLock\?\(reason\)/);
    assert.ok(
      triggerLockBlock.indexOf("onImmediateSystemLock?(reason)") <
        triggerLockBlock.indexOf("SystemScreenLock.lockImmediately()"),
      "onImmediateSystemLock must run before SystemScreenLock.lockImmediately()",
    );
    const dispatchRelockBlock = extractBalancedBlock(
      softLockBlock,
      "private func dispatchLockedUsePhysicalRelock(reason: String, handler: @escaping (String) -> Void)",
    );
    assert.ok(
      dispatchRelockBlock.indexOf("onImmediateSystemLock?(reason)") >= 0 &&
        dispatchRelockBlock.indexOf("onImmediateSystemLock?(reason)") <
          dispatchRelockBlock.indexOf("DispatchQueue.main.async"),
      "physical relock must activate cooldown synchronously before async dispatch",
    );

    const ensureGuardianBlock = extractBalancedBlock(
      swiftSrc,
      "private func ensureLockScreenGuardian() -> LockScreenGuardian",
    );
    assert.match(
      ensureGuardianBlock,
      /curtain\.onImmediateSystemLock = \{ \[weak guardian\] reason in\s*guardian\?\.activateHumanTakeoverCooldown\(reason: reason, emit: true\)\s*\}/,
    );

    const lockMacNowBlock = extractBalancedBlock(swiftSrc, "private func lockMacNow(reason: String)");
    assert.match(lockMacNowBlock, /LockedUseRelockPolicy\.isHumanTakeoverRelockReason\(reason\) \? reason : "lock_mac"/);
    assert.match(lockMacNowBlock, /activateHumanTakeoverCooldown\(reason: cooldownReason, emit: true\)/);

    // 5. requestUnlock hard gate before ticket/marker/power/CGEventPost side effects
    const requestUnlockBlock = extractBalancedBlock(guardianBlock, "private func requestUnlock(");
    assert.match(requestUnlockBlock, /if let cooldownSec = humanTakeoverCooldownSeconds/);
    const gateIdx = requestUnlockBlock.indexOf("LockedUseRelockPolicy.evaluateUnlockCooldownGate(");
    const powerIdx = requestUnlockBlock.indexOf("acquirePowerAssertions()");
    const ticketIdx = requestUnlockBlock.indexOf("broker.issueTicket(");
    const markerIdx = requestUnlockBlock.indexOf("persistActiveMarker(");
    const triggerIdx = requestUnlockBlock.indexOf("scheduleLoginWindowUnlockTriggerSequence(");
    const brokerStartIdx = requestUnlockBlock.indexOf("broker.start()");
    assert.ok(gateIdx >= 0, "requestUnlock must call evaluateUnlockCooldownGate");
    for (const [label, idx] of [
      ["broker.start()", brokerStartIdx],
      ["acquirePowerAssertions()", powerIdx],
      ["broker.issueTicket()", ticketIdx],
      ["persistActiveMarker()", markerIdx],
      ["scheduleLoginWindowUnlockTriggerSequence()", triggerIdx],
    ]) {
      assert.ok(idx > gateIdx, `cooldown gate must run before ${label}`);
    }
    assert.match(requestUnlockBlock, /clearHumanTakeoverCooldown\(reason: "manual_unlock_override"\)/);
    assert.match(requestUnlockBlock, /code: "human_takeover_cooldown"/);
    assert.match(
      requestUnlockBlock,
      /检测到人工接管\/手动锁屏，冷却期内（剩余 \\\(remainSec\)s）暂停自动解锁/,
    );

    // 6. User manual unlock clears cooldown & stays idle without curtain/timers
    const screenUnlockedBlock = extractBalancedBlock(guardianBlock, "func handleScreenUnlocked()");
    assert.match(screenUnlockedBlock, /LockedUseRelockPolicy\.shouldClearCooldownOnScreenUnlocked\(/);
    assert.match(screenUnlockedBlock, /clearHumanTakeoverCooldown\(reason: "user_manual_unlock"\)/);
    assert.doesNotMatch(screenUnlockedBlock, /enterLockedUse|scheduleMaxSessionTimer|scheduleIdleRelockTimer/);
  },
);

test(
  "Swift runtime checks: human takeover cooldown policy, gate, expiry, and manual unlock non-interference",
  { skip: process.platform !== "darwin" },
  () => {
    const relockPolicyFileSrc = fs.readFileSync(LOCKED_USE_RELOCK_POLICY_SWIFT_PATH, "utf8");
    const relockPolicySrc = extractBalancedBlock(relockPolicyFileSrc, "internal enum LockedUseRelockPolicy");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-swift-cooldown-policy-"));
    const harnessPath = path.join(tmpDir, "cooldown_policy_check.swift");

    const harnessSwift = `
import Darwin
import Foundation

${relockPolicySrc}

func expectEqual<T: Equatable>(_ actual: T, _ expected: T, _ label: String) {
    if actual != expected {
        fputs("FAIL [\\(label)]: expected=\\(String(describing: expected)) actual=\\(String(describing: actual))\\n", stderr)
        exit(1)
    }
}

// 1. Defaults & clamping
expectEqual(LockedUseRelockPolicy.defaultHumanTakeoverCooldownSeconds, 60, "default cooldown 60s")
expectEqual(LockedUseRelockPolicy.maxHumanTakeoverCooldownSeconds, 600, "max cooldown 600s")
expectEqual(LockedUseRelockPolicy.clampHumanTakeoverCooldownSeconds(nil), 60, "nil -> default 60")
expectEqual(LockedUseRelockPolicy.clampHumanTakeoverCooldownSeconds(-10), 0, "negative -> 0")
expectEqual(LockedUseRelockPolicy.clampHumanTakeoverCooldownSeconds(0), 0, "0 disables cooldown")
expectEqual(LockedUseRelockPolicy.clampHumanTakeoverCooldownSeconds(45), 45, "in-range value preserved")
expectEqual(LockedUseRelockPolicy.clampHumanTakeoverCooldownSeconds(600), 600, "600 preserved")
expectEqual(LockedUseRelockPolicy.clampHumanTakeoverCooldownSeconds(9999), 600, "clamped to 600")

// 2. Human takeover relock reason matching
for reason in [
    "physical_input_10",
    "physical_mouse_moved",
    "PHYSICAL_INPUT_1",
    "  manual_relock  ",
    "MANUAL_RELOCK",
    "lock_mac",
    "remote_soft_lock_command",
    "remote_locked_use_relock",
] {
    expectEqual(LockedUseRelockPolicy.isHumanTakeoverRelockReason(reason), true, "hit: \\(reason)")
}
for reason in [
    "",
    "   ",
    "remote_browser_idle",
    "lease_expired",
    "max_session_timeout_30m",
    "idle_relock_timeout_5m",
    "viewer_closed",
    "automation_finished",
    "app_ctl_stop",
    "server_shutdown",
    "startup_recovery_stale_marker",
    "backend_ws_disconnected",
    "config_disabled",
    "late_unlock_after_timeout",
    "late_unlock_after_consumed_ticket",
    "external_screen_lock",
    "screen_locked",
    "app_resigned_active",
    "screen_parameters_changed",
    "inactivity_timeout_120m",
] {
    expectEqual(LockedUseRelockPolicy.isHumanTakeoverRelockReason(reason), false, "miss: \\(reason)")
}

// 3. Cooldown snapshot & lazy expiry
let nowMs: Int64 = 1_766_211_000_000
expectEqual(
    LockedUseRelockPolicy.evaluateHumanTakeoverCooldown(untilMs: nil, reason: "physical_mouse_moved", nowMs: nowMs),
    .init(active: false, untilMs: nil, remainingMs: 0, reason: nil),
    "nil until -> inactive"
)
expectEqual(
    LockedUseRelockPolicy.evaluateHumanTakeoverCooldown(untilMs: nowMs, reason: "physical_mouse_moved", nowMs: nowMs),
    .init(active: false, untilMs: nil, remainingMs: 0, reason: nil),
    "expired exact boundary -> inactive"
)
expectEqual(
    LockedUseRelockPolicy.evaluateHumanTakeoverCooldown(untilMs: nowMs - 10, reason: "lock_mac", nowMs: nowMs),
    .init(active: false, untilMs: nil, remainingMs: 0, reason: nil),
    "past until -> inactive"
)
expectEqual(
    LockedUseRelockPolicy.evaluateHumanTakeoverCooldown(untilMs: nowMs + 59_001, reason: " physical_mouse_moved ", nowMs: nowMs),
    .init(active: true, untilMs: nowMs + 59_001, remainingMs: 59_001, reason: "physical_mouse_moved"),
    "active snapshot"
)
expectEqual(
    LockedUseRelockPolicy.evaluateHumanTakeoverCooldown(untilMs: nowMs + 5_000, reason: "   ", nowMs: nowMs),
    .init(active: true, untilMs: nowMs + 5_000, remainingMs: 5_000, reason: nil),
    "blank reason normalized to nil"
)

// 4. Remaining seconds rounding (ceiling)
expectEqual(LockedUseRelockPolicy.remainingCooldownSeconds(remainingMs: -5), 0, "negative ms -> 0s")
expectEqual(LockedUseRelockPolicy.remainingCooldownSeconds(remainingMs: 0), 0, "0ms -> 0s")
expectEqual(LockedUseRelockPolicy.remainingCooldownSeconds(remainingMs: 1), 1, "1ms -> 1s")
expectEqual(LockedUseRelockPolicy.remainingCooldownSeconds(remainingMs: 1000), 1, "1000ms -> 1s")
expectEqual(LockedUseRelockPolicy.remainingCooldownSeconds(remainingMs: 1001), 2, "1001ms -> 2s")
expectEqual(LockedUseRelockPolicy.remainingCooldownSeconds(remainingMs: 60_000), 60, "60000ms -> 60s")

// 5. Unlock cooldown gate
expectEqual(
    LockedUseRelockPolicy.evaluateUnlockCooldownGate(
        untilMs: nil,
        cooldownReason: nil,
        nowMs: nowMs,
        source: "remote_browser",
        allowDuringCooldown: false
    ),
    .allow,
    "no cooldown -> allow"
)
expectEqual(
    LockedUseRelockPolicy.evaluateUnlockCooldownGate(
        untilMs: nowMs - 1,
        cooldownReason: "manual_relock",
        nowMs: nowMs,
        source: "remote_browser",
        allowDuringCooldown: false
    ),
    .allow,
    "expired cooldown -> allow"
)
for autoSource in ["remote_browser", "automation", "remote_chat", ""] {
    expectEqual(
        LockedUseRelockPolicy.evaluateUnlockCooldownGate(
            untilMs: nowMs + 59_001,
            cooldownReason: "physical_mouse_moved",
            nowMs: nowMs,
            source: autoSource,
            allowDuringCooldown: false
        ),
        .deny(remainingMs: 59_001, remainingSeconds: 60, reason: "physical_mouse_moved"),
        "deny auto source=\\(autoSource)"
    )
}
expectEqual(
    LockedUseRelockPolicy.evaluateUnlockCooldownGate(
        untilMs: nowMs + 42_000,
        cooldownReason: "manual_relock",
        nowMs: nowMs,
        source: "manual",
        allowDuringCooldown: false
    ),
    .allowAndClearCooldown,
    "manual source overrides and clears cooldown"
)
expectEqual(
    LockedUseRelockPolicy.evaluateUnlockCooldownGate(
        untilMs: nowMs + 42_000,
        cooldownReason: "manual_relock",
        nowMs: nowMs,
        source: " MANUAL ",
        allowDuringCooldown: false
    ),
    .allowAndClearCooldown,
    "trimmed uppercase MANUAL overrides and clears cooldown"
)
expectEqual(
    LockedUseRelockPolicy.evaluateUnlockCooldownGate(
        untilMs: nowMs + 42_000,
        cooldownReason: "lock_mac",
        nowMs: nowMs,
        source: "remote_browser",
        allowDuringCooldown: true
    ),
    .allowAndClearCooldown,
    "allowDuringCooldown overrides and clears cooldown"
)

// 6. User manual unlock clears cooldown only when not in unlocking/relocking/active or late-ticket relock
expectEqual(LockedUseRelockPolicy.shouldClearCooldownOnScreenUnlocked(stateRaw: "idle", shouldForceLateUnlockRelock: false), true, "idle manual unlock clears cooldown")
expectEqual(LockedUseRelockPolicy.shouldClearCooldownOnScreenUnlocked(stateRaw: "error", shouldForceLateUnlockRelock: false), true, "error non-late unlock clears cooldown")
expectEqual(LockedUseRelockPolicy.shouldClearCooldownOnScreenUnlocked(stateRaw: "idle", shouldForceLateUnlockRelock: true), false, "late ticket relock keeps cooldown")
expectEqual(LockedUseRelockPolicy.shouldClearCooldownOnScreenUnlocked(stateRaw: "error", shouldForceLateUnlockRelock: true), false, "error late ticket relock keeps cooldown")
expectEqual(LockedUseRelockPolicy.shouldClearCooldownOnScreenUnlocked(stateRaw: "unlocking", shouldForceLateUnlockRelock: false), false, "unlocking does not clear cooldown via manual branch")
expectEqual(LockedUseRelockPolicy.shouldClearCooldownOnScreenUnlocked(stateRaw: "relocking", shouldForceLateUnlockRelock: false), false, "relocking does not clear cooldown")
expectEqual(LockedUseRelockPolicy.shouldClearCooldownOnScreenUnlocked(stateRaw: "active", shouldForceLateUnlockRelock: false), false, "active does not clear cooldown")

print("SWIFT_HUMAN_TAKEOVER_COOLDOWN_OK")
`;

    fs.writeFileSync(harnessPath, harnessSwift, "utf8");
    try {
      const out = execFileSync("swift", [harnessPath], { encoding: "utf8", timeout: 30000 });
      assert.match(out, /SWIFT_HUMAN_TAKEOVER_COOLDOWN_OK/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  },
);

test(
  "xcrun swiftc -typecheck passes with 0 errors using exact macos/build.sh compiler flags",
  { skip: process.platform !== "darwin" },
  () => {
    const buildSrc = fs.readFileSync(BUILD_SH_PATH, "utf8");
    const swiftcFlags = parseBuildShSwiftcArgs(buildSrc);
    const swiftSources = resolveBuildShSwiftSources();
    execFileSync("xcrun", ["swiftc", "-typecheck", ...swiftcFlags, ...swiftSources], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60000,
    });
  },
);
