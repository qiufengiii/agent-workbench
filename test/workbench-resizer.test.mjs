import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function extractBalancedBlock(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `Could not find block signature: ${signature}`);
  const open = source.indexOf("{", start + signature.length);
  assert.ok(open >= 0, `Could not find opening brace for: ${signature}`);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unbalanced braces for: ${signature}`);
}

function getCssRuleBody(css, selectorRegex) {
  const m = css.match(selectorRegex);
  assert.ok(m, `Missing CSS rule matching ${selectorRegex}`);
  return m[1];
}

test("workbench column resizer and DevTools row resizer CSS contracts prevent clipping and bgIframe occlusion", () => {
  const wbCss = read("src/ui/workbench.css");
  const stylesCss = read("src/ui/styles.css");
  const appJs = read("src/ui/app.js");

  // Desktop .wb-shell must stay non-stacking so .wb-resizer (z=35) and .wb-devtools-resizer (z=29)
  // paint directly above body-level Web bgIframe (z=28) in the root stacking context.
  const desktopShell = getCssRuleBody(wbCss, /\n\.wb-shell\s*\{([^}]*)\}/);
  assert.doesNotMatch(desktopShell, /\bz-index\s*:/, "Desktop .wb-shell must not create a stacking context via z-index");

  // Narrow-viewport overlay .wb-shell retains its overlay stacking level.
  assert.match(wbCss, /@media\s*\(max-width:\s*960px\)\s*\{[\s\S]*?\.wb-shell\s*\{[^}]*z-index:\s*40;/);

  // .wb-resizer spans [-3px, +8px] across the divider (preserving 3px of the 6px .chat-scroll scrollbar).
  assert.match(stylesCss, /::-webkit-scrollbar\s*\{[^}]*width:\s*6px;/);
  const resizer = getCssRuleBody(wbCss, /\n\.wb-resizer\s*\{([^}]*)\}/);
  assert.match(resizer, /\bleft:\s*-3px;/);
  assert.match(resizer, /\bwidth:\s*11px;/);
  assert.match(resizer, /\bz-index:\s*35;/);
  assert.match(resizer, /\bcursor:\s*col-resize;/);
  assert.match(resizer, /\btouch-action:\s*none;/);

  const resizerAfter = getCssRuleBody(wbCss, /\n\.wb-resizer::after\s*\{([^}]*)\}/);
  assert.match(resizerAfter, /\bleft:\s*3px;/, "Hover hairline must align with .wb-shell x=0 visual divider");
  assert.match(resizerAfter, /\bwidth:\s*2px;/);
  assert.match(resizerAfter, /\bpointer-events:\s*none;/);
  const resizerDragAfter = getCssRuleBody(wbCss, /\n\.wb-resizer\.dragging::after\s*\{([^}]*)\}/);
  assert.match(resizerDragAfter, /\bleft:\s*2px;/);
  assert.match(resizerDragAfter, /\bwidth:\s*3px;/);
  const darkResizerDragAfter = getCssRuleBody(wbCss, /\nhtml\.dark\s+\.wb-resizer\.dragging::after\s*\{([^}]*)\}/);
  assert.match(darkResizerDragAfter, /\bleft:\s*2px;/);
  assert.match(darkResizerDragAfter, /\bwidth:\s*3px;/);
  assert.match(wbCss, /html\.dark\s+\.wb-resizer:hover::after\s*\{[^}]*background:/);

  // Layer ordering: bgIframe (28) < .wb-devtools-resizer (29) < .wb-browser-bar-host (30) < .wb-tabbar (31) < .wb-resizer (35)
  const tabbar = getCssRuleBody(wbCss, /\n\.wb-tabbar\s*\{([^}]*)\}/);
  assert.match(tabbar, /\bz-index:\s*31;/);

  // Container queries move off .wb-browser-wrap onto .wb-browser-bar-host so .wb-devtools-resizer escapes containment stacking.
  const browserWrap = getCssRuleBody(wbCss, /\n\.wb-browser-wrap\s*\{([^}]*)\}/);
  assert.doesNotMatch(browserWrap, /\bcontainer-type\s*:/, ".wb-browser-wrap must not establish a container stacking context");
  const browserBarHost = getCssRuleBody(wbCss, /\n\.wb-browser-bar-host\s*\{([^}]*)\}/);
  assert.match(browserBarHost, /\bcontainer-type:\s*inline-size;/);
  assert.match(browserBarHost, /\bposition:\s*relative;/);
  assert.match(browserBarHost, /\bz-index:\s*30;/);
  assert.match(browserBarHost, /\bflex-shrink:\s*0;/);

  // .wb-devtools-drawer allows the upper resizer overhang to remain visible and un-trapped.
  const dtDrawer = getCssRuleBody(wbCss, /\n\.wb-devtools-drawer\s*\{([^}]*)\}/);
  assert.match(dtDrawer, /\boverflow:\s*visible;/);
  assert.doesNotMatch(dtDrawer, /\boverflow:\s*hidden\b/);
  assert.doesNotMatch(dtDrawer, /\bz-index\s*:/, ".wb-devtools-drawer must not trap .wb-devtools-resizer in a lower stacking context");

  const dtResizer = getCssRuleBody(wbCss, /\n\.wb-devtools-resizer\s*\{([^}]*)\}/);
  assert.match(dtResizer, /\btop:\s*-4px;/);
  assert.match(dtResizer, /\bheight:\s*9px;/);
  assert.match(dtResizer, /\bz-index:\s*29;/);
  assert.match(dtResizer, /\bcursor:\s*row-resize;/);
  assert.match(dtResizer, /\bbackground:\s*transparent;/);
  const dtResizerAfter = getCssRuleBody(wbCss, /\n\.wb-devtools-resizer::after\s*\{([^}]*)\}/);
  assert.match(dtResizerAfter, /\btop:\s*3px;/);
  assert.match(dtResizerAfter, /\bheight:\s*2px;/);
  assert.match(dtResizerAfter, /\bpointer-events:\s*none;/);
  assert.match(wbCss, /\.wb-devtools-resizer\.dragging::after\s*\{[^}]*top:\s*2px;[^}]*height:\s*3px;/);
  assert.match(wbCss, /html\.dark\s+\.wb-devtools-resizer:hover::after\s*\{[^}]*background:/);
  assert.match(wbCss, /html\.dark\s+\.wb-devtools-resizer\.dragging::after\s*\{[^}]*top:\s*2px;[^}]*height:\s*3px;/);

  // Top 48px titlebar intersection remains excluded from native window dragging.
  assert.match(appJs, /WINDOW_DRAG_EXCLUDE_SELECTOR\s*=\s*\[[\s\S]*?"\.wb-resizer"/);
});

test("workbench.js wraps .wb-browser-bar in .wb-browser-bar-host and syncs devtoolsOpen in syncBounds", () => {
  const wbJs = read("src/ui/workbench.js");

  assert.match(
    wbJs,
    /<div class="wb-browser-wrap"[^>]*>\s*<div class="wb-browser-bar-host">\s*<div class="wb-browser-bar">/,
  );

  // syncNativeBrowserBounds must transmit devtoolsOpen and include it in the dedupe key
  const syncBlock = extractBalancedBlock(wbJs, "function syncNativeBrowserBounds({ force = false } = {})");
  assert.match(syncBlock, /const devtoolsOpen = Boolean\(activeBrowserView\?\.devtoolsOpen\);/);
  assert.match(syncBlock, /action:\s*"syncBounds"[\s\S]*?\bdevtoolsOpen,/);
  assert.match(syncBlock, /\$\{devtoolsOpen \? 1 : 0\}:1`/);

  // Desktop Web bgIframe defaults to z=28 (below .wb-devtools-resizer z=29 and .wb-resizer z=35)
  const overlayZBlock = extractBalancedBlock(wbJs, "function getWebBgIframeOverlayZIndex()");
  assert.match(overlayZBlock, /let z = 28;/);
});

