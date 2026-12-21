import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { PKG_ROOT } from '../src/runtime.mjs';
import { computeAppBuildVersion } from '../scripts/build-macos-app.mjs';
import { ensureSparkle } from '../scripts/fetch-sparkle.mjs';

const IS_MACOS_ARM64 = process.platform === 'darwin' && process.arch === 'arm64';

test('macOS app Swift sources compile cleanly with -warnings-as-errors', { skip: !IS_MACOS_ARM64 }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-swift-app-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const sparkle = await ensureSparkle();
  const appDir = path.join(PKG_ROOT, 'macos', 'App');
  const swiftFiles = fs.readdirSync(appDir)
    .filter((f) => f.endsWith('.swift'))
    .sort()
    .map((f) => path.join(appDir, f));

  const outBin = path.join(tmp, 'StealthBrowser');
  execFileSync('xcrun', [
    'swiftc', '-swift-version', '5', '-O',
    '-target', 'arm64-apple-macos13.0',
    '-warnings-as-errors',
    '-F', sparkle.frameworkDir,
    '-framework', 'AppKit',
    '-framework', 'SwiftUI',
    '-framework', 'ScreenCaptureKit',
    '-framework', 'CoreMedia',
    '-framework', 'CoreVideo',
    '-framework', 'IOSurface',
    '-framework', 'QuartzCore',
    '-framework', 'CryptoKit',
    '-framework', 'Sparkle',
    '-Xlinker', '-rpath',
    '-Xlinker', '@loader_path/../Frameworks',
    ...swiftFiles,
    '-o', outBin,
  ], { cwd: PKG_ROOT, encoding: 'utf8', timeout: 60000 });

  assert.equal(fs.existsSync(outBin), true);
});

