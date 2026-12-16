import Foundation
import CryptoKit
import Darwin
import XCTest
import WebKit
@testable import App

private final class PeerNetworkFixture: URLProtocol {
  override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "isolated.invalid" }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func startLoading() {
    if request.url?.path == "/wait" { return }
    let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["content-type": "application/json"])!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: request.url?.path == "/large" ? Data(repeating: 1, count: 600000) : Data([0, 128, 255, 10]))
    client?.urlProtocolDidFinishLoading(self)
  }
  override func stopLoading() {}
}

final class KeeTrustedNetworkTests: XCTestCase {
  func testHttpsOnlyReadCreditBytesAndTerminal() async throws {
    let queue = DispatchQueue(label: "test.keeco.network")
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [PeerNetworkFixture.self]
    let network = KeeTrustedNetwork(queue: queue, configuration: config)
    var events: [[String: Any]] = []
    queue.sync { network.sink = { events.append(contentsOf: $0) } }
    defer { queue.sync { network.close() } }
    let input: [String: Any] = ["url": "https://isolated.invalid/test", "method": "GET", "headers": [:], "body": NSNull(), "timeoutMs": 1000.0]
    let id = try XCTUnwrap(queue.sync { network.open(input)["jobId"] as? Int })
    for _ in 0..<50 {
      if queue.sync(execute: { !events.isEmpty }) { break }
      try await Task.sleep(nanoseconds: 20_000_000)
    }
    XCTAssertEqual(queue.sync { events.map { $0["kind"] as? String } }, ["http_headers"])
    queue.sync { network.read(id) }
    for _ in 0..<50 {
      if queue.sync(execute: { events.count >= 2 }) { break }
      try await Task.sleep(nanoseconds: 20_000_000)
    }
    XCTAssertEqual(queue.sync { (events.last?["b"] as? String)?.unicodeScalars.map(\.value) }, [0, 128, 255, 10])
    queue.sync { network.read(id) }
    for _ in 0..<50 {
      if queue.sync(execute: { events.count >= 3 }) { break }
      try await Task.sleep(nanoseconds: 20_000_000)
    }
    queue.sync { network.cancel(id); network.read(id) }
    XCTAssertEqual(queue.sync { events.map { $0["kind"] as? String } }, ["http_headers", "http_chunk", "http_end"])
    XCTAssertEqual(queue.sync { network.open(input.merging(["url": "http://isolated.invalid/test"]) { _, b in b })["__error__"] as? String }, "invalid")
    XCTAssertEqual(queue.sync { network.open(input.merging(["headers": ["Host": "elsewhere"]]) { _, b in b })["__error__"] as? String }, "invalid")
  }
  func testCancellationAndUnreadBufferAreBounded() async throws {
    let queue = DispatchQueue(label: "test.keeco.http-cancel")
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [PeerNetworkFixture.self]
    let network = KeeTrustedNetwork(queue: queue, configuration: config)
    var events: [[String: Any]] = []
    queue.sync { network.sink = { events.append(contentsOf: $0) } }
    defer { queue.sync { network.close() } }
    let input: [String: Any] = ["url": "https://isolated.invalid/wait", "method": "GET", "headers": [:], "body": NSNull(), "timeoutMs": 1000.0]
    let id = try XCTUnwrap(queue.sync { network.open(input)["jobId"] as? Int })
    queue.sync { network.cancel(id); network.cancel(id); network.read(id) }
    try await Task.sleep(nanoseconds: 40_000_000)
    XCTAssertEqual(queue.sync { events.count }, 1)
    XCTAssertEqual(queue.sync { events[0]["code"] as? String }, "cancelled")
    let large = try XCTUnwrap(queue.sync { network.open(input.merging(["url": "https://isolated.invalid/large"]) { _, b in b })["jobId"] as? Int })
    for _ in 0..<50 {
      if queue.sync(execute: { events.contains { $0["jobId"] as? Int == large && $0["code"] as? String == "too_large" } }) { break }
      try await Task.sleep(nanoseconds: 20_000_000)
    }
    XCTAssertEqual(queue.sync { events.filter { $0["jobId"] as? Int == large && $0["kind"] as? String == "http_error" }.count }, 1)
    XCTAssertFalse(queue.sync { events.contains { $0["jobId"] as? Int == large && $0["kind"] as? String == "http_chunk" } })
  }
  func testTimersStopAtClearAndClose() async throws {
    let queue = DispatchQueue(label: "test.keeco.timer")
    let network = KeeTrustedNetwork(queue: queue)
    var count = 0
    queue.sync { network.sink = { count += $0.count } }
    let id = queue.sync { network.startTimer("interval", 10) }
    try await Task.sleep(nanoseconds: 60_000_000)
    queue.sync { network.clearTimer(id) }
    let first = queue.sync { count }
    XCTAssertGreaterThan(first, 0)
    try await Task.sleep(nanoseconds: 40_000_000)
    XCTAssertEqual(queue.sync { count }, first)
    queue.sync { network.close() }
    XCTAssertEqual(queue.sync { network.startTimer("timeout", 1) }, -1)
  }
}

