import AppKit
import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import IOSurface
import QuartzCore
import ScreenCaptureKit
import SwiftUI

enum CaptureState: Equatable {
    case idle
    case permissionRequired
    case waitingForDisplay
    case streaming
    case failed(String)
}

struct CaptureTarget: Equatable {
    let displayId: CGDirectDisplayID
    let browserPid: pid_t?
    let browserExe: String?
    let generation: Int?
}

final class DisplayCaptureManager: NSObject, ObservableObject, SCStreamOutput, SCStreamDelegate {
    @Published private(set) var state: CaptureState = .idle
    @Published private(set) var activeDisplayId: UInt32?
    private(set) var latestSurface: IOSurfaceRef?

    private let sampleQueue = DispatchQueue(label: "com.pixelpsyche.stealthbrowser.capture", qos: .userInteractive)
    private let maxRetryAttempts = 20
    private let retryDelaySeconds: TimeInterval = 0.35
    private let maxEmptyStreamRestarts = 3
    private let frameWatchdogDelaySeconds: TimeInterval = 1.5

    private let hosts = NSHashTable<PreviewHostNSView>.weakObjects()
    private var stream: SCStream?
    private var pendingStream: SCStream?
    private var desiredTarget: CaptureTarget?
    private var activeTarget: CaptureTarget?
    private var inFlightTarget: CaptureTarget?
    private var transitionNonce: UInt64 = 0
    private var retryWorkItem: DispatchWorkItem?
    private var retryAttempt = 0
    private var hasReceivedFrameForActiveStream = false
    private var frameWatchdogWorkItem: DispatchWorkItem?
    private var emptyStreamRestartCount = 0

    func attachHost(_ host: PreviewHostNSView) {
        if !hosts.contains(host) {
            hosts.add(host)
        }
        host.updateSurface(latestSurface)
    }

    func detachHost(_ host: PreviewHostNSView) {
        hosts.remove(host)
    }

    private func broadcastSurface(_ surface: IOSurfaceRef?) {
        latestSurface = surface
        for host in hosts.allObjects {
            host.updateSurface(surface)
        }
    }

    func updateTarget(
        displayId: CGDirectDisplayID?,
        browserPid: pid_t?,
        browserExe: String? = nil,
        generation: Int?,
        shouldStream: Bool,
        takeoverActive: Bool
    ) {
        guard shouldStream, !takeoverActive, let targetId = displayId, targetId > 0 else {
            stopCapture()
            return
        }

        if !CGPreflightScreenCaptureAccess() {
            stopCapture(nextState: .permissionRequired)
            return
        }

        let validPid: pid_t? = if let p = browserPid, p > 0 { p } else { nil }
        let normalizedExe: String? = {
            guard let raw = browserExe?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
                return nil
            }
            return AppPaths.canonicalPath(URL(fileURLWithPath: raw))
        }()
        let nextTarget = CaptureTarget(
            displayId: targetId,
            browserPid: validPid,
            browserExe: normalizedExe,
            generation: generation
        )

        if activeTarget == nextTarget && stream != nil && state == .streaming {
            return
        }

        if desiredTarget == nextTarget && (inFlightTarget == nextTarget || retryWorkItem != nil) {
            return
        }

