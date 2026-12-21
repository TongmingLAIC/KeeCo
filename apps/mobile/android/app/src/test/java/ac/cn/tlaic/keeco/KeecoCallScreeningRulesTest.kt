package ac.cn.tlaic.keeco

import org.junit.Assert.*
import org.junit.Test

class KeecoCallScreeningRulesTest {
    private val rules = KeecoCallScreeningRules()
    private val rule = KeecoScreeningRule("test-0001", "+12025550140", "会议接入", "allow")

    @Test fun onlyExactNumberAndVisibleLabelsAreAllowed() {
        assertTrue(KeecoScreeningRule.validNumber("003"))
        assertTrue(KeecoScreeningRule.validNumber("+123456789012345"))
        for (value in listOf("12", "1".repeat(16), "12*", "123\n", "１２３", "tel:123", "12 3", "123;", "123ext"))
            assertFalse(KeecoScreeningRule.validNumber(value))
        for (label in listOf("x ", "", "\u202ehidden", "\n", "a".repeat(33)))
            assertThrows(IllegalArgumentException::class.java) { rule.copy(label = label) }
        assertThrows(IllegalArgumentException::class.java) { rule.copy(decision = "forward") }
    }

    @Test fun updatesReplaceOnlyTheSameNumberAndExpirePriorReferences() {
        val saved = rules.save(null, rule).hit(rule, "2026-01-01T00:00:00.000Z")
        val next = rule.copy(ref = "test-0002", decision = "reject")
        assertThrows(KeecoDeviceData.Refused::class.java) { saved.save(null, next) }
        assertThrows(KeecoDeviceData.Refused::class.java) { saved.save(rule.ref, next.copy(number = "2025550140")) }
        val edited = saved.save(rule.ref, next)
        assertTrue(edited.recent.isEmpty())
        assertEquals(next, edited.rule(next.ref))
        assertThrows(KeecoDeviceData.Refused::class.java) { edited.remove(rule.ref) }
        assertEquals(rules, edited.remove(next.ref))
    }

    @Test fun backgroundPermissionGuardDoesNotPauseIndependentGrants() {
        assertEquals(-1, KeecoCallScreeningRules.addedGrants(0, 3, 3, held = false))
        assertEquals(0, KeecoCallScreeningRules.addedGrants(0, -1, 0, held = true))
        assertEquals(0, KeecoCallScreeningRules.addedGrants(3, -1, 3, held = true))
        assertEquals(2, KeecoCallScreeningRules.addedGrants(1, -1, 3, held = true))
        assertEquals(1, KeecoCallScreeningRules.addedGrants(2, -1, 3, held = true))
        assertEquals(3, KeecoCallScreeningRules.addedGrants(0, -1, 3, held = true))
        assertEquals(0, KeecoCallScreeningRules.addedGrants(1, 2, 1, held = true))
        assertEquals(0, KeecoCallScreeningRules.addedGrants(0, 0, 2, held = true))
    }

    @Test fun hundredRulesAndTwentyHitsAreIndependentLimits() {
        var state = rules
        repeat(100) { i ->
            val item = rule.copy(ref = "rule-ref-$i", number = "55501$i")
            state = state.save(null, item).hit(item, i.toString())
        }
        assertEquals(100, state.rules.size)
        assertEquals(20, state.recent.size)
        assertEquals("99", state.recent.first().at)
        assertEquals("80", state.recent.last().at)
        assertEquals("screening_limit", assertThrows(KeecoDeviceData.Refused::class.java) { state.save(null, rule) }.code)
    }
}
