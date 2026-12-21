import DeviceActivity
import Foundation
import UserNotifications

/// The picker tokens go straight to DeviceActivityCenter. The app and monitor share only
/// this lease, a random activity name, the counts and the last day the threshold was met.
struct KeeScreenTimeStore {
  enum Failure: String, Error {
    case expired = "screen_time_session_expired"
    case unavailable = "screen_time_unavailable"
    case empty = "screen_time_selection_empty"
    case monitor = "screen_time_monitor_failed"
    case invalid = "invalid_request"
    case denied = "permission_denied"
    case foreground = "foreground_required"
  }

  struct Selection: Equatable, Codable {
    let apps, categories, domains: Int
    var payload: [String: Int] { ["apps": apps, "categories": categories, "domains": domains] }
  }
  struct Plan: Equatable, Codable {
    let id: UUID
    let minutes: Int
    let selection: Selection
    var reachedDay: Date?

    init(minutes: Int, selection: Selection) throws {
      guard (1...1439).contains(minutes) else { throw Failure.invalid }
      guard selection.apps > 0 || selection.categories > 0 || selection.domains > 0 else { throw Failure.empty }
      self.id = UUID()
      self.minutes = minutes
      self.selection = selection
    }

    var activity: DeviceActivityName { DeviceActivityName("keeco.screen." + id.uuidString) }
    func reached(on date: Date) -> Bool { reachedDay == Calendar.current.startOfDay(for: date) }
  }

  struct Lease: Equatable, Codable {
    let owner: String
    let id: UUID
  }

  private struct State: Equatable, Codable {
    var lease: Lease?
    var until: Int64 = 0
    var plan: Plan?
  }

  static let event = DeviceActivityEvent.Name("daily")
  private let root: URL
  private let now: () -> Date
  private let retire: (DeviceActivityName) -> Void

  static func group(_ identifier: String) -> Self? {
    guard let shared = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: identifier) else { return nil }
    return try? Self(root: shared.appendingPathComponent("screen-time", isDirectory: true))
  }

  init(root: URL, now: @escaping () -> Date = Date.init, retire: @escaping (DeviceActivityName) -> Void = stop) throws {
    self.root = root
    self.now = now
    self.retire = retire
    var directory = root
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let values = try directory.resourceValues(forKeys: [.isSymbolicLinkKey, .isDirectoryKey])
    guard values.isDirectory == true && values.isSymbolicLink != true else { throw Failure.unavailable }
    var settings = URLResourceValues()
    settings.isExcludedFromBackup = true
    try directory.setResourceValues(settings)
  }

  static func clearNotice(_ activity: DeviceActivityName) {
    let center = UNUserNotificationCenter.current()
    center.removePendingNotificationRequests(withIdentifiers: [activity.rawValue])
    center.removeDeliveredNotifications(withIdentifiers: [activity.rawValue])
  }

  static func stop(_ activity: DeviceActivityName) {
    clearNotice(activity)
    // An empty argument to stopMonitoring removes every schedule for the app.
    DeviceActivityCenter().stopMonitoring([activity])
  }

  private func access<T>(_ body: (inout State, Date) throws -> T) throws -> T {
    var result: Result<T, Error>?
    var coordinationError: NSError?
    var removed: DeviceActivityName?
    NSFileCoordinator().coordinate(writingItemAt: root, options: [], error: &coordinationError) { url in
      result = Result {
        guard url.standardizedFileURL == root.standardizedFileURL else { throw Failure.unavailable }
        let file = url.appendingPathComponent("session.json")
        let original = FileManager.default.fileExists(atPath: file.path)
          ? try JSONDecoder().decode(State.self, from: Data(contentsOf: file)) : State()
        let date = now()
        var state = original.until > Self.milliseconds(date) ? original : State()
        let value = Result { try body(&state, date) }
        if state != original {
          try JSONEncoder().encode(state).write(to: file, options: [.atomic, .completeFileProtection])
          if original.plan?.id != state.plan?.id { removed = original.plan?.activity }
        }
        return try value.get()
      }
    }
    // DeviceActivityCenter can wake the other process. Never call it under the file lock.
    if let removed { retire(removed) }
    guard coordinationError == nil, let result else { throw Failure.unavailable }
    return try result.get()
  }

  private static func milliseconds(_ date: Date) -> Int64 { Int64(date.timeIntervalSince1970 * 1000) }

  @discardableResult func session(_ owner: String?, until: Int64) throws -> Lease? {
    try access { state, date in
      guard let owner, until > Self.milliseconds(date) else {
        state = State()
        if owner != nil { throw Failure.expired }
        return nil
      }
      // A → B → A must also invalidate the original picker's pending approval.
      if state.lease?.owner != owner { state = State(lease: Lease(owner: owner, id: UUID())) }
      state.until = until
      return state.lease
    }
  }

  func lease(for owner: String) throws -> Lease {
    try access { state, _ in
      guard let lease = state.lease, lease.owner == owner else { throw Failure.expired }
      return lease
    }
  }

  func plan(for lease: Lease) throws -> Plan? {
    try access { state, _ in
      guard lease == state.lease else { throw Failure.expired }
      return state.plan
    }
  }

  func replace(_ plan: Plan?, for lease: Lease, replacing previous: Plan?) throws {
    try access { state, _ in
      guard state.lease == lease, state.plan?.id == previous?.id else { throw Failure.expired }
      state.plan = plan
    }
  }

  func active(_ activity: DeviceActivityName) throws -> Bool {
    try access { state, _ in state.plan?.activity == activity }
  }

  func permitsNotice(_ identifier: String) throws -> Bool {
    try access { state, date in
      guard let plan = state.plan, plan.activity.rawValue == identifier else { return false }
      return plan.reached(on: date)
    }
  }

  func reached(_ activity: DeviceActivityName) throws -> Bool {
    try access { state, date in
      guard let plan = state.plan, plan.activity == activity, !plan.reached(on: date) else { return false }
      state.plan?.reachedDay = Calendar.current.startOfDay(for: date)
      return true
    }
  }
}
