import Foundation

// State is confined to the trusted engine's serial queue.
final class KeeAppUpdate: @unchecked Sendable {
  private static let maxBytes = 32 * 1024
  private enum Failure: Error { case invalid, unavailable }

  struct Build: Decodable {
    private let text: String
    let components: [Int]

    var value: Any {
      if text.contains(".") { return text }
      return components[0]
    }

    init?(_ text: String) {
      if let number = Int(text), String(number) == text,
        (1...9_007_199_254_740_991).contains(number)
      {
        components = [number, 0, 0]
      } else {
        guard
          text.range(of: #"\A[1-9][0-9]{0,3}(?:\.[0-9]{1,2}){1,2}\z"#, options: .regularExpression)
            != nil
        else { return nil }
        let parts = text.split(separator: ".").compactMap { Int($0) }
        components = parts.count == 2 ? parts + [0] : parts
      }
      self.text = text
    }

    init(from decoder: Decoder) throws {
      let input = try decoder.singleValueContainer()
      if let number = try? input.decode(Int.self), let build = Build(String(number)) {
        self = build
      } else {
        let text = try input.decode(String.self)
        guard text.contains("."), let build = Build(text) else { throw Failure.invalid }
        self = build
      }
    }
  }

  struct Release: Decodable {
    let schemaVersion: Int
    let platform: String
    let channel: String
    let version: String
    let build: Build
    let notes: String?
    let url: String
  }

  private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(
      _ session: URLSession, task: URLSessionTask,
      willPerformHTTPRedirection response: HTTPURLResponse,
      newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
    ) {
      completionHandler(nil)
    }
  }

  private let queue: DispatchQueue
  private let open: @MainActor (URL) async -> Bool
  private let currentVersion: String
  private let currentBuild: Build?
  private let channel: String
  private let feed: URL?
  private var job: Task<Void, Never>?
  private var phase = "idle"
  private var error: String?
  private var release: Release?

  init(queue: DispatchQueue, bundle: Bundle = .main, open: @escaping @MainActor (URL) async -> Bool)
  {
    self.queue = queue
    self.open = open
    func setting(_ key: String) -> String? {
      guard let value = bundle.object(forInfoDictionaryKey: key) as? String, !value.isEmpty else {
        return nil
      }
      return value
    }
    currentVersion = setting("CFBundleShortVersionString") ?? ""
    currentBuild = setting("CFBundleVersion").flatMap(Build.init)
    channel =
      setting("KeeCoUpdateChannel")
      ?? (bundle.appStoreReceiptURL?.lastPathComponent == "sandboxReceipt" ? "beta" : "stable")
    let origin = setting("KeeCoUpdateOrigin") ?? "https://platform.tlaic.ac.cn"
    feed = Self.feedURL(origin: origin, channel: channel)
  }

  static func feedURL(origin: String, channel: String) -> URL? {
    guard ["stable", "beta"].contains(channel), let url = URLComponents(string: origin),
      url.scheme == "https", url.host?.isEmpty == false, url.path.isEmpty,
      url.user == nil, url.password == nil, url.query == nil, url.fragment == nil
    else { return nil }
    return URL(string: "\(origin)/downloads/mobile/channels/\(channel)/ios.json")
  }

  static func newerRelease(
    _ data: Data, channel: String, currentVersion: String, currentBuild: Build
  )
    throws -> Release?
  {
    guard data.count <= maxBytes else { throw Failure.invalid }
    let release = try JSONDecoder().decode(Release.self, from: data)
    let destination =
      channel == "stable"
      ? #"\Ahttps://apps\.apple\.com/(?:[a-z]{2}/)?app/(?:[a-zA-Z0-9_.%-]+/)?id[1-9][0-9]{0,18}\z"#
      : #"\Ahttps://testflight\.apple\.com/join/[a-zA-Z0-9]+\z"#
    guard ["stable", "beta"].contains(channel), release.schemaVersion == 1,
      release.platform == "ios", release.channel == channel,
      (release.notes?.utf16.count ?? 0) <= 2000,
      release.version.utf16.count <= 64,
      release.version.range(of: #"\A[0-9]+\.[0-9]+\.[0-9]+\z"#, options: .regularExpression) != nil,
      release.url.utf16.count <= (channel == "stable" ? 512 : 128),
      release.url.range(of: destination, options: .regularExpression) != nil,
      URL(string: release.url) != nil
    else { throw Failure.invalid }
    let order = release.version.compare(currentVersion, options: .numeric)
    return order == .orderedDescending
      || (order == .orderedSame
        && currentBuild.components.lexicographicallyPrecedes(release.build.components))
      ? release : nil
  }

  private static func fetch(_ url: URL) async throws -> Data {
    let config = URLSessionConfiguration.ephemeral
    config.urlCache = nil
    config.urlCredentialStorage = nil
    config.httpCookieStorage = nil
    config.timeoutIntervalForRequest = 10
    config.timeoutIntervalForResource = 20
    let session = URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
    defer { session.invalidateAndCancel() }
    let (bytes, response) = try await session.bytes(from: url)
    guard let http = response as? HTTPURLResponse else { throw Failure.invalid }
    if http.statusCode == 404 || http.statusCode == 410 { throw Failure.unavailable }
    guard http.statusCode == 200, http.url == url, http.expectedContentLength <= maxBytes else {
      throw Failure.invalid
    }
    var data = Data()
    for try await byte in bytes {
      guard data.count < maxBytes else { throw Failure.invalid }
      data.append(byte)
    }
    return data
  }

  // Only the URL from a newer validated release can leave the app.
  func call(_ action: String) -> String? {
    dispatchPrecondition(condition: .onQueue(queue))
    guard ["check", "download", "install", "status"].contains(action) else { return nil }
    if job == nil && action != "status" {
      error = nil
      phase = "checking"
      if action == "check" {
        release = nil
        if let feed, !currentVersion.isEmpty, let currentBuild {
          job = Task { [weak self, queue, channel, currentVersion, currentBuild] in
            do {
              let data = try await Self.fetch(feed)
              let result = try Self.newerRelease(
                data, channel: channel, currentVersion: currentVersion, currentBuild: currentBuild)
              queue.async { [weak self] in
                self?.release = result
                self?.finish(result == nil ? "current" : "available")
              }
            } catch {
              let reason = (error as? Failure) == .unavailable ? "unavailable" : "check"
              queue.async { [weak self] in self?.finish("error", reason) }
            }
          }
        } else {
          finish("error", "unavailable")
        }
      } else if let release, let url = URL(string: release.url) {
        job = Task { [weak self, queue, open] in
          let opened = await open(url)
          queue.async { [weak self] in
            self?.finish(opened ? "opened" : "error", opened ? nil : action)
          }
        }
      } else {
        finish("error", "unavailable")
      }
    }
    var state: [String: Any] = [
      "platform": "ios", "currentVersion": currentVersion, "currentBuild": currentBuild?.value ?? 0,
      "channel": channel, "phase": phase,
    ]
    state["error"] = error
    state["version"] = release?.version
    state["build"] = release?.build.value
    state["notes"] = release?.notes
    guard let data = try? JSONSerialization.data(withJSONObject: state) else { return nil }
    return String(data: data, encoding: .utf8)
  }

  private func finish(_ phase: String, _ error: String? = nil) {
    job = nil
    self.phase = phase
    self.error = error
  }

  func close() {
    dispatchPrecondition(condition: .onQueue(queue))
    job?.cancel()
    job = nil
  }
}
