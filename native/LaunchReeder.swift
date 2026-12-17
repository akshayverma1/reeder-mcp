import AppKit

let bundleID = "com.reederapp.5.macOS"
let workspace = NSWorkspace.shared

do {
    if NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).isEmpty {
        guard let url = workspace.urlForApplication(withBundleIdentifier: bundleID) else {
            throw CocoaError(.fileNoSuchFile, userInfo: [
                NSLocalizedDescriptionKey: "Reeder Classic is not registered with macOS."
            ])
        }
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = false
        configuration.hides = true
        configuration.promptsUserIfNeeded = false
        let app = try await withCheckedThrowingContinuation { (reply: CheckedContinuation<NSRunningApplication, Error>) in
            workspace.openApplication(at: url, configuration: configuration) { app, error in
                if let app {
                    reply.resume(returning: app)
                } else {
                    reply.resume(throwing: error ?? CocoaError(.fileReadUnknown))
                }
            }
        }
        guard app.bundleIdentifier == bundleID else {
            throw CocoaError(.fileReadUnknown, userInfo: [
                NSLocalizedDescriptionKey: "macOS returned an unexpected app for Reeder Classic."
            ])
        }
        print("Requested a hidden Reeder Classic launch.")
    } else {
        print("Reeder Classic is already running.")
    }
} catch {
    FileHandle.standardError.write(Data("Reeder login launch: \(error.localizedDescription)\n".utf8))
    exit(1)
}
