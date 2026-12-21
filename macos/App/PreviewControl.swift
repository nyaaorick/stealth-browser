import AppKit
import Carbon

// Both modes hand keyboard ownership to the verified Chrome process. No key monitor.
@MainActor
final class ChromeFocus {
    static let shared = ChromeFocus()
    private var owner: (name: String, app: NSRunningApplication)?
    private var previousSource: TISInputSource?
    private var timeout: Task<Void, Never>?
    private var pendingProfile: String?

    static func browser(_ raw: Int) -> NSRunningApplication? {
        guard let pid = pid_t(exactly: raw), pid > 0,
              let app = NSRunningApplication(processIdentifier: pid),
              AppPaths.matchesKernelExecutable(app.executableURL) else { return nil }
        return app
    }

    static func request(_ app: NSRunningApplication) {
        if app.isHidden { app.unhide() }
        NSApp.keyWindow?.resignKey()
        if #available(macOS 14, *), NSApp.isActive {
            NSApp.yieldActivation(to: app)
            if app.activate(from: .current, options: [.activateAllWindows]) { return }
        }
        app.activate(options: [.activateAllWindows, .activateIgnoringOtherApps])
    }

    static func front(_ app: NSRunningApplication) -> Bool {
        !app.isTerminated && app.isActive &&
            NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier &&
            NSApp.keyWindow == nil
    }

    func show(pid: Int, profile: String, activate: Bool = true) {
        guard let app = Self.browser(pid) else { return }
        if !activate && (owner?.app == app || pendingProfile == profile) { return }
        stop()
        if activate { Self.request(app) }
        pendingProfile = profile
        timeout = Task { @MainActor in
            // Allow macOS to finish restoring the input source for the newly key window.
            try? await Task.sleep(nanoseconds: 100_000_000)
            for _ in 0..<30 {
                try? await Task.sleep(nanoseconds: 20_000_000)
                guard !Task.isCancelled else { return }
                if Self.front(app) {
                    begin(app, profile: profile)
                    return
                }
            }
            pendingProfile = nil
        }
    }

    private func id(_ source: TISInputSource) -> String? {
        guard let value = TISGetInputSourceProperty(source, kTISPropertyInputSourceID) else { return nil }
        return Unmanaged<CFString>.fromOpaque(value).takeUnretainedValue() as String
    }

    func begin(_ app: NSRunningApplication, profile: String) {
        guard Self.front(app) else { return }
        stop()
        owner = (profile, app)
        // Cadence's English mode can consume printable keys in managed Chrome.
        // Switch once on entry, never override an intentional change while typing.
        let current = TISCopyCurrentKeyboardInputSource().takeRetainedValue()
        guard id(current) == "com.nyaaorick.inputmethod.Cadence.English",
              let enabled = TISCreateInputSourceList(nil, false).takeRetainedValue() as? [TISInputSource],
              let abc = enabled.first(where: { id($0) == "com.apple.keylayout.ABC" }),
              TISSelectInputSource(abc) == noErr else { return }
        previousSource = current
    }

    func activationChanged(_ pid: pid_t) {
        if let owner, owner.app.processIdentifier != pid { stop() }
    }

    func end(profile: String) {
        if owner?.name == profile || pendingProfile == profile { stop() }
    }

    func stop() {
        timeout?.cancel()
        timeout = nil
        pendingProfile = nil
        owner = nil
        if let previousSource, id(TISCopyCurrentKeyboardInputSource().takeRetainedValue()) == "com.apple.keylayout.ABC" {
            TISSelectInputSource(previousSource)
        }
        previousSource = nil
    }
}

@MainActor
final class PreviewControl {
    let name: String
    let token: String
    weak var preview: InteractivePreview?
    init(name: String, token: String) {
        self.name = name
        self.token = token
    }
    func cancel() { preview?.deactivate() }
}

// ScreenCaptureKit captures the entire display, including its menu bar.
// Both rectangles are in global Quartz points with a top-left origin.
struct PointerRoute {
    let preview: CGRect
    let display: CGRect
    let browser: CGRect

    func destination(_ point: CGPoint) -> CGPoint {
        let x = display.minX + (point.x - preview.minX) * display.width / preview.width
        let y = display.minY + (point.y - preview.minY) * display.height / preview.height
        return CGPoint(x: min(browser.maxX - 6, max(browser.minX + 6, x)),
                       y: min(browser.maxY - 6, max(browser.minY + 6, y)))
    }

    func exit(_ point: CGPoint) -> CGPoint {
        var x = preview.minX + (point.x - display.minX) * preview.width / display.width
        var y = preview.minY + (point.y - display.minY) * preview.height / display.height
        if point.x <= browser.minX + 1 { x = preview.minX - 6 }
        else if point.x >= browser.maxX - 2 { x = preview.maxX + 6 }
        else if point.y <= browser.minY + 1 { y = preview.minY - 6 }
        else { y = preview.maxY + 6 }
        return CGPoint(x: min(preview.maxX + 6, max(preview.minX - 6, x)),
                       y: min(preview.maxY + 6, max(preview.minY - 6, y)))
    }
}

