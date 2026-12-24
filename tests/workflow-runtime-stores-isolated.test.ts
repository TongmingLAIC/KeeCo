import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import { registerWorkflowExecutionRoutes } from '../apps/api/src/workflow-executions.js';
import { registerRuntimeExecRoutes } from '../apps/api/src/runtime-executions.js';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase, createPool, postgresEngine } from '@keeco/storage';
import {
  SqlIdentityStore,
  openSqliteIdentityStore,
  hashPassword,
  type IdentityStore
} from '@keeco/identity';
import {
  TenantScopeModelAccessPolicy,
  type ModelCatalogStore,
  SqlModelCatalogStore,
  openSqliteModelCatalogStore
} from '@keeco/model-gateway';
import { AgentRunService, PgRunStore, SqliteRunStore, type RunStore } from '@keeco/agent-runtime';
import {
  WorkflowAuthoringService,
  WorkflowDebugService,
  WorkflowLifecycleService,
  type AgentPlatformStore,
  SqlAgentPlatformStore,
  openSqliteAgentPlatformStore
} from '@keeco/agent-platform';
import {
  SessionRunProjection,
  PgSessionAdmission,
  type SessionStore,
  type SessionAdmissionStore,
  openSqliteSessionStore,
  pgSessionStore
} from '@keeco/session';
import {
  WorkflowRuntime,
  StoredWorkflowGraphExecutionPort,
  StoredWorkflowGraphArtifacts,
  StoredWorkflowInteractions,
  SqlWorkflowInteractionStore,
  sqliteWorkflowInteractionStore,
  SqlWorkflowExecutionStore,
  openSqliteWorkflowExecutionStore,
  WorkflowAgentPinAuthority,
  SessionWorkflowProjection,
  workflowBindingAuthority,
  modelAuthorityOf,
  type WorkflowExecutionStore,
  type WorkflowInteractionStore
} from '@keeco/execution-plane';
import { workflowDigest } from '../packages/execution-plane/src/harness/workflow-interactions.js';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema,
  testDatabaseConfigPath
} from './helpers/bounded-test-database.js';
import { baseNode, definition, edge, end, start } from './helpers/graph-driver-fixtures.js';
import { localAdmissionRunPort, localSessionAdmission } from './helpers/local-stores.js';

