import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import Fastify from 'fastify';
import { registerOutboundEnrollmentRoutes } from '../apps/api/src/outbound-enrollment.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  openSqliteLocalOwnerStore,
  openSqliteAccountConnections,
  openSqliteDeviceTrustStore
} from '@keeco/identity';
import { createHttpRemoteConnectionIndex, createHttpRemoteInvokeChannel } from '@keeco/connections';
import { newEntityId } from '@keeco/ids';
import { createRemoteConnectionTargets } from '../apps/api/src/remote-connection-targets.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-remote-links-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const box = new SecretsBox({ masterKey: generateMasterKey() });
  const sealer = {
    activeKeyId: async () => 'isolated',
    seal: async (text: string, aad?: Uint8Array) => box.encrypt(text, Buffer.from(aad ?? [])),
    unseal: async (text: string, aad?: Uint8Array) => box.decrypt(text, Buffer.from(aad ?? []))
  };
  const owner = await (
    await openSqliteLocalOwnerStore(db, {
      sessionTtlMs: 60000,
      deviceName: 'isolated-links',
      sealer
    })
  ).ensure();
  const links = openSqliteAccountConnections(db, sealer);
  const trust = await openSqliteDeviceTrustStore(db, { outboundSealer: sealer });
  const scope = { tenantId: owner.tenantId, userId: owner.userId };
  const targets = createRemoteConnectionTargets({ currentOwner: async () => owner, links, trust });
  async function connect(origin: string, tenantId = newEntityId(), instanceId?: string) {
    const link = await links.begin({
      ownerId: owner.ownerId,
      accountId: newEntityId(),
      deviceId: newEntityId(),
      baseUrl: origin,
      targetScope: instanceId ? `cloud:${instanceId}:${tenantId}` : `cloud:${tenantId}`,
      ...(instanceId ? { instanceId } : {})
    });
    const key = `isolated-key-${link.id}`;
    await links.suspend(link, key);
    await trust.recordOutboundCredential({
      accountLink: { linkId: link.id, accountId: link.accountId, deviceId: link.deviceId! },
      targetScope: link.targetScope,
      baseUrl: origin,
      targetTenantId: tenantId,
      deviceKey: key,
      generation: 1
    });
    await links.activate(link);
    return { link, key };
  }
  return { db, links, trust, owner, scope, targets, connect, sealer };
}

it('uses the exact owner/link and never substitutes a new link at the same origin', async () => {
  const f = await fixture();
  const first = await f.connect('https://first.example');
  const second = await f.connect('https://second.example');
  expect(await f.targets.linkIdsFor(f.scope)).toEqual([first.link.id, second.link.id]);
  expect(await f.targets.targetFor({ scope: f.scope, linkId: second.link.id })).toMatchObject({
    linkId: second.link.id,
    origin: 'https://second.example',
    credential: { deviceKey: second.key }
  });
  const foreign = { ...f.scope, userId: newEntityId() };
  expect(await f.targets.linkIdsFor(foreign)).toEqual([]);
  expect(await f.targets.targetFor({ scope: foreign, linkId: second.link.id })).toMatchObject({
    linkId: null,
    credential: null
  });
  await f.links.finish(second.link);
  const replacement = await f.connect('https://second.example', second.link.targetScope.slice(6));
  expect(replacement.link.id).not.toBe(second.link.id);
  expect(await f.targets.targetFor({ scope: f.scope, linkId: second.link.id })).toMatchObject({
    linkId: null,
    credential: null
  });
  expect(await f.targets.targetFor({ scope: f.scope, linkId: replacement.link.id })).toMatchObject({
    credential: { deviceKey: replacement.key }
  });
});

it('refuses a credential routed to a different origin or tenant', async () => {
  const f = await fixture();
  const { link } = await f.connect('https://selected.example');
  await f.trust.recordOutboundCredential({
    targetScope: link.targetScope,
    baseUrl: 'https://other.example',
    targetTenantId: link.targetScope.slice(6),
    deviceKey: 'isolated-other',
    generation: 2
  });
  expect(await f.targets.targetFor({ scope: f.scope, linkId: link.id })).toMatchObject({
    credential: null
  });
  await f.trust.recordOutboundCredential({
    targetScope: link.targetScope,
    baseUrl: link.baseUrl,
    targetTenantId: newEntityId(),
    deviceKey: 'isolated-other',
    generation: 3
  });
  expect(await f.targets.targetFor({ scope: f.scope, linkId: link.id })).toMatchObject({
    credential: null
  });
});

