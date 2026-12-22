import CryptoKit
import Foundation
import JavaScriptCore
import Security
import UIKit

/**
 * The actual-shared-ABI trusted engine adapter for iOS (phase 4A,
 * 2026-10-22; ABI pinned in apps/mobile/TRUSTED-ABI.md).
 *
 * This is the NEW JavaScriptCore-side seam over the SHARED trusted bundle
 * — deliberately parallel to the phase-3 `KeeTrustedEngine` (the candidate
 * `keecoNative` ABI, which stays untouched until production rewiring). It
 * edits, wraps and forks NO shared logic: the closed artifact it evaluates
 * is produced by the iOS-owned prepare step
 *
 *   node apps/mobile/ios/App/TrustedCarrier/build-carrier.mjs
 *
 * which bundles the SHARED `host/trusted-entries.ts` (the real
 * `keecoTrusted` bundle), the shared reference host (`adoptTrustedBundle`,
 * with the shared validators, the serialized call+lifecycle chain, bounded
 * admission and the deadline contract) and a tiny carrier that only adapts
 * the reference host's Promise surface to JSC-callable native blocks.
 *
 * Thread discipline: EVERYTHING JavaScript-side — context, carrier calls,
 * facility blocks, promise microtask drains, timer handler calls — runs on
 * ONE dedicated serial queue owned here. Native blocks invoked from JS run
 * on that queue (asserted with dispatchPrecondition) and NEVER block it:
 * completions cross to the caller as exactly-one dispatch to the main
 * queue. There is no spin loop, no semaphore, no queue.sync on the JS path
 * — promise outcomes arrive as REAL JSC microtask drains that call the
 * native lifecycle/settled blocks.
 *
 * Correlation: the native invoke token is an OPAQUE request correlation
 * minted here. The shared host remains the ONLY callId authority — native
 * never predicts or mirrors the shared mint counter; the engine callId is
 * learned from the actual settlement envelope (surfaced on the completion
 * for auditing) and carries no cross-check dependency.
 *
 * Cancellation is native-local delivery suppression BY TOKEN: a call still
 * queued natively is skipped before submission; a running call's outcome is
 * honestly unknown (its completion reports `trusted_cancelled`; committed
 * database work is never claimed undone). No engine-level cancel is
 * claimed — the shared host exposes no pending-call handle across this
 * seam.
 *
 * Facilities (the engine's whole world, injected at initialize; ABI 1
 * only): exclusive SQLite with EXACTLY the shared `{read, rows, changes}`
 * execute shape (a native failure crosses to JS as a fixed-message
 * exception thrown into the calling context — never an `{ok:false}` value);
 * a throwing close so a failed release stays retryable; CryptoKit SHA-256
 * over bytes produced by the realm's SHARED encoder (WHATWG semantics);
 * SecRandom CSPRNG (in-place same-object fill, WebCrypto's 65536-byte
 * bound, fixed redacted failure, no fallback); and an injectable
 * epoch-milliseconds clock (identity expiry is native-controlled).
 *
 * Raw-resource ownership is honest end to end: a close only reports
 * success after the raw SQLite binding is ACTUALLY released — if the
 * shared engine resolves its close while the raw binding is still open
 * (possible after a failed-initialize retained binding), native completes
 * the release itself, and a failed raw release keeps the handle open,
 * reports failure and stays retryable. Teardown attempts the raw release
 * best-effort after flushing waiters.
 */
public final class KeeTrustedAbiEngine {
  private let todoReminders = KeeTodoReminders()
  // MARK: - Public vocabulary (sanitized; no paths, SQL, secrets or tokens)

  /** One invoke settlement, decoded from the envelope JSON. */
  public struct Settlement {
    /** The shared engine's actual callId (from the settlement envelope);
     *  a native token on host-side synthetic refusals. */
    public let callId: String
    /** JSON text of the result on success ("null", scalars, objects). */
    public let resultJSON: String?
    public let failureCode: String?
    public let failureDetail: String?
    public var isFailure: Bool { failureCode != nil }
  }

  /** One redacted lifecycle failure (initialize/suspend/resume/drain/close). */
  public struct LifecycleFailure: Error {
    public let code: String
    public let detail: String
  }

  public enum Adoption {
    case adopted
    case refused(code: String, reason: String)
  }

  /** Native-side phase (the ENGINE's own state is queried via `state`). */
  public enum Phase: String {
    case unadopted
    case adopted
    case closed
    case tornDown
  }

  /** Settlement envelope byte bound: the shared 256 KiB bound plus a fixed
   *  1 KiB allowance for the native-bridge completion wrapper (phase 4C2),
   *  which carries a shared bridge response envelope — itself bounded to
   *  256 KiB by the shared dispatcher — as the completion's `result`. The
   *  INPUT payload bound below keeps the exact shared 256 KiB envelope
   *  parity; only the answer path carries the bounded wrapper overhead. */
  private static let maxEnvelopeBytes = 256 * 1024 + 1024
  /** Input payload byte bound, enforced BEFORE queueing. */
  private static let maxPayloadBytes = 256 * 1024
  /** Native admission bound over accepted-undelivered invokes (shared 64). */
  private static let maxInFlight = 64
  /** Native bound over concurrent lifecycle operations: the slot count
   *  reserved BEFORE dispatch (queued + waiting, not just waiters). */
  private static let maxLifecycleWaiters = 64
  /** Default native lifecycle deadline (ms): a lifecycle promise that never
   *  resolves completes outcome-unknown — it never claims success/close.
   *  Configurable at init as a bounded test seam; the deadline counts
   *  native queue time too. (Public so it can serve as the init default.) */
  public static let defaultLifecycleDeadlineMs: Double = 120_000
  /** Upper bound a caller-supplied lifecycle deadline may take (ms) before
   *  it safely falls back to the production default: the deadline feeds
   *  DispatchTime arithmetic, so unbounded values must never reach it. */
  private static let maxLifecycleDeadlineMs: Double = 3_600_000
  /** Native deadline clamp for invokes (defense in depth; the shared host
   *  validates the value again). */
  private static let maxInvokeDeadlineMs = 3_600_000

  /** The shared ABI's closed failure-code vocabulary (native mirror). */
  private static let closedCodes: Set<String> = [
    "trusted_entry_failed", "trusted_entry_unknown", "trusted_entry_conflicting",
    "trusted_payload_invalid", "trusted_not_initialized", "trusted_already_closed",
    "trusted_admission_suspended", "trusted_facility_invalid", "trusted_state_invalid",
    "trusted_host_invalid", "trusted_abi_incompatible", "trusted_bundle_invalid",
    "trusted_cancelled", "trusted_call_overflow",
  ]

  public let sqlite: KeeTrustedSqliteEdge
  public let queue: DispatchQueue
  /** Per-instance marker tagging the owner queue (see the init doc). */
  private let queueKey = DispatchSpecificKey<UInt8>()
  public private(set) var adoption: Adoption

  /**
   * Native context for the carrier's reserved `native.bridge` entry (phase
   * 4C2). Set by the OWNING runtime before any bridge dispatch; read on the
   * engine queue when the carrier serves one bridge envelope. The provider
   * returns a fixed-shape JSON string
   * (`{"admissible":<bool>,"capabilities":{<contract name>:<bool>}}`)
   * derived from the runtime's NONBLOCKING facts snapshot — it must never
   * hop queues or block. Nil (unset) is the honest degraded state: the
   * carrier serves only the dispatcher's built-in handshake and no domain
   * handler. Nothing else in this engine interprets the value.
   */
  public var bridgeContextProvider: (() -> String)?
  /** Fixed failure signal only; never receives error text or credentials. */
  public var asyncFailureHandler: (() -> Void)?
  private var asyncFailed = false

  /** Numeric exception counter only; raw exception text is never retained. */
  public private(set) var exceptionCount: Int

  private let clock: () -> Double
  /** Injectable MONOTONIC clock (ms) for deadline arithmetic — distinct
   *  from the identity epoch `clock`. Defaults to dispatch uptime. */
  private let monotonic: () -> Double
  /** Native lifecycle deadline in ms (queue time included). */
  private let lifecycleDeadline: Double
  private var context: JSContext?
  private var carrier: JSValue?
  private var facilities: JSValue?
  private var privateFiles: KeeTrustedFiles?
  private let socketTrustAnchor: Data?
  private let device = KeeDeviceFacilities()
  private lazy var appUpdate = KeeAppUpdate(queue: queue) { url in
    guard !Task.isCancelled, UIApplication.shared.applicationState == .active else { return false }
    return await UIApplication.shared.open(url)
  }
  private var sockets: KeeTrustedSocket?
  private var network: KeeTrustedNetwork?
  private let networkConfiguration: URLSessionConfiguration
  private var peers: KeePeerTls?
  private let peerNamespace: String
  private var sharedEncoder: JSValue?
  private var strictEquals: JSValue?
  private var makeUint8FromList: JSValue?
  private var makeUint8Subview: JSValue?
  private var makeUint8Length: JSValue?
  private var makeStringFromCodeUnits: JSValue?
  private var cryptoFacility: JSValue?
  private var secretsFacility: JSValue?
  private var phaseStorage: Phase
  private var initializeAttempted = false

  /** Native call-record phase (under `stateLock`): queued (admitted, native
   *  block not started) → running (submitted to JS) → terminal (removed).
   *  `cancelledWhileQueued` is a terminal mark the queued block consumes to
   *  skip ALL JS/SQL and deliver the cancellation itself — exactly once. */
  private enum CallPhase {
    case queued
    case running
    case cancelledWhileQueued
  }

  // Queue-confined waiter tables (touched ONLY on `queue`; waiters run on
  // the queue and retain the engine until delivery — the retention cycle is
  // broken at delivery, timeout or teardown, so every accepted completion
  // fires exactly once even if the caller drops the engine).
  private var invokeWaiters: [String: (Settlement) -> Void] = [:]
  private var lifecycleWaiters: [String: (Result<Void, LifecycleFailure>) -> Void] = [:]
  /** Lifecycle deadline timers, stored under `stateLock` (the entry is
   *  written at submission time on the caller thread); the work items
   *  themselves hop to the engine queue. */
  private var lifecycleTimers: [String: DispatchWorkItem] = [:]
  private var unexpectedDeliveryCount = 0

  // Caller-thread state under `stateLock`: token minting, invoke admission
  // (call records), lifecycle slot reservations (made BEFORE dispatch) and
  // the minted-count fact for honest cancel reporting. The queue-confined
  // waiter tables above are NEVER read here.
  private let stateLock = NSLock()
  private var tokenCounter = 0
  private var callRecords: [String: CallPhase] = [:]
  private var lifecycleSlots: Set<String> = []

  // Queue-confined native timer store (deadline contract of the shared
  // host). Double handles: JS numbers are doubles, so no Int32 wrap trap.
  private let timerQueue = DispatchQueue(label: "co.keeco.trusted-abi.timers", qos: .userInitiated)
  private var timers: [Double: DispatchWorkItem] = [:]
  private var timerCounter: Int64 = 0

  // MARK: - Init (adoption happens here, fail-closed)

  /**
   * Optional native credential vault (phase 4C3B) behind the engine's
   * `secrets` facility. When present, the private trusted JSC gets the
   * synchronous native `secrets.seal`/`secrets.open` blocks (strings only,
   * bounded BEFORE any parse or crypto work); when nil — the default, kept
   * by the standalone conformance fixtures — the facility is absent and the
   * shared host refuses api keys honestly. The vault object itself never
   * crosses into JS; master keys stay native.
   */
  private let nativeVault: KeeCredentialVault?

