package ac.cn.tlaic.keeco

import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.net.Uri
import android.os.Build
import android.provider.Telephony.Mms
import android.provider.Telephony.Sms
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.util.UUID

class KeecoMessagingInstrumentedTest {
    private val app = InstrumentationRegistry.getInstrumentation().targetContext
    private val args = InstrumentationRegistry.getArguments()

    @Before fun isolated() {
        assumeTrue(args.getString("isolatedDevice") == "1" && args.getString("isolatedMessaging") == "1")
        assumeTrue(app.packageName == "ac.cn.tlaic.keeco.acceptance" &&
            Build.PRODUCT == "sdk_phone64_arm64" && Build.VERSION.SDK_INT >= 34)
    }

    @Test fun composeAndReplyPrefillOnly() {
        for (scheme in listOf("sms", "smsto", "mms", "mmsto")) {
            val target = Uri.parse("$scheme:+15555550101;15555550102?body=Hello%20world")
            val draft = KeecoMessageDraft.from(Intent(Intent.ACTION_SENDTO, target))!!
            assertEquals(listOf("+15555550101", "15555550102"), draft.numbers())
            assertEquals("Hello world", draft.body)
            assertEquals("draft", KeecoMessageDraft.from(Intent(KeecoMessageDraft.RESPOND, target)
                .putExtra(Intent.EXTRA_TEXT, "draft"))?.body)
        }
        assertNull(KeecoMessageDraft("123;123", "test").numbers())
        assertNull(KeecoMessageDraft("123*#45", "test").numbers())
        assertNull(KeecoMessageDraft.from(Intent(Intent.ACTION_SEND, Uri.parse("sms:123"))))
    }

    @Test fun partialSentIsNotDelivered() {
        assertEquals(Sms.MESSAGE_TYPE_OUTBOX to Sms.STATUS_PENDING, KeecoMessagingSms.state("10", "10"))
        assertEquals(Sms.MESSAGE_TYPE_FAILED to Sms.STATUS_FAILED, KeecoMessagingSms.state("12", "10"))
        assertEquals(Sms.MESSAGE_TYPE_SENT to Sms.STATUS_PENDING, KeecoMessagingSms.state("11", "10"))
        assertEquals(Sms.MESSAGE_TYPE_SENT to Sms.STATUS_FAILED, KeecoMessagingSms.state("11", "21"))
        assertEquals(Sms.MESSAGE_TYPE_SENT to Sms.STATUS_COMPLETE, KeecoMessagingSms.state("11", "11"))
    }

    @Test fun inboxReplayAndReadBoundary() {
        assumeTrue(KeecoMessaging.canRead(app))
        assertTrue(KeecoDeviceSignals.communicationSignalsPaused(app))
        val text = UUID.randomUUID().toString()
        val number = "15555550111"
        val sent = System.currentTimeMillis()
        try {
            assertTrue(KeecoMessagingStore.incoming(app, number, text, sent, 1, null))
            assertFalse(KeecoMessagingStore.incoming(app, number, text, sent, 1, null))
            val row = KeecoMessagingStore.history(app, null, 40).first { it.body == text }
            assertTrue(row.unread)
            KeecoMessagingStore.markRead(app, listOf(row))
            val current = KeecoMessagingStore.history(app, row.thread, 40).single { it.id == row.id && !it.media }
            assertFalse(current.unread)
            assertTrue(current.incoming)
        } finally {
            app.contentResolver.delete(Sms.CONTENT_URI, "creator=? AND address=? AND date_sent=? AND body=?",
                arrayOf(app.packageName, number, sent.toString(), text))
        }
    }

    private fun bytes(vararg values: Int) = ByteArray(values.size) { values[it].toByte() }