it('does not return a secret snapshot after its account link was revoked during decryption', async () => {
  const f = await fixture();
  const { link } = await f.connect('https://selected.example');
  let release!: () => void, entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const targets = createRemoteConnectionTargets({
    currentOwner: async () => f.owner,
    links: f.links,
    trust: {
      outboundCredentialOf: async (target) => {
        const value = await f.trust.outboundCredentialOf(target);
        entered();
        await gate;
        return value;
      }
    }
  });
  const pending = targets.targetFor({ scope: f.scope, linkId: link.id });
  await started;
  await f.links.finish(link);
  release();
  expect(await pending).toMatchObject({ linkId: null, credential: null });
});

it('round-trips the real SQLite link through an actual isolated HTTP directory and invocation', async () => {
  const f = await fixture();
  const connectionId = newEntityId();
  const received: { path: string; authorization: string | undefined; body: unknown }[] = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    received.push({
      path: request.url!,
      authorization: request.headers.authorization,
      body: body ? JSON.parse(body) : null
    });
    response.setHeader('content-type', 'application/json');
    response.end(
      JSON.stringify(
        request.method === 'GET'
          ? { connections: [{ connectionId, providerId: 'github', label: 'Isolated' }] }
          : {
              outcome: 'succeeded',
              output: { ok: true },
              connection: {
                connectionId,
                providerId: 'github',
                appId: null,
                externalAccountId: null,
                authMethod: 'device-code',
                grantedScopes: [],
                enabledOperations: [],
                status: 'active',
                credentialRevision: 1,
                expiresAt: null
              },
              decision: {
                effect: 'allow',
                decisionId: newEntityId(),
                policyVersion: 'isolated',
                expiresAt: null,
                obligations: []
              }
            }
      )
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      )
  );
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server address missing');
  const { link, key } = await f.connect(`http://127.0.0.1:${address.port}`);
  const index = createHttpRemoteConnectionIndex(f.targets);
  expect(await index.listVisible(f.scope.tenantId, f.scope.userId, 'github')).toEqual([
    { linkId: link.id, connectionId, providerId: 'github', label: 'Isolated' }
  ]);
  const channel = createHttpRemoteInvokeChannel(f.targets);
  expect(
    await channel.invoke({
      scope: f.scope,
      linkId: link.id,
      providerId: 'github',
      connectionId,
      connectorId: 'github-repos',
      operationId: 'read',
      input: {}
    })
  ).toMatchObject({ output: { ok: true } });
  expect(received).toHaveLength(2);
  expect(received.every((entry) => entry.authorization === `Bearer ${key}`)).toBe(true);
  expect(received[1]?.body).not.toHaveProperty('linkId');
  await f.links.finish(link);
  await expect(
    channel.invoke({
      scope: f.scope,
      linkId: link.id,
      providerId: 'github',
      connectionId,
      connectorId: 'github-repos',
      operationId: 'read',
      input: {}
    })
  ).rejects.toMatchObject({ code: 'connection_required' });
  expect(received).toHaveLength(2);
});

it('refuses a decrypted device key after its link is revoked inside the actual credential read', async () => {
  const f = await fixture();
  const { link } = await f.connect('https://selected.example');
  let entered!: () => void, release!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const original = f.sealer.unseal;
  vi.spyOn(f.sealer, 'unseal').mockImplementation(async (...args) => {
    const value = await original(...args);
    entered();
    await gate;
    return value;
  });
  const pending = f.trust.outboundCredentialOf(link.targetScope);
  await ready;
  await f.links.finish(link);
  release();
  expect(await pending).toMatchObject({ kind: 'unavailable' });
});

it('refuses a different device credential recorded for the same origin and tenant', async () => {
  const f = await fixture();
  const { link } = await f.connect('https://selected.example');
  await f.trust.recordOutboundCredential({
    targetScope: link.targetScope,
    baseUrl: link.baseUrl,
    targetTenantId: link.targetScope.slice(6),
    deviceKey: 'a-different-device-key',
    generation: 1
  });
  expect(await f.targets.targetFor({ scope: f.scope, linkId: link.id })).toMatchObject({
    credential: null
  });
});

it('preserves the attested account/device link across credential rotation and store reopening', async () => {
  const f = await fixture();
  const { link } = await f.connect('https://selected.example', newEntityId(), newEntityId());
  const expected = await f.trust.outboundCredentialOf(link.targetScope);
  if (expected?.kind !== 'ok') throw new Error('Expected connected credential');
  const rotated = await f.trust.rotateOutboundCredential({
    expected,
    targetScope: link.targetScope,
    deviceKey: 'rotated-isolated-key',
    generation: 2
  });
  const proof = { linkId: link.id, accountId: link.accountId, deviceId: link.deviceId };
  expect(rotated.accountLink).toEqual(proof);
  const reopened = await openSqliteDeviceTrustStore(f.db, { outboundSealer: f.sealer });
  expect(await reopened.outboundCredentialOf(link.targetScope)).toMatchObject({
    accountLink: proof,
    generation: 2
  });
  expect(await f.targets.targetFor({ scope: f.scope, linkId: link.id })).toMatchObject({
    credential: { deviceKey: 'rotated-isolated-key' }
  });
});

