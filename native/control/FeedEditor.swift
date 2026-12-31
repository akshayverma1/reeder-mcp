import AppKit
import ApplicationServices

// No coordinates, arbitrary commands or button indexes come from the caller.
// Reeder 5.6 uses a context menu followed by an editor or confirmation sheet.
struct SidebarEdit: Decodable {
    enum Action: String, Decodable {
        case moveFeed = "move_feed"
        case renameFeed = "rename_feed"
        case removeFeed = "remove_feed"
        case renameFolder = "rename_folder"
        case deleteFolder = "delete_folder"
    }

    let action: Action
    let title: String
    let site: String?
    let catalog: [String]
    let memberCount: Int
    let parent: String?
    let siblings: [String]
    let toggle: [String]
    let assign: String?

    var isFolder: Bool { action == .renameFolder || action == .deleteFolder }
    var layout: [CGRect] {
        let controls = [CGRect(x: 0, y: 0, width: 50, height: 36), CGRect(x: 352, y: 0, width: 50, height: 36)]
        if isFolder {
            let members = (0..<memberCount).map { CGRect(x: 15, y: 309 + 49 * $0, width: 372, height: 50) }
            return [CGRect(x: 15, y: 227, width: 372, height: 42)] + members + controls
        }
        let rows = catalog.indices.map { CGRect(x: 15, y: 268 + 41 * $0, width: 372, height: 42) }
        return rows + controls
    }

    func validate() throws {
        guard TagEdit.validName(title), catalog.count <= 250, (0...1000).contains(memberCount),
              siblings.count <= 1000, assign.map(TagEdit.validName) != false,
              isFolder ? catalog.filter({ $0 == title }).count == 1 :
                (site?.isEmpty == false && siblings.contains(title)) else {
            throw ControlError(code: "unsupported_input", message: "The requested subscription or folder could not be identified in one account.")
        }
        switch action {
        case .moveFeed:
            _ = try TagEdit(catalog: catalog, toggle: toggle, assign: assign).rows()
        case .renameFeed, .renameFolder:
            guard assign != nil, toggle.isEmpty else {
                throw ControlError(code: "unsupported_input", message: "A rename requires a single new title.")
            }
        case .removeFeed, .deleteFolder:
            guard assign == nil, toggle.isEmpty else {
                throw ControlError(code: "unsupported_input", message: "Removal cannot be combined with another action.")
            }
        }
    }
}

extension ReederAccessibility {
    func contextMenu(in window: Element) -> Element? {
        let menus = window.children.filter { $0.role == "AXMenu" }
        if menus.count == 1 { return menus.first }
        if menus.isEmpty, let focus = focused, focus.role == "AXMenu" { return focus }
        return nil
    }

    private func editorItem(in menu: Element, edit: SidebarEdit) throws -> Element {
        func item(_ selector: String, _ title: String) throws -> Element {
            let items = menu.children.filter {
                $0.role == "AXMenuItem" && $0.title == title && identifiers($0).contains(selector) &&
                    $0.boolean(kAXEnabledAttribute) == true
            }
            guard items.count == 1, let result = items.first else {
                throw ControlError(code: "changed", message: "The Reeder menu did not identify the requested subscription or folder.")
            }
            return result
        }
        if edit.isFolder { return try item("editFolder:", "Edit…") }
        guard let host = edit.site else {
            throw ControlError(code: "changed", message: "The subscription's website is missing.")
        }
        _ = try item("openBrowser:", "Open " + host)
        let editItem = try item("editFeed:", "Edit…")
        let unsubscribe = try item("unsubscribe:", "Unsubscribe…")
        return edit.action == .removeFeed ? unsubscribe : editItem
    }

    func applySidebarEdit(_ edit: SidebarEdit, in window: Element, menu: Element) async throws {
        try edit.validate()
        try requireActive()
        guard usesMappedDialogs, try articleWindowIfPresent() == window, contextMenu(in: window) == menu else {
            throw ControlError(code: "changed", message: "Reeder's subscription menu is no longer the expected one.")
        }
        let item: Element
        do { item = try editorItem(in: menu, edit: edit) }
        catch {
            if contextMenu(in: window) == menu { try menu.perform(kAXCancelAction) }
            throw error
        }
        try requireActive()
        guard contextMenu(in: window) == menu else {
            throw ControlError(code: "changed", message: "The subscription menu changed before the edit.")
        }
        try item.perform(kAXPressAction)
        if edit.action == .removeFeed {
            try await confirmUnsubscribe(in: window)
            return
        }
        try await editForm(edit, in: window)
    }

    private func confirmUnsubscribe(in window: Element) async throws {
        for wait in [150, 250, 450, 650] {
            try await Task.sleep(for: .milliseconds(wait))
            try requireActive()
            guard let (dialog, buttons) = matchingDialog(over: window, layout: Self.destructiveConfirmation, anchor: 0),
                  focused == dialog, buttons.allSatisfy({ $0.boolean(kAXEnabledAttribute) == true }) else { continue }
            // Only the exact feed menu's unsubscribe: action may reach this.
            try buttons[0].perform(kAXPressAction)
            return
        }
        throw ControlError(code: "confirmation_required", message: "Reeder did not show the expected Unsubscribe confirmation. Check the current subscription before trying again.")
    }

