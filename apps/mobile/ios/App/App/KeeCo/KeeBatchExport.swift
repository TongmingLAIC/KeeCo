import ActivityKit
import UIKit
import Darwin

/// The folder grant lasts only for this operation. UIKit may copy N items but report
/// fewer URLs in export mode, so a batch needs its own per-copy verification.
struct KeeBatchExport {
  let names: [String]
  let batch: KeeIncomingFiles

  init(_ batch: KeeIncomingFiles, ids: [String]) throws {
    try batch.validate()
    guard !ids.isEmpty, ids.count == batch.files.count else { throw KeeIncomingFiles.Failure.invalid }
    self.batch = batch
    var used = Set<String>()
    names = try zip(batch.files, ids).map { file, id in
      let safe = KeeDeviceData.attachmentName(file.name, id: id, mediaType: file.mediaType)
        .replacingOccurrences(of: ":", with: "-")
      for serial in 1...KeeIncomingFiles.maxFiles {
        let name = Self.filename(safe, serial: serial)
        guard !name.isEmpty, !name.hasPrefix("."), name.utf8.count <= 255,
          !name.contains("/"), !name.contains("\\"), name.rangeOfCharacter(from: .controlCharacters) == nil
        else { throw KeeIncomingFiles.Failure.invalid }
        if used.insert(name.lowercased()).inserted { return name }
      }
      throw KeeIncomingFiles.Failure.invalid
    }
  }

  private static func filename(_ safe: String, serial: Int) -> String {
    let ext = (safe as NSString).pathExtension
    let suffix = ext.isEmpty || ext.utf8.count > 64 ? "" : "." + ext
    let stem = suffix.isEmpty ? safe : (safe as NSString).deletingPathExtension
    let tail = (serial == 1 ? "" : " (\(serial))") + suffix
    var base = stem[...]
    while !base.isEmpty && base.utf8.count + tail.utf8.count > 255 { base.removeLast() }
    return (base.isEmpty || base.hasPrefix(".") ? "附件" : String(base)) + tail
  }

  struct Receipt {
    let total: Int
    var exported = 0
    var uncertain = false
    var result: [String: Any] {
      let counts = ["exported": exported, "total": total]
      if exported == total { return ["status": "completed", "data": counts] }
      if exported > 0 || uncertain { return ["status": "failed", "code": "file_export_incomplete", "data": counts] }
      return ["status": "failed", "code": "file_export_failed"]
    }
  }

  // Releasing an unconfirmed picker cannot create files. Once a write has started,
  // preserve uncertainty even if the host has not polled a partial receipt yet.
  static func releaseResult(_ result: [String: Any], started: Bool) -> String {
    if result["code"] as? String == "file_export_incomplete" { return "file_export_incomplete" }
    let status = result["status"] as? String ?? "pending"
    if status == "pending" { return started ? "file_export_incomplete" : "cancelled" }
    return status
  }

  // Only cancel() is invoked from the cancellation handler. All file coordination
  // itself stays on the single task that owns this one grant.
  private final class Coordination: @unchecked Sendable {
    let coordinator = NSFileCoordinator()
  }

  static var now: Int64 { Int64(Date().timeIntervalSince1970 * 1000) }

  func save(to root: URL, expiresAt: Int64) async -> Receipt {
    guard root.isFileURL, !Task.isCancelled, Self.now < expiresAt, root.startAccessingSecurityScopedResource() else {
      return Receipt(total: names.count)
    }
    defer { root.stopAccessingSecurityScopedResource() }
    let request = Coordination()
    let progress = KeeExportProgress(total: names.count, expiresAt: expiresAt)
    let result = await withTaskCancellationHandler {
      writeCopies(to: root, coordinator: request.coordinator, verified: progress.report) { !Task.isCancelled && Self.now < expiresAt }
    } onCancel: {
      progress.stop()
      request.coordinator.cancel()
    }
    progress.stop()
    return result
  }

