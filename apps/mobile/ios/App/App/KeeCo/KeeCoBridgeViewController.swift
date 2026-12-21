import Capacitor
import UIKit
import WebKit

/**
 * The app's Capacitor bridge view controller, hardened for the KeeCo shell.
 *
 * Phase 3 moved every policy installation onto the REAL upstream hooks of
 * the pinned Capacitor 8.5.3 sources, ordered so all of it is in place
 * BEFORE the first navigation (the previous version installed in
 * `viewDidLoad`, i.e. after `loadWebView()` had already started):
 *
 * 1. `instanceDescriptor()` — called first inside the final `loadView()`.
 *    The override PINS the descriptor UNCONDITIONALLY (phase 3B): the app
 *    location is the immutable `public/` folder inside the code-signed app
 *    bundle — computed from `Bundle.main.bundleURL`, not probed, so it is
 *    pinned even when the shared web UI is not shipped yet and NOTHING of
 *    `super`'s potentially live-update-restored location survives — plus
 *    the default local scheme/hostname and `serverURL = nil`. This defeats
 *    the base implementation's live-update snapshot restore (the persisted
 *    `serverBasePath` path under `ionic_built_snapshots`) and any
 *    `capacitor.config.json` `server.url`/`iosScheme`/`hostname` override
 *    the shared config might introduce. If the shared web UI is absent the
 *    load fails VISIBLY and honestly (upstream `fatalLoadError`); no fake
 *    success resource is invented here.
 *
 * 2. `webViewConfiguration(for:)` + `webView(with:)` — the two public
 *    hooks around upstream's `prepareWebView` sequence (pinned
 *    `CAPBridgeViewController.swift:292-300`: configuration hook →
 *    upstream scheme-handler registration → content-controller assignment
 *    → `webView(with:)`). WebKit's registered-handler map on a single
 *    `WKWebViewConfiguration` cannot be replaced:
 *    `setURLSchemeHandler(nil, forURLScheme:)` does NOT deregister, and a
 *    second registration for the same scheme throws
 *    `NSInvalidArgumentException` (observed on the simulator in the
 *    phase 4B1 assembly run — the earlier nil-clear assumption here was
 *    wrong despite compiling). So the EARLIER hook retains `super`'s fully
 *    configured object pristine and hands upstream an independent scratch
 *    configuration (shared preference/data-store instances, value
 *    preferences copied); upstream's `WebViewAssetHandler` registration
 *    and content controller land on the scratch, which never backs a
 *    WKWebView. `webView(with:)` then constructs the REAL WKWebView on the
 *    pristine object — transferring the EXACT upstream
 *    `WKUserContentController` (the real bridge scripts and message
 *    handlers) and the data store — where `KeePublicAssetSchemeHandler`
 *    over the PINNED root is the FIRST local-scheme registration: no
 *    removal, no re-registration on the same object, no exception path.
 *    Installed ALWAYS, including when the public folder is missing, in
 *    which case the handler deny-by-default fails every request honestly.
 *    Upstream's `/_capacitor_file_` route, Router and `server.url` never
 *    serve. An unexpected hook order fails closed: a fresh, equally
 *    guarded configuration is used and the anomaly is logged.
 *
 * 3. `capacitorDidLoad()` — called at the end of `loadView()`, after the
 *    bridge exists and BEFORE `viewDidLoad` → `loadWebView()` starts the
 *    first navigation. Here the WebKit policy is installed: navigation
 *    delegate proxy, UI delegate proxy, the immutable document-start
 *    `__keecoNativeBridge` facade (phase 4C2, main-frame only, appended
 *    after Capacitor's own scripts), and the sender-authenticated
 *    `bridge` message guard replacing Capacitor's own handler on the SAME
 *    `WKUserContentController`. FAIL-CLOSED WIRING (phase 3B): the
 *    upstream handler registration is removed FIRST; only if the concrete
 *    bridge (and thus its delegation handler) is reachable is the
 *    forwarding guard installed and the one plugin registered — otherwise a
 *    deny-all guard takes its place. Whatever fails, no unrestricted
 *    upstream message handler remains registered.
 */
open class KeeCoBridgeViewController: CAPBridgeViewController {
  /// Upstream's private message-handler name, verified at
  /// `.local/ios-goal/upstream/WebViewDelegationHandler.swift:18`.
  private static let bridgeMessageName = "bridge"

