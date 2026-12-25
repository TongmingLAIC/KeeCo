/**
 * US03 (docs/runtime/UNIFIED-SESSION-CONTRACTS.md §4): PgSessionAdmission against
 * a throwaway schema with migration 0164 applied, sharing the pool with
 * SqlSessionStore exactly like production wiring. The token-locked accept
 * transaction, dispositions decided against real agent_runs rows, the input
 * evidence state machine, queue claiming, and control idempotency.
 *
 * WRITTEN, NOT RUN — the unified verification phase executes these
 * against a throwaway schema; the suite skips silently without
 * .local/test-database.yaml.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import type { Pool } from 'pg';
import { createPool, migrate } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  PgSessionAdmission,
  SessionRunProjection,
  pgSessionStore,
  type SqlSessionStore
} from '@keeco/session';
import type { AcceptSubmissionInput, SessionActorRef } from '@keeco/session';
import {
  applyCurrentSessionColumns,
  dropCurrentSessionColumns
} from './helpers/legacy-session-schema.js';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function freshSchema(throughVersion?: string): Promise<Pool> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `session_admission_${randomBytes(8).toString('hex')}`;
  const database = { ...config.database, schema };
  const pool = createPool(database, () => {});
  cleanup.push(async () => {
    try {
      await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await pool.end();
    }
  });
  await migrate(
    pool,
    resolve('migrations'),
    schema,
    throughVersion ? { throughVersion } : undefined
  );
  // The current session store selects columns the pinned schema predates.
  if (throughVersion) await applyCurrentSessionColumns(pool);
  return pool;
}

/** Minimal agent_runs ledger row (schema from 0002 + later ALTERs). */
async function insertRun(
  pool: Pool,
  runId: string,
  status: string,
  tenantId = 'tenant-a',
  workspaceId = 'ws-1'
): Promise<void> {
  await pool.query(
    `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
                             idempotency_digest, status, input, budget, usage,
                             lease_generation, barrier, driver_state, created_at, updated_at)
     VALUES ($1, $2, $3, 'test', $4, $5, $6, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
             1, 'null'::jsonb, 'null'::jsonb, now(), now())`,
    [runId, tenantId, workspaceId, `key-${runId}`, `digest-${runId}`, status]
  );
}

const TENANT = 'tenant-a';
const WORKSPACE = 'ws-1';
const scope = { tenantId: TENANT };

const actor: SessionActorRef = {
  type: 'human',
  id: 'u1',
  authorityCeiling: { tenantId: TENANT, workspaceId: WORKSPACE }
};

const digestOf = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

interface Ctx {
  pool: Pool;
  store: SqlSessionStore;
  admission: PgSessionAdmission;
}

async function ctx(): Promise<Ctx> {
  const pool = await freshSchema();
  return { pool, store: pgSessionStore(pool), admission: new PgSessionAdmission(pool) };
}

async function newToken(c: Ctx): Promise<string> {
  const draft = await c.admission.createDraft(TENANT, 'u1', 60 * 60 * 1000, new Date());
  return draft.submissionToken;
}

function acceptInput(
  token: string,
  overrides: Partial<AcceptSubmissionInput> = {}
): AcceptSubmissionInput {
  const content = overrides.content ?? '你好';
  return {
    tenantId: TENANT,
    workspaceId: WORKSPACE,
    actor,
    submissionToken: token,
    payloadDigest: digestOf({ token, content, kind: overrides.kind ?? 'advance' }),
    ...(overrides.sessionId === undefined ? {} : { sessionId: overrides.sessionId }),
    kind: overrides.kind ?? 'advance',
    ...(overrides.targetRunId === undefined ? {} : { targetRunId: overrides.targetRunId }),
    ...(overrides.expectedControlRevision === undefined
      ? {}
      : { expectedControlRevision: overrides.expectedControlRevision }),
    content,
    attachmentVersionIds: overrides.attachmentVersionIds ?? [],
    now: new Date(),
    ...overrides
  };
}

/** Create a session through the realistic path (first accept) and return its id. */
async function acceptedSession(c: Ctx): Promise<string> {
  const accepted = await c.admission.accept(acceptInput(await newToken(c)));
  expect(accepted.outcome).toBe('accepted');
  if (accepted.outcome === 'accepted') {
    // Storage fixture: the introductory input is fully consumed before
    // individual queue/evidence scenarios begin.
    await c.admission.markInputEvidence(
      scope,
      accepted.sessionId,
      accepted.inputId,
      'runtime_received',
      { claim: { claimedByRun: 'fixture-intro' } },
      new Date()
    );
    await c.admission.markInputEvidence(
      scope,
      accepted.sessionId,
      accepted.inputId,
      'applied',
      {},
      new Date()
    );
    await c.admission.markInputEvidence(
      scope,
      accepted.sessionId,
      accepted.inputId,
      'processed',
      {},
      new Date()
    );
  }
  return accepted.outcome === 'accepted' ? accepted.sessionId : '';
}

