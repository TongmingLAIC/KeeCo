import AlarmKit
import AppIntents
import CryptoKit
import Intents
import UIKit
import UserNotifications

/// Only notifications explicitly marked as KeeCo reminders are suppressed.
/// The system applies the user's filter without revealing the current Focus.
@available(iOS 16, *)
struct KeeReminderFocusFilter: SetFocusFilterIntent {
  static let title: LocalizedStringResource = "过滤 KeeCo 提醒"
  static let description = IntentDescription("专注模式开启时，静音 KeeCo 新安排的待办提醒和定时通知。")
  static let criterion = "keeco.reminder"
  @Parameter(title: "静音待办提醒和定时通知", default: true)
  var quiet: Bool

  var displayRepresentation: DisplayRepresentation {
    quiet ? DisplayRepresentation(title: "静音待办提醒和定时通知") : DisplayRepresentation(title: "沿用通知设置")
  }

  var appContext: FocusFilterAppContext {
    let rule = quiet ? NSPredicate(format: "SELF != %@", Self.criterion) : NSPredicate(value: true)
    return FocusFilterAppContext(notificationFilterPredicate: rule)
  }

  func perform() async throws -> some IntentResult { .result() }
}

/// AlarmKit and UserNotifications scope their stores to the installation. The trusted host
/// narrows them to one KeeCo account. Historical, unscoped records are deliberately excluded.
final class KeeDeviceSchedule: KeeDeviceExtension {
  static let scoped: Set<String> = [
    "notification.schedule", "notifications.read", "notification.cancel",
    "appAlarms.read", "appAlarm.cancel"
  ]
  static var actions: [String] {
    var available = ["notifications.read", "notification.cancel"]
    if KeeDeviceBuild.production != nil { available.append("focus.read") }
    if #available(iOS 26.0, *) {
      available += ["appAlarms.read", "appAlarm.cancel"]
    }
    return available
  }

  static func scope(_ value: Any?) -> String? {
    guard let owner = value as? String, owner.utf8.count <= 512,
      !owner.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
    return Data(SHA256.hash(data: Data(owner.utf8))).base64EncodedString()
  }

  private let request: KeeDeviceRequest
  private var operation: Task<Void, Never>?
  private var stopped = false
  private var active: Bool { !stopped && request.alive }
  private var foreground: Bool { active && UIApplication.shared.applicationState == .active }

  init(_ request: KeeDeviceRequest) { self.request = request }

  func cancel() {
    stopped = true
    operation?.cancel()
    operation = nil
  }

  func start() {
    guard active else { return }
    if request.action == "focus.read", request.input.isEmpty {
      request.confirm("读取专注状态", .init("只读取手机是否正处于专注模式。", symbol: "moon", action: "允许本次查询",
        hint: "无法获取具体模式名称，也不会更改专注设置。")) { [weak self] in self?.focus() }
      return
    }
    guard let scope = request.accountScope else { request.finish("failed", "invalid_request"); return }
    if request.action == "notifications.read", request.input.isEmpty {
      request.confirm("查询定时通知", .init("读取当前账号在 KeeCo 中安排的待发送通知。", symbol: "bell", action: "允许本次查询",
        fields: [("可见信息", "最多 100 条通知的标题、时间和编号")])) { [weak self] in
        self?.pending(scope) { owner, rows in
          owner.request.complete(["notifications": rows.prefix(100).map(\.payload), "truncated": rows.count > 100])
        }
      }
    } else if request.action == "notification.cancel", let ref = Self.reference(request.input) {
      reviewNotification(scope, ref.uuidString.lowercased())
    } else if #available(iOS 26.0, *), let command = AlarmCommand(request.action, request.input) {
      reviewAlarm(scope, command)
    } else { request.finish("failed", "invalid_request") }
  }

  private func focus() {
    operation = Task { @MainActor [weak self] in
      guard let self, self.active else { return }
      let center = INFocusStatusCenter.default
      if center.authorizationStatus == .notDetermined { _ = await center.requestAuthorization() }
      guard center.authorizationStatus == .authorized else { self.request.finish("failed", "permission_denied"); return }
      guard await self.afterPermission() else { return }
      self.request.complete(["focused": (center.focusStatus.isFocused as Any?) ?? NSNull()])
    }
  }

  /// Some permission sheets call back while UIKit is still dismissing them. Never continue
  /// through a background transition, even if iOS returns an authorization grant.
  @MainActor private func afterPermission() async -> Bool {
    for _ in 0..<40 {
      guard active, !Task.isCancelled else { return false }
      if foreground { return true }
      if UIApplication.shared.applicationState != .inactive { break }
      try? await Task.sleep(nanoseconds: 50_000_000)
    }
    request.finish("failed", "foreground_required")
    return false
  }

  static func reference(_ input: [String: Any]) -> UUID? {
    guard Set(input.keys) == ["ref"], let raw = input["ref"] as? String,
      let id = UUID(uuidString: raw), id.uuidString.lowercased() == raw.lowercased() else { return nil }
    return id
  }

  struct Pending: Equatable {
    let ref: String
    let title: String
    let at: String
    var identifier: String { "keeco.device." + ref }
    var payload: [String: String] { ["ref": ref, "title": title, "at": at] }

    init?(_ item: UNNotificationRequest, scope: String) {
      let prefix = "keeco.device."
      guard item.identifier.hasPrefix(prefix),
        let id = UUID(uuidString: String(item.identifier.dropFirst(prefix.count))),
        item.identifier == prefix + id.uuidString.lowercased(),
        let trigger = item.trigger as? UNTimeIntervalNotificationTrigger, !trigger.repeats,
        item.content.userInfo["keeco.scope"] as? String == scope,
        let timestamp = item.content.userInfo["keeco.at"] as? String,
        ISO8601DateFormatter().date(from: timestamp) != nil else { return nil }
      ref = id.uuidString.lowercased()
      title = KeeDeviceData.clip(item.content.title, 500)
      at = timestamp
    }
  }

  private func pending(_ scope: String, _ found: @escaping (KeeDeviceSchedule, [Pending]) -> Void) {
    UNUserNotificationCenter.current().getPendingNotificationRequests { [weak self] requests in
      let rows = requests.compactMap { Pending($0, scope: scope) }.sorted { ($0.at, $0.ref) < ($1.at, $1.ref) }
      DispatchQueue.main.async {
        guard let self, self.active else { return }
        guard self.foreground else { self.request.finish("failed", "foreground_required"); return }
        found(self, rows)
      }
    }
  }

  private func reviewNotification(_ scope: String, _ ref: String) {
    pending(scope) { owner, rows in
      guard let item = rows.first(where: { $0.ref == ref }), let date = ISO8601DateFormatter().date(from: item.at) else {
        owner.request.finish("failed", "data_unavailable"); return
      }
      owner.request.confirm("取消定时通知", .init(item.title, symbol: "bell.slash", action: "取消这条通知",
        fields: [("预定时间", Self.localTime(date)), ("通知编号", ref)])) { [weak owner] in
        owner?.pending(scope) { owner, latest in
          guard latest.contains(item) else { owner.request.finish("failed", "target_changed"); return }
          UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: [item.identifier])
          owner.pending(scope) { owner, remaining in
            if remaining.contains(where: { $0.ref == ref }) { owner.request.finish("failed", "data_unavailable") }
            else { owner.request.finish("completed") }
          }
        }
      }
    }
  }

  static func localTime(_ date: Date) -> String {
    let formatter = KeeDeviceData.reviewDate(.medium)
    formatter.dateFormat = "yyyy年M月d日 HH:mm:ss OOOO"
    return formatter.string(from: date)
  }

  enum AlarmCommand {
    case list
    case cancel(UUID)

    init?(_ action: String, _ input: [String: Any]) {
      if action == "appAlarms.read", input.isEmpty { self = .list; return }
      if action == "appAlarm.cancel", let ref = KeeDeviceSchedule.reference(input) { self = .cancel(ref); return }
      return nil
    }
  }
}

