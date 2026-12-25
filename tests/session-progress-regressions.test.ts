import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { allowedSessionApplication } from './helpers/session-application.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { PgRunStore } from '@keeco/agent-runtime';
import { runBudgetSchema } from '@keeco/contracts';
import Fastify from 'fastify';
import { registerSessionRoutes } from '../apps/api/src/sessions.js';
import { SessionAdvance, SessionScheduler } from '@keeco/execution-plane';
import {
  createMemorySessionCore,
  InMemorySessionStore,
  InMemorySessionAdmission,
  PgSessionAdmission,
  SessionService,
  SessionParticipants,
  SessionEventReader,
  SessionItemProjection,
  SessionContextService,
  type SessionActorRef,
  type SessionExecutionPort,
  PgSessionDelegationStore
} from '@keeco/session';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});
const tenantId = 'audit';
const scope = { tenantId, workspaceId: 'audit' };
const actor: SessionActorRef = { type: 'human', id: 'owner', authorityCeiling: scope };

async function fixture(mode: 'memory' | 'pg') {
  const core = createMemorySessionCore();
  let pool;
  if (mode === 'pg') {
    const config = await loadConfig(resolve('.local/test-database.yaml'));
    if (!config.database) throw new Error('test database missing');
    const schema = `session_progress_${randomBytes(8).toString('hex')}`;
    pool = createPool({ ...config.database, schema }, () => {});
    const testPool = pool;
    cleanups.push(async () => {
      try {
        await dropTestSchema(testPool, schema);
      } finally {
        await testPool.end();
      }
    });
    await migrateTestSchema(pool, schema);
  }
  const store = pool ? new PgSessionDelegationStore(pool) : new InMemorySessionStore(core);
  const admission = pool ? new PgSessionAdmission(pool) : new InMemorySessionAdmission(core);
  const execution: SessionExecutionPort = {
    preflight: async () => ({ ok: true }),
    submitRun: async () => ({ outcome: 'refused', reason: 'not needed' }),
    cancelRun: async () => true
  };
  const service = new SessionService({ store, admission, execution });
  const create = (sessionId: string) =>
    store.createSession({
      sessionId,
      ...scope,
      ownerType: 'human',
      ownerId: actor.id,
      title: sessionId,
      now: new Date()
    });
  return { core, pool, store, admission, execution, service, create };
}

