import TelephonyMessagingKit
import UniformTypeIdentifiers

struct CarrierLink: Sendable {
  typealias Receive = @Sendable (CarrierPacket) async -> Void
  let configured: @Sendable () -> Bool
  let lines: @Sendable () throws -> [CarrierLine]
  let listen: @Sendable (CarrierChannel, @escaping Receive) async throws -> Void
  let send: @Sendable (CarrierLine, CarrierRecord) async throws -> Void
}

@available(iOS 26.1, *)
enum KeeCarrierService {
  typealias Failure = KeeCarrierMailbox.Failure
  typealias Part = CarrierRecord.Attachment
  private static var session: TelephonyMessagingSession { .shared }

  static let link = CarrierLink(configured: { session.isConfiguredForCarrierMessaging },
    lines: { try services().map(\.line) },
    listen: { try await listen($0, receive: $1) },
    send: { try await send($0, message: $1) })

  private static func key(_ id: CellularServiceID) throws -> Data {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    return try encoder.encode(id)
  }

  private static func services() throws -> [(id: CellularServiceID, line: CarrierLine)] {
    guard session.isConfiguredForCarrierMessaging else { throw Failure.unavailable }
    let states = try session.cellularServices
    let counts = Dictionary(grouping: states, by: \.id)
    return try states.enumerated().compactMap { index, state in
      guard counts[state.id]?.count == 1 else { return nil }
      var available = Set<CarrierChannel>()
      if session.smsService.isViable(for: state.id) { available.insert(.sms) }
      if session.mmsService.isViable(for: state.id) { available.insert(.mms) }
      if session.rcsService.isViable(for: state.id) { available.insert(.rcs) }
      let label = state.label.trimmingCharacters(in: .whitespacesAndNewlines)
      let clean = (1...80).contains(label.utf16.count) && label.rangeOfCharacter(from: .controlCharacters) == nil
      let title = clean ? "\(index + 1) · \(label)" : "蜂窝线路 \(index + 1)"
      return (state.id, CarrierLine(key: try key(state.id), label: title, services: available))
    }
  }

  private static func listen(_ channel: CarrierChannel, receive: @escaping CarrierLink.Receive) async throws {
    guard session.isConfiguredForCarrierMessaging else { throw Failure.unavailable }
    switch channel {
    case .sms:
      for await item in try session.smsService.incomingMessageNotifications {
        let message = item.message
        let address = CarrierRecord.Address(line: try key(message.cellularServiceID), channel: .sms,
          remoteID: String(message.messageID.rawValue), peer: message.handle.phoneNumber)
        await receive(CarrierPacket(.init(address, state: .received, text: message.content.body)))
      }
    case .mms:
      for await item in try session.mmsService.incomingMessageNotifications {
        let message = item.message
        await receive(try incoming(message.content, line: key(message.cellularServiceID), id: message.messageID.rawValue))
      }
    case .rcs:
      for await item in try session.rcsService.incomingMessageNotifications {
        if let packet = try incoming(item) { await receive(packet) }
      }
    }
  }

  private static func ensureConfigured() throws {
    guard session.isConfiguredForCarrierMessaging else { throw Failure.unavailable }
  }

  static func incoming(_ content: MMSContent, line: Data, id: UInt32) throws -> CarrierPacket {
    let address = CarrierRecord.Address(line: line, channel: .mms, remoteID: String(id),
      peer: content.from?.phoneNumber ?? "未知发件人")
    var lines = [content.subject].compactMap { $0 }
    var parts = [Part]()
    for (n, part) in content.parts.enumerated() {
      if part.contentType?.conforms(to: .plainText) == true, let body = String(data: part.data, encoding: .utf8) {
        lines.append(body)
      } else {
        parts.append(Part(index: n, name: part.filename, type: part.contentType?.identifier, size: part.data.count, expires: nil))
      }
    }
    let group = content.recipients.count > 1 ? content.recipients.map(\.phoneNumber).joined(separator: "、") : nil
    let record = CarrierRecord(address, state: .received, text: lines.joined(separator: "\n"), group: group, parts: parts)
    return CarrierPacket(record, archive: try PropertyListEncoder().encode(content))
  }

  private struct RCSArchive: Codable {
    let message: RCSMessage
    let group: RCSGroupContext?
    let suggestions: [RCSService.Business.Suggestion]
  }

  private static func sender(_ handle: RCSHandle) -> String {
    switch handle {
    case .uri(let uri):
      let raw = uri.rawValue
      return raw.hasPrefix("tel:") ? String(raw.dropFirst(4)) : raw
    case .group(let group): return group.conversationID
    @unknown default: return "未知发件人"
    }
  }

