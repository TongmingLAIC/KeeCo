import { allowedSessionApplication } from './helpers/session-application.js';
/**
 * US03 (docs/runtime/UNIFIED-SESSION-CONTRACTS.md §4): SessionService admission,
 * evidence and control semantics over the in-memory twin. The PG twin is
 * covered by unified-session-admission.pg.test.ts; the same script drives
 * both, so behaviors asserted here must hold identically there.
 *
 * Scenarios mapped: S01 first-accept identity, S02 preflight refusal keeps
 * the draft, S03 queue/claim/continuation, S04/S13 queued inputs keep their
 * original actor, S06 steer targeting, S07 token idempotency, plus T3
 * stop/continue/cancel_queued control convergence.
 *
 * Verified 2026-10-10 (verification round 1, agent-development §11 matrix):
 * passed in full.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import { newEntityId } from '@keeco/ids';
import { registerSessionRoutes } from '../apps/api/src/sessions.js';
import {
  InMemoryRunRegistry,
  InMemorySessionAdmission,
  InMemorySessionStore,
  SessionService,
  SessionGoalContinuation,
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

/** Scripted execution port: records intents, fakes the ledger row. */
class ScriptedPort implements SessionExecutionPort {
  readonly submitted: {
    idempotencyKey: string;
    sessionId: string;
    inputId: string;
    prompt: string;
    kind: string;
    targetRunId?: string;
  }[] = [];
  readonly cancelled: string[] = [];
  refusePreflightTokens = new Set<string>();
  private seq = 0;

  async preflight(input: { idempotencyKey: string; prompt: string; actor: SessionActorRef }) {
    const token = input.idempotencyKey.replace(/^session-preflight:/, '');
    if (this.refusePreflightTokens.has(token))
      return { ok: false as const, reason: 'model_unavailable' };
    return { ok: true as const };
  }

  async submitRun(input: {
    idempotencyKey: string;
    sessionId: string;
    inputId: string;
    prompt: string;
    actor: SessionActorRef;
    targetRunId?: string;
    kind: 'advance' | 'steer' | 'queue' | 'context';
  }) {
    this.submitted.push(input);
    if (input.kind === 'steer') {
      return { outcome: 'deferred' as const, reason: 'steer_run_input_adoption_pending' };
    }
    this.seq += 1;
    return { outcome: 'created' as const, runId: `run-${this.seq}` };
  }

  async cancelRun(tenantId: string, runId: string) {
    void tenantId;
    this.cancelled.push(runId);
    return true;
  }
}

interface Harness {
  service: SessionService;
  store: InMemorySessionStore;
  admission: InMemorySessionAdmission;
  port: ScriptedPort;
}

function harness(): Harness {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const port = new ScriptedPort();
  const service = new SessionService({ store, admission, execution: port });
  return { service, store, admission, port };
}

async function draft(h: Harness): Promise<string> {
  const credential = await h.service.createDraft(TENANT, actor);
  return credential.submissionToken;
}

async function submitText(
  h: Harness,
  token: string,
  body: {
    text: string;
    sessionId?: string;
    kind?: 'advance' | 'queue' | 'context' | 'steer';
    targetRunId?: string;
    expectedControlRevision?: number;
  }
) {
  return h.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
    submissionToken: token,
    text: body.text,
    sessionId: body.sessionId,
    kind: body.kind ?? 'advance',
    targetRunId: body.targetRunId,
    expectedControlRevision: body.expectedControlRevision
  });
}

