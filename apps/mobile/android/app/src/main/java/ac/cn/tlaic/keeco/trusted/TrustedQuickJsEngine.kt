package ac.cn.tlaic.keeco.trusted

import android.util.Base64
import androidx.annotation.VisibleForTesting
import com.dokar.quickjs.QuickJs
import com.dokar.quickjs.binding.function
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.withTimeout
import java.io.IOException
import java.io.InputStream
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.URI
import java.net.UnknownHostException
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLException

/**
 * The serial QuickJS owner of the closed trusted bundle (phase 4).
 *
 * What crosses the JS boundary, exhaustively:
 *  1. the packaged bundle source (immutable asset, sha-pinned by Gradle),
 *  2. the packaged fixed dispatch source (immutable asset, hand-audited),
 *  3. FIXED `__keecoCall('<method>')` / `__keecoPumpAsync()` expressions with
 *     a method name from a closed native set — never any caller data,
 *  4. bounded JSON strings through native bindings and the settlement sink,
 *  5. async event batches (timer fires, bounded HTTPS job progress) drained
 *     by the fixed pump expression — same JSON wire, same bounds.
 *
 * No WebView, no UI thread, no unbounded network: the ONLY network the realm
 * can perform is the bounded HTTPS facility (https-only, redirects never
 * followed, platform-default TLS — no custom trust, byte-capped, one chunk
 * per read). ONE serial owner dispatcher; every
 * evaluation, settlement and facility call happens on it. Finite limits:
 * memory, stack, and — for lifecycle operations — a NATIVE deadline around
 * the whole awaited evaluation, because quickjs' evaluationTimeoutMillis
 * only bounds EXECUTING JavaScript, not time spent awaiting a Promise.
 * A deadline expiry is reported as OUTCOME UNKNOWN: the realm stays
 * quarantined until close.
 *
 * Resource honesty: the native side opens the raw SQLite binding BEFORE the
 * engine runs and hands it to the bundle at initialize. The bundle's close
 * closes it (driver drain). Whatever the JS side does, when the NATIVE close
 * completes successfully, this class verifies the raw binding is really
 * closed and closes it itself if it is not — a successful engine close can
 * never hide a still-open raw binding. A failed release keeps the binding so
 * a retry can happen.
 */