  /**
   * - Parameters:
   *   - queue: optional INJECTED owner queue (e.g. a runtime's single serial
   *     queue shared by JSC, SQLite and native edges). Nil (the default)
   *     creates the engine's own `co.keeco.trusted-abi` queue, so standalone
   *     conformance tests are unchanged. Queue identity is tracked through a
   *     PER-INSTANCE `DispatchSpecificKey` (never a shared global marker):
   *     adopting while already ON the injected queue runs `adoptLocked`
   *     inline — a same-queue `queue.sync` there would deadlock.
   *   - nativeVault: optional credential vault (see the stored property's
   *     doc). Default nil keeps the facility absent.
   */
  public init(
    carrierSource: String,
    patchSource: String? = nil,
    sqlite: KeeTrustedSqliteEdge,
    nativeVault: KeeCredentialVault? = nil,
    peerNamespace: String = "co.keeco.mobile.peer",
    networkConfiguration: URLSessionConfiguration = .ephemeral,
    socketTrustAnchor: Data? = nil,
    queue injectedQueue: DispatchQueue? = nil,
    clock: @escaping () -> Double,
    monotonicClock: (() -> Double)? = nil,
    lifecycleDeadlineMs: Double = KeeTrustedAbiEngine.defaultLifecycleDeadlineMs
  ) {
    self.sqlite = sqlite
    self.nativeVault = nativeVault
    #if KEECO_ISOLATED_ACCEPTANCE
    self.peerNamespace = "native-tests." + peerNamespace
    #else
    self.peerNamespace = peerNamespace
    #endif
    self.networkConfiguration = networkConfiguration
    self.socketTrustAnchor = socketTrustAnchor
    self.clock = clock
    self.monotonic = monotonicClock ?? { Double(DispatchTime.now().uptimeNanoseconds) / 1_000_000 }
    // Bounded seam, no crashing preconditions: only FINITE POSITIVE values
    // up to the documented maximum are honored; NaN, infinity, nonpositive
    // or too-large values safely use the production default (the value
    // feeds DispatchTime arithmetic, so it must be bounded before use).
    self.lifecycleDeadline =
      lifecycleDeadlineMs.isFinite
      && lifecycleDeadlineMs > 0
      && lifecycleDeadlineMs <= Self.maxLifecycleDeadlineMs
      ? lifecycleDeadlineMs : Self.defaultLifecycleDeadlineMs
    queue = injectedQueue ?? DispatchQueue(label: "co.keeco.trusted-abi", qos: .userInitiated)
    // Per-instance queue identity: setSpecific is idempotent per key, and
    // distinct instances each use their own key, so several engines on one
    // shared queue coexist without cross-talk.
    queue.setSpecific(key: queueKey, value: 1)
    adoption = .refused(code: "engine_unavailable", reason: "no JavaScriptCore context")
    exceptionCount = 0
    phaseStorage = .unadopted
    if DispatchQueue.getSpecific(key: queueKey) != nil {
      // Already ON the owner queue: run adoption inline (a same-queue
      // queue.sync would deadlock on the serial queue).
      adoption = adoptLocked(carrierSource: carrierSource, patchSource: patchSource)
    } else {
      adoption = queue.sync {
        self.adoptLocked(carrierSource: carrierSource, patchSource: patchSource)
      }
    }
  }

  private static func containsScript(_ source: String) -> Bool {
    let spaces = CharacterSet.whitespacesAndNewlines
    return source.unicodeScalars.contains { !spaces.contains($0) }
  }

  /** Loads the generated carrier artifact from a bundle. Nil when absent. */
  public static func carrierSource(
    bundle: Bundle = .main,
    resource: String = "keeco-trusted-carrier"
  ) -> String? {
    guard
      let url = bundle.url(forResource: resource, withExtension: "js"),
      let source = try? String(contentsOf: url, encoding: .utf8),
      containsScript(source)
    else { return nil }
    return source
  }

  private func adoptLocked(carrierSource: String, patchSource: String?) -> Adoption {
    guard Self.containsScript(carrierSource) else {
      return .refused(code: "carrier_absent", reason: "the carrier artifact is empty")
    }
    guard let context = JSContext() else {
      return .refused(code: "engine_unavailable", reason: "no JavaScriptCore context")
    }
    // The DEFAULT handler assigns context.exception; a replacement must
    // preserve that itself or later exception checks prove nothing. We
    // replicate the assignment and additionally count failures (bounded,
    // numeric — raw exception text can quote bundle internals and is never
    // retained).
    context.exceptionHandler = { [weak self] jsContext, exception in
      jsContext?.exception = exception
      self?.recordExceptionLocked()
    }
    context.evaluateScript(carrierSource)
    if context.exception != nil {
      context.exception = nil
      return .refused(code: "engine_failure", reason: "the carrier artifact threw during evaluation")
    }
    guard let carrier = context.globalObject.forProperty("keecoCarrier"), carrier.isObject else {
      return .refused(code: "carrier_absent", reason: "the carrier global was not assigned")
    }
    // Fixture injection (conformance tests ONLY; production passes nil): a
    // fixed patch script evaluated between the artifact and adopt, so tests
    // can expose conditions the real bundle cannot express (a bundle whose
    // engine never settles one fixture entry, malformed ABI advertisements,
    // a half-conforming engine surface). Nothing dynamic: the string is
    // test-authored, and an exception refuses adoption outright.
    if let patchSource, !patchSource.isEmpty {
      context.evaluateScript(patchSource)
      if context.exception != nil {
        context.exception = nil
        return .refused(
          code: "engine_failure", reason: "the fixture patch threw during evaluation")
      }
    }
    // Fixed helper strings in this file — the only non-artifact evaluations
    // this adapter ever performs (no dynamic content crosses them).
    guard
      let encoder = context.evaluateScript("new TextEncoder()"),
      encoder.isObject, context.exception == nil
    else {
      context.exception = nil
      return .refused(
        code: "engine_failure",
        reason: "the shared UTF-8 encoder was not installed by the bundle"
      )
    }
    guard
      let equals = context.evaluateScript("(function (a, b) { return a === b; })"),
      equals.isObject, context.exception == nil
    else {
      context.exception = nil
      return .refused(code: "engine_failure", reason: "fixed helper evaluation failed")
    }
    guard
      let fromList = context.evaluateScript("(function (bytes) { return new Uint8Array(bytes); })"),
      fromList.isObject, context.exception == nil
    else {
      context.exception = nil
      return .refused(code: "engine_failure", reason: "fixed helper evaluation failed")
    }
    guard
      let subview = context.evaluateScript(
        "(function (bytes, cut) { return new Uint8Array(bytes).subarray(cut); })"),
      subview.isObject, context.exception == nil
    else {
      context.exception = nil
      return .refused(code: "engine_failure", reason: "fixed helper evaluation failed")
    }
    guard
      let makeLength = context.evaluateScript("(function (n) { return new Uint8Array(n); })"),
      makeLength.isObject, context.exception == nil
    else {
      context.exception = nil
      return .refused(code: "engine_failure", reason: "fixed helper evaluation failed")
    }
    // Lone-surrogate strings cannot be written as Swift literals (a lone
    // surrogate is not a valid Unicode scalar), so verification probes build
    // them from UTF-16 code units inside the realm.
    guard
      let fromUnits = context.evaluateScript(
        "(function (units) { return String.fromCharCode.apply(null, units); })"),
      fromUnits.isObject, context.exception == nil
    else {
      context.exception = nil
      return .refused(code: "engine_failure", reason: "fixed helper evaluation failed")
    }

    // Native seam object → carrier.adopt (shared ABI checks run inside).
    let edges = JSValue(newObjectIn: context)
    edges?.setObject(
      nativeSetTimeoutBlock(in: context), forKeyedSubscript: "setTimeout" as NSString)
    edges?.setObject(
      nativeClearTimeoutBlock(in: context), forKeyedSubscript: "clearTimeout" as NSString)
    edges?.setObject(nativeSettledBlock(in: context), forKeyedSubscript: "settled" as NSString)
    edges?.setObject(nativeLifecycleBlock(in: context), forKeyedSubscript: "lifecycle" as NSString)
    edges?.setObject(
      nativeBridgeContextBlock(in: context), forKeyedSubscript: "bridgeContext" as NSString)
    let update: @convention(block) (String) -> String? = { [weak self] action in
      self?.appUpdate.call(action)
    }
    edges?.setObject(update, forKeyedSubscript: "appUpdate" as NSString)
    edges?.setObject(
      nativeMonotonicBlock(in: context), forKeyedSubscript: "monotonic" as NSString)
    guard let edges, let adoptResult = carrier.invokeMethod("adopt", withArguments: [edges]),
      context.exception == nil
    else {
      context.exception = nil
      return .refused(code: "engine_failure", reason: "the carrier adopt call failed")
    }
    if adoptResult.forProperty("ok")?.toBool() == true {
      self.context = context
      self.carrier = carrier
      self.sharedEncoder = encoder
      self.strictEquals = equals
      self.makeUint8FromList = fromList
      self.makeUint8Subview = subview
      self.makeUint8Length = makeLength
      self.makeStringFromCodeUnits = fromUnits
      self.facilities = buildFacilities(in: context)
      phaseStorage = .adopted
      return .adopted
    }
    // The carrier only ever emits fixed refusal strings from a closed
    // vocabulary (no raw error text); native bounds them defensively.
    let code = Self.sanitizeCode(adoptResult.forProperty("code")?.toString())
    let reason = Self.sanitizeDetail(adoptResult.forProperty("reason")?.toString())
    return .refused(code: code, reason: reason)
  }

  // MARK: - Lifecycle (completions on the main queue, exactly once)

  /**
   * `engine.initialize(payload)` with native facilities. Once per engine
   * (the ABI's own once-only rule); a second native attempt is refused
   * locally with a fixed failure. The completion fires only when the
   * initialize PROMISE actually resolves (or the native lifecycle deadline
   * elapses, honestly outcome-unknown) — no readiness is claimed earlier.
   */
  public func initialize(
    sessionTtlMs: Int64 = 43_200_000,
    rememberMeTtlMs: Int64 = 2_592_000_000,
    completion: @escaping (Result<Void, LifecycleFailure>) -> Void
  ) {
    guard
      sessionTtlMs > 0, sessionTtlMs <= 9_007_199_254_740_991,
      rememberMeTtlMs >= sessionTtlMs, rememberMeTtlMs <= 9_007_199_254_740_991
    else {
      DispatchQueue.main.async {
        completion(
          .failure(
            LifecycleFailure(
              code: "trusted_facility_invalid",
              detail: "settings must be positive integer TTLs with rememberMe >= session")))
      }
      return
    }
    submitLifecycle("initialize", finalize: nil, completion: completion) {
      [weak self] carrier, context, token in
      guard let self, let facilities = self.facilities,
        let payload = JSValue(newObjectIn: context),
        let settings = JSValue(newObjectIn: context)
      else { return false }
      payload.setObject(facilities, forKeyedSubscript: "facilities" as NSString)
      settings.setValue(Double(sessionTtlMs), forProperty: "sessionTtlMs")
      settings.setValue(Double(rememberMeTtlMs), forProperty: "rememberMeTtlMs")
      payload.setObject(settings, forKeyedSubscript: "settings" as NSString)
      // The UNWRAPPED payload object crosses; a Swift Optional never boxes
      // into the JS arguments. A construction failure returns false, which
      // runs the shared refusal-completion path in submitLifecycle.
      _ = carrier.invokeMethod("initialize", withArguments: [token, payload])
      return true
    }
  }

  public func suspend(completion: @escaping (Result<Void, LifecycleFailure>) -> Void) {
    submitLifecycle("suspend", finalize: nil, completion: completion) {
      carrier, context, token in
      _ = carrier.invokeMethod("suspend", withArguments: [token])
      return true
    }
  }

  public func resume(completion: @escaping (Result<Void, LifecycleFailure>) -> Void) {
    submitLifecycle("resume", finalize: nil, completion: completion) {
      carrier, context, token in
      _ = carrier.invokeMethod("resume", withArguments: [token])
      return true
    }
  }

  public func drain(completion: @escaping (Result<Void, LifecycleFailure>) -> Void) {
    submitLifecycle("drain", finalize: nil, completion: completion) {
      carrier, context, token in
      _ = carrier.invokeMethod("drain", withArguments: [token])
      return true
    }
  }

  /**
   * `engine.close()` through the shared host's serialized chain. Success is
   * claimed ONLY after the raw SQLite binding is ACTUALLY released: if the
   * shared engine resolves close while the raw binding is still open (the
   * failed-initialize retained-binding path), native completes the release
   * itself through the same edge; a raw release failure reports failure,
   * keeps the handle open and stays retryable. The native phase flips to
   * `closed` on the engine queue BEFORE the completion crosses to main.
   */
  public func close(completion: @escaping (Result<Void, LifecycleFailure>) -> Void) {
    queue.async {
      guard self.asyncFailed else { self.closeShared(completion: completion); return }
      do {
        self.network?.close(); self.sockets?.close(); self.peers?.close()
        try self.privateFiles?.close(); self.privateFiles = nil
        if !self.sqlite.isClosed { try self.sqlite.close() }
        self.phaseStorage = .closed
        DispatchQueue.main.async { completion(.success(())) }
      } catch {
        DispatchQueue.main.async { completion(.failure(LifecycleFailure(code: "trusted_facility_invalid", detail: "native resources remain owned; retry close"))) }
      }
    }
  }

  private func closeShared(completion: @escaping (Result<Void, LifecycleFailure>) -> Void) {
    submitLifecycle(
      "close",
      finalize: { engine, result in
        guard case .success = result else { return result }
        if !engine.sqlite.isClosed {
          do {
            try engine.sqlite.close() // real raw release, retryable on failure
          } catch {
            return .failure(
              LifecycleFailure(
                code: "trusted_facility_invalid",
                detail: "the native resource release failed; the handle is retained and close may be retried"))
          }
        }
        engine.phaseStorage = .closed
        return .success(())
      },
      completion: completion
    ) { carrier, context, token in
      _ = carrier.invokeMethod("close", withArguments: [token])
      return true
    }
  }

