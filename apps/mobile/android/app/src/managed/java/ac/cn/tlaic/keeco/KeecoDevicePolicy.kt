package ac.cn.tlaic.keeco

import android.Manifest
import android.app.KeyguardManager
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.os.CancellationSignal
import android.os.UserManager
import androidx.annotation.RequiresApi
import org.json.JSONObject

internal object KeecoDevicePolicy {
    const val managed = true
    val actions = setOf("devicePolicy.status", "devicePolicy.capture")
    private const val UNAVAILABLE = "policy_unavailable"
    private const val AUTH_REQUIRED = "policy_auth_required"
    private const val UNVERIFIED = "policy_unverified"
    private fun refuse(code: String): Nothing = throw KeecoDeviceData.Refused(code)

    private data class State(val scope: String, val blocked: Boolean, val enforced: Boolean) {
        fun json() = JSONObject().put("scope", scope).put("captureBlocked", blocked).put("captureEnforced", enforced)
        val label get() = if (scope == "work") "当前工作资料" else "整台设备（所有用户）"
    }

    private class Authority(context: Context) {
        private val admin = ComponentName(context, KeecoDeviceAdminReceiver::class.java)
        private val manager = context.getSystemService(DevicePolicyManager::class.java) ?: refuse(UNAVAILABLE)
        private val users = context.getSystemService(UserManager::class.java) ?: refuse(UNAVAILABLE)
        private val pkg = context.packageName

        init {
            val component = context.packageManager.getReceiverInfo(admin, 0)
            if (!component.enabled || component.permission != Manifest.permission.BIND_DEVICE_ADMIN)
                refuse(UNAVAILABLE)
        }

        // Owner queries identify only a package. Do not infer this component's authority if
        // the package also has a second administrator. Never obtain a parent profile instance.
        fun scope(): String {
            if (!manager.isAdminActive(admin) ||
                manager.activeAdmins.orEmpty().filter { it.packageName == pkg }.singleOrNull() != admin)
                refuse(UNAVAILABLE)
            val device = manager.isDeviceOwnerApp(pkg)
            val profile = manager.isProfileOwnerApp(pkg)
            return when {
                device && !profile && !users.isManagedProfile -> "device"
                profile && !device && users.isManagedProfile -> "work"
                else -> refuse(UNAVAILABLE)
            }
        }

        fun snapshot() = State(scope(), manager.getScreenCaptureDisabled(admin), manager.getScreenCaptureDisabled(null))

        fun apply(before: State, blocked: Boolean): State {
            if (snapshot() != before) refuse("target_changed")
            manager.setScreenCaptureDisabled(admin, blocked)
            val after = try { snapshot() } catch (_: Exception) { refuse(UNVERIFIED) }
            if (after.scope != before.scope || after.blocked != blocked || blocked && !after.enforced) refuse(UNVERIFIED)
            return after
        }
    }

    fun supported(context: Context): Boolean = runCatching {
        check(context.packageManager.hasSystemFeature(PackageManager.FEATURE_DEVICE_ADMIN))
        Authority(context).scope()
        true
    }.getOrDefault(false)

    @RequiresApi(30)
    fun perform(task: KeecoSystemTask) {
        task.foreground()
        task.host.lifecycle.addObserver(task)
        val current = KeecoNativeSessions.guarded(task) { Authority(task.host).snapshot() }
        if (task.action == "devicePolicy.status") {
            require(task.input.length() == 0)
            task.data(current.json())
            return
        }
        require(task.action == "devicePolicy.capture" && task.input.length() == 2)
        val blocked = task.input.opt("blocked") as? Boolean ?: refuse(UNAVAILABLE)
        if (task.input.opt("scope") != current.scope) refuse("target_changed")
        if (!canAuthenticate(task.host)) refuse(AUTH_REQUIRED)
        val operation = if (blocked) "限制屏幕捕获" else "撤回屏幕限制"
        val detail = if (blocked)
            "将限制截屏、录屏和不安全的外接显示，也会阻止系统助手获取上下文。退出账号或停用插件后仍然生效。"
        else "只撤回 KeeCo 设置的限制。其他管理策略或应用仍可能禁止截屏和录屏。"
        val review = KeecoRecordChange.Review(current.label, listOf(
            KeecoRecordChange.Field("当前策略", if (current.enforced) "限制屏幕捕获" else "未限制屏幕捕获"),
            KeecoRecordChange.Field("本次修改", if (blocked) "由 KeeCo 限制" else "撤回 KeeCo 限制", true)
        ))
        val sheet = KeecoActionSheet(task.host, task.action, "继续验证")
        task.dispose { sheet.dismiss() }
        sheet.present(operation, detail + "继续后需验证系统锁屏凭据。", null, false,
            { task.finish("cancelled") }, review) {
            task.guard {
                KeecoNativeSessions.guarded(task) {
                    if (Authority(task.host).snapshot() != current) refuse("target_changed")
                    authenticate(task, current, blocked, operation)
                }
            }
        }
    }

    @RequiresApi(30)
    private fun canAuthenticate(context: Context): Boolean =
        context.getSystemService(KeyguardManager::class.java)?.isDeviceSecure == true &&
        context.getSystemService(BiometricManager::class.java)?.canAuthenticate(
            BiometricManager.Authenticators.DEVICE_CREDENTIAL) == BiometricManager.BIOMETRIC_SUCCESS

    @RequiresApi(30)
    private fun authenticate(task: KeecoSystemTask, before: State, blocked: Boolean, operation: String) {
        val signal = CancellationSignal()
        task.dispose { signal.cancel() }
        val prompt = BiometricPrompt.Builder(task.host)
            .setTitle(operation)
            .setSubtitle(before.label)
            .setAllowedAuthenticators(BiometricManager.Authenticators.DEVICE_CREDENTIAL)
            .build()
        prompt.authenticate(signal, task.host.mainExecutor, object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationError(code: Int, message: CharSequence) {
                if (code == BiometricPrompt.BIOMETRIC_ERROR_CANCELED || code == BiometricPrompt.BIOMETRIC_ERROR_USER_CANCELED)
                    task.finish("cancelled")
                else task.fail(AUTH_REQUIRED)
            }
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) = task.guard {
                if (result.authenticationType != BiometricPrompt.AUTHENTICATION_RESULT_TYPE_DEVICE_CREDENTIAL)
                    refuse(AUTH_REQUIRED)
                val state = KeecoNativeSessions.guarded(task) {
                    if (!task.active || signal.isCanceled) refuse(UNAVAILABLE)
                    Authority(task.host).apply(before, blocked)
                }
                task.data(state.json())
            }
        })
    }
}
