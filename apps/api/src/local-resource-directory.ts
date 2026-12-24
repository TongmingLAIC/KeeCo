import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, realpath, rm, rename, link } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { sha256Hex } from '@keeco/contracts/sha256';
import type { DiskEntry } from '@keeco/files';
import { matchDiskEntries } from '@keeco/files';
import { FsObjectStore, type SqliteDatabase } from '@keeco/storage';
import {
  artifactIdentity,
  scanArtifactDirectory,
  visibleArtifactName,
  watchArtifactDirectory
} from './local-artifact-directory.js';
import type { LocalActor } from './app-core.js';
import type { FastifyInstance } from 'fastify';

export type LocalResourceKind = 'templates' | 'plugins' | 'skills' | 'agents';
export type ResourceFile = { path: string; content: Uint8Array };
export type ResourceSource = {
  id: string;
  version: string;
  path: string;
  files: () => Promise<ResourceFile[]>;
};
export type ResourceBinding = {
  id: string;
  path: string;
  version: string;
  identity: string;
  stamp: string;
  state: 'available' | 'missing' | 'invalid' | 'seeding';
};

type ResourceSnapshot = {
  marker: DiskEntry;
  stamp: string;
  files: DiskEntry[];
  prefix: string;
};

export interface ResourceDirectoryAdapter {
  kind: LocalResourceKind;
  root: string;
  marker(path: string): boolean;
  include?(parts: string[]): boolean;
  sources(actor: LocalActor): Promise<ResourceSource[]>;
  adopt(
    actor: LocalActor,
    path: string,
    files: ResourceFile[],
    prior?: ResourceBinding
  ): Promise<{ id: string; version: string }>;
  moved?(actor: LocalActor, id: string, path: string): Promise<void>;
}

const ENTRY_LIMIT = 4096;
const PACKAGE_LIMIT = 64 * 1024 * 1024;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const parent = (path: string) =>
  path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
const resourceWrites: Record<LocalResourceKind, RegExp> = {
  templates: /\/tools\/(?:savetemplate|revoketemplate|confirmtemplate)$/u,
  skills: /^\/api\/(?:self\/)?v1\/(?:skill|skill-hub)(?:\/|$)/u,
  agents: /^\/api\/v1\/agents(?:\/|$)/u,
  plugins: /^\/api\/v1\/standard-plugins\/(?:imports|mcp-registrations)(?:\/|$)/u
};

async function initializeVersions(db: SqliteDatabase) {
  await db.migrate('local-resource-file-versions', 1, [
    {
      sql: `CREATE TABLE local_resource_file_versions (
      tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL,
      PRIMARY KEY(tenant_id,owner_user_id,kind)
    )`
    }
  ]);
}

export async function registerLocalResourceVersions(
  app: FastifyInstance,
  db: SqliteDatabase,
  currentOwner: () => Promise<LocalActor | null>
) {
  await initializeVersions(db);
  app.get('/api/v1/local-resource-files/versions', async (request, reply) => {
    const actor = request.localActor;
    const current = await currentOwner();
    if (
      !actor ||
      current?.ownerId !== actor.ownerId ||
      current.userId !== actor.userId ||
      current.tenantId !== actor.tenantId
    )
      return reply.code(401).send({ code: 'unauthorized' });
    const { rows } = await db.query(
      'SELECT kind,revision FROM local_resource_file_versions WHERE tenant_id=? AND owner_user_id=?',
      [actor.tenantId, actor.userId]
    );
    return reply.header('Cache-Control', 'no-store').send({
      versions: Object.fromEntries(rows.map((row) => [String(row.kind), Number(row.revision)]))
    });
  });
}

export function resourceFileName(name: string, fallback: string): string {
  const safe = name
    .normalize('NFC')
    .replace(/[<>:"/\\|?*\p{Cc}]/gu, '_')
    .replace(/^[. ]+|[. ]+$/gu, '');
  const short = [...safe].slice(0, 60).join('');
  return !short ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(short) ||
    !visibleArtifactName(short)
    ? fallback
    : short;
}

async function holds(path: string, content: Uint8Array) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    return (
      info.isFile() && info.size === content.length && (await handle.readFile()).equals(content)
    );
  } finally {
    await handle.close();
  }
}

