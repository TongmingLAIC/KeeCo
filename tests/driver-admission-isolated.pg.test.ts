import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { ModuleResolver } from '@keeco/harness';
import { createPool, postgresEngine } from '@keeco/storage';
import { createSessionPersistencePlugin, PgRunLedgerPort } from '@keeco/plugin-platform';
import { HarnessBootstrap, scanBridgeRecoverableRuns } from '@keeco/execution-plane';
import { accountWorld, accountCookie } from './helpers/account-world.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

it.skipIf(!existsSync('.local/test-database.yaml'))(
  'keeps an authenticated native submission pending between durable default generations until a new owner claims it',
  async () => {
    const world = await accountWorld(cleanup, 'driver_admission', {
      runtime: { authority: 'driver-admission' },
      secrets: { masterKey: randomBytes(32).toString('base64') }
    });
    const registration = await world.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'driver@example.test', password: 'test-driver-admission-password' }
    });
    expect(registration.statusCode, registration.body).toBe(201);
    const headers = { cookie: accountCookie(registration), origin: 'http://localhost' };
    const post = (url: string, payload: object) =>
      world.app.inject({ method: 'POST', url, headers, payload });
    const provider = await post('/api/v1/model-providers?scope=own', {
      providerKey: 'admission',
      name: 'Admission',
      baseUrl: 'http://127.0.0.1:1/v1',
      apiKey: 'isolated'
    });
    expect(provider.statusCode, provider.body).toBe(201);
    const model = await post('/api/v1/models?scope=own', {
      providerId: provider.json().data.id,
      modelId: 'admission-model',
      name: 'Admission',
      upstreamModelId: 'admission',
      protocol: 'openai.chat'
    });
    expect(model.statusCode, model.body).toBe(201);
    const host = world.built.runtime.harness;
    const publication = 'test-default';
    expect(host.durableDefaultConfigured()).toBe(false);
    expect(host.durableDefaultConfigured(publication)).toBe(true);
    const previous = await host.mount({
      role: 'api',
      publicationId: publication,
      entries: [],
      moduleResolver: new ModuleResolver({ mode: 'release' }),
      ownerId: 'api'
    });
    expect(host.activeSessionPersistence()).toBe(true);
    expect((await host.releaseDefault())?.released).toBe(true);
    expect(host.activeGeneration).toBeUndefined();
    // A regression must fail before dispatch can contact any provider.
    await world.pool.query(
      "ALTER TABLE agent_runs ADD CONSTRAINT assert_no_fallback CHECK (execution_kind='harness') NOT VALID"
    );
    const input = {
      prompt: 'record admission',
      tools: [],
      idempotencyKey: 'admission-during-release',
      modelPreference: 'admission-model'
    };
    const accepted = await post('/api/v1/runs', input);
    expect(accepted.statusCode, accepted.body).toBe(202);
    const runId = accepted.json().run.runId;
    const stored = await world.built.runStore.getRun(runId);
    expect(stored).toMatchObject({ executionKind: 'harness', status: 'pending' });
    expect((await post('/api/v1/runs', input)).json().run.runId).toBe(runId);
    const me = (await world.app.inject({ url: '/api/v1/me', headers })).json();
    expect(stored!.binding!.tools).toEqual([]);
    const workerPool = createPool(world.config.database!, () => {}, world.config.runtime.authority);
    const otherPool = createPool(world.config.database!, () => {}, 'another-worker-domain');
    cleanup.push(
      () => workerPool.end(),
      () => otherPool.end()
    );
    const worker = new HarnessBootstrap({
      role: 'worker',
      ownerId: 'successor',
      sessionPersistence: createSessionPersistencePlugin({
        engine: postgresEngine(workerPool, { detached: true }),
        ownership: 'mapping-lease'
      })
    });
    cleanup.push(() => worker.close());
    const current = await worker.mount({
      role: 'worker',
      publicationId: publication,
      entries: [],
      moduleResolver: new ModuleResolver({ mode: 'release' }),
      ownerId: 'successor'
    });
    expect(current.id).not.toBe(previous.id);
    expect(worker.activeSessionPersistence()).toBe(true);
    const claimInput = {
      tenantId: me.tenantId,
      runId,
      conversationId: `automation:${runId}`,
      runtimeSessionId: `automation-${runId}`,
      publicationId: current.publicationId,
      generationId: current.id,
      createdAt: new Date().toISOString()
    };
    const entry = { tenantId: me.tenantId, runId };
    expect(await scanBridgeRecoverableRuns(otherPool, publication)).not.toContainEqual(entry);
    expect(await new PgRunLedgerPort(otherPool).claimQueuedRun(claimInput)).toEqual({
      claimed: false,
      reason: 'not-found'
    });
    const successor = new PgRunLedgerPort(workerPool);
    expect(await scanBridgeRecoverableRuns(workerPool, publication)).toContainEqual(entry);
    const claim = await successor.claimQueuedRun(claimInput);
    expect(claim).toMatchObject({ claimed: true, transitioned: true });
    expect(await scanBridgeRecoverableRuns(workerPool, publication)).toHaveLength(0);
    expect(await world.built.runStore.getRun(runId)).toMatchObject({
      id: runId,
      status: 'running',
      executionKind: 'harness',
      binding: { closureDigest: stored!.binding!.closureDigest }
    });
    if (!claim.claimed) throw new Error('expected successor to own this Run');
    expect(
      await successor.settleBridgedRun(runId, {
        output: null,
        forceFailure: true,
        failureCode: 'bridge_settled_failed',
        failureMessage: 'Required provider was unavailable',
        writerFence: claim.fence
      })
    ).toMatchObject({ settled: true, outcome: 'failed' });
    const response = await world.app.inject({ url: '/api/v1/runs/' + runId, headers });
    expect(response.statusCode).toBe(200);
    expect(response.json().run.failure).toEqual({
      code: 'bridge_settled_failed',
      message: 'Required provider was unavailable'
    });
  },
  90000
);
