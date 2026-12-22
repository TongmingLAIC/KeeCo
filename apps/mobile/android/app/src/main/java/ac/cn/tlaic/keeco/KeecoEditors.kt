package ac.cn.tlaic.keeco

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.os.Build
import android.provider.CalendarContract
import androidx.core.net.toUri
import java.security.MessageDigest

internal object KeecoEditors {
    // This AOSP image advertises the editor alias but ships no target class in Calendar.apk.
    // Skip only the verified system build. An updated or differently signed editor may work.
    private const val IMAGE = "Android/sdk_phone64_arm64/emu64a:16/BE2A.250530.026.D1/13818094:userdebug/test-keys"
    private const val SIGNER = "a40da80a59d170caa950cf15c18c454d47a39b26989d8b640ecd745ba71bf5dc"

    internal fun missingEditor(image: String, version: Long, signer: String) =
        image == IMAGE && version == 36L && signer == SIGNER

    private fun missingCalendarTarget(pm: PackageManager, info: ActivityInfo): Boolean {
        if (Build.VERSION.SDK_INT != 36 || Build.FINGERPRINT != IMAGE ||
            info.packageName != "com.android.calendar" || info.name != "com.android.calendar.EditEventActivity" ||
            info.targetActivity != "com.android.calendar.event.EditEventActivity" ||
            info.applicationInfo.flags and (ApplicationInfo.FLAG_SYSTEM or ApplicationInfo.FLAG_UPDATED_SYSTEM_APP) != ApplicationInfo.FLAG_SYSTEM ||
            info.applicationInfo.targetSdkVersion != 34) return false
        return runCatching {
            val installed = pm.getPackageInfo(info.packageName,
                PackageManager.PackageInfoFlags.of(PackageManager.GET_SIGNING_CERTIFICATES.toLong()))
            val signer = installed.signingInfo?.apkContentsSigners?.singleOrNull() ?: return false
            missingEditor(Build.FINGERPRINT, installed.longVersionCode,
                MessageDigest.getInstance("SHA-256").digest(signer.toByteArray()).toHexString())
        }.getOrDefault(false)
    }

    fun calendar() = Intent(Intent.ACTION_INSERT)
        .setDataAndType(CalendarContract.Events.CONTENT_URI, "vnd.android.cursor.dir/event")
    fun sms(numbers: String = "") = Intent(Intent.ACTION_SENDTO, "smsto:$numbers".toUri())

    // KeeCo itself advertises SENDTO to qualify for the SMS role. Without that role its
    // activity would only show setup instructions, not the draft the person asked for.
    fun resolve(host: Context, draft: Intent): Intent? {
        val pm = host.packageManager
        val flags = PackageManager.MATCH_DEFAULT_ONLY
        val allowed = mutableSetOf<ComponentName>()
        val unavailable = mutableSetOf<ComponentName>()
        for (match in pm.queryIntentActivities(draft, flags)) {
            val info = match.activityInfo ?: continue
            val target = ComponentName(info.packageName, info.name)
            // Aliases enabled after installation can retain the manifest's disabled default in ActivityInfo.
            val enabled = info.enabled || draft.action == Intent.ACTION_INSERT && runCatching {
                pm.getComponentEnabledSetting(target) == PackageManager.COMPONENT_ENABLED_STATE_ENABLED
            }.getOrDefault(false)
            val usable = enabled && info.exported && info.applicationInfo.enabled &&
                (info.permission == null || host.checkSelfPermission(info.permission) == PackageManager.PERMISSION_GRANTED) &&
                (draft.action != Intent.ACTION_INSERT || !missingCalendarTarget(pm, info)) &&
                (info.name != KeecoMessagingActivity::class.java.name ||
                    info.packageName == host.packageName && KeecoMessaging.canRead(host))
            if (usable) allowed.add(target) else unavailable.add(target)
        }
        if (allowed.isEmpty()) return null
        val preferred = pm.resolveActivity(draft, flags)?.activityInfo?.let { ComponentName(it.packageName, it.name) }
        val target = preferred?.takeIf { it in allowed } ?: allowed.singleOrNull()?.takeUnless {
            draft.action == Intent.ACTION_INSERT && preferred in unavailable
        }
        if (target != null) return draft.setComponent(target)
        return Intent.createChooser(draft, null).putExtra(Intent.EXTRA_EXCLUDE_COMPONENTS, unavailable.toTypedArray())
    }
}
