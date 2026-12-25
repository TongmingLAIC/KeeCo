import Contacts
import EventKit
import Foundation

// One JSON request on stdin, one JSON reply on stdout. The desktop host checks both against
// packages/contracts/src/system-records.ts. No paths, scripts or credentials are accepted.
// Only a `request` may show the system's permission prompt.

typealias JSON = [String: Any]

func emit(_ value: JSON) -> Never {
    if let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) {
        FileHandle.standardOutput.write(data)
    }
    exit(0)
}

struct Refusal: Error {
    let reason: String
    init(_ reason: String) { self.reason = reason }
}

func clip(_ value: String?, _ limit: Int) -> String {
    guard let value else { return "" }
    guard value.utf16.count > limit else { return value }
    var result = String(value.prefix(limit))
    while result.utf16.count > limit { result.removeLast() }
    return result
}

// MARK: Dates

/// Civil dates and local clock times use this computer's own time zone.
let gregorian: Calendar = {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = .current
    return calendar
}()

func instant(_ value: Any?) throws -> Date {
    guard let text = value as? String, text.utf8.count <= 64 else { throw Refusal("invalid") }
    let format = ISO8601DateFormatter()
    format.formatOptions = text.contains(".")
        ? [.withInternetDateTime, .withFractionalSeconds] : [.withInternetDateTime]
    guard let date = format.date(from: text) else { throw Refusal("invalid") }
    return date
}

func civilDate(_ value: Any?) throws -> DateComponents {
    guard let text = value as? String else { throw Refusal("invalid") }
    let parts = text.prefix(10).split(separator: "-").compactMap { Int($0) }
    guard parts.count == 3 else { throw Refusal("invalid") }
    let components = DateComponents(year: parts[0], month: parts[1], day: parts[2])
    guard let date = gregorian.date(from: components),
        gregorian.dateComponents([.year, .month, .day], from: date) == components
    else { throw Refusal("invalid") }
    return components
}

func stamp(_ date: Date) -> String {
    let format = ISO8601DateFormatter()
    format.formatOptions = [.withInternetDateTime]
    format.timeZone = .current
    return format.string(from: date)
}

func dateText(_ components: DateComponents) -> String {
    String(format: "%04d-%02d-%02d", components.year ?? 0, components.month ?? 0, components.day ?? 0)
}

// MARK: Access

/// EventKit allows a process only a few stores.
let events = EKEventStore()
let contacts = CNContactStore()

func access(_ domain: String) -> String {
    if domain == "contacts" {
        switch CNContactStore.authorizationStatus(for: .contacts) {
        case .authorized: return "granted"
        case .notDetermined: return "not-determined"
        case .restricted: return "restricted"
        default: return "denied"
        }
    }
    let status = EKEventStore.authorizationStatus(for: domain == "calendar" ? .event : .reminder)
    if #available(macOS 14.0, iOS 17.0, *) {
        if status == .fullAccess { return "granted" }
        // Write-only access cannot read a write back, so the person is asked for full access.
        if status == .writeOnly { return "not-determined" }
    } else if status == .authorized { return "granted" }
    switch status {
    case .notDetermined: return "not-determined"
    case .restricted: return "restricted"
    default: return "denied"
    }
}

func requestAccess(_ domain: String) {
    var finished = false
    let done = { (_: Bool, _: Error?) -> Void in DispatchQueue.main.async { finished = true } }
    if domain == "contacts" {
        contacts.requestAccess(for: .contacts, completionHandler: done)
    } else if #available(macOS 14.0, iOS 17.0, *) {
        if domain == "calendar" { events.requestFullAccessToEvents(completion: done) }
        else { events.requestFullAccessToReminders(completion: done) }
    } else {
        events.requestAccess(to: domain == "calendar" ? .event : .reminder, completion: done)
    }
    let deadline = Date().addingTimeInterval(170)
    while !finished && Date() < deadline {
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
    }
}

func requireAccess(_ domain: String) throws {
    let current = access(domain)
    guard current == "granted" else {
        throw Refusal(current == "restricted" ? "restricted" : "denied")
    }
}

// MARK: Input

