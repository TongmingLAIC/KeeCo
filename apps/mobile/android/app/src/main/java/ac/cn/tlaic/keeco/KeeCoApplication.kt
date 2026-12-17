package ac.cn.tlaic.keeco

import android.app.Application

class KeeCoApplication : Application() {

    override fun attachBaseContext(base: android.content.Context) {
        // This adapter supports shell Shizuku only, not automatic Sui/root attachment.
        rikka.shizuku.ShizukuProvider.disableAutomaticSuiInitialization()
        super.attachBaseContext(base)
    }

    override fun onCreate() {
        super.onCreate()
        registerActivityLifecycleCallbacks(ac.cn.tlaic.keeco.trusted.KeecoDeviceExecutionForeground)
    }
}
