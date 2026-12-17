import AppKit
import SwiftUI

final class MonitorPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSPopoverDelegate, NSWindowDelegate {
    private let store = AppStore.shared
    private let capture = DisplayCaptureManager()

    private var statusItem: NSStatusItem!
    private var popover: NSPopover!
    private var floatingPanel: MonitorPanel?
    private var statusObserverTimer: Timer?
    private var workspaceActivationObserver: NSObjectProtocol?

    nonisolated func applicationDidFinishLaunching(_ notification: Notification) {
        MainActor.assumeIsolated {
            setupMenuAndPopover()
        }
    }

    @MainActor
    private func setupMenuAndPopover() {
        NSApp.setActivationPolicy(.accessory)

        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let btn = statusItem.button {
            btn.image = NSImage(systemSymbolName: "eye.circle", accessibilityDescription: "StealthBrowser")
            btn.imagePosition = .imageLeading
            btn.action = #selector(toggleStatusItem(_:))
            btn.target = self
        }

        popover = NSPopover()
        popover.behavior = .transient
        popover.animates = true
        popover.delegate = self
        popover.contentViewController = makeHostController(isFloating: false)

        statusObserverTimer = Timer.scheduledTimer(withTimeInterval: 0.4, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.updateStatusButton()
            }
        }

        store.onEngineDockActivation = { [weak self] profileName in
            Task { @MainActor [weak self] in
                self?.revealMonitorPanel(for: profileName)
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
                self?.store.handleEngineDockActivation(pid: pid, executableURL: exeURL)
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

    nonisolated func applicationWillTerminate(_ notification: Notification) {
        MainActor.assumeIsolated {
            if let observer = workspaceActivationObserver {
                NSWorkspace.shared.notificationCenter.removeObserver(observer)
                workspaceActivationObserver = nil
            }
            capture.stopCapture()
        }
    }

    @MainActor
    private func makeHostController(isFloating: Bool) -> NSHostingController<MonitorView> {
        let view = MonitorView(store: store, capture: capture, isFloatingHost: isFloating, onTogglePin: { [weak self] in
            Task { @MainActor [weak self] in
                self?.togglePinnedPanel()
            }
        })
        let host = NSHostingController(rootView: view)
        host.view.frame = NSRect(x: 0, y: 0, width: 560, height: 600)
        return host
    }

    @objc private func toggleStatusItem(_ sender: AnyObject?) {
        Task { @MainActor in
            if store.isPinnedWindow, let panel = floatingPanel {
                if panel.isVisible {
                    panel.orderOut(nil)
                    store.isMonitoringVisible = false
                    capture.stopCapture()
                } else {
                    panel.orderFront(nil)
                    store.isMonitoringVisible = true
                }
                return
            }

            if popover.isShown {
                popover.performClose(sender)
            } else if let btn = statusItem.button {
                store.isMonitoringVisible = true
                store.refreshNow()
                popover.show(relativeTo: btn.bounds, of: btn, preferredEdge: .minY)
            }
        }
    }

    @MainActor
    private func togglePinnedPanel() {
        if store.isPinnedWindow {
            store.isPinnedWindow = false
            floatingPanel?.orderOut(nil)
            if let btn = statusItem.button {
                store.isMonitoringVisible = true
                popover.show(relativeTo: btn.bounds, of: btn, preferredEdge: .minY)
            }
        } else {
            store.isPinnedWindow = true
            popover.performClose(nil)
            let panel = floatingPanel ?? buildFloatingPanel()
            floatingPanel = panel
            store.isMonitoringVisible = true
            panel.orderFront(nil)
        }
    }

    @MainActor
    private func buildFloatingPanel() -> MonitorPanel {
        let panel = MonitorPanel(
            contentRect: NSRect(x: 120, y: 120, width: 580, height: 620),
            styleMask: [.titled, .closable, .resizable, .utilityWindow, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.title = "StealthBrowser Monitor"
        panel.level = .floating
        panel.isFloatingPanel = true
        panel.isReleasedWhenClosed = false
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.delegate = self
        panel.contentViewController = makeHostController(isFloating: true)
        return panel
    }

    @MainActor
    private func revealMonitorPanel(for profileName: String) {
        if !profileName.isEmpty {
            store.selectedProfile = profileName
        }
        store.isPinnedWindow = true
        if popover.isShown {
            popover.performClose(nil)
        }
        let panel = floatingPanel ?? buildFloatingPanel()
        floatingPanel = panel
        store.isMonitoringVisible = true
        store.refreshNow()
        NSApp.activate(ignoringOtherApps: true)
        panel.makeKeyAndOrderFront(nil)
    }

    nonisolated func popoverShouldClose(_ popover: NSPopover) -> Bool {
        MainActor.assumeIsolated {
            // Keep the transient popover open while its editor or confirmation has focus.
            popover.contentViewController?.view.window?.attachedSheet == nil
        }
    }

    nonisolated func popoverDidClose(_ notification: Notification) {
        Task { @MainActor in
            if !self.store.isPinnedWindow {
                self.store.isMonitoringVisible = false
                self.capture.stopCapture()
            }
        }
    }

    nonisolated func windowWillClose(_ notification: Notification) {
        Task { @MainActor in
            self.store.isPinnedWindow = false
            self.store.isMonitoringVisible = false
            self.capture.stopCapture()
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
            btn.image = NSImage(systemSymbolName: "eye.circle.fill", accessibilityDescription: "Browser Running")
            btn.title = ""
        default:
            btn.image = NSImage(systemSymbolName: "eye.circle", accessibilityDescription: "Sleeping")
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