describePg('PgSessionAdmission (US03 admission, evidence, control)', () => {
  it('records failed/canceled inputs honestly and queues unadopted steer on settlement', async () => {
    const c = await ctx();
    for (const status of ['failed', 'canceled'] as const) {
      const accepted = await c.admission.accept(acceptInput(await newToken(c)));
      if (accepted.outcome !== 'accepted') throw new Error('not accepted');
      await c.admission.markInputEvidence(
        scope,
        accepted.sessionId,
        accepted.inputId,
        'runtime_received',
        { claim: { claimedByRun: status } },
        new Date()
      );
      await new SessionRunProjection(c).projectRunSettlement(
        scope,
        accepted.sessionId,
        { runId: status, runRole: 'root', status, sourceInputSeq: 1, answeringInputSeq: 1 },
        new Date()
      );
      expect(
        (await c.admission.getInput(scope, accepted.sessionId, accepted.inputId))?.status
      ).toBe(status);
    }
    const sessionId = await acceptedSession(c);
    const targetRunId = newEntityId();
    await insertRun(c.pool, targetRunId, 'running');
    await c.store.bindRun(scope, { sessionId, runId: targetRunId, runRole: 'root' }, new Date());
    const steer = await c.admission.accept(
      acceptInput(await newToken(c), {
        sessionId,
        kind: 'steer',
        targetRunId
      })
    );
    if (steer.outcome !== 'accepted') throw new Error('steer not accepted');
    await new SessionRunProjection(c).projectRunSettlement(
      scope,
      sessionId,
      { runId: targetRunId, runRole: 'root', status: 'succeeded', adoptedSteerInputIds: [] },
      new Date()
    );
    expect(await c.admission.getInput(scope, sessionId, steer.inputId)).toMatchObject({
      status: 'queued',
      kind: 'queue',
      targetRunId: null,
      claim: null
    });
  });
  it('accept creates the session, allocates consecutive seqs and stores the exact receipt', async () => {
    const c = await ctx();
    const token = await newToken(c);
    expect(await c.admission.draftIsLive(TENANT, 'u1', token, new Date())).toBe(true);
    const first = await c.admission.accept(acceptInput(token));
    expect(first).toMatchObject({ outcome: 'accepted', inputSeq: 1, disposition: 'scheduled' });
    if (first.outcome !== 'accepted') return;
    // The draft is consumed exactly once.
    expect(await c.admission.draftIsLive(TENANT, 'u1', token, new Date())).toBe(false);
    // Session + owner membership + first event all landed in the same commit.
    const session = await c.store.getSession(scope, first.sessionId);
    expect(session?.lifecycle).toBe('open');
    expect(
      (await c.store.listMemberships(scope, first.sessionId)).map((m) => m.principalId)
    ).toContain('u1');
    const events = await c.store.listEvents(scope, first.sessionId, { afterSeq: -1 });
    expect(events.events.map((e) => [e.seq, e.type])).toEqual([[0, 'input.accepted']]);
    // Token-based recovery returns the exact receipt.
    expect(await c.admission.getSubmission(TENANT, 'u1', token)).toMatchObject({
      status: 'accepted',
      sessionId: first.sessionId,
      inputId: first.inputId
    });
    // The SECOND accept on the existing session allocates input seq 2 (the
    // next_input_seq column stores the next seq to allocate, not the last).
    const second = await c.admission.accept(
      acceptInput(await newToken(c), { sessionId: first.sessionId })
    );
    expect(second).toMatchObject({ outcome: 'accepted', inputSeq: 2 });
    expect(await c.store.eventHead(scope, first.sessionId)).toBe(1);
  });

  it('queues inputs while a mainline run is live and preserves the queued head after settlement', async () => {
    const c = await ctx();
    const sessionId = await acceptedSession(c);
    const run1 = newEntityId();
    await insertRun(c.pool, run1, 'running');
    expect(
      (await c.store.bindRun(scope, { sessionId, runId: run1, runRole: 'root' }, new Date()))
        .outcome
    ).toBe('bound');
    expect(await c.admission.liveRootRun(scope, sessionId)).toMatchObject({
      runId: run1,
      status: 'running'
    });
    const queued = await c.admission.accept(acceptInput(await newToken(c), { sessionId }));
    expect(queued).toMatchObject({ outcome: 'accepted', disposition: 'queued' });
    if (queued.outcome !== 'accepted') return;
    expect((await c.admission.getInput(scope, sessionId, queued.inputId))?.status).toBe('queued');
    // Terminal mainline frees the slot for the earlier queued input.
    await c.pool.query(`UPDATE agent_runs SET status = 'succeeded' WHERE id = $1`, [run1]);
    expect(await c.admission.liveRootRun(scope, sessionId)).toBeNull();
    const scheduled = await c.admission.accept(acceptInput(await newToken(c), { sessionId }));
    expect(scheduled).toMatchObject({ outcome: 'accepted', disposition: 'queued' });
    expect(
      (await c.admission.claimNextQueued(scope, sessionId, 'next', 'resume', new Date()))?.input.id
    ).toBe(queued.inputId);
    // A canceling run still holds the slot.
    const run2 = newEntityId();
    await insertRun(c.pool, run2, 'canceling');
    await c.store.bindRun(scope, { sessionId, runId: run2, runRole: 'continuation' }, new Date());
    const duringCancel = await c.admission.accept(acceptInput(await newToken(c), { sessionId }));
    expect(duringCancel).toMatchObject({ outcome: 'accepted', disposition: 'queued' });
  });

  it('steer validates the exact target run against the ledger', async () => {
    const c = await ctx();
    const sessionId = await acceptedSession(c);
    // Missing target.
    expect(
      (await c.admission.accept(acceptInput(await newToken(c), { sessionId, kind: 'steer' })))
        .outcome
    ).toBe('target_settled');
    // Unknown run.
    expect(
      (
        await c.admission.accept(
          acceptInput(await newToken(c), { sessionId, kind: 'steer', targetRunId: newEntityId() })
        )
      ).outcome
    ).toBe('target_settled');
    // Run bound to a different session.
    const otherSessionId = await acceptedSession(c);
    const foreign = newEntityId();
    await insertRun(c.pool, foreign, 'running');
    await c.store.bindRun(
      { tenantId: TENANT },
      { sessionId: otherSessionId, runId: foreign, runRole: 'root' },
      new Date()
    );
    expect(
      (
        await c.admission.accept(
          acceptInput(await newToken(c), { sessionId, kind: 'steer', targetRunId: foreign })
        )
      ).outcome
    ).toBe('target_settled');
    // This session's live run: stale control revision refuses.
    const own = newEntityId();
    await insertRun(c.pool, own, 'running');
    await c.store.bindRun(scope, { sessionId, runId: own, runRole: 'root' }, new Date());
    expect(
      (
        await c.admission.accept(
          acceptInput(await newToken(c), {
            sessionId,
            kind: 'steer',
            targetRunId: own,
            expectedControlRevision: 99
          })
        )
      ).outcome
    ).toBe('control_revision_conflict');
    // Valid steer binds pending with status accepted.
    const steer = await c.admission.accept(
      acceptInput(await newToken(c), { sessionId, kind: 'steer', targetRunId: own })
    );
    expect(steer).toMatchObject({ outcome: 'accepted', disposition: 'steer_pending' });
    if (steer.outcome !== 'accepted') return;
    expect((await c.admission.getInput(scope, sessionId, steer.inputId))?.status).toBe('accepted');
    // A terminal target is settled.
    await c.pool.query(`UPDATE agent_runs SET status = 'failed' WHERE id = $1`, [own]);
    expect(
      (
        await c.admission.accept(
          acceptInput(await newToken(c), { sessionId, kind: 'steer', targetRunId: own })
        )
      ).outcome
    ).toBe('target_settled');
  });

  it('serializes same-token submits: replay, digest conflict, draft invalid', async () => {
    const c = await ctx();
    const token = await newToken(c);
    const first = await c.admission.accept(acceptInput(token));
    expect(first.outcome).toBe('accepted');
    // Same digest → exact receipt replay.
    const replay = await c.admission.accept(acceptInput(token));
    expect(replay.outcome).toBe('replay');
    if (replay.outcome !== 'replay' || first.outcome !== 'accepted') return;
    expect(replay.inputId).toBe(first.inputId);
    expect(replay.receipt.inputSeq).toBe(first.inputSeq);
    // Divergent payload under the same token → conflict, nothing written.
    const conflict = await c.admission.accept(
      acceptInput(token, {
        content: 'different',
        payloadDigest: digestOf({ token, divergent: true })
      })
    );
    expect(conflict.outcome).toBe('submission_conflict');
    // Unknown/expired tokens never land.
    expect((await c.admission.accept(acceptInput(newEntityId()))).outcome).toBe('draft_invalid');
    const ttl = await c.admission.createDraft(TENANT, 'u1', -1000, new Date());
    expect((await c.admission.accept(acceptInput(ttl.submissionToken))).outcome).toBe(
      'draft_invalid'
    );
    expect(await c.admission.draftIsLive(TENANT, 'u1', ttl.submissionToken, new Date())).toBe(
      false
    );
    // Tokens are per-actor: another actor's token is unknown here.
    expect(await c.admission.getSubmission(TENANT, 'u2', token)).toBeNull();
  });

  it('claims the queue in order, requeues unclaimed inputs, withdraws queued ones', async () => {
    const c = await ctx();
    const sessionId = await acceptedSession(c);
    const run1 = newEntityId();
    await insertRun(c.pool, run1, 'running');
    await c.store.bindRun(scope, { sessionId, runId: run1, runRole: 'root' }, new Date());
    const q1 = await c.admission.accept(acceptInput(await newToken(c), { sessionId }));
    const q2 = await c.admission.accept(acceptInput(await newToken(c), { sessionId }));
    expect([q1, q2].map((r) => (r.outcome === 'accepted' ? r.inputSeq : -1))).toEqual([2, 3]);
    expect(
      await c.admission.claimNextQueued(scope, sessionId, 'run-next', 'resume:test', new Date())
    ).toBeNull();
    await c.pool.query(`UPDATE agent_runs SET status = 'succeeded' WHERE id = $1`, [run1]);
    const firstClaim = await c.admission.claimNextQueued(
      scope,
      sessionId,
      'run-next',
      'resume:test',
      new Date()
    );
    expect(firstClaim?.input.inputSeq).toBe(2);
    expect((await c.admission.getInput(scope, sessionId, firstClaim!.input.id))?.status).toBe(
      'attached'
    );
    expect(firstClaim?.claim).toMatchObject({
      claimedByRun: 'run-next',
      requestRef: 'resume:test'
    });
    expect(
      await c.admission.claimNextQueued(scope, sessionId, 'run-next', 'resume:test', new Date())
    ).toBeNull();
    await c.admission.markInputEvidence(
      scope,
      sessionId,
      firstClaim!.input.id,
      'runtime_received',
      {},
      new Date()
    );
    await c.admission.markInputEvidence(
      scope,
      sessionId,
      firstClaim!.input.id,
      'applied',
      {},
      new Date()
    );
    await c.admission.markInputEvidence(
      scope,
      sessionId,
      firstClaim!.input.id,
      'processed',
      {},
      new Date()
    );
    const secondClaim = await c.admission.claimNextQueued(
      scope,
      sessionId,
      'run-next',
      'resume:test',
      new Date()
    );
    expect(secondClaim?.input.inputSeq).toBe(3);
    expect(
      await c.admission.claimNextQueued(scope, sessionId, 'run-next', 'resume:test', new Date())
    ).toBeNull();
    // requeueIfUnclaimed only touches accepted-but-unclaimed inputs.
    const scheduled = { inputId: secondClaim!.input.id };
    expect(
      await c.admission.requeueIfUnclaimed(scope, sessionId, scheduled.inputId, new Date())
    ).toBe(true);
    expect((await c.admission.getInput(scope, sessionId, scheduled.inputId))?.status).toBe(
      'queued'
    );
    expect(
      await c.admission.requeueIfUnclaimed(scope, sessionId, scheduled.inputId, new Date())
    ).toBe(false);
    // Withdraw: exactly once, then not_queued; unknown ids are not_found.
    expect(
      await c.admission.withdrawQueuedInput(scope, sessionId, scheduled.inputId, new Date())
    ).toBe('withdrawn');
    expect(
      await c.admission.withdrawQueuedInput(scope, sessionId, scheduled.inputId, new Date())
    ).toBe('not_queued');
    expect(await c.admission.withdrawQueuedInput(scope, sessionId, newEntityId(), new Date())).toBe(
      'not_found'
    );
  });

  it('markInputEvidence enforces the strict transition machine', async () => {
    const c = await ctx();
    const sessionId = await acceptedSession(c);
    const scheduled = await c.admission.accept(acceptInput(await newToken(c), { sessionId }));
    if (scheduled.outcome !== 'accepted') throw new Error('expected accepted');
    const inputId = scheduled.inputId;
    // accepted → runtime_received (with claim) → applied → processed.
    expect(
      await c.admission.markInputEvidence(
        scope,
        sessionId,
        inputId,
        'runtime_received',
        { claim: { claimedByRun: 'r1', requestRef: 't' } },
        new Date()
      )
    ).toBe(true);
    expect((await c.admission.getInput(scope, sessionId, inputId))?.claim).toMatchObject({
      claimedByRun: 'r1'
    });
    expect(
      await c.admission.markInputEvidence(
        scope,
        sessionId,
        inputId,
        'runtime_received',
        {},
        new Date()
      )
    ).toBe(false);
    expect(
      await c.admission.markInputEvidence(scope, sessionId, inputId, 'applied', {}, new Date())
    ).toBe(true);
    expect(
      await c.admission.markInputEvidence(scope, sessionId, inputId, 'processed', {}, new Date())
    ).toBe(true);
    // Terminal states absorb no further transitions.
    expect(
      await c.admission.markInputEvidence(
        scope,
        sessionId,
        inputId,
        'rejected',
        { blockedReason: 'late' },
        new Date()
      )
    ).toBe(false);
    // accepted → blocked is ILLEGAL (blocked only from attached/runtime_received/applied).
    const second = await c.admission.accept(acceptInput(await newToken(c), { sessionId }));
    if (second.outcome !== 'accepted') throw new Error('expected accepted');
    expect(
      await c.admission.markInputEvidence(
        scope,
        sessionId,
        second.inputId,
        'blocked',
        { blockedReason: 'x' },
        new Date()
      )
    ).toBe(false);
    expect(
      await c.admission.markInputEvidence(
        scope,
        sessionId,
        second.inputId,
        'rejected',
        { blockedReason: 'refused' },
        new Date()
      )
    ).toBe(true);
    expect((await c.admission.getInput(scope, sessionId, second.inputId))?.blockedReason).toBe(
      'refused'
    );
    // Context inputs attach directly; applied is not reachable from attached.
    const contextInput = await c.admission.accept(
      acceptInput(await newToken(c), { sessionId, kind: 'context' })
    );
    if (contextInput.outcome !== 'accepted') throw new Error('expected accepted');
    expect((await c.admission.getInput(scope, sessionId, contextInput.inputId))?.status).toBe(
      'attached'
    );
    expect(
      await c.admission.markInputEvidence(
        scope,
        sessionId,
        contextInput.inputId,
        'applied',
        {},
        new Date()
      )
    ).toBe(false);
    expect(
      await c.admission.markInputEvidence(
        scope,
        sessionId,
        contextInput.inputId,
        'runtime_received',
        {},
        new Date()
      )
    ).toBe(true);
  });

  it('records and settles controls idempotently by controlToken', async () => {
    const c = await ctx();
    const sessionId = await acceptedSession(c);
    const base = {
      controlToken: 'ctl-1',
      sessionId,
      tenantId: TENANT,
      actorType: 'human' as const,
      actorId: 'u1',
      action: 'cancel_queued' as const,
      expectedControlRevision: 0,
      now: new Date()
    };
    expect(await c.admission.beginControl(base)).toMatchObject({ outcome: 'recorded' });
    // Duplicate before settlement reports the not-yet-known result honestly.
    expect(await c.admission.beginControl(base)).toEqual({
      outcome: 'duplicate',
      result: { outcome: 'unknown', runId: null }
    });
    await c.admission.settleControl(
      TENANT,
      'ctl-1',
      'acknowledged',
      { outcome: 'withdrawn', runId: null },
      new Date()
    );
    expect(await c.admission.beginControl(base)).toEqual({
      outcome: 'duplicate',
      result: { outcome: 'withdrawn', runId: null }
    });
    // The settled row is durable.
    const row = await c.pool.query(
      `SELECT outcome, result FROM session_controls WHERE control_token = 'ctl-1'`
    );
    expect(row.rows[0]).toMatchObject({ outcome: 'acknowledged' });
  });

  it('keeps the historical migration re-runnable before its source tables retire', async () => {
    const pool = await freshSchema('0202');
    const sql = await readFile(resolve('migrations/0164_unified_sessions.sql'), 'utf8');
    await pool.query(sql);
    const { rows } = await pool.query('SELECT current_schema() AS name');
    await dropCurrentSessionColumns(pool);
    await migrate(pool, resolve('migrations'), rows[0].name);
    const admission = new PgSessionAdmission(pool);
    const draft = await admission.createDraft(TENANT, 'u1', 60 * 1000, new Date());
    const accepted = await admission.accept(acceptInput(draft.submissionToken));
    expect(accepted).toMatchObject({ outcome: 'accepted', inputSeq: 1 });
  });
});