struct Input {
    let values: JSON
    func has(_ key: String) -> Bool { values[key] != nil }
    func text(_ key: String) -> String? { values[key] as? String }
    func number(_ key: String) -> Int? { values[key] as? Int }
    func flag(_ key: String) -> Bool? { values[key] as? Bool }
    func object(_ key: String) -> Input? { (values[key] as? JSON).map(Input.init) }
    func texts(_ key: String) -> [String] { values[key] as? [String] ?? [] }
    /// The reference and the title a caller read earlier.
    func named(_ key: String) throws -> (ref: String, title: String) {
        guard let value = object(key), let ref = value.text("ref"), let title = value.text("title")
        else { throw Refusal("invalid") }
        return (ref, title)
    }
}

func page(_ input: Input, _ all: [JSON]) throws -> JSON {
    let (offset, limit) = try pageBounds(input)
    guard offset <= all.count else { throw Refusal("invalid") }
    var result: JSON = ["status": "records", "records": Array(all[offset..<min(offset + limit, all.count)])]
    if offset + limit < all.count { result["cursor"] = String(offset + limit) }
    return result
}

/// The number of leading rows a page can need. One more shows that another page follows.
func needed(_ input: Input) throws -> Int {
    let (offset, limit) = try pageBounds(input)
    return offset + limit + 1
}

func pageBounds(_ input: Input) throws -> (Int, Int) {
    let limit = input.number("limit") ?? 50
    guard (1...100).contains(limit) else { throw Refusal("invalid") }
    guard let cursor = input.text("cursor") else { return (0, limit) }
    guard let offset = Int(cursor), offset > 0, offset < Int.max - limit else { throw Refusal("invalid") }
    return (offset, limit)
}

func written(_ record: JSON?) -> JSON {
    record.map { ["status": "written", "record": $0] } ?? ["status": "written"]
}

// MARK: Calendars and reminder lists

func isWritable(_ calendar: EKCalendar) -> Bool {
    calendar.allowsContentModifications && !calendar.isSubscribed
}

func calendarRecords(_ entity: EKEntityType) -> [JSON] {
    events.calendars(for: entity)
        .sorted { ($0.title, $0.calendarIdentifier) < ($1.title, $1.calendarIdentifier) }
        .map {
            [
                "ref": clip($0.calendarIdentifier, 512), "title": clip($0.title, 500),
                "account": clip($0.source?.title, 500), "writable": isWritable($0),
            ]
        }
}

func calendar(_ key: String, _ entity: EKEntityType, _ input: Input) throws -> EKCalendar {
    let (ref, title) = try input.named(key)
    guard let found = events.calendars(for: entity).first(where: { $0.calendarIdentifier == ref }),
        clip(found.title, 500) == title
    else { throw Refusal("changed") }
    return found
}

/// Where a new record goes: the named one, or the person's own default.
func destination(_ key: String, _ entity: EKEntityType, _ input: Input) throws -> EKCalendar {
    let target = input.has(key)
        ? try calendar(key, entity, input)
        : entity == .event ? events.defaultCalendarForNewEvents : events.defaultCalendarForNewReminders()
    guard let target, isWritable(target) else { throw Refusal("read-only") }
    return target
}

func recurrence(_ input: Input) throws -> EKRecurrenceRule? {
    guard let rule = input.object("repeat") else { return nil }
    let units: [String: EKRecurrenceFrequency] = [
        "day": .daily, "week": .weekly, "month": .monthly, "year": .yearly,
    ]
    guard let unit = units[rule.text("every") ?? ""] else { throw Refusal("invalid") }
    var end: EKRecurrenceEnd?
    if let count = rule.number("count") { end = EKRecurrenceEnd(occurrenceCount: count) }
    if rule.has("until") {
        // The named date still belongs to the series.
        guard let date = gregorian.date(from: try civilDate(rule.values["until"])),
            let last = gregorian.date(byAdding: DateComponents(day: 1, second: -1), to: date)
        else { throw Refusal("invalid") }
        end = EKRecurrenceEnd(end: last)
    }
    return EKRecurrenceRule(recurrenceWith: unit, interval: rule.number("interval") ?? 1, end: end)
}

