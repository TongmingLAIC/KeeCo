import LocalAuthentication
import UIKit
import UserNotifications

/// A plugin lease grants only the right to request an authenticated inbox.
/// The OS receiver never asks KeeCo which profile happens to be active.
final class CarrierPermit: @unchecked Sendable {
  private let lock = NSLock()
  let owner: String
  private var expiry: Int64

  init(_ owner: String, until: Int64) { self.owner = owner; expiry = until }
  func renew(_ until: Int64) { lock.lock(); expiry = until; lock.unlock() }
  var valid: Bool {
    lock.lock(); defer { lock.unlock() }
    return expiry > Int64(Date().timeIntervalSince1970 * 1000)
  }

  func revoke() {
    renew(0)
    Task { @MainActor in KeeCarrierAccess.current?.revoke(self) }
  }
}

@MainActor final class KeeCarrierAccess {
  static let shortcut = "ac.cn.tlaic.keeco.carrier"
  nonisolated static let notification = "keeco.carrier.inbox"
  nonisolated static let warning = "keeco.carrier.warning"
  static private(set) var current: KeeCarrierAccess?
  let receiver: KeeCarrierReceiver
  private var active: UIViewController?
  private var authentication: LAContext?
  private var grant: CarrierPermit?
  private var pending: Task<Void, Never>?
  private var shield: UIView?
  private var expiry: Task<Void, Never>?
  private var background: UIBackgroundTaskIdentifier = .invalid
  private var budget: Task<Void, Never>?
  private var alertTime: Date?

  init(receiver: KeeCarrierReceiver) { self.receiver = receiver }

  static func launch() {
    var shortcuts = UIApplication.shared.shortcutItems ?? []
    shortcuts.removeAll { $0.type == shortcut }
    if let access = installed() {
      current = access
      access.refresh()
      shortcuts.append(UIApplicationShortcutItem(type: shortcut, localizedTitle: "运营商信息",
        localizedSubtitle: nil, icon: UIApplicationShortcutIcon(systemImageName: "message"), userInfo: nil))
    }
    UIApplication.shared.shortcutItems = shortcuts
  }

  private static func installed() -> KeeCarrierAccess? {
    #if !targetEnvironment(simulator) && !targetEnvironment(macCatalyst)
    // 26.0 only delivers an MMS locator. Take responsibility for the inbox
    // only on versions that deliver a complete MMS in the notification.
    guard #available(iOS 26.1, *), UIDevice.current.userInterfaceIdiom == .phone,
      !ProcessInfo.processInfo.isiOSAppOnMac, Bundle.main.bundleIdentifier == "ac.cn.tlaic.keeco",
      Bundle.main.object(forInfoDictionaryKey: "KeeCoSigningCapabilities") as? String == "Carrier/App.entitlements",
      let local = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else { return nil }
    let mailbox = KeeCarrierMailbox(root: local.appendingPathComponent("CarrierInbox", isDirectory: true))
    let receiver = KeeCarrierReceiver(mailbox: mailbox, link: KeeCarrierService.link) { failed in
      await current?.post(failed)
    }
    return KeeCarrierAccess(receiver: receiver)
    #else
    return nil
    #endif
  }

  func refresh() {
    receiver.refresh()
    if UIApplication.shared.applicationState == .background && receiver.link.configured() { extend() }
  }

  private func extend() {
    guard background == .invalid else { return }
    background = UIApplication.shared.beginBackgroundTask(withName: "Store carrier messages") { [weak self] in self?.endBudget() }
    guard background != .invalid else { return }
    budget = Task { [weak self] in
      try? await Task.sleep(nanoseconds: 12_000_000_000)
      if !Task.isCancelled { self?.endBudget() }
    }
  }
  private func endBudget() {
    budget?.cancel()
    budget = nil
    if background != .invalid {
      UIApplication.shared.endBackgroundTask(background)
      background = .invalid
    }
  }

  static func notice(failed: Bool) -> UNNotificationRequest {
    let content = UNMutableNotificationContent()
    content.title = "运营商信息"
    content.body = failed ? "接收遇到问题，请打开收件箱并检查设备存储和默认应用设置。" : "收到新信息，验证身份后查看。"
    content.sound = .default
    return UNNotificationRequest(identifier: failed ? warning : notification, content: content, trigger: nil)
  }

