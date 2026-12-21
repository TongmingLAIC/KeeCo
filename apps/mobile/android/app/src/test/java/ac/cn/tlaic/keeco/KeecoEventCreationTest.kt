package ac.cn.tlaic.keeco

import org.junit.Assert.*
import org.junit.Test

class KeecoEventCreationTest {
    @Test fun onlyAnUnrequestedSingletonCanUseTheExistingApproval() {
        assertFalse(KeecoEventCreation.needsChoice(1, false))
        for (count in listOf(0, 2, 3, 100)) assertTrue(KeecoEventCreation.needsChoice(count, false))
        for (count in listOf(0, 1, 2)) assertTrue(KeecoEventCreation.needsChoice(count, true))
    }

    @Test fun calendarTextCannotForgeExtraAccountLinesOrBidiOverrides() {
        assertEquals("工作  验收", KeecoEventCreation.caption("工作\r\n验收"))
        assertEquals("账户", KeecoEventCreation.caption("\u202e账户\u202c"))
        assertEquals("", KeecoEventCreation.caption(null))
    }

    @Test fun allDayUsesTheRequestedDateRegardlessOfOffset() {
        val first = 1893456000000L
        assertEquals(first, KeecoEventCreation.midnight("2030-01-01T00:00+08:00", first - 28800000))
        assertEquals(first, KeecoEventCreation.midnight("2030-01-01T00:00:00+0800", first - 28800000))
        assertEquals(first, KeecoEventCreation.midnight("2030-01-01T00:00:00.000-06:00", first + 21600000))
        assertEquals(first, KeecoEventCreation.midnight("2030-01-01T00:00:00Z", first))
        assertEquals(first, KeecoEventCreation.midnight(null, first))
        for (bad in listOf("2030-01-01T12:00:00Z", "2030-01-01T00:00:00.001Z", "2030-01-01T00:00+02:00",
            "2030-01-01T00:00:00", "2030-01-01T00:00:00-00:90", "2030-02-30T00:00Z"))
            assertTrue(runCatching { KeecoEventCreation.midnight(bad, first) }.isFailure)
        assertTrue(runCatching { KeecoEventCreation.midnight(null, first - 1) }.isFailure)
    }

    @Test fun invalidOrExcessiveRangesDoNotBecomeSingleDayEvents() {
        val day = 86400000L
        assertFalse(KeecoEventCreation.validInterval(day, day))
        assertFalse(KeecoEventCreation.validInterval(day, 0))
        assertFalse(KeecoEventCreation.validInterval(0, 31 * day + 1))
        assertTrue(KeecoEventCreation.validInterval(0, 31 * day))
    }
}
