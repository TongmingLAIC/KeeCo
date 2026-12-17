import { createModelProviderFetch } from '@keeco/model-gateway';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import Fastify from 'fastify';
import { MonitorService } from '@keeco/monitor';
import { pgSessionStore } from '@keeco/session';
import { compatPrincipal } from './helpers/compat-principal.js';
import { CollaborationCompat } from './helpers/retired-api/collaboration-compat.js';
import { registerCollaborationLegacyRoutes } from './helpers/retired-api/collaboration-legacy.js';
import { registerCollaborationObservationRoutes } from './helpers/retired-api/collaboration-observations.js';
import { withRetiredTables } from './helpers/retired-execution/historical-schema.js';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import {
  CollaborationService,
  PgCollaborationStore
} from './helpers/retired-collaboration/index.js';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { PgRunStore } from '@keeco/agent-runtime';
import {
  PgCollaborationObservations,
  composeExecutionWorker
} from './helpers/retired-execution/index.js';
import { buildApp } from '../apps/api/src/app.js';
import { toLegacyRunView } from './helpers/retired-api/collaboration-ws.js';
import { insertRecordCopy } from './helpers/record-copy.js';

const describePg = existsSync('.local/test-database.yaml') ? describe : describe.skip;

describePg('collaboration observations from production execution ledgers', () => {
  it('reads billed calls, enforces membership, deduplicates replay and preserves safe activity history', async () => {
    const loaded = await loadConfig('.local/test-database.yaml');
    if (!loaded.database) throw new Error('Integration database required');
    const schema = `observations_${randomBytes(8).toString('hex')}`;
    const database = boundedTestDatabase(loaded.database, schema);
    const current = createPool(database, () => {});
    const config = configSchema.parse({
      database,
      logging: { level: 'silent' },
      secrets: { masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' }
    });
    const historicalTables = await withRetiredTables(database, config.runtime.authority);
    const pool = historicalTables.reader;
    async function insertLedgerRow(
      table: 'usage_events' | 'agent_runs' | 'agent_calls' | 'agent_attempts',
      row: Record<string, unknown>
    ) {
      const { rows } = await pool.query<{ columns: string }>(
        `SELECT string_agg(quote_ident(attname), ',' ORDER BY attnum) AS columns
         FROM pg_attribute
         WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped AND attgenerated = ''`,
        [table]
      );
      const { columns } = rows[0]!;
      await pool.query(
        `INSERT INTO ${table} (${columns})
         SELECT ${columns} FROM jsonb_populate_record(NULL::${table}, $1::jsonb)`,
        [JSON.stringify(row)]
      );
    }
    const archives = () => {
      const app = Fastify();
      app.addHook('onRequest', async (request) => {
        const me = await api!.app.inject({
          url: '/api/v1/me',
          headers: { cookie: request.headers.cookie ?? '' }
        });
        if (me.statusCode === 200) {
          const user = me.json();
          if (user.id && user.tenantId)
            request.sessionPrincipal = compatPrincipal(user.tenantId, user.id);
        }
      });
      const observations = new PgCollaborationObservations(pool);
      const compat = new CollaborationCompat({
        store: pgSessionStore(pool),
        pool,
        observations
      });
      registerCollaborationLegacyRoutes(app, {
        compat: () => compat,
        monitor: new MonitorService(new Context(), { capacity: 32 }),
        guard: null,
        observations
      });
      registerCollaborationObservationRoutes(app, observations);
      return app;
    };
    let archive = archives();
    let requests = 0;
    const provider = createServer(async (request, response) => {
      for await (const chunk of request) void chunk;
      requests++;
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          choices: [
            {
              message: { role: 'assistant', content: 'private-model-output' },
              finish_reason: 'stop'
            }
          ],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
        })
      );
    });
    await new Promise<void>((done) => provider.listen(0, '127.0.0.1', done));
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider address missing');
    let api: Awaited<ReturnType<typeof buildApp>> | undefined;
    let worker: Awaited<ReturnType<typeof composeExecutionWorker>> | undefined;
    try {
      await migrateTestSchema(current, schema);
      api = await buildApp(config, {
        modelProviderFetch: createModelProviderFetch({ allowPrivate: true })
      });
      const register = async (email: string) => {
        const result = await api!.app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: { email, password: 'observation-test-password-123' }
        });
        expect(result.statusCode, result.body).toBe(201);
        const cookies = result.headers['set-cookie'];
        const cookie = (Array.isArray(cookies) ? cookies[0] : cookies)?.split(';')[0];
        if (!cookie) throw new Error('Session missing');
        const headers = { cookie };
        const me = await api!.app.inject({ url: '/api/v1/me', headers });
        return {
          headers,
          userId: me.json().id as string,
          tenantId: result.json().tenantId as string
        };
      };
      const owner = await register('observations@example.test');
      const stranger = await register('stranger@example.test');
      const connected = await api.app.inject({
        method: 'POST',
        url: '/api/v1/model-providers?scope=own',
        headers: owner.headers,
        payload: {
          providerKey: 'observations',
          name: 'Observations',
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          apiKey: 'fixture-key'
        }
      });
      expect(connected.statusCode, connected.body).toBe(201);
      const model = await api.app.inject({
        method: 'POST',
        url: '/api/v1/models?scope=own',
        headers: owner.headers,
        payload: {
          providerId: connected.json().data.id,
          modelId: 'observed-model',
          upstreamModelId: 'observed-model',
          name: 'Observed',
          pricing: { inputPer1k: '1', outputPer1k: '2', currency: 'CNY' }
        }
      });
      expect(model.statusCode, model.body).toBe(201);
      // This billing regression exercises platform-funded usage, not a personal BYOK receipt.
      await pool.query('UPDATE model_providers SET owner_user_id = NULL WHERE id=$1', [
        connected.json().data.id
      ]);
      await pool.query('UPDATE models SET owner_user_id = NULL WHERE id=$1', [
        model.json().data.id
      ]);

      // US11 slice (b): the legacy WS is now the session-backed translator and
      // refuses writes on seeded historical rows, so the observation fixtures
      // seed the transitional store directly and drive the outer run through
      // the WORKER LANE — the transitional outer-run authority until slice (c)
      // moves the capabilities. The observation reads (usage/activities routes,
      // PgCollaborationObservations) are authority-agnostic: they read the
      // ledger tables the run writes either way.
      const collaborationId = `colb_obs_${randomBytes(6).toString('hex')}`;
      const collaborationStore = new PgCollaborationStore(pool);
      await collaborationStore.createCollaboration({
        collaborationId,
        kind: 'group',
        purpose: 'general',
        title: 'Observed',
        ownerId: owner.userId,
        tenantId: owner.tenantId,
        workspaceId: config.runtime.workspaceId,
        now: new Date()
      });
      worker = await composeExecutionWorker({
        modelProviderFetch: createModelProviderFetch({ allowPrivate: true }),
        context: new Context(),
        config
      });
      const ledger = new PgRunStore(pool);
      const outerLane = new CollaborationService({
        store: collaborationStore,
        runs: worker.service,
        runLedger: ledger,
        scope: { tenantId: owner.tenantId, workspaceId: config.runtime.workspaceId }
        // US11 slice (c): no context capture — the worker no longer mounts a
        // collaboration context reader, so the inner run settles through the
        // plain lane and the observation projections read the ledger either way.
      });
      const submitted = await outerLane.submitRun({
        collaborationId,
        requestKey: 'observed',
        prompt: 'private-prompt',
        modelPreference: 'observed-model',
        principal: { subjectKind: 'user', subjectId: owner.userId, source: 'http-session' }
      });
      expect(submitted.outcome, JSON.stringify(submitted)).toBe('created');
      if (submitted.outcome !== 'created' || !submitted.run.innerRunId)
        throw new Error(`Observation run was not admitted: ${JSON.stringify(submitted)}`);
      const runId = submitted.run.id;
      let settled = false;
      for (let attempt = 0; attempt < 8 && !settled; attempt++) {
        await worker.runOnce();
        const inner = await ledger.getRun(submitted.run.innerRunId);
        settled = !!inner && ['succeeded', 'failed', 'canceled'].includes(inner.status);
      }
      if (!settled) throw new Error('Observation run did not settle');
      expect((await outerLane.reconcile(runId))?.status).toBe('succeeded');
      expect(requests).toBe(1);
      const summaries = await archive.inject({
        url: '/api/self/v1/collaboration-runs',
        headers: owner.headers
      });
      expect(summaries.statusCode, summaries.body).toBe(200);
      expect(summaries.json().data).toContainEqual(
        expect.objectContaining({ collaborationId, latestRunId: runId })
      );
      expect(
        (
          await archive.inject({
            url: '/api/self/v1/collaboration-runs',
            headers: stranger.headers
          })
        ).json().data
      ).toEqual([]);

      const usageUrl = `/api/v1/collaboration-usage?collaborationId=${collaborationId}`;
      const activityUrl = `/api/v1/collaboration-activities?collaborationId=${collaborationId}&runId=${runId}`;
      const usage = await archive.inject({ url: usageUrl, headers: owner.headers });
      expect(usage.statusCode, usage.body).toBe(200);
      expect(usage.json()).toMatchObject({
        collaborationId,
        tokens: 5,
        promptTokens: 3,
        completionTokens: 2,
        costMicros: 7000,
        runsCount: 1,
        currency: 'CNY',
        meteredRequests: 1,
        pendingRequests: 0,
        unpricedRequests: 0,
        unmeteredAttempts: 0
      });
      const history = await archive.inject({ url: activityUrl, headers: owner.headers });
      expect(history.statusCode, history.body).toBe(200);
      expect(history.json().activities).toHaveLength(1);
      expect(history.json().activities[0]).toMatchObject({
        scope: 'step',
        activity: {
          kind: 'analysis',
          status: 'succeeded',
          subject: 'model.generate',
          details: [
            {
              label: '模型调用证据',
              items: [
                expect.arrayContaining([
                  { label: '能力', text: 'model.generate' },
                  { label: '状态', text: 'succeeded' },
                  { label: '尝试次数', text: '1' }
                ])
              ]
            }
          ]
        }
      });
      expect(history.body).not.toContain('private-model-output');
      expect(history.body).not.toContain('private-prompt');
      for (const url of [usageUrl, activityUrl]) {
        expect((await archive.inject({ url })).statusCode).toBe(401);
        expect((await archive.inject({ url, headers: stranger.headers })).statusCode).toBe(403);
        const alias = await archive.inject({
          url: url.replace('/api/v1/', '/api/self/v1/'),
          headers: owner.headers
        });
        expect(alias.json()).toEqual(url === usageUrl ? usage.json() : history.json());
      }
      for (const suffix of ['&limit=0', '&limit=201', '&before=-1', '&before=9007199254740992'])
        expect(
          (await archive.inject({ url: activityUrl + suffix, headers: owner.headers })).statusCode
        ).toBe(400);

      // US11 slice (b) retirement: the session-backed WS translator no longer
      // emits activity.upsert frames (legacy renderers see generic session
      // events instead), so the WS activity-replay pins and the small-window
      // client-parser equivalence pin retired with the server-side activity
      // fold. The REST activities/usage routes above remain the observation
      // read surface, and the long-window client parse below still exercises
      // the REAL toLegacyRunView translation the compat layer serves.

      // Stop background pumps before simulating durable replay and recovery snapshots.
      await api.app.close();
      api = undefined;
      const reader = new PgCollaborationObservations(pool);
      const pageInput = { collaborationId, runId, before: 0, beforeActivityId: '', limit: 50 };
      const count = async () =>
        (
          await pool.query(
            'SELECT COUNT(*)::int AS n FROM collaboration_events WHERE collaboration_id=$1',
            [collaborationId]
          )
        ).rows[0].n as number;
      const beforeCount = await count();
      await Promise.all(Array.from({ length: 6 }, () => reader.refresh(runId)));
      expect(await count()).toBe(beforeCount);
      expect(await new PgCollaborationObservations(pool).activities(owner, pageInput)).toEqual(
        history.json()
      );
      const view = await reader.runView(runId);
      expect(view?.usage).toMatchObject({
        tokens: 5,
        costMicros: 7000,
        modelCalls: 1,
        attempts: 1
      });
      expect(view?.activities).toHaveLength(0);
      expect(view?.officeEvidence).toEqual({ totalCalls: 0, truncated: false, receipts: [] });
      expect(view?.steps).toHaveLength(1);
      expect(view?.steps[0]?.status).toBe('succeeded');
      expect(view?.steps[0]?.agentName).toBe('KeeCo');

      // A concurrent event writer must not make a read-model snapshot wait
      // on its advisory lock and exhaust the API connection pool.
      const lockClient = await pool.connect();
      let snapshotTimeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await lockClient.query('BEGIN');
        await lockClient.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('collaboration-events:' || $1,0))",
          [collaborationId]
        );
        const unlockedView = await Promise.race([
          reader.runView(runId),
          new Promise<never>((_, reject) => {
            snapshotTimeout = setTimeout(
              () => reject(new Error('snapshot waited on event lock')),
              3000
            );
          })
        ]);
        expect(unlockedView?.usage).toEqual(view?.usage);
      } finally {
        if (snapshotTimeout) clearTimeout(snapshotTimeout);
        await lockClient.query('ROLLBACK');
        lockClient.release();
      }

      // Active peers can inspect the run, but do not inherit its owner's bill.
      await pool.query(
        `INSERT INTO collaboration_participants(id,collaboration_id,principal_type,principal_id,role,participant_scope,status,added_by,created_at,updated_at)
        SELECT 'peer',collaboration_id,principal_type,'peer',role,participant_scope,'active',added_by,created_at,updated_at FROM collaboration_participants
        WHERE collaboration_id=$1 AND principal_id=$2`,
        [collaborationId, owner.userId]
      );
      const peer = { tenantId: owner.tenantId, userId: 'peer' };
      expect(await reader.usage(peer, collaborationId)).toMatchObject({ tokens: 0, runsCount: 0 });
      expect((await reader.activities(peer, pageInput))?.activities).toHaveLength(1);
      for (const status of ['invited', 'removed']) {
        await pool.query(
          'UPDATE collaboration_participants SET status=$1 WHERE collaboration_id=$2 AND principal_id=$3',
          [status, collaborationId, 'peer']
        );
        expect(await reader.usage(peer, collaborationId)).toBeNull();
        expect(await reader.activities(peer, pageInput)).toBeNull();
      }
      expect(await reader.usage({ ...owner, userId: 'unrelated' }, collaborationId)).toBeNull();
      expect(await reader.activities(owner, { ...pageInput, collaborationId: 'other' })).toBeNull();
      await pool.query("UPDATE collaboration_runs SET status='running' WHERE id=$1", [runId]);
      expect(await reader.usage(owner, collaborationId)).toMatchObject({ tokens: 0, runsCount: 0 });
      expect((await reader.runView(runId))?.usage.tokens).toBe(5);
      await pool.query("UPDATE collaboration_runs SET status='succeeded' WHERE id=$1", [runId]);
      // US14 seed fixture: slice (c) retired context capture on the
      // transitional lane, so the immutable collaboration context the
      // reader's historical context-identity arm folds is seeded here in the
      // pre-retirement shape (kind+id — exactly what that arm reads). The
      // lost-acknowledgment, context-removal and historical-copy proofs
      // below all ride this one durable fact, as they did on live capture.
      await pool.query(
        `UPDATE agent_runs SET input=input||jsonb_build_object('context',jsonb_build_object('kind','collaboration','id',$1))
         WHERE id=(SELECT inner_run_id FROM collaboration_runs WHERE id=$1)`,
        [runId]
      );

      const metered = (
        await pool.query('SELECT * FROM usage_events WHERE tenant_id=$1', [owner.tenantId])
      ).rows[0];
      const event = {
        id: metered.id,
        tenantId: owner.tenantId,
        requestId: metered.request_id,
        logicalRequestId: metered.logical_request_id,
        attemptIndex: metered.attempt_index,
        subjectUserId: owner.userId,
        modelId: metered.model_id,
        protocol: metered.protocol,
        status: metered.status,
        usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
        costMicros: '7000',
        currency: 'CNY'
      };
      await pool.query(
        "INSERT INTO usage_outbox(event,next_attempt_at) VALUES($1,now()+interval '1 day'),($1,now()+interval '1 day')",
        [JSON.stringify(event)]
      );
      expect(await reader.usage(owner, collaborationId)).toMatchObject({
        tokens: 5,
        costMicros: 7000,
        pendingRequests: 0
      });
      await pool.query('DELETE FROM usage_events WHERE id=$1', [metered.id]);
      expect(await reader.usage(owner, collaborationId)).toMatchObject({
        tokens: 5,
        costMicros: 7000,
        pendingRequests: 1
      });
      await insertLedgerRow('usage_events', metered);
      expect(await reader.usage(owner, collaborationId)).toEqual(usage.json());
      await pool.query('UPDATE usage_events SET cost_micros=9007199254740992 WHERE id=$1', [
        metered.id
      ]);
      await expect(reader.usage(owner, collaborationId)).rejects.toThrow(
        'observation_number_overflow'
      );
      await pool.query('UPDATE usage_events SET cost_micros=7000 WHERE id=$1', [metered.id]);

      // Native association survives a lost outer acknowledgment, then a historical
      // queued reference after the immutable context is absent on an older run.
      const native = (
        await pool.query(
          'SELECT n.* FROM agent_runs n JOIN collaboration_runs r ON r.inner_run_id=n.id WHERE r.id=$1',
          [runId]
        )
      ).rows[0];
      await pool.query('UPDATE collaboration_runs SET inner_run_id=NULL WHERE id=$1', [runId]);
      expect(await reader.usage(owner, collaborationId)).toEqual(usage.json());
      await pool.query("UPDATE agent_runs SET input=input-'context' WHERE id=$1", [native.id]);
      expect(await reader.usage(owner, collaborationId)).toEqual(usage.json());
      await pool.query('UPDATE agent_runs SET workspace_id=$1 WHERE id=$2', [
        'foreign-workspace',
        native.id
      ]);
      expect(await reader.usage(owner, collaborationId)).toMatchObject({
        tokens: 0,
        meteredRequests: 0
      });
      await pool.query('UPDATE agent_runs SET input=$1,workspace_id=$2 WHERE id=$3', [
        JSON.stringify(native.input),
        native.workspace_id,
        native.id
      ]);
      await pool.query('UPDATE collaboration_runs SET inner_run_id=$1 WHERE id=$2', [
        native.id,
        runId
      ]);

      // A historical retry/branch can coexist with the current native run. Context
      // identity finds it; a similar request-key prefix alone must never do so.
      const call = (await pool.query('SELECT * FROM agent_calls WHERE run_id=$1', [native.id]))
        .rows[0];
      const attempt = (await pool.query('SELECT * FROM agent_attempts WHERE call_id=$1', [call.id]))
        .rows[0];
      const copiedNative = {
        ...native,
        id: 'historical-native',
        idempotency_key: native.idempotency_key + ':unrelated'
      };
      await insertLedgerRow('agent_runs', copiedNative);
      await insertLedgerRow('agent_calls', {
        ...call,
        id: 'historical-call',
        run_id: copiedNative.id
      });
      await insertLedgerRow('agent_attempts', {
        ...attempt,
        id: 'historical-attempt',
        call_id: 'historical-call',
        run_id: copiedNative.id
      });
      await insertLedgerRow('usage_events', {
        ...metered,
        id: 'historical-usage',
        request_id: 'attempt:historical-attempt',
        logical_request_id: null,
        attempt_index: null
      });
      expect(await reader.usage(owner, collaborationId)).toMatchObject({
        tokens: 10,
        costMicros: 14000,
        runsCount: 1,
        meteredRequests: 2
      });
      await pool.query("UPDATE usage_events SET currency='USD' WHERE id='historical-usage'");
      await expect(reader.usage(owner, collaborationId)).rejects.toThrow('usage_currency_mismatch');
      await pool.query("UPDATE usage_events SET currency='CNY' WHERE id='historical-usage'");
      await pool.query("UPDATE agent_runs SET input=input-'context' WHERE id='historical-native'");
      expect(await reader.usage(owner, collaborationId)).toEqual(usage.json());
      await pool.query("DELETE FROM usage_events WHERE id='historical-usage'");
      await pool.query("DELETE FROM agent_attempts WHERE id='historical-attempt'");
      await pool.query("DELETE FROM agent_calls WHERE id='historical-call'");
      await pool.query("DELETE FROM agent_runs WHERE id='historical-native'");

      // Seed a long native call history to exercise public window/cursor semantics.
      // Inputs and receipts contain secrets that are deliberately outside the projection.
      const nativeId = (
        await pool.query('SELECT inner_run_id FROM collaboration_runs WHERE id=$1', [runId])
      ).rows[0].inner_run_id as string;
      await pool.query(
        `INSERT INTO agent_calls(id,run_id,task_id,kind,status,capability_id,capability_version,input,
        idempotency_key,generation,attempt_count,side_effect,result,error,created_at,updated_at)
        SELECT 'history_'||lpad(i::text,3,'0'),$1,'history','tool','succeeded','test.tool','1',
          '{"secret":"private-argument"}'::jsonb,'history:'||i,1,0,'none',
          '{"secret":"private-receipt"}'::jsonb,'{"message":"private-error"}'::jsonb,
          now()+i*interval '1 second',now()+i*interval '1 second' FROM generate_series(1,260) i`,
        [nativeId]
      );
      await pool.query(
        `UPDATE agent_calls SET capability_id='collaboration.office',
          input='{"operation":"create","arguments":{"format":"pptx","secret":"private-argument"}}'::jsonb,
          result=$1::jsonb WHERE id='history_260'`,
        [
          JSON.stringify({
            documentId: 'doc_visible_receipt',
            version: 3,
            digest: `sha256:${'a'.repeat(64)}`,
            format: 'pptx',
            secret: 'private-receipt'
          })
        ]
      );
      const hot = await reader.runView(runId);
      expect(hot?.activities).toHaveLength(192);
      expect(hot?.officeEvidence).toEqual({
        totalCalls: 1,
        truncated: false,
        receipts: [
          {
            callId: 'history_260',
            operation: 'create',
            documentId: 'doc_visible_receipt',
            version: 3,
            digest: `sha256:${'a'.repeat(64)}`,
            format: 'pptx'
          }
        ]
      });
      const officeActivity = hot?.activities.find(
        (activity) => activity.activityId === 'call:history_260'
      );
      expect(officeActivity).toMatchObject({ kind: 'tool', operation: 'create' });
      expect(officeActivity?.details).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            label: '调用参数摘要',
            items: [expect.arrayContaining([{ label: '格式', text: 'pptx' }])]
          }),
          expect.objectContaining({
            label: 'Document 回执',
            items: [expect.arrayContaining([{ label: '文档 ID', text: 'doc_visible_receipt' }])]
          })
        ])
      );
      const outer = await new PgCollaborationStore(pool).getOuterRun(runId);
      if (!outer) throw new Error('Outer run missing');
      const originalParsed = JSON.parse(
        execFileSync(
          process.execPath,
          [
            'node_modules/tsx/dist/cli.mjs',
            '--tsconfig',
            'src/client/tsconfig.json',
            'tests/fixtures/collaboration-observation-client.mjs'
          ],
          {
            input: JSON.stringify(toLegacyRunView(outer, hot)),
            encoding: 'utf8',
            maxBuffer: 2 * 1024 * 1024
          }
        )
      );
      expect(originalParsed.activities).toEqual(hot?.activities);
      expect(originalParsed.steps).toMatchObject([{ id: hot!.steps[0]!.id, status: 'succeeded' }]);
      expect(originalParsed.steps[0].agentLoop).toBeUndefined();
      expect(originalParsed.usage).toEqual(hot?.usage);
      expect(originalParsed.activityWindow).toEqual(hot?.activityWindow);

      expect(hot?.activityWindow).toMatchObject({ epoch: 2, retained: 192, hasEarlier: true });
      const cold = await reader.activities(owner, {
        ...pageInput,
        beforeActivityId: hot!.activityWindow.historyCursor!,
        limit: 20
      });
      expect(cold?.activities).toHaveLength(20);
      expect(cold?.activities[0]?.activity.activityId).toBe(hot?.activityWindow.historyCursor);
      const next = await reader.activities(owner, {
        ...pageInput,
        before: cold!.nextBefore,
        limit: 100
      });
      expect(next?.activities).toHaveLength(49);
      expect(next?.hasMore).toBe(false);
      expect(
        new Set([...cold!.activities, ...next!.activities].map((item) => item.activity.activityId))
          .size
      ).toBe(69);
      expect(JSON.stringify(hot)).not.toMatch(
        /private-(argument|receipt|error|model-output|prompt)/
      );
      await pool.query(`UPDATE agent_calls SET input=$1::jsonb WHERE id='history_260'`, [
        JSON.stringify({
          operation: 'transact',
          arguments: {
            documentId: `office-${'b'.repeat(40)}`,
            baseVersion: 2,
            baseDigest: 'a'.repeat(64),
            commands: JSON.stringify([
              { type: 'replaceText', find: 'private-argument', replacement: 'hidden' }
            ]),
            secret: 'private-argument'
          }
        })
      ]);
      const revisedOffice = (await reader.runView(runId))?.activities.find(
        (activity) => activity.activityId === 'call:history_260'
      );
      expect(revisedOffice?.details).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            label: '调用参数摘要',
            items: [
              expect.arrayContaining([
                { label: '目标文档', text: `office-${'b'.repeat(40)}` },
                { label: '基线版本', text: '2' },
                { label: '基线摘要', text: 'a'.repeat(64) },
                { label: '命令类型', text: '1 条：replaceText' }
              ])
            ]
          })
        ])
      );
      expect(JSON.stringify(revisedOffice)).not.toContain('private-argument');
      await pool.query("UPDATE agent_calls SET status='dispatched' WHERE id='history_001'");
      const activeOld = await reader.runView(runId);
      expect(activeOld?.activities).toHaveLength(193);
      expect(
        activeOld?.activities.some(
          (activity) => activity.activityId === 'call:history_001' && activity.status === 'running'
        )
      ).toBe(true);
      await pool.query("UPDATE agent_calls SET status='succeeded' WHERE id='history_001'");
      const settledOld = await reader.runView(runId);
      expect(settledOld?.activities).toHaveLength(192);
      expect(settledOld?.activityWindow.epoch).toBe(activeOld!.activityWindow.epoch + 1);
      const stableCount = await count();
      expect(await reader.runView(runId)).toEqual(settledOld);
      expect(await count()).toBe(stableCount);
      await pool.query(
        "UPDATE agent_calls SET status='unknown',updated_at=now() WHERE id='history_260'"
      );
      const updated = await reader.activities(owner, pageInput);
      expect(updated?.activities[0]?.activity).toMatchObject({
        activityId: 'call:history_260',
        status: 'failed',
        revision: 4
      });
      expect(JSON.stringify(updated?.activities[0])).toContain('外部操作结果未知');
      expect(JSON.stringify(updated?.activities[0])).not.toContain('doc_visible_receipt');
      expect((await reader.runView(runId))?.officeEvidence).toEqual({
        totalCalls: 1,
        truncated: false,
        receipts: []
      });
      expect(
        (await pool.query("SELECT status FROM agent_calls WHERE id='history_260'")).rows[0].status
      ).toBe('unknown');
      const changedCount = await count();
      await reader.refresh(runId);
      expect(await count()).toBe(changedCount);

      api = await buildApp(config, {
        modelProviderFetch: createModelProviderFetch({ allowPrivate: true })
      });
      await archive.close();
      archive = archives();
      expect((await archive.inject({ url: usageUrl, headers: owner.headers })).json()).toEqual(
        usage.json()
      );
      expect((await archive.inject({ url: activityUrl, headers: owner.headers })).json()).toEqual(
        updated
      );
      await pool.query('UPDATE usage_events SET currency=NULL WHERE id=$1', [metered.id]);
      const invalidCurrency = await archive.inject({ url: usageUrl, headers: owner.headers });
      expect(invalidCurrency.statusCode).toBe(503);
      expect(invalidCurrency.json().error.code).toBe('usage_currency_mismatch');
      await pool.query('UPDATE usage_events SET currency=$1 WHERE id=$2', ['CNY', metered.id]);
      // Both fixture schemas have a usage ledger. Simulate losing that source entirely.
      await historicalTables.legacy.query(
        'ALTER TABLE usage_events RENAME TO unavailable_usage_events'
      );
      await current.query('ALTER TABLE usage_events RENAME TO unavailable_usage_events');
      try {
        const unavailable = await archive.inject({ url: usageUrl, headers: owner.headers });
        expect(unavailable.statusCode).toBe(503);
        expect(unavailable.json().error.code).toBe('collaboration_observations_unavailable');
      } finally {
        await current.query('ALTER TABLE unavailable_usage_events RENAME TO usage_events');
        await historicalTables.legacy.query(
          'ALTER TABLE unavailable_usage_events RENAME TO usage_events'
        );
      }
    } finally {
      await worker?.close();
      await archive.close();
      await api?.app.close();
      await new Promise<void>((done) => provider.close(() => done()));
      await historicalTables.close();
      await dropTestSchema(current, schema);
      await current.end();
    }
  }, 45_000);
});
