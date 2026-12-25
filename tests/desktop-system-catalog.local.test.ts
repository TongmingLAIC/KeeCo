import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { hostOperatingSystem } from '@keeco/plugins/composition';
import { desktopSystemBundles } from '../apps/api/src/desktop-system-factories.generated.js';
import { setHostPluginEnabled } from './helpers/host-plugin.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('offers and installs only supported desktop plugins and retains controls when support changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-system-catalog-'));
  const key = randomBytes(32);
  let share = false;
  let terminal = true;
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    host = await startPersonalLocal(
      configSchema.parse({
        identity: {
          mode: 'local-default',
          localOrigin: 'http://127.0.0.1',
          cookieName: 'isolated_catalog'
        },
        personal: { dataRoot: join(root, 'data') },
        artifacts: { directory: join(root, 'attachments') },
        logging: { level: 'silent' }
      }),
      {
        hostProfile: 'desktop',
        admissionRuns: true,
        userTerminalHome: join(root, 'home'),
        hostKey: {
          id: 'isolated',
          state: async () => 'available',
          current: async () => ({ keyId: 'isolated', key }),
          historical: async () => null,
          userTerminalsAvailable: async () => terminal,
          systemAudioAvailable: async () => false,
          chooseProjectDirectory: async () => null,
          managedFileActions: async () => (share ? ['open', 'share'] : ['open']),
          deliverManagedFile: async () => {
            throw new Error('unexpected delivery');
          },
          close: async () => {}
        }
      }
    );
    const { app } = host;
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: 'isolated_catalog=' + boot.token
    };
    const base = '/api/v1/standard-plugins';
    const catalog = async () => {
      const result = await app.inject({ url: base + '/packages', headers });
      expect(result.statusCode, result.body).toBe(200);
      const { builtins, packages } = result.json();
      return {
        keys: builtins.map((offer: { key: string }) => offer.key) as string[],
        packages: packages as { packageKey: string; hostRequirement?: string }[]
      };
    };
    const install = (name: string) =>
      app.inject({
        method: 'POST',
        url: base + '/builtins/' + name + '/install',
        headers,
        payload: {}
      });
    const platform = hostOperatingSystem(process.platform);
    const first = await catalog();
    expect(first.keys).toContain('meeting');
    expect(first.keys).not.toContain('calendar');
    const expected =
      platform === 'linux'
        ? ['linux-files']
        : [platform + '-files', platform + '-search', platform + '-terminal'];
    for (const [name, profile] of Object.entries(desktopSystemBundles)) {
      if (profile !== 'desktop') continue;
      expect(first.keys.includes(name), name).toBe(expected.includes(name));
      if (!expected.includes(name)) expect((await install(name)).statusCode, name).toBe(404);
    }
    terminal = false;
    share = true;
    const name = platform + '-share';
    const packageKey = '@keeco/plugins/' + name;
    expect((await catalog()).keys).toContain(name);
    expect((await install(platform + '-terminal')).statusCode).toBe(404);
    const installed = await install(name);
    expect(installed.statusCode, installed.body).toBe(200);
    const { id } = installed.json();
    await setHostPluginEnabled(host, id, true);
    share = false;
    const unavailable = await catalog();
    expect(unavailable.keys).not.toContain(name);
    expect(unavailable.packages).toContainEqual(
      expect.objectContaining({
        packageKey,
        hostRequirement: 'desktop-host'
      })
    );
    expect((await install(name)).statusCode).toBe(404);
    const disabled = await setHostPluginEnabled(host, id, false);
    expect(disabled.observedState).toBe('installed_disabled');
    share = true;
    expect((await catalog()).keys).toContain(name);
    const owner = (await host.owners.current())!;
    const actor = {
      tenantId: owner.tenantId,
      subjectId: owner.userId,
      subjectKind: 'user' as const
    };
    const service = host.pluginPlatform!.service;
    await service.revoke(actor, id, disabled.controlVersion, 'Removed by local owner');
    share = false;
    expect((await catalog()).packages.some((pkg) => pkg.packageKey === packageKey)).toBe(false);
    expect((await service.inspect(actor, id)).installation.observedState).toBe('tombstoned');
  } finally {
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120000);