  private var navigationProxy: KeeNavigationDelegateProxy?
  private weak var hostPlugin: KeeCoHostPlugin?
  private var shareChanges: DispatchSourceFileSystemObject?
  deinit {
    shareChanges?.cancel()
    NotificationCenter.default.removeObserver(self)
    hostPlugin?.invalidateDocumentTransfers()
  }
  private var uiProxy: KeeUIDelegateProxy?
  /**
   * The installed sender-authenticated message guard. Read-only assembly
   * fact, visible to the AppTests target (`@testable`): WebKit provides NO
   * public API to enumerate registered script message handlers, so this is
   * the only honest way the assembly tests can prove the guard (and not an
   * unrestricted upstream handler) owns the `bridge` channel. Never
   * writable from outside; no behavior, no debug surface.
   */
  private(set) var messageGuard: KeeBridgeMessageGuard?
  private var assetHandler: KeePublicAssetSchemeHandler?
  /**
   * The fully configured configuration `super.webViewConfiguration(for:)`
   * returned, retained BEFORE upstream's `prepareWebView` registers its
   * asset handler on the (scratch) object our hook hands back. This is the
   * one configuration we can PROVE never carried upstream's scheme handler,
   * so our own handler can be its FIRST local-scheme registration in
   * `webView(with:)`. One-shot: cleared when consumed, never reused across
   * assemblies.
   */
  private var pristineConfiguration: WKWebViewConfiguration?

  /**
   * The pinned public web root: computed from the app bundle URL — never
   * probed, never inherited from a restored live-update location. Missing
   * folder ⇒ visible load failure + deny-by-default scheme handler, never
   * a fallback location.
   */
  private let pinnedPublicRoot: URL =
    Bundle.main.bundleURL.appendingPathComponent("public", isDirectory: true)

  open var navigationPolicy: KeeNavigationPolicy {
    KeeNavigationPolicy(
      allowedOrigins: .bundled(
        scheme: InstanceDescriptorDefaults.scheme,
        host: InstanceDescriptorDefaults.hostname
      )
    )
  }

  /// The plugin methods the message guard lets through, explicitly listed.
  open var allowedMessageRoutes: [String: Set<String>] {
    ["KeeCoHost": ["getHostStatus", "request", "scanCode", "cancelCodeScan"]]
  }

  /**
   * TEST-ONLY narrow injection seam (phase 4C2): when non-nil, the
   * registered KeeCoHost plugin forwards to an OWNED trusted runtime
   * (unique container/Keychain per fixture) instead of the process host's.
   * The closure's result is optional exactly like the production default —
   * an absent runtime is an honest reachable state, not a wiring error.
   * Set BEFORE the view loads — the plugin is registered inside
   * `capacitorDidLoad`. Production leaves it nil: the app host's runtime
   * stays the single owner, and no global singleton is swapped (the
   * NativeTests host boots no production host at all).
   */
  open var hostPluginRuntimeProvider: (() -> KeeTrustedRuntime?)?

  /**
   * TEST-ONLY narrow injection seam (phase 5c-ios): when non-nil, replaces
   * the production IME visibility lookup the KeeCoHost plugin's
   * `getHostStatus` snapshot uses — production leaves it nil and the
   * provider below resolves the containing `KeeCoViewportController` WEAKLY
   * (read-only lookup, no strong cycle, no global). Set BEFORE the view
   * loads, exactly like `hostPluginRuntimeProvider`.
   */
  open var hostPluginIMEVisibilityProvider: (() -> Bool?)?

  /**
   * TEST-ONLY (phase 4C2): swap the website data store for a NONPERSISTENT
   * one during the configuration hook, so bridge integration fixtures leave
   * no WK data behind. Read once inside `webViewConfiguration(for:)`;
   * production keeps the upstream store.
   */
  open var usesNonPersistentWebsiteDataStoreForTesting = false

