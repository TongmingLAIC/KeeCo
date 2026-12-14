import { describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  clientInputEventSchema,
  initialMappingState,
  mapClientInput,
  type ClientInputEvent,
  type TransformContext
} from '@keeco/interaction-client';
import {
  discardQueuedInputs,
  projectClientState,
  resumeCursor,
  suspendController,
  type StateFacts
} from '@keeco/interaction-client';
import {
  InteractionClient,
  type ClientTailEvent,
  type ClientTransport
} from '@keeco/interaction-client';
import { negotiateView, ticketUsable, type ViewFacts } from '@keeco/interaction-client';
import type {
  ClientKind,
  ClientPresentation,
  CoordinateTransform,
  ObservedTarget,
  ViewTransport
} from '@keeco/interaction-contracts';

/**
 * WP06 client contract — form-independent semantics:
 * identical facts project identically for web/desktop/mobile/cli; input
 * maps to the SAME SemanticAction union the model uses; IME composition
 * never leaks pinyin; resync discards queued input instead of replaying it;
 * refusals are precise, never "input failed".
 */

function transform(overrides: Partial<CoordinateTransform> = {}): CoordinateTransform {
  return {
    transformRevision: 4,
    origin: { x: 0, y: 0 },
    scale: 2,
    rotation: '0',
    capturedWidthPx: 800,
    capturedHeightPx: 600,
    logicalWidth: 400,
    logicalHeight: 300,
    ...overrides
  };
}

function target(): ObservedTarget {
  return { observationId: newEntityId(), targetRef: 'dom:input-search', revision: 3 };
}

function context(overrides: Partial<TransformContext> = {}): TransformContext {
  return { transform: transform(), frameRef: 'fr_current', target: target(), ...overrides };
}

