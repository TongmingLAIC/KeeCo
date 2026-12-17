import Foundation

/**
 * Layout of the KeeCo app's private container.
 *
 * Everything lives under one per-application root inside the app sandbox:
 * one owner SQLite file (single ownership — a share extension or background
 * task must not open it as a second owner; that is a host assembly rule,
 * not something this file can enforce for other processes) and one flat
 * private-files directory. No path here is ever accepted from outside.
 */
public struct KeeCoContainer {
  public let root: URL
  public let bundleResourceName: String
  public let bundleResourceExtension: String

  public var databaseURL: URL { root.appendingPathComponent("keeco.sqlite") }
  public var filesDirectory: URL { root.appendingPathComponent("Files", isDirectory: true) }

  /**
   * The production container, or nil when the application container is not
   * resolvable. There is deliberately NO temporary-directory fallback: a
   * host that cannot find its OWN private container fails closed and
   * reports it. `bundleResourceName` names the ACTUAL shared trusted
   * carrier artifact (`keeco-trusted-carrier`, per TRUSTED-ABI.md — the
   * phase-3 candidate name `keeco-trusted-core` is retired); when the
   * resource is missing the runtime honestly reports the shared bundle
   * absent instead of fabricating an identity.
   */
  public static func standard(
    bundleResourceName: String = "keeco-trusted-carrier",
    bundleResourceExtension: String = "js"
  ) -> KeeCoContainer? {
    guard
      let support = FileManager.default.urls(
        for: .applicationSupportDirectory, in: .userDomainMask
      ).first
    else { return nil }
    return KeeCoContainer(
      root: support.appendingPathComponent("KeeCo", isDirectory: true),
      bundleResourceName: bundleResourceName,
      bundleResourceExtension: bundleResourceExtension
    )
  }
}

/**
 * The single owner of every trusted native resource in the process.
 *
 * All native edges (SQLite, Keychain, private files) and the ACTUAL shared
 * trusted engine (`KeeTrustedAbiEngine`, evaluating the packaged
 * `keeco-trusted-carrier` artifact in JavaScriptCore) live on ONE dedicated
 * serial queue created here; the engine receives this queue at adoption, so
 * JSC, SQLite and native edges never run concurrently. The bindings'
 * `dispatchPrecondition(.onQueue(...))` make "called from anywhere else" a
 * crash instead of a race.
 *
 * Lifecycle guarantees (all state under `lock`, resources touched only on
 * the queue):
 *
 * - Terminal intent is synchronous from ANY phase: `shutdown()` commits
 *   `.shutDown` under the lock before returning, and `start()` only acts
 *   from `.idle` — so no queued startup can supersede or reopen after a
 *   shutdown; a startup that opens resources while a shutdown lands tears
 *   them down itself before reporting.
 * - Startup adopts the carrier, awaits the shared `initialize`, then the
 *   shared `owner.bootstrap`, re-checking terminal intent at every async
 *   hop. Identity is published READY only from a REAL successful sanitized
 *   account view; a missing bundle, an adoption refusal, or an
 *   initialize/bootstrap failure leaves an explicit not-ready reason —
 *   never a fabricated account, session or role.
 * - Every shutdown completion is a TRUE stop-confirm through ONE serialized
 *   close chain (phase 4C1R1 finding 4): accepted callers join a bounded
 *   waiter list for the single in-flight attempt, so an accepted shutdown's
 *   completion always follows an actual complete close at or after its own
 *   request position in queue order — never an earlier caller's block, and
 *   never a bare Void. `.closed` requires the ACTUAL shared close to
 *   SUCCEED and the raw SQLite handle to report closed; a shared close
 *   failure is never converted to success by raw closure alone. A failed
 *   close keeps the handles RETAINED and retryable (a later shutdown starts
 *   a new attempt) and reports `.closeFailed` with the exact sanitized
 *   code; nothing is ever claimed closed while the raw resource is open.
 *   Partial-start cleanup joins the SAME confirmed chain — no second,
 *   unconfirmed best-effort teardown can race the shutdown that superseded
 *   it. Relative to admitted requests: a request whose queue block ran
 *   BEFORE the close attempt has its completion dispatched first; a request
 *   enqueued after refuses with `hostShutdown`. Both orders are exactly-once.
 * - `facts()` overlays the LIVE phase/admission under the snapshot lock, so
 *   the reported phase never lags a transition; resource fields are only
 *   published as open after the commit that owns them.
 * - Start waiters chain to the in-flight startup (never completed early
 *   with interim facts), bounded by `maxChainedStartCompletions`; beyond
 *   the bound a caller receives the CURRENT snapshot immediately rather
 *   than an unbounded wait list.
 * - Work completions are exactly-once, delivered on the main queue in
 *   submission order; `maxPendingAsync` caps concurrently pending WORK
 *   EXECUTIONS. It does NOT cap total completions: every call — refused
 *   ones included — receives its one completion, so callback volume scales
 *   with the caller's call rate; completion arrival is not backpressure.
 * - Background/foreground intent reconciliation (phase 4C1R1): every public
 *   lifecycle call records the LATEST desired intent (`active` /
 *   `background`) plus a generation SYNCHRONOUSLY under the lock, then asks
 *   the SINGLE-FLIGHT reconciler on the owner queue to act. The reconciler
 *   runs after every async shared result too, so a foreground that lands
 *   while a shared suspend Promise is unresolved is neither dropped nor
 *   allowed to reopen admission out of order: the pending chain settles
 *   first and the reconciler then drives the shared machine toward the
 *   latest intent. A native serial queue is never treated as an async
 *   Promise barrier — `.drained` is claimed only from the actual shared
 *   suspend+drain settlement (or, honestly, from native-only work when no
 *   initialized shared engine exists), bounded per caller by a MONOTONIC
 *   deadline; `.expired` is an honest non-result and a shared failure
 *   reports `.failed(code)`.
 * - Foreground reopens admission only after the ACTUAL shared resume
 *   succeeds AND the identity revalidation (`owner.current`) returns a
 *   valid sanitized account view: the shared `onResume` clears the cached
 *   session token when its authority resolves null and still returns
 *   success, so readiness is re-derived, never assumed. A null/invalid view
 *   or a query failure keeps identity unavailable with an honest reason and
 *   admission closed — no invented refresh or automatic rebootstrap. A
 *   failed resume likewise leaves admission closed and the engine
 *   shared-suspended (honest, retryable on the next foreground). A
 *   foreground while startup is pending reopens only HOST admission — never
 *   a shared resume into a mid-initialize engine — and a background during
 *   startup suspends/drains the actual engine once initialization commits.
 *
 * Admission: business work only while `KeeAdmissionControl` is `active`.
 * No background-residency promises.
 */
public final class KeeTrustedRuntime {
  public typealias ResultTransferRelease = (String, String) -> Void
  public let queue: DispatchQueue
  public let admission: KeeAdmissionControl
  /** Nil exactly when the application container is unresolvable — a
   *  fail-closed state, never a temp fallback. */
  public let container: KeeCoContainer?

  /**
   * The secure-storage edge, INJECTED: production passes the default
   * store; every test harness passes its own fake backend and/or
   * uniquely-owned service name, so no verification path touches the
   * production Keychain namespace (the availability probe included).
   */
  private let keychainStore: KeeKeychainStore

  /**
   * Optional native credential vault (phase 4C3B) handed to the engine at
   * adoption so the private trusted JSC gets the synchronous native
   * `secrets.seal`/`secrets.open` facility. Nil — the default — keeps the
   * facility absent (the explicit-unwired-fixture contract). Production
   * (KeeCoAppHost) passes ONE vault built over the SAME store as
   * `keychainStore`, so the storage facts and the key authority share one
   * owner. Rotation stays native-only; the master key never crosses to JS.
   */
  private let nativeVault: KeeCredentialVault?

  /**
   * Injectable SQLite-edge seam over the owner database (tests substitute
   * failure-injecting edges for close-honesty coverage). Nil — the
   * production default — uses the real `KeeSqliteDatabaseEdge`.
   */
  private let edgeFactory: ((KeeSqliteDatabase) -> KeeTrustedSqliteEdge)?

  /**
   * Optional clock injected into the shared engine (identity epoch ms).
   * Nil — the production default — uses the wall clock.
   */
  private let networkConfiguration: URLSessionConfiguration
  private let engineClock: (() -> Double)?

  /** Lifecycle phase visible in facts; never a promise about iOS scheduling. */
  public enum Phase: String {
    case idle
    case starting
    case running
    case failed
    case shutDown
  }

  /**
   * Outcome of the background drain after `suspendForBackground`.
   * `.expired` is an honest non-result: the deadline (monotonic check)
   * elapsed before the drain settled — admission remains closed and
   * nothing is claimed about earlier work; it may still be running.
   * `.failed(code)` reports an ACTUAL shared suspend/drain failure with
   * its sanitized code — likewise no stop and no reopen.
   */
  public enum DrainOutcome: Equatable {
    case drained
    case expired
    case failed(String)
  }

  /**
   * Explicit shutdown outcome. `.closed` is a TRUE stop-confirm: the
   * shared engine closed AND the raw SQLite handle reports closed.
   * `.closeFailed(code)` is an explicit failure or outcome-unknown — the
   * handles are RETAINED and retryable, and no resource is dropped or
   * claimed closed.
   */
  public enum ShutdownOutcome: Equatable {
    case closed
    case closeFailed(String)
  }

  /** Documented shared trusted ABI version (TRUSTED-ABI.md, string form). */
  public static let trustedAbiVersion = "1.0"

