import AppKit
import ApplicationServices

struct UIRequest: Decodable {
    struct NavigationReference: Decodable {
        let id: String
        let url: String
    }

    let command: String
    let value: String?
    let field: String?
    let desired: Bool?
    let originalRead: Bool?
    let isLater: Bool?
    let articleId: String?
    let navigationReference: NavigationReference?
    let tagEdit: TagEdit?
    let subscriptionFolder: SubscriptionFolder?
    let sidebar: SidebarEdit?
}

extension ReederAccessibility {
    func identifiers(_ node: Element) -> [String] {
        [node.title, node.string(kAXDescriptionAttribute) ?? "", node.string(kAXIdentifierAttribute) ?? "",
         node.string(kAXHelpAttribute) ?? ""]
    }

    var focused: Element? { element.element(kAXFocusedUIElementAttribute) }
    private var menuBar: Element? { element.element(kAXMenuBarAttribute) }

    private func requireUnlocked() throws {
        guard !Self.screenIsLocked else {
            throw ControlError(code: "locked", message: "Unlock the Mac running Reeder before requesting an edit or sync.")
        }
    }

    func requireActive() throws {
        try requireUnlocked()
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == running.processIdentifier else {
            throw ControlError(code: "not_active", message: "Reeder is no longer the active app. No control was pressed.")
        }
    }

    private enum ArticleWindowState: String {
        case ready
        case closed = "window_closed"
        case dialog = "dialog_blocking"
        case multiple = "multiple_windows"
        case unrecognized = "window_unrecognized"
    }

    private func articleWindowState(_ windows: [Element]) -> ArticleWindowState {
        if windows.contains(where: {
            $0.string(kAXSubroleAttribute) == kAXDialogSubrole ||
                $0.children.contains(where: { $0.role == "AXSheet" || $0.role == "AXDialog" })
        }) { return .dialog }
        if windows.count > 1 { return .multiple }
        guard let window = windows.first else { return .closed }
        return window.string(kAXSubroleAttribute) == kAXStandardWindowSubrole ? .ready : .unrecognized
    }

    func articleWindowIfPresent() throws -> Element? {
        let windows = element.elements(kAXWindowsAttribute)
        switch articleWindowState(windows) {
        case .ready: return windows.first
        case .closed: return nil
        case .dialog:
            throw ControlError(code: "changed", message: "Close the open Reeder dialog before requesting an article edit.")
        case .multiple:
            throw ControlError(code: "changed", message: "Reeder has multiple windows. Leave one article window open before requesting an edit.")
        case .unrecognized:
            throw ControlError(code: "changed", message: "Reeder has an unrecognized article window. No control was pressed.")
        }
    }

    func prepareArticleWindow() async throws {
        try requireUnlocked()
        if running.isHidden {
            _ = running.activate()
            for wait in [100, 250, 500] {
                try await Task.sleep(for: .milliseconds(wait))
                if !running.isHidden, running.isActive,
                   articleWindowState(element.elements(kAXWindowsAttribute)) != .dialog { break }
            }
            try requireActive()
        }
        if try articleWindowIfPresent() != nil { return }
        guard let appURL = running.bundleURL else {
            throw ControlError(code: "action_unavailable", message: "Reeder's application window could not be reopened.")
        }
        let options = NSWorkspace.OpenConfiguration()
        options.activates = true
        options.promptsUserIfNeeded = false
        _ = try await NSWorkspace.shared.openApplication(at: appURL, configuration: options)
        for wait in [100, 250, 500, 750] {
            if try articleWindowIfPresent() != nil { return }
            try await Task.sleep(for: .milliseconds(wait))
        }
        guard try articleWindowIfPresent() != nil else {
            throw ControlError(code: "action_unavailable", message: "Reeder is running but did not expose an article window. No article link was opened.")
        }
    }

