import DeviceActivity
import FamilyControls
import SwiftUI
import UIKit
import UserNotifications

final class KeeDeviceScreenTime: KeeDeviceExtension {
  typealias Store = KeeScreenTimeStore
  typealias Failure = Store.Failure

  static let store: Store? = {
    #if (KEECO_NATIVE_TEST_HOST || KEECO_ISOLATED_ACCEPTANCE) && targetEnvironment(simulator)
    let group = "group.cn.ac.keeco.native-tests"
    let capabilities = ["ScreenTime/Monitor.entitlements", "Health/Simulator.entitlements"]
    #else
    let group = "group.cn.ac.keeco"
    let capabilities = ["ScreenTime/App.entitlements"]
    #endif
    guard #available(iOS 16.0, *), let id = Bundle.main.bundleIdentifier,
      let signing = Bundle.main.object(forInfoDictionaryKey: "KeeCoSigningCapabilities") as? String, capabilities.contains(signing),
      let plugins = Bundle.main.builtInPlugInsURL, let bundle = Bundle(url: plugins.appendingPathComponent("KeeCoActivity.appex")),
      bundle.bundleIdentifier == id + ".activity",
      let executable = bundle.executableURL, FileManager.default.isExecutableFile(atPath: executable.path),
      bundle.object(forInfoDictionaryKey: "KeeCoSigningCapabilities") as? String == "ScreenTime/Monitor.entitlements",
      bundle.object(forInfoDictionaryKey: "KeeCoScreenTimeGroup") as? String == group,
      let config = bundle.object(forInfoDictionaryKey: "NSExtension") as? [String: Any],
      config["NSExtensionPointIdentifier"] as? String == "com.apple.deviceactivity.monitor-extension",
      config["NSExtensionPrincipalClass"] as? String == "KeeCoActivity.KeeCoActivity" else { return nil }
    return Store.group(group)
  }()

  static var actions: [String] { store == nil ? [] : ["screenTime.status", "screenTime.configure", "screenTime.stop"] }

  static func session(_ input: [String: Any]) throws -> Store.Lease? {
    guard let store else { throw Failure.unavailable }
    guard let owner = KeeDeviceSchedule.scope(input["accountScope"]), let until = input["expiresAt"] as? Int64,
      Set(input.keys) == ["accountScope", "expiresAt"] else {
      try store.session(nil, until: 0)
      if !input.isEmpty { throw Failure.expired }
      return nil
    }
    let lease = try store.session(owner, until: until)
    // Timers may be suspended. The monitor separately checks expiry on every callback.
    let delay = Double(until) / 1000 - Date().timeIntervalSince1970
    DispatchQueue.global().asyncAfter(deadline: .now() + max(0, delay)) {
      _ = try? store.lease(for: owner)
    }
    return lease
  }

  static func valid(_ lease: Store.Lease?, owner: String?) -> Bool {
    guard let lease, lease.owner == owner else { return false }
    return (try? store?.lease(for: lease.owner)) == lease
  }

  static func minutes(_ payload: [String: Any]) -> Int? {
    guard payload.count == 1, let number = payload["minutes"] as? NSNumber,
      CFGetTypeID(number) != CFBooleanGetTypeID(), let value = number as? Int, (1...1439).contains(value) else { return nil }
    return value
  }

  private let request: KeeDeviceRequest
  private var operation: Task<Void, Never>?
  init(_ request: KeeDeviceRequest) { self.request = request }
  func cancel() { operation?.cancel() }

