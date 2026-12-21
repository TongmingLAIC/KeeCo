package ac.cn.tlaic.keeco

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.job.JobParameters
import android.app.job.JobService
import android.os.Build
import android.os.SystemClock
import androidx.annotation.RequiresApi

class KeecoDownloadService : JobService() {
    private val running = mutableMapOf<Int, JobParameters>()
    private val channel = "keeco-user-downloads"

    @RequiresApi(34)
    private fun notifyJob(params: JobParameters, job: KeecoDownloadQueue.Transfer) {
        val total = job.total
        val unknown = total == null || total <= 0L
        val percent = if (unknown) 0 else (job.received * 100 / checkNotNull(total)).toInt().coerceAtMost(99)
        val notification = Notification.Builder(this, channel)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle("KeeCo 正在下载文件")
            .setProgress(100, percent, unknown)
            .setOnlyAlertOnce(true).setOngoing(true)
            .build()
        setNotification(params, job.id, notification, JOB_END_NOTIFICATION_POLICY_REMOVE)
    }

    override fun onStartJob(params: JobParameters): Boolean {
        if (Build.VERSION.SDK_INT < 29) return false
        val id = params.jobId
        val token = params.extras.getString("token")
        val job = KeecoDownloadQueue.claim(id, token) ?: return false
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                getSystemService(NotificationManager::class.java).createNotificationChannel(
                    NotificationChannel(channel, "文件下载", NotificationManager.IMPORTANCE_LOW))
                notifyJob(params, job)
            }
            running[id] = params
            Thread {
                try {
                    val call = KeecoDownloadSource.call(checkNotNull(params.network), job.url)
                    var last = 0L
                    KeecoDownloadQueue.execute(job, call) {
                        if (Build.VERSION.SDK_INT >= 34 && SystemClock.elapsedRealtime() - last >= 500L) {
                            last = SystemClock.elapsedRealtime()
                            mainExecutor.execute {
                                if (running[id] === params) runCatching { notifyJob(params, job) }
                            }
                        }
                    }
                } catch (_: Exception) { KeecoDownloadQueue.stop(id, token) }
                finally {
                    mainExecutor.execute {
                        if (running[id] === params) {
                            running.remove(id)
                            jobFinished(params, false)
                        }
                    }
                }
            }.start()
        } catch (_: Exception) {
            running.remove(id)
            KeecoDownloadQueue.stop(id, token)
            return false
        }
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean {
        running.remove(params.jobId)
        KeecoDownloadQueue.stop(params.jobId, params.extras.getString("token"))
        return false
    }
}
