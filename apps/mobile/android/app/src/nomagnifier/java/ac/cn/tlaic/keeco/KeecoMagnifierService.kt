package ac.cn.tlaic.keeco

import android.content.Context

internal object KeecoMagnifierService {
    val actions = emptySet<String>()
    fun supported(@Suppress("UNUSED_PARAMETER") context: Context) = false
    fun perform(task: KeecoSystemTask) = task.fail("magnifier_unavailable")
    fun sessionChanged() = Unit
}
