import Darwin
import Foundation

private func resolveExecutableRealPath() -> String {
    var size: UInt32 = 0
    _NSGetExecutablePath(nil, &size)
    var buf = [CChar](repeating: 0, count: Int(size) + 1)
    guard _NSGetExecutablePath(&buf, &size) == 0 else {
        return ProcessInfo.processInfo.arguments[0]
    }
    if let realPtr = realpath(buf, nil) {
        defer { free(realPtr) }
        return String(cString: realPtr)
    }
    return String(cString: buf)
}

let exePath = resolveExecutableRealPath()
let macosDir = URL(fileURLWithPath: exePath).deletingLastPathComponent()
let contentsDir = macosDir.deletingLastPathComponent()

let nodeURL = contentsDir.appendingPathComponent("Helpers/node")
let cliURL = contentsDir.appendingPathComponent("Resources/js/bin/cli.mjs")

guard FileManager.default.isExecutableFile(atPath: nodeURL.path) else {
    fputs("sb error: embedded node runtime missing at \(nodeURL.path)\n", stderr)
    exit(127)
}
guard FileManager.default.fileExists(atPath: cliURL.path) else {
    fputs("sb error: bundled cli entrypoint missing at \(cliURL.path)\n", stderr)
    exit(127)
}

setenv("SB_PACKAGED", "1", 1)
setenv("SB_APP_CONTENTS", contentsDir.path, 1)

var execArgs = [nodeURL.path, cliURL.path]
execArgs.append(contentsOf: ProcessInfo.processInfo.arguments.dropFirst())

var cArgs: [UnsafeMutablePointer<CChar>?] = execArgs.map { strdup($0) }
cArgs.append(nil)
defer {
    for ptr in cArgs where ptr != nil {
        free(ptr)
    }
}

execv(nodeURL.path, &cArgs)
perror("sb execv failed")
exit(127)
