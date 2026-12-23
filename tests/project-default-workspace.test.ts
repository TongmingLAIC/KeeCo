import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteProjects, openSqliteSessionStore } from '@keeco/plugins/sessions';
import { SqliteProjectFiles } from '@keeco/session';
import { LocalProjectFolders } from '@keeco/plugins/projects';
import { LocalCodeFiles } from '../packages/plugins/dist/modules/project-files/local-files.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

const input = (name: string) => ({ name, description: '', commandKey: newEntityId() });

async function world() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-default-project-')));
  const data = join(root, '.keeco');
  const workspace = join(data, 'workspaces');
  const chosen = join(root, 'chosen');
  await mkdir(data);
  await mkdir(chosen);
  const db = await SqliteDatabase.open(join(data, 'test.db'));
  const owner = await ensureTestLocalOwner(db);
  const actor = { tenantId: owner.tenantId, userId: owner.userId };
  await openSqliteSessionStore(db);
  const projects = await openSqliteProjects(db);
  const legacy = await SqliteProjectFiles.open(db);
  let selected = chosen;
  const folders = new LocalProjectFolders(
    projects,
    data,
    async () => selected,
    undefined,
    undefined,
    async () => ({ root: workspace, source: 'data-root-fallback', thresholdBytes: 1 })
  );
  const files = new LocalCodeFiles(db, folders);
  await files.initialize();
  const denied = new Set<string>();
  folders.attachApplicationGuard({
    async withPermissions(_actor, permissions, run) {
      if (permissions.some((permission) => denied.has(permission))) throw new Error('denied');
      return run();
    }
  });
  return {
    db,
    actor,
    projects,
    legacy,
    folders,
    files,
    workspace,
    chosen,
    denied,
    select: (path: string) => {
      selected = path;
    },
    close: async () => {
      files.dispose();
      folders.dispose();
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

it('creates a private default workspace once, leaving the picker restricted and respecting existing folders', async () => {
  const w = await world();
  try {
    const { actor, projects, folders, workspace, files } = w;
    const selected = await folders.choose(actor);
    const explicit = await folders.create(actor, input('自选'), selected!.token);
    const empty = await projects.create(actor, input('空项目'));
    expect(await folders.enableDefaultWorkspaces(actor)).toBe(0);
    expect((await projects.get(actor, explicit.id)).localFolder?.path).toBe(w.chosen);
    expect((await projects.get(actor, empty.id)).localFolder?.path).toBe(join(workspace, '空项目'));
    await mkdir(join(workspace, '照片'), { recursive: true });
    const request = input('照片');
    const project = await projects.create(actor, request);
    const path = project.localFolder!.path;
    expect(path.startsWith(join(workspace, '照片-'))).toBe(true);
    expect((await projects.create(actor, request)).id).toEqual(project.id);
    expect(await readdir(workspace)).toHaveLength(3);
    await writeFile(join(path, 'note.txt'), 'hello');
    const current = await files.readBytes(actor, project.id, 'note.txt');
    expect(current.bytes.toString()).toBe('hello');
    await files.write(actor, project.id, {
      path: 'note.txt',
      expectedVersion: current.file.version,
      content: 'saved'
    });
    expect(await readFile(join(path, 'note.txt'), 'utf8')).toBe('saved');
    w.select(path);
    await expect(folders.choose(actor)).rejects.toMatchObject({ code: 'project_denied' });
    w.denied.add('projects.create');
    await expect(projects.create(actor, input('forbidden'))).rejects.toThrow('denied');
    expect(await readdir(workspace)).toHaveLength(3);
  } finally {
    await w.close();
  }
});

it('moves live legacy files and directories under their original IDs, preserving the stale write barrier', async () => {
  const w = await world();
  try {
    const { actor, projects, folders, legacy, files } = w;
    const { id } = await projects.create(actor, input('资料'));
    const path = '图片/版本.png';
    const content = Buffer.from([0, 1, 2, 3, 255]);
    await legacy.store(actor, id, { path, content, expectedVersion: 0 });
    await legacy.createDirectory(actor, id, { path: '空目录' });
    const original = await legacy.readBytes(actor, id, path);
    expect(await folders.enableDefaultWorkspaces(actor)).toBe(0);
    const folder = (await projects.get(actor, id)).localFolder!.path;
    expect(await readFile(join(folder, path))).toEqual(content);
    expect(await readdir(join(folder, '空目录'))).toHaveLength(0);
    expect(
      (await w.db.query('SELECT id FROM project_files WHERE project_id=?', [id])).rows
    ).toHaveLength(0);
    expect(await files.sourcePath(actor, id, original.fileId)).toBe(path);
    expect((await files.readBytes(actor, id, path)).file.version).toBeGreaterThan(
      original.file.version
    );
    await writeFile(join(folder, path), 'updated');
    expect((await files.readBytes(actor, id, path)).bytes.toString()).toBe('updated');
  } finally {
    await w.close();
  }
});

it('refuses to restore a replacement directory at the former default path', async () => {
  const w = await world();
  try {
    const { actor, folders, projects } = w;
    await folders.enableDefaultWorkspaces(actor);
    const project = await projects.create(actor, input('目录身份'));
    const original = project.localFolder!.path;
    const choice = await folders.choose(actor);
    const bound = await folders.update(actor, project.id, project.revision, choice!.token);
    await rename(original, original + '-old');
    await mkdir(original);
    await expect(folders.update(actor, project.id, bound.revision, null)).rejects.toMatchObject({
      code: 'project_unavailable'
    });
    expect((await projects.get(actor, project.id)).localFolder?.path).toBe(w.chosen);
    expect(await readdir(original)).toEqual([]);
  } finally {
    await w.close();
  }
});

it('leaves the original project intact on denied migration or redirected fallback storage', async () => {
  const w = await world();
  try {
    const { actor, projects, folders, legacy } = w;
    const { id, revision } = await projects.create(actor, input('资料'));
    await legacy.store(actor, id, {
      path: 'note.txt',
      content: Buffer.from('original'),
      expectedVersion: 0
    });
    w.denied.add('projects.files.write');
    expect(await folders.enableDefaultWorkspaces(actor)).toBe(1);
    w.denied.clear();
    await symlink(w.chosen, w.workspace, 'junction');
    await expect(folders.createWorkspaceForProject(actor, id, revision)).rejects.toMatchObject({
      code: 'project_unavailable'
    });
    expect((await projects.get(actor, id)).localFolder).toBeUndefined();
    expect((await legacy.readBytes(actor, id, 'note.txt')).bytes.toString()).toBe('original');
    expect(await readdir(w.chosen)).toHaveLength(0);
  } finally {
    await w.close();
  }
});

it.each(['disk', 'legacy'])('rolls back if the %s file changes before binding', async (source) => {
  const w = await world();
  try {
    const { actor, projects, folders, legacy } = w;
    const { id } = await projects.create(actor, input('竞态'));
    const path = '资料/正文.txt';
    const { version } = await legacy.store(actor, id, {
      path,
      content: Buffer.from('old'),
      expectedVersion: 0
    });
    const bind = projects.setLocalFolder.bind(projects);
    vi.spyOn(projects, 'setLocalFolder').mockImplementationOnce(async (...args) => {
      if (source === 'disk') await writeFile(join(args[3]!.path, path), 'edit');
      else
        await legacy.store(actor, id, {
          path,
          content: Buffer.from('new'),
          expectedVersion: version
        });
      return bind(...args);
    });
    expect(await folders.enableDefaultWorkspaces(actor)).toBe(1);
    expect((await projects.get(actor, id)).localFolder).toBeUndefined();
    expect((await legacy.readBytes(actor, id, path)).bytes.toString()).toBe(
      source === 'disk' ? 'old' : 'new'
    );
    if (source === 'disk')
      expect(await readFile(join(w.workspace, '竞态', path), 'utf8')).toBe('edit');
    else expect(await readdir(w.workspace)).toEqual([]);
  } finally {
    await w.close();
  }
});

it.each(['landed', 'unknown'])(
  'keeps the only copy of the files when the outcome of the commit is %s',
  async (outcome) => {
    const w = await world();
    try {
      const { actor, projects, folders, legacy } = w;
      const { id } = await projects.create(actor, input('资料'));
      await legacy.store(actor, id, {
        path: 'note.txt',
        content: Buffer.from('original'),
        expectedVersion: 0
      });
      const bind = projects.setLocalFolder.bind(projects);
      const transact = projects.engine.transact.bind(projects.engine);
      const query = projects.engine.query.bind(projects.engine);
      vi.spyOn(projects, 'setLocalFolder').mockImplementationOnce((...args) => {
        vi.spyOn(projects.engine, 'transact').mockImplementationOnce(async (work) => {
          await transact(work);
          if (outcome === 'unknown')
            vi.spyOn(projects.engine, 'query').mockImplementation((sql, ...rest) =>
              sql.startsWith('SELECT revision,local_path')
                ? Promise.reject(new Error('sqlite_open_failed'))
                : query(sql, ...rest)
            );
          throw new Error('sqlite_request_deadline');
        });
        return bind(...args);
      });
      expect(await folders.enableDefaultWorkspaces(actor)).toBe(outcome === 'landed' ? 0 : 1);
      const folder = (await projects.get(actor, id)).localFolder!.path;
      expect(await readFile(join(folder, 'note.txt'), 'utf8')).toBe('original');
    } finally {
      await w.close();
    }
  }
);

it('keeps the folder of a project whose creation landed after its deadline', async () => {
  const w = await world();
  try {
    const { actor, projects, folders, workspace } = w;
    await folders.enableDefaultWorkspaces(actor);
    const transact = projects.engine.transact.bind(projects.engine);
    vi.spyOn(projects.engine, 'transact').mockImplementationOnce(async (work) => {
      await transact(work);
      throw new Error('sqlite_request_deadline');
    });
    const project = await projects.create(actor, input('新项目'));
    expect(project.localFolder?.path).toBe(join(workspace, '新项目'));
    expect(await readdir(workspace)).toEqual(['新项目']);
  } finally {
    await w.close();
  }
});