  /**
   * The fixed, native-authored document-start facade (phase 4C2). Installed
   * MAIN-FRAME-ONLY on the REAL content controller after Capacitor's own
   * scripts are registered and BEFORE the first navigation, so every
   * document — including the very first — sees the immutable
   * `window.__keecoNativeBridge`. It contains NO dynamic content and
   * interpolates nothing: the page's envelope crosses as the JSON OBJECT
   * itself under the ONE transport option `envelope` (4C2R1: no string
   * double-encoding — the native side re-serializes the object with
   * JSONSerialization, so the guard's wrapper bound stays coherent: the
   * serialized wrapper is the envelope plus a fixed small overhead, with
   * no per-character escape amplification) through the pinned Capacitor
   * `nativePromise` delivery to the KeeCoHost plugin's `request` method
   * (no fetch fallback, no native HTTP, no SQL, no raw-entry surface).
   *
   * Change hints carry no route, session data or authority. Keyboard state
   * enters the document through the fixed, non-writable
   * `window.__keecoNativeIME` callback, called ONLY by the container
   * (`notifyNativeIMEVisibility`) with a strict boolean; the facade's JS
   * side forwards nothing that is not exactly `true`/`false`. On subscribe
   * it best-effort fetches the CURRENT optional `imeOpen` snapshot from
   * `getHostStatus` over the same pinned `nativePromise` delivery — absent
   * or rejected means NO event (the page keeps its browser heuristic), and
   * a snapshot that resolves after a newer native push (or after the
   * subscriber unsubscribed) is dropped. Still NO cancel, NO task stream
   * and NO native-back surface: UI-only IME evidence implies no request
   * capability and no trusted-page authorization.
   */
  private static let nativeBridgeFacadeSource = """
    (function () {
      'use strict';
      var listeners = new Set();
      Object.defineProperty(window, '__keecoCodeScanner', { configurable: false, writable: false, value: Object.freeze({
        scan: function () { return Capacitor.nativePromise('KeeCoHost', 'scanCode', {}); },
        cancel: function () { Capacitor.nativePromise('KeeCoHost', 'cancelCodeScan', {}).catch(function () {}); }
      }) });
      var pushes = 0;
      function deliver(event) {
        listeners.forEach(function (listener) {
          try {
            listener(event);
          } catch (error) {
            // One throwing listener never blocks delivery to the others.
          }
        });
      }
      var facade = Object.freeze({
        changeHints: true,
        request: function (envelope) {
          if (typeof Capacitor !== 'object' || Capacitor === null
              || typeof Capacitor.nativePromise !== 'function') {
            return Promise.reject(new Error('native_bridge_unavailable'));
          }
          return Capacitor.nativePromise('KeeCoHost', 'request', {
            envelope: envelope
          });
        },
        onEvent: function (listener) {
          if (typeof listener !== 'function') {
            return function () {};
          }
          listeners.add(listener);
          // Push revision captured at subscribe time: a native PUSH newer
          // than this pending snapshot already delivered fresher state,
          // and unsubscribing before the reply resolves cancels delivery.
          var subscriptionPushes = pushes;
          if (typeof Capacitor === 'object' && Capacitor !== null
              && typeof Capacitor.nativePromise === 'function') {
            Promise.resolve().then(function () {
              return Capacitor.nativePromise('KeeCoHost', 'getHostStatus', {});
            }).then(
              function (status) {
                if (!listeners.has(listener) || subscriptionPushes !== pushes) {
                  return;
                }
                if (status === null || typeof status !== 'object') return;
                var open = status.imeOpen;
                if (open === true || open === false) {
                  // Snapshot goes ONLY to this subscriber — deliver() would
                  // rebroadcast it to listeners added since subscribe.
                  try {
                    listener({ kind: 'ime.visibility', open: open });
                  } catch (error) {}
                }
              },
              function () {}
            );
          }
          return function () {
            listeners.delete(listener);
          };
        }
      });
      function forwardNativeIME(open) {
        // Strict boolean only — the container calls this with a Bool; any
        // other value (a page invoking the callback directly) forwards
        // nothing. This is not a generic event or eval channel.
        if (open !== true && open !== false) return;
        pushes += 1;
        deliver({ kind: 'ime.visibility', open: open });
      }
      try {
        Object.defineProperty(window, '__keecoNativeChange', {
          value: function (kind) {
            if (kind === 'todo.opened' || kind === 'session.changed' || kind === 'session.preview') {
              deliver({ kind: kind });
            }
          }
        });
        Object.defineProperty(window, '__keecoNativeIME', {
          value: forwardNativeIME,
          writable: false,
          enumerable: false,
          configurable: false
        });
        Object.defineProperty(window, '__keecoNativeBridge', {
          value: facade,
          writable: false,
          enumerable: false,
          configurable: false
        });
      } catch (error) {
        // A document that already froze its own property keeps it: the
        // facade stays absent rather than redefined.
      }
    })();
    """

  // MARK: - Hook 1: pinned descriptor (before anything loads)

