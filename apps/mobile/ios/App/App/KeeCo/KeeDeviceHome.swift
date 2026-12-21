import Foundation
import HomeKit

/// The person's HomeKit homes. The system asks for access the moment a home manager is created, so
/// one is created only from a confirmed operation or the person's own permission request, and
/// afterwards only once they have answered.
final class KeeHomes: NSObject, HMHomeManagerDelegate {
  static let shared = KeeHomes()
  private static let answered = "keeco.device.home.answered"
  private let lock = NSLock()
  private var status: HMHomeManagerAuthorizationStatus?
  private var manager: HMHomeManager?
  private var loaded = false
  private var listed = false
  private var waiting: [() -> Void] = []

  /// Main thread. Calls back on it once the homes are loaded or access is known to be refused.
  /// `ask` lets the system prompt appear.
  func ready(ask: Bool, _ then: @escaping () -> Void) {
    guard KeeDeviceBuild.production != nil else { then(); return }
    if manager == nil {
      guard ask || UserDefaults.standard.bool(forKey: KeeHomes.answered) else { then(); return }
      let created = HMHomeManager()
      created.delegate = self
      manager = created
    }
    if loaded { then(); return }
    var called = false
    let once = { if !called { called = true; then() } }
    waiting.append(once)
    DispatchQueue.main.asyncAfter(deadline: .now() + (ask ? 120 : 15), execute: once)
  }
  private func note(_ status: HMHomeManagerAuthorizationStatus) {
    lock.lock(); self.status = status; lock.unlock()
    if status.contains(.determined) { UserDefaults.standard.set(true, forKey: KeeHomes.answered) }
    // Nothing is settled while the system prompt is still open. Homes arrive only with access, so
    // after a refusal there is nothing more to wait for.
    guard status.contains(.restricted) || (status.contains(.determined) && (listed || !status.contains(.authorized))) else { return }
    loaded = true
    let ready = waiting
    waiting = []
    ready.forEach { $0() }
  }
  func homeManagerDidUpdateHomes(_ manager: HMHomeManager) { listed = true; note(manager.authorizationStatus) }
  func homeManager(_ manager: HMHomeManager, didUpdate status: HMHomeManagerAuthorizationStatus) { note(status) }

  /// Any thread. Reads what `ready` loaded and never makes the system ask.
  var state: String {
    guard KeeDeviceBuild.production != nil else { return "unavailable" }
    lock.lock(); defer { lock.unlock() }
    guard let status else { return "not-determined" }
    if status.contains(.restricted) { return "unavailable" }
    if status.contains(.authorized) { return "granted" }
    return status.contains(.determined) ? "denied" : "not-determined"
  }
  /// Main thread.
  var accessories: [(home: HMHome, accessory: HMAccessory)] {
    (manager?.homes ?? []).flatMap { home in home.accessories.map { (home, $0) } }
  }
  var authorized: Bool {
    guard let status = manager?.authorizationStatus else { return false }
    return status.contains(.authorized) && !status.contains(.restricted)
  }
}

/// HomeKit accessories and their power and brightness. Create on the main thread.
final class KeeDeviceHome: NSObject, KeeDeviceOperation {
  typealias Access = KeeDeviceData.Access
  typealias Failure = KeeDeviceData.Failure
  private final class Box<T> { var value: T? }
  private typealias Part = (kind: String, power: HMCharacteristic?, brightness: HMCharacteristic?)
  static var actions: [String] { KeeHomes.shared.state == "unavailable" ? [] : ["home.read", "home.set"] }
  private static let kinds: [(String, String)] = [
    (HMServiceTypeLightbulb, "light"), (HMServiceTypeFan, "fan"), (HMServiceTypeVentilationFan, "fan"), (HMServiceTypeOutlet, "outlet"), (HMServiceTypeSwitch, "switch"),
    (HMServiceTypeThermostat, "thermostat"), (HMServiceTypeHeaterCooler, "thermostat"), (HMServiceTypeLockMechanism, "lock"), (HMServiceTypeWindowCovering, "blind"),
    (HMServiceTypeTemperatureSensor, "sensor"), (HMServiceTypeHumiditySensor, "sensor"), (HMServiceTypeMotionSensor, "sensor"), (HMServiceTypeContactSensor, "sensor"),
    (HMServiceTypeOccupancySensor, "sensor"), (HMServiceTypeLightSensor, "sensor"), (HMServiceTypeLeakSensor, "sensor"), (HMServiceTypeSmokeSensor, "sensor"),
    (HMServiceTypeCarbonMonoxideSensor, "sensor"), (HMServiceTypeCarbonDioxideSensor, "sensor"), (HMServiceTypeAirQualitySensor, "sensor")
  ]

