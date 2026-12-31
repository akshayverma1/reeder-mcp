import AppKit
import ApplicationServices
import CryptoKit

struct Locator: Codable {
    let root: String
    let index: Int?
    let path: [Int]
    let fingerprint: String
}

struct UIRequest: Decodable {
    struct NavigationReference: Decodable {
        let id: String
        let url: String
    }

    let command: String
    let locator: Locator?
    let row: Locator?
    let value: String?
    let action: String?
    let match: [String]?
    let area: String?
    let field: String?
    let desired: Bool?
    let originalRead: Bool?
    let isLater: Bool?
    let articleId: String?
    let navigationReference: NavigationReference?
}

extension ReederAccessibility {
    private static let exposedRoles: Set<String> = [
        "AXApplication", "AXWindow", "AXSheet", "AXDrawer", "AXDialog", "AXGroup", "AXScrollArea",
        "AXMenuBar", "AXMenuBarItem", "AXMenu", "AXMenuItem", "AXRow", "AXCell", "AXOutline",
        "AXTable", "AXList", "AXButton", "AXRadioButton", "AXPopUpButton", "AXCheckBox",
        "AXTextField", "AXSearchField", "AXStaticText", "AXSplitGroup", "AXToolbar", "AXDisclosureTriangle"
    ]

    private func identifiers(_ node: Element) -> [String] {
        [node.title, node.string(kAXDescriptionAttribute) ?? "", node.string(kAXIdentifierAttribute) ?? "",
         node.string(kAXHelpAttribute) ?? ""]
    }

