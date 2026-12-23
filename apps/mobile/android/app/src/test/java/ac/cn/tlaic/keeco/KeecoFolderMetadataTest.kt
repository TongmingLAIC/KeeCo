package ac.cn.tlaic.keeco

import android.content.Intent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.IOException

class KeecoFolderMetadataTest {
    @Test fun pickedOriginalNeedsAPersistableReadGrantForOneFile() {
        val read = Intent.FLAG_GRANT_READ_URI_PERMISSION
        val persist = Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
        assertTrue(KeecoSelectedDocuments.supports(read or persist))
        assertFalse(KeecoSelectedDocuments.supports(read))
        assertFalse(KeecoSelectedDocuments.supports(persist or Intent.FLAG_GRANT_WRITE_URI_PERMISSION))
        assertFalse(KeecoSelectedDocuments.supports(read or persist or Intent.FLAG_GRANT_PREFIX_URI_PERMISSION))
    }

    @Test fun editorRequiresOneDocumentWithBothGrantsAndNoPrefix() {
        val read = Intent.FLAG_GRANT_READ_URI_PERMISSION
        val write = Intent.FLAG_GRANT_WRITE_URI_PERMISSION
        assertTrue(KeecoDeviceFolders.singleFileGrant(read or write, false))
        assertFalse(KeecoDeviceFolders.singleFileGrant(read, false))
        assertFalse(KeecoDeviceFolders.singleFileGrant(write, false))
        assertFalse(KeecoDeviceFolders.singleFileGrant(read or write, true))
        assertFalse(KeecoDeviceFolders.singleFileGrant(read or write or Intent.FLAG_GRANT_PREFIX_URI_PERMISSION, false))
    }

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
