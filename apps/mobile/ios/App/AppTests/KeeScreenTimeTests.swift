import DeviceActivity
import FamilyControls
import UIKit
import UserNotifications
import XCTest
@testable import App

final class KeeScreenTimeTests: XCTestCase {
  private typealias Store = KeeScreenTimeStore
  private typealias Screen = KeeDeviceScreenTime

  func testDiscoveryRequiresBothTargetsAndAnAccessibleGroup() throws {
    let bridge = KeeDeviceFacilities()
    let embedded = Bundle.main.builtInPlugInsURL?.appendingPathComponent("KeeCoActivity.appex")
    let signing = Bundle.main.object(forInfoDictionaryKey: "KeeCoSigningCapabilities") as? String
    let configured = signing == "ScreenTime/Monitor.entitlements" || signing == "ScreenTime/App.entitlements" || signing == "Health/Simulator.entitlements"
    let installed = embedded.map { FileManager.default.fileExists(atPath: $0.path) } ?? false
    let described = bridge.call("describe", "{}")
    for action in ["screenTime.status", "screenTime.configure", "screenTime.stop"] {
      XCTAssertEqual(described.contains(action), configured && installed)
      XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: action, payload: [:], envelope: ["approved": true]))
    }
    if !installed || !configured { XCTAssertTrue(bridge.call("screenTime.session", "{}").contains("error")) }
    XCTAssertTrue(bridge.call("start", #"{"action":"screenTime.status","input":{"accountScope":"untrusted"}}"#).contains("error"))
  }

  func testSelectionAndMinuteBounds() throws {
    for bad: Any in [0, 1440, -1, 1.2, true, "5", NSNull()] { XCTAssertNil(Screen.minutes(["minutes": bad])) }
    XCTAssertNil(Screen.minutes(["minutes": 15, "accountScope": "forged"]))
    for value in [1, 30, 1439] { XCTAssertEqual(Screen.minutes(["minutes": value]), value) }
    XCTAssertThrowsError(try Store.Plan(minutes: 15, selection: .init(apps: 0, categories: 0, domains: 0))) {
      XCTAssertEqual($0 as? Store.Failure, .empty)
    }
  }

  func testStatusOnlyDisclosesLiveAuthorizedCounts() throws {
    let plan = try Store.Plan(minutes: 35, selection: .init(apps: 1, categories: 2, domains: 0))
    for permission: AuthorizationStatus in [.denied, .notDetermined, .approved] {
      let result = Screen.snapshot(permission, .notDetermined, active: nil)
      XCTAssertEqual(result["monitoring"] as? Bool, false)
      XCTAssertEqual(Set(result.keys), ["authorization", "notification", "monitoring"])
    }
    let cold = Screen.snapshot(.notDetermined, .denied, active: plan)
    XCTAssertEqual(Set(cold.keys), ["authorization", "notification", "monitoring", "canStop"])
    XCTAssertEqual(cold["canStop"] as? Bool, true)
    XCTAssertEqual(Set(Screen.snapshot(.denied, .authorized, active: plan).keys), ["authorization", "notification", "monitoring"])
    let live = Screen.snapshot(.approved, .denied, active: plan)
    XCTAssertEqual(live["monitoring"] as? Bool, true)
    XCTAssertEqual(live["notification"] as? String, "denied")
    XCTAssertEqual(live["minutes"] as? Int, 35)
    XCTAssertEqual(live["selection"] as? [String: Int], ["apps": 1, "categories": 2, "domains": 0])
    XCTAssertEqual(Set(live.keys), ["authorization", "notification", "monitoring", "minutes", "selection", "thresholdReached"])
    if #available(iOS 26.4, *) { XCTAssertEqual(Screen.authorization(.approvedWithDataAccess), "approved") }
  }

  func testOncePerLocalDayAndStaleCallbackIsolation() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    var date = Date()
    var retired = [DeviceActivityName]()
    let app = try Store(root: root, now: { date }, retire: { retired.append($0) })
    let monitor = try Store(root: root, now: { date }, retire: { retired.append($0) })
    let deadline = Int64(date.timeIntervalSince1970 * 1000) + 3 * 86400_000
    let lease = try XCTUnwrap(app.session("A", until: deadline))
    let first = try Store.Plan(minutes: 30, selection: .init(apps: 1, categories: 0, domains: 0))
    try app.replace(first, for: lease, replacing: nil)
    XCTAssertTrue(try monitor.reached(first.activity))
    XCTAssertFalse(try monitor.reached(first.activity))
    XCTAssertTrue(try XCTUnwrap(app.plan(for: lease)).reached(on: date))
    date = date.addingTimeInterval(90000)
    XCTAssertFalse(try XCTUnwrap(app.plan(for: lease)).reached(on: date))
    XCTAssertTrue(try monitor.reached(first.activity))
    let second = try Store.Plan(minutes: 20, selection: .init(apps: 0, categories: 1, domains: 0))
    try app.replace(second, for: lease, replacing: first)
    XCTAssertFalse(try monitor.reached(first.activity))
    XCTAssertThrowsError(try app.replace(nil, for: lease, replacing: first))
    XCTAssertEqual(try app.plan(for: lease), second)
    try app.replace(nil, for: lease, replacing: second)
    XCTAssertFalse(try monitor.reached(second.activity))
    XCTAssertEqual(retired, [first.activity, second.activity])
  }

  func testAccountChangeRevocationAndExpiryWithoutHost() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    var date = Date()
    var retired = [DeviceActivityName]()
    let store = try Store(root: root, now: { date }, retire: { retired.append($0) })
    let deadline = Int64(date.timeIntervalSince1970 * 1000) + 15000
    let a = try XCTUnwrap(store.session("A", until: deadline))
    let plan = try Store.Plan(minutes: 1, selection: .init(apps: 0, categories: 0, domains: 2))
    try store.replace(plan, for: a, replacing: nil)
    XCTAssertEqual(try store.session("A", until: deadline + 1000), a)
    let b = try XCTUnwrap(store.session("B", until: deadline))
    XCTAssertNil(try store.plan(for: b))
    XCTAssertFalse(try store.reached(plan.activity))
    let next = try XCTUnwrap(store.session("A", until: deadline))
    XCTAssertThrowsError(try store.replace(plan, for: a, replacing: nil))
    XCTAssertNotEqual(next, a)
    try store.replace(plan, for: next, replacing: nil)
    try store.session(nil, until: 0)
    XCTAssertFalse(try store.active(plan.activity))
    let current = try XCTUnwrap(store.session("A", until: deadline))
    try store.replace(plan, for: current, replacing: nil)
    date = date.addingTimeInterval(16)
    let monitor = try Store(root: root, now: { date }, retire: { retired.append($0) })
    XCTAssertFalse(try monitor.reached(plan.activity))
    XCTAssertFalse(try monitor.active(plan.activity))
    XCTAssertThrowsError(try store.lease(for: "A"))
    XCTAssertEqual(retired, [plan.activity, plan.activity, plan.activity])
    XCTAssertThrowsError(try store.session("A", until: deadline))
  }

  #if targetEnvironment(simulator)
  @MainActor private func waitFor(_ predicate: () -> Bool, timeout: TimeInterval = 6) -> Bool {
    let limit = Date().addingTimeInterval(timeout)
    while !predicate() && Date() < limit { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
    return predicate()
  }

  @MainActor private func presenter() throws -> UIViewController {
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    return try XCTUnwrap(scene.windows.first { $0.isKeyWindow }?.rootViewController)
  }

  @MainActor func testEmbeddedStatusAndStopConfirmation() throws {
    guard let store = Screen.store else { throw XCTSkip("Requires the isolated embedded KeeCoActivity extension.") }
    let bridge = KeeDeviceFacilities()
    let host = try presenter()
    let owner = "screen-time-fixture"
    let until = Int64(Date().timeIntervalSince1970 * 1000) + 90000
    func call(_ key: String, _ input: [String: Any]) throws -> Any {
      let raw = String(decoding: try JSONSerialization.data(withJSONObject: input), as: UTF8.self)
      let object = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(bridge.call(key, raw).utf8)) as? [String: Any])
      return try XCTUnwrap(object["value"], key)
    }
    defer {
      _ = bridge.call("screenTime.session", "{}")
      _ = bridge.call("close", "{}")
    }
    func start(_ action: String, account: String = "screen-time-fixture", input: [String: Any] = [:]) throws -> Int {
      try XCTUnwrap(call("start", ["action": "screenTime." + action, "input": input, "accountScope": account, "approved": true]) as? Int)
    }
    func result(_ id: Int) throws -> [String: Any] {
      defer { _ = try? call("release", ["id": id]) }
      var response = [String: Any]()
      XCTAssertTrue(waitFor {
        response = (try? call("poll", ["id": id]) as? [String: Any]) ?? [:]
        return response["status"] as? String != "pending"
      })
      return response
    }
    _ = try call("screenTime.session", ["accountScope": owner, "expiresAt": until])
    XCTAssertEqual(try result(start("status", account: "other"))["code"] as? String, Store.Failure.expired.rawValue)
    for action in ["status", "stop"] {
      let data = try XCTUnwrap(result(start(action))["data"] as? [String: Any])
      XCTAssertEqual(data["monitoring"] as? Bool, false)
      XCTAssertEqual(Set(data.keys), ["authorization", "notification", "monitoring"])
      XCTAssertNil(host.presentedViewController)
    }
    XCTAssertEqual(try result(start("configure", input: ["minutes": 1440]))["code"] as? String, "invalid_request")
    let lease = try store.lease(for: XCTUnwrap(KeeDeviceSchedule.scope(owner)))
    // Exercise the native stop confirmation against only a local record. It is never
    // reported as an active OS schedule or treated as proof of system authorization.
    let plan = try Store.Plan(minutes: 30, selection: .init(apps: 0, categories: 1, domains: 0))
    try store.replace(plan, for: lease, replacing: nil)
    for accept in [false, true] {
      let id = try start("stop")
      XCTAssertTrue(waitFor { host.presentedViewController.map { !$0.isBeingPresented } == true })
      let review = try XCTUnwrap(host.presentedViewController as? KeeDeviceConfirm)
      XCTAssertTrue(review.message.contains("屏幕使用时间"))
      (accept ? review.accept : review.cancel).sendActions(for: .touchUpInside)
      let reply = try result(id)
      XCTAssertEqual(reply["status"] as? String, accept ? "completed" : "cancelled")
      if !accept { XCTAssertEqual(try store.plan(for: lease), plan) }
      else {
        let data = try XCTUnwrap(reply["data"] as? [String: Any])
        XCTAssertEqual(data["monitoring"] as? Bool, false)
        XCTAssertNil(data["canStop"])
      }
    }
    XCTAssertNil(try store.plan(for: lease))
    _ = try call("screenTime.session", ["accountScope": "next", "expiresAt": until])
    XCTAssertThrowsError(try store.plan(for: lease))
    _ = try call("screenTime.session", [:])
    XCTAssertEqual(try result(start("status", account: "next"))["code"] as? String, Store.Failure.expired.rawValue)
  }

  @MainActor func testNativePickerCancellation() throws {
    guard #available(iOS 16.0, *), Screen.store != nil else { throw XCTSkip("Requires the isolated embedded KeeCoActivity extension.") }
    let host = try presenter()
    var cancelled = false
    let navigation = KeeScreenTimePicker(minutes: 30, replacing: true) { cancelled = $0 == nil }.controller()
    host.present(navigation, animated: true)
    XCTAssertTrue(waitFor { navigation.viewIfLoaded?.window != nil && !navigation.isBeingPresented })
    let top = try XCTUnwrap(navigation.topViewController)
    XCTAssertEqual(top.title, "每天 30 分钟")
    XCTAssertTrue(top.navigationItem.prompt?.contains("替换") == true)
    XCTAssertEqual(top.navigationItem.rightBarButtonItem?.title, "保存更改")
    XCTAssertFalse(try XCTUnwrap(top.navigationItem.rightBarButtonItem).isEnabled)
    let button = try XCTUnwrap(navigation.topViewController?.navigationItem.leftBarButtonItem)
    UIApplication.shared.sendAction(try XCTUnwrap(button.action), to: button.target, from: button, for: nil)
    XCTAssertTrue(waitFor { cancelled && host.presentedViewController == nil })
  }

  @MainActor func testUnauthenticatedSimulatorCannotInstallAMonitor() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["SIMULATOR_DEVICE_NAME"]?.hasPrefix("KeeCo-Native-") == true
      && ProcessInfo.processInfo.environment["KEECO_EXTERNAL_TOUCH"] == "1",
      "Use a disposable simulator and decline the real system request.")
    guard #available(iOS 16.0, *), let store = Screen.store else {
      throw XCTSkip("Requires the isolated embedded KeeCoActivity extension.")
    }
    let host = try presenter()
    let bridge = KeeDeviceFacilities()
    let until = Int64(Date().timeIntervalSince1970 * 1000) + 90000
    let input = #"{"accountScope":"isolated","expiresAt":\#(until)}"#
    XCTAssertFalse(bridge.call("screenTime.session", input).contains("error"))
    defer {
      _ = bridge.call("screenTime.session", "{}")
      _ = bridge.call("close", "{}")
    }
    let lease = try store.lease(for: XCTUnwrap(KeeDeviceSchedule.scope("isolated")))
    let start = #"{"action":"screenTime.configure","accountScope":"isolated","input":{"minutes":30}}"#
    XCTAssertFalse(bridge.call("start", start).contains("error"))
    let poll = { bridge.call("poll", #"{"id":1}"#) }
    let finished = waitFor({ !poll().contains("pending") || host.presentedViewController != nil }, timeout: 90)
    XCTAssertTrue(finished)
    XCTAssertFalse(host.presentedViewController is KeeDeviceConfirm)
    if let navigation = host.presentedViewController as? UINavigationController {
      let button = try XCTUnwrap(navigation.topViewController?.navigationItem.leftBarButtonItem)
      UIApplication.shared.sendAction(try XCTUnwrap(button.action), to: button.target, from: button, for: nil)
      XCTAssertTrue(waitFor { poll().contains("cancelled") })
    } else {
      let response = poll()
      XCTAssertTrue(response.contains("screen_time_unavailable") || response.contains("permission_denied") || response.contains("cancelled"))
      let proof = XCTAttachment(string: response)
      proof.name = "screen-time-authorization-result"
      proof.lifetime = .keepAlways
      add(proof)
    }
    XCTAssertNil(try store.plan(for: lease))
  }

  @MainActor func testIsolatedSystemRegistrationAndStop() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["SIMULATOR_DEVICE_NAME"]?.hasPrefix("KeeCo-Native-") == true
      && ProcessInfo.processInfo.environment["KEECO_EXTERNAL_TOUCH"] == "1",
      "Use a disposable simulator, choose one test category and decline notifications.")
    guard let store = Screen.store else { throw XCTSkip("Requires the isolated embedded KeeCoActivity extension.") }
    let bridge = KeeDeviceFacilities()
    let host = try presenter()
    let until = Int64(Date().timeIntervalSince1970 * 1000) + 240000
    let input = #"{"accountScope":"isolated","expiresAt":\#(until)}"#
    XCTAssertFalse(bridge.call("screenTime.session", input).contains("error"))
    defer {
      _ = bridge.call("screenTime.session", "{}")
      _ = bridge.call("close", "{}")
    }
    let lease = try store.lease(for: XCTUnwrap(KeeDeviceSchedule.scope("isolated")))
    let start = #"{"action":"screenTime.configure","accountScope":"isolated","input":{"minutes":30}}"#
    XCTAssertFalse(bridge.call("start", start).contains("error"))
    let poll = { bridge.call("poll", #"{"id":1}"#) }
    XCTAssertTrue(waitFor({ !poll().contains("pending") }, timeout: 210))
    XCTAssertFalse(host.presentedViewController is KeeDeviceConfirm)
    let response = poll()
    XCTAssertTrue(response.contains("completed"), response)
    let plan = try XCTUnwrap(store.plan(for: lease))
    XCTAssertTrue(DeviceActivityCenter().activities.contains(plan.activity))
    XCTAssertEqual(try XCTUnwrap(DeviceActivityCenter().events(for: plan.activity)[Store.event]).threshold.minute, 30)
    let proof = XCTAttachment(string: response)
    proof.name = "screen-time-registration-result"
    proof.lifetime = .keepAlways
    add(proof)
    _ = bridge.call("release", #"{"id":1}"#)
    let stop = #"{"action":"screenTime.stop","accountScope":"isolated","input":{}}"#
    XCTAssertFalse(bridge.call("start", stop).contains("error"))
    XCTAssertTrue(waitFor { host.presentedViewController.map { !$0.isBeingPresented } == true })
    let review = try XCTUnwrap(host.presentedViewController as? KeeDeviceConfirm)
    review.accept.sendActions(for: .touchUpInside)
    XCTAssertTrue(waitFor { bridge.call("poll", #"{"id":2}"#).contains("completed") })
    XCTAssertNil(try store.plan(for: lease))
    XCTAssertFalse(DeviceActivityCenter().activities.contains(plan.activity))
  }

  @MainActor func testIsolatedReplacementAndLeaseInvalidation() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["SIMULATOR_DEVICE_NAME"]?.hasPrefix("KeeCo-Native-") == true
      && ProcessInfo.processInfo.environment["KEECO_EXTERNAL_TOUCH"] == "1",
      "On an authorized disposable simulator, choose a category, cancel the next edit, then save two more selections.")
    guard let store = Screen.store else { throw XCTSkip("Requires the isolated embedded KeeCoActivity extension.") }
    let bridge = KeeDeviceFacilities()
    let center = DeviceActivityCenter()
    let host = try presenter()
    func bind(_ owner: String, lifetime: Int64 = 300000) throws -> Store.Lease {
      let until = Int64(Date().timeIntervalSince1970 * 1000) + lifetime
      let input = #"{"accountScope":"\#(owner)","expiresAt":\#(until)}"#
      XCTAssertFalse(bridge.call("screenTime.session", input).contains("error"))
      return try store.lease(for: XCTUnwrap(KeeDeviceSchedule.scope(owner)))
    }
    defer {
      _ = bridge.call("screenTime.session", "{}")
      _ = bridge.call("close", "{}")
    }
    func choose(_ owner: String, id: Int, minutes: Int, cancel: Bool = false) throws {
      let input = #"{"action":"screenTime.configure","accountScope":"\#(owner)","input":{"minutes":\#(minutes)}}"#
      XCTAssertFalse(bridge.call("start", input).contains("error"))
      let job = #"{"id":\#(id)}"#
      defer { _ = bridge.call("release", job) }
      XCTAssertTrue(waitFor({ !bridge.call("poll", job).contains("pending") }, timeout: 120))
      XCTAssertFalse(host.presentedViewController is KeeDeviceConfirm)
      let response = bridge.call("poll", job)
      XCTAssertTrue(response.contains(cancel ? "cancelled" : "completed"), response)
      let proof = XCTAttachment(string: response)
      proof.name = "screen-time-selection-\(id)"
      proof.lifetime = .keepAlways
      add(proof)
    }
    let first = try bind("first")
    try choose("first", id: 1, minutes: 30)
    let original = try XCTUnwrap(store.plan(for: first))
    try choose("first", id: 2, minutes: 45, cancel: true)
    XCTAssertEqual(try store.plan(for: first), original)
    XCTAssertTrue(center.activities.contains(original.activity))
    try choose("first", id: 3, minutes: 45)
    let edited = try XCTUnwrap(store.plan(for: first))
    XCTAssertEqual(edited.minutes, 45)
    XCTAssertFalse(center.activities.contains(original.activity))
    XCTAssertTrue(center.activities.contains(edited.activity))
    let next = try bind("next")
    XCTAssertThrowsError(try store.plan(for: first))
    XCTAssertNil(try store.plan(for: next))
    XCTAssertFalse(center.activities.contains(edited.activity))
    try choose("next", id: 4, minutes: 1)
    let last = try XCTUnwrap(store.plan(for: next))
    XCTAssertTrue(center.activities.contains(last.activity))
    if ProcessInfo.processInfo.environment["KEECO_WAIT_FOR_ACTIVITY"] == "1" {
      let reached = waitFor({ (try? store.plan(for: next)?.reached(on: Date())) == true }, timeout: 100)
      let proof = XCTAttachment(string: reached ? "Received threshold callback" : "No threshold callback observed")
      proof.name = "screen-time-threshold-observation"
      proof.lifetime = .keepAlways
      add(proof)
    }
    XCTAssertEqual(try bind("next", lifetime: 2000), next)
    XCTAssertTrue(waitFor { !center.activities.contains(last.activity) })
    XCTAssertThrowsError(try store.plan(for: next))
  }
  #endif
}
