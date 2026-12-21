import AppKit
import CoreGraphics
import Darwin
import Foundation

enum SocketRpcError: LocalizedError {
    case invalidPath(String)
    case connectFailed(Int32)
    case closed
    case timeout
    case remoteError(String)

    var errorDescription: String? {
        switch self {
        case .invalidPath(let p): return "Socket path invalid or too long: \(p)"
        case .connectFailed(let code): return "Socket connect failed (\(code))"
        case .closed: return "Daemon socket closed"
        case .timeout: return "Daemon RPC timed out"
        case .remoteError(let msg): return msg
        }
    }
}

private func connectUnixSocket(path: String) throws -> Int32 {
    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let pathBytes = Array(path.utf8CString)
    let maxLen = MemoryLayout.size(ofValue: addr.sun_path)
    guard pathBytes.count <= maxLen else {
        throw SocketRpcError.invalidPath(path)
    }

    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else {
        throw SocketRpcError.connectFailed(errno)
    }

    var noSigPipe: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))

    withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
        ptr.withMemoryRebound(to: CChar.self, capacity: maxLen) { dst in
            pathBytes.withUnsafeBufferPointer { src in
                if let base = src.baseAddress {
                    memcpy(dst, base, src.count)
                }
            }
        }
    }

    let addrLen = socklen_t(MemoryLayout<sa_family_t>.size + pathBytes.count)
    let rc = withUnsafePointer(to: &addr) { ptr in
        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
            connect(fd, sa, addrLen)
        }
    }
    if rc != 0 {
        let err = errno
        close(fd)
        throw SocketRpcError.connectFailed(err)
    }
    return fd
}

private func writeAll(fd: Int32, data: Data) -> Bool {
    return data.withUnsafeBytes { rawBuf in
        guard let base = rawBuf.baseAddress else { return false }
        var written = 0
        while written < data.count {
            let n = Darwin.write(fd, base.advanced(by: written), data.count - written)
            if n <= 0 {
                if errno == EINTR { continue }
                return false
            }
            written += n
        }
        return true
    }
}

enum UnixSocketRpc {
    static func send(
        socketPath: String,
        cmd: String,
        params: [String: Any] = [:],
        meta: [String: Any]? = nil,
        timeoutSec: Double = 20.0
    ) async throws -> [String: Any] {
        return try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                do {
                    let fd = try connectUnixSocket(path: socketPath)
                    defer { close(fd) }

                    var tv = timeval(tv_sec: Int(timeoutSec), tv_usec: 0)
                    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

                    var req: [String: Any] = [
                        "id": UUID().uuidString,
                        "cmd": cmd,
                        "params": params,
                    ]
                    if let meta { req["meta"] = meta }
                    var line = try JSONSerialization.data(withJSONObject: req)
                    line.append(0x0A)
                    guard writeAll(fd: fd, data: line) else {
                        throw SocketRpcError.closed
                    }

                    var buffer = Data()
                    var chunk = [UInt8](repeating: 0, count: 8192)
                    while true {
                        let n = Darwin.read(fd, &chunk, chunk.count)
                        if n > 0 {
                            buffer.append(contentsOf: chunk[0..<n])
                            if let nl = buffer.firstIndex(of: 0x0A) {
                                let lineData = buffer.subdata(in: 0..<nl)
                                guard let json = try JSONSerialization.jsonObject(with: lineData) as? [String: Any] else {
                                    throw SocketRpcError.closed
                                }
                                let ok = (json["ok"] as? Bool) ?? false
                                if ok {
                                    continuation.resume(returning: (json["data"] as? [String: Any]) ?? [:])
                                } else {
                                    let msg = (json["error"] as? String) ?? "RPC failed"
                                    continuation.resume(throwing: SocketRpcError.remoteError(msg))
                                }
                                return
                            }
                        } else if n == 0 {
                            throw SocketRpcError.closed
                        } else {
                            if errno == EINTR { continue }
                            if errno == EAGAIN || errno == EWOULDBLOCK { throw SocketRpcError.timeout }
                            throw SocketRpcError.closed
                        }
                    }
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }
}

final class DaemonSubscription {
    private let socketPath: String
    private let queue = DispatchQueue(label: "com.pixelpsyche.stealthbrowser.sub")
    private var fd: Int32 = -1
    private var readSource: DispatchSourceRead?
    private var buffer = Data()
    private var ackReceived = false
    private var closed = false

    var onSnapshot: (([String: Any]) -> Void)?
    var onEvent: ((String, [String: Any]) -> Void)?
    var onDisconnect: (() -> Void)?

    init(socketPath: String) {
        self.socketPath = socketPath
    }

    func start() {
        queue.async { [weak self] in
            guard let self, !self.closed else { return }
            do {
                let sock = try connectUnixSocket(path: self.socketPath)
                self.fd = sock
                var flags = fcntl(sock, F_GETFL, 0)
                if flags >= 0 {
                    flags |= O_NONBLOCK
                    _ = fcntl(sock, F_SETFL, flags)
                }

                let req: [String: Any] = ["id": "sub-\(UUID().uuidString.prefix(8))", "cmd": "subscribe"]
                var line = try JSONSerialization.data(withJSONObject: req)
                line.append(0x0A)
                guard writeAll(fd: sock, data: line) else {
                    self.teardownLocked()
                    return
                }

                let src = DispatchSource.makeReadSource(fileDescriptor: sock, queue: self.queue)
                src.setEventHandler { [weak self] in
                    self?.drainReadLocked()
                }
                src.setCancelHandler { [weak self] in
                    guard let self else { return }
                    if self.fd >= 0 {
                        close(self.fd)
                        self.fd = -1
                    }
                }
                self.readSource = src
                src.resume()
            } catch {
                self.teardownLocked()
            }
        }
    }