    private func uniqueButton(in window: Element, labels: Set<String>) throws -> (Element, String) {
        let matches = window.descendants(maxDepth: 3, limit: 55).compactMap { node -> (Element, String)? in
            guard node.role == "AXButton", node.boolean(kAXEnabledAttribute) != false,
                  let label = identifiers(node).first(where: labels.contains) else { return nil }
            return (node, label)
        }
        guard matches.count == 1, let first = matches.first else {
            throw ControlError(code: "control_unavailable", message: "Reeder does not expose one unambiguous article control.")
        }
        return first
    }

    func menuItem(in group: String, includeDisabled: Bool = false, matching label: (String) -> Bool) throws -> Element {
        let groups = menuBar?.children.filter { $0.role == "AXMenuBarItem" && $0.title == group } ?? []
        let matches = groups.flatMap(\.children).flatMap(\.children).filter {
            $0.role == "AXMenuItem" && label($0.title) && (includeDisabled || $0.boolean(kAXEnabledAttribute) == true)
        }
        guard groups.count == 1, matches.count == 1, let match = matches.first else {
            throw ControlError(code: "action_unavailable", message: "Reeder did not expose one matching command in the \(group) menu.")
        }
        return match
    }

    // Subscriptions also has a "Sync" command for a different scope.
    static let accountSyncCommand = (menu: "Accounts", title: "Sync All")

    func accountSyncItem() throws -> Element {
        try menuItem(in: Self.accountSyncCommand.menu, includeDisabled: true) { $0 == Self.accountSyncCommand.title }
    }

    private static let subscriptionSearch: [CGRect] = [
        CGRect(x: 15, y: 161, width: 284, height: 42),
        CGRect(x: 15, y: 219, width: 284, height: 42),
        CGRect(x: 15, y: 260, width: 284, height: 42),
        CGRect(x: 15, y: 301, width: 284, height: 42),
        CGRect(x: 15, y: 342, width: 284, height: 42),
        CGRect(x: 15, y: 400, width: 284, height: 42),
        CGRect(x: 0, y: 0, width: 50, height: 36)
    ]
    private static let singleSubscriptionResult: [CGRect] = [
        CGRect(x: 15, y: 84, width: 284, height: 50),
        CGRect(x: 15, y: 174, width: 284, height: 42),
        CGRect(x: 15, y: 215, width: 284, height: 42),
        CGRect(x: 0, y: 0, width: 50, height: 36),
        CGRect(x: 264, y: 0, width: 50, height: 36)
    ]
    static let destructiveConfirmation: [CGRect] = [
        CGRect(x: 0, y: 0, width: 232, height: 41),
        CGRect(x: 0, y: 48, width: 232, height: 41)
    ]

    var usesMappedDialogs: Bool {
        guard let appURL = running.bundleURL, let bundle = Bundle(url: appURL) else { return false }
        return bundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String == "5060003"
    }

    func matchingDialog(over window: Element, layout: [CGRect], anchor: Int, scrollableRows: Bool = false) -> (Element, [Element])? {
        let windows = element.elements(kAXWindowsAttribute)
        guard windows.count == 2, windows[1] == window, windows[0].string(kAXSubroleAttribute) == kAXDialogSubrole,
              let windowFrame = window.frame else { return nil }
        let dialog = windows[0]
        let buttons = dialog.children
        guard buttons.count == layout.count, buttons.indices.contains(anchor),
              let origin = buttons[anchor].frame?.origin else { return nil }
        for (index, button) in buttons.enumerated() {
            let expected = layout[index]
            let canScroll = scrollableRows && index < anchor
            guard button.role == "AXButton", button.actions == [kAXPressAction],
                  let actual = button.frame, windowFrame.contains(actual) || canScroll,
                  abs(actual.minX - origin.x - expected.minX) <= 1,
                  abs(actual.minY - origin.y - expected.minY) <= 1,
                  abs(actual.width - expected.width) <= 1, abs(actual.height - expected.height) <= 1 else { return nil }
        }
        return (dialog, buttons)
    }

