import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { sessionEventItemShape, type SessionEventRow } from '@keeco/session';
import { conversationEvent } from '../packages/plugins/src/modules/sessions/service/src/conversation-events.js';
import { createPluginBriefContext } from '../apps/api/src/plugin-brief-context.js';

const installationId = newEntityId(),
  briefId = newEntityId(),
  evidenceId = newEntityId(),
  imageId = newEntityId();
function delivery(legacy = false, typed = false): SessionEventRow {
  const namespace = legacy ? 'application' : 'plugin';
  const eventId = newEntityId(),
    runId = newEntityId(),
    callId = 'tool:knowledge-call';
  return {
    eventId,
    type: namespace + '.delivery',
    actor: { type: 'service', id: namespace + '-host' },
    source: { kind: 'run', id: runId, eventId },
    cause: { runId, callId },
    itemId: namespace + '-delivery:' + (legacy ? '' : runId + ':') + callId,
    occurredAt: new Date(),
    schemaVersion: 1,
    sessionId: newEntityId(),
    seq: 1,
    payload: {
      runId,
      callId,
      text: 'Delivered brief',
      [namespace + 'Delivery']: {
        name: '知识订阅',
        artifactId: briefId,
        evidenceId,
        partial: false,
        ...(typed ? { mediaType: 'text/markdown' } : {}),
        ...(legacy
          ? {}
          : { installationId, packageKey: 'knowledge-subscription', operation: 'knowledge.brief' })
      }
    }
  };
}
it.each([
  [false, false],
  [false, true],
  [true, false]
])(
  'reads an authenticated brief and checks its original event again, legacy=%s typed=%s',
  async (legacy, typed) => {
    let events = [delivery(legacy, typed)];
    const read = vi.fn(async (id: string) => ({
      mediaType:
        id === briefId ? 'text/markdown' : id === evidenceId ? 'application/json' : 'image/jpeg',
      content: Buffer.from(
        id === evidenceId
          ? JSON.stringify({
              report: { title: '新闻', items: [{ text: '文章', sources: ['S1'] }] },
              articles: [{ id: 'S1', source: '量子位', images: [{ artifact_id: imageId }] }]
            })
          : 'bytes'
      )
    }));
    const verified = vi.fn(async () => true);
    const context = createPluginBriefContext({
      installationId,
      events: async () => events,
      legacyKnowledgeBrief: verified,
      read
    });
    expect(sessionEventItemShape(events[0]!)).toMatchObject({
      kind: 'agent_message',
      payload: { lastEventType: events[0]!.type }
    });
    await expect(context.read(imageId)).rejects.toThrow('app_host_artifact_scope_denied');
    expect(await context.context()).toMatchObject({
      briefId,
      evidenceId,
      imageIds: [imageId],
      sourceNames: { S1: '量子位' }
    });
    expect(verified).toHaveBeenCalledTimes(legacy ? 1 : 0);
    await expect(context.read(newEntityId())).rejects.toThrow('app_host_artifact_scope_denied');
    expect(await context.read(imageId)).toMatchObject({ id: imageId, mime: 'image/jpeg' });
    events = [];
    await expect(context.read(imageId)).rejects.toThrow('app_host_brief_context_missing');
  }
);
it.each([false, true])(
  'replays progress as a timeline notice with its original source, legacy=%s',
  (legacy) => {
    const event = delivery(legacy);
    event.type = event.type.replace('delivery', 'progress');
    event.itemId = event.itemId!.replace('delivery', 'progress');
    event.payload = {
      runId: event.source.id,
      callId: 'tool:knowledge-call',
      stage: 'fetch',
      text: 'Fetching source'
    };
    expect(sessionEventItemShape(event)).toMatchObject({
      kind: 'notice',
      payload: { lastEventType: event.type, stage: 'fetch' }
    });
    expect(conversationEvent(event)).toMatchObject({ type: event.type, itemId: event.itemId });
  }
);
it('refuses cross-host actors, mismatched cause and a forged delivery field during replay and reads', async () => {
  const source = delivery(),
    historic = delivery(true);
  const payload = source.payload as { runId: string; callId: string; pluginDelivery: object };
  const forged = [
    { ...source, type: 'agent.message.committed' },
    { ...source, actor: historic.actor },
    { ...historic, actor: source.actor },
    { ...source, source: { ...source.source, id: newEntityId() } },
    { ...source, itemId: 'plugin-delivery:unrelated' },
    { ...source, payload: { ...payload, callId: 'other' } }
  ];
  for (const event of forged) {
    expect(sessionEventItemShape(event)).toBeNull();
    expect(conversationEvent(event)).toBeNull();
  }
  const events = [
    ...forged,
    historic,
    { ...source, type: 'agent.message.committed' },
    ...[
      { partial: true },
      { installationId: newEntityId() },
      { packageKey: 'unrelated' },
      { operation: 'knowledge.video' }
    ].map((patch) => ({
      ...source,
      payload: { ...payload, pluginDelivery: { ...payload.pluginDelivery, ...patch } }
    }))
  ];
  const read = vi.fn();
  const context = createPluginBriefContext({
    installationId,
    events: async () => events,
    legacyKnowledgeBrief: async () => false,
    read
  });
  await expect(context.context()).rejects.toThrow('app_host_brief_context_missing');
  expect(read).not.toHaveBeenCalled();
});
