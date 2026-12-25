import type { ArtifactRecord } from './types.js';
import type { ArtifactMetaStore } from './store.js';

const clone = (record: ArtifactRecord): ArtifactRecord => structuredClone(record);

export class InMemoryArtifactMetaStore implements ArtifactMetaStore {
  async storageUsage(owner?: { tenantId: string; createdBy?: string }) {
    let bytes = 0,
      uploads = 0;
    for (const row of this.records.values()) {
      if (row.blobKey?.startsWith('originals/')) continue;
      if (
        owner &&
        (row.tenantId !== owner.tenantId || (owner.createdBy && row.createdBy !== owner.createdBy))
      )
        continue;
      if (
        row.status === 'available' ||
        ((row.status === 'failed' || row.status === 'deleted') && row.blobKey !== null)
      )
        bytes += row.sizeBytes;
      if (row.status === 'uploading' || row.status === 'verifying') uploads++;
    }
    return { bytes, uploads };
  }
  async findLiveBlob(digest: string, afterKey = ''): Promise<string | null> {
    let next: string | null = null;
    for (const row of this.records.values()) {
      if (
        row.digest !== digest ||
        row.status !== 'available' ||
        !row.blobKey ||
        row.blobKey.startsWith('originals/')
      )
        continue;
      if (row.blobKey > afterKey && (next === null || row.blobKey < next)) next = row.blobKey;
    }
    return next;
  }
  private readonly locks = new Map<string, Promise<unknown>>();
  async coordinate<T>(key: string, work: (store: ArtifactMetaStore) => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(() => work(this));
    this.locks.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.locks.get(key) === pending) this.locks.delete(key);
    }
  }
  async listInterrupted(before: Date, limit: number): Promise<ArtifactRecord[]> {
    return [...this.records.values()]
      .filter(
        (row) =>
          (row.status === 'uploading' || row.status === 'verifying') && row.updatedAt < before
      )
      .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime() || a.id.localeCompare(b.id))
      .slice(0, limit)
      .map(clone);
  }
  private records = new Map<string, ArtifactRecord>();
  private idempotency = new Map<string, string>();
  private publicationKeys = new Map<string, string>();

  async insert(
    record: ArtifactRecord,
    idempotencyKey: string | null
  ): Promise<ArtifactRecord | null> {
    if (idempotencyKey !== null) {
      const key = JSON.stringify([record.tenantId, idempotencyKey]);
      const existingId = this.idempotency.get(key);
      if (existingId !== undefined) return null;
      this.idempotency.set(key, record.id);
      this.publicationKeys.set(record.id, idempotencyKey);
    }
    this.records.set(record.id, clone(record));
    return clone(record);
  }

  async get(tenantId: string, id: string): Promise<ArtifactRecord | null> {
    const record = this.records.get(id);
    return record && record.tenantId === tenantId ? clone(record) : null;
  }

  async getMany(tenantId: string, ids: readonly string[]): Promise<ArtifactRecord[]> {
    const found: ArtifactRecord[] = [];
    for (const id of new Set(ids)) {
      const record = this.records.get(id);
      if (record && record.tenantId === tenantId) found.push(clone(record));
    }
    return found;
  }

  async findById(id: string): Promise<ArtifactRecord | null> {
    const record = this.records.get(id);
    return record ? clone(record) : null;
  }

  async findByIdempotencyKey(tenantId: string, key: string): Promise<ArtifactRecord | null> {
    const id = this.idempotency.get(JSON.stringify([tenantId, key]));
    const record = id === undefined ? undefined : this.records.get(id);
    return record ? clone(record) : null;
  }
  async readPublicationKey(tenantId: string, id: string): Promise<string | null> {
    return this.records.get(id)?.tenantId === tenantId
      ? (this.publicationKeys.get(id) ?? null)
      : null;
  }

  async findLiveByDigest(tenantId: string, digest: string): Promise<ArtifactRecord | null> {
    const matches = [...this.records.values()]
      .filter(
        (record) =>
          record.tenantId === tenantId &&
          record.digest === digest &&
          record.status === 'available' &&
          !record.blobKey?.startsWith('originals/')
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
    return matches[0] ? clone(matches[0]) : null;
  }

  async list(
    tenantId: string,
    options: Parameters<ArtifactMetaStore['list']>[1]
  ): Promise<ArtifactRecord[]> {
    return [...this.records.values()]
      .filter(
        (record) =>
          record.tenantId === tenantId &&
          (options.status === undefined || record.status === options.status) &&
          (!options.excludePackageAssets ||
            !this.publicationKeys.get(record.id)?.startsWith('standard:'))
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
      .slice(0, options.limit)
      .map(clone);
  }

  async updateStatus(
    tenantId: string,
    id: string,
    patch: {
      status: ArtifactRecord['status'];
      digest?: string | null;
      sizeBytes?: number;
      blobKey?: string | null;
      failureReason?: string | null;
      deletedAt?: Date | null;
    },
    now: Date
  ): Promise<boolean> {
    const record = this.records.get(id);
    if (
      !record ||
      record.tenantId !== tenantId ||
      (record.status === 'deleted' && patch.status !== 'deleted')
    )
      return false;
    record.status = patch.status;
    if (patch.digest !== undefined) record.digest = patch.digest;
    if (patch.sizeBytes !== undefined) record.sizeBytes = patch.sizeBytes;
    if (patch.blobKey !== undefined) record.blobKey = patch.blobKey;
    if (patch.failureReason !== undefined) record.failureReason = patch.failureReason;
    if (patch.deletedAt !== undefined) record.deletedAt = patch.deletedAt;
    record.updatedAt = now;
    return true;
  }

  async hasBlobClaim(blobKey: string, exceptId?: string): Promise<boolean> {
    for (const row of this.records.values()) {
      if (row.blobKey === blobKey && row.id !== exceptId) return true;
    }
    return false;
  }

  async listCollectable(limit: number): Promise<ArtifactRecord[]> {
    return [...this.records.values()]
      .filter(
        (record) =>
          record.blobKey !== null && (record.status === 'failed' || record.status === 'deleted')
      )
      .slice(0, limit)
      .map(clone);
  }

  async scanByStatus(
    status: ArtifactRecord['status'],
    limit: number,
    afterId = ''
  ): Promise<ArtifactRecord[]> {
    return [...this.records.values()]
      .filter((record) => record.status === status && record.id > afterId)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, limit)
      .map(clone);
  }
}
