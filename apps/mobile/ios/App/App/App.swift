import AppIntents
import Capacitor
import UIKit
import UserNotifications

/**
 * KeeCo iOS application delegate.
 *
 * The supported pattern from the pinned Capacitor 8.5.3 SPM template: a
 * plain `UIResponder` application delegate that hands each scene connection
 * a `SceneDelegate` configuration. The SCENE delegate owns the window,
 * installs the root view controller, and receives the REAL lifecycle
 * transitions (phase 3D): with a scene manifest declared in
 * `AppInfo.plist`, UIKit delivers background/foreground through
 * `UISceneDelegate.sceneDidEnterBackground(_:)` /
 * `sceneWillEnterForeground(_:)` and does NOT call the application-level
 * `applicationDidEnterBackground`/`applicationWillEnterForeground` — so
 * those forwards live in `SceneDelegate`, not here (an application-level
 * forward would be dead code pretending to be a guarantee).
 *
 * The process-level host (`KeeCoAppHost` — the trusted runtime with its
 * serial executor, native SQLite/Keychain/files edges and the ACTUAL shared
 * trusted engine evaluating the packaged `keeco-trusted-carrier` artifact)
 * is bootstrapped here, asynchronously: bootstrap returns immediately, the
 * status surface reports the honest interim and failure states, and nothing
 * on the main thread waits on the trusted queue.
 *
 * Foreground resumption reopens admission only after the ACTUAL shared
 * resume succeeds (see `KeeCoAppHost.resumeFromBackground`); no domain or
 * refresh claim is invented on the iOS side.
 */
@main
class AppDelegate: UIResponder, UIApplicationDelegate, UNUserNotificationCenterDelegate {
  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    KeeDeviceFacilities.prepareCapabilities()
    UNUserNotificationCenter.current().delegate = self
    KeeCarrierAccess.launch()
    KeeDeviceFacilities.prepareCapabilities()
    KeeExportProgress.retireInterrupted()
    #if KEECO_NATIVE_TEST_HOST
    // NativeTests build configuration ONLY (derived from Debug; see
    // project.pbxproj and the App scheme's TestAction). The isolated XCTest
    // host must not run production startup against the production
    // container/Keychain namespace; tests construct their OWN injected
    // runtimes over owned fixture resources instead. This is a compile-time
    // harness shape, never a runtime preference/URL/environment toggle:
    // Debug and Release always bootstrap the real host.
    #else
    KeeCoAppHost.bootstrap()
    #endif
    return true
  }

  func application(
    _ application: UIApplication,
    configurationForConnecting connectingSceneSession: UISceneSession,
    options: UIScene.ConnectionOptions
  ) -> UISceneConfiguration {
    let configuration = UISceneConfiguration(
      name: "Default Configuration",
      sessionRole: connectingSceneSession.role
    )
    configuration.delegateClass = SceneDelegate.self
    return configuration
  }

  func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
    KeeTodoReminders.captureOpen(response)
    Task { @MainActor in KeeCarrierAccess.capture(response); completionHandler() }
  }
  func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
    let identifier = notification.request.identifier
    if identifier == KeeCarrierAccess.notification || identifier == KeeCarrierAccess.warning {
      Task { @MainActor in
        let access = KeeCarrierAccess.current
        completionHandler(access != nil && access?.authorized != true ? [.banner, .sound] : [])
      }
      return
    }
    completionHandler(Self.presentation(for: identifier, screenTime: KeeDeviceScreenTime.store))
  }

  func applicationProtectedDataWillBecomeUnavailable(_ application: UIApplication) {
    KeeCarrierAccess.current?.close()
  }

  func application(_ application: UIApplication, shouldAllowExtensionPointIdentifier identifier: UIApplication.ExtensionPointIdentifier) -> Bool {
    identifier != .keyboard || !KeeWiFiEditor.isEditing
  }

  static func presentation(for identifier: String, screenTime: KeeScreenTimeStore?) -> UNNotificationPresentationOptions {
    let allowed = identifier.hasPrefix("keeco.todo.") || identifier.hasPrefix("keeco.device.")
      || (identifier.hasPrefix("keeco.screen.") && (try? screenTime?.permitsNotice(identifier)) == true)
    return allowed ? [.banner, .sound] : []
  }

  func applicationWillTerminate(_ application: UIApplication) {
    // BEST-EFFORT ONLY, not a guarantee: iOS commonly kills a suspended
    // process without ever calling this, so nothing about durable state or
    // closure may depend on it. The background DRAIN in
    // `SceneDelegate.sceneDidEnterBackground(_:)` is a suspend-and-drain,
    // NOT a close: it stops new work and settles in-flight work, but the
    // owner database is deliberately left open for a foreground resume.
    // Only the runtime's in-memory resources and OS handles die with the
    // process; durable on-disk data persists and is simply reopened (after
    // recovery) on next launch. The shutdown's explicit outcome is
    // deliberately ignored here (nothing may act on it before the process
    // dies) — a failed close stays visible in the status facts.
    KeeCoAppHost.shared?.shutdown()
  }
}

@available(iOS 16.0, *)
struct KeeCoShortcuts: AppShortcutsProvider {
  static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: OpenKeeCoIntent(),
      phrases: ["打开 \(.applicationName)", "进入 \(.applicationName) 会话"],
      shortTitle: "打开 KeeCo",
      systemImageName: "bubble.left.and.bubble.right")
    AppShortcut(
      intent: KeeDraftPhotoIntent(),
      phrases: ["用 \(.applicationName) 拍照", "拍照添加到 \(.applicationName) 草稿"],
      shortTitle: "拍照",
      systemImageName: "camera")
    AppShortcut(
      intent: KeeDraftPhotosIntent(),
      phrases: ["用 \(.applicationName) 选照片", "选择照片加入 \(.applicationName) 草稿"],
      shortTitle: "选照片或视频",
      systemImageName: "photo.on.rectangle")
    AppShortcut(
      intent: KeeDraftFileIntent(),
      phrases: ["用 \(.applicationName) 选文件", "选择文件加入 \(.applicationName) 草稿"],
      shortTitle: "选文件",
      systemImageName: "folder")
    AppShortcut(
      intent: OpenKeeSystemEntryIntent(),
      phrases: ["查看 \(.applicationName) 的 \(\.$entry)", "打开 \(.applicationName) 功能"],
      shortTitle: "查看 KeeCo 功能",
      systemImageName: "square.grid.2x2")
    AppShortcut(
      intent: ManageKeeSearchIntent(),
      phrases: ["管理 \(.applicationName) 的系统搜索入口"],
      shortTitle: "管理系统搜索入口",
      systemImageName: "magnifyingglass")
  }
}
