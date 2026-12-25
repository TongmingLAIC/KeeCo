import Foundation
import Contacts
import EventKit
import Photos
import UIKit
import UniformTypeIdentifiers

/// One bounded page of system data for a read the person confirmed on this device.
/// The trusted realm validates every record again before it leaves the device owner.
final class KeeDeviceData: KeeDeviceOperation {
  enum Access { case granted, undetermined, refused, unavailable }
  /// `refused` carries the result code the caller is told; `invalid` never says why.
  enum Failure: Error { case invalid, refused(String) }
  static let actions = ["calendar.read", "calendars.read", "event.create", "event.update", "event.delete", "contacts.read", "contact.create", "contact.update", "contact.delete",
    "photos.read", "albums.read", "photo.fetch"]
  private static let paged: Set<String> = ["calendar.read", "calendars.read", "contacts.read", "photos.read", "albums.read"]

  let action: String
  let calendarPlan: KeeCalendarPlan?
  private let update: KeeDeviceUpdate?
  private let limit: Int
  private let offset: Int
  private let start: Date?
  private let end: Date?
  private let name: String?
  private let phoneNumber: String?
  private let ref: String?
  private let calendars: [String]?
  private let kind: String?
  private let countOnly: Bool
  private let includeAlbums: Bool
  private let text: String
  private let notes: String?
  private let place: String?
  private let allDay: Bool
  private let organization: String?
  private let phoneNumbers: [String]
  private let emailAddresses: [String]
  /// EventKit allows a process only a few stores, so every job shares this one.
  static let events = EKEventStore()
  private var events: EKEventStore { KeeDeviceData.events }
  private let contacts = CNContactStore()

  init(_ action: String, _ input: [String: Any]) throws {
    guard KeeDeviceData.actions.contains(action) else { throw Failure.invalid }
    update = try ["event.update", "contact.update", "contact.delete"].contains(action) ? KeeDeviceUpdate(action, input) : nil
    if let flag = input["countOnly"] {
      guard action == "photos.read", let value = flag as? NSNumber, CFGetTypeID(value) == CFBooleanGetTypeID(),
        !value.boolValue || input["cursor"] == nil else { throw Failure.invalid }
      countOnly = value.boolValue
    } else { countOnly = false }
    if let flag = input["includeAlbums"] {
      guard action == "photos.read", let value = flag as? NSNumber, CFGetTypeID(value) == CFBooleanGetTypeID(),
        !value.boolValue || (countOnly && input["album"] == nil) else { throw Failure.invalid }
      includeAlbums = value.boolValue
    } else { includeAlbums = false }
    var limit = 1, offset = 0
    if KeeDeviceData.paged.contains(action) && (!countOnly || input["limit"] != nil) {
      guard let value = input["limit"] as? Int, (1...100).contains(value) else { throw Failure.invalid }
      limit = value
      if let cursor = input["cursor"] as? String {
        guard cursor.count <= 9, let value = Int(cursor), value > 0 else { throw Failure.invalid }
        offset = value
      }
    }
    self.action = action; self.limit = limit; self.offset = offset
    let startMs = input["startMs"] as? Double, endMs = input["endMs"] as? Double
    if let startMs { guard startMs >= 0, startMs <= 4102444800000 else { throw Failure.invalid } }
    if let endMs { guard endMs >= 0, endMs <= 4102444800000 else { throw Failure.invalid } }
    if let startMs, let endMs { guard endMs > startMs else { throw Failure.invalid } }
    let timed = ["calendar.read", "photos.read", "event.create"].contains(action)
    if action == "event.create", let flag = input["allDay"] {
      guard let value = flag as? NSNumber, CFGetTypeID(value) == CFBooleanGetTypeID() else { throw Failure.invalid }
    }
    allDay = input["allDay"] as? Bool ?? false
    calendarPlan = action == "event.create" ? try KeeCalendarPlan(.event, timed: !allDay, input: input) : nil
    if allDay, let calendarPlan, let startMs, let endMs {
      start = try KeeCalendarPlan.day(input["startAt"], instant: Date(timeIntervalSince1970: startMs / 1000), timeZone: calendarPlan.timeZone)
      end = try KeeCalendarPlan.day(input["endAt"], instant: Date(timeIntervalSince1970: endMs / 1000), timeZone: calendarPlan.timeZone)
      var calendar = Calendar(identifier: .gregorian)
      calendar.timeZone = calendarPlan.timeZone
      guard let start, let end, let days = calendar.dateComponents([.day], from: start, to: end).day,
        (1...31).contains(days) else { throw Failure.invalid }
    } else {
      start = timed ? startMs.map { Date(timeIntervalSince1970: $0 / 1000) } : nil
      end = timed ? endMs.map { Date(timeIntervalSince1970: $0 / 1000) } : nil
    }
    name = action == "contacts.read" || action == "contact.create" ? input["name"] as? String : nil
    phoneNumber = action == "contacts.read" ? input["phoneNumber"] as? String : nil
    ref = ["photo.fetch", "event.delete", "contact.delete"].contains(action) ? input["ref"] as? String : action == "photos.read" ? input["album"] as? String : nil
    calendars = action == "calendar.read" ? input["calendars"] as? [String] : nil
    kind = action == "photos.read" ? input["kind"] as? String : nil
    text = input["title"] as? String ?? ""
    notes = input["notes"] as? String
    place = input["location"] as? String
    organization = input["organization"] as? String
    phoneNumbers = input["phoneNumbers"] as? [String] ?? []
    emailAddresses = input["emailAddresses"] as? [String] ?? []
    let phone = { (number: String) in number.range(of: "^\\+?[0-9][0-9 ()-]{0,31}$", options: .regularExpression) != nil }
    if action == "calendar.read" || action == "event.create" { guard let startMs, let endMs, endMs - startMs <= 31 * 86400000 else { throw Failure.invalid } }
    if ["photo.fetch", "event.delete", "contact.delete"].contains(action) { guard let ref, !ref.isEmpty, ref.utf16.count <= 512 else { throw Failure.invalid } }
    if let kind { guard kind == "photo" || kind == "video" else { throw Failure.invalid } }
    if action == "calendar.read", input["calendars"] != nil {
      guard let calendars, calendars.count <= 50 else { throw Failure.invalid }
    }
    if action == "event.create" { guard !text.isEmpty, text.utf16.count <= 500, (notes?.utf16.count ?? 0) <= 2000, (place?.utf16.count ?? 0) <= 500 else { throw Failure.invalid } }
    if action == "contact.create" {
      guard let name, !name.isEmpty, name.utf16.count <= 200, (organization?.utf16.count ?? 0) <= 200, phoneNumbers.count <= 5, phoneNumbers.allSatisfy(phone),
        emailAddresses.count <= 5, emailAddresses.allSatisfy({ $0.utf16.count <= 320 && $0.contains("@") }) else { throw Failure.invalid }
    } else if let name { guard !name.isEmpty, name.utf16.count <= 200, phoneNumber == nil else { throw Failure.invalid } }
    if let phoneNumber { guard phone(phoneNumber) else { throw Failure.invalid } }
  }

