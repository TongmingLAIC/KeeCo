package ac.cn.tlaic.keeco.trusted

/**
 * One-shot census of PRE-EXISTING envelope ciphertext in the trusted identity
 * database, run by the host composition (TrustedHostHolder.getOrCreate) BEFORE
 * the engine exists — before any secrets face could have minted or sealed.
 *
 * Why it exists: the durable evidence file (`keyring.envelopes`) is written by
 * NEW seal calls only. A database created before that record (or before the
 * provision marker) can hold `ksec1.`/`ksec2.` envelopes in its owner columns
 * while the store directory shows no evidence at all — and the provisioning
 * gate would treat "no marker + no key" as a fresh install and MINT a
 * replacement, silently orphaning that ciphertext. The census closes that gap
 * by asking the ACTUAL trusted storage owner, through the SAME exclusive
 * binding the engine will adopt (committed WAL-visible state, no second
 * connection), whether any owner credential column already holds an envelope.
 *
 * Bounds, deliberately narrow:
 * - Only the owner tables that persist sealed credentials, and only
 *   their credential columns — never message/draft/chat text tables, so user
 *   text that happens to start `ksec` can never become credential evidence.
 * - Existence probes stop at the first MATCH, but proving ABSENCE still walks
 *   that column — so the census touches ONLY these small owner-registry
 *   columns, never chat/message history: the no-match cost is bounded by the
 *   owners' own row counts, not by the database at large. No row value is
 *   read out; nothing but a 0/1 answer leaves SQLite.
 * - Names that do not exist at all yet (a clean first install) are skipped —
 *   an empty database is NOT evidence and must not block initial bootstrap.
 *   A KNOWN owner name that exists as something other than a table (a view,
 *   a trigger, an index-only object) is UNKNOWN schema state, not absence:
 *   the census refuses instead of guessing "fresh install".
 * - A table that EXISTS but cannot be surveyed (unknown/older schema, native
 *   failure) is AMBIGUOUS owner state: the census fails closed instead of
 *   answering a false healthy "no evidence".
 *
 * SQL and identifiers here are static; no value crosses into exceptions or
 * logs (failure details carry taxonomy codes and table names only).
 */
object KeecoLegacyEnvelopeCensus {

    /** Fail-closed census failure; `code` is a taxonomy token, never data. */
    class CensusFailure(val code: String, detail: String) : Exception("$code: $detail")

    /** The single statement is kept semicolon-free for assertSingleStatement. */
    private const val SCHEMA_CENSUS =
        "SELECT name, type FROM sqlite_master WHERE name IN (" +
            "'identity_account_connections', " +
            "'identity_outbound_target_credentials', " +
            "'model_catalog_entries', " +
            "'model_providers')"

    /**
     * Per-owner existence probes. Prefix match on the two envelope versions;
     * `device_key`/`revocation_secret` are sealed wholesale, the catalog keeps
     * its provider envelope in the legacy record JSON's `credentialRef` or, once
     * migrated, in `model_providers.credential_ref` (soft-deleted provider rows
     * still hold live ciphertext, so `deleted` is NOT filtered).
     */
    private val EVIDENCE_PROBES = mapOf(
        "identity_account_connections" to
            "SELECT EXISTS(SELECT 1 FROM identity_account_connections " +
                "WHERE revocation_secret IS NOT NULL AND (" +
                "revocation_secret LIKE 'ksec1.%' OR revocation_secret LIKE 'ksec2.%')) AS evidence",
        "identity_outbound_target_credentials" to
            "SELECT EXISTS(SELECT 1 FROM identity_outbound_target_credentials " +
                "WHERE device_key LIKE 'ksec1.%' OR device_key LIKE 'ksec2.%') AS evidence",
        "model_catalog_entries" to
            "SELECT EXISTS(SELECT 1 FROM model_catalog_entries " +
                "WHERE entity = 'provider' AND (" +
                "json_extract(record, '$.credentialRef') LIKE 'ksec1.%' OR " +
                "json_extract(record, '$.credentialRef') LIKE 'ksec2.%')) AS evidence",
        "model_providers" to
            "SELECT EXISTS(SELECT 1 FROM model_providers " +
                "WHERE credential_ref LIKE 'ksec1.%' OR credential_ref LIKE 'ksec2.%') AS evidence"
    )

    /**
     * True when any owner credential column already holds an envelope. Throws
     * [CensusFailure] on ANY read/shape failure — an unreadable or unknown
     * answer must never be reported as "no evidence".
     */
    fun survey(binding: KeecoSqliteBinding): Boolean {
        val schema = try {
            binding.execute(SCHEMA_CENSUS, emptyList())
        } catch (e: KeecoSqliteBinding.BindingFailure) {
            throw CensusFailure(
                "envelope_census_failed",
                "schema census refused: ${e.code}"
            )
        }
        val schemaTypes = HashMap<String, MutableSet<String>>()
        for (row in schema.rows) {
            val name = row["name"] as? String
                ?: throw CensusFailure(
                    "envelope_census_failed",
                    "schema census returned an unreadable name"
                )
            val type = row["type"] as? String
                ?: throw CensusFailure(
                    "envelope_census_failed",
                    "schema census returned an unreadable type"
                )
            schemaTypes.getOrPut(name) { mutableSetOf() }.add(type)
        }
        for (table in EVIDENCE_PROBES.keys) {
            val types = schemaTypes[table]
            if (types.isNullOrEmpty()) {
                continue // no object of any kind: clean first install
            }
            if ("table" !in types) {
                // The owner name exists as a view/trigger/index-only object:
                // that is unknown schema state under a credential owner's
                // name, not an absent table — refuse rather than guess
                // "fresh install" over possibly-hidden ciphertext.
                throw CensusFailure(
                    "envelope_census_refused",
                    "owner name $table exists as ${types.sorted().joinToString("/")}, not a table"
                )
            }
            val probe = EVIDENCE_PROBES.getValue(table)
            val outcome = try {
                binding.execute(probe, emptyList())
            } catch (e: KeecoSqliteBinding.BindingFailure) {
                throw CensusFailure(
                    "envelope_census_failed",
                    "evidence probe refused for $table: ${e.code}"
                )
            }
            val row = outcome.rows.singleOrNull()
                ?: throw CensusFailure(
                    "envelope_census_failed",
                    "evidence probe for $table returned no row"
                )
            val evidence = row["evidence"]
            if (evidence != 0L && evidence != 1L) {
                throw CensusFailure(
                    "envelope_census_failed",
                    "evidence probe for $table returned an unreadable answer"
                )
            }
            if (evidence == 1L) return true
        }
        return false
    }
}
