import fs from 'node:fs';
import { mkdtemp, mkdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { LocalProjectChanges } from '@keeco/plugins/project-files';
import { ProjectError } from '@keeco/plugins/sessions';
import { newEntityId } from '@keeco/ids';

it('observes real nested file operations without following directory symlinks and closes on revocation', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-watch-')));
  const directory = join(root, 'project'),
    outside = join(root, 'outside');
  await mkdir(directory);
  await mkdir(outside);
  await mkdir(join(directory, 'src'));
  await mkdir(join(directory, '.git'));
  await symlink(outside, join(directory, 'linked'));
  const actor = { tenantId: newEntityId(), userId: newEntityId() },
    projectId = newEntityId();
  let allowed = true;
  const validate = async () => {
    if (!allowed) throw new Error('revoked');
  };
  const changes = new LocalProjectChanges({
    access: async (who, id) => {
      expect(who).toEqual(actor);
      expect(id).toBe(projectId);
      await validate();
      return { path: directory, revision: 1, validate };
    }
  });
  const observe = () => changes.observe(actor, projectId);
  try {
    await expect.poll(async () => (await observe()).state).toBe('watching');
    let revision = (await observe()).revision;
    const changed = async () => {
      await expect
        .poll(async () => (await observe()).revision, { timeout: 5000 })
        .not.toBe(revision);
      revision = (await observe()).revision;
    };
    await writeFile(join(directory, 'src', 'hello.ts'), 'first');
    await changed();
    await writeFile(join(directory, 'src', 'hello.ts'), 'second');
    await changed();
    await rename(join(directory, 'src', 'hello.ts'), join(directory, 'src', 'renamed.ts'));
    await changed();
    // Let the atomic rename/write settle before testing a separate deletion.
    await new Promise((done) => setTimeout(done, 400));
    revision = (await observe()).revision;
    await rm(join(directory, 'src', 'renamed.ts'));
    await changed();
    // Observe a quiet interval: an external symlink target must produce no invalidation.
    await new Promise((done) => setTimeout(done, 400));
    revision = (await observe()).revision;
    await writeFile(join(outside, 'private.ts'), 'not in the selected root');
    await new Promise((done) => setTimeout(done, 400));
    expect((await observe()).revision).toBe(revision);
    // Git status may briefly lock its index; that must not create a refresh loop.
    await writeFile(join(directory, '.git', 'index.lock'), 'lock');
    await new Promise((done) => setTimeout(done, 400));
    expect((await observe()).revision).toBe(revision);
    await rm(join(directory, '.git', 'index.lock'));
    await writeFile(join(directory, '.git', 'index'), 'changed index');
    await changed();
    allowed = false;
    await expect(observe()).rejects.toThrow('revoked');
    allowed = true;
    expect((await observe()).revision).not.toBe(revision);
    await changes.dispose();
    await expect(observe()).rejects.toThrow('停用');
  } finally {
    await changes.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it('does not publish observations if directory authority changes while the read is in flight', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-watch-access-')));
  const changes = new LocalProjectChanges({
    access: async () => ({
      path: root,
      revision: 1,
      validate: async () => {
        throw new Error('directory replaced');
      }
    })
  });
  try {
    await expect(
      changes.observe({ tenantId: newEntityId(), userId: newEntityId() }, newEntityId())
    ).rejects.toThrow('directory replaced');
  } finally {
    await changes.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it('retires the watcher if the validated root disappears or becomes a directory symlink', async () => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'keeco-watch-root-')));
  const root = join(parent, 'project');
  const moved = join(parent, 'moved');
  const validate = vi.fn(async () => {});
  const changes = new LocalProjectChanges({
    access: async () => ({ path: root, revision: 1, validate })
  });
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const projectId = newEntityId();
  const observe = () => changes.observe(actor, projectId);
  try {
    await mkdir(root);
    for (const replacement of ['missing', 'symlink']) {
      await expect.poll(async () => (await observe()).state).toBe('watching');
      const epoch = (await observe()).revision!.split(':')[0];
      validate.mockImplementationOnce(async () => {
        await rename(root, moved);
        if (replacement === 'symlink') await symlink(moved, root);
      });
      const failed = observe();
      await expect(failed).rejects.toBeInstanceOf(ProjectError);
      await expect(failed).rejects.toMatchObject({ code: 'project_unavailable' });
      if (replacement === 'symlink') await rm(root);
      await rename(moved, root);
      expect((await observe()).revision!.split(':')[0]).not.toBe(epoch);
    }
  } finally {
    await changes.dispose();
    await rm(parent, { recursive: true, force: true });
  }
});

it('retires oversized trees through the ordinary unavailable path', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-watch-limit-')));
  const changes = new LocalProjectChanges(
    {
      access: async () => ({
        path: root,
        revision: 1,
        validate: async () => {}
      })
    },
    { entries: 4 }
  );
  try {
    const actor = { tenantId: newEntityId(), userId: newEntityId() };
    const projectId = newEntityId();
    for (const name of ['one.txt', 'two.txt', 'three.txt', 'four.txt', 'five.txt'])
      await writeFile(join(root, name), 'content');
    await expect
      .poll(async () => (await changes.observe(actor, projectId)).state)
      .toBe('unavailable');
    expect((await changes.observe(actor, projectId)).revision).toBeNull();
  } finally {
    await changes.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it.each([undefined, 4])(
  'falls back when a file watcher emits EMFILE (entry limit %s)',
  async (entries) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-watch-emfile-')));
    const nativeWatch = fs.watch;
    const watch = vi.spyOn(fs, 'watch').mockImplementation((...args) => {
      const watcher = Reflect.apply(nativeWatch, fs, args) as fs.FSWatcher;
      queueMicrotask(() =>
        watcher.emit('error', Object.assign(new Error('too many files'), { code: 'EMFILE' }))
      );
      return watcher;
    });
    syncBuiltinESMExports();
    const changes = new LocalProjectChanges(
      { access: async () => ({ path: root, revision: 1, validate: async () => {} }) },
      entries === undefined ? undefined : { entries }
    );
    try {
      const actor = { tenantId: newEntityId(), userId: newEntityId() };
      const projectId = newEntityId();
      await expect
        .poll(() => changes.observe(actor, projectId))
        .toEqual({
          state: 'unavailable',
          revision: null
        });
      expect(watch).toHaveBeenCalledTimes(1);
    } finally {
      await changes.dispose();
      watch.mockRestore();
      syncBuiltinESMExports();
      await rm(root, { recursive: true, force: true });
    }
  }
);

it('keeps the replacement watcher when an older directory validation fails', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-watch-rebind-')));
  const first = join(root, 'first');
  const second = join(root, 'second');
  await mkdir(first);
  await mkdir(second);
  const validating = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let selected = first;
  const changes = new LocalProjectChanges({
    access: async () => ({
      path: selected,
      revision: 1,
      validate:
        selected === first
          ? async () => {
              validating.resolve();
              await finish.promise;
              throw new Error('old directory');
            }
          : async () => {}
    })
  });
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const projectId = newEntityId();
  const observe = () => changes.observe(actor, projectId);
  try {
    const failure = expect(observe()).rejects.toThrow('old directory');
    await validating.promise;
    selected = second;
    await expect.poll(async () => (await observe()).state).toBe('watching');
    const replacement = await observe();
    finish.resolve();
    await failure;
    expect(await observe()).toEqual(replacement);
  } finally {
    finish.resolve();
    await changes.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
