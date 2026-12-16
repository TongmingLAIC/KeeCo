import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { hostPluginAuthority, hostPluginBinding } from './helpers/host-plugin.js';

it('controls six native Bundles independently, rejects stale contributions and preserves shared Session storage', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-native-bundles-'));
  const key = randomBytes(32);
  const start = () =>
    startPersonalLocal(
      configSchema.parse({
        identity: {
          mode: 'local-default',
          localOrigin: 'http://127.0.0.1',
          cookieName: 'isolated_bundles'
        },
        personal: { dataRoot: join(root, 'data') },
        artifacts: { directory: join(root, 'attachments') },
        logging: { level: 'silent' }
      }),
      {
        admissionRuns: true,
        userTerminalHome: join(root, 'home'),
        hostKey: {
          id: 'isolated',
          state: async () => 'available',
          current: async () => ({ keyId: 'isolated', key }),
          historical: async () => null,
          close: async () => {}
        }
      }
    );
  let host = await start();
  try {
    const owner = (await host.owners.current())!;
    const actor = {
      tenantId: owner.tenantId,
      subjectId: owner.userId,
      subjectKind: 'user' as const
    };
    let boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const get = (url: string) =>
      host.app.inject({
        url,
        headers: {
          host: '127.0.0.1',
          origin: 'http://127.0.0.1',
          cookie: `isolated_bundles=${boot.token}`
        }
      });
    const shared = host.runtime.context.personalLocalSessions;
    expect(host.runtime.context.get('whiteboard')).toBeUndefined();
    const firstRead = await get('/api/v1/whiteboards');
    expect(firstRead.statusCode, firstRead.body).toBe(200);
    const board = await host.runtime.context.whiteboard.create(
      { ownerId: owner.ownerId, source: 'human' },
      'Persistent board'
    );
    // Data's exposure cannot own the installation service for other plugins.
    const data = await hostPluginBinding(host, 'data');
    await host.pluginPlatform!.service.disable(actor, data.installationId, data.controlVersion);
    const beforeRestart = new Map<string, Awaited<ReturnType<typeof hostPluginBinding>>>();
    for (const [name, url] of [
      ['directory', '/api/v1/personal-contacts'],
      ['whiteboard', '/api/v1/whiteboards'],
      ['meeting', '/api/v1/meetings'],
      ['agenda', '/api/v1/meeting-agenda'],
      ['sessions', '/api/v1/sessions'],
      ['projects', '/api/v1/projects']
    ]) {
      const result = await get(url!);
      expect(result.statusCode, `${name}: ${result.body}`).toBe(200);
      const binding = await hostPluginBinding(host, name!);
      const authority = hostPluginAuthority(host, name!);
      const stopped = await host.pluginPlatform!.service.disable(
        actor,
        binding.installationId,
        binding.controlVersion
      );
      expect(stopped.observedState).toBe('installed_disabled');
      expect(host.runtime.context.personalLocalSessions).toBe(shared);
      const denied = await get(url!);
      expect([409, 503], `${name}: ${denied.statusCode} ${denied.body}`).toContain(
        denied.statusCode
      );
      await expect(authority.assert(actor, binding)).rejects.toThrow();
      await host.pluginPlatform!.service.enable(
        actor,
        binding.installationId,
        stopped.controlVersion
      );
      const active = await hostPluginBinding(host, name!);
      expect(active.resourceId).not.toBe(binding.resourceId);
      await expect(authority.assert(actor, binding)).rejects.toThrow();
      expect((await get(url!)).statusCode).toBe(200);
      beforeRestart.set(name!, active);
    }
    expect(
      (
        await host.runtime.context.whiteboard.read(
          { ownerId: owner.ownerId, source: 'human' },
          board.id
        )
      ).title
    ).toBe('Persistent board');
    await host.close();
    host = await start();
    boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    for (const [name, before] of beforeRestart) {
      const active = await hostPluginBinding(host, name);
      expect(active.installationId).toBe(before.installationId);
      expect(active.resourceId).toBe(before.resourceId);
    }
    expect((await get('/api/v1/whiteboards')).body).toContain('Persistent board');
    expect(
      (await host.pluginPlatform!.service.inspect(actor, data.installationId)).installation
        .observedState
    ).toBe('installed_disabled');
  } finally {
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
});
