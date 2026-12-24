import CryptoKit
import Darwin
import Foundation
import Network

/// Bounded HTTPS and timers for the shared trusted ABI. No account, grant or routing policy.
/// All state and callbacks use one serial queue; JavaScript is never called on a network worker.
final class KeeTrustedNetwork: NSObject, URLSessionDataDelegate, URLSessionTaskDelegate {
  private final class Job {
    let task: URLSessionDataTask
    var buffer = Data()
    var received = 0
    var headers = false
    var reading = false
    var suspended = false
    var complete = false
    var terminal = false
    init(_ task: URLSessionDataTask) { self.task = task }
  }
  private let queue: DispatchQueue
  private var session: URLSession!
  private var jobs: [Int: Job] = [:]
  private var timers: [Int: DispatchSourceTimer] = [:]
  private var nextTimer = 0
  private var closed = false
  var sink: (([[String: Any]]) -> Void)?

  init(queue: DispatchQueue, configuration: URLSessionConfiguration = .ephemeral) {
    self.queue = queue
    super.init()
    configuration.httpCookieStorage = nil
    configuration.httpShouldSetCookies = false
    configuration.urlCredentialStorage = nil
    configuration.urlCache = nil
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    configuration.httpMaximumConnectionsPerHost = 4
    configuration.tlsMinimumSupportedProtocolVersion = .TLSv12
    let delegateQueue = OperationQueue()
    delegateQueue.maxConcurrentOperationCount = 1
    delegateQueue.underlyingQueue = queue
    session = URLSession(configuration: configuration, delegate: self, delegateQueue: delegateQueue)
  }

  func open(_ input: [String: Any]) -> [String: Any] {
    dispatchPrecondition(condition: .onQueue(queue))
    guard !closed, jobs.count < 32 else { return ["__error__": "busy"] }
    guard let raw = input["url"] as? String, raw.utf8.count <= 8192,
      let url = URL(string: raw), url.scheme?.lowercased() == "https", url.host != nil,
      url.user == nil, url.password == nil,
      let method = input["method"] as? String,
      method.range(of: "^[A-Z]{1,16}$", options: .regularExpression) != nil,
      let timeout = input["timeoutMs"] as? Double, timeout.isFinite,
      timeout.rounded() == timeout, (1000...600000).contains(timeout),
      let headers = input["headers"] as? [String: String], headers.count <= 64,
      input["body"] is String || input["body"] is NSNull
    else { return ["__error__": "invalid"] }
    let forbidden: Set<String> = [
      "host", "connection", "content-length", "transfer-encoding", "upgrade", "proxy-authorization",
      "proxy-authenticate", "keep-alive", "te", "trailer", "cookie",
    ]
    var size = 0
    for (key, value) in headers {
      size += key.utf8.count + value.utf8.count
      guard key.utf8.count <= 256, value.utf8.count <= 8192,
        key.range(of: "^[!#$%&'*+.^_`|~0-9A-Za-z-]+$", options: .regularExpression) != nil,
        !value.contains("\r"), !value.contains("\n"), !forbidden.contains(key.lowercased())
      else { return ["__error__": "invalid"] }
    }
    let body = (input["body"] as? String)?.data(using: .utf8)
    guard size <= 65536, (body?.count ?? 0) <= 8 * 1024 * 1024 else {
      return ["__error__": "too_large"]
    }
    // Retained bodies belong to live native tasks, including cancelled tasks awaiting completion.
    let retained = jobs.values.reduce(0) { $0 + ($1.task.originalRequest?.httpBody?.count ?? 0) }
    guard retained + (body?.count ?? 0) <= 16 * 1024 * 1024 else { return ["__error__": "busy"] }
    var request = URLRequest(url: url, timeoutInterval: timeout / 1000)
    request.httpMethod = method
    request.allHTTPHeaderFields = headers
    request.httpBody = body
    let task = session.dataTask(with: request)
    jobs[task.taskIdentifier] = Job(task)
    task.resume()
    return ["jobId": task.taskIdentifier]
  }

  func read(_ id: Int) {
    guard let job = jobs[id], !job.terminal else { return }
    guard job.headers, !job.reading else {
      finish(job, "protocol")
      return
    }
    job.reading = true
    flush(job)
  }

  func cancel(_ id: Int) { if let job = jobs[id] { finish(job, "cancelled") } }

