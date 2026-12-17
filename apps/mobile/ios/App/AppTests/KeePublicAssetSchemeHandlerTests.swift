import Capacitor
import XCTest
import WebKit
@testable import App

/**
 * Phase-3 confinement tests for the public asset scheme handler.
 *
 * The pure `resolve(url:)` predicates are covered, AND the confinement is
 * re-exercised through a REAL WKWebView whose local scheme is served by
 * the handler — actual main-document loads, actual subresource fetches —
 * because a URL-pure test cannot show what WebKit actually asks the
 * handler to serve. The public tree is an owned fixture container
 * (`keeTestDirectory`), with a real symlink planted inside it pointing to
 * a real file outside the root. Each fixture web view uses a
 * non-persistent website data store so no test state survives the run.
 */
final class KeePublicAssetSchemeHandlerTests: XCTestCase {
  private static let origins = KeeCoAllowedOrigins.bundled(
    scheme: "capacitor", host: "localhost"
  )

  private var root: URL!
  private var outside: URL!
  private var handler: KeePublicAssetSchemeHandler!
  private var webView: WKWebView!
  private var loadDelegate: LoadRecordingDelegate!

  /** Minimal navigation delegate that records the terminal event per load. */
  private final class LoadRecordingDelegate: NSObject, WKNavigationDelegate {
    let lock = NSLock()
    private var handlers: [(String) -> Void] = []

    func onFinish(_ handler: @escaping (String) -> Void) {
      lock.lock()
      handlers.append(handler)
      lock.unlock()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
      resolve("finish:\(webView.url?.absoluteString ?? "")")
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
      resolve("fail:\(error.localizedDescription)")
    }

    func webView(
      _ webView: WKWebView,
      didFailProvisionalNavigation navigation: WKNavigation!,
      withError error: Error
    ) {
      resolve("fail:\(error.localizedDescription)")
    }

    private func resolve(_ outcome: String) {
      lock.lock()
      let next = handlers.isEmpty ? nil : handlers.removeFirst()
      lock.unlock()
      next?(outcome)
    }
  }