  let action: String
  private let limit: Int
  private let offset: Int
  private let ref: UUID?
  private let on: Bool?
  private let brightness: Int?
  private struct Destination: Equatable {
    let home: UUID
    let room: UUID?
    let name: String
    let place: String
    let characteristics: [UUID]
  }
  private var reviewed: Destination?

  init(_ action: String, _ input: [String: Any]) throws {
    guard KeeDeviceHome.actions.contains(action) else { throw Failure.invalid }
    var limit = 1, offset = 0
    if action == "home.read" {
      guard let value = input["limit"] as? Int, (1...100).contains(value) else { throw Failure.invalid }
      limit = value
      if let cursor = input["cursor"] as? String {
        guard cursor.count <= 9, let value = Int(cursor), value > 0 else { throw Failure.invalid }
        offset = value
      }
    }
    self.action = action; self.limit = limit; self.offset = offset
    ref = (input["ref"] as? String).flatMap { UUID(uuidString: $0) }
    on = input["on"] as? Bool
    // JSON true and false bridge to 1 and 0; only a number is a brightness.
    brightness = (input["brightness"] as? NSNumber).flatMap { CFGetTypeID($0) == CFBooleanGetTypeID() ? nil : $0 as? Int }
    if action == "home.set" {
      guard input["ref"] is String, on != nil || brightness != nil, (0...100).contains(brightness ?? 0), (input["brightness"] == nil) == (brightness == nil) else { throw Failure.invalid }
    }
    super.init()
  }

  var confirms: Bool { true }
  var title: String { action == "home.read" ? "读取家庭设备" : "操作家庭设备" }
  var subject: String { "“家庭”数据" }
  var review: KeeDeviceReview {
    guard action == "home.set" else {
      return .query("已授权的家庭设备", symbol: "house",
        fields: [("可见信息", "家庭、房间和设备名称，设备类型、连接状态、开关和亮度")])
    }
    reviewed = try? resolve().destination
    guard let reviewed else { return .init("", symbol: "house", action: "确认调整") }
    var changes: [String] = []
    if let on { changes.append(on ? "打开" : "关闭") }
    if let brightness { changes.append("亮度调到 \(brightness)%") }
    return .init(reviewed.name, symbol: "house", action: "确认调整",
      fields: [("位置", reviewed.place), ("操作", changes.joined(separator: "，"))])
  }
  var access: Access {
    let state = KeeHomes.shared.state
    return state == "granted" ? .granted : state == "not-determined" ? .undetermined : .refused
  }
  func requestAccess(_ completion: @escaping (Bool) -> Void) {
    DispatchQueue.main.async { KeeHomes.shared.ready(ask: true) { completion(KeeHomes.shared.state == "granted") } }
  }
  func prepare(_ then: @escaping (String?) -> Void) {
    KeeHomes.shared.ready(ask: false) {
      guard self.action == "home.set" else { then(nil); return }
      do { _ = try self.resolve(); then(nil) }
      catch Failure.refused(let code) { then(code) }
      catch { then("data_unavailable") }
    }
  }

  private func resolve() throws -> (destination: Destination, writes: [(HMCharacteristic, NSNumber)]) {
    guard KeeHomes.shared.authorized else { throw Failure.refused("permission_denied") }
    guard let item = KeeHomes.shared.accessories.first(where: { $0.accessory.uniqueIdentifier == ref }),
      let name = KeeDeviceData.reviewName(item.accessory.name) else { throw Failure.refused("data_unavailable") }
    guard item.accessory.isReachable else { throw Failure.refused("home_unreachable") }
    let part = Self.part(item.accessory)
    var writes: [(HMCharacteristic, NSNumber)] = []
    if let on {
      guard let power = part.power, ["light", "switch", "outlet", "fan"].contains(part.kind) else { throw Failure.refused("home_unsupported") }
      writes.append((power, power.characteristicType == HMCharacteristicTypeActive ? NSNumber(value: on ? 1 : 0) : NSNumber(value: on)))
    }
    if let brightness {
      guard part.kind == "light", let level = part.brightness else { throw Failure.refused("home_unsupported") }
      writes.append((level, NSNumber(value: brightness)))
    }
    guard !writes.isEmpty, writes.allSatisfy({ $0.0.properties.contains(HMCharacteristicPropertyWritable)
      && $0.0.properties.contains(HMCharacteristicPropertyReadable) }) else { throw Failure.refused("home_unsupported") }
    let place = [item.home.name, item.accessory.room?.name].compactMap { KeeDeviceData.reviewName($0) }.joined(separator: " · ")
    return (Destination(home: item.home.uniqueIdentifier, room: item.accessory.room?.uniqueIdentifier,
      name: name, place: place, characteristics: writes.map { $0.0.uniqueIdentifier }), writes)
  }
  private static func part(_ accessory: HMAccessory) -> Part {
    for (type, kind) in kinds {
      guard let service = accessory.services.first(where: { $0.serviceType == type }) else { continue }
      let find = { (type: String) in service.characteristics.first { $0.characteristicType == type } }
      return (kind, find(HMCharacteristicTypePowerState) ?? (kind == "fan" ? find(HMCharacteristicTypeActive) : nil), find(HMCharacteristicTypeBrightness))
    }
    return ("other", nil, nil)
  }

