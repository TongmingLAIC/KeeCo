import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { httpAppDescription } from './fixtures/retired-http-application.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('does not seed the retired HTTP application in either local catalog', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-http-store-root-'));
  const key = randomBytes(32);
  const config = configSchema.parse({
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_http_store'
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
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated', key }),
        historical: async () => null,
        close: async () => {}
      }
    });
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_http_store=${boot.token}`
    };
    const get = (url: string) => host!.app.inject({ url, headers });
    const owner = { kind: 'local-owner' as const, id: boot.owner.ownerId };
    const definition = httpAppDescription();
    const catalog = host.runtime.context.pluginResources;
    expect(
      await catalog.catalog.findSource(
        owner,
        definition.sourceIdentity,
        definition.sourceKey,
        definition.revision
      )
    ).toBeNull();
    const applications = await get('/api/v1/applications');
    expect(applications.statusCode).toBe(404);
    expect((await get('/api/v1/standard-plugins/packages')).statusCode).toBe(200);
    expect((await get('/api/v1/standard-plugins/package-archive')).statusCode).toBe(404);
  } finally {
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
});