  override func setUpWithError() throws {
    root = try keeTestDirectory("public-assets")
    outside = try keeTestDirectory("public-assets-outside")
    let assets = root.appendingPathComponent("assets", isDirectory: true)
    try FileManager.default.createDirectory(at: assets, withIntermediateDirectories: true)
    try """
    <html><body>keeco-index-marker</body></html>
    """.write(to: root.appendingPathComponent("index.html"), atomically: true, encoding: .utf8)
    try """
    document.documentElement.setAttribute("data-js", "subresource-loaded");
    """
      .write(to: assets.appendingPathComponent("app.js"), atomically: true, encoding: .utf8)
    try "route-page-must-not-appear"
      .write(to: root.appendingPathComponent("settings.html"), atomically: true, encoding: .utf8)
    // A real symlink INSIDE the public tree pointing at a real file OUTSIDE.
    try "outside-secret".write(
      to: outside.appendingPathComponent("secret.txt"), atomically: true, encoding: .utf8
    )
    try FileManager.default.createSymbolicLink(
      at: root.appendingPathComponent("escape.txt"),
      withDestinationURL: outside.appendingPathComponent("secret.txt")
    )
    handler = KeePublicAssetSchemeHandler(publicRoot: root, allowedOrigins: Self.origins)

    let configuration = WKWebViewConfiguration()
    // Non-persistent per-fixture store: no test state outlives the run.
    configuration.websiteDataStore = WKWebsiteDataStore.nonPersistent()
    configuration.setURLSchemeHandler(handler, forURLScheme: "capacitor")
    webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 320, height: 480), configuration: configuration)
    loadDelegate = LoadRecordingDelegate()
    webView.navigationDelegate = loadDelegate
  }

  override func tearDown() {
    webView.navigationDelegate = nil
    webView = nil
    loadDelegate = nil
    handler = nil
    try? FileManager.default.removeItem(at: root)
    try? FileManager.default.removeItem(at: outside)
    super.tearDown()
  }

  private func url(_ path: String) -> URL {
    URL(string: "capacitor://localhost\(path)")!
  }

  private func waitForLoad(description: String, timeout: TimeInterval = 10) -> String {
    let loaded = expectation(description: description)
    var outcome = ""
    loadDelegate.onFinish { result in
      outcome = result
      loaded.fulfill()
    }
    wait(for: [loaded], timeout: timeout)
    return outcome
  }

  // MARK: - Pure resolution predicates

  func testOriginRootIsTheSpaEntryRoute() {
    XCTAssertEqual(handler.resolve(url: url("/")), .appRoute)
  }

  func testBundledFilesResolveInsideThePublicRoot() throws {
    if case .file(let file) = handler.resolve(url: url("/index.html")) {
      XCTAssertEqual(file.lastPathComponent, "index.html")
      XCTAssertTrue(file.path.hasPrefix(root.path))
    } else {
      XCTFail("index.html must resolve to a file")
    }
    if case .file(let file) = handler.resolve(url: url("/assets/app.js")) {
      XCTAssertEqual(file.lastPathComponent, "app.js")
    } else {
      XCTFail("assets/app.js must resolve to a file")
    }
  }

  func testRouteLikePathsGetTheSpaFallbackNotArbitraryFiles() {
    XCTAssertEqual(handler.resolve(url: url("/settings")), .appRoute)
    XCTAssertEqual(handler.resolve(url: url("/accounts/history")), .appRoute)
  }

  func testEncodedSeparatorsAreRefused() {
    if case .refused(let refusal) = handler.resolve(url: url("/%2e%2e/secret.txt")) {
      XCTAssertEqual(refusal, .encodedSeparator)
    } else {
      XCTFail("percent-encoded traversal must be refused as encoded_separator")
    }
  }

  func testUpstreamReservedRoutesNeverResolve() {
    // Spelled EXACTLY as the pinned upstream constants — including the
    // trailing underscores — so a spelling drift upstream fails HERE
    // instead of this test passing against a wrong literal.
    for route in [
      "\(CapacitorBridge.fileStartIdentifier)/etc/passwd",
      "\(CapacitorBridge.httpInterceptorStartIdentifier)https://example.com",
    ] {
      if case .refused(let refusal) = handler.resolve(url: url(route)) {
        XCTAssertEqual(refusal, .reservedRoute, route)
      } else {
        XCTFail("reserved route must be refused: \(route)")
      }
    }
  }

  func testSymlinkInsideTheTreeIsRefusedNotFollowed() {
    if case .refused(let refusal) = handler.resolve(url: url("/escape.txt")) {
      XCTAssertEqual(refusal, .symlink)
    } else {
      XCTFail("a symlink inside the public tree must be refused")
    }
  }

  func testPreviouslyServedDirectoryReplacedWithSymlinkIsRefused() throws {
    let assets = root.appendingPathComponent("assets", isDirectory: true)
    let script = assets.appendingPathComponent("app.js")
    XCTAssertEqual(handler.resolve(url: url("/assets/app.js")), .file(script))
    let moved = outside.appendingPathComponent("assets", isDirectory: true)
    try FileManager.default.moveItem(at: assets, to: moved)
    try FileManager.default.createSymbolicLink(at: assets, withDestinationURL: moved)
    XCTAssertEqual(handler.resolve(url: url("/assets/app.js")), .refused(.symlink))
  }

  func testSymlinkedPublicRootIsRefusedNotServed() throws {
    // The ROOT itself swapped for a symlink: every request, including the
    // SPA fallback, must be refused — the root is anchored, not followed.
    let realRoot = try keeTestDirectory("public-assets-realroot")
    defer { try? FileManager.default.removeItem(at: realRoot) }
    try FileManager.default.createSymbolicLink(
      at: root.appendingPathComponent("linked-root", isDirectory: true),
      withDestinationURL: realRoot
    )
    let rootedHandler = KeePublicAssetSchemeHandler(
      publicRoot: root.appendingPathComponent("linked-root", isDirectory: true),
      allowedOrigins: Self.origins
    )
    for target in [url("/"), url("/settings"), url("/index.html")] {
      if case .refused(let refusal) = rootedHandler.resolve(url: target) {
        XCTAssertEqual(refusal, .symlink, "\(target)")
      } else {
        XCTFail("a symlinked public root must refuse every request: \(target)")
      }
    }
  }

  func testMissingAssetWithExtensionIsAnHonest404NotTheFallback() {
    if case .refused(let refusal) = handler.resolve(url: url("/missing.js")) {
      XCTAssertEqual(refusal, .notFound)
    } else {
      XCTFail("missing asset with an extension must be refused, never the fallback")
    }
  }

  func testNonPinnedOriginIsRefused() {
    // Any explicit port (80/443 included — phase 3B: those must NOT be
    // normalized away for the custom scheme), userinfo, foreign host and
    // foreign scheme are all refused.
    for malformed in [
      "capacitor://localhost:8080/index.html",
      "capacitor://localhost:80/index.html",
      "capacitor://localhost:443/index.html",
      "capacitor://user@localhost/index.html",
      "capacitor://user:pass@localhost/index.html",
      "capacitor://other.host/index.html",
      "https://localhost/index.html",
    ] {
      guard let target = URL(string: malformed) else {
        XCTFail("unparseable test URL: \(malformed)")
        continue
      }
      if case .refused(let refusal) = handler.resolve(url: target) {
        XCTAssertEqual(refusal, .originNotAdmitted, malformed)
      } else {
        XCTFail("non-pinned origin must be refused: \(malformed)")
      }
    }
  }

  // MARK: - Real WebKit loads through the handler

  func testMainDocumentLoadsFromTheBundledPublicTree() {
    webView.load(URLRequest(url: url("/index.html")))
    let outcome = waitForLoad(description: "index.html load")
    XCTAssertTrue(outcome.hasPrefix("finish:"), "load failed: \(outcome)")
    let body = expectation(description: "body text")
    var text = ""
    webView.evaluateJavaScript("document.body.innerText") { result, _ in
      text = (result as? String) ?? ""
      body.fulfill()
    }
    wait(for: [body], timeout: 10)
    XCTAssertTrue(text.contains("keeco-index-marker"), "got: \(text)")
  }

  func testSubresourcesAreFetchedThroughTheConfinedScheme() {
    // The page pulls /assets/app.js; only a real WK subresource fetch
    // through the handler can set this attribute.
    let page = """
    <html><body>subresource-test<script src="/assets/app.js"></script></body></html>
    """
      .replacingOccurrences(of: "\n", with: "")
      .data(using: .utf8)!
    try? page.write(to: root.appendingPathComponent("sub.html"), options: .atomic)
    webView.load(URLRequest(url: url("/sub.html")))
    let outcome = waitForLoad(description: "sub.html load")
    XCTAssertTrue(outcome.hasPrefix("finish:"), "load failed: \(outcome)")
    let attribute = expectation(description: "script attribute")
    var loaded = ""
    webView.evaluateJavaScript("document.documentElement.getAttribute('data-js')") { result, _ in
      loaded = (result as? String) ?? ""
      attribute.fulfill()
    }
    wait(for: [attribute], timeout: 10)
    XCTAssertEqual(loaded, "subresource-loaded")
  }

  func testRouteNavigationServesTheSpaFallback() {
    webView.load(URLRequest(url: url("/settings")))
    let outcome = waitForLoad(description: "app route load")
    XCTAssertTrue(outcome.hasPrefix("finish:"), "route load failed: \(outcome)")
    let body = expectation(description: "fallback body")
    var text = ""
    webView.evaluateJavaScript("document.body.innerText") { result, _ in
      text = (result as? String) ?? ""
      body.fulfill()
    }
    wait(for: [body], timeout: 10)
    XCTAssertTrue(
      text.contains("keeco-index-marker"),
      "an app route must serve the SPA entry, got: \(text)"
    )
  }

  func testSymlinkedFallbackDocumentIsRefusedThroughWebkitToo() throws {
    // Phase 3B: replace index.html with a symlink to a real file outside
    // the tree; the SPA fallback (root route) must refuse it — the fallback
    // goes through the same confinement walk as any asset.
    try FileManager.default.removeItem(at: root.appendingPathComponent("index.html"))
    try FileManager.default.createSymbolicLink(
      at: root.appendingPathComponent("index.html"),
      withDestinationURL: outside.appendingPathComponent("secret.txt")
    )
    for target in [url("/"), url("/settings")] {
      webView.load(URLRequest(url: target))
      let outcome = waitForLoad(description: "symlinked fallback load \(target)")
      XCTAssertTrue(
        outcome.hasPrefix("fail:") && outcome.contains("keeco_asset_symlink"),
        "a symlinked SPA fallback must be refused, got: \(outcome)"
      )
    }
  }

  func testPortedOriginNavigationIsRefusedThroughWebkitToo() {
    // An explicit port on the pinned custom scheme never matches the
    // portless pinned origin — exercised through a real navigation, not
    // just the predicate.
    webView.load(URLRequest(url: URL(string: "capacitor://localhost:8080/index.html")!))
    let outcome = waitForLoad(description: "ported-origin load")
    XCTAssertTrue(
      outcome.hasPrefix("fail:") && outcome.contains("keeco_asset_origin_not_admitted"),
      "a ported origin must be refused by the handler, got: \(outcome)"
    )
  }

  func testMissingAssetNavigationFailsVisiblyNeverTheFallback() {
    webView.load(URLRequest(url: url("/missing.js")))
    let outcome = waitForLoad(description: "missing asset load")
    XCTAssertTrue(
      outcome.hasPrefix("fail:"),
      "a missing asset must fail, not serve the fallback: \(outcome)"
    )
    XCTAssertTrue(
      outcome.contains("keeco_asset_not_found"),
      "the failure token must identify the honest 404: \(outcome)"
    )
  }

  func testTraversalAndSymlinkNavigationAreRefusedByWebkitToo() {
    webView.load(URLRequest(url: url("/%2e%2e/secret.txt")))
    var outcome = waitForLoad(description: "encoded traversal load")
    XCTAssertTrue(
      outcome.hasPrefix("fail:") && outcome.contains("keeco_asset_"),
      "encoded traversal must be refused by the handler: \(outcome)"
    )

    webView.load(URLRequest(url: url("/escape.txt")))
    outcome = waitForLoad(description: "symlink load")
    XCTAssertTrue(
      outcome.hasPrefix("fail:") && outcome.contains("keeco_asset_symlink"),
      "symlink escape must be refused by the handler: \(outcome)"
    )
  }

  func testRepeatedLoadsAndMidFlightCancellationStayHealthy() {
    // Cancel one load mid-flight (the handler receives `stop` for it),
    // then serve the same and other assets repeatedly: cancellation must
    // leave the handler usable and never poison a later request — the
    // per-task state dies with its task.
    webView.load(URLRequest(url: url("/index.html")))
    webView.stopLoading()
    for _ in 0..<5 {
      webView.load(URLRequest(url: url("/index.html")))
      let outcome = waitForLoad(description: "repeated index load")
      XCTAssertTrue(outcome.hasPrefix("finish:"), "post-cancel load failed: \(outcome)")
    }
    webView.load(URLRequest(url: url("/missing.js")))
    let outcome = waitForLoad(description: "post-cancel missing asset load")
    XCTAssertTrue(
      outcome.hasPrefix("fail:") && outcome.contains("keeco_asset_not_found"),
      "the honest 404 still works after cancellations: \(outcome)"
    )
  }
}
