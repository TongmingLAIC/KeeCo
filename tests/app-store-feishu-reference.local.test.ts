import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { hostPluginBinding } from './helpers/host-plugin.js';

it('keeps Feishu source records private and does not expose the retired calendar reference API', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-feishu-store-root-'));
  const key = randomBytes(32);
  const config = configSchema.parse({
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_feishu_reference'
    },
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    logging: { level: 'silent' }
  });
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    host = await startPersonalLocal(config, {
      admissionRuns: true,
      userTerminalHome: join(root, 'home'),
      hostKey: {
        id: 'isolated',
        state: async () => 'available' as const,
        current: async () => ({ keyId: 'isolated', key }),
        historical: async () => null,
        close: async () => {}
      }
    });
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_feishu_reference=${boot.token}`
    };
    const get = (url: string) => host!.app.inject({ url, headers });
    const catalog = await get('/api/v1/plugin-resources/items?category=external-app');
    expect(catalog.statusCode, catalog.body).toBe(200);
    expect(catalog.json().some((entry: { brandKey?: string }) => entry.brandKey === 'feishu')).toBe(
      false
    );
    expect(host.runtime.context.get('feishuConnection')).toBeUndefined();
    expect((await get('/api/v1/connectors/feishu')).statusCode).toBe(200);

    const { item } = await host.runtime.context.pluginResources.feishuSource!.ensure({
      kind: 'local-owner',
      id: boot.owner.ownerId
    });
    const installationId = (await hostPluginBinding(host, 'feishu')).installationId;
    expect((await get(`/api/v1/plugin-resources/items/${item.id}`)).statusCode).toBe(404);
    expect(
      (
        await get(
          `/api/v1/plugins/installations/${installationId}/feishu-calendar/items/${item.id}`
        )
      ).statusCode
    ).toBe(404);
    expect(
      (
        await get(
          `/api/v1/plugins/installations/${randomBytes(16).toString('hex')}/feishu-calendar/items/${item.id}`
        )
      ).statusCode
    ).toBe(404);
  } finally {
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
});
