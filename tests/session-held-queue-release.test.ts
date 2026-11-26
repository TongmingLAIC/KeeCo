/**
 * A held queue releases the message the user sent now and the whole task it
 * starts: its delegations, the child Runs under them, its questions and the
 * answer that continues it. Every other task of the Session waits for an
 * explicit continue. The Run store reads the same lineage before it admits or
 * revalidates a Run (tests/session-queue-run-admission.*.test.ts).
 */
import { describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { releasedFromHeldQueue, type ReleasedRun } from '@keeco/execution-plane';
import {
  InMemorySessionAdmission,
  InMemorySessionStore,
  SessionDelegation,
  SessionService,
  createMemorySessionCore,
  type SessionActorRef,
  type SessionExecutionPort
} from '@keeco/session';

const TENANT = 'tenant-a';
const WORKSPACE = 'ws-1';
const scope = { tenantId: TENANT };
/** Delegations and answers name the workspace, as their HTTP routes do. */
const delegationScope = { ...scope, workspaceId: WORKSPACE };
const actor: SessionActorRef = {
  type: 'human',
  id: 'u1',
  authorityCeiling: { tenantId: TENANT, workspaceId: WORKSPACE }
};
const RESULT_SCHEMA = { type: 'string' as const };

/** Scripted execution owner. Each Run keeps the lineage the real port seals. */
class ScriptedPort implements SessionExecutionPort {
  readonly submitted: Parameters<SessionExecutionPort['submitRun']>[0][] = [];
  private readonly runs = new Map<
    string,
    { run: ReleasedRun; inputId: string; principalId: string }
  >();
  private seq = 0;

  constructor(
    private readonly core: ReturnType<typeof createMemorySessionCore>,
    private readonly store: InMemorySessionStore,
    private readonly admission: InMemorySessionAdmission
  ) {}

  async preflight() {
    return { ok: true as const };
  }

  async submitRun(input: Parameters<SessionExecutionPort['submitRun']>[0]) {
    this.submitted.push(input);
    if (input.kind === 'steer')
      return { outcome: 'deferred' as const, reason: 'steer_run_input_adoption_pending' };
    const runId = `run-${++this.seq}`;
    this.runs.set(runId, {
      run: {
        tenantId: TENANT,
        idempotencyKey: input.idempotencyKey,
        parentRunId: input.parentRunId ?? null,
        input: {
          sessionContext: {
            sessionId: input.sessionId,
            parentRunId: input.parentRunId ?? null
          }
        }
      },
      inputId: input.inputId,
      principalId: input.actor.id
    });
    this.store.observeRunStatus(runId, 'pending');
    return { outcome: 'created' as const, runId };
  }

  async cancelRun(_tenantId: string, runId: string) {
    this.store.observeRunStatus(runId, 'canceled');
    return true;
  }

  async runStatus(_tenantId: string, runId: string) {
    const row = this.runs.get(runId);
    if (!row) return null;
    const sessionId = row.run.input.sessionContext!.sessionId!;
    const input = await this.admission.getInput(scope, sessionId, row.inputId);
    return {
      status: this.core.runs.statusOf(runId) ?? 'pending',
      sessionId,
      sourceInputSeq: input?.inputSeq ?? 1,
      principalId: row.principalId
    };
  }

  releasedFromHeldQueue(tenantId: string, sessionId: string, runId: string) {
    return releasedFromHeldQueue(
      {
        getRun: async (id) => this.runs.get(id)?.run ?? null,
        getSession: (at, id) => this.store.getSession(at, id),
        getInput: (at, id, inputId) => this.admission.getInput(at, id, inputId)
      },
      tenantId,
      sessionId,
      runId
    );
  }

  /** The mainline Run claimed from this message. */
  runOf(inputId: string): string {
    const runId = this.submitted.find(
      (input) => input.inputId === inputId && !input.parentRunId
    )?.idempotencyKey;
    if (!runId) throw new Error(`no run for ${inputId}`);
    for (const [id, row] of this.runs) if (row.run.idempotencyKey === runId) return id;
    throw new Error(`no run for ${runId}`);
  }
}

function harness(now = () => new Date()) {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const port = new ScriptedPort(core, store, admission);
  let kicks = 0;
  const service = new SessionService({
    store,
    admission,
    execution: port,
    now,
    kick: () => {
      kicks += 1;
    }
  });
  const delegations = new SessionDelegation({
    store,
    delegations: store,
    sessions: service,
    execution: port,
    admission,
    now
  });
  return { store, admission, port, service, delegations, kicks: () => kicks };
}

type Harness = ReturnType<typeof harness>;

async function send(
  h: Harness,
  text: string,
  body: { sessionId?: string; kind?: 'advance' | 'queue' } = {}
) {
  const credential = await h.service.createDraft(TENANT, actor);
  const sent = await h.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
    submissionToken: credential.submissionToken,
    sessionId: body.sessionId,
    kind: body.kind ?? 'advance',
    text
  });
  if (!sent.ok) throw new Error(sent.message);
  return sent;
}

