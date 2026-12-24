import { constants, createWriteStream, type BigIntStats } from 'node:fs';
import {
  access,
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  unlink
} from 'node:fs/promises';
import { basename, dirname, extname, join, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { isPrivateArtifactPathSegment } from '@keeco/contracts';
import { assertDocumentResources, DocumentError, documentDigest } from '@keeco/document';
import type { DocumentActor, DocumentWorkingFiles } from '@keeco/document';
import {
  FileError,
  type DiskEntry,
  type FileSource,
  type ReconcileDiskEntries,
  type SqliteFileCatalog
} from '@keeco/files';
import { FsObjectStore, type SqliteDatabase, type SqliteStatement } from '@keeco/storage';
import {
  artifactIdentity,
  scanArtifactDirectory,
  visibleArtifactName
} from './local-artifact-directory.js';

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function entryStat(path: string) {
  return lstat(path, { bigint: true }).catch((error) => {
    if (missing(error)) return undefined;
    throw error;
  });
}

const documentChanged = () =>
  new DocumentError('document_version_conflict', '本机文档已被移动或替换，请刷新文件目录后重试。');

function unchanged(before: BigIntStats, after: BigIntStats | undefined) {
  return (
    after?.isFile() &&
    artifactIdentity(after) === artifactIdentity(before) &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}

function diskName(name: string, qualifier = '') {
  let safe = [...name.normalize('NFC')]
    .map((part) => (part.charCodeAt(0) < 32 || '<>:"/\\|?*'.includes(part) ? '_' : part))
    .join('')
    .replace(/[. ]+$/u, '');
  if (
    !safe ||
    isPrivateArtifactPathSegment(safe) ||
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(safe)
  )
    safe = '_' + safe;
  const extension = extname(safe);
  if (!qualifier && Buffer.byteLength(safe) <= 255) return safe;
  const suffix = qualifier + (Buffer.byteLength(extension) <= 24 ? extension : '');
  const stem = extension && suffix.endsWith(extension) ? safe.slice(0, -extension.length) : safe;
  let prefix = '';
  for (const char of stem) {
    if (Buffer.byteLength(prefix + char + suffix) > 255) break;
    prefix += char;
  }
  return prefix + suffix;
}

function directoryKey(parts: string[]) {
  return parts
    .map((part) => (isPrivateArtifactPathSegment(part) ? diskName(part) : part))
    .join('/');
}

interface Location {
  path: string;
  preferred: string;
  digest: string;
  identity?: string | undefined;
}

type DocumentHead = Parameters<DocumentWorkingFiles['synchronize']>[1];
const textLimit = 1024 * 1024;
const textPath =
  /\.(?:txt|md|markdown|csv|tsv|jsonl?|html?|css|scss|less|xml|ya?ml|toml|ini|log|[cm]?[jt]sx?|py|swift|java|kt|go|rs|c|cpp|h|rb|sh|sql)$/iu;
const versionConflict = () => new FileError(409, '本机文件已被修改，请重新打开后再保存。');
const textRevision = (identity: string, content: Uint8Array) =>
  createHash('sha256').update(identity).update('\0').update(content).digest('hex');

const workingFileTables = ['local_document_working_files', 'local_document_working_file_staging'];

export class LocalManagedDocuments {
  private scannedAt = 0;
  static async open(database: SqliteDatabase, catalog: SqliteFileCatalog, path: string) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    if (!(await lstat(path)).isDirectory() || !(await lstat(dirname(path))).isDirectory())
      throw new DocumentError('document_invalid', '本地文档目录需要是实际文件夹。');
    const root = await realpath(path);
    const schema = await database.query(
      'SELECT version FROM keeco_schema_versions WHERE domain=?',
      ['document-working-files']
    );
    const version = Number(schema.rows[0]?.version ?? 0);
    if (version < 2)
      await database.migrate('document-working-files', 1, [
        {
          sql: `CREATE TABLE local_document_working_files (
          tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, document_id TEXT NOT NULL,
          path TEXT NOT NULL, preferred TEXT NOT NULL, path_key TEXT NOT NULL UNIQUE, digest TEXT NOT NULL,
          PRIMARY KEY(tenant_id,owner_user_id,document_id)
        )`
        }
      ]);
    if (version < 3)
      await database.migrate('document-working-files', 2, [
        {
          sql: `CREATE TABLE local_document_working_file_staging (
          tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, document_id TEXT NOT NULL,
          path TEXT NOT NULL, preferred TEXT NOT NULL, path_key TEXT NOT NULL UNIQUE, digest TEXT NOT NULL,
          PRIMARY KEY(tenant_id,owner_user_id,document_id)
        )`
        }
      ]);
    const staging = join(dirname(root), '.keeco-artifact-migration');
    const working = new LocalManagedDocuments(database, catalog, root);
    if (version < 3) {
      if (version > 0) await working.migrateRoot(staging);
      await database.migrate('document-working-files', 3, []);
    }
    if (version < 4)
      await database.migrate('document-working-files', 4, [
        { sql: 'ALTER TABLE local_document_working_files ADD COLUMN identity TEXT' }
      ]);
    if (version < 5)
      await database.migrate(
        'document-working-files',
        5,
        workingFileTables.map((table) => ({
          sql: `UPDATE ${table} SET path_key=path WHERE path_key<>path`
        }))
      );
    await rmdir(staging).catch((error) => {
      if (!missing(error)) throw error;
    });
    return working;
  }

  private constructor(
    private readonly database: SqliteDatabase,
    private readonly catalog: SqliteFileCatalog,
    private readonly root: string
  ) {}

  private scope(actor: DocumentActor, id: string) {
    return [actor.tenantId, actor.userId, id];
  }

  private async migrateRoot(staging: string) {
    const previous = join(this.root, 'files');
    if (!(await entryStat(staging))) {
      const directory = await entryStat(previous);
      if (!directory) return;
      if (!directory.isDirectory()) throw new FileError(409, '旧产物目录不可用。');
      await rename(previous, staging);
    }
    if (!(await entryStat(staging))?.isDirectory())
      throw new FileError(409, '产物迁移目录不可用。');
    for (const name of await readdir(staging)) {
      const next =
        name === '.keeco-trash' || !isPrivateArtifactPathSegment(name) ? name : diskName(name);
      const target = join(this.root, next);
      if (await entryStat(target))
        throw new FileError(409, `产物迁移遇到同名路径 ${target}，请保留两份内容后重试。`);
      await rename(join(staging, name), target);
    }
    const { rows } = await this.database.query(
      `SELECT path FROM local_document_working_files UNION SELECT path FROM local_document_working_file_staging`
    );
    const roots = new Set(rows.map(({ path }) => String(path).split('/')[0]!));
    for (const name of roots) {
      if (name === '.keeco-trash' || !isPrivateArtifactPathSegment(name)) continue;
      const next = diskName(name);
      if (await entryStat(join(this.root, next))) await this.relocatePaths(name, next);
    }
  }

  private async location(
    actor: DocumentActor,
    id: string,
    staged = false
  ): Promise<Location | undefined> {
    const { rows } = await this.database.query(
      `SELECT path,preferred,digest${staged ? '' : ',identity'} FROM ${staged ? 'local_document_working_file_staging' : 'local_document_working_files'}
       WHERE tenant_id=? AND owner_user_id=? AND document_id=?`,
      this.scope(actor, id)
    );
    const row = rows[0];
    return row
      ? {
          path: String(row.path),
          preferred: String(row.preferred),
          digest: String(row.digest),
          identity: typeof row.identity === 'string' ? row.identity : undefined
        }
      : undefined;
  }

  hasWorkingFile(actor: DocumentActor, source: FileSource) {
    return this.location(
      actor,
      source.kind === 'attachment' ? `attachment:${source.id}` : source.id
    );
  }

  async scan(actor: DocumentActor, force: boolean, reconcile: ReconcileDiskEntries) {
    if (!force && Date.now() - this.scannedAt < 5000) return;
    await this.database.coordinate('local-document-working-files', async () => {
      const entries = await scanArtifactDirectory(this.root);
      const scope = [actor.tenantId, actor.userId];
      const { rows } = await this.database.query(
        'SELECT document_id,path,preferred,digest,identity FROM local_document_working_files WHERE tenant_id=? AND owner_user_id=?',
        scope
      );
      const working = rows.map((row) => ({
        key: String(row.document_id).startsWith('attachment:')
          ? String(row.document_id)
          : `document:${row.document_id}`,
        path: String(row.path),
        identity: typeof row.identity === 'string' ? row.identity : undefined,
        row
      }));
      await reconcile(entries, working, (bindings) => {
        const remove: SqliteStatement[] = [];
        const insert: SqliteStatement[] = [];
        for (const { key, path, identity, row } of working) {
          const disk = bindings.get(key);
          if (disk?.path === path && disk.identity === identity && path === row.preferred) continue;
          const id = String(row.document_id);
          remove.push({
            sql: 'DELETE FROM local_document_working_files WHERE tenant_id=? AND owner_user_id=? AND document_id=?',
            params: [...scope, id]
          });
          if (disk)
            insert.push({
              sql: 'INSERT INTO local_document_working_files(tenant_id,owner_user_id,document_id,path,preferred,path_key,digest,identity) VALUES(?,?,?,?,?,?,?,?)',
              params: [
                ...scope,
                id,
                disk.path,
                disk.path,
                disk.path,
                String(row.digest),
                disk.identity
              ]
            });
        }
        return [...remove, ...insert];
      });
      this.scannedAt = Date.now();
    });
  }

  private async path(key: string, createParents = false) {
    const parts = key.split('/');
    let current = this.root;
    if (
      parts.some(
        (part) =>
          !part ||
          part === '.' ||
          part === '..' ||
          part.includes('\0') ||
          (process.platform === 'win32' && /[\\:]/u.test(part))
      )
    )
      throw new DocumentError('document_invalid', '文件路径无效。');
    for (const part of parts.slice(0, -1)) {
      current = join(current, part);
      if (createParents) {
        await mkdir(current, { mode: 0o700 }).catch((error) => {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        });
      }
      const info = await lstat(current);
      if (!info.isDirectory() || info.isSymbolicLink())
        throw new DocumentError('document_invalid', '文件目录不再可用。');
    }
    if ((await realpath(current)).normalize('NFC') !== current.normalize('NFC'))
      throw new DocumentError('document_invalid', '文件目录已变更。');
    return join(current, parts.at(-1)!);
  }

  private async read(path: string, expected?: BigIntStats) {
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    ).catch((error) => {
      if (missing(error)) return undefined;
      throw error;
    });
    if (!handle) {
      if (expected) throw documentChanged();
      return undefined;
    }
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile()) throw new DocumentError('document_invalid', '文档路径需要是普通文件。');
      if (expected && !unchanged(expected, before)) throw documentChanged();
      assertDocumentResources(Number(before.size), '读取本地文档');
      const bytes = Buffer.alloc(Number(before.size));
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      if (
        offset !== bytes.length ||
        !unchanged(before, after) ||
        !unchanged(before, await entryStat(path))
      )
        throw new DocumentError(
          'document_version_conflict',
          '文档正在被本机应用写入，请稍后重试。'
        );
      return { bytes, digest: documentDigest(bytes), info: after };
    } finally {
      await handle.close();
    }
  }

  private async choosePath(preferred: string, actor: DocumentActor, id: string) {
    const suffix = createHash('sha256')
      .update(JSON.stringify(this.scope(actor, id)))
      .digest('hex')
      .slice(0, 12);
    const name = preferred.slice(preferred.lastIndexOf('/') + 1);
    const parent = preferred.slice(0, preferred.length - name.length);
    for (const key of [preferred, parent + diskName(name, ` (${suffix})`)]) {
      const used = await this.database.query(
        `SELECT 1 FROM local_document_working_files WHERE path_key=?
         UNION ALL SELECT 1 FROM local_document_working_file_staging WHERE path_key=?`,
        [key, key]
      );
      if (used.rows.length) continue;
      const exists = await lstat(await this.path(key, true)).catch((error) => {
        if (missing(error)) return undefined;
        throw error;
      });
      if (!exists) return key;
    }
    throw new DocumentError(
      'document_version_conflict',
      '此位置已有同名文件，请在文件目录中改名。'
    );
  }

  private async replace(
    file: string,
    bytes: Uint8Array,
    exclusive: boolean,
    beforeReplace?: (temporary: string) => Promise<void>
  ) {
    const directory = await mkdtemp(join(dirname(file), '.keeco-write-'));
    try {
      const temporary = join(directory, 'document');
      await new FsObjectStore(directory).put('document', Buffer.from(bytes));
      await beforeReplace?.(temporary);
      if (exclusive) await link(temporary, file);
      else await rename(temporary, file);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private clearStaging(actor: DocumentActor, id: string) {
    return {
      sql: 'DELETE FROM local_document_working_file_staging WHERE tenant_id=? AND owner_user_id=? AND document_id=?',
      params: this.scope(actor, id)
    };
  }

  synchronize(actor: DocumentActor, head: DocumentHead) {
    return this.synchronizeFile(actor, { kind: 'document', id: head.id }, head);
  }

  async synchronizeAttachment(
    actor: DocumentActor,
    id: string,
    content: () => Promise<Uint8Array>
  ) {
    await this.synchronizeFile(actor, { kind: 'attachment', id }, content);
  }

  private synchronizeFile(
    actor: DocumentActor,
    source: FileSource,
    content: DocumentHead | (() => Promise<Uint8Array>)
  ) {
    return this.database.coordinate('local-document-working-files', async () => {
      const parts = await this.catalog.filePath(actor, source);
      if (!parts) return;
      const id = source.kind === 'attachment' ? `attachment:${source.id}` : source.id;
      const head = typeof content === 'function' ? undefined : content;
      const location = await this.location(actor, id);
      const indexed = parts.join('/');
      const preferred =
        indexed === location?.path
          ? indexed
          : directoryKey([...parts.slice(0, -1), diskName(parts.at(-1)!)]);
      let staged = await this.location(actor, id, true);
      const previous =
        location &&
        (await this.path(location.path).catch((error) => {
          if (!missing(error)) throw error;
        }));
      const info = previous ? await entryStat(previous) : undefined;
      if (
        location &&
        !staged &&
        (!info || (location.identity && artifactIdentity(info) !== location.identity))
      ) {
        this.scannedAt = 0;
        if (head && location.preferred === preferred) throw documentChanged();
        return;
      }
      const disk = info && previous ? await this.read(previous, info) : undefined;
      if (
        head &&
        disk &&
        location &&
        disk.digest !== head.digest &&
        disk.digest !== location.digest
      ) {
        if (head.digest === location.digest) return disk.bytes;
        throw new DocumentError(
          'document_version_conflict',
          '文档在 KeeCo 和本机应用中均已修改，请先保留两个版本。'
        );
      }
      if (staged && staged.preferred !== preferred) {
        const path = await this.path(staged.path);
        const abandoned = await this.read(path);
        if (abandoned && abandoned.digest !== staged.digest)
          throw new DocumentError('document_version_conflict', '上次移动的目标文件已被修改。');
        if (abandoned) await unlink(path);
        const discard = this.clearStaging(actor, id);
        await this.database.query(discard.sql, discard.params);
        staged = undefined;
      }
      const next =
        staged?.path ??
        (location?.preferred === preferred
          ? location.path
          : await this.choosePath(preferred, actor, id));
      const target = await this.path(next, true);
      if (
        disk &&
        target === previous &&
        !staged &&
        (!head || (location?.digest === head.digest && disk.digest === head.digest))
      )
        return disk.bytes;
      const targetFile = previous === target ? disk : staged ? await this.read(target) : undefined;
      if (
        targetFile &&
        targetFile.digest !== head?.digest &&
        staged &&
        targetFile.digest !== staged.digest
      )
        throw new DocumentError('document_version_conflict', '移动的目标文件已被修改。');
      const existing = disk ?? targetFile;
      const bytes =
        typeof content === 'function'
          ? (existing?.bytes ?? (await content()))
          : existing?.digest === content.digest
            ? existing.bytes
            : await content.load();
      const digest = head?.digest ?? existing?.digest ?? documentDigest(bytes);
      const params = [...this.scope(actor, id), next, preferred, next, digest];
      // Reserve new destinations before writing so a retry recognizes a completed file.
      if (target !== previous && !staged)
        await this.database.query(
          'INSERT INTO local_document_working_file_staging VALUES(?,?,?,?,?,?,?)',
          params
        );
      const moving = previous && previous !== target && info && disk;
      if (!targetFile && moving && disk.digest === digest) {
        if (artifactIdentity(await lstat(previous, { bigint: true })) !== artifactIdentity(info))
          throw versionConflict();
        await link(previous, target);
      } else if (targetFile?.digest !== digest) {
        await this.replace(target, bytes, !targetFile, async (temporary) => {
          if (!targetFile) return;
          await chmod(temporary, Number(targetFile.info.mode & 0o777n));
          if (!unchanged(targetFile.info, await entryStat(await this.path(next))))
            throw new DocumentError(
              'document_version_conflict',
              '文档正在被本机应用写入，请稍后重试。'
            );
        });
      }
      const destination = artifactIdentity(await lstat(target, { bigint: true }));
      if (moving) {
        const source = await entryStat(previous);
        if (
          source &&
          artifactIdentity(source) === artifactIdentity(info) &&
          ((destination && destination === artifactIdentity(source)) ||
            (await this.read(previous))?.digest === disk.digest)
        )
          await unlink(previous);
      }
      await this.database.transaction([
        {
          sql: `INSERT INTO local_document_working_files(tenant_id,owner_user_id,document_id,path,preferred,path_key,digest,identity)
            VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,owner_user_id,document_id) DO UPDATE
            SET path=excluded.path,preferred=excluded.preferred,path_key=excluded.path_key,digest=excluded.digest,identity=excluded.identity`,
          params: [...params, destination]
        },
        this.clearStaging(actor, id)
      ]);
      this.scannedAt = 0;
      return bytes;
    });
  }

  async file(
    actor: DocumentActor,
    id: string,
    kind: 'document' | 'attachment' = 'document'
  ): Promise<string[] | undefined> {
    const location = await this.location(actor, kind === 'attachment' ? `attachment:${id}` : id);
    if (!location) return;
    const path = await this.path(location.path);
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink())
      throw new DocumentError('document_invalid', '文档路径需要是普通文件。');
    return relative(this.root, path).split(process.platform === 'win32' ? '\\' : '/');
  }

  async createDirectory(parts: string[]) {
    await this.path(directoryKey([...parts, '_']), true);
  }

  async directory(actor: DocumentActor, id: string): Promise<string[] | undefined> {
    const disk = await this.catalog.diskEntry(actor, { kind: 'folder', id });
    if (!disk) return;
    const info = await entryStat(await this.path(disk.path));
    if (info?.isDirectory() && (!disk.identity || artifactIdentity(info) === disk.identity))
      return disk.path.split('/');
  }

  private async directoryMove(from: string[], to: string[]) {
    const oldKey = from.join('/');
    const newKey = to.join('/');
    const inspect = async (key: string) => {
      try {
        const info = await entryStat(await this.path(key));
        if (info && !info.isDirectory()) throw new FileError(409, '文件夹路径已被其他文件占用。');
        return info;
      } catch (error) {
        if (!missing(error)) throw error;
      }
    };
    const previous = await inspect(oldKey);
    const target = await inspect(newKey);
    return { oldKey, newKey, previous, target };
  }

  private relocatePaths(from: string, to: string) {
    const prefix = from + '/';
    return this.database.transaction(
      workingFileTables.map((table) => ({
        sql: `UPDATE ${table} SET
        path=?||substr(path,length(?)+1),
        preferred=?||substr(preferred,length(?)+1),
        path_key=?||substr(path,length(?)+1)
        WHERE path=? OR substr(path,1,length(?))=?`,
        params: [to, from, to, from, to, from, from, prefix, prefix]
      }))
    );
  }

  async moveDirectory(from: string[], to: string[], commit?: () => Promise<void>) {
    await this.database.coordinate('local-document-working-files', async () => {
      const { oldKey, newKey, previous, target } = await this.directoryMove(from, to);
      if (
        target &&
        (commit || previous) &&
        (previous?.dev !== target.dev || previous.ino !== target.ino)
      )
        throw new FileError(409, '目标位置已有同名文件夹。');
      await commit?.();
      if (oldKey === newKey) return;
      if (previous) await rename(await this.path(oldKey), await this.path(newKey, true));
      else if (!target) await this.createDirectory(to);
      await this.relocatePaths(oldKey, newKey);
    });
  }

  async removeDirectory(parts: string[]) {
    try {
      const directory = await this.path(parts.join('/'));
      if ((await entryStat(directory))?.isDirectory()) await this.trash(directory);
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }

  private async trash(path: string) {
    const root = dirname(await this.path('.keeco-trash/_', true));
    const directory = await mkdtemp(join(root, 'item-'));
    await rename(path, join(directory, basename(path))).catch((error) => {
      if (!missing(error)) throw error;
    });
  }

  async applyDiskFileChange(change: { from: DiskEntry; to?: string; copy?: true }) {
    const { from, to } = change;
    const source = await this.path(from.path).catch((error) => {
      if (!missing(error)) throw error;
    });
    if (!source) return;
    const info = await entryStat(source);
    if (!info?.isFile() || (from.identity && artifactIdentity(info) !== from.identity)) return;
    if (!to) return this.trash(source);
    const destination = await this.path(to, true);
    const occupied = await entryStat(destination);
    if (occupied) {
      if (
        !change.copy &&
        from.path !== to &&
        artifactIdentity(info) === artifactIdentity(occupied)
      ) {
        if ((await readdir(dirname(destination))).includes(basename(destination)))
          await unlink(source);
        else await rename(source, destination);
      }
      return;
    }
    if (!change.copy) {
      await link(source, destination);
      await unlink(source);
      return;
    }
    const temp = await mkdtemp(join(dirname(destination), '.keeco-write-'));
    try {
      const staged = join(temp, 'copy');
      const { handle } = await this.openContent(from);
      await pipeline(
        handle.createReadStream(),
        createWriteStream(staged, { flags: 'wx', mode: 0o600 })
      );
      await link(staged, destination);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }

  async readSnapshot(disk: DiskEntry, limit: number | 'preview', signal?: AbortSignal) {
    signal?.throwIfAborted();
    const { handle, size } = await this.openContent(disk);
    try {
      const before = await handle.stat({ bigint: true });
      if (limit === 'preview' && (size > textLimit || before.nlink !== 1n)) return;
      if (before.nlink !== 1n) throw new FileError(403, '无法引用链接文件。');
      if (limit !== 'preview') {
        try {
          assertDocumentResources(size, '读取本机资料');
        } catch {
          throw new FileError(413, '文件超过本机可处理的大小。');
        }
        if (size > limit) throw new FileError(413, '文件超过本机可处理的大小。');
      }
      const bytes = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(
          bytes,
          offset,
          Math.min(256 * 1024, size - offset),
          offset
        );
        if (!bytesRead) throw versionConflict();
        offset += bytesRead;
      }
      const info = await handle.stat({ bigint: true });
      if (
        Number(info.size) !== size ||
        !unchanged(before, info) ||
        !unchanged(info, await entryStat(await this.path(disk.path)))
      )
        throw versionConflict();
      signal?.throwIfAborted();
      return { info, bytes };
    } finally {
      await handle.close();
    }
  }
  private async textFile(disk: DiskEntry, check: () => Promise<void>) {
    if (!textPath.test(disk.path) || disk.sizeBytes > textLimit) return;
    await check();
    const snapshot = await this.readSnapshot(disk, 'preview');
    if (!snapshot || snapshot.bytes.includes(0)) return;
    const { bytes, info } = snapshot;
    let preview: string;
    try {
      preview = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return;
    }
    await check();
    const writable =
      Boolean(info.mode & 0o222n) &&
      (await access(await this.path(disk.path), constants.W_OK).then(
        () => true,
        () => false
      ));
    return {
      info,
      writable,
      preview,
      bom: bytes.toString('hex', 0, 3) === 'efbbbf',
      localDigest: textRevision(artifactIdentity(info), bytes)
    };
  }
  async readText(disk: DiskEntry, check: () => Promise<void>) {
    const current = await this.textFile(disk, check);
    if (!current) return;
    return {
      preview: current.preview,
      ...(current.writable ? { localDigest: current.localDigest } : {})
    };
  }
  async writeText(
    disk: DiskEntry,
    expectedDigest: string,
    text: string,
    check: () => Promise<void>
  ) {
    return this.database.coordinate('local-document-working-files', async () => {
      const original = await this.textFile(disk, check);
      if (!original || original.localDigest !== expectedDigest) throw versionConflict();
      if (!original.writable) throw new FileError(403, '本机文件是只读的。');
      if (text.includes('\0') || /[\ud800-\udfff]/u.test(text))
        throw new FileError(400, '内容不是有效的 UTF-8 文本。');
      const bytes = Buffer.from((original.bom ? '\ufeff' : '') + text);
      if (bytes.byteLength > textLimit) throw new FileError(400, '文件超过 1 MiB 编辑上限。');
      const path = await this.path(disk.path);
      if (original.preview === text)
        return { localDigest: expectedDigest, sizeBytes: bytes.length };
      let identity = '';
      await this.replace(path, bytes, false, async (temporary) => {
        await chmod(temporary, Number(original.info.mode & 0o777n));
        identity = artifactIdentity(await lstat(temporary, { bigint: true }));
        await check();
        const latest = await entryStat(await this.path(disk.path));
        if (latest?.nlink !== 1n || !unchanged(original.info, latest)) throw versionConflict();
      });
      this.scannedAt = 0;
      return { localDigest: textRevision(identity, bytes), sizeBytes: bytes.length };
    });
  }

  async openContent(disk: DiskEntry) {
    if (disk.folder || disk.path.split('/').some((part) => !visibleArtifactName(part)))
      throw new FileError(404, '本机文件不存在。');
    try {
      const path = await this.path(disk.path);
      const handle = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      );
      try {
        const info = await handle.stat({ bigint: true });
        if (
          !info.isFile() ||
          (disk.identity && artifactIdentity(info) !== disk.identity) ||
          (await realpath(path)).normalize('NFC') !== path.normalize('NFC')
        )
          throw new FileError(409, '本机文件已变更，请刷新后重试。');
        return { handle, size: Number(info.size) };
      } catch (error) {
        await handle.close();
        throw error;
      }
    } catch (error) {
      if (missing(error)) throw new FileError(404, '本机文件不存在。');
      throw error;
    }
  }

  async remove(actor: DocumentActor, id: string, kind: 'document' | 'attachment' = 'document') {
    if (kind === 'attachment') id = `attachment:${id}`;
    await this.database.coordinate('local-document-working-files', async () => {
      const location = await this.location(actor, id);
      const staged = await this.location(actor, id, true);
      if (!location && !staged) return;
      const trash = await this.path('.keeco-trash/_', true);
      for (const key of new Set([location?.path, staged?.path])) {
        if (!key) continue;
        const path = await this.path(key);
        if (key === staged?.path && (await this.read(path))?.digest !== staged.digest) continue;
        const directory = await mkdtemp(join(dirname(trash), 'document-'));
        await rename(path, join(directory, basename(path))).catch((error) => {
          if (!missing(error)) throw error;
        });
      }
      await this.database.transaction([
        {
          sql: 'DELETE FROM local_document_working_files WHERE tenant_id=? AND owner_user_id=? AND document_id=?',
          params: this.scope(actor, id)
        },
        this.clearStaging(actor, id)
      ]);
    });
  }
}
