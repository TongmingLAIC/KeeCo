import { describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  InMemoryEnterpriseAttachEndpointStore,
  InMemoryInteractionStore,
  InteractionAuthority,
  LeaseManager,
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
  BrowserHumanPort,
  BrowserUseService,
  CAPACITY_OCCUPYING_STATUSES,
  type EnterpriseAttachResolver,
  type RunContext
} from '@keeco/browser-use';
import {
  ClientPortError,
  ClientPortService,
  ControlChannel,
  ViewGateway
} from '@keeco/interaction-view';
import { createEnterpriseAttachResolver } from '../../apps/api/src/interaction-enterprise.js';
import { FAKE_AUTHORITY_ACCOUNT, FakeAuthoritySource } from './helpers/browser-site.js';

/**
 * Enterprise resource revocation boundary (AGENTS.md 企业策略跟随具体资源及
 * 操作, 2026-10-16 fix) — the use-boundary recheck matrix.
 *
 * What must hold, on BOTH the agent path (act/observe/tabs/read/files) and the
 * human path (takeover/control input/live observation/view facts):
 *
 * - a resource sealed to an enterprise attach endpoint re-verifies the EXACT
 *   registry row + live membership at every use; revocation refuses new
 *   execution at the call boundary (nothing even enters the ledger);
 * - revocation between submit and dispatch stops the execution at dequeue
 *   (the queued row stays as the honest record, the driver never runs);
 * - revocation after execution withholds the published result while the
 *   receipt stays settled in the ledger (撤销不证明动作未发生 — 台账保真);
 * - the seal is the entity id, not the ref name: a same-ref re-registered row
 *   is a NEW entity and can never revive an old binding, and a personal/config
 *   endpoint of the same ref name can never substitute;
 * - personal resources and OTHER enterprises' resources are untouched;
 * - the DELETE sweep's tombstone kills leases (old human tokens die at the
 *   control boundary), while resume/stop stay open so a revoked resource
 *   closes cleanly;
 * - wait/diagnostics flow no page content and stay open (recorded boundary).
 *
 * The driver is a hermetic stub: the revocation discipline is a control-plane
 * decision made before any browser work. The real-Chromium chain
 * (attach → revoke → refuse, host browser untouched) lives in attach.test.ts.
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
  viewTransports: ['cdp-screencast'],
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
        url: 'https://enterprise.test/',
        nodes: [{ ref: 'b1', role: 'button', name: 'go', actionable: true }],
        truncated: false
      }
    ],
    truncated: false
  }) as Observation;

/** Hermetic driver with per-face call counters (the guard must stop these). */
function stubDriver(attachRefs: string[] = []) {
  const calls = { act: 0, observe: 0, tabs: 0, read: 0, files: 0, close: 0 };
  const opened = new Set<string>();
  const driver: BrowserDriverProvider = {
    describe: async () => capabilities,
    open: async (spec) => {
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
      calls.close += 1;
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
    navigate: async () => ({ url: 'https://enterprise.test/', revision: 1 }),
    tabs: async (binding) => {
      calls.tabs += 1;
      return [
        { targetRef: `frame:${binding.resourceId}`, url: 'https://enterprise.test/', title: 'ent' }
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
    registeredAttachRefs: () => attachRefs,
    sessionCount: () => opened.size,
    surfaceRevision: (resourceId) => (opened.has(resourceId) ? 1 : null)
  };
  return { driver, calls };
}

/**
 * The composition under test mirrors app.ts: the REAL resolver factory over a
 * live-membership map + the in-memory registry, the service, the human port
 * (guard wired) and the client port (authorizeResourceUse wired).
 */
class RevokeHarness {
  readonly store: InMemoryInteractionStore;
  readonly registry = new InMemoryEnterpriseAttachEndpointStore();
  readonly enterprises = new Map<string, { tenantId: string; kind: string; name: string }[]>();
  readonly provider: ReturnType<typeof stubDriver>;
  readonly service: BrowserUseService;
  readonly humanPort: BrowserHumanPort;
  readonly control: ControlChannel;
  readonly port: ClientPortService;
  /** Recheck override for mid-flight flips (null = registry truth). */
  recheckOverride: ((call: number) => boolean) | null = null;
  private recheckCalls = 0;
  readonly resolver: EnterpriseAttachResolver;

  /**
   * Arm a mid-flight flip COUNTED FROM NOW (open's first observation already
   * consumed a guard recheck; the flip must be relative to the act call it
   * targets, not the harness's whole history).
   */
  armRecheckOverride(fn: (call: number) => boolean): void {
    this.recheckCalls = 0;
    this.recheckOverride = fn;
  }

  constructor(attachRefs: string[] = []) {
    this.store = new InMemoryInteractionStore();
    this.provider = stubDriver(attachRefs);
    const base = createEnterpriseAttachResolver({
      contextsOfAccount: async (accountId) => this.enterprises.get(accountId) ?? [],
      store: this.registry
    });
    // Wrap only recheck, so mid-flight revocation windows are simulatable
    // while resolve stays the production path.
    this.resolver = {
      resolve: base.resolve,
      recheck: async (input) => {
        this.recheckCalls += 1;
        return this.recheckOverride ? this.recheckOverride(this.recheckCalls) : base.recheck(input);
      }
    };
    this.service = new BrowserUseService({
      store: this.store,
      provider: this.provider.driver,
      authority: new InteractionAuthority({ source: new FakeAuthoritySource() }),
      node: { nodeId: newEntityId(), authorityDomain: 'ent-revoke-test' },
      enterpriseAttach: this.resolver
    });
    this.humanPort = new BrowserHumanPort({
      store: this.store,
      provider: this.provider.driver,
      useGuard: (input) => this.service.enterpriseUseGuard(input)
    });
    this.control = new ControlChannel(this.store, this.humanPort, this.humanPort);
    this.port = new ClientPortService({
      store: this.store,
      leases: new LeaseManager({ store: this.store }),
      gateway: new ViewGateway(),
      control: this.control,
      subjectId: FAKE_AUTHORITY_ACCOUNT,
      context: {
        viewFacts: (resourceId, accountId) => this.humanPort.viewFacts(resourceId, accountId),
        observeFresh: (resourceId) => this.humanPort.observeFresh(resourceId),
        authorizeResourceUse: (input) => this.service.enterpriseUseGuard(input)
      }
    });
  }

  memberships(tenantIds: string[]): void {
    this.enterprises.set(
      FAKE_AUTHORITY_ACCOUNT,
      tenantIds.map((tenantId) => ({ tenantId, kind: 'organization', name: `org ${tenantId}` }))
    );
  }

  async openEnterprise(ref: string, url = 'https://ent-host.test/') {
    const opened = await this.service.open({
      scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
      context: this.runContext(),
      attachRef: ref,
      url
    });
    if (!opened.opened) throw new Error(`open failed: ${opened.error.message}`);
    return opened;
  }

  runContext(): RunContext {
    return {
      runId: newEntityId(),
      subjectId: FAKE_AUTHORITY_ACCOUNT,
      policyRevision: 'policy-ent-revoke',
      grantRef: 'grant-ent-revoke'
    };
  }

  action(): SemanticAction {
    return {
      kind: 'activate',
      target: { observationId: newEntityId(), targetRef: 'dom:b1', revision: 1 }
    };
  }
}

describe('enterprise attach resolver recheck truth (exact entity + live membership)', () => {
  it('answers true only while the exact row is active AND membership is live', async () => {
    const h = new RevokeHarness();
    const tenant = newEntityId();
    h.memberships([tenant]);
    const registered = await h.registry.register({
      tenantId: tenant,
      ref: 'ent-chrome',
      url: 'https://ent-host.test/',
      createdByAccountId: newEntityId()
    });
    if (!registered.registered) throw new Error('register failed');
    const row = registered.record;

    expect(
      await h.resolver.recheck({
        subjectId: FAKE_AUTHORITY_ACCOUNT,
        endpointId: row.id,
        tenantId: tenant
      })
    ).toBe(true);

    // Membership dropped (A23: left the tenant) — row still active, still false.
    h.memberships([]);
    expect(
      await h.resolver.recheck({
        subjectId: FAKE_AUTHORITY_ACCOUNT,
        endpointId: row.id,
        tenantId: tenant
      })
    ).toBe(false);
    h.memberships([tenant]);

    // Row revoked — false.
    await h.registry.revoke({ tenantId: tenant, id: row.id });
    expect(
      await h.resolver.recheck({
        subjectId: FAKE_AUTHORITY_ACCOUNT,
        endpointId: row.id,
        tenantId: tenant
      })
    ).toBe(false);

    // Same-ref re-registration is a NEW entity: the old seal stays dead, the
    // new row's seal answers true. Old bindings never auto-revive.
    const reRegistered = await h.registry.register({
      tenantId: tenant,
      ref: 'ent-chrome',
      url: 'https://ent-host-2.test/',
      createdByAccountId: newEntityId()
    });
    if (!reRegistered.registered) throw new Error('re-register failed');
    expect(reRegistered.record.id).not.toBe(row.id);
    expect(
      await h.resolver.recheck({
        subjectId: FAKE_AUTHORITY_ACCOUNT,
        endpointId: row.id,
        tenantId: tenant
      })
    ).toBe(false);
    expect(
      await h.resolver.recheck({
        subjectId: FAKE_AUTHORITY_ACCOUNT,
        endpointId: reRegistered.record.id,
        tenantId: tenant
      })
    ).toBe(true);
  });
});

describe('enterprise revocation: agent path (act/observe/tabs/read/files)', () => {
  it('refuses act at the call boundary — nothing enters the ledger, the driver never runs', async () => {
    const h = new RevokeHarness();
    const tenant = newEntityId();
    h.memberships([tenant]);
    const registered = await h.registry.register({
      tenantId: tenant,
      ref: 'ent-chrome',
      url: 'https://ent-host.test/',
      createdByAccountId: newEntityId()
    });
    if (!registered.registered) throw new Error('register failed');
    const opened = await h.openEnterprise('ent-chrome');

    await h.registry.revoke({ tenantId: tenant, id: registered.record.id });
    const act = await h.service.act({
      context: h.runContext(),
      resourceId: opened.resourceId,
      invocationId: newEntityId(),
      action: h.action()
    });
    expect(act).toMatchObject({
      error: { code: 'authorization_revoked', recovery: 'stop' }
    });
    // Honest zero-side-effect refusal: no operation row, no driver call.
    expect(await h.store.listOperations({ resourceId: opened.resourceId })).toHaveLength(0);
    expect(h.provider.calls.act).toBe(0);
  });

  it('refuses content, wait and diagnostics after enterprise resource revocation', async () => {
    const h = new RevokeHarness();
    const tenant = newEntityId();
    h.memberships([tenant]);
    const registered = await h.registry.register({
      tenantId: tenant,
      ref: 'ent-chrome',
      url: 'https://ent-host.test/',
      createdByAccountId: newEntityId()
    });
    if (!registered.registered) throw new Error('register failed');
    const opened = await h.openEnterprise('ent-chrome');
    await h.registry.revoke({ tenantId: tenant, id: registered.record.id });
    // Baseline after open: open's own first observation already ran the
    // observe face once (legally, while the endpoint was live).
    const baseline = { ...h.provider.calls };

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
        error: { code: 'authorization_revoked' }
      });
    }
    expect(h.provider.calls.observe).toBe(baseline.observe);
    expect(h.provider.calls.tabs).toBe(baseline.tabs);
    expect(h.provider.calls.read).toBe(baseline.read);
    expect(h.provider.calls.files).toBe(baseline.files);

    // Wait conditions and diagnostic events also depend on enterprise resource access.
    const wait = await h.service.wait({
      context: h.runContext(),
      resourceId: opened.resourceId,
      request: { condition: 'network_quiet', timeoutMs: 1_000 }
    });
    expect(wait).toMatchObject({ error: { code: 'authorization_revoked' } });
    const diagnostics = await h.service.diagnostics({
      context: h.runContext(),
      resourceId: opened.resourceId
    });
    expect(diagnostics).toMatchObject({ error: { code: 'authorization_revoked' } });
  });

  it('stops an already-submitted action at dequeue — queued row stays, driver never runs', async () => {
    const h = new RevokeHarness();
    const tenant = newEntityId();
    h.memberships([tenant]);
    const registered = await h.registry.register({
      tenantId: tenant,
      ref: 'ent-chrome',
      url: 'https://ent-host.test/',
      createdByAccountId: newEntityId()
    });
    if (!registered.registered) throw new Error('register failed');
    const opened = await h.openEnterprise('ent-chrome');
    // Guard calls inside act: call-stage (1, pass) → dequeue-stage (2, fail).
    h.armRecheckOverride((call) => call < 2);

    const act = await h.service.act({
      context: h.runContext(),
      resourceId: opened.resourceId,
      invocationId: newEntityId(),
      action: h.action()
    });
    expect(act).toMatchObject({ error: { code: 'authorization_revoked' } });
    // The honest record: submitted (never dispatched) stays in the ledger.
    const queued = await h.store.listOperations({ resourceId: opened.resourceId });
    expect(queued).toHaveLength(1);
    expect(h.provider.calls.act).toBe(0);
  });

  it('withholds the result of an action that already executed — receipt settles, caller gets withheld', async () => {
    const h = new RevokeHarness();
    const tenant = newEntityId();
    h.memberships([tenant]);
    const registered = await h.registry.register({
      tenantId: tenant,
      ref: 'ent-chrome',
      url: 'https://ent-host.test/',
      createdByAccountId: newEntityId()
    });
    if (!registered.registered) throw new Error('register failed');
    const opened = await h.openEnterprise('ent-chrome');
    // Guard passes call (1) and dequeue (2), fails publish (3): the action
    // reached the page between submit and publication.
    h.armRecheckOverride((call) => call < 3);

    const act = await h.service.act({
      context: h.runContext(),
      resourceId: opened.resourceId,
      invocationId: newEntityId(),
      action: h.action()
    });
    expect(act).toMatchObject({ withheld: true, receipt: { execution: 'completed' } });
    // 撤销不证明动作未发生: the ledger keeps the settled receipt.
    expect(h.provider.calls.act).toBe(1);
    const settled = await h.store.listOperations({ resourceId: opened.resourceId });
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({ state: 'settled' });
  });
});