    func stop() {
        queue.async { [weak self] in
            self?.teardownLocked(notify: false)
        }
    }

    private func drainReadLocked() {
        guard !closed, fd >= 0 else { return }
        var chunk = [UInt8](repeating: 0, count: 16384)
        while true {
            let n = Darwin.read(fd, &chunk, chunk.count)
            if n > 0 {
                buffer.append(contentsOf: chunk[0..<n])
                while let nl = buffer.firstIndex(of: 0x0A) {
                    let lineData = buffer.subdata(in: 0..<nl)
                    buffer.removeSubrange(0...nl)
                    if lineData.isEmpty { continue }
                    handleLineLocked(lineData)
                }
            } else if n == 0 {
                teardownLocked()
                return
            } else {
                if errno == EAGAIN || errno == EWOULDBLOCK { return }
                if errno == EINTR { continue }
                teardownLocked()
                return
            }
        }
    }

    private func handleLineLocked(_ data: Data) {
        guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
        if !ackReceived, let ok = json["ok"] as? Bool {
            ackReceived = true
            if ok, let dataDict = json["data"] as? [String: Any],
               let snapshot = dataDict["snapshot"] as? [String: Any] {
                onSnapshot?(snapshot)
            } else {
                teardownLocked()
            }
            return
        }
        if let type = json["type"] as? String {
            onEvent?(type, json)
            if type == "end" {
                teardownLocked()
            }
        }
    }

    private func teardownLocked(notify: Bool = true) {
        guard !closed else { return }
        closed = true
        if let src = readSource {
            readSource = nil
            src.cancel()
        } else if fd >= 0 {
            close(fd)
            fd = -1
        }
        if notify {
            onDisconnect?()
        }
    }

    deinit {
        if let src = readSource {
            src.cancel()
        } else if fd >= 0 {
            close(fd)
        }
    }
}

struct KernelDownloadProgress: Equatable, Sendable {
    var phase: String
    var source: String?
    var host: String?
    var partIndex: Int?
    var partsCount: Int?
    var bytesReceived: Int64
    var totalBytes: Int64
    var percent: Double
    var speedBps: Double

    static func parse(jsonLine: String) -> KernelDownloadProgress? {
        guard let data = jsonLine.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              (dict["type"] as? String) == "progress",
              let phase = dict["phase"] as? String else {
            return nil
        }
        func asInt64(_ v: Any?) -> Int64 {
            if let n = v as? NSNumber { return n.int64Value }
            return 0
        }
        func asDouble(_ v: Any?) -> Double {
            if let n = v as? NSNumber { return n.doubleValue }
            return 0
        }
        return KernelDownloadProgress(
            phase: phase,
            source: dict["source"] as? String,
            host: dict["host"] as? String,
            partIndex: (dict["partIndex"] as? NSNumber)?.intValue,
            partsCount: (dict["partsCount"] as? NSNumber)?.intValue,
            bytesReceived: asInt64(dict["bytesReceived"]),
            totalBytes: asInt64(dict["totalBytes"]),
            percent: asDouble(dict["percent"]),
            speedBps: asDouble(dict["speedBps"])
        )
    }
}

enum CliRunner {
    static func runSb(_ args: [String], caller: String = "app") async throws -> String {
        try await runSbStreaming(args, caller: caller, onStderrLine: { _ in }, onProcessStarted: nil)
    }