async function control(
  h: Harness,
  sessionId: string,
  body: { action: 'stop' | 'continue' | 'send_queued'; inputId?: string }
) {
  const result = await h.service.control(scope, actor, sessionId, {
    controlToken: newEntityId(),
    ...body,
    expectedControlRevision: (await h.store.getSession(scope, sessionId))!.controlRevision
  });
  if (!result.ok) throw new Error(result.message);
  return result;
}

/** Stop a Session, then send one of its waiting messages now. */
async function heldQueue(h: Harness) {
  const first = await send(h, 'earlier task');
  const sessionId = first.sessionId;
  const waiting = await send(h, 'still waiting', { sessionId, kind: 'queue' });
  const sentNow = await send(h, 'send now', { sessionId, kind: 'queue' });
  await control(h, sessionId, { action: 'stop' });
  await control(h, sessionId, { action: 'send_queued', inputId: sentNow.inputId });
  expect(await h.service.resumeSession(scope, sessionId)).toBe(true);
  const task = h.port.runOf(sentNow.inputId);
  // A worker picked the released task up.
  h.store.observeRunStatus(task, 'running');
  return { sessionId, waiting, sentNow, earlier: h.port.runOf(first.inputId), task };
}

describe('a held queue releases the whole task the user sent now', () => {
  it.each(['release', 'shared-link'] as const)(
    'recovers an answer interrupted at %s without duplicating or stranding its continuation',
    async (interruption) => {
      let time = Date.now();
      const h = harness(() => new Date(time));
      const { sessionId, task } = await heldQueue(h);
      const questionIds = interruption === 'shared-link' ? ['q-one', 'q-two'] : ['q-one'];
      for (const questionId of questionIds)
        await h.delegations.ask(scope, actor, sessionId, {
          questionId,
          question: questionId,
          askedByRun: task,
          blocking: 'run'
        });
      h.store.observeRunStatus(task, 'succeeded');
      if (questionIds.length > 1)
        await h.delegations.answer(delegationScope, actor, sessionId, questionIds[0]!, {
          answer: 'yes'
        });
      const originalLink = h.store.setFollowUpInput.bind(h.store);
      const interrupted =
        interruption === 'release'
          ? vi.spyOn(h.service, 'releaseHeldInput').mockRejectedValueOnce(new Error('interrupted'))
          : vi.spyOn(h.store, 'setFollowUpInput').mockImplementationOnce(async (...args) => {
              await originalLink(...args);
              throw new Error('interrupted');
            });
      await expect(
        h.delegations.answer(delegationScope, actor, sessionId, questionIds.at(-1)!, {
          answer: 'yes'
        })
      ).rejects.toThrow('interrupted');
      interrupted.mockRestore();
      const inputsBefore = await h.admission.listInputs(scope, sessionId);
      time += 31_000;
      expect(await h.delegations.recoverQuestionAnswers(10)).toBeGreaterThan(0);
      const questions = await h.store.listQuestions(scope, sessionId);
      const continuationIds = new Set(questions.map((question) => question.followUpInputId));
      expect(continuationIds.size).toBe(1);
      const [continuationId] = continuationIds;
      expect(continuationId).toEqual(expect.any(String));
      expect(questions.every((question) => !question.answerEffectsPending)).toBe(true);
      expect(await h.admission.listInputs(scope, sessionId)).toHaveLength(inputsBefore.length);
      const continuation = await h.admission.getInput(scope, sessionId, continuationId!);
      expect(continuation).toMatchObject({ status: 'queued', queuePosition: -1 });
      expect(await h.service.resumeSession(scope, sessionId)).toBe(true);
      expect(h.port.submitted.at(-1)?.inputId).toBe(continuationId);
      expect(await h.delegations.recoverQuestionAnswers(10)).toBe(0);
      expect(await h.service.resumeSession(scope, sessionId)).toBe(false);
    }
  );

  it('lets that task delegate and ask, and no other task of the Session', async () => {
    const h = harness();
    const { sessionId, waiting, earlier, task } = await heldQueue(h);
    const delegate = (parentRunId: string) =>
      h.delegations.delegate(delegationScope, actor, sessionId, {
        delegationId: newEntityId(),
        parentRunId,
        taskPrompt: '子任务',
        resultSchema: RESULT_SCHEMA
      });
    // Another task that is live in this Session still waits for the queue.
    h.store.observeRunStatus(earlier, 'running');
    await expect(delegate(earlier)).resolves.toMatchObject({
      outcome: 'refused',
      code: 'session_not_writable'
    });
    await expect(
      h.delegations.ask(scope, actor, sessionId, { question: '继续吗？', askedByRun: earlier })
    ).rejects.toMatchObject({ code: 'question_authorization_required' });

    // The task sent now delegates, and its child delegates in turn.
    const child = await delegate(task);
    // The child Run starts at once: nothing holds a released task's delegation.
    if (child.outcome !== 'created' || !child.childRunId)
      throw new Error(child.outcome === 'created' ? 'child not dispatched' : child.outcome);
    const grandchild = await delegate(child.childRunId);
    if (grandchild.outcome !== 'created') throw new Error(grandchild.outcome);
    expect(grandchild.childRunId).toEqual(expect.any(String));
    expect(h.port.submitted.slice(-2)).toMatchObject([
      { runRole: 'child', parentRunId: task },
      { runRole: 'child', parentRunId: child.childRunId }
    ]);
    // It asks as well.
    await expect(
      h.delegations.ask(scope, actor, sessionId, {
        questionId: 'q-task',
        question: '包含附录吗？',
        options: ['包含', '不包含'],
        askedByRun: task,
        blocking: 'none'
      })
    ).resolves.toMatchObject({ outcome: 'asked', question: { askedByRun: task } });

    // Nothing else left the queue.
    expect((await h.store.getSession(scope, sessionId))?.dispatchPaused).toBe(true);
    expect(await h.admission.getInput(scope, sessionId, waiting.inputId)).toMatchObject({
      status: 'queued',
      queuePosition: null
    });
    expect(await h.service.resumeSession(scope, sessionId)).toBe(false);
  });

  it('releases the answer that continues the task sent now, and no other answer', async () => {
    const h = harness();
    const first = await send(h, 'earlier task');
    const sessionId = first.sessionId;
    const earlier = h.port.runOf(first.inputId);
    h.store.observeRunStatus(earlier, 'running');
    await h.delegations.ask(scope, actor, sessionId, {
      questionId: 'q-earlier',
      question: '更早的任务要继续吗？',
      askedByRun: earlier,
      blocking: 'none'
    });
    const waiting = await send(h, 'still waiting', { sessionId, kind: 'queue' });
    const sentNow = await send(h, 'send now', { sessionId, kind: 'queue' });
    await control(h, sessionId, { action: 'stop' });
    await control(h, sessionId, { action: 'send_queued', inputId: sentNow.inputId });
    expect(await h.service.resumeSession(scope, sessionId)).toBe(true);
    const task = h.port.runOf(sentNow.inputId);
    h.store.observeRunStatus(task, 'running');
    await h.delegations.ask(scope, actor, sessionId, {
      questionId: 'q-task',
      question: '包含附录吗？',
      options: ['包含', '不包含'],
      askedByRun: task,
      blocking: 'run'
    });
    // The task ends at its question; the answer continues it.
    h.store.observeRunStatus(task, 'succeeded');
    const before = (await h.admission.listInputs(scope, sessionId)).length;

    // An answer for a task that was not released is recorded without its
    // continuation, as in every held queue.
    const kicks = h.kicks();
    const dropped = await h.delegations.answer(delegationScope, actor, sessionId, 'q-earlier', {
      answer: '继续'
    });
    expect(dropped).toMatchObject({
      outcome: 'answered',
      followUpInputId: null,
      question: { status: 'answered', answer: '继续', answerEffectsPending: false }
    });
    expect(await h.admission.listInputs(scope, sessionId)).toHaveLength(before);
    // Nothing was offered to the pump.
    expect(h.kicks()).toBe(kicks);

    // The answer for the task sent now leaves the held queue.
    const released = await h.delegations.answer(delegationScope, actor, sessionId, 'q-task', {
      answer: '包含'
    });
    expect(released).toMatchObject({ outcome: 'answered' });
    if (released.outcome !== 'answered') throw new Error(released.outcome);
    const followUpId = released.followUpInputId;
    expect(followUpId).toEqual(expect.any(String));
    const continuation = (await h.admission.getInput(scope, sessionId, followUpId!))!;
    expect(continuation).toMatchObject({ status: 'queued', queuePosition: -1 });
    expect(h.kicks()).toBeGreaterThan(0);
    expect(await h.service.resumeSession(scope, sessionId)).toBe(true);
    expect(h.port.submitted.at(-1)).toMatchObject({
      inputId: continuation.id,
      kind: 'advance',
      runRole: 'continuation'
    });
    // The continuation carries the release: it may delegate too.
    const continued = h.port.runOf(continuation.id);
    h.store.observeRunStatus(continued, 'running');
    await expect(
      h.delegations.delegate(delegationScope, actor, sessionId, {
        delegationId: newEntityId(),
        parentRunId: continued,
        taskPrompt: '子任务',
        resultSchema: RESULT_SCHEMA
      })
    ).resolves.toMatchObject({ outcome: 'created', childRunId: expect.any(String) });

    // The queue is still held for everything else.
    expect((await h.store.getSession(scope, sessionId))?.dispatchPaused).toBe(true);
    expect(await h.admission.getInput(scope, sessionId, waiting.inputId)).toMatchObject({
      status: 'queued'
    });
    expect(await h.service.resumeSession(scope, sessionId)).toBe(false);

    // Continuing the Session later runs what waited, and does not revive the
    // continuation that was dropped.
    h.store.observeRunStatus(continued, 'succeeded');
    await control(h, sessionId, { action: 'continue' });
    expect((await h.store.getSession(scope, sessionId))?.dispatchPaused).toBe(false);
    expect(h.port.submitted.at(-1)?.inputId).toBe(waiting.inputId);
    await h.delegations.recoverQuestionAnswers(10);
    expect((await h.admission.listInputs(scope, sessionId)).slice(before)).toHaveLength(1);
    expect(await h.service.resumeSession(scope, sessionId)).toBe(false);
  });
});
