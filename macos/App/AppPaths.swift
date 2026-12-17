import CryptoKit
import Darwin
import Foundation

struct KernelStatusSnapshot: Equatable, Sendable {
    var lockVersion: String?
    var lockBundleVersion: String?
    var installedVersion: String?
    var installedBundleVersion: String?
    var installed: Bool
    var versionMismatch: Bool
    var source: String?
    var appPath: String?
    var binaryPath: String?
    var fallbackTag: String?
    var fallbackParts: Int
    var error: String?
}

enum AppPaths {
    static var bundleURL: URL {
        Bundle.main.bundleURL
    }

    static var contentsURL: URL {
        bundleURL.appendingPathComponent("Contents", isDirectory: true)
    }

    static var sbExecutableURL: URL {
        contentsURL.appendingPathComponent("MacOS/sb", isDirectory: false)
    }

    private static let managedKernelRelativePath = "engine.noindex/Google Chrome.app/Contents/MacOS/Google Chrome"
    private static let packagedKernelRelativePath = "Helpers/browser/kernel/Google Chrome.app/Contents/MacOS/Google Chrome"
    private static let devNoindexKernelRelativePath = "browser/kernel/engine.noindex/Google Chrome.app/Contents/MacOS/Google Chrome"
    private static let devLegacyKernelRelativePath = "browser/kernel/Google Chrome.app/Contents/MacOS/Google Chrome"