  private var mediaLabel: String { kind == "photo" ? "照片" : kind == "video" ? "视频" : "照片和视频" }
  var title: String {
    switch action {
    case "calendar.read": return "查看日程"
    case "contacts.read": return "查看联系人"
    case "calendars.read": return "查看日历列表"
    case "event.create": return "新建日程"
    case "event.update": return "修改日程"
    case "event.delete": return "删除日程"
    case "contact.create": return "新建联系人"
    case "contact.update": return "修改联系人"
    case "contact.delete": return "删除联系人"
    case "photos.read":
      if includeAlbums { return kind == nil ? "统计照片、视频和相簿" : "统计\(mediaLabel)和相簿" }
      return countOnly ? "统计\(mediaLabel)数量" : "查看\(mediaLabel)信息"
    case "albums.read": return "查看相簿"
    default: return "添加照片或视频"
    }
  }
  private var domain: String { action.hasPrefix("calendar") || action.hasPrefix("event.") ? "calendar" : action.hasPrefix("contact") ? "contacts" : "photos" }
  private var needsFullCalendarAccess: Bool { action != "event.create" }
  var subject: String { domain == "calendar" ? "日历" : domain == "contacts" ? "通讯录" : "相册" }
  var identifies: Bool { update != nil || action == "event.delete" }

  func prepare(_ then: @escaping (String?) -> Void) {
    guard let update, access == .granted else { then(nil); return }
    DispatchQueue.global(qos: .userInitiated).async {
      let refusal: String?
      do { _ = try update.prepare(); refusal = nil }
      catch Failure.refused(let code) { refusal = code }
      catch { refusal = "data_unavailable" }
      DispatchQueue.main.async { then(refusal) }
    }
  }
  var available: Bool {
    guard identifies, access == .granted else { return true }
    if let update { return update.review != nil }
    return event != nil
  }
  var review: KeeDeviceReview {
    if let update {
      if action == "contact.delete", update.review == nil {
        return .init("允许访问通讯录后，再确认要删除的联系人。", symbol: "person", action: "继续")
      }
      return update.review ?? .init("授权后会显示原记录和本次修改内容。", symbol: "person.badge.shield.checkmark",
        action: "继续", hint: "你确认修改后才会保存。")
    }
    let format = KeeDeviceData.reviewDate()
    switch action {
    case "photo.fetch": return .init("当前所选照片或视频", symbol: "photo", action: "添加附件")
    case "calendars.read":
      return .query("已授权的日历", symbol: "calendar", fields: [("可见信息", "日历名称和所属账户")])
    case "albums.read":
      return .query("已授权的相簿", symbol: "rectangle.stack", fields: [("可见信息", "相簿名称、照片和视频数量")])
    case "event.create":
      var fields = [(String, String?)]()
      if let start, let end, let calendarPlan {
        if allDay {
          fields.append(("全天", KeeCalendarPlan.dayRange(from: start, to: end)))
        } else if Calendar.current.isDate(start, inSameDayAs: end), calendarPlan.reviewed, !calendarPlan.writeOnly {
          fields.append(("开始与结束", calendarPlan.time(start) + " – " + calendarPlan.time(end, day: false)))
        } else {
          fields.append(("开始", calendarPlan.time(start)))
          fields.append(("结束", calendarPlan.time(end)))
        }
      }
      return .init(text, symbol: "calendar.badge.plus", action: "添加日程",
        fields: fields + [("地点", place), ("备注", notes)], source: "系统日历")
    case "event.delete":
      guard access == .granted, let event, let end = KeeCalendarPlan.exclusiveEnd(of: event.item) else {
        return .init("允许访问日历后，再确认要删除的日程。", symbol: "calendar", action: "继续")
      }
      let period = event.item.isAllDay
        ? KeeCalendarPlan.dayRange(from: event.item.startDate, to: end) + "（全天）"
        : format.string(from: event.item.startDate) + " — " + format.string(from: event.item.endDate)
      let calendar = Self.reviewName(event.item.calendar?.title, id: event.item.calendar?.calendarIdentifier)
      return .init(event.title, symbol: "calendar.badge.minus", action: "删除日程", fields: [("时间", period), ("日历", calendar)],
        hint: event.item.hasRecurrenceRules ? "仅删除这一次日程，其他日期不变。" : nil)
    case "contact.create":
      return .init(name ?? "", symbol: "person.badge.plus", action: "添加联系人",
        fields: [("单位", organization), ("电话", phoneNumbers.joined(separator: "\n")), ("邮箱", emailAddresses.joined(separator: "\n"))])
    case "photos.read":
      let albumName = album.flatMap { Self.reviewName($0.localizedTitle, id: $0.localIdentifier) }
      let source = ref == nil ? "已授权的\(mediaLabel)" : (albumName.map { "“\($0)”中的\(mediaLabel)" } ?? "指定相簿中的\(mediaLabel)")
      let period = start == nil && end == nil ? nil : (start.map { format.string(from: $0) } ?? "最早") + " — " + (end.map { format.string(from: $0) } ?? "最新")
      if countOnly {
        return .init(source, symbol: "photo.on.rectangle", action: "允许统计", fields: [
          ("拍摄时间", period), ("相簿信息", includeAlbums ? "名称和项目数量（最多 100 个相簿）" : nil)
        ], hint: includeAlbums ? "仅统计数量，不提供单项信息或内容。" : "只返回数量，不提供单项信息或内容。")
      }
      let details = kind == "photo" ? "拍摄时间、尺寸、收藏和截屏标记" : "拍摄时间、尺寸、时长、收藏和截屏标记"
      return .query(source, symbol: "photo.on.rectangle", fields: [("拍摄时间", period),
        ("可见信息", "总数、" + details), ("媒体内容", "添加为附件时另行确认")])
    default: break
    }
    if let start, let end {
      let source = Self.calendarScope(calendars, in: events)
      return .query(format.string(from: start) + " — " + format.string(from: end), symbol: "calendar",
        fields: [("范围", source), ("可见信息", "日程标题、时间、地点和备注")])
    }
    let filter = name.map { "姓名匹配“\($0)”的联系人" } ?? phoneNumber.map { "号码为 \($0) 的联系人" } ?? "已授权的联系人"
    return .query(filter, symbol: "person.2", fields: [("可见信息", "姓名、单位、电话和邮箱")])
  }

