package ac.cn.tlaic.keeco.trusted

import android.content.Context
import android.util.Base64
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.File
import java.io.FileOutputStream
import java.security.KeyStore
import java.security.UnrecoverableKeyException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * AndroidKeyStore-backed implementation of the shared `SecureStorageBinding`
 * contract (src/secure-storage.ts): get/set/delete of string slots.
 *
 * - Values are sealed with a real AndroidKeyStore AES-256-GCM key (no key
 *   material ever leaves the keystore) using a FRESH random 12-byte nonce per
 *   encryption; the nonce and GCM tag travel with the ciphertext envelope.
 * - The sealed envelope persists as an app-private file. Replacement is
 *   atomic and failure-preserving: the previous ciphertext is NOT deleted on
 *   a failed write, so a failed replace never loses the stored secret.
 * - Plaintext exists only inside this class, on the native side of the seam.
 * - Provisioning lifetime is OWNED durably: a nonsecret record in the store
 *   directory marks that this alias was provisioned on this installation.
 *   First use mints the key and records it; a provisioned keyring whose
 *   keystore entry later vanishes (AndroidKeyStore keys are never backed up,
 *   so every envelope sealed so far is irreversibly unreadable) fails closed
 *   with INVALIDATED on readiness AND sealing — it can never silently mint
 *   replacement material under the unchanged identity. Even WITHOUT the
 *   record, historical ciphertext (slot files here, the durable
 *   external-envelope record, or pre-existing database envelopes the startup
 *   census notes) blocks minting: that
 *   state is a lost legacy keyring, also INVALIDATED. Legacy keyrings whose
 *   key predates the record keep their key and get the record backfilled;
 *   nothing is deleted, migrated, or re-sealed. Marker, directory, or
 *   evidence reads that fail are ambiguous owner state and fail closed
 *   UNAVAILABLE instead of guessing "fresh install".
 * - Distinct failures: absent slot = null; a key that is missing or was
 *   invalidated by the OS = INVALIDATED; keystore/provider failure =
 *   UNAVAILABLE; GCM tag failure (tamper/corrupt envelope) = CORRUPT; the
 *   platform refusing the operation = REFUSED. The shared adapter classifies
 *   these into its refusal vocabulary; raw platform text never crosses.
 * - No deterministic dev key, no plaintext fallback file, no UI access.
 * - There is deliberately NO destructive wipe/reset helper here: production
 *   code must not expose a "delete everything" switch. Test cleanup lives in
 *   the instrumentation fixtures (KeystoreTestFixtures) with scoped aliases.
 */
