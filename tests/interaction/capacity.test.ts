import { describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  InMemoryInteractionStore,
  InteractionAuthority,
  type BrowserDriverProvider
} from '@keeco/interaction-runtime';
import type { CloseReceipt, Observation, ProviderCapabilities } from '@keeco/interaction-contracts';
import { BrowserUseService, type RunContext } from '@keeco/browser-use';
import { createBrowserUseToolAccess } from '@keeco/plugins/browser';
import { FAKE_AUTHORITY_ACCOUNT, FakeAuthoritySource } from './helpers/browser-site.js';

/**
 * WP12 step 5 — the per-node capacity limit at the browser.open boundary.
 *
 * What must hold: the check happens at the earliest zero-side-effect point
 * (a refused open leaves no resource row and never touches the driver); the
 * counted statuses are exactly the provider-occupying set (closed and
 * unavailable rows free capacity, quarantined rows do NOT — a leaked session
 * must block new work, not buy it); releasing a resource admits the next
 * open; and WITHOUT a configured limit the behavior is the pre-step-5
 * unlimited one.
 *
 * The driver is a hermetic stub: capacity is a control-plane decision made
 * before any browser work, which is precisely what these cases prove.
 */

const capabilities: ProviderCapabilities = {
  protocolVersion: { major: 1, minor: 0 },
  providerId: 'deterministic',
  providerVersion: '0.1.0',
  surfaceKinds: ['web'],
  observationModes: ['dom'],
  actions: ['activate', 'set_text'],
  executionModes: ['foreground'],
  backgroundActions: [],
  viewTransports: [],
  fileTransfer: { download: false, upload: false },
  inputModalities: ['mouse', 'keyboard'],
  platform: { os: 'other', arch: 'other' },
  permissionStates: [],
  available: true
};

const observationOf = (resourceId: string): Observation =>
  ({
    observationId: newEntityId(),
    resourceId,
    activationId: newEntityId(),
    generation: 1,
    capturedAt: new Date().toISOString(),
    revision: 1,
    targetRef: 'frame:stub',
    parts: [
      {
        mode: 'dom',
        frameRef: 'frame:stub',
        url: 'https://site.test/',
        nodes: [
          {
            ref: 'b1',
            role: 'link',
            name: 'Story',
            href: 'https://site.test/story',
            actionable: true
          },
          ...[
            'http://127.0.0.1/',
            'https://a.local/',
            'https://user:pass@site.test/',
            'https://site.test/?access_token=private',
            'javascript:void(0)'
          ].map((href, i) => ({
            ref: 'bad-' + i,
            role: 'link',
            name: href,
            href,
            actionable: true
          }))
        ],
        truncated: false
      }
    ],
    truncated: false
  }) as Observation;

/** Only the surface browser.open/stop really touch; nothing launches. */
function stubDriver(): BrowserDriverProvider & { opened: Set<string> } {
  const opened = new Set<string>();
  return {
    opened,
    describe: async () => capabilities,
    open: async (spec: Parameters<BrowserDriverProvider['open']>[0]) => {
      opened.add(spec.resourceId);
      return {
        binding: {
          resourceId: spec.resourceId,
          activationId: '00000000-0000-7000-8000-000000000000',
          generation: 1,
          nodeId: spec.nodeId,
          providerId: spec.providerId,
          providerVersion: spec.providerVersion
        },
        handleRef: `handle:${spec.resourceId}`
      };
    },
    close: async (
      binding: Parameters<BrowserDriverProvider['close']>[0],
      reason: CloseReceipt['reason']
    ): Promise<CloseReceipt> => {
      opened.delete(binding.resourceId);
      return {
        resourceId: binding.resourceId,
        activationId: binding.activationId,
        reason,
        cleanedUp: true,
        leftovers: []
      };
    },
    observe: async (binding: Parameters<BrowserDriverProvider['observe']>[0]) =>
      observationOf(binding.resourceId),
    navigate: async (_binding: unknown, url: string) => ({ url, revision: 1 }),
    noteBinding: () => undefined,
    registeredAttachRefs: () => [],
    sessionCount: () => opened.size
  } as unknown as BrowserDriverProvider & { opened: Set<string> };
}

