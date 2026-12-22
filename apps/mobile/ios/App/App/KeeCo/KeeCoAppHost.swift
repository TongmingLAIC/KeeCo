import Foundation

/**
 * The lifecycle surface the UIKit delegates forward host transitions to
 * (phase 3D). Production's implementation is `KeeCoAppHost` itself; the
 * scene lifecycle tests inject a recorder so the FORWARDING is verified
 * without a live UIKit scene. With a scene manifest declared (see
 * `AppInfo.plist`), UIKit delivers the transitions through
 * `UISceneDelegate.sceneWillEnterForeground(_:)` /
 * `sceneDidEnterBackground(_:)` — the application delegate's
 * `applicationDidEnterBackground`/`applicationWillEnterForeground` are NOT
 * called and are deliberately absent from `AppDelegate`.
 */
protocol KeeCoHostLifecycle: AnyObject {
  func suspendForBackground(
    deadline: TimeInterval,
    completion: ((KeeTrustedRuntime.DrainOutcome) -> Void)?
  )
  func resumeFromBackground()
  func shutdown(completion: ((KeeTrustedRuntime.ShutdownOutcome) -> Void)?)
}

/**
 * Process-level KeeCo host: owns the trusted runtime for the app's lifetime
 * and publishes admission changes to the UI layer (via NotificationCenter;
 * the Capacitor plugin turns them into plugin events).
 *
 * Bootstrap failure is recorded, never hidden: if the application container
 * cannot be resolved, or the owner database cannot open, the host still
 * exists so the status surface can report the honest `bootstrapErrorCode` —
 * no capability is faked and no fallback storage is invented.
 *
 * Phase 3: bootstrap starts the runtime ASYNCHRONOUSLY (no synchronous
 * startup on the main thread). The UI never waits on the trusted queue; it
 * observes `admissionDidChangeNotification` and the plugin's status call,
 * which reads a nonblocking snapshot. The runtime's nil container is the
 * fail-closed outcome (there is no temporary-directory fallback anymore).
 */
public final class KeeCoAppHost: KeeCoHostLifecycle {
  public static let admissionDidChangeNotification =
    Notification.Name("co.keeco.host.admission-did-change")

  private static let lock = NSLock()
  private static var sharedHost: KeeCoAppHost?

  public static var shared: KeeCoAppHost? {
    lock.lock()
    defer { lock.unlock() }
    return sharedHost
  }

  /**
   * Idempotent; called from `application(_:didFinishLaunchingWithOptions:)`.
   * The completion (main queue) receives the post-start facts — including
   * the honest failure state of a failed bootstrap.
   */
  public static func bootstrap(completion: ((KeeTrustedRuntime.Facts) -> Void)? = nil) {
    lock.lock()
    defer { lock.unlock() }
    guard sharedHost == nil else { return }
    let host = KeeCoAppHost()
    sharedHost = host
    host.runtime.start { facts in
      completion?(facts)
    }
  }

  public let runtime: KeeTrustedRuntime

  /**
   * Narrow factory seam (phase 4C3B): production runtime assembly in ONE
   * testable place — ONE keychain store, ONE credential vault over it, both
   * handed to the runtime, so the storage facts and the `secrets` facility
   * share a single key authority. The vault stays native; only bounded
   * strings cross into the private trusted JSC, and the master key never
   * reaches JS. Tests inject their OWN container and store (never the
   * production namespace); production passes its defaults.
   */
  static func assembleRuntime(
    container: KeeCoContainer?, keychainStore: KeeKeychainStore
  ) -> KeeTrustedRuntime {
    KeeTrustedRuntime(
      container: container,
      keychainStore: keychainStore,
      nativeVault: KeeCredentialVault(keychainStore: keychainStore)
    )
  }

  private init(container: KeeCoContainer? = KeeCoContainer.standard()) {
    #if KEECO_ISOLATED_ACCEPTANCE
    let store = KeeKeychainStore(service: "co.keeco.mobile.native-tests.device")
    runtime = Self.assembleRuntime(container: container, keychainStore: store)
    #else
    runtime = Self.assembleRuntime(container: container, keychainStore: KeeKeychainStore())
    #endif
    runtime.admission.onTransition = { state in
      NotificationCenter.default.post(
        name: KeeCoAppHost.admissionDidChangeNotification,
        object: nil,
        userInfo: ["admission": state.rawValue]
      )
    }
  }

  /**
   * Entering the background: admission closes immediately; the drain is
   * asynchronous and deadline-bounded and — with a live shared-identity
   * engine — awaits the ACTUAL shared suspend + drain (`.drained` only when
   * the whole chain settled within the deadline; `.expired` claims nothing
   * while earlier work may still run; `.failed(code)` reports a real shared
   * failure). No background residency is promised or implied.
   */
  func suspendForBackground(
    deadline: TimeInterval = 2.0,
    completion: ((KeeTrustedRuntime.DrainOutcome) -> Void)? = nil
  ) {
    runtime.suspendForBackground(deadline: deadline, completion: completion)
  }

  /**
   * Returning to the foreground: with a shared-suspended engine, admission
   * reopens only after the ACTUAL shared resume succeeds; a failed resume
   * keeps it closed with an explicit sanitized code (honest unavailability,
   * retryable on the next foreground — no invented refresh policy).
   */
  func resumeFromBackground() {
    runtime.resumeFromBackground()
  }

  /**
   * Termination/host close: terminal, asynchronous; the completion carries
   * the EXPLICIT shutdown outcome — `.closed` is the stop-confirm after the
   * ACTUAL shared close and the raw SQLite closure; `.closeFailed(code)`
   * keeps the handles retained and retryable and never claims closed.
   */
  func shutdown(completion: ((KeeTrustedRuntime.ShutdownOutcome) -> Void)? = nil) {
    runtime.shutdown(completion: completion)
  }
}