/// Controlled provider transport; every domain operation still runs in the packaged JSC engine.
final class ChatProviderFixture: URLProtocol, URLSessionDataDelegate {
  private var relaySession: URLSession?
  private var relayTask: URLSessionDataTask?
  private static let lock = NSLock()
  private static var requestCount = 0
  private static var stopCount = 0
  static func reset() { lock.lock(); requestCount = 0; stopCount = 0; lock.unlock() }
  static var counts: (Int, Int) { lock.lock(); defer { lock.unlock() }; return (requestCount, stopCount) }
  override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "chat.isolated.invalid" }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func startLoading() {
    Self.lock.lock(); Self.requestCount += 1; Self.lock.unlock()
    if request.url?.path.hasPrefix("/real/") == true {
      guard let origin = ProcessInfo.processInfo.environment["KEECO_REAL_MODEL_ORIGIN"],
        let url = URL(string: origin), url.scheme == "http", url.port != nil,
        let host = url.host,
        host == "127.0.0.1" || host == URL(string: ProcessInfo.processInfo.environment["KEECO_PEER_FIXTURE_ORIGIN"] ?? "")?.host
      else {
        client?.urlProtocol(self, didFailWithError: URLError(.badURL))
        return
      }
      var forwarded = request
      forwarded.url = URL(string: origin + request.url!.path.replacingOccurrences(of: "/real", with: ""))!
      let configuration = URLSessionConfiguration.ephemeral
      configuration.protocolClasses = []
      let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
      relaySession = session
      relayTask = session.dataTask(with: forwarded)
      relayTask?.resume()
      return
    }
    let path = request.url!.path
    let status = path.contains("denied") ? 401 : 200
    let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["content-type": "text/event-stream"])!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    if status == 401 {
      client?.urlProtocol(self, didLoad: Data("{\"error\":{\"message\":\"invalid fixture credential\"}}".utf8))
      client?.urlProtocolDidFinishLoading(self)
      return
    }
    let answer = "原生会话流式回复：" + String(repeating: "文", count: 80)
    let delta = try! JSONSerialization.data(withJSONObject: ["choices": [["index": 0, "delta": ["content": answer]]]])
    client?.urlProtocol(self, didLoad: Data("data: \(String(data: delta, encoding: .utf8)!)\n\n".utf8))
    if path.contains("hold") { return }
    client?.urlProtocol(self, didLoad: Data("data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n".utf8))
    client?.urlProtocolDidFinishLoading(self)
  }
  override func stopLoading() {
    relayTask?.cancel(); relaySession?.invalidateAndCancel()
    Self.lock.lock(); Self.stopCount += 1; Self.lock.unlock()
  }
  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
    guard let http = response as? HTTPURLResponse else { completionHandler(.cancel); return }
    let headers = http.allHeaderFields.reduce(into: [String: String]()) { $0[String(describing: $1.key)] = String(describing: $1.value) }
    client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: http.statusCode, httpVersion: "HTTP/1.1", headerFields: headers)!, cacheStoragePolicy: .notAllowed)
    completionHandler(.allow)
  }
  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    client?.urlProtocol(self, didLoad: data)
  }
  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    if let error { client?.urlProtocol(self, didFailWithError: error) }
    else { client?.urlProtocolDidFinishLoading(self) }
    session.finishTasksAndInvalidate()
  }
}

