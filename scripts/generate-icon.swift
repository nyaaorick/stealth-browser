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
    let s = CGFloat(px)
    let colorSpace = CGColorSpaceCreateDeviceRGB()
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

    let rect = CGRect(x: 0, y: 0, width: s, height: s)
    let pad = s * 0.08
    let box = rect.insetBy(dx: pad, dy: pad)
    let radius = box.width * 0.225
    let squircle = CGPath(roundedRect: box, cornerWidth: radius, cornerHeight: radius, transform: nil)

    ctx.saveGState()
    ctx.addPath(squircle)
    ctx.clip()

    let bgColors = [
        CGColor(red: 0.07, green: 0.09, blue: 0.14, alpha: 1.0),
        CGColor(red: 0.12, green: 0.18, blue: 0.30, alpha: 1.0),
    ] as CFArray
    if let grad = CGGradient(colorsSpace: colorSpace, colors: bgColors, locations: [0.0, 1.0]) {
        ctx.drawLinearGradient(grad, start: CGPoint(x: 0, y: s), end: CGPoint(x: s, y: 0), options: [])
    }

    // Outer subtle cyan rim
    ctx.setStrokeColor(CGColor(red: 0.22, green: 0.78, blue: 0.96, alpha: 0.55))
    ctx.setLineWidth(max(1.0, s * 0.02))
    ctx.addPath(squircle)
    ctx.strokePath()

    // Stylized stealth visor / eye arc
    let cx = s * 0.5
    let cy = s * 0.5
    let rx = s * 0.29
    let ry = s * 0.17

    let eyePath = CGMutablePath()
    eyePath.move(to: CGPoint(x: cx - rx, y: cy))
    eyePath.addQuadCurve(to: CGPoint(x: cx + rx, y: cy), control: CGPoint(x: cx, y: cy + ry * 1.45))
    eyePath.addQuadCurve(to: CGPoint(x: cx - rx, y: cy), control: CGPoint(x: cx, y: cy - ry * 1.45))
    eyePath.closeSubpath()

    ctx.setStrokeColor(CGColor(red: 0.35, green: 0.86, blue: 1.0, alpha: 0.95))
    ctx.setLineWidth(max(1.5, s * 0.045))
    ctx.addPath(eyePath)
    ctx.strokePath()

    let pupilR = s * 0.085
    ctx.setFillColor(CGColor(red: 0.35, green: 0.86, blue: 1.0, alpha: 0.95))
    ctx.fillEllipse(in: CGRect(x: cx - pupilR, y: cy - pupilR, width: pupilR * 2, height: pupilR * 2))

    ctx.restoreGState()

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