describePg('queued input edits', () => {
  it('preserves structured content, attachments and order, and replays an edit exactly once', async () => {
    const c = await ctx();
    const accepted = await c.admission.accept(
      acceptInput(await newToken(c), {
        kind: 'queue',
        content: { text: 'before', extra: 'retain' },
        attachmentVersionIds: ['attachment']
      })
    );
    if (accepted.outcome !== 'accepted') throw new Error('Admission failed');
    const before = await c.admission.getInput(scope, accepted.sessionId, accepted.inputId);
    const intent = {
      controlToken: 'queue-edit-test',
      sessionId: accepted.sessionId,
      tenantId: TENANT,
      actorType: actor.type,
      actorId: actor.id,
      action: 'edit_queued' as const,
      inputId: accepted.inputId,
      text: 'after',
      expectedControlRevision: accepted.controlRevision,
      scope: 'session' as const,
      now: new Date()
    };
    const result = await c.admission.applyControl(intent);
    expect(result.outcome).toBe('edited');
    expect(await c.admission.applyControl(intent)).toEqual(result);
    expect(await c.admission.applyControl({ ...intent, text: 'different' })).toMatchObject({
      outcome: 'rejected'
    });
    expect(await c.admission.getInput(scope, accepted.sessionId, accepted.inputId)).toMatchObject({
      ...before,
      content: { text: 'after', extra: 'retain' },
      updatedAt: expect.any(Date)
    });
    expect(
      await c.admission.applyControl({ ...intent, controlToken: 'queue-edit-stale' })
    ).toMatchObject({ outcome: 'control_revision_conflict' });
  });
});