  /**
   * Shared lifecycle plumbing. ADMISSION (the lifecycle slot) is reserved
   * under `stateLock` on the CALLER thread, BEFORE any `queue.async`: the
   * bound therefore covers queued-but-not-yet-running operations too, so a
   * blocked engine queue can never accumulate unbounded native blocks. The
   * deadline is an absolute monotonic due date captured here as well —
   * native queue waiting consumes the budget. `submit` runs ON the engine
   * queue, must return false when it refused to register (native then
   * delivers the refusal itself), and otherwise invokes the carrier method
   * AFTER the waiter and its native deadline timer are registered (the
   * promise may settle inside the very same JSC microtask drain). Waiters
   * (and `finalize`) run on the engine queue and retain the engine until
   * delivery. The queue block captures self STRONGLY: an accepted lifecycle
   * operation always completes, even if the caller releases the engine
   * meanwhile. Every terminal path releases the reserved slot exactly once
   * (the waiter body is the single delivery funnel; early refusals release
   * it themselves).
   */
  private func submitLifecycle(
    _ method: String,
    finalize: ((KeeTrustedAbiEngine, Result<Void, LifecycleFailure>) -> Result<Void, LifecycleFailure>)?,
    completion: @escaping (Result<Void, LifecycleFailure>) -> Void,
    submit: @escaping (JSValue, JSContext, String) -> Bool
  ) {
    stateLock.lock()
    tokenCounter += 1
    let token = "native-\(tokenCounter)"
    let dueAt = monotonic() + lifecycleDeadline
    let admitted = lifecycleSlots.count < Self.maxLifecycleWaiters
    if admitted { lifecycleSlots.insert(token) }
    stateLock.unlock()
    guard admitted else {
      DispatchQueue.main.async {
        completion(
          .failure(
            LifecycleFailure(
              code: "trusted_call_overflow",
              detail: "too many concurrent lifecycle operations are pending")))
      }
      return
    }
    scheduleLifecycleDeadline(token: token, dueAt: dueAt)
    queue.async { [self] in
      // Strong self by design (see doc comment). Every early exit funnels
      // through refuseEarly: the reserved slot and its timer are released
      // exactly once and the fixed refusal crosses on main.
      func refuseEarly(_ failure: LifecycleFailure) {
        takeLifecycleTimer(token)?.cancel()
        stateLock.lock()
        lifecycleSlots.remove(token)
        stateLock.unlock()
        DispatchQueue.main.async { completion(.failure(failure)) }
      }
      guard phaseStorage == .adopted || (method == "close" && phaseStorage == .closed),
        let carrier = self.carrier, let context = self.context
      else {
        return refuseEarly(
          LifecycleFailure(
            code: "trusted_abi_incompatible", detail: "the trusted engine was not adopted"))
      }
      if method == "initialize" {
        guard !initializeAttempted else {
          return refuseEarly(
            LifecycleFailure(
              code: "trusted_facility_invalid",
              detail: "initialize runs once per engine instance"))
        }
        initializeAttempted = true
      }
      // Deadline consumed by native queue wait: refuse WITHOUT touching JS
      // or SQL — the honest outcome-unknown refusal, never a claimed
      // close/stop.
      if monotonic() >= dueAt {
        return refuseEarly(
          LifecycleFailure(
            code: "trusted_entry_failed",
            detail: "the lifecycle outcome is unknown; the native deadline elapsed"))
      }
      let engine = self
      lifecycleWaiters[token] = { result in
        engine.takeLifecycleTimer(token)?.cancel()
        let final = finalize?(engine, result) ?? result
        engine.stateLock.lock()
        engine.lifecycleSlots.remove(token)
        engine.stateLock.unlock()
        DispatchQueue.main.async { completion(final) }
      }
      let registered = submit(carrier, context, token)
      let registrationFailure = LifecycleFailure(
        code: "trusted_entry_failed",
        detail: "the lifecycle call failed before its promise settled")
      if !registered || context.exception != nil {
        context.exception = nil
        takeLifecycleTimer(token)?.cancel()
        if let waiter = lifecycleWaiters.removeValue(forKey: token) {
          waiter(.failure(registrationFailure)) // the waiter releases slot+timer
        } else {
          // Terminal-ownership gate: the waiter body releases the reserved
          // slot when it delivers, so a synchronous JSC settlement inside
          // `submit` (microtask drain at the API boundary) may already have
          // consumed this operation's single callback. Only a path that
          // STILL owns the slot may deliver — never a second callback.
          stateLock.lock()
          let ownsTerminal = lifecycleSlots.remove(token) != nil
          stateLock.unlock()
          if ownsTerminal {
            DispatchQueue.main.async { completion(.failure(registrationFailure)) }
          }
        }
      }
    }
  }

  /** Removes (and returns) one lifecycle deadline timer under stateLock. */
  private func takeLifecycleTimer(_ token: String) -> DispatchWorkItem? {
    stateLock.lock()
    defer { stateLock.unlock() }
    return lifecycleTimers.removeValue(forKey: token)
  }

  /**
   * Native lifecycle deadline: resolves outcome-unknown, never success. The
   * ABSOLUTE due date counts native queue time; the timer entry is stored
   * under stateLock because it is scheduled from the caller thread before
   * dispatch. The work item itself hops to the engine queue, where the
   * waiter table lives.
   */
  private func scheduleLifecycleDeadline(token: String, dueAt: Double) {
    let work = DispatchWorkItem { [weak self] in
      guard let self else { return }
      self.queue.async {
        guard let waiter = self.lifecycleWaiters.removeValue(forKey: token) else {
          _ = self.takeLifecycleTimer(token) // stale entry; slot already released
          return
        }
        waiter(
          .failure(
            LifecycleFailure(
              code: "trusted_entry_failed",
              detail: "the lifecycle outcome is unknown; the native deadline elapsed")))
      }
    }
    stateLock.lock()
    lifecycleTimers[token] = work
    stateLock.unlock()
    let delayMs = max(0, dueAt - monotonic())
    timerQueue.asyncAfter(deadline: .now() + delayMs / 1000.0, execute: work)
  }

  // MARK: - Invocations (completions on the main queue, exactly once)

  /**
   * Queues one entry invocation through the shared host. Returns the native
   * correlation token synchronously; the completion receives the VALIDATED
   * settlement — delivered exactly once, either from the engine (through
   * the shared validator) or as an honest typed host refusal (native
   * bounds, deadline abandon — native queue wait included —, cancellation,
   * teardown). Native bounds (deadline sanity, payload size, admission
   * count) are enforced BEFORE queueing so nothing unbounded is dispatched.
   */
  @discardableResult
  public func invoke(
    _ entry: String,
    payloadJSON: String?,
    deadlineMs: Int = 15_000,
    completion: @escaping (Settlement) -> Void
  ) -> String {
    // Caller-thread validation and admission — nothing queued before these.
    guard deadlineMs > 0, deadlineMs <= Self.maxInvokeDeadlineMs else {
      let token = mintToken()
      DispatchQueue.main.async {
        completion(
          Settlement(
            callId: token, resultJSON: nil, failureCode: "trusted_host_invalid",
            failureDetail: "deadlineMs must be a positive number of milliseconds"))
      }
      return token
    }
    if let payloadJSON, payloadJSON.utf8.count > Self.maxPayloadBytes {
      let token = mintToken()
      DispatchQueue.main.async {
        completion(
          Settlement(
            callId: token, resultJSON: nil, failureCode: "trusted_payload_invalid",
            failureDetail: "the invocation payload exceeds the host byte bound"))
      }
      return token
    }
    let token = mintToken()
    // The deadline is an ABSOLUTE monotonic due date captured at PUBLIC
    // submission: native queue waiting consumes the budget, never resets it.
    let dueAt = monotonic() + Double(deadlineMs)
    stateLock.lock()
    let admitted = callRecords.count < Self.maxInFlight
    if admitted { callRecords[token] = .queued }
    stateLock.unlock()
    guard admitted else {
      DispatchQueue.main.async {
        completion(
          Settlement(
            callId: token, resultJSON: nil, failureCode: "trusted_call_overflow",
            failureDetail: "too many concurrent trusted calls are pending"))
      }
      return token
    }
    queue.async { [self] in
      // Strong self by design: an accepted call always completes.
      // Atomic phase mark BEFORE any JS/SQL: a cancel that won the race
      // while this call was still queued natively skips submission ENTIRELY
      // (zero JS, zero SQL) and delivers the cancellation here — exactly
      // once. The transition is linearized under stateLock against cancel.
      stateLock.lock()
      switch callRecords[token] {
      case .cancelledWhileQueued:
        callRecords.removeValue(forKey: token)
        stateLock.unlock()
        DispatchQueue.main.async { completion(Self.cancelledSettlement(callId: token)) }
        return
      case .queued:
        callRecords[token] = .running
        stateLock.unlock()
      default:
        // Terminal elsewhere (e.g. the teardown flush); that path owns the
        // single delivery — this block must not deliver a second one.
        stateLock.unlock()
        return
      }
      // Deadline consumed by native queue wait: refuse WITHOUT invoking JS
      // or touching SQL, using the shared host's own fixed deadline detail.
      let remainingMs = dueAt - monotonic()
      if remainingMs <= 0 {
        stateLock.lock()
        callRecords.removeValue(forKey: token)
        stateLock.unlock()
        DispatchQueue.main.async {
          completion(
            Settlement(
              callId: token, resultJSON: nil, failureCode: "trusted_entry_failed",
              failureDetail: "the host deadline elapsed before the engine settled"))
        }
        return
      }
      guard !self.asyncFailed, let carrier = self.carrier, let context = self.context else {
        stateLock.lock()
        callRecords.removeValue(forKey: token)
        stateLock.unlock()
        DispatchQueue.main.async {
          completion(
            Settlement(
              callId: token, resultJSON: nil, failureCode: "trusted_abi_incompatible",
              failureDetail: "the trusted engine was not adopted"))
        }
        return
      }
      // Register BEFORE the call: the settlement may arrive through the
      // microtask drain inside the carrier invoke itself. The waiter
      // retains the engine until delivery and closes the call record
      // (removal = terminal) — it is the single delivery funnel.
      let engine = self
      invokeWaiters[token] = { settlement in
        engine.stateLock.lock()
        engine.callRecords.removeValue(forKey: token)
        engine.stateLock.unlock()
        let bound = Self.validateTransferBinding(settlement, expectedCallId: settlement.callId, expectedEntry: entry)
        DispatchQueue.main.async { completion(bound) }
      }
      let payload = payloadJSON ?? ""
      // The REMAINING budget crosses to the shared host — never a fresh
      // full deadline for a call that already waited natively.
      let budgetMs = max(1, Int(remainingMs.rounded(.up)))
      _ = carrier.invokeMethod("invoke", withArguments: [entry, payload, token, budgetMs])
      if context.exception != nil {
        context.exception = nil
        completeInvokeRefusal(
          token: token,
          code: "trusted_entry_failed",
          detail: "the invocation could not be queued")
      }
    }
    return token
  }

  private static func cancelledSettlement(callId: String) -> Settlement {
    Settlement(
      callId: callId, resultJSON: nil, failureCode: "trusted_cancelled",
      failureDetail:
        "the trusted call was locally cancelled before settlement; committed work, if any, stands and the final outcome is unknown")
  }

  /**
   * Queue-confined synchronous refusal for a REGISTERED invoke (the carrier
   * call itself failed before a promise could settle): drop the waiter and
   * deliver exactly once. The waiter closes the call record (terminal); the
   * defensive else covers a record whose waiter is already gone.
   */
  private func completeInvokeRefusal(token: String, code: String, detail: String) {
    if let waiter = invokeWaiters.removeValue(forKey: token) {
      waiter(
        Settlement(
          callId: token, resultJSON: nil, failureCode: code, failureDetail: detail))
    } else {
      stateLock.lock()
      callRecords.removeValue(forKey: token)
      stateLock.unlock()
    }
  }

  /**
   * Native-local cancellation BY TOKEN, arbitrated ATOMICALLY under
   * stateLock at request time (the honest cancel this seam supports):
   * - still QUEUED natively → mark `cancelledWhileQueued`; the queued block
   *   then skips submission ENTIRELY (zero JS/SQL) and delivers
   *   `trusted_cancelled` itself — the ack claims no undone work;
   * - RUNNING → the ack and the suppression are decided ON the engine
   *   queue, serialized against settlement: whoever removes the waiter
   *   first owns the single outcome callback (a settlement that already
   *   delivered reports `already_settled` with the ORIGINAL outcome — a
   *   stale suppression mark can never exist);
   * - absent record → `already_settled` for a token this engine minted,
   *   `unknown` otherwise. Running work is never claimed undone; its late
   *   settlement is discarded (outcome-unknown honesty).
   */
  public func cancel(token: String, completion: @escaping (String) -> Void) {
    stateLock.lock()
    let minted = isMintedTokenLocked(token)
    let phase = callRecords[token]
    switch phase {
    case .queued, .cancelledWhileQueued:
      callRecords[token] = .cancelledWhileQueued
      stateLock.unlock()
      DispatchQueue.main.async { completion("cancelled") }
    case .running:
      stateLock.unlock()
      // Deterministic arbitration: observing .running only proves the
      // invoke's queue block STARTED and marked the call running; this
      // cancel block is serialized on the SAME queue behind that block, so
      // it runs only after the block finished — by then the waiter is
      // registered or the call already refused terminally. One outcome, one
      // callback.
      queue.async { [self] in
        if let waiter = invokeWaiters.removeValue(forKey: token) {
          stateLock.lock()
          callRecords.removeValue(forKey: token)
          stateLock.unlock()
          waiter(Self.cancelledSettlement(callId: token))
          DispatchQueue.main.async { completion("cancelled") }
        } else {
          DispatchQueue.main.async { completion("already_settled") }
        }
      }
    case nil:
      stateLock.unlock()
      let fact = minted ? "already_settled" : "unknown"
      DispatchQueue.main.async { completion(fact) }
    }
  }