class KeecoKeystore private constructor(
    private val context: Context,
    private val alias: String
) {

    class KeystoreFailure(
        val kind: Kind,
        detail: String
    ) : Exception("$kind: $detail") {
        enum class Kind { UNAVAILABLE, INVALIDATED, CORRUPT, REFUSED }
    }

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val CIPHER_TRANSFORMATION = "AES/GCM/NoPadding"
        private const val GCM_TAG_BYTES = 16
        private const val GCM_NONCE_BYTES = 12
        private const val MAX_PLAINTEXT_BYTES = 8 * 1024
        private const val MAX_ENVELOPE_BYTES = 5 + GCM_NONCE_BYTES + MAX_PLAINTEXT_BYTES + GCM_TAG_BYTES

        // Strict namespaces: a slot key or alias outside this shape is
        // refused outright, never normalized — no traversal, no collision.
        private val SLOT_KEY = Regex("^[a-z0-9][a-z0-9._-]{0,127}$")
        private val ALIAS_SUFFIX = Regex("^[a-z0-9-]{1,32}$")

        /**
         * Rotation slot suffixes of a keyring family: `.r0`..`.r999` (no
         * leading zeros). Membership is judged PER STORE INSTANCE — see
         * [KeecoKeystore.isInKeyring] — so an instrumented store with a
         * scoped alias suffix never accepts envelopes routed to the
         * production alias (or vice versa).
         */
        private val ROTATION_SLOT = Regex("^r([0-9]|[1-9][0-9]{1,2})$")
        private const val MAX_ALIAS_BYTES = 64

        // The shared enterprise owner's widest row binding is
        // `identity_outbound_target_credentials:v1:cloud:<tenantId>` — 40
        // ASCII prefix chars + `cloud:` + the shared tenantReference's 256
        // ASCII chars = 302 bytes (ASCII, so chars equal bytes). The bound is
        // finite but must COVER that complete canonical value; a shorter cap
        // would reject valid owner rows instead of protecting anything.
        private const val MAX_AAD_BYTES = 302
        private const val MAX_ENVELOPE_V2_BYTES =
            6 + MAX_ALIAS_BYTES + GCM_NONCE_BYTES + MAX_PLAINTEXT_BYTES + GCM_TAG_BYTES

        /** Versioned prefix of a self-contained envelope string (no file). */
        private const val ENVELOPE_PREFIX = "ksec1."

        /** v2 prefix: AAD-authenticated, slot-routed (keyring-ready). */
        private const val ENVELOPE_PREFIX_V2 = "ksec2."

        /**
         * Durable NONSECRET owner record that this keyring alias was
         * provisioned on this installation. Presence alone is the signal
         * (the label inside is debuggability, never key material); the
         * file lives in the store's own app-private directory and is
         * written as atomically as the slot files (tmp + fsync + rename).
         */
        private const val PROVISION_MARKER_NAME = "keyring.provisioned"
        private const val PROVISION_MARKER_LABEL = "keeco.keyring.provisioned.v1"

        /**
         * Durable NONSECRET evidence that envelope-protected ciphertext
         * exists OUTSIDE this store directory (the callers' own databases:
         * catalog credentialRef rows, account-connection device keys). The
         * envelope faces are the ONE seam those refs ever cross, so each
         * successful seal records it here — the keystore cannot scan other
         * owners' databases, and this record is how "a keyring existed and
         * sealed data" stays distinguishable from a fresh install after the
         * keystore entry is gone.
         */
        private const val ENVELOPE_EVIDENCE_NAME = "keyring.envelopes"
        private const val ENVELOPE_EVIDENCE_LABEL = "keeco.keyring.envelopes.v1"

        /** Slot ciphertext files: `$key.bin` inside the store directory. */
        private const val SLOT_FILE_SUFFIX = ".bin"

        /**
         * Opens the single-slot store under the canonical alias. [aliasSuffix]
         * exists ONLY so instrumentation fixtures can use scoped test aliases.
         */
        fun open(context: Context, aliasSuffix: String? = null): KeecoKeystore {
            if (aliasSuffix != null && !ALIAS_SUFFIX.matches(aliasSuffix)) {
                throw KeystoreFailure(KeystoreFailure.Kind.REFUSED, "alias suffix refused")
            }
            val base = "keeco.trusted.v1"
            val alias = if (aliasSuffix.isNullOrEmpty()) base else "$base.$aliasSuffix"
            return KeecoKeystore(context.applicationContext, alias)
        }
    }

    private val directory: File
        get() = File(context.filesDir, "secure-storage/$alias")

    private fun slotFile(key: String): File {
        if (!SLOT_KEY.matches(key)) {
            throw KeystoreFailure(KeystoreFailure.Kind.REFUSED, "slot key refused")
        }
        return File(directory, "$key.bin")
    }

    private fun obtainKey(create: Boolean, aliasOverride: String? = null): SecretKey {
        val keyAlias = aliasOverride ?: alias
        val keyStore = try {
            KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        } catch (e: Exception) {
            throw KeystoreFailure(KeystoreFailure.Kind.UNAVAILABLE, "the keystore provider is unreachable")
        }
        val existing = try {
            keyStore.getEntry(keyAlias, null) as? KeyStore.SecretKeyEntry
        } catch (e: UnrecoverableKeyException) {
            throw KeystoreFailure(KeystoreFailure.Kind.INVALIDATED, "the key exists but cannot be recovered")
        } catch (e: KeyPermanentlyInvalidatedException) {
            throw KeystoreFailure(KeystoreFailure.Kind.INVALIDATED, "the key was invalidated by the OS")
        } catch (e: Exception) {
            throw KeystoreFailure(KeystoreFailure.Kind.UNAVAILABLE, "the keystore could not be read")
        }
        if (existing != null) return existing.secretKey
        if (!create) {
            throw KeystoreFailure(KeystoreFailure.Kind.INVALIDATED, "the keystore entry is missing")
        }
        return try {
            val generator = KeyGenerator.getInstance(
                KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE
            )
            generator.init(
                KeyGenParameterSpec.Builder(
                    keyAlias,
                    KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
                )
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .setRandomizedEncryptionRequired(false) // WE supply the nonce, freshly
                    .build()
            )
            generator.generateKey()
        } catch (e: Exception) {
            throw KeystoreFailure(KeystoreFailure.Kind.UNAVAILABLE, "key generation failed")
        }
    }

    // ---- provisioning lifetime (durable, nonsecret) ------------------------
    //
    // `obtainKey(create = true)` MINTS a key when the entry is missing. That
    // is correct exactly once per installation (first provision) and
    // catastrophic afterwards: AndroidKeyStore keys are never backed up, so a
    // vanished entry means every envelope sealed so far is IRREVERSIBLY
    // unreadable. A silent re-mint under the unchanged alias would report the
    // old keyring "ready" while orphaning all of its ciphertext. An in-memory
    // flag cannot tell a first provision from a loss after a restart, so the
    // record is a NONSECRET marker file in this store's own app-private
    // directory:
    //
    //   key present + marker present → normal operation
    //   key missing + marker present → typed INVALIDATED, never re-minted
    //   key present + marker missing → LEGACY keyring (key predates the
    //                                  record): the key is PRESERVED and the
    //                                  record backfilled — nothing deleted,
    //                                  migrated, or re-sealed
    //   key missing + marker missing → first provision ONLY without
    //                                  historical ciphertext evidence (see
    //                                  below); with evidence it is a lost
    //                                  legacy keyring → typed INVALIDATED
    //
    // The mint happens BEFORE the record write: a crash between the two lands
    // in the legacy row (key preserved), never in the loss row. No rotation
    // exists — the envelope slot shape is deliberately not rotation support.
    //
    // "key missing + marker missing" is NOT automatically a first provision:
    // historical ciphertext this installation once sealed (slot files in this
    // directory, or the durable external-envelope record) proves a PRIOR
    // keyring whose loss is already irreversible — that state answers the
    // same typed INVALIDATED and never mints:
    //
    //   key missing + marker missing + ciphertext evidence → INVALIDATED
    //   key missing + marker missing + no evidence       → first provision
    //
    // Envelope-protected data in the CALLERS' own databases cannot be scanned
    // from here, which is why TWO seams record it: every NEW envelope the seal
    // faces hand out writes the nonsecret evidence file, and the host
    // composition runs KeecoLegacyEnvelopeCensus at startup (before the engine
    // exists) so envelopes stored BEFORE either record existed — pre-marker,
    // pre-evidence databases — are noted via notePreexistingEnvelopeEvidence
    // instead of surfacing as a "fresh install". Marker, directory, evidence,
    // or census reads that FAIL are ambiguous owner state and fail closed
    // UNAVAILABLE — an unreadable answer must never be read as "no evidence"
    // and minted over.

    private fun provisionMarker(): File = File(directory, PROVISION_MARKER_NAME)

    private fun wasProvisioned(): Boolean = try {
        provisionMarker().exists()
    } catch (e: Exception) {
        // An unreadable owner record is ambiguous state; provisioning must
        // fail closed rather than guess "first provision".
        throw KeystoreFailure(KeystoreFailure.Kind.UNAVAILABLE, "provision record unreadable")
    }

    private fun envelopeEvidenceFile(): File = File(directory, ENVELOPE_EVIDENCE_NAME)

    /**
     * Durable NONSECRET record that envelope-protected ciphertext exists in
     * the callers' own storage. Written by the envelope seal faces BEFORE the
     * ref is returned, so a caller that stores it can never be mistaken for a
     * fresh install later — and a record-write failure fails the seal typed
     * (the caller rolls back; no envelope exists without its evidence).
     */
    private fun recordExternalEnvelopeUse() {
        writeOwnerRecord(envelopeEvidenceFile(), ENVELOPE_EVIDENCE_LABEL)
    }

    /**
     * Records durable evidence for envelopes that predate the evidence file
     * itself. Called by the host composition (TrustedHostHolder) at startup,
     * BEFORE any secrets face can run, when KeecoLegacyEnvelopeCensus found
     * `ksec1.`/`ksec2.` ciphertext already stored in the trusted database's
     * owner columns. After this note the existing provisioning gate answers
     * that state truthfully: an intact legacy key is PRESERVED and usable
     * (record backfilled), a missing key is the typed INVALIDATED loss —
     * never a fresh-install mint over silently orphaned ciphertext. The write
     * is the same atomic, idempotent, NONSECRET owner record the seal faces
     * use; a failure propagates typed so the caller fails closed instead of
     * proceeding with unrecordable evidence.
     */
    fun notePreexistingEnvelopeEvidence() {
        recordExternalEnvelopeUse()
    }

    private fun hasExternalEnvelopeEvidence(): Boolean = try {
        envelopeEvidenceFile().exists()
    } catch (e: Exception) {
        throw KeystoreFailure(KeystoreFailure.Kind.UNAVAILABLE, "envelope evidence unreadable")
    }

    /**
     * Slot ciphertext files (`*.bin`) in this store's own directory: direct,
     * keystore-visible proof that a keyring sealed data here. An unreadable
     * directory (missing listing, a non-directory at the path, refusal) is
     * ambiguous evidence state and fails closed UNAVAILABLE — it must never
     * be read as "no evidence".
     */
    private fun hasSlotCiphertextFiles(): Boolean {
        val dir = directory
        val entries = try {
            if (!dir.exists()) return false // a fresh install has no directory yet
            if (!dir.isDirectory) {
                throw KeystoreFailure(KeystoreFailure.Kind.UNAVAILABLE, "store directory unreadable")
            }
            dir.listFiles()
                ?: throw KeystoreFailure(KeystoreFailure.Kind.UNAVAILABLE, "store directory unreadable")
        } catch (e: KeystoreFailure) {
            throw e
        } catch (e: Exception) {
            throw KeystoreFailure(KeystoreFailure.Kind.UNAVAILABLE, "store directory unreadable")
        }
        return entries.any { it.isFile && it.name.endsWith(SLOT_FILE_SUFFIX) }
    }

    /**
     * Does historical ciphertext exist that a minted replacement keyring
     * would silently orphan? (Slot files here, or recorded external
     * envelopes.) Both checks fail closed on read errors.
     */
    private fun hasHistoricalCiphertextEvidence(): Boolean =
        hasSlotCiphertextFiles() || hasExternalEnvelopeEvidence()

    /**
     * Atomically (tmp + fsync + rename) writes a NONSECRET owner record;
     * a lost race (the target appeared concurrently) is tolerated, any other
     * failure throws typed REFUSED.
     */
    private fun writeOwnerRecord(target: File, label: String) {
        if (target.exists()) return
        directory.mkdirs()
        val tmp = File(directory, "${target.name}.tmp")
        try {
            FileOutputStream(tmp).use { stream ->
                stream.write(label.toByteArray(Charsets.US_ASCII))
                stream.fd.sync() // durability before the atomic swap
            }
            tmp.setReadable(true, true)
            tmp.setWritable(true, true)
            if (!tmp.renameTo(target) && !target.exists()) {
                throw KeystoreFailure(KeystoreFailure.Kind.REFUSED, "owner record failed")
            }
        } catch (e: Exception) {
            throw if (e is KeystoreFailure) e
            else KeystoreFailure(KeystoreFailure.Kind.REFUSED, "owner record failed")
        } finally {
            tmp.delete()
        }
    }

    private fun markProvisioned() {
        writeOwnerRecord(provisionMarker(), PROVISION_MARKER_LABEL)
    }

    /**
     * The ONE provisioning gate every key-CREATING path goes through
     * ([activeKeyId] and both envelope encrypt paths; the decrypt paths stay
     * create=false). A provisioned keyring whose entry is gone throws the
     * typed INVALIDATED loss failure instead of minting replacement material
     * under the unchanged identity. Without a record, HISTORICAL CIPHERTEXT
     * decides: evidence + a still-existing key is a LEGACY keyring (key
     * preserved, record backfilled); evidence + no key is a LOST legacy
     * keyring (typed INVALIDATED — minting would orphan that ciphertext
     * silently); no evidence at all is a first provision, which mints and
     * records DURABLY before any ciphertext is sealed under it.
     */
    private fun obtainProvisionedKey(): SecretKey {
        if (wasProvisioned()) {
            return obtainKey(create = false)
        }
        if (hasHistoricalCiphertextEvidence()) {
            // A legacy keyring that already sealed data: its key must still
            // exist — a mint is NEVER acceptable under evidence, because the
            // historical ciphertext would decrypt under nothing but the key
            // that sealed it.
            val key = try {
                obtainKey(create = false)
            } catch (e: KeystoreFailure) {
                if (e.kind == KeystoreFailure.Kind.INVALIDATED) {
                    throw KeystoreFailure(
                        KeystoreFailure.Kind.INVALIDATED,
                        "historical ciphertext exists but its keyring is gone"
                    )
                }
                throw e
            }
            markProvisioned()
            return key
        }
        // obtainKey(create=true) mints on a fresh install and RETURNS THE
        // EXISTING key for a legacy keyring — either way that key is the
        // one this installation now owns, and the record must outlive it.
        val key = obtainKey(create = true)
        markProvisioned()
        return key
    }

    /** Reads a slot; null when absent. Throws [KeystoreFailure] otherwise. */
    fun get(key: String): String? {
        val file = slotFile(key)
        if (!file.exists()) return null
        val envelope = try {
            if (file.length() > MAX_ENVELOPE_BYTES) {
                throw KeystoreFailure(KeystoreFailure.Kind.CORRUPT, "envelope exceeds the size bound")
            }
            file.readBytes()
        } catch (e: KeystoreFailure) {
            throw e
        } catch (e: Exception) {
            throw KeystoreFailure(KeystoreFailure.Kind.REFUSED, "slot read failed")
        }
        return decryptEnvelope(envelope)
    }

    // ---- self-contained envelopes (no file I/O) --------------------------
    //
    // The SAME master key, cipher and binary envelope format as the slots,
    // but the envelope travels as an opaque versioned STRING the CALLER
    // stores (e.g. the catalog's credentialRef column, inside its own
    // transaction). Sealing writes NO file — a failed/conflicting store
    // transaction can never orphan a secret.

    /** Seals [plaintext] into an opaque self-contained envelope string. */
    fun sealEnvelope(plaintext: String): String {
        val plain = plaintext.toByteArray(Charsets.UTF_8)
        if (plain.isEmpty() || plain.size > MAX_PLAINTEXT_BYTES) {
            throw KeystoreFailure(KeystoreFailure.Kind.REFUSED, "value out of bounds")
        }
        val envelope = encryptToEnvelope(plain)
        // The ref leaves for the CALLER's storage: durably record the
        // nonsecret external-envelope evidence BEFORE handing it out, so
        // this installation can never again be mistaken for a fresh install
        // once the keyring is lost. A failed record fails the seal typed —
        // the caller discards the envelope, so no ciphertext is ever stored
        // without its evidence.
        recordExternalEnvelopeUse()
        return ENVELOPE_PREFIX + Base64.encodeToString(envelope, Base64.NO_WRAP)
    }

    /** Opens an envelope string produced by [sealEnvelope]. */
    fun openEnvelope(ref: String): String {
        if (!ref.startsWith(ENVELOPE_PREFIX)) {
            throw KeystoreFailure(KeystoreFailure.Kind.REFUSED, "not a sealed envelope reference")
        }
        val envelope = try {
            Base64.decode(ref.removePrefix(ENVELOPE_PREFIX), Base64.NO_WRAP)
        } catch (e: IllegalArgumentException) {
            throw KeystoreFailure(KeystoreFailure.Kind.CORRUPT, "envelope is not valid base64")
        }
        if (envelope.size > MAX_ENVELOPE_BYTES) {
            throw KeystoreFailure(KeystoreFailure.Kind.CORRUPT, "envelope exceeds the size bound")
        }
        return decryptEnvelope(envelope)
    }

    // ---- AAD-authenticated envelopes (phase 5d enterprise) ---------------
    //
    // The enterprise credential rows bind each ciphertext to its row with
    // AUTHENTICATED additional data (the desktop OutboundCredentialSealer's
    // `aad` — the targetScope/connection id), so a blob copied between rows
    // refuses to authenticate instead of silently naming the wrong target.
    // v2 envelopes are slot-routed: the sealing key's ring slot travels IN
    // the envelope, so a FUTURE rotation can keep every old ciphertext
    // readable. No rotation is implemented today: production sealing always
    // uses the canonical alias, `activeKeyId` reports exactly that slot, and
    // the envelope shape alone is never claimed as rotate/reseal acceptance.
    // Sealing and readiness share ONE provisioning gate: a provisioned
    // keyring whose keystore entry vanished can neither report ready nor
    // mint replacement material — every path answers the typed loss failure.
    // Key ids exposed for provenance are stable slot identifiers (sha256
    // prefix of the alias), never key material — and reporting one requires
    // the slot to actually be obtainable, not merely named by metadata.

    /**
     * Stable slot identifier of the ACTIVE key (sha256 prefix, not material).
     * Honest readiness: the id is reported only after the slot proves usable
     * through the provisioning gate — first use provisions and records the
     * keyring durably; a provisioned keyring whose entry vanished answers the
     * typed INVALIDATED loss failure (the same failure a seal would throw).
     * `AccountConnections.ready()` builds on this, so alias metadata
     * alone can never be mistaken for a working keyring — and a lost one can
     * never be silently re-minted into looking ready.
     */
    fun activeKeyId(): String {
        obtainProvisionedKey()
        return KeecoCrypto.sha256Hex(alias).substring(0, 16)
    }

    /** Seals [plaintext] AUTHENTICATED to [aad] under the active key slot. */
    fun sealEnvelopeAad(plaintext: String, aad: ByteArray): String {
        val plain = plaintext.toByteArray(Charsets.UTF_8)
        if (plain.isEmpty() || plain.size > MAX_PLAINTEXT_BYTES) {
            throw KeystoreFailure(KeystoreFailure.Kind.REFUSED, "value out of bounds")
        }
        if (aad.isEmpty() || aad.size > MAX_AAD_BYTES) {
            throw KeystoreFailure(KeystoreFailure.Kind.REFUSED, "aad out of bounds")
        }
        val envelope = encryptToEnvelopeV2(plain, aad)
        // Same external-envelope evidence duty as the v1 face: the row-bound
        // ref is about to leave for the caller's database.
        recordExternalEnvelopeUse()
        return ENVELOPE_PREFIX_V2 + Base64.encodeToString(envelope, Base64.NO_WRAP)
    }

    /** Opens a v2 envelope with its AAD. A v1 envelope is REFUSED here: it
     *  carries no AAD binding, and silently authenticating without one would
     *  drop the row-binding guarantee the caller asked for. */
    fun openEnvelopeAad(ref: String, aad: ByteArray): String {
        if (!ref.startsWith(ENVELOPE_PREFIX_V2)) {
            throw KeystoreFailure(
                KeystoreFailure.Kind.REFUSED,
                if (ref.startsWith(ENVELOPE_PREFIX)) {
                    "legacy envelope carries no aad binding"
                } else {
                    "not a sealed envelope reference"
                }
            )
        }
        if (aad.isEmpty() || aad.size > MAX_AAD_BYTES) {
            throw KeystoreFailure(KeystoreFailure.Kind.REFUSED, "aad out of bounds")
        }
        val envelope = try {
            Base64.decode(ref.removePrefix(ENVELOPE_PREFIX_V2), Base64.NO_WRAP)
        } catch (e: IllegalArgumentException) {
            throw KeystoreFailure(KeystoreFailure.Kind.CORRUPT, "envelope is not valid base64")
        }
        return decryptParsedEnvelopeV2(parseEnvelopeV2(envelope), aad)
    }

    /**
     * Was this ref sealed under the ACTIVE key slot, tag+AAD AUTHENTICATED?
     * The shared SecretsBox gate decides whether a row may SKIP resealing, so
     * an unauthenticated alias comparison is not enough: the GCM tag must
     * verify over ciphertext AND aad using the active slot. A wrong-row AAD
     * or tampered blob answers false (not already-sealed); structurally
     * malformed input stays a typed CORRUPT failure; keystore
     * unavailability/invalidation stays a typed failure the caller can bubble
     * — exactly the shared SecretsBox semantics. (v1 ⇒ false.)
     */
    fun sealedByActiveKey(ref: String, aad: ByteArray): Boolean {
        if (!ref.startsWith(ENVELOPE_PREFIX_V2)) return false
        if (aad.isEmpty() || aad.size > MAX_AAD_BYTES) {
            throw KeystoreFailure(KeystoreFailure.Kind.REFUSED, "aad out of bounds")
        }
        val envelope = try {
            Base64.decode(ref.removePrefix(ENVELOPE_PREFIX_V2), Base64.NO_WRAP)
        } catch (e: IllegalArgumentException) {
            throw KeystoreFailure(KeystoreFailure.Kind.CORRUPT, "envelope is not valid base64")
        }
        val parsed = parseEnvelopeV2(envelope)
        if (parsed.slotAlias != alias) return false
        // Authenticate, don't trust the header: decrypt under the ACTIVE slot
        // and discard the plaintext. Tag mismatch (wrong AAD, tampered
        // ciphertext, wrong slot key) ⇒ NOT already-sealed; a keystore
        // failure rethrows — the gate never masks a broken keyring.
        return try {
            decryptParsedEnvelopeV2(parsed, aad)
            true
        } catch (e: KeystoreFailure) {
            if (e.kind == KeystoreFailure.Kind.CORRUPT) false else throw e
        }
    }

    /**
     * Envelope v2: version:int32 BE (=2) | aliasLen:byte | alias(ascii) |
     * nonceLen:byte | nonce | ciphertext+tag, GCM-authenticated over [aad].
     */
    private fun encryptToEnvelopeV2(plain: ByteArray, aad: ByteArray): ByteArray {
        if (alias.toByteArray(Charsets.US_ASCII).size > MAX_ALIAS_BYTES) {
            throw KeystoreFailure(KeystoreFailure.Kind.REFUSED, "keyring alias out of bounds")
        }
        // Provision (or refuse on loss) BEFORE anything is sealed under the
        // key: a successfully returned envelope always implies a recorded,
        // owned keyring.
        val key = obtainProvisionedKey()
        val nonce = ByteArray(GCM_NONCE_BYTES)
        KeecoCrypto.nextBytes(nonce)
        val sealed = try {
            val cipher = Cipher.getInstance(CIPHER_TRANSFORMATION)
            cipher.init(
                Cipher.ENCRYPT_MODE,
                key,
                GCMParameterSpec(GCM_TAG_BYTES * 8, nonce)
            )
            cipher.updateAAD(aad)
            cipher.doFinal(plain)
        } catch (e: KeystoreFailure) {
            throw e
        } catch (e: KeyPermanentlyInvalidatedException) {
            throw KeystoreFailure(KeystoreFailure.Kind.INVALIDATED, "the key was invalidated by the OS")
        } catch (e: Exception) {
            throw KeystoreFailure(KeystoreFailure.Kind.UNAVAILABLE, "encryption failed")
        }
        val aliasBytes = alias.toByteArray(Charsets.US_ASCII)
        val envelope = ByteArray(6 + aliasBytes.size + nonce.size + sealed.size)
        envelope[0] = 0; envelope[1] = 0; envelope[2] = 0; envelope[3] = 2
        envelope[4] = aliasBytes.size.toByte()
        aliasBytes.copyInto(envelope, 5)
        envelope[5 + aliasBytes.size] = nonce.size.toByte()
        nonce.copyInto(envelope, 6 + aliasBytes.size)
        sealed.copyInto(envelope, 6 + aliasBytes.size + nonce.size)
        return envelope
    }

    /** A fully structure-validated v2 envelope: named slot + its parts. */
    private class EnvelopeV2(val slotAlias: String, val nonce: ByteArray, val sealed: ByteArray)

    /**
     * THIS store's keyring family: the canonical alias plus its rotation
     * slots (`alias.r0`..`alias.r999`). Per-instance on purpose — an
     * instrumented store opened with a scoped alias suffix must never accept
     * envelopes routed to the production alias (or vice versa), and no test
     * falls back to the production alias for convenience.
     */
    private fun isInKeyring(candidate: String): Boolean {
        if (candidate == alias) return true
        val prefix = "$alias."
        if (!candidate.startsWith(prefix)) return false
        return ROTATION_SLOT.matches(candidate.substring(prefix.length))
    }

    /**
     * Validates EVERY structural bound of a v2 envelope BEFORE any byte is
     * indexed: overall size, minimum length (version 4 + aliasLen 1 +
     * nonceLen 1 + tag), version, alias-length window, presence of the alias
     * AND the following nonceLen byte, the exact GCM nonce length, and a
     * ciphertext at least one tag long — then ring-membership of the named
     * slot. Malformed input is always a typed CORRUPT failure, never an
     * out-of-bounds index.
     */
    private fun parseEnvelopeV2(envelope: ByteArray): EnvelopeV2 {
        if (envelope.size > MAX_ENVELOPE_V2_BYTES) {
            throw KeystoreFailure(KeystoreFailure.Kind.CORRUPT, "envelope exceeds the size bound")
        }
        if (envelope.size < 6) {
            throw KeystoreFailure(KeystoreFailure.Kind.CORRUPT, "envelope too short")
        }
        val version =
            ((envelope[0].toInt() and 0xFF) shl 24) or ((envelope[1].toInt() and 0xFF) shl 16) or
                ((envelope[2].toInt() and 0xFF) shl 8) or (envelope[3].toInt() and 0xFF)
        if (version != 2) {
            throw KeystoreFailure(KeystoreFailure.Kind.CORRUPT, "unknown envelope version")
        }
        val aliasLen = envelope[4].toInt() and 0xFF
        // The nonceLen byte sits at 5+aliasLen, so it requires size >= 6+aliasLen.
        if (aliasLen == 0 || aliasLen > MAX_ALIAS_BYTES || envelope.size < 6 + aliasLen) {
            throw KeystoreFailure(KeystoreFailure.Kind.CORRUPT, "envelope malformed")
        }
        val nonceLen = envelope[5 + aliasLen].toInt() and 0xFF
        if (nonceLen != GCM_NONCE_BYTES ||
            envelope.size < 6 + aliasLen + nonceLen + GCM_TAG_BYTES
        ) {
            throw KeystoreFailure(KeystoreFailure.Kind.CORRUPT, "envelope malformed")
        }
        val slotAlias = try {
            String(envelope.copyOfRange(5, 5 + aliasLen), Charsets.US_ASCII)
        } catch (e: Exception) {
            throw KeystoreFailure(KeystoreFailure.Kind.CORRUPT, "envelope malformed")
        }
        if (!isInKeyring(slotAlias)) {
            throw KeystoreFailure(KeystoreFailure.Kind.CORRUPT, "envelope names a key outside the ring")
        }
        return EnvelopeV2(
            slotAlias,
            envelope.copyOfRange(6 + aliasLen, 6 + aliasLen + nonceLen),
            envelope.copyOfRange(6 + aliasLen + nonceLen, envelope.size)
        )
    }

    /** Decrypts a structurally validated envelope with its OWN ring slot. */
    private fun decryptParsedEnvelopeV2(parsed: EnvelopeV2, aad: ByteArray): String {
        val plain = try {
            val cipher = Cipher.getInstance(CIPHER_TRANSFORMATION)
            cipher.init(
                Cipher.DECRYPT_MODE,
                // The envelope's OWN slot decrypts it — a future rotation
                // keeps old ciphertexts readable while new seals land under
                // the active key. create=false: a missing slot must never
                // mint a key.
                obtainKey(create = false, aliasOverride = parsed.slotAlias),
                GCMParameterSpec(GCM_TAG_BYTES * 8, parsed.nonce)
            )
            cipher.updateAAD(aad)
            cipher.doFinal(parsed.sealed)
        } catch (e: KeystoreFailure) {
            throw e
        } catch (e: KeyPermanentlyInvalidatedException) {
            throw KeystoreFailure(KeystoreFailure.Kind.INVALIDATED, "the key was invalidated by the OS")
        } catch (e: javax.crypto.AEADBadTagException) {
            throw KeystoreFailure(KeystoreFailure.Kind.CORRUPT, "decryption failed: tag mismatch")
        } catch (e: Exception) {
            throw KeystoreFailure(KeystoreFailure.Kind.UNAVAILABLE, "decryption failed")
        }
        return String(plain, Charsets.UTF_8)
    }

    /** Envelope: version:int32 BE | nonceLen:byte | nonce | ciphertext+tag */
    private fun encryptToEnvelope(plain: ByteArray): ByteArray {
        // Same gate as v2/activeKeyId: the legacy seal and slot-set paths must
        // not bypass the provisioning-lifetime loss check.
        val key = obtainProvisionedKey()
        val nonce = ByteArray(GCM_NONCE_BYTES)
        KeecoCrypto.nextBytes(nonce)
        val sealed = try {
            val cipher = Cipher.getInstance(CIPHER_TRANSFORMATION)
            cipher.init(
                Cipher.ENCRYPT_MODE,
                key,
                GCMParameterSpec(GCM_TAG_BYTES * 8, nonce)
            )
            cipher.doFinal(plain)
        } catch (e: KeystoreFailure) {
            throw e
        } catch (e: KeyPermanentlyInvalidatedException) {
            throw KeystoreFailure(KeystoreFailure.Kind.INVALIDATED, "the key was invalidated by the OS")
        } catch (e: Exception) {
            throw KeystoreFailure(KeystoreFailure.Kind.UNAVAILABLE, "encryption failed")
        }
        val envelope = ByteArray(5 + nonce.size + sealed.size)
        envelope[0] = 0; envelope[1] = 0; envelope[2] = 0; envelope[3] = 1
        envelope[4] = nonce.size.toByte()
        nonce.copyInto(envelope, 5)
        sealed.copyInto(envelope, 5 + nonce.size)
        return envelope
    }

    private fun decryptEnvelope(envelope: ByteArray): String {
        if (envelope.size < 6) {
            throw KeystoreFailure(KeystoreFailure.Kind.CORRUPT, "envelope too short")
        }
        val envelopeVersion =
            ((envelope[0].toInt() and 0xFF) shl 24) or ((envelope[1].toInt() and 0xFF) shl 16) or
                ((envelope[2].toInt() and 0xFF) shl 8) or (envelope[3].toInt() and 0xFF)
        if (envelopeVersion != 1) {
            throw KeystoreFailure(KeystoreFailure.Kind.CORRUPT, "unknown envelope version")
        }
        val nonceLen = envelope[4].toInt() and 0xFF
        if (nonceLen != GCM_NONCE_BYTES || envelope.size < 5 + nonceLen + GCM_TAG_BYTES) {
            throw KeystoreFailure(KeystoreFailure.Kind.CORRUPT, "envelope malformed")
        }
        val nonce = envelope.copyOfRange(5, 5 + nonceLen)
        val sealed = envelope.copyOfRange(5 + nonceLen, envelope.size)
        val plain = try {
            val cipher = Cipher.getInstance(CIPHER_TRANSFORMATION)
            cipher.init(
                Cipher.DECRYPT_MODE,
                obtainKey(create = false),
                GCMParameterSpec(GCM_TAG_BYTES * 8, nonce)
            )
            cipher.doFinal(sealed)
        } catch (e: KeystoreFailure) {
            throw e
        } catch (e: KeyPermanentlyInvalidatedException) {
            throw KeystoreFailure(KeystoreFailure.Kind.INVALIDATED, "the key was invalidated by the OS")
        } catch (e: javax.crypto.AEADBadTagException) {
            throw KeystoreFailure(KeystoreFailure.Kind.CORRUPT, "decryption failed: tag mismatch")
        } catch (e: Exception) {
            // Key missing under decrypt init or provider failure.
            throw KeystoreFailure(KeystoreFailure.Kind.UNAVAILABLE, "decryption failed")
        }
        return String(plain, Charsets.UTF_8)
    }

    /**
     * Writes or replaces a slot. Failure-preserving atomic replace: the
     * previous ciphertext is NEVER deleted on a failed write.
     */
    fun set(key: String, value: String) {
        val plain = value.toByteArray(Charsets.UTF_8)
        if (plain.isEmpty() || plain.size > MAX_PLAINTEXT_BYTES) {
            throw KeystoreFailure(KeystoreFailure.Kind.REFUSED, "value out of bounds")
        }
        // Same envelope helper as sealEnvelope(): one encryption path, one
        // format, one key — the slot file just adds persistence.
        val envelope = encryptToEnvelope(plain)
        val file = slotFile(key)
        directory.mkdirs()
        val tmp = File(directory, "${file.name}.tmp")
        try {
            FileOutputStream(tmp).use { stream ->
                stream.write(envelope)
                stream.fd.sync() // durability before the atomic swap
            }
            tmp.setReadable(true, true)
            tmp.setWritable(true, true)
            if (!tmp.renameTo(file)) {
                // The previous ciphertext (if any) stays intact; the failed
                // candidate is discarded. A failed replace never loses the
                // stored secret.
                tmp.delete()
                throw KeystoreFailure(KeystoreFailure.Kind.REFUSED, "atomic replace failed")
            }
        } catch (e: KeystoreFailure) {
            tmp.delete()
            throw e
        } catch (e: Exception) {
            tmp.delete()
            throw KeystoreFailure(KeystoreFailure.Kind.REFUSED, "slot write failed")
        }
    }

    /** Removes a slot; removing an absent slot is not an error. */
    fun delete(key: String) {
        val file = slotFile(key)
        if (file.exists() && !file.delete()) {
            throw KeystoreFailure(KeystoreFailure.Kind.REFUSED, "slot delete failed")
        }
    }
}