export class LocalResourceDirectory {
  static async open(db: SqliteDatabase, adapter: ResourceDirectoryAdapter) {
    await mkdir(adapter.root, { recursive: true, mode: 0o700 });
    const info = await lstat(adapter.root);
    if (!info.isDirectory()) throw new Error('local_resource_root_invalid');
    await db.migrate('local-resource-files', 1, [
      {
        sql: `CREATE TABLE local_resource_files (
        tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, kind TEXT NOT NULL,
        resource_id TEXT NOT NULL, path TEXT NOT NULL, identity TEXT NOT NULL,
        version TEXT NOT NULL, stamp TEXT NOT NULL, state TEXT NOT NULL,
        PRIMARY KEY(tenant_id,owner_user_id,kind,resource_id)
      )`
      }
    ]);
    return new LocalResourceDirectory(db, adapter, await realpath(adapter.root));
  }

  private readonly rejected = new Map<string, string>();
  private lastScan = 0;

  private constructor(
    private readonly db: SqliteDatabase,
    private readonly adapter: ResourceDirectoryAdapter,
    private readonly root: string
  ) {}

  watch(owner: () => Promise<LocalActor | null>, onError: (error: unknown) => void) {
    return watchArtifactDirectory(
      this.root,
      async () => {
        const actor = await owner();
        if (actor) await this.refresh(actor, true, onError);
      },
      onError
    );
  }

  async entries(actor: LocalActor): Promise<Map<string, ResourceBinding>> {
    const { rows } = await this.db.query(
      'SELECT resource_id,path,identity,version,stamp,state FROM local_resource_files WHERE tenant_id=? AND owner_user_id=? AND kind=? ORDER BY resource_id',
      this.scope(actor)
    );
    return new Map(
      rows.map((row) => [
        String(row.resource_id),
        {
          id: String(row.resource_id),
          path: String(row.path),
          identity: String(row.identity),
          version: String(row.version),
          stamp: String(row.stamp),
          state: row.state as ResourceBinding['state']
        }
      ])
    );
  }

  private scope(actor: LocalActor) {
    return [actor.tenantId, actor.userId, this.adapter.kind];
  }

  private async record(actor: LocalActor, entry: ResourceBinding) {
    await this.db.transaction([
      {
        sql: `INSERT INTO local_resource_files (tenant_id,owner_user_id,kind,resource_id,path,identity,version,stamp,state)
       VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,owner_user_id,kind,resource_id) DO UPDATE SET
         path=excluded.path,identity=excluded.identity,version=excluded.version,stamp=excluded.stamp,state=excluded.state`,
        params: [
          ...this.scope(actor),
          entry.id,
          entry.path,
          entry.identity,
          entry.version,
          entry.stamp,
          entry.state
        ]
      },
      {
        sql: `INSERT INTO local_resource_file_versions VALUES (?,?,?,1)
        ON CONFLICT (tenant_id,owner_user_id,kind) DO UPDATE SET revision=revision+1`,
        params: this.scope(actor)
      }
    ]);
  }

  private select(entries: DiskEntry[]): ResourceSnapshot[] {
    const packed = this.adapter.kind === 'plugins' || this.adapter.kind === 'skills';
    const candidates = entries.filter((entry) => !entry.folder && this.adapter.marker(entry.path));
    if (!packed)
      return candidates.map((marker) => ({
        marker,
        files: [marker],
        prefix: parent(marker.path),
        stamp: this.stamp([marker], marker.path)
      }));
    const groups = new Map<string, DiskEntry>();
    const priority = (name: string) => (name === 'keeco.yaml' ? 0 : name === 'plugin.json' ? 1 : 2);
    for (const candidate of candidates) {
      const directory = parent(candidate.path);
      const existing = groups.get(directory);
      if (!existing || priority(basename(candidate.path)) < priority(basename(existing.path)))
        groups.set(directory, candidate);
    }
    const roots = [...groups].sort(
      ([left], [right]) => left.length - right.length || left.localeCompare(right)
    );
    const selected: ResourceSnapshot[] = [];
    for (const [prefix, marker] of roots) {
      if (selected.some((item) => prefix.startsWith(item.prefix))) continue;
      const files = entries.filter((entry) => !entry.folder && entry.path.startsWith(prefix));
      selected.push({ marker, files, prefix, stamp: this.stamp(files, prefix) });
    }
    return selected;
  }

