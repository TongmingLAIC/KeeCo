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
    var limit = 1, offset = 0
    if KeeDeviceData.paged.contains(action) {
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

  var title: String {
    switch action {
    case "calendar.read": return "读取手机日历"
    case "contacts.read": return "读取手机通讯录"
    case "calendars.read": return "读取日历列表"
    case "event.create": return "直接新建日程"
    case "event.delete": return "删除日程"
    case "contact.create": return "新建联系人"
    case "contact.delete": return "删除联系人"
    case "photos.read": return "读取手机相册"
    case "albums.read": return "读取相簿列表"
    default: return "取用相册照片"
    }
  }
  private var domain: String { action.hasPrefix("calendar") || action.hasPrefix("event.") ? "calendar" : action.hasPrefix("contact") ? "contacts" : "photos" }
  var subject: String { domain == "calendar" ? "日历" : domain == "contacts" ? "通讯录" : "相册" }
  var identifies: Bool { action == "event.delete" || action == "contact.delete" }
  var available: Bool {
    guard identifies, access == .granted else { return true }
    return action == "event.delete" ? event != nil : contact != nil
  }
  var scope: String {
    if action == "photo.fetch" { return "相册中的一张照片" }
    let range = "第 \(offset + 1)–\(offset + limit) 条"
    let format = DateFormatter(); format.dateStyle = .medium; format.timeStyle = .short
    switch action {
    case "calendars.read": return "手机里的各个日历和所属账户\n" + range
    case "albums.read": return "相册里的相簿和各自的数量\n" + range
    case "event.create":
      guard let start, let end else { return text }
      return ([text, format.string(from: start) + " — " + format.string(from: end)] + (place.map { [$0] } ?? []) + (notes.map { [$0] } ?? [])).joined(separator: "\n")
    case "event.delete":
      guard access == .granted, let event else { return "日历里的一个日程。允许访问日历后，会再显示要删的是哪一个。" }
      return [event.title ?? "", format.string(from: event.startDate) + " — " + format.string(from: event.endDate), event.calendar?.title ?? ""].joined(separator: "\n")
    case "contact.create":
      return ([name ?? ""] + (organization.map { [$0] } ?? []) + phoneNumbers + emailAddresses).joined(separator: "\n")
    case "contact.delete":
      guard access == .granted, let contact else { return "通讯录里的一个联系人。允许访问通讯录后，会再显示要删的是谁。" }
      return ([CNContactFormatter.string(from: contact, style: .fullName) ?? "", contact.organizationName] + contact.phoneNumbers.prefix(3).map { $0.value.stringValue }).filter { !$0.isEmpty }.joined(separator: "\n")
    default: break
    }
    if action == "photos.read" {
      let what = kind == "photo" ? "照片" : kind == "video" ? "视频" : "照片和视频"
      let period = start == nil && end == nil ? "全部" + what : (start.map { format.string(from: $0) } ?? "最早") + " — " + (end.map { format.string(from: $0) } ?? "最新") + "的" + what
      return (ref == nil ? "" : "一个相簿里") + period + "\n拍摄时间、尺寸、时长和拍摄地点\n" + range
    }
    if let start, let end { return format.string(from: start) + " — " + format.string(from: end) + (calendars.map { "\n仅限你选定的 \($0.count) 个日历" } ?? "") + "\n" + range }
    if let name { return "姓名包含“\(name)”的联系人\n" + range }
    if let phoneNumber { return "号码为 \(phoneNumber) 的联系人\n" + range }
    return "全部联系人\n" + range
  }

  /// The system's own answer. A write-only calendar grant cannot read, so it still needs a request.
  var access: Access {
    if domain == "calendar" {
      let status = EKEventStore.authorizationStatus(for: .event)
      if #available(iOS 17.0, *) {
        if status == .fullAccess { return .granted }
        if status == .writeOnly { return action == "event.create" ? .granted : .undetermined }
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
      if #available(iOS 17.0, *) { events.requestFullAccessToEvents { allowed, _ in completion(allowed) } }
      else { events.requestAccess(to: .event) { allowed, _ in completion(allowed) } }
    } else if domain == "contacts" { contacts.requestAccess(for: .contacts) { allowed, _ in completion(allowed) } }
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
      try events.remove(event, span: .thisEvent, commit: true)
      return [:]
    case "contact.create": return ["ref": try createContact()]
    case "contact.delete":
      guard let contact, let removed = contact.mutableCopy() as? CNMutableContact else { throw Failure.invalid }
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
  private var event: EKEvent? {
    guard let ref, let cut = ref.lastIndex(of: "|"), let ms = Double(ref[ref.index(after: cut)...]), ms >= 0, ms <= 4102444800000 else { return nil }
    let id = String(ref[..<cut]), at = Date(timeIntervalSince1970: ms / 1000)
    return events.events(matching: events.predicateForEvents(withStart: at.addingTimeInterval(-1), end: at.addingTimeInterval(1), calendars: nil))
      .first { $0.calendarItemIdentifier == id && KeeDeviceData.eventRef($0) == ref }
  }
  private var contact: CNContact? {
    guard let ref else { return nil }
    let keys: [CNKeyDescriptor] = [CNContactFormatter.descriptorForRequiredKeys(for: .fullName), CNContactOrganizationNameKey as CNKeyDescriptor, CNContactPhoneNumbersKey as CNKeyDescriptor]
    return try? contacts.unifiedContact(withIdentifier: ref, keysToFetch: keys)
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
    let keys: [CNKeyDescriptor] = [
      CNContactFormatter.descriptorForRequiredKeys(for: .fullName), CNContactOrganizationNameKey as CNKeyDescriptor,
      CNContactPhoneNumbersKey as CNKeyDescriptor, CNContactEmailAddressesKey as CNKeyDescriptor
    ]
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

  private func readPhotos() throws -> [String: Any] {
    let options = PHFetchOptions()
    var clauses: [String] = [], arguments: [Any] = []
    if let start { clauses.append("creationDate >= %@"); arguments.append(start as NSDate) }
    if let end { clauses.append("creationDate < %@"); arguments.append(end as NSDate) }
    clauses.append(kind == "photo" ? "mediaType == 1" : kind == "video" ? "mediaType == 2" : "(mediaType == 1 OR mediaType == 2)")
    options.predicate = NSPredicate(format: clauses.joined(separator: " AND "), argumentArray: arguments)
    options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
    let found: PHFetchResult<PHAsset>
    if let ref {
      guard let album = KeeDeviceData.locked({ KeeDeviceData.identifiers[ref] }).flatMap({ PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: [$0], options: nil).firstObject }) else { throw Failure.invalid }
      found = PHAsset.fetchAssets(in: album, options: options)
    } else { found = PHAsset.fetchAssets(with: options) }
    guard offset <= found.count else { throw Failure.invalid }
    let format = ISO8601DateFormatter(); format.formatOptions = [.withInternetDateTime]; format.timeZone = .current
    var result: [String: Any] = ["records": (offset..<min(offset + limit, found.count)).map { index -> [String: Any] in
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

  private func readAlbums() -> [[String: Any]] {
    let media = PHFetchOptions(); media.predicate = NSPredicate(format: "mediaType == 1 OR mediaType == 2")
    var albums: [[String: Any]] = []
    for type in [PHAssetCollectionType.album, .smartAlbum] {
      var group: [(String, String, Int)] = []
      PHAssetCollection.fetchAssetCollections(with: type, subtype: .any, options: nil).enumerateObjects { album, _, _ in
        let count = PHAsset.fetchAssets(in: album, options: media).count
        if count > 0 { group.append((album.localizedTitle ?? "", album.localIdentifier, count)) }
      }
      albums += group.sorted { ($0.0, $0.1) < ($1.0, $1.1) }.map { ["ref": KeeDeviceData.ref($0.1), "title": KeeDeviceData.clip($0.0, 500), "count": min($0.2, 10_000_000)] }
    }
    return albums
  }

  /// The photo or video a fetch names, when a read in this process handed out its ref.
  var asset: PHAsset? {
    guard action == "photo.fetch", access == .granted, let ref, let identifier = KeeDeviceData.locked({ KeeDeviceData.identifiers[ref] }) else { return nil }
    return PHAsset.fetchAssets(withLocalIdentifiers: [identifier], options: nil).firstObject
  }

  /// Blocking. A JPEG no longer than 2048 pixels on its long edge, without the original's metadata.
  func photo() throws -> Data {
    guard let asset, asset.mediaType == .image else { throw Failure.invalid }
    let options = PHImageRequestOptions(); options.isSynchronous = true; options.deliveryMode = .highQualityFormat
    options.resizeMode = .exact; options.isNetworkAccessAllowed = true
    let edge = CGFloat(min(2048, max(asset.pixelWidth, asset.pixelHeight, 1)))
    var image: UIImage?
    PHImageManager.default().requestImage(for: asset, targetSize: CGSize(width: edge, height: edge), contentMode: .aspectFit, options: options) { result, _ in image = result }
    guard let data = image?.jpegData(compressionQuality: 0.85), !data.isEmpty else { throw Failure.invalid }
    return data
  }

  /// Blocking. The original file of a video, refused when it is larger than the limit.
  func video(_ limit: Int) throws -> (Data, String, String) {
    guard let asset, asset.mediaType == .video,
      let resource = PHAssetResource.assetResources(for: asset).first(where: { $0.type == .video || $0.type == .fullSizeVideo }) else { throw Failure.invalid }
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
  private let decide: (Bool) -> Void
  private var decided = false
  init(_ asset: PHAsset, _ decide: @escaping (Bool) -> Void) {
    self.asset = asset; self.decide = decide
    super.init(nibName: nil, bundle: nil)
  }
  required init?(coder: NSCoder) { nil }
  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    let title = UILabel(); title.text = asset.mediaType == .video ? "把这段视频交给当前任务？" : "把这张照片交给当前任务？"; title.font = .preferredFont(forTextStyle: .headline)
    title.textAlignment = .center; title.numberOfLines = 0
    let image = UIImageView(); image.contentMode = .scaleAspectFit
    image.setContentHuggingPriority(.defaultLow, for: .vertical); image.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
    let cancel = UIButton(configuration: .gray(), primaryAction: UIAction(title: "取消") { [weak self] _ in self?.settle(false) })
    let accept = UIButton(configuration: .filled(), primaryAction: UIAction(title: "继续") { [weak self] _ in self?.settle(true) })
    let buttons = UIStackView(arrangedSubviews: [cancel, accept]); buttons.distribution = .fillEqually; buttons.spacing = 12
    let stack = UIStackView(arrangedSubviews: [title, image, buttons]); stack.axis = .vertical; stack.spacing = 16
    stack.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(stack)
    let guide = view.layoutMarginsGuide
    NSLayoutConstraint.activate([
      stack.topAnchor.constraint(equalTo: guide.topAnchor, constant: 24), stack.bottomAnchor.constraint(equalTo: guide.bottomAnchor, constant: -16),
      stack.leadingAnchor.constraint(equalTo: guide.leadingAnchor), stack.trailingAnchor.constraint(equalTo: guide.trailingAnchor)
    ])
    let options = PHImageRequestOptions(); options.isNetworkAccessAllowed = true
    PHImageManager.default().requestImage(for: asset, targetSize: CGSize(width: 1024, height: 1024), contentMode: .aspectFit, options: options) { result, _ in
      if let result { image.image = result }
    }
  }
  func settle(_ accepted: Bool) {
    guard !decided else { return }
    decided = true
    dismiss(animated: true) { self.decide(accepted) }
  }
}
