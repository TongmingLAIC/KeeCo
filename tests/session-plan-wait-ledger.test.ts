import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';

it('adopts only the original durable plan call and fences duplicate or obsolete wakeups in SQLite', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-child-wait-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  try {
    const store = await SqliteRunStore.open(db);
    await db.query('CREATE TABLE session_aliases(session_id TEXT,source_kind TEXT)');
    const ledger = localRunLedger(db);
    const runId = newEntityId(),
      tenantId = newEntityId();
    const submission = {
      runId,
      taskId: newEntityId(),
      tenantId,
      workspaceId: 'personal',
      authority: 'isolated',
      idempotencyKey: runId,
      idempotencyDigest: runId,
      prompt: '',
      tools: [],
      budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 60000 },
      binding: null,
      principal: null,
      history: null,
      now: new Date(),
      executionKind: 'harness' as const
    };
    await store.submitRun(submission);
    const mapping = {
      runId,
      tenantId,
      conversationId: newEntityId(),
      runtimeSessionId: newEntityId(),
      publicationId: 'test',
      generationId: 'test',
      createdAt: new Date().toISOString()
    };
    const first = await ledger.claimQueuedRun(mapping);
    if (!first.claimed) throw new Error(first.reason);
    const original = { ...mapping, writerFence: first.fence };
    const dispatch = {
      ownership: original,
      callId: 'tool:plan',
      attemptId: 'tool:' + runId + ':plan',
      providerOrTool: 'agent.executePlan',
      kind: 'tool' as const,
      intent: {
        childWait: 'session-plan-v1' as const,
        executionPin: { capability: 'agent.executePlan' },
        sideEffect: 'idempotent' as const,
        schemaDigest: 'test',
        arguments: { title: 'original' }
      }
    };
    expect((await ledger.beginDispatch(dispatch)).state).toBe('new');
    const usage = (await store.getRun(runId))!.usage;
    await ledger.releaseWriter(original);
    // Recovery scanning must not await an unsettled graph and block ordinary admissions.
    const childId = newEntityId();
    await store.submitRun({
      ...submission,
      runId: childId,
      taskId: newEntityId(),
      idempotencyKey: childId,
      idempotencyDigest: childId
    });
    await db.query('UPDATE agent_runs SET parent_run_id=?,binding=? WHERE id=?', [
      runId,
      JSON.stringify({ graph: { fragment: { callId: 'plan' } } }),
      childId
    ]);
    expect(await ledger.scanBridgeRecoverableRunIds()).not.toContain(runId);
    await db.query("UPDATE agent_runs SET status='succeeded' WHERE id=?", [childId]);
    expect(await ledger.scanBridgeRecoverableRunIds()).toContain(runId);
    const contenders = await Promise.all([
      ledger.claimQueuedRun(mapping),
      ledger.claimQueuedRun(mapping)
    ]);
    expect(contenders.filter((claim) => claim.claimed)).toHaveLength(1);
    const winner = contenders.find((claim) => claim.claimed)!;
    if (!winner.claimed) throw new Error('no owner');
    const ownership = { ...mapping, writerFence: winner.fence };
    const resume = { ...dispatch, ownership, reviewedResourceInputIds: [] };
    expect((await ledger.beginDispatch({ ...resume, attemptId: 'different' })).state).toBe(
      'refused'
    );
    expect(
      (await ledger.beginDispatch({ ...resume, intent: { ...dispatch.intent, arguments: {} } }))
        .state
    ).toBe('refused');
    const wakeups = await Promise.all([ledger.beginDispatch(resume), ledger.beginDispatch(resume)]);
    expect(wakeups.map((value) => value.state).sort()).toEqual(['in-flight', 'new']);
    const record = {
      ...dispatch,
      runId,
      writerFence: ownership.writerFence,
      runtimeCallId: 'plan'
    };
    const receipt = {
      outcome: 'succeeded' as const,
      toolResultVersion: 'native-tool-result-v1' as const,
      result: { isError: false, value: { childRunId: 'same-child' }, content: [] }
    };
    await expect(
      ledger.recordReceipt({ ...record, writerFence: first.fence }, receipt)
    ).rejects.toThrow();
    await ledger.recordReceipt(record, receipt);
    await ledger.recordReceipt(record, receipt);
    await ledger.recordRunInput({
      runId,
      inputId: newEntityId(),
      content: '不要再委托新任务',
      deliveryBoundary: 'tool'
    });
    expect(await ledger.beginDispatch({ ...resume, toolProposalSeq: 0 })).toMatchObject({
      state: 'completed',
      receipt
    });
    expect(
      await ledger.beginDispatch({
        ...dispatch,
        ownership,
        callId: 'tool:other',
        attemptId: 'attempt:other',
        toolProposalSeq: 0
      })
    ).toEqual({ state: 'refused', reason: 'tool-input-changed' });
    const calls = await ledger.loadCorrelations(runId);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.attemptId).toBe(dispatch.attemptId);
    expect((await store.getRun(runId))!.usage).toEqual(usage);
    await ledger.releaseWriter(ownership);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