  static func calendarScope(_ ids: [String]?, in store: EKEventStore) -> String {
    guard let ids else { return "已授权的日历" }
    if KeeCalendarPlan.fullAccess(.event), !ids.isEmpty {
      let names = ids.compactMap { reviewName(store.calendar(withIdentifier: $0)?.title, id: $0) }
      if names.count == ids.count { return names.joined(separator: "、") }
    }
    return "选定的 \(ids.count) 个日历"
  }

  var emptyCalendarScope: Bool { action == "calendar.read" && calendars?.isEmpty == true }

  // iOS can keep reporting .limited after a person replaces the whole selection.
  private static var revisions: [String: UUID] = [:]
  static func invalidateSelection(_ permission: String) {
    locked { revisions[permission] = UUID() }
  }

  static func selectionLease(_ permission: String) -> () -> Bool {
    let version = locked { revisions[permission] }
    return { locked { revisions[permission] == version } }
  }

  // Keep the read bound to the original system grant through the final poll or file chunk.
  // A picker selection is an independent system grant and never enters this branch.
  static func readGrant(_ action: String) -> (() -> Bool)? {
    switch action {
    case "calendar.list", "calendar.read", "calendars.read":
      return { KeeCalendarPlan.fullAccess(.event) }
    case "reminders.read":
      return { KeeCalendarPlan.fullAccess(.reminder) }
    case "photos.read", "albums.read", "photo.fetch":
      let initial = PHPhotoLibrary.authorizationStatus(for: .readWrite)
      let current = selectionLease("photos")
      return { (initial == .authorized || initial == .limited) && PHPhotoLibrary.authorizationStatus(for: .readWrite) == initial
        && (initial == .authorized || current()) }
    case "contacts.read":
      let initial = CNContactStore.authorizationStatus(for: .contacts)
      let current = selectionLease("contacts")
      return { contactAccess(initial) == .granted && CNContactStore.authorizationStatus(for: .contacts) == initial
        && (initial == .authorized || current()) }
    default: return nil
    }
  }

