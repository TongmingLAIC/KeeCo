import Foundation
import Security
import XCTest
@testable import App

final class KeePeerTlsTests: XCTestCase {
  func testChunkedResponseReportsItsDecodedBudget() throws {
    let transport = KeePeerTls()
    defer { transport.close() }
    let head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n"
    func parse(_ chunks: String) throws -> Data? {
      try transport.parse(Data((head + chunks).utf8), limit: 3, incoming: false)?.body
    }
    XCTAssertEqual(try parse("2\r\nab\r\n1\r\nc\r\n0\r\n\r\n"), Data("abc".utf8))
    XCTAssertNil(try parse("2\r\nab"))
    XCTAssertThrowsError(try parse("2\r\nab\r\n2\r\n")) {
      XCTAssertEqual(($0 as? KeePeerTls.Refusal)?.status, 413)
    }
    XCTAssertThrowsError(try parse("q\r\n")) {
      XCTAssertEqual(($0 as? KeePeerTls.Refusal)?.status, 502)
    }
  }

  func testDiscoveryPressurePreservesTransportAndScanCompletions() {
    var events = KeePeerEvents()
    XCTAssertTrue(events.appendTransport(["kind": "result", "id": 7]))
    for _ in 0..<128 { events.appendDiscovery(["kind": "discovery"]) }
    events.appendDiscovery(["kind": "discovery-end", "scanId": 3])
    XCTAssertTrue(events.appendTransport(["kind": "error", "id": 8]))
    let first = events.poll()
    XCTAssertEqual(first.prefix(2).compactMap { $0["id"] as? Int }, [7, 8])
    var all = first
    while true {
      let page = events.poll()
      if page.isEmpty { break }
      XCTAssertLessThanOrEqual(page.count, 16)
      all += page
    }
    XCTAssertEqual(all.count, 66)
    XCTAssertEqual(all.last?["scanId"] as? Int, 3)
  }

