import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
import { SqlRunToolApprovalPort } from '@keeco/plugin-platform';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { Context } from '@keeco/cordis';
import type { Pool } from 'pg';
import type { SideEffect, ToolApprovalMode } from '@keeco/contracts';
import { toolReviewApprovalPrefix } from '@keeco/contracts';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { MonitorService } from '@keeco/monitor';
import { newEntityId } from '@keeco/ids';
import {
  AgentRunService,
  InMemoryRunStore,
  PgRunStore,
  LocalTrustedTarget,
  EchoModelAdapter,
  approvalDigest,
  type ApprovalDecisionInput,
  type ExecutionPrincipal,
  type RunStore,
  type CallRecord,
  type ToolApprovalPolicy
} from '@keeco/agent-runtime';
import { callDecisionFrom, createRunToolApprovalPolicy } from '@keeco/execution-plane';
import { registerRunRoutes } from '../apps/api/src/runs.js';
import { permissionControl } from './helpers/permission-policy.js';

const principal: ExecutionPrincipal = {
  tenantId: 'approval-tenant',
  workspaceId: 'default',
  subject: { kind: 'user', id: 'owner' },
  source: 'http-session',
  delegatedBy: null
};

for (const backend of ['memory', 'pg'] as const) {
  const suite =
    backend === 'pg' && !existsSync('.local/test-database.yaml') ? describe.skip : describe;
  suite(`${backend} durable tool approvals`, () => {
    let store: RunStore;
    let pool: Pool | undefined;
    let schema: string;
    let effects: number;
    let live: boolean;
    let currentTime: Date;
    beforeEach(async () => {
      effects = 0;
      live = true;
      currentTime = new Date();
      if (backend === 'pg') {
        const config = await loadConfig('.local/test-database.yaml');
        if (!config.database) throw new Error('PostgreSQL configuration required');
        schema = `approvals_${randomBytes(8).toString('hex')}`;
        pool = createPool({ ...config.database, schema }, () => {});
        await migrateTestSchema(pool, schema);
        store = new PgRunStore(pool);
      } else store = new InMemoryRunStore();
    });
    afterEach(async () => {
      if (pool) {
        try {
          await dropTestSchema(pool, schema);
        } finally {
          await pool.end();
          pool = undefined;
        }
      }
    });

    // Every executor takes its tool-call verdicts from the permission plugin, weighed
    // over the host facts the given waiver policy supplies. Without a composed policy the
    // run loop has nobody to ask.
    function service(
      sideEffect: SideEffect = 'idempotent',
      sideEffectForInput?: (input: Readonly<Record<string, unknown>>) => SideEffect,
      waivers: ToolApprovalPolicy = { waiver: async () => null },
      composed = true
    ) {
      return new AgentRunService({
        store,
        ...(composed
          ? {
              approvalPolicy: callDecisionFrom(
                createRunToolApprovalPolicy(store, waivers, undefined, permissionControl)
              )
            }
          : {}),
        scope: principal,
        authority: 'test',
        workerId: randomBytes(5).toString('hex'),
        now: () => currentTime,
        targets: [
          new LocalTrustedTarget(new EchoModelAdapter(), [
            {
              id: 'approval.write',
              version: '1.0.0',
              sideEffect,
              ...(sideEffectForInput ? { sideEffectForInput } : {}),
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
              : { ok: false, reason: 'account_disabled', message: 'Revoked fixture owner' };
          }
        }
      });
    }

    async function waiting(
      mode: ToolApprovalMode = 'always_ask',
      effect: SideEffect = 'idempotent',
      runDeadlineMs?: number,
      composed = true
    ) {
      const api = service(effect, undefined, undefined, composed);
      const submitted = await api.submit(
        {
          idempotencyKey: randomBytes(12).toString('hex'),
          prompt: '[use-tool] write exact value',
          tools: ['approval.write'],
          approvalMode: mode,
          ...(runDeadlineMs === undefined ? {} : { budget: { runDeadlineMs } })
        },
        { principal }
      );
      if (submitted.outcome !== 'created') throw new Error('Submission not created');
      await api.drain();
      const call = (await store.listCalls(submitted.run.id)).find((row) => row.kind === 'tool');
      if (!call) throw new Error('Tool intent missing');
      return { api, call, runId: submitted.run.id };
    }

    function decision(
      call: CallRecord,
      choice: 'approved' | 'rejected' = 'approved'
    ): ApprovalDecisionInput {
      if (!call.approval) throw new Error('Approval missing');
      return {
        runId: call.runId,
        callId: call.id,
        requestDigest: call.approval.requestDigest,
        decision: choice,
        principal,
        now: currentTime
      };
    }

    it('changes live mode atomically, releases a pending call on the next pass and persists without rewriting submission', async () => {
      const { runId, call } = await waiting('on_demand');
      const before = (await store.getRun(runId))!;
      const app = Fastify();
      registerRunRoutes(app, {
        service: service(),
        store,
        scope: principal,
        monitor: new MonitorService(new Context(), { capacity: 32 }),
        principalOf: () => principal,
        kickExecution: () => {}
      });
      try {
        const initial = await app.inject({
          method: 'GET',
          url: `/api/v1/runs/${runId}/approval-mode`
        });
        expect(initial.json()).toEqual({ mode: 'on_demand', revision: 0 });
        const request = {
          method: 'POST' as const,
          url: `/api/v1/runs/${runId}/approval-mode`,
          payload: { mode: 'full_access', expectedRevision: 0 }
        };
        expect((await app.inject(request)).json()).toEqual({ mode: 'full_access', revision: 1 });
        expect((await app.inject(request)).statusCode).toBe(200);
        if (pool) store = new PgRunStore(pool);
        const updated = (await store.getRun(runId))!;
        expect(updated.input).toEqual(before.input);
        expect(updated.idempotencyDigest).toBe(before.idempotencyDigest);
        expect(updated.approvalPolicy).toMatchObject({
          mode: 'full_access',
          revision: 1,
          updatedBy: principal.subject.id
        });
        const approval = async () =>
          (await store.listCalls(runId)).find((row) => row.id === call.id)?.approval;
        // The switch decides nothing by itself: the policy answers again when the call is
        // claimed, and full access lets it through.
        expect(await approval()).toMatchObject({ status: 'pending', decidedBy: null });
        await Promise.all([service().drain(), service().drain()]);
        expect(effects).toBe(1);
        expect(await approval()).toMatchObject({
          status: 'approved',
          decidedBy: 'policy:recheck:1'
        });
        expect((await store.getRun(runId))?.status).toBe('succeeded');
        expect(
          (await store.listEvents(runId, 0, 100)).events.filter(
            (e) => e.type === 'run.approval_mode_changed'
          )
        ).toHaveLength(1);
      } finally {
        await app.close();
      }
    });

    it('rejects foreign controls and stale revisions, and restores stricter gating before dispatch', async () => {
      const { runId, call } = await waiting('on_demand');
      const change = {
        runId,
        mode: 'full_access' as const,
        expectedRevision: 0,
        principal,
        now: currentTime
      };
      expect(
        await store.changeApprovalMode!({
          ...change,
          principal: { ...principal, subject: { kind: 'user', id: 'stranger' } }
        })
      ).toEqual({ outcome: 'rejected', reason: 'not-found' });
      const raced = await Promise.all([
        store.changeApprovalMode!(change),
        store.changeApprovalMode!({ ...change, mode: 'always_ask' })
      ]);
      expect(raced.filter((r) => r.outcome === 'changed')).toHaveLength(1);
      expect(raced.filter((r) => r.outcome === 'rejected')).toHaveLength(1);
      expect(
        await store.changeApprovalMode!({ ...change, mode: 'always_ask', expectedRevision: 1 })
      ).toMatchObject({ outcome: 'changed', revision: 2 });
      expect(
        (await store.listCalls(runId)).find((row) => row.id === call.id)?.approval?.status
      ).toBe('pending');
      await service().drain();
      expect(effects).toBe(0);
      expect(await store.changeApprovalMode!(change)).toMatchObject({
        outcome: 'rejected',
        reason: 'conflict'
      });
      await store.decideApproval(decision(call, 'rejected'));
      await store.changeApprovalMode!({ ...change, expectedRevision: 2 });
      await service().drain();
      expect(effects).toBe(0);
      expect(await store.changeApprovalMode!({ ...change, expectedRevision: 3 })).toMatchObject({
        outcome: 'rejected',
        reason: 'stale'
      });
    });

    it('releases a pending prompt for a read when the policy answers again under on_risk', async () => {
      const { runId, call } = await waiting('always_ask', 'none');
      const change = { runId, mode: 'on_risk' as const, principal, now: currentTime };
      const approval = async () =>
        (await store.listCalls(runId)).find((row) => row.id === call.id)?.approval;
      expect(await store.changeApprovalMode!({ ...change, expectedRevision: 0 })).toMatchObject({
        outcome: 'changed',
        revision: 1
      });
      // The new level alone changes nothing on the call.
      expect(await approval()).toMatchObject({ status: 'pending', decidedBy: null });
      await service('none').drain();
      expect(effects).toBe(1);
      expect(await approval()).toMatchObject({
        status: 'approved',
        decidedBy: 'policy:recheck:1'
      });
    });

    if (backend === 'pg')
      it('leaves native policy cards to the live recheck without waiving explicit asks', async () => {
        const { runId } = await waiting('on_demand');
        const port = new SqlRunToolApprovalPort(postgresEngine(pool!));
        const recheck = (callId: string, revision: number) =>
          port.decideApproval({
            runId,
            callId,
            decision: 'approved',
            requestDigest: 'a'.repeat(64),
            decidedBy: `policy:recheck:${revision}`,
            now: new Date()
          });
        const status = async (callId: string) =>
          (await port.listApprovals(runId)).find((row) => row.callId === callId)?.status;
        const pending = {
          runId,
          runtimeSessionId: 'policy-session',
          callId: 'native-policy',
          toolName: 'write',
          argumentsDigest: 'a'.repeat(64),
          argumentsJson: '{}',
          reason: 'policy',
          writerFence: 'fence',
          expiresAt: new Date(Date.now() + 60_000),
          policyRevision: 0
        };
        await port.recordPendingApproval(pending);
        const { policyRevision: _revision, ...explicit } = pending;
        await port.recordPendingApproval({ ...explicit, callId: 'explicit' });
        const approvalWaiter = port.awaitApproval(
          runId,
          pending.callId,
          new AbortController().signal
        );
        await store.changeApprovalMode!({
          runId,
          mode: 'full_access',
          expectedRevision: 0,
          principal,
          now: currentTime
        });
        // The level change decides nothing by itself; the live recheck releases the waiter.
        expect(await status(pending.callId)).toBe('pending');
        expect((await recheck(pending.callId, 1)).outcome).toBe('decided');
        expect(await approvalWaiter).toBe('approved-by-policy');
        expect(await status('explicit')).toBe('pending');
        // An ask decided under the former level and recorded after the change waits as well.
        const racing = await port.recordPendingApproval({ ...pending, callId: 'late-record' });
        expect(racing).toMatchObject({
          outcome: 'recorded',
          record: { status: 'pending', decidedBy: null }
        });
        expect((await recheck('late-record', 1)).outcome).toBe('decided');
        await store.changeApprovalMode!({
          runId,
          mode: 'always_ask',
          expectedRevision: 1,
          principal,
          now: currentTime
        });
        // A stricter level keeps the released card until the policy asks again.
        expect(await status('late-record')).toBe('approved');
        expect(
          await port.recordPendingApproval({ ...pending, callId: 'late-record', policyRevision: 2 })
        ).toMatchObject({ outcome: 'resumed', record: { status: 'pending', decidedBy: null } });
        await port.recordPendingApproval({
          ...pending,
          callId: 'read-only',
          policyRevision: 2,
          policySideEffect: 'none'
        });
        await store.changeApprovalMode!({
          runId,
          mode: 'on_demand',
          expectedRevision: 2,
          principal,
          now: currentTime
        });
        expect(await status('read-only')).toBe('pending');
        expect((await recheck('read-only', 3)).outcome).toBe('decided');
        for (const callId of ['late-record', 'explicit'])
          expect(await status(callId)).toBe('pending');
      });

    if (backend === 'pg')
      it('binds a review to its revision and leaves cards to the live recheck on switching to on_risk', async () => {
        const { runId } = await waiting('on_demand');
        const port = new SqlRunToolApprovalPort(postgresEngine(pool!));
        const base = {
          runId,
          runtimeSessionId: 'risk-session',
          toolName: 'write',
          argumentsDigest: 'c'.repeat(64),
          argumentsJson: '{}',
          reason: 'operation-confirmation',
          writerFence: 'fence',
          expiresAt: new Date(Date.now() + 60_000),
          policyRevision: 0,
          policySideEffect: 'idempotent' as const
        };
        const { policyRevision: _revision, ...explicit } = base;
        await port.recordPendingApproval({ ...base, callId: 'policy' });
        await port.recordPendingApproval({
          ...explicit,
          callId: 'explicit',
          reason: 'mandatory-confirmation'
        });
        const row = async (callId: string) =>
          (await port.listApprovals(runId)).find((record) => record.callId === callId)!;
        const recheck = (callId: string, revision: number) =>
          port.decideApproval({
            runId,
            callId,
            decision: 'approved',
            requestDigest: base.argumentsDigest,
            decidedBy: `policy:recheck:${revision}`,
            now: new Date()
          });
        await port.recordPendingApproval({
          ...base,
          toolName: 'read',
          callId: 'read',
          policySideEffect: 'none'
        });
        const change = { runId, principal, now: currentTime };
        await store.changeApprovalMode!({ ...change, mode: 'on_risk', expectedRevision: 0 });
        // The level change decides nothing; the live recheck releases the read.
        expect((await row('read')).status).toBe('pending');
        expect((await recheck('read', 1)).outcome).toBe('decided');
        expect((await row('read')).decidedBy).toBe('policy:recheck:1');
        expect((await row('policy')).status).toBe('pending');
        expect((await row('policy')).decidedBy).toBeNull();
        expect((await row('explicit')).status).toBe('pending');
        // The review asks, or is unavailable: the earlier ask stands.
        expect(
          await port.recordPendingApproval({ ...base, callId: 'policy', policyRevision: 1 })
        ).toMatchObject({ outcome: 'resumed', record: { status: 'pending' } });
        // A review from the previous revision cannot release either an existing ask or a new call.
        for (const callId of ['policy', 'late-review']) {
          expect(
            await port.recordPendingApproval({
              ...base,
              callId,
              policyRevision: 0,
              reviewedDecision: { id: 'old', authorityDigest: 'c'.repeat(64) }
            })
          ).toMatchObject({ record: { status: 'pending', decidedBy: null } });
        }
        for (const reason of ['mandatory-confirmation', 'delegation-required']) {
          const input = {
            ...base,
            callId: reason,
            reason,
            policyRevision: 1,
            reviewedDecision: { id: 'current', authorityDigest: 'c'.repeat(64) }
          };
          expect(await port.recordPendingApproval(input)).toMatchObject({
            record: { status: 'pending' }
          });
        }
        // A review allowing this exact call under the new revision releases it.
        const authorityDigest = 'd'.repeat(64),
          decisionId = randomBytes(8).toString('hex');
        const reviewed = {
          id: decisionId,
          authorityDigest
        };
        expect(
          await port.recordPendingApproval({
            ...base,
            callId: 'policy',
            policyRevision: 1,
            reviewedDecision: reviewed
          })
        ).toMatchObject({
          outcome: 'replay',
          record: {
            status: 'approved',
            decidedBy: toolReviewApprovalPrefix(1, authorityDigest) + decisionId
          }
        });
        // No review answers an explicit ask.
        expect(
          await port.recordPendingApproval({
            ...explicit,
            callId: 'explicit',
            reviewedDecision: reviewed
          })
        ).toMatchObject({ outcome: 'resumed', record: { status: 'pending' } });
        // A write still needs its risk review or a human decision.
        await port.recordPendingApproval({ ...base, callId: 'later', policyRevision: 1 });
        expect((await row('later')).status).toBe('pending');
        await store.changeApprovalMode!({ ...change, mode: 'full_access', expectedRevision: 1 });
        expect((await row('later')).decidedBy).toBeNull();
        expect((await recheck('later', 2)).outcome).toBe('decided');
        await store.changeApprovalMode!({ ...change, mode: 'on_risk', expectedRevision: 2 });
        // A stricter level keeps released cards; a new ask under them needs a review or a person.
        expect((await row('later')).decidedBy).toBe('policy:recheck:2');
        expect((await row('policy')).status).toBe('approved');
        for (const callId of ['later', 'policy'])
          expect(
            await port.recordPendingApproval({ ...base, callId, policyRevision: 3 })
          ).toMatchObject({ outcome: 'resumed', record: { status: 'pending', decidedBy: null } });
        expect((await row('explicit')).status).toBe('pending');
      });

    it('compares cancellation versions under the same lock as the state mutation', async () => {
      const { api, runId } = await waiting();
      const version = (await store.getRun(runId))!.driverVersion;
      expect(await api.cancel(runId, version + 1)).toMatchObject({
        outcome: 'rejected',
        reason: 'version-conflict'
      });
      expect((await store.getRun(runId))?.status).toBe('running');
      const results = await Promise.all([api.cancel(runId, version), api.cancel(runId, version)]);
      expect(results.filter((result) => result.outcome === 'canceled')).toHaveLength(1);
      expect(results.filter((result) => result.outcome === 'rejected')).toEqual([
        { outcome: 'rejected', reason: 'version-conflict' }
      ]);
      expect(effects).toBe(0);
    });

    it('waits without attempts, allows unrelated work, and resumes once through another worker/store', async () => {
      const { call, runId } = await waiting();
      expect(call).toMatchObject({
        status: 'intended',
        attemptCount: 0,
        approval: { status: 'pending' }
      });
      expect(effects).toBe(0);
      const worker = service();
      const other = await worker.submit(
        { idempotencyKey: 'unrelated-run', prompt: 'plain answer' },
        { principal }
      );
      if (other.outcome !== 'created') throw new Error('Missing unrelated run');
      await worker.drain();
      expect((await store.getRun(other.run.id))?.status).toBe('succeeded');
      await worker.recover();
      expect((await store.listCalls(runId)).find((row) => row.id === call.id)?.attemptCount).toBe(
        0
      );
      if (pool) store = new PgRunStore(pool);
      const requests = await Promise.all([
        store.decideApproval(decision(call)),
        store.decideApproval(decision(call))
      ]);
      expect(requests.map((r) => r.outcome).sort()).toEqual(['decided', 'duplicate']);
      await Promise.all([service().drain(), service().drain()]);
      expect(effects).toBe(1);
      expect((await store.getRun(runId))?.status).toBe('succeeded');
      expect((await store.decideApproval(decision(call))).outcome).toBe('duplicate');
      const events = await store.listEvents(runId, 0, 100);
      expect(events.events.filter((e) => e.type === 'call.approval_requested')).toHaveLength(1);
      expect(events.events.filter((e) => e.type === 'call.approval_decided')).toHaveLength(1);
    });

    it('rejects foreign scope, foreign owner, machine decisions and conflicting digests', async () => {
      const { call } = await waiting();
      for (const stranger of [
        { ...principal, tenantId: 'elsewhere' },
        { ...principal, workspaceId: 'elsewhere' },
        { ...principal, subject: { kind: 'user' as const, id: 'stranger' } },
        { ...principal, subject: { kind: 'service' as const, id: 'owner' } }
      ]) {
        expect(await store.decideApproval({ ...decision(call), principal: stranger })).toEqual({
          outcome: 'rejected',
          reason: 'not-found'
        });
      }
      expect(
        await store.decideApproval({ ...decision(call), requestDigest: 'a'.repeat(64) })
      ).toEqual({ outcome: 'rejected', reason: 'conflict' });
      const choices = await Promise.all([
        store.decideApproval(decision(call)),
        store.decideApproval(decision(call, 'rejected'))
      ]);
      expect(choices.filter((r) => r.outcome === 'decided')).toHaveLength(1);
      expect(choices.filter((r) => r.outcome === 'rejected')).toEqual([
        { outcome: 'rejected', reason: 'conflict' }
      ]);
      expect(effects).toBe(0);
    });

    it('records a rejected tool result without invoking it and lets the model respond', async () => {
      const { call, runId } = await waiting();
      await store.decideApproval(decision(call, 'rejected'));
      await service().drain();
      expect(effects).toBe(0);
      expect((await store.listCalls(runId)).find((row) => row.id === call.id)).toMatchObject({
        status: 'failed',
        error: { code: 'tool_approval_rejected' }
      });
      expect((await store.getRun(runId))?.output).toContain('tool_approval_rejected');
    });

    it.each(['authorization-required', 'confirmation-required'] as const)(
      'reopens an automatic approval when current authority reports %s',
      async (waiver) => {
        const { call, runId } = await waiting();
        await store.changeApprovalMode!({
          runId,
          mode: 'full_access',
          expectedRevision: 0,
          principal,
          now: currentTime
        });
        const executor = service('idempotent', undefined, { waiver: async () => waiver });
        await executor.drain();
        const pending = (await store.listCalls(runId)).find((row) => row.id === call.id)!;
        expect(pending).toMatchObject({
          status: 'intended',
          attemptCount: 0,
          approval: {
            status: 'pending',
            requiresAuthorization: true,
            decidedBy: null
          }
        });
        expect(effects).toBe(0);
        await store.decideApproval(decision(pending));
        await executor.drain();
        expect(effects).toBe(1);
      }
    );

    it('does not let approval override revoked execution authority', async () => {
      const { call, runId } = await waiting();
      await store.decideApproval(decision(call));
      live = false;
      await service().drain();
      expect(effects).toBe(0);
      expect((await store.listCalls(runId)).find((row) => row.id === call.id)?.error?.code).toBe(
        'account_disabled'
      );
    });

    it.each(['deny', 'unavailable'] as const)(
      'rechecks capability policy after human approval and refuses %s at dispatch',
      async (state) => {
        const { call, runId } = await waiting();
        await store.decideApproval(decision(call));
        await service('idempotent', undefined, {
          waiver: async () => {
            if (state === 'unavailable') throw new Error('authority unavailable');
            return 'authorization-denied';
          }
        }).drain();
        expect(effects).toBe(0);
        expect((await store.listCalls(runId)).find((row) => row.id === call.id)?.error?.code).toBe(
          'capability_grant_revoked'
        );
      }
    );

    it.each([false, true])(
      'recovers a rejected external call without inventing an unknown effect (cancel=%s)',
      async (cancel) => {
        const { call, runId } = await waiting('always_ask', 'external-unknown');
        await store.decideApproval(decision(call, 'rejected'));
        const claim = await store.claimDispatch({
          workerId: 'crashed-before-refusal',
          now: currentTime,
          leaseTtlMs: 50
        });
        expect(claim?.call.id).toBe(call.id);
        if (cancel) expect((await store.cancelRun(runId, currentTime)).outcome).toBe('canceling');
        currentTime = new Date(currentTime.getTime() + 51);
        const worker = service('external-unknown');
        await worker.recover();
        await worker.drain();
        expect(effects).toBe(0);
        expect((await store.getRun(runId))?.status).toBe(cancel ? 'canceled' : 'succeeded');
        if (!cancel)
          expect((await store.getRun(runId))?.output).toContain('tool_approval_rejected');
        expect((await store.listCalls(runId)).find((row) => row.id === call.id)?.error?.code).toBe(
          'tool_approval_rejected'
        );
      }
    );

    it('refuses changed side-effect metadata on the replacement executor', async () => {
      const { call, runId } = await waiting('always_ask', 'none');
      await store.decideApproval(decision(call));
      await service('external-unknown').drain();
      expect(effects).toBe(0);
      expect((await store.listCalls(runId)).find((row) => row.id === call.id)?.error?.code).toBe(
        'tool_effect_changed'
      );
    });

    it('keeps unbounded approvals actionable after the old default deadline', async () => {
      const { call, runId } = await waiting();
      currentTime = new Date(currentTime.getTime() + 3_600_000);
      expect(await store.decideApproval(decision(call))).toMatchObject({ outcome: 'decided' });
      await service().drain();
      expect(effects).toBe(1);
      expect((await store.getRun(runId))?.status).toBe('succeeded');
    });

    it('does not dispatch an approved call whose run expired before a worker received it', async () => {
      const { call, runId } = await waiting('always_ask', 'idempotent', 60_000);
      await store.decideApproval(decision(call));
      const run = (await store.getRun(runId))!;
      currentTime = new Date(currentTime.getTime() + run.budget.runDeadlineMs! + 1);
      await service().drain();
      expect(effects).toBe(0);
      expect((await store.getRun(runId))?.failure?.code).toBe('budget_exhausted');
      expect((await store.listCalls(runId)).find((row) => row.id === call.id)?.attemptCount).toBe(
        0
      );
    });

    it('never reuses an old decision after rewind or cancellation', async () => {
      const { api, call, runId } = await waiting();
      await store.decideApproval(decision(call));
      const checkpoint = (await store.listCheckpoints(runId))[0]!;
      await api.rewind(runId, checkpoint.id);
      expect(await store.decideApproval(decision(call))).toEqual({
        outcome: 'rejected',
        reason: 'stale'
      });
      await api.drain();
      const newCall = (await store.listCalls(runId)).find(
        (row) => row.kind === 'tool' && row.generation === 2
      )!;
      expect(newCall.approval?.status).toBe('pending');
      expect(newCall.approval?.requestDigest).not.toBe(call.approval?.requestDigest);
      expect(effects).toBe(0);
      await api.cancel(runId);
      expect(await store.decideApproval(decision(newCall))).toEqual({
        outcome: 'rejected',
        reason: 'stale'
      });
      await service().drain();
      expect(effects).toBe(0);
    });

    it('distinguishes read-only, retry-safe writes, and full access without widening authority', async () => {
      const read = await waiting('on_demand', 'none');
      expect(read.call.approval).toBeNull();
      expect(effects).toBe(1);
      const write = await waiting('on_demand', 'idempotent');
      expect(write.call.approval?.status).toBe('pending');
      expect(effects).toBe(1);
      const full = await waiting('full_access');
      expect(full.call.approval).toBeNull();
      expect(effects).toBe(2);
    });

    it('records the asking mode on the approval', async () => {
      const { call } = await waiting('always_ask');
      expect(call.approval).toMatchObject({ status: 'pending', mode: 'always_ask' });
    });

    it('refuses an effectful call that nobody answered for, and lets a read through', async () => {
      // Whatever records a call must bring the policy's answer. A call recorded without one
      // is never treated as free: it gets the no-policy answer right here in the ledger.
      const submitted = await store.submitRun({
        runId: newEntityId(),
        taskId: 'unanswered',
        ...principal,
        principal,
        authority: 'test',
        idempotencyKey: 'unanswered',
        idempotencyDigest: 'unanswered',
        prompt: 'unanswered',
        tools: ['approval.write'],
        approvalMode: 'full_access',
        budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 },
        binding: null,
        history: null,
        now: currentTime
      });
      if (submitted.outcome !== 'created') throw new Error('Run not created');
      await store.advanceDriver(
        submitted.run.id,
        submitted.run.driverVersion,
        { status: 'running' },
        currentTime
      );
      const recorded = (callId: string) =>
        store
          .listCalls(submitted.run.id)
          .then((calls) => calls.find((row) => row.id === callId)?.approval);
      for (const [callId, sideEffect] of [
        ['unanswered-read', 'none'],
        ['unanswered-write', 'idempotent']
      ] as const)
        expect(
          await store.createCall({
            callId,
            runId: submitted.run.id,
            kind: 'tool',
            capabilityId: 'approval.write',
            capabilityVersion: '1.0.0',
            input: { text: callId },
            idempotencyKey: callId,
            sideEffect,
            deadlineAt: null,
            now: currentTime
          })
        ).toMatchObject({ outcome: 'created' });
      expect(await recorded('unanswered-read')).toBeNull();
      expect(await recorded('unanswered-write')).toMatchObject({
        status: 'rejected',
        decidedBy: 'policy:denied:approval_policy_unavailable',
        refusal: '未启用权限许可插件，需要确认的操作已被拒绝。'
      });
    });

    it('without a composed policy nothing asks: a read runs and a write is refused with the reason', async () => {
      const read = await waiting('on_demand', 'none', undefined, false);
      expect(read.call.approval).toBeNull();
      expect(effects).toBe(1);
      // Not even full access lets an effectful call through: nobody could confirm it.
      const write = await waiting('full_access', 'idempotent', undefined, false);
      expect(write.call.approval).toMatchObject({
        status: 'rejected',
        decidedBy: 'policy:denied:approval_policy_unavailable',
        refusal: '未启用权限许可插件，需要确认的操作已被拒绝。'
      });
      expect(effects).toBe(1);
      const run = (await store.getRun(write.runId))!;
      expect(run.status).toBe('succeeded');
      expect(run.output).toContain('未启用权限许可插件，需要确认的操作已被拒绝。');
      expect(await store.listEvents(write.runId, 0, 100)).toMatchObject({
        events: expect.not.arrayContaining([
          expect.objectContaining({ type: 'call.approval_requested' })
        ])
      });
    });

    describe('session-owned waivers', () => {
      async function runWith(policy: ToolApprovalPolicy, mode: ToolApprovalMode = 'on_demand') {
        const api = service('idempotent', undefined, policy);
        const submitted = await api.submit(
          {
            idempotencyKey: randomBytes(12).toString('hex'),
            prompt: '[use-tool] write exact value',
            tools: ['approval.write'],
            approvalMode: mode
          },
          { principal }
        );
        if (submitted.outcome !== 'created') throw new Error('Submission not created');
        await api.drain();
        const call = (await store.listCalls(submitted.run.id)).find((row) => row.kind === 'tool');
        if (!call) throw new Error('Tool intent missing');
        return { call, runId: submitted.run.id };
      }

      it('runs a session-owned call without asking and records no approval', async () => {
        const seen: unknown[] = [];
        const { call, runId } = await runWith({
          async waiver(input) {
            seen.push(input);
            return 'session-owned';
          }
        });
        const expected = expect.objectContaining({
          runId,
          tenantId: principal.tenantId,
          mode: 'on_demand',
          capabilityId: 'approval.write',
          arguments: { text: 'write exact value' }
        });
        expect(seen).toEqual([expected, expected, expected]); // intent, queue claim and dispatch
        // A call the policy allowed leaves nothing for a person to decide.
        expect(call.approval).toBeNull();
        expect(effects).toBe(1);
        expect((await store.getRun(runId))?.status).toBe('succeeded');
        const events = await store.listEvents(runId, 0, 100);
        expect(events.events.some((e) => e.type === 'call.approval_requested')).toBe(false);
        expect(
          await store.decideApproval({
            runId,
            callId: call.id,
            requestDigest: approvalDigest((await store.getRun(runId))!, call),
            decision: 'rejected',
            principal,
            now: currentTime
          })
        ).toEqual({ outcome: 'rejected', reason: 'not-found' });
      });

      it('asks on a declined waiver and refuses execution when the authority is unavailable', async () => {
        const declined = await runWith({ waiver: async () => null });
        expect(declined.call.approval?.status).toBe('pending');
        const failed = await runWith({
          waiver: async () => {
            throw new Error('lookup unavailable');
          }
        });
        expect(failed.call.approval).toMatchObject({
          status: 'rejected',
          decidedBy: 'policy:denied:AUTHORIZATION_UNAVAILABLE'
        });
        expect(effects).toBe(0);
      });

      it('keeps explicit authorization pending through full access and allows the exact human decision', async () => {
        const { call, runId } = await runWith(
          { waiver: async () => 'authorization-required' },
          'full_access'
        );
        expect(call.approval).toMatchObject({ status: 'pending', requiresAuthorization: true });
        expect(effects).toBe(0);
        await store.changeApprovalMode!({
          runId,
          mode: 'on_demand',
          expectedRevision: 0,
          principal,
          now: currentTime
        });
        await store.changeApprovalMode!({
          runId,
          mode: 'full_access',
          expectedRevision: 1,
          principal,
          now: currentTime
        });
        expect((await store.listCalls(runId)).find((c) => c.id === call.id)?.approval?.status).toBe(
          'pending'
        );
        await store.decideApproval(decision(call));
        await service().drain();
        expect(effects).toBe(1);
      });

      it('consults capability authorization even under full access', async () => {
        let consulted = 0;
        const { call } = await runWith(
          {
            async waiver() {
              consulted++;
              return 'session-owned';
            }
          },
          'full_access'
        );
        expect(consulted).toBe(3); // full access still checks intent, queue claim and dispatch
        expect(call.approval).toBeNull();
        expect(effects).toBe(1);
      });
    });

    it('classifies each operation before approval and preserves previously approved calls', async () => {
      const classify = (input: Readonly<Record<string, unknown>>): SideEffect =>
        input['text'] === 'read' ? 'none' : 'idempotent';
      const api = service('idempotent', classify);
      const submit = async (prompt: string) => {
        const result = await api.submit(
          {
            idempotencyKey: randomBytes(12).toString('hex'),
            prompt: `[use-tool] ${prompt}`,
            tools: ['approval.write'],
            approvalMode: 'on_demand'
          },
          { principal }
        );
        if (result.outcome !== 'created') throw new Error('Submission not created');
        await api.drain();
        const call = (await store.listCalls(result.run.id)).find((row) => row.kind === 'tool');
        if (!call) throw new Error('Tool intent missing');
        return call;
      };
      const read = await submit('read');
      expect(read.sideEffect).toBe('none');
      expect(read.approval).toBeNull();
      expect(effects).toBe(1);

      const write = await submit('write');
      expect(write.sideEffect).toBe('idempotent');
      expect(write.approval?.status).toBe('pending');
      expect(effects).toBe(1);
      await store.decideApproval(decision(write));
      await api.drain();
      expect(effects).toBe(2);

      const legacy = service();
      const oldRun = await legacy.submit(
        {
          idempotencyKey: randomBytes(12).toString('hex'),
          prompt: '[use-tool] read',
          tools: ['approval.write'],
          approvalMode: 'on_demand'
        },
        { principal }
      );
      if (oldRun.outcome !== 'created') throw new Error('Legacy submission not created');
      await legacy.drain();
      const oldCall = (await store.listCalls(oldRun.run.id)).find((row) => row.kind === 'tool');
      if (!oldCall) throw new Error('Legacy tool intent missing');
      expect(oldCall.sideEffect).toBe('idempotent');
      await store.decideApproval(decision(oldCall));
      await api.drain();
      expect(effects).toBe(3);
      expect((await store.getRun(oldRun.run.id))?.status).toBe('succeeded');
    });

    it('binds policy to idempotency and honors the server-owned policy', async () => {
      const api = service();
      const input = {
        idempotencyKey: 'policy-replay-key',
        budget: { runDeadlineMs: 60_000 },
        prompt: '[use-tool]',
        tools: ['approval.write'],
        approvalMode: 'full_access' as const
      };
      const first = await api.submit(input, { principal, approvalMode: 'always_ask' });
      if (first.outcome !== 'created') throw new Error('Missing run');
      expect((await api.submit(input, { principal, approvalMode: 'always_ask' })).outcome).toBe(
        'duplicate'
      );
      expect((await api.submit(input, { principal })).outcome).toBe('conflict');
      await api.drain();
      expect(effects).toBe(0);
      const call = (await store.listCalls(first.run.id)).find((c) => c.kind === 'tool')!;
      const run = (await store.getRun(first.run.id))!;
      expect(approvalDigest(run, { ...call, input: { ...call.input, text: 'changed' } })).not.toBe(
        call.approval?.requestDigest
      );
      expect(approvalDigest(run, { ...call, capabilityVersion: '2.0.0' })).not.toBe(
        call.approval?.requestDigest
      );
      currentTime = new Date(currentTime.getTime() + run.budget.runDeadlineMs! + 1);
      expect(await store.decideApproval(decision(call))).toEqual({
        outcome: 'rejected',
        reason: 'stale'
      });
      await api.drain();
      expect((await store.getRun(first.run.id))?.failure?.code).toBe('budget_exhausted');
    });

    it('exposes only owner approvals and rejects forged payloads at the HTTP edge', async () => {
      const { api, call, runId } = await waiting();
      const app = Fastify();
      registerRunRoutes(app, {
        service: api,
        store,
        scope: principal,
        monitor: new MonitorService(new Context(), { capacity: 32 }),
        kickExecution: () => {},
        // A controlled authentication adapter, not a production header contract.
        principalOf: (request) =>
          request.headers['x-owner'] === 'owner'
            ? principal
            : { ...principal, subject: { kind: 'user', id: 'stranger' } }
      });
      try {
        const base = `/api/v1/runs/${runId}/approvals`;
        const decisionUrl = `/api/v1/genui/runs/${runId}/permissions/${call.id}`;
        const headers = { 'x-owner': 'owner' };
        expect((await app.inject({ url: base })).statusCode).toBe(404);
        const listing = await app.inject({ url: base, headers });
        expect(listing.json().approvals).toMatchObject([
          { callId: call.id, actionable: true, arguments: { text: 'write exact value' } }
        ]);
        const payload = { requestDigest: call.approval!.requestDigest, decision: 'approved' };
        expect((await app.inject({ method: 'POST', url: decisionUrl, payload })).statusCode).toBe(
          404
        );
        expect(
          (
            await app.inject({
              method: 'POST',
              url: decisionUrl,
              headers,
              payload: { ...payload, principal }
            })
          ).statusCode
        ).toBe(400);
        expect(
          (await app.inject({ method: 'POST', url: decisionUrl, headers, payload })).statusCode
        ).toBe(200);
        await service().drain();
        expect(effects).toBe(1);
      } finally {
        await app.close();
      }
    });

    it('refreshes session activity after deciding a bridged approval at the HTTP edge', async () => {
      const api = service();
      const submitted = await api.submit(
        { idempotencyKey: 'bridged-http-approval', prompt: 'plain answer' },
        { principal }
      );
      if (submitted.outcome !== 'created') throw new Error('Missing run');
      const app = Fastify();
      const onApprovalDecided = vi.fn(async () => {});
      const requestedAt = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 60_000).toISOString();
      registerRunRoutes(app, {
        service: api,
        store,
        scope: principal,
        monitor: new MonitorService(new Context(), { capacity: 32 }),
        kickExecution: vi.fn(),
        principalOf: () => principal,
        onApprovalDecided,
        bridgedApprovals: {
          listApprovals: async () => [
            {
              callId: 'bridge-call',
              toolName: 'workspace.write',
              argumentsDigest: 'b'.repeat(64),
              argumentsJson: JSON.stringify({ path: 'notes.md' }),
              status: 'pending',
              requestedAt,
              expiresAt,
              decidedAt: null,
              decidedBy: null
            }
          ],
          decideApproval: async () => ({
            outcome: 'decided',
            record: {
              callId: 'bridge-call',
              toolName: 'workspace.write',
              argumentsDigest: 'b'.repeat(64),
              argumentsJson: JSON.stringify({ path: 'notes.md' }),
              status: 'approved',
              requestedAt,
              expiresAt,
              decidedAt: new Date().toISOString(),
              decidedBy: 'owner'
            }
          })
        }
      });
      try {
        const response = await app.inject({
          method: 'POST',
          url: `/api/v1/runs/${submitted.run.id}/approvals/bridge-call`,
          payload: { requestDigest: 'b'.repeat(64), decision: 'approved' }
        });
        expect(response.statusCode).toBe(200);
        expect(onApprovalDecided).toHaveBeenCalledWith(
          expect.objectContaining({ id: submitted.run.id })
        );
      } finally {
        await app.close();
      }
    });

    if (backend === 'pg')
      it('fails closed if approved input drifts, and asks again if the durable approval disappears', async () => {
        const drifted = await waiting();
        await store.decideApproval(decision(drifted.call));
        await pool!.query(
          'UPDATE agent_calls SET input = input || \'{"text":"different effect"}\'::jsonb WHERE id = $1',
          [drifted.call.id]
        );
        await service().drain();
        expect(effects).toBe(0);
        expect(
          (await store.listCalls(drifted.runId)).find((row) => row.id === drifted.call.id)?.error
            ?.code
        ).toBe('tool_approval_invalid');

        // Nobody invents the vanished approval back: the policy asks again and the call waits.
        const { call, runId } = await waiting();
        await store.decideApproval(decision(call));
        await pool!.query('UPDATE agent_calls SET approval = NULL WHERE id = $1', [call.id]);
        await service().drain();
        expect(effects).toBe(0);
        expect((await store.listCalls(runId)).find((row) => row.id === call.id)).toMatchObject({
          status: 'intended',
          attemptCount: 0,
          approval: { status: 'pending', decidedBy: null }
        });
      });

    if (backend === 'pg')
      it('rolls back call, approval and outbox together when the approval audit fails', async () => {
        const api = service();
        const submitted = await api.submit(
          { idempotencyKey: 'rollback-approval', prompt: 'plain', approvalMode: 'always_ask' },
          { principal }
        );
        if (submitted.outcome !== 'created') throw new Error('Missing run');
        await pool!
          .query(`CREATE FUNCTION fail_approval_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.type = 'call.approval_requested' THEN RAISE EXCEPTION 'injected failure'; END IF;
        RETURN NEW; END $$;
        CREATE TRIGGER fail_approval BEFORE INSERT ON agent_run_events FOR EACH ROW EXECUTE FUNCTION fail_approval_event()`);
        await expect(
          store.createCall({
            callId: 'rollback-call',
            runId: submitted.run.id,
            kind: 'tool',
            capabilityId: 'approval.write',
            capabilityVersion: '1.0.0',
            input: { text: 'no effect' },
            idempotencyKey: 'rollback-tool',
            sideEffect: 'idempotent',
            // Asking is what writes the approval event the trigger refuses.
            approvalVerdict: { kind: 'ask', reason: 'operation-confirmation' },
            deadlineAt: null,
            now: currentTime
          })
        ).rejects.toThrow('injected failure');
        expect(
          (await store.listCalls(submitted.run.id)).some((call) => call.id === 'rollback-call')
        ).toBe(false);
        expect(
          (await pool!.query('SELECT 1 FROM agent_outbox WHERE call_id = $1', ['rollback-call']))
            .rows
        ).toHaveLength(0);
      });
  });
}