  /// The system's own answer. A write-only calendar grant cannot read, so it still needs a request.
  var access: Access {
    if domain == "calendar" {
      let status = EKEventStore.authorizationStatus(for: .event)
      if #available(iOS 17.0, *) {
        if status == .fullAccess { return .granted }
        if status == .writeOnly { return needsFullCalendarAccess ? .undetermined : .granted }
      } else if status == .authorized { return .granted }
      return status == .notDetermined ? .undetermined : .refused
    }
    if domain == "photos" {
      // A limited grant reads only the photos the person selected for the app.
      let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
      return status == .authorized || status == .limited ? .granted : status == .notDetermined ? .undetermined : .refused
    }
    return Self.contactAccess(CNContactStore.authorizationStatus(for: .contacts))
  }

  static func contactAccess(_ status: CNAuthorizationStatus) -> Access {
    if status == .authorized { return .granted }
    if #available(iOS 18.0, *), status == .limited { return .granted }
    return status == .notDetermined ? .undetermined : .refused
  }

  func requestAccess(_ completion: @escaping (Bool) -> Void) {
    if domain == "calendar" {
      if #available(iOS 17.0, *) {
        if needsFullCalendarAccess { events.requestFullAccessToEvents { allowed, _ in completion(allowed) } }
        else { events.requestWriteOnlyAccessToEvents { allowed, _ in completion(allowed) } }
      } else { events.requestAccess(to: .event) { allowed, _ in completion(allowed) } }
    } else if domain == "contacts" { contacts.requestAccess(for: .contacts) { _, error in completion(error == nil && self.access == .granted) } }
    else { PHPhotoLibrary.requestAuthorization(for: .readWrite) { status in completion(status == .authorized || status == .limited) } }
  }

  var confirms: Bool { true }
  func perform() throws -> [String: Any] {
    try perform(willCommit: { true })
  }
  func perform(willCommit: () -> Bool) throws -> [String: Any] {
    if emptyCalendarScope { return ["records": [[String: Any]]()] }
    guard access == .granted else { throw Failure.refused("permission_denied") }
    guard action != "photo.fetch" else { throw Failure.invalid }
    if let update {
      let ref = try update.save(willCommit: willCommit)
      return action == "contact.delete" ? [:] : ["ref": ref]
    }
    let grant = Self.readGrant(action)
    switch action {
    case "photos.read":
      let records = try readPhotos()
      guard grant?() == true else { throw Failure.refused("permission_denied") }
      return records
    case "event.create": return ["ref": try createEvent(willCommit: willCommit)]
    case "event.delete":
      guard let event else { throw Failure.invalid }
      guard access == .granted else { throw Failure.refused("permission_denied") }
      guard willCommit() else { throw Failure.invalid }
      // One occurrence. The rest of a repeating event stays.
      try events.remove(event.item, span: .thisEvent, commit: true)
      return [:]
    case "contact.create": return ["ref": try createContact(willCommit: willCommit)]
    default: break
    }
    let all = action == "calendar.read" ? readEvents() : action == "calendars.read" ? readCalendars() : action == "albums.read" ? readAlbums() : try readContacts()
    guard grant?() == true else { throw Failure.refused("permission_denied") }
    guard offset <= all.count else { throw Failure.invalid }
    var result: [String: Any] = ["records": Array(all[offset..<min(offset + limit, all.count)])]
    if offset + limit < all.count { result["cursor"] = String(offset + limit) }
    return result
  }

  static func eventRef(_ event: EKEvent) -> String {
    clip(event.calendarItemIdentifier + "|" + String(Int64(event.startDate.timeIntervalSince1970 * 1000)), 512)
  }
  /// The one occurrence a ref names.
  private var event: (item: EKEvent, title: String)? {
    ref.flatMap(Self.event)
  }

  static func event(_ ref: String) -> (item: EKEvent, title: String)? {
    guard let cut = ref.lastIndex(of: "|"), let ms = Double(ref[ref.index(after: cut)...]), ms >= 0, ms <= 4102444800000 else { return nil }
    let id = String(ref[..<cut]), at = Date(timeIntervalSince1970: ms / 1000)
    let window = events.predicateForEvents(withStart: at.addingTimeInterval(-1), end: at.addingTimeInterval(1), calendars: nil)
    let matches = events.events(matching: window).filter { $0.calendarItemIdentifier == id && Self.eventRef($0) == ref }
    guard matches.count == 1, let item = matches.first,
      let title = Self.reviewName(item.title, id: id), title != ref else { return nil }
    return (item, title)
  }
  static let contactKeys: [CNKeyDescriptor] = [
    CNContactFormatter.descriptorForRequiredKeys(for: .fullName), CNContactOrganizationNameKey as CNKeyDescriptor,
    CNContactPhoneNumbersKey as CNKeyDescriptor, CNContactEmailAddressesKey as CNKeyDescriptor
  ]
  func createEvent(willCommit: () -> Bool = { true }) throws -> String {
    guard let start, let end, let calendarPlan else { throw Failure.invalid }
    let calendar = try calendarPlan.resolve()
    let event = EKEvent(eventStore: events)
    event.calendar = calendar; event.title = text; event.startDate = start; event.endDate = end
    if !allDay { event.timeZone = calendarPlan.timeZone }
    event.isAllDay = allDay; event.notes = notes; event.location = place
    calendarPlan.apply(to: event)
    guard access == .granted else { throw Failure.refused("permission_denied") }
    guard willCommit() else { throw Failure.invalid }
    do {
      try events.save(event, span: calendarPlan.frequency == .once ? .thisEvent : .futureEvents, commit: true)
    } catch let error as EKError {
      switch error.code {
      case .eventStoreNotAuthorized: throw Failure.refused("permission_denied")
      case .calendarReadOnly, .calendarHasNoSource, .calendarDoesNotAllowEvents: throw Failure.refused("target_changed")
      default: throw error
      }
    }
    try calendarPlan.verify(event, destination: calendar, title: text, expected: .init(
      start: start, end: end, allDay: allDay, notes: notes, location: place))
    let ref = KeeDeviceData.eventRef(event)
    guard ref == event.calendarItemIdentifier + "|" + String(Int64(start.timeIntervalSince1970 * 1000)) else {
      throw Failure.refused("write_unverified")
    }
    return ref
  }
  private func createContact(willCommit: () -> Bool) throws -> String {
    let contact = CNMutableContact()
    contact.givenName = name ?? ""; contact.organizationName = organization ?? ""
    contact.phoneNumbers = phoneNumbers.map { CNLabeledValue(label: CNLabelPhoneNumberMobile, value: CNPhoneNumber(stringValue: $0)) }
    contact.emailAddresses = emailAddresses.map { CNLabeledValue(label: CNLabelOther, value: $0 as NSString) }
    let request = CNSaveRequest(); request.add(contact, toContainerWithIdentifier: nil)
    guard access == .granted else { throw Failure.refused("permission_denied") }
    guard willCommit() else { throw Failure.invalid }
    do { try contacts.execute(request) }
    catch let error as CNError where error.code == .authorizationDenied { throw Failure.refused("permission_denied") }
    let id = contact.identifier
    guard !id.isEmpty, id.utf16.count <= 512,
      let rows = try? KeeDeviceUpdate.rawContacts(contacts, id: id, keys: Self.contactKeys + [CNContactGivenNameKey as CNKeyDescriptor]),
      rows.count == 1, let saved = rows.first, saved.identifier == id, saved.givenName == name,
      saved.organizationName == organization ?? "", saved.phoneNumbers.map({ $0.value.stringValue }) == phoneNumbers,
      saved.emailAddresses.map({ $0.value as String }) == emailAddresses else {
      throw Failure.refused("write_unverified")
    }
    return id
  }
  private func readCalendars() -> [[String: Any]] {
    events.calendars(for: .event).sorted { ($0.title, $0.calendarIdentifier) < ($1.title, $1.calendarIdentifier) }.map {
      ["ref": KeeDeviceData.clip($0.calendarIdentifier, 512), "title": KeeDeviceData.clip($0.title, 500), "account": KeeDeviceData.clip($0.source?.title, 500)]
    }
  }

  private func readEvents() -> [[String: Any]] {
    guard let start, let end else { return [] }
    // The person's own choice of calendars. One that no longer exists narrows the read, never widens it.
    let chosen = calendars.map { $0.compactMap { events.calendar(withIdentifier: $0) } }
    if let chosen, chosen.isEmpty { return [] }
    let format = ISO8601DateFormatter(); format.formatOptions = [.withInternetDateTime]; format.timeZone = .current
    return events.events(matching: events.predicateForEvents(withStart: start, end: end, calendars: chosen))
      .sorted { $0.startDate == $1.startDate ? $0.calendarItemIdentifier < $1.calendarItemIdentifier : $0.startDate < $1.startDate }
      .prefix(offset + limit + 1)
      .compactMap { event in
        guard let exclusive = KeeCalendarPlan.exclusiveEnd(of: event) else { return nil }
        return [
          "ref": KeeDeviceData.eventRef(event),
          "calendar": KeeDeviceData.clip(event.calendar?.title, 500), "title": KeeDeviceData.clip(event.title, 500),
          "startsAt": format.string(from: event.startDate), "endsAt": format.string(from: exclusive), "allDay": event.isAllDay,
          "location": KeeDeviceData.clip(event.location, 500), "notes": KeeDeviceData.clip(event.notes, 2000)
        ]
      }
  }

  private func readContacts() throws -> [[String: Any]] {
    let keys = Self.contactKeys
    var found: [CNContact] = []
    if let name { found = try contacts.unifiedContacts(matching: CNContact.predicateForContacts(matchingName: name), keysToFetch: keys) }
    else if let phoneNumber { found = try contacts.unifiedContacts(matching: CNContact.predicateForContacts(matching: CNPhoneNumber(stringValue: phoneNumber)), keysToFetch: keys) }
    else {
      let request = CNContactFetchRequest(keysToFetch: keys); request.sortOrder = .givenName
      try contacts.enumerateContacts(with: request) { contact, stop in
        found.append(contact)
        if found.count > self.offset + self.limit { stop.pointee = true }
      }
    }
    let display = { (contact: CNContact) in CNContactFormatter.string(from: contact, style: .fullName) ?? "" }
    if name != nil || phoneNumber != nil { found.sort { (display($0), $0.identifier) < (display($1), $1.identifier) } }
    return found.prefix(offset + limit + 1).map { contact in
      [
        "ref": KeeDeviceData.clip(contact.identifier, 512), "name": KeeDeviceData.clip(display(contact), 500),
        "organization": KeeDeviceData.clip(contact.organizationName, 500),
        "phoneNumbers": contact.phoneNumbers.prefix(10).map { ["label": KeeDeviceData.label($0.label), "value": KeeDeviceData.clip($0.value.stringValue, 100)] },
        "emailAddresses": contact.emailAddresses.prefix(10).map { ["label": KeeDeviceData.label($0.label), "value": KeeDeviceData.clip($0.value as String, 320)] }
      ]
    }
  }

  private var album: PHAssetCollection? {
    guard let ref, access == .granted, let identifier = Self.locked({ Self.identifiers[ref] }) else { return nil }
    return PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: [identifier], options: nil).firstObject
  }

  private func photoOptions(_ kind: String?) -> PHFetchOptions {
    let options = PHFetchOptions()
    var clauses: [String] = [], arguments: [Any] = []
    if let start { clauses.append("creationDate >= %@"); arguments.append(start as NSDate) }
    if let end { clauses.append("creationDate < %@"); arguments.append(end as NSDate) }
    clauses.append(kind == "photo" ? "mediaType == 1" : kind == "video" ? "mediaType == 2" : "(mediaType == 1 OR mediaType == 2)")
    options.predicate = NSPredicate(format: clauses.joined(separator: " AND "), argumentArray: arguments)
    // A collection fetch can include shared assets that a library-wide fetch excludes.
    if includeAlbums { options.includeAssetSourceTypes = .typeUserLibrary }
    if !countOnly { options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)] }
    return options
  }

  private func readPhotos() throws -> [String: Any] {
    let options = photoOptions(kind)
    if includeAlbums {
      let permission = PHPhotoLibrary.authorizationStatus(for: .readWrite)
      // countOfAssets(with:) enumerates the fetch result. Use disjoint native predicates instead.
      let images = kind == "video" ? 0 : PHAsset.fetchAssets(with: photoOptions("photo")).count
      let videos = kind == "photo" ? 0 : PHAsset.fetchAssets(with: photoOptions("video")).count
      let albums = images + videos == 0 ? [] : readAlbums(matching: options)
      var counts: [String: Any] = [
        "records": [[String: Any]](), "totalCount": images + videos, "photoCount": images,
        "videoCount": videos, "albums": Array(albums.prefix(100))
      ]
      if albums.count > 100 { counts["truncated"] = true }
      guard access == .granted, permission == PHPhotoLibrary.authorizationStatus(for: .readWrite)
      else { throw Failure.refused("permission_denied") }
      return counts
    }
    let found: PHFetchResult<PHAsset>
    if ref != nil {
      guard let album else { throw Failure.invalid }
      found = PHAsset.fetchAssets(in: album, options: options)
    } else { found = PHAsset.fetchAssets(with: options) }
    if countOnly { return ["records": [[String: Any]](), "totalCount": found.count] }
    guard offset <= found.count else { throw Failure.invalid }
    let format = ISO8601DateFormatter(); format.formatOptions = [.withInternetDateTime]; format.timeZone = .current
    var result: [String: Any] = ["totalCount": found.count, "records": (offset..<min(offset + limit, found.count)).map { index -> [String: Any] in
      let asset = found.object(at: index)
      var record: [String: Any] = [
        "ref": KeeDeviceData.ref(asset.localIdentifier), "takenAt": format.string(from: asset.creationDate ?? Date(timeIntervalSince1970: 0)),
        "width": asset.pixelWidth, "height": asset.pixelHeight, "favorite": asset.isFavorite, "screenshot": asset.mediaSubtypes.contains(.photoScreenshot),
        "kind": asset.mediaType == .video ? "video" : "photo"
      ]
      if asset.mediaType == .video { record["durationSeconds"] = min(864000, max(0, Int(asset.duration.rounded()))) }
      return record
    }]
    if offset + limit < found.count { result["cursor"] = String(offset + limit) }
    return result
  }

  private func readAlbums(matching filter: PHFetchOptions? = nil) -> [[String: Any]] {
    let media = filter ?? PHFetchOptions()
    media.includeHiddenAssets = false
    if filter == nil { media.predicate = NSPredicate(format: "mediaType == 1 OR mediaType == 2") }
    var albums: [[String: Any]] = []
    let types: [PHAssetCollectionType] = filter == nil ? [.album, .smartAlbum] : [.smartAlbum, .album]
    for type in types {
      var group: [(String, String, Int)] = []
      PHAssetCollection.fetchAssetCollections(with: type, subtype: .any, options: nil).enumerateObjects { album, _, stop in
        guard album.assetCollectionSubtype != .smartAlbumAllHidden else { return }
        let count = PHAsset.fetchAssets(in: album, options: media).count
        if count > 0 { group.append((album.localizedTitle ?? "", album.localIdentifier, count)) }
        if filter != nil && albums.count + group.count > 100 { stop.pointee = true }
      }
      for (title, identifier, count) in group.sorted(by: { ($0.0, $0.1) < ($1.0, $1.1) }) {
        if filter == nil {
          albums.append(["ref": Self.ref(identifier), "title": Self.clip(title, 500), "count": min(count, 10_000_000)])
        } else {
          let safeName = Self.reviewName(title, id: identifier) ?? "未命名相簿"
          albums.append(["title": Self.clip(safeName, 500), "count": count])
        }
      }
      if filter != nil && albums.count > 100 { break }
    }
    return albums
  }

  /// The photo or video a fetch names, when a read in this process handed out its ref.
  var asset: PHAsset? {
    guard action == "photo.fetch", access == .granted, let ref, let identifier = KeeDeviceData.locked({ KeeDeviceData.identifiers[ref] }) else { return nil }
    guard let current = PHAsset.fetchAssets(withLocalIdentifiers: [identifier], options: nil).firstObject,
      !current.isHidden else { return nil }
    return current
  }

  static func imageEdge(_ asset: PHAsset) -> Int {
    min(2048, max(asset.pixelWidth, asset.pixelHeight, 1))
  }

  var reviewedMedia: (asset: PHAsset, preview: UIImage)?

  /// User approval is tied to the visible version, not just the library identifier.
  func media(_ limit: Int, previewOnly: Bool = false) throws -> (Data, String, String) {
    if previewOnly {
      guard !Thread.isMainThread, let asset, asset.mediaType == .image else { throw Failure.invalid }
      let options = PHImageRequestOptions()
      options.isSynchronous = true
      options.isNetworkAccessAllowed = true
      options.version = .current
      options.deliveryMode = .highQualityFormat
      options.resizeMode = .exact
      let edge = CGFloat(Self.imageEdge(asset))
      var image: UIImage?
      PHImageManager.default().requestImage(for: asset, targetSize: CGSize(width: edge, height: edge),
        contentMode: .aspectFit, options: options) { result, info in
        guard info?[PHImageErrorKey] == nil, info?[PHImageCancelledKey] as? Bool != true,
          info?[PHImageResultIsDegradedKey] as? Bool != true else { return }
        image = result
      }
      guard let image else { throw Failure.refused("data_unavailable") }
      reviewedMedia = (asset, image)
    }
    guard let reviewed = reviewedMedia else { throw Failure.invalid }
    defer { reviewedMedia = nil }
    func currentAsset() throws -> PHAsset {
      guard let asset = self.asset, asset.localIdentifier == reviewed.asset.localIdentifier,
        asset.mediaType == reviewed.asset.mediaType, asset.modificationDate == reviewed.asset.modificationDate,
        asset.hasAdjustments == reviewed.asset.hasAdjustments, asset.duration == reviewed.asset.duration,
        !asset.hasAdjustments || asset.modificationDate != nil,
        asset.pixelWidth == reviewed.asset.pixelWidth, asset.pixelHeight == reviewed.asset.pixelHeight
      else { throw Failure.refused("target_changed") }
      return asset
    }
    let asset = try currentAsset()
    let file: (Data, String, String)
    if asset.mediaType == .video { file = try video(asset, limit) }
    else {
      guard asset.mediaType == .image else { throw Failure.invalid }
      // Encode the reviewed pixels. A second fetch may deliver a different rendition.
      guard let pixels = reviewed.preview.cgImage, max(pixels.width, pixels.height) <= 2048,
        let data = reviewed.preview.jpegData(compressionQuality: 0.85), !data.isEmpty else { throw Failure.invalid }
      file = (data, "image/jpeg", "photo.jpg")
    }
    _ = try currentAsset()
    return file
  }

  static func videoIndex(adjusted: Bool, resources: [PHAssetResourceType]) -> Int? {
    // The original can contain footage that the person trimmed out of the reviewed version.
    if !adjusted && resources.contains(where: { [.fullSizeVideo, .adjustmentData, .adjustmentBaseVideo].contains($0) }) { return nil }
    let expected: PHAssetResourceType = adjusted ? .fullSizeVideo : .video
    let matches = resources.indices.filter { resources[$0] == expected }
    return matches.count == 1 ? matches.first : nil
  }

  private func video(_ asset: PHAsset, _ limit: Int) throws -> (Data, String, String) {
    let resources = PHAssetResource.assetResources(for: asset)
    guard let index = Self.videoIndex(adjusted: asset.hasAdjustments, resources: resources.map(\.type)) else {
      throw Failure.refused("media_unavailable_or_too_large")
    }
    let resource = resources[index]
    let names = ["video/mp4": "video.mp4", "video/quicktime": "video.mov", "video/3gpp": "video.3gp", "video/webm": "video.webm"]
    guard let media = UTType(resource.uniformTypeIdentifier)?.preferredMIMEType, let name = names[media] else {
      throw Failure.refused("media_unavailable_or_too_large")
    }
    let options = PHAssetResourceRequestOptions(); options.isNetworkAccessAllowed = true
    var bytes = Data(), failed = false
    let done = DispatchSemaphore(value: 0)
    var request: PHAssetResourceDataRequestID = PHInvalidAssetResourceDataRequestID
    request = PHAssetResourceManager.default().requestData(for: resource, options: options, dataReceivedHandler: { chunk in
      if bytes.count + chunk.count > limit { failed = true; PHAssetResourceManager.default().cancelDataRequest(request) } else { bytes.append(chunk) }
    }, completionHandler: { error in if error != nil { failed = true }; done.signal() })
    guard done.wait(timeout: .now() + 120) == .success else {
      PHAssetResourceManager.default().cancelDataRequest(request)
      throw Failure.refused("media_unavailable_or_too_large")
    }
    guard !failed, !bytes.isEmpty else { throw Failure.refused("media_unavailable_or_too_large") }
    return (bytes, media, name)
  }

  // Photo-library identifiers stay in this process. A record carries an opaque ref that lasts until the app exits.
  private static let lock = NSLock()
  private static var identifiers: [String: String] = [:]
  private static var refs: [String: String] = [:]
  private static func locked<T>(_ body: () -> T) -> T { lock.lock(); defer { lock.unlock() }; return body() }
  private static func ref(_ identifier: String) -> String {
    locked {
      if let ref = refs[identifier] { return ref }
      let ref = UUID().uuidString.lowercased()
      refs[identifier] = ref; identifiers[ref] = identifier
      return ref
    }
  }

  private static func label(_ value: String?) -> String { clip(value.map { CNLabeledValue<NSString>.localizedString(forLabel: $0) }, 100) }
  static func reviewDate(_ time: DateFormatter.Style = .short) -> DateFormatter {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "zh_CN")
    formatter.dateStyle = .medium
    formatter.timeStyle = time
    return formatter
  }

  /// For native review only. Keep identifiers and original metadata intact in records and bookmarks.
  static func reviewName(_ value: String?, id: String? = nil) -> String? {
    guard let name = value?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty,
      name.caseInsensitiveCompare(id ?? "") != .orderedSame,
      name.range(of: "(?i)[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}|(?:^|/)[0-9a-f]{32,64}(?:[./]|$)", options: .regularExpression) == nil
    else { return nil }
    return name
  }

  static func attachmentName(_ name: String?, id: String?, mediaType: String?) -> String {
    let file = (name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let stem = (file as NSString).deletingPathExtension
    if !file.contains("/"), !file.contains("\\"), file.rangeOfCharacter(from: .controlCharacters) == nil,
      ![".", "..", "file"].contains(file), reviewName(stem, id: id) != nil, reviewName(file, id: id) != nil {
      return file
    }
    let ext = (file as NSString).pathExtension
    if ext.range(of: "^[a-zA-Z0-9]{1,12}$", options: .regularExpression) != nil { return "附件." + ext }
    return mediaType.flatMap { UTType(mimeType: $0)?.preferredFilenameExtension }.map { "附件." + $0 } ?? "附件"
  }

  /// The contract bounds text in UTF-16 units, as the trusted realm counts it.
  static func clip(_ value: String?, _ limit: Int) -> String {
    var text = Substring(value ?? "")
    if text.utf16.count <= limit { return String(text) }
    text = text.prefix(limit)
    while text.utf16.count > limit { text = text.dropLast() }
    return String(text)
  }
}

