import Capacitor
import Darwin
import Foundation
import ObjectiveC
import WebKit

/**
 * The WKURLSchemeHandler for the app's local scheme (phase 3).
 *
 * It REPLACES the upstream `WebViewAssetHandler` for the pinned local
 * scheme (see `KeeCoBridgeViewController`: since phase 4B2 the earlier
 * `webViewConfiguration(for:)` hook hands upstream a scratch
 * configuration that never backs a WKWebView, and `webView(with:)`
 * installs this handler on the retained pristine configuration as the
 * scheme's FIRST registration — WebKit's registered-handler map on one
 * `WKWebViewConfiguration` cannot be replaced, since
 * `setURLSchemeHandler(nil, …)` does NOT deregister and a second
 * registration of the same scheme throws). Why the
 * replacement is required rather than optional:
 *
 * - upstream's `/(_capacitor_file_|_capacitor_http_interceptor_)` file route
 *   BYPASSES the router and serves an arbitrary local path — a generic
 *   native file transport this host must not have;
 * - upstream routes through a Router that consults config (including
 *   `server.url`) — this handler serves EXACTLY the immutable public
 *   resources bundled in the app and nothing else.
 *
 * Confinement rules, enforced per request:
 *
 * - GET/HEAD only; POST and everything else fail with an unsupported-URL
 *   error;
 * - the request URL must be exactly the pinned app origin (scheme+host, no
 *   userinfo, no port). Foreign frames cannot reach this handler with a
 *   different origin — and foreign frames cannot load at all, because the
 *   navigation policy in `KeeNavigationPolicy` refuses them first;
 * - percent-encoded path separators (`%2f`, `%5c`, `%00`) are refused: the
 *   bundled public tree needs no percent-encoding, so ANY `%` in the path
 *   is refused;
 * - `.`/`..`/dot-prefixed components are refused (traversal);
 * - the upstream reserved route prefixes are refused outright;
 * - the PUBLIC ROOT ITSELF must be a real directory and not a symlink
 *   (checked per request, phase 3B — `fileExists(isDirectory:)` follows
 *   symlinks and proves nothing);
 * - no component of the resolved path may be a symlink (checked per
 *   component, not just the leaf), and the file must be a regular file
 *   inside the public root — Application Support, the trusted core script
 *   and every other bundle resource are unreachable BY CONSTRUCTION, not
 *   by string comparison;
 * - the SPA FALLBACK (`index.html` for `/` and extensionless routes) goes
 *   through the SAME per-component confinement walk as any other asset
 *   (phase 3B): a symlinked or non-regular `index.html` is refused, never
 *   served;
 * - a missing file WITHOUT an extension is treated as an app route and
 *   served the SPA fallback. A missing file WITH an extension is a clean
 *   404 — never the fallback, so a genuinely missing asset fails visibly
 *   instead of masquerading as HTML.
 *
 * Disk reads happen OFF the main thread; WKURLSchemeTask callbacks are
 * delivered on the main thread (phase 3D: via a main-actor hop — see
 * `serve(_:file:method:)`). MIME resolution reuses upstream's table and is
 * therefore ALSO main-actor work: the pinned swiftinterface marks
 * `WebViewAssetHandler` — its initializer and `mimeTypeForExtension`
 * included — `@MainActor`, so this handler creates and consults the
 * upstream resolver on the main actor only; the io queue never touches it.
 * Per-task cancellation/terminal state lives ON the task object via
 * associated objects (the pattern of upstream's own WebViewAssetHandler in
 * this pinned version): the state is boxed in an NSNumber stored with an
 * ATOMIC association (WebKit calls `stop` on its own thread while delivery
 * happens on the main thread), it belongs to that one task, and it is
 * released with the task — no ObjectIdentifier sets that leak and can
 * mis-key when a later task reuses a freed address. Once WebKit reports
 * `didStop`, no further callback is made for that task, and at most one
 * terminal callback (finish/fail) is ever issued.
 */
public final class KeePublicAssetSchemeHandler: NSObject, WKURLSchemeHandler {
  /** Stable refusal tokens for facts/tests; never echo paths. */
  public enum Refusal: String, Equatable {
    case methodNotAllowed = "method_not_allowed"
    case originNotAdmitted = "origin_not_admitted"
    case encodedSeparator = "encoded_separator"
    case traversal = "traversal"
    case reservedRoute = "reserved_route"
    case symlink = "symlink_refused"
    case notFound = "not_found"
    case ioFailure = "io_failure"
  }

  /** Pure resolution result — unit-testable without a WKURLSchemeTask. */
  public enum Resolution: Equatable {
    /** A bundled public file, resolved and confinement-checked. */
    case file(URL)
    /** An app route: serve the SPA fallback document. */
    case appRoute
    case refused(Refusal)
  }