  private func post(_ failed: Bool) async {
    if failed {
      if let alertTime, Date().timeIntervalSince(alertTime) < 600 { return }
      alertTime = Date()
    }
    try? await UNUserNotificationCenter.current().add(Self.notice(failed: failed))
  }

  func status() async -> [String: Any] {
    refresh()
    let authorization = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    let configured = receiver.link.configured()
    let lines = configured ? (try? receiver.link.lines()) ?? [] : []
    return ["configured": configured, "notification": KeeDeviceScreenTime.notification(authorization),
      "sms": lines.contains { $0.services.contains(.sms) },
      "mms": lines.contains { $0.services.contains(.mms) },
      "rcs": lines.contains { $0.services.contains(.rcs) }]
  }

  @available(iOS 26.0, *)
  func settings(_ permit: CarrierPermit) async throws {
    do { try await receiver.mailbox.prepare() } catch { throw KeeDeviceCarrier.Failure.storage }
    guard permit.valid, !Task.isCancelled else { throw KeeDeviceCarrier.Failure.expired }
    guard let url = URL(string: UIApplication.openDefaultApplicationsSettingsURLString),
      UIApplication.shared.applicationState == .active, await UIApplication.shared.open(url) else {
      throw KeeDeviceCarrier.Failure.unavailable
    }
  }

  static func capture(_ response: UNNotificationResponse) {
    guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
      [notification, warning].contains(response.notification.request.identifier) else { return }
    current?.requestOpen()
  }

  static func capture(_ shortcut: UIApplicationShortcutItem) -> Bool {
    guard shortcut.type == Self.shortcut, shortcut.userInfo?.isEmpty != false, let current else { return false }
    current.requestOpen()
    return true
  }

  private func requestOpen() {
    pending?.cancel()
    pending = Task { [weak self] in
      for _ in 0..<100 {
        guard let self, !Task.isCancelled else { return }
        if let window = self.window, let host = window.rootViewController, host.presentedViewController == nil {
          try? await self.open(host, permit: nil, allowed: { !Task.isCancelled })
          return
        }
        try? await Task.sleep(nanoseconds: 150_000_000)
      }
    }
  }

  private var window: UIWindow? {
    guard UIApplication.shared.applicationState == .active, UIApplication.shared.isProtectedDataAvailable else { return nil }
    return UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
      .first { $0.activationState == .foregroundActive }?.windows.first { $0.isKeyWindow }
  }

