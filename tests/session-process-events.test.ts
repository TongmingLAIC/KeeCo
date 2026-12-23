import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  appendProcessCheckpoint,
  appendProcessCheckpoints,
  createProcessPublisher,
  createMemorySessionCore,
  InMemorySessionStore,
  SessionEventReader,
  SessionItemProjection,
  type ProcessCheckpointInput,
  openSqliteSessionStore,
  pgSessionStore,
  type SqlSessionStore
} from '@keeco/session';
import { ConversationAssembler } from '@keeco/interaction-view/conversation';
import { withSessionProcess } from '@keeco/session/process-projection';
import { openMigratedTestPool } from './helpers/bounded-test-database.js';

const scope = { tenantId: 'process-contract' };
const now = new Date('2026-11-13T01:00:00Z');

for (const engine of ['memory', 'sqlite', 'postgresql'] as const) {
  const suite =
    engine === 'postgresql' && !existsSync('.local/test-database.yaml') ? describe.skip : describe;
  suite(`standard process events (${engine})`, () => {
    let store: InMemorySessionStore | SqlSessionStore;
    let sessionId: string;
    let itemId: string;
    let projection: SessionItemProjection;
    const cleanup: (() => Promise<unknown>)[] = [];
    beforeAll(async () => {
      if (engine === 'memory') store = new InMemorySessionStore(createMemorySessionCore());
      if (engine === 'sqlite') {
        const root = await mkdtemp(join(tmpdir(), 'keeco-process-events-'));
        cleanup.push(() => rm(root, { recursive: true, force: true }));
        const database = await SqliteDatabase.open(join(root, 'test.db'));
        cleanup.push(() => database.close());
        store = await openSqliteSessionStore(database);
      }
      if (engine === 'postgresql') {
        const config = await loadConfig('.local/test-database.yaml');
        if (!config.database) throw new Error('isolated test database required');
        store = pgSessionStore(await openMigratedTestPool(config.database, cleanup));
      }
    }, 60_000);
    afterAll(async () => {
      for (const close of cleanup.reverse()) await close();
    });
    beforeEach(async () => {
      sessionId = newEntityId();
      itemId = newEntityId();
      await store.createSession({
        sessionId,
        ...scope,
        workspaceId: 'workspace',
        ownerType: 'human',
        ownerId: 'owner',
        title: 'process contract',
        now
      });
      projection = new SessionItemProjection({ store });
    });
    const input = (
      revision = 1,
      overrides: Partial<ProcessCheckpointInput> = {}
    ): ProcessCheckpointInput => ({
      eventId: newEntityId(),
      itemId,
      generation: 0,
      revision,
      actor: { type: 'service', id: 'review' },
      audience: 'owner',
      now,
      process: {
        version: 1,
        kind: 'review',
        role: 'progress',
        status: 'running',
        title: '核对资料'
      },
      ...overrides
    });
    const events = () => store.listEvents(scope, sessionId, {});
    const items = async () => (await store.listItems(scope, sessionId)).map(withSessionProcess);

    it('feeds DSH actual persisted model, tool, approval and turn events across reload and prepend', async () => {
      const ids = {
        input: newEntityId(),
        model: newEntityId(),
        tool: newEntityId(),
        reply: newEntityId(),
        end: newEntityId()
      };
      const append = async (type: string, itemId: string, payload: Record<string, unknown>) => {
        const eventId = newEntityId();
        await store.appendEvents(scope, sessionId, [
          {
            eventId,
            type,
            itemId,
            source: { kind: 'run', id: 'run', eventId },
            actor: { type: 'service', id: 'run-projection' },
            payload: { runId: 'run', sourceInputSeq: 1, ...payload },
            occurredAt: now
          }
        ]);
      };
      await append('input.accepted', ids.input, { inputSeq: 1, text: '请核对资料' });
      await append('call.updated', ids.model, {
        kind: 'model',
        tool: 'model.generate',
        status: 'running'
      });
      await append('call.updated', ids.tool, {
        kind: 'tool',
        tool: 'review.read',
        status: 'running',
        approval: { status: 'pending' },
        detail: 'private tool parameters'
      });
      await projection.advance(scope, sessionId);
      const reader = new SessionEventReader({ store });
      const window = async (selected?: Awaited<ReturnType<typeof items>>) =>
        reader.conversationWindow(
          scope,
          sessionId,
          { audience: 'owner', historyFromInputSeq: 0 },
          selected ?? (await items()),
          await store.eventHead(scope, sessionId)
        );
      const pending = await window();
      expect(pending.map((event) => event.seq)).toEqual(['0', '1', '2']);
      expect(pending[2]?.process.status).toBe('waiting');
      expect(JSON.stringify(pending)).not.toContain('private tool parameters');
      expect((await events()).events[2]?.payload).toHaveProperty('conversation.status', 'waiting');
      const assembler = new ConversationAssembler();
      const first = assembler.replace(await items(), [], pending);
      expect(first.nodes.map((node) => node.eventId)).toEqual(
        pending.map((event) => event.eventId)
      );
      await append('call.updated', ids.tool, {
        kind: 'tool',
        tool: 'review.read',
        status: 'succeeded',
        approval: { status: 'approved' }
      });
      await append('agent.message.committed', ids.reply, {
        outputLength: 3,
        phase: 'final_answer',
        status: 'succeeded'
      });
      await append('run.settled', ids.end, {
        status: 'succeeded',
        modelMessageProjection: true,
        resultItemId: ids.reply
      });
      await projection.advance(scope, sessionId);
      const loaded = await items(),
        complete = await window(loaded);
      const live = assembler.replace(loaded, [], complete);
      expect(live.nodes.map((node) => node.key)).toEqual(Object.values(ids));
      expect(live.byId.get(ids.tool)?.eventSeq).toBe('3');
      expect(live.byId.get(ids.reply)?.process.visibility).not.toBe('trajectory');
      const paged = new ConversationAssembler();
      paged.replace(
        loaded.filter((item) => item.itemId !== ids.input),
        [],
        complete.filter((event) => event.itemId !== ids.input)
      );
      expect(paged.replace(loaded, [], complete)).toEqual(live);
      await projection.rebuild(scope, sessionId);
      expect(new ConversationAssembler().replace(await items(), [], await window())).toEqual(live);
    });

    it('keeps the answer and its refusal at the same reply seat on reload and rebuild', async () => {
      const questionId = newEntityId();
      const id = 'question:' + questionId;
      const append = async (type: string, payload: Record<string, unknown>) => {
        const eventId = newEntityId();
        await store.appendEvents(scope, sessionId, [
          {
            eventId,
            type,
            itemId: id,
            source: { kind: 'question', id: questionId, eventId },
            actor: { type: 'service', id: 'delegation' },
            payload: { questionId, ...payload },
            occurredAt: now
          }
        ]);
      };
      await append('question.asked', {
        askedByRun: 'original',
        question: '使用哪个项目？',
        sourceInputSeq: 2
      });
      await append('question.answered', {
        askedByRun: 'original',
        answer: '人力资源',
        sourceInputSeq: 2
      });
      await append('question.follow_up_refused', {
        reason: 'unknown_side_effect',
        message: 'private failure detail'
      });
      await projection.advance(scope, sessionId);
      const check = async () => {
        const rows = await items();
        const window = await new SessionEventReader({ store }).conversationWindow(
          scope,
          sessionId,
          { audience: 'owner', historyFromInputSeq: 0 },
          rows,
          await store.eventHead(scope, sessionId)
        );
        const { nodes } = new ConversationAssembler().replace(rows, [], window);
        expect(nodes).toHaveLength(1);
        expect(nodes[0]).toMatchObject({
          key: id,
          item: {
            kind: 'question',
            payload: {
              answer: '人力资源',
              question: '使用哪个项目？',
              status: 'resolved',
              reason: 'unknown_side_effect',
              lastEventType: 'question.follow_up_refused'
            }
          },
          process: { kind: 'question', runId: 'original', status: 'succeeded' }
        });
        expect(JSON.stringify(nodes)).not.toContain('private failure detail');
        return rows[0]!;
      };
      const live = await check();
      await projection.rebuild(scope, sessionId);
      expect(await check()).toEqual(live);
      const legacy = withSessionProcess({
        ...live,
        kind: 'notice',
        payload: {
          ...(live.payload as Record<string, unknown>),
          message: 'private failure detail',
          conversation: {
            version: 1,
            kind: 'notice',
            role: 'progress',
            status: 'unknown',
            title: '处理过程'
          }
        }
      });
      expect(legacy.kind).toBe('question');
      expect(legacy.process).toMatchObject({
        kind: 'question',
        runId: 'original',
        status: 'succeeded'
      });
      expect(JSON.stringify(legacy)).not.toContain('private failure detail');
    });

    it('preserves domain meaning from native producers through storage, items, DSH and replay', async () => {
      const cases = [
        { type: 'surface.published', payload: {}, kind: 'surface', role: 'result' },
        { type: 'delivery.receipt', payload: {}, kind: 'delivery', role: 'result' },
        { type: 'artifact.validation', payload: {}, kind: 'artifact_version', role: 'result' },
        { type: 'resource.linked', payload: {}, kind: 'resource_notice', role: 'progress' },
        { type: 'goal.updated', payload: {}, kind: 'plan', role: 'progress' },
        {
          type: 'external.message.updated',
          payload: { text: '外部公开回复' },
          kind: 'assistant',
          role: 'progress'
        },
        {
          type: 'control.acknowledged',
          input: true,
          payload: {},
          kind: 'user_message',
          role: 'input'
        },
        { type: 'input.rejected', input: true, payload: {}, kind: 'user_message', role: 'input' },
        {
          type: 'input.delivery_deferred',
          input: true,
          payload: {},
          kind: 'user_message',
          role: 'input'
        },
        { type: 'skill.applied', payload: {}, kind: 'skill', role: 'progress' },
        {
          type: 'context.compaction',
          payload: { title: '正在整理上下文', status: 'running' },
          kind: 'context',
          role: 'progress'
        },
        { type: 'plugin.applied', payload: {}, kind: 'plugin', role: 'progress' },
        { type: 'question.answered', payload: {}, kind: 'question', role: 'progress' },
        { type: 'graph.sealed', payload: {}, kind: 'tool', role: 'progress', hidden: true },
        {
          type: 'run.settled',
          payload: { text: '旧运行最终答复' },
          kind: 'assistant',
          role: 'answer'
        },
        {
          type: 'run.settled',
          payload: { modelMessageProjection: true },
          kind: 'run',
          role: 'control'
        },
        {
          type: 'extension.progress',
          payload: { title: '扩展进展' },
          kind: 'notice',
          role: 'progress'
        }
      ];
      const expected = new Map<string, { kind: string; role: string }>();
      for (const scenario of cases) {
        const eventId = newEntityId();
        const id = `${scenario.input ? 'input:' : ''}${newEntityId()}`;
        expected.set(id, { kind: scenario.kind, role: scenario.role });
        await store.appendEvents(scope, sessionId, [
          {
            eventId,
            type: scenario.type,
            itemId: id,
            source: { kind: 'run', id: 'producer-run', eventId },
            actor: { type: 'service', id: 'producer' },
            payload: { status: 'succeeded', sourceInputSeq: 1, ...scenario.payload },
            occurredAt: now
          }
        ]);
      }
      const meetingId = `input:${newEntityId()}`,
        meetingEvent = newEntityId();
      expected.set(meetingId, { kind: 'notice', role: 'progress' });
      await store.appendEvents(scope, sessionId, [
        {
          eventId: meetingEvent,
          type: 'input.accepted',
          itemId: meetingId,
          source: { kind: 'run', id: 'producer-run', eventId: meetingEvent },
          actor: { type: 'service', id: 'meeting-organizer' },
          payload: { sourceInputSeq: 1 },
          occurredAt: now
        }
      ]);
      await projection.advance(scope, sessionId);
      const loaded = await items();
      const window = await new SessionEventReader({ store }).conversationWindow(
        scope,
        sessionId,
        { audience: 'owner', historyFromInputSeq: 0 },
        loaded,
        await store.eventHead(scope, sessionId)
      );
      expect(window).toHaveLength(expected.size);
      for (const event of window) {
        const domain = expected.get(event.itemId)!;
        expect(event.process).toMatchObject({ ...domain, runId: 'producer-run' });
        // An answered question carries its history visibility floor. A turn
        // association requires an explicit answering input from the Run.
        expect(event.process?.inputSeq).toBe(domain.kind === 'question' ? undefined : 1);
        expect(loaded.find((item) => item.itemId === event.itemId)?.process).toMatchObject(
          event.process
        );
      }
      expect(window.find((event) => event.itemId === meetingId)?.process).toMatchObject({
        background: true,
        groupId: `meeting:${sessionId}`,
        visibility: 'trajectory'
      });
      expect(window.find((event) => event.type === 'graph.sealed')?.process.visibility).toBe(
        'trajectory'
      );
      expect(window.find((event) => event.type === 'question.answered')?.process.status).toBe(
        'succeeded'
      );
      const assembled = new ConversationAssembler().replace(loaded, [], window);
      for (const node of assembled.nodes)
        expect(node.process).toMatchObject(expected.get(node.key)!);
      await projection.rebuild(scope, sessionId);
      expect(new ConversationAssembler().replace(await items(), [], window)).toEqual(assembled);
    });

    it('deduplicates within a batch, across retries and concurrent delivery without sequence gaps', async () => {
      const first = input(),
        second = input(2);
      await appendProcessCheckpoints(store, scope, sessionId, [first, first, second, second]);
      await Promise.all(
        Array.from({ length: 4 }, () =>
          appendProcessCheckpoints(store, scope, sessionId, [second, first])
        )
      );
      const log = await events();
      expect(log.events.map((event) => event.seq)).toEqual([0, 1]);
      expect(log.events.map((event) => event.eventId)).toEqual([first.eventId, second.eventId]);
      await projection.advance(scope, sessionId);
      expect((await items())[0]?.revision).toBe(2);
    });

    it('rejects changed facts under the same identity and rolls the entire batch back', async () => {
      const first = input();
      const conflict = { ...first, process: { ...first.process, title: 'changed fact' } };
      await expect(
        appendProcessCheckpoints(store, scope, sessionId, [first, conflict])
      ).rejects.toMatchObject({ code: 'event_identity_conflict' });
      expect((await events()).events).toHaveLength(0);
      await appendProcessCheckpoint(store, scope, sessionId, first);
      const fresh = input(2);
      await expect(
        appendProcessCheckpoints(store, scope, sessionId, [fresh, conflict])
      ).rejects.toMatchObject({ code: 'event_identity_conflict' });
      expect((await events()).events.map((event) => event.seq)).toEqual([0]);
      // Exercise PG's all-known fast path as well as its transactional path.
      await expect(
        appendProcessCheckpoint(store, scope, sessionId, conflict)
      ).rejects.toMatchObject({ code: 'event_identity_conflict' });
      await appendProcessCheckpoint(store, scope, sessionId, {
        ...first,
        now: new Date(now.getTime() + 1000)
      });
      expect((await events()).events[0]?.occurredAt).toEqual(now);
    });

    it('validates all checkpoints before a batch can publish any of them', async () => {
      await expect(
        appendProcessCheckpoints(store, scope, sessionId, [input(), input(-1)])
      ).rejects.toThrow();
      expect((await events()).events).toHaveLength(0);
      const first = input();
      const write = appendProcessCheckpoint(store, scope, sessionId, first);
      first.process.title = 'mutated by caller';
      first.actor.id = 'mutated actor';
      await write;
      await projection.advance(scope, sessionId);
      expect((await items())[0]?.process?.title).toBe('核对资料');
      expect((await events()).events[0]?.actor.id).toBe('review');
    });

    it('keeps late facts in the log without regressing the view, and replays identically', async () => {
      const running = input();
      const complete = input(3, { process: { ...running.process, status: 'succeeded' } });
      await appendProcessCheckpoints(store, scope, sessionId, [
        running,
        complete,
        input(2),
        input(4)
      ]);
      await projection.advance(scope, sessionId);
      const before = await items();
      expect(before[0]).toMatchObject({ revision: 2, process: { status: 'succeeded' } });
      expect((await events()).events).toHaveLength(4);
      const chat = new ConversationAssembler().replace(before);
      await projection.rebuild(scope, sessionId);
      expect(await items()).toEqual(before);
      expect(new ConversationAssembler().replace(await items())).toEqual(chat);
      // A host-owned recovery generation may restart revisions. Old workers cannot win.
      await appendProcessCheckpoints(store, scope, sessionId, [
        input(1, { generation: 1 }),
        input(100)
      ]);
      await projection.advance(scope, sessionId);
      expect((await items())[0]).toMatchObject({
        process: { status: 'running' },
        payload: { processSource: { generation: 1, revision: 1 } }
      });
    });

    it('resumes after a crash between item folding and watermark commit without duplicating nodes', async () => {
      await appendProcessCheckpoint(store, scope, sessionId, input());
      const crash = vi
        .spyOn(store, 'advanceProjectionOffset')
        .mockRejectedValueOnce(new Error('crash'));
      await expect(projection.advance(scope, sessionId)).rejects.toThrow('crash');
      crash.mockRestore();
      const recovered = new SessionItemProjection({ store });
      await recovered.advance(scope, sessionId);
      expect(await items()).toHaveLength(1);
      expect((await items())[0]?.revision).toBe(1);
      const snapshot = await items();
      await recovered.rebuild(scope, sessionId);
      expect(await items()).toEqual(snapshot);
    });

    it('rejects conflicting revisions and ownership before they can poison projection recovery', async () => {
      const first = input();
      await appendProcessCheckpoint(store, scope, sessionId, first);
      await projection.advance(scope, sessionId);
      const offset = await store.projectionOffset(scope, sessionId, 'items');
      await expect(
        appendProcessCheckpoint(
          store,
          scope,
          sessionId,
          input(1, { process: { ...first.process, title: 'conflicting revision' } })
        )
      ).rejects.toMatchObject({ code: 'event_identity_conflict' });
      await expect(
        appendProcessCheckpoint(
          store,
          scope,
          sessionId,
          input(2, { actor: { type: 'service', id: 'other-producer' } })
        )
      ).rejects.toMatchObject({ code: 'event_identity_conflict' });
      expect(await store.projectionOffset(scope, sessionId, 'items')).toBe(offset);
      expect((await events()).events).toHaveLength(1);
      await appendProcessCheckpoint(store, scope, sessionId, input(2));
      await projection.advance(scope, sessionId);
      expect((await items())[0]?.revision).toBe(2);
      const snapshot = await items();
      await projection.rebuild(scope, sessionId);
      expect(await items()).toEqual(snapshot);
    });

    it('binds authority in the host and leaves readable history after publisher disposal', async () => {
      const binding = {
        scope,
        sessionId,
        actor: { type: 'service' as const, id: 'review' },
        audience: 'owner' as const,
        generation: 2,
        kinds: ['review'],
        itemIds: [itemId]
      };
      const publisher = createProcessPublisher(store, binding);
      const first = input();
      // Extra JS properties cannot replace host-bound actor, audience or generation.
      await publisher.publish([
        {
          ...first,
          audience: 'members',
          generation: 99,
          actor: { type: 'service', id: 'forged' }
        } as ProcessCheckpointInput
      ]);
      expect((await events()).events[0]).toMatchObject({
        actor: binding.actor,
        audience: 'owner',
        payload: { processSource: { generation: 2 } }
      });
      await expect(
        publisher.publish([
          input(2, {
            process: { ...first.process, kind: 'other-plugin' }
          })
        ])
      ).rejects.toMatchObject({ code: 'permission_denied' });
      await expect(
        publisher.publish([
          input(2, {
            process: { ...first.process, runId: 'other-run' }
          })
        ])
      ).rejects.toMatchObject({ code: 'permission_denied' });
      await expect(publisher.publish([input(2, { itemId: newEntityId() })])).rejects.toMatchObject({
        code: 'permission_denied'
      });
      await expect(
        publisher.publish([input(2, { process: { ...first.process, inputSeq: 50 } })])
      ).rejects.toMatchObject({ code: 'permission_denied' });
      publisher.dispose();
      publisher.dispose();
      await expect(publisher.publish([input(2)])).rejects.toMatchObject({
        code: 'permission_denied'
      });
      await projection.rebuild(scope, sessionId);
      expect(new ConversationAssembler().replace(await items()).nodes[0]?.process.title).toBe(
        '核对资料'
      );
      await expect(
        appendProcessCheckpoint(store, { tenantId: 'another-tenant' }, sessionId, first)
      ).rejects.toMatchObject({ code: 'session_not_found' });
    });

    it('preserves old persisted checkpoint reads and legacy redelivery semantics', async () => {
      const old = input();
      const legacy = {
        eventId: old.eventId,
        itemId,
        type: 'process.updated',
        source: { kind: 'session', id: sessionId, eventId: old.eventId },
        actor: old.actor,
        audience: old.audience,
        payload: { process: old.process },
        occurredAt: now
      };
      await store.appendEvents(scope, sessionId, [
        legacy,
        { ...legacy, payload: { oldRetry: true } }
      ]);
      await projection.advance(scope, sessionId);
      expect((await items())[0]?.process?.title).toBe('核对资料');
      const done = input(2, { process: { ...old.process, status: 'succeeded' } });
      await appendProcessCheckpoint(store, scope, sessionId, done);
      const lateId = newEntityId();
      await store.appendEvents(scope, sessionId, [
        {
          ...legacy,
          eventId: lateId,
          source: { ...legacy.source, eventId: lateId }
        }
      ]);
      await projection.advance(scope, sessionId);
      expect((await items())[0]?.process?.status).toBe('succeeded');
      const snapshot = await items();
      await projection.rebuild(scope, sessionId);
      expect(await items()).toEqual(snapshot);
    });
  });
}
