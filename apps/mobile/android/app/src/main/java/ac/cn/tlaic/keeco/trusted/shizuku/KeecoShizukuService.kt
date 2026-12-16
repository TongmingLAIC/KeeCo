package ac.cn.tlaic.keeco.trusted.shizuku

import android.content.Context
import android.content.pm.PackageManager
import android.os.Binder
import android.os.Build
import android.os.IBinder
import android.os.Process
import android.os.SystemClock
import org.json.JSONArray
import org.json.JSONObject

/** Runs in Shizuku's shell UserService, not KeeCo's app or Cordis process. No shell command API. */
class KeecoShizukuService(private val context: Context) : IKeecoDeviceExecution.Stub() {
    private val guard = ShizukuSessionGuard(context.applicationInfo.uid, Process.myUid())
    private var owner: IBinder? = null
    private val screen by lazy { ShizukuScreen(context) }
    private val death = IBinder.DeathRecipient { stop() }
    @Synchronized override fun connect(token: IBinder, secret: String) {
        guard.connect(Binder.getCallingUid(), secret)
        token.linkToDeath(death, 0)
        owner = token
    }
    @Synchronized override fun query(secret: String, sequence: Long, deadlineElapsedMs: Long, request: String): String {
        guard.check(Binder.getCallingUid(), secret, sequence, SystemClock.elapsedRealtime(), deadlineElapsedMs)
        require(request.toByteArray(Charsets.UTF_8).size <= 8192) { "request_too_large" }
        val input = JSONObject(request)
        val result = when (input.getString("kind")) {
            "system-info" -> {
                require(input.length() == 1)
                JSONObject().put("kind", "system-info").put("sdk", Build.VERSION.SDK_INT)
                    .put("release", Build.VERSION.RELEASE.take(128)).put("securityPatch", Build.VERSION.SECURITY_PATCH.take(128))
            }
            "package-info" -> {
                require(input.length() == 2)
                val names = input.getJSONArray("packages")
                require(names.length() in 1..16)
                val seen = HashSet<String>()
                val packages = JSONArray()
                for (i in 0 until names.length()) {
                    require(SystemClock.elapsedRealtime() < deadlineElapsedMs) { "expired" }
                    val name = names.getString(i)
                    require(name.length <= 200 && name.matches(Regex("[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+")) && seen.add(name))
                    val item = JSONObject().put("packageName", name)
                    try {
                        // The UserService uses the shell context for user 0; no requested user/flags/paths.
                        // An unsupported ROM attribution/context fails the query; never fall back to shell.
                        @Suppress("DEPRECATION") val info = context.packageManager.getPackageInfo(name, 0)
                        @Suppress("DEPRECATION") val version = if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong()
                        item.put("found", true).put("versionName", info.versionName?.take(256) ?: JSONObject.NULL)
                            .put("versionCode", version.toString()).put("enabled", info.applicationInfo?.enabled == true)
                    } catch (_: PackageManager.NameNotFoundException) { item.put("found", false) }
                    packages.put(item)
                }
                JSONObject().put("kind", "package-info").put("packages", packages)
            }
            else -> throw IllegalArgumentException("unsupported_query")
        }
        require(SystemClock.elapsedRealtime() < deadlineElapsedMs) { "expired" }
        return result.toString().also { require(it.toByteArray(Charsets.UTF_8).size <= 32768) }
    }
    override fun execute(secret: String, sequence: Long, deadlineElapsedMs: Long, request: String): String {
        guard.check(Binder.getCallingUid(), secret, sequence, SystemClock.elapsedRealtime(), deadlineElapsedMs)
        require(context.packageName == "ac.cn.tlaic.keeco.acceptance.shizuku" &&
            context.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_TEST_ONLY != 0 && Build.VERSION.SDK_INT == 31)
        require(request.toByteArray(Charsets.UTF_8).size <= 65536)
        val identity = Binder.clearCallingIdentity()
        try { return screen.execute(JSONObject(request), deadlineElapsedMs).toString().also { require(it.toByteArray(Charsets.UTF_8).size <= 65536) } }
        catch (error: Exception) {
            // This screen adapter is currently admitted only in the dedicated TEST_ONLY package.
            android.util.Log.w("KeeCoDeviceExecution", "screen adapter failed", error)
            throw error
        }
        finally { Binder.restoreCallingIdentity(identity) }
    }
    override fun frame(secret: String, sequence: Long, deadlineElapsedMs: Long, frameRef: String): android.os.ParcelFileDescriptor {
        guard.check(Binder.getCallingUid(), secret, sequence, SystemClock.elapsedRealtime(), deadlineElapsedMs)
        require(frameRef.length <= 256)
        return screen.frame(frameRef)
    }
    override fun renewWindow(secret: String, sequence: Long, deadlineElapsedMs: Long, binding: String, fence: Long) {
        guard.check(Binder.getCallingUid(), secret, sequence, SystemClock.elapsedRealtime(), deadlineElapsedMs)
        require(binding.length <= 2048 && fence >= 0)
        screen.renew(JSONObject(binding), fence)
    }
    /** One switch of the settings catalogue. A request chooses a row of this table and on or off;
     *  it carries no command, so nothing outside the table can be asked for. */
    @Synchronized override fun setting(secret: String, sequence: Long, deadlineElapsedMs: Long, key: String, value: Boolean): Boolean {
        guard.check(Binder.getCallingUid(), secret, sequence, SystemClock.elapsedRealtime(), deadlineElapsedMs)
        val command = when (key) {
            "network.wifi" -> listOf("svc", "wifi", if (value) "enable" else "disable")
            "network.bluetooth" -> listOf("svc", "bluetooth", if (value) "enable" else "disable")
            "network.mobile-data" -> listOf("svc", "data", if (value) "enable" else "disable")
            "network.airplane-mode" -> listOf("cmd", "connectivity", "airplane-mode", if (value) "enable" else "disable")
            "power.battery-saver" -> listOf("cmd", "power", "set-mode", if (value) "1" else "0")
            "display.dark-mode" -> listOf("cmd", "uimode", "night", if (value) "yes" else "no")
            else -> throw IllegalArgumentException("unsupported_setting")
        }
        val process = ProcessBuilder(command).redirectErrorStream(true).redirectOutput(java.io.File("/dev/null")).start()
        try {
            process.outputStream.close()
            val left = deadlineElapsedMs - SystemClock.elapsedRealtime()
            return left > 0 && process.waitFor(left, java.util.concurrent.TimeUnit.MILLISECONDS) && process.exitValue() == 0
        } finally { process.destroy() }
    }
    override fun destroy() {
        if (Binder.getCallingUid() != 2000) throw SecurityException("server_required")
        stop()
    }
    private fun stop() {
        guard.close()
        owner?.unlinkToDeath(death, 0)
        owner = null
        // Only this disposable, KeeCo-owned UserService. Never kill the shared Shizuku daemon.
        kotlin.system.exitProcess(0)
    }
}