  override open func instanceDescriptor() -> InstanceDescriptor {
    let descriptor = super.instanceDescriptor()
    // No live-update snapshot, no remote server, no scheme/host overrides,
    // and never super's restored location: the app location is ALWAYS the
    // immutable folder inside the app bundle, present or not.
    descriptor.serverURL = nil
    descriptor.urlScheme = InstanceDescriptorDefaults.scheme
    descriptor.urlHostname = InstanceDescriptorDefaults.hostname
    descriptor.appLocation = pinnedPublicRoot
    // 4C2R1: the descriptor DEFAULT is `.debug`, and the pinned
    // CapacitorBridge.toJs prints every result payload prefix into native
    // logs when debug logging is enabled — once real session/model replies
    // flow, that would log private content. Pinned OFF with the public
    // enum; the app keeps its own fixed native diagnostics instead.
    descriptor.loggingBehavior = InstanceLoggingBehavior.none
    if !FileManager.default.fileExists(atPath: pinnedPublicRoot.path) {
      // The prepare step has not packaged the shared web UI. Say so
      // honestly and let the upstream load fail visibly rather than
      // pointing anywhere else.
      CAPLog.print(
        "[KeeCo] bundled 'public' directory is absent — run the prepare step "
          + "(node apps/mobile/ios/App/prepare.mjs) before building; "
          + "the web view will fail to load rather than point anywhere else"
      )
    }
    return descriptor
  }

  // MARK: - Hook 2: local-scheme confinement (before the WKWebView exists)

  /**
   * Runs FIRST in upstream's `prepareWebView` — BEFORE it registers the
   * local-scheme asset handler (pinned source lines 296-298). The override
   * retains `super`'s fully configured object pristine and returns an
   * independent scratch configuration carrying the same intent: the SHARED
   * `WKPreferences` / `WKWebpagePreferences` / `WKWebsiteDataStore`
   * instances (cookie-observer store, element-fullscreen preference,
   * content mode) and the value preferences (inline media, AirPlay,
   * user-action-for-playback, app-bound-domains limit, appended user
   * agent). Upstream's subsequent `setURLSchemeHandler` and
   * `userContentController` assignments land on the scratch object, which
   * never backs a WKWebView; scheme-handler registries are per
   * configuration object, so nothing of them reaches the retained one.
   */
  override open func webViewConfiguration(
    for instanceConfiguration: InstanceConfiguration
  ) -> WKWebViewConfiguration {
    let upstream = super.webViewConfiguration(for: instanceConfiguration)
    pristineConfiguration = upstream
    if usesNonPersistentWebsiteDataStoreForTesting {
      // Test seam only (see the declaration): applied BEFORE the scratch
      // copy so both objects share the one non-persistent store, exactly
      // as they share the upstream one in production.
      upstream.websiteDataStore = .nonPersistent()
    }
    let scratch = WKWebViewConfiguration()
    scratch.preferences = upstream.preferences
    scratch.defaultWebpagePreferences = upstream.defaultWebpagePreferences
    scratch.websiteDataStore = upstream.websiteDataStore
    if let userAgent = upstream.applicationNameForUserAgent {
      scratch.applicationNameForUserAgent = userAgent
    }
    scratch.allowsInlineMediaPlayback = upstream.allowsInlineMediaPlayback
    scratch.suppressesIncrementalRendering =
      upstream.suppressesIncrementalRendering
    scratch.allowsAirPlayForMediaPlayback =
      upstream.allowsAirPlayForMediaPlayback
    scratch.mediaTypesRequiringUserActionForPlayback =
      upstream.mediaTypesRequiringUserActionForPlayback
    scratch.limitsNavigationsToAppBoundDomains =
      upstream.limitsNavigationsToAppBoundDomains
    return scratch
  }

