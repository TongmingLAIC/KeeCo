import FileProvider
import UIKit

/// The standard app remains usable without a signed File Provider extension. Only a build
/// containing the matching extension and an accessible document group advertises these actions.
final class KeeDeviceProvider: KeeDeviceExtension {
  typealias Store = KeePublishedCopies
  static let store: Store? = {
    #if KEECO_NATIVE_TEST_HOST || KEECO_ISOLATED_ACCEPTANCE
    let group = "group.cn.ac.keeco.native-tests"
    #else
    let group = "group.cn.ac.keeco"
    #endif
    guard #available(iOS 16.0, *), let bundleID = Bundle.main.bundleIdentifier,
      let plugins = Bundle.main.builtInPlugInsURL, let bundle = Bundle(url: plugins.appendingPathComponent("KeeCoProvider.appex")),
      bundle.bundleIdentifier == bundleID + ".provider",
      let executable = bundle.executableURL, FileManager.default.isExecutableFile(atPath: executable.path),
      let config = bundle.object(forInfoDictionaryKey: "NSExtension") as? [String: Any],
      config["NSExtensionPointIdentifier"] as? String == "com.apple.fileprovider-nonui",
      config["NSExtensionPrincipalClass"] as? String == "KeeCoProvider.KeeCoProvider",
      config["NSExtensionFileProviderSupportsEnumeration"] as? Bool == true,
      config["NSExtensionFileProviderDocumentGroup"] as? String == group else { return nil }
    return Store.group(group)
  }()
  static var actions: [String] { store == nil ? [] : ["provider.publish", "provider.list", "provider.remove"] }

  @available(iOS 16.0, *)
  static var domain: NSFileProviderDomain {
    NSFileProviderDomain(identifier: NSFileProviderDomainIdentifier(Store.domain), displayName: "KeeCo",
      pathRelativeToDocumentStorage: Store.domain)
  }

  static func session(_ input: [String: Any]) throws {
    guard let store else { throw Store.Failure.unavailable }
    if let owner = KeeDeviceSchedule.scope(input["accountScope"]), let expires = input["expiresAt"] as? Int64,
      Set(input.keys) == ["accountScope", "expiresAt"] {
      try store.session(owner, until: expires)
    } else {
      try store.session(nil, until: 0)
      guard input.isEmpty else { throw Store.Failure.expired }
    }
    if #available(iOS 16.0, *) {
      // The former replicated domain owns only transient system caches. Existing
      // approved copies keep their original references, deadlines and owner.
      NSFileProviderManager.getDomainsWithCompletionHandler { domains, _ in
        for old in domains where old.identifier.rawValue == "keeco-read-only" {
          NSFileProviderManager.remove(old) { _ in }
        }
        if let copies = try? store.items(), !copies.isEmpty {
          NSFileProviderManager.add(domain) { _ in notify() }
          for item in copies { scheduleExpiry(item.deadline, store: store) }
        } else { notify() }
      }
    }
  }

  private static func scheduleExpiry(_ deadline: Int64, store: Store) {
    let delay = max(0, Double(deadline) / 1000 - Date().timeIntervalSince1970)
    DispatchQueue.global().asyncAfter(deadline: .now() + delay) {
      _ = try? store.items()
      notify()
    }
  }

  static func notify() {
    if #available(iOS 16.0, *) {
      NSFileProviderManager(for: domain)?.signalEnumerator(for: .workingSet) { _ in }
      NSFileProviderManager(for: domain)?.signalEnumerator(for: .rootContainer) { _ in }
    }
  }

  private let request: KeeDeviceRequest
  private var operation: Task<Void, Never>?
  init(_ request: KeeDeviceRequest) { self.request = request }
  func cancel() { operation?.cancel() }

  func start() {
    guard #available(iOS 16.0, *), let store = Self.store, let scope = request.accountScope,
      request.alive else { fail(Store.Failure.unavailable); return }
    do {
      switch request.action {
      case "provider.list" where request.input.isEmpty:
        request.confirm("查看已发布的副本", .init("只列出当前账号仍有效的副本名称、编号和大小。", symbol: "folder",
          action: "允许本次查询")) { [weak self] in
          do { try self?.request.complete(["files": store.items(owner: scope).map(\.payload), "truncated": false]) }
          catch { self?.fail(error) }
        }
      case "provider.publish":
        guard let ref = request.publicationRef, Store.validRef(ref), let uuid = UUID(uuidString: ref),
          let attachment = request.input["attachmentId"] as? String, UUID(uuidString: attachment) != nil,
          Set(request.input.keys) == ["attachmentId", "name", "mediaType"] else { throw Store.Failure.unavailable }
        let name = KeeDeviceData.attachmentName(request.input["name"] as? String, id: attachment, mediaType: request.input["mediaType"] as? String)
        guard Store.validName(name) else { throw Store.Failure.unavailable }
        _ = try store.items(owner: scope)
        let size = ByteCountFormatter.string(fromByteCount: Int64(request.bytes.count), countStyle: .file)
        request.confirm("向“文件”发布只读副本", .init(name, symbol: "doc", action: "发布副本",
          fields: [("文件大小", size), ("有效期", "最长 10 分钟")],
          hint: "其他应用可通过“文件”取用副本。系统可能索引文件名并多次读取，撤销后已缓存或另存的内容无法收回。")) { [weak self] in
          guard let self else { return }
          self.operation = Task { @MainActor [weak self] in
            guard let self, self.request.alive else { return }
            do {
              try await NSFileProviderManager.add(Self.domain)
              guard self.request.alive, !Task.isCancelled, UIApplication.shared.applicationState == .active,
                let manager = NSFileProviderManager(for: Self.domain) else { throw Store.Failure.unavailable }
              let item = try store.publish(self.request.bytes, name: name, ref: ref, owner: scope)
              do {
                try await manager.signalEnumerator(for: .workingSet)
                try await manager.signalEnumerator(for: .rootContainer)
                _ = try await manager.getUserVisibleURL(for: NSFileProviderItemIdentifier(ref))
              }
              catch {
                try? store.remove(item, owner: scope)
                Self.notify()
                throw error
              }
              guard self.request.alive, !Task.isCancelled, try store.items(owner: scope).contains(item) else {
                try? store.remove(item, owner: scope)
                Self.notify()
                throw Store.Failure.expired
              }
              Self.scheduleExpiry(item.deadline, store: store)
              self.request.created(uuid)
            } catch { self.fail(error) }
          }
        }
      case "provider.remove":
        guard let ref = KeeDeviceSchedule.reference(request.input)?.uuidString.lowercased(),
          let item = try store.items(owner: scope).first(where: { $0.ref == ref }) else { throw Store.Failure.unavailable }
        request.confirm("撤回只读副本", .init(item.name, symbol: "doc.badge.minus", action: "确认撤回",
          fields: [("副本编号", item.ref)], hint: "原附件不受影响。已缓存或另存的内容无法收回。")) { [weak self] in
          do {
            try store.remove(item, owner: scope)
            Self.notify()
            self?.request.finish("completed")
          } catch { self?.fail(error) }
        }
      default: throw Store.Failure.unavailable
      }
    } catch { fail(error) }
  }

  private func fail(_ error: Error) {
    request.finish("failed", (error as? Store.Failure)?.rawValue ?? Store.Failure.unavailable.rawValue)
  }
}
