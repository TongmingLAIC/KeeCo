package ac.cn.tlaic.keeco

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.net.wifi.WifiManager
import android.net.wifi.WifiNetworkSuggestion
import android.os.Build
import android.provider.Settings
import androidx.annotation.RequiresApi
import androidx.lifecycle.Lifecycle
import org.json.JSONObject
import java.security.MessageDigest

internal object KeecoWifiSetup {
    val actions = setOf("wifiSetup.status", "wifiSetup.settings", "wifiSetup.save")
    private const val UNAVAILABLE = "wifi_unavailable"
    private const val FAILED = "wifi_save_failed"
    private const val UNVERIFIED = "wifi_unverified"

    private fun settings(context: Context, action: String): Intent? {
        val pm = context.packageManager
        val intent = Intent(action)
        val matches = pm.queryIntentActivities(intent, PackageManager.MATCH_SYSTEM_ONLY or PackageManager.MATCH_DEFAULT_ONLY)
        val info = matches.mapNotNull { it.activityInfo }.firstOrNull {
            it.enabled && it.exported && it.applicationInfo.flags and ApplicationInfo.FLAG_SYSTEM != 0 &&
                pm.checkSignatures("android", it.packageName) == PackageManager.SIGNATURE_MATCH &&
                (it.permission == null || context.checkSelfPermission(it.permission) == PackageManager.PERMISSION_GRANTED)
        } ?: return null
        // Bind the destination before adding any credentials. Never fall back to an implicit intent.
        return intent.setClassName(info.packageName, info.name)
    }

    private fun panel(context: Context): Intent? {
        if (Build.VERSION.SDK_INT >= 29) {
            settings(context, Settings.Panel.ACTION_WIFI)?.let { return it }
            settings(context, Settings.Panel.ACTION_INTERNET_CONNECTIVITY)?.let { return it }
        }
        return settings(context, Settings.ACTION_WIFI_SETTINGS)
    }

    fun supported(context: Context, action: String): Boolean {
        if (!context.packageManager.hasSystemFeature(PackageManager.FEATURE_WIFI)) return false
        return when (action) {
            "wifiSetup.status" -> true
            "wifiSetup.settings" -> panel(context) != null
            "wifiSetup.save" -> Build.VERSION.SDK_INT >= 30 && settings(context, Settings.ACTION_WIFI_ADD_NETWORKS) != null
            else -> false
        }
    }

    internal fun validName(name: CharSequence): Boolean =
        name.length in 1..32 && name.isNotBlank() && name.toString() != KeecoWifiConnection.REDACTED &&
            name.none { it.isISOControl() || it.category == CharCategory.FORMAT || it == '\u2028' || it == '\u2029' } &&
            Charsets.UTF_8.newEncoder().canEncode(name) && name.toString().toByteArray().size <= 32

    internal fun validPassphrase(value: CharSequence) =
        value.length in 8..63 && value.isNotBlank() && value.all { it.code in 32..126 }

    fun perform(task: KeecoSystemTask) {
        require(task.input.length() == 0)
        KeecoNativeSessions.guarded(task) {
            when (task.action) {
                "wifiSetup.status" -> {
                    val state = KeecoWifiConnection.read(task.host, withName = false)
                    task.data(JSONObject().put("connected", state.connected).put("validated", state.validated))
                }
                "wifiSetup.settings" -> {
                    val intent = panel(task.host) ?: return@guarded task.fail(UNAVAILABLE)
                    task.host.startActivity(intent)
                    task.finish("opened")
                }
                "wifiSetup.save" -> if (Build.VERSION.SDK_INT >= 30) form(task) else task.fail(UNAVAILABLE)
                else -> task.fail(UNAVAILABLE)
            }
        }
    }

    @RequiresApi(30)
    private fun form(task: KeecoSystemTask) {
        val wifi = task.host.applicationContext.getSystemService(WifiManager::class.java)
        val supportsSae = runCatching { wifi?.isWpa3SaeSupported == true }.getOrDefault(false)
        KeecoWifiForm(task, supportsSae, KeecoWifiConnection.mayReadName(task.host)).show { name, password, sae, check ->
            KeecoNativeSessions.guarded(task) {
                val intent = settings(task.host, Settings.ACTION_WIFI_ADD_NETWORKS) ?: return@guarded task.fail(UNAVAILABLE)
                if (sae && (!supportsSae || wifi?.isWpa3SaeSupported != true)) return@guarded task.fail(UNAVAILABLE)
                try {
                    val builder = WifiNetworkSuggestion.Builder().setSsid(name)
                    if (sae) builder.setWpa3Passphrase(password) else builder.setWpa2Passphrase(password)
                    intent.putParcelableArrayListExtra(Settings.EXTRA_WIFI_NETWORK_LIST, arrayListOf(builder.build()))
                    val digest = if (check && KeecoWifiConnection.mayReadName(task.host)) fingerprint(name) else null
                    handoff(task, intent, digest)
                } catch (_: Exception) { task.fail(FAILED) }
            }
        }
    }

    internal fun fingerprint(name: String) = MessageDigest.getInstance("SHA-256").digest(name.toByteArray())

    internal fun target(expected: ByteArray?, current: String?): String = when {
        expected == null || current == null -> "unknown"
        MessageDigest.isEqual(expected, fingerprint(current)) -> "matched"
        else -> "different"
    }

    @RequiresApi(30)
    private fun handoff(task: KeecoSystemTask, intent: Intent, expected: ByteArray?) {
        // The result callback retains only an optional one-use fingerprint, never the form or intent.
        if (expected != null) task.dispose { expected.fill(0) }
        task.launchForResult(intent) { code, data ->
            if (code == Activity.RESULT_CANCELED) return@launchForResult task.finish("cancelled")
            if (code != Activity.RESULT_OK) return@launchForResult task.fail(UNVERIFIED)
            val status = try {
                data?.getIntegerArrayListExtra(Settings.EXTRA_WIFI_NETWORK_RESULT_LIST)?.singleOrNull()
            } catch (_: Exception) { null }
            val outcome = when (status) {
                Settings.ADD_WIFI_RESULT_SUCCESS -> "saved"
                Settings.ADD_WIFI_RESULT_ALREADY_EXISTS -> "exists"
                Settings.ADD_WIFI_RESULT_ADD_OR_UPDATE_FAILED -> return@launchForResult task.fail(FAILED)
                else -> return@launchForResult task.fail(UNVERIFIED)
            }
            task.later(0) { verify(task, expected, outcome, 10) }
        }
    }

    private fun verify(task: KeecoSystemTask, expected: ByteArray?, outcome: String, retries: Int) {
        // Activity results may arrive immediately before onResume.
        if (retries > 0 && !task.host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
            task.later(100) { verify(task, expected, outcome, retries - 1) }
            return
        }
        fun deliver(target: String) = KeecoNativeSessions.guarded(task) {
            task.data(JSONObject().put("outcome", outcome).put("target", target))
        }
        KeecoNativeSessions.guarded(task) {
            if (expected == null || !KeecoWifiConnection.mayReadName(task.host)) return@guarded deliver("unknown")
            val app = task.host.applicationContext
            Thread {
                val match = runCatching {
                    if (!KeecoNativeSessions.valid(task)) return@runCatching "unknown"
                    target(expected, KeecoWifiConnection.read(app, withName = true).name)
                }.getOrDefault("unknown")
                task.main.post { task.guard { deliver(match) } }
            }.start()
        }
    }
}
