import CoreLocation
import NetworkExtension
import UIKit
import XCTest
@testable import App

final class KeeWiFiTests: XCTestCase {
  func testNameDisclosureRequiresExistingPrecisePermission() {
    for status: CLAuthorizationStatus in [.authorizedWhenInUse, .authorizedAlways, .denied, .notDetermined, .restricted] {
      XCTAssertFalse(KeeDeviceWiFi.mayDiscloseName(status, .reducedAccuracy))
      XCTAssertEqual(KeeDeviceWiFi.mayDiscloseName(status, .fullAccuracy),
        status == .authorizedAlways || status == .authorizedWhenInUse)
    }
    XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: "wifi.read", payload: [:], envelope: ["approved": true]))
  }

  #if KEECO_NATIVE_TEST_HOST && targetEnvironment(simulator)
  @MainActor private final class Harness {
    nonisolated static let sample = "Studio Lab"
    nonisolated static let secret = "sample-secret"
    var attempts = 0
    var applied: ((Error?) -> Void)?
    var network: (String?, NEHotspotNetworkSecurityType) = (sample, .personal)
    var reads = 0
    var delay = false
    var delayed: ((String?, NEHotspotNetworkSecurityType) -> Void)?
    lazy var bridge = KeeDeviceFacilities(testWiFi: .init(
      apply: { [unowned self] configuration, reply in
        attempts += 1
        XCTAssertTrue(configuration.joinOnce)
        XCTAssertEqual(configuration.ssid, Self.sample)
        XCTAssertFalse(configuration.hidden)
        applied = reply
      }, current: { [unowned self] reply in
        reads += 1
        if delay { delayed = reply } else { reply(network.0, network.1) }
      }))

    func call(_ op: String, _ input: [String: Any]) throws -> Any {
      let raw = String(decoding: try JSONSerialization.data(withJSONObject: input), as: UTF8.self)
      let response = bridge.call(op, raw)
      XCTAssertFalse(response.contains(Self.sample))
      XCTAssertFalse(response.contains(Self.secret))
      let reply = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(response.utf8)) as? [String: Any])
      return try XCTUnwrap(reply["value"], op)
    }

    func bind(_ account: String = "fixture", for duration: Int64 = 60_000) throws {
      _ = try call("wifiNetwork.session", ["accountScope": account, "expiresAt": Int64(Date().timeIntervalSince1970 * 1000) + duration])
    }
    func start(_ action: String = "join", account: String = "fixture") throws -> Int {
      try XCTUnwrap(call("start", ["action": "wifiNetwork." + action, "input": [:], "accountScope": account, "personal": true]) as? Int)
    }
    func wait(_ ready: () -> Bool, file: StaticString = #filePath, line: UInt = #line) {
      let limit = Date().addingTimeInterval(8)
      while !ready() && Date() < limit { RunLoop.main.run(until: Date().addingTimeInterval(0.04)) }
      XCTAssertTrue(ready(), file: file, line: line)
    }
    func result(_ id: Int, release: Bool = true) -> [String: Any] {
      var result = [String: Any]()
      wait {
        result = (try? call("poll", ["id": id]) as? [String: Any]) ?? [:]
        return result["status"] as? String != "pending"
      }
      if release { _ = try? call("release", ["id": id]) }
      return result
    }
    func prompt() throws -> KeeDeviceConfirm {
      let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
      let host = try XCTUnwrap(scene.windows.first { $0.isKeyWindow }?.rootViewController)
      wait { host.presentedViewController.map { !$0.isBeingPresented } == true }
      return try XCTUnwrap(host.presentedViewController as? KeeDeviceConfirm)
    }
    func fill(_ prompt: KeeDeviceConfirm, _ name: String = sample, _ password: String = secret) throws {
      let editor = try XCTUnwrap(prompt.wifi)
      editor.name.text = name
      editor.password.text = password
      editor.password.sendActions(for: .editingChanged)
    }
    func submit() throws -> Int {
      applied = nil
      let id = try start()
      let form = try prompt()
      try fill(form)
      form.accept.sendActions(for: .touchUpInside)
      wait { applied != nil }
      XCTAssertNil(form.wifi?.configuration)
      XCTAssertTrue(form.wifi?.name.text?.isEmpty == true)
      XCTAssertTrue(form.wifi?.password.text?.isEmpty == true)
      return id
    }
    func close() { _ = bridge.call("close", "{}") }
  }

  @MainActor func testNoJoinWithoutEntitlementsAndStatusNeedsNoLocation() throws {
    let h = Harness()
    h.bridge = KeeDeviceFacilities()
    defer { h.close() }
    let manager = CLLocationManager()
    let before = manager.authorizationStatus
    let caps = try XCTUnwrap(h.call("describe", [:]) as? [String: Any])
    XCTAssertEqual(caps["wifiNetworkSession"] as? Bool, true)
    let actions = try XCTUnwrap(caps["actions"] as? [String])
    XCTAssertFalse(actions.contains("wifi.read"))
    XCTAssertFalse(actions.contains("wifiNetwork.join"))
    XCTAssertTrue(actions.contains("wifiNetwork.status"))
    XCTAssertNil(KeeDeviceWiFi.installed())
    try h.bind()
    XCTAssertTrue(h.bridge.call("start", #"{"action":"wifiNetwork.join","accountScope":"fixture","personal":true,"input":{}}"#).contains("error"))
    let id = try h.start("status")
    let data = try XCTUnwrap(h.result(id, release: false)["data"] as? [String: Any])
    XCTAssertEqual(Set(data.keys), ["connected", "canJoin"])
    XCTAssertEqual(data["canJoin"] as? Bool, false)
    XCTAssertTrue(data["connected"] is Bool || data["connected"] is NSNull)
    XCTAssertEqual(manager.authorizationStatus, before)
    try h.bind("other")
    XCTAssertEqual(h.result(id)["code"] as? String, "wifi_session_expired")
  }

  @MainActor func testEditorRejectsUntrustedInputsAndClearsOnCancel() throws {
    let h = Harness()
    defer { h.close() }
    try h.bind()
    for extra in [["personal": 1], ["personal": false], ["accountScope": NSNull()], ["approved": true],
      ["network": "example"], ["input": ["ssid": "example"]], ["input": ["password": "x"]]] as [[String: Any]] {
      var raw: [String: Any] = ["action": "wifiNetwork.join", "accountScope": "fixture", "personal": true, "input": [:]]
      raw.merge(extra) { _, value in value }
      let json = String(decoding: try JSONSerialization.data(withJSONObject: raw), as: UTF8.self)
      XCTAssertTrue(h.bridge.call("start", json).contains("error"))
    }
    let id = try h.start()
    let form = try h.prompt(), fields = try XCTUnwrap(form.wifi)
    XCTAssertTrue(fields.password.isSecureTextEntry)
    XCTAssertTrue(KeeWiFiEditor.isEditing)
    XCTAssertFalse(form.accept.isEnabled)
    for invalid in ["", "   ", "name\n", "a\u{202e}b", String(repeating: "中", count: 11)] {
      XCTAssertFalse(KeeWiFiEditor.valid(invalid, Harness.secret))
    }
    for invalid in ["", "        ", "1234567", "12345678\n", "12345678中", String(repeating: "1", count: 64)] {
      XCTAssertFalse(KeeWiFiEditor.valid("example", invalid))
    }
    try h.fill(form, String(repeating: "x", count: 32), String(repeating: "x", count: 63))
    XCTAssertTrue(form.accept.isEnabled)
    try h.fill(form)
    XCTAssertTrue(form.accept.isEnabled)
    XCTAssertFalse(form.message.contains(Harness.secret))
    XCTAssertFalse(form.message.contains(Harness.sample))
    let window = try XCTUnwrap(form.view.window)
    window.layoutIfNeeded()
    RunLoop.main.run(until: Date().addingTimeInterval(0.5))
    let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in window.drawHierarchy(in: window.bounds, afterScreenUpdates: true) }
    let shot = XCTAttachment(image: image)
    shot.name = "WiFiForm"; shot.lifetime = .keepAlways; add(shot)
    form.cancel.sendActions(for: .touchUpInside)
    XCTAssertEqual(h.result(id)["status"] as? String, "cancelled")
    XCTAssertTrue(fields.name.text?.isEmpty == true)
    XCTAssertTrue(fields.password.text?.isEmpty == true)
    XCTAssertFalse(KeeWiFiEditor.isEditing)
    XCTAssertEqual(h.attempts, 0)
  }

  @MainActor func testForegroundLossPurgesFieldsAndFencesLateApply() throws {
    let h = Harness()
    defer { h.close() }
    try h.bind()
    let id = try h.start()
    let dialog = try h.prompt(), fields = try XCTUnwrap(dialog.wifi)
    XCTAssertTrue(fields.name.becomeFirstResponder())
    XCTAssertFalse(fields.textFieldShouldReturn(fields.name))
    XCTAssertTrue(fields.password.isFirstResponder)
    try h.fill(dialog)
    _ = RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.1))
    NotificationCenter.default.post(name: UIApplication.willResignActiveNotification, object: nil)
    XCTAssertEqual(h.result(id)["status"] as? String, "cancelled")
    XCTAssertTrue(fields.name.text?.isEmpty == true)
    XCTAssertTrue(fields.password.text?.isEmpty == true)
    XCTAssertFalse(KeeWiFiEditor.isEditing)
    XCTAssertEqual(h.attempts, 0)
    h.wait { dialog.viewIfLoaded?.window == nil }
    let submitted = try h.submit()
    NotificationCenter.default.post(name: UIApplication.didEnterBackgroundNotification, object: nil)
    h.applied?(nil)
    XCTAssertEqual(h.result(submitted)["code"] as? String, "foreground_required")
    XCTAssertEqual(h.reads, 0)
  }

  @MainActor func testApplyDoesNotImplyVerifiedAssociation() throws {
    let h = Harness()
    defer { h.close() }
    try h.bind()
    let id = try h.submit()
    NotificationCenter.default.post(name: UIApplication.willResignActiveNotification, object: nil)
    h.applied?(nil)
    let verified = try XCTUnwrap(h.result(id)["data"] as? [String: Any])
    XCTAssertEqual(verified["result"] as? String, "verified")
    XCTAssertEqual(verified["connected"] as? Bool, true)
    XCTAssertEqual(verified["canJoin"] as? Bool, true)
    XCTAssertEqual(Set(verified.keys), ["result", "connected", "canJoin"])
    XCTAssertEqual(h.reads, 1)
    for network: (String?, NEHotspotNetworkSecurityType) in [(Harness.sample, .open), ("other", .personal), (nil, .unknown)] {
      h.network = network
      let receipt = try h.submit()
      h.applied?(nil)
      let data = try XCTUnwrap(h.result(receipt)["data"] as? [String: Any])
      XCTAssertEqual(data["result"] as? String, "submitted")
    }
  }

  @MainActor func testSystemOutcomesRemainDistinctWithoutPassingThroughErrors() throws {
    let h = Harness()
    defer { h.close() }
    try h.bind()
    func submit(_ code: NEHotspotConfigurationError, domain: String = NEHotspotConfigurationErrorDomain) throws -> [String: Any] {
      let id = try h.submit()
      h.applied?(NSError(domain: domain, code: code.rawValue, userInfo: [NSLocalizedDescriptionKey: Harness.secret]))
      return h.result(id)
    }
    XCTAssertEqual(try submit(.userDenied)["status"] as? String, "cancelled")
    XCTAssertEqual(try submit(.userDenied, domain: "other")["code"] as? String, "wifi_join_failed")
    XCTAssertEqual(try submit(.applicationIsNotInForeground)["code"] as? String, "foreground_required")
    XCTAssertEqual(try submit(.pending)["code"] as? String, "device_busy")
    let associated = try XCTUnwrap(try submit(.alreadyAssociated)["data"] as? [String: Any])
    XCTAssertEqual(associated["result"] as? String, "alreadyAssociated")
    XCTAssertEqual(h.reads, 0)
  }

  @MainActor func testExpirationWhileTypingAndAccountSwitchDuringVerification() throws {
    let h = Harness()
    defer { h.close() }
    let expired = "wifi_session_expired"
    XCTAssertEqual(try h.result(h.start())["code"] as? String, expired)
    try h.bind()
    XCTAssertEqual(try h.result(h.start(account: "other"))["code"] as? String, expired)
    let first = try h.start(), prompt = try h.prompt()
    try h.fill(prompt)
    try h.bind(for: 200)
    h.wait { prompt.viewIfLoaded?.window == nil }
    XCTAssertEqual(h.result(first)["code"] as? String, expired)
    XCTAssertTrue(prompt.wifi?.password.text?.isEmpty == true)
    prompt.accept.sendActions(for: .touchUpInside)
    XCTAssertEqual(h.attempts, 0)
    try h.bind()
    let second = try h.submit()
    _ = try h.call("wifiNetwork.session", [:])
    try h.bind()
    h.applied?(nil)
    XCTAssertEqual(h.result(second)["code"] as? String, expired)
    XCTAssertEqual(h.reads, 0)
    let third = try h.submit()
    h.delay = true
    h.applied?(nil)
    h.wait { h.delayed != nil }
    try h.bind("other")
    try h.bind()
    h.delayed?(Harness.sample, .personal)
    XCTAssertEqual(h.result(third)["code"] as? String, expired)
  }
  #endif
}
