import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, rm, writeFile, readFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reconcilePluginReleases } from '../reconcile-plugin-releases.mjs';

test('release reconciliation detects stale output and removes it without touching live staging or symlink targets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-releases-'));
  try {
    const releases = join(root, 'releases');
    await mkdir(releases);
    for (const name of ['current', 'retired', '.current-staging'])
      await mkdir(join(releases, name));
    const outside = join(root, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'keep'), 'retained');
    await symlink(outside, join(releases, 'retired-link'));
    await assert.rejects(
      reconcilePluginReleases(releases, ['current'], true),
      /Stale plugin releases/
    );
    assert.ok((await readdir(releases)).includes('retired'));
    await reconcilePluginReleases(releases, ['current']);
    assert.deepEqual((await readdir(releases)).sort(), ['.current-staging', 'current']);
    assert.equal(await readFile(join(outside, 'keep'), 'utf8'), 'retained');
    await reconcilePluginReleases(releases, ['current'], true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
