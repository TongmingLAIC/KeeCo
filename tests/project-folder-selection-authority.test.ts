import { mkdtemp, mkdir, realpath, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import type { ProjectView } from '@keeco/contracts';
import { SqliteDatabase } from '@keeco/storage';
import { LocalProjectFolders } from '@keeco/plugins/projects';
import { openSqliteProjects, openSqliteSessionStore } from '@keeco/plugins/sessions';
import { registerProjectRoutes } from '../apps/api/src/projects.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

async function world() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-folder-selection-')));
  const repository = join(root, 'repository');
  const data = join(root, 'data');
  await mkdir(repository);
  await mkdir(data);
  const db = await SqliteDatabase.open(join(data, 'test.db'));
  const owner = await ensureTestLocalOwner(db);
  const actor = { tenantId: owner.tenantId, userId: owner.userId };
  await openSqliteSessionStore(db);
  const projects = await openSqliteProjects(db);
  const picked = deferred<string | null>();
  const entered = deferred<void>();
  const pick = vi.fn(async () => {
    entered.resolve();
    return picked.promise;
  });
  const folders = new LocalProjectFolders(projects, data, pick);
  const denied = new Set<string>();
  folders.attachApplicationGuard({
    async withPermissions(_actor, permissions, action) {
      expect(_actor).toEqual(actor);
      if (permissions.some((permission) => denied.has(permission)))
        throw new Error('project application denied');
      return action();
    }
  });
  return {
    root,
    owner,
    db,
    actor,
    projects,
    folders,
    repository,
    pick,
    picked,
    entered,
    denied,
    close: async () => {
      picked.resolve(null);
      folders.dispose();
      vi.restoreAllMocks();
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

it('checks the attached management permission before opening the host chooser', async () => {
  const w = await world();
  try {
    w.picked.resolve(w.repository);
    w.denied.add('projects.manage');
    await expect(w.folders.choose(w.actor)).rejects.toThrow('project application denied');
    expect(w.pick).not.toHaveBeenCalled();
    w.denied.clear();
    expect(await w.folders.choose(w.actor)).toMatchObject({ path: w.repository });
    expect((await w.projects.list(w.actor)).projects).toHaveLength(0);
  } finally {
    await w.close();
  }
});

it('creates and edits project grants only from distinct host selections or saved IDs', async () => {
  const w = await world();
  const app = Fastify();
  try {
    app.decorateRequest('localActor', null);
    app.addHook('preHandler', async (request) => {
      request.localActor = w.owner;
    });
    registerProjectRoutes(app, { projects: w.projects, localFolders: w.folders });
    const post = (url: string, payload: object, origin = 'http://localhost') =>
      app.inject({ method: 'POST', url, payload, headers: { host: 'localhost', origin } });
    const pick = async (path: string, auxiliary = false) => {
      w.pick.mockResolvedValueOnce(path);
      const response = await post(
        '/api/v1/projects/local-folder/choose',
        auxiliary ? { purpose: 'auxiliary' } : {}
      );
      expect(response.statusCode, response.body).toBe(200);
      return response.json<{ selection: { token: string } }>().selection.token;
    };
    const refs = join(w.root, 'references');
    const output = join(w.root, 'output');
    const child = join(refs, 'child');
    await mkdir(child, { recursive: true });
    await mkdir(output);
    const main = await pick(w.repository);
    const read = { selectionToken: await pick(refs, true), access: 'read' };
    const write = { selectionToken: await pick(output, true), access: 'write' };
    const nested = { selectionToken: await pick(child, true), access: 'read' };
    const body = { name: 'Files', commandKey: 'files', selectionToken: main };
    const create = (auxiliaryFolders: unknown[]) =>
      post('/api/v1/projects/local-folder/create', { ...body, auxiliaryFolders });
    expect((await create([{ path: refs, access: 'write' }])).statusCode).toBe(400);
    expect((await create([{ selectionToken: main, access: 'write' }])).statusCode).toBe(403);
    expect((await create([read, read])).statusCode).toBe(409);
    expect((await create([nested, read])).statusCode).toBe(409);
    expect((await w.projects.list(w.actor)).projects).toEqual([]);
    const [first, retry] = await Promise.all([create([read, write]), create([read, write])]);
    expect(first.statusCode, first.body).toBe(200);
    expect(retry.json()).toEqual(first.json());
    const { project } = first.json<{ project: ProjectView }>();
    const { id, revision, folderRevision } = project;
    const grants = project.auxiliaryFolders!;
    expect(grants).toEqual([
      { id: expect.any(String), path: refs, access: 'read' },
      { id: expect.any(String), path: output, access: 'write' }
    ]);
    const url = '/api/v1/projects/' + id;
    const change = (auxiliaryFolders: unknown[], expectedRevision = revision, origin?: string) =>
      post(url + '/auxiliary-folders', { expectedRevision, auxiliaryFolders }, origin);
    expect((await change([], revision, 'http://other.invalid')).statusCode).toBe(403);
    expect((await change([read])).statusCode).toBe(403);
    expect((await change([{ ...read, id: grants[0]!.id }])).statusCode).toBe(400);
    expect(
      (
        await post(url + '/local-folder', {
          expectedRevision: revision,
          selectionToken: await pick(child)
        })
      ).statusCode
    ).toBe(409);
    const directories = () => w.folders.projectDirectories(w.actor, id, folderRevision!);
    expect(await directories()).toEqual(grants);
    await expect(
      w.folders.projectDirectories(w.actor, id, folderRevision! + 1)
    ).rejects.toMatchObject({ code: 'project_unavailable' });
    const upgrade = { id: grants[0]!.id, access: 'write' };
    const changed = await change([upgrade]);
    expect(changed.statusCode, changed.body).toBe(200);
    expect((await change([])).statusCode).toBe(409);
    expect(await directories()).toEqual([{ ...upgrade, path: refs }]);
    await rename(refs, refs + '-moved');
    await mkdir(refs);
    expect(await directories()).toEqual([]);
    expect((await change([{ ...upgrade, access: 'read' }], revision + 1)).statusCode).toBe(200);
    expect((await change([upgrade], revision + 2)).statusCode).toBe(503);
    const fresh = { selectionToken: await pick(output, true), access: 'read' };
    expect((await change([fresh], revision + 2)).statusCode).toBe(200);
    expect((await change([fresh], revision + 3)).statusCode).toBe(403);
    expect((await change([upgrade], revision + 3)).statusCode).toBe(409);
    expect((await change([], revision + 3)).statusCode).toBe(200);
    expect(await directories()).toEqual([]);
  } finally {
    await app.close();
    await w.close();
  }
});

it('rejects a selection returned after management permission revocation and permits a fresh retry', async () => {
  const w = await world();
  const pending = w.folders.choose(w.actor);
  const result = pending.then(
    (value) => ({ value }),
    (error) => ({ error })
  );
  try {
    await w.entered.promise;
    w.denied.add('projects.manage');
    w.picked.resolve(w.repository);
    expect(await result).toMatchObject({ error: new Error('project application denied') });
    w.denied.clear();
    expect(await w.folders.choose(w.actor)).toMatchObject({ path: w.repository });
    expect(w.pick).toHaveBeenCalledTimes(2);
    expect((await w.projects.list(w.actor)).projects).toHaveLength(0);
  } finally {
    w.picked.resolve(null);
    await result;
    await w.close();
  }
});

it('rechecks the real owner after the host chooser returns', async () => {
  const w = await world();
  const result = w.folders.choose(w.actor).then(
    (value) => ({ value }),
    (error) => ({ error })
  );
  try {
    await w.entered.promise;
    await w.db.query("UPDATE identity_users SET status='disabled' WHERE id=?", [w.actor.userId]);
    w.picked.resolve(w.repository);
    expect(await result).toMatchObject({ error: { code: 'project_denied' } });
    await w.db.query("UPDATE identity_users SET status='active' WHERE id=?", [w.actor.userId]);
    expect(await w.folders.choose(w.actor)).toMatchObject({ path: w.repository });
  } finally {
    w.picked.resolve(null);
    await result;
    await w.close();
  }
});

it('does not open a host chooser when disposed during the initial owner lookup', async () => {
  const w = await world();
  try {
    w.picked.resolve(w.repository);
    const list = w.projects.list.bind(w.projects);
    vi.spyOn(w.projects, 'list').mockImplementationOnce(async (actor) => {
      const value = await list(actor);
      w.folders.dispose();
      return value;
    });
    await expect(w.folders.choose(w.actor)).rejects.toMatchObject({ code: 'project_unavailable' });
    expect(w.pick).not.toHaveBeenCalled();
  } finally {
    await w.close();
  }
});

it('keeps one chooser open and releases it after cancellation', async () => {
  const w = await world();
  const result = w.folders.choose(w.actor);
  try {
    await w.entered.promise;
    await expect(w.folders.choose(w.actor)).rejects.toMatchObject({ code: 'project_conflict' });
    expect(w.pick).toHaveBeenCalledTimes(1);
    w.picked.resolve(null);
    expect(await result).toBeNull();
    expect(await w.folders.choose(w.actor)).toBeNull();
    expect(w.pick).toHaveBeenCalledTimes(2);
  } finally {
    w.picked.resolve(null);
    await result;
    await w.close();
  }
});