  /**
   * Constructs the REAL WKWebView on a configuration that never carried
   * upstream's scheme handler. WebKit's registered-handler map on one
   * `WKWebViewConfiguration` cannot be replaced —
   * `setURLSchemeHandler(nil, …)` does NOT deregister and a second
   * registration for the same scheme throws (observed on the simulator,
   * phase 4B1) — so there is no removal and no re-registration here: the
   * retained pristine configuration receives `KeePublicAssetSchemeHandler`
   * as its FIRST local-scheme registration, plus everything upstream added
   * to the scratch configuration AFTER the earlier hook — crucially the
   * EXACT upstream `WKUserContentController` (the real bridge scripts and
   * message handlers) and the data store. The scratch's scheme-handler
   * registration is not transferable and dies with the scratch object. If
   * the hooks ever run in an unexpected order (no retained pristine
   * object), the fallback is a brand-new configuration seeded the same way
   * — fail-closed on the scheme route and loud, never an unguarded reuse
   * of upstream's object.
   */
  override open func webView(
    with frame: CGRect,
    configuration: WKWebViewConfiguration
  ) -> WKWebView {
    let scheme = InstanceDescriptorDefaults.scheme
    let actual: WKWebViewConfiguration
    if let pristine = pristineConfiguration {
      actual = pristine
    } else {
      // Unexpected hook order (the pinned upstream calls
      // webViewConfiguration(for:) first; a future change might not).
      // Fail closed: a fresh object still gives our handler the first
      // local-scheme registration and nothing of upstream's scheme route
      // survives.
      CAPLog.print(
        "[KeeCo] webView(with:) ran without the retained pristine "
          + "configuration — assembling on a fail-closed fresh configuration"
      )
      actual = WKWebViewConfiguration()
    }
    pristineConfiguration = nil // one-shot: never reused across assemblies
    // Transfer what upstream put on the scratch configuration after the
    // earlier hook (same shared instances/values there, plus its content
    // controller and data store).
    actual.preferences = configuration.preferences
    actual.defaultWebpagePreferences = configuration.defaultWebpagePreferences
    actual.websiteDataStore = configuration.websiteDataStore
    if let userAgent = configuration.applicationNameForUserAgent {
      actual.applicationNameForUserAgent = userAgent
    }
    actual.allowsInlineMediaPlayback = configuration.allowsInlineMediaPlayback
    actual.suppressesIncrementalRendering =
      configuration.suppressesIncrementalRendering
    actual.allowsAirPlayForMediaPlayback =
      configuration.allowsAirPlayForMediaPlayback
    actual.mediaTypesRequiringUserActionForPlayback =
      configuration.mediaTypesRequiringUserActionForPlayback
    actual.limitsNavigationsToAppBoundDomains =
      configuration.limitsNavigationsToAppBoundDomains
    actual.userContentController = configuration.userContentController
    // Installed ALWAYS, even when the public root is missing: the handler
    // then fails every request honestly (deny-by-default) instead of
    // leaving upstream's file-route handler in place. First registration
    // on this object — no removal/re-registration, so no WebKit exception.
    let handler = KeePublicAssetSchemeHandler(
      publicRoot: pinnedPublicRoot,
      allowedOrigins: .bundled(
        scheme: scheme, host: InstanceDescriptorDefaults.hostname
      )
    )
    actual.setURLSchemeHandler(handler, forURLScheme: scheme)
    assetHandler = handler // retained here as well as by the configuration
    return super.webView(with: frame, configuration: actual)
  }

  // MARK: - Hook 3: WebKit policy (after bridge creation, before first load)

  override open func capacitorDidLoad() {
    super.capacitorDidLoad()
    guard let webView else { return }

    webView.allowsLinkPreview = false
    webView.allowsBackForwardNavigationGestures = false
    webView.configuration.preferences.javaScriptCanOpenWindowsAutomatically = false

    navigationProxy = KeeNavigationDelegateProxy.install(
      on: webView, policy: navigationPolicy
    )
    navigationProxy?.documentInvalidated = { [weak self] in self?.hostPlugin?.invalidateDocumentTransfers() }
    uiProxy = KeeUIDelegateProxy.install(on: webView)

    // The immutable native-bridge facade rides the SAME real content
    // controller as Capacitor's injected scripts — appended AFTER them
    // (registration order is execution order at document start), and still
    // BEFORE the first navigation this hook precedes. Main frame only: a
    // subframe never sees the facade.
    let facadeController: WKUserContentController
    if let concreteBridge = bridge as? CapacitorBridge {
      facadeController = concreteBridge.webViewDelegationHandler.contentController
    } else {
      facadeController = webView.configuration.userContentController
    }
    facadeController.addUserScript(
      WKUserScript(
        source: Self.nativeBridgeFacadeSource,
        injectionTime: .atDocumentStart,
        forMainFrameOnly: true
      ))

    // Fail-closed handler swap: the upstream `bridge` registration is
    // removed FIRST, so the only possible outcomes are the authenticated
    // guard or a handler that drops everything — never an unrestricted
    // upstream handler. The concrete `CapacitorBridge` type is used for
    // the delegation handler because `webViewDelegationHandler` and
    // `registerPluginInstance` are verified public members of that class;
    // `bridge` only types as the protocol.
    if let concreteBridge = bridge as? CapacitorBridge {
      let delegationHandler = concreteBridge.webViewDelegationHandler
      let controller = delegationHandler.contentController
      let senderGuard = KeeBridgeMessageGuard(
        upstream: delegationHandler,
        allowedOrigins: navigationPolicy.allowedOrigins,
        allowedRoutes: allowedMessageRoutes
      )
      senderGuard.expectedWebView = webView
      controller.removeScriptMessageHandler(forName: Self.bridgeMessageName)
      controller.add(senderGuard, name: Self.bridgeMessageName)
      messageGuard = senderGuard
      let plugin = KeeCoHostPlugin(
        runtimeProvider: hostPluginRuntimeProvider ?? { KeeCoAppHost.shared?.runtime },
        imeVisibilityProvider: hostPluginIMEVisibilityProvider
          ?? { [weak self] () -> Bool? in
            (self?.parent as? KeeCoViewportController)?.dockedKeyboardVisible
          })
      hostPlugin = plugin
      concreteBridge.registerPluginInstance(plugin)
      KeeSystemNavigation.shared.bridge = self
      watchShareInbox()
      for name in ["KeeCoSessionChanged", "KeeCoTodoOpened"] {
        NotificationCenter.default.addObserver(self, selector: #selector(nativeChange(_:)),
          name: Notification.Name(name), object: nil)
      }
    } else {
      // Bridge unreachable in this pinned version's shape: deny
      // everything rather than leave upstream's unrestricted handler.
      let denyAll = KeeBridgeMessageGuard(
        upstream: KeeSilentMessageHandler(),
        allowedOrigins: navigationPolicy.allowedOrigins,
        allowedRoutes: [:]
      )
      denyAll.expectedWebView = webView
      let controller = webView.configuration.userContentController
      controller.removeScriptMessageHandler(forName: Self.bridgeMessageName)
      controller.add(denyAll, name: Self.bridgeMessageName)
      messageGuard = denyAll
    }
  }

