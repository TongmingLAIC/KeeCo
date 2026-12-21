package ac.cn.tlaic.keeco

import android.content.Intent
import android.speech.RecognizerIntent
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import org.json.JSONObject
import java.util.Locale

internal object KeecoSpeech {
    private fun language(task: KeecoSystemTask): Locale? {
        if (!task.input.has("language")) return null
        val tag = task.input.getString("language")
        require(tag.length <= 35 && Regex("^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$").matches(tag))
        return Locale.forLanguageTag(tag).also { require(it.language.isNotEmpty()) }
    }

    fun recognize(task: KeecoSystemTask) {
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        language(task)?.let { intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, it.toLanguageTag()) }
        task.activity(intent) { payload ->
            val text = payload?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()?.trim()
            if (text.isNullOrEmpty() || text.length > 4000) task.fail("speech_unavailable")
            else task.data(JSONObject().put("text", text))
        }
    }

    fun speak(task: KeecoSystemTask) {
        task.foreground()
        val text = task.input.getString("text")
        require(text.isNotBlank() && text.length <= minOf(4000, TextToSpeech.getMaxSpeechInputLength()))
        val locale = language(task)
        lateinit var engine: TextToSpeech
        engine = TextToSpeech(task.host.applicationContext) { status ->
            task.later(0) {
                if (status != TextToSpeech.SUCCESS || (locale != null && engine.setLanguage(locale) < 0)) {
                    task.fail("speech_unavailable")
                    return@later
                }
                engine.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                    override fun onStart(utteranceId: String?) {}
                    override fun onDone(utteranceId: String?) { task.finish("completed") }
                    @Deprecated("Required for legacy engines")
                    override fun onError(utteranceId: String?) { task.fail("speech_unavailable") }
                    override fun onStop(utteranceId: String?, interrupted: Boolean) { task.finish("cancelled") }
                })
                if (engine.speak(text, TextToSpeech.QUEUE_FLUSH, null, "keeco") != TextToSpeech.SUCCESS)
                    task.fail("speech_unavailable")
            }
        }
        task.dispose { try { engine.stop() } finally { engine.shutdown() } }
    }
}
