import { mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createIsolatedPeerHost } from './helpers/peer-host.js';
import { hostPluginBinding, setHostPluginEnabled } from './helpers/host-plugin.js';

it('closes existing LAN pairing entry points while stopped and preserves the original pair and grant for revocation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-device-link-cycle-'));
  const hosts: Awaited<ReturnType<typeof createIsolatedPeerHost>>[] = [];
  try {
    const a = await createIsolatedPeerHost(root, 'owner');
    hosts.push(a);
    const b = await createIsolatedPeerHost(root, 'peer');
    hosts.push(b);
    const install = await hostPluginBinding(a.runtime, 'starmap');
    const peerTools = () =>
      a.runtime.runtime.harness.capabilityCatalog
        .list()
        .map((tool) => tool.id)
        .filter((id) => id.startsWith('device.'));
    const activeTools = ['device.files.list', 'device.sync.import', 'device.handoff.receive'];
    expect(peerTools()).toEqual(expect.arrayContaining(activeTools));
    const enterpriseStatus = async () =>
      (await a.runtime.app.inject({ url: '/api/v1/account/connection', headers: a.headers }))
        .statusCode;
    expect(await enterpriseStatus()).toBe(200);
    const invite = await a.command<{ code: string }>('invite');
    const { pairingId } = await b.command<{ pairingId: string }>('join', { code: invite.code });
    await a.command('decide', { pairingId, approve: true });
    await b.command('sync', { pairingId });
    const resourceId = (await a.status()).device!.deviceId;
    const grant = await a.command<{ id: string }>('grant', {
      pairingId,
      resourceId,
      action: 'device.status.read',
      purpose: '设备状态',
      ttlSeconds: 3600
    });
    const endpoint = new URL((await a.status()).endpoint!);
    const probeListener = () =>
      new Promise<void>((resolve, reject) => {
        const socket = connect(Number(endpoint.port), endpoint.hostname);
        socket.once('connect', () => {
          socket.destroy();
          resolve();
        });
        socket.once('error', reject);
      });
    expect((await b.command<{ deviceId: string }>('inspect', { pairingId })).deviceId).toBe(
      resourceId
    );
    const pending = await a.command<{ code: string }>('invite');
    await setHostPluginEnabled(a.runtime, install.installationId, false);
    expect(peerTools()).toEqual([]);
    expect(await enterpriseStatus()).toBe(503);
    expect((await a.post('/api/v1/account/resources/catalog')).statusCode).toBe(503);
    expect((await a.post('/api/v1/connectors/devices/lan/invite')).statusCode).toBe(503);
    expect(
      (await a.post('/api/v1/connectors/devices/lan/join', { code: pending.code })).statusCode
    ).toBe(503);
    expect(
      (await b.post('/api/v1/connectors/devices/lan/join', { code: pending.code })).statusCode
    ).not.toBe(200);
    await expect(probeListener()).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    await setHostPluginEnabled(a.runtime, install.installationId, true);
    expect(peerTools()).toEqual(expect.arrayContaining(activeTools));
    expect((await b.command<{ deviceId: string }>('inspect', { pairingId })).deviceId).toBe(
      resourceId
    );
    await setHostPluginEnabled(a.runtime, install.installationId, false);
    // Startup must honor the persisted switch before exposing a listener or management route.
    await a.restart();
    expect(peerTools()).toEqual([]);
    await expect(probeListener()).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    expect(await enterpriseStatus()).toBe(503);
    expect((await a.post('/api/v1/connectors/devices/lan/invite')).statusCode).toBe(503);
    await setHostPluginEnabled(a.runtime, install.installationId, true);
    expect(peerTools()).toEqual(expect.arrayContaining(activeTools));
    expect(await enterpriseStatus()).toBe(200);
    const restored = await a.status();
    expect(restored.device?.deviceId).toBe(resourceId);
    expect(restored.pairs).toContainEqual(
      expect.objectContaining({
        id: pairingId,
        state: 'paired',
        grants: expect.arrayContaining([expect.objectContaining({ id: grant.id })])
      })
    );
    await a.command('revoke-grant', { pairingId, grantId: grant.id });
    expect(
      (await b.post('/api/v1/connectors/devices/lan/inspect', { pairingId })).json().error?.code
    ).toBe('peer_grant_unavailable');
    expect(
      (
        await a.runtime.runtime.context.sqliteDatabase.query(
          'SELECT revoked_at FROM identity_peer_grants WHERE id=?',
          [grant.id]
        )
      ).rows[0]?.revoked_at
    ).toBeTruthy();
    await a.command('revoke', { pairingId });
    expect((await a.status()).pairs.find((p) => p.id === pairingId)?.state).toBe('revoked');
  } finally {
    for (const host of hosts.reverse()) await host.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120000);
