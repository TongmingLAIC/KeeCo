import XCTest
@testable import App

/**
 * Phase-3 async runtime lifecycle tests. Every wait goes through the
 * runtime's own completion callbacks (main queue) — there is no synchronous
 * startup/status/invoke path anymore, and these tests must not recreate
 * one. Fixtures live in owned, uniquely-labeled containers under the test
 * fixture root (`keeTestDirectory`), never in ambient temp locations.
 *
 * Phase 3B isolation: every runtime fixture injects its OWN fake keychain
 * backend under a uniquely-owned service name — no test ever probes (let
 * alone writes) the production Keychain namespace through the runtime's
 * availability probe. The real-SecItem behavior stays covered by the
 * separately scoped keychain tests.
 */
final class KeeTrustedRuntimeAsyncTests: XCTestCase {
  /// A fake backend + fresh unique service per fixture (phase 3B).
  private func makeTestKeychain(label: String) -> KeeKeychainStore {
    KeeKeychainStore(
      backend: FakeKeychainBackend(),
      service: "co.keeco.tests.runtime.\(label)"
    )
  }

  private func makeContainer(_ label: String) throws -> (KeeCoContainer, URL) {
    let directory = try keeTestDirectory(label)
    return (
      KeeCoContainer(
        root: directory,
        bundleResourceName: "absent-bundle",
        bundleResourceExtension: "js"
      ),
      directory
    )
  }

  private func makeRuntime(
    _ label: String,
    container: KeeCoContainer?,
    edgeFactory: ((KeeSqliteDatabase) -> KeeTrustedSqliteEdge)? = nil,
    engineClock: (() -> Double)? = nil,
    carrierPatchSource: String? = nil,
    keychainStore: KeeKeychainStore? = nil
  ) -> KeeTrustedRuntime {
    let keychain = keychainStore ?? makeTestKeychain(label: label)
    return KeeTrustedRuntime(
      container: container,
      keychainStore: keychain,
      edgeFactory: edgeFactory,
      nativeVault: KeeCredentialVault(keychainStore: keychain),
      engineClock: engineClock,
      carrierPatchSource: carrierPatchSource
    )
  }

  /** The ACTUAL shared carrier artifact (phase 4C1) over an owned fixture. */
  private func makeRealContainer(_ label: String) throws -> (KeeCoContainer, URL) {
    let directory = try keeTestDirectory(label)
    return (
      KeeCoContainer(
        root: directory,
        bundleResourceName: "keeco-trusted-carrier",
        bundleResourceExtension: "js"
      ),
      directory
    )
  }

  /// Starts and waits for the completion; asserts the phase it reports.
  private func startAndWait(
    _ runtime: KeeTrustedRuntime,
    expecting phase: KeeTrustedRuntime.Phase,
    file: StaticString = #filePath,
    line: UInt = #line
  ) -> KeeTrustedRuntime.Facts {
    let started = expectation(description: "start completion")
    var result: KeeTrustedRuntime.Facts?
    runtime.start { facts in
      result = facts
      started.fulfill()
    }
    wait(for: [started], timeout: 20)
    let facts = result ?? runtime.facts()
    XCTAssertEqual(facts.phase, phase.rawValue, file: file, line: line)
    return facts
  }

  private func performAndWait(
    _ runtime: KeeTrustedRuntime,
    file: StaticString = #filePath,
    line: UInt = #line,
    _ work: @escaping () throws -> Void
  ) -> Result<Void, KeeCoHostError> {
    let done = expectation(description: "performAdmitted completion")
    var outcome: Result<Void, KeeCoHostError>?
    runtime.performAdmitted(work) { result in
      outcome = result
      done.fulfill()
    }
    wait(for: [done], timeout: 20)
    return outcome ?? .failure(
      KeeCoHostError(code: .hostCallNotAvailable, detail: "no completion")
    )
  }

  private func invokeAndWait(
    _ runtime: KeeTrustedRuntime,
    entry: String,
    payloadJSON: String?,
    deadlineMs: Int = 15_000,
    file: StaticString = #filePath,
    line: UInt = #line
  ) -> Result<String?, KeeCoHostError> {
    let done = expectation(description: "invokeTrusted completion")
    var outcome: Result<String?, KeeCoHostError>?
    runtime.invokeTrusted(entry, payloadJSON: payloadJSON, deadlineMs: deadlineMs) {
      result in
      outcome = result
      done.fulfill()
    }
    wait(for: [done], timeout: 20)
    return outcome ?? .failure(
      KeeCoHostError(code: .hostCallNotAvailable, detail: "no completion")
    )
  }

  private func shutdownAndWait(
    _ runtime: KeeTrustedRuntime,
    file: StaticString = #filePath,
    line: UInt = #line
  ) -> KeeTrustedRuntime.ShutdownOutcome {
    let done = expectation(description: "shutdown outcome")
    var outcome: KeeTrustedRuntime.ShutdownOutcome?
    runtime.shutdown { result in
      outcome = result
      done.fulfill()
    }
    wait(for: [done], timeout: 30)
    guard let outcome else {
      XCTFail("no shutdown outcome delivered", file: file, line: line)
      return .closeFailed("test_missing_outcome")
    }
    return outcome
  }

  /** Typed bounded predicate wait (no spin loop) for an admission fact. */
  private func waitForAdmission(
    _ runtime: KeeTrustedRuntime,
    active: Bool,
    file: StaticString = #filePath,
    line: UInt = #line
  ) {
    let expected = active ? "active" : "suspended"
    let predicate = NSPredicate { _, _ in runtime.facts().admission == expected }
    wait(for: [XCTNSPredicateExpectation(predicate: predicate, object: nil)], timeout: 10)
  }

  private func suspendAndWait(
    _ runtime: KeeTrustedRuntime,
    deadline: TimeInterval = 2.0,
    file: StaticString = #filePath,
    line: UInt = #line
  ) -> KeeTrustedRuntime.DrainOutcome {
    let done = expectation(description: "drain outcome")
    var outcome: KeeTrustedRuntime.DrainOutcome?
    runtime.suspendForBackground(deadline: deadline) { result in
      outcome = result
      done.fulfill()
    }
    wait(for: [done], timeout: deadline + 20)
    return outcome ?? .expired
  }

  /**
   * Confirmed-cleanup disposal (phase 4C1R1 finding 9): the owned fixture
   * directory is removed ONLY after a shutdown confirms `.closed` AND the
   * raw database fact is actually closed — an open database file is never
   * unlinked, whatever failed earlier in the test. Used as a teardown block
   * so early guard returns cannot skip it.
   */
  private func shutdownAndCleanup(
    _ runtime: KeeTrustedRuntime,
    directory: URL,
    file: StaticString = #filePath,
    line: UInt = #line
  ) {
    let outcome = shutdownAndWait(runtime, file: file, line: line)
    guard case .closed = outcome else {
      XCTFail(
        "fixture cleanup requires a confirmed closed outcome before deleting: \(outcome)",
        file: file, line: line)
      return
    }
    // A closed outcome must carry the actually-closed raw fact — a
    // contradiction is a RETAINED fixture (an assertion alone never gates
    // the unlink), not a deletion.
    guard !runtime.facts().sqliteOpen else {
      XCTFail(
        "closed outcome contradicted by an open raw database — fixture retained",
        file: file, line: line)
      return
    }
    try? FileManager.default.removeItem(at: directory)
  }

  // MARK: - Admission through the async surface (old assertions, async API)

  func testPerformAdmittedRefusesWhileSuspendedAndShutDown() throws {
    let (container, directory) = try makeContainer("runtime-async")
    defer { try? FileManager.default.removeItem(at: directory) }
    let runtime = makeRuntime("runtime-async", container: container)
    _ = startAndWait(runtime, expecting: .running)

    var ran = false
    if case .failure(let error) = performAndWait(runtime, { ran = true }) {
      XCTFail("admitted work must run: \(error)")
    }
    XCTAssertTrue(ran)

    XCTAssertEqual(
      suspendAndWait(runtime), .drained, "an empty queue drains within the deadline"
    )
    switch performAndWait(runtime, { XCTFail("must not run") }) {
    case .success:
      XCTFail("suspended admission must refuse new work")
    case .failure(let error):
      XCTAssertEqual(hostErrorCode(error), .hostSuspended)
    }

    runtime.resumeFromBackground()
    if case .failure(let error) = performAndWait(runtime, { ran = true }) {
      XCTFail("resumed admission must readmit: \(error)")
    }

    let stopped = expectation(description: "stop confirm")
    runtime.shutdown { outcome in
      XCTAssertEqual(outcome, .closed, "an admitted stop confirms a real closure")
      stopped.fulfill()
    }
    wait(for: [stopped], timeout: 20)
    switch performAndWait(runtime, { XCTFail("must not run") }) {
    case .success:
      XCTFail("shutdown is terminal")
    case .failure(let error):
      XCTAssertEqual(hostErrorCode(error), .hostShutdown)
    }
    // Idempotent: a second shutdown still confirms the SAME closed outcome.
    let second = expectation(description: "second stop confirm")
    runtime.shutdown { outcome in
      XCTAssertEqual(outcome, .closed, "the confirmed chain is reused, not re-run")
      second.fulfill()
    }
    wait(for: [second], timeout: 20)
  }

  func testFactsReportSharedBundleAbsentHonestly() throws {
    let (container, directory) = try makeContainer("runtime-async-facts")
    defer { try? FileManager.default.removeItem(at: directory) }
    let runtime = makeRuntime("runtime-async-facts", container: container)
    let facts = startAndWait(runtime, expecting: .running)
    // The candidate ABI vocabulary (engineStatus "unavailable_no_bundle",
    // numeric abiVersionExpected/bundleAbiVersion) is intentionally
    // superseded (phase 4C1): identity readiness is a distinct explicit
    // fact and the documented ABI version is a string.
    XCTAssertEqual(facts.engineStatus, "unavailable")
    XCTAssertEqual(facts.engineReason, "shared_bundle_absent")
    XCTAssertFalse(facts.identityReady)
    XCTAssertEqual(facts.abiVersion, "1.0")
    XCTAssertEqual(facts.bootstrapErrorCode, "shared_bundle_absent")
    XCTAssertTrue(facts.sqliteOpen)
    XCTAssertTrue(facts.privateFilesAvailable)
    // Secure-storage availability is a PROBE fact: available or locked
    // (distinct), never both, never the old "store object exists" claim.
    // The probe hit the injected FAKE backend — never production storage.
    XCTAssertTrue(facts.secureStorageAvailable || facts.secureStorageLocked)
    XCTAssertFalse(facts.secureStorageAvailable && facts.secureStorageLocked)
    // The trusted engine refuses rather than fakes success.
    switch invokeAndWait(runtime, entry: "any.entry", payloadJSON: "{}") {
    case .success:
      XCTFail("invokeTrusted must refuse without the shared core")
    case .failure(let error):
      XCTAssertEqual(hostErrorCode(error), .runtimeUnavailable)
    }
    // Close the still-open owner database BEFORE the deferred directory
    // removal (finding 9: never unlink a live database file).
    XCTAssertEqual(shutdownAndWait(runtime), .closed)
  }