/// Runs a write and reports a system refusal that left the store unchanged.
func store(_ write: () throws -> Void) throws {
    do { try write() } catch let error as EKError {
        switch error.code {
        case .eventStoreNotAuthorized: throw Refusal("denied")
        case .calendarReadOnly, .calendarDoesNotAllowEvents, .calendarDoesNotAllowReminders,
            .calendarHasNoSource, .calendarIsImmutable:
            throw Refusal("read-only")
        case .datesInverted, .noStartDate, .noEndDate, .recurringReminderRequiresDueDate:
            throw Refusal("invalid")
        default: throw Refusal("unverified")
        }
    }
}

// MARK: Events

/// EventKit can keep a whole-day end as 23:59:59 of the last day; records exclude the last day.
func exclusiveEnd(_ event: EKEvent) -> Date {
    guard event.isAllDay else { return event.endDate }
    let next = event.endDate.addingTimeInterval(1)
    return gregorian.startOfDay(for: next) == next ? next : event.endDate
}

func eventRef(_ event: EKEvent) -> String {
    // The start separates the occurrences of a series.
    clip(event.calendarItemIdentifier + "|" + String(Int64(event.startDate.timeIntervalSince1970 * 1000)), 512)
}

func eventTitle(_ event: EKEvent) -> String {
    let title = clip(event.title, 500)
    return title.isEmpty ? "未命名日程" : title
}

func eventRecord(_ event: EKEvent) -> JSON {
    [
        "ref": eventRef(event), "calendar": clip(event.calendar?.title, 500), "title": eventTitle(event),
        "startsAt": stamp(event.startDate), "endsAt": stamp(exclusiveEnd(event)), "allDay": event.isAllDay,
        "location": clip(event.location, 500), "notes": clip(event.notes, 2000),
        "recurring": event.hasRecurrenceRules || event.isDetached,
    ]
}

func findEvent(_ ref: String) -> EKEvent? {
    guard let cut = ref.lastIndex(of: "|"), let ms = Double(ref[ref.index(after: cut)...]) else { return nil }
    let at = Date(timeIntervalSince1970: ms / 1000)
    let window = events.predicateForEvents(
        withStart: at.addingTimeInterval(-1), end: at.addingTimeInterval(1), calendars: nil)
    let matches = events.events(matching: window).filter { eventRef($0) == ref }
    return matches.count == 1 ? matches[0] : nil
}

func namedEvent(_ input: Input) throws -> EKEvent {
    let (ref, title) = try input.named("event")
    guard let event = findEvent(ref), eventTitle(event) == title else { throw Refusal("changed") }
    guard let owner = event.calendar, isWritable(owner) else { throw Refusal("read-only") }
    return event
}

func readEvents(_ input: Input) throws -> JSON {
    let from = try instant(input.values["startAt"]), to = try instant(input.values["endAt"])
    let chosen = input.has("calendar") ? [try calendar("calendar", .event, input)] : nil
    let found = events.events(matching: events.predicateForEvents(withStart: from, end: to, calendars: chosen))
        .sorted {
            $0.startDate == $1.startDate
                ? $0.calendarItemIdentifier < $1.calendarItemIdentifier : $0.startDate < $1.startDate
        }
    return try page(input, found.prefix(needed(input)).map(eventRecord))
}

func createEvent(_ input: Input) throws -> JSON {
    let allDay = input.flag("allDay") ?? false
    let start: Date, end: Date
    if allDay {
        guard let first = gregorian.date(from: try civilDate(input.values["startAt"])),
            let last = gregorian.date(from: try civilDate(input.values["endAt"]))
        else { throw Refusal("invalid") }
        (start, end) = (first, last.addingTimeInterval(-1))
    } else {
        (start, end) = (try instant(input.values["startAt"]), try instant(input.values["endAt"]))
    }
    let event = EKEvent(eventStore: events)
    event.calendar = try destination("calendar", .event, input)
    event.title = input.text("title")
    event.isAllDay = allDay
    event.startDate = start
    event.endDate = end
    event.location = input.text("location")
    event.notes = input.text("notes")
    if let minutes = input.number("alertMinutesBefore") {
        event.addAlarm(EKAlarm(relativeOffset: Double(-60 * minutes)))
    }
    if let rule = try recurrence(input) { event.addRecurrenceRule(rule) }
    try store { try events.save(event, span: .futureEvents, commit: true) }
    guard let saved = findEvent(eventRef(event)), saved.title == input.text("title"),
        saved.startDate == start, saved.isAllDay == allDay,
        allDay || saved.endDate == end,
        (saved.location ?? "") == (input.text("location") ?? ""),
        (saved.notes ?? "") == (input.text("notes") ?? "")
    else { throw Refusal("unverified") }
    return written(eventRecord(saved))
}

