package ac.cn.tlaic.keeco

import android.provider.CalendarContract.Events
import org.junit.Assert.*
import org.junit.Test

class KeecoDevicePrivacyTest {
    @Test fun serviceAddressesMustMatchInFull() {
        for (number in listOf("10000", "10010", "10086", "12306", "95533", "10650000", "10680000",
                "10690000", "10691234567890123456"))
            assertTrue(number, KeecoServiceMessages.accepts(number))
        for (number in listOf(null, "", " ", "10086 ", " 10086", "+8610086", "10086\n", "10086/TYPE=PLMN",
                "9553", "955330", "1069000", "106912345678901234567", "10630000", "１０６９００００",
                "13800138000", "+8613800138000", "+14155550101", "14155550101", "07911123456", "61412345678",
                "09012345678", "+6581234567", "81234567", "BANK", "unknown", "insert-address-token"))
            assertFalse(number, KeecoServiceMessages.accepts(number))
    }

    @Test fun mmsSubjectKeepsTheCodeLabelOnRawAndDecodedProviders() {
        val label = "验证码"
        val raw = String(label.toByteArray(Charsets.UTF_8), Charsets.ISO_8859_1)
        assertEquals(label, KeecoDeviceData.mmsSubject(raw, 106))
        assertEquals(label, KeecoDeviceData.mmsSubject(label, 106))
        assertEquals("código", KeecoDeviceData.mmsSubject("código", 106))
        assertEquals("", KeecoDeviceData.mmsSubject(null, 0))
    }

    @Test fun serviceMmsRequiresOneUnambiguousPeer() {
        fun peer(sent: Boolean, vararg rows: Pair<Int, String?>, serviceOnly: Boolean = true): String? {
            val message = KeecoServiceMessages.Peer(sent, serviceOnly)
            rows.forEach { (type, address) -> message.add(type, address) }
            return message.result()
        }
        val from = 137 to "10086"
        val to = 151 to "10690000"
        val self = 137 to "insert-address-token"
        assertEquals("10086", peer(false, from))
        assertEquals("10690000", peer(true, self, to))
        assertNull(peer(false))
        assertNull(peer(false, self))
        assertNull(peer(false, to))
        assertNull(peer(true, from))
        assertNull(peer(true, self, self, to))
        assertNull(peer(false, from, from))
        assertNull(peer(true, to, 151 to "10086"))
        assertNull(peer(true, 151 to "81234567", to))
        assertNull(peer(false, 137 to null, from))
        for (type in listOf(129, 130, 137, 151, 999)) {
            assertNull(peer(false, from, type to "81234567"))
            assertNull(peer(false, type to "", from))
            assertNull(peer(true, to, type to "81234567"))
        }
        assertEquals("10086", peer(false, from, 151 to "81234567", serviceOnly = false))
    }

    private val standalone = mapOf(
        Events.DTSTART to "1000", Events.DTEND to "2000", Events.DURATION to null, Events._SYNC_ID to null,
        Events.RRULE to null, Events.RDATE to null, Events.EXRULE to null, Events.EXDATE to null,
        Events.ORIGINAL_ID to null, Events.ORIGINAL_INSTANCE_TIME to null, Events.ORIGINAL_SYNC_ID to null
    )

    @Test fun wholeEventDeletionNeedsACompleteMatchingStandaloneRecord() {
        val expected = KeecoEventDeletion.Action.SINGLE
        assertEquals(expected, KeecoEventDeletion.plan(standalone, 1000, 2000))
        assertNull(KeecoEventDeletion.plan(standalone - Events.RDATE, 1000, 2000))
        assertNull(KeecoEventDeletion.plan(standalone - Events.RRULE, 1000, 2000))
        assertNull(KeecoEventDeletion.plan(standalone, 1001, 2000))
        assertNull(KeecoEventDeletion.plan(standalone, 1000, 2001))
        for (field in listOf(Events.RRULE, Events.RDATE, Events.EXRULE, Events.EXDATE,
                Events.ORIGINAL_ID, Events.ORIGINAL_INSTANCE_TIME, Events.ORIGINAL_SYNC_ID))
            assertNull(field, KeecoEventDeletion.plan(standalone + (field to "1"), 1000, 2000))
    }

    @Test fun ruleOrDateRecurrenceCanOnlyCancelOneOccurrence() {
        val dates = mapOf(Events.RDATE to "19700101T000001Z,19700102T000001Z")
        val rule = mapOf(Events.RRULE to "FREQ=DAILY;COUNT=3")
        for (fields in listOf(rule, dates, dates + rule)) {
            val local = standalone + fields + mapOf(Events.DTEND to null, Events.DURATION to "PT1S")
            assertEquals(KeecoEventDeletion.Action.EXCLUDE_DATE, KeecoEventDeletion.plan(local, 1000, 2000))
            val synced = local + (Events._SYNC_ID to "remote")
            assertEquals(KeecoEventDeletion.Action.CANCEL_INSTANCE, KeecoEventDeletion.plan(synced, 1000, 2000))
            assertNull(KeecoEventDeletion.plan(synced + (Events.ORIGINAL_ID to "1"), 1000, 2000))
            assertNull(KeecoEventDeletion.plan(local, 1001, 2001))
            assertNull(KeecoEventDeletion.plan(local + (Events.EXDATE to "19700103T000001"), 1000, 2000))
        }
        assertEquals("19700101T000001Z", KeecoEventDeletion.exclude(null, 1000))
        assertEquals("19700101T000001Z,19700102T000001Z", KeecoEventDeletion.exclude("19700101T000001Z", 86401000))
    }

    @Test fun advancedSwitchConsentIsSingleUseAndBoundToDisplayedConnectionAndValue() {
        val confirmed = KeecoPrivilegedReview("session", false)
        assertTrue(confirmed.consume("session", false))
        assertFalse(confirmed.consume("session", false))
        for ((session, current) in listOf(null to false, "changed" to false, "session" to true, "session" to null)) {
            val stale = KeecoPrivilegedReview("session", false)
            assertFalse(stale.consume(session, current))
            assertFalse(stale.consume("session", false))
        }
    }

    @Test fun releaseBeforeDispatchIsDistinctFromAnInterruptedWrite() {
        val write = KeecoWriteAttempt()
        assertThrows(IllegalStateException::class.java) { write.checkStep(false, true) }
        assertEquals("foreground_required", assertThrows(KeecoDeviceData.Refused::class.java) {
            write.checkStep(true, false)
        }.code)
        assertFalse(write.unverified("pending", ""))
        write.checkStep(true, true)
        assertThrows(IllegalStateException::class.java) { write.checkStep(true, true) }
        assertTrue(write.unverified("pending", ""))
        assertTrue(write.unverified("failed", "write_unverified"))
        assertFalse(write.unverified("failed", "target_changed"))
        assertFalse(write.unverified("completed", ""))
    }

    @Test fun notificationNeedsAFreshCheckBetweenSavingAndArming() {
        val write = KeecoWriteAttempt()
        assertThrows(IllegalStateException::class.java) { write.checkStep(true, true, continuing = true) }
        write.checkStep(true, true)
        assertThrows(IllegalStateException::class.java) { write.checkStep(false, true, continuing = true) }
        assertThrows(IllegalStateException::class.java) { write.checkStep(true, false, continuing = true) }
        assertTrue(write.unverified("pending", ""))
    }
}
