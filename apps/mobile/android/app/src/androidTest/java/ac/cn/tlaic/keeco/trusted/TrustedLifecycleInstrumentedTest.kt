package ac.cn.tlaic.keeco.trusted

import ac.cn.tlaic.keeco.MainActivity
import android.content.Context
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.TimeUnit

/**
 * Instrumented lifecycle evidence against the REAL process-singleton
 * trusted host.
 *
 * ISOLATION — these tests drive the app's REAL production database
 * (bootstrap/current are the bundle's own production entries; there is
 * deliberately no reset hook in the release product). They are meant for
 * the supervisor's DEDICATED, EMPTY emulator only, cleared/uninstalled at
 * acceptance — never run them on a personal daily device, and do not treat
 * the bootstrap writes as non-destructive: on a real device they would
 * create/advance the user's actual local identity database.
 */
@RunWith(AndroidJUnit4::class)
class TrustedLifecycleInstrumentedTest {

    private val UUID_V7 = Regex(
        "^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
    )

    private fun context(): Context = ApplicationProvider.getApplicationContext()

    /** Bounded poll for the readiness to converge (never a blind sleep). */
    private fun awaitReady(timeoutMs: Long = 90_000): TrustedHostHolder.Readiness {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            when (TrustedHostHolder.currentReadiness()) {
                TrustedHostHolder.Readiness.READY -> return TrustedHostHolder.Readiness.READY
                // FAILED is also a converged state — let callers assert.
                TrustedHostHolder.Readiness.FAILED -> return TrustedHostHolder.Readiness.FAILED
                TrustedHostHolder.Readiness.NOT_READY -> Unit
            }
            Thread.sleep(200)
        }
        return TrustedHostHolder.currentReadiness()
    }

    /**
     * The live default account id through the REAL engine (null payload:
     * owner.current refuses any payload). Assumes READY; the id must be
     * a real non-null UUIDv7 — readiness can never be built on a null
     * account.
     */
    private fun currentAccountId(): String {
        val handle = TrustedHostHolder.getOrCreate(context())
        val settlement = handle.host.invoke("owner.current", "null")
            .get(60, TimeUnit.SECONDS)
        assertTrue(
            "owner.current failed: ${settlement.failureCode} ${settlement.failureDetail}",
            settlement.ok
        )
        val id = (settlement.result as? Map<*, *>)?.get("accountId") as? String
        val accountId = checkNotNull(id) {
            "owner.current returned no account id"
        }
        assertTrue("account id is not a UUIDv7: $accountId", UUID_V7.matches(accountId))
        return accountId
    }

    @Test
    fun foregroundReopensOneQuarantinedHostAndPreservesOwner() {
        ActivityScenario.launch(MainActivity::class.java).use {
            assertEquals(TrustedHostHolder.Readiness.READY, awaitReady())
            val owner = currentAccountId()
            val first = TrustedHostHolder.getOrCreate(context()).host
            // Exercise the same quarantine path as a failed async evaluation,
            // without exposing a fault-injection hook in the shipped bridge.
            val abortLane = TrustedQuickJsEngine::class.java.getDeclaredMethod("abortAsyncLane")
            abortLane.isAccessible = true
            abortLane.invoke(first.engine)
            val deadline = android.os.SystemClock.elapsedRealtime() + 60000
            while (TrustedHostHolder.currentReadiness() != TrustedHostHolder.Readiness.READY &&
                android.os.SystemClock.elapsedRealtime() < deadline) Thread.sleep(50)
            assertEquals(TrustedHostHolder.Readiness.READY, TrustedHostHolder.currentReadiness())
            assertEquals(owner, currentAccountId())
            val second = TrustedHostHolder.getOrCreate(context()).host
            assertTrue(second !== first && first.isCloseStarted)
            abortLane.invoke(second.engine)
            assertEquals(TrustedHostHolder.Readiness.FAILED, TrustedHostHolder.currentReadiness())
            assertTrue(TrustedHostHolder.getOrCreate(context()).host === second)
        }
    }

    @Test
    fun startupConvergesToReadyWithoutBlockingTheUi() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            scenario.onActivity { }
            assertEquals(
                TrustedHostHolder.Readiness.READY,
                awaitReady()
            )
            assertTrue(TrustedHostHolder.isHeld())
            // A real READY implies a real non-null account.
            currentAccountId()

            // The async entry points must return to the caller essentially
            // immediately — all waiting happens on the coordinator thread.
            val pauseReturn = measure { TrustedHostHolder.requestPause() }
            val resumeReturn = measure { TrustedHostHolder.requestResume(context()) }
            assertTrue("requestPause blocked the caller ${pauseReturn}ms", pauseReturn < 500)
            assertTrue("requestResume blocked the caller ${resumeReturn}ms", resumeReturn < 500)
            // And the host converges back to READY after the pause/resume —
            // a repeated suspend/resume cycle must not hit invalid
            // transitions (e.g. resuming an already-ready engine).
            assertEquals(TrustedHostHolder.Readiness.READY, awaitReady())
        }
    }

    @Test
    fun activityRecreationKeepsTheSameHostAndReadiness() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            assertEquals(TrustedHostHolder.Readiness.READY, awaitReady())
            scenario.recreate()
            assertEquals(TrustedHostHolder.Readiness.READY, awaitReady())
            assertTrue(TrustedHostHolder.isHeld())
            // The engine still answers identity reads after recreation.
            currentAccountId()
        }
    }

    @Test
    fun backgroundForegroundSuspendResumeConverges() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            assertEquals(TrustedHostHolder.Readiness.READY, awaitReady())
            val before = currentAccountId()
            // Real lifecycle-state transitions (the supported API): CREATED
            // pauses the activity (→ suspend), RESUMED foregrounds it again
            // (→ resume + revalidate).
            scenario.moveToState(Lifecycle.State.CREATED)
            scenario.moveToState(Lifecycle.State.RESUMED)
            assertEquals(TrustedHostHolder.Readiness.READY, awaitReady())
            val after = currentAccountId()
            assertEquals("the default account must survive backgrounding", before, after)
        }
    }

    @Test
    fun rapidPauseResumeNeverExposesStaleReady() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            assertEquals(TrustedHostHolder.Readiness.READY, awaitReady())

            // A pending pause must invalidate READY SYNCHRONOUSLY: the very
            // next observation (no sleep, no retry-away) sees non-ready, so
            // no caller can slip through onto a suspended engine.
            TrustedHostHolder.requestPause()
            assertTrue(
                "stale READY survived a pending pause",
                TrustedHostHolder.currentReadiness() !=
                    TrustedHostHolder.Readiness.READY
            )

            // A rapid resume (before the pause even drained) must still
            // converge correctly, and only the LATEST transition may
            // publish READY — an older queued result must not leak through.
            TrustedHostHolder.requestResume(context())
            assertTrue(
                "stale READY survived a pending resume",
                TrustedHostHolder.currentReadiness() !=
                    TrustedHostHolder.Readiness.READY
            )
            assertEquals(TrustedHostHolder.Readiness.READY, awaitReady())

            // READY here is backed by a real revalidated account on an OPEN
            // engine — the exact call that failed before the fix.
            currentAccountId()

            // A rapid pause→resume→pause→resume burst stays consistent.
            TrustedHostHolder.requestPause()
            TrustedHostHolder.requestResume(context())
            TrustedHostHolder.requestPause()
            TrustedHostHolder.requestResume(context())
            assertTrue(
                TrustedHostHolder.currentReadiness() != TrustedHostHolder.Readiness.READY
            )
            assertEquals(TrustedHostHolder.Readiness.READY, awaitReady())
            currentAccountId()
        }
    }

    @Test
    fun finishAndRelaunchInSameProcessConvergesToTheSameAccount() {
        // Phase 1: launch, converge, capture the account id, then FINISH.
        var accountIdBefore = ""
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            assertEquals(TrustedHostHolder.Readiness.READY, awaitReady())
            accountIdBefore = currentAccountId()
        } // close() finishes the activity → requestFinish keeps the host suspended
        // Phase 2: relaunch in the SAME process — no restart crutch.
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            assertEquals(
                "relaunch must converge to READY in the same process",
                TrustedHostHolder.Readiness.READY,
                awaitReady()
            )
            val accountIdAfter = currentAccountId()
            assertEquals(
                "the persisted default account must be the SAME after relaunch",
                accountIdBefore,
                accountIdAfter
            )
        }
    }

    private fun measure(action: () -> Unit): Long {
        val started = System.currentTimeMillis()
        action()
        return System.currentTimeMillis() - started
    }
}
