import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { sessionEventItemShape, type SessionEventRow } from '@keeco/session';
import { conversationEvent } from '../packages/session/src/conversation-events.js';
import { createPluginBriefContext } from '../packages/plugins/src/modules/knowledge-subscription/host/brief-context.js';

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
      verifyLegacyDelivery: verified,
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
// A brief that published no picture used to be refused before the video pass
// could try its pending URLs, so a CDN admitted after the brief ran could
// never be used for that brief. The context now lets a brief through when it
// left candidate URLs behind, and says which source each URL belongs to so a
// refusal during the video can still be attributed.
it.each([
  [
    'lets a pictureless brief through when it left pending URLs, with their sources',
    {
      report: { title: '新闻', items: [{ text: '文章', sources: ['S1'] }] },
      articles: [
        {
          id: 'S1',
          source: 'huggingface',
          images: [],
          pending_images: ['https://cdn-uploads.huggingface.co/a.png', 'https://x.test/b.png']
        }
      ]
    },
    'resolves',
    {
      imageIds: [],
      pendingImages: ['https://cdn-uploads.huggingface.co/a.png', 'https://x.test/b.png'],
      pendingImageSources: {
        'https://cdn-uploads.huggingface.co/a.png': 'huggingface',
        'https://x.test/b.png': 'huggingface'
      }
    }
  ],
  [
    'still refuses a pictureless brief that left no pending URL',
    {
      report: { title: '新闻', items: [{ text: '文章', sources: ['S1'] }] },
      articles: [{ id: 'S1', source: 'huggingface', images: [] }]
    },
    'rejects',
    'app_host_brief_images_missing'
  ]
] as const)('%s', async (_name, evidence, outcome, expected) => {
  const context = createPluginBriefContext({
    installationId,
    events: async () => [delivery()],
    verifyLegacyDelivery: async () => false,
    read: async (id: string) => ({
      mediaType: id === briefId ? 'text/markdown' : 'application/json',
      content: Buffer.from(id === evidenceId ? JSON.stringify(evidence) : 'bytes')
    })
  });
  const answer = context.context();
  if (outcome === 'rejects') {
    await expect(answer).rejects.toThrow(expected as string);
    return;
  }
  expect(await answer).toMatchObject(expected as object);
});
// A story should show the picture of the article it cites, so the context says
// which article owns which picture, and which article a pending URL came from.
// An article without an id has no owner and is left out.
it('says which article owns each picture and pending URL', async () => {
  const second = newEntityId(),
    loose = newEntityId();
  const context = createPluginBriefContext({
    installationId,
    events: async () => [delivery()],
    verifyLegacyDelivery: async () => false,
    read: async (id: string) => ({
      mediaType: id === briefId ? 'text/markdown' : 'application/json',
      content: Buffer.from(
        id === evidenceId
          ? JSON.stringify({
              report: {
                title: '新闻',
                items: [
                  { text: '文章一', sources: ['S1'] },
                  { text: '文章二', sources: ['S2', 'S3'] }
                ]
              },
              articles: [
                { id: 'S1', source: '量子位', images: [{ artifact_id: imageId }] },
                {
                  id: 'S2',
                  source: '机器之心',
                  images: [{ artifact_id: second }],
                  pending_images: ['https://cdn.example.org/p.png']
                },
                {
                  id: 'S3',
                  source: 'InfoQ',
                  images: [],
                  pending_images: ['https://cdn.example.org/q.png']
                },
                { source: '无编号', images: [{ artifact_id: loose }] }
              ]
            })
          : 'bytes'
      )
    })
  });
  expect(await context.context()).toMatchObject({
    imageIds: [imageId, second, loose],
    articleImages: { S1: [imageId], S2: [second] },
    pendingImages: ['https://cdn.example.org/p.png', 'https://cdn.example.org/q.png'],
    pendingImageArticles: {
      'https://cdn.example.org/p.png': 'S2',
      'https://cdn.example.org/q.png': 'S3'
    },
    pendingImageSources: {
      'https://cdn.example.org/p.png': '机器之心',
      'https://cdn.example.org/q.png': 'InfoQ'
    }
  });
});
// A brief with no pending URL has no pending owner to report; the field is
// then absent rather than an empty map the video would have to tell apart.
it('leaves the pending owner field out of a brief that left no pending URL', async () => {
  const context = createPluginBriefContext({
    installationId,
    events: async () => [delivery()],
    verifyLegacyDelivery: async () => false,
    read: async (id: string) => ({
      mediaType: id === briefId ? 'text/markdown' : 'application/json',
      content: Buffer.from(
        id === evidenceId
          ? JSON.stringify({
              report: { title: '新闻', items: [{ text: '文章', sources: ['S1'] }] },
              articles: [{ id: 'S1', source: '量子位', images: [{ artifact_id: imageId }] }]
            })
          : 'bytes'
      )
    })
  });
  const answer = await context.context();
  expect(answer).toHaveProperty('articleImages', { S1: [imageId] });
  expect(answer).not.toHaveProperty('pendingImageArticles');
});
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
    verifyLegacyDelivery: async () => false,
    read
  });
  await expect(context.context()).rejects.toThrow('app_host_brief_context_missing');
  expect(read).not.toHaveBeenCalled();
});
