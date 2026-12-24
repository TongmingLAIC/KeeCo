import CryptoKit
import FileProvider
import UniformTypeIdentifiers
#if !KEECO_PROVIDER_EXTENSION
@testable import App
#endif

@available(iOS 16.0, *)
private final class PublishedItem: NSObject, NSFileProviderItem {
  let copy: KeePublishedCopies.Item?
  init(_ copy: KeePublishedCopies.Item?) { self.copy = copy }

  var itemIdentifier: NSFileProviderItemIdentifier { copy.map { .init($0.ref) } ?? .rootContainer }
  var parentItemIdentifier: NSFileProviderItemIdentifier { .rootContainer }
  var filename: String { copy?.name ?? "KeeCo" }
  var documentSize: NSNumber? { copy.map { NSNumber(value: $0.sizeBytes) } }
  var creationDate: Date? { copy.map { Date(timeIntervalSince1970: Double($0.created) / 1000) } }
  var contentModificationDate: Date? { creationDate }
  var fileSystemFlags: NSFileProviderFileSystemFlags {
    copy == nil ? [.userReadable, .userExecutable] : [.userReadable]
  }
  var capabilities: NSFileProviderItemCapabilities { copy == nil ? .allowsContentEnumerating : .allowsReading }
  var contentType: UTType {
    guard let copy else { return .folder }
    return UTType(filenameExtension: (copy.name as NSString).pathExtension) ?? .data
  }
  var itemVersion: NSFileProviderItemVersion {
    let token = Data(itemIdentifier.rawValue.utf8)
    return NSFileProviderItemVersion(contentVersion: token, metadataVersion: token)
  }
}

@available(iOS 16.0, *)
private final class PublishedEnumerator: NSObject, NSFileProviderEnumerator {
  private let store: KeePublishedCopies
  init(_ store: KeePublishedCopies) { self.store = store }
  func invalidate() {}

  func enumerateItems(for observer: NSFileProviderEnumerationObserver, startingAt page: NSFileProviderPage) {
    do {
      observer.didEnumerate(try store.items().map { PublishedItem($0) })
      observer.finishEnumerating(upTo: nil)
    } catch { observer.finishEnumeratingWithError(NSFileProviderError(.notAuthenticated)) }
  }

  // References are immutable. A changed set invalidates the old snapshot, including any
  // cached metadata from a previous account. Re-enumeration is bounded by 100 entries.
  private func anchor() throws -> NSFileProviderSyncAnchor {
    let refs = try store.items().map(\.ref).sorted().joined(separator: "\n")
    return NSFileProviderSyncAnchor(Data(SHA256.hash(data: Data(refs.utf8))))
  }

  func currentSyncAnchor(completionHandler: @escaping (NSFileProviderSyncAnchor?) -> Void) {
    completionHandler(try? anchor())
  }

  func enumerateChanges(for observer: NSFileProviderChangeObserver, from previous: NSFileProviderSyncAnchor) {
    guard let current = try? anchor(), current == previous else {
      observer.finishEnumeratingWithError(NSFileProviderError(.syncAnchorExpired)); return
    }
    observer.finishEnumeratingChanges(upTo: current, moreComing: false)
  }
}

@available(iOS 16.0, *)
final class KeeCoProvider: NSFileProviderExtension {
  private static let copies: KeePublishedCopies? = {
    #if KEECO_PROVIDER_EXTENSION
    guard let config = Bundle.main.object(forInfoDictionaryKey: "NSExtension") as? [String: Any],
      let group = config["NSExtensionFileProviderDocumentGroup"] as? String else { return nil }
    return KeePublishedCopies.group(group)
    #else
    return KeeDeviceProvider.store
    #endif
  }()

  private var store: KeePublishedCopies? {
    #if KEECO_PROVIDER_EXTENSION
    guard domain?.identifier.rawValue == KeePublishedCopies.domain else { return nil }
    #endif
    return Self.copies
  }

  override func item(for id: NSFileProviderItemIdentifier) throws -> NSFileProviderItem {
    guard let store else { throw NSFileProviderError(.notAuthenticated) }
    if id == .rootContainer { return PublishedItem(nil) }
    guard let copy = try store.items().first(where: { $0.ref == id.rawValue }) else { throw NSFileProviderError(.noSuchItem) }
    return PublishedItem(copy)
  }

  override func enumerator(for container: NSFileProviderItemIdentifier) throws -> NSFileProviderEnumerator {
    guard let store, container == .rootContainer || container == .workingSet else { throw NSFileProviderError(.noSuchItem) }
    return PublishedEnumerator(store)
  }

