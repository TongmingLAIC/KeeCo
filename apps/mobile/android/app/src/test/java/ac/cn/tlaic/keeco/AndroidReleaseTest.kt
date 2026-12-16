package ac.cn.tlaic.keeco

import ac.cn.tlaic.keeco.trusted.TrustedWire
import java.io.ByteArrayOutputStream
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFails

class AndroidReleaseTest {
    private val manifest = mapOf(
        "schemaVersion" to 1, "channel" to "stable", "platform" to "android",
        "version" to "0.6.2", "build" to 62, "bytes" to 3,
        "sha256" to "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        "path" to "/downloads/mobile/android/v0.6.2/KeeCo-0.6.2-android-production.apk"
    )

    @Test
    fun onlyAcceptsBoundedReleasesForTheChosenChannelAndExactVersionPath() {
        for (change in listOf(
            "platform" to "ios", "channel" to "beta", "path" to "/other.apk",
            "url" to "https://example.com", "bytes" to 536870913, "notes" to "a".repeat(2001),
            "build" to 0, "sha256" to "invalid"
        )) assertFails { AndroidRelease.parse(TrustedWire.write(manifest + change), "stable") }
        val prerelease = TrustedWire.write(manifest).replace("0.6.2", "0.6.2-beta.1")
        assertFails { AndroidRelease.parse(prerelease, "stable") }
        assertEquals(62L, AndroidRelease.parse(prerelease.replace("stable", "beta"), "beta").build)
    }

    @Test
    fun rejectsWrongLengthOrHashBeforePackageInspection() {
        val release = AndroidRelease.parse(TrustedWire.write(manifest), "stable")
        fun copy(body: String) = ByteArrayOutputStream().also { output ->
            release.verifyApk(body.byteInputStream(), output)
        }.toString("UTF-8")
        assertEquals("abc", copy("abc"))
        for (invalid in listOf("ab", "abcd", "abd")) assertFails { copy(invalid) }
        assertFails { release.verifyApk("abd".byteInputStream()) }
    }
}
