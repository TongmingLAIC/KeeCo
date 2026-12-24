import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  AgentRunService,
  InMemoryRunStore,
  buildExecutionBinding,
  type RunRecord,
  type ExecutionPrincipal
} from '@keeco/agent-runtime';
import { BoundSessionEntry, createAgentRunSessionExecutionPort } from '@keeco/execution-plane';
import {
  createMemorySessionCore,
  InMemorySessionStore,
  InMemorySessionAdmission,
  SessionService,
  type SessionInputRecord
} from '@keeco/session';

function fixture() {
  const principal: ExecutionPrincipal = {
    tenantId: newEntityId(),
    workspaceId: 'isolated',
    subject: { kind: 'user', id: newEntityId() },
    source: 'trusted-local',
    delegatedBy: null,
    localOwnerAuthentication: {
      kind: 'local-owner',
      ownerId: newEntityId(),
      deviceId: newEntityId(),
      proof: { kind: 'loopback', channel: 'loopback', verifiedAt: new Date().toISOString() }
    }
  };
  const binding = buildExecutionBinding({
    principal,
    agent: null,
    model: null,
    tools: [],
    skills: [],
    budget: { maxCalls: 5, maxAttemptsPerCall: 1, runDeadlineMs: 60000 },
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
    compilerVersion: 'execution-binding-compiler/v1'
  });
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core),
    admission = new InMemorySessionAdmission(core),
    ledger = new InMemoryRunStore();
  let observed: ExecutionPrincipal | null | undefined;
  const runs = new AgentRunService({
    store: ledger,
    targets: [],
    authority: 'isolated',
    scope: principal,
    workerId: 'isolated',
    resolver: {
      async resolveForSubmission(input) {
        observed = input.principal;
        return { ok: true, binding };
      }
    }
  });
  const execution = createAgentRunSessionExecutionPort({
    recordedResults: recordedResultFacts,
    runs,
    runStore: ledger,
    workspaceId: principal.workspaceId,
    nativeTools: [],
    session: { store, admission }
  });
  const sessions = new SessionService({ store, admission, execution });
  const entry = new BoundSessionEntry({ sessions, store, admission, ledger, questions: store });
  return { entry, principal, binding, admission, store, ledger, observed: () => observed };
}

it('preserves owner evidence through the actual execution-entry and shared session admission', async () => {
  const { entry, principal, binding, admission, observed } = fixture();
  const idempotencyKey = 'isolated-entry-owner';
  await expect(
    entry.submit({
      sourceId: newEntityId(),
      binding,
      submission: { idempotencyKey, prompt: 'Isolated authority propagation', tools: [] }
    })
  ).rejects.toThrow('session_entry_pending');
  expect(observed()).toEqual(principal);
  const receipt = await admission.getSubmission(
    principal.tenantId,
    'execution-entry',
    idempotencyKey
  );
  expect(receipt?.status).toBe('accepted');
  if (!receipt?.sessionId || !receipt.inputId) throw new Error('Missing durable entry input');
  const saved = await admission.getInput(principal, receipt.sessionId, receipt.inputId);
  expect(saved?.authorityCeiling).toMatchObject({
    localOwnerAuthentication: principal.localOwnerAuthentication
  });
});

it('counts receipts only from the scheduled entry and its admitted continuations', async () => {
  const { entry, principal, ledger, admission } = fixture();
  const sessionId = await entry.open({
    ...principal,
    ownerUserId: principal.subject.id,
    sourceId: newEntityId(),
    title: 'Scheduled task'
  });
  const makeRun = (id: string) =>
    ({
      id,
      tenantId: principal.tenantId,
      idempotencyKey: `session-input:${id}-input`,
      status: 'succeeded',
      input: { sessionContext: { sessionId } }
    }) as RunRecord;
  const root = makeRun('scheduled'),
    manual = makeRun('manual'),
    answer = makeRun('answer'),
    next = makeRun('next');
  const runs = [root, manual, answer, next];
  vi.spyOn(ledger, 'getRun').mockImplementation(
    async (id) => runs.find((r) => r.id === id) ?? null
  );
  const receipts = new Set([manual.id]);
  const results = vi.fn(async (id: string) =>
    receipts.has(id)
      ? [{ tool: 'report.save', callId: 'call', arguments: {}, value: {}, recordedAt: new Date() }]
      : []
  );
  Object.assign(ledger, { listNativeToolResults: results });
  const input = (run: RunRecord, inputSeq: number, parent?: RunRecord) =>
    ({
      id: run.id + '-input',
      inputSeq,
      sessionId,
      tenantId: principal.tenantId,
      actorType: parent ? 'service' : 'human',
      actorId: parent ? 'delegation' : principal.subject.id,
      authorityCeiling: parent ? { continuationRunId: parent.id } : null,
      status: 'processed',
      claim: { claimedByRun: run.id }
    }) as SessionInputRecord;
  const inputs = [input(root, 1), input(manual, 2), input(answer, 3, root), input(next, 4, answer)];
  vi.spyOn(admission, 'listInputs').mockResolvedValue(inputs);
  const required = [['report.save']];
  await expect(entry.outcome(root, required)).resolves.toEqual({
    status: 'failed',
    reason: 'automation_resource_not_executed'
  });
  expect(results.mock.calls.map(([id]) => id)).toEqual([root.id, answer.id, next.id]);
  receipts.add(next.id);
  // An unrelated user turn still waiting to execute cannot hold the occurrence open.
  inputs.push({ ...input(manual, 5), id: 'new-turn', status: 'queued', claim: null });
  await expect(entry.outcome(root, required)).resolves.toEqual({ status: 'succeeded' });
  inputs[3] = { ...inputs[3]!, status: 'queued', claim: null };
  await expect(entry.outcome(root, required)).resolves.toEqual({ status: 'running' });
});

