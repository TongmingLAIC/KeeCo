import CryptoKit
import Foundation

enum CarrierChannel: String, CaseIterable, Codable, Sendable {
  case sms = "SMS", mms = "MMS", rcs = "RCS"
}

struct CarrierLine: Equatable, Sendable {
  let key: Data
  let label: String
  let services: Set<CarrierChannel>
}

struct CarrierRecord: Identifiable, Codable, Sendable {
  enum State: String, Codable, Sendable {
    case received, pending, submitted, failed, delivered, displayed, undelivered
  }
  struct Attachment: Codable, Sendable {
    let index: Int
    let name: String
    let type: String?
    let size: Int
    let expires: Date?
  }
  struct Address: Hashable, Codable, Sendable {
    let line: Data
    let channel: CarrierChannel
    let remoteID: String
    let peer: String
  }

  let id: UUID
  let time: Date
  let address: Address
  let group: String?
  let text: String
  let parts: [Attachment]
  var state: State
  let receipt: Bool
  var read: Bool?
  var deliveryKey: Data?
  var received: Bool { state == .received }

  init(_ address: Address, state: State, text: String = "", group: String? = nil, parts: [Attachment] = [],
    receipt: Bool = false, time: Date = Date(), id: UUID = UUID()) {
    self.address = address
    self.state = state
    self.text = text
    self.parts = parts
    self.group = group
    self.receipt = receipt
    self.time = time
    self.id = id
  }

  func result(_ state: State) -> CarrierRecord {
    .init(address, state: state, receipt: true)
  }
}

struct CarrierPacket: Sendable {
  let record: CarrierRecord
  let archive: Data
  init(_ record: CarrierRecord, archive: Data = Data()) {
    self.record = record
    self.archive = archive
  }
}

/// Only the native inbox owns this device-wide journal. Class B files can be
/// created while locked without opening any of the previously delivered messages.
actor KeeCarrierMailbox {
  enum Failure: Error { case unavailable, changedLine, invalidDraft, expired, tooLarge, unsupported }
  struct Snapshot {
    let messages: [CarrierRecord]
    let unreadable: Bool
  }
  static let changed = Notification.Name("KeeCarrierMailbox.changed")
  private let root: URL
  private let manager = FileManager.default
  private var recent = [Data: Date]()

  init(root: URL) { self.root = root }

  func prepare() throws {
    var directory = root
    try manager.createDirectory(at: directory, withIntermediateDirectories: true,
      attributes: [.protectionKey: FileProtectionType.completeUnlessOpen])
    var attributes = URLResourceValues()
    attributes.isExcludedFromBackup = true
    try directory.setResourceValues(attributes)
  }

  @discardableResult func append(_ packet: CarrierPacket) throws -> Bool {
    var record = packet.record
    if record.received {
      // Cellular IDs may be reused. Collapse only matching payloads within a
      // short redelivery window, never across SIMs, peers, or transports.
      var hash = SHA256()
      hash.update(data: try PropertyListEncoder().encode(record.address))
      hash.update(data: Data(record.text.utf8))
      hash.update(data: packet.archive)
      let key = Data(hash.finalize())
      record.deliveryKey = key
      if let previous = recent[key], abs(previous.timeIntervalSince(record.time)) <= 600 { return false }
    }
    try prepare()
    let path = root.appendingPathComponent(packet.record.id.uuidString, isDirectory: true)
    try manager.createDirectory(at: path, withIntermediateDirectories: true,
      attributes: [.protectionKey: FileProtectionType.completeUnlessOpen])
    let flags: Data.WritingOptions = [.atomic, .completeFileProtectionUnlessOpen]
    // Commit the small header last. Interrupted writes never masquerade as a
    // complete message, and listing a mailbox doesn't load every media part.
    if !packet.archive.isEmpty {
      try packet.archive.write(to: path.appendingPathComponent("content"), options: flags)
    }
    let bytes = try PropertyListEncoder().encode(record)
    try bytes.write(to: path.appendingPathComponent("record"), options: flags)
    if let key = record.deliveryKey {
      recent = recent.filter { abs($0.value.timeIntervalSince(record.time)) <= 600 }
      recent[key] = record.time
    }
    Task { @MainActor in NotificationCenter.default.post(name: Self.changed, object: nil) }
    return true
  }

  func content(for message: CarrierRecord) throws -> Data {
    let path = root.appendingPathComponent(message.id.uuidString).appendingPathComponent("content")
    return try Data(contentsOf: path)
  }

  private func downloadedURL(_ message: CarrierRecord) -> URL {
    root.appendingPathComponent(message.id.uuidString).appendingPathComponent("attachment")
  }

  func download(_ part: CarrierRecord.Attachment, message: CarrierRecord,
    fetch: @Sendable () async throws -> Data) async throws -> Data {
    guard message.received, message.address.channel == .rcs, part.expires != nil,
      (0...16 * 1024 * 1024).contains(part.size) else { throw Failure.unsupported }
    let file = downloadedURL(message)
    if let saved = try? Data(contentsOf: file), saved.count == part.size { return saved }
    guard let expires = part.expires, expires > Date() else { throw Failure.expired }
    let data = try await fetch()
    guard data.count == part.size else { throw Failure.unavailable }
    try data.write(to: file, options: [.atomic, .completeFileProtection])
    return data
  }

  func snapshot() throws -> Snapshot {
    try prepare()
    let urls = try manager.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)
    var records = [CarrierRecord]()
    var unreadable = false
    for url in urls where UUID(uuidString: url.lastPathComponent) != nil {
      do {
        let bytes = try Data(contentsOf: url.appendingPathComponent("record"))
        var record = try PropertyListDecoder().decode(CarrierRecord.self, from: bytes)
        guard record.id.uuidString == url.lastPathComponent else { throw Failure.unavailable }
        record.read = manager.fileExists(atPath: url.appendingPathComponent("seen").path)
        records.append(record)
      } catch { unreadable = true }
    }
    return Snapshot(messages: Self.project(records), unreadable: unreadable)
  }

  static func project(_ records: [CarrierRecord]) -> [CarrierRecord] {
    // Receipts may arrive before sendMessage returns. They are observations, not
    // permission to send again. Group receipts cannot prove delivery to a group.
    let results = Dictionary(grouping: records.filter(\.receipt), by: \.address)
    var output = [CarrierRecord]()
    var seen = [Data: Date]()
    for var record in records.sorted(by: { $0.time < $1.time }) where !record.receipt {
      if let key = record.deliveryKey {
        if let previous = seen[key], record.time.timeIntervalSince(previous) <= 600 { continue }
        seen[key] = record.time
      }
      if !record.received, let events = results[record.address] {
        let states = events.filter { $0.time >= record.time && $0.group == nil }.map(\.state)
        if let confirmed = [CarrierRecord.State.displayed, .delivered, .undelivered, .failed, .submitted].first(where: states.contains) {
          record.state = confirmed
        }
      }
      output.append(record)
    }
    return output.sorted { $0.time > $1.time }
  }
}

