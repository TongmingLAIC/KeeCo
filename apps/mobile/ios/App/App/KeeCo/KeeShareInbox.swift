import Foundation

/// One protected handoff in the App Group. Only the host can bind an account; the extension
/// captures that binding before opening the first provider and checks it again at commit.
final class KeeShareInbox {
  typealias Failure = KeeIncomingFiles.Failure
  struct Stopped: Error {}
  static let shared: KeeShareInbox? = {
    let bundle = Bundle.main
    guard let id = bundle.bundleIdentifier else { return nil }
    let isolated = id == "ac.cn.tlaic.keeco.native-tests" || id == "ac.cn.tlaic.keeco.native-tests.share"
    #if KEECO_NATIVE_TEST_HOST || KEECO_ISOLATED_ACCEPTANCE
    guard isolated else { return nil }
    #endif
    if bundle.bundleURL.pathExtension != "appex" {
      guard let plugins = bundle.builtInPlugInsURL,
        let share = Bundle(url: plugins.appendingPathComponent("KeeCoShare.appex")),
        share.bundleIdentifier == id + ".share" else { return nil }
    }
    let group: String
    if isolated {
      #if targetEnvironment(simulator)
      group = "group.cn.ac.keeco.native-tests"
      #else
      return nil
      #endif
    } else {
      group = "group.cn.ac.keeco"
    }
    guard let directory = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) else { return nil }
    return try? KeeShareInbox(root: directory.appendingPathComponent("share-inbox", isDirectory: true))
  }()

  private struct Item: Codable, Equatable {
    var files: [KeeIncomingFiles.File]
    var text: String?
    var deadline: Int64
  }
  private struct State: Codable, Equatable {
    var owner: String?
    // Older inboxes preserve the first cold share until a session claims it.
    var stopped: Bool?
    var expires: Int64 = 0
    var generation: UInt64 = 0
    var item: Item?
  }

  private static let lifetime: Int64 = 600_000
  let root: URL
  private let clock: () -> Int64
  private var payload: URL { root.appendingPathComponent("payload") }

  init(root: URL, clock: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }) throws {
    self.root = root
    self.clock = clock
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true,
      attributes: [.protectionKey: FileProtectionType.complete])
    var directory = root
    var options = URLResourceValues()
    options.isExcludedFromBackup = true
    try directory.setResourceValues(options)
  }

  private func read(_ url: URL, limit: Int) throws -> Data {
    var data = Data()
    try KeeIncomingFiles.read(url, limit: limit, into: &data)
    return data
  }

  // A legacy inbox has no identity. Import it exactly once, preserving the original file's age.
  private func legacy(_ url: URL, now: Int64) throws -> Item {
    let input = try read(url, limit: 65536)
    guard let info = try JSONSerialization.jsonObject(with: input) as? [String: String],
      let date = try url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate else { throw Failure.invalid }
    let deadline = Int64(date.timeIntervalSince1970 * 1000) + Self.lifetime
    guard deadline > now, deadline <= now + Self.lifetime else { throw Failure.expired }
    if let text = info["text"], info.count == 1, (1...KeeIncomingFiles.maxText).contains(text.utf16.count) {
      return Item(files: [], text: text, deadline: deadline)
    }
    guard info["text"] == nil, let name = info["name"], let type = info["mediaType"],
      let count = try payload.resourceValues(forKeys: [.fileSizeKey]).fileSize, (1...KeeIncomingFiles.maxBytes).contains(count) else {
      throw Failure.invalid
    }
    return Item(files: [.init(count, mediaType: type, name: name)], deadline: deadline)
  }

  // The extension and app coordinate on a stable directory. Commit metadata last so a crash
  // during a copy cannot publish half a batch or reassign an old payload to a new owner.
  private func access<T>(_ body: (inout State, Int64) throws -> T) throws -> T {
    var problem: NSError?
    var result: Result<T, Error>?
    NSFileCoordinator().coordinate(writingItemAt: root, options: [], error: &problem) { directory in
      result = Result {
        guard directory.standardizedFileURL == root.standardizedFileURL else { throw Failure.invalid }
        let store = root.appendingPathComponent("state.json")
        let old = root.appendingPathComponent("item.json")
        let files = FileManager.default
        let now = clock()
        let stored = files.fileExists(atPath: store.path)
        var state = stored ? try JSONDecoder().decode(State.self, from: read(store, limit: 131072)) : State()
        let original = state
        let migrating = files.fileExists(atPath: old.path)
        if !stored && migrating { state.item = try? legacy(old, now: now) }
        if let item = state.item, item.deadline <= now || item.deadline > now + Self.lifetime { state.item = nil }
        if state.owner != nil && state.expires <= now {
          state.item = nil
          state.owner = nil
          state.expires = 0
          state.generation &+= 1
        }
        let answer = Result { try body(&state, now) }
        if original != state || migrating {
          try JSONEncoder().encode(state).write(to: store, options: [.atomic, .completeFileProtection])
        }
        if migrating { try? files.removeItem(at: old) }
        if state.item?.files.isEmpty != false, files.fileExists(atPath: payload.path) { try files.removeItem(at: payload) }
        return try answer.get()
      }
    }
    guard let result, problem == nil else { throw Failure.invalid }
    return try result.get()
  }

  func session(_ owner: String?, until: Int64, stopped: Bool = false) throws {
    try access { state, now in
      if stopped {
        state.generation &+= 1
        state.item = nil
        state.owner = nil
        state.expires = 0
        state.stopped = true
        return
      }
      let next = until > now ? owner : nil
      if next != nil { state.stopped = nil }
      if state.owner != next {
        if state.owner != nil { state.item = nil }
        state.generation &+= 1
      }
      state.owner = next
      state.expires = next == nil ? 0 : until
      if next != nil, let item = state.item { state.item?.deadline = min(item.deadline, until) }
    }
  }

  func begin() throws -> UInt64 {
    try access { state, _ in
      guard state.stopped != true else { throw Stopped() }
      guard state.item == nil else { throw Failure.occupied }
      return state.generation
    }
  }

  func put(_ batch: KeeIncomingFiles, generation: UInt64) throws {
    try batch.validate()
    try access { state, now in
      guard state.generation == generation else { throw Failure.expired }
      guard state.stopped != true else { throw Stopped() }
      guard state.item == nil else { throw Failure.occupied }
      let deadline = min(now + Self.lifetime, state.owner == nil ? Int64.max : state.expires)
      if !batch.bytes.isEmpty {
        try batch.bytes.write(to: payload, options: [.atomic, .completeFileProtection])
      }
      state.item = Item(files: batch.files, text: batch.text, deadline: deadline)
    }
  }

  func pending(owner: String? = nil) -> Bool {
    (try? access { state, _ in state.item != nil && state.owner != nil && (owner == nil || owner == state.owner) }) == true
  }

  func take(owner: String) throws -> KeeIncomingFiles {
    try access { state, _ in
      guard state.owner == owner, let item = state.item else { throw Failure.expired }
      state.item = nil
      var batch = KeeIncomingFiles(files: item.files, text: item.text)
      if !item.files.isEmpty { batch.bytes = try read(payload, limit: KeeIncomingFiles.maxBytes) }
      try batch.validate()
      guard clock() < item.deadline else { throw Failure.expired }
      return batch
    }
  }
}