    // These two custom editors omit their text fields from AXChildren.
    // A Reeder-only hit test finds the actual AXTextField, even when unfocused.
    // Never click the point or accept a field from another dialog.
    func mappedField(in dialog: Element, origin: CGPoint, offset: CGRect) -> Element? {
        let expected = offset.offsetBy(dx: origin.x, dy: origin.y)
        var hit: AXUIElement?
        guard dialog.frame?.contains(expected) == true,
              AXUIElementCopyElementAtPosition(element.reference, Float(expected.midX), Float(expected.midY), &hit) == .success,
              let hit else { return nil }
        let field = Element(reference: hit)
        guard field.role == "AXTextField", field.string(kAXSubroleAttribute) != "AXSecureTextField",
              field.element(kAXWindowAttribute) == dialog, field.boolean(kAXEnabledAttribute) != false,
              field.actions.contains(kAXConfirmAction), let frame = field.frame,
              abs(frame.minX - expected.minX) <= 1, abs(frame.minY - expected.minY) <= 1,
              abs(frame.width - expected.width) <= 1, abs(frame.height - expected.height) <= 1 else { return nil }
        return field
    }

    func fillMappedField(_ input: Element, value: String, previous: String = "") async throws {
        try requireActive()
        try input.set(kAXFocusedAttribute, to: kCFBooleanTrue)
        try await Task.sleep(for: .milliseconds(150))
        try requireActive()
        guard focused == input, (input.string(kAXValueAttribute) ?? "") == previous else {
            throw ControlError(code: "changed", message: "Reeder's text field changed while receiving focus.")
        }
        try input.set(kAXValueAttribute, to: value as CFString)
        try await Task.sleep(for: .milliseconds(150))
        try requireActive()
        guard focused == input, input.string(kAXValueAttribute) == value else {
            throw ControlError(code: "changed", message: "Reeder did not accept the exact requested name.")
        }
    }

    private func subscribeInFolder(_ folder: SubscriptionFolder, window: Element, original: Element) async throws {
        func editor() -> Element? {
            guard let (dialog, buttons) = matchingDialog(over: window, layout: folder.layout,
                        anchor: folder.count + 1, scrollableRows: true), dialog == original,
                  let origin = buttons[folder.count + 1].frame?.origin,
                  let input = mappedField(in: dialog, origin: origin,
                      offset: CGRect(x: 25, y: 96, width: 264, height: 23)),
                  input.string(kAXPlaceholderValueAttribute) == "New Folder…" else { return nil }
            return input
        }
        for wait in [200, 300, 500, 750] {
            try await Task.sleep(for: .milliseconds(wait))
            if editor() != nil { break }
        }
        try requireActive()
        guard let field = editor() else {
            throw ControlError(code: "changed", message: "The subscription folder picker did not match the current folder list. No name was entered.")
        }
        try await fillMappedField(field, value: folder.name)
        guard editor() == field else {
            throw ControlError(code: "changed", message: "Reeder's folder picker changed before subscribing.")
        }
        try requireActive()
        try field.perform(kAXConfirmAction)
    }

    func feedsWindow() async throws -> Element {
        try await prepareArticleWindow()
        if !running.isActive {
            _ = running.activate()
            try await Task.sleep(for: .milliseconds(250))
        }
        try requireActive()
        try menuItem(in: "Accounts") {
            $0.split(whereSeparator: \.isNewline).contains { $0.trimmingCharacters(in: .whitespaces) == "Feeds" }
        }.perform(kAXPressAction)
        try await Task.sleep(for: .milliseconds(550))
        try requireActive()
        guard let window = try articleWindowIfPresent() else {
            throw ControlError(code: "action_unavailable", message: "Reeder did not open the built-in Feeds account.")
        }
        return window
    }