  func testShutdownClosesTheOwnerDatabaseIdempotently() throws {
    let (container, directory) = try makeContainer("runtime-async-close")
    defer { try? FileManager.default.removeItem(at: directory) }
    let runtime = makeRuntime("runtime-async-close", container: container)
    _ = startAndWait(runtime, expecting: .running)
    XCTAssertTrue(runtime.facts().sqliteOpen)
    let stopped = expectation(description: "stop confirm")
    runtime.shutdown { outcome in
      XCTAssertEqual(outcome, .closed, "the owner database closes for real")
      stopped.fulfill()
    }
    wait(for: [stopped], timeout: 20)
    XCTAssertFalse(runtime.facts().sqliteOpen)
  }

  // MARK: - Fail-closed startup and teardown (phase 3)

  func testUnusableContainerFailsClosedAndTearsDownPartialState() throws {
    // A root UNDER a regular file cannot be created: startup must fail
    // honestly, hold no half-open resources, and never fall back anywhere.
    let parent = try keeTestDirectory("runtime-async-fail")
    defer { try? FileManager.default.removeItem(at: parent) }
    let blocker = parent.appendingPathComponent("blocker")
    try Data("not a directory".utf8).write(to: blocker)
    let container = KeeCoContainer(
      root: blocker.appendingPathComponent("KeeCo"),
      bundleResourceName: "absent-bundle",
      bundleResourceExtension: "js"
    )
    let runtime = makeRuntime("runtime-async-fail", container: container)
    let facts = startAndWait(runtime, expecting: .failed)
    XCTAssertEqual(facts.bootstrapErrorCode, KeeCoHostErrorCode.hostNotStarted.rawValue)
    XCTAssertFalse(facts.sqliteOpen)
    XCTAssertFalse(facts.privateFilesAvailable)
    XCTAssertFalse(facts.secureStorageAvailable)
    // A failed start does not re-run on retry: the failure stands.
    let retried = startAndWait(runtime, expecting: .failed)
    XCTAssertEqual(retried.bootstrapErrorCode, KeeCoHostErrorCode.hostNotStarted.rawValue)
  }

  func testNilContainerIsAHostNotStartedFactNotATempFallback() {
    let runtime = makeRuntime("runtime-async-nil", container: nil)
    // Before any start: the fail-closed fact is already visible.
    XCTAssertEqual(
      runtime.facts().bootstrapErrorCode, KeeCoHostErrorCode.hostNotStarted.rawValue
    )
    let facts = startAndWait(runtime, expecting: .failed)
    XCTAssertEqual(facts.bootstrapErrorCode, KeeCoHostErrorCode.hostNotStarted.rawValue)
    XCTAssertEqual(facts.engineReason, "container_unavailable")
    XCTAssertFalse(facts.sqliteOpen)
  }

  // MARK: - Lifecycle race hardening (phase 3B)

  func testStartWhileStartingChainsRatherThanCompletingEarly() throws {
    let (container, directory) = try makeContainer("runtime-async-chain")
    defer { try? FileManager.default.removeItem(at: directory) }
    let runtime = makeRuntime("runtime-async-chain", container: container)

    runtime.queue.suspend()
    let first = expectation(description: "first start completion")
    let second = expectation(description: "chained second start completion")
    runtime.start { facts in
      XCTAssertEqual(facts.phase, "running")
      first.fulfill()
    }
    // While starting (the startup block cannot run yet), a second start
    // must CHAIN to the real startup, not complete with interim facts.
    runtime.start { facts in
      XCTAssertEqual(facts.phase, "running")
      second.fulfill()
    }
    runtime.queue.resume()
    wait(for: [first, second], timeout: 20)
    XCTAssertEqual(runtime.facts().phase, "running")
  }

  func testConcurrentStartsAndShutdownsNeverReopenResources() throws {
    // Repeated, interleaved start/shutdown calls from several threads: no
    // stale lifecycle block may (re)open resources after a shutdown, the
    // final state is terminal, and every waiter fires exactly once.
    for cycle in 0..<3 {
      let (container, directory) = try makeContainer("runtime-async-race-\(cycle)")
      defer { try? FileManager.default.removeItem(at: directory) }
      let runtime = makeRuntime("runtime-async-race-\(cycle)", container: container)

      // Deterministic mix: exactly three starts and two shutdowns per
      // cycle (Bool.random could omit shutdown entirely), each with its
      // OWN expectation assigned up front and fulfilled exactly once by
      // its own callback. All five race on one concurrent queue, so the
      // interleaving still varies while the mix is fixed.
      let starts = (0..<3).map { expectation(description: "start-\($0) cycle \(cycle)") }
      let stops = (0..<2).map { expectation(description: "stop-\($0) cycle \(cycle)") }
      let plan: [(isStart: Bool, exp: XCTestExpectation)] = [
        (true, starts[0]), (false, stops[0]), (true, starts[1]),
        (false, stops[1]), (true, starts[2]),
      ]
      let racing = DispatchQueue(label: "keeco.tests.race", attributes: .concurrent)
      for call in plan {
        racing.async {
          if call.isStart {
            runtime.start { facts in
              // Whatever wins, the completion must report a REAL phase,
              // never an interim lie like "starting".
              XCTAssertNotEqual(facts.phase, "starting", "cycle \(cycle)")
              call.exp.fulfill()
            }
          } else {
            runtime.shutdown { outcome in
              XCTAssertEqual(outcome, .closed, "cycle \(cycle): a stop confirms a real closure")
              call.exp.fulfill()
            }
          }
        }
      }
      // Bounded XCTest wait: services the run loop and fails loudly if any
      // per-call completion is abandoned (no DispatchGroup spin loop).
      wait(for: starts + stops, timeout: 20)
      // A final shutdown settles the runtime deterministically.
      let settled = expectation(description: "settling shutdown")
      runtime.shutdown { outcome in
        XCTAssertEqual(outcome, .closed, "cycle \(cycle): the settling stop closes for real")
        settled.fulfill()
      }
      wait(for: [settled], timeout: 20)
      let facts = runtime.facts()
      XCTAssertEqual(facts.phase, "shutDown", "cycle \(cycle)")
      XCTAssertFalse(facts.sqliteOpen, "no resource survives the final shutdown")
      // Terminal: a start after shutdown never resurrects the runtime.
      let postShutdown = startAndWait(runtime, expecting: .shutDown)
      XCTAssertFalse(postShutdown.sqliteOpen, "cycle \(cycle)")
    }
  }

  func testRepeatedShutdownsEachConfirmOnlyAfterResourcesClosed() throws {
    // Phase 3D: with the queue blocked, each shutdown call enqueues its OWN
    // idempotent teardown block (no shared waiter list). The FIRST
    // confirmation must already observe the terminal phase and closed
    // resources — a confirmation may never precede the actual closure of
    // its own teardown block, and the second caller's block repeats the
    // idempotent teardown after the same closed state.
    let (container, directory) = try makeContainer("runtime-3c-shutdowns")
    defer { try? FileManager.default.removeItem(at: directory) }
    let runtime = makeRuntime("runtime-3c-shutdowns", container: container)
    _ = startAndWait(runtime, expecting: .running)

    runtime.queue.suspend()
    let first = expectation(description: "first stop confirm")
    let second = expectation(description: "second stop confirm")
    runtime.shutdown { outcome in
      XCTAssertEqual(outcome, .closed, "the first confirm observes a real closed outcome")
      let facts = runtime.facts()
      XCTAssertEqual(facts.phase, "shutDown", "the first confirm sees terminal state")
      XCTAssertFalse(facts.sqliteOpen, "the first confirm sees closed resources")
      first.fulfill()
    }
    runtime.shutdown { outcome in
      XCTAssertEqual(outcome, .closed, "the second confirm reuses the confirmed closure")
      second.fulfill()
    }
    runtime.queue.resume()
    wait(for: [first], timeout: 20)
    wait(for: [second], timeout: 20)
    XCTAssertFalse(runtime.facts().sqliteOpen)
  }

  func testShutdownWhileIdleIsTerminalAndBlocksLaterStart() throws {
    // Phase 3C: shutdown commits terminal intent synchronously from ANY
    // phase, so a start issued afterwards — even with the queue still
    // blocked — completes immediately from the committed phase and never
    // opens anything; the queued teardown confirms after resume.
    let (container, directory) = try makeContainer("runtime-3c-idle")
    defer { try? FileManager.default.removeItem(at: directory) }
    let runtime = makeRuntime("runtime-3c-idle", container: container)

    runtime.queue.suspend()
    let confirmed = expectation(description: "idle stop confirm")
    runtime.shutdown { outcome in
      XCTAssertEqual(outcome, .closed, "an idle shutdown still confirms a real closure")
      confirmed.fulfill()
    }
    let started = expectation(description: "start after idle shutdown")
    var startFacts: KeeTrustedRuntime.Facts?
    runtime.start { facts in
      startFacts = facts
      started.fulfill()
    }
    // The start completes WITHOUT the queue (immediate terminal facts) —
    // deterministic proof that no startup can supersede terminal intent.
    wait(for: [started], timeout: 5)
    XCTAssertEqual(startFacts?.phase, "shutDown")
    XCTAssertFalse(startFacts?.sqliteOpen ?? true)
    runtime.queue.resume()
    wait(for: [confirmed], timeout: 20)
    XCTAssertEqual(runtime.facts().phase, "shutDown")
    XCTAssertFalse(runtime.facts().sqliteOpen)
  }

  // MARK: - Bounded pending completions (phase 3)

  func testPendingCompletionsAreBounded() throws {
    let (container, directory) = try makeContainer("runtime-async-bounded")
    defer { try? FileManager.default.removeItem(at: directory) }
    let runtime = makeRuntime("runtime-async-bounded", container: container)
    _ = startAndWait(runtime, expecting: .running)

    // Freeze the trusted queue so nothing drains while we flood it.
    runtime.queue.suspend()
    let overLimit = 6
    let accepted = expectation(description: "accepted completions")
    accepted.expectedFulfillmentCount = 64
    let refused = expectation(description: "refused completions")
    refused.expectedFulfillmentCount = overLimit
    var refusals: [KeeCoHostError] = []
    let refusalLock = NSLock()
    for _ in 0..<(64 + overLimit) {
      runtime.performAdmitted({}, completion: { result in
        switch result {
        case .success:
          accepted.fulfill()
        case .failure(let error):
          refusalLock.lock()
          refusals.append(error)
          refusalLock.unlock()
          refused.fulfill()
        }
      })
    }
    runtime.queue.resume()
    wait(for: [accepted, refused], timeout: 30)
    XCTAssertEqual(refusals.count, overLimit)
    for error in refusals {
      XCTAssertEqual(hostErrorCode(error), .hostCallNotAvailable)
    }
    // Close the owner database before the deferred directory removal.
    XCTAssertEqual(shutdownAndWait(runtime), .closed)
  }

