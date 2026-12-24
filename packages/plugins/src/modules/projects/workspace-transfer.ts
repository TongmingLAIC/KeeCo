import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rmdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  allowedCodePath,
  ProjectError,
  SqlProjectFiles,
  type ProjectActor,
  type SqlProjects
} from '@keeco/session';
import type { StorageTransaction } from '@keeco/storage/driver';

const conflict = () =>
  new ProjectError('project_conflict', '项目文件已变化或目录不可用，未迁移原文件。');

export function stageProjectFiles(
  projects: SqlProjects,
  actor: ProjectActor,
  id: string,
  workspace: { folder: { path: string }; validate(): Promise<void>; discard(): Promise<void> }
) {
  const root = workspace.folder.path;
  const source = new SqlProjectFiles(projects);
  const params = [actor.tenantId, id];
  const manifest = async (tx: StorageTransaction) => {
    const directories = (
      await tx.query(
        'SELECT id,path,revision FROM project_directories WHERE tenant_id=? AND project_id=? AND deleted_at IS NULL ORDER BY path',
        params
      )
    ).rows;
    const files = (
      await tx.query(
        'SELECT id,path,version,content_digest FROM project_files WHERE tenant_id=? AND project_id=? AND deleted_at IS NULL ORDER BY path',
        params
      )
    ).rows;
    return { directories, files };
  };
  let snapshot: Awaited<ReturnType<typeof manifest>>;
  let committed = false;
  const folders = new Map<string, number>();
  const staged = new Map<string, { device: number; inode: number; digest: string; size: number }>();
  const directory = async (path: string) => {
    await workspace.validate();
    if (path === root) return;
    if ((await realpath(path)) !== path || (await lstat(path)).ino !== folders.get(path))
      throw conflict();
  };
  const verify = async (path: string) => {
    await directory(dirname(path));
    const expected = staged.get(path)!;
    const stat = await lstat(path);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.dev !== expected.device ||
      stat.ino !== expected.inode ||
      stat.size !== expected.size
    )
      throw conflict();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const current = await file.stat();
      if (
        current.dev !== expected.device ||
        current.ino !== expected.inode ||
        current.size !== expected.size ||
        createHash('sha256')
          .update(await file.readFile())
          .digest('hex') !== expected.digest
      )
        throw conflict();
    } finally {
      await file.close();
    }
  };
  return {
    async stage() {
      const owner = await projects.requireOwner(actor);
      snapshot = await projects.engine.transact(async (tx) => {
        await tx.guard([
          ...owner.guards,
          projects.projectGuard(actor, owner, id, { writable: true })
        ]);
        return manifest(tx);
      });
      const parents = new Set<string>();
      for (const entry of [...snapshot.directories, ...snapshot.files]) {
        const path = String(entry['path']);
        if (!allowedCodePath(path)) throw conflict();
        const parts = path.split('/');
        for (let i = 1; i < parts.length; i++) parents.add(parts.slice(0, i).join('/'));
      }
      for (const entry of snapshot.directories) parents.add(String(entry['path']));
      for (const relative of [...parents].sort()) {
        const path = join(root, relative);
        await directory(dirname(path));
        await mkdir(path, { mode: 0o700 });
        folders.set(path, (await lstat(path)).ino);
      }
      for (const entry of snapshot.files) {
        const relative = String(entry['path']);
        const path = join(root, relative);
        const { fileId, bytes } = await source.readBytes(
          actor,
          id,
          relative,
          Number(entry['version'])
        );
        if (fileId !== entry['id']) throw conflict();
        await directory(dirname(path));
        const file = await open(path, 'wx', 0o600);
        try {
          const stat = await file.stat();
          staged.set(path, {
            device: stat.dev,
            inode: stat.ino,
            digest: String(entry['content_digest']),
            size: bytes.length
          });
          await file.writeFile(bytes);
          await file.sync();
        } finally {
          await file.close();
        }
      }
    },
    async validate() {
      await workspace.validate();
      for (const path of folders.keys()) await directory(path);
      for (const path of staged.keys()) await verify(path);
      await workspace.validate();
    },
    async publish(tx: StorageTransaction, version: number) {
      // Recheck the live tree under the binding transaction before retiring any bytes.
      if (JSON.stringify(await manifest(tx)) !== JSON.stringify(snapshot)) throw conflict();
      if (snapshot.files.length) {
        await tx.query(
          'INSERT INTO local_coding_roots(id,project_id) VALUES(?,?) ON CONFLICT(id) DO NOTHING',
          [id, id]
        );
        await tx.query(
          `INSERT INTO local_code_files(id,project_id,path,digest,version,lifecycle,updated_at)
            SELECT id,project_id,path,content_digest,?,'alive',updated_at FROM project_files
            WHERE tenant_id=? AND project_id=? AND deleted_at IS NULL`,
          [version, ...params]
        );
        await tx.query(
          'DELETE FROM project_files WHERE tenant_id=? AND project_id=? AND deleted_at IS NULL',
          params
        );
      }
      if (snapshot.directories.length)
        await tx.query(
          'DELETE FROM project_directories WHERE tenant_id=? AND project_id=? AND deleted_at IS NULL',
          params
        );
      return () => {
        committed = true;
      };
    },
    async discard() {
      if (committed) return;
      for (const path of staged.keys())
        await verify(path)
          .then(() => unlink(path))
          .catch(() => {});
      for (const path of [...folders.keys()].reverse())
        await directory(path)
          .then(() => rmdir(path))
          .catch(() => {});
      await workspace.discard();
    }
  };
}
