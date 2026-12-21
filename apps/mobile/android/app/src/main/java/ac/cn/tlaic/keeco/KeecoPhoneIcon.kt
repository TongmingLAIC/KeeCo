package ac.cn.tlaic.keeco

import android.graphics.Canvas
import android.graphics.ColorFilter
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.drawable.Drawable
import androidx.core.graphics.PathParser
import androidx.core.graphics.withTranslation

internal class KeecoPhoneIcon(kind: String, tint: Int, private val size: Int) : Drawable() {
    private val pen = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = tint
        style = Paint.Style.STROKE
        strokeWidth = 1.7f
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
    }
    private val outline = PathParser.createPathFromPathData(when (kind) {
        "back" -> "M14 5 L7 12 L14 19"
        "erase" -> "M2 12 L8 5 H21 V19 H8 Z M11 9 L17 15 M17 9 L11 15"
        "person" -> "M16 8 A4 4 0 1 1 8 8 A4 4 0 1 1 16 8 M5 20 C5 12 19 12 19 20"
        "keypad" -> "M4 4 H20 V20 H4 Z M4 9.3 H20 M4 14.7 H20 M9.3 4 V20 M14.7 4 V20"
        "close" -> "M6 6 L18 18 M18 6 L6 18"
        "mute" -> "M9 6 C9 2 15 2 15 6 V12 C15 16 9 16 9 12 Z M5 11 C5 21 19 21 19 11 M12 19 V22"
        "speaker" -> "M4 9 H7 L12 5 V19 L7 15 H4 Z M16 9 Q19 12 16 15 M19 6 Q24 12 19 18"
        "hold" -> "M6 5 H9 V19 H6 Z M15 5 H18 V19 H15 Z"
        "resume" -> "M6 4 L19 12 L6 20 Z"
        "add" -> "M4 12 H20 M12 4 V20"
        "audio" -> "M4 16 V11 A8 8 0 0 1 20 11 V16 M4 12 H8 V19 H4 Z M20 12 H16 V19 H20 Z"
        "answer" -> "M4 3 H8 L10 8 L8 10 Q10 14 14 16 L16 14 L21 16 V20 Q21 22 17 21 Q6 18 3 7 Q2 3 4 3 Z"
        "end" -> "M2 15 V12 C3 5 21 5 22 12 V15 H16 V12 Q12 10 8 12 V15 Z"
        else -> error("unknown phone icon")
    })

    override fun draw(canvas: Canvas) {
        canvas.withTranslation(bounds.left.toFloat(), bounds.top.toFloat()) {
            scale(bounds.width() / 24f, bounds.height() / 24f)
            drawPath(outline, pen)
        }
    }
    override fun getIntrinsicWidth() = size
    override fun getIntrinsicHeight() = size
    override fun setAlpha(alpha: Int) { pen.alpha = alpha }
    override fun setColorFilter(filter: ColorFilter?) { pen.colorFilter = filter }
    @Deprecated("Drawable opacity is no longer used.")
    override fun getOpacity() = PixelFormat.TRANSLUCENT
}
