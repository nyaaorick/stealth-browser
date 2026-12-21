import SwiftUI

struct MonitorView: View {
    @ObservedObject var store: AppStore
    @ObservedObject var capture: DisplayCaptureManager
    @ObservedObject var updater: AppUpdater
    let isFloatingHost: Bool
    let onTogglePin: () -> Void
    @ViewState private var editor: ProfileEditorSheet.Mode?
    @ViewState private var deletion: String?

    private var isActiveHost: Bool {
        store.isPinnedWindow == isFloatingHost
    }

    private var profile: ProfileLiveState? {
        store.currentProfile
    }

    private var activeReq: ActiveRequestInfo? {
        profile?.activeRequests.first
    }

    private var callerDisplay: (label: String, workspace: String?, summary: String?, isLive: Bool) {
        if let profile, profile.takeoverActive {
            return ("Human Takeover", nil, "Manual input active — automation paused", true)
        }
        if let req = activeReq {
            return (
                req.caller?.label ?? "Agent",
                req.caller?.workspace,
                req.summary,
                true
            )
        }
        if let lc = profile?.lastCaller {
            return (lc.label, lc.workspace, lc.summary, false)
        }
        if let profile, profile.browserRunning {
            return ("Idle", nil, "\(profile.tabsCount) open tab(s)", false)
        }
        return ("Sleeping", nil, "Starts on demand", false)
    }

    var body: some View {
        VStack(spacing: 10) {
            if store.control == nil {
                headerBar
                kernelStatusBar
                callerBanner
            }
            previewViewport
            actionBar
            if let err = store.lastError, !err.isEmpty {
                banner(err, isError: true)
            }
            if let notice = store.lastNotice {
                banner(notice, isError: false)
            }
            if store.control == nil { activitySection }
        }
        .padding(12)
        .frame(minWidth: 520, idealWidth: 560, maxWidth: .infinity, minHeight: store.control == nil ? 560 : 420)
        .background(Color(nsColor: .windowBackgroundColor))
        .onChange(of: store.selectedProfile) { _ in syncCapture() }
        .onChange(of: store.isMonitoringVisible) { _ in syncCapture() }
        .onChange(of: store.isPinnedWindow) { _ in syncCapture() }
        .onChange(of: profile?.vdisplay?.displayId) { _ in syncCapture() }
        .onChange(of: profile?.browserPid) { _ in syncCapture() }
        .onChange(of: profile?.browserExe) { _ in syncCapture() }
        .onChange(of: profile?.browserGeneration) { _ in syncCapture() }
        .onChange(of: profile?.windowVisible) { _ in syncCapture() }
        .onChange(of: profile?.takeoverActive) { _ in syncCapture() }
        .onChange(of: profile?.browserRunning) { _ in syncCapture() }
        .onAppear { syncCapture() }
        .sheet(item: $editor) { mode in
            ProfileEditorSheet(store: store, mode: mode)
        }
        .alert(deletion == "default" ? "Reset “default”?" : "Delete “\(deletion ?? "")”?",
               isPresented: Binding(get: { deletion != nil }, set: { if !$0 { deletion = nil } }),
               presenting: deletion) { name in
            Button(name == "default" ? "Reset" : "Delete", role: .destructive) { store.deleteProfile(name) }
            Button("Cancel", role: .cancel) {}
        } message: { name in
            Text(name == "default"
                 ? "This will stop the profile automatically and reset its data. This cannot be undone."
                 : "This will stop the profile automatically and delete its data. This cannot be undone.")
        }
    }

