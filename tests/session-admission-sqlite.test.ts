import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { insertLedgerRun } from './helpers/session-ledger-run.js';
import { newEntityId } from '@keeco/ids';
import {
  SessionGoalContinuation,
  SessionService,
  type AcceptSubmissionInput,
  type SessionAdmissionRunPort,
  openSqliteSessionStore,
  type SqlSessionStore
} from '@keeco/session';
import { localSessionAdmission } from './helpers/local-stores.js';
import type { LocalSessionAdmission } from '@keeco/session';

/**
 * Desktop admission store (T1 accept / T2 evidence) against a real SQLite
 * owner database. The run ledger is an injected A04 port in every test — the
 * store must never write run facts of its own. Asserted:
 *
 *  - draft gate: a human submission needs a LIVE, unconsumed draft; service
 *    submissions do not;
 *  - token identity: a same-digest retry replays the exact receipt without a
 *    second input or event, a divergent digest conflicts, and the first
 *    accept mints the session + owner membership in one transaction;
 *  - dispositions: a first advance is scheduled; with a live root (or an
 *    outstanding input) the next is queued; a paused session queues and a
 *    steer against it is `target_settled`;
 *  - queue: claimNextQueued attaches exactly one input with claim evidence
 *    and refuses while a live root exists, while paused, or off-node;
 *    withdraw only applies to a queued row;
 *  - evidence: only the contract's transitions are written, and a requeue
 *    step clears the claim and restores the queue kind;
 *  - the control journal is token-idempotent and replays the settled result.
 */

const T0 = new Date('2026-10-18T00:00:00.000Z');
const after = (ms: number) => new Date(T0.getTime() + ms);

interface RunScript {
  owns: boolean;
  liveRoot: boolean;
}

const runPort = (script: RunScript) => {
  const port: SessionAdmissionRunPort = {
    ownsExecution: async () => script.owns,
    liveRootExists: async () => script.liveRoot,
    targetRun: async () => null,
    liveRunIds: async () => [],
    latestMainlineStatus: async () => null,
    liveRootRun: async () => null,
    mainlineRun: async () => null,
    liveRuns: async () => [],
    inputRun: async () => null,
    sessionHasLiveRuns: async () => false
  };
  return port;
};

let directory: string;
let database: SqliteDatabase;
let sessions: SqlSessionStore;
let script: RunScript;
let admission: LocalSessionAdmission;
let tokens = 0;

const draft = async (actorId = 'user-1') => admission.createDraft('tenant-a', actorId, 60_000, T0);

const submit = async (
  overrides: Partial<AcceptSubmissionInput> = {}
): Promise<AcceptSubmissionInput> => {
  const credential = await draft();
  return {
    tenantId: 'tenant-a',
    workspaceId: 'ws-1',
    actor: { type: 'human', id: 'user-1' },
    submissionToken: credential.submissionToken,
    payloadDigest: `digest-${++tokens}`,
    kind: 'advance',
    content: { text: `turn ${tokens}` },
    now: after(tokens * 10),
    ...overrides
  };
};

const accept = (overrides: Partial<AcceptSubmissionInput> = {}) =>
  submit(overrides).then((input) => admission.accept(input));

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'keeco-admission-sqlite-'));
  database = await SqliteDatabase.open(join(directory, 'owner.db'));
  sessions = await openSqliteSessionStore(database);
  await SqliteRunStore.open(database);
  script = { owns: true, liveRoot: false };
  admission = localSessionAdmission(database, runPort(script));
});

afterEach(async () => {
  await database.close();
  await rm(directory, { recursive: true, force: true });
});

describe('draft gate', () => {
  it('accepts only a live, unconsumed draft for a human actor', async () => {
    const credential = await draft();
    expect(await admission.draftIsLive('tenant-a', 'user-1', credential.submissionToken, T0)).toBe(
      true
    );
    // Expiry is evaluated against the submitted clock, not wall time.
    expect(
      await admission.draftIsLive('tenant-a', 'user-1', credential.submissionToken, after(60_001))
    ).toBe(false);
    const rejected = await admission.accept({
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      actor: { type: 'human', id: 'user-1' },
      submissionToken: 'unknown-token',
      payloadDigest: 'digest-x',
      kind: 'advance',
      content: { text: 'hi' },
      now: T0
    });
    expect(rejected).toEqual({ outcome: 'draft_invalid' });
  });

  it('does not require a draft for an internal service actor', async () => {
    const accepted = await admission.accept({
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      actor: { type: 'service', id: 'scheduler' },
      submissionToken: 'service-token',
      payloadDigest: 'digest-service',
      kind: 'advance',
      content: { text: 'auto advance' },
      now: T0
    });
    expect(accepted.outcome).toBe('accepted');
  });
});

