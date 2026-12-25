import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('does not mount the retired meeting-agenda API on a personal-local host', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-agenda-project-'));
  const key = randomBytes(32);
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    host = await startPersonalLocal(
      configSchema.parse({
        identity: {
          mode: 'local-default',
          localOrigin: 'http://127.0.0.1',
          cookieName: 'isolated_agenda_project'
        },
        personal: { dataRoot: join(root, 'data') },
        artifacts: { directory: join(root, 'attachments') },
        logging: { level: 'silent' }
      }),
      {
        userTerminalHome: join(root, 'home'),
        hostKey: {
          id: 'isolated-agenda-key',
          state: async () => 'available' as const,
          current: async () => ({ keyId: 'isolated-agenda-key', key }),
          historical: async () => null,
          close: async () => {}
        }
      }
    );
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated-agenda' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_agenda_project=${boot.token}`
    };
    for (const url of ['/api/v1/meeting-agenda', '/api/v1/meeting-agenda/project'])
      expect((await host.app.inject({ url, headers })).statusCode).toBe(404);
    expect(
      (
        await host.app.inject({
          method: 'POST',
          url: '/api/v1/meeting-agenda',
          headers,
          payload: { action: 'open-project' }
        })
      ).statusCode
    ).toBe(404);
    expect(host.runtime.context.get('peerConnections')).toBeUndefined();
    expect(host.runtime.context.get('feishuConnection')).toBeUndefined();
  } finally {
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
});
