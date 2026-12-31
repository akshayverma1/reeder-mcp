import AppKit
import ApplicationServices

// The sidebar's custom rows do not appear in AXChildren. Its section headers
// and disclosure buttons do. Positions only locate a candidate context menu.
// FeedEditor separately verifies the menu and editor before committing.
struct SidebarViewport {
    enum Page { case articleList, subscriptions, unknown }
    let page: Page
    let headers: [CGRect]
    let disclosures: [CGRect]

    init(frame: CGRect, buttons: [CGRect]) {
        func near(_ lhs: CGFloat, _ rhs: CGFloat) -> Bool { abs(lhs - rhs) <= 1 }
        headers = buttons.filter {
            near($0.minX, frame.minX - 1) && near($0.height, 34) && near($0.width, 594)
        }.sorted { $0.midY < $1.midY }
        disclosures = buttons.filter {
            near($0.minX, frame.minX + 19) && near($0.width, 22) && near($0.height, 22)
        }.sorted { $0.midY < $1.midY }
        func toolbarButton(_ x: CGFloat, width: CGFloat) -> Bool {
            buttons.filter {
                near($0.minX, frame.minX + x) && near($0.minY, frame.minY + 8) &&
                    near($0.width, width) && near($0.height, 36)
            }.count == 1
        }
        let back = toolbarButton(75, width: 36)
        if !headers.isEmpty || !disclosures.isEmpty {
            page = back ? .unknown : .subscriptions
        } else if back && toolbarButton(223, width: 50) && toolbarButton(271, width: 50) {
            page = .articleList
        } else {
            page = .unknown
        }
    }
}

struct SidebarLayout {
    let folders: [CGRect]
    let feedsHeader: CGRect?

    init(_ viewport: SidebarViewport, folderCount: Int) throws {
        guard viewport.page == .subscriptions else {
            throw ControlError(code: "changed", message: "The Feeds subscription list is not visible.")
        }
        let headers = viewport.headers, disclosures = viewport.disclosures
        func near(_ lhs: CGFloat, _ rhs: CGFloat) -> Bool { abs(lhs - rhs) <= 1 }
        // During a folder transition Reeder can expose a detached button
        // between grid positions. Accept only one complete 32-point grid.
        let candidates = headers.compactMap { header -> [CGRect]? in
            let grid = disclosures.filter {
                let steps = ($0.midY - header.midY) / 32
                return steps >= 0.96 && near(steps.rounded() * 32, $0.midY - header.midY)
            }
            guard !grid.isEmpty, grid.count == folderCount, near(grid[0].midY, header.midY + 32),
                  zip(grid, grid.dropFirst()).allSatisfy({ $1.midY - $0.midY >= 31 }) else { return nil }
            return grid
        }
        if folderCount == 0 && disclosures.isEmpty {
            folders = []
        } else if candidates.count == 1 {
            folders = candidates[0]
        } else {
            throw ControlError(code: "changed", message: "The Feeds sidebar does not expose the expected folder grid. No menu was opened.")
        }
        let bottom = folders.last?.midY ?? -CGFloat.infinity
        feedsHeader = headers.last.flatMap { $0.midY > bottom ? $0 : nil }
    }

    func expanded(_ index: Int, members: Int) throws -> Bool {
        guard folders.indices.contains(index), members > 0 else {
            throw ControlError(code: "changed", message: "The folder is missing from Reeder's sidebar.")
        }
        let origin = folders[index].midY
        let next = index + 1 < folders.count ? folders[index + 1].midY - 32 :
            feedsHeader.map { $0.midY - 52 }
        guard let next else {
            throw ControlError(code: "changed", message: "The folder's bounds are unavailable.")
        }
        if abs(next - origin) <= 1 { return false }
        if abs(next - origin - CGFloat(members * 32)) <= 1 { return true }
        throw ControlError(code: "changed", message: "The number of subscription rows differs from the current folder membership.")
    }
}

extension ReederAccessibility {
    func sidebarViewport(_ window: Element) throws -> SidebarViewport {
        try requireActive()
        guard try articleWindowIfPresent() == window, let frame = window.frame, contextMenu(in: window) == nil else {
            throw ControlError(code: "changed", message: "Reeder's sidebar was interrupted by another window or menu.")
        }
        let buttons = window.children.filter { $0.role == "AXButton" }.compactMap(\.frame)
        return SidebarViewport(frame: frame, buttons: buttons)
    }

