import type { Pool, PoolClient, QueryResultRow } from 'pg';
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
  type CredentialRecordEntry,
  type CredentialRecordInfo,
  type CredentialStore,
  type CredentialMutationReader,
  type CredentialCommitCheck,
  type OpenedCredential
} from './store.js';

interface RecordRow extends QueryResultRow {
  tenant_id: string;
  scope: string;
  record_id: string;
  sealed_payload: string;
}

/**
 * Sealed credential records. The payload is encrypted with an AAD bound to
 * the tenant and the key, so a ciphertext copied onto another row does not open.
 */
export class PgCredentialStore implements CredentialStore {
  constructor(
    private readonly pool: Pool,
    private readonly box: SecretsBox
  ) {}

  async readRecord(
    tenantId: string,
    key: CredentialKey,
    reader?: CredentialMutationReader
  ): Promise<unknown | undefined> {
    return this.readRecordUsing(reader ?? this.pool, tenantId, key);
  }

  async prepareRecord(tenantId: string, key: CredentialKey, payload: unknown) {
    return {
      tenantId,
      key,
      sealedPayload: this.box.encrypt(
        JSON.stringify(assertGrantPayload(payload)),
        aad(tenantId, key)
      )
    };
  }

  /** Reuse the caller's transaction without acquiring a second pool connection. */
  async readRecordUsing(
    db: Pick<PoolClient, 'query'> | CredentialMutationReader,
    tenantId: string,
    key: CredentialKey
  ): Promise<unknown | undefined> {
    const result = await db.query(
      `SELECT tenant_id, scope, record_id, sealed_payload
         FROM credential_records
        WHERE tenant_id = $1 AND scope = $2 AND record_id = $3`,
      [tenantId, credentialKeyScope(key), credentialKeyId(key)]
    );
    const row = result.rows[0] as RecordRow | undefined;
    if (!row) return undefined;
    return this.open(row);
  }

  async describeRecord(tenantId: string, key: CredentialKey): Promise<CredentialRecordInfo> {
    const result = await this.pool.query(
      `SELECT 1 FROM credential_records WHERE tenant_id = $1 AND scope = $2 AND record_id = $3`,
      [tenantId, credentialKeyScope(key), credentialKeyId(key)]
    );
    return { configured: (result.rowCount ?? 0) > 0, writable: true };
  }

  async listRecords(tenantId: string): Promise<readonly CredentialRecordEntry[]> {
    const result = await this.pool.query<RecordRow>(
      `SELECT scope, record_id FROM credential_records
        WHERE tenant_id = $1 ORDER BY scope, record_id`,
      [tenantId]
    );
    return result.rows.map((row) => ({ key: credentialKey(row.scope, row.record_id) }));
  }

  async modifyRecord(
    tenantId: string,
    key: CredentialKey,
    mutate: Parameters<CredentialStore['modifyRecord']>[2],
    soleOwner = false
  ): Promise<unknown | undefined> {
    return this.exclusive(
      tenantId,
      key,
      async (client) => {
        if (soleOwner) {
          const other = await client.query(
            'SELECT 1 FROM credential_records WHERE scope=$1 AND record_id=$2 AND tenant_id<>$3 LIMIT 1',
            [credentialKeyScope(key), credentialKeyId(key), tenantId]
          );
          if (other.rowCount)
            throw new CredentialError(
              'credential_ambiguous',
              'Channel ingress already belongs to another tenant.'
            );
        }
        const current = await this.readLocked(client, tenantId, key);
        let active = true;
        let next: unknown;
        const finalChecks: CredentialCommitCheck[] = [];
        const verifyCommit = async () => {
          for (const check of finalChecks) {
            const result = await client.query(check.sql, [...check.params]);
            if (result.rows.length !== check.expectRows)
              throw new Error('credential_commit_guard_failed');
          }
        };
        try {
          next = await mutate(current, {
            beforeCommit: (checks) => {
              if (!active) throw new Error('credential_mutation_reader_closed');
              finalChecks.push(...checks.map(snapshotCredentialCommitCheck));
            },
            query: async (sql, params) => {
              if (!active) throw new Error('credential_mutation_reader_closed');
              return client.query(sql, [...params]);
            }
          });
        } finally {
          active = false;
        }
        if (next === undefined) {
          // Domain writes can still have occurred through the original reader.
          await verifyCommit();
          return current;
        }
        const payload = assertGrantPayload(next);
        const sealed = this.box.encrypt(JSON.stringify(payload), aad(tenantId, key));
        await client.query(
          `INSERT INTO credential_records (tenant_id, scope, record_id, sealed_payload, updated_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (tenant_id, scope, record_id) DO UPDATE SET
           sealed_payload = EXCLUDED.sealed_payload,
           updated_at = now()`,
          [tenantId, credentialKeyScope(key), credentialKeyId(key), sealed]
        );
        await verifyCommit();
        return payload;
      },
      soleOwner
    );
  }