  func start() {
    guard #available(iOS 16.0, *), let store = Self.store, let owner = request.accountScope else {
      fail(Failure.unavailable); return
    }
    do {
      let lease = try store.lease(for: owner)
      let plan = try store.plan(for: lease)
      switch request.action {
      case "screenTime.status" where request.input.isEmpty:
        run { try await $0.status(store, lease) }
      case "screenTime.stop" where request.input.isEmpty:
        guard let plan else { run { try await $0.status(store, lease) }; return }
        request.confirm("停止每日使用提醒", .init("停止本账号的屏幕使用时间监测", symbol: "hourglass",
          action: "停止监测", hint: "清除本次设置和今日达标状态。系统中的屏幕使用时间授权将保留。")) { [weak self] in
          self?.run {
            try $0.check(store, lease)
            try store.replace(nil, for: lease, replacing: plan)
            try await $0.status(store, lease)
          }
        }
      case "screenTime.configure":
        guard let minutes = Self.minutes(request.input) else { throw Failure.invalid }
        run { try await $0.choose(store, lease, minutes, replacing: plan) }
      default: throw Failure.invalid
      }
    } catch { fail(error) }
  }

  private func run(_ body: @escaping @MainActor (KeeDeviceScreenTime) async throws -> Void) {
    operation = Task { @MainActor [weak self] in
      guard let self, self.request.alive else { return }
      do { try await body(self) } catch { self.fail(error) }
    }
  }

  private func fail(_ error: Error) {
    if case FamilyControlsError.authorizationCanceled = error { request.finish("cancelled"); return }
    request.finish("failed", (error as? Failure)?.rawValue ?? Failure.unavailable.rawValue)
  }

  @MainActor private func check(_ store: Store, _ lease: Store.Lease) throws {
    guard request.alive, !Task.isCancelled, UIApplication.shared.applicationState == .active else { throw Failure.foreground }
    _ = try store.plan(for: lease)
  }

  @MainActor private func resume(_ store: Store, _ lease: Store.Lease) async throws {
    for _ in 0..<20 where UIApplication.shared.applicationState == .inactive {
      try await Task.sleep(nanoseconds: 100_000_000)
    }
    try check(store, lease)
  }

  static func authorization(_ value: AuthorizationStatus) -> String {
    if #available(iOS 26.4, *), value == .approvedWithDataAccess { return "approved" }
    if value == .approved { return "approved" }
    return value == .denied ? "denied" : "notDetermined"
  }

  static func notification(_ notices: UNAuthorizationStatus) -> String {
    switch notices {
    case .notDetermined: return "notDetermined"
    case .authorized: return "authorized"
    case .provisional: return "provisional"
    case .ephemeral: return "ephemeral"
    case .denied: return "denied"
    @unknown default: return "unknown"
    }
  }

  static func snapshot(_ value: AuthorizationStatus, _ notices: UNAuthorizationStatus, active: Store.Plan?) -> [String: Any] {
    let permission = authorization(value)
    var result: [String: Any] = ["authorization": permission, "notification": notification(notices), "monitoring": false]
    if let active, permission == "approved" {
      result["monitoring"] = true
      result["minutes"] = active.minutes
      result["selection"] = active.selection.payload
      result["thresholdReached"] = active.reached(on: Date())
    } else if active != nil && permission == "notDetermined" {
      // AuthorizationCenter can report notDetermined on a cold launch. Status must not
      // request authorization just to refresh it, and the person must still be able to stop.
      result["canStop"] = true
    }
    return result
  }

  private static func scheduled(_ plan: Store.Plan) -> Bool {
    let center = DeviceActivityCenter()
    return center.schedule(for: plan.activity) != nil && center.events(for: plan.activity)[Store.event] != nil
  }

  @MainActor private func status(_ store: Store, _ lease: Store.Lease) async throws {
    let notices = await UNUserNotificationCenter.current().notificationSettings()
    try check(store, lease)
    let authorization = AuthorizationCenter.shared.authorizationStatus
    var plan = try store.plan(for: lease)
    if let current = plan {
      if authorization == .denied || (Self.authorization(authorization) == "approved" && !Self.scheduled(current)) {
        try store.replace(nil, for: lease, replacing: current)
        plan = nil
      } else if authorization == .notDetermined && !DeviceActivityCenter().activities.contains(current.activity) {
        plan = nil
      }
    }
    request.complete(Self.snapshot(authorization, notices.authorizationStatus, active: plan))
  }

  @available(iOS 16.0, *)
  @MainActor private func choose(_ store: Store, _ lease: Store.Lease, _ minutes: Int, replacing plan: Store.Plan?) async throws {
    try check(store, lease)
    let authorization = AuthorizationCenter.shared
    do { try await authorization.requestAuthorization(for: .individual) }
    catch {
      if authorization.authorizationStatus == .denied { throw Failure.denied }
      throw error
    }
    try await resume(store, lease)
    guard Self.authorization(authorization.authorizationStatus) == "approved" else { throw Failure.denied }
    let picker = KeeScreenTimePicker(minutes: minutes, replacing: plan != nil) { [weak self] selection in
      guard let self, self.request.alive else { return }
      guard let selection else { self.request.finish("cancelled"); return }
      self.run { try await $0.configure(store, lease, minutes, selection, replacing: plan) }
    }
    request.present(picker.controller())
  }

  @available(iOS 16.0, *)
  @MainActor private func configure(_ store: Store, _ lease: Store.Lease, _ minutes: Int,
    _ selection: FamilyActivitySelection, replacing previous: Store.Plan?) async throws {
    try check(store, lease)
    let plan = try Store.Plan(minutes: minutes, selection: .init(apps: selection.applicationTokens.count,
      categories: selection.categoryTokens.count, domains: selection.webDomainTokens.count))
    let notices = UNUserNotificationCenter.current()
    if await notices.notificationSettings().authorizationStatus == .notDetermined {
      try check(store, lease)
      _ = try? await notices.requestAuthorization(options: [.alert, .sound])
    }
    try await resume(store, lease)
    guard Self.authorization(AuthorizationCenter.shared.authorizationStatus) == "approved" else { throw Failure.denied }
    let center = DeviceActivityCenter()
    let schedule = DeviceActivitySchedule(intervalStart: DateComponents(hour: 0, minute: 0),
      intervalEnd: DateComponents(hour: 23, minute: 59, second: 59), repeats: true)
    let threshold = DateComponents(hour: minutes / 60, minute: minutes % 60)
    let event: DeviceActivityEvent
    if #available(iOS 17.4, *) {
      event = DeviceActivityEvent(applications: selection.applicationTokens, categories: selection.categoryTokens,
        webDomains: selection.webDomainTokens, threshold: threshold, includesPastActivity: false)
    } else {
      event = DeviceActivityEvent(applications: selection.applicationTokens, categories: selection.categoryTokens,
        webDomains: selection.webDomainTokens, threshold: threshold)
    }
    // Keep the old plan until the OS has accepted the replacement. A stale picker must
    // never install a monitor for another account, even if it returns after a sign-in.
    do {
      try center.startMonitoring(plan.activity, during: schedule, events: [Store.event: event])
      guard Self.scheduled(plan) else { throw Failure.monitor }
      try check(store, lease)
      try store.replace(plan, for: lease, replacing: previous)
    } catch {
      Store.stop(plan.activity)
      throw (error as? Failure) ?? Failure.monitor
    }
    try await status(store, lease)
  }
}

