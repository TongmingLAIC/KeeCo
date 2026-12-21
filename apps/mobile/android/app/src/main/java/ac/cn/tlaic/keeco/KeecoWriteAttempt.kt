package ac.cn.tlaic.keeco

/** The job lock protects the boundary between release and starting a system write. */
internal class KeecoWriteAttempt {
    @Volatile var started = false
        private set

    fun checkStep(alive: Boolean, foreground: Boolean, continuing: Boolean = false) {
        check(alive && started == continuing)
        if (!foreground) {
            if (started) error("write interrupted")
            throw KeecoDeviceData.Refused("foreground_required")
        }
        started = true
    }

    fun unverified(status: String, code: String) =
        started && (status == "pending" || code == "write_unverified")
}
