import type { InMemoryGatewayApiKeyStore } from './memory.js';
import type {
  GatewayKeyAuditEntry,
  GatewayKeyAuditWriter,
  GatewayKeyTransactor,
  GatewayKeyTx,
  GovernedKeyStore
} from './governed.js';
import type { GatewayApiKeyRecord } from './types.js';

/**
 * In-memory governed-key backend: the transactional twin of the governed
 * PostgreSQL store. `within` serializes like the identity memory transactor
 * and provides all-or-nothing semantics by snapshotting the key store and
 * rewinding on failure — there is no engine-level rollback to rely on.
 * Every write port rejects null/undefined/foreign handles before touching
 * state (P01b discipline).
 */

export class InMemoryGatewayKeyTx implements GatewayKeyTx {
  readonly gatewayKeyTx = 'gateway-key-tx' as const;
  constructor(readonly label = 'in-memory') {}
}

export class InMemoryGatewayKeyTransactor implements GatewayKeyTransactor {
  private tail: Promise<unknown> = Promise.resolve();
  private closedFlag = false;

  constructor(
    private readonly store: InMemoryGatewayApiKeyStore,
    private readonly audit?: InMemoryGatewayKeyAuditLog
  ) {}

  get closed(): boolean {
    return this.closedFlag;
  }

  close(): void {
    this.closedFlag = true;
  }

  within<T>(work: (tx: GatewayKeyTx) => Promise<T>): Promise<T> {
    const run = this.tail.then(() => this.runOne(work));
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async runOne<T>(work: (tx: GatewayKeyTx) => Promise<T>): Promise<T> {
    if (this.closedFlag) throw new Error('transactor closed');
    const snapshot = this.store.snapshot();
    const auditLength = this.audit?.entries.length ?? 0;
    try {
      return await work(new InMemoryGatewayKeyTx());
    } catch (error) {
      this.store.restore(snapshot);
      this.audit?.rollbackTo(auditLength);
      throw error;
    }
  }
}

/** Memory audit sink; entries land only when their transaction commits. */
export class InMemoryGatewayKeyAuditLog implements GatewayKeyAuditWriter {
  readonly entries: GatewayKeyAuditEntry[] = [];

  async record(entry: GatewayKeyAuditEntry, tx: GatewayKeyTx): Promise<void> {
    if (!(tx instanceof InMemoryGatewayKeyTx)) {
      throw new Error('transaction handle required by InMemoryGatewayKeyAuditLog');
    }
    this.entries.push(entry);
  }

  /** Rewind hook: the transactor's failure path drops staged audit rows. */
  rollbackTo(length: number): void {
    this.entries.length = length;
  }
}

export class InMemoryGovernedKeyStore implements GovernedKeyStore {
  constructor(private readonly keys: InMemoryGatewayApiKeyStore) {}

  private ownTx(tx: GatewayKeyTx): InMemoryGatewayKeyTx {
    if (!(tx instanceof InMemoryGatewayKeyTx)) {
      throw new Error('transaction handle required by InMemoryGovernedKeyStore');
    }
    return tx;
  }

  async insertKey(record: GatewayApiKeyRecord, tx: GatewayKeyTx): Promise<void> {
    this.ownTx(tx);
    await this.keys.insert(record);
  }

  async revokeTenantKey(
    tenantId: string,
    serviceAccountId: string,
    keyId: string,
    revokedAt: string,
    tx: GatewayKeyTx
  ): Promise<GatewayApiKeyRecord | null> {
    this.ownTx(tx);
    const record = await this.keys.findById(tenantId, keyId);
    if (!record || record.serviceAccountId !== serviceAccountId || record.status !== 'active') {
      return null;
    }
    await this.keys.update(tenantId, keyId, {
      status: 'revoked',
      tokenCiphertext: null,
      revokedAt,
      updatedAt: revokedAt
    });
    return { ...record, status: 'revoked', revokedAt, updatedAt: revokedAt };
  }

  async markRotationDue(
    tenantId: string,
    serviceAccountId: string,
    keyId: string,
    rotationDueAt: string,
    replacementKeyId: string,
    tx: GatewayKeyTx
  ): Promise<GatewayApiKeyRecord | null> {
    this.ownTx(tx);
    const record = await this.keys.findById(tenantId, keyId);
    if (!record || record.serviceAccountId !== serviceAccountId || record.status !== 'active') {
      return null;
    }
    const marked: GatewayApiKeyRecord = {
      ...record,
      rotationDueAt,
      replacementKeyId,
      updatedAt: rotationDueAt
    };
    await this.keys.update(tenantId, keyId, {
      rotationDueAt,
      replacementKeyId,
      updatedAt: rotationDueAt
    });
    return marked;
  }

  async locateServiceAccount(tenantId: string, keyId: string): Promise<string | null> {
    const record = await this.keys.findById(tenantId, keyId);
    return record?.serviceAccountId ?? null;
  }

  /** Raw held-row read for rotate's successor construction (FK ordering). */
  async findKey(tenantId: string, keyId: string): Promise<GatewayApiKeyRecord | null> {
    return (await this.keys.findById(tenantId, keyId)) ?? null;
  }

  /**
   * Legacy revokeDueRotationsSQL sweeper, tenant-agnostic like the SQL: the
   * memory store's list() is tenant-scoped, so iterate its snapshot.
   */
  async revokeDueRotations(now: string): Promise<number> {
    const deadline = new Date(now).getTime();
    let count = 0;
    for (const record of this.keys.snapshot().values()) {
      if (record.deleted) continue;
      if (
        record.status === 'active' &&
        record.rotationDueAt !== null &&
        record.rotationDueAt !== undefined &&
        new Date(record.rotationDueAt).getTime() <= deadline
      ) {
        await this.keys.update(record.tenantId, record.id, {
          status: 'revoked',
          tokenCiphertext: null,
          revokedAt: now,
          updatedAt: now
        });
        count += 1;
      }
    }
    return count;
  }
}