  private stamp(files: DiskEntry[], prefix: string) {
    return sha256Hex(
      JSON.stringify(
        files.map((file) => [
          file.path.slice(prefix.length),
          file.identity,
          file.sizeBytes,
          file.updatedAt
        ])
      )
    );
  }

  private async snapshotAt(marker: string): Promise<ResourceSnapshot> {
    const path = await this.path(marker);
    const prefix = parent(marker);
    if (this.adapter.kind === 'skills' || this.adapter.kind === 'plugins') {
      const entries = await scanArtifactDirectory(
        dirname(path),
        (parts) => this.adapter.include?.([...prefix.split('/').filter(Boolean), ...parts]) ?? true
      );
      const snapshot = this.select(
        entries.map((item) => ({ ...item, path: prefix + item.path }))
      ).find((item) => item.marker.path === marker);
      if (snapshot) return snapshot;
    } else {
      const info = await lstat(path, { bigint: true });
      if (info.isFile())
        return this.select([
          {
            path: marker,
            identity: artifactIdentity(info),
            folder: false,
            sizeBytes: Number(info.size),
            updatedAt: new Date(Number(info.mtimeMs)).toISOString(),
            mediaType: ''
          }
        ])[0]!;
    }
    throw new Error('local_resource_write_unavailable');
  }

  private async path(key: string, create = false) {
    const parts = key.split('/');
    if (
      parts.some(
        (part) =>
          !part ||
          part === '.' ||
          part === '..' ||
          !visibleArtifactName(part) ||
          part.includes('\0') ||
          (process.platform === 'win32' && /[\\:]/u.test(part))
      )
    )
      throw new Error('invalid_local_resource_path');
    let directory = this.root;
    for (const part of parts.slice(0, -1)) {
      directory = join(directory, part);
      if (create)
        await mkdir(directory, { mode: 0o700 }).catch((error) => {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        });
      if (!(await lstat(directory)).isDirectory())
        throw new Error('local_resource_directory_changed');
    }
    if ((await realpath(directory)).normalize('NFC') !== directory.normalize('NFC'))
      throw new Error('local_resource_directory_changed');
    return join(directory, parts.at(-1)!);
  }

