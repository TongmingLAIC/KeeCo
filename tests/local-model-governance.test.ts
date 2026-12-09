import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { creatorDigest } from '@keeco/creator-runtime';
import { openSqliteCreatorStore } from '../apps/api/src/local-creator-store.js';
import { withModelInvocationOrigin, type InvocationContext } from '@keeco/agent-runtime';
import { configSchema } from '@keeco/config';
import {
  ProviderCredentialResolver,
  TenantScopeModelAccessPolicy,
  createModelProviderFetch
} from '@keeco/model-gateway';
import {
  modelOriginForActor,
  createGovernedAdHocModelCall,
  createGovernedDispatchModelClient,
  createPersonalLocalModelClient
} from '@keeco/execution-plane';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { localModelGovernance } from '../apps/api/src/local-data-models.js';

it('enforces durable provider quota on native and auxiliary SQLite model calls while retaining settlement wrappers and traces', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-model-governance-'));
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  let requests = 0,
    wrapped = 0;
  const wire = createServer(async (req, res) => {
    for await (const _chunk of req) {
      /* Drain fixture body. */
    }
    requests++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [
          { message: { role: 'assistant', content: 'fixture reply' }, finish_reason: 'stop' }
        ],
        usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 }
      })
    );
  });
  await new Promise<void>((done) => wire.listen(0, '127.0.0.1', done));
  const config = configSchema.parse({
    personal: {
      dataRoot: root,
      externalAgents: {
        codex: null,
        claudeCode: null,
        opencode: null,
        zcode: null,
        workbuddy: null
      }
    },
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_model_quota'
    },
    artifacts: { directory: join(root, 'attachments') },
    logging: { level: 'silent' }
  });
  const key = randomBytes(32);
  try {
    host = await startPersonalLocal(config, {
      admissionRuns: true,
      userTerminalHome: join(root, 'home'),
      hostKey: {
        id: 'fixture',
        state: async () => 'available',
        current: async () => ({ keyId: 'fixture', key }),
        historical: async () => null,
        close: async () => {}
      }
    });
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `${config.identity.cookieName}=${boot.token}`
    };
    const post = async (url: string, payload: object) => {
      const r = await host!.app.inject({ method: 'POST', url, headers, payload });
      expect(r.statusCode, r.body).toBeLessThan(300);
      return r.json();
    };
    const p = await post('/api/v1/model-providers?scope=own', {
      providerKey: 'quota',
      name: 'Quota fixture',
      baseUrl: `http://127.0.0.1:${(wire.address() as { port: number }).port}/v1`,
      apiKey: 'fixture-only',
      rpmLimit: 1
    });
    const m = await post('/api/v1/models?scope=own', {
      providerId: p.data.id,
      modelId: 'fixture',
      name: 'fixture',
      upstreamModelId: 'fixture',
      protocol: 'openai.chat'
    });
    await post('/api/self/v1/models/default', { defaultModelId: m.data.id });
    const store = host.runtime.context.personalLocalModelCatalog.catalog;
    const principal = { tenantId: boot.owner.tenantId, userId: boot.owner.userId };
    const credentials = new ProviderCredentialResolver(await host.secrets!.box());
    const governance = await localModelGovernance(host.runtime.context.sqliteDatabase);
    const wrap = (
      inner: Parameters<
        NonNullable<Parameters<typeof createPersonalLocalModelClient>[0]['wrap']>
      >[0]
    ) => {
      wrapped++;
      return inner;
    };
    const native = createPersonalLocalModelClient({
      store,
      credentials,
      principal,
      governance: { ...governance, usageMeter: null },
      governedClient: createGovernedDispatchModelClient,
      wrap
    });
    await native.generate({
      transcript: [{ role: 'user', content: 'isolated quota' }],
      tools: [],
      stream: false
    });
    expect(requests).toBe(1);
    expect(wrapped).toBe(1);
    await expect(
      native.generate({ transcript: [], tools: [], stream: false })
    ).rejects.toMatchObject({ code: 'quota_exceeded' });
    const auxiliary = createGovernedAdHocModelCall({
      fetchImpl: createModelProviderFetch({ allowPrivate: true }),
      store,
      credentials,
      policy: new TenantScopeModelAccessPolicy(store, async (actor) => [actor]),
      ...governance,
      usageMeter: null,
      wrap
    });
    await expect(
      auxiliary({
        ...principal,
        modelIdentifier: 'quota/fixture',
        modelCatalogId: m.data.id,
        generate: { transcript: [], tools: [], stream: false }
      })
    ).rejects.toMatchObject({ code: 'quota_exceeded' });
    expect(requests).toBe(1);
    // Logical wrappers observe refusals too; only the actual send consumes provider usage.
    expect(wrapped).toBe(3);
    expect(
      (
        await host.runtime.context.sqliteDatabase.query(
          'SELECT count(*) AS n FROM data_model_traces'
        )
      ).rows[0]?.n
    ).toBe(3);
    await post(`/api/v1/model-providers/update?scope=own&id=${p.data.id}`, { rpmLimit: null });
    await post(`/api/v1/models/update?scope=own&id=${m.data.id}`, {
      contextLength: 10000,
      maxOutputTokens: 64
    });
    const origin: InvocationContext = {
      sessionId: newEntityId(),
      runId: newEntityId(),
      callId: newEntityId(),
      attemptId: newEntityId(),
      generation: 1,
      bindingDigest: 'parent-binding',
      principal: {
        tenantId: principal.tenantId,
        workspaceId: config.runtime.workspaceId,
        subjectId: principal.userId,
        subjectKind: 'user',
        source: 'automation'
      },
      modelIdentifier: 'parent-model',
      modelCatalogId: null,
      modelSemanticDigest: null,
      agentReleaseId: null,
      tool: null
    };
    const goalId = newEntityId();
    const scoped = createGovernedAdHocModelCall({
      fetchImpl: createModelProviderFetch({ allowPrivate: true }),
      store,
      credentials,
      policy: new TenantScopeModelAccessPolicy(store, async (actor) => [actor]),
      ...governance,
      usageMeter: null,
      goalBudget: async (current) => {
        expect(current).toEqual(origin);
        return { tenantId: principal.tenantId, goalId, maxTokens: 10068 };
      },
      wrap: (inner, _binding, _principal, request) => {
        expect(request.invocation).toBeUndefined();
        return inner;
      }
    });
    const input = {
      ...principal,
      modelIdentifier: 'quota/fixture',
      modelCatalogId: m.data.id,
      generate: { transcript: [{ role: 'user', content: 'test' }], tools: [], stream: false }
    };
    await withModelInvocationOrigin(origin, () => scoped(input));
    await withModelInvocationOrigin(origin, () => scoped(input));
    await expect(withModelInvocationOrigin(origin, () => scoped(input))).rejects.toMatchObject({
      code: 'goal_token_budget_exhausted'
    });
    expect(requests).toBe(3);
    // The same ordinary HTTP call after the task scope ends does not inherit its goal.
    await scoped(input);
    expect(requests).toBe(4);
    await expect(
      withModelInvocationOrigin(
        { ...origin, principal: { ...origin.principal, subjectId: 'other' } },
        () => scoped(input)
      )
    ).rejects.toMatchObject({ code: 'goal_token_budget_invalid' });
    await expect(withModelInvocationOrigin(origin, () => auxiliary(input))).rejects.toMatchObject({
      code: 'goal_token_budget_unverifiable'
    });
    expect(requests).toBe(4);
    const jobActor = { ...principal, sessionId: origin.sessionId! };
    const jobStore = (await openSqliteCreatorStore(host.runtime.context.sqliteDatabase)).jobs;
    const job = await jobStore.create({
      ...jobActor,
      modelOrigin: origin,
      id: newEntityId(),
      requestKey: 'durable-origin',
      requestDigest: creatorDigest('durable-origin'),
      capability: 'skill.create',
      command: 'skill-creator',
      input: {},
      generation: 1,
      version: 0,
      state: 'draft',
      pins: {},
      usedCapabilities: [],
      artifacts: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    await host.close();
    host = await startPersonalLocal(config, {
      admissionRuns: true,
      userTerminalHome: join(root, 'home'),
      hostKey: {
        id: 'fixture',
        state: async () => 'available',
        current: async () => ({ keyId: 'fixture', key }),
        historical: async () => null,
        close: async () => {}
      }
    });
    const recoveredStore = (await openSqliteCreatorStore(host.runtime.context.sqliteDatabase)).jobs;
    const recovered = (await recoveredStore.get(jobActor, job.id))!;
    expect(recovered.modelOrigin).toEqual(origin);
    const freshCatalog = host.runtime.context.personalLocalModelCatalog.catalog;
    const resumed = createGovernedAdHocModelCall({
      fetchImpl: createModelProviderFetch({ allowPrivate: true }),
      store: freshCatalog,
      policy: new TenantScopeModelAccessPolicy(freshCatalog, async (actor) => [actor]),
      credentials: new ProviderCredentialResolver(await host.secrets!.box()),
      ...(await localModelGovernance(host.runtime.context.sqliteDatabase)),
      usageMeter: null,
      goalBudget: async (restored) => {
        expect(restored).toEqual(origin);
        return { tenantId: principal.tenantId, goalId, maxTokens: 10068 };
      }
    });
    await expect(
      resumed({ ...input, modelOrigin: modelOriginForActor(recovered)! })
    ).rejects.toMatchObject({ code: 'goal_token_budget_exhausted' });
    expect(requests).toBe(4);
    expect(() => modelOriginForActor({ ...recovered, sessionId: newEntityId() })).toThrow(
      'goal_token_budget_invalid'
    );
    expect(() => modelOriginForActor({ ...recovered, userId: newEntityId() })).toThrow(
      'goal_token_budget_invalid'
    );
  } finally {
    await host?.close();
    await new Promise<void>((done) => wire.close(() => done()));
    await rm(root, { recursive: true, force: true });
  }
});
