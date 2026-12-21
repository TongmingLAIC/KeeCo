import LiveCommunicationKit
import UIKit

/// A dialer starts a carrier conversation. The system may still ask for confirmation;
/// accepting the action does not establish whether the other party answered.
final class KeeDeviceDialer: KeeDeviceExtension {
  static let actions = ["dialer.status", "dialer.settings", "dialer.call", "dialer.history"]

  enum Failure: String, Error {
    case unavailable = "dialer_unavailable"
    case expired = "dialer_session_expired"
    case line = "dialer_line_unavailable"
    case history = "dialer_history_unavailable"
    case call = "dialer_call_failed"
    case invalid = "invalid_request"
    case foreground = "foreground_required"
  }

  struct Line: Equatable {
    let id: UUID
    let label: String
    var data: [String: String] { ["ref": id.uuidString.lowercased(), "label": label] }
  }

  struct Recent {
    let id: UUID
    let date: Date
    let number: String?
    let incoming: Bool
    let status: String
    let duration: TimeInterval

    func data(_ formatter: ISO8601DateFormatter) -> [String: Any] {
      var result: [String: Any] = ["ref": id.uuidString.lowercased(), "at": formatter.string(from: date),
        "direction": incoming ? "incoming" : "outgoing", "status": status,
        "durationSeconds": Int(max(0, min(duration, 31536000)))]
      if let number, validNumber(number, minimum: 3) { result["number"] = number }
      return result
    }
  }

  struct Gateway {
    let lines: @MainActor () -> [Line]
    let settings: @MainActor () async -> Bool
    let call: @MainActor (String, Line?) async throws -> Void
    let history: @MainActor (Date, Date) async throws -> [Recent]
  }

  @MainActor static func installed() -> Gateway? {
    #if targetEnvironment(simulator) || targetEnvironment(macCatalyst)
    return nil
    #else
    guard #available(iOS 26.0, *), UIDevice.current.userInterfaceIdiom == .phone,
      !ProcessInfo.processInfo.isiOSAppOnMac, Bundle.main.bundleIdentifier == "ac.cn.tlaic.keeco",
      Bundle.main.object(forInfoDictionaryKey: "KeeCoSigningCapabilities") as? String == "Dialer/App.entitlements"
      else { return nil }
    return live
    #endif
  }

  @available(iOS 26.0, *)
  @MainActor private static var live: Gateway {
    let manager = TelephonyConversationManager.sharedInstance
    return Gateway(lines: {
      manager.cellularServices.map { Line(id: $0.id, label: $0.label) }
    }, settings: {
      guard let url = URL(string: UIApplication.openDefaultApplicationsSettingsURLString) else { return false }
      return await UIApplication.shared.open(url)
    }, call: { number, line in
      let service: CellularService?
      if let line {
        let current = manager.cellularServices
        guard selectable(current.map { Line(id: $0.id, label: $0.label) }).contains(line),
          let selected = current.first(where: { $0.id == line.id }) else { throw Failure.line }
        service = selected
      } else {
        service = nil
      }
      let handle = Handle(type: .phoneNumber, value: number)
      try await manager.startCellularConversation(StartCellularConversationAction(handle, cellularService: service))
    }, history: { start, end in
      let recent = #Predicate<ConversationHistoryManager.RecentConversation> { $0.date >= start && $0.date <= end }
      let items = try await ConversationHistoryManager.sharedInstance.recentConversations(matching: recent)
      return items.compactMap { row in
        let incoming: Bool
        switch row.direction {
        case .incoming: incoming = true
        case .outgoing: incoming = false
        @unknown default: return nil
        }
        let status: String
        switch row.status {
        case .connected: status = "connected"
        case .missed: status = "missed"
        case .answeredElsewhere: status = "answeredElsewhere"
        case .cancelled: status = "cancelled"
        case .unknown: status = "unknown"
        @unknown default: status = "unknown"
        }
        let recipient = row.handles.count == 1 && row.handles.first?.type == .phoneNumber ? row.handles.first?.value : nil
        return Recent(id: row.id, date: row.date, number: recipient, incoming: incoming,
          status: status, duration: row.duration)
      }
    })
  }

  static func validNumber(_ number: String, minimum: Int) -> Bool {
    let digits = number.hasPrefix("+") ? number.utf8.dropFirst() : number.utf8.dropFirst(0)
    return (minimum...15).contains(digits.count) && digits.allSatisfy { (48...57).contains($0) }
  }

