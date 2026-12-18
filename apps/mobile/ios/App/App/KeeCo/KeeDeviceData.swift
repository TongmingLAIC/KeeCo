import Foundation
import Contacts
import EventKit
import Photos
import UIKit
import UniformTypeIdentifiers
import CoreLocation

/// One bounded page of system data for a read the person confirmed on this device.
/// The trusted realm validates every record again before it leaves the device owner.
final class KeeDeviceData: KeeDeviceOperation {
  enum Access { case granted, undetermined, refused }
  /// `refused` carries the result code the caller is told; `invalid` never says why.
  enum Failure: Error { case invalid, refused(String) }
  static let actions = ["calendar.read", "calendars.read", "event.create", "event.delete", "contacts.read", "contact.create", "contact.delete",
    "photos.read", "albums.read", "photo.fetch"]
  private static let paged: Set<String> = ["calendar.read", "calendars.read", "contacts.read", "photos.read", "albums.read"]

  let action: String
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
    start = timed ? startMs.map { Date(timeIntervalSince1970: $0 / 1000) } : nil
    end = timed ? endMs.map { Date(timeIntervalSince1970: $0 / 1000) } : nil
    name = action == "contacts.read" || action == "contact.create" ? input["name"] as? String : nil
    phoneNumber = action == "contacts.read" ? input["phoneNumber"] as? String : nil
    ref = ["photo.fetch", "event.delete", "contact.delete"].contains(action) ? input["ref"] as? String : action == "photos.read" ? input["album"] as? String : nil
    calendars = action == "calendar.read" ? input["calendars"] as? [String] : nil
    kind = action == "photos.read" ? input["kind"] as? String : nil
    text = input["title"] as? String ?? ""
    notes = input["notes"] as? String
    place = input["location"] as? String
    allDay = input["allDay"] as? Bool ?? false
    organization = input["organization"] as? String
    phoneNumbers = input["phoneNumbers"] as? [String] ?? []
    emailAddresses = input["emailAddresses"] as? [String] ?? []
    let phone = { (number: String) in number.range(of: "^\\+?[0-9][0-9 ()-]{0,31}$", options: .regularExpression) != nil }
    if action == "calendar.read" || action == "event.create" { guard let startMs, let endMs, endMs - startMs <= 31 * 86400000 else { throw Failure.invalid } }
    if ["photo.fetch", "event.delete", "contact.delete"].contains(action) { guard let ref, !ref.isEmpty, ref.utf16.count <= 512 else { throw Failure.invalid } }
    if let kind { guard kind == "photo" || kind == "video" else { throw Failure.invalid } }
    if let calendars { guard calendars.count <= 50 else { throw Failure.invalid } }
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
    case "event.delete": return "删除日程"
    case "contact.create": return "新建联系人"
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
  var identifies: Bool { action == "event.delete" || action == "contact.delete" }
  var available: Bool {
    guard identifies, access == .granted else { return true }
    return action == "event.delete" ? event != nil : contact != nil
  }
  var review: KeeDeviceReview {
    let format = KeeDeviceData.reviewDate()
    switch action {
    case "photo.fetch": return .init("当前所选照片或视频", symbol: "photo", action: "添加附件")
    case "calendars.read":
      return .query("已授权的日历", symbol: "calendar", fields: [("可见信息", "日历名称和所属账户")])
    case "albums.read":
      return .query("已授权的相簿", symbol: "rectangle.stack", fields: [("可见信息", "相簿名称、照片和视频数量")])
    case "event.create":
      let period = start.flatMap { from in end.map { (allDay ? "全天 · " : "") + format.string(from: from) + " — " + format.string(from: $0) } }
      return .init(text, symbol: "calendar.badge.plus", action: "添加日程",
        fields: [("时间", period), ("地点", place), ("备注", notes)])
    case "event.delete":
      guard access == .granted, let event else {
        return .init("允许访问日历后，再确认要删除的日程。", symbol: "calendar", action: "继续")
      }
      let period = format.string(from: event.item.startDate) + " — " + format.string(from: event.item.endDate)
      let calendar = Self.reviewName(event.item.calendar?.title, id: event.item.calendar?.calendarIdentifier)
      return .init(event.title, symbol: "calendar.badge.minus", action: "删除日程", fields: [("时间", period), ("日历", calendar)])
    case "contact.create":
      return .init(name ?? "", symbol: "person.badge.plus", action: "添加联系人",
        fields: [("单位", organization), ("电话", phoneNumbers.joined(separator: "\n")), ("邮箱", emailAddresses.joined(separator: "\n"))])
    case "contact.delete":
      guard access == .granted, let contact else {
        return .init("允许访问通讯录后，再确认要删除的联系人。", symbol: "person", action: "继续")
      }
      return .init(contact.summary, symbol: "person.badge.minus", action: "删除联系人")
    case "photos.read":
      let albumName = album.flatMap { Self.reviewName($0.localizedTitle, id: $0.localIdentifier) }
      let source = ref == nil ? "已授权的\(mediaLabel)" : (albumName.map { "“\($0)”中的\(mediaLabel)" } ?? "指定相簿中的\(mediaLabel)")
      let period = start == nil && end == nil ? nil : (start.map { format.string(from: $0) } ?? "最早") + " — " + (end.map { format.string(from: $0) } ?? "最新")
      if countOnly {
        return .init(source, symbol: "photo.on.rectangle", action: "允许统计", fields: [
          ("拍摄时间", period), ("相簿信息", includeAlbums ? "名称和项目数量（最多 100 个相簿）" : nil)
        ], hint: includeAlbums ? "仅统计数量，不提供单项信息或内容。" : "只返回数量，不提供单项信息或内容。")
      }
      let details = kind == "photo" ? "拍摄时间、地点、尺寸、收藏和截屏标记" : "拍摄时间、地点、尺寸、时长、收藏和截屏标记"
      return .query(source, symbol: "photo.on.rectangle", fields: [("拍摄时间", period),
        ("可见信息", "总数、" + details), ("媒体内容", "添加为附件时另行确认")])
    default: break
    }
    if let start, let end {
      let source = calendars.map { ids -> String in
        if access == .granted, !ids.isEmpty {
          let names = ids.compactMap { Self.reviewName(events.calendar(withIdentifier: $0)?.title, id: $0) }
          if names.count == ids.count { return names.joined(separator: "、") }
        }
        return "选定的 \(ids.count) 个日历"
      } ?? "已授权的日历"
      return .query(format.string(from: start) + " — " + format.string(from: end), symbol: "calendar",
        fields: [("范围", source), ("可见信息", "日程标题、时间、地点和备注")])
    }
    let filter = name.map { "姓名匹配“\($0)”的联系人" } ?? phoneNumber.map { "号码为 \($0) 的联系人" } ?? "已授权的联系人"
    return .query(filter, symbol: "person.2", fields: [("可见信息", "姓名、单位、电话和邮箱")])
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
    let status = CNContactStore.authorizationStatus(for: .contacts)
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
    guard access == .granted, action != "photo.fetch" else { throw Failure.invalid }
    switch action {
    case "photos.read": return try readPhotos()
    case "event.create": return ["ref": try createEvent()]
    case "event.delete":
      guard let event else { throw Failure.invalid }
      // One occurrence. The rest of a repeating event stays.
      try events.remove(event.item, span: .thisEvent, commit: true)
      return [:]
    case "contact.create": return ["ref": try createContact()]
    case "contact.delete":
      guard let contact, let removed = contact.item.mutableCopy() as? CNMutableContact else { throw Failure.invalid }
      let request = CNSaveRequest(); request.delete(removed)
      try contacts.execute(request)
      return [:]
    default: break
    }
    let all = action == "calendar.read" ? readEvents() : action == "calendars.read" ? readCalendars() : action == "albums.read" ? readAlbums() : try readContacts()
    guard offset <= all.count else { throw Failure.invalid }
    var result: [String: Any] = ["records": Array(all[offset..<min(offset + limit, all.count)])]
    if offset + limit < all.count { result["cursor"] = String(offset + limit) }
    return result
  }

