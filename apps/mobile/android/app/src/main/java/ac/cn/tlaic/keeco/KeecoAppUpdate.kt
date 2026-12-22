package ac.cn.tlaic.keeco

import ac.cn.tlaic.keeco.trusted.TrustedWire
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.annotation.MainThread
import androidx.core.content.FileProvider
import androidx.lifecycle.Lifecycle
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileNotFoundException
import java.io.InputStream
import java.io.OutputStream
import java.net.URL
import java.security.MessageDigest
import javax.net.ssl.HttpsURLConnection

internal data class AndroidRelease(
    val version: String, val build: Long, val notes: String?, val path: String,
    val bytes: Long, val sha256: String
) {
    companion object {
        fun parse(json: String, channel: String): AndroidRelease {
            val data = TrustedWire.parse(json) as Map<*, *>
            val keys = setOf("schemaVersion", "platform", "channel", "version", "build", "path", "bytes", "sha256")
            require(data.keys == keys || (data.keys == keys + "notes" && data["notes"] is String))
            require(data["schemaVersion"] == 1L && data["platform"] == "android" && data["channel"] == channel)
            val version = data["version"] as String
            require(version.length <= 64 && version.matches(Regex("""\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?""")))
            require(channel == "beta" || '-' !in version.substringBefore('+'))
            val path = "/downloads/mobile/android/v$version/KeeCo-$version-android-production.apk"
            require(data["path"] == path)
            val build = data["build"] as Long
            val bytes = data["bytes"] as Long
            val sha256 = data["sha256"] as String
            val notes = data["notes"] as String?
            require(build in 1..2_100_000_000L && bytes in 1..512L * 1024 * 1024)
            require(sha256.matches(Regex("[0-9a-f]{64}")) && (notes?.length ?: 0) <= 2000)
            return AndroidRelease(version, build, notes, path, bytes, sha256)
        }
    }

    fun verifyApk(input: InputStream, output: OutputStream? = null, progress: (Int) -> Unit = {}) {
        val digest = MessageDigest.getInstance("SHA-256")
        val seconds = if (output == null) 20 else 30 * 60
        val count = copyBounded(input, output, bytes, seconds) { buffer, size, total ->
            digest.update(buffer, 0, size)
            progress((total * 100 / bytes).toInt().coerceAtMost(99))
        }
        check(count == bytes && digest.digest().toHexString() == sha256)
    }
}

private fun copyBounded(
    input: InputStream, output: OutputStream?, limit: Long, seconds: Int,
    onChunk: (ByteArray, Int, Long) -> Unit = { _, _, _ -> }
): Long {
    val start = System.nanoTime()
    val buffer = ByteArray(64 * 1024)
    var total = 0L
    while (true) {
        val n = input.read(buffer)
        if (n < 0) return total
        total += n
        check(total <= limit && System.nanoTime() - start < seconds * 1_000_000_000L)
        output?.write(buffer, 0, n)
        onChunk(buffer, n, total)
    }
}

internal object KeecoAppUpdate {
    private const val channel = BuildConfig.KEECO_UPDATE_CHANNEL
    private const val manifestLimit = 32L * 1024
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    private data class State(
        val phase: String, val release: AndroidRelease? = null, val apk: File? = null,
        val error: String? = null
    ) {
        fun view() = buildMap<String, Any> {
            put("platform", "android")
            put("channel", channel)
            put("currentVersion", BuildConfig.VERSION_NAME)
            put("currentBuild", BuildConfig.VERSION_CODE)
            put("phase", phase)
            release?.let {
                put("version", it.version)
                put("build", it.build)
                it.notes?.let { notes -> put("notes", notes) }
            }
            if (phase == "downloading") put("percent", progress)
            error?.let { put("error", it) }
        }
    }

    private var state = State("idle")
    private var installing = false
    @Volatile private var progress = 0

