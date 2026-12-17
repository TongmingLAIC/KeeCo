package ac.cn.tlaic.keeco.trusted

import android.content.Context
import android.util.Log
import org.json.JSONObject
import java.io.DataInputStream
import java.io.File
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * Process-singleton owner of ONE trusted host and its ASYNCHRONOUS
 * lifecycle coordinator (phase 4).
 *
 * The APPLICATION is the process owner of the engine, not any activity.
 * Every lifecycle entry point ([requestStart], [requestPause],
 * [requestResume], [requestFinish]) is fire-and-forget: it enqueues onto a
 * SINGLE serialized lifecycle executor, so startup/resume/pause converge in
 * submission order without any UI-thread blocking (no .get() on the main
 * thread, ever). Typed failures are logged (code only — never payload
 * data) and recorded in the truthful [currentReadiness]; nothing reports
 * silent success.
 *
 * Convergence contract:
 *  - app start bootstraps (getOrCreate → initialize → owner.bootstrap)
 *    and records READY/FAILED;
 *  - pause suspends admission immediately (queued after in-flight work);
 *  - resume resumes the engine, REVALIDATES the account (owner.current)
 *    and, if the session is not live, re-bootstraps — an early-background
 *    startup or a finish/relaunch in the SAME process converges to the
 *    actual state without a process restart;
 *  - finish KEEPS the host (suspended) — the next launch resumes and
 *    revalidates it, preserving the existing authority. The persisted
 *    identity is the bundle's own SQLite file, so a fresh process
 *    bootstraps the SAME default account.
 *
 * Failure honesty:
 *  - if engine adoption fails, the raw binding is closed; if THAT close
 *    fails the binding is RETAINED as an orphan for explicit close-retry
 *    on the next getOrCreate (a typed refusal if it keeps failing) — the
 *    registry is never wedged silently;
 *  - if a host's close ever failed, the claim is retained as an orphan
 *    host and getOrCreate retries that close BEFORE opening a fresh host;
 *  - releasing the claim clears readiness back to NOT_READY.
 *
 * There is deliberately NO test reset hook in production code: dropping a
 * live database handle would falsify the exclusivity contract.
 */
object TrustedHostHolder {

    private const val TAG = "KeeCoTrustedHost"

    class HolderException(code: String, detail: String) : Exception("$code: $detail")

    /** Readiness of the one trusted host, truthful at every transition. */
    enum class Readiness { NOT_READY, READY, FAILED }

    private class HeldHost(
        val host: TrustedHost,
        val keystore: KeecoKeystore
    )

    private val lock = ReentrantLock()
    private val held = AtomicReference<HeldHost?>(null)

    /** A host whose close failed and whose resources are not yet released. */
    private val orphanHost = AtomicReference<HeldHost?>(null)

    /** Raw bindings whose close failed during a failed adoption. */
    private val orphanBindings = ConcurrentHashMap.newKeySet<KeecoSqliteBinding>()

