/**
 * US08 (docs/plans/2026-09-29-unified-session-runtime-implementation.md):
 * on-demand collaboration re-rooted onto the unified session — participation
 * mirrors into the session membership surface, the ONE audience gate protects
 * private history, delegations are never memberships, and work items carry no
 * prerequisites — against a throwaway schema with the real PG collaboration +
 * session stores side by side.
 *
 * Scenario map (runtime/UNIFIED-SESSION-ACCEPTANCE.md):
 * - B01 joining a collaboration never switches the session (协作加入不换会话)
 * - B02 private history is structurally invisible to later joiners — the
 *   reading position floor, the model-context gate and summary inheritance
 *   (私密信息不靠模型自律保护)
 * - B03 summaries/exports inherit the strictest source audience + floor
 * - B09 a delegation is not a membership; service principals never mirror
 * - B10 work items carry no session-side prerequisite (工作项没有前置负担)
 * - E02 revocation bumps policyRevision and kills the reading position, so
 *   live streams re-derive to closed
 *
 * WRITTEN, NOT RUN — the unified verification phase executes these;
 * the PG describes skip silently without .local/test-database.yaml.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import type { Pool } from 'pg';
import { createPool, migrate } from '@keeco/storage';
import { migrateSessionColumns } from './helpers/retired-execution/historical-schema.js';
import { AgentRunService, ExecutionBindingAuthority, InMemoryRunStore } from '@keeco/agent-runtime';
import {
  PgCollaborationStore,
  CollaborationService,
  CollaborationWorkService,
  type SessionJoinMirror
} from './helpers/retired-collaboration/index.js';
import { applyCurrentSessionColumns } from './helpers/legacy-session-schema.js';
import {
  PgSessionAdmission,
  SessionDelegation,
  SessionParticipants,
  SessionPolicy,
  SessionService,
  audienceOfRole,
  contentVisible,
  derivationSourceAllowed,
  inheritAudience,
  inheritPosition,
  participantRoleToSessionRole,
  readingPositionOf,
  type SessionActorRef,
  type SessionExecutionPort,
  PgSessionDelegationStore
} from '@keeco/session';

// ---- Pure lane: the ONE audience gate ----------------------------------------

describe('US08 audience predicates (pure)', () => {
  it('B02: the reading-position floor hides pre-join inputs, not post-join ones', () => {
    const position = { audience: 'editors' as const, historyFromInputSeq: 2 };
    expect(contentVisible(position, 'members', 1)).toBe(false);
    expect(contentVisible(position, 'members', 2)).toBe(true);
    expect(contentVisible({ ...position, historyFromInputSeq: 0 }, 'members', 1)).toBe(true);
  });

  it('B02: the model-context gate never assembles wider sources for narrower output', () => {
    const member = { audience: 'members' as const, historyFromInputSeq: 0 };
    expect(derivationSourceAllowed(member, 'members', 'owner', null)).toBe(false);
    expect(derivationSourceAllowed(member, 'members', 'members', 7)).toBe(true);
    expect(derivationSourceAllowed(member, 'owner', 'members', null)).toBe(true);
  });

  it('B03: summaries inherit the strictest audience and the highest floor', () => {
    expect(inheritAudience(['members', 'owner', 'editors'])).toBe('owner');
    expect(
      inheritPosition([
        { audience: 'members', historyFromInputSeq: 3 },
        { audience: 'editors', historyFromInputSeq: null }
      ])
    ).toEqual({ audience: 'editors', historyFromInputSeq: 3 });
  });

  it('collaboration roles map onto exactly the four session roles', () => {
    expect(participantRoleToSessionRole('owner')).toBe('owner');
    expect(participantRoleToSessionRole('coordinator')).toBe('editor');
    expect(participantRoleToSessionRole('contributor')).toBe('editor');
    expect(participantRoleToSessionRole('reviewer')).toBe('reviewer');
    expect(participantRoleToSessionRole('observer')).toBe('viewer');
    expect(audienceOfRole('viewer')).toBe('members');
    expect(audienceOfRole('reviewer')).toBe('members');
    expect(audienceOfRole('editor')).toBe('editors');
    expect(audienceOfRole('owner')).toBe('owner');
  });
});

// ---- PG lane -------------------------------------------------------------------

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function freshSchema(prefix: string): Promise<Pool> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `${prefix}_${randomBytes(8).toString('hex')}`;
  const database = { ...config.database, schema };
  const pool = createPool(database, () => {});
  cleanup.push(async () => {
    try {
      await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await pool.end();
    }
  });
  // Replay the historical contract before migration 0203 archives its tables and aliases.
  await migrate(pool, resolve('migrations'), schema, { throughVersion: '0202' });
  await migrateSessionColumns(pool, 'delegation');
  return pool;
}

const TENANT = 'tenant-collab';
const WORKSPACE = 'ws-collab';
const scope = { tenantId: TENANT, workspaceId: WORKSPACE };
const tenantScope = { tenantId: TENANT };
const owner: SessionActorRef = {
  type: 'human',
  id: 'u1',
  authorityCeiling: { tenantId: TENANT, workspaceId: WORKSPACE }
};
const RESULT_SCHEMA = {
  type: 'object' as const,
  properties: { summary: { type: 'string' as const } },
  required: ['summary']
};

/** Ledger-faithful enough for the mainline: rows land in agent_runs. */
class LedgerPort implements SessionExecutionPort {
  private seq = 0;
  constructor(private readonly pool: Pool) {}
  async preflight() {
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
    if (input.kind === 'steer') {
      return { outcome: 'deferred' as const, reason: 'steer_run_input_adoption_pending' };
    }
    this.seq += 1;
    const runId = `run-${this.seq}-${input.idempotencyKey.replace(/[^a-z0-9]/gi, '').slice(0, 16)}`;
    const inserted = await this.pool.query<{ id: string }>(
      `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
                               idempotency_digest, status, input, budget, usage,
                               lease_generation, barrier, driver_state, created_at, updated_at)
       VALUES ($1, $2, $3, 'test', $4, $5, 'pending', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
               1, 'null'::jsonb, 'null'::jsonb, now(), now())
       ON CONFLICT (tenant_id, workspace_id, idempotency_key) DO NOTHING
       RETURNING id`,
      [runId, TENANT, WORKSPACE, input.idempotencyKey, `digest-${input.idempotencyKey}`]
    );
    if ((inserted.rowCount ?? 0) === 1)
      return { outcome: 'created' as const, runId: inserted.rows[0]!.id };
    const existing = await this.pool.query<{ id: string }>(
      `SELECT id FROM agent_runs WHERE idempotency_key = $3 AND tenant_id = $1 AND workspace_id = $2`,
      [TENANT, WORKSPACE, input.idempotencyKey]
    );
    return { outcome: 'duplicate' as const, runId: existing.rows[0]!.id };
  }
  async cancelRun() {
    return true;
  }
}

