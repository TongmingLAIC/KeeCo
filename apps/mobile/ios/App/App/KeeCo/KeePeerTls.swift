import CryptoKit
import Darwin
import Foundation
import Network
import Security
import X509

/// Best-effort Bonjour announcements must never evict a pending TLS completion.
struct KeePeerEvents {
  private var transport: [[String: Any]] = []
  private var discovery: [[String: Any]] = []

  mutating func appendTransport(_ event: [String: Any]) -> Bool {
    guard transport.count < 64 else { return false }
    transport.append(event)
    return true
  }

  mutating func appendDiscovery(_ event: [String: Any]) {
    if discovery.count >= 64 {
      guard event["kind"] as? String == "discovery-end" else { return }
      let candidate = discovery.firstIndex { $0["kind"] as? String == "discovery" }
      discovery.remove(at: candidate ?? 0)
    }
    discovery.append(event)
  }

  mutating func poll() -> [[String: Any]] {
    let replies = Array(transport.prefix(16))
    transport.removeFirst(replies.count)
    let announcements = Array(discovery.prefix(16 - replies.count))
    discovery.removeFirst(announcements.count)
    return replies + announcements
  }
}

/// OS transport only. Pairing, grants, identity and session execution stay in the shared plugin.
final class KeePeerTls {
  struct Refusal: Error { let code: String; var status = 403 }
  private let queue = DispatchQueue(label: "co.keeco.peer-tls")
  private let namespace: String
  private weak var sockets: KeeTrustedSocket?
  private final class Relay {
    let listener: NWListener
    var pipe: NWConnection?
    init() throws {
      let params = NWParameters.tcp
      params.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
      listener = try NWListener(using: params)
    }
    func cancel() { listener.cancel(); pipe?.cancel() }
  }
  private var relays: [Int: Relay] = [:]
  private var connectionCount: Int { connections.count + relays.keys.filter { connections[$0] == nil }.count }
  private var sequence = 0
  private var events = KeePeerEvents()
  private var listeners: [Int: NWListener] = [:]
  private var connections: [Int: NWConnection] = [:]
  private var incoming: [Int: Int] = [:]
  private var scans: [Int: NWBrowser] = [:]
  private var rates: [String: (Double, Int)] = [:]
  private var closed = false
  private static let uuid = "^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
  init(namespace: String = "co.keeco.mobile.peer", sockets: KeeTrustedSocket? = nil) {
    self.namespace = namespace
    self.sockets = sockets
  }
  private func next() -> Int { sequence += 1; return sequence }
  private func matches(_ value: String, _ pattern: String) -> Bool { value.range(of: pattern, options: .regularExpression) != nil }

