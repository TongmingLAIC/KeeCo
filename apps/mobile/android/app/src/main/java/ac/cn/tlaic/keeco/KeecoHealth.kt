package ac.cn.tlaic.keeco

import android.app.Activity
import android.app.AlertDialog
import android.app.KeyguardManager
import android.content.Context
import android.content.pm.PackageManager
import android.health.connect.AggregateRecordsRequest
import android.health.connect.AggregateRecordsResponse
import android.health.connect.HealthConnectException
import android.health.connect.HealthConnectManager
import android.health.connect.HealthPermissions
import android.health.connect.ReadRecordsRequestUsingFilters
import android.health.connect.ReadRecordsResponse
import android.health.connect.TimeInstantRangeFilter
import android.health.connect.datatypes.ExerciseSessionRecord
import android.health.connect.datatypes.HeartRateRecord
import android.health.connect.datatypes.Record
import android.health.connect.datatypes.SleepSessionRecord
import android.health.connect.datatypes.StepsRecord
import android.health.connect.datatypes.WeightRecord
import android.os.Bundle
import android.os.OutcomeReceiver
import android.os.SystemClock
import android.os.UserManager
import androidx.annotation.RequiresApi
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

class KeecoHealthNotice : Activity() {
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        AlertDialog.Builder(this).setTitle("KeeCo 如何使用 Health Connect 数据")
            .setMessage("每次查询都会请你核对指标、时段和是否包含来源应用。经你确认并授予相应读取权限后，KeeCo 只在前台查询步数、心率、体重、睡眠或运动中的一项。\n\n步数由 Health Connect 汇总。其他指标由本机汇总。从插件页手动查询，结果只在本机显示。由任务发起时，当前任务及你允许使用的模型可收到查询结果，结果也可能保留在任务记录中。只有你明确确认包含来源时，才会提供来源应用的包名。不会提供单条健康记录。\n\nKeeCo 不向 Health Connect 写入数据。你可以随时在系统的 Health Connect 应用权限中撤销访问。")
            .setPositiveButton(android.R.string.ok, null).setOnDismissListener { finish() }.show()
    }
}

// Imports from a watch and a phone can cover the same interval.
internal fun elapsedMinutes(spans: List<Pair<Long, Long>>): Double {
    var covered = 0L
    var elapsed = 0L
    for ((from, to) in spans.sortedBy { it.first }) if (to > maxOf(covered, from)) {
        elapsed += to - maxOf(covered, from)
        covered = to
    }
    return elapsed / 60000.0
}

internal class HealthOrigins {
    private val names = sortedSetOf<String>()
    private var omitted = false
    val truncated get() = omitted || names.isEmpty()
    val values get() = names.toList()
    fun add(name: String?) {
        if (name == null || name.length !in 1..255 || !packageName.matches(name)) omitted = true
        else if (names.size < 12) names.add(name)
        else if (name !in names) omitted = true
    }

    companion object {
        private val packageName = Regex("[a-zA-Z][a-zA-Z0-9_]*(?:\\.[a-zA-Z][a-zA-Z0-9_]*)*")
    }
}

@RequiresApi(34)
internal object KeecoHealth {
    private const val UNAVAILABLE = "health_unavailable"
    private const val TIMEOUT = "health_timeout"

    fun available(context: Context) = context.getSystemService(UserManager::class.java)?.isProfile == false &&
        context.getSystemService(HealthConnectManager::class.java) != null

    private data class Request(val kind: String, val start: Long, val end: Long, val includeSources: Boolean) {
        val permission = when (kind) {
            "steps" -> HealthPermissions.READ_STEPS
            "heartRate" -> HealthPermissions.READ_HEART_RATE
            "weight" -> HealthPermissions.READ_WEIGHT
            "sleep" -> HealthPermissions.READ_SLEEP
            "workout" -> HealthPermissions.READ_EXERCISE
            else -> error("invalid_metric")
        }

