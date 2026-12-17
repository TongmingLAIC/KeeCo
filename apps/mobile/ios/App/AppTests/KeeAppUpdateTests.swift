import XCTest

@testable import App

final class KeeAppUpdateTests: XCTestCase {
  private func release(
    _ version: String, _ build: Any, currentBuild: String = "12", channel: String = "stable",
    url: String = "https://apps.apple.com/cn/app/keeco/id123456", notes: String = ""
  ) throws -> KeeAppUpdate.Release? {
    let data = try JSONSerialization.data(withJSONObject: [
      "schemaVersion": 1, "platform": "ios", "channel": channel,
      "version": version, "build": build, "url": url, "notes": notes,
    ])
    return try KeeAppUpdate.newerRelease(
      data, channel: channel, currentVersion: "0.9.9",
      currentBuild: XCTUnwrap(KeeAppUpdate.Build(currentBuild)))
  }

  func testMarketingVersionTakesPriorityOverBuild() throws {
    XCTAssertNil(try release("0.9.8", 99))
    XCTAssertNil(try release("0.9.9", 12))
    XCTAssertEqual(try release("0.9.9", 13)?.build.value as? Int, 13)
    XCTAssertEqual(try release("0.10.0", 1)?.version, "0.10.0")
    XCTAssertThrowsError(try release("0.10.0-beta", 1))
    XCTAssertThrowsError(try release("0.10.0", 1, notes: String(repeating: "🎉", count: 1001)))
  }

  func testDottedBuildsCompareNumericComponentsAndPreserveTheirFormat() throws {
    XCTAssertEqual(try release("0.9.9", "12.3")?.build.value as? String, "12.3")
    XCTAssertEqual(
      try release("0.9.9", "12.10.01", currentBuild: "12.9.99")?.build.value as? String, "12.10.01")
    XCTAssertNotNil(try release("0.9.9", "12.3.1", currentBuild: "12.3"))
    XCTAssertNil(try release("0.9.9", "12.3", currentBuild: "12.3.0"))
    XCTAssertNil(try release("0.9.9", "12.3.9", currentBuild: "12.3.10"))
    XCTAssertNil(try release("0.9.9", 12, currentBuild: "12.1"))
    XCTAssertNotNil(try release("0.9.9", 13, currentBuild: "12.99.99"))
    for invalid in ["13", "0.1", "0013.1", "12345.1", "13.100", "13.1.2.3"] {
      XCTAssertThrowsError(try release("1.0.0", invalid))
    }
  }

  func testOnlyTheMatchingAppleStoreCanBeOpened() throws {
    let invite = "https://testflight.apple.com/join/ab12CD"
    XCTAssertEqual(try release("1.0.0", 14, channel: "beta", url: invite)?.url, invite)
    XCTAssertThrowsError(try release("1.0.0", 14, channel: "beta"))
    for url in [
      invite, "https://apps.apple.com.evil.example/app/id123",
      "https://apps.apple.com/app/id123?a=b",
    ] {
      XCTAssertThrowsError(try release("1.0.0", 14, url: url))
    }
    XCTAssertEqual(
      KeeAppUpdate.feedURL(origin: "https://update.example", channel: "beta")?.absoluteString,
      "https://update.example/downloads/mobile/channels/beta/ios.json")
    XCTAssertNil(KeeAppUpdate.feedURL(origin: "http://update.example", channel: "stable"))
    XCTAssertNil(KeeAppUpdate.feedURL(origin: "https://user@update.example", channel: "stable"))
  }

  func testInstallWithoutAReleaseDoesNotOpenAnything() throws {
    let queue = DispatchQueue(label: "test.app.update")
    let update = KeeAppUpdate(queue: queue) { _ in
      XCTFail("Store opened without an update")
      return false
    }
    try queue.sync {
      XCTAssertNil(update.call("open"))
      let state = try XCTUnwrap(update.call("install"))
      let value = try XCTUnwrap(
        JSONSerialization.jsonObject(with: Data(state.utf8)) as? [String: Any])
      XCTAssertEqual(value["error"] as? String, "unavailable")
      XCTAssertNil(value["url"])
    }
  }
}
