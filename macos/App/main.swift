import AppKit
import SwiftUI

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSPopoverDelegate, NSWindowDelegate {
    private let store = AppStore.shared
    private let capture = DisplayCaptureManager()
    private let updater = AppUpdater()
    private var hostState = MonitorHostState()

    private var statusItem: NSStatusItem!
    private var popover: NSPopover!
    private var floatingPanel: MonitorPanel?
    private var originalFrame: NSRect?
    private var originalPopoverSize: NSSize?
    private var controlScreenObserver: NSObjectProtocol?
    private var controlHost: NSScreen?
    private var statusObserverTimer: Timer?
    private var workspaceActivationObserver: NSObjectProtocol?
    private var spaceChangeObserver: NSObjectProtocol?

    nonisolated func applicationDidFinishLaunching(_ notification: Notification) {
        MainActor.assumeIsolated {
            setupMenuAndPopover()
        }
    }

    @MainActor
    private func setupMenuAndPopover() {
        NSApp.setActivationPolicy(.accessory)
        updater.start()

        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let btn = statusItem.button {
            btn.image = NSImage(systemSymbolName: "location.north.circle", accessibilityDescription: "Stealth Pilot")
            btn.imagePosition = .imageLeading
            btn.action = #selector(toggleStatusItem(_:))
            btn.target = self
        }

        popover = NSPopover()
        popover.behavior = .transient
        // Avoid overlapping open and close animations during rapid pin changes.
        popover.animates = false
        popover.delegate = self
        popover.contentViewController = makeHostController(isFloating: false)

        statusObserverTimer = Timer.scheduledTimer(withTimeInterval: 0.4, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.updateStatusButton()
            }
        }

        store.onControlChange = { [weak self] enabled in
            self?.resizeForControl(enabled)
        }

        store.onEngineDockActivation = { [weak self] profileName in
            Task { @MainActor [weak self] in
                guard let self, self.store.control == nil, self.store.busyAction != "takeover" else { return }
                self.revealMonitorPanel(for: profileName)
            }
        }

        workspaceActivationObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            guard let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else {
                return
            }
            let pid = app.processIdentifier
            let exeURL = app.executableURL
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.store.handleEngineDockActivation(pid: pid, executableURL: exeURL)
                if pid != ProcessInfo.processInfo.processIdentifier {
                    self.dismissPopoverOnExternalEvent()
                }
            }
        }

        spaceChangeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.activeSpaceDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.dismissPopoverOnExternalEvent()
            }
        }
    }

    nonisolated func application(_ application: NSApplication, open urls: [URL]) {
        for url in urls {
            if let valid = DefaultBrowser.validateIncomingURL(url) {
                Task { @MainActor in
                    AppStore.shared.openURLInBrowser(valid)
                }
            }
        }
    }

    nonisolated func applicationDidResignActive(_ notification: Notification) {
        MainActor.assumeIsolated {
            dismissPopoverOnExternalEvent()
        }
    }

    nonisolated func applicationWillTerminate(_ notification: Notification) {
        MainActor.assumeIsolated {
            if let observer = workspaceActivationObserver {
                NSWorkspace.shared.notificationCenter.removeObserver(observer)
                workspaceActivationObserver = nil
            }
            if let observer = spaceChangeObserver {
                NSWorkspace.shared.notificationCenter.removeObserver(observer)
                spaceChangeObserver = nil
            }
            store.control?.cancel()
            ChromeFocus.shared.stop()
            capture.stopCapture()
        }
    }

    @MainActor
    private func makeHostController(isFloating: Bool) -> NSHostingController<MonitorView> {
        let view = MonitorView(store: store, capture: capture, updater: updater, isFloatingHost: isFloating, onTogglePin: { [weak self] in
            if self?.store.control == nil { self?.togglePinnedPanel() }
        })
        let host = NSHostingController(rootView: view)
        host.view.frame = NSRect(x: 0, y: 0, width: 560, height: 600)
        return host
    }

    private func keepPopover(_ window: NSWindow, on host: NSScreen) {
        guard window.isVisible, !host.frame.intersects(window.frame), NSScreen.screens.contains(host) else { return }
        let area = host.visibleFrame.insetBy(dx: 18, dy: 18)
        window.setFrameOrigin(NSPoint(x: area.maxX - window.frame.width, y: area.maxY - window.frame.height))
    }

    private func resizeForControl(_ enabled: Bool) {
        if !enabled {
            if let observer = controlScreenObserver {
                NotificationCenter.default.removeObserver(observer)
                controlScreenObserver = nil
            }
            popover.behavior = .transient
            if let size = originalPopoverSize {
                originalPopoverSize = nil
                popover.contentSize = size
                if let host = controlHost {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
                        guard let self, self.store.control == nil, self.popover.isShown,
                              let window = self.popover.contentViewController?.view.window else { return }
                        self.keepPopover(window, on: host)
                    }
                }
                controlHost = nil
            }
            if let frame = originalFrame {
                originalFrame = nil
                floatingPanel?.setFrame(frame, display: true, animate: !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion)
            }
            return
        }
        // Resize the existing host. Keep the same capture surface, window and pin state.
        let window = store.isPinnedWindow ? floatingPanel : popover.contentViewController?.view.window
        guard let window else { return }
        let display = store.currentProfile?.vdisplay
        let screen = window.screen ?? NSScreen.main
        let id = screen?.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? UInt32
        guard let host = id == display?.displayId ? NSScreen.screens.first : screen else { return }
        let area = host.visibleFrame.insetBy(dx: 18, dy: 18)
        let aspect = (display?.width ?? 1440) / max(1, display?.height ?? 900)
        let width = min(area.width, max(window.frame.width, min(660, (area.height - 96) * aspect)))
        let height = min(area.height, max(520, width / aspect + 86))
        if store.isPinnedWindow {
            let old = window.frame
            originalFrame = old
            let x = min(max(area.minX, old.midX - width / 2), area.maxX - width)
            let y = min(max(area.minY, old.midY - height / 2), area.maxY - height)
            window.setFrame(NSRect(x: x, y: y, width: width, height: height),
                            display: true, animate: !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion)
        } else {
            popover.behavior = .applicationDefined
            controlHost = host
            originalPopoverSize = popover.contentSize
            popover.contentSize = NSSize(width: width, height: height)
            // AppKit can re-anchor a status popover to the newly active Chrome screen.
            // Keep this same window on the physical display where takeover started.
            let restoreHost: @MainActor () -> Void = { [weak self, weak window] in
                guard let self, self.store.control != nil, let window else { return }
                self.keepPopover(window, on: host)
            }
            controlScreenObserver = NotificationCenter.default.addObserver(
                forName: NSWindow.didChangeScreenNotification, object: window, queue: .main
            ) { _ in
                Task { @MainActor in restoreHost() }
            }
            DispatchQueue.main.async { restoreHost() }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { restoreHost() }
        }
        window.makeKey()
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if store.busyAction == "takeover" { return false }
        if let control = store.control, let profile = store.profiles.first(where: { $0.name == control.name }) {
            store.toggleControl(profile)
            return false
        }
        return true
    }

    @MainActor
    private func currentTransitionContext() -> MonitorTransitionContext {
        let activeWindow = hostState.isPinned
            ? floatingPanel
            : popover.contentViewController?.view.window
        return MonitorTransitionContext(
            controlActive: store.control != nil,
            takeoverBusy: store.busyAction == "takeover",
            hasAttachedSheet: activeWindow?.attachedSheet != nil,
            isPopoverShown: popover.isShown,
            isPanelVisible: floatingPanel?.isVisible ?? false
        )
    }

    @MainActor
    private func statusItemScreenFrame() -> CGRect? {
        guard let btn = statusItem.button, let win = btn.window else { return nil }
        let inWin = btn.convert(btn.bounds, to: nil)
        return win.convertToScreen(inWin)
    }

    @MainActor
    private func applyHostEffects(_ effects: [MonitorHostEffect]) {
        store.isPinnedWindow = hostState.isPinned
        store.isMonitoringVisible = hostState.isVisible

        for effect in effects {
            switch effect {
            case .hidePanelImmediately:
                floatingPanel?.hideImmediately()
            case .closePopoverImmediately:
                if popover.isShown {
                    popover.close()
                }
            case .focusPopover:
                NSApp.activate(ignoringOtherApps: true)
                popover.contentViewController?.view.window?.makeKey()
            case .focusPanel:
                NSApp.activate(ignoringOtherApps: true)
                floatingPanel?.makeKeyAndOrderFront(nil)
            case .showPopover(let activate, let refresh):
                guard let btn = statusItem.button else { return }
                if refresh { store.refreshNow() }
                if activate { NSApp.activate(ignoringOtherApps: true) }
                popover.show(relativeTo: btn.bounds, of: btn, preferredEdge: .minY)
                if let popWindow = popover.contentViewController?.view.window {
                    popWindow.allowsToolTipsWhenApplicationIsInactive = true
                    popWindow.makeKey()
                }
            case .showPanel(let anchorFrame, let activate, let refresh):
                let hostScreen = popover.contentViewController?.view.window?.screen
                    ?? statusItem.button?.window?.screen
                    ?? NSScreen.main
                    ?? NSScreen.screens.first
                let visibleFrame = hostScreen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
                let availableScreens = NSScreen.screens.map(\.visibleFrame)
                let panelSize = floatingPanel?.frame.size ?? MonitorPanel.defaultSize
                let targetFrame = MonitorWindowLayout.floatingFrame(
                    panelSize: panelSize,
                    savedFrame: hostState.savedPanelFrame,
                    popoverFrame: anchorFrame,
                    statusItemFrame: statusItemScreenFrame(),
                    visibleFrame: visibleFrame,
                    availableScreens: availableScreens.isEmpty ? [visibleFrame] : availableScreens
                )
                let panel: MonitorPanel
                if let existing = floatingPanel {
                    panel = existing
                } else {
                    let created = MonitorPanel.makeFloating(frame: targetFrame, delegate: self)
                    created.contentViewController = makeHostController(isFloating: true)
                    floatingPanel = created
                    panel = created
                }
                panel.prepareForPresentation(frame: targetFrame)
                if refresh { store.refreshNow() }
                if activate { NSApp.activate(ignoringOtherApps: true) }
                panel.makeKeyAndOrderFront(nil)
            case .stopCapture:
                capture.stopCapture()
            }
        }
    }

    @MainActor
    private func dismissPopoverOnExternalEvent() {
        let effects = hostState.handleExternalDismissal(ctx: currentTransitionContext())
        applyHostEffects(effects)
    }

    @objc private func toggleStatusItem(_ sender: AnyObject?) {
        Task { @MainActor in
            let effects = hostState.toggleStatusItem(
                ctx: currentTransitionContext(),
                panelFrame: store.control == nil ? floatingPanel?.frame : nil
            )
            applyHostEffects(effects)
        }
    }

    @MainActor
    private func togglePinnedPanel() {
        let effects = hostState.togglePin(
            ctx: currentTransitionContext(),
            popoverFrame: popover.contentViewController?.view.window?.frame,
            panelFrame: store.control == nil ? floatingPanel?.frame : nil
        )
        applyHostEffects(effects)
    }

    @MainActor
    private func revealMonitorPanel(for profileName: String) {
        if store.control == nil && !profileName.isEmpty {
            store.selectedProfile = profileName
        }
        let effects = hostState.revealPanel(
            ctx: currentTransitionContext(),
            popoverFrame: popover.contentViewController?.view.window?.frame
        )
        applyHostEffects(effects)
    }

    nonisolated func popoverWillShow(_ notification: Notification) {
        MainActor.assumeIsolated {
            popover.contentViewController?.view.window?.allowsToolTipsWhenApplicationIsInactive = true
        }
    }

    nonisolated func popoverShouldClose(_ popover: NSPopover) -> Bool {
        MainActor.assumeIsolated {
            let event = NSApp.currentEvent
            let isStatusItemMouseDown = event?.type == .leftMouseDown && event?.window === statusItem.button?.window
            return hostState.shouldClosePopover(
                ctx: currentTransitionContext(),
                isStatusItemMouseDown: isStatusItemMouseDown
            )
        }
    }

    nonisolated func popoverDidClose(_ notification: Notification) {
        MainActor.assumeIsolated {
            let effects = hostState.popoverDidClose(isPopoverShown: popover.isShown)
            applyHostEffects(effects)
        }
    }

    nonisolated func windowWillClose(_ notification: Notification) {
        MainActor.assumeIsolated {
            guard let panel = floatingPanel, (notification.object as? NSWindow) === panel else { return }
            panel.alphaValue = 0
            let effects = hostState.panelWillClose(
                panelFrame: panel.frame,
                controlActive: store.control != nil
            )
            applyHostEffects(effects)
        }
    }

    nonisolated func windowDidMove(_ notification: Notification) {
        MainActor.assumeIsolated {
            guard let panel = floatingPanel,
                  (notification.object as? NSWindow) === panel,
                  panel.isVisible,
                  store.control == nil else { return }
            hostState.savedPanelFrame = panel.frame
        }
    }

    nonisolated func windowDidResize(_ notification: Notification) {
        MainActor.assumeIsolated {
            guard let panel = floatingPanel,
                  (notification.object as? NSWindow) === panel,
                  panel.isVisible,
                  store.control == nil else { return }
            hostState.savedPanelFrame = panel.frame
        }
    }

    @MainActor
    private func updateStatusButton() {
        guard let btn = statusItem.button else { return }
        if let p = store.kernelProgress {
            btn.image = NSImage(systemSymbolName: "arrow.down.circle.fill", accessibilityDescription: "Downloading Chrome Kernel")
            if p.phase == "downloading" && p.totalBytes > 0 {
                btn.title = " \(Int(p.percent.rounded()))%"
            } else {
                btn.title = " Kernel"
            }
            return
        }
        switch store.currentStatusKind {
        case "takeover":
            btn.image = NSImage(systemSymbolName: "hand.raised.circle.fill", accessibilityDescription: "Human Takeover")
            btn.title = " Takeover"
        case "working":
            btn.image = NSImage(systemSymbolName: "bolt.circle.fill", accessibilityDescription: "Agent Active")
            if let caller = store.activeMenuBarCallerText {
                btn.title = " \(caller)"
            } else {
                btn.title = " Active"
            }
        case "idle":
            btn.image = NSImage(systemSymbolName: "location.north.circle.fill", accessibilityDescription: "Browser Running")
            btn.title = ""
        default:
            btn.image = NSImage(systemSymbolName: "location.north.circle", accessibilityDescription: "Sleeping")
            btn.title = ""
        }
    }
}

MainActor.assumeIsolated {
    let app = NSApplication.shared
    let delegate = AppDelegate()
    app.delegate = delegate
    app.run()
}