it('refuses a late rotation from a deleted enrollment after another account links the same target', async () => {
  const f = await fixture();
  const tenantId = newEntityId(),
    targetScope = `cloud:${tenantId}`;
  const old = await f.trust.recordOutboundCredential({
    targetScope,
    baseUrl: 'https://selected.example',
    targetTenantId: tenantId,
    deviceKey: 'old-device',
    generation: 1
  });
  await f.trust.forgetOutboundCredential(targetScope);
  const current = await f.connect('https://selected.example', tenantId);
  await expect(
    f.trust.rotateOutboundCredential({
      targetScope,
      deviceKey: 'late-rotated-old-device',
      generation: 2,
      expected: old
    })
  ).rejects.toMatchObject({ code: 'OUTBOUND_CREDENTIAL_CHANGED' });
  expect(await f.targets.targetFor({ scope: f.scope, linkId: current.link.id })).toMatchObject({
    credential: { deviceKey: current.key }
  });
});

it('rejects a late HTTP rotation response after the production route loses its original enrollment', async () => {
  const f = await fixture();
  let release!: () => void, entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) {
      /* Drain the real request. */
    }
    entered();
    await gate;
    response.setHeader('content-type', 'application/json');
    response.end(
      JSON.stringify({
        deviceId: newEntityId(),
        generation: 2,
        retiredGeneration: 1,
        expiresAt: null
      })
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      )
  );
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing listener');
  const baseUrl = `http://127.0.0.1:${address.port}`,
    tenantId = newEntityId(),
    targetScope = `cloud:${tenantId}`;
  await f.trust.recordOutboundCredential({
    targetScope,
    targetTenantId: tenantId,
    baseUrl,
    deviceKey: 'isolated-old-enrollment',
    generation: 1
  });
  const app = Fastify();
  cleanup.push(() => app.close());
  registerOutboundEnrollmentRoutes(app, {
    credentials: f.trust,
    localOrigin: 'http://127.0.0.1:4310'
  });
  const pending = app
    .inject({
      method: 'POST',
      url: '/api/v1/connectors/devices/enrollments/rotate',
      payload: { targetScope }
    })
    .then((response) => response);
  await started;
  let current: Awaited<ReturnType<typeof f.connect>>;
  try {
    const revoked = await app.inject({
      method: 'POST',
      url: '/api/v1/connectors/devices/enrollments/revoke',
      payload: { targetScope }
    });
    expect(revoked.statusCode).toBe(200);
    current = await f.connect(baseUrl, tenantId);
  } finally {
    release();
  }
  const response = await pending;
  expect(response.statusCode).toBe(409);
  expect(response.json()).toMatchObject({
    error: { code: 'OUTBOUND_CREDENTIAL_CHANGED', remoteRotated: true, rotationPersisted: false }
  });
  expect(await f.targets.targetFor({ scope: f.scope, linkId: current.link.id })).toMatchObject({
    credential: { deviceKey: current.key }
  });
});

it('rejects a credential changed by another writer while SQLite rotation decrypts the original row', async () => {
  const f = await fixture();
  const { link } = await f.connect('https://selected.example');
  const expected = await f.trust.outboundCredentialOf(link.targetScope);
  if (expected?.kind !== 'ok') throw new Error('Expected connected credential');
  const unseal = f.sealer.unseal;
  f.sealer.unseal = async (text, aad) => {
    const result = await unseal(text, aad);
    await f.db.query(
      'UPDATE identity_outbound_target_credentials SET generation=3 WHERE target_scope=?',
      [link.targetScope]
    );
    return result;
  };
  try {
    await expect(
      f.trust.rotateOutboundCredential({
        expected,
        targetScope: link.targetScope,
        deviceKey: 'late-key',
        generation: 2
      })
    ).rejects.toMatchObject({ code: 'OUTBOUND_CREDENTIAL_CHANGED' });
  } finally {
    f.sealer.unseal = unseal;
  }
  expect(await f.trust.outboundCredentialOf(link.targetScope)).toMatchObject({
    generation: 3,
    deviceKey: expected.deviceKey
  });
  const audits = await f.db.query(
    "SELECT action FROM identity_audit_log WHERE action='account.outbound_credential.rotate'"
  );
  expect(audits.rows).toHaveLength(0);
});
