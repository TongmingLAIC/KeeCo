package ac.cn.tlaic.keeco

import org.junit.Assert.*
import org.junit.Test

class KeecoLauncherTest {
    @Test fun launcherOnlyAddressesFixedDraftActionsAndNeverReusesTaskApproval() {
        val targets = KeecoDestination.entries
        assertEquals(listOf("keeco-home", "keeco-photo", "keeco-photos", "keeco-file"), targets.map { it.id })
        assertEquals(listOf(null, "draftPhoto", "draftPhotos", "draftFile"), targets.map { it.event })
        assertEquals(4, targets.map { it.tile }.distinct().size)
        val actions = setOf("launcher.status", "shortcut.pin", "widget.pin", "tile.add")
        assertTrue(KeecoSystemTask.actions.containsAll(actions))
        assertTrue(KeecoDeviceData.approvable.intersect(actions).isEmpty())
    }
}