func updateEvent(_ input: Input) throws -> JSON {
    let event = try namedEvent(input)
    // An invitation belongs to its organizer, and a series needs the person to choose a span.
    guard !event.hasRecurrenceRules, !event.isDetached, !event.hasAttendees,
        event.organizer?.isCurrentUser != false
    else { throw Refusal("read-only") }
    if input.has("startAt") {
        guard !event.isAllDay else { throw Refusal("read-only") }
        event.startDate = try instant(input.values["startAt"])
        event.endDate = try instant(input.values["endAt"])
    }
    if let title = input.text("title") { event.title = title }
    if let location = input.text("location") { event.location = location }
    if let notes = input.text("notes") { event.notes = notes }
    let expected = eventRecord(event)
    try store { try events.save(event, span: .thisEvent, commit: true) }
    guard let saved = findEvent(eventRef(event)), NSDictionary(dictionary: eventRecord(saved)).isEqual(to: expected)
    else { throw Refusal("unverified") }
    return written(expected)
}

func deleteEvent(_ input: Input) throws -> JSON {
    let event = try namedEvent(input)
    let ref = eventRef(event)
    // One occurrence. The rest of a series stays.
    try store { try events.remove(event, span: .thisEvent, commit: true) }
    guard findEvent(ref) == nil else { throw Refusal("unverified") }
    return written(nil)
}

// MARK: Reminders

let priorities: [(name: String, value: Int)] = [("none", 0), ("high", 1), ("medium", 5), ("low", 9)]

func reminderTitle(_ reminder: EKReminder) -> String {
    let title = clip(reminder.title, 500)
    return title.isEmpty ? "未命名提醒" : title
}

func reminderRecord(_ reminder: EKReminder) -> JSON {
    let level = reminder.priority
    var record: JSON = [
        "ref": clip(reminder.calendarItemIdentifier, 512), "list": clip(reminder.calendar?.title, 500),
        "title": reminderTitle(reminder), "notes": clip(reminder.notes, 2000),
        "completed": reminder.isCompleted, "recurring": reminder.hasRecurrenceRules,
        "priority": level == 0 ? "none" : level < 5 ? "high" : level == 5 ? "medium" : "low",
    ]
    if let due = reminder.dueDateComponents {
        if due.hour == nil { record["dueOn"] = dateText(due) }
        else if let date = gregorian.date(from: due) { record["dueAt"] = stamp(date) }
    }
    return record
}

func findReminder(_ ref: String) -> EKReminder? { events.calendarItem(withIdentifier: ref) as? EKReminder }

func namedReminder(_ input: Input) throws -> EKReminder {
    let (ref, title) = try input.named("reminder")
    guard let reminder = findReminder(ref), reminderTitle(reminder) == title else { throw Refusal("changed") }
    guard let owner = reminder.calendar, isWritable(owner) else { throw Refusal("read-only") }
    return reminder
}

func readReminders(_ input: Input) throws -> JSON {
    let lists = input.has("list") ? [try calendar("list", .reminder, input)] : nil
    let completed = input.flag("completed") ?? false
    let predicate = completed
        ? events.predicateForCompletedReminders(withCompletionDateStarting: nil, ending: nil, calendars: lists)
        : events.predicateForIncompleteReminders(withDueDateStarting: nil, ending: nil, calendars: lists)
    var found: [EKReminder]?
    let done = DispatchSemaphore(value: 0)
    events.fetchReminders(matching: predicate) { found = $0; done.signal() }
    guard done.wait(timeout: .now() + 20) == .success, let found else { throw Refusal("unavailable") }
    // The nearest due date first; the latest completion first.
    func order(_ reminder: EKReminder) -> Double {
        if completed { return -(reminder.completionDate?.timeIntervalSince1970 ?? 0) }
        guard let due = reminder.dueDateComponents, let date = gregorian.date(from: due) else { return .infinity }
        return date.timeIntervalSince1970
    }
    let ranked: [(item: EKReminder, rank: Double)] = found.map { ($0, order($0)) }
    let sorted = ranked.sorted { first, second in
        if first.rank != second.rank { return first.rank < second.rank }
        return first.item.calendarItemIdentifier < second.item.calendarItemIdentifier
    }
    return try page(input, sorted.prefix(needed(input)).map { reminderRecord($0.item) })
}

