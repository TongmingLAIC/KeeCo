import Foundation
import CryptoKit
import UIKit
import AVFoundation
import AlarmKit
import Contacts
import CoreLocation
import CoreBluetooth
import CoreMotion
import EventKit
import Intents
import MediaPlayer
import Photos
import Speech
import UniformTypeIdentifiers
import UserNotifications

/// Bookmarks persist for one owner. Jobs retain one login, even when the same owner signs back in.
final class KeeDeviceFolders {
  static let actions = ["folder.grant", "folders.read", "folder.list", "folder.fetch", "folder.revoke"]
  private static let lock = NSLock()
  private static var now: Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
  let owner: String
  private var expires: Int64
  // The unscoped key has no proof of ownership. Never read or import it.
  private var key: String { "keeco.device.folders.v2." + owner }
  init(owner: String, until: Int64) { self.owner = owner; expires = until }

  private func locked<T>(_ block: () throws -> T) rethrows -> T {
    Self.lock.lock(); defer { Self.lock.unlock() }
    return try block()
  }
  var valid: Bool { locked { expires > Self.now } }
  func invalidate() { locked { expires = 0 } }
  func renew(_ until: Int64) -> Bool {
    locked {
      guard expires > Self.now, until > Self.now else { return false }
      expires = until
      return true
    }
  }
  private func stored() -> [String: [String: Any]] {
    guard expires > Self.now else { return [:] }
    return UserDefaults.standard.dictionary(forKey: key) as? [String: [String: Any]] ?? [:]
  }
  // A name or path may be reused for a different directory. Do not follow a replaced
  // root or resolve every old provider bookmark just to identify a repeat selection.
  private func identity(_ url: URL, pinned: Int32? = nil) throws -> String {
    var info = stat()
    guard lstat(url.path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR else { throw KeeDeviceData.Failure.invalid }
    if let pinned {
      var opened = stat()
      guard fstat(pinned, &opened) == 0, info.st_dev == opened.st_dev, info.st_ino == opened.st_ino
      else { throw KeeDeviceData.Failure.invalid }
    }
    let volume = (try? url.resourceValues(forKeys: [.volumeUUIDStringKey]).volumeUUIDString) ?? "dev-\(info.st_dev)"
    let created = info.st_birthtimespec
    return "\(volume)/\(info.st_ino)/\(created.tv_sec)/\(created.tv_nsec)"
  }
  func grant(_ url: URL) throws -> [String: Any] {
    guard valid, url.isFileURL else { throw KeeDeviceData.Failure.invalid }
    let access = url.startAccessingSecurityScopedResource()
    defer { if access { url.stopAccessingSecurityScopedResource() } }
    let identity = try identity(url)
    let bookmark = try url.bookmarkData(options: .minimalBookmark, includingResourceValuesForKeys: nil, relativeTo: nil)
    let name = KeeDeviceData.clip(url.lastPathComponent, 500)
    return try locked {
      var all = stored()
      let existing = all.first { $0.value["identity"] as? String == identity }?.key
      guard expires > Self.now, existing != nil || all.count < 50 else { throw KeeDeviceData.Failure.invalid }
      let ref = existing ?? UUID().uuidString.lowercased()
      all[ref] = ["name": name, "bookmark": bookmark, "identity": identity]
      UserDefaults.standard.set(all, forKey: key)
      return ["ref": ref, "name": name]
    }
  }
  func revoke(_ ref: String) throws {
    try locked {
      var all = stored()
      guard all.removeValue(forKey: ref) != nil, expires > Self.now else { throw KeeDeviceData.Failure.refused("folder_unavailable") }
      if all.isEmpty { UserDefaults.standard.removeObject(forKey: key) }
      else { UserDefaults.standard.set(all, forKey: key) }
    }
  }
  func list() -> [[String: Any]] {
    locked { stored() }.map { ["ref": $0.key, "name": $0.value["name"] as? String ?? ""] }.sorted { ($0["name"] as? String ?? "", $0["ref"] as? String ?? "") < ($1["name"] as? String ?? "", $1["ref"] as? String ?? "") }
  }
  func name(_ ref: String) -> String? { locked { stored()[ref]?["name"] as? String } }
  func containsAll(_ refs: [String]) -> Bool {
    locked {
      let all = stored()
      return refs.allSatisfy { all[$0] != nil }
    }
  }
  func open<T>(_ ref: String, _ path: String?, directory: Bool = false, editingIn selected: URL? = nil,
    _ body: (Int32, URL) throws -> T) throws -> T {
    let grant = locked { stored()[ref] }
    guard let bookmark = grant?["bookmark"] as? Data, let expected = grant?["identity"] as? String else { throw KeeDeviceData.Failure.invalid }
    var stale = false
    let root = try URL(resolvingBookmarkData: bookmark, options: [], relativeTo: nil, bookmarkDataIsStale: &stale)
    let access = root.startAccessingSecurityScopedResource()
    defer { if access { root.stopAccessingSecurityScopedResource() } }
    // On iPhone Foundation can shorten /private/var to /var, a symlink. Resolve only the
    // bookmarked root, then verify the opened directory against the original grant.
    guard root.isFileURL, let physical = Darwin.realpath(root.path, nil) else { throw KeeDeviceData.Failure.invalid }
    defer { free(physical) }
    let flags = O_RDONLY | O_CLOEXEC | O_NOFOLLOW_ANY | O_NONBLOCK
    let rootFD = Darwin.open(physical, flags | O_DIRECTORY)
    guard rootFD >= 0 else { throw KeeDeviceData.Failure.invalid }
    defer { close(rootFD) }
    guard try identity(root, pinned: rootFD) == expected else { throw KeeDeviceData.Failure.invalid }
    if stale && selected == nil {
      let updated = try root.bookmarkData(options: .minimalBookmark, includingResourceValuesForKeys: nil, relativeTo: nil)
      locked {
        var all = stored()
        if all[ref]?["bookmark"] as? Data == bookmark, expires > Self.now {
          all[ref] = ["bookmark": updated, "name": KeeDeviceData.clip(root.lastPathComponent, 500), "identity": expected]
          UserDefaults.standard.set(all, forKey: key)
        }
      }
    }
    var target = root
    var alias = root.standardizedFileURL
    for part in (path ?? "").split(separator: "/", omittingEmptySubsequences: false) where path != nil {
      guard !part.isEmpty, part != ".", part != "..", part.unicodeScalars.allSatisfy({ $0.value >= 32 && $0 != "\\" }) else { throw KeeDeviceData.Failure.invalid }
      target.appendPathComponent(String(part), isDirectory: false)
      alias.appendPathComponent(String(part), isDirectory: false)
    }
    guard name(ref) != nil else { throw KeeDeviceData.Failure.invalid }
    var error: NSError?, result: Result<T, Error>?
    func accessTarget(_ url: URL) {
      // A provider can move the item or wait for a download. Never reopen a coordinator
      // URL by absolute path or resolve links in a caller-supplied relative path.
      guard url.isFileURL, url.path == target.path || url.path == alias.path,
        (try? identity(root, pinned: rootFD)) == expected, name(ref) != nil else { return }
      let mode = flags | (directory || path == nil ? O_DIRECTORY : 0)
      let fd = Darwin.openat(rootFD, path ?? ".", mode)
      guard fd >= 0 else { return }
      defer { close(fd) }
      var before = stat()
      guard fstat(fd, &before) == 0 else { return }
      if let selected {
        guard directory, selected.isFileURL, (try? identity(selected, pinned: fd)) != nil else { return }
      }
      let value = Result { try body(fd, target) }
      let check = Darwin.openat(rootFD, path ?? ".", mode)
      guard check >= 0 else { return }
      defer { close(check) }
      var after = stat()
      guard fstat(check, &after) == 0, before.st_dev == after.st_dev, before.st_ino == after.st_ino else { return }
      result = value
    }
    let coordinator = NSFileCoordinator()
    if selected != nil {
      coordinator.coordinate(writingItemAt: target, options: [], error: &error, byAccessor: accessTarget)
    } else {
      coordinator.coordinate(readingItemAt: target, error: &error, byAccessor: accessTarget)
    }
    if let error { throw error }
    guard let result, try identity(root, pinned: rootFD) == expected, name(ref) != nil else { throw KeeDeviceData.Failure.invalid }
    return try result.get()
  }
}

/// System permission states. Reading one never shows a system prompt.
enum KeeDeviceAccess {
  static let permissions = [
    "calendar", "contacts", "photos", "reminders", "location", "notifications", "motion", "music", "home", "focus",
    "bluetooth", "camera", "microphone", "speech", "app-alarms"
  ]
  private final class Box<T> { var value: T? }
  static func summary(_ permission: String, state: String, onlyAdds: Bool = false, canRequestMinimum: Bool = false) -> [String: Any] {
    var result: [String: Any] = ["permission": permission, "state": state]
    if state == "limited" {
      if onlyAdds { result["limitedTo"] = "add" }
      else if KeeLimitedAccess.supports(permission) { result["canSelect"] = true }
    }
    if state == "not-determined", canRequestMinimum { result["canRequestMinimum"] = true }
    return result
  }
  static func snapshot(_ permission: String, location: CLLocationManager?) -> [String: Any] {
    if let access = KeeAddAccess.current(permission) { return access.summary }
    return summary(permission, state: state(permission, location: location))
  }
  static func notificationState(_ status: UNAuthorizationStatus?) -> String {
    switch status {
    case .authorized: return "granted"
    case .provisional, .ephemeral: return "limited"
    case .notDetermined: return "not-determined"
    case .denied: return "denied"
    default: return "unavailable"
    }
  }
  /// `location` is read on the main thread by the caller: a location manager belongs to a run loop.
  static func state(_ permission: String, location: CLLocationManager?) -> String {
    switch permission {
    case "camera", "microphone":
      let type: AVMediaType = permission == "camera" ? .video : .audio
      guard AVCaptureDevice.default(for: type) != nil else { return "unavailable" }
      switch AVCaptureDevice.authorizationStatus(for: type) {
      case .authorized: return "granted"
      case .notDetermined: return "not-determined"
      case .denied: return "denied"
      default: return "unavailable"
      }
    case "speech":
      switch SFSpeechRecognizer.authorizationStatus() {
      case .authorized: return "granted"
      case .notDetermined: return "not-determined"
      case .denied: return "denied"
      default: return "unavailable"
      }
    case "app-alarms":
      guard #available(iOS 26.0, *) else { return "unavailable" }
      switch AlarmManager.shared.authorizationState {
      case .authorized: return "granted"
      case .notDetermined: return "unavailable"
      case .denied: return "denied"
      @unknown default: return "unavailable"
      }
    case "calendar", "photos":
      return KeeAddAccess.current(permission)?.state ?? "unavailable"
    case "reminders":
      let status = EKEventStore.authorizationStatus(for: .reminder)
      if status == .restricted { return "unavailable" }
      if #available(iOS 17.0, *) {
        if status == .fullAccess { return "granted" }
        if status == .writeOnly { return "limited" }
      } else if status == .authorized { return "granted" }
      return status == .notDetermined ? "not-determined" : "denied"
    case "contacts":
      let status = CNContactStore.authorizationStatus(for: .contacts)
      if status == .restricted { return "unavailable" }
      if status == .authorized { return "granted" }
      if #available(iOS 18.0, *), status == .limited { return "limited" }
      return status == .notDetermined ? "not-determined" : "denied"
    case "location":
      guard let location else { return "unavailable" }
      let status = location.authorizationStatus
      if status == .authorizedWhenInUse || status == .authorizedAlways { return location.accuracyAuthorization == .reducedAccuracy ? "limited" : "granted" }
      return status == .notDetermined ? "not-determined" : "denied"
    case "notifications":
      let status = Box<UNAuthorizationStatus>(), done = DispatchSemaphore(value: 0)
      UNUserNotificationCenter.current().getNotificationSettings { status.value = $0.authorizationStatus; done.signal() }
      return notificationState(done.wait(timeout: .now() + 2) == .success ? status.value : nil)
    case "motion":
      guard CMPedometer.isStepCountingAvailable() else { return "unavailable" }
      let status = CMPedometer.authorizationStatus()
      return status == .authorized ? "granted" : status == .notDetermined ? "not-determined" : "denied"
    case "bluetooth":
      guard KeeDeviceTools.actions.contains("bluetooth.pick") else { return "unavailable" }
      switch CBManager.authorization {
      case .allowedAlways: return "granted"
      case .notDetermined: return "not-determined"
      case .denied: return "denied"
      default: return "unavailable"
      }
    case "music":
      let status = MPMediaLibrary.authorizationStatus()
      if status == .restricted { return "unavailable" }
      return status == .authorized ? "granted" : status == .notDetermined ? "not-determined" : "denied"
    case "home": return KeeHomes.shared.state
    case "focus":
      guard KeeDeviceBuild.production != nil else { return "unavailable" }
      switch INFocusStatusCenter.default.authorizationStatus {
      case .authorized: return "granted"
      case .notDetermined: return "not-determined"
      case .restricted: return "unavailable"
      default: return "denied"
      }
    default: return "unavailable"
    }
  }
}

