import Foundation
import UIKit
import AVFoundation
import CoreLocation
import EventKit
import Network
import NetworkExtension
import SwiftUI
import UserNotifications
import WeatherKit
#if canImport(AlarmKit)
import AlarmKit
#endif

/// One system read or write that a device job serves after the person confirms it.
protocol KeeDeviceOperation: AnyObject {
  var title: String { get }
  var subject: String { get }
  /// What the person agrees to: the exact content of this one operation.
  var scope: String { get }
  /// False only for state the system gives every app without asking.
  var confirms: Bool { get }
  var access: KeeDeviceData.Access { get }
  /// Shows the system prompt. Called only after the person confirmed this operation.
  func requestAccess(_ completion: @escaping (Bool) -> Void)
  /// Blocking. Never call on the main thread.
  func perform() throws -> [String: Any]
  /// True when the confirmation must name an existing item, which can be read only with access.
  var identifies: Bool { get }
  /// False when what the operation names does not exist, known before the person is asked.
  var available: Bool { get }
  /// Loads what `available` and `access` read, then calls back on the main thread, with a result
  /// code when the operation cannot run. Nothing is shown to the person before it calls back.
  func prepare(_ then: @escaping (String?) -> Void)
}
extension KeeDeviceOperation {
  var identifies: Bool { false }
  var available: Bool { true }
  func prepare(_ then: @escaping (String?) -> Void) { then(nil) }
}

/// Device state, location, weather, the Wi-Fi name, reminders, alarms, timers and scheduled
/// notifications. Create on the main thread.
final class KeeDeviceSystem: NSObject, KeeDeviceOperation, CLLocationManagerDelegate {
  typealias Access = KeeDeviceData.Access
  typealias Failure = KeeDeviceData.Failure
  private final class Box<T> { var value: T? }
  static var actions: [String] {
    var actions = ["status.read", "location.read", "wifi.read", "reminders.read", "reminder.create", "reminder.complete", "notification.schedule"]
    if #available(iOS 16.0, *) { actions.append("weather.read") }
    if #available(iOS 26.0, *) { actions += ["alarms.read", "alarm.set", "alarm.cancel", "timer.start"] }
    return actions
  }

  let action: String
  private let limit: Int
  private let offset: Int
  private let completed: Bool
  private let text: String
  private let notes: String?
  private let date: Date?
  private let ref: UUID?
  private let item: String?
  private let approximate: Bool
  private let seconds: Int
  private let days: Int
  private var events: EKEventStore { KeeDeviceData.events }
  private var locations: CLLocationManager?
  private var granted: ((Bool) -> Void)?
  private let fixed = DispatchSemaphore(value: 0)
  private var location: CLLocation?
  /// The system gives the Wi-Fi name only to an app allowed to use the location.
  private static let located: Set<String> = ["location.read", "weather.read", "wifi.read"]