  private static func incoming(_ item: RCSService.IncomingMessageNotification) throws -> CarrierPacket? {
    let message = item.message
    let line = try key(message.cellularServiceID)
    let sender = sender(message.handle)
    let group = item.groupContext?.handle.conversationID
    let address = CarrierRecord.Address(line: line, channel: .rcs, remoteID: message.id.rawValue, peer: sender)
    let text: String
    var parts = [Part]()
    var receipt: CarrierRecord?
    switch message.content {
    case .text(let content): text = content.body
    case .composingIndicator: return nil
    case .fileTransfer(let transfer):
      text = ""
      let file = transfer.fileMetadata
      parts.append(Part(index: 0, name: file.fileName ?? "RCS 附件", type: file.contentType?.identifier,
        size: file.fileSize, expires: file.expirationDate))
    case .geolocationPush(let location):
      text = [location.description, "\(location.latitude), \(location.longitude)"].compactMap { $0 }.joined(separator: "\n")
    case .businessCard(let card):
      text = [card.content.title, card.content.description].compactMap { $0 }.joined(separator: "\n")
    case .businessCardCarousel(let carousel):
      text = carousel.contents.flatMap { [$0.title, $0.description].compactMap { $0 } }.joined(separator: "\n")
    case .dispositionNotification(let note):
      text = ""
      let target = CarrierRecord.Address(line: line, channel: .rcs, remoteID: note.disposedMessageID.rawValue, peer: sender)
      let state: CarrierRecord.State
      switch note.disposition {
      case .delivered, .interworkingDelivered: state = .delivered
      case .displayed: state = .displayed
      case .deliveryFailed, .interworkingFailed, .deliveryFailedDueToDecryptionFailure: state = .undelivered
      @unknown default: state = .pending
      }
      receipt = .init(target, state: state, group: group, receipt: true)
    @unknown default: text = "此版本暂不支持显示这种 RCS 信息。"
    }
    let archive = RCSArchive(message: message, group: item.groupContext, suggestions: item.suggestions)
    let record = receipt ?? CarrierRecord(address, state: .received, text: text, group: group, parts: parts)
    return CarrierPacket(record, archive: try PropertyListEncoder().encode(archive))
  }

  static func attachment(_ part: Part, message: CarrierRecord, archive: Data) async throws -> Data {
    guard message.received, message.parts.contains(where: { $0.index == part.index }) else { throw Failure.unsupported }
    switch message.address.channel {
    case .sms: throw Failure.unsupported
    case .mms:
      let content = try PropertyListDecoder().decode(MMSContent.self, from: archive)
      guard content.parts.indices.contains(part.index) else { throw Failure.unavailable }
      return content.parts[part.index].data
    case .rcs:
      let packet = try PropertyListDecoder().decode(RCSArchive.self, from: archive)
      guard case .fileTransfer(let file) = packet.message.content else { throw Failure.unsupported }
      let metadata = file.fileMetadata
      guard metadata.expirationDate > Date() else { throw Failure.expired }
      guard (0...16 * 1024 * 1024).contains(metadata.fileSize), metadata.url.scheme?.lowercased() == "https",
        metadata.url.user == nil, metadata.url.password == nil else { throw Failure.unsupported }
      let id = packet.message.cellularServiceID
      guard try services().contains(where: { $0.id == id && $0.line.key == message.address.line && $0.line.services.contains(.rcs) })
        else { throw Failure.changedLine }
      let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
        attributes: [.protectionKey: FileProtectionType.complete])
      defer { try? FileManager.default.removeItem(at: directory) }
      let destination = directory.appendingPathComponent("attachment")
      let request: RCSService.FileDownloadRequest
      if #available(iOS 26.5, *) {
        request = .init(cellularServiceID: id, fileMetadata: metadata, destinationFileURL: destination)
      } else {
        request = .init(cellularServiceID: id, fileURL: metadata.url, destinationFileURL: destination)
      }
      try ensureConfigured()
      _ = try await session.rcsService.download(request)
      let attributes = try destination.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
      guard attributes.isRegularFile == true, attributes.isSymbolicLink != true,
        attributes.fileSize == metadata.fileSize else { throw Failure.unavailable }
      return try Data(contentsOf: destination)
    }
  }

  private static func send(_ line: CarrierLine, message: CarrierRecord) async throws {
    let address = message.address
    guard message.state == .pending, !message.receipt, line.key == address.line,
      line.services.contains(address.channel), let selected = try services().first(where: { $0.line == line }) else {
      throw Failure.changedLine
    }
    try Task.checkCancellation()
    switch address.channel {
    case .sms:
      guard let id = UInt32(address.remoteID) else { throw Failure.invalidDraft }
      let request = SMSMessage(cellularServiceID: selected.id, handle: .init(phoneNumber: address.peer),
        messageID: .init(rawValue: id), content: .init(body: message.text))
      try await session.smsService.sendMessage(request)
    case .mms:
      guard let id = UInt32(address.remoteID) else { throw Failure.invalidDraft }
      let part = MMSPartContent(data: Data(message.text.utf8), contentType: .utf8PlainText, contentID: "body",
        disposition: .inline, fileName: "message.txt")
      let content = MMSContent(parts: [part], recipients: [.init(phoneNumber: address.peer)])
      let request = MMSMessage(cellularServiceID: selected.id, messageID: .init(rawValue: id), content: content)
      try await session.mmsService.sendMessage(request)
    case .rcs:
      guard let recipient = RCSHandle.phoneNumber(address.peer) else { throw Failure.invalidDraft }
      try await session.rcsService.sendMessage(RCSMessage.Text(body: message.text), to: recipient,
        using: selected.id, messageID: .init(rawValue: address.remoteID))
    }
  }
}