/// Steps, the music library, granted folders, the few readable settings and permission states.
/// Create on the main thread.
final class KeeDeviceLibrary: NSObject, KeeDeviceOperation, CLLocationManagerDelegate, CBCentralManagerDelegate {
  typealias Access = KeeDeviceData.Access
  typealias Failure = KeeDeviceData.Failure
  private final class Box<T> { var value: T? }
  static let actions = ["steps.read", "music.read", "music.status", "music.control", "settings.read", "settings.set", "access.read", "access.request"] + KeeDeviceFolders.actions
  private static let paged: Set<String> = ["music.read", "folders.read", "folder.list"]
  private static let catalogue: Set<String> = ["display.brightness", "display.dark-mode", "sound.volume.media",
    "focus.do-not-disturb", "power.battery-saver"]

  let action: String
  private let limit: Int
  private let offset: Int
  private let start: Date?
  private let end: Date?
  private let query: String?
  let playback: KeeMusicPlayback?
  private let folders: KeeDeviceFolders?
  private let previewOnly: Bool
  private let fileMode: String?
  private(set) var fileDigest: String?
  private(set) var writable = false
  private let replacement: (expected: String, data: Data)?
  var replacesFile: Bool { replacement != nil }
  private let ref: String?
  private let path: String?
  private let keys: [String]
  private let value: Int?
  let permission: String?
  private let pedometer = CMPedometer()
  private var locations: CLLocationManager?
  private var bluetooth: CBCentralManager?
  private var granted: ((Bool) -> Void)?

