package ac.cn.tlaic.keeco

/** Never interpret an externally supplied tel URI as DTMF, an extension or a network service code. */
internal object KeecoPhonePolicy {
    private val phone = Regex("\\+?[0-9]{1,32}")
    private val separators = Regex("[() .-]")
    private val manual = Regex("\\+?[0-9*#]{1,32}")

    fun external(raw: String?): String = raw?.takeIf { it.length <= 96 }?.replace(separators, "")
        ?.takeIf(phone::matches).orEmpty()
    fun callable(raw: String) = manual.matches(raw) && raw.any { it in '0'..'9' }
    fun key(char: Char) = char in "0123456789*#"
    fun append(raw: String, char: Char): String = when {
        char == '+' && raw.isEmpty() -> "+"
        !key(char) || raw.removePrefix("+").length >= 32 -> raw
        else -> raw + char
    }
}
