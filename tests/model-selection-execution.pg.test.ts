import { cordisOfficeMount } from './helpers/cordis-office-mount.js';
import { createModelProviderFetch } from '@keeco/model-gateway';
import { Context } from '@keeco/cordis';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { reasoningProfile } from './fixtures/model-parameters.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { PgRunStore } from '@keeco/agent-runtime';
import { composeExecutionWorker } from '@keeco/execution-plane';
import { buildApp } from '../apps/api/src/app.js';

const describePg = existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml')
  ? describe
  : describe.skip;
async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 250; i++) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error('Execution did not converge');
}

describePg('authorized model selection through production assemblies', () => {
  it('honors shared-session model selections, refuses disabled routes and recovers the sealed model in a replacement worker', async () => {
    const loaded = await loadConfig(
      process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
    );
    if (!loaded.database) throw new Error('Integration database required');
    const schema = `model_choice_${randomBytes(8).toString('hex')}`;
    const database = boundedTestDatabase(loaded.database, schema);
    const pool = createPool(database, () => {});
    const artifactRoot = await mkdtemp(join(tmpdir(), 'keeco-model-selection-'));
    const requests: {
      model: string;
      messages: unknown[];
      reasoning_effort?: string;
      tier?: string;
    }[] = [];
    const provider = createServer(async (request, response) => {
      let raw = '';
      for await (const chunk of request) raw += String(chunk);
      const body = JSON.parse(raw) as { model: string; messages: unknown[] };
      requests.push({ ...body, tier: request.headers['x-model-tier'] as string });
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          id: 'choice-response',
          object: 'chat.completion',
          model: body.model,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: `selected:${body.model}` },
              finish_reason: 'stop'
            }
          ],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
        })
      );
    });
    await new Promise<void>((done) => provider.listen(0, '127.0.0.1', done));
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider socket required');
    let api: Awaited<ReturnType<typeof buildApp>> | undefined;
    let worker: Awaited<ReturnType<typeof composeExecutionWorker>> | undefined;
    try {
      await migrateTestSchema(pool, schema);
      const config = configSchema.parse({
        database,
        artifacts: { directory: artifactRoot },
        logging: { level: 'silent' },
        secrets: { masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' }
      });
      api = await buildApp(config, {
        modelProviderFetch: createModelProviderFetch({ allowPrivate: true })
      });
      const registered = await api.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'choice@example.test', password: 'model-choice-password-123' }
      });
      expect(registered.statusCode, registered.body).toBe(201);
      const cookies = registered.headers['set-cookie'];
      const cookie = (Array.isArray(cookies) ? cookies[0] : cookies)?.split(';')[0];
      if (!cookie) throw new Error('No session');
      const headers = { cookie };
      const tenantId = registered.json().tenantId as string;
      const actor = (await api.app.inject({ url: '/api/v1/me', headers })).json().id as string;
      const connection = await api.app.inject({
        method: 'POST',
        url: '/api/v1/model-providers?scope=own',
        headers,
        payload: {
          providerKey: 'choice',
          name: 'Choice',
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          apiKey: 'fixture-key'
        }
      });
      expect(connection.statusCode, connection.body).toBe(201);
      const catalogIds: string[] = [];
      for (const name of ['a', 'b']) {
        const created = await api.app.inject({
          method: 'POST',
          url: '/api/v1/models?scope=own',
          headers,
          payload: {
            providerId: connection.json().data.id,
            modelId: `choice-${name}`,
            upstreamModelId: `upstream-${name}`,
            name: `Choice ${name}`,
            ...(name === 'b'
              ? { protocolCapabilities: { 'openai.chat': { parameterProfile: reasoningProfile } } }
              : {})
          }
        });
        expect(created.statusCode, created.body).toBe(201);
        catalogIds.push(created.json().data.id as string);
      }
      expect(
        (
          await api.app.inject({
            method: 'POST',
            url: '/api/v1/models/preference/update',
            headers,
            payload: { modelScope: 'personal', defaultModelId: 'choice-a' }
          })
        ).statusCode
      ).toBe(200);
      const canonicalModes = await api.app.inject({ url: '/api/v1/runtime-modes', headers });
      const legacyModes = await api.app.inject({ url: '/api/runtime/v1/runtime-modes', headers });
      expect(canonicalModes.statusCode).toBe(200);
      expect(legacyModes.json()).toEqual(canonicalModes.json());
      const availableModes = canonicalModes
        .json()
        .items.filter((item: { available: boolean }) => item.available);
      expect(availableModes).toHaveLength(1);
      expect(availableModes[0]).toMatchObject({
        packageKey: 'orchestrator.adaptive',
        legacyKey: 'adaptive'
      });
      expect(canonicalModes.json().defaultId).toBe(availableModes[0].id);
      expect((await api.app.inject({ url: '/api/v1/runtime-modes' })).statusCode).toBe(401);
      const foreign = await api.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'foreign-choice@example.test', password: 'foreign-choice-password-123' }
      });
      expect(foreign.statusCode).toBe(201);
      const foreignCookies = foreign.headers['set-cookie'];
      const foreignCookie = (
        Array.isArray(foreignCookies) ? foreignCookies[0] : foreignCookies
      )?.split(';')[0];
      if (!foreignCookie) throw new Error('foreign session missing');
      const catalog = (session: string) =>
        api!.app.inject({
          method: 'POST',
          url: '/api/v1/session-catalog/search',
          headers: { cookie: session },
          payload: { kind: 'model', query: 'Choice' }
        });
      const ownModels = await catalog(cookie);
      expect(ownModels.statusCode, ownModels.body).toBe(200);
      expect(
        ownModels
          .json()
          .items.map((row: { id: string }) => row.id)
          .sort()
      ).toEqual([...catalogIds].sort());
      expect(ownModels.body).not.toMatch(
        /fixture-key|protocolCapabilities|providerId|127\.0\.0\.1/
      );
      const foreignModels = await catalog(foreignCookie);
      expect(foreignModels.statusCode, foreignModels.body).toBe(200);
      expect(foreignModels.json()).toMatchObject({ items: [], unavailableSources: [] });
      const forbidden = await api.app.inject({
        method: 'POST',
        url: '/api/v1/runs',
        headers: { cookie: foreignCookie },
        payload: {
          idempotencyKey: 'foreign-model-choice',
          prompt: 'Private model',
          modelPreference: 'choice-b'
        }
      });
      expect(forbidden.statusCode, forbidden.body).toBe(503);
      expect(forbidden.json().error.code).toBe('RUN_REFUSED');
      expect((await pool.query('SELECT 1 FROM agent_runs')).rowCount).toBe(0);
      expect(requests).toHaveLength(0);
      const nativeInput = {
        idempotencyKey: 'chosen-native-model',
        prompt: 'Native explicit selection',
        modelPreference: 'choice-b',
        modelParameters: { 'reasoning.effort': 'high' },
        modelParameterProfileRevision: 'profile-1'
      };
      const native = await api.app.inject({
        method: 'POST',
        url: '/api/v1/runs',
        headers,
        payload: nativeInput
      });
      expect(native.statusCode, native.body).toBe(202);
      const ledger = new PgRunStore(pool);
      await until(
        async () => (await ledger.getRun(native.json().run.runId))?.status === 'succeeded'
      );
      expect(requests.map((r) => r.model)).toEqual(['upstream-b']);
      expect(requests[0]).toMatchObject({ reasoning_effort: 'high', tier: 'premium' });
      for (const fields of [
        { modelParameters: { 'reasoning.effort': 'medium' } },
        { modelParameterProfileRevision: 'older' }
      ]) {
        const changed = await api.app.inject({
          method: 'POST',
          url: '/api/v1/runs',
          headers,
          payload: { ...nativeInput, ...fields }
        });
        expect(changed.statusCode, changed.body).toBe(409);
      }
      const invalidParameters = await api.app.inject({
        method: 'POST',
        url: '/api/v1/runs',
        headers,
        payload: {
          ...nativeInput,
          idempotencyKey: 'unknown-parameter',
          modelParameters: { 'unknown.control': true }
        }
      });
      expect(invalidParameters.statusCode, invalidParameters.body).toBe(400);
      expect((await pool.query('SELECT 1 FROM agent_runs')).rowCount).toBe(1);
      expect(
        (
          await api.app.inject({
            method: 'POST',
            url: '/api/v1/runs',
            headers,
            payload: { ...nativeInput, modelPreference: 'choice-a' }
          })
        ).statusCode
      ).toBe(409);
      expect(
        (
          await api.app.inject({
            method: 'POST',
            url: '/api/v1/runs',
            headers,
            payload: { ...nativeInput, model: { identifier: 'choice-a' } }
          })
        ).statusCode
      ).toBe(400);
      // Ordinary messages use the shared Session admission, with the same
      // parameter choices and catalog binding as direct native admission.
      const draft = await api.app.inject({
        method: 'POST',
        url: '/api/v1/session-drafts',
        headers
      });
      expect(draft.statusCode, draft.body).toBe(201);
      const sessionInput = await api.app.inject({
        method: 'POST',
        url: '/api/v1/session-inputs',
        headers,
        payload: {
          submissionToken: draft.json().submissionToken,
          kind: 'advance',
          text: 'Shared session selection',
          modelId: 'choice-b',
          executionOptions: { modelParameters: { 'reasoning.effort': 'high' } }
        }
      });
      expect(sessionInput.statusCode, sessionInput.body).toBe(202);
      const sessionId = sessionInput.json().sessionId;
      let sessionRunId: string | undefined;
      await until(async () => {
        sessionRunId = (
          await pool.query('SELECT main_run_id FROM sessions WHERE id=$1', [sessionId])
        ).rows[0]?.main_run_id;
        return !!sessionRunId && (await ledger.getRun(sessionRunId))?.status === 'succeeded';
      });
      const sessionRun = await ledger.getRun(sessionRunId!);
      expect(sessionRun?.binding?.model).toMatchObject({
        identifier: 'choice-b',
        modelCatalogId: catalogIds[1]
      });
      expect(requests.filter((r) => r.model === 'upstream-a')).toHaveLength(0);
      await api.app.close();
      api = undefined;
      worker = await composeExecutionWorker({
        context: new Context(),
        config,
        mountOffice: cordisOfficeMount(),
        modelProviderFetch: createModelProviderFetch({ allowPrivate: true })
      });
      const principal = {
        tenantId,
        workspaceId: config.runtime.workspaceId,
        subject: { kind: 'user' as const, id: actor },
        source: 'ws-session' as const,
        delegatedBy: null
      };
      const pending = await worker.service.submit(
        {
          idempotencyKey: 'worker-model-restart',
          prompt: 'Continue with sealed selection',
          modelPreference: 'choice-b',
          modelParameters: { 'reasoning.effort': 'high' },
          modelParameterProfileRevision: 'profile-1'
        },
        { principal }
      );
      expect(pending.outcome, JSON.stringify(pending)).toBe('created');
      if (pending.outcome !== 'created') throw Error('pending run missing');
      await worker.close();
      worker = await composeExecutionWorker({
        context: new Context(),
        config,
        mountOffice: cordisOfficeMount(),
        modelProviderFetch: createModelProviderFetch({ allowPrivate: true })
      });
      await until(async () => {
        await worker!.runOnce();
        const run = await ledger.getRun(pending.run.id);
        if (run?.status === 'failed') throw Error(JSON.stringify(run.failure));
        return run?.status === 'succeeded';
      });
      expect(requests.at(-1)).toMatchObject({
        model: 'upstream-b',
        reasoning_effort: 'high',
        tier: 'premium'
      });
      const drifted = await worker.service.submit(
        {
          idempotencyKey: 'worker-model-drift',
          prompt: 'Refuse disabled route',
          modelPreference: 'choice-b'
        },
        { principal }
      );
      if (drifted.outcome !== 'created') throw Error('drift test admission missing');
      const beforeDrift = requests.length;
      await pool.query("UPDATE model_routes SET status='disabled' WHERE model_catalog_id=$1", [
        catalogIds[1]
      ]);
      await until(async () => {
        await worker!.runOnce();
        return ['succeeded', 'failed', 'canceled'].includes(
          (await ledger.getRun(drifted.run.id))?.status ?? ''
        );
      });
      expect((await ledger.getRun(drifted.run.id))?.status).toBe('failed');
      expect(requests).toHaveLength(beforeDrift);
      await pool.query("UPDATE model_routes SET status='enabled' WHERE model_catalog_id=$1", [
        catalogIds[1]
      ]);
      // The shared catalog loads resource-owned policy in both API and worker.
      await pool.query(
        'INSERT INTO gateway_security_policies(tenant_id,policy,updated_by) VALUES($1,$2,$3)',
        [
          tenantId,
          {
            dlpEnabled: true,
            dlpRules: [{ name: 'isolated', kind: 'contains', pattern: 'DLP_CANARY' }]
          },
          actor
        ]
      );
      const denied = await worker.service.submit(
        { idempotencyKey: 'worker-dlp', prompt: 'DLP_CANARY', modelPreference: 'choice-b' },
        { principal }
      );
      if (denied.outcome !== 'created') throw Error('DLP test admission missing');
      await until(async () => {
        await worker!.runOnce();
        return ['succeeded', 'failed', 'canceled'].includes(
          (await ledger.getRun(denied.run.id))?.status ?? ''
        );
      });
      expect((await ledger.getRun(denied.run.id))?.status).toBe('failed');
      expect(requests).toHaveLength(beforeDrift);
    } finally {
      vi.restoreAllMocks();
      await worker?.close();
      await api?.app.close();
      await new Promise<void>((done) => provider.close(() => done()));
      await dropTestSchema(pool, schema);
      await pool.end();
      await rm(artifactRoot, { recursive: true, force: true });
    }
  });
});
