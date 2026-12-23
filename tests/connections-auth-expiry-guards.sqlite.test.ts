import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { SqlCredentialStore } from '@keeco/credentials';
import { newEntityId } from '@keeco/ids';
import { applyCredentialsSchema } from '@keeco/local-schema';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import {
  ConnectionAuthService,
  ConnectorRegistry,
  EgressService,
  createOAuthPkceAuthMethod,
  openSqliteConnectionCoreStore
} from '@keeco/connections';
import type { HostFacts, Principal } from '@keeco/contracts';

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function createAuthHarness() {
  let nextTokenPayload: Record<string, unknown> = {};
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/userinfo') {
      res.end(JSON.stringify({ id: 'user-1', label: 'Demo User' }));
      return;
    }
    res.end(JSON.stringify(nextTokenPayload));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP port');
  const origin = `http://127.0.0.1:${address.port}`;

  const dir = await mkdtemp(join(tmpdir(), 'keeco-conn-auth-expiry-'));
  const db = await SqliteDatabase.open(join(dir, 'connections.sqlite'));
  cleanups.push(async () => {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const core = await openSqliteConnectionCoreStore(db);
  await applyCredentialsSchema(db);
  const credentials = new SqlCredentialStore(
    sqliteEngine(db),
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const context = new Context();
  cleanups.push(() => context.fiber.dispose());
  const egress = new EgressService(context);
  const registry = new ConnectorRegistry();
  registry.authMethod(createOAuthPkceAuthMethod());
  registry.provider({
    id: 'demo-oauth',
    title: 'Demo OAuth',
    appTypes: ['personal'],
    clientTypes: ['public'],
    authMethods: ['oauth-pkce'],
    scopes: { read: { title: 'Read', description: 'Read' } },
    hooks: {
      accountInfo: async (fetch) => {
        const res = await fetch(`${origin}/userinfo`);
        const info = (await res.json()) as { id: string; label: string };
        return { subject: info.id, label: info.label };
      }
    },
    endpoints: {
      origins: [origin],
      authorize: `${origin}/authorize`,
      token: `${origin}/token`
    }
  });

  const hostFacts: HostFacts = {
    profile: 'desktop',
    platform: 'linux',
    arch: 'x64',
    publicIngress: false,
    loopbackCallback: true,
    keystore: 'keychain',
    clis: {}
  };
  const scope = { tenantId: newEntityId(), userId: newEntityId() };
  const principal: Principal = {
    kind: 'local-owner',
    ownerId: newEntityId(),
    deviceId: newEntityId(),
    scope,
    proof: { kind: 'loopback', channel: 'loopback', verifiedAt: new Date().toISOString() }
  };
  const appId = newEntityId();
  const nowIso = new Date().toISOString();
  await core.saveApp({
    appId,
    providerId: 'demo-oauth',
    appType: 'personal',
    clientType: 'public',
    tenantId: scope.tenantId,
    ownerUserId: scope.userId,
    owner: { kind: 'local-owner', id: principal.ownerId },
    clientId: 'demo-client',
    redirectUris: ['http://127.0.0.1:4321/callback'],
    status: 'active',
    createdAt: nowIso,
    updatedAt: nowIso
  });

  const auth = new ConnectionAuthService({
    registry,
    store: core,
    credentials,
    hostFacts,
    egress
  });
  cleanups.push(() => auth.close());

  return {
    db,
    core,
    auth,
    scope,
    principal,
    appId,
    setTokenPayload(payload: Record<string, unknown>) {
      nextTokenPayload = payload;
    }
  };
}

describe('ConnectionAuthService expiry and lifetime fail-closed guards', () => {
  it('rejects out-of-range and non-number OAuth expires_in with token_exchange_invalid while allowing valid lifetimes', async () => {
    const h = await createAuthHarness();

    for (const badExpiresIn of [9_000_000_000_000, 'invalid', null]) {
      h.setTokenPayload({ access_token: 'tok-bad', scope: 'read', expires_in: badExpiresIn });
      const started = await h.auth.begin({
        providerId: 'demo-oauth',
        providerAppId: h.appId,
        scope: h.scope,
        principal: h.principal,
        initiatorKind: 'local-owner',
        requestedScopes: ['read']
      });
      if (started.step.kind !== 'open-url') throw new Error('expected open-url step');
      const state = new URL(started.step.url).searchParams.get('state')!;
      await expect(
        h.auth.continueByState(state, { code: 'demo-code', state })
      ).rejects.toMatchObject({ code: 'token_exchange_invalid' });

      const attempt = await h.core.attemptOf(started.attemptId);
      expect(attempt?.status).toBe('failed');
      expect(attempt?.failureCode).toBe('token_exchange_invalid');
    }

    // Positive control: valid positive integer expires_in completes and persists expiresAt.
    for (const expiresIn of [3600, '3600']) {
      h.setTokenPayload({ access_token: 'tok-valid', scope: 'read', expires_in: expiresIn });
      const okStart = await h.auth.begin({
        providerId: 'demo-oauth',
        providerAppId: h.appId,
        scope: h.scope,
        principal: h.principal,
        initiatorKind: 'local-owner',
        requestedScopes: ['read']
      });
      if (okStart.step.kind !== 'open-url') throw new Error('expected open-url step');
      const okState = new URL(okStart.step.url).searchParams.get('state')!;
      const completed = await h.auth.continueByState(okState, {
        code: 'demo-code',
        state: okState
      });
      expect(completed.completed).toBe(true);
      if (completed.completed) {
        const conn = await h.core.connectionOf(completed.connection.connectionId);
        expect(typeof conn?.expiresAt).toBe('string');
        expect(Number.isFinite(Date.parse(conn!.expiresAt!))).toBe(true);
      }
    }
  });

  it('fails closed on corrupted attempt expires_at in SQLite, marking expired and scrubbing secrets', async () => {
    const h = await createAuthHarness();
    for (const corrupted of ['not-a-timestamp', '']) {
      const started = await h.auth.begin({
        providerId: 'demo-oauth',
        providerAppId: h.appId,
        scope: h.scope,
        principal: h.principal,
        initiatorKind: 'local-owner',
        requestedScopes: ['read']
      });

      await h.db.query('UPDATE connection_auth_attempts SET expires_at=? WHERE id=?', [
        corrupted,
        started.attemptId
      ]);

      const viewed = await h.auth.view(started.attemptId, h.scope);
      expect(viewed.status).toBe('expired');

      const remainingSecrets = (await h.db.query('SELECT * FROM credential_records')).rows.filter(
        (row) => JSON.stringify(row).includes(started.attemptId)
      );
      expect(remainingSecrets).toHaveLength(0);
    }
  });
});
