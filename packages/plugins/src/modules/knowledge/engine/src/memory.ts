/**
 * In-memory knowledge repository: same contract as the PG
 * adapter for tests and the no-database profile. Mirrors the legacy SQL
 * semantics — disjoint tenant/self list scopes, tombstoned deletes invisible
 * to readers, item_count kept in lockstep, terminal-state progress updates
 * rejected, lazy engine binding only onto an unbound base.
 */
import { newEntityId } from '@keeco/ids';
import { KnowledgeError, type KnowledgeBase, type KnowledgeDocument } from './types.js';
import type {
  CreateKnowledgeBaseCommand,
  CreateKnowledgeDocumentCommand,
  KnowledgeListScope,
  KnowledgeRepository,
  KnowledgeWorkflowUsage,
  PendingKnowledgeDocument,
  UpdateKnowledgeBaseCommand,
  UpdateKnowledgeDocumentProgressCommand
} from './ports.js';

export function newKnowledgeId(): string {
  return newEntityId();
}

const TERMINAL_OR_DELETED = new Set(['deleted', 'indexed', 'failed']);

export class InMemoryKnowledgeRepository implements KnowledgeRepository {
  private readonly bases = new Map<string, KnowledgeBase>();
  private readonly documents = new Map<string, KnowledgeDocument>();
  private readonly remoteDeleted = new Set<string>();
  private readonly pollSchedule = new Map<string, Date>();

  async list(
    tenantId: string,
    ownerUserId: string,
    scope: KnowledgeListScope,
    limit: number
  ): Promise<KnowledgeBase[]> {
    return [...this.bases.values()]
      .filter((base) => base.tenantId === tenantId)
      .filter((base) =>
        scope === 'tenant' ? base.ownerUserId === '' : base.ownerUserId === ownerUserId
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit);
  }

  async get(tenantId: string, id: string): Promise<KnowledgeBase> {
    const base = this.bases.get(id);
    if (!base || base.tenantId !== tenantId)
      throw new KnowledgeError('resource_not_found', '未找到该资源。');
    return base;
  }

