import ContactsUI
import EventKit
import PhotosUI
import SwiftUI
import UIKit

/// A write-only grant and a limited set of readable photos are distinct system permissions.
struct KeeAddAccess {
  let permission: String
  let state: String
  let canAdd: Bool
  let canRequest: Bool
  let onlyAdds: Bool

  var summary: [String: Any] {
    KeeDeviceAccess.summary(permission, state: state, onlyAdds: onlyAdds, canRequestMinimum: canRequest)
  }

  static func supports(_ permission: String) -> Bool {
    if permission == "photos" { return true }
    if #available(iOS 17, *), permission == "calendar" { return true }
    return false
  }

  static func current(_ permission: String) -> Self? {
    switch permission {
    case "photos":
      return Self(readWrite: PHPhotoLibrary.authorizationStatus(for: .readWrite),
        addOnly: PHPhotoLibrary.authorizationStatus(for: .addOnly))
    case "calendar": return Self(calendar: EKEventStore.authorizationStatus(for: .event))
    default: return nil
    }
  }

  init(readWrite: PHAuthorizationStatus, addOnly: PHAuthorizationStatus) {
    permission = "photos"
    canAdd = addOnly == .authorized || addOnly == .limited
    canRequest = readWrite == .notDetermined && addOnly == .notDetermined
    onlyAdds = canAdd && readWrite != .authorized && readWrite != .limited
    switch readWrite {
    case .authorized: state = "granted"
    case .limited: state = "limited"
    case .restricted: state = "unavailable"
    case .notDetermined: state = onlyAdds ? "limited" : "not-determined"
    case .denied: state = onlyAdds ? "limited" : "denied"
    @unknown default: state = "unavailable"
    }
  }

  init(calendar status: EKAuthorizationStatus) {
    permission = "calendar"
    canRequest = status == .notDetermined && Self.supports("calendar")
    if #available(iOS 17, *) {
      onlyAdds = status == .writeOnly
      canAdd = onlyAdds || status == .fullAccess
    } else {
      onlyAdds = false
      canAdd = status == .authorized
    }
    if onlyAdds { state = "limited" }
    else if canAdd { state = "granted" }
    else if status == .restricted { state = "unavailable" }
    else { state = status == .notDetermined ? "not-determined" : "denied" }
  }
}

@MainActor final class KeeMinimumAccess: @preconcurrency KeeDeviceExtension {
  nonisolated static let actions = ["access.minimum"]
  private let request: KeeDeviceRequest
  private var started = false

  init(_ request: KeeDeviceRequest) { self.request = request }

  func start() {
    guard !started, request.alive else { return }
    guard UIApplication.shared.applicationState == .active,
      request.host?.viewIfLoaded?.window?.windowScene?.activationState == .foregroundActive,
      request.host?.presentedViewController == nil else { request.finish("failed", "foreground_required"); return }
    guard let permission = request.input["permission"] as? String,
      KeeAddAccess.current(permission)?.canRequest == true else { request.finish("failed", "permission_denied"); return }
    started = true
    if permission == "photos" {
      PHPhotoLibrary.requestAuthorization(for: .addOnly) { [weak self] status in
        Task { @MainActor in self?.finish(permission, granted: status == .authorized || status == .limited) }
      }
    } else if #available(iOS 17, *), permission == "calendar" {
      KeeDeviceData.events.requestWriteOnlyAccessToEvents { [weak self] granted, error in
        Task { @MainActor in self?.finish(permission, granted: granted && error == nil) }
      }
    } else { request.finish("failed", "device_unavailable") }
  }

  private func finish(_ permission: String, granted: Bool) {
    guard request.alive else { return }
    guard granted, let current = KeeAddAccess.current(permission), current.canAdd, current.state == "limited" || current.state == "granted"
    else { request.finish("failed", "permission_denied"); return }
    request.complete(current.summary)
  }

  // iOS owns the prompt. A released job must ignore its eventual callback.
  func cancel() {}
}

/// Only the OS can change a limited grant. Selected identifiers never enter the native bridge.
@MainActor final class KeeLimitedAccess: @preconcurrency KeeDeviceExtension {
  nonisolated static let actions = ["access.select"]

  nonisolated static func supports(_ permission: String) -> Bool {
    if permission == "photos" { return true }
    if #available(iOS 18, *), permission == "contacts" { return true }
    return false
  }

