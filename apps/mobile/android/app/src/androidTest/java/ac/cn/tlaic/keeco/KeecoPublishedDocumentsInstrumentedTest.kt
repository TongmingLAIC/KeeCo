package ac.cn.tlaic.keeco

import android.content.Context
import android.os.Build
import android.os.SystemClock
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.DocumentsContract.Root
import android.system.Os
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class KeecoPublishedDocumentsInstrumentedTest {
    private val context: Context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private val authority get() = context.packageName + ".published"
    private val resolver get() = context.contentResolver
    private val issuer = Any()
    private val files = KeecoPublishedDocuments
    private val account = "fixture"
    private val ref = "019c0000-0000-7000-8000-000000000001"
    private val otherRef = "019c0000-0000-7000-8000-000000000002"
    private val session = JSONObject().put("accountScope", account).put("expiresAt", System.currentTimeMillis() + 60000)
    private var ticket: String? = null

    @Before fun begin() {
        assumeTrue(context.packageName.endsWith(".acceptance"))
        assumeTrue(Build.VERSION.SDK_INT >= 26)
        assumeTrue(InstrumentationRegistry.getArguments().getString("isolatedDevice") == "1")
        files.update(issuer, session)
        ticket = files.ticket(issuer, account)
        assertNotNull(ticket)
    }

    @After fun end() { files.revoke(issuer) }

    private fun put(bytes: ByteArray, name: String = "demo.txt", key: String = ref) =
        files.publish(context, ticket, account, key, name, "text/plain", bytes)

    @Test fun onlyTheConfirmedCopyAppearsAndItIsReadOnlyOnce() {
        val fixture = "hello from KeeCo".toByteArray()
        put(fixture.clone())
        val root = resolver.query(DocumentsContract.buildRootsUri(authority), null, null, null, null)!!.use {
            assertEquals(1, it.count)
            assertTrue(it.moveToFirst())
            it.getString(it.getColumnIndexOrThrow(Root.COLUMN_DOCUMENT_ID))
        }
        val id = resolver.query(DocumentsContract.buildChildDocumentsUri(authority, root), null, null, null, null)!!.use {
            assertEquals(1, it.count)
            assertTrue(it.moveToFirst())
            assertEquals("demo.txt", it.getString(it.getColumnIndexOrThrow(Document.COLUMN_DISPLAY_NAME)))
            assertEquals(0, it.getInt(it.getColumnIndexOrThrow(Document.COLUMN_FLAGS)))
            assertEquals(fixture.size, it.getInt(it.getColumnIndexOrThrow(Document.COLUMN_SIZE)))
            assertEquals(-1, it.getColumnIndex("_data"))
            it.getString(it.getColumnIndexOrThrow(Document.COLUMN_DOCUMENT_ID))
        }
        assertNotEquals(id, ref)
        val uri = DocumentsContract.buildDocumentUri(authority, id)
        assertTrue(runCatching { resolver.openFileDescriptor(uri, "rw")!!.close() }.isFailure)
        assertTrue(runCatching { files.children("../") }.isFailure)
        assertTrue(runCatching { files.document(ref) }.isFailure)
        resolver.openInputStream(uri)!!.use { stream ->
            assertTrue(runCatching { resolver.openFileDescriptor(uri, "r")!!.close() }.isFailure)
            assertArrayEquals(fixture, stream.readBytes())
        }
        assertNull(files.root())
        assertTrue(runCatching { resolver.openFileDescriptor(uri, "r")!!.close() }.isFailure)
    }

    @Test fun revocationSealsAnAlreadyOpenedHandle() {
        val bytes = ByteArray(512 * 1024) { 96 }
        put(bytes)
        val id = files.selected(ticket, account, ref).id
        resolver.openFileDescriptor(DocumentsContract.buildDocumentUri(authority, id), "r")!!.use { handle ->
            val output = ByteArray(8)
            assertEquals(8, Os.pread(handle.fileDescriptor, output, 0, 8, 0))
            files.remove(ticket, account, ref)
            assertTrue(runCatching { Os.pread(handle.fileDescriptor, output, 0, 8, 400000) }.isFailure)
            assertTrue(runCatching { files.read(id, 0, 8, output) }.isFailure)
        }
        assertTrue(bytes.all { it.toInt() == 0 })
        assertNull(files.root())
    }

    @Test fun expiredAndForeignAccountsCannotReopenOrPublish() {
        put(byteArrayOf(7))
        val original = files.selected(ticket, account, ref)
        assertNull(files.ticket(issuer, "another"))
        assertNull(files.ticket(Any(), account))
        assertTrue(runCatching { files.list(ticket, "another") }.isFailure)
        assertTrue(runCatching { files.remove(ticket, "another", ref) }.isFailure)
        files.update(issuer, session)
        assertEquals(1, files.list(ticket, account).getJSONArray("files").length())
        files.update(issuer, JSONObject(session.toString()).put("accountScope", "another"))
        assertTrue(runCatching { files.document(original.id) }.isFailure)
        assertTrue(runCatching { put(byteArrayOf(9)) }.isFailure)
        files.update(issuer, session)
        assertTrue(runCatching { put(byteArrayOf(9)) }.isFailure)
        files.update(issuer, JSONObject(session.toString()).put("expiresAt", System.currentTimeMillis() + 400))
        ticket = files.ticket(issuer, account)
        put(byteArrayOf(6))
        val id = files.selected(ticket, account, ref).id
        SystemClock.sleep(450)
        assertNull(files.ticket(issuer, account))
        assertTrue(runCatching { files.document(id) }.isFailure)
        assertTrue(runCatching { files.list(ticket, account) }.isFailure)
    }

    @Test fun invalidNamesDuplicatesAndExcessCopiesAreRejected() {
        for (bad in listOf(".", "..", "../test", "a\\b", "a/b", "\u202Etxt", "\u0000")) {
            assertTrue(runCatching { put(byteArrayOf(3), bad) }.isFailure)
        }
        assertTrue(runCatching { put(byteArrayOf(3), key = "../secret") }.isFailure)
        put(ByteArray(KeecoDeviceData.LIMIT))
        assertTrue(runCatching { put(byteArrayOf(3)) }.isFailure)
        assertTrue(runCatching { put(byteArrayOf(3), key = otherRef) }.isFailure)
        files.update(issuer, JSONObject())
        assertNull(files.root())
        assertTrue(runCatching { files.list(ticket, account) }.isFailure)
    }
}
