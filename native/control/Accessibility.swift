import AppKit
import ApplicationServices
import IOKit.pwr_mgt

struct ControlError: LocalizedError {
    let code: String
    let message: String
    var errorDescription: String? { message }
}

struct Element: Equatable {
    let reference: AXUIElement

    static func == (left: Element, right: Element) -> Bool {
        CFEqual(left.reference, right.reference)
    }

    func value(_ key: String) -> CFTypeRef? {
        var result: CFTypeRef?
        return AXUIElementCopyAttributeValue(reference, key as CFString, &result) == .success ? result : nil
    }

    func string(_ key: String) -> String? { value(key) as? String }
    func boolean(_ key: String) -> Bool? { value(key) as? Bool }

    func element(_ key: String) -> Element? {
        guard let result = value(key), CFGetTypeID(result) == AXUIElementGetTypeID() else { return nil }
        return Element(reference: unsafeDowncast(result, to: AXUIElement.self))
    }

    func elements(_ key: String) -> [Element] {
        (value(key) as? [AXUIElement] ?? []).map(Element.init)
    }

    var children: [Element] { elements(kAXChildrenAttribute) }
    var role: String { string(kAXRoleAttribute) ?? "" }
    var title: String { string(kAXTitleAttribute) ?? "" }

    var frame: CGRect? {
        guard let position = value(kAXPositionAttribute), CFGetTypeID(position) == AXValueGetTypeID(),
              let size = value(kAXSizeAttribute), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
        var origin = CGPoint.zero
        var extent = CGSize.zero
        guard AXValueGetValue(unsafeDowncast(position, to: AXValue.self), .cgPoint, &origin),
              AXValueGetValue(unsafeDowncast(size, to: AXValue.self), .cgSize, &extent) else { return nil }
        return CGRect(origin: origin, size: extent)
    }

    var actions: [String] {
        var result: CFArray?
        guard AXUIElementCopyActionNames(reference, &result) == .success else { return [] }
        return result as? [String] ?? []
    }

    func perform(_ action: String) throws {
        guard actions.contains(action), boolean(kAXEnabledAttribute) != false else {
            throw ControlError(code: "action_unavailable", message: "The requested Reeder control is unavailable.")
        }
        let result = AXUIElementPerformAction(reference, action as CFString)
        guard result == .success else {
            throw ControlError(code: "action_failed", message: "Reeder could not complete the accessibility action (\(result.rawValue)).")
        }
    }

    func set(_ key: String, to newValue: CFTypeRef) throws {
        var settable = DarwinBoolean(false)
        let status = AXUIElementIsAttributeSettable(reference, key as CFString, &settable)
        guard status == .success, settable.boolValue else {
            throw ControlError(code: "control_unavailable", message: "The Reeder control does not accept the required value.")
        }
        let result = AXUIElementSetAttributeValue(reference, key as CFString, newValue)
        guard result == .success else {
            throw ControlError(code: "action_failed", message: "Reeder rejected an accessibility value (\(result.rawValue)).")
        }
    }

    func descendants(maxDepth: Int, limit: Int) -> [Element] {
        var result: [Element] = []
        func visit(_ element: Element, depth: Int) {
            guard depth <= maxDepth, result.count < limit else { return }
            result.append(element)
            if depth < maxDepth {
                for child in element.children {
                    if result.count == limit { break }
                    visit(child, depth: depth + 1)
                }
            }
        }
        visit(self, depth: 0)
        return result
    }
}

struct ReederAccessibility {
    static let bundleID = "com.reederapp.5.macOS"
    let running: NSRunningApplication
    let element: Element