  /** Engine state — the ENGINE's own vocabulary, queried sync on the queue. */
  public func state(completion: @escaping (String) -> Void) {
    queue.async {
      guard let carrier = self.carrier,
        let state = carrier.invokeMethod("state", withArguments: [])?.toString()
      else {
        DispatchQueue.main.async { completion("unadopted") }
        return
      }
      DispatchQueue.main.async { completion(String(state.prefix(32))) }
    }
  }

  /**
   * Explicit teardown: cancels every pending native timer, resolves every
   * pending waiter with honest outcome-unknown refusals, drops the context
   * and attempts the raw SQLite release best-effort (a failed release
   * leaves the binding open and honest — `sqlite.isClosed` says so). The
   * outcome of in-flight engine work is unknown after teardown. Idempotent.
   */
  public func teardown(completion: (() -> Void)? = nil) {
    queue.async {
      let invokeWaiters = self.invokeWaiters
      self.invokeWaiters = [:]
      // Each flushed waiter closes its call record (terminal) and delivers
      // the outcome-unknown refusal — one callback per call. Records of
      // invokes still QUEUED natively are deliberately kept: their own
      // queue blocks (which run after this teardown block) deliver the
      // carrier-nil refusal and remove them.
      for (token, waiter) in invokeWaiters {
        waiter(
          Settlement(
            callId: token, resultJSON: nil, failureCode: "trusted_entry_failed",
            failureDetail: "the engine was torn down before settlement; the call outcome is unknown"))
      }
      let lifecycleWaiters = self.lifecycleWaiters
      self.lifecycleWaiters = [:]
      // Deadline timers live under stateLock (written at submission time on
      // the caller thread); snapshot and clear them under the same lock.
      self.stateLock.lock()
      let lifecycleTimers = self.lifecycleTimers
      self.lifecycleTimers = [:]
      self.lifecycleSlots = []
      self.stateLock.unlock()
      for (_, work) in lifecycleTimers { work.cancel() }
      for (_, waiter) in lifecycleWaiters {
        waiter(
          .failure(
            LifecycleFailure(
              code: "trusted_entry_failed",
              detail: "the engine was torn down before the lifecycle outcome")))
      }
      let timers = self.timers
      self.timers = [:]
      for (_, work) in timers { work.cancel() }
      _ = self.device.call("close", "{}")
      self.appUpdate.close()
      self.peers?.close()
      self.peers = nil
      try? self.privateFiles?.close(); self.privateFiles = nil
      self.sockets?.close(); self.sockets = nil
      self.network?.close()
      self.network = nil
      self.carrier = nil
      self.facilities = nil
      self.sharedEncoder = nil
      self.strictEquals = nil
      self.makeUint8FromList = nil
      self.makeUint8Subview = nil
      self.makeUint8Length = nil
      self.makeStringFromCodeUnits = nil
      self.cryptoFacility = nil
      // 4C3B-R1: the retained secrets facility JSValue holds its JSContext
      // and the seal/open blocks (and thus the vault) exactly like the
      // crypto facility — release it on the owning queue BEFORE the context
      // drops, so no torn-down engine keeps the facility alive.
      self.secretsFacility = nil
      self.context = nil
      self.phaseStorage = .tornDown
      // Raw ownership: release the binding if it is somehow still open.
      if !self.sqlite.isClosed {
        try? self.sqlite.close()
      }
      DispatchQueue.main.async { completion?() }
    }
  }

  private func failAsyncLaneLocked() {
    guard !asyncFailed else { return }
    asyncFailed = true
    _ = device.call("close", "{}")
    appUpdate.close()
    network?.close(); sockets?.close(); peers?.close()
    let pending = invokeWaiters; invokeWaiters = [:]
    for (token, waiter) in pending {
      waiter(Settlement(callId: token, resultJSON: nil, failureCode: "trusted_entry_failed", failureDetail: "the async lane failed; execution outcome is unknown"))
    }
    let lifecycles = lifecycleWaiters; lifecycleWaiters = [:]
    stateLock.lock()
    let lifecycleDeadlines = lifecycleTimers; lifecycleTimers = [:]; lifecycleSlots = []
    stateLock.unlock()
    for (_, timer) in lifecycleDeadlines { timer.cancel() }
    for (_, waiter) in lifecycles {
      waiter(.failure(LifecycleFailure(code: "trusted_entry_failed", detail: "the async lane failed; lifecycle outcome is unknown")))
    }
    asyncFailureHandler?()
  }

  // MARK: - Facilities construction (non-throwing JS blocks over native edges)

  private func buildFacilities(in context: JSContext) -> JSValue {
    let facilities = JSValue(newObjectIn: context)
    facilities?.setObject("ios", forKeyedSubscript: "platform" as NSString)
    let sessionChanged: @convention(block) (Bool) -> Void = { preview in
      DispatchQueue.main.async {
        NotificationCenter.default.post(
          name: Notification.Name("KeeCoSessionChanged"), object: nil, userInfo: ["preview": preview])
      }
    }
    facilities?.setObject(sessionChanged, forKeyedSubscript: "sessionChanged" as NSString)
    let crypto = buildCryptoFacility(in: context)
    cryptoFacility = crypto // retained for the verification probes
    facilities?.setObject(crypto, forKeyedSubscript: "crypto" as NSString)
    facilities?.setObject(sqliteFacility(in: context), forKeyedSubscript: "sqlite" as NSString)
    facilities?.setObject(clockFacility(in: context), forKeyedSubscript: "clock" as NSString)
    if let vault = nativeVault {
      // Published ONLY with an injected vault (phase 4C3B); a nil vault
      // keeps the facility absent, and the shared host's initialize then
      // refuses api keys honestly — the unwired-fixture contract.
      let secrets = buildSecretsFacility(vault: vault, in: context)
      secretsFacility = secrets // retained for the verification probes
      facilities?.setObject(secrets, forKeyedSubscript: "secrets" as NSString)
    }
    let peer = JSValue(newObjectIn: context)!
    let peerCall: @convention(block) (String, String) -> String = { [weak self] operation, input in
      guard let self, self.context != nil else { return "{\"error\":{\"code\":\"peer_service_closed\",\"status\":503}}" }
      let peers = self.peers ?? KeePeerTls(namespace: self.peerNamespace, sockets: self.sockets)
      self.peers = peers
      let result = peers.call(operation, input)
      if operation == "close" { self.peers = nil }
      return result
    }
    peer.setObject(peerCall, forKeyedSubscript: "call" as NSString)
    facilities?.setObject(peer, forKeyedSubscript: "peer" as NSString)
    let reminderObject = JSValue(newObjectIn: context)!
    let reminderCall: @convention(block) (String,String)->String = { [weak self] op, raw in self?.todoReminders.call(op,raw) ?? "{\"error\":true}" }
    reminderObject.setObject(reminderCall, forKeyedSubscript:"call" as NSString)
    facilities?.setObject(reminderObject,forKeyedSubscript:"reminders" as NSString)
    let deviceObject = JSValue(newObjectIn: context)!
    let deviceCall: @convention(block) (String, String) -> String = { [weak self] operation, input in
      self?.device.call(operation, input) ?? "{\"error\":\"device_unavailable\"}"
    }
    deviceObject.setObject(deviceCall, forKeyedSubscript: "call" as NSString)
    facilities?.setObject(deviceObject, forKeyedSubscript: "device" as NSString)
    let files = JSValue(newObjectIn: context)!
    let filesCall: @convention(block) (String, String) -> String = { [weak self] operation, input in
      guard let self else { return "{\"error\":\"private_file_unavailable\"}" }
      do {
        let owner = try self.privateFiles ?? KeeTrustedFiles(databasePath: self.sqlite.path)
        self.privateFiles = owner
        return owner.call(operation, input)
      } catch { return "{\"error\":\"private_file_unavailable\"}" }
    }
    files.setObject(filesCall, forKeyedSubscript: "call" as NSString)
    facilities?.setObject(files, forKeyedSubscript: "files" as NSString)
    let sockets = KeeTrustedSocket(queue: queue, trustAnchor: socketTrustAnchor)
    self.sockets = sockets
    let socket = JSValue(newObjectIn: context)!
    let socketCall: @convention(block) (String, String) -> String = { operation, input in sockets.call(operation, input) }
    socket.setObject(socketCall, forKeyedSubscript: "call" as NSString)
    facilities?.setObject(socket, forKeyedSubscript: "socket" as NSString)
    let network = KeeTrustedNetwork(queue: queue, configuration: networkConfiguration)
    self.network = network
    let http = JSValue(newObjectIn: context)!
    let open: @convention(block) (JSValue) -> JSValue = { value in
      guard value.isObject, let input = value.toDictionary() as? [String: Any] else {
        value.context.exception = JSValue(newErrorFromMessage: "invalid", in: value.context)
        return JSValue(undefinedIn: value.context)
      }
      let result = network.open(input)
      if let code = result["__error__"] as? String {
        value.context.exception = JSValue(newErrorFromMessage: code, in: value.context)
        return JSValue(undefinedIn: value.context)
      }
      return JSValue(object: result, in: value.context)
    }
    let read: @convention(block) (Double) -> Void = { id in
      if id.isFinite && id > 0 && id < Double(Int.max) && id.rounded() == id { network.read(Int(id)) }
    }
    let cancel: @convention(block) (Double) -> Void = { id in
      if id.isFinite && id > 0 && id < Double(Int.max) && id.rounded() == id { network.cancel(Int(id)) }
    }
    http.setObject(open, forKeyedSubscript: "open" as NSString)
    http.setObject(read, forKeyedSubscript: "read" as NSString)
    http.setObject(cancel, forKeyedSubscript: "cancel" as NSString)
    let timers = JSValue(newObjectIn: context)!
    let start: @convention(block) (String, Double) -> Int = { kind, ms in network.startTimer(kind, ms) }
    let clear: @convention(block) (Double) -> Void = { id in
      if id.isFinite && id > 0 && id < Double(Int.max) && id.rounded() == id { network.clearTimer(Int(id)) }
    }
    timers.setObject(start, forKeyedSubscript: "start" as NSString)
    timers.setObject(clear, forKeyedSubscript: "clear" as NSString)
    let async = JSValue(newObjectIn: context)!
    let setSink: @convention(block) (JSValue) -> Void = { [weak self] sink in
      guard let self, sink.isObject, network.sink == nil else { return }
      network.sink = { [weak self] events in
        guard let self, self.context != nil else { return }
        _ = sink.call(withArguments: [events])
        if self.context?.exception != nil {
          self.context?.exception = nil
          self.exceptionCount += 1
          self.failAsyncLaneLocked()
        }
      }
    }
    let fail: @convention(block) (String) -> Void = { [weak self] reason in
      guard let self else { return }
      guard reason == "unhandled_rejection" else {
        self.context?.exception = JSValue(newErrorFromMessage: "invalid async failure reason", in: self.context)
        return
      }
      self.failAsyncLaneLocked()
    }
    async.setObject(fail, forKeyedSubscript: "fail" as NSString)
    async.setObject(setSink, forKeyedSubscript: "setSink" as NSString)
    facilities?.setObject(http, forKeyedSubscript: "http" as NSString)
    facilities?.setObject(timers, forKeyedSubscript: "timers" as NSString)
    facilities?.setObject(async, forKeyedSubscript: "async" as NSString)
    return facilities ?? JSValue(nullIn: context)
  }

  /**
   * Failure crossing for facility blocks: @convention(block) closures
   * cannot throw across JSC, so a native failure is thrown INTO the
   * calling context as a fixed-message JS exception (code token plus, at
   * most, one of this file's own static detail literals — never SQL,
   * values, paths or secrets), and the block returns undefined. Mirrors
   * the phase-3 engine's discipline; the JS caller observes a real throw.
   * Static and context-explicit: the caller supplies the REAL calling
   * realm (an argument's `.context` or the engine's retained context) —
   * never a fabricated fallback realm, never a force unwrap.
   */
  private static func throwFixed(_ error: Error, in context: JSContext) -> JSValue {
    var message = "keeco_host: engine_invocation_failed"
    if let host = error as? KeeCoHostError {
      message = "keeco_host: \(host.code.rawValue)"
      if !host.detail.isEmpty {
        message += ": \(String(host.detail.prefix(128)))"
      }
    }
    context.exception = JSValue(object: message, in: context)
    return JSValue(undefinedIn: context)
  }

