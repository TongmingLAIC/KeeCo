import type { SecretsBox } from '@keeco/secrets';
import {
  CredentialError,
  credentialKey,
  credentialKeyId,
  credentialKeyScope,
  type CredentialKey
} from './key.js';
import {
  assertGrantPayload,
  snapshotCredentialCommitCheck,
  type CredentialStore,
  type CredentialMutationReader
} from './store.js';

/** The single host database owner supplies serialization; no second database or key store. */
export interface CredentialOwnerDatabase {
  query(
    sql: string,
    params: (string | number | null)[]
  ): Promise<{ rows: Record<string, unknown>[] }>;
  transaction(
    statements: { sql: string; params?: (string | number | null)[]; expectRows?: number }[]
  ): Promise<unknown>;
  coordinate<T>(key: string, work: () => Promise<T>): Promise<T>;
  migrate(
    domain: string,
    version: number,
    statements: { sql: string; params?: (string | number | null)[] }[]
  ): Promise<void>;
}

/** A live host resolver preserves lock and rotation semantics at every crypto operation. */
export type CredentialSecretsSource = SecretsBox | (() => Promise<SecretsBox>);

/** Uses the same AES-GCM envelope and row-bound AAD as the server store. */
export class SqliteCredentialStore implements CredentialStore {
  private constructor(
    private readonly db: CredentialOwnerDatabase,
    private readonly source: CredentialSecretsSource
  ) {}

  static async open(
    db: CredentialOwnerDatabase,
    source: CredentialSecretsSource
  ): Promise<SqliteCredentialStore> {
    await db.migrate('credentials', 1, [
      {
        sql: `CREATE TABLE credential_records (
      tenant_id TEXT NOT NULL, scope TEXT NOT NULL, record_id TEXT NOT NULL,
      sealed_payload TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, scope, record_id))`
      }
    ]);
    return new SqliteCredentialStore(db, source);
  }

  private currentBox(): Promise<SecretsBox> {
    return typeof this.source === 'function' ? this.source() : Promise.resolve(this.source);
  }

  private aad(tenantId: string, key: CredentialKey): Buffer {
    return Buffer.from(`credential-record\0${tenantId}\0${key}`, 'utf8');
  }

  async prepareRecord(tenantId: string, key: CredentialKey, payload: unknown) {
    return {
      tenantId,
      key,
      sealedPayload: (await this.currentBox()).encrypt(
        JSON.stringify(assertGrantPayload(payload)),
        this.aad(tenantId, key)
      )
    };
  }

  /** Trusted domain migration. Backup contains only original sealed rows; all
   * re-keyed envelopes and the completion receipt commit together. */
  async migrateOwnerRecords(
    ownerId: string,
    transform: (input: {
      tenantId: string;
      key: CredentialKey;
      payload: unknown;
    }) => { key: CredentialKey; payload: unknown } | null
  ): Promise<void> {
    await this.db.migrate('credential-local-owner', 1, [
      { sql: 'CREATE TABLE credential_owner_backup AS SELECT * FROM credential_records' },
      {
        sql: 'CREATE TABLE credential_owner_migration(singleton INTEGER PRIMARY KEY CHECK(singleton=1),owner_id TEXT NOT NULL REFERENCES host_owners(owner_id))'
      }
    ]);
    await this.db.coordinate('credential-owner-migration', async () => {
      const done = (await this.db.query('SELECT owner_id FROM credential_owner_migration', []))
        .rows[0];
      if (done) {
        if (done.owner_id !== ownerId) throw new Error('credential_owner_migration_mismatch');
        return;
      }
      const rows = (await this.db.query('SELECT * FROM credential_records', [])).rows;
      const occupied = new Set(
        rows.map((row) => JSON.stringify([row.tenant_id, row.scope, row.record_id]))
      );
      const writes: { sql: string; params: (string | number | null)[] }[] = [];
      for (const row of rows) {
        const tenantId = String(row.tenant_id);
        const key = credentialKey(String(row.scope), String(row.record_id));
        const next = transform({ tenantId, key, payload: await this.open(row) });
        if (!next) continue;
        const scope = credentialKeyScope(next.key),
          id = credentialKeyId(next.key);
        const target = JSON.stringify([tenantId, scope, id]);
        if (next.key !== key && occupied.has(target))
          throw new Error('credential_owner_migration_collision');
        occupied.add(target);
        const box = await this.currentBox();
        const sealed = box.encrypt(
          JSON.stringify(assertGrantPayload(next.payload)),
          this.aad(tenantId, next.key)
        );
        // Verify the new AAD before discarding the active legacy address.
        box.decrypt(sealed, this.aad(tenantId, next.key));
        writes.push({
          sql: 'UPDATE credential_records SET scope=?,record_id=?,sealed_payload=? WHERE tenant_id=? AND scope=? AND record_id=?',
          params: [scope, id, sealed, tenantId, String(row.scope), String(row.record_id)]
        });
      }
      writes.push({ sql: 'INSERT INTO credential_owner_migration VALUES(1,?)', params: [ownerId] });
      await this.currentBox();
      await this.db.transaction(writes);
    });
  }

