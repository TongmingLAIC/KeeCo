package ac.cn.tlaic.keeco

import org.junit.Assert.*
import org.junit.Test

class KeecoBluetoothTest {
    @Test fun noAddressOrControlCharactersInNames() {
        for (value in listOf(null, " ", "aa:bb:cc:dd:ee:ff", "AA-bb-CC-dd-EE-ff", "Device AABBCCDDEEFF",
            "AA:BB:CC:\u200fDD:EE:FF", "ＡＡ：ＢＢ：ＣＣ：ＤＤ：ＥＥ：ＦＦ"))
            assertEquals("未命名设备", KeecoBluetoothData.name(value))
        assertEquals("Kee Battery", KeecoBluetoothData.name(" Kee\n\u202eBattery\t"))
        val long = "x".repeat(199)
        assertEquals(long, KeecoBluetoothData.name(long + "🔋"))
        assertEquals(500, KeecoBluetoothData.name("x".repeat(501), 500).length)
        assertEquals("未命名设备", KeecoBluetoothData.name(long + " aa:bb:cc:dd:ee:ff"))
    }
    @Test fun nearbyOnlyIncludesAValidReading() {
        val named = checkNotNull(KeecoBluetoothData.nearby("Bench", -62))
        assertEquals("Bench", named.name)
        assertEquals(-62, named.rssi)
        assertNull(KeecoBluetoothData.nearby("No signal", 127))
        assertNull(KeecoBluetoothData.nearby("Below range", -128))
    }
    @Test fun onlySingleBytePercentagesAreBatteryLevels() {
        for (value in listOf(0, 73, 100)) assertEquals(value, KeecoBluetoothData.battery(byteArrayOf(value.toByte())))
        for (payload in listOf(null, byteArrayOf(), byteArrayOf(101), byteArrayOf(-1), byteArrayOf(5, 0)))
            assertNull(KeecoBluetoothData.battery(payload))
    }
    @Test fun batteryLevelsStayBoundToTheirRequestedInstance() {
        val left = Any()
        val right = Any()
        val reads = KeecoBatteryReadings(listOf(left, right))
        assertSame(left, reads.next)
        assertFalse(reads.accept(right, 99))
        assertFalse(reads.accept(left, null))
        assertFalse(reads.accept(left, 101))
        assertTrue(reads.accept(left, 0))
        assertSame(right, reads.next)
        assertFalse(reads.accept(left, 98))
        assertTrue(reads.accept(right, 100))
        assertNull(reads.next)
        assertFalse(reads.accept(right, 100))
        assertTrue(runCatching { KeecoBatteryReadings(emptyList<Any>()) }.isFailure)
        assertTrue(runCatching { KeecoBatteryReadings(List(9) { Any() }) }.isFailure)
    }
}