  async create(tenantId: string, command: CreateKnowledgeBaseCommand): Promise<KnowledgeBase> {
    // Legacy UNIQUE(tenant_id, name) constraint.
    for (const existing of this.bases.values()) {
      if (existing.tenantId === tenantId && existing.name === command.name) {
        throw new KnowledgeError('resource_conflict', '该资源已存在。');
      }
    }
    const now = new Date();
    const base: KnowledgeBase = {
      id: newKnowledgeId(),
      tenantId,
      ownerUserId: command.ownerUserId,
      name: command.name,
      description: command.description,
      kind: command.kind,
      config: { ...command.config },
      visibility: command.visibility,
      engineType: '',
      engineDatasetId: '',
      engineConfig: { ...command.engineConfig },
      status: 'ready',
      itemCount: 0,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    this.bases.set(base.id, base);
    return base;
  }

  async update(
    tenantId: string,
    id: string,
    command: UpdateKnowledgeBaseCommand
  ): Promise<KnowledgeBase> {
    const base = await this.get(tenantId, id);
    const updated: KnowledgeBase = {
      ...base,
      name: command.name ?? base.name,
      description: command.description ?? base.description,
      kind: command.kind ?? base.kind,
      config: command.config !== undefined ? { ...command.config } : base.config,
      engineConfig:
        command.engineConfig !== undefined ? { ...command.engineConfig } : base.engineConfig,
      enabled: command.enabled ?? base.enabled,
      updatedAt: new Date()
    };
    this.bases.set(id, updated);
    return updated;
  }

  async delete(tenantId: string, id: string): Promise<void> {
    const base = await this.get(tenantId, id);
    this.bases.delete(base.id);
  }

  async bindEngineDataset(
    tenantId: string,
    id: string,
    engineType: string,
    engineDatasetId: string
  ): Promise<KnowledgeBase> {
    const base = await this.get(tenantId, id);
    // Legacy bindEngineSQL: only an unbound base accepts a binding; the race
    // loser re-reads the committed winner.
    if (base.engineDatasetId !== '') return base;
    const bound: KnowledgeBase = {
      ...base,
      engineType,
      engineDatasetId,
      status: 'ready',
      updatedAt: new Date()
    };
    this.bases.set(id, bound);
    return bound;
  }

  async listDocuments(
    tenantId: string,
    knowledgeBaseId: string,
    limit: number
  ): Promise<KnowledgeDocument[]> {
    return [...this.documents.values()]
      .filter(
        (doc) =>
          doc.tenantId === tenantId &&
          doc.knowledgeBaseId === knowledgeBaseId &&
          doc.status !== 'deleted'
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit);
  }

  async getDocument(tenantId: string, id: string): Promise<KnowledgeDocument> {
    const document = this.documents.get(id);
    if (!document || document.tenantId !== tenantId || document.status === 'deleted')
      throw new KnowledgeError('resource_not_found', '未找到该资源。');
    return document;
  }

  async createDocument(
    tenantId: string,
    command: CreateKnowledgeDocumentCommand
  ): Promise<KnowledgeDocument> {
    const now = new Date();
    const document: KnowledgeDocument = {
      id: newKnowledgeId(),
      tenantId,
      knowledgeBaseId: command.knowledgeBaseId,
      name: command.name,
      mimeType: command.mimeType,
      sizeBytes: command.sizeBytes,
      checksum: command.checksum,
      uploaderUserId: command.uploaderUserId,
      status: 'uploading',
      parseProgress: 0,
      engineDocumentId: '',
      error: '',
      createdAt: now,
      updatedAt: now
    };
    this.documents.set(document.id, document);
    // Legacy docCreateSQL counted CTE.
    const base = this.bases.get(command.knowledgeBaseId);
    if (base && base.tenantId === tenantId) {
      this.bases.set(base.id, { ...base, itemCount: base.itemCount + 1, updatedAt: now });
    }
    return document;
  }

  async updateDocumentProgress(
    tenantId: string,
    id: string,
    command: UpdateKnowledgeDocumentProgressCommand
  ): Promise<KnowledgeDocument> {
    const current = this.documents.get(id);
    if (!current || current.tenantId !== tenantId || TERMINAL_OR_DELETED.has(current.status))
      throw new KnowledgeError('resource_not_found', '未找到该资源。');
    // Legacy docProgressSQL: COALESCE on empty status/engineDocumentId and on
    // parseProgress=0; error is always written.
    const updated: KnowledgeDocument = {
      ...current,
      status: command.status && command.status !== '' ? command.status : current.status,
      parseProgress:
        command.parseProgress !== undefined && command.parseProgress !== 0
          ? command.parseProgress
          : current.parseProgress,
      engineDocumentId:
        command.engineDocumentId && command.engineDocumentId !== ''
          ? command.engineDocumentId
          : current.engineDocumentId,
      error: command.error,
      updatedAt: new Date()
    };
    this.documents.set(id, updated);
    return updated;
  }

  async deleteDocument(tenantId: string, id: string): Promise<void> {
    const document = this.documents.get(id);
    if (!document || document.tenantId !== tenantId || document.status === 'deleted')
      throw new KnowledgeError('resource_not_found', '未找到该资源。');
    const now = new Date();
    // Legacy docDeleteSQL: tombstone + immediate poll eligibility + decrement.
    this.documents.set(id, { ...document, status: 'deleted', updatedAt: now });
    this.pollSchedule.set(id, now);
    const base = this.bases.get(document.knowledgeBaseId);
    if (base && base.tenantId === tenantId) {
      this.bases.set(base.id, {
        ...base,
        itemCount: Math.max(0, base.itemCount - 1),
        updatedAt: now
      });
    }
  }

  async completeDocumentDeletion(tenantId: string, id: string): Promise<void> {
    const document = this.documents.get(id);
    if (document && document.tenantId === tenantId && document.status === 'deleted') {
      this.remoteDeleted.add(id);
    }
  }

  async deletedEngineDocumentIds(
    tenantId: string,
    knowledgeBaseId: string,
    ids: readonly string[]
  ): Promise<ReadonlySet<string>> {
    const deleted = new Set<string>();
    for (const document of this.documents.values()) {
      if (
        document.tenantId === tenantId &&
        document.knowledgeBaseId === knowledgeBaseId &&
        document.status === 'deleted' &&
        ids.includes(document.engineDocumentId)
      ) {
        deleted.add(document.engineDocumentId);
      }
    }
    return deleted;
  }

  async incrementItemCount(tenantId: string, id: string, delta: number): Promise<void> {
    const base = await this.get(tenantId, id);
    this.bases.set(id, { ...base, itemCount: base.itemCount + delta, updatedAt: new Date() });
  }

  async listPendingDocuments(limit: number): Promise<PendingKnowledgeDocument[]> {
    const now = new Date();
    const pending: PendingKnowledgeDocument[] = [];
    for (const document of this.documents.values()) {
      const due = this.pollSchedule.get(document.id) ?? document.updatedAt;
      if (due > now) continue;
      const awaitingParse =
        (document.status === 'uploaded' || document.status === 'parsing') &&
        document.engineDocumentId !== '';
      const awaitingRemoteDelete =
        document.status === 'deleted' && !this.remoteDeleted.has(document.id);
      if (!awaitingParse && !awaitingRemoteDelete) continue;
      const base = this.bases.get(document.knowledgeBaseId);
      if (!base || base.tenantId !== document.tenantId) continue;
      pending.push({
        document,
        engineType: base.engineType,
        engineDatasetId: base.engineDatasetId
      });
      // Legacy claim: rotate the reservation two minutes out.
      this.pollSchedule.set(document.id, new Date(now.getTime() + 120_000));
      if (pending.length >= limit) break;
    }
    return pending;
  }

  async listWorkflowUsage(
    _tenantId: string,
    _knowledgeBaseId: string
  ): Promise<KnowledgeWorkflowUsage[]> {
    // No workflow store behind the in-memory profile.
    return [];
  }
}
