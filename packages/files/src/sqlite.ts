import { sha256Hex } from '@keeco/contracts/sha256';
import { newEntityId } from '@keeco/ids';
import {
  documentDigest,
  type DocumentRevision,
  type SqliteDocumentStore
} from '@keeco/document/portable';
import type {
  SqliteDriverPort as SqliteDatabase,
  SqliteDriverStatement as SqliteStatement
} from '@keeco/storage/driver';
import {
  filename,
  fileOperation,
  FileError,
  runFileOperationWithStore,
  type FileEntry,
  type FileSource,
  type FileOperationStore
} from './operations.js';
import type { z } from 'zod';
type Actor = { tenantId: string; userId: string };
type DocumentAccess = <T>(
  actor: Actor,
  operation: 'read' | 'create',
  work: () => Promise<T>
) => Promise<T>;
type Entry = FileEntry & {
  mediaType: string;
  sizeBytes: number;
  version: number | null;
  updatedAt: string;
};
type State = {
  folders: Record<string, { name: string; parentId: string | null; at: string }>;
  placements: Record<string, { parentId: string | null; name?: string }>;
  trash: string[];
};
const media = (f: string) =>
  ({
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    pdf: 'application/pdf',
    markdown: 'text/markdown',
    md: 'text/markdown',
    text: 'text/plain',
    txt: 'text/plain',
    code: 'text/plain'
  })[f] ?? 'application/octet-stream';