        cancelRetry()
        retryAttempt = 0
        emptyStreamRestartCount = 0
        desiredTarget = nextTarget
        startCapture(target: nextTarget)
    }

    func requestScreenRecordingPermission() {
        let granted = CGRequestScreenCaptureAccess()
        if !granted, let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") {
            NSWorkspace.shared.open(url)
        }
    }

    func stopCapture(nextState: CaptureState = .idle) {
        cancelRetry()
        cancelFrameWatchdog()
        transitionNonce &+= 1
        desiredTarget = nil
        inFlightTarget = nil
        activeTarget = nil
        activeDisplayId = nil
        retryAttempt = 0
        hasReceivedFrameForActiveStream = false
        emptyStreamRestartCount = 0

        let existing = stream
        let pending = pendingStream
        stream = nil
        pendingStream = nil
        broadcastSurface(nil)
        state = nextState

        if let existing {
            existing.stopCapture { _ in }
        }
        if let pending, pending !== existing {
            pending.stopCapture { _ in }
        }
    }

    private func cancelRetry() {
        retryWorkItem?.cancel()
        retryWorkItem = nil
    }

    private func cancelFrameWatchdog() {
        frameWatchdogWorkItem?.cancel()
        frameWatchdogWorkItem = nil
    }

    private func scheduleFrameWatchdog(for target: CaptureTarget, nonce: UInt64, stream: SCStream) {
        cancelFrameWatchdog()
        guard !hasReceivedFrameForActiveStream else { return }
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.frameWatchdogWorkItem = nil
            guard self.transitionNonce == nonce,
                  self.desiredTarget == target,
                  self.stream === stream,
                  !self.hasReceivedFrameForActiveStream else {
                return
            }
            if self.emptyStreamRestartCount < self.maxEmptyStreamRestarts {
                self.emptyStreamRestartCount += 1
                self.startCapture(target: target)
            }
        }
        frameWatchdogWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + frameWatchdogDelaySeconds, execute: work)
    }

    private func scheduleRetry(for target: CaptureTarget, nonce: UInt64, timeoutMessage: String) {
        cancelRetry()
        retryAttempt += 1
        guard retryAttempt <= maxRetryAttempts else {
            state = .failed(timeoutMessage)
            return
        }
        state = .waitingForDisplay
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.retryWorkItem = nil
            guard self.transitionNonce == nonce, self.desiredTarget == target else { return }
            self.startCapture(target: target)
        }
        retryWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + retryDelaySeconds, execute: work)
    }

    private func resolveTargetApplication(
        in content: SCShareableContent,
        display: SCDisplay,
        target: CaptureTarget
    ) -> SCRunningApplication? {
        if let pid = target.browserPid, pid > 0 {
            guard let app = content.applications.first(where: { $0.processID == pid }) else {
                return nil
            }
            if let runningApp = NSRunningApplication(processIdentifier: pid),
               let exeURL = runningApp.executableURL {
                let matchesExpectedExe = target.browserExe.map {
                    AppPaths.pathsEqual(exeURL, URL(fileURLWithPath: $0))
                } ?? false
                let matchesKernel = AppPaths.matchesKernelExecutable(exeURL)
                if !matchesExpectedExe && !matchesKernel && app.bundleIdentifier != "com.google.Chrome" {
                    return nil
                }
            }
            return app
        }

        // Only when browserPid is absent, allow matching a unique verified embedded kernel app
        // that owns a window inside this virtual display's bounds (never host Chrome).
        let displayFrame = display.frame
        var matchedByPid: [pid_t: SCRunningApplication] = [:]
        for window in content.windows {
            guard let owner = window.owningApplication else { continue }
            guard window.frame.intersects(displayFrame) else { continue }
            guard let runningApp = NSRunningApplication(processIdentifier: owner.processID),
                  let exeURL = runningApp.executableURL else {
                continue
            }
            let matchesExpectedExe = target.browserExe.map {
                AppPaths.pathsEqual(exeURL, URL(fileURLWithPath: $0))
            } ?? false
            if matchesExpectedExe || AppPaths.matchesKernelExecutable(exeURL) {
                matchedByPid[owner.processID] = owner
            }
        }
        guard matchedByPid.count == 1 else { return nil }
        return matchedByPid.values.first
    }

    private func startCapture(target: CaptureTarget) {
        cancelFrameWatchdog()
        transitionNonce &+= 1
        let nonce = transitionNonce
        inFlightTarget = target
        activeTarget = nil
        activeDisplayId = nil
        hasReceivedFrameForActiveStream = false
        state = .waitingForDisplay

        if let existing = stream {
            stream = nil
            existing.stopCapture { _ in }
        }
        if let pending = pendingStream {
            pendingStream = nil
            pending.stopCapture { _ in }
        }
        broadcastSurface(nil)

        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { [weak self] content, error in
            DispatchQueue.main.async {
                guard let self else { return }
                guard self.transitionNonce == nonce, self.desiredTarget == target else {
                    if self.desiredTarget == nil { self.state = .idle }
                    return
                }
                self.inFlightTarget = nil

                if !CGPreflightScreenCaptureAccess() {
                    self.stopCapture(nextState: .permissionRequired)
                    return
                }

                if let error {
                    self.state = .failed(error.localizedDescription)
                    return
                }

                guard let content,
                      let display = content.displays.first(where: { $0.displayID == target.displayId }) else {
                    self.scheduleRetry(
                        for: target,
                        nonce: nonce,
                        timeoutMessage: "Virtual display #\(target.displayId) is not available yet."
                    )
                    return
                }

                guard let targetApp = self.resolveTargetApplication(in: content, display: display, target: target) else {
                    let msg: String
                    if let pid = target.browserPid {
                        msg = "Chrome process (pid \(pid)) is not visible to ScreenCaptureKit yet."
                    } else {
                        msg = "Waiting for verified Chrome process on display #\(target.displayId)."
                    }
                    self.scheduleRetry(for: target, nonce: nonce, timeoutMessage: msg)
                    return
                }

                let filter = SCContentFilter(display: display, including: [targetApp], exceptingWindows: [])
                let cfg = SCStreamConfiguration()
                let maxPreviewW = 1440
                let maxPreviewH = 900
                let srcW = max(1, display.width)
                let srcH = max(1, display.height)
                let scale = min(1.0, min(Double(maxPreviewW) / Double(srcW), Double(maxPreviewH) / Double(srcH)))
                cfg.width = max(320, Int(Double(srcW) * scale))
                cfg.height = max(200, Int(Double(srcH) * scale))
                cfg.scalesToFit = true
                cfg.minimumFrameInterval = CMTime(value: 1, timescale: 15)
                cfg.queueDepth = 3
                cfg.capturesAudio = false
                cfg.showsCursor = true
                cfg.pixelFormat = kCVPixelFormatType_32BGRA

                let newStream = SCStream(filter: filter, configuration: cfg, delegate: self)
                do {
                    try newStream.addStreamOutput(self, type: .screen, sampleHandlerQueue: self.sampleQueue)
                } catch {
                    self.state = .failed(error.localizedDescription)
                    return
                }

                self.inFlightTarget = target
                self.pendingStream = newStream
                newStream.startCapture { [weak self] err in
                    DispatchQueue.main.async {
                        guard let self else { return }
                        if self.pendingStream === newStream {
                            self.pendingStream = nil
                        }
                        guard self.transitionNonce == nonce, self.desiredTarget == target else {
                            newStream.stopCapture { _ in }
                            return
                        }
                        self.inFlightTarget = nil
                        if !CGPreflightScreenCaptureAccess() {
                            self.stopCapture(nextState: .permissionRequired)
                            return
                        }
                        if let err {
                            self.stream = nil
                            self.activeTarget = nil
                            self.activeDisplayId = nil
                            self.hasReceivedFrameForActiveStream = false
                            self.cancelFrameWatchdog()
                            self.broadcastSurface(nil)
                            self.state = .failed(err.localizedDescription)
                        } else {
                            self.stream = newStream
                            self.activeTarget = target
                            self.activeDisplayId = target.displayId
                            self.retryAttempt = 0
                            self.state = .streaming
                            self.scheduleFrameWatchdog(for: target, nonce: nonce, stream: newStream)
                        }
                    }
                }
            }
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of outputType: SCStreamOutputType) {
        guard outputType == .screen, sampleBuffer.isValid else { return }
        guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let statusRaw = attachments.first?[.status] as? Int,
              let status = SCFrameStatus(rawValue: statusRaw),
              status == .complete || status == .started else {
            return
        }
        if let rectDict = attachments.first?[.contentRect] as? NSDictionary,
           let rect = CGRect(dictionaryRepresentation: rectDict as CFDictionary),
           rect.width < 1 || rect.height < 1 {
            return
        }
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer),
              let surfaceRef = CVPixelBufferGetIOSurface(pixelBuffer)?.takeUnretainedValue() else {
            return
        }
        DispatchQueue.main.async { [weak self] in
            _ = sampleBuffer
            guard let self, self.stream === stream || self.pendingStream === stream else { return }
            self.hasReceivedFrameForActiveStream = true
            self.emptyStreamRestartCount = 0
            self.cancelFrameWatchdog()
            self.broadcastSurface(surfaceRef)
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.stream === stream || self.pendingStream === stream else { return }
            if self.stream === stream {
                self.stream = nil
            }
            if self.pendingStream === stream {
                self.pendingStream = nil
            }
            self.activeTarget = nil
            self.activeDisplayId = nil
            self.hasReceivedFrameForActiveStream = false
            self.cancelFrameWatchdog()
            self.broadcastSurface(nil)
            if !CGPreflightScreenCaptureAccess() {
                self.state = .permissionRequired
            } else {
                self.state = .failed(error.localizedDescription)
            }
        }
    }
}

