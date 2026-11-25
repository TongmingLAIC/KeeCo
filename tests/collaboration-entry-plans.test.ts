import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import {
  AgentRunService,
  ExecutionBindingAuthority,
  ModelAuthorityError,
  type ModelAuthority,
  EchoModelAdapter,
  InMemoryRunStore,
  LocalTrustedTarget,
  PgRunStore,
  builtinTestCapabilities,
  type RunStore
} from '@keeco/agent-runtime';
import {
  CollaborationService,
  CollaborationContextService,
  InMemoryCollaborationStore,
  PgCollaborationStore,
  entryPlanDigest,
  type CollaborationStore,
  type PublishedAgentResolver
} from './helpers/retired-collaboration/index.js';
import { runApproval } from './helpers/permission-policy.js';

/**
 * P06 entry plan store + service contract, run against BOTH backends (the
 * in-memory store and the real PostgreSQL store before retirement at 0203): revision
 * chaining, draft idempotency, exact-ref reads, single-run confirm binding
 * and pin-proven participants.
 * These test-only legacy writers use schema 0202. Current forward retirement
 * and rejection of legacy writes are covered by collaboration-retirement.pg.
 * The current RunStore uses its own fully migrated schema; the retired product
 * store never shares a SQL transaction with the execution ledger.
 */

interface StackHandle {
  collab: CollaborationStore;
  runs: RunStore;
  pool?: Pool;
}

const BASE_MS = Date.parse('2026-09-22T00:00:00Z');
const SCOPE = { tenantId: 'tenant-a', workspaceId: 'ws-1' };

async function makeStack(
  handle: StackHandle,
  publishedAgents?: PublishedAgentResolver,
  withContext = false,
  model?: ModelAuthority
) {
  const context = withContext
    ? new CollaborationContextService(handle.collab, { allowTrustedLocal: true })
    : undefined;
  const clockMs = { value: BASE_MS };
  const makeId = () => newEntityId();
  const targets = [new LocalTrustedTarget(new EchoModelAdapter(), builtinTestCapabilities())];
  const authority = model
    ? new ExecutionBindingAuthority({
        account: {
          async userById() {
            return { status: 'active' };
          }
        },
        services: null,
        agents: null,
        model,
        skills: null,
        plugins: null,
        targets,
        scope: SCOPE
      })
    : undefined;
  const runs = new AgentRunService({
    approvalPolicy: runApproval(handle.runs),
    ...(authority ? { resolver: authority, revalidator: authority } : {}),
    store: handle.runs,
    ...(context ? { contextReader: context } : {}),
    targets,
    authority: 'plan-test',
    scope: SCOPE,
    workerId: 'w1',
    leaseTtlMs: 60_000,
    now: () => new Date(clockMs.value),
    makeId
  });
  const collab = new CollaborationService({
    store: handle.collab,
    ...(context ? { context } : {}),
    runs,
    runLedger: handle.runs,
    scope: SCOPE,
    now: () => new Date(clockMs.value),
    makeId,
    ...(publishedAgents ? { publishedAgents } : {})
  });
  return { runs, collab };
}