interface Ctx {
  pool: Pool;
  sessionStore: PgSessionDelegationStore;
  sessions: SessionService;
  delegations: SessionDelegation;
  participants: SessionParticipants;
  policy: SessionPolicy;
  collabs: CollaborationService;
  collabStore: PgCollaborationStore;
  mirror: SessionJoinMirror;
  mirrorLog: string[];
}

/** The composition-root adapter this suite exercises: the REAL session
 * membership surface (SessionParticipants) behind the collaboration-side
 * structural port, with the role mapping and the minimal default scope. */
function mirrorAdapter(c: {
  sessionStore: PgSessionDelegationStore;
  mirrorLog: string[];
}): SessionJoinMirror {
  const participants = new SessionParticipants({ store: c.sessionStore });
  return {
    async mirrorJoin(input) {
      c.mirrorLog.push(`join:${input.participant.principalType}:${input.participant.principalId}`);
      if (input.participant.principalType === 'service') {
        return { outcome: 'skipped', detail: 'service principals are runtime identities' };
      }
      const role = participantRoleToSessionRole(input.participant.role);
      const invited = await participants.invite(
        tenantScope,
        { type: input.actorType, id: input.actorId, authorityCeiling: owner.authorityCeiling },
        input.sessionId,
        {
          principalType: input.participant.principalType,
          principalId: input.participant.principalId,
          // An invite can never mint an owner; the binding owner keeps editor
          // unless the session already belongs to them.
          role: role === 'owner' ? 'editor' : role,
          ...(input.reason !== undefined ? { reason: input.reason } : {})
        }
      );
      if (invited.outcome === 'refused') {
        return { outcome: 'skipped', detail: `${invited.code}: ${invited.message}` };
      }
      return { outcome: invited.outcome === 'invited' ? 'mirrored' : 'duplicate' };
    },
    async mirrorLeave(input) {
      c.mirrorLog.push(`leave:${input.participant.principalType}:${input.participant.principalId}`);
      if (input.participant.principalType === 'service') {
        return { outcome: 'skipped', detail: 'service principals are runtime identities' };
      }
      const removed = await participants.revoke(
        tenantScope,
        { type: input.actorType, id: input.actorId, authorityCeiling: owner.authorityCeiling },
        input.sessionId,
        {
          principalType: input.participant.principalType,
          principalId: input.participant.principalId
        }
      );
      return removed.outcome === 'removed'
        ? { outcome: 'mirrored' }
        : { outcome: 'skipped', detail: removed.outcome };
    }
  };
}

