package ac.cn.tlaic.keeco

import org.junit.Assert.*
import org.junit.Test

class KeecoInterruptionTest {
    @Test fun unknownInterruptionFilterIsNotTreatedAsEnabled() {
        assertEquals("unknown" to null, KeecoDeviceSettings.interruption(0))
        assertEquals("unknown" to null, KeecoDeviceSettings.interruption(-10))
        assertEquals("all" to false, KeecoDeviceSettings.interruption(1))
        assertEquals("priority" to true, KeecoDeviceSettings.interruption(2))
        assertEquals("none" to true, KeecoDeviceSettings.interruption(3))
        assertEquals("alarms" to true, KeecoDeviceSettings.interruption(4))
    }
}