  private func watchShareInbox() {
    guard let inbox = KeeShareInbox.shared else { return }
    NotificationCenter.default.addObserver(self, selector: #selector(checkShareInbox),
      name: UIApplication.didBecomeActiveNotification, object: nil)
    // A share extension can commit while KeeCo stays active in a second window.
    let descriptor = Darwin.open(inbox.root.path, O_EVTONLY | O_CLOEXEC)
    guard descriptor >= 0 else { return }
    let changes = DispatchSource.makeFileSystemObjectSource(fileDescriptor: descriptor, eventMask: .write, queue: .main)
    changes.setEventHandler { [weak self] in self?.checkShareInbox() }
    changes.setCancelHandler { Darwin.close(descriptor) }
    shareChanges = changes
    changes.resume()
  }

  @objc private func checkShareInbox() {
    guard UIApplication.shared.applicationState == .active else { return }
    DispatchQueue.global(qos: .utility).async { [weak self] in
      guard KeeShareInbox.shared?.pending() == true else { return }
      DispatchQueue.main.async {
        guard UIApplication.shared.applicationState == .active, let self, let web = self.webView,
          let url = web.url, web.window?.isKeyWindow == true, self.navigationPolicy.allowedOrigins.allows(url) else { return }
        web.evaluateJavaScript("window.dispatchEvent(new Event('keeco:share-available'))", completionHandler: nil)
      }
    }
  }

  @MainActor func openSystemEntry(_ entry: KeeSystemNavigation.Destination) async -> Bool {
    guard let web = webView, let url = web.url, !web.isLoading, web.window?.isKeyWindow == true,
      navigationPolicy.allowedOrigins.allows(url) else { return false }
    return await withCheckedContinuation { continuation in
      web.callAsyncJavaScript(
        "return !window.dispatchEvent(new CustomEvent('keeco:system-entry', {detail: entry, cancelable: true}));",
        arguments: ["entry": entry.key], in: nil, in: .page
      ) { result in
        continuation.resume(returning: (try? result.get()) as? Bool == true)
      }
    }
  }

  @objc private func nativeChange(_ notification: Notification) {
    guard let web = webView, let url = web.url,
      navigationPolicy.allowedOrigins.allows(url) else { return }
    let kind = notification.name.rawValue == "KeeCoTodoOpened" ? "todo.opened"
      : notification.userInfo?["preview"] as? Bool == true ? "session.preview" : "session.changed"
    web.evaluateJavaScript("window.__keecoNativeChange?.('\(kind)')", completionHandler: nil)
  }

  // MARK: - IME evidence (phase 5c-ios)