  init(_ action: String, _ input: [String: Any], folders: KeeDeviceFolders? = nil) throws {
    guard KeeDeviceLibrary.actions.contains(action) else { throw Failure.invalid }
    if KeeDeviceFolders.actions.contains(action) {
      guard folders?.valid == true else { throw Failure.refused("folder_session_expired") }
    }
    self.folders = folders
    previewOnly = ["folder.list", "folder.fetch"].contains(action) && input["preview"] as? Bool == true
    if let request = input["file"] {
      guard action == "folder.fetch", !previewOnly, let file = request as? [String: Any],
        let mode = file["mode"] as? String else { throw Failure.invalid }
      fileMode = mode
      if mode == "replace" {
        guard file.count == 3, let digest = file["expectedDigest"] as? String, digest.utf8.count == 64,
          digest.allSatisfy({ $0.isHexDigit && !$0.isUppercase }), let encoded = file["data"] as? String,
          let bytes = Data(base64Encoded: encoded), bytes.count <= 65536, !bytes.contains(0),
          String(data: bytes, encoding: .utf8) != nil else { throw Failure.invalid }
        replacement = (digest, bytes)
      } else {
        guard mode == "read", file.count == 1 else { throw Failure.invalid }
        replacement = nil
      }
    } else {
      fileMode = nil
      replacement = nil
    }
    var limit = 1, offset = 0
    if KeeDeviceLibrary.paged.contains(action) {
      guard let value = input["limit"] as? Int, (1...100).contains(value) else { throw Failure.invalid }
      limit = value
      if let cursor = input["cursor"] as? String {
        guard cursor.count <= 9, let value = Int(cursor), value > 0 else { throw Failure.invalid }
        offset = value
      }
    }
    self.action = action; self.limit = limit; self.offset = offset
    let startMs = input["startMs"] as? Double, endMs = input["endMs"] as? Double
    start = startMs.map { Date(timeIntervalSince1970: $0 / 1000) }; end = endMs.map { Date(timeIntervalSince1970: $0 / 1000) }
    query = input["query"] as? String
    playback = action == "music.status" || action == "music.control" ? try KeeMusicPlayback(action, input) : nil
    ref = input["ref"] as? String
    path = input["path"] as? String
    keys = action == "settings.set" ? [input["key"] as? String ?? ""] : input["keys"] as? [String] ?? []
    value = input["value"] as? Int
    permission = input["permission"] as? String
    switch action {
    case "steps.read":
      guard let startMs, let endMs, startMs >= 0, endMs <= 4102444800000, endMs > startMs, endMs - startMs <= 7 * 86400000 else { throw Failure.invalid }
    case "music.read": if let query { guard !query.isEmpty, query.utf16.count <= 200 else { throw Failure.invalid } }
    case "folder.list", "folder.fetch", "folder.revoke":
      guard let ref, !ref.isEmpty, ref.utf16.count <= 512, (path?.utf16.count ?? 1) <= 1024, action != "folder.fetch" || path != nil else { throw Failure.invalid }
    case "settings.read": guard (1...13).contains(keys.count), keys.allSatisfy(KeeDeviceLibrary.catalogue.contains) else { throw Failure.invalid }
    case "settings.set":
      guard KeeDeviceLibrary.catalogue.contains(keys[0]) else { throw Failure.invalid }
      // The system gives an app no way to change anything else here.
      guard keys[0] == "display.brightness" else { throw Failure.refused("settings_panel_required") }
      // JSON true and false bridge to 1 and 0; only a number is a brightness.
      guard let value, (0...100).contains(value), let number = input["value"] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { throw Failure.invalid }
    case "access.request": guard let permission, KeeDeviceAccess.permissions.contains(permission) else { throw Failure.invalid }
    default: break
    }
    super.init()
    if action == "access.read" || permission == "location" {
      let manager = CLLocationManager(); manager.delegate = self
      locations = manager
    }
  }