@available(iOS 26.0, *)
private extension KeeDeviceSchedule {
  func reviewAlarm(_ scope: String, _ command: AlarmCommand) {
    let title: String
    let review: KeeDeviceReview
    switch command {
    case .list:
      title = "查询 KeeCo 闹钟和计时器"
      review = .init("只读取当前账号在 KeeCo 中设置的闹钟和计时器。", symbol: "alarm", action: "允许本次查询",
        fields: [("可见信息", "最多 100 条记录的时间、状态和编号")])
    case .cancel(let id):
      guard AlarmManager.shared.authorizationState == .authorized,
        let item = try? owned(scope).first(where: { $0.id == id }),
        let label = names(scope)[id.uuidString] else { request.finish("failed", "data_unavailable"); return }
      title = "取消 KeeCo 闹钟或计时器"
      var fields = [("编号", id.uuidString.lowercased())]
      if case .fixed(let date) = item.schedule { fields.insert(("响铃时间", Self.localTime(date)), at: 0) }
      else if let seconds = item.countdownDuration?.preAlert { fields.insert(("计时时长", "\(Int(seconds)) 秒"), at: 0) }
      review = .init(label, symbol: "alarm", action: "确认取消", fields: fields)
    }
    request.confirm(title, review) { [weak self] in
      guard let self, self.active else { return }
      self.operation = Task { @MainActor [weak self] in
        guard let self, self.active else { return }
        let manager = AlarmManager.shared
        do {
          // Only legacy alarms are accessible. A fresh install must never ask to schedule alarms.
          if case .list = command, self.names(scope).isEmpty {
            self.request.complete(["alarms": [], "truncated": false])
            return
          }
          guard self.active, manager.authorizationState == .authorized else {
            self.request.finish("failed", "permission_denied"); return
          }
          guard await self.afterPermission() else { return }
          switch command {
          case .list:
            let rows = try self.owned(scope).compactMap(Self.describe)
            self.request.complete(["alarms": Array(rows.prefix(100)), "truncated": rows.count > 100])
          case .cancel(let id):
            guard try self.owned(scope).contains(where: { $0.id == id }) else {
              self.request.finish("failed", "target_changed"); return
            }
            try manager.cancel(id: id)
            self.forget(scope, id)
            self.request.finish("completed")
          }
        } catch { self.request.finish("failed", manager.authorizationState == .denied ? "permission_denied" : "data_unavailable") }
      }
    }
  }

