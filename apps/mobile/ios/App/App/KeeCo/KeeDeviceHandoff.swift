import CoreLocation
import MapKit
import MessageUI
import PassKit
import SafariServices
import UIKit

final class KeeDeviceHandoff: NSObject, KeeDeviceExtension, CLLocationManagerDelegate,
  MFMailComposeViewControllerDelegate, PKAddPassesViewControllerDelegate {
  static let actions = ["maps.search", "maps.route", "maps.open", "mail.compose", "print.pdf", "wallet.add", "readingList.add"]

  static func availableActions() -> [String] {
    actions.filter { unavailable($0) == nil }
  }

  private static func unavailable(_ action: String) -> String? {
    switch action {
    case "mail.compose": return MFMailComposeViewController.canSendMail() ? nil : "mail_unavailable"
    case "print.pdf": return UIPrintInteractionController.isPrintingAvailable ? nil : "print_unavailable"
    case "wallet.add": return PKAddPassesViewController.canAddPasses() ? nil : "wallet_unavailable"
    case "readingList.add": return SSReadingList.default() == nil ? "reading_list_unavailable" : nil
    default: return nil
    }
  }

  private let request: KeeDeviceRequest
  private var search: MKLocalSearch?
  private var location: CLLocationManager?
  private var locating = false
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
    case "wallet.add": wallet()
    case "readingList.add": readingList()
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
    let origin = !opens && request.input["approximate"] as? Bool == true ? "当前大致位置" : "当前位置"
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
    guard request.input["approximate"] as? Bool == true else {
      calculateETA(from: .forCurrentLocation()); return
    }
    guard !locating else { return }
    locating = true
    manager.desiredAccuracy = kCLLocationAccuracyKilometer
    manager.requestLocation()
  }

  func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    guard active, manager === location, locating else { return }
    guard let fix = locations.last, fix.horizontalAccuracy >= 0, CLLocationCoordinate2DIsValid(fix.coordinate) else {
      clearOrigin()
      request.finish("failed", "route_unavailable"); return
    }
    // Round the origin before routing. Rounding the distance alone can disclose a precise fix.
    let coordinate = CLLocationCoordinate2D(
      latitude: (fix.coordinate.latitude * 100).rounded() / 100,
      longitude: (fix.coordinate.longitude * 100).rounded() / 100
    )
    calculateETA(from: Self.mapItem(coordinate))
  }

  func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
    guard active, manager === location else { return }
    clearOrigin()
    request.finish("failed", (error as? CLError)?.code == .denied ? "permission_denied" : "route_unavailable")
  }

  private func calculateETA(from origin: MKMapItem) {
    guard active, let route else { return }
    clearOrigin()
    route.source = origin
    let directions = MKDirections(request: route)
    self.directions = directions
    directions.calculateETA { [weak self] response, error in
      DispatchQueue.main.async {
        guard let self, self.active else { return }
        self.directions = nil
        guard error == nil, let response, response.distance.isFinite, response.distance >= 0,
          response.expectedTravelTime.isFinite, response.expectedTravelTime >= 0
        else { self.request.finish("failed", "route_unavailable"); return }
        self.request.complete(["distanceMeters": response.distance.rounded(), "durationSeconds": response.expectedTravelTime.rounded()])
      }
    }
  }

  private var hasAttachment: Bool {
    guard let id = request.input["attachmentId"] as? String else { return false }
    return UUID(uuidString: id) != nil && !request.bytes.isEmpty
  }

  private var fileName: String {
    KeeDeviceData.attachmentName(request.input["name"] as? String, id: request.input["attachmentId"] as? String,
      mediaType: request.action == "print.pdf" ? "application/pdf" : request.input["mediaType"] as? String)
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
      guard hasAttachment else { request.finish("failed", "invalid_request"); return }
      let type = request.input["mediaType"] as? String ?? "application/octet-stream"
      guard type.rangeOfCharacter(from: .controlCharacters) == nil else { request.finish("failed", "invalid_request"); return }
      composer.addAttachmentData(request.bytes, mimeType: type, fileName: fileName)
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
    guard hasAttachment, let source = CGDataProvider(data: request.bytes as CFData),
      let document = CGPDFDocument(source), document.isUnlocked, document.allowsPrinting,
      document.numberOfPages > 0, UIPrintInteractionController.canPrint(request.bytes)
    else { request.finish("failed", "invalid_pdf"); return }
    guard let view = request.host?.viewIfLoaded, view.window != nil else { request.finish("failed", "foreground_required"); return }
    let panel = UIPrintInteractionController.shared
    let info = UIPrintInfo(dictionary: nil)
    info.jobName = fileName
    panel.printInfo = info
    panel.printingItem = request.bytes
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
    printer?.printInfo = nil
    printer = nil
  }

  private func wallet() {
    guard hasAttachment, let pass = try? PKPass(data: request.bytes),
      let controller = PKAddPassesViewController(pass: pass)
    else { request.finish("failed", "invalid_pass"); return }
    controller.delegate = self
    request.present(controller)
  }

  func addPassesViewControllerDidFinish(_ controller: PKAddPassesViewController) {
    controller.dismiss(animated: true)
    // PassKit reports dismissal without revealing whether the user added the pass.
    if active { request.finish("opened") }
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
