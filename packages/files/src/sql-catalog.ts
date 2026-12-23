import { sha256Hex } from '@keeco/contracts/sha256';
import { newEntityId } from '@keeco/ids';
import { documentDigest, type DocumentRevision } from '@keeco/document/portable';
import {
  StorageEngineError,
  defineTable,
  type EngineStatement,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import type { z } from 'zod';
import {
  fileOperation,
  FileError,
  runFileOperationWithStore,
  type FileEntry,
  type FileSource,
  type FileOperationStore
} from './operations.js';
import {
  matchDiskEntries,
  type IndexedDiskEntry,
  type ReconcileDiskEntries
} from './disk-index.js';

export const fileDirectoriesTable = defineTable({
  name: 'file_directories',
  columns: {
    tenant_id: { type: 'text' },
    owner_user_id: { type: 'text' },
    id: { type: 'text' },
    parent_id: { type: 'text', nullable: true },
    name: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'owner_user_id', 'id']]
});

export const filePlacementsTable = defineTable({
  name: 'file_placements',
  columns: {
    tenant_id: { type: 'text' },
    owner_user_id: { type: 'text' },
    source_kind: { type: 'text' },
    source_id: { type: 'text' },
    parent_id: { type: 'text', nullable: true },
    name: { type: 'text', nullable: true }
  },
  unique: [['tenant_id', 'owner_user_id', 'source_kind', 'source_id']]
});

export const fileCatalogTrashTable = defineTable({
  name: 'file_catalog_trash',
  columns: {
    tenant_id: { type: 'text' },
    owner_user_id: { type: 'text' },
    source_kind: { type: 'text' },
    source_id: { type: 'text' },
    deleted_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'owner_user_id', 'source_kind', 'source_id']]
});

export const fileCommandReceiptsTable = defineTable({
  name: 'file_command_receipts',
  columns: {
    tenant_id: { type: 'text' },
    owner_user_id: { type: 'text' },
    command_id: { type: 'text' },
    fingerprint: { type: 'text' },
    result: { type: 'json' }
  },
  unique: [['tenant_id', 'owner_user_id', 'command_id']]
});

type Actor = { tenantId: string; userId: string };
type Reader = Pick<StorageTransaction, 'query'>;
type DocumentAccess = <T>(
  actor: Actor,
  operation: 'read' | 'create',
  work: () => Promise<T>
) => Promise<T>;

/** The document store the catalog reads document heads through and creates documents with. */
export interface FileCatalogDocuments {
  readDocument(actor: Actor, documentId: string, version: number): Promise<DocumentRevision>;
  prepareCreate(actor: Actor, document: DocumentRevision): Promise<EngineStatement[]>;
}

export interface FileCatalogOptions {
  /**
   * The id an attachment is listed, placed and trashed under: its artifact id,
   * or the alias its document-host publication key carries. Each host's
   * stored placements, trash and working files already reference its own.
   */
  readonly attachmentIds: 'artifact' | 'publication';
  /** The host mirrors the catalog into a local directory and indexes it in this database. */
  readonly directoryIndex: boolean;
}

