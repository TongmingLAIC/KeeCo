import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { pgSessionStore } from '@keeco/session';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';
import { createIsolatedPeerHost } from './helpers/peer-host.js';

it('groups two connected cloud accounts and keeps their device authority isolated', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-peer-clouds-'));
  const clouds: Awaited<ReturnType<typeof cloudCredentialWorld>>[] = [];
  const local = await createIsolatedPeerHost(root, 'phone-source');
  try {
    const views: {
      deviceId: string;
      pairingId: string;
      grantId: string;
      authorizedDeviceId: string;
      sessionId: string;
      cookie: string;
      origin: string;
    }[] = [];
    for (let i = 0; i < 2; i++) {
      const cloud = await cloudCredentialWorld();
      clouds.push(cloud);
      const origin = await cloud.app.listen({ host: '127.0.0.1', port: 0 });
      const registered = await cloud.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          email: 'same-cloud-name@example.test',
          password: 'Isolated-peer-cloud-password-123'
        }
      });
      expect(registered.statusCode, registered.body).toBe(201);
      const cookie = cloud.cookieOf(registered),
        accountId = registered.json().accountId;
      const headers = { cookie, host: new URL(origin).host, origin };
      const invite = await cloud.app.inject({
        method: 'POST',
        url: '/api/v1/account/device-access',
        headers
      });
      expect(invite.statusCode, invite.body).toBe(200);
      const connected = await local.post('/api/v1/account/connection/connect', {
        authorizationCode: invite.json().authorizationCode,
        confirmAccountId: accountId
      });
      expect(connected.statusCode, connected.body).toBe(200);
      const link = (
        await local.runtime.runtime.context.sqliteDatabase.query(
          'SELECT * FROM identity_account_connections WHERE remote_account_id=?',
          [accountId]
        )
      ).rows[0]!;
      const member = (
        await cloud.pool.query(
          'SELECT u.id,u.tenant_id FROM identity_accounts a JOIN identity_users u ON u.id=a.owner_user_id WHERE a.id=$1',
          [accountId]
        )
      ).rows[0];
      const session = await pgSessionStore(cloud.pool).createSession({
        sessionId: newEntityId(),
        tenantId: member.tenant_id,
        workspaceId: 'default',
        ownerType: 'human',
        ownerId: member.id,
        title: 'Same session name',
        now: new Date()
      });
      views.push({
        deviceId: String(link.instance_id),
        pairingId: invite.json().invitationId,
        grantId: invite.json().invitationId,
        authorizedDeviceId: String(link.device_id),
        sessionId: session.id,
        cookie,
        origin
      });
    }
    const groups = (
      await local.command<{
        groups: {
          deviceId: string;
          state: string;
          sessions: { id: string; pairingId: string }[];
        }[];
      }>('sessions-list')
    ).groups;
    expect(groups).toHaveLength(2);
    expect(new Set(groups.map((group) => group.deviceId)).size).toBe(2);
    expect(
      groups.every((group) => group.state === 'available' && group.sessions.length === 1)
    ).toBe(true);
    for (const view of views) {
      expect(groups.find((group) => group.deviceId === view.deviceId)?.sessions[0]).toMatchObject({
        id: view.sessionId,
        pairingId: view.pairingId
      });
      const response = await local.command<{ status: number; body: { session: { id: string } } }>(
        'sessions-request',
        {
          version: 1,
          targetDeviceId: view.deviceId,
          pairingId: view.pairingId,
          grantId: view.grantId,
          sessionId: view.sessionId,
          method: 'GET',
          path: `/api/v1/sessions/${view.sessionId}`,
          query: {}
        }
      );
      expect(response.status).toBe(200);
      expect(response.body.session.id).toBe(view.sessionId);
    }
    const first = views[0]!,
      second = views[1]!;
    const crossed = await local.post('/api/v1/connectors/devices/lan/sessions-request', {
      version: 1,
      targetDeviceId: second.deviceId,
      pairingId: first.pairingId,
      grantId: first.grantId,
      sessionId: first.sessionId,
      method: 'GET',
      path: `/api/v1/sessions/${first.sessionId}`,
      query: {}
    });
    expect(crossed.statusCode).toBe(403);
    expect(JSON.stringify(crossed.json())).not.toContain(first.sessionId);
    expect(
      (
        await local.runtime.runtime.context.sqliteDatabase.query(
          'SELECT id FROM sessions WHERE id IN (?,?)',
          views.map((view) => view.sessionId)
        )
      ).rows
    ).toHaveLength(0);
    await clouds[0]!.app.inject({
      method: 'POST',
      url: `/api/v1/account/device-access/${first.authorizedDeviceId}/revoke`,
      headers: { cookie: first.cookie, origin: first.origin, host: new URL(first.origin).host }
    });
    const after = (
      await local.command<{ groups: { deviceId: string; sessions: unknown[] }[] }>('sessions-list')
    ).groups;
    expect(after.find((group) => group.deviceId === first.deviceId)?.sessions).toHaveLength(0);
    expect(after.find((group) => group.deviceId === second.deviceId)?.sessions).toHaveLength(1);
  } finally {
    await local.close();
    for (const cloud of clouds.reverse()) await cloud.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120000);
