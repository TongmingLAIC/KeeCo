/**
 * P11 (V94 审批继续): durable bridged tool approvals on the REAL PostgreSQL
 * rows (agent_run_tool_approvals, migration 0155). WRITTEN, NOT RUN — the
 * unified verification phase executes these against
 * `.local/test-database.yaml` (skips silently without it, the repo convention
 * for *.pg.test.ts).
 *
 * What this proves at the durable rows, not in-process maps:
 * - record is idempotent per (run_id, call_id): fresh → recorded, same digest
 *   → resumed, a DIFFERENT digest → refused (one callId names one ask
 *   forever);
 * - the decision entry CAS-guards pending status and digest under the row
 *   lock and derives its refusal reason from the row's actual state;
 * - the crash-window continue semantic: a decided row REPLAYS to the next
 *   holder's re-execution with the same digest (approved and rejected both);
 * - expiry is evaluated against the database clock — an expired ask decides
 *   nothing, waits out as 'expired', and replays as cancelled;
 * - a waiting holder observes a decision committed by "another process"
 *   through the poll loop, and an aborted waiter returns 'cancelled'
 *   without touching the row;
 * - the surface listing orders by requested_at and never shows an expired
 *   row as actionable; terminal-run convergence cancels exactly the pending
 *   rows with decided_by = 'terminal-run'.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { SqlRunToolApprovalPort } from '@keeco/plugin-platform';
import { newEntityId } from '@keeco/ids';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
const schema = `p11apr_${randomUUID().replaceAll('-', '').slice(0, 12)}`;

const FUTURE_MS = 10 * 60_000;

const digestOf = (seed: string): string => `dg-${seed}-${'x'.repeat(58)}`.slice(0, 64);

describe.skipIf(!existsSync(configPath))('P11 bridged tool approvals (PostgreSQL)', () => {
  let pool: Pool;
  let port: SqlRunToolApprovalPort;
  let runId: string;

  beforeAll(async () => {
    const loaded = await loadConfig(configPath);
    if (!loaded.database) throw new Error('Integration database is not configured');
    pool = createPool({ ...loaded.database, schema, maxConnections: 3 }, () => undefined);
    await migrateTestSchema(pool, schema);
    port = new SqlRunToolApprovalPort(postgresEngine(pool));
  });

  afterAll(async () => {
    await dropTestSchema(pool, schema).catch(() => undefined);
    await pool.end().catch(() => undefined);
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE agent_run_tool_approvals');
    runId = newEntityId();
    await pool.query(
      `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at)
      VALUES($1,$2,$3,'test',$1,$1,'running','{}','{}','{}',1,'{"active":false}','null',now(),now())`,
      [runId, newEntityId(), newEntityId()]
    );
  });

  const recordInput = (runId: string, callId: string, digest: string) => ({
    runId,
    runtimeSessionId: `sess-${runId}`,
    callId,
    toolName: 'p11.tool',
    argumentsDigest: digest,
    argumentsJson: JSON.stringify({ seed: callId }),
    reason: 'p11 fixture ask',
    writerFence: `fence:${runId}`,
    expiresAt: new Date(Date.now() + FUTURE_MS)
  });

  it('refuses reusing one approved call for another tool or runtime session', async () => {
    const input = recordInput(runId, 'approval-call', 'a'.repeat(64));
    expect((await port.recordPendingApproval(input)).outcome).toBe('recorded');
    await port.decideApproval({
      runId: input.runId,
      callId: input.callId,
      requestDigest: input.argumentsDigest,
      decision: 'approved',
      decidedBy: newEntityId(),
      now: new Date()
    });
    for (const changed of [{ toolName: 'other.tool' }, { runtimeSessionId: newEntityId() }]) {
      expect(await port.recordPendingApproval({ ...input, ...changed })).toMatchObject({
        outcome: 'refused',
        reason: 'digest-mismatch'
      });
    }
    expect((await port.recordPendingApproval(input)).outcome).toBe('replay');
  });

  it('serializes approval for one selected operation across clients and replays the original ask', async () => {
    const requests = await Promise.all(
      [newEntityId(), newEntityId()].map((callId) =>
        port.recordPendingApproval({
          ...recordInput(runId, callId, digestOf('selected')),
          oncePerRun: true
        })
      )
    );
    expect(requests.map((r) => r.outcome).sort()).toEqual(['recorded', 'refused']);
    const recorded = requests.find((r) => r.outcome === 'recorded');
    if (recorded?.outcome !== 'recorded') throw Error('selected approval missing');
    expect(
      (
        await port.recordPendingApproval({
          ...recordInput(runId, recorded.record.callId, digestOf('selected')),
          oncePerRun: true
        })
      ).outcome
    ).toBe('resumed');
    expect(await port.listApprovals(runId)).toHaveLength(1);
  });

  it('records idempotently: fresh → recorded, same digest → resumed, changed digest → refused', async () => {
    const digest = digestOf('a');
    const fresh = await port.recordPendingApproval(recordInput(runId, 'call-a1', digest));
    expect(fresh.outcome).toBe('recorded');
    if (fresh.outcome !== 'recorded') throw new Error('p11: expected recorded');
    expect(fresh.record.status).toBe('pending');
    expect(fresh.record.toolName).toBe('p11.tool');
    expect(fresh.record.argumentsJson).toBe(JSON.stringify({ seed: 'call-a1' }));

    const resumed = await port.recordPendingApproval(recordInput(runId, 'call-a1', digest));
    expect(resumed.outcome).toBe('resumed');
    if (resumed.outcome !== 'resumed') throw new Error('p11: expected resumed');
    expect(resumed.record.status).toBe('pending');

    const refused = await port.recordPendingApproval(
      recordInput(runId, 'call-a1', digestOf('changed'))
    );
    expect(refused).toEqual({ outcome: 'refused', reason: 'digest-mismatch' });
  });

  it('decides under CAS: approved/rejected land with decidedBy; repeat, foreign digest, and missing row all refuse with the true reason', async () => {
    const digest = digestOf('b');
    await port.recordPendingApproval(recordInput(runId, 'call-b1', digest));

    const approved = await port.decideApproval({
      runId,
      callId: 'call-b1',
      decision: 'approved',
      requestDigest: digest,
      decidedBy: 'user-b',
      now: new Date()
    });
    expect(approved.outcome).toBe('decided');
    if (approved.outcome !== 'decided') throw new Error('p11: expected decided');
    expect(approved.record.status).toBe('approved');
    expect(approved.record.decidedBy).toBe('user-b');
    expect(approved.record.decidedAt).not.toBeNull();

    const repeat = await port.decideApproval({
      runId,
      callId: 'call-b1',
      decision: 'rejected',
      requestDigest: digest,
      decidedBy: 'user-b',
      now: new Date()
    });
    expect(repeat).toEqual({ outcome: 'refused', reason: 'not-pending' });

    const foreign = await port.decideApproval({
      runId,
      callId: 'call-b2',
      decision: 'approved',
      requestDigest: digest,
      decidedBy: 'user-b',
      now: new Date()
    });
    expect(foreign).toEqual({ outcome: 'refused', reason: 'not-found' });

    const pendingOther = digestOf('b2');
    await port.recordPendingApproval(recordInput(runId, 'call-b3', pendingOther));
    const wrongDigest = await port.decideApproval({
      runId,
      callId: 'call-b3',
      decision: 'approved',
      requestDigest: digestOf('wrong'),
      decidedBy: 'user-b',
      now: new Date()
    });
    expect(wrongDigest).toEqual({ outcome: 'refused', reason: 'digest-mismatch' });
  });

  it('continue semantic: a decided row replays to the next holder — approved and rejected both', async () => {
    const approvedDigest = digestOf('c');
    await port.recordPendingApproval(recordInput(runId, 'call-c1', approvedDigest));
    await port.decideApproval({
      runId,
      callId: 'call-c1',
      decision: 'approved',
      requestDigest: approvedDigest,
      decidedBy: 'user-c',
      now: new Date()
    });
    // The next holder's re-execution derives the same digest and replays the
    // crash-window decision instead of re-asking.
    const replayApproved = await port.recordPendingApproval(
      recordInput(runId, 'call-c1', approvedDigest)
    );
    expect(replayApproved.outcome).toBe('replay');
    if (replayApproved.outcome !== 'replay') throw new Error('p11: expected replay');
    expect(replayApproved.record.status).toBe('approved');
    expect(replayApproved.record.decidedBy).toBe('user-c');

    const rejectedDigest = digestOf('d');
    await port.recordPendingApproval(recordInput(runId, 'call-d1', rejectedDigest));
    await port.decideApproval({
      runId,
      callId: 'call-d1',
      decision: 'rejected',
      requestDigest: rejectedDigest,
      decidedBy: 'user-d',
      now: new Date()
    });
    const replayRejected = await port.recordPendingApproval(
      recordInput(runId, 'call-d1', rejectedDigest)
    );
    expect(replayRejected.outcome).toBe('replay');
    if (replayRejected.outcome !== 'replay') throw new Error('p11: expected replay');
    expect(replayRejected.record.status).toBe('rejected');
  });

  it('expiry decides nothing: an expired ask refuses the decision, waits out as expired, and replays cancelled', async () => {
    const digest = digestOf('e');
    await port.recordPendingApproval(recordInput(runId, 'call-e1', digest));
    // Time passes at the database: the row's deadline is now in the past.
    await pool.query(
      `UPDATE agent_run_tool_approvals SET expires_at = now() - interval '1 second'
       WHERE run_id = $1 AND call_id = $2`,
      [runId, 'call-e1']
    );

    const decided = await port.decideApproval({
      runId,
      callId: 'call-e1',
      decision: 'approved',
      requestDigest: digest,
      decidedBy: 'user-e',
      now: new Date()
    });
    expect(decided).toEqual({ outcome: 'refused', reason: 'expired' });

    const waited = await port.awaitApproval(runId, 'call-e1', new AbortController().signal);
    expect(waited).toBe('expired');
    expect(await port.awaitApproval(runId, 'call-e1', new AbortController().signal)).toBe(
      'expired'
    );
    // The waiter's lazy expiry flipped the row: decided_by records 'expired'.
    const flipped = await pool.query<{ status: string; decided_by: string }>(
      'SELECT status, decided_by FROM agent_run_tool_approvals WHERE run_id = $1 AND call_id = $2',
      [runId, 'call-e1']
    );
    expect(flipped.rows[0]?.status).toBe('cancelled');
    expect(flipped.rows[0]?.decided_by).toBe('expired');

    const replay = await port.recordPendingApproval(recordInput(runId, 'call-e1', digest));
    expect(replay.outcome).toBe('replay');
    if (replay.outcome !== 'replay') throw new Error('p11: expected replay');
    expect(replay.record.status).toBe('cancelled');
  });

  it('a waiting holder observes a decision committed by another connection, and an aborted waiter cancels without touching the row', async () => {
    const digest = digestOf('f');
    await port.recordPendingApproval(recordInput(runId, 'call-f1', digest));

    const waiting = port.awaitApproval(runId, 'call-f1', new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 120));
    await port.decideApproval({
      runId,
      callId: 'call-f1',
      decision: 'rejected',
      requestDigest: digest,
      decidedBy: 'user-f',
      now: new Date()
    });
    expect(await waiting).toBe('rejected');

    const digest2 = digestOf('f2');
    await port.recordPendingApproval(recordInput(runId, 'call-f2', digest2));
    const aborted = new AbortController();
    aborted.abort();
    expect(await port.awaitApproval(runId, 'call-f2', aborted.signal)).toBe('cancelled');
    const untouched = await pool.query<{ status: string }>(
      'SELECT status FROM agent_run_tool_approvals WHERE run_id = $1 AND call_id = $2',
      [runId, 'call-f2']
    );
    expect(untouched.rows[0]?.status).toBe('pending');
  });

  it('listing orders by requested_at, never shows an expired row as actionable, and terminal-run convergence cancels exactly the pending rows', async () => {
    const digestG = digestOf('g');
    await port.recordPendingApproval(recordInput(runId, 'call-g1', digestG));
    await new Promise((resolve) => setTimeout(resolve, 15));
    await port.recordPendingApproval(recordInput(runId, 'call-g2', digestOf('g2')));
    await port.recordPendingApproval(recordInput(runId, 'call-g3', digestOf('g3')));
    await port.decideApproval({
      runId,
      callId: 'call-g3',
      decision: 'approved',
      requestDigest: digestOf('g3'),
      decidedBy: 'user-g',
      now: new Date()
    });
    // g2's deadline passes while nobody decides it — the surface must project
    // it cancelled; the stored row keeps its status (the decision entry is
    // the single writer of the flip).
    await pool.query(
      `UPDATE agent_run_tool_approvals SET expires_at = now() - interval '1 second'
       WHERE run_id = $1 AND call_id = $2`,
      [runId, 'call-g2']
    );

    const listed = await port.listApprovals(runId);
    expect(listed.map((row) => row.callId)).toEqual(['call-g1', 'call-g2', 'call-g3']);
    expect(listed.map((row) => row.status)).toEqual(['pending', 'cancelled', 'approved']);

    const canceled = await port.cancelPendingApprovals(runId);
    expect(canceled).toBe(1);
    const after = await port.listApprovals(runId);
    expect(after.map((row) => row.status)).toEqual(['cancelled', 'cancelled', 'approved']);
    expect(after[0]?.decidedBy).toBe('terminal-run');
  });
});