it('rechecks a member review after correction and fences replies by their original statement', async () => {
  const initial = await accept();
  if (initial.outcome !== 'accepted') throw new Error(initial.outcome);
  const first = await accept({
    sessionId: initial.sessionId,
    kind: 'context',
    discussionPolicyRevision: 0,
    content: { text: 'The delivery is pending.' }
  });
  if (first.outcome !== 'accepted') throw new Error(first.outcome);
  const scope = { tenantId: 'tenant-a' };
  const session = (await sessions.getSession(scope, first.sessionId))!;
  const agentId = newEntityId();
  const revisionId = newEntityId();
  expect(
    await admission.reviewTargetPolicy('tenant-a', first.sessionId, 'user-1', first.inputId)
  ).toBe(session.policyRevision);
  const review = await accept({
    sessionId: first.sessionId,
    kind: 'queue',
    discussionPolicyRevision: session.policyRevision,
    discussionReference: { kind: 'review', inputId: first.inputId },
    content: { text: 'Check this statement.' },
    actor: {
      type: 'human',
      id: 'user-1',
      authorityCeiling: {
        discussionReview: { inputId: first.inputId, policyRevision: session.policyRevision },
        executionBinding: { agent: { agentId, revisionId } },
        executionOptions: { taskMode: 'ask' }
      }
    }
  });
  if (review.outcome !== 'accepted') throw new Error(review.outcome);
  const readReview = () =>
    admission.readDiscussionReview(
      'tenant-a',
      first.sessionId,
      'user-1',
      review.inputId,
      first.inputId,
      agentId,
      revisionId
    );
  expect(await readReview()).toMatchObject({
    text: 'The delivery is pending.',
    instruction: 'Check this statement.',
    authorId: 'user-1'
  });
  const correction = await accept({
    sessionId: first.sessionId,
    kind: 'context',
    discussionPolicyRevision: session.policyRevision,
    discussionReference: { kind: 'correction', inputId: first.inputId },
    content: { text: 'The recipient has now confirmed delivery.' }
  });
  if (correction.outcome !== 'accepted') throw new Error(correction.outcome);
  expect(await readReview()).toBeNull();
  expect(
    await admission.reviewTargetPolicy('tenant-a', first.sessionId, 'user-1', first.inputId)
  ).toBeNull();
  const restricted = await admission.listInputs(scope, first.sessionId, {
    historyFromInputSeq: correction.inputSeq,
    limit: 100
  });
  expect(restricted.map((input) => input.id)).not.toContain(correction.inputId);
});

describe('token identity', () => {
  it('mints the session, owner membership, input and event in one accept', async () => {
    const input = await submit();
    const accepted = await admission.accept(input);
    expect(accepted).toMatchObject({
      outcome: 'accepted',
      inputSeq: 1,
      disposition: 'scheduled',
      eventSeq: 0,
      controlRevision: 0,
      createdAt: input.now
    });
    if (accepted.outcome !== 'accepted') throw new Error('unreachable');

    const session = await sessions.getSession({ tenantId: 'tenant-a' }, accepted.sessionId);
    expect(session).toMatchObject({ lifecycle: 'open', nextInputSeq: 2, nextEventSeq: 1 });
    const members = await sessions.listMemberships({ tenantId: 'tenant-a' }, accepted.sessionId);
    expect(members[0]).toMatchObject({ principalId: 'user-1', role: 'owner', status: 'active' });
    expect(
      await sessions.listEvents({ tenantId: 'tenant-a' }, accepted.sessionId, {})
    ).toMatchObject({ events: [{ seq: 0, type: 'input.accepted' }] });
    expect(
      await admission.getSubmission('tenant-a', 'user-1', input.submissionToken)
    ).toMatchObject({
      status: 'accepted',
      sessionId: accepted.sessionId,
      inputId: accepted.inputId
    });
  });

  it('replays an old empty-selection receipt without granting its digest to another submission', async () => {
    const actor = { type: 'human' as const, id: 'user-1' };
    const scope = { tenantId: 'tenant-a', workspaceId: 'ws-1' };
    const service = new SessionService({
      store: sessions,
      admission,
      now: () => T0,
      execution: {
        preflight: async () => ({ ok: true }),
        submitRun: async () => ({ outcome: 'created' as const, runId: newEntityId() }),
        cancelRun: async () => true
      }
    });
    const credential = await draft();
    const body = {
      kind: 'context' as const,
      submissionToken: credential.submissionToken,
      text: 'original'
    };
    const accepted = await service.submit(scope, actor, body);
    expect(accepted.ok).toBe(true);
    const { createHash } = await import('node:crypto');
    const legacy = createHash('sha256')
      .update(
        JSON.stringify({
          token: body.submissionToken,
          sessionId: null,
          kind: 'context',
          targetRunId: null,
          expectedControlRevision: null,
          content: 'original',
          attachmentVersionIds: [],
          applications: [],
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
        })
      )
      .digest('hex');
    await database.query(
      'UPDATE session_submissions SET payload_digest=? WHERE submission_token=?',
      [legacy, body.submissionToken]
    );
    expect(await service.submit(scope, actor, body)).toMatchObject({ ok: true, replayed: true });
    expect(await service.submit(scope, actor, { ...body, text: 'changed' })).toMatchObject({
      ok: false,
      code: 'submission_conflict'
    });
  });

  it('replays the exact receipt for the same digest and conflicts on a different one', async () => {
    const input = await submit();
    const first = await admission.accept(input);
    if (first.outcome !== 'accepted') throw new Error('unreachable');
    const replay = await admission.accept({ ...input, now: after(5000) });
    expect(replay).toEqual({
      outcome: 'replay',
      sessionId: first.sessionId,
      inputId: first.inputId,
      receipt: {
        sessionId: first.sessionId,
        inputId: first.inputId,
        inputSeq: 1,
        disposition: 'scheduled',
        eventSeq: 0,
        controlRevision: 0
      }
    });
    // No second input or event was written by the replay.
    expect(await admission.listInputs({ tenantId: 'tenant-a' }, first.sessionId, {})).toHaveLength(
      1
    );
    expect(await sessions.listEvents({ tenantId: 'tenant-a' }, first.sessionId, {})).toMatchObject({
      lastSeq: 0
    });

    const divergent = await admission.accept({ ...input, payloadDigest: 'different' });
    expect(divergent).toEqual({ outcome: 'submission_conflict' });
  });

  it('consumes the draft so a second token cannot reuse it', async () => {
    const credential = await draft();
    const first = await admission.accept({
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      actor: { type: 'human', id: 'user-1' },
      submissionToken: credential.submissionToken,
      payloadDigest: 'digest-1',
      kind: 'advance',
      content: { text: 'one' },
      now: T0
    });
    expect(first.outcome).toBe('accepted');
    expect(await admission.draftIsLive('tenant-a', 'user-1', credential.submissionToken, T0)).toBe(
      false
    );
    const again = await admission.accept({
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      actor: { type: 'human', id: 'user-1' },
      submissionToken: credential.submissionToken,
      payloadDigest: 'digest-2',
      kind: 'advance',
      content: { text: 'two' },
      now: T0
    });
    // The token is still resolvable as a submission; a NEW payload conflicts
    // rather than silently minting a second input under the consumed draft.
    expect(again).toEqual({ outcome: 'submission_conflict' });
  });
});

