import UIKit
import UserNotifications
import XCTest
@testable import App

final class KeeDialerTests: XCTestCase {
  private typealias Dialer = KeeDeviceDialer

  func testNormalPackageNeverOffersDialerOrCarrierMessaging() {
    let bridge = KeeDeviceFacilities()
    let capabilities = bridge.call("describe", "{}")
    XCTAssertFalse(capabilities.contains("dialerSession"))
    XCTAssertFalse(capabilities.contains("carrierMessaging"))
    for action in Dialer.actions {
      XCTAssertFalse(capabilities.contains(action))
      XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: action, payload: [:], envelope: ["approved": true]))
    }
    XCTAssertTrue(bridge.call("dialer.session", "{}").contains("error"))
    XCTAssertTrue(bridge.call("start", #"{"action":"dialer.call","input":{"number":"+12025550128"}}"#).contains("error"))
  }

  func testLinesAndNumberBounds() {
    let service = UUID()
    let rejected = ["000", "112", "+911", "123456", "++12025550128", "12025550128#", "*1234567",
      "12025550128\n", "+12025550128;34", "١٢٣٤٥٦٧", "1234567890123456", "1234567,34"]
    for candidate in rejected { XCTAssertFalse(Dialer.validNumber(candidate, minimum: 7)) }
    for candidate in ["1234567", "+12025550128", "+123456789012345"] {
      XCTAssertTrue(Dialer.validNumber(candidate, minimum: 7))
    }
    let lines: [Dialer.Line] = [
      .init(id: service, label: "x"), .init(id: service, label: "y"), .init(id: UUID(), label: "   "),
      .init(id: UUID(), label: " Work "), .init(id: UUID(), label: "A\u{202e}B"),
      .init(id: UUID(), label: "Test\nline"), .init(id: UUID(), label: String(repeating: "😀", count: 41))
    ]
    let safe = Dialer.selectable(lines)
    XCTAssertEqual(safe.map(\.label), ["蜂窝线路 1", "Work", "蜂窝线路 3", "蜂窝线路 4", "蜂窝线路 5"])
    XCTAssertFalse(safe.contains { $0.id == service })
    let duplicate = Dialer.selectable([.init(id: UUID(), label: "A"), .init(id: UUID(), label: "A"),
      .init(id: UUID(), label: "蜂窝线路 1"), .init(id: UUID(), label: "  ")])
    XCTAssertEqual(Set(duplicate.map(\.label)).count, 4)
    XCTAssertEqual(duplicate[2].label, "蜂窝线路 1")
  }

  func testHistoryRangePrivacySortingAndLimits() throws {
    let end = Date(), start = end.addingTimeInterval(-30 * 86400)
    let sample = (0..<55).map { number in
      Dialer.Recent(id: UUID(), date: end.addingTimeInterval(TimeInterval(-number)),
        number: number == 1 ? "+12025550128" : "name@example.invalid", incoming: number == 0,
        status: number == 0 ? "missed" : "connected", duration: number == 0 ? -1 : 32_000_000)
    }
    var rows = Array(sample.reversed())
    rows.append(sample[0])
    rows.append(.init(id: UUID(), date: end.addingTimeInterval(500), number: nil, incoming: false, status: "unknown", duration: 8))
    rows.append(.init(id: UUID(), date: start.addingTimeInterval(-1), number: nil, incoming: false, status: "unknown", duration: 8))
    let result = Dialer.calls(rows, from: start, through: end)
    XCTAssertEqual(result["truncated"] as? Bool, true)
    let data = try XCTUnwrap(result["calls"] as? [[String: Any]])
    XCTAssertEqual(data.count, 50)
    XCTAssertEqual(Set(data.compactMap { $0["ref"] as? String }).count, 50)
    XCTAssertEqual(data.first?["ref"] as? String, sample[0].id.uuidString.lowercased())
    XCTAssertEqual(data.first?["direction"] as? String, "incoming")
    XCTAssertEqual(data.first?["status"] as? String, "missed")
    XCTAssertNil(data.first?["number"])
    XCTAssertEqual(data.first?["durationSeconds"] as? Int, 0)
    XCTAssertEqual(data[1]["durationSeconds"] as? Int, 31536000)
    XCTAssertEqual(data[1]["number"] as? String, "+12025550128")
    XCTAssertEqual(data[1]["direction"] as? String, "outgoing")
    XCTAssertEqual(Set(data[1].keys), ["ref", "at", "number", "direction", "status", "durationSeconds"])
    let outside = Dialer.calls(Array(rows.suffix(2)), from: start, through: end)
    XCTAssertEqual((outside["calls"] as? [[String: Any]])?.count, 0)
  }

  func testOnlyTodaysLiveScreenTimeNoticeCanAppearInForeground() throws {
    var now = Date()
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let store = try KeeScreenTimeStore(root: root, now: { now }, retire: { _ in })
    let deadline = Int64(now.timeIntervalSince1970 * 1000) + 172800000
    let lease = try XCTUnwrap(store.session("isolated", until: deadline))
    let plan = try KeeScreenTimeStore.Plan(minutes: 10, selection: .init(apps: 1, categories: 0, domains: 0))
    try store.replace(plan, for: lease, replacing: nil)
    let identifier = plan.activity.rawValue
    func shown(_ id: String) -> Bool { AppDelegate.presentation(for: id, screenTime: store).contains(.banner) }
    XCTAssertFalse(shown(identifier))
    XCTAssertTrue(try store.reached(plan.activity))
    XCTAssertTrue(shown(identifier))
    XCTAssertTrue(shown("keeco.todo.fixture"))
    XCTAssertTrue(shown("keeco.device.fixture"))
    XCTAssertFalse(shown(identifier + "-other"))
    XCTAssertFalse(shown("other"))
    now = now.addingTimeInterval(90000)
    XCTAssertFalse(shown(identifier))
    XCTAssertTrue(try store.reached(plan.activity))
    XCTAssertTrue(shown(identifier))
    _ = try store.session("another", until: deadline)
    XCTAssertFalse(shown(identifier))
  }

  #if KEECO_NATIVE_TEST_HOST && targetEnvironment(simulator)
  @MainActor func testApprovalScopeAndButtonsUseLegibleColors() throws {
    let hint = "确认后可能直接呼出并产生通话费用。"
    let review = KeeDeviceReview("+12025550128", symbol: "phone", action: "确认拨打", hint: hint)
    let dialog = KeeDeviceConfirm("拨打蜂窝电话", review) { _ in }
    dialog.loadViewIfNeeded()
    func label(in view: UIView) -> UILabel? {
      if let label = view as? UILabel, label.text == hint { return label }
      return view.subviews.compactMap { label(in: $0) }.first
    }
    let copy = try XCTUnwrap(label(in: dialog.view))
    XCTAssertTrue(copy.adjustsFontForContentSizeCategory)
    for style: UIUserInterfaceStyle in [.light, .dark] {
      let traits = UITraitCollection(userInterfaceStyle: style)
      XCTAssertEqual(copy.textColor.resolvedColor(with: traits), UIColor.label.resolvedColor(with: traits))
      XCTAssertEqual(dialog.cancel.configuration?.baseForegroundColor?.resolvedColor(with: traits),
        UIColor.label.resolvedColor(with: traits))
      XCTAssertEqual(dialog.accept.configuration?.baseForegroundColor?.resolvedColor(with: traits), UIColor.white)
    }
  }

  @MainActor func testSystemShortcutOnlyOpensAFixedPage() throws {
    let original = UIApplication.shared.shortcutItems
    defer { UIApplication.shared.shortcutItems = original }
    let navigation = KeeSystemNavigation()
    defer { navigation.clear() }
    let key = try XCTUnwrap(KeeDeviceSchedule.scope("test-session"))
    let next = try XCTUnwrap(KeeDeviceSchedule.scope("next-session"))
    let until = Int64(Date().timeIntervalSince1970 * 1000) + 90_000
    let shortcut = UIApplicationShortcutItem(type: KeeSystemNavigation.dialerShortcut, localizedTitle: "蜂窝拨号",
      localizedSubtitle: nil, icon: nil, userInfo: ["lease": key as NSString])
    XCTAssertFalse(navigation.accept(shortcut))
    navigation.bindDialer(key: key, until: until) { true }
    XCTAssertFalse(navigation.accept(shortcut))
    navigation.refreshDialer(enabled: true)
    XCTAssertFalse(navigation.accept(shortcut))
    XCTAssertFalse(navigation.accept(shortcut, cold: true))
    navigation.bindDialer(key: next, until: until) { true }
    XCTAssertFalse(navigation.accept(shortcut))
    var active = true
    navigation.bindDialer(key: key, until: until) { active }
    XCTAssertEqual(UIApplication.shared.shortcutItems?.last?.type, KeeSystemNavigation.dialerShortcut)
    XCTAssertTrue(navigation.accept(shortcut))
    XCTAssertEqual(KeeSystemNavigation.Destination.dialer.key, "dialer")
    let injected = UIApplicationShortcutItem(type: KeeSystemNavigation.dialerShortcut, localizedTitle: "x",
      localizedSubtitle: nil, icon: nil, userInfo: ["lease": key as NSString, "number": "+12025550128" as NSString])
    XCTAssertFalse(navigation.accept(injected))
    active = false
    XCTAssertFalse(navigation.accept(shortcut))
    navigation.bindDialer(key: nil)
    XCTAssertFalse(navigation.accept(shortcut))
    XCTAssertFalse(UIApplication.shared.shortcutItems?.contains(where: { $0.type == KeeSystemNavigation.dialerShortcut }) == true)
    navigation.refreshDialer(enabled: false)
    XCTAssertFalse(navigation.accept(shortcut))
  }

  @MainActor private final class Harness {
    var services = [Dialer.Line(id: UUID(), label: "测试线路 A")]
    var requested = [(String, Dialer.Line?)]()
    var settingsOpened = 0
    var read = 0
    var reject = false
    lazy var bridge = KeeDeviceFacilities(testDialer: Dialer.Gateway(
      lines: { [unowned self] in services },
      settings: { [unowned self] in settingsOpened += 1; return !reject },
      call: { [unowned self] number, line in
        if reject { throw NSError(domain: "test-call", code: -1) }
        requested.append((number, line))
      },
      history: { [unowned self] _, date in
        read += 1
        if reject { throw NSError(domain: "test-history", code: -1) }
        return [.init(id: UUID(), date: date, number: "+12025550128", incoming: true, status: "missed", duration: 0)]
      }
    ))

    func call(_ op: String, _ input: [String: Any]) throws -> Any {
      let raw = String(decoding: try JSONSerialization.data(withJSONObject: input), as: UTF8.self)
      let object = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(bridge.call(op, raw).utf8)) as? [String: Any])
      return try XCTUnwrap(object["value"], op)
    }

    func bind(_ owner: String = "isolated", duration: Int64 = 90000) throws {
      _ = try call("dialer.session", ["accountScope": owner, "expiresAt": Int64(Date().timeIntervalSince1970 * 1000) + duration])
    }

    func start(_ action: String, _ input: [String: Any] = [:], owner: String = "isolated") throws -> Int {
      try XCTUnwrap(call("start", ["action": "dialer." + action, "accountScope": owner, "approved": true, "input": input]) as? Int)
    }

    func wait(_ ready: () -> Bool) {
      let limit = Date().addingTimeInterval(8)
      while !ready() && Date() < limit { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
      XCTAssertTrue(ready())
    }

    func confirm() throws -> KeeDeviceConfirm {
      let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
      let host = try XCTUnwrap(scene.windows.first { $0.isKeyWindow }?.rootViewController)
      wait { host.presentedViewController.map { !$0.isBeingPresented } == true }
      return try XCTUnwrap(host.presentedViewController as? KeeDeviceConfirm)
    }

    func result(_ id: Int) -> [String: Any] {
      defer { _ = try? call("release", ["id": id]) }
      var result = [String: Any]()
      wait {
        result = (try? call("poll", ["id": id]) as? [String: Any]) ?? [:]
        return result["status"] as? String != "pending"
      }
      return result
    }
  }

  @MainActor func testSyntheticDialerApprovalsAndRevalidation() throws {
    let harness = Harness()
    defer { _ = harness.bridge.call("close", "{}") }
    let described = try XCTUnwrap(harness.call("describe", [:]) as? [String: Any])
    XCTAssertEqual(described["dialerSession"] as? Bool, true)
    XCTAssertTrue(Dialer.actions.allSatisfy { (described["actions"] as? [String])?.contains($0) == true })
    try harness.bind()
    let number = "+12025550128", id = harness.services[0].id
    let payload = ["number": number, "line": id.uuidString.lowercased()]
    let settings = try harness.result(harness.start("settings"))
    XCTAssertEqual(settings["status"] as? String, "opened")
    XCTAssertEqual(harness.settingsOpened, 1)
    for n in 1...17 { harness.services.append(.init(id: UUID(), label: "测试线路 \(n)")) }
    let lines = try XCTUnwrap(harness.result(harness.start("status"))["data"] as? [String: Any])
    XCTAssertEqual((lines["lines"] as? [[String: String]])?.count, 16)
    XCTAssertEqual(lines["truncated"] as? Bool, true)
    let stale = try harness.start("call", payload)
    let review = try harness.confirm()
    XCTAssertTrue(review.message.contains(number))
    XCTAssertTrue(review.message.contains("测试线路 A"))
    XCTAssertTrue(harness.requested.isEmpty)
    harness.services[0] = .init(id: id, label: "测试线路 B")
    review.accept.sendActions(for: .touchUpInside)
    XCTAssertEqual(harness.result(stale)["code"] as? String, Dialer.Failure.line.rawValue)
    XCTAssertTrue(harness.requested.isEmpty)
    let cancelled = try harness.start("call", payload)
    try harness.confirm().cancel.sendActions(for: .touchUpInside)
    XCTAssertEqual(harness.result(cancelled)["status"] as? String, "cancelled")
    XCTAssertTrue(harness.requested.isEmpty)
    let approved = try harness.start("call", payload)
    try harness.confirm().accept.sendActions(for: .touchUpInside)
    XCTAssertEqual(harness.result(approved)["status"] as? String, "opened")
    XCTAssertEqual(harness.requested.count, 1)
    XCTAssertEqual(harness.requested.first?.0, number)
    XCTAssertEqual(harness.requested.first?.1?.label, "测试线路 B")
  }

  @MainActor func testSyntheticHistoryAndFailureEvidence() throws {
    let harness = Harness()
    defer { _ = harness.bridge.call("close", "{}") }
    try harness.bind()
    let history = try harness.start("history")
    let dialog = try harness.confirm()
    XCTAssertTrue(dialog.message.contains("近 30 天"))
    XCTAssertTrue(dialog.message.contains("最近 50 条"))
    XCTAssertEqual(harness.read, 0)
    dialog.accept.sendActions(for: .touchUpInside)
    let data = try XCTUnwrap(harness.result(history)["data"] as? [String: Any])
    XCTAssertEqual((data["calls"] as? [[String: Any]])?.count, 1)
    harness.reject = true
    let refused = try harness.start("history")
    try harness.confirm().accept.sendActions(for: .touchUpInside)
    XCTAssertEqual(harness.result(refused)["code"] as? String, Dialer.Failure.history.rawValue)
    let call = try harness.start("call", ["number": "+12025550128"])
    try harness.confirm().accept.sendActions(for: .touchUpInside)
    XCTAssertEqual(harness.result(call)["code"] as? String, Dialer.Failure.call.rawValue)
    XCTAssertTrue(harness.requested.isEmpty)
    XCTAssertEqual(try harness.result(harness.start("settings"))["code"] as? String, Dialer.Failure.unavailable.rawValue)
  }

  @MainActor func testDialerRevocationExpiryAndRejectingEnvelopes() throws {
    let harness = Harness()
    defer { _ = harness.bridge.call("close", "{}") }
    let expired = Dialer.Failure.expired.rawValue
    XCTAssertEqual(try harness.result(harness.start("status"))["code"] as? String, expired)
    try harness.bind()
    XCTAssertEqual(try harness.result(harness.start("status", owner: "other"))["code"] as? String, expired)
    XCTAssertEqual(try harness.result(harness.start("history", ["accountScope": "untrusted"]))["code"] as? String, "invalid_request")
    XCTAssertEqual(try harness.result(harness.start("call", ["number": "112"]))["code"] as? String, "invalid_request")
    XCTAssertEqual(try harness.result(harness.start("call", ["number": "+12025550128", "line": UUID().uuidString]))["code"] as? String,
      Dialer.Failure.line.rawValue)
    let old = try harness.start("call", ["number": "+12025550128"])
    let prompt = try harness.confirm()
    try harness.bind("next")
    try harness.bind()
    harness.wait { prompt.viewIfLoaded?.window == nil }
    XCTAssertEqual(harness.result(old)["code"] as? String, expired)
    XCTAssertTrue(harness.requested.isEmpty)
    let pending = try harness.start("history")
    let review = try harness.confirm()
    try harness.bind(duration: 150)
    harness.wait { (try? harness.call("poll", ["id": pending]) as? [String: Any])?["code"] as? String == expired }
    harness.wait { review.viewIfLoaded?.window == nil }
    XCTAssertEqual(harness.result(pending)["code"] as? String, expired)
    XCTAssertEqual(harness.read, 0)
    try harness.bind()
    XCTAssertTrue(harness.bridge.call("dialer.session", #"{"accountScope":"invalid"}"#).contains("error"))
    XCTAssertEqual(try harness.result(harness.start("status"))["code"] as? String, expired)
  }
  #endif
}