    static func runSbStreaming(
        _ args: [String],
        caller: String = "app",
        onStderrLine: @escaping @Sendable (String) -> Void,
        onProcessStarted: (@Sendable (Process) -> Void)? = nil
    ) async throws -> String {
        let sbURL = AppPaths.sbExecutableURL
        guard FileManager.default.isExecutableFile(atPath: sbURL.path) else {
            throw SocketRpcError.remoteError("Bundled sb launcher not found at \(sbURL.path)")
        }
        return try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                let proc = Process()
                proc.executableURL = sbURL
                proc.arguments = args
                var env = ProcessInfo.processInfo.environment
                env["SB_CALLER"] = caller
                env["SB_PACKAGED"] = "1"
                env["SB_APP_CONTENTS"] = AppPaths.contentsURL.path
                proc.environment = env

                let outPipe = Pipe()
                let errPipe = Pipe()
                proc.standardOutput = outPipe
                proc.standardError = errPipe

                let lock = NSLock()
                var outData = Data()
                var allStderr = Data()
                var errLineBuf = Data()

                let outHandle = outPipe.fileHandleForReading
                let errHandle = errPipe.fileHandleForReading

                outHandle.readabilityHandler = { handle in
                    let chunk = handle.availableData
                    if chunk.isEmpty {
                        handle.readabilityHandler = nil
                        return
                    }
                    lock.lock()
                    outData.append(chunk)
                    lock.unlock()
                }

                errHandle.readabilityHandler = { handle in
                    let chunk = handle.availableData
                    if chunk.isEmpty {
                        handle.readabilityHandler = nil
                        return
                    }
                    var lines: [String] = []
                    lock.lock()
                    allStderr.append(chunk)
                    errLineBuf.append(chunk)
                    while let nlIdx = errLineBuf.firstIndex(of: 0x0A) {
                        let lineData = errLineBuf.subdata(in: errLineBuf.startIndex..<nlIdx)
                        errLineBuf.removeSubrange(errLineBuf.startIndex...nlIdx)
                        if let s = String(data: lineData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
                           !s.isEmpty {
                            lines.append(s)
                        }
                    }
                    lock.unlock()
                    for l in lines {
                        onStderrLine(l)
                    }
                }

                do {
                    try proc.run()
                    onProcessStarted?(proc)
                    proc.waitUntilExit()

                    outHandle.readabilityHandler = nil
                    errHandle.readabilityHandler = nil

                    let outRem = (try? outHandle.readToEnd()) ?? Data()
                    let errRem = (try? errHandle.readToEnd()) ?? Data()
                    var trailingLines: [String] = []

                    lock.lock()
                    if !outRem.isEmpty { outData.append(outRem) }
                    if !errRem.isEmpty {
                        allStderr.append(errRem)
                        errLineBuf.append(errRem)
                    }
                    while let nlIdx = errLineBuf.firstIndex(of: 0x0A) {
                        let lineData = errLineBuf.subdata(in: errLineBuf.startIndex..<nlIdx)
                        errLineBuf.removeSubrange(errLineBuf.startIndex...nlIdx)
                        if let s = String(data: lineData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
                           !s.isEmpty {
                            trailingLines.append(s)
                        }
                    }
                    if !errLineBuf.isEmpty {
                        if let s = String(data: errLineBuf, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
                           !s.isEmpty {
                            trailingLines.append(s)
                        }
                        errLineBuf.removeAll()
                    }
                    let finalOut = outData
                    let finalErr = allStderr
                    lock.unlock()

                    for l in trailingLines {
                        onStderrLine(l)
                    }

                    let stdoutStr = String(data: finalOut, encoding: .utf8) ?? ""
                    let stderrStr = String(data: finalErr, encoding: .utf8) ?? ""
                    if proc.terminationStatus == 0 {
                        continuation.resume(returning: stdoutStr)
                    } else if proc.terminationReason == .uncaughtSignal {
                        continuation.resume(throwing: CancellationError())
                    } else {
                        let lastNonJsonLine = stderrStr
                            .split(separator: "\n")
                            .map(String.init)
                            .last(where: { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("{\"type\":\"progress\"") })
                            ?? stderrStr
                        let msg = lastNonJsonLine.trimmingCharacters(in: .whitespacesAndNewlines)
                        continuation.resume(throwing: SocketRpcError.remoteError(msg.isEmpty ? "sb exited with code \(proc.terminationStatus)" : msg))
                    }
                } catch {
                    outHandle.readabilityHandler = nil
                    errHandle.readabilityHandler = nil
                    continuation.resume(throwing: error)
                }
            }
        }
    }
}

@MainActor
final class AppStore: ObservableObject {
    static let shared = AppStore()

    @Published var profiles: [ProfileLiveState] = []
    @Published var selectedProfile: String = "default"
    @Published var activeDefaultProfile: String = "default"
    @Published var isMonitoringVisible: Bool = false
    @Published var isPinnedWindow: Bool = false
    @Published var cliInstalled: Bool = false
    @Published var cliStatusMessage: String = "Not installed"
    @Published var isDefaultBrowser: Bool = false
    @Published var screenRecordingGranted: Bool = CGPreflightScreenCaptureAccess()
    @Published var showActivity: Bool = true
    @Published var lastError: String?
    @Published var lastNotice: String?
    @Published var busyAction: String?
    @Published var kernelStatus: KernelStatusSnapshot = AppPaths.inspectKernelStatus()
    @Published var kernelProgress: KernelDownloadProgress?
    @Published var kernelVerifiedVersion: String?

    private var activeKernelInstallProcess: Process?
    private var kernelInstallCancelled: Bool = false

    static let engineDockActivationNotification = Notification.Name("com.pixelpsyche.stealthbrowser.engineDockActivation")
    @Published private(set) var control: PreviewControl?
    @Published var insideChrome = false
    var onControlChange: ((Bool) -> Void)?
    var onEngineDockActivation: ((String) -> Void)?

    private static let appCallerMeta: [String: Any] = [
        "caller": "app",
        "label": "Stealth Pilot App",
        "kind": "app",
        "confidence": "explicit",
    ]

    private var subscriptions: [String: DaemonSubscription] = [:]
    private var pollTimer: Timer?
    private var pendingShowDeadlines: [String: Date] = [:]

    private init() {
        refreshNow()
        pollTimer = Timer.scheduledTimer(withTimeInterval: 1.5, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.refreshNow()
            }
        }
    }

    var currentProfile: ProfileLiveState? {
        profiles.first(where: { $0.name == selectedProfile }) ?? profiles.first
    }

