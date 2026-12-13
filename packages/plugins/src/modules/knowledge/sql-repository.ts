import { StorageEngineError, type EngineValue, type StorageEngine } from '@keeco/storage/driver';
import {
  KnowledgeError,
  newKnowledgeId,
  type CreateKnowledgeBaseCommand,
  type CreateKnowledgeDocumentCommand,
  type KnowledgeBase,
  type KnowledgeDocument,
  type KnowledgeListScope,
  type KnowledgeRepository,
  type KnowledgeWorkflowUsage,
  type PendingKnowledgeDocument,
  type UpdateKnowledgeBaseCommand,
  type UpdateKnowledgeDocumentProgressCommand
} from '@keeco/knowledge';

type Row = Record<string, EngineValue>;

const BASE_COLUMNS =
  'id, tenant_id, owner_user_id, name, description, kind, config, visibility, engine_type, engine_dataset_id, engine_config, status, item_count, enabled, created_at, updated_at';
const DOC_COLUMNS =
  'id, tenant_id, knowledge_base_id, name, mime_type, size_bytes, checksum, uploader_user_id, status, parse_progress, engine_document_id, error, created_at, updated_at';
const POLL_RESERVATION_MS = 120_000;
const DUE =
  "(status IN ('uploaded','parsing') AND engine_document_id<>'' OR status='deleted' AND remote_deleted_at IS NULL) AND next_poll_at<=?";

function notFound(): KnowledgeError {
  return new KnowledgeError('resource_not_found', 'Resource not found.');
}

