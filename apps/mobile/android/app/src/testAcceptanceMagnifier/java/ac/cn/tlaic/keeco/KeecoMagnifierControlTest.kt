package ac.cn.tlaic.keeco

import org.junit.Assert.*
import org.junit.Test

class KeecoMagnifierControlTest {
    private val session = Any()
    private val inactive = KeecoMagnifierControl.State(false, 1, 1f)
    private var actual = inactive
    private val requests = mutableListOf<Int?>()
    private val control = KeecoMagnifierControl({ actual }) { scale ->
        requests.add(scale)
        actual = if (scale == null) inactive else actual.copy(active = true, scale = minOf(3.5f, scale.toFloat()))
        true
    }

    private fun change(target: Int?) = control.confirm(session, target, control.review(session, target))

    @Test fun reportsTheDeviceScaleAndResetsOnlyTheSameSession() {
        assertEquals(3.5f, change(4).state.scale)
        assertTrue(control.status(session).controlled)
        assertFalse(control.status(Any()).controlled)
        assertThrows(KeecoDeviceData.Refused::class.java) { control.review(Any(), null) }
        assertTrue(change(2).controlled)
        assertFalse(change(null).state.active)
        assertEquals(listOf(4, 2, null), requests)
    }

    @Test fun neverTakesOverAnActiveMagnifierEvenAtUnitScale() {
        actual = inactive.copy(active = true)
        for (target in listOf(2, null))
            assertThrows(KeecoDeviceData.Refused::class.java) { change(target) }
        assertTrue(requests.isEmpty())
    }

    @Test fun changingModeOrScaleDuringReviewCancelsWithoutRestoringOverTheUser() {
        change(3)
        val reviewed = control.review(session, 4)
        actual = actual.copy(mode = 2)
        assertThrows(KeecoDeviceData.Refused::class.java) { control.confirm(session, 4, reviewed) }
        control.releaseUnless { false }
        assertEquals(listOf(3), requests)
        assertTrue(actual.active)
    }

    @Test fun userTakingOverAndReturningToTheSameScaleDoesNotRestoreControl() {
        change(2)
        control.observed(actual.copy(scale = 3f))
        control.observed(actual)
        assertFalse(control.status(session).controlled)
        assertThrows(KeecoDeviceData.Refused::class.java) { change(null) }
        control.releaseUnless { false }
        assertTrue(actual.active)
    }

    @Test fun expiredTicketRestoresOnlyAnUnchangedScreen() {
        change(3)
        control.releaseUnless { it === session }
        assertTrue(actual.active)
        control.releaseUnless { false }
        assertFalse(actual.active)
        change(2)
        actual = actual.copy(scale = 4f)
        control.releaseUnless { false }
        assertEquals(4f, actual.scale)
        assertEquals(listOf(3, null, 2), requests)
    }

    @Test fun aRequestWithoutActualActivationIsNotSuccess() {
        for (accepted in listOf(false, true)) {
            val rejected = KeecoMagnifierControl({ inactive }) { accepted }
            assertThrows(KeecoDeviceData.Refused::class.java) {
                rejected.confirm(session, 2, rejected.review(session, 2))
            }
            assertFalse(rejected.observing)
        }
    }
}
