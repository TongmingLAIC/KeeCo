import CoreLocation
import CryptoKit
import NetworkExtension
import UIKit

@MainActor final class KeeDeviceWiFi: NSObject, @preconcurrency KeeDeviceExtension {
  nonisolated static let actions = ["wifiNetwork.status", "wifiNetwork.join"]

  struct Gateway {
    let apply: @MainActor (NEHotspotConfiguration, @escaping (Error?) -> Void) -> Void
    let current: @MainActor (@escaping (String?, NEHotspotNetworkSecurityType) -> Void) -> Void
  }

  nonisolated static var hasInfoAccess: Bool {
    KeeDeviceBuild.production != nil
  }

  nonisolated static func mayDiscloseName(_ authorization: CLAuthorizationStatus, _ accuracy: CLAccuracyAuthorization) -> Bool {
    (authorization == .authorizedAlways || authorization == .authorizedWhenInUse) && accuracy == .fullAccuracy
  }

  @MainActor static func installed() -> Gateway? {
    guard hasInfoAccess, [.phone, .pad].contains(UIDevice.current.userInterfaceIdiom),
      Bundle.main.object(forInfoDictionaryKey: "KeeCoSigningCapabilities") as? String == "WiFi/App.entitlements" else { return nil }
    return Gateway(apply: { configuration, reply in
      NEHotspotConfigurationManager.shared.apply(configuration) { error in reply(error) }
    }, current: { reply in
      NEHotspotNetwork.fetchCurrent { network in reply(network?.ssid, network?.securityType ?? .unknown) }
    })
  }

  private let request: KeeDeviceRequest
  private var editor: KeeWiFiEditor?
  private weak var dialog: KeeDeviceConfirm?
  private var waiting = false
  private var timer: DispatchWorkItem?

  init(_ request: KeeDeviceRequest) { self.request = request }

  func cancel() {
    timer?.cancel()
    timer = nil
    waiting = false
    NotificationCenter.default.removeObserver(self)
    editor?.discard()
    editor = nil
  }

  func start() {
    request.withWiFi { gateway in
      guard UIApplication.shared.applicationState == .active else { request.finish("failed", "foreground_required"); return }
      if request.action == "wifiNetwork.status" { observePath(); return }
      guard gateway != nil else { request.finish("failed", "wifi_unavailable"); return }
      let form = KeeWiFiEditor()
      let prompt = KeeDeviceConfirm("临时加入 Wi-Fi", .init("", symbol: "wifi", action: "请求加入",
        hint: "仅支持设有密码的个人网络。名称和密码仅交给 iOS。锁屏或离开 KeeCo 超过 15 秒后，系统会断开临时连接。",
        source: KeeDeviceReview.thisDevice)) { [weak self] accepted in
          self?.submit(accepted)
        }
      editor = form
      dialog = prompt
      prompt.wifi = form
      let center = NotificationCenter.default
      // The system's approval sheet also makes the app inactive. Clear an open editor
      // immediately, but let an already submitted request finish unless we leave the app.
      for name in [UIApplication.willResignActiveNotification, UIApplication.didEnterBackgroundNotification,
        UIApplication.protectedDataWillBecomeUnavailableNotification] {
        center.addObserver(self, selector: #selector(resign(_:)), name: name, object: nil)
      }
      request.present(prompt)
    }
  }

  @objc private func resign(_ notification: Notification) {
    guard request.alive else { return }
    if editor != nil {
      cancel()
      dialog?.dismiss(animated: false)
      request.finish("cancelled")
    } else if notification.name != UIApplication.willResignActiveNotification {
      cancel()
      request.finish("failed", "foreground_required")
    }
  }

  private func submit(_ accepted: Bool) {
    guard let editor else { return }
    defer { editor.discard(); self.editor = nil }
    guard accepted, let configuration = editor.configuration else { request.finish("cancelled"); return }
    guard UIApplication.shared.applicationState == .active,
      request.host?.viewIfLoaded?.window?.windowScene?.activationState == .foregroundActive else {
      request.finish("failed", "foreground_required")
      return
    }
    request.withWiFi { gateway in
      guard let gateway else { request.finish("failed", "wifi_unavailable"); return }
      // Match the exact SSID bytes. Never retain the credentials in a job, receipt or callback.
      let target = SHA256.hash(data: Data(configuration.ssid.utf8))
      waiting = true
      gateway.apply(configuration) { [weak self] error in
        DispatchQueue.main.async { self?.applied(error, target) }
      }
    }
  }

  private func applied(_ error: Error?, _ target: SHA256.Digest) {
    guard waiting else { return }
    waiting = false
    request.withWiFi { gateway in
      guard let gateway else { request.finish("failed", "wifi_unavailable"); return }
      if let error = error as NSError? {
        let code = error.domain == NEHotspotConfigurationErrorDomain ? NEHotspotConfigurationError(rawValue: error.code) : nil
        switch code {
        case .userDenied: request.finish("cancelled")
        case .alreadyAssociated: observePath("alreadyAssociated")
        case .applicationIsNotInForeground: request.finish("failed", "foreground_required")
        case .pending: request.finish("failed", "device_busy")
        default: request.finish("failed", "wifi_join_failed")
        }
        return
      }
      // Applying a configuration doesn't establish association. The service can
      // return nil or an old network while iOS is changing the active interface.
      let fallback = DispatchWorkItem { [weak self] in self?.settle("submitted") }
      timer = fallback
      DispatchQueue.main.asyncAfter(deadline: .now() + 4, execute: fallback)
      verify(gateway, target, attempts: 4)
    }
  }

  private func verify(_ gateway: Gateway, _ target: SHA256.Digest, attempts: Int) {
    guard timer != nil else { return }
    request.withWiFi { _ in
      gateway.current { [weak self] name, type in
        let matched = type == .personal && name.map { SHA256.hash(data: Data($0.utf8)) == target } == true
        DispatchQueue.main.async {
          guard let self, self.timer != nil else { return }
          if matched { self.settle("verified") }
          else if attempts == 1 { self.settle("submitted") }
          else {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.75) { [weak self] in
              self?.verify(gateway, target, attempts: attempts - 1)
            }
          }
        }
      }
    }
  }

