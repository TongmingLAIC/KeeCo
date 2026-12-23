import { allowedSessionApplication } from './helpers/session-application.js';
import { deferred } from './helpers/resource-deferred.js';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import {
  createMemorySessionCore,
  InMemorySessionStore,
  SessionEventReader,
  SessionItemProjection,
  SessionPreviewHub,
  pluginLifecycleEvent
} from '@keeco/session';
import {
  registerSessionEventRoutes,
  sessionRunPreviewVisibility,
  type SessionEventRouteOptions
} from '../apps/api/src/session-events.js';

async function fixture(overrides: Partial<SessionEventRouteOptions> = {}, empty = false) {
  const store = new InMemorySessionStore(createMemorySessionCore());
  const scope = { tenantId: 'tenant-stream' };
  await store.createSession({
    ...scope,
    sessionId: 'stream-session',
    workspaceId: 'ws',
    ownerType: 'human',
    ownerId: 'owner',
    title: 'stream',
    now: new Date()
  });
  await store.addMembership({
    ...scope,
    sessionId: 'stream-session',
    principalType: 'human',
    principalId: 'viewer',
    role: 'viewer',
    historyGrant: true,
    now: new Date()
  });
  if (!empty)
    await store.appendEvents(scope, 'stream-session', [
      {
        eventId: 'hidden',
        type: 'private.notice',
        audience: 'owner',
        actor: { type: 'human', id: 'owner' },
        source: { kind: 'session', id: 'stream-session', eventId: 'hidden' },
        payload: { secret: 'hidden' },
        occurredAt: new Date()
      }
    ]);
  const reader = new SessionEventReader({ store });
  const app = Fastify();
  const hub = new SessionPreviewHub();
  registerSessionEventRoutes(app, {
    application: allowedSessionApplication,
    store,
    reader,
    projection: new SessionItemProjection({ store }),
    hub,
    resolveActor: () => ({ ...scope, userId: 'viewer' }),
    pollIntervalMs: 10,
    ...overrides
  });
  return { app, store, reader, scope, hub };
}