class InteractivePreview: NSView {
    private weak var control: PreviewControl?
    private var profile: ProfileLiveState?
    private var timer: Timer?
    private var chrome: NSRunningApplication?
    private var route: PointerRoute?
    private var previous: CGPoint?
    private var blockedUntil: TimeInterval = 0
    private var deadline: TimeInterval = 0
    private var nextCheck: TimeInterval = 0
    private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }

    func configure(profile: ProfileLiveState, control: PreviewControl?) {
        guard let control, profile.name == control.name, profile.takeoverActive, !profile.windowVisible,
              profile.browserRunning, let pid = profile.browserPid, profile.vdisplay != nil else {
            deactivate()
            return
        }
        if self.control === control, self.profile?.browserPid == pid,
           self.profile?.browserGeneration == profile.browserGeneration, self.profile?.vdisplay == profile.vdisplay { return }
        deactivate()
        guard let app = ChromeFocus.browser(pid) else { return }
        self.profile = profile
        self.control = control
        control.preview = self
        chrome = app
        previous = CGEvent(source: nil)?.location
        blockedUntil = now + 0.25
        // Poll only in Take Over. Tracking-area exits also fire for the warp itself.
        let timer = Timer(timeInterval: 1.0 / 90, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.tick() }
        }
        self.timer = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    func deactivate() {
        timer?.invalidate()
        timer = nil
        leave()
        if control?.preview === self { control?.preview = nil }
        control = nil
        profile = nil
        chrome = nil
    }

    // The captured image includes the menu strip. Do not add a second inset.
    private func previewRect(_ window: NSWindow, display: CGRect) -> CGRect? {
        let frame = window.convertToScreen(convert(bounds, to: nil))
        let scale = min(frame.width / display.width, frame.height / display.height)
        guard scale > 0 else { return nil }
        let width = display.width * scale, height = display.height * scale
        let result = CGRect(x: frame.midX - width / 2,
                            y: CGDisplayBounds(CGMainDisplayID()).height - frame.midY - height / 2,
                            width: width, height: height)
        return result.intersects(display) ? nil : result
    }

    // A shared virtual display can have another profile's windows behind this one.
    private func browserRect(_ pid: pid_t, display: CGRect) -> CGRect? {
        guard let windows = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String:Any]]
        else { return nil }
        for info in windows {
            guard info[kCGWindowLayer as String] as? Int == 0,
                  let dict = info[kCGWindowBounds as String] as? NSDictionary,
                  let frame = CGRect(dictionaryRepresentation: dict), frame.intersects(display),
                  frame.width > 80, frame.height > 40 else { continue }
            guard info[kCGWindowOwnerPID as String] as? Int32 == pid else { return nil }
            if frame.width > 320, frame.height > 200 { return frame.intersection(display) }
        }
        return nil
    }

    private func tick() {
        guard let app = chrome, let profile, let id = profile.vdisplay?.displayId,
              let window, window.isVisible, !app.isTerminated,
              let point = CGEvent(source: nil)?.location else { leave(); return }
        let moved = previous != point
        previous = point
        if let route {
            let box = route.browser
            if point.x <= box.minX + 1 || point.x >= box.maxX - 2 || point.y <= box.minY + 1 || point.y >= box.maxY - 2 {
                leave(at: point)
            } else if now >= nextCheck {
                nextCheck = now + 0.2
                if !ChromeFocus.front(app) || CGDisplayBounds(id) != route.display ||
                    browserRect(app.processIdentifier, display: route.display) == nil { leave() }
            }
            return
        }
        guard (moved || deadline > 0), now >= blockedUntil else { return }
        let screen = CGDisplayBounds(id)
        guard !screen.isEmpty, let host = previewRect(window, display: screen), host.contains(point),
              NSWindow.windowNumber(at: NSEvent.mouseLocation, belowWindowWithWindowNumber: 0) == window.windowNumber,
              NSEvent.pressedMouseButtons == 0 else { deadline = 0; return }
        if deadline == 0 {
            deadline = now + 0.5
            ChromeFocus.request(app)
        }
        if now > deadline {
            deadline = 0
            blockedUntil = now + 1
            AppStore.shared.lastError = "Chrome could not take focus. Right-click Release and choose Show on Desktop."
            return
        }
        guard ChromeFocus.front(app), let browser = browserRect(app.processIdentifier, display: screen) else { return }
        let path = PointerRoute(preview: host, display: screen, browser: browser)
        deadline = 0
        guard CGWarpMouseCursorPosition(path.destination(point)) == .success else { return }
        route = path
        nextCheck = now + 0.2
        ChromeFocus.shared.begin(app, profile: profile.name)
        AppStore.shared.insideChrome = true
    }

    private func leave(at point: CGPoint? = nil) {
        deadline = 0
        guard let path = route else { return }
        route = nil
        blockedUntil = now + 0.15
        let current = CGEvent(source: nil)?.location
        if point != nil || current.map(path.display.contains) == true {
            let edge = point ?? CGPoint(x: path.browser.midX, y: path.browser.maxY)
            CGWarpMouseCursorPosition(path.exit(edge))
        }
        if let profile { ChromeFocus.shared.end(profile: profile.name) }
        DispatchQueue.main.async { AppStore.shared.insideChrome = false }
    }
}