final class KeeTrustedChatTests: XCTestCase {
  private func invoke(_ engine: KeeTrustedAbiEngine, _ entry: String, _ input: [String: Any]? = nil) async throws -> [String: Any] {
    let json = try input.map { String(data: try JSONSerialization.data(withJSONObject: $0), encoding: .utf8)! }
    let result: KeeTrustedAbiEngine.Settlement = await withCheckedContinuation { done in
      engine.invoke(entry, payloadJSON: json, deadlineMs: 45000) { done.resume(returning: $0) }
    }
    guard result.failureCode == nil, let body = result.resultJSON,
      let value = try JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any]
    else { throw NSError(domain: "NativeChatFixture", code: 1, userInfo: [NSLocalizedDescriptionKey: "\(entry): \(result.failureCode ?? "invalid response"): \(result.failureDetail ?? "")"]) }
    return value
  }
  private func open(_ file: URL, _ vault: KeeCredentialVault, socketTrustAnchor: Data? = nil) async throws -> KeeTrustedAbiEngine {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [ChatProviderFixture.self]
    let database = try KeeSqliteDatabase(path: file.path)
    let engine = KeeTrustedAbiEngine(carrierSource: try XCTUnwrap(KeeTrustedAbiEngine.carrierSource(bundle: .main)),
      sqlite: KeeSqliteDatabaseEdge(database: database), nativeVault: vault,
      networkConfiguration: config, socketTrustAnchor: socketTrustAnchor, clock: { Date().timeIntervalSince1970 * 1000 })
    addTeardownBlock {
      await withCheckedContinuation { done in engine.close { _ in done.resume() } }
      await withCheckedContinuation { done in engine.teardown { done.resume() } }
      XCTAssertTrue(database.isClosed)
    }
    let initialized: Result<Void, KeeTrustedAbiEngine.LifecycleFailure> = await withCheckedContinuation { done in
      engine.initialize(sessionTtlMs: 43_200_000, rememberMeTtlMs: 2_592_000_000) { done.resume(returning: $0) }
    }
    try initialized.get()
    _ = try await invoke(engine, "owner.bootstrap", ["userAgent": "isolated-ios-chat"])
    return engine
  }
  private func created(_ engine: KeeTrustedAbiEngine, _ entry: String, _ input: [String: Any]? = nil) async throws -> [String: Any] {
    let reply = try await invoke(engine, entry, input)
    XCTAssertEqual(reply["status"] as? Int, 201, entry)
    return try XCTUnwrap(reply["body"] as? [String: Any], entry)
  }
  private func submissionToken(_ engine: KeeTrustedAbiEngine) async throws -> String {
    let draft = try await created(engine, "session.draft.create")
    return try XCTUnwrap(draft["submissionToken"] as? String)
  }
  private func configure(_ engine: KeeTrustedAbiEngine, lane: String = "success") async throws {
    let key = "native-chat-\(lane)"
    let saved = try await created(engine, "model.provider.save", ["providerKey": key, "name": "Native chat fixture", "baseUrl": "https://chat.isolated.invalid/\(lane)/v1", "apiKey": "isolated-test-credential"])
    let providerId = try XCTUnwrap((saved["data"] as? [String: Any])?["id"] as? String)
    _ = try await created(engine, "model.model.save", ["providerId": providerId, "modelId": key, "displayName": "Native chat fixture"])
    _ = try await invoke(engine, "model.settings.save", ["defaultModelId": key])
  }
  private func submitted(_ engine: KeeTrustedAbiEngine) async throws -> ([String: Any], [String: Any]) {
    let token = try await submissionToken(engine)
    let input: [String: Any] = ["submissionToken": token, "kind": "advance", "text": "请在原生模拟器中回复。"]
    let result = try await invoke(engine, "session.input.submit", input)
    XCTAssertEqual(result["ok"] as? Bool, true)
    return (result, input)
  }
  private func wait(_ engine: KeeTrustedAbiEngine, sessionId: String, terminal: Bool = true) async throws -> [String: Any] {
    for _ in 0..<1200 {
      let page = try await pollRealEvents(engine, sessionId: sessionId)
      if terminal {
        if let events = page["events"] as? [[String: Any]], let settled = events.first(where: { $0["type"] as? String == "run.settled" }) {
          return try XCTUnwrap(settled["payload"] as? [String: Any])
        }
      } else if let previews = page["previews"] as? [Any], !previews.isEmpty { return page }
      try await Task.sleep(nanoseconds: 100_000_000)
    }
    throw KeePeerTls.Refusal(code: "chat_fixture_progress_timeout")
  }
  func testBoundedLargeResultsRoundTripAndRelease() async throws {
    guard let path = ProcessInfo.processInfo.environment["KEECO_TRANSFER_FIXTURE_PATH"] else { throw XCTSkip("isolated transfer fixture required") }
    let patch = try String(contentsOfFile: path, encoding: .utf8)
    let root = try keeTestDirectory("large-result-transfer")
    addTeardownBlock { try FileManager.default.removeItem(at: root) }
    let database = try KeeSqliteDatabase(path: root.appendingPathComponent("state.sqlite").path)
    let vault = KeeCredentialVault(keychainStore: KeeKeychainStore(backend: FakeKeychainBackend(), service: "test.keeco.large-result"))
    let engine = KeeTrustedAbiEngine(carrierSource: try XCTUnwrap(KeeTrustedAbiEngine.carrierSource(bundle: .main)), patchSource: patch, sqlite: KeeSqliteDatabaseEdge(database: database), nativeVault: vault, clock: { Date().timeIntervalSince1970 * 1000 })
    addTeardownBlock {
      await withCheckedContinuation { done in engine.close { _ in done.resume() } }
      await withCheckedContinuation { done in engine.teardown { done.resume() } }
      XCTAssertTrue(database.isClosed)
    }
    let initialized: Result<Void, KeeTrustedAbiEngine.LifecycleFailure> = await withCheckedContinuation { done in engine.initialize(sessionTtlMs: 43200000, rememberMeTtlMs: 2592000000) { done.resume(returning: $0) } }
    try initialized.get()
    func resident() -> UInt64 {
      var info = mach_task_basic_info(); var count = mach_msg_type_number_t(MemoryLayout<mach_task_basic_info>.size / MemoryLayout<integer_t>.size)
      let status = withUnsafeMutablePointer(to: &info) { pointer in pointer.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(MACH_TASK_BASIC_INFO), $0, &count) } }
      return status == KERN_SUCCESS ? UInt64(info.resident_size) : 0
    }
    let seeded = try await invoke(engine, "fixture.seed-memory", [:])
    // The isolated engine has initialized the real account and owners above.
    engine.bridgeContextProvider = { "{\"admissible\":true,\"capabilities\":{\"verified_mobile_runtime\":true}}" }

    var requestSequence = 0
    func bridge(_ operation: String, _ payload: [String: Any]?) async throws -> [String: Any] {
      requestSequence += 1
      let response = try await invoke(engine, "native.bridge", ["kind":"request", "protocol":["major":1,"minor":15], "key":String(format:"nb-%032x",requestSequence), "operation":operation, "payload":payload ?? [:]])
      XCTAssertEqual(response["kind"] as? String, "result")
      return try XCTUnwrap(response["result"] as? [String: Any])
    }
    let documentDescriptor = try await bridge("memory.document.get", try XCTUnwrap(seeded["scope"] as? [String: Any]))
    XCTAssertEqual(documentDescriptor["kind"] as? String, "keeco.result-transfer")
    XCTAssertEqual(documentDescriptor["sourceEntry"] as? String, "memory.document.get")
    let documentLength = try XCTUnwrap(documentDescriptor["byteLength"] as? Int)
    var documentBytes = Data(); documentBytes.reserveCapacity(documentLength)
    while documentBytes.count < documentLength {
      let part = try await bridge("result.read", ["transferId":documentDescriptor["transferId"]!, "sourceCallId":documentDescriptor["sourceCallId"]!, "offset":documentBytes.count])
      XCTAssertEqual(part["offset"] as? Int, documentBytes.count)
      documentBytes.append(try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(part["data"] as? String))))
      XCTAssertEqual(part["nextOffset"] as? Int, documentBytes.count)
    }
    XCTAssertEqual(SHA256.hash(data: documentBytes).map { String(format:"%02x",$0) }.joined(), documentDescriptor["sha256"] as? String)
    try autoreleasepool {
      let document = try XCTUnwrap(JSONSerialization.jsonObject(with: documentBytes) as? [String: Any])
      XCTAssertEqual((document["memory"] as? [String:Any])?["text"] as? String, String(repeating:"忆", count:1000000))
      XCTAssertEqual(document["revision"] as? Int, 1); XCTAssertEqual(document["private"] as? Bool, true)
    }
    documentBytes.removeAll(keepingCapacity:false)
    _ = try await bridge("result.release", ["transferId":documentDescriptor["transferId"]!, "sourceCallId":documentDescriptor["sourceCallId"]!])
    let accountAfterTransfer = try await invoke(engine, "owner.current")
    XCTAssertNotNil(accountAfterTransfer["accountId"])
    print("IOS_PRODUCTION_TRANSFER PASS bytes=\(documentLength) private=true revision=1 nativeBridge=true subsequentAccount=true")
    var executions = 0
    for round in 1...2 { for scenario in ["meeting", "memory", "near-limit"] {
      await withCheckedContinuation { done in engine.probeCollectGarbage { done.resume() } }
      print("IOS_TRANSFER before round=\(round) scenario=\(scenario) resident=\(resident())")
      let descriptor = try await invoke(engine, "session.items", ["scenario": scenario])
      XCTAssertEqual(descriptor["kind"] as? String, "keeco.result-transfer")
      XCTAssertEqual(descriptor["sourceEntry"] as? String, "session.items")
      let length = try XCTUnwrap(descriptor["byteLength"] as? Int)
      XCTAssertGreaterThan(length, 262144); XCTAssertLessThanOrEqual(length, 8 * 1024 * 1024)
      var bytes = Data(); bytes.reserveCapacity(length)
      while bytes.count < length {
        let chunk = try await invoke(engine, "result.read", ["transferId": descriptor["transferId"]!, "sourceCallId": descriptor["sourceCallId"]!, "offset": bytes.count])
        XCTAssertEqual(chunk["offset"] as? Int, bytes.count)
        let decoded = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(chunk["data"] as? String)))
        XCTAssertGreaterThan(decoded.count, 0); XCTAssertLessThanOrEqual(decoded.count, 65536)
        bytes.append(decoded)
        XCTAssertEqual(chunk["nextOffset"] as? Int, bytes.count)
        XCTAssertEqual(chunk["done"] as? Bool, bytes.count == length)
      }
      XCTAssertEqual(SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined(), descriptor["sha256"] as? String)
      try autoreleasepool {
        let logical = try XCTUnwrap(JSONSerialization.jsonObject(with: bytes) as? [String: Any])
        if scenario == "near-limit" { XCTAssertEqual((logical["text"] as? String)?.count, 2790000) }
        else { XCTAssertEqual((logical["items"] as? [Any])?.count, 1) }
      }
      bytes.removeAll(keepingCapacity: false)
      print("IOS_TRANSFER peak round=\(round) scenario=\(scenario) bytes=\(length) resident=\(resident())")
      _ = try await invoke(engine, "result.release", ["transferId": descriptor["transferId"]!, "sourceCallId": descriptor["sourceCallId"]!])
      executions += 1
      let usage = try await invoke(engine, "fixture.usage", [:])
      XCTAssertEqual(usage["sourceExecutions"] as? Int, executions)
      XCTAssertEqual(usage["active"] as? Int, 0); XCTAssertEqual(usage["bytes"] as? Int, 0)
      await withCheckedContinuation { done in engine.probeCollectGarbage { done.resume() } }
      print("IOS_TRANSFER released round=\(round) scenario=\(scenario) resident=\(resident())")
    } }
    await withCheckedContinuation { done in engine.close { _ in done.resume() } }
    await withCheckedContinuation { done in engine.teardown { done.resume() } }
    print("IOS_TRANSFER closed resident=\(resident())")
  }

  func testNativeChatPersistsReplaysAndRestarts() async throws {
    ChatProviderFixture.reset()
    let root = try keeTestDirectory("native-chat")
    addTeardownBlock { try FileManager.default.removeItem(at: root) }
    let vault = KeeCredentialVault(keychainStore: KeeKeychainStore(backend: FakeKeychainBackend(), service: "test.keeco.chat.\(ProcessInfo.processInfo.globallyUniqueString)"))
    let engine = try await open(root.appendingPathComponent("chat.sqlite"), vault)
    try await configure(engine)
    let (sent, input) = try await submitted(engine)
    let id = try XCTUnwrap(sent["sessionId"] as? String)
    let settled = try await wait(engine, sessionId: id)
    XCTAssertEqual(settled["status"] as? String, "succeeded")
    let history = try await invoke(engine, "session.history", ["sessionId": id])
    let transcript = String(data: try JSONSerialization.data(withJSONObject: history), encoding: .utf8)!
    XCTAssertTrue(transcript.contains("原生会话流式回复"), transcript)
    let replay = try await invoke(engine, "session.input.submit", input)
    XCTAssertEqual(replay["replayed"] as? Bool, true)
    XCTAssertEqual(replay["inputId"] as? String, sent["inputId"] as? String)
    XCTAssertEqual(ChatProviderFixture.counts.0, 1)
    await withCheckedContinuation { done in engine.close { _ in done.resume() } }
    let reopened = try await open(root.appendingPathComponent("chat.sqlite"), vault)
    let restored = try await invoke(reopened, "session.history", ["sessionId": id])
    XCTAssertTrue(String(data: try JSONSerialization.data(withJSONObject: restored), encoding: .utf8)!.contains("原生会话流式回复"))
  }
  func testNativeStopAndCredentialFailureRecover() async throws {
    ChatProviderFixture.reset()
    let root = try keeTestDirectory("native-chat-cancel")
    addTeardownBlock { try FileManager.default.removeItem(at: root) }
    let vault = KeeCredentialVault(keychainStore: KeeKeychainStore(backend: FakeKeychainBackend(), service: "test.keeco.chat.cancel.\(ProcessInfo.processInfo.globallyUniqueString)"))
    let engine = try await open(root.appendingPathComponent("chat.sqlite"), vault)
    try await configure(engine, lane: "hold")
    let (sent, _) = try await submitted(engine)
    let id = try XCTUnwrap(sent["sessionId"] as? String)
    _ = try await wait(engine, sessionId: id, terminal: false)
    let stop = try await invoke(engine, "session.control", ["sessionId": id, "controlToken": "native-stop-00000001", "action": "stop"])
    XCTAssertEqual(stop["ok"] as? Bool, true)
    let cancelled = try await wait(engine, sessionId: id)
    XCTAssertEqual(cancelled["status"] as? String, "canceled")
    XCTAssertGreaterThan(ChatProviderFixture.counts.1, 0)
    try await configure(engine, lane: "denied")
    let (failed, _) = try await submitted(engine)
    let failure = try await wait(engine, sessionId: try XCTUnwrap(failed["sessionId"] as? String))
    XCTAssertEqual(failure["status"] as? String, "failed")
    try await configure(engine)
    let (next, _) = try await submitted(engine)
    let recovered = try await wait(engine, sessionId: try XCTUnwrap(next["sessionId"] as? String))
    XCTAssertEqual(recovered["status"] as? String, "succeeded")
  }

  @MainActor func testNativeRecorderFormats() async throws {
    let web = WKWebView(frame: .zero)
    let result = try await web.evaluateJavaScript("JSON.stringify({recorder:typeof MediaRecorder,webm:typeof MediaRecorder!=='undefined'&&MediaRecorder.isTypeSupported('audio/webm;codecs=opus'),mp4:typeof MediaRecorder!=='undefined'&&MediaRecorder.isTypeSupported('audio/mp4'),gum:!!navigator.mediaDevices?.getUserMedia})")
    print("NATIVE_RECORDER_FORMATS: \(result)")
    XCTAssertNotNil(result)
  }

  func testNativeMeetingRestoresInterruptedCapture() async throws {
    let root = try keeTestDirectory("native-meeting")
    addTeardownBlock { try FileManager.default.removeItem(at: root) }
    let vault = KeeCredentialVault(keychainStore: KeeKeychainStore(backend: FakeKeychainBackend(), service: "test.keeco.meeting.\(ProcessInfo.processInfo.globallyUniqueString)"))
    let file = root.appendingPathComponent("meeting.sqlite")
    let engine = try await open(file, vault)
    let created = try await invoke(engine, "session.create", ["title": "会议恢复验证"])
    let id = try XCTUnwrap(created["sessionId"] as? String)
    let started = try await invoke(engine, "meeting.command", ["sessionId": id, "command": ["action": "start"]])
    let meeting = try XCTUnwrap(started["meeting"] as? [String: Any])
    let capture = try XCTUnwrap(meeting["captureId"] as? String)
    _ = try await invoke(engine, "meeting.command", ["sessionId": id, "command": ["action": "append", "position": 1, "elapsedMs": 1200, "captureId": capture, "text": "本轮只确认原生宿主退出后能恢复已经保存的会议原文。"]])
    await withCheckedContinuation { done in engine.close { _ in done.resume() } }
    let reopened = try await open(file, vault)
    let restored = try await invoke(reopened, "meeting.get", ["sessionId": id])
    let recovered = try XCTUnwrap(restored["meeting"] as? [String: Any])
    XCTAssertEqual(recovered["status"] as? String, "interrupted")
    XCTAssertEqual((recovered["sources"] as? [Any])?.count, 1)
    let resumed = try await invoke(reopened, "meeting.command", ["sessionId": id, "command": ["action": "start"]])
    let next = try XCTUnwrap(resumed["meeting"] as? [String: Any])
    XCTAssertNotEqual(next["captureId"] as? String, capture)
    let ended = try await invoke(reopened, "meeting.command", ["sessionId": id, "command": ["action": "state", "status": "ended", "durationMs": 2400, "captureId": next["captureId"]!]])
    XCTAssertEqual((ended["meeting"] as? [String: Any])?["status"] as? String, "ended")
  }

  private var realCursors: [String: String] = [:]
  private var realPreviewSeq: [String: Int] = [:]
  private var realEvents: [String: [[String: Any]]] = [:]
  private func pollRealEvents(_ engine: KeeTrustedAbiEngine, sessionId: String) async throws -> [String: Any] {
    var input: [String: Any] = ["sessionId": sessionId]
    if let cursor = realCursors[sessionId] { input["cursor"] = cursor }
    if let seq = realPreviewSeq[sessionId] { input["previewSeq"] = seq }
    var page = try await invoke(engine, "session.events.poll", input)
    realCursors[sessionId] = page["cursor"] as? String
    realPreviewSeq[sessionId] = page["nextPreviewSeq"] as? Int
    realEvents[sessionId, default: []].append(contentsOf: page["events"] as? [[String: Any]] ?? [])
    page["events"] = realEvents[sessionId] ?? []
    return page
  }

  func testAuthorizedRealAudioMeeting() async throws {
    guard let origin = ProcessInfo.processInfo.environment["KEECO_REAL_MODEL_ORIGIN"] else { throw XCTSkip("isolated real speech gateway required") }
    let network = URLSession(configuration: .ephemeral); defer { network.invalidateAndCancel() }
    let (data, _) = try await network.data(from: URL(string: origin + "/native-asr-config")!)
    let config = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    let pcm = try XCTUnwrap(Data(base64Encoded: config["pcmBase64"] as! String))
    let root = try keeTestDirectory("real-audio-meeting"); addTeardownBlock { try FileManager.default.removeItem(at: root) }
    let vault = KeeCredentialVault(keychainStore: KeeKeychainStore(backend: FakeKeychainBackend(), service: "test.keeco.real-audio.\(ProcessInfo.processInfo.globallyUniqueString)"))
    let engine = try await open(root.appendingPathComponent("audio.sqlite"), vault, socketTrustAnchor: Data(base64Encoded: config["certificateBase64"] as! String))
    let preference = try await invoke(engine, "speech.preference.save", ["mode": "stream", "provider": "openai_compatible", "providerConfig": ["baseUrl": config["url"]!, "apiKey": config["apiKey"]!]])
    XCTAssertNotEqual((preference["providerConfig"] as? [String: Any])?["apiKey"] as? String, config["apiKey"] as? String)
    let opened = try await invoke(engine, "speech.open", [:])
    let stream = try XCTUnwrap(opened["streamId"] as? String, String(describing: opened))
    for offset in stride(from: 0, to: pcm.count, by: 3200) {
      let reply = try await invoke(engine, "speech.send", ["streamId": stream, "pcmBase64": pcm.subdata(in: offset..<min(offset + 3200, pcm.count)).base64EncodedString()])
      XCTAssertNotEqual(reply["ok"] as? Bool, false)
      try await Task.sleep(nanoseconds: 60_000_000)
    }
    _ = try await invoke(engine, "speech.finish", ["streamId": stream])
    var text = ""; var ended = false
    for _ in 0..<400 {
      let events = try await invoke(engine, "speech.poll", ["streamId": stream])["events"] as? [[String: Any]] ?? []
      for event in events {
        XCTAssertNotEqual(event["type"] as? String, "error", String(describing: event))
        if event["type"] as? String == "final" { text += (event["text"] as? String ?? "") }
        if event["type"] as? String == "ended" { ended = true }
      }
      if ended { break }; try await Task.sleep(nanoseconds: 100_000_000)
    }
    XCTAssertTrue(ended); XCTAssertGreaterThan(text.count, 8)
    print("REAL_AUDIO_TRANSCRIPT " + text)
    let upload = try await invoke(engine, "attachment.begin", ["name": "meeting.pcm", "mediaType": "audio/L16", "sizeBytes": pcm.count])
    let uploadId = try XCTUnwrap(upload["uploadId"] as? String)
    for offset in stride(from: 0, to: pcm.count, by: 65536) {
      _ = try await invoke(engine, "attachment.append", ["uploadId": uploadId, "offset": offset, "data": pcm.subdata(in: offset..<min(offset + 65536, pcm.count)).base64EncodedString()])
    }
    let attachment = try await invoke(engine, "attachment.commit", ["uploadId": uploadId]); let attachmentId = try XCTUnwrap(attachment["id"] as? String, String(describing: attachment))
    let reader = try await invoke(engine, "attachment.read.open", ["id": attachmentId]); let readId = try XCTUnwrap(reader["readId"] as? String)
    var restored = Data()
    while restored.count < pcm.count {
      let chunk = try await invoke(engine, "attachment.read", ["readId": readId, "offset": restored.count])
      restored.append(try XCTUnwrap(Data(base64Encoded: chunk["data"] as! String)))
    }
    XCTAssertEqual(restored, pcm); _ = try await invoke(engine, "attachment.read.close", ["readId": readId])
    let created = try await invoke(engine, "session.create", ["title": "录音转写与附件恢复"]); let id = try XCTUnwrap(created["sessionId"] as? String)
    let started = try await invoke(engine, "meeting.command", ["sessionId": id, "command": ["action": "start"]]); let capture = try XCTUnwrap((started["meeting"] as? [String: Any])?["captureId"] as? String)
    _ = try await invoke(engine, "meeting.command", ["sessionId": id, "command": ["action": "append", "position": 1, "elapsedMs": 0, "captureId": capture, "text": text]])
    let saved = try await invoke(engine, "meeting.command", ["sessionId": id, "command": ["action": "audio", "id": attachmentId, "segment": ["captureId": capture, "sequence": 0, "startMs": 0, "endMs": pcm.count / 32, "complete": true]]])
    XCTAssertNotEqual(saved["ok"] as? Bool, false, String(describing: saved))
    _ = try await invoke(engine, "meeting.command", ["sessionId": id, "command": ["action": "state", "status": "ended", "durationMs": pcm.count / 32, "captureId": capture]])

    let provider = try await invoke(engine, "model.provider.save", ["providerKey": "authorized-audio-model", "name": "Authorized model", "baseUrl": "https://chat.isolated.invalid/real/v1", "apiKey": config["modelApiKey"]!])
    _ = try await invoke(engine, "model.model.save", ["providerId": (provider["provider"] as! [String: Any])["id"]!, "modelId": config["modelId"]!, "displayName": config["modelName"]!])
    _ = try await invoke(engine, "model.settings.save", ["defaultModelId": config["modelId"]!])
    _ = try await invoke(engine, "meeting.command", ["sessionId": id, "command": ["action": "analyze", "modelId": config["modelId"]!]])
    let settled = try await wait(engine, sessionId: id)
    XCTAssertEqual(settled["status"] as? String, "succeeded")
    let result = try await invoke(engine, "meeting.get", ["sessionId": id])["meeting"] as? [String: Any]
    XCTAssertEqual(result?["finalized"] as? Bool, true)
    XCTAssertEqual(result?["processedThrough"] as? Int, 1)
    print("REAL_AUDIO_DIGEST " + String(describing: result?["digest"]))
    await withCheckedContinuation { done in engine.close { _ in done.resume() } }
    let reopened = try await open(root.appendingPathComponent("audio.sqlite"), vault)
    let recovered = try await invoke(reopened, "meeting.get", ["sessionId": id])["meeting"] as? [String: Any]
    XCTAssertEqual(recovered?["audioIds"] as? [String], [attachmentId])
    XCTAssertEqual(recovered?["finalized"] as? Bool, true)
    let metadata = try await invoke(reopened, "attachment.metadata", ["id": attachmentId])
    XCTAssertEqual(metadata["sizeBytes"] as? Int, pcm.count)
  }

  func testAuthorizedRealModelMeeting() async throws {
    guard let origin = ProcessInfo.processInfo.environment["KEECO_REAL_MODEL_ORIGIN"],
      origin.range(of: "^http://127\\.0\\.0\\.1:[0-9]+$", options: .regularExpression) != nil
    else { throw XCTSkip("explicit isolated real-model gateway required") }
    let session = URLSession(configuration: .ephemeral)
    defer { session.invalidateAndCancel() }
    let (data, _) = try await session.data(from: URL(string: origin + "/native-config")!)
    let config = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    let root = try keeTestDirectory("real-model-meeting")
    addTeardownBlock { try FileManager.default.removeItem(at: root) }
    let vault = KeeCredentialVault(keychainStore: KeeKeychainStore(backend: FakeKeychainBackend(), service: "test.keeco.real-chat.\(ProcessInfo.processInfo.globallyUniqueString)"))
    let file = root.appendingPathComponent("chat.sqlite")
    var engine = try await open(file, vault)
    let provider = try await invoke(engine, "model.provider.save", ["providerKey": "authorized-real-model", "name": "Authorized model", "baseUrl": "https://chat.isolated.invalid/real/v1", "apiKey": config["apiKey"]!])
    _ = try await invoke(engine, "model.model.save", ["providerId": (provider["provider"] as! [String: Any])["id"]!, "modelId": config["modelId"]!, "displayName": config["modelName"]!])
    _ = try await invoke(engine, "model.settings.save", ["defaultModelId": config["modelId"]!])
    let created = try await invoke(engine, "session.create", ["title": "试用会议助手的安排"])
    let id = try XCTUnwrap(created["sessionId"] as? String)
    let started = try await invoke(engine, "meeting.command", ["sessionId": id, "command": ["action": "start"]])
    let capture = try XCTUnwrap((started["meeting"] as? [String: Any])?["captureId"] as? String)
    let sources = [
      "王晨：下周邀请五位同事试用会议助手，先测录音中断恢复和原文追溯。出现录音丢失或纪要编造事实，就先不开放试用。",
      "李宁：我确认负责周二上午的录音恢复检查，下午把结果发给王晨。纪要追溯由谁负责还没有确定，不能写成已分配任务。",
      "王晨：那我们先按这个安排。试用时间仍待确认，等两项检查结果出来后再定。"
    ]
    for (index, text) in sources.enumerated() {
      _ = try await invoke(engine, "meeting.command", ["sessionId": id, "command": ["action": "append", "position": index + 1, "elapsedMs": index * 10000, "captureId": capture, "text": text]])
    }
    _ = try await invoke(engine, "meeting.command", ["sessionId": id, "command": ["action": "state", "status": "ended", "durationMs": 30000, "captureId": capture]])
    let capabilities = try await invoke(engine, "permission.activity.list", [:])["capabilities"] as? [[String: Any]] ?? []
    let cap = try XCTUnwrap(capabilities.first { $0["id"] as? String == "meeting.notes.update" })
    let retired = try await invoke(engine, "capability.mode.set", ["capability": cap["id"]!, "definitionDigest": cap["definitionDigest"]!, "revision": cap["settingsRevision"]!, "mode": "ask"])
    XCTAssertEqual(retired["status"] as? Int, 410)
    XCTAssertEqual(retired["code"] as? String, "capability_settings_retired")
    let analyzed = try await invoke(engine, "meeting.command", ["sessionId": id, "command": ["action": "analyze", "modelId": config["modelId"]!]])
    XCTAssertNil(analyzed["ok"] as? Bool == false ? analyzed["message"] : nil)
    var meeting: [String: Any] = [:]
    var approvalVerified = false
    for _ in 0..<1800 {
      let detail = try await invoke(engine, "session.detail", ["sessionId": id])
      if let runId = (detail["liveRun"] as? [String: Any])?["runId"] as? String {
        let approvals = try await invoke(engine, "run.approvals", ["runId": runId])["approvals"] as? [[String: Any]] ?? []
        if let pending = approvals.first(where: { $0["status"] as? String == "pending" }) {
          XCTAssertEqual(pending["capabilityId"] as? String, "meeting.notes.update")
          if !approvalVerified {
            await withCheckedContinuation { done in engine.close { _ in done.resume() } }
            engine = try await open(file, vault)
            let wrong = try await invoke(engine, "run.approval.decide", ["runId": runId, "callId": pending["callId"]!, "requestDigest": String(repeating: "f", count: 64), "decision": "approved"])
            XCTAssertEqual(wrong["status"] as? Int, 409)
          }
          let accepted = try await invoke(engine, "run.approval.decide", ["runId": runId, "callId": pending["callId"]!, "requestDigest": pending["requestDigest"]!, "decision": "approved"])
          XCTAssertNotEqual(accepted["ok"] as? Bool, false); approvalVerified = true
        }
      }
      let state = try await invoke(engine, "meeting.get", ["sessionId": id])
      meeting = state["meeting"] as? [String: Any] ?? [:]
      if meeting["finalized"] as? Bool == true { break }
      try await Task.sleep(nanoseconds: 100_000_000)
    }
    XCTAssertTrue(approvalVerified, "actual model write must wait for exact approval and survive restart")
    print("NATIVE_REAL_APPROVAL: explicit ask, restart, stale digest refused, exact model write approved")
    XCTAssertEqual(meeting["finalized"] as? Bool, true, "real model must save the shared meeting digest")
    XCTAssertEqual(meeting["processedThrough"] as? Int, 3)
    let settled = try await wait(engine, sessionId: id)
    XCTAssertEqual(settled["status"] as? String, "succeeded")
    let digest = try XCTUnwrap(meeting["digest"] as? [String: Any])
    let text = String(data: try JSONSerialization.data(withJSONObject: digest, options: [.sortedKeys]), encoding: .utf8)!
    print("NATIVE_REAL_MEETING_DIGEST: \(text)")
    XCTAssertTrue(text.contains("李宁"))
    XCTAssertTrue(text.contains("待确认") || text.contains("未确定"))
  }

  func testAuthorizedRealModelConversation() async throws {
    guard let origin = ProcessInfo.processInfo.environment["KEECO_REAL_MODEL_ORIGIN"],
      origin.range(of: "^http://127\\.0\\.0\\.1:[0-9]+$", options: .regularExpression) != nil
    else { throw XCTSkip("explicit isolated real-model gateway required") }
    let session = URLSession(configuration: .ephemeral)
    defer { session.invalidateAndCancel() }
    let (data, _) = try await session.data(from: URL(string: origin + "/native-config")!)
    let config = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    let root = try keeTestDirectory("real-model-chat")
    addTeardownBlock { try FileManager.default.removeItem(at: root) }
    let vault = KeeCredentialVault(keychainStore: KeeKeychainStore(backend: FakeKeychainBackend(), service: "test.keeco.real-chat.\(ProcessInfo.processInfo.globallyUniqueString)"))
    let file = root.appendingPathComponent("chat.sqlite")
    let engine = try await open(file, vault)
    let provider = try await created(engine, "model.provider.save", ["providerKey": "authorized-real-model", "name": "Authorized model", "baseUrl": "https://chat.isolated.invalid/real/v1", "apiKey": config["apiKey"]!])
    let providerId = try XCTUnwrap((provider["data"] as? [String: Any])?["id"] as? String)
    _ = try await created(engine, "model.model.save", ["providerId": providerId, "modelId": config["modelId"]!, "displayName": config["modelName"]!])
    _ = try await invoke(engine, "model.settings.save", ["defaultModelId": config["modelId"]!])
    let scopes = try await invoke(engine, "memory.scopes", [:])["scopes"] as? [[String: Any]] ?? []
    let personal = try XCTUnwrap(scopes.first { $0["kind"] as? String == "personal" })
    let memoryScope: [String: Any] = ["kind": "personal", "id": personal["id"]!]
    _ = try await invoke(engine, "memory.document.save", ["scope": memoryScope, "commandId": "native-real-plan-memory", "memory": ["text": "团队验证计划偏好：每天先写发布阻断条件，再写负责人和可核验的证据；未确认的负责人必须写待确认。"]])
    let token = try await submissionToken(engine)
    let first = try await invoke(engine, "session.input.submit", ["submissionToken": token, "kind": "advance", "text": "我们准备在下周给小团队试用一款桌面和手机都能用的会议助手。团队只有两名工程师，当前录音中断后的恢复和会议纪要的依据可追溯还没有充分验证。请帮我安排一个现实的三天验证计划，说明哪些问题必须阻止发布，以及如何让非技术同事参与测试。用三百字左右说明，不要泛泛罗列功能。"])
    let id = try XCTUnwrap(first["sessionId"] as? String)
    let result = try await wait(engine, sessionId: id)
    XCTAssertEqual(result["status"] as? String, "succeeded")
    let history = try await invoke(engine, "session.history", ["sessionId": id])
    let answers = (history["items"] as? [[String: Any]] ?? []).filter { $0["kind"] as? String == "agent_message" }.compactMap { ($0["payload"] as? [String: Any])?["text"] as? String }.filter { !$0.isEmpty }
    XCTAssertTrue(answers.contains { $0.count > 80 })
    print("NATIVE_REAL_ASSISTANT_FIRST: \(answers.first ?? "")")
    let memoryEvents = try await pollRealEvents(engine, sessionId: id)["events"] as? [[String: Any]] ?? []
    let memoryEvent = try XCTUnwrap(memoryEvents.first { $0["type"] as? String == "memory.used" })
    let memoryPayload = try XCTUnwrap((memoryEvent["payload"] as? [String: Any])?["memory"] as? [String: Any])
    let memoryTrace = try await invoke(engine, "memory.call", ["sessionId": id, "itemId": memoryPayload["callItemId"]!])
    XCTAssertEqual(memoryTrace["state"] as? String, "entered"); XCTAssertEqual(memoryTrace["restricted"] as? Bool, false)
    XCTAssertTrue((memoryTrace["materials"] as? [[String: Any]] ?? []).contains { $0["reason"] as? String == "selected" && ($0["text"] as? String ?? "").contains("发布阻断条件") })
    print("NATIVE_REAL_MEMORY: authoritative selected material entered, event and trace verified")

    await withCheckedContinuation { done in engine.close { _ in done.resume() } }
    let reopened = try await open(file, vault)
    let restoredMemory = try await invoke(reopened, "memory.document.get", memoryScope)
    XCTAssertTrue(((restoredMemory["memory"] as? [String: Any])?["text"] as? String ?? "").contains("发布阻断条件"))
    let nextToken = try await submissionToken(reopened)
    let next = try await invoke(reopened, "session.input.submit", ["sessionId": id, "submissionToken": nextToken, "kind": "advance", "text": "刚收到新情况：其中一名工程师第二天上午无法参与，非技术同事只能提供两个二十分钟的测试时段。请根据刚才的计划重新安排，把必须保留的验证和可以推后的内容分开，用三段简短说明取舍。"])
    let inputId = try XCTUnwrap(next["inputId"] as? String)
    var finalHistory: [String: Any] = [:]
    for _ in 0..<1200 {
      finalHistory = try await invoke(reopened, "session.history", ["sessionId": id])
      let items = finalHistory["items"] as? [[String: Any]] ?? []
      let response = items.filter { $0["kind"] as? String == "agent_message" }.compactMap { $0["payload"] as? [String: Any] }.first { ($0["answeringInputSeq"] as? Int == 2) && (($0["text"] as? String)?.count ?? 0) > 80 }
      let events = try await pollRealEvents(reopened, sessionId: id)["events"] as? [[String: Any]] ?? []
      let successful = events.filter { $0["type"] as? String == "run.settled" && ($0["payload"] as? [String: Any])?["status"] as? String == "succeeded" }
      if let response, successful.count >= 2 { print("NATIVE_REAL_ASSISTANT_FOLLOWUP: \(response["text"] as? String ?? "")"); break }
      try await Task.sleep(nanoseconds: 100_000_000)
    }
    let transcript = String(data: try JSONSerialization.data(withJSONObject: finalHistory), encoding: .utf8)!
    XCTAssertTrue(transcript.contains(inputId))
    let replies = (finalHistory["items"] as? [[String: Any]] ?? []).filter { $0["kind"] as? String == "agent_message" }.compactMap { $0["payload"] as? [String: Any] }.filter { ($0["answeringInputSeq"] as? Int == 2) && (($0["text"] as? String)?.count ?? 0) > 80 }
    XCTAssertFalse(replies.isEmpty, "real follow-up must persist after the process restart")
  }
}
