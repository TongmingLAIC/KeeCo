import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { LightMyRequestResponse } from 'fastify';
import { configSchema } from '@keeco/config';
import { connectionsListSchema, readConnectionCode } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { SecretsError } from '@keeco/secrets';
import { readResourceIdentity, readResourceAuthenticatedAccount } from '@keeco/identity';
import { startPersonalLocal, type PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
import { PeerSessionAttachments } from '../apps/api/src/peer-session-attachments.js';
import { hostPluginBinding, setHostPluginEnabled } from './helpers/host-plugin.js';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';

let world: Awaited<ReturnType<typeof cloudCredentialWorld>>;
let cloudOrigin: string, cookie: string, accountId: string;
let legacyCookie: string;
const legacyAccountId = 'acct:usr_0123456789abcdef01234567';
let historical: unknown;
const snapshot = async () =>
  Promise.all(
    [
      'identity_accounts',
      'identity_account_memberships',
      'tenant_quotas',
      'usage_events',
      'monthly_quotas'
    ].map(async (table) => (await world.pool.query(`SELECT * FROM ${table} ORDER BY 1`)).rows)
  );
beforeAll(async () => {
  world = await cloudCredentialWorld();
  cloudOrigin = await world.app.listen({ host: '127.0.0.1', port: 0 });
  const registration = await world.app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: 'device-access@example.test', password: 'device-access-password-123' }
  });
  expect(registration.statusCode).toBe(201);
  accountId = registration.json().accountId;
  cookie = world.cookieOf(registration);
  const tenantId = newEntityId(),
    userId = newEntityId();
  await world.pool.query(
    "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'Device enterprise','organization','active')",
    [tenantId]
  );
  await world.pool.query(
    "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,'device-member@example.test','Member','active','[]','!',now(),now())",
    [userId, tenantId]
  );
  await world.pool.query(
    'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
    [userId, accountId, tenantId]
  );
  await world.pool.query(
    'INSERT INTO tenant_quotas(tenant_id,member_monthly_cost_limit) VALUES($1,123.45)',
    [tenantId]
  );
  await world.pool.query(
    "INSERT INTO monthly_quotas(id,tenant_id,subject_type,subject_id,month,token_limit,cost_limit,used_tokens,used_cost,created_at,updated_at) VALUES($1,$2,'account',$3,'2026-09',10000,123.45,876,4.5,now(),now())",
    [newEntityId(), tenantId, accountId]
  );
  await world.pool.query(
    "INSERT INTO usage_events(id,tenant_id,request_id,subject_user_id,model_id,protocol,status,total_tokens,cost_micros,currency) VALUES($1,$2,'prior-usage',$3,'old-model','openai','succeeded',876,4500000,'CNY')",
    [newEntityId(), tenantId, userId]
  );
  // Reproduce the still-existing 0079 account/tenant keys in the isolated DB.
  // Fixture restoration only: production keeps this INSERT guard enabled.
  await world.pool.query('ALTER TABLE identity_accounts DISABLE TRIGGER preserve_account_identity');
  await world.pool.query(
    "INSERT INTO identity_accounts(id,authentication_mode) VALUES($1,'account')",
    [legacyAccountId]
  );
  await world.pool.query('ALTER TABLE identity_accounts ENABLE TRIGGER preserve_account_identity');
  await world.pool.query(
    "INSERT INTO identity_tenants(id,name,kind,status) VALUES('legacy-cloud','Legacy enterprise','organization','active')"
  );
  await world.pool.query(
    "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES('usr_0123456789abcdef01234567','legacy-cloud','legacy-device@example.test','Legacy member','active','[]','unusable:account',now(),now())"
  );
  await world.pool.query(
    "INSERT INTO identity_account_credentials(account_id,email,display_name,password_hash) SELECT $1,'legacy-device@example.test','Legacy member',password_hash FROM identity_account_credentials WHERE account_id=$2",
    [legacyAccountId, accountId]
  );
  await world.pool.query(
    "UPDATE identity_accounts SET owner_user_id='usr_0123456789abcdef01234567' WHERE id=$1",
    [legacyAccountId]
  );
  await world.pool.query(
    "INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES('usr_0123456789abcdef01234567',$1,'legacy-cloud')",
    [legacyAccountId]
  );
  const legacyLogin = await world.app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { email: 'legacy-device@example.test', password: 'device-access-password-123' }
  });
  expect(legacyLogin.statusCode, legacyLogin.body).toBe(200);
  legacyCookie = world.cookieOf(legacyLogin);
  historical = await snapshot();
}, 60_000);
afterAll(async () => {
  await world?.close();
});