  // MARK: - Request cancellation vs stop confirmation (distinct, phase 3)

  func testRequestCancellationAbandonsOnlyThatRequest() throws {
    let (container, directory) = try makeContainer("runtime-async-cancel")
    defer { try? FileManager.default.removeItem(at: directory) }
    let runtime = makeRuntime("runtime-async-cancel", container: container)
    _ = startAndWait(runtime, expecting: .running)

    runtime.queue.suspend()
    let cancelled = expectation(description: "cancelled request completion")
    var cancelOutcome: Result<String?, KeeCoHostError>?
    let token = runtime.invokeTrusted("any.entry", payloadJSON: "{}") { result in
      cancelOutcome = result
      cancelled.fulfill()
    }
    // A different pending request, untouched by the cancellation.
    let bystander = expectation(description: "bystander completion")
    var bystanderOutcome: Result<String?, KeeCoHostError>?
    runtime.invokeTrusted("other.entry", payloadJSON: "{}") { result in
      bystanderOutcome = result
      bystander.fulfill()
    }
    token.cancel()
    runtime.queue.resume()
    wait(for: [cancelled, bystander], timeout: 20)

    guard case .failure(let cancelError) = cancelOutcome else {
      XCTFail("cancelled request must not succeed")
      return
    }
    XCTAssertEqual(hostErrorCode(cancelError), .hostCallNotAvailable)
    XCTAssertTrue(cancelError.detail.contains("request_cancelled"))
    // The bystander ran and got the honest engine refusal instead.
    guard case .failure(let bystanderError) = bystanderOutcome else {
      XCTFail("bystander must reach the engine refusal, not be cancelled")
      return
    }
    XCTAssertEqual(hostErrorCode(bystanderError), .runtimeUnavailable)
  }

  func testStopConfirmCompletesPendingRequestsDistinctlyAndInOrder() throws {
    let (container, directory) = try makeContainer("runtime-async-stopconfirm")
    defer { try? FileManager.default.removeItem(at: directory) }
    let runtime = makeRuntime("runtime-async-stopconfirm", container: container)
    _ = startAndWait(runtime, expecting: .running)

    runtime.queue.suspend()
    let pending = expectation(description: "pending request completion")
    var pendingOutcome: Result<String?, KeeCoHostError>?
    runtime.invokeTrusted("any.entry", payloadJSON: "{}") { result in
      pendingOutcome = result
      pending.fulfill()
    }
    let stopped = expectation(description: "stop confirm")
    runtime.shutdown { outcome in
      XCTAssertEqual(outcome, .closed, "the stop confirm follows a real closure")
      stopped.fulfill()
    }
    runtime.queue.resume()
    // The request completion must be DELIVERED before the stop-confirm
    // (single main-queue hop, no re-dispatch reordering). XCTest's default
    // `enforceOrder` is FALSE — order must be requested explicitly.
    wait(for: [pending, stopped], timeout: 20, enforceOrder: true)

    guard case .failure(let error) = pendingOutcome else {
      XCTFail("pending request must not succeed across shutdown")
      return
    }
    XCTAssertEqual(hostErrorCode(error), .hostShutdown)
    XCTAssertFalse(error.detail.contains("request_cancelled"))
  }

  func testRequestEnqueuedAfterShutdownRefusesAfterItsStopConfirm() throws {
    // Phase 3D ordering statement: a request whose queue block lands AFTER
    // a shutdown's own teardown block refuses with `hostShutdown`, and its
    // completion is delivered AFTER that shutdown's stop-confirm (each side
    // makes exactly one main-queue hop, so main-queue order matches queue
    // order). `enforceOrder: true` is explicit because XCTest's default
    // is FALSE — this pins the delivery order, not just both completions.
    let (container, directory) = try makeContainer("runtime-3d-postshutdown")
    defer { try? FileManager.default.removeItem(at: directory) }
    let runtime = makeRuntime("runtime-3d-postshutdown", container: container)
    _ = startAndWait(runtime, expecting: .running)

    runtime.queue.suspend()
    let stopped = expectation(description: "stop confirm")
    runtime.shutdown { outcome in
      XCTAssertEqual(outcome, .closed, "the ordering claim rides a real closed outcome")
      stopped.fulfill()
    }
    let refused = expectation(description: "post-shutdown request refusal")
    var refusedOutcome: Result<String?, KeeCoHostError>?
    runtime.invokeTrusted("any.entry", payloadJSON: "{}") { result in
      refusedOutcome = result
      refused.fulfill()
    }
    runtime.queue.resume()
    wait(for: [stopped, refused], timeout: 20, enforceOrder: true)

    guard case .failure(let error) = refusedOutcome else {
      XCTFail("a request enqueued after shutdown must refuse")
      return
    }
    XCTAssertEqual(hostErrorCode(error), .hostShutdown)
  }

  func testRequestAfterShutdownRefusesAfterTheRealCarrierClose() throws {
    // Phase 4C1R4 finding 3 (real-carrier coverage): the ordering contract
    // is NOT a no-engine shortcut — against the ACTUAL shared engine the
    // close is asynchronous (shared close + raw release hop through the
    // engine), yet a request submitted after the shutdown must still be
    // refused only AFTER that close attempt's stop-confirm.
    let (container, directory) = try makeRealContainer("runtime-4c1r4-order-real")
    let runtime = makeRuntime("runtime-4c1r4-order-real", container: container)
    addTeardownBlock { self.shutdownAndCleanup(runtime, directory: directory) }
    XCTAssertTrue(startAndWait(runtime, expecting: .running).identityReady)

    runtime.queue.suspend()
    let stopped = expectation(description: "stop confirm")
    runtime.shutdown { outcome in
      XCTAssertEqual(outcome, .closed, "the real carrier closes for real")
      stopped.fulfill()
    }
    let refused = expectation(description: "post-shutdown request refusal")
    var refusedOutcome: Result<String?, KeeCoHostError>?
    runtime.invokeTrusted("owner.current", payloadJSON: "null") { result in
      refusedOutcome = result
      refused.fulfill()
    }
    runtime.queue.resume()
    wait(for: [stopped, refused], timeout: 30, enforceOrder: true)

    guard case .failure(let error) = refusedOutcome else {
      XCTFail("a request enqueued after shutdown must refuse")
      return
    }
    XCTAssertEqual(hostErrorCode(error), .hostShutdown)
  }

  func testRequestAfterFailedCloseRefusesAfterTheExplicitFailure() throws {
    // Phase 4C1R4 finding 3 (failed-close coverage): the FIRST close attempt
    // FAILS through the recoverable transient fixture (adopted real engine,
    // startup untouched). The shutdown's own stop-confirm delivers the
    // explicit `.closeFailed` FIRST and only then is the post-shutdown
    // request refused — never dropped, never a fake closed. The refusal
    // joining the failed chain must NOT restart the close (SQLite provably
    // still open); only an EXPLICIT fresh shutdown actually closes, and the
    // fixture directory is removed only AFTER that confirmed closure.
    let (container, directory) = try makeRealContainer("runtime-4c1r4-order-failed")
    let runtime = makeRuntime(
      "runtime-4c1r4-order-failed", container: container,
      edgeFactory: { TransientCloseFailingEdge(database: $0) }
    )
    // Reliable cleanup for an early test failure: a controlled retry closes
    // for real (the transient fixture forwards every later close), and the
    // directory is unlinked only after an ACTUAL guarded closure — an
    // assertion alone never gates control flow, so the unlink happens only
    // on a real `.closed` outcome plus a closed raw fact; otherwise the
    // fixture is RETAINED with a failure report.
    var confirmedClosed = false
    addTeardownBlock { [weak self] in
      guard let self else { return }
      if !confirmedClosed {
        confirmedClosed = (shutdownAndWait(runtime) == .closed)
      }
      guard confirmedClosed, !runtime.facts().sqliteOpen else {
        XCTFail(
          "fixture retained: cleanup requires a confirmed closed outcome and a closed raw fact")
        return
      }
      try? FileManager.default.removeItem(at: directory)
    }
    // Startup is real (the edge forwards everything but close): the actual
    // shared engine is adopted and initialized, so the failing attempt is
    // the adopted-engine close path, not a no-engine shortcut.
    XCTAssertTrue(startAndWait(runtime, expecting: .running).identityReady)

    runtime.queue.suspend()
    let stopped = expectation(description: "explicit close failure confirm")
    runtime.shutdown { outcome in
      guard case .closeFailed = outcome else {
        XCTFail("the transient fixture failure must be explicit: \(outcome)")
        return
      }
      stopped.fulfill()
    }
    let refused = expectation(description: "post-shutdown request refusal")
    var refusedOutcome: Result<String?, KeeCoHostError>?
    runtime.invokeTrusted("owner.current", payloadJSON: "null") { result in
      refusedOutcome = result
      refused.fulfill()
    }
    runtime.queue.resume()
    wait(for: [stopped, refused], timeout: 30, enforceOrder: true)

    guard case .failure(let error) = refusedOutcome else {
      XCTFail("a request enqueued after a failed close must refuse")
      return
    }
    XCTAssertEqual(hostErrorCode(error), .hostShutdown)
    // The refusal did NOT implicitly retry the failed close: the raw owner
    // database is provably still open (handles retained by design).
    XCTAssertTrue(
      runtime.facts().sqliteOpen,
      "the refused joiner must not have restarted or closed the failed chain")

    // The EXPLICIT fresh retry closes for real; confirmedClosed is set only
    // from the ACTUAL guarded result (never unconditionally after an
    // assertion), so cleanup unlinks only a genuinely closed fixture.
    let retryOutcome = shutdownAndWait(runtime)
    guard retryOutcome == .closed, !runtime.facts().sqliteOpen else {
      XCTFail("the explicit retry must actually close: \(retryOutcome)")
      return
    }
    confirmedClosed = true
  }

  // MARK: - Deadline-bounded background drain (phase 3B)

