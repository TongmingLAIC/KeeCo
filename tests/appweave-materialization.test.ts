import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { readHostBundle } from '@keeco/plugins/composition';
import { newEntityId } from '@keeco/ids';
import { toBundlePackageSupply } from '@keeco/imports';
import type { StandardResourceContext } from '@keeco/plugin-platform';
import { AppWeaveHost } from '@keeco/plugins/appweave/host/generated-plugins';
import type { PluginBrowserHost } from '../apps/api/src/plugin-browser-host.js';
import { collectedSkillFiles } from './helpers/appweave-skill-fixture.js';

it('restores the trusted generated wrapper and detects a changed cached skill', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-appweave-materialization-'));
  try {
    const source = await collectedSkillFiles(join(root, 'source'), 'https://example.test');
    const digest = toBundlePackageSupply(source).digest;
    const context = {
      revisionDigest: digest,
      installationId: newEntityId()
    } as StandardResourceContext;
    const bundle = await readHostBundle('appweave');
    // Every restart materializes the sealed producer again before it restores anything.
    const load = async () => {
      const host = new AppWeaveHost({
        installGenerated: async () => {
          throw Error('a restore never installs');
        },
        directory: root,
        evidenceDirectory: join(root, 'evidence'),
        browser: {} as PluginBrowserHost
      });
      await host.initialize(bundle);
      return host;
    };
    const files = source.map(({ path, content }) => ({ path, bytes: content }));
    for (const host of [await load(), await load()])
      expect(await host.services(context, 'sample', files)).toMatchObject([
        { name: 'appweave-isolated-operations' }
      ]);
    await writeFile(
      join(root, 'packages', digest.slice(7), 'skills/sample-site/src/index.ts'),
      'changed'
    );
    await expect(load().then((host) => host.services(context, 'sample', files))).rejects.toThrow(
      'appweave_package_materialization_changed'
    );
    const changed = files.map((file) =>
      file.path === 'index.mjs' ? { ...file, bytes: new TextEncoder().encode('changed') } : file
    );
    await expect(load().then((host) => host.services(context, 'sample', changed))).rejects.toThrow(
      'appweave_runtime_not_trusted'
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
