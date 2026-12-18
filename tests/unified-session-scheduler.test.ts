/**
 * US04 (docs/runtime/HARNESS-EXECUTION-CONTRACTS.md; R02/R03/R05): the session
 * convergence lane — SessionRunProjection, SessionAdvance and SessionScheduler
 * over the in-memory twin. The PG twins (unified-session-scheduler.pg.test.ts
 * & co.) drive the same script against the 0164 tables and real agent_runs
 * rows.
 *
 * WRITTEN, NOT RUN — executed in the unified verification phase.
 */
import { sealModelDispatchInput } from '@keeco/harness';
import { describe, expect, it, vi } from 'vitest';
import {
  SessionScheduler,
  SessionAdvance,
  type RunFacts,
  type SessionAdvanceOptions,
  type SteerDeliveryPort,
  type SteerDeliveryOutcome
} from '@keeco/execution-plane';
import {
  InMemorySessionAdmission,
  InMemorySessionStore,
  SessionService,
  createMemorySessionCore,
  type SessionActorRef,
  type SessionExecutionPort
} from '@keeco/session';

const TENANT = 'tenant-a';
const WORKSPACE = 'ws-1';
const actor: SessionActorRef = {
  type: 'human',
  id: 'u1',
  authorityCeiling: { tenantId: TENANT, workspaceId: WORKSPACE }
};

/** Same scripted execution port as the admission suite: run-N ids. */
class ScriptedPort implements SessionExecutionPort {
  submittedCount = 0;
  async preflight() {
    return { ok: true as const };
  }
  async submitRun(input: { kind: string }) {
    if (input.kind === 'steer')
      return { outcome: 'deferred' as const, reason: 'steer_run_input_adoption_pending' };
    this.submittedCount += 1;
    return { outcome: 'created' as const, runId: `run-${this.submittedCount}` };
  }
  async cancelRun() {
    return true;
  }
}

interface Harness {
  service: SessionService;
  store: InMemorySessionStore;
  admission: InMemorySessionAdmission;
  port: ScriptedPort;
  scheduler: SessionScheduler;
  steerResults: Map<string, SteerDeliveryOutcome>;
  errors: string[];
  facts: Map<string, RunFacts>;
  kicks: { count: number };
}

function harness(
  steerEnabled = true,
  titles?: SessionAdvanceOptions['titles'],
  artifacts?: SessionAdvanceOptions['artifacts']
): Harness {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const port = new ScriptedPort();
  const kicks = { count: 0 };
  const service = new SessionService({
    store,
    admission,
    execution: port,
    kick: () => {
      kicks.count += 1;
    }
  });
  const steerResults = new Map<string, SteerDeliveryOutcome>();
  const facts = new Map<string, RunFacts>();
  const steer: SteerDeliveryPort | undefined = steerEnabled
    ? {
        deliver: async (input) => steerResults.get(input.runId) ?? 'delivery_refused'
      }
    : undefined;
  const advance = new SessionAdvance({
    service,
    admission,
    store,
    steer: steer,
    runs: { getRun: async (_tenantId, runId) => facts.get(runId) ?? null },
    requeueGraceMs: 0,
    ...(titles ? { titles } : {}),
    ...(artifacts ? { artifacts } : {})
  });
  const errors: string[] = [];
  const scheduler = new SessionScheduler({
    admission,
    advance,
    onError: (sessionId) => errors.push(sessionId)
  });
  return { service, store, admission, port, scheduler, steerResults, errors, facts, kicks };
}

async function startSession(h: Harness): Promise<string> {
  const credential = await h.service.createDraft(TENANT, actor);
  const result = await h.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
    submissionToken: credential.submissionToken,
    text: 'start',
    kind: 'advance'
  });
  if (!result.ok) throw new Error(`submit failed: ${result.code}`);
  return result.sessionId;
}

async function queueInput(h: Harness, sessionId: string, text: string): Promise<string> {
  const credential = await h.service.createDraft(TENANT, actor);
  const result = await h.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
    submissionToken: credential.submissionToken,
    text,
    sessionId,
    kind: 'advance'
  });
  if (!result.ok) throw new Error(`queue failed: ${result.code}`);
  return result.inputId;
}