    private func subscribeFeed(_ value: String?, folder: SubscriptionFolder?) async throws -> [String: Any] {
        guard usesMappedDialogs else {
            throw ControlError(code: "action_unavailable", message: "Automatic subscribing requires the verified Reeder Classic 5.6 build.")
        }
        guard let value, value.count <= 2048, let url = URL(string: value), url.scheme == "https",
              url.fragment == nil, normalized(url) != nil else {
            throw ControlError(code: "unsupported_input", message: "Use a direct HTTPS feed URL.")
        }
        try folder?.validate()
        let window = try await feedsWindow()
        try menuItem(in: "Subscriptions") { $0 == "Add Subscription…" }.perform(kAXPressAction)

        var search: Element?
        for wait in [100, 250, 500, 750] {
            try await Task.sleep(for: .milliseconds(wait))
            if let (dialog, _) = matchingDialog(over: window, layout: Self.subscriptionSearch, anchor: 6) {
                search = dialog
                break
            }
        }
        try requireActive()
        guard let search, let input = focused, input.role == "AXTextField",
              input.string(kAXPlaceholderValueAttribute) == "Feed or Site URL",
              input.element(kAXWindowAttribute) == search else {
            throw ControlError(code: "action_unavailable", message: "Reeder did not open the mapped feed URL search field. No subscription was added.")
        }
        try input.set(kAXValueAttribute, to: value as CFString)
        guard input.string(kAXValueAttribute) == value, focused == input else {
            throw ControlError(code: "changed", message: "Reeder did not keep the exact feed URL selected.")
        }
        try input.perform(kAXConfirmAction)

        for wait in [250, 500, 1000, 1500, 2000] {
            try await Task.sleep(for: .milliseconds(wait))
            try requireActive()
            if let (dialog, buttons) = matchingDialog(over: window, layout: Self.singleSubscriptionResult, anchor: 3),
               dialog == search, focused == dialog,
               buttons.allSatisfy({ $0.boolean(kAXEnabledAttribute) == true }) {
                // Reeder selects the sole result of the confirmed direct feed URL.
                // Keep result selection, Add to Folder, and Subscribe distinct.
                if let folder {
                    try buttons[1].perform(kAXPressAction)
                    try await subscribeInFolder(folder, window: window, original: dialog)
                } else {
                    try buttons[2].perform(kAXPressAction)
                }
                return ["ok": true]
            }
        }
        if let (dialog, buttons) = matchingDialog(over: window, layout: Self.subscriptionSearch, anchor: 6), dialog == search {
            try buttons[6].perform(kAXPressAction)
        }
        throw ControlError(code: "action_unavailable", message: "Reeder did not return the mapped single-feed result. No subscription was added.")
    }

    private func preserveClipboard(_ clipboard: NSPasteboard) throws -> (Int, [NSPasteboardItem]) {
        let previousCount = clipboard.changeCount
        var savedItems: [NSPasteboardItem] = []
        var totalBytes = 0
        for item in clipboard.pasteboardItems ?? [] {
            let saved = NSPasteboardItem()
            for type in item.types {
                let data = item.data(forType: type)
                    ?? (type.rawValue == "public.utf16-external-plain-text"
                        ? item.string(forType: .string)?.data(using: .utf16)
                        : nil)
                guard let data else {
                    throw ControlError(code: "clipboard", message: "The clipboard contains data Reeder Control cannot safely preserve.")
                }
                totalBytes += data.count
                guard totalBytes <= 16 * 1024 * 1024, saved.setData(data, forType: type) else {
                    throw ControlError(code: "clipboard", message: "The clipboard is too large to preserve while verifying a Reeder article.")
                }
            }
            savedItems.append(saved)
        }
        guard clipboard.changeCount == previousCount else {
            throw ControlError(code: "clipboard", message: "The clipboard changed while Reeder Control was checking it.")
        }
        return (previousCount, savedItems)
    }