  var confirms: Bool {
    !previewOnly && fileMode != "read" &&
      !["folders.read", "folder.revoke", "settings.read", "access.read", "access.request", "folder.grant"].contains(action)
  }
  var title: String {
    switch action {
    case "steps.read": return "读取步数"
    case "music.read": return "读取音乐库"
    case "music.status": return "查看音乐播放状态"
    case "music.control": return "控制音乐播放"
    case "folder.list": return "列出文件夹内容"
    case "folder.fetch":
      if replacesFile { return "替换原文件" }
      if fileMode == "read" { return "读取原文件" }
      return previewOnly ? "预览文件夹里的图片" : "取用文件夹里的文件"
    case "settings.set": return "修改系统设置"
    default: return ""
    }
  }
  var subject: String { action == "steps.read" ? "运动与健身" : "媒体与 Apple Music" }
  var review: KeeDeviceReview {
    let format = KeeDeviceData.reviewDate()
    switch action {
    case "steps.read":
      let range = (start.map { format.string(from: $0) } ?? "") + " — " + (end.map { format.string(from: $0) } ?? "")
      return .init(range, symbol: "figure.walk", action: "允许一次", fields: [("可见信息", "步数、步行距离和爬楼层数")])
    case "music.read":
      return .query(query.map { "标题、歌手或专辑包含“\($0)”的歌曲" } ?? "音乐库里的全部歌曲", symbol: "music.note",
        fields: [("可见信息", "标题、歌手、专辑、时长、播放次数和上次播放时间")])
    case "music.status":
      return .init("", symbol: "music.note", action: "允许一次", fields: [("查询范围", "系统“音乐”播放状态")],
        hint: "只返回播放状态，不读取歌曲名称、歌手或曲目标识。", source: KeeDeviceReview.thisDevice)
    case "music.control":
      guard access == .granted, let command = playback?.command, let name = playback?.reviewed?.name else {
        return .init("允许访问音乐后，再确认曲目。", symbol: "music.note", action: "继续")
      }
      return command.review(song: name, selected: ref != nil)
    case "folder.list":
      return .query(located ?? "", symbol: "folder", fields: [("可见信息", "名称、类型、大小和修改时间"), ("文件内容", "添加为附件时另行确认")])
    case "folder.fetch":
      if let replacement {
        return .init(located ?? "", symbol: "doc", action: "选择所在文件夹",
          fields: [("写入内容", "\(replacement.data.count) 字节")],
          hint: "请重新选择这个文件所在的文件夹，授权本次替换。原内容会被覆盖，不保留写入权限。", source: "系统文件")
      }
      if fileMode == "read" {
        return .init(located ?? "", symbol: "doc", action: "查看原文件",
          hint: "仅在本机查看，不添加为附件，也不发送给模型。", source: "系统文件")
      }
      if previewOnly {
        return .init(located ?? "", symbol: "photo", action: "在会话中预览",
          hint: "仅在本机显示，不添加为附件，也不发送给模型。", source: KeeDeviceReview.thisDevice)
      }
      return .init(located ?? "", symbol: "doc", action: "添加文件", hint: "文件将作为附件发送到当前会话。")
    default:
      return .init("屏幕亮度", symbol: "sun.max", action: "调整亮度", fields: [("亮度", "\(brightness())% → \(value ?? 0)%")])
    }
  }
  private var located: String? {
    guard let ref, let folder = folders?.name(ref), reviewable(folder, ref) else { return nil }
    guard let path else { return folder }
    guard path.components(separatedBy: "/").allSatisfy({ reviewable($0, ref) }) else { return nil }
    return folder + "/" + path
  }
  // Real file names can include a UUID. Show the exact path, but never use an
  // opaque identifier or a control character to stand in for a reviewable name.
  private func reviewable(_ name: String, _ ref: String) -> Bool {
    guard name != ".", name != "..", !name.contains("/"), !name.contains("\\"),
      name.rangeOfCharacter(from: .controlCharacters.union(.newlines)) == nil,
      name.range(of: ref, options: .caseInsensitive) == nil else { return false }
    if KeeDeviceData.reviewName(name, id: ref) != nil { return true }
    let stem = (name as NSString).deletingPathExtension
    let readable = stem.replacingOccurrences(of: "(?i)[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{32,64}", with: "", options: .regularExpression)
    return readable.rangeOfCharacter(from: .alphanumerics) != nil
  }
  var identifies: Bool { action == "music.control" }
  var available: Bool {
    switch action {
    case "steps.read": return CMPedometer.isStepCountingAvailable()
    case "music.control": return access != .granted || playback?.reviewed != nil
    case "folder.list", "folder.fetch": return located != nil
    case "folder.revoke": return ref.flatMap { folders?.name($0) } != nil
    default: return true
    }
  }

