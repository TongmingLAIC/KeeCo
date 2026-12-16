import Foundation

/// The one item another app handed to KeeCo through the share sheet. It waits in the app group's
/// container, which only KeeCo and its share extension can open, until the person's own page takes it.
enum KeeShareInbox {
  enum Item { case text(String), file(Data, mediaType: String, name: String) }
  static let limit = 16 * 1024 * 1024
  private static var directory: URL? {
    FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: "group.ac.cn.tlaic.keeco")?.appendingPathComponent("share-inbox", isDirectory: true)
  }
  static var pending: Bool { directory.map { FileManager.default.fileExists(atPath: $0.appendingPathComponent("item.json").path) } ?? false }

  static func put(text: String) throws { try store(["text": text], nil) }
  /// Copies the file, refusing an empty one or one over the limit.
  static func put(file: URL, mediaType: String, name: String) throws {
    let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
    guard size > 0, size <= limit else { throw CocoaError(.fileReadTooLarge) }
    try store(["mediaType": mediaType, "name": name], file)
  }
  /// Replaces whatever was waiting.
  private static func store(_ item: [String: Any], _ payload: URL?) throws {
    guard let directory else { throw CocoaError(.fileNoSuchFile) }
    let files = FileManager.default
    let staged = directory.deletingLastPathComponent().appendingPathComponent("share-inbox-" + UUID().uuidString, isDirectory: true)
    try files.createDirectory(at: staged, withIntermediateDirectories: true)
    do {
      if let payload { try files.copyItem(at: payload, to: staged.appendingPathComponent("payload")) }
      try JSONSerialization.data(withJSONObject: item).write(to: staged.appendingPathComponent("item.json"))
      try? files.removeItem(at: directory)
      try files.moveItem(at: staged, to: directory)
    } catch {
      try? files.removeItem(at: staged)
      throw error
    }
  }

  /// Returns the waiting item and removes it.
  static func take() -> Item? {
    guard let directory, let data = try? Data(contentsOf: directory.appendingPathComponent("item.json")),
      let item = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
    defer { try? FileManager.default.removeItem(at: directory) }
    if let text = item["text"] as? String { return .text(text) }
    guard let bytes = try? Data(contentsOf: directory.appendingPathComponent("payload")), !bytes.isEmpty, bytes.count <= limit else { return nil }
    return .file(bytes, mediaType: item["mediaType"] as? String ?? "", name: item["name"] as? String ?? "")
  }
}