  /**
   * The ONLY native emit path for the shared bridge v1.4 `ime.visibility`
   * push, called exclusively by the containing `KeeCoViewportController`
   * after its layout settles (deduplicated there). Delivers one fixed
   * callback invocation with the SERIALIZED boolean into the REAL main
   * document — `evaluateJavaScript` runs in the main frame — and only when
   * the actual main-document URL is at the pinned allowed origin: a foreign
   * or transitional document receives nothing. There is no user-provided
   * JS, path or eval surface here; the argument is a Swift `Bool`
   * interpolated as `true`/`false` and the facade's JS side drops anything
   * that is not exactly a boolean. A missing callback (mid-navigation, no
   * facade) is simply no delivery — never an error surface. UI-only IME
   * evidence: this grants no request, stream, cancel or back capability.
   */
  func notifyNativeIMEVisibility(_ open: Bool) {
    guard let web = webView, let url = web.url,
      navigationPolicy.allowedOrigins.allows(url)
    else { return }
    web.evaluateJavaScript(
      "window.__keecoNativeIME === undefined ? 0 : window.__keecoNativeIME(\(open))"
    ) { _, _ in
      // The fixed callback ignores non-boolean input, and a missing one is
      // an honest no-op: no fallback, no error reporting here.
    }
  }
}

/**
 * The production viewport container: the scene's root view controller,
 * embedding exactly one hardened `KeeCoBridgeViewController` as its child.
 * Installed bare as root, the bridge's WKWebView filled the whole screen
 * and laid out under the status bar, notch and home indicator. Contained
 * here, the child gets real UIKit geometry instead: pinned to this
 * container's safe-area guide on the top/leading/trailing edges, and to
 * `keyboardLayoutGuide.topAnchor` at the bottom — with no docked keyboard
 * that guide's top sits at the safe-area bottom (`followsUndockedKeyboard`
 * keeps its false default), and a docked keyboard resizes the child rather
 * than overlaying it. The child's scroll view then turns OFF automatic
 * content-inset adjustment once its view exists, so WebKit does not
 * double-apply the safe insets the container already spent. Besides owning
 * the geometry, this is the app's ONLY IME-evidence source (phase 5c-ios):
 * `dockedKeyboardVisible` reads the keyboard/safe-area layout guides and
 * UIKit's explicit dismissal signal, then forwards known state to the bridge
 * child as the shared bridge v1.4 `ime.visibility` push, so keyboard state
 * survives rotation and focus transfer where a viewport heuristic resets
 * its baseline. A floating/undocked keyboard is deliberately not tracked
 * (`followsUndockedKeyboard` stays false). No iPad, multi-scene or
 * back-support behavior lives here.
 */
final class KeeCoViewportController: UIViewController {
  private let bridge: KeeCoBridgeViewController

  /// Small numerical tolerance for the docked-vs-hidden guide comparison:
  /// the hidden guide's top sits AT the safe-area bottom, and pixel
  /// rounding must never turn a docked sliver into "hidden".
  private static let keyboardTolerance: CGFloat = 0.5

  /// The last state already forwarded to the bridge child (deduplication:
  /// repeated identical layouts emit nothing; `nil` = nothing emitted yet).
  private var lastNotifiedIMEVisibility: Bool?
  private var keyboardWasDismissed = false
  private var keyboardCeiling: NSLayoutConstraint?

