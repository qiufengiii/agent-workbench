// Agent Workbench app icon generator.
// Usage: swift macos/make-icon.swift <out.png> <release|dev> [pixelSize=1024]
//
// Concept: a human chat bubble in front, an AI agent sparkle inside it,
// and a translucent "typing" bubble behind — the conversation bridge between
// people and coding agents. Drawn on Apple's 1024 icon grid
// (824pt squircle body with soft drop shadow) so it sits naturally in the Dock.
import Cocoa

let args = CommandLine.arguments
guard args.count >= 3 else {
    FileHandle.standardError.write("usage: make-icon.swift <out.png> <release|dev> [size]\n".data(using: .utf8)!)
    exit(1)
}
let outPath = args[1]
let isDev = args[2].lowercased() == "dev"
let pixelSize = args.count >= 4 ? (Int(args[3]) ?? 1024) : 1024

func rgb(_ hex: UInt32, _ a: CGFloat = 1) -> NSColor {
    NSColor(
        srgbRed: CGFloat((hex >> 16) & 0xFF) / 255,
        green: CGFloat((hex >> 8) & 0xFF) / 255,
        blue: CGFloat(hex & 0xFF) / 255,
        alpha: a
    )
}

// Palette
let bgTop = isDev ? rgb(0xFBBF24) : rgb(0x5B7CFF)
let bgMid = isDev ? rgb(0xF97316) : rgb(0x5B4DF0)
let bgBottom = isDev ? rgb(0xC2410C) : rgb(0x3B1E9E)
let sparkA = isDev ? rgb(0xF59E0B) : rgb(0x3B82F6)
let sparkB = isDev ? rgb(0xDC2626) : rgb(0xA855F7)

guard let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil, pixelsWide: pixelSize, pixelsHigh: pixelSize,
    bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
    colorSpaceName: .calibratedRGB, bytesPerRow: 0, bitsPerPixel: 0
), let gctx = NSGraphicsContext(bitmapImageRep: rep) else {
    exit(2)
}
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = gctx
let ctx = gctx.cgContext
ctx.setShouldAntialias(true)
ctx.interpolationQuality = .high
// Work in the 1024 design grid regardless of output size.
let scale = CGFloat(pixelSize) / 1024
ctx.scaleBy(x: scale, y: scale)
ctx.clear(CGRect(x: 0, y: 0, width: 1024, height: 1024))

// MARK: - Body (squircle + shadow)
let body = NSRect(x: 100, y: 100, width: 824, height: 824)
let bodyPath = NSBezierPath(roundedRect: body, xRadius: 186, yRadius: 186)

ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -12), blur: 28, color: NSColor(white: 0, alpha: 0.35).cgColor)
rgb(0x000000).setFill()
bodyPath.fill()
ctx.restoreGState()

ctx.saveGState()
bodyPath.addClip()
NSGradient(colors: [bgTop, bgMid, bgBottom], atLocations: [0, 0.5, 1], colorSpace: .sRGB)!
    .draw(in: body, angle: -70)
// Soft top-left glow
NSGradient(colors: [NSColor(white: 1, alpha: 0.28), NSColor(white: 1, alpha: 0)])!
    .draw(fromCenter: NSPoint(x: 300, y: 860), radius: 0, toCenter: NSPoint(x: 300, y: 860), radius: 620, options: [])
// Subtle bottom vignette
NSGradient(colors: [NSColor(white: 0, alpha: 0), NSColor(white: 0, alpha: 0.18)])!
    .draw(in: body, angle: -90)
ctx.restoreGState()

// Thin inner highlight stroke for depth
ctx.saveGState()
let rim = NSBezierPath(roundedRect: body.insetBy(dx: 2, dy: 2), xRadius: 184, yRadius: 184)
rim.lineWidth = 4
NSColor(white: 1, alpha: 0.16).setStroke()
rim.stroke()
ctx.restoreGState()

// MARK: - Helpers
func sparkle(center c: NSPoint, radius r: CGFloat, fullness f: CGFloat = 0.24) -> NSBezierPath {
    // Four-point star with concave sides; `fullness` pulls the side curves outward.
    let p = NSBezierPath()
    let pts = [
        NSPoint(x: c.x, y: c.y + r), NSPoint(x: c.x + r, y: c.y),
        NSPoint(x: c.x, y: c.y - r), NSPoint(x: c.x - r, y: c.y),
    ]
    p.move(to: pts[0])
    for i in 0..<4 {
        let a = pts[i], b = pts[(i + 1) % 4]
        let ctrl = NSPoint(x: c.x + (a.x - c.x + b.x - c.x) * f,
                           y: c.y + (a.y - c.y + b.y - c.y) * f)
        p.curve(to: b, controlPoint1: ctrl, controlPoint2: ctrl)
    }
    p.close()
    return p
}

func bubble(rect: NSRect, radius: CGFloat, tail: NSBezierPath) -> [NSBezierPath] {
    [NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius), tail]
}

func fill(_ parts: [NSBezierPath], gradient: NSGradient, angle: CGFloat, bounds: NSRect) {
    for part in parts {
        ctx.saveGState()
        part.addClip()
        gradient.draw(in: bounds, angle: angle)
        ctx.restoreGState()
    }
}