  func names(_ scope: String) -> [String: String] {
    UserDefaults.standard.dictionary(forKey: "keeco.alarms." + scope) as? [String: String] ?? [:]
  }

  func forget(_ scope: String, _ id: UUID) {
    var stored = names(scope)
    stored[id.uuidString] = nil
    UserDefaults.standard.set(stored, forKey: "keeco.alarms." + scope)
  }

  func owned(_ scope: String) throws -> [Alarm] {
    let stored = names(scope)
    let items = try AlarmManager.shared.alarms.filter { stored[$0.id.uuidString] != nil }
    if items.count < stored.count {
      let live = Set(items.map { $0.id.uuidString })
      UserDefaults.standard.set(stored.filter { live.contains($0.key) }, forKey: "keeco.alarms." + scope)
    }
    return items
  }

  static func describe(_ item: Alarm) -> [String: String]? {
    var row = ["ref": item.id.uuidString.lowercased()]
    switch item.state {
    case .scheduled: row["state"] = "scheduled"
    case .countdown: row["state"] = "countdown"
    case .paused: row["state"] = "paused"
    case .alerting: row["state"] = "alerting"
    @unknown default: return nil
    }
    if case .fixed(let date) = item.schedule { row["at"] = ISO8601DateFormatter().string(from: date) }
    return row
  }
}