describe('Session event route read boundaries', () => {
  it('serves context statistics from authorized projected receipts, including explicit zero cache hits', async () => {
    const { app, store, scope } = await fixture({}, true);
    try {
      await store.appendEvents(
        scope,
        'stream-session',
        ['members', 'owner'].map((audience, i) => ({
          eventId: `usage:${i}`,
          type: 'call.updated',
          itemId: `call:${i}`,
          audience: audience as 'members' | 'owner',
          source: { kind: 'run' as const, id: 'r', eventId: `usage:${i}` },
          actor: { type: 'service' as const, id: 'run-projection' },
          occurredAt: new Date(),
          payload: {
            runId: 'r',
            callId: String(i),
            kind: 'model',
            status: 'succeeded',
            detail: JSON.stringify({ usage: { promptTokens: 100, cacheReadTokens: i ? 100 : 0 } })
          }
        }))
      );
      const response = await app.inject('/api/v1/sessions/stream-session/context-statistics');
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('private, no-store');
      expect(response.json().cache).toMatchObject({
        eligibleCalls: 1,
        reportedCalls: 1,
        hitRate: 0
      });
      expect((await app.inject('/api/v1/sessions/missing/context-statistics')).statusCode).toBe(
        404
      );
    } finally {
      await app.close();
    }
  });

  it('extends a timeline page to a visible question and serves earlier pages from the folded prefix', async () => {
    const reconcileMessages = vi.fn(async () => {});
    const refreshActivity = vi.fn(async () => {});
    const { app, store, scope } = await fixture({ reconcileMessages, refreshActivity }, true);
    const sessionId = 'stream-session';
    const row = (
      itemId: string,
      type: string,
      payload: unknown,
      audience = 'members' as const
    ) => ({
      eventId: itemId,
      type,
      itemId,
      payload,
      audience,
      actor: { type: 'human' as const, id: 'owner' },
      source: { kind: 'session' as const, id: sessionId, eventId: itemId },
      occurredAt: new Date()
    });
    const url = `/api/v1/sessions/${sessionId}/items?conversation=1&limit=2&roundBoundary=1`;
    try {
      await store.appendEvents(scope, sessionId, [
        row('input:old', 'history.user_message', { inputSeq: 1 }),
        row('reply:old', 'history.agent_message', { inputSeq: 1 }),
        row('open-question', 'question.asked', { inputSeq: 1 }),
        row('input:latest', 'history.user_message', { inputSeq: 2 }),
        ...Array.from({ length: 65 }, (_, i) => row(`step:${i}`, 'call.updated', { inputSeq: 2 })),
        { ...row('input:private', 'history.user_message', { inputSeq: 2 }), audience: 'owner' },
        row('reply:latest', 'history.agent_message', { inputSeq: 2 })
      ]);
      const first = await app.inject(`${url}&before=${Number.MAX_SAFE_INTEGER}`);
      expect(first.statusCode).toBe(200);
      const initial = first.json();
      expect(initial.items.map((item: { itemId: string }) => item.itemId)).toEqual([
        'open-question',
        'input:latest',
        ...Array.from({ length: 65 }, (_, i) => `step:${i}`),
        'reply:latest'
      ]);
      expect(initial.hasMore).toBe(true);
      expect(reconcileMessages).toHaveBeenCalledOnce();
      expect(refreshActivity).toHaveBeenCalledOnce();

      await store.appendEvents(scope, sessionId, [
        row('new-approval', 'call.updated', {
          inputSeq: 3,
          approval: { status: 'pending' }
        })
      ]);
      const older = await app.inject(`${url}&history=1&before=${initial.before}`);
      expect(older.statusCode).toBe(200);
      expect(older.json().items.map((item: { itemId: string }) => item.itemId)).toEqual([
        'input:old',
        'reply:old',
        'open-question'
      ]);
      expect(reconcileMessages).toHaveBeenCalledOnce();
      expect(refreshActivity).toHaveBeenCalledOnce();

      const live = await app.inject(`/api/v1/sessions/${sessionId}/items?after=${initial.through}`);
      expect(live.json().items).toMatchObject([
        { itemId: 'new-approval', payload: { approval: { status: 'pending' } } }
      ]);
      expect(refreshActivity).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });

  it('refuses malformed timeline parameters before projection and rechecks access after minting the cursor', async () => {
    const { app, store, reader, scope } = await fixture();
    const original = reader.cursorAt.bind(reader);
    const cursor = vi.spyOn(reader, 'cursorAt').mockImplementation(async (...args) => {
      const value = await original(...args);
      await store.removeMembership(scope, 'stream-session', 'human', 'viewer', new Date());
      return value;
    });
    const path = '/api/v1/sessions/stream-session/items?conversation=1';
    try {
      for (const invalid of ['before=1.5', 'history=yes', 'limit=1001']) {
        expect((await app.inject(path + '&' + invalid)).statusCode).toBe(400);
      }
      expect(cursor).not.toHaveBeenCalled();
      const refused = await app.inject(path + '&after=-1');
      expect(refused.statusCode).toBe(403);
      expect(refused.json()).not.toHaveProperty('items');
      expect(cursor).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  });

  it('returns a round with many folded steps whole within the scan ceiling', async () => {
    const { app, store, scope } = await fixture();
    const sessionId = 'stream-session';
    const now = new Date();
    const row = (itemId: string, type: string, payload: Record<string, unknown>) => ({
      eventId: itemId,
      type,
      actor: { type: 'human' as const, id: 'owner' },
      source: { kind: 'session' as const, id: sessionId, eventId: itemId },
      itemId,
      payload,
      occurredAt: now
    });
    try {
      // A single round with 210 folded tool steps — past the old 200 cap but under
      // the current ceiling. The whole round (question + steps + reply) returns
      // in one read so the first screen never halves a long round.
      await store.appendEvents(scope, sessionId, [
        row('input:latest', 'history.user_message', { inputSeq: 2 }),
        ...Array.from({ length: 210 }, (_, i) => row(`step:${i}`, 'call.updated', { inputSeq: 2 })),
        row('reply:latest', 'history.agent_message', { inputSeq: 2 })
      ]);
      const url = `/api/v1/sessions/${sessionId}/items?conversation=1&limit=2&roundBoundary=1`;
      const first = await app.inject(`${url}&before=${Number.MAX_SAFE_INTEGER}`);
      expect(first.statusCode).toBe(200);
      const initial = first.json();
      expect(initial.items).toHaveLength(212);
      expect(initial.truncated).toBe(false);
      const ids = initial.items.map((item: { itemId: string }) => item.itemId);
      expect(new Set(ids).size).toBe(ids.length);
      // The earliest item is the round's question, not a truncated mid-round.
      expect(ids[0]).toBe('input:latest');
      expect(ids).toContain('reply:latest');
    } finally {
      await app.close();
    }
  });

  it('flags a round that exceeds the scan ceiling as truncated instead of silently halving it', async () => {
    const { app, store, scope } = await fixture();
    const sessionId = 'stream-session';
    const now = new Date();
    const row = (itemId: string, type: string, payload: Record<string, unknown>) => ({
      eventId: itemId,
      type,
      actor: { type: 'human' as const, id: 'owner' },
      source: { kind: 'session' as const, id: sessionId, eventId: itemId },
      itemId,
      payload,
      occurredAt: now
    });
    try {
      // One round of 1005 steps exceeds the 1000 ceiling. The page stops at the
      // ceiling and reports `truncated` so the caller knows a round was split.
      await store.appendEvents(scope, sessionId, [
        row('input:latest', 'history.user_message', { inputSeq: 2 }),
        ...Array.from({ length: 1005 }, (_, i) =>
          row(`step:${i}`, 'call.updated', { inputSeq: 2 })
        ),
        row('reply:latest', 'history.agent_message', { inputSeq: 2 })
      ]);
      const url = `/api/v1/sessions/${sessionId}/items?conversation=1&limit=2&roundBoundary=1`;
      const first = await app.inject(`${url}&before=${Number.MAX_SAFE_INTEGER}`);
      expect(first.statusCode).toBe(200);
      const initial = first.json();
      expect(initial.items).toHaveLength(1000);
      expect(initial.hasMore).toBe(true);
      expect(initial.truncated).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('includes visible mounted plugins past a batch of private mounts until they are released', async () => {
    const { app, store, scope } = await fixture({}, true);
    const sessionId = 'stream-session';
    const now = new Date();
    const checkpoint = {
      revision: 1,
      state: 'mounted' as const,
      at: now.toISOString(),
      pluginId: 'fixture',
      installationId: 'installed-fixture',
      controlVersion: 1,
      dependencies: [],
      effects: { provided: [], capabilities: 1 }
    };
    const mounted = pluginLifecycleEvent('run', checkpoint, '载入插件 Fixture', 1);
    const privateMounts = Array.from({ length: 64 }, (_, index) => ({
      ...pluginLifecycleEvent(
        'run',
        { ...checkpoint, installationId: `private-${index}` },
        '载入插件 Private',
        1
      ),
      audience: 'owner' as const
    }));
    try {
      await store.appendEvents(scope, sessionId, [
        mounted,
        ...privateMounts,
        {
          eventId: 'recent',
          type: 'input.accepted',
          actor: { type: 'human', id: 'owner' },
          source: { kind: 'session', id: sessionId, eventId: 'recent' },
          itemId: 'input:recent',
          payload: { inputSeq: 2, text: 'A recent message' },
          occurredAt: now
        }
      ]);
      const url = `/api/v1/sessions/${sessionId}/items?conversation=1&limit=1&before=${Number.MAX_SAFE_INTEGER}`;
      const initial = await app.inject({ url });
      expect(initial.statusCode).toBe(200);
      expect(initial.json().items.map((item: { itemId: string }) => item.itemId)).toEqual([
        mounted.itemId,
        'input:recent'
      ]);
      await store.appendEvents(scope, sessionId, [
        pluginLifecycleEvent(
          'run',
          { ...checkpoint, revision: 2, state: 'released' },
          '载入插件 Fixture',
          1
        ),
        {
          eventId: 'next',
          type: 'input.accepted',
          actor: { type: 'human', id: 'owner' },
          source: { kind: 'session', id: sessionId, eventId: 'next' },
          itemId: 'input:next',
          payload: { inputSeq: 3 },
          occurredAt: now
        }
      ]);
      const released = await app.inject({ url });
      expect(released.statusCode).toBe(200);
      expect(released.json().items.map((item: { itemId: string }) => item.itemId)).toEqual([
        'input:next'
      ]);
    } finally {
      await app.close();
    }
  });

  it('starts an empty JSON and SSE tail before event zero and delivers the first rename', async () => {
    const { app, store, scope } = await fixture({ heartbeatMs: 20 }, true);
    const abort = new AbortController();
    let reading: Promise<void> | undefined;
    let text = '';
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const path = `${address}/api/v1/sessions/stream-session/events`;
      const initial = (await (await fetch(`${path}?from=head`)).json()) as {
        cursor: string;
        events: unknown[];
      };
      expect(initial.events).toEqual([]);
      expect(JSON.parse(Buffer.from(initial.cursor, 'base64url').toString()).q).toBe(-1);
      const response = await fetch(`${path}?stream=1&from=head`, { signal: abort.signal });
      const stream = response.body!.getReader();
      reading = (async () => {
        try {
          for (;;) {
            const next = await stream.read();
            if (next.done) break;
            text += new TextDecoder().decode(next.value);
          }
        } catch {
          /* canceled by test */
        }
      })();
      await vi.waitFor(() => expect(text).toContain('"heartbeat"'));
      await store.appendEvents(scope, 'stream-session', [
        {
          eventId: 'first-title',
          type: 'session.renamed',
          actor: { type: 'human', id: 'owner' },
          source: { kind: 'session', id: 'stream-session', eventId: 'first-title' },
          payload: { title: '首个事件标题', revision: 1 },
          occurredAt: new Date()
        }
      ]);
      await vi.waitFor(() => expect(text).toContain('首个事件标题'), { timeout: 2000 });
      const next = (await (
        await fetch(`${path}?cursor=${encodeURIComponent(initial.cursor)}`)
      ).json()) as { events: { seq: string; type: string }[] };
      expect(next.events).toMatchObject([{ seq: '0', type: 'session.renamed' }]);
    } finally {
      abort.abort();
      await reading;
      await app.close();
    }
  });

  it('restores only the latest authorized model statuses when opening a live poll', async () => {
    const visible = sessionRunPreviewVisibility(
      async (_scope, _sessionId, runId) => runId === 'r1'
    );
    const { app, hub } = await fixture({ previewVisible: visible });
    const retry = (runId: string, chunkIndex: number, attempt: number | null) => ({
      sessionId: 'stream-session',
      runId,
      itemId: `model-retry:${runId}:a1`,
      anchorItemId: `native-call:${runId}:model`,
      attemptId: 'a1',
      streamEpoch: 'a1',
      chunkIndex,
      delta: '',
      modelRetry:
        attempt === null ? null : { attempt, maxRetries: 10, reason: 'provider_timeout' as const }
    });
    const open = () => app.inject('/api/v1/sessions/stream-session/events?from=head&previewSeq=0');

    try {
      const unsubscribe = hub.subscribe('stream-session', () => {});
      hub.publish(retry('r1', 0, 1));
      hub.publish(retry('r1', 1, 2));
      hub.publish(retry('r2', 0, 1));
      hub.publish({
        ...retry('r1', 2, 3),
        modelRetry: undefined,
        itemId: 'message:r1:model',
        delta: 'text'
      });
      unsubscribe();

      const resumed: unknown[] = [];
      const close = hub.subscribe('stream-session', (frame) => resumed.push(frame));
      expect(resumed).toEqual([retry('r1', 1, 2), retry('r2', 0, 1)]);
      close();

      expect((await open()).json().previews).toEqual([
        { seq: expect.any(Number), frame: retry('r1', 1, 2) }
      ]);
      hub.publish(retry('r1', 2, null));
      hub.publish(retry('r1', 0, 1));
      expect((await open()).json().previews).toEqual([]);

      const thinking = {
        ...retry('r1', 0, null),
        itemId: 'model-thinking:r1:a1',
        modelRetry: undefined,
        modelThinking: true
      };
      hub.publish(thinking);
      hub.publish({
        ...thinking,
        runId: 'r2',
        itemId: 'model-thinking:r2:a1',
        anchorItemId: 'call:c2'
      });
      hub.publish({ ...thinking, itemId: 'message:r1:other', delta: 'private' });
      expect((await open()).json().previews).toEqual([
        { seq: expect.any(Number), frame: thinking }
      ]);
      hub.publish({ ...thinking, chunkIndex: 1, modelThinking: false });
      hub.publish(thinking);
      expect((await open()).json().previews).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('recovers only the authorized fragments of a message that continues after reconnect', async () => {
    const { app, hub } = await fixture({
      previewVisible: async (_scope, _session, frame) => frame.runId === 'r1'
    });
    const frame = {
      sessionId: 'stream-session',
      runId: 'r1',
      itemId: 'message:r1:model',
      attemptId: 'a1',
      streamEpoch: 'e1',
      chunkIndex: 0,
      delta: 'summary',
      contentKind: 'reasoning_summary' as const
    };
    const denied = { ...frame, runId: 'r2', itemId: 'message:r2:model', delta: 'private' };
    const abort = new AbortController();
    try {
      const disconnect = hub.subscribe(frame.sessionId, () => {});
      hub.publish({ ...frame, streamEpoch: 'old', delta: 'stale' });
      hub.publish({ ...frame, itemId: 'message:r1:other', delta: 'unrelated' });
      hub.publish(frame);
      disconnect();
      hub.publish(denied);
      for (let i = 1; i <= 40; i++)
        hub.publish({ ...frame, chunkIndex: i, contentKind: 'text', delta: String(i) });

      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const response = await fetch(
        `${address}/api/v1/sessions/stream-session/events?stream=1&from=head`,
        {
          signal: abort.signal
        }
      );
      const stream = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      hub.publish({ ...denied, chunkIndex: 1 });
      hub.publish({ ...frame, chunkIndex: 41, contentKind: 'text', delta: 'continued' });
      hub.publish({ ...frame, chunkIndex: 42, contentKind: 'text', delta: 'done' });
      let text = '';
      while (!text.includes('"delta":"done"')) {
        const next = await stream.read();
        if (next.done) break;
        text += next.value;
      }
      expect(text).not.toMatch(/private|stale|unrelated/);
      expect(text).toContain('"delta":"summary"');
      expect([...text.matchAll(/"chunkIndex":(\d+)/g)].map((match) => Number(match[1]))).toEqual(
        Array.from({ length: 43 }, (_, i) => i)
      );
    } finally {
      abort.abort();
      await app.close();
    }
  });

  it('checks each queued preview and delivers visible deltas in order before the commit', async () => {
    const gate = deferred<boolean>();
    const readRun = vi.fn(() => gate.promise);
    const visible = vi.fn(sessionRunPreviewVisibility(readRun));
    const { app, hub, reader, store, scope } = await fixture({ previewVisible: visible }, true);
    const abort = new AbortController();
    let text = '';
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const response = await fetch(`${address}/api/v1/sessions/stream-session/events?stream=1`, {
        signal: abort.signal
      });
      const stream = response.body!.getReader();
      const reading = (async () => {
        try {
          for (;;) {
            const next = await stream.read();
            if (next.done) break;
            text += new TextDecoder().decode(next.value);
          }
        } catch {
          /* canceled by test */
        }
      })();
      for (let chunkIndex = 0; chunkIndex < 65; chunkIndex++)
        hub.publish({
          sessionId: 'stream-session',
          runId: 'r1',
          itemId: chunkIndex === 12 ? 'message:other:x' : 'message:r1:x',
          attemptId: 'a1',
          streamEpoch: 'e1',
          chunkIndex,
          delta: chunkIndex === 12 ? 'private' : 'chunk'
        });
      const pageRead = deferred<void>();
      const read = reader.pageWithReason.bind(reader);
      vi.spyOn(reader, 'pageWithReason').mockImplementation(async (...args) => {
        const result = await read(...args);
        if (result.page.events.length) setImmediate(() => pageRead.resolve());
        return result;
      });
      await store.appendEvents(scope, 'stream-session', [
        {
          eventId: 'message:r1:x:receipt',
          type: 'agent.message.committed',
          itemId: 'message:r1:x',
          actor: { type: 'agent', id: 'r1' },
          source: { kind: 'run', id: 'r1', eventId: 'message:r1:x:receipt' },
          payload: { runId: 'r1', callId: 'x', status: 'succeeded' },
          occurredAt: new Date()
        }
      ]);
      await pageRead.promise;
      gate.resolve(true);
      await vi.waitFor(() => expect((text.match(/"kind":"preview"/g) ?? []).length).toBe(64));
      await vi.waitFor(() => expect(text).toContain('agent.message.committed'));
      expect(text.lastIndexOf('"kind":"preview"')).toBeLessThan(text.indexOf('"kind":"events"'));
      abort.abort();
      await reading;
      const indices = [...text.matchAll(/"chunkIndex":(\d+)/g)].map((match) => Number(match[1]));
      expect(visible).toHaveBeenCalledTimes(65);
      expect(readRun).toHaveBeenCalledTimes(3); // 32, 32 and 1 frames, with a fresh lookup per batch.
      expect(text).not.toContain('private');
      expect(indices).toEqual(
        Array.from({ length: 65 }, (_, index) => index).filter((i) => i !== 12)
      );
    } finally {
      gate.resolve(false);
      abort.abort();
      await app.close();
    }
  });
  it('returns structured activity facts from authorized incremental item reads', async () => {
    const { app, store, scope } = await fixture();
    const append = async (status: string, output: unknown) =>
      store.appendEvents(scope, 'stream-session', [
        {
          eventId: `call-${status}`,
          type: 'call.updated',
          itemId: 'call:c1',
          actor: { type: 'service', id: 'test' },
          source: { kind: 'run', id: 'r1', eventId: `call-${status}` },
          payload: {
            tool: 'text.normalize',
            status,
            detail: JSON.stringify({ parameters: { text: ' hello ' }, output })
          },
          occurredAt: new Date()
        }
      ]);
    try {
      await append('running', null);
      const first = await app.inject('/api/v1/sessions/stream-session/items');
      expect(first.statusCode).toBe(200);
      expect(first.json().items[0].payload.activity).toMatchObject({
        action: 'normalize',
        target: 'hello'
      });
      expect(first.json().items[0].payload.runId).toBe('r1');
      await append('succeeded', { text: 'hello' });
      const next = await app.inject(
        `/api/v1/sessions/stream-session/items?after=${first.json().through}`
      );
      expect(next.json().items).toHaveLength(1);
      expect(next.json().items[0].payload.activity.result).toBe('hello');
      expect(next.json().items[0].revision).toBeGreaterThan(first.json().items[0].revision);
    } finally {
      await app.close();
    }
  });

  it('refuses a page when membership is revoked during its read', async () => {
    const { app, store, reader, scope } = await fixture();
    const original = reader.pageWithReason.bind(reader);
    vi.spyOn(reader, 'pageWithReason').mockImplementation(async (...args) => {
      const page = await original(...args);
      await store.removeMembership(scope, 'stream-session', 'human', 'viewer', new Date());
      return page;
    });
    try {
      const response = await app.inject('/api/v1/sessions/stream-session/events');
      expect(response.statusCode).toBe(403);
      expect(response.body).not.toContain('hidden');
    } finally {
      await app.close();
    }
  });

  it('advances the SSE cursor past filtered events even when no visible events are emitted', async () => {
    const { app, store, reader, scope } = await fixture();
    const original = reader.pageWithReason.bind(reader);
    let finish!: () => void;
    const polled = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const cursors: Array<string | undefined> = [];
    vi.spyOn(reader, 'pageWithReason').mockImplementation(async (...args) => {
      cursors.push(args[3]?.cursor);
      const result = await original(...args);
      if (cursors.length >= 2) finish();
      return result;
    });
    const abort = new AbortController();
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const response = await fetch(`${address}/api/v1/sessions/stream-session/events?stream=1`, {
        signal: abort.signal
      });
      expect(response.status).toBe(200);
      await vi.waitFor(() => expect(cursors.length).toBe(1));
      const oldHead = await store.eventHead(scope, 'stream-session');
      await store.appendEvents(scope, 'stream-session', [
        {
          eventId: 'next-hidden',
          type: 'private.notice',
          audience: 'owner',
          actor: { type: 'human', id: 'owner' },
          source: { kind: 'session', id: 'stream-session', eventId: 'next-hidden' },
          payload: {},
          occurredAt: new Date()
        }
      ]);
      await polled;
      expect(cursors[1]).toBeDefined();
      const decoded = JSON.parse(Buffer.from(cursors[1]!, 'base64url').toString());
      expect(decoded.q).toBe(oldHead);
    } finally {
      abort.abort();
      await app.close();
    }
  });

  it('skips idle projection reads but still closes an idle stream promptly on revocation', async () => {
    const { app, store, reader, scope } = await fixture();
    const pages = vi.spyOn(reader, 'pageWithReason');
    const memberships = vi.spyOn(store, 'listMemberships');
    const abort = new AbortController();
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const response = await fetch(`${address}/api/v1/sessions/stream-session/events?stream=1`, {
        signal: abort.signal
      });
      await vi.waitFor(() => expect(memberships.mock.calls.length).toBeGreaterThan(5));
      expect(pages).toHaveBeenCalledTimes(1);
      await store.removeMembership(scope, 'stream-session', 'human', 'viewer', new Date());
      const body = response.body!.getReader();
      await expect(body.read()).resolves.toMatchObject({ done: true });
    } finally {
      abort.abort();
      await app.close();
    }
  });

  it('continues a backlog beyond one drain batch without waiting for idle repair', async () => {
    const { app, store, reader, scope } = await fixture();
    await store.appendEvents(
      scope,
      'stream-session',
      Array.from({ length: 2100 }, (_, index) => ({
        eventId: `backlog-${index}`,
        type: 'public.notice',
        audience: 'members' as const,
        actor: { type: 'human' as const, id: 'owner' },
        source: { kind: 'session' as const, id: 'stream-session', eventId: `backlog-${index}` },
        payload: {},
        occurredAt: new Date()
      }))
    );
    const pages = vi.spyOn(reader, 'pageWithReason');
    const abort = new AbortController();
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      await fetch(`${address}/api/v1/sessions/stream-session/events?stream=1`, {
        signal: abort.signal
      });
      await vi.waitFor(() => expect(pages.mock.calls.length).toBeGreaterThan(20), {
        timeout: 3000
      });
    } finally {
      abort.abort();
      await app.close();
    }
  });

  it('starts a fresh page stream at the event head instead of replaying the whole log', async () => {
    const { app, store, reader, scope } = await fixture();
    await store.appendEvents(scope, 'stream-session', [
      {
        eventId: 'old-visible',
        type: 'call.updated',
        itemId: 'call:old',
        actor: { type: 'service', id: 'test' },
        source: { kind: 'run', id: 'r1', eventId: 'old-visible' },
        payload: { tool: 'web.search', status: 'succeeded' },
        occurredAt: new Date()
      }
    ]);
    const head = await store.eventHead(scope, 'stream-session');
    const original = reader.pageWithReason.bind(reader);
    let finish!: () => void;
    const polled = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const cursors: Array<string | undefined> = [];
    vi.spyOn(reader, 'pageWithReason').mockImplementation(async (...args) => {
      cursors.push(args[3]?.cursor);
      const result = await original(...args);
      finish();
      return result;
    });
    const abort = new AbortController();
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const response = await fetch(
        `${address}/api/v1/sessions/stream-session/events?stream=1&from=head`,
        { signal: abort.signal }
      );
      expect(response.status).toBe(200);
      await polled;
      expect(cursors[0]).toBeDefined();
      const decoded = JSON.parse(Buffer.from(cursors[0]!, 'base64url').toString());
      expect(decoded.q).toBe(head);
    } finally {
      abort.abort();
      await app.close();
    }
  });

  // ---- Task8 D14: application permission at the FINAL disclosure seams ----------------
  // The guard double throws the same error shape the live application
  // authority throws (applicationPublicMessage); these tests pin the seam
  // interleaving, while the real-authority end-to-end deny matrix lives in
  // tests/app-store-sessions-policy.local.test.ts.

  const applicationGuardDouble = (deny: { read: boolean }) =>
    ({
      withPermissions: async <T>(
        _principal: { tenantId: string; userId: string },
        permissions: readonly string[],
        task: () => Promise<T>
      ): Promise<T> => {
        if (permissions.includes('sessions.read') && deny.read) {
          const message = '此会话权限已关闭。';
          throw Object.assign(new Error(message), {
            statusCode: 403,
            applicationPublicMessage: message
          });
        }
        return task();
      }
    }) as NonNullable<SessionEventRouteOptions['application']>;

  it('stops disclosure at the final seam when the application permission is revoked during the page await', async () => {
    const deny = { read: false };
    const { app, store, reader, scope } = await fixture(
      { heartbeatMs: 20, application: applicationGuardDouble(deny) },
      true
    );
    const pause = deferred<void>();
    let parked = false;
    const original = reader.pageWithReason.bind(reader);
    vi.spyOn(reader, 'pageWithReason').mockImplementation(async (...args) => {
      if (parked) await pause.promise;
      return original(...args);
    });
    const abort = new AbortController();
    let text = '';
    let reading: Promise<void> | undefined;
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const response = await fetch(
        `${address}/api/v1/sessions/stream-session/events?stream=1&from=head`,
        { signal: abort.signal }
      );
      expect(response.status).toBe(200);
      const stream = response.body!.getReader();
      reading = (async () => {
        try {
          for (;;) {
            const next = await stream.read();
            if (next.done) break;
            text += new TextDecoder().decode(next.value);
          }
        } catch {
          /* canceled by test */
        }
      })();
      await vi.waitFor(() => expect(text).toContain('"heartbeat"'));
      // Park the NEXT durable poll inside its page read, then append content.
      parked = true;
      await store.appendEvents(scope, 'stream-session', [
        {
          eventId: 'seam-title',
          type: 'session.renamed',
          actor: { type: 'human', id: 'owner' },
          source: { kind: 'session', id: 'stream-session', eventId: 'seam-title' },
          payload: { title: '撤销窗口标题', revision: 1 },
          occurredAt: new Date()
        }
      ]);
      await new Promise((resolve) => setTimeout(resolve, 60));
      // The poll passed its entry check while allowed and is now parked after
      // the page read — revoke here, then let the page resolve.
      deny.read = true;
      pause.resolve();
      parked = false;
      await vi.waitFor(() => expect(text).toContain('"resync_required"'), { timeout: 2000 });
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(text).not.toContain('撤销窗口标题');
      // Re-granting recovers disclosure through the guarded reads.
      deny.read = false;
      await store.appendEvents(scope, 'stream-session', [
        {
          eventId: 'seam-title-2',
          type: 'session.renamed',
          actor: { type: 'human', id: 'owner' },
          source: { kind: 'session', id: 'stream-session', eventId: 'seam-title-2' },
          payload: { title: '恢复后标题', revision: 2 },
          occurredAt: new Date()
        }
      ]);
      await vi.waitFor(() => expect(text).toContain('恢复后标题'), { timeout: 3000 });
    } finally {
      pause.resolve();
      abort.abort();
      await reading;
      await app.close();
    }
  });

  it('checks the application permission again before emitting an in-flight preview', async () => {
    const deny = { read: false };
    const gate = deferred<boolean>();
    const checking = deferred<void>();
    const { app, hub } = await fixture({
      heartbeatMs: 20,
      previewVisible: () => {
        checking.resolve();
        return gate.promise;
      },
      application: applicationGuardDouble(deny)
    });
    const abort = new AbortController();
    let text = '';
    let reading: Promise<void> | undefined;
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const response = await fetch(
        `${address}/api/v1/sessions/stream-session/events?stream=1&from=head`,
        { signal: abort.signal }
      );
      expect(response.status).toBe(200);
      const stream = response.body!.getReader();
      reading = (async () => {
        try {
          for (;;) {
            const next = await stream.read();
            if (next.done) break;
            text += new TextDecoder().decode(next.value);
          }
        } catch {
          /* canceled by test */
        }
      })();
      await vi.waitFor(() => expect(text).toContain('"heartbeat"'));
      // The preview is parked inside its member-visibility await.
      hub.publish({
        sessionId: 'stream-session',
        runId: 'r-seam',
        itemId: 'message:r-seam:x',
        attemptId: 'a1',
        streamEpoch: 'e1',
        chunkIndex: 0,
        delta: 'in-flight-preview'
      });
      await checking.promise;
      hub.publish({
        sessionId: 'stream-session',
        runId: 'r-seam',
        itemId: 'message:r-seam:x',
        attemptId: 'a1',
        streamEpoch: 'e1',
        chunkIndex: 1,
        delta: 'queued-before-revocation'
      });
      deny.read = true;
      gate.resolve(true);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(text).not.toContain('"kind":"preview"');
      // After re-granting, a fresh preview is disclosed again. Wait for the
      // re-grant resync first: previews parked before the re-allowed beat are
      // disposable by contract and may be dropped in the transition window.
      deny.read = false;
      await vi.waitFor(
        () => expect((text.match(/"resync_required"/g) ?? []).length).toBeGreaterThanOrEqual(2),
        { timeout: 3000 }
      );
      hub.publish({
        sessionId: 'stream-session',
        runId: 'r-seam',
        itemId: 'message:r-seam:y',
        attemptId: 'a2',
        streamEpoch: 'e1',
        chunkIndex: 0,
        delta: 'recovered-preview'
      });
      await vi.waitFor(() => expect(text).toContain('recovered-preview'), { timeout: 3000 });
      expect(text).not.toContain('queued-before-revocation');
      expect(text).not.toContain('in-flight-preview');
    } finally {
      gate.resolve(false);
      abort.abort();
      await reading;
      await app.close();
    }
  });
});