  private static func eventRef(_ event: EKEvent) -> String {
    clip(event.calendarItemIdentifier + "|" + String(Int64(event.startDate.timeIntervalSince1970 * 1000)), 512)
  }
  /// The one occurrence a ref names.
  private var event: (item: EKEvent, title: String)? {
    guard let ref, let cut = ref.lastIndex(of: "|"), let ms = Double(ref[ref.index(after: cut)...]), ms >= 0, ms <= 4102444800000 else { return nil }
    let id = String(ref[..<cut]), at = Date(timeIntervalSince1970: ms / 1000)
    let window = events.predicateForEvents(withStart: at.addingTimeInterval(-1), end: at.addingTimeInterval(1), calendars: nil)
    guard let item = events.events(matching: window).first(where: { $0.calendarItemIdentifier == id && Self.eventRef($0) == ref }),
      let title = Self.reviewName(item.title, id: id), title != ref else { return nil }
    return (item, title)
  }
  private static let contactKeys: [CNKeyDescriptor] = [
    CNContactFormatter.descriptorForRequiredKeys(for: .fullName), CNContactOrganizationNameKey as CNKeyDescriptor,
    CNContactPhoneNumbersKey as CNKeyDescriptor, CNContactEmailAddressesKey as CNKeyDescriptor
  ]
  private var contact: (item: CNContact, summary: String)? {
    guard let ref, let item = try? contacts.unifiedContact(withIdentifier: ref, keysToFetch: Self.contactKeys) else { return nil }
    var fields = [CNContactFormatter.string(from: item, style: .fullName), item.organizationName]
      .compactMap { Self.reviewName($0, id: item.identifier) }
    let numbers = item.phoneNumbers.lazy.compactMap { Self.reviewName($0.value.stringValue, id: item.identifier) }.prefix(3)
    fields += numbers
    if numbers.isEmpty, let email = item.emailAddresses.lazy.compactMap({ Self.reviewName($0.value as String, id: item.identifier) }).first { fields.append(email) }
    let summary = fields.joined(separator: "\n")
    return summary.isEmpty ? nil : (item, summary)
  }
  private func createEvent() throws -> String {
    guard let start, let end, let calendar = events.defaultCalendarForNewEvents else { throw Failure.invalid }
    let event = EKEvent(eventStore: events)
    event.calendar = calendar; event.title = text; event.startDate = start; event.endDate = end
    event.isAllDay = allDay; event.notes = notes; event.location = place
    try events.save(event, span: .thisEvent, commit: true)
    return KeeDeviceData.eventRef(event)
  }
  private func createContact() throws -> String {
    let contact = CNMutableContact()
    contact.givenName = name ?? ""; contact.organizationName = organization ?? ""
    contact.phoneNumbers = phoneNumbers.map { CNLabeledValue(label: CNLabelPhoneNumberMobile, value: CNPhoneNumber(stringValue: $0)) }
    contact.emailAddresses = emailAddresses.map { CNLabeledValue(label: CNLabelOther, value: $0 as NSString) }
    let request = CNSaveRequest(); request.add(contact, toContainerWithIdentifier: nil)
    try contacts.execute(request)
    return KeeDeviceData.clip(contact.identifier, 512)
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
      .map { event in
        [
          "ref": KeeDeviceData.eventRef(event),
          "calendar": KeeDeviceData.clip(event.calendar?.title, 500), "title": KeeDeviceData.clip(event.title, 500),
          "startsAt": format.string(from: event.startDate), "endsAt": format.string(from: event.endDate), "allDay": event.isAllDay,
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
      if let place = asset.location?.coordinate, CLLocationCoordinate2DIsValid(place) {
        record["latitude"] = (place.latitude * 1_000_000).rounded() / 1_000_000
        record["longitude"] = (place.longitude * 1_000_000).rounded() / 1_000_000
      }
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
  func media(_ limit: Int) throws -> (Data, String, String) {
    guard let reviewed = reviewedMedia else { throw Failure.invalid }
    defer { reviewedMedia = nil }
    func currentAsset() throws -> PHAsset {
      guard let asset = self.asset, asset.localIdentifier == reviewed.asset.localIdentifier,
        asset.mediaType == reviewed.asset.mediaType, asset.modificationDate == reviewed.asset.modificationDate,
        asset.pixelWidth == reviewed.asset.pixelWidth, asset.pixelHeight == reviewed.asset.pixelHeight
      else { throw Failure.refused("target_changed") }
      return asset
    }
    let asset = try currentAsset()
    let file: (Data, String, String)
    if asset.mediaType == .video { file = try video(asset, limit) }
    else {
      guard asset.mediaType == .image else { throw Failure.invalid }
      let image: UIImage
      if asset.modificationDate != nil, let pixels = reviewed.preview.cgImage,
        max(pixels.width, pixels.height) == Self.imageEdge(asset) {
        image = reviewed.preview
      } else { image = try photo(asset) }
      guard let data = image.jpegData(compressionQuality: 0.85), !data.isEmpty else { throw Failure.invalid }
      file = (data, "image/jpeg", "photo.jpg")
    }
    _ = try currentAsset()
    return file
  }

  private func photo(_ asset: PHAsset) throws -> UIImage {
    let options = PHImageRequestOptions(); options.isSynchronous = true; options.deliveryMode = .highQualityFormat
    options.resizeMode = .exact; options.isNetworkAccessAllowed = true
    let edge = CGFloat(Self.imageEdge(asset))
    var image: UIImage?
    PHImageManager.default().requestImage(for: asset, targetSize: CGSize(width: edge, height: edge), contentMode: .aspectFit, options: options) { result, _ in image = result }
    guard let image else { throw Failure.invalid }
    return image
  }

  /// Blocking. The original file of a video, refused when it is larger than the limit.
  private func video(_ asset: PHAsset, _ limit: Int) throws -> (Data, String, String) {
    guard let resource = PHAssetResource.assetResources(for: asset).first(where: { $0.type == .video || $0.type == .fullSizeVideo }) else { throw Failure.invalid }
    let options = PHAssetResourceRequestOptions(); options.isNetworkAccessAllowed = true
    var bytes = Data(), failed = false
    let done = DispatchSemaphore(value: 0)
    var request: PHAssetResourceDataRequestID = PHInvalidAssetResourceDataRequestID
    request = PHAssetResourceManager.default().requestData(for: resource, options: options, dataReceivedHandler: { chunk in
      if bytes.count + chunk.count > limit { failed = true; PHAssetResourceManager.default().cancelDataRequest(request) } else { bytes.append(chunk) }
    }, completionHandler: { error in if error != nil { failed = true }; done.signal() })
    guard done.wait(timeout: .now() + 120) == .success, !failed, !bytes.isEmpty else { throw Failure.refused("media_unavailable_or_too_large") }
    let type = UTType(resource.uniformTypeIdentifier)
    let media = type?.preferredMIMEType == "video/mp4" ? "video/mp4" : "video/quicktime"
    return (bytes, media, media == "video/mp4" ? "video.mp4" : "video.mov")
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
    caption.textColor = .secondaryLabel
    for label in [title, caption] {
      label.textAlignment = .center
      label.numberOfLines = 0
      label.adjustsFontForContentSizeCategory = true
    }
    image.contentMode = .scaleAspectFit
    image.setContentHuggingPriority(.defaultLow, for: .vertical)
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
        self.caption.text = self.video ? "视频原件将作为附件发送到当前会话（最多 16 MB）。" : "照片将作为 JPEG 附件发送到当前会话。"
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