  static func selectable(_ services: [Line]) -> [Line] {
    let counts = Dictionary(grouping: services, by: \.id)
    let visible = services.filter { counts[$0.id]?.count == 1 }
    let labels = visible.map { $0.label.trimmingCharacters(in: .whitespaces) }
    var occupied = Set(labels)
    return visible.enumerated().map { index, service in
      let label = labels[index]
      let safe = (1...80).contains(label.utf16.count) && label.unicodeScalars.allSatisfy {
        !CharacterSet.controlCharacters.contains($0) && !CharacterSet.newlines.contains($0)
      }
      if safe && labels.firstIndex(of: label) == labels.lastIndex(of: label) {
        return Line(id: service.id, label: label)
      }
      var ordinal = index + 1
      while !occupied.insert("蜂窝线路 \(ordinal)").inserted { ordinal += 1 }
      return Line(id: service.id, label: "蜂窝线路 \(ordinal)")
    }
  }

  static func calls(_ recent: [Recent], from start: Date, through end: Date) -> [String: Any] {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    var seen = Set<UUID>()
    let eligible = recent.filter { $0.date >= start && $0.date <= end && $0.duration.isFinite }
      .sorted { $0.date > $1.date }.filter { seen.insert($0.id).inserted }
    return ["calls": eligible.prefix(50).map { $0.data(formatter) }, "truncated": eligible.count > 50]
  }

  private let request: KeeDeviceRequest
  private var operation: Task<Void, Never>?
  init(_ request: KeeDeviceRequest) { self.request = request }
  func cancel() { operation?.cancel() }

  func start() {
    operation = Task { @MainActor [weak self] in
      guard let self else { return }
      do { try await self.perform() } catch { self.fail(error) }
    }
  }

  @MainActor private func checked() throws -> Gateway {
    guard request.alive, !Task.isCancelled, let gateway = request.dialer else { throw Failure.expired }
    guard UIApplication.shared.applicationState == .active else { throw Failure.foreground }
    return gateway
  }

  @MainActor private func perform() async throws {
    let gateway = try checked()
    let input = request.input
    switch request.action {
    case "dialer.status" where input.isEmpty:
      let choices = Self.selectable(gateway.lines())
      request.complete(["lines": choices.prefix(16).map(\.data), "truncated": choices.count > 16])
    case "dialer.settings" where input.isEmpty:
      guard await gateway.settings() else { throw Failure.unavailable }
      request.finish("opened")
    case "dialer.call" where input.keys.allSatisfy({ $0 == "number" || $0 == "line" }):
      guard let number = input["number"] as? String, Self.validNumber(number, minimum: 7) else { throw Failure.invalid }
      var line: Line?
      if input.keys.contains("line") {
        guard let value = input["line"] as? String, let id = UUID(uuidString: value) else { throw Failure.invalid }
        guard let current = Self.selectable(gateway.lines()).prefix(16).first(where: { $0.id == id }) else {
          throw Failure.line
        }
        line = current
      }
      confirm("拨打蜂窝电话", .init(number, symbol: "phone", action: "确认拨打",
        fields: [("使用线路", line?.label ?? "由系统选择")],
        hint: "确认后可能直接呼出并产生通话费用。请使用系统电话拨打紧急号码。")) { [line] device, gateway in
          if let line, !Self.selectable(gateway.lines()).prefix(16).contains(line) { throw Failure.line }
          try await device.checked().call(number, line)
          device.request.finish("opened")
        }
    case "dialer.history" where input.isEmpty:
      confirm("查看最近通话", .init("近 30 天的通话记录", symbol: "clock", action: "允许本次查看",
        fields: [("范围", "系统允许的最近 50 条"), ("内容", "号码、时间、方向、状态和时长")],
        hint: "仅在本机显示成为默认拨号应用后的记录，不会标为已读。")) { device, gateway in
          let end = Date(), start = end.addingTimeInterval(-30 * 86400)
          let items = try await gateway.history(start, end)
          _ = try device.checked()
          device.request.complete(Self.calls(items, from: start, through: end))
        }
    default: throw Failure.invalid
    }
  }

  @MainActor private func confirm(_ title: String, _ review: KeeDeviceReview,
    run: @escaping @MainActor (KeeDeviceDialer, Gateway) async throws -> Void) {
    request.confirm(title, review) { [weak self] in
      self?.operation = Task { @MainActor [weak self] in
        guard let self else { return }
        do { try await run(self, self.checked()) } catch { self.fail(error) }
      }
    }
  }

  private func fail(_ error: Error) {
    if error is CancellationError || (error as? CocoaError)?.code == .userCancelled {
      request.finish("cancelled")
      return
    }
    let fallback: Failure = request.action == "dialer.history" ? .history : .call
    request.finish("failed", ((error as? Failure) ?? fallback).rawValue)
  }
}
