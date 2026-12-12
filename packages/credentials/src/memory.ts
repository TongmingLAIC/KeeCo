import { CredentialError, credentialKeyId, credentialKeyScope, type CredentialKey } from './key.js';
import {
  assertGrantPayload,
  type CredentialRecordEntry,
  type CredentialRecordInfo,
  type CredentialStore,
  type OpenedCredential,
  type PreparedCredentialRecord
} from './store.js';

/** Process-local records. Concurrent modifications of one key run one at a time. */
export class InMemoryCredentialStore implements CredentialStore {
  async prepareRecord(
    _tenantId: string,
    _key: CredentialKey,
    _payload: unknown
  ): Promise<PreparedCredentialRecord> {
    throw new CredentialError(
      'credential_readonly',
      'Atomic durable publication requires an encrypted credential store.'
    );
  }
  private readonly records = new Map<
    string,
    { tenantId: string; key: CredentialKey; payload: unknown }
  >();
  private readonly tails = new Map<string, Promise<void>>();

  async readRecord(tenantId: string, key: CredentialKey): Promise<unknown | undefined> {
    return clonePayload(this.records.get(address(tenantId, key))?.payload);
  }

  async describeRecord(tenantId: string, key: CredentialKey): Promise<CredentialRecordInfo> {
    return { configured: this.records.has(address(tenantId, key)), writable: true };
  }

  async listRecords(tenantId: string): Promise<readonly CredentialRecordEntry[]> {
    return [...this.records.values()]
      .filter((record) => record.tenantId === tenantId)
      .map((record) => ({ key: record.key }))
      .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  }

  async modifyRecord(
    tenantId: string,
    key: CredentialKey,
    mutate: Parameters<CredentialStore['modifyRecord']>[2]
  ): Promise<unknown | undefined> {
    return this.exclusive(address(tenantId, key), async () => {
      const current = this.records.get(address(tenantId, key))?.payload;
      const next = await mutate(clonePayload(current));
      if (next === undefined) return clonePayload(current);
      const payload = assertGrantPayload(next);
      this.records.set(address(tenantId, key), { tenantId, key, payload });
      return clonePayload(payload);
    });
  }

  transactRecord(
    tenantId: string,
    key: CredentialKey,
    work: Parameters<CredentialStore['transactRecord']>[2]
  ): Promise<unknown | undefined> {
    return this.modifyRecord(tenantId, key, (current) => work(current));
  }

  async deleteRecord(tenantId: string, key: CredentialKey): Promise<void> {
    await this.exclusive(address(tenantId, key), async () => {
      this.records.delete(address(tenantId, key));
    });
  }

  async readSole(key: CredentialKey): Promise<OpenedCredential | undefined> {
    const scope = credentialKeyScope(key);
    const id = credentialKeyId(key);
    const found = [...this.records.values()].filter(
      (record) => credentialKeyScope(record.key) === scope && credentialKeyId(record.key) === id
    );
    if (found.length === 0) return undefined;
    if (found.length > 1) {
      throw new CredentialError(
        'credential_ambiguous',
        'More than one credential record matches this key.'
      );
    }
    const record = found[0]!;
    return { tenantId: record.tenantId, payload: clonePayload(record.payload) };
  }

  async deleteRecordIf(
    tenantId: string,
    key: CredentialKey,
    guard: () => Promise<boolean> | boolean
  ): Promise<boolean> {
    return this.exclusive(address(tenantId, key), async () => {
      if (!(await guard())) return false;
      this.records.delete(address(tenantId, key));
      return true;
    });
  }

  private exclusive<T>(lockKey: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(lockKey) ?? Promise.resolve();
    const run = previous.then(work, work);
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    this.tails.set(lockKey, tail);
    void tail.finally(() => {
      if (this.tails.get(lockKey) === tail) {
        this.tails.delete(lockKey);
      }
    });
    return run;
  }
}

function clonePayload(payload: unknown): unknown {
  return payload === undefined ? undefined : structuredClone(payload);
}

function address(tenantId: string, key: CredentialKey): string {
  return `${tenantId}\0${key}`;
}
