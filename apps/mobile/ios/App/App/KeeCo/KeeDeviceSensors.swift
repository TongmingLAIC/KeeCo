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
    if declares("NSHealthShareUsageDescription"), HKHealthStore.isHealthDataAvailable() {
      supported.append("health.summary")
    }
    #endif
    #if KEECO_NFC
    if declares("NFCReaderUsageDescription"), NFCNDEFReaderSession.readingAvailable {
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
  private var query: HKSampleQuery?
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
    case "health.summary": health()
    #endif
    #if KEECO_NFC
    case "nfc.read":
      guard request.input.isEmpty else { request.finish("failed", "invalid_request"); return }
      request.confirm("读取 NFC 标签", .init("只读取第一条文本或网址", symbol: "wave.3.right", action: "开始扫描", hint: "不会打开网址或写入标签。")) { [weak self] in
        guard let self, self.active else { return }
        let session = NFCNDEFReaderSession(delegate: self, queue: .main, invalidateAfterFirstRead: true)
        self.reader = session
        session.alertMessage = "将 iPhone 顶部靠近要读取的 NFC 标签。"
        session.begin()
      }
    #endif
    default: request.finish("failed", "invalid_request")
    }
  }

  func cancel() {
    cancelled = true
    #if KEECO_HEALTHKIT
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
  private enum Metric: String {
    case heartRate, weight, sleep, workout
    var sampleType: HKSampleType {
      switch self {
      case .heartRate: return HKQuantityType(.heartRate)
      case .weight: return HKQuantityType(.bodyMass)
      case .sleep: return HKCategoryType(.sleepAnalysis)
      case .workout: return HKObjectType.workoutType()
      }
    }
    var label: String {
      switch self {
      case .heartRate: return "平均心率"
      case .weight: return "最近一次体重"
      case .sleep: return "睡眠总时长"
      case .workout: return "运动总时长"
      }
    }
    var unit: String { self == .heartRate ? "bpm" : self == .weight ? "kg" : "minutes" }

    func predicate(_ window: DateInterval) -> NSPredicate {
      let period = HKQuery.predicateForSamples(withStart: window.start, end: window.end,
        options: self == .heartRate || self == .weight ? [.strictStartDate, .strictEndDate] : [])
      guard self == .sleep else { return period }
      let asleep: NSPredicate
      if #available(iOS 16.0, *) {
        asleep = HKCategoryValueSleepAnalysis.predicateForSamples(equalTo: HKCategoryValueSleepAnalysis.allAsleepValues)
      } else {
        asleep = HKQuery.predicateForCategorySamples(with: .equalTo, value: HKCategoryValueSleepAnalysis.asleep.rawValue)
      }
      return NSCompoundPredicate(andPredicateWithSubpredicates: [period, asleep])
    }

    func summary(_ samples: [HKSample], _ window: DateInterval) -> [String: Any] {
      var count = 0, value = 0.0
      switch self {
      case .heartRate, .weight:
        let measure = self == .heartRate ? HKUnit.count().unitDivided(by: .minute()) : HKUnit.gramUnit(with: .kilo)
        var latest = Date.distantPast
        for case let sample as HKQuantitySample in samples {
          let discrete = sample as? HKDiscreteQuantitySample
          let quantity = self == .weight ? discrete?.mostRecentQuantity : discrete?.averageQuantity
          let amount = (quantity ?? sample.quantity).doubleValue(for: measure)
          guard amount.isFinite, amount >= 0, sample.count > 0 else { continue }
          count += sample.count
          if self == .heartRate {
            value += (amount - value) * Double(sample.count) / Double(count)
          } else {
            let date = discrete?.mostRecentQuantityDateInterval.end ?? sample.endDate
            if date > latest { latest = date; value = amount }
          }
        }
      case .sleep, .workout:
        var spans: [DateInterval] = []
        var recorded = 0.0
        for sample in samples {
          let workout = sample as? HKWorkout
          let intervals = workout.map(Self.activeTime) ?? [DateInterval(start: sample.startDate, end: sample.endDate)]
          let clipped = intervals.compactMap { $0.intersection(with: window) }.filter { $0.duration > 0 }
          guard !clipped.isEmpty else { continue }
          // Imported workouts can report an active duration without individual pause timestamps.
          if let workout { recorded += min(workout.duration, clipped.reduce(0) { $0 + $1.duration }) }
          count += 1
          spans.append(contentsOf: clipped)
        }
        // Health can contain overlapping intervals from a phone, a watch and third-party sources.
        var through = window.start
        for span in spans.sorted(by: { $0.start < $1.start }) where span.end > through {
          value += span.end.timeIntervalSince(max(through, span.start))
          through = span.end
        }
        value = (self == .workout ? min(recorded, value) : value) / 60
      }
      var data: [String: Any] = ["count": count, "unit": unit]
      if count > 0 { data["value"] = value }
      return data
    }

    private static func activeTime(_ workout: HKWorkout) -> [DateInterval] {
      var spans: [DateInterval] = []
      var start: Date? = workout.startDate
      for event in workout.workoutEvents ?? [] {
        let date = event.dateInterval.start
        guard date >= workout.startDate, date <= workout.endDate else { continue }
        switch event.type {
        case .pause:
          if let start, date > start { spans.append(DateInterval(start: start, end: date)) }
          start = nil
        case .resume: if start == nil { start = date }
        default: break
        }
      }
      if let start, start < workout.endDate { spans.append(DateInterval(start: start, end: workout.endDate)) }
      return spans
    }
  }

  private func health() {
    func instant(_ key: String) -> Date? {
      guard let ms = request.input[key] as? NSNumber, CFGetTypeID(ms) != CFBooleanGetTypeID(),
        (0...4102444800000).contains(ms.doubleValue) else { return nil }
      return Date(timeIntervalSince1970: ms.doubleValue / 1000)
    }
    guard let raw = request.input["kind"] as? String, let metric = Metric(rawValue: raw),
      let from = instant("startMs"), let to = instant("endMs"), from < to, to.timeIntervalSince(from) <= 7 * 86400
    else { request.finish("failed", "invalid_request"); return }
    let window = DateInterval(start: from, end: to)
    let formatter = KeeDeviceData.reviewDate(.medium)
    let range = formatter.string(from: from) + " — " + formatter.string(from: to)
    request.confirm("查看健康摘要", .init(range, symbol: "heart", action: "允许一次",
      fields: [("可见信息", "\(metric.label)和记录数")])) { [weak self] in
      guard let self, self.active else { return }
      let type = metric.sampleType
      self.store.requestAuthorization(toShare: [], read: [type]) { [weak self] success, error in
        DispatchQueue.main.async {
          guard let self, self.active else { return }
          if (error as? HKError)?.code == .errorUserCanceled { self.request.finish("cancelled"); return }
          guard success else { self.request.finish("failed", "health_unavailable"); return }
          self.read(metric, type, window)
        }
      }
    }
  }

  private func read(_ metric: Metric, _ type: HKSampleType, _ window: DateInterval) {
    let query = HKSampleQuery(sampleType: type, predicate: metric.predicate(window), limit: HKObjectQueryNoLimit,
      sortDescriptors: nil) { [weak self] _, samples, error in
      // Read access is private. Neither an empty result nor a completed authorization prompt proves permission.
      let code = (error as? HKError)?.code
      let available = error == nil || code == .errorNoData || code == .errorAuthorizationDenied
      let summary = available ? metric.summary(error == nil ? samples ?? [] : [], window) : nil
      DispatchQueue.main.async {
        guard let self, self.active else { return }
        self.query = nil
        if let summary { self.request.complete(summary) }
        else { self.request.finish("failed", "health_unavailable") }
      }
    }
    self.query = query
    store.execute(query)
  }
}
#endif

#if KEECO_NFC
extension KeeDeviceSensors: NFCNDEFReaderSessionDelegate {
  func readerSession(_ session: NFCNDEFReaderSession, didDetectNDEFs messages: [NFCNDEFMessage]) {
    guard active, reader === session else { return }
    reader = nil
    guard messages.count == 1, let message = messages.first else { request.finish("failed", "nfc_unavailable"); return }
    for record in message.records where record.typeNameFormat == .nfcWellKnown {
      let value: (String, String)
      if let text = record.wellKnownTypeTextPayload().0 { value = ("text", text) }
      else if let url = record.wellKnownTypeURIPayload() { value = ("url", url.absoluteString) }
      else { continue }
      guard (1...4000).contains(value.1.utf16.count) else { break }
      request.complete(["kind": value.0, "text": value.1])
      return
    }
    request.finish("failed", "nfc_unsupported_record")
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
