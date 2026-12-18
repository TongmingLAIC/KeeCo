package ac.cn.tlaic.keeco.trusted

import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.security.MessageDigest
import javax.crypto.KeyGenerator
import kotlin.io.path.createTempFile
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class TrustedScriptCacheTest {
    @Test fun packagedBytecodeMustMatchTheLibraryEngineSourceAndPayload() {
        val source = ByteArray(32) { it.toByte() }
        val compiled = byteArrayOf(1, 2, 3)
        val output = ByteArrayOutputStream()
        DataOutputStream(output).use {
            it.writeUTF("keeco-apk-qbc-1")
            it.writeUTF("library")
            it.writeUTF("engine")
            it.write(source)
            it.write(MessageDigest.getInstance("SHA-256").digest(compiled))
            it.writeInt(compiled.size)
            it.write(compiled)
        }
        val asset = output.toByteArray()
        fun load(bytes: ByteArray = asset, library: String = "library", engine: String = "engine",
                 digest: ByteArray = source) =
            TrustedScriptCache.readPackaged(DataInputStream(bytes.inputStream()), library, engine, digest)
        assertContentEquals(compiled, load())
        assertNull(load(library = "other"))
        assertNull(load(engine = "other"))
        assertNull(load(digest = source.reversedArray()))
        assertNull(load(asset.copyOf().also { it[it.lastIndex] = 4 }))
        assertNull(load(asset + byteArrayOf(0)))
    }

    @Test fun interruptedEvaluationDiscardsBytecodeAndSkipsCacheOnce() {
        val marker = createTempFile().toFile()
        try {
            var discarded = false
            assertFalse(TrustedScriptCache.beginEvaluation(marker) { discarded = true })
            assertTrue(discarded)
            assertTrue(TrustedScriptCache.beginEvaluation(marker) { error("already discarded") })
            assertTrue(marker.isFile)
        } finally {
            marker.delete()
        }
    }

    @Test fun onlyAuthenticatesTheSameEngineSourceAndBytecode() {
        val keys = KeyGenerator.getInstance("HmacSHA256")
        val key = keys.generateKey()
        val scope = "1.0.15-android-arm64".toByteArray()
        val source = ByteArray(32) { it.toByte() }
        val compiled = byteArrayOf(1, 2, 3)
        val tag = TrustedScriptCache.authenticate(key, scope, source, compiled)
        assertContentEquals(tag, TrustedScriptCache.authenticate(key, scope, source, compiled.copyOf()))
        assertFalse(tag.contentEquals(TrustedScriptCache.authenticate(keys.generateKey(), scope, source, compiled)))
        assertFalse(tag.contentEquals(TrustedScriptCache.authenticate(key, "x86".toByteArray(), source, compiled)))
        assertFalse(tag.contentEquals(TrustedScriptCache.authenticate(key, scope, source.reversedArray(), compiled)))
        assertFalse(tag.contentEquals(TrustedScriptCache.authenticate(key, scope, source, compiled.copyOf(2))))
    }
}
