import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { DeviceTrustStore, newSessionToken } from '@keeco/identity';
import { postgresEngine } from '@keeco/storage';
import { PluginUnavailableError } from '../apps/api/src/plugin-errors.js';
import { WebPluginAdmission } from '../apps/api/src/web-plugin-admission.js';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';

it('creates a project session once on a three-connection host and refuses a revoked device', async () => {
  const world = await cloudCredentialWorld({ maxConnections: 3 });
  try {
    const registration = await world.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'peer-project@example.test', password: 'Isolated-peer-project-2026' }
    });
    expect(registration.statusCode, registration.body).toBe(201);
    const cookie = world.cookieOf(registration);
    const headers = { cookie, host: 'localhost', origin: 'http://localhost' };
    const project = await world.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers,
      payload: { name: 'Peer project', commandKey: newEntityId() }
    });
    expect(project.statusCode, project.body).toBe(200);
    const devices = new DeviceTrustStore(postgresEngine(world.pool, { detached: true }));
    const invitation = await devices.createPairingInvitation({
      token: decodeURIComponent(cookie.split('=').slice(1).join('=')),
      purpose: 'device-connect'
    });
    const deviceKey = newSessionToken();
    const paired = await devices.consumePairingInvitation({
      code: invitation.code,
      deviceKey,
      metadata: { ip: null, userAgent: 'paired-project' }
    });
    const payload = {
      accountId: registration.json().accountId,
      sourceDeviceId: paired.deviceId,
      deviceId: (await world.app.inject('/api/v1/connection-instance')).json().instanceId,
      pairingId: invitation.invitationId,
      projectId: project.json().project.id,
      commandKey: newEntityId()
    };
    const create = () =>
      world.app.inject({
        method: 'POST',
        url: '/api/v1/device-resources/sessions-create',
        headers: { authorization: 'Bearer ' + deviceKey },
        payload
      });
    const links = 'SELECT session_id FROM project_sessions WHERE project_id=$1';
    let rejectedId: string | undefined;
    const check = WebPluginAdmission.prototype.check;
    const unavailable = vi
      .spyOn(WebPluginAdmission.prototype, 'check')
      .mockImplementation(async function (this: WebPluginAdmission, db, use, lock) {
        await check.call(this, db, use, lock);
        if (lock && use.binding.packageKey === '@keeco/plugins/sessions') {
          rejectedId = (await db.query(links, [payload.projectId])).rows[0]?.session_id;
          throw new PluginUnavailableError();
        }
      });
    try {
      const rejected = await create();
      expect(rejected.statusCode, rejected.body).toBe(503);
      expect(rejectedId).toBeTruthy();
      expect((await world.pool.query(links, [payload.projectId])).rows).toEqual([]);
      expect(
        (await world.pool.query('SELECT id FROM sessions WHERE id=$1', [rejectedId])).rows
      ).toEqual([]);
    } finally {
      unavailable.mockRestore();
    }
    const [created, replay] = await Promise.all([create(), create()]);
    expect(created.statusCode, created.body).toBe(200);
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json()).toEqual(created.json());
    expect((await create()).json()).toEqual(created.json());
    expect((await world.pool.query(links, [payload.projectId])).rows).toEqual([
      { session_id: created.json().sessionId }
    ]);
    const revoke = await world.app.inject({
      method: 'POST',
      url: `/api/v1/account/device-access/${paired.deviceId}/revoke`,
      headers
    });
    expect(revoke.statusCode, revoke.body).toBe(200);
    expect((await create()).statusCode).toBe(401);
  } finally {
    await world.close();
  }
}, 120000);