/// Shows the photo an agent asked for, so the person agrees to that image and no other.
final class KeePhotoConfirm: UIViewController {
  private let asset: PHAsset
  private let decide: (UIImage?) -> Void
  private let image = UIImageView()
  private let caption = UILabel()
  private let progress = UIProgressView(progressViewStyle: .default)
  private let accept = UIButton(configuration: .filled())
  private var request: PHImageRequestID?
  private var decided = false
  private var failed = false
  private(set) var previewReady = false
  private var video: Bool { asset.mediaType == .video }

  init(_ asset: PHAsset, _ decide: @escaping (UIImage?) -> Void) {
    self.asset = asset; self.decide = decide
    super.init(nibName: nil, bundle: nil)
  }
  required init?(coder: NSCoder) { nil }
  deinit {
    if let request { PHImageManager.default().cancelImageRequest(request) }
  }
  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    let title = UILabel()
    title.text = video ? "视频预览" : "照片预览"
    title.font = .preferredFont(forTextStyle: .title2)
    title.accessibilityTraits = .header
    caption.font = .preferredFont(forTextStyle: .subheadline)
    caption.textColor = KeeDeviceConfirm.secondaryText
    for label in [title, caption] {
      label.textAlignment = .center
      label.numberOfLines = 0
      label.adjustsFontForContentSizeCategory = true
    }
    image.contentMode = .scaleAspectFit
    image.setContentHuggingPriority(.init(UILayoutPriority.defaultLow.rawValue - 1), for: .vertical)
    image.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
    image.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    image.isAccessibilityElement = true
    image.accessibilityLabel = [title.text, asset.creationDate.map { KeeDeviceData.reviewDate().string(from: $0) }].compactMap { $0 }.joined(separator: " ")
    let cancel = UIButton(configuration: .gray(), primaryAction: UIAction(title: "取消") { [weak self] _ in self?.settle(false) })
    accept.addAction(UIAction { [weak self] _ in
      guard let self else { return }
      if self.failed { self.loadPreview() } else { self.settle(true) }
    }, for: .touchUpInside)
    let buttons = KeeDecisionButtons.row(cancel: cancel, accept: accept)
    let stack = UIStackView(arrangedSubviews: [title, image, progress, caption, buttons])
    stack.axis = .vertical
    stack.spacing = 16
    stack.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(stack)
    let guide = view.layoutMarginsGuide
    NSLayoutConstraint.activate([
      stack.topAnchor.constraint(equalTo: guide.topAnchor, constant: 24), stack.bottomAnchor.constraint(equalTo: guide.bottomAnchor, constant: -16),
      stack.leadingAnchor.constraint(equalTo: guide.leadingAnchor), stack.trailingAnchor.constraint(equalTo: guide.trailingAnchor)
    ])
    loadPreview()
  }
  private func loadPreview() {
    failed = false
    caption.text = "正在载入预览…"
    progress.isHidden = true
    accept.configuration?.title = video ? "添加视频" : "添加照片"
    accept.isEnabled = false
    let options = PHImageRequestOptions()
    options.version = .current
    options.isNetworkAccessAllowed = true
    options.deliveryMode = .opportunistic
    options.resizeMode = .exact
    options.progressHandler = { [weak self] value, _, _, _ in
      DispatchQueue.main.async {
        guard let self, !self.decided, self.request != nil else { return }
        self.caption.text = "正在从 iCloud 载入预览…"
        self.progress.isHidden = false
        self.progress.progress = Float(value)
      }
    }
    let edge = video ? 1024 : CGFloat(KeeDeviceData.imageEdge(asset))
    request = PHImageManager.default().requestImage(for: asset, targetSize: CGSize(width: edge, height: edge),
      contentMode: .aspectFit, options: options) { [weak self] result, info in
      let degraded = info?[PHImageResultIsDegradedKey] as? Bool == true
      let error = info?[PHImageErrorKey] != nil || info?[PHImageCancelledKey] as? Bool == true
      DispatchQueue.main.async {
        guard let self, !self.decided, self.request != nil else { return }
        // PhotoKit may deliver a thumbnail first. Only the final rendition is eligible for sharing.
        if degraded && !error {
          if let result { self.image.image = result }
          return
        }
        self.request = nil
        self.progress.isHidden = true
        guard let result, !error else {
          self.failed = true
          self.image.image = nil
          self.caption.text = "无法载入预览，请检查网络和照片访问权限。"
          self.accept.configuration?.title = "重试"
          self.accept.isEnabled = true
          return
        }
        self.image.image = result
        self.caption.text = self.video ? "当前版本的视频将作为本次请求的附件（最多 16 MB）。" : "当前照片将作为本次请求的 JPEG 附件。"
        self.previewReady = true
        self.accept.isEnabled = true
      }
    }
  }
  override func accessibilityPerformEscape() -> Bool { settle(false); return true }
  func settle(_ accepted: Bool) {
    guard !decided, !accepted || previewReady else { return }
    decided = true
    if let request { PHImageManager.default().cancelImageRequest(request) }
    request = nil
    let selected = accepted ? image.image : nil
    dismiss(animated: true) { self.decide(selected) }
  }
}
