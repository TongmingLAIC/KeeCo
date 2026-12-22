import Foundation
import UIKit
import CoreLocation
import EventKit
import Network
import NetworkExtension
import UserNotifications
import WeatherKit

/// One system read or write that a device job serves after the person confirms it.
protocol KeeDeviceOperation: AnyObject {
  var calendarPlan: KeeCalendarPlan? { get }
  var title: String { get }
  var subject: String { get }
  /// What the person agrees to: the exact content of this one operation.
  var review: KeeDeviceReview { get }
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
  var calendarPlan: KeeCalendarPlan? { nil }
  var identifies: Bool { false }
  var available: Bool { true }
  func prepare(_ then: @escaping (String?) -> Void) { then(nil) }
  var scope: String { review.message }
}

/// Device state, location, weather, the Wi-Fi name, reminders and scheduled
/// notifications. Create on the main thread.
final class KeeDeviceSystem: NSObject, KeeDeviceOperation, CLLocationManagerDelegate {
  typealias Access = KeeDeviceData.Access
  typealias Failure = KeeDeviceData.Failure
  private final class Box<T> { var value: T? }
  static var actions: [String] {
    var actions = ["status.read", "location.read", "reminders.read", "reminder.create", "reminder.location", "reminder.complete", "notification.schedule"]
    if KeeDeviceWiFi.hasInfoAccess { actions.append("wifi.read") }
    if #available(iOS 16.0, *), KeeDeviceBuild.production != nil { actions.append("weather.read") }
    return actions
  }

  let action: String
  let calendarPlan: KeeCalendarPlan?
  private let limit: Int
  private let offset: Int
  private let completed: Bool
  private let text: String
  private let notes: String?
  private let date: Date?
  private let destination: (place: String, coordinate: CLLocationCoordinate2D, proximity: EKAlarmProximity)?
  private let item: String?
  private struct ReminderOccurrence: Equatable {
    let list: String
    let name: String
    let title: String
    let due: DateComponents?
    let modified: Date?
    let repeats: Bool
    init(_ reminder: EKReminder) {
      list = reminder.calendar.calendarIdentifier
      name = reminder.calendar.title
      title = reminder.title
      due = reminder.dueDateComponents
      modified = reminder.lastModifiedDate
      repeats = reminder.hasRecurrenceRules
    }
  }
  private var reviewedReminder: ReminderOccurrence?
  private let initiallyApproximate: Bool
  private var approximate: Bool {
    initiallyApproximate || (access == .granted && locations?.accuracyAuthorization == .reducedAccuracy)
  }
  var readGrant: (() -> Bool)? {
    guard Self.located.contains(action) else { return nil }
    let coarse = approximate
    return { [self] in access == .granted && (coarse || !approximate) }
  }
  private let days: Int
  private let accountScope: String?
  private var events: EKEventStore { KeeDeviceData.events }
  private let locations: CLLocationManager?
  private var granted: ((Bool) -> Void)?
  private let fixed = DispatchSemaphore(value: 0)
  private var location: CLLocation?
  private static let located: Set<String> = ["location.read", "weather.read"]