  private func buildCryptoFacility(in context: JSContext) -> JSValue {
    let crypto = JSValue(newObjectIn: context)
    let getRandomValues: @convention(block) (JSValue) -> JSValue = { [weak self] array in
      // A gone engine must NOT return the input unchanged as if it were
      // randomly filled — the fixed failure crosses in the input's REAL
      // context.
      guard let self else {
        return Self.throwFixed(
          KeeCoHostError(code: .cryptoUnavailable, detail: "engine is gone"),
          in: array.context)
      }
      dispatchPrecondition(condition: .onQueue(self.queue))
      do {
        try Self.fillRandomBytes(array)
        return array // the SAME object, mutated in place (WebCrypto shape)
      } catch {
        return Self.throwFixed(error, in: array.context)
      }
    }
    let sha256Hex: @convention(block) (JSValue) -> JSValue = { [weak self] text in
      guard let self else {
        return Self.throwFixed(
          KeeCoHostError(code: .cryptoUnavailable, detail: "engine is gone"),
          in: text.context)
      }
      dispatchPrecondition(condition: .onQueue(self.queue))
      // WHATWG bytes via the realm's SHARED encoder (byte-exact at the
      // digest boundary, lone surrogates included); CryptoKit digests them.
      guard let encoder = self.sharedEncoder,
        let encoded = encoder.invokeMethod("encode", withArguments: [text]),
        self.context?.exception == nil
      else {
        self.context?.exception = nil
        return Self.throwFixed(
          KeeCoHostError(code: .cryptoUnavailable, detail: "the shared encoder is unavailable"),
          in: text.context)
      }
      do {
        let bytes = try Self.typedArrayBytes(encoded)
        return JSValue(object: KeeTrustedCrypto.sha256Hex(bytes: bytes), in: text.context)
          ?? JSValue(undefinedIn: text.context)
      } catch {
        return Self.throwFixed(error, in: text.context)
      }
    }
    // No-argument blocks have no argument context; the engine's retained
    // realm (or the genuinely current one) is the only honest source — and
    // with neither available there is no realm to report through, so the
    // block returns null rather than fabricating one.
    let randomUrlSafeToken: @convention(block) () -> JSValue? = { [weak self] in
      guard let self, let context = self.context ?? JSContext.current() else {
        return nil
      }
      dispatchPrecondition(condition: .onQueue(self.queue))
      do {
        return JSValue(object: try KeeTrustedCrypto.randomUrlSafeToken(), in: context)
      } catch {
        return Self.throwFixed(error, in: context)
      }
    }
    crypto?.setObject(getRandomValues, forKeyedSubscript: "getRandomValues" as NSString)
    crypto?.setObject(sha256Hex, forKeyedSubscript: "sha256Hex" as NSString)
    crypto?.setObject(randomUrlSafeToken, forKeyedSubscript: "randomUrlSafeToken" as NSString)
    return crypto ?? JSValue(nullIn: context)
  }

  private func sqliteFacility(in context: JSContext) -> JSValue {
    let sqlite = JSValue(newObjectIn: context)
    // NOTE: the local JSValue shadows nothing — the EDGE facts below are
    // `self.sqlite` (the native binding), exposed as informational only.
    sqlite?.setValue(self.sqlite.path, forProperty: "path")
    sqlite?.setValue(Bool(self.sqlite.exclusive), forProperty: "exclusive")
    let execute: @convention(block) (JSValue, JSValue) -> JSValue = {
      [weak self] sql, params in
      guard let self else {
        return Self.throwFixed(
          KeeCoHostError(code: .engineInvocationFailed, detail: "engine is gone"),
          in: sql.context)
      }
      dispatchPrecondition(condition: .onQueue(self.queue))
      do {
        guard let sqlText = sql.isString ? sql.toString() : nil, !sqlText.isEmpty else {
          throw KeeCoHostError(code: .sqliteEmptyStatement)
        }
        let values = try self.decodeParameters(params)
        let outcome = try self.sqlite.execute(sqlText, params: values)
        return try self.outcomeValue(outcome, in: sql.context)
      } catch {
        return Self.throwFixed(error, in: sql.context)
      }
    }
    let executeScript: @convention(block) (JSValue) -> JSValue = {
      [weak self] sql in
      guard let self else {
        return Self.throwFixed(
          KeeCoHostError(code: .engineInvocationFailed, detail: "engine is gone"),
          in: sql.context)
      }
      dispatchPrecondition(condition: .onQueue(self.queue))
      do {
        guard let sqlText = sql.isString ? sql.toString() : nil, !sqlText.isEmpty else {
          throw KeeCoHostError(code: .sqliteEmptyStatement)
        }
        try self.sqlite.executeScript(sqlText)
        return JSValue(undefinedIn: sql.context)
      } catch {
        return Self.throwFixed(error, in: sql.context)
      }
    }
    let close: @convention(block) () -> JSValue? = { [weak self] in
      guard let self, let context = self.context ?? JSContext.current() else {
        return nil // no realm to report through; the release never ran
      }
      dispatchPrecondition(condition: .onQueue(self.queue))
      do {
        // Throwing close: a failed release stays retryable (the shared
        // core's close_failed contract depends on seeing this failure).
        try self.sqlite.close()
        return JSValue(undefinedIn: context)
      } catch {
        return Self.throwFixed(error, in: context)
      }
    }
    sqlite?.setObject(execute, forKeyedSubscript: "execute" as NSString)
    sqlite?.setObject(executeScript, forKeyedSubscript: "executeScript" as NSString)
    sqlite?.setObject(close, forKeyedSubscript: "close" as NSString)
    return sqlite ?? JSValue(nullIn: context)
  }

  private func clockFacility(in context: JSContext) -> JSValue {
    let clock = JSValue(newObjectIn: context)
    // A plain Double return: primitives cross blocks without a JSValue.
    let now: @convention(block) () -> Double = { [weak self] in
      guard let self else { return 0 }
      dispatchPrecondition(condition: .onQueue(self.queue))
      return self.clock()
    }
    clock?.setObject(now, forKeyedSubscript: "now" as NSString)
    return clock ?? JSValue(nullIn: context)
  }

  /**
   * The optional `secrets` facility (phase 4C3B): synchronous native
   * seal/open over the injected credential vault. Strings ONLY — numbers,
   * nulls and objects are refused (a JSValue toString on an arbitrary
   * object could run a hostile getter), and the vault's bounds are enforced
   * at this edge BEFORE any parsing or crypto work. Every failure is the
   * KIND-classified fixed message (see `throwSecretFailure`); `open` NEVER
   * returns null — a failed open is a typed refusal, never an empty or
   * fallback plaintext.
   */
  private func buildSecretsFacility(vault: KeeCredentialVault, in context: JSContext) -> JSValue {
    let secrets = JSValue(newObjectIn: context)
    let seal: @convention(block) (JSValue) -> JSValue = { [weak self] plaintext in
      guard let self else {
        return Self.throwSecretFailure(
          operation: "seal", kind: "UNAVAILABLE", detail: "engine is gone",
          in: plaintext.context)
      }
      dispatchPrecondition(condition: .onQueue(self.queue))
      guard let text = plaintext.isString ? plaintext.toString() : nil else {
        return Self.throwSecretFailure(
          operation: "seal", kind: "CORRUPT", detail: "plaintext is not a string",
          in: plaintext.context)
      }
      guard !text.isEmpty, text.utf8.count <= KeeCredentialVault.maxPlaintextBytes else {
        return Self.throwSecretFailure(
          operation: "seal", kind: "CORRUPT", detail: "plaintext out of bound",
          in: plaintext.context)
      }
      do {
        let envelope = try vault.seal(text)
        return JSValue(object: envelope, in: plaintext.context)
          ?? JSValue(undefinedIn: plaintext.context)
      } catch {
        return Self.throwSecretFailure(operation: "seal", error: error, in: plaintext.context)
      }
    }
    let open: @convention(block) (JSValue) -> JSValue = { [weak self] ref in
      guard let self else {
        return Self.throwSecretFailure(
          operation: "open", kind: "UNAVAILABLE", detail: "engine is gone",
          in: ref.context)
      }
      dispatchPrecondition(condition: .onQueue(self.queue))
      guard let text = ref.isString ? ref.toString() : nil else {
        return Self.throwSecretFailure(
          operation: "open", kind: "CORRUPT", detail: "ref is not a string",
          in: ref.context)
      }
      guard !text.isEmpty, text.utf8.count <= KeeCredentialVault.maxEnvelopeBytes else {
        return Self.throwSecretFailure(
          operation: "open", kind: "CORRUPT", detail: "ref out of bound",
          in: ref.context)
      }
      do {
        let plaintext = try vault.open(text)
        return JSValue(object: plaintext, in: ref.context)
          ?? JSValue(undefinedIn: ref.context)
      } catch {
        return Self.throwSecretFailure(operation: "open", error: error, in: ref.context)
      }
    }
    for operation in ["sealAad", "openAad", "sealedByActiveKey"] {
      let bound: @convention(block) (JSValue, JSValue) -> JSValue = { [weak self] value, aad in
        guard let self else { return Self.throwSecretFailure(operation: operation, kind: "UNAVAILABLE", detail: "engine is gone", in: value.context) }
        dispatchPrecondition(condition: .onQueue(self.queue))
        guard value.isString, aad.isString, let text = value.toString(), let binding = aad.toString(),
          !text.isEmpty, !binding.isEmpty, binding.utf8.count <= 16384,
          text.utf8.count <= (operation == "sealAad" ? KeeCredentialVault.maxPlaintextBytes : KeeCredentialVault.maxEnvelopeBytes)
        else { return Self.throwSecretFailure(operation: operation, kind: "CORRUPT", detail: "bound credential arguments invalid", in: value.context) }
        do {
          if operation == "sealedByActiveKey" { return JSValue(bool: try vault.sealedByActiveKey(text, aad: binding), in: value.context) }
          let result = operation == "sealAad" ? try vault.sealAad(text, aad: binding) : try vault.openAad(text, aad: binding)
          return JSValue(object: result, in: value.context)
        } catch { return Self.throwSecretFailure(operation: operation, error: error, in: value.context) }
      }
      secrets?.setObject(bound, forKeyedSubscript: operation as NSString)
    }
    let activeKey: @convention(block) () -> JSValue? = { [weak self] in
      guard let self, let context = self.context else { return nil }
      dispatchPrecondition(condition: .onQueue(self.queue))
      do { return JSValue(object: try vault.activeKeyId(), in: context) }
      catch { return Self.throwSecretFailure(operation: "activeKeyId", error: error, in: context) }
    }
    secrets?.setObject(activeKey, forKeyedSubscript: "activeKeyId" as NSString)
    secrets?.setObject(seal, forKeyedSubscript: "seal" as NSString)
    secrets?.setObject(open, forKeyedSubscript: "open" as NSString)
    return secrets ?? JSValue(nullIn: context)
  }

  /**
   * The secrets-facility failure crossing. Unlike `throwFixed` (the generic
   * `keeco_host: <code>` shape), the shared credential adapter
   * (`openSecretOrRefuse` in trusted-session-entries.ts) classifies by the
   * KIND token carried in `keeco_secret_<op>_failed: <KIND>: …`:
   * CORRUPT → secret_ciphertext_malformed, INVALIDATED →
   * secret_key_locked, UNAVAILABLE → secret_key_unavailable. The message
   * contains ONLY fixed literals — never a plaintext, envelope, key or any
   * argument value.
   */
  private static func throwSecretFailure(
    operation: String, kind: String, detail: String, in context: JSContext
  ) -> JSValue {
    context.exception = JSValue(
      object: "keeco_secret_\(operation)_failed: \(kind): \(detail)", in: context)
    return JSValue(undefinedIn: context)
  }

  /** The KIND-classified crossing for a thrown vault/keychain error. */
  private static func throwSecretFailure(
    operation: String, error: Error, in context: JSContext
  ) -> JSValue {
    let code = (error as? KeeCoHostError)?.code
    return throwSecretFailure(
      operation: operation,
      kind: secretKind(for: code),
      detail: secretDetail(for: code),
      in: context)
  }

  /**
   * KIND mapping against the vault's typed codes (fixed, total — an
   * unmapped failure is UNAVAILABLE, never a silent null/empty): malformed
   * or tampered envelopes, bad plaintexts, bad rings and refused rotations
   * are CORRUPT; a locked keychain or a MISSING keyring/key is INVALIDATED
   * (the authority exists but cannot be used — never regenerated); an
   * unreadable/unwritable/failed keychain or unavailable crypto is
   * UNAVAILABLE.
   */
  private static func secretKind(for code: KeeCoHostErrorCode?) -> String {
    switch code {
    case .vaultEnvelopeInvalid, .vaultEnvelopeUnsupported, .vaultAuthenticationFailed,
      .vaultPlaintextInvalid, .vaultKeyringInvalid, .vaultRotationRefused:
      return "CORRUPT"
    case .vaultKeyringMissing, .vaultKeyMissing, .keychainLocked:
      return "INVALIDATED"
    default:
      return "UNAVAILABLE"
    }
  }

