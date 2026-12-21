import FileProvider
import Foundation

/// Only this directory is shared with the provider. The extension never opens KeeCo's
/// application-support directory, database, original attachments or folder bookmarks.
struct KeePublishedCopies {
  enum Failure: String, Error {
    case expired = "provider_session_expired"
    case unavailable = "provider_unavailable"
    case limit = "provider_limit"
  }
  struct Item: Codable, Equatable {
    let ref: String
    let name: String
    let sizeBytes: Int
    let created: Int64
    let deadline: Int64

    var payload: [String: Any] { ["ref": ref, "name": name, "sizeBytes": sizeBytes] }
  }
  private struct State: Codable {
    var owner: String?
    var expires: Int64 = 0
    var items = [Item]()
  }
  static let lifetime: Int64 = 600_000
  static let domain = "keeco-published"
  static let limit = 16 * 1024 * 1024
  private let root: URL
  let documents: URL
  private let clock: () -> Int64

  static func group(_ group: String) -> Self? {
    guard let folder = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) else { return nil }
    let storage = NSFileProviderManager.default.documentStorageURL
    return try? Self(root: folder.appendingPathComponent("published-copies", isDirectory: true),
      documents: storage.appendingPathComponent(domain, isDirectory: true))
  }

  init(root: URL, documents: URL, clock: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }) throws {
    self.root = root
    self.documents = documents
    self.clock = clock
    var settings = URLResourceValues()
    settings.isExcludedFromBackup = true
    for var directory in [root, documents] {
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      try Self.checkDirectory(directory)
      try directory.setResourceValues(settings)
    }
  }

  private static func checkDirectory(_ url: URL) throws {
    let values = try url.resourceValues(forKeys: [.isSymbolicLinkKey, .isDirectoryKey])
    guard values.isDirectory == true, values.isSymbolicLink != true else { throw Failure.unavailable }
  }

  static func validRef(_ ref: String) -> Bool {
    ref.range(of: #"\A[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z"#, options: .regularExpression) != nil
  }

  static func validName(_ name: String) -> Bool {
    !name.hasPrefix(".") && (1...255).contains(name.utf8.count) && !name.contains(":")
      && !name.contains("/") && !name.contains("\\") && name.rangeOfCharacter(from: .controlCharacters) == nil
  }

  private func copyURL(_ ref: String) -> URL { root.appendingPathComponent(ref + ".copy") }

  func url(for item: Item) -> URL {
    documents.appendingPathComponent(item.ref, isDirectory: true).appendingPathComponent(item.name)
  }

  // Both processes coordinate on the same folder. A revoked or expired copy is no longer
  // addressable even if the system defers physical file cleanup.
  private func access<T>(_ body: (inout State, Int64) throws -> T) throws -> T {
    var problem: NSError?
    var result: Result<T, Error>?
    NSFileCoordinator().coordinate(writingItemAt: root, options: [], error: &problem) { directory in
      result = Result {
        guard root.standardizedFileURL == directory.standardizedFileURL else { throw Failure.unavailable }
        let file = root.appendingPathComponent("state.json")
        var state = FileManager.default.fileExists(atPath: file.path)
          ? try JSONDecoder().decode(State.self, from: Data(contentsOf: file)) : State()
        let now = clock()
        let original = state
        if state.owner == nil || state.expires <= now { state = State() }
        state.items.removeAll {
          !Self.validRef($0.ref) || !Self.validName($0.name) || !(1...Self.limit).contains($0.sizeBytes)
            || $0.created > now || $0.deadline <= now || $0.deadline > $0.created + Self.lifetime
        }
        let value = Result { try body(&state, now) }
        if original.owner != state.owner || original.expires != state.expires || original.items != state.items {
          try JSONEncoder().encode(state).write(to: file, options: [.atomic, .completeFileProtection])
        }
        let retained = Set(state.items.map { $0.ref })
        for item in original.items where Self.validRef(item.ref) && !retained.contains(item.ref) {
          try? FileManager.default.removeItem(at: copyURL(item.ref))
          if (try? Self.checkDirectory(documents)) != nil {
            try? FileManager.default.removeItem(at: documents.appendingPathComponent(item.ref, isDirectory: true))
          }
        }
        return try value.get()
      }
    }
    guard let result, problem == nil else { throw Failure.unavailable }
    return try result.get()
  }

  func session(_ owner: String?, until: Int64) throws {
    try access { state, now in
      guard let owner, !owner.isEmpty, until > now else { state = State(); return }
      if state.owner != owner { state = State() }
      state.owner = owner
      state.expires = until
    }
  }

  func items(owner: String? = nil) throws -> [Item] {
    try access { state, _ in
      if let owner, owner != state.owner { throw Failure.expired }
      return state.items
    }
  }

  func publish(_ data: Data, name: String, ref: String, owner: String) throws -> Item {
    guard Self.validRef(ref), Self.validName(name), (1...Self.limit).contains(data.count) else { throw Failure.unavailable }
    return try access { state, now in
      guard state.owner == owner else { throw Failure.expired }
      guard state.items.count < 100, state.items.reduce(data.count, { $0 + $1.sizeBytes }) <= 64 * 1024 * 1024,
        !state.items.contains(where: { $0.ref == ref || $0.name.caseInsensitiveCompare(name) == .orderedSame }) else { throw Failure.limit }
      let item = Item(ref: ref, name: name, sizeBytes: data.count, created: now, deadline: min(state.expires, now + Self.lifetime))
      try data.write(to: copyURL(ref), options: [.withoutOverwriting, .completeFileProtection])
      state.items.append(item)
      return item
    }
  }

  func remove(_ item: Item, owner: String) throws {
    try access { state, _ in
      guard state.owner == owner else { throw Failure.expired }
      guard let index = state.items.firstIndex(of: item) else { throw Failure.unavailable }
      state.items.remove(at: index)
    }
  }

  // The source stays outside File Provider Storage. Both placeholders and byte copies
  // use the same lock as revocation, with another deadline check before handing off.
  func deliver(_ item: Item, _ operation: (URL) throws -> Void) throws {
    try access { state, _ in
      guard state.items.contains(item) else { throw Failure.expired }
      let target = url(for: item)
      let folder = target.deletingLastPathComponent()
      try Self.checkDirectory(documents)
      try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
      try Self.checkDirectory(folder)
      try operation(target)
      let now = clock()
      guard now >= item.created, now < item.deadline, now < state.expires else {
        try? FileManager.default.removeItem(at: folder)
        throw Failure.expired
      }
    }
  }

  func provide(_ item: Item) throws {
    try deliver(item) { target in
      let source = copyURL(item.ref)
      let info = try source.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey])
      guard info.isRegularFile == true, info.isSymbolicLink != true, info.fileSize == item.sizeBytes else { throw Failure.unavailable }
      let temp = root.appendingPathComponent(UUID().uuidString)
      defer { try? FileManager.default.removeItem(at: temp) }
      try FileManager.default.copyItem(at: source, to: temp)
      try FileManager.default.setAttributes([.posixPermissions: 0o400], ofItemAtPath: temp.path)
      guard rename(temp.path, target.path) == 0 else { throw Failure.unavailable }
    }
  }
}