const key = (s: FileSource) => `${s.kind}:${s.id}`;
export class SqliteFileCatalog {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly documents: SqliteDocumentStore,
    private readonly documentAccess?: DocumentAccess
  ) {}
  /** Per-invocation view of the same catalog; no new persisted authority or cache. */
  withDocumentAccess(access: DocumentAccess) {
    return new SqliteFileCatalog(this.db, this.documents, access);
  }
  private async documentOperation<T>(
    actor: Actor,
    operation: z.infer<typeof fileOperation>,
    work: (documentsGuarded: boolean) => Promise<T>
  ): Promise<T> {
    if (!this.documentAccess) return work(false);
    let creates = operation.action === 'create-file';
    if (operation.action === 'copy') {
      const { state, sources } = await this.snapshot(actor);
      const entries = this.entries(state, sources);
      const seen = new Set<string>();
      const containsDocument = (source: FileSource): boolean => {
        if (source.kind === 'document') return true;
        if (source.kind !== 'folder' || seen.has(source.id)) return false;
        seen.add(source.id);
        return entries.some((entry) => entry.parentId === source.id && containsDocument(entry));
      };
      creates = containsDocument(operation.source);
    }
    return creates ? this.documentAccess(actor, 'create', () => work(true)) : work(false);
  }
  static async open(db: SqliteDatabase, documents: SqliteDocumentStore) {
    await db.migrate('file-catalog', 1, [
      {
        sql: 'CREATE TABLE file_catalog_state(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,revision INTEGER NOT NULL,state TEXT NOT NULL,PRIMARY KEY(tenant_id,owner_user_id))'
      }
    ]);
    await db.migrate('file-commands', 1, [
      {
        sql: 'CREATE TABLE file_command_receipts(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,command_id TEXT NOT NULL,fingerprint TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(tenant_id,owner_user_id,command_id))'
      }
    ]);
    return new SqliteFileCatalog(db, documents);
  }
  private async snapshot(actor: Actor, listedOnly = false) {
    const row = (
      await this.db.query(
        'SELECT revision,state FROM file_catalog_state WHERE tenant_id=? AND owner_user_id=?',
        [actor.tenantId, actor.userId]
      )
    ).rows[0];
    const state: State = row
      ? JSON.parse(String(row.state))
      : { folders: {}, placements: {}, trash: [] };
    const documents = (
      await this.db.query(
        'SELECT metadata FROM local_document_states WHERE tenant_id=? AND owner_user_id=? AND metadata IS NOT NULL ORDER BY document_id',
        [actor.tenantId, actor.userId]
      )
    ).rows;
    const prefix = `document-host:${actor.userId}:`;
    const params = [actor.tenantId, actor.userId, prefix, prefix];
    let catalogArtifacts =
      "SELECT record FROM artifacts WHERE tenant_id=? AND created_by=? AND status='available' AND substr(idempotency_key,1,length(?))=?";
    if (listedOnly) {
      // Render publications remain readable by ID, but are not independent files.
      const digest = '[0-9a-f]'.repeat(40);
      catalogArtifacts +=
        ' AND substr(idempotency_key,length(?)+1) NOT GLOB ? AND substr(idempotency_key,length(?)+1) NOT GLOB ?';
      params.push(prefix, 'document-preview-' + digest, prefix, 'theme-preview-' + digest);
    }
    catalogArtifacts += ' ORDER BY id';
    const artifacts = (await this.db.query(catalogArtifacts, params)).rows;
    const sources: Entry[] = [
      ...documents.map((r) => {
        const m = JSON.parse(String(r.metadata));
        return {
          id: m.id,
          kind: 'document' as const,
          name: m.name,
          mediaType: media(m.format),
          sizeBytes: m.sizeBytes,
          version: m.version,
          updatedAt: m.updatedAt,
          parentId: null
        };
      }),
      ...artifacts.map((r) => {
        const m = JSON.parse(String(r.record));
        return {
          id: m.id,
          kind: 'attachment' as const,
          name: m.name,
          mediaType: m.mediaType,
          sizeBytes: m.sizeBytes,
          version: null,
          updatedAt: m.updatedAt,
          parentId: null
        };
      })
    ];
    const guards: SqliteStatement[] = [
      {
        sql: 'SELECT 1 WHERE (SELECT json_group_array(metadata) FROM (SELECT metadata FROM local_document_states WHERE tenant_id=? AND owner_user_id=? AND metadata IS NOT NULL ORDER BY document_id))=?',
        params: [actor.tenantId, actor.userId, JSON.stringify(documents.map((r) => r.metadata))],
        expectRows: 1
      },
      {
        sql: `SELECT 1 WHERE (SELECT json_group_array(record) FROM (${catalogArtifacts}))=?`,
        params: [...params, JSON.stringify(artifacts.map((r) => r.record))],
        expectRows: 1
      }
    ];
    const version = sha256Hex(JSON.stringify([row ?? null, documents, artifacts]));
    return { row, state, sources, guards, version };
  }
  private entries(state: State, sources: Entry[]): Entry[] {
    return [
      ...Object.entries(state.folders).map(([id, f]) => ({
        id,
        kind: 'folder' as const,
        name: f.name,
        parentId: f.parentId,
        mediaType: '',
        sizeBytes: 0,
        version: null,
        updatedAt: f.at
      })),
      ...sources
        .filter((s) => !state.trash.includes(key(s)))
        .map((s) => ({
          ...s,
          ...state.placements[key(s)],
          parentId: state.placements[key(s)]?.parentId ?? null
        }))
    ];
  }
  private ancestorsOf(state: State, parentId: string | null) {
    const result = [];
    const seen = new Set<string>();
    while (parentId) {
      const f = state.folders[parentId];
      if (!f) throw new FileError(404, '目录不存在或不可访问');
      if (seen.has(parentId) || result.length >= 32)
        throw new FileError(400, '目录层级不能超过 32 层');
      seen.add(parentId);
      result.unshift({ id: parentId, name: f.name });
      parentId = f.parentId;
    }
    return result;
  }
  async list(
    actor: Actor,
    input: {
      parentId?: string;
      view?: 'library';
      query: string;
      type: 'all' | 'document' | 'attachment';
      offset: number;
    }
  ) {
    const { state, sources } = await this.snapshot(actor, true),
      ancestors = this.ancestorsOf(state, input.parentId ?? null);
    const rows = this.entries(state, sources)
      .filter(
        (e) =>
          (input.view === 'library' || e.parentId === (input.parentId ?? null)) &&
          (e.kind === 'folder' || input.type === 'all' || e.kind === input.type) &&
          e.name.toLowerCase().includes(input.query.toLowerCase())
      )
      .sort(
        (a, b) =>
          (input.view === 'library' ? b.updatedAt.localeCompare(a.updatedAt) : 0) ||
          Number(b.kind === 'folder') - Number(a.kind === 'folder') ||
          a.name.localeCompare(b.name) ||
          a.id.localeCompare(b.id)
      );
    return {
      directoriesReady: true,
      ancestors,
      hasMore: rows.length > input.offset + 100,
      data: rows.slice(input.offset, input.offset + 100)
    };
  }
  async get(
    actor: Actor,
    input: { kind: 'attachment' | 'document'; id: string },
    includePreview = true
  ) {
    const { state, sources } = await this.snapshot(actor);
    const found = this.entries(state, sources).find(
      (e) => e.id === input.id && e.kind === input.kind
    );
    if (!found) throw new FileError(404, '文件不存在或不可访问');
    const preview =
      includePreview &&
      found.kind === 'document' &&
      ['text/plain', 'text/markdown'].includes(found.mediaType) &&
      found.sizeBytes <= 1048576
        ? await (this.documentAccess ?? ((_actor, _operation, work) => work()))(
            actor,
            'read',
            async () =>
              new TextDecoder().decode(
                (await this.documents.readDocument(actor, input.id, 0)).content
              )
          )
        : undefined;
    return { ...found, kind: input.kind, ...(preview !== undefined ? { preview } : {}) };
  }
  async search(actor: Actor, input: { query: string; take: number }) {
    const { state, sources } = await this.snapshot(actor, true);
    const needle = input.query.toLocaleLowerCase();
    const entries = this.entries(state, sources).sort(
      (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)
    );
    const matches: (Entry & { excerpt: string; matchedField: 'title' | 'content' })[] = [];
    for (const entry of entries) {
      if (entry.name.toLocaleLowerCase().includes(needle)) {
        matches.push({ ...entry, excerpt: '', matchedField: 'title' });
      } else if (
        needle &&
        entry.kind === 'document' &&
        entry.sizeBytes <= 1048576 &&
        ['text/plain', 'text/markdown'].includes(entry.mediaType)
      ) {
        const text = await (this.documentAccess ?? ((_actor, _operation, work) => work()))(
          actor,
          'read',
          async () =>
            new TextDecoder().decode(
              (await this.documents.readDocument(actor, entry.id, 0)).content
            )
        );
        const position = text.toLocaleLowerCase().indexOf(needle);
        if (position >= 0)
          matches.push({
            ...entry,
            excerpt: text.slice(Math.max(0, position - 60), position + 120),
            matchedField: 'content'
          });
      }
      if (matches.length >= input.take) break;
    }
    return matches;
  }
  async createFolder(actor: Actor, input: { parentId?: string; name: string }) {
    const result = await this.operate(actor, {
      action: 'create-folder',
      parentId: input.parentId ?? null,
      name: input.name
    });
    return { id: result.id, name: 'name' in result ? result.name : input.name };
  }
  async place(
    actor: Actor,
    input: { kind: 'attachment' | 'document'; id: string; parentId: string | null; name?: string }
  ) {
    const name = input.name === undefined ? undefined : filename.parse(input.name);
    const source: FileSource = { kind: input.kind, id: input.id };
    return this.mutate(actor, async (store) => {
      const original = await store.info(source);
      await store.ancestors(input.parentId);
      const targetName = name ?? original.name;
      if (
        (await store.all(input.parentId)).some(
          (item) => item.name === targetName && (item.id !== source.id || item.kind !== source.kind)
        )
      )
        throw new FileError(409, '此文件夹已存在同名项目');
      await store.move(source, input.parentId);
      if (name !== undefined) await store.rename(source, name);
      return { id: input.id };
    });
  }
  operate(actor: Actor, input: z.infer<typeof fileOperation>) {
    return this.documentOperation(actor, fileOperation.parse(input), (guarded) =>
      this.mutate(
        actor,
        (store) => runFileOperationWithStore(store, fileOperation.parse(input)),
        undefined,
        guarded
      )
    );
  }
  /** Opaque preview version covers catalog AND original document/attachment versions. */
  async version(actor: Actor): Promise<string> {
    return (await this.snapshot(actor)).version;
  }
  async lookupReceipt(actor: Actor, commandId: string) {
    const row = (
      await this.db.query(
        'SELECT result FROM file_command_receipts WHERE tenant_id=? AND owner_user_id=? AND command_id=?',
        [actor.tenantId, actor.userId, commandId]
      )
    ).rows[0];
    return row ? (JSON.parse(String(row.result)) as { id?: string; [key: string]: unknown }) : null;
  }
  async nativeOperate(actor: Actor, operation: z.infer<typeof fileOperation>, commandId: string) {
    const prior = await this.lookupReceipt(actor, commandId);
    if (prior) return this.documentOperation(actor, operation, async () => prior);
    return this.command(actor, {
      commandId,
      operation,
      expectedVersion: await this.version(actor)
    });
  }
  command(
    actor: Actor,
    input: { commandId: string; expectedVersion: string; operation: z.infer<typeof fileOperation> }
  ) {
    if (
      !input.commandId ||
      input.commandId.length > 200 ||
      !/^[a-f0-9]{64}$/.test(input.expectedVersion)
    )
      throw new FileError(400, '无效的文件命令');
    const operation = fileOperation.parse(input.operation);
    return this.documentOperation(actor, operation, (guarded) =>
      this.mutate(
        actor,
        (store) => runFileOperationWithStore(store, operation),
        {
          commandId: input.commandId,
          expectedVersion: input.expectedVersion,
          fingerprint: sha256Hex(JSON.stringify([input.expectedVersion, operation]))
        },
        guarded
      )
    );
  }
  private async mutate<T>(
    actor: Actor,
    work: (store: FileOperationStore) => Promise<T>,
    command?: { commandId: string; expectedVersion: string; fingerprint: string },
    documentsGuarded = false
  ): Promise<T> {
    return this.db.coordinate(`file-catalog:${actor.tenantId}:${actor.userId}`, async () => {
      if (command) {
        const prior = (
          await this.db.query(
            'SELECT fingerprint,result FROM file_command_receipts WHERE tenant_id=? AND owner_user_id=? AND command_id=?',
            [actor.tenantId, actor.userId, command.commandId]
          )
        ).rows[0];
        if (prior) {
          if (prior.fingerprint !== command.fingerprint)
            throw new FileError(409, '命令标记已用于其他操作');
          return JSON.parse(String(prior.result)) as T;
        }
      }
      const { row, state, sources, guards, version } = await this.snapshot(actor),
        statements: SqliteStatement[] = [];
      let createsDocument = false;
      if (command && command.expectedVersion !== version)
        throw new FileError(409, '文件版本已变化，请重新预览');
      const entries = () => this.entries(state, sources);
      const info = async (item: FileSource) => {
        const e = entries().find((e) => e.id === item.id && e.kind === item.kind);
        if (!e) throw new FileError(404, '文件不存在或不可访问');
        return e;
      };
      const place = (item: FileSource, parentId: string | null, name?: string) => {
        state.placements[key(item)] = {
          ...state.placements[key(item)],
          parentId,
          ...(name === undefined ? {} : { name })
        };
      };
      const createDocument = async (parentId: string | null, name: string, sourceId?: string) => {
        createsDocument = true;
        // Recheck actual mutation effects even if a folder changed after the initial scan.
        if (!documentsGuarded) await this.documentAccess?.(actor, 'create', async () => {});
        const id = newEntityId(),
          content = Buffer.from('\n');
        const original: DocumentRevision = sourceId
          ? await this.documents.readDocument(actor, sourceId, 0)
          : {
              id,
              version: 1,
              content,
              digest: documentDigest(content),
              format: name.toLowerCase().endsWith('.md') ? 'markdown' : 'text',
              sourceName: name
            };
        if (sourceId)
          statements.push({
            sql: "SELECT document_id FROM local_document_states WHERE tenant_id=? AND owner_user_id=? AND document_id=? AND json_extract(metadata,'$.version')=?",
            params: [actor.tenantId, actor.userId, sourceId, original.version],
            expectRows: 1
          });
        statements.push(
          await this.documents.prepareCreate(actor, {
            ...original,
            id,
            version: 1,
            sourceName: name
          })
        );
        const e: Entry = {
          id,
          kind: 'document',
          name,
          parentId,
          version: 1,
          mediaType: media(original.format),
          sizeBytes: original.content.length,
          updatedAt: new Date().toISOString()
        };
        sources.push(e);
        place(e, parentId);
        return { id, kind: 'document' as const };
      };
      const store: FileOperationStore = {
        info,
        all: async (parent) => entries().filter((e) => e.parentId === parent),
        ancestors: async (parent) => this.ancestorsOf(state, parent),
        async createFolder(parentId, name) {
          if ((await store.ancestors(parentId)).length >= 32)
            throw new FileError(400, '目录层级不能超过 32 层');
          const id = newEntityId();
          state.folders[id] = { parentId, name, at: new Date().toISOString() };
          return { id, name };
        },
        createDocument,
        copyFile: async (item, parentId, name) => {
          if (item.kind === 'document') return createDocument(parentId, name, item.id);
          const original = (
            await this.db.query(
              "SELECT record FROM artifacts WHERE tenant_id=? AND created_by=? AND id=? AND status='available'",
              [actor.tenantId, actor.userId, item.id]
            )
          ).rows[0];
          if (!original) throw new FileError(404, '附件不可访问');
          const id = newEntityId(),
            record = {
              ...JSON.parse(String(original.record)),
              id,
              name,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString()
            };
          statements.push(
            {
              sql: "SELECT id FROM artifacts WHERE tenant_id=? AND created_by=? AND id=? AND status='available'",
              params: [actor.tenantId, actor.userId, item.id],
              expectRows: 1
            },
            {
              sql: 'INSERT INTO artifacts(id,tenant_id,idempotency_key,status,digest,blob_key,updated_at,record) VALUES(?,?,?,?,?,?,?,?)',
              params: [
                id,
                actor.tenantId,
                `document-host:${actor.userId}:${id}`,
                record.status,
                record.digest,
                record.blobKey,
                Date.now(),
                JSON.stringify(record)
              ]
            }
          );
          const e: Entry = { ...(await info(item)), id, name, parentId };
          sources.push(e);
          place(e, parentId);
          return { id, kind: 'attachment' };
        },
        async rename(item, name) {
          const e = await info(item);
          if (item.kind === 'folder') state.folders[item.id]!.name = name;
          else place(item, e.parentId, name);
        },
        async move(item, parentId) {
          if (item.kind === 'folder') state.folders[item.id]!.parentId = parentId;
          else place(item, parentId);
        },
        async remove(item) {
          if (item.kind === 'folder') delete state.folders[item.id];
          else state.trash.push(key(item));
          delete state.placements[key(item)];
        },
        async subtreeDepth(id) {
          const depth = (parent: string, seen: Set<string>): number => {
            if (seen.has(parent)) throw new FileError(400, '目录不能形成循环');
            const next = new Set([...seen, parent]);
            return Math.max(
              0,
              ...Object.entries(state.folders)
                .filter(([, f]) => f.parentId === parent)
                .map(([id]) => 1 + depth(id, next))
            );
          };
          return depth(id, new Set());
        }
      };
      const result = await work(store);
      if (command)
        statements.push({
          sql: 'INSERT INTO file_command_receipts VALUES(?,?,?,?,?)',
          params: [
            actor.tenantId,
            actor.userId,
            command.commandId,
            command.fingerprint,
            JSON.stringify(result)
          ]
        });
      try {
        const commit = () =>
          this.db.transaction([
            ...guards,
            ...statements,
            row
              ? {
                  sql: 'UPDATE file_catalog_state SET state=?,revision=revision+1 WHERE tenant_id=? AND owner_user_id=? AND revision=? RETURNING revision',
                  params: [
                    JSON.stringify(state),
                    actor.tenantId,
                    actor.userId,
                    Number(row.revision)
                  ],
                  expectRows: 1
                }
              : {
                  sql: 'INSERT INTO file_catalog_state VALUES(?,?,1,?)',
                  params: [actor.tenantId, actor.userId, JSON.stringify(state)]
                }
          ]);
        if (createsDocument && this.documentAccess && !documentsGuarded)
          await this.documentAccess(actor, 'create', commit);
        else await commit();
      } catch (error) {
        if (
          error instanceof Error &&
          'code' in error &&
          error.code === 'sqlite_compare_and_swap_failed'
        )
          throw new FileError(409, '文件版本已变化，请重新预览');
        throw error;
      }
      return result;
    });
  }
}