  init(_ action: String, _ input: [String: Any], accountScope: String? = nil) throws {
    self.accountScope = accountScope
    guard KeeDeviceSystem.actions.contains(action) else { throw Failure.invalid }
    var limit = 1, offset = 0
    if action == "reminders.read" {
      guard let value = input["limit"] as? Int, (1...100).contains(value) else { throw Failure.invalid }
      limit = value
      if let cursor = input["cursor"] as? String {
        guard cursor.count <= 9, let value = Int(cursor), value > 0 else { throw Failure.invalid }
        offset = value
      }
    }
    self.action = action; self.limit = limit; self.offset = offset
    completed = input["completed"] as? Bool ?? false
    text = input["title"] as? String ?? ""
    notes = (input["notes"] ?? input["body"]) as? String
    let ms = (input["atMs"] ?? input["dueMs"]) as? Double
    if let ms { guard ms >= 0, ms <= 4102444800000 else { throw Failure.invalid } }
    date = ms.map { Date(timeIntervalSince1970: $0 / 1000) }
    calendarPlan = ["reminder.create", "reminder.location"].contains(action)
      ? try KeeCalendarPlan(.reminder, timed: action == "reminder.create" && ms != nil, input: input) : nil
    if action == "reminder.location" {
      guard !text.isEmpty, text.utf16.count <= 500, let place = input["place"] as? String, !place.isEmpty, place.utf16.count <= 500,
        let latitude = input["latitude"] as? NSNumber, CFGetTypeID(latitude) != CFBooleanGetTypeID(),
        let longitude = input["longitude"] as? NSNumber, CFGetTypeID(longitude) != CFBooleanGetTypeID(),
        let proximity = input["proximity"] as? String, proximity == "enter" || proximity == "leave",
        Set(input.keys).subtracting(["chooseOnDevice"]) == ["title", "latitude", "longitude", "place", "proximity"] else { throw Failure.invalid }
      let coordinate = CLLocationCoordinate2D(latitude: latitude.doubleValue, longitude: longitude.doubleValue)
      guard CLLocationCoordinate2DIsValid(coordinate) else { throw Failure.invalid }
      destination = (place, coordinate, proximity == "enter" ? .enter : .leave)
    } else { destination = nil }
    item = action == "reminder.complete" ? input["ref"] as? String : nil
    let manager = Self.located.contains(action) ? CLLocationManager() : nil
    locations = manager
    initiallyApproximate = input["approximate"] as? Bool == true || KeeDeviceAccess.state("location", location: manager) == "limited"
    days = input["days"] as? Int ?? 3
    switch action {
    case "reminder.complete": guard let item, !item.isEmpty, item.utf16.count <= 512 else { throw Failure.invalid }
    case "reminder.create":
      guard !text.isEmpty, text.utf16.count <= 500, (notes?.utf16.count ?? 0) <= 2000 else { throw Failure.invalid }
    case "notification.schedule":
      guard !text.isEmpty, text.utf16.count <= 100, (notes?.utf16.count ?? 0) <= 500 else { throw Failure.invalid }
      _ = try Self.scheduledDate(date)
    case "weather.read": guard (1...10).contains(days) else { throw Failure.invalid }
    default: break
    }
    super.init()
    if let manager {
      manager.delegate = self; manager.desiredAccuracy = approximate || action == "weather.read" ? kCLLocationAccuracyKilometer : kCLLocationAccuracyHundredMeters
    }
  }