    static func trusted(prompt: Bool = false) -> Bool {
        var options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: prompt] as [String: Any]
        if #available(macOS 27.3, *) {
            options[kAXTrustedCheckOptionTargetBundleIdentifier as String] = bundleID
        }
        return AXIsProcessTrustedWithOptions(options as CFDictionary)
    }

    private static var application: NSRunningApplication? {
        NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).first
    }

    static var screenIsLocked: Bool {
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return true }
        return session["CGSSessionScreenIsLocked"] as? Bool == true
    }

    // On a sleeping display macOS can report a locked session until the
    // display wakes, even when it requires no login. Only an explicit edit
    // can request a wake. This never dismisses a login screen.
    static func requireEditableDesktop(
        locked: () -> Bool = { screenIsLocked },
        requestWake: () throws -> Void = requestDisplayWake,
        waits: [Int] = [150, 300, 550, 900, 1100]
    ) async throws {
        guard locked() else { return }
        try requestWake()
        for wait in waits {
            try await Task.sleep(for: .milliseconds(wait))
            if !locked() { return }
        }
        throw ControlError(code: "locked", message: "The Mac running Reeder still reports a locked desktop after a display wake request. No command was sent to Reeder.")
    }

    private static func requestDisplayWake() throws {
        var assertion = IOPMAssertionID(kIOPMNullAssertionID)
        let status = IOPMAssertionDeclareUserActivity(
            "Explicit Reeder edit or refresh" as CFString, kIOPMUserActiveRemote, &assertion)
        guard status == kIOReturnSuccess else {
            throw ControlError(code: "locked", message: "macOS could not wake the display for this Reeder request (\(status)).")
        }
        // This is a single activity notification, not a persistent
        // prevent-sleep assertion. macOS expires it on its own idle timer.
    }

    static func readiness() throws -> [String: Any] {
        if screenIsLocked { return ["ok": true, "state": "screen_locked"] }
        if !trusted() { return ["ok": true, "state": "permission_required"] }
        if application == nil { return ["ok": true, "state": "reeder_closed"] }
        return try ReederAccessibility().windowReadiness()
    }

    static func launchForEdit() async throws {
        guard trusted() else {
            throw ControlError(code: "permission", message: "Allow Reeder MCP Control to control Reeder in System Settings.")
        }
        try await requireEditableDesktop()
        guard application == nil else { return }
        guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID) else {
            throw ControlError(code: "closed", message: "Install Reeder Classic on the Mac running the MCP.")
        }
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = true
        configuration.promptsUserIfNeeded = false
        let launched: NSRunningApplication
        do {
            launched = try await NSWorkspace.shared.openApplication(at: url, configuration: configuration)
        } catch {
            throw ControlError(code: "closed", message: "macOS could not start Reeder Classic. Open it once and check for an error.")
        }
        guard launched.bundleIdentifier == bundleID, !launched.isTerminated else {
            throw ControlError(code: "closed", message: "macOS did not return the running Reeder Classic application.")
        }
        let accessibility = Element(reference: AXUIElementCreateApplication(launched.processIdentifier))
        _ = AXUIElementSetMessagingTimeout(accessibility.reference, 0.5)
        for wait in [100, 250, 500, 1000, 1500] {
            if accessibility.role == kAXApplicationRole { return }
            try await Task.sleep(for: .milliseconds(wait))
        }
        if accessibility.role == kAXApplicationRole { return }
        throw ControlError(code: "closed", message: "Reeder started but did not finish launching. Try again when it is ready.")
    }

    init() throws {
        guard Self.trusted() else {
            throw ControlError(code: "permission", message: "Allow Reeder MCP Control to control Reeder in System Settings.")
        }
        guard let running = Self.application else {
            throw ControlError(code: "closed", message: "Reeder Classic is not running.")
        }
        self.running = running
        let app = AXUIElementCreateApplication(running.processIdentifier)
        let status = AXUIElementSetMessagingTimeout(app, 1.5)
        guard status == .success else {
            throw ControlError(code: "unavailable", message: "Reeder accessibility is unavailable (\(status.rawValue)).")
        }
        self.element = Element(reference: app)
    }

    func diagnostic() -> [String: Any] {
        let labels: Set<String> = [
            "Reeder", "File", "Edit", "View", "Article", "Item", "Feed", "Folder", "Window", "Help",
            "Search", "Find", "Find…", "Filter", "All Items", "Unread", "Starred", "Read Later",
            "Add", "Add Feed", "Add Feed…", "Add Subscription", "Add Subscription…", "Subscribe",
            "New Folder", "New Folder…", "Edit Feed", "Edit Feed…", "Edit Folder", "Unsubscribe",
            "Unsubscribe…", Self.accountSyncCommand.menu, Self.accountSyncCommand.title,
            "Copy Link", "Copy Article Link", "Mark as Read",
            "Mark as Unread", "Toggle Unread", "Toggle Starred", "Star", "Unstar", "Add to Read Later",
            "Remove from Read Later", "Move to Folder", "Delete Folder", "Remove Folder"
        ]
        func describe(_ root: Element, depth: Int, limit: Int) -> [[String: Any]] {
            root.descendants(maxDepth: depth, limit: limit).compactMap { node in
                let fixed = [node.title, node.string(kAXDescriptionAttribute), node.string(kAXIdentifierAttribute)]
                    .compactMap { $0 }.first(where: { labels.contains($0) })
                let important = ["AXOutline", "AXTable", "AXList", "AXTabGroup", "AXToolbar", "AXSearchField", "AXWindow", "AXSplitGroup"].contains(node.role)
                guard fixed != nil || important else { return nil }
                return [
                    "role": node.role, "label": fixed ?? "", "actions": node.actions,
                    "childCount": node.children.count, "enabled": node.boolean(kAXEnabledAttribute) as Any? ?? NSNull()
                ]
            }
        }
        let menu = element.element(kAXMenuBarAttribute).map { describe($0, depth: 6, limit: 650) } ?? []
        let windows = element.elements(kAXWindowsAttribute).prefix(4).flatMap { describe($0, depth: 8, limit: 420) }
        return ["running": true, "hidden": running.isHidden, "menu": menu, "structure": windows]
    }
}