  private let publicRoot: URL
  private let allowedOrigins: KeeCoAllowedOrigins
  private let ioQueue = DispatchQueue(label: "co.keeco.public-assets", qos: .userInitiated)

  /// Upstream's extension→MIME resolver, reused (not cloned) — pinned SPM
  /// 8.5.3. The pinned swiftinterface marks `WebViewAssetHandler` and its
  /// `mimeTypeForExtension` MainActor-isolated, so the shared instance is
  /// created and consulted on the MAIN ACTOR ONLY (this handler never calls
  /// `setAssetPath`/`setServerUrl`/`setConfiguration` on it, so sharing it
  /// across instances carries no per-instance state).
  @MainActor private static var sharedMimeTable: WebViewAssetHandler?

  /// Per-task state via associated objects — the same pattern upstream's
  /// own WebViewAssetHandler uses for its `stopped` flag in this pinned
  /// version. Unlike an ObjectIdentifier set, this cannot leak (the state
  /// dies with the task) or mis-key when WebKit reuses a task object's
  /// address after deallocation. The NSNumber box is stored with an ATOMIC
  /// association because `stop` arrives on a WebKit thread while delivery
  /// happens on the main queue.
  private var stoppedAssociationKey: UInt8 = 0
  private var terminalAssociationKey: UInt8 = 0

  public init(publicRoot: URL, allowedOrigins: KeeCoAllowedOrigins) {
    self.publicRoot = publicRoot
    self.allowedOrigins = allowedOrigins
  }

  // MARK: - Confinement (pure)