  private func flush(_ job: Job) {
    guard job.reading, !job.terminal else { return }
    if !job.buffer.isEmpty {
      let bytes = job.buffer.prefix(16384)
      // The JSC wire carries one UTF-16 code unit per byte, including split UTF-8 sequences.
      guard let text = NSString(data: bytes, encoding: String.Encoding.isoLatin1.rawValue) else {
        finish(job, "protocol")
        return
      }
      if bytes.count == job.buffer.count {
        job.buffer = Data()
      } else {
        job.buffer.removeFirst(bytes.count)
      }
      job.reading = false
      sink?([["kind": "http_chunk", "jobId": job.task.taskIdentifier, "b": text]])
    } else if job.complete {
      job.reading = false
      job.terminal = true
      jobs.removeValue(forKey: job.task.taskIdentifier)
      sink?([["kind": "http_end", "jobId": job.task.taskIdentifier]])
    }
    if job.suspended && job.buffer.count < 32768 {
      job.suspended = false
      job.task.resume()
    }
  }

  private func finish(_ job: Job, _ code: String) {
    guard !job.terminal else { return }
    job.terminal = true
    job.buffer.removeAll()
    if job.suspended {
      job.suspended = false
      job.task.resume()
    }
    job.task.cancel()
    if job.complete { jobs.removeValue(forKey: job.task.taskIdentifier) }
    sink?([["kind": "http_error", "jobId": job.task.taskIdentifier, "code": code]])
  }

  func startTimer(_ kind: String, _ delay: Double) -> Int {
    guard !closed, timers.count < 512, ["timeout", "interval"].contains(kind),
      delay.isFinite, delay >= 0, delay <= 2_147_483_647
    else { return -1 }
    nextTimer += 1
    let id = nextTimer
    let timer = DispatchSource.makeTimerSource(queue: queue)
    let interval = max(1, delay) / 1000
    timer.schedule(
      deadline: .now() + interval, repeating: kind == "interval" ? interval : .infinity)
    timer.setEventHandler { [weak self] in
      guard let self, !self.closed, self.timers[id] != nil else { return }
      if kind == "timeout" { self.clearTimer(id) }
      self.sink?([["kind": "timer", "id": id]])
    }
    timers[id] = timer
    timer.resume()
    return id
  }

  func clearTimer(_ id: Int) { timers.removeValue(forKey: id)?.cancel() }

