import { describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type {
  ActionReceipt,
  CloseReceipt,
  Observation,
  ProviderCapabilities
} from '@keeco/interaction-contracts';
import {
  InMemoryInteractionStore,
  InteractionAuthority,
  LeaseManager,
  type InteractionScope,
  type Provider,
  type TrustedExecutionEnvelope,
  type TrustedResourceSpec
} from '@keeco/interaction-runtime';
import { ComputerUseService, type RunContext } from '@keeco/computer-use';
import { FAKE_AUTHORITY_ACCOUNT, FakeAuthoritySource } from './helpers/browser-site.js';
import { testScope } from './helpers/fixtures.js';

/**
 * WP08 — the ComputerUseService slice over the shared WP03/WP04 runtime
 * (store + lease + operations + authority) with a hermetic provider. The
 * cases pin the SERVICE decisions: first-observation open semantics,
 * capacity at the zero-side-effect point, A07 controller interleaving,
 * lease requirement and honest error surfaces. Driver mapping is pinned in
 * computer-provider.test.ts; the sealed-ledger dispatch path belongs in
 * computer-compose.test.ts. Stub discipline follows capacity.test.ts: only
 * the surfaces open/observe/act/stop really touch, nothing launches.
 */

const capabilities: ProviderCapabilities = {
  protocolVersion: { major: 1, minor: 0 },
  providerId: 'cua-stub',
  providerVersion: '0.34.1',
  surfaceKinds: ['native-window'],
  observationModes: ['ax', 'image'],
  actions: ['activate', 'set_text', 'select', 'scroll', 'key', 'pointer', 'drag'],
  executionModes: ['foreground'],
  backgroundActions: [],
  viewTransports: [],
  fileTransfer: { download: false, upload: false },
  inputModalities: ['mouse', 'keyboard'],
  platform: { os: 'macos', arch: 'arm64' },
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
    targetRef: 'win:1:1',
    parts: [
      {
        mode: 'ax',
        windowRef: 'win:1:1',
        nodes: [{ ref: 'el:1', axRole: 'button', label: 'Go' }],
        truncated: false
      }
    ],
    truncated: false
  }) as Observation;

interface StubExtras {
  readonly opened: string[];
  readonly closed: string[];
  actCalls: number;
  availability: { available: boolean; reason?: string };
  nextObservation: (resourceId: string) => Observation;
}

/** Hermetic provider: counts calls, never touches an OS. */
function stubProvider(): Provider & StubExtras {
  const opened: string[] = [];
  const closed: string[] = [];
  return {
    opened,
    closed,
    actCalls: 0,
    availability: { available: true },
    nextObservation: observationOf,
    async describe(this: Provider & StubExtras): Promise<ProviderCapabilities> {
      return {
        ...capabilities,
        available: this.availability.available,
        ...(this.availability.reason === undefined
          ? {}
          : { availabilityReason: this.availability.reason })
      };
    },
    async open(spec: TrustedResourceSpec): Promise<{ binding: unknown; handleRef: string }> {
      opened.push(spec.resourceId);
      return {
        binding: {
          resourceId: spec.resourceId,
          activationId: newEntityId(),
          generation: 1,
          nodeId: spec.nodeId,
          providerId: spec.providerId,
          providerVersion: spec.providerVersion
        },
        handleRef: `handle:${spec.resourceId}`
      };
    },
    async observe(
      this: Provider & StubExtras,
      binding: { resourceId: string }
    ): Promise<Observation> {
      return this.nextObservation(binding.resourceId);
    },
    async act(
      this: Provider & StubExtras,
      validated: { action: { kind: string } },
      envelope: TrustedExecutionEnvelope
    ): Promise<ActionReceipt> {
      this.actCalls += 1;
      expect(validated.action.kind).toBeTruthy();
      return {
        operationId: envelope.operationId,
        execution: 'completed',
        effect: 'possible',
        verification: 'not_checked',
        attachmentIds: []
      };
    },
    async close(
      binding: { resourceId: string; activationId: string },
      reason: CloseReceipt['reason']
    ): Promise<CloseReceipt> {
      closed.push(binding.resourceId);
      return {
        resourceId: binding.resourceId,
        activationId: binding.activationId,
        reason,
        cleanedUp: true,
        leftovers: []
      };
    }
  } as unknown as Provider & StubExtras;
}

const runContext = (): RunContext => ({
  runId: newEntityId(),
  subjectId: FAKE_AUTHORITY_ACCOUNT,
  policyRevision: 'policy-wp08',
  grantRef: 'grant-wp08'
});

