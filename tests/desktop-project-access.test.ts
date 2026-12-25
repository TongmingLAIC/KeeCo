import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { createLocalProjectFoldersPlugin } from '@keeco/plugins/projects';
import { openSqliteProjects, openSqliteSessionStore } from '@keeco/plugins/sessions';
import {
  DesktopProjectAccess,
  desktopProjectBindingSchema
} from '../apps/api/src/desktop-project-access.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

async function world() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-project-reference-')));
  const dataRoot = join(root, '.data');
  const chosen = join(root, 'chosen');
  await mkdir(dataRoot);
  await mkdir(chosen);
  const db = await SqliteDatabase.open(join(dataRoot, 'test.db'));
  const owner = await ensureTestLocalOwner(db);
  const actor = { tenantId: owner.tenantId, userId: owner.userId };
  await openSqliteSessionStore(db);
  const projects = await openSqliteProjects(db);
  const context = new Context();
  const fiber = context.plugin(
    createLocalProjectFoldersPlugin({
      db,
      projects,
      dataRoot,
      pick: async () => chosen,
      resolveWorkspaceRoot: async () => ({
        root: join(dataRoot, 'workspaces'),
        source: 'data-root-fallback',
        thresholdBytes: 1
      })
    })
  );
  await fiber;
  const folders = context.get('localProjectFolders')!;
  const denied = new Set<string>();
  folders.attachApplicationGuard({
    async withPermissions(_actor, permissions, run) {
      if (permissions.some((permission) => denied.has(permission))) throw new Error('denied');
      return run();
    }
  });
  await folders.enableDefaultWorkspaces(actor);
  const current = { ...actor, ownerId: owner.ownerId };
  const access = new DesktopProjectAccess(
    async () => current,
    () => context.get('localProjectFolders')
  );
  const input = { name: '资料', description: '', commandKey: newEntityId() };
  return {
    root,
    actor,
    current,
    access,
    projects,
    folders,
    chosen,
    input,
    denied,
    async close() {
      await fiber.dispose();
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

it('revalidates a live default project file across edits, permission changes and folder switches', async () => {
  const w = await world();
  try {
    const { actor, access, projects, folders, denied, input } = w;
    const project = await projects.create(actor, input);
    const root = project.localFolder!.path;
    const path = join(root, '照片.jpg');
    await writeFile(path, 'old');
    const binding = desktopProjectBindingSchema.parse(await access.resolve(actor, path));
    expect(binding).toMatchObject({ projectId: project.id, root, relativePath: '照片.jpg' });
    await writeFile(path, 'updated');
    await access.validate(actor, path, binding);
    expect(await readFile(path, 'utf8')).toBe('updated');
    denied.add('projects.files.read');
    await expect(access.resolve(actor, path)).rejects.toMatchObject({ statusCode: 403 });
    await expect(access.validate(actor, path, binding)).rejects.toMatchObject({ statusCode: 403 });
    expect(await access.resolve(actor, join(w.root, 'external.txt'))).toBeNull();
    denied.clear();
    const selection = await folders.choose(actor);
    const external = await folders.update(actor, project.id, project.revision, selection!.token);
    await expect(access.validate(actor, path, binding)).rejects.toMatchObject({ statusCode: 403 });
    await expect(access.resolve(actor, path)).rejects.toMatchObject({ statusCode: 403 });
    const restored = await folders.update(actor, project.id, external.revision, null);
    await expect(access.validate(actor, path, binding)).rejects.toMatchObject({ statusCode: 403 });
    const fresh = await access.resolve(actor, path);
    expect(fresh?.folderRevision).toBe(restored.folderRevision);
    await projects.update(actor, project.id, {
      name: project.name,
      description: '',
      lifecycle: 'archived',
      expectedRevision: restored.revision
    });
    await expect(access.resolve(actor, path)).rejects.toMatchObject({ statusCode: 403 });
    await expect(access.validate(actor, path, fresh!)).rejects.toMatchObject({ statusCode: 403 });
  } finally {
    await w.close();
  }
});

it('pins read-only auxiliary grants and refuses to reuse a removed grant for the same directory', async () => {
  const w = await world();
  try {
    const { actor, access, projects, folders, chosen, input } = w;
    const project = await projects.create(actor, input);
    const path = join(chosen, '文档.txt');
    await writeFile(path, 'read');
    const add = async (revision: number) =>
      folders.updateAuxiliaryFolders(actor, project.id, revision, [
        {
          selectionToken: (await folders.choose(actor, 'auxiliary'))!.token,
          access: 'read'
        }
      ]);
    const added = await add(project.revision);
    const binding = await access.resolve(actor, path);
    expect(binding?.auxiliaryId).toBe(added.auxiliaryFolders![0]!.id);
    await access.validate(actor, path, binding!);
    const removed = await folders.updateAuxiliaryFolders(actor, project.id, added.revision, []);
    await expect(access.validate(actor, path, binding!)).rejects.toMatchObject({ statusCode: 403 });
    await add(removed.revision);
    await expect(access.validate(actor, path, binding!)).rejects.toMatchObject({ statusCode: 403 });
    expect((await access.resolve(actor, path))?.auxiliaryId).not.toBe(binding?.auxiliaryId);
  } finally {
    await w.close();
  }
});

it('rejects protected files, links, a changed owner and replaced directories without matching a parent or a sibling', async () => {
  const w = await world();
  try {
    const { actor, access, folders, chosen, input, current } = w;
    const selected = await folders.choose(actor);
    await folders.create(actor, input, selected!.token);
    const path = join(chosen, 'file.txt');
    await writeFile(path, 'file');
    const binding = await access.resolve(actor, path);
    expect(binding?.root).toBe(chosen);
    expect(await access.resolve(actor, join(w.root, 'file.txt'))).toBeNull();
    expect(await access.resolve(actor, join(chosen + '-sibling', 'file.txt'))).toBeNull();
    await expect(access.resolve({ ...actor, userId: newEntityId() }, path)).rejects.toMatchObject({
      statusCode: 403
    });
    const other = join(chosen, 'other.txt');
    await writeFile(other, 'other');
    await expect(access.validate(actor, other, binding!)).rejects.toMatchObject({
      statusCode: 403
    });
    await writeFile(join(chosen, '.env'), 'secret');
    await expect(access.resolve(actor, join(chosen, '.env'))).rejects.toMatchObject({
      statusCode: 403
    });
    await symlink(
      w.root,
      join(chosen, 'redirect'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    await expect(
      access.resolve(actor, join(chosen, 'redirect', 'chosen', 'file.txt'))
    ).rejects.toMatchObject({ statusCode: 403 });
    await link(other, join(chosen, 'alias.txt'));
    await expect(access.resolve(actor, other)).rejects.toMatchObject({ statusCode: 403 });
    const ownerId = current.ownerId;
    current.ownerId = newEntityId();
    await expect(access.validate(actor, path, binding!)).rejects.toMatchObject({ statusCode: 403 });
    await expect(access.resolve(actor, path)).rejects.toMatchObject({ statusCode: 403 });
    current.ownerId = ownerId;
    await rename(chosen, chosen + '-old');
    await mkdir(chosen);
    await writeFile(path, 'file');
    await expect(access.resolve(actor, path)).rejects.toMatchObject({ statusCode: 403 });
    await expect(access.validate(actor, path, binding!)).rejects.toMatchObject({ statusCode: 403 });
  } finally {
    await w.close();
  }
});