  var state: String { KeeDeviceAccess.state(permission ?? "", location: locations) }
  var access: Access {
    let state: String
    switch action {
    case "steps.read": state = KeeDeviceAccess.state("motion", location: nil)
    case "music.read", "music.control", "music.status": state = KeeDeviceAccess.state("music", location: nil)
    case "access.request": state = self.state
    default: return .granted
    }
    return state == "granted" || state == "limited" ? .granted : state == "not-determined" ? .undetermined : .refused
  }

  func requestAccess(_ completion: @escaping (Bool) -> Void) {
    switch action == "steps.read" ? "motion" : action.hasPrefix("music.") ? "music" : permission ?? "" {
    case "camera", "microphone":
      AVCaptureDevice.requestAccess(for: permission == "camera" ? .video : .audio, completionHandler: completion)
    case "speech": SFSpeechRecognizer.requestAuthorization { completion($0 == .authorized) }
    case "motion":
      // Core Motion asks on the first query.
      pedometer.queryPedometerData(from: Date().addingTimeInterval(-60), to: Date()) { _, _ in completion(CMPedometer.authorizationStatus() == .authorized) }
    case "bluetooth":
      guard KeeDeviceTools.actions.contains("bluetooth.pick") else { completion(false); return }
      granted = completion
      bluetooth = CBCentralManager(delegate: self, queue: .main, options: [CBCentralManagerOptionShowPowerAlertKey: false])
    case "music": MPMediaLibrary.requestAuthorization { completion($0 == .authorized) }
    case "calendar":
      if #available(iOS 17.0, *) { KeeDeviceData.events.requestFullAccessToEvents { allowed, _ in completion(allowed) } }
      else { KeeDeviceData.events.requestAccess(to: .event) { allowed, _ in completion(allowed) } }
    case "reminders":
      if #available(iOS 17.0, *) { KeeDeviceData.events.requestFullAccessToReminders { allowed, _ in completion(allowed) } }
      else { KeeDeviceData.events.requestAccess(to: .reminder) { allowed, _ in completion(allowed) } }
    case "contacts": CNContactStore().requestAccess(for: .contacts) { _, error in
      completion(error == nil && KeeDeviceData.contactAccess(CNContactStore.authorizationStatus(for: .contacts)) == .granted)
    }
    case "photos": PHPhotoLibrary.requestAuthorization(for: .readWrite) { completion($0 == .authorized || $0 == .limited) }
    case "location": DispatchQueue.main.async { self.granted = completion; self.locations?.requestWhenInUseAuthorization() }
    case "notifications": UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { allowed, _ in completion(allowed) }
    case "home": DispatchQueue.main.async { KeeHomes.shared.ready(ask: true) { completion(KeeHomes.shared.state == "granted") } }
    case "focus":
      guard KeeDeviceBuild.production != nil else { completion(false); return }
      INFocusStatusCenter.default.requestAuthorization { completion($0 == .authorized) }
    default: completion(false)
    }
  }
  func prepare(_ then: @escaping (String?) -> Void) {
    if action == "music.control", access == .granted, let playback {
      Task { @MainActor in then(await playback.prepare()) }
      return
    }
    guard action == "access.read" || permission == "home" else { then(nil); return }
    KeeHomes.shared.ready(ask: false) { then(nil) }
  }
  func centralManagerDidUpdateState(_ central: CBCentralManager) {
    guard central === bluetooth, let granted, CBManager.authorization != .notDetermined else { return }
    self.granted = nil
    central.delegate = nil
    bluetooth = nil
    granted(CBManager.authorization == .allowedAlways)
  }

