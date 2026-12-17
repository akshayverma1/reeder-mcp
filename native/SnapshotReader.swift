import AppKit
import Darwin

struct ReaderError: LocalizedError {
    let errorDescription: String?
    init(_ text: String) { errorDescription = text }
}

func errnoError(_ operation: String) -> ReaderError {
    let code = errno
    return ReaderError("\(operation): \(String(cString: strerror(code))) (errno \(code))")
}

let folderSuffix = "/Library/Containers/com.reederapp.5.macOS/Data/Library/Application Support"

func validateFolder(_ folder: URL) throws {
    guard folder.resolvingSymlinksInPath().path.hasSuffix(folderSuffix) else {
        throw ReaderError("Select Reeder Classic’s Application Support folder.")
    }
}

func bookmarkLocation() throws -> URL {
    let directory = try FileManager.default.url(
        for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
    return directory.appendingPathComponent("reeder-folder-read-only.bookmark")
}

func withSnapshot<T>(folder: URL, file: String, use: (URL) throws -> T) throws -> T {
    let directoryFD = open(folder.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
    guard directoryFD >= 0 else { throw errnoError("Open snapshot source folder read-only") }
    defer { close(directoryFD) }
    let fileFD = openat(directoryFD, file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
    guard fileFD >= 0 else { throw errnoError("Open Realm file read-only") }
    defer { close(fileFD) }
    var info = stat()
    guard fstat(fileFD, &info) == 0 else { throw errnoError("Read Realm file metadata") }
    guard info.st_mode & S_IFMT == S_IFREG else { throw ReaderError("Realm path is not a regular file.") }

    let temporary = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(
        at: temporary, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    defer {
        do { try FileManager.default.removeItem(at: temporary) }
        catch { FileHandle.standardError.write(Data("Could not remove private snapshot: \(error.localizedDescription)\n".utf8)) }
    }
    let clone = temporary.appendingPathComponent("snapshot.realm")
    guard fclonefileat(fileFD, AT_FDCWD, clone.path, UInt32(CLONE_NOFOLLOW)) == 0 else {
        throw errnoError("Clone Realm on APFS")
    }
    return try use(clone)
}

func readSnapshot(_ url: URL) throws -> Data {
    // Check the active v9 header slot before calling the legacy reader.
    let file = try FileHandle(forReadingFrom: url)
    defer { try? file.close() }
    let header = try file.read(upToCount: 24) ?? Data()
    guard header.count == 24, header[16..<20].elementsEqual("T-DB".utf8),
          header[20 + Int(header[23] & 1)] == 9 else {
        throw ReaderError("Unsupported Realm database header. Reeder Realm format v9 is required.")
    }
    var error: NSString?
    guard let result = ReederReadSnapshot(url.path, &error) else {
        throw ReaderError(error.map { $0 as String } ?? "Could not decode the Realm snapshot.")
    }
    return result
}

func captureSavedFolder() throws -> Data {
    let location = try bookmarkLocation()
    let bookmark: Data
    do { bookmark = try Data(contentsOf: location) }
    catch { throw ReaderError("Reeder folder grant unavailable. Open Reeder Snapshot Reader.app and select the Application Support folder.") }
    var stale = false
    let folder = try URL(resolvingBookmarkData: bookmark, options: [.withSecurityScope, .withoutUI, .withoutMounting],
                         relativeTo: nil, bookmarkDataIsStale: &stale)
    try validateFolder(folder)
    guard !stale, folder.startAccessingSecurityScopedResource() else {
        throw ReaderError("Reeder folder grant is stale or revoked. Open Reeder Snapshot Reader.app to renew it.")
    }
    defer { folder.stopAccessingSecurityScopedResource() }
    return try withSnapshot(folder: folder, file: "default.realm", use: readSnapshot)
}

@MainActor
func setup() throws {
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    app.activate()
    let panel = NSOpenPanel()
    panel.message = "Select Reeder Classic’s Application Support folder. The reader opens only default.realm, read-only."
    panel.prompt = "Save Read-Only Grant"
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.showsHiddenFiles = true
    guard panel.runModal() == .OK, let folder = panel.url else { return }
    try validateFolder(folder)
    let scoped = folder.startAccessingSecurityScopedResource()
    defer { if scoped { folder.stopAccessingSecurityScopedResource() } }
    _ = try withSnapshot(folder: folder, file: "default.realm", use: readSnapshot)
    let bookmark = try folder.bookmarkData(
        options: [.withSecurityScope, .securityScopeAllowOnlyReadAccess],
        includingResourceValuesForKeys: nil, relativeTo: nil)
    try bookmark.write(to: bookmarkLocation(), options: .atomic)
    let alert = NSAlert()
    alert.messageText = "Reeder folder grant saved"
    alert.informativeText = "Future reads can run in the background without opening a picker."
    alert.runModal()
}

do {
    let args = Array(CommandLine.arguments.dropFirst())
    if args == ["--capture"] {
        try FileHandle.standardOutput.write(contentsOf: captureSavedFolder())
    } else if args.count == 2, args[0] == "--snapshot" {
        let url = URL(fileURLWithPath: args[1])
        try FileHandle.standardOutput.write(contentsOf:
            withSnapshot(folder: url.deletingLastPathComponent(), file: url.lastPathComponent, use: readSnapshot))
    } else if args.isEmpty {
        try MainActor.assumeIsolated { try setup() }
    } else {
        throw ReaderError("Usage: ReederSnapshotReader [--capture | --snapshot PATH]")
    }
} catch {
    if CommandLine.arguments.count == 1 {
        MainActor.assumeIsolated {
            let alert = NSAlert(error: error)
            alert.runModal()
        }
    }
    FileHandle.standardError.write(Data("Reeder Snapshot Reader: \(error.localizedDescription)\n".utf8))
    exit(1)
}