function ctx(pool: Pool): Ctx {
  const sessionStore = new PgSessionDelegationStore(pool);
  const admission = new PgSessionAdmission(pool);
  const execution = new LedgerPort(pool);
  const sessions = new SessionService({ store: sessionStore, admission, execution });
  const delegations = new SessionDelegation({
    store: sessionStore,
    delegations: sessionStore,
    sessions,
    execution
  });
  const authority = new ExecutionBindingAuthority({
    scope,
    targets: [],
    account: {
      async userById() {
        return { status: 'active' };
      }
    },
    model: {
      async defaultIdentifier() {
        return 'legacy-model';
      },
      async resolveAuthorized(_principal: unknown, identifier: string) {
        return {
          modelCatalogId: 'legacy-catalog',
          routeId: 'legacy-route',
          providerId: 'legacy-provider',
          routeProtocol: 'openai.chat',
          upstreamModelId: identifier,
          providerBaseUrl: 'https://provider.example/v1',
          protocolCapabilities: {}
        };
      }
    },
    agents: null,
    skills: null,
    plugins: null,
    services: null
  });
  const ledger = new InMemoryRunStore();
  const runs = new AgentRunService({
    store: ledger,
    targets: [],
    resolver: authority,
    revalidator: authority,
    authority: 'neutral-test',
    scope,
    workerId: 'neutral-worker',
    leaseTtlMs: 1000
  });
  const collabStore = new PgCollaborationStore(pool);
  const mirrorLog: string[] = [];
  const mirror = mirrorAdapter({ sessionStore, mirrorLog });
  const collabs = new CollaborationService({
    store: collabStore,
    runs,
    runLedger: ledger,
    scope,
    sessionRoot: mirror
  });
  return {
    pool,
    sessionStore,
    sessions,
    delegations,
    participants: new SessionParticipants({ store: sessionStore }),
    policy: new SessionPolicy({ store: sessionStore }),
    collabs,
    collabStore,
    mirror,
    mirrorLog
  };
}

async function startSession(c: Ctx): Promise<string> {
  const credential = await c.sessions.createDraft(TENANT, owner);
  const result = await c.sessions.submit(scope, owner, {
    submissionToken: credential.submissionToken,
    text: 'start',
    kind: 'advance'
  });
  if (!result.ok) throw new Error(`submit failed: ${result.code}`);
  return result.sessionId;
}

async function mainlineRun(c: Ctx, sessionId: string): Promise<string> {
  const session = await c.sessionStore.getSession(tenantScope, sessionId);
  if (!session?.mainRunId) throw new Error('no mainline run');
  return session.mainRunId;
}

