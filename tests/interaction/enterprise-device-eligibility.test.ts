import { describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  InMemoryInteractionStore,
  InteractionAuthority,
  type BrowserDriverProvider
} from '@keeco/interaction-runtime';
import type {
  ActionReceipt,
  CloseReceipt,
  Observation,
  ProviderCapabilities,
  SemanticAction
} from '@keeco/interaction-contracts';
import {
  BrowserUseService,
  CAPACITY_OCCUPYING_STATUSES,
  ProviderRouter,
  type RunContext
} from '@keeco/browser-use';
import { FAKE_AUTHORITY_ACCOUNT, FakeAuthoritySource } from './helpers/browser-site.js';

/**
 * Remote-node device eligibility (WP12 step 2, 2026-10-16 instruction item 2)
 * — the use-boundary matrix for resources whose provider ALIAS routes to a
 * remote node.
 *
 * Eligibility is the LIVE union the composition resolves: the account's own
 * paired nodes (a revoked credential drops out) ∪ enterprise-dispatched
 * devices intersected with live memberships (enterprise exit, device ban,
 * registration change drop out). This suite pins the SERVICE'S discipline —
 * what the resolver answers is consumed fresh at every boundary, never frozen
 * into the binding:
 *
 * - open refuses an unentitled remote alias BEFORE provision (no resource
 *   row, no driver session — Chromium never starts);
 * - an entitlement drop refuses in-flight observe/tabs/read/files (content
 *   faces) at the call boundary — nothing enters the operation ledger;
 * - a drop between submit and dispatch stops the action at dequeue (the
 *   queued row stays as the honest record, the driver never runs);
 * - a drop after execution withholds the published result while the receipt
 *   stays settled in the ledger (撤销不证明动作未发生);
 * - local-driver resources and still-entitled accounts are untouched;
 * - a composition that wired the router seam but not the entitlement
 *   resolver fails CLOSED for remote aliases;
 * - local aliases never consult the entitlement set at all.
 *
 * The driver is a hermetic stub — the eligibility discipline is a
 * control-plane decision made before any browser work. The real
 * pairing/enterprise stores behind the resolver have their own suites; the
 * process-level restart/non-replay chain lives in
 * scripts/acceptance/remote-node-restart.mjs.
 */

const capabilitiesOf = (providerId: string): ProviderCapabilities => ({
  protocolVersion: { major: 1, minor: 0 },
  providerId,
  providerVersion: '0.1.0',
  surfaceKinds: ['web'],
  observationModes: ['dom'],
  actions: ['activate', 'set_text'],
  executionModes: ['foreground'],
  backgroundActions: [],
  viewTransports: ['cdp-screencast'],
  fileTransfer: { download: false, upload: false },
  inputModalities: ['mouse', 'keyboard'],
  platform: { os: 'other', arch: 'other' },
  permissionStates: [],
  available: true
});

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
        url: 'https://remote.test/',
        nodes: [{ ref: 'b1', role: 'button', name: 'go', actionable: true }],
        truncated: false
      }
    ],
    truncated: false
  }) as Observation;

