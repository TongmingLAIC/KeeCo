package ac.cn.tlaic.keeco

import org.junit.Assert.*
import org.junit.Test

class KeecoHealthTest {
    @Test fun originsAreBoundedAndRepeatedNamesDoNotImplyOmission() {
        val origins = HealthOrigins()
        val expected = (1..12).map { "org.example.source$it" }
        expected.forEach { origins.add(it); origins.add(it) }
        assertEquals(expected.sorted(), origins.values)
        assertFalse(origins.truncated)
        origins.add("org.example.extra")
        assertTrue(origins.truncated)
        assertEquals(expected.sorted(), origins.values)
    }

    @Test fun missingAndMalformedOriginsAreNotDisclosed() {
        val origins = HealthOrigins()
        assertTrue(origins.truncated)
        listOf(null, "", "a".repeat(256), "org.fake\u202esource", "id\n", ".missing", "a..b", "me/../id",
            "entity display name", "a.\u0000", "a.\u2066").forEach(origins::add)
        assertTrue(origins.values.isEmpty())
        origins.add("android")
        assertEquals(listOf("android"), origins.values)
        assertTrue(origins.truncated)
    }

    @Test fun longestValidIdentifierIsPreserved() {
        val origins = HealthOrigins()
        val name = "org.example." + "s".repeat(243)
        origins.add(name)
        assertFalse(origins.truncated)
        assertEquals(listOf(name), origins.values)
    }
}
