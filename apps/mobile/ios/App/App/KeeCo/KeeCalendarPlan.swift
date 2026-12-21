import EventKit
import Foundation

/// The device owner alone chooses a destination and a repeat rule. The model and
/// the web view never supply a calendar identifier or receive the list of choices.
final class KeeCalendarPlan {
  typealias Failure = KeeDeviceData.Failure
  enum Frequency: String, CaseIterable {
    case once = "不重复"
    case daily = "每天，共 7 次"
    case weekly = "每周，共 4 次"
    var count: Int { self == .daily ? 7 : self == .weekly ? 4 : 1 }
    var unit: EKRecurrenceFrequency { self == .weekly ? .weekly : .daily }
  }
  // A whole-day interval names civil dates, independent of the phone's current offset.
  // EventKit uses local day boundaries and an exclusive end, including across DST changes.
  static func day(_ raw: Any?, instant: Date, timeZone: TimeZone) throws -> Date {
    guard let text = raw as? String,
      text.range(of: #"\A\d{4}-\d{2}-\d{2}T00:00(?::00(?:\.0+)?)?(Z|[+-]\d{2}:?\d{2})\z"#, options: .regularExpression) != nil
    else { throw Failure.invalid }
    let date = String(text.prefix(10))
    let offset = text.dropFirst(11)
    guard let zone = offset.firstIndex(where: { $0 == "Z" || $0 == "+" || $0 == "-" }),
      ISO8601DateFormatter().date(from: date + "T00:00:00" + String(offset[zone...])) == instant else { throw Failure.invalid }
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = timeZone
    let parts = date.split(separator: "-").compactMap { Int($0) }
    guard parts.count == 3,
      let value = calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2])),
      calendar.component(.year, from: value) == parts[0], calendar.component(.month, from: value) == parts[1],
      calendar.component(.day, from: value) == parts[2] else { throw Failure.invalid }
    return calendar.startOfDay(for: value)
  }

  static func exclusiveEnd(of event: EKEvent) -> Date? {
    guard let end = event.endDate else { return nil }
    guard event.isAllDay else { return end }
    // EventKit can normalize a midnight end to 23:59:59 of the included day.
    // Only bridge the last second, without treating an already-exclusive end as another day.
    let next = end.addingTimeInterval(1)
    return Calendar.current.startOfDay(for: next) == next ? next : end
  }

  static func dayRange(from start: Date, to end: Date) -> String {
    let format = KeeDeviceData.reviewDate(.none)
    let last = end.addingTimeInterval(-1)
    let first = format.string(from: start)
    return Calendar.current.isDate(start, inSameDayAs: last) ? first : first + " – " + format.string(from: last)
  }
  struct Destination: Equatable {
    let id: String
    let sourceID: String
    let name: String
    let source: String
    var display: String

    init?(_ calendar: EKCalendar, entity: EKEntityType) {
      let title = calendar.title
      guard calendar.allowsContentModifications, !calendar.isSubscribed,
        calendar.allowedEntityTypes.contains(entity == .event ? .event : .reminder),
        let owner = calendar.source, !title.isEmpty,
        title.rangeOfCharacter(from: .controlCharacters.union(.newlines)) == nil else { return nil }
      id = calendar.calendarIdentifier
      sourceID = owner.sourceIdentifier
      name = title
      source = owner.sourceType == .local ? "本机" : owner.title
      guard !source.isEmpty, source.rangeOfCharacter(from: .controlCharacters.union(.newlines)) == nil else { return nil }
      display = name + " · " + source
    }
  }
  private var store: EKEventStore { KeeDeviceData.events }
  let entity: EKEntityType
  let timed: Bool
  let requireChoice: Bool
  let timeZone = TimeZone.current
  var label: String { entity == .event ? "日历" : "清单" }
  private(set) var choices = [Destination]()
  private(set) var selected: Destination?
  private(set) var opaqueCalendar: EKCalendar?
  private(set) var frequency = Frequency.once
  private(set) var writeOnly = false
  private(set) var reviewed = false
  var allowsRepeat: Bool { reviewed && !writeOnly && timed }
  var canSubmit: Bool {
    if !reviewed { return !requireChoice }
    return writeOnly ? (!requireChoice || opaqueCalendar != nil) : selected != nil
  }
  var destination: String {
    if !reviewed { return requireChoice ? "授权后选择" : "系统默认 · 授权后可选" }
    if writeOnly { return opaqueCalendar == nil ? (requireChoice ? "请选择" : "系统默认") : "已在系统中选择" }
    return selected?.display ?? (choices.isEmpty ? "没有可写的" + label : "请选择")
  }
  var hint: String {
    if writeOnly { return "仅有写入权限，保存后无法读取日程。" }
    if !reviewed { return "可点按\(label)选择保存位置。" }
    let item = entity == .event ? "日程" : "提醒"
    return frequency == .once ? "将向所选\(label)添加一条\(item)。" : "将向所选\(label)添加共 \(frequency.count) 次\(item)。"
  }
  func time(_ date: Date, day: Bool = true) -> String {
    let calendar = Calendar.current
    let format = KeeDeviceData.reviewDate(calendar.component(.second, from: date) == 0 ? .short : .medium)
    format.timeZone = timeZone
    let prefix = calendar.isDateInTomorrow(date) ? "明天 " : calendar.isDateInToday(date) ? "今天 " : ""
    if !day || !prefix.isEmpty { format.dateStyle = .none }
    return (day ? prefix : "") + format.string(from: date)
  }
  init(_ entity: EKEntityType, timed: Bool, input: [String: Any]) throws {
    self.entity = entity
    self.timed = timed
    requireChoice = input["chooseOnDevice"] != nil
    if requireChoice {
      guard let flag = input["chooseOnDevice"] as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID(),
        flag.boolValue else { throw Failure.invalid }
    }
  }

  private var hasWriteOnly: Bool {
    if #available(iOS 17.0, *) { return EKEventStore.authorizationStatus(for: entity) == .writeOnly }
    return false
  }
  static func fullAccess(_ entity: EKEntityType) -> Bool {
    if #available(iOS 17.0, *) { return EKEventStore.authorizationStatus(for: entity) == .fullAccess }
    return EKEventStore.authorizationStatus(for: entity) == .authorized
  }
  private var hasFullAccess: Bool { Self.fullAccess(entity) }
  private var defaultCalendar: EKCalendar? {
    entity == .event ? store.defaultCalendarForNewEvents : store.defaultCalendarForNewReminders()
  }

  func load() {
    guard !reviewed, hasFullAccess || hasWriteOnly else { return }
    reviewed = true
    writeOnly = hasWriteOnly
    // In write-only mode calendar enumeration exposes only a virtual calendar.
    guard !writeOnly else { return }
    choices = store.calendars(for: entity).compactMap { Destination($0, entity: entity) }
      .sorted { ($0.display, $0.id) < ($1.display, $1.id) }
    let duplicates = Dictionary(grouping: choices, by: \.display)
    for index in choices.indices {
      let item = choices[index]
      if let same = duplicates[item.display], same.count > 1, let position = same.firstIndex(of: item) {
        choices[index].display += "（\(position + 1)）"
      }
    }
    if !requireChoice {
      let defaultID = defaultCalendar?.calendarIdentifier
      selected = choices.first { $0.id == defaultID }
    }
  }

  func choose(_ target: Destination) {
    if choices.contains(target) { selected = target }
  }
  func choose(_ calendar: EKCalendar) {
    if writeOnly { opaqueCalendar = calendar }
  }
  func repeatEvery(_ value: Frequency) {
    if allowsRepeat { frequency = value }
  }

  func resolve() throws -> EKCalendar {
    guard canSubmit, timeZone == .current else { throw Failure.refused("target_changed") }
    guard hasFullAccess || hasWriteOnly else { throw Failure.refused("permission_denied") }
    if reviewed, writeOnly != hasWriteOnly { throw Failure.refused("target_changed") }
    if hasWriteOnly {
      guard entity == .event, frequency == .once,
        let target = opaqueCalendar ?? defaultCalendar else { throw Failure.refused("target_changed") }
      return target
    }
    if !reviewed {
      guard let target = defaultCalendar, Destination(target, entity: entity) != nil else { throw Failure.refused("target_changed") }
      return target
    }
    guard let selected, let target = store.calendar(withIdentifier: selected.id),
      let current = Destination(target, entity: entity),
      current.sourceID == selected.sourceID, current.source == selected.source, current.name == selected.name
    else { throw Failure.refused("target_changed") }
    return target
  }

  func apply(to item: EKCalendarItem) {
    guard frequency != .once else { return }
    item.addRecurrenceRule(EKRecurrenceRule(recurrenceWith: frequency.unit, interval: 1,
      end: EKRecurrenceEnd(occurrenceCount: frequency.count)))
  }

  struct EventValues {
    let start: Date
    let end: Date
    let allDay: Bool
    let notes: String?
    let location: String?

    func matches(_ event: EKEvent) -> Bool {
      event.startDate == start && event.isAllDay == allDay && KeeCalendarPlan.exclusiveEnd(of: event) == end
        && (event.notes ?? "") == (notes ?? "") && (event.location ?? "") == (location ?? "")
    }
  }

  // Saving has already committed. An inconclusive read must never invite an automatic retry.
  func verify(_ item: EKCalendarItem, destination: EKCalendar, title: String, expected: EventValues? = nil) throws {
    let uncertain = Failure.refused("write_unverified")
    let identifier = item.calendarItemIdentifier
    guard !identifier.isEmpty else { throw uncertain }
    if hasWriteOnly && item is EKEvent && frequency == .once && (!reviewed || writeOnly) { return }
    guard hasFullAccess, let saved = store.calendarItem(withIdentifier: identifier),
      saved.calendar?.calendarIdentifier == destination.calendarIdentifier, saved.title == title else { throw uncertain }
    if frequency != .once {
      guard let rules = saved.recurrenceRules, rules.count == 1, let rule = rules.first,
        rule.frequency == frequency.unit, rule.interval == 1, rule.recurrenceEnd?.occurrenceCount == frequency.count else { throw uncertain }
    } else if saved.hasRecurrenceRules { throw uncertain }
    if let original = item as? EKEvent {
      guard let event = saved as? EKEvent, event.isAllDay == original.isAllDay,
        event.startDate == original.startDate, let end = Self.exclusiveEnd(of: event), end == Self.exclusiveEnd(of: original),
        expected?.matches(event) != false else { throw uncertain }
    } else if let original = item as? EKReminder {
      guard let reminder = saved as? EKReminder else { throw uncertain }
      if let due = original.dueDateComponents {
        guard let restored = reminder.dueDateComponents, restored.year == due.year,
          restored.month == due.month, restored.day == due.day, restored.hour == due.hour,
          restored.minute == due.minute, reminder.hasAlarms else { throw uncertain }
      }
      if let location = original.alarms?.first?.structuredLocation {
        guard let alarm = reminder.alarms?.first, alarm.proximity == original.alarms?.first?.proximity,
          alarm.structuredLocation?.title == location.title else { throw uncertain }
      }
    } else { throw uncertain }
  }
}
