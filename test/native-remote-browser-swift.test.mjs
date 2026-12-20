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
    if (tok.includes("main.swift")) {
      continue;
    }
    flags.push(tok.replace(/^["']|["']$/g, ""));
  }
  return flags;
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

test(
  "xcrun swiftc -typecheck passes with 0 errors using exact macos/build.sh compiler flags",
  { skip: process.platform !== "darwin" },
  () => {
    const buildSrc = fs.readFileSync(BUILD_SH_PATH, "utf8");
    const swiftcFlags = parseBuildShSwiftcArgs(buildSrc);
    execFileSync("xcrun", ["swiftc", "-typecheck", ...swiftcFlags, MAIN_SWIFT_PATH], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60000,
    });
  },
);