    private func copyArticleURL(matching expected: URL) async throws -> Element {
        try requireActive()
        guard let window = try articleWindowIfPresent(), let menu = menuBar else {
            throw ControlError(code: "changed", message: "Reeder's article window or menu became unavailable.")
        }
        let share = menu.children.filter { $0.role == "AXMenuBarItem" && $0.title == "Share" }
        let shareItems = share.flatMap { $0.children }.flatMap { $0.children }
        let copy = shareItems.filter { $0.role == "AXMenuItem" && $0.title == "Copy Link" && $0.boolean(kAXEnabledAttribute) == true }
        guard copy.count == 1, let copyLink = copy.first else {
            throw ControlError(code: "target_unverified", message: "Reeder could not expose the selected article's link.")
        }

        let clipboard = NSPasteboard.general
        let (previousCount, savedItems) = try preserveClipboard(clipboard)

        var copiedCount = previousCount
        defer {
            if copiedCount != previousCount && clipboard.changeCount == copiedCount {
                clipboard.clearContents()
                if !savedItems.isEmpty && !clipboard.writeObjects(savedItems) {
                    FileHandle.standardError.write(Data("Reeder Control could not restore the clipboard.\n".utf8))
                }
            }
        }
        do {
            try copyLink.perform(kAXPressAction)
        } catch {
            let count = clipboard.changeCount
            if count != previousCount,
               let value = clipboard.string(forType: .URL) ?? clipboard.string(forType: .string),
               let copied = URL(string: value.trimmingCharacters(in: .whitespacesAndNewlines)),
               normalized(copied) == normalized(expected) {
                copiedCount = count
            }
            throw error
        }
        for _ in 0..<12 {
            copiedCount = clipboard.changeCount
            if copiedCount != previousCount { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        guard copiedCount != previousCount,
              let text = clipboard.string(forType: .URL) ?? clipboard.string(forType: .string),
              let actual = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
              normalized(actual) == normalized(expected), clipboard.changeCount == copiedCount else {
            throw ControlError(code: "target_unverified", message: "The selected Reeder article did not match the requested URL.")
        }
        try requireActive()
        guard element.elements(kAXWindowsAttribute) == [window] else {
            throw ControlError(code: "changed", message: "Reeder's window changed while the article was being verified.")
        }
        return window
    }

    private func normalized(_ url: URL) -> String? {
        guard var value = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let scheme = value.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let host = value.host?.lowercased(), value.user == nil, value.password == nil else { return nil }
        value.scheme = scheme
        value.host = host
        if (scheme == "https" && value.port == 443) || (scheme == "http" && value.port == 80) { value.port = nil }
        if value.path.isEmpty { value.path = "/" }
        return value.string
    }

    private func openArticle(_ identity: String?) async throws {
        try requireUnlocked()
        guard let identity, identity.utf8.count <= 2048,
              (3...4).contains(identity.split(separator: "/", omittingEmptySubsequences: false).count),
              !identity.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }),
              let appURL = running.bundleURL else {
            throw ControlError(code: "unsupported_input", message: "The saved article has no supported Reeder identifier.")
        }
        var link = URLComponents()
        link.scheme = "reeder5"
        link.host = "article"
        link.path = "/" + identity
        guard let url = link.url else {
            throw ControlError(code: "unsupported_input", message: "The saved article could not be addressed in Reeder.")
        }
        let options = NSWorkspace.OpenConfiguration()
        options.activates = true
        options.promptsUserIfNeeded = false
        try await withCheckedThrowingContinuation { (reply: CheckedContinuation<Void, Error>) in
            NSWorkspace.shared.open([url], withApplicationAt: appURL, configuration: options) { app, error in
                if app?.bundleIdentifier == Self.bundleID {
                    reply.resume(returning: ())
                } else {
                    reply.resume(throwing: error ?? ControlError(code: "action_failed", message: "Reeder did not accept the article link."))
                }
            }
        }
    }

    private func openedArticleWindow(matching url: URL) async throws -> Element {
        let waits = [250, 250, 500, 750]
        for (attempt, wait) in waits.enumerated() {
            try await Task.sleep(for: .milliseconds(wait))
            do {
                return try await copyArticleURL(matching: url)
            } catch let error as ControlError where
                attempt < waits.count - 1 && ["not_active", "target_unverified", "changed"].contains(error.code) {
                // A deep link can be delivered before Reeder finishes switching articles.
                continue
            }
        }
        throw ControlError(code: "target_unverified", message: "Reeder's current article could not be verified.")
    }

    private func collectionControl(in window: Element, isLater: Bool) throws -> Element {
        let labels: Set<String> = isLater
            ? ["Delete"] : ["Add to Read Later", "Remove from Read Later", "Added to Read Later"]
        return try uniqueButton(in: window, labels: labels).0
    }