describe('WP06 input mapping: one action set across forms (A25/A07/A27)', () => {
  it('maps pointer, touch and wheel through the capture transform', () => {
    const ctx = context();
    const click = mapClientInput(
      { type: 'pointer', action: 'click', x: 150, y: 50 },
      ctx,
      initialMappingState()
    );
    if (!('action' in click)) throw new Error('refused');
    expect(click.action).toMatchObject({ kind: 'pointer', x: 75, y: 25, action: 'click' });

    // A touch tap is a pointer click — same action, same admission path.
    const tap = mapClientInput({ type: 'touch_tap', x: 150, y: 50 }, ctx, initialMappingState());
    if (!('action' in tap)) throw new Error('refused');
    expect(tap.action).toMatchObject({ kind: 'pointer', x: 75, y: 25, action: 'click' });

    const scroll = mapClientInput(
      { type: 'wheel', axis: 'y', delta: -200 },
      ctx,
      initialMappingState()
    );
    if (!('action' in scroll)) throw new Error('refused');
    expect(scroll.action).toMatchObject({ kind: 'scroll', axis: 'y', delta: -100 });

    const drag = mapClientInput(
      { type: 'drag', fromX: 100, fromY: 100, toX: 200, toY: 200 },
      ctx,
      initialMappingState()
    );
    if (!('action' in drag)) throw new Error('refused');
    expect(drag.action).toMatchObject({
      kind: 'drag',
      from: { x: 50, y: 50 },
      to: { x: 100, y: 100 }
    });
  });

  it('honours a non-zero origin offset', () => {
    const ctx = context({ transform: transform({ origin: { x: 10, y: 20 } }) });
    const mapped = mapClientInput(
      { type: 'pointer', action: 'click', x: 100, y: 100 },
      ctx,
      initialMappingState()
    );
    if (!('action' in mapped)) throw new Error('refused');
    expect(mapped.action).toMatchObject({ x: 60, y: 70 });
  });

  it('refuses rotated captures precisely instead of guessing (A27)', () => {
    const ctx = context({ transform: transform({ rotation: '90' }) });
    const rotated = mapClientInput(
      { type: 'pointer', action: 'click', x: 150, y: 50 },
      ctx,
      initialMappingState()
    );
    expect(rotated).toMatchObject({ refused: { code: 'transform_stale' } });
  });

  it('refuses coordinates outside the logical viewport (A28)', () => {
    const ctx = context();
    const out = mapClientInput(
      { type: 'pointer', action: 'click', x: 801, y: 0 },
      ctx,
      initialMappingState()
    );
    expect(out).toMatchObject({ refused: { code: 'coordinate_out_of_bounds' } });
  });

  it('refuses a non-finite coordinate before creating a semantic action', () => {
    const out = mapClientInput(
      { type: 'pointer', action: 'click', x: NaN, y: 0 },
      context(),
      initialMappingState()
    );
    expect(out).toMatchObject({ refused: { code: 'coordinate_out_of_bounds' } });
  });

  it('maps Chinese IME: keys during composition are consumed, commit lands whole (A07)', () => {
    const state = initialMappingState();
    const ctx = context();
    expect(mapClientInput({ type: 'composition_start' }, ctx, state)).toEqual({
      ignored: true,
      reason: 'composition_buffering'
    });
    // Intermediate pinyin is buffered client-side, never forwarded.
    expect(mapClientInput({ type: 'composition_update', buffer: 'ni' }, ctx, state)).toEqual({
      ignored: true,
      reason: 'composition_buffering'
    });
    expect(mapClientInput({ type: 'composition_update', buffer: 'nihao' }, ctx, state)).toEqual({
      ignored: true,
      reason: 'composition_buffering'
    });
    // Raw keys during composition belong to the IME, not the page.
    const during = mapClientInput({ type: 'key', keys: ['h', 'i'] }, ctx, state);
    expect(during).toMatchObject({ refused: { code: 'ignored_during_composition' } });
    const committed = mapClientInput({ type: 'composition_commit', text: '你好' }, ctx, state);
    if (!('action' in committed)) throw new Error('refused');
    expect(committed.action).toMatchObject({ kind: 'set_text', text: '你好', mode: 'append' });
    // After commit the composition is closed — keys flow again.
    const after = mapClientInput({ type: 'key', keys: ['Enter'] }, ctx, state);
    if (!('action' in after)) throw new Error('refused');
    expect(after.action).toMatchObject({ kind: 'key', keys: ['Enter'] });
  });

  it('lints key tokens early with the exact reason (A28)', () => {
    const bad = mapClientInput(
      { type: 'key', keys: ['Enter', 'not a key!'] },
      context(),
      initialMappingState()
    );
    expect(bad).toMatchObject({
      refused: { code: 'invalid_key_token', detail: expect.stringContaining('not a key!') }
    });
    const good = mapClientInput(
      { type: 'key', keys: ['ctrl', 'Enter'] },
      context(),
      initialMappingState()
    );
    if (!('action' in good)) throw new Error('refused');
    expect(good.action).toMatchObject({ kind: 'key', keys: ['ctrl', 'Enter'] });
  });

  it('accepts only schema-shaped client events', () => {
    const events: unknown[] = [
      { type: 'pointer', action: 'triple_click', x: 1, y: 1 },
      { type: 'wheel', axis: 'z', delta: 10 },
      { type: 'pinch', scale: 2 },
      { type: 'pointer', action: 'click', x: -1, y: 0 }
    ];
    for (const event of events) {
      // The transport boundary parses with the client schema; unknown
      // variants and out-of-range coordinates die there, pre-mapping.
      expect(clientInputEventSchema.safeParse(event).success).toBe(false);
    }
    const valid: ClientInputEvent = { type: 'pointer', action: 'click', x: 150, y: 50 };
    expect(clientInputEventSchema.safeParse(valid).success).toBe(true);
  });
});

