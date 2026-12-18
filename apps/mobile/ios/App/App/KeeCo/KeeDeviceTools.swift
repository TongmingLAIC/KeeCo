import AVFoundation
import CoreBluetooth
import SwiftUI
import Translation
import UIKit
import Vision
import VisionKit

final class KeeDeviceTools: NSObject, KeeDeviceExtension, VNDocumentCameraViewControllerDelegate, CBCentralManagerDelegate {
  static var actions: [String] {
    #if targetEnvironment(simulator)
    return []
    #else
    var actions: [String] = []
    if VNDocumentCameraViewController.isSupported,
      Bundle.main.object(forInfoDictionaryKey: "NSCameraUsageDescription") != nil {
      actions.append("document.scan")
    }
    if #available(iOS 18.0, *) { actions.append("text.translate") }
    if Bundle.main.object(forInfoDictionaryKey: "NSBluetoothAlwaysUsageDescription") != nil {
      actions.append("bluetooth.pick")
    }
    return actions
    #endif
  }

  private let request: KeeDeviceRequest
  private weak var controller: UIViewController?
  private var processing: Task<Void, Never>?
  private var central: CBCentralManager?
  private var nearby: NearbyDevices?
  private var stopped = false
  private var active: Bool { !stopped && request.alive }

  init(_ request: KeeDeviceRequest) { self.request = request }

