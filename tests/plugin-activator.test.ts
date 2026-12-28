import { Context, type Plugin } from '@keeco/cordis';
import { expect, it } from 'vitest';
import type { PluginInstallationRecord, PluginPackageRecord } from '@keeco/plugin-platform';
import { CordisPluginActivator } from '../apps/api/src/plugin-activator.js';

it('refuses to report an unresolved Cordis dependency as an active installation', async () => {
  const root = new Context();
  const plugin: Plugin.Object = {
    inject: ['monitor'],
    apply() {
      throw new Error('missing dependency must prevent apply');
    }
  };
  const digest = `sha256:${'a'.repeat(64)}`;
  const activator = new CordisPluginActivator(root, {
    [`first-party/example@1.0.0#${digest}`]: plugin
  });
  const pkg = {
    sourceNamespace: 'first-party',
    packageKey: 'example',
    version: '1.0.0',
    digest
  } as PluginPackageRecord;
  await expect(activator.activate(pkg, {} as PluginInstallationRecord)).rejects.toThrow(
    '未达到激活状态'
  );
  expect(root.registry.size).toBe(0);
});

it('refuses a package record whose digest differs from the compiled trusted registration', async () => {
  const root = new Context();
  let applied = false;
  const plugin: Plugin.Object = {
    apply() {
      applied = true;
    }
  };
  const compiledDigest = `sha256:${'a'.repeat(64)}`;
  const activator = new CordisPluginActivator(root, {
    [`first-party/example@1.0.0#${compiledDigest}`]: plugin
  });
  const pkg = {
    sourceNamespace: 'first-party',
    packageKey: 'example',
    version: '1.0.0',
    digest: `sha256:${'b'.repeat(64)}`
  } as PluginPackageRecord;
  await expect(activator.activate(pkg, {} as PluginInstallationRecord)).rejects.toThrow(
    'no trusted module registered'
  );
  expect(applied).toBe(false);
  expect(root.registry.size).toBe(0);
});