        fun review(): KeecoRecordChange.Review {
            val metric = when (kind) {
                "steps" -> "步数合计"
                "heartRate" -> "平均心率"
                "weight" -> "最近体重"
                "sleep" -> "睡眠分钟数"
                else -> "运动分钟数"
            }
            val pattern = when {
                start % 1000 != 0L || end % 1000 != 0L -> "uuuu-MM-dd HH:mm:ss.SSS XXX"
                start % 60000 != 0L || end % 60000 != 0L -> "uuuu-MM-dd HH:mm:ss XXX"
                else -> "uuuu-MM-dd HH:mm XXX"
            }
            val formatter = DateTimeFormatter.ofPattern(pattern, Locale.ROOT).withZone(ZoneId.systemDefault())
            return KeecoRecordChange.Review("", listOf(
                KeecoRecordChange.Field("指标", metric),
                KeecoRecordChange.Field("开始", formatter.format(Instant.ofEpochMilli(start))),
                KeecoRecordChange.Field("结束", formatter.format(Instant.ofEpochMilli(end))),
                KeecoRecordChange.Field("来源应用", if (includeSources) "包含应用包名" else "不包含", includeSources)
            ))
        }
    }

    private fun request(task: KeecoSystemTask): Request {
        val input = task.input
        fun time(key: String): Long {
            val number = input.get(key) as Number
            return number.toLong().also { require(it in 0..4102444800000L && number.toDouble() == it.toDouble()) }
        }
        val start = time("startMs")
        val end = time("endMs")
        require(end - start in 1..604800000L)
        require(!input.has("includeSources") || input.opt("includeSources") == true)
        val kind = if (task.action == "health.steps") {
            require(!input.has("kind"))
            "steps"
        } else input.getString("kind").also { require(it != "steps") }
        return Request(kind, start, end, input.has("includeSources"))
    }