  func testSuspendDrainReportsExpiredWhenTheBarrierIsNotReached() throws {
    let (container, directory) = try makeContainer("runtime-async-drain")
    defer { try? FileManager.default.removeItem(at: directory) }
    let runtime = makeRuntime("runtime-async-drain", container: container)
    _ = startAndWait(runtime, expecting: .running)

    // Freeze the queue: the drain barrier cannot run within the deadline,
    // so the outcome must be .expired — admission closed, NO stop claimed.
    runtime.queue.suspend()
    let outcome = suspendAndWait(runtime, deadline: 0.2)
    XCTAssertEqual(outcome, .expired, "an unreached barrier must not report drained")
    runtime.queue.resume()
    // Admission is closed either way (the work block runs on the resumed
    // queue and is refused by the suspended admission).
    switch performAndWait(runtime, { XCTFail("must not run") }) {
    case .success:
      XCTFail("suspended admission must refuse new work even after expiry")
    case .failure(let error):
      XCTAssertEqual(hostErrorCode(error), .hostSuspended)
    }
    runtime.resumeFromBackground()
    // Once the queue can drain, the same call reports .drained.
    XCTAssertEqual(suspendAndWait(runtime, deadline: 2.0), .drained)
    runtime.resumeFromBackground()
    let stopped = expectation(description: "stop confirm")
    runtime.shutdown { outcome in
      XCTAssertEqual(outcome, .closed, "the drain test ends in a real closure")
      stopped.fulfill()
    }
    wait(for: [stopped], timeout: 20)
  }

  // MARK: - Deterministic repeated lifecycle (phase 3)

  func testRepeatedStartupShutdownCyclesAreDeterministic() throws {
    for cycle in 0..<3 {
      let (container, directory) = try makeContainer("runtime-async-cycle-\(cycle)")
      defer { try? FileManager.default.removeItem(at: directory) }
      let runtime = makeRuntime("runtime-async-cycle-\(cycle)", container: container)
      let startFacts = startAndWait(runtime, expecting: .running)
      XCTAssertTrue(startFacts.sqliteOpen, "cycle \(cycle)")
      let stopped = expectation(description: "stop confirm \(cycle)")
      runtime.shutdown { outcome in
        XCTAssertEqual(outcome, .closed, "cycle \(cycle): each cycle closes for real")
        stopped.fulfill()
      }
      wait(for: [stopped], timeout: 20)
      let endFacts = runtime.facts()
      XCTAssertFalse(endFacts.sqliteOpen, "cycle \(cycle)")
      XCTAssertEqual(endFacts.phase, KeeTrustedRuntime.Phase.shutDown.rawValue)
      XCTAssertEqual(endFacts.engineStatus, "closed")
      // A start after shutdown never resurrects the runtime.
      let postShutdown = startAndWait(runtime, expecting: .shutDown)
      XCTAssertFalse(postShutdown.sqliteOpen, "cycle \(cycle)")
    }
  }

  // MARK: - The ACTUAL shared carrier (phase 4C1)

  /** Minimal injectable epoch clock (identity expiry control, ms). */
  private final class RuntimeFakeClock {
    private let clockLock = NSLock()
    private var millis: Double
    init(startMillis: Double = 1_700_000_000_000) { millis = startMillis }
    var now: Double {
      clockLock.lock()
      defer { clockLock.unlock() }
      return millis
    }
    func advance(by ms: Double) {
      clockLock.lock()
      millis += ms
      clockLock.unlock()
    }
  }

  /**
   * RECOVERABLE close-failure fixture (phase 4C1R1 finding 9): refuses the
   * FIRST close() only and forwards every later one, so a controlled
   * transient failure is actually RETRIED through the real chain and the
   * actual raw closure is CONFIRMED before any cleanup. The shared engine
   * otherwise runs against the real owner database untouched.
   * Fixture-owned; no production caller ever sees it.
   */
  private final class TransientCloseFailingEdge: KeeTrustedSqliteEdge {
    private let inner: KeeSqliteDatabaseEdge
    private var refuseNextClose: Bool
    init(database: KeeSqliteDatabase) {
      inner = KeeSqliteDatabaseEdge(database: database)
      refuseNextClose = true
    }
    var path: String { inner.path }
    var exclusive: Bool { inner.exclusive }
    var isClosed: Bool { inner.isClosed }
    func execute(
      _ sql: String, params: [KeeSqliteDatabase.Value]
    ) throws -> KeeSqliteDatabase.Outcome {
      try inner.execute(sql, params: params)
    }
    func executeScript(_ sql: String) throws { try inner.executeScript(sql) }
    func close() throws {
      if refuseNextClose {
        refuseNextClose = false
        throw KeeCoHostError(code: .sqliteCloseFailed, detail: "fixture transient close failure")
      }
      try inner.close()
    }
  }

  /**
   * Statement-failure fixture (deterministic failed initialize): the first
   * N statements throw, everything after forwards — the actual shared
   * fail-closed initialize path runs for real. Fixture-owned.
   */
  private final class StatementFailingEdge: KeeTrustedSqliteEdge {
    private let inner: KeeSqliteDatabaseEdge
    private var remainingFailures: Int
    init(database: KeeSqliteDatabase, failingStatements: Int) {
      inner = KeeSqliteDatabaseEdge(database: database)
      remainingFailures = failingStatements
    }
    var path: String { inner.path }
    var exclusive: Bool { inner.exclusive }
    var isClosed: Bool { inner.isClosed }
    func execute(
      _ sql: String, params: [KeeSqliteDatabase.Value]
    ) throws -> KeeSqliteDatabase.Outcome {
      if remainingFailures > 0 {
        remainingFailures -= 1
        throw KeeCoHostError(code: .sqliteStepFailed, detail: "fixture statement failure")
      }
      return try inner.execute(sql, params: params)
    }
    func executeScript(_ sql: String) throws {
      if remainingFailures > 0 {
        remainingFailures -= 1
        throw KeeCoHostError(code: .sqliteStepFailed, detail: "fixture statement failure")
      }
      try inner.executeScript(sql)
    }
    func close() throws { try inner.close() }
  }

  // MARK: - Controlled Promise/gate fixtures through the REAL carrier
  // (phase 4C1R1 finding 9: clearly labeled TEST-ONLY seams, injected via
  // the runtime's carrierPatchSource test parameter — never reachable from
  // production UI. Each wraps the REAL bundle's install so the shared
  // engine core itself is untouched and every non-gated member forwards.)

  /** 'test.never' invokes never settle (deadline/cancellation proofs). */
  private static let neverSettlingEntryPatch = """
  (function () {
    var real = globalThis.keecoTrusted;
    var realInstall = real.install;
    globalThis.keecoTrusted = {
      abiVersion: real.abiVersion,
      utf8: real.utf8,
      install: function (host) {
        var engine = realInstall(host);
        return {
          abi: engine.abi,
          state: function () { return engine.state(); },
          initialize: function (payload) { return engine.initialize(payload); },
          invoke: function (entry, payload, callId) {
            if (entry === 'test.never') return;
            return engine.invoke(entry, payload, callId);
          },
          cancel: function (callId) { return engine.cancel(callId); },
          drain: function () { return engine.drain(); },
          suspend: function () { return engine.suspend(); },
          resume: function () { return engine.resume(); },
          close: function () { return engine.close(); }
        };
      }
    };
  })();
  """

  /**
   * Gated REAL suspend (phase 4C1R2 finding 3): the gate defers CALLING the
   * actual engine.suspend until the native test control releases it, then
   * settles with the real transition's own result — the underlying engine
   * stays in its true state across the hold (a bare gated Promise that
   * never invoked the real method would leave the engine un-suspended and
   * invalidate the test). Single-shot control, installed at gate entry.
   */
  private static let suspendHangPatch = """
  (function () {
    var real = globalThis.keecoTrusted;
    var realInstall = real.install;
    globalThis.keecoTrusted = {
      abiVersion: real.abiVersion,
      utf8: real.utf8,
      install: function (host) {
        var engine = realInstall(host);
        return {
          abi: engine.abi,
          state: function () { return engine.state(); },
          initialize: function (payload) { return engine.initialize(payload); },
          invoke: function (entry, payload, callId) {
            return engine.invoke(entry, payload, callId);
          },
          cancel: function (callId) { return engine.cancel(callId); },
          drain: function () { return engine.drain(); },
          suspend: function () {
            return new Promise(function (resolve) {
              globalThis.keecoCarrierTestControl = function () {
                resolve(engine.suspend());
              };
            });
          },
          resume: function () { return engine.resume(); },
          close: function () { return engine.close(); }
        };
      }
    };
  })();
  """

  /** Gated REAL resume — same shape as the suspend gate (single-shot). */
  private static let resumeHangPatch = """
  (function () {
    var real = globalThis.keecoTrusted;
    var realInstall = real.install;
    globalThis.keecoTrusted = {
      abiVersion: real.abiVersion,
      utf8: real.utf8,
      install: function (host) {
        var engine = realInstall(host);
        return {
          abi: engine.abi,
          state: function () { return engine.state(); },
          initialize: function (payload) { return engine.initialize(payload); },
          invoke: function (entry, payload, callId) {
            return engine.invoke(entry, payload, callId);
          },
          cancel: function (callId) { return engine.cancel(callId); },
          drain: function () { return engine.drain(); },
          suspend: function () { return engine.suspend(); },
          resume: function () {
            return new Promise(function (resolve) {
              globalThis.keecoCarrierTestControl = function () {
                resolve(engine.resume());
              };
            });
          },
          close: function () { return engine.close(); }
        };
      }
    };
  })();
  """

  /** Gated REAL drain — the suspend transition itself runs untouched; the
   *  gate defers calling the actual engine.drain (single-shot). */
  private static let drainHangPatch = """
  (function () {
    var real = globalThis.keecoTrusted;
    var realInstall = real.install;
    globalThis.keecoTrusted = {
      abiVersion: real.abiVersion,
      utf8: real.utf8,
      install: function (host) {
        var engine = realInstall(host);
        return {
          abi: engine.abi,
          state: function () { return engine.state(); },
          initialize: function (payload) { return engine.initialize(payload); },
          invoke: function (entry, payload, callId) {
            return engine.invoke(entry, payload, callId);
          },
          cancel: function (callId) { return engine.cancel(callId); },
          drain: function () {
            return new Promise(function (resolve) {
              globalThis.keecoCarrierTestControl = function () {
                resolve(engine.drain());
              };
            });
          },
          suspend: function () { return engine.suspend(); },
          resume: function () { return engine.resume(); },
          close: function () { return engine.close(); }
        };
      }
    };
  })();
  """

  /**
   * Controlled FAILING drain (labeled fixture): the real suspend runs; the
   * drain gate REJECTS on release — an actual shared drain failure with the
   * engine truly suspended, proving the failure is reported honestly and
   * never laundered into a later caller's `.drained`.
   */
  private static let drainFailingPatch = """
  (function () {
    var real = globalThis.keecoTrusted;
    var realInstall = real.install;
    globalThis.keecoTrusted = {
      abiVersion: real.abiVersion,
      utf8: real.utf8,
      install: function (host) {
        var engine = realInstall(host);
        return {
          abi: engine.abi,
          state: function () { return engine.state(); },
          initialize: function (payload) { return engine.initialize(payload); },
          invoke: function (entry, payload, callId) {
            return engine.invoke(entry, payload, callId);
          },
          cancel: function (callId) { return engine.cancel(callId); },
          drain: function () {
            return new Promise(function (resolve, reject) {
              globalThis.keecoCarrierTestControl = function () {
                reject(new Error('fixture controlled drain failure'));
              };
            });
          },
          suspend: function () { return engine.suspend(); },
          resume: function () { return engine.resume(); },
          close: function () { return engine.close(); }
        };
      }
    };
  })();
  """