  func call(_ operation: String, _ raw: String) -> String {
    queue.sync {
      do {
        guard raw.utf8.count <= 1_100_000, let bytes = raw.data(using: .utf8),
          let input = try JSONSerialization.jsonObject(with: bytes) as? [String: Any]
        else { throw Refusal(code: "peer_request_invalid", status: 400) }
        if closed && operation != "close" { throw Refusal(code: "peer_service_closed", status: 503) }
        let value: Any
        switch operation {
        case "capabilities": value = ["relayTls": sockets != nil]
        case "addresses": value = addresses()
        case "certificate-create": value = try createCertificate(string(input, "deviceId"))
        case "certificate-read": value = try certificate(string(input, "certificate"), now: (input["now"] as? Double).map { Date(timeIntervalSince1970: $0 / 1000) } ?? Date()).view
        case "listen": value = try listen(input)
        case "request": value = try request(input)
        case "poll": value = events.poll()
        case "respond": try respond(input); value = true
        case "cancel": end(integer(input, "id")); value = true
        case "stop": stop(integer(input, "id")); value = true
        case "discovery-start": value = try discoveryStart(input)
        case "discovery-stop": discoveryStop(integer(input, "scanId")); value = true
        case "request-channel":
          guard sockets != nil, let socket = input["socketId"] as? Int, socket > 0
          else { throw Refusal(code: "peer_transport_unavailable", status: 503) }
          value = try request(input, socket: socket)
        case "accept-channel": throw Refusal(code: "peer_transport_unavailable", status: 503)
        case "close": closeOnQueue(); value = true
        default: throw Refusal(code: "peer_request_invalid", status: 400)
        }
        return encode(["value": value])
      } catch {
        let failure = error as? Refusal ?? Refusal(code: "peer_transport_unavailable", status: 503)
        return encode(["error": ["code": failure.code, "status": failure.status]])
      }
    }
  }
  private func encode(_ value: Any) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]),
      let text = String(data: data, encoding: .utf8) else { return "{\"error\":{\"code\":\"peer_response_invalid\",\"status\":502}}" }
    return text
  }
  private func string(_ input: [String: Any], _ key: String) throws -> String {
    guard let value = input[key] as? String else { throw Refusal(code: "peer_request_invalid", status: 400) }
    return value
  }
  private func integer(_ input: [String: Any], _ key: String) -> Int { (input[key] as? NSNumber)?.intValue ?? -1 }
  private func ip(_ value: String) throws -> IPv4Address {
    guard matches(value, "^(0|[1-9][0-9]{0,2})(\\.(0|[1-9][0-9]{0,2})){3}$"),
      value.split(separator: ".").allSatisfy({ Int($0)! <= 255 }), let ip = IPv4Address(value)
    else { throw Refusal(code: "peer_endpoint_invalid", status: 400) }
    return ip
  }
  private func addresses() -> [[String: Any]] {
    var first: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&first) == 0 else { return [] }
    defer { freeifaddrs(first) }
    var node = first
    var result: [[String: Any]] = []
    while let current = node {
      defer { node = current.pointee.ifa_next }
      let value = current.pointee
      guard let address = value.ifa_addr, address.pointee.sa_family == AF_INET,
        (value.ifa_flags & UInt32(IFF_UP)) != 0 else { continue }
      var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
      guard getnameinfo(address, socklen_t(address.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 else { continue }
      let text = String(cString: host)
      var prefix = 32
      if let mask = value.ifa_netmask {
        prefix = mask.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr.s_addr.nonzeroBitCount }
      }
      result.append(["interfaceName": String(cString: value.ifa_name), "address": text, "family": "IPv4",
        "cidr": "\(text)/\(prefix)", "internal": (value.ifa_flags & UInt32(IFF_LOOPBACK)) != 0,
        // Bonjour browsing exists on this host; the flag is now truthful.
        "discoveryAvailable": (value.ifa_flags & UInt32(IFF_LOOPBACK)) == 0])
    }
    return result
  }
  /// Bounded Bonjour browse on _keeco._tcp; candidates never carry identity.
  private func discoveryStart(_ input: [String: Any]) throws -> [String: Any] {
    guard let interfaceName = input["interfaceName"] as? String, let address = input["address"] as? String,
      addresses().contains(where: {
        ($0["interfaceName"] as? String) == interfaceName && ($0["address"] as? String) == address &&
        ($0["internal"] as? Bool) != true && ($0["discoveryAvailable"] as? Bool) == true
      })
    else { throw Refusal(code: "discovery_interface_unavailable", status: 503) }
    guard scans.count < 2 else { throw Refusal(code: "discovery_busy", status: 409) }
    let scanId = next()
    let browser = NWBrowser(for: .bonjourWithTXTRecord(type: "_keeco._tcp", domain: nil), using: .tcp)
    scans[scanId] = browser
    let stateUpdate: (NWBrowser.State) -> Void = { [weak self] state in
      guard let self else { return }
      self.queue.async {
        guard self.scans[scanId] != nil else { return }
        switch state {
        case .ready: break
        case .failed: self.discoveryStop(scanId, code: "discovery_network_failed")
        default: break
        }
      }
    }
    browser.stateUpdateHandler = stateUpdate
    browser.browseResultsChangedHandler = { [weak self] results, _ in
      guard let self else { return }
      for result in results.prefix(8) {
        guard case let .service(name, _, _, _) = result.endpoint else { continue }
        // Resolve address and TXT via a one-shot connection on the browse queue.
        let resolver = result
        DispatchQueue.global(qos: .userInitiated).async {
          self.resolveBonjour(resolver, serviceName: name, scanId: scanId, interfaceName: interfaceName)
        }
      }
      _ = self
    }
    browser.start(queue: queue)
    queue.asyncAfter(deadline: .now() + 3) { [weak self] in
      self?.discoveryStop(scanId)
    }
    return ["scanId": scanId]
  }
  /// NWConnection-based Bonjour resolution: address + TXT record via a
  /// one-shot connection. Resolution here only reports an untrusted network
  /// name; identity never comes from the network.
  private func resolveBonjour(
    _ result: NWBrowser.Result, serviceName: String, scanId: Int, interfaceName: String
  ) {
    guard case let .bonjour(txt) = result.metadata,
      case let .string(rawVersion) = txt.getEntry(for: "v"),
      matches(rawVersion, "^v?[0-9]{1,8}$"),
      let interface = result.interfaces.first(where: { $0.name == interfaceName }) else { return }
    let version = rawVersion.hasPrefix("v") ? String(rawVersion.dropFirst()) : rawVersion
    let parameters = NWParameters.tcp
    parameters.requiredInterface = interface
    let connection = NWConnection(to: result.endpoint, using: parameters)
    connection.stateUpdateHandler = { [weak self] state in
      guard let self else { return }
      switch state {
      case .ready:
        defer { connection.cancel() }
        guard let path = connection.currentPath,
          case let .hostPort(endpointHost, endpointPort) = path.remoteEndpoint,
          case let .ipv4(address) = endpointHost else { return }
        // A scoped address may print with "%en0". The interface travels separately.
        let host = address.rawValue.map(String.init).joined(separator: ".")
        let port = Int(endpointPort.rawValue)
        guard port > 0 else { return }
        self.queue.async {
          guard self.scans[scanId] != nil else { return }
          self.events.appendDiscovery([
            "kind": "discovery", "scanId": scanId, "serviceName": serviceName,
            "interfaceName": interfaceName, "address": host, "port": port, "version": version
          ])
        }
      case .failed, .cancelled:
        break
      default: break
      }
    }
    connection.start(queue: DispatchQueue.global(qos: .userInitiated))
    DispatchQueue.global().asyncAfter(deadline: .now() + 2) { connection.cancel() }
  }
  private func discoveryStop(_ scanId: Int, code: String? = nil) {
    guard let browser = scans.removeValue(forKey: scanId) else { return }
    browser.cancel()
    var event: [String: Any] = ["kind": "discovery-end", "scanId": scanId]
    if let code { event["code"] = code }
    events.appendDiscovery(event)
  }
  private func certificate(_ pem: String, now: Date = Date()) throws -> (cert: SecCertificate, view: [String: Any]) {
    guard pem.utf8.count <= 16384 else { throw Refusal(code: "peer_certificate_invalid") }
    let parsed = try Certificate(pemEncoded: pem)
    let subject = parsed.subject.description
    let id = subject.hasPrefix("CN=") ? String(subject.dropFirst(3)) : ""
    let constraints = try parsed.extensions.basicConstraints
    guard matches(id, Self.uuid), parsed.issuer == parsed.subject,
      constraints == nil || constraints == .notCertificateAuthority,
      parsed.notValidBefore <= now, now < parsed.notValidAfter,
      P256.Signing.PublicKey(parsed.publicKey) != nil,
      parsed.publicKey.isValidSignature(parsed.signature, for: parsed)
    else { throw Refusal(code: "peer_certificate_invalid") }
    let cert = try SecCertificate.makeWithCertificate(parsed)
    let fingerprint = SHA256.hash(data: SecCertificateCopyData(cert) as Data).map { String(format: "%02x", $0) }.joined()
    return (cert, ["deviceId": id, "certificate": try parsed.serializeAsPEM().pemString + "\n", "fingerprint": fingerprint])
  }
  private func key(_ alias: String) throws -> SecKey {
    var value: CFTypeRef?
    let status = SecItemCopyMatching([kSecClass: kSecClassKey, kSecAttrApplicationTag: Data(alias.utf8),
      kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom, kSecReturnRef: true, kSecMatchLimit: kSecMatchLimitOne] as CFDictionary, &value)
    guard status == errSecSuccess, let value, CFGetTypeID(value) == SecKeyGetTypeID() else { throw Refusal(code: status == errSecItemNotFound ? "peer_key_not_found" : "peer_local_unavailable", status: 503) }
    return value as! SecKey
  }
  private func createCertificate(_ id: String) throws -> [String: Any] {
    guard matches(id, Self.uuid) else { throw Refusal(code: "peer_request_invalid", status: 400) }
    let alias = "\(namespace).\(id)"
    var stored: CFTypeRef?
    let lookup: [CFString: Any] = [kSecClass: kSecClassGenericPassword, kSecAttrService: namespace, kSecAttrAccount: id]
    var query = lookup; query[kSecReturnData] = true
    let status = SecItemCopyMatching(query as CFDictionary, &stored)
    if status == errSecSuccess, let bytes = stored as? Data, let pem = String(data: bytes, encoding: .utf8) {
      _ = try key(alias)
      var view = try certificate(pem).view; view["privateKey"] = alias; return view
    }
    guard status == errSecItemNotFound else { throw Refusal(code: "peer_local_unavailable", status: 503) }
    let privateKey: SecKey
    do { privateKey = try key(alias) } catch {
      guard (error as? Refusal)?.code == "peer_key_not_found" else { throw error }
      var failure: Unmanaged<CFError>?
      guard let created = SecKeyCreateRandomKey([kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom, kSecAttrKeySizeInBits: 256,
        kSecPrivateKeyAttrs: [kSecAttrIsPermanent: true, kSecAttrLabel: namespace, kSecAttrApplicationTag: Data(alias.utf8),
          kSecAttrAccessible: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]] as CFDictionary, &failure)
      else { throw Refusal(code: "peer_local_unavailable", status: 503) }
      privateKey = created
    }
    let signing = try Certificate.PrivateKey(privateKey)
    let name = try DistinguishedName { CommonName(id) }
    let cert = try Certificate(version: .v3, serialNumber: .init(), publicKey: signing.publicKey,
      notValidBefore: Date().addingTimeInterval(-60), notValidAfter: Date().addingTimeInterval(365 * 86400),
      issuer: name, subject: name, signatureAlgorithm: .ecdsaWithSHA256,
      extensions: .init { Critical(BasicConstraints.notCertificateAuthority) }, issuerPrivateKey: signing)
    let pem = try cert.serializeAsPEM().pemString + "\n"
    var insert = lookup; insert[kSecValueData] = Data(pem.utf8); insert[kSecAttrAccessible] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
    guard SecItemAdd(insert as CFDictionary, nil) == errSecSuccess else { throw Refusal(code: "peer_local_unavailable", status: 503) }
    var view = try certificate(pem).view; view["privateKey"] = alias; return view
  }
  private func parameters(_ input: [String: Any], expected: String? = nil) throws -> NWParameters {
    let local = try certificate(string(input, "certificate"))
    let alias = try string(input, "privateKey")
    guard alias == "\(namespace).\(local.view["deviceId"]!)",
      let identity = SecIdentityCreate(nil, local.cert, try key(alias)), let identity = sec_identity_create(identity)
    else { throw Refusal(code: "peer_certificate_invalid") }
    let tls = NWProtocolTLS.Options()
    sec_protocol_options_set_min_tls_protocol_version(tls.securityProtocolOptions, .TLSv13)
    sec_protocol_options_set_max_tls_protocol_version(tls.securityProtocolOptions, .TLSv13)
    sec_protocol_options_set_local_identity(tls.securityProtocolOptions, identity)
    sec_protocol_options_set_peer_authentication_required(tls.securityProtocolOptions, true)
    sec_protocol_options_set_verify_block(tls.securityProtocolOptions, { [weak self] _, trust, complete in
      guard let self, !self.closed else { complete(false); return }
      let trust = sec_trust_copy_ref(trust).takeRetainedValue()
      guard SecTrustGetCertificateCount(trust) == 1, let leaf = SecTrustGetCertificateAtIndex(trust, 0) else { complete(false); return }
      do {
        let pem = try Certificate(leaf).serializeAsPEM().pemString
        let view = try self.certificate(pem).view
        complete(expected == nil || view["fingerprint"] as? String == expected)
      } catch { complete(false) }
    }, queue)
    return NWParameters(tls: tls, tcp: NWProtocolTCP.Options())
  }
  private func emit(_ event: [String: Any]) {
    guard !closed else { return }
    // Overflow closes native work; no unbounded queue or silent lost request.
    if !events.appendTransport(event) { closeOnQueue() }
  }
  private func listen(_ input: [String: Any]) throws -> [String: Any] {
    guard listeners.count < 2 else { throw Refusal(code: "peer_rate_limited", status: 429) }
    let address = try ip(string(input, "address")), port = integer(input, "port")
    guard (0...65535).contains(port) else { throw Refusal(code: "peer_endpoint_invalid", status: 400) }
    guard let device = input["device"] as? [String: Any] else { throw Refusal(code: "peer_request_invalid", status: 400) }
    let params = try parameters(["certificate": try string(device, "certificate"), "privateKey": try string(input, "privateKey")])
    params.requiredLocalEndpoint = .hostPort(host: .ipv4(address), port: NWEndpoint.Port(rawValue: UInt16(port))!)
    let listener = try NWListener(using: params)
    let id = next(); listeners[id] = listener
    listener.stateUpdateHandler = { [weak self, weak listener] state in
      guard let self, self.listeners[id] != nil else { return }
      switch state {
      case .ready: self.emit(["kind": "result", "id": id, "value": ["port": Int(listener!.port!.rawValue)]])
      case .failed: self.emit(["kind": "error", "id": id, "code": "peer_listener_unavailable", "status": 503]); self.stop(id)
      default: break
      }
    }
    listener.newConnectionHandler = { [weak self] connection in self?.accept(connection, listener: id) }
    listener.start(queue: queue)
    queue.asyncAfter(deadline: .now() + 5) { [weak self, weak listener] in
      guard let self, self.listeners[id] != nil, listener?.state != .ready else { return }
      self.emit(["kind": "error", "id": id, "code": "peer_listener_unavailable", "status": 503]); self.stop(id)
    }
    return ["id": id, "port": 0, "pending": true]
  }
  private func end(_ id: Int) {
    incoming.removeValue(forKey: id)
    connections.removeValue(forKey: id)?.cancel()
    relays.removeValue(forKey: id)?.cancel()
  }
  private func stop(_ id: Int) {
    listeners.removeValue(forKey: id)?.cancel()
    for (request, owner) in incoming where owner == id { end(request) }
  }
  private func closeOnQueue() {
    closed = true
    for listener in listeners.values { listener.cancel() }
    for connection in connections.values { connection.cancel() }
    for relay in relays.values { relay.cancel() }
    relays.removeAll()
    for browser in scans.values { browser.cancel() }
    listeners.removeAll(); connections.removeAll(); incoming.removeAll(); events = KeePeerEvents(); scans.removeAll()
  }
  func close() { queue.sync { closeOnQueue() } }

  private func request(_ input: [String: Any], socket: Int? = nil) throws -> Int {
    guard connectionCount < 16 else { throw Refusal(code: "peer_rate_limited", status: 429) }
    let endpoint = try string(input, "endpoint")
    guard let url = URLComponents(string: endpoint), url.scheme == "https", let host = url.host, let port = url.port,
      (1...65535).contains(port), url.user == nil, url.password == nil, url.path.isEmpty, url.query == nil, url.fragment == nil
    else { throw Refusal(code: "peer_endpoint_invalid", status: 400) }
    let address = try ip(host), path = try string(input, "path")
    guard matches(path, "^/v1/[a-z/]+$") else { throw Refusal(code: "peer_request_invalid", status: 400) }
    let body = try JSONSerialization.data(withJSONObject: input["body"] ?? NSNull(), options: [.fragmentsAllowed])
    guard body.count <= (path == "/v1/sessions/attachments" ? 393216 : 32768) else { throw Refusal(code: "peer_request_too_large", status: 413) }
    let pin: String
    if let pem = input["peerCertificate"] as? String {
      pin = try certificate(pem).view["fingerprint"] as! String
      if let supplied = input["peerFingerprint"] as? String, supplied != pin { throw Refusal(code: "peer_certificate_mismatch", status: 403) }
    } else {
      pin = try string(input, "peerFingerprint")
      guard matches(pin, "^[a-f0-9]{64}$") else { throw Refusal(code: "peer_certificate_required", status: 400) }
    }
    let params = try parameters(input, expected: pin)
    let token = input["token"] as? String ?? ""
    guard token.isEmpty || matches(token, "^[A-Za-z0-9_-]{43}$") else { throw Refusal(code: "peer_request_invalid", status: 400) }
    var header = "POST \(path) HTTP/1.1\r\nHost: \(host):\(port)\r\nContent-Type: application/json\r\nContent-Length: \(body.count)\r\nConnection: close\r\n"
    if !token.isEmpty { header += "Authorization: Bearer \(token)\r\n" }
    var wire = Data((header + "\r\n").utf8); wire.append(body)
    let limit = min(integer(input, "responseLimit") > 0 ? integer(input, "responseLimit") : 65536, path.hasPrefix("/v1/sessions/") ? 196608 : 65536)
    let id = next()
    if let socket {
      try startRelay(id, socket: socket, params: params, wire: wire, limit: limit)
    } else {
      if let local = input["localAddress"] as? String { params.requiredLocalEndpoint = .hostPort(host: .ipv4(try ip(local)), port: .any) }
      let connection = NWConnection(host: .ipv4(address), port: NWEndpoint.Port(rawValue: UInt16(port))!, using: params)
      sendRequest(connection, id: id, wire: wire, limit: limit)
    }
    return id
  }
  // Network.framework needs a transport below TLS. Only its ciphertext side
  // crosses this single-use loopback connection and the already-open WSS job.
  private func startRelay(_ id: Int, socket: Int, params: NWParameters, wire: Data, limit: Int) throws {
    let relay = try Relay()
    relays[id] = relay
    relay.listener.stateUpdateHandler = { [weak self] state in
      guard let self, let relay = self.relays[id] else { return }
      switch state {
      case .ready:
        guard self.connections[id] == nil, let port = relay.listener.port else { self.fail(id); return }
        params.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
        let client = NWConnection(host: .ipv4(.loopback), port: port, using: params)
        self.sendRequest(client, id: id, wire: wire, limit: limit)
      case .failed: self.fail(id)
      default: break
      }
    }
    relay.listener.newConnectionHandler = { [weak self] pipe in
      guard let self, let relay = self.relays[id], relay.pipe == nil, let sockets = self.sockets,
        let client = self.connections[id], let local = client.currentPath?.localEndpoint,
        pipe.endpoint == local, pipe.currentPath?.localEndpoint == client.endpoint
      else { pipe.cancel(); return }
      relay.pipe = pipe
      relay.listener.cancel()
      sockets.attachRelay(socket, pipe: pipe)
    }
    relay.listener.start(queue: queue)
    queue.asyncAfter(deadline: .now() + 2) { [weak self] in
      if let self, let relay = self.relays[id], relay.pipe == nil { self.fail(id) }
    }
  }
  private func sendRequest(_ connection: NWConnection, id: Int, wire: Data, limit: Int) {
    connections[id] = connection
    start(connection, id: id) { [weak self] in
      connection.send(content: wire, completion: .contentProcessed { error in
        guard let self, self.connections[id] != nil else { return }
        if error != nil { self.fail(id); return }
        self.receive(connection, id: id, limit: limit, incoming: false) { result in
          do {
            let message = try result.get()
            let value = try JSONSerialization.jsonObject(with: message.body, options: [.fragmentsAllowed])
            if message.status != 200 {
              let code = ((value as? [String: Any])?["error"] as? [String: Any])?["code"] as? String ?? "peer_remote_refused"
              throw Refusal(code: code, status: message.status)
            }
            self.emit(["kind": "result", "id": id, "value": value]); self.end(id)
          } catch { self.fail(id, error) }
        }
      })
    }
  }
  private func start(_ connection: NWConnection, id: Int, ready: @escaping () -> Void) {
    connection.stateUpdateHandler = { [weak self] state in
      guard let self, self.connections[id] != nil else { return }
      switch state {
      case .ready: ready()
      case .failed: self.fail(id)
      case .waiting where self.relays[id] != nil: self.fail(id)
      default: break
      }
    }
    connection.start(queue: queue)
    queue.asyncAfter(deadline: .now() + 10) { [weak self] in if self?.connections[id] != nil { self?.fail(id) } }
  }
  private func fail(_ id: Int, _ error: Error? = nil) {
    guard connections[id] != nil || relays[id] != nil else { return }
    let failure = error as? Refusal ?? Refusal(code: "peer_transport_unavailable", status: 503)
    if incoming[id] == nil { emit(["kind": "error", "id": id, "code": failure.code, "status": failure.status]) }
    end(id)
  }
  private func accept(_ connection: NWConnection, listener: Int) {
    guard listeners[listener] != nil, connectionCount < 16 else { connection.cancel(); return }
    let id = next(); connections[id] = connection; incoming[id] = listener
    start(connection, id: id) { [weak self] in
      guard let self else { return }
      do {
        guard let tls = connection.metadata(definition: NWProtocolTLS.definition) as? NWProtocolTLS.Metadata else { throw Refusal(code: "peer_certificate_invalid") }
        var certs: [SecCertificate] = []
        sec_protocol_metadata_access_peer_certificate_chain(tls.securityProtocolMetadata) { certs.append(sec_certificate_copy_ref($0).takeRetainedValue()) }
        guard certs.count == 1 else { throw Refusal(code: "peer_certificate_invalid") }
        let peer = try self.certificate(Certificate(certs[0]).serializeAsPEM().pemString).view
        self.receive(connection, id: id, limit: 32768, incoming: true) { result in
          do {
            let message = try result.get()
            let body = try JSONSerialization.jsonObject(with: message.body)
            let now = ProcessInfo.processInfo.systemUptime
            self.rates = self.rates.filter { now - $0.value.0 < 60 }
            let session = message.path == "/v1/sessions/request", key = "\(peer["fingerprint"]!):\(session)"
            let rate = self.rates[key] ?? (now, 0)
            guard rate.1 < (session ? 180 : 60), self.rates[key] != nil || self.rates.count < 128 else { throw Refusal(code: "peer_rate_limited", status: 429) }
            self.rates[key] = (rate.0, rate.1 + 1)
            let remote: String
            if case .hostPort(let host, _) = connection.endpoint { remote = "\(host)" } else { throw Refusal(code: "peer_endpoint_invalid") }
            self.emit(["kind": "incoming", "id": id, "listenerId": listener, "path": message.path,
              "body": body, "peer": peer, "remoteAddress": remote, "token": message.token.map { $0 as Any } ?? NSNull()])
          } catch { self.fail(id, error) }
        }
      } catch { self.fail(id, error) }
    }
  }
  private func respond(_ input: [String: Any]) throws {
    let id = integer(input, "id"), status = integer(input, "status")
    guard incoming[id] != nil, let connection = connections[id], (200...599).contains(status) else { return }
    let data = try JSONSerialization.data(withJSONObject: input["value"] ?? NSNull(), options: [.fragmentsAllowed])
    guard data.count <= 196608 else { throw Refusal(code: "peer_response_too_large", status: 413) }
    var wire = Data("HTTP/1.1 \(status) Result\r\nContent-Type: application/json\r\nContent-Length: \(data.count)\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n".utf8)
    wire.append(data)
    connection.send(content: wire, completion: .contentProcessed { [weak self] _ in self?.end(id) })
  }

  struct Message { let status: Int; let path: String; let token: String?; let body: Data }
  private func receive(_ connection: NWConnection, id: Int, limit: Int, incoming: Bool, bytes: Data = Data(), completion: @escaping (Result<Message, Error>) -> Void) {
    guard connections[id] != nil else { return }
    connection.receive(minimumIncompleteLength: 1, maximumLength: 16384) { [weak self] data, _, done, error in
      guard let self, self.connections[id] != nil else { return }
      do {
        var all = bytes; if let data { all.append(data) }
        guard all.count <= limit + 16384 else { throw Refusal(code: "peer_response_too_large", status: 413) }
        if let message = try self.parse(all, limit: limit, incoming: incoming) { completion(.success(message)); return }
        guard !done, error == nil else { throw Refusal(code: "peer_response_invalid", status: 502) }
        self.receive(connection, id: id, limit: limit, incoming: incoming, bytes: all, completion: completion)
      } catch { completion(.failure(error)) }
    }
  }
  func parse(_ data: Data, limit: Int, incoming: Bool) throws -> Message? {
    guard let separator = data.range(of: Data("\r\n\r\n".utf8)) else {
      if data.count > 8192 { throw Refusal(code: "peer_request_invalid", status: 400) }; return nil
    }
    guard separator.lowerBound <= 8192, let head = String(data: data[..<separator.lowerBound], encoding: .ascii) else { throw Refusal(code: "peer_request_invalid", status: 400) }
    let lines = head.components(separatedBy: "\r\n"), first = lines[0].split(separator: " ", maxSplits: 2).map(String.init)
    guard first.count == 3 else { throw Refusal(code: "peer_request_invalid", status: 400) }
    var headers: [String: String] = [:]
    for line in lines.dropFirst() {
      guard let colon = line.firstIndex(of: ":") else { throw Refusal(code: "peer_request_invalid", status: 400) }
      let name = line[..<colon].lowercased(), value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
      guard headers[name] == nil else { throw Refusal(code: "peer_request_invalid", status: 400) }; headers[name] = value
    }
    guard headers["content-type"]?.hasPrefix("application/json") == true else { throw Refusal(code: "peer_response_invalid", status: 502) }
    let auth = headers["authorization"]
    if let auth, !matches(auth, "^Bearer [A-Za-z0-9_-]{43}$") { throw Refusal(code: "peer_request_invalid", status: 400) }
    if incoming && (first[0] != "POST" || first[2] != "HTTP/1.1" || !matches(first[1], "^/v1/[a-z/]+$") || headers["origin"] != nil || headers["transfer-encoding"] != nil) { throw Refusal(code: "peer_request_invalid", status: 400) }
    let raw = Data(data[separator.upperBound...])
    let body: Data
    if let length = headers["content-length"], headers["transfer-encoding"] == nil, matches(length, "^[0-9]+$"), let count = Int(length) {
      guard count <= limit else { throw Refusal(code: "peer_response_too_large", status: 413) }
      guard raw.count >= count else { return nil }
      guard raw.count == count else { throw Refusal(code: "peer_response_invalid", status: 502) }
      body = raw
    } else if !incoming, headers["transfer-encoding"] == "chunked", headers["content-length"] == nil {
      var offset = 0, decoded = Data()
      while true {
        guard let end = raw.range(of: Data("\r\n".utf8), in: offset..<raw.count) else { return nil }
        guard let size = String(data: raw[offset..<end.lowerBound], encoding: .ascii), size.count <= 8, matches(size, "^[0-9A-Fa-f]+$"), let count = Int(size, radix: 16) else { throw Refusal(code: "peer_response_invalid", status: 502) }
        guard count <= limit - decoded.count else { throw Refusal(code: "peer_response_too_large", status: 413) }
        offset = end.upperBound
        guard raw.count >= offset + count + 2 else { return nil }
        guard raw[offset + count] == 13, raw[offset + count + 1] == 10 else { throw Refusal(code: "peer_response_invalid", status: 502) }
        if count == 0 { guard raw.count == offset + 2 else { throw Refusal(code: "peer_response_invalid", status: 502) }; break }
        decoded.append(raw[offset..<offset + count]); offset += count + 2
      }
      body = decoded
    } else { throw Refusal(code: "peer_response_invalid", status: 502) }
    return Message(status: incoming ? 200 : Int(first[1]) ?? 502, path: incoming ? first[1] : "", token: auth.map { String($0.dropFirst(7)) }, body: body)
  }
}