  init(bridge: KeeCoBridgeViewController = KeeCoBridgeViewController()) {
    self.bridge = bridge
    super.init(nibName: nil, bundle: nil)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) is not supported for the production viewport")
  }

  /**
   * The docked-keyboard visibility the UIKit layout guides ACTUALLY report:
   * `true` when the keyboard layout guide's top sits measurably ABOVE the
   * safe-area bottom (a docked keyboard occupies space), `false` when it
   * sits at/below it (hidden — the guide's frame there is typically
   * zero-HEIGHT at the bottom edge, which is a settled KNOWN state, not an
   * unknown one; `followsUndockedKeyboard` false means only the docked
   * keyboard is followed). `nil` is the honest UNKNOWN — view not loaded,
   * not in a window, or the layout not settled yet (the keyboard guide
   * never laid out, zero WIDTH, or a degenerate safe-area frame): unknown
   * is never invented as `false`. UIKit's explicit hide notification takes
   * precedence over a stale accessory frame left by a dismissed keyboard.
   * No WebView viewport heuristic or business state determines visibility.
   */
  var dockedKeyboardVisible: Bool? {
    guard isViewLoaded, view.window != nil else { return nil }
    if keyboardWasDismissed { return false }
    let keyboardFrame = view.keyboardLayoutGuide.layoutFrame
    let safeFrame = view.safeAreaLayoutGuide.layoutFrame
    guard keyboardFrame.width > 0, !safeFrame.isEmpty else { return nil }
    return safeFrame.maxY - keyboardFrame.minY > Self.keyboardTolerance
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground

    addChild(bridge)
    view.addSubview(bridge.view)
    bridge.view.translatesAutoresizingMaskIntoConstraints = false
    // Some third-party keyboards leave an accessory-height layout guide
    // after UIKit has dismissed the keyboard. Use UIKit's hide notification
    // to release that stale ceiling; a subsequent show restores guide tracking.
    let keyboardCeiling = bridge.view.bottomAnchor.constraint(
      lessThanOrEqualTo: view.keyboardLayoutGuide.topAnchor)
    self.keyboardCeiling = keyboardCeiling
    let preferredBottom = bridge.view.bottomAnchor.constraint(
      equalTo: view.safeAreaLayoutGuide.bottomAnchor)
    preferredBottom.priority = .defaultHigh
    NSLayoutConstraint.activate([
      bridge.view.topAnchor.constraint(
        equalTo: view.safeAreaLayoutGuide.topAnchor),
      bridge.view.leadingAnchor.constraint(
        equalTo: view.safeAreaLayoutGuide.leadingAnchor),
      bridge.view.trailingAnchor.constraint(
        equalTo: view.safeAreaLayoutGuide.trailingAnchor),
      keyboardCeiling,
      bridge.view.bottomAnchor.constraint(lessThanOrEqualTo: view.safeAreaLayoutGuide.bottomAnchor),
      preferredBottom,
    ])
    bridge.didMove(toParent: self)
    NotificationCenter.default.addObserver(self, selector: #selector(keyboardWillShow(_:)),
      name: UIResponder.keyboardWillShowNotification, object: nil)
    NotificationCenter.default.addObserver(self, selector: #selector(keyboardWillHide(_:)),
      name: UIResponder.keyboardWillHideNotification, object: nil)

    // Adding the child's view above loaded it, so the WKWebView the final
    // `loadView()` builds already exists; disable the scroll view's
    // automatic safe-inset adjustment now that the container owns those
    // insets in its own constraints.
    bridge.webView?.scrollView.contentInsetAdjustmentBehavior = .never
  }

  @objc private func keyboardWillShow(_ notification: Notification) {
    guard view.window?.isKeyWindow == true else { return }
    keyboardWasDismissed = false
    keyboardCeiling?.isActive = true
    view.setNeedsLayout()
  }

  @objc private func keyboardWillHide(_ notification: Notification) {
    guard view.window?.isKeyWindow == true else { return }
    keyboardWasDismissed = true
    keyboardCeiling?.isActive = false
    let duration = (notification.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? NSNumber)?.doubleValue ?? 0.25
    UIView.animate(withDuration: duration, delay: 0, options: [.beginFromCurrentState, .curveEaseInOut]) {
      self.view.layoutIfNeeded()
    }
    notifyCurrentIMEVisibilityIfNeeded()
  }

  deinit { NotificationCenter.default.removeObserver(self) }

  /// Every layout pass (keyboard show/hide, rotation, safe-area change) is
  /// the one honest moment the IME state may have changed: forward the
  /// CURRENT KNOWN state, if any, to the bridge child.
  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    notifyCurrentIMEVisibilityIfNeeded()
  }

  /// First appearance cover: layout already ran, but the state known before
  /// the view joined the window was unreachable — publish it once visible.
  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    notifyCurrentIMEVisibilityIfNeeded()
  }

  /// Forwards the current KNOWN docked-keyboard state to the retained
  /// bridge child, deduplicated: repeated identical layouts (and the
  /// UNKNOWN `nil`) emit nothing. The child owns the pinned-origin delivery
  /// guard; this container only reports what the guides actually say.
  private func notifyCurrentIMEVisibilityIfNeeded() {
    guard let visible = dockedKeyboardVisible,
      visible != lastNotifiedIMEVisibility
    else { return }
    lastNotifiedIMEVisibility = visible
    bridge.notifyNativeIMEVisibility(visible)
  }

  // Containment must not swallow the child's UIKit chrome answers: every
  // one of these forwards to the bridge through public UIKit APIs.

  override var preferredStatusBarStyle: UIStatusBarStyle {
    bridge.preferredStatusBarStyle
  }

  override var prefersStatusBarHidden: Bool {
    bridge.prefersStatusBarHidden
  }

  override var prefersHomeIndicatorAutoHidden: Bool {
    bridge.prefersHomeIndicatorAutoHidden
  }

  override var supportedInterfaceOrientations: UIInterfaceOrientationMask {
    bridge.supportedInterfaceOrientations
  }
}