  async deleteRecord(tenantId: string, key: CredentialKey): Promise<void> {
    await this.exclusive(tenantId, key, async (client) => {
      await client.query(
        `DELETE FROM credential_records WHERE tenant_id = $1 AND scope = $2 AND record_id = $3`,
        [tenantId, credentialKeyScope(key), credentialKeyId(key)]
      );
    });
  }

  async readSole(key: CredentialKey): Promise<OpenedCredential | undefined> {
    const result = await this.pool.query<RecordRow>(
      `SELECT tenant_id, scope, record_id, sealed_payload
         FROM credential_records
        WHERE scope = $1 AND record_id = $2`,
      [credentialKeyScope(key), credentialKeyId(key)]
    );
    if (result.rows.length === 0) return undefined;
    if (result.rows.length > 1) {
      throw new CredentialError(
        'credential_ambiguous',
        'More than one credential record matches this key.'
      );
    }
    const row = result.rows[0]!;
    return { tenantId: row.tenant_id, payload: this.open(row) };
  }

  async deleteRecordIf(
    tenantId: string,
    key: CredentialKey,
    guard: () => Promise<boolean> | boolean
  ): Promise<boolean> {
    const params = [tenantId, credentialKeyScope(key), credentialKeyId(key)];
    const row = (
      await this.pool.query<{ sealed_payload: string }>(
        'SELECT sealed_payload FROM credential_records WHERE tenant_id=$1 AND scope=$2 AND record_id=$3',
        params
      )
    ).rows[0];
    // A guard can query another domain on this pool. Never retain a client while
    // it runs: concurrent cleanups would otherwise exhaust the pool waiting on it.
    if (!(await guard())) return false;
    if (!row) return true;
    const deleted = await this.pool.query(
      'DELETE FROM credential_records WHERE tenant_id=$1 AND scope=$2 AND record_id=$3 AND sealed_payload=$4 RETURNING record_id',
      [...params, row.sealed_payload]
    );
    return deleted.rowCount === 1;
  }

  private open(row: RecordRow): unknown {
    const key = credentialKey(row.scope, row.record_id);
    let plaintext: string;
    try {
      plaintext = this.box.decrypt(row.sealed_payload, aad(row.tenant_id, key));
    } catch {
      throw new CredentialError('credential_unreadable', 'Credential record could not be opened.');
    }
    try {
      return assertGrantPayload(JSON.parse(plaintext));
    } catch (error) {
      if (error instanceof CredentialError) throw error;
      throw new CredentialError('credential_unreadable', 'Credential record could not be opened.');
    }
  }

  private async readLocked(
    client: PoolClient,
    tenantId: string,
    key: CredentialKey
  ): Promise<unknown | undefined> {
    const result = await client.query<RecordRow>(
      `SELECT tenant_id, scope, record_id, sealed_payload
         FROM credential_records
        WHERE tenant_id = $1 AND scope = $2 AND record_id = $3
        FOR UPDATE`,
      [tenantId, credentialKeyScope(key), credentialKeyId(key)]
    );
    const row = result.rows[0];
    if (!row) return undefined;
    return this.open(row);
  }

  private async exclusive<T>(
    tenantId: string,
    key: CredentialKey,
    work: (client: PoolClient) => Promise<T>,
    soleOwner = false
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (soleOwner)
        await client.query(
          `SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':credential-sole:' || $1, 0))`,
          [key]
        );
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':credential:' || $1, 0))`,
        [`${tenantId}:${key}`]
      );
      const value = await work(client);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

function aad(tenantId: string, key: CredentialKey): Buffer {
  return Buffer.from(`credential-record\0${tenantId}\0${key}`, 'utf8');
}