  init(_ action: String, _ input: [String: Any]) throws {
    guard KeeDeviceSystem.actions.contains(action) else { throw Failure.invalid }
    var limit = 1, offset = 0
    if action == "reminders.read" || action == "alarms.read" {
      guard let value = input["limit"] as? Int, (1...100).contains(value) else { throw Failure.invalid }
      limit = value
      if let cursor = input["cursor"] as? String {
        guard cursor.count <= 9, let value = Int(cursor), value > 0 else { throw Failure.invalid }
        offset = value
      }
    }
    self.action = action; self.limit = limit; self.offset = offset
    completed = input["completed"] as? Bool ?? false
    text = (input["title"] ?? input["label"]) as? String ?? ""
    notes = (input["notes"] ?? input["body"]) as? String
    let ms = (input["atMs"] ?? input["dueMs"]) as? Double
    if let ms { guard ms >= 0, ms <= 4102444800000 else { throw Failure.invalid } }
    date = ms.map { Date(timeIntervalSince1970: $0 / 1000) }
    ref = (input["ref"] as? String).flatMap { UUID(uuidString: $0) }
    item = action == "reminder.complete" ? input["ref"] as? String : nil
    approximate = input["approximate"] as? Bool ?? false
    seconds = input["seconds"] as? Int ?? 0
    days = input["days"] as? Int ?? 3
    switch action {
    case "reminder.complete": guard let item, !item.isEmpty, item.utf16.count <= 512 else { throw Failure.invalid }
    case "reminder.create":
      guard !text.isEmpty, text.utf16.count <= 500, (notes?.utf16.count ?? 0) <= 2000 else { throw Failure.invalid }
    case "alarm.set", "notification.schedule":
      guard !text.isEmpty, text.utf16.count <= 100, (notes?.utf16.count ?? 0) <= 500,
        let date, date.timeIntervalSinceNow > 5, date.timeIntervalSinceNow <= 366 * 86400 else { throw Failure.invalid }
    case "alarm.cancel": guard ref != nil else { throw Failure.invalid }
    case "timer.start": guard (1...86400).contains(seconds), !text.isEmpty, text.utf16.count <= 100 else { throw Failure.invalid }
    case "weather.read": guard (1...10).contains(days) else { throw Failure.invalid }
    default: break
    }
    super.init()
    if KeeDeviceSystem.located.contains(action) {
      let manager = CLLocationManager()
      manager.delegate = self; manager.desiredAccuracy = approximate || action == "weather.read" ? kCLLocationAccuracyKilometer : kCLLocationAccuracyHundredMeters
      locations = manager
    }
  }

  var confirms: Bool { action != "status.read" }
  var title: String {
    switch action {
    case "location.read": return "读取当前位置"
    case "weather.read": return "查询天气"
    case "wifi.read": return "读取 Wi-Fi 名称"
    case "reminders.read": return "读取提醒事项"
    case "reminder.create": return "新建提醒事项"
    case "reminder.complete": return "完成提醒事项"
    case "alarms.read": return "读取已设的闹钟"
    case "alarm.set": return "设闹钟"
    case "alarm.cancel": return "取消闹钟"
    case "timer.start": return "开始倒计时"
    case "notification.schedule": return "定时发系统通知"
    default: return "读取手机状态"
    }
  }
  var subject: String {
    switch action {
    case "location.read", "weather.read", "wifi.read": return "位置"
    case "reminders.read", "reminder.create", "reminder.complete": return "提醒事项"
    case "notification.schedule": return "通知"
    default: return "闹钟"
    }
  }
  var scope: String {
    let format = DateFormatter(); format.dateStyle = .medium; format.timeStyle = .short
    let range = "第 \(offset + 1)–\(offset + limit) 条"
    let time = date.map { format.string(from: $0) }
    switch action {
    case "location.read": return approximate ? "手机现在的大致位置和所在城区" : "手机现在所在的位置和地名"
    case "weather.read": return (approximate ? "按手机现在的大致位置" : "按手机现在所在的位置") + "，查询当前天气和 \(days) 天的预报"
    case "wifi.read": return "手机现在是否连着 Wi-Fi，以及这个 Wi-Fi 的名称"
    case "reminder.complete":
      guard access == .granted, let reminder else { return "提醒事项里的一条。允许访问提醒事项后，会再显示是哪一条。" }
      return [reminder.title ?? "", reminder.calendar?.title ?? ""].filter { !$0.isEmpty }.joined(separator: "\n")
    case "reminders.read": return (completed ? "已完成" : "未完成") + "的提醒事项\n" + range
    case "reminder.create": return ([text] + (time.map { ["提醒时间：" + $0] } ?? []) + (notes.map { [$0] } ?? [])).joined(separator: "\n")
    case "alarms.read": return "KeeCo 设的闹钟和倒计时\n" + range
    case "alarm.cancel": return "KeeCo 设的一个闹钟或倒计时"
    case "timer.start":
      let length = DateComponentsFormatter(); length.unitsStyle = .full; length.allowedUnits = [.hour, .minute, .second]
      return (length.string(from: TimeInterval(seconds)) ?? "\(seconds) 秒") + "\n" + text
    default: return ([time ?? "", text] + (notes.map { [$0] } ?? [])).joined(separator: "\n")
    }
  }