describe('enterprise revocation: entity discipline (ref names never substitute)', () => {
  it('a re-registered same-ref row never revives the old binding; a new open seals the new entity', async () => {
    const h = new RevokeHarness();
    const tenant = newEntityId();
    h.memberships([tenant]);
    const registered = await h.registry.register({
      tenantId: tenant,
      ref: 'ent-chrome',
      url: 'https://ent-host.test/',
      createdByAccountId: newEntityId()
    });
    if (!registered.registered) throw new Error('register failed');
    const old = await h.openEnterprise('ent-chrome');

    await h.registry.revoke({ tenantId: tenant, id: registered.record.id });
    const reRegistered = await h.registry.register({
      tenantId: tenant,
      ref: 'ent-chrome',
      url: 'https://ent-host-2.test/',
      createdByAccountId: newEntityId()
    });
    if (!reRegistered.registered) throw new Error('re-register failed');

    // The OLD resource's seal names the dead entity — refused even though a
    // live row owns the same ref name now.
    const oldAct = await h.service.act({
      context: h.runContext(),
      resourceId: old.resourceId,
      invocationId: newEntityId(),
      action: h.action()
    });
    expect(oldAct).toMatchObject({ error: { code: 'authorization_revoked' } });

    // A NEW open resolves through the live overlay to the NEW entity and works.
    const fresh = await h.openEnterprise('ent-chrome');
    const freshResource = await h.store.getResource(fresh.resourceId);
    expect(freshResource?.launchSpec.attachEndpointId).toBe(reRegistered.record.id);
    const freshAct = await h.service.act({
      context: h.runContext(),
      resourceId: fresh.resourceId,
      invocationId: newEntityId(),
      action: h.action()
    });
    expect(freshAct).toMatchObject({ receipt: { execution: 'completed' } });
  });

  it('a config-registered ref of the same name never substitutes for the revoked enterprise entity', async () => {
    // The host config registry knows 'ent-chrome' as a PERSONAL endpoint; the
    // enterprise row owned the same ref name. After the enterprise row is
    // revoked, the enterprise-sealed binding stays refused (the seal is the
    // entity id) — while a config attach of the same name opens cleanly with
    // NO seal and no enterprise check may touch it.
    const h = new RevokeHarness(['ent-chrome']);
    const tenant = newEntityId();
    h.memberships([tenant]);
    const registered = await h.registry.register({
      tenantId: tenant,
      ref: 'ent-chrome',
      url: 'https://ent-host.test/',
      createdByAccountId: newEntityId()
    });
    if (!registered.registered) throw new Error('register failed');
    const enterpriseOpened = await h.openEnterprise('ent-chrome');

    // Revoke FIRST — from here a same-ref open resolves through the config
    // registry (the overlay miss falls back), proving the two worlds apart.
    await h.registry.revoke({ tenantId: tenant, id: registered.record.id });
    const configOpened = await h.service.open({
      scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
      context: h.runContext(),
      attachRef: 'ent-chrome'
    });
    if (!configOpened.opened) throw new Error(configOpened.error.message);
    const configResource = await h.store.getResource(configOpened.resourceId);
    expect(configResource?.launchSpec.attachEndpointId).toBeUndefined();

    // Every enterprise membership gone too — the personal ref must not care.
    h.memberships([]);

    const enterpriseAct = await h.service.act({
      context: h.runContext(),
      resourceId: enterpriseOpened.resourceId,
      invocationId: newEntityId(),
      action: h.action()
    });
    expect(enterpriseAct).toMatchObject({ error: { code: 'authorization_revoked' } });

    const configAct = await h.service.act({
      context: h.runContext(),
      resourceId: configOpened.resourceId,
      invocationId: newEntityId(),
      action: h.action()
    });
    expect(configAct).toMatchObject({ receipt: { execution: 'completed' } });
  });

  it('personal isolated resources and OTHER enterprises are untouched', async () => {
    const h = new RevokeHarness();
    const tenantA = newEntityId();
    const tenantB = newEntityId();
    h.memberships([tenantA, tenantB]);
    const rowA = await h.registry.register({
      tenantId: tenantA,
      ref: 'org-a-chrome',
      url: 'https://org-a.test/',
      createdByAccountId: newEntityId()
    });
    const rowB = await h.registry.register({
      tenantId: tenantB,
      ref: 'org-b-chrome',
      url: 'https://org-b.test/',
      createdByAccountId: newEntityId()
    });
    if (!rowA.registered || !rowB.registered) throw new Error('register failed');

    const isolated = await h.service.open({
      scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
      context: h.runContext(),
      url: 'https://enterprise.test/'
    });
    if (!isolated.opened) throw new Error(isolated.error.message);
    const resourceA = await h.openEnterprise('org-a-chrome');
    const resourceB = await h.openEnterprise('org-b-chrome');

    await h.registry.revoke({ tenantId: tenantA, id: rowA.record.id });
    h.memberships([tenantB]); // A23: leaving A drops only A's overlay

    const refused = await h.service.act({
      context: h.runContext(),
      resourceId: resourceA.resourceId,
      invocationId: newEntityId(),
      action: h.action()
    });
    expect(refused).toMatchObject({ error: { code: 'authorization_revoked' } });

    for (const resourceId of [isolated.resourceId, resourceB.resourceId]) {
      const act = await h.service.act({
        context: h.runContext(),
        resourceId,
        invocationId: newEntityId(),
        action: h.action()
      });
      expect(act).toMatchObject({ receipt: { execution: 'completed' } });
    }
  });
});

