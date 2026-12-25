import { expect, it, vi } from 'vitest';
import {
  cancelledFinishReceipt,
  cancelledStreamedReadReceipt,
  decisionRequestDigest,
  sealModelDispatchInput,
  GOAL_COMPLETION_DECISION,
  TOOL_EXECUTION_DECISION,
  toolReviewModelRequest,
  type DecisionBinding,
  type DecisionRequest
} from '@keeco/harness';
import { newEntityId } from '@keeco/ids';
import { nativeFinalizationRefusal } from '../packages/execution-plane/dist/harness/plan-progress.js';
import { checkStreamedReadTakeover } from './helpers/streamed-read-takeover.js';
import { filesNativeModelFixture } from './helpers/files-native-model.js';

it.each([
  [TOOL_EXECUTION_DECISION, 'resolved'],
  [GOAL_COMPLETION_DECISION, 'resolved'],
  [GOAL_COMPLETION_DECISION, 'steered']
] as const)(
  'binds %s to the pending SQLite decision and rechecks its original sources (%s)',
  async (point, change) => {
    const sources = vi.fn(async (_run, _messages) => {});
    const f = await filesNativeModelFixture(
      'none',
      undefined,
      false,
      'text',
      false,
      undefined,
      undefined,
      false,
      sources
    );
    try {
      const sessionId = f.session.id;
      const provider = String(f.modelInput.request.provider);
      const model = String(f.modelInput.request.model);
      const goal = point === GOAL_COMPLETION_DECISION;
      const choices = goal ? ['accept', 'revise', 'insufficient'] : ['allow', 'ask', 'deny'];
      const binding: DecisionBinding = {
        point: { id: point, version: '1', choices },
        policy: {
          provider: { id: 'keeco.session-tool-review', version: '1' },
          version: '1',
          mode: 'enforce',
          timeoutMs: 60000
        }
      };
      const original = f.session.workingEvents().find((event) => event.type === 'user/message')!;
      const request: DecisionRequest = {
        point,
        occurrence: goal ? `finish:${f.ownership.runId}:list` : 'tool:list:0:scope',
        turn: 1,
        step: 1,
        state: {
          invocation: goal
            ? { runId: f.ownership.runId, callId: 'list' }
            : { callId: 'list', approvalRevision: 0, authorityDigest: 'scope' },
          facts: { tool: 'workspace.files.list', arguments: {} },
          evidence: JSON.parse(JSON.stringify([original]))
        },
        candidates: choices
      };
      const decisionId = newEntityId();
      f.session.append('decision/bound', { bindings: [binding] });
      const event = f.session.append('decision/requested', {
        id: decisionId,
        request,
        binding,
        providerKind: 'llm',
        requestedAt: new Date().toISOString(),
        digest: decisionRequestDigest(request, binding)
      });
      const callId = `dsh:${sessionId}:review:${event.seq}`;
      const modelInput = sealModelDispatchInput(
        toolReviewModelRequest(provider, model, sessionId, event.seq, request.state, point)
      );
      expect(
        await f.ledger.beginDispatch({
          ownership: f.ownership,
          callId,
          kind: 'model',
          providerOrTool: provider,
          attemptId: newEntityId(),
          modelInput
        })
      ).toMatchObject({ state: 'new' });
      const resolve = () => f.resolveInvocation({ sessionId, callId, provider, model });
      expect(await resolve()).toBeNull();
      await f.journal.append(f.session.workingEvents());
      const invocation = await resolve();
      expect(invocation?.nativeModelDispatch?.requestDigest).toBe(modelInput.requestDigest);
      await f.validate(f.owner, invocation!);
      expect(sources.mock.calls.at(-1)?.[1]).toEqual([original.data]);
      sources.mockRejectedValueOnce(new Error('source_revoked'));
      await expect(f.validate(f.owner, invocation!)).rejects.toThrow('source_revoked');
      if (change === 'steered')
        await f.ledger.recordRunInput({
          runId: f.ownership.runId,
          inputId: newEntityId(),
          content: 'Stop the review',
          deliveryBoundary: 'tool'
        });
      else
        await f.journal.append([
          f.session.append('decision/resolved', {
            id: decisionId,
            outcome: { status: 'resolved', choice: choices[0]! }
          })
        ]);
      expect(await resolve()).toBeNull();
      await expect(f.validate(f.owner, invocation!)).rejects.toThrow('file_model_dispatch_invalid');
    } finally {
      await f.cleanup();
    }
  }
);

