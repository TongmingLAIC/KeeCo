import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Pool } from 'pg';
import { afterEach, beforeEach, describe } from 'vitest';
import type { RunBudget } from '@keeco/contracts';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { PgRunStore, revalidateSessionRun, type SubmitRunInput } from '@keeco/agent-runtime';
import { dispatchedEarlierSql } from '../packages/agent-runtime/src/store/queue-position.js';
import {
  PgSessionAdmission,
  type AcceptSubmissionInput,
  type SessionInputRecord,
  PgSessionDelegationStore
} from '@keeco/session';
import {
  queueRunAdmissionCases,
  type QueueRunAdmissionBackend,
  type QueuedMessage
} from './helpers/session-queue-run-admission.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const T0 = new Date('2026-11-24T00:00:00.000Z');
const after = (ms: number) => new Date(T0.getTime() + ms);
const BUDGET = {
  maxCalls: 10,
  maxAttemptsPerCall: 3,
  runDeadlineMs: 3_600_000
} satisfies RunBudget;
const TENANT = 'tenant-a';
const scope = { tenantId: TENANT };

async function freshSchema(): Promise<Pool> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `queue_admission_${randomBytes(8).toString('hex')}`;
  const pool = createPool({ ...config.database, schema }, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrateTestSchema(pool, schema);
  return pool;
}

const textOf = (input: SessionInputRecord) => String((input.content as { text: string }).text);