  /** One fixed static detail literal per code (no value ever crosses). */
  private static func secretDetail(for code: KeeCoHostErrorCode?) -> String {
    switch code {
    case .vaultPlaintextInvalid: return "plaintext out of bound"
    case .vaultEnvelopeInvalid: return "envelope malformed"
    case .vaultEnvelopeUnsupported: return "envelope version unsupported"
    case .vaultAuthenticationFailed: return "envelope authentication failed"
    case .vaultKeyringInvalid: return "keyring malformed"
    case .vaultKeyringMissing: return "keyring absent for an existing envelope"
    case .vaultKeyMissing: return "key version absent"
    case .vaultRotationRefused: return "rotation refused"
    case .keychainLocked: return "keychain locked"
    case .keychainUnreadable: return "keychain unreadable"
    case .keychainUnwritable: return "keychain unwritable"
    case .keychainFailed: return "keychain failed"
    case .cryptoUnavailable: return "crypto unavailable"
    default: return "native vault failure"
    }
  }

  // MARK: - Native seam blocks (settled / lifecycle / timers)

  private func nativeSettledBlock(in context: JSContext) -> @convention(block) (String, String, String) -> Void {
    return { [weak self] token, callId, envelopeJson in
      guard let self else { return }
      dispatchPrecondition(condition: .onQueue(self.queue))
      guard let waiter = self.invokeWaiters.removeValue(forKey: token) else {
        // Unknown/late/suppressed delivery: counted, never a crash, never
        // a duplicate and never a mis-correlation.
        self.unexpectedDeliveryCount += 1
        return
      }
      // The waiter closes the call record (removal = terminal) and delivers
      // on main exactly once — the single outcome funnel, shared with
      // cancel arbitration and the teardown flush.
      waiter(self.parseEnvelope(envelopeJson, fallbackCallId: callId))
    }
  }

  private func nativeLifecycleBlock(in context: JSContext) -> @convention(block) (String, Bool, String, String) -> Void {
    return { [weak self] token, ok, code, detail in
      guard let self else { return }
      dispatchPrecondition(condition: .onQueue(self.queue))
      guard let waiter = self.lifecycleWaiters.removeValue(forKey: token) else {
        self.unexpectedDeliveryCount += 1
        return
      }
      if ok {
        waiter(.success(()))
      } else {
        waiter(
          .failure(
            LifecycleFailure(
              code: Self.sanitizeCode(code), detail: Self.sanitizeDetail(detail))))
      }
    }
  }

  /** Phase 4C2: the carrier reads the owning runtime's live bridge context
   *  (admission + native-derived capabilities) through this seam at
   *  dispatch time. Synchronous and on-queue by construction; the provider
   *  itself only takes locks, never dispatches. */
  private func nativeBridgeContextBlock(in context: JSContext) -> @convention(block) () -> String {
    return { [weak self] in
      guard let self else { return "" }
      dispatchPrecondition(condition: .onQueue(self.queue))
      return self.bridgeContextProvider?() ?? ""
    }
  }

  /** Phase 4C2R1: the carrier's bridge dispatch reads the SAME injectable
   *  monotonic clock (ms) this engine's own deadline arithmetic uses — a
   *  narrowly scoped synchronous seam, not a new business ABI — so its
   *  absolute queue-inclusive budget is never wall-clock derived. */
  private func nativeMonotonicBlock(in context: JSContext) -> @convention(block) () -> Double {
    return { [weak self] in
      guard let self else { return 0 }
      dispatchPrecondition(condition: .onQueue(self.queue))
      return self.monotonic()
    }
  }

  private func nativeSetTimeoutBlock(in context: JSContext) -> @convention(block) (JSValue, Double) -> Double {
    return { [weak self] handler, ms in
      guard let self else { return -1 }
      dispatchPrecondition(condition: .onQueue(self.queue))
      self.timerCounter += 1
      let handle = Double(self.timerCounter)
      // Bounded delay (defensive clamp only; the shared host passes caller
      // deadlines, which native already bounds to positive safe integers).
      let delay = max(0, min(ms, Double(Self.maxInvokeDeadlineMs))) / 1000.0
      let work = DispatchWorkItem { [weak self] in
        guard let self else { return }
        self.queue.async { [weak self] in
          guard let self, self.context != nil else { return } // post-teardown quiet
          // Stale check: a cleared or fired timer's handler never runs, and
          // removing it here releases the retained JS handler value.
          guard self.timers.removeValue(forKey: handle) != nil else { return }
          _ = handler.call(withArguments: [])
          if self.context?.exception != nil {
            self.context?.exception = nil
            self.exceptionCount += 1
          }
        }
      }
      self.timers[handle] = work
      self.timerQueue.asyncAfter(deadline: .now() + delay, execute: work)
      return handle
    }
  }

  private func nativeClearTimeoutBlock(in context: JSContext) -> @convention(block) (Double) -> Void {
    return { [weak self] handle in
      guard let self else { return }
      dispatchPrecondition(condition: .onQueue(self.queue))
      if let work = self.timers.removeValue(forKey: handle) {
        work.cancel()
      }
    }
  }

  // MARK: - Envelope decoding (defensive; the shared validator ran first)

  static func validateTransferBinding(_ settlement: Settlement, expectedCallId: String, expectedEntry: String) -> Settlement {
    guard settlement.failureCode == nil, let text = settlement.resultJSON,
      let data = text.data(using: .utf8),
      let result = (try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])) as? [String: Any],
      result["kind"] as? String == "keeco.result-transfer" else { return settlement }
    guard settlement.callId == expectedCallId,
      result["sourceCallId"] as? String == expectedCallId,
      result["sourceEntry"] as? String == expectedEntry else {
      return Settlement(callId: expectedCallId, resultJSON: nil, failureCode: "trusted_entry_failed",
        failureDetail: "the transferred result does not belong to this call")
    }
    return settlement
  }

  private func parseEnvelope(_ envelopeJson: String, fallbackCallId: String) -> Settlement {
    let honestUnknown = Settlement(
      callId: String(fallbackCallId.prefix(128)), resultJSON: nil,
      failureCode: "trusted_entry_failed",
      failureDetail: "the settlement envelope could not be read; the call outcome is unknown")
    guard envelopeJson.utf8.count <= Self.maxEnvelopeBytes,
      let data = envelopeJson.data(using: .utf8),
      let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let callId = object["callId"] as? String, (fallbackCallId.isEmpty || callId == fallbackCallId)
    else { return honestUnknown }
    if object["ok"] as? Bool == true {
      var resultText = "null"
      if let result = object["result"] {
        // fragmentsAllowed: a settlement result may be a scalar or null
        // (owner.current's null session) — those are VALID results, not
        // decode failures.
        guard
          let serialized = try? JSONSerialization.data(
            withJSONObject: result, options: [.fragmentsAllowed]),
          let text = String(data: serialized, encoding: .utf8)
        else {
          return Settlement(
            callId: String(callId.prefix(128)), resultJSON: nil,
            failureCode: "trusted_entry_failed",
            failureDetail: "the settlement result could not be decoded; the call outcome is unknown")
        }
        resultText = text
      }
      return Settlement(
        callId: String(callId.prefix(128)), resultJSON: resultText, failureCode: nil,
        failureDetail: nil)
    }
    if let failure = object["failure"] as? [String: Any],
      let code = failure["code"] as? String
    {
      return Settlement(
        callId: String(callId.prefix(128)), resultJSON: nil,
        failureCode: Self.sanitizeCode(code),
        failureDetail: Self.sanitizeDetail(failure["detail"] as? String))
    }
    return honestUnknown
  }

  // MARK: - Parameter decoding / outcome construction (JS seam)

  /**
   * `params` must be an array (or undefined → no parameters); anything else
   * is a contract violation, never silently an empty list.
   */
  func decodeParameters(_ params: JSValue) throws -> [KeeSqliteDatabase.Value] {
    if params.isUndefined { return [] }
    guard params.isArray else {
      throw KeeCoHostError(code: .sqliteBindValueInvalid, detail: "params is not an array")
    }
    guard let lengthNumber = params.forProperty("length")?.toDouble() else {
      throw KeeCoHostError(code: .sqliteBindValueInvalid)
    }
    guard lengthNumber.isFinite, lengthNumber >= 0, lengthNumber == lengthNumber.rounded() else {
      throw KeeCoHostError(code: .sqliteBindValueInvalid, detail: "params length is not a count")
    }
    guard let count = Int(exactly: lengthNumber), count <= 999 else {
      throw KeeCoHostError(code: .sqliteBindCountMismatch, detail: "parameter count exceeds the host bound")
    }
    var values: [KeeSqliteDatabase.Value] = []
    values.reserveCapacity(count)
    for index in 0..<count {
      guard let element = params.objectAtIndexedSubscript(index) else {
        throw KeeCoHostError(code: .sqliteBindValueInvalid, detail: "an element is unavailable")
      }
      values.append(try decodeSqliteValue(element))
    }
    return values
  }

  /** One binding value: string / finite number / null / Uint8Array, verbatim. */
  func decodeSqliteValue(_ value: JSValue) throws -> KeeSqliteDatabase.Value {
    if value.isNull || value.isUndefined { return .null }
    if value.isString { return .text(value.toString() ?? "") }
    if value.isNumber {
      let number = value.toDouble()
      guard number.isFinite else {
        throw KeeCoHostError(code: .sqliteBindValueInvalid, detail: "parameter is not a finite number")
      }
      if number == number.rounded() {
        // Integral: exact within ±(2^53 − 1), refused beyond — never a
        // lossy REAL round-trip (R22).
        guard number.magnitude <= 9_007_199_254_740_991 else {
          throw KeeCoHostError(code: .sqliteIntegerOutOfRange)
        }
        return .integer(Int64(number))
      }
      return .real(number)
    }
    if value.isBoolean {
      throw KeeCoHostError(code: .sqliteBindValueInvalid, detail: "booleans are not binding values")
    }
    if let bytes = try Self.typedArrayBytesOrNil(value) {
      guard bytes.count <= 8 * 1024 * 1024 else {
        throw KeeCoHostError(code: .hostPayloadTooLarge, detail: "blob parameter exceeds the host bound")
      }
      return .blob(Data(bytes))
    }
    throw KeeCoHostError(code: .sqliteBindValueInvalid, detail: "unsupported parameter type")
  }

  private func outcomeValue(_ outcome: KeeSqliteDatabase.Outcome, in context: JSContext) throws -> JSValue {
    let envelope = JSValue(newObjectIn: context)
    envelope?.setValue(Bool(outcome.read), forProperty: "read")
    envelope?.setValue(outcome.changes, forProperty: "changes")
    let rows = JSValue(newArrayIn: context)
    for (index, row) in outcome.rows.enumerated() {
      let rowObject = JSValue(newObjectIn: context)
      for (column, value) in row {
        rowObject?.setValue(try jsValue(from: value, in: context), forProperty: column)
      }
      rows?.setValue(rowObject ?? JSValue(nullIn: context), at: index)
    }
    envelope?.setValue(rows ?? JSValue(newArrayIn: context), forProperty: "rows")
    return envelope ?? JSValue(nullIn: context)
  }

  private func jsValue(from value: KeeSqliteDatabase.Value, in context: JSContext) throws -> JSValue {
    switch value {
    case .null:
      return JSValue(nullIn: context)
    case .integer(let integer):
      if let small = Int32(exactly: integer) {
        return JSValue(int32: small, in: context)
      }
      return JSValue(double: Double(integer), in: context) // exact within ±(2^53 − 1)
    case .real(let real):
      return JSValue(double: real, in: context)
    case .text(let text):
      return JSValue(object: text, in: context) ?? JSValue(nullIn: context)
    case .blob(let data):
      return try Self.uint8Array(from: data, in: context)
    }
  }

  // MARK: - Typed-array bridging (C API, exception-checked, view-correct)

  /**
   * Reads the view's OWN bytes (byteOffset honored, bounds-checked against
   * the backing buffer) — the same discipline as the phase-3 engine: all
   * metadata before the temporary bytes pointer, no JSC call between fetch
   * and copy. Returns nil when the value is not a Uint8Array.
   */
  static func typedArrayBytesOrNil(_ value: JSValue) throws -> [UInt8]? {
    guard let context = value.context, let valueRef = value.jsValueRef else { return nil }
    let jsContext = context.jsGlobalContextRef
    var exception: JSValueRef? = nil
    let arrayType = JSValueGetTypedArrayType(jsContext, valueRef, &exception)
    if exception != nil {
      context.exception = nil
      throw KeeCoHostError(code: .sqliteBindValueInvalid, detail: "typed array inspection threw")
    }
    guard arrayType == kJSTypedArrayTypeUint8Array else { return nil }
    guard let object = JSValueToObject(jsContext, valueRef, &exception) else {
      context.exception = nil
      throw KeeCoHostError(code: .sqliteBindValueInvalid, detail: "typed array object is unavailable")
    }
    if exception != nil {
      context.exception = nil
      throw KeeCoHostError(code: .sqliteBindValueInvalid, detail: "typed array conversion threw")
    }
    let byteOffset = JSObjectGetTypedArrayByteOffset(jsContext, object, &exception)
    if exception != nil {
      context.exception = nil
      throw KeeCoHostError(code: .sqliteBindValueInvalid, detail: "typed array offset threw")
    }
    let byteLength = JSObjectGetTypedArrayByteLength(jsContext, object, &exception)
    if exception != nil {
      context.exception = nil
      throw KeeCoHostError(code: .sqliteBindValueInvalid, detail: "typed array byte length threw")
    }
    guard let buffer = JSObjectGetTypedArrayBuffer(jsContext, object, &exception) else {
      context.exception = nil
      throw KeeCoHostError(code: .sqliteBindValueInvalid, detail: "typed array backing buffer is unavailable")
    }
    if exception != nil {
      context.exception = nil
      throw KeeCoHostError(code: .sqliteBindValueInvalid, detail: "typed array backing buffer threw")
    }
    let bufferBytes = JSObjectGetArrayBufferByteLength(jsContext, buffer, &exception)
    if exception != nil {
      context.exception = nil
      throw KeeCoHostError(code: .sqliteBindValueInvalid, detail: "typed array backing buffer length threw")
    }
    guard byteOffset <= bufferBytes, byteLength <= bufferBytes - byteOffset else {
      context.exception = nil
      throw KeeCoHostError(code: .sqliteBindValueInvalid, detail: "typed array view is out of bounds")
    }
    guard byteLength > 0 else { return [] }
    guard let backing = JSObjectGetTypedArrayBytesPtr(jsContext, object, &exception) else {
      context.exception = nil
      throw KeeCoHostError(code: .sqliteBindValueInvalid, detail: "typed array bytes are unavailable")
    }
    if exception != nil {
      context.exception = nil
      throw KeeCoHostError(code: .sqliteBindValueInvalid, detail: "typed array bytes threw")
    }
    // The single native copy of the view's own bytes.
    return [UInt8](
      UnsafeBufferPointer(start: UnsafeRawPointer(backing + byteOffset).assumingMemoryBound(to: UInt8.self), count: byteLength))
  }

  static func typedArrayBytes(_ value: JSValue) throws -> [UInt8] {
    guard let bytes = try typedArrayBytesOrNil(value) else {
      throw KeeCoHostError(code: .cryptoUnavailable, detail: "the value is not a Uint8Array")
    }
    return bytes
  }

  /**
   * Builds a Uint8Array carrying `data`'s bytes — including the EMPTY case
   * (a real zero-length view, never null). JSObjectMakeTypedArray supports
   * length 0 and zero-initializes the view's own backing store; the
   * nonempty case populates that store through its temporary bytes pointer
   * with one plain memcpy and no JSC call in between.
   */
  static func uint8Array(from data: Data, in context: JSContext) throws -> JSValue {
    let jsContext = context.jsGlobalContextRef
    var exception: JSValueRef? = nil
    guard
      let array = JSObjectMakeTypedArray(
        jsContext, kJSTypedArrayTypeUint8Array, data.count, &exception)
    else {
      context.exception = nil
      throw KeeCoHostError(code: .engineInvocationFailed, detail: "uint8 array construction is unavailable")
    }
    if exception != nil {
      context.exception = nil
      throw KeeCoHostError(code: .engineInvocationFailed, detail: "uint8 array construction threw")
    }
    if !data.isEmpty {
      guard let target = JSObjectGetTypedArrayBytesPtr(jsContext, array, &exception) else {
        context.exception = nil
        throw KeeCoHostError(code: .engineInvocationFailed, detail: "uint8 array bytes are unavailable")
      }
      if exception != nil {
        context.exception = nil
        throw KeeCoHostError(code: .engineInvocationFailed, detail: "uint8 array bytes threw")
      }
      data.withUnsafeBytes { raw in
        target.copyMemory(from: raw.baseAddress!, byteCount: data.count)
      }
    }
    guard let value = JSValue(jsValueRef: array, in: context) else {
      throw KeeCoHostError(code: .engineInvocationFailed, detail: "uint8 array wrapping is unavailable")
    }
    return value
  }

  /**
   * In-place CSPRNG fill of a Uint8Array view (the WebCrypto shape): the
   * SAME object is returned by the JS block; a native failure crosses as a
   * fixed redacted exception — there is no weaker fallback, ever.
   * WebCrypto's 65536-byte bound is enforced.
   */
  static func fillRandomBytes(_ array: JSValue) throws {
    guard let context = array.context, let valueRef = array.jsValueRef else {
      throw KeeCoHostError(code: .cryptoUnavailable, detail: "the value is unavailable")
    }
    let jsContext = context.jsGlobalContextRef
    var exception: JSValueRef? = nil
    let arrayType = JSValueGetTypedArrayType(jsContext, valueRef, &exception)
    if exception != nil {
      context.exception = nil
      throw KeeCoHostError(code: .cryptoUnavailable, detail: "random bytes are unavailable")
    }
    guard arrayType == kJSTypedArrayTypeUint8Array else {
      throw KeeCoHostError(code: .cryptoUnavailable, detail: "random bytes need a Uint8Array")
    }
    guard let object = JSValueToObject(jsContext, valueRef, &exception) else {
      context.exception = nil
      throw KeeCoHostError(code: .cryptoUnavailable, detail: "random bytes are unavailable")
    }
    if exception != nil {
      context.exception = nil
      throw KeeCoHostError(code: .cryptoUnavailable, detail: "random bytes are unavailable")
    }
    let byteOffset = JSObjectGetTypedArrayByteOffset(jsContext, object, &exception)
    if exception != nil {
      context.exception = nil
      throw KeeCoHostError(code: .cryptoUnavailable, detail: "random bytes are unavailable")
    }
    let byteLength = JSObjectGetTypedArrayByteLength(jsContext, object, &exception)
    if exception != nil {
      context.exception = nil
      throw KeeCoHostError(code: .cryptoUnavailable, detail: "random bytes are unavailable")
    }
    guard let buffer = JSObjectGetTypedArrayBuffer(jsContext, object, &exception) else {
      context.exception = nil
      throw KeeCoHostError(code: .cryptoUnavailable, detail: "random bytes are unavailable")
    }
    if exception != nil {
      context.exception = nil
      throw KeeCoHostError(code: .cryptoUnavailable, detail: "random bytes are unavailable")
    }
    let bufferBytes = JSObjectGetArrayBufferByteLength(jsContext, buffer, &exception)
    if exception != nil {
      context.exception = nil
      throw KeeCoHostError(code: .cryptoUnavailable, detail: "random bytes are unavailable")
    }
    guard byteOffset <= bufferBytes, byteLength <= bufferBytes - byteOffset else {
      context.exception = nil
      throw KeeCoHostError(code: .cryptoUnavailable, detail: "random bytes are unavailable")
    }
    guard byteLength <= KeeTrustedCrypto.maxRandomBytes else {
      throw KeeCoHostError(
        code: .hostPayloadTooLarge, detail: "random byte count exceeds the WebCrypto bound")
    }
    guard byteLength > 0 else { return }
    guard let backing = JSObjectGetTypedArrayBytesPtr(jsContext, object, &exception) else {
      context.exception = nil
      throw KeeCoHostError(code: .cryptoUnavailable, detail: "random bytes are unavailable")
    }
    if exception != nil {
      context.exception = nil
      throw KeeCoHostError(code: .cryptoUnavailable, detail: "random bytes are unavailable")
    }
    let target = backing + byteOffset
    let status = SecRandomCopyBytes(kSecRandomDefault, byteLength, target)
    guard status == errSecSuccess else {
      // Fixed redacted detail: the OS error never crosses.
      throw KeeCoHostError(code: .cryptoUnavailable, detail: "the system CSPRNG failed")
    }
  }

  // MARK: - Internal state helpers

  private func recordExceptionLocked() {
    // The exception handler runs only on the engine queue (all JS does).
    exceptionCount += 1
  }

  private func mintToken() -> String {
    stateLock.lock()
    tokenCounter += 1
    let value = tokenCounter
    stateLock.unlock()
    return "native-\(value)"
  }

  private func isMintedTokenLocked(_ token: String) -> Bool {
    guard token.hasPrefix("native-"), let number = Int(token.dropFirst("native-".count)) else {
      return false
    }
    return number > 0 && number <= tokenCounter
  }

  private static func sanitizeCode(_ raw: String?) -> String {
    guard let raw, Self.closedCodes.contains(raw) else { return "trusted_entry_failed" }
    return raw
  }

  private static func sanitizeDetail(_ raw: String?) -> String {
    guard let raw, !raw.isEmpty, raw.count <= 256 else {
      return "the operation failed"
    }
    return raw
  }
}