it('validates a repeated DOCX reference using one prepared source under the real native ledger', async () => {
  const f = await filesNativeModelFixture('repeated', undefined, false, 'docx');
  try {
    expect(f.initial.attachmentId).toBeTruthy();
    expect(f.adopted.attachmentId).toBe(f.initial.attachmentId);
    const run = (await f.store.getRun(f.invocation.runId))!;
    expect(
      run.input.sessionContext!.sections.filter((section) => section.contentParts?.length)
    ).toHaveLength(1);
    await expect(f.validate(f.owner, f.invocation)).resolves.toBeUndefined();
    expect(f.seen).toContain(f.initial.inputId);
    expect(f.seen).toContain(f.adopted.inputId);
    expect(f.seen).not.toContain(f.hidden.inputId);
    await f.denyDocuments();
    await expect(f.validate(f.owner, f.invocation)).rejects.toThrow();
    await f.restoreDocuments();
    await expect(f.validate(f.owner, f.invocation)).resolves.toBeUndefined();
    await f.deny();
    await expect(f.validate(f.owner, f.invocation)).rejects.toThrow();
    await f.restoreFiles();
    await expect(f.validate(f.owner, f.invocation)).resolves.toBeUndefined();
    const deadline = (ms: number | null) =>
      f.db.query(
        "UPDATE agent_runs SET budget = json_set(budget, '$.runDeadlineMs', ?), created_at = ? WHERE id = ?",
        [ms, new Date(Date.now() - 130_000).toISOString(), f.invocation.runId]
      );
    await deadline(120_000);
    await expect(f.validate(f.owner, f.invocation)).rejects.toThrow(
      '已达到这项任务的运行时限（2 分钟）'
    );
    await deadline(null);
    await f.stop();
    await expect(f.validate(f.owner, f.invocation)).rejects.toThrow('file_model_dispatch_invalid');
  } finally {
    await f.cleanup();
  }
});