test("native Swift browser edge pass-through, cursor sync, and focus/interaction exclusion contracts", () => {
  const swiftSrc = read("macos/main.swift");
  const edgeSrc = read("macos/sources/BrowserResizeEdgePassThrough.swift");

  const constants = extractBalancedBlock(edgeSrc, "internal enum ResizeEdgePassThrough");
  assert.match(constants, /static let leftWidth:\s*CGFloat\s*=\s*7\.0/);
  assert.match(constants, /static let bottomHeight:\s*CGFloat\s*=\s*4\.0/);
  assert.match(constants, /static let minRemainingSpan:\s*CGFloat\s*=\s*10\.0/);

  const helper = extractBalancedBlock(edgeSrc, "internal func computeResizeEdgeZone(");
  assert.match(helper, /guard bounds\.contains\(localPoint\) else \{ return \.none \}/);
  assert.match(helper, /view\.isFlipped\s*\?\s*\(bounds\.maxY - localPoint\.y\)\s*:\s*\(localPoint\.y - bounds\.minY\)/);
  assert.ok(
    helper.indexOf("return .left") < helper.indexOf("return .bottom"),
    "Left edge column resize must take priority over bottom edge DevTools resize at the corner",
  );

  const cursorRectsHelper = extractBalancedBlock(edgeSrc, "internal func registerResizeEdgeCursorRects(");
  assert.match(cursorRectsHelper, /view\.addCursorRect\(leftRect, cursor: \.resizeLeftRight\)/);
  assert.match(cursorRectsHelper, /view\.addCursorRect\(bottomRect, cursor: \.resizeUpDown\)/);

  const protoExt = extractBalancedBlock(edgeSrc, "extension ResizeEdgePassThroughWebView");
  assert.match(protoExt, /convert\(point, from: superview\)/);
  assert.match(protoExt, /convert\(point, from: nil\)/);

  const stateBlock = extractBalancedBlock(edgeSrc, "internal struct ResizeEdgePassThroughState");
  assert.match(stateBlock, /view\.window\?\.invalidateCursorRects\(for: view\)/);
  assert.match(stateBlock, /NSCursor\.resizeLeftRight\.set\(\)/);
  assert.match(stateBlock, /NSCursor\.resizeUpDown\.set\(\)/);
  assert.match(stateBlock, /registerResizeEdgeCursorRects\(/);

  const coordBlock = extractBalancedBlock(edgeSrc, "internal final class ResizeEdgeCursorCoordinator");
  assert.match(coordBlock, /for subview in root\.subviews\.reversed\(\)/);
  assert.match(coordBlock, /subview as\? ResizeEdgePassThroughWebView/);
  assert.match(coordBlock, /NSCursor\.resizeLeftRight\.set\(\)/);
  assert.match(coordBlock, /NSCursor\.resizeUpDown\.set\(\)/);
  assert.match(coordBlock, /window\.invalidateCursorRects\(for: prevView\)/);
  assert.match(coordBlock, /!\(mainWV is ResizeEdgePassThroughWebView\)/);

  const fgBlock = extractBalancedBlock(edgeSrc, "internal final class ForegroundBrowserWebView: WKWebView, ResizeEdgePassThroughWebView");
  assert.match(fgBlock, /func setResizeEdgePassThrough\(left: CGFloat, bottom: CGFloat\)/);
  assert.match(fgBlock, /resizeEdgeState\.update\(left: left, bottom: bottom, for: self\)/);
  assert.match(fgBlock, /resizeEdgeState\.zone\(in: self, localPoint: localPoint, isActive: isResizeEdgeActive\)/);
  assert.match(fgBlock, /if resizeEdgeZone\(forSuperviewPoint: point\) != \.none \{\s*return nil\s*\}/);
  assert.match(fgBlock, /override func cursorUpdate\(with event: NSEvent\)/);
  assert.match(fgBlock, /resizeEdgeState\.handleCursorUpdate\(in: self, event: event\)/);
  assert.match(fgBlock, /override func resetCursorRects\(\)/);
  assert.match(fgBlock, /resizeEdgeState\.registerCursorRects\(in: self, isActive: isResizeEdgeActive\)/);

  const bgBlock = extractBalancedBlock(swiftSrc, "private final class BackgroundAutomationWebView: WKWebView");
  assert.match(bgBlock, /!isRemoteControlling && isInteractiveVisible && !isHidden && !passThroughMouseEvents/);
  assert.match(bgBlock, /func setResizeEdgePassThrough\(left: CGFloat, bottom: CGFloat\)/);
  assert.match(bgBlock, /resizeEdgeState\.update\(left: left, bottom: bottom, for: self\)/);
  assert.match(bgBlock, /resizeEdgeState\.zone\(in: self, localPoint: localPoint, isActive: isResizeEdgeActive\)/);
  assert.match(bgBlock, /bounds\.contains\(localPoint\) && resizeEdgeZone\(forLocalPoint: localPoint\) == \.none/);
  assert.match(bgBlock, /if resizeEdgeZone\(forSuperviewPoint: point\) != \.none \{\s*return nil\s*\}/);
  assert.match(bgBlock, /override func cursorUpdate\(with event: NSEvent\)/);
  assert.match(bgBlock, /resizeEdgeState\.handleCursorUpdate\(in: self, event: event\)/);
  assert.match(bgBlock, /override func resetCursorRects\(\)/);
  assert.match(bgBlock, /resizeEdgeState\.registerCursorRects\(in: self, isActive: isResizeEdgeActive\)/);
  assert.match(swiftSrc, /extension BackgroundAutomationWebView: ResizeEdgePassThroughWebView \{\}/);

  const winBlock = extractBalancedBlock(swiftSrc, "private final class UnifiedTitlebarWindow: NSWindow");
  assert.match(winBlock, /super\.sendEvent\(event\)\s*if event\.type == \.mouseMoved \{\s*resizeEdgeCursorCoordinator\.update\(in: self, for: event\)\s*\}/);
  assert.match(winBlock, /bounds\.contains\(localPoint\) && bgWV\.resizeEdgeZone\(forLocalPoint: localPoint\) == \.none/);

  assert.match(swiftSrc, /win\.acceptsMouseMovedEvents = true/);
  assert.match(swiftSrc, /lastBrowserDevtoolsOpen = boolValue\(dict\["devtoolsOpen"\]\)/);

  const hideBrowserBlock = extractBalancedBlock(swiftSrc, "private func hideBrowserWebView(disableInspect: Bool)");
  assert.match(hideBrowserBlock, /lastBrowserDevtoolsOpen = false/);

  const hideSlotBlock = extractBalancedBlock(swiftSrc, "private func hideSlotWebView(_ slot: BrowserChatSlot, disableInspect: Bool = false)");
  assert.match(hideSlotBlock, /bg\.setResizeEdgePassThrough\(left: 0, bottom: 0\)/);
  assert.match(hideSlotBlock, /fg\.setResizeEdgePassThrough\(left: 0, bottom: 0\)/);

  const applyBoundsBlock = extractBalancedBlock(swiftSrc, "private func applyBrowserBounds()");
  assert.match(applyBoundsBlock, /let leftInset:\s*Double\s*=\s*css\.width > 12 \? 1\.0 : 0\.0/);
  assert.match(applyBoundsBlock, /let leftPassThrough:\s*CGFloat\s*=\s*\(css\.width > 12 && abs\(clamped\.minX - rawRect\.minX\) < 0\.5\)\s*\?\s*ResizeEdgePassThrough\.leftWidth\s*:\s*0\.0/);
  assert.match(applyBoundsBlock, /let bottomPassThrough:\s*CGFloat\s*=\s*\(lastBrowserDevtoolsOpen && css\.height > 14 && abs\(clamped\.minY - rawRect\.minY\) < 0\.5\)\s*\?\s*ResizeEdgePassThrough\.bottomHeight\s*:\s*0\.0/);
  assert.match(applyBoundsBlock, /bg\.setResizeEdgePassThrough\(left: leftPassThrough, bottom: bottomPassThrough\)/);
  assert.match(applyBoundsBlock, /fg\.setResizeEdgePassThrough\(left: leftPassThrough, bottom: bottomPassThrough\)/);
});