  private let lock = NSLock()
  private var phase: Phase = .idle
  private var snapshot: Facts
  private var pendingAsync = 0
  /** Start completions chained to the in-flight startup (under `lock`). */
  private var startCompletions: [(Facts) -> Void] = []
  /** Queue-confined owner resources (never touched off `queue`). The engine
   *  accessor is INTERNAL (read-only) purely so the unit tests can release
   *  their own labeled carrier-control fixtures; production never reads it. */
  internal private(set) var engine: KeeTrustedAbiEngine?
  private var sqliteHandle: KeeSqliteDatabase?
  private var fileStore: KeePrivateFileStore?
  private var edge: KeeTrustedSqliteEdge?
  /** Queue-confined secure-storage probe results from the live startup. */
  private var probedSecureAvailable = false
  private var probedSecureLocked = false
  private var probedSecureFailure: String?
  /**
   * Queue-confined shared-suspend machine:
   * idle → suspending → draining → suspended → resuming → idle. Only
   * transitions on `queue`; drives which shared lifecycle calls are VALID
   * to issue. `.suspended` is a POST-CONDITION, never a midpoint (phase
   * 4C1R2 finding 1): it is entered only after the ACTUAL shared drain
   * settled, and `.resuming` is held through the owner.current
   * revalidation — while any shared Promise of the chain is unresolved the
   * machine stays busy so no reconciler can act on stale state.
   */
  private enum SharedSuspendState {
    case idle
    case suspending
    case draining
    case suspended
    case interrupted(String)
    case resuming
  }
  private var sharedSuspendState: SharedSuspendState = .idle
  /** Queue-confined: the last ACTUAL shared drain failure while suspended
   *  (nil = the settled chain ended drained). A later background caller is
   *  told this honest failure, never a `.drained` inherited from the
   *  pre-failure state. Cleared by a settled drain or a resume. */
  private var drainFailureCode: String?
  /** Queue-confined: the shared `initialize` actually succeeded, so the
   *  engine's suspend/resume/drain lifecycle applies to it. */
  private var sharedEngineInitialized = false
  /** Queue-confined attempt bounds: the intent GENERATION whose suspend /
   *  resume attempt last ran (a repeated public lifecycle call bumps the
   *  generation, authorizing exactly one new attempt per call). */
  private var suspendAttemptGeneration = -1
  private var resumeAttemptGeneration = -1

  // LATEST-INTENT lifecycle reconciliation (phase 4C1R1 findings 1, 2, 8),
  // all under `lock`:
  /** The latest desired lifecycle (`active` = foreground). */
  private enum LifecycleIntent {
    case active
    case background
  }
  private var lifecycleIntent: LifecycleIntent = .active
  /** Bumped by every public suspend/resume call; authorizes one new shared
   *  attempt per call so a failing chain can never retry-loop. */
  private var intentGeneration = 0
  /** Single-flight flag: at most ONE reconciler block is ever queued. */
  private var reconcileScheduled = false
  /** Bounded per-caller drain waiters (each with its own deadline). */
  private var drainWaiters: [DrainWaiterBox] = []
  /** Accepted-but-not-yet-dispatched public shutdown blocks (bounded). */
  private var pendingShutdownBlocks = 0

  /**
   * The ONE serialized close chain (phase 4C1R1 finding 4/5), queue-confined:
   * every shutdown and every partial-start cleanup joins this chain instead
   * of racing its own teardown.
   */
  private enum CloseChainState {
    case none
    case inFlight
    case closed
    case failed(String)
  }
  private var closeChain: CloseChainState = .none
  /** Bounded waiters for the chain (under `lock`). */
  private var closeWaiters: [(ShutdownOutcome) -> Void] = []

  private static let maxPendingAsync = 64
  private static let maxChainedStartCompletions = 64
  private static let maxDrainWaiters = 64
  private static let maxCloseWaiters = 64
  private static let maxPendingShutdownBlocks = 64
  /** Native deadline for shared entry invocations (the public default; a
   *  public constant because it IS the public default argument). */
  public static let invokeDeadlineMs = 15_000
  /** Mirrors the shared engine's documented invoke deadline maximum: a
   *  public deadline outside it is refused BEFORE queueing, never silently
   *  coerced (phase 4C1R2 finding 4). */
  private static let maxInvokeDeadlineMs = 3_600_000

  /**
   * TEST-ONLY injection seam (clearly labeled, phase 4C1R1 finding 9): a
   * patch source forwarded to the shared engine's `patchSource` so unit
   * tests can inject deterministic controlled Promise/gate fixtures THROUGH
   * the actual packaged carrier. No production caller passes it — nothing
   * in (or reachable from) the production UI ever supplies script source.
   */
  private let carrierPatchSource: String?

  /**
   * TEST-ONLY probe (labeled seam, phase 4C1R2 finding 1): the shared-suspend
   * machine's current phase ("idle" / "suspending" / "draining" / "suspended"
   * / "resuming" / "unavailable" before the engine exists) so conformance
   * tests can assert the chain stays BUSY while a real shared Promise is
   * unresolved. Production never calls it. Synchronous barrier: never call
   * it while the owner queue is suspended.
   */
  internal func probeSharedSuspendPhaseForTesting() -> String {
    var phaseName = "unavailable"
    queue.sync {
      switch sharedSuspendState {
      case .idle: phaseName = "idle"
      case .suspending: phaseName = "suspending"
      case .draining: phaseName = "draining"
      case .suspended: phaseName = "suspended"
      case .interrupted: phaseName = "interrupted"
      case .resuming: phaseName = "resuming"
      }
    }
    return phaseName
  }

  public init(
    container: KeeCoContainer? = KeeCoContainer.standard(),
    keychainStore: KeeKeychainStore = KeeKeychainStore(),
    edgeFactory: ((KeeSqliteDatabase) -> KeeTrustedSqliteEdge)? = nil,
    nativeVault: KeeCredentialVault? = nil,
    engineClock: (() -> Double)? = nil,
    carrierPatchSource: String? = nil,
    networkConfiguration: URLSessionConfiguration = .ephemeral
  ) {
    self.container = container
    self.keychainStore = keychainStore
    self.nativeVault = nativeVault
    self.edgeFactory = edgeFactory
    self.engineClock = engineClock
    self.carrierPatchSource = carrierPatchSource
    self.networkConfiguration = networkConfiguration
    queue = DispatchQueue(label: "co.keeco.trusted", qos: .userInitiated)
    admission = KeeAdmissionControl()
    snapshot = Facts(
      admission: "active",
      identityReady: false,
      engineStatus: "unavailable",
      engineReason: "not_started",
      abiVersion: Self.trustedAbiVersion,
      sqliteOpen: false,
      secureStorageAvailable: false,
      secureStorageLocked: false,
      privateFilesAvailable: false,
      phase: KeeTrustedRuntime.Phase.idle.rawValue,
      started: false,
      bootstrapErrorCode: container == nil
        ? KeeCoHostErrorCode.hostNotStarted.rawValue : nil,
      lifecycleFailureCode: nil
    )
  }

  /** Honest, UI-safe facts for the host status surface. No paths, no
   *  secrets. Capability fields report PROBE results (a real read against
   *  the injected store), never the mere existence of a store object. */
  public struct Facts {
    public var admission: String
    /** True only from a REAL successful sanitized account view. */
    public var identityReady: Bool
    /** `ready` | `unavailable` | `closed` (derived, sanitized). */
    public var engineStatus: String
    /** Sanitized reason token; engine failure codes, never raw text. */
    public var engineReason: String
    /** Documented shared ABI version this runtime speaks. */
    public var abiVersion: String
    public var sqliteOpen: Bool
    public var secureStorageAvailable: Bool
    /** Locked and absent are distinct facts; neither implies the other. */
    public var secureStorageLocked: Bool
    public var privateFilesAvailable: Bool
    public var phase: String
    public var started: Bool
    public var bootstrapErrorCode: String?
    /** Last sanitized suspend/resume/close failure code, if any. */
    public var lifecycleFailureCode: String?
  }

  /** Nonblocking snapshot: reads the lock-guarded copy and overlays the
   *  LIVE phase/admission under the same lock, so the reported phase can
   *  never lag a transition. Never touches the trusted queue. */
  public func facts() -> Facts {
    lock.lock()
    var facts = snapshot
    let livePhase = phase
    lock.unlock()
    facts.phase = livePhase.rawValue
    facts.admission = admission.currentState.rawValue
    return facts
  }

  private func publishFacts(_ update: (inout Facts) -> Void) {
    lock.lock()
    update(&snapshot)
    lock.unlock()
  }

  // MARK: - Startup

  /**
   * Asynchronous startup. The completion runs on the main queue with the
   * post-start facts, including the honest failure state (container
   * unresolvable / owner resource failed / explicit identity-unavailable
   * reasons), and fires exactly once per caller. A `start()` while a
   * startup is in flight CHAINS to it (bounded; overflow callers get the
   * current snapshot immediately). After running/failed/shut-down the call
   * completes immediately. A start after shutdown never resurrects the
   * runtime. Startup never blocks the main thread.
   */
  public func start(completion: ((Facts) -> Void)? = nil) {
    lock.lock()
    switch phase {
    case .idle:
      phase = .starting
      if let completion { startCompletions.append(completion) }
      lock.unlock()
      queue.async {
        // Strong self on purpose (phase 3D): the runtime is retained until
        // startup completes, so a registered start completion can never be
        // silently abandoned by the owner dropping the last reference while
        // the startup block is still queued or running.
        self.runStart()
      }
    case .starting:
      guard let completion else {
        lock.unlock()
        return
      }
      if startCompletions.count < Self.maxChainedStartCompletions {
        startCompletions.append(completion)
        lock.unlock()
      } else {
        // Bounded chains: an overflow caller gets the CURRENT snapshot now
        // instead of an unbounded wait list (documented policy, above).
        lock.unlock()
        let facts = facts()
        DispatchQueue.main.async { completion(facts) }
      }
    case .running, .failed, .shutDown:
      lock.unlock()
      guard let completion else { return }
      let facts = facts()
      DispatchQueue.main.async { completion(facts) }
    }
  }