describe('US04 session convergence (projection, advance, scheduler)', () => {
  it('retries file delivery before settlement without submitting or executing the completed run again', async () => {
    const reconcile = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary delivery outage'))
      .mockResolvedValue(undefined);
    const h = harness(true, undefined, { reconcile });
    const sessionId = await startSession(h);
    h.facts.set('run-1', {
      runId: 'run-1',
      status: 'succeeded',
      executionKind: 'legacy',
      runRole: 'root',
      output: 'Saved.',
      failure: null
    });
    await h.scheduler.pump();
    expect(h.errors).toEqual([sessionId]);
    expect(
      (await h.store.listEvents({ tenantId: TENANT }, sessionId, { afterSeq: -1 })).events.some(
        (event) => event.type === 'run.settled'
      )
    ).toBe(false);
    await h.scheduler.pump();
    expect(reconcile).toHaveBeenCalledWith({ tenantId: TENANT }, sessionId);
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(await h.admission.listInputs({ tenantId: TENANT }, sessionId)).toHaveLength(1);
    expect(
      (await h.store.listEvents({ tenantId: TENANT }, sessionId, { afterSeq: -1 })).events.filter(
        (event) => event.type === 'run.settled'
      )
    ).toHaveLength(1);
    expect(h.facts.get('run-1')?.status).toBe('succeeded');
  });
  it('advances a held queue only to release a message the user sent now', async () => {
    const h = harness();
    const scope = { tenantId: TENANT };
    const sessionId = await startSession(h);
    const task = (status: string) => ({
      runId: 'run-1',
      status,
      executionKind: 'legacy',
      runRole: 'root',
      output: null,
      failure: null
    });
    h.facts.set('run-1', task('running'));
    const held = await queueInput(h, sessionId, 'held');
    const sentNow = await queueInput(h, sessionId, 'sent now');
    expect(h.port.submittedCount).toBe(1);
    const stopped = await h.service.control(scope, actor, sessionId, {
      controlToken: 'hold-the-queue',
      action: 'stop',
      expectedControlRevision: (await h.store.getSession(scope, sessionId))!.controlRevision
    });
    if (!stopped.ok) throw new Error(stopped.message);
    h.facts.set('run-1', task('canceled'));
    h.store.observeRunStatus('run-1', 'canceled');
    // Nothing leaves a held queue on its own.
    await h.scheduler.pump();
    expect(h.port.submittedCount).toBe(1);
    expect(
      await h.service.control(scope, actor, sessionId, {
        controlToken: 'send-while-held',
        action: 'send_queued',
        inputId: sentNow,
        expectedControlRevision: stopped.controlRevision
      })
    ).toMatchObject({ ok: true, outcome: 'promoted' });
    // The next pass releases that one message, and the queue stays held.
    await h.scheduler.pump();
    expect(h.port.submittedCount).toBe(2);
    expect(await h.admission.getInput(scope, sessionId, sentNow)).toMatchObject({
      status: 'runtime_received'
    });
    expect(await h.admission.getInput(scope, sessionId, held)).toMatchObject({
      status: 'queued'
    });
    expect((await h.store.getSession(scope, sessionId))?.dispatchPaused).toBe(true);
    await h.scheduler.pump();
    expect(h.port.submittedCount).toBe(2);
  });
  it('records unsupported steer delivery as rejected once, without a received or processed claim', async () => {
    const h = harness();
    const sessionId = await startSession(h);
    const credential = await h.service.createDraft(TENANT, actor);
    const accepted = await h.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
      submissionToken: credential.submissionToken,
      sessionId,
      text: 'include sources',
      kind: 'steer',
      targetRunId: 'run-1'
    });
    if (!accepted.ok) throw new Error(accepted.code);
    h.facts.set('run-1', {
      runId: 'run-1',
      status: 'running',
      executionKind: 'legacy',
      runRole: 'root',
      output: null,
      failure: null
    });
    h.steerResults.set('run-1', 'steer_not_supported');
    await h.scheduler.pump();
    await h.scheduler.pump();
    expect(
      await h.admission.getInput({ tenantId: TENANT }, sessionId, accepted.inputId)
    ).toMatchObject({ status: 'rejected', blockedReason: 'steer_not_supported', claim: null });
    const { events } = await h.store.listEvents({ tenantId: TENANT }, sessionId, { afterSeq: -1 });
    expect(events.filter((e) => e.type === 'input.rejected')).toHaveLength(1);
    expect(
      events.filter(
        (e) =>
          e.type === 'input.delivered' &&
          (e.payload as { inputId?: string }).inputId === accepted.inputId
      )
    ).toHaveLength(0);
  });
  it('projects actual native dispatch state and receipt once into the same call item', async () => {
    const h = harness();
    const sessionId = await startSession(h);
    const call = {
      runId: 'run-1',
      callId: 'tool:write',
      attemptId: 'attempt-write',
      providerOrTool: 'document.write',
      kind: 'tool' as const,
      intentRecordedAt: '2026-09-30T01:00:00Z',
      dispatchState: 'in-flight' as const
    };
    h.facts.set('run-1', {
      runId: 'run-1',
      status: 'running',
      executionKind: 'harness',
      runRole: 'root',
      sourceInputSeq: 1,
      output: null,
      failure: null,
      nativeCalls: [call]
    });
    await h.scheduler.pump();
    await h.scheduler.pump();
    h.facts.set('run-1', {
      ...h.facts.get('run-1')!,
      nativeCalls: [
        {
          ...call,
          receiptRecordedAt: '2026-09-30T01:00:01Z',
          dispatchState: 'external-unknown',
          receipt: { outcome: 'external-unknown', reason: 'acknowledgement lost' }
        }
      ]
    });
    await h.scheduler.pump();
    const events = (
      await h.store.listEvents({ tenantId: TENANT }, sessionId, { afterSeq: 0 })
    ).events.filter((event) => event.type === 'call.updated');
    expect(events).toHaveLength(2);
    expect(events[0]?.itemId).toBe(events[1]?.itemId);
    expect(events[1]?.payload).toMatchObject({ status: 'external-unknown', sourceInputSeq: 1 });
  });

  it('keeps internal reviews and bridge settlement out of conversation call items', async () => {
    const h = harness();
    const sessionId = await startSession(h);
    h.facts.set('run-1', {
      runId: 'run-1',
      status: 'succeeded',
      executionKind: 'harness',
      runRole: 'root',
      sourceInputSeq: 1,
      output: null,
      failure: null,
      nativeCalls: [
        {
          runId: 'run-1',
          callId: 'review',
          attemptId: 'review-attempt',
          providerOrTool: 'catalog:model',
          kind: 'model',
          dispatchState: 'completed',
          intentRecordedAt: '2026-09-30T00:00:00Z',
          receiptRecordedAt: '2026-09-30T00:00:01Z',
          receipt: { outcome: 'failed' },
          modelInput: sealModelDispatchInput({ purpose: 'tool-review', messages: [] })
        },
        {
          runId: 'run-1',
          callId: 'progress-review',
          attemptId: 'review-attempt-2',
          providerOrTool: 'catalog:model',
          kind: 'model',
          dispatchState: 'completed',
          intentRecordedAt: '2026-09-30T00:00:02Z',
          receiptRecordedAt: '2026-09-30T00:00:03Z',
          receipt: { outcome: 'succeeded', result: { text: 'private review' } },
          requestPurpose: 'tool-review'
        },
        {
          runId: 'run-1',
          callId: 'bridge:run-1:settlement',
          attemptId: 'final',
          providerOrTool: 'bridge-settlement',
          kind: 'model',
          dispatchState: 'completed',
          intentRecordedAt: '2026-09-30T01:00:00Z',
          receiptRecordedAt: '2026-09-30T01:00:01Z',
          receipt: { outcome: 'succeeded' }
        }
      ]
    });
    await h.scheduler.pump();
    const events = (await h.store.listEvents({ tenantId: TENANT }, sessionId, { afterSeq: 0 }))
      .events;
    expect(events.some((event) => event.type === 'call.updated')).toBe(false);
    expect(events.some((event) => event.type === 'agent.message.committed')).toBe(false);
    expect(events.some((event) => event.type === 'run.settled')).toBe(true);
  });

  it('records the delivered finalization reference instead of choosing a later model reply', async () => {
    const h = harness();
    const sessionId = await startSession(h);
    const base = {
      runId: 'run-1',
      attemptId: 'attempt',
      dispatchState: 'completed' as const,
      intentRecordedAt: '2026-11-12T12:00:00Z'
    };
    h.facts.set('run-1', {
      runId: 'run-1',
      status: 'succeeded',
      executionKind: 'harness',
      runRole: 'root',
      sourceInputSeq: 1,
      output: null,
      failure: null,
      nativeCalls: [
        {
          ...base,
          callId: 'finish',
          kind: 'tool',
          providerOrTool: 'agent.finish',
          receiptRecordedAt: '2026-11-12T12:00:01Z',
          intent: {
            executionPin: { capability: 'agent.finish' },
            schemaDigest: 'a'.repeat(64),
            arguments: {},
            sideEffect: 'none'
          },
          receipt: {
            outcome: 'succeeded',
            result: {
              isError: false,
              concludesTurn: true,
              value: { status: 'completed', summary: '最终交付' }
            }
          }
        },
        {
          ...base,
          callId: 'model',
          kind: 'model',
          providerOrTool: 'model',
          receiptRecordedAt: '2026-11-12T12:00:02Z',
          receipt: { outcome: 'succeeded', result: { text: '另一个模型结果' } }
        }
      ]
    });
    await h.scheduler.pump();
    await h.scheduler.pump();
    const events = (await h.store.listEvents({ tenantId: TENANT }, sessionId, { afterSeq: 0 }))
      .events;
    const settlements = events.filter((event) => event.type === 'run.settled');
    expect(settlements).toHaveLength(1);
    expect(settlements[0]?.payload).toMatchObject({ resultItemId: 'message:run-1:finish' });
    expect(
      events.some(
        (event) =>
          event.itemId === 'message:run-1:finish' && event.type === 'agent.message.committed'
      )
    ).toBe(true);
  });

  it('keeps a reply issuing a blocking question as progress when its run concludes', async () => {
    const h = harness();
    const sessionId = await startSession(h);
    h.facts.set('run-1', {
      runId: 'run-1',
      status: 'succeeded',
      executionKind: 'harness',
      runRole: 'root',
      sourceInputSeq: 1,
      output: null,
      failure: null,
      nativeCalls: [
        {
          runId: 'run-1',
          callId: 'ask-model',
          attemptId: 'attempt',
          kind: 'model',
          providerOrTool: 'model',
          dispatchState: 'completed',
          intentRecordedAt: '2026-11-12T12:00:00Z',
          receiptRecordedAt: '2026-11-12T12:00:01Z',
          receipt: {
            outcome: 'succeeded',
            result: {
              text: 'Please confirm the language.',
              toolCalls: [{ id: 'ask', name: 'session.question', arguments: '{}' }]
            }
          }
        }
      ]
    });
    await h.scheduler.pump();
    const events = (await h.store.listEvents({ tenantId: TENANT }, sessionId, { afterSeq: 0 }))
      .events;
    expect(events.find((event) => event.type === 'run.settled')?.payload).not.toHaveProperty(
      'resultItemId'
    );
    expect(events.find((event) => event.type === 'agent.message.committed')?.payload).toMatchObject(
      { runId: 'run-1', callId: 'ask-model' }
    );
  });

  it('projects call approval state into call.updated so the session UI can decide it', async () => {
    // D1 drill gap: the durable approvals port existed but no surface carried
    // the pending state to a human. The projection is the carrier — the
    // payload (not the detail JSON) holds the digest the decision must echo.
    const h = harness();
    const sessionId = await startSession(h);
    const digest = 'a'.repeat(64);
    const pendingCall = {
      id: 'call-approval-1',
      runId: 'run-1',
      taskId: 'task-1',
      kind: 'tool' as const,
      status: 'intended' as const,
      capabilityId: 'session.question',
      capabilityVersion: '1.0.0',
      input: {},
      idempotencyKey: 'idem-approval-1',
      generation: 1,
      attemptCount: 0,
      sideEffect: 'idempotent' as const,
      deadlineAt: null,
      result: null,
      error: null,
      createdAt: new Date('2026-10-01T00:00:00Z'),
      updatedAt: new Date('2026-10-01T00:00:01Z'),
      approval: {
        requestDigest: digest,
        status: 'pending' as const,
        requestedAt: '2026-10-01T00:00:01Z',
        decidedAt: null,
        decidedBy: null
      }
    };
    h.facts.set('run-1', {
      runId: 'run-1',
      status: 'running',
      executionKind: 'legacy',
      runRole: 'root',
      sourceInputSeq: 1,
      output: null,
      failure: null,
      calls: [pendingCall]
    });
    await h.scheduler.pump();
    await h.scheduler.pump();
    const pending = (
      await h.store.listEvents({ tenantId: TENANT }, sessionId, { afterSeq: 0 })
    ).events.filter((event) => event.type === 'call.updated');
    expect(pending).toHaveLength(1);
    expect(pending[0]?.payload).toMatchObject({
      callId: 'call-approval-1',
      approval: { status: 'pending', requestDigest: digest }
    });
    // decideApproval bumps updated_at, so the same call re-emits with a fresh
    // eventId carrying the decided approval — the pending affordance clears.
    h.facts.set('run-1', {
      ...h.facts.get('run-1')!,
      calls: [
        {
          ...pendingCall,
          status: 'dispatched' as const,
          updatedAt: new Date('2026-10-01T00:00:05Z'),
          approval: {
            requestDigest: digest,
            status: 'approved' as const,
            requestedAt: '2026-10-01T00:00:01Z',
            decidedAt: '2026-10-01T00:00:05Z',
            decidedBy: 'u1'
          }
        }
      ]
    });
    await h.scheduler.pump();
    const events = (
      await h.store.listEvents({ tenantId: TENANT }, sessionId, { afterSeq: 0 })
    ).events.filter((event) => event.type === 'call.updated');
    expect(events).toHaveLength(2);
    expect(events[1]?.payload).toMatchObject({
      approval: { status: 'approved', decidedBy: 'u1' }
    });
  });

  it('projects model receipt references without copying cumulative transcripts into the timeline', async () => {
    const h = harness();
    const sessionId = await startSession(h);
    const call: NonNullable<RunFacts['calls']>[number] = {
      id: 'model-long',
      runId: 'run-1',
      taskId: 'task-1',
      kind: 'model',
      status: 'succeeded',
      capabilityId: 'model.generate',
      capabilityVersion: '1',
      input: { messages: [{ role: 'user', content: 'old-document-body'.repeat(10000) }] },
      result: {
        content: 'Saved the document.',
        reasoning: 'Checked the receipt.',
        toolCalls: [],
        usage: { totalTokens: 5 }
      },
      error: null,
      idempotencyKey: 'model-long',
      generation: 1,
      attemptCount: 1,
      sideEffect: 'none',
      deadlineAt: null,
      createdAt: new Date('2026-10-01T00:00:00Z'),
      updatedAt: new Date('2026-10-01T00:00:01Z')
    };
    h.facts.set('run-1', {
      runId: 'run-1',
      status: 'running',
      executionKind: 'legacy',
      runRole: 'root',
      output: null,
      failure: null,
      modelName: 'DeepSeek-V3',
      calls: [call]
    });
    await h.scheduler.pump();
    const events = (await h.store.listEvents({ tenantId: TENANT }, sessionId, { afterSeq: -1 }))
      .events;
    const projected = events.find((event) => event.type === 'call.updated')!;
    const detail = JSON.parse((projected.payload as { detail: string }).detail);
    expect(projected.payload).toMatchObject({ modelName: 'DeepSeek-V3' });
    expect(detail).toMatchObject({
      parameters: null,
      output: null,
      inputRef: 'call:model-long:input',
      outputRef: 'call:model-long:result',
      usage: { totalTokens: 5 }
    });
    expect(JSON.stringify(projected.payload).length).toBeLessThan(1500);
    expect(events.some((event) => event.type === 'agent.message.committed')).toBe(true);
    // The model request and receipt remain intact in the authoritative run facts.
    expect(call.input.messages).toEqual([
      { role: 'user', content: 'old-document-body'.repeat(10000) }
    ]);
    expect(call.result?.content).toBe('Saved the document.');
  });

  it('keeps native model receipts in the ledger while projecting compact references and reply blocks', async () => {
    const h = harness();
    const sessionId = await startSession(h);
    h.facts.set('run-1', {
      runId: 'run-1',
      status: 'running',
      executionKind: 'harness',
      runRole: 'root',
      output: null,
      failure: null,
      modelName: 'DeepSeek-V3',
      nativeCalls: [
        {
          runId: 'run-1',
          callId: 'native-model',
          attemptId: 'attempt-model',
          providerOrTool: 'provider',
          kind: 'model',
          intentRecordedAt: '2026-10-01T00:00:00Z',
          receiptRecordedAt: '2026-10-01T00:00:01Z',
          dispatchState: 'completed',
          receipt: {
            outcome: 'succeeded',
            result: { content: 'large model output'.repeat(10000) },
            blocks: [{ type: 'text', text: 'Actual reply.' }],
            usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 }
          }
        }
      ]
    });
    await h.scheduler.pump();
    const events = (await h.store.listEvents({ tenantId: TENANT }, sessionId, { afterSeq: -1 }))
      .events;
    const projected = events.find((event) => event.type === 'call.updated')!;
    expect(projected.payload).toMatchObject({ modelName: 'DeepSeek-V3' });
    expect(JSON.parse((projected.payload as { detail: string }).detail)).toMatchObject({
      parameters: null,
      output: null,
      inputRef: 'call:native-model:input',
      outputRef: 'call:native-model:result',
      usage: { totalTokens: 5 }
    });
    expect(JSON.stringify(projected.payload).length).toBeLessThan(1500);
    expect(events.some((event) => event.type === 'agent.message.committed')).toBe(true);
  });

  it('projects a terminal mainline: run.settled event + full evidence chain, idempotently', async () => {
    const h = harness();
    const sessionId = await startSession(h);
    h.facts.set('run-1', {
      runId: 'run-1',
      status: 'succeeded',
      executionKind: 'legacy',
      runRole: 'root',
      output: 'done',
      failure: null
    });
    const pass = await h.scheduler.pump();
    expect(pass.projected).toBe(1);
    const events = await h.store.listEvents({ tenantId: TENANT }, sessionId, { afterSeq: -1 });
    expect(events.events.map((e) => e.type)).toContain('run.settled');
    const inputs = await h.admission.listInputs({ tenantId: TENANT }, sessionId);
    expect(inputs.find((i) => i.inputSeq === 1)?.status).toBe('processed');
    // Replay: nothing new projects (R02 — late evidence archives, no overwrite).
    const again = await h.scheduler.pump();
    expect(again.projected).toBe(0);
  });

  it.each([false, true])(
    'starts title generation once when the mainline has moved: %s',
    async (moved) => {
      const afterTurn = vi.fn();
      const h = harness(true, { afterTurn });
      const sessionId = await startSession(h);
      const run: RunFacts = {
        runId: 'run-1',
        status: 'failed',
        executionKind: 'harness',
        runRole: 'root',
        output: null,
        sourceInputSeq: 1,
        principalUserId: 'u1',
        modelIdentifier: 'model-a',
        failure: { code: 'model_unavailable', message: 'model provider stream ended early' }
      };
      h.facts.set('run-1', run);
      if (moved) await h.store.setMainRun({ tenantId: TENANT }, sessionId, 'new-mainline');
      await h.scheduler.pump();
      await h.scheduler.pump();
      expect(afterTurn).toHaveBeenCalledTimes(1);
      expect(afterTurn).toHaveBeenCalledWith({ tenantId: TENANT }, sessionId, run);
    }
  );

  it('records mainline plugin adoption facts from the run binding, idempotently (G3)', async () => {
    const h = harness();
    const sessionId = await startSession(h);
    const cordis = { sourceNamespace: 'bundled', packageKey: 'klein' };
    const operations = ['klein.inspect', 'klein.compile'];
    const selection = { cordis, operations };
    const component = {
      installationId: 'inst-2',
      packageId: 'pkg-2',
      packageKey: '@keeco/plugins/klein',
      controlVersion: 4,
      packageDigest: 'b'.repeat(64),
      componentId: 'mcp',
      resourceId: 'resource-2'
    };
    h.facts.set('run-1', {
      runId: 'run-1',
      status: 'running',
      executionKind: 'harness',
      runRole: 'root',
      sourceInputSeq: 1,
      output: null,
      failure: null,
      pluginComposition: [
        {
          selection,
          entry: { id: 'klein', name: 'klein' },
          version: 'v2',
          provide: [],
          inject: [],
          sessionPluginProduct: { ...cordis, name: 'Klein' }
        }
      ],
      tools: [
        ...operations.map((capability) => ({
          capability,
          capabilityVersion: '1',
          plugin: null,
          operations: [],
          sessionPlugin: selection,
          cordis: { ...cordis, version: 'v2', selectionOperations: operations },
          component
        })),
        // Built-in trusted capability: not a plugin adoption.
        {
          capability: 'files.scan',
          capabilityVersion: '1',
          plugin: null,
          operations: [],
          component: { ...component, installationId: 'ambient' }
        },
        {
          capability: 'text.transform',
          capabilityVersion: '2',
          plugin: {
            installationId: 'inst-1',
            installationControlVersion: 3,
            packageKey: 'text-tools',
            packageVersion: '1.2.0',
            packageDigest: 'd'.repeat(64)
          },
          operations: ['uppercase']
        }
      ]
    });
    await h.scheduler.pump();
    await h.scheduler.pump();
    const events = (
      await h.store.listEvents({ tenantId: TENANT }, sessionId, { afterSeq: -1 })
    ).events.filter((event) => event.type === 'plugin.applied');
    // One fact per bound installation; built-ins write nothing; replays dedup.
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      itemId: 'plugin:run-1:inst-2:4:bound',
      payload: { title: '载入插件 Klein', status: 'succeeded' }
    });
    expect(JSON.parse((events[0]!.payload as { detail: string }).detail)).toMatchObject({
      pluginId: '@keeco/plugins/klein',
      operations,
      packageVersion: 'v2'
    });
    expect(events[1]).toMatchObject({
      itemId: 'plugin:run-1:inst-1:3:bound',
      payload: {
        title: '载入插件 text-tools',
        status: 'succeeded',
        sourceInputSeq: 1
      }
    });
    expect(JSON.parse((events[1]!.payload as { detail: string }).detail)).toMatchObject({
      pluginId: 'text-tools',
      installationId: 'inst-1',
      controlVersion: 3,
      operations: ['uppercase'],
      adoption: 'execution_binding'
    });
  });

  it.each(['new', 'queued'] as const)(
    'queues unused %s steer inputs whose target settled (S06 convergence)',
    async (origin) => {
      const h = harness();
      const sessionId = await startSession(h);
      const credential = await h.service.createDraft(TENANT, actor);
      const steer = await h.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
        submissionToken: credential.submissionToken,
        text: 'go left',
        sessionId,
        kind: origin === 'queued' ? 'queue' : 'steer',
        targetRunId: 'run-1'
      });
      expect(steer.ok && steer.disposition).toBe(origin === 'queued' ? 'queued' : 'steer_pending');
      if (origin === 'queued' && steer.ok) {
        const revision = (await h.store.getSession({ tenantId: TENANT }, sessionId))!
          .controlRevision;
        expect(
          await h.service.control({ tenantId: TENANT }, actor, sessionId, {
            controlToken: 'append-before-settlement',
            action: 'steer_queued',
            inputId: steer.inputId,
            targetRunId: 'run-1',
            expectedControlRevision: revision
          })
        ).toMatchObject({ ok: true, outcome: 'steered' });
      }
      h.facts.set('run-1', {
        runId: 'run-1',
        status: 'failed',
        executionKind: 'legacy',
        runRole: 'root',
        output: null,
        failure: { code: 'model_error', message: 'boom' }
      });
      await h.scheduler.pump();
      const inputs = await h.admission.listInputs({ tenantId: TENANT }, sessionId);
      if (!steer.ok) throw new Error(steer.code);
      const steerInput = inputs.find((i) => i.id === steer.inputId);
      expect(steerInput).toMatchObject({
        kind: 'queue',
        status: 'queued',
        targetRunId: null,
        claim: null,
        blockedReason: 'target_settled_queued'
      });
      const events = await h.store.listEvents({ tenantId: TENANT }, sessionId, { afterSeq: -1 });
      expect(events.events.map((e) => e.type)).toContain('input.queued');
    }
  );

  it.each([false, true])(
    'recovers a committed legacy steer after a lost ACK (mainline moved: %s)',
    async (moved) => {
      const h = harness();
      const sessionId = await startSession(h);
      const credential = await h.service.createDraft(TENANT, actor);
      const steer = await h.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
        submissionToken: credential.submissionToken,
        text: 'go left',
        sessionId,
        kind: 'steer',
        targetRunId: 'run-1'
      });
      if (!steer.ok) throw new Error(steer.code);
      // Driver adoption committed; the process died before markInputEvidence.
      h.facts.set('run-1', {
        runId: 'run-1',
        status: 'succeeded',
        executionKind: 'legacy',
        runRole: 'root',
        output: 'done',
        failure: null,
        adoptedSteerInputIds: [steer.inputId]
      });
      if (moved) await h.store.setMainRun({ tenantId: TENANT }, sessionId, 'new-mainline');
      await h.scheduler.pump();
      await h.scheduler.pump();
      const restored = await h.admission.getInput({ tenantId: TENANT }, sessionId, steer.inputId);
      expect(restored).toMatchObject({ status: 'processed', claim: { adoptedByRun: 'run-1' } });
      const events = await h.store.listEvents({ tenantId: TENANT }, sessionId, { afterSeq: -1 });
      expect(events.events.some((event) => event.type === 'input.rejected')).toBe(false);
    }
  );

  it('delivers steer onto a live bridged run through the port, with evidence', async () => {
    const h = harness();
    const sessionId = await startSession(h);
    h.steerResults.set('run-1', 'delivered');
    const kicksBeforeSteer = h.kicks.count;
    const credential = await h.service.createDraft(TENANT, actor);
    const steer = await h.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
      submissionToken: credential.submissionToken,
      text: 'go left',
      sessionId,
      kind: 'steer',
      targetRunId: 'run-1'
    });
    expect(steer.ok).toBe(true);
    expect(h.kicks.count).toBe(kicksBeforeSteer + 1);
    const pass = await h.scheduler.pump();
    expect(pass.steersDelivered).toBe(1);
    const inputs = await h.admission.listInputs({ tenantId: TENANT }, sessionId);
    const steerInput = inputs.find((i) => i.kind === 'steer');
    expect(steerInput?.status).toBe('runtime_received');
    expect(steerInput?.claim).toMatchObject({ adoptedByRun: 'run-1' });
    const events = await h.store.listEvents({ tenantId: TENANT }, sessionId, { afterSeq: -1 });
    expect(events.events.map((e) => e.type)).toContain('input.delivered');
    // The adopting run settles: the delivered steer completes with it (its
    // evidence converges instead of dangling at runtime_received forever).
    h.facts.set('run-1', {
      runId: 'run-1',
      status: 'succeeded',
      executionKind: 'legacy',
      runRole: 'root',
      output: 'done',
      failure: null
    });
    await h.scheduler.pump();
    const settledInputs = await h.admission.listInputs({ tenantId: TENANT }, sessionId);
    expect(settledInputs.find((i) => i.kind === 'steer')?.status).toBe('processed');
  });

  it.each([false, true])(
    'settles delivered graph supplements using actual model evidence (consumed: %s)',
    async (consumed) => {
      const h = harness();
      const sessionId = await startSession(h);
      h.steerResults.set('run-1', 'delivered');
      const credential = await h.service.createDraft(TENANT, actor);
      const steer = await h.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
        submissionToken: credential.submissionToken,
        text: 'supplement',
        sessionId,
        kind: 'steer',
        targetRunId: 'run-1'
      });
      if (!steer.ok) throw new Error(steer.code);
      await h.scheduler.pump();
      expect(
        await h.admission.getInput({ tenantId: TENANT }, sessionId, steer.inputId)
      ).toMatchObject({ status: 'runtime_received' });
      h.facts.set('run-1', {
        runId: 'run-1',
        status: 'canceled',
        executionKind: 'legacy',
        runRole: 'root',
        output: null,
        failure: null,
        adoptedSteerInputIds: consumed ? [steer.inputId] : []
      });
      await h.scheduler.pump();
      await h.scheduler.pump();
      expect(
        await h.admission.getInput({ tenantId: TENANT }, sessionId, steer.inputId)
      ).toMatchObject(
        consumed
          ? { status: 'canceled' }
          : { status: 'queued', blockedReason: 'target_settled_queued' }
      );
    }
  );

  it('resumes the queue once the mainline settles (S03 via the pump)', async () => {
    const h = harness();
    const sessionId = await startSession(h);
    const queuedId = await queueInput(h, sessionId, 'follow-up');
    let queued = await h.admission.getInput({ tenantId: TENANT }, sessionId, queuedId);
    expect(queued?.status).toBe('queued');
    // The registry gates the in-memory live-root check; the facts port feeds
    // projection — both must report run-1 settled (one source in PG).
    h.store.observeRunStatus('run-1', 'succeeded');
    h.facts.set('run-1', {
      runId: 'run-1',
      status: 'succeeded',
      executionKind: 'legacy',
      runRole: 'root',
      output: 'done',
      failure: null
    });
    h.facts.set('run-2', {
      runId: 'run-2',
      status: 'running',
      executionKind: 'legacy',
      runRole: 'continuation',
      output: null,
      failure: null
    });
    const pass = await h.scheduler.pump();
    expect(pass.resumed).toBe(1);
    queued = await h.admission.getInput({ tenantId: TENANT }, sessionId, queuedId);
    expect(queued?.status).toBe('runtime_received');
    const session = await h.store.getSession({ tenantId: TENANT }, sessionId);
    expect(session?.mainRunId).toBe('run-2');
  });

  it('re-queues a crashed scheduled delivery past the grace window (R05)', async () => {
    const h = harness();
    const sessionId = await startSession(h);
    // Settle the mainline FIRST so a direct admission accept (simulating the
    // durable accept that survived a crash before deliver() ran) schedules.
    h.store.observeRunStatus('run-1', 'succeeded');
    h.facts.set('run-1', {
      runId: 'run-1',
      status: 'succeeded',
      executionKind: 'legacy',
      runRole: 'root',
      output: null,
      failure: null
    });
    const credential = await h.service.createDraft(TENANT, actor);
    const accepted = await h.admission.accept({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      actor,
      submissionToken: credential.submissionToken,
      payloadDigest: 'digest-crash',
      sessionId,
      kind: 'advance',
      content: 'lost delivery',
      attachmentVersionIds: [],
      now: new Date(Date.now() - 60_000)
    });
    expect(accepted.outcome).toBe('accepted');
    if (accepted.outcome !== 'accepted') return;
    // The pump re-queues the abandoned scheduled input, then claims it.
    const pass = await h.scheduler.pump();
    expect(pass.resumed).toBe(1);
    const recovered = await h.admission.getInput({ tenantId: TENANT }, sessionId, accepted.inputId);
    expect(recovered?.status).toBe('runtime_received');
  });

  it.each(['previous process', 'current process', 'paused'] as const)(
    'recovers interrupted local admission without waiting or stealing live delivery: %s',
    async (scenario) => {
      const h = harness();
      const restartedAt = new Date();
      const credential = await h.service.createDraft(TENANT, actor);
      const accepted = await h.admission.accept({
        tenantId: TENANT,
        workspaceId: WORKSPACE,
        actor,
        submissionToken: credential.submissionToken,
        payloadDigest: 'restart-recovery',
        kind: 'advance',
        content: 'preserved message',
        attachmentVersionIds: [],
        now: new Date(restartedAt.getTime() + (scenario === 'current process' ? 1 : -1000))
      });
      if (accepted.outcome !== 'accepted') throw new Error('admission failed');
      if (scenario === 'paused') {
        await h.service.control({ tenantId: TENANT }, actor, accepted.sessionId, {
          action: 'stop',
          controlToken: 'pause-before-restart',
          expectedControlRevision: 0
        });
      }
      const advance = new SessionAdvance({
        service: h.service,
        admission: h.admission,
        store: h.store,
        runs: { getRun: async () => null },
        interruptedBefore: restartedAt,
        now: () => new Date(restartedAt.getTime() + 100)
      });
      const scope = { tenantId: TENANT };
      const pass = await advance.advanceSession(scope, accepted.sessionId);
      expect(pass.resumed).toBe(scenario === 'previous process');
      const recovered = await h.admission.getInput(scope, accepted.sessionId, accepted.inputId);
      expect(recovered?.status).toBe(
        scenario === 'previous process'
          ? 'runtime_received'
          : scenario === 'paused'
            ? 'queued'
            : 'accepted'
      );
      expect((await advance.advanceSession(scope, accepted.sessionId)).resumed).toBe(false);
      expect(await h.admission.listInputs(scope, accepted.sessionId)).toHaveLength(1);
    }
  );

  it('isolates per-session failures: one failing session does not block others', async () => {
    const h = harness();
    const good = await startSession(h);
    const broken = await startSession(h);
    // The second session's mainline is run-2; poison its projection output.
    const poisoned = new Map(h.facts);
    poisoned.set('run-2', {
      runId: 'run-2',
      status: 'succeeded',
      executionKind: 'legacy',
      runRole: 'root',
      output: Object.create(null, {
        length: {
          get() {
            throw new Error('poisoned projection');
          }
        }
      }) as unknown as string,
      failure: null
    });
    const advance = new SessionAdvance({
      service: h.service,
      admission: h.admission,
      store: h.store,
      steer: undefined,
      runs: { getRun: async (_t, runId) => poisoned.get(runId) ?? null },
      requeueGraceMs: 0
    });
    const errors: string[] = [];
    const scheduler = new SessionScheduler({
      admission: h.admission,
      advance,
      onError: (sessionId) => errors.push(sessionId)
    });
    const pass = await scheduler.pump();
    expect(pass.scanned).toBeGreaterThanOrEqual(1);
    expect(errors).toEqual([broken]);
    expect(errors).not.toContain(good);
  });
});
