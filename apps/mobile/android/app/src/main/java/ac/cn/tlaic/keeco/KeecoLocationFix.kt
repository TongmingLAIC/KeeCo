package ac.cn.tlaic.keeco

internal class KeecoLocationFix private constructor(
    val latitude: Double, val longitude: Double, val accuracyMeters: Double, val precise: Boolean
) {
    companion object {
        fun limit(latitude: Double, longitude: Double, accuracy: Double, precise: Boolean): KeecoLocationFix {
            require(latitude in -90.0..90.0 && longitude in -180.0..180.0 && accuracy.isFinite())
            fun bound(value: Double) = if (precise) value else Math.round(value * 100) / 100.0
            return KeecoLocationFix(bound(latitude), bound(longitude),
                accuracy.coerceIn(if (precise) 0.0 else 1000.0, 100000000.0), precise)
        }
    }
}