    private var headerBar: some View {
        HStack(spacing: 8) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(store.profiles) { p in
                        Button {
                            if store.control == nil { store.selectedProfile = p.name }
                        } label: {
                            HStack(spacing: 5) {
                                Circle()
                                    .fill(dotColor(for: p))
                                    .frame(width: 7, height: 7)
                                VStack(alignment: .leading, spacing: 1) {
                                    HStack(spacing: 4) {
                                        Text(p.name)
                                            .font(.callout.weight(p.name == store.selectedProfile ? .semibold : .regular))
                                        if p.isActiveDefault {
                                            Image(systemName: "star.fill").font(.caption2).foregroundStyle(.secondary)
                                        }
                                    }
                                    if let summary = p.geo?.summaryText {
                                        Text(summary)
                                            .font(.system(size: 10))
                                            .foregroundColor(.secondary)
                                            .opacity(p.geoIsCached ? 0.65 : 1)
                                            .lineLimit(1)
                                            .help(p.geoIsCached ? "Last known location: \(summary)" : summary)
                                    }
                                }
                            }
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(p.name == store.selectedProfile ? Color.accentColor.opacity(0.16) : .clear,
                                        in: RoundedRectangle(cornerRadius: 7))
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(store.control != nil && store.control?.name != p.name)
                        .contextMenu { profileActions(p) }
                        .help("Right-click for profile actions")
                        .accessibilityAddTraits(p.name == store.selectedProfile ? .isSelected : [])
                    }
                }
            }
            .fixedSize(horizontal: false, vertical: true)

            Button { editor = .create } label: {
                Image(systemName: "plus").frame(width: 18, height: 18)
            }
            .disabled(store.busyAction != nil)
            .disabled(store.control != nil)
            .help("Create Profile")

            PinButton(pinned: isFloatingHost, action: onTogglePin)
                .frame(width: 32, height: 28)
                .disabled(store.control != nil)