    private fun granted(context: Context, permission: String) =
        context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    private fun foreground(task: KeecoSystemTask) =
        task.host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) &&
            task.host.getSystemService(KeyguardManager::class.java)?.isDeviceLocked == false

    fun receiptError(task: KeecoSystemTask) = when {
        !foreground(task) -> "foreground_required"
        !granted(task.host, request(task).permission) -> "permission_denied"
        else -> null
    }

    fun prepare(task: KeecoSystemTask, confirm: (String, String, () -> Unit) -> Unit) {
        val request = request(task)
        task.review = request.review()
        val title = if (request.kind == "steps") "查询健康步数" else "查询健康数据"
        val detail = if (request.includeSources) "汇总结果和来源应用包名" else "汇总结果"
        val explanation = if (task.input.opt("onDeviceOnly") == true)
            "结果仅在本机显示，不会提供给任务或模型。"
        else "只将此时段的${detail}交给当前任务及你允许使用的模型。不会返回单条记录。"
        confirm(title, explanation) {
            task.guard {
                if (!foreground(task)) return@guard task.fail("foreground_required")
                if (granted(task.host, request.permission)) start(task, request, 0)
                else task.requestRuntime(request.permission) { allowed ->
                    if (!allowed) task.fail("permission_denied")
                    else task.later(0) { start(task, request, 10) }
                }
            }
        }
    }

    private fun start(task: KeecoSystemTask, request: Request, retries: Int) {
        // Android can return a runtime permission immediately before the host resumes.
        if (!foreground(task)) {
            if (retries > 0) task.later(100) { start(task, request, retries - 1) }
            else task.fail("foreground_required")
            return
        }
        if (!granted(task.host, request.permission)) return task.fail("permission_denied")
        if (!available(task.host)) return task.fail(UNAVAILABLE)
        task.foreground()
        val query = Query(task, request)
        task.host.lifecycle.addObserver(query)
        task.dispose { task.host.lifecycle.removeObserver(query) }
        task.later(20000) { task.fail(TIMEOUT) }
        query.start()
    }

    private class Query(val task: KeecoSystemTask, val request: Request) : DefaultLifecycleObserver {
        private val deadline = SystemClock.elapsedRealtime() + 20000
        private val manager = task.host.getSystemService(HealthConnectManager::class.java)
        private val filter = TimeInstantRangeFilter.Builder().setStartTime(Instant.ofEpochMilli(request.start))
            .setEndTime(Instant.ofEpochMilli(request.end)).build()
        private var origins = if (request.includeSources) HealthOrigins() else null
        private var count = 0
        private var value = 0.0
        private var latest = Long.MIN_VALUE
        private val spans = mutableListOf<Pair<Long, Long>>()

        override fun onPause(owner: LifecycleOwner) = task.finish("cancelled")

        private fun allowed(): Boolean {
            if (!task.active) return false
            when {
                SystemClock.elapsedRealtime() >= deadline -> task.fail(TIMEOUT)
                !foreground(task) -> task.finish("cancelled")
                !granted(task.host, request.permission) -> task.fail("permission_denied")
                else -> return true
            }
            return false
        }

        fun start() {
            when (request.kind) {
                "steps" -> steps()
                "heartRate" -> page(HeartRateRecord::class.java)
                "weight" -> page(WeightRecord::class.java)
                "sleep" -> page(SleepSessionRecord::class.java)
                "workout" -> page(ExerciseSessionRecord::class.java)
            }
        }

        private fun <T> callback(consume: (T) -> Unit) = object : OutcomeReceiver<T, HealthConnectException> {
            override fun onError(error: HealthConnectException) = task.guard {
                if (allowed()) task.fail(if (error.errorCode == HealthConnectException.ERROR_SECURITY) "permission_denied" else UNAVAILABLE)
            }
            override fun onResult(result: T) = task.guard { if (allowed()) consume(result) }
        }

        private fun steps() {
            if (!allowed()) return
            // Health Connect owns overlap removal and the user's app priorities.
            val metric = StepsRecord.STEPS_COUNT_TOTAL
            val aggregate = AggregateRecordsRequest.Builder<Long>(filter).addAggregationType(metric).build()
            manager.aggregate(aggregate, task.host.mainExecutor, callback<AggregateRecordsResponse<Long>> { result ->
                val total = result.get(metric)
                if (total != null && total !in 0..9007199254740991L) return@callback task.fail(UNAVAILABLE)
                if (total != null) origins?.let { names ->
                    result.getDataOrigins(metric).forEach { names.add(it.packageName) }
                }
                send(JSONObject().put("unit", "steps").put("value", total))
            })
        }

        private fun <T : Record> page(type: Class<T>, token: Long = -1, pages: Int = 0) {
            if (!allowed()) return
            if (pages >= 20) return task.fail("health_too_many_records")
            val query = ReadRecordsRequestUsingFilters.Builder(type).setTimeRangeFilter(filter).setPageSize(500)
            if (token != -1L) query.setPageToken(token)
            manager.readRecords(query.build(), task.host.mainExecutor, callback<ReadRecordsResponse<T>> { result ->
                result.records.forEach { add(it) }
                if (result.nextPageToken == -1L) finish()
                else page(type, result.nextPageToken, pages + 1)
            })
        }

        private fun span(from: Instant, until: Instant) {
            val begin = maxOf(request.start, from.toEpochMilli())
            val stop = minOf(request.end, until.toEpochMilli())
            if (begin < stop) { spans.add(begin to stop); count++ }
        }

        private fun add(record: Record) {
            val previous = count
            when (record) {
                is HeartRateRecord -> record.samples.forEach { sample ->
                    if (sample.time.toEpochMilli() in request.start until request.end) {
                        count++
                        value += (sample.beatsPerMinute - value) / count
                    }
                }
                is WeightRecord -> {
                    val time = record.time.toEpochMilli()
                    if (time !in request.start until request.end) return
                    count++
                    if (time <= latest) return
                    latest = time
                    value = record.weight.inGrams / 1000.0
                    if (request.includeSources) origins = HealthOrigins()
                }
                is ExerciseSessionRecord -> span(record.startTime, record.endTime)
                is SleepSessionRecord -> {
                    if (record.stages.isEmpty()) span(record.startTime, record.endTime)
                    else record.stages.forEach { stage ->
                        when (stage.type) {
                            SleepSessionRecord.StageType.STAGE_TYPE_SLEEPING,
                            SleepSessionRecord.StageType.STAGE_TYPE_SLEEPING_DEEP,
                            SleepSessionRecord.StageType.STAGE_TYPE_SLEEPING_LIGHT,
                            SleepSessionRecord.StageType.STAGE_TYPE_SLEEPING_REM -> span(stage.startTime, stage.endTime)
                            else -> Unit
                        }
                    }
                }
            }
            if (count > previous) origins?.add(record.metadata.dataOrigin.packageName)
        }

        private fun finish() {
            val unit = when (request.kind) { "heartRate" -> "bpm"; "weight" -> "kg"; else -> "minutes" }
            if (spans.isNotEmpty()) value = elapsedMinutes(spans)
            send(JSONObject().put("count", count).put("unit", unit).apply { if (count > 0) put("value", value) })
        }

        private fun send(data: JSONObject) {
            if (!allowed()) return
            if (data.has("value")) origins?.let { names ->
                if (names.values.isNotEmpty()) data.put("sources", JSONArray(names.values))
                if (names.truncated) data.put("sourcesTruncated", true)
            }
            task.data(data)
        }
    }
}