// Full shared runtime and actual identity/catalog/session/run stores. This graph contains only
// a timer and data nodes: no model, substitute model, provider or tool response is configured.
for (const driver of ['sqlite', 'postgres'] as const) {
  const test = driver === 'postgres' && !existsSync(testDatabaseConfigPath) ? it.skip : it;
  test(`${driver}: shared runtime resumes a debug session and production HTTP enforces owner, delivery and cancellation authority`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-workflow-runtime-'));
    let db: SqliteDatabase | undefined,
      pool: ReturnType<typeof createPool> | undefined,
      schema: string | undefined;
    let service: AgentRunService | undefined;
    const app = Fastify();
    try {
      if (driver === 'sqlite') db = await SqliteDatabase.open(join(root, 'runtime.sqlite'));
      else {
        const config = await loadConfig(testDatabaseConfigPath);
        if (!config.database) throw new Error('TEST database required');
        schema = 'workflow_runtime_' + randomBytes(6).toString('hex');
        pool = createPool(boundedTestDatabase(config.database, schema), () => {});
        await migrateTestSchema(pool, schema);
      }
      let now = new Date();
      const tenantId = newEntityId(),
        workspaceId = newEntityId(),
        userId = newEntityId();
      let platform: AgentPlatformStore,
        queue: WorkflowExecutionStore,
        runs: RunStore,
        identity: IdentityStore,
        models: ModelCatalogStore,
        sessions: SessionStore,
        admission: SessionAdmissionStore,
        interactions: WorkflowInteractionStore,
        runtime: WorkflowRuntime;
      const assemble = async () => {
        if (db) {
          identity = await openSqliteIdentityStore(db);
          platform = await openSqliteAgentPlatformStore(db);
          const catalog = await openSqliteModelCatalogStore(db);
          models = catalog;
          const sessionStore = await openSqliteSessionStore(db);
          sessions = sessionStore;
          admission = localSessionAdmission(db, localAdmissionRunPort(db));
          runs = await SqliteRunStore.open(db);
          const executions = await openSqliteWorkflowExecutionStore(db);
          queue = executions;
          interactions = sqliteWorkflowInteractionStore(db);
        } else {
          identity = new SqlIdentityStore(postgresEngine(pool!, { detached: true }));
          platform = new SqlAgentPlatformStore(postgresEngine(pool!, { detached: true }), {
            personalDataOwner: 'accountId'
          });
          models = new SqlModelCatalogStore(postgresEngine(pool!, { detached: true }), {
            preferences: { owner: 'account' }
          });
          sessions = pgSessionStore(pool!);
          admission = new PgSessionAdmission(pool!);
          runs = new PgRunStore(pool!);
          queue = new SqlWorkflowExecutionStore(postgresEngine(pool!, { detached: true }));
          interactions = new SqlWorkflowInteractionStore(postgresEngine(pool!, { detached: true }));
        }
        const pins = new WorkflowAgentPinAuthority({ store: platform, models, now: () => now });
        const resolver = workflowBindingAuthority(
          {
            account: { userById: (id) => identity.getUser(id) },
            services: null,
            model: modelAuthorityOf(models, new TenantScopeModelAccessPolicy(models), null),
            skills: null,
            plugins: null,
            targets: [],
            scope: { tenantId, workspaceId }
          },
          pins
        );
        const graph = new StoredWorkflowGraphExecutionPort({
          agentPins: null,
          artifacts: new StoredWorkflowGraphArtifacts(platform, queue),
          interactions: new StoredWorkflowInteractions(interactions, () => now),
          now: () => now
        });
        runtime = new WorkflowRuntime({
          platform,
          executions: queue,
          graph,
          models,
          runs,
          workspaceId,
          workerId: newEntityId(),
          staleClaimMs: 1_000,
          now: () => now,
          sessionProjection: new SessionWorkflowProjection({
            store: sessions,
            admission,
            workflows: platform,
            now: () => now
          })
        });
        service = new AgentRunService({
          store: runs,
          graph,
          targets: [],
          scope: { tenantId, workspaceId },
          authority: 'isolated-workflow-runtime',
          resolver,
          revalidator: resolver,
          instructions: resolver,
          now: () => now
        });
        runtime.bindService(service);
      };
      await assemble();
      await identity!.createUser({
        id: userId,
        tenantId,
        email: `${userId}@example.test`,
        displayName: 'Workflow owner',
        roles: [],
        passwordHash: await hashPassword(randomBytes(32).toString('hex'))
      });
      const authoring = new WorkflowAuthoringService(platform!),
        debug = new WorkflowDebugService(platform!);
      const spec = definition(
        [
          start(),
          {
            ...baseNode('wait'),
            kind: 'Wait',
            config: { wait: { durationSeconds: 1, timeoutSeconds: 60 } }
          },
          end(),
          { ...end(), id: 'timeout-end' }
        ],
        [edge('start', 'wait'), edge('wait', 'end'), edge('wait', 'timeout-end', 'timeout')]
      );
      const { workflow } = await authoring.createWorkflow({
        tenantId,
        actor: userId,
        name: 'Persistent workflow result',
        spec
      });
      const { snapshot } = await debug.createDebugSnapshot({
        tenantId,
        workflowId: workflow.id,
        actor: userId
      });
      const { revision } = await debug.compileDebugRuntimeRevision({
        tenantId,
        workflowId: workflow.id,
        snapshotId: snapshot.id,
        actor: userId
      });
      const admitted = await runtime!.admitDebug(tenantId, revision.id);
      const input = {
        tenantId,
        workflowId: workflow.id,
        runtimeAuthority: 'debug' as const,
        runtimeRevisionId: revision.id,
        runtimeRevisionDigest: revision.revisionDigest,
        workflowPlanDigest: admitted.workflowPlanDigest,
        triggerId: 'manual',
        triggerKind: 'manual',
        createdBy: userId,
        input: 'original input',
        deliveryKey: 'one-execution'
      };
      const { execution } = await queue!.create(input);
      await runtime!.pump();
      const linked = (await queue!.get(tenantId, execution.id))!;
      expect(linked.failureCode).toBe('');
      expect(linked.agentRunId).not.toBe('');
      const alias = await sessions!.resolveAlias(tenantId, 'workflow', execution.id);
      expect(alias).not.toBeNull();
      const session = await sessions!.getSession({ tenantId }, alias!.sessionId);
      expect(session).toMatchObject({
        title: 'Persistent workflow result',
        ownerId: userId,
        mainRunId: linked.agentRunId
      });
      const originalEvents = await sessions!.listEvents({ tenantId }, alias!.sessionId, {
        limit: 100
      });
      expect(
        originalEvents.events.filter((event) => event.type === 'history.user_message')
      ).toHaveLength(1);
      expect(originalEvents.events.filter((event) => event.type === 'graph.sealed')).toHaveLength(
        1
      );
      await service!.recover();
      expect((await runtime!.observe(tenantId, execution.id))?.waits).toHaveLength(1);
      await runtime!.pump();
      expect((await queue!.create(input)).execution.id).toBe(execution.id);
      expect(
        (await sessions!.listEvents({ tenantId }, alias!.sessionId, { limit: 100 })).events
      ).toHaveLength(originalEvents.events.length);
      await service!.quiesce();
      if (db) {
        await db.close();
        db = await SqliteDatabase.open(join(root, 'runtime.sqlite'));
      }
      await assemble();
      expect((await sessions!.resolveAlias(tenantId, 'workflow', execution.id))?.sessionId).toBe(
        alias!.sessionId
      );
      now = new Date(now.getTime() + 2000);
      await service!.recover();
      await runtime!.pump();
      const finished = (await queue!.get(tenantId, execution.id))!;
      expect(finished.status, finished.failureCode).toBe('succeeded');
      expect(finished.agentRunId).toBe(linked.agentRunId);
      expect((await runtime!.result(tenantId, execution.id))?.outputs).toHaveLength(1);
      expect(await runs!.listCalls(linked.agentRunId)).toEqual([]);
      expect((await runs!.getRun(linked.agentRunId))?.status).toBe('succeeded');
      expect(await admission!.scanSessionsNeedingAdvance(20)).toContainEqual({
        tenantId,
        sessionId: alias!.sessionId
      });
      const settled = (await runs!.getRun(linked.agentRunId))!;
      await new SessionRunProjection({
        store: sessions!,
        admission: admission!
      }).projectRunSettlement(
        { tenantId },
        alias!.sessionId,
        {
          runId: settled.id,
          runRole: 'root',
          status: 'succeeded',
          output: settled.output,
          failure: null
        },
        now
      );
      expect(await admission!.scanSessionsNeedingAdvance(20)).not.toContainEqual({
        tenantId,
        sessionId: alias!.sessionId
      });

      expect(
        (await sessions!.listSessions({ tenantId, workspaceId }, userId, { limit: 20 })).sessions
      ).toHaveLength(1);
      expect(await runtime!.observe(newEntityId(), execution.id)).toBeNull();

      // Publish the same actual pure-data definition, then exercise the production HTTP
      // boundary through the online composition or the storage-neutral SQLite route.
      const lifecycle = new WorkflowLifecycleService(platform!);
      const { candidate } = await lifecycle.createCandidate({
        tenantId,
        workflowId: workflow.id,
        actor: userId
      });
      await lifecycle.recordValidation({
        tenantId,
        workflowId: workflow.id,
        candidateId: candidate.id,
        actor: userId
      });
      const releaseAdmission = await lifecycle.admitCandidate({
        tenantId,
        workflowId: workflow.id,
        candidateId: candidate.id,
        actor: userId
      });
      const published = await lifecycle.publishRelease({
        tenantId,
        workflowId: workflow.id,
        revisionId: releaseAdmission.revision!.id,
        channel: 'stable',
        environmentId: newEntityId(),
        actor: userId
      });
      let actor: { tenantId: string; userId: string } | null = { tenantId, userId };
      let permitted = true;
      let wakes = 0;
      const routeOptions = {
        workflowRuntime: runtime!,
        resolveActor: () => actor,
        authorize: async () => permitted,
        wakeWorkflow: () => {
          wakes++;
        }
      };
      if (pool) registerRuntimeExecRoutes(app, { ...routeOptions, pool });
      else
        registerWorkflowExecutionRoutes(app, {
          ...routeOptions,
          executions: queue!,
          platform: platform!
        });
      const base = '/api/runtime/v1/executions';
      const payload = {
        runtimeRevisionId: published.runtimeRevision.id,
        workflowId: workflow.id,
        payload: 'production input',
        deliveryKey: 'http-delivery'
      };
      const grantWorkflow = (id: string) =>
        pool?.query(
          `INSERT INTO enterprise_resource_grants(id,tenant_id,kind,resource_id,resource_binding,scope,subject_id,granted_by_account_id)
          SELECT $1,$2,'Workflow',$3,$3,'tenant',$2,account_id FROM identity_account_memberships WHERE user_id=$4`,
          [newEntityId(), tenantId, id, userId]
        );
      if (pool) {
        expect((await app.inject({ method: 'POST', url: base, payload })).statusCode).toBe(404);
        await grantWorkflow(workflow.id);
      }
      const deliveries = await Promise.all(
        Array.from({ length: 8 }, () => app.inject({ method: 'POST', url: base, payload }))
      );
      expect(deliveries.filter((response) => response.statusCode === 201)).toHaveLength(1);
      expect(deliveries.filter((response) => response.statusCode === 200)).toHaveLength(7);
      expect(new Set(deliveries.map((response) => response.json().id)).size).toBe(1);
      const httpId = deliveries[0]!.json().id as string;
      expect(wakes).toBe(8);
      if (pool) {
        const deadline = new Date(now.getTime() + 60000).toISOString();
        await pool.query(
          'UPDATE workflow_executions SET deadline=$1 WHERE id=$2 AND tenant_id=$3',
          [deadline, httpId, tenantId]
        );
        expect(
          (await app.inject({ method: 'GET', url: `${base}/detail?executionID=${httpId}` })).json()
            .deadline
        ).toBe(deadline);
        expect(
          (
            await app.inject({ method: 'GET', url: `${base}/observation?executionID=${httpId}` })
          ).json().execution.deadline
        ).toBe(deadline);
      }

      const replay = await app.inject({
        method: 'POST',
        url: base,
        payload: { ...payload, payload: 'production input' }
      });
      expect(replay.statusCode, replay.body).toBe(200);
      for (const changed of [
        { payload: 'different' },
        { kind: 'different' },
        { triggerId: 'different' }
      ]) {
        const response = await app.inject({
          method: 'POST',
          url: base,
          payload: { ...payload, ...changed }
        });
        expect(response.statusCode, response.body).toBe(409);
        expect(response.json().error.code).toBe('workflow_execution_idempotency_conflict');
      }
      for (const invalid of [
        { deliveryKey: 42 },
        { deliveryKey: 'x'.repeat(513) },
        { workflowId: {} }
      ]) {
        expect(
          (await app.inject({ method: 'POST', url: base, payload: { ...payload, ...invalid } }))
            .statusCode
        ).toBe(400);
      }
      expect(
        (
          await app.inject({
            method: 'POST',
            url: base,
            payload: { ...payload, workflowId: newEntityId() }
          })
        ).statusCode
      ).toBe(404);
      for (const invalidPayload of [null, { wrong: 'shape' }]) {
        const invalidInput = await app.inject({
          method: 'POST',
          url: base,
          payload: { ...payload, deliveryKey: 'invalid-input', payload: invalidPayload }
        });
        expect(invalidInput.statusCode, invalidInput.body).toBe(422);
        expect(invalidInput.json().error.code).toBe('workflow_input_invalid');
        expect(await queue!.findDelivery(tenantId, 'invalid-input')).toBeNull();
      }
      const ownList = (await app.inject({ method: 'GET', url: base })).json().items;
      expect(ownList.map((item: { id: string }) => item.id)).toContain(httpId);
      expect(ownList.find((item: { id: string }) => item.id === httpId)).not.toHaveProperty(
        'input'
      );
      expect(ownList.find((item: { id: string }) => item.id === httpId)).not.toHaveProperty(
        'createdBy'
      );
      for (const other of [
        { tenantId, userId: newEntityId() },
        { tenantId: newEntityId(), userId }
      ]) {
        actor = other;
        expect((await app.inject({ method: 'GET', url: base })).json().items).toEqual([]);
        expect((await app.inject({ method: 'POST', url: base, payload })).statusCode).toBe(404);
        for (const endpoint of ['detail', 'observation', 'result', 'effects/resolve']) {
          expect(
            (
              await app.inject({
                method: 'GET',
                url: `${base}/${endpoint}?executionID=${httpId}&effectID=${newEntityId()}`
              })
            ).statusCode
          ).toBe(404);
        }
        for (const endpoint of ['signals', 'question-answer', 'effects/resolve']) {
          expect(
            (
              await app.inject({
                method: 'POST',
                url: `${base}/${endpoint}?executionID=${httpId}`,
                payload: {}
              })
            ).statusCode
          ).toBe(404);
        }
        expect(
          (
            await app.inject({
              method: 'POST',
              url: `${base}/cancel`,
              payload: { executionID: httpId }
            })
          ).statusCode
        ).toBe(404);
      }
      actor = null;
      expect((await app.inject({ method: 'GET', url: base })).statusCode).toBe(401);
      actor = { tenantId, userId };
      permitted = false;
      expect((await app.inject({ method: 'GET', url: base })).statusCode).toBe(403);
      permitted = true;
      await runtime!.pump();
      await service!.recover();
      const active = (
        await app.inject({ method: 'GET', url: `${base}/observation?executionID=${httpId}` })
      ).json();
      expect(active.execution.status).toBe('running');
      expect(active.waits).toHaveLength(1);
      const httpRun = (await queue!.get(tenantId, httpId))!.agentRunId;
      const detail = (
        await app.inject({ method: 'GET', url: `${base}/detail?executionID=${httpId}` })
      ).json();
      if (pool)
        expect(detail.sessionId).toBe(
          (await sessions!.resolveAlias(tenantId, 'workflow', httpId))!.sessionId
        );
      now = new Date(now.getTime() + 2000);
      await service!.recover();
      await runtime!.pump();
      const resultResponse = await app.inject({
        method: 'GET',
        url: `${base}/result?executionID=${httpId}`
      });
      expect(resultResponse.statusCode).toBe(200);
      expect(resultResponse.json().outputs).toHaveLength(1);
      expect((await queue!.get(tenantId, httpId))!.status).toBe('succeeded');
      expect(await runs!.listCalls(httpRun)).toEqual([]);
      const toCancel = await app.inject({
        method: 'POST',
        url: base,
        payload: { ...payload, deliveryKey: 'cancel-http' }
      });
      expect(toCancel.statusCode).toBe(201);
      const cancelledId = toCancel.json().id as string;
      const cancel = await app.inject({
        method: 'POST',
        url: `${base}/cancel`,
        payload: { executionID: cancelledId }
      });
      expect(cancel.statusCode, cancel.body).toBe(200);
      expect(cancel.json().cancelRequestedAt).not.toBeNull();
      await runtime!.pump();
      expect((await queue!.get(tenantId, cancelledId))!.status).toBe('cancelled');
      expect((await queue!.get(tenantId, cancelledId))!.agentRunId).toBe('');
      const oldInvalid = await queue!.create({
        ...input,
        input: { invalid: true },
        deliveryKey: 'historical-invalid'
      });
      await runtime!.pump();
      const invalidRecord = (await queue!.get(tenantId, oldInvalid.execution.id))!;
      expect(invalidRecord.status).toBe('failed');
      expect(invalidRecord.failureCode).toContain('workflow_input_invalid');
      expect(invalidRecord.agentRunId).toBe('');
      expect(
        await sessions!.resolveAlias(tenantId, 'workflow', oldInvalid.execution.id)
      ).toBeNull();
      const approver = newEntityId();
      await identity!.createUser({
        id: approver,
        tenantId,
        email: `${approver}@example.test`,
        displayName: 'Declared approver',
        roles: [],
        passwordHash: await hashPassword(randomBytes(32).toString('hex'))
      });
      const approvalWorkflow = await new WorkflowAuthoringService(platform!).createWorkflow({
        tenantId,
        actor: userId,
        name: 'Approval authority',
        spec: definition(
          [
            start(),
            {
              ...baseNode('approval'),
              kind: 'HumanApproval',
              config: {
                humanApproval: {
                  policyRef: 'named',
                  approverUserIds: [approver],
                  approvalMode: 'all',
                  timeoutSeconds: 60
                }
              }
            },
            end(),
            { ...end(), id: 'timeout-end' }
          ],
          [
            edge('start', 'approval'),
            edge('approval', 'end'),
            edge('approval', 'timeout-end', 'timeout')
          ]
        )
      });
      const approvalWorkflowId = approvalWorkflow.workflow.id;
      const approvalCandidate = await lifecycle.createCandidate({
        tenantId,
        workflowId: approvalWorkflowId,
        actor: userId
      });
      await lifecycle.recordValidation({
        tenantId,
        workflowId: approvalWorkflowId,
        candidateId: approvalCandidate.candidate.id,
        actor: userId
      });
      const approvalAdmission = await lifecycle.admitCandidate({
        tenantId,
        workflowId: approvalWorkflowId,
        candidateId: approvalCandidate.candidate.id,
        actor: userId
      });
      await lifecycle.publishRelease({
        tenantId,
        workflowId: approvalWorkflowId,
        revisionId: approvalAdmission.revision!.id,
        channel: 'stable',
        environmentId: newEntityId(),
        actor: userId
      });
      await grantWorkflow(approvalWorkflowId);
      const approvalExecution = await app.inject({
        method: 'POST',
        url: base,
        payload: { workflowId: approvalWorkflowId, payload: 'approval input' }
      });
      expect(approvalExecution.statusCode, approvalExecution.body).toBe(201);
      const approvalId = approvalExecution.json().id as string;
      await runtime!.pump();
      await service!.recover();
      const task = (await runtime!.observe(tenantId, approvalId))!.humanTasks[0]!;
      // A finished timer between an older approval and a newer timer must get a turn.
      const timer = await queue!.create({ ...input, deliveryKey: 'first-timer' });
      await runtime!.pump();
      await service!.recover();
      const newer = await queue!.create({ ...input, deliveryKey: 'second-timer' });
      await runtime!.pump();
      now = new Date(now.getTime() + 2000);
      await service!.recover();
      await runtime!.reconcileTerminal(1);
      await runtime!.reconcileTerminal(1);
      expect((await queue!.get(tenantId, timer.execution.id))!.status).toBe('succeeded');
      expect((await queue!.get(tenantId, newer.execution.id))!.status).toBe('running');
      now = new Date(now.getTime() + 2000);
      await service!.recover();
      await runtime!.reconcileTerminal(1);
      await runtime!.reconcileTerminal(1);
      expect((await queue!.get(tenantId, newer.execution.id))!.status).toBe('succeeded');
      expect((await queue!.get(tenantId, approvalId))!.status).toBe('running');
      const decisionUrl = `/api/runtime/v1/human-tasks/decisions?humanTaskID=${task.id}`;
      const decision = {
        approved: true,
        decisionKey: 'approved-once',
        decisionDigest: workflowDigest({ approved: true }),
        expectedVersion: task.version
      };
      // Ownership and workspace access do not substitute for nomination as an approver.
      expect(
        (await app.inject({ method: 'POST', url: decisionUrl, payload: decision })).statusCode
      ).toBe(403);
      actor = { tenantId: newEntityId(), userId: approver };
      expect(
        (await app.inject({ method: 'POST', url: decisionUrl, payload: decision })).statusCode
      ).toBe(404);
      actor = { tenantId, userId: approver };
      const approvalResponse = await app.inject({
        method: 'POST',
        url: decisionUrl,
        payload: decision
      });
      expect(approvalResponse.statusCode, approvalResponse.body).toBe(200);
      expect(
        (await app.inject({ method: 'GET', url: `${base}/result?executionID=${approvalId}` }))
          .statusCode
      ).toBe(404);
      await service!.recover();
      await runtime!.pump();
      expect((await queue!.get(tenantId, approvalId))!.status).toBe('succeeded');
      expect(
        (await app.inject({ method: 'POST', url: decisionUrl, payload: decision })).statusCode
      ).toBe(200);

      const pending = await queue!.create({ ...input, deliveryKey: 'interrupted' });
      const sibling = await queue!.create({ ...input, deliveryKey: 'sibling' });
      const submit = service!.submit.bind(service!);
      const submissions = vi.spyOn(service!, 'submit').mockImplementation(async (...args) => {
        const response = await submit(...args);
        if (
          args[0].idempotencyKey === 'workflow:' + pending.execution.id &&
          response.outcome === 'created'
        ) {
          throw new Error('private response lost after commit');
        }
        return response;
      });
      const observed = vi.fn();
      await runtime!.pump(observed);
      expect(observed.mock.calls).toEqual([
        [
          {
            code: 'workflow_admission_unavailable',
            executionId: pending.execution.id
          }
        ]
      ]);
      expect(await queue!.get(tenantId, pending.execution.id)).toMatchObject({
        status: 'running',
        agentRunId: '',
        failureCode: ''
      });
      const stored = await runs!.getRunByIdempotency(
        { tenantId, workspaceId },
        'workflow:' + pending.execution.id
      );
      expect(stored?.status).toBe('pending');
      expect((await queue!.get(tenantId, sibling.execution.id))?.agentRunId).toBeTruthy();
      await service!.recover();
      now = new Date(now.getTime() + 1_001);
      await runtime!.pump();
      expect((await queue!.get(tenantId, pending.execution.id))?.agentRunId).toBe(stored!.id);
      expect(
        submissions.mock.calls
          .map(([body]) => body.idempotencyKey)
          .filter((k) => k === 'workflow:' + pending.execution.id)
      ).toHaveLength(2);
      submissions.mockRestore();
      await service!.recover();
      now = new Date(now.getTime() + 2_000);
      await service!.recover();
      const settle = vi
        .spyOn(queue!, 'settle')
        .mockRejectedValueOnce(new Error('private settlement failure'));
      await runtime!.pump(observed);
      expect(observed).toHaveBeenLastCalledWith({
        code: 'workflow_reconciliation_unavailable',
        executionId: expect.any(String)
      });
      expect(settle).toHaveBeenCalledTimes(2);
      const stalled = settle.mock.calls[0]![0].id;
      expect((await queue!.get(tenantId, stalled))?.status).toBe('running');
      const healthy = (await queue!.get(tenantId, settle.mock.calls[1]![0].id))!;
      expect(healthy.status, healthy.failureCode).toBe('succeeded');
      await runtime!.pump();
      expect((await queue!.get(tenantId, stalled))?.status).toBe('succeeded');

      const cancelling = await queue!.create({ ...input, deliveryKey: 'interrupted-cancel' });
      const continuing = await queue!.create({ ...input, deliveryKey: 'unrelated' });
      await runtime!.pump();
      const target = (await queue!.get(tenantId, cancelling.execution.id))!;
      await queue!.requestCancel(tenantId, target.id);
      const failedCancel = vi
        .spyOn(service!, 'cancel')
        .mockRejectedValue(new Error('private cancel failure'));
      for (let i = 0; i < 3; i++) {
        await runtime!.pump(observed);
        await service!.recover();
        now = new Date(now.getTime() + 2_000);
      }
      expect(failedCancel).toHaveBeenCalledTimes(3);
      expect(observed).toHaveBeenLastCalledWith({
        code: 'workflow_cancellation_unavailable',
        executionId: target.id
      });
      expect((await runs!.getRun(target.agentRunId))?.status).toBe('pending');
      expect((await queue!.get(tenantId, continuing.execution.id))?.status).toBe('succeeded');
      failedCancel.mockRestore();
      await runtime!.pump();
      await runtime!.pump();
      expect((await queue!.get(tenantId, target.id))?.status).toBe('cancelled');

      const orphan = await queue!.create({ ...input, deliveryKey: 'cancel-before-link' });
      vi.spyOn(queue!, 'attachRun').mockRejectedValueOnce(new Error('link unavailable'));
      await runtime!.pump(observed);
      const interrupted = await runs!.getRunByIdempotency(
        { tenantId, workspaceId },
        'workflow:' + orphan.execution.id
      );
      expect(interrupted?.status).toBe('pending');
      await queue!.requestCancel(tenantId, orphan.execution.id);
      now = new Date(now.getTime() + 1_001);
      await runtime!.pump();
      await runtime!.pump();
      expect((await runs!.getRun(interrupted!.id))?.status).toBe('canceled');
      expect(await queue!.get(tenantId, orphan.execution.id)).toMatchObject({
        agentRunId: interrupted!.id,
        status: 'cancelled'
      });
    } finally {
      await app.close();
      await service?.quiesce({ abort: true });
      await db?.close();
      if (pool) {
        try {
          await dropTestSchema(pool, schema!);
        } finally {
          await pool.end();
        }
      }
      await rm(root, { recursive: true, force: true });
    }
  }, 180000);
}
