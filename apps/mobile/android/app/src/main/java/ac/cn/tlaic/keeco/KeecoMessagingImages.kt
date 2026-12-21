package ac.cn.tlaic.keeco

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import androidx.core.net.toUri

internal object KeecoMessagingImages {
    private const val LIMIT = 2 * 1024 * 1024
    private const val EDGE = 4096
    private const val PIXELS = 8000000
    private const val PREVIEW = 960
    val types = setOf("image/jpeg", "image/png", "image/webp")

    fun preview(context: Context, message: Long, part: Long): Bitmap {
        check(KeecoMessaging.canRead(context))
        val uri = "content://mms/part/$part".toUri()
        val mime = checkNotNull(context.contentResolver.query(uri, arrayOf("mid", "ct"), null, null, null)).use {
            check(it.moveToFirst() && it.getLong(0) == message)
            it.getString(1)
        }
        require(mime in types)
        val bytes = ByteArray(LIMIT + 1)
        var total = 0
        checkNotNull(context.contentResolver.openInputStream(uri)).use { source ->
            while (total < bytes.size) {
                val n = source.read(bytes, total, bytes.size - total)
                if (n < 0) break
                require(n > 0)
                total += n
            }
        }
        val preview = decode(bytes, total, mime)
        if (!KeecoMessaging.canRead(context)) {
            preview.recycle()
            error("SMS role changed")
        }
        return preview
    }

    fun decode(data: ByteArray, size: Int, mime: String): Bitmap {
        require(mime in types && size in 1..LIMIT && size <= data.size)
        val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(data, 0, size, options)
        require(options.outMimeType == mime && options.outWidth in 1..EDGE && options.outHeight in 1..EDGE &&
            options.outWidth.toLong() * options.outHeight <= PIXELS)
        options.inJustDecodeBounds = false
        options.inScaled = false
        options.inSampleSize = 1
        while (maxOf(options.outWidth, options.outHeight) > PREVIEW * options.inSampleSize)
            options.inSampleSize *= 2
        val bitmap = checkNotNull(BitmapFactory.decodeByteArray(data, 0, size, options))
        if (maxOf(bitmap.width, bitmap.height) > PREVIEW || bitmap.allocationByteCount > PREVIEW * PREVIEW * 4) {
            bitmap.recycle()
            error("unsupported image")
        }
        return bitmap
    }
}
