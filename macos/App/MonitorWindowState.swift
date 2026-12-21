import AppKit

struct PinPresentation: Equatable {
    let pinned: Bool

    var symbolName: String {
        pinned ? "pin.fill" : "pin"
    }

    var label: String {
        pinned ? "Unpin to Menu Bar" : "Pin as Floating Window"
    }

    var tooltip: String {
        pinned
            ? "Unpin to Menu Bar (returns to menu bar popover)"
            : "Pin as Floating Window (stays on top across apps)"
    }
}

final class PinButtonControl: NSButton {
    var onClick: (() -> Void)?

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        window?.allowsToolTipsWhenApplicationIsInactive = true
    }

    @objc func togglePin() {
        onClick?()
    }

    func apply(pinned: Bool, enabled: Bool) {
        let presentation = PinPresentation(pinned: pinned)
        image = NSImage(systemSymbolName: presentation.symbolName, accessibilityDescription: presentation.label)
        contentTintColor = pinned ? .controlAccentColor : nil
        setAccessibilityLabel(presentation.label)
        setAccessibilityHelp(presentation.tooltip)
        toolTip = presentation.tooltip
        isEnabled = enabled
    }
}

final class MonitorPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    static let defaultSize = NSSize(width: 580, height: 620)

    @MainActor
    static func makeFloating(frame: NSRect, delegate: NSWindowDelegate?) -> MonitorPanel {
        let panel = MonitorPanel(
            contentRect: frame,
            styleMask: [.titled, .closable, .resizable, .utilityWindow, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.title = "Stealth Pilot Monitor"
        panel.level = .floating
        panel.isFloatingPanel = true
        panel.isReleasedWhenClosed = false
        panel.hidesOnDeactivate = false
        panel.animationBehavior = .none
        panel.allowsToolTipsWhenApplicationIsInactive = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.delegate = delegate
        return panel
    }

    @MainActor
    func hideImmediately() {
        animationBehavior = .none
        alphaValue = 0
        orderOut(nil)
    }

    @MainActor
    func prepareForPresentation(frame: NSRect) {
        animationBehavior = .none
        allowsToolTipsWhenApplicationIsInactive = true
        alphaValue = 1
        setFrame(frame, display: true)
    }
}

enum MonitorWindowLayout {
    static func clamp(_ rect: CGRect, to bounds: CGRect) -> CGRect {
        let width = min(rect.width, bounds.width)
        let height = min(rect.height, bounds.height)
        let x = min(max(bounds.minX, rect.origin.x), bounds.maxX - width)
        let y = min(max(bounds.minY, rect.origin.y), bounds.maxY - height)
        return CGRect(x: x, y: y, width: width, height: height)
    }

    static func floatingFrame(
        panelSize: CGSize,
        savedFrame: CGRect?,
        popoverFrame: CGRect?,
        statusItemFrame: CGRect?,
        visibleFrame: CGRect,
        availableScreens: [CGRect]
    ) -> CGRect {
        if let saved = savedFrame, !saved.isEmpty {
            var bestScreen: CGRect?
            var bestArea: CGFloat = 0
            for screen in availableScreens {
                let overlap = saved.intersection(screen)
                guard !overlap.isNull, !overlap.isEmpty else { continue }
                let area = overlap.width * overlap.height
                if area > bestArea {
                    bestArea = area
                    bestScreen = screen
                }
            }
            if let bestScreen {
                return clamp(saved, to: bestScreen)
            }
        }

        let inset = visibleFrame.insetBy(dx: 8, dy: 8)
        let targetBounds = (inset.width >= 100 && inset.height >= 100) ? inset : visibleFrame

        if let pop = popoverFrame, !pop.isEmpty {
            let candidate = CGRect(
                x: pop.midX - panelSize.width / 2,
                y: pop.maxY - panelSize.height,
                width: panelSize.width,
                height: panelSize.height
            )
            return clamp(candidate, to: targetBounds)
        }

        if let status = statusItemFrame, !status.isEmpty {
            let candidate = CGRect(
                x: status.midX - panelSize.width / 2,
                y: targetBounds.maxY - panelSize.height,
                width: panelSize.width,
                height: panelSize.height
            )
            return clamp(candidate, to: targetBounds)
        }

        let candidate = CGRect(
            x: targetBounds.maxX - panelSize.width,
            y: targetBounds.maxY - panelSize.height,
            width: panelSize.width,
            height: panelSize.height
        )
        return clamp(candidate, to: targetBounds)
    }
}

struct MonitorTransitionContext: Equatable {
    var controlActive: Bool
    var takeoverBusy: Bool
    var hasAttachedSheet: Bool
    var isPopoverShown: Bool
    var isPanelVisible: Bool
}

enum MonitorHostEffect: Equatable {
    case showPopover(activate: Bool, refresh: Bool)
    case closePopoverImmediately
    case focusPopover
    case showPanel(anchorFrame: CGRect?, activate: Bool, refresh: Bool)
    case hidePanelImmediately
    case focusPanel
    case stopCapture
}

struct MonitorHostState: Equatable {
    var isPinned: Bool = false
    var isVisible: Bool = false
    var savedPanelFrame: CGRect? = nil

    func shouldClosePopover(ctx: MonitorTransitionContext, isStatusItemMouseDown: Bool) -> Bool {
        !ctx.controlActive && !ctx.takeoverBusy && !ctx.hasAttachedSheet && !isStatusItemMouseDown
    }

    mutating func toggleStatusItem(ctx: MonitorTransitionContext, panelFrame: CGRect?) -> [MonitorHostEffect] {
        if ctx.takeoverBusy { return [] }
        if isPinned {
            if ctx.controlActive { return [.focusPanel] }
            if ctx.isPanelVisible {
                if let panelFrame { savedPanelFrame = panelFrame }
                isVisible = false
                return [.hidePanelImmediately, .stopCapture]
            }
            isVisible = true
            return [.showPanel(anchorFrame: nil, activate: true, refresh: true)]
        }

        if ctx.isPopoverShown {
            if ctx.controlActive || ctx.hasAttachedSheet { return [.focusPopover] }
            isVisible = false
            return [.closePopoverImmediately, .stopCapture]
        }
        isVisible = true
        return [.showPopover(activate: true, refresh: true)]
    }

    mutating func togglePin(
        ctx: MonitorTransitionContext,
        popoverFrame: CGRect?,
        panelFrame: CGRect?
    ) -> [MonitorHostEffect] {
        if ctx.controlActive || ctx.takeoverBusy || ctx.hasAttachedSheet { return [] }
        if isPinned {
            if let panelFrame { savedPanelFrame = panelFrame }
            isPinned = false
            isVisible = true
            return [.hidePanelImmediately, .showPopover(activate: true, refresh: true)]
        }
        isPinned = true
        isVisible = true
        return [.closePopoverImmediately, .showPanel(anchorFrame: popoverFrame, activate: true, refresh: true)]
    }

    mutating func revealPanel(ctx: MonitorTransitionContext, popoverFrame: CGRect?) -> [MonitorHostEffect] {
        if ctx.controlActive || ctx.takeoverBusy { return [] }
        isPinned = true
        isVisible = true
        return (ctx.isPopoverShown ? [.closePopoverImmediately] : [])
            + [.showPanel(anchorFrame: popoverFrame, activate: true, refresh: true)]
    }

    mutating func panelWillClose(panelFrame: CGRect?, controlActive: Bool) -> [MonitorHostEffect] {
        if !controlActive, let panelFrame { savedPanelFrame = panelFrame }
        if isPinned {
            isVisible = false
            return [.stopCapture]
        }
        return []
    }

    mutating func popoverDidClose(isPopoverShown: Bool) -> [MonitorHostEffect] {
        if !isPinned && !isPopoverShown {
            isVisible = false
            return [.stopCapture]
        }
        return []
    }

    mutating func handleExternalDismissal(ctx: MonitorTransitionContext) -> [MonitorHostEffect] {
        guard !isPinned, ctx.isPopoverShown, shouldClosePopover(ctx: ctx, isStatusItemMouseDown: false) else {
            return []
        }
        isVisible = false
        return [.closePopoverImmediately, .stopCapture]
    }
}