describe('WP06 client state projection: resync detection, no replay (A27)', () => {
  function facts(overrides: Partial<StateFacts> = {}): StateFacts {
    return {
      resourceId: 'res-1',
      controlMode: 'human',
      controller: { subjectId: 'acct-1', since: new Date().toISOString() },
      currentTarget: { targetRef: 'dom:input-search', label: '搜索' },
      waitingOn: 'nothing',
      lastFrameAt: new Date().toISOString(),
      revision: 9,
      fence: 4,
      eventCursor: 'evt-10',
      ...overrides
    };
  }

  it('is calm while facts are unchanged', () => {
    // First projection with NO prior beliefs: nothing local to discard —
    // resync flags the discard of assumptions, and a fresh connect holds none.
    const first = projectClientState({
      facts: facts(),
      believed: null,
      believedFence: null,
      lastConsumedCursor: null
    });
    expect(first.resyncRequired).toBe(false);
    const second = projectClientState({
      facts: facts(),
      believed: first,
      believedFence: 4,
      lastConsumedCursor: 'evt-10'
    });
    expect(second.resyncRequired).toBe(false);
  });

  it('flags resync on mode change, revision move, fence bump or cursor gap', () => {
    const base = projectClientState({
      facts: facts(),
      believed: null,
      believedFence: null,
      lastConsumedCursor: null
    });
    const modeMoved = projectClientState({
      facts: facts({ controlMode: 'agent' }),
      believed: base,
      believedFence: 4,
      lastConsumedCursor: 'evt-10'
    });
    expect(modeMoved.resyncRequired).toBe(true);
    const revisionMoved = projectClientState({
      facts: facts({ revision: 10 }),
      believed: base,
      believedFence: 4,
      lastConsumedCursor: 'evt-10'
    });
    expect(revisionMoved.resyncRequired).toBe(true);
    const fenceMoved = projectClientState({
      facts: facts({ fence: 5 }),
      believed: base,
      believedFence: 4,
      lastConsumedCursor: 'evt-10'
    });
    expect(fenceMoved.resyncRequired).toBe(true);
    const cursorGap = projectClientState({
      facts: facts({ eventCursor: 'evt-12' }),
      believed: base,
      believedFence: 4,
      lastConsumedCursor: 'evt-10'
    });
    expect(cursorGap.resyncRequired).toBe(true);
  });

  it('suspends only the controller projection and discards queued input (A27)', () => {
    const plan = suspendController();
    expect(plan).toEqual({ inputHeld: true, taskRebuilt: false, onResume: 'full_resync' });
    // Queued inputs are dropped, never replayed: the plan carries no replay
    // list, and discard reports only what was lost.
    const dropped = discardQueuedInputs([
      { submittedAt: new Date().toISOString(), kind: 'pointer', targetRef: 'dom:a' },
      { submittedAt: new Date().toISOString(), kind: 'key' }
    ]);
    expect(dropped).toEqual({ discarded: 2 });
    expect(Object.keys(dropped)).toEqual(['discarded']);
    // Cursor resume: first connect jumps to the tail; reconnect continues.
    expect(resumeCursor(null, 'evt-12')).toEqual({ cursor: 'evt-12', missed: true });
    expect(resumeCursor('evt-10', 'evt-12')).toEqual({ cursor: 'evt-10', missed: true });
    expect(resumeCursor('evt-12', 'evt-12')).toEqual({ cursor: 'evt-12', missed: false });
  });
});

describe('WP06 view negotiation: client kind picks presentation, never authority (A25/A28)', () => {
  const facts: ViewFacts = {
    viewTransports: ['cdp-screencast', 'native-frame'],
    available: true,
    grantedPresentation: new Set(['zoom', 'hover-preview']),
    fence: 4
  };

  function presentation(overrides: Partial<ClientPresentation> = {}): ClientPresentation {
    return {
      pointer: true,
      keyboard: true,
      touch: false,
      viewport: { width: 1280, height: 800 },
      rendersImages: true,
      locale: 'zh-CN',
      ...overrides
    };
  }

  function ticketFor(transport: ViewTransport) {
    return {
      ticketRef: `view_${newEntityId()}`,
      transport,
      audience: 'account' as const,
      resourceId: 'res-1',
      fence: 4,
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    };
  }

  it('negotiates per-kind transports but identical capability resolution', () => {
    const wants = ['zoom', 'raw-cdp'];
    const kinds: ClientKind[] = ['web', 'desktop', 'mobile'];
    const results = kinds.map((clientKind) =>
      negotiateView({
        clientKind,
        presentation: presentation(),
        facts,
        wants,
        issueTicket: ticketFor
      })
    );
    // Transport differs by preference only, within the admitted set.
    expect(results[0]).toMatchObject({ negotiated: true, transport: 'cdp-screencast' });
    expect(results[1]).toMatchObject({ negotiated: true, transport: 'native-frame' });
    expect(results[2]).toMatchObject({ negotiated: true, transport: 'native-frame' });
    // Grants resolve identically everywhere: 'zoom' granted, 'raw-cdp' not —
    // no client kind can widen the grant set.
    for (const result of results)
      if (result.negotiated) expect(result.presentationFeatures).toEqual(['zoom']);
      else throw new Error('negotiation refused');
    // A cli client gets the text transport precisely, not a refusal.
    const cli = negotiateView({
      clientKind: 'cli',
      presentation: presentation(),
      facts,
      wants,
      issueTicket: ticketFor
    });
    if (!cli.negotiated) throw new Error(cli.reason);
    expect(cli.transport).toBe('none');
    expect(cli.presentationFeatures).toEqual(['zoom']);
  });

  it('degrades a non-rendering client to the text transport precisely (A28)', () => {
    const result = negotiateView({
      clientKind: 'web',
      presentation: presentation({ rendersImages: false }),
      facts,
      wants: [],
      issueTicket: ticketFor
    });
    if (!result.negotiated) throw new Error(result.reason);
    expect(result.transport).toBe('none');
  });

  it('reports an unavailable provider with its machine reason (A28)', () => {
    const result = negotiateView({
      clientKind: 'web',
      presentation: presentation(),
      facts: { ...facts, available: false, availabilityReason: 'screen_capture denied' },
      wants: [],
      issueTicket: ticketFor
    });
    expect(result).toEqual({
      negotiated: false,
      reason: 'provider_unavailable',
      detail: 'screen_capture denied'
    });
  });

  it('checks ticket freshness client-side as a hint, not authority', () => {
    const ticket = ticketFor('cdp-screencast');
    const now = new Date().toISOString();
    expect(ticketUsable(ticket, now, { resourceId: 'res-1', fence: 4 })).toBe(true);
    expect(ticketUsable(ticket, now, { resourceId: 'res-1', fence: 5 })).toBe(false);
    expect(ticketUsable(ticket, now, { resourceId: 'res-2', fence: 4 })).toBe(false);
    expect(
      ticketUsable({ ...ticket, expiresAt: new Date(Date.now() - 1).toISOString() }, now, {
        resourceId: 'res-1',
        fence: 4
      })
    ).toBe(false);
  });
});

