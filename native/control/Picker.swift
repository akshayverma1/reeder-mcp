import Foundation

// Reeder exposes offscreen rows in a scrollable panel, but its navigation
// controls stay in the window. Only the verified text field is used to
// subscribe in a folder. Confirming it commits the subscription immediately.
struct SubscriptionFolder: Decodable {
    let name: String
    let count: Int

    func validate() throws {
        guard TagEdit.validName(name), (0...250).contains(count) else {
            throw ControlError(code: "unsupported_input", message: "Reeder requires a single folder name and a current folder count.")
        }
    }

    var layout: [CGRect] {
        let rows = (0..<count).map { CGRect(x: 15, y: 134 + $0 * 41, width: 284, height: 42) }
        return rows + [
            CGRect(x: 15, y: 175 + count * 41, width: 284, height: 42),
            CGRect(x: 0, y: 0, width: 50, height: 36),
            CGRect(x: 264, y: 0, width: 50, height: 36)
        ]
    }
}

// Reeder 5.6 draws its own rows. Require the complete, unambiguous account
// catalog, plus the matching row geometry. Never accept an index from the MCP.
struct TagEdit: Decodable {
    let catalog: [String]
    let toggle: [String]
    let assign: String?

    static func validName(_ name: String) -> Bool {
        !name.isEmpty && name.count <= 120 &&
            name == name.trimmingCharacters(in: .whitespacesAndNewlines) &&
            !name.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) })
    }

    func rows() throws -> [Int] {
        guard !toggle.isEmpty || assign != nil, toggle.count <= 40, Set(toggle).count == toggle.count,
              catalog.count <= 250, catalog.allSatisfy(Self.validName),
              Set(catalog.map { $0.lowercased() }).count == catalog.count,
              assign.map(Self.validName) != false, !toggle.contains(where: { $0 == assign }) else {
            throw ControlError(code: "unsupported_input", message: "The tag edit requires unique, unambiguous names in one account.")
        }
        if toggle.isEmpty { return [] }
        let names = try PickerOrder.ordered(catalog)
        return try toggle.map { name in
            guard let index = names.firstIndex(of: name) else {
                throw ControlError(code: "changed", message: "The requested tag is missing from the mapped Reeder picker.")
            }
            return index
        }
    }

    var layout: [CGRect] {
        let rows = catalog.indices.map { CGRect(x: 15, y: 99 + $0 * 41, width: 284, height: 42) }
        return rows + [CGRect(x: 0, y: 0, width: 50, height: 36), CGRect(x: 264, y: 0, width: 50, height: 36)]
    }
}

enum PickerOrder {
    static func ordered(_ names: [String]) throws -> [String] {
        // The mapped list is alphabetical. If lexical, natural, and system
        // orders disagree, no positional operation is safe to dispatch.
        let sorted = names.sorted { $0.lowercased() < $1.lowercased() }
        let natural = names.sorted { $0.localizedStandardCompare($1) == .orderedAscending }
        let localized = names.sorted { $0.localizedCaseInsensitiveCompare($1) == .orderedAscending }
        guard names.allSatisfy(TagEdit.validName),
              Set(names.map { $0.lowercased() }).count == names.count,
              sorted == natural, sorted == localized,
              zip(sorted, sorted.dropFirst()).allSatisfy({
                $0.localizedCaseInsensitiveCompare($1) == .orderedAscending &&
                $0.localizedStandardCompare($1) == .orderedAscending
              }) else {
            throw ControlError(code: "unsupported_input", message: "Reeder's picker order is ambiguous. No unlabeled row was pressed.")
        }
        return sorted
    }
}
