import { existsSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { SqlNotificationStore } from '@keeco/plugins/notifications';
import { postgresEngine } from '@keeco/storage';
import { residentAgentStore } from '../apps/api/src/resident-agent-store.js';
import { accountWorld, accountCookie } from './helpers/account-world.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

it.skipIf(!existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'))(
  'enforces the notification installation switch on the real Web root and both URL families',
  async () => {
    const world = await accountWorld(cleanup, 'notification_application');
    const register = async (email: string) => {
      const response = await world.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email, password: 'isolated-notification-password-123' }
      });
      expect(response.statusCode, response.body).toBe(201);
      const cookie = accountCookie(response);
      const session = await world.accounts.resolve(
        decodeURIComponent(cookie.split('=').slice(1).join('='))
      );
      expect(session).toBeTruthy();
      const accountId = session!.authentication.accountId;
      const owner = (
        await world.pool.query<{ id: string; tenant_id: string }>(
          'SELECT u.id,u.tenant_id FROM identity_accounts a JOIN identity_users u ON u.id=a.owner_user_id WHERE a.id=$1',
          [accountId]
        )
      ).rows[0]!;
      return { cookie, accountId, owner };
    };
    const first = await register('first-notification@example.test');
    const second = await register('second-notification@example.test');
    const owner = {
      tenantId: first.owner.tenant_id,
      userId: first.owner.id,
      ownerId: first.accountId
    };
    const residents = residentAgentStore(postgresEngine(world.pool));
    for (const url of [
      '/api/v1/me',
      '/api/center/v1/me',
      '/api/self/v1/profile',
      '/api/self/v1/agent-center/agents/mine'
    ]) {
      const response = await world.app.inject({ url, headers: { cookie: first.cookie } });
      expect(response.statusCode, response.body).toBe(200);
    }
    expect(await residents.get(owner, 'keeco.kee')).toBeNull();
    const inbox = await world.app.inject({
      url: '/api/v1/notifications',
      headers: { cookie: first.cookie }
    });
    expect(inbox.statusCode, inbox.body).toBe(200);
    const listed = await world.app.inject({
      url: '/api/v1/standard-plugins/installations',
      headers: { cookie: first.cookie }
    });
    expect(listed.statusCode, listed.body).toBe(200);
    const native = listed
      .json()
      .find(
        (row: { revision: { packageKey: string } }) =>
          row.revision.packageKey === '@keeco/plugins/notifications'
      );
    expect(native.installation.owner).toEqual({ kind: 'account', id: first.accountId });
    const store = new SqlNotificationStore(postgresEngine(world.pool));
    const notification = await store.create({
      tenantId: first.owner.tenant_id,
      userId: first.owner.id,
      title: 'Original private notification',
      body: 'PRIVATE_NOTIFICATION_BODY',
      level: 'info',
      actionLabel: '',
      actionRoute: ''
    });
    const switchInstallation = async (operation: 'enable' | 'disable', version: number) => {
      const response = await world.app.inject({
        method: 'POST',
        url: `/api/v1/standard-plugins/installations/${native.installation.id}/${operation}`,
        headers: { cookie: first.cookie },
        payload: { expectedControlVersion: version }
      });
      expect(response.statusCode, response.body).toBe(200);
      return response.json().controlVersion;
    };
    const disabledVersion = await switchInstallation('disable', native.installation.controlVersion);
    const get = (url: string, cookie = first.cookie) =>
      world.app.inject({ url, headers: { cookie } });
    const post = (url: string, cookie = first.cookie) =>
      world.app.inject({
        method: 'POST',
        url,
        headers: { cookie, origin: 'http://localhost' },
        payload: {}
      });
    const search = () =>
      world.app.inject({
        method: 'POST',
        url: '/api/v1/search/query',
        headers: { cookie: first.cookie },
        payload: { query: 'PRIVATE_NOTIFICATION_BODY', category: 'other' }
      });
    const hidden = await search();
    expect(hidden.statusCode).toBe(200);
    expect(hidden.body).not.toContain(notification.id);
    expect(hidden.body).not.toContain('PRIVATE_NOTIFICATION_BODY');
    for (const url of ['/api/v1/notifications', '/api/self/v1/notifications']) {
      expect((await world.app.inject({ url })).statusCode).toBe(401);
      const foreign = await get(url, second.cookie);
      expect(foreign.body).not.toContain(notification.id);
      const denied = await get(url);
      expect.soft(denied.statusCode, denied.body).toBe(503);
      expect.soft(denied.body).not.toContain('PRIVATE_NOTIFICATION_BODY');
    }
    for (const url of [
      `/api/v1/notifications/${notification.id}/read`,
      `/api/self/v1/notifications/read/update?id=${notification.id}`
    ]) {
      expect((await post(url, second.cookie)).statusCode).toBe(404);
      const denied = await post(url);
      expect.soft(denied.statusCode, denied.body).toBe(503);
    }
    expect
      .soft((await store.list(first.owner.tenant_id, first.owner.id, 10)).data[0]!.readAt)
      .toBeNull();
    await switchInstallation('enable', disabledVersion);
    expect((await search()).json().items).toContainEqual(
      expect.objectContaining({ id: notification.id })
    );
    const restored = await get('/api/v1/notifications');
    expect(restored.statusCode, restored.body).toBe(200);
    expect(restored.json().data).toEqual([
      expect.objectContaining({ id: notification.id, body: 'PRIVATE_NOTIFICATION_BODY' })
    ]);
  },
  60_000
);