function setup(options?: { capacity?: { maxLive: number }; revoked?: boolean }) {
  const store = new InMemoryInteractionStore();
  const provider = stubProvider();
  const source = new FakeAuthoritySource();
  if (options?.revoked) source.revoked = true;
  const service = new ComputerUseService({
    store,
    provider,
    authority: new InteractionAuthority({ source }),
    node: { nodeId: 'node-cu', authorityDomain: 'wp08-computer-service-test' },
    ...(options?.capacity ? { capacity: options.capacity } : {})
  });
  return { store, provider, source, service, leases: new LeaseManager({ store }) };
}

const openApp = (
  service: ComputerUseService,
  scope: InteractionScope = testScope(),
  context = runContext()
) => service.open({ scope, context, appRef: 'com.apple.calculator' });

describe('WP08 ComputerUseService — open', () => {
  it('opens an app resource to its first observation under the agent lease', async () => {
    const { service } = setup();
    const result = await openApp(service);
    expect(result.opened).toBe(true);
    if (!result.opened) return;
    expect(result.observation.parts[0]?.mode).toBe('ax');
    expect(result.capabilities.providerId).toBe('cua-stub');
    expect(result.binding.resourceId).toBe(result.resourceId);
  });

  it('close-on-failure: a provider that cannot observe leaves no live resource', async () => {
    const { service, provider, store } = setup();
    provider.nextObservation = () => {
      throw Object.assign(new Error('driver snapshot refused'), {
        code: 'permission_required',
        recovery: 'takeover'
      });
    };
    const result = await openApp(service);
    expect(result.opened).toBe(false);
    if (result.opened) return;
    expect(result.error.code).toBe('permission_required');
    expect(result.error.recovery).toBe('takeover');
    // The failed resource was closed through the real path — no orphan row.
    expect(provider.closed.length).toBe(1);
    expect((await store.listResourcesByOwner(FAKE_AUTHORITY_ACCOUNT)).length).toBe(1);
    const row = await store.getResource(provider.closed[0]!);
    expect(row?.status).toBe('closed');
  });

  it('an unavailable provider refuses before any row exists (TCC-honest)', async () => {
    const { service, provider, store } = setup();
    provider.availability = {
      available: false,
      reason: 'cua-driver TCC gate: Accessibility=denied'
    };
    const result = await openApp(service);
    expect(result.opened).toBe(false);
    if (result.opened) return;
    expect(result.error.code).toBe('capability_unavailable');
    expect(result.error.message).toContain('TCC');
    expect(provider.opened.length).toBe(0);
    expect((await store.listResourcesByOwner(FAKE_AUTHORITY_ACCOUNT)).length).toBe(0);
  });

  it('a revoked authority refuses at the boundary — no launch, no row', async () => {
    const { service, provider, store } = setup({ revoked: true });
    const result = await openApp(service);
    expect(result.opened).toBe(false);
    if (result.opened) return;
    expect(result.error.code).toBe('authorization_revoked');
    expect(result.error.recovery).toBe('stop');
    expect(provider.opened.length).toBe(0);
    expect((await store.listResourcesByOwner(FAKE_AUTHORITY_ACCOUNT)).length).toBe(0);
  });
});

describe('WP08 ComputerUseService — capacity (WP12 step 5 vocabulary)', () => {
  it('refuses the second open at the zero-side-effect point and frees on close', async () => {
    const { service, provider } = setup({ capacity: { maxLive: 1 } });
    const first = await openApp(service);
    expect(first.opened).toBe(true);
    if (!first.opened) return;

    const second = await openApp(service);
    expect(second.opened).toBe(false);
    if (second.opened) return;
    expect(second.error.code).toBe('capacity_exceeded');
    expect(second.error.message).toContain('1/1');
    expect(provider.opened.length).toBe(1);

    await service.stop({ resourceId: first.resourceId, reason: 'user_stop' });
    const third = await openApp(service);
    expect(third.opened).toBe(true);
  });

  it('no configured limit = the pre-step-5 unlimited behavior', async () => {
    const { service } = setup();
    for (let index = 0; index < 3; index += 1) {
      const result = await openApp(service);
      expect(result.opened).toBe(true);
      if (!result.opened) return;
      await service.stop({ resourceId: result.resourceId, reason: 'user_stop' });
    }
  });
});

