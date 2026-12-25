import AppIntents
import AVFoundation
#if KEECO_NFC
import CoreNFC
#endif
import Capacitor
import Contacts
import CoreLocation
import CoreMotion
import CoreSpotlight
import EventKit
import FileProvider
import MediaPlayer
import MessageUI
import Photos
import PhotosUI
import Security
import UniformTypeIdentifiers
import UserNotifications
import WebKit
import XCTest
@testable import App

/**
 * Phase-4C2 end-to-end native bridge tests: the REAL WKWebView document
 * (the real controller, the real bundled UI at the pinned origin) → the
 * REAL document-start `__keecoNativeBridge` facade → the pinned Capacitor
 * `nativePromise` delivery → the sender-authenticated message guard → the
 * KeeCoHost plugin's `request` route → an INJECTED, test-owned trusted
 * runtime → the REAL packaged carrier (JavaScriptCore) with the SHARED
 * `createMobileNativeBridgeHost` dispatcher → the shared trusted entries →
 * real SQLite in a per-test owned directory.
 *
 * No fabricated protocol responder anywhere in the chain: every answer is
 * produced by the shared modules the app ships.
 *
 * Fixture hygiene (4C2R2): cleanup is coordinated at the ROOT level. The
 * root's teardown is registered WHEN THE ROOT IS CREATED — before any
 * runtime adoption — so it runs AFTER every runtime's close block (LIFO),
 * and it unlinks the root ONLY when EVERY runtime ever bound to it has
 * RECORDED an actual `.closed` shutdown outcome AND a closed raw database;
 * `phase == .shutDown` alone is not a confirmed close (the terminal phase
 * commits before the async release), and any failed close RETAINS the root
 * (never unlink an open database — a closed earlier owner sharing the root
 * must not delete it under a failed later owner). Each WK document lives
 * in a revocable fixture box: its plugin runtime provider is revoked and
 * the controller ownership dropped BEFORE any runtime close, so late page
 * retries cannot race a shutdown; cleanup never instantiates a view that
 * never loaded. Tests use a fake in-memory Keychain, a non-persistent WK
 * data store, and their own isolated database directories; production
 * bootstraps nothing in this host (`KeeCoAppHost.shared` stays nil unless
 * a test injects a provider).
 *
 * Concurrency rule (phase 4C-shared stall): nothing here blocks inside a
 * JSC SQL callback — all waits are main-runloop spins or XCTWaiter waits
 * over asynchronous completions.
 */
final class KeeNativeBridgeIntegrationTests: XCTestCase {
  // MARK: - Owned fixtures

  /** One owned runtime. `confirmedClosed` is set ONLY after an actual
   *  `.closed` shutdown outcome with a closed raw database — recorded both
   *  by in-test shutdowns and by the runtime's teardown block. */
  private final class RuntimeFixture {
    let runtime: KeeTrustedRuntime
    private let lock = NSLock()
    private var confirmedClosed = false

    init(runtime: KeeTrustedRuntime) {
      self.runtime = runtime
    }

    var isConfirmedClosed: Bool {
      lock.lock()
      defer { lock.unlock() }
      return confirmedClosed
    }

    func recordConfirmedClose() {
      lock.lock()
      confirmedClosed = true
      lock.unlock()
    }
  }

  /** One owned root directory and EVERY runtime and EXTRA database handle
   *  ever bound to it. Its teardown is registered at CREATION (before any
   *  adoption), so it runs AFTER all runtime close blocks and is the ONLY
   *  place the directory is unlinked. */
  private final class RootFixture {
    let root: URL
    private let lock = NSLock()
    private var runtimes: [RuntimeFixture] = []
    /** EVERY extra test-owned SQLite handle opened against this root
     *  (4C3B-R1): STRONGLY retained — a deinit is not a confirmed close —
     *  and registered at OPEN time, before any query can fail and early
     *  return past the registration. The root refuses to unlink while any
     *  is still open (a failed close keeps the handle open and the root
     *  retained). */
    private var extraDatabases: [KeeSqliteDatabase] = []

    init(root: URL) {
      self.root = root
    }

    func add(_ fixture: RuntimeFixture) {
      lock.lock()
      runtimes.append(fixture)
      lock.unlock()
    }

    func addExtraDatabase(_ database: KeeSqliteDatabase) {
      lock.lock()
      extraDatabases.append(database)
      lock.unlock()
    }

    /** True only when EVERY runtime ever bound to this root recorded an
     *  actual confirmed close with its raw database released AND every extra
     *  owned handle is closed now. */
    func allConfirmedClosedAndReleased() -> Bool {
      lock.lock()
      let bound = runtimes
      let databases = extraDatabases
      lock.unlock()
      return !bound.isEmpty
        && bound.allSatisfy { $0.isConfirmedClosed && !$0.runtime.facts().sqliteOpen }
        && databases.allSatisfy { $0.isClosed }
    }
  }

  /**
   * One real controller + WKWebView document whose plugin runtime provider
   * is REVOCABLE: `revokeAndStop()` withdraws the runtime (late page
   * retries then find no runtime — they cannot race a shutdown), stops the
   * document, and drops the fixture's strong controller ownership. The
   * provider result stays optional exactly like production.
   */
  private final class WKDocumentFixture {
    let controller: KeeCoBridgeViewController
    private let lock = NSLock()
    private var boundRuntime: RuntimeFixture?
    private(set) var revoked = false

    init(makeController: () -> KeeCoBridgeViewController, runtime: RuntimeFixture?) {
      let controller = makeController()
      self.controller = controller
      controller.usesNonPersistentWebsiteDataStoreForTesting = true
      if let runtime {
        lock.lock()
        boundRuntime = runtime
        lock.unlock()
      }
      controller.hostPluginRuntimeProvider = { [weak self] () -> KeeTrustedRuntime? in
        guard let self else { return nil }
        self.lock.lock()
        defer { self.lock.unlock() }
        if self.revoked { return nil }
        return self.boundRuntime?.runtime
      }
    }

    var webView: WKWebView? {
      controller.isViewLoaded ? controller.view as? WKWebView : nil
    }

    /** OPT-IN real visible window (startup tests only; main-thread like all
     *  UIKit state here): an OWNED UIWindow on the existing test scene whose
     *  root is the production `KeeCoViewportController(bridge:)`. Strongly
     *  retained here and torn down in the same revocation teardown — hidden,
     *  root detached, ownership dropped, the previous key window restored —
     *  BEFORE any runtime teardown. No other task's window is touched. */
    var ownedWindow: UIWindow?
    var previousKeyWindow: UIWindow?

    /** Hide the owned window, detach its root, drop the strong ownership and
     *  restore the key window this fixture replaced. Idempotent; a no-op for
     *  fixtures that never owned a window. */
    func tearDownOwnedWindow() {
      guard let window = ownedWindow else { return }
      if window.isKeyWindow, let previous = previousKeyWindow,
        previous !== window, !previous.isHidden
      {
        previous.makeKey()
      }
      window.isHidden = true
      window.rootViewController = nil
      ownedWindow = nil
      previousKeyWindow = nil
    }

    /** Withdraw the runtime, stop the document and release ownership. No
     *  view is instantiated during cleanup (a failed load never gets one
     *  created just to be stopped). Idempotent. */
    func revokeAndStop(_ owner: KeeNativeBridgeIntegrationTests) {
      lock.lock()
      revoked = true
      boundRuntime = nil
      lock.unlock()
      if controller.isViewLoaded {
        (controller.view as? WKWebView)?.stopLoading()
      }
      owner.wkFixtures.removeAll { $0 === self }
    }
  }

  private var rootFixtures: [RootFixture] = []
  private var wkFixtures: [WKDocumentFixture] = []

  /** A fake in-memory keychain under a unique service per label. */
  private func makeKeychain(label: String) -> KeeKeychainStore {
    makeKeychainWithBackend(label: label).store
  }

  /// Physical-device acceptance uses the OS keychain with a test-owned service.
  /// Register before adopting the runtime so cleanup runs after runtime shutdown.
  private func makeAcceptanceKeychain(root: RootFixture) -> KeeKeychainStore {
    let service = "co.keeco.tests.acceptance.\(root.root.lastPathComponent)"
    addTeardownBlock {
      let status = SecItemDelete([
        kSecClass: kSecClassGenericPassword, kSecAttrService: service
      ] as CFDictionary)
      XCTAssertTrue(status == errSecSuccess || status == errSecItemNotFound)
    }
    return KeeKeychainStore(service: service)
  }

  /**
   * The same fake keychain with its backend EXPOSED (phase 4C3B): the
   * vault-wiring tests assert the persisted key-authority items directly
   * (exactly ONE keyring item, never per-credential entries) and can
   * withdraw/corrupt that authority mid-run.
   */
  private func makeKeychainWithBackend(
    label: String
  ) -> (store: KeeKeychainStore, backend: FakeKeychainBackend) {
    let backend = FakeKeychainBackend()
    return (
      KeeKeychainStore(
        backend: backend,
        service: "co.keeco.tests.native-bridge.\(label)"
      ),
      backend
    )
  }

  /** Injectable epoch clock for the runtime's identity/session authority
   *  (the expiry test advances it deterministically — no wall-clock sleep). */
  private final class InjectableEpochClock {
    private let lock = NSLock()
    private var millis: Double = 0
    var now: Double {
      lock.lock()
      defer { lock.unlock() }
      return millis
    }
    func advance(by ms: Double) {
      lock.lock()
      millis += ms
      lock.unlock()
    }
  }

  /** ONE container over ONE freshly created unique root, with the ROOT's
   *  coordinated cleanup registered IMMEDIATELY (before any runtime is
   *  adopted over it). A reopen fixture constructs this ONCE and adopts
   *  two runtimes over the SAME returned container — `keeTestDirectory`
   *  hands out a NEW unique directory on every call, so a second call
   *  would silently test a different database. */
  private func makeContainer(
    label: String,
    file: StaticString = #filePath,
    line: UInt = #line
  ) throws -> (KeeCoContainer, RootFixture) {
    let root = RootFixture(root: try keeTestDirectory("native-bridge-\(label)"))
    rootFixtures.append(root)
    addTeardownBlock { [weak self, weak root] in
      guard let self, let root else { return }
      // Runs AFTER every runtime teardown block (LIFO): each bound runtime
      // has now had its chance to record a confirmed close. ANY unconfirmed
      // or still-open runtime retains the whole root.
      guard root.allConfirmedClosedAndReleased() else {
        XCTFail(
          "owned root retained: a runtime or an extra test-owned database "
            + "handle bound to it lacks a confirmed close (open databases "
            + "are never unlinked)",
          file: file, line: line)
        self.rootFixtures.removeAll { $0 === root }
        return
      }
      self.rootFixtures.removeAll { $0 === root }
      do {
        try FileManager.default.removeItem(at: root.root)
      } catch {
        // Never silently ignore a failed cleanup removal.
        XCTFail(
          "owned root removal failed: \(error)",
          file: file, line: line)
      }
    }
    return (
      KeeCoContainer(
        root: root.root,
        bundleResourceName: "keeco-trusted-carrier",
        bundleResourceExtension: "js"
      ),
      root
    )
  }

  /**
   * Adopts a runtime over the EXACT given container/root and registers its
   * close-only teardown block IMMEDIATELY (an early guard return can never
   * skip it). The teardown NEVER unlinks — the root's own coordinated
   * cleanup owns that decision after ALL bound runtimes settled.
   */
  private func adoptRuntime(
    container: KeeCoContainer,
    root: RootFixture,
    keychain: KeeKeychainStore,
    edgeFactory: ((KeeSqliteDatabase) -> KeeTrustedSqliteEdge)? = nil,
    engineClock: (() -> Double)? = nil,
    file: StaticString = #filePath,
    line: UInt = #line
  ) -> RuntimeFixture {
    registerOwnedRuntime(
      RuntimeFixture(runtime: KeeTrustedRuntime(
        container: container, keychainStore: keychain, edgeFactory: edgeFactory,
        nativeVault: KeeCredentialVault(keychainStore: keychain), engineClock: engineClock)),
      root: root, file: file, line: line)
  }

  /**
   * The teardown registration for ANY owned runtime (also runtimes built
   * outside `adoptRuntime`, e.g. through the production assembly seam):
   * close-only, registered IMMEDIATELY, never unlinking — the root's own
   * coordinated cleanup owns that decision after ALL bound runtimes settle.
   */
  @discardableResult
  private func registerOwnedRuntime(
    _ fixture: RuntimeFixture,
    root: RootFixture,
    file: StaticString = #filePath,
    line: UInt = #line
  ) -> RuntimeFixture {
    root.add(fixture)
    addTeardownBlock { [weak fixture] in
      guard let fixture else { return }
      guard !fixture.isConfirmedClosed else { return }
      var outcome: KeeTrustedRuntime.ShutdownOutcome?
      fixture.runtime.shutdown { result in outcome = result }
      let settled = self.spinMainLoop(until: { outcome != nil }, timeout: 60)
      guard settled, case .closed = outcome, !fixture.runtime.facts().sqliteOpen else {
        // RETAINED (root cleanup refuses to unlink): only an actual closed
        // outcome with a released raw database counts.
        XCTFail(
          "runtime teardown requires a confirmed .closed outcome and a "
            + "closed raw database — fixture root retained",
          file: file, line: line)
        return
      }
      fixture.recordConfirmedClose()
    }
    return fixture
  }

  /** Starts and waits for the completion; asserts it REALLY started and
   *  (by default) that the actual default identity became ready through
   *  the real shared bootstrap. */
  @discardableResult
  private func startAndWait(
    _ fixture: RuntimeFixture,
    expectingIdentityReady: Bool = true,
    file: StaticString = #filePath, line: UInt = #line
  ) throws -> KeeTrustedRuntime.Facts {
    let started = XCTestExpectation(description: "start completion")
    var factsResult: KeeTrustedRuntime.Facts?
    fixture.runtime.start { facts in
      factsResult = facts
      started.fulfill()
    }
    guard XCTWaiter.wait(for: [started], timeout: 60) == .completed else {
      XCTFail("runtime start did not complete", file: file, line: line)
      throw PreparationError.startTimedOut
    }
    let facts = try XCTUnwrap(factsResult, file: file, line: line)
    XCTAssertTrue(facts.started, "the runtime must report started", file: file, line: line)
    XCTAssertEqual(
      facts.identityReady, expectingIdentityReady,
      "identity readiness must match the actual bootstrap outcome (\(facts.engineReason))",
      file: file, line: line)
    return facts
  }

  /** Shutdown whose ACTUAL outcome is asserted and RECORDED in the fixture
   *  — the root cleanup relies on this record. Used in-test when a fixture
   *  step (e.g. a reopen) must not proceed before the real close. */
  private func shutdownAndWait(
    _ fixture: RuntimeFixture,
    file: StaticString = #filePath, line: UInt = #line
  ) throws {
    let done = XCTestExpectation(description: "shutdown completion")
    var outcome: KeeTrustedRuntime.ShutdownOutcome?
    fixture.runtime.shutdown { result in
      outcome = result
      done.fulfill()
    }
    guard XCTWaiter.wait(for: [done], timeout: 60) == .completed else {
      XCTFail("shutdown did not complete", file: file, line: line)
      throw PreparationError.shutdownTimedOut
    }
    guard case .closed = outcome else {
      XCTFail("shutdown must actually close: \(String(describing: outcome))",
        file: file, line: line)
      throw PreparationError.shutdownFailed
    }
    XCTAssertFalse(
      fixture.runtime.facts().sqliteOpen,
      "a closed outcome must carry the actually-closed raw database",
      file: file, line: line)
    fixture.recordConfirmedClose()
  }

  private enum PreparationError: Error {
    case startTimedOut
    case shutdownTimedOut
    case shutdownFailed
    case loadTimedOut
    case observationTimedOut
  }

  // MARK: - The REAL controller + WKWebView document

  /**
   * Loads a REAL controller (real UIKit sequence) bound to an owned
   * runtime through a REVOKABLE provider box, with a non-persistent WK
   * data store. The box's teardown (registered here, running LIFO BEFORE
   * any runtime teardown) revokes the provider, stops the document and
   * drops the strong ownership.
   */
  private func makeLoadedController(
    runtime: RuntimeFixture?,
    makeController: () -> KeeCoBridgeViewController = { KeeCoBridgeViewController() },
    attachVisibleWindow: Bool = false,
    file: StaticString = #filePath, line: UInt = #line
  ) throws -> WKDocumentFixture {
    let box = WKDocumentFixture(makeController: makeController, runtime: runtime)
    wkFixtures.append(box)
    addTeardownBlock { [weak box] in
      guard let box else { return }
      // BEFORE any runtime teardown (LIFO): late page retries find no
      // runtime instead of racing a shutdown, and the OPT-IN owned visible
      // window (if any) is hidden, detached and released in the same step.
      box.revokeAndStop(self)
      box.tearDownOwnedWindow()
    }
    if attachVisibleWindow {
      let idleTimerWasDisabled = UIApplication.shared.isIdleTimerDisabled
      UIApplication.shared.isIdleTimerDisabled = true
      addTeardownBlock {
        UIApplication.shared.isIdleTimerDisabled = idleTimerWasDisabled
      }
      try attachOwnedVisibleWindow(to: box, file: file, line: line)
    }
    let view = try XCTUnwrap(
      box.controller.view as? WKWebView, "loadView must install the WKWebView",
      file: file, line: line)
    if !spinMainLoop(until: { view.url != nil && !view.isLoading }, timeout: 20) {
      XCTFail("the first navigation did not finish loading", file: file, line: line)
      throw PreparationError.loadTimedOut
    }
    return box
  }

  /** OPT-IN (the two startup tests only): installs the controller under the
   *  REAL production root — `KeeCoViewportController(bridge:)` — as the root
   *  of an OWNED UIWindow attached to the EXISTING test UIWindowScene, made
   *  key and visible and laid out BEFORE any observation, so the document
   *  renders with real non-zero geometry instead of a detached zero-sized
   *  web view. The fixture teardown registered by the caller already covers
   *  every later throw. Only this task's own window is created or hidden. */
  private func attachOwnedVisibleWindow(
    to box: WKDocumentFixture,
    file: StaticString = #filePath, line: UInt = #line
  ) throws {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let scene = try XCTUnwrap(
      scenes.first { $0.activationState == .foregroundActive } ?? scenes.first,
      "the test host must provide a UIWindowScene for the owned visible window",
      file: file, line: line)
    let window = UIWindow(windowScene: scene)
    box.ownedWindow = window
    // Captured BEFORE makeKeyAndVisible so teardown can restore it.
    box.previousKeyWindow = scene.keyWindow
    window.rootViewController = KeeCoViewportController(bridge: box.controller)
    window.makeKeyAndVisible()
    window.layoutIfNeeded()
    XCTAssertFalse(
      window.bounds.width <= 0 || window.bounds.height <= 0,
      "the owned window must carry the real non-zero scene bounds",
      file: file, line: line)
  }

  /** Typed, run-loop-driven bounded wait — no KVC predicate strings. */
  private func spinMainLoop(until condition: () -> Bool, timeout: TimeInterval) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
      if condition() { return true }
      RunLoop.main.run(until: Date().addingTimeInterval(0.05))
    }
    return condition()
  }

  // MARK: - Driving the facade from real document JavaScript

  private enum BridgeOutcome {
    case result([String: Any])
    case failure([String: Any])
    case rejected(String)
    case timedOut
  }

  /** A valid JS string literal for embedding an exact JSON text in test
   *  script (JSONSerialization escapes the same characters JS does). */
  private func jsLiteral(_ text: String) -> String {
    guard
      let data = try? JSONSerialization.data(
        withJSONObject: text, options: [.fragmentsAllowed]),
      let literal = String(data: data, encoding: .utf8)
    else { return "\"\"" }
    return literal
  }

  /** A shared-protocol request envelope as a TYPED dictionary — the test
   *  never hand-interpolates JSON text. */
  private func envelope(
    operation: String,
    key: String = "nb-0123456789abcdef",
    payload: Any? = nil,
    major: Int = 1,
    minor: Int = 2,
    afterCursor: Any? = nil,
    kind: String = "request"
  ) -> [String: Any] {
    var envelope: [String: Any] = [
      "kind": kind,
      "protocol": ["major": major, "minor": minor],
      "key": key,
      "operation": operation,
      "payload": payload ?? NSNull()
    ]
    if let afterCursor {
      envelope["afterCursor"] = afterCursor
    }
    return envelope
  }

  private func envelopeJSON(_ envelope: [String: Any]) throws -> String {
    let data = try JSONSerialization.data(withJSONObject: envelope)
    return try XCTUnwrap(String(data: data, encoding: .utf8))
  }

  /** One `window.__keecoNativeBridge.request(envelope)` from the loaded
   *  document. The envelope crosses as a typed dictionary serialized ONCE
   *  here (matching the production object transport); the promise outcome
   *  is polled through a probe variable because WKWebView evaluation does
   *  not await promises. */
  private func bridgeRequest(
    _ web: WKWebView, envelope: [String: Any], timeout: TimeInterval = 30
  ) throws -> BridgeOutcome {
    let literal = jsLiteral(try envelopeJSON(envelope))
    let submitted = XCTestExpectation(description: "request submitted")
    var submitError: Error?
    web.evaluateJavaScript(
      """
      (function () {
        window.__keecoBridgeProbe = null;
        window.__keecoNativeBridge.request(JSON.parse(\(literal))).then(
          function (r) {
            window.__keecoBridgeProbe = 'OK:' + JSON.stringify(r);
          },
          function (e) {
            window.__keecoBridgeProbe =
              'ERR:' + (e && e.message ? e.message : String(e));
          }
        );
        return 'submitted';
      })();
      """
    ) { _, error in
      submitError = error
      submitted.fulfill()
    }
    XCTAssertEqual(
      XCTWaiter.wait(for: [submitted], timeout: 10), .completed,
      "submitting the facade request must complete")
    XCTAssertNil(submitError, "submitting the facade request must not throw")
    var probe: String?
    if !spinMainLoop(
      until: {
        probe = self.readProbe(web)
        return probe != nil
      }, timeout: timeout
    ) {
      return .timedOut
    }
    guard let text = probe else { return .timedOut }
    if text.hasPrefix("ERR:") {
      return .rejected(String(text.dropFirst(4)))
    }
    guard text.hasPrefix("OK:"),
      let data = String(text.dropFirst(3)).data(using: .utf8),
      let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    else { return .timedOut }
    return object["kind"] as? String == "failure" ? .failure(object) : .result(object)
  }

  private func readProbe(_ web: WKWebView) -> String? {
    let read = XCTestExpectation(description: "probe read")
    var value: String?
    web.evaluateJavaScript(
      "window.__keecoBridgeProbe === undefined ? null : window.__keecoBridgeProbe"
    ) { result, _ in
      value = result as? String
      read.fulfill()
    }
    _ = XCTWaiter.wait(for: [read], timeout: 10)
    return (value == nil || value?.isEmpty == true) ? nil : value
  }

  private func failureCode(_ outcome: BridgeOutcome) -> String? {
    if case .failure(let envelope) = outcome {
      return (envelope["failure"] as? [String: Any])?["code"] as? String
    }
    return nil
  }

  // MARK: - Engine secrets-facility probes (phase 4C3B)

  /** Resolves one secrets-presence probe (main-queue completion, bounded
   *  XCTWaiter wait — nothing blocks inside JSC). */
  private func secretsPresent(engine: KeeTrustedAbiEngine) -> Bool {
    let done = XCTestExpectation(description: "secrets presence probe")
    var present = false
    engine.probeSecretsPresent { result in
      present = result
      done.fulfill()
    }
    XCTAssertEqual(XCTWaiter.wait(for: [done], timeout: 10), .completed)
    return present
  }

  /** Fixture convenience; no engine → false. */
  private func secretsPresent(_ fixture: RuntimeFixture) -> Bool {
    guard let engine = fixture.runtime.engine else { return false }
    return secretsPresent(engine: engine)
  }

  /** Resolves one seal/open probe call through the SAME facility object the
   *  shared entries bind. The returned tuple is (value, fixed exception
   *  message, hostile-getter-ran). */
  private func secretsProbeResult(
    _ fixture: RuntimeFixture,
    operation: String,
    argument: KeeTrustedAbiEngine.SecretsProbeArgument
  ) -> (returned: String?, message: String?, getterRan: Bool) {
    guard let engine = fixture.runtime.engine else {
      return (nil, "probe_unavailable", false)
    }
    let done = XCTestExpectation(description: "secrets call probe")
    var returned: String?
    var message: String?
    var getterRan = false
    engine.probeSecretsCall(operation: operation, argument: argument) {
      result, failure, ran in
      returned = result
      message = failure
      getterRan = ran
      done.fulfill()
    }
    XCTAssertEqual(XCTWaiter.wait(for: [done], timeout: 10), .completed)
    return (returned, message, getterRan)
  }

  // MARK: - Document-start proof through a real injection-order observer

  /**
   * TEST-ONLY controller subclass (4C2R2): appends ONE more MAIN-FRAME
   * document-start user script AFTER the production facade (user-script
   * registration order IS execution order at document start) and BEFORE
   * the first navigation (viewDidLoad/loadWebView runs after
   * capacitorDidLoad). The observer script records the facade facts it
   * finds at its own document-start execution — the honest, synchronous
   * proof of the injection order inside the REAL first document, with no
   * delegate replacement and no async didCommit race. It contains no
   * bridge surface of its own and adds nothing to the page.
   */
  private final class DocumentStartObservingController: KeeCoBridgeViewController {
    private static let observerSource = """
      (function () {
        var facade = window.__keecoNativeBridge;
        var descriptor = facade === undefined
          ? null
          : Object.getOwnPropertyDescriptor(window, '__keecoNativeBridge');
        window.__keecoDocumentStartFacts = {
          type: typeof facade,
          keys: facade && typeof facade === 'object'
            ? Object.keys(facade).sort() : null,
          writable: descriptor ? descriptor.writable : null,
          configurable: descriptor ? descriptor.configurable : null
        };
      })();
      """

    override func capacitorDidLoad() {
      super.capacitorDidLoad()
      guard let webView else { return }
      webView.configuration.userContentController.addUserScript(
        WKUserScript(
          source: Self.observerSource,
          injectionTime: .atDocumentStart,
          forMainFrameOnly: true
        ))
    }
  }

  func testUnsupportedClockActionsAndScheduleExpiry() throws {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let at = now.addingTimeInterval(60)
    XCTAssertEqual(try KeeDeviceSystem.scheduledDate(at, asOf: now), at)
    XCTAssertThrowsError(try KeeDeviceSystem.scheduledDate(at, asOf: now.addingTimeInterval(55))) { error in
      guard case KeeDeviceData.Failure.refused("schedule_expired") = error else { return XCTFail("\(error)") }
    }
    XCTAssertThrowsError(try KeeDeviceSystem.scheduledDate(now.addingTimeInterval(366 * 86400 + 1), asOf: now))
    let bridge = KeeDeviceFacilities()
    for action in ["alarm.set", "timer.start", "appAlarm.create", "appTimer.start"] {
      XCTAssertFalse(KeeDeviceSystem.actions.contains(action))
      XCTAssertFalse(KeeDeviceSchedule.actions.contains(action))
      XCTAssertThrowsError(try KeeDeviceSystem(action, ["label": "Tea", "seconds": 1]))
      XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: action, payload: [:], envelope: ["approved": true]))
      let result = bridge.call("start", #"{"action":"\#(action)","accountScope":"fixture","input":{}}"#)
      XCTAssertTrue(result.contains("error"), action)
    }
  }

  func testPublishedCopyLeaseAndIsolation() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    defer { try? FileManager.default.removeItem(at: root) }
    var now: Int64 = 1_900_000_000_000
    let store = try KeePublishedCopies(root: root.appendingPathComponent("group"),
      documents: root.appendingPathComponent("documents"), clock: { now })
    for directory in ["group", "documents"] {
      XCTAssertEqual(try root.appendingPathComponent(directory).resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
    }
    let ref = "019dfb8c-814a-7395-aa21-e356d2c6c871"
    let next = "019dfb8c-814a-7395-aa21-e356d2c6c872"
    let bytes = Data("published copy only".utf8)
    XCTAssertThrowsError(try store.publish(bytes, name: "a.txt", ref: ref, owner: "a"))
    try store.session("a", until: now + 3_600_000)
    XCTAssertThrowsError(try store.publish(bytes, name: "../escape", ref: ref, owner: "a"))
    XCTAssertThrowsError(try store.publish(bytes, name: "a.txt", ref: "../escape", owner: "a"))
    let copy = try store.publish(bytes, name: "a.txt", ref: ref, owner: "a")
    XCTAssertThrowsError(try store.publish(bytes, name: "A.txt", ref: next, owner: "a"))
    XCTAssertThrowsError(try store.items(owner: "b"))
    XCTAssertThrowsError(try store.remove(copy, owner: "b"))
    XCTAssertEqual(try store.items(owner: "a"), [copy])
    let folder = store.url(for: copy).deletingLastPathComponent()
    let elsewhere = root.appendingPathComponent("untouched", isDirectory: true)
    try FileManager.default.createDirectory(at: elsewhere, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(at: folder, withDestinationURL: elsewhere)
    XCTAssertThrowsError(try store.provide(copy))
    XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: elsewhere.path).isEmpty)
    try FileManager.default.removeItem(at: folder)
    try store.provide(copy)
    let read = root.appendingPathComponent("retained.txt")
    try FileManager.default.copyItem(at: store.url(for: copy), to: read)
    XCTAssertEqual(try Data(contentsOf: read), bytes)
    XCTAssertThrowsError(try store.deliver(copy) { _ in now += KeePublishedCopies.lifetime })
    XCTAssertFalse(FileManager.default.fileExists(atPath: store.url(for: copy).path))
    XCTAssertThrowsError(try store.provide(copy))
    XCTAssertTrue(try store.items(owner: "a").isEmpty)
    let second = try store.publish(bytes, name: "a.txt", ref: next, owner: "a")
    try store.provide(second)
    try store.session("b", until: now + 60_000)
    XCTAssertFalse(FileManager.default.fileExists(atPath: store.url(for: second).path))
    XCTAssertThrowsError(try store.provide(second))
    XCTAssertTrue(try store.items(owner: "b").isEmpty)
    let third = try store.publish(bytes, name: "b.txt", ref: ref, owner: "b")
    XCTAssertEqual(third.deadline, now + 60_000)
    try store.remove(third, owner: "b")
    XCTAssertThrowsError(try store.provide(third))
    try store.session(nil, until: 0)
    XCTAssertThrowsError(try store.items(owner: "b"))
    XCTAssertEqual(try Data(contentsOf: read), bytes)
  }

  func testFileProviderConditionalDiscovery() throws {
    let bridge = KeeDeviceFacilities()
    let described = bridge.call("describe", "{}")
    let embedded = Bundle.main.builtInPlugInsURL?.appendingPathComponent("KeeCoProvider.appex")
    let installed = embedded.map { FileManager.default.fileExists(atPath: $0.path) } ?? false
    for action in ["provider.publish", "provider.list", "provider.remove"] {
      XCTAssertEqual(described.contains(action), installed)
      XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: action, payload: [:], envelope: ["approved": true]))
    }
    XCTAssertTrue(bridge.call("start", #"{"action":"provider.publish","input":{"attachmentId":"fake"}}"#).contains("error"))
  }

  #if targetEnvironment(simulator)
  @MainActor func testEmbeddedFileProvider() throws { try exerciseProvider(.extensionRead) }

  @MainActor func testProviderUserVisibleURL() throws { try exerciseProvider(.withdraw) }

  @MainActor func testProviderSessionSwitch() throws { try exerciseProvider(.switchOwner) }

  @MainActor func testProviderSessionExpiry() throws { try exerciseProvider(.expire) }

  @MainActor func testProviderSessionRevocation() throws { try exerciseProvider(.signOut) }

  private enum ProviderCheck { case extensionRead, withdraw, switchOwner, expire, signOut }

  @MainActor private func exerciseProvider(_ check: ProviderCheck) throws {
    guard #available(iOS 16.0, *), let store = KeeDeviceProvider.store else {
      throw XCTSkip("This test requires the separate simulator build with KeeCoProvider.appex embedded.")
    }
    let bridge = KeeDeviceFacilities()
    let owner = "provider-fixture"
    let scope = try XCTUnwrap(KeeDeviceSchedule.scope(owner))
    let deadline = Int64(Date().timeIntervalSince1970 * 1000) + (check == .expire ? 8_000 : 3600_000)
    let ref = "019dfb8c-814a-7395-aa21-e356d2c6c873"
    let bytes = Data("isolated publication".utf8)
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let host = try XCTUnwrap(scene.windows.first { $0.isKeyWindow }?.rootViewController)
    func call(_ key: String, _ input: [String: Any]) throws -> Any {
      let raw = String(decoding: try JSONSerialization.data(withJSONObject: input), as: UTF8.self)
      let object = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(bridge.call(key, raw).utf8)) as? [String: Any])
      return try XCTUnwrap(object["value"], key)
    }
    func perform(_ action: String, _ input: [String: Any]) throws -> [String: Any] {
      var envelope: [String: Any] = ["action": action, "input": input, "accountScope": owner, "approved": true]
      if action == "provider.publish" { envelope["publicationRef"] = ref }
      let id = try XCTUnwrap(try call("start", envelope) as? Int)
      defer { _ = try? call("release", ["id": id]) }
      if action == "provider.publish" {
        _ = try call("append", ["id": id, "offset": 0, "data": bytes.base64EncodedString()])
        _ = try call("present", ["id": id, "name": "fixture.txt", "mediaType": "text/plain"])
      }
      XCTAssertTrue(spinMainLoop(until: {
        guard let dialog = host.presentedViewController as? KeeDeviceConfirm else { return false }
        return !dialog.isBeingPresented && dialog.viewIfLoaded?.window != nil
      }, timeout: 6), action)
      let dialog = try XCTUnwrap(host.presentedViewController as? KeeDeviceConfirm)
      if action != "provider.list" { XCTAssertTrue(dialog.message.contains("fixture.txt")) }
      dialog.accept.sendActions(for: .touchUpInside)
      var result: [String: Any] = [:]
      XCTAssertTrue(spinMainLoop(until: {
        result = (try? call("poll", ["id": id]) as? [String: Any]) ?? [:]
        return result["status"] as? String != "pending"
      }, timeout: 12), action)
      XCTAssertEqual(result["status"] as? String, "completed", "\(action) \(result)")
      return result
    }
    defer {
      _ = try? call("provider.session", [:])
      _ = bridge.call("close", "{}")
      var removed = false
      NSFileProviderManager.remove(KeeDeviceProvider.domain) { _ in DispatchQueue.main.async { removed = true } }
      _ = spinMainLoop(until: { removed }, timeout: 4)
    }
    _ = try call("provider.session", ["accountScope": owner, "expiresAt": deadline])
    let published = try perform("provider.publish", ["attachmentId": UUID().uuidString])
    XCTAssertEqual(published["ref"] as? String, ref)
    let items = try XCTUnwrap(try perform("provider.list", [:])["data"] as? [String: Any])
    XCTAssertEqual((items["files"] as? [[String: Any]])?.first?["ref"] as? String, ref)
    let copy = try XCTUnwrap(try store.items(owner: scope).first)
    if check != .extensionRead {
      try checkUserVisibleURL(ref: ref, bytes: bytes)
      switch check {
      case .withdraw: _ = try perform("provider.remove", ["ref": ref])
      case .switchOwner:
        _ = try call("provider.session", ["accountScope": "another-owner", "expiresAt": deadline])
        XCTAssertThrowsError(try store.items(owner: scope))
        XCTAssertTrue(try store.items(owner: XCTUnwrap(KeeDeviceSchedule.scope("another-owner"))).isEmpty)
      case .signOut:
        _ = try call("provider.session", [:])
        XCTAssertThrowsError(try store.items(owner: scope))
      case .expire:
        XCTAssertTrue(spinMainLoop(until: { Int64(Date().timeIntervalSince1970 * 1000) >= deadline }, timeout: 9))
      case .extensionRead: break
      }
      XCTAssertThrowsError(try store.provide(copy))
      XCTAssertFalse(FileManager.default.fileExists(atPath: store.url(for: copy).path))
      try checkUserVisibleRevocation(ref)
      return
    }
    let provider = KeeCoProvider()
    let itemID = NSFileProviderItemIdentifier(ref)
    let item = try provider.item(for: itemID)
    XCTAssertEqual(item.filename, "fixture.txt")
    XCTAssertEqual(item.capabilities, .allowsReading)
    XCTAssertEqual(item.fileSystemFlags, [.userReadable])
    XCTAssertEqual(try provider.item(for: .rootContainer).capabilities, .allowsContentEnumerating)
    let url = try XCTUnwrap(provider.urlForItem(withPersistentIdentifier: itemID))
    XCTAssertEqual(provider.persistentIdentifierForItem(at: url), itemID)
    let unrelated = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try bytes.write(to: unrelated)
    defer { try? FileManager.default.removeItem(at: unrelated) }
    XCTAssertNil(provider.persistentIdentifierForItem(at: unrelated))
    provider.startProvidingItem(at: unrelated) { XCTAssertNotNil($0) }
    provider.stopProvidingItem(at: unrelated)
    XCTAssertEqual(try Data(contentsOf: unrelated), bytes)
    var denied = 0
    let reject: KeeCoProvider.Mutation = { changed, error in
      XCTAssertNil(changed)
      XCTAssertEqual((error as? CocoaError)?.code, .fileWriteNoPermission)
      denied += 1
    }
    provider.renameItem(withIdentifier: itemID, toName: "edited.txt", completionHandler: reject)
    provider.reparentItem(withIdentifier: itemID, toParentItemWithIdentifier: .rootContainer,
      newName: nil, completionHandler: reject)
    provider.trashItem(withIdentifier: itemID, completionHandler: reject)
    provider.untrashItem(withIdentifier: itemID, toParentItemIdentifier: nil, completionHandler: reject)
    provider.createDirectory(withName: "test", inParentItemIdentifier: .rootContainer, completionHandler: reject)
    provider.importDocument(at: unrelated, toParentItemIdentifier: .rootContainer, completionHandler: reject)
    provider.setLastUsedDate(Date(), forItemIdentifier: itemID, completionHandler: reject)
    provider.setTagData(Data(), forItemIdentifier: itemID, completionHandler: reject)
    provider.setFavoriteRank(1, forItemIdentifier: itemID, completionHandler: reject)
    provider.deleteItem(withIdentifier: itemID) { error in reject(nil, error) }
    XCTAssertEqual(denied, 10)
    provider.startProvidingItem(at: url) { XCTAssertNil($0) }
    XCTAssertFalse(FileManager.default.isWritableFile(atPath: url.path))
    XCTAssertEqual(try Data(contentsOf: url), bytes)
    provider.stopProvidingItem(at: url)
    XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
    provider.startProvidingItem(at: url) { XCTAssertNil($0) }
    XCTAssertEqual(try Data(contentsOf: url), bytes)
    _ = try perform("provider.remove", ["ref": ref])
    XCTAssertThrowsError(try store.provide(copy))
    XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
    XCTAssertNil(provider.urlForItem(withPersistentIdentifier: itemID))
    provider.startProvidingItem(at: url) { XCTAssertNotNil($0) }
  }

  @available(iOS 16.0, *)
  private func checkUserVisibleURL(ref: String, bytes: Data) throws {
    let manager = try XCTUnwrap(NSFileProviderManager(for: KeeDeviceProvider.domain))
    var observed: Result<Data, Error>?
    manager.getUserVisibleURL(for: NSFileProviderItemIdentifier(ref)) { url, error in
      let result: Result<Data, Error> = Result {
        if let error { throw error }
        guard let url else { throw CocoaError(.fileNoSuchFile) }
        let allowed = url.startAccessingSecurityScopedResource()
        defer { if allowed { url.stopAccessingSecurityScopedResource() } }
        var issue: NSError?
        var received: Data?
        NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &issue) { file in
          XCTAssertFalse(FileManager.default.isWritableFile(atPath: file.path))
          received = try? Data(contentsOf: file)
        }
        if let issue { throw issue }
        guard let received else { throw CocoaError(.fileReadUnknown) }
        return received
      }
      DispatchQueue.main.async { observed = result }
    }
    XCTAssertTrue(spinMainLoop(until: { observed != nil }, timeout: 15))
    XCTAssertEqual(try XCTUnwrap(observed).get(), bytes)
  }

  @available(iOS 16.0, *)
  private func checkUserVisibleRevocation(_ ref: String) throws {
    let manager = try XCTUnwrap(NSFileProviderManager(for: KeeDeviceProvider.domain))
    var pending = false, detached = false
    XCTAssertTrue(spinMainLoop(until: {
      if !pending && !detached {
        pending = true
        manager.getUserVisibleURL(for: NSFileProviderItemIdentifier(ref)) { url, error in
          DispatchQueue.main.async {
            pending = false
            detached = url == nil && error != nil
          }
        }
      }
      return detached
    }, timeout: 12), "A withdrawn file must disappear from Files")
  }
  #endif

  func testPublicSystemEntriesAndPermissionStates() throws {
    XCTAssertEqual(Set(KeeSystemEntry.allCases.map(\.rawValue)), ["camera", "calendar", "share", "permissions"])
    let stimulus = NSUserActivity(activityType: CSSearchableItemActionType)
    for entry in KeeSystemEntry.allCases {
      let item = entry.searchItem
      XCTAssertEqual(item.domainIdentifier, KeeSystemEntry.domain)
      XCTAssertEqual(item.uniqueIdentifier, KeeSystemEntry.domain + "." + entry.rawValue)
      XCTAssertNil(item.attributeSet.contentURL)
      XCTAssertNil(item.attributeSet.textContent)
      stimulus.userInfo = [CSSearchableItemActivityIdentifier: item.uniqueIdentifier]
      XCTAssertEqual(KeeSystemEntry.from(stimulus, enabled: true), entry)
      XCTAssertNil(KeeSystemEntry.from(stimulus, enabled: false))
    }
    stimulus.userInfo = [CSSearchableItemActivityIdentifier: KeeSystemEntry.domain + ".camera?capture=true"]
    XCTAssertNil(KeeSystemEntry.from(stimulus, enabled: true))
    let fake = NSUserActivity(activityType: "not.keeco")
    fake.userInfo = [CSSearchableItemActivityIdentifier: KeeSystemEntry.camera.searchItem.uniqueIdentifier]
    XCTAssertNil(KeeSystemEntry.from(fake, enabled: true))
    for permission in ["camera", "microphone", "speech", "app-alarms", "focus"] {
      XCTAssertTrue(KeeDeviceAccess.permissions.contains(permission))
      XCTAssertTrue(["granted", "denied", "not-determined", "unavailable"].contains(
        KeeDeviceAccess.state(permission, location: nil)), permission)
    }
  }

  @MainActor func testSpotlightScopeRequiresApprovalToExpandAndRejectsStaleTaps() async throws {
    let suite = "keeco.search.tests." + UUID().uuidString
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    var changes: [Bool] = []
    var failure = false
    let search = KeeSystemSearch(defaults: defaults) { enabled in
      changes.append(enabled)
      if failure { throw CocoaError(.fileWriteUnknown) }
    }
    func resolve(_ key: String) -> KeeSystemNavigation.Destination? {
      let event = NSUserActivity(activityType: CSSearchableItemActionType)
      event.userInfo = [CSSearchableItemActivityIdentifier: KeeSystemEntry.domain + "." + key]
      return search.destination(event)
    }
    XCTAssertEqual(search.status, ["enabled": false])
    XCTAssertNil(resolve("camera"))
    defaults.set(true, forKey: KeeSystemEntry.preference)
    XCTAssertEqual(search.status, ["enabled": true, "legacy": true])
    XCTAssertEqual(resolve("camera"), .publicEntry(.camera))
    XCTAssertNil(resolve("draftPhotos"))
    XCTAssertEqual(changes, [])
    let initial = search.revision
    try await search.apply(true, reviewedAt: initial)
    XCTAssertEqual(search.status, ["enabled": true])
    let keys = ["camera", "calendar", "share", "permissions", "draftPhoto", "draftPhotos", "draftFile"]
    let entries = KeeSystemSearch.items
    XCTAssertEqual(entries.count, keys.count)
    XCTAssertEqual(Set(entries.map(\.uniqueIdentifier)), Set(keys.map { KeeSystemEntry.domain + "." + $0 }))
    for entry in entries {
      XCTAssertNil(entry.attributeSet.contentURL)
      XCTAssertNil(entry.attributeSet.textContent)
      XCTAssertEqual(entry.domainIdentifier, KeeSystemEntry.domain)
    }
    for key in keys { XCTAssertEqual(resolve(key)?.key, key) }
    for bad in ["dialer", "app", "draftPhoto?upload=1", "draftFile#file", "https://example.org"] {
      XCTAssertNil(resolve(bad))
    }
    do { try await search.apply(false, reviewedAt: initial); XCTFail("Stale approval was replayed") }
    catch KeeSystemSearch.Failure.busy {}
    failure = true
    do { try await search.apply(false, reviewedAt: search.revision); XCTFail("Could not confirm removal") }
    catch KeeSystemSearch.Failure.failed {}
    XCTAssertEqual(search.status, ["enabled": true])
    XCTAssertNil(resolve("camera"))
    XCTAssertNil(resolve("draftFile"))
    failure = false
    try await search.apply(false, reviewedAt: search.revision)
    XCTAssertEqual(search.status, ["enabled": false])
    XCTAssertNil(resolve("draftFile"))
    XCTAssertEqual(changes, [true, false, false])
  }

  @MainActor func testSpotlightRequiresAPersonalEnvelopeAndVisibleApproval() throws {
    let service = KeeDeviceFacilities()
    defer { _ = service.call("close", "{}") }
    let previous = KeeSystemSearch.shared.status
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let original = scene.windows.first { $0.isKeyWindow }
    let window = UIWindow(windowScene: scene)
    let root = UIViewController()
    window.rootViewController = root
    window.makeKeyAndVisible()
    defer { window.isHidden = true; original?.makeKeyAndVisible() }
    func call(_ op: String, _ args: [String: Any]) throws -> Any? {
      let reply = service.call(op, String(decoding: try JSONSerialization.data(withJSONObject: args), as: UTF8.self))
      return (try JSONSerialization.jsonObject(with: Data(reply.utf8)) as? [String: Any])?["value"]
    }
    func begin(_ action: String, _ input: [String: Any], _ extra: [String: Any] = [:]) throws -> Int? {
      let request: [String: Any] = ["action": action, "input": input, "personal": true, "accountScope": "fixture-owner"]
      return try call("start", request.merging(extra) { $1 }) as? Int
    }
    func finish(_ id: Int) throws -> [String: Any] {
      var response: [String: Any]?
      XCTAssertTrue(spinMainLoop(until: {
        response = try? call("poll", ["id": id]) as? [String: Any]
        return response?["status"] as? String != "pending"
      }, timeout: 8))
      _ = try call("release", ["id": id])
      return try XCTUnwrap(response)
    }
    XCTAssertTrue(spinMainLoop(until: { scene.activationState == .foregroundActive }, timeout: 5))
    for action in KeeDeviceSearch.actions {
      for invalid in [["personal": 1], ["personal": false], ["accountScope": ""], ["approved": true]] as [[String: Any]] {
        XCTAssertNil(try begin(action, [:], invalid))
      }
    }
    XCTAssertNil(try begin("systemSearch.status", ["enabled": true]))
    let status = try finish(XCTUnwrap(begin("systemSearch.status", [:])))
    XCTAssertEqual(status["data"] as? [String: Bool], previous)
    for invalid in [["enabled": 1], ["enabled": "true"], ["enabled": true, "url": "file:///"]] as [[String: Any]] {
      let denied = try finish(XCTUnwrap(begin("systemSearch.set", invalid)))
      XCTAssertEqual(denied["code"] as? String, "invalid_request")
    }
    let pending = try XCTUnwrap(begin("systemSearch.set", ["enabled": true]))
    XCTAssertTrue(spinMainLoop(until: { root.presentedViewController?.isBeingPresented == false }, timeout: 5))
    let review = try XCTUnwrap(root.presentedViewController as? KeeDeviceConfirm)
    for text in ["7 个", "设备权限", "选照片或视频", "不索引私人内容"] { XCTAssertTrue(review.message.contains(text)) }
    review.cancel.sendActions(for: .touchUpInside)
    XCTAssertEqual(try finish(pending)["status"] as? String, "cancelled")
    XCTAssertEqual(KeeSystemSearch.shared.status, previous)
  }

  @available(iOS 16.0, *)
  @MainActor func testAuthenticatedDraftIntentsReachOnlyFixedRouterEvents() throws {
    let (container, root) = try makeContainer(label: "draft-entry")
    let owned = adoptRuntime(container: container, root: root, keychain: makeAcceptanceKeychain(root: root))
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    let navigation = KeeSystemNavigation.shared
    defer { navigation.clear() }
    XCTAssertEqual(KeeDraftPhotoIntent.authenticationPolicy, .requiresLocalDeviceAuthentication)
    XCTAssertEqual(KeeDraftPhotosIntent.authenticationPolicy, .requiresLocalDeviceAuthentication)
    XCTAssertEqual(KeeDraftFileIntent.authenticationPolicy, .requiresLocalDeviceAuthentication)
    XCTAssertNotNil(evaluateJSONObject(web, """
      window.draftEvents = [];
      window.addEventListener('keeco:system-entry', event => {
        if (event.cancelable && typeof event.detail === 'string') {
          event.preventDefault(); event.stopImmediatePropagation();
          window.draftEvents.push(event.detail);
        }
      }, {capture:true});
      '{}'
      """))
    func run<I: AppIntent>(_ intent: I) {
      var completed = false
      Task { @MainActor in
        do { _ = try await intent.perform() }
        catch { XCTFail("Unable to open the authenticated intent") }
        completed = true
      }
      XCTAssertTrue(spinMainLoop(until: { completed }, timeout: 5))
    }
    var events: [String] = []
    func expect(_ entry: String) {
      events.append(entry)
      XCTAssertTrue(spinMainLoop(until: {
        self.evaluateJSONObject(web, "JSON.stringify({keys:window.draftEvents})")?["keys"] as? [String] == events
      }, timeout: 5))
    }
    run(KeeDraftPhotoIntent())
    expect("draftPhoto")
    run(KeeDraftPhotosIntent())
    expect("draftPhotos")
    run(KeeDraftFileIntent())
    expect("draftFile")
    run(OpenKeeCoIntent())
    XCTAssertEqual(evaluateJSONObject(web, "JSON.stringify({keys:window.draftEvents})")?["keys"] as? [String], events)
  }

  @MainActor func testPublicSystemEntryRoutes() throws {
    let (container, root) = try makeContainer(label: "public-entry")
    let owned = adoptRuntime(container: container, root: root, keychain: makeAcceptanceKeychain(root: root))
    try startAndWait(owned)
    let navigation = KeeSystemNavigation.shared
    defer { navigation.clear() }
    // A cold launch can receive several requests before the root router is listening.
    navigation.open(.calendar)
    navigation.open(.camera)
    let box = try makeLoadedController(runtime: owned, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    func arrived(_ expression: String) -> Bool {
      spinMainLoop(until: {
        self.evaluateJSONObject(web, "JSON.stringify({reached: (\(expression))})")?["reached"] as? Bool == true
      }, timeout: 15)
    }
    XCTAssertTrue(arrived("new URLSearchParams(location.search).get('plugin') === '@keeco/plugins/ios-camera'"))
    navigation.open(.share)
    XCTAssertTrue(arrived("new URLSearchParams(location.search).get('plugin') === '@keeco/plugins/ios-share'"))
    navigation.open(.calendar)
    XCTAssertTrue(arrived("new URLSearchParams(location.search).get('plugin') === '@keeco/plugins/ios-calendar'"))
    navigation.open(.permissions)
    XCTAssertTrue(arrived("location.pathname === '/settings/device-data'"))
    #if KEECO_NATIVE_TEST_HOST && targetEnvironment(simulator)
    // Exercise only the fixed destination. The synthetic launcher is independent
    // of the ordinary package's discovery and cannot supply a phone number.
    let original = UIApplication.shared.shortcutItems
    let launcher = KeeSystemNavigation()
    defer {
      launcher.refreshDialer(enabled: false)
      launcher.clear()
      UIApplication.shared.shortcutItems = original
    }
    launcher.bridge = box.controller
    let key = try XCTUnwrap(KeeDeviceSchedule.scope("synthetic-cold-entry"))
    let until = Int64(Date().timeIntervalSince1970 * 1000) + 90_000
    let item = UIApplicationShortcutItem(type: KeeSystemNavigation.dialerShortcut, localizedTitle: "蜂窝拨号",
      localizedSubtitle: nil, icon: nil, userInfo: ["lease": key as NSString])
    XCTAssertFalse(navigation.accept(item, cold: true))
    launcher.refreshDialer(enabled: true)
    XCTAssertFalse(launcher.accept(item, cold: true))
    launcher.bindDialer(key: key, until: until) { true }
    XCTAssertTrue(arrived("new URLSearchParams(location.search).get('plugin') === '@keeco/plugins/ios-dialer'"))
    launcher.bindDialer(key: nil)
    XCTAssertFalse(launcher.accept(item))
    #endif
    XCTAssertNil(box.ownedWindow?.rootViewController?.presentedViewController)
  }

  func testSystemComponentInputsAndScope() throws {
    let account = try XCTUnwrap(KeeDeviceSchedule.scope("fixture-a"))
    let other = try XCTUnwrap(KeeDeviceSchedule.scope("fixture-b"))
    XCTAssertNotEqual(account, other)
    XCTAssertNil(KeeDeviceSchedule.scope(""))
    XCTAssertNil(KeeDeviceSchedule.scope(nil))
    let facilities = KeeDeviceFacilities()
    for action in KeeDeviceSchedule.scoped {
      let result = facilities.call("start", #"{"action":"\#(action)","input":{"accountScope":"fixture-a"}}"#)
      XCTAssertTrue(result.contains("error"), action)
    }
    let id = UUID().uuidString.lowercased()
    let content = UNMutableNotificationContent()
    content.title = "Fixture title"
    content.body = "Private body"
    let trigger = UNTimeIntervalNotificationTrigger(timeInterval: 60, repeats: false)
    func pending(_ name: String, _ owner: String) -> KeeDeviceSchedule.Pending? {
      let notification = UNNotificationRequest(identifier: name, content: content, trigger: trigger)
      return KeeDeviceSchedule.Pending(notification, scope: owner)
    }
    XCTAssertNil(pending("keeco.device." + id, account))
    content.userInfo = ["keeco.scope": account, "keeco.at": "2029-01-02T03:04:05Z"]
    XCTAssertNil(pending("keeco.todo." + id, account))
    XCTAssertNil(pending("keeco.device." + id, other))
    XCTAssertNil(pending("keeco.device.not-a-uuid", account))
    let row = try XCTUnwrap(pending("keeco.device." + id, account))
    XCTAssertEqual(row.payload, ["ref": id, "title": "Fixture title", "at": "2029-01-02T03:04:05Z"])
    XCTAssertNil(KeeDeviceSchedule.reference(["ref": "keeco.device." + id]))
    XCTAssertNil(KeeDeviceSchedule.reference(["ref": id, "accountScope": "fixture-b"]))

    typealias Alarm = KeeDeviceSchedule.AlarmCommand
    XCTAssertNil(Alarm("appAlarm.create", ["label": "Wake", "at": "2030-03-17T17:46:40Z"]))
    XCTAssertNil(Alarm("appTimer.start", ["label": "Tea", "seconds": 60]))
    XCTAssertNotNil(Alarm("appAlarms.read", [:]))
    XCTAssertNotNil(Alarm("appAlarm.cancel", ["ref": id]))
    XCTAssertNil(Alarm("alarm.cancel", ["ref": id]))

    let name = "Tea + milk &name=other"
    let input = "p+q&x-success=https://example.invalid"
    let url = try XCTUnwrap(KeeDeviceHandoff.shortcutURL(["name": name, "text": input]))
    XCTAssertEqual(url.scheme, "shortcuts")
    XCTAssertEqual(url.host, "run-shortcut")
    let query = try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
    XCTAssertEqual(query.map(\.name), ["name", "input", "text"])
    XCTAssertEqual(query.compactMap(\.value), [name, "text", input])
    XCTAssertNil(KeeDeviceHandoff.shortcutURL(["name": name, "x-success": "another://app"]))
    XCTAssertNil(KeeDeviceHandoff.shortcutURL(["name": "", "text": input]))
    XCTAssertNil(KeeDeviceHandoff.shortcutURL(["name": name, "text": String(repeating: "a", count: 4001)]))
  }

  func testIncompleteScreenCaptureCannotBecomeAnAttachment() async throws {
    let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".mp4")
    defer { try? FileManager.default.removeItem(at: file) }
    try Data([0, 0, 0, 8, 102, 116, 121, 112]).write(to: file)
    XCTAssertFalse(try KeeDeviceCapture.bytes(file).isEmpty)
    let recording = try? await KeeDeviceCapture.recorded(file, track: .video, seconds: 1)
    XCTAssertNil(recording)
  }

  func testSpeechPauseRequiresSustainedVoiceAndUninterruptedQuiet() {
    var pause = KeeDeviceCapture.SpeechPause()
    func sample(_ tick: Int, _ power: Float) -> Bool {
      pause.detected(at: Double(tick) / 5, power: power)
    }
    for tick in 0...24 { XCTAssertFalse(sample(tick, tick == 3 ? -5 : -92)) }
    for tick in 25...28 { XCTAssertFalse(sample(tick, -25)) }
    for tick in 29...40 { XCTAssertFalse(sample(tick, -73)) }
    XCTAssertFalse(sample(41, -35))
    for tick in 42...54 { XCTAssertFalse(sample(tick, -73)) }
    XCTAssertTrue(sample(55, -73))
    for tick in 60...64 { XCTAssertFalse(sample(tick, -35)) }
    XCTAssertFalse(sample(65, -78))
    XCTAssertFalse(sample(86, -78))
    XCTAssertFalse(sample(87, .nan))
    for tick in 88...110 { XCTAssertFalse(sample(tick, -78)) }
  }

  func testAudioCaptureNeedsPlayableTrackWithinApprovedDuration() async throws {
    let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".m4a")
    defer { try? FileManager.default.removeItem(at: file) }
    do {
      let settings: [String: Any] = [
        AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 44100, AVNumberOfChannelsKey: 1,
        AVEncoderBitRateKey: 96000
      ]
      let writer = try AVAudioFile(forWriting: file, settings: settings)
      let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: writer.processingFormat, frameCapacity: 44100))
      buffer.frameLength = 44100
      let samples = try XCTUnwrap(buffer.floatChannelData?.pointee)
      for frame in 0..<44100 { samples[frame] = 0.1 * sin(Float(frame) * 0.1) }
      try writer.write(from: buffer)
      try writer.write(from: buffer)
    }
    let accepted = try await KeeDeviceCapture.recorded(file, track: .audio, seconds: 2)
    XCTAssertEqual(accepted, try Data(contentsOf: file))
    let overrun = try? await KeeDeviceCapture.recorded(file, track: .audio, seconds: 1)
    XCTAssertNil(overrun)
    let wrongType = try? await KeeDeviceCapture.recorded(file, track: .video, seconds: 2)
    XCTAssertNil(wrongType)
    try Data("not audio".utf8).write(to: file)
    let invalid = try? await KeeDeviceCapture.recorded(file, track: .audio, seconds: 2)
    XCTAssertNil(invalid)
  }

  func testCaptureBoundsAndMediaFileSize() throws {
    typealias Capture = KeeDeviceCapture.Command
    for action in ["audio.record", "screen.record"] {
      for seconds in [1, 60] { XCTAssertNotNil(Capture(action, ["seconds": seconds])) }
      for seconds: Any in [true, 0, 61, 0.2, "4"] { XCTAssertNil(Capture(action, ["seconds": seconds])) }
      XCTAssertNil(Capture(action, ["seconds": 1, "microphone": true]))
    }
    XCTAssertNotNil(Capture("camera.capture", [:]))
    XCTAssertNotNil(Capture("camera.capture", ["kind": "video"]))
    XCTAssertNil(Capture("camera.capture", ["kind": "library"]))
    XCTAssertNil(Capture("speech.recognize", ["onDevice": false]))
    XCTAssertNotNil(Capture("speech.recognize", ["language": "zh-Hans-CN"]))
    XCTAssertNil(Capture("speech.speak", ["language": "zh_CN", "text": "测试"]))
    XCTAssertNil(Capture("speech.speak", ["text": String(repeating: "😀", count: 2001)]))
    let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: file) }
    try Data().write(to: file)
    XCTAssertThrowsError(try KeeDeviceCapture.bytes(file))
    let bytes = Data("test".utf8)
    try bytes.write(to: file)
    XCTAssertEqual(try KeeDeviceCapture.bytes(file), bytes)
    let handle = try FileHandle(forWritingTo: file)
    try handle.truncate(atOffset: 16 * 1024 * 1024 + 1)
    try handle.close()
    XCTAssertThrowsError(try KeeDeviceCapture.bytes(file))
  }

  @MainActor func testSystemComponentNativeConfirmations() throws {
    let (container, root) = try makeContainer(label: "system-components")
    let owned = adoptRuntime(container: container, root: root, keychain: makeAcceptanceKeychain(root: root))
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    let window = try XCTUnwrap(box.ownedWindow)
    _ = observeAuthenticatedWorkspace(web)
    func call(_ operation: String, _ payload: [String: Any] = [:]) throws -> [String: Any] {
      let reply = try bridgeRequest(web, envelope: envelope(operation: operation, payload: payload, minor: 15))
      guard case .result(let value) = reply, let result = value["result"] as? [String: Any] else {
        XCTFail("\(operation) returned \(reply)")
        throw PreparationError.observationTimedOut
      }
      return result
    }
    let actions = try XCTUnwrap(try call("device.describe")["actions"] as? [String])
    let options: [(String, [String: Any], String)] = [
      ("appAlarms.read", [:], "当前账号"),
      ("notifications.read", [:], "当前账号"),
      ("focus.read", [:], "专注"),
      ("shortcut.run", ["name": "Never execute", "text": "Review only"], "Review only"),
      ("speech.speak", ["text": "Never speak"], "Never speak"),
      ("speech.recognize", ["language": "zh-CN"], "zh-CN"),
      ("camera.capture", [:], "一张照片"),
      ("camera.capture", ["kind": "video"], "视频"),
      ("audio.record", ["seconds": 4], "4 秒"),
      ("screen.record", ["seconds": 7], "7 秒")
    ]
    for (action, input, text) in options {
      if action == "focus.read", KeeDeviceBuild.production == nil { XCTAssertFalse(actions.contains(action)); continue }
      if !KeeDeviceCapture.availableActions().contains(action), KeeDeviceCapture.actions.contains(action) { continue }
      if #unavailable(iOS 26.0), action.hasPrefix("app") { continue }
      XCTAssertTrue(actions.contains(action), action)
      XCTAssertEqual(KeeDeviceFacilities.hasApproval(for: action, payload: input, envelope: ["approved": true]),
        action != "shortcut.run" && action != "appAlarms.read", action)
      let id = try XCTUnwrap(try call("device.start", ["action": action, "input": input])["id"] as? String, action)
      XCTAssertTrue(spinMainLoop(until: {
        guard let dialog = window.rootViewController?.presentedViewController as? KeeDeviceConfirm else { return false }
        return !dialog.isBeingPresented && dialog.viewIfLoaded?.window != nil
      }, timeout: 6), action)
      let dialog = try XCTUnwrap(window.rootViewController?.presentedViewController as? KeeDeviceConfirm, action)
      XCTAssertTrue(dialog.message.contains(text), action)
      XCTAssertEqual(dialog.modalPresentationStyle, .pageSheet)
      XCTAssertEqual(dialog.sheetPresentationController?.prefersGrabberVisible, true)
      XCTAssertGreaterThanOrEqual(dialog.cancel.bounds.height, 48)
      XCTAssertLessThan(dialog.cancel.frame.maxX, dialog.accept.frame.minX)
      XCTAssertFalse(dialog.view.hasAmbiguousLayout)
      dialog.cancel.sendActions(for: .touchUpInside)
      XCTAssertTrue(spinMainLoop(until: {
        (try? call("device.poll", ["id": id]))?["status"] as? String == "cancelled"
      }, timeout: 5), action)
      _ = try call("device.cancel", ["id": id])
    }
    for action in ["notification.cancel", "appAlarm.cancel"] where actions.contains(action) {
      let id = try XCTUnwrap(try call("device.start", ["action": action, "input": ["ref": UUID().uuidString]])["id"] as? String)
      XCTAssertTrue(spinMainLoop(until: {
        (try? call("device.poll", ["id": id]))?["status"] as? String == "failed"
      }, timeout: 5), action)
      XCTAssertNil(window.rootViewController?.presentedViewController)
      _ = try call("device.cancel", ["id": id])
    }
    // The isolated host has never scheduled a notification. Listing it must not ask iOS for
    // delivery rights, create a request, or include the personal app's notifications.
    let id = try XCTUnwrap(try call("device.start", ["action": "notifications.read", "input": [:]])["id"] as? String)
    XCTAssertTrue(spinMainLoop(until: {
      guard let dialog = window.rootViewController?.presentedViewController as? KeeDeviceConfirm else { return false }
      return !dialog.isBeingPresented && dialog.viewIfLoaded?.window != nil
    }, timeout: 6))
    let dialog = try XCTUnwrap(window.rootViewController?.presentedViewController as? KeeDeviceConfirm)
    dialog.accept.sendActions(for: .touchUpInside)
    var settled: [String: Any] = [:]
    XCTAssertTrue(spinMainLoop(until: {
      settled = (try? call("device.poll", ["id": id])) ?? [:]
      return settled["status"] as? String == "completed"
    }, timeout: 5))
    let data = try XCTUnwrap(settled["data"] as? [String: Any])
    XCTAssertEqual(data["truncated"] as? Bool, false)
    XCTAssertEqual((data["notifications"] as? [[String: Any]])?.count, 0)
    _ = try call("device.cancel", ["id": id])
  }

  func testNotificationAccessDistinguishesMissingSettingsFromDenial() {
    XCTAssertEqual(KeeDeviceAccess.notificationState(nil), "unavailable")
    XCTAssertEqual(KeeDeviceAccess.notificationState(.denied), "denied")
    XCTAssertEqual(KeeDeviceAccess.notificationState(.notDetermined), "not-determined")
    XCTAssertEqual(KeeDeviceAccess.notificationState(.authorized), "granted")
    XCTAssertEqual(KeeDeviceAccess.notificationState(.provisional), "limited")
    XCTAssertEqual(KeeDeviceAccess.notificationState(.ephemeral), "limited")
  }

  func testSystemRecordPermissionsWithoutPrompting() throws {
    try XCTSkipUnless(Bundle.main.bundleIdentifier == "ac.cn.tlaic.keeco.native-tests")
    let (container, root) = try makeContainer(label: "system-record-permissions")
    let host = adoptRuntime(container: container, root: root, keychain: makeAcceptanceKeychain(root: root))
    try startAndWait(host)
    let box = try makeLoadedController(runtime: host, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    _ = observeAuthenticatedWorkspace(web)
    func call(_ operation: String, _ payload: [String: Any] = [:]) throws -> [String: Any] {
      let reply = try bridgeRequest(web, envelope: envelope(operation: operation, payload: payload, minor: 15))
      guard case .result(let value) = reply else { throw PreparationError.observationTimedOut }
      return try XCTUnwrap(value["result"] as? [String: Any])
    }
    func systemPermissions() throws -> [String: String] {
      func eventAccess(_ kind: EKEntityType) -> String {
        let status = EKEventStore.authorizationStatus(for: kind)
        if status == .notDetermined { return "not-determined" }
        if status == .denied { return "denied" }
        if #available(iOS 17, *) {
          if status == .writeOnly { return "limited" }
          if status == .fullAccess { return "granted" }
        } else if status == .authorized { return "granted" }
        return "unavailable"
      }
      var contacts: [CNAuthorizationStatus: String] = [.authorized: "granted", .denied: "denied",
        .notDetermined: "not-determined", .restricted: "unavailable"]
      if #available(iOS 18, *) { contacts[.limited] = "limited" }
      let notices: [UNAuthorizationStatus: String] = [.authorized: "granted", .provisional: "limited",
        .ephemeral: "limited", .notDetermined: "not-determined", .denied: "denied"]
      var status: UNAuthorizationStatus?
      UNUserNotificationCenter.current().getNotificationSettings { settings in
        DispatchQueue.main.async { status = settings.authorizationStatus }
      }
      XCTAssertTrue(spinMainLoop(until: { status != nil }, timeout: 5))
      return ["calendar": eventAccess(.event), "reminders": eventAccess(.reminder),
        "contacts": try XCTUnwrap(contacts[CNContactStore.authorizationStatus(for: .contacts)]),
        "notifications": try XCTUnwrap(notices[try XCTUnwrap(status)])]
    }
    let before = try systemPermissions()
    let actions = try XCTUnwrap(try call("device.describe")["actions"] as? [String])
    for action in ["calendar.read", "event.create", "contacts.read", "contact.create",
                   "reminders.read", "reminder.create", "notification.schedule", "access.read"] {
      XCTAssertTrue(actions.contains(action), action)
    }
    let id = try XCTUnwrap(try call("device.start", ["action": "access.read", "input": [:]])["id"] as? String)
    defer { _ = try? call("device.cancel", ["id": id]) }
    var result: [String: Any] = [:]
    XCTAssertTrue(spinMainLoop(until: {
      result = (try? call("device.poll", ["id": id])) ?? [:]
      return result["status"] as? String != "pending"
    }, timeout: 10))
    XCTAssertEqual(result["status"] as? String, "completed")
    let rows = try XCTUnwrap((result["data"] as? [String: Any])?["access"] as? [[String: Any]])
    XCTAssertEqual(try systemPermissions(), before)
    for (key, previous) in before {
      let row = try XCTUnwrap(rows.first { $0["permission"] as? String == key }, key)
      XCTAssertEqual(row["state"] as? String, previous, key)
      if key == "calendar" && previous == "limited" {
        XCTAssertEqual(row["limitedTo"] as? String, "add")
      }
    }
    XCTAssertNil(box.ownedWindow?.rootViewController?.presentedViewController)
  }

  func testDeviceCapabilitiesAndSystemPickerCancellation() throws {
    let (container, root) = try makeContainer(label: "device-capabilities")
    let keychain = makeAcceptanceKeychain(root: root)
    let owned = adoptRuntime(container: container, root: root, keychain: keychain)
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    _ = observeAuthenticatedWorkspace(web)
    func call(_ operation: String, _ payload: [String: Any] = [:]) throws -> [String: Any] {
      let reply = try bridgeRequest(web, envelope: envelope(operation: operation, payload: payload, minor: 15))
      guard case .result(let value) = reply, let result = value["result"] as? [String: Any] else {
        XCTFail("\(operation) returned \(reply)")
        throw PreparationError.observationTimedOut
      }
      return result
    }
    let capabilities = try call("device.describe")
    XCTAssertTrue((capabilities["actions"] as? [String])?.contains("media.pick") == true)
    XCTAssertEqual((capabilities["actions"] as? [String])?.contains("sms.compose"), MFMessageComposeViewController.canSendText())
    XCTAssertFalse((capabilities["actions"] as? [String])?.contains("sms.read") == true)
    let offered = try XCTUnwrap(capabilities["actions"] as? [String])
    for unsupported in ["alarm.set", "timer.start", "appAlarm.create", "appTimer.start", "alarms.read"] {
      XCTAssertFalse(offered.contains(unsupported), unsupported)
    }
    XCTAssertFalse(offered.contains("alarm.cancel"))
    XCTAssertTrue(offered.contains("music.control"))
    XCTAssertTrue(offered.contains("music.status"))
    var actions = ["media.pick", "file.pick", "share.text", "contact.pick", "contact.create", "calendar.create", "event.create",
      "calendar.list", "calendar.read", "calendars.read", "contacts.read", "photos.read", "albums.read", "music.read",
      "location.read", "reminders.read", "reminder.create", "notification.schedule", "reminder.location", "maps.search", "maps.route", "maps.open",
      "folder.grant", "clipboard.write", "browser.open", "phone.dial", "settings.set"]
    if CMPedometer.isStepCountingAvailable() { actions.append("steps.read") }
    XCTAssertEqual(offered.contains("wifi.read"), KeeDeviceWiFi.hasInfoAccess)
    if KeeDeviceWiFi.hasInfoAccess { actions.append("wifi.read") }
    if KeeDeviceBuild.production != nil {
      actions.append("home.read")
      if #available(iOS 16.0, *) { actions.append("weather.read") }
    }
    XCTAssertEqual(offered.contains("mail.compose"), MFMailComposeViewController.canSendMail())
    #if targetEnvironment(simulator)
    XCTAssertFalse(offered.contains("bluetooth.pick"))
    #else
    if #available(iOS 18.0, *) { XCTAssertTrue(offered.contains("text.translate")) }
    XCTAssertTrue(offered.contains("bluetooth.pick"))
    #endif
    for action in ["document.scan", "text.translate", "bluetooth.pick", "readingList.add", "mail.compose", "sms.compose"] where offered.contains(action) {
      actions.append(action)
    }
    for (action, input) in [
      ("settings.read", ["keys": ["display.brightness", "display.screen-timeout"]] as [String: Any]),
      ("settings.set", ["key": "network.wifi", "value": true]),
      ("access.request", ["permission": "sms"])
    ] {
      XCTAssertThrowsError(try KeeDeviceLibrary(action, input))
      XCTAssertEqual(try call("device.start", ["action": action, "input": input])["code"] as? String, "device_unavailable")
      XCTAssertNil(box.ownedWindow?.rootViewController?.presentedViewController)
    }
    for action in ["status.read", "settings.read", "access.read"] {
      let params: [String: Any] = action == "settings.read" ? ["keys": ["display.brightness", "sound.volume.media"]] : [:]
      let id = try XCTUnwrap(try call("device.start", ["action": action, "input": params])["id"] as? String)
      var result: [String: Any] = [:]
      XCTAssertTrue(spinMainLoop(until: {
        result = (try? call("device.poll", ["id": id])) ?? [:]
        return result["status"] as? String != "pending"
      }, timeout: 10), action)
      XCTAssertEqual(result["status"] as? String, "completed", action)
      let data = try XCTUnwrap(result["data"] as? [String: Any], action)
      if action == "status.read" { XCTAssertNotNil(data["system"] as? String) }
      else if action == "settings.read" { XCTAssertEqual((data["settings"] as? [[String: Any]])?.count, 2) }
      else {
        let permissions = try XCTUnwrap(data["access"] as? [[String: Any]]).compactMap { $0["permission"] as? String }
        for expected in ["contacts", "photos", "location", "notifications", "music"] { XCTAssertTrue(permissions.contains(expected), expected) }
        for unsupported in ["sms", "calls", "usage", "system-notifications"] { XCTAssertFalse(permissions.contains(unsupported), unsupported) }
      }
      _ = try call("device.cancel", ["id": id])
    }
    for action in actions {
      XCTAssertTrue(offered.contains(action), action)
      var input: [String: Any] = [:]
      if action.hasPrefix("calendar.") || action == "event.create" { input = ["startAt": "2026-10-28T10:00:00Z", "endAt": "2026-10-28T11:00:00Z"] }
      if action == "calendar.create" || action == "event.create" { input["title"] = "Isolated calendar draft" }
      if action == "contact.create" { input["name"] = "Isolated contact draft" }
      if action == "sms.compose" { input = ["recipients": ["+12025550142"], "body": "Isolated message draft"] }
      if action == "document.scan" { input = ["format": "text"] }
      if action == "text.translate" { input = ["text": "Hello", "source": "en", "target": "zh-Hans"] }
      if action == "readingList.add" || action == "browser.open" { input = ["url": "https://example.com/"] }
      if action == "phone.dial" { input = ["number": "+12025550142"] }
      if action == "settings.set" { input = ["key": "display.brightness", "value": 50] }
      if action == "mail.compose" { input = ["to": "test@example.com", "subject": "Test", "body": "Unsaved draft"] }
      if action == "steps.read" {
        let now = Date(), iso = ISO8601DateFormatter()
        input = ["startAt": iso.string(from: now.addingTimeInterval(-3600)), "endAt": iso.string(from: now)]
      }
      if action == "share.text" || action == "clipboard.write" { input = ["text": "Isolated sharing draft"] }
      if action == "reminder.create" { input = ["title": "Isolated reminder draft"] }
      if action == "reminder.location" {
        input = ["title": "Sample", "proximity": "leave", "place": "Center", "latitude": 1.28, "longitude": 103.86]
      }
      if action == "maps.search" { input = ["query": "Museum"] }
      if ["maps.route", "maps.open"].contains(action) { input = ["latitude": 1.28, "longitude": 103.86, "mode": "walk"] }
      let soon = ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: floor(Date().timeIntervalSince1970 / 60) * 60 + 3600))
      if action == "notification.schedule" { input = ["at": soon, "title": "Isolated notification draft"] }
      let started = try call("device.start", ["action": action, "input": input])
      let id = try XCTUnwrap(started["id"] as? String, action)
      let window = try XCTUnwrap(box.ownedWindow)
      if action == "sms.compose", !MFMessageComposeViewController.canSendText() {
        var result: [String: Any] = [:]
        XCTAssertTrue(spinMainLoop(until: {
          result = (try? call("device.poll", ["id": id])) ?? [:]
          return result["status"] as? String == "failed"
        }, timeout: 10), action)
        XCTAssertEqual(result["code"] as? String, "sms_unavailable")
        XCTAssertNil(window.rootViewController?.presentedViewController)
        _ = try call("device.cancel", ["id": id])
        continue
      }
      XCTAssertTrue(spinMainLoop(until: { window.rootViewController?.presentedViewController != nil }, timeout: 10), action)
      XCTAssertEqual(try call("device.poll", ["id": id])["status"] as? String, "pending", action)
      if action == "clipboard.write" {
        let dialog = try XCTUnwrap(window.rootViewController?.presentedViewController as? KeeDeviceConfirm)
        XCTAssertTrue(spinMainLoop(until: { !dialog.isBeingPresented && dialog.viewIfLoaded?.window != nil }, timeout: 5))
        XCTAssertLessThan(dialog.cancel.frame.maxX, dialog.accept.frame.minX)
        XCTAssertGreaterThanOrEqual(dialog.cancel.bounds.height, 44)
        XCTAssertEqual(dialog.message, "Isolated sharing draft")
        XCTAssertEqual(dialog.accept.configuration?.title, "复制")
        dialog.cancel.sendActions(for: .touchUpInside)
        XCTAssertTrue(spinMainLoop(until: { (try? call("device.poll", ["id": id]))?["status"] as? String == "cancelled" }, timeout: 5))
      }
      XCTAssertEqual(try call("device.cancel", ["id": id])["status"] as? String, "cancelled", action)
      XCTAssertTrue(spinMainLoop(until: { window.rootViewController?.presentedViewController == nil }, timeout: 10), action)
      XCTAssertEqual(try call("device.poll", ["id": id])["ok"] as? Bool, false)
    }
    // No SMS sent, calendar saved, or private data read: actual system UI presentation/cancellation only.
  }

  #if targetEnvironment(simulator) && KEECO_NATIVE_TEST_HOST
  func testConfirmedReadsReturnBoundedPages() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["SIMULATOR_DEVICE_NAME"]?.hasPrefix("KeeCo-Native-") == true)
    let events = EKEventStore(), contacts = CNContactStore()
    var calendarGranted = EKEventStore.authorizationStatus(for: .event) == .authorized
    var remindersGranted = EKEventStore.authorizationStatus(for: .reminder) == .authorized
    if #available(iOS 17.0, *) {
      calendarGranted = EKEventStore.authorizationStatus(for: .event) == .fullAccess
      remindersGranted = EKEventStore.authorizationStatus(for: .reminder) == .fullAccess
    }
    guard calendarGranted, CNContactStore.authorizationStatus(for: .contacts) == .authorized,
      PHPhotoLibrary.authorizationStatus(for: .readWrite) == .authorized, PHAsset.fetchAssets(with: .image, options: nil).count > 1,
      remindersGranted, CLLocationManager().authorizationStatus == .authorizedWhenInUse else {
      throw XCTSkip("Grant calendar, contacts, photos, reminders and location to the test host with xcrun simctl privacy, and set a simulated location")
    }
    let (container, root) = try makeContainer(label: "device-reads")
    let owned = adoptRuntime(container: container, root: root, keychain: makeAcceptanceKeychain(root: root))
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    _ = observeAuthenticatedWorkspace(web)
    let window = try XCTUnwrap(box.ownedWindow)
    func call(_ operation: String, _ payload: [String: Any] = [:]) throws -> [String: Any] {
      let reply = try bridgeRequest(web, envelope: envelope(operation: operation, payload: payload, minor: 15))
      guard case .result(let value) = reply, let result = value["result"] as? [String: Any] else {
        XCTFail("\(operation) returned \(reply)")
        throw PreparationError.observationTimedOut
      }
      return result
    }
    // The person's part: the page is read only after the confirmation naming its scope is accepted.
    func read(_ action: String, _ input: [String: Any]) throws -> [String: Any] {
      let id = try XCTUnwrap(try call("device.start", ["action": action, "input": input])["id"] as? String)
      XCTAssertTrue(spinMainLoop(until: { window.rootViewController?.presentedViewController != nil }, timeout: 10))
      XCTAssertEqual(try call("device.poll", ["id": id])["status"] as? String, "pending")
      if let preview = window.rootViewController?.presentedViewController as? KeePhotoConfirm {
        XCTAssertTrue(spinMainLoop(until: { preview.previewReady }, timeout: 10))
        preview.settle(true)
      } else {
        let alert = try XCTUnwrap(window.rootViewController?.presentedViewController as? KeeDeviceConfirm)
        alert.accept.sendActions(for: .touchUpInside)
      }
      var result: [String: Any] = [:]
      XCTAssertTrue(spinMainLoop(until: { result = (try? call("device.poll", ["id": id])) ?? [:]; return result["status"] as? String != "pending" }, timeout: 10))
      _ = try call("device.cancel", ["id": id])
      return result
    }
    let probe = "KeeCoProbe" + UUID().uuidString.prefix(8)
    let start = Date(timeIntervalSince1970: 1_793_181_600)
    let seeded = try (0..<2).map { index -> EKEvent in
      let event = EKEvent(eventStore: events)
      event.calendar = try XCTUnwrap(events.defaultCalendarForNewEvents)
      event.title = "\(probe) \(index)"
      event.startDate = start.addingTimeInterval(Double(index) * 600); event.endDate = event.startDate.addingTimeInterval(300)
      try events.save(event, span: .thisEvent)
      return event
    }
    defer { for event in seeded { try? events.remove(event, span: .thisEvent) } }
    let contact = CNMutableContact()
    contact.givenName = probe
    contact.phoneNumbers = [CNLabeledValue(label: CNLabelPhoneNumberMobile, value: CNPhoneNumber(stringValue: "+86 138 0013 8000"))]
    let save = CNSaveRequest(); save.add(contact, toContainerWithIdentifier: nil)
    try contacts.execute(save)
    defer { let remove = CNSaveRequest(); remove.delete(contact); try? contacts.execute(remove) }

    let interval: [String: Any] = ["startAt": "2026-10-28T10:00:00Z", "endAt": "2026-10-28T11:00:00Z"]
    let first = try read("calendar.read", interval.merging(["limit": 1]) { $1 })
    XCTAssertEqual(first["status"] as? String, "completed")
    XCTAssertEqual((first["records"] as? [[String: Any]])?.map { $0["title"] as? String }, ["\(probe) 0"])
    XCTAssertEqual(first["cursor"] as? String, "1")
    let second = try read("calendar.read", interval.merging(["limit": 1, "cursor": "1"]) { $1 })
    XCTAssertEqual((second["records"] as? [[String: Any]])?.map { $0["title"] as? String }, ["\(probe) 1"])
    XCTAssertNil(second["cursor"])
    let found = try read("contacts.read", ["name": probe])
    let record = try XCTUnwrap((found["records"] as? [[String: Any]])?.first)
    XCTAssertEqual(record["name"] as? String, probe)
    XCTAssertEqual(((record["phoneNumbers"] as? [[String: Any]])?.first)?["value"] as? String, "+86 138 0013 8000")

    let photos = try read("photos.read", ["limit": 1])
    let photo = try XCTUnwrap((photos["records"] as? [[String: Any]])?.first)
    XCTAssertNil(photo["latitude"])
    XCTAssertNil(photo["longitude"])
    XCTAssertEqual(photos["cursor"] as? String, "1")
    let ref = try XCTUnwrap(photo["ref"] as? String)
    // The library's own identifier stays native.
    XCTAssertEqual(PHAsset.fetchAssets(withLocalIdentifiers: [ref], options: nil).count, 0)
    XCTAssertGreaterThan(try XCTUnwrap(photo["width"] as? Int), 0)
    let fetched = try read("photo.fetch", ["ref": ref])
    XCTAssertEqual(fetched["status"] as? String, "completed")
    XCTAssertNotNil(fetched["attachmentId"] as? String)
    // Device state needs no permission, so it is read without a prompt.
    let statusJob = try XCTUnwrap(try call("device.start", ["action": "status.read", "input": [:]])["id"] as? String)
    var status: [String: Any] = [:]
    XCTAssertTrue(spinMainLoop(until: { status = (try? call("device.poll", ["id": statusJob])) ?? [:]; return status["status"] as? String == "completed" }, timeout: 10))
    XCTAssertNil(window.rootViewController?.presentedViewController)
    XCTAssertEqual((status["data"] as? [String: Any])?["timeZone"] as? String, TimeZone.current.identifier)

    let located = try read("location.read", [:])
    XCTAssertEqual(located["status"] as? String, "completed")
    let position = try XCTUnwrap(located["data"] as? [String: Any])
    XCTAssertEqual(try XCTUnwrap(position["latitude"] as? Double), 31.2304, accuracy: 0.01)
    XCTAssertEqual(try XCTUnwrap(position["longitude"] as? Double), 121.4737, accuracy: 0.01)

    let created = try read("reminder.create", ["title": probe, "dueAt": "2026-12-31T09:00:00+08:00"])
    let reminderRef = try XCTUnwrap(created["ref"] as? String)
    defer { if let reminder = events.calendarItem(withIdentifier: reminderRef) as? EKReminder { try? events.remove(reminder, commit: true) } }
    let listed = try read("reminders.read", ["limit": 100])
    let reminder = try XCTUnwrap((listed["records"] as? [[String: Any]])?.first { $0["ref"] as? String == reminderRef })
    XCTAssertEqual(reminder["title"] as? String, probe)
    XCTAssertEqual((reminder["dueAt"] as? String).flatMap { ISO8601DateFormatter().date(from: $0) }, ISO8601DateFormatter().date(from: "2026-12-31T09:00:00+08:00"))

    // A provisional grant needs no system prompt, which a unit test could not answer.
    let center = UNUserNotificationCenter.current()
    var provisional = false
    center.requestAuthorization(options: [.provisional]) { _, _ in DispatchQueue.main.async { provisional = true } }
    XCTAssertTrue(spinMainLoop(until: { provisional }, timeout: 10))
    let at = ISO8601DateFormatter().string(from: Date().addingTimeInterval(3600))
    let scheduled = try read("notification.schedule", ["at": at, "title": probe, "body": "body"])
    let notificationRef = try XCTUnwrap(scheduled["ref"] as? String)
    defer { center.removePendingNotificationRequests(withIdentifiers: ["keeco.device." + notificationRef]) }
    var pending: [UNNotificationRequest]?
    center.getPendingNotificationRequests { requests in DispatchQueue.main.async { pending = requests } }
    XCTAssertTrue(spinMainLoop(until: { pending != nil }, timeout: 10))
    XCTAssertEqual(pending?.first { $0.identifier == "keeco.device." + notificationRef }?.content.title, probe)

    // A ref no read handed out names nothing, so nothing is shown or returned.
    let unknown = try XCTUnwrap(try call("device.start", ["action": "photo.fetch", "input": ["ref": "unknown"]])["id"] as? String)
    var refused: [String: Any] = [:]
    XCTAssertTrue(spinMainLoop(until: { refused = (try? call("device.poll", ["id": unknown])) ?? [:]; return refused["status"] as? String == "failed" }, timeout: 10))
    XCTAssertNil(window.rootViewController?.presentedViewController)
  }
  #endif

  func testSearchPublicationNeedsTheSameLiveInstallationThroughConfirmation() throws {
    var now: Int64 = 100
    let session = KeeSearchPublication(now: { now })
    let issuer = NSObject()
    XCTAssertNil(session.current())
    session.update(issuer, owner: "owner-a", until: 300)
    let reviewed = try XCTUnwrap(session.current())
    session.update(issuer, owner: "owner-a", until: 400)
    XCTAssertTrue(session.current() === reviewed)
    session.update(issuer, owner: nil, until: 0)
    XCTAssertNil(session.current())
    session.update(issuer, owner: "owner-a", until: 500)
    XCTAssertFalse(session.current() === reviewed)
    let second = try XCTUnwrap(session.current())
    session.update(issuer, owner: "owner-b", until: 500)
    XCTAssertFalse(session.current() === second)
    now = 500
    XCTAssertNil(session.current())
  }

  func testStoppedShareRejectsNewAndInFlightItemsAcrossRecreation() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let store = try KeeShareInbox(root: root, clock: { 100 })
    let item = KeeIncomingFiles(text: "pending")
    let before = try store.begin()
    try store.put(item, generation: before)
    try store.session(nil, until: 0, stopped: true)
    try store.session(nil, until: 0)
    let reopened = try KeeShareInbox(root: root, clock: { 100 })
    XCTAssertThrowsError(try reopened.begin()) { XCTAssertTrue($0 is KeeShareInbox.Stopped) }
    try reopened.session("owner", until: 500)
    XCTAssertFalse(reopened.pending())
    XCTAssertThrowsError(try store.put(item, generation: before))
    let second = try store.begin()
    try reopened.session(nil, until: 0, stopped: true)
    try reopened.session("owner", until: 500)
    XCTAssertThrowsError(try store.put(item, generation: second))
    try store.put(item, generation: store.begin())
    XCTAssertEqual(try reopened.take(owner: "owner").text, item.text)
  }

  func testShareInboxBindsOnceAndExpires() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    defer { try? FileManager.default.removeItem(at: root) }
    var now = Int64(Date().timeIntervalSince1970 * 1000)
    let store = try KeeShareInbox(root: root, clock: { now })
    XCTAssertEqual(try root.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
    let old = root.appendingPathComponent("item.json")
    let payload = root.appendingPathComponent("payload")
    try Data(#"{"name":"old.txt","mediaType":"text/plain"}"#.utf8).write(to: old)
    try Data("abc".utf8).write(to: payload)
    // The injected clock must not predate a file written by the filesystem clock.
    let written = try XCTUnwrap(try old.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate)
    now = Int64(written.timeIntervalSince1970 * 1000) + 1
    try store.session("alice", until: now + 900_000)
    XCTAssertFalse(FileManager.default.fileExists(atPath: old.path))
    let restored = try KeeShareInbox(root: root, clock: { now })
    let previous = try restored.take(owner: "alice")
    XCTAssertEqual(previous.result["sizeBytes"] as? Int, 3)
    XCTAssertNil(previous.result["files"])
    XCTAssertEqual(previous.bytes, Data("abc".utf8))
    XCTAssertThrowsError(try restored.take(owner: "alice"))
    let text = KeeIncomingFiles(text: "待处理")
    let ticket = try store.begin()
    try store.put(text, generation: ticket)
    XCTAssertThrowsError(try store.begin())
    XCTAssertThrowsError(try store.put(text, generation: ticket))
    XCTAssertThrowsError(try restored.take(owner: "bob"))
    try restored.session("bob", until: now + 900_000)
    XCTAssertFalse(store.pending())
    XCTAssertThrowsError(try store.put(text, generation: ticket))
    XCTAssertThrowsError(try store.take(owner: "bob"))
    try store.put(text, generation: store.begin())
    now += 600_001
    XCTAssertFalse(store.pending())
    try store.put(text, generation: store.begin())
    now += 300_000
    try store.session("alice", until: now + 200_000)
    XCTAssertFalse(store.pending())
    try store.session(nil, until: 0)
    try store.put(text, generation: store.begin())
    XCTAssertThrowsError(try store.take(owner: "alice"))
    try store.session("bob", until: now + 100)
    XCTAssertEqual(try restored.take(owner: "bob").text, text.text)
    let file = KeeIncomingFiles(files: [.init(3, mediaType: nil, name: "file")], bytes: Data("abc".utf8), text: "note")
    XCTAssertNotNil(file.result["files"])
    try store.put(file, generation: store.begin())
    try Data("ab".utf8).write(to: payload)
    XCTAssertThrowsError(try restored.take(owner: "bob"))
    XCTAssertFalse(FileManager.default.fileExists(atPath: payload.path))
    try store.put(file, generation: store.begin())
    try restored.session(nil, until: 0)
    XCTAssertFalse(FileManager.default.fileExists(atPath: payload.path))
    XCTAssertFalse(store.pending())
  }

  func testShareProvidersAndMediaSelectionAreOrderedAndBounded() async throws {
    func provider(_ name: String, _ type: UTType, _ bytes: Data) -> NSItemProvider {
      let item = NSItemProvider()
      item.suggestedName = name
      item.registerDataRepresentation(forTypeIdentifier: type.identifier, visibility: .all) { done in
        done(bytes, nil)
        return nil
      }
      return item
    }
    let first = provider("first.png", .png, Data([1, 2]))
    let second = provider("second.pdf", .pdf, Data([3, 4, 5]))
    let item = NSExtensionItem()
    item.attributedContentText = NSAttributedString(string: "说明")
    item.attachments = [first, NSItemProvider(object: "附言" as NSString), second]
    let batch = try await KeeIncomingReader.share([item])
    XCTAssertEqual(batch.text, "说明\n附言")
    XCTAssertEqual(batch.files.map(\.name), ["first.png", "second.pdf"])
    XCTAssertEqual(batch.files.map(\.mediaType), ["image/png", "application/pdf"])
    XCTAssertEqual(batch.bytes, Data([1, 2, 3, 4, 5]))
    let media = try await KeeIncomingReader.media([first, provider("clip.mov", .quickTimeMovie, Data([6]))])
    XCTAssertEqual(media.files.map(\.name), ["media-1.png", "media-2.mov"])
    XCTAssertEqual(media.files.map(\.mediaType), ["image/png", "video/quicktime"])
    XCTAssertEqual(media.bytes, Data([1, 2, 6]))
    for providers in [[first, NSItemProvider()], Array(repeating: first, count: 9)] {
      item.attachments = providers
      do { _ = try await KeeIncomingReader.share([item]); XCTFail("Incomplete batch accepted") } catch {}
    }
    var exact = KeeIncomingFiles()
    try exact.append(text: String(repeating: "👋", count: 4000))
    XCTAssertThrowsError(try exact.append(text: "x"))
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: url) }
    try Data(repeating: 1, count: KeeIncomingFiles.maxBytes / 8).write(to: url)
    for _ in 0..<8 { try exact.append(file: url) }
    try exact.validate()
    XCTAssertThrowsError(try exact.append(file: url))
    try Data(repeating: 1, count: KeeIncomingFiles.maxBytes / 2 + 1).write(to: url)
    var large = KeeIncomingFiles()
    try large.append(file: url)
    XCTAssertThrowsError(try large.append(file: url))
  }

  #if targetEnvironment(simulator) && KEECO_NATIVE_TEST_HOST
  private func twoTextExports() throws -> KeeBatchExport {
    let files = ["first.txt", "second.txt"].map { KeeIncomingFiles.File(3, mediaType: "text/plain", name: $0) }
    return try KeeBatchExport(KeeIncomingFiles(files: files, bytes: Data("onetwo".utf8)), ids: files.map { _ in UUID().uuidString })
  }

  func testExportWritesDistinctVerifiedCopiesAndSkipsSymlinks() throws {
    let plan = try twoTextExports()
    let fs = FileManager.default, root = fs.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    let folder = root.appendingPathComponent("chosen", isDirectory: true)
    try fs.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? fs.removeItem(at: root) }
    let outside = root.appendingPathComponent("private.txt")
    let occupied = folder.appendingPathComponent("first.txt")
    let link = folder.appendingPathComponent("second.txt")
    try Data("private".utf8).write(to: outside)
    try Data("occupied".utf8).write(to: occupied)
    try fs.createSymbolicLink(at: link, withDestinationURL: outside)
    let proxy = root.appendingPathComponent("proxy")
    try fs.createSymbolicLink(at: proxy, withDestinationURL: folder)
    XCTAssertEqual(plan.writeCopies(to: proxy).result["code"] as? String, "file_export_failed")
    var progress: [Int] = []
    let result = plan.writeCopies(to: folder, verified: { progress.append($0) }).result
    XCTAssertEqual(progress, [1, 2])
    XCTAssertEqual(result["status"] as? String, "completed")
    XCTAssertEqual(result["data"] as? [String: Int], ["total": 2, "exported": 2])
    XCTAssertEqual(try Data(contentsOf: occupied), Data("occupied".utf8))
    XCTAssertEqual(try Data(contentsOf: outside), Data("private".utf8))
    XCTAssertEqual(try fs.destinationOfSymbolicLink(atPath: link.path), outside.path)
    for (name, text) in [("first (2).txt", "one"), ("second (2).txt", "two")] {
      XCTAssertEqual(try Data(contentsOf: folder.appendingPathComponent(name)), Data(text.utf8))
    }
    XCTAssertEqual(try fs.contentsOfDirectory(atPath: folder.path).count, 4)
  }

  func testExportReportsVerifiedCountAndStopsWhenRetired() throws {
    let plan = try twoTextExports()
    let fs = FileManager.default, root = fs.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try fs.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? fs.removeItem(at: root) }
    XCTAssertEqual(plan.writeCopies(to: root, current: { false }).result["code"] as? String, "file_export_failed")
    XCTAssertTrue(try fs.contentsOfDirectory(atPath: root.path).isEmpty)
    let interruptedWrite = plan.writeCopies(to: root, current: {
      // Expire after the first write, while the bytes still have a temporary name.
      let files = (try? fs.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? []
      return files.allSatisfy { ((try? $0.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0) == 0 }
    }).result
    XCTAssertEqual(interruptedWrite["code"] as? String, "file_export_incomplete")
    XCTAssertEqual(interruptedWrite["data"] as? [String: Int], ["total": 2, "exported": 0])
    XCTAssertTrue(try fs.contentsOfDirectory(atPath: root.path).isEmpty)
    for interrupted in [0, 1] {
      let first = root.appendingPathComponent("first.txt")
      var progress: [Int] = []
      let result = plan.writeCopies(to: root, verified: { progress.append($0) }) {
        // Interrupt after the first publication, either before readback or while staging the second copy.
        guard fs.fileExists(atPath: first.path) else { return true }
        return interrupted == 1 && (try? fs.contentsOfDirectory(atPath: root.path).count) == 1
      }.result
      XCTAssertEqual(result["status"] as? String, "failed")
      XCTAssertEqual(result["code"] as? String, "file_export_incomplete")
      XCTAssertEqual(result["data"] as? [String: Int], ["total": 2, "exported": interrupted])
      XCTAssertEqual(progress, interrupted == 1 ? [1] : [])
      XCTAssertEqual(KeeBatchExport.releaseResult(result, started: true), "file_export_incomplete")
      XCTAssertEqual(try fs.contentsOfDirectory(atPath: root.path), ["first.txt"])
      XCTAssertEqual(try Data(contentsOf: first), Data("one".utf8))
      try fs.removeItem(at: first)
    }
  }

  func testExportNamesFitTheFilesystemAndStayVisible() async throws {
    let longName = String(repeating: "测", count: 180) + ".txt"
    let names = [longName, longName, ".hidden", "备份:版本.txt", "é.txt", "e\u{301}.txt", "报告.txt", "报告.TXT"]
    let batch = KeeIncomingFiles(files: names.map { .init(1, mediaType: "text/plain", name: $0) },
      bytes: Data(1...8))
    let (directory, urls) = try await KeeDeviceFacilities.stageFiles(batch, ids: names.map { _ in UUID().uuidString })
    defer { try? FileManager.default.removeItem(at: directory) }
    XCTAssertEqual(Set(urls.map { $0.lastPathComponent.lowercased() }).count, 8)
    XCTAssertTrue(urls[0].lastPathComponent.hasSuffix(".txt"))
    XCTAssertTrue(urls[1].lastPathComponent.hasSuffix(" (2).txt"))
    for (index, url) in urls.enumerated() {
      XCTAssertEqual(url.deletingLastPathComponent().path, directory.path)
      XCTAssertFalse(url.lastPathComponent.hasPrefix("."))
      XCTAssertFalse(url.lastPathComponent.contains(":"))
      XCTAssertLessThanOrEqual(url.lastPathComponent.utf8.count, 255)
      XCTAssertEqual(try Data(contentsOf: url), Data([UInt8(index + 1)]))
    }
  }

  @MainActor func testBatchExportValidatesTheCompleteOrderedInput() throws {
    let service = KeeDeviceFacilities()
    defer { _ = service.call("close", "{}") }
    func call(_ op: String, _ input: [String: Any] = [:]) throws -> Any? {
      let raw = String(decoding: try JSONSerialization.data(withJSONObject: input), as: UTF8.self)
      let reply = service.call(op, raw)
      return (try JSONSerialization.jsonObject(with: Data(reply.utf8)) as? [String: Any])?["value"]
    }
    let described = try XCTUnwrap(try call("describe") as? [String: Any])
    XCTAssertTrue((described["actions"] as? [String])?.contains("files.export") == true)
    let primary = UUID().uuidString, other = UUID().uuidString
    let valid: [String: Any] = ["attachmentId": primary, "additionalAttachmentIds": [other]]
    func start(_ input: [String: Any]) throws -> Int? {
      try call("start", ["action": "files.export", "input": input, "expiresAt": KeeBatchExport.now + 60_000]) as? Int
    }
    XCTAssertNil(try call("start", ["action": "files.export", "input": valid]))
    XCTAssertNil(try start(valid.merging(["expiresAt": KeeBatchExport.now + 60_000]) { $1 }))
    for bad: Any in [0, 123.45, true, "never", NSNull()] {
      XCTAssertNil(try call("start", ["action": "files.export", "input": valid, "expiresAt": bad]))
    }
    let stale = try XCTUnwrap(try call("start", ["action": "files.export", "input": valid,
      "expiresAt": KeeBatchExport.now - 1]) as? Int)
    XCTAssertNil(try call("append", ["id": stale, "offset": 0, "data": "YQ=="]))
    XCTAssertEqual((try call("poll", ["id": stale]) as? [String: String])?["code"], "file_export_failed")
    XCTAssertEqual(try call("release", ["id": stale]) as? String, "failed")
    for invalid: [String: Any] in [[:], ["attachmentId": primary], ["additionalAttachmentIds": [other]],
      valid.merging(["path": "/tmp/"]) { $1 }, valid.merging(["attachmentId": "malformed"]) { $1 }] {
      XCTAssertNil(try start(invalid))
    }
    for more in [[], [primary.lowercased()], [other, other.lowercased()], ["bad"], (0..<8).map { _ in UUID().uuidString }] {
      XCTAssertNil(try start(["attachmentId": primary, "additionalAttachmentIds": more]))
    }
    let id = try XCTUnwrap(start(valid))
    let data = Data("onetwo".utf8).base64EncodedString()
    XCTAssertNil(try call("append", ["id": id, "offset": 1, "data": data]))
    XCTAssertNotNil(try call("append", ["id": id, "offset": 0, "data": data]))
    XCTAssertNil(try call("read", ["id": id, "offset": 0]))
    let part: [String: Any] = ["name": "草稿.txt", "mediaType": "text/plain", "sizeBytes": 3]
    XCTAssertNil(try call("present", ["id": id, "name": "草稿.txt", "mediaType": "text/plain"]))
    XCTAssertNil(try call("present", ["id": id, "files": [part]]))
    for change: [String: Any] in [["name": "../escape"], ["sizeBytes": 0], ["sizeBytes": true],
      ["sizeBytes": 2], ["sizeBytes": 4], ["mediaType": "bad"], ["extra": "field"]] {
      XCTAssertNil(try call("present", ["id": id, "files": [part, part.merging(change) { $1 }]]))
    }
    XCTAssertNotNil(try call("present", ["id": id, "files": [part, part]]))
    XCTAssertNil(try call("append", ["id": id, "offset": 6, "data": data]))
    XCTAssertNil(try call("present", ["id": id, "files": [part, part]]))
    XCTAssertEqual(try call("release", ["id": id]) as? String, "cancelled")
    XCTAssertNil(try call("poll", ["id": id]))
    let eight = try XCTUnwrap(start(["attachmentId": primary,
      "additionalAttachmentIds": (0..<7).map { _ in UUID().uuidString }]))
    let chunk = Data(repeating: 1, count: 65536).base64EncodedString()
    for offset in stride(from: 0, to: KeeIncomingFiles.maxBytes, by: 65536) {
      XCTAssertNotNil(try call("append", ["id": eight, "offset": offset, "data": chunk]))
    }
    XCTAssertNil(try call("append", ["id": eight, "offset": KeeIncomingFiles.maxBytes, "data": data]))
    let large = part.merging(["sizeBytes": KeeIncomingFiles.maxBytes / 8]) { $1 }
    XCTAssertNotNil(try call("present", ["id": eight, "files": Array(repeating: large, count: 8)]))
    XCTAssertEqual(try call("release", ["id": eight]) as? String, "cancelled")
    XCTAssertEqual(KeeBatchExport.releaseResult(["status": "pending"], started: true), "file_export_incomplete")
    XCTAssertEqual(KeeBatchExport.releaseResult(["status": "completed"], started: true), "completed")
    XCTAssertEqual(KeeBatchExport.releaseResult(["status": "failed", "code": "file_export_failed"], started: true), "failed")
  }

  @MainActor func testBatchExportReceiptsCancellationAndRetirement() throws {
    let service = KeeDeviceFacilities()
    defer { _ = service.call("close", "{}") }
    func call(_ op: String, _ input: [String: Any] = [:]) throws -> Any? {
      let raw = String(decoding: try JSONSerialization.data(withJSONObject: input), as: UTF8.self)
      let reply = service.call(op, raw)
      return (try JSONSerialization.jsonObject(with: Data(reply.utf8)) as? [String: Any])?["value"]
    }
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let host = try XCTUnwrap(scene.windows.first { $0.isKeyWindow }?.rootViewController)
    let input: [String: Any] = ["attachmentId": UUID().uuidString, "additionalAttachmentIds": [UUID().uuidString]]
    let part: [String: Any] = ["name": "同名.txt", "mediaType": "text/plain", "sizeBytes": 3]
    let output = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    let urls = [output.appendingPathComponent("同名.txt"), output.appendingPathComponent("同名 2.txt")]
    for end in ["single", "review", "cancelled", "invalid", "expired", "release", "close"] {
      let single = end == "single"
      let selected = single ? ["attachmentId": UUID().uuidString] : input
      var envelope: [String: Any] = ["action": single ? "file.export" : "files.export", "input": selected]
      if !single { envelope["expiresAt"] = KeeBatchExport.now + (end == "expired" ? 6_000 : 60_000) }
      let id = try XCTUnwrap(try call("start", envelope) as? Int)
      let payload = Data("onetwo".utf8)
      for bounds in [0..<4, 4..<6] {
        XCTAssertNotNil(try call("append", ["id": id, "offset": bounds.lowerBound,
          "data": payload.subdata(in: bounds).base64EncodedString()]))
      }
      if single {
        XCTAssertNotNil(try call("present", ["id": id, "name": "同名.txt", "mediaType": "text/plain"]))
      } else {
        XCTAssertNotNil(try call("present", ["id": id, "files": [part, part]]))
        XCTAssertTrue(spinMainLoop(until: { host.presentedViewController is KeeDeviceConfirm &&
          host.presentedViewController?.isBeingPresented == false }, timeout: 8))
        let review = try XCTUnwrap(host.presentedViewController as? KeeDeviceConfirm)
        XCTAssertEqual(review.title, "导出 2 个附件")
        XCTAssertTrue(review.message.contains("同名.txt"))
        XCTAssertTrue(review.message.contains("同名 (2).txt"))
        XCTAssertTrue(review.message.contains("不会保留文件夹授权"))
        XCTAssertNil(service.stagedExportDirectory(id))
        if end == "review" {
          review.cancel.sendActions(for: .touchUpInside)
          XCTAssertTrue(spinMainLoop(until: { host.presentedViewController == nil }, timeout: 8))
          XCTAssertEqual(try call("release", ["id": id]) as? String, "cancelled")
          continue
        }
        review.accept.sendActions(for: .touchUpInside)
      }
      XCTAssertTrue(spinMainLoop(until: { host.presentedViewController is UIDocumentPickerViewController &&
        host.presentedViewController?.isBeingPresented == false }, timeout: 10))
      let picker = try XCTUnwrap(host.presentedViewController as? UIDocumentPickerViewController)
      XCTAssertFalse(picker.allowsMultipleSelection)
      let stage = service.stagedExportDirectory(id)
      if single {
        let url = try XCTUnwrap(stage).appendingPathComponent("同名.txt")
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "onetwo")
      } else { XCTAssertNil(stage) }
      XCTAssertEqual((try call("poll", ["id": id]) as? [String: String])?["status"], "pending")
      switch end {
      case "release": XCTAssertEqual(try call("release", ["id": id]) as? String, "cancelled")
      case "close": XCTAssertNotNil(try call("close"))
      case "cancelled": service.documentPickerWasCancelled(picker)
      case "single": service.documentPicker(picker, didPickDocumentsAt: [urls[0]])
      case "expired":
        XCTAssertTrue(spinMainLoop(until: { host.presentedViewController == nil }, timeout: 8))
      default:
        service.documentPicker(picker, didPickDocumentsAt: urls)
        picker.dismiss(animated: false)
      }
      service.documentPicker(picker, didPickDocumentsAt: [output])
      service.documentPickerWasCancelled(picker)
      if let stage { XCTAssertFalse(FileManager.default.fileExists(atPath: stage.path)) }
      if !["release", "close"].contains(end) {
        let result = try XCTUnwrap(try call("poll", ["id": id]) as? [String: Any])
        let expected = single ? "completed" : ["invalid", "expired"].contains(end) ? "failed" : "cancelled"
        XCTAssertEqual(result["status"] as? String, expected)
        XCTAssertEqual(result["code"] as? String, expected == "failed" ? "file_export_failed" : nil)
        XCTAssertNil(result["data"])
        XCTAssertEqual(try call("release", ["id": id]) as? String, expected)
      }
      XCTAssertNil(try call("poll", ["id": id]))
      XCTAssertTrue(spinMainLoop(until: { host.presentedViewController == nil }, timeout: 8))
      XCTAssertFalse(FileManager.default.fileExists(atPath: output.path))
    }
  }

  func testShareStagingKeepsDuplicatesAndOrder() async throws {
    let ids = [UUID().uuidString, UUID().uuidString, UUID().uuidString]
    let files = ["草稿.txt", "草稿.TXT", "草稿 (2).txt"].enumerated().map {
      KeeIncomingFiles.File($0.offset + 1, mediaType: "text/plain", name: $0.element)
    }
    let data = Data([1, 2, 2, 3, 3, 3])
    let (directory, urls) = try await KeeDeviceFacilities.stageFiles(KeeIncomingFiles(files: files, bytes: data), ids: ids)
    defer { try? FileManager.default.removeItem(at: directory) }
    XCTAssertEqual(urls.map(\.lastPathComponent), ["草稿.txt", "草稿 (2).TXT", "草稿 (2) (2).txt"])
    XCTAssertEqual(try urls.map { try Data(contentsOf: $0) }, [Data([1]), Data([2, 2]), Data([3, 3, 3])])
  }

  @MainActor func testReminderFilteringUsesOnlyTheOpaqueLocalCategory() throws {
    guard #available(iOS 16, *) else { return }
    let filter = KeeReminderFocusFilter()
    filter.quiet = true
    let criterion = try XCTUnwrap(filter.appContext.notificationFilterPredicate)
    XCTAssertFalse(criterion.evaluate(with: KeeReminderFocusFilter.criterion))
    XCTAssertTrue(criterion.evaluate(with: "unrelated"))
    XCTAssertTrue(criterion.evaluate(with: nil))
    filter.quiet = false
    XCTAssertTrue(try XCTUnwrap(filter.appContext.notificationFilterPredicate).evaluate(with: KeeReminderFocusFilter.criterion))
  }

  func testOptionalCapabilitiesRequireMatchingBuilds() throws {
    let bridge = KeeDeviceFacilities()
    defer { _ = bridge.call("close", "{}") }
    let object = try JSONSerialization.jsonObject(with: Data(bridge.call("describe", "{}").utf8)) as? [String: Any]
    let fields = try XCTUnwrap(object?["value"] as? [String: Any])
    let actions = try XCTUnwrap(fields["actions"] as? [String])
    for key in ["multiShare", "multiMail", "multiPrint"] { XCTAssertEqual(fields[key] as? Bool, true) }
    #if targetEnvironment(simulator)
    XCTAssertNil(KeeDeviceBuild.production)
    for key in ["home.read", "home.set", "weather.read", "nfc.read", "wifi.read", "wifiNetwork.join",
      "focus.read", "dialer.status", "carrier.status", "screen.record"] { XCTAssertFalse(actions.contains(key), key) }
    for key in ["home", "focus"] { XCTAssertEqual(KeeDeviceAccess.state(key, location: nil), "unavailable") }
    #endif
  }

  #if KEECO_NFC
  func testReadOnlyNDEFDecodingAndSizeLimit() throws {
    func text(_ body: String) throws -> NFCNDEFPayload {
      try XCTUnwrap(NFCNDEFPayload.wellKnownTypeTextPayload(string: body, locale: Locale(identifier: "en")))
    }
    let url = try XCTUnwrap(NFCNDEFPayload.wellKnownTypeURIPayload(string: "https://example.org/"))
    let plain = try text("预览")
    let binary = NFCNDEFPayload(format: .media, type: Data("text/plain".utf8), identifier: Data(), payload: Data([1]))
    XCTAssertEqual(KeeDeviceSensors.decode(.init(records: [binary, plain, url])), ["kind": "text", "text": "预览"])
    XCTAssertEqual(KeeDeviceSensors.decode(.init(records: [url, plain])), ["kind": "url", "text": "https://example.org/"])
    XCTAssertNil(KeeDeviceSensors.decode(.init(records: [binary])))
    XCTAssertNil(KeeDeviceSensors.decode(.init(records: [try text(String(repeating: "a", count: 4001))])))
  }
  #endif

  @MainActor private func twoDocuments() -> [Data] {
    ["A", "B"].map { title in
      let renderer = UIGraphicsPDFRenderer(bounds: .init(x: 0, y: 0, width: 128, height: 128))
      return renderer.pdfData { ctx in
        ctx.beginPage()
        (title as NSString).draw(at: CGPoint(x: 12, y: 12), withAttributes: nil)
      }
    }
  }

  @MainActor func testOrderedMailAndPDFPartsAreIndividuallyVerified() throws {
    let docs = twoDocuments()
    let parts = docs.map { KeeIncomingFiles.File($0.count, mediaType: "application/pdf", name: "Draft.pdf") }
    let ids = [UUID().uuidString, UUID().uuidString]
    let input: [String: Any] = ["attachmentId": ids[0], "additionalAttachmentIds": [ids[1]]]
    let bytes = docs[0] + docs[1]
    let split = try KeeDeviceHandoff.attachments(input, parts: parts, bytes: bytes)
    XCTAssertEqual(split.map(\.bytes), docs)
    XCTAssertEqual(split.map(\.name), ["Draft.pdf", "Draft (2).pdf"])
    XCTAssertTrue(split.allSatisfy(KeeDeviceHandoff.printable))
    XCTAssertFalse(KeeDeviceHandoff.printable(.init(bytes: Data([42]), type: "application/pdf", name: "A.pdf")))
    XCTAssertThrowsError(try KeeDeviceHandoff.attachments(input, parts: parts, bytes: bytes.dropLast()))
    XCTAssertThrowsError(try KeeDeviceHandoff.attachments(input, parts: [parts[0]], bytes: docs[0]))
    XCTAssertThrowsError(try KeeDeviceHandoff.attachments(input.merging(["additionalAttachmentIds": [ids[0].lowercased()]]) { $1 },
      parts: parts, bytes: bytes))
  }

  #if targetEnvironment(simulator)
  @MainActor func testMultiPrintChecksEveryDocumentBeforeOpeningAndReleasesPanel() throws {
    let service = KeeDeviceFacilities()
    defer { _ = service.call("close", "{}") }
    func call(_ op: String, _ payload: [String: Any]) throws -> Any? {
      let raw = String(decoding: try JSONSerialization.data(withJSONObject: payload), as: UTF8.self)
      let value = service.call(op, raw)
      return (try JSONSerialization.jsonObject(with: Data(value.utf8)) as? [String: Any])?["value"]
    }
    let input: [String: Any] = ["attachmentId": UUID().uuidString, "additionalAttachmentIds": [UUID().uuidString]]
    let action = "print.pdf"
    guard UIPrintInteractionController.isPrintingAvailable else {
      XCTAssertNil(try call("start", ["action": action, "input": input]))
      return
    }
    let docs = twoDocuments()
    let printPanel = UIPrintInteractionController.shared
    for invalid in [true, false] {
      let id = try XCTUnwrap(call("start", ["action": action, "input": input]) as? Int)
      let pair = [docs[0], invalid ? Data("invalid".utf8) : docs[1]]
      let files = pair.map { KeeIncomingFiles.File($0.count, mediaType: "application/pdf", name: "Sample.pdf").metadata }
      let bytes = pair[0] + pair[1]
      XCTAssertNotNil(try call("append", ["id": id, "offset": 0, "data": bytes.base64EncodedString()]))
      XCTAssertNil(try call("present", ["id": id, "files": [files[0]]]))
      XCTAssertNotNil(try call("present", ["id": id, "files": files]))
      if invalid {
        XCTAssertTrue(spinMainLoop(until: {
          let report = try? call("poll", ["id": id]) as? [String: Any]
          return report?["code"] as? String == "invalid_pdf"
        }, timeout: 5))
        XCTAssertNil(printPanel.printingItems)
      } else {
        XCTAssertTrue(spinMainLoop(until: { printPanel.printingItems?.count == 2 }, timeout: 5))
        XCTAssertEqual(printPanel.printingItems as? [Data], docs)
        _ = spinMainLoop(until: { false }, timeout: 1.5)
      }
      _ = try call("release", ["id": id])
      XCTAssertTrue(spinMainLoop(until: { printPanel.printingItems == nil }, timeout: 5))
      let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
      XCTAssertTrue(spinMainLoop(until: {
        guard let host = scene.windows.first(where: { $0.isKeyWindow })?.rootViewController else { return false }
        return host.presentedViewController == nil && host.transitionCoordinator == nil
      }, timeout: 5))
      XCTAssertNil(try call("poll", ["id": id]))
    }
  }

  @MainActor func testTextShareWaitsForSystemSelectionWithoutAutoSending() throws {
    let service = KeeDeviceFacilities()
    defer { _ = service.call("close", "{}") }
    func call(_ key: String, _ input: [String: Any]) throws -> Any? {
      let body = try JSONSerialization.data(withJSONObject: input)
      let raw = service.call(key, String(decoding: body, as: UTF8.self))
      return (try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any])?["value"]
    }
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let host = try XCTUnwrap(scene.windows.first { $0.isKeyWindow }?.rootViewController)
    let id = try XCTUnwrap(try call("start", ["action": "share.text", "input": ["text": "KeeCo 测试文本 · 明天带雨伞"]]) as? Int)
    XCTAssertTrue(spinMainLoop(until: {
      host.presentedViewController is UIActivityViewController && host.presentedViewController?.isBeingPresented == false
    }, timeout: 10))
    XCTAssertEqual((try call("poll", ["id": id]) as? [String: Any])?["status"] as? String, "pending")
    _ = try call("release", ["id": id])
    XCTAssertTrue(spinMainLoop(until: { host.presentedViewController == nil }, timeout: 5))
    XCTAssertNil(try call("poll", ["id": id]))
  }
  #endif

  @MainActor func testShareSheetReceivesOnlyCompleteBatchesAndCancels() throws {
    let service = KeeDeviceFacilities()
    func call(_ op: String, _ request: [String: Any] = [:]) throws -> Any? {
      let data = try JSONSerialization.data(withJSONObject: request)
      let reply = service.call(op, String(decoding: data, as: UTF8.self))
      return (try JSONSerialization.jsonObject(with: Data(reply.utf8)) as? [String: Any])?["value"]
    }
    defer { _ = try? call("close") }
    let primary = UUID().uuidString.lowercased(), other = UUID().uuidString.lowercased()
    let multi: [String: Any] = ["attachmentId": primary, "additionalAttachmentIds": [other]]
    XCTAssertEqual((try call("describe") as? [String: Any])?["multiShare"] as? Bool, true)
    XCTAssertNil(try call("start", ["action": "file.export", "input": multi]))
    for extra in [[], [primary], [other, other], Array(repeating: other, count: 8)] {
      XCTAssertNil(try call("start", ["action": "file.share", "input": ["attachmentId": primary, "additionalAttachmentIds": extra]]))
    }
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let host = try XCTUnwrap(scene.windows.first { $0.isKeyWindow }?.rootViewController)
    let bytes = Data("onetwo".utf8).base64EncodedString()
    let file: [String: Any] = ["name": "草稿.txt", "mediaType": "text/plain", "sizeBytes": 3]
    for multiple in [true, false] {
      let input: [String: Any] = multiple ? multi : ["attachmentId": primary]
      let id = try XCTUnwrap(try call("start", ["action": "file.share", "input": input]) as? Int)
      XCTAssertNil(try call("append", ["id": id, "offset": 1, "data": bytes]))
      XCTAssertNotNil(try call("append", ["id": id, "offset": 0, "data": bytes]))
      XCTAssertNil(try call("read", ["id": id, "offset": 0]))
      let single: [String: Any] = ["id": id, "name": "草稿.txt", "mediaType": "text/plain"]
      let group: [String: Any] = ["id": id, "files": [file, file]]
      XCTAssertNil(try call("present", multiple ? single : group))
      if multiple {
        XCTAssertNil(try call("present", ["id": id, "files": [file]]))
        for patch: [String: Any] in [["sizeBytes": 2], ["sizeBytes": 4], ["sizeBytes": true],
          ["name": "../escaped.txt"], ["mediaType": "bad"], ["path": "/private"]] {
          XCTAssertNil(try call("present", ["id": id, "files": [file, file.merging(patch) { $1 }]]))
        }
      }
      XCTAssertNotNil(try call("present", multiple ? group : single))
      XCTAssertNil(try call("append", ["id": id, "offset": 6, "data": bytes]))
      XCTAssertTrue(spinMainLoop(until: {
        host.presentedViewController is UIActivityViewController && host.presentedViewController?.isBeingPresented == false
      }, timeout: 10))
      XCTAssertEqual((try call("poll", ["id": id]) as? [String: Any])?["status"] as? String, "pending")
      XCTAssertEqual(try call("release", ["id": id]) as? String, "pending")
      XCTAssertTrue(spinMainLoop(until: { host.presentedViewController == nil }, timeout: 5))
      XCTAssertNil(try call("poll", ["id": id]))
    }
  }

  @MainActor func testNativeMultiFileHandoffAndPicker() throws {
    let service = KeeDeviceFacilities()
    func call(_ op: String, _ request: [String: Any] = [:]) throws -> Any? {
      let data = try JSONSerialization.data(withJSONObject: request)
      let reply = service.call(op, String(decoding: data, as: UTF8.self))
      return (try JSONSerialization.jsonObject(with: Data(reply.utf8)) as? [String: Any])?["value"]
    }
    defer { _ = try? call("close") }
    func bind(_ owner: String) throws {
      XCTAssertNotNil(try call("share.session", ["accountScope": owner, "expiresAt": Int64(Date().timeIntervalSince1970 * 1000) + 900_000]))
    }
    func start(_ action: String) throws -> Int {
      try XCTUnwrap(try call("start", ["action": action, "accountScope": "alice", "input": [:]]) as? Int)
    }
    func poll(_ id: Int) -> [String: Any] {
      var result: [String: Any] = [:]
      XCTAssertTrue(spinMainLoop(until: {
        result = (try? call("poll", ["id": id]) as? [String: Any]) ?? [:]
        return result["status"] as? String != "pending"
      }, timeout: 5))
      return result
    }
    let inbox = try XCTUnwrap(KeeShareInbox.shared)
    let source = try KeeShareInbox(root: inbox.root)
    XCTAssertEqual((try call("describe") as? [String: Any])?["shareSession"] as? Bool, true)
    try bind("alice")
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let urls = [dir.appendingPathComponent("first.txt"), dir.appendingPathComponent("second.pdf")]
    try Data(repeating: 5, count: 65535).write(to: urls[0])
    try Data([10, 11, 12]).write(to: urls[1])
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let host = try XCTUnwrap(scene.windows.first { $0.isKeyWindow }?.rootViewController)
    for action in ["file.pick", "share.receive"] {
      if action == "share.receive" {
        var batch = KeeIncomingFiles(text: "附言")
        for url in urls { try batch.append(file: url) }
        try source.put(batch, generation: source.begin())
        XCTAssertEqual((try call("describe") as? [String: Any])?["shared"] as? Bool, true)
      }
      let id = try start(action)
      if action == "file.pick" {
        XCTAssertTrue(spinMainLoop(until: {
          host.presentedViewController is UIDocumentPickerViewController && host.presentedViewController?.isBeingPresented == false
        }, timeout: 5))
        let picker = try XCTUnwrap(host.presentedViewController as? UIDocumentPickerViewController)
        XCTAssertTrue(picker.allowsMultipleSelection)
        service.documentPicker(picker, didPickDocumentsAt: urls)
        picker.dismiss(animated: false)
      }
      let result = poll(id)
      XCTAssertEqual(result["status"] as? String, "completed")
      XCTAssertNil(result["sizeBytes"])
      let files = try XCTUnwrap(result["files"] as? [[String: Any]])
      XCTAssertEqual(files.compactMap { $0["name"] as? String }, ["first.txt", "second.pdf"])
      XCTAssertEqual(files.compactMap { $0["sizeBytes"] as? Int }, [65535, 3])
      XCTAssertEqual((result["data"] as? [String: Any])?["text"] as? String, action == "share.receive" ? "附言" : nil)
      XCTAssertEqual(try call("read", ["id": id, "offset": 65534]) as? String, Data([5, 10, 11, 12]).base64EncodedString())
      XCTAssertNil(try call("read", ["id": id, "offset": 65538]))
      if action == "share.receive" {
        XCTAssertFalse(inbox.pending())
        try bind("bob")
        XCTAssertNil(try call("poll", ["id": id]))
      }
      _ = try call("release", ["id": id])
      XCTAssertNil(try call("read", ["id": id, "offset": 0]))
      XCTAssertTrue(spinMainLoop(until: { host.presentedViewController == nil }, timeout: 5))
    }
    try source.put(KeeIncomingFiles(text: "private"), generation: source.begin())
    _ = try call("close")
    XCTAssertFalse(inbox.pending())
    XCTAssertNoThrow(try source.begin())
  }
  #endif

  func testSharedItemWeatherAndHomeActions() throws {
    guard CLLocationManager().authorizationStatus == .authorizedWhenInUse else {
      throw XCTSkip("Grant location to the test host with xcrun simctl privacy and set a simulated location")
    }
    let (container, root) = try makeContainer(label: "device-surroundings")
    let owned = adoptRuntime(container: container, root: root, keychain: makeAcceptanceKeychain(root: root))
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    _ = observeAuthenticatedWorkspace(web)
    let window = try XCTUnwrap(box.ownedWindow)
    func call(_ operation: String, _ payload: [String: Any] = [:]) throws -> [String: Any] {
      let reply = try bridgeRequest(web, envelope: envelope(operation: operation, payload: payload, minor: 15))
      guard case .result(let value) = reply, let result = value["result"] as? [String: Any] else {
        XCTFail("\(operation) returned \(reply)")
        throw PreparationError.observationTimedOut
      }
      return result
    }
    func settled(_ id: String) throws -> [String: Any] {
      var result: [String: Any] = [:]
      XCTAssertTrue(spinMainLoop(until: { result = (try? call("device.poll", ["id": id])) ?? [:]; return result["status"] as? String != "pending" }, timeout: 60))
      _ = try call("device.cancel", ["id": id])
      return result
    }
    /// Nothing is shown: the result arrives without the person being asked.
    func unasked(_ action: String, _ input: [String: Any]) throws -> [String: Any] {
      let result = try settled(try XCTUnwrap(try call("device.start", ["action": action, "input": input])["id"] as? String))
      XCTAssertNil(window.rootViewController?.presentedViewController)
      return result
    }

    let offered = try XCTUnwrap(try call("device.describe")["actions"] as? [String])
    XCTAssertTrue(offered.contains("share.receive"))
    for action in ["home.read", "home.set", "focus.read"] {
      XCTAssertEqual(offered.contains(action), KeeDeviceBuild.production != nil, action)
    }
    XCTAssertEqual(offered.contains("wifi.read"), KeeDeviceWiFi.hasInfoAccess)
    func since(_ major: Int) -> Bool { ProcessInfo.processInfo.isOperatingSystemAtLeast(OperatingSystemVersion(majorVersion: major, minorVersion: 0, patchVersion: 0)) }
    XCTAssertEqual(offered.contains("weather.read"), since(16) && KeeDeviceBuild.production != nil)
    XCTAssertFalse(offered.contains("timer.start"))

    let access = try XCTUnwrap((try unasked("access.read", [:])["data"] as? [String: Any])?["access"] as? [[String: Any]])
    let states = Dictionary(uniqueKeysWithValues: access.map { ($0["permission"] as? String ?? "", $0["state"] as? String ?? "") })
    for permission in ["home", "focus"] {
      XCTAssertTrue(["granted", "denied", "not-determined", "unavailable"].contains(states[permission] ?? ""), permission)
    }

    // What the share extension left is handed over once.
    let probe = "KeeCoProbe" + UUID().uuidString.prefix(8)
    let inbox = try XCTUnwrap(KeeShareInbox.shared)
    try inbox.put(KeeIncomingFiles(text: probe), generation: inbox.begin())
    XCTAssertEqual(try call("device.describe")["shared"] as? Bool, true)
    XCTAssertEqual((try unasked("share.receive", [:])["data"] as? [String: Any])?["text"] as? String, probe)
    XCTAssertNil(try call("device.describe")["shared"])
    let file = FileManager.default.temporaryDirectory.appendingPathComponent(probe + ".txt")
    try Data(probe.utf8).write(to: file)
    defer { try? FileManager.default.removeItem(at: file) }
    var batch = KeeIncomingFiles()
    try batch.append(file: file)
    try inbox.put(batch, generation: inbox.begin())
    XCTAssertNotNil(try unasked("share.receive", [:])["attachmentId"] as? String)
    try batch.append(file: file)
    try batch.append(text: "两份附件的附言")
    try inbox.put(batch, generation: inbox.begin())
    let combined = try unasked("share.receive", [:])
    XCTAssertEqual((combined["data"] as? [String: Any])?["text"] as? String, batch.text)
    let incoming = try XCTUnwrap(combined["attachmentIds"] as? [String])
    XCTAssertEqual(incoming.count, 2)
    XCTAssertEqual(Set(incoming).count, 2)
    XCTAssertNil(combined["attachmentId"])
    XCTAssertEqual(try unasked("share.receive", [:])["code"] as? String, "share_unavailable")
    let outgoing = try XCTUnwrap(try call("device.start", ["action": "file.share", "input": [
      "attachmentId": incoming[0], "additionalAttachmentIds": Array(incoming.dropFirst())
    ]])["id"] as? String)
    XCTAssertTrue(spinMainLoop(until: {
      window.rootViewController?.presentedViewController is UIActivityViewController &&
        window.rootViewController?.presentedViewController?.isBeingPresented == false
    }, timeout: 10))
    XCTAssertEqual(try call("device.cancel", ["id": outgoing])["status"] as? String, "cancelled")
    XCTAssertTrue(spinMainLoop(until: { window.rootViewController?.presentedViewController == nil }, timeout: 5))

    guard KeeDeviceBuild.production != nil else {
      for action in ["home.set", "weather.read", "focus.read"] {
        XCTAssertNil(try call("device.start", ["action": action, "input": [:]])["id"])
      }
      return
    }
    // A ref no read handed out names no accessory, so the person is not asked about it.
    XCTAssertEqual(try unasked("home.set", ["ref": UUID().uuidString.lowercased(), "on": true])["status"] as? String, "failed")

    let asked = try XCTUnwrap(try call("device.start", ["action": "weather.read", "input": [:]])["id"] as? String)
    XCTAssertTrue(spinMainLoop(until: { window.rootViewController?.presentedViewController is KeeDeviceConfirm }, timeout: 10))
    let alert = try XCTUnwrap(window.rootViewController?.presentedViewController as? KeeDeviceConfirm)
    alert.accept.sendActions(for: .touchUpInside)
    let weather = try settled(asked)
    if weather["status"] as? String == "completed" {
      let data = try XCTUnwrap(weather["data"] as? [String: Any])
      XCTAssertNotNil((data["current"] as? [String: Any])?["temperatureC"] as? Double)
      XCTAssertEqual((data["days"] as? [[String: Any]])?.count, 3)
      XCTAssertNotNil(URL(string: (data["attribution"] as? [String: Any])?["url"] as? String ?? ""))
    } else { XCTAssertEqual(weather["code"] as? String, "weather_unavailable") }
  }

  func testExactComponentApprovalOnlyFromTheHost() {
    let allowed: [(String, [String: Any])] = [
      ("camera.capture", [:]), ("camera.capture", ["kind": "video"]), ("audio.record", ["seconds": 20]),
      ("screen.record", ["seconds": 5]), ("speech.recognize", ["language": "zh-Hans"]),
      ("speech.speak", ["language": "en", "text": "Fixture"]), ("focus.read", [:]), ("notifications.read", [:])
    ]
    for (action, input) in allowed {
      XCTAssertTrue(KeeDeviceFacilities.hasApproval(for: action, payload: input, envelope: ["approved": true]))
      for envelope: [String: Any] in [[:], ["approved": 1], ["continuation": true], ["approved": true, "continuation": true]] {
        XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: action, payload: input, envelope: envelope))
      }
      let injected = input.merging(["approved": true]) { $1 }
      XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: action, payload: injected, envelope: ["approved": true]))
    }
    let blocked: [(String, [String: Any])] = [
      ("shortcut.run", ["name": "A"]), ("camera.capture", ["kind": "all"]), ("audio.record", ["seconds": true]),
      ("screen.record", ["seconds": 61]), ("speech.recognize", ["language": "??"]),
      ("speech.speak", ["text": String(repeating: "a", count: 4001)]), ("notifications.read", ["all": true])
    ]
    for (action, input) in blocked {
      XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: action, payload: input, envelope: ["approved": true]))
    }
  }

  func testAgentReadIsOnlyForTheFirstPageOfNamedQueries() {
    func allowed(_ action: String, _ input: [String: Any], marker: Any = true, extra: [String: Any] = [:]) -> Bool {
      let envelope: [String: Any] = ["action": action, "input": input, "agentRead": marker]
      return KeeDeviceFacilities.agentRead(action, payload: input, envelope: envelope.merging(extra) { $1 })
    }
    let queries: [(String, [String: Any])] = [
      ("calendar.read", ["limit": 1, "startMs": 1000, "endMs": 2000, "calendars": ["selected"]]),
      ("calendars.read", ["limit": 1]), ("contacts.read", ["limit": 1, "name": "Fixture"]),
      ("photos.read", ["limit": 1, "countOnly": true, "includeAlbums": true]),
      ("albums.read", ["limit": 1]), ("reminders.read", ["limit": 1, "completed": false])
    ]
    for (action, input) in queries {
      XCTAssertTrue(allowed(action, input), action)
      for marker: Any in [1, "true", false, NSNull()] {
        XCTAssertFalse(allowed(action, input, marker: marker))
      }
      for key in ["approved", "continuation", "personal", "accountScope", "chooseOnDevice", "cursor", "album"] {
        XCTAssertFalse(allowed(action, input, extra: [key: false]))
        XCTAssertFalse(allowed(action, input.merging([key: "x"]) { $1 }))
      }
      XCTAssertFalse(allowed(action, input.merging(["agentRead": true]) { $1 }))
      XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: action, payload: input, envelope: ["approved": true, "agentRead": true]))
    }
    for action in ["photo.fetch", "file.pick", "folder.list", "folder.fetch", "music.read", "event.create",
      "contact.delete", "reminder.complete", "location.read", "weather.read"] {
      XCTAssertFalse(allowed(action, [:]), action)
    }
    XCTAssertFalse(allowed("reminders.read", ["completed": 1]))
    XCTAssertFalse(allowed("contacts.read", ["name": NSNull()]))
    XCTAssertFalse(allowed("calendar.read", ["calendars": false]))
    XCTAssertFalse(allowed("photos.read", ["startAt": "2026-01-01T00:00:00Z"]))
    XCTAssertTrue(allowed("photos.read", ["startAt": "2026-01-01T00:00:00Z", "startMs": 1767225600000]))
  }

  @MainActor func testAgentReadEmptyCalendarScopeDoesNotPromptOrRead() throws {
    let service = KeeDeviceFacilities()
    func call(_ operation: String, _ request: [String: Any] = [:]) throws -> Any? {
      let input = try JSONSerialization.data(withJSONObject: request)
      let result = service.call(operation, String(decoding: input, as: UTF8.self))
      return (try JSONSerialization.jsonObject(with: Data(result.utf8)) as? [String: Any])?["value"]
    }
    defer { _ = try? call("close") }
    let before = EKEventStore.authorizationStatus(for: .event)
    let query: [String: Any] = ["limit": 1, "startMs": 1000, "endMs": 2000, "calendars": [String]()]
    let request: [String: Any] = ["action": "calendar.read", "input": query, "agentRead": true]
    XCTAssertNil(try call("start", request.merging(["approved": true]) { $1 }))
    XCTAssertNil(try call("start", request.merging(["agentRead": 1]) { $1 }))
    let id = try XCTUnwrap(try call("start", request) as? Int)
    var result: [String: Any] = [:]
    XCTAssertTrue(spinMainLoop(until: {
      result = (try? call("poll", ["id": id]) as? [String: Any]) ?? [:]
      return result["status"] as? String != "pending"
    }, timeout: 5))
    XCTAssertEqual(result["status"] as? String, "completed")
    XCTAssertEqual((result["records"] as? [[String: Any]])?.count, 0)
    XCTAssertEqual(EKEventStore.authorizationStatus(for: .event), before)
    _ = try call("release", ["id": id])
    XCTAssertNil(try call("poll", ["id": id]))
  }

  #if targetEnvironment(simulator)
  @MainActor func testAgentReadsUseOnlyExistingSimulatorGrants() throws {
    let inputs: [(String, [String: Any])] = [
      ("calendar.read", ["limit": 1, "startMs": 1000.0, "endMs": 2000.0]),
      ("calendars.read", ["limit": 1]), ("contacts.read", ["limit": 1, "name": "KeeCo Agent Fixture"]),
      ("albums.read", ["limit": 1]), ("photos.read", ["limit": 1]),
      ("reminders.read", ["limit": 1, "completed": false])
    ]
    let service = KeeDeviceFacilities()
    func call(_ operation: String, _ request: [String: Any] = [:]) throws -> Any? {
      let input = try JSONSerialization.data(withJSONObject: request)
      let result = service.call(operation, String(decoding: input, as: UTF8.self))
      return (try JSONSerialization.jsonObject(with: Data(result.utf8)) as? [String: Any])?["value"]
    }
    defer { _ = try? call("close") }
    var checked = 0
    for (action, input) in inputs {
      let data: KeeDeviceOperation
      if action == "reminders.read" { data = try KeeDeviceSystem(action, input) }
      else { data = try KeeDeviceData(action, input) }
      if data.access == .undetermined {
        // A scoped write grant is deliberately insufficient, even if full access was never requested.
        let domain = ["photos.read": "photos", "albums.read": "photos", "calendar.read": "calendar", "calendars.read": "calendar"]
        guard let name = domain[action], KeeAddAccess.current(name)?.onlyAdds == true else { continue }
      }
      let allowed = data.access == .granted
      let request: [String: Any] = ["action": action, "input": input, "agentRead": true]
      for _ in 0..<(allowed ? 1 : 2) {
        let id = try XCTUnwrap(try call("start", request) as? Int)
        var result: [String: Any] = [:]
        XCTAssertTrue(spinMainLoop(until: {
          result = (try? call("poll", ["id": id]) as? [String: Any]) ?? [:]
          return result["status"] as? String != "pending"
        }, timeout: 10), action)
        _ = try call("release", ["id": id])
        if allowed {
          XCTAssertEqual(result["status"] as? String, "completed", action)
          XCTAssertLessThanOrEqual(try XCTUnwrap(result["records"] as? [[String: Any]]).count, 1)
        } else {
          XCTAssertEqual(result["code"] as? String, "permission_denied", action)
          XCTAssertNil(result["records"])
        }
        checked += 1
      }
    }
    if checked == 0 { throw XCTSkip("Pre-set grants or denials on the isolated simulator") }
  }
  #endif

  func testApprovedLocationAndWeatherOnlyAcceptVisibleScope() {
    let card = ["approved": true]
    for action in ["location.read", "weather.read"] {
      for input: [String: Any] in [[:], ["approximate": true], ["approximate": false]] {
        XCTAssertTrue(KeeDeviceFacilities.hasApproval(for: action, payload: input, envelope: card))
        XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: action, payload: input, envelope: ["approved": 1]))
        XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: action, payload: input, envelope: ["agentRead": true]))
      }
      for input: [String: Any] in [["approximate": 1], ["approved": true], ["days": 11], ["days": true], ["latitude": 0]] {
        XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: action, payload: input, envelope: card))
      }
    }
    XCTAssertTrue(KeeDeviceFacilities.hasApproval(for: "weather.read", payload: ["days": 3, "approximate": true], envelope: card))
    XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: "location.read", payload: ["days": 3], envelope: card))
  }

  func testPagedReadApprovalRequiresTheRightHostFlag() {
    let card = ["approved": true], next = ["continuation": true]
    let first: [String: Any] = ["limit": 10], page: [String: Any] = ["limit": 10, "cursor": "10"]
    for action in ["calendar.read", "calendars.read", "contacts.read", "photos.read", "albums.read",
      "reminders.read", "music.read", "home.read", "folder.list"] {
      XCTAssertEqual(KeeDeviceFacilities.hasApproval(for: action, payload: first, envelope: card), action != "folder.list", action)
      XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: action, payload: first, envelope: next), action)
      XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: action, payload: page, envelope: card), action)
      XCTAssertTrue(KeeDeviceFacilities.hasApproval(for: action, payload: page, envelope: next), action)
    }
    XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: "photos.read", payload: ["album": "ref", "limit": 10], envelope: card))
    XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: "photos.read", payload: ["countOnly": true, "cursor": "10"], envelope: next))
    XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: "contacts.read", payload: ["approved": true, "limit": 10], envelope: [:]))
    XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: "contacts.read", payload: page, envelope: ["continuation": 1]))
    for cursor in ["0", "-1", "+1", "01", "invalid"] {
      XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: "contacts.read", payload: ["cursor": cursor, "limit": 10], envelope: next))
    }
    for action in ["photo.fetch", "folder.fetch", "home.set", "event.delete", "alarm.cancel", "reminder.complete"] {
      XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: action, payload: first, envelope: card), action)
      XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: action, payload: page, envelope: next), action)
    }
    for action in ["reminder.create", "reminder.location", "maps.search", "maps.route", "maps.open", "readingList.add", "document.scan", "text.translate", "bluetooth.pick"] {
      XCTAssertTrue(KeeDeviceFacilities.hasApproval(for: action, payload: [:], envelope: card), action)
      XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: action, payload: page, envelope: next), action)
    }
  }

  func testStatusLeavesOutStorageAndAudioDeviceIdentifiers() async throws {
    let system = try await MainActor.run { try KeeDeviceSystem("status.read", [:]) }
    let result = try await Task.detached { try system.perform() }.value
    let status = try XCTUnwrap(result["data"] as? [String: Any])
    XCTAssertNotNil(status["system"])
    XCTAssertTrue(Set(status.keys).isDisjoint(with: ["storageTotalBytes", "storageFreeBytes", "audioOutput"]))
  }

  func testAttachmentStorageIsExcludedFromBackup() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let database = root.appendingPathComponent("test.sqlite")
    _ = try KeeTrustedFiles(databasePath: database.path)
    let attachments = database.appendingPathExtension("attachments")
    XCTAssertEqual(try attachments.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
  }

  func testDevicePrivacyDeclarationsInHostAndShareExtension() throws {
    func reasons(in bundle: Bundle) throws -> [String: Set<String>] {
      let file = try XCTUnwrap(bundle.url(forResource: "PrivacyInfo", withExtension: "xcprivacy"))
      let manifest = try XCTUnwrap(try PropertyListSerialization.propertyList(from: Data(contentsOf: file), format: nil) as? [String: Any])
      let entries = try XCTUnwrap(manifest["NSPrivacyAccessedAPITypes"] as? [[String: Any]])
      var result: [String: Set<String>] = [:]
      for entry in entries {
        let key = try XCTUnwrap(entry["NSPrivacyAccessedAPIType"] as? String)
        result[key] = Set(try XCTUnwrap(entry["NSPrivacyAccessedAPITypeReasons"] as? [String]))
      }
      return result
    }
    let host = try reasons(in: .main)
    XCTAssertEqual(host["NSPrivacyAccessedAPICategoryUserDefaults"], ["CA92.1"])
    XCTAssertNil(host["NSPrivacyAccessedAPICategoryDiskSpace"])
    let plugins = try XCTUnwrap(Bundle.main.builtInPlugInsURL)
    let share = try reasons(in: XCTUnwrap(Bundle(url: plugins.appendingPathComponent("KeeCoShare.appex"))))
    for manifest in [host, share] {
      XCTAssertEqual(manifest["NSPrivacyAccessedAPICategoryFileTimestamp"], ["C617.1", "3B52.1"])
    }
  }

  func testHomeChangesRequireAllSubmissionsAndReadbacks() throws {
    typealias Failure = KeeDeviceData.Failure
    for stop in 0...4 {
      var writes = [Int]()
      do {
        try KeeDeviceHome.apply(count: 2) { phase, index, reply in
          if phase == .write {
            guard index != stop else { throw Failure.refused("target_changed") }
            writes.append(index)
            reply(true)
          } else { reply(index + 2 != stop) }
        }
        XCTAssertEqual(stop, 4)
      } catch Failure.refused(let code) {
        XCTAssertLessThan(stop, 4)
        XCTAssertEqual(code, stop == 0 ? "target_changed" : "write_unverified")
      }
      XCTAssertEqual(writes, Array(0..<min(stop, 2)))
    }
    for failed in 0...1 {
      var writes = [Int]()
      XCTAssertThrowsError(try KeeDeviceHome.apply(count: 2) { phase, index, reply in
        XCTAssertEqual(phase, .write)
        writes.append(index)
        reply(index != failed)
      }) { error in
        guard case Failure.refused("write_unverified") = error else { return XCTFail("Expected an uncertain commit") }
      }
      XCTAssertEqual(writes, Array(0...failed))
    }
  }

  func testPagedReadConfirmationExplainsTheWholeQuery() throws {
    let first = try KeeDeviceData("contacts.read", ["limit": 10, "name": "Sample"])
    XCTAssertTrue(first.scope.contains("Sample") && first.scope.contains("电话") && first.scope.contains("本次任务"))
    XCTAssertEqual(first.scope, try KeeDeviceData("contacts.read", ["limit": 10, "name": "Sample", "cursor": "10"]).scope)
    let photo = try KeeDeviceData("photo.fetch", ["ref": "sample"])
    XCTAssertFalse(photo.scope.contains("本次任务") || photo.scope.contains("sample"))
    let details = try KeeDeviceData("photos.read", ["kind": "photo", "limit": 5])
    XCTAssertEqual(details.review.action, "允许本次查询")
    XCTAssertFalse(details.scope.contains("地点"))
    XCTAssertTrue(details.scope.contains("另行确认"))
    XCTAssertFalse(details.scope.contains("翻页") || details.scope.contains("100"))
  }

  func testSelectionOnlyReleasesTheChosenNumberAndRenderedVideo() throws {
    let contact = try XCTUnwrap(KeeDeviceFacilities.selectedNumber(String(repeating: "🌱", count: 300), "+1 (202) 555-0143"))
    XCTAssertEqual(Set(contact.keys), ["name", "phoneNumber"])
    XCTAssertEqual(contact["name"]?.utf16.count, 500)
    XCTAssertEqual(contact["phoneNumber"], "+1 (202) 555-0143")
    XCTAssertNil(KeeDeviceFacilities.selectedNumber(nil, " \n"))
    XCTAssertNil(KeeDeviceFacilities.selectedNumber(nil, String(repeating: "2", count: 101)))
    XCTAssertEqual(KeeDeviceData.videoIndex(adjusted: false, resources: [.video]), 0)
    XCTAssertEqual(KeeDeviceData.videoIndex(adjusted: true, resources: [.video, .adjustmentData, .fullSizeVideo]), 2)
    XCTAssertEqual(KeeDeviceData.videoIndex(adjusted: true, resources: [.fullSizeVideo, .video]), 0)
    XCTAssertNil(KeeDeviceData.videoIndex(adjusted: true, resources: [.video, .adjustmentBaseVideo]))
    XCTAssertNil(KeeDeviceData.videoIndex(adjusted: true, resources: [.fullSizeVideo, .fullSizeVideo]))
    XCTAssertNil(KeeDeviceData.videoIndex(adjusted: false, resources: [.video, .adjustmentData]))
  }

  func testRecordUpdatesRequireSpecificFieldsAndNativeReview() throws {
    XCTAssertEqual(KeeDeviceData.contactAccess(.denied), .refused)
    XCTAssertEqual(KeeDeviceData.contactAccess(.notDetermined), .undetermined)
    XCTAssertEqual(KeeDeviceData.contactAccess(.authorized), .granted)
    if #available(iOS 18.0, *) { XCTAssertEqual(KeeDeviceData.contactAccess(.limited), .granted) }
    let id = "unresolved"
    for input: [String: Any] in [
      ["ref": id], ["ref": id, "title": " "], ["ref": id, "title": "A", "allDay": true],
      ["ref": id, "startAt": "2029-01-01T00:00:00Z"],
      ["ref": id, "startAt": "2029-01-01T01:00:00Z", "endAt": "2029-01-01T00:00:00Z"],
      ["ref": id, "startAt": "2029-01-01T01:00:00Z", "endAt": "2029-01-01T02:00:00Z", "startMs": 1]
    ] { XCTAssertThrowsError(try KeeDeviceData("event.update", input)) }
    for input: [String: Any] in [
      ["ref": id], ["ref": id, "phoneNumbers": ["111"]], ["ref": id, "addPhoneNumber": true],
      ["ref": id, "organization": "A", "name": "Changed"], ["ref": id, "addEmailAddress": "bad"]
    ] { XCTAssertThrowsError(try KeeDeviceData("contact.update", input)) }
    for (action, input) in [("contact.update", ["ref": id, "organization": "A"]), ("event.update", ["ref": id, "title": "A"])] {
      XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: action, payload: input, envelope: ["approved": true]))
      XCTAssertThrowsError(try KeeDeviceUpdate(action, input).save())
    }
  }

  #if targetEnvironment(simulator) && KEECO_NATIVE_TEST_HOST
  func testContactDeletionRequiresSameReviewedCardAndLiveWrite() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["SIMULATOR_DEVICE_NAME"]?.hasPrefix("KeeCo-Native-") == true &&
      KeeDeviceData.contactAccess(CNContactStore.authorizationStatus(for: .contacts)) == .granted,
      "Requires a disposable simulator with contact access")
    let store = CNContactStore()
    let name = "KeeCo-" + UUID().uuidString.prefix(8)
    let add = try KeeDeviceData("contact.create", ["name": name, "phoneNumbers": ["+12025550147"]])
    XCTAssertThrowsError(try add.perform { false })
    XCTAssertTrue(try store.unifiedContacts(matching: CNContact.predicateForContacts(matchingName: String(name)),
      keysToFetch: KeeDeviceData.contactKeys).isEmpty)
    let id = try XCTUnwrap(try add.perform()["ref"] as? String)
    func lookup() throws -> [CNContact] { try KeeDeviceUpdate.rawContacts(store, id: id, keys: KeeDeviceData.contactKeys) }
    defer {
      if let card = try? lookup().first?.mutableCopy() as? CNMutableContact {
        let cleanup = CNSaveRequest(); cleanup.delete(card); try? store.execute(cleanup)
      }
    }
    let stale = try KeeDeviceUpdate("contact.delete", ["ref": id])
    XCTAssertThrowsError(try stale.save())
    XCTAssertTrue(try stale.prepare().message.contains("+12025550147"))
    let changed = try XCTUnwrap(try lookup().first?.mutableCopy() as? CNMutableContact)
    changed.emailAddresses = [CNLabeledValue(label: CNLabelWork, value: "new@example.invalid" as NSString)]
    let change = CNSaveRequest(); change.update(changed); try store.execute(change)
    XCTAssertThrowsError(try stale.save()) { error in
      guard case KeeDeviceData.Failure.refused("target_changed") = error else { return XCTFail("\(error)") }
    }
    let current = try KeeDeviceUpdate("contact.delete", ["ref": id])
    XCTAssertTrue(try current.prepare().message.contains("new@example.invalid"))
    XCTAssertThrowsError(try current.save { false })
    XCTAssertEqual(try lookup().count, 1)
    _ = try current.prepare()
    XCTAssertEqual(try current.save(), id)
    XCTAssertTrue(try lookup().isEmpty)
  }

  /// PhotoKit confirms deletions interactively. Run only on a disposable simulator, which
  /// must be removed after this test so no image or Recently Deleted entry survives.
  @MainActor func testPhotoLibraryRoundTripOnDisposableSimulator() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["SIMULATOR_DEVICE_NAME"]?.hasPrefix("KeeCo-Native-") == true,
      "Requires a disposable KeeCo-Native- simulator")
    // On iOS 26.5 the simulator can still report .notDetermined after a simctl grant.
    // Require the actual PhotoKit decision on this disposable simulator.
    for level in [PHAccessLevel.readWrite, .addOnly] {
      if PHPhotoLibrary.authorizationStatus(for: level) == .notDetermined {
        PHPhotoLibrary.requestAuthorization(for: level) { _ in }
        XCTAssertTrue(spinMainLoop(until: { PHPhotoLibrary.authorizationStatus(for: level) != .notDetermined }, timeout: 120))
      }
      try XCTSkipUnless(PHPhotoLibrary.authorizationStatus(for: level) == .authorized, "Requires Photos permission")
    }
    let (container, root) = try makeContainer(label: "photo-lifecycle")
    let owned = adoptRuntime(container: container, root: root, keychain: makeAcceptanceKeychain(root: root))
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    let host = try XCTUnwrap(box.ownedWindow?.rootViewController)
    _ = observeAuthenticatedWorkspace(web)
    func call(_ operation: String, _ payload: [String: Any]) throws -> [String: Any] {
      let reply = try bridgeRequest(web, envelope: envelope(operation: operation, payload: payload, minor: 15))
      guard case .result(let value) = reply, let result = value["result"] as? [String: Any] else {
        XCTFail("\(operation) failed")
        throw PreparationError.observationTimedOut
      }
      return result
    }
    func perform(_ action: String, _ input: [String: Any]) throws -> [String: Any] {
      let id = try XCTUnwrap(try call("device.start", ["action": action, "input": input])["id"] as? String, action)
      defer { _ = try? call("device.cancel", ["id": id]) }
      XCTAssertTrue(spinMainLoop(until: {
        guard let dialog = host.presentedViewController, !dialog.isBeingPresented, dialog.viewIfLoaded?.window != nil else { return false }
        return (dialog as? KeePhotoConfirm)?.previewReady ?? (dialog is KeeDeviceConfirm)
      }, timeout: 10), action)
      if action == "photo.fetch" || action == "photo.save", let window = box.ownedWindow {
        let snapshot = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
          window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        let attachment = XCTAttachment(image: snapshot)
        attachment.name = action + " review"
        attachment.lifetime = .keepAlways
        self.add(attachment)
      }
      if let preview = host.presentedViewController as? KeePhotoConfirm {
        XCTAssertEqual(action, "photo.fetch")
        preview.settle(true)
      } else {
        let dialog = try XCTUnwrap(host.presentedViewController as? KeeDeviceConfirm)
        dialog.accept.sendActions(for: .touchUpInside)
      }
      var result: [String: Any] = [:]
      XCTAssertTrue(spinMainLoop(until: {
        result = (try? call("device.poll", ["id": id])) ?? [:]
        return result["status"] as? String != "pending"
      }, timeout: 10), action)
      XCTAssertEqual(result["status"] as? String, "completed", "\(action) \(result["code"] ?? "")")
      return result
    }
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    let dimensions = CGSize(width: 87, height: 63)
    let image = UIGraphicsImageRenderer(size: dimensions, format: format).pngData { context in
      UIColor.systemGreen.setFill()
      context.fill(CGRect(origin: .zero, size: dimensions))
    }
    let upload = try call("attachment.begin", ["name": "fixture.png", "mediaType": "image/png", "sizeBytes": image.count])
    let uploadID = try XCTUnwrap(upload["uploadId"] as? String)
    _ = try call("attachment.append", ["uploadId": uploadID, "offset": 0, "data": image.base64EncodedString()])
    let file = try XCTUnwrap(try call("attachment.commit", ["uploadId": uploadID])["id"] as? String)
    let before = PHAsset.fetchAssets(with: .image, options: nil).count
    _ = try perform("photo.save", ["attachmentId": file])
    XCTAssertTrue(spinMainLoop(until: { PHAsset.fetchAssets(with: .image, options: nil).count == before + 1 }, timeout: 6))
    let photos = try perform("photos.read", ["kind": "photo", "limit": 10])
    let saved = try XCTUnwrap((photos["records"] as? [[String: Any]])?.first {
      $0["width"] as? Int == 87 && $0["height"] as? Int == 63
    })
    let ref = try XCTUnwrap(saved["ref"] as? String)
    XCTAssertEqual(PHAsset.fetchAssets(withLocalIdentifiers: [ref], options: nil).count, 0)
    let fetched = try perform("photo.fetch", ["ref": ref])
    XCTAssertNotNil(fetched["attachmentId"] as? String)
  }

  @MainActor func testNativeAttachmentMenuInConversation() throws {
    let (container, root) = try makeContainer(label: "attachment-menu")
    let owned = adoptRuntime(container: container, root: root, keychain: makeAcceptanceKeychain(root: root))
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    let window = try XCTUnwrap(box.ownedWindow)
    _ = observeAuthenticatedWorkspace(web)
    dismissPersonalWelcome(web)
    func request(_ operation: String, _ payload: [String: Any]) throws -> [String: Any] {
      let reply = try bridgeRequest(web, envelope: envelope(operation: operation, payload: payload, minor: 15))
      guard case .result(let value) = reply, let result = value["result"] as? [String: Any] else {
        XCTFail("\(operation) failed")
        throw PreparationError.observationTimedOut
      }
      return result
    }
    let actions = try XCTUnwrap(try request("device.describe", [:])["actions"] as? [String])
    let session = try XCTUnwrap(try request("session.create", ["title": "项目例会"])["sessionId"] as? String)
    _ = evaluateJSONObject(web, """
      (() => {
        history.pushState({}, '', '/session/' + \(jsLiteral(session)));
        window.dispatchEvent(new PopStateEvent('popstate'));
        return '{}';
      })()
      """)
    window.endEditing(true)
    var buttons: [String: Bool] = [:]
    XCTAssertTrue(spinMainLoop(until: {
      let result = self.evaluateJSONObject(web, """
        (() => {
          const visible = item => item && item.getClientRects().length && !item.closest('[aria-hidden=true]');
          const welcome = document.querySelector('.personal-welcome .welcome-bar button[aria-label="关闭"]');
          if (visible(welcome)) { welcome.click(); return '{}'; }
          const sidebar = document.querySelector('.workspace-mobile-sidebar[aria-hidden=false] button[aria-label="收起导航"]');
          if (visible(sidebar)) { sidebar.click(); return '{}'; }
          if (!location.pathname.startsWith('/session/')) return '{}';
          const alert = document.querySelector('.keeco-composer-alert');
          if (visible(alert) && alert.textContent.includes('尚未设置默认模型')) {
            alert.querySelector('button[aria-label="关闭错误提示"]')?.click();
            return '{}';
          }
          const options = [...document.querySelectorAll('.keeco-composer-add-label')].filter(visible);
          if (!options.length) {
            const plus = [...document.querySelectorAll('button[aria-label="打开扩展菜单"]')].find(visible);
            if (plus && plus.getAttribute('aria-expanded') !== 'true') plus.click();
            return '{}';
          }
          return JSON.stringify({
            buttons: Object.fromEntries(options.map(label => [label.firstElementChild.textContent.trim(), !label.closest('button').disabled])),
            settled: !document.getAnimations().some(a => a.playState === 'running' && a.effect?.getComputedTiming().iterations !== Infinity)
          });
        })()
        """)
      buttons = result?["buttons"] as? [String: Bool] ?? [:]
      return result?["settled"] as? Bool == true && buttons["照片"] == true && buttons["文件"] == true
    }, timeout: 15), "\(buttons)")
    let snapshot = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
      window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
    }
    let attachment = XCTAttachment(image: snapshot)
    attachment.name = "Attachment menu"
    attachment.lifetime = .keepAlways
    add(attachment)
    for (label, action) in [("相机", "camera.capture"), ("录像", "camera.capture"), ("照片", "media.pick"),
      ("文件", "file.pick"), ("录音", "audio.record"), ("录屏", "screen.record"), ("扫描为 PDF", "document.scan")] {
      XCTAssertEqual(buttons[label], actions.contains(action) ? true : nil, label)
    }
    XCTAssertNil(window.rootViewController?.presentedViewController)
  }

  @MainActor func testTrustedReviewSheetsOnDisposableSimulator() throws {
    guard #available(iOS 17, *),
      ProcessInfo.processInfo.environment["SIMULATOR_DEVICE_NAME"]?.hasPrefix("KeeCo-Native-") == true,
      EKEventStore.authorizationStatus(for: .event) == .fullAccess, CNContactStore.authorizationStatus(for: .contacts) == .authorized else {
      throw XCTSkip("Requires a disposable KeeCo-Native- simulator with calendar and contacts access")
    }
    let (container, root) = try makeContainer(label: "edit-review")
    let owned = adoptRuntime(container: container, root: root, keychain: makeAcceptanceKeychain(root: root))
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    let window = try XCTUnwrap(box.ownedWindow)
    _ = observeAuthenticatedWorkspace(web)
    XCTAssertTrue(spinMainLoop(until: {
      self.evaluateJSONObject(web, """
        (() => {
          const welcome = document.querySelector('.personal-welcome .welcome-bar button[aria-label="关闭"]');
          if (welcome?.getClientRects().length) {
            welcome.click();
            return '{}';
          }
          const navigation = document.querySelector('button[aria-label="收起导航"]');
          if (navigation?.getBoundingClientRect().right > 0) {
            navigation.click();
          }
          return JSON.stringify({ready: !!document.querySelector('.mobile-home-composer textarea, .agent-composer__input')});
        })()
        """)?["ready"] as? Bool == true
    }, timeout: 10))
    window.endEditing(true)
    func call(_ operation: String, _ payload: [String: Any]) throws -> [String: Any] {
      let reply = try bridgeRequest(web, envelope: envelope(operation: operation, payload: payload, minor: 15))
      guard case .result(let value) = reply, let result = value["result"] as? [String: Any] else {
        XCTFail("\(operation) returned \(reply)")
        throw PreparationError.observationTimedOut
      }
      return result
    }
    func review(_ action: String, _ input: [String: Any], _ expected: [String], cancel: Bool = false) throws -> String? {
      let id = try XCTUnwrap(try call("device.start", ["action": action, "input": input])["id"] as? String)
      defer { _ = try? call("device.cancel", ["id": id]) }
      XCTAssertTrue(spinMainLoop(until: {
        guard let dialog = window.rootViewController?.presentedViewController as? KeeDeviceConfirm else { return false }
        return !dialog.isBeingPresented && dialog.viewIfLoaded?.window != nil
      }, timeout: 8), action)
      let dialog = try XCTUnwrap(window.rootViewController?.presentedViewController as? KeeDeviceConfirm)
      XCTAssertEqual(try call("device.poll", ["id": id])["status"] as? String, "pending")
      XCTAssertEqual(dialog.accept.configuration?.title, action == "contact.delete" ? "删除联系人" : "保存修改")
      XCTAssertLessThan(dialog.cancel.frame.maxX, dialog.accept.frame.minX)
      XCTAssertGreaterThan(dialog.accept.frame.width, dialog.cancel.frame.width)
      for text in expected { XCTAssertTrue(dialog.message.contains(text), text) }
      let snapshot = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
        window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
      }
      let attachment = XCTAttachment(image: snapshot)
      attachment.name = action + " review"
      attachment.lifetime = .keepAlways
      self.add(attachment)
      (cancel ? dialog.cancel : dialog.accept).sendActions(for: .touchUpInside)
      var result: [String: Any] = [:]
      XCTAssertTrue(spinMainLoop(until: {
        result = (try? call("device.poll", ["id": id])) ?? [:]
        return result["status"] as? String != "pending"
      }, timeout: 8))
      XCTAssertEqual(result["status"] as? String, cancel ? "cancelled" : "completed", action + " " + (result["code"] as? String ?? ""))
      return result["ref"] as? String
    }

    let events = KeeDeviceData.events, calendar = Calendar.current
    let tomorrow = try XCTUnwrap(calendar.date(byAdding: .day, value: 1, to: Date()))
    let start = try XCTUnwrap(calendar.date(bySettingHour: 10, minute: 0, second: 0, of: tomorrow))
    let later = start.addingTimeInterval(4 * 3600)
    let item = EKEvent(eventStore: events)
    item.calendar = try XCTUnwrap(events.defaultCalendarForNewEvents)
    item.title = "项目例会"
    item.startDate = start
    item.endDate = start.addingTimeInterval(3600)
    try events.save(item, span: .thisEvent)
    defer { try? events.remove(item, span: .thisEvent) }
    let iso = ISO8601DateFormatter()
    let moved = try XCTUnwrap(try review("event.update", ["ref": KeeDeviceData.eventRef(item), "startAt": iso.string(from: later),
      "endAt": iso.string(from: later.addingTimeInterval(3600))], ["项目例会", "10:00", "11:00", "14:00", "15:00"]))
    XCTAssertEqual(KeeDeviceData.event(moved)?.item.startDate, later)

    let store = CNContactStore()
    let person = CNMutableContact()
    person.givenName = "林晴"
    person.organizationName = "春禾设计"
    person.phoneNumbers = [CNLabeledValue(label: CNLabelWork, value: CNPhoneNumber(stringValue: "+12025550143"))]
    let save = CNSaveRequest()
    save.add(person, toContainerWithIdentifier: nil)
    try store.execute(save)
    defer {
      let remove = CNSaveRequest()
      remove.delete(person)
      try? store.execute(remove)
    }
    let details = ["林晴", "春禾设计", "+12025550143", "lin@example.com"]
    let updated = try XCTUnwrap(try review("contact.update", ["ref": person.identifier, "addEmailAddress": "lin@example.com"], details))
    XCTAssertNil(try review("contact.delete", ["ref": updated], details + ["本机"], cancel: true))
    let result = try store.unifiedContact(withIdentifier: updated, keysToFetch: KeeDeviceData.contactKeys)
    XCTAssertEqual(result.phoneNumbers.first?.label, CNLabelWork)
    XCTAssertEqual(result.emailAddresses.first?.value as String?, "lin@example.com")
  }

  @MainActor func testNativeRecordLifecycle() throws {
    guard #available(iOS 17, *), EKEventStore.authorizationStatus(for: .event) == .fullAccess,
      EKEventStore.authorizationStatus(for: .reminder) == .fullAccess,
      CNContactStore.authorizationStatus(for: .contacts) == .authorized else {
      throw XCTSkip("Grant the isolated simulator test host calendar, reminders and contacts access")
    }
    let events = KeeDeviceData.events
    let store = CNContactStore()
    let probe = "KeeCo-" + UUID().uuidString.prefix(8)
    let bridge = KeeDeviceFacilities()
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let window = try XCTUnwrap(scene.windows.first { $0.isKeyWindow })
    let host = try XCTUnwrap(window.rootViewController)
    func call(_ key: String, _ input: [String: Any]) throws -> Any {
      let raw = String(decoding: try JSONSerialization.data(withJSONObject: input), as: UTF8.self)
      let object = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(bridge.call(key, raw).utf8)) as? [String: Any])
      return try XCTUnwrap(object["value"], key)
    }
    func perform(_ action: String, _ input: [String: Any], showing: [String] = [], expected: String? = nil,
      approved: Bool = false, beforeAccept: (() throws -> Void)? = nil) throws -> [String: Any] {
      let id = try XCTUnwrap(try call("start", ["action": action, "input": input, "approved": approved, "accountScope": probe]) as? Int)
      defer { _ = try? call("release", ["id": id]) }
      var result: [String: Any] = [:]
      var accepted = false
      var failure: Error?
      XCTAssertTrue(spinMainLoop(until: {
        if !accepted, let dialog = host.presentedViewController as? KeeDeviceConfirm, !dialog.isBeingPresented, dialog.viewIfLoaded?.window != nil {
          accepted = true
          for text in showing { XCTAssertTrue(dialog.message.contains(text), action + " " + text) }
          do { try beforeAccept?() } catch { failure = error; return true }
          dialog.accept.sendActions(for: .touchUpInside)
        }
        result = (try? call("poll", ["id": id]) as? [String: Any]) ?? [:]
        return result["status"] as? String != "pending"
      }, timeout: 12), action)
      if let failure { throw failure }
      XCTAssertEqual(result["status"] as? String, expected == nil ? "completed" : "failed", "\(action) \(result["code"] ?? "")")
      XCTAssertEqual(result["code"] as? String, expected, action)
      XCTAssertEqual(accepted, !showing.isEmpty, action)
      return result
    }
    _ = try perform("notifications.read", [:], approved: true)
    let start = Date(timeIntervalSince1970: floor(Date().timeIntervalSince1970 / 60) * 60 + 7200)
    let end = start.addingTimeInterval(3600)
    let initial: [String: Any] = ["startMs": start.timeIntervalSince1970 * 1000, "endMs": end.timeIntervalSince1970 * 1000,
      "title": probe, "location": "会议室 A", "notes": "初稿"]
    let eventRef = try XCTUnwrap(try perform("event.create", initial, showing: [probe, "会议室 A"])["ref"] as? String)
    let predicate = events.predicateForEvents(withStart: start.addingTimeInterval(-10), end: end.addingTimeInterval(3600), calendars: nil)
    func event() -> EKEvent? { events.events(matching: predicate).first { $0.title?.hasPrefix(probe) == true } }
    defer { if let item = event() { try? events.remove(item, span: .thisEvent) } }
    let later = start.addingTimeInterval(600), until = end.addingTimeInterval(600), iso = ISO8601DateFormatter()
    let updatedTitle = probe + " 复核"
    let update: [String: Any] = ["ref": eventRef, "startAt": iso.string(from: later), "endAt": iso.string(from: until),
      "startMs": later.timeIntervalSince1970 * 1000, "endMs": until.timeIntervalSince1970 * 1000, "title": updatedTitle,
      "location": "会议室 B", "notes": "定稿"]
    let changed = try perform("event.update", update, showing: [probe, updatedTitle, "会议室 A", "会议室 B", "初稿", "定稿"], approved: true)
    let newRef = try XCTUnwrap(changed["ref"] as? String)
    XCTAssertNotEqual(eventRef, newRef)
    XCTAssertEqual(event()?.title, updatedTitle)
    XCTAssertEqual(event()?.location, "会议室 B")
    XCTAssertEqual(event()?.notes, "定稿")
    XCTAssertEqual(event()?.startDate, later)
    let found = try perform("calendar.read", ["startMs": initial["startMs"]!, "endMs": initial["endMs"]!, "limit": 50],
      showing: ["日程标题"])
    XCTAssertTrue((found["records"] as? [[String: Any]])?.contains { $0["ref"] as? String == newRef } == true)
    _ = try perform("event.update", ["ref": eventRef, "notes": "Old ref"], expected: "data_unavailable")
    _ = try perform("event.update", ["ref": newRef, "title": "No"], showing: [updatedTitle, "No"], expected: "target_changed") {
      let item = try XCTUnwrap(event())
      item.notes = "Concurrent edit"
      try events.save(item, span: .thisEvent)
    }
    XCTAssertEqual(event()?.title, updatedTitle)
    XCTAssertEqual(event()?.notes, "Concurrent edit")
    let series = try XCTUnwrap(event())
    series.addRecurrenceRule(EKRecurrenceRule(recurrenceWith: .daily, interval: 1, end: EKRecurrenceEnd(occurrenceCount: 2)))
    try events.save(series, span: .futureEvents)
    defer { try? events.remove(series, span: .futureEvents) }
    _ = try perform("event.update", ["ref": KeeDeviceData.eventRef(series), "title": "No"], expected: "data_unavailable")

    let phone = "+12025550142", other = "+12025550143"
    let created = try perform("contact.create", ["name": probe, "organization": "原单位", "phoneNumbers": [phone],
      "emailAddresses": ["a@example.invalid"]], showing: [probe, "原单位"])
    let contactRef = try XCTUnwrap(created["ref"] as? String)
    func person() throws -> CNContact { try store.unifiedContact(withIdentifier: contactRef, keysToFetch: KeeDeviceData.contactKeys) }
    defer {
      if let raw = try? person(), let contact = raw.mutableCopy() as? CNMutableContact {
        let removal = CNSaveRequest()
        removal.delete(contact)
        try? store.execute(removal)
      }
    }
    let revised = try perform("contact.update", ["ref": contactRef, "organization": "新单位", "addPhoneNumber": other,
      "addEmailAddress": "b@example.invalid"], showing: [probe, "原单位", "新单位", phone, other, "a@example.invalid", "b@example.invalid"], approved: true)
    XCTAssertEqual(revised["ref"] as? String, contactRef)
    let personNow = try person()
    XCTAssertEqual(personNow.organizationName, "新单位")
    XCTAssertEqual(personNow.phoneNumbers.map { $0.value.stringValue }, [phone, other])
    XCTAssertEqual(personNow.phoneNumbers.first?.label, CNLabelPhoneNumberMobile)
    XCTAssertEqual(personNow.emailAddresses.map { $0.value as String }, ["a@example.invalid", "b@example.invalid"])
    let people = try perform("contacts.read", ["name": probe, "limit": 5], showing: [probe])
    XCTAssertEqual((people["records"] as? [[String: Any]])?.first?["organization"] as? String, "新单位")
    _ = try perform("contact.update", ["ref": contactRef, "addPhoneNumber": "+1 (202) 555-0142"], expected: "data_unavailable")
    _ = try perform("contact.update", ["ref": contactRef, "addEmailAddress": "A@example.invalid"], expected: "data_unavailable")
    _ = try perform("contact.update", ["ref": contactRef, "organization": ""], showing: ["清空"], expected: "target_changed") {
      let item = try XCTUnwrap(try person().mutableCopy() as? CNMutableContact)
      item.organizationName = "并发修改"
      let change = CNSaveRequest()
      change.update(item)
      try store.execute(change)
    }
    XCTAssertEqual(try person().organizationName, "并发修改")

    let reminder = try perform("reminder.create", ["title": probe, "notes": "待复核"], showing: [probe, "待复核"])
    let reminderID = try XCTUnwrap(reminder["ref"] as? String)
    let saved = try XCTUnwrap(events.calendarItem(withIdentifier: reminderID) as? EKReminder)
    defer { try? events.remove(saved, commit: true) }
    let reminders = try perform("reminders.read", ["limit": 50], showing: ["到期时间"])
    XCTAssertTrue((reminders["records"] as? [[String: Any]])?.contains { $0["ref"] as? String == reminderID } == true)
    _ = try perform("reminder.complete", ["ref": reminderID], showing: [probe])
    XCTAssertTrue((events.calendarItem(withIdentifier: reminderID) as? EKReminder)?.isCompleted == true)
  }
  #endif

  func testPhotoCountDoesNotGrantPagedAccess() throws {
    let count = try KeeDeviceData("photos.read", ["countOnly": true, "kind": "photo"])
    XCTAssertTrue(count.title.contains("照片数量") && count.scope.contains("只返回数量"))
    XCTAssertEqual(count.review.action, "允许统计")
    XCTAssertFalse(count.scope.contains("继续读取") || count.scope.contains("相簿") || count.scope.contains("地点"))
    let report = try KeeDeviceData("photos.read", ["countOnly": true, "includeAlbums": true])
    XCTAssertTrue(report.title.contains("相簿") && report.scope.contains("名称") && report.scope.contains("100"))
    XCTAssertFalse(report.scope.contains("继续读取") || report.scope.contains("地点") || report.scope.contains("includeAlbums"))
    XCTAssertThrowsError(try KeeDeviceData("photos.read", ["includeAlbums": true, "limit": 1]))
    XCTAssertThrowsError(try KeeDeviceData("photos.read", ["includeAlbums": true, "countOnly": true, "album": "other"]))
    XCTAssertThrowsError(try KeeDeviceData("photos.read", ["includeAlbums": 1, "countOnly": true]))
    XCTAssertThrowsError(try KeeDeviceData("photos.read", ["countOnly": true, "limit": 1, "cursor": "1"]))
    XCTAssertThrowsError(try KeeDeviceData("photos.read", ["countOnly": 1, "limit": 1]))
    XCTAssertThrowsError(try KeeDeviceData("photos.read", ["countOnly": "true", "limit": 1]))
  }

  #if targetEnvironment(simulator)
  func testPhotoBreakdownUsesLibraryFilters() throws {
    guard PHPhotoLibrary.authorizationStatus(for: .readWrite) == .authorized else {
      throw XCTSkip("Requires a simulator with Photos permission")
    }
    let images = PHAsset.fetchAssets(with: .image, options: nil).count
    let clips = PHAsset.fetchAssets(with: .video, options: nil).count
    for kind in ["photo", "video", "all"] {
      var input: [String: Any] = ["countOnly": true, "includeAlbums": true]
      if kind != "all" { input["kind"] = kind }
      let summary = try KeeDeviceData("photos.read", input).perform()
      let photos = kind == "video" ? 0 : images, videos = kind == "photo" ? 0 : clips
      XCTAssertEqual(summary["photoCount"] as? Int, photos)
      XCTAssertEqual(summary["videoCount"] as? Int, videos)
      XCTAssertEqual(summary["totalCount"] as? Int, photos + videos)
      XCTAssertEqual((summary["records"] as? [[String: Any]])?.count, 0)
      XCTAssertNil(summary["cursor"])
      let albums = try XCTUnwrap(summary["albums"] as? [[String: Any]])
      XCTAssertLessThanOrEqual(albums.count, 100)
      if photos + videos > 0 { XCTAssertFalse(albums.isEmpty) }
      for album in albums {
        XCTAssertEqual(Set(album.keys), ["title", "count"])
        XCTAssertLessThanOrEqual(try XCTUnwrap(album["count"] as? Int), photos + videos)
      }
      input["startMs"] = 4_102_444_799_000.0
      input["endMs"] = 4_102_444_800_000.0
      let empty = try KeeDeviceData("photos.read", input).perform()
      XCTAssertEqual(empty["totalCount"] as? Int, 0)
      XCTAssertEqual((empty["albums"] as? [[String: Any]])?.count, 0)
    }
  }
  #endif

  func testFolderReadCannotFinishAfterRevocation() throws {
    let files = FileManager.default
    let folder = files.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try files.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? files.removeItem(at: folder) }
    try Data("sample".utf8).write(to: folder.appendingPathComponent("sample.txt"))
    let folders = KeeDeviceFolders(owner: try XCTUnwrap(KeeDeviceSchedule.scope(UUID().uuidString)), until: Int64.max)
    let ref = try XCTUnwrap(try folders.grant(folder)["ref"] as? String)
    defer { try? folders.revoke(ref) }
    let fetch = try KeeDeviceLibrary("folder.fetch", ["ref": ref, "path": "sample.txt"], folders: folders)
    XCTAssertEqual(try fetch.file(6).0, Data("sample".utf8))
    XCTAssertThrowsError(try fetch.file(5))
    XCTAssertThrowsError(try folders.open(ref, "sample.txt") { _, url in
      let bytes = try Data(contentsOf: url)
      try folders.revoke(ref)
      return bytes
    })
    XCTAssertNil(folders.name(ref))
    XCTAssertThrowsError(try fetch.file(6))
  }

  func testFolderReviewAllowsReadableUUIDNamesOnly() throws {
    let files = FileManager.default
    let directory = "项目-" + UUID().uuidString
    let folder = files.temporaryDirectory.appendingPathComponent(directory)
    try files.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? files.removeItem(at: folder) }
    let id = UUID().uuidString, file = "报告-\(id).pdf"
    try Data("sample".utf8).write(to: folder.appendingPathComponent(file))
    let folders = KeeDeviceFolders(owner: try XCTUnwrap(KeeDeviceSchedule.scope(UUID().uuidString)), until: .max)
    let ref = try XCTUnwrap(try folders.grant(folder)["ref"] as? String)
    defer { try? folders.revoke(ref) }
    func fetch(_ path: String) throws -> KeeDeviceLibrary {
      try KeeDeviceLibrary("folder.fetch", ["ref": ref, "path": path], folders: folders)
    }
    let review = try fetch(file)
    XCTAssertTrue(review.available)
    XCTAssertEqual(review.review.summary, directory + "/" + file)
    XCTAssertEqual(try review.file(6).0, Data("sample".utf8))
    XCTAssertNil(KeeDeviceData.reviewName(file))
    for invalid in [id, id + ".pdf", id + "/file", ref, "报告-\(ref).pdf", String(repeating: "f", count: 32),
      "../outside", "/etc", "a//b", "a\\b", "换行\n.pdf", "隐藏\u{202e}fdp", "分隔\u{2028}符"] {
      XCTAssertFalse(try fetch(invalid).available, invalid)
    }
  }

  #if targetEnvironment(simulator) && KEECO_NATIVE_TEST_HOST
  func testConfirmedWritesFoldersAndAccessStates() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["SIMULATOR_DEVICE_NAME"]?.hasPrefix("KeeCo-Native-") == true)
    let events = EKEventStore(), contacts = CNContactStore()
    var calendarGranted = EKEventStore.authorizationStatus(for: .event) == .authorized
    var remindersGranted = EKEventStore.authorizationStatus(for: .reminder) == .authorized
    if #available(iOS 17.0, *) {
      calendarGranted = EKEventStore.authorizationStatus(for: .event) == .fullAccess
      remindersGranted = EKEventStore.authorizationStatus(for: .reminder) == .fullAccess
    }
    guard calendarGranted, remindersGranted, CNContactStore.authorizationStatus(for: .contacts) == .authorized,
      PHPhotoLibrary.authorizationStatus(for: .readWrite) == .authorized, PHAsset.fetchAssets(with: .image, options: nil).count > 0,
      PHAsset.fetchAssets(with: .video, options: nil).count > 0, MPMediaLibrary.authorizationStatus() == .authorized,
      CLLocationManager().authorizationStatus == .authorizedWhenInUse else {
      throw XCTSkip("Grant calendar, contacts, photos, reminders, location and media-library to the test host with xcrun simctl privacy, set a simulated location, and add an image and a video with xcrun simctl addmedia")
    }
    let (container, root) = try makeContainer(label: "device-writes")
    let owned = adoptRuntime(container: container, root: root, keychain: makeAcceptanceKeychain(root: root))
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    _ = observeAuthenticatedWorkspace(web)
    let window = try XCTUnwrap(box.ownedWindow)
    func call(_ operation: String, _ payload: [String: Any] = [:]) throws -> [String: Any] {
      let reply = try bridgeRequest(web, envelope: envelope(operation: operation, payload: payload, minor: 15))
      guard case .result(let value) = reply, let result = value["result"] as? [String: Any] else {
        XCTFail("\(operation) returned \(reply)")
        throw PreparationError.observationTimedOut
      }
      return result
    }
    func accept(_ shown: inout String) throws {
      XCTAssertTrue(spinMainLoop(until: { window.rootViewController?.presentedViewController != nil }, timeout: 10))
      if let preview = window.rootViewController?.presentedViewController as? KeePhotoConfirm {
        XCTAssertTrue(spinMainLoop(until: { preview.previewReady }, timeout: 10))
        preview.settle(true)
        return
      }
      let alert = try XCTUnwrap(window.rootViewController?.presentedViewController as? KeeDeviceConfirm)
      shown = (alert.title ?? "") + "\n" + alert.message
      alert.accept.sendActions(for: .touchUpInside)
    }
    func settled(_ id: String) throws -> [String: Any] {
      var result: [String: Any] = [:]
      XCTAssertTrue(spinMainLoop(until: { result = (try? call("device.poll", ["id": id])) ?? [:]; return result["status"] as? String != "pending" }, timeout: 20))
      _ = try call("device.cancel", ["id": id])
      return result
    }
    /// The person accepts the confirmation; `shown` is what it told them.
    func confirmed(_ action: String, _ input: [String: Any], _ shown: inout String) throws -> [String: Any] {
      let id = try XCTUnwrap(try call("device.start", ["action": action, "input": input])["id"] as? String)
      try accept(&shown)
      return try settled(id)
    }
    /// Nothing is shown: the result arrives without the person being asked.
    func unasked(_ action: String, _ input: [String: Any]) throws -> [String: Any] {
      let id = try XCTUnwrap(try call("device.start", ["action": action, "input": input])["id"] as? String)
      let result = try settled(id)
      XCTAssertNil(window.rootViewController?.presentedViewController)
      return result
    }
    var shown = ""
    let probe = "KeeCoProbe" + UUID().uuidString.prefix(8)

    let offered = try XCTUnwrap(try call("device.describe")["actions"] as? [String])
    for action in ["albums.read", "calendars.read", "event.create", "event.delete", "contact.create", "contact.delete", "reminder.complete", "steps.read", "music.read",
      "folder.grant", "folders.read", "folder.list", "folder.fetch", "folder.revoke", "settings.read", "settings.set", "access.read", "access.request"] {
      XCTAssertTrue(offered.contains(action), action)
    }
    for action in ["usage.read", "mms.read", "bluetooth.read", "code.copy", "settings.open", "sms.read", "calls.read", "systemNotifications.read"] {
      XCTAssertFalse(offered.contains(action), action)
    }

    // Permission states are read without asking the system or the person.
    let access = try XCTUnwrap((try unasked("access.read", [:])["data"] as? [String: Any])?["access"] as? [[String: Any]])
    let states = Dictionary(uniqueKeysWithValues: access.map { ($0["permission"] as? String ?? "", $0["state"] as? String ?? "") })
    XCTAssertEqual(states["calendar"], "granted"); XCTAssertEqual(states["contacts"], "granted")
    XCTAssertEqual(states["photos"], "granted"); XCTAssertEqual(states["reminders"], "granted")
    XCTAssertEqual(states["motion"], CMPedometerAvailable() ? states["motion"] : "unavailable")
    XCTAssertNil(states["sms"])
    XCTAssertEqual(try call("device.start", ["action": "access.request", "input": ["permission": "sms"]])["code"] as? String, "device_unavailable")

    let lists = try XCTUnwrap(try confirmed("calendars.read", ["limit": 100], &shown)["records"] as? [[String: Any]])
    let target = try XCTUnwrap(events.defaultCalendarForNewEvents)
    XCTAssertEqual(lists.first { $0["ref"] as? String == target.calendarIdentifier }?["title"] as? String, target.title)

    let made = try confirmed("event.create", ["startAt": "2026-10-29T10:00:00Z", "endAt": "2026-10-29T11:00:00Z", "title": probe, "location": "Room 1"], &shown)
    XCTAssertTrue(shown.contains(probe) && shown.contains("Room 1"))
    let eventRef = try XCTUnwrap(made["ref"] as? String)
    let day = events.predicateForEvents(withStart: Date(timeIntervalSince1970: 1_793_268_000), end: Date(timeIntervalSince1970: 1_793_275_200), calendars: nil)
    XCTAssertEqual(events.events(matching: day).filter { $0.title == probe }.count, 1)
    defer { for event in events.events(matching: day) where event.title == probe { try? events.remove(event, span: .thisEvent) } }
    // The person's own choice of calendars bounds a read below anything the caller asks for.
    let window31: [String: Any] = ["startMs": 1_793_268_000_000.0, "endMs": 1_793_275_200_000.0, "limit": 100]
    XCTAssertEqual((try KeeDeviceData("calendar.read", window31.merging(["calendars": ["no-such-calendar"]]) { $1 }).perform()["records"] as? [[String: Any]])?.count, 0)
    XCTAssertEqual((try KeeDeviceData("calendar.read", window31.merging(["calendars": [target.calendarIdentifier]]) { $1 }).perform()["records"] as? [[String: Any]])?
      .filter { $0["ref"] as? String == eventRef }.count, 1)
    XCTAssertEqual(try confirmed("event.delete", ["ref": eventRef], &shown)["status"] as? String, "completed")
    XCTAssertTrue(shown.contains(probe), shown)
    events.refreshSourcesIfNecessary()
    XCTAssertTrue(spinMainLoop(until: { events.events(matching: day).allSatisfy { $0.title != probe } }, timeout: 10))
    XCTAssertEqual(try unasked("event.delete", ["ref": eventRef])["code"] as? String, "data_unavailable")

    let person = try confirmed("contact.create", ["name": probe, "organization": "KeeCo", "phoneNumbers": ["+86 138 0013 8001"], "emailAddresses": ["probe@example.com"]], &shown)
    let contactRef = try XCTUnwrap(person["ref"] as? String)
    let keys = [CNContactGivenNameKey, CNContactPhoneNumbersKey, CNContactEmailAddressesKey] as [CNKeyDescriptor]
    defer {
      if let left = try? contacts.unifiedContact(withIdentifier: contactRef, keysToFetch: keys), let copy = left.mutableCopy() as? CNMutableContact {
        let remove = CNSaveRequest(); remove.delete(copy); try? contacts.execute(remove)
      }
    }
    let stored = try contacts.unifiedContact(withIdentifier: contactRef, keysToFetch: keys)
    XCTAssertEqual(stored.givenName, probe)
    XCTAssertEqual(stored.phoneNumbers.first?.value.stringValue, "+86 138 0013 8001")
    XCTAssertEqual(stored.emailAddresses.first?.value as String?, "probe@example.com")
    XCTAssertEqual(try confirmed("contact.delete", ["ref": contactRef], &shown)["status"] as? String, "completed")
    XCTAssertTrue(shown.contains(probe), shown)
    XCTAssertNil(try? contacts.unifiedContact(withIdentifier: contactRef, keysToFetch: keys))

    let reminderRef = try XCTUnwrap(try confirmed("reminder.create", ["title": probe], &shown)["ref"] as? String)
    defer { if let reminder = events.calendarItem(withIdentifier: reminderRef) as? EKReminder { try? events.remove(reminder, commit: true) } }
    XCTAssertEqual(try confirmed("reminder.complete", ["ref": reminderRef], &shown)["status"] as? String, "completed")
    XCTAssertTrue(shown.contains(probe), shown)
    events.refreshSourcesIfNecessary()
    XCTAssertTrue(spinMainLoop(until: { (events.calendarItem(withIdentifier: reminderRef) as? EKReminder)?.isCompleted == true }, timeout: 10))

    // A first-page card cannot approve an arbitrary cursor.
    let direct = KeeDeviceFacilities()
    defer { _ = direct.call("close", "{}") }
    func native(_ operation: String, _ input: [String: Any]) throws -> Any? {
      let reply = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(direct.call(operation, String(data: try JSONSerialization.data(withJSONObject: input), encoding: .utf8)!).utf8)) as? [String: Any])
      XCTAssertNil(reply["error"])
      return reply["value"]
    }
    let approved = try XCTUnwrap(try native("start", ["action": "reminder.create", "input": ["title": probe + " approved"], "approved": true]) as? Int)
    var written: [String: Any] = [:]
    XCTAssertTrue(spinMainLoop(until: { written = (try? native("poll", ["id": approved]) as? [String: Any]) ?? [:]; return written["status"] as? String == "completed" }, timeout: 10))
    XCTAssertNil(window.rootViewController?.presentedViewController)
    let approvedRef = try XCTUnwrap(written["ref"] as? String)
    events.refreshSourcesIfNecessary()
    if let reminder = events.calendarItem(withIdentifier: approvedRef) as? EKReminder { try? events.remove(reminder, commit: true) }
    let asked = try XCTUnwrap(try native("start", ["action": "contacts.read", "input": ["limit": 1, "cursor": "1"], "approved": true]) as? Int)
    XCTAssertTrue(spinMainLoop(until: { window.rootViewController?.presentedViewController is KeeDeviceConfirm }, timeout: 10))
    XCTAssertEqual(try native("release", ["id": asked]) as? String, "pending")
    XCTAssertTrue(spinMainLoop(until: { window.rootViewController?.presentedViewController == nil }, timeout: 10))

    let albums = try XCTUnwrap(try confirmed("albums.read", ["limit": 100], &shown)["records"] as? [[String: Any]])
    let album = try XCTUnwrap(albums.first { ($0["count"] as? Int ?? 0) > 0 })
    let albumRef = try XCTUnwrap(album["ref"] as? String)
    let albumCount = try XCTUnwrap(album["count"] as? Int)
    let inAlbum = try confirmed("photos.read", ["album": albumRef, "limit": 100], &shown)
    XCTAssertEqual((inAlbum["records"] as? [[String: Any]])?.count, min(100, albumCount))
    XCTAssertEqual(inAlbum["totalCount"] as? Int, albumCount)
    let counted = try confirmed("photos.read", ["album": albumRef, "countOnly": true], &shown)
    XCTAssertTrue(shown.contains("只返回数量") && !shown.contains(albumRef))
    XCTAssertEqual(counted["totalCount"] as? Int, albumCount)
    XCTAssertEqual((counted["records"] as? [[String: Any]])?.count, 0)
    XCTAssertNil(counted["cursor"])
    let photoCount = try KeeDeviceData("photos.read", ["kind": "photo", "countOnly": true, "limit": 1]).perform()
    XCTAssertEqual(photoCount["totalCount"] as? Int, PHAsset.fetchAssets(with: .image, options: nil).count)
    let stills = try XCTUnwrap(try confirmed("photos.read", ["kind": "photo", "limit": 100], &shown)["records"] as? [[String: Any]])
    XCTAssertTrue(!stills.isEmpty && stills.allSatisfy { $0["kind"] as? String == "photo" && $0["durationSeconds"] == nil })
    let clips = try XCTUnwrap(try confirmed("photos.read", ["kind": "video", "limit": 100], &shown)["records"] as? [[String: Any]])
    XCTAssertTrue((stills + clips).allSatisfy { $0["latitude"] == nil && $0["longitude"] == nil })
    let clip = try XCTUnwrap(clips.first)
    XCTAssertEqual(clip["kind"] as? String, "video")
    XCTAssertNotNil(clip["durationSeconds"] as? Int)
    let fetched = try confirmed("photo.fetch", ["ref": try XCTUnwrap(clip["ref"] as? String)], &shown)
    XCTAssertEqual(fetched["status"] as? String, "completed")
    XCTAssertNotNil(fetched["attachmentId"] as? String)

    let device = try XCTUnwrap(try unasked("status.read", [:])["data"] as? [String: Any])
    XCTAssertTrue(Set(device.keys).isDisjoint(with: ["storageTotalBytes", "storageFreeBytes", "audioOutput"]))

    let settingKeys = ["display.brightness", "display.dark-mode", "power.battery-saver"]
    let settings = try XCTUnwrap((try unasked("settings.read", ["keys": settingKeys])["data"] as? [String: Any])?["settings"] as? [[String: Any]])
    XCTAssertEqual(settings.map { $0["key"] as? String }, settingKeys)
    XCTAssertNotNil(settings[0]["value"] as? Int); XCTAssertNotNil(settings[1]["value"] as? Bool)
    let before = try XCTUnwrap(settings[0]["value"] as? Int)
    let changed = try XCTUnwrap(try confirmed("settings.set", ["key": "display.brightness", "value": before == 30 ? 60 : 30], &shown)["data"] as? [String: Any])
    XCTAssertTrue(shown.contains("屏幕亮度"), shown)
    XCTAssertEqual(changed["previous"] as? Int, before)
    XCTAssertEqual(changed["current"] as? Int, Int((UIScreen.main.brightness * 100).rounded()))
    UIScreen.main.brightness = CGFloat(before) / 100
    XCTAssertEqual(try call("device.start", ["action": "settings.set", "input": ["key": "network.wifi", "value": true]])["code"] as? String, "device_unavailable")
    XCTAssertEqual(try confirmed("settings.set", ["key": "display.brightness", "value": 1], &shown)["status"] as? String, "completed")
    UIScreen.main.brightness = CGFloat(before) / 100

    // Step counting does not exist on a simulator, which is known before the person is asked.
    if !CMPedometerAvailable() {
      XCTAssertEqual(try unasked("steps.read", ["startAt": "2026-10-28T10:00:00Z", "endAt": "2026-10-29T10:00:00Z"])["code"] as? String, "data_unavailable")
    }
    let songs = try confirmed("music.read", ["query": "probe", "limit": 10], &shown)
    XCTAssertTrue(shown.contains("probe"), shown)
    XCTAssertEqual(songs["status"] as? String, "completed")
    XCTAssertNotNil(songs["records"] as? [[String: Any]])

    // A coarse fix is all an approximate scope asks the system for.
    let coarse = try KeeDeviceSystem("location.read", ["approximate": true])
    XCTAssertTrue(coarse.scope.contains("大致"))
    var position: [String: Any]?
    DispatchQueue.global().async { let found = try? coarse.perform()["data"] as? [String: Any]; DispatchQueue.main.async { position = found ?? [:] } }
    XCTAssertTrue(spinMainLoop(until: { position != nil }, timeout: 30))
    XCTAssertEqual(try XCTUnwrap(position?["latitude"] as? Double), 31.2304, accuracy: 0.05)
    for axis in ["latitude", "longitude"] {
      let value = try XCTUnwrap(position?[axis] as? Double)
      XCTAssertEqual(value, (value * 100).rounded() / 100)
    }
    XCTAssertGreaterThanOrEqual(try XCTUnwrap(position?["accuracyMeters"] as? Double), 1000)
  }
  #endif

  func testLimitedAccessOnlyAdvertisesAnAvailableSystemPicker() {
    for key in KeeDeviceAccess.permissions {
      for state in ["denied", "granted", "not-determined", "unavailable", "limited"] {
        let row = KeeDeviceAccess.summary(key, state: state)
        var expected = key == "photos"
        if #available(iOS 18, *), key == "contacts" { expected = true }
        if expected && state == "limited" { XCTAssertEqual(row["canSelect"] as? Bool, true, key) }
        else { XCTAssertNil(row["canSelect"], key) }
      }
    }
    let photo = KeeDeviceData.selectionLease("photos")
    let contact = KeeDeviceData.selectionLease("contacts")
    KeeDeviceData.invalidateSelection("photos")
    XCTAssertFalse(photo())
    XCTAssertTrue(contact())
    let replacement = KeeDeviceData.selectionLease("photos")
    KeeDeviceData.invalidateSelection("contacts")
    XCTAssertFalse(contact())
    XCTAssertTrue(replacement())
    XCTAssertFalse(photo())
  }

  func testAddOnlyAccessSummariesNeverImplyReadPermissions() {
    func check(_ access: KeeAddAccess, _ state: String, _ extra: [String: Any] = [:]) {
      let expected: [String: Any] = ["permission": access.permission, "state": state]
      XCTAssertEqual(access.summary as NSDictionary, expected.merging(extra) { $1 } as NSDictionary)
    }
    check(KeeAddAccess(readWrite: .notDetermined, addOnly: .notDetermined), "not-determined", ["canRequestMinimum": true])
    check(KeeAddAccess(readWrite: .notDetermined, addOnly: .denied), "not-determined")
    check(KeeAddAccess(readWrite: .denied, addOnly: .notDetermined), "denied")
    check(KeeAddAccess(readWrite: .restricted, addOnly: .restricted), "unavailable")
    for status: PHAuthorizationStatus in [.denied, .notDetermined] {
      check(KeeAddAccess(readWrite: status, addOnly: .authorized), "limited", ["limitedTo": "add"])
    }
    check(KeeAddAccess(readWrite: .limited, addOnly: .authorized), "limited", ["canSelect": true])
    check(KeeAddAccess(readWrite: .authorized, addOnly: .authorized), "granted")
    check(KeeAddAccess(calendar: .denied), "denied")
    check(KeeAddAccess(calendar: .restricted), "unavailable")
    if #available(iOS 17, *) {
      check(KeeAddAccess(calendar: .notDetermined), "not-determined", ["canRequestMinimum": true])
      check(KeeAddAccess(calendar: .writeOnly), "limited", ["limitedTo": "add"])
      check(KeeAddAccess(calendar: .fullAccess), "granted")
    } else {
      check(KeeAddAccess(calendar: .notDetermined), "not-determined")
      XCTAssertFalse(KeeAddAccess.supports("calendar"))
    }
  }

  @MainActor func testLimitedAccessRequiresPersonalActionAndNeverPromptsForFullAccess() throws {
    let bridge = KeeDeviceFacilities()
    defer { _ = bridge.call("close", "{}") }
    func call(_ operation: String, _ payload: [String: Any]) throws -> Any? {
      let raw = String(decoding: try JSONSerialization.data(withJSONObject: payload), as: UTF8.self)
      let object = try JSONSerialization.jsonObject(with: Data(bridge.call(operation, raw).utf8)) as? [String: Any]
      return object?["value"]
    }
    let capabilities = try XCTUnwrap(call("describe", [:]) as? [String: Any])
    XCTAssertTrue((capabilities["actions"] as? [String])?.contains("access.select") == true)
    XCTAssertTrue((capabilities["actions"] as? [String])?.contains("access.minimum") == true)
    let request: [String: Any] = ["action": "access.select", "input": ["permission": "photos"], "personal": true, "accountScope": "test-owner"]
    let minimum = request.merging(["action": "access.minimum"]) { $1 }
    XCTAssertNil(try call("start", minimum.merging(["input": ["permission": "contacts"]]) { $1 }))
    for patch: [String: Any] in [
      ["personal": false], ["personal": 1], ["accountScope": ""], ["approved": true],
      ["input": ["permission": "photos", "canSelect": true]], ["input": ["permission": "calendar", "read": true]],
      ["input": ["permission": "contacts", "identifier": "untrusted"]]
    ] {
      XCTAssertNil(try call("start", request.merging(patch) { $1 }))
      XCTAssertNil(try call("start", minimum.merging(patch) { $1 }))
    }
    XCTAssertNil(try call("start", request.merging(["input": ["permission": "calendar"]]) { $1 }))
    for key in ["personal", "accountScope", "input"] {
      XCTAssertNil(try call("start", request.filter { $0.key != key }))
      XCTAssertNil(try call("start", minimum.filter { $0.key != key }))
    }
    for key in ["photos", "calendar"] where KeeAddAccess.supports(key) {
      let previous = try XCTUnwrap(KeeAddAccess.current(key))
      let item = minimum.merging(["input": ["permission": key]]) { $1 }
      let id = try XCTUnwrap(call("start", item) as? Int)
      XCTAssertNil(try call("start", item))
      XCTAssertNil(try call("start", request))
      if !previous.canRequest {
        var response: [String: Any]?
        XCTAssertTrue(spinMainLoop(until: {
          response = try? call("poll", ["id": id]) as? [String: Any]
          return response?["status"] as? String != "pending"
        }, timeout: 4))
        XCTAssertEqual(response?["code"] as? String, "permission_denied")
      }
      // Never show a real permission prompt as part of the routine tests.
      _ = try call("release", ["id": id])
      XCTAssertEqual(KeeAddAccess.current(key)?.summary as NSDictionary?, previous.summary as NSDictionary)
    }
    for key in ["photos", "contacts"] where KeeLimitedAccess.supports(key) {
      let previous = KeeDeviceAccess.state(key, location: nil)
      let item = request.merging(["input": ["permission": key]]) { $1 }
      let id = try XCTUnwrap(call("start", item) as? Int)
      XCTAssertNil(try call("start", item))
      if previous == "limited" {
        // A synchronously released operation must not leave a picker scheduled for the next main run loop.
        XCTAssertEqual(try call("release", ["id": id]) as? String, "cancelled")
      } else {
        var response: [String: Any]?
        XCTAssertTrue(spinMainLoop(until: {
          response = try? call("poll", ["id": id]) as? [String: Any]
          return response?["status"] as? String != "pending"
        }, timeout: 4))
        XCTAssertEqual(response?["code"] as? String, "permission_denied")
        _ = try call("release", ["id": id])
      }
      XCTAssertEqual(KeeDeviceAccess.state(key, location: nil), previous)
    }
  }

  func testSystemReadScopesBeforeLookupAndPublication() throws {
    let date = Date(timeIntervalSince1970: 1900000000)
    let coordinates = CLLocationCoordinate2D(latitude: -31.234567, longitude: 121.476212)
    func sample(_ accuracy: Double) -> CLLocation {
      CLLocation(coordinate: coordinates, altitude: 12, horizontalAccuracy: accuracy, verticalAccuracy: 2, timestamp: date)
    }
    let precise = sample(5)
    XCTAssertTrue(KeeDeviceSystem.scopedLocation(precise, approximate: false) === precise)
    let rounded = try XCTUnwrap(KeeDeviceSystem.scopedLocation(precise, approximate: true))
    XCTAssertEqual(rounded.coordinate.latitude, -31.23)
    XCTAssertEqual(rounded.coordinate.longitude, 121.48)
    XCTAssertEqual(rounded.timestamp, date)
    XCTAssertEqual(rounded.horizontalAccuracy, 1000)
    XCTAssertLessThan(rounded.verticalAccuracy, 0)
    XCTAssertEqual(rounded.altitude, 0)
    XCTAssertEqual(KeeDeviceSystem.scopedLocation(sample(4500), approximate: true)?.horizontalAccuracy, 4500)
    XCTAssertNil(KeeDeviceSystem.scopedLocation(sample(-1), approximate: true))
    for picker in ["media.pick", "contact.pick"] { XCTAssertNil(KeeDeviceData.readGrant(picker)) }
    let empty = try KeeDeviceData("calendar.read", ["calendars": [String](), "limit": 10, "startMs": 1000.0, "endMs": 2000.0])
    XCTAssertTrue(empty.emptyCalendarScope)
    XCTAssertTrue(try (empty.perform()["records"] as? [[String: Any]])?.isEmpty == true)
    XCTAssertFalse(try KeeDeviceData("calendars.read", ["limit": 10]).emptyCalendarScope)
  }

  #if targetEnvironment(simulator)
  func testMusicStatusThroughPersonalBridgeOnIsolatedSimulator() throws {
    guard MPMediaLibrary.authorizationStatus() == .authorized else { throw XCTSkip("Grant media-library access on the isolated simulator") }
    let (container, root) = try makeContainer(label: "music-player")
    let owned = adoptRuntime(container: container, root: root, keychain: makeAcceptanceKeychain(root: root))
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    _ = observeAuthenticatedWorkspace(web)
    dismissPersonalWelcome(web)
    let window = try XCTUnwrap(box.ownedWindow)
    _ = evaluateJSONObject(web, "document.querySelector('button[aria-label=\"收起导航\"]')?.click(); '{}'")
    func call(_ operation: String, _ payload: [String: Any] = [:]) throws -> [String: Any] {
      let reply = try bridgeRequest(web, envelope: envelope(operation: operation, payload: payload, minor: 15))
      guard case .result(let value) = reply, let result = value["result"] as? [String: Any] else {
        XCTFail("\(operation) returned \(reply)")
        throw PreparationError.observationTimedOut
      }
      return result
    }
    let actions = try XCTUnwrap(try call("device.describe")["actions"] as? [String])
    XCTAssertTrue(actions.contains("music.status") && actions.contains("music.control"))
    XCTAssertFalse(actions.contains("nfc.read"))
    _ = evaluateJSONObject(web, """
      history.pushState({}, '', '/market/plugins?plugin=%40keeco%2Fplugins%2Fios-music');
      dispatchEvent(new PopStateEvent('popstate')); '{}'
      """)
    let install = "document.querySelector('.mobile-plugin-state button')"
    let confirm = "[...document.querySelectorAll('button')].find(item=>item.textContent.replaceAll(' ', '').match(/^(确认安装|确认启用|confirminstall|confirmenable|enable)$/i))"
    for lookup in [install, confirm] {
      XCTAssertTrue(spinMainLoop(until: {
        self.evaluateJSONObject(web, """
          (()=>{const button=\(lookup); return JSON.stringify({ready:!!button&&!button.disabled})})()
          """)?["ready"] as? Bool == true
      }, timeout: 12))
      _ = evaluateJSONObject(web, "\(lookup)?.click(); '{}'")
    }
    XCTAssertTrue(spinMainLoop(until: {
      self.evaluateJSONObject(web, """
        JSON.stringify({ready:!!document.querySelector('a[href*="panel=settings"]')})
        """)?["ready"] as? Bool == true
    }, timeout: 15))
    // Enabling refreshes the plugin's permission summary in a separate job.
    _ = spinMainLoop(until: { false }, timeout: 1.2)
    func capture(_ name: String) {
      let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in window.drawHierarchy(in: window.bounds, afterScreenUpdates: true) }
      let shot = XCTAttachment(image: image)
      shot.name = name
      shot.lifetime = .keepAlways
      add(shot)
    }
    for accept in [false, true] {
      let id = try XCTUnwrap(try call("device.start", ["action": "music.status", "input": [:]])["id"] as? String)
      defer { _ = try? call("device.cancel", ["id": id]) }
      guard spinMainLoop(until: { window.rootViewController?.presentedViewController?.isBeingPresented == false }, timeout: 8) else {
        let result = try call("device.poll", ["id": id])
        return XCTFail("No review. Status \(result["status"] as? String ?? "-") code \(result["code"] as? String ?? "-")")
      }
      let dialog = try XCTUnwrap(window.rootViewController?.presentedViewController as? KeeDeviceConfirm)
      XCTAssertTrue(dialog.message.contains("只返回播放状态"))
      if accept { capture("MusicStatus") }
      (accept ? dialog.accept : dialog.cancel).sendActions(for: .touchUpInside)
      var result = [String: Any]()
      XCTAssertTrue(spinMainLoop(until: {
        result = (try? call("device.poll", ["id": id])) ?? [:]
        return result["status"] as? String != "pending"
      }, timeout: 10))
      XCTAssertEqual(result["status"] as? String, accept ? "completed" : "cancelled")
      if !accept { XCTAssertNil(result["data"]); continue }
      let data = try XCTUnwrap(result["data"] as? [String: Any])
      XCTAssertEqual(Set(data.keys), ["state"])
      let state = try XCTUnwrap(data["state"] as? String)
      XCTAssertTrue(["playing", "paused", "stopped", "other", "unknown"].contains(state))
      XCTAssertEqual(state, KeeMusicPlayback.State(MPMusicPlayerController.systemMusicPlayer.playbackState).rawValue)
      let reading = XCTAttachment(string: state)
      reading.name = "PlaybackState"
      reading.lifetime = .keepAlways
      add(reading)
    }
    if MPMusicPlayerController.systemMusicPlayer.nowPlayingItem == nil {
      let id = try XCTUnwrap(try call("device.start", ["action": "music.control", "input": ["command": "next"]])["id"] as? String)
      defer { _ = try? call("device.cancel", ["id": id]) }
      var result = [String: Any]()
      XCTAssertTrue(spinMainLoop(until: {
        result = (try? call("device.poll", ["id": id])) ?? [:]
        return result["status"] as? String != "pending"
      }, timeout: 10))
      XCTAssertEqual(result["status"] as? String, "failed")
      XCTAssertEqual(result["code"] as? String, "data_unavailable")
      XCTAssertNil(result["data"])
    }
    // A simulator has no Music catalog. Show the production review with
    // synthetic local metadata, cancel it and never issue a playback command.
    let host = try XCTUnwrap(window.rootViewController)
    let next = try KeeDeviceLibrary("music.control", ["command": "next"])
    let command = try XCTUnwrap(next.playback?.command)
    var accepted: Bool?
    let preview = KeeDeviceConfirm(next.title, command.review(song: "早春 · 示例曲目", selected: false)) { accepted = $0 }
    host.present(preview, animated: true)
    XCTAssertTrue(spinMainLoop(until: { host.presentedViewController === preview && !preview.isBeingPresented }, timeout: 10))
    capture("MusicNextSample")
    preview.cancel.sendActions(for: .touchUpInside)
    XCTAssertTrue(spinMainLoop(until: { accepted == false && host.presentedViewController == nil }, timeout: 10))
  }

  func testChooseEventTargetThroughPersonalBridge() throws {
    guard #available(iOS 17.0, *), EKEventStore.authorizationStatus(for: .event) == .fullAccess,
      EKEventStore.authorizationStatus(for: .reminder) == .fullAccess else { throw XCTSkip("Grant calendar and reminder access to the isolated simulator") }
    let (container, root) = try makeContainer(label: "calendar-selection")
    let owned = adoptRuntime(container: container, root: root, keychain: makeAcceptanceKeychain(root: root))
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    _ = observeAuthenticatedWorkspace(web)
    dismissPersonalWelcome(web)
    let window = try XCTUnwrap(box.ownedWindow)
    let store = KeeDeviceData.events
    _ = evaluateJSONObject(web, "document.querySelector('button[aria-label=\"收起导航\"]')?.click(); '{}'")
    func call(_ operation: String, _ payload: [String: Any]) throws -> [String: Any] {
      let reply = try bridgeRequest(web, envelope: envelope(operation: operation, payload: payload, minor: 15))
      guard case .result(let value) = reply, let result = value["result"] as? [String: Any] else {
        XCTFail("\(operation) returned \(reply)")
        throw PreparationError.observationTimedOut
      }
      return result
    }
    for (entity, allDay) in [(EKEntityType.event, false), (.event, true), (.reminder, false)] {
      let event = entity == .event
      let normal = event ? store.defaultCalendarForNewEvents : store.defaultCalendarForNewReminders()
      let source = try XCTUnwrap(normal?.source)
      guard source.sourceType == .local else { throw XCTSkip("Synthetic local calendars only") }
      let calendar = EKCalendar(for: entity, eventStore: store)
      calendar.source = source
      calendar.title = allDay ? "出差" : event ? "工作" : "家庭"
      try store.saveCalendar(calendar, commit: true)
      defer { try? store.removeCalendar(calendar, commit: true) }
      let iso = ISO8601DateFormatter()
      let tomorrow = try XCTUnwrap(Calendar.current.date(byAdding: .day, value: 1, to: Date()))
      let start = try XCTUnwrap(Calendar.current.date(bySettingHour: event ? 14 : 9, minute: 0, second: 0, of: tomorrow))
      let input: [String: Any]
      if allDay {
        input = ["title": "客户现场调研", "startAt": "2030-06-10T00:00:00+14:00", "endAt": "2030-06-11T00:00:00+14:00",
          "allDay": true, "chooseOnDevice": true, "location": "研发中心", "notes": "核对交付时间"]
      } else {
        input = event ? ["title": "项目例会", "startAt": iso.string(from: start),
          "endAt": iso.string(from: start.addingTimeInterval(3600)), "chooseOnDevice": true] :
          ["title": "喝水", "dueAt": iso.string(from: start), "chooseOnDevice": true]
      }
      let id = try XCTUnwrap(try call("device.start", ["action": event ? "event.create" : "reminder.create", "input": input])["id"] as? String)
      defer { _ = try? call("device.cancel", ["id": id]) }
      XCTAssertTrue(spinMainLoop(until: { window.rootViewController?.presentedViewController?.isBeingPresented == false }, timeout: 10))
      let dialog = try XCTUnwrap(window.rootViewController?.presentedViewController as? KeeDeviceConfirm)
      XCTAssertFalse(dialog.accept.isEnabled)
      dialog.choose(try XCTUnwrap(dialog.plan?.choices.first { $0.id == calendar.calendarIdentifier }))
      if allDay {
        XCTAssertEqual(dialog.plan?.allowsRepeat, false)
        XCTAssertTrue(dialog.message.contains("6月10日"))
        XCTAssertFalse(dialog.message.contains("6月11日"))
      } else { dialog.repeatEvery(event ? .weekly : .daily) }
      window.layoutIfNeeded()
      let screenshot = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in window.drawHierarchy(in: window.bounds, afterScreenUpdates: true) }
      let capture = XCTAttachment(image: screenshot)
      capture.name = allDay ? "SelectedAllDay" : event ? "SelectedEvent" : "SelectedReminder"
      capture.lifetime = .keepAlways
      add(capture)
      dialog.accept.sendActions(for: .touchUpInside)
      var result = [String: Any]()
      XCTAssertTrue(spinMainLoop(until: {
        result = (try? call("device.poll", ["id": id])) ?? [:]
        return result["status"] as? String != "pending"
      }, timeout: 15))
      XCTAssertEqual(result["status"] as? String, "completed", "\(result)")
      let ref = try XCTUnwrap(result["ref"] as? String)
      let saved = try XCTUnwrap(store.calendarItem(withIdentifier: String(ref.prefix { $0 != "|" })))
      XCTAssertEqual(saved.calendar.calendarIdentifier, calendar.calendarIdentifier)
      if allDay {
        let appointment = try XCTUnwrap(saved as? EKEvent)
        let gregorian = Calendar(identifier: .gregorian)
        XCTAssertTrue(appointment.isAllDay)
        XCTAssertFalse(appointment.hasRecurrenceRules)
        XCTAssertEqual(appointment.startDate, gregorian.date(from: DateComponents(year: 2030, month: 6, day: 10)))
        XCTAssertEqual(KeeCalendarPlan.exclusiveEnd(of: appointment), gregorian.date(from: DateComponents(year: 2030, month: 6, day: 11)))
      } else { XCTAssertEqual(saved.recurrenceRules?.first?.recurrenceEnd?.occurrenceCount, event ? 4 : 7) }
    }
  }
  #endif

  func testAccountScopedFolderBridge() throws {
    let (container, root) = try makeContainer(label: "folder-bridge")
    let owned = adoptRuntime(container: container, root: root, keychain: makeAcceptanceKeychain(root: root))
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    _ = observeAuthenticatedWorkspace(web)
    let window = try XCTUnwrap(box.ownedWindow)
    func call(_ operation: String, _ payload: [String: Any] = [:]) throws -> [String: Any] {
      let reply = try bridgeRequest(web, envelope: envelope(operation: operation, payload: payload, minor: 15))
      guard case .result(let value) = reply, let result = value["result"] as? [String: Any] else {
        XCTFail("\(operation) returned \(reply)")
        throw PreparationError.observationTimedOut
      }
      return result
    }
    func accept(_ shown: inout String) throws {
      XCTAssertTrue(spinMainLoop(until: { window.rootViewController?.presentedViewController != nil }, timeout: 10))
      let alert = try XCTUnwrap(window.rootViewController?.presentedViewController as? KeeDeviceConfirm)
      shown = (alert.title ?? "") + "\n" + alert.message
      alert.accept.sendActions(for: .touchUpInside)
    }
    func settled(_ id: String) throws -> [String: Any] {
      var result: [String: Any] = [:]
      XCTAssertTrue(spinMainLoop(until: { result = (try? call("device.poll", ["id": id])) ?? [:]; return result["status"] as? String != "pending" }, timeout: 20))
      _ = try call("device.cancel", ["id": id])
      return result
    }
    func confirmed(_ action: String, _ input: [String: Any], _ shown: inout String) throws -> [String: Any] {
      let id = try XCTUnwrap(try call("device.start", ["action": action, "input": input])["id"] as? String)
      try accept(&shown)
      return try settled(id)
    }
    func unasked(_ action: String, _ input: [String: Any]) throws -> [String: Any] {
      let id = try XCTUnwrap(try call("device.start", ["action": action, "input": input])["id"] as? String)
      let result = try settled(id)
      XCTAssertNil(window.rootViewController?.presentedViewController)
      return result
    }
    var shown = ""
    let probe = "KeeCoProbe" + UUID().uuidString.prefix(8)

    // A granted folder is the whole reach: nothing a link points at outside it is listed or fetched.
    let files = FileManager.default
    let outside = files.temporaryDirectory.appendingPathComponent(probe + "-outside"), folder = files.temporaryDirectory.appendingPathComponent(probe)
    try files.createDirectory(at: folder.appendingPathComponent("inner"), withIntermediateDirectories: true)
    try files.createDirectory(at: outside, withIntermediateDirectories: true)
    defer { try? files.removeItem(at: folder); try? files.removeItem(at: outside) }
    try Data("granted".utf8).write(to: folder.appendingPathComponent("a.txt"))
    try Data("nested".utf8).write(to: folder.appendingPathComponent("inner/b.txt"))
    try Data("secret".utf8).write(to: outside.appendingPathComponent("secret.txt"))
    try files.createSymbolicLink(at: folder.appendingPathComponent("escape"), withDestinationURL: outside)
    try files.createSymbolicLink(at: folder.appendingPathComponent("leak.txt"), withDestinationURL: outside.appendingPathComponent("secret.txt"))
    let selecting = try XCTUnwrap(try call("device.start", ["action": "folder.grant", "input": [:]])["id"] as? String)
    XCTAssertTrue(spinMainLoop(until: { window.rootViewController?.presentedViewController?.isBeingPresented == false }, timeout: 10))
    let picker = try XCTUnwrap(window.rootViewController?.presentedViewController as? UIDocumentPickerViewController)
    picker.delegate?.documentPicker?(picker, didPickDocumentsAt: [folder])
    picker.dismiss(animated: false)
    let grant = try XCTUnwrap(try settled(selecting)["data"] as? [String: Any])
    XCTAssertTrue(spinMainLoop(until: { window.rootViewController?.presentedViewController == nil }, timeout: 10))
    let folderRef = try XCTUnwrap(grant["ref"] as? String)
    let granted = try XCTUnwrap(try unasked("folders.read", ["limit": 100])["records"] as? [[String: Any]])
    XCTAssertEqual(granted.first { $0["ref"] as? String == folderRef }?["name"] as? String, String(probe))
    let top = try XCTUnwrap(try confirmed("folder.list", ["ref": folderRef, "limit": 100], &shown)["records"] as? [[String: Any]])
    XCTAssertEqual(top.compactMap { $0["name"] as? String }, ["a.txt", "inner"])
    XCTAssertTrue(shown.contains(probe), shown)
    XCTAssertEqual(top.first { $0["name"] as? String == "a.txt" }?["kind"] as? String, "file")
    XCTAssertEqual(top.first { $0["name"] as? String == "a.txt" }?["sizeBytes"] as? Int, 7)
    XCTAssertEqual(top.first { $0["name"] as? String == "inner" }?["kind"] as? String, "folder")
    let inner = try XCTUnwrap(try confirmed("folder.list", ["ref": folderRef, "path": "inner", "limit": 100], &shown)["records"] as? [[String: Any]])
    XCTAssertEqual(inner.map { $0["path"] as? String }, ["inner/b.txt"])
    XCTAssertEqual(try confirmed("folder.list", ["ref": folderRef, "path": "escape", "limit": 100], &shown)["code"] as? String, "folder_unavailable")
    let file = try confirmed("folder.fetch", ["ref": folderRef, "path": "inner/b.txt"], &shown)
    XCTAssertTrue(shown.contains("inner/b.txt"), shown)
    XCTAssertNotNil(file["attachmentId"] as? String)
    XCTAssertEqual(try confirmed("folder.fetch", ["ref": folderRef, "path": "leak.txt"], &shown)["status"] as? String, "failed")
    XCTAssertEqual(try confirmed("folder.fetch", ["ref": folderRef, "path": "escape/secret.txt"], &shown)["status"] as? String, "failed")
    XCTAssertEqual(try unasked("folder.revoke", ["ref": folderRef])["status"] as? String, "completed")
    XCTAssertNil((try unasked("folders.read", ["limit": 100])["records"] as? [[String: Any]])?.first { $0["ref"] as? String == folderRef })
    XCTAssertEqual(try unasked("folder.list", ["ref": folderRef, "limit": 100])["code"] as? String, "folder_unavailable")

    // Choosing a folder is the system picker's own step.
    let picking = try XCTUnwrap(try call("device.start", ["action": "folder.grant", "input": [:]])["id"] as? String)
    XCTAssertTrue(spinMainLoop(until: { window.rootViewController?.presentedViewController is UIDocumentPickerViewController }, timeout: 10))
    XCTAssertEqual(try call("device.cancel", ["id": picking])["status"] as? String, "cancelled")
    XCTAssertTrue(spinMainLoop(until: { window.rootViewController?.presentedViewController == nil }, timeout: 10))
  }
  private func CMPedometerAvailable() -> Bool { CMPedometer.isStepCountingAvailable() }

  // MARK: - The facade itself

  func testNewConversationPreparationProtectsAcceptedInput() throws {
    guard ProcessInfo.processInfo.environment["KEECO_EXTERNAL_TOUCH"] == "1" else { throw XCTSkip("Run with an actual simulator touch controller") }
    let (container, root) = try makeContainer(label: "new-conversation-preparation")
    let owned = adoptRuntime(container: container, root: root, keychain: makeKeychain(label: "new-conversation-preparation"))
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    let authenticated = observeAuthenticatedWorkspace(web)
    XCTAssertTrue(authenticated.authPersistent)
    func call(_ operation: String, _ payload: [String: Any]? = nil) throws -> [String: Any] {
      let reply = try bridgeRequest(web, envelope: envelope(operation: operation, payload: payload, minor: 15))
      guard case .result(let value) = reply, let result = value["result"] as? [String: Any] else {
        XCTFail("preparation bridge \(operation): \(failureCode(reply) ?? "invalid_result")")
        throw PreparationError.loadTimedOut
      }
      XCTAssertNotEqual(result["ok"] as? Bool, false)
      return result
    }
    let accountView = try call("owner.current")
    let account = try XCTUnwrap((accountView["ownerUser"] as? [String: Any])?["userId"] as? String)
    // Text extraction is honestly pending on this native host. This uses the
    // real artifact owner and normal polling, with no carrier/response mocks.
    let bytes = Data("附件准备状态回归".utf8)
    let upload = try call("attachment.begin", ["name": "preparation.txt", "mediaType": "text/plain", "sizeBytes": bytes.count])
    let uploadId = try XCTUnwrap(upload["uploadId"] as? String)
    _ = try call("attachment.append", ["uploadId": uploadId, "offset": 0, "data": bytes.base64EncodedString()])
    let saved = try call("attachment.commit", ["uploadId": uploadId])
    XCTAssertEqual(saved["status"] as? String, "pending")
    let attachmentId = try XCTUnwrap(saved["id"] as? String)
    let refs = [["fileId": attachmentId, "name": "preparation.txt", "mimeType": "text/plain", "sizeBytes": bytes.count] as [String: Any]]
    let refsJSON = String(data: try JSONSerialization.data(withJSONObject: refs), encoding: .utf8)!
    _ = evaluateJSONObject(web, """
      (()=>{localStorage.setItem('keeco.session.attachments.'+\(jsLiteral(account))+'.new',\(jsLiteral(refsJSON)));
      window.dispatchEvent(new CustomEvent('keeco-session-attachments-changed',{detail:{userId:\(jsLiteral(account)),scope:'new'}}));return JSON.stringify({ok:true})})()
      """)
    XCTAssertTrue(spinMainLoop(until: { self.evaluateJSONObject(web, "JSON.stringify({pending:!!document.querySelector('.agent-home-attachment.is-uploading')})")?["pending"] as? Bool == true }, timeout: 10))
    let clicked = evaluateJSONObject(web, """
      (()=>{const link=Array.from(document.querySelectorAll('a')).find(e=>e.getClientRects().length&&e.textContent.trim()==='新会话');link?.click();return JSON.stringify({clicked:!!link})})()
      """)
    XCTAssertEqual(clicked?["clicked"] as? Bool, true)
    let pendingScript = """
      (()=>{const input=Array.from(document.querySelectorAll('textarea.agent-composer__input')).find(e=>e.getClientRects().length);const send=Array.from(document.querySelectorAll('.agent-home-send')).find(e=>e.getClientRects().length);const remove=Array.from(document.querySelectorAll('[aria-label="移除附件 preparation.txt"]')).find(e=>e.getClientRects().length);return JSON.stringify({blocked:!!input&&(input.disabled||input.readOnly),sendBlocked:!!send&&send.disabled,removable:!!remove&&!remove.disabled})})()
      """
    XCTAssertTrue(spinMainLoop(until: { self.evaluateJSONObject(web, pendingScript)?["blocked"] as? Bool == true }, timeout: 10))
    let pending = try XCTUnwrap(evaluateJSONObject(web, pendingScript))
    XCTAssertEqual(pending["sendBlocked"] as? Bool, true)
    XCTAssertEqual(pending["removable"] as? Bool, true)
    let target = evaluateJSONObject(web, "(()=>{const e=Array.from(document.querySelectorAll('[aria-label=\"移除附件 preparation.txt\"]')).find(e=>e.getClientRects().length);const r=e?.getBoundingClientRect();return JSON.stringify({visible:!!e&&getComputedStyle(e.parentElement).opacity==='1',width:r?.width,height:r?.height})})()")
    XCTAssertEqual(target?["visible"] as? Bool, true)
    XCTAssertGreaterThanOrEqual(target?["width"] as? Double ?? 0, 44)
    XCTAssertGreaterThanOrEqual(target?["height"] as? Double ?? 0, 44)
    print("KEECO_PREPARATION_WAITING_FOR_VISIBLE_TOUCH")
    XCTAssertTrue(spinMainLoop(until: { self.evaluateJSONObject(web, "JSON.stringify({removed:!document.querySelector('[aria-label=\"移除附件 preparation.txt\"]')})")?["removed"] as? Bool == true }, timeout: 120))
    XCTAssertTrue(spinMainLoop(until: { self.evaluateJSONObject(web, "JSON.stringify({ready:Array.from(document.querySelectorAll('textarea.agent-composer__input')).some(e=>e.getClientRects().length&&!e.disabled&&!e.readOnly)})")?["ready"] as? Bool == true }, timeout: 5))
    let draft = "发布前先核对会话恢复记录，再确认会议录音证据。"
    _ = evaluateJSONObject(web, """
      (()=>{const input=Array.from(document.querySelectorAll('textarea.agent-composer__input')).find(e=>e.getClientRects().length);input.focus();Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,\(jsLiteral(draft)));input.dispatchEvent(new Event('input',{bubbles:true}));return JSON.stringify({filled:true})})()
      """)
    // Allow the prior native pending metadata polling to finish after removal.
    _ = spinMainLoop(until: { false }, timeout: 20)
    let preserved = evaluateJSONObject(web, "JSON.stringify({preserved:Array.from(document.querySelectorAll('textarea.agent-composer__input')).some(e=>e.getClientRects().length&&e.value===\(jsLiteral(draft))),attachments:document.querySelectorAll('.agent-home-attachment').length})")
    XCTAssertEqual(preserved?["preserved"] as? Bool, true)
    XCTAssertEqual(preserved?["attachments"] as? Int, 0)
    let sessions = try call("session.list", ["limit": 10])
    XCTAssertEqual((sessions["sessions"] as? [[String: Any]])?.count, 0)
    var captured = false
    web.takeSnapshot(with: nil) { image, error in
      XCTAssertNil(error)
      if let image { let evidence = XCTAttachment(image: image); evidence.name = "prepared-native-draft-preserved"; evidence.lifetime = .keepAlways; self.add(evidence) }
      captured = true
    }
    XCTAssertTrue(spinMainLoop(until: { captured }, timeout: 5))
  }

  func testRealModelReplyAndMemoryInSharedPage() throws {
    guard let origin = ProcessInfo.processInfo.environment["KEECO_REAL_MODEL_ORIGIN"],
      origin.range(of: "^http://127\\.0\\.0\\.1:[0-9]+$", options: .regularExpression) != nil
    else { throw XCTSkip("isolated authorized real-model gateway required") }
    let loaded = XCTestExpectation(description: "authorized model config")
    var configData: Data?
    let network = URLSession(configuration: .ephemeral)
    defer { network.invalidateAndCancel() }
    network.dataTask(with: URL(string: origin + "/native-config")!) { data, _, _ in configData = data; loaded.fulfill() }.resume()
    XCTAssertEqual(XCTWaiter.wait(for: [loaded], timeout: 20), .completed)
    let config = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(configData)) as? [String: Any])
    let (container, root) = try makeContainer(label: "real-model-page")
    let transport = URLSessionConfiguration.ephemeral; transport.protocolClasses = [ChatProviderFixture.self]
    let keychain = makeKeychain(label: "real-model-page")
    let owned = registerOwnedRuntime(RuntimeFixture(runtime: KeeTrustedRuntime(container: container, keychainStore: keychain, nativeVault: KeeCredentialVault(keychainStore: keychain), networkConfiguration: transport)), root: root)
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    func call(_ operation: String, _ payload: [String: Any]? = nil) throws -> [String: Any] {
      let reply = try bridgeRequest(web, envelope: envelope(operation: operation, payload: payload, minor: 13))
      guard case .result(let value) = reply, let result = value["result"] as? [String: Any] else { XCTFail("bridge \(operation): \(failureCode(reply) ?? "invalid_result")"); throw PreparationError.loadTimedOut }
      XCTAssertNotEqual(result["ok"] as? Bool, false)
      return result
    }
    let provider = try call("model.provider.save", ["providerKey": "authorized-real-page", "name": "Authorized model", "baseUrl": "https://chat.isolated.invalid/real/v1", "apiKey": config["apiKey"]!])
    _ = try call("model.model.save", ["providerId": try createdProviderId(provider), "modelId": config["modelId"]!, "displayName": config["modelName"]!])
    _ = try call("model.settings.save", ["defaultModelId": config["modelId"]!])
    let memoryScopes = try call("memory.scopes", [:])["scopes"] as? [[String: Any]] ?? []
    let personalMemory = try XCTUnwrap(memoryScopes.first { $0["kind"] as? String == "personal" })
    _ = try call("memory.document.save", ["scope": ["kind": "personal", "id": personalMemory["id"]!], "commandId": "native-ui-memory-preference", "memory": ["text": "沟通偏好：先解释原始证据如何减少误解，再说明负责人未明确时应标为待确认，不替会议补充决定。"]])
    let preview = try call("memory.recall.preview", ["query": "如何说明会议原始记录", "scopes": [["kind": "personal", "id": personalMemory["id"]!]], "maxBytes": 16384])
    XCTAssertTrue((preview["records"] as? [[String: Any]] ?? []).contains { $0["disposition"] as? String == "selected" })
    _ = evaluateJSONObject(web, "window.__keecoBeforeModelReload = true; JSON.stringify({ok:true})")
    web.reload()
    XCTAssertTrue(spinMainLoop(until: { self.evaluateJSONObject(web, "JSON.stringify({ready:!window.__keecoBeforeModelReload && !!document.querySelector('textarea')})")?["ready"] as? Bool == true }, timeout: 30))
    _ = evaluateJSONObject(web, "history.pushState({}, '', '/'); window.dispatchEvent(new PopStateEvent('popstate')); JSON.stringify({ navigated: true })")
    XCTAssertTrue(spinMainLoop(until: { self.evaluateJSONObject(web, "JSON.stringify({ready:!!document.querySelector('.mobile-home-composer textarea')})")?["ready"] as? Bool == true }, timeout: 20))
    let naturalTask = "我需要给同事说明为什么会议纪要要保留原文和录音依据。请用两段简洁说明，举一个负责人没有明确时应该怎么记录的例子，不要编造姓名或日期。"
    _ = evaluateJSONObject(web, "(() => { const input=document.querySelector('.mobile-home-composer textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input, \(jsLiteral(naturalTask))); input.dispatchEvent(new Event('input',{bubbles:true})); return JSON.stringify({typed:input.value.length}); })()")
    XCTAssertTrue(spinMainLoop(until: { self.evaluateJSONObject(web, "JSON.stringify({ready:!!document.querySelector('button[aria-label=\"发送\"]:not(:disabled)')})")?["ready"] as? Bool == true }, timeout: 10))
    _ = evaluateJSONObject(web, "document.querySelector('button[aria-label=\"发送\"]').click(); JSON.stringify({submitted:true})")
    XCTAssertTrue(spinMainLoop(until: { self.evaluateJSONObject(web, "JSON.stringify({started:location.pathname.startsWith('/session/')})")?["started"] as? Bool == true }, timeout: 30))
    let sessionId = try XCTUnwrap(evaluateJSONObject(web, "JSON.stringify({id:location.pathname.split('/').pop()})")?["id"] as? String)
    var replyPage: [String: Any]?
    XCTAssertTrue(spinMainLoop(until: {
      replyPage = self.evaluateJSONObject(web, "JSON.stringify({ text: document.body.innerText, ready: !!document.querySelector('.sess-memory-event summary') && [...document.querySelectorAll('.unified-surface:not([hidden]) .sess-message[data-role=agent] .sess-message-bubble')].some(el => el.getClientRects().length && el.textContent.trim()) })")
      return replyPage?["ready"] as? Bool == true
    }, timeout: 180), "the assistant answer and memory event must appear in the shared page")
    let geometry = evaluateJSONObject(web, "(() => { const e = document.querySelector('.sess-connection-banner'); const p = e?.parentElement; const c = e && getComputedStyle(e); const pc = p && getComputedStyle(p); return JSON.stringify({ banner: e ? { rect: e.getBoundingClientRect().toJSON(), clientHeight: e.clientHeight, flex: c.flex, flexGrow: c.flexGrow, gridArea: c.gridArea, height: c.height } : null, parent: p ? { className: p.className, display: pc.display, gridTemplateRows: pc.gridTemplateRows } : null }); })()")
    print("IOS_UI_GEOMETRY " + String(describing: geometry))
    XCTAssertFalse((replyPage?["text"] as? String ?? "").contains("使用的记忆"))
    XCTAssertFalse((replyPage?["text"] as? String ?? "").contains("此功能暂不支持在手机上使用"))
    XCTAssertFalse((replyPage?["text"] as? String ?? "").contains("无法读取插件的补充输入请求"))
    func capture(_ name: String) {
      var image: UIImage?; var done = false
      web.takeSnapshot(with: nil) { result, error in XCTAssertNil(error); image = result; done = true }
      XCTAssertTrue(spinMainLoop(until: { done }, timeout: 5))
      if let image { let proof = XCTAttachment(image: image); proof.name = name; proof.lifetime = .keepAlways; add(proof) }
    }
    capture("model-reply")
    let openedMemory = evaluateJSONObject(web, "(() => { const summary = document.querySelector('.sess-memory-event summary'); summary?.click(); return JSON.stringify({ opened: !!summary }); })()")
    XCTAssertEqual(openedMemory?["opened"] as? Bool, true)
    XCTAssertTrue(spinMainLoop(until: { self.evaluateJSONObject(web, "JSON.stringify({ shown: document.querySelector('.sess-memory-event')?.textContent.includes('沟通偏好：先解释原始证据') === true })")?["shown"] as? Bool == true }, timeout: 15))
    _ = evaluateJSONObject(web, "document.querySelector('.sess-memory-event')?.scrollIntoView({block:'center'}); JSON.stringify({positioned:true})")
    _ = spinMainLoop(until: { false }, timeout: 0.2)
    capture("memory-event-expanded")

    XCTAssertTrue(spinMainLoop(until: {
      let events = (try? call("session.events", ["sessionId": sessionId])["events"]) as? [[String: Any]] ?? []
      return events.contains { $0["type"] as? String == "run.settled" && ($0["payload"] as? [String: Any])?["status"] as? String == "succeeded" }
    }, timeout: 180))
    XCTAssertTrue(spinMainLoop(until: {
      guard let detail = try? call("session.detail", ["sessionId": sessionId, "pendingOnly": true]), detail["liveRun"] is NSNull else { return false }
      let inputs = detail["inputs"] as? [[String: Any]] ?? []
      return !inputs.contains { ["advance", "queue"].contains($0["kind"] as? String ?? "") && ["accepted", "attached", "queued"].contains($0["status"] as? String ?? "") }
    }, timeout: 30), "the session must finish with no queued input")
    XCTAssertTrue(spinMainLoop(until: {
      self.evaluateJSONObject(web, "(() => { const visible = el => !!el && el.getClientRects().length > 0 && !el.closest('[hidden],[aria-hidden=true]'); const active = [...document.querySelectorAll('.unified-surface:not([hidden]) .sess-composer')].find(visible); const send = active?.querySelector('.agent-home-send'); return JSON.stringify({ settled: send?.getAttribute('aria-label') === '发送' && ![...document.querySelectorAll('.sess-header-actions button')].some(el => visible(el) && el.textContent.trim() === '停止') && ![...document.querySelectorAll('.sess-status')].some(el => visible(el) && /处理中|等待执行/.test(el.textContent)) }); })()")?["settled"] as? Bool == true
    }, timeout: 30), "the visible shared header and composer must consume the terminal state")
    let suspended = XCTestExpectation(description: "shared page suspension")
    owned.runtime.suspendForBackground(deadline: 10) { _ in suspended.fulfill() }
    XCTAssertEqual(XCTWaiter.wait(for: [suspended], timeout: 30), .completed)
    _ = spinMainLoop(until: { self.evaluateJSONObject(web, "JSON.stringify({ shown: !!document.querySelector('.sess-connection-banner') })")?["shown"] as? Bool == true }, timeout: 12)
    let suspendedGeometry = evaluateJSONObject(web, "(() => { const e = document.querySelector('.sess-connection-banner'); const p = e?.parentElement; const c = e && getComputedStyle(e); const pc = p && getComputedStyle(p); return JSON.stringify({ banner: e ? { rect: e.getBoundingClientRect().toJSON(), clientHeight: e.clientHeight, flex: c.flex, flexGrow: c.flexGrow, gridArea: c.gridArea, height: c.height } : null, parent: p ? { className: p.className, display: pc.display, gridTemplateRows: pc.gridTemplateRows } : null, bodyHasAnswer: document.body.innerText.includes('纪要') }); })()")
    print("IOS_UI_SUSPENDED_GEOMETRY " + String(describing: suspendedGeometry))
    capture("model-runtime-suspended")
    owned.runtime.resumeFromBackground()
    XCTAssertTrue(spinMainLoop(until: { owned.runtime.facts().identityReady && owned.runtime.facts().admission == "active" }, timeout: 30))
    XCTAssertTrue(spinMainLoop(until: { self.evaluateJSONObject(web, "JSON.stringify({ recovered: !document.querySelector('.sess-connection-banner') && [...document.querySelectorAll('.sess-message[data-role=agent] .sess-message-bubble')].some(el => el.getClientRects().length && el.textContent.trim()) })")?["recovered"] as? Bool == true }, timeout: 20))
    capture("model-runtime-resumed")

  }

  private func openPhoneMicrophoneMenu(_ web: WKWebView) throws {
    guard spinMainLoop(until: {
      self.evaluateJSONObject(web, """
        (() => {
          const menu = [...document.querySelectorAll('[role=menuitem]')].find(el => el.getClientRects().length && el.textContent.trim() === '录音');
          if (menu) return JSON.stringify({ready:true});
          const welcome = [...document.querySelectorAll('[role=dialog]')].find(d => d.getClientRects().length && getComputedStyle(d).visibility === 'visible' && d.textContent.includes('欢迎使用 KeeCo'));
          if (welcome) { welcome.querySelector('.ant-modal-close')?.click(); return '{}'; }
          const dismiss = document.querySelector('button[aria-label="收起导航"]');
          if (dismiss?.getClientRects().length) { dismiss.click(); return '{}'; }
          const btn = document.querySelector('button[aria-label="语音与录制"]');
          const r = btn?.getBoundingClientRect();
          if (r && btn.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)) && btn.getAttribute('aria-expanded') !== 'true') btn.click();
          return '{}';
        })()
        """)?["ready"] as? Bool == true
    }, timeout: 25) else {
      let state = evaluateJSONObject(web, """
        JSON.stringify({path:location.pathname, text:document.body.innerText.slice(0,600), controls:[...document.querySelectorAll('button')].filter(el=>el.getClientRects().length).slice(-20).map(el=>el.getAttribute('aria-label')||el.textContent)})
        """)
      XCTFail("The foreground phone composer must open the voice and meeting menu: \(String(describing: state))")
      throw PreparationError.loadTimedOut
    }
  }

  private func dismissPersonalWelcome(_ web: WKWebView) {
    _ = evaluateJSONObject(web, """
      (document.querySelector('.personal-welcome .welcome-bar button[aria-label="关闭"]')
        ?? document.querySelector('.personal-welcome')?.closest('[role=dialog]')
          ?.querySelector('.ant-modal-close'))?.click(); '{}'
      """)
  }

  func testPhoneMeetingOpensWithRecordingControls() throws {
    let (container, root) = try makeContainer(label: "meeting-pane")
    let keychain = makeAcceptanceKeychain(root: root)
    let owned = adoptRuntime(container: container, root: root, keychain: keychain)
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    try openPhoneMicrophoneMenu(web)
    let item = #"[...document.querySelectorAll('[role=menuitem]')].find(e => e.textContent.trim() === '录音')"#
    _ = evaluateJSONObject(web, "\(item).click(); '{}'")
    XCTAssertTrue(spinMainLoop(until: {
      self.evaluateJSONObject(web, """
        (() => {
          const welcome = [...document.querySelectorAll('[role=dialog]')].find(d => d.getClientRects().length && getComputedStyle(d).visibility === 'visible' && d.textContent.includes('欢迎使用 KeeCo'));
          if (welcome) { welcome.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true, cancelable:true})); return '{}'; }
          const dismiss = document.querySelector('button[aria-label="收起导航"]');
          if (dismiss?.getClientRects().length) { dismiss.click(); return '{}'; }
          const pane = document.querySelector('.sess-meeting-pane');
          const start = [...(pane?.querySelectorAll('button') ?? [])].find(b => b.textContent.includes('开始录音'));
          const r = start?.getBoundingClientRect();
          return JSON.stringify({ready: !!r && !start.disabled && start.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))
            && pane.querySelector('[role=tab][aria-selected=true]')?.textContent.includes('原始转写')});
        })()
        """)?["ready"] as? Bool == true
    }, timeout: 20), "The opening meeting pane must offer a tappable record control")
    #if targetEnvironment(simulator)
    _ = spinMainLoop(until: { false }, timeout: 1.2)
    var captured = false
    web.takeSnapshot(with: nil) { image, error in
      XCTAssertNil(error)
      if let image {
        let snapshot = XCTAttachment(image: image)
        snapshot.name = "iPhone-new-meeting"
        snapshot.lifetime = .keepAlways
        self.add(snapshot)
      }
      captured = true
    }
    XCTAssertTrue(spinMainLoop(until: { captured }, timeout: 10))
    #endif
    let settings = #"document.querySelector('.sess-meeting-pane button[aria-label="会议设置"]')"#
    _ = evaluateJSONObject(web, "\(settings).click(); '{}'")
    XCTAssertTrue(spinMainLoop(until: {
      self.evaluateJSONObject(web, "JSON.stringify({ready:document.querySelector('.sess-meeting-settings')?.getBoundingClientRect().height > 0})")?["ready"] as? Bool == true
    }, timeout: 10))
  }

  func testUnconfiguredDictationOpensSpeechSettings() throws {
    let (container, root) = try makeContainer(label: "dictation-settings")
    let keychain = makeAcceptanceKeychain(root: root)
    let owned = adoptRuntime(container: container, root: root, keychain: keychain)
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    func waitFor(_ expression: String) throws {
      guard spinMainLoop(until: {
        self.evaluateJSONObject(web, "JSON.stringify({ready: Boolean(\(expression))})")?["ready"] as? Bool == true
      }, timeout: 15) else {
        let state = self.evaluateJSONObject(web, """
          (() => {
            const notice = document.querySelector('.speech-input-notice'), action = notice?.querySelector('a');
            const rect = action?.getBoundingClientRect();
            const hit = rect && document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
            return JSON.stringify({path:location.pathname, speechNotice:notice?.innerText, rect:rect?.toJSON(),
              hit:hit?.outerHTML.slice(0,200), viewport:[innerWidth,innerHeight], page:document.body.innerText.slice(0,500)});
          })()
          """)
        XCTFail("Missing dictation control: \(expression) · \(String(describing: state))")
        throw PreparationError.loadTimedOut
      }
    }
    try waitFor("document.querySelector('.personal-welcome')?.getBoundingClientRect().height > 0")
    dismissPersonalWelcome(web)
    try waitFor("!document.querySelector('.personal-welcome')")
    try openPhoneMicrophoneMenu(web)
    let dictation = #"[...document.querySelectorAll('[role=menuitem]')].find(e => e.textContent.trim() === '语音输入')"#
    try waitFor(dictation)
    _ = evaluateJSONObject(web, "\(dictation).click(); '{}'")
    let notice = #"document.querySelector('.speech-input-notice[role=alert]')"#
    try waitFor(notice)
    let content = try XCTUnwrap(evaluateJSONObject(web, "JSON.stringify({text:\(notice).textContent})")?["text"] as? String)
    XCTAssertTrue(content.contains("选择默认语音模型"), content)
    XCTAssertFalse(content.contains("重启应用"), content)
    let settings = "[...\(notice).querySelectorAll('a, button')].find(e => e.textContent.trim() === '语音设置')"
    try waitFor(settings)
    try waitFor("""
      (() => {
        const button = \(settings);
        const rect = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      })()
      """)
    #if targetEnvironment(simulator)
    _ = spinMainLoop(until: { false }, timeout: 1.2) // Allow the popover and modal transitions to finish before capturing WebKit.
    var captured = false
    web.takeSnapshot(with: nil) { image, error in
      XCTAssertNil(error)
      if let image {
        let snapshot = XCTAttachment(image: image)
        snapshot.name = "iPhone-dictation-unconfigured"
        snapshot.lifetime = .keepAlways
        self.add(snapshot)
      }
      captured = true
    }
    XCTAssertTrue(spinMainLoop(until: { captured }, timeout: 10))
    #endif
    _ = evaluateJSONObject(web, "\(settings).click(); '{}'")
    try waitFor(#"document.querySelector('.voice-settings')?.getBoundingClientRect().height > 0"#)
  }

  #if KEECO_NATIVE_TEST_HOST && targetEnvironment(simulator)
  func testPhoneWiFiPluginUsesStatusWithoutLocationOrJoin() throws {
    let (container, root) = try makeContainer(label: "wifi-status")
    let owned = adoptRuntime(container: container, root: root, keychain: makeAcceptanceKeychain(root: root))
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    _ = observeAuthenticatedWorkspace(web)
    dismissPersonalWelcome(web)
    let window = try XCTUnwrap(box.ownedWindow)
    let before = CLLocationManager().authorizationStatus
    _ = evaluateJSONObject(web, """
      history.pushState({}, '', '/market/plugins?plugin=%40keeco%2Fplugins%2Fios-wifi');
      dispatchEvent(new PopStateEvent('popstate')); '{}'
      """)
    let selector = "document.querySelector('.mobile-personal-settings')"
    func capture(_ name: String) {
      let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
        window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
      }
      let shot = XCTAttachment(image: image)
      shot.name = name
      shot.lifetime = .keepAlways
      add(shot)
    }
    let install = "document.querySelector('.mobile-plugin-state button')"
    let confirm = "[...document.querySelectorAll('button')].find(item=>item.textContent.replaceAll(' ', '').match(/^(确认启用|confirmenable|enable)$/i))"
    for lookup in [install, confirm] {
      let available = spinMainLoop(until: {
        self.evaluateJSONObject(web, """
          (()=>{const button=\(lookup); return JSON.stringify({ready:!!button&&!button.disabled})})()
          """)?["ready"] as? Bool == true
      }, timeout: 12)
      guard available else { return XCTFail("Missing install or confirmation button") }
      if lookup == confirm {
        _ = spinMainLoop(until: { false }, timeout: 0.6)
        capture("WiFiActivation")
      }
      _ = evaluateJSONObject(web, "\(lookup)?.click(); '{}'")
    }
    XCTAssertTrue(spinMainLoop(until: {
      self.evaluateJSONObject(web, """
        (()=>{const manage=document.querySelector('a[href*="panel=settings"]');
          if (!manage) return '{}'; manage.click(); return JSON.stringify({ready:true})})()
        """)?["ready"] as? Bool == true
    }, timeout: 15))
    let description = try bridgeRequest(web, envelope: envelope(operation: "device.describe", payload: [:], minor: 15))
    guard case .result(let value) = description, let capabilities = value["result"] as? [String: Any],
      let actions = capabilities["actions"] as? [String] else { return XCTFail("No personal device capabilities") }
    XCTAssertTrue(actions.contains("wifiNetwork.status"))
    XCTAssertFalse(actions.contains("wifiNetwork.join"))
    XCTAssertFalse(actions.contains("wifi.read"))
    func waitForStatus() {
      XCTAssertTrue(spinMainLoop(until: {
        self.evaluateJSONObject(web, """
          JSON.stringify({ready:!!\(selector)?.querySelector('.mobile-personal-buttons button:not(:disabled)')})
          """)?["ready"] as? Bool == true
      }, timeout: 20))
    }
    waitForStatus()
    let state = try XCTUnwrap(evaluateJSONObject(web, """
      JSON.stringify({copy:\(selector)?.innerText, buttons:\(selector)?.querySelectorAll('.mobile-personal-buttons button').length})
      """))
    XCTAssertEqual(state["buttons"] as? Int, 1)
    let text = try XCTUnwrap(state["copy"] as? String)
    XCTAssertTrue(text.contains("Wi-Fi"))
    XCTAssertFalse(text.contains("临时加入网络"))
    _ = evaluateJSONObject(web, """
      \(selector)?.scrollIntoView({block:'center'});
      \(selector)?.querySelector('.mobile-personal-buttons button')?.click(); '{}'
      """)
    _ = spinMainLoop(until: { false }, timeout: 0.6)
    waitForStatus()
    XCTAssertNil(window.rootViewController?.presentedViewController)
    XCTAssertEqual(CLLocationManager().authorizationStatus, before)
    XCTAssertTrue(evaluateJSONObject(web, """
      (()=>{const button=\(selector)?.querySelector('.mobile-personal-buttons button');
          const r=button.getBoundingClientRect();
          return JSON.stringify({visible:button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})})()
      """)?["visible"] as? Bool == true)
    capture("WiFiStatus")
  }
  #endif

  func testPhoneOpensRecordingPluginFromCatalog() throws {
    let (container, root) = try makeContainer(label: "phone-plugin-catalog")
    let owned = adoptRuntime(container: container, root: root, keychain: makeAcceptanceKeychain(root: root))
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, makeController: { AcceptanceRouteObserver() }, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    defer { web.configuration.userContentController.removeScriptMessageHandler(forName: "acceptanceFailure") }
    XCTAssertTrue(spinMainLoop(until: {
      self.evaluateJSONObject(web, "JSON.stringify({ready:!!document.querySelector('.mobile-home-composer textarea')})")?["ready"] as? Bool == true
    }, timeout: 20))
    _ = evaluateJSONObject(web, """
      history.pushState({}, '', '/market/plugins?plugin=%40keeco%2Fplugins%2Fmeeting');
      dispatchEvent(new PopStateEvent('popstate')); '{}'
      """)
    XCTAssertTrue(spinMainLoop(until: {
      self.evaluateJSONObject(web, "JSON.stringify({ready:!!document.querySelector('.voice-settings')?.getBoundingClientRect().height})")?["ready"] as? Bool == true
    }, timeout: 40), "The installed recording plugin must appear in the mobile catalog")
    let unsupported = evaluateJSONObject(web, "JSON.stringify({paths:window.unsupportedTestRoutes})")
    XCTAssertEqual(unsupported?["paths"] as? [String], [])
  }

  func testBundledMicrophoneProcessorLoadsInAppWebView() throws {
    let box = try makeLoadedController(runtime: nil, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    let capabilities = try XCTUnwrap(evaluateJSONObject(web, """
      JSON.stringify({secure: window.isSecureContext, mic: typeof navigator.mediaDevices?.getUserMedia,
        worklet: typeof AudioWorkletNode, audio: typeof AudioContext, recorder: typeof MediaRecorder,
        lock: typeof navigator.locks?.request})
      """))
    print("PHONE_CAPTURE_CAPABILITIES \(capabilities)")
    XCTAssertEqual(capabilities["secure"] as? Bool, true)
    for key in ["mic", "worklet", "audio", "recorder", "lock"] {
      XCTAssertEqual(capabilities[key] as? String, "function", key)
    }
    let assets = try XCTUnwrap(Bundle.main.resourceURL).appendingPathComponent("public/assets")
    let name = try XCTUnwrap(FileManager.default.contentsOfDirectory(atPath: assets.path).first {
      $0.hasPrefix("asrCapture.worklet-") && $0.hasSuffix(".js")
    })
    _ = evaluateJSONObject(web, """
      (() => {
        const context = new AudioContext();
        context.audioWorklet.addModule('/assets/\(name)').then(() => {
          const node = new AudioWorkletNode(context, 'asr-capture-processor');
          node.disconnect();
          window.pcmProbe = 'ready';
        }).catch(e => window.pcmProbe = String(e)).finally(() => context.close());
        return '{}';
      })()
      """)
    var result: String?
    XCTAssertTrue(spinMainLoop(until: {
      result = self.evaluateJSONObject(web, "JSON.stringify({result:window.pcmProbe})")?["result"] as? String
      return result != nil
    }, timeout: 10))
    XCTAssertEqual(result, "ready")
  }

  func testBundledPageRecordsAndDecodesAudio() throws {
    let (container, root) = try makeContainer(label: "audio-codec")
    let keychain = makeAcceptanceKeychain(root: root)
    let owned = adoptRuntime(container: container, root: root, keychain: keychain)
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    XCTAssertTrue(spinMainLoop(until: {
      self.evaluateJSONObject(web, "JSON.stringify({visible:document.visibilityState === 'visible' && !!document.querySelector('textarea')})")?["visible"] as? Bool == true
    }, timeout: 10), "the test recording must run in the visible app")
    let started = evaluateJSONObject(web, """
      window.__keecoAudioProof = null;
      (async () => {
        let context, stream, stage = 'audio context';
        try {
          context = new AudioContext();
          stage = 'resume'; await context.resume();
          const destination = context.createMediaStreamDestination();
          const oscillator = context.createOscillator(); oscillator.connect(destination); oscillator.start();
          stream = destination.stream;
          const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'].find(type => MediaRecorder.isTypeSupported(type));
          if (!mime) throw new Error('recording_codec_unavailable');
          stage = 'recorder'; const recorder = new MediaRecorder(stream, { mimeType: mime, audioBitsPerSecond: 96000 });
          const chunks = []; recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
          const stopped = new Promise(resolve => recorder.onstop = resolve);
          stage = 'record'; recorder.start(); await new Promise(resolve => setTimeout(resolve, 800)); recorder.stop(); await stopped;
          oscillator.stop(); stream.getTracks().forEach(track => track.stop());
          const blob = new Blob(chunks, { type: recorder.mimeType });
          const audio = document.createElement('audio'); const url = URL.createObjectURL(blob);
          const loaded = new Promise(resolve => { audio.onloadeddata = () => resolve(true); audio.onerror = () => resolve(false); setTimeout(() => resolve(false), 5000); });
          audio.src = url; audio.load(); const playable = await loaded; URL.revokeObjectURL(url);
          window.__keecoAudioProof = { origin: location.origin, mime: recorder.mimeType, bytes: blob.size, playable, tracksEnded: stream.getTracks().every(track => track.readyState === 'ended') };
        } catch (error) { window.__keecoAudioProof = { error: error.message, stage, visible: document.visibilityState }; }
        finally { stream?.getTracks().forEach(track => track.stop()); await context?.close(); }
      })();
      JSON.stringify({ started: true });
      """)
    XCTAssertEqual(started?["started"] as? Bool, true)
    var proof: [String: Any]?
    XCTAssertTrue(spinMainLoop(until: {
      proof = self.evaluateJSONObject(web, "JSON.stringify(window.__keecoAudioProof)")
      return proof != nil
    }, timeout: 15))
    let result = try XCTUnwrap(proof)
    XCTAssertNil(result["error"], String(describing: result))
    XCTAssertEqual(result["origin"] as? String, "capacitor://localhost")
    XCTAssertGreaterThan(result["bytes"] as? Int ?? 0, 100)
    XCTAssertEqual(result["playable"] as? Bool, true)
    XCTAssertEqual(result["tracksEnded"] as? Bool, true)
    print("IOS_RECORDING_PROOF " + String(describing: result))
  }

  func testFacadePresentImmutableOnFirstDocumentAtDocumentStart() throws {
    let (container, root) = try makeContainer(label: "facade")
    let owned = adoptRuntime(
      container: container, root: root, keychain: makeKeychain(label: "facade"))
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned) {
      DocumentStartObservingController()
    }
    let web = try XCTUnwrap(box.webView)

    // The document-start observer script ran AFTER the real facade on the
    // REAL first document — its recorded facts prove the facade existed,
    // frozen before any page script could run.
    let facts = XCTestExpectation(description: "document-start facts read")
    var recorded: [String: Any]?
    web.evaluateJavaScript("JSON.stringify(window.__keecoDocumentStartFacts)") {
      result, _ in
      if let text = result as? String,
        let data = text.data(using: .utf8),
        let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
      {
        recorded = object
      }
      facts.fulfill()
    }
    XCTAssertEqual(XCTWaiter.wait(for: [facts], timeout: 10), .completed)
    let observed = try XCTUnwrap(
      recorded, "the document-start observer facts must be readable")
    XCTAssertEqual(
      observed["type"] as? String, "object",
      "the facade must already exist at document start on the FIRST document")
    XCTAssertEqual(
      observed["keys"] as? [String], ["changeHints", "onEvent", "request"],
      "no cancel, no task stream, no native back")
    XCTAssertEqual(
      observed["writable"] as? Bool, false, "the facade must be immutable at injection")
    XCTAssertEqual(
      observed["configurable"] as? Bool, false,
      "the facade must be non-reconfigurable at injection")

    // A page attempt to replace or delete the facade changes nothing —
    let scannerCheck = XCTestExpectation(description: "scanner UI facade is bounded and immutable")
    web.evaluateJavaScript("typeof window.__keecoCodeScanner.scan === 'function' && typeof window.__keecoCodeScanner.cancel === 'function' && Object.isFrozen(window.__keecoCodeScanner) && Object.keys(window.__keecoCodeScanner).length === 2 && !Object.getOwnPropertyDescriptor(window, '__keecoCodeScanner').writable") { result, error in
      XCTAssertNil(error)
      XCTAssertEqual(result as? Bool, true)
      scannerCheck.fulfill()
    }
    XCTAssertEqual(XCTWaiter.wait(for: [scannerCheck], timeout: 10), .completed)

    // A page attempt to replace or delete the facade changes nothing —
    // compared as PARSED dictionaries, never as serialized key order.
    let overwrite = XCTestExpectation(description: "overwrite attempt")
    var afterOverwrite: [String: Any]?
    web.evaluateJavaScript(
      """
      (function () {
        try { window.__keecoNativeBridge = { evil: true }; } catch (e) {}
        try { delete window.__keecoNativeBridge; } catch (e) {}
        return JSON.stringify({
          type: typeof window.__keecoNativeBridge,
          keys: Object.keys(window.__keecoNativeBridge).sort()
        });
      })()
      """
    ) { result, _ in
      if let text = result as? String,
        let data = text.data(using: .utf8),
        let parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
      {
        afterOverwrite = parsed
      }
      overwrite.fulfill()
    }
    XCTAssertEqual(XCTWaiter.wait(for: [overwrite], timeout: 10), .completed)
    let survived = try XCTUnwrap(afterOverwrite)
    XCTAssertEqual(survived["type"] as? String, "object")
    XCTAssertEqual(survived["keys"] as? [String], ["changeHints", "onEvent", "request"])
  }

  // MARK: - The facade's optional IME event surface (bridge v1.4 push)

  /**
   * The frozen facade's typed push `{kind:'ime.visibility',open:Boolean}`. On the REAL document
   * at the pinned origin: Set-backed concurrent listeners (a THROWING
   * listener never blocks a healthy one — both still count every event),
   * strict boolean forwarding (a NON-boolean direct invocation of the fixed
   * `__keecoNativeIME` callback delivers nothing — it is not a generic
   * event channel), idempotent unsubscribe (no delivery after it while a
   * still-subscribed listener keeps receiving), and the container's actual
   * native emit (`notifyNativeIMEVisibility`) delivering strict booleans
   * into the main document. This fixture reports NO known IME state (no
   * viewport container, no injected provider), so the on-subscribe
   * snapshot fetch emits nothing — every fact below comes from the emit
   * path alone. No cancel, task stream or native-back surface exists: the
   * facade keys stay fixed and the injected properties
   * stay frozen.
   */
  func testFacadeOnEventDeliversTypedIMEPushesIsolatesThrowingListenersAndUnsubscribes() throws {
    let (container, root) = try makeContainer(label: "ime-facade")
    let owned = adoptRuntime(
      container: container, root: root, keychain: makeKeychain(label: "ime-facade"))
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned)
    let web = try XCTUnwrap(box.webView)

    func imeProbe() -> [String: Any]? {
      evaluateJSONObject(web, "JSON.stringify(window.__keecoImeProbe)")
    }
    func healthyEvents() -> [String] {
      (imeProbe()?["healthy"] as? [String]) ?? []
    }
    func throwingEvents() -> Int {
      (imeProbe()?["throwingEvents"] as? Int) ?? -1
    }

    // Two concurrent listeners: the FIRST throws on every event; the healthy
    // one records strictly typed opens ('true'/'false') and marks anything
    // untyped, so the event shape is pinned by the values themselves.
    let subscribed = XCTestExpectation(description: "subscribers registered")
    var subscribeError: Error?
    web.evaluateJavaScript(
      """
      (function () {
        window.__keecoImeProbe = { healthy: [], throwingEvents: 0 };
        window.__keecoNativeBridge.onEvent(function (event) {
          window.__keecoImeProbe.throwingEvents += 1;
          throw new Error('throwing-listener');
        });
        window.__keecoImeStop = window.__keecoNativeBridge.onEvent(function (event) {
          window.__keecoImeProbe.healthy.push(
            event && event.kind === 'ime.visibility' && typeof event.open === 'boolean'
              ? (event.open ? 'true' : 'false')
              : 'untyped:' + JSON.stringify(event));
        });
        return 'subscribed';
      })();
      """
    ) { _, error in
      subscribeError = error
      subscribed.fulfill()
    }
    XCTAssertEqual(XCTWaiter.wait(for: [subscribed], timeout: 10), .completed)
    XCTAssertNil(subscribeError, "registering subscribers must not throw")

    // The container's REAL native emit reaches BOTH listeners with the typed
    // push — the throwing one is isolated, the healthy one still served.
    box.controller.notifyNativeIMEVisibility(true)
    XCTAssertTrue(
      spinMainLoop(until: { healthyEvents() == ["true"] && throwingEvents() == 1 }, timeout: 10),
      "the first native emit must reach both concurrent listeners once")
    box.controller.notifyNativeIMEVisibility(false)
    XCTAssertTrue(
      spinMainLoop(until: { healthyEvents() == ["true", "false"] && throwingEvents() == 2 }, timeout: 10),
      "the second native emit must reach both concurrent listeners again")

    // Strict boolean forwarding: a NON-boolean direct invocation of the
    // fixed callback delivers nothing to anyone (synchronous JS delivery —
    // the assertion right after the evaluation is sound).
    let malformed = XCTestExpectation(description: "malformed callback invocation")
    web.evaluateJavaScript("window.__keecoNativeIME('true'); 'called'") { _, _ in
      malformed.fulfill()
    }
    XCTAssertEqual(XCTWaiter.wait(for: [malformed], timeout: 10), .completed)
    XCTAssertEqual(healthyEvents(), ["true", "false"], "a non-boolean call must not deliver")
    XCTAssertEqual(throwingEvents(), 2)

    // Idempotent unsubscribe: after it the unsubscribed listener receives
    // NOTHING while the still-subscribed (throwing) one keeps counting.
    let stopped = XCTestExpectation(description: "unsubscribed twice")
    web.evaluateJavaScript("window.__keecoImeStop(); window.__keecoImeStop(); 'stopped'") {
      _, _ in stopped.fulfill()
    }
    XCTAssertEqual(XCTWaiter.wait(for: [stopped], timeout: 10), .completed)
    box.controller.notifyNativeIMEVisibility(true)
    XCTAssertTrue(
      spinMainLoop(until: { throwingEvents() == 3 }, timeout: 10),
      "the remaining subscriber must still receive the push")
    XCTAssertEqual(
      healthyEvents(), ["true", "false"],
      "the unsubscribed listener must receive nothing — unsubscribe is idempotent")

    // Frozen surface: the facade stays
    // non-writable; the fixed IME callback is a non-writable,
    // non-reconfigurable function the page cannot replace.
    let surface = try XCTUnwrap(
      evaluateJSONObject(
        web,
        """
        JSON.stringify({
          facadeKeys: Object.keys(window.__keecoNativeBridge).sort(),
          facadeWritable: (Object.getOwnPropertyDescriptor(window, '__keecoNativeBridge') || {}).writable,
          imeType: typeof window.__keecoNativeIME,
          imeWritable: (Object.getOwnPropertyDescriptor(window, '__keecoNativeIME') || {}).writable,
          imeConfigurable: (Object.getOwnPropertyDescriptor(window, '__keecoNativeIME') || {}).configurable
        })
        """),
      "the frozen surface facts must be readable")
    XCTAssertEqual(
      surface["facadeKeys"] as? [String], ["changeHints", "onEvent", "request"],
      "no cancel, no stream, no native-back surface may appear")
    XCTAssertEqual(surface["facadeWritable"] as? Bool, false)
    XCTAssertEqual(surface["imeType"] as? String, "function")
    XCTAssertEqual(surface["imeWritable"] as? Bool, false)
    XCTAssertEqual(surface["imeConfigurable"] as? Bool, false)
  }

  /**
   * A subscription made while the keyboard is ALREADY open learns the
   * CURRENT state through the optional `imeOpen` snapshot (phase 5c-ios):
   * the facade's on-subscribe `getHostStatus` fetch — the same pinned
   * `nativePromise` delivery through the guard — resolves with the injected
   * provider's KNOWN state and delivers exactly ONE typed push, with NO
   * native emit in this test. (The default fixture's unknown provider keeps
   * `imeOpen` absent and emits nothing — the baseline the emit test above
   * runs on.)
   */
  func testFacadeOnEventFetchesCurrentIMESnapshotFromGetHostStatus() throws {
    let (container, root) = try makeContainer(label: "ime-snapshot")
    let owned = adoptRuntime(
      container: container, root: root, keychain: makeKeychain(label: "ime-snapshot"))
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned) {
      let controller = KeeCoBridgeViewController()
      controller.hostPluginIMEVisibilityProvider = { true }
      return controller
    }
    let web = try XCTUnwrap(box.webView)

    let subscribed = XCTestExpectation(description: "snapshot subscriber registered")
    var subscribeError: Error?
    web.evaluateJavaScript(
      """
      (function () {
        window.__keecoImeSnapshotProbe = [];
        window.__keecoNativeBridge.onEvent(function (event) {
          window.__keecoImeSnapshotProbe.push(
            event && event.kind === 'ime.visibility'
              ? String(event.open) + ':' + typeof event.open
              : 'other:' + JSON.stringify(event));
        });
        return 'subscribed';
      })();
      """
    ) { _, error in
      subscribeError = error
      subscribed.fulfill()
    }
    XCTAssertEqual(XCTWaiter.wait(for: [subscribed], timeout: 10), .completed)
    XCTAssertNil(subscribeError, "registering the subscriber must not throw")

    func snapshotProbe() -> [String] {
      (evaluateJSONObject(web, "JSON.stringify({events: window.__keecoImeSnapshotProbe})")?["events"]
        as? [String]) ?? []
    }

    // The snapshot arrives asynchronously (nativePromise → main hop) and is
    // the ONLY event: exactly one 'true:boolean' — strict type included.
    XCTAssertTrue(
      spinMainLoop(until: { snapshotProbe() == ["true:boolean"] }, timeout: 10),
      "the current IME state must arrive once as the typed snapshot push")
    RunLoop.main.run(until: Date().addingTimeInterval(0.3))
    XCTAssertEqual(
      snapshotProbe(), ["true:boolean"],
      "exactly one snapshot push — no duplicates, no native emit in this test")
  }

  // MARK: - The handshake and the actual identity

  func testDescribeAnswersActualProtocolCapabilitiesAndPlatform() throws {
    let (container, root) = try makeContainer(label: "describe")
    let owned = registerOwnedRuntime(
      RuntimeFixture(runtime: KeeCoAppHost.assembleRuntime(
        container: container, keychainStore: makeKeychain(label: "describe"))), root: root)
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned)
    let web = try XCTUnwrap(box.webView)

    let outcome = try bridgeRequest(web, envelope: envelope(operation: "host.describe"))
    guard case .result(let response) = outcome else {
      XCTFail("host.describe must answer a result envelope, got \(outcome)")
      return
    }
    XCTAssertEqual(response["key"] as? String, "nb-0123456789abcdef", "the key is echoed")
    let result = try XCTUnwrap(response["result"] as? [String: Any])
    let protocolVersion = try XCTUnwrap(result["protocol"] as? [String: Any])
    XCTAssertEqual(protocolVersion["major"] as? Int, 1, "the shared protocol major")
    let capabilities = try XCTUnwrap(result["capabilities"] as? [String: Any])
    XCTAssertEqual(
      capabilities["verified_mobile_runtime"] as? Bool, true,
      "a started runtime with a ready identity and active admission IS verified")
    XCTAssertEqual(
      capabilities["local_sqlite"] as? Bool, true,
      "local_sqlite must report the REAL opened store")
    XCTAssertEqual(
      capabilities["os_secure_storage"] as? Bool, true,
      "os_secure_storage must report the actual probe result")
    XCTAssertEqual(
      capabilities["offline_pending_queue"] as? Bool, false,
      "no offline queue exists — none may be advertised")
    XCTAssertEqual(
      capabilities["local_execution"] as? Bool, false,
      "no local execution exists — none may be advertised")
    XCTAssertEqual(result["platformLabel"] as? String, "ios")
  }

  // MARK: - The durable slice over the SAME owner database

  func testFeishuDeviceGrantRequiresOfficialLinks() throws {
    func link(_ target: String) throws -> URL {
      var outer = URLComponents(string: "https://applink.feishu.cn/client/web_url/open")!
      outer.queryItems = [URLQueryItem(name: "mode", value: "window"), URLQueryItem(name: "url", value: target)]
      return try XCTUnwrap(outer.url)
    }
    XCTAssertTrue(KeeDeviceFacilities.isFeishuDeviceGrant(try link("https://accounts.feishu.cn/oauth/v1/device/verify?user_code=QA-12")))
    XCTAssertTrue(KeeDeviceFacilities.isFeishuDeviceGrant(try link("https://open.feishu.cn/page/cli?user_code=QA-12")))
    XCTAssertFalse(KeeDeviceFacilities.isFeishuDeviceGrant(try link("https://other.invalid/page/cli?user_code=QA-12")))
    XCTAssertFalse(KeeDeviceFacilities.isFeishuDeviceGrant(try link("https://open.feishu.cn/page/cli?user_code=QA&url=bad")))
  }

  func testFeishuPersonalRejectsUnboundCalendarAndTaskReads() throws {
    let (container, root) = try makeContainer(label: "feishu-unbound")
    let host = adoptRuntime(
      container: container, root: root, keychain: makeKeychain(label: "feishu-unbound"))
    try startAndWait(host)
    let box = try makeLoadedController(runtime: host)
    let web = try XCTUnwrap(box.webView)
    func call(_ payload: [String: Any]) throws -> [String: String] {
      let answer = try bridgeRequest(web, envelope: envelope(operation: "feishu.personal", payload: payload))
      guard case .result(let response) = answer else {
        XCTFail("feishu.personal did not reach its handler: \(answer)")
        throw PreparationError.observationTimedOut
      }
      return try XCTUnwrap(response["result"] as? [String: String])
    }
    XCTAssertEqual(try call(["action": "status"]), ["phase": "idle"])
    let id = "01942a99-c000-7000-8000-000000000001"
    let denied = ["phase": "error", "reason": "changed"]
    for action in ["calendars", "tasks"] {
      XCTAssertEqual(try call(["action": action, "id": id]), denied)
    }
    XCTAssertEqual(try call([
      "action": "events", "id": id, "calendarId": "project",
      "from": "2026-12-19T16:00:00Z", "to": "2026-12-20T16:00:00Z"
    ]), denied)
    XCTAssertEqual(try call(["action": "status"]), ["phase": "idle"])
  }

  func testInstalledPersonalApplicationsSurviveReopenAndFenceRevocation() throws {
    let (container, root) = try makeContainer(label: "installed-personal-applications")
    let keychain = makeAcceptanceKeychain(root: root)
    func mount(_ capture: ((KeeSqliteDatabase) -> KeeTrustedSqliteEdge)? = nil) throws -> (
      RuntimeFixture, WKDocumentFixture, WKWebView
    ) {
      let runtime = adoptRuntime(
        container: container, root: root, keychain: keychain, edgeFactory: capture)
      try startAndWait(runtime)
      let box = try makeLoadedController(runtime: runtime)
      return (runtime, box, try XCTUnwrap(box.webView))
    }
    func call(_ web: WKWebView, _ operation: String, _ payload: [String: Any] = [:]) throws
      -> [String: Any]
    {
      let answer = try bridgeRequest(
        web,
        envelope: envelope(
          operation: operation, payload: operation == "owner.current" ? nil : payload))
      guard case .result(let envelope) = answer else {
        XCTFail("\(operation) refused: \(answer)")
        throw PreparationError.observationTimedOut
      }
      return try XCTUnwrap(envelope["result"] as? [String: Any])
    }
    func domains(_ web: WKWebView) throws {
      for (op, field) in [
        ("meeting.list", "items"),
        ("notification.list", "data"),
      ] {
        let result = try call(web, op)
        XCTAssertNotNil(result[field] as? [Any], "\(op): \(result)")
      }
    }
    let (first, firstBox, firstWeb) = try mount()
    let owner = try XCTUnwrap(try call(firstWeb, "owner.current")["ownerId"] as? String)
    try domains(firstWeb)
    let unownedResource = try call(firstWeb, "account.resources", [
      "action": "catalog", "connectionId": "missing-connection"
    ])
    XCTAssertEqual(unownedResource["status"] as? Int, 403)
    XCTAssertEqual(
      (unownedResource["body"] as? [String: [String: String]])?["error"]?["code"],
      "device_access_revoked")
    firstBox.revokeAndStop(self)
    try shutdownAndWait(first)
    var nativeDatabase: KeeSqliteDatabase?
    let (second, secondBox, secondWeb) = try mount({
      nativeDatabase = $0
      return KeeSqliteDatabaseEdge(database: $0)
    })
    let live = try XCTUnwrap(nativeDatabase)
    XCTAssertEqual(try call(secondWeb, "owner.current")["ownerId"] as? String, owner)
    try domains(secondWeb)
    XCTAssertEqual(try live.execute(
      "DELETE FROM plugin_component_admissions WHERE package_key=? AND component_id=?",
      params: [.text("@keeco/plugins/meeting"), .text("host")]
    ).changes, 1)
    if case .failure(let denied) = try bridgeRequest(secondWeb, envelope: envelope(operation: "meeting.list", payload: [:])) {
      XCTAssertEqual((denied["failure"] as? [String: Any])?["code"] as? String, "mobile_bridge_operation_failed")
    } else {
      XCTFail("A revoked meeting installation still served its catalog")
    }
    XCTAssertNotNil(try call(secondWeb, "notification.list")["data"] as? [Any])
    secondBox.revokeAndStop(self)
    try shutdownAndWait(second)
  }

  func testLocalSubmissionReturnsItsPersistedReceiptAndReplayDoesNotDuplicateInput() throws {
    let (container, root) = try makeContainer(label: "local-submit-receipt")
    let keychain = makeAcceptanceKeychain(root: root)
    let runtime = adoptRuntime(container: container, root: root, keychain: keychain)
    try startAndWait(runtime)
    let controller = try makeLoadedController(runtime: runtime)
    let web = try XCTUnwrap(controller.webView)
    func call(_ operation: String, _ payload: [String: Any]? = nil) throws -> [String: Any] {
      let reply = try bridgeRequest(web, envelope: envelope(operation: operation, payload: payload, minor: 21))
      guard case .result(let envelope) = reply else {
        XCTFail("Native operation failed: \(operation)")
        return [:]
      }
      return try XCTUnwrap(envelope["result"] as? [String: Any])
    }
    let created = try call("session.draft.create")
    XCTAssertEqual(created["status"] as? Int, 201)
    let draft = try XCTUnwrap(created["body"] as? [String: Any])
    let token = try XCTUnwrap(draft["submissionToken"] as? String)
    let body: [String: Any] = ["kind": "context", "text": "验证本机回执", "submissionToken": token]
    let first = try call("session.input.submit", body)
    let session = try XCTUnwrap(first["sessionId"] as? String)
    let input = try XCTUnwrap(first["inputId"] as? String)
    let status = try call("session.submission.status", ["token": token])
    XCTAssertEqual(status["status"] as? String, "accepted")
    XCTAssertEqual(status["sessionId"] as? String, session)
    XCTAssertEqual(try call("session.input.submit", body)["inputId"] as? String, input)
    let detail = try call("session.detail", ["sessionId": session])
    XCTAssertEqual((detail["inputs"] as? [[String: Any]])?.count, 1)
  }

  func testSessionDurableAcrossRuntimeReopenOnSameOwnerDatabase() throws {
    // ONE container over ONE root and ONE keychain: the reopen below adopts
    // a second runtime over the EXACT SAME objects — `keeTestDirectory`
    // would hand out a DIFFERENT root on a second call, silently testing a
    // different database. The durable identity binding is the SQLite owner
    // database; the fake keychain is only the test-isolated secret store.
    let (container, root) = try makeContainer(label: "session-stability")
    let sharedKeychain = makeAcceptanceKeychain(root: root)
    let owned = adoptRuntime(container: container, root: root, keychain: sharedKeychain)
    try startAndWait(owned)
    let firstBox = try makeLoadedController(runtime: owned)
    let web = try XCTUnwrap(firstBox.webView)

    func projection(_ view: WKWebView) throws -> [String: String] {
      let response = try bridgeRequest(view, envelope: envelope(operation: "runtime.ui.snapshot"))
      guard case .result(let responseEnvelope) = response else {
        XCTFail("Cordis UI snapshot must succeed: \(response)")
        return [:]
      }
      let result = try XCTUnwrap(responseEnvelope["result"] as? [String: Any])
      let rows = try XCTUnwrap(result["bindings"] as? [[String: Any]])
      var generations: [String: String] = [:]
      for row in rows {
        let key = try XCTUnwrap(row["pluginKey"] as? String)
        XCTAssertNil(generations[key], "each actual owner has one projection")
        XCTAssertEqual(row["active"] as? Bool, true)
        generations[key] = try XCTUnwrap(row["generation"] as? String)
      }
      XCTAssertEqual(Set(generations.keys), Set(["keeco.memory", "keeco.meeting"]))
      return generations
    }
    let firstProjection = try projection(web)
    XCTAssertEqual(try projection(web), firstProjection)

    // The authoritative local owner identity BEFORE the close.
    let current = try bridgeRequest(web, envelope: envelope(operation: "owner.current"))
    guard case .result(let currentEnvelope) = current else {
      XCTFail("owner.current must succeed, got \(current)")
      return
    }
    let ownerBefore = try XCTUnwrap(
      currentEnvelope["result"] as? [String: Any], "the sanitized owner view")
    XCTAssertNil(ownerBefore["accountId"])
    let ownerIdBefore = try XCTUnwrap(
      ownerBefore["ownerId"] as? String, "the authoritative owner id")

    // Create through the bridge: the shared owner mints every identifier.
    let created = try bridgeRequest(
      web,
      envelope: envelope(
        operation: "session.create", payload: ["title": "Bridge fixture session"]))
    guard case .result(let createdEnvelope) = created else {
      XCTFail("session.create must succeed, got \(created)")
      return
    }
    let createdDetail = try XCTUnwrap(createdEnvelope["result"] as? [String: Any])
    let sessionId = try XCTUnwrap(createdDetail["sessionId"] as? String)
    XCTAssertEqual(createdDetail["title"] as? String, "Bridge fixture session")

    let listed = try bridgeRequest(web, envelope: envelope(operation: "session.list"))
    guard case .result(let listEnvelope) = listed else {
      XCTFail("session.list must succeed, got \(listed)")
      return
    }
    let listResult = try XCTUnwrap(listEnvelope["result"] as? [String: Any])
    let sessions = try XCTUnwrap(listResult["sessions"] as? [[String: Any]])
    XCTAssertTrue(
      sessions.contains { ($0["sessionId"] as? String) == sessionId },
      "the created session must be listed")

    // History is honest: durable items only, empty until execution exists.
    let history = try bridgeRequest(
      web, envelope: envelope(operation: "session.history", payload: ["sessionId": sessionId]))
    guard case .result(let historyEnvelope) = history else {
      XCTFail("session.history must succeed, got \(history)")
      return
    }
    let historyResult = try XCTUnwrap(historyEnvelope["result"] as? [String: Any])
    XCTAssertEqual(historyResult["sessionId"] as? String, sessionId)
    XCTAssertEqual(
      (historyResult["items"] as? [Any])?.count, 0,
      "history must be honestly empty — no fabricated rows, no execution claim")

    // Revoke and release the FIRST WK document BEFORE closing the runtime
    // that served it, so late page retries cannot race the teardown.
    firstBox.revokeAndStop(self)

    // Close the first owner with the ACTUAL outcome recorded, then reopen
    // the SAME owner database with a second runtime over the SAME
    // container and keychain.
    try shutdownAndWait(owned)
    let reopened = adoptRuntime(container: container, root: root, keychain: sharedKeychain)
    try startAndWait(reopened)
    let secondBox = try makeLoadedController(runtime: reopened)
    let webTwo = try XCTUnwrap(secondBox.webView)

    let nextProjection = try projection(webTwo)
    for (key, generation) in firstProjection {
      XCTAssertNotEqual(nextProjection[key], generation, "reopened owner receives a new generation")
    }

    let currentAgain = try bridgeRequest(webTwo, envelope: envelope(operation: "owner.current"))
    guard case .result(let againAccountEnvelope) = currentAgain else {
      XCTFail("owner.current after reopen must succeed, got \(currentAgain)")
      return
    }
    let ownerAfter = try XCTUnwrap(againAccountEnvelope["result"] as? [String: Any])
    XCTAssertNil(ownerAfter["accountId"])
    XCTAssertEqual(
      ownerAfter["ownerId"] as? String, ownerIdBefore,
      "the SAME authoritative owner identity must survive the reopen — no new business id")

    let listedAgain = try bridgeRequest(webTwo, envelope: envelope(operation: "session.list"))
    guard case .result(let againEnvelope) = listedAgain else {
      XCTFail("session.list after reopen must succeed, got \(listedAgain)")
      return
    }
    let againResult = try XCTUnwrap(againEnvelope["result"] as? [String: Any])
    let againSessions = try XCTUnwrap(againResult["sessions"] as? [[String: Any]])
    XCTAssertTrue(
      againSessions.contains { ($0["sessionId"] as? String) == sessionId },
      "the session must be durable across a runtime reopen on the same owner database")
    secondBox.revokeAndStop(self)
    try shutdownAndWait(reopened)
  }

  // MARK: - Protocol refusals (the shared dispatcher's own)

  func testMalformedUnknownAndCursorRefusalsAreDispatcherFailures() throws {
    let (container, root) = try makeContainer(label: "refusals")
    let owned = adoptRuntime(
      container: container, root: root, keychain: makeKeychain(label: "refusals"))
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned)
    let web = try XCTUnwrap(box.webView)

    func assertFailureCode(
      _ envelope: [String: Any], _ expected: String, _ message: String,
      file: StaticString = #filePath, line: UInt = #line
    ) throws {
      let outcome = try bridgeRequest(web, envelope: envelope)
      guard case .failure(let envelopeResponse) = outcome else {
        XCTFail("\(message) — expected a failure envelope, got \(outcome)", file: file, line: line)
        return
      }
      XCTAssertEqual(
        (envelopeResponse["failure"] as? [String: Any])?["code"] as? String, expected,
        message, file: file, line: line)
    }

    // Unknown operation (agent execution does not exist on the bridge).
    try assertFailureCode(
      envelope(operation: "agent.run"), "mobile_bridge_unknown_operation",
      "an operation outside the vocabulary is refused by name")
    for operation in ["agenda.snapshot", "contact.list", "todo.list", "account.todos"] {
      try assertFailureCode(envelope(operation: operation, payload: [:]), "mobile_bridge_unknown_operation", operation)
    }
    // Foreign protocol major: refused, never negotiated down.
    try assertFailureCode(
      envelope(operation: "host.describe", major: 2),
      "mobile_bridge_protocol_incompatible",
      "a foreign protocol major is refused")
    // host.describe takes NO payload.
    try assertFailureCode(
      envelope(operation: "host.describe", payload: ["unexpected": 1]),
      "mobile_bridge_malformed_envelope",
      "host.describe takes no payload")
    // afterCursor on a non-stream operation.
    try assertFailureCode(
      envelope(operation: "owner.current", afterCursor: "cursor-1"),
      "mobile_bridge_malformed_envelope",
      "afterCursor is refused on non-stream operations")
    // Malformed correlation key.
    try assertFailureCode(
      envelope(operation: "host.describe", key: "not-a-key"),
      "mobile_bridge_malformed_envelope",
      "a non-nb key is refused")
    // Stream operations exist in the vocabulary but have NO handler in
    // this host — the honest operation_unavailable, never a fake stream.
    try assertFailureCode(
      envelope(operation: "host.events"), "mobile_bridge_operation_unavailable",
      "host.events has no native facility and must say so")
    // Malformed payload shape for a domain operation.
    try assertFailureCode(
      envelope(operation: "session.history", payload: 42),
      "mobile_bridge_malformed_envelope",
      "a non-object payload is refused")
  }

  // MARK: - No secret may ever cross

  func testMissingVaultKeepsOwnerAndModelOperationsUnavailable() throws {
    let (container, root) = try makeContainer(label: "provider-key")
    let owned = registerOwnedRuntime(
      RuntimeFixture(runtime: KeeTrustedRuntime(
        container: container, keychainStore: makeKeychain(label: "provider-key"))),
      root: root)
    let facts = try startAndWait(owned, expectingIdentityReady: false)
    XCTAssertEqual(facts.engineReason, "trusted_facility_invalid")
    XCTAssertFalse(facts.sqliteOpen)
    XCTAssertFalse(secretsPresent(owned))
    let box = try makeLoadedController(runtime: owned)
    let web = try XCTUnwrap(box.webView)

    let owner = try bridgeRequest(web, envelope: envelope(operation: "owner.current"))
    XCTAssertEqual(failureCode(owner), "mobile_bridge_operation_unavailable")

    let outcome = try bridgeRequest(
      web,
      envelope: envelope(
        operation: "model.provider.save",
        payload: [
          "providerKey": "openai",
          "name": "OpenAI",
          "baseUrl": "https://api.example.com",
          "apiKey": "sk-fixture-secret-value-1"
        ]))
    guard case .failure(let envelopeResponse) = outcome else {
      XCTFail("model.provider.save with apiKey must fail, got \(outcome)")
      return
    }
    XCTAssertEqual(failureCode(outcome), "mobile_bridge_operation_unavailable")
    XCTAssertFalse(
      String(describing: envelopeResponse).contains("sk-fixture-secret-value-1"),
      "the API key must never appear anywhere in the response")
  }

  // MARK: - Phase 4C3B: the native credential vault, wired into shared providers

  /**
   * Positive end-to-end provider flow with the native vault WIRED exactly as
   * production assembles it (ONE store, ONE vault over it — the same shape
   * `KeeCoAppHost.assembleRuntime` builds): a REAL WK document saves a
   * provider WITH an api key, the shared entry seals it through the native
   * `secrets` facility, and only the truthful masked views come back — no
   * plaintext, no masked preview, no envelope ref anywhere in the responses.
   */
  func testModelProviderSaveWithApiKeySealsThroughWiredNativeVault() throws {
    let (container, root) = try makeContainer(label: "provider-seal")
    let keychain = makeKeychainWithBackend(label: "provider-seal")
    let owned = adoptRuntime(container: container, root: root, keychain: keychain.store)
    try startAndWait(owned)
    XCTAssertTrue(
      secretsPresent(owned), "the wired runtime must publish the secrets facility")
    let box = try makeLoadedController(runtime: owned)
    let web = try XCTUnwrap(box.webView)
    let secret = "sk-fixture-vault-secret-1"

    let saved = try bridgeRequest(
      web,
      envelope: envelope(
        operation: "model.provider.save",
        payload: [
          "providerKey": "openai",
          "name": "OpenAI",
          "baseUrl": "https://api.example.com",
          "apiKey": secret
        ]))
    guard case .result(let savedEnvelope) = saved else {
      XCTFail("model.provider.save with apiKey over the wired vault must succeed, got \(saved)")
      return
    }
    let provider = try XCTUnwrap(
      (savedEnvelope["result"] as? [String: Any])?["provider"] as? [String: Any])
    XCTAssertEqual(provider["hasCredential"] as? Bool, true)
    XCTAssertEqual(provider["credentialStatus"] as? String, "ok")
    XCTAssertNil(provider["apiKeyPreview"], "no masked plaintext may cross the bridge")
    XCTAssertFalse(
      String(describing: savedEnvelope).contains(secret),
      "the api key must never appear in the save response")
    // ProviderView exposes `id` (the entity id) — providerId is the MODEL
    // payload/ModelView relation field, not a ProviderView key.
    let providerId = try XCTUnwrap(provider["id"] as? String)

    let modelSaved = try bridgeRequest(
      web,
      envelope: envelope(
        operation: "model.model.save",
        payload: [
          "providerId": providerId,
          "modelId": "fixture-chat",
          "displayName": "Fixture Chat"
        ]))
    guard case .result = modelSaved else {
      XCTFail("model.model.save must succeed, got \(modelSaved)")
      return
    }

    let defaulted = try bridgeRequest(
      web,
      envelope: envelope(
        operation: "model.settings.save", payload: ["defaultModelId": "fixture-chat"]))
    guard case .result(let defaultEnvelope) = defaulted else {
      XCTFail("model.settings.save must succeed, got \(defaulted)")
      return
    }
    XCTAssertEqual(
      (defaultEnvelope["result"] as? [String: Any])?["defaultModelId"] as? String,
      "fixture-chat")

    let settings = try bridgeRequest(web, envelope: envelope(operation: "model.settings.get"))
    guard case .result(let settingsEnvelope) = settings else {
      XCTFail("model.settings.get must succeed, got \(settings)")
      return
    }
    let settingsResult = try XCTUnwrap(settingsEnvelope["result"] as? [String: Any])
    XCTAssertEqual(settingsResult["defaultModelId"] as? String, "fixture-chat")
    let providers = try XCTUnwrap(settingsResult["providers"] as? [[String: Any]])
    XCTAssertEqual(providers.count, 1, "exactly the provider this test created")
    // Guarded first: an unexpected count must fail bounded, not trap.
    let listedProvider = try XCTUnwrap(providers.first)
    XCTAssertEqual(listedProvider["hasCredential"] as? Bool, true)
    XCTAssertEqual(
      listedProvider["credentialStatus"] as? String, "ok",
      "a decryptable sealed credential must report the truthful ok status")
    XCTAssertNil(listedProvider["apiKeyPreview"])
    XCTAssertFalse(
      String(describing: settingsEnvelope).contains(secret),
      "the api key must never appear in the settings view")
    // No credential REF crosses either: the ProviderView wire shape carries
    // no credentialRef field, and neither response mentions it.
    XCTAssertFalse(
      String(describing: savedEnvelope).contains("credentialRef"),
      "the save response must not carry the credential ref")
    XCTAssertFalse(
      String(describing: settingsEnvelope).contains("credentialRef"),
      "the settings view must not carry the credential ref")

    // Key authority: EXACTLY ONE keychain item — the vault keyring (the one
    // explicitly permitted master-key enrollment); NO per-credential items
    // exist, and the persisted ring never carries the plaintext.
    XCTAssertEqual(
      keychain.backend.storage.count, 1,
      "only the vault keyring item may exist in the keychain")
    let ring = try XCTUnwrap(keychain.backend.storage[KeeCredentialVault.keyringKey])
    XCTAssertFalse(
      String(decoding: ring, as: UTF8.self).contains(secret),
      "the persisted keyring must not contain the api key plaintext")

    // Retain the engine BEFORE shutdown: the runtime drops its own
    // reference while closing, and the 4C3B-R1 lifecycle check below must
    // exercise the ENGINE's own teardown path (not a gone-engine shortcut).
    let engine = try XCTUnwrap(owned.runtime.engine)
    box.revokeAndStop(self)
    try shutdownAndWait(owned)
    // Teardown releases the retained secrets facility JSValue (and its
    // seal/open blocks) together with the context — on a still-alive engine
    // the native-only presence probe must report absence. Bounded
    // main-queue completion; no JSC blocking.
    XCTAssertFalse(
      secretsPresent(engine: engine),
      "teardown must release the secrets facility with its context")
  }
  /**
   * Reopen on the SAME owner database and the SAME keychain with a FRESH
   * vault instance: the shared owner's identifiers survive — account id,
   * provider id, the model's ENTITY id (distinct from the external modelId
   * string) and its provider relation, and the default-model preference —
   * and the sealed credential stays decryptable because the keyring is
   * RE-READ from the persisted keychain: the durable authority is persisted
   * state, not a live-vault memory artifact.
   */
  func testSealedCredentialModelAndDefaultSurviveRuntimeReopenOnSameOwnerDatabaseAndKeychain() throws {
    let (container, root) = try makeContainer(label: "vault-reopen")
    let keychain = makeKeychainWithBackend(label: "vault-reopen")
    let first = adoptRuntime(container: container, root: root, keychain: keychain.store)
    try startAndWait(first)
    let firstBox = try makeLoadedController(runtime: first)
    let web = try XCTUnwrap(firstBox.webView)
    let secret = "sk-fixture-vault-durable-1"

    let current = try bridgeRequest(web, envelope: envelope(operation: "owner.current"))
    guard case .result(let currentEnvelope) = current else {
      XCTFail("owner.current must succeed, got \(current)")
      return
    }
    let ownerId = try XCTUnwrap(
      (currentEnvelope["result"] as? [String: Any])?["ownerId"] as? String)

    let saved = try bridgeRequest(
      web,
      envelope: envelope(
        operation: "model.provider.save",
        payload: [
          "providerKey": "openai",
          "name": "OpenAI",
          "baseUrl": "https://api.example.com",
          "apiKey": secret
        ]))
    guard case .result(let savedEnvelope) = saved else {
      XCTFail("model.provider.save must succeed, got \(saved)")
      return
    }
    let provider = try XCTUnwrap(
      (savedEnvelope["result"] as? [String: Any])?["provider"] as? [String: Any])
    let providerId = try XCTUnwrap(provider["id"] as? String)

    let modelSaved = try bridgeRequest(
      web,
      envelope: envelope(
        operation: "model.model.save",
        payload: [
          "providerId": providerId,
          "modelId": "fixture-chat",
          "displayName": "Fixture Chat"
        ]))
    guard case .result(let modelEnvelope) = modelSaved else {
      XCTFail("model.model.save must succeed, got \(modelSaved)")
      return
    }
    let model = try XCTUnwrap(
      (modelEnvelope["result"] as? [String: Any])?["model"] as? [String: Any])
    // ModelView: the ENTITY id (the shared owner's own identifier for the
    // row) is distinct from the external modelId STRING — compare BOTH.
    let modelEntityId = try XCTUnwrap(model["id"] as? String)
    XCTAssertEqual(model["modelId"] as? String, "fixture-chat")
    XCTAssertEqual(model["providerId"] as? String, providerId)

    let defaulted = try bridgeRequest(
      web,
      envelope: envelope(
        operation: "model.settings.save", payload: ["defaultModelId": "fixture-chat"]))
    guard case .result = defaulted else {
      XCTFail("model.settings.save must succeed, got \(defaulted)")
      return
    }

    firstBox.revokeAndStop(self)
    try shutdownAndWait(first)

    let second = adoptRuntime(container: container, root: root, keychain: keychain.store)
    try startAndWait(second)
    let secondBox = try makeLoadedController(runtime: second)
    let webTwo = try XCTUnwrap(secondBox.webView)

    let currentAgain = try bridgeRequest(webTwo, envelope: envelope(operation: "owner.current"))
    guard case .result(let ownerEnvelope) = currentAgain else {
      XCTFail("owner.current after reopen must succeed, got \(currentAgain)")
      return
    }
    XCTAssertEqual(
      (ownerEnvelope["result"] as? [String: Any])?["ownerId"] as? String,
      ownerId,
      "the SAME authoritative owner identity must survive the reopen")

    let settings = try bridgeRequest(webTwo, envelope: envelope(operation: "model.settings.get"))
    guard case .result(let settingsEnvelope) = settings else {
      XCTFail("model.settings.get after reopen must succeed, got \(settings)")
      return
    }
    let settingsResult = try XCTUnwrap(settingsEnvelope["result"] as? [String: Any])
    XCTAssertEqual(
      settingsResult["defaultModelId"] as? String, "fixture-chat",
      "the default-model preference must survive the reopen")
    let providers = try XCTUnwrap(settingsResult["providers"] as? [[String: Any]])
    XCTAssertEqual(providers.count, 1)
    let listedProvider = try XCTUnwrap(providers.first)
    XCTAssertEqual(listedProvider["id"] as? String, providerId)
    XCTAssertEqual(listedProvider["hasCredential"] as? Bool, true)
    XCTAssertEqual(
      listedProvider["credentialStatus"] as? String, "ok",
      "the sealed credential must still DECRYPT through the re-read keyring")
    let models = try XCTUnwrap(settingsResult["models"] as? [[String: Any]])
    XCTAssertEqual(models.count, 1)
    let listedModel = try XCTUnwrap(models.first)
    XCTAssertEqual(
      listedModel["id"] as? String, modelEntityId,
      "the SAME authoritative model entity id must survive the reopen")
    XCTAssertEqual(listedModel["modelId"] as? String, "fixture-chat")
    XCTAssertEqual(listedModel["providerId"] as? String, providerId)
    XCTAssertFalse(
      String(describing: settingsEnvelope).contains(secret),
      "the api key must never appear in the reopened settings view")
    XCTAssertFalse(
      String(describing: settingsEnvelope).contains("credentialRef"),
      "the reopened settings view must not carry the credential ref")

    secondBox.revokeAndStop(self)
    try shutdownAndWait(second)
  }

  func testUnusableKeyAuthorityRefusesModelReadsUntilRestored() throws {
    let (container, root) = try makeContainer(label: "vault-authority")
    let keychain = makeKeychainWithBackend(label: "vault-authority")
    let owned = adoptRuntime(container: container, root: root, keychain: keychain.store)
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned)
    let web = try XCTUnwrap(box.webView)
    let secret = "sk-fixture-vault-authority-1"

    let saved = try bridgeRequest(
      web,
      envelope: envelope(
        operation: "model.provider.save",
        payload: [
          "providerKey": "openai",
          "name": "OpenAI",
          "baseUrl": "https://api.example.com",
          "apiKey": secret
        ]))
    guard case .result(let savedEnvelope) = saved else {
      XCTFail("model.provider.save must succeed, got \(saved)")
      return
    }
    XCTAssertEqual(
      ((savedEnvelope["result"] as? [String: Any])?["provider"] as? [String: Any])?["credentialStatus"] as? String,
      "ok")

    // The device key also uses this keyring, so losing it prevents owner revalidation.
    let request = envelope(operation: "model.settings.get")
    let ring = try XCTUnwrap(keychain.backend.storage.removeValue(
      forKey: KeeCredentialVault.keyringKey))
    XCTAssertEqual(failureCode(try bridgeRequest(web, envelope: request)), "mobile_bridge_operation_failed")
    XCTAssertNil(keychain.backend.storage[KeeCredentialVault.keyringKey])

    keychain.backend.storage[KeeCredentialVault.keyringKey] = ring
    keychain.backend.forcedCopyStatus = errSecInteractionNotAllowed
    XCTAssertEqual(failureCode(try bridgeRequest(web, envelope: request)), "mobile_bridge_operation_failed")
    keychain.backend.forcedCopyStatus = nil

    let restored = try bridgeRequest(web, envelope: request)
    guard case .result(let response) = restored else {
      return XCTFail("The original keyring must restore read access")
    }
    let providers = try XCTUnwrap((response["result"] as? [String: Any])?["providers"] as? [[String: Any]])
    XCTAssertEqual(providers.count, 1)
    let listed = try XCTUnwrap(providers.first)
    XCTAssertEqual(listed["hasCredential"] as? Bool, true)
    XCTAssertEqual(listed["credentialStatus"] as? String, "ok")
    XCTAssertFalse(String(describing: response).contains(secret))

    box.revokeAndStop(self)
    try shutdownAndWait(owned)
  }

  /**
   * The owner database — read ONLY after the runtime confirmed closed, by a
   * TEST-OWNED handle the ROOT owns from the moment it opens (strong
   * retention, close-first teardown before the root's coordinated unlink,
   * unlink refused while it is open) — stores the provider as ONE catalog
   * row whose record JSON carries ONLY the OPAQUE envelope ref (strict
   * {v,k,n,c,t}); no api-key plaintext exists. Tampering the tag (test-owned
   * data) and reopening proves the native CORRUPT refusal degrades to the
   * same truthful "unavailable" with hasCredential still TRUE — never a
   * silent empty or missing credential.
   */
  func testOwnerDatabaseStoresOpaqueRefAndTamperedEnvelopeStaysHonest() throws {
    let (container, root) = try makeContainer(label: "vault-ciphertext")
    let keychain = makeKeychainWithBackend(label: "vault-ciphertext")
    let owned = adoptRuntime(container: container, root: root, keychain: keychain.store)
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned)
    let web = try XCTUnwrap(box.webView)
    let secret = "sk-fixture-vault-cipher-1"

    let saved = try bridgeRequest(
      web,
      envelope: envelope(
        operation: "model.provider.save",
        payload: [
          "providerKey": "openai",
          "name": "OpenAI",
          "baseUrl": "https://api.example.com",
          "apiKey": secret
        ]))
    guard case .result(let savedEnvelope) = saved else {
      XCTFail("model.provider.save must succeed, got \(saved)")
      return
    }
    XCTAssertEqual(
      ((savedEnvelope["result"] as? [String: Any])?["provider"] as? [String: Any])?["credentialStatus"] as? String,
      "ok")
    let providerId = try XCTUnwrap(
      (((savedEnvelope["result"] as? [String: Any])?["provider"] as? [String: Any])?["id"]) as? String)

    box.revokeAndStop(self)
    try shutdownAndWait(owned)

    // Test-owned read AFTER the confirmed close. The handle is ROOT-OWNED
    // from the moment it opens (strong retention — a deinit is not a
    // confirmed close; the root refuses to unlink while it is open), and
    // this close-first teardown, registered IMMEDIATELY so it runs BEFORE
    // the root's coordinated unlink, covers even an early return below. A
    // failed close keeps the handle open and the root retained — fixed
    // diagnostics, no ignored errors.
    let database = try KeeSqliteDatabase(path: container.databaseURL.path)
    root.addExtraDatabase(database)
    addTeardownBlock { [database] in
      guard !database.isClosed else { return }
      do {
        try database.closeReportingFailure()
      } catch {
        XCTFail("the test-owned database handle failed to close — root retained")
      }
    }
    // The shared SQLite catalog keeps each provider's sealed credential in
    // model_providers.credential_ref.
    let read = try database.execute(
      "SELECT credential_ref FROM model_providers WHERE id = ?",
      params: [.text(providerId)])
    XCTAssertEqual(read.rows.count, 1)
    let storedRow = try XCTUnwrap(read.rows.first)
    let ref: String
    switch storedRow["credential_ref"] {
    case .text(let text): ref = text
    default:
      XCTFail("the provider credential must be stored as text")
      return
    }
    let boundPrefix = "provider:v2:"
    guard
      ref.hasPrefix(boundPrefix),
      let object = (try? JSONSerialization.jsonObject(with: Data(ref.dropFirst(boundPrefix.count).utf8))) as? [String: Any],
      Set(object.keys) == ["v", "k", "n", "c", "t"], object["v"] as? Int == 2
    else {
      XCTFail("the stored credentialRef must be the strict versioned envelope shape")
      return
    }
    // Bool-only assertions: no plaintext (or envelope/key material) ever
    // appears in a failure diagnostic.
    XCTAssertFalse(
      ref.contains(secret), "no api-key plaintext may be stored in SQLite")
    let plaintext = try database.execute(
      "SELECT COUNT(*) AS leaked FROM model_providers WHERE id = ? AND ("
        + "instr(name, ?) > 0 OR instr(base_url, ?) > 0 OR instr(credential_ref, ?) > 0)",
      params: [.text(providerId), .text(secret), .text(secret), .text(secret)])
    switch plaintext.rows.first?["leaked"] {
    case .integer(let count):
      XCTAssertEqual(count, 0, "the provider row must be free of the api-key plaintext")
    default:
      XCTFail("the plaintext probe must come back as an integer")
    }

    // Tamper the envelope TAG's first base64 character (still canonical,
    // still the exact shape): the GCM tag check must fail as the typed
    // CORRUPT refusal — never a fallback, never empty.
    guard var tag = object["t"] as? String, tag.count >= 2 else {
      XCTFail("the stored envelope must carry a bounded string tag")
      return
    }
    tag.replaceSubrange(
      tag.startIndex...tag.startIndex,
      with: tag[tag.startIndex] == "A" ? "B" : "A")
    let tamperedEnvelope = try JSONSerialization.data(
      withJSONObject: [
        "v": object["v"] as Any, "k": object["k"] as Any, "n": object["n"] as Any,
        "c": object["c"] as Any, "t": tag
      ],
      options: [.withoutEscapingSlashes])
    let update = try database.execute(
      "UPDATE model_providers SET credential_ref = ? WHERE id = ?",
      params: [
        .text(boundPrefix + String(decoding: tamperedEnvelope, as: UTF8.self)), .text(providerId)
      ])
    XCTAssertEqual(update.changes, 1)
    do {
      try database.closeReportingFailure()
    } catch {
      XCTFail("closing the test-owned handle must succeed before the reopen")
      return
    }
    XCTAssertTrue(database.isClosed, "the test-owned handle must close before the reopen")

    let reopened = adoptRuntime(container: container, root: root, keychain: keychain.store)
    try startAndWait(reopened)
    let secondBox = try makeLoadedController(runtime: reopened)
    let webTwo = try XCTUnwrap(secondBox.webView)

    let settings = try bridgeRequest(webTwo, envelope: envelope(operation: "model.settings.get"))
    guard case .result(let settingsEnvelope) = settings else {
      XCTFail("model.settings.get after tampering must succeed, got \(settings)")
      return
    }
    XCTAssertFalse(
      String(describing: settingsEnvelope).contains(secret),
      "the api key must never appear in the tampered view")
    let providers = try XCTUnwrap(
      (settingsEnvelope["result"] as? [String: Any])?["providers"] as? [[String: Any]])
    XCTAssertEqual(providers.count, 1, "the tampered row is never converted to no-key")
    let listedProvider = try XCTUnwrap(providers.first)
    XCTAssertEqual(listedProvider["hasCredential"] as? Bool, true)
    XCTAssertEqual(
      listedProvider["credentialStatus"] as? String, "unavailable",
      "a tag-failed envelope degrades to the truthful unavailable status")

    secondBox.revokeAndStop(self)
    try shutdownAndWait(reopened)
  }

  /**
   * RECOVERABLE post-seal catalog write failure (4C3B-R2, truthful path):
   * the real mobile owner sequence for model.provider.save with an apiKey is
   * entry validation → SERVICE SEAL (the native facility call that
   * first-enrolls the master ring) → coordinate (serialization only, no
   * transaction) → conflict SELECT → the catalog-entry INSERT — ONE atomic
   * SQL statement issued through the driver's query path. An injected owned
   * SQLite edge refuses THAT INSERT exactly once (a real statement failure
   * AFTER the successful seal — not payload validation, not a fake
   * responder): by statement atomicity no provider/credential row comes to
   * exist, the ONLY durable side effect is the single permitted master-key
   * enrollment (no per-credential items exist by design), and the retry
   * through the recovered edge succeeds. The synchronized refusal counter is
   * observed by the test — exactly 1 — proving setup consumed nothing and
   * the retry consumed nothing.
   */
  func testProviderSavePostSealCatalogWriteFailureLeavesNoRowAndRecovers() throws {
    let (container, root) = try makeContainer(label: "vault-write-failure")
    let keychain = makeKeychainWithBackend(label: "vault-write-failure")
    var injectedEdge: FirstCatalogInsertFailingEdge?
    let owned = adoptRuntime(
      container: container, root: root, keychain: keychain.store,
      edgeFactory: { database in
        let edge = FirstCatalogInsertFailingEdge(database: database)
        injectedEdge = edge
        return edge
      })
    try startAndWait(owned)
    let edge = try XCTUnwrap(
      injectedEdge, "adoption must have constructed the injected edge")
    let box = try makeLoadedController(runtime: owned)
    let web = try XCTUnwrap(box.webView)
    let secret = "sk-fixture-vault-rollback-1"

    func providerSavePayload() -> [String: Any] {
      [
        "providerKey": "openai",
        "name": "OpenAI",
        "baseUrl": "https://api.example.com",
        "apiKey": secret
      ]
    }

    // The seal ran first (the master-ring enrollment below proves it), the
    // atomic catalog INSERT then failed: the whole save is an honest
    // operation failure — never a success, never the secret back.
    let failed = try bridgeRequest(
      web, envelope: envelope(operation: "model.provider.save", payload: providerSavePayload()))
    guard case .failure(let failureEnvelope) = failed else {
      XCTFail("the post-seal insert failure must surface as an operation failure, got \(failed)")
      return
    }
    XCTAssertEqual(
      (failureEnvelope["failure"] as? [String: Any])?["code"] as? String,
      "mobile_bridge_operation_failed")
    XCTAssertFalse(
      String(describing: failureEnvelope).contains(secret),
      "the api key must never appear in the failure response")
    XCTAssertEqual(
      edge.refusalCount, 1,
      "the injection must have been consumed exactly once by the failed save")

    // The seal DID happen — the keychain holds EXACTLY the ONE permitted
    // master-key enrollment item; the failed write left NO per-credential
    // item behind (there are none by design, and no orphaned state).
    XCTAssertEqual(
      keychain.backend.storage.count, 1,
      "exactly the single permitted master-key enrollment may persist")
    XCTAssertNotNil(keychain.backend.storage[KeeCredentialVault.keyringKey])

    // The shared view is truthful after the failed write: NO provider row.
    let settings = try bridgeRequest(web, envelope: envelope(operation: "model.settings.get"))
    guard case .result(let settingsEnvelope) = settings else {
      XCTFail("model.settings.get after the failed write must succeed, got \(settings)")
      return
    }
    let settingsResult = try XCTUnwrap(settingsEnvelope["result"] as? [String: Any])
    XCTAssertEqual(
      (settingsResult["providers"] as? [Any])?.count, 0,
      "the failed provider write must leave no row")

    // Recovery through the REAL shared path (the edge forwards everything
    // after its single refusal): the same save now succeeds and decrypts.
    let retried = try bridgeRequest(
      web, envelope: envelope(operation: "model.provider.save", payload: providerSavePayload()))
    guard case .result(let retriedEnvelope) = retried else {
      XCTFail("the retried save through the recovered edge must succeed, got \(retried)")
      return
    }
    let provider = try XCTUnwrap(
      (retriedEnvelope["result"] as? [String: Any])?["provider"] as? [String: Any])
    XCTAssertEqual(provider["hasCredential"] as? Bool, true)
    XCTAssertEqual(provider["credentialStatus"] as? String, "ok")
    XCTAssertEqual(
      edge.refusalCount, 1, "the successful retry must not consume another refusal")

    box.revokeAndStop(self)
    try shutdownAndWait(owned)

    // Owned-DB confirmation AFTER the confirmed close (root-owned handle,
    // close-first teardown before the coordinated unlink): exactly ONE
    // provider row exists — the recovered save.
    let database = try KeeSqliteDatabase(path: container.databaseURL.path)
    root.addExtraDatabase(database)
    addTeardownBlock { [database] in
      guard !database.isClosed else { return }
      do {
        try database.closeReportingFailure()
      } catch {
        XCTFail("the test-owned database handle failed to close — root retained")
      }
    }
    let rows = try database.execute(
      "SELECT COUNT(*) AS provider_rows FROM model_providers WHERE deleted = 0")
    switch rows.rows.first?["provider_rows"] {
    case .integer(let count):
      XCTAssertEqual(
        Int(count), 1, "only the recovered save's provider row may persist")
    default:
      XCTFail("the provider row count must come back as an integer")
    }
    do {
      try database.closeReportingFailure()
    } catch {
      XCTFail("closing the test-owned handle must succeed")
      return
    }
    XCTAssertTrue(database.isClosed)
  }

  /**
   * Phase-4C3B-R2 fixture edge: refuses the catalog-entry INSERT that
   * follows a successful native seal EXACTLY ONCE (a synchronized, test
   * observable refusal counter), then forwards every statement to the real
   * edge. No fake responder; no shared-owner mutation. Bootstrap and the
   * built-in agent catalog write NO catalog entries, so the first matching
   * INSERT is the test's provider save.
   */
  private final class FirstCatalogInsertFailingEdge: KeeTrustedSqliteEdge {
    private let inner: KeeSqliteDatabaseEdge
    private let lock = NSLock()
    private var refusals = 0
    init(database: KeeSqliteDatabase) {
      inner = KeeSqliteDatabaseEdge(database: database)
    }
    var path: String { inner.path }
    var exclusive: Bool { inner.exclusive }
    var isClosed: Bool { inner.isClosed }
    var refusalCount: Int {
      lock.lock()
      defer { lock.unlock() }
      return refusals
    }
    func execute(
      _ sql: String, params: [KeeSqliteDatabase.Value]
    ) throws -> KeeSqliteDatabase.Outcome {
      lock.lock()
      let shouldRefuse = refusals == 0 && sql.contains("INSERT INTO model_providers")
      if shouldRefuse { refusals += 1 }
      lock.unlock()
      if shouldRefuse {
        throw KeeCoHostError(code: .sqliteStepFailed, detail: "fixture catalog insert failure")
      }
      return try inner.execute(sql, params: params)
    }
    func executeScript(_ sql: String) throws { try inner.executeScript(sql) }
    func close() throws { try inner.close() }
  }

  /**
   * Secrets-facility boundary at the NATIVE edge (engine probes over the
   * real carrier; no WK document needed): strings ONLY — an integer and an
   * object whose `toString` GETTER must never run are refused — and the
   * bounds are enforced BEFORE any parsing or crypto work. Every refusal is
   * the fixed KIND-classified message (never the value), `open` never
   * returns null, and the same facility round-trips real CryptoKit sealing
   * at the exact plaintext bound.
   */
  func testSecretsFacilityBoundaryRefusesNonStringAndOversizedValues() throws {
    let (container, root) = try makeContainer(label: "vault-boundary")
    let keychain = makeKeychainWithBackend(label: "vault-boundary")
    let owned = adoptRuntime(container: container, root: root, keychain: keychain.store)
    try startAndWait(owned)
    XCTAssertTrue(secretsPresent(owned))

    // Real roundtrip through the SAME facility object the shared entries bind.
    let sealed = secretsProbeResult(
      owned, operation: "seal", argument: .text("boundary-marker-plaintext"))
    XCTAssertNil(sealed.message, "the marker seal must succeed")
    let envelopeText = try XCTUnwrap(sealed.returned)
    XCTAssertFalse(
      envelopeText.contains("boundary-marker-plaintext"),
      "the envelope must not carry the plaintext")
    let opened = secretsProbeResult(owned, operation: "open", argument: .text(envelopeText))
    XCTAssertNil(opened.message)
    XCTAssertEqual(opened.returned, "boundary-marker-plaintext")

    // The exact plaintext bound still seals; one more character does not.
    let atBound = secretsProbeResult(
      owned, operation: "seal", argument: .padded(KeeCredentialVault.maxPlaintextBytes))
    XCTAssertNil(atBound.message, "the exact plaintext bound must seal")
    XCTAssertNotNil(atBound.returned)
    let overBound = secretsProbeResult(
      owned, operation: "seal", argument: .padded(KeeCredentialVault.maxPlaintextBytes + 1))
    XCTAssertNil(overBound.returned)
    XCTAssertTrue(
      overBound.message?.hasPrefix("keeco_secret_seal_failed: CORRUPT") == true,
      "an oversized seal is the typed CORRUPT refusal, got \(String(describing: overBound.message))")

    func assertRefusal(
      _ operation: String,
      _ result: (returned: String?, message: String?, getterRan: Bool),
      contains detail: String,
      valueMustNotAppear value: String,
      file: StaticString = #filePath, line: UInt = #line
    ) {
      XCTAssertNil(result.returned, "a refused call returns no value", file: file, line: line)
      guard let message = result.message else {
        XCTFail("the refusal must carry the fixed message", file: file, line: line)
        return
      }
      XCTAssertTrue(
        message.hasPrefix("keeco_secret_\(operation)_failed: CORRUPT"),
        "the refusal must be the KIND-classified fixed message, got \(message)",
        file: file, line: line)
      XCTAssertTrue(message.contains(detail), file: file, line: line)
      XCTAssertFalse(
        message.contains(value), "the refusal never carries the value", file: file, line: line)
      XCTAssertFalse(
        result.getterRan, "a hostile toString getter must never run", file: file, line: line)
    }

    assertRefusal(
      "seal", secretsProbeResult(owned, operation: "seal", argument: .integer(123_456)),
      contains: "not a string", valueMustNotAppear: "123456")
    assertRefusal(
      "seal", secretsProbeResult(owned, operation: "seal", argument: .objectWithToStringGetter),
      contains: "not a string", valueMustNotAppear: "boundary-marker")
    assertRefusal(
      "open", secretsProbeResult(owned, operation: "open", argument: .integer(7)),
      contains: "not a string", valueMustNotAppear: "boundary-marker")
    assertRefusal(
      "open",
      secretsProbeResult(
        owned, operation: "open", argument: .objectWithToStringGetter),
      contains: "not a string", valueMustNotAppear: "boundary-marker")
    assertRefusal(
      "open",
      secretsProbeResult(
        owned, operation: "open", argument: .padded(KeeCredentialVault.maxEnvelopeBytes + 1)),
      contains: "out of bound", valueMustNotAppear: "boundary-marker")
    // A malformed ref is the native CORRUPT refusal (tag/shape failures are
    // never null, never an empty string).
    let malformed = secretsProbeResult(
      owned, operation: "open", argument: .text("definitely-not-an-envelope"))
    XCTAssertNil(malformed.returned)
    XCTAssertTrue(
      malformed.message?.hasPrefix("keeco_secret_open_failed: CORRUPT") == true,
      "a malformed ref is the typed CORRUPT refusal, got \(String(describing: malformed.message))")
  }

  /**
   * Production assembly, proven WITHOUT booting the production container or
   * the production Keychain namespace: the SAME `KeeCoAppHost.assembleRuntime`
   * factory the production private init calls, assembled over a TEST
   * container and a fake keychain, must publish the native secrets facility
   * (a REAL vault dependency — no fake facility, no browser flag) and still
   * complete the real shared identity bootstrap.
   */
  func testProductionAssemblyWiresTheNativeVaultThroughTheFactorySeam() throws {
    let (container, root) = try makeContainer(label: "assembly-wiring")
    let keychain = makeKeychainWithBackend(label: "assembly-wiring")
    let owned = registerOwnedRuntime(
      RuntimeFixture(runtime: KeeCoAppHost.assembleRuntime(
        container: container, keychainStore: keychain.store)),
      root: root)
    try startAndWait(owned)
    XCTAssertTrue(
      secretsPresent(owned),
      "the production assembly must inject the native vault dependency")
  }

  // MARK: - Admission gating: describe stays, domains honestly unavailable

  func testSuspendedAdmissionServesDescribeWithFalseReadinessAndGatesDomains() throws {
    let (container, root) = try makeContainer(label: "suspend-gate")
    let owned = adoptRuntime(
      container: container, root: root, keychain: makeKeychain(label: "suspend-gate"))
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned)
    let web = try XCTUnwrap(box.webView)

    // Baseline: the domain operation works while admitted.
    let before = try bridgeRequest(web, envelope: envelope(operation: "session.list"))
    guard case .result = before else {
      XCTFail("session.list must succeed while admitted, got \(before)")
      return
    }

    // Background suspension: the REAL drain chain must complete.
    let drained = XCTestExpectation(description: "background drain")
    var drainOutcome: KeeTrustedRuntime.DrainOutcome?
    owned.runtime.suspendForBackground(deadline: 10) { outcome in
      drainOutcome = outcome
      drained.fulfill()
    }
    XCTAssertEqual(XCTWaiter.wait(for: [drained], timeout: 30), .completed)
    XCTAssertEqual(drainOutcome, .drained, "the shared suspend chain must drain")

    // The handshake still answers — with the truthful live capabilities:
    // a suspended runtime is NOT a verified mobile runtime.
    let describe = try bridgeRequest(web, envelope: envelope(operation: "host.describe"))
    guard case .result(let describeEnvelope) = describe else {
      XCTFail("host.describe must answer while suspended, got \(describe)")
      return
    }
    let capabilities = try XCTUnwrap(
      (describeEnvelope["result"] as? [String: Any])?["capabilities"] as? [String: Any])
    XCTAssertEqual(
      capabilities["verified_mobile_runtime"] as? Bool, false,
      "suspended admission must publish verified_mobile_runtime = false")

    // Every DOMAIN operation is honestly unavailable — no fake empty list.
    let gated = try bridgeRequest(web, envelope: envelope(operation: "session.list"))
    XCTAssertEqual(
      failureCode(gated), "mobile_bridge_operation_unavailable",
      "a gated domain operation must answer operation_unavailable while suspended")

    // Foreground resume reopens admission only after the ACTUAL shared
    // resume; the capability flips true and the domain operation works.
    owned.runtime.resumeFromBackground()
    XCTAssertTrue(
      spinMainLoop(until: { owned.runtime.facts().admission == "active" }, timeout: 30),
      "admission must reopen after the real resume")
    let describeAgain = try bridgeRequest(web, envelope: envelope(operation: "host.describe"))
    guard case .result(let describeAgainEnvelope) = describeAgain else {
      XCTFail("host.describe after resume must answer, got \(describeAgain)")
      return
    }
    let capabilitiesAgain = try XCTUnwrap(
      (describeAgainEnvelope["result"] as? [String: Any])?["capabilities"] as? [String: Any])
    XCTAssertEqual(
      capabilitiesAgain["verified_mobile_runtime"] as? Bool, true,
      "an actually resumed runtime IS verified again")
    let after = try bridgeRequest(web, envelope: envelope(operation: "session.list"))
    guard case .result = after else {
      XCTFail("session.list must succeed after resume, got \(after)")
      return
    }
    box.revokeAndStop(self)
    try shutdownAndWait(owned)
  }

  func testForegroundRenewsExpiredLocalSessionAndRestoresWorkspaceReads() throws {
    let (container, root) = try makeContainer(label: "expiry")
    let clock = InjectableEpochClock()
    let keychain = makeKeychain(label: "expiry")
    let owned = adoptRuntime(
      container: container, root: root, keychain: keychain, engineClock: { clock.now })
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)

    func read(_ operation: String, _ payload: [String: Any]? = nil) throws -> [String: Any] {
      let outcome = try bridgeRequest(web, envelope: envelope(operation: operation, payload: payload, minor: 23))
      guard case .result(let envelope) = outcome else {
        let facts = owned.runtime.facts()
        XCTFail("\(operation) failed: \(outcome) (\(facts.admission), \(facts.engineReason))")
        throw PreparationError.observationTimedOut
      }
      let result = try XCTUnwrap(envelope["result"] as? [String: Any])
      XCTAssertNotEqual(result["ok"] as? Bool, false, "\(operation): \(result["code"] ?? "unknown")")
      return result
    }
    guard observeAuthenticatedWorkspace(web).authPersistent else {
      return XCTFail("The mobile workspace must be authenticated before entering the background")
    }
    let before = try read("owner.current")
    let created = try read("project.create", ["name": "前台恢复验收", "commandKey": "expiry-project"])
    let projectId = try XCTUnwrap((created["project"] as? [String: Any])?["id"] as? String)
    let attachment = Data("手机本机文件验收".utf8)
    let upload = try read("attachment.begin", [
      "name": "前台恢复验收.txt", "mediaType": "text/plain", "sizeBytes": attachment.count
    ])
    let uploadId = try XCTUnwrap(upload["uploadId"] as? String)
    _ = try read("attachment.append", ["uploadId": uploadId, "offset": 0, "data": attachment.base64EncodedString()])
    let artifact = try read("attachment.commit", ["uploadId": uploadId])
    let fileId = try XCTUnwrap(artifact["id"] as? String)

    clock.advance(by: 43_200_000 + 1_000)
    let expired = try bridgeRequest(web, envelope: envelope(operation: "owner.current"))
    guard case .result(let expiredEnvelope) = expired else { return XCTFail("owner.current failed") }
    XCTAssertTrue(expiredEnvelope["result"] is NSNull)
    let drained = XCTestExpectation(description: "expired suspend drain")
    var drainOutcome: KeeTrustedRuntime.DrainOutcome?
    owned.runtime.suspendForBackground(deadline: 5) { outcome in
      drainOutcome = outcome
      drained.fulfill()
    }
    XCTAssertEqual(XCTWaiter.wait(for: [drained], timeout: 25), .completed)
    XCTAssertEqual(drainOutcome, .drained, "the expired session still drains for real")
    let gated = try bridgeRequest(web, envelope: envelope(operation: "project.list"))
    XCTAssertEqual(failureCode(gated), "mobile_bridge_operation_unavailable")
    owned.runtime.resumeFromBackground()
    XCTAssertTrue(
      spinMainLoop(
        until: {
          let facts = owned.runtime.facts()
          return facts.identityReady && facts.admission == "active"
        }, timeout: 30),
      "foreground renewal must restore verified identity")
    let capabilities = try read("host.describe")["capabilities"] as? [String: Bool]
    XCTAssertEqual(capabilities?["verified_mobile_runtime"], true)
    let renewed = try read("owner.current")
    XCTAssertEqual(renewed["ownerId"] as? String, before["ownerId"] as? String)
    XCTAssertEqual(renewed["deviceId"] as? String, before["deviceId"] as? String)
    let projects = try read("project.list")["projects"] as? [[String: Any]]
    XCTAssertTrue(projects?.contains(where: { $0["id"] as? String == projectId }) == true)
    XCTAssertNotNil(try read("session.list")["sessions"] as? [[String: Any]])
    XCTAssertNotNil(try read("model.default.get")["defaultModelId"] as? String)
    let peers = try read("peer.command", ["action": "sessions-list", "input": ["devicesOnly": true]])
    XCTAssertNotNil(peers["groups"] as? [[String: Any]])
    let directory = try read("files.list", ["query": "前台恢复验收", "type": "attachment"])
    let entries = try XCTUnwrap(directory["data"] as? [[String: Any]])
    XCTAssertEqual(entries.map { $0["id"] as? String }, [fileId])
    XCTAssertEqual((directory["access"] as? [String: Bool])?["manage"], false)
    let syncVersion = try XCTUnwrap(directory["syncVersion"] as? String)
    XCTAssertEqual(try read("files.version", [:])["version"] as? String, syncVersion)
    let entry = try read("files.get", ["kind": "attachment", "id": fileId])
    XCTAssertEqual(entry["name"] as? String, "前台恢复验收.txt")

    func open(_ path: String, showing predicate: String) {
      let clicked = spinMainLoop(until: {
        self.evaluateJSONObject(web, """
          (() => {
            const link = [...document.querySelectorAll('.mobile-home-shortcuts a')]
              .find(e => e.getAttribute('href') === \(jsLiteral(path)) && e.getClientRects().length);
            if (!link) {
              const home = [...document.querySelectorAll('button[aria-label="返回首页"]')]
                .find(e => e.getClientRects().length);
              home?.click();
              return '{}';
            }
            link?.click();
            return JSON.stringify({ clicked: !!link });
          })()
          """)?["clicked"] as? Bool == true
      }, timeout: 10)
      XCTAssertTrue(clicked, "The mobile navigation must open \(path)")
      XCTAssertTrue(spinMainLoop(until: {
        self.evaluateJSONObject(web, "JSON.stringify({visible: Boolean(\(predicate))})")?["visible"] as? Bool == true
      }, timeout: 15), "The mobile page must show data for \(path)")
    }
    open("/projects", showing: "document.querySelector('.mobile-project-rows')?.textContent.includes('前台恢复验收')")
    open("/files", showing: "document.querySelector('.files-page')?.innerText.includes('前台恢复验收.txt')")
    box.revokeAndStop(self)
    try shutdownAndWait(owned)
  }

  // MARK: - Honest absence before the runtime exists

  func testRequestBeforeRuntimeRejectsWithFixedGenericNativeCode() throws {
    // NO injected provider: the production default resolves the process
    // host, which is deliberately absent in the isolated test host. The
    // facade promise must reject with the FIXED generic code — the shared
    // client's carrier-failure path (its 3s retry policy then applies).
    let box = try makeLoadedController(runtime: nil)
    let web = try XCTUnwrap(box.webView)
    let outcome = try bridgeRequest(web, envelope: envelope(operation: "host.describe"))
    guard case .rejected(let message) = outcome else {
      XCTFail("a request with no runtime must reject, got \(outcome)")
      return
    }
    XCTAssertEqual(
      message, KeeCoHostPlugin.nativeBridgeUnavailableCode,
      "the rejection must carry the fixed generic native code only")
  }

  // MARK: - The native byte bound before the dispatcher

  func testEnvelopeOverTheSharedByteBoundIsRefusedBeforeDispatch() throws {
    let (container, root) = try makeContainer(label: "byte-bound")
    let owned = adoptRuntime(
      container: container, root: root, keychain: makeKeychain(label: "byte-bound"))
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned)
    let web = try XCTUnwrap(box.webView)

    // An envelope OVER the shared 256 KiB bound (262200 payload bytes plus
    // wrapper keys), with the whole carrier message still inside the
    // guard's widened route bound (256 KiB + 1 KiB): the PLUGIN's own byte
    // bound refuses it with the fixed code (a schema refusal would instead
    // RESOLVE a failure envelope — a rejection proves the byte bound fired
    // first, and no dispatcher work ran).
    let outcome = try bridgeRequest(
      web,
      envelope: envelope(
        operation: "session.create", payload: ["junk": String(repeating: "x", count: 262_200)]),
      timeout: 20)
    guard case .rejected(let message) = outcome else {
      XCTFail("an over-bound envelope must be refused before dispatch, got \(outcome)")
      return
    }
    XCTAssertEqual(
      message, KeeCoHostPlugin.nativeBridgeUnavailableCode,
      "the native byte bound refuses with the fixed generic code")
  }

  // MARK: - Escape-heavy and multibyte near-bound envelopes traverse the route

  func testEscapeHeavyAndMultibyteNearBoundEnvelopesTraverseTheRealRoute() throws {
    let (container, root) = try makeContainer(label: "escaping")
    let owned = adoptRuntime(
      container: container, root: root, keychain: makeKeychain(label: "escaping"))
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned)
    let web = try XCTUnwrap(box.webView)

    // session.history's sessionId has NO length cap in the shared schema,
    // so a near-bound envelope can be built around it. Both payloads are
    // valid UTF-8 far over 128 KiB with escape-heavy (quote + backslash,
    // each byte doubling under JSON escaping) and multibyte content: both
    // must TRAVERSE the guard (object transport — the wrapper serializes
    // the envelope ONCE, so escape-heavy content stays under the route
    // bound), the plugin bound, and the shared dispatcher's bound, and
    // reach the DOMAIN — which answers a typed shared failure for a
    // session that does not exist (never a transport rejection).
    let escapeHeavySession = String(repeating: "\\\"", count: 60_000)
    let escapeHeavy = try bridgeRequest(
      web, envelope: envelope(
        operation: "session.history", payload: ["sessionId": escapeHeavySession]),
      timeout: 20)
    XCTAssertEqual(
      failureCode(escapeHeavy), "mobile_bridge_operation_failed",
      "escape-heavy near-bound envelope must reach the domain entry (typed failure)")

    let multibyteSession = String(repeating: "あ", count: 60_000)
    let multibyte = try bridgeRequest(
      web, envelope: envelope(
        operation: "session.history", payload: ["sessionId": multibyteSession]),
      timeout: 20)
    XCTAssertEqual(
      failureCode(multibyte), "mobile_bridge_operation_failed",
      "multibyte near-bound envelope must reach the domain entry (typed failure)")
  }

  // MARK: - Real UI mount regression (4C2R5 diagnostic, refined 4C2R6)

  /**
   * TEST-ONLY controller subclass (4C2R5): appends one MAIN-FRAME
   * document-start script AFTER `super.capacitorDidLoad()` — i.e. after the
   * production facade — that installs CAPPED collectors for synchronous
   * errors, unhandled rejections and resource-load failures BEFORE the
   * bundled module scripts execute (document-start registration precedes
   * module evaluation). It observes only: error/rejection NAME plus a
   * fixed-length message prefix, and resource-load PUBLIC PATHNAMES
   * (origin and query dropped — no credentials, tokens, cookies or raw DB
   * content can cross). It adds no bridge surface, no fake backend, no DOM
   * or delegate replacement; the production navigation delegates stay
   * installed exactly as production wires them.
   *
   * 4D-R2 — DIAGNOSTIC INTERCEPTION (not product acceptance): React's
   * production root swallows render errors into `onUncaughtError` alone
   * (verified in the bundled react-dom 19.2.7: the callback is the only
   * notification, then the tree unmounts), and the shared main.tsx sends
   * that callback's error to `reportFrontendError`, which skips telemetry
   * on capacitor:// — so the original exception is invisible to every
   * page-level collector. The same document-start script therefore also
   * installs a minimal React-devtools hook shim; on the first successful
   * commit (the 加载中 fallback) it wraps the FiberRoot's `onUncaughtError`
   * ONCE — records a bounded {name, message, componentStack, exceptionStack}
   * plus explicit counters, then calls the ORIGINAL unchanged (same
   * this/arguments, any throw propagates). `exceptionStack` is the ORIGINAL
   * error's own `error.stack` (≤1200 chars): componentStack names React
   * component boundaries only and can omit the exact throwing function, so
   * the original stack pinpoints the throw site — captured under the same
   * exception safety as every other captured field. NO bundled asset, root
   * result or handler outcome changes; if the hook path is unavailable the
   * counters say so — absence
   * is never reported as "no error". The warmed/cold startup tests keep
   * their full bar (persistent authenticated marker + direct bridge leg);
   * this only makes the hidden exception visible in the SAME bounded
   * diagnostic JSON.
   */
  private final class UIStartupObservingController: KeeCoBridgeViewController {
    // Accessible to the enclosing test class (the observer-contract test
    // injects this exact script into its own bare WKWebView); the nested
    // type stays private, so the member never leaves this file's surface.
    fileprivate static let observerSource = """
      (function () {
        var state = {
          readyStateAtStart: document.readyState,
          errors: [],
          rejections: [],
          resourceFailures: []
        };
        var capped = function (value, limit) {
          if (typeof value !== 'string') return null;
          return value.slice(0, limit);
        };
        var pushCapped = function (list, entry) {
          if (list.length < 8) list.push(entry);
        };
        window.addEventListener('error', function (event) {
          if (event.target && event.target !== window) {
            // Resource load failure: the PUBLIC PATH ONLY — origin and
            // query are dropped before capture.
            var path = null;
            try {
              var raw = event.target.currentSrc
                || event.target.src
                || event.target.href;
              if (typeof raw === 'string' && raw.length > 0) {
                path = new URL(raw, location.href).pathname.slice(0, 200);
              }
            } catch (e) {}
            if (path) pushCapped(state.resourceFailures, { path: path });
            return;
          }
          var error = event.error;
          pushCapped(state.errors, {
            name: error && error.name ? capped(String(error.name), 64) : null,
            message: error && error.message
              ? capped(String(error.message), 200)
              : capped(String(event.message || ''), 200)
          });
        }, true);
        window.addEventListener('unhandledrejection', function (event) {
          var reason = event.reason;
          pushCapped(state.rejections, {
            name: reason && reason.name ? capped(String(reason.name), 64) : null,
            message: reason && reason.message
              ? capped(String(reason.message), 200)
              : capped(String(reason), 200)
          });
        });
        // 4D-R2 TEST-ONLY React root-error observation. The bundled
        // production react-dom 19.2.7 accepts a devtools hook only when
        // !isDisabled && supportsFiber, then calls inject() and later
        // onCommitFiberRoot(rendererId, fiberRoot, ...); the FiberRoot owns
        // `onUncaughtError` as a plain property, called with
        // (error, {componentStack}). The shim wraps that callback once on
        // the first successful commit: record bounded identity facts, then
        // forward to the original UNCHANGED. Counters make every absence
        // explicit — an empty capture with hookInstalled=false,
        // injectCalled=false or commitsSeen=0 is "not observed", never
        // "no error".
        state.reactObserver = {
          hookInstalled: false,
          injectCalled: false,
          commitsSeen: 0,
          rootCallbackWrapped: false,
          wrappedCalls: 0,
          capturedCount: 0,
          captured: [],
          unavailableReason: null
        };
        (function () {
          try {
            var existing = window.__REACT_DEVTOOLS_GLOBAL_HOOK__;
            if (existing !== undefined && existing !== null) {
              // Never replace an external devtools hook; the fixture
              // expects none, so this is recorded instead of swallowed.
              state.reactObserver.unavailableReason = 'existing_devtools_hook';
              return;
            }
            var wrappedRoots = new WeakSet();
            window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
              supportsFiber: true,
              inject: function () {
                state.reactObserver.injectCalled = true;
                return 1;
              },
              onCommitFiberRoot: function (rendererId, fiberRoot) {
                state.reactObserver.commitsSeen += 1;
                if (!fiberRoot || typeof fiberRoot !== 'object') return;
                var original = fiberRoot.onUncaughtError;
                if (typeof original !== 'function' || wrappedRoots.has(fiberRoot)) return;
                wrappedRoots.add(fiberRoot);
                fiberRoot.onUncaughtError = function (error, errorInfo) {
                  try {
                    state.reactObserver.wrappedCalls += 1;
                    if (state.reactObserver.captured.length < 8) {
                      var isError = error instanceof Error;
                      var componentStack =
                        errorInfo && typeof errorInfo.componentStack === 'string'
                          ? errorInfo.componentStack
                          : '';
                      // The ORIGINAL error's own stack, bounded:
                      // componentStack carries React component boundaries
                      // only and can omit the exact throwing function —
                      // error.stack pinpoints the throw site.
                      var exceptionStack =
                        isError && typeof error.stack === 'string'
                          ? error.stack.slice(0, 1200)
                          : '';
                      state.reactObserver.captured.push({
                        name: isError && error.name
                          ? String(error.name).slice(0, 64)
                          : error === null || error === undefined
                            ? 'non_error_throw'
                            : typeof error,
                        message:
                          isError && typeof error.message === 'string'
                            ? error.message.slice(0, 300)
                            : typeof error === 'string'
                              ? error.slice(0, 300)
                              : '',
                        componentStack: componentStack.slice(0, 800),
                        exceptionStack: exceptionStack
                      });
                      state.reactObserver.capturedCount = state.reactObserver.captured.length;
                    }
                  } catch (observerError) {
                    // The observer must never become a new error; the
                    // ORIGINAL callback below still runs.
                  }
                  // Forward UNCHANGED — same this and arguments; anything
                  // the original throws propagates exactly as without the
                  // wrap.
                  return original.apply(this, arguments);
                };
                state.reactObserver.rootCallbackWrapped = true;
              }
            };
            state.reactObserver.hookInstalled = true;
          } catch (observerError) {
            state.reactObserver.unavailableReason = 'observer_install_failed';
          }
        })();
        window.__keecoStartupDiagnostics = state;
      })();
      """

    override func capacitorDidLoad() {
      super.capacitorDidLoad()
      guard let webView else { return }
      webView.configuration.userContentController.addUserScript(
        WKUserScript(
          source: Self.observerSource,
          injectionTime: .atDocumentStart,
          forMainFrameOnly: true
        ))
    }
  }

  /** One bounded JSON-object read from the fixture's own page (main-frame
   *  script evaluation — never a foreign document). */
  private func evaluateJSONObject(_ web: WKWebView, _ script: String) -> [String: Any]? {
    let read = XCTestExpectation(description: "page fact read")
    var value: [String: Any]?
    web.evaluateJavaScript(script) { result, _ in
      if let text = result as? String,
        let data = text.data(using: .utf8),
        let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
      {
        value = object
      }
      read.fulfill()
    }
    guard XCTWaiter.wait(for: [read], timeout: 10) == .completed else { return nil }
    return value
  }

  /** The bounded page facts for the startup tests: document readiness, the
   *  ACTUAL #root child count and readable body text, the REAL shared-UI
   *  authentication facts from the current `WorkspaceMobileNav.tsx` sidebar
   *  (the Settings link is rendered only for authenticated accounts), or
   *  `WorkspaceNavigation.tsx` — the compact account tab
   *  `#workspace-mobile-tab-account` (reported only when actually VISIBLE —
   *  client rects, computed visibility/display; rendered for authenticated
   *  AND guest users, so never an auth proof by itself), the rendered account sheet
   *  `#workspace-mobile-account-sheet` with its VISIBLE
   *  `.workspace-mobile-sheet-item` entries and the guest-only
   *  `.workspace-mobile-sheet-login` action (absent only when actually
   *  authenticated), and the WIDE authenticated-only rail Link
   *  `a[aria-label="个人中心"]` (likewise only when actually VISIBLE — a
   *  hidden desktop rail cannot authorize the compact path) — plus the
   *  bounded viewport geometry and the
   *  capped startup diagnostics. No fake IDs, no invented markers. */
  private func uiStartupFacts(_ web: WKWebView) -> [String: Any]? {
    evaluateJSONObject(
      web,
      """
      JSON.stringify({
        readyState: document.readyState,
        rootChildren: document.getElementById('root')
          ? document.getElementById('root').children.length : -1,
        bodyTextLength: (document.body.innerText || '').trim().length,
        bodyTextPrefix: (document.body.innerText || '').trim().slice(0, 200),
        compactAccountTab: (function () {
          var tab = document.getElementById('workspace-mobile-tab-account') || document.querySelector('.home-mobile-header button[aria-label="展开导航"]');
          if (!tab || tab.getClientRects().length === 0) return false;
          var style = window.getComputedStyle(tab);
          return style.visibility !== 'hidden' && style.display !== 'none';
        })(),
        accountSheetRendered: !!document.querySelector('#workspace-mobile-account-sheet, .workspace-mobile-sidebar[aria-hidden="false"]'),
        visibleAccountEntries: (function () {
          var sheet = document.querySelector('#workspace-mobile-account-sheet, .workspace-mobile-sidebar[aria-hidden="false"]');
          if (!sheet) return 0;
          var items = sheet.querySelectorAll('.workspace-mobile-sheet-item, .mobile-menu-footer a[href="/settings"], .mobile-switcher-footer a[href="/settings"]');
          var visible = 0;
          for (var i = 0; i < items.length; i++) {
            if (items[i].getClientRects().length > 0) visible += 1;
          }
          return visible;
        })(),
        accountSheetLogin: !!document.querySelector('.workspace-mobile-sheet-login') || Array.from(document.querySelectorAll('.workspace-mobile-sidebar[aria-hidden="false"] .mobile-menu-footer button')).some(function (button) { return button.textContent.trim() === '登录'; }),
        wideAuthenticatedLink: (function () {
          var link = document.querySelector('a[aria-label="个人中心"]');
          if (!link || link.getClientRects().length === 0) return false;
          var style = window.getComputedStyle(link);
          return style.visibility !== 'hidden' && style.display !== 'none';
        })(),
        viewport: { innerWidth: window.innerWidth, innerHeight: window.innerHeight },
        startup: window.__keecoStartupDiagnostics || null
      })
      """)
  }

  /** The bounded observation of the REAL authenticated workspace: the home
   *  must actually mount, the existing account sheet must be OPENED through
   *  the tab's normal DOM click handler (once), and the authenticated
   *  rendered state must PERSIST across a short bounded re-poll window. */
  private struct AuthenticatedWorkspaceObservation {
    var homeMounted = false
    var accountTabClicked = false
    var authSettled = false
    var authPersistent = false
    var firstBodyText: String?
    var finalFacts: [String: Any]?
  }

  /** The authenticated proof for one facts read: in the compact UI the
   *  RENDERED account sheet carries visible entries and NO guest-only login
   *  action; in the wide UI the authenticated-only rail Link stands. The
   *  unconditional compact My tab is never accepted as proof; unknown,
   *  missing or loading states fail. */
  private func authenticatedProof(_ facts: [String: Any]?) -> Bool {
    guard let facts, (facts["bodyTextLength"] as? Int ?? 0) > 0 else { return false }
    let sheetProof =
      facts["accountSheetRendered"] as? Bool == true
      && (facts["visibleAccountEntries"] as? Int ?? 0) >= 1
      && facts["accountSheetLogin"] as? Bool == false
    if sheetProof { return true }
    return facts["wideAuthenticatedLink"] as? Bool == true
  }

  /** Waits ≤20 s for the real home to mount (#root children + readable
   *  text + an actually VISIBLE account surface — the compact account tab
   *  or the wide authenticated rail link — not a loading render), opens
   *  the existing account sheet from the real compact tab after onboarding,
   *  then requires the authenticated rendered state to settle and survive
   *  a bounded persistence window (4 consecutive throttled re-polls over
   *  ~2 s). Run-loop spins only — nothing blocks inside a JSC callback. */
  private func observeAuthenticatedWorkspace(
    _ web: WKWebView
  ) -> AuthenticatedWorkspaceObservation {
    var observation = AuthenticatedWorkspaceObservation()
    observation.homeMounted = spinMainLoop(
      until: {
        let facts = self.uiStartupFacts(web)
        // EVERY read updates the final facts — including nil/unreadable
        // reads — so the exact failure/blank state at the last poll is
        // never lost.
        observation.finalFacts = facts
        // The FIRST readable text is recorded even before authentication —
        // a transient loading/login render is evidence, not success.
        if observation.firstBodyText == nil,
          (facts?["bodyTextLength"] as? Int ?? 0) > 0
        {
          observation.firstBodyText = facts?["bodyTextPrefix"] as? String
        }
        return (facts?["rootChildren"] as? Int ?? -1) >= 1
          && (facts?["bodyTextLength"] as? Int ?? 0) > 0
          && (facts?["compactAccountTab"] as? Bool == true
            || facts?["wideAuthenticatedLink"] as? Bool == true)
      }, timeout: 20)
    guard observation.homeMounted else { return observation }

    observation.authSettled = spinMainLoop(
      until: {
        let facts = self.uiStartupFacts(web)
        observation.finalFacts = facts
        if self.authenticatedProof(facts) { return true }
        let action = self.evaluateJSONObject(web, """
          (() => {
            const welcome = document.querySelector('.personal-welcome')?.closest('[role=dialog]');
            const sheet = document.querySelector('#workspace-mobile-account-sheet, .workspace-mobile-sidebar[aria-hidden="false"]');
            const tab = document.getElementById('workspace-mobile-tab-account')
              || document.querySelector('.home-mobile-header button[aria-label="展开导航"]');
            const button = welcome?.querySelector('button[aria-label]') || (!sheet ? tab : null);
            const rect = button?.getBoundingClientRect();
            if (!rect || !button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)))
              return '{}';
            button.click();
            return JSON.stringify({ opened: button === tab });
          })()
          """)
        observation.accountTabClicked = observation.accountTabClicked || action?["opened"] as? Bool == true
        return false
      }, timeout: 20)
    guard observation.authSettled else { return observation }

    // Persistence window: the authenticated rendered state must still hold
    // on 4 throttled re-polls spread over ~2 s of run-loop time. Any
    // observed disappearance resets the count — a transient render fails.
    var confirmed = 0
    let interval: TimeInterval = 0.5
    var nextPollAt = Date()
    observation.authPersistent = spinMainLoop(
      until: {
        let facts = self.uiStartupFacts(web)
        observation.finalFacts = facts
        guard authenticatedProof(facts) else {
          confirmed = 0
          nextPollAt = Date().addingTimeInterval(interval)
          return false
        }
        if Date() >= nextPollAt {
          confirmed += 1
          nextPollAt = Date().addingTimeInterval(interval)
        }
        return confirmed >= 4
      }, timeout: 10)
    return observation
  }

  /** Bounded diagnostic JSON (4C2R6): the last page facts, the direct
   *  bridge outcome, the marker-observation facts and FIXED runtime facts —
   *  the runtime facts include `engineReason`, `bootstrapErrorCode` and
   *  `lifecycleFailureCode` (fixed tokens only, exactly as `facts()`
   *  publishes them). The document URL contributes its PUBLIC PATHNAME
   *  always, and its origin ONLY when it matches the pinned public origin
   *  (`KeeCoAllowedOrigins`); no query, no userinfo, no credentials,
   *  tokens, cookies or raw DB content anywhere. */
  private func boundedDiagnostic(
    pageFacts: [String: Any]?, bridgeOutcome: BridgeOutcome,
    runtime: KeeTrustedRuntime,
    observation: AuthenticatedWorkspaceObservation? = nil,
    documentURL: URL? = nil,
    geometry: [String: Any]? = nil,
    coldStartFacts: [String: Any]? = nil
  ) -> String {
    let facts = runtime.facts()
    var bridgeLeg = "result"
    switch bridgeOutcome {
    case .result: bridgeLeg = "result"
    case .failure(let envelope):
      bridgeLeg = "failure:"
        + ((envelope["failure"] as? [String: Any])?["code"] as? String ?? "unknown")
    case .rejected(let message): bridgeLeg = "rejected:" + message
    case .timedOut: bridgeLeg = "timedOut"
    }
    let runtimeFacts: [String: Any] = [
      "phase": facts.phase,
      "admission": facts.admission,
      "identityReady": facts.identityReady,
      "sqliteOpen": facts.sqliteOpen,
      "engineReason": facts.engineReason,
      "bootstrapErrorCode": facts.bootstrapErrorCode.map { $0 as Any } ?? NSNull(),
      "lifecycleFailureCode": facts.lifecycleFailureCode.map { $0 as Any } ?? NSNull()
    ]
    var diagnostic: [String: Any] = [
      "page": pageFacts ?? ["unreadable": true],
      "bridgeDescribeOutcome": bridgeLeg,
      "runtimeFacts": runtimeFacts
    ]
    if let observation {
      diagnostic["uiObservation"] = [
        "homeMounted": observation.homeMounted,
        "accountTabClicked": observation.accountTabClicked,
        "authSettled": observation.authSettled,
        "authPersistent": observation.authPersistent,
        "firstObservedBodyText": observation.firstBodyText.map { $0 as Any } ?? NSNull()
      ]
    }
    if let geometry {
      // Bounded layout numbers only — no content, no personal data.
      diagnostic["geometry"] = geometry
    }
    if let url = documentURL {
      var documentFacts: [String: Any] = ["path": url.path]
      if KeeCoAllowedOrigins.bundled().allows(url) {
        documentFacts["pinnedOrigin"] = true
        documentFacts["origin"] = (url.scheme ?? "") + "://" + (url.host ?? "")
      } else {
        // A non-pinned origin gets NO origin text at all.
        documentFacts["pinnedOrigin"] = false
      }
      diagnostic["documentURL"] = documentFacts
    }
    if let coldStartFacts {
      diagnostic["coldStart"] = coldStartFacts
    }
    guard
      let data = try? JSONSerialization.data(
        withJSONObject: diagnostic, options: [.withoutEscapingSlashes]),
      let text = String(data: data, encoding: .utf8)
    else { return "{\"unserializable\":true}" }
    return String(text.prefix(4_000))
  }

  /** The bounded diagnostic is ALWAYS attached (4C2R6) — success included —
   *  so the actual content facts reach the supervisor's result bundle. */
  private func attachStartupDiagnostic(_ json: String) {
    let attachment = XCTAttachment(string: json)
    attachment.name = "keeco-ui-startup-diagnostic"
    attachment.lifetime = .keepAlways
    add(attachment)
  }

  /**
   * The REAL bundled UI must reach the ACTUAL authenticated workspace
   * (4C2R5 diagnostic, refined 4C2R6 — the WARMED CONTROL variant) inside a
   * REAL VISIBLE WINDOW: this control starts the runtime FIRST
   * (`startAndWait`, the warmed shape) and then loads the ACTUAL bundled
   * public UI (production's own initial navigation at the pinned root path
   * `/`, no custom load) over an OWNED runtime with the usual
   * non-persistent store and root-coordinated cleanup — but, unlike every
   * other fixture, under the production root `KeeCoViewportController` as
   * the root of an OWNED key UIWindow on the existing test scene, so the
   * document renders with real non-zero geometry. The bar is the REAL
   * authenticated rendered state: after the home mounts, the EXISTING
   * compact account sheet is opened from its actual tab through the normal
   * DOM click handler (once), and must carry visible entries with NO
   * guest-only login action (`WorkspaceMobileNav.tsx` renders the compact
   * My tab for guests too — that button alone is never proof); the WIDE
   * authenticated-only rail Link counts where the wide UI renders. Unknown,
   * missing or loading fails; the state must PERSIST across a bounded
   * re-poll window. A direct `host.describe` bridge request on the SAME
   * document distinguishes the two legs. The bounded diagnostic JSON (page
   * facts + geometry + capped startup collectors + fixed runtime facts +
   * bridge outcome + first-observed text) is ALWAYS attached — success
   * included. Still NOT a product-startup acceptance claim.
   */
  private final class AcceptanceRouteObserver: KeeCoBridgeViewController, WKScriptMessageHandler {
    override func capacitorDidLoad() {
      super.capacitorDidLoad()
      let content = webView!.configuration.userContentController
      content.add(self, name: "acceptanceFailure")
      content.addUserScript(WKUserScript(source: """
        window.unsupportedTestRoutes=[];
        const nativePromise=Capacitor.nativePromise;
        Capacitor.nativePromise=function(plugin,method,args) {
          return nativePromise.call(this,plugin,method,args).then(reply=>{
            const request=args?.envelope?.payload;
            const result=reply?.result?.result ?? reply?.result;
            if(request?.action==='sessions-request' && (result?.ok===false || result?.status>=400))
              window.webkit.messageHandlers.acceptanceFailure.postMessage({path:request.input?.path,query:request.input?.query,bodyKeys:Object.keys(request.input?.body??{}),code:result.code??result.body?.error?.code??'remote_refused'});
            return reply;
          });
        };
        window.Response = new Proxy(window.Response, { construct(target,args) {
          const response=Reflect.construct(target,args);
          if(response.status>=400 && typeof args[0]==='string') {
            try {const error=JSON.parse(args[0]).error;
              if(error?.code) {const diagnostic={code:error.code,path:error.path?.split('?')[0]};
                window.webkit.messageHandlers.acceptanceFailure.postMessage(diagnostic);
                if(error.code==='mobile_native_unavailable') window.unsupportedTestRoutes.push(diagnostic.path);
              }
            }catch{}
          }
          return response;
        }});
        """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
      print("PEER_UI_API_FAILURE", message.body)
    }
  }

  private func createdProviderId(_ result: [String: Any]) throws -> String {
    XCTAssertEqual(result["status"] as? Int, 201)
    let body = try XCTUnwrap(result["body"] as? [String: Any])
    let provider = try XCTUnwrap(body["data"] as? [String: Any])
    return try XCTUnwrap(provider["id"] as? String)
  }

  func testPhoneComposerReceivesLocalReply() throws {
    ChatProviderFixture.reset()
    try exercisePhoneConversation(modelId: "phone-chat", apiKey: "isolated-test-credential", real: false)
    XCTAssertEqual(ChatProviderFixture.counts.0, 1)
  }

  func testPhoneComposerRecoversLostReceiptWithoutRepeatingInput() throws {
    ChatProviderFixture.reset()
    try exercisePhoneConversation(modelId: "phone-chat", apiKey: "isolated-test-credential", real: false, dropReceipt: true)
    XCTAssertEqual(ChatProviderFixture.counts.0, 1)
  }

  func testPhoneCreatesConversationWithRealModel() throws {
    let environment = ProcessInfo.processInfo.environment
    guard let origin = environment["KEECO_PEER_FIXTURE_ORIGIN"],
      let token = environment["KEECO_PEER_CONTROL_TOKEN"], token.count >= 32,
      let url = URL(string: origin), url.scheme == "http", let host = url.host,
      host == "127.0.0.1" || host.hasPrefix("192.168.") || host.hasPrefix("10.")
    else { throw XCTSkip("isolated authorized real-model fixture required") }
    var request = URLRequest(url: URL(string: origin + "/native-config")!)
    request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
    let network = URLSession(configuration: .ephemeral)
    defer { network.invalidateAndCancel() }
    let loaded = expectation(description: "authorized model configuration")
    var config: [String: Any]?
    network.dataTask(with: request) { data, response, _ in
      if (response as? HTTPURLResponse)?.statusCode == 200, let data {
        config = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
      }
      loaded.fulfill()
    }.resume()
    wait(for: [loaded], timeout: 20)
    let model = try XCTUnwrap(config)
    try exercisePhoneConversation(modelId: XCTUnwrap(model["modelId"] as? String),
      apiKey: XCTUnwrap(model["apiKey"] as? String), real: true)
  }

  private func exercisePhoneConversation(modelId: String, apiKey: String, real: Bool, dropReceipt: Bool = false) throws {
    let (container, root) = try makeContainer(label: "phone-local-conversation")
    let keychain = makeAcceptanceKeychain(root: root)
    let transport = URLSessionConfiguration.ephemeral
    transport.protocolClasses = [ChatProviderFixture.self]
    let owned = registerOwnedRuntime(RuntimeFixture(runtime: KeeTrustedRuntime(container: container,
      keychainStore: keychain, nativeVault: KeeCredentialVault(keychainStore: keychain), networkConfiguration: transport)), root: root)
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, makeController: { AcceptanceRouteObserver() }, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    defer { web.configuration.userContentController.removeScriptMessageHandler(forName: "acceptanceFailure") }
    func call(_ operation: String, _ payload: [String: Any]? = nil) throws -> [String: Any] {
      let reply = try bridgeRequest(web, envelope: envelope(operation: operation, payload: payload, minor: 13))
      guard case .result(let value) = reply, let result = value["result"] as? [String: Any], result["ok"] as? Bool != false
      else { XCTFail("Real conversation operation failed: \(operation)"); throw PreparationError.observationTimedOut }
      return result
    }
    func evaluate(_ script: String) -> Bool {
      evaluateJSONObject(web, "JSON.stringify({ok:Boolean(\(script))})")?["ok"] as? Bool == true
    }
    func waitFor(_ predicate: String, timeout: TimeInterval = 30) throws {
      guard spinMainLoop(until: { evaluate(predicate) }, timeout: timeout) else {
        print("PHONE_LOCAL_UI_FAILURE", evaluateJSONObject(web, "JSON.stringify({path:location.pathname,text:document.body.innerText.slice(0,1800)})") ?? [:])
        XCTFail("Real conversation page did not reach: \(predicate)")
        throw PreparationError.observationTimedOut
      }
    }
    let baseURL = real ? "https://chat.isolated.invalid/real/v1" : "https://chat.isolated.invalid/success/v1"
    let provider = try call("model.provider.save", ["providerKey":"phone-local-model", "name":"验收模型", "baseUrl":baseURL, "apiKey":apiKey])
    _ = try call("model.model.save", ["providerId":try createdProviderId(provider), "modelId":modelId, "displayName":"验收模型"])
    _ = try call("model.settings.save", ["defaultModelId":modelId])
    _ = evaluate("(window.beforeModelReload=true,true)")
    web.reload()
    try waitFor("!window.beforeModelReload && document.querySelector('.mobile-home-composer textarea')")
    _ = evaluate("(document.querySelector('.personal-welcome')?.closest('[role=dialog]')?.querySelector('.ant-modal-close')?.click(),true)")
    let input = "Array.from(document.querySelectorAll('.mobile-home-composer textarea')).find(e=>!e.disabled && e.getClientRects().length>0 && !e.closest('[hidden],[aria-hidden=true]'))"
    try waitFor(input)
    let prompt = real ? "请用两段简短的中文说明海洋潮汐为什么每天发生，不要调用工具。" : "你干嘛"
    _ = evaluate("(() => {const input=\(input); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,\(jsLiteral(prompt))); input.dispatchEvent(new Event('input',{bubbles:true})); return true;})()")
    try waitFor("(\(input))?.value === \(jsLiteral(prompt))")
    try waitFor("document.querySelector('.mobile-home-composer button[aria-label=发送]:not(:disabled)')")
    if dropReceipt {
      XCTAssertTrue(evaluate("""
        (() => {
          const send = Capacitor.nativePromise;
          window.submissions = 0;
          Capacitor.nativePromise = async function(plugin, method, args) {
            const reply = await send.call(this, plugin, method, args);
            if (args?.envelope?.operation === 'session.input.submit' && ++window.submissions === 1)
              throw Error('lost receipt');
            return reply;
          };
          return true;
        })()
        """))
    }
    _ = evaluate("(document.querySelector('.mobile-home-composer button[aria-label=发送]').click(),true)")
    if dropReceipt {
      try waitFor("document.querySelector('.mobile-recovery-inline button')?.textContent.includes('打开会话')")
      XCTAssertTrue(evaluate("window.submissions === 1 && !document.querySelector('[role=alert]')"))
      _ = evaluate("(document.querySelector('.mobile-recovery-inline button').click(),true)")
    }
    try waitFor("location.pathname.startsWith('/session/')")
    try waitFor("Array.from(document.querySelectorAll('.sess-message[data-role=agent] .sess-message-bubble')).some(e=>e.textContent.length>30)", timeout: real ? 150 : 25)
    let sessionId = try XCTUnwrap(evaluateJSONObject(web, "JSON.stringify({id:location.pathname.split('/').pop()})")?["id"] as? String)
    XCTAssertTrue(spinMainLoop(until: {
      let events = (try? call("session.events", ["sessionId":sessionId])["events"]) as? [[String: Any]] ?? []
      return events.contains { $0["type"] as? String == "run.settled" }
    }, timeout: 90), "The real native model run must settle")
    let reply = try XCTUnwrap(evaluateJSONObject(web, "JSON.stringify({text:Array.from(document.querySelectorAll('.sess-message[data-role=agent] .sess-message-bubble')).map(e=>e.textContent).join('').slice(0,100)})")?["text"] as? String)
    _ = evaluate("(window.beforeReplyReload=true,true)")
    web.reload()
    try waitFor("!window.beforeReplyReload && Array.from(document.querySelectorAll('.sess-message[data-role=agent] .sess-message-bubble')).map(e=>e.textContent).join('').includes(\(jsLiteral(reply)))")
    XCTAssertTrue(evaluate("document.querySelectorAll('.sess-message[data-role=user]').length===1"))
    XCTAssertFalse(evaluate("document.querySelector('.mobile-page-header')"), "The session owns one mobile header")
    let header = ".sess-conversation[data-mobile-detail] .sess-conversation-header"
    XCTAssertTrue(evaluate("Array.from(document.querySelectorAll('\(header) button'), b => b.getAttribute('aria-label')).join() === '返回首页,新建会话'"))
    func openNewConversation() throws {
      _ = evaluate("(document.querySelector('\(header) [aria-label=新建会话]').click(),true)")
      try waitFor("location.pathname === '/' && !location.search && document.querySelector('.mobile-new-conversation') && (\(input))?.value === ''")
    }
    if !real {
      XCTAssertTrue(reply.contains("原生会话流式回复"))
      XCTAssertFalse(evaluate("document.querySelector('.mobile-recovery-inline, [role=alert]')"))
      try openNewConversation()
      return
    }
    func capture(_ name: String) {
      _ = evaluate("(window.captureFrameReady=false,requestAnimationFrame(()=>requestAnimationFrame(()=>{window.captureFrameReady=true})),true)")
      XCTAssertTrue(spinMainLoop(until: { evaluate("window.captureFrameReady===true") }, timeout: 5))
      XCTAssertTrue(spinMainLoop(until: { evaluate("document.getAnimations().every(a=>a.effect?.getComputedTiming().iterations===Infinity || a.playState!=='running')") }, timeout: 5))
      let screenshot = expectation(description: name)
      web.takeSnapshot(with: nil) { image, _ in
        if let image { let attachment=XCTAttachment(image:image); attachment.name=name; attachment.lifetime = .keepAlways; self.add(attachment) }
        screenshot.fulfill()
      }
      wait(for: [screenshot], timeout: 5)
      XCTAssertTrue(evaluate("document.documentElement.scrollWidth <= innerWidth + 1"))
    }
    capture("phone-local-real-model-reply")
    XCTAssertEqual(evaluateJSONObject(web, "JSON.stringify({paths:window.unsupportedTestRoutes})")?["paths"] as? [String], [])
    try openNewConversation()
    _ = evaluate("(history.pushState({}, '', '/session'), window.dispatchEvent(new PopStateEvent('popstate')), true)")
    try waitFor("location.pathname === '/session' && document.querySelector('.sess-conversation-actions')")
    XCTAssertFalse(evaluate("Boolean(document.querySelector('.sess-conversation-actions [aria-label=恢复工作区]'))"), "Nothing is open yet, so there is no workspace to return to")
    capture("phone-new-conversation")
    _ = evaluate("(history.back(),true)")
    try waitFor("location.pathname === '/' && document.querySelector('.home-mobile-header [aria-label=展开导航]')")
    _ = evaluate("(document.querySelector('.home-mobile-header [aria-label=展开导航]').click(),true)")
    try waitFor("document.querySelector('.workspace-mobile-sidebar[aria-hidden=false] a[href=\"/settings\"]')")
    capture("phone-session-sidebar")
    _ = evaluate("(document.querySelector('.workspace-mobile-sidebar a[href=\"/settings\"]').click(),true)")
    try waitFor("document.querySelector('.settings-layout-index') && !document.querySelector('.workspace-mobile-sidebar[aria-hidden=false]')")
    capture("phone-settings-index")
    XCTAssertTrue(evaluate("(()=>{const b=document.querySelector('.mobile-page-header [aria-label=关闭设置]');return b?.querySelector('svg')&&b.textContent.trim()==='';})()"), "The close button is a single icon")
    _ = evaluate("(document.querySelector('.settings-layout-index a[href=\"/settings?section=general\"]').click(),true)")
    try waitFor("document.querySelector('.settings-layout .app-settings-page') && document.querySelector('button[aria-label=返回设置]')")
    capture("phone-settings-general")
    _ = evaluate("(document.querySelector('button[aria-label=关闭设置]').click(),true)")
    try waitFor("location.pathname === '/' && document.querySelector('.home-mobile-header')")
    XCTAssertEqual(evaluateJSONObject(web, "JSON.stringify({paths:window.unsupportedTestRoutes})")?["paths"] as? [String], [])
    print("PHONE_LOCAL_REAL_MODEL_FINISHED_AND_REOPENED")
  }

  func testRemoteSessionPaintsBeforeRealModelCompletes() throws {
    try runRemoteSessionPageAcceptance(execution: false)
  }

  func testRemoteSessionExecutesComputerFileTask() throws {
    try runRemoteSessionPageAcceptance(execution: true)
  }

  func testRemoteSessionUploadsAttachmentThroughPage() throws {
    try runRemoteSessionPageAcceptance(execution: false, attachments: true)
  }

  private func runRemoteSessionPageAcceptance(execution: Bool, attachments: Bool = false) throws {
    let environment = ProcessInfo.processInfo.environment
    guard let origin = environment["KEECO_PEER_FIXTURE_ORIGIN"],
      let token = environment["KEECO_PEER_CONTROL_TOKEN"], token.count >= 32,
      let url = URL(string: origin), url.scheme == "http",
      let host = url.host, host == "127.0.0.1" || host.hasPrefix("192.168.") || host.hasPrefix("10.")
    else { throw XCTSkip("isolated real-model peer host required") }
    let (container, root) = try makeContainer(label: "remote-live-ui")
    let keychain = makeAcceptanceKeychain(root: root)
    let owned = adoptRuntime(container: container, root: root, keychain: keychain)
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, makeController: { AcceptanceRouteObserver() }, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    defer { web.configuration.userContentController.removeScriptMessageHandler(forName: "acceptanceFailure") }
    func control(_ path: String) throws -> [String: Any] {
      var request = URLRequest(url: URL(string: origin + path)!)
      request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
      let session = URLSession(configuration: .ephemeral)
      defer { session.invalidateAndCancel() }
      let done = XCTestExpectation(description: "isolated control response")
      var value: [String: Any]?
      session.dataTask(with: request) { data, response, error in
        print("PEER_CONTROL_STATUS", path.components(separatedBy: "?")[0], (response as? HTTPURLResponse)?.statusCode ?? 0, (error as NSError?)?.code ?? 0)
        if (response as? HTTPURLResponse)?.statusCode == 200, let data {
          value = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        }
        done.fulfill()
      }.resume()
      guard XCTWaiter.wait(for: [done], timeout: 30) == .completed else { throw PreparationError.observationTimedOut }
      return try XCTUnwrap(value)
    }
    func command(_ action: String, _ input: [String: Any] = [:]) throws -> [String: Any] {
      let response = try bridgeRequest(web, envelope: envelope(operation: "peer.command", payload: ["action": action, "input": input]), timeout: 45)
      guard case .result(let result) = response else { XCTFail("peer command failed: \(response)"); throw PreparationError.observationTimedOut }
      let reply = try XCTUnwrap(result["result"] as? [String: Any])
      if reply["ok"] as? Bool == false {
        XCTFail("peer command \(action) refused: \(reply["code"] ?? "unknown") status \(reply["status"] ?? 0)")
        throw PreparationError.observationTimedOut
      }
      return reply
    }
    func facts() -> [String: Any] {
      evaluateJSONObject(web, "JSON.stringify({ready:!!document.querySelector('.sess-timeline-frame'), chars:Array.from(document.querySelectorAll('.sess-message[data-role=agent] .sess-message-bubble')).map(e=>e.textContent).join('').length})") ?? [:]
    }
    func ui(_ script: String) -> Bool {
      evaluateJSONObject(web, "JSON.stringify({ok:Boolean(\(script))})")?["ok"] as? Bool == true
    }
    func waitForUI(_ predicate: String) throws {
      guard spinMainLoop(until: { ui(predicate) }, timeout: 40) else {
        print("PEER_UI_FAILURE", evaluateJSONObject(web, "JSON.stringify({path:location.pathname,text:document.body.innerText.slice(0,2500)})") ?? [:])
        XCTFail("Phone flow did not reach: \(predicate)")
        throw PreparationError.observationTimedOut
      }
    }
    func returnToDeviceSessions() throws {
      let header = ".sess-conversation[data-mobile-detail] .sess-conversation-header"
      XCTAssertTrue(ui("Array.from(document.querySelectorAll('\(header) button'), b => b.getAttribute('aria-label')).join() === '返回设备会话,新建会话'"))
      _ = ui("document.querySelector('\(header) [aria-label=返回设备会话]').click()")
      try waitForUI("location.pathname === '/' && new URLSearchParams(location.search).has('homeDevice') && document.querySelector('.home-mobile-header [aria-label=展开导航]')")
    }
    let throughHome = !execution && !attachments
    let addresses = try command("interfaces")["addresses"] as? [[String: Any]] ?? []
    print("PHYSICAL_PEER_NETWORK_INTERFACES=\(addresses)")
    let network = try XCTUnwrap(addresses.first { $0["interfaceName"] as? String == "en0" && $0["family"] as? String == "IPv4" })
    let invite = try control("/invitation")
    let pairingId: String
    if throughHome {
      try waitForUI("document.querySelector('.mobile-device-trigger')")
      try waitForUI("document.querySelector('.personal-welcome')")
      _ = ui("document.querySelector('.personal-welcome').closest('[role=dialog]').querySelector('.ant-modal-close').click()")
      try waitForUI("!document.querySelector('.personal-welcome')")
      _ = ui("document.querySelector('.mobile-device-trigger').click()")
      try waitForUI("document.querySelector('.mobile-device-picker a[href=\"/profile/devices?connect=1\"]')")
      _ = ui("document.querySelector('.mobile-device-picker a[href=\"/profile/devices?connect=1\"]').click()")
      try waitForUI("document.querySelector('.local-peer-connect-form textarea')")
      let code = try XCTUnwrap(invite["code"] as? String)
      _ = ui("(() => {const input=document.querySelector('.local-peer-connect-form textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,\(jsLiteral(code))); input.dispatchEvent(new Event('input',{bubbles:true})); return true;})()")
      try waitForUI("Array.from(document.querySelectorAll('.local-peer-connect-form button')).some(b => ['继续','连接这台设备'].includes(b.textContent.trim()) && !b.disabled)")
      _ = ui("(Array.from(document.querySelectorAll('.local-peer-connect-form button')).find(b => b.textContent.trim() === '继续')?.click(),true)")
      try waitForUI("Array.from(document.querySelectorAll('.local-peer-connect-form button')).some(b => b.textContent.trim() === '连接这台设备' && !b.disabled)")
      _ = ui("Array.from(document.querySelectorAll('.local-peer-connect-form button')).find(b => b.textContent.trim() === '连接这台设备').click()")
      var requestedPair: String?
      guard spinMainLoop(until: {
        let pairs = (try? command("status")["pairs"]) as? [[String: Any]] ?? []
        requestedPair = pairs.first { $0["direction"] as? String == "outgoing" }?["id"] as? String
        return requestedPair != nil
      }, timeout: 30) else { throw PreparationError.observationTimedOut }
      pairingId = try XCTUnwrap(requestedPair)
    } else {
      _ = try command("configure", ["label":"iPhone 页面验收", "interfaceName":network["interfaceName"]!, "address":network["address"]!, "port":0, "enabled":true])
      let pair = try command("join", ["code":invite["code"]!])
      pairingId = try XCTUnwrap(pair["pairingId"] as? String)
    }
    let granted = try control("/grant?pairingId=\(pairingId)")
    if !throughHome { _ = try command("sync", ["pairingId":pairingId]) }
    let sessionId = try XCTUnwrap(granted["sessionId"] as? String)
    let grantId = try XCTUnwrap(granted["grantId"] as? String)
    let deviceId = try XCTUnwrap(granted["deviceId"] as? String)
    func request(_ path: String, _ body: [String: Any]? = nil) throws -> [String: Any] {
      var input: [String: Any] = ["version":1, "pairingId":pairingId, "grantId":grantId, "targetDeviceId":deviceId, "sessionId":sessionId, "path":path, "method":body == nil ? "GET" : "POST", "query":[:]]
      if let body { input["body"] = body }
      let response = try command("sessions-request", input)
      XCTAssertLessThan(try XCTUnwrap(response["status"] as? Int), 300)
      return try XCTUnwrap(response["body"] as? [String: Any])
    }
    let route = "/session/\(sessionId)?device=\(deviceId)&pairing=\(pairingId)&grant=\(grantId)"
    if throughHome {
      try waitForUI("Array.from(document.querySelectorAll('.local-peer-connect-form button')).some(b => b.textContent.trim() === '完成')")
      _ = ui("Array.from(document.querySelectorAll('.local-peer-connect-form button')).find(b => b.textContent.trim() === '完成').click()")
      _ = ui("(history.back(),true)")
      try waitForUI("document.querySelector('.mobile-device-trigger')")
      if environment["KEECO_PEER_MULTI_DEVICE"] == "1" {
        let secondInvite = try control("/second-invitation")
        let secondPair = try command("join", ["code": secondInvite["code"]!])
        let secondPairId = try XCTUnwrap(secondPair["pairingId"] as? String)
        let second = try control("/second-grant?pairingId=\(secondPairId)")
        _ = try command("sync", ["pairingId": secondPairId])
        let secondId = try XCTUnwrap(second["sessionId"] as? String)
        _ = ui("document.querySelector('.mobile-device-trigger').click()")
        try waitForUI("Array.from(document.querySelectorAll('.mobile-device-picker button')).some(b => b.textContent.includes('tablet') && b.textContent.includes('可连接'))")
        _ = ui("Array.from(document.querySelectorAll('.mobile-device-picker button')).find(b => b.textContent.includes('tablet')).click()")
        let secondLink = ".mobile-device-sessions a[href^='/session/\(secondId)?']"
        try waitForUI("document.querySelector(\(jsLiteral(secondLink)))?.textContent.includes('只读')")
        _ = ui("document.querySelector(\(jsLiteral(secondLink))).click()")
        try waitForUI("document.querySelector('.mobile-remote-origin span')?.textContent === 'tablet' && document.querySelector('.mobile-remote-origin small')?.textContent === '只读'")
        XCTAssertTrue(ui("location.search.includes(\(jsLiteral(secondPairId)))"), "Same-title conversations must retain the selected device's authority")
        try returnToDeviceSessions()
        _ = ui("document.querySelector('.home-mobile-header [aria-label=展开导航]').click()")
        try waitForUI("document.querySelector('.workspace-mobile-sidebar[aria-hidden=false] [aria-label=收起导航]')")
        XCTAssertTrue(ui("!document.querySelector('.workspace-mobile-sidebar[aria-hidden=false]').textContent.includes('远端设备')"))
        XCTAssertTrue(ui("document.querySelector('.workspace-mobile-sidebar[aria-hidden=false] .mobile-device-footer-trigger')?.textContent.includes('tablet')"))
        _ = ui("document.querySelector('.workspace-mobile-sidebar [aria-label=收起导航]').click()")
        try waitForUI("document.querySelector(\(jsLiteral(secondLink)))")
        _ = try control("/second-offline")
        try waitForUI("document.querySelector('.mobile-device-sessions')?.textContent.includes('暂时无法连接此设备')")
        _ = ui("document.querySelector('.mobile-device-trigger').click()")
        try waitForUI("Array.from(document.querySelectorAll('.mobile-device-picker button')).some(b => b.textContent.includes('desktop') && b.textContent.includes('可连接'))")
        let shot = XCTestExpectation(description: "independent device states")
        web.takeSnapshot(with: nil) { image, _ in
          if let image { let attachment = XCTAttachment(image: image); attachment.name = "physical-multi-device-picker"; attachment.lifetime = .keepAlways; self.add(attachment) }
          shot.fulfill()
        }
        _ = XCTWaiter.wait(for: [shot], timeout: 5)
        _ = ui("document.querySelector('.ant-drawer-open .ant-drawer-close').click()")
        print("PHYSICAL_MULTI_DEVICE_READ_ONLY_SWITCH_AND_OFFLINE_ISOLATION_PASSED")
      }
      _ = ui("document.querySelector('.mobile-device-trigger').click()")
      try waitForUI("Array.from(document.querySelectorAll('.mobile-device-picker button')).some(b => b.textContent.includes('desktop'))")
      _ = ui("Array.from(document.querySelectorAll('.mobile-device-picker button')).find(b => b.textContent.includes('desktop')).click()")
      let link = ".mobile-device-sessions a[href^='/session/\(sessionId)?']"
      try waitForUI("document.querySelector(\(jsLiteral(link)))")
      _ = ui("document.querySelector(\(jsLiteral(link))).click()")
    } else {
      _ = evaluateJSONObject(web, "history.pushState({},'',\(jsLiteral(route))); window.dispatchEvent(new PopStateEvent('popstate')); document.querySelector('.ant-modal-close')?.click(); JSON.stringify({ok:true})")
    }
    guard spinMainLoop(until: { facts()["ready"] as? Bool == true }, timeout: 30) else { XCTFail("Remote page did not load"); throw PreparationError.observationTimedOut }
    try waitForUI("document.querySelector('.mobile-remote-origin span')?.textContent === 'desktop'")
    let task = attachments ? try control("/attachment-fixture") : execution ? try control("/execution-state") : [:]
    let prompt = execution ? try XCTUnwrap(task["taskText"] as? String) : "请写一篇约 800 字的中文短文，解释海洋潮汐的成因和影响，不要调用工具。"
    if attachments {
      // Real WKWebView File -> shared composer -> native bridge -> TLS. The
      // repository image is test material, not a claim of system-picker coverage.
      func evaluate(_ body: String) -> [String: Any] {
        evaluateJSONObject(web, "(() => { \(body) })()") ?? [:]
      }
      func waitFor(_ predicate: String) throws {
        guard spinMainLoop(until: { evaluate("return JSON.stringify({ok:Boolean(\(predicate))})")["ok"] as? Bool == true }, timeout: 40) else {
          XCTFail("Native attachment page: \(predicate)")
          throw PreparationError.observationTimedOut
        }
      }
      func upload(_ name: String, _ mediaType: String, _ base64: String) throws {
        let outcome = evaluate("const input=document.querySelector('[role=region][aria-label=消息输入区] input[type=file]'); if(!input)return JSON.stringify({ok:false}); const transfer=new DataTransfer(); transfer.items.add(new File([Uint8Array.from(atob(\(jsLiteral(base64))),c=>c.charCodeAt(0))],\(jsLiteral(name)),{type:\(jsLiteral(mediaType))})); input.files=transfer.files; input.dispatchEvent(new Event('change',{bubbles:true})); return JSON.stringify({ok:true});")
        guard outcome["ok"] as? Bool == true else { throw PreparationError.observationTimedOut }
        try waitFor("document.querySelector('.agent-home-attachment.is-ready')")
      }
      try upload("image.png", "image/png", XCTUnwrap(task["imageBase64"] as? String))
      _ = evaluate("document.querySelector('[aria-label=\"放大附件 image.png\"]').click(); return JSON.stringify({ok:true});")
      try waitFor("Array.from(document.querySelectorAll('.file-visual-canvas img')).some(i=>i.complete && i.naturalWidth>0 && i.getBoundingClientRect().height>0)")
      try waitFor("Array.from(document.querySelectorAll('.file-preview-dialog')).some(d=>{const r=d.getBoundingClientRect(); if(!d.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)))return false; for(let e=d;e;e=e.parentElement){const s=getComputedStyle(e);if(s.opacity!=='1'||s.visibility!=='visible'||s.animationName!=='none')return false;}return true;})")
      let previewShot = XCTestExpectation(description: "native remote image preview")
      web.takeSnapshot(with: nil) { image, _ in
        if let image { let shot = XCTAttachment(image: image); shot.name = "physical-remote-attachment-image"; shot.lifetime = .keepAlways; self.add(shot) }
        previewShot.fulfill()
      }
      _ = XCTWaiter.wait(for: [previewShot], timeout: 5)
      _ = evaluate("document.querySelector('.ant-modal-close').click(); document.querySelector('[aria-label=\"移除附件 image.png\"]').click(); return JSON.stringify({ok:true});")
      try waitFor("!document.querySelector('.agent-home-attachment')")
      let text = try XCTUnwrap(task["text"] as? String)
      try upload("numbers.txt", "text/plain", Data(text.utf8).base64EncodedString())
      let attachmentPrompt = try XCTUnwrap(task["prompt"] as? String)
      let filled = evaluate("const area=document.querySelector('[role=region][aria-label=消息输入区]'); const input=area?.querySelector('textarea,[contenteditable=true]'); if(!input)return JSON.stringify({ok:false}); if(input instanceof HTMLTextAreaElement){Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,\(jsLiteral(attachmentPrompt)));}else{input.textContent=\(jsLiteral(attachmentPrompt));} input.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:\(jsLiteral(attachmentPrompt))})); return JSON.stringify({ok:true});")
      XCTAssertEqual(filled["ok"] as? Bool, true)
      try waitFor("Array.from(document.querySelectorAll('[role=region][aria-label=消息输入区] button')).some(b=>b.getAttribute('aria-label')==='发送' && !b.disabled)")
      _ = evaluate("document.querySelector('[role=region][aria-label=消息输入区] [aria-label=发送]').click(); return JSON.stringify({ok:true});")
    } else if throughHome {
      let visibleComposer = "Array.from(document.querySelectorAll('.sess-composer')).find(e=>e.getClientRects().length>0 && !e.closest('[hidden],[aria-hidden=true]'))"
      try waitForUI("(\(visibleComposer))?.querySelector('textarea:not(:disabled)')")
      _ = ui("((\(visibleComposer)).querySelector('textarea').focus(),true)")
      try waitForUI("(\(visibleComposer))?.querySelector('textarea') === document.activeElement")
      _ = ui("(() => {const input=(\(visibleComposer)).querySelector('textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,\(jsLiteral(prompt))); input.dispatchEvent(new Event('input',{bubbles:true})); return true;})()")
      try waitForUI("(\(visibleComposer))?.querySelector('textarea')?.value === \(jsLiteral(prompt))")
      try waitForUI("(\(visibleComposer))?.querySelector('button[aria-label=发送]:not(:disabled)')")
      XCTAssertTrue(ui("(() => {const area=(\(visibleComposer)); const input=area.querySelector('textarea').getBoundingClientRect(); const send=area.querySelector('button[aria-label=发送]').getBoundingClientRect(); return Math.abs(input.y+input.height/2-send.y-send.height/2)<8;})()"), "Remote input and send stay on the same row while editing")
      _ = ui("(\(visibleComposer)).querySelector('button[aria-label=发送]').click()")
    } else {
      let draft = try request("/api/v1/session-drafts", [:])
      _ = try request("/api/v1/session-inputs", ["submissionToken":draft["submissionToken"]!, "sessionId":sessionId, "kind":"advance", "text":prompt, "attachmentVersionIds":[]])
    }
    let deadline = Date().addingTimeInterval(execution ? 210 : 150)
    var approvedCalls = Set<String>()
    var paintedBeforeFinal = false, finished = false
    var lengths: [Int] = []
    while Date() < deadline && !finished {
      let items = try request("/api/v1/sessions/\(sessionId)/items")["items"] as? [[String: Any]] ?? []
      if execution {
        for item in items {
          guard let payload = item["payload"] as? [String: Any],
            let approval = payload["approval"] as? [String: Any],
            approval["status"] as? String == "pending",
            let callId = approval["callId"] as? String,
            !approvedCalls.contains(callId) else { continue }
          // Inspect the exact request before using the real page's approval button.
          XCTAssertEqual(payload["tool"] as? String, "workspace.files.write")
          let detail = try XCTUnwrap(payload["detail"] as? String)
          let decoded = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(detail.utf8)) as? [String: Any])
          let parameters = try XCTUnwrap(decoded["parameters"] as? String)
          let args = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(parameters.utf8)) as? [String: Any])
          XCTAssertEqual(args["path"] as? String, "result.json")
          let content = try XCTUnwrap(args["content"] as? String)
          let result = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(content.utf8)) as? [String: Any])
          XCTAssertEqual(result["sum"] as? Int, task["expectedSum"] as? Int)
          guard payload["tool"] as? String == "workspace.files.write", args["path"] as? String == "result.json",
            result["sum"] as? Int == task["expectedSum"] as? Int else { throw PreparationError.observationTimedOut }
          let clicked = evaluateJSONObject(web, "(() => {const card=document.querySelector('.sess-dock-page[data-kind=approval]'); const button=card && Array.from(card.querySelectorAll('button')).find(b=>b.textContent.trim()==='仅本次允许'); if(!button || button.disabled || !card.textContent.includes('result.json') || button.getBoundingClientRect().height===0)return JSON.stringify({clicked:false}); button.click(); return JSON.stringify({clicked:true});})()")
          if clicked?["clicked"] as? Bool == true { approvedCalls.insert(callId) }
        }
        finished = try control("/execution-state")["finished"] as? Bool == true
      } else if attachments {
        finished = try control("/execution-state")["finished"] as? Bool == true
      } else {
        finished = items.contains { $0["kind"] as? String == "agent_message" }
      }
      let length = facts()["chars"] as? Int ?? 0
      if length > 30 && !finished {
        paintedBeforeFinal = true
        if lengths.last != length { lengths.append(length) }
      }
      let until = Date().addingTimeInterval(1)
      _ = spinMainLoop(until: { Date() >= until }, timeout: 2)
    }
    print("PHYSICAL_REMOTE_UI_LENGTHS_BEFORE_FINAL=\(lengths)")
    XCTAssertTrue(finished, "Real model answer must finish")
    if execution {
      // The source host may admit a write through its current project policy.
      // Any interactive approval must still match this file and occur only once.
      XCTAssertLessThanOrEqual(approvedCalls.count, 1)
      XCTAssertGreaterThan(facts()["chars"] as? Int ?? 0, 0, "The native page must display the computer's answer")
      print("PHYSICAL_REMOTE_FILE_APPROVALS=\(approvedCalls.count),FINISHED=\(finished)")
    } else if attachments {
      let expected = String(try XCTUnwrap(task["expectedSum"] as? Int))
      guard spinMainLoop(until: {
        let value = self.evaluateJSONObject(web, "JSON.stringify({ok:Array.from(document.querySelectorAll('.sess-message[data-role=agent] .sess-message-bubble')).some(e=>e.textContent.includes(\(self.jsLiteral(expected))))})")
        return value?["ok"] as? Bool == true
      }, timeout: 20) else { XCTFail("Native page must show the actual attachment sum"); throw PreparationError.observationTimedOut }
      print("PHYSICAL_REMOTE_ATTACHMENT_PAGE_FINISHED=\(finished)")
    } else {
      XCTAssertTrue(paintedBeforeFinal, "The native page must show text before the final answer exists")
      XCTAssertGreaterThan(lengths.count, 1, "Native UI text must grow during actual generation")
    }
    if throughHome {
      try waitForUI("Array.from(document.querySelectorAll('.sess-message[data-role=agent] .sess-message-bubble')).some(e => e.textContent.length > 30)")
      let reply = try XCTUnwrap(evaluateJSONObject(web, "JSON.stringify({text:Array.from(document.querySelectorAll('.sess-message[data-role=agent] .sess-message-bubble')).map(e=>e.textContent).join('').slice(0,160)})")?["text"] as? String)
      try returnToDeviceSessions()
      let link = ".mobile-device-sessions a[href^='/session/\(sessionId)?']"
      try waitForUI("document.querySelector(\(jsLiteral(link)))")
      _ = ui("document.querySelector(\(jsLiteral(link))).click()")
      let visibleMessages = "Array.from(document.querySelectorAll('.sess-message')).filter(e=>e.getClientRects().length>0 && !e.closest('[hidden],[aria-hidden=true]'))"
      try waitForUI("location.pathname === '/session/\(sessionId)' && (\(visibleMessages)).filter(e=>e.dataset.role==='agent').map(e=>e.querySelector('.sess-message-bubble')?.textContent??'').join('').includes(\(jsLiteral(reply)))")
      try waitForUI("(\(visibleMessages)).filter(e=>e.dataset.role==='user').length === 1")
      XCTAssertTrue(ui("(\(visibleMessages)).filter(e=>e.dataset.role==='user').length === 1"), "Reopening the remote conversation must not duplicate the submitted message")
    }
    XCTAssertEqual(evaluateJSONObject(web, "JSON.stringify({paths:window.unsupportedTestRoutes})")?["paths"] as? [String], [])
    let screenshot = XCTestExpectation(description: "native final page")
    web.takeSnapshot(with: nil) { image, _ in
      if let image { let attachment = XCTAttachment(image: image); attachment.name = "physical-remote-stream"; attachment.lifetime = .keepAlways; self.add(attachment) }
      screenshot.fulfill()
    }
    _ = XCTWaiter.wait(for: [screenshot], timeout: 5)
  }

  func testIPadWindowResizingRetainsDraftAndNativeNavigation() throws {
    guard UIDevice.current.userInterfaceIdiom == .pad else { throw XCTSkip("Requires an iPad simulator or device") }
    let (container, root) = try makeContainer(label: "ipad-resize")
    let keychain = makeAcceptanceKeychain(root: root)
    let owned = adoptRuntime(container: container, root: root, keychain: keychain)
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    let window = try XCTUnwrap(box.ownedWindow)
    func evaluate(_ body: String) -> [String: Any] {
      evaluateJSONObject(web, "(() => { \(body) })()") ?? [:]
    }
    func waitFor(_ predicate: String) throws {
      guard spinMainLoop(until: {
        evaluate("return JSON.stringify({ok:Boolean(\(predicate))})")["ok"] as? Bool == true
      }, timeout: 25) else {
        let diagnostic = evaluate("return JSON.stringify({url:location.href,text:document.body.innerText})")
        let attachment = XCTAttachment(string: String(describing: diagnostic))
        attachment.name = "ipad-layout-timeout"
        attachment.lifetime = .keepAlways
        add(attachment)
        XCTFail(predicate)
        throw PreparationError.observationTimedOut
      }
    }
    try waitFor("document.querySelector('.ant-modal-close') || document.querySelector('textarea:not(:disabled)')")
    _ = evaluate("document.querySelector('.ant-modal-close')?.click(); return JSON.stringify({ok:true})")
    try waitFor("!document.querySelector('.personal-welcome') && document.querySelector('textarea:not(:disabled)')")
    _ = evaluate("const t=document.querySelector('textarea:not(:disabled)'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t,'iPad 保留草稿'); t.dispatchEvent(new Event('input',{bubbles:true})); return JSON.stringify({ok:true})")
    try waitFor("document.querySelector('textarea').value === 'iPad 保留草稿'")
    // Real UIKit/WKWebView geometry, no mocked media queries or model responses.
    // This covers resizing; physical Split View gestures are a separate check.
    var wideDestinations: [String]?
    for size in [CGSize(width: 834, height: 1194), CGSize(width: 1194, height: 834),
      CGSize(width: 1512, height: 949),
      CGSize(width: 600, height: 800), CGSize(width: 390, height: 740),
      CGSize(width: 834, height: 400), CGSize(width: 834, height: 600)] {
      window.frame = CGRect(origin: .zero, size: size)
      window.rootViewController?.view.frame = window.bounds
      window.rootViewController?.view.setNeedsLayout()
      window.rootViewController?.view.layoutIfNeeded()
      try waitFor("Math.abs(innerWidth - \(Int(size.width))) < 2")
      try waitFor("document.querySelector('textarea')?.value === 'iPad 保留草稿'")
      // UIKit's safe-area resize and the WebView's viewport update settle separately.
      try waitFor("(() => { const r=document.querySelector('textarea').getBoundingClientRect(); return r.width>100 && r.top>=0 && r.bottom<=innerHeight })()")
      // Wide navigation opens capability categories through a menu button.
      // Compact navigation starts at the capability center instead of a single category.
      let hasCapabilityMenu = evaluate("return JSON.stringify({present: Boolean(document.querySelector('.workspace-rail-primary > button[aria-haspopup=\"menu\"]'))})")["present"] as? Bool == true
      if hasCapabilityMenu {
        _ = evaluate("document.querySelector('.workspace-rail-primary > button[aria-haspopup=\"menu\"]').click(); return JSON.stringify({ok:true})")
        try waitFor("document.querySelector('.workspace-capability-menu a[href=\"/market/agents\"]') && document.querySelector('.workspace-rail-primary > button[aria-expanded=\"true\"]')")
      }
      let facts = evaluate("""
        const t=document.querySelector('textarea'), r=t.getBoundingClientRect();
        const composer=document.querySelector('.workspace-home-composer')?.getBoundingClientRect();
        const main=document.querySelector('.sess-main')?.getBoundingClientRect();
        const links=[...document.querySelectorAll('.workspace-rail-primary > a,.workspace-rail-primary > button[aria-haspopup="menu"],.tablet-navigation .mobile-menu-links a,.mobile-home-shortcuts a')].map(a=>a.getAttribute('href') ?? document.querySelector('.workspace-capability-menu a[href="/market/agents"]')?.getAttribute('href'));
        return JSON.stringify({width:innerWidth,height:innerHeight,overflow:document.documentElement.scrollWidth>innerWidth,
          homeShortcuts: Boolean(document.querySelector('.mobile-home-shortcuts')),
          inputVisible:r.width>100 && r.top>=0 && r.bottom<=innerHeight,
          wideLayout:matchMedia('(max-width: 767px), (max-height: 500px) and (pointer: coarse)').matches
            || Boolean(composer && main && composer.width<=900
            && Math.abs((composer.left+composer.right)-(main.left+main.right))<4
            && main.bottom-composer.bottom>=0 && main.bottom-composer.bottom<=24),links});
        """)
      XCTAssertEqual(facts["overflow"] as? Bool, false, "\(size): \(facts)")
      XCTAssertEqual(facts["inputVisible"] as? Bool, true, "\(size): \(facts)")
      XCTAssertEqual(facts["wideLayout"] as? Bool, true, "\(size): \(facts)")
      let links = facts["links"] as? [String] ?? []
      if facts["homeShortcuts"] as? Bool == true {
        XCTAssertEqual(links, ["/projects", "/files", "/knowledge", "/market"])
      } else if !hasCapabilityMenu {
        XCTAssertEqual(links, ["/", "/projects", "/files", "/knowledge", "/market"])
      } else if let wideDestinations {
        XCTAssertEqual(links, wideDestinations, "Resizing must preserve the host's navigation destinations")
      } else {
        XCTAssertTrue(links.contains("/"))
        XCTAssertGreaterThan(links.count, 1)
        wideDestinations = links
      }
      if hasCapabilityMenu {
        _ = evaluate("document.querySelector('.workspace-rail-primary > button[aria-haspopup=\"menu\"]').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); return JSON.stringify({ok:true})")
        try waitFor("document.querySelector('.workspace-rail-primary > button[aria-expanded=\"false\"]')")
      }
      let done = expectation(description: "iPad snapshot")
      web.takeSnapshot(with: nil) { image, error in
        XCTAssertNil(error)
        if let image {
          let attachment = XCTAttachment(image: image)
          attachment.name = "ipad-\(Int(size.width))-\(Int(size.height))"
          attachment.lifetime = .keepAlways
          self.add(attachment)
        }
        done.fulfill()
      }
      wait(for: [done], timeout: 10)
    }
  }

  func testLocalOwnerStartsWithoutAccountAndSurvivesReopen() throws {
    let (container, root) = try makeContainer(label: "local-owner-device")
    let keychain = makeAcceptanceKeychain(root: root)
    let first = adoptRuntime(container: container, root: root, keychain: keychain)
    try startAndWait(first)
    let firstBox = try makeLoadedController(runtime: first, attachVisibleWindow: true)
    let web = try XCTUnwrap(firstBox.webView)
    // This case checks the compact menu on either iPhone or iPad.
    let window = try XCTUnwrap(firstBox.ownedWindow)
    window.frame = CGRect(x: 0, y: 0, width: 390, height: 740)
    window.rootViewController?.view.frame = window.bounds
    window.rootViewController?.view.setNeedsLayout()
    window.rootViewController?.view.layoutIfNeeded()
    func result(_ web: WKWebView, _ operation: String, _ payload: [String: Any]? = nil) throws -> [String: Any] {
      let response = try bridgeRequest(web, envelope: envelope(operation: operation, payload: payload))
      guard case .result(let envelope) = response else {
        XCTFail("\(operation) failed: \(response)")
        throw PreparationError.observationTimedOut
      }
      return try XCTUnwrap(envelope["result"] as? [String: Any])
    }
    func waitFor(_ predicate: String) throws {
      guard spinMainLoop(until: {
        self.evaluateJSONObject(web, "JSON.stringify({ok: Boolean(\(predicate))})")?["ok"] as? Bool == true
      }, timeout: 30) else {
        XCTFail("Page did not reach \(predicate)")
        throw PreparationError.observationTimedOut
      }
    }
    let owner = try result(web, "owner.current")
    XCTAssertEqual(owner["kind"] as? String, "local-owner")
    XCTAssertNil(owner["accountId"])
    let ownerId = try XCTUnwrap(owner["ownerId"] as? String)
    let deviceId = try XCTUnwrap(owner["deviceId"] as? String)
    XCTAssertNotEqual(ownerId, deviceId)
    let session = try result(web, "session.create", ["title": "本机所有者真机验收"])
    let sessionId = try XCTUnwrap(session["sessionId"] as? String)
    try waitFor("document.querySelector('.mobile-session-home textarea') && !document.querySelector('.mobile-session-home textarea').disabled")
    dismissPersonalWelcome(web)
    try waitFor("!document.querySelector('.personal-welcome')")
    _ = evaluateJSONObject(web, "(() => { document.querySelector('.home-mobile-header button[aria-label=\"展开导航\"]')?.click(); return JSON.stringify({ok:true}) })()")
    try waitFor("document.querySelector('.workspace-mobile-sidebar[aria-hidden=\"false\"] .mobile-switcher-footer')")
    try waitFor("document.querySelector('.mobile-switcher-footer a[href=\"/settings\"][aria-label=\"设置\"]')")
    let menu = try XCTUnwrap(evaluateJSONObject(web, "JSON.stringify({text:document.querySelector('.mobile-switcher-footer')?.innerText})")?["text"] as? String)
    for retired in ["default", "退出登录", "账号 ID", "登录", "注册"] {
      XCTAssertFalse(menu.contains(retired), "Local menu still contains \(retired)")
    }
    let settleUntil = Date().addingTimeInterval(0.8)
    _ = spinMainLoop(until: { Date() >= settleUntil }, timeout: 2)
    var snapshotDone = false
    web.takeSnapshot(with: nil) { image, error in
      XCTAssertNil(error)
      if let image {
        let attachment = XCTAttachment(image: image)
        attachment.name = "iphone-local-owner-menu"
        attachment.lifetime = .keepAlways
        self.add(attachment)
      } else { XCTFail("Missing real WebKit screenshot") }
      snapshotDone = true
    }
    XCTAssertTrue(spinMainLoop(until: { snapshotDone }, timeout: 10), "Missing local-owner menu snapshot")
    firstBox.revokeAndStop(self)
    try shutdownAndWait(first)
    let database = try KeeSqliteDatabase(path: container.databaseURL.path)
    root.addExtraDatabase(database)
    defer { try? database.closeReportingFailure() }
    XCTAssertEqual(try database.execute("SELECT id FROM identity_accounts", params: []).rows.count, 0)
    XCTAssertEqual(try database.execute("SELECT owner_id FROM host_owners", params: []).rows.count, 1)
    try database.closeReportingFailure()
    let reopened = adoptRuntime(container: container, root: root, keychain: keychain)
    try startAndWait(reopened)
    let secondBox = try makeLoadedController(runtime: reopened)
    let secondWeb = try XCTUnwrap(secondBox.webView)
    let after = try result(secondWeb, "owner.current")
    XCTAssertEqual(after["ownerId"] as? String, ownerId)
    XCTAssertEqual(after["deviceId"] as? String, deviceId)
    XCTAssertNil(after["accountId"])
    let sessions = try XCTUnwrap(try result(secondWeb, "session.list")["sessions"] as? [[String: Any]])
    XCTAssertTrue(sessions.contains { $0["sessionId"] as? String == sessionId })
    secondBox.revokeAndStop(self)
    try shutdownAndWait(reopened)
  }

  private func withPhoneLayout(_ check: (
    WKWebView, WKDocumentFixture, (String) -> Bool, (String) throws -> Void, (String) throws -> Void
  ) throws -> Void) throws {
    let (container, root) = try makeContainer(label: "device-layout")
    let keychain = makeAcceptanceKeychain(root: root)
    let runtime = adoptRuntime(container: container, root: root, keychain: keychain)
    try startAndWait(runtime)
    final class RouteObserver: KeeCoBridgeViewController {
      override func capacitorDidLoad() {
        super.capacitorDidLoad()
        let source = """
          window.unsupportedTestRoutes = [];
          window.Response = new Proxy(window.Response, { construct(target, args) {
            const response = Reflect.construct(target, args);
            if (response.status === 503 && typeof args[0] === 'string') {
              try {
                const error = JSON.parse(args[0]).error;
                if (error?.code === 'mobile_native_unavailable')
                  window.unsupportedTestRoutes.push(error.path.split('?')[0]);
              } catch {}
            }
            return response;
          }});
          """
        webView?.configuration.userContentController.addUserScript(WKUserScript(
          source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
      }
    }
    let box = try makeLoadedController(runtime: runtime, makeController: { RouteObserver() }, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    func evaluate(_ script: String) -> Bool {
      self.evaluateJSONObject(web, "JSON.stringify({ok:Boolean(\(script))})")?["ok"] as? Bool == true
    }
    func waitFor(_ predicate: String) throws {
      guard spinMainLoop(until: { evaluate(predicate) }, timeout: 30) else {
        XCTFail("Missing phone layout element: \(predicate)")
        throw PreparationError.observationTimedOut
      }
    }
    func capture(_ name: String) throws {
      let settled = Date().addingTimeInterval(0.45)
      _ = spinMainLoop(until: { Date() >= settled }, timeout: 2)
      let done = expectation(description: name)
      web.takeSnapshot(with: nil) { image, error in
        XCTAssertNil(error)
        if let image {
          let attachment = XCTAttachment(image: image)
          attachment.name = "phone-layout-" + name
          attachment.lifetime = .keepAlways
          self.add(attachment)
        } else { XCTFail("Missing rendered image") }
        done.fulfill()
      }
      wait(for: [done], timeout: 8)
      XCTAssertTrue(evaluate("document.documentElement.scrollWidth <= innerWidth + 1"))
    }
    try waitFor("document.querySelector('.mobile-session-home textarea')")
    try waitFor("document.querySelector('.personal-welcome')?.getBoundingClientRect().height > 0")
    dismissPersonalWelcome(web)
    try waitFor("!document.querySelector('.personal-welcome')")
    try check(web, box, evaluate, waitFor, capture)
    let unexpected = evaluateJSONObject(web, "JSON.stringify({paths:window.unsupportedTestRoutes})")
    XCTAssertEqual(unexpected?["paths"] as? [String], [])
    box.revokeAndStop(self)
    try shutdownAndWait(runtime)
  }

  func testPhoneComposerLayout() throws {
    try withPhoneLayout { web, box, evaluate, waitFor, capture in
      let compactRowPredicate = """
        (() => {
          const composer = document.querySelector('.agent-input-composer');
          const surface = composer.querySelector('.agent-home-composer').getBoundingClientRect();
          const input = composer.querySelector('textarea').getBoundingClientRect();
          const buttons = [...composer.querySelectorAll('.agent-home-composer-actions button')]
            .filter(button => button.getClientRects().length);
          return !composer.hasAttribute('data-mobile-expanded') && Math.abs(surface.height - 64) < 1
            && buttons.length >= 2 && buttons.every(button => {
              const rect = button.getBoundingClientRect();
              return rect.height >= 44 && Math.abs(rect.y + rect.height / 2 - input.y - input.height / 2) < 1;
            }) && !composer.querySelector('.agent-home-mobile-options');
        })()
        """
      try waitFor(compactRowPredicate)
      try capture("home")
      _ = evaluate("""
        (() => {
          const input = document.querySelector('.mobile-session-home textarea');
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, '第一行\\n第二行\\n第三行，这是一段用于检查长文本不会撑高移动端输入框的草稿。');
          input.dispatchEvent(new Event('input', {bubbles:true}));
          return true;
        })()
        """)
      try waitFor("document.querySelector('.mobile-session-home textarea').value.includes('第三行')")
      let singleRowPredicate = """
        (() => {
          const input = document.querySelector('.mobile-session-home textarea');
          const style = getComputedStyle(input);
          const rowHeight = parseFloat(style.lineHeight) + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
            + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
          return Math.abs(input.getBoundingClientRect().height - rowHeight) < 1
            && input.scrollHeight > input.clientHeight && style.overflowY === 'auto';
        })()
        """
      try waitFor(singleRowPredicate)
      try waitFor(compactRowPredicate)
      try capture("single-line-draft")
      let viewport = try XCTUnwrap(box.ownedWindow?.rootViewController as? KeeCoViewportController)
      let restingHeight = web.bounds.height
      _ = evaluate("document.querySelector('.mobile-session-home textarea').focus()")
      try waitFor("document.querySelector('[data-mobile-expanded] .agent-home-mobile-options .agent-home-permission') && document.querySelector('[data-mobile-expanded] .agent-home-mobile-options .agent-home-model-config')")
      XCTAssertTrue(spinMainLoop(until: { viewport.dockedKeyboardVisible == true && web.bounds.height < restingHeight - 100 }, timeout: 12))
      try waitFor(singleRowPredicate)
      try capture("keyboard")
      XCTAssertTrue(evaluate("document.querySelector('.agent-home-composer').getBoundingClientRect().bottom <= visualViewport.height + 1"))
      web.endEditing(true)
      _ = evaluate("document.activeElement?.blur()")
      XCTAssertTrue(spinMainLoop(until: { viewport.dockedKeyboardVisible == false && abs(web.bounds.height - restingHeight) < 2 }, timeout: 12))
      try waitFor(compactRowPredicate)
      try capture("draft-after-editing")
      XCTAssertTrue(evaluate("document.querySelector('.mobile-session-home textarea').value === '第一行\\n第二行\\n第三行，这是一段用于检查长文本不会撑高移动端输入框的草稿。'"))
    }
  }

  func testPhoneDeviceConnectionLayoutAndScanEntry() throws {
    try withPhoneLayout { _, _, evaluate, waitFor, capture in
      _ = evaluate("(history.pushState({}, '', '/profile/devices'), dispatchEvent(new PopStateEvent('popstate')), true)")
      try waitFor("Array.from(document.querySelectorAll('.local-peer button')).some(b => b.textContent.trim() === '连接设备')")
      try capture("devices")
      _ = evaluate("Array.from(document.querySelectorAll('.local-peer button')).find(b => b.textContent.trim() === '连接设备').click()")
      try waitFor("document.querySelector('.peer-mobile-choices')")
      try capture("connect")
      XCTAssertTrue(evaluate("Array.from(document.querySelectorAll('.peer-mobile-choices button')).some(b => b.textContent.includes('扫一扫') && b.getBoundingClientRect().height >= 44)"))
      XCTAssertTrue(evaluate("""
        [...document.querySelectorAll('.peer-mobile-choices button')].every(button => {
          const [icon, text, arrow] = [...button.children].map(el => el.getBoundingClientRect());
          return icon.right <= text.left && text.right <= arrow.left;
        })
        """))
      XCTAssertTrue(evaluate("document.querySelector('.peer-mobile').textContent.includes('不同网络连接')"))
      _ = evaluate("Array.from(document.querySelectorAll('.peer-mobile-choices button')).find(b => b.textContent.includes('使用连接码')).click()")
      try waitFor("document.querySelector('.peer-mobile-code input[type=password]')")
      XCTAssertTrue(evaluate("document.querySelector('.peer-mobile button[type=submit]').disabled"))
      _ = evaluate("""
        (() => {
          const input = document.querySelector('.peer-mobile-code input');
          const code = 'keeco-pair:https://relay.example.test#q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s.'
            + 'a'.repeat(43) + '.AZoSNAAAcACAAAAAAAABBg.AZoSNAAAcACAAAAAAAABBw.' + 'b'.repeat(43);
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, code);
          input.dispatchEvent(new Event('input', {bubbles:true}));
          return true;
        })()
        """)
      try waitFor("document.querySelector('.peer-mobile button[type=submit]:enabled')")
      _ = evaluate("document.querySelector('.peer-mobile button[type=submit]').click()")
      try waitFor("document.querySelector('.local-peer-form strong')?.textContent === 'relay.example.test'")
      XCTAssertTrue(evaluate("[...document.querySelectorAll('.local-peer-form button')].some(b => b.textContent.trim() === '连接服务')"))
      try capture("remote-service")
    }
  }

  func testMobileNavigationRestoresHomeDraftInIsolatedWindow() throws {
    let (container, root) = try makeContainer(label: "mobile-navigation")
    let keychain = makeAcceptanceKeychain(root: root)
    let owned = adoptRuntime(container: container, root: root, keychain: keychain)
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    let window = try XCTUnwrap(box.ownedWindow)
    let viewport = try XCTUnwrap(window.rootViewController as? KeeCoViewportController)

    func evaluate(_ body: String) -> [String: Any] {
      evaluateJSONObject(web, "(() => { \(body) })()") ?? [:]
    }
    func waitFor(_ predicate: String) throws {
      guard spinMainLoop(until: {
        evaluate("return JSON.stringify({ok: Boolean(\(predicate))})")["ok"] as? Bool == true
      }, timeout: 25) else {
        print("NATIVE_NAVIGATION_FAILURE", evaluate("return JSON.stringify({path:location.pathname+location.search,width:innerWidth,text:document.body.innerText.slice(0,4000),projects:Array.from(document.querySelectorAll('.sess-project-tree-name')).map(node=>({text:node.textContent,expanded:node.getAttribute('aria-expanded')}))})"))
        var captured = false
        web.takeSnapshot(with: nil) { image, _ in
          if let image {
            let attachment = XCTAttachment(image: image)
            attachment.name = "native-navigation-failure"
            attachment.lifetime = .keepAlways
            self.add(attachment)
          }
          captured = true
        }
        _ = spinMainLoop(until: { captured }, timeout: 5)
        XCTFail(predicate)
        throw PreparationError.observationTimedOut
      }
    }
    func capture(_ name: String) {
      // Wait for UIKit/WebKit's committed frame, not just React's DOM mutation.
      let settleUntil = Date().addingTimeInterval(0.8)
      _ = spinMainLoop(until: { Date() >= settleUntil }, timeout: 2)
      // WK's public snapshot API includes its composited layers; UIKit's
      // drawHierarchy can omit async WebKit content on a physical device.
      var rendered: UIImage?
      var snapshotDone = false
      web.takeSnapshot(with: nil) { image, error in
        XCTAssertNil(error)
        rendered = image
        snapshotDone = true
      }
      XCTAssertTrue(spinMainLoop(until: { snapshotDone }, timeout: 5))
      guard let rendered else { XCTFail("WebKit snapshot missing"); return }
      let attachment = XCTAttachment(image: rendered)
      attachment.name = "mobile-navigation-\(name)"
      attachment.lifetime = .keepAlways
      add(attachment)
      let facts = evaluate("""
        const r = e => { const b=e?.getBoundingClientRect(); return b ? {x:b.x,y:b.y,width:b.width,height:b.height,bottom:b.bottom} : null; };
        return JSON.stringify({ viewport:{width:innerWidth,height:innerHeight,visual:visualViewport.height,top:visualViewport.offsetTop}, composer:r(document.querySelector('.agent-home-composer')), input:r(document.querySelector('textarea')), main:r(document.querySelector('.sess-main')), text:document.body.innerText.slice(0,3000) });
        """)
      var diagnostic = facts
      diagnostic["nativeKeyboardOpen"] = viewport.dockedKeyboardVisible ?? false
      diagnostic["nativeWebHeight"] = web.bounds.height
      diagnostic["keyboardFrame"] = NSCoder.string(for: viewport.view.keyboardLayoutGuide.layoutFrame)
      diagnostic["safeFrame"] = NSCoder.string(for: viewport.view.safeAreaLayoutGuide.layoutFrame)
      if let data = try? JSONSerialization.data(withJSONObject: diagnostic, options: [.sortedKeys]), let json = String(data:data, encoding:.utf8) {
        let attachment = XCTAttachment(string: json)
        attachment.name = "mobile-navigation-\(name)-geometry"
        attachment.lifetime = .keepAlways
        add(attachment)
      }
    }
    try waitFor("document.querySelector('.mobile-session-home textarea') && !document.querySelector('.mobile-session-home textarea').disabled")
    // Startup keeps the shared composer and navigation available without a model.
    dismissPersonalWelcome(web)
    try waitFor("!document.querySelector('.personal-welcome')")
    let project = try bridgeRequest(web, envelope: envelope(operation: "project.create", payload: ["name":"移动端验收项目", "description":"", "commandKey":"navigation-fixture"]))
    guard case .result(let projectEnvelope) = project else { XCTFail("project.create failed: \(project)"); return }
    XCTAssertNotNil((projectEnvelope["result"] as? [String:Any])?["project"])
    let session = try bridgeRequest(web, envelope: envelope(operation: "session.create", payload: ["title":"导航验收会话"]))
    guard case .result = session else { XCTFail("session.create failed"); return }
    _ = evaluate("window.dispatchEvent(new Event('keeco-projects-changed')); return JSON.stringify({ok:true})")
    let projects = #"document.querySelector('.mobile-home-shortcuts a[href="/projects"]')"#
    try waitFor("\(projects) && document.querySelector('.mobile-home-recents')?.textContent.includes('导航验收会话')")
    dismissPersonalWelcome(web)
    try waitFor("!document.querySelector('.personal-welcome')")
    capture("home")
    let navigation = #"document.querySelector('.home-mobile-header button[aria-label="展开导航"]')"#
    let projectRow = #"document.querySelector('.mobile-switch-group button[aria-label="移动端验收项目"]')"#
    _ = evaluate("\(navigation).click(); return JSON.stringify({ok:true})")
    try waitFor("document.querySelector('.workspace-mobile-sidebar[aria-hidden=false]') && \(projectRow)")
    _ = evaluate("if (\(projectRow).getAttribute('aria-expanded') === 'false') \(projectRow).click(); return JSON.stringify({ok:true})")
    try waitFor("\(projectRow)?.getAttribute('aria-expanded') === 'true'")
    _ = evaluate("\(projectRow).click(); return JSON.stringify({ok:true})")
    try waitFor("\(projectRow)?.getAttribute('aria-expanded') === 'false'")
    _ = evaluate("\(projectRow).click(); return JSON.stringify({ok:true})")
    try waitFor("\(projectRow)?.getAttribute('aria-expanded') === 'true' && !\(projectRow).closest('.mobile-switch-group').querySelector('.mobile-switch-session')")
    capture("project-sidebar")
    let unassigned = #"document.querySelector('.mobile-switch-group button[aria-label="未归入项目"]')"#
    try waitFor(unassigned)
    _ = evaluate("if (\(unassigned).getAttribute('aria-expanded') === 'false') \(unassigned).click(); return JSON.stringify({ok:true})")
    try waitFor("\(unassigned).closest('.mobile-switch-group')?.textContent.includes('导航验收会话')")
    _ = evaluate("document.querySelector('.mobile-session-switcher button[aria-label=\"收起导航\"]').click(); return JSON.stringify({ok:true})")
    try waitFor("document.querySelector('.workspace-mobile-sidebar[aria-hidden=true]') && document.querySelector('.sess-main').getBoundingClientRect().x === 0")

    let search = "document.querySelector('.mobile-home-search')"
    try waitFor(search)
    _ = evaluate("\(search).click(); return JSON.stringify({ok:true})")
    let searchInput = #"document.querySelector('[role=combobox][aria-label="搜索工作空间内容"]')"#
    try waitFor(searchInput)
    _ = evaluate("const input=\(searchInput); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'导航验收'); input.dispatchEvent(new Event('input',{bubbles:true})); return JSON.stringify({ok:true})")
    try waitFor("document.querySelector('[aria-label=\"搜索结果\"]')?.textContent.includes('导航验收会话')")
    capture("search")
    _ = evaluate("document.querySelector('[aria-label=\"关闭搜索\"]').click(); return JSON.stringify({ok:true})")
    web.endEditing(true)
    try waitFor("\(navigation) && !\(searchInput)")
    let draft = "导航设置返回后保留的草稿"
    _ = evaluate("const input=document.querySelector('.mobile-home-composer textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,\(jsLiteral(draft))); input.dispatchEvent(new Event('input',{bubbles:true})); return JSON.stringify({ok:true})")
    try waitFor("document.querySelector('.mobile-home-composer textarea').value === \(jsLiteral(draft))")
    _ = evaluate("\(navigation).click(); return JSON.stringify({ok:true})")
    try waitFor("document.querySelector('.sess-root[data-history-open=\"true\"]')")
    try waitFor("document.querySelector('.workspace-mobile-sidebar[aria-hidden=false]')?.getBoundingClientRect().right > innerWidth * .7")
    try waitFor("document.querySelector('.mobile-home-shortcuts a[href=\"/files\"]')")
    XCTAssertEqual(evaluate("return JSON.stringify({count:document.querySelectorAll('.mobile-home-shortcuts a[href=\"/session/companion\"]').length})")["count"] as? Int, 0)
    capture("sidebar")
    _ = evaluate("document.querySelector('.mobile-switcher-footer [aria-label=\"设置\"]').click(); return JSON.stringify({ok:true})")
    try waitFor("document.querySelector('.settings-layout-index')")
    capture("settings")
    try waitFor("document.querySelector('.settings-layout-index a[href=\"/settings/models\"]')")
    try waitFor("document.querySelector('[aria-label=\"关闭设置\"]')")
    _ = evaluate("document.querySelector('[aria-label=\"关闭设置\"]').click(); return JSON.stringify({ok:true})")
    try waitFor("document.querySelector('.mobile-home-composer textarea')?.getBoundingClientRect().height > 0 && document.querySelector('.sess-main').getBoundingClientRect().x === 0")
    XCTAssertEqual(evaluate("return JSON.stringify({value:document.querySelector('.mobile-home-composer textarea').value})")["value"] as? String, draft)
    capture("returned-home")

    let projectLink = #"document.querySelector('.mobile-switch-group a[aria-label="打开项目 · 移动端验收项目"]')"#
    let home = #"document.querySelector('button[aria-label="返回首页"]')"#
    let allProjects = "document.querySelector('.mobile-project-section-heading a')"
    for viaList in [false, true] {
      _ = evaluate("\(navigation).click(); return JSON.stringify({ok:true})")
      try waitFor("document.querySelector('.workspace-mobile-sidebar[aria-hidden=false]') && \(projectLink)")
      _ = evaluate("\(projectLink).click(); return JSON.stringify({ok:true})")
      try waitFor("\(allProjects) && \(home)")
      if viaList {
        _ = evaluate("\(allProjects).click(); return JSON.stringify({ok:true})")
        try waitFor("!\(allProjects) && document.querySelector('.mobile-project-search') && \(home)")
      }
      _ = evaluate("\(home).click(); return JSON.stringify({ok:true})")
      try waitFor("\(projects) && \(navigation) && document.querySelector('.mobile-home-recents')?.textContent.includes('导航验收会话')")
    }
  }

  func testBundledUiReachesAuthenticatedWorkspaceWarmedControl() throws {
    let (container, root) = try makeContainer(label: "ui-mount")
    let owned = adoptRuntime(
      container: container, root: root, keychain: makeKeychain(label: "ui-mount"))
    try startAndWait(owned)
    let box = try makeLoadedController(
      runtime: owned, makeController: { UIStartupObservingController() },
      attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)

    let observation = observeAuthenticatedWorkspace(web)

    // The DIRECT bridge control on the same document: a describe result
    // envelope proves the carrier/dispatcher leg independently of mounting.
    let bridgeOutcome = try bridgeRequest(web, envelope: envelope(operation: "host.describe"))
    var bridgeSucceeded = false
    if case .result = bridgeOutcome { bridgeSucceeded = true }

    let geometry: [String: Any] = [
      "windowWidth": box.ownedWindow?.bounds.width ?? 0,
      "windowHeight": box.ownedWindow?.bounds.height ?? 0,
      "webViewWidth": web.bounds.width,
      "webViewHeight": web.bounds.height
    ]
    let diagnostic = boundedDiagnostic(
      pageFacts: observation.finalFacts, bridgeOutcome: bridgeOutcome,
      runtime: owned.runtime, observation: observation, documentURL: web.url,
      geometry: geometry)
    attachStartupDiagnostic(diagnostic)

    guard observation.homeMounted, observation.authSettled,
      observation.authPersistent, bridgeSucceeded
    else {
      XCTFail(
        "the bundled UI did not reach the actual authenticated workspace "
          + "state and/or the direct bridge leg failed — homeMounted="
          + "\(observation.homeMounted), authSettled=\(observation.authSettled), "
          + "authPersistent=\(observation.authPersistent), bridgeSucceeded="
          + "\(bridgeSucceeded); diagnostics (bounded, public paths only): "
          + diagnostic)
      return
    }
    // Real geometry only: both the owned window and the actual web view
    // must carry non-zero bounds.
    XCTAssertGreaterThan(
      box.ownedWindow?.bounds.width ?? 0, 0,
      "the owned window must keep real non-zero bounds")
    XCTAssertGreaterThan(
      box.ownedWindow?.bounds.height ?? 0, 0,
      "the owned window must keep real non-zero bounds")
    XCTAssertFalse(
      web.bounds.width <= 0 || web.bounds.height <= 0,
      "the web view must have real non-zero bounds inside the visible window")
    let finalFacts = try XCTUnwrap(observation.finalFacts)
    XCTAssertGreaterThanOrEqual(
      finalFacts["rootChildren"] as? Int ?? 0, 1, "#root must carry mounted content")
    XCTAssertGreaterThan(
      finalFacts["bodyTextLength"] as? Int ?? 0, 0, "the UI must render readable text")
    XCTAssertFalse(
      finalFacts["accountSheetLogin"] as? Bool ?? false,
      "the account sheet must NOT carry the guest-only login action — the "
        + "compact My tab alone is not authentication proof")
    let sheetRendered = finalFacts["accountSheetRendered"] as? Bool ?? false
    let visibleEntries = finalFacts["visibleAccountEntries"] as? Int ?? 0
    let wideLink = finalFacts["wideAuthenticatedLink"] as? Bool ?? false
    XCTAssertTrue(
      (sheetRendered && visibleEntries >= 1) || wideLink,
      "an actual authenticated-only rendered state is required: the compact "
        + "account sheet with visible entries, or the wide authenticated-only "
        + "rail link")
    let viewport = try XCTUnwrap(
      finalFacts["viewport"] as? [String: Any], "viewport facts must be readable")
    XCTAssertGreaterThan(
      (viewport["innerWidth"] as? Int ?? 0), 0,
      "the document must report a non-zero viewport width")
    XCTAssertGreaterThan(
      (viewport["innerHeight"] as? Int ?? 0), 0,
      "the document must report a non-zero viewport height")
  }

  /**
   * The COLD-START variant (4C2R6): production never blocks the UI on the
   * trusted runtime — `start` runs asynchronously and the SceneDelegate's
   * first foreground calls `resumeFromBackground` immediately. This fixture
   * reproduces that ordering with the OWNED runtime — `start` WITHOUT
   * waiting, an immediate `resumeFromBackground` (the first foreground),
   * and only THEN the actual controller navigation at the pinned root path
   * `/` inside the same OPT-IN real visible production-root window — so the
   * observation watches the REAL auth transition while the runtime settles.
   * The same actual authenticated-rendered-state bar (opened account sheet
   * with visible entries and no guest-only login action, or the wide
   * authenticated-only rail Link) with the same persistence window applies.
   * No process singleton/global swap — the same revocable WK provider box
   * and root-coordinated closed cleanup as every fixture. The bounded
   * diagnostic (with the cold-start facts) is ALWAYS attached.
   */
  func testPhoneSettingsAndMicrophoneAvailability() throws {
    let (container, root) = try makeContainer(label: "phone-feedback")
    let keychain = makeAcceptanceKeychain(root: root)
    let owned = adoptRuntime(container: container, root: root, keychain: keychain)
    try startAndWait(owned)
    let box = try makeLoadedController(runtime: owned, attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)
    dismissPersonalWelcome(web)
    let observation = observeAuthenticatedWorkspace(web)
    XCTAssertTrue(observation.authSettled)
    let audio = try XCTUnwrap(evaluateJSONObject(web, """
      JSON.stringify({ secure: window.isSecureContext,
        microphone: typeof navigator.mediaDevices?.getUserMedia === 'function',
        worklet: typeof AudioWorkletNode === 'function',
        recorder: typeof MediaRecorder === 'function',
        formats: ['audio/webm;codecs=opus','audio/webm','audio/mp4'].filter(t=>MediaRecorder.isTypeSupported(t)),
        audio: typeof AudioContext === 'function' })
      """))
    for key in ["secure", "microphone", "worklet", "recorder", "audio"] {
      XCTAssertEqual(audio[key] as? Bool, true, "Missing bundled WKWebView audio facility: \(key)")
    }
    _ = evaluateJSONObject(web, "document.querySelector('.mobile-device-trigger').click(); '{}'")
    XCTAssertTrue(spinMainLoop(until: {
      self.evaluateJSONObject(web, #"JSON.stringify({ready:!!document.querySelector('.mobile-device-picker a[href="/profile/devices?connect=1"]')?.getClientRects().length})"#)?["ready"] as? Bool == true
    }, timeout: 10))
    _ = evaluateJSONObject(web, #"document.querySelector('.mobile-device-picker a[href="/profile/devices?connect=1"]').click(); '{}'"#)
    XCTAssertTrue(spinMainLoop(until: {
      self.evaluateJSONObject(web, """
        JSON.stringify({ready:location.pathname === '/profile/devices' && !!document.querySelector('.connection-sources')
          && !document.body.textContent.includes('正在读取设备')})
        """)?["ready"] as? Bool == true
    }, timeout: 15))
    let device = try XCTUnwrap(evaluateJSONObject(web, """
      JSON.stringify({path:location.pathname, titles:Array.from(document.querySelectorAll('h1,h2,.settings-layout-heading')).filter(e=>e.getClientRects().length).map(e=>e.textContent),
        loginDevices:!!document.querySelector('.login-devices'),
        unsupported:document.body.textContent.includes('此功能暂不支持在手机上使用')})
      """))
    XCTAssertEqual(device["path"] as? String, "/profile/devices")
    XCTAssertEqual(device["loginDevices"] as? Bool, false)
    XCTAssertEqual(device["unsupported"] as? Bool, false)
    print("PHONE_AUDIO_FACILITIES \(audio)")
    print("PHONE_DEVICE_SURFACE \(device)")
    _ = evaluateJSONObject(web, "history.back(); '{}'")
    try openPhoneMicrophoneMenu(web)
    _ = evaluateJSONObject(web, """
      (function () {
        var item = Array.from(document.querySelectorAll('[role=menuitem]')).find(e=>e.textContent.trim()==='录音');
        item?.click(); return JSON.stringify({clicked:!!item});
      })()
      """)
    XCTAssertTrue(spinMainLoop(until: {
      self.evaluateJSONObject(web, "JSON.stringify({ready:location.pathname.startsWith('/session/') && location.search.includes('meeting=1')})")?["ready"] as? Bool == true
    }, timeout: 20), "The actual phone menu must create a meeting session through the native transport")
    let meeting = try XCTUnwrap(evaluateJSONObject(web, """
      JSON.stringify({path:location.pathname, unsupported:document.body.textContent.includes('此功能暂不支持在手机上使用')})
      """))
    XCTAssertEqual(meeting["unsupported"] as? Bool, false)
    print("PHONE_MEETING_CREATION \(meeting)")
  }

  func testColdStartAsyncRuntimeReachesAuthenticatedWorkspace() throws {
    let (container, root) = try makeContainer(label: "ui-cold-start")
    let owned = registerOwnedRuntime(
      RuntimeFixture(runtime: KeeCoAppHost.assembleRuntime(
        container: container, keychainStore: makeKeychain(label: "ui-cold-start"))), root: root)
    // ASYNC start — NO wait before the controller exists (production shape).
    var startFacts: KeeTrustedRuntime.Facts?
    owned.runtime.start { facts in startFacts = facts }
    // The SceneDelegate's FIRST foreground resume, immediately.
    owned.runtime.resumeFromBackground()
    // Only now the actual controller navigation happens — in the real
    // visible window, exactly like the warmed control.
    let box = try makeLoadedController(
      runtime: owned, makeController: { UIStartupObservingController() },
      attachVisibleWindow: true)
    let web = try XCTUnwrap(box.webView)

    // Bounded tracking that the async start actually completed and started.
    XCTAssertTrue(
      spinMainLoop(until: { startFacts != nil }, timeout: 60),
      "the asynchronous runtime start must complete (bounded)")
    let factsAtStart = try XCTUnwrap(startFacts)
    XCTAssertTrue(factsAtStart.started, "the async start must report started")
    let coldStartFacts: [String: Any] = [
      "started": factsAtStart.started,
      "identityReady": factsAtStart.identityReady,
      "phase": factsAtStart.phase
    ]

    let observation = observeAuthenticatedWorkspace(web)
    let bridgeOutcome = try bridgeRequest(web, envelope: envelope(operation: "host.describe"))
    var bridgeSucceeded = false
    if case .result = bridgeOutcome { bridgeSucceeded = true }

    let geometry: [String: Any] = [
      "windowWidth": box.ownedWindow?.bounds.width ?? 0,
      "windowHeight": box.ownedWindow?.bounds.height ?? 0,
      "webViewWidth": web.bounds.width,
      "webViewHeight": web.bounds.height
    ]
    let diagnostic = boundedDiagnostic(
      pageFacts: observation.finalFacts, bridgeOutcome: bridgeOutcome,
      runtime: owned.runtime, observation: observation, documentURL: web.url,
      geometry: geometry, coldStartFacts: coldStartFacts)
    attachStartupDiagnostic(diagnostic)

    guard observation.homeMounted, observation.authSettled,
      observation.authPersistent, bridgeSucceeded
    else {
      XCTFail(
        "the cold-start bundled UI did not reach the actual authenticated "
          + "workspace state and/or the direct bridge leg failed — homeMounted="
          + "\(observation.homeMounted), authSettled=\(observation.authSettled), "
          + "authPersistent=\(observation.authPersistent), bridgeSucceeded="
          + "\(bridgeSucceeded); diagnostics (bounded, public paths only): "
          + diagnostic)
      return
    }
    XCTAssertGreaterThan(
      box.ownedWindow?.bounds.width ?? 0, 0,
      "the owned window must keep real non-zero bounds")
    XCTAssertGreaterThan(
      box.ownedWindow?.bounds.height ?? 0, 0,
      "the owned window must keep real non-zero bounds")
    XCTAssertFalse(
      web.bounds.width <= 0 || web.bounds.height <= 0,
      "the web view must have real non-zero bounds inside the visible window")
    let finalFacts = try XCTUnwrap(observation.finalFacts)
    XCTAssertGreaterThanOrEqual(
      finalFacts["rootChildren"] as? Int ?? 0, 1, "#root must carry mounted content")
    XCTAssertGreaterThan(
      finalFacts["bodyTextLength"] as? Int ?? 0, 0, "the UI must render readable text")
    XCTAssertFalse(
      finalFacts["accountSheetLogin"] as? Bool ?? false,
      "the account sheet must NOT carry the guest-only login action — the "
        + "compact My tab alone is not authentication proof")
    let sheetRendered = finalFacts["accountSheetRendered"] as? Bool ?? false
    let visibleEntries = finalFacts["visibleAccountEntries"] as? Int ?? 0
    let wideLink = finalFacts["wideAuthenticatedLink"] as? Bool ?? false
    XCTAssertTrue(
      (sheetRendered && visibleEntries >= 1) || wideLink,
      "an actual authenticated-only rendered state is required: the compact "
        + "account sheet with visible entries, or the wide authenticated-only "
        + "rail link")
    let viewport = try XCTUnwrap(
      finalFacts["viewport"] as? [String: Any], "viewport facts must be readable")
    XCTAssertGreaterThan(
      (viewport["innerWidth"] as? Int ?? 0), 0,
      "the document must report a non-zero viewport width")
    XCTAssertGreaterThan(
      (viewport["innerHeight"] as? Int ?? 0), 0,
      "the document must report a non-zero viewport height")
  }

  /**
   * TEST-ONLY observer-contract regression (4D-R2, diagnostic — NOT product
   * acceptance): validates the document-start React root-error observer in
   * ISOLATION, with no bundled asset, no runtime and no backend — a bare
   * non-persistent WKWebView loads ONLY the real observer script, then a
   * driver acts exactly as the bundled production react-dom 19.2.7 does
   * (verified in its chunk): inject() → onCommitFiberRoot(rendererId,
   * fiberRoot) → fiberRoot.onUncaughtError(error, {componentStack}).
   * Contract under test: the shim installs when no devtools hook exists,
   * wraps the root callback exactly once (a second commit must not
   * double-wrap), records a bounded {name, message, componentStack,
   * exceptionStack} with explicit counters, forwards the SAME this and
   * arguments to the original, and preserves a thrown outcome untouched. No fake
   * DOM/backend/auth and no app content is involved — the warmed/cold
   * startup tests remain the only actual UI evidence.
   */
  func testStartupObserverWrapsReactRootErrorCallbackPreservingOriginalOutcome() throws {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = WKWebsiteDataStore.nonPersistent()
    configuration.userContentController.addUserScript(
      WKUserScript(
        source: UIStartupObservingController.observerSource,
        injectionTime: .atDocumentStart,
        forMainFrameOnly: true))
    let web = WKWebView(frame: .zero, configuration: configuration)
    web.loadHTMLString(
      "<!doctype html><html><body></body></html>", baseURL: URL(string: "about:blank"))
    XCTAssertTrue(
      spinMainLoop(until: { web.url != nil && !web.isLoading }, timeout: 10),
      "the isolated observer page must finish loading")

    let outcome = try XCTUnwrap(
      evaluateJSONObject(
        web,
        """
        (function () {
          var diag = window.__keecoStartupDiagnostics;
          var observer = diag && diag.reactObserver;
          var hook = window.__REACT_DEVTOOLS_GLOBAL_HOOK__;
          if (!observer || !hook) {
            return JSON.stringify({ observer: observer || null, hookMissing: !hook });
          }
          var recorder = { calls: [], threw: null };
          var injectReturned = hook.inject({});
          var customThis = { marker: 'this-preservation' };
          var fakeRoot = {
            onUncaughtError: function (error, info) {
              recorder.calls.push({
                thisPreserved: this === customThis,
                name: error && error.name,
                message: error && error.message,
                componentStack: info && info.componentStack
              });
              throw new Error('original-outcome-throws');
            }
          };
          hook.onCommitFiberRoot(1, fakeRoot);
          hook.onCommitFiberRoot(1, fakeRoot);
          try {
            fakeRoot.onUncaughtError.call(customThis, new Error('captured-message'), {
              componentStack: '  at RealComponent'
            });
          } catch (thrown) {
            recorder.threw = String(thrown && thrown.message);
          }
          return JSON.stringify({
            injectReturned: typeof injectReturned + ':' + String(injectReturned),
            recorder: recorder,
            observer: observer
          });
        })()
        """),
      "the observer driver must return its JSON outcome")

    XCTAssertFalse(
      outcome["hookMissing"] as? Bool ?? false,
      "the observer shim and diagnostics must exist on the isolated page")
    let observer = try XCTUnwrap(
      outcome["observer"] as? [String: Any], "reactObserver facts must be present")
    XCTAssertTrue(observer["hookInstalled"] as? Bool ?? false, "the shim must install")
    XCTAssertTrue(observer["injectCalled"] as? Bool ?? false, "inject must be accepted")
    XCTAssertTrue(
      observer["rootCallbackWrapped"] as? Bool ?? false,
      "the root callback must be wrapped on the first commit")
    XCTAssertEqual(observer["wrappedCalls"] as? Int ?? 0, 1, "exactly one forwarded call")
    XCTAssertEqual(observer["capturedCount"] as? Int ?? 0, 1, "exactly one bounded capture")
    let captured = try XCTUnwrap(
      (observer["captured"] as? [[String: Any]])?.first, "the capture must be recorded")
    XCTAssertEqual(captured["name"] as? String, "Error")
    XCTAssertEqual(captured["message"] as? String, "captured-message")
    XCTAssertTrue(
      (captured["componentStack"] as? String)?.contains("RealComponent") ?? false,
      "the bounded componentStack must be captured")
    let recorder = try XCTUnwrap(
      outcome["recorder"] as? [String: Any], "the original callback must have run")
    let call = try XCTUnwrap(
      (recorder["calls"] as? [[String: Any]])?.first,
      "the original callback must receive the forwarded invocation")
    XCTAssertTrue(call["thisPreserved"] as? Bool ?? false, "`this` must be forwarded unchanged")
    XCTAssertEqual(call["name"] as? String, "Error")
    XCTAssertEqual(call["message"] as? String, "captured-message")
    XCTAssertTrue(
      (call["componentStack"] as? String)?.contains("RealComponent") ?? false,
      "arguments must be forwarded unchanged")
    XCTAssertEqual(
      recorder["threw"] as? String, "original-outcome-throws",
      "a thrown original outcome must propagate untouched through the wrapper")
    XCTAssertTrue(
      (outcome["injectReturned"] as? String ?? "").hasPrefix("number:"),
      "inject must return the numeric renderer id")
  }
}
