package ac.cn.tlaic.keeco

import org.json.JSONArray
import org.json.JSONObject

internal data class KeecoScreeningRule(val ref: String, val number: String, val label: String, val decision: String) {
    init {
        require(ref.matches(Regex("[a-zA-Z0-9:._-]{8,96}")) && validNumber(number))
        require(label.isNotBlank() && label.trim() == label && label.length <= 32 && !Regex("[\\p{Cc}\\p{Cf}]").containsMatchIn(label))
        require(decision in setOf("allow", "silence", "reject"))
    }
    companion object {
        fun validNumber(value: String) = value.matches(Regex("\\+?[0-9]{3,15}"))
    }
    fun json() = JSONObject().put("ref", ref).put("number", number).put("label", label).put("decision", decision)
}

internal data class KeecoCallScreeningRules(
    val rules: List<KeecoScreeningRule> = emptyList(),
    val recent: List<Match> = emptyList()
) {
    data class Match(val ref: String, val at: String, val decision: String)
    init {
        require(rules.size <= 100 && recent.size <= 20)
        require(rules.distinctBy { it.ref }.size == rules.size && rules.distinctBy { it.number }.size == rules.size)
        require(recent.all { hit -> rules.any { it.ref == hit.ref && it.decision == hit.decision } })
    }
    fun rule(ref: String) = rules.singleOrNull { it.ref == ref } ?: conflict()
    fun save(old: String?, rule: KeecoScreeningRule): KeecoCallScreeningRules {
        if (old != null && this.rule(old).number != rule.number) conflict()
        if (rules.any { it.ref == rule.ref || it.number == rule.number && it.ref != old }) conflict()
        if (rules.size >= 100 && old == null) throw KeecoDeviceData.Refused("screening_limit")
        return if (old == null) copy(rules = listOf(rule) + rules)
            else copy(rules = rules.map { if (it.ref == old) rule else it }, recent = recent.filterNot { it.ref == old })
    }
    fun remove(ref: String): KeecoCallScreeningRules {
        val item = rule(ref)
        return copy(rules = rules - item, recent = recent.filterNot { it.ref == ref })
    }
    fun hit(rule: KeecoScreeningRule, at: String) =
        copy(recent = (listOf(Match(rule.ref, at, rule.decision)) + recent).take(20))

    fun json() = JSONObject().put("rules", JSONArray(rules.map { it.json() })).put("recent", JSONArray(recent.map {
        JSONObject().put("ref", it.ref).put("at", it.at).put("decision", it.decision)
    }))

    companion object {
        // -1 denotes an observation made outside the role. A later independent grant does not
        // retroactively become a role grant, and a permission that was revoked stays removed.
        fun addedGrants(before: Int, prior: Int, granted: Int, held: Boolean): Int = when {
            !held -> -1
            prior >= 0 -> prior and granted
            before >= 0 -> granted and before.inv()
            else -> 0
        }

        private fun conflict(): Nothing = throw KeecoDeviceData.Refused("screening_conflict")

        fun parse(json: JSONObject): KeecoCallScreeningRules {
            val rules = json.getJSONArray("rules")
            val recent = json.getJSONArray("recent")
            return KeecoCallScreeningRules(
                List(rules.length()) { index ->
                    val item = rules.getJSONObject(index)
                    KeecoScreeningRule(item.getString("ref"), item.getString("number"),
                        item.getString("label"), item.getString("decision"))
                },
                List(recent.length()) { index ->
                    val item = recent.getJSONObject(index)
                    Match(item.getString("ref"), item.getString("at"), item.getString("decision"))
                })
        }
    }
}