    private func applyArticleState(in window: Element, field: String, desired: Bool, isLater: Bool) throws {
        try requireActive()
        let collection = try collectionControl(in: window, isLater: isLater)
        if isLater && field == "readLater" && !desired {
            try collection.perform(kAXPressAction)
            return
        }

        let actionRemoving: Set<String>
        let actionAdding: Set<String>
        switch field {
        case "read":
            actionRemoving = ["Mark as Unread"]
            actionAdding = ["Mark as Read"]
        case "starred":
            actionRemoving = ["Unstar"]
            actionAdding = ["Star"]
        case "readLater":
            actionRemoving = ["Remove from Read Later", "Added to Read Later"]
            actionAdding = ["Add to Read Later"]
        default:
            throw ControlError(code: "unsupported_action", message: "Unknown article action.")
        }
        let (button, title) = try uniqueButton(in: window, labels: actionAdding.union(actionRemoving))
        if actionRemoving.contains(title) != desired { try button.perform(kAXPressAction) }
    }

    private func restoreReadState(in window: Element, matching url: URL, isLater: Bool, original: Bool) async throws -> Bool {
        let labels: Set<String> = ["Mark as Read", "Mark as Unread"]
        try requireActive()
        guard element.elements(kAXWindowsAttribute) == [window] else {
            throw ControlError(code: "changed", message: "Reeder's window changed before its read state could be restored.")
        }
        let (_, label) = try uniqueButton(in: window, labels: labels)
        if (label == "Mark as Unread") == original { return false }

        let verified = try await copyArticleURL(matching: url)
        _ = try collectionControl(in: verified, isLater: isLater)
        let (button, current) = try uniqueButton(in: verified, labels: labels)
        if (current == "Mark as Unread") == original { return false }
        try button.perform(kAXPressAction)
        return true
    }

    private func applyTags(_ edit: TagEdit, in window: Element, isLater: Bool) async throws {
        try requireActive()
        let rows = try edit.rows()
        guard try articleWindowIfPresent() == window else {
            throw ControlError(code: "changed", message: "The article window changed before opening Tags.")
        }
        _ = try collectionControl(in: window, isLater: isLater)
        try menuItem(in: "Item") { $0 == "Tags…" }.perform(kAXPressAction)

        func editor() -> (Element, Element, [Element])? {
            guard let (dialog, buttons) = matchingDialog(over: window, layout: edit.layout, anchor: edit.catalog.count, scrollableRows: true),
                  let field = focused, field.role == "AXTextField",
                  field.element(kAXWindowAttribute) == dialog,
                  field.string(kAXPlaceholderValueAttribute) == "New Tag…",
                  let anchor = buttons[edit.catalog.count].frame, let input = field.frame,
                  abs(input.minX - anchor.minX - 25) <= 1, abs(input.minY - anchor.minY - 70) <= 1,
                  abs(input.width - 264) <= 1, abs(input.height - 23) <= 1,
                  buttons.allSatisfy({ $0.boolean(kAXEnabledAttribute) == true }) else { return nil }
            return (dialog, field, buttons)
        }

        for wait in [150, 250, 400, 600] {
            try await Task.sleep(for: .milliseconds(wait))
            if editor() != nil { break }
        }
        try requireActive()
        guard let (dialog, field, buttons) = editor(), (field.string(kAXValueAttribute) ?? "").isEmpty else {
            throw ControlError(code: "changed", message: "Reeder’s Tags panel did not match the account catalog. No tag was selected.")
        }
        func verify(_ value: String = "") throws {
            try requireActive()
            guard let (current, input, controls) = editor(), current == dialog, input == field,
                  controls == buttons, (field.string(kAXValueAttribute) ?? "") == value else {
                throw ControlError(code: "changed", message: "The Tags panel changed before the edit could be saved.")
            }
        }

        // The rows are staged. One Save or one confirmed name commits the
        // entire selection. Do not retry either action after sending it.
        do {
            for index in rows {
                try verify()
                try buttons[index].perform(kAXPressAction)
                try await Task.sleep(for: .milliseconds(100))
            }
            if let title = edit.assign {
                try verify()
                try field.set(kAXValueAttribute, to: title as CFString)
                try verify(title)
            } else {
                try verify()
            }
        } catch {
            if running.isActive, !Self.screenIsLocked, let (current, input, controls) = editor(),
               current == dialog, input == field, controls == buttons {
                try buttons[edit.catalog.count].perform(kAXPressAction)
                try await Task.sleep(for: .milliseconds(400))
            }
            throw error
        }
        if edit.assign != nil {
            try field.perform(kAXConfirmAction)
        } else {
            try buttons[edit.catalog.count + 1].perform(kAXPressAction)
        }
        for wait in [150, 250, 400, 600] {
            try await Task.sleep(for: .milliseconds(wait))
            if element.elements(kAXWindowsAttribute) == [window] { return }
        }
        throw ControlError(code: "action_failed", message: "The Tags panel stayed open after Save. The change was not sent again.")
    }