describe('WP06 InteractionClient over an injected transport (§3.2)', () => {
  function negotiatedSession() {
    return {
      protocolVersion: { major: 1, minor: 0 },
      kind: 'result',
      presentationFeatures: ['zoom'],
      effective: {
        providerId: 'deterministic',
        actions: ['activate', 'pointer', 'set_text', 'key'],
        observationModes: ['dom'],
        surfaceKinds: ['web'],
        exclusions: []
      },
      resyncRequired: false,
      issuedAt: new Date().toISOString()
    };
  }

  function stateBody(overrides: Record<string, unknown> = {}) {
    return {
      resourceId: 'res-1',
      controlMode: 'human',
      controller: { subjectId: 'acct-1', since: new Date().toISOString() },
      currentTarget: { targetRef: 'dom:input-search', label: '搜索' },
      waitingOn: 'nothing',
      lastFrameAt: new Date().toISOString(),
      revision: 9,
      fence: 4,
      eventCursor: 'evt-10',
      ...overrides
    };
  }

  /** Scripted transport: per-path queue of responses + request log. */
  function scriptedTransport(responses: Map<string, unknown[]>) {
    const calls: { path: string; body: unknown }[] = [];
    let listener: ((event: ClientTailEvent) => void) | null = null;
    const transport: ClientTransport = {
      async request(path: string, body: unknown) {
        calls.push({ path, body });
        const queue = responses.get(path);
        const next = queue?.shift();
        if (next === undefined) throw new Error(`no scripted response for ${path}`);
        return next;
      },
      subscribeEvents(_resourceId, _cursor, onEvent) {
        listener = onEvent;
        return () => {
          listener = null;
        };
      }
    };
    return {
      transport,
      calls,
      push(event: ClientTailEvent) {
        listener?.(event);
      }
    };
  }

  const presentation: ClientPresentation = {
    pointer: true,
    keyboard: true,
    touch: true,
    viewport: { width: 390, height: 844 },
    rendersImages: true,
    locale: 'zh-CN'
  };

  it('negotiates with the shared schema and surfaces drift as a contract error', async () => {
    const good = scriptedTransport(new Map([['interaction.hello', [negotiatedSession()]]]));
    const client = new InteractionClient(good.transport, { clientKind: 'web', presentation });
    const session = await client.negotiate();
    if ('protocolVersion' in session) {
      expect(session.presentationFeatures).toEqual(['zoom']);
      expect(session.effective.providerId).toBe('deterministic');
    } else throw new Error(session.detail);
    // A server answer that fails the schema is a contract error, not state.
    const bad = scriptedTransport(new Map([['interaction.hello', [{ nope: true }]]]));
    const drifted = new InteractionClient(bad.transport, { clientKind: 'web', presentation });
    const refused = await drifted.negotiate();
    expect(refused).toMatchObject({ code: 'contract_error' });
  });

  it('threads state through the projection and detects resync causes', async () => {
    const harness = scriptedTransport(
      new Map([
        ['interaction.state', [stateBody(), stateBody(), stateBody({ fence: 5 })]] as [
          string,
          unknown[]
        ]
      ])
    );
    const client = new InteractionClient(harness.transport, { clientKind: 'mobile', presentation });
    const first = await client.state('res-1');
    if ('resyncRequired' in first) expect(first.resyncRequired).toBe(false);
    else throw new Error('no state');
    const second = await client.state('res-1');
    if ('resyncRequired' in second) expect(second.resyncRequired).toBe(false);
    else throw new Error('no state');
    // Fence bump between polls → resync required.
    const third = await client.state('res-1');
    if ('resyncRequired' in third) expect(third.resyncRequired).toBe(true);
    else throw new Error('no state');
  });

  it('consumes the event tail with cursor continuity', async () => {
    const harness = scriptedTransport(new Map([['interaction.state', [stateBody()]]]));
    const client = new InteractionClient(harness.transport, {
      clientKind: 'desktop',
      presentation
    });
    await client.state('res-1'); // establishes lastConsumedCursor = evt-10
    const seen: ClientTailEvent[] = [];
    const stop = client.subscribe('res-1', (event) => seen.push(event));
    harness.push({
      eventId: 'evt-11',
      type: 'observation.fresh',
      at: new Date().toISOString(),
      payload: {}
    });
    harness.push({
      eventId: 'evt-12',
      type: 'lease.revoked',
      at: new Date().toISOString(),
      payload: {}
    });
    expect(seen.map((event) => event.eventId)).toEqual(['evt-11', 'evt-12']);
    stop();
    harness.push({
      eventId: 'evt-13',
      type: 'observation.fresh',
      at: new Date().toISOString(),
      payload: {}
    });
    expect(seen).toHaveLength(2);
  });

  it('submits actions with the shared receipt vocabulary and honest refusals', async () => {
    const receipt = {
      receipt: {
        operationId: newEntityId(),
        execution: 'completed',
        effect: 'confirmed',
        verification: 'passed',
        attachmentIds: []
      }
    };
    const harness = scriptedTransport(
      new Map([
        [
          'interaction.action',
          [receipt, { refused: { code: 'fence_stale', message: 'resync and retry' } }]
        ]
      ])
    );
    const client = new InteractionClient(harness.transport, { clientKind: 'web', presentation });
    const action = {
      kind: 'set_text',
      target: target(),
      text: '你好',
      mode: 'append'
    };
    const done = await client.submitAction({ resourceId: 'res-1', action, intent: 'human' });
    if ('receipt' in done) expect(done.receipt.execution).toBe('completed');
    else if ('refused' in done) throw new Error(done.refused.code);
    else throw new Error(done.detail);
    const refused = await client.submitAction({ resourceId: 'res-1', action });
    expect(refused).toMatchObject({ refused: { code: 'fence_stale' } });
    // An action failing the client-side schema never reaches the transport.
    const before = harness.calls.length;
    const invalid = await client.submitAction({
      resourceId: 'res-1',
      action: { kind: 'pinch', scale: 2 }
    });
    expect(invalid).toMatchObject({ refused: { code: 'invalid_action' } });
    expect(harness.calls).toHaveLength(before);
  });

  it('validates takeover, resume and stop answers', async () => {
    const harness = scriptedTransport(
      new Map([
        [
          'interaction.takeover',
          [{ controlMode: 'human', nodeConfirmed: false, inFlightUnknown: ['op-1'] }]
        ],
        [
          'interaction.resume',
          [
            {
              controlMode: 'agent',
              fence: 6,
              observationId: newEntityId(),
              regrantedLeaseId: newEntityId()
            }
          ]
        ],
        ['interaction.stop', [{ stopped: true, stopConfirmed: false, leftovers: ['proc-7'] }]]
      ] as [string, unknown[]][])
    );
    const client = new InteractionClient(harness.transport, { clientKind: 'web', presentation });
    const taken = await client.takeover('res-1');
    if ('nodeConfirmed' in taken) {
      // Honest: node not yet confirmed, one operation still in flight.
      expect(taken).toEqual({
        controlMode: 'human',
        nodeConfirmed: false,
        inFlightUnknown: ['op-1']
      });
    } else throw new Error(taken.detail);
    const resumed = await client.resume('res-1');
    if ('controlMode' in resumed) {
      expect(resumed.fence).toBe(6);
      // §12.2 continuation rides the wire; a missing field is a contract error.
      expect(typeof resumed.regrantedLeaseId).toBe('string');
    } else throw new Error(resumed.detail);
    const stopped = await client.stop('res-1', 'user_stop');
    if ('stopConfirmed' in stopped)
      expect(stopped).toEqual({ stopped: true, stopConfirmed: false, leftovers: ['proc-7'] });
    else throw new Error(stopped.detail);
  });

  it('rejects state responses whose resourceId does not match the requested resource', async () => {
    const harness = scriptedTransport(
      new Map([
        [
          'interaction.state',
          [
            {
              resourceId: 'res-2',
              controlMode: 'human',
              controller: { subjectId: 'user-1', since: '2026-12-13T14:00:00Z' },
              currentTarget: { targetRef: 'win-1', label: 'Browser' },
              waitingOn: 'nothing',
              lastFrameAt: '2026-12-13T14:00:00Z',
              revision: 1,
              fence: 9,
              eventCursor: 'evt-wrong'
            },
            {
              resourceId: 'res-1',
              controlMode: 'human',
              controller: { subjectId: 'user-1', since: '2026-12-13T14:00:00Z' },
              currentTarget: { targetRef: 'win-1', label: 'Browser' },
              waitingOn: 'nothing',
              lastFrameAt: '2026-12-13T14:00:00Z',
              revision: 1,
              fence: 4,
              eventCursor: 'evt-1'
            }
          ]
        ]
      ])
    );
    const client = new InteractionClient(harness.transport, { clientKind: 'web', presentation });
    const mismatched = await client.state('res-1');
    expect(mismatched).toEqual({
      code: 'contract_error',
      detail: 'state answer resourceId mismatch'
    });
    // Subsequent valid state for res-1 must not be flagged as resyncRequired by the rejected fence=9.
    const valid = await client.state('res-1');
    expect(valid).toMatchObject({ resourceId: 'res-1', resyncRequired: false });
  });
});

