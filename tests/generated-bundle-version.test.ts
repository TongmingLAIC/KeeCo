import { expect, it, vi } from 'vitest';
import type { StandardPluginService } from '@keeco/plugin-platform';
import type { GeneratedBundleInput } from '@keeco/plugin-platform/composition/portable';
import type { PluginBrowserHost } from '../apps/api/src/plugin-browser-host.js';
import { installGeneratedBundle } from '../apps/api/src/generated-bundle.js';

it('rejects changed native bytes at an existing version before touching the active installation', async () => {
  const importPackage = vi.fn();
  const upgrade = vi.fn();
  const bindOrigin = vi.fn();
  const listInstallations = vi.fn();
  const service = {
    listRevisions: async () => [
      { packageKey: 'issue-flow', originalVersion: '0.1.0', digest: 'old' },
      { packageKey: 'issue-flow', originalVersion: '0.1.1', digest: 'newer' }
    ],
    importPackage,
    upgrade,
    listInstallations
  } as unknown as StandardPluginService;
  const input = {
    actor: {},
    supply: {
      packageKey: 'issue-flow',
      originalVersion: '0.1.0',
      digest: 'changed',
      components: [{ kind: 'bundle-host' }]
    },
    assertCurrent: async () => {},
    producer: 'klein',
    receipt: 'receipt',
    origin: 'https://issues.example'
  } as GeneratedBundleInput;
  await expect(
    installGeneratedBundle(service, { bindOrigin } as unknown as PluginBrowserHost, input)
  ).resolves.toMatchObject({ status: 'version_conflict', nextVersion: '0.1.2' });
  expect(importPackage).not.toHaveBeenCalled();
  expect(listInstallations).not.toHaveBeenCalled();
  expect(upgrade).not.toHaveBeenCalled();
  expect(bindOrigin).not.toHaveBeenCalled();
});