describe('WP08 ComputerUseService — observe/act through the runtime', () => {
  async function opened() {
    const world = setup();
    const result = await openApp(world.service);
    if (!result.opened) throw new Error(result.error.message);
    return { ...world, resource: result };
  }

  it('observe returns the provider observation for the live lease', async () => {
    const { service, resource } = await opened();
    const observed = await service.observe({
      context: runContext(),
      resourceId: resource.resourceId,
      request: { modes: ['image'] }
    });
    expect('observation' in observed).toBe(true);
  });

  it('observe without a live lease is an honest resource_busy', async () => {
    const { service, store, leases, resource } = await opened();
    const active = (await store.listActiveLeases()).find(
      (lease) => lease.resourceId === resource.resourceId
    );
    if (!active) throw new Error('expected a lease');
    expect(await leases.release({ leaseId: active.id, expectedFence: active.fence })).toBe(true);
    const observed = await service.observe({
      context: runContext(),
      resourceId: resource.resourceId,
      request: { modes: ['image'] }
    });
    expect('error' in observed).toBe(true);
    if (!('error' in observed)) return;
    expect(observed.error.code).toBe('resource_busy');
  });

  it('refuses observe and act after OS authorization is withdrawn, without touching the driver', async () => {
    const { service, provider, resource } = await opened();
    provider.availability = {
      available: false,
      reason: 'cua-driver TCC gate: Screen Recording=denied'
    };
    const observed = await service.observe({
      context: runContext(),
      resourceId: resource.resourceId,
      request: { modes: ['image'] }
    });
    expect(observed).toMatchObject({ error: { code: 'capability_unavailable' } });
    const acted = await service.act({
      context: runContext(),
      resourceId: resource.resourceId,
      invocationId: newEntityId(),
      action: {
        kind: 'activate',
        target: {
          observationId: resource.observation.observationId,
          targetRef: 'el:1',
          revision: resource.observation.revision
        }
      }
    });
    expect(acted).toMatchObject({ error: { code: 'capability_unavailable' } });
    expect(provider.actCalls).toBe(0);
  });

  it('act runs through the operation ledger and returns a parsed receipt', async () => {
    const { service, provider, resource } = await opened();
    const receipt = await service.act({
      context: runContext(),
      resourceId: resource.resourceId,
      invocationId: newEntityId(),
      action: {
        kind: 'activate',
        target: {
          observationId: resource.observation.observationId,
          targetRef: 'el:1',
          revision: resource.observation.revision
        }
      }
    });
    expect('receipt' in receipt).toBe(true);
    if (!('receipt' in receipt)) return;
    expect(receipt.receipt.execution).toBe('completed');
    expect(receipt.receipt.operationId).toBeTruthy();
    expect(provider.actCalls).toBe(1);
  });

  it('act with a schema-invalid action is invalid_request, ledger untouched', async () => {
    const { service, provider, resource } = await opened();
    const result = await service.act({
      context: runContext(),
      resourceId: resource.resourceId,
      invocationId: newEntityId(),
      action: { kind: 'nonsense' }
    });
    expect('error' in result).toBe(true);
    if (!('error' in result)) return;
    expect(result.error.code).toBe('invalid_request');
    expect(provider.actCalls).toBe(0);
  });

  it('A07: a human controller blocks agent input but not observation', async () => {
    const { service, leases, resource } = await opened();
    const taken = await leases.takeover({
      resourceId: resource.resourceId,
      subjectId: FAKE_AUTHORITY_ACCOUNT,
      ttlMs: 60_000
    });
    if (taken.status !== 'granted') throw new Error(taken.reason);

    const refused = await service.act({
      context: runContext(),
      resourceId: resource.resourceId,
      invocationId: newEntityId(),
      action: {
        kind: 'activate',
        target: {
          observationId: resource.observation.observationId,
          targetRef: 'el:1',
          revision: resource.observation.revision
        }
      }
    });
    expect('error' in refused).toBe(true);
    if (!('error' in refused)) return;
    expect(refused.error.code).toBe('resource_busy');
    expect(refused.error.message).toContain('controller');

    const observed = await service.observe({
      context: runContext(),
      resourceId: resource.resourceId,
      request: { modes: ['image'] }
    });
    expect('observation' in observed).toBe(true);
  });
});

describe('WP08 ComputerUseService — stop', () => {
  it('stop tombstones, closes through the real path and frees the slot', async () => {
    const world = setup({ capacity: { maxLive: 1 } });
    const result = await openApp(world.service);
    if (!result.opened) throw new Error(result.error.message);
    const stopped = await world.service.stop({
      resourceId: result.resourceId,
      reason: 'user_stop'
    });
    if ('error' in stopped) throw new Error(stopped.error.message);
    expect(stopped.close.closed).toBe(true);
    expect(world.provider.closed.length).toBe(1);
    const row = await world.store.getResource(result.resourceId);
    expect(row?.status).toBe('closed');
    // The freed slot admits a fresh open immediately.
    const next = await openApp(world.service);
    expect(next.opened).toBe(true);
  });
});