it('reads each live native proof once per state fence and reuses only its immutable request facts', async () => {
  const f = await filesNativeModelFixture(
    'original',
    undefined,
    false,
    'text',
    false,
    undefined,
    undefined,
    false,
    async () => {}
  );
  const runReads = vi.spyOn(f.store, 'getRun');
  const inputReads = vi.spyOn(f.store, 'getRunInput');
  const nativeReads = vi.spyOn(f.ledger, 'readModelDispatch');
  try {
    await f.validate(f.owner, f.invocation);
    expect(nativeReads.mock.calls.length).toBeGreaterThan(5);
    expect(runReads).not.toHaveBeenCalled();
    expect(nativeReads.mock.calls.length).toBe(inputReads.mock.calls.length);
    const proofs = await Promise.all(nativeReads.mock.results.map((read) => read.value));
    const first = proofs[0]!.correlation.modelInput!.request;
    expect(Object.isFrozen(first)).toBe(true);
    expect(proofs.every((proof) => proof?.correlation.modelInput?.request === first)).toBe(true);
    expect(nativeReads.mock.calls[0]![2]).toBeUndefined();
    expect(nativeReads.mock.calls.slice(1).every((call) => call[2] === first)).toBe(true);
    const recorded = proofs[0]!.correlation.modelInput!;
    const dispatch = async (request?: typeof first) => {
      // An unchanged database answers a repeated read from memory.
      await f.db.query('UPDATE agent_call_correlations SET intent = intent WHERE call_id = ?', [
        f.invocation.callId
      ]);
      return f.ledger.readModelDispatch(f.ownership, f.invocation.callId, request);
    };
    const bytes: number[] = [];
    const stop = f.db.observeOperations((event) => {
      if (event.label === 'ledger.readCorrelation') bytes.push(event.readBytes);
    });
    try {
      const fresh = (await dispatch())!.correlation.modelInput!;
      Object.assign(fresh.entry!, { attempts: 0 });
      const copies = [await dispatch(fresh.request), await dispatch(fresh.request)];
      for (const proof of copies) {
        expect(proof?.correlation.modelInput?.request).toBe(fresh.request);
        expect(proof?.correlation.modelInput?.entry).toEqual(recorded.entry);
      }
      expect(bytes).toHaveLength(3);
      expect(Math.max(...bytes.slice(1))).toBeLessThan(bytes[0]!);
    } finally {
      stop();
    }
    const replace = (intent: unknown) =>
      f.db.query('UPDATE agent_call_correlations SET intent = ? WHERE run_id = ? AND call_id = ?', [
        JSON.stringify(intent),
        f.invocation.runId,
        f.invocation.callId
      ]);
    const otherAttempt = newEntityId();
    await f.db.query(
      'UPDATE agent_call_correlations SET attempt_id = ? WHERE run_id = ? AND call_id = ?',
      [otherAttempt, f.invocation.runId, f.invocation.callId]
    );
    expect((await dispatch(first))?.correlation.attemptId).toBe(otherAttempt);
    await f.db.query(
      'UPDATE agent_call_correlations SET attempt_id = ? WHERE run_id = ? AND call_id = ?',
      [f.invocation.attemptId, f.invocation.runId, f.invocation.callId]
    );
    const changedIds = {
      ...first,
      messages: (first.messages as object[]).map((message) => ({ ...message, id: newEntityId() }))
    };
    expect(sealModelDispatchInput(changedIds).requestDigest).toEqual(recorded.requestDigest);
    for (const changed of [
      { ...recorded, request: changedIds },
      { ...recorded, request: { ...first, system: 'tampered' } },
      { ...recorded, entry: { ...recorded.entry, attempts: 0 } }
    ]) {
      await replace(changed);
      expect(await f.ledger.readModelDispatch(f.ownership, f.invocation.callId, first)).toBeNull();
    }
    await replace(recorded);
    await expect(f.validate(f.owner, f.invocation)).resolves.toBeUndefined();
    const run = (await f.store.getRun(f.invocation.runId))!;
    const scope = await f.store.getRunScope(run.id);
    expect(scope).toMatchObject({
      id: run.id,
      tenantId: run.tenantId,
      status: run.status,
      input: { principal: run.input.principal, sessionContext: run.input.sessionContext }
    });
    expect(scope).not.toHaveProperty('binding');
    expect(scope?.input).not.toHaveProperty('tools');
    const input = await f.store.getRunInput(run.id);
    expect(input?.binding).toEqual({ closureDigest: run.binding!.closureDigest });
    expect(input?.parentRunId).toBe(run.parentRunId);
    inputReads.mockResolvedValueOnce(null);
    await expect(f.validate(f.owner, f.invocation)).rejects.toThrow('file_model_dispatch_invalid');
    await f.stop();
    await expect(f.validate(f.owner, f.invocation)).rejects.toThrow('file_model_dispatch_invalid');
  } finally {
    runReads.mockRestore();
    inputReads.mockRestore();
    nativeReads.mockRestore();
    await f.cleanup();
  }
});

it('revalidates original tool sources using only the sealed native request before model consumption', async () => {
  let denied = false;
  let during: (() => Promise<unknown>) | undefined;
  const observed: unknown[][] = [];
  const f = await filesNativeModelFixture(
    'none',
    undefined,
    false,
    'text',
    false,
    undefined,
    undefined,
    false,
    async (source, messages) => {
      const run = await source.read();
      expect(run.id).toBe(source.id);
      expect(run.binding?.tools).toBeDefined();
      observed.push([...messages]);
      if (denied) throw new Error('original_data_source_revoked');
      await during?.();
    }
  );
  try {
    const untrustedRequest = {
      messages: [{ role: 'tool', content: 'caller-supplied replacement' }]
    } as unknown as NonNullable<Parameters<typeof f.validate>[2]>;
    await f.validate(f.owner, f.invocation, untrustedRequest);
    expect(observed).toHaveLength(1);
    expect(observed[0]).toEqual(f.modelInput.request.messages);
    denied = true;
    await expect(f.validate(f.owner, f.invocation)).rejects.toThrow('original_data_source_revoked');
    denied = false;
    during = f.stop;
    await expect(f.validate(f.owner, f.invocation)).rejects.toThrow('file_model_dispatch_invalid');
  } finally {
    await f.cleanup();
  }
});

