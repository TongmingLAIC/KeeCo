import Foundation
import UIKit
import Photos
import PhotosUI
import MessageUI
import UniformTypeIdentifiers
import ImageIO
import ContactsUI
import EventKit
import EventKitUI

/// Only bound into JavaScriptCore. No paths or photo-library identifiers reach the renderer.
final class KeeDeviceFacilities: NSObject, PHPickerViewControllerDelegate, MFMessageComposeViewControllerDelegate, UIAdaptivePresentationControllerDelegate, CNContactPickerDelegate, EKEventEditViewDelegate, UIDocumentPickerDelegate {
  private final class Job {
    let action: String
    var input: [String: Any]
    var bytes = Data()
    var result: [String: Any] = ["status": "pending"]
    var alive = true
    var presented = false
    var approved = false
    var eventStore: EKEventStore?
    var data: KeeDeviceOperation?
    var exportDirectory: URL?
    weak var controller: UIViewController?
    init(_ action: String, _ input: [String: Any]) { self.action = action; self.input = input }
  }
  private let lock = NSRecursiveLock()
  private var jobs: [Int: Job] = [:]
  private var sequence = 0
  private var closed = false
  private var active: Job?
  private let limit = 16 * 1024 * 1024
  private static var actions: [String] {
    ["media.pick", "photo.save", "file.pick", "file.export", "file.share", "contact.pick", "calendar.create", "calendar.list", "sms.compose", "share.text", "clipboard.write", "phone.dial", "browser.open"]
      + KeeDeviceData.actions + KeeDeviceSystem.actions + KeeDeviceLibrary.actions + KeeDeviceHome.actions + ["share.receive"]
  }
  /// Writes whose whole effect the person already saw on KeeCo's approval card. Only the trusted
  /// realm can mark a job approved, and only for these; everything else always asks here.
  private static let approvable: Set<String> = ["reminder.create", "alarm.set", "alarm.cancel", "notification.schedule", "event.create", "contact.create", "timer.start", "settings.set"]
  private func locked<T>(_ body: () throws -> T) rethrows -> T { lock.lock(); defer { lock.unlock() }; return try body() }
  private enum Failure: Error { case invalid }
  private func require(_ value: Bool) throws { if !value { throw Failure.invalid } }
  func call(_ operation: String, _ raw: String) -> String {
    do {
      let value: Any = try locked {
        try require(raw.utf8.count <= (operation == "inspect-image" ? 6 * 1024 * 1024 : 100000))
        guard let data = raw.data(using: .utf8), let input = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw Failure.invalid }
        if operation == "inspect-image" {
          try require(!closed)
          guard let text = input["data"] as? String, let bytes = Data(base64Encoded: text), bytes.count <= 4 * 1024 * 1024,
            let source = CGImageSourceCreateWithData(bytes as CFData, nil),
            let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [String: Any],
            let width = properties[kCGImagePropertyPixelWidth as String] as? Int,
            let height = properties[kCGImagePropertyPixelHeight as String] as? Int else { throw Failure.invalid }
          try require(width > 0 && height > 0 && width <= 16384 && height <= 16384 && width * height <= 16_000_000)
          let type = CGImageSourceGetType(source) as String? ?? ""
          try require(type == "public.png" || type == "public.jpeg")
          guard let image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary) else { throw Failure.invalid }
          return ["format": type == "public.png" ? "png" : "jpeg", "width": image.width, "height": image.height]
        }
        if operation == "describe" {
          var described: [String: Any] = ["actions": KeeDeviceFacilities.actions]
          if KeeShareInbox.pending { described["shared"] = true }
          return described
        }
        if operation == "close" {
          closed = true
          for job in jobs.values { release(job) }
          jobs.removeAll(); return NSNull()
        }
        if operation == "start" {
          try require(!closed && jobs.count < 4)
          guard let action = input["action"] as? String, let payload = input["input"] as? [String: Any] else { throw Failure.invalid }
          try require(KeeDeviceFacilities.actions.contains(action))
          sequence += 1; let id = sequence; let job = Job(action, payload); jobs[id] = job
          job.approved = input["approved"] as? Bool == true && KeeDeviceFacilities.approvable.contains(action)
          DispatchQueue.main.asyncAfter(deadline: .now() + 300) { self.locked { if self.jobs[id] === job { self.jobs.removeValue(forKey: id); self.release(job) } } }
          if action != "photo.save" && action != "file.export" && action != "file.share" { DispatchQueue.main.async { self.present(job) } }
          return sequence
        }
        guard let id = input["id"] as? Int else { throw Failure.invalid }
        if operation == "release" { if let job = jobs.removeValue(forKey: id) { release(job) }; return NSNull() }
        guard let job = jobs[id], job.alive, !closed else { throw Failure.invalid }
        switch operation {
        case "poll": return job.result
        case "read":
          guard let offset = input["offset"] as? Int else { throw Failure.invalid }
          try require(["media.pick", "file.pick", "photo.fetch", "folder.fetch", "share.receive"].contains(job.action) && job.result["status"] as? String == "completed" && offset >= 0 && offset < job.bytes.count)
          return job.bytes.subdata(in: offset..<min(offset + 65536, job.bytes.count)).base64EncodedString()
        case "append":
          guard let offset = input["offset"] as? Int, let text = input["data"] as? String, let data = Data(base64Encoded: text) else { throw Failure.invalid }
          try require(["photo.save", "file.export", "file.share"].contains(job.action) && !job.presented && offset == job.bytes.count && data.count <= 65536 && offset + data.count <= limit)
          job.bytes.append(data); return NSNull()
        case "present":
          guard let type = input["mediaType"] as? String else { throw Failure.invalid }
          try require(["photo.save", "file.export", "file.share"].contains(job.action) && !job.presented && !job.bytes.isEmpty && type.count <= 128)
          try require(["file.export", "file.share"].contains(job.action) || ["image/png", "image/jpeg", "image/gif", "image/webp", "image/heic", "image/heif"].contains(type))
          job.input["mediaType"] = type; job.input["name"] = input["name"] as? String ?? "file"; job.presented = true
          DispatchQueue.main.async { self.present(job) }; return NSNull()
        default: throw Failure.invalid
        }
      }
      let data = try JSONSerialization.data(withJSONObject: ["value": value])
      return String(data: data, encoding: .utf8)!
    } catch { return "{\"error\":\"device_unavailable\"}" }
  }
  private func release(_ job: Job) {
    job.alive = false; job.bytes.removeAll()
    if let directory = job.exportDirectory { try? FileManager.default.removeItem(at: directory); job.exportDirectory = nil }
    DispatchQueue.main.async {
      job.controller?.dismiss(animated: true)
      if self.active === job { self.active = nil }
    }
  }
  private func finish(_ job: Job, _ status: String, _ code: String? = nil) {
    locked {
      guard job.alive else { return }
      job.result = ["status": status]
      if let code { job.result["code"] = code }
    }
    DispatchQueue.main.async { if self.active === job { self.active = nil } }
  }
  private func presenter() -> UIViewController? {
    guard UIApplication.shared.applicationState == .active else { return nil }
    let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first { $0.activationState == .foregroundActive }
    guard let root = scene?.windows.first(where: { $0.isKeyWindow })?.rootViewController,
      root.viewIfLoaded?.window != nil, root.presentedViewController == nil else { return nil }
    return root
  }
  private func show(_ controller: UIViewController, _ job: Job, _ host: UIViewController) {
    job.controller = controller
    if let popover = controller.popoverPresentationController {
      popover.sourceView = host.view; popover.sourceRect = CGRect(x: host.view.bounds.midX, y: host.view.bounds.midY, width: 1, height: 1)
      popover.permittedArrowDirections = []
    }
    host.present(controller, animated: true)
    // UIAlertController owns its presentation delegate; replacing it raises an exception.
    if !(controller is UIAlertController) { controller.presentationController?.delegate = self }
  }
  private func present(_ job: Job) {
    guard locked({ job.alive }) else { return }
    guard active == nil, let host = presenter() else { finish(job, "failed", "foreground_required"); return }
    active = job
    do {
      switch job.action {
      case "media.pick":
        var configuration = PHPickerConfiguration()
        configuration.selectionLimit = 1
        configuration.filter = .any(of: [.images, .videos])
        configuration.preferredAssetRepresentationMode = .current
        let picker = PHPickerViewController(configuration: configuration); picker.delegate = self
        show(picker, job, host)
      case "file.pick":
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.data, .content], asCopy: true)
        picker.allowsMultipleSelection = false; picker.delegate = self
        show(picker, job, host)
      case "file.export", "file.share":
        let name = String((job.input["name"] as? String ?? "file").prefix(180)).replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "\\", with: "_")
        try require(!name.isEmpty && name != "." && name != "..")
        let directory = try FileManager.default.url(for: .itemReplacementDirectory, in: .userDomainMask, appropriateFor: FileManager.default.temporaryDirectory, create: true)
        locked { job.exportDirectory = directory }
        let url = directory.appendingPathComponent(name)
        try locked { try job.bytes.write(to: url, options: [.atomic, .completeFileProtection]) }
        if job.action == "file.share" {
          let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
          sheet.completionWithItemsHandler = { _, completed, _, error in
            // Completion belongs to the activity, not proof of delivery to a recipient.
            self.finish(job, error != nil ? "failed" : completed ? "opened" : "cancelled", error != nil ? "share_failed" : nil)
          }
          show(sheet, job, host)
        } else {
          let picker = UIDocumentPickerViewController(forExporting: [url], asCopy: true); picker.delegate = self
          show(picker, job, host)
        }
      case "contact.pick":
        let picker = CNContactPickerViewController()
        picker.delegate = self; picker.displayedPropertyKeys = [CNContactPhoneNumbersKey]
        picker.predicateForEnablingContact = NSPredicate(format: "phoneNumbers.@count > 0")
        picker.predicateForSelectionOfContact = NSPredicate(value: false)
        picker.predicateForSelectionOfProperty = NSPredicate(format: "key == %@", CNContactPhoneNumbersKey)
        show(picker, job, host)
      case "calendar.create", "calendar.list":
        guard let startMs = job.input["startMs"] as? Double, let endMs = job.input["endMs"] as? Double else { throw Failure.invalid }
        try require(startMs >= 0 && endMs <= 4102444800000 && endMs > startMs && endMs - startMs <= 31 * 86400000)
        let start = Date(timeIntervalSince1970: startMs / 1000), end = Date(timeIntervalSince1970: endMs / 1000)
        let store = EKEventStore(); job.eventStore = store
        if job.action == "calendar.create" {
          guard let title = job.input["title"] as? String, !title.isEmpty, title.count <= 500 else { throw Failure.invalid }
          let presentEditor = {
            guard self.locked({ job.alive }), UIApplication.shared.applicationState == .active else { self.finish(job, "failed", "foreground_required"); return }
            let event = EKEvent(eventStore: store); event.title = title; event.startDate = start; event.endDate = end
            event.notes = job.input["notes"] as? String; event.location = job.input["location"] as? String
            let editor = EKEventEditViewController(); editor.eventStore = store; editor.event = event; editor.editViewDelegate = self
            self.show(editor, job, host)
          }
          if #available(iOS 17.0, *) { presentEditor() }
          else { store.requestAccess(to: .event) { allowed, _ in DispatchQueue.main.async { if allowed { presentEditor() } else { self.finish(job, "failed", "permission_denied") } } } }
        } else {
          let format = DateFormatter(); format.dateStyle = .medium; format.timeStyle = .short
          confirm(job, host, "查询手机日历", format.string(from: start) + " — " + format.string(from: end)) {
            let received: (Bool, Error?) -> Void = { allowed, _ in
              guard allowed else { self.finish(job, "failed", "permission_denied"); return }
              DispatchQueue.global(qos: .userInitiated).async {
                guard self.locked({ job.alive }) else { return }
                // The person's own choice of calendars. One that no longer exists narrows the read, never widens it.
                let chosen = (job.input["calendars"] as? [String]).map { $0.compactMap { store.calendar(withIdentifier: $0) } }
                let events = chosen?.isEmpty == true ? [] : store.events(matching: store.predicateForEvents(withStart: start, end: end, calendars: chosen)).sorted { $0.startDate < $1.startDate }
                let values: [[String: Any]] = events.prefix(100).map { event in
                  ["title": String((event.title ?? "").prefix(200)), "startMs": event.startDate.timeIntervalSince1970 * 1000, "endMs": event.endDate.timeIntervalSince1970 * 1000, "allDay": event.isAllDay, "location": String((event.location ?? "").prefix(200))]
                }
                self.completeData(job, ["status": "completed", "events": values, "truncated": events.count > 100])
              }
            }
            if #available(iOS 17.0, *) { store.requestFullAccessToEvents(completion: received) }
            else { store.requestAccess(to: .event, completion: received) }
          }
        }
      case "sms.compose":
        guard let recipients = job.input["recipients"] as? [String], let body = job.input["body"] as? String else { throw Failure.invalid }
        try require((1...10).contains(recipients.count) && recipients.allSatisfy(phone) && (1...8000).contains(body.count))
        guard MFMessageComposeViewController.canSendText() else { finish(job, "failed", "sms_unavailable"); return }
        let composer = MFMessageComposeViewController(); composer.recipients = recipients; composer.body = body; composer.messageComposeDelegate = self
        show(composer, job, host)
      case "share.text":
        let text = try text(job)
        let sheet = UIActivityViewController(activityItems: [text], applicationActivities: nil)
        sheet.completionWithItemsHandler = { _, completed, _, error in
          self.finish(job, error != nil ? "failed" : completed ? "completed" : "cancelled", error != nil ? "share_failed" : nil)
        }
        show(sheet, job, host)
      case "clipboard.write":
        let text = try text(job)
        confirm(job, host, "复制文本", text) { UIPasteboard.general.setItems([[UTType.utf8PlainText.identifier: text]], options: [.localOnly: true]); self.finish(job, "completed") }
      case "phone.dial":
        guard let number = job.input["number"] as? String, phone(number), let url = URL(string: "tel:" + number.filter { "+0123456789".contains($0) }) else { throw Failure.invalid }
        confirm(job, host, "打开拨号", number) { self.open(url, job) }
      case "browser.open":
        guard let text = job.input["url"] as? String, text.count <= 2048, let url = URL(string: text), url.scheme == "https", url.host != nil, url.user == nil, url.password == nil else { throw Failure.invalid }
        confirm(job, host, "打开网页", text) { self.open(url, job) }
      case "photo.save":
        confirm(job, host, "保存到相册", "将这张图片保存到手机相册。") {
          PHPhotoLibrary.requestAuthorization(for: .addOnly) { authorization in
            guard self.locked({ job.alive }) else { return }
            guard authorization == .authorized || authorization == .limited else { self.finish(job, "failed", "permission_denied"); return }
            let bytes = self.locked { job.bytes }
            guard let source = CGImageSourceCreateWithData(bytes as CFData, nil), CGImageSourceGetCount(source) > 0 else { self.finish(job, "failed", "invalid_image"); return }
            PHPhotoLibrary.shared().performChanges({
              guard self.locked({ job.alive }) else { return }
              let request = PHAssetCreationRequest.forAsset()
              request.addResource(with: .photo, data: bytes, options: nil)
            }) { success, _ in self.finish(job, success ? "completed" : "failed", success ? nil : "photo_save_failed") }
          }
        }
      case "share.receive":
        DispatchQueue.global(qos: .userInitiated).async {
          switch KeeShareInbox.take() {
          case .text(let text): self.completeData(job, ["status": "completed", "data": ["text": KeeDeviceData.clip(text, 8000)]])
          case .file(let bytes, let mediaType, let name):
            self.locked { if job.alive { job.bytes = bytes } }
            let typed = mediaType.range(of: "^[A-Za-z0-9.+-]+/[A-Za-z0-9.+-]+$", options: .regularExpression) != nil
            self.completeData(job, ["status": "completed", "sizeBytes": bytes.count, "mediaType": typed ? mediaType : "application/octet-stream", "name": KeeDeviceData.clip(name.isEmpty ? "file" : name, 180)])
          case nil: self.finish(job, "failed", "share_unavailable")
          }
        }
      default:
        let action = job.action
        let photos = KeeDeviceData.actions.contains(action) ? try KeeDeviceData(action, job.input) : nil
        let library = KeeDeviceLibrary.actions.contains(action) ? try KeeDeviceLibrary(action, job.input) : nil
        let home = KeeDeviceHome.actions.contains(action) ? try KeeDeviceHome(action, job.input) : nil
        let data: KeeDeviceOperation = try photos ?? library ?? home ?? KeeDeviceSystem(action, job.input)
        job.data = data
        let read = {
          DispatchQueue.global(qos: .userInitiated).async {
            guard self.locked({ job.alive }) else { return }
            do {
              var result: [String: Any] = ["status": "completed"]
              if job.action == "photo.fetch" || job.action == "folder.fetch" {
                let file: (Data, String, String)
                if let library { file = try library.file(self.limit) }
                else if photos?.asset?.mediaType == .video, let photos { file = try photos.video(self.limit) }
                else {
                  guard let bytes = try photos?.photo() else { throw Failure.invalid }
                  file = (bytes, "image/jpeg", "photo.jpg")
                }
                try self.require(!file.0.isEmpty && file.0.count <= self.limit)
                self.locked { if job.alive { job.bytes = file.0 } }
                result["sizeBytes"] = file.0.count; result["mediaType"] = file.1; result["name"] = file.2
              } else { result.merge(try data.perform()) { $1 } }
              self.completeData(job, result)
            } catch KeeDeviceData.Failure.refused(let code) { self.finish(job, "failed", code) }
            catch { self.finish(job, "failed", "data_unavailable") }
          }
        }
        if action == "folder.grant" {
          let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder])
          picker.allowsMultipleSelection = false; picker.delegate = self
          show(picker, job, host)
          return
        }
        data.prepare { refusal in self.ask(job, data, refusal, read) }
      }
    } catch KeeDeviceData.Failure.refused(let code) { finish(job, "failed", code) }
    catch { finish(job, "failed", "invalid_request") }
  }
  /// The person's part of a data operation: the confirmation and, only from it, the system's own prompt.
  private func ask(_ job: Job, _ data: KeeDeviceOperation, _ refusal: String?, _ read: @escaping () -> Void) {
    guard locked({ job.alive }) else { return }
    if let refusal { finish(job, "failed", refusal); return }
    guard let host = presenter() else { finish(job, "failed", "foreground_required"); return }
    if job.action == "access.request", let library = data as? KeeDeviceLibrary {
      // Started by the person on the domain's page. The system prompt is their decision; nothing is read here.
      let state = library.state
      if state == "not-determined" || library.access == .undetermined { library.requestAccess { _ in read() } }
      else if state == "denied" || state == "limited", let url = URL(string: UIApplication.openSettingsURLString) { open(url, job) }
      else { read() }
      return
    }
    guard data.available else { finish(job, "failed", "data_unavailable"); return }
    if !data.confirms { read(); return }
    if data.access == .refused { refuse(job, host, data); return }
    // The system asks once. It is reached only from the person's confirmation of this operation.
    let authorize = { (then: @escaping () -> Void) in
      if data.access == .granted { then(); return }
      data.requestAccess { allowed in DispatchQueue.main.async { if allowed { then() } else { self.finish(job, "failed", "permission_denied") } } }
    }
    if job.approved { authorize(read) }
    else if job.action == "photo.fetch", data.access == .granted {
      guard let asset = (data as? KeeDeviceData)?.asset else { finish(job, "failed", "data_unavailable"); return }
      show(KeePhotoConfirm(asset) { accepted in
        guard accepted else { self.finish(job, "cancelled"); return }
        guard self.locked({ job.alive }), UIApplication.shared.applicationState == .active else { self.finish(job, "failed", "foreground_required"); return }
        read()
      }, job, host)
    } else if data.identifies, data.access != .granted {
      confirm(job, host, data.title, data.scope) {
        authorize {
          // The item can be named only now, so the person is asked again with it in front of them.
          guard data.available else { self.finish(job, "failed", "data_unavailable"); return }
          guard self.locked({ job.alive }), let host = self.presenter() else { self.finish(job, "failed", "foreground_required"); return }
          self.confirm(job, host, data.title, data.scope, read)
        }
      }
    } else { confirm(job, host, data.title, data.scope) { authorize(read) } }
  }
  private func completeData(_ job: Job, _ result: [String: Any]) {
    locked { if job.alive { job.result = result } }
    DispatchQueue.main.async { if self.active === job { self.active = nil } }
  }
  func contactPickerDidCancel(_ picker: CNContactPickerViewController) {
    if let job = active, job.controller === picker { finish(job, "cancelled") }
  }
  func contactPicker(_ picker: CNContactPickerViewController, didSelect property: CNContactProperty) {
    guard let job = active, job.controller === picker, let number = property.value as? CNPhoneNumber else { return }
    completeData(job, ["status": "completed", "contact": ["name": String((CNContactFormatter.string(from: property.contact, style: .fullName) ?? "").prefix(500)), "phoneNumber": String(number.stringValue.prefix(100))]])
  }
  func eventEditViewController(_ controller: EKEventEditViewController, didCompleteWith action: EKEventEditViewAction) {
    guard let job = active, job.controller === controller else { controller.dismiss(animated: true); return }
    controller.dismiss(animated: true)
    finish(job, action == .saved ? "completed" : "cancelled")
  }
  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    if let job = active, job.controller === controller { finish(job, "cancelled") }
  }
  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    guard let job = active, job.controller === controller, let url = urls.first else { return }
    if job.action == "file.export" { finish(job, "completed"); return }
    if job.action == "folder.grant" {
      do { completeData(job, ["status": "completed", "data": try KeeDeviceFolders.grant(url)]) } catch { finish(job, "failed", "folder_unavailable") }
      return
    }
    DispatchQueue.global(qos: .userInitiated).async {
      let access = url.startAccessingSecurityScopedResource()
      defer { if access { url.stopAccessingSecurityScopedResource() } }
      do {
        let values = try url.resourceValues(forKeys: [.fileSizeKey, .contentTypeKey, .isRegularFileKey])
        try self.require(values.isRegularFile == true && (values.fileSize ?? 0) > 0 && (values.fileSize ?? 0) <= self.limit)
        let handle = try FileHandle(forReadingFrom: url); defer { try? handle.close() }
        var bytes = Data()
        while let chunk = try handle.read(upToCount: 65536), !chunk.isEmpty {
          try self.require(self.locked { job.alive } && bytes.count + chunk.count <= self.limit); bytes.append(chunk)
        }
        try self.require(!bytes.isEmpty)
        self.locked { if job.alive { job.bytes = bytes } }
        self.completeData(job, ["status": "completed", "name": String(url.lastPathComponent.prefix(180)), "sizeBytes": bytes.count, "mediaType": values.contentType?.preferredMIMEType ?? "application/octet-stream"])
      } catch { self.finish(job, "failed", "file_unavailable_or_too_large") }
    }
  }
  private func phone(_ number: String) -> Bool { number.range(of: "^\\+?[0-9][0-9 ()-]{0,31}$", options: .regularExpression) != nil }
  private func text(_ job: Job) throws -> String {
    guard let text = job.input["text"] as? String, (1...8000).contains(text.count) else { throw Failure.invalid }; return text
  }
  private func open(_ url: URL, _ job: Job) {
    UIApplication.shared.open(url, options: [:]) { success in self.finish(job, success ? "opened" : "failed", success ? nil : "handler_unavailable") }
  }
  /// The system no longer asks once access was refused; only Settings can restore it.
  private func refuse(_ job: Job, _ host: UIViewController, _ data: KeeDeviceOperation) {
    let alert = UIAlertController(title: data.title, message: "系统设置里没有允许 KeeCo 使用\(data.subject)。", preferredStyle: .alert)
    alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in self.finish(job, "failed", "permission_denied") })
    alert.addAction(UIAlertAction(title: "去设置", style: .default) { _ in
      self.finish(job, "failed", "permission_denied")
      if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
    })
    show(alert, job, host)
  }
  private func confirm(_ job: Job, _ host: UIViewController, _ title: String, _ message: String, _ perform: @escaping () -> Void) {
    let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
    alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in self.finish(job, "cancelled") })
    alert.addAction(UIAlertAction(title: "继续", style: .default) { _ in
      guard self.locked({ job.alive }), UIApplication.shared.applicationState == .active else { self.finish(job, "failed", "foreground_required"); return }
      perform()
    })
    show(alert, job, host)
  }
  func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
    guard let job = active, job.controller === picker else { picker.dismiss(animated: true); return }
    picker.dismiss(animated: true)
    guard let result = results.first else { finish(job, "cancelled"); return }
    let provider = result.itemProvider
    guard let identifier = provider.registeredTypeIdentifiers.first(where: { UTType($0)?.conforms(to: .image) == true || UTType($0)?.conforms(to: .movie) == true }), let type = UTType(identifier) else { finish(job, "failed", "invalid_media"); return }
    provider.loadFileRepresentation(forTypeIdentifier: identifier) { url, error in
      do {
        guard let url, error == nil else { throw Failure.invalid }
        let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
        try self.require(size > 0 && size <= self.limit)
        let bytes = try Data(contentsOf: url, options: .mappedIfSafe)
        try self.require(bytes.count == size)
        self.locked {
          guard job.alive else { return }
          job.bytes = bytes
          job.result = ["status": "completed", "sizeBytes": bytes.count, "mediaType": type.preferredMIMEType ?? "application/octet-stream", "name": "media." + (type.preferredFilenameExtension ?? "bin")]
        }
        DispatchQueue.main.async { if self.active === job { self.active = nil } }
      } catch { self.finish(job, "failed", "media_unavailable_or_too_large") }
    }
  }
  func messageComposeViewController(_ controller: MFMessageComposeViewController, didFinishWith result: MessageComposeResult) {
    guard let job = active, job.controller === controller else { controller.dismiss(animated: true); return }
    controller.dismiss(animated: true)
    // .sent means handed to Messages, never delivery confirmation.
    finish(job, result == .cancelled ? "cancelled" : result == .failed ? "failed" : "opened", result == .failed ? "sms_failed" : nil)
  }
  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    if let job = active, job.controller === presentationController.presentedViewController { finish(job, "cancelled") }
  }
}