describe('dispositions', () => {
  it('queues the next advance while the previous input is outstanding', async () => {
    const first = await accept();
    if (first.outcome !== 'accepted') throw new Error('unreachable');
    const second = await accept({ sessionId: first.sessionId, now: after(1000) });
    expect(second).toMatchObject({ outcome: 'accepted', inputSeq: 2, disposition: 'queued' });
  });

  it('queues behind a live root and steers only a live target run', async () => {
    const first = await accept();
    if (first.outcome !== 'accepted') throw new Error('unreachable');
    for (const step of ['runtime_received', 'applied', 'processed'] as const)
      expect(
        await admission.markInputEvidence(
          { tenantId: 'tenant-a' },
          first.sessionId,
          first.inputId,
          step,
          {},
          after(1000)
        )
      ).toBe(true);

    script.liveRoot = true;
    const queued = await accept({ sessionId: first.sessionId, now: after(2000) });
    expect(queued).toMatchObject({ outcome: 'accepted', disposition: 'queued' });

    const steer = await accept({
      sessionId: first.sessionId,
      kind: 'steer',
      targetRunId: 'r_missing',
      now: after(3000)
    });
    expect(steer).toEqual({ outcome: 'target_settled' });
  });

  it('refuses a steer on a paused session before asking the ledger', async () => {
    const first = await accept();
    if (first.outcome !== 'accepted') throw new Error('unreachable');
    const stopped = await sessions.bumpStopEpoch(
      { tenantId: 'tenant-a' },
      first.sessionId,
      0,
      after(1000),
      true
    );
    expect(stopped.outcome).toBe('bumped');
    const steer = await accept({
      sessionId: first.sessionId,
      kind: 'steer',
      targetRunId: 'r_any',
      now: after(2000)
    });
    expect(steer).toEqual({ outcome: 'target_settled' });
    const advance = await accept({ sessionId: first.sessionId, now: after(3000) });
    expect(advance).toMatchObject({ outcome: 'accepted', disposition: 'queued' });
  });

  it('refuses a second node that does not own the session’s execution', async () => {
    const first = await accept();
    if (first.outcome !== 'accepted') throw new Error('unreachable');
    script.owns = false;
    expect(await admission.canExecuteSession({ tenantId: 'tenant-a' }, first.sessionId)).toBe(
      false
    );
    expect(await accept({ sessionId: first.sessionId, now: after(1000) })).toEqual({
      outcome: 'execution_service_conflict'
    });
  });
});

describe('queue claim and withdraw', () => {
  const queueOne = async () => {
    const first = await accept();
    if (first.outcome !== 'accepted') throw new Error('unreachable');
    for (const step of ['runtime_received', 'applied', 'processed'] as const)
      await admission.markInputEvidence(
        { tenantId: 'tenant-a' },
        first.sessionId,
        first.inputId,
        step,
        {},
        after(1000)
      );
    script.liveRoot = true;
    const queued = await accept({ sessionId: first.sessionId, now: after(2000) });
    if (queued.outcome !== 'accepted') throw new Error('unreachable');
    script.liveRoot = false;
    return { sessionId: first.sessionId, inputId: queued.inputId };
  };

  it('attaches exactly one queued input with claim evidence', async () => {
    const { sessionId, inputId } = await queueOne();
    const claimed = await admission.claimNextQueued(
      { tenantId: 'tenant-a' },
      sessionId,
      'r_next',
      'req-1',
      after(3000)
    );
    expect(claimed).toMatchObject({
      input: { id: inputId, status: 'attached', inputSeq: 2 },
      claim: { claimedByRun: 'r_next', requestRef: 'req-1', claimedAt: after(3000).toISOString() }
    });
    expect(
      await admission.claimNextQueued(
        { tenantId: 'tenant-a' },
        sessionId,
        'r_next',
        'req-2',
        after(4000)
      )
    ).toBeNull();
    const stored = await admission.getInput({ tenantId: 'tenant-a' }, sessionId, inputId);
    expect(stored).toMatchObject({
      status: 'attached',
      claim: { claimedByRun: 'r_next', requestRef: 'req-1' }
    });
  });

  it('refuses to claim while the session is paused or off-node', async () => {
    const { sessionId } = await queueOne();
    await sessions.bumpStopEpoch({ tenantId: 'tenant-a' }, sessionId, 0, after(2500), true);
    expect(
      await admission.claimNextQueued({ tenantId: 'tenant-a' }, sessionId, 'r', 'q', after(3000))
    ).toBeNull();
    await sessions.bumpStopEpoch({ tenantId: 'tenant-a' }, sessionId, 1, after(3500), false);
    script.owns = false;
    expect(
      await admission.claimNextQueued({ tenantId: 'tenant-a' }, sessionId, 'r', 'q', after(4000))
    ).toBeNull();
  });

  it('withdraws only a queued input, once', async () => {
    const { sessionId, inputId } = await queueOne();
    expect(
      await admission.withdrawQueuedInput({ tenantId: 'tenant-a' }, sessionId, inputId, after(3000))
    ).toBe('withdrawn');
    expect(
      await admission.withdrawQueuedInput({ tenantId: 'tenant-a' }, sessionId, inputId, after(4000))
    ).toBe('not_queued');
    expect(
      await admission.withdrawQueuedInput({ tenantId: 'tenant-a' }, sessionId, 'ghost', after(5000))
    ).toBe('not_found');
    expect(
      await admission.claimNextQueued({ tenantId: 'tenant-a' }, sessionId, 'r', 'q', after(6000))
    ).toBeNull();
  });

  it('requeues an accepted-but-unclaimed input only when no run exists for it', async () => {
    const first = await accept();
    if (first.outcome !== 'accepted') throw new Error('unreachable');
    expect(
      await admission.requeueIfUnclaimed(
        { tenantId: 'tenant-a' },
        first.sessionId,
        first.inputId,
        after(1000)
      )
    ).toBe(true);
    expect(
      (await admission.getInput({ tenantId: 'tenant-a' }, first.sessionId, first.inputId))?.status
    ).toBe('queued');
    expect(
      await admission.requeueIfUnclaimed(
        { tenantId: 'tenant-a' },
        first.sessionId,
        first.inputId,
        after(2000)
      )
    ).toBe(false);
  });
});

