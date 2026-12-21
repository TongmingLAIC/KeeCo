import XCTest
import UIKit
import TelephonyMessagingKit
import UserNotifications
@testable import App

#if KEECO_NATIVE_TEST_HOST && targetEnvironment(simulator)
final class KeeCarrierTests: XCTestCase {
  private final class Network: @unchecked Sendable {
    private let lock = NSLock()
    private var attempts = [CarrierRecord]()
    private var received = [CarrierChannel]()
    private var alerts = [Bool]()
    let line = CarrierLine(key: Data([0, 4, 5]), label: "主号", services: [.sms, .mms, .rcs])
    var configured = true
    var refuse = false
    var dispatch: [CarrierChannel: CarrierPacket] = [:]
    func record(_ message: CarrierRecord) { lock.lock(); attempts.append(message); lock.unlock() }
    func alert(_ failed: Bool) { lock.lock(); alerts.append(failed); lock.unlock() }
    func listen(_ channel: CarrierChannel) { lock.lock(); received.append(channel); lock.unlock() }
    var requests: [CarrierRecord] { lock.lock(); defer { lock.unlock() }; return attempts }
    var notices: [Bool] { lock.lock(); defer { lock.unlock() }; return alerts }
    var channels: [CarrierChannel] { lock.lock(); defer { lock.unlock() }; return received }
    var link: CarrierLink {
      CarrierLink(configured: { self.configured }, lines: { [self.line] }, listen: { channel, receive in
        self.listen(channel)
        if let packet = self.dispatch[channel] { await receive(packet) }
        try await Task.sleep(nanoseconds: 60_000_000_000)
      }, send: { _, message in
        if self.refuse { throw KeeCarrierMailbox.Failure.unavailable }
        self.record(message)
      })
    }
    func sample(_ channel: CarrierChannel, number: String = "2025550142", id: String = "a",
      body: String = "下一站见，到了告诉我。", state: CarrierRecord.State = .received, ago: Double = 0) -> CarrierRecord {
      .init(.init(line: line.key, channel: channel, remoteID: id, peer: number),
        state: state, text: body, time: Date().addingTimeInterval(-ago))
    }
  }

  private func storage() -> URL {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    addTeardownBlock { try? FileManager.default.removeItem(at: root) }
    return root
  }

