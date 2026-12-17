package ac.cn.tlaic.keeco.trusted

import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

/**
 * Native mirror of the reference host driver (host/trusted-engine-host.ts).
 *
 * Same obligations, same vocabulary:
 *  - ONE serialized queue for calls AND lifecycle (a close submitted after
 *    an invoke runs after it);
 *  - native-minted callIds (`host-XXXXXX`);
 *  - admission is an ATOMIC (lock-synchronized) bound check + insert of the
 *    UNION of queued executions and live waiters at 64, refused BEFORE
 *    queueing with `trusted_call_overflow` — no check-then-race window;
 *  - immediate native gates: invoke while suspended refuses with
 *    `trusted_admission_suspended`, invoke while closing/closed refuses
 *    with `trusted_already_closed`;
 *  - suspend takes effect immediately (new invokes refused from that
 *    moment); resume clears the gate only AFTER the engine actually
 *    resumed;
 *  - per-call deadlines against a real clock; a deadline that elapses while
 *    a call is still QUEUED skips it (never abandons-then-runs-anyway); a
 *    late settlement only records;
 *  - malformed or callId-mismatched deliveries terminate the known waiter
 *    with an outcome-unknown refusal — never a silent drop;
 *  - close is idempotent (memoized future), joinable, and RETRYABLE on
 *    failure; after a completed close, waiters still pending resolve
 *    truthfully as abandoned, never fabricated, and the host's own thread
 *    and timer resources are stopped;
 *  - bounded audit surfaces (512 settlements / 256 abandonments).
 *
 * Lifecycle promises run on the queue and surface as completed/failed
 * futures; ONLY entry invocations travel the settlement sink.
 */
