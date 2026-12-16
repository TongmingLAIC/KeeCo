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

    private fun call(operation: String, payload: Map<String, Any?>? = emptyMap()): Map<*, *> {
        val reply = CompletableFuture<String>()
        val envelope = mapOf("kind" to "request", "key" to "nb-0123abcd",
            "protocol" to mapOf("major" to 1L, "minor" to 1L), "operation" to operation, "payload" to payload)
        KeecoNativeBridge.handleMessage(TrustedWire.write(envelope)) { reply.complete(it) }
        val result = TrustedWire.parse(reply.get(60, TimeUnit.SECONDS)) as Map<*, *>
        assertEquals("$operation: $result", "result", result["kind"])
        return result["result"] as Map<*, *>
    }

    private fun readDomains() {
        for ((operation, field) in mapOf("todo.list" to "todos", "contact.list" to "contacts",
                "meeting.list" to "items", "agenda.snapshot" to "events", "notification.list" to "data")) {
            assertTrue(operation, call(operation)[field] is List<*>)
        }
    }

    private fun rows(db: SQLiteConnection, sql: String): List<String> =
        db.prepare(sql).use { statement -> buildList {
            while (statement.step()) add(statement.getText(0))
        } }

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
    fun retainedInstallationsSurviveHeadLossAndRevocationFencesWrites() {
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
            val missing = "item_id IN (SELECT item_id FROM plugin_resource_source_items WHERE source_key IN ('todos','directory','agenda','notifications'))"
            val version = BundledSQLiteDriver().open(path).use { db ->
                val id = rows(db, "SELECT h.version_id FROM plugin_resource_item_heads h JOIN plugin_resource_source_items s ON s.item_id=h.item_id WHERE s.source_key='todos'").single()
                assertEquals(4L, write(db, "DELETE FROM plugin_resource_item_heads WHERE $missing"))
                id
            }
            start(isolated)
            assertEquals(owner, call("owner.current", null)["ownerId"])
            readDomains()
            BundledSQLiteDriver().open(path).use { db ->
                assertTrue(rows(db, "SELECT item_id FROM plugin_resource_item_heads WHERE $missing").isEmpty())
                val details = mapOf("description" to "", "status" to "pending", "priority" to "none",
                    "start" to null, "due" to mapOf("kind" to "instant", "value" to "2026-03-07T14:00:00.000Z"),
                    "timeZone" to "America/New_York", "reminders" to emptyList<Any>(),
                    "recurrence" to mapOf("frequency" to "daily", "interval" to 1, "weekdays" to emptyList<Int>(), "until" to null, "count" to 2), "tags" to emptyList<Any>(), "list" to "", "projectId" to null,
                    "people" to emptyList<Any>(), "subtasks" to emptyList<Any>(), "links" to emptyList<Any>())
                val todo = mapOf("title" to "Retained Android todo", "details" to details)
                val invalid = todo + mapOf("commandKey" to "invalid-zone", "details" to (details + ("timeZone" to "Unknown/Not_A_Zone")))
                assertEquals("todo_invalid", call("todo.create", invalid)["code"])
                val created = call("todo.create", todo + ("commandKey" to "retained-write-android"))
                assertTrue("todo.create: $created", created["todo"] is Map<*, *>)
                val first = created["todo"] as Map<*, *>
                val completed = call("todo.update", mapOf("id" to first["id"], "title" to first["title"],
                    "completed" to true, "expectedRevision" to first["revision"]))
                assertTrue("todo.update: $completed", completed["todo"] is Map<*, *>)
                val list = call("todo.list")["todos"] as List<*>
                val next = list.filterIsInstance<Map<*, *>>().single { it["id"] != first["id"] }
                val due = (next["details"] as Map<*, *>)["due"] as Map<*, *>
                // 09:00 in New York advances through the DST change, a 23-hour interval.
                assertEquals("2026-03-08T13:00:00.000Z", due["value"])
                val before = rows(db, "SELECT id FROM personal_todos ORDER BY id")
                assertEquals(2, before.size)
                assertEquals(1L, write(db, "UPDATE plugin_resource_versions SET revoked_at=? WHERE id=?",
                    "2026-11-08T00:00:00.000Z", version))
                val denied = call("todo.create", todo + ("commandKey" to "revoked-write-android"))
                assertEquals(false, denied["ok"])
                assertEquals(409L, denied["status"])
                assertEquals("todo_failed", denied["code"])
                assertEquals(before, rows(db, "SELECT id FROM personal_todos ORDER BY id"))
            }
        } finally {
            TrustedHostHolder.release(isolated).get(60, TimeUnit.SECONDS)
            root.deleteRecursively()
            TrustedHostHolder.requestStart(context)
        }
    }
}