  func open(_ host: UIViewController, permit: CarrierPermit?, allowed: @escaping @MainActor () -> Bool) async throws {
    typealias Failure = KeeDeviceCarrier.Failure
    guard #available(iOS 26.1, *), host === window?.rootViewController,
      host.presentedViewController == nil, authentication == nil, active == nil else { throw Failure.foreground }
    guard allowed(), permit?.valid != false else { throw Failure.expired }
    let context = LAContext()
    authentication = context
    grant = permit
    defer {
      if authentication === context {
        authentication = nil
        if active == nil { grant = nil }
      }
    }
    guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) else { throw Failure.denied }
    do {
      let verified = try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "查看这台 iPhone 上的运营商信息")
      guard verified else { throw Failure.denied }
    } catch {
      if let code = (error as? LAError)?.code, [.userCancel, .appCancel, .systemCancel].contains(code) { throw CancellationError() }
      throw Failure.denied
    }
    for _ in 0..<20 where UIApplication.shared.applicationState == .inactive {
      try await Task.sleep(nanoseconds: 100_000_000)
    }
    do { try await receiver.mailbox.prepare() } catch { throw Failure.storage }
    guard allowed(), authentication === context, !Task.isCancelled, permit?.valid != false else { throw Failure.expired }
    guard window?.rootViewController === host, host.presentedViewController == nil,
      host.traitCollection.sceneCaptureState != .active else { throw Failure.foreground }
    let controller = KeeCarrierInbox.controller(self)
    active = controller
    controller.modalPresentationStyle = .fullScreen
    await withCheckedContinuation { continuation in
      host.present(controller, animated: true) { continuation.resume() }
    }
    guard active === controller, controller.viewIfLoaded?.window != nil, permit?.valid != false else {
      close()
      throw Failure.foreground
    }
    if permit != nil {
      expiry = Task { [weak self] in
        while !Task.isCancelled {
          if permit?.valid != true { self?.close(); return }
          try? await Task.sleep(nanoseconds: 400_000_000)
        }
      }
    }
    UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [Self.notification, Self.warning])
  }

  var authorized: Bool {
    active?.viewIfLoaded?.window != nil && window != nil && grant?.valid != false && shield == nil
  }

  func isCurrent(_ controller: UIViewController?) -> Bool { authorized && active === controller }

  #if KEECO_NATIVE_TEST_HOST && targetEnvironment(simulator)
  @available(iOS 26.1, *)
  func presentFixture(from host: UIViewController, permit: CarrierPermit?) async -> CarrierInboxState {
    let model = CarrierInboxState(access: self)
    let controller = KeeCarrierInbox.controller(model)
    controller.modalPresentationStyle = .fullScreen
    active = controller
    grant = permit
    await withCheckedContinuation { continuation in
      host.present(controller, animated: false) { continuation.resume() }
    }
    return model
  }
  #endif

  func review(_ draft: CarrierDraft, controller: UIViewController, submit: @escaping () -> Void) {
    guard authorized, draft.valid, controller === active, controller.presentedViewController == nil else { return }
    let review = KeeDeviceReview(draft.number, symbol: "message", action: "确认发送",
      fields: [("线路", draft.line.label + " · " + draft.channel.rawValue), ("正文", draft.text)],
      hint: "发送可能产生运营商费用。")
    controller.present(KeeDeviceConfirm("确认发送信息", review) { [weak self] accepted in
      if accepted, self?.authorized == true, self?.active === controller { submit() }
    }, animated: true)
  }

  func obscure() {
    guard active != nil, let window = active?.viewIfLoaded?.window, shield == nil else { return }
    let cover = UIView(frame: window.bounds)
    cover.backgroundColor = .systemBackground
    cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    cover.accessibilityViewIsModal = true
    window.addSubview(cover)
    shield = cover
  }

  func resume() {
    refresh()
    if grant?.valid == false || !UIApplication.shared.isProtectedDataAvailable { close() }
    shield?.removeFromSuperview()
    shield = nil
  }

  func revoke(_ permit: CarrierPermit) {
    if permit === grant { close() }
  }

  func close() {
    obscure()
    pending?.cancel()
    pending = nil
    authentication?.invalidate()
    authentication = nil
    expiry?.cancel()
    expiry = nil
    grant = nil
    let controller = active
    active = nil
    controller?.viewIfLoaded?.endEditing(true)
    if let presenter = controller?.presentingViewController {
      presenter.dismiss(animated: false) { [weak self] in
        if UIApplication.shared.applicationState == .active {
          self?.shield?.removeFromSuperview()
          self?.shield = nil
        }
      }
    }
  }
}

final class KeeDeviceCarrier: KeeDeviceExtension {
  static let actions = ["carrier.status", "carrier.settings", "carrier.open"]
  enum Failure: String, Error {
    case storage = "carrier_storage_unavailable"
    case expired = "carrier_session_expired"
    case denied = "permission_denied"
    case foreground = "foreground_required"
    case unavailable = "carrier_unavailable"
  }

  private let request: KeeDeviceRequest
  private var operation: Task<Void, Never>?
  init(_ request: KeeDeviceRequest) { self.request = request }
  func cancel() { operation?.cancel() }
  func start() {
    operation = Task { @MainActor [weak self] in
      guard let self, self.request.alive else { return }
      let request = self.request
      do {
        guard #available(iOS 26.0, *), let access = KeeCarrierAccess.current else { throw Failure.unavailable }
        guard request.input.isEmpty else { request.finish("failed", "invalid_request"); return }
        guard let lease = request.carrierPermit, lease.valid else { throw Failure.expired }
        switch request.action {
        case "carrier.status":
          let state = await access.status()
          guard lease.valid else { throw Failure.expired }
          request.complete(state)
        case "carrier.settings":
          try await access.settings(lease)
          request.finish("opened")
        case "carrier.open":
          guard let host = request.host else { throw Failure.foreground }
          try await access.open(host, permit: lease, allowed: { request.alive })
          request.finish("opened")
        default: throw Failure.unavailable
        }
      } catch is CancellationError {
        request.finish("cancelled")
      } catch {
        request.finish("failed", (error as? Failure)?.rawValue ?? Failure.unavailable.rawValue)
      }
    }
  }
}