describePg('queue order agreed by the scheduler and the Run store (PostgreSQL)', () => {
  let pool: Pool;
  let sessions: PgSessionDelegationStore;
  let admission: PgSessionAdmission;
  let runs: PgRunStore;
  let tokens = 0;

  /** One delegation and its child Run, as SessionDelegation.submitChild records them. */
  async function submitChildRun(
    parent: { runId: string; sessionId: string },
    current: { stopEpoch: number; policyRevision: number }
  ) {
    const delegationId = newEntityId();
    const created = await sessions.createDelegation(scope, parent.sessionId, {
      delegationId,
      parentRunId: parent.runId,
      kind: 'task',
      taskPrompt: 'child task',
      resultSchema: { type: 'string' },
      context: { taskPrompt: 'child task', inputs: {}, participation: 'parent-run' },
      recoveryCapability: null,
      depth: 1,
      resourceKeys: [],
      waitFor: [],
      createdByType: 'human',
      createdById: 'user-1',
      authorityCeiling: null,
      now: after(60_000)
    });
    if (created.outcome !== 'created') throw new Error(created.outcome);
    const outcome = await runs.submitRun({
      runId: newEntityId(),
      taskId: newEntityId(),
      tenantId: TENANT,
      workspaceId: 'ws-1',
      authority: 'local',
      idempotencyKey: `delegation:${delegationId}`,
      idempotencyDigest: `digest-${delegationId}`,
      prompt: 'child task',
      tools: [],
      budget: BUDGET,
      binding: null,
      principal: {
        tenantId: TENANT,
        workspaceId: 'ws-1',
        subject: { kind: 'user', id: 'user-1' },
        source: 'trusted-local',
        delegatedBy: null
      },
      history: null,
      now: after(60_000),
      sessionAdmission: {
        sessionId: parent.sessionId,
        inputId: delegationId,
        stopEpoch: current.stopEpoch,
        role: 'child',
        parentRunId: parent.runId
      },
      sessionContext: {
        sessionId: parent.sessionId,
        sourceInputSeq: 1,
        policyRevision: current.policyRevision,
        parentRunId: parent.runId,
        digest: `history-${delegationId}`,
        sections: []
      }
    } satisfies SubmitRunInput);
    if (outcome.outcome === 'created')
      await sessions.attachChildRun(
        scope,
        parent.sessionId,
        delegationId,
        outcome.run.id,
        after(60_000)
      );
    return outcome;
  }

  const backend: QueueRunAdmissionBackend = {
    async queue(sessionId) {
      const credential = await admission.createDraft(TENANT, 'user-1', 3_600_000, T0);
      const accepted = await admission.accept({
        tenantId: TENANT,
        workspaceId: 'ws-1',
        actor: { type: 'human', id: 'user-1' },
        submissionToken: credential.submissionToken,
        payloadDigest: `digest-${++tokens}`,
        kind: 'queue',
        content: { text: `message ${tokens}` },
        now: after(tokens * 10),
        ...(sessionId ? { sessionId } : {})
      } satisfies AcceptSubmissionInput);
      if (accepted.outcome !== 'accepted') throw new Error(accepted.outcome);
      return { sessionId: accepted.sessionId, inputId: accepted.inputId };
    },
    async control(sessionId, body) {
      const receipt = await admission.applyControl({
        controlToken: newEntityId(),
        sessionId,
        tenantId: TENANT,
        actorType: 'human',
        actorId: 'user-1',
        action: body.action,
        expectedControlRevision: (await sessions.getSession(scope, sessionId))!.controlRevision,
        scope: 'session',
        inputId: body.inputId ?? null,
        ...(body.beforeInputId === undefined ? {} : { beforeInputId: body.beforeInputId }),
        now: after(1000)
      });
      if (
        !['promoted', 'reordered', 'stopped', 'stopping', 'target_settled'].includes(
          receipt.outcome
        )
      )
        throw new Error(receipt.outcome);
    },
    async claimNext(sessionId, at) {
      const claimed = await admission.claimNextQueued(
        scope,
        sessionId,
        `run-${at}`,
        `resume:${at}`,
        after(at)
      );
      return claimed?.input ?? null;
    },
    async submit(queued) {
      const input = (await backend.input(queued))!;
      const current = (await sessions.getSession(scope, input.sessionId))!;
      return runs.submitRun({
        runId: newEntityId(),
        taskId: newEntityId(),
        tenantId: TENANT,
        workspaceId: 'ws-1',
        authority: 'local',
        idempotencyKey: `session-input:${input.id}`,
        idempotencyDigest: `digest-run-${input.id}`,
        prompt: textOf(input),
        tools: [],
        budget: BUDGET,
        binding: null,
        principal: {
          tenantId: TENANT,
          workspaceId: 'ws-1',
          subject: { kind: 'user', id: 'user-1' },
          source: 'trusted-local',
          delegatedBy: null
        },
        history: null,
        now: after(60_000),
        sessionAdmission: {
          sessionId: input.sessionId,
          inputId: input.id,
          stopEpoch: current.stopEpoch,
          role: current.mainRunId ? 'continuation' : 'root'
        },
        sessionContext: {
          sessionId: input.sessionId,
          sourceInputSeq: input.inputSeq,
          answeringInputSeq: input.inputSeq,
          policyRevision: current.policyRevision,
          digest: `history-${input.id}`,
          sections: [{ role: 'input', inputId: input.id, text: textOf(input) }]
        }
      } satisfies SubmitRunInput);
    },
    async settle(outcome) {
      if (outcome.outcome !== 'created') return;
      await pool.query("UPDATE agent_runs SET status='succeeded' WHERE id=$1", [outcome.run.id]);
    },
    input: (queued: QueuedMessage) => admission.getInput(scope, queued.sessionId, queued.inputId),
    async isHeld(sessionId) {
      return Boolean((await sessions.getSession(scope, sessionId))?.dispatchPaused);
    },
    revalidate: (runId) => revalidateSessionRun(pool, runId),
    async place(positions, requeue = false) {
      for (const [inputId, queuePosition] of positions)
        await pool.query(
          requeue
            ? "UPDATE session_inputs SET queue_position=$2,status='queued',claim=NULL WHERE id=$1"
            : 'UPDATE session_inputs SET queue_position=$2 WHERE id=$1',
          [inputId, queuePosition]
        );
    },
    async retire(inputId) {
      await pool.query("UPDATE session_inputs SET status='processed',claim=NULL WHERE id=$1", [
        inputId
      ]);
    },
    async queuedAheadOf(inputId) {
      const rows = await pool.query<{ id: string }>(
        `SELECT older.id FROM session_inputs older JOIN session_inputs current ON current.id=$1
          WHERE older.session_id=current.session_id AND older.tenant_id=current.tenant_id
            AND older.kind IN ('advance','queue') AND older.status='queued' AND older.id<>current.id
            AND ${dispatchedEarlierSql('older', 'current')}`,
        [inputId]
      );
      return rows.rows.map((row) => row.id);
    },
    async submitChild(parent) {
      const current = (await sessions.getSession(scope, parent.sessionId))!;
      return submitChildRun(parent, current);
    },
    release: (sessionId, inputId, at) =>
      admission.releaseQueuedInput!(scope, sessionId, inputId, after(at))
  };

  beforeEach(async () => {
    pool = await freshSchema();
    sessions = new PgSessionDelegationStore(pool);
    admission = new PgSessionAdmission(pool);
    runs = new PgRunStore(pool);
    tokens = 0;
  });

  queueRunAdmissionCases(describe, () => backend);
});