  var confirms: Bool { action != "status.read" }
  var title: String {
    switch action {
    case "location.read": return "获取当前位置"
    case "weather.read": return "查看本地天气"
    case "wifi.read": return "读取 Wi-Fi 名称"
    case "reminders.read": return "读取提醒事项"
    case "reminder.create": return "新建提醒事项"
    case "reminder.location": return "新建位置提醒"
    case "reminder.complete": return "完成提醒事项"
    case "notification.schedule": return "定时通知"
    default: return "读取手机状态"
    }
  }
  var subject: String {
    switch action {
    case "location.read", "weather.read": return "位置"
    case "wifi.read": return "Wi-Fi"
    case "reminders.read", "reminder.create", "reminder.location", "reminder.complete": return "提醒事项"
    case "notification.schedule": return "通知"
    default: return "手机状态"
    }
  }
  var review: KeeDeviceReview {
    let time = date.map { KeeDeviceData.reviewDate(.long).string(from: $0) }
    switch action {
    case "location.read":
      return .init(approximate ? "大致位置" : "当前位置", symbol: "location", action: "允许一次",
        fields: [("可见信息", approximate ? "大致坐标、所在城区和定位精度" : "经纬度、地名和定位精度")])
    case "weather.read":
      return .init("实时天气和 \(days) 天预报", symbol: "cloud.sun", action: "允许一次",
        fields: [("使用位置", approximate ? "当前大致位置" : "当前位置"), ("天气服务", "Apple 天气"),
          ("可见信息", approximate ? "天气和所在城区" : "天气和所在地名")])
    case "wifi.read":
      return .init("当前连接状态和网络名称", symbol: "wifi", action: "允许一次",
        hint: "只有已允许精确定位且系统提供名称时，才会返回网络名称。否则只返回连接状态。")
    case "reminder.complete":
      guard access == .granted, let reminder else {
        return .init("允许访问后，再确认要完成的提醒。", symbol: "checklist", action: "继续")
      }
      let list = KeeDeviceData.reviewName(reminder.record.calendar?.title, id: reminder.record.calendar?.calendarIdentifier)
      let deadline = due(reminder.record).map {
        KeeDeviceData.reviewDate(reminder.record.dueDateComponents?.hour == nil ? .none : .short).string(from: $0)
      }
      let occurrence = ReminderOccurrence(reminder.record)
      reviewedReminder = occurrence
      return .init(reminder.title, symbol: "checklist", action: occurrence.repeats ? "完成本次" : "标为完成",
        fields: [("清单", list), ("到期", deadline)], hint: occurrence.repeats ? "仅完成本次提醒，后续提醒按系统的重复规则安排。" : nil)
    case "reminders.read":
      return .query(completed ? "已完成的提醒" : "未完成的提醒", symbol: "checklist",
        fields: [("可见信息", "清单、标题、到期时间和备注")])
    case "reminder.create":
      return .init(text, symbol: "checklist", action: "添加提醒",
        fields: [("到期", date.flatMap { calendarPlan?.time($0) }), ("备注", notes)], source: "提醒事项")
    case "reminder.location":
      guard let destination else { return .init(text, symbol: "location", action: "添加提醒") }
      let trigger = destination.proximity == .enter ? "到达" : "离开"
      return .init(text, symbol: "location", action: "添加提醒",
        fields: [("提醒条件", "\(trigger)“\(destination.place)”时"), ("纬度", String(destination.coordinate.latitude)),
          ("经度", String(destination.coordinate.longitude))], hint: "位置提醒需要开启定位服务。", source: "提醒事项")
    default:
      return .init(text, symbol: "bell", action: "设置通知", fields: [("通知时间", time), ("内容", notes)])
    }
  }

  var identifies: Bool { action == "reminder.complete" }
  var available: Bool {
    guard identifies, access == .granted else { return true }
    return reminder != nil
  }
  private var reminder: (record: EKReminder, title: String)? {
    guard let item, let record = events.calendarItem(withIdentifier: item) as? EKReminder,
      !record.isCompleted, record.calendar?.allowsContentModifications == true,
      let title = KeeDeviceData.reviewName(record.title, id: item) else { return nil }
    return (record, title)
  }

  var access: Access {
    switch action {
    case "status.read", "wifi.read": return .granted
    case "location.read", "weather.read":
      let status = locations?.authorizationStatus ?? .denied
      return status == .authorizedWhenInUse || status == .authorizedAlways ? .granted : status == .notDetermined ? .undetermined : .refused
    case "reminders.read", "reminder.create", "reminder.location", "reminder.complete":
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
    default: return .refused
    }
  }

