import Contacts
import EventKit
import Foundation

/// A change always has its own on-device review. Neither an earlier read nor a task
/// approval can name the exact native record and its current values.
final class KeeDeviceUpdate {
  typealias Failure = KeeDeviceData.Failure
  private let ref: String
  private let fields: [String: String]
  private let range: (Date, Date)?
  private let isEvent: Bool
  private let deleting: Bool
  private var eventBefore: EventState?
  private var contactBefore: ContactState?
  private(set) var review: KeeDeviceReview?

  init(_ action: String, _ input: [String: Any]) throws {
    guard ["event.update", "contact.update", "contact.delete"].contains(action),
      let reference = input["ref"] as? String, !reference.isEmpty, reference.utf16.count <= 512 else { throw Failure.invalid }
    ref = reference
    isEvent = action == "event.update"
    deleting = action == "contact.delete"
    if deleting && input.count != 1 { throw Failure.invalid }
    let keys: [String: Int] = isEvent ? ["title": 500, "location": 500, "notes": 2000] :
      ["organization": 200, "addPhoneNumber": 33, "addEmailAddress": 320]
    let timeKeys: Set<String> = ["startAt", "startMs", "endAt", "endMs"]
    var changes: [String: String] = [:]
    for (key, value) in input where key != "ref" && !(isEvent && timeKeys.contains(key)) {
      guard let limit = keys[key], let value = value as? String, value.utf16.count <= limit else { throw Failure.invalid }
      switch key {
      case "title":
        guard !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw Failure.invalid }
      case "addPhoneNumber":
        guard value.range(of: #"\A\+?[0-9][0-9 ()-]{0,31}\z"#, options: .regularExpression) != nil else { throw Failure.invalid }
      case "addEmailAddress":
        guard value.range(of: #"\A[^\s@]+@[^\s@]+\.[^\s@]+\z"#, options: .regularExpression) != nil else { throw Failure.invalid }
      default: break
      }
      changes[key] = value
    }
    fields = changes
    if isEvent, !timeKeys.isDisjoint(with: input.keys) {
      func date(_ key: String) throws -> Date {
        guard let string = input[key + "At"] as? String, string.utf8.count <= 64 else { throw Failure.invalid }
        let iso = ISO8601DateFormatter()
        if string.contains(".") { iso.formatOptions.insert(.withFractionalSeconds) }
        guard let value = iso.date(from: string), (0...4102444800).contains(value.timeIntervalSince1970) else { throw Failure.invalid }
        if let raw = input[key + "Ms"] {
          guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
            abs(number.doubleValue - value.timeIntervalSince1970 * 1000) < 1 else { throw Failure.invalid }
        }
        return value
      }
      let start = try date("start"), end = try date("end")
      guard end > start, end.timeIntervalSince(start) <= 31 * 86400 else { throw Failure.invalid }
      range = (start, end)
    } else { range = nil }
    guard deleting || !changes.isEmpty || range != nil else { throw Failure.invalid }
  }

  func prepare() throws -> KeeDeviceReview {
    let result = try isEvent ? prepareEvent() : prepareContact()
    review = result
    return result
  }

  func save(willCommit: () -> Bool = { true }) throws -> String {
    guard review != nil else { throw Failure.invalid }
    defer { review = nil }
    return try isEvent ? saveEvent(willCommit: willCommit) : saveContact(willCommit: willCommit)
  }

  private struct EventState: Equatable {
    let id, calendarID, sourceID, calendar, source: String
    let modified: Date?
    let allDay: Bool
    var title, location, notes: String
    var start, end: Date

    init?(_ event: EKEvent) {
      guard let calendar = event.calendar, calendar.allowsContentModifications, !calendar.isSubscribed,
        !event.hasRecurrenceRules, !event.isDetached, !event.hasAttendees, event.organizer?.isCurrentUser != false,
        event.status != .canceled, let source = calendar.source, let start = event.startDate, let end = event.endDate else { return nil }
      id = event.calendarItemIdentifier
      calendarID = calendar.calendarIdentifier
      sourceID = source.sourceIdentifier
      self.calendar = calendar.title
      self.source = source.sourceType == .local ? "" : source.title
      modified = event.lastModifiedDate
      allDay = event.isAllDay
      title = event.title ?? ""
      location = event.location ?? ""
      notes = event.notes ?? ""
      self.start = start
      self.end = end
    }
  }

  private func changed(_ state: EventState) -> EventState {
    var next = state
    if let range { (next.start, next.end) = range }
    next.title = fields["title"] ?? state.title
    next.location = fields["location"] ?? state.location
    next.notes = fields["notes"] ?? state.notes
    return next
  }

  private func prepareEvent() throws -> KeeDeviceReview {
    guard let event = KeeDeviceData.event(ref), let before = EventState(event.item),
      range == nil || !before.allDay else { throw Failure.invalid }
    let next = changed(before)
    guard next != before else { throw Failure.invalid }
    eventBefore = before
    func period(_ state: EventState) -> String {
      let calendar = Calendar.current
      let start = state.start, end = state.end
      let clock = DateFormatter()
      clock.locale = Locale(identifier: "zh_CN")
      let subsecond = [start, end].contains { calendar.component(.nanosecond, from: $0) > 0 }
      let seconds = [start, end].contains { calendar.component(.second, from: $0) > 0 }
      clock.dateFormat = subsecond ? "HH:mm:ss.SSS" : seconds ? "HH:mm:ss" : "HH:mm"
      let day = KeeDeviceData.reviewDate(.none)
      day.doesRelativeDateFormatting = true
      if state.allDay {
        let last = end.addingTimeInterval(-1)
        let same = calendar.isDate(start, inSameDayAs: last)
        return day.string(from: start) + (same ? "" : " – " + day.string(from: last)) + " 全天"
      }
      if calendar.timeZone.secondsFromGMT(for: start) != calendar.timeZone.secondsFromGMT(for: end) {
        clock.dateFormat += " OOOO"
      }
      let until = calendar.isDate(start, inSameDayAs: end) ? "" : day.string(from: end) + " "
      return day.string(from: start) + " " + clock.string(from: start) + " – " + until + clock.string(from: end)
    }
    var values: [(String, String?)] = [("日历", before.calendar), ("账户", before.source), ("原时间", period(before))]
    if next.title != before.title { values.append(("新标题", next.title)) }
    if range != nil { values.append(("改为", period(next))) }
    if next.location != before.location {
      values.append(("原地点", before.location.isEmpty ? "无" : before.location))
      values.append(("新地点", next.location.isEmpty ? "清空" : next.location))
    }
    if next.notes != before.notes {
      values.append(("原备注", before.notes.isEmpty ? "无" : before.notes))
      values.append(("新备注", next.notes.isEmpty ? "清空" : next.notes))
    }
    return .init(event.title, symbol: "calendar", action: "保存修改", fields: values,
      hint: "仅更新这一条日程，其他内容保持不变。", source: "系统日历", changedFields: ["改为", "新标题", "新地点", "新备注"])
  }

  private func saveEvent(willCommit: () -> Bool) throws -> String {
    guard let before = eventBefore, let event = KeeDeviceData.event(ref)?.item, EventState(event) == before else {
      throw Failure.refused("target_changed")
    }
    let next = changed(before)
    // The store is shared. Check the job before mutating the live EventKit object.
    guard KeeCalendarPlan.fullAccess(.event) else { throw Failure.refused("permission_denied") }
    guard willCommit() else { throw Failure.invalid }
    if fields["title"] != nil { event.title = next.title }
    if fields["location"] != nil { event.location = next.location }
    if fields["notes"] != nil { event.notes = next.notes }
    if range != nil { event.startDate = next.start; event.endDate = next.end }
    try KeeDeviceData.events.save(event, span: .thisEvent, commit: true)
    let updated = KeeDeviceData.eventRef(event)
    guard let actual = KeeDeviceData.event(updated)?.item, let saved = EventState(actual),
      saved.id == next.id, saved.calendarID == next.calendarID, saved.sourceID == next.sourceID, saved.title == next.title,
      saved.start == next.start, saved.end == next.end, saved.allDay == next.allDay,
      saved.notes == next.notes, saved.location == next.location else { throw Failure.refused("write_unverified") }
    return updated
  }

  private struct Labeled: Equatable {
    let label: String?
    let value: String
    var display: String {
      guard let label, !label.isEmpty else { return value }
      return CNLabeledValue<NSString>.localizedString(forLabel: label) + " · " + value
    }
  }

  private struct ContactState: Equatable {
    let id, containerID, container, name, organization: String
    let phones, emails: [Labeled]
    init(_ item: CNContact, _ account: CNContainer) {
      id = item.identifier
      containerID = account.identifier
      container = account.type == .local ? "本机" : account.name
      name = CNContactFormatter.string(from: item, style: .fullName) ?? ""
      organization = item.organizationName
      phones = item.phoneNumbers.map { Labeled(label: $0.label, value: $0.value.stringValue) }
      emails = item.emailAddresses.map { Labeled(label: $0.label, value: $0.value as String) }
    }
  }

  private let contacts = CNContactStore()

  private func target() throws -> (CNContact, ContactState) {
    // Unified contact identifiers can represent multiple accounts. Inspect only identifiers
    // when counting linked cards, then fetch fields for the single writable candidate.
    let access = CNContactStore.authorizationStatus(for: .contacts)
    guard KeeDeviceData.contactAccess(access) == .granted else { throw Failure.refused("permission_denied") }
    let unified: CNContact
    do {
      unified = try contacts.unifiedContact(withIdentifier: ref, keysToFetch: [CNContactIdentifierKey as CNKeyDescriptor])
    } catch {
      if #available(iOS 18.0, *), access == .limited { throw Failure.refused("permission_denied") }
      throw error
    }
    guard unified.identifier == ref else { throw Failure.invalid }
    let ids = CNContactFetchRequest(keysToFetch: [CNContactIdentifierKey as CNKeyDescriptor])
    ids.unifyResults = false
    var links: [String] = []
    try contacts.enumerateContacts(with: ids) { item, stop in
      if item.identifier == unified.identifier || unified.isUnifiedWithContact(withIdentifier: item.identifier) {
        links.append(item.identifier)
        if links.count > 1 { stop.pointee = true }
      }
    }
    guard links.count == 1, let id = links.first else { throw Failure.invalid }
    let containers = try contacts.containers(matching: CNContainer.predicateForContainerOfContact(withIdentifier: id))
    guard containers.count == 1, let container = containers.first, container.type != .unassigned,
      container.type == .local || !container.name.isEmpty else { throw Failure.invalid }
    let matches = try Self.rawContacts(contacts, id: id, keys: KeeDeviceData.contactKeys)
    guard matches.count == 1, let item = matches.first, item.identifier == id else { throw Failure.invalid }
    return (item, ContactState(item, container))
  }

  private func prepareContact() throws -> KeeDeviceReview {
    let (_, before) = try target()
    let phone = fields["addPhoneNumber"], email = fields["addEmailAddress"], org = fields["organization"]
    guard let title = [before.name, before.organization, before.phones.first?.value, before.emails.first?.value]
      .compactMap({ KeeDeviceData.reviewName($0, id: before.id) }).first,
      deleting || phone != nil || email != nil || org != before.organization else { throw Failure.invalid }
    if deleting {
      contactBefore = before
      return .init(title, symbol: "person.badge.minus", action: "删除联系人", fields: [
        ("账户", before.container), ("单位", before.organization),
        ("电话", before.phones.map(\.display).joined(separator: "\n")),
        ("邮箱", before.emails.map(\.display).joined(separator: "\n"))
      ], source: "系统通讯录")
    }
    if let phone, before.phones.contains(where: { $0.value.filter(\.isNumber) == phone.filter(\.isNumber) }) { throw Failure.invalid }
    if let email, before.emails.contains(where: { $0.value.caseInsensitiveCompare(email) == .orderedSame }) { throw Failure.invalid }
    contactBefore = before
    let values: [(String, String?)] = [
      ("账户", before.container), ("原单位", before.organization.isEmpty ? "无" : before.organization),
      ("原电话", before.phones.map(\.display).joined(separator: "\n")), ("原邮箱", before.emails.map(\.display).joined(separator: "\n")),
      ("新单位", org.map { $0.isEmpty ? "清空" : $0 }), ("新增电话", phone), ("新增邮箱", email)
    ]
    return .init(title, symbol: "person", action: "保存修改", fields: values, hint: "保留已有电话、邮箱和标签。",
      source: "系统通讯录", changedFields: ["新单位", "新增电话", "新增邮箱"])
  }

  private func saveContact(willCommit: () -> Bool) throws -> String {
    let targetNow: (CNContact, ContactState)
    do { targetNow = try target() }
    catch Failure.refused(let code) { throw Failure.refused(code) }
    catch { throw Failure.refused("target_changed") }
    let (item, current) = targetNow
    guard let before = contactBefore, current == before,
      let edited = item.mutableCopy() as? CNMutableContact else { throw Failure.refused("target_changed") }
    if let org = fields["organization"] { edited.organizationName = org }
    if let number = fields["addPhoneNumber"] {
      edited.phoneNumbers.append(CNLabeledValue(label: CNLabelOther, value: CNPhoneNumber(stringValue: number)))
    }
    if let email = fields["addEmailAddress"] {
      edited.emailAddresses.append(CNLabeledValue(label: CNLabelOther, value: email as NSString))
    }
    // Contacts has no per-card writable flag. One save request lets the system reject
    // a read-only card or container without moving or recreating the contact.
    let request = CNSaveRequest()
    if deleting { request.delete(edited) }
    else { request.update(edited) }
    let access = CNContactStore.authorizationStatus(for: .contacts)
    guard KeeDeviceData.contactAccess(access) == .granted else { throw Failure.refused("permission_denied") }
    guard willCommit() else { throw Failure.invalid }
    do { try contacts.execute(request) }
    catch let error as CNError where error.code == .authorizationDenied { throw Failure.refused("permission_denied") }
    if deleting {
      // A disappearing grant must not look like a successful deletion.
      guard let rows = try? Self.rawContacts(contacts, id: before.id, keys: [CNContactIdentifierKey as CNKeyDescriptor]),
        rows.isEmpty, CNContactStore.authorizationStatus(for: .contacts) == access else {
        throw Failure.refused("write_unverified")
      }
      return ref
    }
    guard let (_, actual) = try? target(), actual.id == before.id, actual.containerID == before.containerID,
      actual.organization == edited.organizationName,
      actual.phones == edited.phoneNumbers.map({ Labeled(label: $0.label, value: $0.value.stringValue) }),
      actual.emails == edited.emailAddresses.map({ Labeled(label: $0.label, value: $0.value as String) }) else {
      throw Failure.refused("write_unverified")
    }
    return ref
  }

  static func rawContacts(_ store: CNContactStore, id: String, keys: [CNKeyDescriptor]) throws -> [CNContact] {
    let query = CNContactFetchRequest(keysToFetch: keys)
    query.unifyResults = false
    query.predicate = CNContact.predicateForContacts(withIdentifiers: [id])
    var matches: [CNContact] = []
    try store.enumerateContacts(with: query) { item, _ in matches.append(item) }
    return matches
  }
}