// MARK: - SQLite edge (the shared MobileSqliteBinding surface, natively)

/**
 * The native SQLite edge behind the trusted-ABI sqlite facility. The edge
 * abstraction exists so verification can inject deterministic failure
 * fixtures (failing statements for a failed initialize, failing closes for
 * the close_failed/retry ladder) while production binds the real owner
 * database.
 */
public protocol KeeTrustedSqliteEdge: AnyObject {
  /** Absolute path of the database file (informational, per the ABI). */
  var path: String { get }
  /** True only where the platform actually guarantees single ownership
   *  (an iOS app container); macOS host verification never fakes it. */
  var exclusive: Bool { get }
  /** Honest open/closed fact (a failed close leaves it open, retryable). */
  var isClosed: Bool { get }
  func execute(_ sql: String, params: [KeeSqliteDatabase.Value]) throws -> KeeSqliteDatabase.Outcome
  func executeScript(_ sql: String) throws
  /// Throwing close: a failed release surfaces and stays retryable.
  func close() throws
}

/** Production edge over the owner database. */
public final class KeeSqliteDatabaseEdge: KeeTrustedSqliteEdge {
  private let database: KeeSqliteDatabase
  public init(database: KeeSqliteDatabase) {
    self.database = database
  }
  public var path: String { database.path }
  public var exclusive: Bool { database.exclusive }
  public var isClosed: Bool { database.isClosed }
  public func execute(
    _ sql: String, params: [KeeSqliteDatabase.Value]
  ) throws -> KeeSqliteDatabase.Outcome {
    try database.execute(sql, params: params)
  }
  public func executeScript(_ sql: String) throws {
    try database.executeScript(sql)
  }
  public func close() throws {
    try database.closeReportingFailure()
  }
}

// MARK: - Native crypto facility

/** CryptoKit/SecRandom implementation of the shared ABI 1.0 crypto surface. */
public enum KeeTrustedCrypto {
  /** WebCrypto's getRandomValues length bound. */
  public static let maxRandomBytes = 65_536
  /** Token entropy: 32 bytes → 43 unpadded base64url characters. */
  public static let tokenByteLength = 32

  public static func randomBytes(count: Int) throws -> Data {
    guard count >= 0, count <= maxRandomBytes else {
      throw KeeCoHostError(code: .hostPayloadTooLarge, detail: "random byte count out of bounds")
    }
    guard count > 0 else { return Data() }
    var data = Data(count: count)
    let status = data.withUnsafeMutableBytes { raw -> OSStatus in
      guard let base = raw.baseAddress else { return errSecParam }
      return SecRandomCopyBytes(kSecRandomDefault, count, base)
    }
    guard status == errSecSuccess else {
      throw KeeCoHostError(code: .cryptoUnavailable, detail: "the system CSPRNG failed")
    }
    return data
  }

  /** Lowercase hex SHA-256 over exactly the given bytes (CryptoKit). */
  public static func sha256Hex(bytes: [UInt8]) -> String {
    SHA256.hash(data: Data(bytes)).map { String(format: "%02x", $0) }.joined()
  }

  /** 32 random bytes as unpadded base64url (43 characters). */
  public static func randomUrlSafeToken() throws -> String {
    let data = try randomBytes(count: tokenByteLength)
    return data.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }
}

// MARK: - Verification probes (conformance tests ONLY; no production caller)

extension KeeTrustedAbiEngine {

  /**
   * Synchronous barrier on the engine queue: returns only after every
   * queue block submitted before it has finished. Conformance tests use
   * this to prove settlement/cancel ordering races deterministically (a
   * settlement computed on the queue while its main-queue delivery has
   * not yet run). No production semantics.
   */
  public func probeCollectGarbage(completion: @escaping () -> Void) {
    queue.async {
      if let context = self.context { JSGarbageCollect(context.jsGlobalContextRef) }
      DispatchQueue.main.async { completion() }
    }
  }

  public func probeBarrierSync() {
    // Never sync onto the queue from the queue itself (a deadlock, not a
    // barrier); tests call this off-queue only.
    guard DispatchQueue.getSpecific(key: queueKey) == nil else { return }
    queue.sync { }
  }

  /**
   * Invokes the fixture-installed `globalThis.keecoCarrierTestControl`
   * release function ON the engine queue (so the released promise's
   * microtask drain and the resulting lifecycle delivery stay serialized).
   * Conformance tests pair this with a fixture patch whose lifecycle
   * promise resolves ONLY through that control; nothing beyond the fixed
   * lookup/call script authored here is evaluated. Single-shot: the
   * control is cleared before it runs. Returns false when absent or not a
   * function.
   */
  public func probeInvokeTestControl(completion: @escaping (Bool) -> Void) {
    queue.async {
      guard let context = self.context else {
        DispatchQueue.main.async { completion(false) }
        return
      }
      let released = context.evaluateScript(
        "(function () {"
          + " var release = globalThis.keecoCarrierTestControl;"
          + " if (typeof release !== 'function') { return false; }"
          + " globalThis.keecoCarrierTestControl = undefined;"
          + " release(); return true;"
          + "})()")
      if context.exception != nil { context.exception = nil }
      DispatchQueue.main.async { completion(released?.toBool() ?? false) }
    }
  }

