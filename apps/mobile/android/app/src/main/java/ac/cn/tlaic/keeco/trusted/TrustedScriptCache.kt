package ac.cn.tlaic.keeco.trusted

import ac.cn.tlaic.keeco.BuildConfig
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Process
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.DataInputStream
import java.io.File
import java.io.InputStream
import java.nio.ByteOrder
import java.security.KeyStore
import java.security.MessageDigest
import javax.crypto.KeyGenerator
import javax.crypto.Mac
import javax.crypto.SecretKey

internal class TrustedScript private constructor(
    private val open: () -> InputStream, private val literal: String?
) {
    constructor(context: Context, path: String) : this({ context.assets.open(path) }, null)
    constructor(script: String) : this({ script.byteInputStream() }, script)

    fun text(): String = literal ?: DataInputStream(open()).use { input ->
        // AssetInputStream reports the exact remaining asset length.
        val bytes = ByteArray(input.available())
        input.readFully(bytes)
        check(input.read() == -1) { "trusted asset length mismatch" }
        String(bytes, Charsets.UTF_8)
    }

    // Bind bytecode to the installed source without materializing the JS string on a hit.
    fun digest(): ByteArray = DataInputStream(open()).use { input ->
        val hash = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(64 * 1024)
        var remaining = input.available()
        while (remaining > 0) {
            val count = minOf(remaining, buffer.size)
            input.readFully(buffer, 0, count)
            hash.update(buffer, 0, count)
            remaining -= count
        }
        check(input.read() == -1) { "trusted asset length mismatch" }
        hash.digest()
    }
}

/** QuickJS bytecode must be authenticated before the VM sees a single byte. */
internal class TrustedScriptCache private constructor(
    private val context: Context, script: TrustedScript, private val engine: String
) {
    private val file = AtomicFile(File(context.codeCacheDir, "keeco-trusted.qbc"))
    private val evaluating = File(context.codeCacheDir, "keeco-trusted.evaluating")
    private val identity = listOf(
        "keeco-qbc-1", context.packageName, BuildConfig.VERSION_NAME, BuildConfig.VERSION_CODE,
        BuildConfig.QUICKJS_LIBRARY_VERSION, engine, System.getProperty("os.arch"), Process.is64Bit(),
        Build.FINGERPRINT
    ).joinToString("\u0000").toByteArray() + signer(context)
    private val source = script.digest()

    fun packaged(): ByteArray? {
        if (!Process.is64Bit() || ByteOrder.nativeOrder() != ByteOrder.LITTLE_ENDIAN) return null
        // Only the signed native asset is trusted here. Writable cache files
        // must still pass the device-bound MAC in load().
        return try {
            DataInputStream(context.assets.open("keeco/trusted-identity.qbc")).use {
                readPackaged(it, BuildConfig.QUICKJS_LIBRARY_VERSION, engine, source)
            }
        } catch (_: Exception) { null }
    }

    private fun key(create: Boolean): SecretKey? {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val existing = store.getKey(KEY_ALIAS, null)
        if (existing != null || !create) return existing as? SecretKey
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_HMAC_SHA256, "AndroidKeyStore")
        generator.init(KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY)
            .setDigests(KeyProperties.DIGEST_SHA256).build())
        return generator.generateKey()
    }

    fun load(): ByteArray? = try {
        file.openRead().use { stream ->
            val size = stream.channel.size() - 32
            if (size !in 1..MAX_BYTES.toLong()) return null
            val input = DataInputStream(stream)
            val tag = ByteArray(32).also(input::readFully)
            val bytes = ByteArray(size.toInt()).also(input::readFully)
            if (input.read() != -1) return null
            val expected = authenticate(key(false) ?: return null, identity, source, bytes)
            bytes.takeIf { MessageDigest.isEqual(tag, expected) }
        }
    } catch (_: Exception) {
        null
    }

    fun store(bytes: ByteArray) {
        if (bytes.size !in 1..MAX_BYTES) return
        kotlin.concurrent.thread(isDaemon = true, name = "keeco-script-cache") {
            try {
                Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND)
                val tag = authenticate(key(true) ?: return@thread, identity, source, bytes)
                val stream = file.startWrite()
                try {
                    stream.write(tag)
                    stream.write(bytes)
                    file.finishWrite(stream)
                } catch (e: Exception) {
                    file.failWrite(stream)
                }
            } catch (_: Exception) {
                // No key or disk space: the next launch still has the APK source.
            }
        }
    }

    fun adopted() {
        evaluating.delete()
    }

    companion object {
        private const val KEY_ALIAS = "ac.cn.tlaic.keeco.script-cache.v1"
        private const val MAX_BYTES = BuildConfig.MAX_TRUSTED_BYTECODE_BYTES
        internal fun readPackaged(
            input: DataInputStream, library: String, engine: String, source: ByteArray
        ): ByteArray? {
            if (input.readUTF() != "keeco-apk-qbc-1" || input.readUTF() != library ||
                input.readUTF() != engine) return null
            if (!MessageDigest.isEqual(source, ByteArray(32).also(input::readFully))) return null
            val digest = ByteArray(32).also(input::readFully)
            val length = input.readInt()
            if (length !in 1..MAX_BYTES) return null
            val bytes = ByteArray(length).also(input::readFully)
            return bytes.takeIf { input.read() == -1 && MessageDigest.isEqual(digest, sha256(it)) }
        }

        fun open(context: Context, script: TrustedScript, engine: String): TrustedScriptCache? {
            // Leave room for both the compiler output and the rest of the UI.
            val runtime = Runtime.getRuntime()
            if (runtime.maxMemory() - runtime.totalMemory() + runtime.freeMemory() < MAX_BYTES * 2) return null
            return try {
                TrustedScriptCache(context, script, engine).takeIf {
                    beginEvaluation(it.evaluating) { it.file.delete() }
                }
            } catch (_: Exception) { null }
        }

        // A native VM crash bypasses Kotlin exceptions. On the next launch
        // discard that bytecode and evaluate the APK source directly.
        internal fun beginEvaluation(marker: File, discard: () -> Unit): Boolean {
            if (marker.createNewFile()) return true
            discard()
            marker.delete()
            return false
        }

        @Suppress("DEPRECATION")
        private fun signer(context: Context): ByteArray {
            val manager = context.packageManager
            val signatures = if (Build.VERSION.SDK_INT >= 28) {
                manager.getPackageInfo(context.packageName, PackageManager.GET_SIGNING_CERTIFICATES)
                    .signingInfo?.apkContentsSigners
            } else {
                manager.getPackageInfo(context.packageName, PackageManager.GET_SIGNATURES).signatures
            }
            return sha256(checkNotNull(signatures?.singleOrNull()).toByteArray())
        }

        private fun sha256(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes)

        internal fun authenticate(key: SecretKey, identity: ByteArray, source: ByteArray, code: ByteArray): ByteArray =
            Mac.getInstance("HmacSHA256").run {
                init(key)
                update(identity)
                update(source)
                doFinal(sha256(code))
            }
    }
}