it('waits for a delegated question and its continuation even when the scheduled run has succeeded', async () => {
  const { entry, principal, store, admission, ledger } = fixture();
  const actor = { type: 'human' as const, id: principal.subject.id };
  const sessionId = await entry.open({
    ...principal,
    ownerUserId: actor.id,
    sourceId: newEntityId(),
    title: 'Delegated question'
  });
  const root = {
    id: newEntityId(),
    tenantId: principal.tenantId,
    status: 'succeeded',
    input: { sessionContext: { sessionId } }
  } as RunRecord;
  const now = new Date();
  const delegate = async (parentRunId: string, depth: number) => {
    const delegationId = newEntityId(),
      childRunId = newEntityId();
    await store.createDelegation(principal, sessionId, {
      delegationId,
      parentRunId,
      depth,
      kind: 'task',
      taskPrompt: 'Review',
      context: { taskPrompt: 'Review', inputs: {} },
      resultSchema: { type: 'string' },
      createdByType: 'agent',
      createdById: actor.id,
      resourceKeys: [],
      waitFor: [],
      recoveryCapability: null,
      authorityCeiling: null,
      now
    });
    await store.attachChildRun(principal, sessionId, delegationId, childRunId, now);
    return childRunId;
  };
  const ask = async (askedByRun: string) => {
    const questionId = newEntityId();
    await store.createQuestion(principal, sessionId, {
      questionId,
      askedByRun,
      question: 'Continue?',
      options: null,
      blocking: 'run',
      waitingDelegationIds: [],
      now
    });
    return questionId;
  };
  await ask(await delegate(newEntityId(), 1)); // A separate turn in the same session.
  await expect(entry.outcome(root)).resolves.toEqual({ status: 'succeeded' });
  const child = await delegate(root.id, 1);
  const grandchild = await delegate(child, 2);
  const question = await ask(grandchild);
  await expect(entry.outcome(root)).resolves.toEqual({ status: 'running' });
  expect(
    await store.answerQuestion(principal, sessionId, question, 'Continue', actor, now, true)
  ).toBe('answered');
  await expect(entry.outcome(root)).resolves.toEqual({ status: 'running' });
  const inputId = newEntityId();
  await store.setFollowUpInput(principal, sessionId, question, inputId);
  await store.markQuestionEffects(principal, sessionId, question, true, null);
  const input = {
    id: inputId,
    status: 'queued',
    inputSeq: 3,
    claim: null,
    authorityCeiling: { continuationRunId: grandchild }
  } as SessionInputRecord;
  const inputs = vi.spyOn(admission, 'listInputs').mockResolvedValue([input]);
  await expect(entry.outcome(root)).resolves.toEqual({ status: 'running' });
  const resumed = { ...root, id: newEntityId() };
  inputs.mockResolvedValue([
    { ...input, status: 'processed', claim: { claimedByRun: resumed.id } }
  ]);
  vi.spyOn(ledger, 'getRun').mockResolvedValue(resumed);
  await expect(entry.outcome(root)).resolves.toEqual({ status: 'succeeded' });
});

const LONE_SURROGATE = /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;

it('stores scheduled titles without splitting a surrogate pair at the limit', async () => {
  const { entry, principal, store } = fixture();
  const prefix = '进度'.repeat(59) + 'x';
  const sessionId = await entry.open({
    ...principal,
    ownerUserId: principal.subject.id,
    sourceId: newEntityId(),
    title: `${prefix}🚀定时巡检`
  });
  const session = await store.getSession({ tenantId: principal.tenantId }, sessionId);
  expect(session?.title).toBe(prefix);
  expect(LONE_SURROGATE.test(session?.title ?? '')).toBe(false);
});