struct CarrierDraft: Equatable, Sendable {
  let line: CarrierLine
  let channel: CarrierChannel
  let number: String
  let text: String

  var valid: Bool {
    line.services.contains(channel) && KeeDeviceDialer.validNumber(number, minimum: 7)
      && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && text.utf16.count <= 4000
  }

  func outgoing() throws -> CarrierRecord {
    guard valid else { throw KeeCarrierMailbox.Failure.invalidDraft }
    let id = channel == .rcs ? UUID().uuidString.lowercased() : String(UInt32.random(in: 1...UInt32.max))
    return .init(.init(line: line.key, channel: channel, remoteID: id, peer: number), state: .pending, text: text)
  }
}

extension KeeCarrierMailbox {
  func markRead(_ records: [CarrierRecord]) throws {
    for item in records where item.received && item.read != true {
      let url = root.appendingPathComponent(item.id.uuidString).appendingPathComponent("seen")
      try Data().write(to: url, options: [.atomic, .completeFileProtectionUnlessOpen])
    }
  }

  func submit(_ draft: CarrierDraft, via link: CarrierLink,
    authorized: @MainActor @Sendable () -> Bool) async throws {
    let record = try draft.outgoing()
    guard await authorized(), link.configured(), try link.lines().contains(draft.line) else { throw Failure.changedLine }
    // Record the attempt first. A crash or cancellation during the system call
    // leaves an unknown outcome. Never replay an attempt after relaunch.
    try append(CarrierPacket(record))
    do {
      guard await authorized(), link.configured(), try link.lines().contains(draft.line) else { throw Failure.changedLine }
      try Task.checkCancellation()
      try await link.send(draft.line, record)
    } catch {
      if !(error is CancellationError) { try append(CarrierPacket(record.result(.failed))) }
      throw error
    }
    try append(CarrierPacket(record.result(.submitted)))
  }
}

/// The receiver belongs to the application process, not to a KeeCo runtime
/// or its account. System delivery can start before the application has a scene.
@MainActor final class KeeCarrierReceiver {
  let mailbox: KeeCarrierMailbox
  let link: CarrierLink
  private let notify: @Sendable (Bool) async -> Void
  private var streams = [CarrierChannel: Task<Void, Never>]()

  init(mailbox: KeeCarrierMailbox, link: CarrierLink, notify: @escaping @Sendable (Bool) async -> Void) {
    self.mailbox = mailbox
    self.link = link
    self.notify = notify
  }

  func refresh() {
    guard link.configured() else { stop(); return }
    for channel in CarrierChannel.allCases where streams[channel] == nil {
      streams[channel] = Task.detached(priority: .userInitiated) { [link, mailbox, notify] in
        while !Task.isCancelled {
          if link.configured() {
            do {
              try await link.listen(channel) { packet in
                var warned = false
                while true {
                  do {
                    let added = try await mailbox.append(packet)
                    if added && packet.record.received { await notify(false) }
                    return
                  } catch {
                    if !warned { await notify(true); warned = true }
                    if Task.isCancelled { return }
                    try? await Task.sleep(nanoseconds: 1_000_000_000)
                  }
                }
              }
            } catch {
              if !Task.isCancelled, link.configured(),
                (try? link.lines().contains { $0.services.contains(channel) }) == true { await notify(true) }
            }
          }
          try? await Task.sleep(nanoseconds: 3_000_000_000)
        }
      }
    }
  }

  func stop() {
    for stream in streams.values { stream.cancel() }
    streams.removeAll()
  }
}
