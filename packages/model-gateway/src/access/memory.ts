import type { GatewayApiKeyPatch, GatewayApiKeyStore } from './port.js';
import { CURRENT_HASH_SCHEME, type GatewayApiKeyRecord, type GatewayHashScheme } from './types.js';

type StoredKey = GatewayApiKeyRecord & {
  deleted: boolean;
  transfer?: { hash: string; expiresAt: string } | null;
};

function applyPatch(record: GatewayApiKeyRecord, patch: GatewayApiKeyPatch): GatewayApiKeyRecord {
  return {
    ...record,
    status: patch.status ?? record.status,
    tokenHash: patch.tokenHash ?? record.tokenHash,
    tokenCiphertext:
      patch.tokenCiphertext === undefined
        ? (record.tokenCiphertext ?? null)
        : patch.tokenCiphertext,
    tokenPreview: patch.tokenPreview ?? record.tokenPreview,
    lastUsedAt: patch.lastUsedAt ?? record.lastUsedAt,
    revokedAt: patch.revokedAt === undefined ? record.revokedAt : patch.revokedAt,
    rotationDueAt:
      patch.rotationDueAt !== undefined ? patch.rotationDueAt : (record.rotationDueAt ?? null),
    replacementKeyId:
      patch.replacementKeyId !== undefined
        ? patch.replacementKeyId
        : (record.replacementKeyId ?? null),
    hashScheme: patch.hashScheme ?? record.hashScheme ?? CURRENT_HASH_SCHEME,
    updatedAt: patch.updatedAt
  };
}

/**
 * In-memory gateway key store: tests and single-process development. The
 * contract tests run the identical suite against the PostgreSQL store.
 */
export class InMemoryGatewayApiKeyStore implements GatewayApiKeyStore {
  private readonly records = new Map<string, StoredKey>();

  async insert(record: GatewayApiKeyRecord): Promise<void> {
    this.records.set(record.id, { ...record, deleted: false });
  }

  async findByHash(tokenHash: string): Promise<GatewayApiKeyRecord | undefined> {
    for (const record of this.records.values()) {
      if (!record.deleted && record.tokenHash === tokenHash) return this.toRecord(record);
    }
    return undefined;
  }

  /**
   * Pure multi-digest lookup, twin of the SQL: first non-deleted row whose
   * hash is among the candidates. Usability checks (status, expiry, rotation
   * window, bound-account liveness) belong to the service so each failure
   * keeps its distinct error code.
   */
  async findByHashes(tokenHashes: readonly string[]): Promise<GatewayApiKeyRecord | undefined> {
    const wanted = new Set(tokenHashes);
    for (const record of this.records.values()) {
      if (!record.deleted && wanted.has(record.tokenHash)) return this.toRecord(record);
    }
    return undefined;
  }

  async findById(tenantId: string, id: string): Promise<GatewayApiKeyRecord | undefined> {
    const record = this.records.get(id);
    if (!record || record.deleted || record.tenantId !== tenantId) return undefined;
    return this.toRecord(record);
  }

  async issueTransfer(key: GatewayApiKeyRecord, hash: string, expiresAt: string): Promise<boolean> {
    const record = this.records.get(key.id);
    if (
      !record ||
      record.deleted ||
      record.tenantId !== key.tenantId ||
      !record.ownerAccountId ||
      record.ownerAccountId !== key.ownerAccountId ||
      record.tokenHash !== key.tokenHash ||
      record.serviceAccountId ||
      record.status !== 'active'
    )
      return false;
    this.records.set(key.id, { ...record, transfer: { hash, expiresAt } });
    return true;
  }

  async cancelTransfer(
    tenantId: string,
    id: string,
    accountId: string,
    hash: string
  ): Promise<boolean> {
    const record = this.records.get(id);
    if (
      !record ||
      record.deleted ||
      record.tenantId !== tenantId ||
      record.ownerAccountId !== accountId ||
      record.transfer?.hash !== hash ||
      record.serviceAccountId
    )
      return false;
    this.records.set(id, { ...record, transfer: null });
    return true;
  }

  async takeTransfer(hash: string, now: string): Promise<GatewayApiKeyRecord | undefined> {
    for (const record of this.records.values()) {
      if (
        record.deleted ||
        record.serviceAccountId ||
        record.transfer?.hash !== hash ||
        record.transfer.expiresAt <= now
      )
        continue;
      this.records.set(record.id, { ...record, transfer: null });
      return this.toRecord(record);
    }
    return undefined;
  }

  async update(tenantId: string, id: string, patch: GatewayApiKeyPatch): Promise<void> {
    const record = this.records.get(id);
    if (!record || record.deleted || record.tenantId !== tenantId) return;
    this.records.set(id, {
      ...applyPatch(record, patch),
      deleted: record.deleted,
      transfer:
        patch.tokenHash !== undefined || patch.status === 'revoked'
          ? null
          : (record.transfer ?? null)
    });
  }

  async list(tenantId: string, ownerAccountId?: string): Promise<GatewayApiKeyRecord[]> {
    return [...this.records.values()]
      .filter(
        (record) =>
          !record.deleted &&
          record.tenantId === tenantId &&
          (ownerAccountId === undefined ||
            (!record.serviceAccountId && record.ownerAccountId === ownerAccountId))
      )
      .map((record) => this.toRecord(record))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  async compareAndSwapHash(
    tenantId: string,
    id: string,
    expectedTokenHash: string,
    nextTokenHash: string,
    nextScheme: GatewayHashScheme,
    updatedAt: string
  ): Promise<boolean> {
    const record = this.records.get(id);
    if (
      !record ||
      record.deleted ||
      record.tenantId !== tenantId ||
      record.status !== 'active' ||
      record.tokenHash !== expectedTokenHash
    ) {
      return false;
    }
    this.records.set(id, {
      ...record,
      transfer: null,
      tokenHash: nextTokenHash,
      hashScheme: nextScheme,
      updatedAt
    });
    return true;
  }

  /**
   * Transaction seams for the memory governed-key transactor: `snapshot`
   * captures the whole state, `restore` rewinds to it. Exposed because the
   * in-memory store IS the database in tests — there is no engine-level
   * rollback to rely on.
   */
  snapshot(): Map<string, StoredKey> {
    return new Map(this.records);
  }

  restore(snapshot: Map<string, StoredKey>): void {
    this.records.clear();
    for (const [id, record] of snapshot) this.records.set(id, record);
  }

  private toRecord(record: StoredKey): GatewayApiKeyRecord {
    return {
      id: record.id,
      tenantId: record.tenantId,
      userId: record.userId,
      name: record.name,
      tokenPreview: record.tokenPreview,
      tokenHash: record.tokenHash,
      scopes: record.scopes,
      status: record.status,
      expiresAt: record.expiresAt,
      lastUsedAt: record.lastUsedAt,
      revokedAt: record.revokedAt,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      serviceAccountId: record.serviceAccountId ?? null,
      tokenCiphertext: record.tokenCiphertext ?? null,
      ownerAccountId: record.ownerAccountId ?? null,
      rotationDueAt: record.rotationDueAt ?? null,
      replacementKeyId: record.replacementKeyId ?? null,
      hashScheme: record.hashScheme ?? CURRENT_HASH_SCHEME
    };
  }
}