  /**
   * Gated REAL owner.current (held revalidation): the FIRST
   * owner.current invoke defers calling the actual engine.invoke until
   * the native test control releases it, then settles with the real
   * result — used to hold the post-resume revalidation mid-flight.
   */
  private static let heldCurrentPatch = """
  (function () {
    var real = globalThis.keecoTrusted;
    var realInstall = real.install;
    globalThis.keecoTrusted = {
      abiVersion: real.abiVersion,
      utf8: real.utf8,
      install: function (host) {
        var engine = realInstall(host);
        return {
          abi: engine.abi,
          state: function () { return engine.state(); },
          initialize: function (payload) { return engine.initialize(payload); },
          invoke: function (entry, payload, callId) {
            if (entry === 'owner.current' && !globalThis.keecoCurrentGated) {
              globalThis.keecoCurrentGated = true;
              return new Promise(function (resolve) {
                globalThis.keecoCarrierTestControl = function () {
                  resolve(engine.invoke(entry, payload, callId));
                };
              });
            }
            return engine.invoke(entry, payload, callId);
          },
          cancel: function (callId) { return engine.cancel(callId); },
          drain: function () { return engine.drain(); },
          suspend: function () { return engine.suspend(); },
          resume: function () { return engine.resume(); },
          close: function () { return engine.close(); }
        };
      }
    };
  })();
  """

  /**
   * Deterministic installed-acknowledgement (phase 4C1R2 finding 3): one
   * native queue barrier proves nothing about the inner Promise stage, so
   * this polls the engine's TEST-ONLY presence probe (short async retries,
   * no thread sleep, no spin loop) until the fixture control reports
   * INSTALLED — only then does a test assert or release the gate.
   */
  private func waitForFixtureControl(
    _ runtime: KeeTrustedRuntime,
    file: StaticString = #filePath,
    line: UInt = #line
  ) {
    let installed = expectation(description: "fixture control installed")
    func check(remaining: Int) {
      guard let engine = runtime.engine else {
        XCTFail("no engine for the fixture control probe", file: file, line: line)
        installed.fulfill()
        return
      }
      engine.probeCarrierControlInstalled { ok in
        if ok {
          installed.fulfill()
        } else if remaining > 0 {
          DispatchQueue.main.asyncAfter(deadline: .now() + 0.02) {
            check(remaining: remaining - 1)
          }
        } else {
          XCTFail(
            "the fixture control was never installed — the gate stage was not reached",
            file: file, line: line)
          installed.fulfill()
        }
      }
    }
    check(remaining: 200)
    wait(for: [installed], timeout: 10)
  }

  /** Releases the installed single-shot fixture control (on the engine
   *  queue) and asserts it actually fired. */
  private func releaseFixtureControl(
    _ runtime: KeeTrustedRuntime,
    file: StaticString = #filePath,
    line: UInt = #line
  ) {
    let released = expectation(description: "fixture control released")
    runtime.engine?.probeInvokeTestControl { ok in
      XCTAssertTrue(ok, "the fixture control must be installed and released", file: file, line: line)
      released.fulfill()
    }
    wait(for: [released], timeout: 10)
  }

  /** Parses a sanitized account view; nil for "null"/absent/malformed. */
  private func parseAccountView(_ resultJSON: String?) -> [String: Any]? {
    guard
      let text = resultJSON,
      let data = text.data(using: .utf8),
      let parsed = try? JSONSerialization.jsonObject(with: data)
    else { return nil }
    if parsed is NSNull { return nil }
    return parsed as? [String: Any]
  }

  func testRealCarrierBootstrapsIdentityAndReopenKeepsTheSameAccount() throws {
    let (container, directory) = try makeRealContainer("runtime-4c1r1-real")
    let keychain = makeTestKeychain(label: "runtime-4c1r1-real")
    let runtime = makeRuntime("runtime-4c1r1-real", container: container, keychainStore: keychain)
    // UNMODIFIED carrier (no patch): the actual happy path. Teardown blocks
    // guarantee confirmed close before the directory is ever unlinked, even
    // on an early guard return (finding 9).
    addTeardownBlock { self.shutdownAndCleanup(runtime, directory: directory) }
    let facts = startAndWait(runtime, expecting: .running)
    XCTAssertTrue(facts.identityReady, "identity readiness requires the REAL sanitized view")
    XCTAssertEqual(facts.engineStatus, "ready")
    XCTAssertEqual(facts.engineReason, "ready")
    XCTAssertEqual(facts.abiVersion, "1.0")
    XCTAssertNil(facts.bootstrapErrorCode)

    // The default account view through the runtime's content-free entry.
    guard
      case .success(let currentJSON) = invokeAndWait(
        runtime, entry: "owner.current", payloadJSON: "null"),
      let view = parseAccountView(currentJSON),
      let ownerId = view["ownerId"] as? String,
      !ownerId.isEmpty
    else {
      XCTFail("owner.current must return the sanitized view of the real account")
      return
    }

    // The REAL shared suspend + drain + resume chain through the runtime:
    // background closes admission and actually drains; foreground reopens
    // only after the actual shared resume AND revalidation succeed; the
    // same identity keeps answering afterwards.
    XCTAssertEqual(
      suspendAndWait(runtime, deadline: 5.0), .drained,
      "the actual shared suspend+drain settles within the deadline")
    waitForAdmission(runtime, active: false)
    switch invokeAndWait(runtime, entry: "owner.current", payloadJSON: "null") {
    case .success:
      XCTFail("admission is closed while shared-suspended")
    case .failure(let error):
      XCTAssertEqual(hostErrorCode(error), .hostSuspended)
    }
    runtime.resumeFromBackground()
    waitForAdmission(runtime, active: true)
    guard
      case .success(let afterJSON) = invokeAndWait(
        runtime, entry: "owner.current", payloadJSON: "null"),
      parseAccountView(afterJSON)?["ownerId"] as? String == ownerId
    else {
      XCTFail("the SAME account answers after the actual shared resume")
      return
    }

    XCTAssertEqual(
      shutdownAndWait(runtime), .closed,
      "the actual shared close and the raw release both confirm")
    XCTAssertFalse(runtime.facts().sqliteOpen)

    // A fresh runtime over the SAME container bootstraps the SAME account
    // (the owner's singleton, never a second account).
    let reopened = makeRuntime("runtime-4c1r1-real-reopen", container: container, keychainStore: keychain)
    addTeardownBlock { self.shutdownAndCleanup(reopened, directory: directory) }
    let reopenedFacts = startAndWait(reopened, expecting: .running)
    XCTAssertTrue(reopenedFacts.identityReady)
    guard
      case .success(let reopenedJSON) = invokeAndWait(
        reopened, entry: "owner.current", payloadJSON: "null"),
      parseAccountView(reopenedJSON)?["ownerId"] as? String == ownerId
    else {
      XCTFail("a fresh runtime over the same database keeps the SAME account id")
      return
    }
  }

  func testForegroundWhileStartupPendingNeverIssuesInvalidSharedResume() throws {
    let (container, directory) = try makeRealContainer("runtime-4c1r1-fg-start")
    let runtime = makeRuntime("runtime-4c1r1-fg-start", container: container)
    addTeardownBlock { self.shutdownAndCleanup(runtime, directory: directory) }
    // Freeze the owner queue so the startup block is queued, not running.
    runtime.queue.suspend()
    let started = expectation(description: "start completion")
    runtime.start { facts in
      XCTAssertEqual(facts.phase, "running")
      started.fulfill()
    }
    // The initial scene foreground arrives while startup is pending: only
    // HOST admission may reopen — never an invalid shared resume into a
    // mid-initialize engine.
    runtime.resumeFromBackground()
    runtime.queue.resume()
    wait(for: [started], timeout: 30)
    let facts = runtime.facts()
    XCTAssertTrue(
      facts.identityReady,
      "startup must finish unaffected by the pending-foreground event")
    XCTAssertNil(facts.lifecycleFailureCode)
  }

  func testShutdownDuringStartupCommitIsTerminalAndNeverResurrects() throws {
    let (container, directory) = try makeRealContainer("runtime-4c1r1-term-start")
    let runtime = makeRuntime("runtime-4c1r1-term-start", container: container)
    runtime.queue.suspend()
    let started = expectation(description: "superseded start completion")
    runtime.start { facts in
      XCTAssertEqual(facts.phase, "shutDown", "a superseded startup reports terminal facts")
      started.fulfill()
    }
    let stopped = expectation(description: "stop confirm")
    var outcome: KeeTrustedRuntime.ShutdownOutcome?
    runtime.shutdown { result in
      outcome = result
      stopped.fulfill()
    }
    runtime.queue.resume()
    wait(for: [stopped], timeout: 30)
    guard case .closed = outcome else {
      XCTFail(
        "shutdown during startup must still confirm an explicit closed outcome: \(String(describing: outcome))")
      return
    }
    wait(for: [started], timeout: 30)
    let facts = runtime.facts()
    XCTAssertEqual(facts.phase, "shutDown")
    XCTAssertFalse(facts.sqliteOpen)
    XCTAssertFalse(facts.identityReady)
    try? FileManager.default.removeItem(at: directory)
  }

  func testRepeatedOverlappingShutdownsWithTheRealCarrierAllConfirmClosed() throws {
    // Phase 4C1R1 finding 4: three OVERLAPPING shutdown calls against the
    // real carrier share ONE serialized close chain — every accepted
    // completion follows the actual shared close + raw release, exactly
    // once, with no ownership being overwritten mid-flight.
    let (container, directory) = try makeRealContainer("runtime-4c1r1-overlap")
    let runtime = makeRuntime("runtime-4c1r1-overlap", container: container)
    addTeardownBlock { self.shutdownAndCleanup(runtime, directory: directory) }
    XCTAssertTrue(startAndWait(runtime, expecting: .running).identityReady)

    runtime.queue.suspend()
    let stops = (0..<3).map { expectation(description: "stop confirm \($0)") }
    let outcomeLock = NSLock()
    var outcomes: [KeeTrustedRuntime.ShutdownOutcome] = []
    for stop in stops {
      runtime.shutdown { result in
        outcomeLock.lock()
        outcomes.append(result)
        outcomeLock.unlock()
        stop.fulfill()
      }
    }
    runtime.queue.resume()
    wait(for: stops, timeout: 30)
    XCTAssertEqual(outcomes.count, 3)
    for outcome in outcomes {
      guard case .closed = outcome else {
        XCTFail("every overlapping shutdown must confirm the actual closure: \(outcome)")
        continue
      }
    }
    let facts = runtime.facts()
    XCTAssertEqual(facts.phase, KeeTrustedRuntime.Phase.shutDown.rawValue)
    XCTAssertFalse(facts.sqliteOpen, "no resource survives the coalesced close")
    XCTAssertEqual(facts.engineStatus, "closed")
  }