  private async open(row: Record<string, unknown>): Promise<unknown> {
    try {
      const key = credentialKey(String(row['scope']), String(row['record_id']));
      return assertGrantPayload(
        JSON.parse(
          (await this.currentBox()).decrypt(
            String(row['sealed_payload']),
            this.aad(String(row['tenant_id']), key)
          )
        )
      );
    } catch {
      throw new CredentialError('credential_unreadable', 'Credential record could not be opened.');
    }
  }

  async readRecord(
    tenantId: string,
    key: CredentialKey,
    reader?: CredentialMutationReader
  ): Promise<unknown | undefined> {
    const row = (
      await (reader ?? this.db).query(
        'SELECT * FROM credential_records WHERE tenant_id=? AND scope=? AND record_id=?',
        [tenantId, credentialKeyScope(key), credentialKeyId(key)]
      )
    ).rows[0];
    return row ? this.open(row) : undefined;
  }

  async describeRecord(tenantId: string, key: CredentialKey) {
    const result = await this.db.query(
      'SELECT 1 FROM credential_records WHERE tenant_id=? AND scope=? AND record_id=?',
      [tenantId, credentialKeyScope(key), credentialKeyId(key)]
    );
    return { configured: result.rows.length > 0, writable: true };
  }

  async listRecords(tenantId: string) {
    const result = await this.db.query(
      'SELECT scope, record_id FROM credential_records WHERE tenant_id=? ORDER BY scope, record_id',
      [tenantId]
    );
    return result.rows.map((row) => ({
      key: credentialKey(String(row['scope']), String(row['record_id']))
    }));
  }

  async modifyRecord(
    tenantId: string,
    key: CredentialKey,
    mutate: Parameters<CredentialStore['modifyRecord']>[2]
  ): Promise<unknown | undefined> {
    return this.db.coordinate(`credential:${tenantId}:${key}`, async () => {
      const current = await this.readRecord(tenantId, key);
      let active = true;
      let next: unknown;
      const finalChecks: ReturnType<typeof snapshotCredentialCommitCheck>[] = [];
      try {
        next = await mutate(current, {
          beforeCommit: (checks) => {
            if (!active) throw new Error('credential_mutation_reader_closed');
            finalChecks.push(...checks.map(snapshotCredentialCommitCheck));
          },
          query: async (sql, params) => {
            if (!active) throw new Error('credential_mutation_reader_closed');
            return this.db.query(sql, [...params]);
          }
        });
      } finally {
        active = false;
      }
      const box = await this.currentBox();
      if (next === undefined) {
        if (finalChecks.length) await this.db.transaction(finalChecks);
        return current;
      }
      const payload = assertGrantPayload(next);
      const sealed = box.encrypt(JSON.stringify(payload), this.aad(tenantId, key));
      await this.db.transaction([
        {
          sql: `INSERT INTO credential_records (tenant_id, scope, record_id, sealed_payload, updated_at) VALUES (?,?,?,?,?)
          ON CONFLICT (tenant_id, scope, record_id) DO UPDATE SET sealed_payload=excluded.sealed_payload, updated_at=excluded.updated_at`,
          params: [
            tenantId,
            credentialKeyScope(key),
            credentialKeyId(key),
            sealed,
            new Date().toISOString()
          ]
        },
        ...finalChecks
      ]);
      return payload;
    });
  }

  async deleteRecord(tenantId: string, key: CredentialKey): Promise<void> {
    await this.db.coordinate(`credential:${tenantId}:${key}`, async () => {
      await this.db.transaction([
        {
          sql: 'DELETE FROM credential_records WHERE tenant_id=? AND scope=? AND record_id=?',
          params: [tenantId, credentialKeyScope(key), credentialKeyId(key)]
        }
      ]);
    });
  }

  async readSole(key: CredentialKey) {
    const result = await this.db.query(
      'SELECT * FROM credential_records WHERE scope=? AND record_id=?',
      [credentialKeyScope(key), credentialKeyId(key)]
    );
    if (result.rows.length > 1)
      throw new CredentialError(
        'credential_ambiguous',
        'More than one credential record matches this key.'
      );
    const row = result.rows[0];
    return row ? { tenantId: String(row['tenant_id']), payload: await this.open(row) } : undefined;
  }

  async deleteRecordIf(
    tenantId: string,
    key: CredentialKey,
    guard: () => Promise<boolean> | boolean
  ): Promise<boolean> {
    return this.db.coordinate(`credential:${tenantId}:${key}`, async () => {
      const params = [tenantId, credentialKeyScope(key), credentialKeyId(key)];
      const row = (
        await this.db.query(
          'SELECT sealed_payload FROM credential_records WHERE tenant_id=? AND scope=? AND record_id=?',
          params
        )
      ).rows[0];
      if (!(await guard())) return false;
      if (!row) return true;
      // The ciphertext comparison also fences writes outside this key's coordinator.
      const deleted = await this.db.query(
        'DELETE FROM credential_records WHERE tenant_id=? AND scope=? AND record_id=? AND sealed_payload=? RETURNING record_id',
        [...params, String(row['sealed_payload'])]
      );
      return deleted.rows.length === 1;
    });
  }
}
