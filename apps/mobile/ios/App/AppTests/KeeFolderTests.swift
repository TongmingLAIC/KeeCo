import UIKit
import XCTest
@testable import App

final class KeeFolderDescriptorTests: XCTestCase {
  func testDirectTextReplacementRequiresTheSelectedParentAndUnchangedOriginal() throws {
    let files = FileManager.default
    let root = files.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let parent = root.appendingPathComponent("Reports")
    try files.createDirectory(at: parent, withIntermediateDirectories: true)
    defer { try? files.removeItem(at: root) }
    let target = parent.appendingPathComponent("note.txt")
    let original = Data("first".utf8), changed = Data("下一版".utf8)
    try original.write(to: target)
    let folders = KeeDeviceFolders(owner: try XCTUnwrap(KeeDeviceSchedule.scope(UUID().uuidString)), until: .max)
    let ref = try XCTUnwrap(try folders.grant(root)["ref"] as? String)
    defer { try? folders.revoke(ref) }
    func request(_ file: [String: String]) throws -> KeeDeviceLibrary {
      try KeeDeviceLibrary("folder.fetch", ["ref": ref, "path": "Reports/note.txt", "file": file], folders: folders)
    }
    func read(_ expected: Data) throws -> String {
      let read = try request(["mode": "read"])
      XCTAssertFalse(read.confirms)
      XCTAssertEqual(try read.file(65536).0, expected)
      XCTAssertTrue(read.writable)
      return try XCTUnwrap(read.fileDigest)
    }
    func replace(_ digest: String) throws -> KeeDeviceLibrary {
      try request(["mode": "replace", "expectedDigest": digest, "data": changed.base64EncodedString()])
    }
    let first = try read(original)
    XCTAssertTrue(try replace(first).confirms)
    XCTAssertThrowsError(try replace(first).replace(in: root) { try $0() })
    try original.write(to: target, options: .atomic)
    XCTAssertThrowsError(try replace(first).replace(in: parent) { try $0() })
    let current = try read(original)
    let saved = try replace(current).replace(in: parent) { try $0() }
    XCTAssertEqual(try read(changed), saved)
    XCTAssertThrowsError(try replace(current).replace(in: parent) { try $0() })
    XCTAssertThrowsError(try replace(saved).replace(in: parent) { change in
      try folders.revoke(ref)
      try change()
    })
    XCTAssertEqual(try files.contentsOfDirectory(atPath: parent.path), ["note.txt"])
    XCTAssertEqual(try Data(contentsOf: target), changed)
  }

  func testRootAliasAllowsListingAndReadingButChildLinksStayBlocked() throws {
    let files = FileManager.default
    let fixture = files.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let physical = fixture.appendingPathComponent("Physical")
    let alias = fixture.appendingPathComponent("Alias")
    let root = physical.appendingPathComponent("Input")
    let nested = root.appendingPathComponent("Reports")
    try files.createDirectory(at: nested, withIntermediateDirectories: true)
    defer { try? files.removeItem(at: fixture) }
    try files.createSymbolicLink(at: alias, withDestinationURL: physical)
    let grant = alias.appendingPathComponent("Input")
    // Exercise the same ancestor-link failure as /var on a device without hardcoding a container path.
    let raw = Darwin.open(grant.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY)
    if raw >= 0 { Darwin.close(raw); XCTFail("The fixture must cross a symlink") }
    else { XCTAssertEqual(errno, ELOOP) }
    let name = "Report-" + UUID().uuidString + ".txt"
    let file = nested.appendingPathComponent(name)
    let bytes = Data("test".utf8)
    try bytes.write(to: file)
    try files.createSymbolicLink(at: root.appendingPathComponent("LinkedFile"), withDestinationURL: file)
    try files.createSymbolicLink(at: root.appendingPathComponent("LinkedFolder"), withDestinationURL: nested)
    let folders = KeeDeviceFolders(owner: try XCTUnwrap(KeeDeviceSchedule.scope(UUID().uuidString)), until: .max)
    let ref = try XCTUnwrap(try folders.grant(grant)["ref"] as? String)
    defer { try? folders.revoke(ref) }
    func list(_ path: String? = nil) throws -> [String] {
      var input: [String: Any] = ["ref": ref, "limit": 10]
      input["path"] = path
      let result = try KeeDeviceLibrary("folder.list", input, folders: folders).perform()
      return try XCTUnwrap(result["records"] as? [[String: Any]]).compactMap { $0["name"] as? String }
    }
    func fetch(_ path: String) throws -> Data {
      try KeeDeviceLibrary("folder.fetch", ["ref": ref, "path": path], folders: folders).file(100).0
    }
    XCTAssertEqual(try list(), ["Reports"])
    XCTAssertEqual(try list("Reports"), [name])
    XCTAssertEqual(try fetch("Reports/" + name), bytes)
    XCTAssertThrowsError(try list("LinkedFolder"))
    XCTAssertThrowsError(try fetch("LinkedFile"))
    XCTAssertThrowsError(try fetch("LinkedFolder/" + name))
    XCTAssertThrowsError(try fetch("Reports/../Reports/" + name))
    try folders.revoke(ref)
    XCTAssertThrowsError(try list())
    XCTAssertThrowsError(try fetch("Reports/" + name))
    XCTAssertEqual(try Data(contentsOf: file), bytes)
  }

