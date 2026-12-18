import Foundation
import UIKit
import AVFoundation
import Contacts
import CoreLocation
import CoreBluetooth
import CoreMotion
import EventKit
import Intents
import MediaPlayer
import Photos
import UniformTypeIdentifiers
import UserNotifications

/// Folders the person picked in the system picker. A bookmark is the whole grant: nothing outside
/// a granted folder is ever opened, and removing the entry ends the access.
enum KeeDeviceFolders {
  private static let key = "keeco.device.folders"
  private static let lock = NSLock()
  private static func stored() -> [String: [String: Any]] { UserDefaults.standard.dictionary(forKey: key) as? [String: [String: Any]] ?? [:] }
  static func grant(_ url: URL) throws -> [String: Any] {
    let access = url.startAccessingSecurityScopedResource()
    defer { if access { url.stopAccessingSecurityScopedResource() } }
    guard (try url.resourceValues(forKeys: [.isDirectoryKey])).isDirectory == true else { throw KeeDeviceData.Failure.invalid }
    let bookmark = try url.bookmarkData(options: .minimalBookmark, includingResourceValuesForKeys: nil, relativeTo: nil)
    let ref = UUID().uuidString.lowercased(), name = KeeDeviceData.clip(url.lastPathComponent, 500)
    lock.lock(); defer { lock.unlock() }
    var all = stored()
    guard all.count < 50 else { throw KeeDeviceData.Failure.invalid }
    all[ref] = ["name": name, "bookmark": bookmark]
    UserDefaults.standard.set(all, forKey: key)
    return ["ref": ref, "name": name]
  }
  static func revoke(_ ref: String) {
    lock.lock(); defer { lock.unlock() }
    var all = stored(); all.removeValue(forKey: ref)
    UserDefaults.standard.set(all, forKey: key)
  }
  static func list() -> [[String: Any]] {
    lock.lock(); defer { lock.unlock() }
    return stored().map { ["ref": $0.key, "name": $0.value["name"] as? String ?? ""] }.sorted { ($0["name"] as? String ?? "", $0["ref"] as? String ?? "") < ($1["name"] as? String ?? "", $1["ref"] as? String ?? "") }
  }
  static func name(_ ref: String) -> String? { lock.lock(); defer { lock.unlock() }; return stored()[ref]?["name"] as? String }
  /// Runs `body` with the granted folder and the item `path` names under it. Symbolic links are
  /// resolved first, so a link inside the folder cannot lead out of it.
  static func open<T>(_ ref: String, _ path: String?, _ body: (URL, URL) throws -> T) throws -> T {
    lock.lock(); let bookmark = stored()[ref]?["bookmark"] as? Data; lock.unlock()
    guard let bookmark else { throw KeeDeviceData.Failure.invalid }
    var stale = false
    let root = try URL(resolvingBookmarkData: bookmark, options: [], relativeTo: nil, bookmarkDataIsStale: &stale)
    let access = root.startAccessingSecurityScopedResource()
    defer { if access { root.stopAccessingSecurityScopedResource() } }
    if stale {
      let updated = try root.bookmarkData(options: .minimalBookmark, includingResourceValuesForKeys: nil, relativeTo: nil)
      lock.lock(); defer { lock.unlock() }
      var all = stored()
      if all[ref]?["bookmark"] as? Data == bookmark {
        all[ref] = ["bookmark": updated, "name": KeeDeviceData.clip(root.lastPathComponent, 500)]
        UserDefaults.standard.set(all, forKey: key)
      }
    }
    let base = root.resolvingSymlinksInPath().standardizedFileURL
    var target = base
    for part in (path ?? "").split(separator: "/", omittingEmptySubsequences: false) where path != nil {
      guard !part.isEmpty, part != ".", part != ".." else { throw KeeDeviceData.Failure.invalid }
      target.appendPathComponent(String(part))
    }
    target = target.resolvingSymlinksInPath().standardizedFileURL
    guard target.path == base.path || target.path.hasPrefix(base.path.hasSuffix("/") ? base.path : base.path + "/") else { throw KeeDeviceData.Failure.invalid }
    var error: NSError?, result: Result<T, Error>?
    NSFileCoordinator().coordinate(readingItemAt: target, error: &error) { url in
      // A file provider may move the item or wait for a download while the grant is revoked.
      guard url.resolvingSymlinksInPath().standardizedFileURL.path == target.path, name(ref) != nil else { return }
      result = Result { try body(base, url) }
    }
    if let error { throw error }
    guard let result, name(ref) != nil else { throw KeeDeviceData.Failure.invalid }
    return try result.get()
  }
}

