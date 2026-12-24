import Foundation
import UniformTypeIdentifiers

/// Metadata and bytes always use the same order. Only a complete batch can be handed to the host.
struct KeeIncomingFiles {
  static let maxFiles = 8
  static let maxBytes = 16 * 1024 * 1024
  static let maxText = 8000
  enum Failure: Error { case invalid, limit, occupied, expired }

  struct File: Codable, Equatable {
    let sizeBytes: Int
    let mediaType: String
    let name: String
    var metadata: [String: Any] { ["sizeBytes": sizeBytes, "mediaType": mediaType, "name": name] }

    init(_ count: Int, mediaType: String?, name: String?) {
      sizeBytes = count
      let type = mediaType ?? ""
      self.mediaType = type.utf8.count <= 128 && type.range(of: #"\A[a-zA-Z0-9.+-]+/[a-zA-Z0-9.+-]+\z"#, options: .regularExpression) != nil
        ? type : "application/octet-stream"
      let candidate = name ?? ""
      self.name = (1...255).contains(candidate.utf16.count) && candidate != "." && candidate != ".."
        && !candidate.contains("/") && !candidate.contains("\\") && candidate.rangeOfCharacter(from: .controlCharacters) == nil
        ? candidate : "file"
    }
  }
  var files = [File]()
  var bytes = Data()
  var text: String?

  var result: [String: Any] {
    var result: [String: Any] = ["status": "completed"]
    if let text { result["data"] = ["text": text] }
    if files.count == 1 && text == nil { result.merge(files[0].metadata) { $1 } }
    else if !files.isEmpty { result["files"] = files.map(\.metadata) }
    return result
  }

  func validate() throws {
    guard (!files.isEmpty || text != nil), files.count <= Self.maxFiles,
      text.map({ (1...Self.maxText).contains($0.utf16.count) }) ?? true,
      files.allSatisfy({ (1...Self.maxBytes).contains($0.sizeBytes) &&
        $0 == File($0.sizeBytes, mediaType: $0.mediaType, name: $0.name) }),
      bytes.count <= Self.maxBytes, bytes.count == files.reduce(0, { $0 + $1.sizeBytes }) else { throw Failure.invalid }
  }

  mutating func append(text value: String) throws {
    guard !value.isEmpty else { throw Failure.invalid }
    guard value.utf16.count <= Self.maxText else { throw Failure.limit }
    let combined = text.map { $0 + "\n" + value } ?? value
    guard combined.utf16.count <= Self.maxText else { throw Failure.limit }
    text = combined
  }

