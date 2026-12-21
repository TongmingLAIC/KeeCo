import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import type { DesktopFileDelivery } from '@keeco/contracts';
import { hostOperatingSystem } from '@keeco/plugins/composition';
import { setHostPluginEnabled, stopHostPlugin } from './helpers/host-plugin.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('admits each desktop file operation independently and retains redacted receipts across restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-file-plugins-'));
  const key = randomBytes(32);
  const calls: DesktopFileDelivery[] = [];
  let disconnect = false;
  let sharing = true;
  let beforeConfirmation: (() => Promise<void>) | undefined;
  const start = () =>
    startPersonalLocal(
      configSchema.parse({
        identity: {
          mode: 'local-default',
          localOrigin: 'http://127.0.0.1',
          cookieName: 'isolated_files'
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
          managedFileActions: async () =>
            sharing ? ['open', 'reveal', 'share', 'export'] : ['open', 'reveal', 'export'],
          deliverManagedFile: async (request, authorize) => {
            if (request.action === 'export') return { status: 'cancelled' };
            await beforeConfirmation?.();
            return authorize(async () => {
              calls.push(request);
              if (disconnect) throw new Error('local failure');
              return { status: request.action === 'reveal' ? 'revealed' : 'opened' };
            });
          },
          close: async () => {}
        }
      }
    );
  let host = await start();
  try {
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: 'isolated_files=' + boot.token
    };
    const get = (url: string) => host.app.inject({ url, headers });
    const post = (url: string, payload: Record<string, unknown>) =>
      host.app.inject({ method: 'POST', url, headers, payload });
    const platform = hostOperatingSystem(process.platform);
    const list = await get('/api/v1/files');
    expect(list.json().nativeDelivery, list.body).toEqual({
      platform,
      actions: ['open', 'reveal', 'share', 'export']
    });
    const name = 'private-source.md';
    const created = await post('/api/v1/files/operations', {
      action: 'create-file',
      parentId: null,
      name
    });
    expect(created.statusCode, created.body).toBe(200);
    const id = created.json().id;
    const invoke = (body: Record<string, unknown>) =>
      post('/api/v1/files/open-native', { id, kind: 'document', ...body });
    const history = () => get('/api/v1/files/native-history?kind=document&id=' + id);
    expect((await invoke({ action: 'share', parts: ['other.md'] })).statusCode).toBe(400);
    const reveal = await invoke({ reveal: true });
    expect(reveal.statusCode, reveal.body).toBe(200);
    expect(reveal.json()).toMatchObject({ result: 'revealed', callId: expect.any(String) });
    expect(calls).toEqual([{ action: 'reveal', parts: [name] }]);
    const share = await invoke({ action: 'share' });
    expect(share.statusCode, share.body).toBe(200);
    expect(share.json().result).toBe('opened');
    const records = await history();
    expect(records.statusCode, records.body).toBe(200);
    expect(records.body).not.toContain(name);
    expect(records.json().items).toEqual([
      expect.objectContaining({
        callId: share.json().callId,
        installationId: expect.any(String),
        permission: 'files.read',
        status: 'opened',
        operation: 'file.share',
        packageKey: '@keeco/plugins/' + platform + '-share'
      }),
      expect.objectContaining({
        callId: reveal.json().callId,
        status: 'revealed',
        operation: 'file.reveal',
        packageKey: '@keeco/plugins/' + platform + '-files'
      })
    ]);
    beforeConfirmation = async () => {
      await stopHostPlugin(host, platform + '-share');
    };
    const during = await invoke({ action: 'share' });
    expect(during.statusCode, during.body).toBe(503);
    beforeConfirmation = undefined;
    expect((await get('/api/v1/files')).json().nativeDelivery.actions).toEqual([
      'open',
      'reveal',
      'export'
    ]);
    const stopped = await invoke({ action: 'share' });
    expect(stopped.statusCode, stopped.body).toBe(503);
    expect(calls).toHaveLength(2);
    expect((await invoke({ action: 'export' })).json().result).toBe('cancelled');
    disconnect = true;
    expect((await invoke({ reveal: false })).statusCode).toBe(409);
    expect(calls).toHaveLength(3);
    await host.close();
    host = await start();
    const after = await history();
    expect(after.json().items.map((r: { status: string }) => r.status)).toEqual([
      'unknown',
      'cancelled',
      'denied',
      'denied',
      'opened',
      'revealed'
    ]);
    expect((await invoke({ action: 'share' })).statusCode).toBe(503);
    expect(calls).toHaveLength(3);
    await setHostPluginEnabled(host, records.json().items[0].installationId, true);
    expect((await get('/api/v1/files')).json().nativeDelivery.actions).toContain('share');
    sharing = false;
    disconnect = false;
    await host.close();
    host = await start();
    expect((await get('/api/v1/files')).json().nativeDelivery.actions).not.toContain('share');
    expect((await invoke({ action: 'share' })).statusCode).toBe(409);
    expect((await invoke({ reveal: true })).statusCode).toBe(200);
    expect(calls).toHaveLength(4);
  } finally {
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120000);