func setDue(_ reminder: EKReminder, _ input: Input) throws {
    guard input.has("dueAt") || input.has("dueOn") else { return }
    for alarm in reminder.alarms ?? [] where alarm.structuredLocation == nil { reminder.removeAlarm(alarm) }
    if input.has("dueOn") {
        reminder.startDateComponents = nil
        reminder.dueDateComponents = try civilDate(input.values["dueOn"])
    } else if input.values["dueAt"] is NSNull {
        reminder.startDateComponents = nil
        reminder.dueDateComponents = nil
    } else {
        let date = try instant(input.values["dueAt"])
        let due = gregorian.dateComponents(
            [.calendar, .timeZone, .year, .month, .day, .hour, .minute, .second], from: date)
        reminder.startDateComponents = due
        reminder.dueDateComponents = due
        reminder.addAlarm(EKAlarm(absoluteDate: date))
    }
}

func save(_ reminder: EKReminder) throws -> JSON {
    let expected = reminderRecord(reminder)
    try store { try events.save(reminder, commit: true) }
    guard let saved = findReminder(reminder.calendarItemIdentifier) else { throw Refusal("unverified") }
    var actual = reminderRecord(saved)
    // Completing an item of a series moves it to its next date.
    if saved.hasRecurrenceRules && expected["completed"] as? Bool == true {
        let due = { (record: JSON) in (record["dueAt"] ?? record["dueOn"]) as? String }
        guard actual["completed"] as? Bool == true || due(actual) != due(expected) else {
            throw Refusal("unverified")
        }
        return written(actual)
    }
    var compared = expected
    // The identifier is final only once the system has stored the reminder.
    actual["ref"] = nil
    compared["ref"] = nil
    guard NSDictionary(dictionary: actual).isEqual(to: compared) else { throw Refusal("unverified") }
    return written(reminderRecord(saved))
}

func createReminder(_ input: Input) throws -> JSON {
    let reminder = EKReminder(eventStore: events)
    reminder.calendar = try destination("list", .reminder, input)
    reminder.title = input.text("title")
    reminder.notes = input.text("notes")
    try setPriority(reminder, input)
    try setDue(reminder, input)
    if let rule = try recurrence(input) { reminder.addRecurrenceRule(rule) }
    return try save(reminder)
}

func setPriority(_ reminder: EKReminder, _ input: Input) throws {
    guard let name = input.text("priority") else { return }
    guard let level = priorities.first(where: { $0.name == name }) else { throw Refusal("invalid") }
    reminder.priority = level.value
}

func updateReminder(_ input: Input) throws -> JSON {
    let reminder = try namedReminder(input)
    if let title = input.text("title") { reminder.title = title }
    if let notes = input.text("notes") { reminder.notes = notes }
    try setPriority(reminder, input)
    if reminder.hasRecurrenceRules, input.values["dueAt"] is NSNull { throw Refusal("invalid") }
    try setDue(reminder, input)
    if let completed = input.flag("completed") { reminder.isCompleted = completed }
    return try save(reminder)
}

func deleteReminder(_ input: Input) throws -> JSON {
    let reminder = try namedReminder(input)
    let ref = reminder.calendarItemIdentifier
    try store { try events.remove(reminder, commit: true) }
    guard findReminder(ref) == nil else { throw Refusal("unverified") }
    return written(nil)
}

// MARK: Contacts