  /** The pinned app-origin confinement plus the full path grammar above. */
  public func resolve(url: URL) -> Resolution {
    // Origin confinement: no userinfo, no port, exact pinned origin.
    if url.user != nil || url.password != nil || url.port != nil {
      return .refused(.originNotAdmitted)
    }
    guard allowedOrigins.allows(url) else {
      return .refused(.originNotAdmitted)
    }
    // Bundled public assets never need percent-encoding; any `%` in the
    // path is an encoded separator/NUL smuggling attempt. (URLComponents,
    // not URL.percentEncodedPath, which is iOS 16+ and the floor is 15.)
    guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
      return .refused(.encodedSeparator)
    }
    guard !components.percentEncodedPath.contains("%") else {
      return .refused(.encodedSeparator)
    }
    let path = url.path
    // Upstream reserved routes never resolve through this handler.
    guard
      !path.hasPrefix(CapacitorBridge.fileStartIdentifier),
      !path.hasPrefix(CapacitorBridge.httpInterceptorStartIdentifier)
    else {
      return .refused(.reservedRoute)
    }
    // The public root itself must be a real directory, not a symlink —
    // checked per request so a swapped root can never start serving.
    guard fileType(publicRoot) == S_IFDIR else {
      return .refused(.symlink)
    }
    let split = path.split(separator: "/").map(String.init)
    guard !split.isEmpty else {
      // The bare origin: the SPA entry document.
      return .appRoute
    }
    for component in split {
      if component == "." || component == ".." || component.hasPrefix(".") {
        return .refused(.traversal)
      }
      if component.contains("\\") || component.contains("\0") {
        return .refused(.traversal)
      }
    }
    return confine(components: split)
  }

  /**
   * The per-component confinement walk shared by ordinary assets AND the
   * SPA fallback (phase 3B): containment is by construction (components
   * joined under the root, no `..`), symlinks are refused PER COMPONENT so
   * a link inside the tree cannot escape it, and only regular files are
   * assets. A missing intermediate component falls through to the
   * route-vs-404 classification.
   */
  private func confine(components: [String]) -> Resolution {
    var candidate = publicRoot
    for (index, component) in components.enumerated() {
      let isDirectory = index < components.count - 1
      candidate = candidate.appendingPathComponent(component, isDirectory: isDirectory)
      guard let type = fileType(candidate) else {
        return classifyMissing(components: components)
      }
      if type == S_IFLNK { return .refused(.symlink) }
      guard type == (isDirectory ? S_IFDIR : S_IFREG) else {
        return classifyMissing(components: components)
      }
    }
    return .file(candidate)
  }

  // lstat keeps links visible without resolving owner/group names for every asset.
  private func fileType(_ url: URL) -> mode_t? {
    var info = stat()
    guard lstat(url.path, &info) == 0 else { return nil }
    return info.st_mode & S_IFMT
  }

  /** SPA fallback only for route-like paths (no extension in the leaf);
   *  missing assets with an extension are honest 404s. */
  private func classifyMissing(components: [String]) -> Resolution {
    let leaf = components.last ?? ""
    if leaf.isEmpty || !leaf.contains(".") {
      return .appRoute
    }
    return .refused(.notFound)
  }

  // MARK: - WKURLSchemeHandler

  public func webView(
    _ webView: WKWebView,
    start urlSchemeTask: WKURLSchemeTask
  ) {
    let request = urlSchemeTask.request
    let method = request.httpMethod?.uppercased() ?? "GET"
    guard method == "GET" || method == "HEAD" else {
      fail(urlSchemeTask, refusal: .methodNotAllowed)
      return
    }
    guard let url = request.url else {
      fail(urlSchemeTask, refusal: .originNotAdmitted)
      return
    }
    // All disk access (including the per-component stat walks in resolve)
    // happens off the main thread; only WKURLSchemeTask callbacks return to it.
    ioQueue.async { [weak self] in
      guard let self, !self.isStopped(urlSchemeTask) else { return }
      switch self.resolve(url: url) {
      case .refused(let refusal):
        self.fail(urlSchemeTask, refusal: refusal)
      case .appRoute:
        // The fallback document resolves through the SAME confinement walk
        // as any asset, and its REFUSAL is propagated verbatim (phase 3G:
        // flattening a symlinked index.html to not_found hid the explicit
        // symlink refusal). Only a genuinely absent fallback is a 404 —
        // never a fake resource.
        switch self.confine(components: ["index.html"]) {
        case .file(let index):
          self.serve(urlSchemeTask, file: index, method: method)
        case .refused(let reason):
          self.fail(urlSchemeTask, refusal: reason)
        case .appRoute:
          // "index.html" has an extension, so the fallback itself can
          // never classify as an app route; this arm is unreachable but
          // must not serve anything if ever reached.
          self.fail(urlSchemeTask, refusal: .notFound)
        }
      case .file(let file):
        self.serve(urlSchemeTask, file: file, method: method)
      }
    }
  }

  public func webView(
    _ webView: WKWebView,
    stop urlSchemeTask: WKURLSchemeTask
  ) {
    objc_setAssociatedObject(
      urlSchemeTask, &stoppedAssociationKey, NSNumber(value: true),
      .OBJC_ASSOCIATION_RETAIN
    )
  }

  // MARK: - Delivery (main queue, exactly-once terminal, post-stop quiet)

  private func isStopped(_ task: WKURLSchemeTask) -> Bool {
    (objc_getAssociatedObject(task, &stoppedAssociationKey) as? NSNumber)?.boolValue ?? false
  }

  /// Marks the task terminal; false if it already terminated or was stopped.
  private func beginTerminal(_ task: WKURLSchemeTask) -> Bool {
    if isStopped(task) { return false }
    let already = (objc_getAssociatedObject(task, &terminalAssociationKey) as? NSNumber)?
      .boolValue ?? false
    guard !already else { return false }
    objc_setAssociatedObject(
      task, &terminalAssociationKey, NSNumber(value: true),
      .OBJC_ASSOCIATION_RETAIN
    )
    return true
  }

  /// Main-actor MIME resolution through the shared upstream resolver
  /// (created once, on demand, on the main actor — see `sharedMimeTable`).
  @MainActor private func contentType(forPathExtension pathExtension: String) -> String {
    let table: WebViewAssetHandler
    if let cached = Self.sharedMimeTable {
      table = cached
    } else {
      table = WebViewAssetHandler(router: CapacitorRouter())
      Self.sharedMimeTable = table
    }
    return table.mimeTypeForExtension(pathExtension: pathExtension)
  }

  private func serve(
    _ task: WKURLSchemeTask,
    file: URL,
    method: String
  ) {
    let data: Data
    do {
      data = try Data(contentsOf: file, options: .mappedIfSafe)
    } catch {
      fail(task, refusal: .ioFailure)
      return
    }
    let pathExtension = file.pathExtension
    // Delivery hops to the MAIN ACTOR (phase 3D): the MIME lookup must run
    // there because upstream's resolver is MainActor-isolated at this pin,
    // and the WKURLSchemeTask callbacks stay main-thread-only as before.
    Task { @MainActor [weak self] in
      guard let self, !self.isStopped(task) else { return }
      let response = URLResponse(
        url: task.request.url ?? file,
        mimeType: self.contentType(forPathExtension: pathExtension),
        expectedContentLength: data.count,
        textEncodingName: nil
      )
      task.didReceive(response)
      guard !self.isStopped(task) else { return }
      if method != "HEAD" {
        task.didReceive(data)
      }
      guard self.beginTerminal(task) else { return }
      task.didFinish()
    }
  }

  private func fail(_ task: WKURLSchemeTask, refusal: Refusal) {
    let error = NSError(
      domain: NSURLErrorDomain,
      code: refusal == .methodNotAllowed ? NSURLErrorUnsupportedURL : NSURLErrorNoPermissionsToReadFile,
      userInfo: [NSLocalizedDescriptionKey: "keeco_asset_\(refusal.rawValue)"]
    )
    DispatchQueue.main.async { [weak self] in
      guard let self, self.beginTerminal(task) else { return }
      task.didFailWithError(error)
    }
  }
}
