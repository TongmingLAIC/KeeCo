import Foundation
import UserNotifications

/** Native scheduling only. The trusted producer supplies owner-scoped, bounded todo projections. */
final class KeeTodoReminders {
  private static let openLock = NSLock()
  private static var opened: [String:Any]?
  static func captureOpen(_ response: UNNotificationResponse) {
    let request = response.notification.request
    guard request.identifier.hasPrefix("keeco.todo."), let route=request.content.userInfo["keecoTodoRoute"] as? String,
          route.range(of:"^/\\?homeView=todos&todoId=[0-9a-f-]{36}$",options:.regularExpression) != nil,
          let owner=request.content.userInfo["ownerId"] as? String, UUID(uuidString:owner) != nil else {return}
    openLock.lock(); opened=["route":route,"ownerId":owner];openLock.unlock()
    DispatchQueue.main.async {
      NotificationCenter.default.post(name: Notification.Name("KeeCoTodoOpened"), object: nil)
    }
  }
  private let center = UNUserNotificationCenter.current()
  private let lock = NSLock()
  private var sequence = 0
  private var jobs: [Int: [String: Any]] = [:]
  private func finish(_ job: Int, _ result: [String: Any]) { lock.lock(); jobs[job] = result; lock.unlock() }
  private func encode(_ value: [String: Any]) -> String { (try? String(data: JSONSerialization.data(withJSONObject: value), encoding: .utf8)) ?? "{\"error\":true}" }
  func call(_ operation: String, _ raw: String) -> String {
    guard raw.utf8.count <= 200000, let bytes = raw.data(using: .utf8), let input = (try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any] else { return encode(["error":true]) }
    if operation == "take" {
      Self.openLock.lock();let pending=Self.opened;Self.opened=nil;Self.openLock.unlock()
      return encode(["route": pending?["ownerId"] as? String == input["ownerId"] as? String ? pending?["route"] ?? NSNull() : NSNull()])
    }
    if operation == "poll" {
      guard let id = input["job"] as? Int else { return encode(["error":true]) }
      lock.lock(); let result = jobs[id] ?? ["error":true]; if result["status"] as? String != "pending" { jobs.removeValue(forKey:id) }; lock.unlock(); return encode(result)
    }
    lock.lock()
    if jobs.count >= 16 { lock.unlock(); return encode(["error":true]) }
    sequence += 1; let job=sequence; jobs[job] = ["status":"pending","job":job]; lock.unlock()
    if operation == "status" {
      center.getNotificationSettings { settings in self.finish(job,["status":self.state(settings)]) }
    } else if operation == "pending", let owner = input["ownerId"] as? String, UUID(uuidString: owner) != nil {
      let prefix = "keeco.todo." + owner + "."
      center.getPendingNotificationRequests { pending in
        let keys = pending.compactMap { request -> String? in
          guard request.identifier.hasPrefix(prefix) else { return nil }
          return String(request.identifier.dropFirst(prefix.count))
        }
        self.finish(job, ["keys": keys])
      }
    } else if operation == "request" {
      center.requestAuthorization(options:[.alert,.sound,.badge]) { granted,error in self.finish(job,error == nil ? ["status":granted ? "granted":"denied"]:["error":true]) }
    } else if operation == "replace" {
      let retain = input["retain"] as? [String] ?? []
      guard let owner=input["ownerId"] as? String, UUID(uuidString:owner) != nil, let reminders=input["reminders"] as? [[String:Any]], reminders.count + retain.count <= 60 else { finish(job,["error":true]); return encode(["status":"pending","job":job]) }
      let prefix="keeco.todo."+owner+"."
      var requests:[UNNotificationRequest]=[]
      for row in reminders {
        guard let key=row["key"] as? String, key.range(of:"^[a-f0-9]{64}$",options:.regularExpression) != nil,
              let title=row["title"] as? String, title.count<=500, let at=row["at"] as? Double, at.isFinite, at>Date().timeIntervalSince1970*1000,
              let route=row["route"] as? String, route.hasPrefix("/?homeView=todos&todoId=") else { finish(job,["error":true]); return encode(["status":"pending","job":job]) }
        let content=UNMutableNotificationContent();content.title="待办提醒";content.body=title;content.sound = .default;content.userInfo=["keecoTodoRoute":route,"ownerId":owner]
        if #available(iOS 16, *) { content.filterCriteria = KeeReminderFocusFilter.criterion }
        let delay=max(1,at/1000-Date().timeIntervalSince1970)
        requests.append(UNNotificationRequest(identifier:prefix+key,content:content,trigger:UNTimeIntervalNotificationTrigger(timeInterval:delay,repeats:false)))
      }
      center.getPendingNotificationRequests { pending in
        let wanted = Set(requests.map(\.identifier)).union(retain.map { prefix + $0 })
        self.center.removePendingNotificationRequests(withIdentifiers:pending.filter{$0.identifier.hasPrefix("keeco.todo.") && !wanted.contains($0.identifier)}.map(\.identifier))
        self.center.getNotificationSettings { settings in
          guard self.state(settings)=="granted" else {self.finish(job,["status":self.state(settings)]);return}
          let group=DispatchGroup();let resultLock=NSLock();var failed=false
          for request in requests {group.enter();self.center.add(request){error in if error != nil {resultLock.lock();failed=true;resultLock.unlock()};group.leave()}}
          group.notify(queue:.global()){resultLock.lock();let bad=failed;resultLock.unlock();self.finish(job,["status":bad ? "failed":"scheduled","scheduled":requests.count])}
        }
      }
    } else {finish(job,["error":true])}
    return encode(["status":"pending","job":job])
  }
  private func state(_ settings: UNNotificationSettings)->String {
    switch settings.authorizationStatus {case .authorized,.provisional,.ephemeral:return "granted";case .denied:return "denied";case .notDetermined:return "prompt";@unknown default:return "unavailable"}
  }
}
