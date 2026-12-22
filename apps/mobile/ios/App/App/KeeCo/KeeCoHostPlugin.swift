import Capacitor
import Foundation
import UIKit

/**
 * The ONLY native surface the web UI can call.
 *
 * It exposes versioned, honest status facts — admission state, trusted
 * runtime availability, which native edges the host PROBED available, and
 * (phase 5c-ios) the optional `imeOpen` docked-keyboard snapshot, present
 * only when the container's layout guides report a KNOWN state — and
 * nothing else: no SQL, no secrets, no paths, no evaluation, no network
 * proxy, no filesystem. Beyond the status facts there is exactly ONE real
 * capability surface (phase 4C2): the `request` route, forwarding a single
 * shared-native-bridge envelope to the shared dispatcher inside the actual
 * trusted engine (`KeeTrustedRuntime` / `KeeTrustedAbiEngine` over the
 * packaged `keeco-trusted-carrier` artifact) — the shared module owns
 * every protocol rule, and the durable account/sessions/model-catalog
 * state stays the shared owner's authority. Run/chat EXECUTION has no
 * native implementation in this host and reports `unsupported` — the
 * plugin refuses to invent success. This is a status-and-bridge shell, not
 * a standalone app: host named operations stay authoritative in the shared
 * module, and nothing here clones the common protocol.
 *
 * CAPBridgedPlugin conformance (phase 3B): upstream's
 * `registerPluginInstance` (verified at
 * `.local/ios-goal/upstream/CapacitorBridge.swift:368-376`) silently
 * REFUSES any instance that does not conform to `CAPBridgedPlugin`
 * (`CAPPlugin & CAPBridgedPlugin`), so without `jsName`/`pluginMethods`
 * the status method would not exist even if the Swift compiled. The
 * `jsName` ("KeeCoHost") and method names here are the SAME names the
 * message guard routes on — the exports and the routing cannot drift
 * apart because the tests pin both.
 *
 * Sender authentication is layered, and the plugin's own check is only the
 * LAST layer: `KeeBridgeMessageGuard` (installed by
 * `KeeCoBridgeViewController.capacitorDidLoad()`) already refuses any
 * message that is not from the exact main frame at the pinned app origin —
 * checking `bridge.webView.url` alone was never sender authentication (a
 * URL is where a page claims to be, not which frame sent the message), and
 * that insufficiency is why the guard exists. The plugin re-checks the
 * web view's main-frame URL as defense in depth; a call that somehow
 * arrives from any other origin is rejected with `host_origin_refused`.
 */
@objc(KeeCoHostPlugin)
public final class KeeCoHostPlugin: CAPPlugin, CAPBridgedPlugin {
  /// Upstream registration identity (see CAPBridgedPlugin note above).
  public let identifier = "KeeCoHostPlugin"
  /// The pluginId the message guard routes on — they must stay identical.
  public let jsName = "KeeCoHost"
  public let pluginMethods: [CAPPluginMethod] = [
    CAPPluginMethod(name: "getHostStatus", returnType: CAPPluginReturnPromise),
    CAPPluginMethod(name: "request", returnType: CAPPluginReturnPromise),
    CAPPluginMethod(name: "scanCode", returnType: CAPPluginReturnPromise),
    CAPPluginMethod(name: "cancelCodeScan", returnType: CAPPluginReturnPromise)
  ]

  /** Bump on any breaking change to this status surface. */
  @objc public static let hostProtocolVersion = 1

  /**
   * Fixed generic refusal code for native-side bridge failures (phase 4C2):
   * the shared client treats a rejected carrier this way and retries on its
   * own schedule. No native error detail, path, code or token ever crosses.
   */
  public static let nativeBridgeUnavailableCode = "native_bridge_unavailable"
  /// The shared bridge envelope byte bound (contract 256 KiB), enforced
  /// BEFORE any dispatch — the shared dispatcher measures it again.
  private static let maxBridgeEnvelopeBytes = 256 * 1024

  /** Event emitted when the host admission state changes. */
  public static let admissionChangedEvent = "admissionChanged"