describePg('atomic debug admission capacity (PostgreSQL)', () => {
  it('bounds a user queue across sessions, allows other users and preserves retry receipts', async () => {
    const c = await ctx();
    const inputs = await Promise.all(
      Array.from({ length: 40 }, async () => acceptInput(await newToken(c)))
    );
    const outcomes = await Promise.all(inputs.map((input) => c.admission.accept(input)));
    expect(outcomes.filter((row) => row.outcome === 'accepted')).toHaveLength(32);
    expect(outcomes.filter((row) => row.outcome === 'queue_capacity_exceeded')).toHaveLength(8);
    const index = outcomes.findIndex((row) => row.outcome === 'accepted'),
      winner = outcomes[index]!;
    expect((await c.admission.accept(inputs[index]!)).outcome).toBe('replay');
    const secondActor = { ...actor, id: newEntityId() };
    const draft = await c.admission.createDraft(TENANT, secondActor.id, 60_000, new Date());
    expect(
      (await c.admission.accept(acceptInput(draft.submissionToken, { actor: secondActor }))).outcome
    ).toBe('accepted');
    if (winner.outcome !== 'accepted') throw new Error('missing winner');
    await c.admission.markInputEvidence(
      scope,
      winner.sessionId,
      winner.inputId,
      'rejected',
      {},
      new Date()
    );
    const retry = inputs[outcomes.findIndex((row) => row.outcome === 'queue_capacity_exceeded')]!;
    expect((await c.admission.accept(retry)).outcome).toBe('accepted');
  });
  it('serializes concurrent tabs before run creation and preserves replay and normal capacity', async () => {
    const c = await ctx();
    const tokens = await Promise.all(Array.from({ length: 6 }, () => newToken(c)));
    const debugActor = {
      ...actor,
      authorityCeiling: {
        ...(actor.authorityCeiling as object),
        executionBinding: { agentDebug: { agentId: newEntityId() } }
      }
    };
    const inputs = tokens.map((token) =>
      acceptInput(token, { actor: debugActor, debugRunLimit: 1 })
    );
    const outcomes = await Promise.all(inputs.map((input) => c.admission.accept(input)));
    const winner = outcomes.findIndex((result) => result.outcome === 'accepted');
    expect(outcomes.filter((result) => result.outcome === 'accepted')).toHaveLength(1);
    expect(outcomes.filter((result) => result.outcome === 'debug_quota_exceeded')).toHaveLength(5);
    expect((await c.admission.accept(inputs[winner]!)).outcome).toBe('replay');
    const losers = inputs.filter((_, index) => index !== winner);
    expect((await c.admission.accept({ ...losers[0]!, actor })).outcome).toBe('accepted');
    const accepted = outcomes[winner]!;
    if (accepted.outcome !== 'accepted') throw Error('accepted result expected');
    await c.admission.markInputEvidence(
      scope,
      accepted.sessionId,
      accepted.inputId,
      'rejected',
      {},
      new Date()
    );
    expect((await c.admission.accept(losers[1]!)).outcome).toBe('accepted');
  });
});