  func testBackgroundDuringStartupSuspendsTheActualEngineOnceInitialized() throws {
    // Phase 4C1R1 finding 2: a background recorded while startup is pending
    // must eventually suspend/drain the ACTUAL initialized engine — never a
    // native-FIFO-only "drained" while shared promises were unresolved —
    // and the later foreground reopens only after real resume +
    // revalidation.
    let (container, directory) = try makeRealContainer("runtime-4c1r1-bg-start")
    let runtime = makeRuntime("runtime-4c1r1-bg-start", container: container)
    addTeardownBlock { self.shutdownAndCleanup(runtime, directory: directory) }

    runtime.queue.suspend()
    let started = expectation(description: "start completion")
    runtime.start { facts in
      XCTAssertEqual(facts.phase, "running")
      started.fulfill()
    }
    let drained = expectation(description: "drain outcome after real engine suspend")
    var drainOutcome: KeeTrustedRuntime.DrainOutcome?
    runtime.suspendForBackground(deadline: 30) { result in
      drainOutcome = result
      drained.fulfill()
    }
    runtime.queue.resume()
    wait(for: [started], timeout: 30)
    wait(for: [drained], timeout: 40)
    XCTAssertEqual(
      drainOutcome, .drained,
      "the background during startup must drain the ACTUAL initialized engine")
    waitForAdmission(runtime, active: false)
    switch invokeAndWait(runtime, entry: "owner.current", payloadJSON: "null") {
    case .success:
      XCTFail("admission is closed while shared-suspended")
    case .failure(let error):
      XCTAssertEqual(hostErrorCode(error), .hostSuspended)
    }

    runtime.resumeFromBackground()
    waitForAdmission(runtime, active: true)
    guard
      case .success = invokeAndWait(runtime, entry: "owner.current", payloadJSON: "null")
    else {
      XCTFail("the revalidated identity answers after the real resume")
      return
    }
  }

  func testInitializeFailurePublishesActualResourceFacts() throws {
    // Phase 4C1R1 finding 6: after the shared fail-closed initialize, the
    // published resource facts derive from the ACTUAL raw handle state (the
    // binding is released by the failed initialize — sqliteOpen must say
    // so), and the confirmed close chain verifies real closure before the
    // fixture directory is touched.
    let (container, directory) = try makeRealContainer("runtime-4c1r1-initfail")
    let edgeLock = NSLock()
    var fixtureEdge: StatementFailingEdge?
    let runtime = makeRuntime(
      "runtime-4c1r1-initfail",
      container: container,
      edgeFactory: { database in
        let edge = StatementFailingEdge(database: database, failingStatements: 1)
        edgeLock.lock()
        fixtureEdge = edge
        edgeLock.unlock()
        return edge
      }
    )
    addTeardownBlock { self.shutdownAndCleanup(runtime, directory: directory) }
    let facts = startAndWait(runtime, expecting: .running)
    XCTAssertFalse(facts.identityReady)
    XCTAssertEqual(facts.engineStatus, "unavailable")
    XCTAssertEqual(facts.engineReason, "trusted_facility_invalid")
    XCTAssertEqual(facts.bootstrapErrorCode, "trusted_facility_invalid")
    // The DERIVED fact: whatever the raw edge actually reports — with the
    // fail-closed initialize having released the binding, that is closed.
    edgeLock.lock()
    let edgeClosed = fixtureEdge?.isClosed ?? true
    edgeLock.unlock()
    XCTAssertEqual(
      facts.sqliteOpen, !edgeClosed,
      "sqliteOpen must mirror the actual raw handle state, never a constant")
  }

  func testRevokedSessionStaysUnavailableAfterRealSuspendAndResume() throws {
    let (container, directory) = try makeRealContainer("runtime-revoked-session")
    let clock = RuntimeFakeClock()
    let keychain = makeTestKeychain(label: "runtime-revoked-session")
    var ownedDatabase: KeeSqliteDatabase?
    let runtime = KeeTrustedRuntime(
      container: container, keychainStore: keychain,
      edgeFactory: { database in
        ownedDatabase = database
        return KeeSqliteDatabaseEdge(database: database)
      }, nativeVault: KeeCredentialVault(keychainStore: keychain), engineClock: { clock.now })
    addTeardownBlock { self.shutdownAndCleanup(runtime, directory: directory) }
    let facts = startAndWait(runtime, expecting: .running)
    XCTAssertTrue(facts.identityReady)
    guard
      case .success(let liveJSON) = invokeAndWait(
        runtime, entry: "owner.current", payloadJSON: "null"),
      parseAccountView(liveJSON) != nil
    else {
      XCTFail("the live session answers with a real sanitized view")
      return
    }

    let database = try XCTUnwrap(ownedDatabase)
    guard case .success = performAndWait(runtime, {
      _ = try database.execute("UPDATE host_access_sessions SET revoked_at=created_at")
    }) else {
      return XCTFail("could not revoke the isolated fixture session")
    }
    clock.advance(by: 43_200_000 + 1_000)
    XCTAssertEqual(
      suspendAndWait(runtime, deadline: 5.0), .drained,
      "the revoked session still suspends and drains for real")
    runtime.resumeFromBackground()
    // The resume succeeds; revalidation finds no usable identity: the facts
    // must settle to honestly-unavailable (never a reopen).
    let unavailable = NSPredicate { _, _ in
      let live = runtime.facts()
      return !live.identityReady && live.admission == "suspended"
    }
    wait(
      for: [XCTNSPredicateExpectation(predicate: unavailable, object: nil)], timeout: 15)
    let revokedFacts = runtime.facts()
    XCTAssertFalse(revokedFacts.identityReady)
    XCTAssertEqual(revokedFacts.engineStatus, "unavailable")
    XCTAssertEqual(
      revokedFacts.engineReason, "identity_absent",
      "the honest sanitized absence reason for an actual `null` account view")
    XCTAssertNil(revokedFacts.lifecycleFailureCode)
    XCTAssertEqual(revokedFacts.admission, "suspended")

    // Identity operations stay honestly unavailable — including bootstrap
    // (no automatic rebootstrap, ever).
    switch invokeAndWait(runtime, entry: "owner.current", payloadJSON: "null") {
    case .success:
      XCTFail("identity operations stay closed with the revoked session")
    case .failure(let error):
      XCTAssertEqual(hostErrorCode(error), .hostSuspended)
    }
    switch invokeAndWait(runtime, entry: "owner.bootstrap", payloadJSON: "null") {
    case .success:
      XCTFail("the runtime must not rebootstrap a revoked identity")
    case .failure(let error):
      XCTAssertEqual(hostErrorCode(error), .hostSuspended)
    }
    // A repeated foreground does not reopen what revalidation refused: the
    // barrier forces the reconciler through first, deterministically.
    runtime.resumeFromBackground()
    runtime.engine?.probeBarrierSync()
    XCTAssertEqual(runtime.facts().admission, "suspended")
  }

  func testCorruptedDeviceKeyPreventsHostStartup() throws {
    let (container, directory) = try makeRealContainer("runtime-4c1r4-owner-corrupt")
    let keychain = makeTestKeychain(label: "runtime-4c1r4-owner-corrupt")
    let first = makeRuntime("runtime-4c1r4-owner-corrupt", container: container, keychainStore: keychain)
    XCTAssertTrue(startAndWait(first, expecting: .running).identityReady)
    XCTAssertEqual(shutdownAndWait(first), .closed)

    // An existing owner requires proof from its original device key.
    let database = try KeeSqliteDatabase(path: container.databaseURL.path)
    do {
      _ = try database.execute(
        "UPDATE host_device_keys SET sealed_key = ?",
        params: [.text("corrupted-device-key-fixture")]
      )
    } catch {
      XCTFail("fixture schema surgery failed (documented schema drifted?): \(error)")
      // Unlink only if the DIRECT fixture connection ACTUALLY closed (the
      // first runtime is already closed above); a refused close RETAINS the
      // fixture — a database is never unlinked while open.
      do {
        try database.closeReportingFailure()
        try? FileManager.default.removeItem(at: directory)
      } catch {
        // Close refused: honest retention, no unlink of the live fixture.
      }
      return
    }
    do {
      try database.closeReportingFailure()
    } catch {
      // Close refused: retain the live fixture rather than unlink it; the
      // runtime below still works, its own teardown owns the final cleanup.
    }

    let second = makeRuntime("runtime-4c1r4-owner-corrupt-2", container: container, keychainStore: keychain)
    addTeardownBlock { self.shutdownAndCleanup(second, directory: directory) }
    let facts = startAndWait(second, expecting: .running)
    XCTAssertFalse(
      facts.identityReady, "a corrupted owner binding can never be identity-ready")
    XCTAssertEqual(facts.engineStatus, "unavailable")
    XCTAssertEqual(
      facts.engineReason, "trusted_facility_invalid",
      "the host must refuse to adopt an owner with an unreadable device key")
    XCTAssertFalse(facts.sqliteOpen)
  }

  func testRevokedOwnerSessionKeepsIdentityUnready() throws {
    let (container, directory) = try makeRealContainer("runtime-4c1r4-owner-null")
    // Owned-queue injected-DB fixture (as originally requested): capture the
    // ACTUAL owned KeeSqliteDatabase the runtime constructs and forward it
    // through the NORMAL KeeSqliteDatabaseEdge — no second connection (the
    // native class intentionally refuses one per file per process), no new
    // sqlite port. The surgery below runs on that SAME owner connection via
    // performAdmitted (the runtime's own owner queue), so the runtime owns
    // the sole handle and the standard confirmed-closure cleanup applies.
    var ownedDatabase: KeeSqliteDatabase?
    let runtime = makeRuntime(
      "runtime-4c1r4-owner-null", container: container,
      edgeFactory: { database in
        ownedDatabase = database
        return KeeSqliteDatabaseEdge(database: database)
      }
    )
    addTeardownBlock { self.shutdownAndCleanup(runtime, directory: directory) }
    XCTAssertTrue(startAndWait(runtime, expecting: .running).identityReady)

    guard let database = ownedDatabase else {
      XCTFail("the injected edge factory must capture the owned database")
      return
    }
    switch performAndWait(runtime, {
      _ = try database.execute(
        "UPDATE host_access_sessions SET revoked_at = ?",
        params: [.text(ISO8601DateFormatter().string(from: Date()))]
      )
    }) {
    case .success:
      break
    case .failure(let error):
      XCTFail("fixture schema surgery on the owned connection failed: \(error)")
      return
    }

    // Foreground admission must revalidate the revoked session.
    XCTAssertEqual(
      suspendAndWait(runtime, deadline: 10.0), .drained,
      "the runtime must still suspend and drain")
    runtime.resumeFromBackground()
    let unready = NSPredicate { _, _ in
      let live = runtime.facts()
      return !live.identityReady && live.admission == "suspended"
    }
    wait(for: [XCTNSPredicateExpectation(predicate: unready, object: nil)], timeout: 15)
    let facts = runtime.facts()
    XCTAssertFalse(facts.identityReady)
    XCTAssertEqual(facts.engineStatus, "unavailable")
    XCTAssertEqual(
      facts.engineReason, "identity_absent",
      "the revoked session cannot revalidate: \(facts.engineReason)")
    XCTAssertEqual(facts.admission, "suspended", "readiness must not reopen")
    XCTAssertNil(facts.lifecycleFailureCode, "this is not a lifecycle failure")
  }

