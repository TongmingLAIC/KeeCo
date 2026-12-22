import type { SecretsBox } from '@keeco/secrets';
import {
  StorageEngineError,
  defineTable,
  type EngineStatement,
  type EngineValue,
  type GuardStatement,
  type StorageEngine
} from '@keeco/storage/driver';
import {
  CredentialError,
  credentialKey,
  credentialKeyId,
  credentialKeyScope,
  type CredentialKey
} from './key.js';
import {
  assertGrantPayload,
  type CredentialReader,
  type CredentialRecordEntry,
  type CredentialRecordInfo,
  type CredentialStore,
  type OpenedCredential
} from './store.js';

export const credentialRecordsTable = defineTable({
  name: 'credential_records',
  columns: {
    tenant_id: { type: 'text' },
    scope: { type: 'text' },
    record_id: { type: 'text' },
    sealed_payload: { type: 'text' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  }
});

/** A live host resolver preserves lock and rotation semantics at every crypto operation. */
type CredentialBox = Pick<SecretsBox, 'encrypt' | 'decrypt'>;
export type CredentialSecretsSource = CredentialBox | (() => Promise<CredentialBox>);

/**
 * What the host requires to still be so when a `modifyRecord` ends: the
 * statements `collected` names run in the transaction that writes the record,
 * or alone when nothing is written, and a failed one refuses the call.
 * `collect` scopes one call, so its callback's reads can add to it.
 */
export interface CredentialCommitChecks {
  collect<T>(work: () => Promise<T>): Promise<T>;
  collected(): readonly GuardStatement[];
}

const COLUMNS = 'tenant_id, scope, record_id, sealed_payload';
const ADDRESS = 'tenant_id = ? AND scope = ? AND record_id = ?';

function aad(tenantId: string, key: CredentialKey): Uint8Array {
  return new TextEncoder().encode(`credential-record\0${tenantId}\0${key}`);
}

function address(tenantId: string, key: CredentialKey): string[] {
  return [tenantId, credentialKeyScope(key), credentialKeyId(key)];
}

/** Named by every writer that holds one record across its own read and write. */
export function credentialLockKey(tenantId: string, key: CredentialKey): string {
  return `credential/${tenantId}:${key}`;
}

function conflict(): CredentialError {
  return new CredentialError(
    'credential_conflict',
    'Credential record changed while it was being written.'
  );
}

/**
 * Sealed credential records on the host's engine. The payload is encrypted
 * with an AAD bound to the tenant and the key, so a ciphertext copied onto
 * another row does not open. Only ciphertext reaches the database.
 */
export class SqlCredentialStore implements CredentialStore {
  constructor(
    private readonly engine: StorageEngine,
    private readonly source: CredentialSecretsSource,
    private readonly checks?: CredentialCommitChecks
  ) {}

  private box(): Promise<CredentialBox> {
    return typeof this.source === 'function' ? this.source() : Promise.resolve(this.source);
  }

  private async seal(
    tenantId: string,
    key: CredentialKey,
    payload: unknown,
    box?: CredentialBox
  ): Promise<string> {
    return (box ?? (await this.box())).encrypt(
      JSON.stringify(assertGrantPayload(payload)),
      aad(tenantId, key)
    );
  }

  private async open(row: Record<string, EngineValue>, box?: CredentialBox): Promise<unknown> {
    try {
      const key = credentialKey(String(row['scope']), String(row['record_id']));
      return assertGrantPayload(
        JSON.parse(
          (box ?? (await this.box())).decrypt(
            String(row['sealed_payload']),
            aad(String(row['tenant_id']), key)
          )
        )
      );
    } catch {
      throw new CredentialError('credential_unreadable', 'Credential record could not be opened.');
    }
  }

  /**
   * Writes `sealed` only over the ciphertext the writer read, `observed`, or
   * over the absence it read: a record somebody else replaced is a conflict.
   */
  private async replace(
    target: CredentialReader,
    tenantId: string,
    key: CredentialKey,
    observed: string | null,
    sealed: string
  ): Promise<void> {
    const now = new Date().toISOString();
    const written =
      observed === null
        ? await target.query(
            `INSERT INTO credential_records (tenant_id, scope, record_id, sealed_payload, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (tenant_id, scope, record_id) DO NOTHING RETURNING record_id`,
            [...address(tenantId, key), sealed, now, now]
          )
        : await target.query(
            `UPDATE credential_records SET sealed_payload = ?, updated_at = ?
              WHERE ${ADDRESS} AND sealed_payload = ? RETURNING record_id`,
            [sealed, now, ...address(tenantId, key), observed]
          );
    if (written.rows.length !== 1) throw conflict();
  }

  async prepareRecord(tenantId: string, key: CredentialKey, payload: unknown) {
    return { tenantId, key, sealedPayload: await this.seal(tenantId, key, payload) };
  }

  async readRecord(
    tenantId: string,
    key: CredentialKey,
    reader?: CredentialReader
  ): Promise<unknown | undefined> {
    const row = (
      await (reader ?? this.engine).query(
        `SELECT ${COLUMNS} FROM credential_records WHERE ${ADDRESS}`,
        address(tenantId, key)
      )
    ).rows[0];
    return row ? this.open(row) : undefined;
  }

  /** Reads the record inside `tx` and holds it against every writer until `tx` ends. */
  async holdRecord(
    tenantId: string,
    key: CredentialKey,
    tx: CredentialReader
  ): Promise<unknown | undefined> {
    const row = (
      await tx.query(
        `UPDATE credential_records SET sealed_payload = sealed_payload
          WHERE ${ADDRESS} RETURNING ${COLUMNS}`,
        address(tenantId, key)
      )
    ).rows[0];
    return row ? this.open(row) : undefined;
  }

  async describeRecord(tenantId: string, key: CredentialKey): Promise<CredentialRecordInfo> {
    const result = await this.engine.query(
      `SELECT record_id FROM credential_records WHERE ${ADDRESS}`,
      address(tenantId, key)
    );
    return { configured: result.rows.length > 0, writable: true };
  }

  async listRecords(tenantId: string): Promise<readonly CredentialRecordEntry[]> {
    const result = await this.engine.query(
      'SELECT scope, record_id FROM credential_records WHERE tenant_id = ?',
      [tenantId]
    );
    const order = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
    return result.rows
      .map((row) => ({ scope: String(row['scope']), id: String(row['record_id']) }))
      .sort((left, right) => order(left.scope, right.scope) || order(left.id, right.id))
      .map((row) => ({ key: credentialKey(row.scope, row.id) }));
  }

  async modifyRecord(
    tenantId: string,
    key: CredentialKey,
    mutate: Parameters<CredentialStore['modifyRecord']>[2]
  ): Promise<unknown | undefined> {
    const modify = () =>
      this.engine.coordinate(credentialLockKey(tenantId, key), async () => {
        const row = (
          await this.engine.query(
            `SELECT ${COLUMNS} FROM credential_records WHERE ${ADDRESS}`,
            address(tenantId, key)
          )
        ).rows[0];
        const current = row ? await this.open(row) : undefined;
        const next = await mutate(current);
        await this.box();
        const checks = this.checks?.collected() ?? [];
        if (next === undefined) {
          if (checks.length) await this.engine.transaction(checks);
          return current;
        }
        const payload = assertGrantPayload(next);
        const observed = row ? String(row['sealed_payload']) : null;
        const sealed = await this.seal(tenantId, key, payload);
        if (checks.length)
          await this.engine.transact(async (tx) => {
            await this.replace(tx, tenantId, key, observed, sealed);
            await tx.transaction(checks);
          });
        else await this.replace(this.engine, tenantId, key, observed, sealed);
        return payload;
      });
    return this.checks ? this.checks.collect(modify) : modify();
  }

  async transactRecord(
    tenantId: string,
    key: CredentialKey,
    work: Parameters<CredentialStore['transactRecord']>[2]
  ): Promise<unknown | undefined> {
    // The host's key source may be slow or read the database: never inside the transaction.
    const box = await this.box();
    return this.engine.transact(async (tx) => {
      await tx.lock(credentialLockKey(tenantId, key));
      // Writing the row holds it against every other writer until this commits.
      const row = (
        await tx.query(
          `UPDATE credential_records SET sealed_payload = sealed_payload
            WHERE ${ADDRESS} RETURNING ${COLUMNS}`,
          address(tenantId, key)
        )
      ).rows[0];
      const current = row ? await this.open(row, box) : undefined;
      const next = await work(current, tx);
      if (next === undefined) return current;
      const payload = assertGrantPayload(next);
      await this.replace(
        tx,
        tenantId,
        key,
        row ? String(row['sealed_payload']) : null,
        await this.seal(tenantId, key, payload, box)
      );
      return payload;
    });
  }

  async deleteRecord(tenantId: string, key: CredentialKey): Promise<void> {
    await this.engine.coordinate(credentialLockKey(tenantId, key), () =>
      this.engine.query(`DELETE FROM credential_records WHERE ${ADDRESS}`, address(tenantId, key))
    );
  }

  async deleteRecordIf(
    tenantId: string,
    key: CredentialKey,
    guard: () => Promise<boolean> | boolean
  ): Promise<boolean> {
    const row = (
      await this.engine.query(
        `SELECT sealed_payload FROM credential_records WHERE ${ADDRESS}`,
        address(tenantId, key)
      )
    ).rows[0];
    // The guard may query another domain; no lock or connection is held while it runs.
    if (!(await guard())) return false;
    if (!row) {
      const appeared = await this.engine.query(
        `SELECT 1 FROM credential_records WHERE ${ADDRESS} LIMIT 1`,
        address(tenantId, key)
      );
      return appeared.rows.length === 0;
    }
    const deleted = await this.engine.query(
      `DELETE FROM credential_records WHERE ${ADDRESS} AND sealed_payload = ? RETURNING record_id`,
      [...address(tenantId, key), String(row['sealed_payload'])]
    );
    return deleted.rows.length === 1;
  }

  async readSole(key: CredentialKey): Promise<OpenedCredential | undefined> {
    const result = await this.engine.query(
      `SELECT ${COLUMNS} FROM credential_records WHERE scope = ? AND record_id = ?`,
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

  /**
   * Trusted host migration. Every record `transform` re-addresses is sealed
   * again for its new address, and all of them commit with `receipt` or not
   * at all.
   */
  async readdressRecords(
    transform: (input: {
      tenantId: string;
      key: CredentialKey;
      payload: unknown;
    }) => { key: CredentialKey; payload: unknown } | null,
    receipt: EngineStatement
  ): Promise<void> {
    const { rows } = await this.engine.query(`SELECT ${COLUMNS} FROM credential_records`);
    const occupied = new Set(
      rows.map((row) => JSON.stringify([row['tenant_id'], row['scope'], row['record_id']]))
    );
    const writes: EngineStatement[] = [];
    for (const row of rows) {
      const tenantId = String(row['tenant_id']);
      const key = credentialKey(String(row['scope']), String(row['record_id']));
      const next = transform({ tenantId, key, payload: await this.open(row) });
      if (!next) continue;
      const target = JSON.stringify([
        tenantId,
        credentialKeyScope(next.key),
        credentialKeyId(next.key)
      ]);
      if (next.key !== key && occupied.has(target))
        throw new Error('credential_owner_migration_collision');
      occupied.add(target);
      const sealed = await this.seal(tenantId, next.key, next.payload);
      // The new address must open before the old one is given up.
      (await this.box()).decrypt(sealed, aad(tenantId, next.key));
      writes.push({
        sql: `UPDATE credential_records SET scope = ?, record_id = ?, sealed_payload = ? WHERE ${ADDRESS} AND sealed_payload = ?`,
        params: [
          credentialKeyScope(next.key),
          credentialKeyId(next.key),
          sealed,
          ...address(tenantId, key),
          String(row['sealed_payload'])
        ],
        expectRows: 1
      });
    }
    await this.box();
    try {
      await this.engine.transaction([...writes, receipt]);
    } catch (error) {
      if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
        throw conflict();
      throw error;
    }
  }
}
