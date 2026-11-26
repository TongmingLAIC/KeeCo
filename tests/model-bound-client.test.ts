import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createPersonalLocalModelClient } from '@keeco/execution-plane';
import { newEntityId } from '@keeco/ids';
import type { ModelGenerateRequest } from '@keeco/agent-protocol';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  InMemoryModelCatalogStore,
  ModelCatalogService,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  createBoundModelClient,
  createDatabaseModelClient,
  createDispatchModelClient,
  resolveAuthorizedModel,
  withModelInputValidation,
  type CatalogActor,
  type ModelCatalogStore
} from '@keeco/model-gateway';

/**
 * E01 round-2 defect 3: model client configuration and the bound client's
 * semantics, verified against LOCAL loopback HTTP servers only — no shared
 * PG, no real provider. Asserts the outgoing wire body (max_tokens), timeout
 * behavior, single-resolution semantics of createBoundModelClient, and pure
 * credential rotation at the call boundary.
 */

interface Captured {
  url: string;
  auth: string | null;
  body: Record<string, unknown>;
}

const servers: Server[] = [];

async function loopbackProvider(options: { delayMs?: number } = {}): Promise<{
  baseUrl: string;
  requests: Captured[];
}> {
  const requests: Captured[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      requests.push({
        url: request.url ?? '',
        auth: request.headers.authorization ?? null,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
      });
      const finish = () =>
        respondJson(response, {
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'loopback says hi' },
              finish_reason: 'stop'
            }
          ],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
        });
      if (options.delayMs) setTimeout(finish, options.delayMs);
      else finish();
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, requests };
}

function respondJson(response: ServerResponse, body: unknown): void {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        })
    )
  );
});

const ADMIN: CatalogActor = {
  tenantId: 't1',
  userId: 'admin-1',
  admin: true,
  managementScope: 'platform'
};
const USER_A: CatalogActor = { tenantId: 't1', userId: 'user-a', admin: false };

