package ac.cn.tlaic.keeco

import org.junit.Assert.assertEquals
import org.junit.Assert.fail
import org.junit.Test
import java.io.IOException

class KeecoFolderMetadataTest {
    @Test fun temporaryFailureOnlyAffectsTheOfflineLabel() {
        val labels = listOf("Local", null, "Archive").map { label ->
            KeecoDeviceFolders.displayName(false) { label ?: throw IOException("offline") }
        }
        assertEquals(listOf("Local", "文件夹名称不可用", "Archive"), labels)
        assertEquals("文件夹名称不可用", KeecoDeviceFolders.displayName(false) { " " })
    }

    private fun refused(code: String, check: () -> String) {
        try {
            check()
            fail("expected refusal")
        } catch (failure: KeecoDeviceData.Refused) {
            assertEquals(code, failure.code)
        }
    }

    @Test fun missingOrUnreadableNamesCannotBecomeConfirmationTargets() {
        refused("folder_unavailable") { KeecoDeviceFolders.displayName(true) { null } }
        refused("folder_unavailable") { KeecoDeviceFolders.displayName(true) { throw IOException("offline") } }
        assertEquals("Local", KeecoDeviceFolders.displayName(true) { "Local" })
    }

    @Test fun metadataFallbackNeverMasksPermissionOrSessionFailure() {
        refused("folder_unavailable") { KeecoDeviceFolders.displayName(false) { throw SecurityException() } }
        refused("folder_session_expired") {
            KeecoDeviceFolders.displayName(false) { throw KeecoDeviceData.Refused("folder_session_expired") }
        }
    }
}
