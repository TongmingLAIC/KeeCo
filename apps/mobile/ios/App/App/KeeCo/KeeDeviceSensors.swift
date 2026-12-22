import UIKit
#if KEECO_HEALTHKIT
import HealthKit
#endif
#if KEECO_NFC
import CoreNFC
#endif

final class KeeDeviceSensors: NSObject, KeeDeviceExtension {
  static var actions: [String] {
    #if KEECO_HEALTHKIT || KEECO_NFC
    var supported: [String] = []
    func declares(_ key: String) -> Bool {
      guard let purpose = Bundle.main.object(forInfoDictionaryKey: key) as? String else { return false }
      return !purpose.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    #if KEECO_HEALTHKIT
    if signedForHealth, declares("NSHealthShareUsageDescription"), HKHealthStore.isHealthDataAvailable() {
      supported += ["health.summary", "health.steps"]
    }
    #endif
    #if KEECO_NFC
    if signedForNFC, declares("NFCReaderUsageDescription"), NFCNDEFReaderSession.readingAvailable {
      supported.append("nfc.read")
    }
    #endif
    return supported
    #else
    return []
    #endif
  }

  private let request: KeeDeviceRequest
  private var cancelled = false
  private var active: Bool { !cancelled && request.alive }
  #if KEECO_HEALTHKIT
  private lazy var store = HKHealthStore()
  private var query: HKQuery?
  private var timeout: DispatchWorkItem?
  #endif
  #if KEECO_NFC
  private var reader: NFCNDEFReaderSession?
  #endif

  init(_ request: KeeDeviceRequest) { self.request = request }

  func start() {
    guard active else { return }
    guard Self.actions.contains(request.action) else { request.finish("failed", "device_unavailable"); return }
    switch request.action {
    #if KEECO_HEALTHKIT
    case "health.summary", "health.steps": health()
    #endif
    #if KEECO_NFC
    case "nfc.read":
      guard request.input.isEmpty else { request.finish("failed", "invalid_request"); return }
      request.confirm(String(localized: "读取 NFC 标签"), .init(String(localized: "只读取第一条文本或网址"), symbol: "wave.3.right", action: String(localized: "开始扫描"), hint: String(localized: "不会打开网址或写入标签。"))) { [weak self] in
        guard let self, self.active else { return }
        guard UIApplication.shared.applicationState == .active, Self.actions.contains("nfc.read")
        else { self.request.finish("failed", "nfc_unavailable"); return }
        let session = NFCNDEFReaderSession(delegate: self, queue: .main, invalidateAfterFirstRead: true)
        self.reader = session
        session.alertMessage = String(localized: "将 iPhone 顶部靠近要读取的 NFC 标签。")
        session.begin()
      }
    #endif
    default: request.finish("failed", "invalid_request")
    }
  }

  func cancel() {
    cancelled = true
    #if KEECO_HEALTHKIT
    NotificationCenter.default.removeObserver(self)
    timeout?.cancel()
    timeout = nil
    if let query { store.stop(query) }
    query = nil
    #endif
    #if KEECO_NFC
    reader?.invalidate()
    reader = nil
    #endif
  }
}

#if KEECO_HEALTHKIT
extension KeeDeviceSensors {
  static var signedForHealth: Bool {
    let profile = Bundle.main.object(forInfoDictionaryKey: "KeeCoSigningCapabilities") as? String
    #if targetEnvironment(simulator)
    return profile == "Health/Simulator.entitlements" && Bundle.main.bundleIdentifier == "ac.cn.tlaic.keeco.native-tests"
    #else
    return profile == "Health/App.entitlements" && Bundle.main.bundleIdentifier == "ac.cn.tlaic.keeco"
    #endif
  }

  private var foreground: Bool {
    UIApplication.shared.applicationState == .active &&
      request.host?.viewIfLoaded?.window?.windowScene?.activationState == .foregroundActive
  }

  private func health() {
    guard let read = KeeHealthRead(request.action, request.input) else { request.finish("failed", "invalid_request"); return }
    request.confirm(read.title, read.review) { [weak self] in
      guard let self, self.active else { return }
      guard self.foreground else { self.request.finish("failed", "foreground_required"); return }
      NotificationCenter.default.addObserver(self, selector: #selector(self.enteredBackground),
        name: UIApplication.didEnterBackgroundNotification, object: nil)
      NotificationCenter.default.addObserver(self, selector: #selector(self.enteredBackground),
        name: UIScene.didEnterBackgroundNotification, object: self.request.host?.viewIfLoaded?.window?.windowScene)
      self.store.requestAuthorization(toShare: [], read: [read.metric.sampleType]) { [weak self] success, error in
        DispatchQueue.main.async {
          guard let self, self.active else { return }
          if (error as? HKError)?.code == .errorUserCanceled { self.request.finish("cancelled"); return }
          guard success else { self.request.finish("failed", "health_unavailable"); return }
          self.readHealth(read, until: ProcessInfo.processInfo.systemUptime + 2)
        }
      }
    }
  }

  @objc private func enteredBackground() {
    guard active else { return }
    cancel()
    request.finish("failed", "foreground_required")
  }

