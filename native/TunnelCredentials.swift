import Foundation
import Security

enum CredentialError: LocalizedError {
    case keychain(OSStatus)
    case invalidInput

    var errorDescription: String? {
        switch self {
        case .keychain(let status):
            SecCopyErrorMessageString(status, nil) as String? ?? "Keychain error \(status)"
        case .invalidInput:
            "Expected a valid OpenAI runtime API key on standard input."
        }
    }
}

func query(service: String) -> [String: Any] {
    [kSecClass as String: kSecClassGenericPassword,
     kSecAttrService as String: service,
     kSecAttrAccount as String: "reeder-mcp"]
}

func read(service: String) throws -> Data? {
    var attributes = query(service: service)
    attributes[kSecMatchLimit as String] = kSecMatchLimitOne
    attributes[kSecReturnData as String] = true
    var result: CFTypeRef?
    let status = SecItemCopyMatching(attributes as CFDictionary, &result)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let data = result as? Data else { throw CredentialError.keychain(status) }
    return data
}

func add(_ data: Data, service: String) throws -> OSStatus {
    var attributes = query(service: service)
    attributes[kSecValueData as String] = data
    let status = SecItemAdd(attributes as CFDictionary, nil)
    guard status == errSecSuccess || status == errSecDuplicateItem else {
        throw CredentialError.keychain(status)
    }
    return status
}

func localToken() throws -> Data {
    let service = "ReederMCP.LocalBearer"
    if let data = try read(service: service) { return data }
    var bytes = [UInt8](repeating: 0, count: 32)
    let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
    guard status == errSecSuccess else { throw CredentialError.keychain(status) }
    let token = Data(bytes.map { String(format: "%02x", $0) }.joined().utf8)
    if try add(token, service: service) == errSecSuccess { return token }
    guard let saved = try read(service: service) else { throw CredentialError.keychain(errSecItemNotFound) }
    return saved
}

let runtimeService = "ReederMCP.OpenAI.Runtime"
do {
    switch Array(CommandLine.arguments.dropFirst()) {
    case ["local"]:
        try FileHandle.standardOutput.write(contentsOf: localToken())
    case ["runtime"]:
        guard let data = try read(service: runtimeService) else {
            throw CredentialError.keychain(errSecItemNotFound)
        }
        try FileHandle.standardOutput.write(contentsOf: data)
    case ["save-runtime"]:
        let input = FileHandle.standardInput.readDataToEndOfFile()
        guard let key = String(data: input, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
              key.hasPrefix("sk-"), key.utf8.count >= 20, key.utf8.count < 512,
              key.utf8.allSatisfy({ $0 > 32 && $0 < 127 }) else { throw CredentialError.invalidInput }
        let data = Data(key.utf8)
        if try add(data, service: runtimeService) == errSecDuplicateItem {
            let changes = [kSecValueData as String: data]
            let status = SecItemUpdate(query(service: runtimeService) as CFDictionary, changes as CFDictionary)
            guard status == errSecSuccess else { throw CredentialError.keychain(status) }
        }
        print("Reeder tunnel runtime key saved to Keychain.")
    default:
        FileHandle.standardError.write(Data("Usage: reeder-credentials local | runtime | save-runtime\n".utf8))
        exit(2)
    }
} catch {
    FileHandle.standardError.write(Data("Reeder credentials: \(error.localizedDescription)\n".utf8))
    exit(1)
}