async function makeCatalog(): Promise<{
  store: ModelCatalogStore;
  service: ModelCatalogService;
  credentials: ProviderCredentialResolver;
}> {
  const store = new InMemoryModelCatalogStore();
  const credentials = new ProviderCredentialResolver(
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const service = new ModelCatalogService(
    store,
    credentials,
    new ProviderProbe({ store, credentials, fetchImpl: fetch }),
    new TenantScopeModelAccessPolicy(store)
  );
  return { store, service, credentials };
}

async function seed(
  service: ModelCatalogService,
  provider: { baseUrl: string; apiKey: string; providerKey?: string },
  model: { modelId: string; upstreamModelId?: string } = { modelId: 'gpt-loopback' }
): Promise<{ providerId: string }> {
  const created = await service.createProvider(ADMIN, {
    providerKey: provider.providerKey ?? 'loopback-main',
    name: 'Loopback',
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    rpmLimit: null,
    tpmLimit: null
  });
  await service.createModel(ADMIN, {
    providerId: created.id,
    modelId: model.modelId,
    legacyModelIds: [],
    upstreamModelId: model.upstreamModelId ?? `${model.modelId}-upstream`,
    name: model.modelId,
    protocol: 'openai.chat'
  });
  return { providerId: created.id };
}

const generate = (client: ReturnType<typeof createDatabaseModelClient>) =>
  client.generate({ transcript: [{ role: 'user', content: 'hello' }], tools: [] });

describe('database/bound model clients over a loopback provider', () => {
  it.each(['bound', 'personal', 'composed', 'fallback'] as const)(
    'validates extracted text at final dispatch without rereading unused bytes in the %s client',
    async (kind) => {
      const { service, store, credentials } = await makeCatalog();
      const provider = await loopbackProvider();
      await seed(service, { baseUrl: provider.baseUrl, apiKey: 'isolated-text' });
      const policy = new TenantScopeModelAccessPolicy(store);
      const principal = { tenantId: 't1', userId: 'user-a' };
      const binding = await resolveAuthorizedModel(store, policy, principal, 'gpt-loopback');
      let reads = 0,
        validations = 0,
        dispatchChecks = 0,
        denied = false,
        revokeAfterRead = false;
      const read = async () => {
        if (denied) throw new Error('original_text_source_revoked');
        reads++;
        if (revokeAfterRead) denied = true;
        return {
          kind: 'inline' as const,
          mediaType: 'text/plain',
          data: Buffer.from('source text').toString('base64')
        };
      };
      const validateResourceInputs = async () => {
        validations++;
        if (denied) throw new Error('original_text_source_revoked');
      };
      const client =
        kind !== 'personal' && kind !== 'composed'
          ? createBoundModelClient({
              binding,
              credentials,
              resolveMedia: read,
              ...(kind === 'bound' ? { validateResourceInputs } : {})
            })
          : createPersonalLocalModelClient({
              store,
              credentials,
              policy,
              principal,
              readMedia: read,
              validateInput: validateResourceInputs,
              composeClient: (local) =>
                kind === 'composed'
                  ? createBoundModelClient({ binding, credentials, resolveMedia: read })
                  : local
            });
      const request: ModelGenerateRequest = {
        transcript: [
          {
            role: 'user',
            content: 'source text',
            contentParts: [
              {
                type: 'text',
                text: 'source text',
                source: {
                  kind: 'attachment',
                  attachmentId: newEntityId(),
                  mediaType: 'text/plain',
                  digest: `sha256:${'a'.repeat(64)}`,
                  processing: 'plain-text-v1'
                }
              }
            ]
          }
        ],
        tools: [],
        beforeDispatch: async () => {
          dispatchChecks++;
        }
      };
      await client.generate(request);
      expect(reads).toBe(kind === 'fallback' || kind === 'composed' ? 3 : 1);
      expect(dispatchChecks).toBeGreaterThan(0);
      if (kind !== 'fallback') expect(validations).toBe(dispatchChecks);
      else expect(validations).toBe(0);
      expect(provider.requests).toHaveLength(1);
      expect(JSON.stringify(provider.requests[0]!.body)).toContain('source text');
      revokeAfterRead = true;
      await expect(client.generate(request)).rejects.toThrow('original_text_source_revoked');
      expect(provider.requests).toHaveLength(1);
    }
  );

  it.each(['validator', 'principal', 'interposed'] as const)(
    'preserves a separate outer input fence when the %s differs',
    async (difference) => {
      const { service, store, credentials } = await makeCatalog();
      const provider = await loopbackProvider();
      await seed(service, { baseUrl: provider.baseUrl, apiKey: 'isolated-input-fence' });
      const principal = { tenantId: 't1', userId: 'user-a' };
      let outerDenied = false;
      const seen: string[] = [];
      const validateInput = async (who: typeof principal) => {
        seen.push(who.userId);
        if (outerDenied && who.userId === 'outer-user') throw new Error('outer_source_denied');
      };
      const local = createDispatchModelClient({
        store,
        credentials,
        policy: new TenantScopeModelAccessPolicy(store),
        fallbackPrincipal: principal,
        resolveDefaultIdentifier: async () => 'gpt-loopback',
        validateInput
      });
      const outer = withModelInputValidation(
        difference === 'interposed'
          ? {
              id: local.id,
              generate: (request) => {
                const previous = request.beforeDispatch!;
                return local.generate({
                  ...request,
                  beforeDispatch: async (current, signal) => previous(current, signal)
                });
              }
            }
          : local,
        {
          fallbackPrincipal:
            difference === 'principal' ? { ...principal, userId: 'outer-user' } : principal,
          validateInput:
            difference === 'validator'
              ? async (who) => {
                  if (outerDenied) throw new Error('outer_source_denied');
                  await validateInput(who);
                }
              : validateInput
        }
      );
      let dispatchChecks = 0;
      const request: ModelGenerateRequest = {
        transcript: [{ role: 'user', content: 'check separate fences' }],
        tools: [],
        beforeDispatch: async () => {
          dispatchChecks++;
        }
      };
      await outer.generate(request);
      expect(dispatchChecks).toBeGreaterThan(0);
      expect(seen).toHaveLength(dispatchChecks * 2);
      if (difference === 'principal') expect(seen).toContain('outer-user');
      if (difference !== 'interposed') {
        outerDenied = true;
        await expect(outer.generate(request)).rejects.toThrow('outer_source_denied');
        expect(provider.requests).toHaveLength(1);
      }
    }
  );

  it('retains the source fence when a trusted dispatch wrapper selects its own client', async () => {
    const { service, store, credentials } = await makeCatalog();
    const provider = await loopbackProvider();
    await seed(service, { baseUrl: provider.baseUrl, apiKey: 'isolated-wrapper-source' });
    const policy = new TenantScopeModelAccessPolicy(store);
    const principal = { tenantId: 't1', userId: 'user-a' };
    const binding = await resolveAuthorizedModel(store, policy, principal, 'gpt-loopback');
    const client = createPersonalLocalModelClient({
      store,
      credentials,
      policy,
      principal,
      validateInput: async () => {
        throw new Error('original_source_denied');
      },
      wrap: () => createBoundModelClient({ binding, credentials })
    });
    await expect(
      client.generate({ transcript: [{ role: 'user', content: 'protected text' }], tools: [] })
    ).rejects.toThrow('original_source_denied');
    expect(provider.requests).toHaveLength(0);
  });

  it('uses the shared output default when legacy maxTokens is configured', async () => {
    const { service, store, credentials } = await makeCatalog();
    const provider = await loopbackProvider();
    await seed(service, { baseUrl: provider.baseUrl, apiKey: 'sk-loop-0001' });
    const client = createDatabaseModelClient({
      store,
      policy: new TenantScopeModelAccessPolicy(store),
      credentials,
      principal: { tenantId: 't1', userId: 'user-a' },
      identifier: 'gpt-loopback',
      maxTokens: 777
    });
    const response = await generate(client);
    expect(response.content).toBe('loopback says hi');
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]!.body).toHaveProperty('max_tokens', 25_600);
    expect(provider.requests[0]!.body['model']).toBe('gpt-loopback-upstream');
  });

  it('applies the caller timeoutMs against a slow loopback server', async () => {
    const { service, store, credentials } = await makeCatalog();
    const provider = await loopbackProvider({ delayMs: 500 });
    await seed(service, { baseUrl: provider.baseUrl, apiKey: 'sk-loop-0002' });
    const client = createDatabaseModelClient({
      store,
      policy: new TenantScopeModelAccessPolicy(store),
      credentials,
      principal: { tenantId: 't1', userId: 'user-a' },
      identifier: 'gpt-loopback',
      timeoutMs: 80
    });
    const started = Date.now();
    await expect(generate(client)).rejects.toMatchObject({ code: 'provider_timeout' });
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('bound client keeps ONE resolution: catalog changes do not reroute it, rotation does re-key it', async () => {
    const { service, store, credentials } = await makeCatalog();
    const original = await loopbackProvider();
    const failover = await loopbackProvider();
    const seeded = await seed(service, {
      baseUrl: original.baseUrl,
      apiKey: 'sk-bound-0001'
    });

    // The single resolution the dispatcher verified.
    const binding = await resolveAuthorizedModel(
      store,
      new TenantScopeModelAccessPolicy(store),
      { tenantId: 't1', userId: 'user-a' },
      'gpt-loopback'
    );
    const bound = createBoundModelClient({
      binding,
      credentials,
      currentProvider: (providerId) => store.getProvider('t1', providerId)
    });

    // Re-route the catalog to a different provider (failover) and rotate the
    // original provider's key AFTER the binding was sealed.
    const failoverProvider = await service.createProvider(ADMIN, {
      providerKey: 'loopback-failover',
      name: 'Failover',
      baseUrl: failover.baseUrl,
      apiKey: 'sk-fail-0003',
      rpmLimit: null,
      tpmLimit: null
    });
    await service.createManualRoute(ADMIN, {
      modelCatalogId: binding.model.id,
      providerId: failoverProvider.id,
      upstreamModelId: 'failover-upstream',
      priority: 300,
      weight: 100,
      complianceTags: []
    });
    await service.updateProvider(ADMIN, seeded.providerId, { apiKey: 'sk-bound-0002' });

    // Bound client: SAME resolution — still the original provider's URL and
    // upstream model (no re-resolution), but the ROTATED key (credentials are
    // read per call at the boundary; rotation is not semantic drift).
    const response = await generate(bound);
    expect(response.content).toBe('loopback says hi');
    expect(original.requests).toHaveLength(1);
    expect(failover.requests).toHaveLength(0);
    expect(original.requests[0]!.url).toBe('/v1/chat/completions');
    expect(original.requests[0]!.auth).toBe('Bearer sk-bound-0002');
    expect(original.requests[0]!.body['model']).toBe('gpt-loopback-upstream');

    // Contrast: the re-resolving database client picks the failover route —
    // exactly the drift the dispatch revalidator must catch by digest.
    const reResolving = createDatabaseModelClient({
      store,
      policy: new TenantScopeModelAccessPolicy(store),
      credentials,
      principal: { tenantId: 't1', userId: 'user-a' },
      identifier: 'gpt-loopback'
    });
    await generate(reResolving);
    expect(failover.requests).toHaveLength(1);
    expect(failover.requests[0]!.body['model']).toBe('failover-upstream');

    // Authorization stays per principal even on the bound path: a fresh
    // resolution for another user of a private model fails closed.
    const ownProvider = await service.createProvider(USER_A, {
      providerKey: 'loopback-mine',
      name: 'Mine',
      baseUrl: original.baseUrl,
      apiKey: 'sk-mine-0004',
      rpmLimit: null,
      tpmLimit: null
    });
    const privateModel = await service.createModel(USER_A, {
      providerId: ownProvider.id,
      modelId: 'private-loopback',
      legacyModelIds: [],
      upstreamModelId: 'private-upstream',
      name: 'Private',
      protocol: 'openai.chat'
    });
    expect(privateModel.ownerUserId).toBe('user-a');
    await expect(
      resolveAuthorizedModel(
        store,
        new TenantScopeModelAccessPolicy(store),
        {
          tenantId: 't1',
          userId: 'user-b'
        },
        'private-loopback'
      )
    ).rejects.toMatchObject({ code: 'model_not_authorized' });
  });
});

/**
 * E01 round-3 defect 2: with an authoritative currentProvider configured, the
 * credential path fails closed. Lookup failure, provider deletion, provider
 * disablement, credential removal and semantic drift each refuse with ZERO
 * external requests — never a silent fallback to the pinned snapshot key, and
 * never a fresh credential sent to a stale address. Pure rotation (previous
 * describe) stays the only authority change that keeps the call flowing.
 */
describe('bound client fails closed when the credential authority degrades (E01 round-3)', () => {
  interface AuthorityOptions {
    status?: 'active' | 'disabled';
    baseUrl?: string;
    /** The authoritative row answers with no stored credential (revoked/cleared). */
    clearCredential?: boolean;
  }

  async function boundFixture(
    options: AuthorityOptions = {},
    readOverride?: (
      providerId: string
    ) => Promise<Awaited<ReturnType<ModelCatalogStore['getProvider']>>>
  ) {
    const { service, store, credentials } = await makeCatalog();
    const provider = await loopbackProvider();
    const seeded = await seed(service, { baseUrl: provider.baseUrl, apiKey: 'sk-authority-0001' });
    // The single resolution the dispatcher verified and sealed.
    const binding = await resolveAuthorizedModel(
      store,
      new TenantScopeModelAccessPolicy(store),
      { tenantId: 't1', userId: 'user-a' },
      'gpt-loopback'
    );
    // Authority changes happen AFTER the binding was sealed.
    if (options.status)
      await service.updateProvider(ADMIN, seeded.providerId, { status: options.status });
    if (options.baseUrl)
      await service.updateProvider(ADMIN, seeded.providerId, {
        baseUrl: options.baseUrl,
        apiKey: 'changed-fixture'
      });
    const read =
      readOverride ??
      (options.clearCredential
        ? async (providerId: string) => {
            const row = await store.getProvider('t1', providerId);
            return row ? { ...row, credentialRef: '' } : null;
          }
        : (providerId: string) => store.getProvider('t1', providerId));
    const bound = createBoundModelClient({ binding, credentials, currentProvider: read });
    return { bound, provider };
  }

  const failureOf = async (
    client: ReturnType<typeof createDatabaseModelClient>
  ): Promise<{ code?: string; message: string }> => {
    const failure = await generate(client).then(
      () => null,
      (error: { code?: string; message: string }) => error
    );
    if (!failure) throw new Error('generate unexpectedly succeeded');
    return failure;
  };

  it('lookup failure refuses with zero requests and leaks no database detail', async () => {
    const { bound, provider } = await boundFixture({}, () =>
      Promise.reject(new Error('ECONNREFUSED postgres://admin:supersecret@db.internal:5432/prod'))
    );
    const failure = await failureOf(bound);
    expect(failure.code).toBe('modelhub_unavailable');
    // The refusal is generic: nothing from the authority's error survives.
    expect(failure.message).not.toContain('supersecret');
    expect(failure.message).not.toContain('postgres://');
    expect(provider.requests).toHaveLength(0);
  });

  it('provider deleted (authoritative row answers null) refuses with zero requests', async () => {
    const { bound, provider } = await boundFixture({}, async () => null);
    const failure = await failureOf(bound);
    expect(failure.code).toBe('model_route_unavailable');
    expect(failure.message).toContain('no longer exists');
    expect(provider.requests).toHaveLength(0);
  });

  it('provider disabled refuses with zero requests', async () => {
    const { bound, provider } = await boundFixture({ status: 'disabled' });
    const failure = await failureOf(bound);
    expect(failure.code).toBe('model_route_unavailable');
    expect(failure.message).toContain('not active');
    expect(provider.requests).toHaveLength(0);
  });

  it('credential removed from the authoritative row refuses with zero requests', async () => {
    const { bound, provider } = await boundFixture({ clearCredential: true });
    const failure = await failureOf(bound);
    expect(failure.code).toBe('modelhub_credential_unavailable');
    expect(failure.message).not.toContain('sk-authority');
    expect(provider.requests).toHaveLength(0);
  });

  it('baseUrl drift on the current row refuses — no fresh credential to a stale address', async () => {
    const { bound, provider } = await boundFixture({
      baseUrl: 'http://127.0.0.1:1/v1-moved'
    });
    const failure = await failureOf(bound);
    expect(failure.code).toBe('model_route_unavailable');
    expect(failure.message).toContain('baseUrl');
    // Nothing left the process: not to the pinned (now stale) address, and
    // not to the drifted one either.
    expect(provider.requests).toHaveLength(0);
  });
});
