import AppKit
import Foundation

enum CliInstaller {
    static let targetPath = "/usr/local/bin/sb"
    static let searchPaths = ["/usr/local/bin/sb", "/opt/homebrew/bin/sb"]

    static func inspect() -> (installed: Bool, detail: String) {
        inspect(expected: AppPaths.sbExecutableURL.path, candidatePaths: searchPaths)
    }

    static func inspect(expected: String, candidatePaths: [String] = searchPaths) -> (installed: Bool, detail: String) {
        let fm = FileManager.default
        let resolvedExpected = URL(fileURLWithPath: expected).resolvingSymlinksInPath().path
        var fallbackDetail = "Not installed"

        for candidate in candidatePaths {
            guard let attrs = try? fm.attributesOfItem(atPath: candidate),
                  let type = attrs[.type] as? FileAttributeType else {
                continue
            }
            if type == .typeSymbolicLink, let dest = try? fm.destinationOfSymbolicLink(atPath: candidate) {
                let resolvedDest: String
                if dest.hasPrefix("/") {
                    resolvedDest = URL(fileURLWithPath: dest).resolvingSymlinksInPath().path
                } else {
                    let parent = URL(fileURLWithPath: candidate).deletingLastPathComponent()
                    resolvedDest = parent.appendingPathComponent(dest).resolvingSymlinksInPath().path
                }
                if dest == expected || resolvedDest == resolvedExpected {
                    return (true, "Linked -> \(candidate)")
                }
                if fallbackDetail == "Not installed" {
                    fallbackDetail = "Symlink at \(candidate) points elsewhere (\(dest))"
                }
            } else if fallbackDetail == "Not installed" {
                fallbackDetail = "Existing non-symlink file at \(candidate)"
            }
        }
        return (false, fallbackDetail)
    }

    static func install() -> (ok: Bool, installed: Bool, detail: String) {
        let fm = FileManager.default
        let expected = AppPaths.sbExecutableURL.path
        guard fm.isExecutableFile(atPath: expected) else {
            return (false, false, "Bundled sb missing at \(expected)")
        }

        if let attrs = try? fm.attributesOfItem(atPath: targetPath),
           let type = attrs[.type] as? FileAttributeType,
           type != .typeSymbolicLink {
            return (false, false, "Refusing to overwrite non-symlink file at \(targetPath)")
        }

        let binDir = URL(fileURLWithPath: targetPath).deletingLastPathComponent().path
        do {
            try fm.createDirectory(atPath: binDir, withIntermediateDirectories: true)
            if fm.fileExists(atPath: targetPath) || ((try? fm.attributesOfItem(atPath: targetPath)) != nil) {
                try fm.removeItem(atPath: targetPath)
            }
            try fm.createSymbolicLink(atPath: targetPath, withDestinationPath: expected)
            return (true, true, "Linked -> \(expected)")
        } catch {
            let escapedTarget = targetPath.replacingOccurrences(of: "'", with: "'\\''")
            let escapedSrc = expected.replacingOccurrences(of: "'", with: "'\\''")
            let escapedDir = binDir.replacingOccurrences(of: "'", with: "'\\''")
            let scriptSource = "do shell script \"mkdir -p '\(escapedDir)' && ln -sfn '\(escapedSrc)' '\(escapedTarget)'\" with administrator privileges"
            var errDict: NSDictionary?
            if let script = NSAppleScript(source: scriptSource) {
                _ = script.executeAndReturnError(&errDict)
                if errDict == nil {
                    let check = inspect()
                    return (check.installed, check.installed, check.detail)
                }
                let msg = (errDict?[NSAppleScript.errorMessage] as? String) ?? "Authorization canceled"
                return (false, false, msg)
            }
            return (false, false, error.localizedDescription)
        }
    }
}
