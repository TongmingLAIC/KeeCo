import { expect, it, vi } from 'vitest';
import {
  createMemorySessionCore,
  InMemorySessionStore,
  InMemorySessionAdmission
} from '@keeco/session';
import { SessionService } from '../packages/session/src/service.js';
import { conversationEvent } from '../packages/session/src/conversation-events.js';

it.each([false, true])(
  'retains the delivery exception for the host without leaking it or changing recovery (sink throws: %s)',
  async (sinkThrows) => {
    const core = createMemorySessionCore();
    const store = new InMemorySessionStore(core);
    const admission = new InMemorySessionAdmission(core);
    const failure = new Error('private transport diagnostic');
    const observe = vi.fn(() => {
      if (sinkThrows) throw new Error('sink unavailable');
    });
    const service = new SessionService({
      store,
      admission,
      onDeliveryError: observe,
      execution: {
        preflight: async () => ({ ok: true }),
        submitRun: async () => {
          throw failure;
        },
        cancelRun: async () => true
      }
    });
    const actor = { type: 'human' as const, id: 'owner' };
    const scope = { tenantId: 'tenant', workspaceId: 'workspace' };
    const draft = await service.createDraft(scope.tenantId, actor);
    const result = await service.submit(scope, actor, {
      submissionToken: draft.submissionToken,
      kind: 'advance',
      text: 'retain my input'
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected accepted input');
    expect(observe).toHaveBeenCalledWith(failure, {
      tenantId: scope.tenantId,
      sessionId: result.sessionId,
      inputId: result.inputId
    });
    expect(await admission.getInput(scope, result.sessionId, result.inputId)).toMatchObject({
      status: 'queued',
      content: 'retain my input',
      blockedReason: 'delivery_attempt_1:delivery_unavailable'
    });
    expect(
      JSON.stringify((await store.listEvents(scope, result.sessionId, {})).events)
    ).not.toContain(failure.message);
  }
);

it('reconciles a recovered mainline delivery and projects its applied model route exactly once', async () => {
  const { SessionRunProjection, SessionItemProjection } = await import('@keeco/session');
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  let now = new Date('2026-11-13T00:00:00Z');
  const acceptedAt = now.toISOString();
  const modelRoute = { defaultModel: 'Default', selectedModel: 'Candidate', reason: 'priority' };
  let unavailable = true;
  const service = new SessionService({
    store,
    admission,
    now: () => now,
    execution: {
      preflight: async () => ({ ok: true, modelRoute }),
      submitRun: async () => {
        if (unavailable) throw new Error('transport unavailable');
        return { outcome: 'created', runId: 'recovered-run' };
      },
      cancelRun: async () => true
    }
  });
  const scope = { tenantId: 'tenant', workspaceId: 'workspace' };
  const actor = { type: 'human' as const, id: 'owner' };
  const draft = await service.createDraft(scope.tenantId, actor);
  const result = await service.submit(scope, actor, {
    submissionToken: draft.submissionToken,
    kind: 'advance',
    text: 'recover the original message'
  });
  if (!result.ok) throw new Error('Expected accepted input');
  expect(
    (await store.listEvents(scope, result.sessionId, {})).events.map((event) => event.type)
  ).not.toContain('model.routing.applied');
  unavailable = false;
  now = new Date(now.getTime() + 1000);
  expect(await service.resumeSession(scope, result.sessionId)).toBe(true);
  // A new projector reconstructs the delivery fact solely from the committed
  // input/run binding, including a crash before any start event was written.
  const projection = new SessionRunProjection({ store, admission });
  const facts = { runId: 'recovered-run', runRole: 'root' };
  await projection.projectRunStarted(scope, result.sessionId, facts, now);
  await projection.projectRunStarted(scope, result.sessionId, facts, now);
  await projection.projectRunSettlement(
    scope,
    result.sessionId,
    { ...facts, status: 'succeeded' },
    now
  );
  const events = (await store.listEvents(scope, result.sessionId, {})).events;
  const routes = events.filter((event) => event.type === 'model.routing.applied');
  expect(routes).toHaveLength(1);
  expect(routes[0]).toMatchObject({
    itemId: `model-route:${result.inputId}`,
    payload: { modelRoute, sourceInputSeq: 1, runId: facts.runId, timelineAt: acceptedAt }
  });
  expect(events.filter((event) => event.type === 'input.delivered')).toHaveLength(1);
  expect(events.find((event) => event.type === 'input.delivered')).toMatchObject({
    itemId: `input:${result.inputId}`,
    payload: { inputSeq: 1, runId: facts.runId }
  });
  await new SessionItemProjection({ store }).rebuild(scope, result.sessionId);
  const items = await store.listItems(scope, result.sessionId, {});
  expect(items.filter((item) => item.itemId === routes[0]?.itemId)).toMatchObject([
    { kind: 'notice', payload: { lastEventType: 'model.routing.applied', modelRoute } }
  ]);
  expect(items.find((item) => item.itemId === `input:${result.inputId}`)).toMatchObject({
    kind: 'user_message',
    payload: { excerpt: 'recover the original message', retrying: false, inputSeq: 1 }
  });
});

it('keeps a question continuation internal when its mainline delivery is reconciled', async () => {
  const { SessionRunProjection } = await import('@keeco/session');
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const now = new Date();
  const scope = { tenantId: 'tenant' };
  const sessionId = 'question-session';
  await store.createSession({
    sessionId,
    tenantId: 'tenant',
    workspaceId: 'workspace',
    ownerType: 'human',
    ownerId: 'owner',
    title: 'Question',
    now
  });
  await store.createQuestion(scope, sessionId, {
    questionId: 'question',
    question: '语言？',
    options: [],
    blocking: 'run',
    askedByRun: 'question-run',
    waitingDelegationIds: [],
    now
  });
  expect(
    await store.answerQuestion(
      scope,
      sessionId,
      'question',
      '中文',
      { type: 'human', id: 'owner' },
      now
    )
  ).toBe('answered');
  const actor = {
    type: 'service' as const,
    id: 'delegation',
    authorityCeiling: { continuationRunId: 'question-run', questionResponseMode: 'continue' }
  };
  const draft = await admission.createDraft('tenant', actor.id, 60_000, now);
  const result = await admission.accept({
    sessionId,
    tenantId: 'tenant',
    workspaceId: 'workspace',
    actor,
    submissionToken: draft.submissionToken,
    payloadDigest: 'question-answer-digest',
    kind: 'advance',
    content: { questionId: 'question', text: '中文' },
    now
  });
  if (result.outcome !== 'accepted') throw new Error('Expected accepted answer');
  await admission.markInputEvidence(
    scope,
    result.sessionId,
    result.inputId,
    'runtime_received',
    { claim: { claimedByRun: 'answer-run' } },
    now
  );
  await new SessionRunProjection({ store, admission }).projectRunStarted(
    scope,
    result.sessionId,
    { runId: 'answer-run', runRole: 'continuation' },
    now
  );
  const event = (await store.listEvents(scope, result.sessionId, {})).events.find(
    (event) => event.type === 'input.delivered'
  );
  expect(event).toBeDefined();
  expect(conversationEvent(event!)).toMatchObject({
    process: {
      role: 'control',
      visibility: 'trajectory',
      inputSeq: 1,
      continuationRunId: 'question-run'
    }
  });
});

it('does not mistake a previous mainline scheduling hint for delivery of the retrying input', async () => {
  const { SessionRunProjection } = await import('@keeco/session');
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  let now = new Date('2026-11-13T00:00:00Z');
  let unavailable = false;
  const service = new SessionService({
    store,
    admission,
    now: () => now,
    execution: {
      preflight: async () => ({ ok: true }),
      submitRun: async () => {
        if (unavailable) throw new Error('transport unavailable');
        return { outcome: 'created', runId: 'previous-run' };
      },
      cancelRun: async () => true
    }
  });
  const scope = { tenantId: 'tenant', workspaceId: 'workspace' };
  const actor = { type: 'human' as const, id: 'owner' };
  const firstDraft = await service.createDraft(scope.tenantId, actor);
  const first = await service.submit(scope, actor, {
    submissionToken: firstDraft.submissionToken,
    kind: 'advance',
    text: 'first'
  });
  if (!first.ok) throw new Error('Expected accepted input');
  core.runs.observe('previous-run', 'failed');
  await new SessionRunProjection({ store, admission }).projectRunSettlement(
    scope,
    first.sessionId,
    { runId: 'previous-run', runRole: 'root', status: 'failed' },
    now
  );
  unavailable = true;
  const draft = await service.createDraft(scope.tenantId, actor);
  const second = await service.submit(scope, actor, {
    sessionId: first.sessionId,
    submissionToken: draft.submissionToken,
    kind: 'advance',
    text: 'continue after restart'
  });
  if (!second.ok) throw new Error('Expected accepted recovery input');
  now = new Date(now.getTime() + 1000);
  expect(await service.resumeSession(scope, second.sessionId)).toBe(true);
  expect(await admission.getInput(scope, second.sessionId, second.inputId)).toMatchObject({
    status: 'queued',
    blockedReason: 'delivery_attempt_2:delivery_unavailable',
    claim: null
  });
});
