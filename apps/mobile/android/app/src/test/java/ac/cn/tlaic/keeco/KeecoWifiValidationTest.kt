package ac.cn.tlaic.keeco

import org.junit.Assert.*
import org.junit.Test

class KeecoWifiValidationTest {
    @Test fun namesUseUtf8ByteLimitsAndRejectAmbiguousText() {
        assertTrue(KeecoWifiSetup.validName("网络" + "x".repeat(26)))
        assertTrue(KeecoWifiSetup.validName("🌊".repeat(8)))
        assertFalse(KeecoWifiSetup.validName("网络" + "x".repeat(27)))
        for (value in listOf("", "  ", "a\u0000b", "x\ny", "a\u202Eb", "\uD800", "<unknown ssid>"))
            assertFalse(KeecoWifiSetup.validName(value))
    }

    @Test fun passphraseMustBePrintablePersonalNetworkText() {
        for (length in listOf(8, 16, 63)) assertTrue(KeecoWifiSetup.validPassphrase("x".repeat(length)))
        for (value in listOf("", "x".repeat(7), "x".repeat(64), " ".repeat(8), "世界".repeat(6), "x".repeat(8) + "\n"))
            assertFalse(KeecoWifiSetup.validPassphrase(value))
    }

    @Test fun verificationRequiresExplicitConsentAndAnExactReadableName() {
        val expected = KeecoWifiSetup.fingerprint("Network ")
        assertEquals("matched", KeecoWifiSetup.target(expected, "Network "))
        assertEquals("different", KeecoWifiSetup.target(expected, "Network"))
        assertEquals("different", KeecoWifiSetup.target(expected, "network "))
        assertEquals("unknown", KeecoWifiSetup.target(expected, null))
        assertEquals("unknown", KeecoWifiSetup.target(null, "Network "))
    }

    @Test fun onlyAnUnredactedQuotedNetworkNameCanBeCompared() {
        for (value in listOf(null, "", "414243", "<unknown ssid>", "\"<unknown ssid>\"", "\"\""))
            assertNull(KeecoWifiConnection.decoded(value))
        assertEquals("A B", KeecoWifiConnection.decoded("\"A B\""))
        assertEquals("414243", KeecoWifiConnection.decoded("\"414243\""))
    }
}