for (const mode of ['memory', 'pg'] as const) {
  const suite =
    mode === 'pg' && !existsSync('.local/test-database.yaml') ? describe.skip : describe;
  suite(`session progress regressions (${mode})`, () => {
    it('rotates past 50 long-lived sessions and wraps without starving the last session', async () => {
      const c = await fixture(mode);
      for (let i = 0; i < 51; i++) {
        const sessionId = `s${String(i).padStart(3, '0')}`;
        const runId = `r${i}`;
        await c.create(sessionId);
        if (c.pool)
          await c.pool.query(
            `INSERT INTO agent_runs (id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,
            status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at)
           VALUES ($1,$2,$3,'test',$1,$1,'running','{}','{}','{}',1,'null','null',now(),now())`,
            [runId, tenantId, scope.workspaceId]
          );
        await c.store.bindRun(
          scope,
          { sessionId, runId, runRole: 'root', sealedStrategy: 'agent', stopEpoch: 0 },
          new Date()
        );
        if (!c.pool) c.core.runs.observe(runId, 'running');
      }
      const advance = new SessionAdvance({
        ...c,
        runs: {
          getRun: async (_tenant, runId) => ({
            runId,
            status: 'running',
            executionKind: null,
            runRole: 'root',
            output: null,
            failure: null
          })
        }
      });
      const seen = vi.spyOn(advance, 'advanceSession');
      const scheduler = new SessionScheduler({ admission: c.admission, advance });
      expect((await scheduler.pump()).scanned).toBe(50);
      expect((await scheduler.pump()).scanned).toBe(1);
      expect(new Set(seen.mock.calls.map((call) => call[1])).size).toBe(51);
      expect((await scheduler.pump()).scanned).toBe(50);
    });

    it('paginates active delegation sessions in stable order beyond the bounded batch', async () => {
      const c = await fixture(mode);
      for (const sessionId of ['d3', 'd1', 'd2']) {
        await c.create(sessionId);
        await c.store.createDelegation(scope, sessionId, {
          delegationId: `child-${sessionId}`,
          parentRunId: `parent-${sessionId}`,
          kind: 'task',
          taskPrompt: 'task',
          resultSchema: { type: 'string' },
          context: { taskPrompt: 'task', inputs: {} },
          recoveryCapability: null,
          depth: 1,
          resourceKeys: [],
          waitFor: [],
          createdByType: 'human',
          createdById: actor.id,
          authorityCeiling: scope,
          now: new Date()
        });
      }
      expect(
        (await c.store.scanSessionsWithActiveDelegations(2)).map((row) => row.sessionId)
      ).toEqual(['d1', 'd2']);
      expect(
        (await c.store.scanSessionsWithActiveDelegations(2, 'd2')).map((row) => row.sessionId)
      ).toEqual(['d3']);
      expect(await c.store.scanSessionsWithActiveDelegations(2, 'd3')).toEqual([]);
    });

    it('reserves the queue head across workers, new submissions and abandoned-delivery recovery', async () => {
      const c = await fixture(mode);
      await c.create('queue');
      const submit = async (kind: 'queue' | 'advance') => {
        const draft = await c.service.createDraft(tenantId, actor);
        return c.service.submit(scope, actor, {
          sessionId: 'queue',
          submissionToken: draft.submissionToken,
          text: kind,
          kind
        });
      };
      const first = await submit('queue');
      const second = await submit('queue');
      expect(first.ok && second.ok).toBe(true);
      const claimed = await Promise.all(
        [1, 2].map((worker) =>
          c.admission.claimNextQueued(scope, 'queue', 'old-run', `worker-${worker}`, new Date())
        )
      );
      expect(claimed.filter(Boolean)).toHaveLength(1);
      expect(claimed.find(Boolean)?.input.id).toBe(first.ok ? first.inputId : 'missing');
      const newer = await submit('advance');
      expect(newer.ok && newer.disposition).toBe('queued');
      expect(
        await c.admission.claimNextQueued(scope, 'queue', 'old-run', 'worker-3', new Date())
      ).toBeNull();
      const head = claimed.find(Boolean)!;
      expect(await c.admission.requeueIfUnclaimed(scope, 'queue', head.input.id, new Date())).toBe(
        true
      );
      expect(
        (await c.admission.claimNextQueued(scope, 'queue', 'old-run', 'worker-4', new Date()))
          ?.input.id
      ).toBe(head.input.id);
    });

    it('atomically records every reinvitation and removal even at identical timestamps', async () => {
      const c = await fixture(mode);
      await c.create('members');
      const participants = new SessionParticipants({
        store: c.store,
        now: () => new Date('2026-10-02')
      });
      const guest = {
        principalType: 'human' as const,
        principalId: 'guest',
        role: 'viewer' as const
      };
      // Audit no longer relies on a second service-level append transaction.
      const append = vi
        .spyOn(c.store, 'appendEvents')
        .mockRejectedValue(new Error('second transaction unavailable'));
      for (let i = 0; i < 2; i++) {
        expect((await participants.invite(scope, actor, 'members', guest)).outcome).toBe('invited');
        expect((await participants.revoke(scope, actor, 'members', guest)).outcome).toBe('removed');
      }
      expect(append).not.toHaveBeenCalled();
      const events = (await c.store.listEvents(scope, 'members', { limit: 100 })).events.filter(
        (e) => e.type.startsWith('member.')
      );
      expect(events).toHaveLength(4);
      expect(new Set(events.map((e) => e.eventId)).size).toBe(4);
      expect((await c.store.getSession(scope, 'members'))?.policyRevision).toBe(4);
    });

    it('revalidates the inviter inside the membership transaction when authority is revoked after the service check', async () => {
      const c = await fixture(mode);
      await c.create('member-race');
      await c.store.addMembership({
        sessionId: 'member-race',
        tenantId,
        principalType: 'human',
        principalId: 'other-owner',
        role: 'owner',
        historyGrant: true,
        now: new Date()
      });
      const add = c.store.addMembership.bind(c.store);
      vi.spyOn(c.store, 'addMembership').mockImplementation(async (input) => {
        await c.store.removeMembership(scope, 'member-race', 'human', actor.id, new Date());
        return add(input);
      });
      expect(
        await new SessionParticipants({ store: c.store }).invite(scope, actor, 'member-race', {
          principalType: 'human',
          principalId: 'guest',
          role: 'viewer'
        })
      ).toMatchObject({ outcome: 'refused', code: 'permission_denied' });
      expect(
        (await c.store.listMemberships(scope, 'member-race')).some((m) => m.principalId === 'guest')
      ).toBe(false);
    });

    it('loads recent messages and older pages while preserving old questions and approvals under ACLs', async () => {
      const c = await fixture(mode);
      await c.create('history');
      const now = new Date();
      const facts = [
        {
          id: 'old-question',
          type: 'question.asked',
          payload: { question: 'waiting', sourceInputSeq: 1 }
        },
        {
          id: 'old-approval',
          type: 'call.updated',
          payload: { sourceInputSeq: 1, approval: { status: 'pending' } }
        },
        ...Array.from({ length: 450 }, (_, i) => ({
          id: `message-${i}`,
          type: 'input.accepted',
          payload: { inputSeq: i + 2, textExcerpt: `${i}` }
        }))
      ];
      await c.store.appendEvents(
        scope,
        'history',
        facts.map((f) => ({
          eventId: f.id,
          source: { kind: 'session', id: 'history', eventId: f.id },
          actor,
          itemId: f.id,
          type: f.type,
          payload: f.payload,
          occurredAt: now
        }))
      );
      const projection = new SessionItemProjection({ store: c.store });
      await projection.advance(scope, 'history');
      const reader = new SessionEventReader({ store: c.store });
      const access = { audience: 'members' as const, historyFromInputSeq: 0 };
      const recent = await reader.items(scope, 'history', access, c.store, {
        beforeSeq: Number.MAX_SAFE_INTEGER,
        limit: 20
      });
      expect(recent.items).toHaveLength(22);
      expect(recent.items.map((item) => item.itemId)).toContain('old-question');
      expect(recent.items.map((item) => item.itemId)).toContain('old-approval');
      expect(recent.items.at(-1)?.itemId).toBe('message-449');
      expect(recent.hasMore).toBe(true);
      const older = await reader.items(scope, 'history', access, c.store, {
        beforeSeq: recent.before!,
        limit: 20
      });
      expect(older.items.at(-1)?.itemId).toBe('message-429');
      const restricted = await reader.items(
        scope,
        'history',
        { ...access, historyFromInputSeq: 100 },
        c.store,
        { beforeSeq: Number.MAX_SAFE_INTEGER, limit: 20 }
      );
      expect(restricted.items).toHaveLength(20);
      expect(restricted.items.map((item) => item.itemId)).not.toContain('old-question');
    });

    it('saves owner-confirmed summaries durably, replays identical writes and hides them from restricted members', async () => {
      const c = await fixture(mode);
      await c.create('summary');
      const context = new SessionContextService({
        recordedResults: recordedResultFacts,
        ...c,
        runs: { getRun: async () => null }
      });
      const throughSeq = await c.store.eventHead(scope, 'summary');
      const input = { throughSeq, summaryText: 'confirmed', actor, now: new Date() };
      await expect(
        context.compact(scope, 'summary', { ...input, actor: { type: 'human', id: 'outsider' } })
      ).rejects.toThrow('所有者');
      expect(await context.compact(scope, 'summary', input)).toEqual(
        await context.compact(scope, 'summary', input)
      );
      const events = (await c.store.listEvents(scope, 'summary', { limit: 100 })).events;
      expect(events.filter((e) => e.type === 'context.compacted')).toHaveLength(1);
      await new SessionItemProjection({ store: c.store }).advance(scope, 'summary');
      expect(
        (await context.buildSnapshot(scope, 'summary')).sections.some((s) => s.role === 'summary')
      ).toBe(true);
      expect(
        (await context.buildSnapshot(scope, 'summary', { historyFromInputSeq: 2 })).sections.some(
          (s) => s.role === 'summary'
        )
      ).toBe(false);
    });

    it('exposes summary confirmation through the production HTTP routes with owner authorization', async () => {
      const c = await fixture(mode);
      await c.create('summary-route');
      const app = Fastify();
      cleanups.push(() => app.close());
      registerSessionRoutes(app, {
        application: allowedSessionApplication,
        ...c,
        workspaceId: scope.workspaceId,
        context: new SessionContextService({
          recordedResults: recordedResultFacts,
          ...c,
          runs: { getRun: async () => null }
        }),
        resolveActor: (request) => ({
          tenantId,
          userId: String(request.headers['x-user'] ?? 'owner')
        })
      });
      const payload = {
        throughSeq: await c.store.eventHead(scope, 'summary-route'),
        summaryText: 'owner approved'
      };
      const url = '/api/v1/sessions/summary-route/context/compact';
      expect(
        (await app.inject({ method: 'POST', url, payload, headers: { 'x-user': 'outsider' } }))
          .statusCode
      ).toBe(403);
      expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(200);
      expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(200);
      expect(
        (await c.store.listEvents(scope, 'summary-route', { limit: 100 })).events.filter(
          (e) => e.type === 'context.compacted'
        )
      ).toHaveLength(1);
      expect(
        (
          await new SessionContextService({
            recordedResults: recordedResultFacts,
            ...c,
            runs: { getRun: async () => null }
          }).buildSnapshot(scope, 'summary-route')
        ).sections.some((section) => section.role === 'summary')
      ).toBe(true);
    });

    if (mode === 'pg')
      it('rolls back membership and policy when the audit event cannot be persisted', async () => {
        const c = await fixture(mode);
        await c.create('atomic-member');
        await c.pool!
          .query(`CREATE FUNCTION fail_member_audit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.type LIKE 'member.%' THEN RAISE EXCEPTION 'audit failure'; END IF; RETURN NEW; END $$`);
        await c.pool!.query(
          `CREATE TRIGGER fail_member_audit BEFORE INSERT ON session_events FOR EACH ROW EXECUTE FUNCTION fail_member_audit()`
        );
        const participants = new SessionParticipants({ store: c.store });
        const guest = {
          principalType: 'human' as const,
          principalId: 'guest',
          role: 'viewer' as const
        };
        await expect(participants.invite(scope, actor, 'atomic-member', guest)).rejects.toThrow(
          'audit failure'
        );
        expect(
          (await c.store.listMemberships(scope, 'atomic-member')).some(
            (m) => m.principalId === 'guest'
          )
        ).toBe(false);
        expect((await c.store.getSession(scope, 'atomic-member'))?.policyRevision).toBe(0);
        await c.pool!.query('DROP TRIGGER fail_member_audit ON session_events');
        expect((await participants.invite(scope, actor, 'atomic-member', guest)).outcome).toBe(
          'invited'
        );
      });

    if (mode === 'pg')
      it('prevents a delayed queue head from being overtaken at the actual Run ledger admission', async () => {
        const c = await fixture(mode);
        await c.create('run-fifo');
        const inputs: string[] = [];
        for (const text of ['first', 'second']) {
          const draft = await c.service.createDraft(tenantId, actor);
          const accepted = await c.service.submit(scope, actor, {
            sessionId: 'run-fifo',
            submissionToken: draft.submissionToken,
            kind: 'queue',
            text
          });
          if (!accepted.ok) throw new Error('queue admission failed');
          inputs.push(accepted.inputId);
        }
        const runs = new PgRunStore(c.pool!);
        const submit = (index: number) =>
          runs.submitRun({
            ...scope,
            runId: `ordered-${index}`,
            taskId: `task-${index}`,
            authority: 'test',
            idempotencyKey: `ordered-${index}`,
            idempotencyDigest: `ordered-${index}`,
            prompt: `${index}`,
            tools: [],
            budget: runBudgetSchema.parse({
              maxCalls: 10,
              maxAttemptsPerCall: 3,
              runDeadlineMs: 60_000
            }),
            binding: null,
            history: null,
            principal: {
              ...scope,
              subject: { kind: 'user', id: actor.id },
              source: 'http-session',
              delegatedBy: null
            },
            sessionAdmission: {
              sessionId: 'run-fifo',
              inputId: inputs[index]!,
              stopEpoch: 0,
              role: 'root'
            },
            now: new Date()
          });
        // Deliberately deliver the later input first, as a stale/recovering worker could.
        await expect(submit(1)).rejects.toMatchObject({ reason: 'session_busy' });
        expect((await submit(0)).outcome).toBe('created');
        await c.pool!.query("UPDATE agent_runs SET status='succeeded' WHERE id='ordered-0'");
        await c.admission.markInputEvidence(
          scope,
          'run-fifo',
          inputs[0]!,
          'applied',
          {},
          new Date()
        );
        await c.admission.markInputEvidence(
          scope,
          'run-fifo',
          inputs[0]!,
          'processed',
          {},
          new Date()
        );
        expect((await submit(1)).outcome).toBe('created');
      });
  });
}