function decodeConfig(value: EngineValue | undefined): Record<string, unknown> {
  if (typeof value !== 'string' || value === '') return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function toBase(row: Row): KnowledgeBase {
  return {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    ownerUserId: row['owner_user_id'] === null ? '' : String(row['owner_user_id']),
    name: String(row['name']),
    description: String(row['description']),
    kind: String(row['kind']),
    config: decodeConfig(row['config']),
    visibility: String(row['visibility']),
    engineType: String(row['engine_type']),
    engineDatasetId: String(row['engine_dataset_id']),
    engineConfig: decodeConfig(row['engine_config']),
    status: String(row['status']),
    itemCount: Number(row['item_count']),
    enabled: row['enabled'] === 1,
    createdAt: new Date(String(row['created_at'])),
    updatedAt: new Date(String(row['updated_at']))
  };
}

function toDocument(row: Row): KnowledgeDocument {
  return {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    knowledgeBaseId: String(row['knowledge_base_id']),
    name: String(row['name']),
    mimeType: String(row['mime_type']),
    sizeBytes: Number(row['size_bytes']),
    checksum: String(row['checksum']),
    uploaderUserId: String(row['uploader_user_id']),
    status: String(row['status']),
    parseProgress: Number(row['parse_progress']),
    engineDocumentId: String(row['engine_document_id']),
    error: String(row['error']),
    createdAt: new Date(String(row['created_at'])),
    updatedAt: new Date(String(row['updated_at']))
  };
}

/** `$.**.knowledgeBaseId ? (@ == $kb)` in lax mode: a member at any depth, or an element of its array. */
function referencesBase(value: unknown, knowledgeBaseId: string): boolean {
  if (Array.isArray(value)) return value.some((item) => referencesBase(item, knowledgeBaseId));
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(
    ([key, member]) =>
      (key === 'knowledgeBaseId' &&
        (member === knowledgeBaseId ||
          (Array.isArray(member) && member.includes(knowledgeBaseId)))) ||
      referencesBase(member, knowledgeBaseId)
  );
}

function likeContaining(text: string): string {
  return `%${text.replace(/[!%_]/g, (char) => `!${char}`)}%`;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(',');
}

/** Knowledge bases and their document lifecycle on the host's engine. */
export class SqlKnowledgeRepository implements KnowledgeRepository {
  constructor(private readonly engine: StorageEngine) {}

  async list(
    tenantId: string,
    ownerUserId: string,
    scope: KnowledgeListScope,
    limit: number
  ): Promise<KnowledgeBase[]> {
    if (scope !== 'tenant' && scope !== 'self') return [];
    const { rows } = await this.engine.query(
      `SELECT ${BASE_COLUMNS} FROM knowledge_bases
        WHERE tenant_id = ? AND ${scope === 'tenant' ? 'owner_user_id IS NULL' : 'owner_user_id = ?'}
        ORDER BY created_at DESC LIMIT ?`,
      scope === 'tenant' ? [tenantId, limit] : [tenantId, ownerUserId, limit]
    );
    return rows.map(toBase);
  }

  async get(tenantId: string, id: string): Promise<KnowledgeBase> {
    const row = (
      await this.engine.query(
        `SELECT ${BASE_COLUMNS} FROM knowledge_bases WHERE tenant_id = ? AND id = ?`,
        [tenantId, id]
      )
    ).rows[0];
    if (!row) throw notFound();
    return toBase(row);
  }

  async create(tenantId: string, command: CreateKnowledgeBaseCommand): Promise<KnowledgeBase> {
    const now = new Date().toISOString();
    const row = (
      await this.engine.query(
        `INSERT INTO knowledge_bases (id, tenant_id, owner_user_id, name, description, kind, config, visibility, engine_type, engine_dataset_id, engine_config, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, ?)
         ON CONFLICT DO NOTHING RETURNING ${BASE_COLUMNS}`,
        [
          newKnowledgeId(),
          tenantId,
          command.ownerUserId === '' ? null : command.ownerUserId,
          command.name,
          command.description,
          command.kind,
          JSON.stringify(command.config ?? {}),
          command.visibility,
          JSON.stringify(command.engineConfig ?? {}),
          now,
          now
        ]
      )
    ).rows[0];
    if (!row) throw new KnowledgeError('resource_conflict', 'Resource already exists.');
    return toBase(row);
  }

  async update(
    tenantId: string,
    id: string,
    command: UpdateKnowledgeBaseCommand
  ): Promise<KnowledgeBase> {
    const row = (
      await this.engine.query(
        `UPDATE knowledge_bases
            SET name = COALESCE(?, name), description = COALESCE(?, description),
                kind = COALESCE(?, kind), config = COALESCE(?, config),
                engine_config = COALESCE(?, engine_config), enabled = COALESCE(?, enabled),
                updated_at = ?
          WHERE tenant_id = ? AND id = ?
          RETURNING ${BASE_COLUMNS}`,
        [
          command.name ?? null,
          command.description ?? null,
          command.kind ?? null,
          command.config !== undefined ? JSON.stringify(command.config) : null,
          command.engineConfig !== undefined ? JSON.stringify(command.engineConfig) : null,
          command.enabled === undefined ? null : Number(command.enabled),
          new Date().toISOString(),
          tenantId,
          id
        ]
      )
    ).rows[0];
    if (!row) throw notFound();
    return toBase(row);
  }

  async delete(tenantId: string, id: string): Promise<void> {
    const { changes } = await this.engine.query(
      'DELETE FROM knowledge_bases WHERE tenant_id = ? AND id = ?',
      [tenantId, id]
    );
    if (changes === 0) throw notFound();
  }

  async bindEngineDataset(
    tenantId: string,
    id: string,
    engineType: string,
    engineDatasetId: string
  ): Promise<KnowledgeBase> {
    const row = (
      await this.engine.query(
        `UPDATE knowledge_bases SET engine_type = ?, engine_dataset_id = ?, status = 'ready', updated_at = ?
          WHERE tenant_id = ? AND id = ? AND engine_dataset_id = ''
          RETURNING ${BASE_COLUMNS}`,
        [engineType, engineDatasetId, new Date().toISOString(), tenantId, id]
      )
    ).rows[0];
    // A lost lazy-binding race re-reads the committed winner.
    if (!row) return this.get(tenantId, id);
    return toBase(row);
  }

  async listDocuments(
    tenantId: string,
    knowledgeBaseId: string,
    limit: number
  ): Promise<KnowledgeDocument[]> {
    const { rows } = await this.engine.query(
      `SELECT ${DOC_COLUMNS} FROM knowledge_documents
        WHERE tenant_id = ? AND knowledge_base_id = ? AND status <> 'deleted'
        ORDER BY created_at DESC LIMIT ?`,
      [tenantId, knowledgeBaseId, limit]
    );
    return rows.map(toDocument);
  }

  async getDocument(tenantId: string, id: string): Promise<KnowledgeDocument> {
    const row = (
      await this.engine.query(
        `SELECT ${DOC_COLUMNS} FROM knowledge_documents WHERE tenant_id = ? AND id = ? AND status <> 'deleted'`,
        [tenantId, id]
      )
    ).rows[0];
    if (!row) throw notFound();
    return toDocument(row);
  }

  async createDocument(
    tenantId: string,
    command: CreateKnowledgeDocumentCommand
  ): Promise<KnowledgeDocument> {
    const now = new Date().toISOString();
    const [created] = await this.engine.transaction([
      {
        sql: `INSERT INTO knowledge_documents (id, tenant_id, knowledge_base_id, name, mime_type, size_bytes, checksum, uploader_user_id, next_poll_at, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${DOC_COLUMNS}`,
        params: [
          newKnowledgeId(),
          tenantId,
          command.knowledgeBaseId,
          command.name,
          command.mimeType,
          command.sizeBytes,
          command.checksum,
          command.uploaderUserId,
          now,
          now,
          now
        ]
      },
      {
        sql: 'UPDATE knowledge_bases SET item_count = item_count + 1, updated_at = ? WHERE tenant_id = ? AND id = ?',
        params: [now, tenantId, command.knowledgeBaseId]
      }
    ]);
    const row = created!.rows[0];
    if (!row) throw notFound();
    return toDocument(row);
  }

  async updateDocumentProgress(
    tenantId: string,
    id: string,
    command: UpdateKnowledgeDocumentProgressCommand
  ): Promise<KnowledgeDocument> {
    // An empty status, zero progress or empty engine document id keeps the stored value.
    const row = (
      await this.engine.query(
        `UPDATE knowledge_documents
            SET status = COALESCE(?, status), parse_progress = COALESCE(?, parse_progress),
                engine_document_id = COALESCE(?, engine_document_id), error = ?, updated_at = ?
          WHERE tenant_id = ? AND id = ? AND status NOT IN ('deleted','indexed','failed')
          RETURNING ${DOC_COLUMNS}`,
        [
          command.status ? command.status : null,
          command.parseProgress !== undefined && command.parseProgress !== 0
            ? command.parseProgress
            : null,
          command.engineDocumentId ? command.engineDocumentId : null,
          command.error,
          new Date().toISOString(),
          tenantId,
          id
        ]
      )
    ).rows[0];
    if (!row) throw notFound();
    return toDocument(row);
  }

  async deleteDocument(tenantId: string, id: string): Promise<void> {
    const now = new Date().toISOString();
    let counted: number;
    try {
      const [, base] = await this.engine.transaction([
        {
          sql: `UPDATE knowledge_documents SET status = 'deleted', updated_at = ?, next_poll_at = ?
                 WHERE tenant_id = ? AND id = ? AND status <> 'deleted'`,
          params: [now, now, tenantId, id],
          expectRows: 1
        },
        {
          sql: `UPDATE knowledge_bases
                   SET item_count = CASE WHEN item_count > 0 THEN item_count - 1 ELSE 0 END, updated_at = ?
                 WHERE tenant_id = ? AND id = (SELECT knowledge_base_id FROM knowledge_documents WHERE tenant_id = ? AND id = ?)`,
          params: [now, tenantId, tenantId, id]
        }
      ]);
      counted = base!.changes;
    } catch (error) {
      if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
        throw notFound();
      throw error;
    }
    if (counted === 0) throw notFound();
  }

  async completeDocumentDeletion(tenantId: string, id: string): Promise<void> {
    const now = new Date().toISOString();
    await this.engine.query(
      `UPDATE knowledge_documents SET remote_deleted_at = ?, updated_at = ?
        WHERE tenant_id = ? AND id = ? AND status = 'deleted'`,
      [now, now, tenantId, id]
    );
  }

  async deletedEngineDocumentIds(
    tenantId: string,
    knowledgeBaseId: string,
    ids: readonly string[]
  ): Promise<ReadonlySet<string>> {
    const deleted = new Set<string>();
    for (let start = 0; start < ids.length; start += 500) {
      const chunk = ids.slice(start, start + 500);
      const { rows } = await this.engine.query(
        `SELECT engine_document_id FROM knowledge_documents
          WHERE tenant_id = ? AND knowledge_base_id = ? AND status = 'deleted'
            AND engine_document_id IN (${placeholders(chunk.length)})`,
        [tenantId, knowledgeBaseId, ...chunk]
      );
      for (const row of rows) deleted.add(String(row['engine_document_id']));
    }
    return deleted;
  }

  async incrementItemCount(tenantId: string, id: string, delta: number): Promise<void> {
    const { changes } = await this.engine.query(
      'UPDATE knowledge_bases SET item_count = item_count + ?, updated_at = ? WHERE tenant_id = ? AND id = ?',
      [delta, new Date().toISOString(), tenantId, id]
    );
    if (changes === 0) throw notFound();
  }

  async listPendingDocuments(limit: number): Promise<PendingKnowledgeDocument[]> {
    const now = new Date();
    const due = now.toISOString();
    const candidates = (
      await this.engine.query(
        `SELECT id FROM knowledge_documents WHERE ${DUE} ORDER BY next_poll_at, id LIMIT ?`,
        [due, limit]
      )
    ).rows.map((row) => String(row['id']));
    if (candidates.length === 0) return [];
    // A claim moves the reservation past `due`, so a competing sweeper's
    // compare-and-swap on the same document matches no row.
    const reserved = new Date(now.getTime() + POLL_RESERVATION_MS).toISOString();
    const claimed = (
      await this.engine.transaction(
        candidates.map((id) => ({
          sql: `UPDATE knowledge_documents SET next_poll_at = ? WHERE id = ? AND ${DUE} RETURNING ${DOC_COLUMNS}`,
          params: [reserved, id, due]
        }))
      )
    ).flatMap((result) => result.rows.map(toDocument));
    if (claimed.length === 0) return [];
    const baseIds = [...new Set(claimed.map((document) => document.knowledgeBaseId))];
    const bases = new Map(
      (
        await this.engine.query(
          `SELECT id, tenant_id, engine_type, engine_dataset_id FROM knowledge_bases WHERE id IN (${placeholders(baseIds.length)})`,
          baseIds
        )
      ).rows.map((row) => [String(row['id']), row])
    );
    const pending: PendingKnowledgeDocument[] = [];
    for (const document of claimed) {
      const base = bases.get(document.knowledgeBaseId);
      if (!base || String(base['tenant_id']) !== document.tenantId) continue;
      pending.push({
        document,
        engineType: String(base['engine_type']),
        engineDatasetId: String(base['engine_dataset_id'])
      });
    }
    return pending.sort(
      (a, b) =>
        a.document.updatedAt.getTime() - b.document.updatedAt.getTime() ||
        (a.document.id < b.document.id ? -1 : a.document.id > b.document.id ? 1 : 0)
    );
  }

  async listWorkflowUsage(
    tenantId: string,
    knowledgeBaseId: string
  ): Promise<KnowledgeWorkflowUsage[]> {
    // The text match only narrows the drafts; the reference is decided on the parsed spec.
    const { rows } = await this.engine.query(
      `SELECT w.id, CAST(w.name AS TEXT) AS name, w.version, CAST(d.spec AS TEXT) AS spec
         FROM workflows w
         JOIN workflow_drafts d ON d.tenant_id = w.tenant_id AND d.workflow_id = w.id
        WHERE w.tenant_id = ? AND CAST(d.spec AS TEXT) LIKE ? ESCAPE '!'`,
      [tenantId, likeContaining(knowledgeBaseId)]
    );
    const byId = new Map<string, KnowledgeWorkflowUsage>();
    for (const row of rows) {
      if (!referencesBase(JSON.parse(String(row['spec'])), knowledgeBaseId)) continue;
      const id = String(row['id']);
      byId.set(id, {
        workflowId: id,
        name: JSON.parse(String(row['name'])) as string,
        version: Number(row['version']),
        source: 'input'
      });
    }
    return [...byId.values()].sort(
      (a, b) => a.name.localeCompare(b.name) || a.workflowId.localeCompare(b.workflowId)
    );
  }
}
