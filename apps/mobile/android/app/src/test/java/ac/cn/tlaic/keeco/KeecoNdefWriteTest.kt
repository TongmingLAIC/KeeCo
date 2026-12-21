package ac.cn.tlaic.keeco

import org.junit.Assert.*
import org.junit.Test
import java.io.IOException

class KeecoNdefWriteTest {
    private val bytes = byteArrayOf(1, 2, 3)
    private var authorized = true
    private val write = KeecoNdefWrite(bytes) { authorized }
    private val tag = object : KeecoNdefWrite.Target {
        override var id = byteArrayOf(5)
        override var connected = false
        override var writable = true
        override var capacity = 144
        var stored: ByteArray? = null
        var writes = 0
        var afterRead: () -> Unit = {}
        var afterWrite: () -> Unit = {}
        override fun connect() { connected = true }
        override fun read() = stored?.copyOf().also { afterRead() }
        override fun write(message: ByteArray) {
            writes++
            stored = message.copyOf()
            afterWrite()
        }
        override fun close() { connected = false }
    }

    private fun denied(code: String, run: () -> Unit) =
        assertEquals(code, assertThrows(KeecoDeviceData.Refused::class.java) { run() }.code)

    @Test fun contentIsBoundedAndCannotSmuggleUrlCredentials() {
        assertTrue(KeecoNfcTag.valid("text", "阅读\n本机"))
        assertTrue(KeecoNfcTag.valid("text", "x".repeat(2000)))
        for (value in listOf("  ", "中".repeat(667), "x\u202ey", "x\u0000", "https://user:pass@example.com"))
            assertFalse(KeecoNfcTag.valid("text", value))
        assertTrue(KeecoNfcTag.valid("url", "https://example.com/path"))
        for (url in listOf("http://example.com", "javascript:alert(1)", "https://user@example.com/path",
            "https://a:b@example.com", "https://a%40example.com", "https://example.com/?token=secret",
            "https://example.com/#private", "https://example.com\\@elsewhere.com", "https://127.0.0.1"))
            assertFalse(KeecoNfcTag.valid("url", url))
    }

    @Test fun failsClosedOnCapacityReadOnlyAndUnidentifiedTags() {
        tag.capacity = 2
        denied("nfc_capacity") { write.inspect(tag) }
        tag.writable = false
        denied("nfc_not_writable") { KeecoNdefWrite(bytes) { true }.inspect(tag) }
        tag.id = byteArrayOf()
        tag.writable = true
        denied("nfc_not_writable") { KeecoNdefWrite(bytes) { true }.inspect(tag) }
        assertEquals(0, tag.writes)
    }

    @Test fun reviewDoesNotWriteAndSecondApprovalNeverReplays() {
        assertEquals(144, write.inspect(tag))
        assertFalse(write.replaced)
        assertEquals(0, tag.writes)
        write.confirm()
        assertArrayEquals(bytes, tag.stored)
        denied("nfc_changed") { write.confirm() }
        assertEquals(1, tag.writes)
    }

    @Test fun rejectsIdContentsStateAndCapacityChanges() {
        for (change in listOf<() -> Unit>({ tag.id[0]++ }, { tag.stored!![0]++ }, { tag.capacity++ },
            { tag.writable = false }, { tag.close() })) {
            val operation = KeecoNdefWrite(bytes) { true }
            tag.writable = true
            tag.stored = byteArrayOf(10)
            operation.inspect(tag)
            assertTrue(operation.replaced)
            change()
            denied("nfc_changed") { operation.confirm() }
        }
        assertEquals(0, tag.writes)
    }

    @Test fun sameIdRediscoveryAndCancellationInvalidateReview() {
        write.inspect(tag)
        denied("nfc_changed") { write.inspect(tag) }
        denied("nfc_changed") { write.confirm() }
        val another = KeecoNdefWrite(bytes) { true }
        another.inspect(tag)
        tag.afterRead = { another.stop() }
        denied("nfc_changed") { another.confirm() }
        assertEquals(0, tag.writes)
    }

    @Test fun checksOwnerAgainAfterPotentiallyBlockingRead() {
        write.inspect(tag)
        tag.afterRead = { authorized = false }
        denied("nfc_session_expired") { write.confirm() }
        assertEquals(0, tag.writes)
    }

    @Test fun anyPostWriteUncertaintyRequiresManualReadback() {
        for (failure in listOf<() -> Unit>({ tag.stored!![0]++ }, { tag.stored = null }, { tag.close() },
            { tag.id[0]++ }, { authorized = false }, { throw IOException() })) {
            authorized = true
            val operation = KeecoNdefWrite(bytes) { authorized }
            operation.inspect(tag)
            tag.afterWrite = failure
            denied("nfc_unverified") { operation.confirm() }
            assertEquals("nfc_unverified", operation.stop())
            assertEquals("nfc_unverified", operation.stop())
        }
        assertEquals(6, tag.writes)
    }

    @Test fun releasePreservesExpiryOnlyBeforeTheWriteBoundary() {
        assertEquals("nfc_session_expired", KeecoNdefWrite.releaseStatus("failed", "nfc_session_expired", false))
        assertEquals("failed", KeecoNdefWrite.releaseStatus("failed", "nfc_session_expired", true))
        assertEquals("failed", KeecoNdefWrite.releaseStatus("failed", "nfc_unverified", true))
        assertEquals("failed", KeecoNdefWrite.releaseStatus("pending", "", true))
        assertEquals("pending", KeecoNdefWrite.releaseStatus("pending", "", false))
        assertEquals("cancelled", KeecoNdefWrite.releaseStatus("cancelled", "", false))
        assertEquals("completed", KeecoNdefWrite.releaseStatus("completed", "", true))
    }

    @Test fun releaseAtTheWriteBoundaryDoesNotStartAnotherOperation() {
        write.inspect(tag)
        denied("nfc_unverified") { write.confirm { authorized = false } }
        denied("nfc_changed") { write.confirm() }
        assertEquals(0, tag.writes)
    }
}