  private var observer: NSObjectProtocol?
  private var documentGeneration: UInt64 = 0
  private var codeScanner: KeeCodeScanner?
  private struct DocumentTransfer {
    let release: KeeTrustedRuntime.ResultTransferRelease
    let sourceCallId: String
    let expiry: DispatchWorkItem
  }
  private var documentTransfers: [String: DocumentTransfer] = [:]

  /// Called by the owning WK navigation lifecycle, never by page content.
  func invalidateDocumentTransfers() {
    codeScanner?.cancel()
    documentGeneration &+= 1
    let expired = documentTransfers
    documentTransfers.removeAll()
    for (id, transfer) in expired {
      transfer.expiry.cancel()
      transfer.release(id, transfer.sourceCallId)
    }
  }

  private func recordTransfer(_ object: [String: Any], release: KeeTrustedRuntime.ResultTransferRelease?, generation: UInt64) {
    guard object["kind"] as? String == "result",
      let result = object["result"] as? [String: Any],
      result["kind"] as? String == "keeco.result-transfer",
      let id = result["transferId"] as? String,
      let sourceCallId = result["sourceCallId"] as? String,
      let release else { return }
    // The shared carrier checked the descriptor against its actual settlement.
    guard generation == documentGeneration else {
      release(id, sourceCallId)
      return
    }
    documentTransfers[id]?.expiry.cancel()
    let expiry = DispatchWorkItem { [weak self] in self?.documentTransfers.removeValue(forKey: id) }
    documentTransfers[id] = DocumentTransfer(release: release, sourceCallId: sourceCallId, expiry: expiry)
    DispatchQueue.main.asyncAfter(deadline: .now() + 61, execute: expiry)
  }

  /**
   * The trusted runtime this plugin forwards to. Production resolves the
   * process host's single owner (`KeeCoAppHost.shared.runtime`); bridge
   * integration fixtures inject an OWNED runtime through the same narrow
   * seam (phase 4C2) — a per-instance provider, never a global singleton
   * swap, and the NativeTests host boots no production host.
   */
  private let runtimeProvider: () -> KeeTrustedRuntime?

  /**
   * The docked-keyboard (IME) visibility evidence (phase 5c-ios, shared
   * bridge v1.4 `ime.visibility`): supplied WEAKLY and read-only by the
   * bridge view controller, resolving the containing
   * `KeeCoViewportController`'s ACTUAL layout-guide state. `nil` means
   * unknown (unloaded/off-window/unsettled layout) and is reported as NO
   * `imeOpen` field — never invented as `false`. Read on the MAIN QUEUE
   * only (UIKit layout guides), inside `getHostStatus`'s main hop.
   */
  private let imeVisibilityProvider: () -> Bool?

  public init(
    runtimeProvider: @escaping () -> KeeTrustedRuntime? = { KeeCoAppHost.shared?.runtime },
    imeVisibilityProvider: @escaping () -> Bool? = { nil }
  ) {
    self.runtimeProvider = runtimeProvider
    self.imeVisibilityProvider = imeVisibilityProvider
    super.init()
  }

  override public func load() {
    super.load()
    observer = NotificationCenter.default.addObserver(
      forName: KeeCoAppHost.admissionDidChangeNotification,
      object: nil,
      queue: .main
    ) { [weak self] notification in
      guard let self else { return }
      let admission = (notification.userInfo?["admission"] as? String) ?? "unknown"
      self.notifyListeners(
        Self.admissionChangedEvent,
        data: [
          "protocolVersion": Self.hostProtocolVersion,
          "admission": admission
        ]
      )
    }
  }

  deinit {
    invalidateDocumentTransfers()
    if let observer {
      NotificationCenter.default.removeObserver(observer)
    }
  }

