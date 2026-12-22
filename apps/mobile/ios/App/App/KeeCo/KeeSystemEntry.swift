import AppIntents
import CoreSpotlight
import UIKit
import UniformTypeIdentifiers

/// These four settings destinations retain their published identifiers and Siri parameters.
enum KeeSystemEntry: String, CaseIterable {
  case camera, share, calendar, permissions

  static let domain = "ac.cn.tlaic.keeco.public-entries"
  static let preference = "keeco.public-entries.enabled"

  var searchItem: CSSearchableItem {
    let name: String
    switch self {
    case .camera: name = "KeeCo 相机"
    case .share: name = "KeeCo 系统分享"
    case .calendar: name = "KeeCo 日历"
    case .permissions: name = "KeeCo 设备权限"
    }
    return Self.item(rawValue, name: name, detail: "在 KeeCo 中查看此功能和权限。")
  }

  static func item(_ key: String, name: String, detail: String) -> CSSearchableItem {
    let fields = CSSearchableItemAttributeSet(contentType: .item)
    fields.title = name
    fields.contentDescription = detail
    let item = CSSearchableItem(uniqueIdentifier: domain + "." + key, domainIdentifier: domain, attributeSet: fields)
    item.expirationDate = .distantFuture
    return item
  }

  static func from(_ activity: NSUserActivity, enabled: Bool) -> Self? {
    guard enabled, activity.activityType == CSSearchableItemActionType,
      let identifier = activity.userInfo?[CSSearchableItemActivityIdentifier] as? String else { return nil }
    return allCases.first { identifier == domain + "." + $0.rawValue }
  }
}

@MainActor final class KeeSystemNavigation {
  enum Destination: Equatable {
    case publicEntry(KeeSystemEntry)
    case draft(KeeLauncherTarget)
    case dialer
    var key: String {
      switch self {
      case .publicEntry(let entry): return entry.rawValue
      case .draft(let target): return target.rawValue
      case .dialer: return "dialer"
      }
    }
  }
  static let shared = KeeSystemNavigation()
  static let dialerShortcut = "ac.cn.tlaic.keeco.dialer"
  private var dialerEnabled = false
  private var dialerKey: String?
  private var validDialer: (() -> Bool)?
  private var expiry: DispatchWorkItem?
  private var awaitingRestore = false
  private var coldItem: (key: String, deadline: TimeInterval)?
  private var pendingDialer = false
  private var pendingSearch = false
  weak var bridge: KeeCoBridgeViewController?
  private var pending: Task<Void, Never>?

  func refreshDialer(enabled: Bool) {
    dialerEnabled = enabled
    bindDialer(key: nil)
    awaitingRestore = enabled
  }

  func bindDialer(key: String?, until: Int64 = 0, valid: @escaping () -> Bool = { false }) {
    let key = dialerEnabled && valid() ? key : nil
    if key != dialerKey && pendingDialer { clear() }
    expiry?.cancel()
    expiry = nil
    dialerKey = key
    validDialer = key == nil ? nil : valid
    awaitingRestore = false
    defer { coldItem = nil }
    var items = UIApplication.shared.shortcutItems ?? []
    guard key != nil || items.contains(where: { $0.type == Self.dialerShortcut }) else { return }
    items.removeAll { $0.type == Self.dialerShortcut }
    if let key {
      items.append(UIApplicationShortcutItem(type: Self.dialerShortcut, localizedTitle: "蜂窝拨号",
        localizedSubtitle: nil, icon: UIApplicationShortcutIcon(systemImageName: "phone"), userInfo: ["lease": key as NSString]))
      let cleanup = DispatchWorkItem { [weak self] in
        if let self, self.dialerKey == key, !valid() { self.bindDialer(key: nil) }
      }
      expiry = cleanup
      DispatchQueue.main.asyncAfter(deadline: .now() + max(0, Double(until) / 1000 - Date().timeIntervalSince1970), execute: cleanup)
      if let coldItem, key == coldItem.key, ProcessInfo.processInfo.systemUptime < coldItem.deadline { navigate(.dialer) }
    }
    UIApplication.shared.shortcutItems = items
  }

