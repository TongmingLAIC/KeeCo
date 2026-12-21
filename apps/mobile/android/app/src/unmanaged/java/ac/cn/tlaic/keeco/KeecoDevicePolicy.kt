package ac.cn.tlaic.keeco

import android.content.Context

/** No policy API or administrator receiver is packaged into the regular or accessibility app. */
internal object KeecoDevicePolicy {
    const val managed = false
    val actions = emptySet<String>()
    fun supported(context: Context) = false
    fun perform(task: KeecoSystemTask) = task.fail("policy_unavailable")
}
