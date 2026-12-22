package ac.cn.tlaic.keeco.trusted

import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import org.json.JSONArray
import org.json.JSONObject
import ac.cn.tlaic.keeco.KeecoDeviceFacilities
import ac.cn.tlaic.keeco.KeecoBridgePlugin

/** Native alarms are a projection of trusted todo rows, never an independently editable task store. */
class TodoReminders(private val context:Context) {
    private var sequence=0
    private val jobs=java.util.concurrent.ConcurrentHashMap<Int,JSONObject>()
    @Synchronized fun call(operation:String,raw:String):String = try {
        require(raw.length<=200000)
        val input=JSONObject(raw)
        when(operation){
            "take" -> takeOpen(context, input.getString("ownerId"))
            "status"->JSONObject().put("status",state(context)).put("precision","approximate")
            "pending" -> {
                val prefix = input.getString("ownerId") + "."
                val keys = saved(context).keys().asSequence()
                    .filter { it.startsWith(prefix) }.map { it.removePrefix(prefix) }.toList()
                JSONObject().put("keys", JSONArray(keys))
            }
            "request"->{
                require(jobs.size<16); val id=++sequence
                jobs[id]=JSONObject().put("status","pending").put("job",id)
                KeecoDeviceFacilities.requestNotifications { granted->preferences(context).edit().putBoolean("permissionRequested",true).apply();jobs[id]=JSONObject().put("status",if(granted) "granted" else "denied") }
                JSONObject().put("status","pending").put("job",id)
            }
            "poll"->{val id=input.getInt("job");val result=jobs[id]?:error("job");if(result.optString("status")!="pending")jobs.remove(id);result}
            "replace"->{
                val owner=input.getString("ownerId");require(Regex("^[0-9a-f-]{36}$").matches(owner))
                val rows=input.getJSONArray("reminders");require(rows.length()<=60)
                val next=JSONObject()
                for(i in 0 until rows.length()){
                    val row=rows.getJSONObject(i);val key=row.getString("key");val at=row.getLong("at")
                    require(Regex("^[a-f0-9]{64}$").matches(key)&&row.getString("title").length<=500&&at>System.currentTimeMillis()&&row.getString("route").startsWith("/?homeView=todos&todoId="))
                    next.put(owner+"."+key,row)
                }
                val retained = input.optJSONArray("retain") ?: JSONArray()
                require(retained.length() + rows.length() <= 60)
                val keys = (0 until retained.length()).map { owner + "." + retained.getString(it) }
                replace(context, next, keys)
                val status = state(context)
                JSONObject().put("status",if(status=="granted")"scheduled" else status).put("scheduled",if(status=="granted")next.length() else 0)
            }
            else->error("operation")
        }.toString()
    }catch(_:Exception){"{\"error\":true}"}
    companion object {
        @Synchronized private fun takeOpen(context: Context, ownerId: String): JSONObject {
            val prefs = preferences(context)
            val pending = prefs.getString("opened", null) ?: return JSONObject().put("route", JSONObject.NULL)
            val row = JSONObject(pending)
            prefs.edit().remove("opened").commit()
            return JSONObject().put("route", if (row.optString("ownerId") == ownerId) row.optString("route") else JSONObject.NULL)
        }
        @JvmStatic @Synchronized fun captureOpen(context:Context,intent:Intent?) {
            val route=intent?.getStringExtra("keecoTodoRoute")?:return
            val owner=intent.getStringExtra("keecoTodoOwner")?:return
            intent.removeExtra("keecoTodoRoute");intent.removeExtra("keecoTodoOwner")
            if(!Regex("^/\\?homeView=todos&todoId=[0-9a-f-]{36}$").matches(route)||!Regex("^[0-9a-f-]{36}$").matches(owner))return
            preferences(context).edit().putString("opened",JSONObject().put("route",route).put("ownerId",owner).toString()).commit()
            KeecoBridgePlugin.pushTodoOpened()
        }
        private const val CHANNEL="keeco-todos"
        private fun preferences(context:Context)=context.getSharedPreferences("keeco-todo-reminders",Context.MODE_PRIVATE)
        private fun saved(context:Context)=JSONObject(preferences(context).getString("pending","{}")?:"{}")
        fun state(context:Context):String {
            if(Build.VERSION.SDK_INT>=33 && context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)!=android.content.pm.PackageManager.PERMISSION_GRANTED)return if(preferences(context).getBoolean("permissionRequested",false)) "denied" else "prompt"
            if(!NotificationManagerCompat.from(context).areNotificationsEnabled())return "denied"
            if(Build.VERSION.SDK_INT<26)return "granted"
            val channel=context.getSystemService(NotificationManager::class.java).getNotificationChannel(CHANNEL)
            return if(channel?.importance==NotificationManager.IMPORTANCE_NONE)"denied" else "granted"
        }
        private fun intent(context:Context,key:String)=PendingIntent.getBroadcast(context,0,Intent(context,TodoReminderReceiver::class.java).setAction("ac.cn.tlaic.keeco.TODO_REMINDER").setData(Uri.parse("keeco-todo://reminder/"+key)),PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        @Synchronized fun replace(context:Context,next:JSONObject,retain:List<String> = emptyList()){
            val alarm=context.getSystemService(AlarmManager::class.java)
            val previous=saved(context)
            for (key in retain) previous.optJSONObject(key)?.let { next.put(key, it) }
            check(preferences(context).edit().putString("pending",next.toString()).commit())
            for(key in previous.keys())if(!next.has(key))alarm.cancel(intent(context,key))
            if(state(context)=="granted")for(key in next.keys()){
                val at=next.getJSONObject(key).getLong("at")
                if(at>System.currentTimeMillis())alarm.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP,at,intent(context,key))
            }
        }
        @Synchronized fun restore(context:Context){val next=saved(context);for(key in next.keys().asSequence().toList())if(next.getJSONObject(key).getLong("at")<=System.currentTimeMillis())next.remove(key);replace(context,next)}
        @Synchronized fun deliver(context:Context,key:String){
            val rows=saved(context);val row=rows.optJSONObject(key)?:return
            if(row.getLong("at")>System.currentTimeMillis()+1000||state(context)!="granted")return
            val manager=context.getSystemService(NotificationManager::class.java)
            if(Build.VERSION.SDK_INT>=26)manager.createNotificationChannel(NotificationChannel(CHANNEL,"待办提醒",NotificationManager.IMPORTANCE_DEFAULT))
            val launch=context.packageManager.getLaunchIntentForPackage(context.packageName)?:return
            launch.putExtra("keecoTodoRoute",row.getString("route"))
            launch.putExtra("keecoTodoOwner",key.substringBefore("."))
            val pending=PendingIntent.getActivity(context,key.hashCode(),launch,PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            val notification=NotificationCompat.Builder(context,CHANNEL).setSmallIcon(context.applicationInfo.icon).setContentTitle("待办提醒").setContentText(row.getString("title")).setContentIntent(pending).setAutoCancel(true).setVisibility(NotificationCompat.VISIBILITY_PRIVATE).build()
            manager.notify(key,0,notification)
            rows.remove(key)
            preferences(context).edit().putString("pending", rows.toString()).apply()
        }
    }
}
class TodoReminderReceiver:BroadcastReceiver(){override fun onReceive(context:Context,intent:Intent){
    if(intent.action==Intent.ACTION_BOOT_COMPLETED || intent.action==Intent.ACTION_MY_PACKAGE_REPLACED)TodoReminders.restore(context)
    else if(intent.action=="ac.cn.tlaic.keeco.TODO_REMINDER")intent.data?.lastPathSegment?.let{TodoReminders.deliver(context,it)}
}}