test('monitor window state machine, layout anchoring, and AppKit panel/tooltip configuration', { skip: !IS_MACOS_ARM64 }, (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-monitor-state-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const driverPath = path.join(tmp, 'main.swift');
  const outBin = path.join(tmp, 'monitor-state-test');

  fs.writeFileSync(driverPath, `
import AppKit
import Foundation

func check(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() {
        fputs("Assertion failed: \\(message)\\n", stderr)
        exit(1)
    }
}

@MainActor
func runTests() {
    _ = NSApplication.shared

    let baseCtx = MonitorTransitionContext(
        controlActive: false,
        takeoverBusy: false,
        hasAttachedSheet: false,
        isPopoverShown: false,
        isPanelVisible: false
    )

    // 1. Unpinned menu-bar open activates & refreshes; status-item leftMouseDown suppresses bounce; second click closes
    var state = MonitorHostState()
    var effects = state.toggleStatusItem(ctx: baseCtx, panelFrame: nil)
    check(effects == [.showPopover(activate: true, refresh: true)], "unpinned open should activate and refresh popover")
    check(!state.isPinned && state.isVisible, "state should become visible unpinned")

    var openPopoverCtx = baseCtx
    openPopoverCtx.isPopoverShown = true
    check(!state.shouldClosePopover(ctx: openPopoverCtx, isStatusItemMouseDown: true), "status-item mouseDown must not bounce-close popover")
    check(state.shouldClosePopover(ctx: openPopoverCtx, isStatusItemMouseDown: false), "outside click should allow popover close")

    var takeoverBusyCtx = openPopoverCtx
    takeoverBusyCtx.takeoverBusy = true
    check(!state.shouldClosePopover(ctx: takeoverBusyCtx, isStatusItemMouseDown: false), "takeoverBusy blocks popover close")

    var sheetCtx = openPopoverCtx
    sheetCtx.hasAttachedSheet = true
    check(!state.shouldClosePopover(ctx: sheetCtx, isStatusItemMouseDown: false), "attached sheet blocks popover close")
    check(state.toggleStatusItem(ctx: sheetCtx, panelFrame: nil) == [.focusPopover], "clicking status item with attached sheet focuses popover")

    effects = state.toggleStatusItem(ctx: openPopoverCtx, panelFrame: nil)
    check(effects == [.closePopoverImmediately, .stopCapture], "second status item click closes popover and stops capture")
    check(!state.isVisible && !state.isPinned, "state becomes hidden unpinned")

    // 2. Unpinned popover dismisses on external app switch / resign active / Space change, unless protected
    check(state.handleExternalDismissal(ctx: openPopoverCtx) == [.closePopoverImmediately, .stopCapture], "external dismissal closes open unpinned popover")
    check(!state.isVisible, "external dismissal marks monitor hidden")

    var controlOpenCtx = openPopoverCtx
    controlOpenCtx.controlActive = true
    check(state.handleExternalDismissal(ctx: controlOpenCtx) == [], "controlActive prevents external dismissal")
    check(state.handleExternalDismissal(ctx: takeoverBusyCtx) == [], "takeoverBusy prevents external dismissal")
    check(state.handleExternalDismissal(ctx: sheetCtx) == [], "attached sheet prevents external dismissal")

    // 3. Pin closes popover BEFORE showing floating panel and anchors over popoverFrame (not bottom-left 120,120)
    state = MonitorHostState(isPinned: false, isVisible: true, savedPanelFrame: nil)
    let visibleFrame = CGRect(x: 0, y: 0, width: 1440, height: 875)
    let popoverFrame = CGRect(x: 860, y: 260, width: 560, height: 600)
    effects = state.togglePin(ctx: openPopoverCtx, popoverFrame: popoverFrame, panelFrame: nil)
    check(effects == [.closePopoverImmediately, .showPanel(anchorFrame: popoverFrame, activate: true, refresh: true)], "pin must close popover before showing panel")
    check(state.isPinned && state.isVisible, "pin updates state to pinned and visible")

    // Simulate popoverDidClose firing during Pin transition: must NOT stop capture or clear visibility
    check(state.popoverDidClose(isPopoverShown: false) == [], "popoverDidClose while pinned must be ignored")
    check(state.isVisible && state.isPinned, "state stays visible and pinned")

    let anchored = MonitorWindowLayout.floatingFrame(
        panelSize: CGSize(width: 580, height: 620),
        savedFrame: nil,
        popoverFrame: popoverFrame,
        statusItemFrame: nil,
        visibleFrame: visibleFrame,
        availableScreens: [visibleFrame]
    )
    check(anchored != CGRect(x: 120, y: 120, width: 580, height: 620), "anchored frame must not jump to bottom-left (120, 120)")
    check(abs(anchored.maxY - popoverFrame.maxY) < 1.0, "anchored frame aligns top edge with popover")
    check(anchored.minX >= visibleFrame.minX + 8 && anchored.maxX <= visibleFrame.maxX - 8, "anchored frame stays clamped horizontally")
    check(anchored.minY >= visibleFrame.minY + 8 && anchored.maxY <= visibleFrame.maxY - 8, "anchored frame stays clamped vertically")

    let statusAnchored = MonitorWindowLayout.floatingFrame(
        panelSize: CGSize(width: 580, height: 620),
        savedFrame: nil,
        popoverFrame: nil,
        statusItemFrame: CGRect(x: 1220, y: 875, width: 32, height: 24),
        visibleFrame: visibleFrame,
        availableScreens: [visibleFrame]
    )
    check(statusAnchored.maxX == visibleFrame.maxX - 8 && statusAnchored.maxY == visibleFrame.maxY - 8, "status-item fallback anchors near top-right")

    // 4. Unpin (Send to Tray) saves panelFrame and hides panel BEFORE showing popover
    let movedPanelFrame = CGRect(x: 240, y: 180, width: 580, height: 620)
    var openPanelCtx = baseCtx
    openPanelCtx.isPanelVisible = true
    effects = state.togglePin(ctx: openPanelCtx, popoverFrame: nil, panelFrame: movedPanelFrame)
    check(effects == [.hidePanelImmediately, .showPopover(activate: true, refresh: true)], "unpin must hide panel before showing popover")
    check(!state.isPinned && state.isVisible && state.savedPanelFrame == movedPanelFrame, "unpin saves panel frame and enters visible unpinned state")

    // Closing unpinned popover later stops capture and hides
    check(state.popoverDidClose(isPopoverShown: false) == [.stopCapture], "popoverDidClose while unpinned stops capture")
    check(!state.isVisible, "popoverDidClose clears visibility")

    // 5. Menu-bar hide/reopen AND red close preserve pinned state
    state = MonitorHostState(isPinned: true, isVisible: true, savedPanelFrame: movedPanelFrame)
    effects = state.toggleStatusItem(ctx: openPanelCtx, panelFrame: movedPanelFrame)
    check(effects == [.hidePanelImmediately, .stopCapture], "menu-bar hide while pinned hides panel immediately and stops capture")
    check(state.isPinned && !state.isVisible, "menu-bar hide preserves isPinned")

    let hiddenPanelCtx = baseCtx
    effects = state.toggleStatusItem(ctx: hiddenPanelCtx, panelFrame: nil)
    check(effects == [.showPanel(anchorFrame: nil, activate: true, refresh: true)], "menu-bar reopen while pinned activates and refreshes panel")
    check(state.isPinned && state.isVisible, "menu-bar reopen stays pinned")

    // Red close button
    let redCloseFrame = CGRect(x: 310, y: 195, width: 600, height: 640)
    effects = state.panelWillClose(panelFrame: redCloseFrame, controlActive: false)
    check(effects == [.stopCapture], "red close stops capture")
    check(state.isPinned && !state.isVisible, "red close MUST preserve isPinned")
    check(state.savedPanelFrame == redCloseFrame, "red close saves panel frame when control is inactive")

    // Next menu-bar click reopens as pinned floating window
    effects = state.toggleStatusItem(ctx: hiddenPanelCtx, panelFrame: nil)
    check(effects == [.showPanel(anchorFrame: nil, activate: true, refresh: true)], "reopen after red close shows pinned panel")

    // Takeover active does not overwrite savedPanelFrame on close
    let beforeTakeover = state.savedPanelFrame
    _ = state.panelWillClose(panelFrame: CGRect(x: 100, y: 100, width: 900, height: 800), controlActive: true)
    check(state.savedPanelFrame == beforeTakeover, "panelWillClose during takeover does not overwrite savedPanelFrame")

    // 6. Pinned panel stays visible on external app switch
    state = MonitorHostState(isPinned: true, isVisible: true, savedPanelFrame: redCloseFrame)
    check(state.handleExternalDismissal(ctx: openPanelCtx) == [], "pinned panel is not dismissed on app switch")
    check(state.isVisible && state.isPinned, "pinned panel remains visible")

    // 7. Re-pin restores saved frame when screen exists, and falls back when old display disconnects
    let restored = MonitorWindowLayout.floatingFrame(
        panelSize: CGSize(width: 580, height: 620),
        savedFrame: redCloseFrame,
        popoverFrame: popoverFrame,
        statusItemFrame: nil,
        visibleFrame: visibleFrame,
        availableScreens: [visibleFrame]
    )
    check(restored == redCloseFrame, "savedPanelFrame is restored on matching screen")

    let disconnectedFrame = CGRect(x: 2000, y: 200, width: 580, height: 620)
    let fallbackAfterDisconnect = MonitorWindowLayout.floatingFrame(
        panelSize: CGSize(width: 580, height: 620),
        savedFrame: disconnectedFrame,
        popoverFrame: popoverFrame,
        statusItemFrame: nil,
        visibleFrame: visibleFrame,
        availableScreens: [visibleFrame]
    )
    check(fallbackAfterDisconnect == anchored, "disconnected screen falls back to popover anchor on visible screen")

    // 8. Real AppKit MonitorPanel properties (offscreen, never ordered front)
    let panel = MonitorPanel.makeFloating(frame: NSRect(x: 100, y: 100, width: 580, height: 620), delegate: nil)
    check(panel.animationBehavior == .none, "MonitorPanel animationBehavior must be .none")
    check(panel.allowsToolTipsWhenApplicationIsInactive, "MonitorPanel must allow tooltips when app is inactive")
    check(panel.level == .floating, "MonitorPanel level must be .floating")
    check(panel.isFloatingPanel, "MonitorPanel must be floating panel")
    check(!panel.hidesOnDeactivate, "MonitorPanel must not hide on deactivate")
    check(!panel.isReleasedWhenClosed, "MonitorPanel must not release when closed")
    check(panel.canBecomeKey && !panel.canBecomeMain, "MonitorPanel key/main rules")
    check(panel.collectionBehavior.contains(.canJoinAllSpaces), "MonitorPanel joins all Spaces")
    check(panel.collectionBehavior.contains(.fullScreenAuxiliary), "MonitorPanel supports fullscreen auxiliary")

    panel.hideImmediately()
    check(panel.animationBehavior == .none && panel.alphaValue == 0, "hideImmediately sets animationBehavior=.none and alphaValue=0")

    let nextRect = NSRect(x: 320, y: 210, width: 580, height: 620)
    panel.prepareForPresentation(frame: nextRect)
    check(panel.alphaValue == 1 && panel.animationBehavior == .none && panel.allowsToolTipsWhenApplicationIsInactive, "prepareForPresentation restores alpha and panel flags")
    check(panel.frame == nextRect, "prepareForPresentation applies target frame")

    // 9. Real AppKit PinButtonControl tooltips, accessibility, and inactive-window tooltip enablement
    let btn = PinButtonControl()
    check(btn.acceptsFirstMouse(for: nil), "PinButtonControl accepts first mouse")
    btn.apply(pinned: false, enabled: true)
    let unpinnedPres = PinPresentation(pinned: false)
    check(btn.toolTip == unpinnedPres.tooltip && !(btn.toolTip ?? "").isEmpty, "unpinned PinButtonControl has non-empty tooltip")
    check(btn.accessibilityLabel() == unpinnedPres.label, "unpinned accessibility label matches")
    check(btn.accessibilityHelp() == unpinnedPres.tooltip, "unpinned accessibility help matches")
    check(btn.isEnabled, "PinButtonControl enabled state reflects true")

    btn.apply(pinned: true, enabled: false)
    let pinnedPres = PinPresentation(pinned: true)
    check(btn.toolTip == pinnedPres.tooltip && !(btn.toolTip ?? "").isEmpty, "pinned PinButtonControl has non-empty tooltip")
    check(btn.accessibilityLabel() == pinnedPres.label, "pinned accessibility label matches")
    check(btn.accessibilityHelp() == pinnedPres.tooltip, "pinned accessibility help matches")
    check(!btn.isEnabled, "PinButtonControl enabled state reflects false")

    let hostWin = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 200, height: 100),
        styleMask: [.titled],
        backing: .buffered,
        defer: true
    )
    hostWin.allowsToolTipsWhenApplicationIsInactive = false
    hostWin.contentView?.addSubview(btn)
    check(hostWin.allowsToolTipsWhenApplicationIsInactive, "viewDidMoveToWindow enables allowsToolTipsWhenApplicationIsInactive on host window")

    print("OK: all monitor window state, layout, and AppKit checks passed")
}

MainActor.assumeIsolated {
    runTests()
}
`);

  const stateSwift = path.join(PKG_ROOT, 'macos', 'App', 'MonitorWindowState.swift');
  execFileSync('xcrun', [
    'swiftc', '-swift-version', '5', '-O',
    '-target', 'arm64-apple-macos13.0',
    '-warnings-as-errors',
    '-framework', 'AppKit',
    stateSwift,
    driverPath,
    '-o', outBin,
  ], { cwd: PKG_ROOT, encoding: 'utf8', timeout: 60000 });

  const out = execFileSync(outBin, [], { encoding: 'utf8', timeout: 15000 });
  assert.match(out, /OK: all monitor window state, layout, and AppKit checks passed/);
});

