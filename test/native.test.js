import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

test("the native reader distinguishes observed read flags from unread and unknown values", () => {
  execFileSync("c++", ["-std=c++14", "-x", "c++", "-fsyntax-only", "-"], {
    cwd: root,
    input: `
      #include "native/ReadState.h"
      using namespace reeder;
      static_assert(readState(1) == ReadState::unread, "unread");
      static_assert(readState(0) == ReadState::read, "read");
      static_assert(readState(3) == ReadState::read, "read");
      static_assert(readState(7) == ReadState::read, "restored read");
      static_assert(readState(9) == ReadState::read, "newly subscribed read");
      static_assert(readState(19) == ReadState::read, "confirmed by action and feed count");
      static_assert(readState(32) == ReadState::read, "read");
      static_assert(readState(-1) == ReadState::unknown, "unknown");
      static_assert(readState(33) == ReadState::unknown, "unknown");
      static_assert(readState(33, 9, 9) == ReadState::read, "all unread slots already accounted for");
      static_assert(readState(33, 10, 9) == ReadState::unknown, "unresolved unread count");
      static_assert(readState(33, 8, 9) == ReadState::unknown, "inconsistent feed");
      static_assert(readState(33, 0, -1) == ReadState::unknown, "mixed accounts");
      static_assert(readState(-1, 0, 0) == ReadState::unknown, "negative sentinel");
    `
  });
});

test("the Swift helper checks picker ordering, dialog geometry and disclosure rows without opening Reeder", {
  skip: process.platform !== "darwin"
}, t => {
  const directory = mkdtempSync(join(tmpdir(), "reeder-mapping-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, "main.swift");
  const binary = join(directory, "test-controls");
  writeFileSync(source, `
    import Foundation
    let sync = ReederAccessibility.accountSyncCommand
    precondition(sync.menu == "Accounts" && sync.title == "Sync All")
    var wakeCount = 0
    let wake = { wakeCount += 1 }
    try await ReederAccessibility.requireEditableDesktop(locked: { false }, requestWake: wake, waits: [0])
    precondition(wakeCount == 0)
    var lockFlags = [true, true, false]
    try await ReederAccessibility.requireEditableDesktop(locked: { lockFlags.removeFirst() }, requestWake: wake, waits: [0, 0])
    precondition(wakeCount == 1 && lockFlags.isEmpty)
    do {
        try await ReederAccessibility.requireEditableDesktop(locked: { true }, requestWake: wake, waits: [0, 0])
        fatalError("A display wake must never authorize an edit while the Mac is locked.")
    } catch let failure as ControlError {
        precondition(failure.code == "locked" && wakeCount == 2)
    }
    let tags = TagEdit(catalog: ["Reading", "Art", "Cloud"], toggle: ["Cloud", "Art"], assign: "Notes")
    let indices = try tags.rows()
    precondition(indices == [1, 0] && tags.layout.count == 5)
    precondition(tags.layout[0].minY == 99 && tags.layout[2].minY == 181)
    precondition((try? PickerOrder.ordered(["Feed 10", "Feed 2"])) == nil)
    precondition((try? PickerOrder.ordered(["Name", "name"])) == nil)
    precondition((try? TagEdit(catalog: [], toggle: ["Missing"], assign: nil).rows()) == nil)
    precondition((try? TagEdit(catalog: ["Old"], toggle: ["Old"], assign: "Old").rows()) == nil)
    let choice = SubscriptionFolder(name: "Test", count: 10)
    try choice.validate()
    precondition(choice.layout.count == 13 && choice.layout[10].minY == 585)
    let frame = CGRect(x: 100, y: 70, width: 1100, height: 750)
    func header(_ y: Int) -> CGRect { CGRect(x: 99, y: y - 17, width: 594, height: 34) }
    func disclosure(_ y: Int) -> CGRect { CGRect(x: 119, y: y - 11, width: 22, height: 22) }
    let controls = [header(160), disclosure(192), disclosure(224), disclosure(240), disclosure(320), header(372)]
    func view(_ buttons: [CGRect]) -> SidebarViewport {
        SidebarViewport(frame: frame, buttons: buttons)
    }
    let compact = [CGRect(x: 175, y: 78, width: 36, height: 36),
      CGRect(x: 323, y: 78, width: 50, height: 36), CGRect(x: 371, y: 78, width: 50, height: 36)]
    precondition(view(compact).page == .articleList)
    precondition(view([compact[0]]).page == .unknown)
    precondition(view(controls + compact).page == .unknown)
    precondition(view(controls).page == .subscriptions)
    precondition((try? SidebarLayout(view(compact), folderCount: 0)) == nil)
    precondition((try? SidebarLayout(view([]), folderCount: 0)) == nil)
    let grid = try SidebarLayout(view(controls), folderCount: 3)
    let closed = try grid.expanded(0, members: 1)
    let open = try grid.expanded(1, members: 2)
    let last = try grid.expanded(2, members: 3)
    precondition(!closed && open && !last)
    precondition(grid.folders[2].midY == 320 && grid.feedsHeader?.midY == 372)
    precondition((try? grid.expanded(1, members: 3)) == nil)
    precondition((try? SidebarLayout(view(controls), folderCount: 4)) == nil)
    precondition((try? SidebarLayout(view(controls + [disclosure(256)]), folderCount: 3)) == nil)
    let clipped = [header(310)] + (1...8).map { disclosure(310 + 32 * $0) }
    precondition((try? SidebarLayout(view(clipped), folderCount: 9)) == nil)
    let visible = [header(78), header(226)] + (1...8).map { disclosure(226 + 32 * $0) } +
      [disclosure(610), header(662)]
    let scrolled = try SidebarLayout(view(visible), folderCount: 9)
    precondition(scrolled.folders.count == 9 && scrolled.feedsHeader?.midY == 662)
    let edit = SidebarEdit(action: .renameFolder, title: "Books", site: nil, catalog: ["Books"],
      memberCount: 2, parent: nil, siblings: [], toggle: [], assign: "Reading")
    try edit.validate()
    precondition(edit.layout.map { Int($0.minY) } == [227, 309, 358, 0, 0])
  `);
  const directoryName = join(root, "native", "control");
  const files = readdirSync(directoryName).filter(f => f.endsWith(".swift") && f !== "main.swift");
  execFileSync("xcrun", ["swiftc", "-module-cache-path", join(root, "build", "module-cache"),
    ...files.map(f => join(directoryName, f)), source, "-o", binary], { stdio: "inherit", timeout: 120_000 });
  execFileSync(binary, [], { timeout: 10_000 });
});