    private func editArticle(_ request: UIRequest, url: URL) async throws -> [String: Any] {
        guard let field = request.field, ["read", "starred", "readLater", "tags"].contains(field),
              (field == "tags") == (request.tagEdit != nil), request.desired != nil || field == "tags",
              let isLater = request.isLater,
              field != "readLater" || request.desired != isLater else {
            throw ControlError(code: "unsupported_input", message: "A desired article state in the appropriate collection is required.")
        }
        let desired = request.desired == true
        if let edit = request.tagEdit {
            guard usesMappedDialogs else {
                throw ControlError(code: "unsupported_input", message: "Tag editing requires the mapped Reeder Classic 5.6 build.")
            }
            _ = try edit.rows()
        }
        let removesSavedCopy = field == "readLater" && !desired
        let preserve = field != "read" && !removesSavedCopy
        if preserve && request.originalRead == nil {
            throw ControlError(code: "unsupported_input", message: "Reeder's original read state could not be established.")
        }

        let window: Element
        if preserve && request.originalRead == false {
            // Check that identity verification can preserve the clipboard before
            // opening an unread article, which may change its read state.
            _ = try preserveClipboard(.general)
        }
        var referenceURL: URL?
        if let reference = request.navigationReference {
            guard field == "read", reference.id != request.articleId,
                  let candidate = URL(string: reference.url),
                  let address = normalized(candidate), address != normalized(url) else {
                throw ControlError(code: "unsupported_input", message: "A different article is required to verify navigation to a shared link.")
            }
            referenceURL = candidate
        }
        // Verify a usable window before opening a link, which can mark it read.
        try await prepareArticleWindow()
        do {
            if let reference = request.navigationReference, let referenceURL {
                // A shared web URL could verify a stale selection. First establish
                // a distinct selection, then require the URL to change after the
                // exact Reeder article link is opened.
                try await openArticle(reference.id)
                let referenceWindow = try await openedArticleWindow(matching: referenceURL)
                _ = try collectionControl(in: referenceWindow, isLater: isLater)
                _ = try uniqueButton(in: referenceWindow, labels: ["Mark as Unread"])
            }
            try await openArticle(request.articleId)
            window = try await openedArticleWindow(matching: url)
        } catch {
            // Navigation can change read status even if verification later fails.
            throw ControlError(code: "read_state_unverified", message: error.localizedDescription)
        }

        var actionError: Error?
        do {
            if let edit = request.tagEdit {
                try await applyTags(edit, in: window, isLater: isLater)
            } else {
                try applyArticleState(in: window, field: field, desired: desired, isLater: isLater)
            }
            if removesSavedCopy {
                for wait in [50, 100, 200, 350] {
                    try await Task.sleep(for: .milliseconds(wait))
                    if articleWindowState(element.elements(kAXWindowsAttribute)) == .dialog {
                        try requireActive()
                        guard usesMappedDialogs,
                              let (dialog, buttons) = matchingDialog(
                                over: window, layout: Self.destructiveConfirmation, anchor: 0),
                              focused == dialog,
                              buttons.allSatisfy({ $0.boolean(kAXEnabledAttribute) == true }) else {
                            throw ControlError(
                                code: "confirmation_required",
                                message: "Reeder did not expose the mapped Read Later confirmation. Review it in Reeder before retrying."
                            )
                        }
                        // The verified saved copy's Delete command opened this dialog.
                        // On the mapped build, Delete Article is above Cancel.
                        try buttons[0].perform(kAXPressAction)
                        break
                    }
                }
            }
        } catch {
            actionError = error
        }

        var restored = false
        let pendingConfirmation = (actionError as? ControlError)?.code == "confirmation_required"
        if preserve || (removesSavedCopy && actionError != nil && !pendingConfirmation),
           let original = request.originalRead {
            do {
                restored = try await restoreReadState(in: window, matching: url, isLater: isLater, original: original)
            } catch {
                throw ControlError(
                    code: "read_state_unverified",
                    message: "Reeder may have applied part of the change. Its original read state could not be restored."
                )
            }
        }
        if let actionError {
            // Even if the button was never pressed, opening the article may
            // have changed its read state. Require a fresh snapshot check.
            throw ControlError(code: "read_state_unverified", message: actionError.localizedDescription)
        }
        return ["ok": true, "readStateRestored": restored]
    }

