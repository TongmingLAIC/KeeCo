import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import {
  SqliteRunStore,
  buildExecutionBinding,
  type ExecutionPrincipal
} from '@keeco/agent-runtime';
import { toolReviewApprovalPrefix } from '@keeco/contracts';
import { SqlRunToolApprovalPort } from '@keeco/plugin-platform';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

it('lets only the live recheck, a current review or consent settle cards in on_risk', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-approval-mode-'));
  const db = await SqliteDatabase.open(join(directory, 'approvals.sqlite'));
  try {
    const owner = await ensureTestLocalOwner(db),
      store = await SqliteRunStore.open(db);
    const principal: ExecutionPrincipal = {
      tenantId: owner.tenantId,
      workspaceId: 'default',
      subject: { kind: 'user', id: owner.userId },
      source: 'http-session',
      delegatedBy: null
    };
    const budget = { maxCalls: 30, maxAttemptsPerCall: 1, runDeadlineMs: 600000 };
    const runId = newEntityId();
    await store.submitRun({
      runId,
      taskId: newEntityId(),
      tenantId: owner.tenantId,
      workspaceId: 'default',
      authority: 'test',
      idempotencyKey: runId,
      idempotencyDigest: runId,
      prompt: 'read my folder',
      tools: ['files.manage', 'files.read'],
      approvalMode: 'always_ask',
      budget,
      binding: buildExecutionBinding({
        principal,
        agent: null,
        model: null,
        tools: [
          { capability: 'files.manage', capabilityVersion: '1.0.0', plugin: null, operations: [] },
          { capability: 'files.read', capabilityVersion: '1.0.0', plugin: null, operations: [] }
        ],
        skills: [],
        catalogCandidates: [],
        budget,
        targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
        compilerVersion: '1'
      }),
      principal,
      history: null,
      now: new Date()
    });
    await db.query("UPDATE agent_runs SET status='running',approval_policy=? WHERE id=?", [
      JSON.stringify({
        mode: 'always_ask',
        revision: 1,
        updatedAt: new Date().toISOString(),
        updatedBy: owner.userId
      }),
      runId
    ]);
    const approvals = new SqlRunToolApprovalPort(sqliteEngine(db));
    const base = {
      runId,
      runtimeSessionId: 'risk-session',
      toolName: 'files.manage',
      argumentsDigest: 'c'.repeat(64),
      argumentsJson: '{"path":"src"}',
      reason: 'operation-confirmation',
      explanation: '自动审查超过 60 秒未完成，请确认本次操作。',
      writerFence: 'fence',
      expiresAt: new Date(Date.now() + 60_000),
      policyRevision: 1,
      policySideEffect: 'external-unknown' as const
    };
    const { policyRevision: _revision, ...explicit } = base;
    await approvals.recordPendingApproval({
      ...base,
      callId: 'read',
      toolName: 'files.read',
      policySideEffect: 'none'
    });
    await approvals.recordPendingApproval({ ...base, callId: 'policy' });
    await approvals.recordPendingApproval({
      ...explicit,
      callId: 'explicit',
      reason: 'mandatory-confirmation'
    });
    const row = async (callId: string) =>
      (await approvals.listApprovals(runId)).find((record) => record.callId === callId)!;
    const change = { runId, principal, now: new Date() };
    const refresh = (callId: string, revision: number) =>
      approvals.decideApproval({
        runId,
        callId,
        decision: 'approved',
        requestDigest: base.argumentsDigest,
        decidedBy: `policy:recheck:${revision}`,
        now: new Date()
      });
    await store.changeApprovalMode!({ ...change, mode: 'on_risk', expectedRevision: 1 });
    // The level change decides nothing; the live recheck releases the read.
    expect(await row('read')).toMatchObject({ status: 'pending', decidedBy: null });
    expect((await refresh('read', 2)).outcome).toBe('decided');
    expect(await row('read')).toMatchObject({ status: 'approved', decidedBy: 'policy:recheck:2' });
    expect((await row('policy')).status).toBe('pending');
    expect((await row('policy')).explanation).toBe(base.explanation);
    expect((await row('policy')).decidedBy).toBeNull();
    expect((await row('explicit')).status).toBe('pending');
    // The review asks, or is unavailable: the earlier ask stands.
    expect(
      await approvals.recordPendingApproval({ ...base, callId: 'policy', policyRevision: 2 })
    ).toMatchObject({ outcome: 'resumed', record: { status: 'pending' } });
    // A review from the previous revision cannot release either an existing ask or a new call.
    for (const callId of ['policy', 'late-review']) {
      expect(
        await approvals.recordPendingApproval({
          ...base,
          callId,
          policyRevision: 1,
          reviewedDecision: { id: 'old', authorityDigest: 'c'.repeat(64) }
        })
      ).toMatchObject({ record: { status: 'pending', decidedBy: null } });
    }
    for (const reason of ['mandatory-confirmation', 'delegation-required']) {
      const input = {
        ...base,
        callId: reason,
        reason,
        policyRevision: 2,
        reviewedDecision: { id: 'current', authorityDigest: 'c'.repeat(64) }
      };
      expect(await approvals.recordPendingApproval(input)).toMatchObject({
        record: { status: 'pending' }
      });
    }
    // A review allowing this exact call under the new revision releases it.
    const authorityDigest = 'd'.repeat(64),
      decisionId = newEntityId();
    const reviewed = { id: decisionId, authorityDigest };
    expect(
      await approvals.recordPendingApproval({
        ...base,
        callId: 'policy',
        policyRevision: 2,
        reviewedDecision: reviewed
      })
    ).toMatchObject({
      outcome: 'replay',
      record: {
        status: 'approved',
        decidedBy: toolReviewApprovalPrefix(2, authorityDigest) + decisionId
      }
    });
    const recovered = { ...base, callId: 'recovered-delegation' };
    await approvals.recordPendingApproval({ ...recovered, reason: 'delegation-required' });
    await approvals.recordPendingApproval({ ...recovered, policyRevision: 2 });
    expect((await row(recovered.callId)).status).toBe('pending');
    const connector = {
      ...base,
      callId: 'recovered-connector',
      toolName: 'connector.fixture.write'
    };
    await approvals.recordPendingApproval({
      ...connector,
      reason: 'delegation-required',
      explanation: '尚未授权给当前智能体。'
    });
    await approvals.recordPendingApproval({ ...connector, policyRevision: 1 });
    expect((await row(connector.callId)).approvalReason).toBe('delegation-required');
    await approvals.recordPendingApproval({ ...connector, policyRevision: 2 });
    expect(await row(connector.callId)).toMatchObject({
      status: 'pending',
      approvalReason: 'operation-confirmation',
      explanation: connector.explanation,
      decidedBy: null
    });
    expect(
      await approvals.recordPendingApproval({
        ...recovered,
        policyRevision: 2,
        reviewedDecision: reviewed
      })
    ).toMatchObject({
      outcome: 'replay',
      record: {
        status: 'approved',
        approvalReason: 'operation-confirmation',
        decidedBy: toolReviewApprovalPrefix(2, authorityDigest) + decisionId
      }
    });
    await approvals.recordPendingApproval({
      ...explicit,
      callId: 'recovered-mandatory',
      reason: 'mandatory-confirmation'
    });
    expect(
      await approvals.recordPendingApproval({
        ...base,
        callId: 'recovered-mandatory',
        policyRevision: 2,
        reviewedDecision: reviewed
      })
    ).toMatchObject({ outcome: 'resumed', record: { status: 'pending' } });
    // No review answers a mandatory confirmation, and changed arguments still refuse.
    expect(
      await approvals.recordPendingApproval({
        ...explicit,
        callId: 'explicit',
        reviewedDecision: reviewed
      })
    ).toMatchObject({ outcome: 'resumed', record: { status: 'pending' } });
    expect(
      await approvals.recordPendingApproval({
        ...explicit,
        callId: 'explicit',
        argumentsDigest: 'e'.repeat(64),
        argumentsJson: '{"path":"other"}',
        reviewedDecision: reviewed
      })
    ).toMatchObject({ outcome: 'refused', reason: 'digest-mismatch' });
    // A call arriving in on_risk is not approved by its side effect.
    await approvals.recordPendingApproval({ ...base, callId: 'later', policyRevision: 2 });
    expect((await row('later')).status).toBe('pending');
    await store.changeApprovalMode!({ ...change, mode: 'full_access', expectedRevision: 2 });
    // Only the live recheck releases it under the new level.
    expect((await row('later')).decidedBy).toBeNull();
    expect((await refresh('later', 3)).outcome).toBe('decided');
    await store.changeApprovalMode!({ ...change, mode: 'on_risk', expectedRevision: 3 });
    // A stricter level keeps the released card; a new ask under it needs a review or a person.
    expect(await row('later')).toMatchObject({
      status: 'approved',
      decidedBy: 'policy:recheck:3'
    });
    expect(
      await approvals.recordPendingApproval({ ...base, callId: 'later', policyRevision: 4 })
    ).toMatchObject({ outcome: 'resumed', record: { status: 'pending', decidedBy: null } });
    expect(
      await approvals.recordPendingApproval({ ...base, callId: 'policy', policyRevision: 4 })
    ).toMatchObject({ outcome: 'resumed', record: { status: 'pending', decidedBy: null } });
    expect((await row('explicit')).status).toBe('pending');
    // Recovering the exact call uses the current review. A mandatory requirement
    // introduced at the same revision cannot be answered by an earlier waiver.
    expect(
      await approvals.recordPendingApproval({
        ...base,
        callId: 'policy',
        policyRevision: 4,
        reviewedDecision: { ...reviewed, id: 'new-review' }
      })
    ).toMatchObject({
      record: {
        status: 'approved',
        decidedBy: toolReviewApprovalPrefix(4, authorityDigest) + 'new-review'
      }
    });
    expect(
      await approvals.recordPendingApproval({
        ...base,
        callId: 'policy',
        policyRevision: 4,
        reason: 'mandatory-confirmation'
      })
    ).toMatchObject({ outcome: 'resumed', record: { status: 'pending', decidedBy: null } });
    expect((await refresh('policy', 4)).outcome).toBe('refused');
    expect((await refresh('delegation-required', 2)).outcome).toBe('refused');
    expect((await refresh('delegation-required', 4)).outcome).toBe('decided');
    expect(
      await approvals.awaitApproval(runId, 'delegation-required', new AbortController().signal)
    ).toBe('approved-by-policy');
    await store.changeApprovalMode!({ ...change, mode: 'full_access', expectedRevision: 4 });
    expect(await row('policy')).toMatchObject({
      status: 'pending',
      approvalReason: 'mandatory-confirmation'
    });
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