test('macOS app bundle template, Sparkle config, entitlements, and signing script are valid', { skip: !IS_MACOS_ARM64 }, () => {
  assert.equal(computeAppBuildVersion('2.2.0', ''), '20200');
  assert.equal(computeAppBuildVersion('2.2.0', '99999'), '99999');

  const entPath = path.join(PKG_ROOT, 'macos', 'entitlements', 'app.plist');
  const entitlements = JSON.parse(
    execFileSync('plutil', ['-convert', 'json', '-o', '-', entPath], { encoding: 'utf8' }),
  );
  assert.equal(entitlements['com.apple.security.device.audio-input'], true);
  assert.equal(entitlements['com.apple.security.device.camera'], true);

  const infoTemplatePath = path.join(PKG_ROOT, 'macos', 'Info.plist.template');
  const info = JSON.parse(
    execFileSync('plutil', ['-convert', 'json', '-o', '-', infoTemplatePath], { encoding: 'utf8' }),
  );
  for (const key of [
    'NSScreenCaptureUsageDescription',
    'NSMicrophoneUsageDescription',
    'NSCameraUsageDescription',
  ]) {
    assert.equal(typeof info[key], 'string', `Expected string Info.plist key ${key}`);
    assert.ok(info[key].trim().length > 0, `Expected non-empty Info.plist key ${key}`);
  }
  assert.equal(typeof info.SUFeedURL, 'string');
  assert.match(info.SUFeedURL, /^https:\/\//);
  assert.equal(typeof info.SUPublicEDKey, 'string');
  assert.equal(Buffer.from(info.SUPublicEDKey.trim(), 'base64').length, 32);
  assert.equal(info.SUEnableAutomaticChecks, true);

  const signScript = fs.readFileSync(path.join(PKG_ROOT, 'scripts', 'sign-macos.sh'), 'utf8');
  assert.match(signScript, /APP_ENTITLEMENTS="\$ENT_DIR\/app\.plist"/);
  assert.match(signScript, /sign_bin "\$SPARKLE_VER\/XPCServices\/Installer\.xpc"/);
  assert.match(signScript, /Downloader\.xpc/);
  assert.match(signScript, /sign_bin "\$SPARKLE_VER\/Autoupdate"/);
  assert.match(signScript, /sign_bin "\$SPARKLE_VER\/Updater\.app"/);
  assert.match(signScript, /sign_bin "\$SPARKLE_FW"/);
  assert.match(signScript, /otool -L "\$APP\/Contents\/MacOS\/StealthBrowser"/);
  assert.match(signScript, /@rpath\/Sparkle\.framework\//);
  assert.match(signScript, /sign_bin "\$APP\/Contents\/MacOS\/StealthBrowser" "\$APP_ENTITLEMENTS"/);
  assert.match(signScript, /sign_bin "\$APP" "\$APP_ENTITLEMENTS"/);
});

test('CliInstaller inspects both /usr/local/bin/sb and /opt/homebrew/bin/sb symlinks', { skip: !IS_MACOS_ARM64 }, (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-cli-installer-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const stubPath = path.join(tmp, 'AppPathsStub.swift');
  const driverPath = path.join(tmp, 'main.swift');
  const outBin = path.join(tmp, 'cli-installer-test');

  fs.writeFileSync(stubPath, `
import Foundation
enum AppPaths {
    static var sbExecutableURL: URL {
        URL(fileURLWithPath: "/Applications/Stealth Pilot.app/Contents/MacOS/sb")
    }
}
`);
  fs.writeFileSync(driverPath, `
import Foundation

func check(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() {
        fputs("Assertion failed: \\(message)\\n", stderr)
        exit(1)
    }
}

let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let fm = FileManager.default
let target = root.appendingPathComponent("Stealth Pilot.app/Contents/MacOS/sb").path
try! fm.createDirectory(atPath: URL(fileURLWithPath: target).deletingLastPathComponent().path, withIntermediateDirectories: true)
fm.createFile(atPath: target, contents: Data("#!/bin/sh\\nexit 0\\n".utf8))
try! fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: target)

let usrLocalSb = root.appendingPathComponent("usr-local-bin-sb").path
let homebrewSb = root.appendingPathComponent("opt-homebrew-bin-sb").path

check(!CliInstaller.inspect(expected: target, candidatePaths: [usrLocalSb, homebrewSb]).installed, "missing symlinks must report not installed")

try! fm.createSymbolicLink(atPath: homebrewSb, withDestinationPath: target)
let hbRes = CliInstaller.inspect(expected: target, candidatePaths: [usrLocalSb, homebrewSb])
check(hbRes.installed && hbRes.detail.contains(homebrewSb), "Homebrew symlink slot must report installed")

let otherTarget = root.appendingPathComponent("other-sb").path
fm.createFile(atPath: otherTarget, contents: Data())
try! fm.removeItem(atPath: homebrewSb)
try! fm.createSymbolicLink(atPath: homebrewSb, withDestinationPath: otherTarget)
check(!CliInstaller.inspect(expected: target, candidatePaths: [usrLocalSb, homebrewSb]).installed, "wrong symlink target must not report installed")

try! fm.createSymbolicLink(atPath: usrLocalSb, withDestinationPath: target)
let ulRes = CliInstaller.inspect(expected: target, candidatePaths: [usrLocalSb, homebrewSb])
check(ulRes.installed && ulRes.detail.contains(usrLocalSb), "usr/local/bin symlink must report installed")

try! fm.removeItem(atPath: usrLocalSb)
fm.createFile(atPath: usrLocalSb, contents: Data())
try! fm.removeItem(atPath: homebrewSb)
check(!CliInstaller.inspect(expected: target, candidatePaths: [usrLocalSb, homebrewSb]).installed, "regular file must not report installed")

print("OK: CliInstaller multi-path symlink inspection passed")
`);

  execFileSync('xcrun', [
    'swiftc', '-swift-version', '5', '-O',
    '-target', 'arm64-apple-macos13.0',
    '-warnings-as-errors',
    '-framework', 'AppKit',
    path.join(PKG_ROOT, 'macos', 'App', 'CliInstaller.swift'),
    stubPath,
    driverPath,
    '-o', outBin,
  ], { cwd: PKG_ROOT, encoding: 'utf8', timeout: 60000 });

  const out = execFileSync(outBin, [tmp], { encoding: 'utf8', timeout: 15000 });
  assert.match(out, /OK: CliInstaller multi-path symlink inspection passed/);
});
