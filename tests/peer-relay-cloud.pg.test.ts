import { createServer } from 'node:http';
import { newEntityId } from '@keeco/ids';
import { delegationOrderDigest } from '@keeco/session';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { PeerWebRtc } from '@keeco/connections';
import { configSchema } from '@keeco/config';
import {
  PeerCredentialSchema,
  type PeerConnectionsStatus,
  type PeerGrantView
} from '@keeco/contracts';
import { startPersonalLocal } from '../apps/api/src/local-entry.js';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';

it('uses the full cloud upgrade and original device authorization for paired TLS, then retains LAN when cloud access is revoked', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-peer-cloud-'));
  const cloud = await cloudCredentialWorld();
  let modelCalls = 0;
  const model = createServer(async (req, res) => {
    for await (const _chunk of req) {
      /* Consume the isolated request before replying. */
    }
    modelCalls++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: 'relayed-task-result' }, finish_reason: null }] })}\n\n`
    );
    res.write(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`
    );
    res.end('data: [DONE]\n\n');
  });

  const hosts: Awaited<ReturnType<typeof startPersonalLocal>>[] = [];
  try {
    await new Promise<void>((done) => model.listen(0, '127.0.0.1', done));
    const origin = await cloud.app.listen({ host: '127.0.0.1', port: 0 });
    const instanceId = (await cloud.app.inject('/api/v1/connection-instance')).json()
      .instanceId as string;
    const open = async (label: string) => {
      const key = randomBytes(32);
      let network = true;
      const host = await startPersonalLocal(
        configSchema.parse({
          logging: { level: 'silent' },
          personal: { dataRoot: join(root, label, 'data') },
          artifacts: { directory: join(root, label, 'attachments') },
          identity: {
            mode: 'local-default',
            localOrigin: 'http://127.0.0.1',
            cookieName: 'isolated_relay_' + label
          }
        }),
        {
          admissionRuns: true,
          hostKey: {
            id: label,
            state: async () => 'available',
            current: async () => ({ keyId: label, key }),
            historical: async () => null,
            close: async () => {}
          },
          peerNetwork: {
            addresses: () =>
              network
                ? [
                    {
                      interfaceName: 'isolated',
                      address: '127.0.0.1',
                      family: 'IPv4',
                      cidr: '127.0.0.1/8',
                      internal: false,
                      discoveryAvailable: true
                    }
                  ]
                : []
          },
          peerAdvertisement: { start: async () => ({ close: async () => {} }) }
        }
      );
      hosts.push(host);
      const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: label });
      const headers = {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: `isolated_relay_${label}=${boot.token}`
      };
      const command = async <T>(action: string, payload: object = {}) => {
        const r = await host.app.inject({
          method: 'POST',
          url: '/api/v1/connectors/devices/lan/' + action,
          headers,
          payload
        });
        expect(r.statusCode, r.body).toBe(200);
        return r.json<T>();
      };
      await command('configure', {
        label,
        enabled: true,
        interfaceName: 'isolated',
        address: '127.0.0.1',
        port: 0
      });
      const registered = await cloud.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: label + '@relay.test', password: 'isolated-relay-password-123' }
      });
      expect(registered.statusCode, registered.body).toBe(201);
      const cookie = cloud.cookieOf(registered);
      const invitation = await cloud.app.inject({
        method: 'POST',
        url: '/api/v1/account/device-access',
        headers: { host: new URL(origin).host, origin, cookie },
        payload: {}
      });
      expect(invitation.statusCode, invitation.body).toBe(200);
      const connected = await host.app.inject({
        method: 'POST',
        url: '/api/v1/account/connection/connect',
        headers,
        payload: {
          authorizationCode: invitation.json().authorizationCode,
          confirmAccountId: registered.json().accountId
        }
      });
      expect(connected.statusCode, connected.body).toBe(200);
      const rows = await host.runtime.context.sqliteDatabase.query(
        'SELECT id,device_id FROM identity_account_connections WHERE instance_id=?',
        [instanceId]
      );
      return {
        host,
        command,
        headers,
        token: boot.token,
        accountId: boot.owner.ownerId,
        cookie,
        connectionId: String(rows.rows[0]!.id),
        cloudDeviceId: String(rows.rows[0]!.device_id),
        network: (value: boolean) => {
          network = value;
        }
      };
    };
    const a = await open('source'),
      b = await open('target');
    expect(a.accountId).not.toBe(b.accountId);
    const setup = async (url: string, payload: object, status = 200) => {
      const response = await b.host.app.inject({
        method: 'POST',
        url,
        headers: b.headers,
        payload
      });
      expect(response.statusCode, response.body).toBe(status);
      return response.json();
    };
    const provider = await setup(
      '/api/v1/model-providers?scope=own',
      {
        providerKey: 'relay-fixture',
        name: 'Relay fixture',
        baseUrl: `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`,
        apiKey: 'isolated-relay-fixture'
      },
      201
    );
    const configured = await setup(
      '/api/v1/models?scope=own',
      {
        providerId: provider.data.id,
        modelId: 'relay-fixture',
        name: 'Relay fixture',
        upstreamModelId: 'relay-fixture',
        protocol: 'openai.chat'
      },
      201
    );
    await setup('/api/self/v1/models/default', { defaultModelId: configured.data.id });

    const invitation = await b.command<{ code: string }>('invite');
    const { pairingId } = await a.command<{ pairingId: string }>('join', { code: invitation.code });
    await b.command('decide', { pairingId, approve: true });
    await a.command('sync', { pairingId });
    const service = a.host.runtime.context.peerConnections.service;
    const pair = await service.trust.owned(a.token, pairingId);
    const grant = await b.command<PeerGrantView>('grant', {
      pairingId,
      resourceId: pair.peerDeviceId,
      action: 'device.status.read',
      purpose: 'isolated relay',
      ttlSeconds: 3600
    });
    const expiresAt = new Date(Date.now() + 3600000).toISOString();
    await a.command('relay', {
      pairingId,
      routes: [
        { connectionId: a.connectionId, instanceId, remoteDeviceId: b.cloudDeviceId, expiresAt }
      ]
    });
    await b.command('relay', {
      pairingId,
      routes: [
        { connectionId: b.connectionId, instanceId, remoteDeviceId: a.cloudDeviceId, expiresAt }
      ]
    });
    const credential = PeerCredentialSchema.parse(
      await service.call(pair, '/v1/credentials', { version: 1, pairingId, grantId: grant.id })
    );
    a.network(false);
    b.network(false);
    // The original NIC monitor ticks every second; polling must include a complete tick and listener cleanup.
    await expect
      .poll(async () => (await a.command<PeerConnectionsStatus>('status')).listener, {
        timeout: 5000,
        interval: 100
      })
      .toBe('unavailable');
    await expect
      .poll(async () => (await b.command<PeerConnectionsStatus>('status')).listener, {
        timeout: 5000,
        interval: 100
      })
      .toBe('unavailable');
    const read = () =>
      service.call(
        pair,
        '/v1/resources/status',
        { version: 1, resourceId: pair.peerDeviceId, action: 'device.status.read' },
        credential.token
      );
    const relayed = await read();
    expect(relayed).toEqual(expect.objectContaining({ deviceId: pair.peerDeviceId }));
    const taskGrant = await b.command<PeerGrantView>('grant', {
      pairingId,
      resourceId: pair.peerDeviceId,
      action: 'task.execute',
      execution: { maxCalls: 2, runDeadlineMs: 60000, budgetCents: 100 },
      purpose: 'isolated relayed task',
      ttlSeconds: 3600
    });
    const taskCredential = PeerCredentialSchema.parse(
      await service.call(pair, '/v1/credentials', { version: 1, pairingId, grantId: taskGrant.id })
    );
    const payload = {
      taskPrompt: 'Return relayed-task-result',
      resultSchema: null,
      context: { path: 'authorized cloud relay' },
      authorityCeiling: {
        capabilities: [],
        budget: { maxCalls: 2, maxAttemptsPerCall: 1, runDeadlineMs: 30000 }
      },
      hardDeadline: Date.now() + 30000,
      budgetReference: null,
      materials: null,
      materialsDigest: null,
      sessionRef: newEntityId(),
      delegationRef: newEntityId()
    };
    const orderKey = 'delegation:' + newEntityId();
    const request = {
      protocolVersion: 1,
      identity: {
        orderKey,
        initiatorScope: `device:${pair.localDeviceId}`,
        initiatorSeq: 1,
        orderDigest: delegationOrderDigest(payload)
      },
      payload
    };
    const task = (path: string, body: object) =>
      service.call(
        pair,
        '/v1/tasks/' + path,
        { pairingId, grantId: taskGrant.id, request: body },
        taskCredential.token
      );
    const accepted = (await task('submit', request)) as { receipt: { runId: string } };
    expect(accepted.receipt.runId).toBeTruthy();
    await expect
      .poll(() => task('result', { protocolVersion: 1, orderKey }), {
        timeout: 15000,
        interval: 500
      })
      .toEqual({ status: 'loaded', value: 'relayed-task-result' });
    expect(modelCalls).toBe(1);

    // Keep the approved interface, but make the stored TCP endpoint unreachable.
    // WebRTC signaling must traverse the approved relay; business data still uses pinned TLS.
    a.network(true);
    b.network(true);
    await expect
      .poll(async () => (await a.command<PeerConnectionsStatus>('status')).listener, {
        timeout: 5000,
        interval: 100
      })
      .toBe('listening');
    await expect
      .poll(async () => (await b.command<PeerConnectionsStatus>('status')).listener, {
        timeout: 5000,
        interval: 100
      })
      .toBe('listening');
    await a.command('webrtc', { pairingId, expiresAt });
    await b.command('webrtc', { pairingId, expiresAt });
    await a.host.runtime.context.sqliteDatabase.query(
      'UPDATE identity_peer_pairings SET endpoint=? WHERE id=?',
      ['https://127.0.0.1:1', pairingId]
    );
    const rtc = vi.spyOn(PeerWebRtc.prototype, 'connect');
    try {
      expect(await task('submit', request)).toMatchObject({
        receipt: { runId: accepted.receipt.runId, state: 'completed' }
      });
      expect(rtc).toHaveBeenCalled();
      expect(rtc.mock.settledResults.some((result) => result.type === 'fulfilled')).toBe(true);
      // With target RTC consent removed, the still-approved relay carries the same original Run.
      await b.command('webrtc', { pairingId, expiresAt: null });
      expect(await task('result', { protocolVersion: 1, orderKey })).toEqual({
        status: 'loaded',
        value: 'relayed-task-result'
      });
      expect(modelCalls).toBe(1);
    } finally {
      rtc.mockRestore();
    }
    await a.command('webrtc', { pairingId, expiresAt: null });
    await a.host.runtime.context.sqliteDatabase.query(
      'UPDATE identity_peer_pairings SET endpoint=? WHERE id=?',
      [pair.endpoint, pairingId]
    );
    a.network(false);
    b.network(false);
    // The original NIC monitor ticks every second; polling must include a complete tick and listener cleanup.
    await expect
      .poll(async () => (await a.command<PeerConnectionsStatus>('status')).listener, {
        timeout: 5000,
        interval: 100
      })
      .toBe('unavailable');
    await expect
      .poll(async () => (await b.command<PeerConnectionsStatus>('status')).listener, {
        timeout: 5000,
        interval: 100
      })
      .toBe('unavailable');

    // Source-side consent removal immediately closes this route; no unrelated cloud fallback.
    await a.command('relay', { pairingId, routes: [] });
    expect((await a.command<PeerConnectionsStatus>('status')).pairs).toMatchObject([
      { id: pairingId, connectionMode: 'lan-only', relayRoutes: [] }
    ]);
    const relay = vi.spyOn(a.host.runtime.context.peerConnectivity.transport, 'connect');
    try {
      await expect(read()).rejects.toMatchObject({
        code: 'peer_listener_required',
        statusCode: 409
      });
      expect(relay).not.toHaveBeenCalled();
    } finally {
      relay.mockRestore();
    }
    a.network(true);
    b.network(true);
    // The same approved interface is recovered without human reconfiguration.
    await expect
      .poll(async () => (await a.command<PeerConnectionsStatus>('status')).listener, {
        timeout: 5000,
        interval: 100
      })
      .toBe('listening');
    await expect
      .poll(async () => (await b.command<PeerConnectionsStatus>('status')).listener, {
        timeout: 5000,
        interval: 100
      })
      .toBe('listening');
    await expect(read()).resolves.toEqual(expect.objectContaining({ deviceId: pair.peerDeviceId }));
    expect(await task('submit', request)).toMatchObject({
      receipt: { runId: accepted.receipt.runId, state: 'completed' }
    });
    expect(await task('result', { protocolVersion: 1, orderKey })).toEqual({
      status: 'loaded',
      value: 'relayed-task-result'
    });
    expect(modelCalls).toBe(1);
    await cloud.pool.query(
      'UPDATE identity_device_credential_generations SET retired_at=now() WHERE device_id=ANY($1)',
      [[a.cloudDeviceId, b.cloudDeviceId]]
    );
    await expect(read()).resolves.toEqual(expect.objectContaining({ deviceId: pair.peerDeviceId }));
  } finally {
    for (const host of hosts.reverse()) await host.close();
    await cloud.close();
    await new Promise<void>((done) => model.close(() => done()));
    await rm(root, { recursive: true, force: true });
  }
}, 120000);