describe('enterprise revocation: human path and lifecycle faces', () => {
  async function openedWithController() {
    const h = new RevokeHarness();
    const tenant = newEntityId();
    h.memberships([tenant]);
    const registered = await h.registry.register({
      tenantId: tenant,
      ref: 'ent-chrome',
      url: 'https://ent-host.test/',
      createdByAccountId: newEntityId()
    });
    if (!registered.registered) throw new Error('register failed');
    const opened = await h.openEnterprise('ent-chrome');
    // Human control granted BEFORE revocation — the hard case: an existing
    // controller must lose the surface, not keep it until the lease TTL.
    const taken = await h.port.takeover(opened.resourceId);
    expect(taken.controlMode).toBe('human');
    return { h, tenant, row: registered.record, opened };
  }

  it('refuses NEW takeovers after revocation (resource_use_forbidden)', async () => {
    const { h, tenant, row, opened } = await openedWithController();
    await h.port.resume(opened.resourceId); // hand back so a fresh takeover is legal
    await h.registry.revoke({ tenantId: tenant, id: row.id });
    await expect(h.port.takeover(opened.resourceId)).rejects.toMatchObject({
      code: 'resource_use_forbidden'
    });
  });

  it('stops EXISTING human input and live observation at the executor boundary', async () => {
    const { h, tenant, row, opened } = await openedWithController();
    const token = h.control.grantToken({
      leaseId: (await h.store.listActiveLeases()).find(
        (lease) => lease.resourceId === opened.resourceId && lease.holder.kind === 'controller'
      )!.id,
      subjectId: FAKE_AUTHORITY_ACCOUNT,
      resourceId: opened.resourceId,
      fence: Number((await h.store.getResource(opened.resourceId))!.fence)
    });
    // Input works before revocation.
    const before = await h.control.submit({ token: token.token, action: h.action() });
    expect('receipt' in before).toBe(true);

    await h.registry.revoke({ tenantId: tenant, id: row.id });
    const after = await h.control.submit({ token: token.token, action: h.action() });
    expect(after).toMatchObject({
      refused: { at: 'executor', code: 'authorization_revoked' }
    });
    await expect(h.humanPort.observeLive(opened.resourceId, ['dom'])).rejects.toThrow(/已撤销/);
    const facts = await h.humanPort.viewFacts(opened.resourceId, FAKE_AUTHORITY_ACCOUNT);
    expect(facts.available).toBe(false);
    expect(facts.availabilityReason ?? '').toContain('已撤销');
  });

  it('the DELETE sweep tombstone kills leases — old controller tokens die at the control boundary', async () => {
    const { h, tenant, row, opened } = await openedWithController();
    const controllerLease = (await h.store.listActiveLeases()).find(
      (lease) => lease.resourceId === opened.resourceId && lease.holder.kind === 'controller'
    )!;
    const token = h.control.grantToken({
      leaseId: controllerLease.id,
      subjectId: FAKE_AUTHORITY_ACCOUNT,
      resourceId: opened.resourceId,
      fence: Number((await h.store.getResource(opened.resourceId))!.fence)
    });

    // The app.ts sweep body: tombstone every live resource sealed to the row
    // and revoke its active lease (fence rise + explicit CAS death).
    await h.registry.revoke({ tenantId: tenant, id: row.id });
    const sealed = await h.store.listResourcesByAttachEndpoint(row.id, CAPACITY_OCCUPYING_STATUSES);
    expect(sealed.map((resource) => resource.id)).toEqual([opened.resourceId]);
    for (const resource of sealed) {
      await h.store.writeTombstone({
        tombstoneId: newEntityId(),
        resourceId: resource.id,
        reason: `enterprise-endpoint-revoked:${row.ref}`,
        now: new Date()
      });
      const active = (await h.store.listActiveLeases()).find(
        (lease) => lease.resourceId === resource.id
      );
      if (active)
        await new LeaseManager({ store: h.store }).revoke({
          leaseId: active.id,
          reason: `enterprise-endpoint-revoked:${row.ref}`
        });
    }

    // The token fails the CAS at the control boundary (dead lease), never
    // reaching the executor.
    const submit = await h.control.submit({ token: token.token, action: h.action() });
    expect(submit).toMatchObject({
      refused: { at: 'control_boundary', code: expect.stringMatching(/lease_dead|fence_stale/) }
    });
    // Fence rose (old tickets/tokens stale by number, not by hope).
    const after = await h.store.getResource(opened.resourceId);
    expect(Number(after!.fence)).toBeGreaterThan(0);
  });

  it('keeps the owner stop face open — a revoked resource must close cleanly', async () => {
    const { h, tenant, row, opened } = await openedWithController();
    await h.registry.revoke({ tenantId: tenant, id: row.id });
    const stopped = await h.port.stop(opened.resourceId, 'enterprise-revoked');
    expect(stopped.stopped).toBe(true);
    // The stop face tombstones + kills leases at once; the physical close is
    // the recovery reaper's job (status transitions asynchronously), so the
    // honest assertions are the fence rise and the recorded reason.
    const after = await h.store.getResource(opened.resourceId);
    expect(Number(after!.fence)).toBeGreaterThan(0);
    const stones = await h.store.listTombstones({ resourceId: opened.resourceId });
    expect(stones.some((stone) => stone.reason.startsWith('stop:enterprise-revoked'))).toBe(true);
  });
});

