import { expect, it } from 'vitest';
import { releasePluginDeclaration } from '@keeco/contracts';
import { readHostBundle, supportsHostPlatform } from '@keeco/plugins/composition/portable';
import { runtimeHostFamily } from '@keeco/plugins/composition';
import { Context } from '@keeco/cordis';
import { openComposition, mobileProfile } from '@keeco/plugins/composition/portable';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { openTrustedPluginRegistry } from '../apps/mobile/host/trusted-plugin-registry.js';
import { validateTrustedInitializePayload } from '../apps/mobile/src/trusted-abi.js';

it('rejects a native mobile OS identity outside the ABI vocabulary', () => {
  expect(validateTrustedInitializePayload({ facilities: { platform: 'desktop' } })).toEqual({
    ok: false,
    reason: 'native platform must be ios or android'
  });
});

it('offers system calendars only on hosts with a native calendar implementation', async () => {
  const bundle = await readHostBundle('calendar');
  expect(['macos', 'ios', 'android'].map((os) => supportsHostPlatform(bundle, os))).toEqual([
    true,
    true,
    true
  ]);
  expect(['windows', 'linux', 'web'].map((os) => supportsHostPlatform(bundle, os))).toEqual([
    false,
    false,
    false
  ]);
});

it('admits only manifest-declared mobile systems, independently of the mobile runtime entry', async () => {
  const device = await readHostBundle('computer');
  expect(releasePluginDeclaration(device.supply)).toMatchObject({ platforms: ['android'] });
  expect(supportsHostPlatform(device, 'android')).toBe(true);
  expect(supportsHostPlatform(device, 'ios')).toBe(false);
  expect(supportsHostPlatform(device, 'mobile')).toBe(false);
  const directory = await readHostBundle('directory');
  for (const platform of ['ios', 'android', 'mobile', 'win32', 'darwin', 'linux', 'web'])
    expect(supportsHostPlatform(directory, platform), platform).toBe(true);
  const unsupported = await readHostBundle('whiteboard');
  expect(supportsHostPlatform({ ...unsupported, platforms: ['mobile'] }, 'ios')).toBe(false);
  expect(supportsHostPlatform({ ...unsupported, platforms: ['mobile'] }, 'android')).toBe(false);
});

it('honors separate Windows and macOS declarations without bypassing the runtime family', async () => {
  const bundle = await readHostBundle('directory');
  const declaration = releasePluginDeclaration(bundle.supply)!;
  const components = bundle.supply.components.map((component) => ({
    ...component,
    descriptor: { ...component.descriptor, declaration: { ...declaration, platforms: ['macos'] } }
  }));
  const restricted = { ...bundle, supply: { ...bundle.supply, components } };
  expect(supportsHostPlatform(restricted, 'darwin')).toBe(true);
  expect(supportsHostPlatform(restricted, 'win32')).toBe(false);
  expect(supportsHostPlatform(restricted, 'ios')).toBe(false);
  expect(supportsHostPlatform({ ...restricted, platforms: ['web'] }, 'darwin')).toBe(false);
});

it('maps each host operating system to the runtime family an installed Bundle declares', () => {
  for (const platform of ['darwin', 'win32', 'linux'])
    expect(runtimeHostFamily(platform), platform).toBe('desktop');
  for (const platform of ['ios', 'android'])
    expect(runtimeHostFamily(platform), platform).toBe('mobile');
  expect(runtimeHostFamily('web')).toBe('web');
});

it('does not register or list Android-only or desktop-only plugins on iOS', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-platforms-'));
  const db = await SqliteDatabase.open(join(root, 'owner.sqlite'));
  const context = new Context();
  const composition = openComposition(context, mobileProfile);
  try {
    const owner = await ensureTestLocalOwner(db);
    const registry = await openTrustedPluginRegistry({
      platform: 'ios',
      driver: db,
      runs: await SqliteRunStore.open(db),
      permissions: { attachApplications() {} },
      resolve: async () => ({
        ...owner,
        accountLinks: [],
        scope: { userId: owner.userId, tenantId: owner.tenantId, status: 'active' }
      }),
      composition,
      context
    });
    const admission = await registry.register('computer', {
      destination: 'device',
      active: () => true,
      async probe() {}
    });
    expect(registry.supports('computer')).toBe(false);
    expect(registry.supports('directory')).toBe(true);
    expect(
      composition.snapshot().find((row) => row.id === 'keeco-device-execution')?.registered
    ).toBe(false);
    await expect(admission.current()).rejects.toThrow('plugin_host_unavailable');
    const result = (await registry.entries.get('plugin.packages.list')!({
      inventory: 'cordis'
    })) as {
      items: { package?: { key: string } }[];
    };
    expect(result.items.some((row) => row.package?.key === '@keeco/plugins/directory')).toBe(true);
    for (const key of ['computer', 'whiteboard', 'feishu'])
      expect(result.items.some((row) => row.package?.key === '@keeco/plugins/' + key)).toBe(false);
  } finally {
    await composition.dispose();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
