import CoreLocation
import MapKit
import MessageUI
import SafariServices
import UIKit

final class KeeDeviceHandoff: NSObject, KeeDeviceExtension, CLLocationManagerDelegate,
  MFMailComposeViewControllerDelegate {
  static let actions = ["maps.search", "maps.route", "maps.open", "mail.compose", "print.pdf", "readingList.add", "shortcut.run"]

  static func availableActions() -> [String] {
    actions.filter { unavailable($0) == nil }
  }

  private static func unavailable(_ action: String) -> String? {
    switch action {
    case "mail.compose": return MFMailComposeViewController.canSendMail() ? nil : "mail_unavailable"
    case "print.pdf": return UIPrintInteractionController.isPrintingAvailable ? nil : "print_unavailable"
    case "readingList.add": return SSReadingList.default() == nil ? "reading_list_unavailable" : nil
    default: return nil
    }
  }

  private let request: KeeDeviceRequest
  private var search: MKLocalSearch?
  private var location: CLLocationManager?
  private var locating = false
  private var approximateOrigin = false
  private var route: MKDirections.Request?
  private var directions: MKDirections?
  private var printer: UIPrintInteractionController?
  private var cancelled = false
  private var active: Bool { !cancelled && request.alive }

  init(_ request: KeeDeviceRequest) { self.request = request }

  func start() {
    guard active else { return }
    if let code = Self.unavailable(request.action) { request.finish("failed", code); return }
    switch request.action {
    case "maps.search": searchPlaces()
    case "maps.route", "maps.open": maps()
    case "mail.compose": mail()
    case "print.pdf": printPDF()
    case "readingList.add": readingList()
    case "shortcut.run": runShortcut()
    default: request.finish("failed", "invalid_request")
    }
  }

  func cancel() {
    cancelled = true
    search?.cancel()
    search = nil
    clearOrigin()
    directions?.cancel()
    directions = nil
    printer?.dismiss(animated: false)
    clearPrinter()
  }

  static func shortcutURL(_ input: [String: Any]) -> URL? {
    guard Set(input.keys).isSubset(of: ["name", "text"]), let name = input["name"] as? String,
      !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, name.utf16.count <= 128,
      name.rangeOfCharacter(from: .controlCharacters) == nil else { return nil }
    var link = URLComponents()
    link.scheme = "shortcuts"
    link.host = "run-shortcut"
    var items = [URLQueryItem(name: "name", value: name)]
    if let text = input["text"] {
      guard let text = text as? String, text.utf16.count <= 4000 else { return nil }
      items += [URLQueryItem(name: "input", value: "text"), URLQueryItem(name: "text", value: text)]
    }
    link.queryItems = items
    link.percentEncodedQuery = link.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
    return link.url
  }

  private func runShortcut() {
    guard let name = request.input["name"] as? String, let url = Self.shortcutURL(request.input) else {
      request.finish("failed", "invalid_request"); return
    }
    let review = KeeDeviceReview(name, symbol: "square.stack.3d.up", action: "打开快捷指令",
      fields: [("输入文本", request.input["text"] as? String)],
      hint: "此快捷指令可能立即执行已配置的操作。KeeCo 只能确认系统是否打开了快捷指令。")
    request.confirm("运行快捷指令", review) { [weak self] in
      guard let self, self.active else { return }
      UIApplication.shared.open(url, options: [:]) { [weak self] opened in
        self?.request.finish(opened ? "opened" : "failed", opened ? nil : "handler_unavailable")
      }
    }
  }

  private func searchPlaces() {
    guard let query = (request.input["query"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
      (1...200).contains(query.utf16.count) else { request.finish("failed", "invalid_request"); return }
    request.confirm("在 Apple 地图中搜索", .init(query, symbol: "map", action: "搜索地点",
      fields: [("可见信息", "最多 5 个地点的名称、地址和坐标")], hint: "搜索词将发送给 Apple 地图。")) { [weak self] in
      guard let self, self.active else { return }
      guard UIApplication.shared.applicationState == .active else { self.request.finish("failed", "foreground_required"); return }
      let input = MKLocalSearch.Request()
      input.naturalLanguageQuery = query
      let search = MKLocalSearch(request: input)
      self.search = search
      search.start { [weak self] response, error in
        guard let self, self.active else { return }
        self.search = nil
        if (error as? MKError)?.code == .placemarkNotFound {
          self.request.complete(["places": []]); return
        }
        guard error == nil, let response else { self.request.finish("failed", "maps_unavailable"); return }
        let places = response.mapItems.lazy.compactMap(Self.place).prefix(5)
        self.request.complete(["places": Array(places)])
      }
    }
  }

  private static func place(_ item: MKMapItem) -> [String: Any]? {
    let coordinate: CLLocationCoordinate2D, address: String?
    if #available(iOS 26.0, *) {
      coordinate = item.location.coordinate
      address = item.address?.fullAddress
    } else {
      coordinate = item.placemark.coordinate
      address = item.placemark.title
    }
    guard CLLocationCoordinate2DIsValid(coordinate) else { return nil }
    let name = KeeDeviceData.clip(item.name, 300), street = KeeDeviceData.clip(address, 500)
    guard !name.isEmpty || !street.isEmpty else { return nil }
    return ["name": name, "address": street, "latitude": coordinate.latitude, "longitude": coordinate.longitude]
  }

  private static func mapItem(_ coordinate: CLLocationCoordinate2D) -> MKMapItem {
    if #available(iOS 26.0, *) {
      return MKMapItem(location: CLLocation(latitude: coordinate.latitude, longitude: coordinate.longitude), address: nil)
    }
    return MKMapItem(placemark: MKPlacemark(coordinate: coordinate))
  }

  private func maps() {
    guard let latitude = request.input["latitude"] as? NSNumber,
      let longitude = request.input["longitude"] as? NSNumber,
      CFGetTypeID(latitude) != CFBooleanGetTypeID(), CFGetTypeID(longitude) != CFBooleanGetTypeID(),
      let mode = request.input["mode"] as? String, mode == "drive" || mode == "walk"
    else { request.finish("failed", "invalid_request"); return }
    let coordinate = CLLocationCoordinate2D(latitude: latitude.doubleValue, longitude: longitude.doubleValue)
    guard CLLocationCoordinate2DIsValid(coordinate) else { request.finish("failed", "invalid_request"); return }
    let destination = Self.mapItem(coordinate)
    let opens = request.action == "maps.open", drives = mode == "drive"
    approximateOrigin = !opens && (request.input["approximate"] as? Bool == true ||
      KeeDeviceAccess.state("location", location: CLLocationManager()) == "limited")
    let origin = approximateOrigin ? "当前大致位置" : "当前位置"
    let route = KeeDeviceReview(drives ? "驾车" : "步行", symbol: "map", action: opens ? "打开地图" : "估算路程",
      fields: [("起点", origin), ("终点", "纬度 \(coordinate.latitude) · 经度 \(coordinate.longitude)")])
    request.confirm(opens ? "在地图中查看路线" : "估算路程和时间", route) { [weak self] in
      guard let self, self.active else { return }
      if opens {
        let transport = drives ? MKLaunchOptionsDirectionsModeDriving : MKLaunchOptionsDirectionsModeWalking
        let opened = destination.openInMaps(launchOptions: [MKLaunchOptionsDirectionsModeKey: transport])
        self.request.finish(opened ? "opened" : "failed", opened ? nil : "maps_unavailable")
        return
      }
      let route = MKDirections.Request()
      route.destination = destination
      route.transportType = drives ? .automobile : .walking
      self.route = route
      let manager = CLLocationManager()
      self.location = manager
      manager.delegate = self
      if manager.authorizationStatus == .notDetermined { manager.requestWhenInUseAuthorization() }
      else { self.locationManagerDidChangeAuthorization(manager) }
    }
  }

  private func clearOrigin() {
    location?.delegate = nil
    location?.stopUpdatingLocation()
    location = nil
    route = nil
    locating = false
  }

  func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
    guard active, manager === location, manager.authorizationStatus != .notDetermined else { return }
    guard manager.authorizationStatus == .authorizedWhenInUse || manager.authorizationStatus == .authorizedAlways else {
      clearOrigin()
      request.finish("failed", "permission_denied"); return
    }
    guard !locating else { return }
    guard approximateOrigin || manager.accuracyAuthorization == .reducedAccuracy else {
      calculateETA(from: .forCurrentLocation()); return
    }
    locating = true
    manager.desiredAccuracy = kCLLocationAccuracyKilometer
    manager.requestLocation()
  }

  func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    guard active, manager === location, locating else { return }
    guard manager.authorizationStatus == .authorizedWhenInUse || manager.authorizationStatus == .authorizedAlways else {
      clearOrigin()
      request.finish("failed", "permission_denied"); return
    }
    guard let fix = locations.last, let scoped = KeeDeviceSystem.scopedLocation(fix, approximate: true) else {
      clearOrigin()
      request.finish("failed", "route_unavailable"); return
    }
    calculateETA(from: Self.mapItem(scoped.coordinate))
  }

  func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
    guard active, manager === location else { return }
    clearOrigin()
    request.finish("failed", (error as? CLError)?.code == .denied ? "permission_denied" : "route_unavailable")
  }

  private func calculateETA(from origin: MKMapItem) {
    guard active, let route, let manager = location else { return }
    let coarse = locating
    clearOrigin()
    route.source = origin
    let directions = MKDirections(request: route)
    self.directions = directions
    directions.calculateETA { [weak self] response, error in
      DispatchQueue.main.async {
        guard let self, self.active else { return }
        self.directions = nil
        guard manager.authorizationStatus == .authorizedWhenInUse || manager.authorizationStatus == .authorizedAlways,
          coarse || manager.accuracyAuthorization == .fullAccuracy else {
          self.request.finish("failed", "permission_denied"); return
        }
        guard error == nil, let response, response.distance.isFinite, response.distance >= 0,
          response.expectedTravelTime.isFinite, response.expectedTravelTime >= 0
        else { self.request.finish("failed", "route_unavailable"); return }
        self.request.complete(["distanceMeters": response.distance.rounded(), "durationSeconds": response.expectedTravelTime.rounded()])
      }
    }
  }

  struct Attachment {
    let bytes: Data
    let type: String
    let name: String
  }

  static func attachments(_ input: [String: Any], parts: [KeeIncomingFiles.File], bytes: Data) throws -> [Attachment] {
    guard let first = input["attachmentId"] as? String else { throw KeeIncomingFiles.Failure.invalid }
    let ids = [first] + (input["additionalAttachmentIds"] as? [String] ?? [])
    let files = parts.isEmpty ? [KeeIncomingFiles.File(bytes.count,
      mediaType: input["mediaType"] as? String, name: input["name"] as? String)] : parts
    guard ids.allSatisfy({ $0.utf8.count == 36 }), Set(ids.compactMap(UUID.init(uuidString:))).count == ids.count,
      ids.count == files.count else { throw KeeIncomingFiles.Failure.invalid }
    let plan = try KeeBatchExport(KeeIncomingFiles(files: files, bytes: bytes), ids: ids)
    var start = 0
    return zip(files, plan.names).map { file, name in
      defer { start += file.sizeBytes }
      return Attachment(bytes: bytes.subdata(in: start..<(start + file.sizeBytes)), type: file.mediaType, name: name)
    }
  }

  static func printable(_ file: Attachment) -> Bool {
    guard file.type == "application/pdf" || file.name.lowercased().hasSuffix(".pdf"),
      let source = CGDataProvider(data: file.bytes as CFData), let pdf = CGPDFDocument(source),
      pdf.isUnlocked, pdf.allowsPrinting, pdf.numberOfPages > 0 else { return false }
    return UIPrintInteractionController.canPrint(file.bytes)
  }

  private func mail() {
    guard let to = request.input["to"] as? String, to.contains("@"),
      to.rangeOfCharacter(from: .whitespacesAndNewlines.union(.init(charactersIn: ",;"))) == nil,
      let subject = request.input["subject"] as? String, subject.rangeOfCharacter(from: .newlines) == nil,
      let body = request.input["body"] as? String
    else { request.finish("failed", "invalid_request"); return }
    let composer = MFMailComposeViewController()
    composer.mailComposeDelegate = self
    composer.setToRecipients([to])
    composer.setSubject(subject)
    composer.setMessageBody(body, isHTML: false)
    if request.input["attachmentId"] != nil {
      guard let files = try? Self.attachments(request.input, parts: request.fileParts, bytes: request.bytes)
      else { request.finish("failed", "invalid_request"); return }
      for file in files { composer.addAttachmentData(file.bytes, mimeType: file.type, fileName: file.name) }
    }
    request.present(composer)
  }

  func mailComposeController(_ controller: MFMailComposeViewController, didFinishWith result: MFMailComposeResult, error: Error?) {
    controller.dismiss(animated: true)
    guard active else { return }
    if error != nil { request.finish("failed", "mail_failed"); return }
    switch result {
    case .cancelled: request.finish("cancelled")
    case .saved: request.finish("completed", "draft_saved")
    case .sent: request.finish("opened")
    default: request.finish("failed", "mail_failed")
    }
  }

  private func printPDF() {
    guard let files = try? Self.attachments(request.input, parts: request.fileParts, bytes: request.bytes),
      files.allSatisfy(Self.printable)
    else { request.finish("failed", "invalid_pdf"); return }
    guard let view = request.host?.viewIfLoaded, view.window != nil else { request.finish("failed", "foreground_required"); return }
    let panel = UIPrintInteractionController.shared
    let info = UIPrintInfo(dictionary: nil)
    info.jobName = files.count == 1 ? files[0].name : String(localized: "打印 \(files.count) 份 PDF")
    panel.printInfo = info
    if files.count == 1 { panel.printingItem = files[0].bytes }
    else { panel.printingItems = files.map(\.bytes) }
    printer = panel
    let done: UIPrintInteractionController.CompletionHandler = { [weak self] _, completed, error in
      guard let self, self.active else { return }
      self.clearPrinter()
      if error != nil { self.request.finish("failed", "print_failed") }
      else { self.request.finish(completed ? "completed" : "cancelled") }
    }
    let shown: Bool
    if view.traitCollection.userInterfaceIdiom == .pad {
      let anchor = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
      shown = panel.present(from: anchor, in: view, animated: true, completionHandler: done)
    } else {
      shown = panel.present(animated: true, completionHandler: done)
    }
    if !shown { clearPrinter(); request.finish("failed", "print_unavailable") }
  }

  private func clearPrinter() {
    printer?.printingItem = nil
    printer?.printingItems = nil
    printer?.printInfo = nil
    printer = nil
  }

  private func readingList() {
    guard let address = request.input["url"] as? String, let url = URL(string: address),
      url.scheme?.lowercased() == "https", url.host?.isEmpty == false,
      url.user == nil, url.password == nil, SSReadingList.supportsURL(url)
    else { request.finish("failed", "invalid_request"); return }
    let title = request.input["title"] as? String
    let message = [title, url.absoluteString].compactMap { $0 }.joined(separator: "\n")
    request.confirm("添加到 Safari 阅读列表", .init(message, symbol: "eyeglasses", action: "添加")) { [weak self] in
      guard let self, self.active else { return }
      guard let list = SSReadingList.default() else { self.request.finish("failed", "reading_list_unavailable"); return }
      do {
        try list.addItem(with: url, title: title, previewText: nil)
        self.request.finish("completed")
      } catch { self.request.finish("failed", "reading_list_failed") }
    }
  }
}
