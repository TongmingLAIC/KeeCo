import Foundation
import LocalAuthentication
import UIKit
import Photos
import PhotosUI
import MessageUI
import UniformTypeIdentifiers
import ImageIO
import ContactsUI
import EventKit
import EventKitUI

/// Each of these device configurations signs the same four base capabilities.
/// A simulator or isolated acceptance install has its own reduced entitlements.
enum KeeDeviceBuild {
  static let production: String? = {
    #if targetEnvironment(simulator) || targetEnvironment(macCatalyst)
    return nil
    #else
    guard !ProcessInfo.processInfo.isiOSAppOnMac, Bundle.main.bundleIdentifier == "ac.cn.tlaic.keeco",
      let file = Bundle.main.object(forInfoDictionaryKey: "KeeCoSigningCapabilities") as? String,
      ["App", "Health", "Carrier", "Dialer", "WiFi", "NFC", "ScreenTime"].contains(where: { file == $0 + "/App.entitlements" })
    else { return nil }
    return file
    #endif
  }()
}

/// Only bound into JavaScriptCore. No paths or photo-library identifiers reach the renderer.
final class KeeDeviceFacilities: NSObject, PHPickerViewControllerDelegate, MFMessageComposeViewControllerDelegate, UIAdaptivePresentationControllerDelegate, CNContactPickerDelegate, EKEventEditViewDelegate, UIDocumentPickerDelegate {
  fileprivate final class Job {
    let action: String
    let accountScope: String?
    var publicationRef: String?
    var input: [String: Any]
    var bytes = Data()
    var result: [String: Any] = ["status": "pending"]
    var alive = true
    var presented = false
    var approved = false
    var agentRead = false
    var folders: KeeDeviceFolders?
    var foldersRetired = false
    var dialerRetired = false
    var wifiRetired = false
    var carrierPermit: CarrierPermit?
    var eventStore: EKEventStore?
    var saving = false
    var data: KeeDeviceOperation?
    var readGrant: (() -> Bool)?
    var selectionOpened = false
    var operation: KeeDeviceExtension?
    var transfer: Task<Void, Never>?
    var musicHandoff = KeeMusicPlayback.Handoff()
    var fileParts = [KeeIncomingFiles.File]()
    var linkOriginals = false
    var bookmarks = [Data]()
    var originalKey: String?
    var authentication: LAContext?
    var reviewedTarget: String?
    var takesFile: Bool {
      ["photo.save", "file.export", "files.export", "file.share", "print.pdf", "provider.publish"].contains(action)
        || (action == "mail.compose" && input["attachmentId"] != nil)
    }
    var exportDirectory: URL?
    var batchExport: KeeBatchExport?
    var exportDeadline: Int64 = 0
    var selectingExportFolder = false
    func discardStaging() {
      if let exportDirectory { try? FileManager.default.removeItem(at: exportDirectory) }
      exportDirectory = nil
      batchExport = nil
      fileParts.removeAll()
      bookmarks.removeAll()
      bytes = Data()
    }
    weak var controller: UIViewController?
    init(_ action: String, _ input: [String: Any], _ scope: String?) {
      self.action = action
      self.input = input
      self.accountScope = scope
    }
  }
  private let lock = NSRecursiveLock()
  private let originalStore = KeeKeychainStore(service: "co.keeco.mobile.originals")
  private var jobs: [Int: Job] = [:]
  private var sequence = 0
  private var closed = false
  private var active: Job?
  private let limit = KeeIncomingFiles.maxBytes
  private var shareOwner: String?
  private var shareExpires: Int64 = 0
  private var folders: KeeDeviceFolders?
  private var folderExpiry: DispatchSourceTimer?
  private var screenLease: KeeScreenTimeStore.Lease?
  private static var installedDialer: KeeDeviceDialer.Gateway?
  fileprivate var dialer = KeeDeviceFacilities.installedDialer
  private var dialerOwner: String?
  private var dialerExpires: Int64 = 0
  private var dialerBinding: String?
  private static var supportsCarrier = false
  private var carrierPermit: CarrierPermit?
  private static var installedWiFi: KeeDeviceWiFi.Gateway?
  fileprivate var wifiJoin = KeeDeviceFacilities.installedWiFi
  private var wifiOwner: String?
  private var wifiExpires: Int64 = 0
  private var wifiExpiry: DispatchSourceTimer?
  #if KEECO_NATIVE_TEST_HOST && targetEnvironment(simulator)
  func stagedExportDirectory(_ id: Int) -> URL? { locked { jobs[id]?.exportDirectory } }
  convenience init(testWiFi: KeeDeviceWiFi.Gateway) {
    self.init()
    wifiJoin = testWiFi
  }
  convenience init(testDialer: KeeDeviceDialer.Gateway) {
    self.init()
    dialer = testDialer
  }
  #endif
  // UIKit capability probes run on the main thread before the trusted engine starts.
  private static var handoffActions: [String] = []
  private static let capabilityLock = NSLock()
  private static var messagesAvailable = false
  private static var capabilityObservers = [NSObjectProtocol]()
  @MainActor private static func refreshHandoffs() {
    let available = MFMessageComposeViewController.canSendText()
    let actions = KeeDeviceHandoff.availableActions() + KeeDeviceCapture.availableActions()
    capabilityLock.lock()
    messagesAvailable = available
    handoffActions = actions
    capabilityLock.unlock()
  }
  private static var offeredHandoffs: [String] {
    capabilityLock.lock(); defer { capabilityLock.unlock() }
    return handoffActions + (messagesAvailable ? ["sms.compose"] : [])
  }
  @MainActor static func prepareCapabilities() {
    if capabilityObservers.isEmpty {
      capabilityObservers.append(NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { _ in
        KeeDeviceData.invalidateSelection("contacts")
        KeeDeviceData.invalidateSelection("photos")
      })
      for name in [UIApplication.didBecomeActiveNotification, .MFMessageComposeViewControllerTextMessageAvailabilityDidChange] {
        capabilityObservers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { _ in
          Task { @MainActor in refreshHandoffs() }
        })
      }
    }
    refreshHandoffs()
    installedDialer = KeeDeviceDialer.installed()
    supportsCarrier = KeeCarrierAccess.current != nil
    installedWiFi = KeeDeviceWiFi.installed()
    KeeSystemNavigation.shared.refreshDialer(enabled: installedDialer != nil)
  }
  private var actions: [String] {
    ["media.pick", "photo.save", "file.pick", "file.export", "files.export", "file.share", "contact.pick", "calendar.create", "calendar.list", "share.text", "clipboard.write", "phone.dial", "browser.open"]
      + KeeDeviceData.actions + KeeDeviceSystem.actions + KeeDeviceLibrary.actions + KeeDeviceHome.actions
      + (KeeShareInbox.shared != nil ? ["share.receive"] : [])
      + Self.offeredHandoffs + KeeDeviceTools.actions + KeeDeviceSensors.actions + KeeDeviceSchedule.actions + KeeDeviceProvider.actions
      + KeeDeviceScreenTime.actions + KeeDeviceSearch.actions + KeeLimitedAccess.actions + KeeMinimumAccess.actions
      + (dialer == nil ? [] : KeeDeviceDialer.actions)
      + (Self.supportsCarrier ? KeeDeviceCarrier.actions : [])
      + (wifiJoin == nil ? ["wifiNetwork.status"] : KeeDeviceWiFi.actions)
  }
  private static let approvedActions: Set<String> = [
    "maps.search", "maps.route", "maps.open", "readingList.add", "bluetooth.pick", "document.scan", "text.translate",
    "reminder.create", "reminder.location", "notification.schedule", "event.create", "contact.create", "settings.set"]
  private static let pagedReads: Set<String> = [
    "calendar.read", "calendars.read", "contacts.read", "photos.read", "albums.read",
    "reminders.read", "music.read", "home.read", "folder.list"
  ]
  // An invalid optional filter must not turn into an unfiltered read when parsed by the service.
  static func agentRead(_ action: String, payload: [String: Any], envelope: [String: Any]) -> Bool {
    guard Set(envelope.keys) == ["action", "input", "agentRead"], envelope["action"] as? String == action,
      let marker = envelope["agentRead"] as? NSNumber, CFGetTypeID(marker) == CFBooleanGetTypeID(), marker.boolValue else { return false }
    let keys: Set<String>
    switch action {
    case "calendar.read": keys = ["limit", "startAt", "endAt", "startMs", "endMs", "calendars"]
    case "contacts.read": keys = ["limit", "name", "phoneNumber"]
    case "photos.read": keys = ["limit", "startAt", "endAt", "startMs", "endMs", "kind", "countOnly", "includeAlbums"]
    case "albums.read", "calendars.read": keys = ["limit"]
    case "reminders.read": keys = ["limit", "completed"]
    default: return false
    }
    guard Set(payload.keys).isSubset(of: keys) else { return false }
    for (key, value) in payload {
      switch key {
      case "completed", "countOnly", "includeAlbums":
        guard let flag = value as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else { return false }
      case "limit", "startMs", "endMs":
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return false }
      case "startAt", "endAt":
        guard value is String, payload[key == "startAt" ? "startMs" : "endMs"] != nil else { return false }
      case "calendars": guard value is [String] else { return false }
      default: guard value is String else { return false }
      }
    }
    return true
  }

  /// Only the trusted host can attest to a card approval or the next cursor of the same run and query.
  static func hasApproval(for action: String, payload: [String: Any], envelope: [String: Any]) -> Bool {
    if payload["chooseOnDevice"] != nil || envelope["agentRead"] != nil || payload["agentRead"] != nil { return false }
    func flag(_ key: String) -> Bool {
      guard let value = envelope[key] as? NSNumber, CFGetTypeID(value) == CFBooleanGetTypeID() else { return false }
      return value.boolValue
    }
    let approved = flag("approved")
    if flag("continuation") {
      guard !approved, pagedReads.contains(action), payload["countOnly"] as? Bool != true, let cursor = payload["cursor"] as? String,
        cursor.count <= 9, let offset = Int(cursor), offset > 0, String(offset) == cursor else { return false }
      return true
    }
    guard approved, payload["cursor"] == nil else { return false }
    if action == "location.read" || action == "weather.read" {
      guard envelope["continuation"] == nil, Set(payload.keys).isSubset(of: ["approximate", "days"]) else { return false }
      if let approximate = payload["approximate"] {
        guard let value = approximate as? NSNumber, CFGetTypeID(value) == CFBooleanGetTypeID() else { return false }
      }
      if let days = payload["days"] {
        guard action == "weather.read", let value = days as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID(),
          let count = days as? Int, (1...10).contains(count) else { return false }
      }
      return true
    }
    if action == "music.status" { return payload.isEmpty && KeeDeviceAccess.state("music", location: nil) == "granted" }
    if action == "focus.read" || action == "notifications.read" { return payload.isEmpty }
    if KeeDeviceCapture.actions.contains(action) { return KeeDeviceCapture.Command(action, payload) != nil }
    if approvedActions.contains(action) { return true }
    // A card cannot show which folder or album a native reference names.
    return pagedReads.contains(action) && action != "folder.list" && !(action == "photos.read" && payload["album"] != nil)
  }
  fileprivate func locked<T>(_ body: () throws -> T) rethrows -> T { lock.lock(); defer { lock.unlock() }; return try body() }
  private enum Failure: Error { case invalid }
  private func require(_ value: Bool) throws { if !value { throw Failure.invalid } }

  private func bindShare(_ input: [String: Any]) throws {
    guard let inbox = KeeShareInbox.shared else { throw Failure.invalid }
    let now = Int64(Date().timeIntervalSince1970 * 1000)
    let owner = KeeDeviceSchedule.scope(input["accountScope"])
    let until = input["expiresAt"] as? Int64 ?? 0
    let valid = owner != nil && until > now && Set(input.keys) == ["accountScope", "expiresAt"]
    if !valid || shareOwner != owner || shareExpires <= now {
      for (id, job) in jobs where job.action == "share.receive" {
        jobs.removeValue(forKey: id)
        release(job)
      }
      shareOwner = nil
      shareExpires = 0
    }
    let stopped = input.count == 1 && input["stopped"] as? Bool == true
    try inbox.session(valid ? owner : nil, until: valid ? until : 0, stopped: stopped)
    try require(valid || input.isEmpty || stopped)
    shareOwner = owner
    shareExpires = until
  }

  private func canReceive(_ job: Job) -> Bool {
    job.accountScope != nil && job.accountScope == shareOwner && shareExpires > Int64(Date().timeIntervalSince1970 * 1000)
  }

  private func bindFolders(_ input: [String: Any]) throws {
    let owner = KeeDeviceSchedule.scope(input["accountScope"])
    let until = input["expiresAt"] as? Int64 ?? 0
    let valid = owner != nil && until > Int64(Date().timeIntervalSince1970 * 1000) && Set(input.keys) == ["accountScope", "expiresAt"]
    if !valid || folders?.owner != owner || folders?.renew(until) != true {
      folders?.invalidate()
      folders = nil
      folderExpiry?.cancel()
      folderExpiry = nil
      for job in jobs.values where job.folders != nil { retireFolders(job, "folder_session_expired") }
      guard valid, let owner else { try require(input.isEmpty); return }
      let lease = KeeDeviceFolders(owner: owner, until: until)
      folders = lease
      let timer = DispatchSource.makeTimerSource(queue: .main)
      timer.setEventHandler { [weak self, weak lease] in
        guard let self, let lease else { return }
        self.locked { if self.folders === lease && !lease.valid { try? self.bindFolders([:]) } }
      }
      timer.activate()
      folderExpiry = timer
    }
    folderExpiry?.schedule(wallDeadline: DispatchWallTime(timespec: timespec(tv_sec: Int(until / 1000), tv_nsec: Int(until % 1000) * 1_000_000)))
  }

  private func retireFolders(_ job: Job, _ reason: String) {
    guard !job.foldersRetired else { return }
    job.foldersRetired = true
    job.bytes = Data()
    job.result = ["status": "failed", "code": reason]
    DispatchQueue.main.async {
      if self.active === job {
        job.controller?.dismiss(animated: true)
        self.active = nil
      }
    }
  }

  private func bindWiFi(_ input: [String: Any]) throws {
    let owner = KeeDeviceSchedule.scope(input["accountScope"])
    let until = input["expiresAt"] as? Int64 ?? 0
    let now = Int64(Date().timeIntervalSince1970 * 1000)
    let valid = owner != nil && until > now && Set(input.keys) == ["accountScope", "expiresAt"]
    if !valid || wifiOwner != owner || wifiExpires <= now {
      for job in jobs.values where KeeDeviceWiFi.actions.contains(job.action) { retireWiFi(job) }
    }
    wifiOwner = valid ? owner : nil
    wifiExpires = valid ? until : 0
    wifiExpiry?.cancel()
    wifiExpiry = nil
    guard valid else { try require(input.isEmpty); return }
    let timer = DispatchSource.makeTimerSource(queue: .main)
    timer.setEventHandler { [weak self] in
      guard let self else { return }
      self.locked {
        if self.wifiExpires <= Int64(Date().timeIntervalSince1970 * 1000) { try? self.bindWiFi([:]) }
      }
    }
    timer.schedule(wallDeadline: DispatchWallTime(timespec: timespec(tv_sec: Int(until / 1000), tv_nsec: Int(until % 1000) * 1_000_000)))
    wifiExpiry = timer
    timer.activate()
  }

  private func retireWiFi(_ job: Job) {
    guard !job.wifiRetired else { return }
    job.wifiRetired = true
    job.result = ["status": "failed", "code": "wifi_session_expired"]
    DispatchQueue.main.async {
      guard self.active === job else { return }
      job.operation?.cancel()
      job.operation = nil
      job.controller?.dismiss(animated: false)
      self.active = nil
    }
  }

  // Recheck completed results too. Their file bytes or list may outlive a grant.
  fileprivate func current(_ job: Job) -> Bool {
    guard job.alive, !job.foldersRetired, !job.wifiRetired else { return false }
    if KeeDeviceWiFi.actions.contains(job.action),
      wifiOwner != job.accountScope || wifiExpires <= Int64(Date().timeIntervalSince1970 * 1000) {
      retireWiFi(job)
      return false
    }
    guard let lease = job.folders else { return true }
    guard lease === folders, lease.valid else { retireFolders(job, "folder_session_expired"); return false }
    var refs = [String]()
    if job.action != "folder.revoke", let ref = job.input["ref"] as? String { refs.append(ref) }
    if let grant = job.result["data"] as? [String: Any], let ref = grant["ref"] as? String { refs.append(ref) }
    if job.action == "folders.read", let records = job.result["records"] as? [[String: Any]] {
      refs = records.compactMap { $0["ref"] as? String }
    }
    if !refs.isEmpty && !lease.containsAll(refs) { retireFolders(job, "folder_unavailable"); return false }
    return true
  }

  private func bindCarrier(_ input: [String: Any]) throws {
    guard let owner = KeeDeviceSchedule.scope(input["accountScope"]), let until = input["expiresAt"] as? Int64,
      until > Int64(Date().timeIntervalSince1970 * 1000), Set(input.keys) == ["accountScope", "expiresAt"] else {
      carrierPermit?.revoke()
      carrierPermit = nil
      try require(input.isEmpty)
      return
    }
    if let current = carrierPermit, current.owner == owner, current.valid { current.renew(until) }
    else {
      carrierPermit?.revoke()
      carrierPermit = CarrierPermit(owner, until: until)
    }
  }

  private func bindDialer(_ input: [String: Any]) throws {
    let now = Int64(Date().timeIntervalSince1970 * 1000)
    let owner = KeeDeviceSchedule.scope(input["accountScope"])
    let until = input["expiresAt"] as? Int64 ?? 0
    let valid = owner != nil && until > now && Set(input.keys) == ["accountScope", "expiresAt"]
    if !valid || owner != dialerOwner || dialerExpires <= now {
      for job in jobs.values where KeeDeviceDialer.actions.contains(job.action) { retireDialerJob(job) }
    }
    dialerOwner = valid ? owner : nil
    dialerExpires = valid ? until : 0
    // A shortcut may outlive this process. Bind it to the restored personal session
    // without putting the owner, expiry, or call arguments into the launcher.
    let binding = valid ? KeeDeviceSchedule.scope("dialer.\(owner ?? "").\(until)") : nil
    dialerBinding = binding
    if Self.installedDialer != nil {
      DispatchQueue.main.async { [weak self] in
        guard let self, self.locked({ self.dialerBinding == binding }) else { return }
        KeeSystemNavigation.shared.bindDialer(key: binding, until: until) { [weak self] in
          guard let self else { return false }
          return self.locked {
            !self.closed && self.dialerBinding == binding && self.dialerExpires > Int64(Date().timeIntervalSince1970 * 1000)
          }
        }
      }
    }
    try require(valid || input.isEmpty)
  }

  private func retireDialerJob(_ job: Job) {
    job.dialerRetired = true
    job.input.removeAll()
    job.result = ["status": "failed", "code": KeeDeviceDialer.Failure.expired.rawValue]
    DispatchQueue.main.async {
      guard self.active === job else { return }
      job.operation?.cancel()
      job.operation = nil
      job.controller?.dismiss(animated: true)
      self.active = nil
    }
  }

  fileprivate func permitsDialer(_ job: Job) -> Bool {
    !job.dialerRetired && dialer != nil && job.accountScope != nil && job.accountScope == dialerOwner
      && dialerExpires > Int64(Date().timeIntervalSince1970 * 1000)
  }

  func call(_ operation: String, _ raw: String) -> String {
    do {
      let value: Any = try locked {
        try require(raw.utf8.count <= (operation == "inspect-image" ? 6 * 1024 * 1024 : 100000))
        guard let data = raw.data(using: .utf8), let input = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw Failure.invalid }
        if operation == "inspect-image" {
          try require(!closed)
          guard let text = input["data"] as? String, let bytes = Data(base64Encoded: text), bytes.count <= 4 * 1024 * 1024,
            let source = CGImageSourceCreateWithData(bytes as CFData, nil),
            let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [String: Any],
            let width = properties[kCGImagePropertyPixelWidth as String] as? Int,
            let height = properties[kCGImagePropertyPixelHeight as String] as? Int else { throw Failure.invalid }
          try require(width > 0 && height > 0 && width <= 16384 && height <= 16384 && width * height <= 16_000_000)
          let type = CGImageSourceGetType(source) as String? ?? ""
          try require(type == "public.png" || type == "public.jpeg")
          guard let image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary) else { throw Failure.invalid }
          return ["format": type == "public.png" ? "png" : "jpeg", "width": image.width, "height": image.height]
        }
        if operation == "systemSearch.session" {
          try require(!closed)
          let owner = KeeDeviceSchedule.scope(input["accountScope"])
          let until = input["expiresAt"] as? Int64 ?? 0
          let valid = owner != nil && until > Int64(Date().timeIntervalSince1970 * 1000)
            && Set(input.keys) == ["accountScope", "expiresAt"]
          KeeSearchPublication.shared.update(self, owner: valid ? owner : nil, until: valid ? until : 0)
          if !valid {
            for (id, job) in jobs where job.action == "systemSearch.set" {
              jobs.removeValue(forKey: id)
              release(job)
            }
            try require(input.isEmpty || (input.count == 1 && input["stopped"] as? Bool == true))
          }
          return NSNull()
        }
        if operation == "share.session" {
          try require(!closed)
          try bindShare(input)
          return NSNull()
        }
        if operation == "provider.session" {
          try require(!closed)
          try KeeDeviceProvider.session(input)
          return NSNull()
        }
        if operation == "screenTime.session" {
          try require(!closed)
          let old = screenLease
          screenLease = nil
          defer {
            if old != screenLease {
              for (id, job) in jobs where KeeDeviceScreenTime.actions.contains(job.action) {
                jobs.removeValue(forKey: id)
                release(job)
              }
            }
          }
          screenLease = try KeeDeviceScreenTime.session(input)
          return NSNull()
        }
        if operation == "folders.session" {
          try require(!closed)
          try bindFolders(input)
          return NSNull()
        }
        if operation == "carrier.session" {
          try require(!closed && Self.supportsCarrier)
          try bindCarrier(input)
          return NSNull()
        }
        if operation == "dialer.session" {
          try require(!closed && dialer != nil)
          try bindDialer(input)
          return NSNull()
        }
        if operation == "wifiNetwork.session" {
          try require(!closed)
          try bindWiFi(input)
          return NSNull()
        }
        if operation == "describe" {
          var described: [String: Any] = ["actions": actions, "photoBreakdown": true, "multiShare": true,
            "multiMail": true, "multiPrint": true, "foldersSession": true, "directFiles": true,
            "linkOriginals": true]
          if dialer != nil { described["dialerSession"] = true }
          if Self.supportsCarrier { described["carrierSession"] = true }
          described["wifiNetworkSession"] = true
          described["systemSearchSession"] = true
          described["handoffStops"] = true
          if let inbox = KeeShareInbox.shared {
            described["shareSession"] = true
            if let shareOwner, inbox.pending(owner: shareOwner) { described["shared"] = true }
          }
          return described
        }
        if operation == "close" {
          closed = true
          KeeSearchPublication.shared.update(self, owner: nil, until: 0)
          for job in jobs.values { release(job) }
          jobs.removeAll()
          try bindFolders([:])
          try bindCarrier([:])
          try bindWiFi([:])
          if shareOwner != nil { try bindShare([:]) }
          if dialerOwner != nil { try bindDialer([:]) }
          return NSNull()
        }
        if operation == "original.release" || operation == "original.open" || operation == "original.retain" {
          try require(!closed)
          guard let key = input["locator"] as? String,
            key.range(of: #"\A[0-9a-f]{64}\z"#, options: .regularExpression) != nil else { throw Failure.invalid }
          if operation == "original.release" {
            try originalStore.delete(key)
            for job in jobs.values where job.originalKey == key {
              job.transfer?.cancel()
              job.bytes = Data()
              job.result = ["status": "failed", "code": "permission_denied"]
            }
            return NSNull()
          }
          guard let owner = KeeDeviceSchedule.scope(input["accountScope"]) else { throw Failure.invalid }
          if operation == "original.retain" {
            guard let id = input["id"] as? Int, let job = jobs[id], current(job), job.linkOriginals,
              job.action == "file.pick", job.accountScope == owner, job.result["status"] as? String == "completed",
              let index = input["index"] as? Int, job.bookmarks.indices.contains(index) else { throw Failure.invalid }
            let bookmark = job.bookmarks[index]
            let sealed = owner + ":" + bookmark.base64EncodedString()
            guard sealed.utf8.count <= 8192 else { return false }
            guard case .value(let stored) = try originalStore.addIfAbsent(sealed, for: key), stored == sealed
            else { throw Failure.invalid }
            return true
          }
          guard jobs.count < 4, case .value(let stored) = try originalStore.get(key),
            stored.hasPrefix(owner + ":"), let bookmark = Data(base64Encoded: String(stored.dropFirst(owner.count + 1)))
          else { throw Failure.invalid }
          let job = Job("file.pick", [:], owner)
          job.originalKey = key
          let id = register(job)
          receiveDocuments(job, bookmark: bookmark)
          return id
        }
        if operation == "start" {
          try require(!closed && jobs.count < 4)
          guard let action = input["action"] as? String, let payload = input["input"] as? [String: Any] else { throw Failure.invalid }
          let agentRead = input["agentRead"] != nil
          try require(payload["agentRead"] == nil && (!agentRead || Self.agentRead(action, payload: payload, envelope: input)))
          if let preview = payload["preview"] {
            guard ["photo.fetch", "folder.fetch", "folder.list"].contains(action), !agentRead, input["approved"] == nil,
              let flag = preview as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID(), flag.boolValue
            else { throw Failure.invalid }
          }
          if payload["file"] != nil {
            try require(action == "folder.fetch" && !agentRead && input["approved"] == nil &&
              input["continuation"] == nil && payload["preview"] == nil)
          }
          // A previous capability snapshot may outlive a change to Messages availability.
          try require(action == "sms.compose" || actions.contains(action))
          // Account ownership only comes from the trusted envelope, never from a tool argument.
          let scope = KeeDeviceSchedule.scope(input["accountScope"])
          let permissionAction = action == "access.select" || action == "access.minimum"
          if KeeDeviceWiFi.actions.contains(action) || KeeDeviceSearch.actions.contains(action) || permissionAction {
            guard let personal = input["personal"] as? NSNumber, CFGetTypeID(personal) == CFBooleanGetTypeID(),
              personal.boolValue, scope != nil, (action == "systemSearch.set" || permissionAction || payload.isEmpty),
              Set(input.keys) == ["accountScope", "personal", "action", "input"]
            else { throw Failure.invalid }
          }
          if permissionAction {
            guard payload.count == 1, let permission = payload["permission"] as? String,
              (action == "access.select" ? KeeLimitedAccess.supports(permission) : KeeAddAccess.supports(permission)),
              !jobs.values.contains(where: { ["access.select", "access.minimum", "access.request"].contains($0.action) && $0.result["status"] as? String == "pending" })
            else { throw Failure.invalid }
          }
          if KeeDeviceFolders.actions.contains(action) { try require(scope != nil && payload["accountScope"] == nil) }
          if action == "share.receive" { try require(scope != nil && payload.isEmpty) }
          var exportDeadline: Int64 = 0
          if action == "files.export" {
            guard let number = input["expiresAt"] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              let deadline = input["expiresAt"] as? Int64, (1...9_007_199_254_740_991).contains(deadline)
            else { throw Failure.invalid }
            exportDeadline = deadline
          }
          if action == "files.export" || payload["additionalAttachmentIds"] != nil {
            let keys: Set<String> = action == "mail.compose" ? ["attachmentId", "additionalAttachmentIds", "to", "subject", "body"]
              : ["attachmentId", "additionalAttachmentIds"]
            guard ["file.share", "files.export", "mail.compose", "print.pdf"].contains(action),
              Set(payload.keys) == keys,
              let primary = payload["attachmentId"] as? String,
              let additional = payload["additionalAttachmentIds"] as? [String],
              (1..<KeeIncomingFiles.maxFiles).contains(additional.count),
              ([primary] + additional).allSatisfy({ $0.utf8.count == 36 }),
              Set(([primary] + additional).compactMap(UUID.init(uuidString:))).count == additional.count + 1 else {
              throw Failure.invalid
            }
          }
          if KeeDeviceSchedule.scoped.contains(action) || KeeDeviceProvider.actions.contains(action)
            || KeeDeviceScreenTime.actions.contains(action) || KeeDeviceDialer.actions.contains(action)
            || KeeDeviceCarrier.actions.contains(action) { try require(scope != nil) }
          let publication = input["publicationRef"] as? String
          if action == "provider.publish" { try require(KeePublishedCopies.validRef(publication ?? "")) }
          let job = Job(action, payload, scope)
          if input["linkOriginals"] != nil {
            guard action == "file.pick", payload.isEmpty, scope != nil, input.count == 4,
              let flag = input["linkOriginals"] as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID(),
              flag.boolValue else { throw Failure.invalid }
            job.linkOriginals = true
          }
          _ = register(job)
          if action == "files.export" {
            job.exportDeadline = exportDeadline
            let remaining = exportDeadline - KeeBatchExport.now
            if remaining <= 0 {
              job.result = ["status": "failed", "code": "file_export_failed"]
            } else if remaining <= 300_000 {
              DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(Int(remaining))) { [weak self, weak job] in
                guard let self, let job else { return }
                self.locked {
                  guard self.current(job), job.result["status"] as? String == "pending" else { return }
                  if let transfer = job.transfer { transfer.cancel() }
                  else {
                    self.finish(job, "failed", "file_export_failed")
                    job.controller?.dismiss(animated: true)
                  }
                }
              }
            }
          }
          if KeeDeviceWiFi.actions.contains(action) { _ = current(job) }
          if KeeDeviceFolders.actions.contains(action) {
            if let folders, folders.owner == scope, folders.valid { job.folders = folders }
            else { retireFolders(job, "folder_session_expired") }
          }
          if KeeDeviceDialer.actions.contains(action), !permitsDialer(job) { retireDialerJob(job) }
          if KeeDeviceCarrier.actions.contains(action) {
            if let current = carrierPermit, current.owner == scope, current.valid { job.carrierPermit = current }
            else { job.result = ["status": "failed", "code": KeeDeviceCarrier.Failure.expired.rawValue] }
          }
          if KeeDeviceScreenTime.actions.contains(action), !KeeDeviceScreenTime.valid(screenLease, owner: scope) {
            job.result = ["status": "failed", "code": KeeScreenTimeStore.Failure.expired.rawValue]
          }
          job.publicationRef = publication
          job.agentRead = agentRead
          job.approved = Self.hasApproval(for: action, payload: payload, envelope: input)
          if !job.takesFile && job.result["status"] as? String == "pending" { DispatchQueue.main.async { self.present(job) } }
          return sequence
        }
        guard let id = input["id"] as? Int else { throw Failure.invalid }
        if operation == "release" {
          guard let job = jobs.removeValue(forKey: id) else { return NSNull() }
          let exportOutcome = job.action == "files.export"
            ? KeeBatchExport.releaseResult(job.result, started: job.transfer != nil) : nil
          release(job)
          if (job.data as? KeeDeviceLibrary)?.replacesFile == true,
            job.result["code"] as? String == "write_unverified" || (job.saving && job.result["status"] as? String == "pending") {
            return "write_unverified"
          }
          if job.action == "access.select", job.result["status"] as? String == "pending" {
            return job.selectionOpened ? "opened" : "cancelled"
          }
          if let exportOutcome { return exportOutcome }
          if let outcome = Self.writeRelease(job.action, job.result, saving: job.saving) { return outcome }
          if job.action == "music.control", let status = job.result["status"] as? String {
            return job.musicHandoff.release(status)
          }
          return job.result["status"] ?? NSNull()
        }
        guard let job = jobs[id], job.alive, !closed else { throw Failure.invalid }
        if !current(job) {
          try require(operation == "poll")
          return job.result
        }
        if job.action == "share.receive" && !canReceive(job) {
          job.bytes = Data()
          job.result = ["status": "failed", "code": "share_unavailable"]
        }
        if job.result["status"] as? String == "completed", job.readGrant?() == false {
          job.bytes = Data()
          job.result = ["status": "failed", "code": "permission_denied"]
        }
        if job.action == "files.export", operation == "append" || operation == "present" {
          try require(job.result["status"] as? String == "pending" && job.exportDeadline > KeeBatchExport.now)
        }
        switch operation {
        case "poll":
          if let permit = job.carrierPermit, !permit.valid {
            return ["status": "failed", "code": KeeDeviceCarrier.Failure.expired.rawValue]
          }
          if KeeDeviceDialer.actions.contains(job.action), !job.dialerRetired, !permitsDialer(job) { retireDialerJob(job) }
          if KeeDeviceScreenTime.actions.contains(job.action), !KeeDeviceScreenTime.valid(screenLease, owner: job.accountScope) {
            return ["status": "failed", "code": KeeScreenTimeStore.Failure.expired.rawValue]
          }
          return job.result
        case "read":
          guard let offset = input["offset"] as? Int else { throw Failure.invalid }
          try require(["media.pick", "file.pick", "photo.fetch", "folder.fetch", "share.receive", "document.scan", "camera.capture", "audio.record", "screen.record"].contains(job.action) && job.result["status"] as? String == "completed" && offset >= 0 && offset < job.bytes.count)
          return job.bytes.subdata(in: offset..<min(offset + 65536, job.bytes.count)).base64EncodedString()
        case "append":
          guard let offset = input["offset"] as? Int, let text = input["data"] as? String, let data = Data(base64Encoded: text) else { throw Failure.invalid }
          try require(job.takesFile && !job.presented && offset == job.bytes.count && data.count <= 65536 && offset + data.count <= limit)
          job.bytes.append(data); return NSNull()
        case "present":
          try require(job.takesFile && !job.presented && !job.bytes.isEmpty)
          if let additional = job.input["additionalAttachmentIds"] as? [String] {
            guard ["file.share", "files.export", "mail.compose", "print.pdf"].contains(job.action), Set(input.keys) == ["id", "files"],
              let files = input["files"] as? [[String: Any]], files.count == additional.count + 1 else { throw Failure.invalid }
            var remaining = job.bytes.count
            let parts = try files.map { file in
              guard Set(file.keys) == ["sizeBytes", "name", "mediaType"],
                let number = file["sizeBytes"] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
                let size = file["sizeBytes"] as? Int, size > 0, size <= remaining,
                let name = file["name"] as? String, let type = file["mediaType"] as? String else { throw Failure.invalid }
              let part = KeeIncomingFiles.File(size, mediaType: type, name: name)
              try require(name == part.name && type == part.mediaType)
              remaining -= size
              return part
            }
            try require(remaining == 0)
            job.fileParts = parts
          } else {
            guard input["files"] == nil, let type = input["mediaType"] as? String else { throw Failure.invalid }
            try require(type.count <= 128)
            try require(job.action != "photo.save" || ["image/png", "image/jpeg", "image/gif", "image/webp", "image/heic", "image/heif"].contains(type))
            job.input["mediaType"] = type; job.input["name"] = input["name"] as? String ?? "file"
          }
          job.presented = true
          DispatchQueue.main.async { self.present(job) }; return NSNull()
        default: throw Failure.invalid
        }
      }
      let data = try JSONSerialization.data(withJSONObject: ["value": value])
      return String(data: data, encoding: .utf8)!
    } catch { return "{\"error\":\"device_unavailable\"}" }
  }
  private func register(_ job: Job) -> Int {
    sequence += 1
    let id = sequence
    jobs[id] = job
    DispatchQueue.main.asyncAfter(deadline: .now() + 300) { [weak self, weak job] in
      guard let self, let job else { return }
      self.locked { if self.jobs[id] === job { self.jobs.removeValue(forKey: id); self.release(job) } }
    }
    return id
  }
  private func release(_ job: Job) {
    job.alive = false
    job.discardStaging()
    if job.action == "share.receive" || KeeDeviceDialer.actions.contains(job.action) {
      job.input.removeAll()
      job.result = ["status": job.result["status"] ?? "cancelled"]
    }
    job.transfer?.cancel()
    job.transfer = nil
    DispatchQueue.main.async {
      job.authentication?.invalidate()
      job.operation?.cancel()
      job.operation = nil
      job.controller?.dismiss(animated: true)
      if self.active === job { self.active = nil }
    }
  }
  fileprivate func finish(_ job: Job, _ status: String, _ code: String? = nil) {
    locked {
      guard current(job) && !job.dialerRetired, job.result["status"] as? String == "pending" else { return }
      job.result = ["status": status]
      if let code { job.result["code"] = code }
      if ["file.share", "files.export", "file.export", "mail.compose", "print.pdf"].contains(job.action) { job.discardStaging() }
    }
    DispatchQueue.main.async { if self.active === job { self.active = nil } }
  }
  fileprivate func presenter() -> UIViewController? {
    guard UIApplication.shared.applicationState == .active else { return nil }
    let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first { $0.activationState == .foregroundActive }
    guard let root = scene?.windows.first(where: { $0.isKeyWindow })?.rootViewController,
      root.viewIfLoaded?.window != nil, root.presentedViewController == nil else { return nil }
    return root
  }
  fileprivate func show(_ controller: UIViewController, _ job: Job, _ host: UIViewController) {
    guard locked({ current(job) }) else { return }
    job.controller = controller
    if let popover = controller.popoverPresentationController {
      popover.sourceView = host.view; popover.sourceRect = CGRect(x: host.view.bounds.midX, y: host.view.bounds.midY, width: 1, height: 1)
      popover.permittedArrowDirections = []
    }
    host.present(controller, animated: true)
    // UIAlertController owns its presentation delegate; replacing it raises an exception.
    if !(controller is UIAlertController) { controller.presentationController?.delegate = self }
  }
  private func present(_ job: Job, activationDeadline: TimeInterval? = nil) {
    guard locked({ current(job) && job.result["status"] as? String == "pending" }) else { return }
    // The WebView and an iOS permission callback may resume before the scene does.
    // Wait only for a passive status refresh or the still-protected share handoff.
    let refreshing = job.action == "access.read" && (active == nil || active?.action == "access.request" || active?.action == "access.minimum")
    if (refreshing || (job.action == "share.receive" && active == nil)), active != nil || presenter() == nil {
      let now = ProcessInfo.processInfo.systemUptime
      let deadline = activationDeadline ?? now + 3
      if now < deadline && UIApplication.shared.applicationState != .background {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { self.present(job, activationDeadline: deadline) }
        return
      }
    }
    guard active == nil, let host = presenter() else { finish(job, "failed", "foreground_required"); return }
    active = job
    let extensions: [KeeDeviceExtension.Type] = [
      KeeDeviceHandoff.self, KeeDeviceTools.self, KeeDeviceSensors.self, KeeDeviceSchedule.self, KeeDeviceCapture.self,
      KeeDeviceProvider.self, KeeDeviceScreenTime.self, KeeDeviceDialer.self, KeeDeviceCarrier.self, KeeDeviceWiFi.self,
      KeeDeviceSearch.self, KeeLimitedAccess.self, KeeMinimumAccess.self
    ]
    if let handler = extensions.first(where: { $0.actions.contains(job.action) }) {
      let request = KeeDeviceRequest(self, job, host)
      job.operation = handler.init(request)
      job.operation?.start()
      return
    }
    do {
      switch job.action {
      case "media.pick":
        var configuration = PHPickerConfiguration()
        configuration.selectionLimit = KeeIncomingFiles.maxFiles
        configuration.selection = .ordered
        configuration.filter = .any(of: [.images, .videos])
        configuration.preferredAssetRepresentationMode = .current
        let picker = PHPickerViewController(configuration: configuration); picker.delegate = self
        show(picker, job, host)
      case "file.pick":
        pickDocuments(job, host)
      case "file.share", "file.export", "files.export":
        presentFiles(job, host)
      case "contact.pick":
        let picker = CNContactPickerViewController()
        picker.delegate = self; picker.displayedPropertyKeys = [CNContactPhoneNumbersKey]
        picker.predicateForEnablingContact = NSPredicate(format: "phoneNumbers.@count > 0")
        picker.predicateForSelectionOfProperty = NSPredicate(format: "key == %@", CNContactPhoneNumbersKey)
        show(picker, job, host)
      case "calendar.create", "calendar.list":
        guard let startMs = job.input["startMs"] as? Double, let endMs = job.input["endMs"] as? Double else { throw Failure.invalid }
        try require(startMs >= 0 && endMs <= 4102444800000 && endMs > startMs && endMs - startMs <= 31 * 86400000)
        let start = Date(timeIntervalSince1970: startMs / 1000), end = Date(timeIntervalSince1970: endMs / 1000)
        let store = EKEventStore(); job.eventStore = store
        if job.action == "calendar.create" {
          guard let title = job.input["title"] as? String, !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
            title.utf16.count <= 500, (job.input["notes"] as? String)?.utf16.count ?? 0 <= 8000,
            (job.input["location"] as? String)?.utf16.count ?? 0 <= 500 else { throw Failure.invalid }
          let presentEditor = {
            guard self.locked({ self.current(job) }), self.presenter() === host else { self.finish(job, "failed", "foreground_required"); return }
            let event = EKEvent(eventStore: store); event.title = title; event.startDate = start; event.endDate = end
            event.notes = job.input["notes"] as? String; event.location = job.input["location"] as? String
            let editor = EKEventEditViewController(); editor.eventStore = store; editor.event = event; editor.editViewDelegate = self
            self.show(editor, job, host)
          }
          if #available(iOS 17.0, *) { presentEditor() }
          else { store.requestAccess(to: .event) { allowed, _ in DispatchQueue.main.async { if allowed { presentEditor() } else { self.finish(job, "failed", "permission_denied") } } } }
        } else {
          if job.input["calendars"] != nil {
            guard let selected = job.input["calendars"] as? [String], selected.count <= 50 else { throw Failure.invalid }
            if selected.isEmpty {
              completeData(job, ["status": "completed", "events": [[String: Any]](), "truncated": false])
              return
            }
          }
          let status = EKEventStore.authorizationStatus(for: .event)
          if status == .denied || status == .restricted {
            refuse(job, host, title: "查看日程", subject: "日历")
            return
          }
          let source = KeeDeviceData.calendarScope(job.input["calendars"] as? [String], in: store)
          let format = KeeDeviceData.reviewDate()
          let period = format.string(from: start) + " — " + format.string(from: end)
          confirm(job, host, "查看日程", .init(period, symbol: "calendar", action: "允许一次",
            fields: [("范围", source), ("可见信息", "日程标题、时间和地点")])) {
            let received: (Bool, Error?) -> Void = { allowed, _ in
              guard allowed else { self.finish(job, "failed", "permission_denied"); return }
              DispatchQueue.global(qos: .userInitiated).async {
                guard self.locked({ job.alive }) else { return }
                guard KeeCalendarPlan.fullAccess(.event) else { self.finish(job, "failed", "permission_denied"); return }
                // The person's own choice of calendars. One that no longer exists narrows the read, never widens it.
                let chosen = (job.input["calendars"] as? [String]).map { $0.compactMap { store.calendar(withIdentifier: $0) } }
                let events = chosen?.isEmpty == true ? [] : store.events(matching: store.predicateForEvents(withStart: start, end: end, calendars: chosen)).sorted { $0.startDate < $1.startDate }
                let values: [[String: Any]] = events.prefix(100).compactMap { event in
                  guard let start = event.startDate, let end = KeeCalendarPlan.exclusiveEnd(of: event) else { return nil }
                  return ["title": KeeDeviceData.clip(event.title, 200), "startMs": start.timeIntervalSince1970 * 1000,
                    "endMs": end.timeIntervalSince1970 * 1000, "allDay": event.isAllDay,
                    "location": KeeDeviceData.clip(event.location, 200)]
                }
                guard KeeCalendarPlan.fullAccess(.event) else { self.finish(job, "failed", "permission_denied"); return }
                self.completeData(job, ["status": "completed", "events": values, "truncated": events.count > 100])
              }
            }
            self.locked { job.readGrant = KeeDeviceData.readGrant(job.action) }
            if KeeCalendarPlan.fullAccess(.event) { received(true, nil) }
            else if #available(iOS 17.0, *) { store.requestFullAccessToEvents(completion: received) }
            else { store.requestAccess(to: .event, completion: received) }
          }
        }
      case "sms.compose":
        guard let recipients = job.input["recipients"] as? [String], let body = job.input["body"] as? String else { throw Failure.invalid }
        try require((1...10).contains(recipients.count) && recipients.allSatisfy(phone) && (1...8000).contains(body.utf16.count))
        guard MFMessageComposeViewController.canSendText() else { finish(job, "failed", "sms_unavailable"); return }
        let composer = MFMessageComposeViewController(); composer.recipients = recipients; composer.body = body; composer.messageComposeDelegate = self
        show(composer, job, host)
      case "share.text":
        let text = try text(job)
        let sheet = UIActivityViewController(activityItems: [text], applicationActivities: nil)
        sheet.completionWithItemsHandler = { _, completed, _, error in
          self.finish(job, error != nil ? "failed" : completed ? "opened" : "cancelled", error != nil ? "share_failed" : nil)
        }
        show(sheet, job, host)
      case "clipboard.write":
        let text = try text(job)
        confirm(job, host, "复制到剪贴板", .init(text, symbol: "doc.on.doc", action: "复制")) { UIPasteboard.general.setItems([[UTType.utf8PlainText.identifier: text]], options: [.localOnly: true]); self.finish(job, "completed") }
      case "phone.dial":
        guard let number = job.input["number"] as? String, phone(number), let url = URL(string: "tel:" + number.filter { "+0123456789".contains($0) }) else { throw Failure.invalid }
        confirm(job, host, "拨打电话", .init(number, symbol: "phone", action: "打开拨号")) { self.open(url, job) }
      case "browser.open":
        guard let text = job.input["url"] as? String, text.count <= 2048, let url = URL(string: text), url.scheme == "https", url.host != nil, url.user == nil, url.password == nil else { throw Failure.invalid }
        let grant = Self.isFeishuDeviceGrant(url)
        let title = grant ? "打开飞书授权" : "打开网页"
        confirm(job, host, title, .init(text, symbol: "safari", action: title)) { self.open(url, job, appOnly: grant) }
      case "photo.save":
        let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceThumbnailMaxPixelSize: 720, kCGImageSourceCreateThumbnailWithTransform: true]
        guard let source = CGImageSourceCreateWithData(locked { job.bytes } as CFData, nil),
          let thumbnail = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
          finish(job, "failed", "invalid_image"); return
        }
        confirm(job, host, "保存到相册", .init("1 张图片", symbol: "photo", action: "保存"), preview: UIImage(cgImage: thumbnail)) {
          PHPhotoLibrary.requestAuthorization(for: .addOnly) { authorization in
            guard self.locked({ job.alive }) else { return }
            guard authorization == .authorized || authorization == .limited else { self.finish(job, "failed", "permission_denied"); return }
            let bytes = self.locked { job.bytes }
            guard let source = CGImageSourceCreateWithData(bytes as CFData, nil), CGImageSourceGetCount(source) > 0 else { self.finish(job, "failed", "invalid_image"); return }
            PHPhotoLibrary.shared().performChanges({
              guard self.beginWrite(job) else { return }
              let request = PHAssetCreationRequest.forAsset()
              request.addResource(with: .photo, data: bytes, options: nil)
            }) { success, _ in self.finish(job, success ? "completed" : "failed", success ? nil : "photo_save_failed") }
          }
        }
      case "share.receive":
        DispatchQueue.global(qos: .userInitiated).async {
          self.locked {
            guard job.alive, self.canReceive(job), let owner = job.accountScope,
              let batch = try? KeeShareInbox.shared?.take(owner: owner) else {
              self.finish(job, "failed", "share_unavailable")
              return
            }
            job.bytes = batch.bytes
            self.completeData(job, batch.result)
          }
        }
      default:
        let action = job.action
        let photos = KeeDeviceData.actions.contains(action) ? try KeeDeviceData(action, job.input) : nil
        if photos?.emptyCalendarScope == true {
          completeData(job, ["status": "completed", "records": [[String: Any]]()])
          return
        }
        let library = KeeDeviceLibrary.actions.contains(action) ? try KeeDeviceLibrary(action, job.input, folders: job.folders) : nil
        let home = KeeDeviceHome.actions.contains(action) ? try KeeDeviceHome(action, job.input) : nil
        let data: KeeDeviceOperation = try photos ?? library ?? home ?? KeeDeviceSystem(action, job.input, accountScope: job.accountScope)
        job.data = data
        let perform = {
          self.locked { job.readGrant = KeeDeviceData.readGrant(action) ?? (data as? KeeDeviceSystem)?.readGrant }
          let homeWindow = action == "home.set" ? AuthenticationWindow(host) : nil
          if let playback = library?.playback {
            self.locked {
              guard self.current(job), job.transfer == nil else { return }
              job.transfer = Task { @MainActor in
                do {
                  let result = try await playback.perform { send in
                    try self.locked {
                      guard self.current(job), job.action == "music.control" else { throw Failure.invalid }
                      try job.musicHandoff.submit(send)
                    }
                  }
                  self.completeData(job, ["status": "completed", "data": result])
                } catch KeeDeviceData.Failure.refused(let code) { self.finish(job, "failed", code) }
                catch { self.finish(job, "failed", "data_unavailable") }
              }
            }
            return
          }
          DispatchQueue.global(qos: .userInitiated).async {
            guard self.locked({ self.current(job) }) else { return }
            do {
              var result: [String: Any] = ["status": "completed"]
              if job.action == "folder.revoke" {
                try self.locked {
                  guard self.current(job) else { return }
                  _ = try data.perform()
                  for other in self.jobs.values where other.folders === job.folders { _ = self.current(other) }
                  self.completeData(job, result)
                }
                return
              }
              if job.action == "photo.fetch" || job.action == "folder.fetch" {
                let file: (Data, String, String)
                if let library { file = try library.file(self.limit) }
                else if let photos {
                  file = try photos.media(self.limit, previewOnly: job.input["preview"] as? Bool == true)
                }
                else { throw Failure.invalid }
                if let library, let digest = library.fileDigest {
                  result["digest"] = digest; result["writable"] = library.writable; result["canOpen"] = false
                } else { try self.require(!file.0.isEmpty) }
                try self.require(file.0.count <= self.limit)
                self.locked { if self.current(job) { job.bytes = file.0 } }
                result["sizeBytes"] = file.0.count; result["mediaType"] = file.1; result["name"] = file.2
              } else if let home, action == "home.set" {
                try home.change { phase, submit in
                  // Serialize the actual handoff with release, never the wait for the accessory.
                  try self.locked {
                    guard self.current(job), job.result["status"] as? String == "pending",
                      homeWindow?.state(UIApplication.shared.applicationState, deadline: .infinity,
                        current: self.active === job, matches: { true }) == .ready
                    else { throw KeeDeviceData.Failure.refused("foreground_required") }
                    if phase == .write { job.saving = true }
                    submit()
                  }
                }
              } else if let photos {
                result.merge(try photos.perform { self.beginWrite(job) }) { $1 }
              } else if let system = data as? KeeDeviceSystem {
                result.merge(try system.perform { self.beginWrite(job) }) { $1 }
              } else { result.merge(try data.perform()) { $1 } }
              self.completeData(job, result)
            } catch KeeDeviceData.Failure.refused(let code) { self.finish(job, "failed", code) }
            catch { self.finish(job, "failed", job.folders == nil ? "data_unavailable" : "folder_unavailable") }
          }
        }
        if action == "folder.grant" {
          let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder])
          picker.allowsMultipleSelection = false; picker.delegate = self
          show(picker, job, host)
          return
        }
        if let library, library.replacesFile {
          guard library.available else { finish(job, "failed", "folder_unavailable"); return }
          confirm(job, host, library.title, library.review) {
            guard self.locked({ self.current(job) }) else { return }
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder], asCopy: false)
            picker.allowsMultipleSelection = false; picker.delegate = self
            self.show(picker, job, host)
          }
          return
        }
        data.prepare { refusal in
          self.ask(job, data, refusal) {
            if ["contact.delete", "event.delete"].contains(action) {
              self.authenticate(job, data.title, perform)
            } else { perform() }
          }
        }
      }
    } catch KeeDeviceData.Failure.refused(let code) { finish(job, "failed", code) }
    catch { finish(job, "failed", "invalid_request") }
  }
  /// The person's part of a data operation: the confirmation and, only from it, the system's own prompt.
  private func ask(_ job: Job, _ data: KeeDeviceOperation, _ refusal: String?, _ read: @escaping () -> Void) {
    guard locked({ current(job) }) else { return }
    if let refusal { finish(job, "failed", refusal); return }
    guard let host = presenter() else { finish(job, "failed", "foreground_required"); return }
    if job.action == "access.request", let library = data as? KeeDeviceLibrary {
      // Started by the person on the domain's page. The system prompt is their decision; nothing is read here.
      let state = library.state
      if state == "not-determined" { library.requestAccess { _ in read() } }
      else if ["granted", "denied", "limited"].contains(state), let url = URL(string: UIApplication.openSettingsURLString) { open(url, job) }
      else { read() }
      return
    }
    guard data.available else { finish(job, "failed", job.folders == nil ? "data_unavailable" : "folder_unavailable"); return }
    if !data.confirms { read(); return }
    if data.access == .refused {
      if job.agentRead || (job.approved && ["location.read", "weather.read"].contains(job.action)) {
        finish(job, "failed", "permission_denied")
      } else { refuse(job, host, title: data.title, subject: data.subject) }
      return
    }
    func confirmTarget(_ owner: UIViewController, _ proceed: @escaping () -> Void) {
      data.calendarPlan?.load()
      let review = data.review
      if data.identifies { job.reviewedTarget = review.message }
      confirm(job, owner, data.title, review) { proceed() }
    }
    // A runtime grant can start the first OS read prompt, but must not expand an add-only grant.
    let authorize = { (then: @escaping () -> Void) in
      if data.access == .granted { then(); return }
      if job.agentRead && !Self.firstReadPrompt(job.action) {
        self.finish(job, "failed", "permission_denied"); return
      }
      data.requestAccess { allowed in
        DispatchQueue.main.async {
          guard self.locked({ self.current(job) }) else { return }
          if allowed && (!job.agentRead || data.access == .granted) { then() }
          else { self.finish(job, "failed", "permission_denied") }
        }
      }
    }
    if job.agentRead || job.approved { authorize(read) }
    else if job.action == "photo.fetch" {
      guard let photos = data as? KeeDeviceData, let asset = photos.asset
      else { finish(job, "failed", "data_unavailable"); return }
      if job.input["preview"] as? Bool == true {
        guard asset.mediaType == .image else { finish(job, "failed", "data_unavailable"); return }
        read()
        return
      }
      show(KeePhotoConfirm(asset) { preview in
        guard let preview else { self.finish(job, "cancelled"); return }
        guard self.locked({ job.alive }), UIApplication.shared.applicationState == .active else { self.finish(job, "failed", "foreground_required"); return }
        photos.reviewedMedia = (asset, preview)
        read()
      }, job, host)
    } else if data.identifies, data.access != .granted {
      confirm(job, host, data.title, data.review) {
        authorize {
          // A permission grant lets us fetch the target, never approve a change to it.
          data.prepare { refusal in
            guard self.locked({ job.alive }) else { return }
            guard refusal == nil, data.available else { self.finish(job, "failed", refusal ?? "data_unavailable"); return }
            guard let host = self.presenter() else { self.finish(job, "failed", "foreground_required"); return }
            confirmTarget(host, read)
          }
        }
      }
    } else { confirmTarget(host) { authorize(read) } }
  }
  private static func firstReadPrompt(_ action: String) -> Bool {
    switch action {
    case "calendar.read", "calendars.read": return EKEventStore.authorizationStatus(for: .event) == .notDetermined
    case "contacts.read": return CNContactStore.authorizationStatus(for: .contacts) == .notDetermined
    case "photos.read", "albums.read": return KeeAddAccess.current("photos")?.canRequest == true
    case "reminders.read": return EKEventStore.authorizationStatus(for: .reminder) == .notDetermined
    default: return false
    }
  }
  fileprivate func completeData(_ job: Job, _ result: [String: Any]) {
    locked { if current(job) && !job.dialerRetired { job.result = result } }
    DispatchQueue.main.async { if self.active === job { self.active = nil } }
  }
  func contactPickerDidCancel(_ picker: CNContactPickerViewController) {
    if let job = active, job.controller === picker { finish(job, "cancelled") }
  }
  func contactPicker(_ picker: CNContactPickerViewController, didSelect property: CNContactProperty) {
    guard let job = active, job.controller === picker else { return }
    guard property.key == CNContactPhoneNumbersKey, let number = property.value as? CNPhoneNumber,
      let contact = Self.selectedNumber(CNContactFormatter.string(from: property.contact, style: .fullName), number.stringValue)
    else { finish(job, "failed", "data_unavailable"); return }
    completeData(job, ["status": "completed", "contact": contact])
  }
  static func selectedNumber(_ name: String?, _ number: String) -> [String: String]? {
    guard number.utf16.count <= 100, !number.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
    return ["name": KeeDeviceData.clip(name, 500), "phoneNumber": number]
  }
  func eventEditViewController(_ controller: EKEventEditViewController, didCompleteWith action: EKEventEditViewAction) {
    guard let job = active, job.controller === controller else { controller.dismiss(animated: true); return }
    controller.dismiss(animated: true)
    switch action {
    case .saved: finish(job, "completed")
    case .canceled, .deleted: finish(job, "cancelled")
    @unknown default: finish(job, "failed", "write_unverified")
    }
  }
  private func beginWrite(_ job: Job) -> Bool {
    locked {
      guard current(job), !job.saving, job.result["status"] as? String == "pending" else { return false }
      job.saving = true
      return true
    }
  }
  static func writeRelease(_ action: String, _ result: [String: Any], saving: Bool) -> String? {
    guard ["event.create", "event.update", "event.delete", "photo.save",
      "reminder.create", "reminder.location", "reminder.complete", "notification.schedule",
      "contact.create", "contact.update", "contact.delete", "home.set"].contains(action) else { return nil }
    let status = result["status"] as? String ?? "pending"
    if result["code"] as? String == "write_unverified" || (saving && status == "pending") {
      return "write_unverified"
    }
    return status == "pending" ? "cancelled" : status
  }
  private func pickDocuments(_ job: Job, _ host: UIViewController) {
    let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.data, .content], asCopy: !job.linkOriginals)
    picker.allowsMultipleSelection = true
    picker.delegate = self
    show(picker, job, host)
  }

  private func receiveDocuments(_ job: Job, urls: [URL] = [], bookmark: Data? = nil) {
    locked {
      guard current(job), job.transfer == nil else { return }
      job.transfer = Task.detached(priority: .userInitiated) {
        do {
          var selected = urls
          var stale = false
          if let bookmark {
            selected = [try URL(resolvingBookmarkData: bookmark, options: [], relativeTo: nil, bookmarkDataIsStale: &stale)]
          }
          guard selected.count <= KeeIncomingFiles.maxFiles else { throw KeeIncomingFiles.Failure.limit }
          var batch = KeeIncomingFiles()
          var marks = [Data]()
          for url in selected {
            try Task.checkCancellation()
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            guard url.isFileURL else { throw Failure.invalid }
            if !scoped {
              await self.finish(job, "failed", "file_original_unavailable")
              return
            }
            var error: NSError?, received = false
            NSFileCoordinator().coordinate(readingItemAt: url, error: &error) { target in
              guard target.standardizedFileURL == url.standardizedFileURL else { return }
              do {
                try batch.append(file: target)
                received = true
                if job.linkOriginals || stale {
                  marks.append(try url.bookmarkData(options: .minimalBookmark,
                    includingResourceValuesForKeys: nil, relativeTo: nil))
                }
              } catch { return }
            }
            guard error == nil, received else { throw Failure.invalid }
          }
          if job.linkOriginals, marks.count != selected.count {
            await self.finish(job, "failed", "file_original_unavailable")
            return
          }
          try batch.validate()
          await MainActor.run { [batch, marks] in
            self.locked {
              guard self.current(job), job.result["status"] as? String == "pending" else { return }
              if let bookmark, let refreshed = marks.first, let key = job.originalKey, let owner = job.accountScope,
                case .value(let stored) = try? self.originalStore.get(key), stored == owner + ":" + bookmark.base64EncodedString() {
                let sealed = owner + ":" + refreshed.base64EncodedString()
                if sealed.utf8.count <= 8192 { try? self.originalStore.set(sealed, for: key) }
              }
              job.bytes = batch.bytes
              job.bookmarks = marks
              var result = batch.result
              if job.linkOriginals { result["linkOriginals"] = true }
              self.completeData(job, result)
            }
          }
        } catch { await self.finish(job, "failed", "file_unavailable_or_too_large") }
      }
    }
  }
  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    if let job = active, job.controller === controller { finish(job, "cancelled") }
  }
  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    guard let job = active, job.controller === controller else { return }
    if let library = job.data as? KeeDeviceLibrary, library.replacesFile {
      guard urls.count == 1, let selected = urls.first, selected.isFileURL else { finish(job, "failed", "folder_unavailable"); return }
      job.controller = nil
      DispatchQueue.global(qos: .userInitiated).async {
        guard self.locked({ self.current(job) }) else { return }
        guard selected.startAccessingSecurityScopedResource() else { self.finish(job, "failed", "permission_denied"); return }
        defer { selected.stopAccessingSecurityScopedResource() }
        do {
          let digest = try library.replace(in: selected) { change in
            try self.locked {
              guard self.beginWrite(job) else { throw KeeDeviceData.Failure.refused("folder_session_expired") }
              try change()
            }
          }
          self.completeData(job, ["status": "completed", "digest": digest])
        } catch KeeDeviceData.Failure.refused(let code) { self.finish(job, "failed", code) }
        catch { self.finish(job, "failed", self.locked { job.saving } ? "write_unverified" : "folder_unavailable") }
      }
      return
    }
    if job.action == "files.export" {
      locked {
        guard current(job), job.result["status"] as? String == "pending", job.selectingExportFolder,
          let plan = job.batchExport else { return }
        job.controller = nil
        guard job.exportDeadline > KeeBatchExport.now, urls.count == 1, let folder = urls.first, folder.isFileURL else {
          finish(job, "failed", "file_export_failed"); return
        }
        let deadline = job.exportDeadline
        job.transfer = Task(priority: .userInitiated) {
          let receipt = await plan.save(to: folder, expiresAt: deadline)
          self.locked {
            guard self.current(job) else { return }
            job.discardStaging()
            self.completeData(job, receipt.result)
          }
        }
      }
      return
    }
    guard let url = urls.first else { finish(job, "cancelled"); return }
    if job.action == "file.export" { finish(job, "completed"); return }
    if job.action == "folder.grant" {
      locked {
        guard current(job), let folders = job.folders, job.result["status"] as? String == "pending" else { return }
        guard urls.count == 1 else { finish(job, "failed", "folder_unavailable"); return }
        do { completeData(job, ["status": "completed", "data": try folders.grant(url)]) } catch { finish(job, "failed", "folder_unavailable") }
      }
      return
    }
    guard job.action == "file.pick" else { finish(job, "failed", "invalid_request"); return }
    if job.linkOriginals { receiveDocuments(job, urls: urls); return }
    receive(job, failure: "file_unavailable_or_too_large") {
      guard urls.count <= KeeIncomingFiles.maxFiles else { throw KeeIncomingFiles.Failure.limit }
      var batch = KeeIncomingFiles()
      for url in urls { try batch.append(file: url) }
      try batch.validate()
      return batch
    }
  }

  private func reviewExport(_ plan: KeeBatchExport, _ job: Job, _ host: UIViewController) {
    job.batchExport = plan
    job.bytes = Data()
    let fields = plan.names.enumerated().map { ("附件 \($0.offset + 1)", Optional($0.element)) }
    let review = KeeDeviceReview("", symbol: "folder", action: "选择文件夹", fields: fields,
      hint: "只保存副本，同名文件会另存。不会保留文件夹授权。", source: "系统文件")
    confirm(job, host, "导出 \(plan.names.count) 个附件", review) {
      self.locked {
        guard self.current(job), job.result["status"] as? String == "pending" else { return }
        guard job.exportDeadline > KeeBatchExport.now else { self.finish(job, "failed", "file_export_failed"); return }
        job.selectingExportFolder = true
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder], asCopy: false)
        picker.delegate = self
        self.show(picker, job, host)
      }
    }
  }

  private func presentFiles(_ job: Job, _ host: UIViewController) {
    locked {
      guard current(job), job.transfer == nil else {
        finish(job, "failed", "invalid_request")
        return
      }
      let primary = job.input["attachmentId"] as? String ?? ""
      let ids = [primary] + (job.input["additionalAttachmentIds"] as? [String] ?? [])
      let parts = job.fileParts.isEmpty ? [KeeIncomingFiles.File(job.bytes.count,
        mediaType: job.input["mediaType"] as? String, name: job.input["name"] as? String)] : job.fileParts
      let batch = KeeIncomingFiles(files: parts, bytes: job.bytes)
      if job.action == "files.export" {
        guard job.exportDeadline > KeeBatchExport.now, let plan = try? KeeBatchExport(batch, ids: ids) else {
          finish(job, "failed", "file_export_failed"); return
        }
        reviewExport(plan, job, host)
        return
      }
      job.transfer = Task(priority: .userInitiated) { @MainActor in
        do {
          let (directory, urls) = try await Self.stageFiles(batch, ids: ids)
          self.locked {
            guard self.current(job), !Task.isCancelled, self.active === job, self.presenter() === host else {
              try? FileManager.default.removeItem(at: directory)
              self.finish(job, "failed", "foreground_required")
              return
            }
            job.exportDirectory = directory
            job.bytes = Data()
            if job.action != "file.share" {
              let picker = UIDocumentPickerViewController(forExporting: urls, asCopy: true)
              picker.delegate = self
              self.show(picker, job, host)
              return
            }
            let sheet = UIActivityViewController(activityItems: urls, applicationActivities: nil)
            sheet.completionWithItemsHandler = { _, completed, _, error in
              // An activity can confirm handoff but not delivery to a recipient.
              self.finish(job, error != nil ? "failed" : completed ? "opened" : "cancelled", error != nil ? "share_failed" : nil)
            }
            self.show(sheet, job, host)
          }
        } catch { self.finish(job, "failed", job.action == "file.share" ? "share_failed" : "file_export_failed") }
      }
    }
  }

  nonisolated static func stageFiles(_ batch: KeeIncomingFiles, ids: [String]) async throws -> (URL, [URL]) {
    let plan = try KeeBatchExport(batch, ids: ids)
    let manager = FileManager.default
    let directory = try manager.url(for: .itemReplacementDirectory, in: .userDomainMask, appropriateFor: manager.temporaryDirectory, create: true)
    do {
      var urls = [URL]()
      var offset = 0
      for (file, name) in zip(batch.files, plan.names) {
        try Task.checkCancellation()
        let url = directory.appendingPathComponent(name, isDirectory: false)
        let end = offset + file.sizeBytes
        try batch.bytes[offset..<end].write(to: url, options: [.withoutOverwriting, .completeFileProtection])
        urls.append(url)
        offset = end
      }
      try Task.checkCancellation()
      return (directory, urls)
    } catch {
      try? manager.removeItem(at: directory)
      throw error
    }
  }

  private func receive(_ job: Job, failure: String, load: @escaping () async throws -> KeeIncomingFiles) {
    locked {
      guard job.alive, job.transfer == nil else { return }
      job.transfer = Task(priority: .userInitiated) { @MainActor in
        do {
          try Task.checkCancellation()
          let batch = try await load()
          self.locked {
            guard job.alive, job.result["status"] as? String == "pending" else { return }
            job.bytes = batch.bytes
            self.completeData(job, batch.result)
          }
        } catch { self.finish(job, "failed", failure) }
      }
    }
  }
  private func phone(_ number: String) -> Bool { number.range(of: "^\\+?[0-9][0-9 ()-]{0,31}$", options: .regularExpression) != nil }
  private func text(_ job: Job) throws -> String {
    guard let text = job.input["text"] as? String, (1...8000).contains(text.count) else { throw Failure.invalid }; return text
  }
  static func isFeishuDeviceGrant(_ url: URL) -> Bool {
    guard url.scheme == "https", url.host == "applink.feishu.cn", url.port == nil,
          url.user == nil, url.password == nil, url.fragment == nil, url.path == "/client/web_url/open",
          let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
          query.count == 2, query.contains(URLQueryItem(name: "mode", value: "window")),
          let target = query.first(where: { $0.name == "url" })?.value else { return false }
    return target.range(of: #"^https://(?:open\.feishu\.cn/page/cli|accounts\.feishu\.cn/oauth/v1/device/verify)\?user_code=[a-zA-Z0-9_-]{1,128}\z"#, options: .regularExpression) != nil
  }
  private func open(_ url: URL, _ job: Job, appOnly: Bool = false) {
    UIApplication.shared.open(url, options: appOnly ? [.universalLinksOnly: true] : [:]) { success in self.finish(job, success ? "opened" : "failed", success ? nil : "handler_unavailable") }
  }
  /// The system no longer asks once access was refused; only Settings can restore it.
  private func refuse(_ job: Job, _ host: UIViewController, title: String, subject: String) {
    let alert = KeeDeviceConfirm(title, .init("请在“设置”中允许 KeeCo 访问\(subject)。", symbol: "gear", action: "打开设置")) { allowed in
      guard self.locked({ job.alive }) else { return }
      self.finish(job, "failed", "permission_denied")
      if allowed, UIApplication.shared.applicationState == .active, let url = URL(string: UIApplication.openSettingsURLString) {
        UIApplication.shared.open(url)
      }
    }
    show(alert, job, host)
  }
  // Face ID may reply while the scene is inactive. A trip through the background
  // invalidates this review even if the app is already active again at the next check.
  final class AuthenticationWindow: NSObject {
    enum State { case waiting, ready, unavailable, targetChanged }
    private weak var host: UIViewController?
    private weak var window: UIWindow?
    private weak var scene: UIWindowScene?
    private var interrupted = false

    init?(_ host: UIViewController) {
      guard let window = host.viewIfLoaded?.window, let scene = window.windowScene,
        window.isKeyWindow, window.rootViewController === host else { return nil }
      self.host = host
      self.window = window
      self.scene = scene
      super.init()
      let center = NotificationCenter.default
      center.addObserver(self, selector: #selector(interrupt), name: UIApplication.didEnterBackgroundNotification, object: nil)
      center.addObserver(self, selector: #selector(interrupt), name: UIScene.didEnterBackgroundNotification, object: scene)
      center.addObserver(self, selector: #selector(interrupt), name: UIScene.didDisconnectNotification, object: scene)
      center.addObserver(self, selector: #selector(interrupt), name: UIWindow.didBecomeHiddenNotification, object: window)
    }
    @objc private func interrupt() { interrupted = true }
    deinit { NotificationCenter.default.removeObserver(self) }

    func state(_ app: UIApplication.State, deadline: TimeInterval, current: Bool, matches: () -> Bool) -> State {
      guard current, !interrupted, ProcessInfo.processInfo.systemUptime < deadline, app != .background,
        let scene, scene.activationState == .foregroundActive || scene.activationState == .foregroundInactive,
        let host, let window, window.windowScene === scene, !window.isHidden, window.alpha > 0,
        window.rootViewController === host, host.viewIfLoaded?.window === window, host.presentedViewController == nil
      else { return .unavailable }
      if app == .inactive || scene.activationState == .foregroundInactive { return .waiting }
      guard app == .active, window.isKeyWindow else { return .unavailable }
      return matches() ? .ready : .targetChanged
    }
  }

  private func authenticate(_ job: Job, _ title: String, _ perform: @escaping () -> Void) {
    guard active === job, let host = presenter(), let origin = AuthenticationWindow(host) else {
      finish(job, "failed", "foreground_required"); return
    }
    let context = LAContext()
    job.authentication = context
    let policy = LAPolicy.deviceOwnerAuthentication
    guard context.canEvaluatePolicy(policy, error: nil) else {
      finish(job, "failed", "authentication_unavailable"); return
    }
    context.evaluatePolicy(policy, localizedReason: "确认" + title) { accepted, error in
      let deadline = ProcessInfo.processInfo.systemUptime + 2
      DispatchQueue.main.async {
        guard self.locked({ self.current(job) }), job.authentication === context else { return }
        guard accepted else {
          job.authentication = nil
          if (error as? LAError)?.code == .userCancel { self.finish(job, "cancelled") }
          else { self.finish(job, "failed", "authentication_failed") }
          return
        }
        func resume() {
          guard self.locked({ self.current(job) && job.result["status"] as? String == "pending" }),
            job.authentication === context else { return }
          let state = origin.state(UIApplication.shared.applicationState, deadline: deadline, current: self.active === job) {
            guard let target = job.reviewedTarget, let data = job.data else { return false }
            return data.access == .granted && data.available && data.scope == target
          }
          switch state {
          case .waiting:
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { resume() }
          case .unavailable:
            job.authentication = nil
            self.finish(job, "failed", "foreground_required")
          case .targetChanged:
            job.authentication = nil
            self.finish(job, "failed", "target_changed")
          case .ready:
            job.authentication = nil
            perform()
          }
        }
        resume()
      }
    }
  }
  fileprivate func confirm(_ job: Job, _ host: UIViewController, _ title: String, _ review: KeeDeviceReview, preview: UIImage? = nil, _ perform: @escaping () -> Void) {
    let alert = KeeDeviceConfirm(title, review, preview: preview, operation: job.data) { allowed in
      guard allowed else {
        if let data = job.data, data.calendarPlan != nil, data.access == .refused {
          self.finish(job, "failed", "permission_denied")
        } else { self.finish(job, "cancelled") }
        return
      }
      guard self.locked({ self.current(job) }), self.presenter() === host else { self.finish(job, "failed", "foreground_required"); return }
      perform()
    }
    show(alert, job, host)
  }
  func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
    guard let job = active, job.controller === picker else { picker.dismiss(animated: true); return }
    picker.dismiss(animated: true)
    guard !results.isEmpty else { finish(job, "cancelled"); return }
    let providers = results.map(\.itemProvider)
    receive(job, failure: "media_unavailable_or_too_large") {
      try await KeeIncomingReader.media(providers)
    }
  }
  func messageComposeViewController(_ controller: MFMessageComposeViewController, didFinishWith result: MessageComposeResult) {
    guard let job = active, job.controller === controller else { controller.dismiss(animated: true); return }
    controller.dismiss(animated: true)
    let outcome = Self.messageOutcome(result)
    finish(job, outcome.status, outcome.code)
  }
  static func messageOutcome(_ result: MessageComposeResult) -> (status: String, code: String?) {
    // Messages confirms handoff, not carrier delivery.
    switch result {
    case .sent: return ("opened", nil)
    case .cancelled: return ("cancelled", nil)
    case .failed: return ("failed", "sms_failed")
    @unknown default: return ("failed", "sms_failed")
    }
  }
  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    if let job = active, job.controller === presentationController.presentedViewController {
      if job.action == "wifiNetwork.join" { job.operation?.cancel() }
      finish(job, "cancelled")
    }
  }
}

protocol KeeDeviceExtension: AnyObject {
  static var actions: [String] { get }
  init(_ request: KeeDeviceRequest)
  func start()
  func cancel()
}

final class KeeDeviceRequest {
  private weak var service: KeeDeviceFacilities?
  private weak var job: KeeDeviceFacilities.Job?
  private(set) weak var host: UIViewController?
  let action: String
  let input: [String: Any]
  let bytes: Data
  let fileParts: [KeeIncomingFiles.File]
  private var approved: Bool
  let accountScope: String?
  let publicationRef: String?

  fileprivate init(_ service: KeeDeviceFacilities, _ job: KeeDeviceFacilities.Job, _ host: UIViewController) {
    self.service = service
    self.job = job
    self.host = host
    action = job.action
    input = service.locked { job.input }
    bytes = service.locked { job.bytes }
    fileParts = service.locked { job.fileParts }
    approved = job.approved
    accountScope = job.accountScope
    publicationRef = job.publicationRef
  }

  var alive: Bool {
    guard let job, let service else { return false }
    return service.locked { job.alive && job.result["status"] as? String == "pending" }
  }

  var dialer: KeeDeviceDialer.Gateway? {
    guard let job, let service else { return nil }
    return service.locked { service.permitsDialer(job) ? service.dialer : nil }
  }

  var carrierPermit: CarrierPermit? { job?.carrierPermit }

  func selectionOpened() {
    guard let service, let job, action == "access.select" else { return }
    service.locked { if alive { job.selectionOpened = true } }
  }

  // Claim admission and hand off to iOS under the same lease check.
  @MainActor func withWiFi(_ operation: (KeeDeviceWiFi.Gateway?) -> Void) {
    guard let service, let job else { return }
    service.locked {
      guard KeeDeviceWiFi.actions.contains(action), service.current(job), alive else { return }
      operation(service.wifiJoin)
    }
  }

  func present(_ controller: UIViewController) {
    guard let service, let job, alive else { return }
    guard let host, service.presenter() === host else { finish("failed", "foreground_required"); return }
    service.show(controller, job, host)
  }

  func confirm(_ title: String, _ review: KeeDeviceReview, _ proceed: @escaping () -> Void) {
    guard let service, let job, let host, alive else { return }
    // The host approved starting the action. A later decision about its actual output
    // (for example, sending a finished screen recording) still belongs to the person.
    if approved { approved = false; proceed(); return }
    service.confirm(job, host, title, review) { [weak self] in
      if self?.alive == true { proceed() }
    }
  }

  func finish(_ status: String, _ code: String? = nil) {
    guard let job, alive else { return }
    service?.finish(job, status, code)
  }

  func complete(_ data: [String: Any]) {
    guard let job, alive else { return }
    service?.completeData(job, ["status": "completed", "data": data])
  }

  func created(_ id: UUID) {
    guard let job, alive, action == "provider.publish", id.uuidString.lowercased() == publicationRef else { return }
    service?.completeData(job, ["status": "completed", "ref": id.uuidString.lowercased()])
  }

  func file(_ data: Data, _ mime: String, _ name: String) {
    guard let service, let job, alive else { return }
    let expected: String
    switch action {
    case "document.scan" where input["format"] as? String == "pdf": expected = "application/pdf"
    case "camera.capture":
      expected = input["kind"] as? String == "video" ? (name == "video.mp4" ? "video/mp4" : "video/quicktime") : "image/jpeg"
    case "screen.record": expected = "video/mp4"
    case "audio.record": expected = "audio/mp4"
    default: finish("failed", "invalid_request"); return
    }
    guard mime == expected, !data.isEmpty, data.count <= 16 * 1024 * 1024 else {
      finish("failed", action == "document.scan" ? "invalid_pdf" : "media_unavailable_or_too_large"); return
    }
    service.locked {
      guard job.alive else { return }
      job.bytes = data
      service.completeData(job, ["status": "completed", "mediaType": mime, "name": name, "sizeBytes": data.count])
    }
  }
}

protocol KeeDeviceExtension: AnyObject {
  static var actions: [String] { get }
  init(_ request: KeeDeviceRequest)
  func start()
  func cancel()
}

final class KeeDeviceRequest {
  private weak var service: KeeDeviceFacilities?
  private weak var job: KeeDeviceFacilities.Job?
  private(set) weak var host: UIViewController?
  let action: String
  let input: [String: Any]
  let bytes: Data
  let fileParts: [KeeIncomingFiles.File]
  private var approved: Bool
  let accountScope: String?
  let publicationRef: String?

  fileprivate init(_ service: KeeDeviceFacilities, _ job: KeeDeviceFacilities.Job, _ host: UIViewController) {
    self.service = service
    self.job = job
    self.host = host
    action = job.action
    input = service.locked { job.input }
    bytes = service.locked { job.bytes }
    fileParts = service.locked { job.fileParts }
    approved = job.approved
    accountScope = job.accountScope
    publicationRef = job.publicationRef
  }

  var alive: Bool {
    guard let job, let service else { return false }
    return service.locked { job.alive && job.result["status"] as? String == "pending" }
  }

  var dialer: KeeDeviceDialer.Gateway? {
    guard let job, let service else { return nil }
    return service.locked { service.permitsDialer(job) ? service.dialer : nil }
  }

  var carrierPermit: CarrierPermit? { job?.carrierPermit }

  func selectionOpened() {
    guard let service, let job, action == "access.select" else { return }
    service.locked { if alive { job.selectionOpened = true } }
  }

  // Claim admission and hand off to iOS under the same lease check.
  @MainActor func withWiFi(_ operation: (KeeDeviceWiFi.Gateway?) -> Void) {
    guard let service, let job else { return }
    service.locked {
      guard KeeDeviceWiFi.actions.contains(action), service.current(job), alive else { return }
      operation(service.wifiJoin)
    }
  }

  func present(_ controller: UIViewController) {
    guard let service, let job, alive else { return }
    guard let host, service.presenter() === host else { finish("failed", "foreground_required"); return }
    service.show(controller, job, host)
  }

  func confirm(_ title: String, _ review: KeeDeviceReview, _ proceed: @escaping () -> Void) {
    guard let service, let job, let host, alive else { return }
    // The host approved starting the action. A later decision about its actual output
    // (for example, sending a finished screen recording) still belongs to the person.
    if approved { approved = false; proceed(); return }
    service.confirm(job, host, title, review) { [weak self] in
      if self?.alive == true { proceed() }
    }
  }

  func finish(_ status: String, _ code: String? = nil) {
    guard let job, alive else { return }
    service?.finish(job, status, code)
  }

  func complete(_ data: [String: Any]) {
    guard let job, alive else { return }
    service?.completeData(job, ["status": "completed", "data": data])
  }

  func created(_ id: UUID) {
    guard let job, alive, action == "provider.publish", id.uuidString.lowercased() == publicationRef else { return }
    service?.completeData(job, ["status": "completed", "ref": id.uuidString.lowercased()])
  }

  func file(_ data: Data, _ mime: String, _ name: String) {
    guard let service, let job, alive else { return }
    let expected: String
    switch action {
    case "document.scan" where input["format"] as? String == "pdf": expected = "application/pdf"
    case "camera.capture":
      expected = input["kind"] as? String == "video" ? (name == "video.mp4" ? "video/mp4" : "video/quicktime") : "image/jpeg"
    case "screen.record": expected = "video/mp4"
    case "audio.record": expected = "audio/mp4"
    default: finish("failed", "invalid_request"); return
    }
    guard mime == expected, !data.isEmpty, data.count <= 16 * 1024 * 1024 else {
      finish("failed", action == "document.scan" ? "invalid_pdf" : "media_unavailable_or_too_large"); return
    }
    service.locked {
      guard job.alive else { return }
      job.bytes = data
      service.completeData(job, ["status": "completed", "mediaType": mime, "name": name, "sizeBytes": data.count])
    }
  }
}
