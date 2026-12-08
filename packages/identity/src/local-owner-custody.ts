import type { SqliteOwnerDatabase } from './account-store-sqlite.js';
import type { OutboundCredentialSealer } from './device-trust.js';

// Historical AADs must match the original SQLite writers byte for byte. The
// other domains may never have been opened. Inspect their existing rows only.
const legacySeals = [
  {
    table: 'identity_outbound_target_credentials',
    select:
      "SELECT device_key AS ciphertext, 'identity_outbound_target_credentials:v1:' || target_scope AS prefix FROM identity_outbound_target_credentials WHERE key_key_id IS NOT NULL"
  },
  {
    table: 'identity_peer_devices',
    select:
      "SELECT private_key_sealed AS ciphertext, 'identity-peer:' || id AS prefix FROM identity_peer_devices"
  },
  {
    table: 'credential_records',
    select:
      "SELECT sealed_payload AS ciphertext, 'credential-record' AS prefix, tenant_id AS subject, scope || '/' || record_id AS name FROM credential_records"
  },
  {
    table: 'asr_account_preferences',
    select:
      "SELECT sealed_config AS ciphertext, 'asr-account-config' AS prefix, account_id AS subject, provider AS name FROM asr_account_preferences"
  }
];

// Native SQLite bindings cap a single response. Continue through older records
// when the first credentials reference a retired keyring or a damaged row.
async function* evidenceRows(db: SqliteOwnerDatabase, select: string) {
  const pageSize = 32;
  for (let offset = 0; ; offset += pageSize) {
    const { rows } = await db.query(`${select} ORDER BY rowid LIMIT ? OFFSET ?`, [
      pageSize,
      offset
    ]);
    yield* rows;
    if (rows.length < pageSize) return;
  }
}

/** An initialized owner has its own authenticated device key. On the first
 * upgrade only, check the keyring against ciphertext the old install wrote.
 * Older installs with no encrypted material retain the trusted-host upgrade. */
export async function verifyLegacyOwnerCustody(
  db: SqliteOwnerDatabase,
  sealer: OutboundCredentialSealer,
  openProviderSecret?: (reference: string) => string | null
): Promise<void> {
  const tables = new Set(
    (await db.query("SELECT name FROM sqlite_master WHERE type='table'")).rows.map(
      (row) => row.name
    )
  );
  let hasEvidence = false;
  for (const { table, select } of legacySeals) {
    if (!tables.has(table)) continue;
    for await (const row of evidenceRows(db, select)) {
      hasEvidence = true;
      const aad =
        row.subject === undefined
          ? String(row.prefix)
          : [row.prefix, row.subject, row.name].join('\0');
      try {
        await sealer.unseal(String(row.ciphertext), new TextEncoder().encode(aad));
        return;
      } catch {
        // A separately rotated or damaged credential cannot attest this installation.
      }
    }
  }
  // The desktop catalog sealed API keys without AAD. Mobile stored a native
  // keychain reference through the catalog's separate plain-secret facility.
  const providerRefs = [
    ...(tables.has('model_catalog_entries')
      ? [
          `SELECT json_extract(record,'$.credentialRef') AS ref
      FROM model_catalog_entries WHERE entity='provider' AND deleted=0
        AND json_type(record,'$.credentialRef')='text' AND json_extract(record,'$.credentialRef')<>''`
        ]
      : []),
    ...(tables.has('model_providers')
      ? [
          "SELECT credential_ref AS ref FROM model_providers WHERE NOT deleted AND credential_ref<>''"
        ]
      : [])
  ];
  for (const select of providerRefs) {
    for await (const row of evidenceRows(db, select)) {
      hasEvidence = true;
      try {
        const reference = String(row.ref);
        const opened = openProviderSecret
          ? openProviderSecret(reference)
          : await sealer.unseal(reference);
        if (typeof opened === 'string') return;
      } catch {
        // Try the other historical references under the same keychain.
      }
    }
  }
  if (hasEvidence) throw new Error('local_owner_legacy_key_unverified');
}