describe('input evidence', () => {
  it('keeps timeline provenance and claims without the tool closure', async () => {
    const scope = { tenantId: 'tenant-a' };
    const accepted = await accept({ attachmentVersionIds: ['version'] });
    if (accepted.outcome !== 'accepted') throw new Error('unreachable');
    const { sessionId, inputId } = accepted;
    const read = () => admission.getSessionItemInput(scope, sessionId, inputId);
    expect(await read()).toStrictEqual(await admission.getInput(scope, sessionId, inputId));
    const claim = { claimedByRun: 'run', requestRef: 'session-input:' + inputId };
    await admission.markInputEvidence(
      scope,
      sessionId,
      inputId,
      'runtime_received',
      { claim },
      after(1000)
    );
    const large = 'x'.repeat(128 * 1024);
    const provenance = {
      peerAccess: { pairingId: 'pair', deviceId: 'phone' },
      localOwnerAuthentication: { kind: 'local-owner', ownerId: 'owner', deviceId: 'desktop' },
      onBehalfOf: { source: 'automation' },
      accountAuthentication: null
    };
    const ceiling = { ...provenance, executionBinding: { tools: [large] } };
    await database.query('UPDATE session_inputs SET authority_ceiling=? WHERE id=?', [
      JSON.stringify(ceiling),
      inputId
    ]);
    const full = await admission.getInput(scope, sessionId, inputId);
    expect(full).toMatchObject({ claim, authorityCeiling: ceiling });
    let bytes = 0;
    const stop = database.observeOperations((event) => {
      bytes += event.readBytes;
    });
    expect(await read()).toStrictEqual({ ...full, authorityCeiling: provenance });
    stop();
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThan(large.length);
    expect(await admission.getSessionItemInput(scope, 'other', inputId)).toBeNull();
    expect(
      await admission.getSessionItemInput({ tenantId: 'other' }, sessionId, inputId)
    ).toBeNull();
  });

  it('writes only the contract transitions', async () => {
    const first = await accept();
    if (first.outcome !== 'accepted') throw new Error('unreachable');
    const scope = { tenantId: 'tenant-a' };
    expect(
      await admission.markInputEvidence(
        scope,
        first.sessionId,
        first.inputId,
        'applied',
        {},
        after(1000)
      )
    ).toBe(false);
    expect(
      await admission.markInputEvidence(
        scope,
        first.sessionId,
        first.inputId,
        'runtime_received',
        {},
        after(1000)
      )
    ).toBe(true);
    expect(
      await admission.markInputEvidence(
        scope,
        first.sessionId,
        first.inputId,
        'processed',
        {},
        after(2000)
      )
    ).toBe(false);
    expect(
      await admission.markInputEvidence(
        scope,
        first.sessionId,
        first.inputId,
        'applied',
        {},
        after(2000)
      )
    ).toBe(true);
    expect(
      await admission.markInputEvidence(
        scope,
        first.sessionId,
        first.inputId,
        'processed',
        {},
        after(3000)
      )
    ).toBe(true);
    // A processed input is terminal.
    expect(
      await admission.markInputEvidence(
        scope,
        first.sessionId,
        first.inputId,
        'failed',
        {},
        after(4000)
      )
    ).toBe(false);
    expect((await admission.getInput(scope, first.sessionId, first.inputId))?.status).toBe(
      'processed'
    );
  });

  it('clears the claim and restores queue kind when requeued as evidence', async () => {
    const first = await accept();
    if (first.outcome !== 'accepted') throw new Error('unreachable');
    const scope = { tenantId: 'tenant-a' };
    await admission.markInputEvidence(
      scope,
      first.sessionId,
      first.inputId,
      'runtime_received',
      {
        claim: { claimedByRun: 'r1', requestRef: 'q1' }
      },
      after(1000)
    );
    expect((await admission.getInput(scope, first.sessionId, first.inputId))?.claim).toEqual({
      claimedByRun: 'r1',
      requestRef: 'q1'
    });
    expect(
      await admission.markInputEvidence(
        scope,
        first.sessionId,
        first.inputId,
        'queued',
        {},
        after(2000)
      )
    ).toBe(true);
    expect(await admission.getInput(scope, first.sessionId, first.inputId)).toMatchObject({
      status: 'queued',
      claim: null,
      kind: 'queue'
    });
  });

  it('lists inputs by sequence and filters to pending work', async () => {
    const first = await accept();
    if (first.outcome !== 'accepted') throw new Error('unreachable');
    const second = await accept({ sessionId: first.sessionId, now: after(1000) });
    if (second.outcome !== 'accepted') throw new Error('unreachable');
    const scope = { tenantId: 'tenant-a' };
    expect(
      (await admission.listInputs(scope, first.sessionId, { afterSeq: 1 })).map(
        (row) => row.inputSeq
      )
    ).toEqual([2]);
    for (const step of ['runtime_received', 'applied', 'processed'] as const)
      await admission.markInputEvidence(
        scope,
        first.sessionId,
        first.inputId,
        step,
        {},
        after(2000)
      );
    expect(
      (await admission.listInputs(scope, first.sessionId, { pendingOnly: true })).map(
        (row) => row.id
      )
    ).toEqual([second.inputId]);
  });
});