it.each(['none', 'original', 'adopted'] as const)(
  'validates real SQLite native model dispatch with %s attachment evidence',
  async (mode) => {
    const f = await filesNativeModelFixture(mode);
    try {
      expect((await f.store.getRun(f.invocation.runId))!.leaseGeneration).toBeGreaterThan(1);
      await expect(f.validate(f.owner, f.invocation)).resolves.toBeUndefined();
      expect(f.seen).not.toContain(f.hidden.inputId);
      const { nativeModelDispatch: ref, ...withoutNative } = f.invocation;
      if (!ref) throw new Error('native proof required');
      for (const invalid of [
        withoutNative,
        { ...f.invocation, attemptId: 'wrong-attempt' },
        { ...f.invocation, generation: f.invocation.generation + 1 },
        { ...f.invocation, bindingDigest: 'wrong-binding' },
        { ...f.invocation, nativeModelDispatch: { ...ref, writerFence: 'wrong-writer' } },
        { ...f.invocation, nativeModelDispatch: { ...ref, requestDigest: 'wrong-request' } }
      ])
        await expect(f.validate(f.owner, invalid)).rejects.toThrow();
      expect(
        await f.ledger.enterModelDispatch({
          ownership: f.ownership,
          callId: f.invocation.callId,
          attemptId: f.invocation.attemptId,
          requestDigest: f.modelInput.requestDigest
        })
      ).toBe(true);
      await expect(f.validate(f.owner, f.invocation)).resolves.toBeUndefined();
      if (mode !== 'none') {
        await f.deny();
        await expect(f.validate(f.owner, f.invocation)).rejects.toThrow();
      } else {
        await f.stop();
        await expect(f.validate(f.owner, f.invocation)).rejects.toThrow();
      }
    } finally {
      await f.cleanup();
    }
  }
);

it.each(['original', 'adopted'] as const)(
  'validates initial Run receipt and %s Session attachments separately',
  async (mode) => {
    const f = await filesNativeModelFixture(mode, undefined, true);
    try {
      await expect(f.validate(f.owner, f.invocation)).resolves.toBeUndefined();
      expect(f.seen).toContain(f.initial.inputId);
      expect(f.seen).not.toContain('initial');
      await f.deny();
      await expect(f.validate(f.owner, f.invocation)).rejects.toThrow();
    } finally {
      await f.cleanup();
    }
  }
);
it.each(['missing', 'unaccepted', 'changed', 'wrong-order', 'future-receipt'] as const)(
  'refuses %s original initial Run evidence',
  async (fault) => {
    const f = await filesNativeModelFixture('none', undefined, true);
    try {
      await expect(f.validate(f.owner, f.invocation)).resolves.toBeUndefined();
      const runId = f.invocation.runId;
      if (fault === 'missing')
        await f.db.query("DELETE FROM agent_run_inputs WHERE run_id = ? AND input_id = 'initial'", [
          runId
        ]);
      if (fault === 'unaccepted')
        await f.db.query(
          "UPDATE agent_run_inputs SET session_event_seq = NULL, accepted_at = NULL WHERE run_id = ? AND input_id = 'initial'",
          [runId]
        );
      if (fault === 'changed')
        await f.db.query(
          "UPDATE agent_run_inputs SET content = 'changed' WHERE run_id = ? AND input_id = 'initial'",
          [runId]
        );
      if (fault === 'wrong-order')
        await f.db.query(
          "UPDATE agent_run_inputs SET input_seq = 9 WHERE run_id = ? AND input_id = 'initial'",
          [runId]
        );
      if (fault === 'future-receipt')
        await f.db.query(
          "UPDATE agent_run_inputs SET session_event_seq = 100 WHERE run_id = ? AND input_id = 'initial'",
          [runId]
        );
      await expect(f.validate(f.owner, f.invocation)).rejects.toThrow();
    } finally {
      await f.cleanup();
    }
  }
);
it('does not treat another missing adopted Session input as initial Run evidence', async () => {
  const f = await filesNativeModelFixture('none', undefined, true);
  try {
    await expect(f.validate(f.owner, f.invocation)).resolves.toBeUndefined();
    await f.db.query('DELETE FROM session_inputs WHERE id = ?', [f.adopted.inputId]);
    await expect(f.validate(f.owner, f.invocation)).rejects.toThrow('file_model_input_unavailable');
  } finally {
    await f.cleanup();
  }
});