  @MainActor func testUnqualifiedHostAndExternalArgumentsRejected() {
    XCTAssertNil(KeeCarrierAccess.current)
    let bridge = KeeDeviceFacilities()
    let actions = bridge.call("describe", "{}")
    XCTAssertFalse(actions.contains("carrierSession"))
    XCTAssertTrue(bridge.call("carrier.session", "{}").contains("error"))
    for action in KeeDeviceCarrier.actions {
      XCTAssertFalse(actions.contains(action))
      XCTAssertTrue(bridge.call("start", #"{"action":"\#(action)","input":{},"accountScope":"x"}"#).contains("error"))
    }
    let shortcut = UIApplicationShortcutItem(type: KeeCarrierAccess.shortcut, localizedTitle: "运营商信息",
      localizedSubtitle: nil, icon: nil, userInfo: ["recipient": "2025550142" as NSString])
    XCTAssertFalse(KeeCarrierAccess.capture(shortcut))
    XCTAssertFalse(UIApplication.shared.shortcutItems?.contains { $0.type == KeeCarrierAccess.shortcut } == true)
  }

  @MainActor func testAccountFreeColdReceiptAndRestart() async throws {
    let root = storage(), network = Network()
    for channel in CarrierChannel.allCases {
      network.dispatch[channel] = CarrierPacket(network.sample(channel), archive: Data([1, 2, 3, 4]))
    }
    let receiver = KeeCarrierReceiver(mailbox: .init(root: root), link: network.link) { network.alert($0) }
    defer { receiver.stop() }
    receiver.refresh()
    receiver.refresh()
    for _ in 0..<60 where network.notices.count < 3 { try await Task.sleep(nanoseconds: 30_000_000) }
    XCTAssertEqual(network.notices, [false, false, false])
    XCTAssertEqual(network.channels.count, 3)
    XCTAssertEqual(Set(network.channels), Set(CarrierChannel.allCases))
    receiver.stop()
    let restored = KeeCarrierMailbox(root: root)
    let list = try await restored.snapshot()
    XCTAssertEqual(list.messages.count, 3)
    XCTAssertFalse(list.unreadable)
    XCTAssertEqual(Set(list.messages.map(\.thread)).count, 3)
    XCTAssertTrue(try root.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true)
    for item in list.messages {
      let content = try await restored.content(for: item)
      XCTAssertEqual(content, Data([1, 2, 3, 4]))
      XCTAssertEqual(item.read, false)
      XCTAssertTrue(item.received)
    }
    try await restored.markRead(list.messages)
    let seen = try await restored.snapshot()
    XCTAssertTrue(seen.messages.allSatisfy { $0.read == true })
    XCTAssertTrue(network.requests.isEmpty)
    network.configured = false
    receiver.refresh()
    let off = await KeeCarrierAccess(receiver: receiver).status()
    for field in ["sms", "mms", "rcs", "configured"] { XCTAssertEqual(off[field] as? Bool, false) }
    XCTAssertEqual(network.channels.count, 3)
  }

  @MainActor func testStatusAndLocalNoticeDoNotIncludePrivateMessages() async {
    let network = Network()
    let access = KeeCarrierAccess(receiver: .init(mailbox: .init(root: storage()), link: network.link) { _ in })
    defer { access.receiver.stop() }
    let status = await access.status()
    XCTAssertEqual(Set(status.keys), ["sms", "mms", "rcs", "notification", "configured"])
    for field in ["sms", "mms", "rcs", "configured"] { XCTAssertEqual(status[field] as? Bool, true) }
    for failure in [true, false] {
      let request = KeeCarrierAccess.notice(failed: failure)
      XCTAssertTrue(request.content.userInfo.isEmpty)
      XCTAssertTrue(request.content.attachments.isEmpty)
      XCTAssertNil(request.content.badge)
      XCTAssertEqual(request.content.title, "运营商信息")
      XCTAssertFalse(request.content.body.contains("202555"))
      XCTAssertFalse(request.content.body.contains("下一站"))
    }
  }

  func testReceiptBindingAndOrdering() {
    let network = Network()
    let sent = network.sample(.rcs, state: .pending, ago: 5)
    let otherSIM = CarrierRecord(.init(line: Data([0]), channel: .rcs, remoteID: "a", peer: "2025550142"), state: .pending, time: sent.time)
    let otherPeer = network.sample(.rcs, number: "2025550116", state: .pending, ago: 5)
    let otherService = network.sample(.sms, state: .pending, ago: 5)
    let group = CarrierRecord(sent.address, state: .displayed, group: "some-group", receipt: true)
    let records = [sent, otherSIM, otherPeer, otherService, group, sent.result(.delivered), sent.result(.submitted)]
    let snapshot = KeeCarrierMailbox.project(records)
    XCTAssertEqual(snapshot.count, 4)
    XCTAssertEqual(snapshot.first { $0.id == sent.id }?.state, .delivered)
    XCTAssertTrue(snapshot.filter { $0.id != sent.id }.allSatisfy { $0.state == .pending })
    let read = KeeCarrierMailbox.project(records + [sent.result(.displayed)])
    XCTAssertEqual(read.first { $0.id == sent.id }?.state, .displayed)
  }

  func testRepeatedDeliverySurvivesRestartWithoutMergingMessagesOrSIMs() async throws {
    let root = storage(), mailbox = KeeCarrierMailbox(root: root), network = Network()
    let message = network.sample(.sms)
    let first = try await mailbox.append(CarrierPacket(message))
    let repeatInProcess = try await mailbox.append(CarrierPacket(network.sample(.sms)))
    XCTAssertTrue(first)
    XCTAssertFalse(repeatInProcess)
    let restarted = KeeCarrierMailbox(root: root)
    try await restarted.append(CarrierPacket(network.sample(.sms)))
    try await restarted.append(CarrierPacket(network.sample(.sms, body: "另一条信息")))
    let another = CarrierRecord.Address(line: Data([4]), channel: .sms, remoteID: message.address.remoteID, peer: message.address.peer)
    try await restarted.append(CarrierPacket(.init(another, state: .received, text: message.text)))
    let old = network.sample(.sms, ago: 660)
    try await restarted.append(CarrierPacket(old))
    let snapshot = try await restarted.snapshot()
    XCTAssertEqual(snapshot.messages.count, 4)
    XCTAssertEqual(Set(snapshot.messages.map(\.thread)).count, 2)
    XCTAssertEqual(snapshot.messages.last?.id, old.id)
  }

  func testMMSOriginalPartsAndTransportMetadataSurviveReopen() async throws {
    guard #available(iOS 26.1, *) else { throw XCTSkip("MMS notification requires iOS 26.1") }
    let root = storage(), mailbox = KeeCarrierMailbox(root: root)
    let picture = try XCTUnwrap(UIImage(systemName: "message")?.pngData())
    let text = MMSPartContent(data: Data("报平安".utf8), contentType: .utf8PlainText, contentID: "p",
      disposition: .inline, fileName: "part.txt")
    let image = MMSPartContent(data: picture, contentType: .png, contentID: "image",
      disposition: .attachment, fileName: "../../untrusted.png")
    var content = MMSContent(parts: [text, image], recipients: [.init(phoneNumber: "2025550116")], subject: "测试")
    content.from = MMSHandle(phoneNumber: "2025550142")
    let packet = try KeeCarrierService.incoming(content, line: Data([1]), id: 7)
    try await mailbox.append(packet)
    let restored = KeeCarrierMailbox(root: root)
    let snapshot = try await restored.snapshot()
    let entry = try XCTUnwrap(snapshot.messages.first)
    XCTAssertEqual(entry.address.peer, "2025550142")
    XCTAssertEqual(entry.text, "测试\n报平安")
    XCTAssertEqual(entry.parts.count, 1)
    let payload = try await restored.content(for: entry)
    let bytes = try await KeeCarrierService.attachment(try XCTUnwrap(entry.parts.first), message: entry, archive: payload)
    XCTAssertEqual(bytes, picture)
    XCTAssertNotNil(UIImage(data: bytes))
    XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: root.path), [entry.id.uuidString])
  }