type Entry = FileEntry & {
  mediaType: string;
  sizeBytes: number;
  version: number | null;
  updatedAt: string;
  artifactId?: string;
  localFile?: true;
  localOnly?: true;
};
type State = {
  folders: Record<string, { name: string; parentId: string | null; at: string }>;
  placements: Record<string, { parentId: string | null; name?: string }>;
  trash: string[];
  disk?: Record<string, IndexedDiskEntry>;
};
type DiskFileChange = { from: IndexedDiskEntry; to?: string; copy?: true };
type DirectoryChanges = {
  documents: string[];
  removedDocuments: string[];
  attachments?: string[];
  removedAttachments?: string[];
  createDirectories: string[][];
  removeDirectories: string[][];
  moveDirectory?: { from: string[]; to: string[] };
  diskFiles?: DiskFileChange[];
};
export type DirectoryObserver = {
  readText?(
    actor: Actor,
    id: string,
    disk: IndexedDiskEntry
  ): Promise<{ preview: string; localDigest?: string } | undefined>;
  writeText?(
    actor: Actor,
    id: string,
    disk: IndexedDiskEntry,
    expectedDigest: string,
    text: string
  ): Promise<{ localDigest: string; sizeBytes: number }>;
  apply(actor: Actor, changes: DirectoryChanges): Promise<void>;
  commitMove(from: string[], to: string[], commit: () => Promise<void>): Promise<void>;
  migrate(actor: Actor, sources: FileSource[]): Promise<void>;
  scan(actor: Actor, force: boolean, reconcile: ReconcileDiskEntries): Promise<void>;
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
const split = (sourceKey: string) => {
  const at = sourceKey.indexOf(':');
  return [sourceKey.slice(0, at), sourceKey.slice(at + 1)] as const;
};
const diskName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const diskParent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
// Render publications remain readable by ID, but are not independent files.
const renderPublication = /^(?:document|theme)-preview-[0-9a-f]{40}$/;
const OWNER = 'tenant_id=? AND owner_user_id=?';
const DOCUMENT_HEADS = `SELECT r.document_id,r.version,r.format,r.source_name,r.created_at,
  COALESCE(r.content_bytes,length(r.content)) AS size_bytes FROM document_revisions r
  WHERE r.tenant_id=? AND r.owner_user_id=? AND r.version=(SELECT MAX(m.version) FROM document_revisions m
    WHERE m.tenant_id=r.tenant_id AND m.owner_user_id=r.owner_user_id AND m.document_id=r.document_id)
  ORDER BY r.document_id`;
const ATTACHMENTS = `SELECT id,idempotency_key,name,media_type,size_bytes,updated_at FROM artifacts
  WHERE tenant_id=? AND created_by=? AND status='available' AND substr(idempotency_key,1,length(CAST(? AS TEXT)))=?
  ORDER BY id`;
const BATCH_STATEMENTS = 400;
const versionChanged = () => new FileError(409, '文件版本已变化，请重新预览');

/**
 * One owner's file catalog over documents and attachments it does not own.
 * Every writer of an owner's catalog rows holds that owner's coordinate key,
 * so rows read under it stay as read; documents and attachments change
 * independently and are compared again in the transaction that commits.
 */
export class SqlFileCatalog {
  constructor(
    protected readonly engine: StorageEngine,
    protected readonly documents: FileCatalogDocuments,
    protected readonly options: FileCatalogOptions,
    private readonly documentAccess?: DocumentAccess,
    private directoryObserver?: DirectoryObserver
  ) {}
  async observeDirectory(observer: DirectoryObserver) {
    if (!this.options.directoryIndex) throw new Error('file_catalog_directory_index_unavailable');
    this.directoryObserver = observer;
  }
  /** Per-invocation view of the same catalog; no new persisted authority or cache. */
  withDocumentAccess(access: DocumentAccess) {
    return new SqlFileCatalog(
      this.engine,
      this.documents,
      this.options,
      access,
      this.directoryObserver
    );
  }
  /**
   * PostgreSQL writers that predate the engine held an advisory lock on this
   * JSON spelling of the owner; the `file-catalog` namespace takes it too.
   */
  private lockKey(actor: Actor) {
    return `file-catalog/${JSON.stringify({ tenantId: actor.tenantId, userId: actor.userId })}`;
  }
  private async documentOperation<T>(
    actor: Actor,
    operation: z.infer<typeof fileOperation>,
    work: (documentsGuarded: boolean) => Promise<T>
  ): Promise<T> {
    if (!this.documentAccess) return work(false);
    let creates = operation.action === 'create-file';
    if (operation.action === 'copy') {
      const { state, sources } = await this.snapshot(this.engine, actor);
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
  private async readState(reader: Reader, actor: Actor): Promise<State> {
    const who = [actor.tenantId, actor.userId];
    const state: State = { folders: {}, placements: {}, trash: [] };
    for (const row of (
      await reader.query(
        `SELECT id,parent_id,name,created_at FROM file_directories WHERE ${OWNER} ORDER BY id`,
        who
      )
    ).rows)
      state.folders[String(row['id'])] = {
        name: String(row['name']),
        parentId: row['parent_id'] === null ? null : String(row['parent_id']),
        at: String(row['created_at'])
      };
    for (const row of (
      await reader.query(
        `SELECT source_kind,source_id,parent_id,name FROM file_placements WHERE ${OWNER} ORDER BY source_kind,source_id`,
        who
      )
    ).rows)
      state.placements[`${String(row['source_kind'])}:${String(row['source_id'])}`] = {
        parentId: row['parent_id'] === null ? null : String(row['parent_id']),
        ...(row['name'] === null ? {} : { name: String(row['name']) })
      };
    for (const row of (
      await reader.query(
        `SELECT source_kind,source_id FROM file_catalog_trash WHERE ${OWNER} ORDER BY source_kind,source_id`,
        who
      )
    ).rows)
      state.trash.push(`${String(row['source_kind'])}:${String(row['source_id'])}`);
    if (
      this.options.directoryIndex &&
      (await reader.query(`SELECT tenant_id FROM file_disk_owners WHERE ${OWNER}`, who)).rows.length
    ) {
      state.disk = {};
      for (const row of (
        await reader.query(
          `SELECT source_kind,source_id,path,identity,folder,local_only,media_type,size_bytes,updated_at
            FROM file_disk_entries WHERE ${OWNER} ORDER BY source_kind,source_id`,
          who
        )
      ).rows)
        state.disk[`${String(row['source_kind'])}:${String(row['source_id'])}`] = {
          path: String(row['path']),
          identity: String(row['identity']),
          folder: Number(row['folder']) === 1,
          sizeBytes: Number(row['size_bytes']),
          updatedAt: String(row['updated_at']),
          mediaType: String(row['media_type']),
          ...(Number(row['local_only']) === 1 ? { localOnly: true as const } : {})
        };
    }
    return state;
  }
  private async snapshot(reader: Reader, actor: Actor, listedOnly = false) {
    const state = await this.readState(reader, actor);
    const documents = (await reader.query(DOCUMENT_HEADS, [actor.tenantId, actor.userId])).rows;
    const prefix = `document-host:${actor.userId}:`;
    const artifacts = (
      await reader.query(ATTACHMENTS, [actor.tenantId, actor.userId, prefix, prefix])
    ).rows;
    const publication = this.options.attachmentIds === 'publication';
    const sources: Entry[] = [
      ...documents.map((r) => ({
        id: String(r['document_id']),
        kind: 'document' as const,
        name: String(r['source_name'] || r['document_id']),
        mediaType: media(String(r['format'])),
        sizeBytes: Number(r['size_bytes']),
        version: Number(r['version']),
        updatedAt: String(r['created_at']),
        parentId: null
      })),
      ...artifacts.flatMap((r) => {
        const alias = String(r['idempotency_key']).slice(prefix.length);
        if (listedOnly && renderPublication.test(alias)) return [];
        return [
          {
            id: publication ? alias : String(r['id']),
            kind: 'attachment' as const,
            name: String(r['name']),
            mediaType: String(r['media_type']),
            sizeBytes: Number(r['size_bytes']),
            version: null,
            updatedAt: String(r['updated_at']),
            parentId: null,
            ...(publication ? { artifactId: String(r['id']) } : {})
          }
        ];
      })
    ];
    const version = sha256Hex(JSON.stringify([state, sources]));
    return { state, sources, version };
  }
  private entries(state: State, sources: Entry[]): Entry[] {
    const indexed: Entry[] = Object.entries(state.disk ?? {}).flatMap(([source, disk]) =>
      disk.localOnly
        ? [
            {
              id: source.slice('attachment:'.length),
              kind: 'attachment' as const,
              name: diskName(disk.path),
              parentId: null,
              mediaType: disk.mediaType,
              sizeBytes: disk.sizeBytes,
              version: null,
              updatedAt: disk.updatedAt,
              localOnly: true as const
            }
          ]
        : []
    );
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
      ...[...sources, ...indexed]
        .filter((s) => !state.trash.includes(key(s)))
        .map((s) => {
          const disk = state.disk?.[key(s)];
          return {
            ...s,
            ...state.placements[key(s)],
            parentId: state.placements[key(s)]?.parentId ?? null,
            ...(disk
              ? {
                  sizeBytes: disk.sizeBytes,
                  updatedAt: disk.updatedAt,
                  ...(s.kind === 'attachment' ? { localFile: true as const } : {})
                }
              : {})
          };
        })
    ];
  }
  private ancestorsOf(state: State, parentId: string | null) {
    const result = [];
    const seen = new Set<string>();
    while (parentId) {
      const f = state.folders[parentId];
      if (!f) throw new FileError(404, '目录不存在或不可访问');
      if (seen.has(parentId)) throw new FileError(400, '目录不能形成循环');
      seen.add(parentId);
      result.unshift({ id: parentId, name: f.name });
      parentId = f.parentId;
    }
    return result;
  }
  async ancestors(actor: Actor, parentId?: string | null) {
    return this.ancestorsOf(await this.readState(this.engine, actor), parentId ?? null);
  }
  async filePath(actor: Actor, source: FileSource): Promise<string[] | null> {
    const { state, sources } = await this.snapshot(
      this.engine,
      actor,
      source.kind === 'attachment'
    );
    const entry = this.entries(state, sources).find(
      (item) => item.kind === source.kind && item.id === source.id
    );
    if (!entry) return null;
    const ancestors = this.ancestorsOf(state, entry.parentId);
    return [...ancestors.map((part) => part.name), entry.name];
  }
  async diskEntry(actor: Actor, source: FileSource): Promise<IndexedDiskEntry | undefined> {
    return (await this.readState(this.engine, actor)).disk?.[key(source)];
  }

  /** The statements that turn the stored catalog `before` into `after`. */
  private persist(actor: Actor, before: State, after: State, now: string): EngineStatement[] {
    const who = [actor.tenantId, actor.userId];
    const statements: EngineStatement[] = [];
    const depth = (folders: State['folders'], id: string) => {
      let count = 0;
      for (let at = folders[id]?.parentId; at && count <= 64; at = folders[at]?.parentId) count++;
      return count;
    };
    const removedFolders = new Set(Object.keys(before.folders).filter((id) => !after.folders[id]));
    for (const id of Object.keys(after.folders)
      .filter((id) => !before.folders[id])
      .sort((a, b) => depth(after.folders, a) - depth(after.folders, b))) {
      const folder = after.folders[id]!;
      statements.push({
        sql: 'INSERT INTO file_directories(tenant_id,owner_user_id,id,parent_id,name,created_at) VALUES(?,?,?,?,?,?)',
        params: [...who, id, folder.parentId, folder.name, folder.at]
      });
    }
    for (const [id, folder] of Object.entries(after.folders))
      if (
        before.folders[id] &&
        (before.folders[id].name !== folder.name ||
          before.folders[id].parentId !== folder.parentId ||
          before.folders[id].at !== folder.at)
      )
        statements.push({
          sql: `UPDATE file_directories SET parent_id=?,name=?,created_at=? WHERE ${OWNER} AND id=?`,
          params: [folder.parentId, folder.name, folder.at, ...who, id],
          expectRows: 1
        });
    // A placement never outlives the folder that holds it.
    const placements = Object.entries(after.placements).filter(
      ([, placement]) => !placement.parentId || !removedFolders.has(placement.parentId)
    );
    const kept = new Set(placements.map(([source]) => source));
    for (const source of Object.keys(before.placements))
      if (!kept.has(source))
        statements.push({
          sql: `DELETE FROM file_placements WHERE ${OWNER} AND source_kind=? AND source_id=?`,
          params: [...who, ...split(source)]
        });
    for (const [source, placement] of placements)
      if (
        before.placements[source]?.parentId !== placement.parentId ||
        before.placements[source]?.name !== placement.name
      )
        statements.push({
          sql: `INSERT INTO file_placements(tenant_id,owner_user_id,source_kind,source_id,parent_id,name) VALUES(?,?,?,?,?,?)
            ON CONFLICT(tenant_id,owner_user_id,source_kind,source_id) DO UPDATE SET parent_id=excluded.parent_id,name=excluded.name`,
          params: [...who, ...split(source), placement.parentId, placement.name ?? null]
        });
    const trashed = new Set(after.trash);
    for (const source of new Set(before.trash))
      if (!trashed.has(source))
        statements.push({
          sql: `DELETE FROM file_catalog_trash WHERE ${OWNER} AND source_kind=? AND source_id=?`,
          params: [...who, ...split(source)]
        });
    const wasTrashed = new Set(before.trash);
    for (const source of trashed)
      if (!wasTrashed.has(source))
        statements.push({
          sql: `INSERT INTO file_catalog_trash(tenant_id,owner_user_id,source_kind,source_id,deleted_at) VALUES(?,?,?,?,?)
            ON CONFLICT(tenant_id,owner_user_id,source_kind,source_id) DO NOTHING`,
          params: [...who, ...split(source), now]
        });
    for (const id of [...removedFolders].sort(
      (a, b) => depth(before.folders, b) - depth(before.folders, a)
    ))
      statements.push(
        {
          sql: `DELETE FROM file_placements WHERE ${OWNER} AND parent_id=?`,
          params: [...who, id]
        },
        { sql: `DELETE FROM file_directories WHERE ${OWNER} AND id=?`, params: [...who, id] }
      );
    if (after.disk && !before.disk)
      statements.push({
        sql: `INSERT INTO file_disk_owners(tenant_id,owner_user_id) VALUES(?,?)
          ON CONFLICT(tenant_id,owner_user_id) DO NOTHING`,
        params: who
      });
    const disk = after.disk ?? {};
    for (const source of Object.keys(before.disk ?? {}))
      if (!disk[source])
        statements.push({
          sql: `DELETE FROM file_disk_entries WHERE ${OWNER} AND source_kind=? AND source_id=?`,
          params: [...who, ...split(source)]
        });
    const sameEntry = (a: IndexedDiskEntry | undefined, b: IndexedDiskEntry) =>
      a?.path === b.path &&
      a.identity === b.identity &&
      a.folder === b.folder &&
      Boolean(a.localOnly) === Boolean(b.localOnly) &&
      a.mediaType === b.mediaType &&
      a.sizeBytes === b.sizeBytes &&
      a.updatedAt === b.updatedAt;
    for (const [source, entry] of Object.entries(disk))
      if (!sameEntry(before.disk?.[source], entry))
        statements.push({
          sql: `INSERT INTO file_disk_entries(tenant_id,owner_user_id,source_kind,source_id,path,identity,folder,local_only,media_type,size_bytes,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,owner_user_id,source_kind,source_id) DO UPDATE SET
            path=excluded.path,identity=excluded.identity,folder=excluded.folder,local_only=excluded.local_only,
            media_type=excluded.media_type,size_bytes=excluded.size_bytes,updated_at=excluded.updated_at`,
          params: [
            ...who,
            ...split(source),
            entry.path,
            entry.identity,
            entry.folder ? 1 : 0,
            entry.localOnly ? 1 : 0,
            entry.mediaType,
            entry.sizeBytes,
            entry.updatedAt
          ]
        });
    return statements;
  }

  /** Runs `statements` in one transaction, after `verify` holds inside it. */
  private async commit(
    statements: readonly EngineStatement[],
    verify?: (tx: StorageTransaction) => Promise<void>
  ) {
    try {
      await this.engine.transact(async (tx) => {
        await verify?.(tx);
        for (let at = 0; at < statements.length; at += BATCH_STATEMENTS)
          await tx.transaction(statements.slice(at, at + BATCH_STATEMENTS));
      });
    } catch (error) {
      if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
        throw versionChanged();
      throw error;
    }
  }

  private async syncDirectory(actor: Actor, force = false) {
    const observer = this.directoryObserver;
    if (!observer) return;
    await this.flushDirectory(actor);
    const initialized = Boolean((await this.readState(this.engine, actor)).disk);
    if (!initialized) {
      const { state, sources } = await this.snapshot(this.engine, actor, true);
      await observer.migrate(actor, this.entries(state, sources));
    }
    await observer.scan(actor, force || !initialized, async (items, working, bindings) => {
      const { state, sources } = await this.snapshot(this.engine, actor, true);
      const previousDisk = state.disk ?? {};
      const catalogEntries = this.entries(state, sources);
      const byKey = new Map(catalogEntries.map((entry) => [key(entry), entry]));
      const known = new Map<
        string,
        { path: string; identity?: string | undefined; folder: boolean }
      >();
      for (const entry of catalogEntries) {
        const id = key(entry);
        const disk = previousDisk[id];
        if (entry.kind === 'folder' || disk?.localOnly) {
          const path = [
            ...this.ancestorsOf(state, entry.parentId).map((part) => part.name),
            entry.name
          ].join('/');
          known.set(id, { path, identity: disk?.identity, folder: entry.kind === 'folder' });
        }
      }
      for (const file of working)
        known.set(file.key, {
          path: file.path,
          identity: file.identity ?? previousDisk[file.key]?.identity,
          folder: false
        });

      const { matches, unindexed } = matchDiskEntries(items, known);
      for (const disk of unindexed)
        matches.set(`${disk.folder ? 'folder' : 'attachment'}:${newEntityId()}`, disk);
      const folderIds = new Map<string, string>();
      for (const [id, disk] of matches)
        if (disk.folder) folderIds.set(disk.path, id.slice('folder:'.length));

      const folders: State['folders'] = {};
      const placements: State['placements'] = {};
      const indexed: NonNullable<State['disk']> = {};
      for (const [source, disk] of [...matches].sort(([a], [b]) => a.localeCompare(b))) {
        const owner = byKey.get(source);
        if (!owner && known.has(source) && !disk.folder) continue;
        const name = diskName(disk.path);
        const parentId = folderIds.get(diskParent(disk.path)) ?? null;
        if (disk.folder)
          folders[source.slice('folder:'.length)] = { name, parentId, at: disk.updatedAt };
        else placements[source] = { name, parentId };
        indexed[source] = {
          ...disk,
          ...(!disk.folder && (!owner || owner.localOnly) ? { localOnly: true as const } : {})
        };
      }
      const trash = new Set(state.trash);
      for (const file of working)
        if (!indexed[file.key] && byKey.has(file.key)) trash.add(file.key);

      const next: State = { folders, placements, trash: [...trash], disk: indexed };
      const statements: EngineStatement[] = [
        ...bindings(matches),
        ...this.persist(actor, state, next, await this.engine.now())
      ];
      if (statements.length) await this.commit(statements);
    });
  }

  refreshDirectory(actor: Actor, force = false) {
    return this.engine.coordinate(this.lockKey(actor), () => this.syncDirectory(actor, force));
  }

  private diskIndex(state: State, sources: Entry[]) {
    const documents = new Map<string, string>();
    const attachments = new Map<string, string>();
    const folders = new Map<string, string[]>();
    for (const item of this.entries(state, sources)) {
      const path = [...this.ancestorsOf(state, item.parentId).map((part) => part.name), item.name];
      if (item.kind === 'folder') folders.set(item.id, path);
      else if (!item.localOnly)
        (item.kind === 'document' ? documents : attachments).set(item.id, JSON.stringify(path));
    }
    return { documents, attachments, folders };
  }
  private async flushDirectory(actor: Actor) {
    const observer = this.directoryObserver;
    if (!observer) return;
    const effects = await this.engine.query(
      `SELECT sequence,change FROM file_directory_effects WHERE ${OWNER} ORDER BY sequence`,
      [actor.tenantId, actor.userId]
    );
    for (const effect of effects.rows) {
      await observer.apply(actor, JSON.parse(String(effect['change'])) as DirectoryChanges);
      await this.engine.query('DELETE FROM file_directory_effects WHERE sequence=?', [
        Number(effect['sequence'])
      ]);
    }
  }
  private recoverDirectory(actor: Actor) {
    return this.refreshDirectory(actor);
  }
  async list(
    actor: Actor,
    input: {
      parentId?: string | undefined;
      view?: 'library' | undefined;
      query: string;
      type: 'all' | 'document' | 'attachment';
      offset: number;
    },
    options?: { syncVersion: boolean }
  ) {
    if (this.directoryObserver) await this.recoverDirectory(actor);
    const { state, sources, version } = await this.snapshot(this.engine, actor, true),
      ancestors = this.ancestorsOf(state, input.parentId ?? null);
    const rows = this.entries(state, sources)
      .filter(
        (e) =>
          (!state.disk || Boolean(state.disk[key(e)])) &&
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
      ...(this.directoryObserver || options?.syncVersion ? { syncVersion: version } : {}),
      hasMore: rows.length > input.offset + 100,
      data: rows.slice(input.offset, input.offset + 100)
    };
  }
  async get(
    actor: Actor,
    input: { kind: 'attachment' | 'document'; id: string },
    includePreview = true
  ) {
    if (this.directoryObserver) await this.recoverDirectory(actor);
    const { state, sources } = await this.snapshot(this.engine, actor);
    const found = this.entries(state, sources).find(
      (e) => e.id === input.id && e.kind === input.kind
    );
    if (!found || (state.disk && !state.disk[key(input)]))
      throw new FileError(404, '文件不存在或不可访问');
    const disk = state.disk?.[key(input)];
    const local =
      includePreview && input.kind === 'attachment' && disk
        ? await this.directoryObserver?.readText?.(actor, input.id, disk)
        : undefined;
    const revision =
      includePreview &&
      found.kind === 'document' &&
      ['text/plain', 'text/markdown'].includes(found.mediaType) &&
      found.sizeBytes <= 1048576
        ? await (this.documentAccess ?? ((_actor, _operation, work) => work()))(actor, 'read', () =>
            this.documents.readDocument(actor, input.id, 0)
          )
        : undefined;
    return {
      ...found,
      ...local,
      kind: input.kind,
      ...(revision
        ? {
            preview: new TextDecoder().decode(revision.content),
            version: revision.version,
            sizeBytes: revision.content.byteLength
          }
        : {})
    };
  }
  async writeLocalText(actor: Actor, input: { id: string; expectedDigest: string; text: string }) {
    const observer = this.directoryObserver;
    if (!observer?.writeText) throw new FileError(403, '此设备不支持本机文件编辑。');
    return this.engine.coordinate(this.lockKey(actor), async () => {
      await this.syncDirectory(actor, true);
      const { state, sources } = await this.snapshot(this.engine, actor, true);
      const disk = state.disk?.['attachment:' + input.id];
      if (
        !disk ||
        !this.entries(state, sources).some(
          (entry) => entry.kind === 'attachment' && entry.id === input.id
        )
      )
        throw new FileError(404, '本机文件不存在。');
      const result = await observer.writeText!(
        actor,
        input.id,
        disk,
        input.expectedDigest,
        input.text
      );
      await this.syncDirectory(actor, true);
      return { id: input.id, ...result };
    });
  }
  async search(actor: Actor, input: { query: string; take: number; titlesOnly?: true }) {
    if (this.directoryObserver) await this.recoverDirectory(actor);
    const { state, sources } = await this.snapshot(this.engine, actor, true);
    const needle = input.query.toLocaleLowerCase();
    const entries = this.entries(state, sources).sort(
      (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)
    );
    const matches: (Entry & { excerpt: string; matchedField: 'title' | 'content' })[] = [];
    for (const entry of entries) {
      if (state.disk && !state.disk[key(entry)]) continue;
      if (entry.name.toLocaleLowerCase().includes(needle)) {
        matches.push({ ...entry, excerpt: '', matchedField: 'title' });
      } else if (
        !input.titlesOnly &&
        needle &&
        entry.kind !== 'folder' &&
        entry.sizeBytes <= 1048576
      ) {
        const disk = state.disk?.[key(entry)];
        let text: string | undefined;
        if (entry.kind === 'attachment' && disk) {
          text = (await this.directoryObserver?.readText?.(actor, entry.id, disk))?.preview;
        } else if (
          entry.kind === 'document' &&
          ['text/plain', 'text/markdown'].includes(entry.mediaType)
        ) {
          text = await (this.documentAccess ?? ((_actor, _operation, work) => work()))(
            actor,
            'read',
            async () =>
              new TextDecoder().decode(
                (await this.documents.readDocument(actor, entry.id, 0)).content
              )
          );
        }
        if (!text) continue;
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
  async createFolder(actor: Actor, input: { parentId?: string | undefined; name: string }) {
    const result = await this.operate(actor, {
      action: 'create-folder',
      parentId: input.parentId ?? null,
      name: input.name
    });
    return { id: result.id, name: input.name };
  }
  async place(
    actor: Actor,
    input: {
      kind: 'attachment' | 'document';
      id: string;
      parentId: string | null;
      name?: string | undefined;
    }
  ) {
    return this.mutate(actor, async (store) => {
      await runFileOperationWithStore(store, {
        action: 'move',
        source: input,
        parentId: input.parentId
      });
      if (input.name !== undefined)
        await runFileOperationWithStore(store, {
          action: 'rename',
          source: input,
          name: input.name
        });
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
  async version(actor: Actor, options?: { listedOnly: boolean }): Promise<string> {
    if (this.directoryObserver) await this.recoverDirectory(actor);
    return (
      await this.snapshot(
        this.engine,
        actor,
        Boolean(this.directoryObserver || options?.listedOnly)
      )
    ).version;
  }
  async lookupReceipt(actor: Actor, commandId: string) {
    if (this.directoryObserver) await this.recoverDirectory(actor);
    const row = (await this.receipt(actor, commandId))[0];
    return row
      ? (JSON.parse(String(row['result'])) as { id?: string; [key: string]: unknown })
      : null;
  }
  private async receipt(actor: Actor, commandId: string) {
    return (
      await this.engine.query(
        `SELECT fingerprint,CAST(result AS TEXT) AS result FROM file_command_receipts WHERE ${OWNER} AND command_id=?`,
        [actor.tenantId, actor.userId, commandId]
      )
    ).rows;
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
    return this.engine.coordinate(this.lockKey(actor), async () => {
      await this.syncDirectory(actor, true);
      if (command) {
        const prior = (await this.receipt(actor, command.commandId))[0];
        if (prior) {
          if (prior['fingerprint'] !== command.fingerprint)
            throw new FileError(409, '命令标记已用于其他操作');
          return JSON.parse(String(prior['result'])) as T;
        }
      }
      const listedOnly = Boolean(this.directoryObserver);
      const { state, sources, version } = await this.snapshot(this.engine, actor, listedOnly),
        statements: EngineStatement[] = [];
      const before = structuredClone(state);
      const now = await this.engine.now();
      const publication = this.options.attachmentIds === 'publication';
      const previous = this.directoryObserver && this.diskIndex(state, sources);
      const previousLocal = Object.entries(state.disk ?? {}).filter(([, entry]) => entry.localOnly);
      let movedFolder: string | undefined;
      let directoryMove: DirectoryChanges['moveDirectory'];
      const diskFiles: DiskFileChange[] = [];
      let createsDocument = false;
      if (command && command.expectedVersion !== version) throw versionChanged();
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
          content = new TextEncoder().encode('\n');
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
            sql: `SELECT r.document_id FROM document_revisions r WHERE r.tenant_id=? AND r.owner_user_id=? AND r.document_id=? AND r.version=?
              AND NOT EXISTS (SELECT 1 FROM document_revisions n WHERE n.tenant_id=r.tenant_id AND n.owner_user_id=r.owner_user_id
                AND n.document_id=r.document_id AND n.version>r.version)`,
            params: [actor.tenantId, actor.userId, sourceId, original.version],
            expectRows: 1
          });
        statements.push(
          ...(await this.documents.prepareCreate(actor, {
            ...original,
            id,
            version: 1,
            sourceName: name
          }))
        );
        const e: Entry = {
          id,
          kind: 'document',
          name,
          parentId,
          version: 1,
          mediaType: media(original.format),
          sizeBytes: original.content.byteLength,
          updatedAt: now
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
          state.folders[id] = { parentId, name, at: now };
          return { id, name };
        },
        createDocument,
        copyFile: async (item, parentId, name) => {
          if (item.kind === 'document') return createDocument(parentId, name, item.id);
          const disk = state.disk?.[key(item)];
          if (disk && this.directoryObserver) {
            const id = newEntityId();
            const target = { id, kind: 'attachment' as const };
            const to = [...this.ancestorsOf(state, parentId).map((part) => part.name), name].join(
              '/'
            );
            state.disk![key(target)] = { ...disk, path: to, identity: '', localOnly: true };
            place(target, parentId, name);
            diskFiles.push({ from: disk, to, copy: true });
            return target;
          }
          const original = await info(item);
          const source = [
            actor.tenantId,
            actor.userId,
            publication ? `document-host:${actor.userId}:${item.id}` : item.id
          ];
          const id = newEntityId();
          statements.push({
            sql: `INSERT INTO artifacts(id,tenant_id,name,media_type,size_bytes,digest,status,failure_reason,blob_key,
              idempotency_key,created_by,created_at,updated_at,deleted_at,recovery_policy,personal_source)
              SELECT ?,tenant_id,?,media_type,size_bytes,digest,status,failure_reason,blob_key,
              ?,created_by,?,?,deleted_at,recovery_policy,personal_source
              FROM artifacts WHERE tenant_id=? AND created_by=? AND ${publication ? 'idempotency_key' : 'id'}=? AND status='available'`,
            params: [id, name, `document-host:${actor.userId}:${id}`, now, now, ...source],
            expectRows: 1
          });
          const e: Entry = {
            id,
            kind: 'attachment',
            name,
            parentId,
            mediaType: original.mediaType,
            sizeBytes: original.sizeBytes,
            version: null,
            updatedAt: now,
            ...(publication ? { artifactId: id } : {})
          };
          sources.push(e);
          place(e, parentId);
          return { id, kind: 'attachment' };
        },
        async rename(item, name) {
          const e = await info(item);
          if (item.kind === 'folder') {
            state.folders[item.id]!.name = name;
            movedFolder = item.id;
          } else place(item, e.parentId, name);
        },
        async move(item, parentId) {
          if (item.kind === 'folder') {
            state.folders[item.id]!.parentId = parentId;
            movedFolder = item.id;
          } else place(item, parentId);
        },
        async remove(item) {
          if (item.kind === 'folder') delete state.folders[item.id];
          else if (!state.disk?.[key(item)]?.localOnly) state.trash.push(key(item));
          if (state.disk) delete state.disk[key(item)];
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
      statements.push(...this.persist(actor, before, state, now));
      if (previous && this.directoryObserver) {
        const next = this.diskIndex(state, sources);
        if (!movedFolder) {
          const after = new Map(entries().map((entry) => [key(entry), entry]));
          for (const [id, from] of previousLocal) {
            const entry = after.get(id);
            if (!entry) diskFiles.push({ from });
            else {
              const to = [
                ...this.ancestorsOf(state, entry.parentId).map((part) => part.name),
                entry.name
              ].join('/');
              if (to !== from.path) diskFiles.push({ from, to });
            }
          }
        }
        const changes: DirectoryChanges = {
          documents: [...next.documents.keys()].filter(
            (id) => next.documents.get(id) !== previous.documents.get(id)
          ),
          removedDocuments: [...previous.documents.keys()].filter((id) => !next.documents.has(id)),
          attachments: [...next.attachments.keys()].filter(
            (id) => next.attachments.get(id) !== previous.attachments.get(id)
          ),
          removedAttachments: [...previous.attachments.keys()].filter(
            (id) => !next.attachments.has(id)
          ),
          createDirectories: [...next.folders].flatMap(([id, path]) =>
            previous.folders.has(id) ? [] : [path]
          ),
          removeDirectories: [...previous.folders].flatMap(([id, path]) =>
            next.folders.has(id) ? [] : [path]
          ),
          diskFiles
        };
        if (movedFolder) {
          const from = previous.folders.get(movedFolder)!;
          const to = next.folders.get(movedFolder)!;
          if (JSON.stringify(from) !== JSON.stringify(to)) {
            directoryMove = { from, to };
            changes.moveDirectory = directoryMove;
          }
        }
        if (Object.values(changes).some((effect) => !Array.isArray(effect) || effect.length))
          statements.push({
            sql: 'INSERT INTO file_directory_effects(tenant_id,owner_user_id,change) VALUES(?,?,?)',
            params: [actor.tenantId, actor.userId, JSON.stringify(changes)]
          });
      }
      if (command)
        statements.push({
          sql: 'INSERT INTO file_command_receipts(tenant_id,owner_user_id,command_id,fingerprint,result) VALUES(?,?,?,?,?)',
          params: [
            actor.tenantId,
            actor.userId,
            command.commandId,
            command.fingerprint,
            JSON.stringify(result)
          ]
        });
      const commit = () =>
        this.commit(statements, async (tx) => {
          if ((await this.snapshot(tx, actor, listedOnly)).version !== version)
            throw versionChanged();
        });
      const guardedCommit = async () => {
        if (createsDocument && this.documentAccess && !documentsGuarded)
          await this.documentAccess(actor, 'create', commit);
        else await commit();
      };
      if (directoryMove && this.directoryObserver)
        await this.directoryObserver.commitMove(
          directoryMove.from,
          directoryMove.to,
          guardedCommit
        );
      else await guardedCommit();
      await this.syncDirectory(actor, true);
      return result;
    });
  }
}