async function issue(sessionCookie = cookie) {
  const response = await world.app.inject({
    method: 'POST',
    url: '/api/v1/account/device-access',
    headers: { cookie: sessionCookie, host: new URL(cloudOrigin).host, origin: cloudOrigin }
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json() as { authorizationCode: string; invitationId: string };
}
async function local(
  run: (context: {
    send: (path: string, body?: object) => Promise<LightMyRequestResponse>;
    host: PersonalLocalRuntime;
    offline: (value: boolean) => void;
    restart: () => Promise<void>;
    loseConsume: () => void;
    credential: () => string;
    loseKeyAfterAssociation: () => void;
    restoreKey: () => void;
  }) => Promise<void>
) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-starmap-'));
  const key = randomBytes(32);
  let down = false,
    lose = false,
    presentedKey = '';
  let failAfterAssociation = false;
  let host: PersonalLocalRuntime;
  const config = configSchema.parse({
    logging: { level: 'silent' },
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_device_link'
    }
  });
  const boot = () =>
    startPersonalLocal(config, {
      admissionRuns: true,
      hostKey: {
        id: 'isolated-link',
        state: async () => 'available',
        current: async () => {
          // Fail at the actual durable association, independently of how many
          // owner/authentication reads precede cancellation-proof encryption.
          if (
            failAfterAssociation &&
            (
              await host.runtime.context.sqliteDatabase.query(
                "SELECT 1 FROM identity_account_connections WHERE state='connecting' LIMIT 1"
              )
            ).rows.length
          )
            throw new SecretsError('secret_key_unavailable', 'isolated keyring unavailable');
          return { keyId: 'isolated', key };
        },
        historical: async () => null,
        close: async () => {}
      },
      outboundEnrollment: {
        fetchImpl: async (input, init) => {
          if (String(input).endsWith('/pairing/consume'))
            presentedKey = JSON.parse(String(init?.body)).deviceKey;
          if (down) throw new Error('isolated offline');
          const response = await fetch(input, init);
          if (lose && String(input).endsWith('/pairing/consume')) {
            lose = false;
            throw new Error('isolated lost response');
          }
          return response;
        }
      }
    });
  host = await boot();
  let login = await host.owners.bootstrap({ ip: null, userAgent: 'isolated' });
  const original = login.owner.ownerId;
  const db = host.runtime.context.sqliteDatabase;
  const preference = newEntityId();
  await db.query(
    'INSERT INTO model_catalog_account_preferences(account_id,default_model_id,default_model_name,updated_at) VALUES(?,?,?,?)',
    [original, preference, 'retained', Date.now()]
  );
  const before = (await db.query('SELECT * FROM identity_accounts ORDER BY id')).rows;
  const send = (path: string, body?: object) =>
    host.app.inject({
      method: body ? 'POST' : 'GET',
      url: path,
      ...(body ? { payload: body } : {}),
      headers: {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: `isolated_device_link=${login.token}`
      }
    });
  try {
    await run({
      send,
      host,
      credential: () => presentedKey,
      loseKeyAfterAssociation: () => {
        failAfterAssociation = true;
      },
      restoreKey: () => {
        failAfterAssociation = false;
      },
      offline: (value) => {
        down = value;
      },
      loseConsume: () => {
        lose = true;
      },
      restart: async () => {
        await host.close();
        host = await boot();
        login = await host.owners.bootstrap({ ip: null, userAgent: 'isolated' });
      }
    });
    expect(
      (
        await host.runtime.context.sqliteDatabase.query(
          'SELECT * FROM identity_accounts ORDER BY id'
        )
      ).rows
    ).toEqual(before);
    expect(
      (
        await host.runtime.context.sqliteDatabase.query(
          'SELECT default_model_id FROM model_catalog_account_preferences WHERE account_id=?',
          [original]
        )
      ).rows[0]?.default_model_id
    ).toBe(preference);
    expect(login.owner.ownerId).toBe(original);
    expect(await snapshot()).toEqual(historical);
  } finally {
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
}

it('drains first-use peer session setup before closing the local database', async () => {
  const withdrawn = Promise.withResolvers<void>();
  const order: string[] = [];
  const initialize = PeerSessionAttachments.prototype.initialize;
  const setup = vi
    .spyOn(PeerSessionAttachments.prototype, 'initialize')
    .mockImplementationOnce(async function (this: PeerSessionAttachments) {
      await withdrawn.promise;
      await initialize.call(this);
      order.push('ready');
    });
  try {
    await local(async ({ host, send }) => {
      const ctx = host.runtime.context;
      const connections = ctx.connections;
      expect(connections.available).toBe(true);
      ctx.events.on('internal/service', (name, value) => {
        if (name === 'sqliteDatabase' && !value) withdrawn.resolve();
      });
      ctx.sqliteDatabase.beforeClose(async () => {
        order.push(connections.available ? 'still polling' : 'closing');
      });
      expect(setup).not.toHaveBeenCalled();
      const response = await send('/api/v1/account/connection/authorization/start', {
        origin: cloudOrigin
      });
      expect(response.statusCode, response.body).toBe(200);
      await expect.poll(() => setup.mock.calls.length).toBe(1);
    });
    expect(order).toEqual(['ready', 'closing']);
  } finally {
    withdrawn.resolve();
    setup.mockRestore();
  }
}, 60000);

it('enforces the local and Web Starmap lifetimes independently and preserves the original device grants', async () => {
  await local(async ({ send, host, restart, credential }) => {
    const first = await issue();
    const linkBody = { authorizationCode: first.authorizationCode, confirmAccountId: accountId };
    expect((await send('/api/v1/account/connection/connect', linkBody)).statusCode).toBe(200);
    const original = (await send('/api/v1/account/connection')).json().connections[0];
    const localStarmap = await hostPluginBinding(host, 'starmap');
    const spare = await issue();
    await setHostPluginEnabled(host, localStarmap.installationId, false);
    for (const [path, body] of [
      ['authorization/start', { origin: cloudOrigin }],
      ['preview', { authorizationCode: spare.authorizationCode }],
      ['connect', { authorizationCode: spare.authorizationCode, confirmAccountId: accountId }]
    ] as const)
      expect((await send('/api/v1/account/connection/' + path, body)).statusCode).toBe(503);
    const code = JSON.parse(
      Buffer.from(spare.authorizationCode.slice('keeco-connect:'.length), 'base64url').toString()
    ).code;
    const verified = await world.app.inject({
      method: 'POST',
      url: '/api/v1/device-access/preview',
      payload: { code }
    });
    expect(verified.statusCode).toBe(200);
    const enrollment = await send('/api/v1/connectors/devices/enrollments', {
      targetScope: 'cloud:' + verified.json().tenantId,
      targetBaseUrl: cloudOrigin,
      code
    });
    expect(enrollment.statusCode, enrollment.body).toBe(503);
    await setHostPluginEnabled(host, localStarmap.installationId, true);
    expect((await send('/api/v1/account/connection')).json().connections).toContainEqual(
      expect.objectContaining({ id: original.id, deviceId: original.deviceId, state: 'connected' })
    );
    const headers = { cookie, origin: cloudOrigin, host: new URL(cloudOrigin).host };
    const web = (path: string, body?: object, ownerCookie = cookie) =>
      world.app.inject({
        url: '/api/v1/' + path,
        method: body ? 'POST' : 'GET',
        headers: { ...headers, cookie: ownerCookie },
        ...(body ? { payload: body } : {})
      });
    // One independent grant on each side so neither revocation can mask a no-op on the other.
    const otherCode = await issue();
    const otherKey = randomBytes(32).toString('base64url');
    const other = await web('connectors/devices/pairing/consume', {
      code: JSON.parse(
        Buffer.from(
          otherCode.authorizationCode.slice('keeco-connect:'.length),
          'base64url'
        ).toString()
      ).code,
      deviceKey: otherKey,
      metadata: { ip: null, userAgent: 'isolated' }
    });
    expect(other.statusCode).toBe(200);
    const identity = (key: string) =>
      world.app.inject({
        method: 'POST',
        url: '/api/v1/device-access/identity',
        headers: { authorization: 'Bearer ' + key }
      });
    expect((await identity(otherKey)).statusCode).toBe(200);
    const installations = (await web('standard-plugins/installations')).json();
    const webStarmap = installations.find(
      (row: { revision: { packageKey: string } }) =>
        row.revision.packageKey === '@keeco/plugins/starmap'
    ).installation;
    const lifecycle = 'standard-plugins/installations/' + webStarmap.id;
    const authorization = await web('device-access/authorization/start', {
      deviceName: 'isolated'
    });
    expect(authorization.statusCode).toBe(200);
    const off = await web(lifecycle + '/disable', {
      expectedControlVersion: webStarmap.controlVersion
    });
    expect(off.statusCode, off.body).toBe(200);
    try {
      await world.restart();
      await world.app.listen({ host: '127.0.0.1', port: Number(new URL(cloudOrigin).port) });
      const restoredStarmap = await web(lifecycle);
      expect(restoredStarmap.json().installation).toMatchObject({
        id: webStarmap.id,
        desiredState: 'disabled'
      });
      const before = (
        await world.pool.query(
          'SELECT attempts,consumed_at FROM identity_pairing_invitations WHERE id=$1',
          [spare.invitationId]
        )
      ).rows[0];
      for (const [path, body] of [
        ['account/device-access', {}],
        [
          'connectors/devices/enrollments',
          {
            targetScope: 'cloud:' + verified.json().tenantId,
            targetBaseUrl: cloudOrigin,
            code
          }
        ],
        [
          'account/device-authorization/approve',
          { code: authorization.json().userCode, confirmAccountId: accountId }
        ],
        [
          'connectors/devices/pairing/invitations',
          { protocolVersion: 1, purpose: 'device-connect' }
        ],
        [
          'connectors/devices/pairing/consume',
          {
            protocolVersion: 1,
            code,
            deviceKey: randomBytes(32).toString('base64url'),
            metadata: { ip: null, userAgent: 'isolated' }
          }
        ]
      ] as const) {
        const refused = await web(path, body);
        expect(refused.statusCode, refused.body).toBe(503);
      }
      await issue(legacyCookie);
      const legacyList = await web('standard-plugins/installations', undefined, legacyCookie);
      expect(legacyList.statusCode, legacyList.body).toBe(200);
      const legacyStarmap = legacyList
        .json()
        .find(
          (row: { revision: { packageKey: string } }) =>
            row.revision.packageKey === '@keeco/plugins/starmap'
        )?.installation;
      expect(legacyStarmap).toMatchObject({
        owner: { kind: 'account', id: legacyAccountId },
        desiredState: 'enabled'
      });
      expect(legacyStarmap.id).not.toBe(webStarmap.id);
      expect((await web(lifecycle, undefined, legacyCookie)).statusCode).toBe(404);
      expect(
        (
          await world.pool.query(
            'SELECT attempts,consumed_at FROM identity_pairing_invitations WHERE id=$1',
            [spare.invitationId]
          )
        ).rows[0]
      ).toEqual(before);
    } finally {
      expect(
        (await web(lifecycle + '/enable', { expectedControlVersion: off.json().controlVersion }))
          .statusCode
      ).toBe(200);
    }
    expect((await web('account/connection')).json().connections).toContainEqual(
      expect.objectContaining({ deviceId: original.deviceId, state: 'connected' })
    );
    expect(
      (await web('account/device-access/' + other.json().deviceId + '/revoke', {})).json().state
    ).toBe('revoked');
    expect((await identity(otherKey)).statusCode).toBe(401);
    expect((await identity(credential())).statusCode).toBe(200);
    await setHostPluginEnabled(host, localStarmap.installationId, false);
    await restart();
    expect(
      (
        await send('/api/v1/account/connection/preview', {
          authorizationCode: spare.authorizationCode
        })
      ).statusCode
    ).toBe(503);
    const installationPath =
      '/api/v1/standard-plugins/installations/' + localStarmap.installationId;
    const saved = (await send(installationPath)).json().installation;
    expect(saved.desiredState).toBe('disabled');
    expect(
      (await send(installationPath + '/enable', { expectedControlVersion: saved.controlVersion }))
        .statusCode
    ).toBe(200);
    expect((await send('/api/v1/account/connection')).json().connections[0]).toMatchObject({
      id: original.id,
      deviceId: original.deviceId,
      state: 'connected'
    });
    expect(
      (await send('/api/v1/account/connection/' + original.id + '/revoke', {})).json().state
    ).toBe('revoked');
    expect((await identity(credential())).statusCode).toBe(401);
    expect((await send('/api/v1/account/connection')).json().connections).toEqual([]);
  });
}, 120000);

it('scopes QR status to the issuing account and reports expiry and revocation without leaking the code', async () => {
  const issued = await issue();
  const url = `/api/v1/account/device-access/invitations/${issued.invitationId}`;
  const read = (sessionCookie?: string) =>
    world.app.inject({
      method: 'GET',
      url,
      headers: {
        ...(sessionCookie ? { cookie: sessionCookie } : {}),
        host: new URL(cloudOrigin).host
      }
    });
  expect((await read()).statusCode).toBe(401);
  expect((await read(legacyCookie)).statusCode).toBe(404);
  const pending = await read(cookie);
  expect(pending.headers['cache-control']).toBe('no-store');
  expect(pending.json()).toEqual({ state: 'pending' });
  await world.pool.query(
    "UPDATE identity_pairing_invitations SET expires_at=now()-interval '1 second' WHERE id=$1",
    [issued.invitationId]
  );
  expect((await read(cookie)).json()).toEqual({ state: 'expired' });
  await world.pool.query('UPDATE identity_pairing_invitations SET revoked_at=now() WHERE id=$1', [
    issued.invitationId
  ]);
  expect((await read(cookie)).json()).toEqual({ state: 'revoked' });
});

it(
  'associates the same cloud account without merging local ownership, survives restart, and revokes both sides',
  async () =>
    local(async ({ send, restart }) => {
      const issued = await issue();
      const body = { authorizationCode: issued.authorizationCode };
      const preview = await send('/api/v1/account/connection/preview', body);
      expect(preview.statusCode, preview.body).toBe(200);
      expect(preview.json().accountId).toBe(accountId);
      expect(
        (
          await send('/api/v1/account/connection/connect', {
            ...body,
            confirmAccountId: newEntityId()
          })
        ).statusCode
      ).toBe(409);
      expect(
        (await send('/api/v1/account/connection/connect', { ...body, confirmAccountId: accountId }))
          .statusCode
      ).toBe(200);
      await restart();
      const status = (await send('/api/v1/account/connection')).json();
      expect(status.connections[0]).toMatchObject({
        accountId,
        availability: 'available',
        state: 'connected',
        enterprises: [{ name: 'Device enterprise' }]
      });
      const link = status.connections[0];
      const generation = (
        await world.pool.query(
          'SELECT generation FROM identity_device_credential_generations WHERE device_id=$1 AND retired_at IS NULL',
          [link.deviceId]
        )
      ).rows[0].generation;
      const proof = {
        kind: 'device-resource' as const,
        accountId,
        deviceId: link.deviceId,
        generation: Number(generation)
      };
      expect(await readResourceAuthenticatedAccount(world.pool, proof)).toEqual({
        account_id: accountId
      });
      expect(
        (await readResourceIdentity(world.pool, { account: proof }))?.members.some(
          (member) => member.name === 'Device enterprise'
        )
      ).toBe(true);
      expect(
        await readResourceAuthenticatedAccount(world.pool, {
          ...proof,
          generation: proof.generation + 1
        })
      ).toBeNull();
      expect(
        await readResourceAuthenticatedAccount(world.pool, { ...proof, accountId: newEntityId() })
      ).toBeNull();
      const resources = await send('/api/v1/account/resources/catalog', { connectionId: link.id });
      expect(resources.statusCode, resources.body).toBe(200);
      expect(resources.json()).toMatchObject({ accountId, models: [], agents: [] });
      expect((await send(`/api/v1/account/connection/${link.id}/revoke`, {})).json().state).toBe(
        'revoked'
      );
      const device = (
        await world.pool.query('SELECT blocked_at FROM identity_login_devices WHERE id=$1', [
          link.deviceId
        ])
      ).rows[0];
      expect(device.blocked_at).not.toBeNull();
      expect(await readResourceAuthenticatedAccount(world.pool, proof)).toBeNull();
      expect(
        (await send('/api/v1/account/resources/catalog', { connectionId: link.id })).statusCode
      ).toBe(403);
      expect(
        (
          await send('/api/v1/account/resources/model', {
            connectionId: link.id,
            input: {
              resourceId: newEntityId(),
              tenantId: 'other',
              messages: [{ role: 'user', text: 'hello' }]
            }
          })
        ).statusCode
      ).toBe(403);
      expect((await send('/api/v1/account/connection')).json().connections).toEqual([]);
    }),
  60_000
);

it(
  'stops local outbound access while offline and retries cloud revocation after restart',
  async () =>
    local(async ({ send, host, offline, restart, credential }) => {
      const issued = await issue();
      expect(
        (
          await send('/api/v1/account/connection/connect', {
            authorizationCode: issued.authorizationCode,
            confirmAccountId: accountId
          })
        ).statusCode
      ).toBe(200);
      const link = (await send('/api/v1/account/connection')).json().connections[0];
      offline(true);
      expect((await send(`/api/v1/account/connection/${link.id}/revoke`, {})).statusCode).toBe(202);
      expect(
        (
          await host.runtime.context.sqliteDatabase.query(
            'SELECT * FROM identity_outbound_target_credentials'
          )
        ).rows
      ).toHaveLength(0);
      const secret = (
        await host.runtime.context.sqliteDatabase.query(
          'SELECT revocation_secret FROM identity_account_connections'
        )
      ).rows[0]?.revocation_secret;
      expect(typeof secret).toBe('string');
      expect(String(secret)).not.toContain(credential());
      await restart();
      offline(false);
      expect((await send(`/api/v1/account/connection/${link.id}/revoke`, {})).json().state).toBe(
        'revoked'
      );
    }),
  60_000
);

it(
  'cancels a consumed handoff when the response is lost, without orphaning an active device',
  async () =>
    local(async ({ send, loseConsume }) => {
      const issued = await issue();
      loseConsume();
      expect(
        (
          await send('/api/v1/account/connection/connect', {
            authorizationCode: issued.authorizationCode,
            confirmAccountId: accountId
          })
        ).statusCode
      ).toBe(409);
      const row = (
        await world.pool.query(
          'SELECT d.blocked_at FROM identity_pairing_invitations i JOIN identity_login_devices d ON d.id=i.consumed_device_id WHERE i.id=$1',
          [issued.invitationId]
        )
      ).rows[0];
      expect(row.blocked_at).not.toBeNull();
      expect((await send('/api/v1/account/connection')).json().connections).toEqual([]);
    }),
  60_000
);

it(
  'observes Web device revocation and refuses replay and management escalation',
  async () =>
    local(async ({ send, credential }) => {
      const issued = await issue();
      const body = { authorizationCode: issued.authorizationCode, confirmAccountId: accountId };
      expect((await send('/api/v1/account/connection/connect', body)).statusCode).toBe(200);
      expect((await send('/api/v1/account/connection/connect', body)).statusCode).toBe(409);
      const link = (await send('/api/v1/account/connection')).json().connections[0];
      expect(
        (
          await world.app.inject({
            url: '/api/v1/identity/roles-governance',
            headers: {
              authorization: `Bearer ${credential()}`,
              'x-keeco-credential-audience': 'management'
            }
          })
        ).statusCode
      ).toBeGreaterThanOrEqual(400);
      expect(
        (
          await world.app.inject({
            method: 'POST',
            url: `/api/v1/account/device-access/${link.deviceId}/revoke`,
            headers: { cookie, origin: cloudOrigin, host: new URL(cloudOrigin).host }
          })
        ).statusCode
      ).toBe(200);
      // Re-enabling a device row never resurrects a revoked credential generation.
      await world.app.inject({
        method: 'POST',
        url: `/api/v1/account/devices/${link.deviceId}`,
        headers: { cookie },
        payload: { action: 'allow' }
      });
      expect(
        (
          await world.app.inject({
            method: 'POST',
            url: '/api/v1/device-access/identity',
            headers: { authorization: `Bearer ${credential()}` }
          })
        ).statusCode
      ).toBe(401);
      expect((await send('/api/v1/account/connection')).json().connections).toEqual([]);
    }),
  60_000
);

it('can cancel a local association after keyring recovery without remote consumption', async () =>
  local(async ({ send, credential, loseKeyAfterAssociation, restoreKey }) => {
    const issued = await issue();
    loseKeyAfterAssociation();
    expect(
      (
        await send('/api/v1/account/connection/connect', {
          authorizationCode: issued.authorizationCode,
          confirmAccountId: accountId
        })
      ).statusCode
    ).toBe(409);
    const unavailable = await send('/api/v1/account/connection');
    expect(unavailable.statusCode, unavailable.body).toBe(503);
    expect(unavailable.json()).toMatchObject({ error: { code: 'SERVICE_UNAVAILABLE' } });
    expect(credential()).toBe('');
    restoreKey();
    const recovered = await send('/api/v1/account/connection');
    expect(recovered.statusCode, recovered.body).toBe(200);
    const link = recovered.json().connections[0];
    expect(link).toMatchObject({ state: 'connecting', deviceId: null });
    expect(credential()).toBe('');
    expect((await send(`/api/v1/account/connection/${link.id}/revoke`, {})).json().state).toBe(
      'revoked'
    );
    expect(
      (
        await world.pool.query(
          'SELECT consumed_device_id FROM identity_pairing_invitations WHERE id=$1',
          [issued.invitationId]
        )
      ).rows[0].consumed_device_id
    ).toBeNull();
  }));

it('connects and revokes an authoritative historical account without rewriting its keys', async () =>
  local(async ({ send, restart }) => {
    const issued = await issue(legacyCookie);
    const body = { authorizationCode: issued.authorizationCode, confirmAccountId: legacyAccountId };
    expect((await send('/api/v1/account/connection/preview', body)).json()).toMatchObject({
      accountId: legacyAccountId,
      tenantId: 'legacy-cloud'
    });
    const connected = await send('/api/v1/account/connection/connect', body);
    expect(connected.statusCode, connected.body).toBe(200);
    await restart();
    const link = (await send('/api/v1/account/connection')).json().connections[0];
    expect(link).toMatchObject({
      accountId: legacyAccountId,
      availability: 'available',
      enterprises: [{ id: 'legacy-cloud', name: 'Legacy enterprise' }]
    });
    expect((await send(`/api/v1/account/connection/${link.id}/revoke`, {})).json().state).toBe(
      'revoked'
    );
  }));

it('refuses Web authorization without a cookie or from another origin', async () => {
  expect(
    (
      await world.app.inject({
        method: 'POST',
        url: '/api/v1/account/device-access',
        headers: { cookie, origin: 'https://unrelated.test' }
      })
    ).statusCode
  ).toBe(403);
  expect(
    (await world.app.inject({ method: 'POST', url: '/api/v1/account/device-access' })).statusCode
  ).toBe(401);
});

it('issues Web invitations at the canonical origin of a trusted HTTPS proxy', async () => {
  const request = {
    method: 'POST' as const,
    url: '/api/v1/account/device-access',
    headers: {
      cookie,
      host: 'keeco.internal:4310',
      origin: 'https://keeco.example.test',
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'keeco.example.test:443'
    }
  };
  const issued = await world.app.inject({ ...request, remoteAddress: '127.0.0.1' });
  expect(issued.statusCode, issued.body).toBe(200);
  expect(readConnectionCode(issued.json().qrCode)).toMatchObject({
    kind: 'account',
    origin: 'https://keeco.example.test'
  });
  const refused = await world.app.inject({ ...request, remoteAddress: '192.0.2.10' });
  expect(refused.statusCode).toBe(403);
});

it('passes the authenticated Web session to the device connector for current and historical accounts', async () => {
  for (const sessionCookie of [cookie, legacyCookie]) {
    const response = await world.app.inject({
      url: '/api/v1/connections',
      headers: { cookie: sessionCookie }
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().connections).toBeInstanceOf(Array);
    expect(connectionsListSchema.safeParse(response.json()).success).toBe(true);
  }
});

const webAuthorization = (action: string, payload: object, sessionCookie = cookie) =>
  world.app.inject({
    method: 'POST',
    url: `/api/v1/account/device-authorization/${action}`,
    payload,
    headers: { cookie: sessionCookie, host: new URL(cloudOrigin).host, origin: cloudOrigin }
  });

it(
  'shows only the human code locally, requires Web confirmation and connects through the existing device authority',
  async () =>
    local(async ({ send, restart }) => {
      const started = await send('/api/v1/account/connection/authorization/start', {
        origin: cloudOrigin
      });
      expect(started.statusCode, started.body).toBe(200);
      const view = started.json();
      expect(view.userCode).toMatch(/^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/);
      expect(view).not.toHaveProperty('secret');
      expect(view.verificationUrl).toBe(`${cloudOrigin}/device/authorize`);
      expect((await send('/api/v1/account/connection/authorization/status', {})).json().state).toBe(
        'pending'
      );
      const preview = await webAuthorization('inspect', { code: view.userCode.toLowerCase() });
      expect(preview.statusCode, preview.body).toBe(200);
      expect(preview.json()).toMatchObject({
        accountId,
        deviceName: 'KeeCo 桌面应用',
        approved: false
      });
      expect(
        (
          await webAuthorization('approve', {
            code: view.userCode,
            confirmAccountId: legacyAccountId
          })
        ).statusCode
      ).toBe(409);
      expect(
        (await webAuthorization('approve', { code: view.userCode, confirmAccountId: accountId }))
          .statusCode
      ).toBe(200);
      expect(
        (await webAuthorization('approve', { code: view.userCode, confirmAccountId: accountId }))
          .statusCode
      ).toBe(409);
      const completed = await send('/api/v1/account/connection/authorization/status', {});
      expect(completed.statusCode, completed.body).toBe(200);
      expect(completed.json().state).toBe('connected');
      expect((await send('/api/v1/account/connection/authorization/status', {})).json().state).toBe(
        'connected'
      );
      await restart();
      const connection = (await send('/api/v1/account/connection')).json().connections[0];
      expect(connection).toMatchObject({ accountId, availability: 'available' });
      expect(
        (await send(`/api/v1/account/connection/${connection.id}/revoke`, {})).json().state
      ).toBe('revoked');
    }),
  60000
);

it(
  'cancels an approved but unconsumed handoff and prevents human-code credential exchange',
  async () =>
    local(async ({ send }) => {
      const view = (
        await send('/api/v1/account/connection/authorization/start', { origin: cloudOrigin })
      ).json();
      expect(
        (await webAuthorization('approve', { code: view.userCode, confirmAccountId: accountId }))
          .statusCode
      ).toBe(200);
      const codeAlone = await world.app.inject({
        method: 'POST',
        url: '/api/v1/device-access/preview',
        payload: { code: view.userCode.replaceAll('-', '') }
      });
      expect(codeAlone.statusCode).toBe(403);
      expect((await send('/api/v1/account/connection/authorization/cancel', {})).json().state).toBe(
        'canceled'
      );
      expect((await send('/api/v1/account/connection/authorization/status', {})).json().state).toBe(
        'idle'
      );
      expect((await webAuthorization('inspect', { code: view.userCode })).statusCode).toBe(409);
      expect((await send('/api/v1/account/connection')).json().connections).toEqual([]);
    }),
  60000
);

it(
  'expires a pending code and requires same-origin authenticated Web approval',
  async () =>
    local(async ({ send }) => {
      const view = (
        await send('/api/v1/account/connection/authorization/start', { origin: cloudOrigin })
      ).json();
      const payload = { code: view.userCode, confirmAccountId: accountId };
      expect(
        (
          await world.app.inject({
            method: 'POST',
            url: '/api/v1/account/device-authorization/approve',
            payload,
            headers: { cookie, origin: 'https://other.example.test' }
          })
        ).statusCode
      ).toBe(403);
      expect((await webAuthorization('approve', payload, '')).statusCode).toBe(401);
      await world.pool.query(
        "UPDATE identity_device_authorization_requests SET expires_at=now()-interval '1 second' WHERE approved_account_id IS NULL"
      );
      expect((await webAuthorization('inspect', { code: view.userCode })).statusCode).toBe(409);
      expect((await send('/api/v1/account/connection/authorization/status', {})).json().state).toBe(
        'expired'
      );
      await send('/api/v1/account/connection/authorization/cancel', {});
    }),
  60000
);
