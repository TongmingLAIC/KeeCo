import { describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  ClientPortError,
  ClientPortService,
  ControlChannel,
  ViewGateway,
  type ControlExecutor,
  type TransformLookup
} from '@keeco/interaction-view';
import {
  InMemoryInteractionStore,
  LeaseManager,
  ResourceManager,
  type InteractionStore
} from '@keeco/interaction-runtime';
import type { ActionReceipt, SemanticAction } from '@keeco/interaction-contracts';
import { DeterministicProvider } from './helpers/deterministic.js';
import { makeSpec, testScope } from './helpers/fixtures.js';

/**
 * WP06 ClientPort composition — the object the API routes drive,
 * built from the real store/lease/gateway/control components. Verifies the
 * full client-facing surface: state facts with resync fields, cursor-paged
 * events, view tickets, the takeover→resume→stale-token sequence, honest
 * refusals when a fact is not derivable, and stop semantics.
 */

const RUN_A = { kind: 'run' as const, runId: '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8192' };
const ACCOUNT_A = '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8293';

it('locates background playback through owner-bound sessions and drops stale or denied activity', async () => {
  const { store, resource, makePort } = await setup();
  const sessionId = newEntityId();
  await store.associateSessionResource({
    sessionId,
    resourceId: resource.id,
    ownerSubjectId: ACCOUNT_A,
    now: new Date()
  });
  const page = {
    targetRef: 'page:test',
    title: 'Playing',
    url: 'https://example.test/',
    media: { audio: false, video: true },
    activity: { kind: 'click', fence: Number(resource.fence) - 1, transformRevision: 1 }
  };
  let denied = false;
  const extra = {
    pageInfo: async () => ({ url: page.url, title: page.title, tabs: [page] }),
    authorizeResourceUse: async () => (denied ? { refused: { message: 'revoked' } } : {})
  };
  const port = makePort(ACCOUNT_A, extra);
  expect(await port.browserActivity()).toMatchObject([
    { resourceId: resource.id, sessionIds: [sessionId], pages: [{ media: { video: true } }] }
  ]);
  expect((await port.browserActivity())[0]!.pages[0]!.activity).toBeUndefined();
  expect(await makePort(newEntityId(), extra).browserActivity()).toEqual([]);
  expect(await store.listResourceSessions(newEntityId(), resource.id)).toEqual([]);
  page.media.video = false;
  expect(await port.browserActivity()).toEqual([]);
  page.activity.fence = Number(resource.fence);
  expect((await port.browserActivity())[0]!.pages[0]!.activity?.kind).toBe('click');
  denied = true;
  expect(await port.browserActivity()).toEqual([]);
});

function receipt(): ActionReceipt {
  return {
    operationId: newEntityId(),
    execution: 'completed',
    effect: 'confirmed',
    verification: 'passed',
    attachmentIds: []
  };
}

class NullExecutor implements ControlExecutor {
  async execute(): Promise<{ receipt: ActionReceipt }> {
    return { receipt: receipt() };
  }
}

const nullTransforms: TransformLookup = { currentTransformRevision: () => 7 };

async function setup(spec = makeSpec()) {
  const store: InteractionStore = new InMemoryInteractionStore();
  const provider = new DeterministicProvider();
  const resources = new ResourceManager({ store, provider });
  const leases = new LeaseManager({ store });
  const gateway = new ViewGateway();
  const control = new ControlChannel(store, new NullExecutor(), nullTransforms);
  const provisioned = await resources.provision({
    scope: testScope(),
    ownerSubjectId: ACCOUNT_A,
    spec,
    exclusivityKey: null
  });
  if (provisioned.status !== 'ready') throw new Error('provision failed');

  const observations: string[] = [];
  const makePort = (subjectId: string, extra: Record<string, unknown> = {}) =>
    new ClientPortService({
      store,
      leases,
      gateway,
      control,
      subjectId,
      context: {
        viewFacts: async () => ({
          viewTransports: ['cdp-screencast'],
          available: true,
          grantedPresentation: new Set(['zoom']),
          fence: Number((await store.getResource(provisioned.resource.id))!.fence)
        }),
        observeFresh: async () => {
          const observationId = newEntityId();
          observations.push(observationId);
          return { observationId };
        },
        ...extra
      }
    });

  return {
    store,
    leases,
    control,
    gateway,
    resource: provisioned.resource,
    makePort,
    observations
  };
}