  private let request: KeeDeviceRequest
  private let permission: String
  private var anchor: UIViewController?
  private weak var picker: UIViewController?
  private var started = false
  private var opened = false
  private var finished = false
  private var monitoring: Task<Void, Never>?

  init(_ request: KeeDeviceRequest) {
    self.request = request
    permission = request.input["permission"] as? String ?? ""
  }

  private func ready() -> Bool {
    guard request.alive, !finished else { return false }
    guard UIApplication.shared.applicationState == .active,
      let host = request.host, host.viewIfLoaded?.window?.windowScene?.activationState == .foregroundActive,
      host.presentedViewController == nil else { end("foreground_required"); return false }
    guard KeeDeviceAccess.snapshot(permission, location: nil)["canSelect"] as? Bool == true else {
      end("permission_denied"); return false
    }
    return true
  }

  func start() {
    guard !started, ready(), let host = request.host else { return }
    started = true
    KeeDeviceData.invalidateSelection(permission)
    if permission == "photos" {
      PHPhotoLibrary.shared().presentLimitedLibraryPicker(from: host) { [weak self] _ in
        Task { @MainActor in self?.completed() }
      }
    } else if #available(iOS 18, *), permission == "contacts" {
      let container = UIHostingController(rootView: ContactAnchor(
        ready: { [weak self] in self?.ready() == true },
        completed: { [weak self] in self?.completed() }))
      anchor = container
      host.addChild(container)
      container.view.backgroundColor = .clear
      container.view.isUserInteractionEnabled = false
      container.view.accessibilityElementsHidden = true
      container.view.frame = CGRect(x: 0, y: 0, width: 1, height: 1)
      host.view.addSubview(container.view)
      container.didMove(toParent: host)
    } else { end("device_unavailable"); return }

    // A swipe or Cancel can dismiss the system UI without returning any identifiers.
    // Wait for dismissal before waking the host so it can refresh permissions immediately.
    let deadline = ProcessInfo.processInfo.systemUptime + 6
    guard observe(deadline) else { return }
    monitoring = Task { @MainActor [weak self] in
      while !Task.isCancelled, self?.observe(deadline) == true {
        try? await Task.sleep(nanoseconds: 100_000_000)
      }
    }
  }

  private func recordPresentation() {
    guard !opened else { return }
    opened = true
    request.selectionOpened()
  }

  private func completed() {
    guard !finished, request.alive else { return }
    recordPresentation()
  }

  private func observe(_ deadline: TimeInterval) -> Bool {
    guard request.alive, !finished else { cancel(); return false }
    let presented = anchor?.presentedViewController ?? request.host?.presentedViewController
    if let presented {
      picker = presented
      recordPresentation()
    }
    if UIApplication.shared.applicationState == .background || request.host?.viewIfLoaded?.window == nil {
      end("foreground_required")
      return false
    }
    if presented == nil {
      if opened { end(nil); return false }
      if ProcessInfo.processInfo.systemUptime >= deadline { end("picker_unavailable"); return false }
    }
    return true
  }

  private func end(_ failure: String?) {
    guard !finished else { return }
    let allowed = KeeDeviceAccess.snapshot(permission, location: nil)["canSelect"] as? Bool == true
    cancel()
    // A completed picker is evidence of a handoff only, even if access is still limited.
    if opened { request.finish("opened") }
    else { request.finish("failed", allowed ? failure ?? "picker_unavailable" : "permission_denied") }
  }

  func cancel() {
    guard !finished else { return }
    finished = true
    monitoring?.cancel()
    monitoring = nil
    picker?.dismiss(animated: false)
    anchor?.willMove(toParent: nil)
    anchor?.view.removeFromSuperview()
    anchor?.removeFromParent()
    anchor = nil
    if started { KeeDeviceData.invalidateSelection(permission) }
  }
}

@available(iOS 18, *)
private struct ContactAnchor: View {
  let ready: () -> Bool
  let completed: () -> Void
  @State private var shown = false
  @State private var started = false

  var body: some View {
    Color.clear
      .contactAccessPicker(isPresented: $shown) { _ in completed() }
      .onAppear {
        guard !started else { return }
        started = true
        if ready() { shown = true }
      }
  }
}