  func close() {
    guard !closed else { return }
    closed = true
    for job in Array(jobs.values) { finish(job, "cancelled") }
    for timer in timers.values { timer.cancel() }
    timers.removeAll()
    sink = nil
    session.invalidateAndCancel()
  }

  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }

  func urlSession(
    _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    guard let job = jobs[dataTask.taskIdentifier], !job.terminal,
      let response = response as? HTTPURLResponse
    else {
      completionHandler(.cancel)
      return
    }
    var headers: [String: String] = [:]
    var size = 0
    for (key, value) in response.allHeaderFields {
      let name = String(describing: key).lowercased()
      let text = String(describing: value)
      size += name.utf8.count + text.utf8.count
      guard name.utf8.count <= 256, text.utf8.count <= 8192, size <= 65536, headers.count < 64
      else {
        finish(job, "too_large")
        completionHandler(.cancel)
        return
      }
      if name != "set-cookie" { headers[name] = text }
    }
    guard response.expectedContentLength <= 64 * 1024 * 1024 else {
      finish(job, "too_large")
      completionHandler(.cancel)
      return
    }
    job.headers = true
    sink?([
      [
        "kind": "http_headers", "jobId": dataTask.taskIdentifier, "status": response.statusCode,
        "headers": headers,
      ]
    ])
    completionHandler(.allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard let job = jobs[dataTask.taskIdentifier], !job.terminal else { return }
    job.received += data.count
    guard job.received <= 64 * 1024 * 1024, job.buffer.count + data.count <= 512 * 1024 else {
      finish(job, "too_large")
      return
    }
    if job.buffer.isEmpty {
      job.buffer = data
    } else {
      job.buffer.append(data)
    }
    flush(job)
    if !job.suspended && job.buffer.count >= 65536 {
      job.suspended = true
      job.task.suspend()
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    guard let job = jobs[task.taskIdentifier] else { return }
    job.complete = true
    if job.terminal {
      jobs.removeValue(forKey: task.taskIdentifier)
      return
    }
    if let error {
      let code = (error as NSError).code
      let kind =
        code == NSURLErrorCancelled
        ? "cancelled"
        : code == NSURLErrorTimedOut
          ? "timeout"
          : (-1206 ... -1200).contains(code)
            ? "tls" : code == NSURLErrorCannotConnectToHost ? "connect" : "network"
      finish(job, kind)
    } else {
      flush(job)
    }
  }
}

/// Nonblocking WSS jobs. Polling crosses only the native facility boundary.
final class KeeTrustedSocket: NSObject, URLSessionWebSocketDelegate {
  private final class Job {
    let task: URLSessionWebSocketTask
    var events: [[String: Any]] = []
    var bufferedBytes = 0
    var terminal = false { didSet { if terminal { pipe?.cancel() } } }
    var relay = false
    var pipe: NWConnection?
    var sentBytes = 0
    var receivedBytes = 0
    var receiving = false
    var writes = 0
    init(_ task: URLSessionWebSocketTask) { self.task = task }
  }
  private let queue: DispatchQueue
  private let trustAnchor: Data?
  private var session: URLSession!
  private var jobs: [Int: Job] = [:]
  private var closed = false
  init(queue: DispatchQueue, trustAnchor: Data? = nil) {
    self.queue = queue
    self.trustAnchor = trustAnchor
    super.init()
    let config = URLSessionConfiguration.ephemeral
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    config.urlCredentialStorage = nil
    config.urlCache = nil
    config.timeoutIntervalForRequest = 15
    config.tlsMinimumSupportedProtocolVersion = .TLSv12
    let callbacks = OperationQueue()
    callbacks.maxConcurrentOperationCount = 1
    callbacks.underlyingQueue = queue
    session = URLSession(configuration: config, delegate: self, delegateQueue: callbacks)
  }
  func call(_ operation: String, _ json: String) -> String {
    do {
      guard json.utf8.count <= 2 * 1024 * 1024, let bytes = json.data(using: .utf8),
        let input = try JSONSerialization.jsonObject(with: bytes) as? [String: Any]
      else { throw SocketError.invalid }
      let value = try dispatch(operation, input)
      return String(
        data: try JSONSerialization.data(withJSONObject: ["value": value ?? NSNull()]),
        encoding: .utf8)!
    } catch {
      if trustAnchor != nil { print("KEECO_SOCKET_TEST_CALL_ERROR \(operation)") }
      return "{\"error\":\"invalid_or_unavailable\"}"
    }
  }
  private enum SocketError: Error { case invalid }
  private func dispatch(_ operation: String, _ input: [String: Any]) throws -> Any? {
    if operation == "dispose" {
      close()
      return nil
    }
    guard !closed else { throw SocketError.invalid }
    if operation == "open" {
      guard jobs.count < 16, let raw = input["url"] as? String, raw.utf8.count <= 8192,
        let url = URL(string: raw), url.scheme == "wss", url.host != nil, url.user == nil,
        url.password == nil, url.fragment == nil,
        let headers = input["headers"] as? [String: String], headers.count <= 32,
        let protocols = input["protocols"] as? [String], protocols.count <= 4
      else { throw SocketError.invalid }
      let forbidden: Set<String> = [
        "host", "cookie", "connection", "upgrade", "proxy-authorization", "content-length",
      ]
      var size = 0
      for (name, value) in headers {
        size += name.utf8.count + value.utf8.count
        guard
          name.range(of: "^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,256}$", options: .regularExpression) != nil,
          value.utf8.count <= 8192, !value.contains("\r"), !value.contains("\n"),
          !forbidden.contains(name.lowercased()), !name.lowercased().hasPrefix("sec-websocket-")
        else { throw SocketError.invalid }
      }
      guard size <= 32768,
        protocols.allSatisfy({
          $0.range(of: "^[A-Za-z0-9_.-]{1,100}$", options: .regularExpression) != nil
        })
      else { throw SocketError.invalid }
      var request = URLRequest(url: url)
      request.allHTTPHeaderFields = headers
      if !protocols.isEmpty {
        request.setValue(
          protocols.joined(separator: ", "), forHTTPHeaderField: "Sec-WebSocket-Protocol")
      }
      let task = session.webSocketTask(with: request)
      task.maximumMessageSize = 1024 * 1024
      jobs[task.taskIdentifier] = Job(task)
      task.resume()
      return task.taskIdentifier
    }
    guard let id = input["id"] as? Int else { throw SocketError.invalid }
    if operation == "close" {
      if let job = jobs.removeValue(forKey: id) {
        job.terminal = true
        job.task.cancel(with: .normalClosure, reason: nil)
      }
      return nil
    }
    guard let job = jobs[id], job.pipe == nil else { throw SocketError.invalid }
    if operation == "poll" {
      let events = job.events
      job.events.removeAll()
      job.bufferedBytes = 0
      if job.terminal { jobs.removeValue(forKey: id) } else { receive(job) }
      return events
    }
    if operation == "send" {
      guard !job.terminal, job.writes < 16, let writeId = input["writeId"] as? Int,
        let value = input["data"] as? String, let binary = input["binary"] as? Bool
      else { throw SocketError.invalid }
      let bytes = binary ? Data(base64Encoded: value) : value.data(using: .utf8)
      guard let bytes, bytes.count <= 131072 else { throw SocketError.invalid }
      job.writes += 1
      job.task.send(binary ? .data(bytes) : .string(value)) { [weak self, weak job] error in
        guard let self, let job else { return }
        self.queue.async {
          job.writes -= 1
          if error != nil {
            self.fail(job, "network")
          } else {
            self.event(job, ["kind": "written", "writeId": writeId])
          }
        }
      }
      return nil
    }
    throw SocketError.invalid
  }
  // The channel-ready poll already armed one receive. Transfer that same
  // read to TLS and wait for each write before reading the next frame.
  func attachRelay(_ id: Int, pipe: NWConnection) {
    queue.async {
      guard let job = self.jobs[id], job.relay, !job.terminal, job.pipe == nil,
        job.writes == 0, job.events.isEmpty, job.receiving
      else { pipe.cancel(); return }
      job.pipe = pipe
      pipe.start(queue: self.queue)
      self.readCiphertext(job)
    }
  }
  private func readCiphertext(_ job: Job) {
    guard !job.terminal, let pipe = job.pipe else { return }
    pipe.receive(minimumIncompleteLength: 1, maximumLength: 32768) { [weak self, weak job] data, _, done, error in
      guard let self, let job, !job.terminal else { return }
      if pipe.state == .cancelled || (done && data == nil) { return }
      guard error == nil, let data, !data.isEmpty, job.sentBytes + data.count <= 2 * 1024 * 1024
      else { self.fail(job, "network"); return }
      job.sentBytes += data.count
      job.task.send(.data(data)) { [weak self, weak job] error in
        guard let self, let job else { return }
        self.queue.async {
          if error != nil { self.fail(job, "network") } else { self.readCiphertext(job) }
        }
      }
    }
  }
  private func event(_ job: Job, _ value: [String: Any]) {
    guard !job.terminal else { return }
    let bytes = (value["data"] as? String)?.utf8.count ?? 0
    guard job.events.count < 32, job.bufferedBytes + bytes <= 2 * 1024 * 1024 else {
      fail(job, "backpressure")
      return
    }
    job.bufferedBytes += bytes
    job.events.append(value)
  }
  private func fail(_ job: Job, _ code: String) {
    guard !job.terminal else { return }
    job.terminal = true
    job.bufferedBytes = 0
    job.events = [["kind": "error", "code": code]]
    job.task.cancel(with: .policyViolation, reason: nil)
  }
  private func receive(_ job: Job) {
    guard !job.terminal, !job.receiving, job.events.count < 16 else { return }
    job.receiving = true
    job.task.receive { [weak self, weak job] result in
      guard let self, let job else { return }
      self.queue.async {
        job.receiving = false
        switch result {
        case .failure:
          // URLSession may complete a pending receive before its close delegate.
          // Let the authoritative close code settle before treating EOF as failure.
          self.queue.asyncAfter(deadline: .now() + 0.05) { self.settleTransportEnd(job) }
        case .success(let message):
          guard !job.terminal else { return }
          if let pipe = job.pipe {
            guard case .data(let data) = message, !data.isEmpty, data.count <= 65536,
              job.receivedBytes + data.count <= 2 * 1024 * 1024
            else { self.fail(job, "protocol"); return }
            job.receivedBytes += data.count
            pipe.send(content: data, completion: .contentProcessed { [weak self, weak job] error in
              guard let self, let job else { return }
              if error != nil { self.fail(job, "network") } else { self.receive(job) }
            })
            return
          }
          switch message {
          case .string(let value):
            self.event(job, ["kind": "message", "binary": false, "data": value])
          case .data(let data):
            self.event(
              job, ["kind": "message", "binary": true, "data": data.base64EncodedString()])
          @unknown default: self.fail(job, "protocol")
          }
        }
      }
    }
  }
  func urlSession(
    _ session: URLSession, webSocketTask: URLSessionWebSocketTask,
    didOpenWithProtocol selectedProtocol: String?
  ) {
    if let job = jobs[webSocketTask.taskIdentifier] {
      job.relay = selectedProtocol?.hasPrefix("keeco.device-relay.v") == true
        && webSocketTask.originalRequest?.url?.path.hasPrefix("/api/v1/device-relay/channel/") == true
      if job.relay { webSocketTask.maximumMessageSize = 65536 }
      event(job, ["kind": "ready", "protocol": selectedProtocol ?? ""])
      receive(job)
    }
  }
  func urlSession(
    _ session: URLSession, webSocketTask: URLSessionWebSocketTask,
    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?
  ) {
    if let job = jobs[webSocketTask.taskIdentifier], !job.terminal {
      event(
        job,
        [
          "kind": (closeCode == .normalClosure || closeCode == .noStatusReceived)
            ? "closed" : "error", "code": "closed",
        ])
      job.terminal = true
    }
  }
  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    if error != nil, let job = jobs[task.taskIdentifier] {
      queue.asyncAfter(deadline: .now() + 0.05) { self.settleTransportEnd(job) }
    }
  }
  private func settleTransportEnd(_ job: Job) {
    guard !job.terminal else { return }
    if job.task.closeCode == .normalClosure || job.task.closeCode == .noStatusReceived {
      event(job, ["kind": "closed"])
      job.terminal = true
    } else {
      fail(job, "network")
    }
  }
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) { completionHandler(nil) }
  func urlSession(
    _ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    guard let anchorData = trustAnchor else {
      completionHandler(.performDefaultHandling, nil)
      return
    }
    guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
      let trust = challenge.protectionSpace.serverTrust,
      let certificate = SecCertificateCreateWithData(nil, anchorData as CFData)
    else {
      completionHandler(.cancelAuthenticationChallenge, nil)
      return
    }
    SecTrustSetPolicies(trust, SecPolicyCreateSSL(true, challenge.protectionSpace.host as CFString))
    SecTrustSetAnchorCertificates(trust, [certificate] as CFArray)
    SecTrustSetAnchorCertificatesOnly(trust, true)
    var reason: CFError?
    let valid = SecTrustEvaluateWithError(trust, &reason)

    completionHandler(
      valid ? .useCredential : .cancelAuthenticationChallenge,
      valid ? URLCredential(trust: trust) : nil)
  }
  func close() {
    closed = true
    for job in jobs.values {
      job.terminal = true
      job.task.cancel(with: .goingAway, reason: nil)
    }
    jobs.removeAll()
    session.invalidateAndCancel()
  }
}

