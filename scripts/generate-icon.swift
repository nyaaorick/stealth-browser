import AppKit
import CoreGraphics
import Foundation

guard CommandLine.arguments.count >= 2 else {
    fputs("Usage: swift generate-icon.swift <output.icns>\n", stderr)
    exit(1)
}

let outputIcns = URL(fileURLWithPath: CommandLine.arguments[1])
let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("sb-icon-\(UUID().uuidString)")
let iconsetDir = tmpDir.appendingPathComponent("AppIcon.iconset")
try FileManager.default.createDirectory(at: iconsetDir, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(at: tmpDir) }

func renderPng(px: Int, to url: URL) throws {
    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
    guard let ctx = CGContext(
        data: nil,
        width: px,
        height: px,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
        throw NSError(domain: "icon", code: 1)
    }

    func color(_ hex: Int, _ opacity: CGFloat = 1) -> CGColor {
        let red = CGFloat(hex >> 16) / 255
        let green = CGFloat((hex >> 8) & 255) / 255
        let blue = CGFloat(hex & 255) / 255
        return CGColor(colorSpace: colorSpace, components: [red, green, blue, opacity])!
    }

    let scale = CGFloat(px) / 1024
    let small = px <= 32
    ctx.scaleBy(x: scale, y: scale)
    // Snap the smallest tiles to a one- or three-pixel margin.
    let inset: CGFloat = px == 16 ? 64 : (px == 32 ? 96 : 100)
    let tile = CGRect(x: 0, y: 0, width: 1024, height: 1024).insetBy(dx: inset, dy: inset)
    let shell = CGPath(roundedRect: tile, cornerWidth: 188, cornerHeight: 188, transform: nil)
    // Shadow offset and blur use device pixels.
    ctx.saveGState()
    ctx.setShadow(offset: CGSize(width: 0, height: -12 * scale),
                  blur: 26 * scale, color: color(0x080C15, 0.32))
    ctx.addPath(shell)
    ctx.setFillColor(color(0x1B2029))
    ctx.fillPath()
    ctx.restoreGState()

    // A matte rim separates the graphite tile from dark wallpapers.
    if !small {
        ctx.saveGState()
        ctx.addPath(shell)
        ctx.clip()
        ctx.setLineWidth(6)
        ctx.setStrokeColor(color(0xFFFFFF, 0.16))
        ctx.addPath(shell)
        ctx.strokePath()
        ctx.restoreGState()
    }

    // Work from the optical center, with positive y pointing down the tail.
    ctx.translateBy(x: 512, y: 502)
    ctx.scaleBy(x: 1, y: -1)
    func fillMark(_ points: [CGPoint], with ink: CGColor) {
        let path = CGMutablePath()
        if small {
            path.addLines(between: points)
        } else {
            // Start midway along the closing edge so the nose gets the same radius.
            let first = points[0], last = points[points.count - 1]
            path.move(to: CGPoint(x: (first.x + last.x) / 2, y: (first.y + last.y) / 2))
            for i in points.indices {
                path.addArc(tangent1End: points[i], tangent2End: points[(i + 1) % points.count],
                            radius: 6)
            }
        }
        path.closeSubpath()
        ctx.addPath(path)
        ctx.setFillColor(ink)
        ctx.fillPath()
    }

    // Both deltas use a 5:8 sweep. Widen the notch at small sizes to keep it open.
    let span: CGFloat = small ? 320 : 305
    let nose: CGFloat = small ? -296 : -280
    let notch: CGFloat = small ? -64 : -40
    let sweep: CGFloat = 8.0 / 5.0
    let wingY = nose + span * sweep
    let rootY = notch + 96 * sweep
    fillMark([
        CGPoint(x: 0, y: nose),
        CGPoint(x: span, y: wingY),
        CGPoint(x: 96, y: rootY),
        CGPoint(x: 0, y: notch),
        CGPoint(x: -96, y: rootY),
        CGPoint(x: -span, y: wingY),
    ], with: color(0xF8F8F4))

    // Give the orange tip enough coverage to survive the 16 px raster.
    let tail: CGFloat = px == 16 ? 160 : (px == 32 ? 135 : 120)
    let tailY = 48 + tail * sweep
    fillMark([
        CGPoint(x: 0, y: 48),
        CGPoint(x: tail, y: tailY),
        CGPoint(x: 0, y: tailY - 54),
        CGPoint(x: -tail, y: tailY),
    ], with: color(0xFF703D))

    guard let cgImage = ctx.makeImage() else {
        throw NSError(domain: "icon", code: 2)
    }
    let rep = NSBitmapImageRep(cgImage: cgImage)
    guard let pngData = rep.representation(using: .png, properties: [:]) else {
        throw NSError(domain: "icon", code: 3)
    }
    try pngData.write(to: url)
}

let sizes: [(String, Int)] = [
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024),
]

for (filename, px) in sizes {
    try renderPng(px: px, to: iconsetDir.appendingPathComponent(filename))
}

let proc = Process()
proc.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
proc.arguments = ["-c", "icns", iconsetDir.path, "-o", outputIcns.path]
try proc.run()
proc.waitUntilExit()
if proc.terminationStatus != 0 {
    exit(proc.terminationStatus)
}