describePg('reviewed plan admission', () => {
  it('fences source state under the PostgreSQL Session lock and replays a successful approval', async () => {
    const c = await ctx();
    const first = await c.admission.accept(
      acceptInput(await newToken(c), {
        kind: 'context',
        actor: { ...actor, authorityCeiling: { executionOptions: { taskMode: 'plan' } } }
      })
    );
    if (first.outcome !== 'accepted') throw new Error(first.outcome);
    expect(
      (await c.admission.getInput(scope, first.sessionId, first.inputId))?.authorityCeiling
    ).toMatchObject({ planningProjectId: null });
    const session = (await c.store.getSession(scope, first.sessionId))!;
    const reviewedPlan = {
      sourceInputId: first.inputId,
      runId: newEntityId(),
      digest: 'a'.repeat(64),
      projectId: null,
      nextInputSeq: session.nextInputSeq,
      controlRevision: session.controlRevision,
      policyRevision: session.policyRevision
    };
    const request = acceptInput(await newToken(c), { sessionId: first.sessionId, reviewedPlan });
    for (const change of [
      { nextInputSeq: 100 },
      { policyRevision: 100 },
      { controlRevision: 100 },
      { projectId: newEntityId() }
    ]) {
      expect(
        await c.admission.accept({ ...request, reviewedPlan: { ...reviewedPlan, ...change } })
      ).toEqual({ outcome: 'plan_review_stale' });
      expect(
        await c.admission.draftIsLive(TENANT, actor.id, request.submissionToken, new Date())
      ).toBe(true);
    }
    expect(await c.admission.accept(request)).toMatchObject({
      outcome: 'accepted',
      disposition: 'scheduled'
    });
    expect(await c.admission.accept(request)).toMatchObject({ outcome: 'replay' });
  });
});