  // UIKit may deliver the launch item before the host has restored the installation.
  // Only its opaque lease can wait, never a number, URL or an arbitrary action.
  func accept(_ shortcut: UIApplicationShortcutItem, cold: Bool = false) -> Bool {
    guard dialerEnabled, shortcut.type == Self.dialerShortcut, shortcut.userInfo?.count == 1,
      let key = shortcut.userInfo?["lease"] as? String, key.utf8.count == 44,
      Data(base64Encoded: key)?.count == 32 else { return false }
    if cold && awaitingRestore {
      coldItem = (key, ProcessInfo.processInfo.systemUptime + 30)
      return false
    }
    guard dialerKey == key, validDialer?() == true else { return false }
    navigate(.dialer)
    return true
  }

  func accept(_ activity: NSUserActivity) {
    if let entry = KeeSystemSearch.shared.destination(activity) { navigate(entry, fromSearch: true) }
  }

  func clearSearch() {
    if pendingSearch { clear() }
  }

  func clear() {
    pending?.cancel()
    pending = nil
    pendingDialer = false
    pendingSearch = false
    coldItem = nil
  }

  func open(_ entry: KeeSystemEntry) {
    navigate(.publicEntry(entry))
  }

  func openDraft(_ target: KeeLauncherTarget) {
    navigate(.draft(target))
  }

  private func navigate(_ entry: Destination, fromSearch: Bool = false) {
    clear()
    pendingSearch = fromSearch
    if case .dialer = entry { pendingDialer = true }
    // A cold launch can deliver a system activity before the signed local page has mounted.
    // Keep only the most recent request and stop as soon as the router consumes it.
    let deadline = ProcessInfo.processInfo.systemUptime + 30
    pending = Task { @MainActor [weak self] in
      while !Task.isCancelled, ProcessInfo.processInfo.systemUptime < deadline {
        if case .dialer = entry, self?.validDialer?() != true { return }
        if UIApplication.shared.applicationState == .active, UIApplication.shared.isProtectedDataAvailable,
          let bridge = self?.bridge, await bridge.openSystemEntry(entry) { return }
        try? await Task.sleep(nanoseconds: 200_000_000)
      }
    }
  }
}

@available(iOS 16.0, *)
extension KeeSystemEntry: AppEnum {
  static var typeDisplayRepresentation: TypeDisplayRepresentation = "KeeCo 功能"
  static var caseDisplayRepresentations: [Self: DisplayRepresentation] = [
    .camera: "相机", .share: "系统分享", .calendar: "日历", .permissions: "设备权限"
  ]
}

@available(iOS 16.0, *)
struct OpenKeeSystemEntryIntent: AppIntent {
  static var title: LocalizedStringResource = "查看 KeeCo 功能"
  static var openAppWhenRun: Bool { true }
  static var authenticationPolicy: IntentAuthenticationPolicy { .requiresAuthentication }
  @Parameter(title: "功能") var entry: KeeSystemEntry

  @MainActor func perform() async throws -> some IntentResult {
    KeeSystemNavigation.shared.open(entry)
    return .result()
  }
}

@MainActor final class KeeSystemSearch {
  static let shared = KeeSystemSearch()
  static let drafts = [
    (KeeLauncherTarget.draftPhoto, "拍照"),
    (.draftPhotos, "选照片或视频"),
    (.draftFile, "选文件")
  ]
  static var items: [CSSearchableItem] {
    KeeSystemEntry.allCases.map(\.searchItem) + drafts.map { target, label in
      KeeSystemEntry.item(target.rawValue, name: "KeeCo " + label, detail: "添加到新会话草稿，不会自动发送。")
    }
  }

  enum Failure: String, Error {
    case busy = "system_search_busy"
    case unavailable = "system_search_unavailable"
    case failed = "system_search_failed"
  }

