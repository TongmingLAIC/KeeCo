import { KnowledgeService } from '@keeco/knowledge';
import {
  applyDomainMigrations,
  defineTable,
  sqliteEngine,
  type SqliteDriverPort,
  type StorageEngine
} from '@keeco/storage/driver';
import type { KnowledgeConfig } from './config.js';
import { knowledgeEngine, knowledgeRepository } from './repository.js';

const stamps = { created_at: { type: 'timestamp' }, updated_at: { type: 'timestamp' } } as const;

export const knowledgeBasesTable = defineTable({
  name: 'knowledge_bases',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    owner_user_id: { type: 'text', nullable: true },
    name: { type: 'text' },
    description: { type: 'text' },
    kind: { type: 'text' },
    config: { type: 'json' },
    visibility: { type: 'text' },
    engine_type: { type: 'text' },
    engine_dataset_id: { type: 'text' },
    engine_config: { type: 'json' },
    status: { type: 'text' },
    item_count: { type: 'integer' },
    enabled: { type: 'boolean' },
    ...stamps
  },
  unique: [['tenant_id', 'name']],
  indexes: [{ name: 'knowledge_bases_tenant_created_idx', columns: ['tenant_id', 'created_at'] }]
});

export const knowledgeDocumentsTable = defineTable({
  name: 'knowledge_documents',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    knowledge_base_id: { type: 'text' },
    name: { type: 'text' },
    mime_type: { type: 'text' },
    size_bytes: { type: 'integer' },
    checksum: { type: 'text' },
    uploader_user_id: { type: 'text' },
    status: { type: 'text' },
    parse_progress: { type: 'integer' },
    engine_document_id: { type: 'text' },
    error: { type: 'text' },
    remote_deleted_at: { type: 'timestamp', nullable: true },
    next_poll_at: { type: 'timestamp' },
    ...stamps
  },
  indexes: [
    { name: 'knowledge_documents_kb_created_idx', columns: ['knowledge_base_id', 'created_at'] },
    { name: 'knowledge_documents_tenant_created_idx', columns: ['tenant_id', 'created_at'] }
  ]
});

export const embeddedKnowledgeDatasetsTable = defineTable({
  name: 'embedded_knowledge_datasets',
  columns: {
    id: { type: 'text', primaryKey: true },
    name: { type: 'text' },
    description: { type: 'text' },
    config: { type: 'json' },
    ...stamps
  }
});

export const embeddedKnowledgeDocumentsTable = defineTable({
  name: 'embedded_knowledge_documents',
  columns: {
    id: { type: 'text', primaryKey: true },
    dataset_id: { type: 'text' },
    name: { type: 'text' },
    mime_type: { type: 'text' },
    source_content: { type: 'blob' },
    status: { type: 'text' },
    error: { type: 'text' },
    ...stamps
  },
  indexes: [
    {
      name: 'embedded_knowledge_documents_dataset_idx',
      columns: ['dataset_id', 'created_at', 'id']
    }
  ]
});

export const embeddedKnowledgeChunksTable = defineTable({
  name: 'embedded_knowledge_chunks',
  columns: {
    id: { type: 'text', primaryKey: true },
    dataset_id: { type: 'text' },
    document_id: { type: 'text' },
    ordinal: { type: 'integer' },
    content: { type: 'text' },
    ...stamps
  },
  unique: [['document_id', 'ordinal']],
  indexes: [
    {
      name: 'embedded_knowledge_chunks_dataset_idx',
      columns: ['dataset_id', 'document_id', 'ordinal']
    }
  ]
});

/** A SQLite host creates the knowledge schema when it opens; the Web host's comes from `migrations/`. */
export async function openKnowledge(
  db: SqliteDriverPort,
  config: KnowledgeConfig | null
): Promise<{ engine: StorageEngine; service: KnowledgeService }> {
  await applyDomainMigrations(db, 'knowledge', [
    {
      version: 1,
      statements: [
        {
          script: true,
          sql: `CREATE TABLE knowledge_bases(
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner_user_id TEXT, name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'vector',
        config TEXT NOT NULL DEFAULT '{}', visibility TEXT NOT NULL DEFAULT 'tenant',
        engine_type TEXT NOT NULL DEFAULT '', engine_dataset_id TEXT NOT NULL DEFAULT '',
        engine_config TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'ready',
        item_count INTEGER NOT NULL DEFAULT 0 CHECK(item_count >= 0),
        enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE(tenant_id, name),
        CHECK(visibility IN ('tenant','private')),
        CHECK(status IN ('ready','provisioning','failed','disabled')),
        CHECK((owner_user_id IS NULL AND visibility='tenant') OR (owner_user_id IS NOT NULL AND visibility='private')));
      CREATE INDEX knowledge_bases_tenant_created_idx ON knowledge_bases(tenant_id, created_at);
      CREATE TABLE knowledge_documents(
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, knowledge_base_id TEXT NOT NULL, name TEXT NOT NULL,
        mime_type TEXT NOT NULL DEFAULT '', size_bytes INTEGER NOT NULL DEFAULT 0 CHECK(size_bytes >= 0),
        checksum TEXT NOT NULL DEFAULT '', uploader_user_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'uploading'
          CHECK(status IN ('uploading','uploaded','parsing','indexed','failed','deleted')),
        parse_progress INTEGER NOT NULL DEFAULT 0 CHECK(parse_progress BETWEEN 0 AND 100),
        engine_document_id TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '',
        remote_deleted_at TEXT, next_poll_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE INDEX knowledge_documents_kb_created_idx ON knowledge_documents(knowledge_base_id, created_at);
      CREATE INDEX knowledge_documents_tenant_created_idx ON knowledge_documents(tenant_id, created_at);
      CREATE TABLE embedded_knowledge_datasets(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
        config TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE embedded_knowledge_documents(
        id TEXT PRIMARY KEY, dataset_id TEXT NOT NULL, name TEXT NOT NULL, mime_type TEXT NOT NULL,
        source_content BLOB NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('uploaded','parsing','indexed','failed')),
        error TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE INDEX embedded_knowledge_documents_dataset_idx
        ON embedded_knowledge_documents(dataset_id, created_at, id);
      CREATE TABLE embedded_knowledge_chunks(
        id TEXT PRIMARY KEY, dataset_id TEXT NOT NULL, document_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL CHECK(ordinal >= 0), content TEXT NOT NULL CHECK(length(trim(content)) > 0),
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(document_id, ordinal));
      CREATE INDEX embedded_knowledge_chunks_dataset_idx
        ON embedded_knowledge_chunks(dataset_id, document_id, ordinal);`
        }
      ]
    }
  ]);
  const engine = sqliteEngine(db);
  return {
    engine,
    service: new KnowledgeService(knowledgeRepository(engine), knowledgeEngine(engine, config))
  };
}