class TrustedHost private constructor(
    val engine: TrustedQuickJsEngine,
    private val queue: java.util.concurrent.ExecutorService,
    private val deadlineClock: java.util.concurrent.ScheduledExecutorService
) {

    companion object {
        const val MAX_PENDING_CALLS = 64
        private const val DEFAULT_DEADLINE_MS = 15_000L
        /** Session 12h, remember-me 30d — the mobile local-identity defaults. */
        val DEFAULT_SESSION_TTL_MS = 12L * 60 * 60 * 1000
        val DEFAULT_REMEMBER_ME_TTL_MS = 30L * 24 * 60 * 60 * 1000
        private const val MAX_RECORDED_SETTLEMENTS = 512
        private const val MAX_RECORDED_ABANDONMENTS = 256

        fun adopt(engine: TrustedQuickJsEngine): TrustedHost {
            val queue = Executors.newSingleThreadExecutor { runnable ->
                Thread(runnable, "keeco-trusted-host").apply { isDaemon = true }
            }
            val deadlineClock = Executors.newSingleThreadScheduledExecutor { runnable ->
                Thread(runnable, "keeco-trusted-deadline").apply { isDaemon = true }
            }
            val host = TrustedHost(engine, queue, deadlineClock)
            // Finite internal fatal signal: a realm quarantine (async-lane
            // abort, lifecycle deadline) resolves admitted waiters honestly
            // NOW — never a fabricated completion, never a hang until each
            // call's own deadline.
            engine.setFatalListener { code, detail -> host.handleEngineFatal(code, detail) }
            return host
        }
    }

    private class Execution {
        @Volatile
        var expired: Boolean = false
    }

    private val waiters = ConcurrentHashMap<String, MutableList<CompletableFuture<TrustedSettlements.Settlement>>>()
    private val executions = ConcurrentHashMap<String, Execution>()
    private val settlementsRecord = ArrayDeque<TrustedSettlements.Settlement>()
    private val abandonedRecord = ArrayDeque<String>()

    /** Serializes admission (bound check + insert) and audit mutation. */
    private val admissionLock = Object()

    private val callCounter = AtomicLong(0)

    @Volatile
    private var suspended = false
    private var suspensionEpoch = 0L
    @Volatile private var deviceWindow = false
    private val deviceContinuations = setOf("device.execution.status", "device.execution.observe", "device.execution.act", "device.execution.close")

    @Volatile
    private var closedState = 0 // 0 = live, 1 = close in progress, 2 = closed

    /** Memoized close future: idempotent close + join for late callers. */
    @Volatile
    private var closeFuture: CompletableFuture<Unit>? = null

    /**
     * Fatal condition from the engine (phase 5d): typed code, set at most
     * once; non-null means the realm quarantined itself and this host no
     * longer admits calls — new invokes refuse with the same code.
     */
    @Volatile
    var engineFatalCode: String? = null
        private set

    /** Registered by the holder; invoked at most once per fatal transition. */
    @Volatile
    var fatalHandler: (() -> Unit)? = null

    private val fatalHandled = java.util.concurrent.atomic.AtomicBoolean(false)

    /**
     * The engine's finite internal fatal signal: resolve every admitted
     * waiter truthfully as outcome-unknown (the same code/detail), remove
     * their executions so queued runs skip, revoke readiness through the
     * holder's callback, and stop admitting new calls. Never a fabricated
     * completion and never a silent drop.
     */
    private fun handleEngineFatal(code: String, detail: String) {
        if (!fatalHandled.compareAndSet(false, true)) return
        // The fatal gate and the waiter snapshot are ONE atomic step: setting
        // the code INSIDE the admission lock means no invoke can pass the
        // gate, be admitted, and then miss this snapshot — a racing call is
        // either refused at admission or already inside `remaining`.
        val remaining = synchronized(admissionLock) {
            engineFatalCode = code
            waiters.keys.toList()
        }
        for (callId in remaining) {
            executions.remove(callId)
            abandonWaiters(callId, hostRefusal(callId, detail, code))
        }
        try {
            fatalHandler?.invoke()
        } catch (_: Exception) {
            // the readiness callback must never compound the fatal path
        }
    }

    /** The engine forwards raw settlement JSON here (wired at adoption). */
    fun onRawSettlement(callId: String, envelopeJson: String) {        val reason = ArrayDeque<String>()
        val parsed = try {
            TrustedWire.parse(envelopeJson)
        } catch (_: TrustedWire.WireException) {
            null
        }
        val validated = if (parsed == null) null else TrustedSettlements.validate(parsed, reason)
        if (validated == null || validated.callId != callId) {
            abandonWaiters(
                callId,
                hostRefusal(
                    callId,
                    "the engine delivered a malformed settlement; the call outcome is unknown"
                )
            )
            return
        }
        record(validated)
    }

    private fun hostRefusal(
        callId: String,
        detail: String,
        code: String = "trusted_entry_failed"
    ): TrustedSettlements.Settlement = TrustedSettlements.Settlement(
        callId = callId,
        ok = false,
        result = null,
        failureCode = code,
        failureDetail = detail
    )

    private fun record(settlement: TrustedSettlements.Settlement) {
        val pending = synchronized(admissionLock) {
            settlementsRecord.addLast(settlement)
            while (settlementsRecord.size > MAX_RECORDED_SETTLEMENTS) settlementsRecord.removeFirst()
            waiters.remove(settlement.callId)
        }
        pending?.forEach { it.complete(settlement) }
    }

    private fun recordAbandoned(callId: String) {
        synchronized(admissionLock) {
            abandonedRecord.addLast(callId)
            while (abandonedRecord.size > MAX_RECORDED_ABANDONMENTS) abandonedRecord.removeFirst()
        }
    }

    /** Terminates known waiters WITHOUT a bundle settlement (truthfully). */
    private fun abandonWaiters(callId: String, refusal: TrustedSettlements.Settlement) {
        val pending = synchronized(admissionLock) { waiters.remove(callId) } ?: return
        recordAbandoned(callId)
        pending.forEach { it.complete(refusal) }
    }

    private fun mintCallId(): String =
        "host-%06x".format(callCounter.incrementAndGet())

    /** Serialized queue submission; failures complete the future, not the chain. */
    private fun <T> serialized(operation: () -> T): CompletableFuture<T> {
        val future = CompletableFuture<T>()
        queue.execute {
            try {
                future.complete(operation())
            } catch (e: Throwable) {
                future.completeExceptionally(e)
            }
        }
        return future
    }

    /**
     * Invoke one trusted entry. [payloadJson] is plain JSON (already
     * validated by the caller's domain layer); the result crosses only as a
     * settlement envelope.
     *
     * Admission is atomic under [admissionLock]: the 64-bound on the UNION
     * of queued executions and live waiters, the suspended gate and the
     * closing gate are all checked in the same critical section that
     * inserts the waiter — no check-then-race window.
     */
    fun invoke(
        entry: String,
        payloadJson: String?,
        deadlineMs: Long = DEFAULT_DEADLINE_MS
    ): CompletableFuture<TrustedSettlements.Settlement> {
        if (deadlineMs <= 0) {
            throw IllegalArgumentException("deadlineMs must be positive")
        }
        if (closedState == 1) {
            val closedRefusal = CompletableFuture<TrustedSettlements.Settlement>()
            val refuseCallId = mintCallId()
            closedRefusal.complete(
                hostRefusal(
                    refuseCallId,
                    "the host is closing; no new trusted calls are admitted",
                    "trusted_already_closed"
                )
            )
            return closedRefusal
        }
        if (closedState == 2) {
            throw IllegalStateException("the trusted host is closed")
        }
        val fatal = engineFatalCode
        if (fatal != null) {
            // The realm quarantined itself: no new admission, truthful typed
            // refusal with the SAME finite code (readiness is already
            // revoked; lifecycle converges via close + fresh host).
            return CompletableFuture.completedFuture(
                hostRefusal(
                    mintCallId(),
                    "the engine reported a fatal condition; no trusted calls are admitted",
                    fatal
                )
            )
        }
        val callId = mintCallId()
        val future = CompletableFuture<TrustedSettlements.Settlement>()
        val execution = Execution()
        var fatalAtAdmission: String? = null
        val admitted = synchronized(admissionLock) {
            if (suspended || (deviceWindow && entry !in deviceContinuations) || closedState != 0) {
                false
            } else {
                // The fatal gate is re-checked INSIDE the admission critical
                // section (atomically with the insert): the pre-check above
                // is only a fast path — a call that raced past it while a
                // fatal was being signaled is still refused here, so no call
                // can escape immediate settlement.
                val fatalCode = engineFatalCode
                if (fatalCode != null) {
                    fatalAtAdmission = fatalCode
                    false
                } else {
                    val inFlight = executions.size +
                        waiters.keys.count { !executions.containsKey(it) }
                    if (inFlight >= MAX_PENDING_CALLS) {
                        null // overflow marker
                    } else {
                        waiters.getOrPut(callId) { ArrayList() }.add(future)
                        executions[callId] = execution
                        true
                    }
                }
            }
        }
        if (admitted == null) {
            recordAbandoned(callId)
            return CompletableFuture.completedFuture(
                hostRefusal(
                    callId,
                    "too many concurrent trusted calls are pending on this host",
                    "trusted_call_overflow"
                )
            )
        }
        if (!admitted) {
            val fatalCode = fatalAtAdmission
            if (fatalCode != null) {
                return CompletableFuture.completedFuture(
                    hostRefusal(
                        callId,
                        "the engine reported a fatal condition; no trusted calls are admitted",
                        fatalCode
                    )
                )
            }
            val code = if (suspended || deviceWindow) "trusted_admission_suspended" else "trusted_already_closed"
            return CompletableFuture.completedFuture(
                hostRefusal(
                    callId,
                    if (suspended || deviceWindow) {
                        "the host is suspended; new trusted calls are refused until resume"
                    } else {
                        "the host is closing; no new trusted calls are admitted"
                    },
                    code
                )
            )
        }
        val timer: ScheduledFuture<*> = deadlineClock.schedule({
            execution.expired = true
            abandonWaiters(
                callId,
                hostRefusal(callId, "the host deadline elapsed before the engine settled")
            )
        }, deadlineMs, TimeUnit.MILLISECONDS)
        future.whenComplete { _, _ -> timer.cancel(false) }
        queue.execute {
            val stillLive = synchronized(admissionLock) { executions.remove(callId) }
            if (execution.expired || stillLive !== execution) {
                return@execute // skipped: never run after its deadline or removal
            }
            try {
                engine.invoke(entry, payloadJson, callId)
            } catch (_: Exception) {
                abandonWaiters(
                    callId,
                    hostRefusal(callId, "the trusted call was refused before execution")
                )
            }
        }
        return future
    }

    /** Resolve a waiter NOW with a host refusal; late settlements only record. */
    fun abandon(callId: String, detail: String? = null) {
        executions[callId]?.expired = true
        abandonWaiters(
            callId,
            hostRefusal(callId, detail ?: "the host abandoned the call before settlement")
        )
    }

    fun cancel(callId: String): CompletableFuture<String> =
        serialized { engine.cancel(callId) }

    /**
     * initialize on the serialized queue (after every queued op). The TTL
     * settings are native policy constants mirrored from the shared mobile
     * local-identity defaults.
     */
    fun initialize(): CompletableFuture<Unit> =
        serialized {
            engine.initialize(DEFAULT_SESSION_TTL_MS, DEFAULT_REMEMBER_ME_TTL_MS)
            Unit
        }

    /**
     * The suspend gate closes IMMEDIATELY (new invokes refuse from this
     * moment); the engine suspend itself runs on the queue after every
     * previously queued op.
     */
    fun suspendHost(): CompletableFuture<Unit> {
        synchronized(admissionLock) {
            suspensionEpoch++
            suspended = true
            deviceWindow = false
        }
        return serialized { engine.suspendEngine(); Unit }
    }

    fun enterDeviceWindow(): CompletableFuture<Unit> {
        synchronized(admissionLock) {
            check(!suspended && closedState == 0)
            suspensionEpoch++
            deviceWindow = true
        }
        return serialized {
            try { engine.enterDeviceWindow() }
            catch (error: Exception) { suspended = true; throw error }
            Unit
        }
    }

    val isDeviceWindow: Boolean get() = deviceWindow

    /**
     * Resume clears the admission gate only AFTER the engine actually
     * resumed — a failed resume leaves the host suspended (fail closed).
     */
    fun resumeHost(isCurrent: () -> Boolean = { true }): CompletableFuture<Unit> =
        serialized {
            val (epoch, window) = synchronized(admissionLock) {
                if (!isCurrent()) return@serialized
                suspensionEpoch to deviceWindow
            }
            if (window) engine.leaveDeviceWindow() else engine.resumeEngine()
            // A newer pause can close admission while the engine is resuming.
            synchronized(admissionLock) {
                if (epoch == suspensionEpoch) {
                    suspended = false
                    deviceWindow = false
                }
            }
        }

    fun drain(): CompletableFuture<Unit> =
        serialized { engine.drain(); Unit }

    /**
     * Engine state read on the SAME serialized queue as invoke/initialize.
     * The dispatch script consumes the pending-value slot (`__keecoTakePending`)
     * for EVERY method before switching, and invoke/initialize SET that slot
     * before their eval — so a direct `engine.state()` eval interleaving with
     * a queued call could consume that call's pending payload. Routing the
     * read through the queue keeps the pending slot owned by exactly one
     * operation at a time. Not admission-gated: a state read stays truthful
     * while suspended or closing.
     */
    fun engineState(): CompletableFuture<String> = serialized { engine.state() }

    /**
     * Truthful, idempotent, retryable close. A LIVE attempt is memoized —
     * concurrent callers join it — but a FAILED attempt's future is never
     * reused: the next call genuinely re-runs the close on the same
     * serialized queue. The engine close runs on the queue (after every
     * previously queued op); on success every still-pending waiter resolves
     * as abandoned — outcome unknown, never fabricated — and the host's
     * queue/timer executors are stopped. On FAILURE the realm STAYS in the
     * closing state (ordinary invokes keep refusing; a typed unknown such
     * a cleanup drain timeout is retryable only through close() itself,
     * which is not invoke-admission-gated).
     */
    fun close(): CompletableFuture<Unit> {
        synchronized(admissionLock) {
            if (closedState == 2) {
                return CompletableFuture.completedFuture(Unit)
            }
            // Reuse only a LIVE (still-running) attempt: a FAILED attempt's
            // future is done-and-exceptional and is never returned again —
            // the next close() call submits a genuine retry on the same
            // serialized queue while the closing gate stays closed to
            // ordinary invokes.
            val existing = closeFuture
            if (existing != null && !existing.isDone) return existing
            closedState = 1
            val future = serialized {
                try {
                    engine.closeEngine()
                    engine.shutdownRealm()
                    val remaining = synchronized(admissionLock) { waiters.keys.toList() }
                    for (callId in remaining) {
                        executions.remove(callId)
                        abandonWaiters(
                            callId,
                            hostRefusal(
                                callId,
                                "the engine closed before the call settled; the call outcome is unknown"
                            )
                        )
                    }
                    synchronized(admissionLock) { closedState = 2 }
                    Unit
                } catch (e: Throwable) {
                    // Failed close: the realm STAYS in the closing state —
                    // once the JS close has completed (or the realm is
                    // quarantined), ordinary invocations must remain refused;
                    // only close() itself retries, and close() is not
                    // invoke-admission-gated. The memoized future is left
                    // done-and-exceptional, which the entry gate below never
                    // reuses — the next close() call genuinely re-runs.
                    throw e
                } finally {
                    if (closedState == 2) {
                        // Resources are actually released: stop the host's
                        // own threads/timers now that nothing remains.
                        queue.shutdown()
                        deadlineClock.shutdown()
                    }
                }
            }
            closeFuture = future
            return future
        }
    }

    val isCloseStarted: Boolean get() = closedState != 0

    val isSuspended: Boolean get() = suspended

    /** Bounded raw settlements seen so far (audit surface for tests). */
    fun settlements(): List<TrustedSettlements.Settlement> =
        synchronized(admissionLock) { settlementsRecord.toList() }

    /** CallIds whose waiter resolved without a bundle settlement. */
    fun abandoned(): List<String> = synchronized(admissionLock) { abandonedRecord.toList() }
}