    func prepareSidebarWindow() async throws -> Element {
        let window = try await feedsWindow()
        try menuItem(in: "View") { $0 == "All Items" }.perform(kAXPressAction)
        try await Task.sleep(for: .milliseconds(550))
        // In compact mode selecting the same account can leave an article
        // list open. Going back from the actual sidebar would leave Feeds.
        if try sidebarViewport(window).page == .articleList {
            let back = try menuItem(in: "View") { $0 == "Go Back" }
            guard try sidebarViewport(window).page == .articleList else {
                throw ControlError(code: "changed", message: "The article list changed during sidebar navigation.")
            }
            try back.perform(kAXPressAction)
            try await Task.sleep(for: .milliseconds(550))
        }
        guard try sidebarViewport(window).page == .subscriptions else {
            throw ControlError(code: "changed", message: "Reeder did not show the Feeds sidebar.")
        }
        return window
    }

    private func sidebarLayout(_ window: Element, _ edit: SidebarEdit) throws -> SidebarLayout {
        try SidebarLayout(sidebarViewport(window), folderCount: edit.catalog.count)
    }

    private func scrollSidebar(_ window: Element, frame: CGRect, by distance: CGFloat) async throws {
        guard window.frame == frame, try sidebarViewport(window).page == .subscriptions,
              let scroll = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1,
                wheel1: Int32(max(-1600, min(1600, distance))), wheel2: 0, wheel3: 0) else {
            throw ControlError(code: "changed", message: "The Feeds sidebar cannot be scrolled in its current state.")
        }
        try deliverToSidebar([scroll], at: CGPoint(x: frame.minX + 82, y: frame.midY), window: window)
        try await Task.sleep(for: .milliseconds(550))
    }

    private func revealGrid(_ window: Element, _ edit: SidebarEdit, requireBottom: Bool) async throws {
        guard let frame = window.frame, frame.height >= 360 else {
            throw ControlError(code: "changed", message: "Reeder's window is too small to map its sidebar.")
        }
        for attempt in 0...3 {
            let view = try sidebarViewport(window)
            guard view.page == .subscriptions else { break }
            if view.disclosures.count >= edit.catalog.count {
                let layout = try SidebarLayout(view, folderCount: edit.catalog.count)
                if !requireBottom || layout.feedsHeader != nil { return }
            }
            guard attempt < 3 else { break }
            // Virtualized rows can be absent above or below the viewport.
            // Never infer a missing row by extrapolating the partial list.
            let firstRow = view.disclosures.first?.midY ?? frame.maxY
            let startVisible = view.headers.contains { abs($0.midY + 32 - firstRow) <= 1 }
            let direction: CGFloat = startVisible || view.disclosures.isEmpty ? -1 : 1
            try await scrollSidebar(window, frame: frame, by: direction * frame.height / 3)
        }
        throw ControlError(code: "changed", message: "Reeder did not show the complete folder grid. No menu was opened.")
    }

    private func deliverToSidebar(_ events: [CGEvent], at point: CGPoint, window: Element) throws {
        try requireActive()
        guard CGPreflightPostEventAccess(), usesMappedDialogs, try articleWindowIfPresent() == window,
              let frame = window.frame, frame.contains(point), point.x == frame.minX + 82,
              point.y >= frame.minY + 60, point.y <= frame.maxY - 8,
              let records = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            throw ControlError(code: "action_unavailable", message: "The helper cannot target Reeder's sidebar in this session.")
        }
        let windows = records.filter { record in
            guard record[kCGWindowOwnerPID as String] as? Int32 == running.processIdentifier,
                  record[kCGWindowLayer as String] as? Int == 0,
                  let bounds = record[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: bounds) else { return false }
            return rect.equalTo(frame)
        }
        guard windows.count == 1, let number = windows.first?[kCGWindowNumber as String] as? Int64 else {
            throw ControlError(code: "changed", message: "A single visible Reeder window could not be verified.")
        }
        try requireActive()
        for event in events {
            event.location = point
            event.flags = []
            event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: number)
            event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: number)
            event.postToPid(running.processIdentifier)
        }
    }

    private func revealSidebarRow(_ window: Element, _ edit: SidebarEdit, at y: (SidebarLayout) throws -> CGFloat) async throws -> CGPoint {
        guard let frame = window.frame, frame.height >= 360 else {
            throw ControlError(code: "changed", message: "Reeder's window is too small to map its sidebar.")
        }
        let x = frame.minX + 82
        for attempt in 0...3 {
            let position = try y(sidebarLayout(window, edit))
            let target = CGPoint(x: x, y: position)
            if position >= frame.minY + 66 && position <= frame.maxY - 18 {
                try await Task.sleep(for: .milliseconds(180))
                guard window.frame == frame, abs(try y(sidebarLayout(window, edit)) - position) <= 1 else {
                    throw ControlError(code: "changed", message: "The subscription list is still moving.")
                }
                return target
            }
            guard attempt < 3 else { break }
            try await scrollSidebar(window, frame: frame, by: frame.midY - position)
        }
        throw ControlError(code: "changed", message: "Reeder did not reveal the requested sidebar entry.")
    }

    private func toggleFolder(_ index: Int, in window: Element, edit: SidebarEdit) async throws {
        _ = try await revealSidebarRow(window, edit) { $0.folders[index].midY }
        let rect = try sidebarLayout(window, edit).folders[index]
        let matches = window.children.filter { $0.role == "AXButton" && $0.frame == rect }
        guard matches.count == 1, let button = matches.first else {
            throw ControlError(code: "changed", message: "The expected folder disclosure button is no longer available.")
        }
        try requireActive()
        try button.perform(kAXPressAction)
        try await Task.sleep(for: .milliseconds(550))
    }

    func editSidebar(_ edit: SidebarEdit) async throws {
        guard CGPreflightPostEventAccess(), usesMappedDialogs else {
            throw ControlError(code: "action_unavailable", message: "Sidebar editing requires event access on the Mac running Reeder Classic 5.6.")
        }
        try edit.validate()
        let catalog = try PickerOrder.ordered(edit.catalog)
        let window = try await prepareSidebarWindow()
        let requireBottom = !edit.isFolder && (edit.parent == nil || edit.parent == catalog.last)
        try await revealGrid(window, edit, requireBottom: requireBottom)
        let point: CGPoint
        if edit.isFolder, let index = catalog.firstIndex(of: edit.title) {
            point = try await revealSidebarRow(window, edit) { $0.folders[index].midY }
        } else {
            let siblings = try PickerOrder.ordered(edit.siblings)
            guard let index = siblings.firstIndex(of: edit.title) else {
                throw ControlError(code: "changed", message: "The feed title was not present in its current folder.")
            }
            let offset = CGFloat(32 * (index + 1))
            if let parent = edit.parent {
                guard let group = catalog.firstIndex(of: parent) else {
                    throw ControlError(code: "changed", message: "The feed's parent is missing from Reeder.")
                }
                if try !sidebarLayout(window, edit).expanded(group, members: siblings.count) {
                    try await toggleFolder(group, in: window, edit: edit)
                    try await revealGrid(window, edit, requireBottom: requireBottom)
                }
                point = try await revealSidebarRow(window, edit) { layout in
                    guard try layout.expanded(group, members: siblings.count) else {
                        throw ControlError(code: "changed", message: "The expected folder could not be expanded.")
                    }
                    return layout.folders[group].midY + offset
                }
            } else {
                point = try await revealSidebarRow(window, edit) { layout in
                    guard let header = layout.feedsHeader else {
                        throw ControlError(code: "changed", message: "The top-level Feeds section is unavailable.")
                    }
                    return header.midY + offset
                }
            }
        }
        guard let down = CGEvent(mouseEventSource: nil, mouseType: .rightMouseDown, mouseCursorPosition: point, mouseButton: .right),
              let up = CGEvent(mouseEventSource: nil, mouseType: .rightMouseUp, mouseCursorPosition: point, mouseButton: .right) else {
            throw ControlError(code: "action_unavailable", message: "The sidebar context menu could not be requested.")
        }
        for event in [down, up] { event.setIntegerValueField(.mouseEventClickState, value: 1) }
        try deliverToSidebar([down, up], at: point, window: window)
        for wait in [120, 220, 400, 600] {
            try await Task.sleep(for: .milliseconds(wait))
            try requireActive()
            if let menu = contextMenu(in: window) {
                try await applySidebarEdit(edit, in: window, menu: menu)
                return
            }
        }
        throw ControlError(code: "changed", message: "Reeder did not open a sidebar menu. No edit was attempted.")
    }
}