it('refuses a sealed non-user message claiming the initial user receipt', async () => {
  const f = await filesNativeModelFixture('none', undefined, 'wrong-role');
  try {
    await expect(f.validate(f.owner, f.invocation)).rejects.toThrow(
      'file_model_initial_input_invalid'
    );
  } finally {
    await f.cleanup();
  }
});

it('rejects finish before an undispatched write in the same model receipt across takeover', async () => {
  const f = await filesNativeModelFixture('none');
  try {
    const { ownership, ledger, invocation, modelInput } = f;
    const { runId, callId, attemptId } = invocation;
    expect(
      await ledger.enterModelDispatch({
        ownership,
        callId,
        attemptId,
        requestDigest: modelInput.requestDigest
      })
    ).toBe(true);
    const [call] = await ledger.loadCorrelations(runId, [callId]);
    await ledger.recordReceipt(
      { ...call!, writerFence: ownership.writerFence },
      {
        outcome: 'succeeded',
        result: {
          toolCalls: [
            { id: 'finish', name: 'agent.finish', arguments: '{}' },
            { id: 'late', name: 'workspace.files.write', arguments: '{}' }
          ],
          finish: { kind: 'tool-calls' }
        }
      }
    );
    const refusal = async () =>
      nativeFinalizationRefusal(runId, await ledger.loadProgressCorrelations(runId), 'finish');
    expect(await refusal()).toMatch(/Observe work/);
    await ledger.releaseWriter(ownership);
    const claim = await ledger.claimQueuedRun(ownership);
    expect(claim.claimed && claim.fence !== ownership.writerFence).toBe(true);
    expect(await refusal()).toMatch(/Observe work/);
  } finally {
    await f.cleanup();
  }
});

it('discards only an exact previously entered model’s in-flight read on SQLite takeover', async () => {
  const f = await filesNativeModelFixture('none');
  try {
    const parent = { modelCallId: f.invocation.callId, requestDigest: f.modelInput.requestDigest };
    expect(
      await f.ledger.enterModelDispatch({
        ownership: f.ownership,
        callId: parent.modelCallId,
        attemptId: f.invocation.attemptId,
        requestDigest: parent.requestDigest
      })
    ).toBe(true);
    await checkStreamedReadTakeover(f.ledger, f.ownership, parent);
  } finally {
    await f.cleanup();
  }
});

it.each(['steer', 'session-stop', 'run-cancelled'] as const)(
  'prevents a finish from publishing across %s even after retry or takeover',
  async (change) => {
    const f = await filesNativeModelFixture('none');
    try {
      const { ledger, ownership } = f;
      const { runId, writerFence } = ownership;
      const finish = (id: string) => ({
        ownership,
        runId,
        writerFence,
        kind: 'tool' as const,
        providerOrTool: 'agent.finish',
        callId: 'tool:' + id,
        runtimeCallId: id,
        attemptId: newEntityId(),
        intent: {
          finishProposalSeq: f.session.seq,
          executionPin: { capability: 'agent.finish' },
          sideEffect: 'none' as const,
          schemaDigest: 'finish',
          arguments: { status: 'completed', summary: 'Old claim' }
        }
      });
      const committed = finish('committed');
      const late = finish('late');
      for (const entry of [committed, late])
        expect((await ledger.beginDispatch(entry)).state).toBe('new');
      const result = {
        outcome: 'succeeded' as const,
        toolResultVersion: 'native-tool-result-v1' as const,
        result: { isError: false, concludesTurn: true, value: late.intent.arguments, content: [] }
      };
      expect(await ledger.recordFinishReceipt(committed, result)).toEqual(result);
      if (change === 'session-stop') await f.stop();
      else if (change === 'run-cancelled')
        await f.db.query("UPDATE agent_runs SET status='cancelled' WHERE id=?", [runId]);
      else
        await ledger.recordRunInput({
          runId,
          inputId: newEntityId(),
          content: 'Withdraw the claim',
          deliveryBoundary: 'tool'
        });
      await expect(ledger.recordReceipt(late, result)).rejects.toThrow('finish_fence_required');
      await expect(
        ledger.recordFinishReceipt(
          { ...late, intent: { ...late.intent, finishProposalSeq: f.session.seq + 1 } },
          result
        )
      ).rejects.toThrow('finish_identity_conflict');
      expect(await ledger.recordFinishReceipt(committed, result)).toEqual(result);
      for (let retry = 0; retry < 2; retry++)
        expect(await ledger.recordFinishReceipt(late, result)).toEqual(cancelledFinishReceipt());
      if (change !== 'steer') return;
      await ledger.releaseWriter(ownership);
      const claim = await ledger.claimQueuedRun(ownership);
      if (!claim.claimed) throw Error('expected writer takeover');
      expect(
        await ledger.beginDispatch({
          ...late,
          ownership: { ...ownership, writerFence: claim.fence },
          replayOnly: true
        })
      ).toEqual({
        state: 'completed',
        receipt: cancelledFinishReceipt()
      });
    } finally {
      await f.cleanup();
    }
  }
);