describe('control journal', () => {
  it('records once per token and replays the settled result', async () => {
    const first = await accept();
    if (first.outcome !== 'accepted') throw new Error('unreachable');
    const base = {
      controlToken: 'ctl-1',
      sessionId: first.sessionId,
      tenantId: 'tenant-a',
      actorType: 'human' as const,
      actorId: 'user-1',
      action: 'stop' as const,
      expectedControlRevision: 0,
      now: after(1000)
    };
    expect(await admission.beginControl(base)).toEqual({ outcome: 'recorded' });
    expect(await admission.beginControl(base)).toEqual({
      outcome: 'duplicate',
      result: { outcome: 'unknown', runId: null }
    });
    await admission.settleControl(
      'tenant-a',
      'ctl-1',
      'acknowledged',
      { outcome: 'acknowledged', runId: 'r_stopped' },
      after(2000)
    );
    expect(await admission.beginControl(base)).toEqual({
      outcome: 'duplicate',
      result: { outcome: 'acknowledged', runId: 'r_stopped' }
    });
    expect(await admission.unsettledControls({ tenantId: 'tenant-a' }, first.sessionId)).toEqual(
      []
    );
  });
});

it('checks reviewed-plan state inside SQLite admission and preserves a rejected draft', async () => {
  const first = await accept({
    kind: 'context',
    actor: {
      type: 'human',
      id: 'user-1',
      authorityCeiling: { executionOptions: { taskMode: 'plan' } }
    }
  });
  if (first.outcome !== 'accepted') throw new Error(first.outcome);
  const source = await admission.getInput({ tenantId: 'tenant-a' }, first.sessionId, first.inputId);
  expect(source?.authorityCeiling).toMatchObject({ planningProjectId: null });
  const state = (await sessions.getSession({ tenantId: 'tenant-a' }, first.sessionId))!;
  const reference = {
    sourceInputId: first.inputId,
    runId: first.inputId,
    digest: 'a'.repeat(64),
    projectId: null,
    nextInputSeq: state.nextInputSeq,
    controlRevision: state.controlRevision,
    policyRevision: state.policyRevision
  };
  const request = await submit({ sessionId: first.sessionId, reviewedPlan: reference });
  for (const change of [
    { nextInputSeq: 100 },
    { controlRevision: 100 },
    { policyRevision: 100 },
    { projectId: first.inputId }
  ]) {
    expect(
      await admission.accept({ ...request, reviewedPlan: { ...reference, ...change } })
    ).toEqual({ outcome: 'plan_review_stale' });
    expect(
      await admission.draftIsLive('tenant-a', 'user-1', request.submissionToken, request.now)
    ).toBe(true);
  }
  expect(await admission.accept(request)).toMatchObject({
    outcome: 'accepted',
    disposition: 'scheduled'
  });
  expect(await admission.accept(request)).toMatchObject({ outcome: 'replay' });
});