  private func settle(_ result: String) {
    guard let timer else { return }
    timer.cancel()
    self.timer = nil
    if result == "verified" { complete(true, result) }
    else { observePath(result) }
  }

  private func observePath(_ result: String? = nil) {
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      let path = KeeDeviceSystem.wifiPath()
      DispatchQueue.main.async { self?.complete(path, result) }
    }
  }

  private func complete(_ path: Bool?, _ result: String?) {
    request.withWiFi { gateway in
      var data: [String: Any] = ["connected": path as Any? ?? NSNull(), "canJoin": gateway != nil]
      if let result { data["result"] = result }
      request.complete(data)
    }
  }
}

@MainActor final class KeeWiFiEditor: NSObject, UITextFieldDelegate {
  private static weak var active: KeeWiFiEditor?
  static var isEditing: Bool { active != nil }
  private weak var accept: UIButton?
  private(set) var configuration: NEHotspotConfiguration?
  private final class Form: UIStackView {
    override func layoutSubviews() {
      let large = traitCollection.preferredContentSizeCategory.isAccessibilityCategory
      for case let row as UIStackView in arrangedSubviews {
        row.axis = large ? .vertical : .horizontal
        row.alignment = large ? .fill : .center
      }
      super.layoutSubviews()
    }
  }
  let form: UIStackView = Form()
  let name = UITextField()
  let password = UITextField()

