import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { it, expect } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase, createPool, migrate, postgresEngine } from '@keeco/storage';
import { AgentRunService, PgRunStore, SqliteRunStore, type RunStore } from '@keeco/agent-runtime';
import {
  parseGraphValue,
  type GraphExecutionPort,
  type GraphNodeRequest
} from '@keeco/agent-runtime/graph';
import type { NodeSpec } from '@keeco/contracts/graph-definition';
import {
  NativeGraphExecutionPort,
  StoredWorkflowInteractions,
  SqlWorkflowInteractionStore,
  sqliteWorkflowInteractionStore,
  SqlWorkflowExecutionStore,
  openSqliteWorkflowExecutionStore,
  type WorkflowExecutionStore,
  type WorkflowInteractionStore
} from '@keeco/execution-plane';
import { workflowDigest } from '../packages/execution-plane/src/harness/workflow-interactions.js';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import {
  baseNode,
  compile,
  definition,
  edge,
  end,
  literal,
  start
} from './helpers/graph-driver-fixtures.js';

// Real Run/Graph driver and durable stores. Pure interaction graphs have no model or execution target.
// Effect checks reserve an attempt and let its lease expire without invoking any tool/model.
for (const driver of ['sqlite', 'postgres'] as const) {
  const test = driver === 'postgres' && !existsSync('.local/test-database.yaml') ? it.skip : it;
  test(`${driver}: shared interaction decisions, cancellation fences, restart and effect reconciliation`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-workflow-interactions-'));
    const cleanup: (() => Promise<unknown>)[] = [() => rm(root, { recursive: true, force: true })];
    try {
      let db: SqliteDatabase | undefined;
      let reopenPostgres: (() => Promise<void>) | undefined;
      let runs: RunStore, queue: WorkflowExecutionStore, store: WorkflowInteractionStore;
      let now = new Date();
      const scope = { tenantId: newEntityId(), workspaceId: newEntityId() },
        owner = newEntityId(),
        approvers = [newEntityId(), newEntityId()];
      if (driver === 'sqlite') {
        db = await SqliteDatabase.open(join(root, 'interactions.sqlite'));
        cleanup.push(() => db!.close());
        runs = await SqliteRunStore.open(db);
        const q = await openSqliteWorkflowExecutionStore(db);
        queue = q;
        store = sqliteWorkflowInteractionStore(db);
      } else {
        const config = await loadConfig('.local/test-database.yaml');
        if (!config.database) throw new Error('TEST database required');
        const schema = 'workflow_interactions_' + randomBytes(6).toString('hex');
        const database = boundedTestDatabase(config.database, schema);
        let pool = createPool(database, () => {});
        reopenPostgres = async () => {
          await pool.end();
          pool = createPool(database, () => {});
          runs = new PgRunStore(pool);
          queue = new SqlWorkflowExecutionStore(postgresEngine(pool, { detached: true }));
          store = new SqlWorkflowInteractionStore(postgresEngine(pool, { detached: true }));
        };
        cleanup.push(async () => {
          await dropTestSchema(pool, schema);
          await pool.end();
        });
        await migrateTestSchema(pool, schema);
        runs = new PgRunStore(pool);
        queue = new SqlWorkflowExecutionStore(postgresEngine(pool, { detached: true }));
        store = new SqlWorkflowInteractionStore(postgresEngine(pool, { detached: true }));
      }
      let interactions = new StoredWorkflowInteractions(store, () => now);
      const startGraph = async (node: NodeSpec) => {
        const plan = compile(
          definition(
            [start(), node, end(), { ...end(), id: 'timeout-end' }],
            [edge('start', node.id), edge(node.id, 'end'), edge(node.id, 'timeout-end', 'timeout')]
          )
        );
        const makeService = () => {
          const native = new NativeGraphExecutionPort({ agentPins: null, interactions });
          const graph: GraphExecutionPort = {
            load: async () => ({ plan, input: parseGraphValue('"input"') }),
            prepare: (request, run) => native.prepare(request, run),
            decode: (...args) => native.decode(...args),
            poll: (...args) => interactions.poll(...args)
          };
          return new AgentRunService({
            store: runs,
            graph,
            targets: [],
            scope,
            authority: 'isolated-interactions',
            now: () => now
          });
        };
        const service = makeService();
        cleanup.push(() => service.quiesce({ abort: true }));
        const submitted = await service.submit({
          idempotencyKey: newEntityId(),
          prompt: '"input"',
          budget: { runDeadlineMs: 120000 }
        });
        if (submitted.outcome !== 'created') throw new Error('Graph submission failed');
        const { execution } = await queue.create({
          tenantId: scope.tenantId,
          workflowId: newEntityId(),
          runtimeAuthority: 'debug',
          runtimeRevisionId: newEntityId(),
          runtimeRevisionDigest: workflowDigest(plan.digest),
          workflowPlanDigest: plan.digest,
          triggerId: 'manual',
          triggerKind: 'manual',
          createdBy: owner,
          input: 'input'
        });
        const [claim] = await queue.claimPending({
          workerId: 'interactions',
          now,
          staleClaimMs: 1000,
          limit: 1
        });
        expect(claim?.id).toBe(execution.id);
        expect(await queue.attachRun(claim!, submitted.run.id)).toBe(true);
        const observe = () => interactions.observe(scope.tenantId, execution.id, submitted.run.id);
        return { service, makeService, run: submitted.run, execution, observe, node, plan };
      };
      const attention = async (executionId: string) =>
        (await interactions.attention(scope.tenantId, owner, [executionId])).get(executionId);
      const event = await startGraph({
        ...baseNode('event'),
        kind: 'EventReceive',
        config: { eventReceive: { eventType: 'ready', timeoutSeconds: 60 } }
      });
      const eventWait = (await event.observe()).waits[0]!;
      const signal = {
        waitSubscriptionId: eventWait.id,
        signalKey: 'ready',
        payload: { done: true },
        signalDigest: workflowDigest({ done: true }),
        expectedVersion: 1
      };
      const signalled = await Promise.all(
        Array.from({ length: 8 }, () =>
          interactions.signal(scope.tenantId, event.execution.id, owner, signal)
        )
      );
      expect(signalled.every((row) => row.version === 2 && row.status === 'signalled')).toBe(true);
      await expect(
        interactions.signal(scope.tenantId, event.execution.id, owner, {
          ...signal,
          payload: { done: false },
          signalDigest: workflowDigest({ done: false })
        })
      ).rejects.toMatchObject({ code: 'workflow_interaction_conflict' });
      await expect(
        interactions.signal(newEntityId(), event.execution.id, owner, signal)
      ).rejects.toMatchObject({ code: 'workflow_interaction_not_found' });
      await expect(
        interactions.observe(scope.tenantId, event.execution.id, newEntityId())
      ).rejects.toMatchObject({ code: 'workflow_interaction_not_found' });
      await event.makeService().recover();
      expect((await runs.getRun(event.run.id))?.status).toBe('succeeded');
      expect(await runs.listCalls(event.run.id)).toEqual([]);

      const question = await startGraph({
        ...baseNode('question'),
        kind: 'Question',
        config: {
          question: { question: literal('Continue?'), options: ['yes', 'no'], timeoutSeconds: 60 }
        }
      });
      const questionWait = (await question.observe()).waits[0]!;
      expect(await attention(question.execution.id)).toEqual({
        approvals: 0,
        questions: 1,
        actionable: 1
      });
      expect(
        await store.pendingHumanWaits(scope.tenantId, newEntityId(), [question.execution.id], now)
      ).toEqual([]);
      expect(
        await store.pendingHumanWaits(newEntityId(), owner, [question.execution.id], now)
      ).toEqual([]);
      expect(await attention(event.execution.id)).toEqual({
        approvals: 0,
        questions: 0,
        actionable: 0
      });
      const answer = { waitSubscriptionId: questionWait.id, answer: 'yes', expectedVersion: 1 };
      await expect(
        interactions.signal(
          scope.tenantId,
          question.execution.id,
          owner,
          { ...answer, answer: 'other' },
          true
        )
      ).rejects.toMatchObject({ code: 'workflow_interaction_invalid' });
      await expect(
        interactions.signal(scope.tenantId, question.execution.id, owner, {
          ...signal,
          waitSubscriptionId: questionWait.id
        })
      ).rejects.toMatchObject({ code: 'workflow_interaction_invalid' });
      expect(
        (await interactions.signal(scope.tenantId, question.execution.id, owner, answer, true))
          .answer
      ).toBe('yes');
      expect(
        (await interactions.signal(scope.tenantId, question.execution.id, owner, answer, true))
          .version
      ).toBe(2);
      await question.makeService().recover();
      expect((await runs.getRun(question.run.id))?.status).toBe('succeeded');
      expect(await attention(question.execution.id)).toEqual({
        approvals: 0,
        questions: 0,
        actionable: 0
      });

      const approvalNode: NodeSpec = {
        ...baseNode('approval'),
        kind: 'HumanApproval',
        config: {
          humanApproval: {
            policyRef: 'named',
            approverUserIds: approvers,
            approvalMode: 'all',
            timeoutSeconds: 60
          }
        }
      };
      const approval = await startGraph(approvalNode);
      const task = (await approval.observe()).humanTasks[0]!;
      expect(await attention(approval.execution.id)).toEqual({
        approvals: 1,
        questions: 0,
        actionable: 0
      });
      const decision = (key: string, expectedVersion: number, approved = true) => ({
        approved,
        decisionKey: key,
        decisionDigest: workflowDigest({ approved }),
        expectedVersion
      });
      await expect(
        interactions.decide(scope.tenantId, owner, String(task.id), decision('outside', 1))
      ).rejects.toMatchObject({ code: 'workflow_interaction_forbidden' });
      const decided = await Promise.allSettled(
        approvers.map((user) =>
          interactions.decide(scope.tenantId, user, String(task.id), decision(user, 1))
        )
      );
      expect(decided.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      const pending = (await approval.observe()).humanTasks[0]!;
      expect(pending.status).toBe('pending');
      expect(pending.decisionCount).toBe(1);
      const loser = decided.findIndex((result) => result.status === 'rejected');
      expect(
        (
          await interactions.decide(
            scope.tenantId,
            approvers[loser]!,
            String(task.id),
            decision(approvers[loser]!, 2)
          )
        ).status
      ).toBe('approved');
      await approval.makeService().recover();
      expect((await runs.getRun(approval.run.id))?.status).toBe('succeeded');
      // Replaying one's exact decision remains a read of its original fact after completion.
      expect(
        (
          await interactions.decide(
            scope.tenantId,
            approvers[loser]!,
            String(task.id),
            decision(approvers[loser]!, 2)
          )
        ).decisionCount
      ).toBe(2);

      const mine = await startGraph({
        ...baseNode('mine'),
        kind: 'HumanApproval',
        config: {
          humanApproval: {
            policyRef: 'named',
            approverUserIds: [owner, approvers[0]!],
            approvalMode: 'all',
            timeoutSeconds: 60
          }
        }
      });
      const mineTask = (await mine.observe()).humanTasks[0]!;
      expect(await attention(mine.execution.id)).toEqual({
        approvals: 1,
        questions: 0,
        actionable: 1
      });
      await interactions.decide(scope.tenantId, owner, String(mineTask.id), decision('mine', 1));
      expect(await attention(mine.execution.id)).toEqual({
        approvals: 1,
        questions: 0,
        actionable: 0
      });
      await interactions.decide(
        scope.tenantId,
        approvers[0]!,
        String(mineTask.id),
        decision('peer', 2)
      );
      expect(await attention(mine.execution.id)).toEqual({
        approvals: 0,
        questions: 0,
        actionable: 0
      });
      await mine.makeService().recover();

      const rejected = await startGraph(approvalNode),
        rejectedTask = (await rejected.observe()).humanTasks[0]!;
      await interactions.decide(
        scope.tenantId,
        approvers[0]!,
        String(rejectedTask.id),
        decision('reject', 1, false)
      );
      await rejected.makeService().recover();
      expect((await runs.getRun(rejected.run.id))?.status).toBe('failed');

      const cancelled = await startGraph(approvalNode),
        cancelTask = (await cancelled.observe()).humanTasks[0]!;
      const stale = (await store.wait(scope.tenantId, String(cancelTask.id)))!;
      await queue.requestCancel(scope.tenantId, cancelled.execution.id);
      expect(await attention(cancelled.execution.id)).toEqual({
        approvals: 0,
        questions: 0,
        actionable: 0
      });
      await cancelled.service.cancel(cancelled.run.id);
      await expect(
        interactions.decide(scope.tenantId, approvers[0]!, stale.id, decision('late', 1))
      ).rejects.toMatchObject({ code: 'workflow_interaction_conflict' });
      expect(
        await store.updateWait(
          stale,
          {
            status: 'signalled',
            payload: null,
            signal_key: null,
            signal_digest: null,
            decisions: [],
            decided_by: owner
          },
          now
        )
      ).toBe(false);
      expect((await cancelled.observe()).humanTasks[0]?.status).toBe('cancelled');
      expect((await store.wait(scope.tenantId, stale.id))?.decisions).toEqual([]);

      const rewound = await startGraph(approvalNode);
      const oldTask = (await rewound.observe()).humanTasks[0]!;
      const currentRun = (await runs.getRun(rewound.run.id))!;
      const checkpoint = await runs.saveCheckpoint({
        id: newEntityId(),
        runId: currentRun.id,
        generation: currentRun.leaseGeneration,
        state: currentRun.driverState,
        reason: 'before-approval',
        now
      });
      expect(await runs.rewindRun(currentRun.id, checkpoint.id, now)).toMatchObject({
        outcome: 'rewound'
      });
      await expect(
        interactions.decide(
          scope.tenantId,
          approvers[0]!,
          String(oldTask.id),
          decision('stale-branch', 1)
        )
      ).rejects.toMatchObject({ code: 'workflow_interaction_conflict' });
      expect(await attention(rewound.execution.id)).toEqual({
        approvals: 0,
        questions: 0,
        actionable: 0
      });
      expect((await rewound.observe()).humanTasks[0]?.status).toBe('cancelled');
      await rewound.makeService().recover();
      const newTasks = (await rewound.observe()).humanTasks;
      expect(newTasks).toHaveLength(2);
      const freshTask = newTasks.find((task) => task.status === 'pending')!;
      expect(freshTask.id).not.toBe(oldTask.id);
      await interactions.decide(
        scope.tenantId,
        approvers[0]!,
        String(freshTask.id),
        decision('fresh-a', 1)
      );
      await interactions.decide(
        scope.tenantId,
        approvers[1]!,
        String(freshTask.id),
        decision('fresh-b', 2)
      );
      await rewound.makeService().recover();
      expect((await runs.getRun(rewound.run.id))?.status).toBe('succeeded');

      const expiredHuman = await startGraph({
        ...baseNode('expired-question'),
        kind: 'Question',
        config: {
          question: { question: literal('Still here?'), options: ['yes', 'no'], timeoutSeconds: 1 }
        }
      });
      expect(await attention(expiredHuman.execution.id)).toEqual({
        approvals: 0,
        questions: 1,
        actionable: 1
      });
      now = new Date(now.getTime() + 2000);
      expect(await attention(expiredHuman.execution.id)).toEqual({
        approvals: 0,
        questions: 0,
        actionable: 0
      });
      await expiredHuman.service.cancel(expiredHuman.run.id);
      const expired = await startGraph({
        ...baseNode('event'),
        kind: 'EventReceive',
        config: { eventReceive: { eventType: 'late', timeoutSeconds: 1 } }
      });
      const expiredWait = (await expired.observe()).waits[0]!;
      now = new Date(now.getTime() + 2000);
      await expect(
        interactions.signal(scope.tenantId, expired.execution.id, owner, {
          ...signal,
          waitSubscriptionId: expiredWait.id
        })
      ).rejects.toMatchObject({ code: 'workflow_interaction_conflict' });
      await expired.makeService().recover();
      expect((await expired.observe()).waits[0]?.status).toBe('timed_out');
      expect((await runs.getRun(expired.run.id))?.status).toBe('succeeded');

      const timer = await startGraph({
        ...baseNode('timer'),
        kind: 'Wait',
        config: { wait: { durationSeconds: 5, timeoutSeconds: 30 } }
      });
      const before = (await timer.observe()).waits[0]!;
      if (db) {
        await db.close();
        db = await SqliteDatabase.open(join(root, 'interactions.sqlite'));
        runs = await SqliteRunStore.open(db);
        queue = await openSqliteWorkflowExecutionStore(db);
        store = sqliteWorkflowInteractionStore(db);
        interactions = new StoredWorkflowInteractions(store, () => now);
      } else interactions = new StoredWorkflowInteractions(store, () => now);
      expect((await timer.observe()).waits[0]).toEqual(before);
      now = new Date(now.getTime() + 6000);
      await timer.makeService().recover();
      expect((await runs.getRun(timer.run.id))?.status).toBe('succeeded');
      expect((await timer.observe()).waits[0]).toMatchObject({
        id: before.id,
        deadline: before.deadline,
        status: 'signalled'
      });

      const effect = await startGraph({
        ...baseNode('event'),
        kind: 'EventReceive',
        config: { eventReceive: { eventType: 'effect-check', timeoutSeconds: 60 } }
      });
      const callId = newEntityId();
      const created = await runs.createCall({
        callId,
        runId: effect.run.id,
        kind: 'tool',
        capabilityId: 'isolated-undispatched-effect',
        capabilityVersion: '1',
        input: { operation: 'write' },
        idempotencyKey: 'effect-reservation',
        sideEffect: 'external-unknown',
        deadlineAt: null,
        approvalWaiver: 'resource-authorized',
        now
      });
      expect(created.outcome).toBe('created');
      const claimed = await runs.claimDispatch({
        workerId: 'interrupted-owner',
        leaseTtlMs: 1000,
        now,
        selectTarget: () => ({ id: 'undispatched-target', kind: 'local-trusted' })
      });
      expect(claimed?.call.id).toBe(callId);
      now = new Date(now.getTime() + 2000);
      await runs.recoverExpired({ now, limit: 20 });
      const candidate = await interactions.effectCandidate(
        scope.tenantId,
        effect.execution.id,
        callId
      );
      const body = {
        effectKey: callId,
        resolutionKey: 'operator-evidence',
        outcome: 'confirmed_not_applied',
        expectedVersion: candidate.version,
        expectedFenceToken: candidate.fenceToken,
        expectedRequestDigest: candidate.requestDigest,
        expectedProviderRef: candidate.providerRef,
        receiptRef: 'isolated-storage-evidence',
        receiptDigest: workflowDigest({ applied: false }),
        reason: 'Isolated reconciliation record; no invocation occurred'
      };
      await expect(
        interactions.resolveEffect(scope.tenantId, effect.execution.id, owner, {
          ...body,
          expectedFenceToken: 999
        })
      ).rejects.toMatchObject({ code: 'workflow_interaction_conflict' });
      await expect(
        interactions.resolveEffect(scope.tenantId, effect.execution.id, owner, {
          ...body,
          outcome: 'confirmed_applied'
        })
      ).rejects.toMatchObject({ code: 'workflow_interaction_invalid' });
      const attestation = { ...body, outcome: 'confirmed_applied' };
      await expect(
        interactions.recordAttestation(scope.tenantId, effect.execution.id, owner, {
          ...attestation,
          expectedFenceToken: 999
        })
      ).rejects.toMatchObject({ code: 'workflow_interaction_conflict' });
      await expect(
        interactions.recordAttestation(scope.tenantId, effect.execution.id, owner, {
          ...attestation,
          result: {}
        })
      ).rejects.toMatchObject({ code: 'workflow_interaction_invalid' });
      const recorded = await Promise.all(
        Array.from({ length: 6 }, () =>
          interactions.recordAttestation(scope.tenantId, effect.execution.id, owner, attestation)
        )
      );
      expect(recorded.filter((row) => row.created)).toHaveLength(1);
      if (db) {
        await db.close();
        db = await SqliteDatabase.open(join(root, 'interactions.sqlite'));
        store = sqliteWorkflowInteractionStore(db);
        runs = await SqliteRunStore.open(db);
        queue = await openSqliteWorkflowExecutionStore(db);
      } else await reopenPostgres!();
      interactions = new StoredWorkflowInteractions(store, () => now);
      expect(
        await interactions.recordAttestation(
          scope.tenantId,
          effect.execution.id,
          owner,
          attestation
        )
      ).toMatchObject({ created: false });
      await expect(
        interactions.recordAttestation(
          scope.tenantId,
          effect.execution.id,
          approvers[0]!,
          attestation
        )
      ).rejects.toMatchObject({ code: 'workflow_interaction_conflict' });
      await expect(
        interactions.recordAttestation(scope.tenantId, effect.execution.id, owner, {
          ...body,
          resolutionKey: 'competing-attestation'
        })
      ).rejects.toMatchObject({ code: 'workflow_interaction_conflict' });
      expect((await effect.observe()).effects[0]).toMatchObject({
        status: 'unknown',
        attestation: { outcome: 'confirmed_applied', decidedBy: owner, receiptRef: body.receiptRef }
      });
      await expect(
        interactions.effectCandidate(scope.tenantId, effect.execution.id, callId, true)
      ).rejects.toMatchObject({ code: 'workflow_interaction_not_found' });
      expect(
        await interactions.poll(
          { node: effect.node, input: parseGraphValue('{}') } as GraphNodeRequest,
          (await runs.getRun(effect.run.id))!,
          (await runs.listCalls(effect.run.id))[0]!
        )
      ).toEqual({ kind: 'waiting' });
      expect((await runs.listCalls(effect.run.id))[0]?.attemptCount).toBe(1);
      const resolutions = await Promise.all(
        Array.from({ length: 6 }, () =>
          interactions.resolveEffect(scope.tenantId, effect.execution.id, owner, body)
        )
      );
      expect(resolutions.filter((row) => row.created)).toHaveLength(1);
      await expect(
        interactions.resolveEffect(scope.tenantId, effect.execution.id, owner, {
          ...body,
          reason: 'changed'
        })
      ).rejects.toMatchObject({ code: 'workflow_interaction_conflict' });
      expect((await effect.observe()).effects[0]?.status).toBe('confirmed_not_applied');
      const call = (await runs.listCalls(effect.run.id))[0]!;
      const request = { node: effect.node, input: parseGraphValue('{}') } as GraphNodeRequest;
      expect(
        await interactions.poll(request, (await runs.getRun(effect.run.id))!, call)
      ).toMatchObject({ kind: 'ready', outcome: 'failed', code: 'workflow_effect_not_applied' });
      expect((await runs.listCalls(effect.run.id))[0]?.attemptCount).toBe(1);
      const lateCallId = newEntityId();
      expect(
        (
          await runs.createCall({
            callId: lateCallId,
            runId: effect.run.id,
            kind: 'tool',
            capabilityId: 'isolated-undispatched-effect',
            capabilityVersion: '1',
            input: { operation: 'write', second: true },
            idempotencyKey: 'late-reservation',
            sideEffect: 'external-unknown',
            deadlineAt: null,
            approvalWaiver: 'resource-authorized',
            now
          })
        ).outcome
      ).toBe('created');
      expect(
        (
          await runs.claimDispatch({
            workerId: 'interrupted-owner',
            leaseTtlMs: 1000,
            now,
            selectTarget: () => ({ id: 'undispatched-target', kind: 'local-trusted' })
          })
        )?.call.id
      ).toBe(lateCallId);
      now = new Date(now.getTime() + 2000);
      await runs.recoverExpired({ now, limit: 20 });
      const beforeCancel = (await store.effect(scope.tenantId, effect.run.id, lateCallId))!;
      expect(beforeCancel.status).toBe('unknown');
      await effect.makeService().cancel(effect.run.id);
      expect(
        await store.insertResolution(beforeCancel, {
          tenant_id: scope.tenantId,
          run_id: effect.run.id,
          call_id: lateCallId,
          generation: beforeCancel.generation,
          resolution_key: 'after-cancel',
          intent_digest: workflowDigest('after-cancel'),
          outcome: 'confirmed_not_applied',
          request_digest: workflowDigest(beforeCancel.input),
          provider_ref: beforeCancel.provider_ref!,
          receipt_ref: 'isolated-storage-evidence',
          receipt_digest: workflowDigest({ applied: false }),
          result: null,
          reason: 'Cancellation fence check',
          resolved_by: owner,
          created_at: now
        })
      ).toBe(false);
      expect(
        await store.resolution(scope.tenantId, effect.run.id, { key: 'after-cancel' })
      ).toBeNull();
    } finally {
      for (const close of cleanup.reverse()) await close();
    }
  }, 180000);
}