describe('native authoritative identity and replay boundaries', () => {
  it('rejects another authoritative account even when the caller supplies the owner subjectId', async () => {
    const { service, source, provider } = setup();
    const opened = await openApp(service);
    if (!opened.opened) throw new Error('open failed');
    const previous = source.resolve.bind(source);
    source.resolve = async (input) => {
      const resolved = await previous(input);
      return 'refused' in resolved
        ? resolved
        : { ...resolved, facts: { ...resolved.facts, subjectId: newEntityId() } };
    };
    const result = await service.observe({
      context: runContext(),
      resourceId: opened.resourceId,
      request: { modes: ['ax'] }
    });
    expect(result).toMatchObject({ error: { code: 'authorization_revoked' } });
    const stopped = await service.stop({
      context: runContext(),
      resourceId: opened.resourceId,
      reason: 'model_stop'
    });
    expect(stopped).toMatchObject({ error: { code: 'authorization_revoked' } });
    expect(provider.closed).toEqual([]);
  });

  it('withholds an observation when authorization is revoked while the native snapshot is running', async () => {
    const { service, source, provider } = setup();
    const opened = await openApp(service);
    if (!opened.opened) throw new Error('open failed');
    provider.nextObservation = (id) => {
      source.revoked = true;
      return observationOf(id);
    };
    expect(
      await service.observe({
        context: runContext(),
        resourceId: opened.resourceId,
        request: { modes: ['ax'] }
      })
    ).toMatchObject({ error: { code: 'authorization_revoked' } });
  });

  it('returns the settled receipt on duplicate invocation without clicking twice', async () => {
    const { service, provider } = setup();
    const context = runContext();
    const opened = await openApp(service, testScope(), context);
    if (!opened.opened) throw new Error('open failed');
    const input = {
      context,
      resourceId: opened.resourceId,
      invocationId: newEntityId(),
      action: {
        kind: 'activate',
        target: { observationId: opened.observation.observationId, revision: 1, targetRef: 'el:1' }
      }
    };
    const first = await service.act(input);
    expect(first).toHaveProperty('receipt');
    expect(await service.act(input)).toEqual(first);
    expect(provider.actCalls).toBe(1);
  });

  it('refuses act at dequeue and withholds at publish when the grant narrows mid-flight', async () => {
    // Dequeue narrowing: action leaves allowedActions after admit, before provider.act runs.
    {
      const { service, source, provider } = setup();
      const context = runContext();
      const opened = await openApp(service, testScope(), context);
      if (!opened.opened) throw new Error('open failed');
      let allowedActions: ('activate' | 'set_text')[] = ['activate', 'set_text'];
      const origResolve = source.resolve.bind(source);
      source.resolve = async (input) => {
        const resolved = await origResolve(input);
        if ('refused' in resolved) return resolved;
        return {
          ...resolved,
          facts: { ...resolved.facts, selection: { allowedActions } }
        };
      };
      let epochCalls = 0;
      const origCurrentEpoch = source.currentEpoch.bind(source);
      source.currentEpoch = async (runId) => {
        epochCalls += 1;
        // 1st call is inside admit() cache check; 2nd call is dequeue recheck.
        if (epochCalls === 2) {
          allowedActions = ['activate'];
          source.epoch = 'epoch-narrowed';
        }
        return origCurrentEpoch(runId);
      };
      const result = await service.act({
        context,
        resourceId: opened.resourceId,
        invocationId: newEntityId(),
        action: {
          kind: 'set_text',
          target: {
            observationId: opened.observation.observationId,
            revision: 1,
            targetRef: 'el:1'
          },
          text: 'blocked',
          mode: 'replace'
        }
      });
      expect(result).toMatchObject({ error: { code: 'authorization_revoked' } });
      expect(provider.actCalls).toBe(0);
    }

    // Publish narrowing: action leaves allowedActions while provider.act is running.
    {
      const { service, source, provider } = setup();
      const context = runContext();
      const opened = await openApp(service, testScope(), context);
      if (!opened.opened) throw new Error('open failed');
      let allowedActions: ('activate' | 'set_text')[] = ['activate', 'set_text'];
      const origResolve = source.resolve.bind(source);
      source.resolve = async (input) => {
        const resolved = await origResolve(input);
        if ('refused' in resolved) return resolved;
        return {
          ...resolved,
          facts: { ...resolved.facts, selection: { allowedActions } }
        };
      };
      const origAct = provider.act.bind(provider);
      provider.act = async (action, envelope, signal) => {
        allowedActions = ['activate'];
        source.epoch = 'epoch-publish-narrowed';
        return origAct(action, envelope, signal);
      };
      const result = await service.act({
        context,
        resourceId: opened.resourceId,
        invocationId: newEntityId(),
        action: {
          kind: 'set_text',
          target: {
            observationId: opened.observation.observationId,
            revision: 1,
            targetRef: 'el:1'
          },
          text: 'withheld',
          mode: 'replace'
        }
      });
      expect(result).toMatchObject({ withheld: true, receipt: { execution: 'completed' } });
      expect(provider.actCalls).toBe(1);
    }
  });
});