it('keeps business step history beyond the ordinary resync tail and scopes it to its owner', async () => {
  const { store, resource, makePort } = await setup();
  await store.appendResourceEvent(
    resource.id,
    { type: 'business.step', payload: { status: 'running' } },
    new Date()
  );
  for (let i = 0; i < 110; i++)
    await store.appendResourceEvent(
      resource.id,
      { type: 'operation.settled', payload: {} },
      new Date()
    );
  await store.appendResourceEvent(
    resource.id,
    { type: 'business.step', payload: { status: 'verified' } },
    new Date()
  );
  const port = makePort(ACCOUNT_A);
  const first = await port.events({ resourceId: resource.id, kind: 'business', limit: 1 });
  expect(first.events[0]?.payload.status).toBe('running');
  const next = await port.events({
    resourceId: resource.id,
    kind: 'business',
    cursor: first.nextCursor!
  });
  expect(next.events[0]?.payload.status).toBe('verified');
  await expect(
    makePort(newEntityId()).events({ resourceId: resource.id, kind: 'business' })
  ).rejects.toMatchObject({ code: 'resource_not_found' });
});

describe('WP06 ClientPortService (§3.2)', () => {
  it('does not expose or hand over a temporary lookup page', async () => {
    const { resource, makePort } = await setup(makeSpec({ temporary: true }));
    const port = makePort(ACCOUNT_A);
    expect(await port.listResources()).toEqual([]);
    await expect(port.takeover(resource.id)).rejects.toMatchObject({ code: 'resource_not_found' });
  });

  it('projects state facts with resync fields and controller identity', async () => {
    const { store, leases, resource, makePort } = await setup();
    const port = makePort(ACCOUNT_A);
    const agentLease = await leases.acquire({
      resourceId: resource.id,
      holder: RUN_A,
      ttlMs: 60_000
    });
    if ('refused' in agentLease) throw new Error(agentLease.refused);

    const agentFacts = await port.stateFacts(resource.id);
    expect(agentFacts.controlMode).toBe('agent');
    expect(agentFacts.controller).toBeNull();
    expect(agentFacts.waitingOn).toBe('nothing');
    expect(agentFacts.fence).toBe(Number((await store.getResource(resource.id))!.fence));
    expect(Number(agentFacts.eventCursor)).toBeGreaterThan(0);

    await port.takeover(resource.id);
    const humanFacts = await port.stateFacts(resource.id);
    expect(humanFacts.controlMode).toBe('human');
    expect(humanFacts.controller).toEqual({ subjectId: ACCOUNT_A, since: expect.any(String) });
    expect(humanFacts.waitingOn).toBe('human_input');
    // Takeover moved the fence — the client's resync detection fires on it.
    expect(humanFacts.fence).toBeGreaterThan(agentFacts.fence);
  });

  it('marks waitingOn agent_step while operations are in flight', async () => {
    const { store, leases, resource, makePort } = await setup();
    const port = makePort(ACCOUNT_A);
    const lease = await leases.acquire({ resourceId: resource.id, holder: RUN_A, ttlMs: 60_000 });
    if ('refused' in lease) throw new Error(lease.refused);
    const enqueued = await store.enqueueOperation({
      operationId: newEntityId(),
      authorityDomain: 'test',
      nodeId: resource.nodeId,
      invocationId: newEntityId(),
      runId: RUN_A.runId,
      resourceId: resource.id,
      leaseId: lease.id,
      argsDigest: 'a'.repeat(64),
      kind: 'action',
      deadlineAt: new Date(Date.now() + 60_000),
      now: new Date()
    });
    if (enqueued.outcome !== 'accepted') throw new Error(String(enqueued.outcome));
    const facts = await port.stateFacts(resource.id);
    expect(facts.waitingOn).toBe('agent_step');
  });

  it.each(['dispatched', 'executing', 'unknown'] as const)(
    'holds human writes until an interrupted %s operation is resolved',
    async (state) => {
      const { store, leases, resource, makePort } = await setup();
      const port = makePort(ACCOUNT_A);
      const lease = await leases.acquire({ resourceId: resource.id, holder: RUN_A, ttlMs: 60_000 });
      if ('refused' in lease) throw new Error(lease.refused);
      const operationId = newEntityId();
      await store.enqueueOperation({
        operationId,
        authorityDomain: 'test',
        nodeId: resource.nodeId,
        invocationId: newEntityId(),
        runId: RUN_A.runId,
        resourceId: resource.id,
        leaseId: lease.id,
        argsDigest: 'a'.repeat(64),
        kind: 'action',
        deadlineAt: new Date(Date.now() + 60_000),
        now: new Date()
      });
      await store.claimNextOperation(resource.id, { workerId: 'test', now: new Date() });
      if (state !== 'dispatched') await store.markExecuting(operationId, new Date());
      if (state === 'unknown') await store.markUnknown(operationId, 'test-unknown', new Date());
      expect(await port.takeover(resource.id)).toMatchObject({ nodeConfirmed: false });
      expect(await port.stateFacts(resource.id)).toMatchObject({
        controlMode: 'human',
        waitingOn: 'agent_step'
      });
      const controllerToken = await port.controllerToken(resource.id);
      const action: SemanticAction = {
        kind: 'key',
        keys: ['Enter'],
        target: { observationId: newEntityId(), targetRef: 'dom:any', revision: 1 }
      };
      expect(
        await port.submitAction({ resourceId: resource.id, action, controllerToken })
      ).toMatchObject({
        refused: { code: 'handoff_pending' }
      });
      await expect(port.resume(resource.id)).rejects.toMatchObject({ code: 'handoff_pending' });
      await store.settleOperation({
        operationId,
        receipt: receipt(),
        now: new Date(),
        journalEvidence: true
      });
      expect(await port.stateFacts(resource.id)).toMatchObject({ waitingOn: 'human_input' });
      expect(
        await port.submitAction({ resourceId: resource.id, action, controllerToken })
      ).toHaveProperty('receipt');
    }
  );

  it('pages the event tail by cursor, preserving raw types', async () => {
    const { leases, resource, makePort } = await setup();
    const port = makePort(ACCOUNT_A);
    // Produce several ledger events.
    for (let round = 0; round < 3; round += 1) {
      const lease = await leases.acquire({ resourceId: resource.id, holder: RUN_A, ttlMs: 60_000 });
      if ('refused' in lease) throw new Error(lease.refused);
      await leases.release({ leaseId: lease.id, expectedFence: lease.fence });
    }
    const first = await port.events({ resourceId: resource.id, limit: 2 });
    expect(first.events).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();
    const seen = [...first.events];
    let cursor = first.nextCursor;
    while (cursor !== null) {
      const page = await port.events({ resourceId: resource.id, cursor, limit: 2 });
      seen.push(...page.events);
      cursor = page.nextCursor;
    }
    // Every lease event surfaced, in ascending order, mapped to the client
    // vocabulary with the raw ledger type preserved in the payload.
    const ids = seen.map((event) => Number(event.eventId));
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    const granted = seen.filter(
      (event) => (event.payload as { rawType?: string }).rawType === 'lease.granted'
    );
    const revoked = seen.filter(
      (event) => (event.payload as { rawType?: string }).rawType === 'lease.released'
    );
    expect(granted).toHaveLength(3);
    expect(revoked).toHaveLength(3);
    for (const event of granted) expect(event.type).toBe('control.changed');
    // A caught-up tail reports no next cursor.
    const last = seen[seen.length - 1]!;
    const caughtUp = await port.events({ resourceId: resource.id, cursor: last.eventId });
    expect(caughtUp.events).toHaveLength(0);
    expect(caughtUp.nextCursor).toBeNull();
    // Unknown resources refuse precisely.
    await expect(port.events({ resourceId: newEntityId() })).rejects.toMatchObject({
      code: 'resource_not_found'
    });
  });

  it('negotiates a view through the real gateway and refuses precisely', async () => {
    const { resource, makePort } = await setup();
    const port = makePort(ACCOUNT_A);
    const session = await port.view({
      resourceId: resource.id,
      clientKind: 'web',
      presentation: {
        pointer: true,
        keyboard: true,
        touch: false,
        viewport: { width: 1280, height: 800 },
        rendersImages: true
      },
      wants: ['zoom', 'raw-cdp']
    });
    expect(session.transport).toBe('cdp-screencast');
    expect(session.presentationFeatures).toEqual(['zoom']);
    expect(session.ticketRef).toMatch(/^view_/);
    // An unavailable provider is a typed refusal, not a fake session.
    const down = makePort(ACCOUNT_A, {
      viewFacts: async () => ({
        viewTransports: [],
        available: false,
        availabilityReason: 'screen_capture denied',
        grantedPresentation: new Set<string>()
      })
    });
    await expect(
      down.view({
        resourceId: resource.id,
        clientKind: 'web',
        presentation: {
          pointer: true,
          keyboard: true,
          touch: false,
          viewport: { width: 1280, height: 800 },
          rendersImages: true
        }
      })
    ).rejects.toMatchObject({ code: 'view_not_negotiable' });
  });

  it('runs takeover → controller token → resume with fresh observation, killing the token (A07/A26)', async () => {
    const { resource, makePort, observations } = await setup();
    const port = makePort(ACCOUNT_A);
    const taken = await port.takeover(resource.id);
    expect(taken).toEqual({ controlMode: 'human', nodeConfirmed: true, inFlightUnknown: [] });

    const token = await port.controllerToken(resource.id);
    const action: SemanticAction = {
      kind: 'key',
      target: { observationId: newEntityId(), targetRef: 'dom:search', revision: 1 },
      keys: ['Enter']
    };
    const done = await port.submitAction({
      resourceId: resource.id,
      action,
      controllerToken: token
    });
    if ('refused' in done) throw new Error(done.refused.code);
    expect(done.receipt.execution).toBe('completed');

    const beforeResume = await port.stateFacts(resource.id);
    const resumed = await port.resume(resource.id);
    expect(resumed.controlMode).toBe('agent');
    expect(observations).toEqual([resumed.observationId]);
    // Handback raised the fence past the takeover epoch.
    expect(resumed.fence).toBeGreaterThan(beforeResume.fence);
    // The handback revoke killed the controller token at the boundary.
    const late = await port.submitAction({
      resourceId: resource.id,
      action,
      controllerToken: token
    });
    expect(late).toMatchObject({ refused: { at: 'control_boundary' } });
    // And the account no longer holds a controller lease to token against.
    await expect(port.controllerToken(resource.id)).rejects.toMatchObject({
      code: 'not_controller'
    });
  });

  it('recovers control after a desktop controller expires without reviving its token', async () => {
    vi.useFakeTimers();
    try {
      const { resource, makePort, store } = await setup(
        makeSpec({ kind: 'computer', launchMode: 'attach' })
      );
      const port = makePort(ACCOUNT_A, { controllerTtlMs: 5000 });
      await port.takeover(resource.id);
      const first = await port.stateFacts(resource.id);
      vi.advanceTimersByTime(5001);
      expect(await port.stateFacts(resource.id)).toMatchObject({
        controlMode: 'agent',
        fence: first.fence + 1
      });
      expect((await store.listResourceLeases(resource.id))[0]?.status).toBe('expired');
      await expect(port.controllerToken(resource.id)).rejects.toMatchObject({
        code: 'not_controller'
      });
      await port.takeover(resource.id);
      await expect(port.controllerToken(resource.id)).resolves.toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('commits desktop control at the new fence only after a fresh observation', async () => {
    const { resource, makePort } = await setup(
      makeSpec({ kind: 'computer', launchMode: 'attach' })
    );
    const mode = 'realtime';
    const commit = vi.fn();
    const prepareRealtime = vi.fn(() => commit);
    const observeFresh = vi.fn(async () => ({ observationId: newEntityId() }));
    const onFenceMoved = vi.fn();
    const port = makePort(ACCOUNT_A, { prepareRealtime, observeFresh, onFenceMoved });
    await makePort(ACCOUNT_A).takeover(resource.id);
    const { fence } = await port.stateFacts(resource.id);
    const result = await port.resume(resource.id, fence, undefined, mode);
    expect(result).toMatchObject({ controlMode: 'agent', fence: fence + 1 });
    expect(prepareRealtime).toHaveBeenCalledExactlyOnceWith(resource.id, fence);
    expect(prepareRealtime).toHaveBeenCalledBefore(onFenceMoved);
    expect(onFenceMoved).toHaveBeenCalledBefore(observeFresh);
    expect(observeFresh).toHaveBeenCalledBefore(commit);
    expect(commit).toHaveBeenCalledExactlyOnceWith(result.fence, undefined);
  });

  it('binds realtime handback to the interrupted run, and surfaces interruptions only to agent control', async () => {
    const { resource, makePort, leases, store } = await setup(
      makeSpec({ kind: 'computer', launchMode: 'attach' })
    );
    const commit = vi.fn();
    const desktopMode = vi.fn(async () => 'interrupted');
    const port = makePort(ACCOUNT_A, {
      prepareRealtime: () => commit,
      desktopMode,
      canResumeRun: async () => true
    });
    await leases.acquire({ resourceId: resource.id, holder: RUN_A, ttlMs: 60_000 });
    await port.takeover(resource.id);
    const human = await port.stateFacts(resource.id);
    expect(human.desktopMode).toBeUndefined();
    expect(desktopMode).not.toHaveBeenCalled();
    const result = await port.resume(resource.id, human.fence, undefined, 'realtime');
    expect(commit).toHaveBeenCalledExactlyOnceWith(result.fence, RUN_A.runId);
    const regranted = await store.getLease(result.regrantedLeaseId!);
    expect(Date.parse(regranted!.deadlineAt)).toBeGreaterThan(Date.now() + 60_000);
    expect(await port.stateFacts(resource.id)).toMatchObject({
      desktop: true,
      desktopMode: 'interrupted',
      waitingOn: 'human_input'
    });
    expect(desktopMode).toHaveBeenCalledExactlyOnceWith(resource.id, result.fence, RUN_A.runId);
  });

  it('does not grant realtime to a browser', async () => {
    const { resource, makePort } = await setup();
    const prepareRealtime = vi.fn();
    const port = makePort(ACCOUNT_A, { prepareRealtime });
    await port.takeover(resource.id);
    const { fence } = await port.stateFacts(resource.id);
    await expect(port.resume(resource.id, fence, undefined, 'realtime')).rejects.toMatchObject({
      code: 'not_controller'
    });
    expect(prepareRealtime).not.toHaveBeenCalled();
  });

  it('keeps foreground access out of ordinary, stale and unapproved desktop handbacks', async () => {
    const { resource, makePort, observations } = await setup(
      makeSpec({ kind: 'computer', launchMode: 'attach' })
    );
    const mode = 'realtime';
    const prepareRealtime = vi.fn(() => null);
    const port = makePort(ACCOUNT_A, { prepareRealtime });
    await port.takeover(resource.id);
    const first = await port.stateFacts(resource.id);
    await port.resume(resource.id, first.fence);
    await port.takeover(resource.id);
    const { fence } = await port.stateFacts(resource.id);
    await expect(port.resume(resource.id, undefined, undefined, mode)).rejects.toMatchObject({
      code: 'not_controller'
    });
    await expect(port.resume(resource.id, first.fence, undefined, mode)).rejects.toMatchObject({
      code: 'not_controller'
    });
    expect(prepareRealtime).not.toHaveBeenCalled();
    await expect(port.resume(resource.id, fence, undefined, mode)).rejects.toMatchObject({
      code: 'not_controller'
    });
    expect(prepareRealtime).toHaveBeenCalledExactlyOnceWith(resource.id, fence);
    expect(await port.stateFacts(resource.id)).toMatchObject({ controlMode: 'human', fence });
    expect(observations).toHaveLength(1);
  });

  it('does not commit foreground access when the handback observation fails', async () => {
    const { resource, makePort } = await setup(
      makeSpec({ kind: 'computer', launchMode: 'attach' })
    );
    const commit = vi.fn();
    const port = makePort(ACCOUNT_A, {
      prepareRealtime: () => commit,
      observeFresh: async () => {
        throw new Error('desktop locked');
      }
    });
    await port.takeover(resource.id);
    const { fence } = await port.stateFacts(resource.id);
    await expect(port.resume(resource.id, fence, undefined, 'realtime')).rejects.toThrow(
      'desktop locked'
    );
    expect(commit).not.toHaveBeenCalled();
  });

  it('drains another window’s resize before handback and fences later navigation', async () => {
    const { resource, makePort } = await setup();
    let start!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const events: string[] = [];
    const operator = makePort(ACCOUNT_A, {
      resizeViewport: async () => {
        start();
        await pending;
        events.push('resized');
      },
      navigate: async () => {
        events.push('navigated');
      }
    });
    const other = makePort(ACCOUNT_A, {
      onFenceMoved: () => events.push('handback'),
      observeFresh: async () => {
        events.push('observed');
        return { observationId: newEntityId() };
      }
    });
    await operator.takeover(resource.id);
    const token = await operator.controllerToken(resource.id);
    const resize = operator.resizeViewport(
      resource.id,
      { width: 800, height: 600, deviceScaleFactor: 1 },
      token
    );
    await started;
    const returning = other.resume(resource.id);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const late = expect(
      operator.navigate(resource.id, 'https://example.test/', token)
    ).rejects.toMatchObject({ code: 'not_controller' });
    expect(events).toEqual([]);
    finish();
    await Promise.all([resize, returning, late]);
    expect(events).toEqual(['resized', 'handback', 'observed']);
  });

  it('invalidates old viewers even when the post-handback observation fails', async () => {
    const { resource, makePort } = await setup();
    await makePort(ACCOUNT_A).takeover(resource.id);
    const moves: number[] = [];
    const port = makePort(ACCOUNT_A, {
      onFenceMoved: (_id: string, fence: number) => moves.push(fence),
      observeFresh: async () => {
        throw new Error('document closed');
      }
    });
    await expect(port.resume(resource.id)).rejects.toThrow('document closed');
    const facts = await port.stateFacts(resource.id);
    expect(facts.controlMode).toBe('agent');
    expect(moves).toEqual([facts.fence]);
  });

  it('leaves a newer human takeover intact when an older window hands back', async () => {
    const { resource, makePort } = await setup();
    const port = makePort(ACCOUNT_A);
    await port.takeover(resource.id);
    const first = await port.stateFacts(resource.id);
    await port.resume(resource.id, first.fence);
    await port.takeover(resource.id);
    await expect(port.resume(resource.id, first.fence)).rejects.toMatchObject({
      code: 'not_controller'
    });
    expect((await port.stateFacts(resource.id)).controlMode).toBe('human');
  });

  it('refuses resume honestly: not the controller, or no observer wired (A28)', async () => {
    const { resource, makePort } = await setup();
    const idle = makePort(ACCOUNT_A);
    await expect(idle.resume(resource.id)).rejects.toMatchObject({ code: 'not_controller' });

    const port = makePort(ACCOUNT_A);
    await port.takeover(resource.id);
    const noObserver = makePort(ACCOUNT_A, { observeFresh: undefined });
    await expect(noObserver.resume(resource.id)).rejects.toMatchObject({
      code: 'observer_missing'
    });
  });

  it('hands an idle tab back without reviving released run history, including repeated transfers', async () => {
    const { resource, makePort, leases, store } = await setup();
    const old = await leases.acquire({ resourceId: resource.id, holder: RUN_A, ttlMs: 60_000 });
    if ('refused' in old) throw Error(old.refused);
    await leases.release({ leaseId: old.id, expectedFence: old.fence });
    const port = makePort(ACCOUNT_A, { canResumeRun: async () => true });
    for (let cycle = 0; cycle < 2; cycle++) {
      await port.takeover(resource.id);
      // Resume is a separate request with its own port instance.
      const resumed = await makePort(ACCOUNT_A, { canResumeRun: async () => true }).resume(
        resource.id
      );
      expect(resumed.regrantedLeaseId).toBeNull();
      expect(await store.listActiveLeases()).toEqual([]);
    }
  });

  it('returns the surface to the exact interrupted run while it is live, then leaves it available when the run ends', async () => {
    const { resource, makePort, leases, store } = await setup();
    const original = await leases.acquire({
      resourceId: resource.id,
      holder: RUN_A,
      ttlMs: 60_000
    });
    if ('refused' in original) throw Error(original.refused);
    let running = true;
    const port = makePort(ACCOUNT_A, {
      canResumeRun: async (id: string) => running && id === RUN_A.runId
    });
    await port.takeover(resource.id);
    const [controller] = await store.listActiveLeases();
    expect(controller?.interruptedLeaseId).toBe(original.id);
    const first = await port.resume(resource.id);
    const [agent] = await store.listActiveLeases();
    expect(agent).toMatchObject({
      id: first.regrantedLeaseId,
      holder: RUN_A,
      activationId: original.activationId
    });
    await port.takeover(resource.id);
    running = false;
    expect((await port.resume(resource.id)).regrantedLeaseId).toBeNull();
    await expect(port.resume(resource.id)).rejects.toMatchObject({ code: 'not_controller' });
    expect(await store.listActiveLeases()).toEqual([]);
  });

  it('stops everywhere: tombstone + lease revoke, honest in-flight leftovers (A08)', async () => {
    const { store, leases, resource, makePort } = await setup();
    const port = makePort(ACCOUNT_A);
    const lease = await leases.acquire({ resourceId: resource.id, holder: RUN_A, ttlMs: 60_000 });
    if ('refused' in lease) throw new Error(lease.refused);
    const enqueued = await store.enqueueOperation({
      operationId: newEntityId(),
      authorityDomain: 'test',
      nodeId: resource.nodeId,
      invocationId: newEntityId(),
      runId: RUN_A.runId,
      resourceId: resource.id,
      leaseId: lease.id,
      argsDigest: 'b'.repeat(64),
      kind: 'action',
      deadlineAt: new Date(Date.now() + 60_000),
      now: new Date()
    });
    if (enqueued.outcome !== 'accepted') throw new Error(String(enqueued.outcome));

    const stopped = await port.stop(resource.id, 'user_stop');
    expect(stopped.stopped).toBe(true);
    // One operation still in flight → confirmation pending, listed honestly.
    expect(stopped.stopConfirmed).toBe(false);
    expect(stopped.leftovers).toHaveLength(2);
    expect(stopped.leftovers).toContain(resource.id);
    // The stop killed the lease and the fence moved past it.
    const after = await store.getLease(lease.id);
    expect(after?.status).toBe('revoked');
    const resource2 = await store.getResource(resource.id);
    expect(Number(resource2!.fence)).toBeGreaterThan(Number(lease.fence));
    // A takeover after stop starts a fresh epoch (fence above the tombstone).
    const taken = await port.takeover(resource.id);
    expect(taken.controlMode).toBe('human');
  });

  it('acknowledges an already closed resource without closing it again, after owner scoping', async () => {
    const { store, resource, makePort } = await setup();
    await store.transitionResource(resource.id, resource.version, { status: 'closed' }, new Date());
    const port = makePort(ACCOUNT_A, {
      closeResource: async () => {
        throw new Error('must not close twice');
      }
    });
    expect(await port.stop(resource.id, 'browser-tab-closed')).toEqual({
      stopped: true,
      stopConfirmed: true,
      leftovers: []
    });
    await expect(
      makePort('foreign-owner').stop(resource.id, 'browser-tab-closed')
    ).rejects.toMatchObject({ code: 'resource_not_found' });
  });

  it('refuses unwired capabilities precisely instead of faking them', async () => {
    const { resource, makePort } = await setup();
    const port = makePort(ACCOUNT_A);
    // Deliveries/annotations are real faces now: unknown ids
    // and shape violations refuse precisely — never a fake record.
    await expect(port.receiveFiles('d1')).rejects.toMatchObject({
      code: 'delivery_not_found'
    });
    await expect(port.annotateTargets(resource.id, [])).rejects.toMatchObject({
      code: 'annotation_invalid'
    });
    await expect(port.state(newEntityId())).rejects.toBeInstanceOf(ClientPortError);
  });

  it('scopes EVERY face to the owner (A11): foreign accounts learn nothing', async () => {
    const { resource, makePort } = await setup();
    // The port is bound per account; a foreign binding must not even learn the
    // resource exists — same refusal as an unknown id.
    const foreign = makePort(newEntityId());
    await expect(foreign.stateFacts(resource.id)).rejects.toMatchObject({
      code: 'resource_not_found'
    });
    await expect(foreign.events({ resourceId: resource.id })).rejects.toMatchObject({
      code: 'resource_not_found'
    });
    await expect(foreign.takeover(resource.id)).rejects.toMatchObject({
      code: 'resource_not_found'
    });
    // And the listing face never returns another account's rows.
    const owned = await foreign.listResources();
    expect(owned.some((row) => row.resourceId === resource.id)).toBe(false);
  });

  it('lists the bound account’s live resources, owner-scoped and newest-first', async () => {
    const { store, resource, makePort } = await setup();
    const port = makePort(resource.ownerSubjectId);
    const listed = await port.listResources();
    expect(listed.map((row) => row.resourceId)).toContain(resource.id);
    expect(listed[0]).toMatchObject({
      kind: resource.kind,
      status: resource.status,
      fence: Number(resource.fence)
    });
    // Closed resources leave the discovery face.
    await store.transitionResource(resource.id, resource.version, { status: 'closed' }, new Date());
    expect((await port.listResources()).some((row) => row.resourceId === resource.id)).toBe(false);
  });

  it('observes through the wired live observer; missing observer refuses honestly', async () => {
    const { resource, makePort } = await setup();
    const observation = {
      observationId: newEntityId(),
      resourceId: resource.id,
      activationId: newEntityId(),
      generation: 1,
      capturedAt: new Date().toISOString(),
      revision: 3,
      parts: []
    };
    const port = makePort(resource.ownerSubjectId, {
      observeLive: async () => observation
    });
    expect(await port.observe(resource.id, ['dom'])).toBe(observation);
    const bare = makePort(resource.ownerSubjectId);
    await expect(bare.observe(resource.id, ['dom'])).rejects.toMatchObject({
      code: 'observer_missing'
    });
  });

  it('serves frame bytes through the owner-scoped attachment port (404 discipline)', async () => {
    const { resource, makePort } = await setup();
    const bytes = new Uint8Array([1, 2, 3]);
    const port = makePort(resource.ownerSubjectId, {
      frameAvailable: () => true,
      openAttachment: async (input: { attachmentId: string }) =>
        input.attachmentId === 'att-live'
          ? { bytes, mimeType: 'image/jpeg' }
          : { refused: 'not-found' }
    });
    expect(await port.frameBytes(resource.id, 'att-live')).toEqual({
      bytes,
      mimeType: 'image/jpeg'
    });
    // Unknown/cross-account attachments both map to the same refusal.
    await expect(port.frameBytes(resource.id, 'att-foreign')).rejects.toMatchObject({
      code: 'resource_not_found'
    });
    const bare = makePort(resource.ownerSubjectId);
    await expect(bare.frameBytes(resource.id, 'att-live')).rejects.toMatchObject({
      code: 'not_implemented'
    });
  });

  it.each(['motion', 'attachment'])(
    'frameBytes re-verifies enterprise use authorization for %s pixels',
    async (source) => {
      const { resource, makePort } = await setup();
      const bytes = new Uint8Array([1, 2, 3]);
      let verdict:
        { allowed: true } | { refused: { code: string; message: string; recovery: string } } = {
        allowed: true
      };
      const port = makePort(resource.ownerSubjectId, {
        frameAvailable: () => true,
        liveFramePixels: () =>
          source === 'motion' ? { bytes, mimeType: 'image/jpeg' } : undefined,
        openAttachment: async () =>
          source === 'attachment' ? { bytes, mimeType: 'image/jpeg' } : { refused: 'not-found' },
        authorizeResourceUse: async () => verdict
      });
      // Owner identity AND use authority both pass → pixels flow.
      expect(await port.frameBytes(resource.id, 'att-live')).toEqual({
        bytes,
        mimeType: 'image/jpeg'
      });
      // Owner identity passes but the enterprise authority died: owner equality
      // must not substitute for use entitlement — the live content refuses.
      verdict = {
        refused: {
          code: 'endpoint_revoked',
          message: 'the enterprise endpoint behind this resource was revoked',
          recovery: 're-attach through the enterprise registry'
        }
      };
      await expect(port.frameBytes(resource.id, 'att-live')).rejects.toMatchObject({
        code: 'resource_use_forbidden',
        detail: { code: 'endpoint_revoked' }
      });
    }
  );
});

describe('tab control and live-frame boundaries', () => {
  it('rejects substitution of another resource frame and withholds bytes if stopped during IO', async () => {
    const { resource, makePort, store } = await setup();
    let reads = 0;
    const port = makePort(ACCOUNT_A, {
      frameAvailable: (_id: string, attachment: string) => attachment === 'owned-live',
      openAttachment: async () => {
        reads++;
        await store.writeTombstone({
          tombstoneId: newEntityId(),
          resourceId: resource.id,
          reason: 'test-stop',
          now: new Date()
        });
        return { bytes: new Uint8Array([1]), mimeType: 'image/png' };
      }
    });
    await expect(port.frameBytes(resource.id, 'other-resource-frame')).rejects.toMatchObject({
      code: 'resource_not_found'
    });
    expect(reads).toBe(0);
    await expect(port.frameBytes(resource.id, 'owned-live')).rejects.toMatchObject({
      code: 'resource_not_found'
    });
    expect(reads).toBe(1);
  });
  it('viewport changes require ownership, a current controller token and the resource grant', async () => {
    const { resource, makePort } = await setup();
    let calls = 0;
    let revoked = false;
    const context = {
      resizeViewport: async () => {
        calls++;
      },
      authorizeResourceUse: async () =>
        revoked
          ? ({
              refused: { code: 'authorization_revoked', message: 'revoked', recovery: 'stop' }
            } as const)
          : ({ allowed: true } as const)
    };
    const port = makePort(ACCOUNT_A, context);
    const viewport = { width: 700, height: 900, deviceScaleFactor: 2 };
    await expect(port.resizeViewport(resource.id, viewport, 'invalid')).rejects.toMatchObject({
      code: 'not_controller'
    });
    await port.takeover(resource.id);
    const token = await port.controllerToken(resource.id);
    await expect(
      makePort(newEntityId(), context).resizeViewport(resource.id, viewport, token)
    ).rejects.toBeDefined();
    await expect(
      port.resizeViewport(resource.id, { ...viewport, width: 0 }, token)
    ).rejects.toBeDefined();
    expect(calls).toBe(0);
    await port.resizeViewport(resource.id, viewport, token);
    expect(calls).toBe(1);
    revoked = true;
    await expect(port.resizeViewport(resource.id, viewport, token)).rejects.toMatchObject({
      code: 'resource_use_forbidden'
    });
    expect(calls).toBe(1);
  });

  it('history commands require the live controller and resource grant', async () => {
    const { resource, makePort } = await setup();
    const calls: string[] = [];
    let revoked = false;
    const port = makePort(ACCOUNT_A, {
      navigateHistory: async (_id: string, command: 'back' | 'forward' | 'reload') => {
        calls.push(command);
      },
      authorizeResourceUse: async () =>
        revoked
          ? { refused: { code: 'authorization_revoked', message: 'revoked', recovery: 'stop' } }
          : { allowed: true }
    });
    await port.takeover(resource.id);
    const token = await port.controllerToken(resource.id);
    await port.navigateHistory(resource.id, 'back', token);
    await port.navigateHistory(resource.id, 'forward', token);
    await port.navigateHistory(resource.id, 'reload', token);
    expect(calls).toEqual(['back', 'forward', 'reload']);
    revoked = true;
    await expect(port.navigateHistory(resource.id, 'reload', token)).rejects.toMatchObject({
      code: 'resource_use_forbidden'
    });
    expect(calls).toHaveLength(3);
  });

  it('binds controller tokens to the authenticated resource and refuses navigation after revocation', async () => {
    const { resource, makePort } = await setup();
    let calls = 0,
      revoked = false;
    const port = makePort(ACCOUNT_A, {
      navigate: async () => {
        calls++;
      },
      authorizeResourceUse: async () =>
        revoked
          ? { refused: { code: 'authorization_revoked', message: 'revoked', recovery: 'stop' } }
          : { allowed: true }
    });
    await port.takeover(resource.id);
    const token = await port.controllerToken(resource.id);
    await port.navigate(resource.id, 'https://example.com', token);
    expect(calls).toBe(1);
    revoked = true;
    await expect(port.navigate(resource.id, 'https://example.com', token)).rejects.toMatchObject({
      code: 'resource_use_forbidden'
    });
    expect(calls).toBe(1);
    await expect(
      makePort(newEntityId()).submitAction({
        resourceId: resource.id,
        controllerToken: token,
        action: {
          kind: 'key',
          keys: ['Enter'],
          target: { observationId: newEntityId(), targetRef: 'test', revision: 1 }
        }
      })
    ).rejects.toMatchObject({ code: 'resource_not_found' });
  });
});

it('authorizes native presentation with the same owner, controller and handback fence', async () => {
  const { resource, makePort } = await setup();
  const calls: boolean[] = [];
  let inhibited: boolean;
  const port = makePort(ACCOUNT_A, {
    nativePresentation: async (_id: string, interactive: boolean, expiresAt: number) => {
      calls.push(interactive);
      return { token: 'n'.repeat(64), interactive, expiresAt };
    },
    onFenceMoved: async () => {
      await Promise.resolve();
      inhibited = true;
    }
  });
  await expect(makePort(newEntityId()).nativePresentation(resource.id)).rejects.toBeInstanceOf(
    ClientPortError
  );
  expect((await port.nativePresentation(resource.id))?.interactive).toBe(false);
  await port.takeover(resource.id);
  const token = await port.controllerToken(resource.id);
  expect((await port.nativePresentation(resource.id, token))?.interactive).toBe(true);
  await expect(port.nativePresentation(resource.id, 'unknown')).rejects.toThrow();
  inhibited = false;
  await port.resume(resource.id);
  expect(inhibited).toBe(true);
  await expect(port.nativePresentation(resource.id, token)).rejects.toThrow();
  expect(calls).toEqual([false, true]);
});
