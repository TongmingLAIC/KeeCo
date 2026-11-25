import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import {
  AgentRunService,
  EchoModelAdapter,
  InMemoryRunStore,
  LocalTrustedTarget,
  PgRunStore,
  type RunStore,
  type ModelGenerateRequest,
  type ExecutionPrincipal
} from '@keeco/agent-runtime';
import {
  CollaborationContextService,
  CollaborationService,
  InMemoryCollaborationStore,
  PgCollaborationStore,
  approvalDecisionDigest,
  contextSnapshot,
  type CollaborationStore,
  type OuterRunRecord
} from './helpers/retired-collaboration/index.js';
import { runApproval } from './helpers/permission-policy.js';

const scope = { tenantId: 'context-tenant', workspaceId: 'default' };
const principal: ExecutionPrincipal = {
  ...scope,
  subject: { kind: 'user', id: 'owner' },
  source: 'ws-session',
  delegatedBy: null
};
const outerPrincipal = { subjectKind: 'user' as const, subjectId: 'owner', source: 'ws-session' };
const history = `Keep the opening fact. ${'very long shared history '.repeat(200)} Keep the final fact.`;

it('keeps Office grant digests stable after JSONB reorders object keys', () => {
  const grant = {
    documentId: 'office-document',
    version: 3,
    digest: 'a'.repeat(64),
    format: 'docx',
    blockId: 'p3'
  };
  const original = contextSnapshot([], 'smart', [grant]);
  const reordered = Object.fromEntries(Object.entries(grant).reverse()) as typeof grant;
  expect(contextSnapshot([], 'smart', [reordered]).digest).toBe(original.digest);
});