  func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
    guard manager.authorizationStatus != .notDetermined, let granted else { return }
    self.granted = nil
    granted(manager.authorizationStatus == .authorizedWhenInUse || manager.authorizationStatus == .authorizedAlways)
  }

  func perform() throws -> [String: Any] {
    switch action {
    case "steps.read": return ["data": try steps()]
    case "music.read": return try page(try songs())
    case "folders.read":
      guard let folders, folders.valid else { throw Failure.refused("folder_session_expired") }
      return try page(folders.list())
    case "folder.list": return try page(try entries())
    case "folder.revoke":
      guard let ref, let folders else { throw Failure.invalid }
      try folders.revoke(ref); return [:]
    case "settings.read": return ["data": ["settings": keys.map(setting)]]
    case "settings.set":
      guard let value else { throw Failure.invalid }
      let previous = brightness()
      DispatchQueue.main.sync { UIScreen.main.brightness = CGFloat(value) / 100 }
      return ["data": ["key": keys[0], "previous": previous, "current": brightness()]]
    case "access.read":
      return ["data": ["access": KeeDeviceAccess.permissions.map { KeeDeviceAccess.snapshot($0, location: locations) }]]
    case "access.request":
      guard let permission else { throw Failure.invalid }
      return ["data": ["permission": permission, "state": state]]
    default: throw Failure.invalid
    }
  }

  private func page(_ all: [[String: Any]]) throws -> [String: Any] {
    guard offset <= all.count else { throw Failure.invalid }
    var result: [String: Any] = ["records": Array(all[offset..<min(offset + limit, all.count)])]
    if offset + limit < all.count { result["cursor"] = String(offset + limit) }
    return result
  }

  private func steps() throws -> [String: Any] {
    guard let start, let end, access == .granted else { throw Failure.invalid }
    let found = Box<CMPedometerData>(), done = DispatchSemaphore(value: 0)
    pedometer.queryPedometerData(from: start, to: end) { data, _ in found.value = data; done.signal() }
    guard done.wait(timeout: .now() + 20) == .success, let data = found.value else { throw Failure.invalid }
    var result: [String: Any] = ["steps": min(10_000_000, max(0, data.numberOfSteps.intValue)), "startAt": KeeDeviceSystem.stamp(start), "endAt": KeeDeviceSystem.stamp(end)]
    if let distance = data.distance?.doubleValue, distance >= 0 { result["distanceMeters"] = min(100_000_000, distance.rounded()) }
    if let floors = data.floorsAscended?.intValue, floors >= 0 { result["floorsAscended"] = min(100_000, floors) }
    return result
  }

  private func songs() throws -> [[String: Any]] {
    guard access == .granted else { throw Failure.invalid }
    let needle = query?.lowercased()
    return (MPMediaQuery.songs().items ?? []).filter { item in
      guard item.persistentID != 0 else { return false }
      guard let needle else { return true }
      return [item.title, item.artist, item.albumTitle].contains { $0?.lowercased().contains(needle) == true }
    }.sorted { ($0.title ?? "", $0.persistentID) < ($1.title ?? "", $1.persistentID) }.prefix(offset + limit + 1).map { item in
      var record: [String: Any] = [
        "ref": String(item.persistentID), "title": KeeDeviceData.clip(item.title, 500), "artist": KeeDeviceData.clip(item.artist, 500),
        "album": KeeDeviceData.clip(item.albumTitle, 500), "durationSeconds": min(864000, max(0, Int(item.playbackDuration.rounded()))), "playCount": max(0, item.playCount)
      ]
      if let played = item.lastPlayedDate, played.timeIntervalSince1970 >= 0, played.timeIntervalSince1970 <= 4102444800 { record["lastPlayedAt"] = KeeDeviceSystem.stamp(played) }
      return record
    }
  }

  private func entries() throws -> [[String: Any]] {
    guard let ref, let folders else { throw Failure.invalid }
    return try folders.open(ref, path, directory: true) { directory, _ in
      // closedir owns its descriptor. The coordinator retains the original for revalidation.
      let fd = fcntl(directory, F_DUPFD_CLOEXEC, 0)
      guard fd >= 0 else { throw Failure.invalid }
      guard let stream = fdopendir(fd) else { Darwin.close(fd); throw Failure.invalid }
      defer { closedir(stream) }
      var records = [[String: Any]]()
      while true {
        errno = 0
        guard let entry = readdir(stream) else {
          guard errno == 0 else { throw Failure.invalid }
          break
        }
        let count = Int(entry.pointee.d_namlen)
        guard let name = withUnsafeBytes(of: entry.pointee.d_name, { String(bytes: $0.prefix(count), encoding: .utf8) }),
          !name.hasPrefix("."), name.utf16.count <= 255, name.unicodeScalars.allSatisfy({ $0.value >= 32 && $0 != "\\" }) else { continue }
        let relative = (path.map { $0 + "/" } ?? "") + name
        var info = stat()
        guard relative.utf16.count <= 1024, fstatat(fd, name, &info, AT_SYMLINK_NOFOLLOW) == 0,
          info.st_flags & UInt32(UF_HIDDEN) == 0 else { continue }
        let kind = info.st_mode & S_IFMT
        guard kind == S_IFREG || kind == S_IFDIR else { continue }
        var record: [String: Any] = ["name": name, "path": relative, "kind": kind == S_IFDIR ? "folder" : "file"]
        if kind == S_IFREG { record["sizeBytes"] = Int(info.st_size) }
        let modified = Double(info.st_mtimespec.tv_sec) + Double(info.st_mtimespec.tv_nsec) / 1e9
        if (0...4102444800).contains(modified) { record["modifiedAt"] = KeeDeviceSystem.stamp(Date(timeIntervalSince1970: modified)) }
        records.append(record)
      }
      return records.sorted { ($0["name"] as? String ?? "") < ($1["name"] as? String ?? "") }
    }
  }

  /// Blocking. One regular file under the granted folder, refused when it is larger than the limit.
  func file(_ limit: Int) throws -> (Data, String, String) {
    guard let ref, let path, let folders, !replacesFile else { throw Failure.invalid }
    return try folders.open(ref, path) { fd, file in
      let type = UTType(filenameExtension: file.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
      if self.previewOnly && !["image/png", "image/jpeg", "image/gif", "image/webp", "image/heic", "image/heif"].contains(type) {
        throw Failure.refused("file_unavailable_or_too_large")
      }
      let (info, bytes) = try snapshot(fd, limit)
      if fileMode == "read" {
        fileDigest = version(info, bytes)
        writable = editable(info, bytes)
      } else if bytes.isEmpty { throw Failure.refused("file_unavailable_or_too_large") }
      return (bytes, type, KeeDeviceData.clip(file.lastPathComponent, 180))
    }
  }

  private func snapshot(_ fd: Int32, _ limit: Int) throws -> (stat, Data) {
    var info = stat(), after = stat()
    guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_size >= 0,
      info.st_size <= limit, lseek(fd, 0, SEEK_SET) == 0 else { throw Failure.refused("file_unavailable_or_too_large") }
    let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: false)
    let bytes = try handle.read(upToCount: Int(info.st_size) + 1) ?? Data()
    guard bytes.count == info.st_size, fstat(fd, &after) == 0, after.st_size == info.st_size,
      after.st_mtimespec.tv_sec == info.st_mtimespec.tv_sec, after.st_mtimespec.tv_nsec == info.st_mtimespec.tv_nsec
    else { throw Failure.refused("target_changed") }
    return (info, bytes)
  }

  private func version(_ info: stat, _ bytes: Data) -> String {
    let birth = info.st_birthtimespec, modified = info.st_mtimespec
    var hash = SHA256()
    hash.update(data: Data("\(ref ?? "")/\(path ?? "")\0\(info.st_dev)/\(info.st_ino)/\(birth.tv_sec)/\(birth.tv_nsec)/\(modified.tv_sec)/\(modified.tv_nsec)\0".utf8))
    hash.update(data: bytes)
    return hash.finalize().map { String(format: "%02x", $0) }.joined()
  }

  private func editable(_ info: stat, _ bytes: Data) -> Bool {
    info.st_nlink == 1 && info.st_mode & 0o200 != 0 && info.st_mode & 0o111 == 0 &&
      bytes.count <= 65536 && !bytes.contains(0) && String(data: bytes, encoding: .utf8) != nil
  }

  /// Only the freshly selected parent authorizes a write. The stored grant pins the original location.
  func replace(in selected: URL, commit: (_ change: () throws -> Void) throws -> Void) throws -> String {
    guard let ref, let path, let folders, let replacement, selected.isFileURL else { throw Failure.invalid }
    let parts = path.components(separatedBy: "/")
    guard let leaf = parts.last, reviewable(leaf, ref) else { throw Failure.invalid }
    let parent = parts.count == 1 ? nil : parts.dropLast().joined(separator: "/")
    return try folders.open(ref, parent, directory: true, editingIn: selected) { directory, _ in
      let flags = O_RDWR | O_CLOEXEC | O_NOFOLLOW_ANY | O_NONBLOCK
      let old = openat(directory, leaf, flags)
      guard old >= 0 else { throw Failure.refused(errno == ENOENT || errno == ELOOP ? "target_changed" : "folder_unavailable") }
      defer { close(old) }
      guard flock(old, LOCK_EX | LOCK_NB) == 0 else { throw Failure.refused("target_changed") }
      let (original, bytes) = try snapshot(old, 65536)
      guard editable(original, bytes), version(original, bytes) == replacement.expected else { throw Failure.refused("target_changed") }
      let temp = ".keeco-\(UUID().uuidString).tmp"
      let next = openat(directory, temp, flags | O_CREAT | O_EXCL, 0o600)
      guard next >= 0 else { throw Failure.refused("folder_unavailable") }
      defer { close(next) }
      func matches(_ name: String, _ descriptor: Int32) -> Bool {
        var pinned = stat(), live = stat()
        return fstat(descriptor, &pinned) == 0 && fstatat(directory, name, &live, AT_SYMLINK_NOFOLLOW) == 0 &&
          live.st_mode & S_IFMT == S_IFREG && live.st_nlink == 1 && live.st_dev == pinned.st_dev && live.st_ino == pinned.st_ino
      }
      defer { if matches(temp, next) { unlinkat(directory, temp, 0) } }
      let writer = FileHandle(fileDescriptor: next, closeOnDealloc: false)
      try writer.write(contentsOf: replacement.data)
      guard fchmod(next, original.st_mode & 0o777) == 0 else { throw Failure.refused("folder_unavailable") }
      try writer.synchronize()
      let (newInfo, newBytes) = try snapshot(next, 65536)
      guard newBytes == replacement.data else { throw Failure.refused("folder_unavailable") }
      try commit {
        let (checked, current) = try snapshot(old, 65536)
        var pinned = stat(), live = stat()
        guard folders.name(ref) != nil, fstat(directory, &pinned) == 0, lstat(selected.path, &live) == 0,
          pinned.st_dev == live.st_dev, pinned.st_ino == live.st_ino, matches(leaf, old), matches(temp, next),
          version(checked, current) == replacement.expected else { throw Failure.refused("target_changed") }
        guard renameatx_np(directory, temp, directory, leaf, UInt32(RENAME_SWAP)) == 0
        else { throw Failure.refused("folder_unavailable") }
        guard matches(leaf, next), matches(temp, old), unlinkat(directory, temp, 0) == 0 else {
          if matches(leaf, next) { _ = renameatx_np(directory, temp, directory, leaf, UInt32(RENAME_SWAP)) }
          throw Failure.refused("write_unverified")
        }
      }
      return version(newInfo, newBytes)
    }
  }

  private func brightness() -> Int {
    var value = 0
    let read = { value = min(100, max(0, Int((UIScreen.main.brightness * 100).rounded()))) }
    if Thread.isMainThread { read() } else { DispatchQueue.main.sync(execute: read) }
    return value
  }
  private func setting(_ key: String) -> [String: Any] {
    switch key {
    case "display.brightness": return ["key": key, "value": brightness()]
    case "display.dark-mode":
      var dark = false
      DispatchQueue.main.sync { dark = UIScreen.main.traitCollection.userInterfaceStyle == .dark }
      return ["key": key, "value": dark]
    case "sound.volume.media": return ["key": key, "value": min(100, max(0, Int((AVAudioSession.sharedInstance().outputVolume * 100).rounded())))]
    case "power.battery-saver": return ["key": key, "value": ProcessInfo.processInfo.isLowPowerModeEnabled]
    case "focus.do-not-disturb":
      guard KeeDeviceBuild.production != nil else { return ["key": key] }
      let center = INFocusStatusCenter.default
      guard center.authorizationStatus == .authorized, let focused = center.focusStatus.isFocused else { return ["key": key] }
      return ["key": key, "value": focused]
    default: return ["key": key]
    }
  }
}