  func testReplacementDuringCoordinatedReadDiscardsResult() throws {
    let files = FileManager.default
    let root = files.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try files.createDirectory(at: root, withIntermediateDirectories: false)
    defer { try? files.removeItem(at: root) }
    let file = root.appendingPathComponent("file.txt")
    try Data("original".utf8).write(to: file)
    let folders = KeeDeviceFolders(owner: try XCTUnwrap(KeeDeviceSchedule.scope(UUID().uuidString)), until: .max)
    let ref = try XCTUnwrap(try folders.grant(root)["ref"] as? String)
    defer { try? folders.revoke(ref) }
    var replaced = false
    XCTAssertThrowsError(try folders.open(ref, "file.txt") { fd, _ in
      try Data("new".utf8).write(to: file, options: .atomic)
      replaced = true
      return try FileHandle(fileDescriptor: fd, closeOnDealloc: false).readToEnd()
    })
    XCTAssertTrue(replaced)
  }
}

#if targetEnvironment(simulator)
final class KeeFolderTests: XCTestCase {
  @MainActor private final class Harness {
    let bridge = KeeDeviceFacilities()
    let first = UUID().uuidString, second = UUID().uuidString
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let host: UIViewController
    let sample = Data(repeating: 29, count: 65537)
    var folder: URL { root.appendingPathComponent("Input") }
    var file: URL { folder.appendingPathComponent("hello.bin") }
    init() throws {
      let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
      host = try XCTUnwrap(scene.windows.first { $0.isKeyWindow }?.rootViewController)
      try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
      try sample.write(to: file)
    }
    func close() {
      _ = bridge.call("close", "{}")
      for owner in [first, second] {
        guard let scope = KeeDeviceSchedule.scope(owner) else { continue }
        let folders = KeeDeviceFolders(owner: scope, until: .max)
        for record in folders.list() {
          if let ref = record["ref"] as? String { try? folders.revoke(ref) }
        }
      }
      try? FileManager.default.removeItem(at: root)
    }
    func call(_ op: String, _ args: [String: Any] = [:]) throws -> Any? {
      let raw = String(decoding: try JSONSerialization.data(withJSONObject: args), as: UTF8.self)
      let object = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(bridge.call(op, raw).utf8)) as? [String: Any])
      return object["value"]
    }
    func bind(_ owner: String, duration: Int64 = 90_000) throws {
      let expiry = Int64(Date().timeIntervalSince1970 * 1000) + duration
      XCTAssertNotNil(try call("folders.session", ["accountScope": owner, "expiresAt": expiry]))
    }
    func start(_ action: String, _ args: [String: Any] = [:], as owner: String? = nil) throws -> Int {
      try XCTUnwrap(call("start", ["action": action, "accountScope": owner ?? first, "approved": true, "input": args]) as? Int)
    }
    func wait(_ ready: () -> Bool) {
      let limit = Date().addingTimeInterval(8)
      while !ready() && Date() < limit { RunLoop.main.run(until: Date().addingTimeInterval(0.03)) }
      XCTAssertTrue(ready())
    }
    func presented<T: UIViewController>(_ type: T.Type) throws -> T {
      wait { self.host.presentedViewController?.isBeingPresented == false }
      return try XCTUnwrap(host.presentedViewController as? T)
    }
    func poll(_ id: Int, release: Bool = true) throws -> [String: Any] {
      defer { if release { _ = try? call("release", ["id": id]) } }
      var result = [String: Any]()
      wait {
        result = (try? self.call("poll", ["id": id]) as? [String: Any]) ?? [:]
        return result["status"] as? String != "pending"
      }
      return result
    }
    func grant(_ owner: String, _ target: URL? = nil) throws -> String {
      let id = try start("folder.grant", as: owner)
      let picker = try presented(UIDocumentPickerViewController.self)
      bridge.documentPicker(picker, didPickDocumentsAt: [target ?? folder])
      bridge.documentPicker(picker, didPickDocumentsAt: [root])
      picker.dismiss(animated: false)
      wait { self.host.presentedViewController == nil }
      let data = try XCTUnwrap(poll(id)["data"] as? [String: Any])
      return try XCTUnwrap(data["ref"] as? String)
    }
    func refs(_ owner: String) throws -> [String] {
      let reply = try poll(start("folders.read", ["limit": 100], as: owner))
      return try XCTUnwrap(reply["records"] as? [[String: Any]]).compactMap { $0["ref"] as? String }
    }
    func fetch(_ ref: String) throws -> Int {
      let id = try start("folder.fetch", ["ref": ref, "path": file.lastPathComponent])
      let prompt = try presented(KeeDeviceConfirm.self)
      prompt.accept.sendActions(for: .touchUpInside)
      XCTAssertEqual(try poll(id, release: false)["status"] as? String, "completed")
      XCTAssertEqual(try call("read", ["id": id, "offset": 0]) as? String, sample.prefix(65536).base64EncodedString())
      return id
    }
  }

  @MainActor func testAccountOwnersLegacyAndRepeatedGrant() throws {
    let h = try Harness()
    defer { h.close() }
    let key = "keeco.device.folders", prefs = UserDefaults.standard, old = prefs.object(forKey: "keeco.device.folders")
    defer { prefs.set(old, forKey: key) }
    let ref = UUID().uuidString.lowercased()
    let legacy = [ref: ["name": "Legacy", "bookmark": try h.folder.bookmarkData(options: .minimalBookmark)]]
    prefs.set(legacy, forKey: key)
    XCTAssertEqual((try h.call("describe") as? [String: Any])?["foldersSession"] as? Bool, true)
    for action in KeeDeviceFolders.actions {
      XCTAssertNil(try h.call("start", ["action": action, "input": [:]]))
      XCTAssertNil(try h.call("start", ["action": action, "input": ["accountScope": h.first], "accountScope": h.second]))
      XCTAssertEqual(try h.poll(h.start(action))["code"] as? String, "folder_session_expired")
    }
    try h.bind(h.first)
    XCTAssertEqual(try h.refs(h.first), [])
    XCTAssertEqual(try h.poll(h.start("folder.revoke", ["ref": ref]))["code"] as? String, "folder_unavailable")
    let a = try h.grant(h.first)
    XCTAssertNotEqual(a, ref)
    XCTAssertEqual(try h.grant(h.first), a)
    XCTAssertEqual(try h.refs(h.first), [a])
    let sameName = h.root.appendingPathComponent("other/Input")
    try FileManager.default.createDirectory(at: sameName, withIntermediateDirectories: true)
    XCTAssertNotEqual(try h.grant(h.first, sameName), a)
    XCTAssertEqual(try h.refs(h.first).count, 2)
    try h.bind(h.second)
    XCTAssertTrue(try h.refs(h.second).isEmpty)
    XCTAssertEqual(try h.poll(h.start("folders.read", ["limit": 100]))["code"] as? String, "folder_session_expired")
    for action in ["folder.list", "folder.fetch", "folder.revoke"] {
      let id = try h.start(action, ["ref": a, "path": "hello.bin", "limit": 1], as: h.second)
      XCTAssertEqual(try h.poll(id)["code"] as? String, "folder_unavailable")
    }
    let b = try h.grant(h.second)
    XCTAssertNotEqual(a, b)
    XCTAssertEqual(try h.refs(h.second), [b])
    try h.bind(h.first)
    XCTAssertTrue(try h.refs(h.first).contains(a))
    XCTAssertEqual(try h.poll(h.start("folder.revoke", ["ref": a]))["status"] as? String, "completed")
    XCTAssertNotEqual(try h.grant(h.first), a)
    try h.bind(h.second)
    XCTAssertEqual(try h.refs(h.second), [b])
    XCTAssertTrue(NSDictionary(dictionary: legacy).isEqual(to: prefs.dictionary(forKey: key) ?? [:]))
    XCTAssertFalse(prefs.dictionaryRepresentation().keys.contains { $0.contains(h.first) || $0.contains(h.second) })
    XCTAssertEqual(try Data(contentsOf: h.file), h.sample)
  }

  @MainActor func testPickerAndApprovalCannotSurviveSwitchOrExpiry() throws {
    let h = try Harness()
    defer { h.close() }
    try h.bind(h.first)
    let first = try h.start("folder.grant")
    let picker = try h.presented(UIDocumentPickerViewController.self)
    try h.bind(h.second)
    try h.bind(h.first)
    h.bridge.documentPicker(picker, didPickDocumentsAt: [h.folder])
    h.wait { h.host.presentedViewController == nil }
    XCTAssertEqual(try h.poll(first)["code"] as? String, "folder_session_expired")
    XCTAssertTrue(try h.refs(h.first).isEmpty)
    let ref = try h.grant(h.first)
    let pending = try h.start("folder.fetch", ["ref": ref, "path": "hello.bin"])
    let prompt = try h.presented(KeeDeviceConfirm.self)
    try h.bind(h.first, duration: 100)
    h.wait { h.host.presentedViewController == nil }
    try h.bind(h.first)
    prompt.accept.sendActions(for: .touchUpInside)
    XCTAssertNil(try h.call("read", ["id": pending, "offset": 0]))
    XCTAssertEqual(try h.poll(pending)["code"] as? String, "folder_session_expired")
    XCTAssertEqual(try h.refs(h.first), [ref])
    XCTAssertNil(try h.call("folders.session", ["accountScope": h.first]))
    XCTAssertEqual(try h.poll(h.start("folder.revoke", ["ref": ref]))["code"] as? String, "folder_session_expired")
  }

  @MainActor func testFileBytesCannotBeReplayedAfterLogoutExpiryOrRevocation() throws {
    let h = try Harness()
    defer { h.close() }
    try h.bind(h.first)
    let ref = try h.grant(h.first)
    let login = try h.fetch(ref)
    try h.bind(h.first)
    XCTAssertEqual(try h.call("read", ["id": login, "offset": 65536]) as? String, h.sample.suffix(1).base64EncodedString())
    XCTAssertNotNil(try h.call("folders.session"))
    try h.bind(h.first)
    XCTAssertNil(try h.call("read", ["id": login, "offset": 0]))
    XCTAssertEqual(try h.poll(login)["code"] as? String, "folder_session_expired")
    let expires = try h.fetch(ref)
    try h.bind(h.first, duration: 100)
    h.wait { (try? h.call("read", ["id": expires, "offset": 0])) == nil }
    try h.bind(h.first)
    XCTAssertEqual(try h.poll(expires)["code"] as? String, "folder_session_expired")
    let current = try h.fetch(ref)
    let list = try h.start("folders.read", ["limit": 100])
    XCTAssertEqual(try h.poll(list, release: false)["status"] as? String, "completed")
    XCTAssertEqual(try h.poll(h.start("folder.revoke", ["ref": ref]))["status"] as? String, "completed")
    XCTAssertNil(try h.call("read", ["id": current, "offset": 65536]))
    XCTAssertEqual(try h.poll(current)["code"] as? String, "folder_unavailable")
    XCTAssertEqual(try h.poll(list)["code"] as? String, "folder_unavailable")
    XCTAssertNil(try h.call("poll", ["id": current]))
    XCTAssertEqual(try Data(contentsOf: h.file), h.sample)
  }
}
#endif
