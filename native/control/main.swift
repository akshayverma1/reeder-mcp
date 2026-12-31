import Foundation
import CoreGraphics

func output(_ result: [String: Any]) throws {
    let data = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
    try FileHandle.standardOutput.write(contentsOf: data)
    try FileHandle.standardOutput.write(contentsOf: Data([0x0a]))
}

do {
    switch Array(CommandLine.arguments.dropFirst()) {
    case []:
        try output(["authorized": ReederAccessibility.trusted(prompt: true)])
    case ["--permission"]:
        try output(["authorized": ReederAccessibility.trusted()])
    case ["--inspect"]:
        try output(ReederAccessibility().diagnostic())
    case ["--ui"]:
        let data = FileHandle.standardInput.readDataToEndOfFile()
        guard data.count <= 65_536 else {
            throw ControlError(code: "usage", message: "The local control request is too large.")
        }
        let request: UIRequest
        do {
            request = try JSONDecoder().decode(UIRequest.self, from: data)
        } catch let DecodingError.typeMismatch(type, context) {
            let field = context.codingPath.last?.stringValue ?? "request"
            throw ControlError(code: "unsupported_input", message: "Invalid Reeder control request. The \(field) field must be \(type).")
        } catch is DecodingError {
            throw ControlError(code: "unsupported_input", message: "Invalid Reeder control request. Its JSON is malformed or incomplete.")
        }
        switch request.command {
        case "write_readiness":
            try output(ReederAccessibility.readiness())
        case "write_capabilities":
            try output(["ok": true, "sidebar": CGPreflightPostEventAccess()])
        case "edit_article", "subscribe_feed", "subscribe_in_folder", "edit_sidebar", "sync":
            try await ReederAccessibility.launchForEdit()
            try await output(ReederAccessibility().execute(request))
        case "reconcile_article_read":
            try await output(ReederAccessibility().execute(request))
        default:
            throw ControlError(code: "unsupported_command", message: "Unknown Reeder control command.")
        }
    default:
        throw ControlError(code: "usage", message: "Usage: ReederControl [--permission | --inspect]")
    }
} catch {
    let failure = error as? ControlError
    try? output(["ok": false, "code": failure?.code ?? "internal", "message": error.localizedDescription])
    exit(1)
}
