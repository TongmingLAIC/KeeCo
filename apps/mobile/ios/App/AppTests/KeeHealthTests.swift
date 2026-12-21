import UIKit
import XCTest
#if KEECO_HEALTHKIT
import HealthKit
#endif
@testable import App

final class KeeHealthTests: XCTestCase {
  func testDisclosureCannotReuseGenericApproval() {
    let actions = KeeDeviceSensors.actions
    XCTAssertEqual(actions.contains("health.steps"), actions.contains("health.summary"))
    #if !KEECO_HEALTHKIT
    XCTAssertFalse(actions.contains("health.steps"))
    #endif
    for action in ["health.summary", "health.steps"] {
      for input: [String: Any] in [[:], ["includeSources": true], ["onDeviceOnly": true]] {
        XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: action, payload: input, envelope: ["approved": true]))
      }
    }
    XCTAssertNil(Bundle.main.object(forInfoDictionaryKey: "NSHealthUpdateUsageDescription"))
  }

  #if KEECO_HEALTHKIT
  #if KEECO_NATIVE_TEST_HOST && targetEnvironment(simulator)
  @MainActor func testHealthAccessAlwaysWaitsForReviewAndCancellationDoesNotRead() throws {
    guard HKHealthStore.isHealthDataAvailable() else { throw XCTSkip("HealthKit unavailable") }
    XCTAssertTrue(KeeDeviceSensors.signedForHealth)
    XCTAssertTrue(KeeDeviceSensors.actions.contains("health.steps"))
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let original = scene.windows.first { $0.isKeyWindow }
    let window = UIWindow(windowScene: scene)
    let root = UIViewController()
    window.rootViewController = root
    window.makeKeyAndVisible()
    defer { window.isHidden = true; original?.makeKeyAndVisible() }
    let service = KeeDeviceFacilities()
    defer { _ = service.call("close", "{}") }
    func call(_ op: String, _ input: [String: Any]) throws -> Any {
      let raw = String(decoding: try JSONSerialization.data(withJSONObject: input), as: UTF8.self)
      let reply = service.call(op, raw)
      let object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(reply.utf8)) as? [String: Any])
      return try XCTUnwrap(object["value"])
    }
    func wait(_ condition: () -> Bool) {
      let until = Date().addingTimeInterval(8)
      while !condition() && Date() < until { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
      XCTAssertTrue(condition())
    }
    wait { window.isKeyWindow && scene.activationState == .foregroundActive }
    for action in ["health.steps", "health.summary"] {
      var input: [String: Any] = ["startMs": 0, "endMs": 1, "includeSources": true]
      if action == "health.summary" { input["kind"] = "weight"; input["onDeviceOnly"] = true }
      let id = try XCTUnwrap(try call("start", ["action": action, "input": input, "approved": true]) as? Int)
      wait { root.presentedViewController is KeeDeviceConfirm && root.presentedViewController?.isBeingPresented == false }
      let review = try XCTUnwrap(root.presentedViewController as? KeeDeviceConfirm)
      XCTAssertEqual(review.message.contains("仅在本机显示"), action == "health.summary")
      XCTAssertTrue(review.message.contains("最多 12 个"))
      if action == "health.steps" {
        review.cancel.sendActions(for: .touchUpInside)
        wait { root.presentedViewController == nil }
        let result = try XCTUnwrap(try call("poll", ["id": id]) as? [String: String])
        XCTAssertEqual(result, ["status": "cancelled"])
      }
      XCTAssertEqual(try call("release", ["id": id]) as? String, action == "health.steps" ? "cancelled" : "pending")
      wait { root.presentedViewController == nil }
    }
  }
  #endif

  func testRangeAndFlagsMustMatchTheApprovedScope() throws {
    let first: [String: Any] = ["startMs": 0, "endMs": 1]
    let limit = 604_800_000
    for end in [1, limit] {
      XCTAssertNotNil(KeeHealthRead("health.steps", ["startMs": 0, "endMs": end]))
    }
    let invalid: [[String: Any]] = [["startMs": true], ["endMs": false], ["endMs": 0], ["startMs": -1],
      ["endMs": 0.5], ["endMs": limit + 1], ["includeSources": 1], ["includeSources": false],
      ["onDeviceOnly": "true"], ["kind": "steps"], ["query": ""], ["startAt": "invalid"]]
    for fields in invalid {
      XCTAssertNil(KeeHealthRead("health.steps", first.merging(fields) { $1 }))
    }
    XCTAssertNil(KeeHealthRead("health.summary", first))
    XCTAssertNil(KeeHealthRead("health.summary", ["startMs": 0, "endMs": 1, "kind": "steps"]))
    let read = try XCTUnwrap(KeeHealthRead("health.steps", first))
    XCTAssertTrue(read.review.message.contains(".001"))
    XCTAssertTrue(read.review.message.contains("不包含"))
    XCTAssertTrue(read.review.message.contains("获准使用的模型"))
    let local = try XCTUnwrap(KeeHealthRead("health.steps", ["startMs": 0, "endMs": 1,
      "includeSources": true, "onDeviceOnly": true]))
    XCTAssertTrue(local.review.message.contains("最多 12 个"))
    XCTAssertTrue(local.review.message.contains("不会提供给任务或模型"))
  }

  func testMissingAndZeroDifferAndSourcesAreOptIn() throws {
    for include in [false, true] {
      var input: [String: Any] = ["startMs": 0, "endMs": 1]
      if include { input["includeSources"] = true }
      let read = try XCTUnwrap(KeeHealthRead("health.steps", input))
      XCTAssertEqual(read.steps(nil, source: "Unused") as? [String: String], ["unit": "steps"])
      XCTAssertNil(read.steps(-1))
      XCTAssertNil(read.steps(.nan))
      let zero = try XCTUnwrap(read.steps(0, source: "Health Demo"))
      XCTAssertEqual(zero["value"] as? Int, 0)
      XCTAssertEqual(zero["sources"] as? [String], include ? ["Health Demo"] : nil)
      XCTAssertNil(zero["sourcesTruncated"])
      let incomplete = try XCTUnwrap(read.steps(123))
      XCTAssertNil(incomplete["sources"])
      XCTAssertEqual(incomplete["sourcesTruncated"] as? Bool, include ? true : nil)
      for kind in ["heartRate", "weight", "workout", "sleep"] {
        input["kind"] = kind
        let metric = try XCTUnwrap(KeeHealthRead("health.summary", input))
        XCTAssertEqual(Set(metric.empty.keys), ["count", "unit"])
        XCTAssertEqual(metric.empty["count"] as? Int, 0)
        XCTAssertEqual(metric.metric.unit, kind == "heartRate" ? "bpm" : kind == "weight" ? "kg" : "minutes")
      }
    }
  }

  func testSourceNamesAreBoundedSanitizedAndUnique() {
    var names = KeeHealthRead.Sources()
    for bad in ["", " \t", "a\nb", "a\u{202E}b", "a\u{2066}b", "a\u{061c}b", String(repeating: "😀", count: 128)] { names.add(bad) }
    names.add(" Wrist ")
    names.add("Wrist")
    for n in 1...12 { names.add("Sample \(n)") }
    var data: [String: Any] = ["unit": "steps"]
    names.attach(to: &data)
    XCTAssertEqual(Set(data.keys), ["unit"])
    data["value"] = 0
    names.attach(to: &data)
    let values = data["sources"] as? [String] ?? []
    XCTAssertEqual(values.count, 12)
    XCTAssertEqual(Set(values), Set(["Wrist"] + (1...11).map { "Sample \($0)" }))
    XCTAssertEqual(data["sourcesTruncated"] as? Bool, true)
  }

  func testOnlySelectedSummaryAndClippedSleepIntervalsAreCounted() throws {
    let start = Date(timeIntervalSince1970: 1_720_000_000)
    let window = DateInterval(start: start, duration: 600)
    func read(_ kind: KeeHealthRead.Metric, _ samples: [HKSample]) throws -> Double {
      let data = kind.summary(samples, window, includeSources: false)
      XCTAssertEqual(Set(data.keys), ["count", "unit", "value"])
      XCTAssertEqual(data["count"] as? Int, 2)
      return try XCTUnwrap(data["value"] as? Double)
    }
    func value(_ type: HKQuantityTypeIdentifier, _ amount: Double, _ seconds: TimeInterval) -> HKSample {
      let date = start.addingTimeInterval(seconds)
      let unit = type == .heartRate ? HKUnit.count().unitDivided(by: .minute()) : .gramUnit(with: .kilo)
      return HKQuantitySample(type: HKQuantityType(type), quantity: HKQuantity(unit: unit, doubleValue: amount), start: date, end: date)
    }
    func sleep(_ from: TimeInterval, _ to: TimeInterval) -> HKSample {
      HKCategorySample(type: HKCategoryType(.sleepAnalysis), value: HKCategoryValueSleepAnalysis.asleep.rawValue,
        start: start.addingTimeInterval(from), end: start.addingTimeInterval(to))
    }
    XCTAssertEqual(try read(.heartRate, [value(.heartRate, 60, 1), value(.heartRate, 80, 2)]), 70)
    XCTAssertEqual(try read(.weight, [value(.bodyMass, 64, 2), value(.bodyMass, 62, 1)]), 64)
    XCTAssertEqual(try read(.sleep, [sleep(-60, 120), sleep(60, 660), sleep(660, 700)]), 10)
  }
  #endif
}