  var identifies: Bool { action == "reminder.complete" }
  var available: Bool { action != "reminder.complete" || access != .granted || reminder != nil }
  private var reminder: EKReminder? { item.flatMap { events.calendarItem(withIdentifier: $0) as? EKReminder } }

  var access: Access {
    switch action {
    case "status.read": return .granted
    case "location.read", "weather.read", "wifi.read":
      let status = locations?.authorizationStatus ?? .denied
      return status == .authorizedWhenInUse || status == .authorizedAlways ? .granted : status == .notDetermined ? .undetermined : .refused
    case "reminders.read", "reminder.create", "reminder.complete":
      let status = EKEventStore.authorizationStatus(for: .reminder)
      if #available(iOS 17.0, *) { if status == .fullAccess { return .granted } } else if status == .authorized { return .granted }
      return status == .notDetermined ? .undetermined : .refused
    case "notification.schedule":
      let status = Box<UNAuthorizationStatus>(), done = DispatchSemaphore(value: 0)
      UNUserNotificationCenter.current().getNotificationSettings { status.value = $0.authorizationStatus; done.signal() }
      _ = done.wait(timeout: .now() + 2)
      switch status.value {
      case .authorized, .provisional, .ephemeral: return .granted
      case .notDetermined: return .undetermined
      default: return .refused
      }
    default:
      guard #available(iOS 26.0, *) else { return .refused }
      let state = AlarmManager.shared.authorizationState
      return state == .authorized ? .granted : state == .notDetermined ? .undetermined : .refused
    }
  }

  func requestAccess(_ completion: @escaping (Bool) -> Void) {
    switch action {
    case "location.read", "weather.read", "wifi.read":
      DispatchQueue.main.async { self.granted = completion; self.locations?.requestWhenInUseAuthorization() }
    case "reminders.read", "reminder.create", "reminder.complete":
      if #available(iOS 17.0, *) { events.requestFullAccessToReminders { allowed, _ in completion(allowed) } }
      else { events.requestAccess(to: .reminder) { allowed, _ in completion(allowed) } }
    case "notification.schedule":
      UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { allowed, _ in completion(allowed) }
    default:
      guard #available(iOS 26.0, *) else { completion(false); return }
      Task.detached { completion((try? await AlarmManager.shared.requestAuthorization()) == .authorized) }
    }
  }