function planContract(
  backend: string,
  make: () => Promise<StackHandle>,
  cleanup?: () => Promise<void>
): void {
  describe(`entry plans (${backend})`, () => {
    afterEach(async () => {
      vi.restoreAllMocks();
      if (cleanup) await cleanup();
    });

    async function seed() {
      const handle = await make();
      const stack = await makeStack(handle);
      const col = await stack.collab.createCollaboration({
        kind: 'group',
        purpose: 'general',
        title: 'Atomic plans',
        ownerId: 'user-1'
      });
      const draft = await stack.collab.draftPlan({
        collaborationId: col.id,
        requestKey: 'draft',
        goal: 'original goal'
      });
      if (draft.outcome !== 'drafted') throw new Error('draft missing');
      return { ...stack, handle, col, plan: draft.plan };
    }

    it('pins explicit model choices across plan replay, drift, confirmation and input continuation', async () => {
      const handle = await make();
      let upstream = 'chosen-upstream';
      let allowed = true;
      const model: ModelAuthority = {
        async defaultIdentifier() {
          return 'other-model';
        },
        async resolveAuthorized(_principal, identifier, catalogId) {
          if (!allowed) throw new ModelAuthorityError('model_not_authorized', 'revoked');
          expect(identifier).toBe('chosen-model');
          if (catalogId) expect(catalogId).toBe('catalog-chosen');
          return {
            modelCatalogId: 'catalog-chosen',
            routeId: 'route-chosen',
            providerId: 'provider-chosen',
            routeProtocol: 'openai.chat',
            upstreamModelId: upstream,
            providerBaseUrl: 'https://chosen.example/v1'
          };
        }
      };
      const { collab, runs } = await makeStack(handle, undefined, false, model);
      const col = await collab.createCollaboration({
        kind: 'group',
        purpose: 'general',
        title: 'Chosen model',
        ownerId: 'user-1'
      });
      const principal = { subjectKind: 'user' as const, subjectId: 'user-1', source: 'ws-session' };
      const input = {
        collaborationId: col.id,
        requestKey: 'chosen-plan',
        goal: 'Chosen execution',
        modelPreference: 'chosen-model',
        principal
      };
      const draft = await collab.draftPlan(input);
      if (draft.outcome !== 'drafted') throw new Error(JSON.stringify(draft));
      const pin = draft.plan.content['modelSelection'];
      expect(pin).toMatchObject({
        identifier: 'chosen-model',
        expected: { modelCatalogId: 'catalog-chosen' }
      });
      upstream = 'changed-upstream';
      expect(await collab.draftPlan(input)).toMatchObject({
        outcome: 'drafted',
        created: false,
        plan: { content: { modelSelection: pin } }
      });
      expect(await collab.confirmPlan(col.id, refOf(draft.plan), principal)).toMatchObject({
        outcome: 'rejected',
        reason: 'plan-model:model_route_drift'
      });
      expect(await handle.collab.listOuterRuns({ limit: 10 })).toEqual([]);
      allowed = false;
      expect(await collab.confirmPlan(col.id, refOf(draft.plan), principal)).toMatchObject({
        outcome: 'rejected',
        reason: 'plan-model:model_not_authorized'
      });
      allowed = true;
      upstream = 'chosen-upstream';
      const confirmed = await collab.confirmPlan(col.id, refOf(draft.plan), principal);
      if (confirmed.outcome !== 'confirmed') throw new Error(JSON.stringify(confirmed));
      expect(confirmed.run.model).toEqual(pin);
      expect(
        (await handle.runs.getRun(confirmed.run.innerRunId!))?.binding?.model?.upstreamModelId
      ).toBe('chosen-upstream');
      await collab.askInput(confirmed.run.id, 'Any more?');
      expect(
        await collab.submitInput(confirmed.run.id, {
          authorId: 'user-1',
          answer: 'More',
          modelPreference: 'other-model'
        })
      ).toMatchObject({ outcome: 'rejected', reason: 'model-selection-mismatch' });
      const continued = await collab.submitInput(confirmed.run.id, {
        authorId: 'user-1',
        answer: 'More',
        // The unchanged composer sends the selected catalog UUID while the
        // publication pins the model's logical identifier.
        modelPreference: 'catalog-chosen'
      });
      if (continued.outcome !== 'accepted') throw new Error(JSON.stringify(continued));
      expect(
        (await handle.runs.getRun(continued.run.innerRunId!))?.binding?.model?.upstreamModelId
      ).toBe('chosen-upstream');
      await runs.dispatchAll();
      await collab.reconcileAll();
      expect((await collab.getOuterRun(confirmed.run.id))?.status).toBe('succeeded');
    });

    it('does not create a model-bearing plan without an authority or confirm an unpinned historical choice', async () => {
      const h = await seed();
      expect(
        await h.collab.draftPlan({
          collaborationId: h.col.id,
          requestKey: 'unresolvable-choice',
          goal: 'Choose',
          modelPreference: 'chosen'
        })
      ).toMatchObject({ outcome: 'rejected', reason: 'plan-model:missing_service' });
      const content = { ...h.plan.content, preferences: { modelPreference: 'historical-model' } };
      vi.spyOn(h.handle.collab, 'getEntryPlan').mockResolvedValue({
        ...h.plan,
        content,
        digest: entryPlanDigest(h.plan.planId, h.plan.planRevision, content)
      });
      expect(
        await h.collab.confirmPlan(h.col.id, {
          ...refOf(h.plan),
          digest: entryPlanDigest(h.plan.planId, h.plan.planRevision, content)
        })
      ).toMatchObject({ outcome: 'rejected', reason: 'plan-model-unpinned' });
      expect(await h.handle.collab.listOuterRuns({ limit: 10 })).toEqual([]);
    });

    it('serializes competing edits and replays an old request without substituting its plan', async () => {
      const h = await seed();
      const requests = [0, 1].map((i) => ({
        collaborationId: h.col.id,
        requestKey: `edit-${i}`,
        goal: `goal-${i}`,
        expected: refOf(h.plan)
      }));
      const results = await Promise.all(requests.map((request) => h.collab.draftPlan(request)));
      expect(results.filter((result) => result.outcome === 'drafted')).toHaveLength(1);
      expect(results.filter((result) => result.outcome === 'rejected')).toHaveLength(1);
      const winner = results.findIndex((result) => result.outcome === 'drafted');
      expect(await h.collab.draftPlan(requests[winner]!)).toMatchObject({
        outcome: 'drafted',
        created: false,
        plan: { planRevision: 2 }
      });
      expect(await h.handle.collab.listOuterRuns({ limit: 10 })).toEqual([]);
    });

    it('creates one run and receipt for concurrent confirmations, and rejects another owner', async () => {
      const h = await seed();
      const owner = { subjectKind: 'user' as const, subjectId: 'user-1', source: 'ws-session' };
      const results = await Promise.all(
        Array.from({ length: 8 }, () => h.collab.confirmPlan(h.col.id, refOf(h.plan), owner))
      );
      expect(results.every((result) => result.outcome === 'confirmed')).toBe(true);
      const accepted = results.filter((result) => result.outcome === 'confirmed');
      expect(accepted.filter((result) => result.created)).toHaveLength(1);
      expect(new Set(accepted.map((result) => result.run.id)).size).toBe(1);
      expect(await h.handle.collab.listOuterRuns({ limit: 10 })).toHaveLength(1);
      expect(await h.handle.runs.listRuns(SCOPE, { limit: 10 })).toHaveLength(1);
      expect(
        await h.collab.confirmPlan(h.col.id, refOf(h.plan), { ...owner, subjectId: 'other' })
      ).toMatchObject({ outcome: 'rejected', reason: 'plan-owner-mismatch' });
    });

    it('refuses a revision superseded after service validation but before atomic admission', async () => {
      const h = await seed();
      const admit = h.handle.collab.admitEntryPlan.bind(h.handle.collab);
      vi.spyOn(h.handle.collab, 'admitEntryPlan').mockImplementationOnce(async (input) => {
        expect(
          await h.collab.draftPlan({
            collaborationId: h.col.id,
            requestKey: 'racing-edit',
            goal: 'replacement',
            expected: refOf(h.plan)
          })
        ).toMatchObject({ outcome: 'drafted' });
        return admit(input);
      });
      expect(await h.collab.confirmPlan(h.col.id, refOf(h.plan))).toMatchObject({
        outcome: 'rejected'
      });
      expect(await h.handle.collab.listOuterRuns({ limit: 10 })).toEqual([]);
      expect(await h.handle.runs.listRuns(SCOPE, { limit: 10 })).toEqual([]);
      expect(
        (await h.handle.collab.listEvents(h.col.id, 0, 100)).events.some((event) =>
          event.type.startsWith('run.')
        )
      ).toBe(false);
    });

    it('does not disclose the winning receipt to another concurrent submitter', async () => {
      const h = await seed();
      const results = await Promise.all(
        ['user-1', 'other'].map((subjectId) =>
          h.collab.confirmPlan(h.col.id, refOf(h.plan), {
            subjectKind: 'user',
            subjectId,
            source: 'ws-session'
          })
        )
      );
      expect(results.filter((result) => result.outcome === 'confirmed')).toHaveLength(1);
      expect(results.filter((result) => result.outcome === 'rejected')).toHaveLength(1);
      const run = (await h.handle.collab.listOuterRuns({ limit: 10 }))[0]!;
      expect(run.principal?.subjectId).toBe(
        ['user-1', 'other'][results.findIndex((result) => result.outcome === 'confirmed')]
      );
      expect(await h.handle.runs.listRuns(SCOPE, { limit: 10 })).toHaveLength(1);
    });

    if (backend === 'PostgreSQL') {
      it('rolls back the run, context and events when receipt persistence fails', async () => {
        const h = await seed();
        const collab = new CollaborationService({
          store: h.handle.collab,
          runs: h.runs,
          runLedger: h.handle.runs,
          scope: SCOPE,
          context: new CollaborationContextService(h.handle.collab, { allowTrustedLocal: true })
        });
        await h.handle.pool!
          .query(`CREATE FUNCTION fail_plan_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'receipt write failed'; END $$;
          CREATE TRIGGER fail_plan_receipt BEFORE UPDATE OF confirmed_run_id ON collaboration_entry_plans FOR EACH ROW EXECUTE FUNCTION fail_plan_receipt()`);
        const events = await h.handle.collab.listEvents(h.col.id, 0, 100);
        await expect(collab.confirmPlan(h.col.id, refOf(h.plan))).rejects.toThrow(
          'receipt write failed'
        );
        expect(await h.handle.collab.listOuterRuns({ limit: 10 })).toEqual([]);
        expect(await h.handle.runs.listRuns(SCOPE, { limit: 10 })).toEqual([]);
        expect(await h.handle.collab.listEvents(h.col.id, 0, 100)).toEqual(events);
        expect(
          (await h.handle.collab.getEntryPlan(h.col.id, h.plan.planId))?.confirmedRunId
        ).toBeNull();
        await h.handle.pool!.query('DROP TRIGGER fail_plan_receipt ON collaboration_entry_plans');
        expect(await collab.confirmPlan(h.col.id, refOf(h.plan))).toMatchObject({
          outcome: 'confirmed',
          created: true
        });
      });

      it.each(['edit-first', 'confirm-first'] as const)(
        'serializes real lock waiters: %s',
        async (order) => {
          const h = await seed();
          const pool = h.handle.pool!;
          const blocker = await pool.connect();
          const process = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
          const pid = process.rows[0]!.pid;
          const waitForBlocked = async (count: number) => {
            const deadline = Date.now() + 5000;
            while (Date.now() < deadline) {
              const { rows } = await blocker.query<{ count: string }>(
                `SELECT count(DISTINCT waiting.pid) FROM pg_locks waiting JOIN pg_locks held
                 USING (locktype,database,classid,objid,objsubid)
                 WHERE held.pid=$1 AND held.locktype='advisory' AND held.granted AND NOT waiting.granted`,
                [pid]
              );
              if (Number(rows[0]!.count) >= count) return;
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            throw new Error(`expected ${count} actual PostgreSQL lock waiters`);
          };
          const edit = () =>
            h.collab.draftPlan({
              collaborationId: h.col.id,
              requestKey: 'locked-edit',
              goal: 'new goal',
              expected: refOf(h.plan)
            });
          const confirm = () => h.collab.confirmPlan(h.col.id, refOf(h.plan));
          let first: ReturnType<typeof edit> | ReturnType<typeof confirm> | undefined;
          let second: ReturnType<typeof edit> | ReturnType<typeof confirm> | undefined;
          try {
            await blocker.query('BEGIN');
            await blocker.query(
              "SELECT pg_advisory_xact_lock(hashtextextended('collaboration-events:' || $1, 0))",
              [h.col.id]
            );
            first = order === 'edit-first' ? edit() : confirm();
            void first.catch(() => {});
            await waitForBlocked(1);
            second = order === 'edit-first' ? confirm() : edit();
            void second.catch(() => {});
            await waitForBlocked(2);
            await blocker.query('COMMIT');
            const results = await Promise.all([first, second]);
            expect(results[order === 'edit-first' ? 0 : 1]).toMatchObject({ outcome: 'drafted' });
            expect(results[order === 'edit-first' ? 1 : 0]).toMatchObject({
              outcome: order === 'edit-first' ? 'rejected' : 'confirmed'
            });
            expect(await h.handle.collab.listOuterRuns({ limit: 10 })).toHaveLength(
              order === 'edit-first' ? 0 : 1
            );
            expect(await h.handle.runs.listRuns(SCOPE, { limit: 10 })).toHaveLength(
              order === 'edit-first' ? 0 : 1
            );
          } finally {
            await blocker.query('ROLLBACK');
            blocker.release();
            await Promise.allSettled([first, second]);
          }
        }
      );
    }

    it('drafts, chains, reads and confirms plan revisions', async () => {
      const handle = await make();
      const { collab } = await makeStack(handle);
      const collaboration = await collab.createCollaboration({
        kind: 'group',
        purpose: 'general',
        title: 'plans',
        ownerId: 'user-1'
      });

      const drafted = await collab.draftPlan({
        collaborationId: collaboration.id,
        requestKey: 'rk-1',
        goal: 'first goal'
      });
      if (drafted.outcome !== 'drafted') throw new Error('expected drafted');
      expect(drafted.created).toBe(true);
      expect(drafted.plan.planRevision).toBe(1);
      expect(drafted.plan.supersedes).toBeNull();
      expect(drafted.plan.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(drafted.plan.digest).toBe(
        entryPlanDigest(drafted.plan.planId, 1, drafted.plan.content)
      );

      // Draft idempotency: same requestKey returns the original revision.
      const replay = await collab.draftPlan({
        collaborationId: collaboration.id,
        requestKey: 'rk-1',
        goal: 'first goal'
      });
      if (replay.outcome !== 'drafted') throw new Error('expected drafted');
      expect(replay.created).toBe(false);
      expect(replay.plan.digest).toBe(drafted.plan.digest);

      // Chaining requires the exact latest ref.
      const stale = await collab.draftPlan({
        collaborationId: collaboration.id,
        requestKey: 'rk-2',
        goal: 'second goal',
        expected: { ...refOf(drafted.plan), digest: `sha256:${'0'.repeat(64)}` }
      });
      expect(stale).toMatchObject({ outcome: 'rejected', reason: 'plan-mismatch' });

      const revised = await collab.draftPlan({
        collaborationId: collaboration.id,
        requestKey: 'rk-2',
        goal: 'second goal',
        expected: refOf(drafted.plan)
      });
      if (revised.outcome !== 'drafted') throw new Error('expected drafted');
      expect(revised.plan.planRevision).toBe(2);
      expect(revised.plan.supersedes).toMatchObject(refOf(drafted.plan));
      expect(revised.plan.digest).not.toBe(drafted.plan.digest);

      // getPlan honors exact refs and refuses tampered digests.
      const got = await collab.getPlan(collaboration.id, refOf(revised.plan));
      expect(got.outcome).toBe('found');
      const tampered = await collab.getPlan(collaboration.id, {
        ...refOf(revised.plan),
        digest: `sha256:${'f'.repeat(64)}`
      });
      expect(tampered).toMatchObject({ outcome: 'rejected', reason: 'plan-mismatch' });
      const missing = await collab.getPlan(collaboration.id, {
        planId: 'plan_nope',
        planRevision: 1,
        digest: `sha256:${'a'.repeat(64)}`
      });
      expect(missing).toMatchObject({ outcome: 'rejected', reason: 'plan-not-found' });

      // Confirm binds exactly one run; replays return the original.
      const confirmed = await collab.confirmPlan(collaboration.id, refOf(revised.plan));
      if (confirmed.outcome !== 'confirmed') throw new Error('expected confirmed');
      expect(confirmed.created).toBe(true);
      expect(confirmed.run.prompt).toBe('second goal');
      expect(confirmed.plan.confirmedRunId).toBe(confirmed.run.id);

      const again = await collab.confirmPlan(collaboration.id, refOf(revised.plan));
      if (again.outcome !== 'confirmed') throw new Error('expected confirmed');
      expect(again.created).toBe(false);
      expect(again.run.id).toBe(confirmed.run.id);

      // An unconfirmed historical revision may be read, but cannot start work.
      expect(await collab.confirmPlan(collaboration.id, refOf(drafted.plan))).toMatchObject({
        outcome: 'rejected'
      });
      expect(await handle.collab.listOuterRuns({ limit: 10 })).toHaveLength(1);
      const next = await collab.draftPlan({
        collaborationId: collaboration.id,
        requestKey: 'rk-3',
        goal: 'third goal',
        expected: refOf(revised.plan)
      });
      expect(next.outcome).toBe('drafted');
      // An accepted historical revision still returns the exact original receipt.
      expect(await collab.confirmPlan(collaboration.id, refOf(revised.plan))).toMatchObject({
        outcome: 'confirmed',
        created: false,
        run: { id: confirmed.run.id }
      });
      expect(
        await collab.draftPlan({
          collaborationId: collaboration.id,
          requestKey: 'rk-2',
          goal: 'second goal',
          expected: refOf(drafted.plan)
        })
      ).toMatchObject({
        outcome: 'drafted',
        created: false,
        plan: { digest: revised.plan.digest }
      });
      expect(
        await collab.draftPlan({
          collaborationId: collaboration.id,
          requestKey: 'rk-2',
          goal: 'different goal',
          expected: refOf(drafted.plan)
        })
      ).toMatchObject({ outcome: 'rejected', reason: 'plan-request-conflict' });
    });

    it('resolves participants only through pin-proven published agents', async () => {
      const handle = await make();
      const pinned: PublishedAgentResolver = {
        async resolve({ agentId, outerPrompt }) {
          if (agentId === 'ghost') return null;
          return {
            agentId,
            prompt: outerPrompt,
            tools: [],
            pin:
              agentId === 'pinned-a'
                ? {
                    installationId: 'inst-1',
                    installationVersion: 3,
                    releaseId: 'rel-1',
                    revisionId: 'rev-1',
                    revisionDigest: 'b'.repeat(64)
                  }
                : null
          };
        }
      };
      const { collab } = await makeStack(handle, pinned);
      const collaboration = await collab.createCollaboration({
        kind: 'group',
        purpose: 'general',
        title: 'plans',
        ownerId: 'user-1'
      });
      const drafted = await collab.draftPlan({
        collaborationId: collaboration.id,
        requestKey: 'rk-agents',
        goal: 'coordinate',
        agentIds: ['pinned-a', 'unpinned-b', 'ghost']
      });
      if (drafted.outcome !== 'drafted') throw new Error('expected drafted');
      const content = drafted.plan.content as {
        participants: Array<{ capability: { id: string; digest: string } }>;
        degradationReason: string;
      };
      // Only the pin-proven agent lands as a participant; the others are
      // honestly recorded as degraded, never invented.
      expect(content.participants).toHaveLength(1);
      expect(content.participants[0]!.capability).toMatchObject({
        id: 'pinned-a',
        revision: 'rev-1',
        digest: `sha256:${'b'.repeat(64)}`
      });
      expect(content.degradationReason).toContain('unpinned-b');
      expect(content.degradationReason).toContain('ghost');
      expect(await collab.confirmPlan(collaboration.id, refOf(drafted.plan))).toMatchObject({
        outcome: 'rejected',
        reason: 'plan-agents-unresolved'
      });
      expect(await collab.listOuterRuns(collaboration.id, 10)).toEqual([]);
    });

    it('executes one planned Agent and keeps its accepted run through acknowledgment loss and publication changes', async () => {
      const handle = await make();
      let available = true;
      const resolver: PublishedAgentResolver = {
        async resolve({ agentId, outerPrompt }) {
          return available
            ? {
                agentId,
                prompt: `SELECTED_AGENT_INSTRUCTIONS ${outerPrompt}`,
                tools: ['test.echo'],
                pin: {
                  installationId: 'inst-selected',
                  installationVersion: 1,
                  releaseId: 'release-selected',
                  revisionId: 'revision-selected',
                  revisionDigest: `sha256:${'b'.repeat(64)}`
                }
              }
            : null;
        }
      };
      const first = await makeStack(handle, resolver);
      const col = await first.collab.createCollaboration({
        kind: 'group',
        purpose: 'general',
        title: 'Selected plan',
        ownerId: 'user-1'
      });
      const draft = await first.collab.draftPlan({
        collaborationId: col.id,
        requestKey: 'one-selected',
        goal: '[use-tool] execute selected',
        agentIds: ['agent-selected']
      });
      if (draft.outcome !== 'drafted') throw new Error('Plan missing');
      const principal = { subjectKind: 'user' as const, subjectId: 'user-1', source: 'ws-session' };
      const admit = handle.collab.admitEntryPlan.bind(handle.collab);
      vi.spyOn(handle.collab, 'admitEntryPlan').mockImplementationOnce(async (input) => {
        await admit(input);
        throw new Error('acknowledgment unavailable');
      });
      await expect(first.collab.confirmPlan(col.id, refOf(draft.plan), principal)).rejects.toThrow(
        'acknowledgment'
      );
      const accepted = (await handle.collab.listOuterRuns({ limit: 10 }))[0]!;
      expect(accepted.branches).toHaveLength(1);
      expect(accepted.status).toBe('received');
      expect(await handle.runs.listRuns(SCOPE, { limit: 10 })).toEqual([]);
      expect((await handle.collab.getEntryPlan(col.id, draft.plan.planId))?.confirmedRunId).toBe(
        accepted.id
      );
      expect(accepted.branches![0]).toMatchObject({
        agentId: 'agent-selected',
        binding: { revisionId: 'revision-selected' }
      });
      available = false;
      const restarted = await makeStack(handle, resolver);
      const recovered = await restarted.collab.confirmPlan(col.id, refOf(draft.plan), principal);
      expect(recovered).toMatchObject({
        outcome: 'confirmed',
        run: { id: accepted.id, innerRunId: accepted.innerRunId }
      });
      const started = await restarted.collab.reconcile(accepted.id);
      await restarted.runs.drain();
      expect((await restarted.collab.reconcile(accepted.id))?.status).toBe('succeeded');
      const calls = await handle.runs.listCalls(started!.innerRunId!);
      expect(calls.filter((call) => call.kind === 'tool')).toHaveLength(1);
      expect(
        JSON.stringify(calls.filter((call) => call.kind === 'model').map((call) => call.input))
      ).toContain('SELECTED_AGENT_INSTRUCTIONS');
      expect(
        await restarted.collab.confirmPlan(col.id, refOf(draft.plan), principal)
      ).toMatchObject({ outcome: 'confirmed', created: false });
      expect(
        await restarted.collab.confirmPlan(col.id, refOf(draft.plan), {
          ...principal,
          subjectId: 'other'
        })
      ).toMatchObject({ outcome: 'rejected', reason: 'plan-owner-mismatch' });
      expect(await handle.collab.listOuterRuns({ limit: 10 })).toHaveLength(1);
    });

    it('carries user answers and the selected publication into a single-Agent continuation', async () => {
      const handle = await make();
      const resolve = vi.fn(
        async ({ agentId, outerPrompt }: Parameters<PublishedAgentResolver['resolve']>[0]) => ({
          agentId,
          prompt: `SELECTED_SYSTEM ${outerPrompt}`,
          tools: [],
          pin: {
            installationId: 'inst-selected',
            installationVersion: 1,
            releaseId: 'release-selected',
            revisionId: 'revision-selected',
            revisionDigest: 'b'.repeat(64)
          }
        })
      );
      const { collab, runs } = await makeStack(handle, { resolve });
      const col = await collab.createCollaboration({
        kind: 'group',
        purpose: 'general',
        title: 'Continuation',
        ownerId: 'user-1'
      });
      const submitted = await collab.submitRun({
        collaborationId: col.id,
        requestKey: 'single-continuation',
        prompt: 'Original question',
        agents: ['selected']
      });
      if (submitted.outcome !== 'created') throw new Error('Run missing');
      expect(await collab.askInput(submitted.run.id, 'Which destination?')).toMatchObject({
        outcome: 'accepted'
      });
      const continued = await collab.submitInput(submitted.run.id, {
        authorId: 'user-1',
        answer: 'CONFIRMED_DESTINATION'
      });
      if (continued.outcome !== 'accepted') throw new Error('Continuation missing');
      expect(continued.run.innerRunId).not.toBe(submitted.run.innerRunId);
      expect(continued.run.branches![0]!.binding).toEqual(submitted.run.branches![0]!.binding);
      const native = (await handle.runs.getRun(continued.run.innerRunId!))!;
      expect(native.input.prompt).toContain('SELECTED_SYSTEM');
      expect(native.input.prompt).toContain('CONFIRMED_DESTINATION');
      expect(resolve).toHaveBeenCalledTimes(1);
      await runs.drain();
      expect((await collab.reconcile(submitted.run.id))?.status).toBe('succeeded');
    });

    it('refuses a changed planned revision before creating any run', async () => {
      const handle = await make();
      let revision = 'original';
      const { collab } = await makeStack(handle, {
        async resolve({ agentId, outerPrompt }) {
          return {
            agentId,
            prompt: outerPrompt,
            tools: [],
            pin: {
              installationId: 'inst-selected',
              installationVersion: 1,
              releaseId: 'release-selected',
              revisionId: revision,
              revisionDigest: 'c'.repeat(64)
            }
          };
        }
      });
      const col = await collab.createCollaboration({
        kind: 'group',
        purpose: 'general',
        title: 'Pinned plan',
        ownerId: 'user-1'
      });
      const draft = await collab.draftPlan({
        collaborationId: col.id,
        requestKey: 'pinned-plan',
        goal: 'Use selected revision',
        agentIds: ['agent-selected']
      });
      if (draft.outcome !== 'drafted') throw new Error('Plan missing');
      revision = 'substituted';
      expect(await collab.confirmPlan(col.id, refOf(draft.plan))).toMatchObject({
        outcome: 'rejected',
        reason: 'plan-agents-invalid'
      });
      expect(await handle.collab.listOuterRuns({ limit: 10 })).toHaveLength(0);
    });

    it('binds selected plugins to each published agent and refuses provider drift', async () => {
      const handle = await make();
      let providerRevisionId = 'provider-revision-1';
      const binding = () => ({
        pluginKey: 'plugin-one',
        capability: 'plugin.plugin-one',
        definitionRevisionDigest: `sha256:${'1'.repeat(64)}`,
        providerRevisionId,
        providerRevisionDigest: `sha256:${(providerRevisionId === 'provider-revision-1'
          ? '2'
          : '3'
        ).repeat(64)}`,
        providerKind: 'package' as const,
        providerProtocol: 'mcp' as const,
        sourceId: 'source-1',
        sourceRevisionId: 'source-revision-1',
        sourceRevisionDigest: `sha256:${'4'.repeat(64)}`,
        interfaceSchemaDigest: `sha256:${'5'.repeat(64)}`,
        policyDigest: `sha256:${'6'.repeat(64)}`,
        allowedOperations: ['search.query']
      });
      const { collab } = await makeStack(handle, {
        async resolve({ agentId, outerPrompt }) {
          const plugin = binding();
          return {
            agentId,
            prompt: outerPrompt,
            tools: [plugin.capability],
            plugins: [plugin],
            pin: {
              installationId: 'inst-plugin',
              installationVersion: 1,
              releaseId: 'release-plugin',
              revisionId: 'revision-plugin',
              revisionDigest: `sha256:${'7'.repeat(64)}`
            }
          };
        }
      });
      const col = await collab.createCollaboration({
        kind: 'group',
        purpose: 'general',
        title: 'Plugin plan',
        ownerId: 'user-1'
      });
      expect(
        await collab.submitRun({
          collaborationId: col.id,
          requestKey: 'plugin-direct',
          prompt: 'Do not bypass plugin planning',
          agents: ['agent-plugin']
        })
      ).toEqual({ outcome: 'rejected-plugin-plan' });
      expect(
        await collab.submitRun({
          collaborationId: col.id,
          requestKey: 'plugin-forged-closure',
          prompt: 'Do not trust direct provider closures',
          agents: ['agent-plugin'],
          agentPlugins: [{ agentId: 'agent-plugin', plugins: [binding()] }]
        })
      ).toEqual({ outcome: 'rejected-plugin-plan' });
      expect(await handle.collab.listOuterRuns({ limit: 10 })).toHaveLength(0);
      const selected = await collab.draftPlan({
        collaborationId: col.id,
        requestKey: 'plugin-selected',
        goal: 'Use one plugin',
        agentIds: ['agent-plugin'],
        plugins: { collaborationPluginIds: ['plugin-one'], agentOverrides: [] }
      });
      if (selected.outcome !== 'drafted') throw new Error(JSON.stringify(selected));
      expect(selected.plan.content['pluginCapabilities']).toEqual([
        {
          id: 'plugin-one',
          revision: 'provider-revision-1',
          digest: `sha256:${'2'.repeat(64)}`
        }
      ]);
      const confirmed = await collab.confirmPlan(col.id, refOf(selected.plan));
      if (confirmed.outcome !== 'confirmed') throw new Error(JSON.stringify(confirmed));
      expect(confirmed.run.branches?.[0]?.tools).toEqual(['plugin.plugin-one']);

      const drifting = await collab.draftPlan({
        collaborationId: col.id,
        requestKey: 'plugin-drift',
        goal: 'Detect plugin drift',
        agentIds: ['agent-plugin'],
        plugins: { collaborationPluginIds: ['plugin-one'], agentOverrides: [] }
      });
      if (drifting.outcome !== 'drafted') throw new Error(JSON.stringify(drifting));
      providerRevisionId = 'provider-revision-2';
      expect(await collab.confirmPlan(col.id, refOf(drifting.plan))).toMatchObject({
        outcome: 'rejected',
        reason: 'plan-agents-invalid'
      });
    });

    it('auto mode seals published plugins while honoring per-Agent exclusions', async () => {
      const handle = await make();
      const plugin = (key: string) => ({
        pluginKey: key,
        capability: `plugin.${key}`,
        definitionRevisionDigest: `sha256:${'1'.repeat(64)}`,
        providerRevisionId: `provider-${key}`,
        providerRevisionDigest: `sha256:${'2'.repeat(64)}`,
        providerKind: 'package' as const,
        providerProtocol: 'mcp' as const,
        sourceId: `source-${key}`,
        sourceRevisionId: `source-revision-${key}`,
        sourceRevisionDigest: `sha256:${'4'.repeat(64)}`,
        interfaceSchemaDigest: `sha256:${'5'.repeat(64)}`,
        policyDigest: `sha256:${'6'.repeat(64)}`,
        allowedOperations: ['search.query']
      });
      const { collab } = await makeStack(handle, {
        async resolve({ agentId, outerPrompt }) {
          return {
            agentId,
            prompt: outerPrompt,
            tools: ['plugin.plugin-one', 'plugin.plugin-two'],
            plugins: [plugin('plugin-one'), plugin('plugin-two')],
            pin: {
              installationId: 'inst-auto',
              installationVersion: 1,
              releaseId: 'release-auto',
              revisionId: 'revision-auto',
              revisionDigest: `sha256:${'7'.repeat(64)}`
            }
          };
        }
      });
      const col = await collab.createCollaboration({
        kind: 'group',
        purpose: 'general',
        title: 'Automatic plugins',
        ownerId: 'user-1'
      });
      const draft = await collab.draftPlan({
        collaborationId: col.id,
        requestKey: 'auto-plugins',
        goal: 'Use available plugins',
        agentIds: ['agent-auto'],
        capabilityMode: 'auto',
        plugins: {
          collaborationPluginIds: ['plugin-one'],
          agentOverrides: [
            { agentId: 'agent-auto', addPluginIds: [], excludePluginIds: ['plugin-one'] }
          ]
        }
      });
      if (draft.outcome !== 'drafted') throw new Error(JSON.stringify(draft));
      expect(draft.plan.content['pluginCapabilities']).toEqual([
        {
          id: 'plugin-two',
          revision: 'provider-plugin-two',
          digest: `sha256:${'2'.repeat(64)}`
        }
      ]);
      const confirmed = await collab.confirmPlan(col.id, refOf(draft.plan));
      if (confirmed.outcome !== 'confirmed') throw new Error(JSON.stringify(confirmed));
      expect(confirmed.run.branches?.[0]?.tools).toEqual(['plugin.plugin-two']);
      expect(await collab.confirmedPluginAdmission(confirmed.run)).toMatchObject({
        capabilityMode: 'auto',
        selection: draft.plan.content['plugins']
      });

      const implicit = await collab.draftPlan({
        collaborationId: col.id,
        requestKey: 'auto-plugins-implicit',
        goal: 'Use published plugins without a manual selection',
        agentIds: ['agent-auto'],
        capabilityMode: 'auto'
      });
      if (implicit.outcome !== 'drafted') throw new Error(JSON.stringify(implicit));
      const implicitRun = await collab.confirmPlan(col.id, refOf(implicit.plan));
      if (implicitRun.outcome !== 'confirmed') throw new Error(JSON.stringify(implicitRun));
      expect(implicitRun.run.branches?.[0]?.tools).toEqual([
        'plugin.plugin-one',
        'plugin.plugin-two'
      ]);
    });

    it('does not accept unconsumed plan selections or a modified stored plan', async () => {
      const handle = await make();
      const { collab } = await makeStack(handle);
      const col = await collab.createCollaboration({
        kind: 'group',
        purpose: 'general',
        title: 'Explicit selections',
        ownerId: 'user-1'
      });
      const selections: Array<Partial<Parameters<CollaborationService['draftPlan']>[0]>> = [
        { attachmentIds: ['attachment'] },
        { knowledgeGrants: [{ knowledgeId: 'selected' }] },
        { thinkingEffort: 'high' },
        { speedPreference: 'fast' }
      ];
      for (const [index, selection] of selections.entries()) {
        const draft = await collab.draftPlan({
          collaborationId: col.id,
          requestKey: `unavailable-${index}`,
          goal: 'Do not ignore selected resources',
          ...selection
        });
        if (selection.thinkingEffort || selection.speedPreference) {
          expect(draft).toMatchObject({
            outcome: 'rejected',
            reason: 'plan-model:missing_service'
          });
          continue;
        }
        if (draft.outcome !== 'drafted') throw new Error('Plan missing');
        expect(await collab.confirmPlan(col.id, refOf(draft.plan))).toMatchObject({
          outcome: 'rejected',
          reason: expect.stringContaining('plan-selection-unavailable:')
        });
      }
      expect(
        await collab.draftPlan({
          collaborationId: col.id,
          requestKey: 'plugin-without-agent',
          goal: 'Do not attach plugins to a free run',
          plugins: { collaborationPluginIds: ['plugin'], agentOverrides: [] }
        })
      ).toMatchObject({ outcome: 'rejected', reason: 'plan-plugins-require-agent' });
      const original = await collab.draftPlan({
        collaborationId: col.id,
        requestKey: 'integrity-plan',
        goal: 'Original content'
      });
      if (original.outcome !== 'drafted') throw new Error('Plan missing');
      vi.spyOn(handle.collab, 'getEntryPlan').mockResolvedValue({
        ...original.plan,
        content: { ...original.plan.content, goal: 'Modified after digest' }
      });
      expect(await collab.confirmPlan(col.id, refOf(original.plan))).toMatchObject({
        outcome: 'rejected',
        reason: 'plan-mismatch'
      });
      expect(await handle.collab.listOuterRuns({ limit: 100 })).toHaveLength(0);
    });

    it('records manual compaction with measured context accounting', async () => {
      const handle = await make();
      const { collab } = await makeStack(handle, undefined, true);
      const collaboration = await collab.createCollaboration({
        kind: 'group',
        purpose: 'general',
        title: 'compaction',
        ownerId: 'user-1'
      });
      // An empty collaboration compacts without emitting malformed frames.
      const empty = await collab.compactContext(collaboration.id);
      if (empty.outcome !== 'compacted') throw new Error('expected compacted');
      expect(empty.cycleId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
      expect(empty.dropped).toEqual({ conversationTurns: 0, observations: 0 });
      const emptyEvents = (await collab.listEvents(collaboration.id, 0, 50)).events.filter(
        (event) => event.type === 'lifecycle.event'
      );
      expect(emptyEvents).toHaveLength(0);

      await collab.postMessage({
        collaborationId: collaboration.id,
        type: 'text',
        authorType: 'human',
        authorId: 'user-1',
        content: 'one long conversation turn '.repeat(100)
      });
      await collab.submitRun({
        collaborationId: collaboration.id,
        requestKey: 'compact-run',
        prompt: 'observe me'
      });
      const compacted = await collab.compactContext(collaboration.id);
      if (compacted.outcome !== 'compacted') throw new Error('expected compacted');
      expect(compacted.dropped).toEqual({ conversationTurns: 1, observations: 0 });
      expect(compacted.memoryStatus).toBe('unavailable');
      const events = (await collab.listEvents(collaboration.id, 0, 50)).events.filter(
        (event) => event.type === 'lifecycle.event'
      );
      expect(events.map((event) => event.payload['stage'])).toEqual(['started', 'completed']);
      for (const event of events) {
        expect(event.payload['cycleId']).toBe(compacted.cycleId);
        expect(event.payload['trigger']).toBe('manual');
        expect(event.payload['dropped']).toEqual({ conversationTurns: 1, observations: 0 });
      }
      expect((events[0]!.payload['memory'] as Record<string, unknown>)['status']).toBe('pending');
      expect((events[1]!.payload['memory'] as Record<string, unknown>)['status']).toBe(
        'unavailable'
      );

      const unknown = await collab.compactContext('colb_missing');
      expect(unknown).toMatchObject({ outcome: 'rejected', reason: 'collaboration-missing' });
    });

    it('binds pending input/approval interactions to the exact run version', async () => {
      const handle = await make();
      const { collab } = await makeStack(handle);
      const collaboration = await collab.createCollaboration({
        kind: 'group',
        purpose: 'general',
        title: 'waits',
        ownerId: 'user-1'
      });
      const submitted = await collab.submitRun({
        collaborationId: collaboration.id,
        requestKey: 'wait-binding',
        prompt: 'hold'
      });
      if (submitted.outcome !== 'created') throw new Error('expected created');

      const asked = await collab.askInput(submitted.run.id, 'which?');
      if (asked.outcome !== 'accepted') throw new Error('expected accepted');
      expect(asked.run.waiting?.interactionId).toBeTruthy();
      expect(asked.run.waiting?.expectedVersion).toBe(asked.run.version);

      // A stale interaction id or version is refused; the exact pair resolves.
      const wrongId = await collab.submitInput(submitted.run.id, {
        authorId: 'user-1',
        answer: 'x',
        interactionId: 'ia_forged'
      });
      expect(wrongId).toMatchObject({ outcome: 'rejected', reason: 'input-mismatch' });
      const wrongVersion = await collab.submitInput(submitted.run.id, {
        authorId: 'user-1',
        answer: 'x',
        expectedVersion: asked.run.version + 3
      });
      expect(wrongVersion).toMatchObject({ outcome: 'rejected', reason: 'input-mismatch' });
      const exact = await collab.submitInput(submitted.run.id, {
        authorId: 'user-1',
        answer: 'the answer',
        interactionId: asked.run.waiting!.interactionId!,
        expectedVersion: asked.run.version
      });
      expect(exact.outcome).toBe('accepted');
      if (exact.outcome === 'accepted')
        expect(exact.messageId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    });
  });
}

function refOf(plan: { planId: string; planRevision: number; digest: string }) {
  return { planId: plan.planId, planRevision: plan.planRevision, digest: plan.digest };
}

planContract('in-memory', async () => ({
  collab: new InMemoryCollaborationStore(),
  runs: new InMemoryRunStore()
}));

const databaseConfig = resolve('.local/test-database.yaml');
if (existsSync(databaseConfig)) {
  const handles: { pool: Pool; schema: string }[] = [];
  planContract(
    'PostgreSQL',
    async () => {
      const config = await loadConfig(databaseConfig);
      if (!config.database) throw new Error('Integration database is not configured');
      const schema = `entry_plans_${randomBytes(8).toString('hex')}`;
      const pool = createPool(
        { ...boundedTestDatabase(config.database, schema), maxConnections: 5 },
        () => {}
      );
      handles.push({ pool, schema });
      await migrate(pool, resolve('migrations'), schema, { throughVersion: '0202' });
      const runtimeSchema = `entry_runtime_${randomBytes(8).toString('hex')}`;
      const runtimePool = createPool(boundedTestDatabase(config.database, runtimeSchema), () => {});
      handles.push({ pool: runtimePool, schema: runtimeSchema });
      await migrateTestSchema(runtimePool, runtimeSchema);
      return {
        collab: new PgCollaborationStore(pool, { pollIntervalMs: 25 }),
        runs: new PgRunStore(runtimePool),
        pool
      };
    },
    async () => {
      for (const { pool, schema } of handles.splice(0)) {
        try {
          await dropTestSchema(pool, schema);
        } finally {
          await pool.end();
        }
      }
    }
  );
}