    private func confirmDeleteFolder(editor: Element, in window: Element) async throws {
        for wait in [120, 250, 450, 650] {
            try await Task.sleep(for: .milliseconds(wait))
            try requireActive()
            let windows = element.elements(kAXWindowsAttribute)
            guard windows.count == 3, windows[1] == editor, windows[2] == window, let alert = windows.first,
                  alert.string(kAXSubroleAttribute) == kAXDialogSubrole, focused == alert else { continue }
            let labels = alert.children.filter { $0.role == "AXStaticText" }.compactMap { $0.string(kAXValueAttribute) }
            let buttons = alert.children.filter { $0.role == "AXButton" }
            guard labels == ["Are you sure you want to delete this folder?", "Feeds in this folder won't be deleted."],
                  buttons.count == 2, buttons[0].title == "Cancel", buttons[1].title == "Delete Folder" else { break }
            try buttons[1].perform(kAXPressAction)
            return
        }
        throw ControlError(code: "confirmation_required", message: "Reeder did not explicitly confirm that deleting the folder would preserve its feeds.")
    }

    private func editForm(_ edit: SidebarEdit, in window: Element) async throws {
        let layout = edit.layout
        let cancel = layout.count - 2
        func editor() -> (Element, [Element], Element, Element?)? {
            guard let (dialog, buttons) = matchingDialog(over: window, layout: layout, anchor: cancel, scrollableRows: true),
                  let origin = buttons[cancel].frame?.origin,
                  let name = mappedField(in: dialog, origin: origin, offset: CGRect(x: 25, y: 157, width: 352, height: 23)),
                  buttons[cancel].boolean(kAXEnabledAttribute) == true else { return nil }
            if edit.isFolder {
                guard buttons[0].boolean(kAXEnabledAttribute) == true,
                      buttons.dropFirst().prefix(edit.memberCount).allSatisfy({ $0.boolean(kAXEnabledAttribute) == false }) else { return nil }
                return (dialog, buttons, name, nil)
            }
            guard let field = mappedField(in: dialog, origin: origin, offset: CGRect(x: 25, y: 239, width: 352, height: 23)),
                  field.string(kAXPlaceholderValueAttribute) == "New Folder…" else { return nil }
            return (dialog, buttons, name, field)
        }
        for wait in [200, 350, 500, 750] {
            try await Task.sleep(for: .milliseconds(wait))
            if editor() != nil { break }
        }
        try requireActive()
        guard let (dialog, buttons, name, folder) = editor() else {
            throw ControlError(code: "changed", message: "Reeder's subscription editor did not match the account's current catalog. Nothing was saved.")
        }
        func verify(title: String, staged: String = "") throws {
            try requireActive()
            guard let (current, controls, currentName, currentFolder) = editor(), dialog == current,
                  buttons == controls, currentName == name, currentFolder == folder,
                  name.string(kAXValueAttribute) == title, (folder?.string(kAXValueAttribute) ?? "") == staged else {
                throw ControlError(code: "changed", message: "The selected Reeder name or membership list did not match the exact target.")
            }
        }
        let save: Element
        let action: String
        do {
            try verify(title: edit.title)
            switch edit.action {
            case .deleteFolder:
                save = buttons[0]
                action = kAXPressAction
            case .renameFeed, .renameFolder:
                guard let title = edit.assign else { throw ControlError(code: "unsupported_input", message: "Missing new title.") }
                try await fillMappedField(name, value: title, previous: edit.title)
                try verify(title: title)
                save = name
                action = kAXConfirmAction
            case .moveFeed:
                let rows = try TagEdit(catalog: edit.catalog, toggle: edit.toggle, assign: edit.assign).rows()
                for index in rows {
                    try verify(title: edit.title)
                    try buttons[index].perform(kAXPressAction)
                    try await Task.sleep(for: .milliseconds(100))
                }
                if let target = edit.assign, let folder {
                    try await fillMappedField(folder, value: target)
                    try verify(title: edit.title, staged: target)
                    save = folder
                    action = kAXConfirmAction
                } else {
                    try verify(title: edit.title)
                    save = buttons[cancel + 1]
                    action = kAXPressAction
                }
            case .removeFeed:
                throw ControlError(code: "unsupported_input", message: "Unsubscribe requires a verified feed menu.")
            }
            try requireActive()
        } catch {
            if running.isActive, !Self.screenIsLocked, let (current, controls, _, _) = editor(),
               dialog == current, controls == buttons { try buttons[cancel].perform(kAXPressAction) }
            throw error
        }
        try save.perform(action)
        if edit.action == .deleteFolder { try await confirmDeleteFolder(editor: dialog, in: window) }
    }
}