  private func readHealth(_ read: KeeHealthRead, until: TimeInterval) {
    guard active else { return }
    // The authorization sheet can finish before the original scene becomes active.
    if !foreground {
      guard ProcessInfo.processInfo.systemUptime < until, UIApplication.shared.applicationState != .background else {
        request.finish("failed", "foreground_required"); return
      }
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { [weak self] in self?.readHealth(read, until: until) }
      return
    }
    if read.metric == .steps { readSteps(read); return }
    let query = HKSampleQuery(sampleType: read.metric.sampleType, predicate: read.metric.predicate(read.window),
      limit: KeeHealthRead.maxSamples + 1, sortDescriptors: nil) { [weak self] query, samples, error in
      guard self?.request.alive == true else { return }
      let samples = samples ?? []
      let summary = error == nil && samples.count <= KeeHealthRead.maxSamples
        ? read.metric.summary(samples, read.window, includeSources: read.includeSources) : nil
      DispatchQueue.main.async {
        guard let self, self.finishQuery(query), self.readable(read, error) else { return }
        guard let summary else { self.request.finish("failed", "health_too_many_records"); return }
        self.request.complete(summary)
      }
    }
    execute(query)
  }

  private func readSteps(_ read: KeeHealthRead, total: Double? = nil) {
    let options: HKStatisticsOptions = total == nil ? [.cumulativeSum] : [.cumulativeSum, .separateBySource]
    let query = HKStatisticsQuery(quantityType: HKQuantityType(.stepCount), quantitySamplePredicate: read.metric.predicate(read.window),
      options: options) { [weak self] query, statistics, error in
      DispatchQueue.main.async {
        guard let self, self.finishQuery(query) else { return }
        if let total {
          if (error as? HKError)?.code == .errorUserCanceled { self.request.finish("cancelled"); return }
          let source = error == nil ? KeeHealthRead.stepSource(statistics, total: total) : nil
          guard let result = read.steps(total, source: source) else { self.request.finish("failed", "health_unavailable"); return }
          self.request.complete(result)
          return
        }
        guard self.readable(read, error) else { return }
        let amount = statistics?.sumQuantity()?.doubleValue(for: .count())
        guard let result = read.steps(amount) else { self.request.finish("failed", "health_unavailable"); return }
        if read.includeSources, let amount { self.readSteps(read, total: amount) }
        else { self.request.complete(result) }
      }
    }
    execute(query, fallback: total.flatMap { read.steps($0) })
  }

  private func readable(_ read: KeeHealthRead, _ error: Error?) -> Bool {
    guard let error else { return true }
    // A read denial and an empty store are intentionally indistinguishable.
    switch (error as? HKError)?.code {
    case .errorUserCanceled: request.finish("cancelled")
    case .errorNoData, .errorAuthorizationDenied: request.complete(read.empty)
    default: request.finish("failed", "health_unavailable")
    }
    return false
  }

  private func execute(_ query: HKQuery, fallback: [String: Any]? = nil) {
    self.query = query
    let deadline = DispatchWorkItem { [weak self, weak query] in
      guard let self, let query, self.finishQuery(query) else { return }
      self.store.stop(query)
      if let fallback { self.request.complete(fallback) }
      else { self.request.finish("failed", "health_timeout") }
    }
    timeout = deadline
    DispatchQueue.main.asyncAfter(deadline: .now() + (fallback == nil ? 15 : 4), execute: deadline)
    store.execute(query)
  }

  private func finishQuery(_ completed: HKQuery) -> Bool {
    guard active, completed === query else { return false }
    guard foreground else { enteredBackground(); return false }
    timeout?.cancel()
    timeout = nil
    query = nil
    return true
  }
}
#endif

#if KEECO_NFC
extension KeeDeviceSensors: NFCNDEFReaderSessionDelegate {
  static var signedForNFC: Bool {
    KeeDeviceBuild.production == "NFC/App.entitlements"
  }

  func readerSession(_ session: NFCNDEFReaderSession, didDetectNDEFs messages: [NFCNDEFMessage]) {
    guard active, reader === session else { return }
    reader = nil
    guard messages.count == 1, let message = messages.first else { request.finish("failed", "nfc_unavailable"); return }
    guard let result = Self.decode(message) else { request.finish("failed", "nfc_unsupported_record"); return }
    request.complete(result)
  }

  static func decode(_ message: NFCNDEFMessage) -> [String: String]? {
    for record in message.records where record.typeNameFormat == .nfcWellKnown {
      let value: (String, String)
      if let text = record.wellKnownTypeTextPayload().0 { value = ("text", text) }
      else if let url = record.wellKnownTypeURIPayload() { value = ("url", url.absoluteString) }
      else { continue }
      guard (1...4000).contains(value.1.utf16.count) else { break }
      return ["kind": value.0, "text": value.1]
    }
    return nil
  }

  func readerSession(_ session: NFCNDEFReaderSession, didInvalidateWithError error: Error) {
    guard active, reader === session else { return }
    reader = nil
    if (error as? NFCReaderError)?.code == .readerSessionInvalidationErrorUserCanceled {
      request.finish("cancelled")
    } else { request.finish("failed", "nfc_unavailable") }
  }
}
#endif