final class PreviewHostNSView: NSView {
    private weak var manager: DisplayCaptureManager?
    let contentLayer: CALayer = {
        let layer = CALayer()
        layer.contentsGravity = .resizeAspect
        layer.backgroundColor = NSColor.black.cgColor
        layer.isOpaque = true
        layer.actions = [
            "contents": NSNull(),
            "bounds": NSNull(),
            "position": NSNull(),
            "frame": NSNull(),
        ]
        return layer
    }()

    init(manager: DisplayCaptureManager) {
        self.manager = manager
        super.init(frame: .zero)

        let rootLayer = CALayer()
        rootLayer.backgroundColor = NSColor.black.cgColor
        rootLayer.isOpaque = true
        rootLayer.masksToBounds = true
        rootLayer.actions = [
            "bounds": NSNull(),
            "position": NSNull(),
            "frame": NSNull(),
            "sublayers": NSNull(),
        ]
        rootLayer.addSublayer(contentLayer)

        // Assign layer BEFORE enabling wantsLayer so AppKit treats this as a layer-hosting view.
        self.layer = rootLayer
        self.wantsLayer = true
        self.layerContentsRedrawPolicy = .never

        manager.attachHost(self)
        updateLayoutMetrics()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func detach() {
        manager?.detachHost(self)
        manager = nil
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        contentLayer.contents = nil
        CATransaction.commit()
    }

    func updateSurface(_ surface: IOSurfaceRef?) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        contentLayer.contents = surface
        contentLayer.frame = bounds
        CATransaction.commit()
    }

    func updateLayoutMetrics() {
        let scale = window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2.0
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        layer?.contentsScale = scale
        contentLayer.contentsScale = scale
        contentLayer.frame = bounds
        CATransaction.commit()
    }

    override func layout() {
        super.layout()
        updateLayoutMetrics()
    }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        updateLayoutMetrics()
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window != nil {
            manager?.attachHost(self)
            updateLayoutMetrics()
        }
    }
}

struct LivePreviewCanvas: NSViewRepresentable {
    let capture: DisplayCaptureManager

    func makeNSView(context: Context) -> PreviewHostNSView {
        PreviewHostNSView(manager: capture)
    }

    func updateNSView(_ nsView: PreviewHostNSView, context: Context) {
        nsView.updateLayoutMetrics()
    }

    static func dismantleNSView(_ nsView: PreviewHostNSView, coordinator: ()) {
        nsView.detach()
    }
}
