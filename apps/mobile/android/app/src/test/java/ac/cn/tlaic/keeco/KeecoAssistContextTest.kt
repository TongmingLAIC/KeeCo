package ac.cn.tlaic.keeco

import org.junit.Assert.*
import org.junit.Test

class KeecoAssistContextTest {
    @Test fun onlyAllowListedPlainTextAndPackageIdentifiersAreOffered() {
        assertEquals(listOf("com.example.notes", "摘录\n内容"), KeecoAssistContext
            .options("com.example.notes", "摘录\n内容").map { it.second })
        assertTrue(KeecoAssistContext.options(null, null).isEmpty())
        assertTrue(KeecoAssistContext.options("invalid.app\n", " ").isEmpty())
        assertTrue(KeecoAssistContext.options("https://test", "\u202ehidden").isEmpty())
        assertTrue(KeecoAssistContext.options("app", "\u0000text").none { it.second.contains("text") })
    }

    @Test fun neverTruncatesContextOrAdmitsAssistantToolsForApproval() {
        val limit = "🤔".repeat(1000)
        assertEquals(limit, KeecoAssistContext.options(null, limit).single().second)
        assertTrue(KeecoAssistContext.options(null, limit + "x").isEmpty())
        assertTrue(KeecoAssistant.actions.intersect(KeecoDeviceData.approvable).isEmpty())
    }
}
