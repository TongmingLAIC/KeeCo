package ac.cn.tlaic.keeco.trusted

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class HeapPressureTest {
    @Test fun flatProcessHeapBacksOffWithoutMaskingGrowth() {
        val mib = 1024L * 1024
        val pressure = TrustedQuickJsEngine.HeapPressure()
        assertFalse(pressure.needsCollection(144 * mib - 1, 0))
        assertTrue(pressure.needsCollection(144 * mib, 0))
        for (retained in listOf(192 * mib - 1, 192 * mib, 200 * mib)) {
            pressure.collected(retained, 0)
            assertFalse(pressure.needsCollection(retained, 20_000_000))
            assertTrue(pressure.needsCollection(retained + 1, 20_000_000))
            assertTrue(pressure.needsCollection(retained, 1_000_000_000))
        }
        pressure.collected(160 * mib, 0)
        assertFalse(pressure.needsCollection(176 * mib - 1, 20_000_000))
        assertTrue(pressure.needsCollection(176 * mib, 20_000_000))
    }
}