    var currentStatusKind: String {
        if profiles.contains(where: { $0.takeoverActive }) { return "takeover" }
        if profiles.contains(where: { !$0.activeRequests.isEmpty }) { return "working" }
        if profiles.contains(where: { $0.browserRunning }) { return "idle" }
        return "sleeping"
    }

    var activeMenuBarCallerText: String? {
        if let active = profiles.first(where: { !$0.activeRequests.isEmpty }),
           let req = active.activeRequests.first {
            return req.caller?.label ?? req.cmd
        }
        return nil
    }

    func refreshNow() {
        let discovered = AppPaths.discoverProfiles()
        activeDefaultProfile = discovered.active

        var existingByName: [String: ProfileLiveState] = [:]
        for p in profiles { existingByName[p.name] = p }

        var nextList: [ProfileLiveState] = []
        let fm = FileManager.default
        var liveNames = Set<String>()

        for name in discovered.names {
            let sock = AppPaths.socketPath(for: name)
            var item = existingByName[name] ?? ProfileLiveState(
                name: name,
                isActiveDefault: name == discovered.active,
                socketPath: sock
            )
            item.isActiveDefault = (name == discovered.active)
            let sockExists = fm.fileExists(atPath: sock)
            if sockExists {
                liveNames.insert(name)
                ensureSubscription(for: name, socketPath: sock)
            } else {
                subscriptions[name]?.stop()
                subscriptions.removeValue(forKey: name)
                item.running = false
                item.browserRunning = false
                item.windowVisible = false
                item.takeoverActive = false
                item.tabsCount = 0
                item.activeUrl = nil
                item.mode = "sleeping"
                item.vdisplay = nil
                item.browserPid = nil
                item.browserExe = nil
                item.browserGeneration = nil
                item.activeRequests = []
            }
            if !item.running {
                item.geo = AppPaths.cachedGeo(for: name)
                item.geoIsCached = true
            }
            nextList.append(item)
        }

        for (subName, sub) in subscriptions where !liveNames.contains(subName) {
            sub.stop()
            subscriptions.removeValue(forKey: subName)
        }

        if let name = control?.name, !liveNames.contains(name) { endControl(for: name) }
        profiles = nextList
        if !profiles.contains(where: { $0.name == selectedProfile }) {
            selectedProfile = busyAction == "delete" ? "default" : discovered.active
        }

        let cliStatus = CliInstaller.inspect()
        cliInstalled = cliStatus.installed
        cliStatusMessage = cliStatus.detail
        isDefaultBrowser = DefaultBrowser.isDefault()
        screenRecordingGranted = CGPreflightScreenCaptureAccess()
        kernelStatus = AppPaths.inspectKernelStatus()
        if !kernelStatus.installed || kernelVerifiedVersion != kernelStatus.installedVersion {
            kernelVerifiedVersion = nil
        }
    }

    private func ensureSubscription(for profileName: String, socketPath: String) {
        guard subscriptions[profileName] == nil else { return }
        let sub = DaemonSubscription(socketPath: socketPath)
        subscriptions[profileName] = sub

        sub.onSnapshot = { [weak self] snapshot in
            Task { @MainActor [weak self] in
                self?.applySnapshot(snapshot, for: profileName)
            }
        }
        sub.onEvent = { [weak self] type, payload in
            Task { @MainActor [weak self] in
                self?.applyEvent(type: type, payload: payload, for: profileName)
            }
        }
        sub.onDisconnect = { [weak self] in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.subscriptions.removeValue(forKey: profileName)
                self.markDisconnected(profileName: profileName)
            }
        }
        sub.start()
    }

    private func mutateProfile(_ name: String, _ transform: (inout ProfileLiveState) -> Void) {
        guard let idx = profiles.firstIndex(where: { $0.name == name }) else { return }
        var copy = profiles[idx]
        transform(&copy)
        profiles[idx] = copy
    }

    private func markDisconnected(profileName: String) {
        mutateProfile(profileName) { p in
            p.running = false
            p.geo = AppPaths.cachedGeo(for: profileName)
            p.geoIsCached = true
            p.browserRunning = false
            p.windowVisible = false
            p.takeoverActive = false
            p.tabsCount = 0
            p.activeUrl = nil
            p.mode = "sleeping"
            p.vdisplay = nil
            p.browserPid = nil
            p.browserExe = nil
            p.browserGeneration = nil
            p.activeRequests = []
        }
    }