    private fun sample(dusk: Boolean = false): ByteArray {
        val bitmap = Bitmap.createBitmap(480, 280, Bitmap.Config.ARGB_8888)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        Canvas(bitmap).apply {
            drawColor(if (dusk) Color.rgb(248, 188, 172) else Color.rgb(190, 225, 254))
            paint.color = if (dusk) Color.WHITE else Color.rgb(255, 189, 47)
            drawCircle(348f, 88f, 42f, paint)
            paint.color = if (dusk) Color.rgb(166, 79, 99) else Color.rgb(66, 98, 212)
            drawPath(Path().apply {
                moveTo(0f, 214f); lineTo(162f, 62f); lineTo(356f, 280f); lineTo(0f, 280f); close()
            }, paint)
            paint.color = if (dusk) Color.rgb(88, 78, 115) else Color.rgb(19, 146, 149)
            drawPath(Path().apply {
                moveTo(112f, 280f); lineTo(291f, 139f); lineTo(354f, 193f)
                lineTo(480f, 109f); lineTo(480f, 280f); close()
            }, paint)
        }
        return ByteArrayOutputStream().use {
            check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it))
            bitmap.recycle()
            it.toByteArray()
        }
    }

    @Test fun rejectWrongMediaTypeSizeAndInvalidBytes() {
        val image = sample()
        assertTrue(runCatching { KeecoMessagingImages.decode(image, image.size, "image/jpeg") }.isFailure)
        assertTrue(runCatching { KeecoMessagingImages.decode(image, image.size, "text/html") }.isFailure)
        val oversized = ByteArray(2 * 1024 * 1024 + 1)
        assertTrue(runCatching { KeecoMessagingImages.decode(oversized, oversized.size, "image/png") }.isFailure)
        assertTrue(runCatching { KeecoMessagingImages.decode(image, 10, "image/png") }.isFailure)
    }

    @Test fun syntheticMmsNotificationAndRetrieve() {
        assumeTrue(KeecoMessaging.canRead(app))
        val tid = UUID.randomUUID().toString()
        val sender = "15555550112/TYPE=PLMN".toByteArray()
        val start = bytes(140, 130, 152) + tid.toByteArray() + bytes(0, 141, 146, 137, sender.size + 2, 128)
        val pdu = start + sender + bytes(0, 131) + "https://mms.invalid/$tid".toByteArray() + bytes(0)
        assertEquals("15555550112", KeecoMessagingPdu(pdu).notice().address)
        assertTrue(runCatching { KeecoMessagingPdu(pdu.copyOf(5)).notice() }.isFailure)
        fun imagePart(image: ByteArray): ByteArray {
            check(image.size in 128..16383)
            return bytes(1, 128 or (image.size shr 7), image.size and 127, 160) + image
        }
        val retrieve = bytes(140, 132, 152) + tid.toByteArray() +
            bytes(0, 132, 179, 3, 1, 5, 131) + "hello".toByteArray() +
            imagePart(sample()) + imagePart(sample(dusk = true))
        assertTrue(runCatching { KeecoMessagingPdu(retrieve).retrieve("wrong") }.isFailure)
        var keep = false
        try {
            assertTrue(KeecoMessagingMms.receive(app, pdu, 1))
            assertFalse(KeecoMessagingMms.receive(app, pdu, 1))
            val id = app.contentResolver.query(Mms.CONTENT_URI, arrayOf(Mms._ID),
                "tr_id=? AND creator=?", arrayOf(tid, app.packageName), null)!!.use {
                check(it.moveToFirst()); it.getLong(0)
            }
            KeecoMessagingMms.persist(app, id, retrieve)
            val row = KeecoMessagingStore.history(app, null, 40).first { it.media && it.id == id }
            assertTrue(row.body.startsWith("hello"))
            assertFalse(row.download)
            assertEquals(2, row.images.size)
            val part = row.images.first()
            assertTrue(runCatching { KeecoMessagingImages.preview(app, id + 1, part) }.isFailure)
            val preview = KeecoMessagingImages.preview(app, id, part)
            assertEquals(480, preview.width)
            assertEquals(280, preview.height)
            preview.recycle()
            keep = args.getString("keepMessagingImage") == "1"
        } finally {
            if (!keep) app.contentResolver.delete(Mms.CONTENT_URI, "tr_id=? AND creator=?", arrayOf(tid, app.packageName))
        }
    }
}