  private let defaults: UserDefaults
  private let submit: @MainActor (Bool) async throws -> Void
  private let draftsKey = "keeco.public-entries.drafts"
  private let removingKey = "keeco.public-entries.removing"
  private var editing = false
  private(set) var revision = 0

  init(defaults: UserDefaults = .standard, submit: @escaping @MainActor (Bool) async throws -> Void = { enabled in
    let index = CSSearchableIndex.default()
    if enabled {
      guard CSSearchableIndex.isIndexingAvailable() else { throw Failure.unavailable }
      try await index.indexSearchableItems(KeeSystemSearch.items)
    } else {
      try await index.deleteSearchableItems(withDomainIdentifiers: [KeeSystemEntry.domain])
    }
  }) {
    self.defaults = defaults
    self.submit = submit
  }

  var enabled: Bool { defaults.bool(forKey: KeeSystemEntry.preference) }
  var legacy: Bool { enabled && !defaults.bool(forKey: draftsKey) }
  var status: [String: Bool] { legacy ? ["enabled": true, "legacy": true] : ["enabled": enabled] }

  func destination(_ activity: NSUserActivity) -> KeeSystemNavigation.Destination? {
    guard enabled, !defaults.bool(forKey: removingKey) else { return nil }
    if let entry = KeeSystemEntry.from(activity, enabled: true) { return .publicEntry(entry) }
    guard !legacy, activity.activityType == CSSearchableItemActionType,
      let identifier = activity.userInfo?[CSSearchableItemActivityIdentifier] as? String,
      let (target, _) = Self.drafts.first(where: { identifier == KeeSystemEntry.domain + "." + $0.0.rawValue }) else { return nil }
    return .draft(target)
  }

  func apply(_ value: Bool, reviewedAt: Int) async throws {
    // Siri and the plugin page share one device preference. A delayed approval
    // must not undo a newer edit from the other surface.
    guard !editing, reviewedAt == revision else { throw Failure.busy }
    editing = true
    defer { editing = false; revision += 1 }
    if !value {
      // Refuse stale taps immediately. Keep the last accepted scope for a
      // visible retry until Spotlight actually accepts the removal.
      defaults.set(true, forKey: removingKey)
      KeeSystemNavigation.shared.clearSearch()
    }
    do { try await submit(value) }
    catch let error as Failure { throw error }
    catch { throw Failure.failed }
    defaults.set(value, forKey: draftsKey)
    defaults.set(value, forKey: KeeSystemEntry.preference)
    defaults.removeObject(forKey: removingKey)
  }
}

/// Siri may run outside the foreground scene. A review belongs to one live installation and owner.
final class KeeSearchPublication: @unchecked Sendable {
  static let shared = KeeSearchPublication()
  final class Ticket {}
  private let lock = NSLock()
  private weak var issuer: AnyObject?
  private var owner: String?
  private var expiry: Int64 = 0
  private var ticket = Ticket()
  private let now: () -> Int64

  init(now: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }) {
    self.now = now
  }

  func update(_ issuer: AnyObject, owner: String?, until: Int64) {
    lock.lock(); defer { lock.unlock() }
    if owner == nil && self.issuer !== issuer { return }
    if self.issuer !== issuer || self.owner != owner || self.expiry <= now() { ticket = Ticket() }
    self.issuer = issuer
    self.owner = owner
    expiry = until
  }

  func current() -> Ticket? {
    lock.lock(); defer { lock.unlock() }
    return issuer != nil && owner != nil && expiry > now() ? ticket : nil
  }
}

@available(iOS 16.0, *)
struct ManageKeeSearchIntent: AppIntent {
  static var title: LocalizedStringResource = "管理 KeeCo 系统搜索入口"
  static var description = IntentDescription("添加或移除 7 个固定入口，包含 4 个功能页和拍照、选照片或视频、选文件。不索引私人内容。")
  static var authenticationPolicy: IntentAuthenticationPolicy { .requiresLocalDeviceAuthentication }
  @Parameter(title: "显示在系统搜索中") var enabled: Bool
  static var parameterSummary: some ParameterSummary { Summary("系统搜索显示 KeeCo 功能入口 \(\.$enabled)") }