  @objc func getHostStatus(_ call: CAPPluginCall) {
    handleOnMain(call) { admitted in
      guard admitted else {
        // The token IS the reason; no URL or origin is echoed back.
        call.reject(KeeCoHostErrorCode.hostOriginRefused.rawValue)
        return
      }
      var facts = self.statusFacts()
      // Optional IME layout snapshot (phase 5c-ios): appended ONLY when the
      // container's provider reports a KNOWN docked-keyboard state, and in
      // BOTH runtime cases (ready and unavailable) — a fresh facade
      // `onEvent` listener, or a reloaded document, learns the CURRENT
      // keyboard state through this same admitted route, independent of
      // trusted-runtime readiness. Unknown stays ABSENT (the page keeps its
      // browser heuristic); the shared status/runtime/capability facts are
      // unchanged, and this Boolean implies no stream, cancel or back
      // capability.
      if let imeOpen = self.imeVisibilityProvider() {
        facts["imeOpen"] = imeOpen
      }
      call.resolve(facts)
    }
  }

  @objc func scanCode(_ call: CAPPluginCall) {
    handleOnMain(call) { admitted in
      guard admitted, call.options.isEmpty else { call.reject("host_origin_refused"); return }
      guard self.codeScanner == nil else { call.reject("scanner_busy"); return }
      guard UIApplication.shared.applicationState == .active,
        let presenter = self.bridge?.viewController,
        presenter.viewIfLoaded?.window != nil,
        presenter.presentedViewController == nil else { call.reject("camera_unavailable"); return }
      let generation = self.documentGeneration
      let scanner = KeeCodeScanner { [weak self] value, error in
        guard let self else { call.reject("camera_unavailable"); return }
        self.codeScanner = nil
        guard generation == self.documentGeneration else { call.reject("camera_unavailable"); return }
        if let error { call.reject(error) }
        else if let value { call.resolve(["status": "scanned", "value": value]) }
        else { call.resolve(["status": "cancelled"]) }
      }
      self.codeScanner = scanner
      presenter.present(scanner, animated: true)
    }
  }

  @objc func cancelCodeScan(_ call: CAPPluginCall) {
    handleOnMain(call) { admitted in
      guard admitted, call.options.isEmpty else { call.reject("host_origin_refused"); return }
      self.codeScanner?.cancel()
      call.resolve()
    }
  }