/// System permission states. Reading one never shows a system prompt.
enum KeeDeviceAccess {
  static let permissions = ["calendar", "contacts", "photos", "reminders", "location", "notifications", "motion", "music", "home", "focus", "bluetooth"]
  private final class Box<T> { var value: T? }
  /// `location` is read on the main thread by the caller: a location manager belongs to a run loop.
  static func state(_ permission: String, location: CLLocationManager?) -> String {
    switch permission {
    case "calendar", "reminders":
      let status = EKEventStore.authorizationStatus(for: permission == "calendar" ? .event : .reminder)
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
    case "photos":
      let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
      if status == .restricted { return "unavailable" }
      return status == .authorized ? "granted" : status == .limited ? "limited" : status == .notDetermined ? "not-determined" : "denied"
    case "location":
      guard let location else { return "unavailable" }
      let status = location.authorizationStatus
      if status == .authorizedWhenInUse || status == .authorizedAlways { return location.accuracyAuthorization == .reducedAccuracy ? "limited" : "granted" }
      return status == .notDetermined ? "not-determined" : "denied"
    case "notifications":
      let status = Box<UNAuthorizationStatus>(), done = DispatchSemaphore(value: 0)
      UNUserNotificationCenter.current().getNotificationSettings { status.value = $0.authorizationStatus; done.signal() }
      _ = done.wait(timeout: .now() + 2)
      switch status.value {
      case .authorized: return "granted"
      case .provisional, .ephemeral: return "limited"
      case .notDetermined: return "not-determined"
      default: return "denied"
      }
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
  static let actions = ["steps.read", "music.read", "music.control", "folder.grant", "folders.read", "folder.list", "folder.fetch", "folder.revoke",
    "settings.read", "settings.set", "access.read", "access.request"]
  private static let paged: Set<String> = ["music.read", "folders.read", "folder.list"]
  private static let catalogue: Set<String> = ["display.brightness", "display.screen-timeout", "display.dark-mode", "sound.volume.media", "sound.volume.ring",
    "sound.volume.alarm", "sound.ringer-mode", "focus.do-not-disturb", "network.wifi", "network.bluetooth", "network.mobile-data", "network.airplane-mode", "power.battery-saver"]

  let action: String
  private let limit: Int
  private let offset: Int
  private let start: Date?
  private let end: Date?
  private let query: String?
  private let command: String?
  private let ref: String?
  private let path: String?
  private let keys: [String]
  private let value: Int?
  let permission: String?
  private let pedometer = CMPedometer()
  private var locations: CLLocationManager?
  private var bluetooth: CBCentralManager?
  private var granted: ((Bool) -> Void)?

  init(_ action: String, _ input: [String: Any]) throws {
    guard KeeDeviceLibrary.actions.contains(action) else { throw Failure.invalid }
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
    command = input["command"] as? String
    ref = input["ref"] as? String
    path = input["path"] as? String
    keys = action == "settings.set" ? [input["key"] as? String ?? ""] : input["keys"] as? [String] ?? []
    value = input["value"] as? Int
    permission = input["permission"] as? String
    switch action {
    case "steps.read":
      guard let startMs, let endMs, startMs >= 0, endMs <= 4102444800000, endMs > startMs, endMs - startMs <= 7 * 86400000 else { throw Failure.invalid }
    case "music.read": if let query { guard !query.isEmpty, query.utf16.count <= 200 else { throw Failure.invalid } }
    case "music.control":
      guard let command, ["play", "pause", "next", "previous", "queue"].contains(command),
        Set(input.keys).isSubset(of: ["command", "ref"]), command != "queue" || ref != nil else { throw Failure.invalid }
      if input["ref"] != nil {
        guard command == "play" || command == "queue", let ref, let id = UInt64(ref), id > 0, String(id) == ref else { throw Failure.invalid }
      }
    case "folder.list", "folder.fetch", "folder.revoke":
      guard let ref, !ref.isEmpty, ref.utf16.count <= 512, (path?.utf16.count ?? 1) <= 1024, action != "folder.fetch" || path != nil else { throw Failure.invalid }
    case "settings.read": guard (1...13).contains(keys.count), keys.allSatisfy(KeeDeviceLibrary.catalogue.contains) else { throw Failure.invalid }
    case "settings.set":
      guard KeeDeviceLibrary.catalogue.contains(keys[0]) else { throw Failure.invalid }
      // The system gives an app no way to change anything else here.
      guard keys[0] == "display.brightness" else { throw Failure.refused("settings_panel_required") }
      // JSON true and false bridge to 1 and 0; only a number is a brightness.
      guard let value, (0...100).contains(value), let number = input["value"] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { throw Failure.invalid }
    case "access.request": guard let permission, permission.utf16.count <= 64 else { throw Failure.invalid }
    default: break
    }
    super.init()
    if action == "access.read" || permission == "location" {
      let manager = CLLocationManager(); manager.delegate = self
      locations = manager
    }
  }

  var confirms: Bool { !["folders.read", "folder.revoke", "settings.read", "access.read", "access.request", "folder.grant"].contains(action) }
  var title: String {
    switch action {
    case "steps.read": return "读取步数"
    case "music.read": return "读取音乐库"
    case "music.control":
      switch command {
      case "play": return ref == nil ? "继续播放音乐" : "播放所选歌曲"
      case "pause": return "暂停音乐"
      case "next": return "切换到下一首"
      case "previous": return "切换到上一首"
      default: return "加入播放队列"
      }
    case "folder.list": return "列出文件夹内容"
    case "folder.fetch": return "取用文件夹里的文件"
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
    case "music.control":
      guard access == .granted, let name = reviewedSong?.name else {
        return .init("允许访问音乐后，再确认曲目。", symbol: "music.note", action: "继续")
      }
      if command == "queue" { return .init(name, symbol: "music.note", action: "加入队列", hint: "添加到“音乐”播放队列末尾。") }
      if ref != nil { return .init(name, symbol: "music.note", action: "播放", hint: "将替换“音乐”当前播放队列。") }
      return .init(name, symbol: "music.note", action: title)
    case "folder.list":
      return .query(located ?? "", symbol: "folder", fields: [("可见信息", "名称、类型、大小和修改时间"), ("文件内容", "添加为附件时另行确认")])
    case "folder.fetch":
      return .init(located ?? "", symbol: "doc", action: "添加文件", hint: "文件将作为附件发送到当前会话。")
    default:
      return .init("屏幕亮度", symbol: "sun.max", action: "调整亮度", fields: [("亮度", "\(brightness())% → \(value ?? 0)%")])
    }
  }
  private var located: String? {
    guard let ref, let folder = KeeDeviceData.reviewName(KeeDeviceFolders.name(ref), id: ref) else { return nil }
    guard let path else { return folder }
    guard KeeDeviceData.reviewName(path, id: ref) != nil else { return nil }
    return folder + "/" + path
  }
  var identifies: Bool { action == "music.control" }
  var available: Bool {
    switch action {
    case "steps.read": return CMPedometer.isStepCountingAvailable()
    case "music.control": return access != .granted || reviewedSong != nil
    case "folder.list", "folder.fetch": return located != nil
    case "folder.revoke": return ref.flatMap(KeeDeviceFolders.name) != nil
    default: return true
    }
  }

  var state: String { KeeDeviceAccess.state(permission ?? "", location: locations) }
  var access: Access {
    let state: String
    switch action {
    case "steps.read": state = KeeDeviceAccess.state("motion", location: nil)
    case "music.read", "music.control": state = KeeDeviceAccess.state("music", location: nil)
    case "access.request": state = self.state
    default: return .granted
    }
    return state == "granted" || state == "limited" ? .granted : state == "not-determined" ? .undetermined : .refused
  }

  func requestAccess(_ completion: @escaping (Bool) -> Void) {
    switch action == "steps.read" ? "motion" : action.hasPrefix("music.") ? "music" : permission ?? "" {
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
    case "contacts": CNContactStore().requestAccess(for: .contacts) { allowed, _ in completion(allowed) }
    case "photos": PHPhotoLibrary.requestAuthorization(for: .readWrite) { completion($0 == .authorized || $0 == .limited) }
    case "location": DispatchQueue.main.async { self.granted = completion; self.locations?.requestWhenInUseAuthorization() }
    case "notifications": UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { allowed, _ in completion(allowed) }
    case "home": DispatchQueue.main.async { KeeHomes.shared.ready(ask: true) { completion(KeeHomes.shared.state == "granted") } }
    case "focus": INFocusStatusCenter.default.requestAuthorization { completion($0 == .authorized) }
    default: completion(false)
    }
  }
  func prepare(_ then: @escaping (String?) -> Void) {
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
    case "music.control": return try DispatchQueue.main.sync { try self.controlMusic() }
    case "folders.read": return try page(KeeDeviceFolders.list())
    case "folder.list": return try page(try entries())
    case "folder.revoke":
      guard let ref else { throw Failure.invalid }
      KeeDeviceFolders.revoke(ref); return [:]
    case "settings.read": return ["data": ["settings": keys.map(setting)]]
    case "settings.set":
      guard let value else { throw Failure.invalid }
      let previous = brightness()
      DispatchQueue.main.sync { UIScreen.main.brightness = CGFloat(value) / 100 }
      return ["data": ["key": keys[0], "previous": previous, "current": brightness()]]
    case "access.read":
      return ["data": ["access": KeeDeviceAccess.permissions.map { ["permission": $0, "state": KeeDeviceAccess.state($0, location: locations)] }]]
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

  private lazy var reviewedSong: (id: MPMediaEntityPersistentID, name: String)? = {
    guard let item = musicItem(), item.persistentID != 0 else { return nil }
    let id = String(item.persistentID)
    let title = KeeDeviceData.reviewName(item.title, id: id)
    var details = [title, KeeDeviceData.reviewName(item.artist, id: id), KeeDeviceData.reviewName(item.albumTitle, id: id)].compactMap { $0 }
    guard !details.isEmpty else { return nil }
    if title == nil {
      let seconds = item.playbackDuration
      guard seconds.isFinite, seconds >= 1, seconds <= 864000 else { return nil }
      details.append(String(format: "%d:%02d", Int(seconds) / 60, Int(seconds) % 60))
    }
    return (item.persistentID, details.joined(separator: " · "))
  }()
  private func musicItem() -> MPMediaItem? {
    guard let ref else { return MPMusicPlayerController.systemMusicPlayer.nowPlayingItem }
    guard let id = UInt64(ref) else { return nil }
    let query = MPMediaQuery.songs()
    query.addFilterPredicate(MPMediaPropertyPredicate(value: NSNumber(value: id), forProperty: MPMediaItemPropertyPersistentID))
    return query.items?.first { $0.persistentID == id }
  }

  private func controlMusic() throws -> [String: Any] {
    guard UIApplication.shared.applicationState == .active else { throw Failure.refused("foreground_required") }
    guard access == .granted, let reviewedSong, let song = musicItem(), song.persistentID == reviewedSong.id else { throw Failure.invalid }
    let player = MPMusicPlayerController.systemMusicPlayer
    switch command {
    case "queue": player.append(MPMusicPlayerMediaItemQueueDescriptor(itemCollection: MPMediaItemCollection(items: [song])))
    case "next": player.skipToNextItem()
    case "previous": player.skipToPreviousItem()
    case "pause": player.pause()
    case "play":
      if ref != nil { player.setQueue(with: MPMediaItemCollection(items: [song])) }
      player.play()
    default: throw Failure.invalid
    }
    // Queue and skip commands have no completion callback. Playback may also still be changing.
    let confirmed = (command == "play" && player.playbackState == .playing) || (command == "pause" && player.playbackState == .paused)
    return ["status": confirmed && player.nowPlayingItem?.persistentID == song.persistentID ? "completed" : "opened"]
  }

  private func songs() throws -> [[String: Any]] {
    guard access == .granted else { throw Failure.invalid }
    let needle = query?.lowercased()
    return (MPMediaQuery.songs().items ?? []).filter { item in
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
    guard let ref else { throw Failure.invalid }
    return try KeeDeviceFolders.open(ref, path) { _, folder in
      let keys: [URLResourceKey] = [.isDirectoryKey, .isRegularFileKey, .fileSizeKey, .contentModificationDateKey]
      return try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles])
        .sorted { $0.lastPathComponent < $1.lastPathComponent }
        .compactMap { url -> [String: Any]? in
          let name = url.lastPathComponent, relative = (path.map { $0 + "/" } ?? "") + name
          let values = try? url.resourceValues(forKeys: Set(keys))
          // An entry the contract cannot address is left out, never renamed.
          guard name.utf16.count <= 255, relative.utf16.count <= 1024, name.unicodeScalars.allSatisfy({ $0.value >= 32 && $0 != "\\" }),
            values?.isDirectory == true || values?.isRegularFile == true else { return nil }
          var record: [String: Any] = ["name": name, "path": relative, "kind": values?.isDirectory == true ? "folder" : "file"]
          if values?.isRegularFile == true, let size = values?.fileSize { record["sizeBytes"] = size }
          if let modified = values?.contentModificationDate, modified.timeIntervalSince1970 >= 0, modified.timeIntervalSince1970 <= 4102444800 { record["modifiedAt"] = KeeDeviceSystem.stamp(modified) }
          return record
        }
    }
  }

  /// Blocking. One regular file under the granted folder, refused when it is larger than the limit.
  func file(_ limit: Int) throws -> (Data, String, String) {
    guard let ref, let path else { throw Failure.invalid }
    return try KeeDeviceFolders.open(ref, path) { _, file in
      let values = try file.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey, .contentTypeKey])
      guard values.isRegularFile == true, let size = values.fileSize, size > 0, size <= limit else { throw Failure.refused("file_unavailable_or_too_large") }
      let handle = try FileHandle(forReadingFrom: file)
      defer { try? handle.close() }
      guard let bytes = try handle.read(upToCount: size + 1), bytes.count == size else { throw Failure.refused("file_unavailable_or_too_large") }
      return (bytes, values.contentType?.preferredMIMEType ?? "application/octet-stream", KeeDeviceData.clip(file.lastPathComponent, 180))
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
      let center = INFocusStatusCenter.default
      guard center.authorizationStatus == .authorized, let focused = center.focusStatus.isFocused else { return ["key": key] }
      return ["key": key, "value": focused]
    default: return ["key": key]
    }
  }
}