  func testRCSDownloadsAreExplicitBoundedAndOnlyCompleteCopiesReopen() async throws {
    let root = storage(), store = KeeCarrierMailbox(root: root), network = Network()
    let part = CarrierRecord.Attachment(index: 0, name: "attachment", type: nil, size: 3, expires: Date().addingTimeInterval(30))
    let message = CarrierRecord(network.sample(.rcs).address, state: .received, parts: [part])
    try await store.append(CarrierPacket(message))
    do { _ = try await store.download(part, message: message) { Data([1]) }; XCTFail() }
    catch KeeCarrierMailbox.Failure.unavailable {}
    let bytes = try await store.download(part, message: message) { Data([1, 2, 3]) }
    let saved = try await KeeCarrierMailbox(root: root).download(part, message: message) {
      throw KeeCarrierMailbox.Failure.unavailable
    }
    XCTAssertEqual(saved, bytes)
    let expired = CarrierRecord.Attachment(index: 0, name: "expired", type: nil, size: 2, expires: Date.distantPast)
    do { _ = try await store.download(expired, message: network.sample(.rcs)) { XCTFail(); return Data() }; XCTFail() }
    catch KeeCarrierMailbox.Failure.expired {}
    let large = CarrierRecord.Attachment(index: 0, name: "large", type: nil, size: 16 * 1024 * 1024 + 1, expires: Date.distantFuture)
    do { _ = try await store.download(large, message: network.sample(.rcs)) { XCTFail(); return Data() }; XCTFail() }
    catch KeeCarrierMailbox.Failure.unsupported {}
  }

  func testNoAutomaticRetryAfterIndeterminateOrFailedSubmission() async throws {
    let root = storage(), network = Network(), mailbox = KeeCarrierMailbox(root: root)
    for channel in CarrierChannel.allCases {
      let draft = CarrierDraft(line: network.line, channel: channel, number: "2025550142", text: "到站了")
      try await mailbox.submit(draft, via: network.link) { true }
    }
    let draft = CarrierDraft(line: network.line, channel: .sms, number: "2025550142", text: "请勿重发")
    network.refuse = true
    do { try await mailbox.submit(draft, via: network.link) { true }; XCTFail() }
    catch KeeCarrierMailbox.Failure.unavailable {}
    try await mailbox.append(CarrierPacket(try draft.outgoing()))
    let restored = try await KeeCarrierMailbox(root: root).snapshot()
    XCTAssertEqual(restored.messages.filter { $0.state == .submitted }.count, 3)
    XCTAssertEqual(restored.messages.filter { $0.state == .failed }.count, 1)
    XCTAssertEqual(restored.messages.filter { $0.state == .pending }.count, 1)
    XCTAssertEqual(network.requests.count, 3)
    XCTAssertTrue(Set(network.requests.map(\.address.channel)) == Set(CarrierChannel.allCases))
  }