    func windowReadiness() -> [String: Any] {
        let state = running.isHidden ? "reeder_hidden" : articleWindowState(element.elements(kAXWindowsAttribute)).rawValue
        return ["ok": true, "state": state]
    }

    func execute(_ request: UIRequest) async throws -> [String: Any] {
        switch request.command {
        case "edit_sidebar":
            guard let edit = request.sidebar else {
                throw ControlError(code: "unsupported_input", message: "A verified subscription or folder is required.")
            }
            try await editSidebar(edit)
            return ["ok": true]
        case "subscribe_feed", "subscribe_in_folder":
            guard (request.command == "subscribe_in_folder") == (request.subscriptionFolder != nil) else {
                throw ControlError(code: "unsupported_input", message: "The subscription command does not match the requested folder.")
            }
            return try await subscribeFeed(request.value, folder: request.subscriptionFolder)
        case "edit_article":
            guard let value = request.value, let url = URL(string: value), normalized(url) != nil else {
                throw ControlError(code: "unsupported_input", message: "A verifiable article URL is required.")
            }
            return try await editArticle(request, url: url)
        case "reconcile_article_read":
            guard let value = request.value, let url = URL(string: value), normalized(url) != nil,
                  let isLater = request.isLater, let desired = request.desired else {
                throw ControlError(code: "unsupported_input", message: "A verifiable article and read state are required.")
            }
            // Only retry restoration if the same article is still selected and Reeder
            // is still active. Never reopen a different article or reapply the edit.
            let previous = try await copyArticleURL(matching: url)
            _ = try collectionControl(in: previous, isLater: isLater)
            try await openArticle(request.articleId)
            let window = try await openedArticleWindow(matching: url)
            try applyArticleState(in: window, field: "read", desired: desired, isLater: isLater)
            return ["ok": true]
        case "sync":
            try await prepareArticleWindow()
            if !running.isActive {
                _ = running.activate()
                try await Task.sleep(for: .milliseconds(250))
            }
            try requireActive()
            guard let window = try articleWindowIfPresent() else {
                throw ControlError(code: "action_unavailable", message: "Reeder has no window available for syncing.")
            }
            // A scheduled sync can temporarily disable the command. Wait
            // before pressing it. A press, including an uncertain one, ends
            // this loop and is never replayed.
            for wait in [0, 300, 750, 1500, 2500] {
                if wait > 0 { try await Task.sleep(for: .milliseconds(wait)) }
                try requireActive()
                guard try articleWindowIfPresent() == window, contextMenu(in: window) == nil else { break }
                let sync = try accountSyncItem()
                if sync.boolean(kAXEnabledAttribute) != true { continue }
                try requireActive()
                try sync.perform(kAXPressAction)
                return ["ok": true, "status": "requested"]
            }
            throw ControlError(code: "action_unavailable", message: "Reeder's Sync All command stayed unavailable. No sync was requested.")
        default:
            throw ControlError(code: "unsupported_command", message: "Unknown Reeder control command.")
        }
    }
}