    static var kernelDirURL: URL {
        let fm = FileManager.default
        if let envKernelDir = ProcessInfo.processInfo.environment["SB_KERNEL_DIR"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !envKernelDir.isEmpty {
            return URL(fileURLWithPath: envKernelDir, isDirectory: true)
        }
        if bundleURL.pathExtension == "app" && hasPackagedManifest {
            return fm.homeDirectoryForCurrentUser
                .appendingPathComponent("Library/Application Support/StealthBrowser/kernel", isDirectory: true)
        }
        if let root = projectRootURL {
            return root.appendingPathComponent("browser/kernel", isDirectory: true)
        }
        return fm.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/StealthBrowser/kernel", isDirectory: true)
    }

    static var kernelManifestURL: URL {
        kernelDirURL.appendingPathComponent("manifest.json", isDirectory: false)
    }

    static var kernelLockURL: URL {
        if bundleURL.pathExtension == "app" && hasPackagedManifest {
            return contentsURL.appendingPathComponent("Resources/kernel-lock.json", isDirectory: false)
        }
        if let root = projectRootURL {
            return root.appendingPathComponent("browser/kernel/kernel-lock.json", isDirectory: false)
        }
        return contentsURL.appendingPathComponent("Resources/kernel-lock.json", isDirectory: false)
    }

    static var managedKernelExecutableURL: URL {
        kernelDirURL.appendingPathComponent(managedKernelRelativePath, isDirectory: false)
    }

    static func inspectKernelStatus() -> KernelStatusSnapshot {
        let fm = FileManager.default
        var lockVersion: String?
        var lockBundleVersion: String?
        var fallbackTag: String?
        var fallbackParts = 0

        if let lockData = try? Data(contentsOf: kernelLockURL),
           let lockJson = try? JSONSerialization.jsonObject(with: lockData) as? [String: Any] {
            lockVersion = lockJson["version"] as? String
            lockBundleVersion = lockJson["bundleVersion"] as? String
            if let fb = lockJson["fallback"] as? [String: Any] {
                fallbackTag = fb["tag"] as? String
                fallbackParts = (fb["parts"] as? [[String: Any]])?.count ?? 0
            }
        }

        let appURL = kernelDirURL.appendingPathComponent("engine.noindex/Google Chrome.app", isDirectory: true)
        let binURL = appURL.appendingPathComponent("Contents/MacOS/Google Chrome", isDirectory: false)
        let profURL = appURL.appendingPathComponent("Contents/embedded.provisionprofile", isDirectory: false)

        var manifestVersion: String?
        var manifestBundleVersion: String?
        var installedFrom: String?
        if let manData = try? Data(contentsOf: kernelManifestURL),
           let manJson = try? JSONSerialization.jsonObject(with: manData) as? [String: Any] {
            manifestVersion = manJson["version"] as? String
            manifestBundleVersion = manJson["bundleVersion"] as? String
            installedFrom = manJson["installedFrom"] as? String
        }

        let appType = (try? fm.attributesOfItem(atPath: appURL.path)[.type] as? FileAttributeType)
        let appPresent = (appType != nil && appType != .typeSymbolicLink)
        let binExecutable = fm.isExecutableFile(atPath: binURL.path)
        let profPresent = fm.fileExists(atPath: profURL.path)
        let filesPresent = appPresent && binExecutable && profPresent

        let versionMatches: Bool
        if let lv = lockVersion {
            versionMatches = (manifestVersion == lv)
        } else {
            versionMatches = (manifestVersion != nil)
        }

        let installed = filesPresent && versionMatches
        let versionMismatch = filesPresent && lockVersion != nil && manifestVersion != lockVersion

        var errMsg: String? = nil
        if !installed {
            if lockVersion == nil {
                errMsg = "Kernel lockfile missing"
            } else if !filesPresent {
                errMsg = "Chrome v\(lockVersion!) not installed"
            } else if versionMismatch {
                errMsg = "Version mismatch (\(manifestVersion ?? "unknown") != \(lockVersion!))"
            } else {
                errMsg = "Kernel incomplete"
            }
        }

        return KernelStatusSnapshot(
            lockVersion: lockVersion,
            lockBundleVersion: lockBundleVersion,
            installedVersion: filesPresent ? manifestVersion : nil,
            installedBundleVersion: filesPresent ? manifestBundleVersion : nil,
            installed: installed,
            versionMismatch: versionMismatch,
            source: installedFrom,
            appPath: filesPresent ? appURL.path : nil,
            binaryPath: filesPresent ? binURL.path : nil,
            fallbackTag: fallbackTag,
            fallbackParts: fallbackParts,
            error: errMsg
        )
    }

    private static var hasPackagedManifest: Bool {
        let fm = FileManager.default
        return fm.fileExists(atPath: contentsURL.appendingPathComponent("Resources/kernel-lock.json").path)
            || fm.fileExists(atPath: contentsURL.appendingPathComponent("Resources/release-manifest.json").path)
    }

    static var packagedKernelExecutableURL: URL {
        if let envContents = ProcessInfo.processInfo.environment["SB_APP_CONTENTS"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !envContents.isEmpty {
            let envURL = URL(fileURLWithPath: envContents, isDirectory: true)
                .appendingPathComponent(packagedKernelRelativePath, isDirectory: false)
            if FileManager.default.isExecutableFile(atPath: envURL.path) {
                return envURL
            }
        }
        return contentsURL.appendingPathComponent(packagedKernelRelativePath, isDirectory: false)
    }

    static var projectRootURL: URL? {
        let fm = FileManager.default
        var seeds: [URL] = [
            bundleURL,
            URL(fileURLWithPath: fm.currentDirectoryPath, isDirectory: true),
        ]
        if let exe = Bundle.main.executableURL {
            seeds.append(exe.deletingLastPathComponent())
        }
        seeds.append(URL(fileURLWithPath: #filePath, isDirectory: false).deletingLastPathComponent())

        for seed in seeds {
            var dir = seed.standardizedFileURL
            for _ in 0..<8 {
                let pkg = dir.appendingPathComponent("package.json", isDirectory: false)
                let kernelDir = dir.appendingPathComponent("browser/kernel", isDirectory: true)
                let runtimeFile = dir.appendingPathComponent("src/runtime.mjs", isDirectory: false)
                if fm.fileExists(atPath: pkg.path) &&
                    (fm.fileExists(atPath: kernelDir.path) || fm.fileExists(atPath: runtimeFile.path)) {
                    return dir
                }
                let parent = dir.deletingLastPathComponent()
                if parent.path == dir.path { break }
                dir = parent
            }
        }
        return nil
    }

    static var kernelExecutableURL: URL {
        let fm = FileManager.default
        let isPackagedApp = bundleURL.pathExtension == "app" && hasPackagedManifest
        if isPackagedApp {
            let managed = managedKernelExecutableURL
            if fm.isExecutableFile(atPath: managed.path) {
                return URL(fileURLWithPath: canonicalPath(managed), isDirectory: false)
            }
            let packaged = packagedKernelExecutableURL
            if fm.isExecutableFile(atPath: packaged.path) {
                return URL(fileURLWithPath: canonicalPath(packaged), isDirectory: false)
            }
            return managed.standardizedFileURL
        }

        if let root = projectRootURL {
            let devCandidates = [
                root.appendingPathComponent(devNoindexKernelRelativePath, isDirectory: false),
                root.appendingPathComponent(devLegacyKernelRelativePath, isDirectory: false),
            ]
            for candidate in devCandidates where fm.isExecutableFile(atPath: candidate.path) {
                return URL(fileURLWithPath: canonicalPath(candidate), isDirectory: false)
            }
        }

        let managed = managedKernelExecutableURL
        if fm.isExecutableFile(atPath: managed.path) {
            return URL(fileURLWithPath: canonicalPath(managed), isDirectory: false)
        }
        let packaged = packagedKernelExecutableURL
        if fm.isExecutableFile(atPath: packaged.path) {
            return URL(fileURLWithPath: canonicalPath(packaged), isDirectory: false)
        }
        return managed.standardizedFileURL
    }

    static var kernelExecutableCandidates: [URL] {
        let fm = FileManager.default
        var candidates: [URL] = []
        let managed = managedKernelExecutableURL
        if fm.isExecutableFile(atPath: managed.path) {
            candidates.append(managed)
        }
        let packaged = packagedKernelExecutableURL
        if fm.isExecutableFile(atPath: packaged.path) {
            candidates.append(packaged)
        }
        if let root = projectRootURL {
            for rel in [devNoindexKernelRelativePath, devLegacyKernelRelativePath] {
                let url = root.appendingPathComponent(rel, isDirectory: false)
                if fm.isExecutableFile(atPath: url.path) {
                    candidates.append(url)
                }
            }
        }
        if candidates.isEmpty {
            candidates.append(kernelExecutableURL)
        }
        return candidates
    }

    static func canonicalPath(_ url: URL) -> String {
        guard let resolved = realpath(url.path, nil) else { return url.standardizedFileURL.path }
        defer { free(resolved) }
        return String(cString: resolved)
    }

    // Resolve the longest existing prefix, preserving Darwin's /private paths.
    private static func canonicalPath(_ path: String) -> String {
        var parts: [String] = []
        for part in path.split(separator: "/") {
            if part == ".." {
                _ = parts.popLast()
            } else if part != "." {
                parts.append(String(part))
            }
        }
        var missing: [String] = []
        while true {
            let current = "/" + parts.joined(separator: "/")
            if let resolved = realpath(current, nil) {
                defer { free(resolved) }
                let prefix = String(cString: resolved)
                guard !missing.isEmpty else { return prefix }
                return (prefix == "/" ? "/" : prefix + "/") + missing.reversed().joined(separator: "/")
            }
            guard let last = parts.popLast() else { return "/" + missing.reversed().joined(separator: "/") }
            missing.append(last)
        }
    }

    static func pathsEqual(_ lhs: URL?, _ rhs: URL?) -> Bool {
        guard let lhs, let rhs else { return false }
        return canonicalPath(lhs) == canonicalPath(rhs)
    }

    static func matchesKernelExecutable(_ url: URL?) -> Bool {
        guard let url else { return false }
        let target = canonicalPath(url)
        for candidate in kernelExecutableCandidates {
            if canonicalPath(candidate) == target {
                return true
            }
        }
        return false
    }

    static var stateRoot: URL {
        if let env = ProcessInfo.processInfo.environment["SB_HOME"],
           !env.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return URL(fileURLWithPath: env, isDirectory: true)
        }
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support", isDirectory: true)
        return appSupport.appendingPathComponent("StealthBrowser", isDirectory: true)
    }

    static var socketRoot: URL {
        if let env = ProcessInfo.processInfo.environment["SB_SOCKET_DIR"],
           !env.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return URL(fileURLWithPath: env, isDirectory: true).absoluteURL.standardized
        }
        return URL(fileURLWithPath: "/tmp/sb-\(getuid())", isDirectory: true)
    }

    static var profilesDir: URL {
        if let env = ProcessInfo.processInfo.environment["SB_PROFILES_DIR"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !env.isEmpty {
            return URL(fileURLWithPath: env, isDirectory: true)
        }
        return stateRoot.appendingPathComponent("profiles", isDirectory: true)
    }

    static var activeProfileFile: URL {
        if let env = ProcessInfo.processInfo.environment["SB_ACTIVE_PROFILE_FILE"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !env.isEmpty {
            return URL(fileURLWithPath: env, isDirectory: false)
        }
        return stateRoot.appendingPathComponent("active-profile", isDirectory: false)
    }

    /// Mirrors `socketPathForProfile` in `src/runtime.mjs` byte-for-byte.
    static func socketPath(for profileName: String) -> String {
        let key = canonicalPath(stateRoot.absoluteURL.path) + "\0" + profileName
        let digest = SHA256.hash(data: Data(key.utf8))
        let hex = digest.map { String(format: "%02x", $0) }.joined()
        let hash8 = String(hex.prefix(8))

        let lowered = profileName.lowercased()
        var slugChars = ""
        for ch in lowered {
            if (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch == "." || ch == "_" || ch == "-" {
                slugChars.append(ch)
            } else {
                slugChars.append("-")
            }
            if slugChars.count >= 24 { break }
        }
        let slug = slugChars.isEmpty ? "p" : slugChars
        let candidate = socketRoot.appendingPathComponent("\(slug)-\(hash8).sock").path
        if candidate.utf8.count <= 103 {
            return candidate
        }
        return socketRoot.appendingPathComponent("p-\(hash8).sock").path
    }

    static func cachedGeo(for profileName: String) -> GeoInfo? {
        let file = profilesDir.appendingPathComponent(profileName).appendingPathComponent("geo-state.json")
        guard let data = try? Data(contentsOf: file),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return GeoInfo(dict: dict)
    }

    static func discoverProfiles() -> (active: String, names: [String]) {
        let fm = FileManager.default
        var active = "default"
        if let raw = try? String(contentsOf: activeProfileFile, encoding: .utf8) {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { active = trimmed }
        }

        var names = Set<String>(["default"])
        if let entries = try? fm.contentsOfDirectory(at: profilesDir, includingPropertiesForKeys: [.isDirectoryKey], options: [.skipsHiddenFiles]) {
            for entry in entries {
                var isDir: ObjCBool = false
                if fm.fileExists(atPath: entry.path, isDirectory: &isDir), isDir.boolValue {
                    let cfg = entry.appendingPathComponent("profile.json")
                    if fm.fileExists(atPath: cfg.path) {
                        names.insert(entry.lastPathComponent)
                    }
                }
            }
        }
        names.insert(active)

        let sorted = names.sorted { a, b in
            if a == "default" && b != "default" { return true }
            if b == "default" && a != "default" { return false }
            return a.localizedStandardCompare(b) == .orderedAscending
        }
        return (active, sorted)
    }
}

struct CallerInfo: Equatable {
    let caller: String
    let label: String
    let kind: String
    let workspace: String?
    let cwd: String?
    let cmd: String?
    let summary: String?
    let ts: Double?

    init?(dict: [String: Any]?) {
        guard let dict else { return nil }
        self.caller = (dict["caller"] as? String) ?? "unknown"
        self.label = (dict["label"] as? String) ?? self.caller
        self.kind = (dict["kind"] as? String) ?? "unknown"
        self.workspace = dict["workspace"] as? String
        self.cwd = dict["cwd"] as? String
        self.cmd = dict["cmd"] as? String
        self.summary = dict["summary"] as? String
        self.ts = dict["ts"] as? Double
    }
}

struct ActiveRequestInfo: Identifiable, Equatable {
    let id: String
    let cmd: String
    let summary: String
    let caller: CallerInfo?
    let startedAt: Double

    init?(dict: [String: Any]) {
        guard let reqId = dict["requestId"] as? String else { return nil }
        self.id = reqId
        self.cmd = (dict["cmd"] as? String) ?? ""
        self.summary = (dict["summary"] as? String) ?? self.cmd
        self.caller = CallerInfo(dict: dict["caller"] as? [String: Any])
        self.startedAt = (dict["startedAt"] as? Double) ?? 0
    }
}

struct ActivityEntry: Identifiable, Equatable {
    let id: String
    let cmd: String
    let summary: String
    let caller: CallerInfo?
    let ok: Bool
    let errorCategory: String?
    let endedAt: Double
    let durationMs: Int

    init?(dict: [String: Any]) {
        guard let reqId = dict["requestId"] as? String else { return nil }
        let ended = (dict["endedAt"] as? Double) ?? Date().timeIntervalSince1970 * 1000
        self.id = "\(reqId)-\(Int(ended))"
        self.cmd = (dict["cmd"] as? String) ?? ""
        self.summary = (dict["summary"] as? String) ?? self.cmd
        self.caller = CallerInfo(dict: dict["caller"] as? [String: Any])
        self.ok = (dict["ok"] as? Bool) ?? true
        self.errorCategory = dict["errorCategory"] as? String
        self.endedAt = ended
        self.durationMs = (dict["durationMs"] as? Int) ?? Int((dict["durationMs"] as? Double) ?? 0)
    }
}

struct VirtualDisplayInfo: Equatable {
    let displayId: UInt32
    let x: Double
    let y: Double
    let width: Double
    let height: Double
    let pixelWidth: Int
    let pixelHeight: Int
    let scale: Int
    let refreshRate: Double

    init?(dict: [String: Any]?) {
        guard let dict,
              let did = (dict["displayId"] as? NSNumber)?.uint32Value,
              did > 0 else { return nil }
        self.displayId = did
        self.x = (dict["x"] as? NSNumber)?.doubleValue ?? 0
        self.y = (dict["y"] as? NSNumber)?.doubleValue ?? 0
        self.width = (dict["width"] as? NSNumber)?.doubleValue ?? 1440
        self.height = (dict["height"] as? NSNumber)?.doubleValue ?? 900
        self.scale = (dict["scale"] as? NSNumber)?.intValue ?? 2
        self.pixelWidth = (dict["pixelWidth"] as? NSNumber)?.intValue ?? Int(self.width) * self.scale
        self.pixelHeight = (dict["pixelHeight"] as? NSNumber)?.intValue ?? Int(self.height) * self.scale
        self.refreshRate = (dict["refreshRate"] as? NSNumber)?.doubleValue ?? 60
    }
}

struct GeoInfo: Equatable {
    struct Location: Equatable {
        let latitude: Double
        let longitude: Double
        let accuracy: Double

        init?(dict: [String: Any]?) {
            guard let latitude = dict?["latitude"] as? Double,
                  let longitude = dict?["longitude"] as? Double,
                  let accuracy = dict?["accuracy"] as? Double else { return nil }
            self.latitude = latitude
            self.longitude = longitude
            self.accuracy = accuracy
        }
    }

    let mode: String
    let status: String?
    let ip, countryCode, country, region, city, timezoneId: String?
    let geolocation: Location?
    let routeKind, provider, resolvedAt, error: String?
    let restartRequired: Bool

    init?(dict: [String: Any]?) {
        guard let dict else { return nil }
        func value(_ key: String) -> String? {
            guard let text = dict[key] as? String, !text.isEmpty else { return nil }
            return text
        }
        mode = value("mode") ?? "auto"
        status = value("status")
        ip = value("ip")
        countryCode = value("countryCode")
        country = value("country")
        region = value("region")
        city = value("city")
        timezoneId = value("timezoneId")
        geolocation = Location(dict: dict["geolocation"] as? [String: Any])
        routeKind = value("routeKind")
        provider = value("provider")
        resolvedAt = value("resolvedAt")
        error = value("error")
        restartRequired = dict["restartRequired"] as? Bool ?? false
    }

    var summaryText: String? {
        guard mode != "off" else { return nil }
        if mode == "manual" { return timezoneId.map { "Manual · \($0)" } }
        let place = [city ?? region, countryCode ?? country].compactMap { $0 }.joined(separator: ", ")
        return place.isEmpty ? timezoneId : [place, timezoneId].compactMap { $0 }.joined(separator: " · ")
    }
}

struct ProfileLiveState: Identifiable, Equatable {
    var id: String { name }
    let name: String
    var isActiveDefault: Bool
    var geo: GeoInfo?
    var geoIsCached = false
    var running: Bool = false
    var browserRunning: Bool = false
    var windowVisible: Bool = false
    var takeoverActive: Bool = false
    var tabsCount: Int = 0
    var activeUrl: String?
    var mode: String = "sleeping"
    var vdisplay: VirtualDisplayInfo?
    var browserPid: Int?
    var browserExe: String?
    var browserGeneration: Int?
    var lastCaller: CallerInfo?
    var activeRequests: [ActiveRequestInfo] = []
    var recentActivity: [ActivityEntry] = []
    let socketPath: String
}