  func writeCopies(to root: URL, coordinator: NSFileCoordinator = NSFileCoordinator(),
    verified: (Int) -> Void = { _ in },
    current: () -> Bool = { !Task.isCancelled }) -> Receipt {
    var receipt = Receipt(total: names.count)
    guard names.count >= 2, root.isFileURL, current() else { return receipt }
    let directory = open(root.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
    guard directory >= 0 else { return receipt }
    defer { close(directory) }
    var original = stat()
    guard fstat(directory, &original) == 0 else { return receipt }
    func selected(_ url: URL) -> Bool {
      var info = stat()
      return current() && lstat(url.path, &info) == 0 && info.st_mode & S_IFMT == S_IFDIR
        && info.st_dev == original.st_dev && info.st_ino == original.st_ino
    }

    var error: NSError?
    coordinator.coordinate(writingItemAt: root, options: [], error: &error) { url in
      var offset = 0
      for (name, part) in zip(names, batch.files) {
        guard selected(url) else { return }
        let end = offset + part.sizeBytes
        let bytes = batch.bytes[offset..<end]
        guard copy(bytes, named: name, in: directory, current: { selected(url) }, receipt: &receipt) else { return }
        verified(receipt.exported)
        offset = end
      }
    }
    return receipt
  }

  private func copy(_ bytes: Data, named name: String, in directory: Int32, current: () -> Bool,
    receipt: inout Receipt) -> Bool {
    guard current() else { return false }
    let temp = ".keeco-\(UUID().uuidString).tmp"
    let descriptor = openat(directory, temp, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0o600)
    guard descriptor >= 0 else { return false }
    let writer = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    var original = stat()
    guard fstat(descriptor, &original) == 0 else { return false }
    func isOurs(_ leaf: String) -> Bool {
      var info = stat()
      return fstatat(directory, leaf, &info, AT_SYMLINK_NOFOLLOW) == 0 && info.st_mode & S_IFMT == S_IFREG
        && info.st_ino == original.st_ino && info.st_dev == original.st_dev
    }
    var published = false
    defer {
      try? writer.close()
      if !published && isOurs(temp) { unlinkat(directory, temp, 0) }
    }
    do {
      var written = bytes.startIndex
      while written < bytes.endIndex {
        guard current() else { return false }
        receipt.uncertain = true
        let end = min(written + 65536, bytes.endIndex)
        try writer.write(contentsOf: bytes[written..<end])
        written = end
      }
      guard current() else { return false }
      try writer.synchronize()
      // Never follow an existing leaf, even if a provider replaces it after selection.
      // RENAME_EXCL publishes a complete copy or leaves an occupied destination untouched.
      for serial in 1...256 {
        let candidate = Self.filename(name, serial: serial)
        guard current(), isOurs(temp) else { return false }
        guard renameatx_np(directory, temp, directory, candidate, UInt32(RENAME_EXCL)) == 0 else {
          if errno == EEXIST { continue }
          return false
        }
        published = true
        guard current(), isOurs(candidate) else { return false }
        let check = openat(directory, candidate, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
        guard check >= 0 else { return false }
        let reader = FileHandle(fileDescriptor: check, closeOnDealloc: true)
        defer { try? reader.close() }
        var actual = stat()
        guard fstat(check, &actual) == 0, actual.st_mode & S_IFMT == S_IFREG,
          actual.st_ino == original.st_ino, actual.st_dev == original.st_dev, actual.st_size == bytes.count
        else { return false }
        var offset = bytes.startIndex
        while offset < bytes.endIndex {
          guard current(), let chunk = try reader.read(upToCount: min(65536, bytes.endIndex - offset)),
            !chunk.isEmpty, chunk == bytes[offset..<(offset + chunk.count)] else { return false }
          offset += chunk.count
        }
        guard current(), (try reader.read(upToCount: 1))?.isEmpty != false, current(), isOurs(candidate) else { return false }
        receipt.exported += 1
        receipt.uncertain = false
        return true
      }
    } catch { return false }
    return false
  }
}

/// Tracking is one-way. Dismissing the system's display has no bearing on the write task.
final class KeeExportProgress: @unchecked Sendable {
  private let lock = NSLock()
  private var exported = 0
  private var task: Task<Void, Never>?

  private var count: Int {
    lock.lock(); defer { lock.unlock() }
    return exported
  }

  func report(_ verified: Int) {
    lock.lock(); defer { lock.unlock() }
    exported = max(exported, verified)
  }

  func stop() {
    lock.lock(); defer { lock.unlock() }
    task?.cancel()
    task = nil
  }

  init(total: Int, expiresAt: Int64) {
    guard #available(iOS 18, *), (2...KeeIncomingFiles.maxFiles).contains(total),
      let id = Bundle.main.bundleIdentifier, let plugins = Bundle.main.builtInPlugInsURL,
      Bundle(url: plugins.appendingPathComponent("KeeCoAlarm.appex"))?.bundleIdentifier == id + ".alarm"
    else { return }
    task = Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 2_000_000_000)
      guard !Task.isCancelled, let self, UIApplication.shared.applicationState == .active,
        ActivityAuthorizationInfo().areActivitiesEnabled, KeeBatchExport.now < expiresAt else { return }
      let deadline = Date(timeIntervalSince1970: Double(expiresAt) / 1000)
      func content(_ verified: Int) -> ActivityContent<KeeExportAttributes.ContentState> {
        .init(state: .init(exported: verified), staleDate: min(deadline, Date().addingTimeInterval(60)))
      }
      var shown = self.count
      guard shown < total, !Task.isCancelled,
        let activity = try? Activity.request(attributes: KeeExportAttributes(total: total), content: content(shown), pushType: nil)
      else { return }
      while !Task.isCancelled, activity.activityState == .active, Date() < deadline {
        try? await Task.sleep(nanoseconds: 250_000_000)
        let value = self.count
        guard !Task.isCancelled, value < total, Date() < deadline else { break }
        if value > shown { shown = value; await activity.update(content(value)) }
      }
      await activity.end(nil, dismissalPolicy: .immediate)
    }
  }

  @MainActor static func retireInterrupted() {
    if #available(iOS 18, *) {
      for activity in Activity<KeeExportAttributes>.activities {
        Task { await activity.end(nil, dismissalPolicy: .immediate) }
      }
    }
  }
}