it('keeps transient delivery retry backoff and input identity after recreating the PostgreSQL admission owner', async () => {
  const c = await ctx();
  const accepted = await c.admission.accept(acceptInput(await newToken(c)));
  if (accepted.outcome !== 'accepted') throw new Error('acceptance required');
  let time = Date.now();
  for (let attempt = 1; attempt <= 7; attempt++) {
    expect(
      await c.admission.requeueIfUnclaimed(
        scope,
        accepted.sessionId,
        accepted.inputId,
        new Date(time),
        'delivery_unavailable'
      )
    ).toBe(true);
    if (attempt === 5) c.admission = new PgSessionAdmission(c.pool);
    const delay = Math.min(60000, 1000 * 2 ** (attempt - 1));
    expect(
      await c.admission.claimNextQueued(
        scope,
        accepted.sessionId,
        'next',
        'resume',
        new Date(time + delay - 1)
      )
    ).toBeNull();
    expect(
      (
        await c.admission.claimNextQueued(
          scope,
          accepted.sessionId,
          'next',
          'resume',
          new Date(time + delay)
        )
      )?.input.id
    ).toBe(accepted.inputId);
    time += delay;
  }
  expect(await c.admission.getInput(scope, accepted.sessionId, accepted.inputId)).toMatchObject({
    status: 'attached',
    blockedReason: 'delivery_attempt_7:delivery_unavailable'
  });
});

