import { setHostPluginEnabled } from './helpers/host-plugin.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { NotificationService } from '@keeco/plugins/notifications';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { openSqliteNotificationStore } from './helpers/local-stores.js';

it.each(['desktop', 'mobile'] as const)(
  'loads notifications from a Bundle on %s and guards real notification routes with the new installation',
  async (hostProfile) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-notifications-plugin-'));
    const key = randomBytes(32);
    const config = configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_notifications'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    });
    const options = {
      hostProfile,
      admissionRuns: true,
      userTerminalHome: join(root, 'home'),
      hostKey: {
        id: 'isolated',
        state: async () => 'available' as const,
        current: async () => ({ keyId: 'isolated', key }),
        historical: async () => null,
        close: async () => {}
      }
    };
    let host = await startPersonalLocal(config, options);
    try {
      const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
      const headers = {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: `isolated_notifications=${boot.token}`
      };
      const get = (url: string) => host.app.inject({ url, headers });
      const post = (url: string, payload = {}) =>
        host.app.inject({ method: 'POST', url, headers, payload });
      const detail = (await get('/api/v1/standard-plugins/installations'))
        .json()
        .find(
          (row: { revision: { packageKey: string } }) =>
            row.revision.packageKey === '@keeco/plugins/notifications'
        );
      const permissionPath = `/api/v1/plugins/installations/${detail.installation.id}/permissions`;
      const response = await get(permissionPath);
      expect(response.statusCode, response.body).toBe(200);
      expect(
        response
          .json()
          .capabilities.map((c: { id: string }) => c.id)
          .sort()
      ).toEqual(['notifications.markRead', 'notifications.read']);
      await expect.poll(async () => (await get('/api/v1/notifications')).statusCode).toBe(200);
      const db = host.runtime.context.sqliteDatabase;
      await get('/api/v1/notifications');
      await get('/api/self/v1/notifications');
      const seed = new NotificationService(await openSqliteNotificationStore(db));
      const notification = await seed.create({
        tenantId: boot.owner.tenantId,
        userId: boot.owner.userId,
        sourceKey: 'retained-event',
        title: 'private title',
        body: 'private body',
        level: 'info',
        actionLabel: 'open',
        actionRoute: '/notifications'
      });
      await expect(
        host.runtime.context.notifications.create({
          tenantId: boot.owner.tenantId,
          userId: boot.owner.userId,
          title: 'forbidden raw',
          body: '',
          level: 'info',
          actionLabel: '',
          actionRoute: ''
        })
      ).rejects.toThrow();
      await expect(
        host.runtime.context.notifications.list(boot.owner.tenantId, boot.owner.userId, 20)
      ).rejects.toThrow();
      await expect(
        host.runtime.context.notifications.markRead(
          boot.owner.tenantId,
          boot.owner.userId,
          notification.id
        )
      ).rejects.toThrow();
      const installed = detail.installation;
      expect(installed.owner).toEqual({ kind: 'local-owner', id: boot.owner.ownerId });
      expect(installed.observedState).toBe('active');
      const forged = await post('/api/v1/standard-plugins/installations', {
        packageId: detail.revision.packageId,
        idempotencyKey: 'forged-host',
        owner: { kind: 'local-owner', id: boot.owner.deviceId }
      });
      expect(forged.statusCode).toBe(400);
      const legacy = await post(`${permissionPath}/mode`, {
        capability: 'notifications.read',
        mode: 'deny'
      });
      expect(legacy.statusCode).toBe(410);
      expect((await get('/api/v1/notifications')).statusCode).toBe(200);
      const marked = await post(`/api/v1/notifications/${notification.id}/read`);
      expect(marked.statusCode, marked.body).toBe(200);
      expect(Object.keys(marked.json()).sort()).toEqual(['id', 'readAt', 'updatedAt']);
      const repeated = await post(`/api/self/v1/notifications/read/update?id=${notification.id}`);
      expect(repeated.json().readAt).toBe(marked.json().readAt);
      expect(Object.keys(repeated.json()).sort()).toEqual(['id', 'readAt', 'updatedAt']);
      await setHostPluginEnabled(host, installed.id, false);
      expect((await get('/api/self/v1/notifications')).statusCode).toBe(409);
      await host.close();
      host = await startPersonalLocal(config, options);
      expect((await get('/api/v1/notifications')).statusCode).toBe(409);
      await setHostPluginEnabled(host, installed.id, true);
      const reopened = await get('/api/v1/notifications');
      expect(reopened.statusCode).toBe(200);
      expect(reopened.json().data).toEqual([
        expect.objectContaining({
          id: notification.id,
          body: 'private body',
          readAt: marked.json().readAt
        })
      ]);
      const current = (await get(`/api/v1/standard-plugins/installations/${installed.id}`)).json()
        .installation;
      const disabled = await post(
        `/api/v1/standard-plugins/installations/${installed.id}/disable`,
        {
          expectedControlVersion: current.controlVersion
        }
      );
      expect(disabled.statusCode, disabled.body).toBe(200);
      expect(disabled.json().observedState).toBe('installed_disabled');
      expect((await get('/api/v1/notifications')).statusCode).toBe(409);
      await host.close();
      host = await startPersonalLocal(config, options);
      expect((await get('/api/v1/notifications')).statusCode).toBe(409);
      const persisted = (await get(`/api/v1/standard-plugins/installations/${installed.id}`)).json()
        .installation;
      expect(persisted.desiredState).toBe('disabled');
      const enabled = await post(`/api/v1/standard-plugins/installations/${installed.id}/enable`, {
        expectedControlVersion: persisted.controlVersion
      });
      expect(enabled.statusCode, enabled.body).toBe(200);
      expect(enabled.json().observedState).toBe('active');
      expect((await get('/api/v1/notifications')).statusCode).toBe(200);
      expect((await get('/api/v1/notifications')).json().data[0].id).toBe(notification.id);
    } finally {
      await host.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);
