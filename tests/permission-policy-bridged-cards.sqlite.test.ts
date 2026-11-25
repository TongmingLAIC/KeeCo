import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { ToolApprovalMode } from '@keeco/contracts';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import {
  SqliteRunStore,
  buildExecutionBinding,
  type ExecutionPrincipal
} from '@keeco/agent-runtime';
import { SqlRunToolApprovalPort } from '@keeco/plugin-platform';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

// A level change, or the level and side effect stored with an ask, never decides a card.
// Only a person, the permission policy's live recheck, or a review of the exact call does.

const digest = 'c'.repeat(64);

describe('bridged cards', () => {
  let directory: string;
  let db: SqliteDatabase;
  let store: SqliteRunStore;
  let approvals: SqlRunToolApprovalPort;
  let principal: ExecutionPrincipal;
  let runId: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-bridged-cards-'));
    db = await SqliteDatabase.open(join(directory, 'approvals.sqlite'));
    const owner = await ensureTestLocalOwner(db);
    store = await SqliteRunStore.open(db);
    principal = {
      tenantId: owner.tenantId,
      workspaceId: 'default',
      subject: { kind: 'user', id: owner.userId },
      source: 'http-session',
      delegatedBy: null
    };
    runId = newEntityId();
    const budget = { maxCalls: 30, maxAttemptsPerCall: 1, runDeadlineMs: 600000 };
    await store.submitRun({
      runId,
      taskId: newEntityId(),
      tenantId: owner.tenantId,
      workspaceId: 'default',
      authority: 'test',
      idempotencyKey: runId,
      idempotencyDigest: runId,
      prompt: 'work with my files',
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
    await db.query("UPDATE agent_runs SET status='running' WHERE id=?", [runId]);
    approvals = new SqlRunToolApprovalPort(sqliteEngine(db));
  });

  afterEach(async () => {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  });

  /** A policy ask decided under revision 1 of the run. */
  const base = () => ({
    runId,
    runtimeSessionId: 'session',
    toolName: 'files.manage',
    argumentsDigest: digest,
    argumentsJson: '{"path":"src"}',
    reason: 'operation-confirmation',
    writerFence: 'fence',
    expiresAt: new Date(Date.now() + 60_000),
    policyRevision: 1,
    policySideEffect: 'external-unknown' as const
  });

  /** An explicit ask that no policy may answer. */
  const explicit = (callId: string, reason: string) => {
    const { policyRevision: _revision, ...rest } = base();
    return { ...rest, callId, reason };
  };

  const row = async (callId: string) =>
    (await approvals.listApprovals(runId)).find((record) => record.callId === callId)!;

  async function setLevel(mode: string, revision: number) {
    await db.query('UPDATE agent_runs SET approval_policy=? WHERE id=?', [
      JSON.stringify({
        mode,
        revision,
        updatedAt: new Date().toISOString(),
        updatedBy: principal.subject.id
      }),
      runId
    ]);
  }

  const change = (mode: ToolApprovalMode, expectedRevision: number) =>
    store.changeApprovalMode!({ runId, principal, now: new Date(), mode, expectedRevision });

  /** What the run driver does when its live policy allows the call again. */
  const recheck = (callId: string, revision: number) =>
    approvals.decideApproval({
      runId,
      callId,
      decision: 'approved',
      requestDigest: digest,
      decidedBy: `policy:recheck:${revision}`,
      now: new Date()
    });

  it('leaves pending cards to the live policy when the level changes', async () => {
    await setLevel('always_ask', 1);
    await approvals.recordPendingApproval({
      ...base(),
      callId: 'read',
      toolName: 'files.read',
      policySideEffect: 'none'
    });
    await approvals.recordPendingApproval({ ...base(), callId: 'write' });
    await approvals.recordPendingApproval(explicit('explicit', 'mandatory-confirmation'));

    await change('on_risk', 1);

    for (const callId of ['read', 'write', 'explicit'])
      expect(await row(callId)).toMatchObject({ status: 'pending', decidedBy: null });
    // The live policy releases the read and keeps the write waiting.
    expect((await recheck('read', 2)).outcome).toBe('decided');
    expect(await row('read')).toMatchObject({ status: 'approved', decidedBy: 'policy:recheck:2' });
    expect((await row('write')).status).toBe('pending');
    // A mandatory confirmation answers to a person only.
    expect((await recheck('explicit', 2)).outcome).toBe('refused');
    expect((await row('explicit')).status).toBe('pending');
  });

  it('keeps an ask recorded after a level change pending until the live policy releases it', async () => {
    await approvals.recordPendingApproval({ ...base(), callId: 'policy', policyRevision: 0 });
    await change('full_access', 0);

    // The ask carries the revision it was decided under, before the change.
    expect(
      await approvals.recordPendingApproval({ ...base(), callId: 'late', policyRevision: 0 })
    ).toMatchObject({ outcome: 'recorded', record: { status: 'pending', decidedBy: null } });
    expect(await row('policy')).toMatchObject({ status: 'pending', decidedBy: null });

    const waiter = approvals.awaitApproval(runId, 'late', new AbortController().signal);
    expect((await recheck('late', 1)).outcome).toBe('decided');
    expect(await waiter).toBe('approved-by-policy');
  });

  it('does not reopen a released card on a stricter level; a new ask does', async () => {
    await setLevel('on_risk', 2);
    await approvals.recordPendingApproval({ ...base(), callId: 'policy', policyRevision: 2 });
    expect((await recheck('policy', 2)).outcome).toBe('decided');

    await change('always_ask', 2);

    expect(await row('policy')).toMatchObject({
      status: 'approved',
      decidedBy: 'policy:recheck:2'
    });
    expect(
      await approvals.recordPendingApproval({ ...base(), callId: 'policy', policyRevision: 3 })
    ).toMatchObject({ outcome: 'resumed', record: { status: 'pending', decidedBy: null } });
  });

  it('records a review of the exact call without reading the level', async () => {
    await setLevel('yolo', 5);
    const authorityDigest = 'd'.repeat(64);
    const decisionId = newEntityId();
    const reviewed = { id: decisionId, authorityDigest };

    expect(
      await approvals.recordPendingApproval({
        ...base(),
        callId: 'policy',
        policyRevision: 5,
        reviewedDecision: reviewed
      })
    ).toMatchObject({
      outcome: 'recorded',
      record: {
        status: 'approved',
        decidedBy: `policy:tool-review:5:${authorityDigest}:${decisionId}`
      }
    });
    // A review from another revision releases nothing.
    expect(
      await approvals.recordPendingApproval({
        ...base(),
        callId: 'stale',
        policyRevision: 4,
        reviewedDecision: reviewed
      })
    ).toMatchObject({ record: { status: 'pending', decidedBy: null } });
  });

  it('answers an explicit ask to a person only, whatever the level', async () => {
    await setLevel('full_access', 1);
    for (const reason of ['mandatory-confirmation', 'delegation-required'])
      await approvals.recordPendingApproval({
        ...explicit(reason, reason),
        reviewedDecision: { id: 'review', authorityDigest: digest }
      });

    for (const reason of ['mandatory-confirmation', 'delegation-required']) {
      expect(await row(reason)).toMatchObject({
        status: 'pending',
        decidedBy: null,
        approvalReason: reason
      });
      expect(
        await approvals.decideApproval({
          runId,
          callId: reason,
          decision: 'approved',
          requestDigest: digest,
          decidedBy: principal.subject.id,
          now: new Date()
        })
      ).toMatchObject({ outcome: 'decided', record: { status: 'approved' } });
    }
  });
});