describe('goal idle admission', () => {
  const scope = { tenantId: 'tenant-a', workspaceId: 'ws-1' };
  const actor = { type: 'human' as const, id: 'user-1' };
  const goalActor = { type: 'service' as const, id: 'goal-continuation' };

  async function goalRequest(sessionId: string) {
    const goal = await sessions.createGoal(scope, sessionId, {
      goalId: newEntityId(),
      objective: 'Finish implementation',
      stopEpoch: 0,
      nextWake: T0,
      quota: { maxWakes: 2, maxElapsedMs: 60_000 },
      now: T0,
      authorization: {
        principalId: actor.id,
        historyFromInputSeq: 0,
        sourceInputSeq: 1,
        policyRevision: 0
      }
    });
    const session = (await sessions.getSession(scope, sessionId))!;
    return submit({
      sessionId,
      now: T0,
      submissionToken: `goal:${goal.id}:wake:1`,
      actor: {
        ...goalActor,
        authorityCeiling: {
          onBehalfOf: { userId: actor.id, source: 'automation' },
          historyFromInputSeq: 0,
          goalContinuation: {
            goalId: goal.id,
            revision: goal.revision,
            wake: 1,
            policyRevision: session.policyRevision,
            controlRevision: session.controlRevision
          }
        }
      },
      content: { text: 'Continue', goalId: goal.id, wake: 1 }
    });
  }

  async function idleSession() {
    const sessionId = newEntityId();
    await sessions.createSession({
      ...scope,
      sessionId,
      ownerType: 'human',
      ownerId: actor.id,
      title: 'Goal',
      now: T0
    });
    return sessionId;
  }

  it('serializes competing wakes, preserves human queuing and replays an accepted wake while busy', async () => {
    const sessionId = await idleSession();
    const first = await goalRequest(sessionId);
    const second = await goalRequest(sessionId);
    const results = await Promise.all([admission.accept(first), admission.accept(second)]);
    expect(results.map((result) => result.outcome)).toEqual(['accepted', 'session_busy']);
    expect(
      await admission.getSubmission(scope.tenantId, goalActor.id, second.submissionToken)
    ).toBeNull();
    script.liveRoot = true;
    expect(await admission.accept(first)).toMatchObject({ outcome: 'replay' });
    expect(await accept({ sessionId })).toMatchObject({
      outcome: 'accepted',
      disposition: 'queued'
    });
    expect(await admission.listInputs(scope, sessionId)).toHaveLength(2);
  });

  it('waits durably without spending a one-shot quota, then resumes after restart', async () => {
    const sessionId = await idleSession();
    let now = T0;
    let runs = 0;
    const service = new SessionService({
      store: sessions,
      admission,
      now: () => now,
      execution: {
        preflight: async () => ({ ok: true }),
        submitRun: async (input) => {
          runs += 1;
          const runId = newEntityId();
          await insertLedgerRun(database, input.sessionId, runId);
          return { outcome: 'created', runId };
        },
        cancelRun: async () => true
      }
    });
    const engine = () =>
      new SessionGoalContinuation({
        store: sessions,
        goals: sessions,
        sessions: service,
        now: () => now
      });
    const goal = await engine().createGoal(scope, sessionId, {
      goalId: newEntityId(),
      actor,
      objective: 'Finish implementation',
      stopEpoch: 0,
      nextWake: now,
      quota: { maxWakes: 1, maxElapsedMs: 60_000 },
      now
    });
    script.liveRoot = true;
    expect(await engine().wakeDue()).toEqual([{ goalId: goal.id, outcome: 'waiting_for_idle' }]);
    expect(await sessions.getGoal(scope, sessionId, goal.id)).toMatchObject({
      status: 'active',
      nextWake: after(30_000)
    });
    expect(await admission.listInputs(scope, sessionId)).toHaveLength(0);
    expect(runs).toBe(0);
    // Reopen the actual SQLite file: the waiting state is not in the engine's memory.
    await database.close();
    database = await SqliteDatabase.open(join(directory, 'owner.db'));
    sessions = await openSqliteSessionStore(database);
    admission = localSessionAdmission(database, runPort(script));
    const resumedService = new SessionService({
      store: sessions,
      admission,
      now: () => now,
      execution: {
        preflight: async () => ({ ok: true }),
        submitRun: async (input) => {
          runs += 1;
          const runId = newEntityId();
          await insertLedgerRun(database, input.sessionId, runId);
          return { outcome: 'created', runId };
        },
        cancelRun: async () => true
      }
    });
    const resumed = new SessionGoalContinuation({
      store: sessions,
      goals: sessions,
      sessions: resumedService,
      now: () => now
    });
    now = after(29_999);
    expect(await resumed.wakeDue()).toEqual([]);
    script.liveRoot = false;
    now = after(30_000);
    expect(await resumed.wakeDue()).toEqual([{ goalId: goal.id, outcome: 'woken' }]);
    expect(runs).toBe(1);
    expect(await sessions.getGoal(scope, sessionId, goal.id)).toMatchObject({
      status: 'budget_exhausted'
    });
    expect(
      (await sessions.listEvents(scope, sessionId, {})).events.filter(
        (event) => event.type === 'goal.woken'
      )
    ).toHaveLength(1);
  });
});

it('resumes paused admission atomically when a human sends another message', async () => {
  const first = await accept();
  if (first.outcome !== 'accepted') throw new Error('acceptance required');
  const scope = { tenantId: 'tenant-a' };
  expect(await sessions.bumpStopEpoch(scope, first.sessionId, 0, after(1000), true)).toMatchObject({
    outcome: 'bumped'
  });
  expect((await sessions.getSession(scope, first.sessionId))?.dispatchPaused).toBe(true);
  const next = await accept({ sessionId: first.sessionId, now: after(2000) });
  expect(next.outcome).toBe('accepted');
  expect((await sessions.getSession(scope, first.sessionId))?.dispatchPaused).toBe(false);
});

it('rejects repeatedly unclaimed delivery failures and lets the next input advance', async () => {
  const first = await accept();
  if (first.outcome !== 'accepted') throw new Error('acceptance required');
  const scope = { tenantId: 'tenant-a' };
  for (let attempt = 1; attempt <= 5; attempt++) {
    expect(
      await admission.requeueIfUnclaimed(
        scope,
        first.sessionId,
        first.inputId,
        after(1000 + attempt),
        'missing_service'
      )
    ).toBe(true);
    if (attempt < 5)
      expect(
        await admission.claimNextQueued(
          scope,
          first.sessionId,
          'unbound',
          'request',
          after(1100 + attempt)
        )
      ).not.toBeNull();
  }
  expect(await admission.getInput(scope, first.sessionId, first.inputId)).toMatchObject({
    status: 'rejected',
    blockedReason: 'delivery_attempt_5:missing_service'
  });
  expect(await accept({ sessionId: first.sessionId, now: after(2000) })).toMatchObject({
    outcome: 'accepted',
    disposition: 'scheduled'
  });
});

it('preserves an unclaimed transport failure beyond five attempts and keeps backoff across host restart', async () => {
  const first = await accept();
  if (first.outcome !== 'accepted') throw new Error('acceptance required');
  const scope = { tenantId: 'tenant-a' };
  let time = 1000;
  for (let attempt = 1; attempt <= 7; attempt++) {
    expect(
      await admission.requeueIfUnclaimed(
        scope,
        first.sessionId,
        first.inputId,
        after(time),
        'delivery_unavailable'
      )
    ).toBe(true);
    expect(await admission.getInput(scope, first.sessionId, first.inputId)).toMatchObject({
      status: 'queued',
      blockedReason: `delivery_attempt_${attempt}:delivery_unavailable`
    });
    if (attempt === 5) {
      await database.close();
      database = await SqliteDatabase.open(join(directory, 'owner.db'));
      admission = localSessionAdmission(database, runPort(script));
    }
    const delay = Math.min(60000, 1000 * 2 ** (attempt - 1));
    expect(
      await admission.claimNextQueued(
        scope,
        first.sessionId,
        'unbound',
        'request',
        after(time + delay - 1)
      )
    ).toBeNull();
    const claimed = await admission.claimNextQueued(
      scope,
      first.sessionId,
      'unbound',
      'request',
      after(time + delay)
    );
    expect(claimed?.input.id).toBe(first.inputId);
    time += delay;
  }
  await admission.markInputEvidence(
    scope,
    first.sessionId,
    first.inputId,
    'runtime_received',
    {},
    after(time + 1)
  );
  expect(await admission.getInput(scope, first.sessionId, first.inputId)).toMatchObject({
    status: 'runtime_received'
  });
  expect(await database.query('SELECT id FROM session_inputs')).toMatchObject({
    rows: [{ id: first.inputId }]
  });
});

