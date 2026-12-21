package ac.cn.tlaic.keeco.trusted

import ac.cn.tlaic.keeco.KeecoMessagingActivity
import ac.cn.tlaic.keeco.KeecoPhoneSurface
import android.app.Activity
import android.app.Application
import android.os.Bundle

/** Registered before asynchronous host creation, so a late-created bridge knows the current foreground. */
object KeecoDeviceExecutionForeground : Application.ActivityLifecycleCallbacks {
    @Volatile var resumed = false
        private set
    // Android can open the default handler on a locked device without the user entering KeeCo.
    internal fun eligible(activity: Activity) = activity !is KeecoPhoneSurface && activity !is KeecoMessagingActivity
    override fun onActivityResumed(activity: Activity) { resumed = eligible(activity) }
    override fun onActivityPaused(activity: Activity) { resumed = false }
    override fun onActivityCreated(activity: Activity, state: Bundle?) {}
    override fun onActivityStarted(activity: Activity) {}
    override fun onActivityStopped(activity: Activity) {}
    override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) {}
    override fun onActivityDestroyed(activity: Activity) {}
}