  /** The queued startup body. Anything other than a still-current
   *  `.starting` phase (a shutdown committed terminal intent) aborts
   *  without opening anything. */
  private func runStart() {
    lock.lock()
    let livePhase = phase
    lock.unlock()
    guard livePhase == .starting else {
      completeStartWaiters()
      return
    }
    guard let container else {
      finishStart(
        failure: KeeCoHostError(
          code: .hostNotStarted, detail: "application container unavailable"
        )
      )
      return
    }
    do {
      try FileManager.default.createDirectory(
        at: container.root,
        withIntermediateDirectories: true,
        attributes: [.posixPermissions: 0o700]
      )
      let database = try KeeSqliteDatabase(path: container.databaseURL.path)
      let files: KeePrivateFileStore
      do {
        files = try KeePrivateFileStore(rootDirectory: container.filesDirectory)
      } catch {
        // Partial-start cleanup goes through the CONFIRMED close chain
        // (phase 4C1R1 finding 5): the handle is handed over for an honest
        // closeReportingFailure outcome — never a blind nonthrowing close
        // followed by closed claims.
        sqliteHandle = database
        throw error
      }

      // REAL capability probe against the INJECTED store: a read of a key
      // the host never writes distinguishes available / locked / failed.
      var available = false
      var locked = false
      var probeFailure: String?
      do {
        _ = try keychainStore.get("keeco.availability-probe")
        available = true
      } catch let error as KeeCoHostError where error.code == .keychainLocked {
        locked = true
      } catch {
        probeFailure = (error as? KeeCoHostError)?.code.rawValue ?? "keychain_failed"
      }

      // Commit the owner handles only while this startup is still the
      // current intention: a shutdown that landed mid-open must not be
      // overwritten, and OPEN facts are published only after the final
      // commit succeeds — a superseded startup publishes CLOSED facts
      // before its waiters run.
      lock.lock()
      let stillCurrent = (phase == .starting)
      if stillCurrent {
        sqliteHandle = database
        fileStore = files
        probedSecureAvailable = available
        probedSecureLocked = locked
        probedSecureFailure = probeFailure
      }
      lock.unlock()
      guard stillCurrent else {
        // Partial-open cleanup: hand the opened handles to the terminal
        // owner — the CONFIRMED close chain releases them (finding 5); this
        // superseded startup never runs its own second cleanup against it.
        sqliteHandle = database
        fileStore = files
        supersededStartupTeardown()
        return
      }
      adoptAndInitialize()
    } catch let error as KeeCoHostError {
      finishStart(failure: error)
    } catch {
      finishStart(
        failure: KeeCoHostError(code: .hostNotStarted, detail: "container open failed")
      )
    }
  }

  /**
   * On-queue continuation: adopt the ACTUAL shared carrier (or record its
   * honest absence), then await the shared `initialize`. Runs on `queue`;
   * every async hop re-checks terminal intent before acting.
   */
  private func adoptAndInitialize() {
    guard let container else {
      commitStartup(identityReady: false, reason: "container_unavailable")
      return
    }
    // The ACTUAL packaged shared carrier (TRUSTED-ABI.md artifact), loaded
    // ONLY from the app bundle — never a string from outside.
    guard
      let source = KeeTrustedAbiEngine.carrierSource(
        bundle: .main, resource: container.bundleResourceName
      )
    else {
      engine = nil
      edge = nil
      commitStartup(identityReady: false, reason: "shared_bundle_absent")
      return
    }
    guard let database = sqliteHandle else {
      commitStartup(identityReady: false, reason: "container_unavailable")
      return
    }
    let openedEdge = edgeFactory?(database) ?? KeeSqliteDatabaseEdge(database: database)
    // The engine adopts THIS runtime's queue (single owner queue for JSC,
    // SQLite and native edges); the engine's own per-instance queue
    // identity makes the on-queue adoption call safe (no same-queue sync).
    // `carrierPatchSource` is nil in production (see its declaration).
    let openedEngine = KeeTrustedAbiEngine(
      carrierSource: source,
      patchSource: carrierPatchSource,
      sqlite: openedEdge,
      nativeVault: nativeVault,
      networkConfiguration: networkConfiguration,
      queue: queue,
      clock: engineClock ?? { Date().timeIntervalSince1970 * 1000 }
    )
    edge = openedEdge
    engine = openedEngine
    // Phase 4C2: the carrier's reserved native-bridge entry reads the
    // runtime's LIVE admission + native-derived capabilities through this
    // seam at dispatch time (on the engine queue). `facts()` is a
    // nonblocking lock-guarded snapshot, so the closure never hops queues
    // or blocks — the engine's seam contract.
    openedEngine.asyncFailureHandler = { [weak self] in
      self?.publishFacts { facts in
        facts.identityReady = false
        facts.engineStatus = "unavailable"
        facts.engineReason = "trusted_async_failed"
        facts.lifecycleFailureCode = "trusted_async_failed"
      }
    }
    openedEngine.bridgeContextProvider = { [weak self] in
      self?.nativeBridgeContextJSON() ?? ""
    }

    guard case .adopted = openedEngine.adoption else {
      guard case .refused(let code, _) = openedEngine.adoption else {
        commitStartup(identityReady: false, reason: "engine_not_constructed")
        return
      }
      // Adoption refusal is explicit; the unadopted engine stays retained
      // for best-effort teardown at shutdown (it may hold a partially
      // built JSContext), and identity is NOT ready.
      commitStartup(identityReady: false, reason: code)
      return
    }

    guard startupStillCurrent() else {
      supersededStartupTeardown()
      return
    }
    openedEngine.initialize { result in
      // Completion on the main queue (engine contract); hop back to the
      // owner queue before touching runtime state.
      self.queue.async {
        switch result {
        case .failure(let failure):
          // Fail-closed initialize releases the resources it acquired; the
          // engine stays retained for the confirmed close at shutdown, and
          // the raw facts derive from the actual handle state below.
          self.commitStartup(identityReady: false, reason: failure.code)
        case .success:
          // The engine's shared suspend/resume/drain lifecycle applies from
          // here on — including to a background intent recorded mid-startup.
          self.sharedEngineInitialized = true
          self.bootstrapIdentity()
        }
      }
    }
  }

  /**
   * On-queue continuation: run the shared `owner.bootstrap` entry and
   * publish identity readiness ONLY from a real successful sanitized view.
   */
  private func bootstrapIdentity() {
    guard let engine else {
      commitStartup(identityReady: false, reason: "engine_not_constructed")
      return
    }
    guard startupStillCurrent() else {
      supersededStartupTeardown()
      return
    }
    engine.invoke(
      "owner.bootstrap",
      payloadJSON: nil,
      deadlineMs: Self.invokeDeadlineMs * 4 // first-run schema work budget
    ) { settlement in
      self.queue.async {
        let readiness = Self.accountViewReadiness(
          settlement.resultJSON,
          failureCode: settlement.isFailure ? settlement.failureCode : nil
        )
        self.commitStartup(identityReady: readiness.ready, reason: readiness.reason)
      }
    }
  }

  /**
   * Readiness check of the sanitized account view (TRUSTED-ABI.md §4),
   * shared by startup bootstrap and post-resume revalidation. A JSON `null`
   * view is the DOCUMENTED honest absence (dangling owner binding / cleared
   * session); a missing/null/damaged `scope` projection is likewise NOT
   * ready (phase 4C1R1 finding 6): honest absence can never make the
   * account usable, and no business identity is invented here. Extra fields
   * are tolerated (the ABI extends additively); no secret, token, path or
   * SQL is ever expected or retained.
   */
  private static func accountViewReadiness(
    _ resultJSON: String?,
    failureCode: String?
  ) -> (ready: Bool, reason: String) {
    if let failureCode {
      return (false, failureCode)
    }
    guard
      let text = resultJSON,
      let data = text.data(using: .utf8),
      // `fragmentsAllowed`: the DOCUMENTED absent identity is the valid JSON
      // fragment `null` — without this the parse itself fails and a real
      // absent session would be misclassified as `identity_view_invalid`
      // before the NSNull branch could classify it (4C1R4 finding 1).
      // Object/owner validation below is unchanged.
      let value = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
    else { return (false, "identity_view_invalid") }
    if value is NSNull {
      return (false, "identity_absent")
    }
    guard let object = value as? [String: Any] else {
      return (false, "identity_view_invalid")
    }
    guard object["kind"] as? String == "local-owner",
      let deviceId = object["deviceId"] as? String, !deviceId.isEmpty,
      let ownerId = object["ownerId"] as? String, !ownerId.isEmpty else {
      return (false, "identity_view_invalid")
    }
    guard
      let owner = object["scope"] as? [String: Any],
      owner["status"] as? String == "active",
      let tenantId = owner["tenantId"] as? String, !tenantId.isEmpty,
      let userId = owner["userId"] as? String,
      !userId.isEmpty
    else { return (false, "owner_projection_unavailable") }
    return (true, "ready")
  }