it('upgrades existing SQLite v1 waits without changing identity or deadline and reopens v2', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-workflow-wait-upgrade-'));
  let db = await SqliteDatabase.open(join(root, 'legacy.sqlite'));
  try {
    const runs = await SqliteRunStore.open(db),
      now = new Date();
    const tenantId = newEntityId(),
      runId = newEntityId(),
      id = newEntityId();
    const submitted = await runs.submitRun({
      tenantId,
      workspaceId: newEntityId(),
      runId,
      taskId: newEntityId(),
      authority: 'migration-check',
      idempotencyKey: 'legacy-wait',
      idempotencyDigest: 'legacy-wait',
      prompt: 'input',
      tools: [],
      budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 60000 },
      binding: null,
      principal: null,
      history: null,
      now
    });
    if (submitted.outcome !== 'created') throw new Error('Expected new run');
    await runs.advanceDriver(runId, submitted.run.driverVersion, { status: 'running' }, now);
    // Exact v1 migration, including its recorded checksum, from the prior local adapter.
    await db.migrate('graph-waits', 1, [
      {
        sql: `CREATE TABLE native_graph_waits(
      id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,run_id TEXT NOT NULL,request_key TEXT NOT NULL,
      node_id TEXT NOT NULL,node_kind TEXT NOT NULL,path_id TEXT NOT NULL,kind TEXT NOT NULL,
      not_before INTEGER NOT NULL,deadline INTEGER NOT NULL,configuration TEXT NOT NULL,input TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',payload TEXT,version INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,UNIQUE(run_id,request_key))`
      }
    ]);
    const facts = {
      id,
      tenant_id: tenantId,
      run_id: runId,
      request_key: 'original-request',
      node_id: 'wait',
      node_kind: 'Wait',
      path_id: '',
      kind: 'timer',
      not_before: new Date(now.getTime() + 1000),
      deadline: new Date(now.getTime() + 60000),
      configuration: { durationSeconds: 1, timeoutSeconds: 60 },
      input: parseGraphValue('"input"')
    };
    await db.query(
      `INSERT INTO native_graph_waits(id,tenant_id,run_id,request_key,node_id,node_kind,path_id,kind,not_before,deadline,configuration,input,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        id,
        tenantId,
        runId,
        facts.request_key,
        facts.node_id,
        facts.node_kind,
        '',
        'timer',
        facts.not_before.getTime(),
        facts.deadline.getTime(),
        JSON.stringify(facts.configuration),
        JSON.stringify(facts.input),
        now.getTime(),
        now.getTime()
      ]
    );
    await openSqliteWorkflowExecutionStore(db);
    await db.close();
    db = await SqliteDatabase.open(join(root, 'legacy.sqlite'));
    const stores = [sqliteWorkflowInteractionStore(db), sqliteWorkflowInteractionStore(db)];
    await Promise.all(stores.map((store) => store.initialize()));
    expect(await stores[0]!.wait(tenantId, id)).toMatchObject({
      id,
      version: 1,
      decisions: [],
      deadline: facts.deadline,
      not_before: facts.not_before
    });
    expect(
      await stores[1]!.ensureAndPoll(
        { ...facts, id: newEntityId(), not_before: new Date(now.getTime() + 99999) },
        new Date(now.getTime() + 2000)
      )
    ).toEqual({ status: 'signalled', payload: null });
    const settled = await stores[0]!.wait(tenantId, id);
    expect(settled).toMatchObject({
      id,
      version: 2,
      status: 'signalled',
      deadline: facts.deadline,
      not_before: facts.not_before
    });
    await db.close();
    db = await SqliteDatabase.open(join(root, 'legacy.sqlite'));
    const reopened = sqliteWorkflowInteractionStore(db);
    await reopened.initialize();
    expect(await reopened.wait(tenantId, id)).toEqual(settled);
    const versions = await db.query(
      "SELECT domain,version FROM keeco_schema_versions WHERE domain IN ('graph-waits','workflow-effect-attestations','workflow-runtime-waits') ORDER BY domain"
    );
    expect(versions.rows).toEqual([
      { domain: 'graph-waits', version: 2 },
      { domain: 'workflow-effect-attestations', version: 1 },
      { domain: 'workflow-runtime-waits', version: 1 }
    ]);
    expect((await db.query('SELECT not_before,deadline FROM workflow_runtime_waits')).rows).toEqual(
      [{ not_before: facts.not_before.toISOString(), deadline: facts.deadline.toISOString() }]
    );
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