  func start() {
    guard active else { return }
    guard Self.actions.contains(request.action) else { request.finish("failed", "device_unavailable"); return }
    switch request.action {
    case "document.scan":
      guard let format = request.input["format"] as? String, ["text", "pdf"].contains(format) else { break }
      let result = format == "pdf" ? "将扫描件作为 PDF 附件发送到当前会话。" : "在本机识别文字，最多发送 16,000 个字符到当前会话。"
      request.confirm("扫描文档", .init(result, symbol: "doc.viewfinder", action: "开始扫描")) { [weak self] in self?.scan() }
      return
    case "text.translate":
      guard #available(iOS 18.0, *), let text = request.input["text"] as? String,
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, text.utf16.count <= 4000,
        let source = request.input["source"] as? String, let target = request.input["target"] as? String,
        [source, target].allSatisfy({ $0.utf16.count <= 35 && $0.range(of: #"\A[a-zA-Z]{2,8}(-[a-zA-Z0-9]{1,8})*\z"#, options: .regularExpression) != nil })
      else { break }
      let locale = Locale(identifier: "zh_CN")
      let from = locale.localizedString(forIdentifier: source) ?? source
      let to = locale.localizedString(forIdentifier: target) ?? target
      request.confirm("使用系统翻译", .init("\(from) → \(to)", symbol: "globe", action: "翻译", fields: [("原文", text)])) { [weak self] in
        self?.translate(text, source, target)
      }
      return
    case "bluetooth.pick":
      guard request.input.isEmpty else { break }
      request.confirm("查找蓝牙设备", .init("搜索附近的低功耗蓝牙设备 15 秒", symbol: "antenna.radiowaves.left.and.right",
        action: "开始搜索", fields: [("可见信息", "所选设备的名称和信号强度")], hint: "不会连接或配对。")) { [weak self] in
        self?.pickBluetooth()
      }
      return
    default: break
    }
    request.finish("failed", "invalid_request")
  }

  private func present(_ view: UIViewController) {
    guard active else { return }
    guard UIApplication.shared.applicationState == .active else { finish("failed", "foreground_required"); return }
    controller = view
    request.present(view)
  }

  func cancel() {
    guard !stopped else { return }
    stopped = true
    processing?.cancel()
    stopDiscovery()
    controller?.dismiss(animated: true)
  }

  private func finish(_ status: String, _ code: String? = nil) {
    guard active else { return }
    cancel()
    request.finish(status, code)
  }

  private func complete(_ data: [String: Any]) {
    guard active else { return }
    cancel()
    request.complete(data)
  }

  private func scan() {
    guard active else { return }
    let status = AVCaptureDevice.authorizationStatus(for: .video)
    if status == .notDetermined {
      AVCaptureDevice.requestAccess(for: .video) { [weak self] allowed in
        DispatchQueue.main.async {
          if allowed { self?.scan() }
          else { self?.finish("failed", "permission_denied") }
        }
      }
      return
    }
    guard status == .authorized else { finish("failed", "permission_denied"); return }
    let scanner = VNDocumentCameraViewController()
    scanner.delegate = self
    present(scanner)
  }

  func documentCameraViewControllerDidCancel(_ scanner: VNDocumentCameraViewController) { finish("cancelled") }
  func documentCameraViewController(_ scanner: VNDocumentCameraViewController, didFailWithError error: Error) {
    finish("failed", "scan_failed")
  }
  func documentCameraViewController(_ scanner: VNDocumentCameraViewController, didFinishWith scan: VNDocumentCameraScan) {
    guard active, scan.pageCount > 0 else { finish("failed", "scan_failed"); return }
    scanner.delegate = nil
    scanner.dismiss(animated: true)
    controller = nil
    let pdf = request.input["format"] as? String == "pdf"
    processing = Task.detached(priority: .userInitiated) { [weak self] in
      do {
        if pdf {
          let data = try Self.pdf(scan)
          await MainActor.run { [weak self] in
            guard let self, self.active else { return }
            self.cancel()
            self.request.file(data, "application/pdf", "扫描文档.pdf")
          }
        } else {
          let data = try Self.recognize(scan)
          await MainActor.run { [weak self] in self?.complete(data) }
        }
      } catch {
        await MainActor.run { [weak self] in self?.finish("failed", error is ScanLimit ? "scan_too_large" : "scan_failed") }
      }
    }
  }

  private struct ScanLimit: Error {}
  private static func pdf(_ scan: VNDocumentCameraScan) throws -> Data {
    let output = NSMutableData()
    try draw(scan, to: output)
    guard output.length > 0, output.length <= 16 * 1024 * 1024 else { throw ScanLimit() }
    return output as Data
  }

  private static func draw(_ scan: VNDocumentCameraScan, to output: NSMutableData) throws {
    UIGraphicsBeginPDFContextToData(output, .zero, nil)
    defer { UIGraphicsEndPDFContext() }
    for index in 0..<scan.pageCount {
      try Task.checkCancellation()
      try autoreleasepool {
        let image = scan.imageOfPage(at: index)
        let scale = min(1, 1800 / max(image.size.width, image.size.height))
        let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let jpeg = UIGraphicsImageRenderer(size: size, format: format).jpegData(withCompressionQuality: 0.85) { _ in
          image.draw(in: CGRect(origin: .zero, size: size))
        }
        guard let page = UIImage(data: jpeg) else { throw CocoaError(.fileReadCorruptFile) }
        let box = CGRect(x: 0, y: 0, width: size.width / 2, height: size.height / 2)
        UIGraphicsBeginPDFPageWithInfo(box, nil)
        page.draw(in: box)
      }
      if output.length > 16 * 1024 * 1024 { throw ScanLimit() }
    }
  }

  private static func recognize(_ scan: VNDocumentCameraScan) throws -> [String: Any] {
    var text = ""
    for index in 0..<scan.pageCount {
      try Task.checkCancellation()
      let page: String = try autoreleasepool {
        let image = scan.imageOfPage(at: index)
        let recognition = VNRecognizeTextRequest()
        recognition.recognitionLevel = .accurate
        if #available(iOS 16.0, *) { recognition.automaticallyDetectsLanguage = true }
        else { recognition.recognitionLanguages = ["zh-Hans", "en-US"] }
        let input = CIImage(image: image, options: [.applyOrientationProperty: true])
        guard let input else { throw CocoaError(.fileReadCorruptFile) }
        try VNImageRequestHandler(ciImage: input, options: [:]).perform([recognition])
        return (recognition.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
      }
      if !page.isEmpty { text += (text.isEmpty ? "" : "\n\n") + page }
      if text.utf16.count > 16000 { break }
    }
    return ["text": KeeDeviceData.clip(text, 16000), "pages": scan.pageCount, "truncated": text.utf16.count > 16000]
  }

  @available(iOS 18.0, *)
  private func translate(_ text: String, _ source: String, _ target: String) {
    let sheet = TranslationSheet(text: text, source: Locale.Language(identifier: source), target: Locale.Language(identifier: target)) { [weak self] result in
      guard let self else { return }
      switch result {
      case .success(let value):
        guard value.utf16.count <= 16000 else { self.finish("failed", "translation_too_long"); return }
        self.complete(["text": value])
      case .failure(let error):
        if error is CancellationError || (error as NSError).code == NSUserCancelledError { self.finish("cancelled") }
        else { self.finish("failed", "translation_unavailable") }
      }
    }
    present(UIHostingController(rootView: sheet))
  }

  private func pickBluetooth() {
    guard active else { return }
    let devices = NearbyDevices()
    let picker = BluetoothSheet(devices: devices) { [weak self] item in
      guard let item else { self?.finish("cancelled"); return }
      self?.complete(["name": item.name, "rssi": item.rssi])
    }
    present(UIHostingController(rootView: picker))
    guard active else { return }
    nearby = devices
    NotificationCenter.default.addObserver(self, selector: #selector(backgrounded), name: UIApplication.didEnterBackgroundNotification, object: nil)
    central = CBCentralManager(delegate: self, queue: .main, options: [CBCentralManagerOptionShowPowerAlertKey: false])
  }

  @objc private func backgrounded() { finish("cancelled") }

  private func stopDiscovery() {
    NotificationCenter.default.removeObserver(self)
    if central?.isScanning == true { central?.stopScan() }
    central?.delegate = nil
    central = nil
    nearby = nil
  }

  func centralManagerDidUpdateState(_ central: CBCentralManager) {
    guard active, self.central === central else { return }
    switch central.state {
    case .poweredOn:
      guard !central.isScanning else { return }
      central.scanForPeripherals(withServices: nil, options: [CBCentralManagerScanOptionAllowDuplicatesKey: false])
      DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self] in
        guard let self, self.active, let nearby = self.nearby else { return }
        self.stopDiscovery()
        nearby.scanning = false
      }
    case .unknown, .resetting: break
    case .unauthorized: finish("failed", "permission_denied")
    case .poweredOff: finish("failed", "bluetooth_off")
    default: finish("failed", "bluetooth_unavailable")
    }
  }

  func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral,
    advertisementData: [String: Any], rssi RSSI: NSNumber) {
    guard active, self.central === central, let nearby, nearby.devices.count < 100,
      !nearby.devices.contains(where: { $0.id == peripheral.identifier }), (-127..<127).contains(RSSI.intValue) else { return }
    let raw = advertisementData[CBAdvertisementDataLocalNameKey] as? String ?? peripheral.name ?? ""
    let name = KeeDeviceData.clip(raw.trimmingCharacters(in: .whitespacesAndNewlines), 200)
    nearby.devices.append(.init(id: peripheral.identifier, name: name.isEmpty ? "未命名设备" : name, rssi: RSSI.intValue))
  }
}

@available(iOS 18.0, *)
private struct TranslationSheet: View {
  let text: String
  let source, target: Locale.Language
  let done: @MainActor (Result<String, Error>) -> Void
  var body: some View {
    VStack(spacing: 24) {
      ProgressView("正在使用系统翻译…")
      Button("取消", role: .cancel) { done(.failure(CancellationError())) }
    }
    .translationTask(source: source, target: target) { session in
      do {
        guard await LanguageAvailability().status(from: source, to: target) != .unsupported else {
          throw TranslationError.unsupportedLanguagePairing
        }
        try await session.prepareTranslation()
        let response = try await session.translate(text)
        done(.success(response.targetText))
      } catch { done(.failure(error)) }
    }
  }
}

private final class NearbyDevices: ObservableObject {
  struct Device: Identifiable {
    let id: UUID
    let name: String
    let rssi: Int
  }
  @Published var devices: [Device] = []
  @Published var scanning = true
}

private struct BluetoothSheet: View {
  @ObservedObject var devices: NearbyDevices
  let choose: (NearbyDevices.Device?) -> Void
  var body: some View {
    NavigationView {
      List {
        Section {
          ForEach(devices.devices) { item in
            Button { choose(item) } label: {
              HStack {
                Text(item.name)
                Spacer()
                Text(verbatim: "\(item.rssi) dBm").foregroundColor(.secondary)
              }
            }
          }
        } footer: {
          if devices.scanning { ProgressView("正在搜索附近的低功耗蓝牙设备…") }
          else { Text(devices.devices.isEmpty ? "没有发现设备。请确认设备正在广播。" : "搜索已结束。点选一台设备以分享名称和信号强度。") }
        }
      }
      .navigationTitle("选择蓝牙设备")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("取消") { choose(nil) } }
      }
    }
    .navigationViewStyle(.stack)
  }
}
