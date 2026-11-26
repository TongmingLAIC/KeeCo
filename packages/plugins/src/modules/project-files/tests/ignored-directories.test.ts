import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalProjectChanges } from '@keeco/plugins/project-files';

const actor = {
  tenantId: 'tenant-1',
  userId: 'user-1',
  ownerId: 'owner-1',
  deviceId: 'device-1'
};

describe('LocalProjectChanges ignored directories', () => {
  const roots: string[] = [];

  afterEach(async () => {
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });

  it('skips dot-prefixed cache trees while watching authored sources, build/, and .git/index', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-proj-ignore-')));
    roots.push(root);
    for (const dir of [
      'src',
      'apps/desktop/build',
      '.git',
      '.venv/lib',
      '.next/cache',
      '.cache/eslint',
      '.keeco/data',
      '.local/state',
      '.turbo/cache',
      '.pytest_cache/v'
    ])
      await mkdir(join(root, dir), { recursive: true });
    await writeFile(join(root, 'src/index.ts'), 'export const v = 1;\n');
    await writeFile(join(root, 'src/.cache'), 'cache-file-v1\n');
    await writeFile(join(root, 'apps/desktop/build/entitlements.mac.plist'), '<plist>v1</plist>\n');
    await writeFile(join(root, '.git/index'), 'idx1');

    const changes = new LocalProjectChanges({
      access: async () => ({ path: root, revision: 1, validate: async () => {} })
    });
    try {
      await expect
        .poll(async () => (await changes.observe(actor, 'proj-1')).state)
        .toBe('watching');
      await new Promise((r) => setTimeout(r, 400));
      const start = await changes.observe(actor, 'proj-1');

      // Mutations under ignored dot-prefixed cache/env directories must not bump revision.
      await Promise.all([
        writeFile(join(root, '.venv/lib/mod.py'), 'x = 1'),
        writeFile(join(root, '.next/cache/chunk.js'), 'x'),
        writeFile(join(root, '.cache/eslint/cache.json'), '{}'),
        writeFile(join(root, '.keeco/data/tmp.json'), '{}'),
        writeFile(join(root, '.local/state/log.txt'), 'hi'),
        writeFile(join(root, '.turbo/cache/hash'), 'abc'),
        writeFile(join(root, '.pytest_cache/v/cache'), '1')
      ]);
      await new Promise((r) => setTimeout(r, 400));
      const afterIgnored = await changes.observe(actor, 'proj-1');
      expect(afterIgnored.revision).toBe(start.revision);

      // Authored code, tracked build/ paths, and .git/index mutations remain observed.
      await writeFile(join(root, 'src/index.ts'), 'export const v = 2;\n');
      let updated = afterIgnored;
      for (let i = 0; i < 20; i += 1) {
        await new Promise((r) => setTimeout(r, 50));
        updated = await changes.observe(actor, 'proj-1');
        if (updated.revision !== afterIgnored.revision) break;
      }
      expect(updated.revision).not.toBe(afterIgnored.revision);

      await writeFile(
        join(root, 'apps/desktop/build/entitlements.mac.plist'),
        '<plist>v2</plist>\n'
      );
      let afterBuild = updated;
      for (let i = 0; i < 20; i += 1) {
        await new Promise((r) => setTimeout(r, 50));
        afterBuild = await changes.observe(actor, 'proj-1');
        if (afterBuild.revision !== updated.revision) break;
      }
      expect(afterBuild.revision).not.toBe(updated.revision);

      await writeFile(join(root, '.git/index'), 'idx2');
      let afterGit = afterBuild;
      for (let i = 0; i < 20; i += 1) {
        await new Promise((r) => setTimeout(r, 50));
        afterGit = await changes.observe(actor, 'proj-1');
        if (afterGit.revision !== afterBuild.revision) break;
      }
      expect(afterGit.revision).not.toBe(afterBuild.revision);

      // Regular files whose basename happens to match an ignored directory name stay observed.
      await writeFile(join(root, 'src/.cache'), 'cache-file-v2\n');
      let afterDotFile = afterGit;
      for (let i = 0; i < 20; i += 1) {
        await new Promise((r) => setTimeout(r, 50));
        afterDotFile = await changes.observe(actor, 'proj-1');
        if (afterDotFile.revision !== afterGit.revision) break;
      }
      expect(afterDotFile.revision).not.toBe(afterGit.revision);

      // Removing a regular file whose basename matches an ignored directory stays observed.
      await new Promise((r) => setTimeout(r, 400));
      const beforeDotUnlink = await changes.observe(actor, 'proj-1');
      await rm(join(root, 'src/.cache'));
      await expect
        .poll(async () => (await changes.observe(actor, 'proj-1')).revision, { timeout: 5000 })
        .not.toBe(beforeDotUnlink.revision);
    } finally {
      await changes.dispose();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'observes changes to a leaf symlink named .local',
    async () => {
      const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-proj-symlink-')));
      roots.push(root);
      await mkdir(join(root, 'src'));
      await mkdir(join(root, '.cache'));
      await writeFile(join(root, 'src/first'), '');
      await writeFile(join(root, 'src/second'), '');
      await symlink('first', join(root, 'src/.local'));
      // Put the replacement in an ignored directory so only the symlink change can
      // advance the watched revision.
      await symlink('second', join(root, '.cache/replacement'));

      const changes = new LocalProjectChanges({
        access: async () => ({ path: root, revision: 1, validate: async () => {} })
      });
      try {
        await vi.waitFor(async () => {
          expect((await changes.observe(actor, 'proj-1')).state).toBe('watching');
        });
        await new Promise((r) => setTimeout(r, 400));
        const before = await changes.observe(actor, 'proj-1');
        await rename(join(root, '.cache/replacement'), join(root, 'src/.local'));
        await vi.waitFor(async () => {
          expect((await changes.observe(actor, 'proj-1')).revision).not.toBe(before.revision);
        });
      } finally {
        await changes.dispose();
      }
    }
  );
});