  func testBadInputLostRoleAndChangedLineCannotSend() async throws {
    let network = Network(), mailbox = KeeCarrierMailbox(root: storage())
    let other = CarrierLine(key: Data([3]), label: "另一条线路", services: [.sms])
    func attempt(_ line: CarrierLine, number: String, allowed: Bool) async {
      let draft = CarrierDraft(line: line, channel: .sms, number: number, text: "hello")
      do { try await mailbox.submit(draft, via: network.link) { allowed }; XCTFail() }
      catch {}
    }
    for invalid in ["+911", "短号", "011;23", "123\n4567", "1234567890123456"] {
      await attempt(network.line, number: invalid, allowed: true)
    }
    await attempt(other, number: "2025550142", allowed: true)
    await attempt(network.line, number: "2025550142", allowed: false)
    network.configured = false
    await attempt(network.line, number: "2025550142", allowed: true)
    let restored = try await mailbox.snapshot()
    XCTAssertTrue(restored.messages.isEmpty)
    XCTAssertTrue(network.requests.isEmpty)
  }

  @MainActor func testNativeScreensApprovalCancellationAndLock() async throws {
    guard #available(iOS 26.1, *) else { throw XCTSkip("Requires iOS 26.1 or newer") }
    let network = Network(), mailbox = KeeCarrierMailbox(root: storage())
    let access = KeeCarrierAccess(receiver: .init(mailbox: mailbox, link: network.link) { _ in })
    defer { access.close() }
    let earlier = [
      network.sample(.sms, id: "1", body: "我们在下一站见，可以吗？", ago: 180),
      network.sample(.sms, id: "2", body: "好，我马上到。", state: .submitted, ago: 60),
      network.sample(.sms, number: "2025550173", id: "3", body: "收到，谢谢！", ago: 86400),
      network.sample(.sms, number: "2025550116", id: "4", body: "周五下午见。", ago: 172800),
      network.sample(.sms, number: "2025550164", id: "5", body: "图片", ago: 259200)
    ]
    for item in earlier + [network.sample(.sms)] { try await mailbox.append(CarrierPacket(item)) }
    try await mailbox.markRead(earlier)
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let host = try XCTUnwrap(scene.windows.first { $0.isKeyWindow }?.rootViewController)
    let permit = CarrierPermit("fixture", until: Int64(Date().timeIntervalSince1970 * 1000) + 90_000)
    let model = await access.presentFixture(from: host, permit: permit)
    await model.reload()
    XCTAssertTrue(access.authorized)
    XCTAssertEqual(model.messages.count, 6)
    func capture(_ name: String) async throws {
      try await Task.sleep(nanoseconds: 570_000_000)
      let window = try XCTUnwrap(host.view.window ?? model.controller?.view.window)
      let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
        window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
      }
      let screenshot = XCTAttachment(image: image, quality: .original)
      screenshot.name = name
      screenshot.lifetime = .keepAlways
      add(screenshot)
    }
    try await capture("01-Inbox")
    model.show(.conversation(try XCTUnwrap(model.messages.first?.thread)))
    try await capture("02-Conversation")
    XCTAssertNotNil(model.selected)
    model.show(.compose)
    model.selected = model.routes.first
    model.recipient = "202 555 0142"
    model.body = "好，我马上到。"
    try await capture("03-Compose")
    model.review()
    try await capture("04-Confirm")
    let review = try XCTUnwrap(model.controller?.presentedViewController as? KeeDeviceConfirm)
    XCTAssertTrue(review.message.contains("2025550142"))
    XCTAssertTrue(review.message.contains("主号"))
    XCTAssertTrue(review.message.contains("好，我马上到。"))
    XCTAssertTrue(review.message.contains("费用"))
    XCTAssertTrue(network.requests.isEmpty)
    review.cancel.sendActions(for: .touchUpInside)
    try await Task.sleep(nanoseconds: 600_000_000)
    XCTAssertEqual(model.body, "好，我马上到。")
    XCTAssertTrue(network.requests.isEmpty)
    model.review()
    try await Task.sleep(nanoseconds: 580_000_000)
    let second = try XCTUnwrap(model.controller?.presentedViewController as? KeeDeviceConfirm)
    second.accept.sendActions(for: .touchUpInside)
    for _ in 0..<60 where network.requests.isEmpty { try await Task.sleep(nanoseconds: 50_000_000) }
    XCTAssertEqual(network.requests.count, 1)
    XCTAssertEqual(network.requests.first?.address.peer, "2025550142")
    access.obscure()
    XCTAssertFalse(access.authorized)
    permit.revoke()
    access.revoke(permit)
    XCTAssertFalse(access.authorized)
    for _ in 0..<30 where host.presentedViewController != nil { try await Task.sleep(nanoseconds: 40_000_000) }
    XCTAssertNil(host.presentedViewController)
  }
}
#endif