let contactKeys: [CNKeyDescriptor] = [
    CNContactFormatter.descriptorForRequiredKeys(for: .fullName),
    CNContactOrganizationNameKey as CNKeyDescriptor, CNContactPhoneNumbersKey as CNKeyDescriptor,
    CNContactEmailAddressesKey as CNKeyDescriptor,
]

func label(_ value: String?) -> String {
    clip(value.map { CNLabeledValue<NSString>.localizedString(forLabel: $0) }, 100)
}

func contactRecord(_ contact: CNContact) -> JSON {
    [
        "ref": clip(contact.identifier, 512),
        "name": clip(CNContactFormatter.string(from: contact, style: .fullName), 500),
        "organization": clip(contact.organizationName, 500),
        "phoneNumbers": contact.phoneNumbers.prefix(10).map {
            ["label": label($0.label), "value": clip($0.value.stringValue, 100)]
        },
        "emailAddresses": contact.emailAddresses.prefix(10).map {
            ["label": label($0.label), "value": clip($0.value as String, 320)]
        },
    ]
}

/// What a person calls the card: its name, or else its organization or first number.
func contactTitle(_ record: JSON) -> String {
    let phone = (record["phoneNumbers"] as? [[String: String]])?.first?["value"]
    let email = (record["emailAddresses"] as? [[String: String]])?.first?["value"]
    return [record["name"] as? String, record["organization"] as? String, phone, email]
        .compactMap { $0 }.first { !$0.isEmpty } ?? ""
}

func readContacts(_ input: Input) throws -> JSON {
    var found: [CNContact] = []
    if let name = input.text("name") {
        found = try contacts.unifiedContacts(
            matching: CNContact.predicateForContacts(matchingName: name), keysToFetch: contactKeys)
    } else if let number = input.text("phoneNumber") {
        found = try contacts.unifiedContacts(
            matching: CNContact.predicateForContacts(matching: CNPhoneNumber(stringValue: number)),
            keysToFetch: contactKeys)
    } else {
        let request = CNContactFetchRequest(keysToFetch: contactKeys)
        request.sortOrder = .givenName
        let limit = try needed(input)
        try contacts.enumerateContacts(with: request) { contact, stop in
            found.append(contact)
            if found.count >= limit { stop.pointee = true }
        }
    }
    return try page(input, found.map(contactRecord))
}

/// The one card a change applies to. A person linked across accounts has several, and the
/// system does not say which one a change should reach.
func card(_ ref: String) throws -> CNContact {
    let request = CNContactFetchRequest(keysToFetch: contactKeys)
    request.unifyResults = false
    guard
        let unified = try? contacts.unifiedContact(
            withIdentifier: ref, keysToFetch: [CNContactIdentifierKey as CNKeyDescriptor])
    else { throw Refusal("changed") }
    var cards: [CNContact] = []
    try contacts.enumerateContacts(with: request) { item, stop in
        if item.identifier == ref || unified.isUnifiedWithContact(withIdentifier: item.identifier) {
            cards.append(item)
            if cards.count > 1 { stop.pointee = true }
        }
    }
    guard let only = cards.first else { throw Refusal("changed") }
    guard cards.count == 1 else { throw Refusal("read-only") }
    return only
}

func namedContact(_ input: Input) throws -> CNMutableContact {
    let (ref, title) = try input.named("contact")
    let current = try card(ref)
    guard contactTitle(contactRecord(current)) == title,
        let edited = current.mutableCopy() as? CNMutableContact
    else { throw Refusal("changed") }
    return edited
}

func execute(_ request: CNSaveRequest) throws {
    do { try contacts.execute(request) } catch let error as CNError {
        switch error.code {
        case .authorizationDenied: throw Refusal("denied")
        case .recordDoesNotExist: throw Refusal("changed")
        case .recordNotWritable, .parentRecordDoesNotExist, .parentContainerNotWritable,
            .containmentCycle, .containmentScope:
            throw Refusal("read-only")
        default: throw Refusal("unverified")
        }
    }
}

func phoneValue(_ number: String, _ name: String) -> CNLabeledValue<CNPhoneNumber> {
    CNLabeledValue(label: name, value: CNPhoneNumber(stringValue: number))
}