describe('SessionService admission (US03, in-memory twin)', () => {
  it('keeps an automatic goal wake out of a busy queue while preserving ordinary user input', async () => {
    const h = harness();
    const first = await submitText(h, await draft(h), { text: 'Work in progress' });
    if (!first.ok) throw new Error(first.message);
    const engine = new SessionGoalContinuation({
      store: h.store,
      goals: h.store,
      sessions: h.service
    });
    const goal = await engine.createGoal({ tenantId: TENANT }, first.sessionId, {
      goalId: newEntityId(),
      actor,
      objective: 'Continue',
      stopEpoch: 0,
      nextWake: new Date(0),
      quota: { maxWakes: 1 },
      now: new Date()
    });
    expect(await engine.wakeDue()).toEqual([{ goalId: goal.id, outcome: 'waiting_for_idle' }]);
    expect(await h.admission.listInputs({ tenantId: TENANT }, first.sessionId)).toHaveLength(1);
    expect(h.port.submitted).toHaveLength(1);
    const user = await submitText(h, await draft(h), {
      sessionId: first.sessionId,
      text: 'Also check tests'
    });
    expect(user).toMatchObject({ ok: true, disposition: 'queued' });
  });

  it('S01: first accept creates the session, binds the root run and records evidence', async () => {
    const h = harness();
    const token = await draft(h);
    const result = await submitText(h, token, { text: '整理这份需求' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.disposition).toBe('scheduled');
    expect(result.inputSeq).toBe(1);
    const session = await h.store.getSession({ tenantId: TENANT }, result.sessionId);
    expect(session?.mainRunId).toBe('run-1');
    const input = await h.admission.getInput(
      { tenantId: TENANT },
      result.sessionId,
      result.inputId
    );
    expect(input?.status).toBe('runtime_received');
    expect(input?.claim).toMatchObject({ claimedByRun: 'run-1' });
    const events = await h.store.listEvents({ tenantId: TENANT }, result.sessionId, {
      afterSeq: -1
    });
    expect(events.events.map((e) => e.type)).toContain('input.accepted');
    // Owner membership was created with the session.
    const members = await h.store.listMemberships({ tenantId: TENANT }, result.sessionId);
    expect(members.map((m) => m.principalId)).toContain('u1');
  });

  it('S02: a preflight refusal consumes nothing — the draft stays usable', async () => {
    const h = harness();
    const token = await draft(h);
    h.port.refusePreflightTokens.add(token);
    const refused = await submitText(h, token, { text: 'hi' });
    expect(refused).toMatchObject({ ok: false, code: 'model_admission_refused' });
    expect(await h.admission.draftIsLive(TENANT, 'u1', token, new Date())).toBe(true);
    expect(
      (await h.store.listSessions({ tenantId: TENANT, workspaceId: WORKSPACE }, 'u1')).sessions
    ).toHaveLength(0);
    h.port.refusePreflightTokens.delete(token);
    const accepted = await submitText(h, token, { text: 'hi' });
    expect(accepted.ok).toBe(true);
  });

  it('S03: a live mainline queues the next input; terminal frees the slot via resume', async () => {
    const h = harness();
    const first = await submitText(h, await draft(h), { text: 'start' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const sessionId = first.sessionId;
    const second = await submitText(h, await draft(h), { text: 'follow-up', sessionId });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.disposition).toBe('queued');
    let queued = await h.admission.getInput({ tenantId: TENANT }, sessionId, second.inputId);
    expect(queued?.status).toBe('queued');
    // S04/S13: the queued input keeps its original actor and authority ceiling.
    expect(queued?.actorId).toBe('u1');
    expect(queued?.authorityCeiling).toEqual({ tenantId: TENANT, workspaceId: WORKSPACE });
    // Mainline settles → resume claims the queued input as a continuation.
    h.store.observeRunStatus('run-1', 'succeeded');
    const resumed = await h.service.resumeSession({ tenantId: TENANT }, sessionId);
    expect(resumed).toBe(true);
    queued = await h.admission.getInput({ tenantId: TENANT }, sessionId, second.inputId);
    expect(queued?.status).toBe('runtime_received');
    const session = await h.store.getSession({ tenantId: TENANT }, sessionId);
    expect(session?.mainRunId).toBe('run-2');
    // The continuation holds the live-root slot; a third input queues again.
    const third = await submitText(h, await draft(h), { text: 'again', sessionId });
    expect(third.ok && third.disposition).toBe('queued');
  });

  it('S06: steer targets the exact run — settled targets and stale revisions refuse', async () => {
    const h = harness();
    const first = await submitText(h, await draft(h), { text: 'start' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const sessionId = first.sessionId;
    // Missing target.
    const missing = await submitText(h, await draft(h), {
      text: 'go left',
      sessionId,
      kind: 'steer'
    });
    expect(missing).toMatchObject({ ok: false, code: 'target_settled' });
    // Unknown target run.
    const unknown = await submitText(h, await draft(h), {
      text: 'go left',
      sessionId,
      kind: 'steer',
      targetRunId: 'run-999'
    });
    expect(unknown).toMatchObject({ ok: false, code: 'target_settled' });
    // Stale control revision.
    const stale = await submitText(h, await draft(h), {
      text: 'go left',
      sessionId,
      kind: 'steer',
      targetRunId: 'run-1',
      expectedControlRevision: 99
    });
    expect(stale).toMatchObject({ ok: false, code: 'control_revision_conflict' });
    // Live target: accepted as steer_pending; US04 deferral is honest evidence.
    const live = await submitText(h, await draft(h), {
      text: 'go left',
      sessionId,
      kind: 'steer',
      targetRunId: 'run-1'
    });
    expect(live.ok && live.disposition).toBe('steer_pending');
    const events = await h.store.listEvents({ tenantId: TENANT }, sessionId, { afterSeq: -1 });
    expect(events.events.map((e) => e.type)).toContain('input.delivery_deferred');
    // Terminal target refuses.
    h.store.observeRunStatus('run-1', 'succeeded');
    const settled = await submitText(h, await draft(h), {
      text: 'go left',
      sessionId,
      kind: 'steer',
      targetRunId: 'run-1'
    });
    expect(settled).toMatchObject({ ok: false, code: 'target_settled' });
  });

  it('recovers the receipt when a concurrent send consumes the draft during a status check', async () => {
    const h = harness();
    const token = await draft(h);
    const status = () => h.service.submissionStatus(TENANT, actor.id, token);
    expect(await status()).toEqual({ status: 'pending' });
    const draftIsLive = h.admission.draftIsLive.bind(h.admission);
    h.admission.draftIsLive = async (...args) => {
      h.admission.draftIsLive = draftIsLive;
      await submitText(h, token, { text: '首条消息' });
      return draftIsLive(...args);
    };
    const recovered = await status();
    expect(recovered.status).toBe('accepted');
    expect(recovered).toEqual(await status());
  });

  it('S07: one token replays the exact receipt; divergent payloads conflict', async () => {
    const h = harness();
    const token = await draft(h);
    const first = await submitText(h, token, { text: 'same' });
    expect(first.ok).toBe(true);
    const replay = await submitText(h, token, { text: 'same' });
    expect(replay.ok).toBe(true);
    if (!first.ok || !replay.ok) return;
    expect(replay.inputId).toBe(first.inputId);
    expect(replay.inputSeq).toBe(first.inputSeq);
    const conflict = await submitText(h, token, { text: 'different' });
    expect(conflict).toMatchObject({ ok: false, code: 'submission_conflict' });
    // Unknown tokens never land.
    const unknown = await submitText(h, 'tok-does-not-exist', { text: 'x' });
    expect(unknown).toMatchObject({ ok: false, code: 'draft_expired' });
    // Submission status recovery by token.
    const status = await h.service.submissionStatus(TENANT, 'u1', token);
    expect(status).toMatchObject({ status: 'accepted', sessionId: first.sessionId });
    const missing = await h.service.submissionStatus(TENANT, 'u1', 'tok-none');
    expect(missing).toMatchObject({ status: 'not_found' });

    // Omitted `plugins` and explicit `plugins: []` seal different authorities
    // and must not collide when replaying a submissionToken.
    const omittedToken = await draft(h);
    const omittedFirst = await h.service.submit(
      { tenantId: TENANT, workspaceId: WORKSPACE },
      actor,
      {
        submissionToken: omittedToken,
        sessionId: first.sessionId,
        kind: 'queue',
        text: 'queue turn'
      }
    );
    expect(omittedFirst).toMatchObject({ ok: true, replayed: false });
    const omittedReplay = await h.service.submit(
      { tenantId: TENANT, workspaceId: WORKSPACE },
      actor,
      {
        submissionToken: omittedToken,
        sessionId: first.sessionId,
        kind: 'queue',
        text: 'queue turn'
      }
    );
    expect(omittedReplay).toMatchObject({ ok: true, replayed: true });
    const emptyConflict = await h.service.submit(
      { tenantId: TENANT, workspaceId: WORKSPACE },
      actor,
      {
        submissionToken: omittedToken,
        sessionId: first.sessionId,
        kind: 'queue',
        text: 'queue turn',
        plugins: []
      }
    );
    expect(emptyConflict).toMatchObject({ ok: false, code: 'submission_conflict' });

    const emptyToken = await draft(h);
    const emptyFirst = await h.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
      submissionToken: emptyToken,
      sessionId: first.sessionId,
      kind: 'queue',
      text: 'empty queue turn',
      plugins: []
    });
    expect(emptyFirst).toMatchObject({ ok: true, replayed: false });
    const omittedConflict = await h.service.submit(
      { tenantId: TENANT, workspaceId: WORKSPACE },
      actor,
      {
        submissionToken: emptyToken,
        sessionId: first.sessionId,
        kind: 'queue',
        text: 'empty queue turn'
      }
    );
    expect(omittedConflict).toMatchObject({ ok: false, code: 'submission_conflict' });

    // Legacy accepted receipts (both pre-applications-retirement and PR-#267
    // omitted-applications hashes using `plugins: []`) still replay cleanly.
    const hashFacts = (facts: unknown) =>
      createHash('sha256').update(JSON.stringify(facts), 'utf8').digest('hex');
    for (const applications of [undefined, []] as const) {
      for (const plugins of [undefined, []] as const) {
        const legacyToken = await draft(h);
        const legacyDigest = hashFacts({
          token: legacyToken,
          sessionId: first.sessionId,
          kind: 'queue',
          targetRunId: null,
          expectedControlRevision: null,
          content: 'legacy queue',
          attachmentVersionIds: [],
          applications,
          plugins: [],
          connectors: [],
          skills: [],
          modelId: null,
          agentId: null,
          agents: null,
          knowledgeBaseIds: [],
          resourceReferences: [],
          runtimeMode: null,
          executionOptions: null
        });
        const seeded = await h.admission.accept({
          tenantId: TENANT,
          workspaceId: WORKSPACE,
          actor,
          submissionToken: legacyToken,
          payloadDigest: legacyDigest,
          sessionId: first.sessionId,
          kind: 'queue',
          content: 'legacy queue',
          now: new Date()
        });
        expect(seeded).toMatchObject({ outcome: 'accepted', disposition: 'queued' });
        const replayed = await h.service.submit(
          { tenantId: TENANT, workspaceId: WORKSPACE },
          actor,
          {
            submissionToken: legacyToken,
            sessionId: first.sessionId,
            kind: 'queue',
            text: 'legacy queue',
            ...(plugins === undefined ? {} : { plugins: [...plugins] })
          }
        );
        expect(replayed).toMatchObject({
          ok: true,
          replayed: true,
          inputId: seeded.outcome === 'accepted' ? seeded.inputId : undefined
        });
      }
    }
  });

  it('context inputs attach without execution', async () => {
    const h = harness();
    const first = await submitText(h, await draft(h), { text: 'start' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const attached = await submitText(h, await draft(h), {
      text: '补充背景',
      sessionId: first.sessionId,
      kind: 'context'
    });
    expect(attached.ok && attached.disposition).toBe('attached');
    const record = attached.ok
      ? await h.admission.getInput({ tenantId: TENANT }, first.sessionId, attached.inputId)
      : null;
    expect(record?.status).toBe('attached');
    expect(h.port.submitted.filter((s) => s.kind === 'context')).toHaveLength(0);
  });

  it('T3: stop/continue/cancel_queued converge with controlToken idempotency', async () => {
    const h = harness();
    const first = await submitText(h, await draft(h), { text: 'start' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const sessionId = first.sessionId;
    const queued = await submitText(h, await draft(h), { text: 'next', sessionId });
    expect(queued.ok && queued.disposition).toBe('queued');

    // cancel_queued withdraws exactly once; the replayed controlToken is idempotent.
    const withdrawn = await h.service.control({ tenantId: TENANT }, actor, sessionId, {
      controlToken: 'ctl-withdraw-1',
      action: 'cancel_queued',
      inputId: queued.ok ? queued.inputId : ''
    });
    expect(withdrawn.ok && withdrawn.outcome).toBe('withdrawn');
    const replayControl = await h.service.control({ tenantId: TENANT }, actor, sessionId, {
      controlToken: 'ctl-withdraw-1',
      action: 'cancel_queued',
      inputId: queued.ok ? queued.inputId : ''
    });
    expect(replayControl.ok).toBe(true);
    const withdrawnInput = queued.ok
      ? await h.admission.getInput({ tenantId: TENANT }, sessionId, queued.inputId)
      : null;
    expect(withdrawnInput?.status).toBe('withdrawn');

    // stop: acknowledges, cancels the live mainline through the port.
    const stopped = await h.service.control({ tenantId: TENANT }, actor, sessionId, {
      controlToken: 'ctl-stop-1',
      action: 'stop'
    });
    expect(stopped.ok && stopped.outcome).toBe('stopping');
    expect(h.port.cancelled).toContain('run-1');
    const stopReplay = await h.service.control({ tenantId: TENANT }, actor, sessionId, {
      controlToken: 'ctl-stop-1',
      action: 'stop'
    });
    expect(stopReplay.ok).toBe(true);
    // After the run actually settles, a fresh stop reports target_settled.
    h.store.observeRunStatus('run-1', 'canceled');
    const settled = await h.service.control({ tenantId: TENANT }, actor, sessionId, {
      controlToken: 'ctl-stop-2',
      action: 'stop'
    });
    expect(settled.ok && settled.outcome).toBe('target_settled');

    // continue: bumps stopEpoch + controlRevision; stale revisions conflict.
    const before = await h.store.getSession({ tenantId: TENANT }, sessionId);
    const continued = await h.service.control({ tenantId: TENANT }, actor, sessionId, {
      controlToken: 'ctl-continue-1',
      action: 'continue',
      expectedControlRevision: before?.controlRevision
    });
    expect(continued.ok && continued.outcome).toBe('continued');
    const after = await h.store.getSession({ tenantId: TENANT }, sessionId);
    expect(after?.stopEpoch).toBe((before?.stopEpoch ?? 0) + 1);
    expect(after?.controlRevision).toBe((before?.controlRevision ?? 0) + 1);
    const stale = await h.service.control({ tenantId: TENANT }, actor, sessionId, {
      controlToken: 'ctl-continue-2',
      action: 'continue',
      expectedControlRevision: before?.controlRevision
    });
    expect(stale).toMatchObject({ ok: false, code: 'control_revision_conflict' });
  });

  it('non-members cannot control or read a session they do not belong to', async () => {
    const h = harness();
    const first = await submitText(h, await draft(h), { text: 'start' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const outsider: SessionActorRef = {
      type: 'human',
      id: 'u-outsider',
      authorityCeiling: { tenantId: TENANT, workspaceId: WORKSPACE }
    };
    const denied = await h.service.control({ tenantId: TENANT }, outsider, first.sessionId, {
      controlToken: 'ctl-outsider-1',
      action: 'stop'
    });
    expect(denied).toMatchObject({ ok: false, code: 'permission_denied' });
    expect(denied).not.toHaveProperty('controlRevision');
    const listed = await h.store.listSessions(
      { tenantId: TENANT, workspaceId: WORKSPACE },
      'u-outsider'
    );
    expect(listed.sessions).toHaveLength(0);
  });
});

// Review regression cases: authorization and stop are product facts, not UI hints.
describe('Session complete-flow boundaries (2026-09-30)', () => {
  it('rejects a same-tenant non-member before preflight or run creation', async () => {
    const h = harness();
    const first = await submitText(h, await draft(h), { text: 'private session' });
    if (!first.ok) throw new Error('fixture admission failed');
    const outsider = { ...actor, id: 'not-a-member' };
    const credential = await h.service.createDraft(TENANT, outsider);
    const before = h.port.submitted.length;
    const denied = await h.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, outsider, {
      submissionToken: credential.submissionToken,
      sessionId: first.sessionId,
      kind: 'advance',
      text: 'cannot write here'
    });
    expect(denied).toMatchObject({ ok: false, status: 403 });
    expect(h.port.submitted.length).toBe(before);
  });

  it('persists stop across service reconstruction and keeps new inputs queued', async () => {
    const h = harness();
    const first = await submitText(h, await draft(h), { text: 'start' });
    if (!first.ok) throw new Error('fixture admission failed');
    const scope = { tenantId: TENANT };
    await h.service.control(scope, actor, first.sessionId, {
      controlToken: 'durable-stop',
      action: 'stop'
    });
    expect((await h.store.getSession(scope, first.sessionId))?.dispatchPaused).toBe(true);
    const restarted = new SessionService({
      store: h.store,
      admission: h.admission,
      execution: h.port
    });
    await restarted.reconcileStopped(scope, first.sessionId);
    const next = await submitText(h, await draft(h), { text: 'later', sessionId: first.sessionId });
    expect(next).toMatchObject({ ok: true, disposition: 'queued' });
    expect(await restarted.resumeSession(scope, first.sessionId)).toBe(false);
    expect(h.port.submitted).toHaveLength(1);
  });
  it('does not let an older stop fence cancel a resumed epoch', () => {
    const runs = new InMemoryRunRegistry();
    runs.bind('old-run', { sessionId: 's', runRole: 'root', parentRunId: null, stopEpoch: 0 });
    runs.bind('resumed-run', {
      sessionId: 's',
      runRole: 'continuation',
      parentRunId: null,
      stopEpoch: 2
    });
    expect(runs.liveRunIds('s', 1)).toEqual(['old-run']);
    expect(runs.liveRunIds('s')).toEqual(['old-run', 'resumed-run']);
  });
});

it('edits queued text atomically, preserves its place and configuration, and fences stale edits', async () => {
  const h = harness();
  const scope = { tenantId: TENANT };
  const accepted = await submitText(h, await draft(h), { text: '原消息', kind: 'queue' });
  if (!accepted.ok) throw new Error('Admission failed');
  const before = await h.admission.getInput(scope, accepted.sessionId, accepted.inputId);
  const intent = {
    controlToken: 'edit-queue-token',
    action: 'edit_queued' as const,
    inputId: accepted.inputId,
    text: '修改后的消息',
    expectedControlRevision: (await h.store.getSession(scope, accepted.sessionId))!.controlRevision
  };
  const edited = await h.service.control(scope, actor, accepted.sessionId, intent);
  expect(edited).toMatchObject({ ok: true, outcome: 'edited' });
  expect(
    await h.service.confirmControl(scope, actor, accepted.sessionId, intent.controlToken)
  ).toBe(true);
  const after = await h.admission.getInput(scope, accepted.sessionId, accepted.inputId);
  expect(after).toMatchObject({ ...before, content: '修改后的消息', updatedAt: expect.any(Date) });
  expect(await h.service.control(scope, actor, accepted.sessionId, intent)).toEqual(edited);
  expect(
    await h.service.control(scope, actor, accepted.sessionId, { ...intent, text: 'different' })
  ).toMatchObject({ ok: false });
  expect(
    await h.service.control(scope, actor, accepted.sessionId, {
      ...intent,
      controlToken: 'stale-edit-token'
    })
  ).toMatchObject({ ok: false, code: 'control_revision_conflict' });
  const claimed = await h.admission.claimNextQueued(
    scope,
    accepted.sessionId,
    'claim-run',
    'claim',
    new Date()
  );
  expect(claimed?.input.content).toBe('修改后的消息');
  if (!edited.ok) throw new Error('Edit failed');
  expect(
    await h.service.control(scope, actor, accepted.sessionId, {
      ...intent,
      controlToken: 'claimed-edit-token',
      expectedControlRevision: edited.controlRevision
    })
  ).toMatchObject({ ok: false, code: 'not_queued' });
});

it('returns the durable HTTP receipt while dispatch is still waiting', async () => {
  const h = harness();
  let release!: () => void;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  const submitRun = h.port.submitRun.bind(h.port);
  h.port.submitRun = async (input) => {
    await gate;
    return submitRun(input);
  };
  const app = Fastify();
  registerSessionRoutes(app, {
    application: allowedSessionApplication,
    ...h,
    workspaceId: WORKSPACE,
    resolveActor: () => ({ tenantId: TENANT, userId: actor.id })
  });
  const payload = { submissionToken: await draft(h), kind: 'advance', text: '首条消息' };
  try {
    const send = () =>
      app.inject({
        method: 'POST',
        url: '/api/v1/session-inputs',
        headers: { prefer: 'respond-async' },
        payload
      });
    const response = await send();
    expect(response.statusCode).toBe(202);
    const { sessionId, inputId } = response.json();
    expect(await h.admission.getInput({ tenantId: TENANT }, sessionId, inputId)).toBeTruthy();
    expect((await send()).json()).toMatchObject({ sessionId, inputId });
    expect(h.port.submitted).toHaveLength(0);
    release();
    await expect.poll(() => h.port.submitted.length).toBe(1);
  } finally {
    release();
    await app.close();
  }
});

it('forwards edited text through the HTTP route and resumes object content as user text', async () => {
  const h = harness();
  const accepted = await h.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
    submissionToken: await draft(h),
    kind: 'queue',
    content: { text: '原始文本', extra: 'data' }
  });
  if (!accepted.ok) throw new Error(accepted.code);
  const app = Fastify();
  registerSessionRoutes(app, {
    application: allowedSessionApplication,
    ...h,
    workspaceId: WORKSPACE,
    resolveActor: () => ({ tenantId: TENANT, userId: actor.id })
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${accepted.sessionId}/controls`,
      payload: {
        controlToken: 'route-edit-token',
        action: 'edit_queued',
        inputId: accepted.inputId,
        expectedControlRevision: 0,
        text: '修订原文'
      }
    });
    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({ outcome: 'edited' });
    await h.service.resumeSession({ tenantId: TENANT }, accepted.sessionId);
    expect(h.port.submitted.at(-1)?.prompt).toBe('修订原文');
  } finally {
    await app.close();
  }
});

it('accepts send-now and reorder HTTP controls while preserving queued messages and replay receipts', async () => {
  const h = harness();
  const scope = { tenantId: TENANT };
  const first = await submitText(h, await draft(h), { text: 'current task' });
  if (!first.ok) throw new Error(first.message);
  const sessionId = first.sessionId;
  const waiting = await submitText(h, await draft(h), { text: 'waiting', sessionId });
  const sent = await submitText(h, await draft(h), { text: 'send now', sessionId });
  if (!waiting.ok || !sent.ok) throw new Error('queue failed');
  const app = Fastify();
  registerSessionRoutes(app, {
    application: allowedSessionApplication,
    ...h,
    workspaceId: WORKSPACE,
    resolveActor: () => ({ tenantId: TENANT, userId: actor.id })
  });
  const control = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: `/api/v1/sessions/${sessionId}/controls`, payload });
  try {
    const reordered = await control({
      controlToken: 'route-reorder-queued',
      action: 'reorder_queued',
      inputId: sent.inputId,
      beforeInputId: waiting.inputId,
      expectedControlRevision: (await h.store.getSession(scope, sessionId))!.controlRevision
    });
    expect(reordered.statusCode).toBe(202);
    expect(reordered.json()).toMatchObject({ ok: true, outcome: 'reordered' });
    expect(h.port.cancelled).toEqual([]);

    const payload = {
      controlToken: 'route-send-queued-now',
      action: 'send_queued',
      inputId: sent.inputId,
      targetRunId: 'run-1',
      expectedControlRevision: reordered.json().controlRevision
    };
    const promoted = await control(payload);
    expect(promoted.statusCode).toBe(202);
    expect(promoted.json()).toMatchObject({ ok: true, outcome: 'promoted', runId: 'run-1' });
    expect(new Set(h.port.cancelled)).toEqual(new Set(['run-1']));
    const replay = await control(payload);
    expect(replay.statusCode).toBe(202);
    expect(replay.json()).toEqual(promoted.json());

    h.store.observeRunStatus('run-1', 'canceled');
    expect(await h.service.resumeSession(scope, sessionId)).toBe(true);
    expect(h.port.submitted.at(-1)).toMatchObject({ inputId: sent.inputId, prompt: 'send now' });
    expect(await h.admission.getInput(scope, sessionId, waiting.inputId)).toMatchObject({
      status: 'queued'
    });
  } finally {
    await app.close();
  }
});

describe('atomic debug admission capacity', () => {
  it('bounds a user queue across sessions and preserves accepted receipts at capacity', async () => {
    const h = harness();
    const tokens = await Promise.all(Array.from({ length: 40 }, () => draft(h)));
    const inputs = tokens.map((submissionToken) => ({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      actor,
      submissionToken,
      payloadDigest: submissionToken,
      kind: 'advance' as const,
      content: 'queued',
      now: new Date()
    }));
    const results = await Promise.all(inputs.map((input) => h.admission.accept(input)));
    expect(results.filter((row) => row.outcome === 'accepted')).toHaveLength(32);
    expect(results.filter((row) => row.outcome === 'queue_capacity_exceeded')).toHaveLength(8);
    expect((await h.admission.accept(inputs[0]!)).outcome).toBe('replay');
    const first = results[0]!;
    if (first.outcome !== 'accepted') throw new Error('missing winner');
    await h.admission.markInputEvidence(
      { tenantId: TENANT },
      first.sessionId,
      first.inputId,
      'rejected',
      {},
      new Date()
    );
    expect((await h.admission.accept(inputs[32]!)).outcome).toBe('accepted');
  });
  it('counts undelivered inputs, serializes different tokens, replays and releases without blocking normal input', async () => {
    const h = harness();
    const tokens = await Promise.all(Array.from({ length: 6 }, () => draft(h)));
    const debugActor = {
      ...actor,
      authorityCeiling: {
        ...(actor.authorityCeiling as object),
        executionBinding: { agentDebug: { agentId: 'debug-agent' } }
      }
    };
    const inputs = tokens.map((submissionToken) => ({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      actor: debugActor,
      submissionToken,
      payloadDigest: submissionToken,
      kind: 'advance' as const,
      content: 'debug',
      now: new Date(),
      debugRunLimit: 1
    }));
    const outcomes = await Promise.all(inputs.map((input) => h.admission.accept(input)));
    expect(outcomes.filter((result) => result.outcome === 'accepted')).toHaveLength(1);
    expect(outcomes.filter((result) => result.outcome === 'debug_quota_exceeded')).toHaveLength(5);
    const accepted = outcomes[0]!;
    if (accepted.outcome !== 'accepted') throw Error('first input must win');
    expect((await h.admission.accept(inputs[0]!)).outcome).toBe('replay');
    expect((await h.admission.accept({ ...inputs[1]!, actor })).outcome).toBe('accepted');
    await h.admission.markInputEvidence(
      { tenantId: TENANT },
      accepted.sessionId,
      accepted.inputId,
      'rejected',
      {},
      new Date()
    );
    expect((await h.admission.accept(inputs[2]!)).outcome).toBe('accepted');
  });
});

it('atomically appends a queued input to the live run, preserves identity and replays without sending twice', async () => {
  const h = harness();
  const scope = { tenantId: TENANT };
  const first = await submitText(h, await draft(h), { text: 'current' });
  if (!first.ok) throw new Error(first.message);
  const queued = await submitText(h, await draft(h), {
    text: 'next model call',
    sessionId: first.sessionId
  });
  const other = await submitText(h, await draft(h), {
    text: 'later task',
    sessionId: first.sessionId
  });
  if (!queued.ok || !other.ok) throw new Error('queue failed');
  const before = await h.admission.getInput(scope, first.sessionId, queued.inputId);
  const revision = (await h.store.getSession(scope, first.sessionId))!.controlRevision;
  const intent = {
    controlToken: 'append-queued-message',
    action: 'steer_queued' as const,
    inputId: queued.inputId,
    targetRunId: 'run-1',
    expectedControlRevision: revision
  };
  const result = await h.service.control(scope, actor, first.sessionId, intent);
  expect(result).toMatchObject({ ok: true, outcome: 'steered', runId: 'run-1' });
  expect(await h.admission.getInput(scope, first.sessionId, queued.inputId)).toMatchObject({
    ...before,
    kind: 'steer',
    status: 'accepted',
    targetRunId: 'run-1',
    updatedAt: expect.any(Date)
  });
  expect(await h.service.control(scope, actor, first.sessionId, intent)).toEqual(result);
  expect(await h.admission.getInput(scope, first.sessionId, other.inputId)).toMatchObject({
    status: 'queued'
  });
  expect(h.port.cancelled).toEqual([]);
  expect(h.port.submitted).toHaveLength(1);
  expect(
    await h.service.control(scope, actor, first.sessionId, { ...intent, targetRunId: 'foreign' })
  ).toMatchObject({ ok: false });
  expect(
    await h.service.control(scope, actor, first.sessionId, {
      ...intent,
      controlToken: 'stale',
      inputId: other.inputId
    })
  ).toMatchObject({ ok: false, code: 'control_revision_conflict' });
});

it('sends a queued message now: the running task is interrupted and the message leaves first', async () => {
  const h = harness();
  const scope = { tenantId: TENANT };
  const first = await submitText(h, await draft(h), { text: 'current task' });
  if (!first.ok) throw new Error(first.message);
  const sessionId = first.sessionId;
  const waiting = await submitText(h, await draft(h), { text: 'waiting', sessionId });
  const sent = await submitText(h, await draft(h), { text: 'send now', sessionId });
  if (!waiting.ok || !sent.ok) throw new Error('queue failed');
  const intent = {
    controlToken: 'send-queued-now',
    action: 'send_queued' as const,
    inputId: sent.inputId,
    targetRunId: 'run-1',
    expectedControlRevision: (await h.store.getSession(scope, sessionId))!.controlRevision
  };
  const result = await h.service.control(scope, actor, sessionId, intent);
  expect(result).toMatchObject({ ok: true, outcome: 'promoted', runId: 'run-1' });
  expect(new Set(h.port.cancelled)).toEqual(new Set(['run-1']));
  expect(await h.admission.getInput(scope, sessionId, sent.inputId)).toMatchObject({
    status: 'queued',
    queuePosition: -1
  });
  // A lost response replays the same decision.
  expect(await h.service.control(scope, actor, sessionId, intent)).toEqual(result);
  // Another task than the one the user saw is never interrupted.
  if (!result.ok) throw new Error(result.message);
  expect(
    await h.service.control(scope, actor, sessionId, {
      ...intent,
      controlToken: 'other-task',
      inputId: waiting.inputId,
      targetRunId: 'run-9',
      expectedControlRevision: result.controlRevision
    })
  ).toMatchObject({ ok: false, code: 'send_target_settled' });
  expect(await h.admission.getInput(scope, sessionId, waiting.inputId)).toMatchObject({
    status: 'queued',
    queuePosition: null
  });
  // The task settles: the message sent now starts first and the queue is not held.
  h.store.observeRunStatus('run-1', 'canceled');
  expect(await h.service.resumeSession(scope, sessionId)).toBe(true);
  expect(h.port.submitted.at(-1)).toMatchObject({ inputId: sent.inputId, prompt: 'send now' });
  h.store.observeRunStatus('run-2', 'succeeded');
  expect(await h.service.resumeSession(scope, sessionId)).toBe(true);
  expect(h.port.submitted.at(-1)).toMatchObject({ inputId: waiting.inputId, prompt: 'waiting' });
});

it('releases only the message sent now from a held queue', async () => {
  const h = harness();
  const scope = { tenantId: TENANT };
  const first = await submitText(h, await draft(h), { text: 'current task' });
  if (!first.ok) throw new Error(first.message);
  const sessionId = first.sessionId;
  const waiting = await submitText(h, await draft(h), { text: 'waiting', sessionId });
  const sent = await submitText(h, await draft(h), { text: 'send now', sessionId });
  if (!waiting.ok || !sent.ok) throw new Error('queue failed');
  const stopped = await h.service.control(scope, actor, sessionId, {
    controlToken: 'hold-the-queue',
    action: 'stop',
    expectedControlRevision: (await h.store.getSession(scope, sessionId))!.controlRevision
  });
  if (!stopped.ok) throw new Error(stopped.message);
  h.store.observeRunStatus('run-1', 'canceled');
  expect(await h.service.resumeSession(scope, sessionId)).toBe(false);
  // Without a running task there is nothing to interrupt; the message only moves ahead.
  expect(
    await h.service.control(scope, actor, sessionId, {
      controlToken: 'send-while-held',
      action: 'send_queued',
      inputId: sent.inputId,
      expectedControlRevision: stopped.controlRevision
    })
  ).toMatchObject({ ok: true, outcome: 'promoted', runId: null });
  expect(
    await h.service.control(scope, actor, sessionId, {
      controlToken: 'reorder-while-promoted',
      action: 'reorder_queued',
      inputId: sent.inputId,
      expectedControlRevision: stopped.controlRevision + 1
    })
  ).toMatchObject({ ok: false, code: 'not_queued' });
  expect((await h.store.getSession(scope, sessionId))?.dispatchPaused).toBe(true);
  expect(await h.service.resumeSession(scope, sessionId)).toBe(true);
  expect(h.port.submitted.at(-1)).toMatchObject({ inputId: sent.inputId });
  // Everything else keeps waiting for an explicit continue.
  h.store.observeRunStatus('run-2', 'succeeded');
  expect(await h.service.resumeSession(scope, sessionId)).toBe(false);
  expect(await h.admission.getInput(scope, sessionId, waiting.inputId)).toMatchObject({
    status: 'queued'
  });
});

it('moves queued messages by hand and keeps later sends behind the moved ones', async () => {
  const h = harness();
  const scope = { tenantId: TENANT };
  const first = await submitText(h, await draft(h), { text: 'first', kind: 'queue' });
  if (!first.ok) throw new Error(first.message);
  const sessionId = first.sessionId;
  const second = await submitText(h, await draft(h), { text: 'second', sessionId, kind: 'queue' });
  const third = await submitText(h, await draft(h), { text: 'third', sessionId, kind: 'queue' });
  if (!second.ok || !third.ok) throw new Error('queue failed');
  const intent = {
    controlToken: 'move-by-hand',
    action: 'reorder_queued' as const,
    inputId: third.inputId,
    beforeInputId: first.inputId,
    expectedControlRevision: (await h.store.getSession(scope, sessionId))!.controlRevision
  };
  const result = await h.service.control(scope, actor, sessionId, intent);
  expect(result).toMatchObject({ ok: true, outcome: 'reordered' });
  expect(await h.service.control(scope, actor, sessionId, intent)).toEqual(result);
  // An anchor that is no longer queued leaves the queue untouched.
  if (!result.ok) throw new Error(result.message);
  expect(
    await h.service.control(scope, actor, sessionId, {
      ...intent,
      controlToken: 'missing-anchor',
      inputId: second.inputId,
      beforeInputId: 'gone',
      expectedControlRevision: result.controlRevision
    })
  ).toMatchObject({ ok: false, code: 'not_queued' });
  const later = await submitText(h, await draft(h), {
    text: 'later send',
    sessionId,
    kind: 'queue'
  });
  if (!later.ok) throw new Error(later.message);
  const order: string[] = [];
  for (const run of ['run-1', 'run-2', 'run-3', 'run-4']) {
    expect(await h.service.resumeSession(scope, sessionId)).toBe(true);
    order.push(h.port.submitted.at(-1)!.inputId);
    h.store.observeRunStatus(run, 'succeeded');
  }
  expect(order).toEqual([third.inputId, first.inputId, second.inputId, later.inputId]);
});

it('retains queued content when the target is gone or preflight refuses the append', async () => {
  const h = harness();
  const scope = { tenantId: TENANT };
  const queued = await submitText(h, await draft(h), { text: 'keep me', kind: 'queue' });
  if (!queued.ok) throw new Error(queued.message);
  const before = await h.admission.getInput(scope, queued.sessionId, queued.inputId);
  const intent = {
    controlToken: 'missing-live-target',
    action: 'steer_queued' as const,
    inputId: queued.inputId,
    targetRunId: 'missing',
    expectedControlRevision: (await h.store.getSession(scope, queued.sessionId))!.controlRevision
  };
  expect(await h.service.control(scope, actor, queued.sessionId, intent)).toMatchObject({
    ok: false,
    code: 'steer_target_settled'
  });
  expect(await h.admission.getInput(scope, queued.sessionId, queued.inputId)).toEqual(before);
  h.port.preflight = async () => ({ ok: false, reason: 'model_unavailable' });
  expect(
    await h.service.control(scope, actor, queued.sessionId, {
      ...intent,
      controlToken: 'refused-preflight'
    })
  ).toMatchObject({ ok: false, code: 'model_unavailable' });
  expect(await h.admission.getInput(scope, queued.sessionId, queued.inputId)).toEqual(before);
});
