package ac.cn.tlaic.keeco

import ac.cn.tlaic.keeco.trusted.PersonalWallTime
import ac.cn.tlaic.keeco.trusted.TrustedHostHolder
import ac.cn.tlaic.keeco.trusted.TrustedWire
import android.content.Context
import android.app.Application
import androidx.sqlite.SQLiteConnection
import androidx.sqlite.driver.bundled.BundledSQLiteDriver
import android.os.SystemClock
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

@RunWith(AndroidJUnit4::class)
class InstalledApplicationsInstrumentedTest {
    private fun settleHost() {
        val until = SystemClock.elapsedRealtime() + 60_000
        while (TrustedHostHolder.currentReadiness() == TrustedHostHolder.Readiness.NOT_READY &&
            SystemClock.elapsedRealtime() < until) SystemClock.sleep(100)
        assertEquals(TrustedHostHolder.currentReadinessDetail(), TrustedHostHolder.Readiness.READY,
            TrustedHostHolder.currentReadiness())
    }

    private fun start(context: Context) {
        TrustedHostHolder.getOrCreate(context)
        TrustedHostHolder.requestStart(context)
        settleHost()
    }

    private fun envelope(operation: String, payload: Map<String, Any?>?): Map<*, *> {
        val reply = CompletableFuture<String>()
        val envelope = mapOf("kind" to "request", "key" to "nb-0123abcd",
            "protocol" to mapOf("major" to 1L, "minor" to 1L), "operation" to operation, "payload" to payload)
        KeecoNativeBridge.handleMessage(TrustedWire.write(envelope)) { reply.complete(it) }
        return TrustedWire.parse(reply.get(60, TimeUnit.SECONDS)) as Map<*, *>
    }

    private fun call(operation: String, payload: Map<String, Any?>? = emptyMap()): Map<*, *> {
        val result = envelope(operation, payload)
        assertEquals("$operation: $result", "result", result["kind"])
        return result["result"] as Map<*, *>
    }

    private fun readDomains() {
        for ((operation, field) in mapOf("meeting.list" to "items", "notification.list" to "data")) {
            assertTrue(operation, call(operation)[field] is List<*>)
        }
    }

    private fun write(db: SQLiteConnection, sql: String, vararg args: String): Long {
        db.prepare(sql).use { statement ->
            args.forEachIndexed { index, value -> statement.bindText(index + 1, value) }
            statement.step()
        }
        return db.prepare("SELECT changes()").use { statement ->
            check(statement.step())
            statement.getLong(0)
        }
    }

    @Test
    fun reopeningAndRevokingMeetingsKeepsOwnerNotificationsAvailable() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        assumeTrue("Use the isolated acceptance APK", context.packageName.endsWith(".acceptance"))
        assertEquals("1970-01-01T05:30:00", PersonalWallTime.at("+05:30", 0L))
        assertEquals(null, PersonalWallTime.at("+24:00", 0L))
        settleHost()
        TrustedHostHolder.release(context).get(60, TimeUnit.SECONDS)
        val root = File(context.codeCacheDir, "retained-apps-" + System.nanoTime()).apply { mkdirs() }
        val isolated = object : Application() {
            init { attachBaseContext(context) }
            override fun getApplicationContext(): Context = this
            override fun getFilesDir() = File(root, "files").apply { mkdirs() }
            override fun getNoBackupFilesDir() = File(root, "no-backup").apply { mkdirs() }
        }
        try {
            start(isolated)
            val owner = call("owner.current", null)["ownerId"] as String
            readDomains()
            TrustedHostHolder.release(isolated).get(60, TimeUnit.SECONDS)
            val path = TrustedHostHolder.databaseFile(isolated).path
            start(isolated)
            assertEquals(owner, call("owner.current", null)["ownerId"])
            readDomains()
            BundledSQLiteDriver().open(path).use { db ->
                assertEquals(1L, write(db, "DELETE FROM plugin_component_admissions WHERE package_key=? AND component_id=?",
                    "@keeco/plugins/meeting", "host"))
                val denied = envelope("meeting.list", emptyMap())
                assertEquals("mobile_bridge_operation_failed", (denied["failure"] as Map<*, *>)["code"])
                assertTrue(call("notification.list")["data"] is List<*>)
            }
        } finally {
            TrustedHostHolder.release(isolated).get(60, TimeUnit.SECONDS)
            root.deleteRecursively()
            TrustedHostHolder.requestStart(context)
        }
    }
}