  private async load(snapshot: ResourceSnapshot): Promise<ResourceFile[]> {
    if (
      snapshot.files.length > ENTRY_LIMIT ||
      snapshot.files.reduce((sum, entry) => sum + entry.sizeBytes, 0) > PACKAGE_LIMIT
    )
      throw new Error('local_resource_package_limit');
    const result: ResourceFile[] = [];
    for (const file of snapshot.files) {
      const path = await this.path(file.path);
      const handle = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      );
      try {
        const before = await handle.stat({ bigint: true });
        if (
          !before.isFile() ||
          Number(before.size) !== file.sizeBytes ||
          artifactIdentity(before) !== file.identity ||
          (await realpath(path)).normalize('NFC') !== path.normalize('NFC')
        )
          throw new Error('local_resource_file_changed');
        const content = Buffer.alloc(file.sizeBytes);
        let position = 0;
        while (position < content.length) {
          const { bytesRead } = await handle.read(
            content,
            position,
            content.length - position,
            position
          );
          if (!bytesRead) break;
          position += bytesRead;
        }
        const after = await handle.stat({ bigint: true });
        if (
          position !== content.length ||
          before.size !== after.size ||
          before.mtimeNs !== after.mtimeNs ||
          before.ctimeNs !== after.ctimeNs
        )
          throw new Error('local_resource_file_changed');
        result.push({ path: file.path.slice(snapshot.prefix.length), content });
      } finally {
        await handle.close();
      }
    }
    return result;
  }

  private async place(source: ResourceSource, marker: string, previous?: ResourceSnapshot) {
    const files = await source.files();
    const packed = this.adapter.kind === 'plugins' || this.adapter.kind === 'skills';
    const markerName = basename(marker);
    if (packed)
      files.sort(
        (left, right) => Number(left.path === markerName) - Number(right.path === markerName)
      );
    const expected = new Map(previous?.files.map((file) => [file.path, file]));
    for (const file of files) {
      const key = packed ? `${parent(marker)}${file.path}` : marker;
      const target = await this.path(key, true);
      const old = expected.get(key);
      const directory = await mkdtemp(join(dirname(target), '.keeco-write-'));
      try {
        const staged = join(directory, 'bytes');
        await new FsObjectStore(directory).put('bytes', Buffer.from(file.content));
        if (old) {
          const current = await lstat(target, { bigint: true });
          if (
            !current.isFile() ||
            artifactIdentity(current) !== old.identity ||
            new Date(Number(current.mtimeMs)).toISOString() !== old.updatedAt
          )
            throw new Error('local_resource_file_changed');
          await rename(staged, target);
        } else
          await link(staged, target).catch(async (error: NodeJS.ErrnoException) => {
            // An interrupted first copy leaves finished files behind; any other content is the user's.
            if (error.code !== 'EEXIST' || !(await holds(target, file.content))) throw error;
          });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  }

  async refresh(actor: LocalActor, force = false, onError: (error: unknown) => void = () => {}) {
    return this.db.coordinate(`local-resource:${this.scope(actor).join(':')}`, async () => {
      if (!force && Date.now() - this.lastScan < 1000) return this.entries(actor);
      const disk = this.select(await scanArtifactDirectory(this.root, this.adapter.include));
      const indexed = await this.entries(actor);
      const sources = new Map((await this.adapter.sources(actor)).map((item) => [item.id, item]));
      const activePaths = new Set(
        [...indexed.values()].filter((row) => row.state !== 'missing').map((row) => row.path)
      );
      const matches = matchDiskEntries(
        disk.map((row) => row.marker),
        new Map(
          [...indexed]
            .filter(([, item]) => item.state !== 'missing' || !activePaths.has(item.path))
            .map(([id, item]) => [id, { path: item.path, identity: item.identity, folder: false }])
        )
      );
      const snapshots = new Map(disk.map((item) => [item.marker.path, item]));

      for (const [id, previous] of indexed) {
        const found = matches.matches.get(id);
        const snapshot = found && snapshots.get(found.path);
        if (!snapshot) {
          if (previous.state !== 'missing' && previous.state !== 'seeding')
            await this.record(actor, { ...previous, state: 'missing' });
          continue;
        }
        const source = sources.get(id);
        try {
          if (previous.state === 'seeding' && source) {
            const files = await this.load(snapshot);
            const expected = await source.files();
            if (
              files.length !== expected.length ||
              files.some((file) => {
                const match =
                  expected.find((candidate) => candidate.path === file.path) ??
                  (expected.length === 1 ? expected[0] : undefined);
                return !match || !Buffer.from(file.content).equals(match.content);
              })
            )
              throw new Error('local_resource_seed_conflict');
            await this.record(actor, {
              ...previous,
              path: snapshot.marker.path,
              identity: snapshot.marker.identity,
              version: source.version,
              stamp: snapshot.stamp,
              state: 'available'
            });
            continue;
          }
          if (previous.stamp !== snapshot.stamp || previous.state !== 'available') {
            if (previous.state === 'invalid' && previous.stamp === snapshot.stamp) continue;
            const updated = await this.adapter.adopt(
              actor,
              snapshot.marker.path,
              await this.load(snapshot),
              previous
            );
            if (updated.id !== id)
              await this.record(actor, { ...previous, state: 'missing', identity: '' });
            await this.record(actor, {
              ...updated,
              path: snapshot.marker.path,
              identity: snapshot.marker.identity,
              stamp: snapshot.stamp,
              state: 'available'
            });
          } else if (source && previous.version !== source.version) {
            await this.place(source, snapshot.marker.path, snapshot);
            const written = await this.snapshotAt(snapshot.marker.path);
            await this.record(actor, {
              ...previous,
              version: source.version,
              path: written.marker.path,
              identity: written.marker.identity,
              stamp: written.stamp
            });
          } else if (previous.path !== snapshot.marker.path) {
            await this.adapter.moved?.(actor, id, snapshot.marker.path);
            await this.record(actor, {
              ...previous,
              path: snapshot.marker.path,
              identity: snapshot.marker.identity,
              stamp: snapshot.stamp
            });
          }
        } catch (error) {
          if (missing(error)) continue;
          onError(error);
          await this.record(actor, {
            ...previous,
            path: snapshot.marker.path,
            identity: snapshot.marker.identity,
            stamp: snapshot.stamp,
            state: 'invalid'
          });
        }
      }

      // Half of a package is not a package of its own.
      const seeding = new Set(
        [...indexed.values()]
          .filter((row) => row.state === 'seeding' && sources.has(row.id))
          .map((row) => parent(row.path))
      );
      for (const candidate of matches.unindexed) {
        if (seeding.has(parent(candidate.path))) continue;
        const snapshot = snapshots.get(candidate.path)!;
        if (this.rejected.get(candidate.path) === snapshot.stamp) continue;
        try {
          const adopted = await this.adapter.adopt(
            actor,
            candidate.path,
            await this.load(snapshot)
          );
          const registered = indexed.get(adopted.id);
          if (registered?.state === 'available' && matches.matches.has(adopted.id)) continue;
          await this.record(actor, {
            ...adopted,
            path: candidate.path,
            identity: candidate.identity,
            stamp: snapshot.stamp,
            state: 'available'
          });
          this.rejected.delete(candidate.path);
        } catch (error) {
          onError(error);
          if (!missing(error)) this.rejected.set(candidate.path, snapshot.stamp);
        }
      }

      const current = await this.entries(actor);
      for (const source of sources.values()) {
        const binding = current.get(source.id);
        if (binding && binding.state !== 'seeding') continue;
        const reserved = disk.some((item) => item.marker.path === source.path);
        const directory = parent(source.path).slice(0, -1);
        const path =
          binding?.path ??
          (!reserved
            ? source.path
            : directory
              ? `${directory}-${source.id}/${basename(source.path)}`
              : `${source.id}/${basename(source.path)}`);
        try {
          if (!binding)
            await this.record(actor, {
              id: source.id,
              version: source.version,
              path,
              identity: '',
              stamp: '',
              state: 'seeding'
            });
          await this.place(source, path);
          const written = await this.snapshotAt(path);
          disk.push(written);
          await this.record(actor, {
            id: source.id,
            version: source.version,
            path,
            identity: written.marker.identity,
            stamp: written.stamp,
            state: 'available'
          });
        } catch (error) {
          onError(error);
        }
      }
      this.lastScan = Date.now();
      return this.entries(actor);
    });
  }
}

export async function mountResourceDirectory(
  app: FastifyInstance,
  db: SqliteDatabase,
  adapter: ResourceDirectoryAdapter,
  currentOwner: () => Promise<LocalActor | null>
) {
  await initializeVersions(db);
  const directory = await LocalResourceDirectory.open(db, adapter);
  const onError = (error: unknown) =>
    app.log.warn({ err: error, resource: adapter.kind }, 'Local resource index refresh failed');
  const watcher = directory.watch(currentOwner, onError);
  app.addHook('onClose', watcher.close);
  app.addHook('onResponse', async (request, reply) => {
    if (
      request.localActor &&
      ['POST', 'PATCH', 'PUT', 'DELETE'].includes(request.method) &&
      reply.statusCode < 300 &&
      resourceWrites[adapter.kind].test(request.url.split('?')[0]!)
    )
      watcher.refresh();
  });
  return async (actor: { tenantId: string; userId: string }, snapshotOnly = false) => {
    const owner = await currentOwner();
    if (owner?.tenantId !== actor.tenantId || owner.userId !== actor.userId) {
      if (snapshotOnly) throw new Error('local_resource_owner_changed');
      return new Map<string, ResourceBinding>();
    }
    if (snapshotOnly) return directory.entries(owner);
    try {
      return await directory.refresh(owner, false, onError);
    } catch (error) {
      onError(error);
      return directory.entries(owner);
    }
  };
}

export type LocalResourceView = Awaited<ReturnType<typeof mountResourceDirectory>>;