  override func urlForItem(withPersistentIdentifier id: NSFileProviderItemIdentifier) -> URL? {
    guard let store else { return nil }
    if id == .rootContainer { return store.documents }
    return try? store.items().first { $0.ref == id.rawValue }.map { store.url(for: $0) }
  }

  override func persistentIdentifierForItem(at url: URL) -> NSFileProviderItemIdentifier? {
    guard url.isFileURL, let store else { return nil }
    if url.standardizedFileURL == store.documents.standardizedFileURL { return .rootContainer }
    let id = NSFileProviderItemIdentifier(url.deletingLastPathComponent().lastPathComponent)
    return urlForItem(withPersistentIdentifier: id)?.standardizedFileURL == url.standardizedFileURL ? id : nil
  }

  // File coordination may continue after a session change. Resolve the full destination
  // from a live ref and never write or remove a caller-supplied URL.
  private func provide(_ url: URL, _ body: (KeePublishedCopies, KeePublishedCopies.Item) throws -> Void,
    completion: (Error?) -> Void) {
    do {
      guard url.isFileURL, let store, let copy = try store.items().first(where: {
        store.url(for: $0).standardizedFileURL == url.standardizedFileURL
      }) else { throw NSFileProviderError(.noSuchItem) }
      try body(store, copy)
      completion(nil)
    } catch { completion(NSFileProviderError(.noSuchItem)) }
  }

  private func placeholder(at url: URL, discard: Bool, completion: (Error?) -> Void) {
    provide(url, { store, copy in
      try store.deliver(copy) { file in
        if discard { try? FileManager.default.removeItem(at: file) }
        try NSFileProviderManager.writePlaceholder(at: NSFileProviderManager.placeholderURL(for: file), withMetadata: PublishedItem(copy))
      }
    }, completion: completion)
  }

  override func providePlaceholder(at url: URL, completionHandler: @escaping (Error?) -> Void) {
    placeholder(at: url, discard: false, completion: completionHandler)
  }

  override func startProvidingItem(at url: URL, completionHandler: @escaping (Error?) -> Void) {
    provide(url, { try $0.provide($1) }, completion: completionHandler)
  }

  override func itemChanged(at url: URL) { stopProvidingItem(at: url) }

  override func stopProvidingItem(at url: URL) {
    placeholder(at: url, discard: true, completion: { _ in })
  }

  typealias Mutation = (NSFileProviderItem?, Error?) -> Void
  override func createDirectory(withName name: String, inParentItemIdentifier parent: NSFileProviderItemIdentifier,
    completionHandler: @escaping Mutation) { completionHandler(nil, CocoaError(.fileWriteNoPermission)) }

  override func importDocument(at url: URL, toParentItemIdentifier parent: NSFileProviderItemIdentifier,
    completionHandler: @escaping Mutation) { completionHandler(nil, CocoaError(.fileWriteNoPermission)) }

  override func renameItem(withIdentifier id: NSFileProviderItemIdentifier, toName name: String,
    completionHandler: @escaping Mutation) { completionHandler(nil, CocoaError(.fileWriteNoPermission)) }

  override func reparentItem(withIdentifier id: NSFileProviderItemIdentifier, toParentItemWithIdentifier parent: NSFileProviderItemIdentifier,
    newName: String?, completionHandler: @escaping Mutation) { completionHandler(nil, CocoaError(.fileWriteNoPermission)) }

  override func trashItem(withIdentifier id: NSFileProviderItemIdentifier,
    completionHandler: @escaping Mutation) { completionHandler(nil, CocoaError(.fileWriteNoPermission)) }

  override func untrashItem(withIdentifier id: NSFileProviderItemIdentifier, toParentItemIdentifier parent: NSFileProviderItemIdentifier?,
    completionHandler: @escaping Mutation) { completionHandler(nil, CocoaError(.fileWriteNoPermission)) }

  override func deleteItem(withIdentifier id: NSFileProviderItemIdentifier, completionHandler: @escaping (Error?) -> Void) {
    completionHandler(CocoaError(.fileWriteNoPermission))
  }

  override func setLastUsedDate(_ date: Date?, forItemIdentifier id: NSFileProviderItemIdentifier,
    completionHandler: @escaping Mutation) { completionHandler(nil, CocoaError(.fileWriteNoPermission)) }

  override func setTagData(_ data: Data?, forItemIdentifier id: NSFileProviderItemIdentifier,
    completionHandler: @escaping Mutation) { completionHandler(nil, CocoaError(.fileWriteNoPermission)) }

  override func setFavoriteRank(_ rank: NSNumber?, forItemIdentifier id: NSFileProviderItemIdentifier,
    completionHandler: @escaping Mutation) { completionHandler(nil, CocoaError(.fileWriteNoPermission)) }
}