  func testForegroundDuringUnresolvedSharedSuspendKeepsLatestIntent() throws {
    // Phase 4C1R1 findings 1/2/9: while the REAL shared suspend Promise is
    // GENUINELY unresolved (controlled fixture through the actual packaged
    // carrier, engine queue free), a foreground is recorded but must NOT
    // reopen admission; once the promise settles, the reconciler drives the
    // machine to the LATEST intent — real resume, real revalidation, reopen.
    let (container, directory) = try makeRealContainer("runtime-4c1r1-susp-hang")
    let runtime = makeRuntime(
      "runtime-4c1r1-susp-hang", container: container,
      carrierPatchSource: Self.suspendHangPatch)
    addTeardownBlock { self.shutdownAndCleanup(runtime, directory: directory) }
    XCTAssertTrue(startAndWait(runtime, expecting: .running).identityReady)

    let drained = expectation(description: "drain after gated suspend settles")
    var drainOutcome: KeeTrustedRuntime.DrainOutcome?
    runtime.suspendForBackground(deadline: 30) { result in
      drainOutcome = result
      drained.fulfill()
    }
    // Deterministic installed-acknowledgement: the gate stage itself is
    // confirmed INSTALLED (a queue barrier alone would prove nothing about
    // the inner Promise stage); the real engine.suspend has NOT run yet.
    waitForFixtureControl(runtime)

    // Foreground lands while the real suspend is deferred: recorded, never
    // dropped — and it must NOT reopen admission out of order.
    runtime.resumeFromBackground()
    runtime.engine?.probeBarrierSync()
    XCTAssertEqual(
      runtime.facts().admission, "suspended",
      "a foreground during an unresolved shared suspend must not reopen admission")

    // Release the gate: the REAL engine.suspend runs and settles, drain
    // runs for real, then the reconciler applies the LATEST intent
    // (foreground): real resume + revalidation.
    releaseFixtureControl(runtime)
    wait(for: [drained], timeout: 30)
    XCTAssertEqual(drainOutcome, .drained, "the waiter joins the ACTUAL chain")
    waitForAdmission(runtime, active: true)
    guard
      case .success = invokeAndWait(runtime, entry: "owner.current", payloadJSON: "null")
    else {
      XCTFail("the revalidated identity answers after the deferred resume")
      return
    }
  }

  func testBackgroundDuringUnresolvedSharedResumeClosesAdmissionAndLatestIntentWins() throws {
    // Phase 4C1R1 finding 1 (the reverse race): a background that lands
    // while the REAL shared resume Promise is unresolved closes native
    // admission immediately, and the OLDER resume completion must NOT
    // reopen it — once the gated promise settles, the reconciler drives the
    // machine to the LATEST intent (background): the engine actually
    // suspends and drains.
    let (container, directory) = try makeRealContainer("runtime-4c1r1-res-hang")
    let runtime = makeRuntime(
      "runtime-4c1r1-res-hang", container: container,
      carrierPatchSource: Self.resumeHangPatch)
    addTeardownBlock { self.shutdownAndCleanup(runtime, directory: directory) }
    XCTAssertTrue(startAndWait(runtime, expecting: .running).identityReady)

    // A real suspend first (the gate patches only resume).
    XCTAssertEqual(suspendAndWait(runtime, deadline: 10.0), .drained)
    runtime.resumeFromBackground()
    // Deterministic installed-acknowledgement: the real engine.resume is
    // deferred at the gate (not yet invoked, admission still suspended).
    waitForFixtureControl(runtime)

    // Background lands while the real resume is deferred.
    let drained = expectation(description: "drain after deferred background wins")
    var drainOutcome: KeeTrustedRuntime.DrainOutcome?
    runtime.suspendForBackground(deadline: 30) { result in
      drainOutcome = result
      drained.fulfill()
    }
    runtime.engine?.probeBarrierSync()
    XCTAssertEqual(
      runtime.facts().admission, "suspended",
      "the newer background closes admission synchronously")

    // Release the gate: the REAL engine.resume runs and settles,
    // revalidation runs, and the reconciler then honors the LATEST intent —
    // suspend + drain for real (the resume completion must not have
    // reopened anything).
    releaseFixtureControl(runtime)
    wait(for: [drained], timeout: 30)
    XCTAssertEqual(
      drainOutcome, .drained,
      "the latest background intent drains the actually-resumed engine")
    XCTAssertEqual(runtime.facts().admission, "suspended")
    XCTAssertTrue(runtime.facts().identityReady, "revalidation kept the live identity ready")
  }

  func testHeldDrainKeepsTheChainBusyAndNeverFakesDrained() throws {
    // Phase 4C1R2 finding 1: while the REAL engine.drain is deferred at the
    // gate (the real suspend has already settled), the chain stays busy —
    // a second public background during the held drain must neither claim
    // `.drained` from an unsettled drain nor double-suspend the engine; on
    // release the real drain runs ONCE and every waiter joins its outcome.
    let (container, directory) = try makeRealContainer("runtime-4c1r2-drain-hold")
    let runtime = makeRuntime(
      "runtime-4c1r2-drain-hold", container: container,
      carrierPatchSource: Self.drainHangPatch)
    addTeardownBlock { self.shutdownAndCleanup(runtime, directory: directory) }
    XCTAssertTrue(startAndWait(runtime, expecting: .running).identityReady)

    let firstDrained = expectation(description: "first background drain")
    var firstOutcome: KeeTrustedRuntime.DrainOutcome?
    runtime.suspendForBackground(deadline: 30) { result in
      firstOutcome = result
      firstDrained.fulfill()
    }
    // The real suspend settles; the drain is deferred at the gate.
    waitForFixtureControl(runtime)

    // A second background during the HELD drain: admission is already
    // closed and its waiter must stay pending on the SAME chain — a stale
    // `.drained` here would mean an unresolved drain was laundered.
    let secondDrained = expectation(description: "second background drain")
    var secondOutcome: KeeTrustedRuntime.DrainOutcome?
    runtime.suspendForBackground(deadline: 30) { result in
      secondOutcome = result
      secondDrained.fulfill()
    }
    runtime.engine?.probeBarrierSync()
    XCTAssertEqual(
      runtime.facts().admission, "suspended",
      "the second background closes admission synchronously")
    XCTAssertEqual(
      runtime.probeSharedSuspendPhaseForTesting(), "draining",
      "the held drain keeps the whole chain busy (state is draining, not suspended)")

    // Release: the REAL drain runs once and settles; both waiters observe
    // the actual outcome.
    releaseFixtureControl(runtime)
    wait(for: [firstDrained, secondDrained], timeout: 30)
    XCTAssertEqual(firstOutcome, .drained, "the first waiter joins the real drain")
    XCTAssertEqual(secondOutcome, .drained, "the second waiter joins the same real drain")
    XCTAssertEqual(runtime.facts().admission, "suspended")
  }

  func testFailedSuspendAfterClosingEngineGateResumesBeforeAdmission() throws {
    try checkInterruptedLifecycle(method: "suspend", transition: true)
  }

  func testFailedSuspendBeforeClosingEngineGateStillRevalidates() throws {
    try checkInterruptedLifecycle(method: "suspend", transition: false)
  }

  func testFailedResumeAfterReopeningEngineGateRevalidatesOnNextForeground() throws {
    try checkInterruptedLifecycle(method: "resume", transition: true)
  }

  private func checkInterruptedLifecycle(method: String, transition: Bool) throws {
    let label = "runtime-interrupted-\(method)-\(transition)"
    let (container, directory) = try makeRealContainer(label)
    let patch = Self.heldCurrentPatch + """
    (function () {
      var install = globalThis.keecoTrusted.install;
      globalThis.keecoTrusted.install = function (host) {
        var engine = install(host);
        var original = engine.\(method);
        engine.\(method) = function () {
          engine.\(method) = original;
          return \(transition ? "original()" : "Promise.resolve()").then(function () {
            throw new Error('fixture lifecycle interruption');
          });
        };
        return engine;
      };
    })();
    """
    let runtime = makeRuntime(label, container: container, carrierPatchSource: patch)
    addTeardownBlock { self.shutdownAndCleanup(runtime, directory: directory) }
    XCTAssertTrue(startAndWait(runtime, expecting: .running).identityReady)

    let outcome = suspendAndWait(runtime, deadline: 10)
    if method == "resume" {
      XCTAssertEqual(outcome, .drained)
      runtime.resumeFromBackground()
      let interrupted = NSPredicate { _, _ in runtime.facts().lifecycleFailureCode != nil }
      wait(for: [XCTNSPredicateExpectation(predicate: interrupted, object: nil)], timeout: 10)
    } else {
      XCTAssertEqual(outcome, .failed("trusted_entry_failed"))
    }
    XCTAssertEqual(runtime.facts().admission, "suspended")
    runtime.resumeFromBackground()
    waitForFixtureControl(runtime)
    XCTAssertEqual(runtime.facts().admission, "suspended")
    releaseFixtureControl(runtime)
    waitForAdmission(runtime, active: true)
    XCTAssertNil(runtime.facts().lifecycleFailureCode)
    let current = try invokeAndWait(runtime, entry: "owner.current", payloadJSON: "null").get()
    XCTAssertNotNil(parseAccountView(current)?["ownerId"])
  }