describe('enterprise revocation: store sweep query (sealed-entity match)', () => {
  it('matches only resources sealed to the exact endpoint id, status-filtered', async () => {
    const h = new RevokeHarness();
    const tenant = newEntityId();
    h.memberships([tenant]);
    const row1 = await h.registry.register({
      tenantId: tenant,
      ref: 'ent-one',
      url: 'https://one.test/',
      createdByAccountId: newEntityId()
    });
    const row2 = await h.registry.register({
      tenantId: tenant,
      ref: 'ent-two',
      url: 'https://two.test/',
      createdByAccountId: newEntityId()
    });
    if (!row1.registered || !row2.registered) throw new Error('register failed');
    const one = await h.openEnterprise('ent-one');
    const two = await h.openEnterprise('ent-two');

    expect((await h.store.listResourcesByAttachEndpoint(row1.record.id)).map((r) => r.id)).toEqual([
      one.resourceId
    ]);
    expect(
      (
        await h.store.listResourcesByAttachEndpoint(row2.record.id, CAPACITY_OCCUPYING_STATUSES)
      ).map((r) => r.id)
    ).toEqual([two.resourceId]);

    // A closed row leaves the occupying sweep set (service.stop performs the
    // real lifecycle close, unlike the client-port stop face which only
    // tombstones and leaves the close to the reaper).
    const stopped = await h.service.stop({ resourceId: two.resourceId, reason: 'test-stop' });
    if ('error' in stopped) throw new Error(stopped.error.message);
    expect(
      await h.store.listResourcesByAttachEndpoint(row2.record.id, CAPACITY_OCCUPYING_STATUSES)
    ).toHaveLength(0);
    // ...but the unfiltered query still returns it (historical truth).
    expect(await h.store.listResourcesByAttachEndpoint(row2.record.id)).toHaveLength(1);
  });
});

// ClientPortError is constructed by the takeover path; assert its code shape
// once so the route status mapping (403) has a typed anchor.
describe('ClientPortError resource_use_forbidden', () => {
  it('carries the code the routes map to 403', () => {
    const error = new ClientPortError('resource_use_forbidden', 'enterprise endpoint revoked');
    expect(error.code).toBe('resource_use_forbidden');
  });
});
