import { repositoryProtocol } from '@keeco/plugins/composition/repository-protocols';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import type { Decision, HostFacts, Principal } from '@keeco/contracts';
import {
  ConnectionAuthService,
  ConnectionInvocationService,
  ConnectorRegistry,
  createConnectionsPlugin,
  EgressService,
  openSqliteConnectionCoreStore,
  createOAuthPkceAuthMethod
} from '@keeco/connections';
import { createRepositoryReadConnector } from '@keeco/repository-hosting';
import { InMemoryCredentialStore } from '@keeco/credentials';
import { openComposition, personalLocalProfile, shippedDeclaration } from '@keeco/plugins';
import {
  createGithubProviderPlugin,
  githubProviderDefinition
} from '../packages/plugins/src/modules/github/provider.js';
import {
  createGiteeProviderPlugin,
  giteeProviderDefinition
} from '../packages/plugins/src/modules/gitee/provider.js';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

for (const provider of ['github', 'gitee'] as const) {
  describe(`${provider} governed native repository call`, () => {
    const definition =
      provider === 'github' ? githubProviderDefinition() : giteeProviderDefinition();

    it('offers browser OAuth first and omits manual token entry', () => {
      expect(definition.authMethods).toEqual(
        provider === 'github' ? ['oauth-pkce', 'device-code'] : ['oauth-pkce']
      );
    });

    it('activates the shipped OAuth plugin with only the repository-scoped adapter', async () => {
      const ctx = new Context();
      const host = openComposition(ctx, personalLocalProfile);
      cleanup.push(
        () => ctx.fiber.dispose(),
        () => host.dispose()
      );
      const oauth = {
        clientId: 'local-test',
        clientSecret: 'fixture',
        redirectUri: `http://127.0.0.1/integrations/connections/${provider}/callback`,
        ...(provider === 'github' && { githubAppSlug: 'local-test' })
      };
      await host.mountAll([
        {
          name: '@keeco/plugins/connections',
          plugin: createConnectionsPlugin({ store: new InMemoryCredentialStore() })
        },
        {
          name: `@keeco/plugins/${provider}`,
          plugin:
            provider === 'github'
              ? createGithubProviderPlugin({ oauth })
              : createGiteeProviderPlugin({ oauth })
        }
      ]);
      host.verifyCapabilities([`keeco-connectors-${provider}`], shippedDeclaration(provider));
      expect(ctx.connections.registry.connectorOf(provider)).toBeTruthy();
      expect(ctx.connections.registry.connectorOf(`${provider}-repository`)).toBeNull();
    });

    async function fixture(grantedScopes = [provider === 'github' ? 'repo' : 'projects']) {
      const root = await mkdtemp(join(tmpdir(), 'keeco-native-repository-'));
      cleanup.push(() => rm(root, { force: true, recursive: true }));
      const database = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
      cleanup.push(() => database.close());
      const core = await openSqliteConnectionCoreStore(database);
      const credentials = await openSqliteCredentialStore(
        database,
        new SecretsBox({ masterKey: generateMasterKey() })
      );
      const context = new Context();
      cleanup.push(() => context.fiber.dispose());
      const egress = new EgressService(context);
      const registry = new ConnectorRegistry();
      const endpoint =
        provider === 'github' ? 'https://api.github.com' : 'https://gitee.com/api/v5';
      const state = {
        allowed: true,
        effects: 0,
        sent: [] as Request[],
        onPrepare: async () => {},
        redirect: false
      };
      const withdraw = registry.provider({
        ...definition,
        transport: {
          async prepare() {
            await state.onPrepare();
            return {
              async send(request) {
                state.sent.push(request);
                if (request.url === definition.endpoints.token) {
                  const params = new URLSearchParams(await request.text());
                  expect(params.get('code')).toBe('isolated-code');
                  return Response.json({ access_token: 'isolated-repository-token' });
                }
                if (request.url === `${endpoint}/user`) {
                  // GitHub rejects identity requests without an application User-Agent.
                  if (provider === 'github' && !request.headers.get('user-agent'))
                    return new Response(null, { status: 403 });
                  return Response.json({ id: 123, login: 'owner' });
                }
                if (request.url === `${endpoint}/repos/org/source/pulls/12`)
                  return Response.json({
                    number: 12,
                    title: 'Review',
                    state: 'open',
                    head: { sha: 'a'.repeat(40) },
                    base: { sha: 'b'.repeat(40) }
                  });
                if (
                  new URL(request.url).pathname ===
                  `${new URL(endpoint).pathname.replace(/\/$/, '')}/repos/org/source/pulls/12/files`
                )
                  return Response.json([]);
                if (request.url !== `${endpoint}/repos/org/source`)
                  throw new Error('Unexpected provider endpoint');
                return state.redirect
                  ? new Response(null, {
                      status: 302,
                      headers: { location: `${endpoint}/redirect-target` }
                    })
                  : Response.json({
                      id: 12,
                      owner: { login: 'org' },
                      name: 'source',
                      private: true,
                      token: 'must-not-escape'
                    });
              }
            };
          }
        }
      });
      registry.connector(createRepositoryReadConnector(repositoryProtocol(provider)));
      registry.authMethod(createOAuthPkceAuthMethod());
      const hostFacts: HostFacts = {
        profile: 'desktop',
        platform: 'darwin',
        arch: 'arm64',
        publicIngress: false,
        loopbackCallback: true,
        keystore: 'keychain',
        clis: {}
      };
      const scope = { tenantId: newEntityId(), userId: newEntityId() };
      const principal: Extract<Principal, { kind: 'local-owner' }> = {
        kind: 'local-owner',
        ownerId: newEntityId(),
        deviceId: newEntityId(),
        scope,
        proof: { kind: 'loopback', channel: 'loopback', verifiedAt: new Date().toISOString() }
      };
      const app = await core.saveApp({
        providerId: provider,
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
        hostFacts,
        egress
      });
      cleanup.push(() => auth.close());
      const start = await auth.begin({
        providerId: provider,
        appId: app.appId,
        principal,
        scope,
        initiatorKind: 'local-owner',
        requestedScopes: grantedScopes
      });
      if (start.step.kind !== 'open-url') throw new Error('Expected OAuth authorization');
      const callbackState = new URL(start.step.url).searchParams.get('state')!;
      const complete = await auth.continueByState(callbackState, {
        state: callbackState,
        code: 'isolated-code'
      });
      if (!complete.completed) throw new Error('Connection required');
      state.sent.length = 0;
      const connectionId = complete.connection.connectionId;
      const authorizationRequests: string[] = [];
      const service = new ConnectionInvocationService({
        registry,
        store: core,
        credentials,
        hostFacts,
        egress,
        authorization: {
          async authorize(request): Promise<Decision> {
            authorizationRequests.push(request.resource.type);
            return state.allowed
              ? {
                  effect: 'allow',
                  decisionId: newEntityId(),
                  policyVersion: 'isolated',
                  expiresAt: null,
                  obligations: []
                }
              : { effect: 'deny', decisionId: newEntityId(), reason: 'isolated_refusal' };
          }
        }
      });
      const invokeOperation = (
        operationId: string,
        input: Record<string, unknown>,
        version = '2.0.0'
      ) =>
        service.invoke({
          scope,
          principal,
          connectionId,
          connectorId: `${provider}-repository`,
          operationId,
          input,
          call: { runId: 'isolated-run', callId: 'isolated-call', operationVersion: version },
          markEffectStarted() {
            state.effects++;
          }
        });
      const invoke = (version = '2.0.0') =>
        invokeOperation('repository', { owner: 'org', repo: 'source' }, version);
      return {
        core,
        egress,
        state,
        invoke,
        invokeOperation,
        connectionId,
        withdraw,
        authorizationRequests
      };
    }

    it('injects the token only at egress and records the governed operation', async () => {
      const f = await fixture();
      const result = await f.invoke();
      expect(result.output).toMatchObject({
        repository: { externalId: '12', fullName: 'org/source' }
      });
      expect(JSON.stringify(result)).not.toMatch(/must-not-escape|isolated-repository-token/);
      expect(f.state.sent).toHaveLength(1);
      expect(f.state.sent[0]!.headers.get('authorization')).toBe(
        'Bearer isolated-repository-token'
      );
      expect(new Set(f.authorizationRequests)).toEqual(new Set([`${provider}.repository`]));
      const audit = f.egress.auditLog().filter((entry) => entry.activity === 'agent-call');
      expect(audit).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            connectionId: f.connectionId,
            providerId: provider,
            operation: 'repository',
            operationVersion: '2.0.0',
            status: 200,
            outcome: 'response'
          })
        ])
      );
      expect(JSON.stringify(audit)).not.toContain('isolated-repository-token');
    });

    it('refuses insufficient scopes before outbound work', async () => {
      const f = await fixture([]);
      await expect(f.invoke()).rejects.toMatchObject({ code: 'connection_scope' });
      expect(f.state.sent).toEqual([]);
    });

    it('refuses denied authority before outbound work', async () => {
      const f = await fixture();
      f.state.allowed = false;
      await expect(f.invoke()).rejects.toMatchObject({ code: 'authorization_refused' });
      expect(f.state.sent).toEqual([]);
    });

    it('rechecks revocation after transport preparation and before sending the token', async () => {
      const f = await fixture();
      f.state.onPrepare = async () => {
        await f.core.beginRevocation(f.connectionId);
      };
      await expect(f.invoke()).rejects.toMatchObject({ code: 'connection_reauth' });
      expect(f.state.sent).toEqual([]);
    });

    it('refuses unloaded providers and outdated operation semantics', async () => {
      const f = await fixture();
      await expect(f.invoke('1.0.0')).rejects.toMatchObject({
        code: 'connector_operation_updated'
      });
      f.withdraw();
      await expect(f.invoke()).rejects.toMatchObject({ code: 'provider_missing' });
      expect(f.state.sent).toEqual([]);
    });

    it('does not follow redirects even to another allowed provider endpoint', async () => {
      const f = await fixture();
      f.state.redirect = true;
      await expect(f.invoke()).rejects.toMatchObject({ code: 'connector_invocation_failed' });
      expect(f.state.sent).toHaveLength(1);
      expect(f.state.sent[0]!.url).toContain('/repos/org/source');
    });

    it.each([false, true])(
      'governs each pull-file request and stops after revocation (revoked=%s)',
      async (revoked) => {
        const f = await fixture();
        let prepared = 0;
        f.state.onPrepare = async () => {
          if (++prepared === 2 && revoked) await f.core.beginRevocation(f.connectionId);
        };
        const pending = f.invokeOperation('pull-files', {
          owner: 'org',
          repo: 'source',
          number: 12,
          head: 'a'.repeat(40),
          base: 'b'.repeat(40)
        });
        if (revoked) {
          await expect(pending).rejects.toMatchObject({ code: 'connection_reauth' });
          expect(f.state.sent).toHaveLength(1);
        } else {
          expect((await pending).output).toMatchObject({ files: [], incomplete: false });
          expect(f.state.sent).toHaveLength(3);
          expect(
            f.egress
              .auditLog()
              .filter((entry) => entry.activity === 'agent-call' && entry.outcome === 'response')
              .map((entry) => entry.operation)
          ).toEqual(['pull-files', 'pull-files', 'pull-files']);
        }
        expect(f.state.effects).toBe(0);
      }
    );
  });
}