  private func call(_ peer: KeePeerTls, _ operation: String, _ input: [String: Any] = [:]) throws -> [String: Any] {
    let data = try JSONSerialization.data(withJSONObject: input)
    return try JSONSerialization.jsonObject(with: Data(peer.call(operation, String(data: data, encoding: .utf8)!).utf8)) as! [String: Any]
  }
  private func event(_ peer: KeePeerTls, kind: String, id: Int? = nil) async throws -> [String: Any] {
    for _ in 0..<220 {
      let events = try call(peer, "poll")["value"] as? [[String: Any]] ?? []
      if let found = events.first(where: { ($0["kind"] as? String) == kind && (id == nil || ($0["id"] as? Int) == id) }) { return found }
      if let failure = events.first(where: { ($0["kind"] as? String) == "error" }) { throw KeePeerTls.Refusal(code: failure["code"] as? String ?? "test_failure") }
      try await Task.sleep(nanoseconds: 50_000_000)
    }
    throw KeePeerTls.Refusal(code: "test_timeout")
  }
  func testMutualPinnedTlsAndOpaqueKeys() async throws {
    let ids = ["019a1234-0000-7000-8000-000000000101", "019a1234-0000-7000-8000-000000000102", "019a1234-0000-7000-8000-000000000103"]
    let namespace = "test.keeco.peer.\(ProcessInfo.processInfo.globallyUniqueString)"
    let socketQueue = DispatchQueue(label: "test.keeco.peer.sockets")
    let sockets = KeeTrustedSocket(queue: socketQueue)
    let a = KeePeerTls(namespace: namespace, sockets: sockets), b = KeePeerTls(namespace: namespace)
    defer {
      a.close(); b.close()
      socketQueue.sync { sockets.close() }
      for id in ids {
        SecItemDelete([kSecClass: kSecClassKey, kSecAttrApplicationTag: Data("\(namespace).\(id)".utf8)] as CFDictionary)
        SecItemDelete([kSecClass: kSecClassGenericPassword, kSecAttrService: namespace, kSecAttrAccount: id] as CFDictionary)
      }
    }
    let certA = try XCTUnwrap(call(a, "certificate-create", ["deviceId": ids[0]])["value"] as? [String: Any])
    let certB = try XCTUnwrap(call(b, "certificate-create", ["deviceId": ids[1]])["value"] as? [String: Any])
    XCTAssertEqual(certA["privateKey"] as? String, "\(namespace).\(ids[0])")
    XCTAssertEqual(try call(a, "certificate-create", ["deviceId": ids[0]])["value"] as? NSDictionary, certA as NSDictionary)
    XCTAssertNotNil(try call(a, "certificate-read", ["certificate": certA["certificate"]!, "now": 0])["error"])
    let listening = try XCTUnwrap(call(b, "listen", ["device": certB, "privateKey": certB["privateKey"]!, "address": "127.0.0.1", "port": 0])["value"] as? [String: Any])
    let listener = try XCTUnwrap(listening["id"] as? Int)
    let ready = try await event(b, kind: "result", id: listener)
    let port = try XCTUnwrap((ready["value"] as? [String: Any])?["port"] as? Int)
    let input = certA.merging(["endpoint": "https://127.0.0.1:\(port)", "peerCertificate": certB["certificate"]!, "path": "/v1/hello", "body": ["version": 1]]) { _, b in b }
    let request = try XCTUnwrap(call(a, "request", input)["value"] as? Int)
    let incoming = try await event(b, kind: "incoming")
    XCTAssertEqual((incoming["peer"] as? [String: Any])?["deviceId"] as? String, ids[0])
    _ = try call(b, "respond", ["id": incoming["id"]!, "status": 200, "value": ["accepted": true]])
    let response = try await event(a, kind: "result", id: request)
    XCTAssertEqual((response["value"] as? [String: Any])?["accepted"] as? Bool, true)
    XCTAssertEqual((try call(a, "capabilities")["value"] as? [String: Bool])?["relayTls"], true)
    XCTAssertEqual((try call(b, "capabilities")["value"] as? [String: Bool])?["relayTls"], false)
    // A missing relay must never fall back to the valid direct endpoint above.
    var unavailable = input
    unavailable["socketId"] = 1
    let missing = try XCTUnwrap(call(a, "request-channel", unavailable)["value"] as? Int)
    let failure = try await event(a, kind: "error", id: missing)
    XCTAssertEqual(failure["code"] as? String, "peer_transport_unavailable")
    XCTAssertEqual((try call(b, "poll")["value"] as? [Any])?.count, 0)
    var compactInput = input
    compactInput.removeValue(forKey: "peerCertificate")
    compactInput["peerFingerprint"] = certB["fingerprint"]!
    compactInput["path"] = "/v1/pair/invitation"
    compactInput["body"] = ["secret": "isolated-qr-secret"]
    let compactRequest = try XCTUnwrap(call(a, "request", compactInput)["value"] as? Int)
    let compactIncoming = try await event(b, kind: "incoming")
    XCTAssertEqual(compactIncoming["path"] as? String, "/v1/pair/invitation")
    _ = try call(b, "respond", ["id": compactIncoming["id"]!, "status": 200, "value": ["accepted": true]])
    _ = try await event(a, kind: "result", id: compactRequest)
    compactInput["peerFingerprint"] = String(repeating: "0", count: 64)
    _ = try call(a, "request", compactInput)
    do { _ = try await event(a, kind: "result"); XCTFail("wrong fingerprint was accepted") } catch { }
    XCTAssertEqual((try call(b, "poll")["value"] as? [Any])?.count, 0)
    let wrong = try XCTUnwrap(call(a, "certificate-create", ["deviceId": ids[2]])["value"] as? [String: Any])
    _ = try call(a, "request", input.merging(["peerCertificate": wrong["certificate"]!]) { _, b in b })
    do { _ = try await event(a, kind: "result"); XCTFail("wrong pin was accepted") } catch { }
    XCTAssertEqual((try call(b, "poll")["value"] as? [Any])?.count, 0)
    _ = try call(b, "stop", ["id": listener])
  }
}
