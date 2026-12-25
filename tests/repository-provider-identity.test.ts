import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { credentialKey } from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  ConnectionAuthService,
  ConnectorRegistry,
  EgressService,
  openSqliteConnectionCoreStore,
  createDeviceCodeAuthMethod,
  createOAuthPkceAuthMethod,
  type AuthorizedFetch
} from '@keeco/connections';
import type { Principal } from '@keeco/contracts';
import { githubProviderDefinition } from '../packages/plugins/src/modules/github/provider.js';
import { giteeProviderDefinition } from '../packages/plugins/src/modules/gitee/provider.js';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const definitions = [githubProviderDefinition, giteeProviderDefinition];
const responseOf = (body: unknown) =>
  new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json' }
  });

for (const define of definitions) {
  describe(`${define().id} external identity`, () => {
    const endpoint =
      define().id === 'github' ? 'https://api.github.com/user' : 'https://gitee.com/api/v5/user';
    const account = (body: unknown) => {
      const fetch: AuthorizedFetch = Object.assign(
        async (input: string | URL | Request) => {
          expect(String(input)).toBe(endpoint);
          return responseOf(body);
        },
        { boundOrigins: [new URL(endpoint).origin] }
      );
      return define().hooks.accountInfo!(fetch, {
        attemptId: newEntityId(),
        authMethod: 'oauth-pkce',
        app: null,
        requestedScopes: [],
        grantedScopes: [],
        expiresAt: null,
        signal: new AbortController().signal
      });
    };

    it('keeps the numeric subject when the login changes', async () => {
      expect(await account({ id: 123, login: 'original' })).toEqual({
        subject: '123',
        label: 'original'
      });
      expect(await account({ id: 123, login: 'renamed' })).toEqual({
        subject: '123',
        label: 'renamed'
      });
    });
    it.each([undefined, null, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '123', true])(
      'rejects invalid numeric subject %s without falling back to login',
      async (id) => {
        await expect(
          account({ id, login: 'valid-login', token: 'private-provider-value' })
        ).rejects.toThrow();
      }
    );
    it.each([null, [], 'private-provider-value', { id: 123 }, { id: 123, login: '' }])(
      'rejects malformed account response %# without exposing its body',
      async (body) => {
        const pending = account(body);
        await expect(pending).rejects.toThrow();
        await expect(pending).rejects.not.toThrow('private-provider-value');
      }
    );

    async function fixture() {
      const root = await mkdtemp(join(tmpdir(), 'keeco-provider-identity-'));
      cleanup.push(() => rm(root, { recursive: true, force: true }));
      const database = await SqliteDatabase.open(join(root, 'owner.sqlite'));
      cleanup.push(() => database.close());
      const core = await openSqliteConnectionCoreStore(database);
      const credentials = await openSqliteCredentialStore(
        database,
        new SecretsBox({ masterKey: generateMasterKey() })
      );
      const context = new Context();
      cleanup.push(() => context.fiber.dispose());
      const registry = new ConnectorRegistry();
      let body: unknown = { id: 123, login: 'original' };
      // Only the remote HTTP transport is deterministic; auth, egress and storage are real.
      const provider = define();
      registry.provider({
        ...provider,
        transport: {
          async prepare() {
            return {
              async send(request) {
                if (request.url === provider.endpoints.token) {
                  const params = new URLSearchParams(await request.text());
                  expect(params.get('grant_type')).toBe('authorization_code');
                  expect(params.get('code_verifier')).toBeTruthy();
                  return responseOf({ access_token: `isolated-${params.get('code')}` });
                }
                expect(request.url).toBe(endpoint);
                expect(request.headers.get('authorization')).toMatch(/^Bearer isolated-/);
                return responseOf(body);
              }
            };
          }
        }
      });
      registry.authMethod(createDeviceCodeAuthMethod());
      registry.authMethod(createOAuthPkceAuthMethod());
      const scope = { tenantId: newEntityId(), userId: newEntityId() };
      const principal: Extract<Principal, { kind: 'local-owner' }> = {
        kind: 'local-owner',
        ownerId: newEntityId(),
        deviceId: newEntityId(),
        scope,
        proof: { kind: 'loopback', channel: 'loopback', verifiedAt: new Date().toISOString() }
      };
      const app = await core.saveApp({
        providerId: provider.id,
        appType: 'personal',
        clientType: 'public',
        clientId: 'isolated-client',
        tenantId: scope.tenantId,
        redirectUris: ['http://127.0.0.1/api/v1/connections/oauth/callback'],
        owner: { kind: 'local-owner', id: principal.ownerId }
      });
      const auth = new ConnectionAuthService({
        registry,
        store: core,
        credentials,
        egress: new EgressService(context),
        hostFacts: {
          profile: 'desktop',
          platform: 'darwin',
          arch: 'arm64',
          publicIngress: false,
          loopbackCallback: true,
          keystore: 'keychain',
          clis: {}
        }
      });
      cleanup.push(() => auth.close());
      const authorize = async (code: string, connectionId?: string) => {
        const { step } = await auth.begin({
          scope,
          principal,
          initiatorKind: 'local-owner',
          providerId: provider.id,
          appId: app.appId,
          requestedScopes: [provider.id === 'github' ? 'repo' : 'projects'],
          ...(connectionId ? { connectionId } : {})
        });
        if (step.kind !== 'open-url') throw new Error('Expected OAuth authorization');
        const state = new URL(step.url).searchParams.get('state')!;
        return auth.continueByState(state, { state, code });
      };
      return {
        core,
        credentials,
        scope,
        authorize,
        body(value: unknown) {
          body = value;
        }
      };
    }

    it('does not publish a connection when the provider has no stable subject', async () => {
      const f = await fixture();
      f.body({ login: 'valid-login' });
      await expect(f.authorize('original')).rejects.toMatchObject({
        code: 'account_info_failed'
      });
      expect(await f.core.listConnections(f.scope.tenantId, f.scope.userId)).toEqual([]);
    });

    it('preserves the original connection and credential on invalid identity or account substitution', async () => {
      const f = await fixture();
      const first = await f.authorize('original');
      if (!first.completed) throw new Error('Expected completed connection');
      const id = first.connection.connectionId;
      const original = await f.core.connectionOf(id);
      for (const [body, code] of [
        [{ login: 'original' }, 'account_info_failed'],
        [{ id: 456, login: 'original' }, 'connection_conflict']
      ] as const) {
        f.body(body);
        await expect(f.authorize('replacement', id)).rejects.toMatchObject({ code });
        expect(await f.core.connectionOf(id)).toEqual(original);
        expect(
          await f.credentials.readRecord(f.scope.tenantId, credentialKey('connection', id))
        ).toMatchObject({ token: 'isolated-original', externalAccountId: '123' });
      }
      f.body({ id: 123, login: 'renamed' });
      const renewed = await f.authorize('renewed', id);
      expect(renewed).toMatchObject({
        completed: true,
        connection: {
          connectionId: id,
          credentialRevision: 2,
          externalAccountId: first.connection.externalAccountId,
          displayLabel: 'renamed'
        }
      });
    });
  });
}