    /**
     * The narrow lifecycle coordinator: ONE serialized executor so app
     * start / pause / resume / finish land in submission order and can
     * never race each other. All blocking waits happen on this thread (or
     * the host's own queue), never the UI thread.
     */
    private val lifecycleExecutor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "keeco-trusted-lifecycle").apply { isDaemon = true }
    }

    /**
     * Immutable readiness snapshot: (epoch, state, detail) swapped with a
     * single CAS, so the generation check and the write are ONE atomic step
     * (a check-then-write pair would let an old publish interleave between
     * a new transition's epoch bump and its NOT_READY demotion).
     */
    private class ReadinessSnapshot(
        val epoch: Long,
        val state: Readiness,
        val detail: String?,
        val mayRecoverInForeground: Boolean = false
    )

    private val readinessRef =
        java.util.concurrent.atomic.AtomicReference(
            ReadinessSnapshot(0, Readiness.NOT_READY, null)
        )

    /** Canonical app-private database path (host-chosen, never caller-chosen). */
    fun databaseFile(context: Context): File =
        File(context.applicationContext.filesDir, "trusted/keeco-identity.sqlite")

    fun currentReadiness(): Readiness = readinessRef.get().state

    fun currentReadinessDetail(): String? = readinessRef.get().detail

    /**
     * Invokes one trusted ENGINE entry on the live held host (phase 5a: the
     * account request operations of the native bridge). Creates nothing: a
     * host that is not currently held (or whose close has started) answers
     * null, and the caller reports an honest typed unavailability — the
     * bridge must never bootstrap its own engine instance or block the UI
     * thread on lifecycle convergence. The payload is the ALREADY-VALIDATED
     * bridge payload as plain JSON; the settlement carries only bounded
     * plain-JSON results and fixed failure codes.
     */
    /** Captures one existing realm; cleanup never follows a later replacement. */
    fun captureInvoker(): ((String, String?) -> CompletableFuture<TrustedSettlements.Settlement>?)? {
        val owner = held.get()?.host ?: return null
        if (owner.isCloseStarted) return null
        return { entry, payload ->
            if (owner.isCloseStarted) null else try {
                when (entry) {
                    "model.check", "model.provider.discover", "plugin.packages.list", "plugin.installations.list" ->
                        owner.invoke(entry, payload, 35_000L)
                    "account.resources" -> owner.invoke(entry, payload, 130_000L)
                    "peer.command" -> {
                        val command = JSONObject(payload ?: "{}")
                        val input = command.optJSONObject("input")
                        val sendsInput = command.optString("action") == "sessions-request" &&
                            input?.optString("method") == "POST" &&
                            input.optString("path") == "/api/v1/session-inputs" &&
                            !input.optJSONObject("body")?.optString("submissionToken").isNullOrEmpty()
                        if (sendsInput) owner.invoke(entry, payload, 130_000L) else owner.invoke(entry, payload)
                    }
                    else -> owner.invoke(entry, payload)
                }
            } catch (_: Exception) { null }
        }
    }

    fun invokeIfHeld(
        entry: String,
        payloadJson: String?
    ): CompletableFuture<TrustedSettlements.Settlement>? {
        val current = held.get() ?: return null
        if (current.host.isCloseStarted) return null
        return try {
            current.host.invoke(entry, payloadJson)
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Readiness contract: READY means the LATEST lifecycle transition has
     * revalidated a real account. Every request atomically bumps the epoch
     * AND demotes to NOT_READY in one CAS, so no stale READY can survive a
     * pending pause/resume/start/finish; an older queued operation may
     * never publish readiness after a newer transition was requested —
     * [publish] swaps only while the epoch still matches.
     */
    private fun beginTransition(mayRecoverInForeground: Boolean = false): Long {
        while (true) {
            val current = readinessRef.get()
            val next = ReadinessSnapshot(current.epoch + 1, Readiness.NOT_READY, null, mayRecoverInForeground)
            if (readinessRef.compareAndSet(current, next)) return next.epoch
        }
    }

    /** Publishes [state] iff the snapshot epoch is still [gen]. */
    private fun publish(gen: Long, state: Readiness, detail: String?) {
        while (true) {
            val current = readinessRef.get()
            if (current.epoch != gen) return // a newer transition owns readiness now
            if (readinessRef.compareAndSet(
                    current,
                    ReadinessSnapshot(gen, state, detail, current.mayRecoverInForeground)
                )
            ) {
                return
            }
        }
    }

    private fun markReady(gen: Long) {
        publish(gen, Readiness.READY, null)
    }

    private fun markFailed(detail: String, gen: Long) {
        publish(gen, Readiness.FAILED, detail.take(256))
    }

    // -- asynchronous lifecycle entry points (UI-safe, @JvmStatic) --------

    /** Bootstrap the process-owned host off the UI thread. */
    @JvmStatic
    fun requestStart(context: Context) {
        val app = context.applicationContext
        val gen = beginTransition()
        lifecycleExecutor.execute { runBootstrap(app, gen) }
    }

    /**
     * UI went to the background. The admission gate closes IMMEDIATELY on
     * the caller thread (the native suspended flag is synchronous and
     * non-blocking) and readiness demotes to NOT_READY at once — no caller
     * can slip through on a stale READY while the engine work drains. The
     * real suspend is awaited on the coordinator thread; typed failures are
     * logged (no payload data), never silent success.
     */
    @JvmStatic
    fun requestPause() {
        val gen = beginTransition()
        val current = held.get()
        val future = if (current != null && !current.host.isCloseStarted) {
            try {
                if (KeecoDeviceExecutionWindow.active()) current.host.enterDeviceWindow()
                else current.host.suspendHost() // immediate gate + queued engine suspend
            } catch (e: Exception) {
                Log.e(TAG, "trusted suspend submit failed: ${typed(e)}")
                null
            }
        } else {
            null
        }
        lifecycleExecutor.execute {
            try {
                // A cold start can publish the host after the UI has already stopped.
                val late = if (current == null && readinessRef.get().epoch == gen) held.get()?.host else null
                (future ?: late?.suspendHost())?.get(60, TimeUnit.SECONDS)
            } catch (e: Exception) {
                Log.e(TAG, "trusted suspend failed: ${typed(e)}")
                KeecoDeviceExecutionWindow.stop()
            }
        }
    }

    /**
     * UI came to the foreground: resume + revalidate (and re-bootstrap if
     * the session is not live). Converges from any prior state; READY is
     * published only by THIS generation after a real account revalidation.
     */
    @JvmStatic
    fun requestResume(context: Context) {
        val app = context.applicationContext
        val gen = beginTransition(mayRecoverInForeground = true)
        lifecycleExecutor.execute { runResume(app, gen) }
    }

    /**
     * Activity finishing: the PROCESS keeps the host, suspended — the next
     * launch resumes and revalidates it. Authority and persisted identity
     * are preserved; nothing destructive happens here.
     */
    @JvmStatic
    fun requestFinish(context: Context) {
        requestPause()
    }

    // -- coordinator internals (lifecycle thread only) ---------------------

    /**
     * The engine's ACTUAL serialized lifecycle state, read through the
     * engine's own `state()` (never a coordinator guess):
     * "constructed" | "ready" | "suspended" | "closed" | "closing" |
     * "close_failed" — plus "unevaluable" when the realm cannot even be
     * evaluated (treated as terminal, i.e. close-retry territory).
     *
     * The read goes through the HOST's serialized queue (never a direct
     * engine eval): the dispatch script consumes the pending-value slot for
     * EVERY method, so a direct eval here could eat a queued invoke's
     * payload. Bounded wait on the lifecycle thread only — never the UI
     * thread, and the host queue never waits on this coordinator.
     */
    private fun engineState(host: TrustedHost): String = try {
        host.engineState().get(60, TimeUnit.SECONDS)
    } catch (_: Exception) {
        "unevaluable"
    }

    private fun runBootstrap(appContext: Context, gen: Long) {
        if (readinessRef.get().epoch != gen) return
        // An existing live host converges based on its ACTUAL engine state —
        // no invalid transitions (e.g. resuming an engine that is ready).
        val existing = held.get()
        if (existing != null && !existing.host.isCloseStarted) {
            when (engineState(existing.host)) {
                "ready" -> {
                    if (existing.host.isDeviceWindow) resumeThenSettle(existing.host, gen)
                    else settleReadiness(existing.host, gen)
                    return
                }
                "suspended" -> {
                    resumeThenSettle(existing.host, gen)
                    return
                }
                "constructed" -> {
                    // Genuinely new engine: initialize strictly — a failure
                    // is PRESERVED (markFailed), never swallowed as "not
                    // fresh".
                    try {
                        existing.host.initialize().get(60, TimeUnit.SECONDS)
                    } catch (e: Exception) {
                        markFailed(typed(e), gen)
                        Log.e(TAG, "trusted initialize failed: ${typed(e)}")
                        return
                    }
                    settleReadiness(existing.host, gen)
                    return
                }
                else -> {
                    // closed / closing / close_failed / unevaluable: close
                    // truthfully, then fall through to a fresh host. A
                    // failed close retains the orphan for retry.
                    try {
                        existing.host.close().get(60, TimeUnit.SECONDS)
                    } catch (e: Exception) {
                        orphanHost.compareAndSet(null, existing)
                        markFailed(typed(e), gen)
                        Log.e(TAG, "trusted close retry failed: ${typed(e)}")
                        return
                    }
                    held.compareAndSet(existing, null)
                    publish(gen, Readiness.NOT_READY, null)
                }
            }
        }
        val handle = try {
            getOrCreate(appContext)
        } catch (e: Exception) {
            markFailed(typed(e), gen)
            Log.e(TAG, "trusted host open failed: ${typed(e)}")
            return
        }
        try {
            handle.initialize().get(60, TimeUnit.SECONDS)
            settleReadiness(handle.host, gen)
        } catch (e: Exception) {
            markFailed(typed(e), gen)
            Log.e(TAG, "trusted bootstrap failed: ${typed(e)}")
        }
    }

    private fun runResume(appContext: Context, gen: Long) {
        if (readinessRef.get().epoch != gen) return
        val current = held.get()
        if (current == null || current.host.isCloseStarted) {
            runBootstrap(appContext, gen)
            return
        }
        when (engineState(current.host)) {
            "suspended" -> resumeThenSettle(current.host, gen)
            "ready" -> if (current.host.isDeviceWindow) resumeThenSettle(current.host, gen) else settleReadiness(current.host, gen)
            "constructed" -> runBootstrap(appContext, gen)
            else -> runBootstrap(appContext, gen) // terminal states converge via close+fresh
        }
    }

    private fun resumeThenSettle(host: TrustedHost, gen: Long) {
        try {
            host.resumeHost { readinessRef.get().epoch == gen }.get(60, TimeUnit.SECONDS)
        } catch (e: Exception) {
            markFailed(typed(e), gen)
            Log.e(TAG, "trusted resume failed: ${typed(e)}")
            return
        }
        settleReadiness(host, gen)
    }

    /**
     * Converge readiness to the ACTUAL account state. `owner.current`
     * answering ok with result NULL means NO live session yet — that must
     * NOT be READY. Only a sanitized NON-NULL ownerId counts; a missing
     * session bootstraps the default account (the same authority on every
     * later revalidation). Failures stay typed; no silent success.
     */
    private fun settleReadiness(host: TrustedHost, gen: Long) {
        if (readinessRef.get().epoch != gen) return
        val current = host.invoke("owner.current", "null").get(60, TimeUnit.SECONDS)
        if (current.ok && ownerId(current.result) != null) {
            markReady(gen)
            return
        }
        if (readinessRef.get().epoch != gen) return
        val boot = host.invoke("owner.bootstrap", "null").get(60, TimeUnit.SECONDS)
        val id = if (boot.ok) ownerId(boot.result) else null
        if (id != null) {
            markReady(gen)
        } else {
            val detail = boot.failureCode ?: "trusted_entry_failed"
            markFailed(detail, gen)
            Log.e(TAG, "trusted local owner bootstrap refused: $detail")
        }
    }

    /** Non-null non-empty ownerId from a sanitized settlement result. */
    private fun ownerId(result: Any?): String? {
        val view = result as? Map<*, *> ?: return null
        if (view["kind"] != "local-owner") return null
        val scope = view["scope"] as? Map<*, *> ?: return null
        if (scope["status"] != "active" || (scope["userId"] as? String).isNullOrEmpty() || (scope["tenantId"] as? String).isNullOrEmpty()) return null
        if ((view["deviceId"] as? String).isNullOrEmpty()) return null
        val id = view["ownerId"] as? String
        return if (id.isNullOrEmpty()) null else id
    }

    private fun typed(e: Throwable): String =
        (e as? TrustedQuickJsEngine.EngineFailure)?.code
            ?: (e as? HolderException)?.message
                ?.substringBefore(':') // just the code
            ?: (e.message ?: e.javaClass.simpleName)

    // -- singleton claim management -----------------------------------------

    /**
     * Returns the live host, creating it on first use. Thread-safe; a
     * creation failure is typed and leaves nothing half-held (except
     * honestly-retained orphans for explicit retry).
     */
    fun getOrCreate(context: Context): HeldHandle {
        val existing = held.get()
        if (existing != null && !existing.host.isCloseStarted) {
            return HeldHandle(existing.host, existing.keystore)
        }
        return lock.withLock {
            held.get()?.let {
                if (!it.host.isCloseStarted) return HeldHandle(it.host, it.keystore)
            }
            // A previous close failed: its resources are still open. Retry
            // that close FIRST; never stack a second engine on the orphan.
            orphanHost.get()?.let { stuck ->
                try {
                    stuck.host.close().get(60, TimeUnit.SECONDS)
                } catch (e: Exception) {
                    throw HolderException(
                        "trusted_close_retry_failed",
                        "a previous host failed to release its resources: ${typed(e)}"
                    )
                }
                orphanHost.compareAndSet(stuck, null)
            }
            // Raw bindings orphaned by failed adoptions: same retry contract.
            for (binding in orphanBindings) {
                try {
                    binding.close()
                    orphanBindings.remove(binding)
                } catch (e: Exception) {
                    throw HolderException(
                        "trusted_close_retry_failed",
                        "an orphaned raw binding cannot be released: ${typed(e)}"
                    )
                }
            }
            val appContext = context.applicationContext
            val bundle = readAsset(appContext, "keeco/trusted-identity.js")
            val dispatch = readAsset(appContext, "keeco/trusted-dispatch.js")
            val sink = AtomicReference<((String, String) -> Unit)?>()
            val rawBinding = try {
                KeecoSqliteBinding.open(databaseFile(appContext))
            } catch (e: KeecoSqliteBinding.BindingFailure) {
                throw HolderException(e.code, e.message ?: "open failed")
            }
            // The keystore must exist before the engine so the secrets
            // facility (provider-key seal/open) is bound at adoption time.
            val keystore = KeecoKeystore.open(appContext)
            val secretBox = KeecoSecretBox(keystore)
            val engine = try {
                // BEFORE the engine exists no secrets face has run this boot,
                // so nothing here can have minted or sealed yet: this is the
                // one point where PRE-EXISTING database envelopes (sealed
                // before the evidence record existed) can be detected through
                // the same exclusive binding the engine is about to adopt.
                // Census/evidence failures abort host creation typed (fail
                // closed — an unreadable answer is never "no evidence"); the
                // note routes the finding into the keystore's existing
                // provisioning gate: intact legacy key preserved and usable,
                // missing key the typed INVALIDATED loss, never a fresh
                // mint over silently orphaned ciphertext.
                if (KeecoLegacyEnvelopeCensus.survey(rawBinding)) {
                    keystore.notePreexistingEnvelopeEvidence()
                }
                TrustedQuickJsEngine.create(bundle, dispatch, rawBinding, secretBox, appContext) { callId, json ->
                    sink.get()?.invoke(callId, json)
                }
            } catch (e: Exception) {
                // Adoption failed: the raw binding is native-owned here —
                // release it honestly. If THAT fails, RETAIN the binding as
                // an orphan (typed, retryable next time) instead of
                // swallowing the failure and wedging the registry.
                try {
                    rawBinding.close()
                } catch (closeFailure: Exception) {
                    orphanBindings.add(rawBinding)
                    throw HolderException(
                        "trusted_raw_release_failed",
                        "adoption failed and the raw binding stays orphaned: " +
                            "${typed(e)} / ${typed(closeFailure)}"
                    )
                }
                throw HolderException(
                    (e as? TrustedQuickJsEngine.EngineFailure)?.code
                        ?: (e as? KeecoLegacyEnvelopeCensus.CensusFailure)?.code
                        ?: (e as? KeecoKeystore.KeystoreFailure)?.let { "trusted_evidence_${it.kind}" }
                        ?: "trusted_host_invalid",
                    e.message ?: "engine adoption failed"
                )
            }
            val host = TrustedHost.adopt(engine)
            // A realm quarantine (async-lane abort, lifecycle deadline)
            // revokes readiness IMMEDIATELY and truthfully: the epoch bump
            // demotes to NOT_READY atomically, then FAILED is published by
            // the SAME generation — no stale READY can survive a fatal host.
            host.fatalHandler = { recoverAfterFatal(appContext, host) }
            sink.set { callId, json -> host.onRawSettlement(callId, json) }
            val newHeld = HeldHost(host, keystore)
            held.set(newHeld)
            HeldHandle(host, keystore)
        }
    }

    private fun recoverAfterFatal(app: Context, host: TrustedHost) {
        while (held.get()?.host === host && !host.isCloseStarted) {
            val current = readinessRef.get()
            // Consume at most one restart per foreground visit. The failed
            // calls keep their original, outcome-unknown settlements.
            val failed = ReadinessSnapshot(current.epoch + 1, Readiness.FAILED, "trusted_engine_fatal")
            if (!readinessRef.compareAndSet(current, failed)) continue
            Log.e(TAG, "trusted engine fatal: readiness revoked")
            if (current.mayRecoverInForeground) lifecycleExecutor.execute {
                if (readinessRef.get().epoch == failed.epoch && held.get()?.host === host) {
                    // Bootstrap closes and drains the old realm before opening
                    // the same owner database. A newer pause supersedes this epoch.
                    runBootstrap(app, failed.epoch)
                }
            }
            return
        }
    }

    /**
     * Truthful release of the whole host (app exit path only). Closes the
     * engine on the serialized queue, stops its executors on success, drops
     * the singleton claim AND clears readiness — never a stale READY.
     * A failed close retains the claim as an orphan host (retryable via
     * getOrCreate) and keeps readiness truthful.
     */
    fun release(context: Context): CompletableFuture<Unit> {
        val current = held.get()
            ?: return CompletableFuture.completedFuture(Unit)
        val released = CompletableFuture<Unit>()
        current.host.close().whenComplete { _, failure ->
            if (failure != null) {
                orphanHost.compareAndSet(null, current)
                released.completeExceptionally(failure)
            } else {
                orphanHost.compareAndSet(current, null)
                held.compareAndSet(current, null)
                beginTransition() // drop any stale READY atomically
                released.complete(Unit)
            }
        }
        return released
    }

    fun isHeld(): Boolean {
        val current = held.get() ?: return false
        return !current.host.isCloseStarted
    }

    private fun readAsset(context: Context, path: String): String =
        DataInputStream(context.assets.open(path)).use { input ->
            // AssetInputStream reports the exact remaining asset length.
            val bytes = ByteArray(input.available())
            input.readFully(bytes)
            check(input.read() == -1) { "trusted asset length mismatch" }
            String(bytes, Charsets.UTF_8)
        }
}

/** A live handle: the serialized host plus the platform keystore. */
class HeldHandle(
    val host: TrustedHost,
    val keystore: KeecoKeystore
) {
    /**
     * Initializes the trusted engine — on the host's serialized queue, so it
     * can never interleave with a queued invoke or lifecycle op.
     */
    fun initialize(): CompletableFuture<Unit> = host.initialize()
}
