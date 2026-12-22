#if targetEnvironment(simulator)
import EventKit
import EventKitUI
import MessageUI
import UIKit
import UserNotifications
import XCTest
@testable import App

final class KeeCalendarPlanTests: XCTestCase {
  @MainActor private final class Fixture {
    let bridge = KeeDeviceFacilities()
    let events = KeeDeviceData.events
    let window: UIWindow
    let host: UIViewController
    var calendars = [EKCalendar]()
    var start = Calendar(identifier: .gregorian).date(from: DateComponents(year: 2030, month: 6, day: 10, hour: 10))!
    var event: [String: Any] {
      ["title": "项目周会", "startMs": start.timeIntervalSince1970 * 1000,
        "endMs": start.addingTimeInterval(3600).timeIntervalSince1970 * 1000,
        "location": "三楼会议室", "notes": "核对交付时间", "chooseOnDevice": true]
    }
    init(needsCalendarAccess: Bool = true) throws {
      if needsCalendarAccess {
        guard #available(iOS 17, *), EKEventStore.authorizationStatus(for: .event) == .fullAccess,
          EKEventStore.authorizationStatus(for: .reminder) == .fullAccess else {
          throw XCTSkip("Requires isolated simulator calendar and reminder permissions")
        }
      }
      let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
      window = try XCTUnwrap(scene.windows.first { $0.isKeyWindow })
      host = try XCTUnwrap(window.rootViewController)
    }
    func create(_ entity: EKEntityType, _ title: String) throws -> EKCalendar {
      let normal = entity == .event ? events.defaultCalendarForNewEvents : events.defaultCalendarForNewReminders()
      let source = try XCTUnwrap(normal?.source)
      guard source.sourceType == .local else { throw XCTSkip("Synthetic local calendars only") }
      let calendar = EKCalendar(for: entity, eventStore: events)
      calendar.source = source
      calendar.title = title
      try events.saveCalendar(calendar, commit: true)
      calendars.append(calendar)
      return calendar
    }
    func tearDown() {
      _ = bridge.call("close", "{}")
      for calendar in calendars where events.calendar(withIdentifier: calendar.calendarIdentifier) != nil {
        XCTAssertNoThrow(try events.removeCalendar(calendar, commit: true))
      }
    }
    func call(_ op: String, _ input: [String: Any]) throws -> Any {
      let raw = String(decoding: try JSONSerialization.data(withJSONObject: input), as: UTF8.self)
      let object = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(bridge.call(op, raw).utf8)) as? [String: Any])
      return try XCTUnwrap(object["value"], op)
    }
    func wait(_ ready: () -> Bool) {
      let limit = Date().addingTimeInterval(8)
      while !ready() && Date() < limit { RunLoop.main.run(until: Date().addingTimeInterval(0.04)) }
      XCTAssertTrue(ready())
    }
    func present(_ action: String, _ args: [String: Any]) throws -> (Int, KeeDeviceConfirm) {
      let id = try XCTUnwrap(call("start", ["action": action, "input": args, "approved": true]) as? Int)
      wait { self.host.presentedViewController?.isBeingPresented == false }
      let dialog = try XCTUnwrap(host.presentedViewController as? KeeDeviceConfirm)
      XCTAssertFalse(dialog.accept.isEnabled)
      XCTAssertTrue(dialog.message.contains("请选择"))
      XCTAssertTrue(dialog.destination.showsMenuAsPrimaryAction)
      return (id, dialog)
    }
    func finish(_ id: Int, _ dialog: KeeDeviceConfirm, cancel: Bool = false) throws -> [String: Any] {
      (cancel ? dialog.cancel : dialog.accept).sendActions(for: .touchUpInside)
      defer { _ = try? call("release", ["id": id]) }
      var result = [String: Any]()
      wait {
        result = (try? self.call("poll", ["id": id]) as? [String: Any]) ?? [:]
        return result["status"] as? String != "pending"
      }
      return result
    }
    func choose(_ calendar: EKCalendar, _ dialog: KeeDeviceConfirm) throws {
      let target = try XCTUnwrap(dialog.plan?.choices.first { $0.id == calendar.calendarIdentifier })
      dialog.choose(target)
      XCTAssertTrue(dialog.message.contains(calendar.title + " · 本机"))
      XCTAssertFalse(dialog.message.contains(calendar.calendarIdentifier))
      XCTAssertTrue(dialog.accept.isEnabled)
    }
  }

  @MainActor private func capture(_ window: UIWindow, _ name: String) {
    window.layoutIfNeeded()
    let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
      window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
    }
    let attachment = XCTAttachment(image: image)
    attachment.name = name
    attachment.lifetime = .keepAlways
    add(attachment)
  }

  @MainActor func testWeeklyEventInSelectedCalendar() throws {
    let f = try Fixture()
    defer { f.tearDown() }
    let target = try f.create(.event, "工作")
    let (id, dialog) = try f.present("event.create", f.event)
    try f.choose(target, dialog)
    dialog.repeatEvery(.weekly)
    XCTAssertTrue(dialog.message.contains("每周，共 4 次"))
    capture(f.window, "WeeklyEvent")
    let result = try f.finish(id, dialog)
    XCTAssertEqual(result["status"] as? String, "completed", "\(result)")
    let ref = try XCTUnwrap(result["ref"] as? String)
    let range = f.events.predicateForEvents(withStart: f.start.addingTimeInterval(-10),
      end: f.start.addingTimeInterval(35 * 86400), calendars: [target])
    let found = f.events.events(matching: range).sorted { $0.startDate < $1.startDate }
    XCTAssertEqual(found.count, 4)
    XCTAssertEqual(found.first.map(KeeDeviceData.eventRef), ref)
    XCTAssertEqual(Set(found.map(KeeDeviceData.eventRef)).count, 4)
    XCTAssertTrue(found.allSatisfy { $0.calendar.calendarIdentifier == target.calendarIdentifier })
    XCTAssertEqual(found.last?.startDate, Calendar.current.date(byAdding: .day, value: 21, to: f.start))
    XCTAssertTrue(found.allSatisfy { $0.notes == "核对交付时间" && $0.location == "三楼会议室" })
  }

  @MainActor func testAllDayUsesOffsetDatesWithExclusiveEnd() throws {
    let f = try Fixture()
    defer { f.tearDown() }
    let target = try f.create(.event, "出差")
    let start = "2030-06-10T00:00:00+14:00", end = "2030-06-11T00:00:00+14:00"
    let formatter = ISO8601DateFormatter()
    let a = try XCTUnwrap(formatter.date(from: start)), b = try XCTUnwrap(formatter.date(from: end))
    let input = f.event.merging(["allDay": true, "startAt": "2030-06-10T00:00+14:00", "endAt": "2030-06-11T00:00:00.000+1400",
      "startMs": a.timeIntervalSince1970 * 1000, "endMs": b.timeIntervalSince1970 * 1000] as [String: Any]) { $1 }
    let (id, dialog) = try f.present("event.create", input)
    try f.choose(target, dialog)
    let plan = try XCTUnwrap(dialog.plan)
    XCTAssertFalse(plan.allowsRepeat)
    XCTAssertTrue(dialog.message.contains("6月10日"))
    XCTAssertFalse(dialog.message.contains("6月11日"))
    capture(f.window, "AllDayEvent")
    let result = try f.finish(id, dialog)
    XCTAssertEqual(result["status"] as? String, "completed", "\(result)")
    let ref = try XCTUnwrap(result["ref"] as? String)
    let saved = try XCTUnwrap(KeeDeviceData.event(ref)?.item)
    let calendar = Calendar(identifier: .gregorian)
    XCTAssertTrue(saved.isAllDay)
    XCTAssertEqual(saved.startDate, calendar.date(from: DateComponents(year: 2030, month: 6, day: 10)))
    let exclusive = try XCTUnwrap(KeeCalendarPlan.exclusiveEnd(of: saved))
    XCTAssertEqual(exclusive, calendar.date(from: DateComponents(year: 2030, month: 6, day: 11)))
    XCTAssertEqual(saved.calendar.calendarIdentifier, target.calendarIdentifier)
    let read = try KeeDeviceData("calendar.read", ["startMs": saved.startDate.timeIntervalSince1970 * 1000,
      "endMs": exclusive.timeIntervalSince1970 * 1000, "calendars": [target.calendarIdentifier], "limit": 10]).perform()
    let records = try XCTUnwrap(read["records"] as? [[String: Any]])
    XCTAssertEqual(records.count, 1)
    XCTAssertTrue((records.first?["startsAt"] as? String)?.hasPrefix("2030-06-10T00:00:00") == true)
    XCTAssertTrue((records.first?["endsAt"] as? String)?.hasPrefix("2030-06-11T00:00:00") == true)
    let query: [String: Any] = ["startMs": saved.startDate.timeIntervalSince1970 * 1000,
      "endMs": exclusive.timeIntervalSince1970 * 1000, "calendars": [target.calendarIdentifier]]
    let list = try XCTUnwrap(f.call("start", ["action": "calendar.list", "input": query]) as? Int)
    f.wait { f.host.presentedViewController?.isBeingPresented == false }
    let resultList = try f.finish(list, XCTUnwrap(f.host.presentedViewController as? KeeDeviceConfirm))
    let listed = try XCTUnwrap(resultList["events"] as? [[String: Any]])
    XCTAssertEqual(listed.count, 1)
    XCTAssertEqual(listed.first?["endMs"] as? Double, exclusive.timeIntervalSince1970 * 1000)
    for changed in [
      KeeCalendarPlan.EventValues(start: saved.startDate, end: exclusive, allDay: true, notes: "不同的备注", location: saved.location),
      .init(start: saved.startDate, end: exclusive, allDay: true, notes: saved.notes, location: "不同的地点"),
      .init(start: saved.startDate, end: saved.endDate.addingTimeInterval(86400), allDay: true, notes: saved.notes, location: saved.location)
    ] {
      XCTAssertThrowsError(try plan.verify(saved, destination: target, title: saved.title, expected: changed)) { error in
        guard case KeeDeviceData.Failure.refused("write_unverified") = error else { return XCTFail("\(error)") }
      }
    }
    for invalid: [String: Any] in [["startAt": "2030-06-10T00:00:01+14:00"],
      ["startMs": a.timeIntervalSince1970 * 1000 + 1], ["allDay": 1], ["endAt": "2030-06-11"]] {
      XCTAssertThrowsError(try KeeDeviceData("event.create", input.merging(invalid) { $1 }))
    }
  }

  func testAllDayAcrossDSTAndReadScopes() throws {
    let zone = try XCTUnwrap(TimeZone(identifier: "America/Los_Angeles"))
    func local(_ raw: String) throws -> Date {
      let instant = try XCTUnwrap(ISO8601DateFormatter().date(from: raw))
      return try KeeCalendarPlan.day(raw, instant: instant, timeZone: zone)
    }
    let spring = try local("2030-03-10T00:00:00Z")
    XCTAssertEqual(try local("2030-03-11T00:00:00Z").timeIntervalSince(spring), 23 * 3600)
    let fall = try local("2030-11-03T00:00:00Z")
    XCTAssertEqual(try local("2030-11-04T00:00:00Z").timeIntervalSince(fall), 25 * 3600)
    XCTAssertThrowsError(try KeeDeviceData("calendar.read", ["calendars": "invalid", "limit": 10, "startMs": 1000.0, "endMs": 2000.0]))
  }

  @MainActor func testEmptyCalendarReadScopesNeverPromptOrBroaden() throws {
    let f = try Fixture(needsCalendarAccess: false)
    defer { f.tearDown() }
    let original = EKEventStore.authorizationStatus(for: .event)
    let args: [String: Any] = ["calendars": [String](), "limit": 10, "startMs": 1000.0, "endMs": 2000.0]
    for (action, key) in [("calendar.read", "records"), ("calendar.list", "events")] {
      let id = try XCTUnwrap(f.call("start", ["action": action, "input": args]) as? Int)
      defer { _ = try? f.call("release", ["id": id]) }
      var result = [String: Any]()
      f.wait {
        result = (try? f.call("poll", ["id": id]) as? [String: Any]) ?? [:]
        return result["status"] as? String != "pending" || f.host.presentedViewController != nil
      }
      XCTAssertNil(f.host.presentedViewController)
      XCTAssertEqual(result["status"] as? String, "completed")
      XCTAssertEqual((result[key] as? [Any])?.count, 0)
      XCTAssertNil(result["cursor"])
      XCTAssertEqual(EKEventStore.authorizationStatus(for: .event), original)
    }
  }

  @MainActor func testAccessRefreshWaitsForThePresenterToReturn() throws {
    let f = try Fixture(needsCalendarAccess: false)
    defer { f.tearDown() }
    let transition = UIViewController()
    f.host.present(transition, animated: false)
    defer { transition.dismiss(animated: false) }
    let id = try XCTUnwrap(f.call("start", ["action": "access.read", "input": [String: Any]()]) as? Int)
    defer { _ = try? f.call("release", ["id": id]) }
    RunLoop.main.run(until: Date().addingTimeInterval(0.25))
    XCTAssertEqual((try f.call("poll", ["id": id]) as? [String: Any])?["status"] as? String, "pending")
    transition.dismiss(animated: false)
    var result = [String: Any]()
    f.wait {
      result = (try? f.call("poll", ["id": id]) as? [String: Any]) ?? [:]
      return result["status"] as? String != "pending"
    }
    XCTAssertEqual(result["status"] as? String, "completed")
    XCTAssertNotNil((result["data"] as? [String: Any])?["access"])
  }

  @MainActor func testOwnerAuthenticationWaitsOnlyForOriginalForegroundWindow() throws {
    let f = try Fixture(needsCalendarAccess: false)
    defer { f.tearDown() }
    let origin = try XCTUnwrap(KeeDeviceFacilities.AuthenticationWindow(f.host))
    let deadline = ProcessInfo.processInfo.systemUptime + 20
    var checks = 0
    func check(_ state: UIApplication.State, current: Bool = true, matches: Bool = true) -> KeeDeviceFacilities.AuthenticationWindow.State {
      origin.state(state, deadline: deadline, current: current) {
        checks += 1
        return matches
      }
    }
    XCTAssertEqual(check(.inactive), .waiting)
    XCTAssertEqual(check(.active, current: false), .unavailable)
    XCTAssertEqual(check(.background), .unavailable)
    XCTAssertEqual(origin.state(.active, deadline: 0, current: true) { true }, .unavailable)
    XCTAssertEqual(checks, 0)
    XCTAssertEqual(check(.active, matches: false), .targetChanged)
    XCTAssertEqual(check(.active), .ready)
    XCTAssertEqual(checks, 2)
    let overlay = UIViewController()
    f.host.present(overlay, animated: false)
    f.wait { f.host.presentedViewController === overlay && !overlay.isBeingPresented }
    XCTAssertEqual(check(.active), .unavailable)
    overlay.dismiss(animated: false)
    f.wait { f.host.presentedViewController == nil }
    XCTAssertEqual(check(.active), .ready)
    let scene = try XCTUnwrap(f.window.windowScene)
    NotificationCenter.default.post(name: UIScene.didEnterBackgroundNotification, object: scene)
    XCTAssertEqual(check(.active), .unavailable)
    XCTAssertEqual(checks, 3)
  }

  @MainActor func testCancelledSaveAndUncertainRelease() throws {
    let f = try Fixture()
    defer { f.tearDown() }
    let target = try f.create(.event, "已取消")
    let (id, dialog) = try f.present("event.create", f.event)
    try f.choose(target, dialog)
    XCTAssertEqual(try f.finish(id, dialog, cancel: true)["status"] as? String, "cancelled")
    let data = try KeeDeviceData("event.create", f.event)
    let plan = try XCTUnwrap(data.calendarPlan)
    plan.load()
    plan.choose(try XCTUnwrap(plan.choices.first { $0.id == target.calendarIdentifier }))
    XCTAssertThrowsError(try data.createEvent { false })
    let range = f.events.predicateForEvents(withStart: f.start, end: f.start.addingTimeInterval(3600), calendars: [target])
    XCTAssertTrue(f.events.events(matching: range).isEmpty)
  }

  func testWriteReleaseKeepsUncertainCommitsDistinctFromCancellation() {
    for action in ["event.create", "event.update", "event.delete", "photo.save",
      "reminder.create", "reminder.location", "reminder.complete", "notification.schedule",
      "contact.create", "contact.update", "contact.delete", "home.set"] {
      func release(_ status: String, saving: Bool = true, code: String? = nil) -> String? {
        var result = ["status": status]
        result["code"] = code
        return KeeDeviceFacilities.writeRelease(action, result, saving: saving)
      }
      XCTAssertEqual(release("pending", saving: false), "cancelled", action)
      XCTAssertEqual(release("pending"), "write_unverified", action)
      XCTAssertEqual(release("completed"), "completed", action)
      XCTAssertEqual(release("failed", code: "write_unverified"), "write_unverified", action)
      XCTAssertEqual(release("failed", code: "permission_denied"), "failed", action)
    }
    XCTAssertNil(KeeDeviceFacilities.writeRelease("calendar.read", ["status": "pending"], saving: false))
  }

  @MainActor func testReleasedEventChangesCannotCommit() throws {
    let f = try Fixture()
    defer { f.tearDown() }
    let event = EKEvent(eventStore: f.events)
    event.calendar = try f.create(.event, "提交前取消")
    event.title = "原定日程"
    event.startDate = f.start
    event.endDate = f.start.addingTimeInterval(3600)
    try f.events.save(event, span: .thisEvent, commit: true)
    let ref = KeeDeviceData.eventRef(event)
    for action in ["event.update", "event.delete"] {
      var input = ["ref": ref]
      if action == "event.update" { input["title"] = "释放后不得保存" }
      let data = try KeeDeviceData(action, input)
      var prepared = false
      data.prepare { error in
        XCTAssertNil(error)
        prepared = true
      }
      f.wait { prepared }
      XCTAssertTrue(data.available)
      var attempts = 0
      XCTAssertThrowsError(try data.perform { attempts += 1; return false })
      XCTAssertEqual(attempts, 1, action)
      XCTAssertEqual(KeeDeviceData.event(ref)?.item.title, "原定日程", action)
    }
  }

  @MainActor func testReleasedReminderChangesCannotCommit() throws {
    let f = try Fixture()
    defer { f.tearDown() }
    let list = try f.create(.reminder, "提交前取消")
    let item = EKReminder(eventStore: f.events)
    item.calendar = list
    item.title = "仍待完成"
    try f.events.save(item, commit: true)
    let complete = try KeeDeviceSystem("reminder.complete", ["ref": item.calendarItemIdentifier as String])
    _ = complete.review
    let create = try KeeDeviceSystem("reminder.create", ["title": "未提交的提醒"])
    let location = try KeeDeviceSystem("reminder.location", ["title": "未提交的位置提醒",
      "place": "收件处", "proximity": "enter", "latitude": 31.23, "longitude": 121.47])
    for operation in [create, location, complete] {
      if let plan = operation.calendarPlan {
        plan.load()
        plan.choose(try XCTUnwrap(plan.choices.first { $0.id == list.calendarIdentifier }))
      }
      var attempts = 0
      XCTAssertThrowsError(try operation.perform { attempts += 1; return false })
      XCTAssertEqual(attempts, 1, operation.action)
    }
    var saved: [EKReminder]?
    f.events.fetchReminders(matching: f.events.predicateForReminders(in: [list])) { records in
      DispatchQueue.main.async { saved = records ?? [] }
    }
    f.wait { saved != nil }
    XCTAssertEqual(saved?.map { $0.title ?? "" }, ["仍待完成"])
    XCTAssertEqual(saved?.first?.isCompleted, false)
  }

  @MainActor func testReleasedNotificationCannotBeScheduled() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["SIMULATOR_DEVICE_NAME"]?.hasPrefix("KeeCo-Native-") == true)
    let f = try Fixture(needsCalendarAccess: false)
    defer { f.tearDown() }
    let center = UNUserNotificationCenter.current()
    var granted: Bool?
    center.requestAuthorization(options: [.provisional]) { allowed, _ in DispatchQueue.main.async { granted = allowed } }
    f.wait { granted != nil }
    XCTAssertEqual(granted, true)
    let title = UUID().uuidString
    let operation = try KeeDeviceSystem("notification.schedule",
      ["atMs": Date().addingTimeInterval(3600).timeIntervalSince1970 * 1000, "title": title], accountScope: title)
    var attempts = 0
    XCTAssertThrowsError(try operation.perform { attempts += 1; return false })
    XCTAssertEqual(attempts, 1)
    var scheduled: [String]?
    center.getPendingNotificationRequests { records in
      let ids = records.filter { $0.content.title == title }.map(\.identifier)
      DispatchQueue.main.async { scheduled = ids }
    }
    f.wait { scheduled != nil }
    if let scheduled, !scheduled.isEmpty { center.removePendingNotificationRequests(withIdentifiers: scheduled) }
    XCTAssertEqual(scheduled, [])
  }

  @MainActor func testMessageAvailabilityAndHandoffSemantics() throws {
    let f = try Fixture(needsCalendarAccess: false)
    defer { f.tearDown() }
    let described = try XCTUnwrap(try f.call("describe", [:]) as? [String: Any])
    let actions = try XCTUnwrap(described["actions"] as? [String])
    let available = MFMessageComposeViewController.canSendText()
    XCTAssertEqual(actions.contains("sms.compose"), available)
    XCTAssertFalse(actions.contains("sms.read"))
    let capability = XCTAttachment(string: "canSendText=\(available)\nsms.compose=\(actions.contains("sms.compose"))")
    capability.name = "MessageCapability"
    capability.lifetime = .keepAlways
    add(capability)
    let handed = KeeDeviceFacilities.messageOutcome(.sent)
    XCTAssertEqual(handed.status, "opened")
    XCTAssertNil(handed.code)
    XCTAssertEqual(KeeDeviceFacilities.messageOutcome(.cancelled).status, "cancelled")
    XCTAssertEqual(KeeDeviceFacilities.messageOutcome(.failed).code, "sms_failed")
    if available { return }
    let input: [String: Any] = ["recipients": ["+12025550142"], "body": "模拟草稿"]
    let id = try XCTUnwrap(try f.call("start", ["action": "sms.compose", "input": input]) as? Int)
    var result = [String: Any]()
    f.wait {
      result = (try? f.call("poll", ["id": id]) as? [String: Any]) ?? [:]
      return result["status"] as? String == "failed"
    }
    XCTAssertEqual(result["code"] as? String, "sms_unavailable")
    let refusal = XCTAttachment(string: "status=\(result["status"] as? String ?? "-")\ncode=\(result["code"] as? String ?? "-")")
    refusal.name = "MessageUnavailable"
    refusal.lifetime = .keepAlways
    add(refusal)
    XCTAssertNil(f.host.presentedViewController)
  }

  @MainActor func testCalendarEditorCancellationLeavesOriginalDraftUnsaved() throws {
    let f = try Fixture()
    defer { f.tearDown() }
    var input = f.event
    input.removeValue(forKey: "chooseOnDevice")
    input["title"] = "未保存的会议"
    let id = try XCTUnwrap(f.call("start", ["action": "calendar.create", "input": input]) as? Int)
    f.wait { f.host.presentedViewController?.isBeingPresented == false }
    let editor = try XCTUnwrap(f.host.presentedViewController as? EKEventEditViewController)
    XCTAssertEqual(editor.event?.title, "未保存的会议")
    XCTAssertEqual(editor.event?.location, "三楼会议室")
    XCTAssertEqual(editor.event?.notes, "核对交付时间")
    XCTAssertEqual(editor.event?.startDate, f.start)
    XCTAssertEqual(editor.event?.endDate, f.start.addingTimeInterval(3600))
    f.bridge.eventEditViewController(editor, didCompleteWith: .canceled)
    f.bridge.eventEditViewController(editor, didCompleteWith: .saved)
    XCTAssertEqual((try f.call("poll", ["id": id]) as? [String: String])?["status"], "cancelled")
    XCTAssertEqual(try f.call("release", ["id": id]) as? String, "cancelled")
    f.wait { f.host.presentedViewController == nil }
    let range = f.events.predicateForEvents(withStart: f.start, end: f.start.addingTimeInterval(3600), calendars: nil)
    XCTAssertFalse(f.events.events(matching: range).contains { $0.title == "未保存的会议" })
  }

  @MainActor func testDailyReminderInSelectedList() throws {
    let f = try Fixture()
    defer { f.tearDown() }
    let target = try f.create(.reminder, "生活")
    let (id, dialog) = try f.present("reminder.create",
      ["title": "给绿植浇水", "dueMs": f.start.timeIntervalSince1970 * 1000, "chooseOnDevice": true])
    try f.choose(target, dialog)
    dialog.repeatEvery(.daily)
    XCTAssertTrue(dialog.message.contains("每天，共 7 次"))
    capture(f.window, "DailyReminder")
    let result = try f.finish(id, dialog)
    XCTAssertEqual(result["status"] as? String, "completed", "\(result)")
    let ref = try XCTUnwrap(result["ref"] as? String)
    let saved = try XCTUnwrap(f.events.calendarItem(withIdentifier: ref) as? EKReminder)
    XCTAssertEqual(saved.calendar.calendarIdentifier, target.calendarIdentifier)
    XCTAssertEqual(saved.dueDateComponents?.hour, 10)
    XCTAssertTrue(saved.hasAlarms)
    XCTAssertEqual(saved.recurrenceRules?.first?.frequency, .daily)
    XCTAssertEqual(saved.recurrenceRules?.first?.recurrenceEnd?.occurrenceCount, 7)
    let completed = try KeeDeviceSystem("reminder.complete", ["ref": ref])
    let obsolete = try KeeDeviceSystem("reminder.complete", ["ref": ref])
    _ = obsolete.review
    XCTAssertEqual(completed.review.action, "完成本次")
    _ = try completed.perform()
    XCTAssertThrowsError(try obsolete.perform())
    XCTAssertThrowsError(try completed.perform())
    let predicate = f.events.predicateForIncompleteReminders(withDueDateStarting: nil, ending: nil, calendars: [target])
    var pending: [EKReminder]?
    f.events.fetchReminders(matching: predicate) { records in DispatchQueue.main.async { pending = records ?? [] } }
    f.wait { pending != nil }
    XCTAssertEqual(pending?.count, 1)
    XCTAssertEqual(pending?.first?.dueDateComponents?.day, 11)
    XCTAssertEqual(pending?.first?.dueDateComponents?.hour, 10)
  }

  @MainActor func testSameNameAndChangedTargetNeverFallsBackToDefault() throws {
    let f = try Fixture()
    defer { f.tearDown() }
    let first = try f.create(.event, "同名")
    let second = try f.create(.event, "同名")
    let (id, dialog) = try f.present("event.create", f.event)
    try f.choose(first, dialog)
    let before = dialog.message
    try f.choose(second, dialog)
    XCTAssertNotEqual(before, dialog.message)
    second.title = "日历已改名"
    try f.events.saveCalendar(second, commit: true)
    let result = try f.finish(id, dialog)
    XCTAssertEqual(result["code"] as? String, "target_changed")
    let range = f.events.predicateForEvents(withStart: f.start.addingTimeInterval(-10),
      end: f.start.addingTimeInterval(3600), calendars: nil)
    XCTAssertFalse(f.events.events(matching: range).contains { $0.title == "项目周会" })
  }

  @MainActor func testCalendarWallTimeAcrossSpringForward() throws {
    let f = try Fixture()
    defer { f.tearDown() }
    let target = try f.create(.event, "本地时间")
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "America/Los_Angeles"))
    let start = try XCTUnwrap(calendar.date(from: DateComponents(year: 2030, month: 3, day: 7, hour: 9)))
    let item = EKEvent(eventStore: f.events)
    item.calendar = target
    item.title = "晨会"
    item.startDate = start
    item.endDate = start.addingTimeInterval(1800)
    item.timeZone = calendar.timeZone
    let plan = try KeeCalendarPlan(.event, timed: true, input: [:])
    plan.load()
    plan.repeatEvery(.daily)
    plan.apply(to: item)
    try f.events.save(item, span: .futureEvents)
    try plan.verify(item, destination: target, title: item.title)
    XCTAssertThrowsError(try plan.verify(item, destination: target, title: "未经确认"))
    let range = f.events.predicateForEvents(withStart: start.addingTimeInterval(-10), end: start.addingTimeInterval(9 * 86400), calendars: [target])
    let dates = f.events.events(matching: range).map { $0.startDate! }.sorted()
    XCTAssertEqual(dates.map { calendar.component(.hour, from: $0) }, Array(repeating: 9, count: 7))
    XCTAssertTrue(zip(dates.dropFirst(), dates).contains { $0.timeIntervalSince($1) == 23 * 3600 })
  }

  @MainActor func testLocationAndUndatedRemindersCannotRepeat() throws {
    let f = try Fixture()
    defer { f.tearDown() }
    let target = try f.create(.reminder, "出行")
    for (action, input) in [("reminder.location", ["title": "取快递", "place": "收件处", "proximity": "enter",
      "latitude": 31.23, "longitude": 121.47, "chooseOnDevice": true] as [String: Any]),
      ("reminder.create", ["title": "整理行李", "chooseOnDevice": true])] {
      let (id, dialog) = try f.present(action, input)
      try f.choose(target, dialog)
      XCTAssertEqual(dialog.plan?.allowsRepeat, false)
      dialog.repeatEvery(.weekly)
      XCTAssertEqual(dialog.plan?.frequency, .once)
      XCTAssertFalse(dialog.message.contains("重复"))
      let result = try f.finish(id, dialog, cancel: true)
      XCTAssertEqual(result["status"] as? String, "cancelled")
    }
  }

  func testTrustedApprovalAndChoiceAreExclusive() throws {
    for action in ["event.create", "reminder.create", "reminder.location"] {
      XCTAssertTrue(KeeDeviceFacilities.hasApproval(for: action, payload: [:], envelope: ["approved": true]))
      XCTAssertFalse(KeeDeviceFacilities.hasApproval(for: action, payload: ["chooseOnDevice": true], envelope: ["approved": true]))
    }
    for malformed in [1, false, "true"] as [Any] {
      XCTAssertThrowsError(try KeeCalendarPlan(.event, timed: true, input: ["chooseOnDevice": malformed]))
    }
    let explicit = try KeeCalendarPlan(.event, timed: true, input: ["chooseOnDevice": true])
    XCTAssertFalse(explicit.canSubmit)
    XCTAssertThrowsError(try explicit.resolve())
  }

  @MainActor func testReviewContrastAndLargerText() throws {
    guard #available(iOS 17, *) else { throw XCTSkip("Requires trait overrides") }
    func luminance(_ color: UIColor, _ traits: UITraitCollection) -> Double {
      let value = color.resolvedColor(with: traits)
      var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
      XCTAssertTrue(value.getRed(&r, green: &g, blue: &b, alpha: &a))
      XCTAssertEqual(a, 1)
      func linear(_ value: CGFloat) -> Double {
        value <= 0.04045 ? Double(value / 12.92) : pow(Double((value + 0.055) / 1.055), 2.4)
      }
      return linear(r) * 0.2126 + linear(g) * 0.7152 + linear(b) * 0.0722
    }
    for style: UIUserInterfaceStyle in [.light, .dark] {
      let traits = UITraitCollection(userInterfaceStyle: style)
      let label = luminance(KeeDeviceConfirm.secondaryText, traits)
      for background in [UIColor.systemBackground, .secondarySystemBackground] {
        let surface = luminance(background, traits)
        XCTAssertGreaterThanOrEqual((max(surface, label) + 0.05) / (min(surface, label) + 0.05), 4.5)
      }
    }
    let f = try Fixture()
    defer { f.tearDown() }
    let target = try f.create(.event, "工作")
    let (id, dialog) = try f.present("event.create", f.event)
    dialog.overrideUserInterfaceStyle = .dark
    dialog.traitOverrides.preferredContentSizeCategory = .accessibilityExtraLarge
    try f.choose(target, dialog)
    dialog.repeatEvery(.weekly)
    f.wait { (dialog.destination.superview as? UIStackView)?.axis == .vertical }
    f.wait {
      let layer = dialog.accept.layer.sublayers?.first { $0 is CAGradientLayer }
      return dialog.view.bounds.height > f.window.bounds.height * 0.75 &&
        layer?.frame.width == dialog.accept.bounds.width && dialog.transitionCoordinator == nil
    }
    let scroll = try XCTUnwrap(dialog.view.subviews.compactMap { $0 as? UIStackView }.first?.arrangedSubviews.first as? UIScrollView)
    XCTAssertGreaterThan(scroll.contentSize.height, scroll.bounds.height)
    scroll.setContentOffset(.init(x: 0, y: scroll.contentSize.height - scroll.bounds.height), animated: false)
    capture(f.window, "DarkLargeText")
    XCTAssertEqual(try f.finish(id, dialog, cancel: true)["status"] as? String, "cancelled")
  }
}
#endif