  func testHeldDrainFailureIsHonestAndNotLaunderedByALaterBackground() throws {
    // Phase 4C1R2 finding 1 (failure half): a REAL drain failure leaves the
    // engine actually suspended with the failure recorded — a later public
    // background must receive the honest `.failed(code)`, never a stale
    // `.drained` manufactured from the settled-suspend state.
    let (container, directory) = try makeRealContainer("runtime-4c1r2-drain-fail")
    let runtime = makeRuntime(
      "runtime-4c1r2-drain-fail", container: container,
      carrierPatchSource: Self.drainFailingPatch)
    addTeardownBlock { self.shutdownAndCleanup(runtime, directory: directory) }
    XCTAssertTrue(startAndWait(runtime, expecting: .running).identityReady)

    let failed = expectation(description: "controlled drain failure reported")
    var outcome: KeeTrustedRuntime.DrainOutcome?
    runtime.suspendForBackground(deadline: 30) { result in
      outcome = result
      failed.fulfill()
    }
    waitForFixtureControl(runtime)
    releaseFixtureControl(runtime)
    wait(for: [failed], timeout: 30)

    guard case .failed = outcome else {
      XCTFail("the controlled drain failure must be reported, outcome: \(String(describing: outcome))")
      return
    }
    XCTAssertEqual(runtime.facts().admission, "suspended")

    // A LATER background must inherit the recorded failure, not `.drained`.
    let later = expectation(description: "later background inherits the drain failure")
    var laterOutcome: KeeTrustedRuntime.DrainOutcome?
    runtime.suspendForBackground(deadline: 10) { result in
      laterOutcome = result
      later.fulfill()
    }
    wait(for: [later], timeout: 30)
    XCTAssertEqual(
      laterOutcome, outcome,
      "a later background receives the same honest drain failure, never a stale drained")

    // Recovery: a real resume + revalidation restores the machine, so
    // cleanup paths through shutdown remain reachable.
    runtime.resumeFromBackground()
    waitForAdmission(runtime, active: true)
    XCTAssertTrue(runtime.facts().identityReady, "revalidation after the failed drain recovers")
  }

  func testHeldRevalidationCannotReopenOnStaleReadiness() throws {
    // Phase 4C1R2 finding 1: the post-resume owner.current revalidation
    // is held mid-flight (its REAL engine.invoke deferred at the gate); a
    // newer background closes admission during the hold and the deferred
    // revalidation result must NOT reopen it — the reconciler honors the
    // LATEST intent and actually suspends + drains afterwards.
    let (container, directory) = try makeRealContainer("runtime-4c1r2-current-hold")
    let runtime = makeRuntime(
      "runtime-4c1r2-current-hold", container: container,
      carrierPatchSource: Self.heldCurrentPatch)
    addTeardownBlock { self.shutdownAndCleanup(runtime, directory: directory) }
    XCTAssertTrue(startAndWait(runtime, expecting: .running).identityReady)

    XCTAssertEqual(suspendAndWait(runtime, deadline: 10.0), .drained)
    runtime.resumeFromBackground()
    // The real engine.resume settled; the revalidation's owner.current is
    // deferred at the gate — the chain stays busy in the resuming phase.
    waitForFixtureControl(runtime)
    XCTAssertEqual(
      runtime.probeSharedSuspendPhaseForTesting(), "resuming",
      "the held revalidation keeps the chain busy (state is resuming, not idle)")
    XCTAssertEqual(
      runtime.facts().admission, "suspended",
      "admission must not reopen while revalidation is unresolved")

    // A newer background during the HELD revalidation: it must not be
    // answered from the busy chain, and its waiter stays pending.
    let drained = expectation(description: "drain after the latest background wins")
    var drainOutcome: KeeTrustedRuntime.DrainOutcome?
    runtime.suspendForBackground(deadline: 30) { result in
      drainOutcome = result
      drained.fulfill()
    }
    runtime.engine?.probeBarrierSync()
    XCTAssertEqual(
      runtime.facts().admission, "suspended",
      "the newer background keeps admission closed")

    // Release: the REAL owner.current runs, readiness is recomputed from
    // its actual result, and the reconciler applies the LATEST intent —
    // suspend + drain for real (never reopening on stale readiness).
    releaseFixtureControl(runtime)
    wait(for: [drained], timeout: 30)
    XCTAssertEqual(
      drainOutcome, .drained,
      "the latest background intent drains after the real revalidation")
    XCTAssertEqual(runtime.facts().admission, "suspended")
    XCTAssertTrue(runtime.facts().identityReady, "the real revalidation kept the identity ready")
  }

  func testDeadlineIsAbsoluteAcrossTheOuterQueueWait() throws {
    // Phase 4C1R1 finding 7: the deadline is captured at PUBLIC submission,
    // so time spent waiting for the runtime's outer queue block CONSUMES
    // budget — after the budget elapses on a frozen queue, the request is
    // refused BEFORE any JavaScript work runs (a fresh-budget bug would
    // instead hang the never-settling entry until the test timeout).
    let (container, directory) = try makeRealContainer("runtime-4c1r1-deadline")
    let runtime = makeRuntime(
      "runtime-4c1r1-deadline", container: container,
      carrierPatchSource: Self.neverSettlingEntryPatch)
    addTeardownBlock { self.shutdownAndCleanup(runtime, directory: directory) }
    XCTAssertTrue(startAndWait(runtime, expecting: .running).identityReady)

    runtime.queue.suspend()
    let done = expectation(description: "deadline refusal")
    var outcome: Result<String?, KeeCoHostError>?
    runtime.invokeTrusted("test.never", payloadJSON: "null", deadlineMs: 300) { result in
      outcome = result
      done.fulfill()
    }
    let elapsed = expectation(description: "wall-clock budget elapsed")
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { elapsed.fulfill() }
    wait(for: [elapsed], timeout: 5)
    runtime.queue.resume()
    wait(for: [done], timeout: 10)
    guard case .failure(let error) = outcome else {
      XCTFail("a consumed deadline must refuse before any JavaScript work")
      return
    }
    XCTAssertEqual(hostErrorCode(error), .hostCallNotAvailable)
    XCTAssertTrue(
      error.detail.contains("deadline_exceeded_before_dispatch"),
      "the honest refusal detail: \(error.detail)")

    // Phase 4C1R2 finding 4: out-of-range public deadlines are refused
    // BEFORE queueing (no silent coercion to a small positive budget) —
    // zero, negative, and over-cap values all get the honest refusal
    // (3_600_001 is one past the engine's documented deadline cap).
    for invalid in [0, -1, 3_600_001] {
      let refused = expectation(description: "invalid deadline refused")
      var invalidOutcome: Result<String?, KeeCoHostError>?
      runtime.invokeTrusted("test.never", payloadJSON: "null", deadlineMs: invalid) { result in
        invalidOutcome = result
        refused.fulfill()
      }
      wait(for: [refused], timeout: 10)
      guard case .failure(let invalidError) = invalidOutcome else {
        XCTFail("deadline \(invalid) must be refused, not dispatched")
        continue
      }
      XCTAssertEqual(hostErrorCode(invalidError), .hostCallNotAvailable)
      XCTAssertTrue(
        invalidError.detail.contains("deadline_ms_out_of_range"),
        "deadline \(invalid): \(invalidError.detail)")
    }
  }

  func testCancellationBindsToTheActualEngineCallAfterDispatch() throws {
    // Phase 4C1R1 finding 7: cancelling AFTER the outer queue block ran
    // forwards to the ACTUAL engine cancellation (the token is bound to the
    // engine's correlation token) — the completion reports the engine's
    // real trusted_cancelled settlement, never a fabricated stop, and the
    // bystander keeps working.
    let (container, directory) = try makeRealContainer("runtime-4c1r1-cancel")
    let runtime = makeRuntime(
      "runtime-4c1r1-cancel", container: container,
      carrierPatchSource: Self.neverSettlingEntryPatch)
    addTeardownBlock { self.shutdownAndCleanup(runtime, directory: directory) }
    XCTAssertTrue(startAndWait(runtime, expecting: .running).identityReady)

    let cancelled = expectation(description: "cancelled request settlement")
    var outcome: Result<String?, KeeCoHostError>?
    let token = runtime.invokeTrusted(
      "test.never", payloadJSON: "null", deadlineMs: 60_000
    ) { result in
      outcome = result
      cancelled.fulfill()
    }
    // Prove the invoke block dispatched and the token is BOUND (barrier on
    // the owner queue), then cancel: the engine must settle it for real.
    runtime.engine?.probeBarrierSync()
    token.cancel()
    wait(for: [cancelled], timeout: 20)
    guard case .failure(let error) = outcome else {
      XCTFail("the never-settling entry must not succeed")
      return
    }
    XCTAssertEqual(hostErrorCode(error), .runtimeUnavailable)
    XCTAssertEqual(
      error.detail, "trusted_cancelled",
      "the ACTUAL engine cancellation settlement, not a fabricated stop")
    // The bystander is untouched by the cancellation.
    guard
      case .success = invokeAndWait(runtime, entry: "owner.current", payloadJSON: "null")
    else {
      XCTFail("a cancelled request abandons only itself")
      return
    }
  }

  func testCloseFailureIsExplicitRetainedAndActuallyRetried() throws {
    // Phase 4C1R1 findings 4/9: a CONTROLLED TRANSIENT raw-release failure
    // reports the explicit sanitized failure with the handle RETAINED (no
    // closed claim), and an explicit retry through the same chain then
    // closes for REAL — the actual raw closure is confirmed BEFORE the
    // owned fixture directory is unlinked.
    let (container, directory) = try makeRealContainer("runtime-4c1r1-close-fail")
    let runtime = makeRuntime(
      "runtime-4c1r1-close-fail",
      container: container,
      edgeFactory: { TransientCloseFailingEdge(database: $0) }
    )
    addTeardownBlock { self.shutdownAndCleanup(runtime, directory: directory) }
    let facts = startAndWait(runtime, expecting: .running)
    XCTAssertTrue(facts.identityReady, "only the release path fails; identity runs for real")

    // Explicit failure — never a closed claim, never a dropped handle.
    let first = shutdownAndWait(runtime)
    guard case .closeFailed(let code) = first else {
      XCTFail("a failing raw release must report closeFailed, got \(first)")
      return
    }
    XCTAssertFalse(code.isEmpty)
    let failedFacts = runtime.facts()
    XCTAssertTrue(failedFacts.sqliteOpen, "the raw database is STILL OPEN — no closed claim")
    XCTAssertEqual(failedFacts.engineReason, "close_failed")
    XCTAssertEqual(failedFacts.lifecycleFailureCode, code)
    XCTAssertFalse(failedFacts.identityReady)

    // The retained handle is RETRYABLE: the retry actually succeeds and
    // only then is anything closed or cleaned up (the teardown block
    // verifies closure again before unlinking).
    let retry = shutdownAndWait(runtime)
    guard case .closed = retry else {
      XCTFail("the retry must close for real after the transient failure, got \(retry)")
      return
    }
    XCTAssertFalse(
      runtime.facts().sqliteOpen, "the confirmed close carries the closed raw fact")
  }
}