// MARK: - Back bubble (agent typing, translucent)
let backRect = NSRect(x: 420, y: 480, width: 400, height: 290)
let backTail = NSBezierPath()
backTail.move(to: NSPoint(x: 740, y: 560))
backTail.curve(to: NSPoint(x: 846, y: 430), controlPoint1: NSPoint(x: 755, y: 505), controlPoint2: NSPoint(x: 801, y: 449))
backTail.curve(to: NSPoint(x: 662, y: 495), controlPoint1: NSPoint(x: 772, y: 425), controlPoint2: NSPoint(x: 713, y: 453))
backTail.close()
let backParts = bubble(rect: backRect, radius: 128, tail: backTail)

// Draw the bubble opaque inside a layer, then composite the whole layer
// translucently so the tail/body overlap doesn't double up.
ctx.saveGState()
ctx.setAlpha(0.34)
ctx.beginTransparencyLayer(auxiliaryInfo: nil)
fill(backParts,
     gradient: NSGradient(colors: [NSColor(white: 1, alpha: 1), NSColor(white: 1, alpha: 0.75)])!,
     angle: -90, bounds: NSRect(x: 420, y: 420, width: 440, height: 360))
ctx.endTransparencyLayer()
ctx.restoreGState()
// typing dots
for (i, x) in [560.0, 630.0, 700.0].enumerated() {
    let d: CGFloat = 42
    let dot = NSBezierPath(ovalIn: NSRect(x: x - d / 2, y: 692 - d / 2, width: d, height: d))
    NSColor(white: 1, alpha: [1.0, 0.82, 0.64][i]).setFill()
    dot.fill()
}

// MARK: - Front bubble (human chat, solid white)
let frontRect = NSRect(x: 214, y: 262, width: 476, height: 360)
let frontTail = NSBezierPath()
frontTail.move(to: NSPoint(x: 290, y: 330))
frontTail.curve(to: NSPoint(x: 186, y: 206), controlPoint1: NSPoint(x: 280, y: 270), controlPoint2: NSPoint(x: 236, y: 226))
frontTail.curve(to: NSPoint(x: 400, y: 280), controlPoint1: NSPoint(x: 270, y: 200), controlPoint2: NSPoint(x: 340, y: 230))
frontTail.close()
let frontParts = bubble(rect: frontRect, radius: 156, tail: frontTail)

ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -18), blur: 40, color: NSColor(white: 0, alpha: 0.28).cgColor)
ctx.beginTransparencyLayer(auxiliaryInfo: nil)
fill(frontParts,
     gradient: NSGradient(colors: [rgb(0xFFFFFF), isDev ? rgb(0xFFF1E0) : rgb(0xE9ECFF)])!,
     angle: -90, bounds: NSRect(x: 180, y: 200, width: 520, height: 430))
ctx.endTransparencyLayer()
ctx.restoreGState()

// MARK: - Agent sparkle inside the front bubble
let sparkGrad = NSGradient(colors: [sparkA, sparkB])!
let bigSpark = sparkle(center: NSPoint(x: 438, y: 442), radius: 122, fullness: 0.2)
ctx.saveGState()
bigSpark.addClip()
sparkGrad.draw(in: NSRect(x: 320, y: 324, width: 236, height: 236), angle: -45)
ctx.restoreGState()

let smallSpark = sparkle(center: NSPoint(x: 576, y: 540), radius: 46, fullness: 0.2)
ctx.saveGState()
smallSpark.addClip()
sparkGrad.draw(in: NSRect(x: 528, y: 494, width: 88, height: 88), angle: -45)
ctx.restoreGState()

let tinySpark = sparkle(center: NSPoint(x: 570, y: 350), radius: 26, fullness: 0.2)
ctx.saveGState()
tinySpark.addClip()
sparkGrad.draw(in: NSRect(x: 542, y: 328, width: 48, height: 48), angle: -45)
ctx.restoreGState()

// MARK: - DEV badge
if isDev {
    let pill = NSRect(x: 552, y: 150, width: 300, height: 104)
    let pillPath = NSBezierPath(roundedRect: pill, xRadius: 52, yRadius: 52)
    ctx.saveGState()
    ctx.setShadow(offset: CGSize(width: 0, height: -6), blur: 16, color: NSColor(white: 0, alpha: 0.3).cgColor)
    rgb(0x1F1309, 0.92).setFill()
    pillPath.fill()
    ctx.restoreGState()
    let attrs: [NSAttributedString.Key: Any] = [
        .font: NSFont.systemFont(ofSize: 66, weight: .heavy),
        .foregroundColor: NSColor.white,
        .kern: 4,
    ]
    let label = NSAttributedString(string: "DEV", attributes: attrs)
    let ls = label.size()
    label.draw(at: NSPoint(x: pill.midX - ls.width / 2 + 2, y: pill.midY - ls.height / 2 + 2))
}

NSGraphicsContext.restoreGraphicsState()
guard let png = rep.representation(using: .png, properties: [:]) else { exit(3) }
do {
    try png.write(to: URL(fileURLWithPath: outPath))
} catch {
    FileHandle.standardError.write("write failed: \(error)\n".data(using: .utf8)!)
    exit(4)
}