func createContact(_ input: Input) throws -> JSON {
    let contact = CNMutableContact()
    // One name field. Splitting it would guess at the order of the parts.
    contact.givenName = input.text("name") ?? ""
    contact.organizationName = input.text("organization") ?? ""
    contact.phoneNumbers = input.texts("phoneNumbers").map { phoneValue($0, CNLabelPhoneNumberMobile) }
    contact.emailAddresses = input.texts("emailAddresses").map {
        CNLabeledValue(label: CNLabelOther, value: $0 as NSString)
    }
    let expected = contactRecord(contact)
    let request = CNSaveRequest()
    request.add(contact, toContainerWithIdentifier: nil)
    try execute(request)
    return try confirm(contact.identifier, expected)
}

func confirm(_ ref: String, _ expected: JSON) throws -> JSON {
    guard let saved = try? card(ref) else { throw Refusal("unverified") }
    var actual = contactRecord(saved), compared = expected
    actual["ref"] = nil
    compared["ref"] = nil
    guard NSDictionary(dictionary: actual).isEqual(to: compared) else { throw Refusal("unverified") }
    return written(contactRecord(saved))
}

func updateContact(_ input: Input) throws -> JSON {
    let contact = try namedContact(input)
    if let organization = input.text("organization") { contact.organizationName = organization }
    if let number = input.text("addPhoneNumber") {
        contact.phoneNumbers.append(phoneValue(number, CNLabelOther))
    }
    if let email = input.text("addEmailAddress") {
        contact.emailAddresses.append(CNLabeledValue(label: CNLabelOther, value: email as NSString))
    }
    let request = CNSaveRequest()
    request.update(contact)
    let expected = contactRecord(contact)
    try execute(request)
    return try confirm(contact.identifier, expected)
}

func deleteContact(_ input: Input) throws -> JSON {
    let contact = try namedContact(input)
    let ref = contact.identifier
    let request = CNSaveRequest()
    request.delete(contact)
    try execute(request)
    let query = CNContactFetchRequest(keysToFetch: [CNContactIdentifierKey as CNKeyDescriptor])
    query.unifyResults = false
    query.predicate = CNContact.predicateForContacts(withIdentifiers: [ref])
    var left = false
    try contacts.enumerateContacts(with: query) { _, _ in left = true }
    guard !left else { throw Refusal("unverified") }
    return written(nil)
}

// MARK: Dispatch

func run(_ action: String, _ input: Input) throws -> JSON {
    let domain =
        action.hasPrefix("reminder") ? "reminders" : action.hasPrefix("contact") ? "contacts" : "calendar"
    try requireAccess(domain)
    let result: JSON
    switch action {
    case "calendars.list": result = try page(input, calendarRecords(.event))
    case "events.list": result = try readEvents(input)
    case "events.create": return try createEvent(input)
    case "events.update": return try updateEvent(input)
    case "events.delete": return try deleteEvent(input)
    case "reminderLists.list": result = try page(input, calendarRecords(.reminder))
    case "reminders.list": result = try readReminders(input)
    case "reminders.create": return try createReminder(input)
    case "reminders.update": return try updateReminder(input)
    case "reminders.delete": return try deleteReminder(input)
    case "contacts.list": result = try readContacts(input)
    case "contacts.create": return try createContact(input)
    case "contacts.update": return try updateContact(input)
    case "contacts.delete": return try deleteContact(input)
    default: throw Refusal("unavailable")
    }
    // Nothing leaves if the person withdrew the access while it was read.
    try requireAccess(domain)
    return result
}

let data = FileHandle.standardInput.readDataToEndOfFile()
guard data.count <= 65536, let request = try? JSONSerialization.jsonObject(with: data) as? JSON,
    let kind = request["kind"] as? String
else { exit(2) }
if kind == "run" {
    guard let action = request["action"] as? String, let input = request["input"] as? JSON else { exit(2) }
    do { emit(try run(action, Input(values: input))) } catch let refusal as Refusal {
        emit(["status": "refused", "reason": refusal.reason])
    } catch { exit(3) }
}
guard let domain = request["domain"] as? String, ["calendar", "reminders", "contacts"].contains(domain)
else { exit(2) }
if kind == "request" && access(domain) == "not-determined" { requestAccess(domain) }
emit(["status": "access", "access": access(domain)])
