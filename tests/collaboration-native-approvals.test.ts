import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import {
  AgentRunService,
  EchoModelAdapter,
  InMemoryRunStore,
  LocalTrustedTarget,
  PgRunStore,
  type RunStore
} from '@keeco/agent-runtime';
import {
  CollaborationService,
  InMemoryCollaborationStore,
  PgCollaborationStore,
  approvalDecisionDigest,
  type CollaborationStore,
  type OuterRunRecord
} from './helpers/retired-collaboration/index.js';
import { toLegacyRunView } from './helpers/retired-api/collaboration-ws.js';
import { runApproval } from './helpers/permission-policy.js';

const scope = { tenantId: 'approval-tenant', workspaceId: 'default' };
const principal = { subjectKind: 'user' as const, subjectId: 'owner', source: 'ws-session' };
for (const backend of ['memory', 'pg'] as const) {
  const suite =
    backend === 'pg' && !existsSync('.local/test-database.yaml') ? describe.skip : describe;
  suite(`${backend} collaboration native approvals`, () => {
    let ledger: RunStore;
    let store: CollaborationStore;
    let pool: Pool | undefined;
    let schema: string;
    const databases: { pool: Pool; schema: string }[] = [];
    let runs: AgentRunService;
    let collab: CollaborationService;
    let effects: number;
    let live: boolean;
    function compose() {
      runs = new AgentRunService({
        approvalPolicy: runApproval(ledger),
        store: ledger,
        scope,
        authority: 'test',
        workerId: randomBytes(5).toString('hex'),
        targets: [
          new LocalTrustedTarget(new EchoModelAdapter(), [
            {
              id: 'approval.write',
              version: '1.0.0',
              sideEffect: 'idempotent',
              async run(input) {
                effects++;
                return { text: input.text };
              }
            }
          ])
        ],
        revalidator: {
          async revalidateForDispatch() {
            return live
              ? { ok: true }
              : { ok: false, reason: 'account_disabled', message: 'Revoked' };
          }
        }
      });
      collab = new CollaborationService({
        store,
        runs,
        runLedger: ledger,
        scope,
        publishedAgents: {
          async resolve(input) {
            return { agentId: input.agentId, prompt: input.outerPrompt, tools: ['approval.write'] };
          }
        }
      });
    }
    beforeEach(async () => {
      effects = 0;
      live = true;
      if (backend === 'pg') {
        const config = await loadConfig('.local/test-database.yaml');
        if (!config.database) throw new Error('Missing test database');
        schema = `collab_approvals_${randomBytes(8).toString('hex')}`;
        pool = createPool(boundedTestDatabase(config.database, schema), () => {});
        databases.push({ pool, schema });
        // The retired outer projection uses its last historical schema. Native
        // approvals and execution receipts use today's complete ledger schema.
        await migrate(pool, resolve('migrations'), schema, { throughVersion: '0202' });
        const runtimeSchema = `approval_runtime_${randomBytes(8).toString('hex')}`;
        const runtimePool = createPool(
          boundedTestDatabase(config.database, runtimeSchema),
          () => {}
        );
        databases.push({ pool: runtimePool, schema: runtimeSchema });
        await migrateTestSchema(runtimePool, runtimeSchema);
        ledger = new PgRunStore(runtimePool);
        store = new PgCollaborationStore(pool);
      } else {
        ledger = new InMemoryRunStore();
        store = new InMemoryCollaborationStore();
      }
      compose();
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      for (const database of databases.splice(0).reverse()) {
        try {
          await dropTestSchema(database.pool, database.schema);
        } finally {
          await database.pool.end();
        }
      }
      pool = undefined;
    });
    async function waiting() {
      const space = await collab.createCollaboration({
        kind: 'group',
        purpose: 'general',
        title: 'native approval',
        ownerId: 'owner'
      });
      const result = await collab.submitRun({
        collaborationId: space.id,
        requestKey: 'run',
        prompt: '[use-tool] exact value',
        agents: ['agent-a', 'agent-b'],
        principal,
        approvalMode: 'always_ask'
      });
      if (result.outcome !== 'created') throw new Error('Missing run');
      await runs.drain();
      const run = await collab.reconcile(result.run.id);
      if (!run?.waiting?.nativeCall) throw new Error('No native approval');
      expect(effects).toBe(0);
      return run;
    }
    function decide(run: OuterRunRecord, approved = true) {
      const interactionId = run.waiting!.interactionId!;
      const decisionKey = approved ? 'approve' : 'reject';
      return {
        authorId: 'owner',
        approved,
        interactionId,
        expectedVersion: run.version,
        decisionKey,
        decisionDigest: approvalDecisionDigest({
          runId: run.id,
          interactionId,
          expectedVersion: run.version,
          decisionKey
        })
      };
    }
    it('keeps the exact native runs, serializes branch approvals, and replays old decisions without approving the next call', async () => {
      const first = await waiting();
      const ids = first.branches!.map((branch) => branch.innerRunId);
      const calls = await ledger.listCalls(first.waiting!.nativeCall!.runId);
      expect(calls.find((call) => call.kind === 'tool')?.attemptCount).toBe(0);
      const view = toLegacyRunView(first);
      expect(view['status']).toBe('waiting_approval');
      expect(view['approvalRequest']).toMatchObject({
        scope: 'operation',
        stepId: first.waiting!.nativeCall!.callId
      });
      compose();
      expect((await collab.decideApproval(first.id, decide(first))).outcome).toBe('accepted');
      const second = (await collab.getOuterRun(first.id))!;
      expect(second.waiting?.nativeCall?.callId).not.toBe(first.waiting!.nativeCall!.callId);
      expect((await collab.decideApproval(first.id, decide(first))).outcome).toBe('accepted');
      await runs.drain();
      expect(effects).toBe(1);
      expect((await collab.getOuterRun(first.id))?.waiting?.interactionId).toBe(
        second.waiting!.interactionId
      );
      expect((await collab.decideApproval(first.id, decide(second))).outcome).toBe('accepted');
      await runs.drain();
      const done = await collab.reconcile(first.id);
      expect(done?.status).toBe('succeeded');
      expect(effects).toBe(2);
      expect(done?.branches!.map((branch) => branch.innerRunId)).toEqual(ids);
      expect(done?.attemptCount).toBe(1);
      expect((await collab.decideApproval(first.id, decide(first))).outcome).toBe('accepted');
    });
    it('rejects foreign actors, stale versions, forged actions and missing interaction identity', async () => {
      const run = await waiting();
      const input = decide(run);
      for (const changed of [
        { authorId: 'other' },
        { expectedVersion: run.version + 1 },
        { decisionDigest: 'forged' },
        { interactionId: 'foreign' }
      ]) {
        expect((await collab.decideApproval(run.id, { ...input, ...changed })).outcome).toBe(
          'rejected'
        );
      }
      expect(
        (await collab.decideApproval(run.id, { authorId: 'owner', approved: true })).outcome
      ).toBe('rejected');
      await runs.drain();
      expect(effects).toBe(0);
    });
    it('recovers a decision committed before the outer projection write fails', async () => {
      const run = await waiting();
      vi.spyOn(store, 'updateOuterRun').mockRejectedValueOnce(new Error('projection unavailable'));
      await expect(collab.decideApproval(run.id, decide(run))).rejects.toThrow(
        'projection unavailable'
      );
      compose();
      const recovered = await collab.reconcile(run.id);
      expect(recovered?.waiting?.nativeCall?.callId).not.toBe(run.waiting!.nativeCall!.callId);
      expect((await collab.decideApproval(run.id, decide(run))).outcome).toBe('accepted');
      await runs.drain();
      expect(effects).toBe(1);
    });
    it('settles rejection with zero effects and never launches a continuation', async () => {
      const run = await waiting();
      expect((await collab.decideApproval(run.id, decide(run, false))).outcome).toBe('accepted');
      await runs.drain();
      const next = (await collab.reconcile(run.id))!;
      expect(next.waiting?.nativeCall?.callId).not.toBe(run.waiting!.nativeCall!.callId);
      await collab.decideApproval(run.id, decide(next, false));
      await runs.drain();
      const done = await collab.reconcile(run.id);
      expect(done?.status).toBe('succeeded');
      expect(
        done?.branches!.every((branch) => branch.output?.includes('tool_approval_rejected'))
      ).toBe(true);
      expect(done?.attemptCount).toBe(1);
      expect(effects).toBe(0);
      expect(done?.branches!.map((branch) => branch.innerRunId)).toEqual(
        run.branches!.map((branch) => branch.innerRunId)
      );
    });
    it('accepts only one choice in conflicting decisions and respects cancellation', async () => {
      const run = await waiting();
      const outcomes = await Promise.all([
        collab.decideApproval(run.id, decide(run)),
        collab.decideApproval(run.id, decide(run, false))
      ]);
      expect(outcomes.map((value) => value.outcome).sort()).toEqual(['accepted', 'rejected']);
      const pending = (await collab.getOuterRun(run.id))!;
      await collab.command(run.id, 'cancel');
      if (pending.waiting)
        expect((await collab.decideApproval(run.id, decide(pending))).outcome).toBe('rejected');
      await runs.drain();
      expect(effects).toBe(0);
    });
    it('converges native cancellation while another branch is awaiting approval', async () => {
      const run = await waiting();
      const other = run.branches!.find(
        (branch) => branch.innerRunId !== run.waiting!.nativeCall!.runId
      )!;
      await runs.cancel(other.innerRunId!);
      const done = await collab.reconcile(run.id);
      expect(done?.status).toBe('cancelled');
      expect(toLegacyRunView(done!)['approvalRequest']).toBeUndefined();
      expect((await collab.decideApproval(run.id, decide(run))).outcome).toBe('rejected');
      await runs.drain();
      expect(effects).toBe(0);
    });

    it('does not turn approval into a permission grant after owner revocation', async () => {
      const run = await waiting();
      live = false;
      await collab.decideApproval(run.id, decide(run));
      await runs.drain();
      expect(effects).toBe(0);
      expect((await collab.reconcile(run.id))?.status).toBe('failed');
    });
    it('freezes plan permission mode on the outer and native run and binds request-key semantics', async () => {
      const space = await collab.createCollaboration({
        kind: 'personal',
        purpose: 'general',
        title: 'plan policy',
        ownerId: 'owner'
      });
      const drafted = await collab.draftPlan({
        collaborationId: space.id,
        requestKey: 'plan',
        goal: 'hello',
        permissionMode: 'always_ask'
      });
      if (drafted.outcome !== 'drafted') throw new Error('Draft failed');
      const result = await collab.confirmPlan(space.id, drafted.plan, principal);
      if (result.outcome !== 'confirmed') throw new Error('Confirm failed');
      expect(result.run.approvalMode).toBe('always_ask');
      expect((await ledger.getRun(result.run.innerRunId!))?.input.approvalMode).toBe('always_ask');
      expect(
        (
          await collab.submitRun({
            collaborationId: space.id,
            requestKey: result.run.requestKey,
            prompt: 'hello',
            principal,
            approvalMode: 'full_access'
          })
        ).outcome
      ).toBe('conflict');
    });
  });
}
