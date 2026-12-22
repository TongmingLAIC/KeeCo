package ac.cn.tlaic.keeco

/** Android exposes the current magnification, not its owner. Only a continuous match
 * to a change this session made is ours. Panning the viewport is not a change of scale. */
internal class KeecoMagnifierControl(
    private val read: () -> State,
    private val apply: (Int?) -> Boolean
) {
    data class State(val active: Boolean, val mode: Int, val scale: Float)
    data class Status(val state: State, val controlled: Boolean)
    private class Change(val ticket: Any, val state: State)
    private var change: Change? = null

    fun observed(state: State) {
        if (change?.state != state) change = null
    }

    val observing get() = change != null

    fun status(ticket: Any): Status {
        val actual = read()
        observed(actual)
        return Status(actual, change?.ticket === ticket)
    }

    fun review(ticket: Any, target: Int?): Status {
        val actual = status(ticket)
        if (!actual.controlled && (actual.state.active || target == null))
            throw KeecoDeviceData.Refused("magnifier_in_use")
        return actual
    }

    fun confirm(ticket: Any, target: Int?, reviewed: Status): Status {
        require(target == null || target in 2..4)
        val current = review(ticket, target)
        if (current != reviewed) throw KeecoDeviceData.Refused("magnifier_in_use")
        if (current.controlled && target?.toFloat() == current.state.scale) return current
        if (!apply(target)) throw KeecoDeviceData.Refused("magnifier_change_failed")
        val actual = read()
        observed(actual)
        if (target == null) {
            if (actual.active) throw KeecoDeviceData.Refused("magnifier_change_failed")
            return Status(actual, false)
        }
        if (!actual.active || actual.scale <= 1f || actual == current.state)
            throw KeecoDeviceData.Refused("magnifier_change_failed")
        change = Change(ticket, actual)
        return Status(actual, true)
    }

    fun releaseUnless(valid: (Any) -> Boolean) {
        val previous = change ?: return
        if (valid(previous.ticket)) return
        change = null
        if (read() == previous.state) apply(null)
    }
}