            Menu {
                Button(store.cliInstalled ? "Re-link sb CLI (/usr/local/bin/sb)" : "Install sb CLI (/usr/local/bin/sb)") {
                    store.installCli()
                }
                Button(store.isDefaultBrowser ? "Default Web Browser (Active)" : "Set as Default Web Browser") {
                    store.setAsDefaultWebBrowser()
                }
                .disabled(store.isDefaultBrowser)
                Button("Open Profiles & Data Folder") {
                    store.openDataFolder()
                }
                Divider()
                Button(store.kernelStatus.installed ? "Reinstall Chrome Kernel" : "Install Chrome Kernel") {
                    store.installKernel(force: store.kernelStatus.installed)
                }
                .disabled(store.busyAction != nil)
                Button("Verify Chrome Kernel Integrity") {
                    store.verifyKernel()
                }
                .disabled(store.busyAction != nil || !store.kernelStatus.installed)
                Button("Uninstall Chrome Kernel…") {
                    store.uninstallKernel()
                }
                .disabled(store.busyAction != nil || !store.kernelStatus.installed)
                Divider()
                Button("Check for Updates…") {
                    updater.checkForUpdates()
                }
                .disabled(!updater.canCheckForUpdates || store.control != nil)
                Toggle("Automatically Check for Updates", isOn: $updater.automaticallyChecksForUpdates)
                Text("Version \(updater.versionDisplay)")
                Divider()
                Button("Stop All Browsers (0 RAM)") {
                    store.stopAll()
                }
                Button("Quit Stealth Pilot") {
                    NSApp.terminate(nil)
                }
                .disabled(store.control != nil)
            } label: {
                Image(systemName: "gearshape")
                    .font(.system(size: 12))
                    .frame(width: 26, height: 24)
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
        }
    }

    private func profileActions(_ profile: ProfileLiveState) -> some View {
        ProfileActions(store: store, profile: profile, editor: $editor, deletion: $deletion)
    }

    private var kernelStatusBar: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let progress = store.kernelProgress {
                HStack(spacing: 8) {
                    Image(systemName: "arrow.down.circle.fill")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundColor(.accentColor)

                    Text(kernelProgressTitle(progress))
                        .font(.system(size: 11, weight: .medium))
                        .lineLimit(1)
                        .truncationMode(.middle)

                    Spacer()

                    if let detail = kernelProgressMetricText(progress) {
                        Text(detail)
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundColor(.secondary)
                    }

                    Button("Cancel") {
                        store.cancelKernelInstall()
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                }

                if progress.phase == "downloading" && progress.totalBytes > 0 {
                    ProgressView(value: min(max(progress.percent, 0), 100), total: 100)
                        .progressViewStyle(.linear)
                } else {
                    ProgressView()
                        .progressViewStyle(.linear)
                }
            } else {
                let st = store.kernelStatus
                HStack(spacing: 8) {
                    Circle()
                        .fill(st.installed ? Color.green : Color.orange)
                        .frame(width: 7, height: 7)

                    Text(st.installed
                         ? "Chrome Kernel v\(st.installedVersion ?? "unknown")"
                         : (st.versionMismatch ? "Chrome Kernel Update Required" : "Chrome Kernel Not Installed"))
                        .font(.system(size: 11, weight: .semibold))
                        .lineLimit(1)

                    if st.installed {
                        Text(kernelSourceLabel(st.source))
                            .font(.system(size: 10, design: .monospaced))
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Color.primary.opacity(0.07))
                            .cornerRadius(4)

                        if store.kernelVerifiedVersion == st.installedVersion {
                            Label("Verified", systemImage: "checkmark.seal.fill")
                                .font(.system(size: 10, weight: .medium))
                                .foregroundColor(.green)
                        }
                    } else if let lockVer = st.lockVersion {
                        Text("Required: v\(lockVer)")
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundColor(.secondary)
                    }

                    Spacer()

                    if st.installed {
                        Button {
                            store.verifyKernel()
                        } label: {
                            Text(store.busyAction == "kernel-check" ? "Checking…" : "Check")
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.mini)
                        .disabled(store.busyAction != nil)

                        Button {
                            store.uninstallKernel()
                        } label: {
                            Text(store.busyAction == "kernel-uninstall" ? "Removing…" : "Uninstall")
                        }
                        .buttonStyle(.bordered)
                        .tint(.red)
                        .controlSize(.mini)
                        .disabled(store.busyAction != nil)
                    } else {
                        Button {
                            store.installKernel(force: st.versionMismatch)
                        } label: {
                            Label(st.versionMismatch ? "Update" : "Install", systemImage: "arrow.down.circle")
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.mini)
                        .disabled(store.busyAction != nil || st.lockVersion == nil)
                    }
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(
            RoundedRectangle(cornerRadius: 8)
                .fill(kernelBannerBackground)
        )
    }

    private var callerBanner: some View {
        let info = callerDisplay
        return HStack(spacing: 8) {
            Image(systemName: callerIconName)
                .font(.system(size: 12, weight: .semibold))
                .foregroundColor(callerAccentColor)

            Text(info.label)
                .font(.system(size: 12, weight: .semibold))

            if let ws = info.workspace, !ws.isEmpty {
                Text(ws)
                    .font(.system(size: 11, design: .monospaced))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Color.primary.opacity(0.08))
                    .cornerRadius(4)
                    .lineLimit(1)
            }

            if let summary = info.summary, !summary.isEmpty {
                Text(summary)
                    .font(.system(size: 11))
                    .foregroundColor(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }

            Spacer()

            if let vd = profile?.vdisplay, profile?.browserRunning == true {
                Text("\(Int(vd.width))×\(Int(vd.height))@\(vd.scale)x · #\(vd.displayId)")
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundColor(.secondary)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(
            RoundedRectangle(cornerRadius: 8)
                .fill(info.isLive ? callerAccentColor.opacity(0.10) : Color(nsColor: .controlBackgroundColor))
        )
    }

    private var previewViewport: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 10)
                .fill(Color(nsColor: .textBackgroundColor))

            if let profile, profile.browserRunning {
                if profile.windowVisible {
                    placeholderView(
                        icon: "hand.raised.fill",
                        title: "Browser Window on Main Screen",
                        subtitle: "Automation paused for manual login, 2FA, or QR Passkey.",
                        buttonTitle: "Release",
                        action: { store.toggleControl(profile) }
                    )
                } else if capture.state == .permissionRequired {
                    placeholderView(
                        icon: "video.slash.fill",
                        title: "Screen Recording Permission Required",
                        subtitle: "Uses zero-leakage ScreenCaptureKit (never attaches CDP to pages).",
                        buttonTitle: "Grant Permission",
                        action: { capture.requestScreenRecordingPermission() }
                    )
                } else if capture.state == .streaming {
                    if isActiveHost {
                        LivePreviewCanvas(capture: capture, profile: profile, control: store.control)
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                    }
                } else if case .failed(let msg) = capture.state {
                    placeholderView(
                        icon: "exclamationmark.triangle.fill",
                        title: "Preview Unavailable",
                        subtitle: msg,
                        buttonTitle: "Retry Capture",
                        action: { syncCapture() }
                    )
                } else {
                    VStack(spacing: 8) {
                        ProgressView()
                            .controlSize(.small)
                        Text("Attaching virtual display preview…")
                            .font(.system(size: 12))
                            .foregroundColor(.secondary)
                    }
                }
            } else if !store.kernelStatus.installed {
                if let progress = store.kernelProgress {
                    placeholderView(
                        icon: "arrow.down.app.fill",
                        title: kernelProgressTitle(progress),
                        subtitle: kernelProgressMetricText(progress) ?? "Fetching verified genuine Chrome engine…",
                        buttonTitle: "Cancel",
                        action: { store.cancelKernelInstall() }
                    )
                } else {
                    let lockVer = store.kernelStatus.lockVersion ?? "pinned"
                    placeholderView(
                        icon: "arrow.down.app.fill",
                        title: store.kernelStatus.versionMismatch ? "Chrome Kernel Update Required" : "Chrome Kernel Not Installed",
                        subtitle: "Downloads genuine Chrome v\(lockVer) (Google CDN + GitHub mirror). Profiles, vault & passkeys are stored separately.",
                        buttonTitle: store.kernelStatus.versionMismatch ? "Update Chrome Kernel" : "Install Chrome Kernel",
                        action: { store.installKernel(force: store.kernelStatus.versionMismatch) }
                    )
                }
            } else {
                placeholderView(
                    icon: "moon.zzz.fill",
                    title: "Profile Sleeping",
                    subtitle: "Wake this profile here or open a page with the sb command.",
                    buttonTitle: "Wake Browser",
                    action: {
                        if let name = profile?.name {
                            store.wakeProfile(name)
                        }
                    }
                )
            }
        }
        .aspectRatio((profile?.vdisplay?.width ?? 1440) / max(1, profile?.vdisplay?.height ?? 900), contentMode: .fit)
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .stroke(viewportBorderColor, lineWidth: activeReq != nil || (profile?.takeoverActive == true) ? 2 : 1)
                .allowsHitTesting(false)
        )
    }

    private func placeholderView(icon: String, title: String, subtitle: String, buttonTitle: String, action: @escaping () -> Void) -> some View {
        VStack(spacing: 8) {
            Image(systemName: icon)
                .font(.system(size: 24))
                .foregroundColor(.secondary)
            Text(title)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(.primary)
            Text(subtitle)
                .font(.system(size: 11))
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 340)
            Button(buttonTitle, action: action)
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .padding(.top, 2)
        }
        .padding(16)
    }

    @ViewBuilder
    private var actionBar: some View {
        if let profile {
            let manual = profile.takeoverActive || profile.windowVisible || store.control != nil
            HStack(spacing: 10) {
                Text(store.control != nil ? (store.insideChrome ? "Chrome active · Move to an edge to exit" : "Move into the preview to control Chrome") : (manual ? "You have control" : "Stealth Pilot has control"))
                    .font(.system(size: 13, weight: .medium))
                    .padding(.leading, 9)
                Button(manual ? "Release" : "Show on Desktop") { store.toggleControl(profile) }
                    .buttonStyle(ControlPillStyle())
                    .disabled(store.busyAction != nil || (!manual && !profile.browserRunning && !store.kernelStatus.installed))
                    .help(manual ? "Return control to the Agent" : "Open Chrome on the desktop. Right-click for virtual control.")
            }
            .padding(6)
            .background(.regularMaterial, in: Capsule())
            .overlay(Capsule().strokeBorder(.primary.opacity(0.07)))
            .shadow(color: .black.opacity(0.08), radius: 7, y: 2)
            .contextMenu {
                if !manual {
                    Button("Take Over on Virtual Display") { store.toggleControl(profile, virtual: true) }
                        .disabled(store.busyAction != nil)
                } else if store.control != nil {
                    Button("Show on Desktop") { store.toggleControl(profile, desktop: true) }
                        .disabled(store.busyAction != nil)
                }
            }
        }
    }

    private func banner(_ message: String, isError: Bool) -> some View {
        let color: Color = isError ? .red : .secondary
        return HStack(spacing: 6) {
            Image(systemName: isError ? "exclamationmark.circle.fill" : "info.circle")
                .foregroundColor(color)
                .font(.system(size: 11))
            Text(message)
                .font(.system(size: 11))
                .foregroundColor(color)
                .lineLimit(2)
            Spacer()
            Button("Dismiss") {
                if isError { store.lastError = nil } else { store.lastNotice = nil }
            }
                .font(.system(size: 10))
                .buttonStyle(.plain)
                .foregroundColor(.secondary)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(color.opacity(0.1))
        .cornerRadius(6)
    }

    private var activitySection: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(.easeInOut(duration: 0.15)) {
                    store.showActivity.toggle()
                }
            } label: {
                HStack {
                    Image(systemName: store.showActivity ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                    Text("Agent Activity")
                        .font(.system(size: 11, weight: .semibold))
                    Spacer()
                    Text(store.cliInstalled ? "sb CLI ready" : "sb CLI not linked")
                        .font(.system(size: 10))
                        .foregroundColor(store.cliInstalled ? .green : .orange)
                }
                .foregroundColor(.secondary)
            }
            .buttonStyle(.plain)

            if store.showActivity {
                let items = profile?.recentActivity ?? []
                if items.isEmpty {
                    Text("No commands recorded in this session yet.")
                        .font(.system(size: 11))
                        .foregroundColor(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.vertical, 4)
                } else {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 4) {
                            ForEach(items) { item in
                                HStack(spacing: 6) {
                                    Circle()
                                        .fill(item.ok ? Color.green : Color.red)
                                        .frame(width: 6, height: 6)
                                    Text(formatTime(item.endedAt))
                                        .font(.system(size: 10, design: .monospaced))
                                        .foregroundColor(.secondary)
                                    Text(item.caller?.label ?? "CLI")
                                        .font(.system(size: 10, weight: .semibold))
                                        .foregroundColor(.primary)
                                    if let ws = item.caller?.workspace, !ws.isEmpty {
                                        Text("[\(ws)]")
                                            .font(.system(size: 10, design: .monospaced))
                                            .foregroundColor(.secondary)
                                    }
                                    Text(item.summary)
                                        .font(.system(size: 10, design: .monospaced))
                                        .foregroundColor(.secondary)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                    Spacer()
                                    Text("\(item.durationMs)ms")
                                        .font(.system(size: 10, design: .monospaced))
                                        .foregroundColor(.secondary)
                                }
                            }
                        }
                    }
                    .frame(height: 110)
                }
            }
        }
        .padding(8)
        .background(Color(nsColor: .controlBackgroundColor))
        .cornerRadius(8)
    }

    private func syncCapture() {
        guard isActiveHost else { return }
        let p = profile
        let pid: pid_t? = p?.browserPid.flatMap { $0 > 0 ? pid_t(exactly: $0) : nil }
        capture.updateTarget(
            displayId: p?.vdisplay?.displayId,
            browserPid: pid,
            browserExe: p?.browserExe,
            generation: p?.browserGeneration,
            shouldStream: store.isMonitoringVisible && (p?.browserRunning == true),
            desktopVisible: p?.windowVisible ?? false
        )
    }

    private func dotColor(for p: ProfileLiveState) -> Color {
        if p.takeoverActive { return .orange }
        if p.mode == "working" || !p.activeRequests.isEmpty { return .accentColor }
        if p.browserRunning { return .green }
        return .gray
    }

    private var callerIconName: String {
        if profile?.takeoverActive == true { return "hand.raised.fill" }
        if activeReq != nil { return "bolt.fill" }
        if profile?.browserRunning == true { return "terminal.fill" }
        return "moon.zzz"
    }

    private var callerAccentColor: Color {
        if profile?.takeoverActive == true { return .orange }
        if activeReq != nil { return .accentColor }
        if profile?.browserRunning == true { return .green }
        return .secondary
    }

    private var viewportBorderColor: Color {
        if profile?.takeoverActive == true { return .orange.opacity(0.8) }
        if activeReq != nil { return .accentColor.opacity(0.85) }
        return Color(nsColor: .separatorColor)
    }

    private var kernelBannerBackground: Color {
        if store.kernelProgress != nil { return Color.accentColor.opacity(0.10) }
        return store.kernelStatus.installed ? Color(nsColor: .controlBackgroundColor) : Color.orange.opacity(0.12)
    }

    private func kernelSourceLabel(_ raw: String?) -> String {
        guard let raw, !raw.isEmpty else { return "Cached" }
        if raw.contains("primary") || raw.contains("omaha") { return "Google CDN" }
        if raw.contains("fallback") || raw.contains("github") { return "GitHub Mirror" }
        return raw
    }

    private func kernelProgressTitle(_ p: KernelDownloadProgress) -> String {
        let ver = store.kernelStatus.lockVersion.map { " v\($0)" } ?? ""
        switch p.phase {
        case "starting":
            return "Starting Chrome\(ver) install…"
        case "downloading":
            if p.source == "fallback", let idx = p.partIndex, let total = p.partsCount {
                return "Downloading Chrome\(ver) (Mirror \(idx)/\(total))…"
            }
            return "Downloading Chrome\(ver) (Google CDN)…"
        case "reassembling":
            return "Reassembling Chrome\(ver) DMG…"
        case "extracting":
            return "Extracting Google Chrome.app…"
        case "verifying":
            return "Verifying EQHXZ8M8AV signature & digests…"
        case "done":
            return "Finalizing Chrome\(ver)…"
        default:
            return "Installing Chrome\(ver)…"
        }
    }

    private func kernelProgressMetricText(_ p: KernelDownloadProgress) -> String? {
        guard p.phase == "downloading", p.totalBytes > 0 else { return nil }
        let mbDone = Double(p.bytesReceived) / (1024.0 * 1024.0)
        let mbTotal = Double(p.totalBytes) / (1024.0 * 1024.0)
        let pct = Int(p.percent.rounded())
        if p.speedBps > 0 {
            let speedMb = p.speedBps / (1024.0 * 1024.0)
            return String(format: "%d%% · %.0f/%.0f MiB · %.1f MB/s", pct, mbDone, mbTotal, speedMb)
        }
        return String(format: "%d%% · %.0f/%.0f MiB", pct, mbDone, mbTotal)
    }

    private func formatTime(_ ms: Double) -> String {
        let date = Date(timeIntervalSince1970: ms / 1000.0)
        let f = DateFormatter()
        f.dateFormat = "HH:mm:ss"
        return f.string(from: date)
    }
}

// A floating utility panel may be visible while another app is key.
private struct PinButton: NSViewRepresentable {
    let pinned: Bool
    let action: () -> Void

    func makeNSView(context: Context) -> PinButtonControl {
        let button = PinButtonControl()
        button.bezelStyle = .rounded
        button.imagePosition = .imageOnly
        button.target = button
        button.action = #selector(PinButtonControl.togglePin)
        return button
    }

    func updateNSView(_ button: PinButtonControl, context: Context) {
        button.apply(pinned: pinned, enabled: context.environment.isEnabled)
        button.onClick = action
    }
}

private struct ControlPillStyle: ButtonStyle {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(scheme == .dark ? Color.black : .white)
            .padding(.horizontal, 12)
            .frame(height: 30)
            .background(scheme == .dark ? Color.white : .black, in: Capsule())
            .contentShape(Capsule())
            .opacity(enabled ? (configuration.isPressed ? 0.65 : 1) : 0.45)
    }
}