  func perform() throws -> [String: Any] {
    guard action == "home.read", access == .granted else { throw Failure.invalid }
    return try list()
  }

  private func list() throws -> [String: Any] {
    var all: [(home: HMHome, accessory: HMAccessory)] = []
    let fresh = DispatchGroup()
    DispatchQueue.main.sync {
      all = KeeHomes.shared.accessories.sorted {
        ($0.home.name, $0.accessory.room?.name ?? "", $0.accessory.name, $0.accessory.uniqueIdentifier.uuidString)
          < ($1.home.name, $1.accessory.room?.name ?? "", $1.accessory.name, $1.accessory.uniqueIdentifier.uuidString)
      }
      // What HomeKit holds can be hours old, so the page's own values are read from the accessories.
      for item in all.dropFirst(offset).prefix(limit) where item.accessory.isReachable {
        let part = KeeDeviceHome.part(item.accessory)
        for value in [part.power, part.brightness].compactMap({ $0 }) where value.properties.contains(HMCharacteristicPropertyReadable) {
          fresh.enter()
          value.readValue { _ in fresh.leave() }
        }
      }
    }
    guard offset <= all.count else { throw Failure.invalid }
    _ = fresh.wait(timeout: .now() + 5)
    var result: [String: Any] = [:]
    DispatchQueue.main.sync {
      result["records"] = all.dropFirst(offset).prefix(limit).map { item -> [String: Any] in
        let part = KeeDeviceHome.part(item.accessory)
        var record: [String: Any] = [
          "ref": item.accessory.uniqueIdentifier.uuidString.lowercased(), "home": KeeDeviceData.clip(item.home.name, 500),
          "room": KeeDeviceData.clip(item.accessory.room?.name, 500), "name": KeeDeviceData.clip(item.accessory.name, 500),
          "kind": part.kind, "reachable": item.accessory.isReachable
        ]
        if let on = part.power?.value as? NSNumber { record["on"] = on.boolValue }
        if let level = part.brightness?.value as? NSNumber { record["brightness"] = min(100, max(0, level.intValue)) }
        return record
      }
    }
    if offset + limit < all.count { result["cursor"] = String(offset + limit) }
    return result
  }

  enum Phase { case write, verify }

  // HomeKit accepts changes separately. Once a write starts, cancellation or a missing
  // readback cannot establish that the accessory stayed in its original state.
  static func apply(count: Int, submit: (Phase, Int, @escaping (Bool) -> Void) throws -> Void) throws {
    var submitted = false
    do {
      for phase in [Phase.write, .verify] {
        for index in 0..<count {
          let accepted = Box<Bool>(), done = DispatchSemaphore(value: 0)
          try submit(phase, index) { accepted.value = $0; done.signal() }
          submitted = true
          guard done.wait(timeout: .now() + 15) == .success, accepted.value == true else { throw Failure.invalid }
        }
      }
    } catch {
      if submitted { throw Failure.refused("write_unverified") }
      throw error
    }
  }

  func change(commit: (Phase, () -> Void) throws -> Void) throws {
    guard action == "home.set", let reviewed else { throw Failure.refused("target_changed") }
    try Self.apply(count: reviewed.characteristics.count) { phase, index, finish in
      try DispatchQueue.main.sync {
        let current = try resolve()
        guard current.destination == reviewed else { throw Failure.refused("target_changed") }
        let (characteristic, value) = current.writes[index]
        try commit(phase) {
          switch phase {
          case .write: characteristic.writeValue(value) { finish($0 == nil) }
          case .verify: characteristic.readValue { error in finish(error == nil && (characteristic.value as? NSNumber) == value) }
          }
        }
      }
    }
  }
}