const NODE = newEntityId();

function serviceOf(
  store: InMemoryInteractionStore,
  capacity?: { maxLive: number },
  provider = stubDriver()
) {
  return new BrowserUseService({
    store,
    provider,
    authority: new InteractionAuthority({ source: new FakeAuthoritySource() }),
    node: { nodeId: NODE, authorityDomain: 'wp12-capacity-test' },
    ...(capacity ? { capacity } : {})
  });
}

const runContext = (): RunContext => ({
  runId: newEntityId(),
  subjectId: FAKE_AUTHORITY_ACCOUNT,
  policyRevision: 'policy-cap',
  grantRef: 'grant-cap'
});

const openScope = () => ({
  scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
  context: runContext()
});

describe('WP12 step 5 capacity limit (browser.open boundary)', () => {
  it('overlaps isolated lookups in free slots and drops cancelled waiters without touching a retained page', async () => {
    const store = new InMemoryInteractionStore();
    const driver = stubDriver();
    const service = serviceOf(store, { maxLive: 3 }, driver);
    const input = openScope();
    const retained = await service.open(input);
    if (!retained.opened) throw new Error(retained.error.message);
    const both = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let peak = 0;
    driver.navigate = async (_binding, url) => {
      peak = Math.max(peak, driver.opened.size);
      if (peak === 3) both.resolve();
      await release.promise;
      return { url, revision: 1 };
    };
    const lookup = { ...input, url: 'https://site.test/', temporary: true };
    const batch = Array.from({ length: 4 }, () => service.open(lookup));
    await both.promise;
    const controller = new AbortController();
    const waiting = service.open({ ...lookup, signal: controller.signal });
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    release.resolve();
    for (const result of await Promise.all(batch)) expect(result).toMatchObject({ closed: true });
    expect(peak).toBe(3);
    expect([...driver.opened]).toEqual([retained.resourceId]);
    expect(await store.listResourcesByOwner(input.context.subjectId)).toHaveLength(5);
  });

  it('releases temporary lookups and returns links without changing a persistent page', async () => {
    const store = new InMemoryInteractionStore();
    const driver = stubDriver();
    const service = serviceOf(store, { maxLive: 2 }, driver);
    const { scope, context: run } = openScope();
    const invoke = createBrowserUseToolAccess(service);
    const page = await service.open({ scope, context: run });
    if (!page.opened) throw new Error(page.error.message);
    const args = { temporary: true, url: 'https://site.test/' };
    for (const invalid of [
      { attachRef: 'host' },
      { providerId: 'remote' },
      { url: 'http://localhost/' }
    ]) {
      expect(await invoke('browser.open', { ...args, ...invalid }, { scope, run })).toMatchObject({
        dispatchRefused: true
      });
    }
    expect(await store.listResourcesByOwner(run.subjectId)).toHaveLength(1);
    for (let i = 0; i < 3; ++i) {
      const result = await invoke('browser.open', args, { scope, run });
      expect(result).toMatchObject({
        closed: true,
        temporary: true,
        navigation: { url: args.url },
        observation: { parts: [{ nodes: [{ name: 'Story', href: 'https://site.test/story' }] }] }
      });
      expect(result).not.toHaveProperty('resourceId');
      expect(result).not.toHaveProperty('observation.parts.0.nodes.0.ref');
      expect([...driver.opened]).toEqual([page.resourceId]);
    }
    expect(await store.listActiveLeases()).toHaveLength(1);
  });

  it('releases a failed or cancelled lookup before handing the slot back', async () => {
    const store = new InMemoryInteractionStore();
    const driver = stubDriver();
    const service = serviceOf(store, { maxLive: 1 }, driver);
    const input = { ...openScope(), temporary: true, url: 'https://site.test/' };
    driver.navigate = async () => {
      throw new Error('network unavailable');
    };
    expect(await service.open(input)).toMatchObject({
      opened: false,
      error: { code: 'capability_unavailable' }
    });
    const controller = new AbortController();
    driver.navigate = async () => {
      controller.abort();
      throw new Error('interrupted');
    };
    await expect(service.open({ ...input, signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError'
    });
    expect(driver.opened.size).toBe(0);
    expect(await store.listActiveLeases()).toEqual([]);
    expect((await service.open(openScope())).opened).toBe(true);
  });

  it('refuses beyond the cap before any resource row or driver work, then admits after a release', async () => {
    const store = new InMemoryInteractionStore();
    const service = serviceOf(store, { maxLive: 1 });

    const first = await service.open(openScope());
    if (!first.opened) throw new Error(first.error.message);
    expect((await store.listResourcesByOwner(FAKE_AUTHORITY_ACCOUNT)).length).toBe(1);

    // The refused open: honest code, retry recovery, zero side effects.
    const refused = await service.open(openScope());
    expect(refused).toMatchObject({
      opened: false,
      error: { code: 'capacity_exceeded', recovery: 'retry' }
    });
    expect(refused.opened === false && refused.error.message).toContain('All 1 pages');
    expect((await store.listResourcesByOwner(FAKE_AUTHORITY_ACCOUNT)).length).toBe(1);

    const stopped = await service.stop({
      resourceId: first.resourceId,
      reason: 'user_stop'
    });
    if ('error' in stopped) throw new Error(stopped.error.message);

    // Closed rows free capacity: the next open is admitted again.
    const third = await service.open(openScope());
    expect(third.opened).toBe(true);
    if (!third.opened) throw new Error(third.error.message);
    await service.stop({ resourceId: third.resourceId, reason: 'user_stop' });
  });

  it('closes the page Runs left unused for longest, never one a person took over', async () => {
    const store = new InMemoryInteractionStore();
    const service = serviceOf(store, { maxLive: 1 });
    const first = await service.open(openScope());
    if (!first.opened) throw new Error(first.error.message);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * 60 * 60_000 });
    try {
      const leases = vi.spyOn(store, 'listResourceLeases');
      const [lease] = await store.listResourceLeases(first.resourceId);
      leases.mockResolvedValue([
        { ...lease!, holder: { ...lease!.holder, kind: 'human' } as never }
      ]);
      expect((await service.open(openScope())).opened).toBe(false);
      leases.mockRestore();
      expect((await service.open(openScope())).opened).toBe(true);
      expect((await store.getResource(first.resourceId))?.status).toBe('closed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts quarantined rows against capacity — a leaked session must block new work', async () => {
    const store = new InMemoryInteractionStore();
    const service = serviceOf(store, { maxLive: 1 });
    const opened = await service.open(openScope());
    if (!opened.opened) throw new Error(opened.error.message);

    // Quarantine the only row directly through the store (the honest end
    // state of a failed cleanup): its driver session may literally still be
    // running, so it must still occupy the node's only slot.
    const quarantined = await store.getResource(opened.resourceId);
    if (!quarantined) throw new Error('resource row missing');
    const afterQuarantine = await store.transitionResource(
      quarantined.id,
      quarantined.version,
      { status: 'quarantined', statusReason: 'cleanup-leftovers:test' },
      new Date()
    );
    if (!afterQuarantine) throw new Error('quarantine transition lost the CAS');
    const refused = await service.open(openScope());
    expect(refused).toMatchObject({ opened: false, error: { code: 'capacity_exceeded' } });

    // Contrast: an unavailable row is proven off the node — capacity frees.
    const unavailable = await store.transitionResource(
      quarantined.id,
      afterQuarantine.version,
      { status: 'unavailable', statusReason: null },
      new Date()
    );
    if (!unavailable) throw new Error('unavailable transition lost the CAS');
    const admitted = await service.open(openScope());
    expect(admitted.opened).toBe(true);
    if (!admitted.opened) throw new Error(admitted.error.message);
    await service.stop({ resourceId: admitted.resourceId, reason: 'user_stop' });
  });

  it('unlimited when no capacity is configured (pre-step-5 behavior)', async () => {
    const store = new InMemoryInteractionStore();
    const service = serviceOf(store);
    for (let i = 0; i < 3; i += 1) {
      const result = await service.open(openScope());
      expect(result.opened).toBe(true);
      if (!result.opened) throw new Error(result.error.message);
      await service.stop({ resourceId: result.resourceId, reason: 'user_stop' });
    }
  });
});
