#if KEECO_HEALTHKIT
import Foundation
import HealthKit

struct KeeHealthRead {
  static let maxSamples = 20_000
  let metric: Metric
  let window: DateInterval
  let includeSources: Bool
  let onDeviceOnly: Bool

  init?(_ action: String, _ input: [String: Any]) {
    func instant(_ key: String) -> Int64? {
      guard let ms = input[key] as? NSNumber, CFGetTypeID(ms) != CFBooleanGetTypeID(),
        (0...4102444800000).contains(ms.doubleValue), ms.doubleValue == Double(ms.int64Value) else { return nil }
      return ms.int64Value
    }
    // Older trusted carriers supplied ISO display values in addition to the
    // effective, scope-limited instants. Only the latter define the query.
    var keys: Set<String> = ["startMs", "endMs", "includeSources", "onDeviceOnly"]
    if input["startAt"] != nil || input["endAt"] != nil {
      guard input["startAt"] is String, input["endAt"] is String else { return nil }
      keys.formUnion(["startAt", "endAt"])
    }
    if action == "health.summary" {
      guard let kind = input["kind"] as? String, let metric = Metric(rawValue: kind), metric != .steps else { return nil }
      self.metric = metric
      keys.insert("kind")
    } else if action == "health.steps" { metric = .steps }
    else { return nil }
    guard Set(input.keys).isSubset(of: keys), let start = instant("startMs"), let end = instant("endMs"),
      (1...604800000).contains(end - start) else { return nil }
    for key in ["includeSources", "onDeviceOnly"] where input[key] != nil {
      guard let flag = input[key] as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID(), flag.boolValue else { return nil }
    }
    includeSources = input["includeSources"] != nil
    onDeviceOnly = input["onDeviceOnly"] != nil
    window = DateInterval(start: Date(timeIntervalSince1970: Double(start) / 1000), end: Date(timeIntervalSince1970: Double(end) / 1000))
  }

  var title: String { metric == .steps ? "查询健康步数" : "查看健康摘要" }
  var review: KeeDeviceReview {
    let format = DateFormatter()
    format.locale = Locale(identifier: "zh_CN")
    let exact = [window.start, window.end].contains { Int64(($0.timeIntervalSince1970 * 1000).rounded()) % 1000 != 0 }
    format.dateFormat = "yyyy年M月d日 HH:mm:ss" + (exact ? ".SSS" : "")
    var range = format.string(from: window.start) + " — " + format.string(from: window.end)
    if format.timeZone.secondsFromGMT(for: window.start) != format.timeZone.secondsFromGMT(for: window.end) {
      format.dateFormat += " Z"
      range = format.string(from: window.start) + " — " + format.string(from: window.end)
    }
    return .init("", symbol: "heart", action: "允许一次", fields: [
      ("时间范围", range),
      ("可见信息", metric == .steps ? "步数总计" : metric.label + "和记录数"),
      ("数据来源", includeSources ? "包含名称，最多 12 个" : "不包含")
    ], hint: onDeviceOnly ? "结果仅在本机显示，不会提供给任务或模型。" : "结果可能提供给本次任务和获准使用的模型，不返回单条记录。",
      source: "Apple 健康")
  }

  struct Sources {
    private var names = Set<String>()
    private var omitted = false

    mutating func add(_ raw: String?) {
      guard let raw, raw.rangeOfCharacter(from: .controlCharacters.union(.newlines)) == nil else { omitted = true; return }
      let name = raw.trimmingCharacters(in: .whitespaces)
      guard (1...255).contains(name.utf16.count), !name.unicodeScalars.contains(where: { $0.properties.isBidiControl }) else { omitted = true; return }
      guard !names.contains(name) else { return }
      if names.count < 12 { names.insert(name) }
      else { omitted = true }
    }

    func attach(to data: inout [String: Any]) {
      guard data["value"] != nil else { return }
      if !names.isEmpty { data["sources"] = names.sorted() }
      if omitted || names.isEmpty { data["sourcesTruncated"] = true }
    }
  }

  var empty: [String: Any] {
    metric == .steps ? ["unit": "steps"] : ["unit": metric.unit, "count": 0]
  }

  func steps(_ amount: Double?, source: String? = nil) -> [String: Any]? {
    guard let amount else { return empty }
    guard amount.isFinite, amount >= 0, amount <= 9_007_199_254_740_991 else { return nil }
    var data: [String: Any] = ["unit": "steps", "value": Int(amount.rounded())]
    if includeSources {
      var sources = Sources()
      sources.add(source)
      sources.attach(to: &data)
    }
    return data
  }

  // HealthKit automatically merges overlapping sources for the total. Its
  // per-source statistics use a different merge mode. They cannot establish
  // which of several sources actually contributed to that merged total.
  static func stepSource(_ statistics: HKStatistics?, total: Double) -> String? {
    guard let sources = statistics?.sources, sources.count == 1, let source = sources.first,
      statistics?.sumQuantity(for: source)?.doubleValue(for: .count()) == total else { return nil }
    return source.name
  }

  enum Metric: String {
    case steps, heartRate, weight, sleep, workout
    var sampleType: HKSampleType {
      switch self {
      case .steps: return HKQuantityType(.stepCount)
      case .heartRate: return HKQuantityType(.heartRate)
      case .weight: return HKQuantityType(.bodyMass)
      case .sleep: return HKCategoryType(.sleepAnalysis)
      case .workout: return HKObjectType.workoutType()
      }
    }
    var label: String {
      switch self {
      case .steps: return "步数总计"
      case .heartRate: return "平均心率"
      case .weight: return "最近一次体重"
      case .sleep: return "睡眠总时长"
      case .workout: return "运动总时长"
      }
    }
    var unit: String { self == .steps ? "steps" : self == .heartRate ? "bpm" : self == .weight ? "kg" : "minutes" }

    func predicate(_ window: DateInterval) -> NSPredicate {
      let period = HKQuery.predicateForSamples(withStart: window.start, end: window.end,
        options: self == .heartRate || self == .weight || self == .steps ? [.strictStartDate, .strictEndDate] : [])
      guard self == .sleep else { return period }
      let asleep: NSPredicate
      if #available(iOS 16.0, *) {
        asleep = HKCategoryValueSleepAnalysis.predicateForSamples(equalTo: HKCategoryValueSleepAnalysis.allAsleepValues)
      } else {
        asleep = HKQuery.predicateForCategorySamples(with: .equalTo, value: HKCategoryValueSleepAnalysis.asleep.rawValue)
      }
      return NSCompoundPredicate(andPredicateWithSubpredicates: [period, asleep])
    }

    func summary(_ samples: [HKSample], _ window: DateInterval, includeSources: Bool) -> [String: Any] {
      var sources = Sources()
      func source(_ sample: HKSample) -> String? { (sample.sourceRevision as HKSourceRevision?)?.source.name }
      var count = 0, value = 0.0
      switch self {
      case .steps: return ["unit": unit]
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
            if includeSources { sources.add(source(sample)) }
            value += (amount - value) * Double(sample.count) / Double(count)
          } else {
            let date = discrete?.mostRecentQuantityDateInterval.end ?? sample.endDate
            if date > latest {
              latest = date
              value = amount
              if includeSources { sources = Sources(); sources.add(source(sample)) }
            } else if date == latest, includeSources {
              // Equal timestamps do not identify a unique latest writer.
              sources = Sources()
            }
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
          if includeSources { sources.add(source(sample)) }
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
      if includeSources { sources.attach(to: &data) }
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
}
#endif