/// Project folders and artifact bytes have disjoint roots under the app's private container.
final class KeeTrustedFiles {
  private let root: URL
  private var readers: [Int: FileHandle] = [:]
  private var sequence = 0
  private var closed = false
  private let uuid = "[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
  private enum Failure: Error { case invalid }
  init(databasePath: String) throws {
    let candidate = URL(fileURLWithPath: databasePath + ".attachments")
    if let attributes = try? FileManager.default.attributesOfItem(atPath: candidate.path),
      attributes[.type] as? FileAttributeType == .typeSymbolicLink
    {
      throw Failure.invalid
    }
    root = candidate.resolvingSymlinksInPath()
    try FileManager.default.createDirectory(
      at: root, withIntermediateDirectories: true,
      attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    var directory = root
    try directory.setResourceValues(values)
  }
  private func stage(_ id: String) throws -> String {
    guard id.range(of: "^\(uuid)$", options: .regularExpression) != nil else {
      throw Failure.invalid
    }
    return "staging/\(id).part"
  }
  private func blob(_ key: String) throws -> String {
    guard
      key.range(
        of: "^objects/[0-9a-f]{2}/[0-9a-f]{2}/[0-9a-f]{64}(\\.\(uuid))?$",
        options: .regularExpression) != nil
    else { throw Failure.invalid }
    let parts = key.split(separator: "/")
    let digest = parts[3].split(separator: ".")[0]
    guard parts[1] == digest.prefix(2), parts[2] == digest.dropFirst(2).prefix(2) else {
      throw Failure.invalid
    }
    return key
  }
  private func file(_ key: String) throws -> URL {
    var value = root
    for part in key.split(separator: "/") {
      value.appendPathComponent(String(part))
      if let attributes = try? FileManager.default.attributesOfItem(atPath: value.path),
        attributes[.type] as? FileAttributeType == .typeSymbolicLink
      {
        throw Failure.invalid
      }
    }
    guard value.path.hasPrefix(root.path + "/"), value.standardizedFileURL.path == value.path else {
      throw Failure.invalid
    }
    return value
  }
  private func inspect(_ value: URL) throws -> [String: Any]? {
    guard FileManager.default.fileExists(atPath: value.path) else { return nil }
    let reader = try FileHandle(forReadingFrom: value)
    defer { try? reader.close() }
    var hash = SHA256()
    var size = 0
    while let bytes = try reader.read(upToCount: 65536), !bytes.isEmpty {
      hash.update(data: bytes)
      size += bytes.count
    }
    return [
      "digestHex": hash.finalize().map { String(format: "%02x", $0) }.joined(), "sizeBytes": size,
    ]
  }
  func call(_ operation: String, _ json: String) -> String {
    do {
      guard json.utf8.count <= 100000, let bytes = json.data(using: .utf8),
        let input = try JSONSerialization.jsonObject(with: bytes) as? [String: Any]
      else { throw Failure.invalid }
      let value = try dispatch(operation, input)
      return String(
        data: try JSONSerialization.data(withJSONObject: ["value": value ?? NSNull()]),
        encoding: .utf8)!
    } catch { return "{\"error\":\"private_file_unavailable\"}" }
  }
  private func dispatch(_ operation: String, _ input: [String: Any]) throws -> Any? {
    if operation == "dispose" {
      try close()
      return nil
    }
    guard !closed else { throw Failure.invalid }
    func text(_ key: String) throws -> String {
      guard let value = input[key] as? String else { throw Failure.invalid }
      return value
    }
    switch operation {
    case "workspace.supported":
      return true
    case "workspace.prepare", "workspace.discard":
      let owner = try text("owner"), leaf = try text("leaf")
      guard owner.range(of: #"\A[0-9a-f]{64}\z"#, options: .regularExpression) != nil,
        leaf.range(of: "\\A[\\p{L}\\p{N}_.-]{1,48}-\(uuid)\\z", options: .regularExpression) != nil
      else { throw Failure.invalid }
      var directory = root.deletingLastPathComponent()
      var info = stat()
      for part in ["Projects", owner, leaf] {
        directory.appendPathComponent(part, isDirectory: true)
        if operation == "workspace.prepare", mkdir(directory.path, 0o700) != 0,
          errno != EEXIST || part == leaf { throw Failure.invalid }
        guard lstat(directory.path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR else {
          throw Failure.invalid
        }
      }
      let device = String(info.st_dev), inode = String(info.st_ino)
      if operation == "workspace.prepare" { return ["device": device, "inode": inode] }
      guard try text("device") == device, try text("inode") == inode, rmdir(directory.path) == 0
      else { throw Failure.invalid }
      return true
    case "begin":
      let target = try file(stage(text("stagingId")))
      try FileManager.default.createDirectory(
        at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
      _ = try file(stage(text("stagingId")))
      guard !FileManager.default.fileExists(atPath: target.path),
        FileManager.default.createFile(
          atPath: target.path, contents: nil,
          attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
      else { throw Failure.invalid }
      return nil
    case "append":
      let target = try file(stage(text("stagingId")))
      let writer = try FileHandle(forWritingTo: target)
      defer { try? writer.close() }
      guard let bytes = Data(base64Encoded: try text("data")), bytes.count <= 65536 else {
        throw Failure.invalid
      }
      let offset = try writer.seekToEnd()
      guard offset + UInt64(bytes.count) <= 128 * 1024 * 1024 else { throw Failure.invalid }
      try writer.write(contentsOf: bytes)
      return nil
    case "inspect":
      let target = try file(stage(text("stagingId")))
      if FileManager.default.fileExists(atPath: target.path) {
        let writer = try FileHandle(forWritingTo: target)
        defer { try? writer.close() }
        try writer.synchronize()
      }
      return try inspect(target)
    case "commit":
      let id = try text("stagingId")
      let digest = try text("digestHex")
      guard digest.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else {
        throw Failure.invalid
      }
      let source = try file(stage(id))
      guard try inspect(source)?["digestHex"] as? String == digest else { throw Failure.invalid }
      let writer = try FileHandle(forWritingTo: source)
      try writer.synchronize()
      try writer.close()
      let key = "objects/\(digest.prefix(2))/\(digest.dropFirst(2).prefix(2))/\(digest).\(id)"
      let target = try file(blob(key))
      try FileManager.default.createDirectory(
        at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
      _ = try file(blob(key))
      if FileManager.default.fileExists(atPath: target.path) {
        guard try inspect(target)?["digestHex"] as? String == digest else { throw Failure.invalid }
        try FileManager.default.removeItem(at: source)
      } else {
        guard Darwin.rename(source.path, target.path) == 0 else { throw Failure.invalid }
      }
      var directory = target.deletingLastPathComponent()
      while directory.path.hasPrefix(root.path) {
        let handle = Darwin.open(directory.path, O_RDONLY)
        guard handle >= 0 else { throw Failure.invalid }
        let result = Darwin.fsync(handle)
        Darwin.close(handle)
        guard result == 0 else { throw Failure.invalid }
        if directory.path == root.path { break }
        directory.deleteLastPathComponent()
      }
      return key
    case "read-open":
      guard readers.count < 32 else { throw Failure.invalid }
      let target = try file(blob(text("blobKey")))
      let reader = try FileHandle(forReadingFrom: target)
      sequence += 1
      readers[sequence] = reader
      let attributes = try FileManager.default.attributesOfItem(atPath: target.path)
      return ["handle": sequence, "sizeBytes": attributes[.size] ?? 0]
    case "read":
      guard let id = input["handle"] as? Int, let reader = readers[id] else {
        throw Failure.invalid
      }
      let bytes = try reader.read(upToCount: 65536) ?? Data()
      if bytes.isEmpty {
        try reader.close()
        readers.removeValue(forKey: id)
      }
      return ["data": bytes.base64EncodedString(), "done": bytes.isEmpty]
    case "read-close":
      guard let id = input["handle"] as? Int else { throw Failure.invalid }
      if let reader = readers[id] {
        try reader.close()
        readers.removeValue(forKey: id)
      }
      return nil
    case "delete", "discard":
      let target = try file(
        operation == "delete" ? blob(text("blobKey")) : stage(text("stagingId")))
      if FileManager.default.fileExists(atPath: target.path) {
        try FileManager.default.removeItem(at: target)
      }
      return nil
    case "info":
      let target = try file(blob(text("blobKey")))
      guard FileManager.default.fileExists(atPath: target.path) else { return nil }
      return [
        "sizeBytes": try FileManager.default.attributesOfItem(atPath: target.path)[.size] ?? 0
      ]
    case "list":
      let kind = try text("kind")
      guard kind == "staging" || kind == "blobs" else { throw Failure.invalid }
      let after = input["after"] as? String ?? ""
      var keys: [String] = []
      var more = false
      guard
        let iterator = FileManager.default.enumerator(
          at: root, includingPropertiesForKeys: [.isSymbolicLinkKey, .isRegularFileKey])
      else { throw Failure.invalid }
      for case let value as URL in iterator {
        let metadata = try value.resourceValues(forKeys: [.isSymbolicLinkKey, .isRegularFileKey])
        guard metadata.isSymbolicLink != true else { throw Failure.invalid }
        guard metadata.isRegularFile == true else { continue }
        let key = String(value.path.dropFirst(root.path.count + 1))
        var candidate: String?
        if kind == "staging",
          key.range(of: "^staging/\(uuid)\\.part$", options: .regularExpression) != nil
        {
          candidate = String(key.dropFirst(8).dropLast(5))
        }
        if kind == "blobs", key.hasPrefix("objects/") { candidate = try blob(key) }
        if let candidate, candidate > after {
          keys.append(candidate)
          keys.sort()
          if keys.count > 100 {
            keys.removeLast()
            more = true
          }
        }
      }
      return ["keys": keys, "nextCursor": more ? keys.last! as Any : NSNull()]
    default: throw Failure.invalid
    }
  }
  func close() throws {
    for reader in readers.values { try reader.close() }
    readers.removeAll()
    closed = true
  }
}