describePg('queued input append', () => {
  it('retains the input identity and attachments while atomically targeting the next model call', async () => {
    const c = await ctx();
    const sessionId = await acceptedSession(c);
    const runId = newEntityId();
    await insertRun(c.pool, runId, 'running');
    await c.store.bindRun(scope, { sessionId, runId, runRole: 'root' }, new Date());
    const queued = await c.admission.accept(
      acceptInput(await newToken(c), {
        sessionId,
        kind: 'queue',
        content: 'next model call',
        attachmentVersionIds: ['attachment']
      })
    );
    if (queued.outcome !== 'accepted') throw new Error(queued.outcome);
    const before = await c.admission.getInput(scope, sessionId, queued.inputId);
    const intent = {
      controlToken: 'append-queued-pg',
      sessionId,
      tenantId: TENANT,
      actorType: actor.type,
      actorId: actor.id,
      action: 'steer_queued' as const,
      inputId: queued.inputId,
      targetRunId: runId,
      steerAuthorityCeiling: {},
      expectedControlRevision: (await c.store.getSession(scope, sessionId))!.controlRevision,
      scope: 'session' as const,
      now: new Date()
    };
    const result = await c.admission.applyControl(intent);
    expect(result).toMatchObject({ outcome: 'steered', runId, runIds: [] });
    expect(await c.admission.applyControl(intent)).toEqual(result);
    expect(await c.admission.getInput(scope, sessionId, queued.inputId)).toMatchObject({
      ...before,
      kind: 'steer',
      status: 'accepted',
      targetRunId: runId,
      authorityCeiling: {},
      updatedAt: expect.any(Date)
    });
  });

  it('sends a message now, moves messages by hand and releases only that message from a held queue', async () => {
    const c = await ctx();
    const sessionId = await acceptedSession(c);
    const runId = newEntityId();
    await insertRun(c.pool, runId, 'running');
    await c.store.bindRun(scope, { sessionId, runId, runRole: 'root' }, new Date());
    const queued = ['first', 'send now', 'last'].map((text) => ({ text }));
    const accepted = [];
    for (const content of queued)
      accepted.push(
        await c.admission.accept(
          acceptInput(await newToken(c), { sessionId, kind: 'queue', content })
        )
      );
    if (accepted.some((result) => result.outcome !== 'accepted')) throw new Error('queue failed');
    const ids = accepted.map((result) => (result.outcome === 'accepted' ? result.inputId : ''));
    const control = {
      sessionId,
      tenantId: TENANT,
      actorType: actor.type,
      actorId: actor.id,
      scope: 'session' as const,
      now: new Date()
    };
    const claim = async () => {
      const claimed = await c.admission.claimNextQueued(
        scope,
        sessionId,
        'run-next',
        'resume:test',
        new Date()
      );
      if (!claimed) return null;
      await c.admission.markInputEvidence(
        scope,
        sessionId,
        claimed.input.id,
        'runtime_received',
        {},
        new Date()
      );
      return claimed.input.content;
    };
    // Send now: the running task yields and the message takes the lead.
    const sent = await c.admission.applyControl({
      ...control,
      controlToken: 'send-now-pg',
      action: 'send_queued',
      inputId: ids[1]!,
      targetRunId: runId,
      expectedControlRevision: (await c.store.getSession(scope, sessionId))!.controlRevision
    });
    expect(sent).toMatchObject({
      outcome: 'promoted',
      runId,
      runIds: [runId],
      dispatchPaused: false
    });
    expect(
      await c.admission.applyControl({
        ...control,
        controlToken: 'send-now-pg',
        action: 'send_queued',
        inputId: ids[1]!,
        targetRunId: runId,
        expectedControlRevision: (await c.store.getSession(scope, sessionId))!.controlRevision - 1
      })
    ).toEqual(sent);
    expect(await c.admission.getInput(scope, sessionId, ids[1]!)).toMatchObject({
      status: 'queued',
      queuePosition: -1
    });
    // Another task than the one the user saw is never interrupted.
    expect(
      await c.admission.applyControl({
        ...control,
        controlToken: 'other-task',
        action: 'send_queued',
        inputId: ids[2]!,
        targetRunId: newEntityId(),
        expectedControlRevision: sent.controlRevision
      })
    ).toMatchObject({ outcome: 'send_target_settled' });
    // Moving by hand: the last message passes the first; the one sent now keeps the lead.
    expect(
      await c.admission.applyControl({
        ...control,
        controlToken: 'move-pg',
        action: 'reorder_queued',
        inputId: ids[2]!,
        beforeInputId: ids[0],
        expectedControlRevision: sent.controlRevision
      })
    ).toMatchObject({ outcome: 'reordered', runIds: [] });
    expect(
      await c.admission.applyControl({
        ...control,
        controlToken: 'missing-anchor',
        action: 'reorder_queued',
        inputId: ids[0]!,
        beforeInputId: newEntityId(),
        expectedControlRevision: sent.controlRevision + 1
      })
    ).toMatchObject({ outcome: 'not_queued' });
    await c.pool.query(`UPDATE agent_runs SET status = 'succeeded' WHERE id = $1`, [runId]);
    expect([await claim(), await claim(), await claim(), await claim()]).toEqual([
      { text: 'send now' },
      { text: 'last' },
      { text: 'first' },
      null
    ]);
    // A held queue releases only the message sent now.
    const held = await c.admission.accept(
      acceptInput(await newToken(c), { sessionId, kind: 'queue', content: 'held' })
    );
    const released = await c.admission.accept(
      acceptInput(await newToken(c), { sessionId, kind: 'queue', content: 'send while held' })
    );
    if (held.outcome !== 'accepted' || released.outcome !== 'accepted')
      throw new Error('queue failed');
    const stopped = await c.admission.applyControl({
      ...control,
      controlToken: 'hold-pg',
      action: 'stop',
      inputId: null,
      expectedControlRevision: (await c.store.getSession(scope, sessionId))!.controlRevision
    });
    expect(stopped).toMatchObject({ outcome: 'target_settled', dispatchPaused: true });
    expect(await claim()).toBeNull();
    expect(
      await c.admission.applyControl({
        ...control,
        controlToken: 'send-held-pg',
        action: 'send_queued',
        inputId: released.inputId,
        expectedControlRevision: stopped.controlRevision
      })
    ).toMatchObject({ outcome: 'promoted', runIds: [], dispatchPaused: true });
    expect(
      await c.admission.applyControl({
        ...control,
        controlToken: 'reorder-while-promoted-pg',
        action: 'reorder_queued',
        inputId: released.inputId,
        expectedControlRevision: stopped.controlRevision + 1
      })
    ).toMatchObject({ outcome: 'not_queued', controlRevision: stopped.controlRevision + 1 });
    expect(await claim()).toEqual('send while held');
    // Everything else keeps waiting for an explicit continue.
    expect(await claim()).toBeNull();
    expect(await c.admission.getInput(scope, sessionId, held.inputId)).toMatchObject({
      status: 'queued'
    });
  });
});