  /**
   * The ONE bridge request route (phase 4C2): the shared-protocol envelope
   * as a JSON OBJECT under the exact single transport option `envelope`
   * (4C2R1 — the facade passes the object itself; native re-serializes it
   * once with JSONSerialization, so no string double-encoding inflates the
   * wrapper), forwarded to the trusted runtime's reserved bridge
   * submission — the same bounded machinery, absolute deadline and
   * exactly-once delivery every trusted entry uses. The shared dispatcher
   * inside the carrier owns every protocol rule (bounds,
   * major/payload/afterCursor validation, the operation allowlist, refusal
   * vocabulary, redaction); this handler adds no rule of its own and
   * re-implements no shared schema. The resolved value is the dispatcher's
   * response envelope as safe parsed JSON; every native-side failure
   * rejects with the FIXED generic code — the shared client handles
   * carrier failure and retries on its own schedule. Cancel/stream surfaces
   * do not exist and are not advertised (the facade's `onEvent` carries
   * only the optional finite `ime.visibility` push — it is not a
   * request-stream capability).
   */
  @objc func request(_ call: CAPPluginCall) {
    handleOnMain(call) { admitted in
      guard admitted else {
        call.reject(KeeCoHostErrorCode.hostOriginRefused.rawValue)
        return
      }
      // EXACT transport shape: the options carry the single key `envelope`
      // and its value is the envelope as a JSON OBJECT (the facade's object
      // transport — no string double-encoding). The envelope's own schema
      // stays the shared dispatcher's authority; this handler adds only the
      // transport shape and the byte bound. `.withoutEscapingSlashes` keeps
      // the measured serialization canonical (the message guard measures the
      // wrapper with the same option), so slash-heavy URLs do not silently
      // inflate the byte count.
      let optionKeys = Set(call.options.keys.compactMap { $0 as? String })
      guard optionKeys.count == call.options.count, optionKeys == ["envelope"],
        let envelopeObject = call.options["envelope"] as? [String: Any],
        JSONSerialization.isValidJSONObject(envelopeObject),
        let data = try? JSONSerialization.data(
          withJSONObject: envelopeObject, options: [.withoutEscapingSlashes]),
        let envelope = String(data: data, encoding: .utf8),
        !envelope.isEmpty,
        envelope.utf8.count <= Self.maxBridgeEnvelopeBytes
      else {
        call.reject(Self.nativeBridgeUnavailableCode)
        return
      }
      guard let owner = self.runtimeProvider() else {
        call.reject(Self.nativeBridgeUnavailableCode)
        return
      }
      let generation = self.documentGeneration
      var cleanup: KeeTrustedRuntime.ResultTransferRelease?
      let operation = envelopeObject["operation"] as? String
      // A first catalog read provisions durable bundles. Use the same bounded
      // preparation budget as the client while other operations keep their deadline.
      let deadline: Int
      switch operation {
      case "model.check", "model.provider.discover", "model.provider.importGateway",
        "plugin.packages.list", "plugin.installations.list":
        deadline = 35_000
      case "account.resources", "feishu.personal":
        deadline = 130_000
      case "peer.command":
        let command = envelopeObject["payload"] as? [String: Any]
        let input = command?["input"] as? [String: Any]
        let body = input?["body"] as? [String: Any]
        let sendsInput = command?["action"] as? String == "sessions-request"
          && input?["method"] as? String == "POST"
          && input?["path"] as? String == "/api/v1/session-inputs"
          && (body?["submissionToken"] as? String)?.isEmpty == false
        deadline = sendsInput ? 130_000 : KeeTrustedRuntime.invokeDeadlineMs
      default:
        deadline = KeeTrustedRuntime.invokeDeadlineMs
      }
      owner.submitNativeBridgeEnvelope(
        envelope, deadlineMs: deadline, waitForStartup: operation == "host.describe",
        resultTransferCleanup: { cleanup = $0 }
      ) { result in
        // Delivered on the main queue (runtime contract) — resolve here.
        switch result {
        case .success(let responseJSON):
          guard
            let data = responseJSON.data(using: .utf8),
            let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
          else {
            call.reject(Self.nativeBridgeUnavailableCode)
            return
          }
          self.recordTransfer(object, release: cleanup, generation: generation)
          guard generation == self.documentGeneration else {
            call.reject(Self.nativeBridgeUnavailableCode)
            return
          }
          if object["kind"] as? String == "result",
            (object["result"] as? [String: Any])?["released"] as? Bool == true,
            envelopeObject["operation"] as? String == "result.release",
            let released = envelopeObject["payload"] as? [String: Any],
            let id = released["transferId"] as? String,
            let transfer = self.documentTransfers[id],
            transfer.sourceCallId == released["sourceCallId"] as? String {
            transfer.expiry.cancel()
            self.documentTransfers.removeValue(forKey: id)
          }
          call.resolve(object)
        case .failure:
          call.reject(Self.nativeBridgeUnavailableCode)
        }
      }
    }
  }

  // MARK: - Internals

  /**
   * Production entry dispatch (4C3B-R3): Capacitor performs plugin methods
   * on its background bridge queue, but the sender check reads WKWebView
   * state (`webView.url` — a main-thread UI API; Main Thread Checker
   * evidence in the R2 run). BOTH entries therefore hop ONCE to the main
   * queue asynchronously — no main-sync, no blocking semaphore, no deadlock
   * — and the call is retained by the hop until handled: exactly one
   * resolve/reject per call, identical refusals and shape/size rules. The
   * trusted runtime's heavy work still runs on its OWN owner queue; its
   * completion is already main-queue.
   */
  private func handleOnMain(
    _ call: CAPPluginCall, _ handler: @escaping (_ admitted: Bool) -> Void
  ) {
    // Strong self for this one short-lived main-queue block: the call MUST
    // receive exactly one completion even in the extreme case, and the
    // plugin's own lifetime is the bridge's (app-lifetime) — no cycle, the
    // block releases as soon as it runs.
    DispatchQueue.main.async {
      handler(self.senderOriginAdmittedOnMain())
    }
  }