  override init() {
    super.init()
    form.axis = .vertical
    form.spacing = 18
    for (title, input) in [("网络名称", name), ("密码", password)] {
      let label = UILabel()
      label.text = title
      label.font = UIFontMetrics(forTextStyle: .subheadline).scaledFont(for: .systemFont(ofSize: 15, weight: .medium))
      label.adjustsFontForContentSizeCategory = true
      label.textColor = KeeDeviceConfirm.secondaryText
      label.numberOfLines = 0
      let width = label.widthAnchor.constraint(equalToConstant: 85)
      width.priority = .defaultHigh
      width.isActive = true
      input.accessibilityLabel = title
      input.backgroundColor = UIColor { traits in
        traits.userInterfaceStyle == .dark ? .tertiarySystemFill : UIColor(red: 245/255, green: 247/255, blue: 251/255, alpha: 1)
      }
      input.layer.cornerRadius = 10
      input.leftView = UIView(frame: CGRect(x: 0, y: 0, width: 12, height: 1))
      input.leftViewMode = .always
      input.rightView = UIView(frame: CGRect(x: 0, y: 0, width: 12, height: 1))
      input.rightViewMode = .always
      input.isSecureTextEntry = input === password
      input.textContentType = .oneTimeCode
      input.autocapitalizationType = .none
      input.autocorrectionType = .no
      input.spellCheckingType = .no
      input.smartQuotesType = .no
      input.smartDashesType = .no
      input.smartInsertDeleteType = .no
      input.textDragInteraction?.isEnabled = false
      if #available(iOS 17.0, *) { input.inlinePredictionType = .no }
      if #available(iOS 18.0, *) { input.writingToolsBehavior = .none }
      input.keyboardType = input === name ? .default : .asciiCapable
      input.returnKeyType = input === name ? .next : .done
      input.font = .preferredFont(forTextStyle: .subheadline)
      input.adjustsFontForContentSizeCategory = true
      input.placeholder = input === name ? "输入完整网络名称" : "8–63 位英文、数字或符号"
      input.delegate = self
      input.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
      input.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
      input.setContentCompressionResistancePriority(.required, for: .vertical)
      input.addAction(UIAction { [weak self] _ in self?.update() }, for: .editingChanged)
      let row = UIStackView(arrangedSubviews: [label, input])
      row.spacing = 12
      row.alignment = .center
      row.heightAnchor.constraint(greaterThanOrEqualToConstant: 52).isActive = true
      form.addArrangedSubview(row)
    }
  }

  func attach(accept: UIButton) {
    self.accept = accept
    accept.configurationUpdateHandler = { button in
      (button as? KeeDeviceConfirm.PrimaryButton)?.gradient.isHidden = !button.isEnabled
      button.configuration?.background.backgroundColor = button.isEnabled ? .clear : .tertiarySystemFill
      button.configuration?.titleTextAttributesTransformer = .init { [weak button] attributes in
        var value = attributes
        value.font = .preferredFont(forTextStyle: .headline)
        value.foregroundColor = button?.isEnabled == true ? .white : KeeDeviceConfirm.secondaryText
        return value
      }
    }
    Self.active = self
    update()
  }

  private var valid: Bool {
    guard let ssid = name.text, let secret = password.text else { return false }
    return Self.valid(ssid, secret) && name.markedTextRange == nil && password.markedTextRange == nil
  }

  static func valid(_ ssid: String, _ secret: String) -> Bool {
    return (1...32).contains(ssid.utf8.count) && !ssid.trimmingCharacters(in: .whitespaces).isEmpty
      && ssid.rangeOfCharacter(from: .controlCharacters.union(.newlines)) == nil
      && (8...63).contains(secret.utf8.count) && secret.utf8.allSatisfy { (32...126).contains($0) }
      && !secret.trimmingCharacters(in: .whitespaces).isEmpty
  }

  private func update() {
    accept?.isEnabled = valid
  }

  func prepare() -> Bool {
    guard valid, let name = name.text, let password = password.text else { return false }
    let personal = NEHotspotConfiguration(ssid: name, passphrase: password, isWEP: false)
    personal.joinOnce = true
    configuration = personal
    return true
  }

  func clear() {
    for input in [name, password] {
      input.resignFirstResponder()
      input.text = nil
      input.undoManager?.removeAllActions(withTarget: input)
    }
    if Self.active === self { Self.active = nil }
    update()
  }

  func discard() {
    clear()
    configuration = nil
  }

  func textFieldShouldReturn(_ textField: UITextField) -> Bool {
    if textField === name { password.becomeFirstResponder() }
    else { textField.resignFirstResponder() }
    return false
  }

  func textField(_ textField: UITextField, shouldChangeCharactersIn range: NSRange, replacementString string: String) -> Bool {
    string.rangeOfCharacter(from: .controlCharacters.union(.newlines)) == nil
  }
}