@available(iOS 16.0, *)
@MainActor final class KeeScreenTimePicker: NSObject, ObservableObject {
  @Published private var selection = FamilyActivitySelection() {
    didSet {
      navigation?.topViewController?.navigationItem.rightBarButtonItem?.isEnabled =
        !selection.applicationTokens.isEmpty || !selection.categoryTokens.isEmpty || !selection.webDomainTokens.isEmpty
    }
  }
  private let minutes: Int
  private let replacing: Bool
  private var finish: ((FamilyActivitySelection?) -> Void)?
  private weak var navigation: UINavigationController?

  init(minutes: Int, replacing: Bool, finish: @escaping (FamilyActivitySelection?) -> Void) {
    self.minutes = minutes
    self.replacing = replacing
    self.finish = finish
  }

  private struct Picker: View {
    @ObservedObject var owner: KeeScreenTimePicker
    var body: some View {
      FamilyActivityPicker(headerText: "所选 App、类别和网站的使用时间合并计算。允许通知后提醒，否则仅在本机记录是否达标。",
        footerText: "所选项目和使用明细不上传。停用插件、换号或会话到期后停止提醒。", selection: $owner.selection)
    }
  }

  func controller() -> UINavigationController {
    let root = UIHostingController(rootView: Picker(owner: self))
    root.title = "每天 \(minutes) 分钟"
    root.navigationItem.prompt = replacing ? "保存后替换本机当前账号的每日提醒" : "仅在本机监测所选项目"
    root.navigationItem.leftBarButtonItem = UIBarButtonItem(barButtonSystemItem: .cancel, target: self, action: #selector(cancel))
    root.navigationItem.rightBarButtonItem = UIBarButtonItem(title: replacing ? "保存更改" : "启用提醒",
      style: .done, target: self, action: #selector(done))
    root.navigationItem.rightBarButtonItem?.isEnabled = false
    let navigation = UINavigationController(rootViewController: root)
    self.navigation = navigation
    return navigation
  }

  @objc private func cancel() { close(nil) }
  @objc private func done() { close(selection) }

  private func close(_ value: FamilyActivitySelection?) {
    guard let finish else { return }
    self.finish = nil
    navigation?.dismiss(animated: true) { finish(value) }
  }
}
