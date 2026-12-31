import { describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { ClientPortService, ControlChannel, ViewGateway } from '@keeco/interaction-view';
import {
  InMemoryInteractionStore,
  LeaseManager,
  ResourceManager,
  type InteractionStore
} from '@keeco/interaction-runtime';
import { DeterministicProvider } from './helpers/deterministic.js';
import { makeSpec, testScope } from './helpers/fixtures.js';

/**
 * WP09 step 4 — the interaction-side producer faces: annotateTargets (owner
 * marks proven fresh against the live surface revision, §12.3) and file
 * deliveries (browser.files receipts indexed per ledger call id). Freshness
 * uses the design's own predicate (页面变化时提示重新选择); every face is
 * owner-scoped — cross-account and unknown are the same refusal.
 */

const ACCOUNT_A = '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8293';

async function setup() {
  const store: InteractionStore = new InMemoryInteractionStore();
  const provider = new DeterministicProvider();
  const resources = new ResourceManager({ store, provider });
  const provisioned = await resources.provision({
    scope: testScope(),
    ownerSubjectId: ACCOUNT_A,
    spec: makeSpec(),
    exclusivityKey: null
  });
  if (provisioned.status !== 'ready') throw new Error('provision failed');
  const resource = provisioned.resource;

  const makePort = (subjectId: string, extra: Record<string, unknown> = {}) =>
    new ClientPortService({
      store,
      leases: new LeaseManager({ store }),
      gateway: new ViewGateway(),
      control: new ControlChannel(
        store,
        {
          execute: async () => ({
            receipt: {
              operationId: newEntityId(),
              execution: 'completed',
              effect: 'confirmed',
              verification: 'passed',
              attachmentIds: []
            }
          })
        },
        { currentTransformRevision: () => 7 }
      ),
      subjectId,
      context: {
        viewFacts: async () => ({
          viewTransports: ['cdp-screencast'],
          available: true,
          grantedPresentation: new Set<string>(),
          fence: Number(resource.fence)
        }),
        observeFresh: async () => ({ observationId: newEntityId() }),
        ...extra
      }
    });

  return { store, resource, makePort };
}

const mark = (overrides: Partial<Record<string, unknown>> = {}) => ({
  targetRef: 'dom:btn-submit',
  observationId: newEntityId(),
  revision: 7,
  note: '确认按钮',
  ...overrides
});

describe('WP09 step 4 — target annotations (§12.3)', () => {
  it('freshness is proven against the live surface: unwired / dead / stale each refuse precisely', async () => {
    const { resource, makePort } = await setup();

    // No live surface wired into this composition — honest refusal, not a record.
    const unwired = makePort(ACCOUNT_A);
    await expect(unwired.annotateTargets(resource.id, [mark()])).rejects.toMatchObject({
      code: 'observer_missing',
      message: '未接入实时表面以证明标注新鲜度'
    });

    // A surface exists but this resource has no live session on it.
    const dead = makePort(ACCOUNT_A, { currentSurfaceRevision: () => null });
    await expect(dead.annotateTargets(resource.id, [mark()])).rejects.toMatchObject({
      code: 'observer_missing',
      message: '此资源没有实时浏览器会话'
    });

    // The page moved past the quoted revision: 409 carries the current one so
    // the picker can re-observe and prompt re-selection (设计自带谓词).
    const moved = makePort(ACCOUNT_A, { currentSurfaceRevision: () => 9 });
    await expect(moved.annotateTargets(resource.id, [mark({ revision: 6 })])).rejects.toMatchObject(
      {
        code: 'observation_stale',
        detail: { currentRevision: 9, annotationRevision: 6 }
      }
    );
    // Nothing was recorded by any refused attempt.
    expect(await moved.listAnnotations(resource.id)).toEqual([]);
  });

  it('records fresh marks with their transform epoch and lists them owner-scoped, newest first', async () => {
    const { resource, makePort } = await setup();
    const port = makePort(ACCOUNT_A, { currentSurfaceRevision: () => 7 });

    const withFrame = mark({ targetRef: 'dom:search', transformRevision: 5 });
    const withoutFrame = mark({ targetRef: 'dom:submit', note: '' });
    await port.annotateTargets(resource.id, [withFrame, withoutFrame]);

    const rows = await port.listAnnotations(resource.id);
    expect(rows).toHaveLength(2);
    // Same-millisecond batch records have no intra-batch order guarantee —
    // assert the recorded facts, not the arbitrary tie order.
    const byTarget = new Map(rows.map((row) => [row.targetRef, row]));
    expect(byTarget.get('dom:submit')).toMatchObject({
      resourceId: resource.id,
      revision: 7,
      transformRevision: null,
      note: ''
    });
    expect(byTarget.get('dom:search')).toMatchObject({
      resourceId: resource.id,
      revision: 7,
      transformRevision: 5,
      note: '确认按钮'
    });
    expect(rows.map((row) => row.observationId).sort()).toEqual(
      [withFrame.observationId, withoutFrame.observationId].sort()
    );

    // A foreign binding never sees the marks — and cannot add any: its
    // own annotate is scoped to resources it owns.
    const foreign = makePort(newEntityId(), { currentSurfaceRevision: () => 7 });
    await expect(foreign.annotateTargets(resource.id, [mark()])).rejects.toMatchObject({
      code: 'resource_not_found'
    });
    await expect(foreign.listAnnotations(resource.id)).rejects.toMatchObject({
      code: 'resource_not_found'
    });
    expect(await foreign.listAnnotations()).toEqual([]);
  });

  it('rejects shape violations before touching the store: empty, over-16, duplicates, bounds', async () => {
    const { resource, makePort } = await setup();
    const port = makePort(ACCOUNT_A, { currentSurfaceRevision: () => 7 });

    await expect(port.annotateTargets(resource.id, [])).rejects.toMatchObject({
      code: 'annotation_invalid'
    });
    const observationId = newEntityId();
    const batch = Array.from({ length: 17 }, (_unused, index) =>
      mark({ observationId, targetRef: `dom:n${index}` })
    );
    await expect(port.annotateTargets(resource.id, batch)).rejects.toMatchObject({
      code: 'annotation_invalid',
      message: '标注必须包含 1 到 16 个标记'
    });
    await expect(
      port.annotateTargets(resource.id, [mark({ observationId }), mark({ observationId })])
    ).rejects.toMatchObject({ code: 'annotation_invalid', message: '目标标记重复' });
    await expect(
      port.annotateTargets(resource.id, [mark({ targetRef: '' })])
    ).rejects.toMatchObject({
      code: 'annotation_invalid',
      message: '标注结构超出边界'
    });
    await expect(port.annotateTargets(resource.id, [mark({ revision: 0 })])).rejects.toMatchObject({
      code: 'annotation_invalid'
    });
    await expect(
      port.annotateTargets(resource.id, [mark({ note: 'x'.repeat(2001) })])
    ).rejects.toMatchObject({ code: 'annotation_invalid' });
    expect(await port.listAnnotations(resource.id)).toEqual([]);
  });
});

describe('WP09 step 4 — file deliveries (receiveFiles)', () => {
  it('answers by ledger call id, owner-scoped; unknown and foreign are the same 404', async () => {
    const { store, resource, makePort } = await setup();
    const now = new Date();
    for (const [attachmentId, filename, byteSize] of [
      ['att-1', 'report.pdf', 2048],
      ['att-2', 'data.csv', 128]
    ] as const) {
      await store.recordDelivery({
        deliveryId: newEntityId(),
        callId: 'call-9',
        resourceId: resource.id,
        ownerSubjectId: ACCOUNT_A,
        attachmentId,
        filename,
        byteSize,
        now
      });
    }

    const port = makePort(ACCOUNT_A);
    expect(await port.receiveFiles('call-9')).toEqual([
      { attachmentRef: 'att-1', displayName: 'report.pdf', byteSize: 2048 },
      { attachmentRef: 'att-2', displayName: 'data.csv', byteSize: 128 }
    ]);
    // Unknown call id and a foreign account's call id are indistinguishable.
    await expect(port.receiveFiles('call-none')).rejects.toMatchObject({
      code: 'delivery_not_found'
    });
    const foreign = makePort(newEntityId());
    await expect(foreign.receiveFiles('call-9')).rejects.toMatchObject({
      code: 'delivery_not_found'
    });
  });

  it('lists the owner’s delivery rows newest first; a foreign resource id is a 404', async () => {
    const { store, resource, makePort } = await setup();
    const now = new Date();
    await store.recordDelivery({
      deliveryId: newEntityId(),
      callId: 'call-1',
      resourceId: resource.id,
      ownerSubjectId: ACCOUNT_A,
      attachmentId: 'att-1',
      filename: 'first.txt',
      byteSize: 10,
      now: new Date(now.getTime() - 1000)
    });
    await store.recordDelivery({
      deliveryId: newEntityId(),
      callId: 'call-2',
      resourceId: resource.id,
      ownerSubjectId: ACCOUNT_A,
      attachmentId: 'att-2',
      filename: 'second.txt',
      byteSize: 20,
      now
    });

    const port = makePort(ACCOUNT_A);
    const rows = await port.listDeliveries(resource.id);
    expect(rows.map((row) => row.displayName)).toEqual(['second.txt', 'first.txt']);
    expect(rows[0]).toMatchObject({
      deliveryId: 'call-2',
      resourceId: resource.id,
      attachmentRef: 'att-2',
      byteSize: 20
    });

    const foreign = makePort(newEntityId());
    await expect(foreign.listDeliveries(resource.id)).rejects.toMatchObject({
      code: 'resource_not_found'
    });
    expect(await foreign.listDeliveries()).toEqual([]);
  });
});

describe('Browser Use ④-2 — explicit session ↔ resource association', () => {
  const ACCOUNT_B = '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8294';

  async function setupTwoResources() {
    const store: InteractionStore = new InMemoryInteractionStore();
    const provider = new DeterministicProvider();
    const resources = new ResourceManager({ store, provider });
    const opened: string[] = [];
    for (let index = 0; index < 2; index++) {
      const provisioned = await resources.provision({
        scope: testScope(),
        ownerSubjectId: ACCOUNT_A,
        spec: makeSpec(),
        exclusivityKey: null
      });
      if (provisioned.status !== 'ready') throw new Error('provision failed');
      opened.push(provisioned.resource.id);
    }
    return { store, opened };
  }

  it('association is idempotent (first timestamp survives a replayed open)', async () => {
    const { store, opened } = await setupTwoResources();
    const first = new Date('2026-10-16T01:00:00Z');
    const replay = new Date('2026-10-16T02:00:00Z');
    await store.associateSessionResource({
      sessionId: 'sess-1',
      resourceId: opened[0]!,
      ownerSubjectId: ACCOUNT_A,
      now: first
    });
    await store.associateSessionResource({
      sessionId: 'sess-1',
      resourceId: opened[0]!,
      ownerSubjectId: ACCOUNT_A,
      now: replay
    });
    const rows = await store.listSessionResources({
      ownerSubjectId: ACCOUNT_A,
      sessionId: 'sess-1'
    });
    expect(rows.map((row) => row.id)).toEqual([opened[0]]);
  });

  it('lists the session face newest-association-first, owner-scoped only', async () => {
    const { store, opened } = await setupTwoResources();
    const base = new Date('2026-10-16T01:00:00Z');
    await store.associateSessionResource({
      sessionId: 'sess-1',
      resourceId: opened[0]!,
      ownerSubjectId: ACCOUNT_A,
      now: base
    });
    await store.associateSessionResource({
      sessionId: 'sess-1',
      resourceId: opened[1]!,
      ownerSubjectId: ACCOUNT_A,
      now: new Date(base.getTime() + 5_000)
    });
    // Newest association first.
    expect(
      (await store.listSessionResources({ ownerSubjectId: ACCOUNT_A, sessionId: 'sess-1' })).map(
        (row) => row.id
      )
    ).toEqual([opened[1], opened[0]]);
    // Another session of the same owner lists only its own links.
    expect(
      (await store.listSessionResources({ ownerSubjectId: ACCOUNT_A, sessionId: 'sess-2' })).map(
        (row) => row.id
      )
    ).toEqual([]);
    // Another account reading the SAME session id gets nothing — the owner
    // column is the whole authorization, with no existence leak.
    expect(
      await store.listSessionResources({ ownerSubjectId: ACCOUNT_B, sessionId: 'sess-1' })
    ).toEqual([]);
  });

  it('the ClientPort session face filters to live statuses and keeps kind scoping', async () => {
    const { store, opened } = await setupTwoResources();
    await store.associateSessionResource({
      sessionId: 'sess-1',
      resourceId: opened[0]!,
      ownerSubjectId: ACCOUNT_A,
      now: new Date()
    });
    await store.associateSessionResource({
      sessionId: 'sess-1',
      resourceId: opened[1]!,
      ownerSubjectId: ACCOUNT_A,
      now: new Date()
    });
    // A closed resource drops out of the session face (same discovery state
    // set as the owner face).
    const closed = await store.transitionResource(
      opened[1]!,
      (await store.getResource(opened[1]!))!.version,
      { status: 'closed' },
      new Date()
    );
    expect(closed?.status).toBe('closed');

    const port = new ClientPortService({
      store,
      leases: new LeaseManager({ store }),
      gateway: new ViewGateway(),
      control: new ControlChannel(store, { execute: async () => ({ receipt: null }) } as never, {
        currentTransformRevision: () => 7
      }),
      subjectId: ACCOUNT_A,
      context: {
        viewFacts: async () => ({
          viewTransports: [],
          available: false,
          grantedPresentation: new Set<string>(),
          fence: 0
        }),
        observeFresh: async () => ({ observationId: newEntityId() })
      }
    });
    const face = await port.listResources(undefined, 'sess-1');
    expect(face.map((row) => row.resourceId)).toEqual([opened[0]]);
    // Without a session id the owner face is unchanged (both were live once;
    // the closed one is filtered there too).
    const ownerFace = await port.listResources();
    expect(ownerFace.map((row) => row.resourceId)).toEqual([opened[0]]);
  });
});