  private func startupStillCurrent() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return phase == .starting
  }

  /** Final startup commit: `.running` with explicit identity facts, or the
   *  superseded path when terminal intent landed mid-startup. */
  private func commitStartup(identityReady: Bool, reason: String) {
    lock.lock()
    let stillCurrent = (phase == .starting)
    if stillCurrent {
      phase = .running
    }
    lock.unlock()
    guard stillCurrent else {
      supersededStartupTeardown()
      return
    }
    // Resource facts derive from the ACTUAL raw state (finding 6): a failed
    // initialize may already have released the raw binding — an open fact is
    // only published while the live handle contradicts nothing.
    let databaseOpen = sqliteHandle.map { !$0.isClosed } ?? false
    publishFacts { facts in
      facts.sqliteOpen = databaseOpen
      facts.privateFilesAvailable = fileStore != nil
      facts.secureStorageAvailable = probedSecureAvailable
      facts.secureStorageLocked = probedSecureLocked
      if let probeFailure = probedSecureFailure {
        facts.bootstrapErrorCode = facts.bootstrapErrorCode ?? probeFailure
      }
      facts.identityReady = identityReady
      facts.engineStatus = identityReady ? "ready" : "unavailable"
      facts.engineReason = reason
      if !identityReady {
        facts.bootstrapErrorCode = facts.bootstrapErrorCode ?? reason
      }
      facts.lifecycleFailureCode = nil
      facts.started = true
    }
    completeStartWaiters()
    // A background/foreground recorded mid-startup is honored NOW that the
    // engine's actual state is known (finding 2): the reconciler either runs
    // the real shared suspend/drain chain or reopens admission only when
    // still consistent with the latest intent.
    requestReconcile()
  }

  /** Completes every chained start waiter exactly once, on the main queue,
   *  with the facts as they stand AFTER the transition that reports them. */
  private func completeStartWaiters() {
    lock.lock()
    let waiters = startCompletions
    startCompletions = []
    lock.unlock()
    guard !waiters.isEmpty else { return }
    let facts = facts()
    for waiter in waiters {
      DispatchQueue.main.async { waiter(facts) }
    }
  }

  /** Failed-start common path: the CONFIRMED close chain releases whatever
   *  the partial start opened (finding 5), honest failure facts are
   *  published from the actual live state, and waiters complete exactly
   *  once. A shutdown that already committed terminal intent is never
   *  overwritten with `.failed`. */
  private func finishStart(failure: KeeCoHostError) {
    lock.lock()
    let committedPhase: Phase = (phase == .shutDown) ? .shutDown : .failed
    phase = committedPhase
    lock.unlock()
    publishFacts { facts in
      // Honest LIVE facts at delivery time: the close chain may still be
      // flushing; it publishes the final closed (or close-failed) facts.
      facts.sqliteOpen = self.sqliteHandle.map { !$0.isClosed } ?? false
      facts.privateFilesAvailable = false
      facts.secureStorageAvailable = false
      facts.secureStorageLocked = false
      facts.identityReady = false
      facts.engineStatus = "unavailable"
      facts.engineReason = failure.code.rawValue == "host_not_started"
        ? "container_unavailable" : "container_open_failed"
      facts.bootstrapErrorCode = failure.code.rawValue
      facts.started = true
    }
    // Waiters complete FIRST with the live failure facts (the chain may
    // still be flushing); then confirmed cleanup ownership joins (or
    // starts) the ONE close chain — never a blind nonthrowing teardown
    // racing a real shutdown. The chain publishes the terminal facts when
    // its close actually settles.
    completeStartWaiters()
    beginOrJoinClose(completion: nil, explicitRetry: false)
  }

  /** Startup superseded by terminal intent: the terminal owner — the ONE
   *  confirmed close chain — releases the partial state and publishes the
   *  final (honestly closed or close-failed) facts itself; this startup
   *  first publishes the ACTUAL live resource facts (an unresolved close
   *  must not deliver a stale closed-looking snapshot) and completes its
   *  waiters with those honest facts BEFORE joining the chain (finding 5:
   *  no second cleanup can race the shutdown that superseded it, and a
   *  late startup callback never auto-retries a failed terminal close). */
  private func supersededStartupTeardown() {
    publishLiveResourceFacts()
    completeStartWaiters()
    beginOrJoinClose(completion: nil, explicitRetry: false)
  }

  /** On-queue: refresh the resource facts from the ACTUAL raw handle state
   *  (never an inherited snapshot that predates the opened handles). */
  private func publishLiveResourceFacts() {
    let databaseOpen = sqliteHandle.map { !$0.isClosed } ?? false
    publishFacts { facts in
      facts.sqliteOpen = databaseOpen
      facts.privateFilesAvailable = fileStore != nil
    }
  }

  // MARK: - Request cancellation

  /**
   * Cancellation handle for one asynchronous request, distinct from a
   * stop-CONFIRM: it abandons one callback without touching the runtime or
   * other requests. Observed at the dispatch boundary — a request cancelled
   * before its work starts never runs it — AND bound ATOMICALLY to the
   * actual engine correlation token once the inner dispatch happens (phase
   * 4C1R1 finding 7), so a cancel that lands between the outer queue block
   * and the engine's inner dispatch still reaches the real engine
   * cancellation; the reported disposition is always the engine's actual
   * settlement, never a fabricated stop.
   */
  public final class RequestToken: @unchecked Sendable {
    private let tokenLock = NSLock()
    private var cancelled = false
    private var bound: (engine: KeeTrustedAbiEngine, token: String)?
    public func cancel() {
      tokenLock.lock()
      cancelled = true
      let bound = self.bound
      tokenLock.unlock()
      if let bound {
        bound.engine.cancel(token: bound.token) { _ in }
      }
    }
    public var isCancelled: Bool {
      tokenLock.lock()
      defer { tokenLock.unlock() }
      return cancelled
    }
    /** Binds the handle to the engine's actual correlation token. A cancel
     *  that already happened is forwarded immediately — atomically, so no
     *  cancellation window is lost. */
    fileprivate func bind(engine: KeeTrustedAbiEngine, token: String) {
      tokenLock.lock()
      bound = (engine, token)
      let alreadyCancelled = cancelled
      tokenLock.unlock()
      if alreadyCancelled {
        engine.cancel(token: token) { _ in }
      }
    }
    /** Releases the engine binding at the request's terminal delivery (the
     *  review's retention note): a caller holding a settled token must not
     *  keep the engine — and its JavaScript context — alive. */
    fileprivate func settle() {
      tokenLock.lock()
      bound = nil
      tokenLock.unlock()
    }
  }

  // MARK: - Admitted work

  /**
   * Runs one unit of trusted work under admission, asynchronously. The
   * admission and phase checks run ON the queue so a suspend/shutdown
   * issued while this call waits is honored fail-closed. The completion
   * runs on the main queue, exactly once, in submission order. Work never
   * runs when the runtime vanished or is not `running`. See the class docs
   * for what `maxPendingAsync` does and does not bound.
   */
  public func performAdmitted(
    _ work: @escaping () throws -> Void,
    completion: ((Result<Void, KeeCoHostError>) -> Void)? = nil
  ) {
    submitAdmitted(
      token: nil,
      label: "work",
      work: { try work(); return nil },
      completion: { result, failure in
        // Delivered on the main queue by submitAdmitted, exactly once — no
        // second dispatch (a re-dispatch could land after a stop-confirm).
        guard let completion else { return }
        if let failure {
          completion(.failure(failure))
        } else {
          completion(.success(()))
        }
      }
    )
  }

  /**
   * Host-neutral asynchronous trusted invocation over the ACTUAL shared
   * engine. The envelope is deliberately content-free — an entry name and
   * one JSON payload in, one JSON value out — so no private wire or domain
   * schema lives here; the native host assigns no account, session or run
   * identifiers anywhere (the shared engine owns identity minting).
   *
   * Without a live engine (shared bundle absent / never constructed) every
   * invocation honestly refuses with `runtime_unavailable`; an engine
   * settlement failure maps to the sanitized shared failure code — no
   * fabricated responses. Cancelling the returned token abandons THIS
   * request only; shutdown completes it with `host_shutdown` instead.
   */
  @discardableResult
  public func invokeTrusted(
    _ entry: String,
    payloadJSON: String?,
    deadlineMs: Int = KeeTrustedRuntime.invokeDeadlineMs,
    completion: @escaping (Result<String?, KeeCoHostError>) -> Void
  ) -> RequestToken {
    let token = RequestToken()
    // Range validation BEFORE queueing (finding 4): an out-of-range public
    // deadline is refused immediately and exactly once — never silently
    // coerced toward a different budget.
    guard deadlineMs > 0, deadlineMs <= Self.maxInvokeDeadlineMs else {
      DispatchQueue.main.async {
        completion(
          .failure(
            KeeCoHostError(
              code: .hostCallNotAvailable, detail: "deadline_ms_out_of_range"
            )
          )
        )
      }
      return token
    }
    submitAdmittedInvoke(
      token: token,
      entry: entry,
      payloadJSON: payloadJSON,
      // ABSOLUTE monotonic deadline captured at PUBLIC submission (finding
      // 7): the wait for the runtime's outer queue block consumes budget
      // like any other wait — only the REMAINING budget reaches the engine.
      deadlineAt: DispatchTime.now() + .milliseconds(deadlineMs),
      completion: completion
    )
    return token
  }

  /** How a submitted invoke treats admission (phase 4C2). */
  private enum InvokeGate {
    /** Business trusted entry: admission must be `active` — fail-closed
     *  while suspended or shut down. */
    case admittedEntry
    /** Reserved native-bridge entry: admission is NOT hard-refused. The
     *  LIVE admission and native-derived capabilities cross to the carrier
     *  at dispatch time through the engine's bridge-context seam, so the
     *  shared dispatcher's built-in `host.describe` handshake stays served
     *  while suspended/unready while domain handlers require a ready owner
     *  and active admission (the dispatcher then answers
     *  `operation_unavailable`). */
    case nativeBridgeEnvelope
  }

  /**
   * Reserved carrier entry the WK→shared native bridge pipe travels on
   * (phase 4C2). MUST stay identical to `BRIDGE_ENTRY` in
   * App/TrustedCarrier/keeco-trusted-carrier.ts: the engine forwards entry
   * names verbatim, the shared host has no such registered entry, and only
   * the carrier's interception serves the name (with the SHARED
   * `createMobileNativeBridgeHost` dispatcher). It is a transport name
   * only — no shared rule is duplicated here.
   */
  public static let nativeBridgeEntry = "native.bridge"

  /**
   * One WK-side shared-native-bridge envelope (the shared protocol's
   * request JSON, exactly as the web client authored it) through the SAME
   * submission machinery as `invokeTrusted`: bounded pending slots, the
   * absolute queue-inclusive deadline, exactly-once completion, the
   * cancellation token binding and the shutdown ordering. Two deliberate
   * differences, both the shared bridge contract's own:
   *
   * - admission is not hard-refused (see `InvokeGate.nativeBridgeEnvelope`):
   *   the LIVE admission and native-derived capabilities cross to the
   *   carrier at dispatch time, so `host.describe` answers truthfully while
   *   identity is unready or admission is suspended, while every DOMAIN
   *   operation requires a ready owner and active admission (the dispatcher answers
   *   `operation_unavailable` — never a fake value, never execution).
   * - on success the completion receives the dispatcher's response envelope
   *   JSON (a shared `result` or `failure` envelope); a trusted-level
   *   refusal surfaces as `KeeCoHostError`, which the plugin answers with a
   *   FIXED generic native code — no shared response schema is implemented
   *   in Swift.
   */
  @discardableResult
  public func submitNativeBridgeEnvelope(
    _ envelopeJSON: String,
    deadlineMs: Int = KeeTrustedRuntime.invokeDeadlineMs,
    waitForStartup: Bool = false,
    resultTransferCleanup: ((@escaping ResultTransferRelease) -> Void)? = nil,
    completion: @escaping (Result<String, KeeCoHostError>) -> Void
  ) -> RequestToken {
    let token = RequestToken()
    // Same range rule as invokeTrusted: an out-of-range public deadline is
    // refused immediately and exactly once, never silently coerced.
    guard deadlineMs > 0, deadlineMs <= Self.maxInvokeDeadlineMs else {
      DispatchQueue.main.async {
        completion(
          .failure(
            KeeCoHostError(code: .hostCallNotAvailable, detail: "deadline_ms_out_of_range")
          )
        )
      }
      return token
    }
    let deadlineAt = DispatchTime.now() + .milliseconds(deadlineMs)
    let submit = {
      self.submitAdmittedInvoke(
        token: token,
        entry: Self.nativeBridgeEntry,
        payloadJSON: envelopeJSON,
        deadlineAt: deadlineAt,
        gate: .nativeBridgeEnvelope,
        resultTransferCleanup: resultTransferCleanup
      ) { result in
        switch result {
        case .failure(let error):
          completion(.failure(error))
        case .success(let json?):
          completion(.success(json))
        case .success(nil):
          completion(
            .failure(KeeCoHostError(code: .runtimeUnavailable, detail: "bridge_dispatch_absent"))
          )
        }
      }
    }
    // The first handshake can arrive before JavaScriptCore has installed its dispatcher.
    // Join the bounded startup wait without resetting the request deadline.
    if waitForStartup && facts().phase == Phase.starting.rawValue {
      start { _ in submit() }
    } else {
      submit()
    }
    return token
  }

  /**
   * Fixed-shape JSON the carrier's SHARED dispatcher consumes (phase 4C2):
   * the live admission state and the native-derived capability facts.
   * Capabilities are PROBE results (real SQLite/Keychain/files facts),
   * never existence claims; `offline_pending_queue` and `local_execution`
   * stay false — this host has neither facility and never advertises one.
   * `verified_mobile_runtime` is the READINESS fact the shared UI's
   * transport consumes: true only from an ACTUAL ready identity on a
   * running runtime with active admission — false while identity is
   * unready, admission suspended, or the runtime is expired/closing.
   */
  private func nativeBridgeContextJSON() -> String {
    let facts = facts()
    let verifiedMobileRuntime =
      facts.identityReady
      && facts.phase == KeeTrustedRuntime.Phase.running.rawValue
      && facts.admission == KeeCoAdmissionState.active.rawValue
    let capabilities: [String: Any] = [
      "verified_mobile_runtime": verifiedMobileRuntime,
      "local_sqlite": facts.sqliteOpen,
      "private_files": facts.privateFilesAvailable,
      "os_secure_storage": facts.secureStorageAvailable,
      "offline_pending_queue": false,
      "local_execution": false
    ]
    let context: [String: Any] = [
      "admissible": verifiedMobileRuntime,
      "capabilities": capabilities
    ]
    guard
      let data = try? JSONSerialization.data(withJSONObject: context),
      let text = String(data: data, encoding: .utf8)
    else {
      // Fixed shape built from Swift-native values only — unreachable, but
      // the honest degradation is "no context" (handshake-only dispatch),
      // never an invented capability.
      return ""
    }
    return text
  }

  private func submitAdmittedInvoke(
    token: RequestToken?,
    entry: String,
    payloadJSON: String?,
    deadlineAt: DispatchTime,
    gate: InvokeGate = .admittedEntry,
    resultTransferCleanup: ((@escaping ResultTransferRelease) -> Void)? = nil,
    completion: @escaping (Result<String?, KeeCoHostError>) -> Void
  ) {
    lock.lock()
    if pendingAsync >= Self.maxPendingAsync {
      lock.unlock()
      // Refusal is an immediate, exactly-once completion (not queued work):
      // it does not consume a pending slot, and per the class docs the
      // bound caps in-flight WORK, not total completions.
      let error = KeeCoHostError(
        code: .hostCallNotAvailable, detail: "too many pending invoke completions"
      )
      DispatchQueue.main.async { completion(.failure(error)) }
      return
    }
    pendingAsync += 1
    // Captured at PUBLIC submission (4C1R4 finding 3): a request submitted
    // AFTER a shutdown defers its refusal until that close attempt's ACTUAL
    // outcome; one submitted BEFORE keeps the immediate-refusal contract.
    let submittedAfterShutdown = phase == .shutDown
    lock.unlock()

    queue.async { [weak self] in
      // Refusal delivery helper: exactly-once on the main queue; the
      // pending slot is held until ACTUAL delivery.
      func refuse(_ failure: KeeCoHostError) {
        DispatchQueue.main.async { [weak self] in
          self?.releasePending()
          completion(.failure(failure))
        }
      }
      if token?.isCancelled == true {
        refuse(KeeCoHostError(code: .hostCallNotAvailable, detail: "request_cancelled"))
        return
      }
      guard let self else {
        // The runtime vanished: typed refusal — never a silent success.
        refuse(KeeCoHostError(code: .hostShutdown, detail: "runtime_released"))
        return
      }
      self.lock.lock()
      let livePhase = self.phase
      self.lock.unlock()
      guard livePhase == .running else {
        if livePhase == .shutDown && submittedAfterShutdown {
          // Refused only AFTER the actual close attempt's result (success or
          // explicit failure) — never overtaking that shutdown's
          // stop-confirm, never silently dropped, never an implicit retry.
          self.refuseAfterCloseOutcome { [weak self] _ in
            self?.releasePending()
            completion(.failure(KeeCoHostError(code: .hostShutdown, detail: "runtime_released")))
          }
          return
        }
        refuse(
          KeeCoHostError(
            code: livePhase == .shutDown ? .hostShutdown : .hostNotStarted,
            detail: "runtime_not_running"
          )
        )
        return
      }
      // Admission gate per route (see InvokeGate): business entries fail
      // closed here; the reserved bridge entry defers the decision to the
      // carrier's dispatch-time context read (describe stays served).
      if gate == .admittedEntry {
        do {
          try self.admission.admit()
        } catch let error as KeeCoHostError {
          refuse(error)
          return
        } catch {
          refuse(KeeCoHostError(code: .hostCallNotAvailable, detail: "admission refused"))
          return
        }
      }
      guard let engine = self.engine else {
        refuse(KeeCoHostError(code: .runtimeUnavailable, detail: "shared_bundle_absent"))
        return
      }
      // Only the REMAINING budget reaches the engine, and a fully consumed
      // deadline refuses BEFORE any JavaScript work runs (finding 7). The
      // clock is compared FIRST (finding 4): unsigned uptimeNanoseconds
      // subtraction on an elapsed deadline would WRAP to a huge "budget".
      let now = DispatchTime.now().uptimeNanoseconds
      let due = deadlineAt.uptimeNanoseconds
      guard due > now else {
        refuse(
          KeeCoHostError(
            code: .hostCallNotAvailable, detail: "deadline_exceeded_before_dispatch"
          )
        )
        return
      }
      let remainingMs = Int(Double(due - now) / 1_000_000.0)
      guard remainingMs >= 1 else {
        refuse(
          KeeCoHostError(
            code: .hostCallNotAvailable, detail: "deadline_exceeded_before_dispatch"
          )
        )
        return
      }
      // The engine settles asynchronously; its completion (main queue per
      // the engine contract) releases the pending slot and delivers
      // exactly once. Queued before any later shutdown's close, this
      // settlement always precedes that close's stop-confirm.
      let engineToken = engine.invoke(
        entry,
        payloadJSON: payloadJSON,
        deadlineMs: remainingMs
      ) { settlement in
        self.releasePending()
        // Terminal delivery releases the token's engine binding (retention
        // note): a settled request no longer keeps the engine alive.
        token?.settle()
        // Bind cleanup to this exact engine generation, never a later runtime.engine.
        resultTransferCleanup? { [weak engine] transferId, sourceCallId in
          guard let engine,
            let data = try? JSONSerialization.data(withJSONObject: ["transferId": transferId, "sourceCallId": sourceCallId]),
            let payload = String(data: data, encoding: .utf8) else { return }
          engine.invoke("result.release", payloadJSON: payload, deadlineMs: 1000) { _ in }
        }
        if settlement.isFailure {
          completion(
            .failure(
              KeeCoHostError(
                code: .runtimeUnavailable,
                detail: settlement.failureCode ?? "trusted_entry_failed"
              )
            )
          )
        } else {
          completion(.success(settlement.resultJSON))
        }
      }
      // Bind cancellation to the ACTUAL engine call atomically (finding 7):
      // the caller's token can now cancel the real pending entry, and a
      // cancel that raced this binding is forwarded immediately.
      token?.bind(engine: engine, token: engineToken)
    }
  }

  private func submitAdmitted(
    token: RequestToken?,
    label: String,
    work: @escaping () throws -> String?,
    completion: @escaping (String?, KeeCoHostError?) -> Void
  ) {
    lock.lock()
    if pendingAsync >= Self.maxPendingAsync {
      lock.unlock()
      // Refusal is an immediate, exactly-once completion (not queued work):
      // it does not consume a pending slot, and per the class docs the
      // bound caps in-flight WORK, not total completions.
      let error = KeeCoHostError(
        code: .hostCallNotAvailable, detail: "too many pending \(label) completions"
      )
      DispatchQueue.main.async { completion(nil, error) }
      return
    }
    pendingAsync += 1
    // Same public-submission capture as submitAdmittedInvoke (4C1R4 finding
    // 3): performAdmitted keeps the identical post-shutdown ordering
    // contract — a work block submitted after a shutdown refuses only after
    // the actual close attempt's result.
    let submittedAfterShutdown = phase == .shutDown
    lock.unlock()

    queue.async { [weak self] in
      var result: String?
      var failure: KeeCoHostError?
      var deferredRefusal: (() -> Void)?
      if token?.isCancelled == true {
        failure = KeeCoHostError(
          code: .hostCallNotAvailable, detail: "request_cancelled"
        )
      } else if let self {
        self.lock.lock()
        let livePhase = self.phase
        self.lock.unlock()
        if livePhase != .running {
          if livePhase == .shutDown && submittedAfterShutdown {
            deferredRefusal = {
              self.refuseAfterCloseOutcome { [weak self] _ in
                self?.releasePending()
                completion(
                  nil, KeeCoHostError(code: .hostShutdown, detail: "runtime_released"))
              }
            }
          } else {
            failure = KeeCoHostError(
              code: livePhase == .shutDown ? .hostShutdown : .hostNotStarted,
              detail: "runtime_not_running"
            )
          }
        } else {
          do {
            try self.admission.admit()
            result = try work()
          } catch let error as KeeCoHostError {
            failure = error
          } catch {
            failure = KeeCoHostError(code: .hostCallNotAvailable, detail: "unclassified failure")
          }
        }
      } else {
        // The runtime vanished: typed refusal — never a silent success.
        failure = KeeCoHostError(code: .hostShutdown, detail: "runtime_released")
      }
      if let deferredRefusal {
        // On-queue join of the close chain (4C1R4 finding 3): the completion
        // is delivered by the chain exactly once, after the actual close
        // attempt's result — the immediate path below is skipped entirely.
        deferredRefusal()
        return
      }
      // Exactly-once delivery on the main queue; the pending slot is held
      // until ACTUAL delivery, so finished-but-undelivered completions
      // cannot accumulate beyond the bound.
      DispatchQueue.main.async { [weak self] in
        self?.releasePending()
        completion(result, failure)
      }
    }
  }

  private func releasePending() {
    lock.lock()
    pendingAsync = max(0, pendingAsync - 1)
    lock.unlock()
  }

  // MARK: - Background / foreground / shutdown

  /** Exactly-once, deadline-bounded box for ONE drain caller's completion.
   *  A late settlement past the caller's monotonic deadline is honestly
   *  reported `.expired` — never a late `.drained`. */
  private final class DrainWaiterBox: @unchecked Sendable {
    private let boxLock = NSLock()
    private let deadlineAt: DispatchTime
    private let completion: (DrainOutcome) -> Void
    private var delivered = false
    init(deadlineAt: DispatchTime, completion: @escaping (DrainOutcome) -> Void) {
      self.deadlineAt = deadlineAt
      self.completion = completion
    }
    var isDelivered: Bool {
      boxLock.lock()
      defer { boxLock.unlock() }
      return delivered
    }
    func deliver(_ outcome: DrainOutcome) {
      boxLock.lock()
      if delivered {
        boxLock.unlock()
        return
      }
      delivered = true
      let bounded = DispatchTime.now() <= deadlineAt ? outcome : .expired
      boxLock.unlock()
      DispatchQueue.main.async { self.completion(bounded) }
    }
  }

  /**
   * Entering the background: native admission closes IMMEDIATELY
   * (synchronous transition), the background intent plus a new generation
   * are recorded SYNCHRONOUSLY under the lock, and the caller's completion
   * is a bounded waiter on the ACTUAL outcome: `.drained` only when the
   * real shared suspend+drain chain (or, honestly, native-only work when no
   * initialized shared engine exists) settled within the deadline; past the
   * deadline `.expired` — admission stays closed, NO stop is confirmed,
   * earlier work may still be running; a shared failure reports
   * `.failed(code)`. A native serial queue is NEVER treated as an async
   * Promise barrier (phase 4C1R1 finding 2): while a shared Promise is
   * unresolved the waiter stays pending and is resolved by the chain's
   * settlement. Exactly one completion, main queue. The waiter list is
   * BOUNDED; an overflow caller receives `.failed("drain_overflow")`
   * immediately instead of joining an unbounded list.
   */
  public func suspendForBackground(
    deadline: TimeInterval = 2.0,
    completion: ((DrainOutcome) -> Void)? = nil
  ) {
    // Linearization (phase 4C1R2 finding 2): the background INTENT commits
    // BEFORE the admission close, so a concurrent conditional reopen that
    // serialized on the admission lock always observes the newer intent and
    // refuses — native admission can never be (re)opened against it.
    lock.lock()
    lifecycleIntent = .background
    intentGeneration &+= 1
    lock.unlock()
    admission.transition(to: .suspended)
    if let completion {
      let box = registerDrainWaiter(
        deadlineAt: DispatchTime.now() + Double(max(0, deadline)),
        completion: completion
      )
      if let box {
        // The per-caller monotonic expiry races the real chain settlement;
        // the box delivers exactly one of the two.
        DispatchQueue.main.asyncAfter(deadline: .now() + max(0, deadline)) {
          box.deliver(.expired)
        }
      } else {
        DispatchQueue.main.async { completion(.failed("drain_overflow")) }
      }
    }
    requestReconcile()
  }

  /** Registers one bounded drain waiter (thread-safe; called from the
   *  public boundary). Nil on overflow — the caller reports it
   *  immediately. */
  private func registerDrainWaiter(
    deadlineAt: DispatchTime,
    completion: @escaping (DrainOutcome) -> Void
  ) -> DrainWaiterBox? {
    lock.lock()
    // Released ownership (review note): boxes whose own deadline already
    // delivered `.expired` are pruned, so a permanently-unresolved chain
    // cannot exhaust the bound with completed waiters.
    drainWaiters.removeAll { $0.isDelivered }
    if drainWaiters.count >= Self.maxDrainWaiters {
      lock.unlock()
      return nil
    }
    let box = DrainWaiterBox(deadlineAt: deadlineAt, completion: completion)
    drainWaiters.append(box)
    lock.unlock()
    return box
  }

  /** Resolves every pending drain waiter with one outcome (on `queue`). */
  private func resolveDrainWaiters(_ outcome: DrainOutcome) {
    lock.lock()
    let waiters = drainWaiters
    drainWaiters = []
    lock.unlock()
    for box in waiters {
      box.deliver(outcome)
    }
  }

  private func recordLifecycleFailure(_ code: String) {
    publishFacts { facts in
      facts.lifecycleFailureCode = code
    }
  }

  /**
   * Returning to the foreground: the ACTIVE intent plus a new generation
   * are recorded SYNCHRONOUSLY under the lock (a foreground that lands
   * while a shared suspend/resume Promise is unresolved is never dropped —
   * finding 1), then the single-flight reconciler acts. Admission reopens
   * only after the ACTUAL shared resume succeeds AND identity
   * revalidation passes; a failed resume or a failed/null revalidation
   * keeps admission closed with an explicit sanitized reason (honest
   * unavailability — no invented refresh or rebootstrap policy). A
   * foreground event while startup is still pending reopens only HOST
   * admission (work stays phase-gated) — never a shared resume into a
   * mid-initialize engine. A failed/shut-down host stays closed.
   */
  public func resumeFromBackground() {
    lock.lock()
    lifecycleIntent = .active
    intentGeneration &+= 1
    let livePhase = phase
    lock.unlock()
    switch livePhase {
    case .idle, .starting:
      // No shared engine lifecycle to resume (or one mid-startup): host
      // admission only; admitted work remains phase-gated. CONDITIONAL
      // (phase 4C1R3): a newer background/shutdown that fully finished
      // between this intent commit and the transition must NOT be reopened
      // by this older foreground — the currency check (latest intent plus
      // a fresh still-starting/idle phase) runs UNDER the admission lock,
      // same mechanism and lock order as the running-phase reopen.
      _ = admission.transitionIfCurrent(to: .active) { [weak self] in
        guard let self else { return false }
        self.lock.lock()
        let intent = self.lifecycleIntent
        let freshPhase = self.phase
        self.lock.unlock()
        return intent == .active && (freshPhase == .idle || freshPhase == .starting)
      }
    case .running:
      requestReconcile()
    case .failed, .shutDown:
      break // stays closed
    }
  }

  /** Schedules the reconciler if none is queued (single-flight: at most one
   *  outstanding block, so public lifecycle calls can never pile an
   *  unbounded queue of intent blocks — finding 8). */
  private func requestReconcile() {
    lock.lock()
    if reconcileScheduled {
      lock.unlock()
      return
    }
    reconcileScheduled = true
    lock.unlock()
    queue.async {
      self.reconcileSharedLifecycle()
    }
  }

  /** True when the actual shared engine's suspend/resume/drain lifecycle
   *  applies to it (on `queue`). */
  private func sharedLifecycleApplicable() -> Bool {
    guard let engine, case .adopted = engine.adoption, sharedEngineInitialized else {
      return false
    }
    return true
  }

  /**
   * The one owner state machine step (on `queue`; re-run after every async
   * shared result): drives the shared machine toward the LATEST recorded
   * intent. While ANY shared Promise of the open chain is unresolved
   * (`suspending` / `draining` / `resuming`) this does nothing — the
   * pending chain's settlement re-runs it, so an older chain can never act
   * on stale state, contrary to a newer intent, and a native queue barrier
   * is never mistaken for a shared settlement.
   */
  private func reconcileSharedLifecycle() {
    lock.lock()
    reconcileScheduled = false
    let intent = lifecycleIntent
    let generation = intentGeneration
    let livePhase = phase
    let identityReady = snapshot.identityReady
    lock.unlock()

    switch livePhase {
    case .idle:
      // Never started: no shared engine exists, so the FIFO queue position
      // IS the honest native-only drain (nothing shared can be unsettled).
      resolveDrainWaiters(.drained)
      return
    case .starting:
      // Startup commit / failure resolution owns the waiters from here.
      return
    case .failed, .shutDown:
      // No drain can be honored against a stopped host — honest failure,
      // never a fabricated `.drained`.
      resolveDrainWaiters(.failed("runtime_not_running"))
      return
    case .running:
      break
    }

    let applicable = sharedLifecycleApplicable()
    let reopenPermitted = !applicable || identityReady
    switch sharedSuspendState {
    case .suspending, .draining, .resuming:
      // A shared Promise of the open chain is unresolved; its completion
      // re-runs the reconciler against the then-latest intent.
      return
    case .idle:
      if intent == .background {
        if applicable {
          // One attempt per background generation: a failed attempt never
          // retry-loops; the NEXT public background call authorizes retry.
          if generation != suspendAttemptGeneration {
            beginSharedSuspend(generation: generation)
          }
        } else {
          // Genuine no-engine native-only work: the FIFO queue IS the
          // honest barrier here (nothing shared can still be unsettled).
          resolveDrainWaiters(.drained)
        }
      } else {
        reopenHostAdmission(identityPermitted: reopenPermitted)
        if !applicable {
          resolveDrainWaiters(.drained)
        }
      }
    case .interrupted(let code):
      if intent == .active {
        if generation != resumeAttemptGeneration {
          recoverSharedLifecycle(generation: generation)
        }
      } else if generation != suspendAttemptGeneration {
        beginSharedSuspend(generation: generation)
      } else {
        resolveDrainWaiters(.failed(code))
      }
    case .suspended:
      if intent == .active {
        // One attempt per foreground generation; a failed resume keeps the
        // engine suspended (retryable on the next foreground) and admission
        // closed with the honest failure code.
        if generation != resumeAttemptGeneration {
          beginSharedResume(generation: generation)
        }
      } else if let failureCode = drainFailureCode {
        // The settled chain ended in a REAL drain failure: a later
        // background caller is told that honest failure — never a
        // `.drained` inherited from the pre-failure state.
        resolveDrainWaiters(.failed(failureCode))
      } else {
        // Staying suspended with the last real drain settled: admission is
        // closed and the queue FIFO position is an honest drain.
        resolveDrainWaiters(.drained)
      }
    }
  }

  /** On-queue: start the ACTUAL shared suspend → drain chain. The machine
   *  stays busy through the WHOLE chain: `.suspended` is entered only after
   *  the actual drain settles (phase 4C1R2 finding 1). */
  private func beginSharedSuspend(generation: Int) {
    guard let engine, sharedLifecycleApplicable() else {
      resolveDrainWaiters(.drained)
      return
    }
    suspendAttemptGeneration = generation
    sharedSuspendState = .suspending
    engine.suspend { result in
      // Completion on the main queue (engine contract); hop back to the
      // owner queue before touching runtime state.
      self.queue.async {
        switch result {
        case .failure(let failure):
          guard case .suspending = self.sharedSuspendState else { return }
          self.resolveDrainWaiters(.failed(failure.code))
          self.interruptSharedLifecycle(failure.code)
        case .success:
          // Suspend settled; the DRAIN is still an unresolved shared
          // Promise — stay busy (`.draining`) so no second caller can claim
          // `.drained` and no resume is issued into a mid-drain engine.
          self.sharedSuspendState = .draining
          self.engine?.drain { drainResult in
            self.queue.async {
              switch drainResult {
              case .success:
                self.sharedSuspendState = .suspended
                self.drainFailureCode = nil
                self.resolveDrainWaiters(.drained)
                self.reconcileSharedLifecycle()
              case .failure(let failure):
                // Suspend succeeded, the ACTUAL drain failed: the engine is
                // shared-suspended (recoverable by resume), and the honest
                // drain failure is recorded and reported to every later
                // background caller — never a `.drained` from stale state.
                self.sharedSuspendState = .suspended
                self.drainFailureCode = failure.code
                self.recordLifecycleFailure(failure.code)
                self.resolveDrainWaiters(.failed(failure.code))
                self.reconcileSharedLifecycle()
              }
            }
          }
        }
      }
    }
  }

  private func interruptSharedLifecycle(_ code: String) {
    sharedSuspendState = .interrupted(code)
    recordLifecycleFailure(code)
    reconcileSharedLifecycle()
  }

  // A rejected suspend may already have closed JS admission. A native timeout
  // may also precede the JS transition. Drain the serialized host before
  // querying its gate, then require fresh identity proof on either path.
  private func recoverSharedLifecycle(generation: Int) {
    guard let engine else { return }
    resumeAttemptGeneration = generation
    sharedSuspendState = .resuming
    engine.drain { result in
      self.queue.async {
        guard self.engine === engine, case .resuming = self.sharedSuspendState else { return }
        if case .failure(let failure) = result {
          self.interruptSharedLifecycle(failure.code)
          return
        }
        engine.state { state in
          self.queue.async {
            guard self.engine === engine, case .resuming = self.sharedSuspendState else { return }
            switch state {
            case "suspended":
              self.beginSharedResume(generation: generation)
            case "ready":
              self.revalidateIdentityAfterResume()
            default:
              self.interruptSharedLifecycle("trusted_state_invalid")
            }
          }
        }
      }
    }
  }

  /** On-queue: start the ACTUAL shared resume. `.resuming` is held through
   *  the owner.current revalidation (phase 4C1R2 finding 1): until that
   *  settlement publishes FRESH readiness, no reconciler can reopen
   *  admission on a stale identityReady snapshot. */
  private func beginSharedResume(generation: Int) {
    guard let engine else {
      sharedSuspendState = .idle
      reopenHostAdmission(identityPermitted: true)
      return
    }
    resumeAttemptGeneration = generation
    sharedSuspendState = .resuming
    engine.resume { result in
      self.queue.async {
        switch result {
        case .failure(let failure):
          guard case .resuming = self.sharedSuspendState else { return }
          self.interruptSharedLifecycle(failure.code)
        case .success:
          // Resume can renew the same owner or find no usable session.
          // Keep admission closed until owner.current proves readiness.
          self.revalidateIdentityAfterResume()
        }
      }
    }
  }

  /** On-queue: re-derive readiness from the ACTUAL `owner.current` view
   *  after a successful shared resume. Null/invalid view or a query
   *  failure keeps identity unavailable with an honest reason and
   *  admission closed — never an automatic rebootstrap. The machine only
   *  becomes idle when this settlement has published fresh facts. */
  private func revalidateIdentityAfterResume() {
    guard let engine, sharedLifecycleApplicable() else {
      sharedSuspendState = .idle
      drainFailureCode = nil
      reconcileSharedLifecycle()
      return
    }
    engine.invoke(
      "owner.current",
      payloadJSON: nil,
      deadlineMs: Self.invokeDeadlineMs
    ) { settlement in
      self.queue.async {
        // The WHOLE resume chain (resume + revalidation) has settled: the
        // machine becomes idle and the reconciler applies the LATEST intent
        // to the freshly published readiness (a background that landed
        // during revalidation suspends instead — finding 1).
        self.sharedSuspendState = .idle
        self.drainFailureCode = nil
        let readiness = Self.accountViewReadiness(
          settlement.resultJSON,
          failureCode: settlement.isFailure ? settlement.failureCode : nil
        )
        if readiness.ready {
          self.publishFacts { facts in
            facts.identityReady = true
            facts.engineStatus = "ready"
            facts.engineReason = "ready"
            facts.bootstrapErrorCode = nil
            facts.lifecycleFailureCode = nil
          }
        } else {
          self.publishFacts { facts in
            facts.identityReady = false
            facts.engineStatus = "unavailable"
            facts.engineReason = readiness.reason
          }
        }
        self.reconcileSharedLifecycle()
      }
    }
  }

  /**
   * The ONE controlled reopen point (phase 4C1R2 finding 2): the transition
   * commits only while the runtime-supplied currency check passes UNDER the
   * admission lock — serialized against every public close, whose intent
   * commits happen BEFORE its admission transition — so admission can never
   * be (re)opened past a newer background/terminal intent that a moment
   * earlier read active. Lock order is admission → runtime only (never the
   * reverse anywhere in this runtime); no runtime lock is held while an
   * admission callback fires.
   */
  private func reopenHostAdmission(identityPermitted: Bool) {
    // Result explicitly discarded: this call site is exactly the attempt to
    // reopen — a refusal is the conditional doing its job, not an error.
    _ = admission.transitionIfCurrent(to: .active) { [weak self] in
      guard let self, identityPermitted else { return false }
      self.lock.lock()
      let intent = self.lifecycleIntent
      let livePhase = self.phase
      self.lock.unlock()
      return intent == .active && livePhase == .running
    }
  }

  /** Publishes the consistently-CLOSED resource facts (phase is overlaid
   *  live by `facts()` and is never lied about here). */
  private func publishClosedFacts() {
    let admissionState = admission.currentState.rawValue
    publishFacts { facts in
      facts.sqliteOpen = false
      facts.privateFilesAvailable = false
      facts.secureStorageAvailable = false
      facts.secureStorageLocked = false
      facts.identityReady = false
      facts.engineStatus = "closed"
      facts.engineReason = "engine_closed"
      facts.admission = admissionState
    }
  }

  /**
   * Termination/host close: terminal. Commits `.shutDown` synchronously
   * from ANY phase (start() only acts from `.idle`, so no startup can
   * supersede it), closes admission, and confirms through the ONE
   * serialized close chain with an EXPLICIT outcome. Accepted callers join
   * the chain's BOUNDED waiter list (an overflow caller receives
   * `.closeFailed("shutdown_overflow")` immediately — finding 8: an
   * explicit exactly-once overflow outcome, never an unbounded queue of
   * teardown blocks), so each accepted completion follows an actual
   * complete close at or after its own request position in queue order.
   *
   * `.closed` confirms BOTH the actual shared close SUCCESS and the raw
   * SQLite closure. A shared close failure — or unknown outcome — is NEVER
   * converted to success by raw closure alone (finding 4): it keeps the
   * handles RETAINED and retryable (a new shutdown call starts a new
   * attempt through the same chain) and reports `.closeFailed(code)` with
   * the exact sanitized code, with facts that never claim closed while the
   * raw resource is open. Persistent business data and keys are never
   * deleted here. Best-effort UIApplication termination remains
   * nonguaranteed and ignores the outcome.
   */
  public func shutdown(completion: ((ShutdownOutcome) -> Void)? = nil) {
    admission.transition(to: .shutdown)
    lock.lock()
    phase = .shutDown
    // Bounded public boundary (finding 8): at most maxPendingShutdownBlocks
    // accepted-but-undispatched shutdown blocks; overflow is refused with
    // an explicit exactly-once outcome.
    let overflow = pendingShutdownBlocks >= Self.maxPendingShutdownBlocks
    if !overflow {
      pendingShutdownBlocks += 1
    }
    lock.unlock()
    if overflow {
      if let completion {
        DispatchQueue.main.async { completion(.closeFailed("shutdown_overflow")) }
      }
      return
    }
    queue.async {
      // Strong self on purpose (phase 3D): this block carries its caller's
      // confirmation into the close chain. Retaining the runtime until the
      // chain delivers means the stop-confirm always follows a REAL closure,
      // even if every outside reference is dropped right after the call.
      self.lock.lock()
      self.pendingShutdownBlocks = max(0, self.pendingShutdownBlocks - 1)
      self.lock.unlock()
      // explicitRetry: only a FRESH public shutdown may restart a chain
      // that ended in failure — an internal startup callback must not
      // auto-retry a failed terminal close (phase 4C1R2 finding 5).
      self.beginOrJoinClose(completion: completion, explicitRetry: true)
    }
  }

  /**
   * On-queue: append the caller to the chain's bounded waiter list, then
   * join an in-flight attempt, reuse a confirmed closure, or start the
   * next attempt. Every accepted waiter is delivered exactly once, on the
   * main queue, with the outcome of a close attempt at or after its own
   * position. A chain that ended `.failed` is restarted ONLY by an
   * explicit fresh shutdown call — never by an internal startup cleanup
   * callback arriving late.
   */
  private func beginOrJoinClose(
    completion: ((ShutdownOutcome) -> Void)?,
    explicitRetry: Bool
  ) {
    if let completion {
      lock.lock()
      let overflow = closeWaiters.count >= Self.maxCloseWaiters
      if !overflow {
        closeWaiters.append(completion)
      }
      lock.unlock()
      if overflow {
        DispatchQueue.main.async { completion(.closeFailed("shutdown_overflow")) }
        return
      }
    }
    switch closeChain {
    case .closed:
      // The chain already confirmed a real closure at or before this
      // position; the terminal state IS the stop evidence for this caller.
      completeCloseChain(.closed)
    case .inFlight:
      break // the waiter joined the actual outstanding attempt
    case .failed:
      // A failed close is RETRYABLE only through an explicit fresh
      // shutdown; an internal cleanup callback just completes (finding 5).
      if explicitRetry {
        startCloseAttempt()
      }
    case .none:
      startCloseAttempt()
    }
  }

  /**
   * On-queue (4C1R4 finding 3): a request whose public submission landed
   * AFTER a shutdown joins the close chain's BOUNDED waiter list and is
   * completed only when the actual close attempt's result is delivered —
   * success or EXPLICIT failure — so its refusal can never overtake that
   * shutdown's stop-confirm. Never retries a failed terminal close (only a
   * fresh public shutdown restarts one); never silently drops the waiter.
   * An overflow waiter is completed immediately (the documented bounded
   * public boundary), still exactly once on the main queue.
   */
  private func refuseAfterCloseOutcome(_ deliver: @escaping (ShutdownOutcome) -> Void) {
    lock.lock()
    let overflow = closeWaiters.count >= Self.maxCloseWaiters
    if !overflow {
      closeWaiters.append(deliver)
    }
    lock.unlock()
    if overflow {
      DispatchQueue.main.async { deliver(.closeFailed("shutdown_overflow")) }
      return
    }
    switch closeChain {
    case .closed:
      completeCloseChain(.closed)
    case .inFlight:
      break // joins the actual outstanding attempt
    case .failed(let code):
      // The failed attempt's outcome is already final for this joiner: it
      // is delivered as-is — an internal joiner never restarts the chain.
      completeCloseChain(.closeFailed(code))
    case .none:
      // No attempt has run yet (this joiner's block precedes every shutdown
      // teardown block): the refusal must still follow a REAL attempt.
      startCloseAttempt()
    }
  }

  /** On-queue: the single close attempt. An ADOPTED engine closes through
   *  the shared contract; anything else flushes directly with an honest
   *  raw outcome. */
  private func startCloseAttempt() {
    closeChain = .inFlight
    let currentEngine = engine
    var adopted = false
    if let currentEngine, case .adopted = currentEngine.adoption {
      adopted = true
    }

    if let currentEngine, adopted {
      currentEngine.close { result in
        // Completion on the main queue (engine contract); hop back to the
        // owner queue before touching runtime state.
        self.queue.async {
          switch result {
          case .success:
            // Shared close succeeded: the RAW handle must also confirm
            // closed before any `.closed` fact (findings 4/5).
            self.finishRawReleaseAfterSharedClose()
          case .failure(let failure):
            // The EXACT sanitized shared failure — raw closure alone is
            // never a success confirmation (the shared outcome may be
            // unknown). Handles stay retained; retry stays possible.
            self.completeCloseChain(.closeFailed(failure.code))
          }
        }
      }
      return
    }

    // No adopted engine: flush an unadopted/refused engine — AWAITING its
    // actual teardown completion before any cleanup claim or handle drop
    // (phase 4C1R2 finding 5) — then close the owner database DIRECTLY
    // with an honest outcome.
    let releaseDirect = {
      self.queue.async {
        var failureCode: String?
        if let database = self.sqliteHandle, !database.isClosed {
          do {
            try database.closeReportingFailure()
          } catch {
            failureCode = (error as? KeeCoHostError)?.code.rawValue ?? "release_failed"
          }
        }
        if let failureCode {
          self.completeCloseChain(.closeFailed(failureCode))
        } else {
          self.completeCloseChain(.closed)
        }
      }
    }
    if let currentEngine {
      currentEngine.teardown {
        self.queue.async {
          self.engine = nil
          self.edge = nil
          releaseDirect()
        }
      }
    } else {
      releaseDirect()
    }
  }

  /** On-queue: the shared close succeeded — confirm the raw release before
   *  any closed fact; recover a still-open handle directly, honestly. */
  private func finishRawReleaseAfterSharedClose() {
    if let database = sqliteHandle, !database.isClosed {
      do {
        try database.closeReportingFailure()
      } catch {
        completeCloseChain(
          .closeFailed((error as? KeeCoHostError)?.code.rawValue ?? "release_failed")
        )
        return
      }
    }
    // 4C3B-R3: a SUCCESS close must also AWAIT the engine's actual teardown
    // completion (owner-queue hop back) before the `.closed` fact and any
    // reference drop — an externally retained engine otherwise keeps its
    // live JSC context and facilities after a confirmed close. Teardown runs
    // ONLY on this success path (shared close succeeded AND the raw handle
    // confirmed closed); it is idempotent and non-throwing, so no
    // forced-success close and no retry-authority loss exist here. The
    // shared-failure and raw-failure paths stay retained/retryable WITHOUT
    // teardown (discarding a retryable engine there would discard its
    // retry authority).
    if let currentEngine = engine {
      currentEngine.teardown {
        self.queue.async {
          self.completeCloseChain(.closed)
        }
      }
      return
    }
    completeCloseChain(.closed)
  }

  /** On-queue terminal resolution of the ONE close chain: publishes the
   *  honest final facts and delivers every bounded waiter exactly once on
   *  the main queue. On failure every handle is RETAINED — the explicit
   *  retry path stays available. */
  private func completeCloseChain(_ outcome: ShutdownOutcome) {
    let drainOutcome: DrainOutcome
    switch outcome {
    case .closed:
      closeChain = .closed
      engine = nil
      edge = nil
      sqliteHandle = nil
      fileStore = nil
      sharedSuspendState = .idle
      sharedEngineInitialized = false
      drainFailureCode = nil
      publishClosedFacts()
      // A confirmed close flushed every queued block — an honest drain for
      // any still-pending drain caller (deadline-checked per box).
      drainOutcome = .drained
    case .closeFailed(let code):
      closeChain = .failed(code)
      // Explicit failure / outcome-unknown: NEVER claim closed, NEVER drop
      // the resource. Handles stay retained and retryable. The resource
      // fact is DERIVED from the actual raw handle (phase 4C1R2 finding 5):
      // even a shared failure with an already-closed raw binding reports
      // the live truth, not the pre-attempt snapshot.
      let databaseOpen = sqliteHandle.map { !$0.isClosed } ?? false
      publishFacts { facts in
        facts.sqliteOpen = databaseOpen
        facts.identityReady = false
        facts.engineStatus = "unavailable"
        facts.engineReason = "close_failed"
        facts.lifecycleFailureCode = code
        facts.privateFilesAvailable = false
        facts.secureStorageAvailable = false
        facts.secureStorageLocked = false
      }
      drainOutcome = .failed(code)
    }
    resolveDrainWaiters(drainOutcome)
    lock.lock()
    let waiters = closeWaiters
    closeWaiters = []
    lock.unlock()
    for waiter in waiters {
      DispatchQueue.main.async { waiter(outcome) }
    }
  }
}