  func requestAccess(_ completion: @escaping (Bool) -> Void) {
    switch action {
    case "location.read", "weather.read":
      DispatchQueue.main.async { self.granted = completion; self.locations?.requestWhenInUseAuthorization() }
    case "reminders.read", "reminder.create", "reminder.location", "reminder.complete":
      if #available(iOS 17.0, *) { events.requestFullAccessToReminders { allowed, _ in completion(allowed) } }
      else { events.requestAccess(to: .reminder) { allowed, _ in completion(allowed) } }
    case "notification.schedule":
      UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { allowed, _ in completion(allowed) }
    default: completion(false)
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
    try perform(willCommit: { true })
  }

  func perform(willCommit: () -> Bool) throws -> [String: Any] {
    if Self.located.contains(action), access != .granted { throw Failure.refused("permission_denied") }
    guard access == .granted else { throw Failure.invalid }
    switch action {
    case "status.read": return ["data": status()]
    case "location.read": return ["data": try locate()]
    case "weather.read":
      guard #available(iOS 16.0, *) else { throw Failure.invalid }
      return ["data": try weather()]
    case "wifi.read": return ["data": try wifi()]
    case "reminders.read": return try page(try reminders())
    case "reminder.create", "reminder.location": return ["ref": try remind(willCommit: willCommit)]
    case "reminder.complete":
      // A recurring reminder can advance while its previous occurrence is on screen.
      guard let reminder, let reviewedReminder, ReminderOccurrence(reminder.record) == reviewedReminder else {
        throw Failure.refused("target_changed")
      }
      self.reviewedReminder = nil
      guard willCommit() else { throw Failure.invalid }
      reminder.record.isCompleted = true
      try events.save(reminder.record, commit: true)
      return [:]
    case "notification.schedule": return ["ref": try notify(willCommit: willCommit)]
    default: throw Failure.invalid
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
    let current = Self.path()
    data["network"] = current?.status != .satisfied ? "none" : current?.usesInterfaceType(.wifi) == true ? "wifi"
      : current?.usesInterfaceType(.cellular) == true ? "cellular" : current?.usesInterfaceType(.wiredEthernet) == true ? "wired" : "other"
    data["networkMetered"] = current?.isExpensive ?? false
    return data
  }

  private static func path(_ monitor: NWPathMonitor = NWPathMonitor()) -> Network.NWPath? {
    let path = Box<Network.NWPath>(), ready = DispatchSemaphore(value: 0)
    monitor.pathUpdateHandler = { if path.value == nil { path.value = $0; ready.signal() } }
    monitor.start(queue: DispatchQueue(label: "keeco.device.network"))
    defer { monitor.cancel() }
    guard ready.wait(timeout: .now() + 2) == .success else { return nil }
    return path.value
  }

  static func wifiPath() -> Bool? {
    guard let current = path(NWPathMonitor(requiredInterfaceType: .wifi)) else { return nil }
    return current.status == .satisfied
  }

  private func wifi() throws -> [String: Any] {
    let name = Box<String>(), done = DispatchSemaphore(value: 0)
    DispatchQueue.main.async {
      // Never borrow access granted to a temporary Wi-Fi configuration to reveal its name.
      let manager = CLLocationManager()
      func authorized() -> Bool {
        KeeDeviceWiFi.mayDiscloseName(manager.authorizationStatus, manager.accuracyAuthorization)
      }
      guard authorized() else { done.signal(); return }
      NEHotspotNetwork.fetchCurrent { network in
        if authorized() { name.value = network?.ssid }
        done.signal()
      }
    }
    if done.wait(timeout: .now() + 4) == .success, let ssid = name.value, !ssid.isEmpty {
      return ["connected": true, "name": KeeDeviceData.clip(ssid, 100)]
    }
    guard let path = Self.wifiPath() else { throw Failure.refused("data_unavailable") }
    return ["connected": path]
  }

  // Constrain the fix before geocoding, routing or requesting weather, not just the returned coordinates.
  static func scopedLocation(_ fix: CLLocation, approximate: Bool) -> CLLocation? {
    guard fix.horizontalAccuracy >= 0, fix.horizontalAccuracy.isFinite, CLLocationCoordinate2DIsValid(fix.coordinate) else { return nil }
    guard approximate else { return fix }
    let coordinate = CLLocationCoordinate2D(latitude: (fix.coordinate.latitude * 100).rounded() / 100,
      longitude: (fix.coordinate.longitude * 100).rounded() / 100)
    return CLLocation(coordinate: coordinate, altitude: 0, horizontalAccuracy: max(1000, fix.horizontalAccuracy),
      verticalAccuracy: -1, timestamp: fix.timestamp)
  }

  private func fix() throws -> (CLLocation, Bool) {
    guard let manager = locations else { throw Failure.invalid }
    let coarse = approximate
    DispatchQueue.main.async { manager.requestLocation() }
    let received = fixed.wait(timeout: .now() + 20)
    guard access == .granted else { throw Failure.refused("permission_denied") }
    let scoped = coarse || approximate
    guard received == .success, let location, let fix = Self.scopedLocation(location, approximate: scoped) else { throw Failure.invalid }
    return (fix, scoped)
  }
  private func named(_ location: CLLocation, coarse: Bool) throws -> String {
    guard access == .granted, coarse || !approximate else { throw Failure.refused("permission_denied") }
    let place = Box<String>(), named = DispatchSemaphore(value: 0), geocoder = CLGeocoder()
    geocoder.reverseGeocodeLocation(location) { marks, _ in
      if let mark = marks?.first {
        var parts: [String] = []
        for part in [mark.administrativeArea, mark.locality, mark.subLocality, coarse ? nil : mark.name] { if let part, !parts.contains(part) { parts.append(part) } }
        place.value = parts.joined(separator: " ")
      }
      named.signal()
    }
    _ = named.wait(timeout: .now() + 5)
    geocoder.cancelGeocode()
    guard access == .granted, coarse || !approximate else { throw Failure.refused("permission_denied") }
    return KeeDeviceData.clip(place.value, 500)
  }
  private func locate() throws -> [String: Any] {
    let (location, coarse) = try fix()
    return [
      "latitude": (location.coordinate.latitude * 1_000_000).rounded() / 1_000_000,
      "longitude": (location.coordinate.longitude * 1_000_000).rounded() / 1_000_000,
      "accuracyMeters": max(0, location.horizontalAccuracy.rounded()), "place": try named(location, coarse: coarse),
      "capturedAt": KeeDeviceSystem.stamp(location.timestamp)
    ]
  }

  @available(iOS 16.0, *)
  private func weather() throws -> [String: Any] {
    let (location, coarse) = try fix()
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
      "place": try named(location, coarse: coarse), "capturedAt": KeeDeviceSystem.stamp(current.date),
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
  private func remind(willCommit: () -> Bool) throws -> String {
    guard let calendarPlan else { throw Failure.invalid }
    let calendar = try calendarPlan.resolve()
    let reminder = EKReminder(eventStore: events)
    reminder.calendar = calendar; reminder.title = text; reminder.notes = notes
    if let destination {
      let place = EKStructuredLocation(title: destination.place)
      place.geoLocation = CLLocation(latitude: destination.coordinate.latitude, longitude: destination.coordinate.longitude)
      place.radius = 0
      let alarm = EKAlarm(relativeOffset: 0)
      alarm.structuredLocation = place
      alarm.proximity = destination.proximity
      reminder.addAlarm(alarm)
    } else if let date {
      var gregorian = Calendar(identifier: .gregorian)
      gregorian.timeZone = calendarPlan.timeZone
      let due = gregorian.dateComponents([.calendar, .timeZone, .year, .month, .day, .hour, .minute, .second], from: date)
      reminder.startDateComponents = due
      reminder.dueDateComponents = due
      reminder.addAlarm(calendarPlan.frequency == .once ? EKAlarm(absoluteDate: date) : EKAlarm(relativeOffset: 0))
    }
    calendarPlan.apply(to: reminder)
    guard willCommit() else { throw Failure.invalid }
    try events.save(reminder, commit: true)
    try calendarPlan.verify(reminder, destination: calendar, title: text)
    return KeeDeviceData.clip(reminder.calendarItemIdentifier, 512)
  }

  static func scheduledDate(_ date: Date?, asOf now: Date = Date()) throws -> Date {
    guard let date else { throw Failure.invalid }
    let delay = date.timeIntervalSince(now)
    guard delay > 5, delay <= 366 * 86400 else { throw Failure.refused("schedule_expired") }
    return date
  }

  private func notify(willCommit: () -> Bool) throws -> String {
    guard let accountScope else { throw Failure.invalid }
    let content = UNMutableNotificationContent()
    if #available(iOS 16, *) { content.filterCriteria = KeeReminderFocusFilter.criterion }
    content.title = text; content.body = notes ?? ""; content.sound = .default
    let id = UUID().uuidString.lowercased(), failed = Box<Bool>(), done = DispatchSemaphore(value: 0)
    let now = Date()
    let target = try Self.scheduledDate(date, asOf: now)
    let delay = target.timeIntervalSince(now)
    content.userInfo = ["keeco.scope": accountScope, "keeco.at": ISO8601DateFormatter().string(from: target)]
    let trigger = UNTimeIntervalNotificationTrigger(timeInterval: delay, repeats: false)
    guard willCommit() else { throw Failure.invalid }
    UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "keeco.device." + id, content: content, trigger: trigger)) { failed.value = $0 != nil; done.signal() }
    guard done.wait(timeout: .now() + 20) == .success else { throw Failure.refused("write_unverified") }
    guard failed.value == false else { throw Failure.invalid }
    return id
  }
}