  /**
   * The main frame's actual URL, compared against the app-origin allowlist
   * (defense in depth; the message guard is the real frame/origin check) —
   * MAIN-QUEUE ONLY (WKWebView access). `webView` is the bridge's own web
   * view reference (via the concrete CapacitorBridge, whose members are
   * verified public in the pinned sources); nothing in the plugin call
   * payload can influence this check.
   */
  private func senderOriginAdmittedOnMain() -> Bool {
    dispatchPrecondition(condition: .onQueue(.main))
    guard let url = (bridge as? CapacitorBridge)?.webView?.url else { return false }
    return KeeCoAllowedOrigins.bundled().allows(url)
  }

  /** Static facts only — no paths, no secrets, no SQL, no capability claims.
   *  Native edge availability is a PROBE result (phase 3), never the mere
   *  existence of a store object; locked stays distinct from absent. The
   *  runtime facts come from the ACTUAL shared trusted engine through the
   *  same runtime provider the bridge request route uses: `identity`
   *  readiness is published only from a real sanitized account view. The
   *  sessions/model-catalog trusted entries now exist and are served over
   *  the shared native bridge (`__keecoNativeBridge.request`) — but
   *  Run/chat EXECUTION has no native implementation in this host, so the
   *  capability values below stay the honest `unsupported` (the bridge's
   *  own `host.describe` handshake reports the precise per-capability
   *  facts); no value here is inflated. */
  private func statusFacts() -> [String: Any] {
    guard let owner = runtimeProvider() else {
      return [
        "protocolVersion": Self.hostProtocolVersion,
        "platform": "ios",
        "admission": "unknown",
        "runtime": [
          "status": "unavailable",
          "reason": "host_not_bootstrapped"
        ],
        "native": [
          "sqlite": "unavailable",
          "secureStorage": "unavailable",
          "privateFiles": "unavailable"
        ],
        "capabilities": [
          "identity": "unavailable",
          "run": "unsupported",
          "chat": "unsupported",
          "model": "unsupported"
        ],
        "business": "unavailable"
      ]
    }
    let facts = owner.facts()
    var runtimeStatus: [String: Any] = [
      "status": facts.identityReady ? "ready" : "unavailable",
      "reason": facts.engineReason,
      "phase": facts.phase,
      // Documented shared trusted ABI version (string, "major.minor" per
      // TRUSTED-ABI.md — no invented numeric-major field).
      "abiVersion": facts.abiVersion
    ]
    if let failure = facts.bootstrapErrorCode {
      runtimeStatus["hostBootstrapError"] = failure
    }
    if let lifecycleFailure = facts.lifecycleFailureCode {
      runtimeStatus["lifecycleError"] = lifecycleFailure
    }
    var secureStorage = "unavailable"
    if facts.secureStorageAvailable {
      secureStorage = "available"
    } else if facts.secureStorageLocked {
      // A distinct honest fact: the Keychain exists but data protection is
      // currently unavailable — not "no Keychain".
      secureStorage = "locked"
    }
    return [
      "protocolVersion": Self.hostProtocolVersion,
      "platform": "ios",
      "admission": facts.admission,
      "runtime": runtimeStatus,
      "native": [
        "sqlite": facts.sqliteOpen ? "available" : "unavailable",
        "secureStorage": secureStorage,
        "privateFiles": facts.privateFilesAvailable ? "available" : "unavailable"
      ],
      // Honest capability boundary: local identity exists only when the
      // shared engine REALLY bootstrapped the default account; Run and chat
      // execution have no native implementation in this host and stay
      // `unsupported` — never faked, and foreground admission alone never
      // flips any of them. (The model SETTINGS/catalog trusted entries and
      // the sessions slice exist and travel the separate
      // `__keecoNativeBridge` surface, whose own handshake reports the
      // precise facts; this coarse status vocabulary is unchanged.)
      "capabilities": [
        "identity": facts.identityReady ? "available" : "unavailable",
        "run": "unsupported",
        "chat": "unsupported",
        "model": "unsupported"
      ],
      "business": "unavailable"
    ]
  }
}
