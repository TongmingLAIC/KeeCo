import MediaPlayer
import UIKit
import XCTest
@testable import App

final class KeeMusicTests: XCTestCase {
  typealias Playback = KeeMusicPlayback
  typealias Sample = KeeMusicPlayback.Sample

  @MainActor func testStatusIsEmptyAndCanOnlyReuseOneExactApprovalWithMusicAccess() throws {
    let operation = try KeeDeviceLibrary("music.status", [:])
    XCTAssertTrue(operation.confirms)
    XCTAssertFalse(operation.identifies)
    XCTAssertEqual(operation.title, "查看音乐播放状态")
    XCTAssertNil(operation.playback?.command)
    XCTAssertNil(operation.playback?.reviewed)
    XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: "music.status", payload: [:], envelope: [:]))
    XCTAssertEqual(KeeDeviceFacilities.hasApproval(for: "music.status", payload: [:], envelope: ["approved": true]),
      MPMediaLibrary.authorizationStatus() == .authorized)
    XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: "music.status", payload: [:], envelope: ["approved": 1]))
    for input in [["ref": "2"], ["command": "play"], ["cursor": "1"]] {
      XCTAssertThrowsError(try KeeDeviceLibrary("music.status", input))
      XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: "music.status", payload: input, envelope: ["approved": true]))
      XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: "music.status", payload: input, envelope: ["continuation": true]))
    }
  }

  @MainActor func testOnlyRecognizedCommandsAndCanonicalTargetsCanBeReviewed() throws {
    for input in [["command": "play"], ["command": "pause"], ["command": "next"], ["command": "previous"],
      ["command": "play", "ref": "42"], ["command": "queue", "ref": String(UInt64.max)]] {
      let operation = try KeeDeviceLibrary("music.control", input)
      XCTAssertTrue(operation.confirms && operation.identifies)
      XCTAssertEqual(operation.playback?.command?.rawValue, input["command"])
      XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: "music.control", payload: input, envelope: ["approved": true]))
    }
    let invalid: [[String: Any]] = [[:], ["command": "queue"], ["command": "stop"], ["command": "next", "ref": "1"],
      ["command": "play", "ref": 1], ["command": "play", "ref": "0"], ["command": "queue", "ref": "01"],
      ["command": "play", "ref": "+1"], ["command": "pause", "title": "untrusted"]]
    for input in invalid { XCTAssertThrowsError(try KeeDeviceLibrary("music.control", input)) }
  }

  func testPlaybackStateProjection() {
    XCTAssertEqual(Playback.State(.playing), .playing)
    XCTAssertEqual(Playback.State(.paused), .paused)
    XCTAssertEqual(Playback.State(.stopped), .stopped)
    for value in [MPMusicPlaybackState.interrupted, .seekingForward, .seekingBackward] {
      XCTAssertEqual(Playback.State(value), .other)
    }
  }

  func testReleaseDuringReadbackReportsOnlyHandoffAndCannotResend() throws {
    var handoff = Playback.Handoff(), sends = 0
    XCTAssertEqual(handoff.release("pending"), "pending")
    XCTAssertEqual(handoff.release("failed"), "failed")
    try handoff.submit { sends += 1 }
    XCTAssertEqual(handoff.release("pending"), "opened")
    XCTAssertEqual(handoff.release("completed"), "completed")
    XCTAssertThrowsError(try handoff.submit { sends += 1 })
    XCTAssertEqual(sends, 1)
  }

  #if KEECO_NATIVE_TEST_HOST && targetEnvironment(simulator)
  @MainActor func testTrustedStatusApprovalNeverReplacesSystemAccess() throws {
    let access = MPMediaLibrary.authorizationStatus()
    let service = KeeDeviceFacilities()
    defer { _ = service.call("close", "{}") }
    func call(_ op: String, _ raw: String) throws -> Any {
      let reply = service.call(op, raw)
      let object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(reply.utf8)) as? [String: Any])
      return try XCTUnwrap(object["value"])
    }
    func wait(_ ready: () -> Bool) {
      let limit = Date().addingTimeInterval(6)
      while !ready() && Date() < limit { RunLoop.main.run(until: Date().addingTimeInterval(0.04)) }
      XCTAssertTrue(ready())
    }
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let root = try XCTUnwrap(scene.windows.first { $0.isKeyWindow }?.rootViewController)
    let id = try XCTUnwrap(try call("start", #"{"action":"music.status","input":{},"approved":true}"#) as? Int)
    let poll = #"{"id":\#(id)}"#
    var result: [String: Any]?
    if access != .authorized {
      wait { root.presentedViewController is KeeDeviceConfirm && root.presentedViewController?.isBeingPresented == false }
      let review = try XCTUnwrap(root.presentedViewController as? KeeDeviceConfirm)
      if access == .notDetermined {
        XCTAssertTrue(review.message.contains("只返回播放状态"))
        XCTAssertEqual(try call("release", poll) as? String, "pending")
      } else {
        XCTAssertTrue(review.message.contains("设置"))
        review.cancel.sendActions(for: .touchUpInside)
        wait {
          result = try? call("poll", poll) as? [String: Any]
          return result?["status"] as? String == "failed"
        }
        XCTAssertEqual(result?["code"] as? String, "permission_denied")
        XCTAssertNil(result?["data"])
        XCTAssertEqual(try call("release", poll) as? String, "failed")
      }
      wait { root.presentedViewController == nil }
      XCTAssertEqual(MPMediaLibrary.authorizationStatus(), access)
      return
    }
    wait {
      result = try? call("poll", poll) as? [String: Any]
      return result?["status"] as? String == "completed"
    }
    XCTAssertNil(root.presentedViewController)
    XCTAssertEqual(Set(try XCTUnwrap(result?["data"] as? [String: Any]).keys), ["state"])
    XCTAssertEqual(try call("release", poll) as? String, "completed")
  }
  #endif

  @MainActor private func execute(_ command: Playback.Command, _ samples: [Sample]) async throws -> [String: Any] {
    var sends = 0, reads = 0
    let data = try await Playback.execute(command, target: 11, refusal: {
      reads > samples.count ? "foreground_required" : nil
    }, send: {
      sends += 1
    }, observe: {
      XCTAssertTrue(Thread.isMainThread)
      defer { reads += 1 }
      return reads < samples.count ? samples[reads] : Sample(state: .unknown, id: nil)
    }, interval: 10_000)
    XCTAssertEqual(sends, 1)
    XCTAssertEqual(Set(data.keys), data["trackChanged"] == nil ? ["outcome", "state"] : ["outcome", "state", "trackChanged"])
    return data
  }

  @MainActor func testPlayAndPauseRequireTwoReadbacksOnExactTarget() async throws {
    for command in [Playback.Command.play, .pause] {
      let state: Playback.State = command == .play ? .playing : .paused
      let match = Sample(state: state, id: 11)
      let initial = Sample(state: .stopped, id: 11)
      let confirmed = try await execute(command, [initial, match, match])
      XCTAssertEqual(confirmed["outcome"] as? String, "confirmed")
      XCTAssertEqual(confirmed["state"] as? String, state.rawValue)
      XCTAssertNil(confirmed["trackChanged"])
      for bad in [initial, Sample(state: state, id: 12), Sample(state: state, id: nil), Sample(state: state, id: 0)] {
        let uncertain = try await execute(command, [match, bad, bad])
        XCTAssertEqual(uncertain["outcome"] as? String, "submitted")
        XCTAssertNil(uncertain["trackChanged"])
      }
    }
  }

  @MainActor func testSkipRequiresOneStableDifferentTrack() async throws {
    let same = Sample(state: .playing, id: 11)
    let changed = Sample(state: .paused, id: 12)
    let another = Sample(state: .paused, id: 13)
    let unavailable = Sample(state: .other, id: nil)
    let zero = Sample(state: .playing, id: 0)
    for command in [Playback.Command.next, .previous] {
      let confirmed = try await execute(command, [same, unavailable, changed, changed])
      XCTAssertEqual(confirmed["outcome"] as? String, "confirmed")
      XCTAssertEqual(confirmed["state"] as? String, "paused")
      XCTAssertEqual(confirmed["trackChanged"] as? Bool, true)
      for samples in [[same, same], [changed], [changed, unavailable], [zero, zero], [changed, another, another],
        [changed, same, changed, changed]] {
        let uncertain = try await execute(command, samples)
        XCTAssertEqual(uncertain["outcome"] as? String, "submitted")
        XCTAssertNil(uncertain["trackChanged"])
      }
    }
  }

  @MainActor func testAConcurrentChangeCannotConfirmOrRedirectACommand() async throws {
    let other = Sample(state: .playing, id: 12)
    let target = Sample(state: .paused, id: 11)
    do {
      _ = try await Playback.execute(.pause, target: 11, before: other, refusal: { nil },
        send: { XCTFail("Wrong song") }, observe: { other })
      XCTFail("Expected changed target")
    } catch KeeDeviceData.Failure.refused(let reason) { XCTAssertEqual(reason, "target_changed") }
    let uncertain = try await execute(.pause, [other, target, target])
    XCTAssertEqual(uncertain["outcome"] as? String, "submitted")
    for competitor in [false, true] {
      let expected = Sample(state: .playing, id: 11)
      var samples = [other, competitor ? Sample(state: .playing, id: 13) : expected, expected, expected]
      var sends = 0
      let result = try await Playback.execute(.play, target: 11, before: other, replaceQueue: true,
        refusal: { samples.isEmpty ? "foreground_required" : nil }, send: { sends += 1 },
        observe: { samples.removeFirst() }, interval: 10_000)
      XCTAssertEqual(sends, 1)
      XCTAssertEqual(result["outcome"] as? String, competitor ? "submitted" : "confirmed")
    }
  }

  @MainActor func testQueueAndTimeoutStaySubmittedAndNeverResend() async throws {
    let current = Sample(state: .playing, id: 11)
    let queued = try await execute(.queue, [current, current])
    XCTAssertEqual(queued["outcome"] as? String, "submitted")
    XCTAssertNil(queued["trackChanged"])
    var sends = 0
    let timedOut = try await Playback.execute(.play, target: 11, refusal: { nil }, send: { sends += 1 },
      observe: { XCTFail("Read beyond deadline"); return current }, timeout: 0)
    XCTAssertEqual(timedOut["outcome"] as? String, "submitted")
    XCTAssertEqual(timedOut["state"] as? String, "unknown")
    XCTAssertEqual(sends, 1)
  }

  @MainActor func testRefusalPreventsCommandsAndWithdrawalAfterSendStopsReading() async throws {
    for reason in ["permission_denied", "foreground_required"] {
      do {
        _ = try await Playback.execute(.next, target: 11, refusal: { reason }, send: { XCTFail("Unexpected send") },
          observe: { XCTFail("Unexpected read"); return Sample(state: .unknown, id: nil) })
        XCTFail("Expected a preflight failure")
      } catch KeeDeviceData.Failure.refused(let code) { XCTAssertEqual(code, reason) }
      var sent = false
      let submitted = try await Playback.execute(.next, target: 11, refusal: { sent ? reason : nil }, send: { sent = true },
        observe: { XCTFail("Unexpected read"); return Sample(state: .unknown, id: nil) })
      XCTAssertEqual(submitted["outcome"] as? String, "submitted")
      XCTAssertEqual(submitted["state"] as? String, "unknown")
    }
  }
}