    @MainThread fun handle(
        host: ComponentActivity, action: String, currentFrame: () -> Boolean, respond: (Map<String, Any>) -> Unit
    ) {
        // The public update feed only distributes the standard application identity.
        if (KeecoDevicePolicy.managed) return respond(State("error", error = "unavailable").view())
        val previous = state
        if (installing || previous.phase == "checking" || previous.phase == "downloading") return respond(previous.view())
        when (action) {
            "status" -> if (previous.phase == "permission" && runCatching { canInstall(host) }.getOrDefault(false)) {
                state = previous.copy(phase = "downloaded")
            }
            "check" -> {
                state = State("checking")
                scope.launch {
                    state = try {
                        val candidate = withContext(Dispatchers.IO) { fetchRelease() }
                        if (candidate.build > BuildConfig.VERSION_CODE) State("available", candidate)
                        else State("current")
                    } catch (_: FileNotFoundException) {
                        State("error", error = "unavailable")
                    } catch (_: Exception) {
                        State("error", error = "check")
                    }
                }
            }
            "download" -> {
                val release = previous.release ?: return respond(previous.view())
                if (previous.apk != null) return respond(previous.view())
                val context = host.applicationContext
                progress = 0
                state = State("downloading", release)
                scope.launch {
                    state = try {
                        val apk = withContext(Dispatchers.IO) { download(context, release) }
                        State("downloaded", release, apk)
                    } catch (_: Exception) {
                        State("error", release, error = "download")
                    }
                }
            }
            "install" -> {
                val release = previous.release ?: return respond(previous.view())
                val apk = previous.apk ?: return respond(previous.view())
                installing = true
                scope.launch {
                    // Permission settings can leave a long gap between download and handoff.
                    val verified = withContext(Dispatchers.IO) {
                        runCatching { apk.inputStream().use { release.verifyApk(it) } }.isSuccess
                    }
                    state = if (!verified) State("error", release, error = "download")
                    else try {
                        check(currentFrame())
                        State(install(host, apk), release, apk)
                    } catch (_: Exception) {
                        State("error", release, apk, "install")
                    }
                    installing = false
                    respond(state.view())
                }
                return
            }
        }
        respond(state.view())
    }

    private fun fetchRelease(): AndroidRelease {
        val body = ByteArrayOutputStream()
        get("/downloads/mobile/channels/$channel/android.json", manifestLimit) {
            copyBounded(it, body, manifestLimit, 30)
        }
        return AndroidRelease.parse(body.toByteArray().decodeToString(throwOnInvalidSequence = true), channel)
    }

    private fun get(path: String, limit: Long, read: (InputStream) -> Unit) {
        val connection = URL(BuildConfig.KEECO_UPDATE_ORIGIN + path).openConnection() as HttpsURLConnection
        try {
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            connection.connectTimeout = 10_000
            connection.readTimeout = 15_000
            connection.setRequestProperty("Accept-Encoding", "identity")
            val status = connection.responseCode
            if (status == 404 || status == 410) throw FileNotFoundException()
            check(status == 200 && connection.contentLengthLong <= limit)
            connection.inputStream.use(read)
        } finally {
            connection.disconnect()
        }
    }

    private fun download(context: Context, release: AndroidRelease): File {
        val directory = File(context.cacheDir, "updates").apply { mkdirs() }
        directory.listFiles()?.forEach { it.delete() }
        val apk = File.createTempFile("keeco-", ".apk", directory)
        try {
            get(release.path, release.bytes) { input ->
                apk.outputStream().use { output -> release.verifyApk(input, output) { progress = it } }
            }
            check(apk.setReadOnly())
            verifyPackage(context, apk, release)
            return apk
        } catch (failure: Exception) {
            apk.delete()
            throw failure
        }
    }

    @Suppress("DEPRECATION")
    private fun verifyPackage(context: Context, apk: File, release: AndroidRelease) {
        val manager = context.packageManager
        val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
        fun PackageInfo.signer() = checkNotNull(
            if (Build.VERSION.SDK_INT >= 28) signingInfo?.apkContentsSigners?.singleOrNull()
            else signatures?.singleOrNull()
        )
        fun PackageInfo.build() = if (Build.VERSION.SDK_INT >= 28) longVersionCode else versionCode.toLong()
        val current = manager.getPackageInfo(context.packageName, flags)
        val candidate = checkNotNull(manager.getPackageArchiveInfo(apk.path, flags))
        check(candidate.packageName == current.packageName && candidate.versionName == release.version)
        check(candidate.build() == release.build && release.build > current.build())
        check(checkNotNull(candidate.applicationInfo).flags and ApplicationInfo.FLAG_DEBUGGABLE == 0)
        check(candidate.signer() == current.signer())
    }

    private fun canInstall(host: ComponentActivity) =
        Build.VERSION.SDK_INT < 26 || host.packageManager.canRequestPackageInstalls()

    @Suppress("DEPRECATION")
    private fun install(host: ComponentActivity, apk: File): String {
        check(host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED))
        val manager = host.packageManager
        if (Build.VERSION.SDK_INT >= 26 && !canInstall(host)) {
            host.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + host.packageName)))
            return "permission"
        }
        val uri = FileProvider.getUriForFile(host, host.packageName + ".fileprovider", apk)
        val intent = Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        // Limit this one-file grant to a system APK handler.
        val flags = PackageManager.MATCH_DEFAULT_ONLY or PackageManager.MATCH_SYSTEM_ONLY
        val installer = manager.queryIntentActivities(intent, flags).first { it.activityInfo.exported }.activityInfo
        host.startActivity(intent.setClassName(installer.packageName, installer.name))
        return "opened"
    }
}
