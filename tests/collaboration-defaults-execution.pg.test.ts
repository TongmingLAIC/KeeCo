import { createModelProviderFetch } from '@keeco/model-gateway';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { Context } from '@keeco/cordis';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { PgRunStore } from '@keeco/agent-runtime';
import {
  CollaborationService,
  PgCollaborationStore,
  PgCollaborationDefaultsStore
} from './helpers/retired-collaboration/index.js';
import { composeExecutionWorker } from '@keeco/execution-plane';
import { buildApp } from '../apps/api/src/app.js';
import { withRetiredTables } from './helpers/retired-execution/historical-schema.js';
import { RUNTIME_PROTOCOL, toLegacyRunView } from './helpers/retired-api/collaboration-ws.js';
import { executionPreferenceProfile } from './fixtures/model-parameters.js';

async function until(check: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error('Execution did not converge');
}

const describePg = existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml')
  ? describe
  : describe.skip;
describePg('archived preferences with the current execution worker', () => {
  it('consumes actor defaults, explicit overrides and frozen plans without rereading settings on recovery', async () => {
    const loaded = await loadConfig(
      process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
    );
    if (!loaded.database) throw new Error('Integration database required');
    const schema = `defaults_${randomBytes(8).toString('hex')}`;
    const database = boundedTestDatabase(loaded.database, schema);
    const current = createPool(database, () => {});
    const history = await withRetiredTables(database, configSchema.parse({}).runtime.authority);
    const pool = history.reader;
    const requests: Record<string, unknown>[] = [];
    const provider = createServer(async (request, response) => {
      let raw = '';
      for await (const chunk of request) raw += String(chunk);
      requests.push(JSON.parse(raw) as Record<string, unknown>);
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
        })
      );
    });
    await new Promise<void>((done) => provider.listen(0, '127.0.0.1', done));
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider address missing');
    let api: Awaited<ReturnType<typeof buildApp>> | undefined;
    let worker: Awaited<ReturnType<typeof composeExecutionWorker>> | undefined;
    let socket: WebSocket | undefined;
    try {
      await migrateTestSchema(current, schema);
      const config = configSchema.parse({
        database,
        logging: { level: 'silent' },
        secrets: { masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' }
      });
      api = await buildApp(config, {
        modelProviderFetch: createModelProviderFetch({ allowPrivate: true })
      });
      const register = async (email: string) => {
        const result = await api!.app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: { email, password: 'preferences-test-password-123' }
        });
        expect(result.statusCode, result.body).toBe(201);
        const cookies = result.headers['set-cookie'];
        const cookie = (Array.isArray(cookies) ? cookies[0] : cookies)?.split(';')[0];
        if (!cookie) throw new Error('Session missing');
        const headers = { cookie };
        const userId = (await api!.app.inject({ url: '/api/v1/me', headers })).json().id as string;
        return { headers, userId, tenantId: result.json().tenantId as string };
      };
      const owner = await register('defaults-owner@example.test');
      const other = await register('defaults-other@example.test');
      const { headers } = owner;
      const canonical = '/api/v1/collaboration-defaults';
      const legacy = '/api/self/v1/collaboration-defaults';
      const defaults = new PgCollaborationDefaultsStore(pool);
      for (const url of [canonical, legacy]) {
        expect((await api.app.inject({ url, headers })).statusCode).toBe(404);
        expect(
          (await api.app.inject({ method: 'POST', url: url + '/update', headers, payload: {} }))
            .statusCode
        ).toBe(404);
      }
      expect(await defaults.read(owner)).toBeNull();
      const connected = await api.app.inject({
        method: 'POST',
        url: '/api/v1/model-providers?scope=own',
        headers,
        payload: {
          providerKey: 'preferences',
          name: 'Preferences',
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          apiKey: 'fixture-key'
        }
      });
      expect(connected.statusCode, connected.body).toBe(201);
      for (const model of ['a', 'b']) {
        const created = await api.app.inject({
          method: 'POST',
          url: '/api/v1/models?scope=own',
          headers,
          payload: {
            providerId: connected.json().data.id,
            modelId: `model-${model}`,
            upstreamModelId: `upstream-${model}`,
            name: model,
            protocolCapabilities: {
              'openai.chat': { parameterProfile: executionPreferenceProfile }
            }
          }
        });
        expect(created.statusCode, created.body).toBe(201);
      }
      const initial = {
        modelPreference: 'model-a',
        permissionMode: 'always_ask' as const,
        thinkingEffort: 'high' as const,
        speedPreference: 'fast' as const,
        pluginIds: []
      };
      const changed = {
        modelPreference: 'model-b',
        permissionMode: 'full_access' as const,
        thinkingEffort: 'low' as const,
        speedPreference: 'stable' as const,
        pluginIds: []
      };
      expect(await defaults.write(owner, initial)).toEqual(initial);
      expect(await defaults.read(owner)).toEqual(initial);
      expect(await defaults.read(other)).toBeNull();
      const store = new PgCollaborationStore(pool);
      const ledger = new PgRunStore(pool);
      const collaborationId = `colb_defaults_${randomBytes(6).toString('hex')}`;
      await store.createCollaboration({
        collaborationId,
        kind: 'group',
        purpose: 'general',
        title: 'Preferences',
        ownerId: owner.userId,
        tenantId: owner.tenantId,
        workspaceId: config.runtime.workspaceId,
        now: new Date()
      });
      const origin = await api.app.listen({ host: '127.0.0.1', port: 0 });
      socket = new WebSocket(
        `${origin.replace('http:', 'ws:')}/api/self/v1/collaboration-runtime-channel`,
        RUNTIME_PROTOCOL,
        { headers: { ...headers, origin } }
      );
      const refused = await new Promise<number | 'ECONNRESET' | undefined>((done, reject) => {
        socket!.once('open', () => reject(new Error('Retired collaboration channel is mounted')));
        socket!.once('error', (error: NodeJS.ErrnoException) => {
          if (error.code === 'ECONNRESET') done(error.code);
          else reject(error);
        });
        socket!.once('unexpected-response', (_request, response) => {
          response.resume();
          done(response.statusCode);
        });
      });
      expect([404, 'ECONNRESET']).toContain(refused);
      expect((await pool.query('SELECT 1 FROM agent_runs')).rowCount).toBe(0);
      expect(requests).toHaveLength(0);
      worker = await composeExecutionWorker({
        context: new Context(),
        config,
        modelProviderFetch: createModelProviderFetch({ allowPrivate: true })
      });
      const scope = { tenantId: owner.tenantId, workspaceId: config.runtime.workspaceId };
      const principal = {
        subjectKind: 'user' as const,
        subjectId: owner.userId,
        source: 'ws-session'
      };
      const service = new CollaborationService({
        store,
        runs: worker.service,
        runLedger: ledger,
        scope,
        defaults
      });
      // Either this worker or the app's pump may hold the dispatch lease; the
      // loop converges on the ledger truth either way.
      const settle = async (innerId: string) => {
        await until(async () => {
          await worker!.runOnce();
          const run = await ledger.getRun(innerId);
          return !!run && ['succeeded', 'failed', 'canceled'].includes(run.status);
        });
      };
      const submitted = await service.submitRun({
        collaborationId,
        requestKey: 'default-from-settings',
        prompt: 'Use saved preferences',
        principal
      });
      if (submitted.outcome !== 'created' || !submitted.run.innerRunId)
        throw new Error(`Defaults run refused: ${JSON.stringify(submitted)}`);
      const plainRunId = submitted.run.id;
      await settle(submitted.run.innerRunId);
      expect(requests[0]).toMatchObject({
        model: 'upstream-a',
        reasoning_effort: 'high',
        service_tier: 'priority'
      });
      const admitted = await store.getOuterRun(plainRunId);
      expect(admitted?.approvalMode).toBe('always_ask');
      expect((await ledger.getRun(admitted!.innerRunId!))?.input.approvalMode).toBe('always_ask');
      expect(await defaults.write(owner, changed)).toEqual(changed);
      // Replay through the same authority: identical request identity returns
      // the original run without rereading the (already changed) settings —
      // request identity is checked before consulting mutable settings.
      const replayed = await service.submitRun({
        collaborationId,
        requestKey: 'default-from-settings',
        prompt: 'Use saved preferences',
        principal
      });
      expect(replayed).toMatchObject({ outcome: 'duplicate', run: { id: plainRunId } });
      expect(requests).toHaveLength(1);
      const updated = await service.submitRun({
        collaborationId,
        requestKey: 'updated-settings',
        prompt: 'Use saved preferences',
        principal
      });
      if (updated.outcome !== 'created' || !updated.run.innerRunId)
        throw new Error(`Updated run refused: ${JSON.stringify(updated)}`);
      await settle(updated.run.innerRunId);
      expect(requests[1]).toMatchObject({
        model: 'upstream-b',
        reasoning_effort: 'low',
        service_tier: 'default'
      });
      const overridden = await service.submitRun({
        collaborationId,
        requestKey: 'explicit-preferences',
        prompt: 'Explicit wins',
        modelPreference: 'model-a',
        approvalMode: 'on_demand',
        thinkingEffort: 'standard',
        speedPreference: 'balanced',
        modelParameters: { 'reasoning.effort': 'high' },
        principal
      });
      if (overridden.outcome !== 'created' || !overridden.run.innerRunId)
        throw new Error(`Override run refused: ${JSON.stringify(overridden)}`);
      await settle(overridden.run.innerRunId);
      expect(requests[2]).toMatchObject({
        model: 'upstream-a',
        reasoning_effort: 'high',
        service_tier: 'auto'
      });
      const overrideRun = await store.getOuterRunByRequestKey(
        { tenantId: owner.tenantId, workspaceId: config.runtime.workspaceId },
        collaborationId,
        'explicit-preferences'
      );
      expect(overrideRun?.approvalMode).toBe('on_demand');
      const reopened = await api.app.inject({
        url: `/api/self/v1/collaboration-run?collaborationId=${collaborationId}&runId=${overrideRun!.id}`,
        headers
      });
      expect(reopened.statusCode).toBe(404);
      expect(toLegacyRunView(overrideRun!)).toMatchObject({
        modelPreference: 'model-a',
        thinkingEffort: 'standard',
        speedPreference: 'balanced',
        modelParameters: { 'reasoning.effort': 'high', 'execution.speed': 'balanced' }
      });
      const native = await api.app.inject({
        method: 'POST',
        url: '/api/v1/runs',
        headers,
        payload: {
          idempotencyKey: 'native-preferences',
          prompt: 'Native preferences',
          modelPreference: 'model-a',
          thinkingEffort: 'standard',
          speedPreference: 'stable'
        }
      });
      expect(native.statusCode, native.body).toBe(202);
      await until(
        async () =>
          requests.length === 4 &&
          (await pool.query("SELECT 1 FROM agent_runs WHERE status='succeeded'")).rowCount === 4
      );
      expect(requests[3]).toMatchObject({
        model: 'upstream-a',
        reasoning_effort: 'medium',
        service_tier: 'default'
      });
      await api.app.close();
      api = undefined;

      // The entry-plan half: current settings freeze into a reviewed plan and
      // the recovery path never rereads them. The same worker/service above
      // hold the transitional authority; slice (c) moves the capability.
      await defaults.write({ tenantId: owner.tenantId, userId: owner.userId }, initial);
      const draft = await service.draftPlan({
        collaborationId,
        requestKey: 'worker-defaults',
        goal: 'Recover frozen defaults',
        principal
      });
      if (draft.outcome !== 'drafted') throw new Error(JSON.stringify(draft));
      const ref = {
        planId: draft.plan.planId,
        planRevision: draft.plan.planRevision,
        digest: draft.plan.digest
      };
      await defaults.write({ tenantId: owner.tenantId, userId: owner.userId }, changed);
      const admit = store.admitEntryPlan.bind(store);
      vi.spyOn(store, 'admitEntryPlan').mockImplementationOnce(async (input) => {
        await admit(input);
        throw new Error('lost acknowledgment');
      });
      await expect(service.confirmPlan(collaborationId, ref, principal)).rejects.toThrow(
        'lost acknowledgment'
      );
      const accepted = await store.getEntryPlan(collaborationId, ref.planId, ref.planRevision);
      expect((await store.getOuterRun(accepted!.confirmedRunId!))?.innerRunId).toBeNull();
      await worker.close();
      worker = await composeExecutionWorker({
        context: new Context(),
        config,
        modelProviderFetch: createModelProviderFetch({ allowPrivate: true })
      });
      const unavailableDefaults = {
        read: vi.fn().mockRejectedValue(new Error('settings offline')),
        write: defaults.write.bind(defaults)
      };
      const replacement = new CollaborationService({
        store: new PgCollaborationStore(pool),
        runs: worker.service,
        runLedger: ledger,
        scope,
        defaults: unavailableDefaults
      });
      expect(await replacement.confirmPlan(collaborationId, ref, principal)).toMatchObject({
        outcome: 'confirmed',
        created: false
      });
      await replacement.reconcileAll();
      await worker.runOnce();
      await replacement.reconcileAll();
      expect((await store.getOuterRun(accepted!.confirmedRunId!))?.status).toBe('succeeded');
      expect(requests).toHaveLength(5);
      expect(requests[4]).toMatchObject({
        model: 'upstream-a',
        reasoning_effort: 'high',
        service_tier: 'priority'
      });
      expect(unavailableDefaults.read).not.toHaveBeenCalled();
      expect(
        (await pool.query('SELECT 1 FROM usage_events WHERE tenant_id=$1', [owner.tenantId]))
          .rowCount
      ).toBe(5);
      expect(
        (await pool.query('SELECT 1 FROM request_traces WHERE tenant_id=$1', [owner.tenantId]))
          .rowCount
      ).toBe(5);
      expect(await defaults.read({ tenantId: owner.tenantId, userId: owner.userId })).toEqual(
        changed
      );
    } finally {
      vi.restoreAllMocks();
      socket?.terminate();
      await worker?.close();
      await api?.app.close();
      await new Promise<void>((done) => provider.close(() => done()));
      await history.close();
      await dropTestSchema(current, schema);
      await current.end();
    }
  }, 30_000);
});
