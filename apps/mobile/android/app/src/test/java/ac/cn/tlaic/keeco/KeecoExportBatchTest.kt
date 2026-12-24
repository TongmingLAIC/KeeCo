package ac.cn.tlaic.keeco

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import org.junit.Assert.*
import org.junit.Test

class KeecoExportBatchTest {
    private fun valid(count: Int) = KeecoExportBatch(count, 1000, { 1L }, { 1L })
    @Test fun boundedUuidMetadataAndNamesPreserveDistinctCopies() {
        assertTrue(KeecoExportBatch.validId("019B0F61-1594-7889-92B4-A0DA541ECF82"))
        for (id in listOf("anything", "0-0-0-0-0", "019b0f61-1594-7889-12b4-a0da541ecf82"))
            assertFalse(KeecoExportBatch.validId(id))
        for (count in listOf(1, 9)) assertTrue(runCatching { valid(count) }.isFailure)
        val used = setOf(KeecoExportBatch.key("Cafe\u0301.PDF"), "café (1).pdf", "a", ".keep")
        assertEquals("Café (2).pdf", KeecoExportBatch.availableName("Café.pdf", used))
        assertEquals("A (1)", KeecoExportBatch.availableName("A", used))
        assertEquals(".keep (1)", KeecoExportBatch.availableName(".keep", used))
        assertEquals("new.txt", KeecoExportBatch.availableName("new.txt", used))
    }

    @Test fun releasesCannotReplayOrConfirmPartiallyWrittenFiles() {
        for (k in 0..8) {
            val batch = valid(8)
            repeat(k) { batch.creating(it); batch.verified(it) }
            assertEquals(when (k) {
                0 -> "cancelled"
                8 -> "completed"
                else -> "file_export_incomplete"
            }, batch.settle(true))
            assertEquals(k, batch.exported)
            assertTrue(runCatching { batch.creating(k) }.isFailure)
            assertTrue(runCatching { batch.verified(k) }.isFailure)
        }
        val submitted = valid(2)
        submitted.creating(0)
        assertTrue(runCatching { submitted.creating(0) }.isFailure)
        assertEquals("file_export_incomplete", submitted.settle(true))
        assertEquals("file_export_incomplete", submitted.settle())
        assertTrue(runCatching { submitted.verified(0) }.isFailure)
        assertEquals("failed", valid(2).settle())
    }

    @Test fun readsOnlyExactSliceAcrossChunksAndRejectsCorruptionAndTrailingData() {
        val data = ByteArray(152000) { (it % 253).toByte() }
        val buffer = KeecoChunkBuffer(data.size).apply { write(data) }
        val batch = valid(2)
        val expected = data.copyOfRange(509, 145666)
        val output = ByteArrayOutputStream()
        batch.write(buffer, 509, expected.size, output)
        assertArrayEquals(expected, output.toByteArray())
        batch.verify(buffer, 509, expected.size, object : ByteArrayInputStream(expected) {
            override fun read(array: ByteArray, offset: Int, length: Int) = super.read(array, offset, minOf(17, length))
        })
        for (bad in listOf(expected.copyOf(expected.size - 1), expected + 0, expected.clone().apply { this[71101]++ })) {
            assertTrue(runCatching { batch.verify(buffer, 509, expected.size, ByteArrayInputStream(bad)) }.isFailure)
        }
    }

    @Test fun stopBetweenChunksPreventsFurtherWrites() {
        val batch = valid(2)
        val buffer = KeecoChunkBuffer(70000).apply { write(ByteArray(70000)) }
        val output = object : ByteArrayOutputStream() {
            override fun write(b: ByteArray, off: Int, len: Int) {
                super.write(b, off, len)
                batch.settle(true)
            }
        }
        batch.creating(0)
        assertTrue(runCatching { batch.write(buffer, 0, 70000, output) }.isFailure)
        assertEquals(65536, output.size())
        assertEquals(0, batch.exported)
        assertEquals("file_export_incomplete", batch.settle())
    }

    @Test fun expirationCannotBeUndoneByChangingTheClock() {
        var wall = 500L
        var uptime = 100L
        val batch = KeecoExportBatch(2, 510, { wall }, { uptime })
        assertTrue(batch.active())
        wall = 400
        uptime = 110
        assertFalse(batch.active())
        assertTrue(runCatching { batch.creating(0) }.isFailure)
        assertEquals("failed", batch.settle(cancelled = true))
        val jumped = KeecoExportBatch(2, 440, { wall }, { uptime })
        wall = 440
        assertFalse(jumped.active())
        wall = 401
        assertFalse(jumped.active())
    }

    @Test fun expiryDuringWriteOrReadBackKeepsOnlyTheConfirmedPrefix() {
        val bytes = KeecoChunkBuffer(70000).apply { write(ByteArray(70000)) }
        for (writing in listOf(true, false)) {
            var now = 1L
            val batch = KeecoExportBatch(2, 2, { now }, { 0L })
            batch.creating(0)
            batch.verified(0)
            batch.creating(1)
            val result = runCatching {
                if (writing) batch.write(bytes, 0, bytes.size(), object : ByteArrayOutputStream() {
                    override fun write(b: ByteArray, off: Int, len: Int) {
                        super.write(b, off, len)
                        now = 2
                    }
                }) else batch.verify(bytes, 0, bytes.size(), object : ByteArrayInputStream(ByteArray(70000)) {
                    override fun read(b: ByteArray, off: Int, len: Int): Int {
                        now = 2
                        return super.read(b, off, len)
                    }
                })
            }
            assertTrue(result.isFailure)
            assertTrue(runCatching { batch.verified(1) }.isFailure)
            assertEquals(1, batch.exported)
            assertEquals("file_export_incomplete", batch.settle(true))
        }
    }
}