  func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
    guard manager.authorizationStatus != .notDetermined, let granted else { return }
    self.granted = nil
    granted(access == .granted)
  }
  func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) { location = locations.last; fixed.signal() }
  func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) { fixed.signal() }

  func perform() throws -> [String: Any] {
    guard access == .granted else { throw Failure.invalid }
    switch action {
    case "status.read": return ["data": status()]
    case "location.read": return ["data": try locate()]
    case "weather.read":
      guard #available(iOS 16.0, *) else { throw Failure.invalid }
      return ["data": try weather()]
    case "wifi.read": return ["data": wifi()]
    case "reminders.read": return try page(try reminders())
    case "reminder.create": return ["ref": try remind()]
    case "reminder.complete":
      guard let reminder else { throw Failure.invalid }
      reminder.isCompleted = true
      try events.save(reminder, commit: true)
      return [:]
    case "notification.schedule": return ["ref": try notify()]
    default:
      guard #available(iOS 26.0, *) else { throw Failure.invalid }
      return try alarm()
    }
  }

  private func page(_ all: [[String: Any]]) throws -> [String: Any] {
    guard offset <= all.count else { throw Failure.invalid }
    var result: [String: Any] = ["records": Array(all[offset..<min(offset + limit, all.count)])]
    if offset + limit < all.count { result["cursor"] = String(offset + limit) }
    return result
  }
  static func stamp(_ date: Date) -> String {
    let format = ISO8601DateFormatter(); format.formatOptions = [.withInternetDateTime]; format.timeZone = .current
    return format.string(from: date)
  }

  private func status() -> [String: Any] {
    var data: [String: Any] = [:]
    DispatchQueue.main.sync {
      let device = UIDevice.current
      device.isBatteryMonitoringEnabled = true
      if device.batteryLevel >= 0 { data["batteryPercent"] = Int((device.batteryLevel * 100).rounded()) }
      data["charging"] = device.batteryState == .charging || device.batteryState == .full
      data["model"] = KeeDeviceData.clip(device.model, 100)
      data["system"] = KeeDeviceData.clip(device.systemName + " " + device.systemVersion, 100)
    }
    let process = ProcessInfo.processInfo
    data["lowPowerMode"] = process.isLowPowerModeEnabled
    data["thermal"] = ["nominal", "fair", "serious", "critical"][min(max(process.thermalState.rawValue, 0), 3)]
    data["timeZone"] = KeeDeviceData.clip(TimeZone.current.identifier, 100)
    data["locale"] = KeeDeviceData.clip(Locale.current.identifier, 100)
    let current = path()
    data["network"] = current?.status != .satisfied ? "none" : current?.usesInterfaceType(.wifi) == true ? "wifi"
      : current?.usesInterfaceType(.cellular) == true ? "cellular" : current?.usesInterfaceType(.wiredEthernet) == true ? "wired" : "other"
    data["networkMetered"] = current?.isExpensive ?? false
    if let volume = try? URL(fileURLWithPath: NSHomeDirectory()).resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey, .volumeTotalCapacityKey]) {
      if let free = volume.volumeAvailableCapacityForImportantUsage, free >= 0 { data["storageFreeBytes"] = free }
      if let total = volume.volumeTotalCapacity, total >= 0 { data["storageTotalBytes"] = total }
    }
    if let output = AVAudioSession.sharedInstance().currentRoute.outputs.first { data["audioOutput"] = KeeDeviceData.clip(output.portName, 200) }
    return data
  }

  private func path() -> Network.NWPath? {
    let monitor = NWPathMonitor(), path = Box<Network.NWPath>(), ready = DispatchSemaphore(value: 0)
    monitor.pathUpdateHandler = { if path.value == nil { path.value = $0; ready.signal() } }
    monitor.start(queue: DispatchQueue(label: "keeco.device.network"))
    _ = ready.wait(timeout: .now() + 2)
    monitor.cancel()
    return path.value
  }

  private func wifi() -> [String: Any] {
    let current = path(), name = Box<String>(), done = DispatchSemaphore(value: 0)
    NEHotspotNetwork.fetchCurrent { name.value = $0?.ssid; done.signal() }
    _ = done.wait(timeout: .now() + 5)
    var data: [String: Any] = ["connected": name.value != nil || (current?.status == .satisfied && current?.usesInterfaceType(.wifi) == true)]
    if let name = name.value, !name.isEmpty { data["name"] = KeeDeviceData.clip(name, 100) }
    return data
  }

  private func fix() throws -> CLLocation {
    guard let manager = locations else { throw Failure.invalid }
    DispatchQueue.main.async { manager.requestLocation() }
    guard fixed.wait(timeout: .now() + 20) == .success, let location else { throw Failure.invalid }
    return location
  }
  private func named(_ location: CLLocation) -> String {
    let place = Box<String>(), named = DispatchSemaphore(value: 0), geocoder = CLGeocoder()
    geocoder.reverseGeocodeLocation(location) { marks, _ in
      if let mark = marks?.first {
        var parts: [String] = []
        for part in [mark.administrativeArea, mark.locality, mark.subLocality, self.approximate ? nil : mark.name] { if let part, !parts.contains(part) { parts.append(part) } }
        place.value = parts.joined(separator: " ")
      }
      named.signal()
    }
    _ = named.wait(timeout: .now() + 5)
    geocoder.cancelGeocode()
    return KeeDeviceData.clip(place.value, 500)
  }
  private func locate() throws -> [String: Any] {
    let location = try fix()
    return [
      "latitude": (location.coordinate.latitude * 1_000_000).rounded() / 1_000_000,
      "longitude": (location.coordinate.longitude * 1_000_000).rounded() / 1_000_000,
      "accuracyMeters": max(0, location.horizontalAccuracy.rounded()), "place": named(location),
      "capturedAt": KeeDeviceSystem.stamp(location.timestamp)
    ]
  }

  @available(iOS 16.0, *)
  private func weather() throws -> [String: Any] {
    var location = try fix()
    if approximate {
      location = CLLocation(latitude: (location.coordinate.latitude * 100).rounded() / 100, longitude: (location.coordinate.longitude * 100).rounded() / 100)
    }
    let found = Box<(CurrentWeather, Forecast<DayWeather>, WeatherAttribution)>(), done = DispatchSemaphore(value: 0)
    let asked = location
    let request = Task.detached {
      let service = WeatherService.shared
      if let (current, daily) = try? await service.weather(for: asked, including: .current, .daily), let attribution = try? await service.attribution {
        found.value = (current, daily, attribution)
      }
      done.signal()
    }
    guard done.wait(timeout: .now() + 20) == .success, let (current, daily, attribution) = found.value else {
      request.cancel()
      throw Failure.refused("weather_unavailable")
    }
    func celsius(_ value: Measurement<UnitTemperature>) -> Double { min(100, max(-100, (value.converted(to: .celsius).value * 10).rounded() / 10)) }
    func percent(_ value: Double) -> Int { min(100, max(0, Int((value * 100).rounded()))) }
    let day = DateFormatter()
    day.calendar = Calendar(identifier: .gregorian); day.locale = Locale(identifier: "en_US_POSIX"); day.timeZone = .current; day.dateFormat = "yyyy-MM-dd"
    return [
      "place": named(location), "capturedAt": KeeDeviceSystem.stamp(current.date),
      "current": [
        "condition": KeeDeviceData.clip(current.condition.description, 100), "temperatureC": celsius(current.temperature),
        "feelsLikeC": celsius(current.apparentTemperature), "humidityPercent": percent(current.humidity),
        "windKph": min(500, max(0, (current.wind.speed.converted(to: .kilometersPerHour).value * 10).rounded() / 10)),
        "uvIndex": min(20, max(0, current.uvIndex.value))
      ] as [String: Any],
      "days": daily.forecast.prefix(days).map {
        ["date": day.string(from: $0.date), "condition": KeeDeviceData.clip($0.condition.description, 100), "highC": celsius($0.highTemperature),
          "lowC": celsius($0.lowTemperature), "precipitationChancePercent": percent($0.precipitationChance)] as [String: Any]
      },
      "attribution": ["name": KeeDeviceData.clip(attribution.serviceName, 100), "url": attribution.legalPageURL.absoluteString]
    ]
  }

  private func due(_ reminder: EKReminder) -> Date? { reminder.dueDateComponents.flatMap { Calendar.current.date(from: $0) } }
  private func reminders() throws -> [[String: Any]] {
    let predicate = completed
      ? events.predicateForCompletedReminders(withCompletionDateStarting: nil, ending: nil, calendars: nil)
      : events.predicateForIncompleteReminders(withDueDateStarting: nil, ending: nil, calendars: nil)
    let found = Box<[EKReminder]>(), done = DispatchSemaphore(value: 0)
    events.fetchReminders(matching: predicate) { found.value = $0; done.signal() }
    guard done.wait(timeout: .now() + 20) == .success, let all = found.value else { throw Failure.invalid }
    return all.sorted { first, second in
      let a = due(first) ?? .distantFuture, b = due(second) ?? .distantFuture
      return a == b ? first.calendarItemIdentifier < second.calendarItemIdentifier : a < b
    }.prefix(offset + limit + 1).map { reminder in
      var record: [String: Any] = [
        "ref": KeeDeviceData.clip(reminder.calendarItemIdentifier, 512), "list": KeeDeviceData.clip(reminder.calendar?.title, 500),
        "title": KeeDeviceData.clip(reminder.title, 500), "notes": KeeDeviceData.clip(reminder.notes, 2000), "completed": reminder.isCompleted
      ]
      if let date = due(reminder), date.timeIntervalSince1970 >= 0, date.timeIntervalSince1970 <= 4102444800 { record["dueAt"] = KeeDeviceSystem.stamp(date) }
      return record
    }
  }
  private func remind() throws -> String {
    guard let calendar = events.defaultCalendarForNewReminders() else { throw Failure.invalid }
    let reminder = EKReminder(eventStore: events)
    reminder.calendar = calendar; reminder.title = text; reminder.notes = notes
    if let date {
      reminder.dueDateComponents = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute], from: date)
      reminder.addAlarm(EKAlarm(absoluteDate: date))
    }
    try events.save(reminder, commit: true)
    return KeeDeviceData.clip(reminder.calendarItemIdentifier, 512)
  }

  private func notify() throws -> String {
    guard let date else { throw Failure.invalid }
    let content = UNMutableNotificationContent()
    content.title = text; content.body = notes ?? ""; content.sound = .default
    let id = UUID().uuidString.lowercased(), failed = Box<Bool>(), done = DispatchSemaphore(value: 0)
    let trigger = UNTimeIntervalNotificationTrigger(timeInterval: max(1, date.timeIntervalSinceNow), repeats: false)
    UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "keeco.device." + id, content: content, trigger: trigger)) { failed.value = $0 != nil; done.signal() }
    guard done.wait(timeout: .now() + 20) == .success, failed.value == false else { throw Failure.invalid }
    return id
  }

  @available(iOS 26.0, *)
  private func alarm() throws -> [String: Any] {
    let manager = AlarmManager.shared
    if action == "alarms.read" {
      return try page(try manager.alarms.sorted { $0.id.uuidString < $1.id.uuidString }.map { alarm in
        var record: [String: Any] = ["ref": alarm.id.uuidString.lowercased()]
        switch alarm.state {
        case .countdown: record["state"] = "countdown"
        case .paused: record["state"] = "paused"
        case .alerting: record["state"] = "alerting"
        default: record["state"] = "scheduled"
        }
        if case .fixed(let date) = alarm.schedule { record["at"] = KeeDeviceSystem.stamp(date) }
        return record
      })
    }
    if action == "alarm.cancel" {
      guard let ref else { throw Failure.invalid }
      try manager.cancel(id: ref)
      return [:]
    }
    let title: LocalizedStringResource = "\(text)"
    let alert: AlarmPresentation.Alert
    if #available(iOS 26.1, *) { alert = AlarmPresentation.Alert(title: title) }
    else { alert = AlarmPresentation.Alert(title: title, stopButton: AlarmButton(text: "停止", textColor: .white, systemImageName: "stop.circle")) }
    let configuration: AlarmManager.AlarmConfiguration<KeeAlarmNote>
    if action == "timer.start" {
      let presentation = AlarmPresentation(alert: alert, countdown: AlarmPresentation.Countdown(title: title))
      configuration = .timer(duration: TimeInterval(seconds), attributes: AlarmAttributes(presentation: presentation, tintColor: .orange))
    } else {
      guard let date else { throw Failure.invalid }
      configuration = .alarm(schedule: .fixed(date), attributes: AlarmAttributes(presentation: AlarmPresentation(alert: alert), tintColor: .orange))
    }
    let id = UUID(), failure = Box<Error>(), done = DispatchSemaphore(value: 0)
    Task.detached {
      do { _ = try await manager.schedule(id: id, configuration: configuration) }
      catch { failure.value = error }
      done.signal()
    }
    guard done.wait(timeout: .now() + 20) == .success, failure.value == nil else { throw Failure.invalid }
    return ["ref": id.uuidString.lowercased()]
  }
}
