import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { LocalProjectFolders } from '@keeco/plugins/projects';
import { openSqliteProjects, openSqliteSessionStore } from '@keeco/plugins/sessions';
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