/** Hermetic driver with per-face call counters (the guard must stop these). */
function stubDriver(providerId: string) {
  const calls = { open: 0, act: 0, observe: 0, tabs: 0, read: 0, files: 0 };
  const capabilities = capabilitiesOf(providerId);
  const opened = new Set<string>();
  const driver: BrowserDriverProvider = {
    describe: async () => capabilities,
    open: async (spec) => {
      calls.open += 1;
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
    close: async (binding, reason: CloseReceipt['reason']): Promise<CloseReceipt> => {
      opened.delete(binding.resourceId);
      return {
        resourceId: binding.resourceId,
        activationId: binding.activationId,
        reason,
        cleanedUp: true,
        leftovers: []
      };
    },
    observe: async (binding) => {
      calls.observe += 1;
      return observationOf(binding.resourceId);
    },
    act: async (_validated, envelope): Promise<ActionReceipt> => {
      calls.act += 1;
      return {
        operationId: envelope.operationId,
        execution: 'completed',
        effect: 'none',
        verification: 'not_checked',
        attachmentIds: []
      };
    },
    wait: async (_binding, request) => ({
      outcome: 'timeout' as const,
      condition: request.condition
    }),
    navigate: async () => ({ url: 'https://remote.test/', revision: 1 }),
    tabs: async (binding) => {
      calls.tabs += 1;
      return [
        { targetRef: `frame:${binding.resourceId}`, url: 'https://remote.test/', title: 'remote' }
      ];
    },
    read: async (binding) => {
      calls.read += 1;
      return { text: `page of ${binding.resourceId}`, truncated: false, revision: 1 };
    },
    collectDeliveries: async () => {
      calls.files += 1;
      return [];
    },
    uploadFromAttachment: async () => undefined,
    diagnostics: async () => ({ console: [], network: [] }),
    noteBinding: () => undefined,
    registeredAttachRefs: () => [],
    sessionCount: () => opened.size,
    surfaceRevision: (resourceId) => (opened.has(resourceId) ? 1 : null)
  };
  return { driver, calls };
}

const REMOTE_NODE = '0192f6a1-aaaa-7d4e-9a1b-3c4d5e6f7a01';
const OTHER_REMOTE_NODE = '0192f6a1-bbbb-7d4e-9a1b-3c4d5e6f7a02';

/**
 * Mirrors the app.ts composition: alias routing through a router-shaped map
 * plus a LIVE per-account entitlement set (own paired nodes ∪ dispatched
 * devices — the exact union semantics live behind this seam in production).
 */
class EligibilityHarness {
  readonly store = new InMemoryInteractionStore();
  readonly local = stubDriver('playwright');
  readonly remote = stubDriver('remote-a');
  readonly remoteB = stubDriver('remote-b');
  /** The real routing seam, exactly as app.ts composes it. */
  readonly router = new ProviderRouter({ default: this.local.driver, defaultAlias: 'playwright' });
  /** LIVE entitled node ids per account — the only mutable authority. */
  readonly entitled = new Map<string, string[]>();
  readonly runOwners = new Map<string, string>();
  entitlementCalls = 0;
  readonly service: BrowserUseService;
  /** Mid-flight flip override, counted from arming (null = map truth). */
  entitlementOverride: ((call: number) => string[]) | null = null;

  constructor() {
    this.router.registerRemote({
      alias: 'remote-a',
      nodeId: REMOTE_NODE,
      provider: this.remote.driver
    });
    this.router.registerRemote({
      alias: 'remote-b',
      nodeId: OTHER_REMOTE_NODE,
      provider: this.remoteB.driver
    });
    const source = new FakeAuthoritySource();
    this.service = new BrowserUseService({
      store: this.store,
      provider: this.router,
      resolveProvider: (alias) => this.router.resolve(alias),
      authority: new InteractionAuthority({
        source: {
          resolve: async (input) => {
            const snapshot = await source.resolve(input);
            if ('refused' in snapshot) return snapshot;
            return {
              ...snapshot,
              facts: {
                ...snapshot.facts,
                subjectId: this.runOwners.get(input.runId) ?? FAKE_AUTHORITY_ACCOUNT
              }
            };
          },
          currentEpoch: (runId) => source.currentEpoch(runId)
        }
      }),
      node: { nodeId: 'cp-own-node', authorityDomain: 'eligibility-test' },
      remoteNodeOf: (alias) => this.router.nodeOf(alias),
      remoteNodeEntitlement: {
        entitledNodeIds: async (accountId) => {
          this.entitlementCalls += 1;
          return this.entitlementOverride
            ? this.entitlementOverride(this.entitlementCalls)
            : (this.entitled.get(accountId) ?? []);
        }
      }
    });
  }

  armEntitlementOverride(fn: (call: number) => string[]): void {
    this.entitlementCalls = 0;
    this.entitlementOverride = fn;
  }

  runContext(accountId = FAKE_AUTHORITY_ACCOUNT): RunContext {
    const runId = newEntityId();
    this.runOwners.set(runId, accountId);
    return {
      runId,
      subjectId: accountId,
      policyRevision: 'policy-eligibility',
      grantRef: 'grant-eligibility'
    };
  }

  action(): SemanticAction {
    return {
      kind: 'activate',
      target: { observationId: newEntityId(), targetRef: 'dom:b1', revision: 1 }
    };
  }

  async openRemote(alias = 'remote-a') {
    const opened = await this.service.open({
      scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
      context: this.runContext(),
      url: 'https://remote.test/',
      providerId: alias
    });
    if (!opened.opened) throw new Error(`open failed: ${opened.error.message}`);
    return opened;
  }

  async openLocal() {
    const opened = await this.service.open({
      scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
      context: this.runContext(),
      url: 'https://local.test/'
    });
    if (!opened.opened) throw new Error(`open failed: ${opened.error.message}`);
    return opened;
  }
}

describe('remote-node eligibility: open boundary (before any side effect)', () => {
  it('refuses an unentitled remote alias — no resource row, no driver session', async () => {
    const h = new EligibilityHarness();
    // The account owns NOTHING: no paired node, no dispatched device.
    const opened = await h.service.open({
      scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
      context: h.runContext(),
      url: 'https://remote.test/',
      providerId: 'remote-a'
    });
    expect(opened).toMatchObject({
      opened: false,
      error: { code: 'authorization_revoked', recovery: 'stop' }
    });
    // Zero side effects: the remote driver's Chromium never started, no
    // resource row was provisioned.
    expect(h.remote.calls.open).toBe(0);
    expect(await h.store.countResourcesByNode('cp-own-node', CAPACITY_OCCUPYING_STATUSES)).toBe(0);
  });

  it('opens while entitled, refuses again after the entitlement drops (live set)', async () => {
    const h = new EligibilityHarness();
    h.entitled.set(FAKE_AUTHORITY_ACCOUNT, [REMOTE_NODE]);
    await h.openRemote();
    expect(h.remote.calls.open).toBe(1);

    // Enterprise exit / device revoked / own credential revoked — the union
    // answer changed; a NEW open must refuse with zero new side effects.
    h.entitled.delete(FAKE_AUTHORITY_ACCOUNT);
    const second = await h.service.open({
      scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
      context: h.runContext(),
      url: 'https://remote.test/',
      providerId: 'remote-a'
    });
    expect(second).toMatchObject({ opened: false, error: { code: 'authorization_revoked' } });
    expect(h.remote.calls.open).toBe(1);
  });

  it('a second node of the same account stays entitled when one drops (union semantics)', async () => {
    const h = new EligibilityHarness();
    h.entitled.set(FAKE_AUTHORITY_ACCOUNT, [REMOTE_NODE, OTHER_REMOTE_NODE]);
    const resourceA = await h.openRemote('remote-a');
    const resourceB = await h.openRemote('remote-b');
    // The device for remote-a was revoked; remote-b's grant stands.
    h.entitled.set(FAKE_AUTHORITY_ACCOUNT, [OTHER_REMOTE_NODE]);
    const refused = await h.service.act({
      context: h.runContext(),
      resourceId: resourceA.resourceId,
      invocationId: newEntityId(),
      action: h.action()
    });
    expect(refused).toMatchObject({ error: { code: 'authorization_revoked' } });
    const kept = await h.service.act({
      context: h.runContext(),
      resourceId: resourceB.resourceId,
      invocationId: newEntityId(),
      action: h.action()
    });
    expect(kept).toMatchObject({ receipt: { execution: 'completed' } });
  });

  it('local isolated resources never consult the entitlement set', async () => {
    const h = new EligibilityHarness();
    const before = h.entitlementCalls;
    const local = await h.openLocal();
    const act = await h.service.act({
      context: h.runContext(),
      resourceId: local.resourceId,
      invocationId: newEntityId(),
      action: h.action()
    });
    expect(act).toMatchObject({ receipt: { execution: 'completed' } });
    expect(h.entitlementCalls).toBe(before);
  });
});

describe('remote-node eligibility: in-flight use boundaries', () => {
  it('refuses observe/tabs/read/files after the drop — the driver faces never run', async () => {
    const h = new EligibilityHarness();
    h.entitled.set(FAKE_AUTHORITY_ACCOUNT, [REMOTE_NODE]);
    const opened = await h.openRemote();
    const baseline = { ...h.remote.calls };
    h.entitled.delete(FAKE_AUTHORITY_ACCOUNT);

    for (const [name, call] of [
      [
        'observe',
        () =>
          h.service.observe({
            context: h.runContext(),
            resourceId: opened.resourceId,
            request: { modes: ['dom'] }
          })
      ],
      ['tabs', () => h.service.tabs({ context: h.runContext(), resourceId: opened.resourceId })],
      ['read', () => h.service.read({ context: h.runContext(), resourceId: opened.resourceId })],
      ['files', () => h.service.files({ context: h.runContext(), resourceId: opened.resourceId })]
    ] as const) {
      const result = await call();
      expect(result, `face ${name} must refuse`).toMatchObject({
        error: { code: 'authorization_revoked', recovery: 'stop' }
      });
    }
    expect(h.remote.calls.observe).toBe(baseline.observe);
    expect(h.remote.calls.tabs).toBe(baseline.tabs);
    expect(h.remote.calls.read).toBe(baseline.read);
    expect(h.remote.calls.files).toBe(baseline.files);
  });

  it('refuses act at the call boundary — nothing enters the ledger, the driver never runs', async () => {
    const h = new EligibilityHarness();
    h.entitled.set(FAKE_AUTHORITY_ACCOUNT, [REMOTE_NODE]);
    const opened = await h.openRemote();
    h.entitled.delete(FAKE_AUTHORITY_ACCOUNT);

    const act = await h.service.act({
      context: h.runContext(),
      resourceId: opened.resourceId,
      invocationId: newEntityId(),
      action: h.action()
    });
    expect(act).toMatchObject({ error: { code: 'authorization_revoked', recovery: 'stop' } });
    expect(await h.store.listOperations({ resourceId: opened.resourceId })).toHaveLength(0);
    expect(h.remote.calls.act).toBe(0);
  });

  it('stops an already-submitted action at dequeue — queued row stays, driver never runs', async () => {
    const h = new EligibilityHarness();
    h.entitled.set(FAKE_AUTHORITY_ACCOUNT, [REMOTE_NODE]);
    const opened = await h.openRemote();
    // Guard calls inside act: call-stage (1, pass) → dequeue-stage (2, fail).
    h.armEntitlementOverride((call) => (call < 2 ? [REMOTE_NODE] : []));

    const act = await h.service.act({
      context: h.runContext(),
      resourceId: opened.resourceId,
      invocationId: newEntityId(),
      action: h.action()
    });
    expect(act).toMatchObject({ error: { code: 'authorization_revoked' } });
    const queued = await h.store.listOperations({ resourceId: opened.resourceId });
    expect(queued).toHaveLength(1);
    expect(h.remote.calls.act).toBe(0);
  });

  it('withholds the result of an action that already executed — receipt settles, caller gets withheld', async () => {
    const h = new EligibilityHarness();
    h.entitled.set(FAKE_AUTHORITY_ACCOUNT, [REMOTE_NODE]);
    const opened = await h.openRemote();
    // Guard passes call (1) and dequeue (2), fails publish (3): the action
    // reached the remote node between submit and publication.
    h.armEntitlementOverride((call) => (call < 3 ? [REMOTE_NODE] : []));

    const act = await h.service.act({
      context: h.runContext(),
      resourceId: opened.resourceId,
      invocationId: newEntityId(),
      action: h.action()
    });
    expect(act).toMatchObject({ withheld: true, receipt: { execution: 'completed' } });
    expect(h.remote.calls.act).toBe(1);
    const settled = await h.store.listOperations({ resourceId: opened.resourceId });
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({ state: 'settled' });
  });

  it('a still-entitled OTHER account is untouched by one account losing eligibility', async () => {
    const h = new EligibilityHarness();
    const other = '0192f6a1-cccc-7d4e-9a1b-3c4d5e6f7a03';
    h.entitled.set(FAKE_AUTHORITY_ACCOUNT, [REMOTE_NODE]);
    h.entitled.set(other, [REMOTE_NODE]);
    const mine = await h.openRemote();
    const theirs = await h.service.open({
      scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
      context: h.runContext(other),
      url: 'https://remote.test/',
      providerId: 'remote-a'
    });
    if (!theirs.opened) throw new Error(theirs.error.message);

    h.entitled.delete(FAKE_AUTHORITY_ACCOUNT);
    const refused = await h.service.act({
      context: h.runContext(),
      resourceId: mine.resourceId,
      invocationId: newEntityId(),
      action: h.action()
    });
    expect(refused).toMatchObject({ error: { code: 'authorization_revoked' } });
    const kept = await h.service.act({
      context: h.runContext(other),
      resourceId: theirs.resourceId,
      invocationId: newEntityId(),
      action: h.action()
    });
    expect(kept).toMatchObject({ receipt: { execution: 'completed' } });
  });
});

describe('remote-node eligibility: fail-closed composition', () => {
  it('a remote alias in a composition without the entitlement resolver refuses every use', async () => {
    const h = new EligibilityHarness();
    h.entitled.set(FAKE_AUTHORITY_ACCOUNT, [REMOTE_NODE]);
    // The composition wires the ROUTER seam but loses the resolver — the
    // remote resource can no longer prove entitlement and must fail closed.
    const service = new BrowserUseService({
      store: h.store,
      provider: h.router,
      resolveProvider: (alias) => h.router.resolve(alias),
      authority: new InteractionAuthority({ source: new FakeAuthoritySource() }),
      node: { nodeId: 'cp-own-node', authorityDomain: 'eligibility-test' },
      remoteNodeOf: (alias) => h.router.nodeOf(alias)
    });
    const opened = await service.open({
      scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
      context: h.runContext(),
      url: 'https://remote.test/',
      providerId: 'remote-a'
    });
    expect(opened).toMatchObject({
      opened: false,
      error: {
        code: 'authorization_revoked',
        message: expect.stringContaining('权益解析器不可用')
      }
    });
  });
});