it('moves queued input into the live run atomically, retains attachments and survives a lost response', async () => {
  const first = await accept({
    kind: 'queue',
    content: { text: 'next call' },
    attachmentVersionIds: ['attachment']
  });
  if (first.outcome !== 'accepted') throw new Error(first.outcome);
  const other = await accept({ sessionId: first.sessionId, kind: 'queue' });
  if (other.outcome !== 'accepted') throw new Error(other.outcome);
  const ports = runPort(script);
  ports.liveRootRun = async () => ({ runId: 'running', status: 'running' });
  const store = localSessionAdmission(database, ports);
  const scope = { tenantId: 'tenant-a' };
  const before = await store.getInput(scope, first.sessionId, first.inputId);
  const intent = {
    controlToken: 'append-queue-sqlite',
    sessionId: first.sessionId,
    tenantId: 'tenant-a',
    actorType: 'human' as const,
    actorId: 'user-1',
    action: 'steer_queued' as const,
    inputId: first.inputId,
    targetRunId: 'running',
    steerAuthorityCeiling: { executionBinding: { model: 'current-model' } },
    expectedControlRevision: (await sessions.getSession(scope, first.sessionId))!.controlRevision,
    scope: 'session' as const,
    now: after(2000)
  };
  const result = await store.applyControl(intent);
  expect(result).toMatchObject({ outcome: 'steered', runId: 'running', runIds: [] });
  expect(await localSessionAdmission(database, ports).applyControl(intent)).toEqual(result);
  expect(await store.getInput(scope, first.sessionId, first.inputId)).toMatchObject({
    ...before,
    kind: 'steer',
    status: 'accepted',
    targetRunId: 'running',
    authorityCeiling: intent.steerAuthorityCeiling,
    updatedAt: after(2000)
  });
  expect(await store.getInput(scope, first.sessionId, other.inputId)).toMatchObject({
    status: 'queued'
  });
  ports.liveRootRun = async () => null;
  expect(
    await store.applyControl({
      ...intent,
      controlToken: 'target-ended',
      inputId: other.inputId,
      expectedControlRevision: result.controlRevision
    })
  ).toMatchObject({ outcome: 'steer_target_settled' });
  expect(await store.getInput(scope, first.sessionId, other.inputId)).toMatchObject({
    status: 'queued'
  });
});

const queuedTexts = ['first', 'send now', 'last'] as const;
const controlOf = (first: { sessionId: string }, action: 'send_queued' | 'reorder_queued') => ({
  controlToken: `${action}-sqlite`,
  sessionId: first.sessionId,
  tenantId: 'tenant-a',
  actorType: 'human' as const,
  actorId: 'user-1',
  action,
  inputId: '',
  expectedControlRevision: 0,
  scope: 'session' as const,
  now: after(2000)
});
/** Settles a claimed input so the next one can leave the queue. */
const settleClaimed = (
  store: LocalSessionAdmission,
  sessionId: string,
  inputId: string,
  at: number
) =>
  store.markInputEvidence(
    { tenantId: 'tenant-a' },
    sessionId,
    inputId,
    'runtime_received',
    {},
    after(at)
  );

it('sends a queued message now: it leads the queue, interrupts the task and replays a lost response', async () => {
  const first = await accept({ kind: 'queue', content: { text: queuedTexts[0] } });
  if (first.outcome !== 'accepted') throw new Error(first.outcome);
  const second = await accept({
    sessionId: first.sessionId,
    kind: 'queue',
    content: { text: queuedTexts[1] }
  });
  const third = await accept({
    sessionId: first.sessionId,
    kind: 'queue',
    content: { text: queuedTexts[2] }
  });
  if (second.outcome !== 'accepted' || third.outcome !== 'accepted')
    throw new Error('queue failed');
  const ports = runPort(script);
  ports.liveRootRun = async () => ({ runId: 'running', status: 'running' });
  ports.liveRunIds = async (_tenantId, _sessionId, scope) =>
    scope === 'run' ? ['running'] : ['running', 'child'];
  const store = localSessionAdmission(database, ports);
  const scope = { tenantId: 'tenant-a' };
  const intent = {
    ...controlOf(first, 'send_queued'),
    inputId: second.inputId,
    targetRunId: 'running',
    expectedControlRevision: (await sessions.getSession(scope, first.sessionId))!.controlRevision
  };
  const result = await store.applyControl(intent);
  // The task yields, but the queue is not held.
  expect(result).toMatchObject({
    outcome: 'promoted',
    runId: 'running',
    runIds: ['running', 'child'],
    dispatchPaused: false
  });
  expect(await localSessionAdmission(database, ports).applyControl(intent)).toEqual(result);
  expect(await store.getInput(scope, first.sessionId, second.inputId)).toMatchObject({
    status: 'queued',
    queuePosition: -1
  });
  expect(await store.getInput(scope, first.sessionId, first.inputId)).toMatchObject({
    queuePosition: null
  });
  // Another task than the one the user saw is never interrupted.
  expect(
    await store.applyControl({
      ...intent,
      controlToken: 'other-task',
      inputId: third.inputId,
      targetRunId: 'another-run',
      expectedControlRevision: result.controlRevision
    })
  ).toMatchObject({ outcome: 'send_target_settled' });
  expect(await store.getInput(scope, first.sessionId, third.inputId)).toMatchObject({
    status: 'queued',
    queuePosition: null
  });
  // Only the sender moves their own message.
  expect(
    await store.applyControl({
      ...intent,
      controlToken: 'foreign',
      actorId: 'user-2',
      inputId: third.inputId,
      expectedControlRevision: result.controlRevision
    })
  ).toMatchObject({ outcome: 'permission_denied' });
  // Once the task settles the message sent now leaves first; the rest keep their order.
  ports.liveRootRun = async () => null;
  script.liveRoot = false;
  const left: unknown[] = [];
  for (const at of [3000, 4000, 5000]) {
    const claimed = await store.claimNextQueued(
      scope,
      first.sessionId,
      'run',
      `r-${at}`,
      after(at)
    );
    if (!claimed) break;
    left.push(claimed.input.content);
    await settleClaimed(store, first.sessionId, claimed.input.id, at);
  }
  expect(left).toEqual([{ text: 'send now' }, { text: 'first' }, { text: 'last' }]);
});