describe('interaction-client boundary guards', () => {
  it('compares ticket expiry by parsed epoch timestamp and rejects malformed timestamps', () => {
    const ticket = {
      ticketId: 'tkt_epoch',
      resourceId: 'res-1',
      fence: 3,
      transport: 'snapshot' as const,
      expiresAt: '2026-12-13T15:00:00+02:00'
    };
    expect(ticketUsable(ticket, '2026-12-13T14:00:00Z', { resourceId: 'res-1', fence: 3 })).toBe(
      false
    );
    expect(
      ticketUsable({ ...ticket, expiresAt: '2026-12-13T14:00:00Z' }, '2026-12-13T14:00:00.500Z', {
        resourceId: 'res-1',
        fence: 3
      })
    ).toBe(false);
    expect(
      ticketUsable({ ...ticket, expiresAt: 'invalid' }, '2026-12-13T14:00:00Z', {
        resourceId: 'res-1',
        fence: 3
      })
    ).toBe(false);
    expect(
      ticketUsable({ ...ticket, expiresAt: '2026-12-13T15:00:00Z' }, 'not-a-date', {
        resourceId: 'res-1',
        fence: 3
      })
    ).toBe(false);
    expect(
      ticketUsable({ ...ticket, expiresAt: '2026-12-13T17:00:00+02:00' }, '2026-12-13T14:00:00Z', {
        resourceId: 'res-1',
        fence: 3
      })
    ).toBe(true);
  });

  it('refuses non-positive or non-finite transform scale with transform_stale', () => {
    const baseContext = {
      frameRef: 'frame-1',
      target: target(),
      transform: {
        transformRevision: 1,
        logicalWidth: 800,
        logicalHeight: 600,
        scale: -2,
        origin: { x: 100, y: 100 },
        rotation: '0' as const
      }
    };
    for (const badScale of [-2, 0, Number.NaN, Number.POSITIVE_INFINITY]) {
      const ctx = { ...baseContext, transform: { ...baseContext.transform, scale: badScale } };
      expect(
        mapClientInput(
          { type: 'pointer', x: 10, y: 10, action: 'click' },
          ctx,
          initialMappingState()
        )
      ).toMatchObject({ refused: { code: 'transform_stale' } });
      expect(
        mapClientInput({ type: 'wheel', axis: 'y', delta: 120 }, ctx, initialMappingState())
      ).toMatchObject({ refused: { code: 'transform_stale' } });
    }
  });
});