it.each(['steer', 'session-stop', 'run-cancelled'] as const)(
  'publishes streamed reads atomically against %s and preserves the committed choice on retry',
  async (change) => {
    const f = await filesNativeModelFixture('none');
    try {
      const { ledger, ownership, invocation, modelInput } = f;
      const { runId, callId, attemptId } = invocation;
      const parent = { modelCallId: callId, requestDigest: modelInput.requestDigest };
      const seq = Number(callId.split(':').at(-1));
      expect(
        await ledger.enterModelDispatch({
          ownership,
          callId,
          attemptId,
          requestDigest: parent.requestDigest
        })
      ).toBe(true);
      const read = (id: string) => ({
        ownership,
        runId,
        writerFence: ownership.writerFence,
        callId: 'tool:' + id,
        attemptId: 'tool:' + runId + ':' + id,
        runtimeCallId: id,
        providerOrTool: 'tools.load',
        kind: 'tool' as const,
        toolProposalSeq: seq,
        intent: {
          streamedRead: parent,
          sideEffect: 'none' as const,
          schemaDigest: 'read',
          arguments: {}
        }
      });
      const committed = read('committed'),
        late = read('late');
      expect(await ledger.beginDispatch({ ...committed, toolProposalSeq: seq + 1 })).toEqual({
        state: 'refused',
        reason: 'dispatch_identity_conflict'
      });
      for (const entry of [committed, late])
        expect((await ledger.beginDispatch(entry)).state).toBe('new');
      const [model] = await ledger.loadCorrelations(runId, [callId]);
      await ledger.recordReceipt(
        { ...model!, writerFence: ownership.writerFence },
        {
          outcome: 'succeeded',
          result: {
            toolCalls: [committed, late].map((entry) => ({
              id: entry.runtimeCallId,
              name: 'tools.load',
              arguments: '{}'
            })),
            finish: { kind: 'tool-calls' }
          }
        }
      );
      const result = {
        outcome: 'succeeded' as const,
        toolResultVersion: 'native-tool-result-v1' as const,
        result: { isError: false, value: 'authorized', content: [] }
      };
      expect(await ledger.recordStreamedReadReceipt(committed, result, seq)).toEqual(result);
      if (change === 'session-stop') await f.stop();
      else if (change === 'run-cancelled')
        await f.db.query("UPDATE agent_runs SET status='cancelled' WHERE id=?", [runId]);
      else {
        await ledger.recordRunInput({
          runId,
          inputId: newEntityId(),
          content: 'stop reading',
          deliveryBoundary: 'tool'
        });
        expect(await ledger.beginDispatch(read('unstarted'))).toEqual({
          state: 'refused',
          reason: 'tool-input-changed'
        });
      }
      await expect(ledger.recordReceipt(late, result)).rejects.toThrow(
        'streamed_read_fence_required'
      );
      for (let i = 0; i < 2; i++) {
        expect(await ledger.recordStreamedReadReceipt(committed, result, seq)).toEqual(result);
        expect(await ledger.recordStreamedReadReceipt(late, result, seq)).toEqual(
          cancelledStreamedReadReceipt()
        );
      }
      if (change !== 'steer') return;
      await ledger.releaseWriter(ownership);
      const claim = await ledger.claimQueuedRun(ownership);
      if (!claim.claimed) throw Error('expected writer takeover');
      for (const entry of [committed, late])
        expect(
          await ledger.beginDispatch({
            ...entry,
            ownership: { ...ownership, writerFence: claim.fence },
            replayOnly: true
          })
        ).toEqual({
          state: 'completed',
          receipt: entry === late ? cancelledStreamedReadReceipt() : result
        });
    } finally {
      await f.cleanup();
    }
  }
);
