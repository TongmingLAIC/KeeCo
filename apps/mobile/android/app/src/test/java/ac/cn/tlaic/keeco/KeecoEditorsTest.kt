package ac.cn.tlaic.keeco

import org.junit.Assert.*
import org.junit.Test

class KeecoEditorsTest {
    @Test fun onlyTheVerifiedMissingCalendarBuildIsExcluded() {
        val image = "Android/sdk_phone64_arm64/emu64a:16/BE2A.250530.026.D1/13818094:userdebug/test-keys"
        val signer = "a40da80a59d170caa950cf15c18c454d47a39b26989d8b640ecd745ba71bf5dc"
        assertTrue(KeecoEditors.missingEditor(image, 36, signer))
        assertFalse(KeecoEditors.missingEditor(image.replace("13818094", "13818095"), 36, signer))
        assertFalse(KeecoEditors.missingEditor(image, 37, signer))
        assertFalse(KeecoEditors.missingEditor(image, 36, "0".repeat(64)))
    }
}