  /**
   * TEST-ONLY presence check (phase 4C1R2 finding 3): reports whether the
   * fixture-installed `globalThis.keecoCarrierTestControl` release function
   * is currently INSTALLED — a deterministic acknowledgement that a gated
   * lifecycle Promise is genuinely pending, WITHOUT consuming it. Fixed
   * native-authored lookup only; nothing external is evaluated. No
   * production semantics.
   */
  public func probeCarrierControlInstalled(completion: @escaping (Bool) -> Void) {
    queue.async {
      guard let context = self.context else {
        DispatchQueue.main.async { completion(false) }
        return
      }
      let installed = context.evaluateScript(
        "(function () {"
          + " return typeof globalThis.keecoCarrierTestControl === 'function';"
          + "})()")
      if context.exception != nil { context.exception = nil }
      DispatchQueue.main.async { completion(installed?.toBool() ?? false) }
    }
  }

  /** Facility sha256Hex over a Swift-representable string. */
  public func probeSha256Hex(
    _ text: String, completion: @escaping (String?) -> Void
  ) {
    queue.async {
      guard let crypto = self.cryptoFacility, let context = self.context else {
        DispatchQueue.main.async { completion(nil) }
        return
      }
      let digest = crypto.invokeMethod("sha256Hex", withArguments: [text])?.toString()
      if context.exception != nil { context.exception = nil }
      DispatchQueue.main.async { completion(digest) }
    }
  }

  /** Facility sha256Hex over a UTF-16 code-unit string (lone surrogates). */
  public func probeSha256HexCodeUnits(
    _ units: [UInt16], completion: @escaping (String?) -> Void
  ) {
    queue.async {
      guard let crypto = self.cryptoFacility, let context = self.context,
        let maker = self.makeStringFromCodeUnits,
        let text = maker.call(withArguments: [units]), context.exception == nil
      else {
        self.context?.exception = nil
        DispatchQueue.main.async { completion(nil) }
        return
      }
      let digest = crypto.invokeMethod("sha256Hex", withArguments: [text])?.toString()
      if context.exception != nil { context.exception = nil }
      DispatchQueue.main.async { completion(digest) }
    }
  }

  /** The shared bundle's own utf8.encode probe over UTF-16 code units. */
  public func probeUtf8CodeUnits(
    _ units: [UInt16], completion: @escaping ([UInt8]?) -> Void
  ) {
    queue.async {
      guard let carrier = self.carrier, let context = self.context,
        let maker = self.makeStringFromCodeUnits,
        let text = maker.call(withArguments: [units]), context.exception == nil
      else {
        self.context?.exception = nil
        DispatchQueue.main.async { completion(nil) }
        return
      }
      let encoded = carrier.invokeMethod("utf8", withArguments: [text])?.toArray()
      if context.exception != nil { context.exception = nil }
      DispatchQueue.main.async {
        completion(encoded?.compactMap { ($0 as? NSNumber)?.uint8Value })
      }
    }
  }

  /**
   * Facility getRandomValues(count): reports whether the SAME object came
   * back (WebCrypto shape), its bytes, and a fixed error token on failure
   * (nil bytes + non-nil error). The array starts zeroed, so non-zero bytes
   * prove in-place mutation.
   */
  public func probeGetRandomValues(
    count: Int, completion: @escaping (Bool, [UInt8]?, String?) -> Void
  ) {
    queue.async {
      guard let crypto = self.cryptoFacility, let context = self.context,
        let maker = self.makeUint8Length,
        let array = maker.call(withArguments: [count]), context.exception == nil
      else {
        self.context?.exception = nil
        DispatchQueue.main.async { completion(false, nil, "probe_unavailable") }
        return
      }
      let returned = crypto.invokeMethod("getRandomValues", withArguments: [array])
      if context.exception != nil {
        context.exception = nil
        DispatchQueue.main.async { completion(false, nil, "crypto_unavailable") }
        return
      }
      guard let returned else {
        DispatchQueue.main.async { completion(false, nil, "crypto_unavailable") }
        return
      }
      let sameObject = self.strictEquals?.call(withArguments: [array, returned])?.toBool() ?? false
      if context.exception != nil { context.exception = nil }
      let bytes = try? Self.typedArrayBytesOrNil(returned) ?? nil
      DispatchQueue.main.async { completion(sameObject, bytes, nil) }
    }
  }

  /**
   * TEST-ONLY probe (phase 4C3B): whether the optional `secrets` facility is
   * published in this engine's realm — TRUE only with an injected native
   * vault, so facility ABSENCE stays provable for the unwired fixture.
   */
  public func probeSecretsPresent(completion: @escaping (Bool) -> Void) {
    queue.async {
      guard let facilities = self.facilities, let context = self.context else {
        DispatchQueue.main.async { completion(false) }
        return
      }
      let secrets = facilities.objectForKeyedSubscript("secrets")
      if context.exception != nil { context.exception = nil }
      let present =
        secrets != nil && secrets?.isUndefined == false && secrets?.isNull == false
      DispatchQueue.main.async { completion(present) }
    }
  }

  /** One crafted secrets-facility argument for the boundary probe. */
  public enum SecretsProbeArgument {
    case text(String)
    case integer(Int)
    /** A plain object whose `toString` GETTER must never run — the facility
     *  binds strings only, never a coerced arbitrary object. */
    case objectWithToStringGetter
    /** A string of exactly this many 'x' characters (oversize cases). */
    case padded(Int)
  }

  /**
   * TEST-ONLY probe (phase 4C3B): invokes `seal`/`open` in the realm with a
   * crafted argument and reports (returned text, the fixed exception
   * message, whether the hostile toString getter ran). Only fixed,
   * test-authored values ever cross this seam; production never calls it.
   */
  public func probeSecretsCall(
    operation: String, argument: SecretsProbeArgument,
    completion: @escaping (String?, String?, Bool) -> Void
  ) {
    queue.async {
      guard let secrets = self.secretsFacility, let context = self.context,
        let value = Self.makeSecretsProbeArgument(argument, in: context)
      else {
        self.context?.exception = nil
        DispatchQueue.main.async { completion(nil, "probe_unavailable", false) }
        return
      }
      let returned = secrets.invokeMethod(operation, withArguments: [value])
      let message = context.exception?.toString()
      if context.exception != nil { context.exception = nil }
      // The getter flag is meaningful only for the crafted-object case; for
      // every other argument it is an absent global, i.e. a harmless false.
      let getterRan = context.evaluateScript(
        "globalThis.__keecoBoundaryGetterRan === true")?.toBool() ?? false
      if context.exception != nil { context.exception = nil }
      let result = message == nil ? returned?.toString() : nil
      DispatchQueue.main.async { completion(result, message, getterRan) }
    }
  }

  private static func makeSecretsProbeArgument(
    _ argument: SecretsProbeArgument, in context: JSContext
  ) -> JSValue? {
    switch argument {
    case .text(let text):
      return JSValue(object: text, in: context)
    case .integer(let value):
      return JSValue(object: value, in: context)
    case .padded(let count):
      return context.evaluateScript("(function (n) { return 'x'.repeat(n); })(\(count))")
    case .objectWithToStringGetter:
      return context.evaluateScript(
        "(function () {"
          + " globalThis.__keecoBoundaryGetterRan = false;"
          + " return { get toString() {"
          + "   globalThis.__keecoBoundaryGetterRan = true;"
          + "   return 'boundary-marker';"
          + " } };"
          + "})()")
    }
  }

  /** One probe parameter (the JS-side value the facility then binds). */
  public enum ProbeParam {
    case null
    case integer(Int64)
    case real(Double)
    case text(String)
    case textCodeUnits([UInt16])
    case blob([UInt8])
    /** A Uint8Array VIEW (subarray) of the blob bytes from `cut` on — the
     *  byteOffset-rigor case: only the view's own bytes may bind. */
    case blobSubview(bytes: [UInt8], cut: Int)
  }

  /** A probe row value read back from JS. */
  public enum ProbeValue: Equatable {
    case null
    case integer(Int64)
    case real(Double)
    case text(String)
    case blob(Data)
  }

  /** The shared execute shape, read back: exactly {read, rows, changes}. */
  public struct ProbeOutcome {
    public let read: Bool
    public let changes: Int
    public let rows: [[String: ProbeValue]]
    /** True when the JS outcome object also had an `ok` member — it must
     *  NOT (the old {ok:…} shape never crosses this ABI). */
    public let hasLegacyOkMember: Bool
  }

  /** Minimal probe failure: a fixed code token only (Result needs Error;
   *  descriptions stay redacted — no SQL, values or paths ever). */
  public struct ProbeFailure: Error, CustomStringConvertible {
    public let token: String
    public init(_ token: String) { self.token = token }
    public var description: String { "ProbeFailure(\(token))" }
  }

  /**
   * Drives the sqlite FACILITY's execute block directly from JS with the
   * given parameters (built in-realm, including typed-array views), and
   * reads the exact outcome shape back. Failures surface as a fixed token
   * with no SQL or values.
   */
  public func probeExecute(
    sql: String, params: [ProbeParam],
    completion: @escaping (Result<ProbeOutcome, ProbeFailure>) -> Void
  ) {
    queue.async {
      let refused: (String) -> Void = { token in
        DispatchQueue.main.async { completion(.failure(ProbeFailure(token))) }
      }
      guard let facilities = self.facilities, let context = self.context,
        let sqlite = facilities.forProperty("sqlite"), sqlite.isObject
      else { return refused("probe_unavailable") }
      guard let jsParams = JSValue(newArrayIn: context) else {
        return refused("probe_unavailable")
      }
      for (index, param) in params.enumerated() {
        let value: JSValue?
        switch param {
        case .null:
          value = JSValue(nullIn: context)
        case .integer(let integer):
          value = JSValue(double: Double(integer), in: context)
        case .real(let real):
          value = JSValue(double: real, in: context)
        case .text(let text):
          value = JSValue(object: text, in: context)
        case .textCodeUnits(let units):
          value = self.makeStringFromCodeUnits?.call(withArguments: [units])
        case .blob(let bytes):
          value = self.makeUint8FromList?.call(withArguments: [bytes])
        case .blobSubview(let bytes, let cut):
          value = self.makeUint8Subview?.call(withArguments: [bytes, cut])
        }
        guard let value else { return refused("probe_unavailable") }
        jsParams.setValue(value, at: index)
      }
      if context.exception != nil { context.exception = nil; return refused("probe_unavailable") }
      guard let outcome = sqlite.invokeMethod("execute", withArguments: [sql, jsParams]) else {
        if context.exception != nil { context.exception = nil }
        return refused("sqlite_execute_failed")
      }
      if context.exception != nil {
        // A native failure crossed to JS as a fixed exception: token only.
        context.exception = nil
        return refused("sqlite_execute_failed")
      }
      let read = outcome.forProperty("read")?.toBool() ?? false
      let changes = Int(outcome.forProperty("changes")?.toInt32() ?? 0)
      let hasOk = !(outcome.forProperty("ok")?.isUndefined ?? true)
      guard let jsRows = outcome.forProperty("rows"), jsRows.isArray,
        let lengthNumber = jsRows.forProperty("length")?.toDouble(),
        let rowCount = Int(exactly: lengthNumber)
      else { return refused("probe_read_failed") }
      var rows: [[String: ProbeValue]] = []
      for row in 0..<rowCount {
        guard let jsRow = jsRows.objectAtIndexedSubscript(row), jsRow.isObject else {
          return refused("probe_read_failed")
        }
        var converted: [String: ProbeValue] = [:]
        // Column enumeration via the realm's own Object.keys (fixed helper).
        guard
          let keys = context.evaluateScript("Object.keys")?.call(withArguments: [jsRow]),
          let keyArray = keys.toArray() as? [String]
        else { return refused("probe_read_failed") }
        for key in keyArray {
          guard let column = jsRow.forProperty(key) else { return refused("probe_read_failed") }
          if column.isNull || column.isUndefined {
            converted[key] = .null
            continue
          }
          if column.isString {
            converted[key] = .text(column.toString() ?? "")
            continue
          }
          if column.isNumber {
            let number = column.toDouble()
            if number == number.rounded(), number.magnitude <= 9_007_199_254_740_991 {
              converted[key] = .integer(Int64(number))
            } else {
              converted[key] = .real(number)
            }
            continue
          }
          // try? already flattens the optional result — one binding.
          if let bytes = (try? Self.typedArrayBytesOrNil(column)) ?? nil {
            converted[key] = .blob(Data(bytes))
            continue
          }
          return refused("probe_read_failed")
        }
        rows.append(converted)
      }
      if context.exception != nil { context.exception = nil }
      DispatchQueue.main.async {
        completion(.success(ProbeOutcome(read: read, changes: changes, rows: rows, hasLegacyOkMember: hasOk)))
      }
    }
  }
}
