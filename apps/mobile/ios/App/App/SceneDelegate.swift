import UIKit

/**
 * KeeCo scene delegate, following the pinned Capacitor 8.5.3 SPM template's
 * scene shape: the scene — not the application delegate — owns the
 * `UIWindow`, created against the connected `UIWindowScene`, with the
 * production `KeeCoViewportController` — containing the hardened
 * `KeeCoBridgeViewController` — as its root view controller.
 *
 * Phase 3D: this is also where the REAL lifecycle transitions arrive. With
 * a scene manifest declared (single scene, `AppInfo.plist`), UIKit delivers
 * background/foreground through `sceneDidEnterBackground(_:)` /
 * `sceneWillEnterForeground(_:)` here — the application-level equivalents
 * are never called and are deliberately absent from `AppDelegate`. Entering
 * the background closes native admission immediately, then awaits the
 * bounded shared suspend + drain; returning to the foreground reopens
 * admission only after the ACTUAL shared resume succeeds — never a business
 * or refresh claim invented on the iOS side.
 *
 * Only fixed public destinations reach navigation. URLs and intent arguments are
 * never forwarded to Capacitor.
 */
class SceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?

  /**
   * The lifecycle forwarding seam (phase 3D): production forwards to the
   * shared process host; `KeeSceneLifecycleTests` injects a recorder so the
   * delegate→host wiring is tested directly. Reading `KeeCoAppHost.shared`
   * here returns nil until `bootstrap()` runs, which is the honest idle
   * state (nothing forwards anywhere before the host exists).
   */
  var hostLifecycle: KeeCoHostLifecycle? = KeeCoAppHost.shared

  func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard let windowScene = scene as? UIWindowScene else { return }
    window = UIWindow(windowScene: windowScene)
    #if KEECO_NATIVE_TEST_HOST
    // NativeTests build configuration ONLY (derived from Debug): the
    // isolated XCTest host shows an EMPTY native view controller — never a
    // faked product UI or a fake bridge. Debug and Release always install
    // the production viewport container around the real hardened bridge
    // view controller; this is a compile-time harness shape, not a runtime
    // toggle.
    window?.rootViewController = UIViewController()
    #else
    window?.rootViewController = KeeCoViewportController()
    #endif
    window?.makeKeyAndVisible()
    if let response = connectionOptions.notificationResponse {
      KeeTodoReminders.captureOpen(response)
      KeeCarrierAccess.capture(response)
    }
    for activity in connectionOptions.userActivities { KeeSystemNavigation.shared.accept(activity) }
    if let shortcut = connectionOptions.shortcutItem, !KeeCarrierAccess.capture(shortcut) {
      _ = KeeSystemNavigation.shared.accept(shortcut, cold: true)
    }
  }

  func windowScene(_ windowScene: UIWindowScene, performActionFor shortcutItem: UIApplicationShortcutItem,
    completionHandler: @escaping (Bool) -> Void) {
    completionHandler(KeeCarrierAccess.capture(shortcutItem) || KeeSystemNavigation.shared.accept(shortcutItem))
  }

  func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
    KeeSystemNavigation.shared.accept(userActivity)
  }

  // MARK: - Real lifecycle forwarding (scene-based, phase 3D)

  func sceneWillEnterForeground(_ scene: UIScene) {
    resumeHostWork()
  }

  func sceneDidBecomeActive(_ scene: UIScene) { KeeCarrierAccess.current?.resume() }
  func sceneWillResignActive(_ scene: UIScene) { KeeCarrierAccess.current?.obscure() }

  func sceneDidEnterBackground(_ scene: UIScene) {
    KeeCarrierAccess.current?.close()
    KeeSystemNavigation.shared.clear()
    suspendHostWork()
  }

  /// Forwarding bodies, kept separate from the UIKit entry points so the
  /// wiring is testable without a live `UIScene` instance (the tests call
  /// these directly and separately assert the delegate implements the real
  /// UISceneDelegate selectors).
  func resumeHostWork() {
    hostLifecycle?.resumeFromBackground()
  }

  func suspendHostWork() {
    hostLifecycle?.suspendForBackground(deadline: 2.0, completion: nil)
  }
}
