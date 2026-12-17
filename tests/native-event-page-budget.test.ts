import { expect, it } from 'vitest';
import {
  createMemorySessionCore,
  InMemorySessionStore,
  readSessionItems,
  SessionEventReader,
  SessionItemProjection
} from '@keeco/session';
import {
  boundedNativeEventPage,
  boundedNativeSnapshot
} from '../apps/mobile/host/native-event-page.js';
import { validateTrustedSettlement } from '../apps/mobile/src/trusted-abi.js';

it.each([3, 70])(
  'reads a round of %i large receipts once and paginates beyond the transfer budget',
  async (count) => {
    const store = new InMemorySessionStore(createMemorySessionCore());
    const scope = { tenantId: 'local' };
    const sessionId = 'report';
    const now = new Date();
    await store.createSession({
      ...scope,
      sessionId,
      workspaceId: 'personal',
      ownerType: 'human',
      ownerId: 'owner',
      title: '报表',
      now
    });
    const detail = JSON.stringify({
      parameters: { operation: 'render' },
      output: { text: 'x'.repeat(122_000) }
    });
    const ids = ['question', ...Array.from({ length: count }, (_, i) => 'call:' + i), 'answer'];
    await store.appendEvents(
      scope,
      sessionId,
      ids.map((itemId) => ({
        itemId,
        eventId: itemId,
        occurredAt: now,
        actor: { type: 'human' as const, id: 'owner' },
        source: { kind: 'session' as const, id: sessionId, eventId: itemId },
        type:
          itemId === 'question'
            ? 'history.user_message'
            : itemId === 'answer'
              ? 'history.agent_message'
              : 'call.updated',
        payload: itemId.startsWith('call:')
          ? { inputSeq: 1, status: 'succeeded', tool: 'office.use', detail }
          : { inputSeq: 1, text: itemId }
      }))
    );
    let reads = 0;
    let checks = 0;
    const read = async (before = Number.MAX_SAFE_INTEGER) => {
      const result = await readSessionItems({
        scope,
        sessionId,
        store,
        reader: new SessionEventReader({ store }),
        projection: new SessionItemProjection({ store }),
        query: {
          before,
          conversation: true,
          roundBoundary: true,
          history: before < Number.MAX_SAFE_INTEGER,
          limit: 40
        },
        fitPage: boundedNativeSnapshot,
        async authorize() {
          checks++;
          return {
            access: { audience: 'owner' as const, historyFromInputSeq: 0 },
            policyRevision: 1
          };
        },
        async reconcileMessages() {},
        async refreshActivity() {},
        async hydrateItems(items) {
          if (items.length === ids.length) reads++;
          return items;
        }
      });
      if ('status' in result) throw new Error(result.code);
      return result;
    };
    let page = await read();
    expect(reads).toBe(1);
    expect(checks).toBe(2);
    expect(page.hasMore).toBe(count === 70);
    const received = page.items.map((item) => item.itemId);
    while (page.hasMore) {
      const before = page.before!;
      page = await read(before);
      expect(page.before).toBeLessThan(before);
      received.unshift(...page.items.map((item) => item.itemId));
    }
    expect(received).toEqual(ids);
  }
);

it('pages large durable turns under the native budget without losing contents or advancing unseen cursors', async () => {
  const events = Array.from({ length: 50 }, (_, index) => ({
    seq: String(index),
    payload: {
      entries: Array.from({ length: 150 }, (_, n) => ({ n, text: '真实工具内容'.repeat(30) }))
    }
  }));
  const received: typeof events = [];
  let after = -1;
  while (after < events.length - 1) {
    const page = await boundedNativeEventPage({
      events: events.slice(after + 1),
      cursor: '49',
      previews: [],
      afterPreview: 0,
      previewPending: false,
      previewsTruncated: false,
      resyncRequired: false,
      policyRevision: 1,
      cursorAt: async (seq) => String(seq)
    });
    expect(
      validateTrustedSettlement({
        kind: 'completion',
        callId: 'x'.repeat(128),
        ok: true,
        result: page
      }).ok
    ).toBe(true);
    received.push(...page.events);
    expect(Number(page.cursor)).toBe(Number(page.events.at(-1)!.seq));
    after = Number(page.cursor);
  }
  expect(received).toEqual(events);
});

it('keeps a complete legal large event for the shared transfer owner without advancing past it', async () => {
  const event = { seq: '1', text: '字'.repeat(100000) };
  const page = await boundedNativeEventPage({
    events: [event, { seq: '2', text: '后续回复' }],
    cursor: '2',
    previews: [],
    afterPreview: 0,
    previewPending: false,
    previewsTruncated: false,
    resyncRequired: false,
    policyRevision: 1,
    cursorAt: async (seq) => String(seq)
  });
  expect(page.events).toEqual([event]);
  expect(page.cursor).toBe('1');
  expect(page.eventsPending).toBe(true);
});

it('does not acknowledge data beyond the independent logical JSON budget', async () => {
  await expect(
    boundedNativeEventPage({
      events: [{ seq: '1', text: '字'.repeat(3_000_000) }],
      cursor: '1',
      previews: [],
      afterPreview: 0,
      previewPending: false,
      previewsTruncated: false,
      resyncRequired: false,
      policyRevision: 1,
      cursorAt: async (seq) => String(seq)
    })
  ).rejects.toThrow('session_event_exceeds_native_transport_budget');
});
