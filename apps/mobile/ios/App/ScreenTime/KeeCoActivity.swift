import DeviceActivity
import UserNotifications

final class KeeCoActivity: DeviceActivityMonitor {
  private typealias Store = KeeScreenTimeStore
  private let store = (Bundle.main.object(forInfoDictionaryKey: "KeeCoScreenTimeGroup") as? String)
    .flatMap(Store.group)

  override func intervalDidStart(for activity: DeviceActivityName) {
    super.intervalDidStart(for: activity)
    // A suspended app may have passed its lease deadline since the previous interval.
    _ = try? store?.active(activity)
  }

  override func eventDidReachThreshold(_ event: DeviceActivityEvent.Name, activity: DeviceActivityName) {
    super.eventDidReachThreshold(event, activity: activity)
    guard event == Store.event, let store, (try? store.reached(activity)) == true else { return }

    let center = UNUserNotificationCenter.current()
    center.getNotificationSettings { settings in
      switch settings.authorizationStatus {
      case .authorized, .ephemeral, .provisional: break
      default: return
      }
      guard (try? store.active(activity)) == true else { return }
      let content = UNMutableNotificationContent()
      content.title = "屏幕使用时间提醒"
      content.body = "今天所选项目已达到设置的使用时长。"
      content.sound = .default
      center.add(UNNotificationRequest(identifier: activity.rawValue, content: content, trigger: nil)) { _ in
        // The account may have changed while the system accepted the request.
        if (try? store.active(activity)) != true { Store.clearNotice(activity) }
      }
    }
  }
}
