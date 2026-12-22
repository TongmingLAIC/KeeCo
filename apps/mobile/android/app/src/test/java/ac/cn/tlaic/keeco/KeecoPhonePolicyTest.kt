package ac.cn.tlaic.keeco

import org.junit.Assert.*
import org.junit.Test

class KeecoPhonePolicyTest {
    @Test fun externalNumbersNeverActivatePostDialOrNetworkCodes() {
        assertEquals("+12025550141", KeecoPhonePolicy.external("+1 (202) 555-0141"))
        assertEquals("000", KeecoPhonePolicy.external("000"))
        listOf("*21*123#", "12;3", "#", "123,4", "+", "12+34", "tel:2025550141", "١١١",
            "1".repeat(33), "100\n", "0\u202e0", "5?body=6", null).forEach {
            assertEquals("", KeecoPhonePolicy.external(it))
        }
    }

    @Test fun manualKeysAreBoundedAndNeverAcceptSeparators() {
        assertEquals("+1", KeecoPhonePolicy.append("+", '1'))
        assertEquals("1", KeecoPhonePolicy.append("1", '+'))
        assertEquals("1", KeecoPhonePolicy.append("1", ';'))
        assertEquals("1".repeat(32), KeecoPhonePolicy.append("1".repeat(32), '1'))
        assertTrue(KeecoPhonePolicy.callable("112"))
        assertTrue(KeecoPhonePolicy.callable("+12025550140"))
        assertFalse(KeecoPhonePolicy.callable("#"))
        assertFalse(KeecoPhonePolicy.callable("123;4"))
        assertFalse(KeecoPhonePolicy.callable("1".repeat(33)))
        assertFalse(KeecoPhonePolicy.callable(""))
        assertFalse(KeecoPhonePolicy.key('+'))
        assertTrue(KeecoPhonePolicy.key('*'))
        assertTrue(KeecoPhonePolicy.key('#'))
    }

    @Test fun pluginApiCarriesNoCallControl() {
        assertEquals(setOf("phoneApp", "messageApp"), KeecoCommunicationRoles.actions.map { it.substringBefore('.') }.toSet())
        assertEquals(setOf("request", "status", "open", "settings"),
            KeecoCommunicationRoles.actions.map { it.substringAfter('.') }.toSet())
        assertEquals(8, KeecoCommunicationRoles.actions.size)
    }
}