for (const backend of ['memory', 'pg'] as const) {
  const suite =
    backend === 'pg' && !existsSync('.local/test-database.yaml') ? describe.skip : describe;
  suite(`${backend} durable collaboration context`, () => {
    let ledger: RunStore;
    let store: CollaborationStore;
    let context: CollaborationContextService;
    let runs: AgentRunService;
    let collab: CollaborationService;
    let pool: Pool | undefined;
    let schema: string;
    const databases: { pool: Pool; schema: string }[] = [];
    let requests: ModelGenerateRequest[];
    let effects: number;
    function compose() {
      context = new CollaborationContextService(store);
      const echo = new EchoModelAdapter();
      runs = new AgentRunService({
        approvalPolicy: runApproval(ledger),
        store: ledger,
        scope,
        authority: 'context-test',
        contextReader: context,
        targets: [
          new LocalTrustedTarget(
            {
              id: 'recording-fixture',
              async generate(request) {
                const recorded = { ...request };
                // Record the protocol payload, not live cancellation/dispatch hooks.
                // The unmodified request still reaches the adapter below.
                delete recorded.signal;
                delete recorded.beforeDispatch;
                delete recorded.onDelta;
                requests.push(structuredClone(recorded));
                return echo.generate(request);
              }
            },
            [
              {
                id: 'context.write',
                version: '1.0.0',
                sideEffect: 'idempotent',
                async run(input) {
                  effects++;
                  return { text: input.text };
                }
              }
            ]
          )
        ]
      });
      collab = new CollaborationService({
        store,
        runs,
        runLedger: ledger,
        scope,
        context,
        publishedAgents: {
          async resolve(input) {
            return { agentId: input.agentId, prompt: input.outerPrompt, tools: ['context.write'] };
          }
        }
      });
    }
    beforeEach(async () => {
      requests = [];
      effects = 0;
      if (backend === 'pg') {
        const config = await loadConfig('.local/test-database.yaml');
        if (!config.database) throw new Error('Missing database');
        schema = `context_${randomBytes(8).toString('hex')}`;
        pool = createPool(
          { ...boundedTestDatabase(config.database, schema), maxConnections: 5 },
          () => {}
        );
        databases.push({ pool, schema });
        // The historical product writer ended at 0203. Its context history is
        // tested at 0202; current retirement remains covered separately.
        await migrate(pool, resolve('migrations'), schema, { throughVersion: '0202' });
        // The current execution ledger needs the full schema. Product history
        // and run dispatch do not share a SQL transaction in this fixture.
        const runtimeSchema = `context_runtime_${randomBytes(8).toString('hex')}`;
        const runtimePool = createPool(
          boundedTestDatabase(config.database, runtimeSchema),
          () => {}
        );
        databases.push({ pool: runtimePool, schema: runtimeSchema });
        await migrateTestSchema(runtimePool, runtimeSchema);
        ledger = new PgRunStore(runtimePool);
        store = new PgCollaborationStore(pool);
      } else {
        ledger = new InMemoryRunStore();
        store = new InMemoryCollaborationStore();
      }
      compose();
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      for (const database of databases.splice(0).reverse()) {
        try {
          await dropTestSchema(database.pool, database.schema);
        } finally {
          await database.pool.end();
        }
      }
      pool = undefined;
    });
    async function seeded() {
      const space = await collab.createCollaboration({
        kind: 'group',
        purpose: 'general',
        title: 'shared history',
        ownerId: 'owner'
      });
      const posted = await collab.postMessage({
        collaborationId: space.id,
        type: 'text',
        authorType: 'human',
        authorId: 'owner',
        content: history
      });
      if (posted.outcome !== 'posted') throw new Error('Message missing');
      return { id: space.id, messageId: posted.message.id };
    }
    async function submit(id: string, tools = false, requestKey = randomBytes(6).toString('hex')) {
      const result = await collab.submitRun({
        collaborationId: id,
        requestKey,
        prompt: tools ? '[use-tool] current operation' : 'current question',
        principal: outerPrincipal,
        ...(tools ? { agents: ['first', 'second'], approvalMode: 'always_ask' as const } : {})
      });
      if (result.outcome !== 'created') throw new Error(`Not created: ${result.outcome}`);
      return result.run;
    }
    async function approve(run: OuterRunRecord) {
      const interactionId = run.waiting!.interactionId!;
      return collab.decideApproval(run.id, {
        authorId: 'owner',
        approved: true,
        interactionId,
        expectedVersion: run.version,
        decisionKey: 'approve',
        decisionDigest: approvalDecisionDigest({
          runId: run.id,
          interactionId,
          expectedVersion: run.version,
          decisionKey: 'approve'
        })
      });
    }
    it('changes actual subsequent model inputs across worker restart while preserving recorded intents and raw messages', async () => {
      const space = await seeded();
      const run = await submit(space.id, true);
      await runs.drain();
      expect(requests).toHaveLength(2);
      expect(requests[0]!.transcript[0]?.content).toBe(history);
      const originalCall = (await ledger.listCalls(run.innerRunId!))[0]!;
      const compacted = await collab.compactContext(space.id);
      expect(compacted).toMatchObject({
        outcome: 'compacted',
        created: true,
        dropped: { conversationTurns: 1, observations: 0 }
      });
      const stored = (await store.getContextProjection(space.id))!;
      expect(stored.projectedCharacters).toBeLessThan(stored.sourceCharacters);
      compose();
      for (let i = 0; i < 2; i++) {
        const waiting = (await collab.reconcile(run.id))!;
        expect(waiting.status).toBe('waiting_input');
        await approve(waiting);
        await runs.drain();
      }
      expect((await collab.reconcile(run.id))?.status).toBe('succeeded');
      expect(effects).toBe(2);
      expect(requests).toHaveLength(4);
      expect(requests[2]!.transcript[0]?.content).toContain('Excerpt');
      expect(requests[2]!.transcript[0]?.content).toContain('opening fact');
      expect(requests[2]!.transcript[0]?.content).toContain('final fact');
      expect(JSON.stringify(requests[2]!.transcript).length).toBeLessThan(
        JSON.stringify(requests[0]!.transcript).length
      );
      expect(
        (await ledger.listCalls(run.innerRunId!)).find((call) => call.id === originalCall.id)?.input
      ).toEqual(originalCall.input);
      expect((await store.listMessages(space.id, { limit: 10 }))[0]?.content).toBe(history);
    });
    it('does not import messages posted after admission and keeps a duplicate request on its original snapshot', async () => {
      const space = await seeded();
      const run = await submit(space.id, false, 'stable');
      await collab.postMessage({
        collaborationId: space.id,
        type: 'text',
        authorType: 'human',
        authorId: 'owner',
        content: 'FUTURE SECRET'
      });
      await collab.compactContext(space.id);
      const replay = await collab.submitRun({
        collaborationId: space.id,
        requestKey: 'stable',
        prompt: 'current question',
        contextPolicy: 'smart',
        principal: outerPrincipal
      });
      expect(replay.outcome).toBe('duplicate');
      if (replay.outcome !== 'duplicate') throw new Error('No duplicate');
      expect(replay.run.context).toEqual(run.context);
      const loaded = await context.load({ reference: run.context!, principal, scope });
      expect(JSON.stringify(loaded)).not.toContain('FUTURE SECRET');
      await runs.drain();
      expect(requests[0]!.transcript[0]?.content).toBe(history); // intent existed before compaction
      const next = await submit(space.id);
      await runs.drain();
      expect(requests.at(-1)!.transcript.some((item) => item.content === 'FUTURE SECRET')).toBe(
        true
      );
      expect(next.context?.digest).not.toBe(run.context?.digest);
    });
    it('rejects forged references, foreign scope and foreign owners without a model effect', async () => {
      const space = await seeded();
      const run = await submit(space.id);
      for (const changed of [
        { reference: { ...run.context!, digest: 'forged' } },
        { principal: { ...principal, subject: { kind: 'user' as const, id: 'other' } } },
        { scope: { ...scope, tenantId: 'other' } }
      ]) {
        await expect(
          context.load({ reference: run.context!, principal, scope, ...changed })
        ).rejects.toThrow();
      }
      const missing = new AgentRunService({
        approvalPolicy: runApproval(ledger),
        store: ledger,
        scope,
        authority: 'unwired',
        targets: [new LocalTrustedTarget(new EchoModelAdapter(), [])]
      });
      expect(
        await missing.submit(
          { idempotencyKey: 'unwired', prompt: 'hello' },
          { principal, context: run.context! }
        )
      ).toMatchObject({ outcome: 'refused', reason: 'history_unavailable' });
      expect(requests).toHaveLength(0);
    });
    it('blocks already-queued model calls when their source message is withdrawn', async () => {
      const space = await seeded();
      const run = await submit(space.id);
      await store.withdrawMessage(space.id, space.messageId, new Date());
      compose();
      await runs.drain();
      expect(requests).toHaveLength(0);
      expect((await ledger.getRun(run.innerRunId!))?.status).toBe('failed');
      const next = await submit(space.id);
      await runs.drain();
      expect(JSON.stringify(requests)).not.toContain(history);
      expect((await ledger.getRun(next.innerRunId!))?.status).toBe('succeeded');
    });
    it('rechecks current collaboration membership at dispatch', async () => {
      const space = await seeded();
      const run = await submit(space.id);
      await store.removeParticipant({
        collaborationId: space.id,
        principalType: 'human',
        principalId: 'owner',
        actorType: 'human',
        actorId: 'owner',
        now: new Date()
      });
      await runs.drain();
      expect(requests).toHaveLength(0);
      expect((await ledger.getRun(run.innerRunId!))?.status).toBe('failed');
    });
    it('records no fake drop for empty/short context and serializes duplicate compaction', async () => {
      const empty = await collab.createCollaboration({
        kind: 'personal',
        purpose: 'general',
        title: 'empty',
        ownerId: 'owner'
      });
      expect(await collab.compactContext(empty.id)).toMatchObject({
        outcome: 'compacted',
        created: false,
        memoryStatus: 'unchanged',
        dropped: { conversationTurns: 0, observations: 0 }
      });
      await collab.postMessage({
        collaborationId: empty.id,
        type: 'text',
        authorType: 'human',
        authorId: 'owner',
        content: 'Short history stays intact.'
      });
      expect(await collab.compactContext(empty.id)).toMatchObject({
        created: false,
        memoryStatus: 'unchanged'
      });
      expect(
        (await store.listEvents(empty.id, 0, 100)).events.filter(
          (event) => event.type === 'lifecycle.event'
        )
      ).toHaveLength(0);
      const space = await seeded();
      const results = await Promise.all([
        collab.compactContext(space.id),
        collab.compactContext(space.id)
      ]);
      expect(results.filter((item) => item.outcome === 'compacted' && item.created)).toHaveLength(
        1
      );
      const events = (await store.listEvents(space.id, 0, 100)).events.filter(
        (event) => event.type === 'lifecycle.event'
      );
      expect(events.map((event) => event.payload['stage'])).toEqual(['started', 'completed']);
      expect(await collab.compactContext(space.id)).toMatchObject({
        outcome: 'compacted',
        created: false,
        dropped: { conversationTurns: 0, observations: 0 }
      });
    });
    it('retries a source change rather than overwriting a newer projection', async () => {
      const space = await seeded();
      const save = store.saveContextProjection.bind(store);
      vi.spyOn(store, 'saveContextProjection').mockImplementationOnce(async (projection) => {
        await collab.postMessage({
          collaborationId: space.id,
          type: 'text',
          authorType: 'human',
          authorId: 'owner',
          content: history + ' newer'
        });
        return save(projection);
      });
      expect(await collab.compactContext(space.id)).toMatchObject({
        outcome: 'compacted',
        created: true,
        dropped: { conversationTurns: 2, observations: 0 }
      });
    });
    it('does not recount existing excerpts when new short messages arrive', async () => {
      const space = await seeded();
      await collab.compactContext(space.id);
      await collab.postMessage({
        collaborationId: space.id,
        type: 'text',
        authorType: 'human',
        authorId: 'owner',
        content: 'A short new fact.'
      });
      expect(await collab.compactContext(space.id)).toMatchObject({
        created: false,
        dropped: { conversationTurns: 0, observations: 0 }
      });
      const unchanged = (await store.getContextProjection(space.id))!;
      expect(unchanged.projectedCharacters).toBe(unchanged.sourceCharacters);
      expect(
        (await store.listEvents(space.id, 0, 100)).events.filter(
          (event) => event.type === 'lifecycle.event'
        )
      ).toHaveLength(2);
      await collab.postMessage({
        collaborationId: space.id,
        type: 'text',
        authorType: 'human',
        authorId: 'owner',
        content: `${history} NEW LONG FACT`
      });
      expect(await collab.compactContext(space.id)).toMatchObject({
        created: true,
        dropped: { conversationTurns: 1, observations: 0 }
      });
      const changed = (await store.getContextProjection(space.id))!;
      expect(changed.projectedCharacters).toBeLessThan(changed.sourceCharacters);
    });
    it('refuses a corrupted projection rather than using invented instructions', async () => {
      const space = await seeded();
      const run = await submit(space.id);
      await collab.compactContext(space.id);
      const projection = (await store.getContextProjection(space.id))!;
      projection.replacements[0]!.content = 'invented replacement';
      vi.spyOn(store, 'getContextProjection').mockResolvedValue(projection);
      await expect(context.load({ reference: run.context!, principal, scope })).rejects.toThrow(
        'integrity'
      );
      await runs.drain();
      expect(requests).toHaveLength(0);
    });

    it('preserves concurrent messages and snapshots a committed public history', async () => {
      const space = await seeded();
      const posted = await Promise.all(
        Array.from({ length: 8 }, (_, index) =>
          collab.postMessage({
            collaborationId: space.id,
            type: 'text',
            authorType: 'human',
            authorId: 'owner',
            content: `${index}: ${history}`
          })
        )
      );
      expect(posted.every((result) => result.outcome === 'posted')).toBe(true);
      const messages = await store.listMessages(space.id, { limit: 100 });
      expect(new Set(messages.map((message) => message.seq)).size).toBe(9);
      const run = await submit(space.id);
      const snapshot = (await store.getRunContext(run.id))!;
      expect(snapshot.items.filter((item) => item.key.startsWith('message:'))).toHaveLength(9);
      expect(await collab.compactContext(space.id)).toMatchObject({
        created: true,
        dropped: { conversationTurns: 9, observations: 0 }
      });
    });

    if (backend === 'pg')
      it.each(['rename', 'invite'] as const)(
        'keeps parent FK locks compatible while %s waits for the event lock',
        async (operation) => {
          const space = await seeded();
          const col = (await store.getCollaboration(space.id))!;
          const controller = await pool!.connect();
          let pending: Promise<unknown> | undefined;
          try {
            await controller.query('BEGIN');
            const pid = (await controller.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
              .rows[0]!.pid;
            await controller.query(
              "SELECT pg_advisory_xact_lock(hashtextextended('collaboration-events:' || $1, 0))",
              [space.id]
            );
            pending = (
              operation === 'rename'
                ? store.renameCollaboration({
                    collaborationId: space.id,
                    title: 'Renamed',
                    expectedVersion: col.version,
                    actorType: 'human',
                    actorId: 'owner',
                    now: new Date()
                  })
                : store.addParticipant({
                    collaborationId: space.id,
                    participantId: 'prt_context_invite',
                    principalType: 'human',
                    principalId: 'invited',
                    role: 'contributor',
                    participantScope: 'collaboration',
                    actorType: 'human',
                    actorId: 'owner',
                    now: new Date()
                  })
            ).catch((error: unknown) => ({ error }));
            let waiting = false;
            for (let index = 0; index < 100; index++) {
              waiting =
                (
                  await pool!.query(
                    'SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
                    [pid]
                  )
                ).rowCount! > 0;
              if (waiting) break;
              await new Promise((done) => setTimeout(done, 10));
            }
            expect(waiting).toBe(true);
            // FK validation of a new message, run or projection needs this exact
            // parent lock while its transaction holds the event lock.
            expect(
              (
                await controller.query(
                  'SELECT id FROM collaborations WHERE id=$1 FOR KEY SHARE NOWAIT',
                  [space.id]
                )
              ).rowCount
            ).toBe(1);
          } finally {
            await controller.query('ROLLBACK');
            controller.release();
            if (pending)
              expect(await pending).toMatchObject({
                outcome: operation === 'rename' ? 'renamed' : 'added'
              });
          }
        }
      );

    it('includes public completed results in later runs and compacts actual observations', async () => {
      const space = await seeded();
      const first = await collab.submitRun({
        collaborationId: space.id,
        requestKey: 'long-result',
        prompt: history,
        principal: outerPrincipal
      });
      if (first.outcome !== 'created') throw new Error('Run missing');
      await runs.drain();
      expect((await collab.reconcile(first.run.id))?.status).toBe('succeeded');
      const next = await submit(space.id);
      const snapshot = (await store.getRunContext(next.id))!;
      expect(
        snapshot.items.some(
          (item) =>
            item.kind === 'observation' &&
            item.role === 'assistant' &&
            item.content.includes('opening fact')
        )
      ).toBe(true);
      expect(await collab.compactContext(space.id)).toMatchObject({
        created: true,
        dropped: { conversationTurns: 2, observations: 1 }
      });
      const loaded = await context.load({ reference: next.context!, principal, scope });
      expect(
        loaded.transcript.some(
          (item) => item.role === 'assistant' && item.content?.includes('Excerpt')
        )
      ).toBe(true);
    });

    it.each(['smart', 'isolated', 'explicit'] as const)(
      'seals %s history policy through plan confirmation and restart',
      async (policy) => {
        const space = await seeded();
        const draft = await collab.draftPlan({
          collaborationId: space.id,
          requestKey: 'policy-plan',
          goal: 'Policy question',
          contextPolicy: policy
        });
        if (draft.outcome !== 'drafted') throw new Error('Plan missing');
        const confirmed = await collab.confirmPlan(space.id, draft.plan, outerPrincipal);
        if (confirmed.outcome !== 'confirmed') throw new Error('Run missing');
        const snapshot = (await store.getRunContext(confirmed.run.id))!;
        expect(snapshot.policy).toBe(policy);
        if (policy === 'isolated') {
          const sourceRead = vi.spyOn(store, 'readContextItems');
          expect(
            await context.load({ reference: confirmed.run.context!, principal, scope })
          ).toEqual({ transcript: [], projectionId: null });
          expect(sourceRead).not.toHaveBeenCalled();
          sourceRead.mockRestore();
        }
        expect(snapshot.items.some((item) => item.content === history)).toBe(policy !== 'isolated');
        expect(
          await collab.submitRun({
            collaborationId: space.id,
            requestKey: `plan-confirm:${draft.plan.planId}:r1`,
            prompt: 'Policy question',
            approvalMode: 'on_demand',
            principal: outerPrincipal,
            contextPolicy: policy === 'isolated' ? 'smart' : 'isolated'
          })
        ).toMatchObject({ outcome: 'conflict' });
        compose();
        await runs.drain();
        expect(requests[0]!.transcript.some((item) => item.content === history)).toBe(
          policy !== 'isolated'
        );
        expect(await collab.confirmPlan(space.id, draft.plan, outerPrincipal)).toMatchObject({
          outcome: 'confirmed',
          created: false,
          run: { id: confirmed.run.id }
        });
      }
    );
  });
}
