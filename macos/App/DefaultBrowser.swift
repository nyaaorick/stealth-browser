import AppKit
import Foundation

enum DefaultBrowser {
    private static let allowedSchemes: Set<String> = ["http", "https", "file"]
    private static var recentlyHandled: [String: Date] = [:]

    static func validateIncomingURL(_ url: URL) -> URL? {
        guard let scheme = url.scheme?.lowercased(), allowedSchemes.contains(scheme) else {
            return nil
        }
        let key = url.absoluteString
        let now = Date()
        recentlyHandled = recentlyHandled.filter { now.timeIntervalSince($0.value) < 1.5 }
        if recentlyHandled[key] != nil {
            return nil
        }
        recentlyHandled[key] = now
        return url
    }

    static func isDefault() -> Bool {
        guard let probe = URL(string: "https://example.com"),
              let resolved = NSWorkspace.shared.urlForApplication(toOpen: probe) else {
            return false
        }
        return resolved.standardizedFileURL == Bundle.main.bundleURL.standardizedFileURL
    }

    static func requestDefault(completion: @escaping (Error?) -> Void) {
        let appURL = Bundle.main.bundleURL
        NSWorkspace.shared.setDefaultApplication(at: appURL, toOpenURLsWithScheme: "https") { err in
            if let err {
                completion(err)
                return
            }
            NSWorkspace.shared.setDefaultApplication(at: appURL, toOpenURLsWithScheme: "http") { err2 in
                completion(err2)
            }
        }
    }
}