class TrustedQuickJsEngine private constructor(
    private val jsDispatcher: CoroutineDispatcher,
    private val quickJs: QuickJs,
    private val rawBinding: KeecoSqliteBinding,
    private val secretBox: KeecoSecretBox,
    private val onSettlement: (callId: String, envelopeJson: String) -> Unit,
    private val appContext: android.content.Context?
) {

    class EngineFailure(val code: String, detail: String) : Exception("$code: $detail")

    /** Pending-value slot read (once) by the fixed dispatch script. */
    private val pendingJson = AtomicReference<String?>(null)
    private var peerTls: TrustedPeerTls? = null
    private val device = ac.cn.tlaic.keeco.KeecoDeviceFacilities(appContext)
    private var sockets: TrustedSocket? = null
    private var socketSslFactory: javax.net.ssl.SSLSocketFactory? = null
    @VisibleForTesting
    fun setSocketFactoryForTest(factory: javax.net.ssl.SSLSocketFactory?) { check(sockets == null); socketSslFactory = factory }
    private var privateFiles: TrustedFiles? = null
    private var deviceExecution: ac.cn.tlaic.keeco.trusted.shizuku.KeecoShizukuClient? = null

    // -- phase 5d: bounded native HTTP + timers over the async event pump ----

    /** One in-flight HTTP job: connection + strict one-read-outstanding state. */
    private class HttpJob(val id: Long, val retainedRequestBytes: Long) {
        @Volatile
        var connection: HttpsURLConnection? = null
        @Volatile
        var ended = false
        @Volatile
        var cancelled = false
        @Volatile
        var readPending = false
        @Volatile
        var received: Long = 0
        var source: InputStream? = null

        /** Exactly-once release guard for the aggregate request budget. */
        val budgetReleased = AtomicBoolean(false)

        /**
         * PHYSICAL ownership release guards (phase 5d R10): the job stays
         * counted in [TrustedQuickJsEngine.ownedJobs] until BOTH its open
         * worker runnable (which captures the request body even while merely
         * QUEUED) has finished AND its coalesced socket cleanup has actually
         * run. Either alone is not a release — a logical cancel frees neither
         * the queued body reference nor the live socket.
         */
        val workerDone = AtomicBoolean(false)
        val disconnectDone = AtomicBoolean(false)

        /** One cleanup task per job, ever ([disconnectAsync]'s CAS). */
        val disconnectScheduled = AtomicBoolean(false)

        /**
         * Coherent publish ordering: connection publication, terminal
         * transition and every event publication for THIS job happen under
         * this lock, so a cancel that wins between an ended-check and an
         * enqueue can never be followed by a late chunk or headers event.
         */
        val publishLock = Any()

        /**
         * Terminal fence: EXACTLY ONE of cancel / connect-failure / read-end /
         * read-failure / too-large may deliver the job's terminal event. Every
         * other late observer just disconnects and stays silent — a raced
         * disconnect-then-headers must never produce a second terminal.
         */
        val terminal = AtomicBoolean(false)
    }

    private val httpReadBuffer = ThreadLocal<ByteArray>()
    private val httpExecutor = ThreadPoolExecutor(
        2, 2, 30L, TimeUnit.SECONDS,
        // BOUNDED work queue: a fixed thread count with the default
        // unbounded LinkedBlockingQueue is NOT a bounded facility. Repeated
        // open/cancel churn leaves canceled runnables queued (the live-map
        // cap no longer counts them); the bound makes that backlog a TRUTHFUL
        // typed admission refusal instead of silent unbounded growth. The
        // default RejectedExecutionException propagates to the refusing
        // open()/read() path.
        ArrayBlockingQueue(MAX_HTTP_QUEUED_WORK),
        { runnable ->
            Thread(runnable, "keeco-trusted-http").apply { isDaemon = true }
        }
    ).apply { allowCoreThreadTimeOut(true) }

    /**
     * INTERNAL connection-factory seam — NOT part of the JS/UI ABI or any
     * config. Production default is the platform `HttpsURLConnection` with
     * the platform's own TLS verification and hostname checking (unchanged,
     * strict). Its only consumer is the androidTest suite, which injects a
     * per-connection SSLContext/TrustManagerFactory pinned to the isolated
     * test certificate so held-TLS-stage cancellation tests can run against a
     * REAL local TLS server; the injected factory never relaxes the hostname
     * verifier and never installs anything global. Tests must also assert the
     * uninjected engine still fails TLS against that server.
     */
    fun interface ConnectionFactory {
        fun open(uri: URI): HttpsURLConnection
    }

    @Volatile
    private var connectionFactory: ConnectionFactory = ConnectionFactory { uri ->
        uri.toURL().openConnection() as HttpsURLConnection
    }

    @VisibleForTesting
    fun setConnectionFactoryForTest(factory: ConnectionFactory?) {
        connectionFactory = factory ?: ConnectionFactory { uri ->
            uri.toURL().openConnection() as HttpsURLConnection
        }
    }

    /**
     * INTERNAL fault-injection seam — NOT part of the JS/UI ABI or any
     * config. Its only consumer is the androidTest suite, which HOLDS the
     * latch to make a socket cleanup genuinely unable to finish inside the
     * bounded close window, proving the typed close-unknown + retained
     * physical ownership + converging-retry contract deterministically
     * (production I/O teardown is normally fast; a held peer alone cannot
     * reliably wedge it). Production is null — no blocking, ever.
     */
    @Volatile
    private var cleanupBlockerForTest: java.util.concurrent.CountDownLatch? = null

    @VisibleForTesting
    fun setCleanupBlockerForTest(blocker: java.util.concurrent.CountDownLatch?) {
        cleanupBlockerForTest = blocker
    }

    /**
     * The async pump loop NEVER runs on the HTTP pool (a worker blocked in the
     * pump could starve the very socket completions the pumped events describe)
     * nor on the single timer thread — it owns this one executor.
     */
    private val pumpExecutor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "keeco-trusted-pump").apply { isDaemon = true }
    }
    private val timerScheduler = ScheduledThreadPoolExecutor(
        1,
        { runnable ->
            Thread(runnable, "keeco-trusted-timers").apply { isDaemon = true }
        }
    ).apply {
        // Canceled tasks are dropped from the scheduler queue immediately —
        // without this, schedule(longDelay)/clear churn retains every canceled
        // task until its due time and the schedule queue grows unbounded while
        // the live-map cap still looks fine.
        setRemoveOnCancelPolicy(true)
    }
    private val jobs = ConcurrentHashMap<Long, HttpJob>()

    /**
     * PHYSICAL owned-job set (R10): admission is bounded by THIS set, not the
     * logical live map above. A job stays owned until its open worker closure
     * has ACTUALLY finished (freeing the request body it captures while
     * queued) AND its coalesced disconnect has ACTUALLY run (freeing the
     * socket) — [maybeReleaseOwnership] releases only on both. Repeated
     * open/cancel churn therefore cannot accumulate detached cleanup tasks or
     * lingering connections past the admission cap.
     */
    private val ownedJobs = ConcurrentHashMap<Long, HttpJob>()

    private val timers = ConcurrentHashMap<Long, ScheduledFuture<*>>()
    private val jobCounter = AtomicLong(0)
    private val timerCounter = AtomicLong(0)

    /**
     * Separately owned CLEANUP lane: every socket disconnect and quarantined
     * resource release runs here — never on the JS owner thread (a facility
     * binding must never block the only evaluator) and never behind the HTTP
     * pool (whose two workers may BOTH be blocked in exactly the I/O the
     * cleanup must interrupt). Coalesced per job/global (see [disconnectAsync]
     * and [abortAsyncLane]) so the task count is bounded by the admission
     * caps; [pendingCleanups] accounts scheduled work so close can drain
     * truthfully before release.
     */
    private val cleanupExecutor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "keeco-trusted-cleanup").apply { isDaemon = true }
    }
    private val pendingCleanups = AtomicLong(0)

    /**
     * Set when a socket cleanup FAILED or was refused: never cleared except
     * by a retry attempt, and never ignored — a close observing it reports a
     * retryable typed unknown instead of claiming release.
     */
    private val cleanupFailed = AtomicBoolean(false)

    /**
     * Truthful drain snapshot for the typed close-unknown failure: names the
     * exact condition that did not converge (accounted cleanups, physical
     * owners, HTTP pool termination) so the failure carries evidence, not a
     * bare verdict.
     */
    private fun drainState(): String =
        "pendingCleanups=${pendingCleanups.get()} " +
            "ownedJobs=${ownedJobs.size} " +
            "httpPoolTerminated=${httpExecutor.isTerminated} " +
            "cleanupFailed=${cleanupFailed.get()}"

    /** Aggregate retained request UTF-8 BYTES across physically owned jobs. */
    private val requestBudgetLock = Any()
    private var retainedRequestBytes = 0L

    /** Pending async events, each a complete JSON object; drained in batches. */
    private val eventLock = Any()
    private val eventQueue = ArrayDeque<String>()

    /** Aggregate chars of [eventQueue] (kept in lockstep under [eventLock]). */
    private var eventChars = 0L

    /** Exactly one drain-and-pump cycle runs at a time (coalescing flag). */
    private val pumpPending = AtomicBoolean(false)

    /** Set once a lifecycle op has deadlined or close has completed. */
    @Volatile
    private var quarantined = false

    internal class HeapPressure {
        @Volatile private var threshold = MEMORY_LIMIT_BYTES / 4 * 3
        @Volatile private var retryAt = 0L

        fun needsCollection(allocated: Long, now: Long): Boolean =
            allocated > threshold || (allocated == threshold && now >= retryAt)

        fun collected(retained: Long, now: Long) {
            val headroom = (MEMORY_LIMIT_BYTES - retained).coerceAtLeast(0) / 2
            // A process heap can exceed the realm limit even after a full GC.
            // Cool down only a flat high-water mark. Any growth still trips it.
            retryAt = if (headroom == 0L) now + 1_000_000_000L else now
            threshold = retained + headroom
        }
    }

    private val pressure = HeapPressure()

    @Volatile
    private var pressureCheckedAt = 0L

    /**
     * QuickJS collects at 1.5x the heap that survived its last collection. Once the realm
     * retains two thirds of [MEMORY_LIMIT_BYTES] that point lies beyond the limit, and the
     * allocation that reaches the limit takes the process down. The process native heap bounds
     * the realm heap from above and is cheap to read; the realm's own figure walks every object.
     */
    private fun collectUnderPressure() {
        val now = System.nanoTime()
        if (now - pressureCheckedAt < PRESSURE_CHECK_INTERVAL_NS) return
        pressureCheckedAt = now
        if (!pressure.needsCollection(android.os.Debug.getNativeHeapAllocatedSize(), now)) return
        quickJs.gc()
        pressure.collected(android.os.Debug.getNativeHeapAllocatedSize(), System.nanoTime())
    }

    @VisibleForTesting
    fun memoryForTest(collect: Boolean = false): String {
        if (collect) quickJs.gc()
        val usage = quickJs.memoryUsage
        return "used=${usage.memoryUsedSize},allocated=${usage.mallocSize},limit=${usage.mallocLimit},objects=${usage.objCount},strings=${usage.strSize}"
    }

    /** Bounded classification only: never stores JS error text, requests or credentials. */
    @get:VisibleForTesting
    @Volatile var lastAsyncFailureForTest: String? = null
        private set


    @Volatile
    private var closed = false

    /**
     * Finite INTERNAL fatal signal (phase 5d review): when the async lane
     * aborts (event-queue overflow, pump failure) or a lifecycle deadline
     * quarantines the realm, the HOST learns immediately so admitted waiters
     * resolve honestly as outcome-unknown instead of hanging until their own
     * deadlines. Never a UI control; registered once at adoption.
     */
    fun interface FatalListener {
        fun onEngineFatal(code: String, detail: String)
    }

    @Volatile
    private var fatalListener: FatalListener? = null

    fun setFatalListener(listener: FatalListener?) {
        fatalListener = listener
    }

    private fun signalFatal(detail: String) {
        val listener = fatalListener ?: return
        try {
            listener.onEngineFatal("trusted_engine_fatal", detail)
        } catch (_: Exception) {
            // a listener failure must never compound the fatal path
        }
    }

    // Fixed dispatch expressions: the ONLY sources ever evaluated after
    // adoption, each a compile-time constant — no interpolation, ever.
    private val callInitialize = "__keecoLifecycle('initialize')"
    private val callInvoke = "__keecoCall('invoke')"
    private val callCancel = "__keecoCall('cancel')"
    private val callState = "__keecoCall('state')"
    private val callDrain = "__keecoLifecycle('drain')"
    private val callSuspend = "__keecoLifecycle('suspend')"
    private val callResume = "__keecoLifecycle('resume')"
    private val callClose = "__keecoLifecycle('close')"
    private val lifecycleSettlement = AtomicReference<CompletableDeferred<String?>?>(null)
    // The async event pump (phase 5d): native pushes timer/http events by
    // evaluating this FIXED expression; the dispatch script drains the event
    // queue through __keecoTakeAsyncEvents() and forwards to the bundle's
    // registered sink. Constants only — payloads never touch source.
    private val callPumpAsync = "__keecoPumpAsync()"

    companion object {
        /** Host ABI this native side speaks (TRUSTED_HOST_ABI mirror). */
        val HOST_ABI = Pair(1, 0)

        // The shared plugin inventory and peer directory run in the same realm.
        // Allow their transient allocations alongside the resident compiled bundle.
        private const val MEMORY_LIMIT_BYTES = 192L * 1024 * 1024
        private const val STACK_LIMIT_BYTES = 1L * 1024 * 1024
        private const val PRESSURE_CHECK_INTERVAL_NS = 20_000_000L
        private const val EVALUATION_TIMEOUT_MS = 30_000L

        /** Native deadline around AWAITED lifecycle Promises. */
        private const val LIFECYCLE_DEADLINE_MS = 30_000L

        /**
         * Bounded wait for the accounted cleanup lane to actually run its
         * queued disconnects during close. Expiry is a TYPED unknown — never
         * a shutdownNow over queued work and never a fabricated close-success.
         */
        private const val CLEANUP_DRAIN_TIMEOUT_MS = 5_000L

        private const val JS_OWNER_THREAD = "keeco-trusted-js"

        // HTTP facility bounds (phase 5d). TLS is the platform default — no
        // custom trust manager, no trust-all factory, ever; redirects are
        // NEVER followed (the 3xx status crosses to the caller, which fails
        // closed on it).
        private const val HTTP_CHUNK_BYTES = 16 * 1024
        private const val HTTP_MAX_RESPONSE_BYTES = 64L * 1024 * 1024
        private const val HTTP_MAX_REQUEST_CHARS = 8L * 1024 * 1024
        private const val HTTP_MAX_HEADERS = 64
        private const val HTTP_MAX_HEADER_NAME = 256
        private const val HTTP_MAX_HEADER_VALUE = 8 * 1024
        private const val HTTP_MIN_TIMEOUT_MS = 1_000L
        private const val HTTP_MAX_TIMEOUT_MS = 600_000L
        private const val HTTP_CONNECT_TIMEOUT_MS = 30_000L

        /**
         * Internal facility WIRE bound for one http.open document. The request
         * BODY is capped at 8 Mi CHARS (below); a UTF-8 serialization of that
         * worst case needs up to 4 bytes per char, so the parse entry gets its
         * own explicit 32 MiB byte bound. The UI/request/settlement wire keeps
         * its universal 256 KiB bound — this is a trusted-internal entry with
         * the same strict grammar, never a global loosening.
         */
        private const val HTTP_MAX_WIRE_BYTES = 32 * 1024 * 1024

        /**
         * AGGREGATE retained request budget in actual UTF-8 BYTES (R10): the
         * reservation counts body + url + headers of every PHYSICALLY owned
         * job (queued worker closures still capture their body) and releases
         * only at actual worker completion. 16 MiB is device-reasonable — the
         * app heap growth limit observed on the reference device is 192 MiB,
         * and a char-count bound (up to 2 bytes/char of UTF-16 storage before
         * the UTF-8/body copies) would understate real retention. Past the
         * budget a further open is a TRUTHFUL typed busy refusal.
         */
        private const val MAX_AGGREGATE_REQUEST_BYTES = 16L * 1024 * 1024

        /** One event batch bound (UTF-16 size); leftovers re-pump immediately. */
        private const val MAX_EVENT_BATCH_CHARS = 128 * 1024

        /**
         * AGGREGATE admission bounds (phase 5d review): the per-payload bounds
         * alone leave the jobs/timers maps, the executor work queues and the
         * event queue unbounded. Admission past these caps is a TRUTHFUL typed
         * refusal ("busy"), never silent drop; the bounds are sized so the
         * event queue below can never legitimately fill — one headers event +
         * one outstanding chunk per job, one fire per timer.
         */
        private const val MAX_LIVE_HTTP_JOBS = 32

        /** Bounded executor backlog (open + read work), queued AND running. */
        private const val MAX_HTTP_QUEUED_WORK = 64
        private const val MAX_LIVE_TIMERS = 512
        private const val MAX_PENDING_EVENTS = 2048

        /**
         * Aggregate CHAR budget of the pending event queue (headers events can
         * be large, so a count bound alone is not a memory bound). Sized above
         * the legitimate worst case the admission bounds permit: 32 jobs ×
         * (≤64Ki header chars + one ≤16Ki chunk) + 512 timer fires + slack.
         */
        private const val MAX_PENDING_EVENT_CHARS = 4L * 1024 * 1024

        /** Per-JOB response header char bound (name + joined values). */
        private const val HTTP_MAX_TOTAL_HEADER_CHARS = 64 * 1024

        /** Hop-by-hop and transport-owned headers the realm may never set. */
        private val FORBIDDEN_REQUEST_HEADERS = setOf(
            "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
            "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length"
        )

        /**
         * Adopts the closed bundle: creates the isolated realm, evaluates the
         * two packaged sources, verifies the ABI (strict parse, major match,
         * no minor regression), installs the engine and checks its WHOLE
         * surface, and verifies the UTF-8 encoding boundary (including the
         * lone-surrogate → U+FFFD contract) with fixed probe texts.
         */
        fun create(
            bundleSource: String,
            dispatchSource: String,
            rawBinding: KeecoSqliteBinding,
            secretBox: KeecoSecretBox,
            appContext: android.content.Context? = null,
            useCache: Boolean = true,
            onSettlement: (callId: String, envelopeJson: String) -> Unit
        ): TrustedQuickJsEngine = create(
            TrustedScript(bundleSource), dispatchSource, rawBinding, secretBox, appContext, useCache, onSettlement
        )

        internal fun create(
            bundleSource: TrustedScript,
            dispatchSource: String,
            rawBinding: KeecoSqliteBinding,
            secretBox: KeecoSecretBox,
            appContext: android.content.Context?,
            useCache: Boolean = true,
            onSettlement: (callId: String, envelopeJson: String) -> Unit
        ): TrustedQuickJsEngine {
            val executor = Executors.newSingleThreadExecutor { runnable ->
                Thread(runnable, JS_OWNER_THREAD).apply { isDaemon = true }
            }
            val dispatcher = executor.asCoroutineDispatcher()
            val quickJs = QuickJs.create(dispatcher)
            quickJs.memoryLimit = MEMORY_LIMIT_BYTES
            quickJs.maxStackSize = STACK_LIMIT_BYTES
            quickJs.evaluationTimeoutMillis = EVALUATION_TIMEOUT_MS
            val engine = TrustedQuickJsEngine(dispatcher, quickJs, rawBinding, secretBox, onSettlement, appContext)
            var evaluatingBytecode = false
            try {
                engine.installBindings()
                val filename = "keeco/trusted-identity.js"
                val cache = if (useCache && appContext != null)
                    TrustedScriptCache.open(appContext, bundleSource, quickJs.version)
                else null
                var generated: ByteArray? = null
                if (cache == null) {
                    engine.evaluateFixed(bundleSource.text(), filename)
                } else {
                    evaluatingBytecode = true
                    val compiled = cache.packaged()
                        ?: cache.load()
                        ?: quickJs.compile(bundleSource.text(), filename).also { generated = it }
                    kotlinx.coroutines.runBlocking { quickJs.evaluate<Any?>(compiled) }
                    evaluatingBytecode = false
                }
                engine.evaluateFixed(dispatchSource, "keeco/trusted-dispatch.js")
                engine.verifyAndAdopt()
                cache?.adopted()
                generated?.let { cache?.store(it) }
                return engine
            } catch (e: Exception) {
                engine.shutdownRealm()
                if (evaluatingBytecode) {
                    // A failed evaluation can have partially initialized globals.
                    return create(bundleSource, dispatchSource, rawBinding, secretBox, appContext, false, onSettlement)
                }
                throw e
            }
        }
    }

    // -- adoption -----------------------------------------------------------

    private fun installBindings() {
        quickJs.function("__keecoSessionChanged") { args: Array<Any?> ->
            val preview = args.singleOrNull() as? Boolean
                ?: throw IllegalArgumentException("expected a session change hint")
            ac.cn.tlaic.keeco.KeecoBridgePlugin.pushSessionChange(preview)
            null
        }
        quickJs.function("__keecoAsyncFail") { args: Array<Any?> ->
            if (args.size != 1 || args[0] != "unhandled_rejection") throw IllegalArgumentException("invalid async failure reason")
            lastAsyncFailureForTest = "unhandled_rejection"
            abortAsyncLane()
            null
        }

        quickJs.function("__keecoSettle") { args: Array<Any?> ->
            val callId = args.getOrNull(0) as? String
                ?: throw IllegalArgumentException("settle requires a callId")
            val envelope = args.getOrNull(1) as? String
                ?: throw IllegalArgumentException("settle requires an envelope")
            if (!TrustedSettlements.isValidCallId(callId)) {
                throw IllegalArgumentException("settle callId is not a valid correlation id")
            }
            if (TrustedWire.utf8Bytes(envelope) > TrustedWire.MAX_SETTLEMENT_BYTES) {
                throw IllegalArgumentException("settlement exceeds the byte bound")
            }
            onSettlement(callId, envelope)
            null
        }
        quickJs.function("__keecoTakePending") { _: Array<Any?> -> pendingJson.getAndSet(null) }
        quickJs.function("__keecoLifecycleSettled") { args: Array<Any?> ->
            lifecycleSettlement.get()?.complete(args.firstOrNull() as? String)
            null
        }
        quickJs.function("__keecoRandomBytes") { args: Array<Any?> ->
            // STRICT count: a non-number, non-integer, or out-of-range count
            // is refused — never coerced to 0 (zero-entropy disaster).
            val count = args.getOrNull(0) as? Long
                ?: throw IllegalArgumentException("randomBytes requires an integer count")
            if (count < 0 || count > 65536) {
                throw IllegalArgumentException("randomBytes count out of range")
            }
            TrustedWire.write(KeecoCrypto.randomBytes(count.toInt()).map { it.toInt() and 0xFF })
        }
        quickJs.function("__keecoSha256Hex") { args: Array<Any?> ->
            val text = args.getOrNull(0) as? String
                ?: throw IllegalArgumentException("sha256 requires a string")
            KeecoCrypto.sha256Hex(text)
        }
        quickJs.function("__keecoToken") { _: Array<Any?> -> KeecoCrypto.randomUrlSafeToken() }
        quickJs.function("__keecoPersonalWallTime") { args: Array<Any?> ->
            PersonalWallTime.at(args.getOrNull(0) as? String, args.getOrNull(1) as? Number)
        }
        quickJs.function("__keecoNow") { _: Array<Any?> -> System.currentTimeMillis() }
        // Secrets facility (seal/open, JSON-in/JSON-out like sqlite): the
        // result envelope is {"value": …} or {"__error__": "<kind>: <detail>"}
        // — a null value from open() means ONLY "no such ref exists".
        quickJs.function("__keecoSeal") { args: Array<Any?> ->
            val plaintext = args.getOrNull(0) as? String
                ?: throw IllegalArgumentException("seal requires a string plaintext")
            try {
                TrustedWire.write(mapOf("value" to secretBox.seal(plaintext)))
            } catch (e: KeecoKeystore.KeystoreFailure) {
                TrustedWire.write(mapOf("__error__" to "${e.kind}: ${e.message}"))
            }
        }
        quickJs.function("__keecoOpen") { args: Array<Any?> ->
            val ref = args.getOrNull(0) as? String
                ?: throw IllegalArgumentException("open requires a string ref")
            try {
                TrustedWire.write(mapOf("value" to secretBox.open(ref)))
            } catch (e: KeecoKeystore.KeystoreFailure) {
                TrustedWire.write(mapOf("__error__" to "${e.kind}: ${e.message}"))
            }
        }
        // AAD-authenticated face (phase 5d enterprise): same JSON protocol;
        // the aad crosses as a UTF-8 string (the identity owner passes
        // TextEncoder(connection.id)), and v2 envelopes are alias-routed
        // keyring slots with an active key id for provenance.
        quickJs.function("__keecoSealAad") { args: Array<Any?> ->
            val plaintext = args.getOrNull(0) as? String
                ?: throw IllegalArgumentException("sealAad requires a string plaintext")
            val aad = args.getOrNull(1) as? String
                ?: throw IllegalArgumentException("sealAad requires a string aad")
            try {
                TrustedWire.write(mapOf("value" to secretBox.sealAad(plaintext, aad)))
            } catch (e: KeecoKeystore.KeystoreFailure) {
                TrustedWire.write(mapOf("__error__" to "${e.kind}: ${e.message}"))
            }
        }
        quickJs.function("__keecoOpenAad") { args: Array<Any?> ->
            val ref = args.getOrNull(0) as? String
                ?: throw IllegalArgumentException("openAad requires a string ref")
            val aad = args.getOrNull(1) as? String
                ?: throw IllegalArgumentException("openAad requires a string aad")
            try {
                TrustedWire.write(mapOf("value" to secretBox.openAad(ref, aad)))
            } catch (e: KeecoKeystore.KeystoreFailure) {
                TrustedWire.write(mapOf("__error__" to "${e.kind}: ${e.message}"))
            }
        }
        quickJs.function("__keecoActiveKeyId") { _: Array<Any?> ->
            try {
                TrustedWire.write(mapOf("value" to secretBox.activeKeyId()))
            } catch (e: KeecoKeystore.KeystoreFailure) {
                TrustedWire.write(mapOf("__error__" to "${e.kind}: ${e.message}"))
            }
        }
        quickJs.function("__keecoSealedByActiveKey") { args: Array<Any?> ->
            val ref = args.getOrNull(0) as? String
                ?: throw IllegalArgumentException("sealedByActiveKey requires a string ref")
            val aad = args.getOrNull(1) as? String
                ?: throw IllegalArgumentException("sealedByActiveKey requires a string aad")
            try {
                TrustedWire.write(mapOf("value" to secretBox.sealedByActiveKey(ref, aad)))
            } catch (e: KeecoKeystore.KeystoreFailure) {
                TrustedWire.write(mapOf("__error__" to "${e.kind}: ${e.message}"))
            }
        }
        quickJs.function("__keecoSqlite") { args: Array<Any?> ->
            collectUnderPressure()
            engineSqlite(
                args.getOrNull(0) as? String
                    ?: throw IllegalArgumentException("sqlite requires an operation"),
                args.getOrNull(1) as? String,
                args.getOrNull(2) as? String
            )
        }
        // Bounded native HTTP (phase 5d). JSON-in/JSON-out like sqlite: the
        // result envelope is {"jobId": n} / {"id": n} or {"__error__": code}.
        deviceExecution = appContext?.let { ac.cn.tlaic.keeco.trusted.shizuku.KeecoShizukuClient(it, ::schedulePump) }
        ac.cn.tlaic.keeco.KeecoDeviceSettings.privileged = deviceExecution
        quickJs.function("__keecoDeviceExecution") { args: Array<Any?> ->
            val facility = deviceExecution
            when (args.getOrNull(0) as? String) {
                "present" -> facility != null
                "describe" -> facility?.describe() ?: error("unavailable")
                "window-capable" -> facility?.windowCapable() == true
                "window-enable" -> { facility?.enableWindow(); null }
                "window-renew" -> { facility?.renewWindow(args[1] as String, (args[2] as Number).toLong()); null }
                "window-stop" -> { facility?.stopWindow(args[1] as String); null }
                "window-finish" -> { facility?.finishWindow(args[1] as String); null }
                "window-cleanup" -> facility?.cleanupWindow(args[1] as String) ?: error("unavailable")
                "status", "request-permission", "disconnect", "suspend" -> facility?.control(args[0] as String) ?: error("unavailable")
                "submit" -> facility?.submit(args[1] as String)?.toDouble() ?: error("unavailable")
                "cancel" -> { facility?.cancel((args[1] as Number).toLong()); null }
                "frame-read" -> facility?.readFrame((args[1] as Number).toLong(), (args[2] as Number).toInt()) ?: error("unavailable")
                "frame-release" -> { facility?.releaseFrame((args[1] as Number).toLong()); null }
                "drain" -> facility?.drain() ?: "[]"
                else -> error("unsupported_device_operation")
            }
        }
        val todoReminders=appContext?.let { TodoReminders(it) }
        quickJs.function("__keecoTodoReminders") { args:Array<Any?> -> todoReminders?.call(args.getOrNull(0) as? String ?: "", args.getOrNull(1) as? String ?: "{}") ?: "{\"status\":\"unavailable\"}" }
        quickJs.function("__keecoDevice") { args: Array<Any?> ->
            device.call(args.getOrNull(0) as? String ?: "", args.getOrNull(1) as? String ?: "{}")
        }
        quickJs.function("__keecoFiles") { args: Array<Any?> ->
            val files = privateFiles ?: TrustedFiles(rawBinding.path).also { privateFiles = it }
            files.call(args.getOrNull(0) as? String ?: "", args.getOrNull(1) as? String ?: "{}")
        }
        fun trustedSockets() = sockets ?: TrustedSocket(socketSslFactory).also { sockets = it }
        quickJs.function("__keecoSocket") { args: Array<Any?> ->
            trustedSockets().call(args.getOrNull(0) as? String ?: "", args.getOrNull(1) as? String ?: "{}")
        }
        quickJs.function("__keecoPeer") { args: Array<Any?> ->
            val operation = args.getOrNull(0) as? String ?: ""
            val facility = peerTls ?: TrustedPeerTls(appContext, trustedSockets()).also { peerTls = it }
            val response = facility.call(operation, args.getOrNull(1) as? String ?: "{}")
            if (operation == "close") peerTls = null
            response
        }
        quickJs.function("__keecoHttpOpen") { args: Array<Any?> ->
            TrustedWire.write(
                engineHttpOpen(
                    args.getOrNull(0) as? String
                        ?: throw IllegalArgumentException("httpOpen requires a request")
                )
            )
        }
        quickJs.function("__keecoHttpRead") { args: Array<Any?> ->
            engineHttpRead(jobIdArg(args, "httpRead"))
            null
        }
        quickJs.function("__keecoHttpCancel") { args: Array<Any?> ->
            engineHttpCancel(jobIdArg(args, "httpCancel"))
            null
        }
        quickJs.function("__keecoTimerStart") { args: Array<Any?> ->
            TrustedWire.write(
                engineTimerStart(
                    args.getOrNull(0) as? String
                        ?: throw IllegalArgumentException("timerStart requires a kind"),
                    args.getOrNull(1) as? Long
                        ?: throw IllegalArgumentException("timerStart requires a delay")
                )
            )
        }
        quickJs.function("__keecoTimerClear") { args: Array<Any?> ->
            engineTimerClear(numericIdArg(args) ?: -1L)
            null
        }
        quickJs.function("__keecoTakeAsyncEvents") { _: Array<Any?> -> takeAsyncEvents() }
    }

    /** JS numbers may cross as Long or Double depending on the bridge. */
    private fun numericIdArg(args: Array<Any?>): Long? = when (val value = args.getOrNull(0)) {
        is Long -> value
        is Int -> value.toLong()
        is Double ->
            if (value.isFinite() && value == Math.floor(value)) value.toLong() else null
        else -> null
    }

    private fun jobIdArg(args: Array<Any?>, what: String): Long =
        numericIdArg(args) ?: throw IllegalArgumentException("$what requires a jobId")

    /** JSON-string result for the fixed dispatch sqlite wrapper. */
    private fun engineSqlite(op: String, sql: String?, paramsJson: String?): String {
        return try {
            when (op) {
                "path" -> TrustedWire.write(mapOf("value" to rawBinding.path))
                "execute" -> {
                    val params = (TrustedWire.parseFacility(paramsJson ?: "[]", 8 * 1024 * 1024) as? List<Any?>)
                        ?: throw KeecoSqliteBinding.BindingFailure(
                            "sqlite_param_invalid", "parameters must be an array"
                        )
                    val outcome = rawBinding.execute(sql ?: "", unwrapParams(params))
                    TrustedWire.writeFacility(
                        mapOf(
                            "read" to outcome.read,
                            "rows" to outcome.rows.map { row -> row.mapValues { wireValue(it.value) } },
                            "changes" to outcome.changes
                        ), 16 * 1024 * 1024
                    )
                }
                "script" -> {
                    rawBinding.executeScript(sql ?: "")
                    "{}"
                }
                "close" -> {
                    rawBinding.close()
                    "{}"
                }
                else -> throw KeecoSqliteBinding.BindingFailure(
                    "sqlite_param_invalid", "unknown sqlite operation"
                )
            }
        } catch (_: TrustedWire.WireException) {
            TrustedWire.write(mapOf("__error__" to "sqlite_result_limit"))
        } catch (e: KeecoSqliteBinding.BindingFailure) {
            TrustedWire.write(mapOf("__error__" to e.code))
        } catch (e: SqlScript.SqlScriptException) {
            TrustedWire.write(mapOf("__error__" to e.code))
        }
    }

    /** SQLite blobs are one scalar on the private wire, including empty blobs. */
    private fun unwrapParams(params: List<Any?>): List<Any?> = params.map { value ->
        if (value is Map<*, *> && value.size == 1 && value.containsKey("__blob__")) {
            val encoded = value["__blob__"] as? String
                ?: throw KeecoSqliteBinding.BindingFailure("sqlite_param_invalid", "expected a base64 blob")
            val bytes = try {
                Base64.decode(encoded, Base64.NO_WRAP)
            } catch (_: IllegalArgumentException) {
                throw KeecoSqliteBinding.BindingFailure("sqlite_param_invalid", "invalid base64 blob")
            }
            if (Base64.encodeToString(bytes, Base64.NO_WRAP) != encoded) {
                throw KeecoSqliteBinding.BindingFailure("sqlite_param_invalid", "noncanonical base64 blob")
            }
            bytes
        } else value
    }

    private fun wireValue(value: Any?): Any? = when (value) {
        is ByteArray -> mapOf("__blob__" to Base64.encodeToString(value, Base64.NO_WRAP))
        else -> value
    }

    // -- bounded native HTTP + timers (phase 5d) ------------------------------

    /** Typed facility envelope: `{"__error__": "<code>"}` — codes stay closed. */
    private fun httpError(code: String): Map<String, Any?> = mapOf("__error__" to code)

    /**
     * Schedules accounted cleanup work on the dedicated cleanup lane. Returns
     * whether the work was actually accepted: a REJECTED task can never
     * silently drop a live owner — the caller reacts (retryable typed state)
     * instead of assuming the cleanup happened.
     */
    private fun scheduleCleanup(work: () -> Unit): Boolean {
        pendingCleanups.incrementAndGet()
        try {
            cleanupExecutor.execute {
                try {
                    work()
                } finally {
                    pendingCleanups.decrementAndGet()
                }
            }
            return true
        } catch (_: Exception) {
            // Reaching here means the lane was already drained AND shut down
            // by a SUCCESSFUL close — at that point every owned job's socket
            // was disconnected by the close's own per-job pass under the
            // publish fence, and per-job CAS coalescing means no live socket
            // is ever waiting on this rejected task. The accounting is
            // restored so a retry's drain cannot wait on it.
            pendingCleanups.decrementAndGet()
            return false
        }
    }

    /**
     * Releases one job's PHYSICAL ownership — but only once BOTH real owners
     * are done: the open worker closure (which captures the request body even
     * while merely queued behind blocked workers) and the coalesced socket
     * cleanup. Either alone is not a release.
     */
    private fun maybeReleaseOwnership(job: HttpJob) {
        if (job.workerDone.get() && job.disconnectDone.get()) {
            ownedJobs.remove(job.id)
        }
    }

    /**
     * Disconnects one job's socket OFF the caller: cancel/terminal paths run
     * on the JS owner thread (facility bindings) where disconnect() must
     * never block, and the interrupt it provides is still prompt — the
     * dedicated cleanup thread has nothing ahead of it. ONE cleanup task per
     * job at a time ([disconnectScheduled] CAS): callers that race (cancel vs
     * terminal vs close) coalesce onto the current schedule, so the task
     * count is bounded by the admission cap, never by churn.
     */
    private fun disconnectAsync(job: HttpJob) {
        val connection = job.connection
        if (connection == null) {
            // No socket was ever published for this job. Cancel/terminal
            // callers hold the publish fence and set `ended` before calling,
            // so the worker can no longer create one — the socket owner is
            // done by construction.
            job.disconnectDone.set(true)
            maybeReleaseOwnership(job)
            return
        }
        if (!job.disconnectScheduled.compareAndSet(false, true)) return
        val scheduled = scheduleCleanup {
            // Fault-injection seam (test-only; null in production): hold this
            // disconnect open so the bounded close window expires while the
            // ownership is genuinely retained.
            cleanupBlockerForTest?.let { latch -> latch.await() }
            try {
                connection.disconnect()
                job.disconnectDone.set(true)
                maybeReleaseOwnership(job)
            } catch (_: Exception) {
                // A FAILED disconnect has NOT released the socket owner:
                // ownership stays retained, the CAS is re-armed so a later
                // cancel/terminal/close can retry the disconnect, and the
                // failure is recorded so close reports a retryable typed
                // unknown instead of a fabricated release.
                job.disconnectScheduled.set(false)
                cleanupFailed.set(true)
            }
        }
        if (!scheduled) {
            // The lane refused the task: re-arm the CAS and record the
            // failure — the live owner is not silently dropped.
            job.disconnectScheduled.set(false)
            cleanupFailed.set(true)
        }
    }

    /** Exactly-once release of one job's aggregate request-budget share. */
    private fun releaseRequestBudget(job: HttpJob) {
        if (job.budgetReleased.compareAndSet(false, true)) {
            synchronized(requestBudgetLock) { retainedRequestBytes -= job.retainedRequestBytes }
        }
    }

    /**
     * The open worker's FINAL step (run in `finally`, so even an interrupted
     * or failed worker releases): the request-body reference this runnable
     * captured is genuinely gone NOW, so the byte reservation releases here —
     * at actual worker completion, never at the logical terminal event, which
     * a cancel can deliver while this closure still sits queued.
     */
    private fun finishOpenWorker(job: HttpJob) {
        job.workerDone.set(true)
        releaseRequestBudget(job)
        if (job.connection == null) {
            // This worker never published a socket (early return on a won
            // cancel): there is nothing for a disconnect task to release.
            job.disconnectDone.set(true)
        }
        maybeReleaseOwnership(job)
    }

    /**
     * The QUEUED/RUNNING open work for one job, as a NAMED task: a close's
     * executor shutdown returns its never-started instances, and the typed
     * class lets close release each discarded task's ownership TRUTHFULLY
     * (the removal itself drops the queue's body reference) instead of
     * leaving a finally-block that will never run holding it forever.
     */
    private inner class OpenWork(
        val job: HttpJob,
        val uri: URI,
        val method: String,
        val safeHeaders: Map<String, String>,
        val body: String?,
        val timeoutMs: Long
    ) : Runnable {
        override fun run() {
            try {
                opensJob(job, uri, method, safeHeaders, body, timeoutMs)
            } finally {
                finishOpenWorker(job)
            }
        }
    }

    /**
     * Starts one HTTPS job. Validation is fail-closed BEFORE any socket
     * opens: https scheme only, no embedded credentials, bounded method,
     * bounded header map without hop-by-hop members, bounded body, bounded
     * timeout. Redirects are never followed (instanceFollowRedirects=false);
     * TLS is the platform default. The connection, request write and header
     * read run on the HTTP executor; the realm learns the outcome through the
     * async event pump.
     */
    private fun engineHttpOpen(json: String): Map<String, Any?> {
        val request = try {
            // Internal facility entry: the SAME strict grammar under its own
            // explicit 32 MiB byte bound — the universal 256 KiB
            // UI/request/settlement wire is untouched.
            TrustedWire.parseFacility(json, HTTP_MAX_WIRE_BYTES)
        } catch (_: Exception) {
            return httpError("invalid")
        }
        if (request !is Map<*, *>) return httpError("invalid")
        val rawUrl = request["url"]
        val method = request["method"]
        val headers = request["headers"]
        val body = request["body"]
        val timeoutRaw = request["timeoutMs"]
        if (rawUrl !is String || method !is String) return httpError("invalid")
        val uri = try {
            URI(rawUrl)
        } catch (_: Exception) {
            return httpError("invalid")
        }
        if (!uri.scheme.equals("https", ignoreCase = true) ||
            uri.host.isNullOrEmpty() ||
            uri.userInfo != null ||
            !method.matches(Regex("^[A-Z]{1,16}$"))
        ) {
            return httpError("invalid")
        }
        val timeoutMs = when (timeoutRaw) {
            is Long -> if (timeoutRaw in HTTP_MIN_TIMEOUT_MS..HTTP_MAX_TIMEOUT_MS) timeoutRaw
                else return httpError("invalid")
            is Int -> if (timeoutRaw in 1000..600_000) timeoutRaw.toLong()
                else return httpError("invalid")
            else -> return httpError("invalid")
        }
        if (headers !is Map<*, *> || headers.size > HTTP_MAX_HEADERS) return httpError("invalid")
        val safeHeaders = LinkedHashMap<String, String>()
        for ((key, value) in headers) {
            if (key !is String || value !is String) return httpError("invalid")
            if (key.isEmpty() || key.length > HTTP_MAX_HEADER_NAME ||
                value.length > HTTP_MAX_HEADER_VALUE
            ) {
                return httpError("invalid")
            }
            if (key.lowercase() in FORBIDDEN_REQUEST_HEADERS) return httpError("invalid")
            safeHeaders[key] = value
        }
        if (body != null && body !is String) return httpError("invalid")
        if (body is String && body.length > HTTP_MAX_REQUEST_CHARS) return httpError("too_large")

        if (ownedJobs.size >= MAX_LIVE_HTTP_JOBS) return httpError("busy")
        // A facility call racing an async-lane abort (already past the
        // evaluation gate when the quarantine flag flipped) admits nothing.
        if (quarantined) return httpError("busy")
        // Aggregate retained-request budget in actual UTF-8 BYTES (body +
        // url + headers plus a fixed overhead): a truthful busy refusal once
        // the whole facility is carrying its retained-request bound. The
        // reservation releases at ACTUAL worker completion (the queued
        // runnable still captures the body until then), exactly once per job.
        val retained =
            (if (body == null) 0L else TrustedWire.utf8Bytes(body).toLong()) +
                TrustedWire.utf8Bytes(rawUrl).toLong() +
                safeHeaders.entries.sumOf { (name, value) ->
                    TrustedWire.utf8Bytes(name).toLong() + TrustedWire.utf8Bytes(value).toLong()
                } +
                1024L
        synchronized(requestBudgetLock) {
            if (retainedRequestBytes + retained > MAX_AGGREGATE_REQUEST_BYTES) {
                return httpError("busy")
            }
            retainedRequestBytes += retained
        }
        val job = HttpJob(jobCounter.incrementAndGet(), retained)
        ownedJobs[job.id] = job
        jobs[job.id] = job
        try {
            httpExecutor.execute(OpenWork(job, uri, method, safeHeaders, body, timeoutMs))
        } catch (_: RejectedExecutionException) {
            // Truthful bounded-backlog refusal: the queued-work bound is
            // full (open/cancel churn leaves canceled runnables queued until
            // a worker drains them). No job leaked, no socket opened, and
            // the worker never ran so its two ownership guards are done by
            // construction — full physical release, nothing silently
            // forgotten on the reject.
            jobs.remove(job.id)
            job.workerDone.set(true)
            job.disconnectDone.set(true)
            ownedJobs.remove(job.id)
            releaseRequestBudget(job)
            return httpError("busy")
        }
        return mapOf("jobId" to job.id)
    }

    private fun opensJob(
        job: HttpJob,
        uri: URI,
        method: String,
        safeHeaders: Map<String, String>,
        body: String?,
        timeoutMs: Long
    ) {
        try {
            // QUEUED-CANCEL fence: a job canceled before this worker was
            // scheduled must never perform blocking I/O at all. Connection
            // creation/publication is atomic with a re-check under the
            // publish lock, so cancel can never lose a connection it must
            // disconnect.
            val connection = synchronized(job.publishLock) {
                if (job.ended) return
                val created = connectionFactory.open(uri)
                job.connection = created
                created
            }
            connection.instanceFollowRedirects = false
            connection.connectTimeout =
                minOf(HTTP_CONNECT_TIMEOUT_MS, timeoutMs).toInt()
            connection.readTimeout = timeoutMs.toInt()
            connection.requestMethod = method
            for ((name, value) in safeHeaders) connection.setRequestProperty(name, value)
            if (body != null) {
                connection.doOutput = true
                connection.outputStream.use { stream ->
                    stream.write(body.toByteArray(Charsets.UTF_8))
                }
            }
            if (job.ended) { // canceled mid-write: cancel already spoke
                runCatching { connection.disconnect() }
                return
            }
            val status = connection.responseCode
            if (status == -1) throw IOException("no status line")
            if (job.ended) { // canceled before headers: late worker
                runCatching { connection.disconnect() }
                return
            }
            val responseHeaders = LinkedHashMap<String, String>()
            var headerChars = 0
            // The null-key entry is the status line, not a header. Values
            // join with "," — the response-header folding every HTTP/1.1
            // stack performs — under the same per-value byte bound, and
            // the WHOLE map under one per-job char bound (the event queue
            // has an aggregate budget this must not blow).
            for ((name, values) in connection.headerFields) {
                if (name == null || values.isNullOrEmpty()) continue
                if (responseHeaders.size >= HTTP_MAX_HEADERS) break
                if (name.length > HTTP_MAX_HEADER_NAME) continue
                val joined = values.joinToString(",").let {
                    if (it.length > HTTP_MAX_HEADER_VALUE) it.take(HTTP_MAX_HEADER_VALUE)
                    else it
                }
                headerChars += name.length + joined.length
                if (headerChars > HTTP_MAX_TOTAL_HEADER_CHARS) {
                    finishTerminal(job, "http_error", "too_large")
                    return
                }
                responseHeaders[name] = joined
            }
            // Publish under the publish fence: a cancel that won between
            // the ended check above and this enqueue can never be followed
            // by a headers event for the same job.
            synchronized(job.publishLock) {
                if (job.terminal.get()) {
                    runCatching { connection.disconnect() }
                    return
                }
                enqueueEvent(
                    TrustedWire.write(
                        mapOf(
                            "kind" to "http_headers",
                            "jobId" to job.id,
                            "status" to status,
                            "headers" to responseHeaders
                        )
                    )
                )
            }
        } catch (e: Exception) {
            if (!finishTerminal(job, "http_error", classifyHttpFailure(e))) {
                // Cancel won the terminal fence — its http_error already
                // spoke for this job; just make sure the socket is down.
                // Contained: a throwing disconnect on an already-failed
                // socket must not distort the worker's exit.
                runCatching { job.connection?.disconnect() }
            }
        }
    }

    private fun classifyHttpFailure(error: Exception): String = when (error) {
        is SSLException -> "tls"
        is SocketTimeoutException -> "timeout"
        is ConnectException, is UnknownHostException -> "connect"
        is IOException -> "network"
        else -> "protocol"
    }

    /**
     * Asks for the NEXT chunk of one job: reads up to HTTP_CHUNK_BYTES on the
     * HTTP executor and answers with exactly one http_chunk / http_end /
     * http_error event. Backpressure is structural — native reads ahead of
     * the realm by nothing; a read while another is pending is refused.
     */
    private fun engineHttpRead(jobId: Long) {
        val job = jobs[jobId] ?: return // ended/unknown: its terminal event already fired
        if (job.ended) return
        if (job.readPending) return
        job.readPending = true
        try {
            httpExecutor.execute {
                try {
                    if (job.ended) return@execute // raced terminal already spoke
                    val connection = job.connection
                        ?: throw IOException("the job has no connection")
                    val source = job.source ?: run {
                        val stream = if (connection.responseCode in 200..299) {
                            connection.inputStream
                        } else {
                            connection.errorStream ?: connection.inputStream
                        }
                        job.source = stream
                        stream
                    }
                    val buffer = httpReadBuffer.get() ?: ByteArray(HTTP_CHUNK_BYTES).also(httpReadBuffer::set)
                    val read = source.read(buffer)
                    when {
                        read < 0 -> finishTerminal(job, "http_end", null)
                        else -> {
                            job.received += read
                            if (job.received > HTTP_MAX_RESPONSE_BYTES) {
                                finishTerminal(job, "http_error", "too_large")
                            } else {
                                // Copy only the returned bytes, one code unit per byte, before
                                // taking the publish lock so cancellation never waits for encoding.
                                val event = TrustedWire.write(
                                    mapOf(
                                        "kind" to "http_chunk",
                                        "jobId" to job.id,
                                        "b" to String(buffer, 0, read, Charsets.ISO_8859_1)
                                    )
                                )
                                // Publish under the publish fence: a cancel that
                                // raced this read can never be followed by its
                                // chunk event.
                                synchronized(job.publishLock) {
                                    if (job.terminal.get()) {
                                        runCatching { connection.disconnect() }
                                        return@execute
                                    }
                                    job.readPending = false
                                    enqueueEvent(event)
                                }
                            }
                        }
                    }
                } catch (e: Exception) {
                    val code = if (job.cancelled) "cancelled" else classifyHttpFailure(e)
                    if (!finishTerminal(job, "http_error", code)) {
                        job.connection?.disconnect()
                    }
                }
            }
        } catch (_: RejectedExecutionException) {
            // Bounded backlog refusal: the job's read waiter must learn the
            // truth through a typed terminal event, never hang.
            finishTerminal(job, "http_error", "busy")
        }
    }

    /**
     * Marks a job terminal EXACTLY ONCE (the terminal fence), drops it from
     * the live set, and delivers its terminal event. Returns false when
     * another observer (usually cancel) already won the fence — the caller
     * must then only ensure the socket is down and stay silent.
     */
    private fun finishTerminal(job: HttpJob, kind: String, code: String?): Boolean {
        synchronized(job.publishLock) {
            if (!job.terminal.compareAndSet(false, true)) return false
            job.ended = true
            job.readPending = false
            jobs.remove(job.id)
            // The byte reservation stays held until the open WORKER finishes
            // (finishOpenWorker) — this terminal may fire while the worker
            // closure is still queued holding the body. The socket owner
            // releases through the coalesced disconnect below.
            disconnectAsync(job)
            enqueueEvent(
                TrustedWire.write(
                    if (code == null) {
                        mapOf("kind" to kind, "jobId" to job.id)
                    } else {
                        mapOf("kind" to kind, "jobId" to job.id, "code" to code)
                    }
                ),
                terminal = true
            )
        }
        return true
    }

    /**
     * Aborts one job: disconnect() interrupts a connect, a write or a read in
     * flight (this is also how an authorized Run stop aborts the model HTTP).
     * Cancel wins or joins the terminal fence — the pending read, if any,
     * settles silently through its own raced observer.
     */
    private fun engineHttpCancel(jobId: Long) {
        val job = jobs.remove(jobId) ?: return
        job.cancelled = true
        // Same publish fence as finishTerminal: cancel's terminal event is
        // delivered under the lock, so no headers/chunk publication can
        // follow it and no second terminal can precede it. The disconnect is
        // DEFERRED to the cleanup lane — cancel runs on the JS owner thread
        // inside a facility binding and must never block on socket teardown;
        // the prompt interrupt still comes from the dedicated cleanup thread.
        synchronized(job.publishLock) {
            if (job.terminal.compareAndSet(false, true)) {
                job.ended = true
                job.readPending = false
                // Byte reservation stays with the worker closure; the socket
                // owner releases through the coalesced disconnect.
                disconnectAsync(job)
                enqueueEvent(
                    TrustedWire.write(
                        mapOf("kind" to "http_error", "jobId" to job.id, "code" to "cancelled")
                    ),
                    terminal = true
                )
            } else {
                // A raced failure observer already delivered the terminal
                // event; cancel still makes sure the socket does not linger.
                disconnectAsync(job)
            }
        }
    }

    /** Native-scheduled timers; fires arrive as async events, never inline. */
    private fun engineTimerStart(kind: String, delayMs: Long): Map<String, Any?> {
        if (kind != "timeout" && kind != "interval") return httpError("invalid")
        if (delayMs < 0 || delayMs > Int.MAX_VALUE) return httpError("invalid")
        if (timers.size >= MAX_LIVE_TIMERS) return httpError("busy")
        val id = timerCounter.incrementAndGet()
        // A zero-delay timeout can COMPLETE before timers[id] is assigned; a
        // plain assignment would then leave a stale, already-fired future in
        // the live set forever (and eat the timer admission cap). The holder +
        // fired flags close both orderings; interval zero is clamped to 1ms
        // (scheduleWithFixedDelay rejects a zero period).
        val holder = AtomicReference<ScheduledFuture<*>?>(null)
        val fired = AtomicBoolean(false)
        val fire = Runnable {
            val future = holder.get()
            if (future != null && future.isCancelled) return@Runnable
            if (kind == "timeout") {
                fired.set(true)
                if (future != null) timers.remove(id, future) else timers.remove(id)
            }
            enqueueEvent(TrustedWire.write(mapOf("kind" to "timer", "id" to id)))
        }
        val period = if (kind == "interval") maxOf(delayMs, 1L) else delayMs
        val future = if (kind == "timeout") {
            timerScheduler.schedule(fire, delayMs, TimeUnit.MILLISECONDS)
        } else {
            timerScheduler.scheduleWithFixedDelay(fire, period, period, TimeUnit.MILLISECONDS)
        }
        holder.set(future)
        timers.putIfAbsent(id, future)
        if (kind == "timeout" && fired.get()) timers.remove(id, future)
        return mapOf("id" to id)
    }

    private fun engineTimerClear(id: Long) {
        timers.remove(id)?.cancel(false)
    }

    /** Drains pending async events as one bounded JSON batch ('' when empty). */
    private fun takeAsyncEvents(): String {
        val drained = synchronized(eventLock) {
            if (eventQueue.isEmpty()) return ""
            val batch = StringBuilder("[")
            var chars = 0
            var first = true
            while (eventQueue.isNotEmpty()) {
                val next = eventQueue.first()
                val cost = next.length + 1
                if (!first && chars + cost > MAX_EVENT_BATCH_CHARS) break
                eventQueue.removeFirst()
                eventChars -= next.length
                if (!first) batch.append(',')
                batch.append(next)
                chars += cost
                first = false
            }
            batch.append(']').toString()
        }
        if (drained.isNotEmpty() && drained != "[]") schedulePump()
        return drained
    }

    /**
     * Enqueues one event. NO EVICTION, ever: dropping a queued chunk (or a
     * prior terminal) to make a terminal "fit" would fabricate success for a
     * truncated stream. The admission bounds are sized so this queue can hold
     * every legitimate in-flight event; reaching a bound therefore means the
     * realm has stopped consuming — that state is failed HONESTLY (the lane is
     * aborted, the realm is quarantined and every further invocation is a
     * typed refusal; pending host waiters resolve through the host deadline
     * path, never as success) rather than corrupted by a dropped event.
     */
    private fun enqueueEvent(eventJson: String, terminal: Boolean = false) {
        if (closed || quarantined) return
        val overflow = synchronized(eventLock) {
            val fits = eventQueue.size < MAX_PENDING_EVENTS &&
                eventChars + eventJson.length <= MAX_PENDING_EVENT_CHARS
            if (fits) {
                eventQueue.addLast(eventJson)
                eventChars += eventJson.length
                false
            } else {
                true
            }
        }
        if (overflow) {
            abortAsyncLane()
            return
        }
        schedulePump()
    }

    /**
     * Coalesced pump: one drain-and-evaluate cycle at a time, ALWAYS on the
     * dedicated pump executor — never inline on the caller (a binding that
     * enqueues during an evaluation would otherwise park the JS owner, the
     * timer thread or an HTTP worker on the pump). Leftover events after a
     * batch re-arm the pump.
     */
    private fun schedulePump() {
        if (closed || quarantined) return
        if (!pumpPending.compareAndSet(false, true)) return
        try {
            pumpExecutor.execute { runPumpLoop() }
        } catch (_: Exception) {
            // Executor rejected (teardown racing): the flag reset lets a later
            // event retry when the lane is still alive.
            pumpPending.set(false)
        }
    }

    private fun runPumpLoop() {
        try {
            while (!closed && !quarantined) {
                val hasEvents = synchronized(eventLock) { eventQueue.isNotEmpty() } || deviceExecution?.hasEvents() == true
                if (!hasEvents) break
                try {
                    collectUnderPressure()
                    kotlinx.coroutines.runBlocking {
                        quickJs.evaluate<Any?>(callPumpAsync, "keeco/dispatch")
                    }
                } catch (error: Exception) {
                    val message = error.message.orEmpty()
                    lastAsyncFailureForTest = when {
                        message.contains("out of memory", ignoreCase = true) -> "memory_limit"
                        message.contains("stack overflow", ignoreCase = true) -> "stack_limit"
                        error.javaClass.simpleName.contains("Interrupted") -> "evaluation_interrupted"
                        message.contains("Require the async eval flag") -> "promise_brand"
                        message.startsWith("ReferenceError") -> "javascript_reference_error:" +
                            (Regex("ReferenceError: [\"']?([A-Za-z_$][A-Za-z0-9_$]{0,80})[\"']? is not defined").find(message)?.groupValues?.get(1) ?: "unclassified")
                        message.startsWith("TypeError") -> "javascript_type_error"
                        message.startsWith("InternalError") -> "javascript_internal_error"
                        else -> "async_evaluation_" + error.javaClass.simpleName
                    }
                    // The realm could not consume this batch: delivery FAILED.
                    // Never fabricate completion and never let sockets, timers
                    // and waiters linger on an unrelated future event — fail
                    // the whole async lane honestly and quarantine the realm
                    // (outcome unknown, same policy as a lifecycle deadline).
                    abortAsyncLane()
                    break
                }
            }
        } finally {
            pumpPending.set(false)
        }
        val more = synchronized(eventLock) { eventQueue.isNotEmpty() } || deviceExecution?.hasEvents() == true
        if (more && !closed && !quarantined) schedulePump()
    }

    /**
     * Releases every async resource (sockets, timers, queued events) WITHOUT
     * delivering fabricated terminal events — the realm that would consume
     * them is not consuming. The quarantine gate flips SYNCHRONOUSLY (no new
     * admission, every further evaluation a typed refusal); admitted host
     * waiters learn the failure immediately through the engine's fatal
     * signal, and the blocking release work itself runs coalesced on the
     * dedicated cleanup lane — never on the JS owner thread from a facility
     * callback and never behind blocked HTTP workers.
     */
    private fun abortAsyncLane() {
        if (!closed) quarantined = true
        val failure = lastAsyncFailureForTest?.substringBefore(':') ?: "event_queue_overflow"
        android.util.Log.e("KeeCoTrustedHost", "trusted async lane stopped: $failure")
        // The host learns NOW: admitted waiters resolve as outcome-unknown
        // instead of hanging until their own deadlines, and readiness is
        // revoked. Never fabricated completions.
        signalFatal("the async lane aborted; in-flight call outcomes are unknown")
        // Coalesced release on the DEDICATED cleanup lane — never inline (the
        // aborter can be the JS owner thread inside a facility binding) and
        // never behind the HTTP pool (whose workers may be blocked in the
        // very I/O this must interrupt).
        if (abortReleaseScheduled.compareAndSet(false, true)) {
            val scheduled = scheduleCleanup {
                try {
                    releaseAsyncResources()
                } finally {
                    abortReleaseScheduled.set(false)
                }
            }
            if (!scheduled) {
                // The lane refused even the abort release: the fence never
                // ran. Re-arm the coalescer and record the failure — the
                // realm is quarantined, the host already learned the fatal,
                // and the owner-less retry is close's typed path. Never a
                // silent drop.
                abortReleaseScheduled.set(false)
                cleanupFailed.set(true)
            }
        }
    }

    private val abortReleaseScheduled = AtomicBoolean(false)

    private fun releaseAsyncResources() {
        try {
            for ((_, future) in timers) future.cancel(false)
            timers.clear()
        } catch (_: Exception) {
        }
        // FENCE every live job under its own publish lock: with `ended` set
        // inside the fence, no late worker can publish a connection after
        // this point, and the COALESCED disconnect (a follow-up task on this
        // same lane — never inline from the JS owner) keeps the per-job
        // accounting. Physical ownership is deliberately NOT synthesized
        // here: each worker's own finally (or close's typed task removal)
        // performs the actual release — the abort only fences and
        // interrupts, it never pretends queued/running closures finished.
        try {
            for ((_, job) in jobs) {
                synchronized(job.publishLock) {
                    job.cancelled = true
                    job.ended = true
                    job.terminal.set(true)
                    disconnectAsync(job)
                }
            }
            jobs.clear()
        } catch (_: Exception) {
        }
        synchronized(eventLock) {
            eventQueue.clear()
            eventChars = 0
        }
    }

    private fun evaluateFixed(source: String, filename: String) {
        kotlinx.coroutines.runBlocking {
            quickJs.evaluate<Any?>(source, filename)
        }
    }

    /**
     * Every post-adoption evaluation runs via this gate: the realm must not
     * be quarantined or closed, and the caller must NEVER be the UI thread
     * (quickjs-kt serializes all jobs onto its single JS owner dispatcher
     * internally; runBlocking parks the caller until the job completes
     * there, so a non-UI background caller is correct).
     */
    private fun evaluateCall(source: String): Any? {
        if (closed || quarantined) {
            throw EngineFailure("trusted_already_closed", "the realm is closed or quarantined")
        }
        if (Thread.currentThread().name == "main") {
            throw IllegalStateException("trusted evaluation attempted on the UI thread")
        }
        return kotlinx.coroutines.runBlocking {
            quickJs.evaluate<Any?>(source, "keeco/dispatch")
        }
    }

    /**
     * Lifecycle evaluation with a NATIVE deadline around the whole awaited
     * Promise. On expiry the realm is QUARANTINED and the failure is
     * reported as outcome-unknown — we do not pretend to know whether the
     * JS operation completed.
     */
    private fun evaluateLifecycle(source: String): Any? {
        if (closed || quarantined) {
            throw EngineFailure("trusted_already_closed", "the realm is closed or quarantined")
        }
        if (Thread.currentThread().name == "main") {
            throw IllegalStateException("trusted lifecycle attempted on the UI thread")
        }
        try {
            return kotlinx.coroutines.runBlocking {
                withTimeout(LIFECYCLE_DEADLINE_MS) {
                    val settlement = CompletableDeferred<String?>()
                    check(lifecycleSettlement.compareAndSet(null, settlement))
                    quickJs.evaluate<Any?>(source, "keeco/dispatch")
                    val failure = settlement.await()
                    if (failure != null) throw EngineFailure("trusted_lifecycle_failed", failure)
                    null
                }
            }
        } catch (e: kotlinx.coroutines.TimeoutCancellationException) {
            quarantined = true
            // Outcome unknown for anything admitted: the host resolves its
            // waiters honestly NOW instead of at their own deadlines.
            signalFatal("a lifecycle deadline elapsed; in-flight call outcomes are unknown")
            throw EngineFailure(
                "trusted_lifecycle_deadline",
                "lifecycle deadline elapsed; outcome unknown — realm quarantined"
            )
        } finally {
            lifecycleSettlement.set(null)
        }
    }

    private fun verifyAndAdopt() {
        val abiRaw = evaluateCall("__keecoAbiVersion()") as? String
            ?: throw EngineFailure("trusted_bundle_invalid", "no keecoTrusted global was installed")
        val parsed = TrustedSettlements.parseAbiVersion(abiRaw)
            ?: throw EngineFailure(
                "trusted_abi_incompatible",
                "bundle advertises trusted ABI $abiRaw, host speaks ${HOST_ABI.first}.${HOST_ABI.second}"
            )
        if (parsed.first != HOST_ABI.first || parsed.second > HOST_ABI.second) {
            throw EngineFailure(
                "trusted_abi_incompatible",
                "bundle advertises trusted ABI $abiRaw, host speaks ${HOST_ABI.first}.${HOST_ABI.second}"
            )
        }
        // UTF-8 boundary probes with FIXED texts (byte arrays, per ABI).
        val ascii = parseBytes(evaluateCall("__keecoUtf8('KeeCo')"))
        if (ascii != listOf(75, 101, 101, 67, 111)) {
            throw EngineFailure("trusted_bundle_invalid", "the utf8 probe failed the ASCII check")
        }
        val multibyte = parseBytes(evaluateCall("__keecoUtf8('é中')"))
        if (multibyte != listOf(0xC3, 0xA9, 0xE4, 0xB8, 0xAD)) {
            throw EngineFailure("trusted_bundle_invalid", "the utf8 probe failed the multibyte check")
        }
        // Lone surrogate → U+FFFD (EF BF BD): the TextEncoder contract.
        val lone = parseBytes(evaluateCall("__keecoUtf8('\ud800')"))
        if (lone != listOf(0xEF, 0xBF, 0xBD)) {
            throw EngineFailure(
                "trusted_bundle_invalid",
                "the utf8 probe failed the lone-surrogate check"
            )
        }
        evaluateCall("__keecoInstall()")
        // Whole-engine surface check — fixed probe source, no data.
        val surfaceOk = evaluateCall(
            "var e = __keecoEngine; " +
                "typeof e === 'object' && e !== null && " +
                "typeof e.abi === 'object' && typeof e.abi.major === 'number' && typeof e.abi.minor === 'number' && " +
                "typeof e.state === 'function' && typeof e.initialize === 'function' && " +
                "typeof e.invoke === 'function' && typeof e.cancel === 'function' && " +
                "typeof e.drain === 'function' && typeof e.suspend === 'function' && " +
                "typeof e.resume === 'function' && typeof e.close === 'function'"
        )
        if (surfaceOk != true) {
            throw EngineFailure(
                "trusted_bundle_invalid",
                "the bundle install() did not return a conforming engine"
            )
        }
    }

    private fun parseBytes(raw: Any?): List<Int>? = try {
        TrustedWire.parseOrNull(raw as String) as? List<*>
    } catch (_: Exception) {
        null
    }?.map { ((it as? Long) ?: return null).toInt() }

    // -- engine operations (all serialized on the JS dispatcher) -----------

    /** initialize: the pending payload is the TTL settings object. */
    fun initialize(sessionTtlMs: Long, rememberMeTtlMs: Long) {
        pendingJson.set(
            TrustedWire.write(
                mapOf("sessionTtlMs" to sessionTtlMs, "rememberMeTtlMs" to rememberMeTtlMs)
            )
        )
        evaluateLifecycle(callInitialize)
    }

    /**
     * invoke: fire-and-settle. `payloadJson` is already-parsed-and-rewritten
     * plain JSON of the entry payload; the engine settles through the sink.
     * A synchronous engine refusal throws. The deadline for awaited calls is
     * enforced by the HOST (TrustedHost), which owns waiter abandonment;
     * evaluation itself is bounded by quickjs' evaluation timeout.
     */
    fun invoke(entry: String, payloadJson: String?, callId: String) {
        val payload = if (payloadJson == null) null else TrustedWire.parse(payloadJson)
        pendingJson.set(
            TrustedWire.write(mapOf("entry" to entry, "payload" to payload, "callId" to callId))
        )
        collectUnderPressure()
        evaluateCall(callInvoke)
    }

    fun cancel(callId: String): String {
        pendingJson.set(TrustedWire.write(mapOf("callId" to callId)))
        return evaluateCall(callCancel) as? String ?: ""
    }

    fun state(): String = evaluateCall(callState) as? String ?: "unknown"

    /** Drain has settled everything it can; a deadline here is quarantining. */
    fun drain() {
        evaluateLifecycle(callDrain)
    }

    fun suspendEngine() {
        evaluateLifecycle(callSuspend)
    }

    fun enterDeviceWindow() { evaluateLifecycle("__keecoLifecycle('device-window-enter')") }
    fun leaveDeviceWindow() { evaluateLifecycle("__keecoLifecycle('device-window-leave')") }

    fun resumeEngine() {
        evaluateLifecycle(callResume)
    }

    /** Whether the AWAITED JS close already ran to completion. */
    private val jsCloseCompleted = AtomicBoolean(false)

    /**
     * close: IDEMPOTENT gate first (a repeated close must never evaluate
     * disposed JS), then the engine close (awaited, deadline-bounded, run at
     * most ONCE even across retries), then the NATIVE release — which must
     * ACTUALLY drain before any success is claimed. A cleanup drain timeout
     * is a TYPED failure (`trusted_close_unknown`): ownership and the queued
     * work stay retained for the retry, `closed` flips only after ALL
     * native owners — the async facilities AND the raw binding — are
     * actually released, and the retry skips the already-completed JS close
     * instead of returning immediately over unfinished native work. Throws
     * on JS failure (retry stays possible) or on that typed unknown.
     */
    fun closeEngine() {
        if (closed) return
        if (quarantined) {
            // A quarantined realm refuses EVERY evaluation, so the JS close
            // can never run — an endless retry would leak the realm AND its
            // raw binding. The honest path is the NATIVE teardown: release
            // the async facilities (truthfully — a drain timeout is a typed
            // unknown and the close stays retryable), then the raw binding.
            if (!cancelAsyncFacilities()) {
                throw EngineFailure(
                    "trusted_close_unknown",
                    "native cleanup did not drain (${drainState()}); " +
                        "the close outcome is unknown — retry"
                )
            }
            if (!rawBinding.isClosed) {
                rawBinding.close()
            }
            // Success means released: every native owner is gone NOW, so a
            // rawBinding failure above leaves `closed` false and the retry
            // converges on the binding instead of returning immediately.
            closed = true
            return
        }
        if (!jsCloseCompleted.get()) {
            evaluateLifecycle(callClose)
            // Marked only AFTER the awaited JS close actually completed — a
            // deadline or failure here leaves it unset, so no retry can
            // pretend failed JS work completed.
            jsCloseCompleted.set(true)
        }
        // The realm is closed: its async facilities stop HERE (the JS close
        // already disposed the realm-standard handles; this is the native
        // mirror for anything still in flight). The drain is TRUTHFUL — no
        // fabricated closed-success over queued disconnects.
        if (!cancelAsyncFacilities()) {
            throw EngineFailure(
                "trusted_close_unknown",
                "native cleanup did not drain (${drainState()}); " +
                    "the close outcome is unknown — retry"
            )
        }
        if (!rawBinding.isClosed) {
            // Honest native-owned release: the JS close completed but the raw
            // binding is still open (never taken over, or an internal path
            // skipped it). Close it now; failure propagates BEFORE `closed`
            // flips, so a retry stays possible and success can never hide
            // the open handle.
            rawBinding.close()
        }
        closed = true
    }

    /**
     * Timer cancellation, live-job abort (disconnect interrupts sockets in
     * flight), event-queue drain (nothing may pump into a closed realm) and
     * executor release. Returns whether the async lane was ACTUALLY released:
     * success requires the accounted cleanup lane to be empty AND every
     * physical owner ([ownedJobs]) to be gone — running workers finished,
     * queued open tasks either drained or TYPED-removed with their ownership
     * truthfully released. `false` means the outcome is unknown: the cleanup
     * executor and every remaining ownership stay retained so a close retry
     * converges on the same accounting. Teardown is idempotent for the
     * close/shutdown double call.
     */
    private fun cancelAsyncFacilities(): Boolean {
        if (ac.cn.tlaic.keeco.KeecoDeviceSettings.privileged === deviceExecution) ac.cn.tlaic.keeco.KeecoDeviceSettings.privileged = null
        deviceExecution?.close()
        device.call("close", "{}")
        peerTls?.close(); peerTls = null
        sockets?.close(); sockets = null
        privateFiles?.close(); privateFiles = null
        // A fresh close attempt starts with a clean failure slate: a failed
        // disconnect re-arms its per-job CAS, so this attempt genuinely
        // retries it rather than inheriting the previous attempt's verdict.
        cleanupFailed.set(false)
        try {
            for ((_, future) in timers) future.cancel(false)
            timers.clear()
        } catch (_: Exception) {
        }
        // Stop the lanes FIRST so no further work can be scheduled onto
        // them; the CLEANUP lane deliberately stays alive below (it owns the
        // release this close must actually observe).
        try {
            timerScheduler.shutdownNow()
        } catch (_: Exception) {
        }
        try {
            pumpExecutor.shutdownNow()
        } catch (_: Exception) {
        }
        val discarded = try {
            httpExecutor.shutdownNow()
        } catch (_: Exception) {
            emptyList()
        }
        // TYPED task removal: shutdownNow DISCARDS never-started queued
        // tasks, so their finally blocks would never run and their jobs
        // would stay physically owned forever. The removal itself drops the
        // queue's body reference — releasing each discarded task's ownership
        // HERE is the actual release, not a synthesis. Read tasks hold no
        // ownership and are ignored.
        for (task in discarded) {
            val open = task as? OpenWork ?: continue
            val job = open.job
            synchronized(job.publishLock) {
                job.cancelled = true
                job.ended = true
                job.terminal.set(true)
                if (job.connection == null) job.disconnectDone.set(true)
                job.workerDone.set(true)
                maybeReleaseOwnership(job)
                releaseRequestBudget(job)
            }
            jobs.remove(job.id)
        }
        try {
            // Abort every STILL-owned job under its own publish fence: the
            // flag set and the deferred (coalesced) disconnect are coherent
            // with any concurrent connection publication, so a worker racing
            // this loop can neither create an unowned socket nor miss its
            // disconnect. Their workers release ownership through their own
            // finally as they actually finish.
            for ((_, job) in ownedJobs) {
                synchronized(job.publishLock) {
                    job.cancelled = true
                    job.ended = true
                    job.terminal.set(true)
                    disconnectAsync(job)
                }
            }
            jobs.clear()
        } catch (_: Exception) {
        }
        synchronized(eventLock) {
            eventQueue.clear()
            eventChars = 0
        }
        // Truthful success gate: the accounted cleanup lane must be empty,
        // every PHYSICAL owner must be gone (running open workers that have
        // not finished keep their jobs owned), AND the HTTP pool must have
        // actually TERMINATED — read workers are deliberately untracked by
        // ownership (they hold no body reservation), so an empty ownedJobs
        // map alone is not proof all I/O work ended; a blocked read can
        // still occupy the pool. The disconnects above unblock it, and if
        // they genuinely cannot, this gate times out into the SAME typed
        // unknown/retry path instead of claiming release.
        val drainDeadline =
            System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(CLEANUP_DRAIN_TIMEOUT_MS)
        while (pendingCleanups.get() > 0 ||
            ownedJobs.isNotEmpty() ||
            !httpExecutor.isTerminated ||
            deviceExecution?.isReleased() == false
        ) {
            if (cleanupFailed.get() || System.nanoTime() >= drainDeadline) return false
            try {
                Thread.sleep(20)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                return false
            }
        }
        try {
            cleanupExecutor.shutdown()
        } catch (_: Exception) {
        }
        return true
    }

    /** Whether a lifecycle deadline has quarantined this realm. */
    val isQuarantined: Boolean get() = quarantined

    /** Terminal realm teardown — only after closeEngine succeeded or adoption failed. */
    fun shutdownRealm() {
        closed = true
        // Phase 5d facilities go down with the realm (see cancelAsyncFacilities).
        // This is the DISCARD path (quickJs is closed immediately below), so
        // a leftover drain verdict is logged-state-only here — every owner
        // had to be released by the successful close that precedes it.
        val drained = cancelAsyncFacilities()
        if (!drained) {
            cleanupFailed.set(true)
        }
        try {
            quickJs.close()
        } catch (_: Exception) {
            // Realm teardown is best-effort once we are discarding it.
        }
        (jsDispatcher as? kotlinx.coroutines.ExecutorCoroutineDispatcher)?.close()
    }
}
