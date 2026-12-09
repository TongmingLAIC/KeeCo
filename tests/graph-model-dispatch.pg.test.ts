import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelParameters } from '@keeco/contracts/graph-definition';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  InMemoryModelCatalogStore,
  ModelCatalogService,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  createDispatchModelClient,
  type CatalogActor,
  type ModelCatalogStore,
  SqlModelCatalogStore
} from '@keeco/model-gateway';
import {
  AgentRunService,
  InMemoryRunStore,
  PgRunStore,
  ExecutionBindingAuthority,
  LocalTrustedTarget,
  type RunStore
} from '@keeco/agent-runtime';
import { modelAuthorityOf } from '@keeco/execution-plane';
import {
  graphExecutionFixture,
  graphReleaseFixture,
  twoModelPlan,
  graphPrincipal,
  graphAgent
} from './helpers/graph-bound-fixture.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

for (const backend of ['memory', 'pg'] as const) {
  const suite =
    backend === 'pg' && !existsSync('.local/test-database.yaml') ? describe.skip : describe;
  suite(`${backend} graph model pins reach the dispatch gateway`, () => {
    const cleanup: (() => Promise<unknown>)[] = [];
    afterEach(async () => {
      for (const close of cleanup.splice(0).reverse()) await close();
    });

    async function fixture(parameters?: ModelParameters) {
      let store: RunStore = new InMemoryRunStore(),
        resumed = store;
      let catalog: ModelCatalogStore = new InMemoryModelCatalogStore();
      if (backend === 'pg') {
        const config = await loadConfig('.local/test-database.yaml');
        if (!config.database) throw new Error('PostgreSQL required');
        const schema = `graph_models_${randomBytes(8).toString('hex')}`;
        const database = { ...config.database, schema },
          pool = createPool(database, () => {});
        cleanup.push(async () => {
          try {
            await dropTestSchema(pool, schema);
          } finally {
            await pool.end();
          }
        });
        await migrateTestSchema(pool, schema);
        const other = createPool(database, () => {});
        cleanup.push(() => other.end());
        store = new PgRunStore(pool);
        resumed = new PgRunStore(other);
        catalog = new SqlModelCatalogStore(postgresEngine(pool, { detached: true }), {
          preferences: { owner: 'account' }
        });
      }
      const requests: { model: string; auth: string | undefined }[] = [];
      const bodies: Record<string, unknown>[] = [];
      const server = createServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model: string };
        bodies.push(body);
        requests.push({ model: body.model, auth: request.headers.authorization });
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: `answer:${body.model}` },
                finish_reason: 'stop'
              }
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
          })
        );
      });
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      cleanup.push(
        () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          })
      );
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      const credentials = new ProviderCredentialResolver(
        new SecretsBox({ masterKey: generateMasterKey() })
      );
      const policy = new TenantScopeModelAccessPolicy(catalog);
      const service = new ModelCatalogService(
        catalog,
        credentials,
        new ProviderProbe({ store: catalog, credentials, fetchImpl: fetch }),
        policy
      );
      const own: CatalogActor = {
        tenantId: graphPrincipal.tenantId,
        userId: graphPrincipal.subject.id,
        admin: false
      };
      const shared: CatalogActor = {
        tenantId: graphPrincipal.tenantId,
        userId: 'catalog-manager',
        admin: true,
        managementScope: 'platform'
      };
      const providers: string[] = [],
        ids: string[] = [];
      for (const [index, actor] of [own, shared].entries()) {
        const provider = await service.createProvider(actor, {
          providerKey: `route-${index}`,
          name: `Route ${index}`,
          baseUrl,
          apiKey: `fixture-secret-${index}`,
          rpmLimit: null,
          tpmLimit: null
        });
        providers.push(provider.id);
        const model = await service.createModel(actor, {
          providerId: provider.id,
          modelId: 'same-name',
          legacyModelIds: [],
          upstreamModelId: `upstream-${index}`,
          name: 'Identical display name',
          ...(index === 1 ? { maxOutputTokens: 8192 } : {}),
          protocol: 'openai.chat'
        });
        ids.push(model.id);
      }
      const modelAuthority = modelAuthorityOf(catalog, policy, credentials);
      const principal = { tenantId: graphPrincipal.tenantId, userId: graphPrincipal.subject.id };
      const models = await Promise.all(
        ids.map((id) => modelAuthority.resolveAuthorized(principal, 'same-name', id))
      );
      const plan = twoModelPlan(parameters),
        release = graphReleaseFixture(plan, models);
      const model = createDispatchModelClient({
        store: catalog,
        credentials,
        policy,
        fallbackPrincipal: { tenantId: 'forbidden-worker', userId: 'forbidden-worker' },
        async resolveDefaultIdentifier() {
          throw new Error('Graph dispatch must not use a default');
        }
      });
      const targets = [new LocalTrustedTarget(model, [])];
      const active = { value: true };
      const authority = new ExecutionBindingAuthority({
        account: {
          async userById() {
            return { status: active.value ? 'active' : 'disabled' };
          }
        },
        services: null,
        agents: {
          async resolveInstalledRelease() {
            return release;
          }
        },
        model: modelAuthority,
        skills: null,
        plugins: null,
        targets,
        scope: graphPrincipal
      });
      const worker = (storage = store) =>
        new AgentRunService({
          store: storage,
          targets,
          authority: 'graph-fixture',
          scope: graphPrincipal,
          resolver: authority,
          revalidator: authority,
          graph: graphExecutionFixture(plan)
        });
      async function submit() {
        const result = await worker().submit(
          { idempotencyKey: randomBytes(8).toString('hex'), prompt: '"个人的任务"' },
          { principal: graphPrincipal, agent: graphAgent }
        );
        if (result.outcome !== 'created') throw new Error(JSON.stringify(result));
        return result.run;
      }
      return {
        store,
        resumed,
        catalog,
        service,
        own,
        shared,
        ids,
        providers,
        requests,
        bodies,
        active,
        worker,
        submit
      };
    }

    it('uses each node’s sealed parameters and its model’s output allowance across recovery', async () => {
      const f = await fixture({
        temperatureMilli: 0,
        topPMilli: 750,
        maxOutputTokens: 128,
        frequencyPenaltyMilli: -250,
        presencePenaltyMilli: 100,
        responseFormat: 'json_object'
      });
      const run = await f.submit();
      const replacement = f.worker(f.resumed);
      await replacement.recover();
      await replacement.dispatchAll();
      expect(f.bodies).toHaveLength(2);
      expect(f.bodies[0]).toMatchObject({
        max_tokens: 128,
        temperature: 0,
        top_p: 0.75,
        frequency_penalty: -0.25,
        presence_penalty: 0.1,
        response_format: { type: 'json_object' }
      });
      expect(f.bodies[1]).not.toHaveProperty('temperature');
      expect(f.bodies[1]).not.toHaveProperty('response_format');
      expect(f.bodies[1]).toHaveProperty('max_tokens', 8192);
      expect(await f.resumed.getRun(run.id)).toMatchObject({ status: 'succeeded' });
    });

    it('recovers the exact next model across worker replacement and absorbs only credential rotation', async () => {
      const f = await fixture(),
        run = await f.submit();
      expect(JSON.stringify(run.binding)).not.toContain('fixture-secret');
      expect(run.binding?.model).toBeNull();
      expect(run.binding?.graph?.models.map((pin) => pin.model.modelCatalogId)).toEqual(f.ids);
      await f.worker().dispatchAll(1);
      expect(f.requests.map((row) => row.model)).toEqual(['upstream-0']);
      await f.service.updateProvider(f.shared, f.providers[1]!, {
        apiKey: 'rotated-fixture-secret'
      });
      const restarted = f.worker(f.resumed);
      await restarted.recover();
      await restarted.dispatchAll();
      expect(f.requests).toEqual([
        { model: 'upstream-0', auth: 'Bearer fixture-secret-0' },
        { model: 'upstream-1', auth: 'Bearer rotated-fixture-secret' }
      ]);
      expect(await f.resumed.getRun(run.id)).toMatchObject({
        status: 'succeeded',
        output: '"answer:upstream-1"'
      });
      expect((await f.resumed.listCalls(run.id)).every((call) => call.attemptCount === 1)).toBe(
        true
      );
    });

    it.each(['model', 'member'] as const)(
      'refuses queued graph calls after %s revocation without using the same-name alternative',
      async (revoked) => {
        const f = await fixture(),
          run = await f.submit();
        await f.worker().dispatchAll(1);
        if (revoked === 'model')
          await f.service.updateModel(f.shared, f.ids[1]!, { status: 'disabled' });
        else f.active.value = false;
        const restarted = f.worker(f.resumed);
        await restarted.recover();
        await restarted.dispatchAll();
        expect(f.requests.map((row) => row.model)).toEqual(['upstream-0']);
        expect((await f.resumed.getRun(run.id))?.status).toBe('failed');
        expect((await f.resumed.getRun(run.id))?.output).toBeNull();
      }
    );
  });
}