    private func fingerprint(_ node: Element) -> String {
        let value = ([node.role] + identifiers(node) + [node.string(kAXValueAttribute) ?? ""]).joined(separator: "\u{001f}")
        return SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    private func root(_ name: String, index: Int?) -> Element? {
        switch name {
        case "menu": return element.element(kAXMenuBarAttribute)
        case "focused": return element.element(kAXFocusedUIElementAttribute)
        case "window":
            let windows = element.elements(kAXWindowsAttribute)
            guard let index, windows.indices.contains(index) else { return nil }
            return windows[index]
        default: return nil
        }
    }

    private func resolve(_ locator: Locator?) throws -> Element {
        guard let locator, locator.path.count <= 14, let start = root(locator.root, index: locator.index) else {
            throw ControlError(code: "changed", message: "The selected Reeder interface is no longer available.")
        }
        var current = start
        for index in locator.path {
            let children = current.children
            guard children.indices.contains(index) else {
                throw ControlError(code: "changed", message: "Reeder's interface changed before the action.")
            }
            current = children[index]
        }
        guard fingerprint(current) == locator.fingerprint else {
            throw ControlError(code: "changed", message: "Reeder's interface changed before the action.")
        }
        return current
    }

    private func requireUnlocked() throws {
        guard !Self.screenIsLocked else {
            throw ControlError(code: "locked", message: "Unlock the Mac running Reeder before requesting an edit or sync.")
        }
    }

    private func requireActive() throws {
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

    private func articleWindowIfPresent() throws -> Element? {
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

    private func prepareArticleWindow() async throws {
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

    private func menuItem(in group: String, matching label: (String) -> Bool) throws -> Element {
        let groups = root("menu", index: nil)?.children.filter { $0.role == "AXMenuBarItem" && $0.title == group } ?? []
        let matches = groups.flatMap(\.children).flatMap(\.children).filter {
            $0.role == "AXMenuItem" && $0.boolean(kAXEnabledAttribute) == true && label($0.title)
        }
        guard groups.count == 1, matches.count == 1, let match = matches.first else {
            throw ControlError(code: "action_unavailable", message: "Reeder did not expose one matching command in the \(group) menu.")
        }
        return match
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
    private static let destructiveConfirmation: [CGRect] = [
        CGRect(x: 0, y: 0, width: 232, height: 41),
        CGRect(x: 0, y: 48, width: 232, height: 41)
    ]

    private var usesMappedDialogs: Bool {
        guard let appURL = running.bundleURL, let bundle = Bundle(url: appURL) else { return false }
        return bundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String == "5060003"
    }

    private func matchingDialog(over window: Element, layout: [CGRect], anchor: Int) -> (Element, [Element])? {
        let windows = element.elements(kAXWindowsAttribute)
        guard windows.count == 2, windows[1] == window, windows[0].string(kAXSubroleAttribute) == kAXDialogSubrole,
              let windowFrame = window.frame else { return nil }
        let dialog = windows[0]
        let buttons = dialog.children
        guard buttons.count == layout.count, let origin = buttons[anchor].frame?.origin else { return nil }
        for (button, expected) in zip(buttons, layout) {
            guard button.role == "AXButton", button.actions == [kAXPressAction],
                  let actual = button.frame, windowFrame.contains(actual),
                  abs(actual.minX - origin.x - expected.minX) <= 1,
                  abs(actual.minY - origin.y - expected.minY) <= 1,
                  abs(actual.width - expected.width) <= 1, abs(actual.height - expected.height) <= 1 else { return nil }
        }
        return (dialog, buttons)
    }

    private func subscribeFeed(_ value: String?) async throws -> [String: Any] {
        guard usesMappedDialogs else {
            throw ControlError(code: "action_unavailable", message: "Automatic subscribing requires the verified Reeder Classic 5.6 build.")
        }
        guard let value, value.count <= 2048, let url = URL(string: value), url.scheme == "https",
              url.fragment == nil, normalized(url) != nil else {
            throw ControlError(code: "unsupported_input", message: "Use a direct HTTPS feed URL.")
        }
        try await prepareArticleWindow()
        if !running.isActive {
            _ = running.activate()
            try await Task.sleep(for: .milliseconds(250))
        }
        try requireActive()
        try menuItem(in: "Accounts") {
            $0.split(whereSeparator: \.isNewline).contains { $0.trimmingCharacters(in: .whitespaces) == "Feeds" }
        }.perform(kAXPressAction)
        try await Task.sleep(for: .milliseconds(350))
        try requireActive()
        guard let window = try articleWindowIfPresent() else {
            throw ControlError(code: "action_unavailable", message: "Reeder did not open the built-in Feeds account.")
        }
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
        guard let search, let input = root("focused", index: nil), input.role == "AXTextField",
              input.string(kAXPlaceholderValueAttribute) == "Feed or Site URL",
              input.element(kAXWindowAttribute) == search else {
            throw ControlError(code: "action_unavailable", message: "Reeder did not open the mapped feed URL search field. No subscription was added.")
        }
        try input.set(kAXValueAttribute, to: value as CFString)
        guard input.string(kAXValueAttribute) == value, root("focused", index: nil) == input else {
            throw ControlError(code: "changed", message: "Reeder did not keep the exact feed URL selected.")
        }
        try input.perform(kAXConfirmAction)

        for wait in [250, 500, 1000, 1500, 2000] {
            try await Task.sleep(for: .milliseconds(wait))
            try requireActive()
            if let (dialog, buttons) = matchingDialog(over: window, layout: Self.singleSubscriptionResult, anchor: 3),
               dialog == search, root("focused", index: nil) == dialog,
               buttons.allSatisfy({ $0.boolean(kAXEnabledAttribute) == true }) {
                // Reeder selects the sole result of the confirmed direct feed URL.
                // Keep result selection, Add to Folder, and Subscribe distinct.
                try buttons[2].perform(kAXPressAction)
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
        guard let window = try articleWindowIfPresent(), let menu = root("menu", index: nil) else {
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

    private func editArticle(_ request: UIRequest, url: URL) async throws -> [String: Any] {
        guard let field = request.field, ["read", "starred", "readLater"].contains(field),
              let desired = request.desired, let isLater = request.isLater,
              field != "readLater" || desired != isLater else {
            throw ControlError(code: "unsupported_input", message: "A desired article state in the appropriate collection is required.")
        }
        let removesSavedCopy = field == "readLater" && !desired
        let preserve = field != "read" && !removesSavedCopy
        if preserve && request.originalRead == nil {
            throw ControlError(code: "unsupported_input", message: "Reeder's original read state could not be established.")
        }

        let window: Element
        if request.command == "edit_article" {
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
        } else {
            window = try await copyArticleURL(matching: url)
        }

        var actionError: Error?
        do {
            try applyArticleState(in: window, field: field, desired: desired, isLater: isLater)
            if removesSavedCopy {
                for wait in [50, 100, 200, 350] {
                    try await Task.sleep(for: .milliseconds(wait))
                    if articleWindowState(element.elements(kAXWindowsAttribute)) == .dialog {
                        try requireActive()
                        guard request.command == "edit_article", usesMappedDialogs,
                              let (dialog, buttons) = matchingDialog(
                                over: window, layout: Self.destructiveConfirmation, anchor: 0),
                              root("focused", index: nil) == dialog,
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
            if request.command == "edit_article" {
                throw ControlError(code: "read_state_unverified", message: actionError.localizedDescription)
            }
            throw actionError
        }
        return ["ok": true, "readStateRestored": restored]
    }

    private func inventory(_ allowed: [String]?, area: String?) -> [String: Any] {
        let allowed = allowed.map(Set.init)
        var entries: [[String: Any]] = []
        var scanned = 0
        let limit = area == "menu" ? 380 : 240
        func walk(_ node: Element, root: String, index: Int?, path: [Int], parent: String) {
            guard path.count <= 9, scanned < limit else { return }
            let role = node.role
            guard role != "AXTextArea", role != "AXImage" else { return }
            scanned += 1
            if role == "AXWebArea" {
                // Only compare the page identity. Do not traverse the rendered article.
                let pageTitle = node.title
                let pageURL = (node.value(kAXURLAttribute) as? URL)?.absoluteString
                let matches = [pageTitle, pageURL ?? ""].filter { allowed?.contains($0) == true }
                if !matches.isEmpty { entries.append(["role": role, "names": matches]) }
                return
            }
            let isInput = role == "AXTextField" || role == "AXSearchField"
            if Self.exposedRoles.contains(role), !isInput || node.string(kAXSubroleAttribute) != "AXSecureTextField" {
                let identified = identifiers(node)
                let textValue = node.string(kAXValueAttribute) ?? ""
                let names = Array(Set(identified.filter { !$0.isEmpty })).sorted()
                let details = ([role] + identified + [textValue]).joined(separator: "\u{001f}")
                let hash = SHA256.hash(data: Data(details.utf8)).map { String(format: "%02x", $0) }.joined()
                let locator = Locator(root: root, index: index, path: path, fingerprint: hash)
                let locatorData = try? JSONEncoder().encode(locator)
                let address = locatorData.flatMap { try? JSONSerialization.jsonObject(with: $0) }
                let safeNames = allowed.map { set in names.filter { set.contains($0) } } ?? names
                let safeValue = isInput ? "" : (allowed.map { $0.contains(textValue) ? textValue : "" } ?? textValue)
                if let address {
                    entries.append([
                        "locator": address, "role": role, "names": safeNames,
                        "text": safeValue, "parentRole": parent, "actions": node.actions,
                        "subrole": node.string(kAXSubroleAttribute) ?? "",
                        "enabled": node.boolean(kAXEnabledAttribute) != false,
                        "selected": node.boolean(kAXSelectedAttribute) as Any? ?? NSNull()
                    ])
                }
            }
            for (offset, child) in node.children.enumerated() where scanned < limit {
                walk(child, root: root, index: index, path: path + [offset], parent: role)
            }
        }
        if area == "menu" {
            if let menu = root("menu", index: nil) { walk(menu, root: "menu", index: nil, path: [], parent: "") }
        } else if area == "focused" {
            if let focused = root("focused", index: nil) {
                walk(focused, root: "focused", index: nil, path: [], parent: "")
            }
        } else {
            for (index, window) in element.elements(kAXWindowsAttribute).prefix(4).enumerated() {
                walk(window, root: "window", index: index, path: [], parent: "")
            }
        }
        if let focused = root("focused", index: nil), ["AXMenu", "AXMenuItem"].contains(focused.role) {
            walk(focused, root: "focused", index: nil, path: [], parent: "")
        }
        return ["ok": true, "entries": entries, "active": running.isActive, "hidden": running.isHidden]
    }

    func windowReadiness() -> [String: Any] {
        let state = running.isHidden ? "reeder_hidden" : articleWindowState(element.elements(kAXWindowsAttribute)).rawValue
        return ["ok": true, "state": state]
    }

    func execute(_ request: UIRequest) async throws -> [String: Any] {
        switch request.command {
        case "inventory":
            return inventory(request.match, area: request.area)
        case "activate":
            if !running.isActive { _ = running.activate() }
            return ["ok": true]
        case "subscribe_feed":
            return try await subscribeFeed(request.value)
        case "open_article":
            try await openArticle(request.value)
            return ["ok": true]
        case "verify_article", "change_article", "edit_article":
            guard let value = request.value, let url = URL(string: value), normalized(url) != nil else {
                throw ControlError(code: "unsupported_input", message: "A verifiable article URL is required.")
            }
            if request.command == "verify_article" {
                _ = try await copyArticleURL(matching: url)
                return ["ok": true]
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
            let matches = root("menu", index: nil)?.descendants(maxDepth: 5, limit: 400)
                .filter { $0.role == "AXMenuItem" && $0.title == "Sync All Accounts" && $0.boolean(kAXEnabledAttribute) == true } ?? []
            guard matches.count == 1, let sync = matches.first else {
                throw ControlError(code: "action_unavailable", message: "Reeder's Sync All Accounts command is unavailable.")
            }
            try sync.perform(kAXPressAction)
            return ["ok": true, "status": "requested"]
        case "cancel_dialog":
            try requireActive()
            let windows = element.elements(kAXWindowsAttribute)
            guard windows.count == 2, let dialog = windows.first else {
                throw ControlError(code: "changed", message: "A single Reeder dialog could not be identified.")
            }
            if let close = dialog.element(kAXCloseButtonAttribute) {
                try close.perform(kAXPressAction)
                return ["ok": true]
            }
            // Escape is sent only to the verified foreground Reeder process.
            guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 53, keyDown: true),
                  let up = CGEvent(keyboardEventSource: nil, virtualKey: 53, keyDown: false) else {
                throw ControlError(code: "action_failed", message: "Could not cancel the Reeder dialog.")
            }
            down.postToPid(running.processIdentifier)
            up.postToPid(running.processIdentifier)
            return ["ok": true]
        case "action":
            try requireActive()
            let element = try resolve(request.locator)
            let allowed: Set<String> = [kAXPressAction, kAXShowMenuAction, kAXPickAction, kAXCancelAction, kAXConfirmAction]
            guard let action = request.action, allowed.contains(action) else {
                throw ControlError(code: "unsupported_action", message: "The requested accessibility action is unavailable.")
            }
            try element.perform(action)
            return ["ok": true]
        case "select":
            try requireActive()
            let container = try resolve(request.locator)
            let row = try resolve(request.row)
            guard ["AXOutline", "AXTable", "AXList"].contains(container.role),
                  row.role == "AXRow", container.children.contains(row) || container.elements(kAXRowsAttribute).contains(row) else {
                throw ControlError(code: "selection_changed", message: "The verified Reeder row is no longer in its list.")
            }
            try container.set(kAXSelectedRowsAttribute, to: [row.reference] as CFArray)
            guard container.elements(kAXSelectedRowsAttribute) == [row] else {
                throw ControlError(code: "selection_changed", message: "Reeder did not select exactly the intended row.")
            }
            return ["ok": true]
        case "input":
            try requireActive()
            let control = try resolve(request.locator)
            guard ["AXTextField", "AXSearchField"].contains(control.role),
                  control.string(kAXSubroleAttribute) != "AXSecureTextField",
                  let value = request.value, value.count <= 2048,
                  !value.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else {
                throw ControlError(code: "unsupported_input", message: "The requested Reeder input is unavailable.")
            }
            try control.set(kAXValueAttribute, to: value as CFString)
            guard control.string(kAXValueAttribute) == value else {
                throw ControlError(code: "input_changed", message: "Reeder did not accept the exact input.")
            }
            return ["ok": true]
        default:
            throw ControlError(code: "unsupported_command", message: "Unknown Reeder control command.")
        }
    }
}