describePg('US08 collaboration re-root (PG twin)', () => {
  it('B01: a bound collaboration joins the session; the session identity never changes', async () => {
    const pool = await freshSchema('session_collab');
    const c = ctx(pool);
    const sessionId = await startSession(c);
    const created = await c.collabs.createCollaboration(
      { kind: 'group', purpose: 'general', title: 'T', ownerId: 'u1', sessionId },
      scope
    );
    expect(created.sessionId).toBe(sessionId);

    // Idempotent for the same session; NEVER movable to another one.
    const again = await c.collabs.bindSession({
      collaborationId: created.id,
      sessionId,
      actorType: 'human',
      actorId: 'u1'
    });
    expect(again.outcome).toBe('already_bound');
    const otherSession = await startSession(c);
    const moved = await c.collabs.bindSession({
      collaborationId: created.id,
      sessionId: otherSession,
      actorType: 'human',
      actorId: 'u1'
    });
    expect(moved.outcome).toBe('bound_elsewhere');
    // Non-owner actors cannot bind at all — and a service-level join mirrors
    // u2 into the SESSION (not a new session).
    const joined = await c.collabs.addParticipant({
      collaborationId: created.id,
      principalType: 'human',
      principalId: 'u2',
      role: 'contributor',
      participantScope: 'collaboration',
      actorType: 'human',
      actorId: 'u1'
    });
    expect(joined.outcome).toBe('added');
    const outsiderBind = await c.collabs.bindSession({
      collaborationId: created.id,
      sessionId: otherSession,
      actorType: 'human',
      actorId: 'u2'
    });
    expect(outsiderBind.outcome).toBe('rejected');

    // Exactly the two started sessions exist — the join minted no session.
    const sessions = await pool.query(
      'SELECT count(*)::int AS n FROM sessions WHERE tenant_id = $1',
      [TENANT]
    );
    expect(sessions.rows[0].n).toBe(2);
    const memberships = await c.sessionStore.listMemberships(tenantScope, sessionId);
    const mirrored = memberships.find((m) => m.principalId === 'u2');
    expect(mirrored?.role).toBe('editor');
    expect(mirrored?.historyGrant).toBe(false);
    expect(mirrored?.historyFromInputSeq).not.toBeNull();
  });

  it('B02: pre-join private inputs are structurally invisible to the later joiner', async () => {
    const pool = await freshSchema('session_collab');
    const c = ctx(pool);
    const sessionId = await startSession(c); // input seq 1 exists before the join
    const headBefore = (await c.sessionStore.getSession(tenantScope, sessionId))!.nextInputSeq;
    const collab = await c.collabs.createCollaboration(
      { kind: 'group', purpose: 'general', title: 'T', ownerId: 'u1', sessionId },
      scope
    );
    const added = await c.collabs.addParticipant({
      collaborationId: collab.id,
      principalType: 'human',
      principalId: 'u2',
      role: 'contributor',
      participantScope: 'collaboration',
      actorType: 'human',
      actorId: 'u1',
      reason: 'join the report'
    });
    expect(added.outcome).toBe('added');
    if (added.outcome === 'rejected') throw new Error(added.reason);
    // Humans land 'invited', which already counts as a member — the mirror
    // and the reading floor both start here.
    expect(added.participant.status).toBe('invited');

    const session = (await c.sessionStore.getSession(tenantScope, sessionId))!;
    const memberships = await c.sessionStore.listMemberships(tenantScope, sessionId);
    const position = readingPositionOf(session, memberships, 'human', 'u2');
    expect(position).not.toBeNull();
    // The floor is the join head: the pre-join input (seq 1) is invisible...
    expect(contentVisible(position!, 'members', 1)).toBe(false);
    // ...and the model-context gate refuses to assemble it for any output.
    expect(derivationSourceAllowed(position!, 'members', 'members', 1)).toBe(false);
    // The boundary is exactly the head recorded at invite time.
    expect(position!.historyFromInputSeq).toBe(headBefore);
    // The owner still sees everything (full grant recorded at creation).
    const ownerPosition = readingPositionOf(session, memberships, 'human', 'u1');
    expect(ownerPosition).toEqual({ audience: 'owner', historyFromInputSeq: 0 });
  });

  it('B09: delegations are not memberships, and service principals never mirror', async () => {
    const pool = await freshSchema('session_collab');
    const c = ctx(pool);
    const sessionId = await startSession(c);
    const parentRunId = await mainlineRun(c, sessionId);
    const collab = await c.collabs.createCollaboration(
      { kind: 'group', purpose: 'general', title: 'T', ownerId: 'u1', sessionId },
      scope
    );

    // A delegation mints a child run — and NO membership row for the agent.
    const delegated = await c.delegations.delegate(scope, owner, sessionId, {
      delegationId: 'd1',
      parentRunId,
      taskPrompt: 'subtask',
      resultSchema: RESULT_SCHEMA
    });
    expect(delegated.outcome).toBe('created');
    const afterDelegation = await c.sessionStore.listMemberships(tenantScope, sessionId);
    expect(afterDelegation.some((m) => m.principalId === 'delegation')).toBe(false);
    expect(afterDelegation.some((m) => m.principalType === 'agent')).toBe(false);

    // A service participant on the bound collaboration is NOT mirrored.
    const service = await c.collabStore.addParticipant({
      collaborationId: collab.id,
      participantId: 'prt-svc',
      principalType: 'service',
      principalId: 'svc-1',
      role: 'contributor',
      participantScope: 'collaboration',
      actorType: 'human',
      actorId: 'u1',
      now: new Date()
    });
    expect(service.outcome).toBe('added');
    const afterService = await c.sessionStore.listMemberships(tenantScope, sessionId);
    expect(afterService.some((m) => m.principalId === 'svc-1')).toBe(false);
    // Nothing mirrored in this test: the delegation is not a membership and
    // the service principal is a runtime identity.
    expect(c.mirrorLog).toEqual([]);
  });

  it('B10: work items carry no session-side prerequisite; acceptance mirrors at acceptance time', async () => {
    const pool = await freshSchema('session_collab');
    const c = ctx(pool);
    const sessionId = await startSession(c);
    const collab = await c.collabs.createCollaboration(
      { kind: 'group', purpose: 'general', title: 'T', ownerId: 'u1', sessionId },
      scope
    );
    // An INVITED work participant exists as a collaboration row only — no
    // session membership before acceptance (they cannot read yet).
    await c.collabStore.addParticipant({
      collaborationId: collab.id,
      participantId: 'prt-worker',
      principalType: 'human',
      principalId: 'u3',
      role: 'contributor',
      participantScope: 'task',
      actorType: 'human',
      actorId: 'u1',
      now: new Date()
    });
    expect(
      (await c.sessionStore.listMemberships(tenantScope, sessionId)).some(
        (m) => m.principalId === 'u3'
      )
    ).toBe(false);

    // The work service mirrors at acceptance through the composition hook.
    const accepted: string[] = [];
    const work = new CollaborationWorkService(c.collabStore, async (_actor, _id, participant) => {
      accepted.push(participant.principalId);
      await c.mirror.mirrorJoin({
        collaborationId: collab.id,
        sessionId,
        participant,
        actorType: 'human',
        actorId: 'u1'
      });
    });
    const participant = await work.acceptParticipation({ ...scope, userId: 'u3' }, collab.id);
    expect(participant.status).toBe('active');
    expect(accepted).toEqual(['u3']);
    const memberships = await c.sessionStore.listMemberships(tenantScope, sessionId);
    const mirrored = memberships.find((m) => m.principalId === 'u3');
    expect(mirrored?.role).toBe('editor');
    expect(mirrored?.historyGrant).toBe(false);

    // Creating the work item itself forces nothing into the session: no new
    // input, no queue row, no approval — 工作项没有前置负担.
    const inputsBefore = (
      await pool.query('SELECT count(*)::int AS n FROM session_inputs WHERE session_id = $1', [
        sessionId
      ])
    ).rows[0].n;
    const created = await work.create({ ...scope, userId: 'u1' }, collab.id, {
      requestKey: 'first-task',
      title: 'Prepare report',
      objective: 'Compare results',
      acceptanceCriteria: 'Reviewed',
      assigneeId: participant.id,
      reviewerId: (await c.collabStore.listParticipants(collab.id)).find(
        (p) => p.principalId === 'u1'
      )!.id,
      dependencyIds: []
    });
    expect(created).toBeDefined();
    const inputsAfter = (
      await pool.query('SELECT count(*)::int AS n FROM session_inputs WHERE session_id = $1', [
        sessionId
      ])
    ).rows[0].n;
    expect(inputsAfter).toBe(inputsBefore);
  });

  it('E02: revoking collaboration participation revokes the mirrored membership and bumps policyRevision', async () => {
    const pool = await freshSchema('session_collab');
    const c = ctx(pool);
    const sessionId = await startSession(c);
    const collab = await c.collabs.createCollaboration(
      { kind: 'group', purpose: 'general', title: 'T', ownerId: 'u1', sessionId },
      scope
    );
    await c.collabs.addParticipant({
      collaborationId: collab.id,
      principalType: 'human',
      principalId: 'u2',
      role: 'contributor',
      participantScope: 'collaboration',
      actorType: 'human',
      actorId: 'u1'
    });
    const before = (await c.sessionStore.getSession(tenantScope, sessionId))!;
    expect(
      await c.policy.readingPosition(tenantScope, sessionId, { type: 'human', id: 'u2' })
    ).not.toBeNull();

    const removed = await c.collabs.removeParticipant({
      collaborationId: collab.id,
      principalType: 'human',
      principalId: 'u2',
      actorType: 'human',
      actorId: 'u1',
      now: new Date()
    });
    expect(removed).not.toBeNull();

    // The mirrored membership is gone; the reading position is null — the
    // per-poll re-derivation in the stream closes the connection — and the
    // policy revision moved, invalidating old cursors.
    expect(
      (await c.sessionStore.listMemberships(tenantScope, sessionId)).some(
        (m) => m.principalId === 'u2' && m.status === 'active'
      )
    ).toBe(false);
    expect(
      await c.policy.readingPosition(tenantScope, sessionId, { type: 'human', id: 'u2' })
    ).toBeNull();
    const after = (await c.sessionStore.getSession(tenantScope, sessionId))!;
    expect(after.policyRevision).toBeGreaterThan(before.policyRevision);
  });
});
