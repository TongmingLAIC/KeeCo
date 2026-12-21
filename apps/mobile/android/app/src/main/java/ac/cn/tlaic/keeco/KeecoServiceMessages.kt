package ac.cn.tlaic.keeco

internal object KeecoServiceMessages {
    // Never classify an unknown address as a service just because it isn't a local mobile number.
    private val service = Regex("106[589][0-9]{4,16}|10000|10010|10086|12306|955[0-9]{2}")
    fun accepts(address: String?) = address != null && service.matches(address)

    // Android MMS addresses use the PDU field numbers for From / To. A second recipient,
    // CC/BCC or an unrecognised row leaves the single-party scope unproven.
    class Peer(private val sent: Boolean, private val serviceOnly: Boolean) {
        private var number: String? = null
        private var ambiguous = false
        private var self = false

        fun add(type: Int, address: String?) {
            if (sent && type == 137 && address == "insert-address-token" && !self) {
                self = true
                return
            }
            if (type != (if (sent) 151 else 137) || number != null || address.isNullOrBlank()) {
                ambiguous = true
                return
            }
            number = address
        }

        fun result(): String? = if (serviceOnly && (ambiguous || !accepts(number))) null else number.orEmpty()
    }
}
