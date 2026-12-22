package ac.cn.tlaic.keeco

import org.junit.Assert.*
import org.junit.Test

class KeecoLocationFixTest {
    @Test fun boundsBeforeGeocodingAndNeverIncreasesAccuracy() {
        val rounded = KeecoLocationFix.limit(12.34567, -23.125, 4.0, false)
        assertEquals(12.35, rounded.latitude, 0.0)
        assertEquals(-23.12, rounded.longitude, 0.0)
        assertEquals(1000.0, rounded.accuracyMeters, 0.0)
        assertFalse(rounded.precise)
        assertEquals(1400.0, KeecoLocationFix.limit(0.0, 0.0, 1400.0, false).accuracyMeters, 0.0)
    }

    @Test fun preciseCoordinatesRequireAnExplicitlyAllowedFix() {
        val fix = KeecoLocationFix.limit(12.34567, -23.125, 4.0, true)
        assertEquals(12.34567, fix.latitude, 0.0)
        assertEquals(-23.125, fix.longitude, 0.0)
        assertEquals(4.0, fix.accuracyMeters, 0.0)
        assertTrue(fix.precise)
    }

    @Test fun invalidCoordinatesAreRejectedBeforeRounding() {
        assertTrue(runCatching { KeecoLocationFix.limit(90.0001, -23.125, 4.0, false) }.isFailure)
        assertTrue(runCatching { KeecoLocationFix.limit(5.0, Double.NaN, 4.0, true) }.isFailure)
    }
}