  static func read(_ url: URL, limit: Int, into bytes: inout Data) throws {
    guard url.isFileURL else { throw Failure.invalid }
    let descriptor = open(url.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard descriptor >= 0 else { throw Failure.invalid }
    let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    defer { try? handle.close() }
    var info = stat()
    guard fstat(descriptor, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG, info.st_size > 0 else { throw Failure.invalid }
    guard info.st_size <= limit - bytes.count else { throw Failure.limit }
    let end = bytes.count + Int(info.st_size)
    while bytes.count < end {
      try Task.checkCancellation()
      guard let chunk = try handle.read(upToCount: min(65536, end - bytes.count)), !chunk.isEmpty else { throw Failure.invalid }
      bytes.append(chunk)
    }
    if let extra = try handle.read(upToCount: 1), !extra.isEmpty { throw Failure.invalid }
  }

  mutating func append(file url: URL, mediaType: String? = nil, name: String? = nil) throws {
    guard files.count < Self.maxFiles else { throw Failure.limit }
    let scoped = url.startAccessingSecurityScopedResource()
    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
    let before = bytes.count
    try Self.read(url, limit: Self.maxBytes, into: &bytes)
    let type = mediaType ?? UTType(filenameExtension: url.pathExtension)?.preferredMIMEType
    files.append(File(bytes.count - before, mediaType: type, name: name ?? url.lastPathComponent))
  }
}

/// A provider may offer several representations of one attachment. Consume one per provider,
/// sequentially, while each callback's temporary URL is still readable.
final class KeeIncomingReader: @unchecked Sendable {
  typealias Failure = KeeIncomingFiles.Failure
  private var batch = KeeIncomingFiles()
  private let lock = NSLock()
  private var progress: Progress?
  private var cancelled = false

  // Each task owns one reader. A provider finishes mutating its batch before resuming
  // the task; cancellation touches only the lock-protected Progress.
  private init() {}
  static func share(_ items: [NSExtensionItem]) async throws -> KeeIncomingFiles {
    try await KeeIncomingReader().read(items)
  }
  static func media(_ providers: [NSItemProvider]) async throws -> KeeIncomingFiles {
    try await KeeIncomingReader().read(providers)
  }

  private func cancel() {
    lock.lock()
    cancelled = true
    let current = progress
    lock.unlock()
    current?.cancel()
  }

  private func load(_ run: (@escaping (Result<Void, Error>) -> Void) -> Progress?) async throws {
    try Task.checkCancellation()
    try await withTaskCancellationHandler(operation: {
      try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
        let current = run { continuation.resume(with: $0) }
        lock.lock()
        progress = current
        let stopped = cancelled
        lock.unlock()
        if stopped { current?.cancel() }
      }
    }, onCancel: { self.cancel() })
    try Task.checkCancellation()
  }

  private func read(_ items: [NSExtensionItem]) async throws -> KeeIncomingFiles {
    guard (1...9).contains(items.count), items.reduce(0, { $0 + ($1.attachments?.count ?? 0) }) <= 9 else { throw Failure.limit }
    for item in items {
      let caption = item.attributedContentText?.string
      if let caption, !caption.isEmpty { try batch.append(text: caption) }
      else if item.attachments?.isEmpty != false { throw Failure.invalid }
      for provider in item.attachments ?? [] { try await append(provider, caption: caption) }
    }
    try batch.validate()
    return batch
  }

  private func read(_ providers: [NSItemProvider]) async throws -> KeeIncomingFiles {
    guard (1...KeeIncomingFiles.maxFiles).contains(providers.count) else { throw Failure.limit }
    for (index, provider) in providers.enumerated() {
      try await append(provider, mediaName: providers.count == 1 ? "media" : "media-\(index + 1)")
    }
    try batch.validate()
    return batch
  }

  private func append(_ provider: NSItemProvider, caption: String? = nil, mediaName: String? = nil) async throws {
    let types = provider.registeredTypeIdentifiers.compactMap { UTType($0) }
    let media = types.first { $0.conforms(to: .image) || $0.conforms(to: .movie) }
    let file = provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier)
    let content = types.first { $0.conforms(to: .data) && !$0.conforms(to: .url) }
    if mediaName == nil, media == nil {
      if (file && content == nil) || (!file && provider.hasItemConformingToTypeIdentifier(UTType.url.identifier)) {
        try await load { done in
          provider.loadObject(ofClass: URL.self) { url, error in
            done(Result {
              guard let url, error == nil else { throw Failure.invalid }
              if url.isFileURL {
                // A bare URL supplied by another app is not permission to read this
                // extension's own files or the group's private stores.
                guard file, url.startAccessingSecurityScopedResource() else { throw Failure.invalid }
                defer { url.stopAccessingSecurityScopedResource() }
                try self.batch.append(file: url)
              } else if file { throw Failure.invalid }
              else if url.absoluteString != caption { try self.batch.append(text: url.absoluteString) }
            })
          }
        }
        return
      }
      let namedFile = provider.suggestedName.map { !($0 as NSString).pathExtension.isEmpty } ?? false
      if !file, !namedFile, let type = types.first(where: { $0.conforms(to: .plainText) }) {
        // UIKit can supply an NSString object directly. Asking for loadObject(String.self)
        // forces a binary conversion that fails for these cross-process providers.
        try await load { done in
          provider.loadItem(forTypeIdentifier: type.identifier, options: nil) { item, error in
            done(Result {
              let value: String?
              if let data = item as? Data {
                guard data.count <= KeeIncomingFiles.maxText * 4 else { throw Failure.limit }
                value = String(data: data, encoding: type == .utf16PlainText ? .utf16 : .utf8)
              } else {
                value = (item as? String) ?? (item as? NSAttributedString)?.string
              }
              guard let value, error == nil, !value.isEmpty else { throw Failure.invalid }
              if value != caption { try self.batch.append(text: value) }
            })
          }
          return nil
        }
        return
      }
    }
    guard let type = media ?? (mediaName == nil ? content : nil) else { throw Failure.invalid }
    guard batch.files.count < KeeIncomingFiles.maxFiles else { throw Failure.limit }
    let name = mediaName.map { $0 + "." + (type.preferredFilenameExtension ?? "bin") } ?? provider.suggestedName
    try await load { done in
      provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, error in
        done(Result {
          guard let url, error == nil else { throw Failure.invalid }
          try self.batch.append(file: url, mediaType: type.preferredMIMEType, name: name)
        })
      }
    }
  }
}