    private func parseInt(_ raw: Any?) -> Int? {
        if let n = raw as? Int { return n }
        if let n = raw as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() {
            return n.intValue
        }
        if let s = raw as? String {
            return Int(s.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        return nil
    }

    private func parsePositiveInt(_ raw: Any?) -> Int? {
        guard let v = parseInt(raw), v > 0 else { return nil }
        return v
    }

    private func nonEmptyString(_ raw: Any?) -> String? {
        guard let s = raw as? String else { return nil }
        let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private func extractBrowserIdentity(from dict: [String: Any]) -> (pid: Int?, exe: String?, generation: Int?) {
        let browser = dict["browser"] as? [String: Any]
        let pid = parsePositiveInt(browser?["pid"]) ?? parsePositiveInt(dict["browserPid"])
        let exe = nonEmptyString(browser?["binary"])
            ?? nonEmptyString(browser?["exe"])
            ?? nonEmptyString(browser?["executable"])
            ?? nonEmptyString(dict["browserExe"])
            ?? nonEmptyString(dict["browserBinary"])
        let generation = parseInt(browser?["generation"])
            ?? parseInt(dict["browserGeneration"])
            ?? parseInt(dict["generation"])
        return (pid, exe, generation)
    }

    private func applySnapshot(_ snap: [String: Any], for name: String) {
        let identity = extractBrowserIdentity(from: snap)
        mutateProfile(name) { p in
            p.geo = GeoInfo(dict: snap["geo"] as? [String: Any])
            p.geoIsCached = false
            p.running = (snap["running"] as? Bool) ?? true
            let state = snap["state"] as? String
            p.browserRunning = (snap["browserRunning"] as? Bool) ?? (state != nil && state != "sleeping")
            p.windowVisible = (snap["windowVisible"] as? Bool) ?? false
            p.takeoverActive = (snap["takeoverActive"] as? Bool) ?? (state == "takeover")
            p.tabsCount = parseInt(snap["tabsCount"]) ?? 0
            p.activeUrl = snap["activeUrl"] as? String
            let browser = snap["browser"] as? [String: Any]
            p.mode = state ?? (p.browserRunning ? "idle" : "sleeping")
            p.vdisplay = VirtualDisplayInfo(dict: (browser?["vdisplay"] as? [String: Any]) ?? (snap["vdisplay"] as? [String: Any]))
            if p.browserRunning {
                p.browserPid = identity.pid
                p.browserExe = identity.exe
                p.browserGeneration = identity.generation
            } else {
                p.browserPid = nil
                p.browserExe = identity.exe
                p.browserGeneration = nil
            }
            if let lc = snap["lastCaller"] as? [String: Any] {
                p.lastCaller = CallerInfo(dict: lc)
            }
            if let reqs = snap["activeRequests"] as? [[String: Any]] {
                p.activeRequests = reqs.compactMap(ActiveRequestInfo.init(dict:))
            }
            if let hist = snap["recentActivity"] as? [[String: Any]] {
                p.recentActivity = hist.compactMap(ActivityEntry.init(dict:)).reversed()
            }
        }
    }

    private func applyEvent(type: String, payload: [String: Any], for name: String) {
        switch type {
        case "geo.changed":
            mutateProfile(name) { p in
                p.geo = GeoInfo(dict: payload["geo"] as? [String: Any])
                p.geoIsCached = false
            }
        case "activity.start":
            guard let req = ActiveRequestInfo(dict: payload) else { return }
            mutateProfile(name) { p in
                if !p.activeRequests.contains(where: { $0.id == req.id }) {
                    p.activeRequests.append(req)
                }
                if let c = req.caller {
                    p.lastCaller = CallerInfo(dict: [
                        "caller": c.caller,
                        "label": c.label,
                        "kind": c.kind,
                        "workspace": c.workspace as Any,
                        "cwd": c.cwd as Any,
                        "cmd": req.cmd,
                        "summary": req.summary,
                        "ts": req.startedAt,
                    ])
                }
            }
        case "activity.end":
            let reqId = payload["requestId"] as? String
            let entry = ActivityEntry(dict: payload)
            mutateProfile(name) { p in
                if let reqId {
                    p.activeRequests.removeAll(where: { $0.id == reqId })
                }
                if p.activeRequests.isEmpty && p.mode == "working" { p.mode = "idle" }
                if let entry {
                    p.recentActivity.insert(entry, at: 0)
                    if p.recentActivity.count > 30 {
                        p.recentActivity = Array(p.recentActivity.prefix(30))
                    }
                }
            }
            refreshStatusAsync(for: name)
        case "display.changed":
            if payload["browserRunning"] as? Bool == false { endControl(for: name) }
            let browser = payload["browser"] as? [String: Any]
            let identity = extractBrowserIdentity(from: payload)
            var needsStatusSync = false
            mutateProfile(name) { p in
                let br = (payload["browserRunning"] as? Bool) ?? p.browserRunning
                let vis = (payload["windowVisible"] as? Bool) ?? p.windowVisible
                p.browserRunning = br
                p.windowVisible = vis
                p.vdisplay = VirtualDisplayInfo(dict: (payload["vdisplay"] as? [String: Any]) ?? (browser?["vdisplay"] as? [String: Any]))
                if !br {
                    p.mode = "sleeping"
                    p.tabsCount = 0
                    p.activeUrl = nil
                    p.browserPid = nil
                    p.browserGeneration = nil
                    p.takeoverActive = false
                } else {
                    p.mode = p.activeRequests.isEmpty ? "idle" : "working"
                    p.browserPid = identity.pid
                    if let exe = identity.exe { p.browserExe = exe }
                    if let gen = identity.generation { p.browserGeneration = gen }
                    if p.browserPid == nil {
                        needsStatusSync = true
                    }
                }
            }
            if needsStatusSync {
                refreshStatusAsync(for: name)
            }
        case "takeover.changed":
            if payload["takeoverActive"] as? Bool != true || payload["windowVisible"] as? Bool == true {
                endControl(for: name)
            }
            mutateProfile(name) { p in
                p.takeoverActive = (payload["takeoverActive"] as? Bool) ?? false
                p.windowVisible = (payload["windowVisible"] as? Bool) ?? p.takeoverActive
            }
            if let profile = profiles.first(where: { $0.name == name }), !profile.takeoverActive {
                ChromeFocus.shared.end(profile: name)
                clearProgrammaticShow(for: name)
            }
        case "end":
            ChromeFocus.shared.end(profile: name)
            endControl(for: name)
            markDisconnected(profileName: name)
        default:
            break
        }
    }

    private func refreshStatusAsync(for name: String) {
        let sock = AppPaths.socketPath(for: name)
        guard FileManager.default.fileExists(atPath: sock) else { return }
        Task {
            if let snap = try? await UnixSocketRpc.send(socketPath: sock, cmd: "status", timeoutSec: 3.0) {
                self.applySnapshot(snap, for: name)
            }
        }
    }

    private func markProgrammaticShow(for profileName: String, seconds: TimeInterval) {
        pendingShowDeadlines[profileName] = Date().addingTimeInterval(seconds)
    }

    private func clearProgrammaticShow(for profileName: String) {
        pendingShowDeadlines.removeValue(forKey: profileName)
    }

    private func isProgrammaticShowActive(for profileName: String) -> Bool {
        guard let deadline = pendingShowDeadlines[profileName] else { return false }
        if deadline > Date() { return true }
        pendingShowDeadlines.removeValue(forKey: profileName)
        return false
    }

    private func isHostSystemChrome(_ url: URL) -> Bool {
        let path = AppPaths.canonicalPath(url)
        return path.hasPrefix("/Applications/Google Chrome.app/")
            || path.hasPrefix(FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications/Google Chrome.app").path + "/")
    }

    private func isManagedKernelExecutable(_ url: URL?) -> Bool {
        guard let url else { return false }
        if isHostSystemChrome(url) { return false }
        if AppPaths.pathsEqual(url, AppPaths.kernelExecutableURL) {
            return true
        }
        if AppPaths.matchesKernelExecutable(url) {
            return true
        }
        for profile in profiles {
            if let exe = profile.browserExe, !exe.isEmpty {
                if AppPaths.pathsEqual(url, URL(fileURLWithPath: exe)) {
                    return true
                }
            }
        }
        return false
    }

    private func surfaceMonitorForEngineActivation(profileName: String, pid: pid_t) {
        guard control == nil, busyAction != "takeover" else { return }
        if !profileName.isEmpty {
            selectedProfile = profileName
        }
        onEngineDockActivation?(profileName)
        NotificationCenter.default.post(
            name: Self.engineDockActivationNotification,
            object: self,
            userInfo: [
                "profileName": profileName,
                "pid": Int(pid),
            ]
        )
    }

    func handleEngineDockActivation(pid: pid_t, executableURL: URL?) {
        guard pid > 0 else { return }
        ChromeFocus.shared.activationChanged(pid)
        if let selfExe = Bundle.main.executableURL, AppPaths.pathsEqual(executableURL, selfExe) {
            return
        }

        let pidInt = Int(pid)
        if let matched = profiles.first(where: { $0.browserRunning && $0.browserPid == pidInt }) {
            if let exe = executableURL, isHostSystemChrome(exe), !isManagedKernelExecutable(exe) {
                return
            }
            if matched.windowVisible && matched.takeoverActive {
                ChromeFocus.shared.show(pid: pidInt, profile: matched.name, activate: false)
                return
            }
            if matched.takeoverActive || matched.windowVisible || isProgrammaticShowActive(for: matched.name) {
                return
            }
            surfaceMonitorForEngineActivation(profileName: matched.name, pid: pid)
            return
        }

        guard isManagedKernelExecutable(executableURL) else { return }

        // If any running profile without a synced PID is under takeover or programmatic Show,
        // do not hijack focus back from the user's Chrome window.
        let ambiguousTakeover = profiles.contains(where: {
            $0.browserRunning && $0.browserPid == nil &&
                ($0.takeoverActive || $0.windowVisible || isProgrammaticShowActive(for: $0.name))
        })
        if ambiguousTakeover {
            return
        }

        let candidate = profiles.first(where: { $0.browserRunning && $0.browserPid == nil && !$0.takeoverActive && !$0.windowVisible })
            ?? (currentProfile.flatMap { ($0.browserRunning && !$0.takeoverActive && !$0.windowVisible) ? $0 : nil })
            ?? profiles.first(where: { $0.browserRunning && !$0.takeoverActive && !$0.windowVisible })
            ?? profiles.first(where: { $0.name == activeDefaultProfile && !$0.takeoverActive && !$0.windowVisible })

        guard let targetName = candidate?.name else {
            return
        }

        refreshNow()
        surfaceMonitorForEngineActivation(profileName: targetName, pid: pid)
    }

    func endControl(for name: String) {
        guard control?.name == name else { return }
        control?.cancel()
        control = nil
        onControlChange?(false)
    }

    func toggleControl(_ profile: ProfileLiveState, virtual: Bool = false, desktop: Bool = false) {
        guard busyAction == nil else { return }
        let name = profile.name
        let active = profile.takeoverActive || profile.windowVisible || control?.name == name
        let cmd = desktop ? "show" : (active ? "hide" : (virtual ? "takeover" : "show"))
        guard cmd != "takeover" || control == nil else { return }
        if cmd == "takeover", !CGPreflightScreenCaptureAccess(), !CGRequestScreenCaptureAccess() {
            lastError = "Allow Screen Recording for virtual control, or use Show on Desktop."
            return
        }
        busyAction = cmd
        lastError = nil
        if cmd == "show" { markProgrammaticShow(for: name, seconds: 6) }
        else { clearProgrammaticShow(for: name) }
        Task {
            defer { self.busyAction = nil }
            do {
                let reply: [String:Any]
                if cmd != "takeover" && (!profile.running || !FileManager.default.fileExists(atPath: profile.socketPath)) {
                    let output = try await CliRunner.runSb(["-p", name, cmd, "--json"])
                    reply = try JSONSerialization.jsonObject(with: Data(output.utf8)) as? [String:Any] ?? [:]
                } else {
                    if !FileManager.default.fileExists(atPath: profile.socketPath) {
                        _ = try await CliRunner.runSb(["-p", name, "start"])
                    }
                    var params: [String:Any] = [:]
                    if desktop, let control, control.name == name { params["token"] = control.token }
                    reply = try await UnixSocketRpc.send(socketPath: profile.socketPath, cmd: cmd, params: params,
                                                         meta: Self.appCallerMeta, timeoutSec: 60)
                }
                if cmd == "takeover", let token = reply["token"] as? String {
                    selectedProfile = name
                    control = PreviewControl(name: name, token: token)
                    onControlChange?(true)
                } else {
                    endControl(for: name)
                }
                if cmd == "show" {
                    markProgrammaticShow(for: name, seconds: 1)
                    let pid = (reply["browserPid"] as? Int) ?? profiles.first(where: { $0.name == name })?.browserPid
                    if let pid { ChromeFocus.shared.show(pid: pid, profile: name) }
                } else if cmd == "hide" {
                    ChromeFocus.shared.end(profile: name)
                }
                refreshNow()
                refreshStatusAsync(for: name)
            } catch {
                clearProgrammaticShow(for: name)
                lastError = error.localizedDescription.contains("Unknown command")
                    ? "Restart this profile to enable Take Over with the updated browser." : error.localizedDescription
            }
        }
    }

    private func runProfileAction(_ action: String, _ args: [String], success: ((String) -> Void)? = nil) {
        guard busyAction == nil else { return }
        busyAction = action
        lastError = nil
        lastNotice = nil
        Task {
            defer {
                busyAction = nil
                refreshNow()
            }
            do {
                let output = try await CliRunner.runSb(args + ["--json"])
                success?(output)
            } catch {
                lastError = error.localizedDescription
            }
        }
    }

    func loadProfileDraft(_ name: String) async -> ProfileDraft? {
        lastError = nil
        do {
            let output = try await CliRunner.runSb(["profile", "list", "--json"])
            let json = try JSONSerialization.jsonObject(with: Data(output.utf8)) as? [String: Any]
            guard let list = json?["profiles"] as? [[String: Any]],
                  let row = list.first(where: { $0["name"] as? String == name }) else {
                throw SocketRpcError.remoteError("Could not find profile “\(name)”.")
            }
            return ProfileDraft(
                name: name, proxy: row["proxy"] as? String ?? "",
                geoMode: row["geoMode"] as? String ?? "auto",
                timezoneId: row["timezoneId"] as? String ?? "",
                locale: row["locale"] as? String ?? "",
                windowSize: row["windowSize"] as? String ?? "",
                notes: row["notes"] as? String ?? ""
            )
        } catch {
            lastError = error.localizedDescription
            return nil
        }
    }

    func createProfile(_ draft: ProfileDraft) {
        var args = ["profile", "create", draft.name] + draft.arguments()
        if draft.makeActive { args.append("--use") }
        runProfileAction("create", args)
    }

    func updateProfile(_ name: String, draft: ProfileDraft, original: ProfileDraft) {
        let changes = draft.arguments(changedFrom: original)
        guard !changes.isEmpty else { return }
        runProfileAction("update", ["profile", "update", name] + changes) { output in
            if let reply = try? JSONSerialization.jsonObject(with: Data(output.utf8)) as? [String: Any],
               reply["restartRequired"] as? Bool == true {
                self.lastNotice = "Profile “\(name)” is running — restart it for changes to take effect."
            }
        }
    }

    func cloneProfile(source: String, destination: String, includeSecrets: Bool) {
        var args = ["profile", "clone", source, destination]
        if includeSecrets { args.append("--include-secrets") }
        runProfileAction("clone", args)
    }

    func deleteProfile(_ name: String) {
        var args = ["profile", "rm", name]
        if name == "default" { args.append("--force") }
        runProfileAction("delete", args) { _ in
            if self.selectedProfile == name { self.selectedProfile = "default" }
        }
    }

    func setActiveDefault(_ name: String) {
        runProfileAction("use", ["profile", "use", name])
    }

    func wakeProfile(_ profileName: String) {
        runProfileAction("start", ["-p", profileName, "start"]) { _ in
            self.refreshStatusAsync(for: profileName)
        }
    }

    func stopProfile(_ name: String) {
        runProfileAction("stop", ["-p", name, "stop", "--force"])
    }

    func stopAll() {
        runProfileAction("stop", ["stop", "--all"])
    }

    func openURLInBrowser(_ url: URL) {
        let target = activeDefaultProfile
        lastError = nil
        markProgrammaticShow(for: target, seconds: 6.0)
        Task {
            do {
                let profile = profiles.first(where: { $0.name == target })
                let sockPath = profile?.socketPath ?? AppPaths.socketPath(for: target)
                var dispatchedViaSocket = false
                if FileManager.default.fileExists(atPath: sockPath) {
                    do {
                        _ = try await UnixSocketRpc.send(
                            socketPath: sockPath,
                            cmd: "open-external",
                            params: ["url": url.absoluteString],
                            meta: Self.appCallerMeta,
                            timeoutSec: 30.0
                        )
                        dispatchedViaSocket = true
                    } catch SocketRpcError.connectFailed, SocketRpcError.closed {
                        dispatchedViaSocket = false
                    }
                }
                if !dispatchedViaSocket {
                    _ = try await CliRunner.runSb(["-p", target, "open-external", url.absoluteString])
                }
                self.markProgrammaticShow(for: target, seconds: 1.0)
                if self.control == nil { self.selectedProfile = target }
                self.refreshNow()
                self.refreshStatusAsync(for: target)
            } catch {
                self.clearProgrammaticShow(for: target)
                self.lastError = error.localizedDescription
            }
        }
    }

    func installCli() {
        let res = CliInstaller.install()
        cliInstalled = res.installed
        cliStatusMessage = res.detail
        if !res.ok {
            lastError = res.detail
        } else {
            lastError = nil
        }
    }

    func setAsDefaultWebBrowser() {
        DefaultBrowser.requestDefault { [weak self] err in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.isDefaultBrowser = DefaultBrowser.isDefault()
                if let err {
                    self.lastError = err.localizedDescription
                }
            }
        }
    }

    func openDataFolder() {
        let root = AppPaths.stateRoot
        try? FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        NSWorkspace.shared.open(root)
    }

    func installKernel(force: Bool = false, source: String = "auto") {
        guard busyAction == nil else { return }
        busyAction = "kernel-install"
        kernelInstallCancelled = false
        lastError = nil
        kernelProgress = KernelDownloadProgress(
            phase: "starting",
            source: source == "auto" ? nil : source,
            host: nil,
            partIndex: nil,
            partsCount: nil,
            bytesReceived: 0,
            totalBytes: 0,
            percent: 0,
            speedBps: 0
        )

        var args = ["kernel", "install", "--progress-json", "--json", "--source", source]
        if force { args.append("--force") }

        Task { [weak self] in
            guard let self else { return }
            defer {
                self.activeKernelInstallProcess = nil
                self.kernelProgress = nil
                self.busyAction = nil
                self.refreshNow()
            }
            do {
                _ = try await CliRunner.runSbStreaming(
                    args,
                    onStderrLine: { [weak self] line in
                        if let parsed = KernelDownloadProgress.parse(jsonLine: line) {
                            Task { @MainActor [weak self] in
                                self?.kernelProgress = parsed
                            }
                        }
                    },
                    onProcessStarted: { [weak self] proc in
                        Task { @MainActor [weak self] in
                            self?.activeKernelInstallProcess = proc
                        }
                    }
                )
                self.refreshNow()
                if self.kernelStatus.installed {
                    self.kernelVerifiedVersion = self.kernelStatus.installedVersion
                }
            } catch is CancellationError {
                self.lastError = nil
            } catch {
                if !self.kernelInstallCancelled {
                    self.lastError = error.localizedDescription
                }
            }
        }
    }

    func cancelKernelInstall() {
        kernelInstallCancelled = true
        if let proc = activeKernelInstallProcess, proc.isRunning {
            proc.terminate()
        }
    }

    func verifyKernel() {
        guard busyAction == nil else { return }
        busyAction = "kernel-check"
        lastError = nil
        Task {
            defer {
                self.busyAction = nil
                self.refreshNow()
            }
            do {
                _ = try await CliRunner.runSb(["kernel", "check", "--json"])
                self.refreshNow()
                self.kernelVerifiedVersion = self.kernelStatus.installedVersion
            } catch {
                self.kernelVerifiedVersion = nil
                self.lastError = error.localizedDescription
            }
        }
    }

    func uninstallKernel() {
        guard busyAction == nil else { return }
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "Uninstall Chrome Kernel?"
        let verLabel = kernelStatus.installedVersion.map { "v\($0) " } ?? ""
        alert.informativeText = "Running Stealth Pilot profiles will be stopped and the downloaded Chrome \(verLabel)engine (~755 MB) will be removed. Your profiles, cookies, vault credentials, and passkeys are preserved."
        alert.addButton(withTitle: "Uninstall Kernel")
        alert.addButton(withTitle: "Cancel")

        guard alert.runModal() == .alertFirstButtonReturn else { return }

        busyAction = "kernel-uninstall"
        lastError = nil
        Task {
            defer {
                self.busyAction = nil
                self.refreshNow()
            }
            do {
                _ = try await CliRunner.runSb(["kernel", "uninstall", "--force", "--json"])
                self.kernelVerifiedVersion = nil
            } catch {
                self.lastError = error.localizedDescription
            }
        }
    }
}