it('releases only the message sent now from a held queue', async () => {
  const first = await accept({ kind: 'queue', content: { text: 'held' } });
  if (first.outcome !== 'accepted') throw new Error(first.outcome);
  const second = await accept({
    sessionId: first.sessionId,
    kind: 'queue',
    content: { text: 'send now' }
  });
  if (second.outcome !== 'accepted') throw new Error(second.outcome);
  const store = localSessionAdmission(database, runPort(script));
  const scope = { tenantId: 'tenant-a' };
  const stopped = await store.applyControl({
    controlToken: 'hold-the-queue',
    sessionId: first.sessionId,
    tenantId: 'tenant-a',
    actorType: 'human',
    actorId: 'user-1',
    action: 'stop',
    inputId: null,
    expectedControlRevision: (await sessions.getSession(scope, first.sessionId))!.controlRevision,
    scope: 'session',
    now: after(1000)
  });
  expect(stopped).toMatchObject({ outcome: 'stopped', dispatchPaused: true });
  expect(
    await store.claimNextQueued(scope, first.sessionId, 'run', 'held', after(1500))
  ).toBeNull();
  // Without a running task there is nothing to interrupt; the message only moves ahead.
  expect(
    await store.applyControl({
      ...controlOf(first, 'send_queued'),
      controlToken: 'send-while-held',
      inputId: second.inputId,
      expectedControlRevision: stopped.controlRevision
    })
  ).toMatchObject({ outcome: 'promoted', runIds: [], dispatchPaused: true });
  expect(
    await store.applyControl({
      ...controlOf(first, 'reorder_queued'),
      controlToken: 'reorder-while-promoted',
      inputId: second.inputId,
      expectedControlRevision: stopped.controlRevision + 1
    })
  ).toMatchObject({ outcome: 'not_queued', controlRevision: stopped.controlRevision + 1 });
  expect(
    await store.claimNextQueued(scope, first.sessionId, 'run', 'sent-now', after(3000))
  ).toMatchObject({ input: { id: second.inputId, status: 'attached', queuePosition: -1 } });
  // Everything else keeps waiting for an explicit continue.
  await settleClaimed(store, first.sessionId, second.inputId, 3000);
  expect(
    await store.claimNextQueued(scope, first.sessionId, 'run', 'rest', after(4000))
  ).toBeNull();
  expect(await store.getInput(scope, first.sessionId, first.inputId)).toMatchObject({
    status: 'queued'
  });
});

it('moves a queued message by hand and keeps later sends behind the moved ones', async () => {
  const first = await accept({ kind: 'queue', content: { text: 'first' } });
  if (first.outcome !== 'accepted') throw new Error(first.outcome);
  const second = await accept({
    sessionId: first.sessionId,
    kind: 'queue',
    content: { text: 'second' }
  });
  const third = await accept({
    sessionId: first.sessionId,
    kind: 'queue',
    content: { text: 'third' }
  });
  if (second.outcome !== 'accepted' || third.outcome !== 'accepted')
    throw new Error('queue failed');
  const store = localSessionAdmission(database, runPort(script));
  const scope = { tenantId: 'tenant-a' };
  const intent = {
    ...controlOf(first, 'reorder_queued'),
    inputId: third.inputId,
    beforeInputId: second.inputId,
    expectedControlRevision: (await sessions.getSession(scope, first.sessionId))!.controlRevision
  };
  expect(await store.applyControl(intent)).toMatchObject({ outcome: 'reordered', runIds: [] });
  expect(await localSessionAdmission(database, runPort(script)).applyControl(intent)).toEqual(
    expect.objectContaining({ outcome: 'reordered' })
  );
  // An anchor that is no longer queued leaves the queue untouched.
  expect(
    await store.applyControl({
      ...intent,
      controlToken: 'missing-anchor',
      inputId: first.inputId,
      beforeInputId: 'gone',
      expectedControlRevision: intent.expectedControlRevision + 1
    })
  ).toMatchObject({ outcome: 'not_queued' });
  const later = await accept({
    sessionId: first.sessionId,
    kind: 'queue',
    content: { text: 'later send' }
  });
  if (later.outcome !== 'accepted') throw new Error(later.outcome);
  const left: unknown[] = [];
  for (const at of [3000, 4000, 5000, 6000]) {
    const claimed = await store.claimNextQueued(
      scope,
      first.sessionId,
      'run',
      `r-${at}`,
      after(at)
    );
    if (!claimed) break;
    left.push(claimed.input.content);
    await settleClaimed(store, first.sessionId, claimed.input.id, at);
  }
  expect(left).toEqual([
    { text: 'first' },
    { text: 'third' },
    { text: 'second' },
    { text: 'later send' }
  ]);
});