  @MainActor func perform() async throws -> some IntentResult & ProvidesDialog {
    let search = KeeSystemSearch.shared
    let revision = search.revision
    let ticket = KeeSearchPublication.shared.current()
    guard !enabled || ticket != nil else {
      return .result(dialog: "请先打开 KeeCo 并启用 iOS 系统搜索插件。")
    }
    let prompt: IntentDialog = enabled
      ? "向系统搜索添加相机、系统分享、日历、设备权限和草稿的拍照、选照片或视频、选文件共 7 个入口吗？不会索引私人内容。"
      : "从系统搜索中移除 KeeCo 的功能和草稿入口吗？"
    if #available(iOS 18.0, *) { try await requestConfirmation(dialog: prompt) }
    else {
      guard try await $enabled.requestConfirmation(for: enabled, dialog: prompt) else { return .result(dialog: "已取消。") }
    }
    do {
      guard !enabled || KeeSearchPublication.shared.current() === ticket else {
        return .result(dialog: "系统搜索插件已变化，请在 KeeCo 中重新确认。")
      }
      try await search.apply(enabled, reviewedAt: revision)
      if enabled { return .result(dialog: "已向系统搜索提交 7 个入口，显示可能需要一些时间。") }
      return .result(dialog: "已向系统搜索提交移除请求。")
    } catch KeeSystemSearch.Failure.unavailable {
      return .result(dialog: "这台设备目前无法使用系统搜索索引。")
    } catch KeeSystemSearch.Failure.busy {
      return .result(dialog: "系统搜索设置已变化，请重新确认。")
    } catch {
      return .result(dialog: "系统搜索暂未接受更改，请重试。")
    }
  }
}

@MainActor final class KeeDeviceSearch: @preconcurrency KeeDeviceExtension {
  nonisolated static let actions = ["systemSearch.status", "systemSearch.set"]
  private let request: KeeDeviceRequest
  init(_ request: KeeDeviceRequest) { self.request = request }

  func start() {
    let search = KeeSystemSearch.shared
    if request.action == "systemSearch.status" {
      request.complete(search.status)
      return
    }
    guard request.input.count == 1, let flag = request.input["enabled"] as? NSNumber,
      CFGetTypeID(flag) == CFBooleanGetTypeID() else { request.finish("failed", "invalid_request"); return }
    let enable = flag.boolValue
    let revision = search.revision
    let draftLabels = "拍照、选照片或视频、选文件"
    let includesDrafts = enable || !search.legacy
    let title = enable ? (search.legacy ? "更新系统搜索入口" : "添加系统搜索入口") : "移除系统搜索入口"
    let review = KeeDeviceReview(includesDrafts ? "7 个 KeeCo 入口" : "4 个 KeeCo 入口",
      symbol: "magnifyingglass", action: enable ? (search.legacy ? "更新入口" : "添加入口") : "移除入口",
      fields: [("功能页", "相机、系统分享、日历、设备权限"), ("新会话草稿", includesDrafts ? draftLabels : nil)],
      hint: enable ? "仅发布固定入口，不索引私人内容。选择附件不会自动发送。系统搜索可能稍后显示。"
        : "系统搜索可能稍后移除入口。不会删除会话和文件，Siri 和小组件仍可使用。", source: "系统搜索")
    request.confirm(title, review) { [weak self] in
      Task { @MainActor [weak self] in
        guard let self, self.request.alive else { return }
        guard UIApplication.shared.applicationState == .active,
          self.request.host?.viewIfLoaded?.window?.windowScene?.activationState == .foregroundActive else {
          self.request.finish("failed", "foreground_required"); return
        }
        do {
          try await search.apply(enable, reviewedAt: revision)
          self.request.complete(["enabled": enable])
        } catch {
          self.request.finish("failed", ((error as? KeeSystemSearch.Failure) ?? .failed).rawValue)
        }
      }
    }
  }

  // Spotlight's accepted changes are device-wide and cannot be rolled back on dismissal.
  func cancel() {}
}
