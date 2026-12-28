import { describe, expect, it } from 'vitest';
// E01 round-9: this suite pins the machine-principal
// semantics that land in round-9 — the frozen source vocabulary, the two
// server-private mint functions, the binding seal's machine consistency, the
// scope-aware services port, and dispatch refusal on disable/narrow/revoke —
// so it imports the runtime SOURCE tree directly; the package dist is built
// serially by root and would otherwise still carry the round-8 semantics.
import type { ExecutionCommand } from '@keeco/contracts';
import {
  AgentRunService,
  ExecutionBindingAuthority,
  InMemoryRunStore,
  MachinePrincipalError,
  PRINCIPAL_SOURCES,
  buildExecutionBinding,
  createPluginTarget,
  isBindingIntact,
  principalOfAcpHostGrant,
  principalOfMachineCredential,
  type AccountAuthority,
  type AgentPinAuthority,
  type AuthorityServiceAccountView,
  type BoundMachineAuthorization,
  type ExecutionBindingAuthorityDeps,
  type ExecutionPrincipal,
  type ExecutionTarget,
  type MachineCredentialFacts,
  type ModelAuthority,
  type ModelClient,
  type ModelGenerateRequest,
  type ModelResponse,
  type PluginAuthority,
  type PluginOperationExecutor,
  type ResolvedModelView,
  type RunScope,
  type ServiceAccountLivenessAuthority,
  type ServiceScopeCeiling,
  type SkillAuthority
} from '../packages/agent-runtime/src/index.js';

const SCOPE: RunScope = { tenantId: 'local', workspaceId: 'default' };

const USER_PRINCIPAL: ExecutionPrincipal = {
  tenantId: SCOPE.tenantId,
  workspaceId: SCOPE.workspaceId,
  subject: { kind: 'user', id: 'usr_harnessuser01' },
  source: 'http-session',
  delegatedBy: null
};

const emptyCeiling = (): ServiceScopeCeiling => ({
  scopes: [],
  endpointScope: [],
  modelScope: [],
  workspaceScope: [],
  ipAllowlist: []
});

/** A structurally valid gateway MachineCredential (P01c C5 shape). */
const gatewayCredential = (
  overrides: Partial<MachineCredentialFacts> = {}
): MachineCredentialFacts => ({
  subjectKind: 'service',
  subjectId: 'svc_pipeline01',
  tenantId: SCOPE.tenantId,
  credentialId: 'gak_key0000000001',
  authenticationMethod: 'http-api-key',
  credentialScopes: { 'runs:submit': true },
  account: {
    id: 'svc_pipeline01',
    status: 'active',
    ...emptyCeiling(),
    ...(overrides.account ?? {})
  },
  ...overrides
});

// ---------------------------------------------------------------------------
// C3 mint: verified machine credentials become execution principals
// ---------------------------------------------------------------------------

describe('C3 machine-principal minting', () => {
  it('mints a gateway-key principal: machine facts sealed, delegatedBy null', () => {
    const principal = principalOfMachineCredential(
      gatewayCredential({
        account: {
          id: 'svc_pipeline01',
          status: 'active',
          ...emptyCeiling(),
          modelScope: ['org/model-a.v1'],
          workspaceScope: ['default']
        }
      }),
      SCOPE
    );
    expect(principal).toMatchObject({
      tenantId: SCOPE.tenantId,
      workspaceId: SCOPE.workspaceId,
      subject: { kind: 'service', id: 'svc_pipeline01' },
      source: 'http-api-key',
      // The machine subject IS the service account — delegation is never
      // fabricated from ownership or process facts.
      delegatedBy: null
    });
    expect(principal.machine).toEqual({
      credentialRef: 'gak_key0000000001',
      method: 'http-api-key',
      scopeCeiling: {
        ...emptyCeiling(),
        modelScope: ['org/model-a.v1'],
        workspaceScope: ['default']
      }
    } satisfies BoundMachineAuthorization);
  });

  it('refuses mismatched binding, inactive accounts, tenant drift and workspace exclusion', () => {
    // The credential is not bound to the account it presents.
    expect(() =>
      principalOfMachineCredential(gatewayCredential({ subjectId: 'svc_other0001' }), SCOPE)
    ).toThrow(MachinePrincipalError);
    // Disabled at mint: provenance is a sealed fact, minting re-checks rather
    // than trusting the edge's earlier read.
    expect(() =>
      principalOfMachineCredential(
        gatewayCredential({
          account: { id: 'svc_pipeline01', status: 'disabled', ...emptyCeiling() }
        }),
        SCOPE
      )
    ).toThrow(/inactive service account/);
    // Cross-tenant credential.
    expect(() =>
      principalOfMachineCredential(gatewayCredential({ tenantId: 'tenant_other' }), SCOPE)
    ).toThrow(/tenant/);
    // The account's recorded workspace scope excludes the target workspace.
    expect(() =>
      principalOfMachineCredential(
        gatewayCredential({
          account: {
            id: 'svc_pipeline01',
            status: 'active',
            ...emptyCeiling(),
            workspaceScope: ['ws-other']
          }
        }),
        SCOPE
      )
    ).toThrow(/workspace scope/);
    // Empty workspaceScope = unrestricted (legacy semantics) — passes.
    expect(principalOfMachineCredential(gatewayCredential(), SCOPE).machine?.scopeCeiling).toEqual(
      emptyCeiling()
    );
  });

  it('mints ACP host grants for user subjects (null ceiling) and service subjects (sealed ceiling)', () => {
    const userGrant = principalOfAcpHostGrant(
      {
        subject: { kind: 'user', id: 'usr_acphost0001' },
        tenantId: SCOPE.tenantId,
        grantRef: 'acp_grant00000001',
        scopeCeiling: null
      },
      SCOPE
    );
    expect(userGrant).toMatchObject({
      source: 'acp-host-grant',
      subject: { kind: 'user', id: 'usr_acphost0001' },
      delegatedBy: null,
      machine: { credentialRef: 'acp_grant00000001', method: 'acp-host-grant', scopeCeiling: null }
    });

    const serviceGrant = principalOfAcpHostGrant(
      {
        subject: { kind: 'service', id: 'svc_pipeline01' },
        tenantId: SCOPE.tenantId,
        grantRef: 'acp_grant00000002',
        scopeCeiling: { ...emptyCeiling(), modelScope: ['org/model-a.v1'] }
      },
      SCOPE
    );
    expect(serviceGrant.machine?.scopeCeiling).toMatchObject({ modelScope: ['org/model-a.v1'] });

    // User subjects carry no service-account ceiling; tenant drift refuses.
    expect(() =>
      principalOfAcpHostGrant(
        {
          subject: { kind: 'user', id: 'usr_acphost0001' },
          tenantId: SCOPE.tenantId,
          grantRef: 'acp_grant00000003',
          scopeCeiling: emptyCeiling()
        },
        SCOPE
      )
    ).toThrow(/no service-account scope ceiling/);
    expect(() =>
      principalOfAcpHostGrant(
        {
          subject: { kind: 'user', id: 'usr_acphost0001' },
          tenantId: 'tenant_other',
          grantRef: 'acp_grant00000004',
          scopeCeiling: null
        },
        SCOPE
      )
    ).toThrow(/tenant/);
  });
});

// ---------------------------------------------------------------------------
// C3 binding seal: machine consistency, legacy stability, frozen vocabulary
// ---------------------------------------------------------------------------

describe('C3 binding seal: machine provenance consistency', () => {
  const budget = { maxCalls: 10, maxAttemptsPerCall: 3, runDeadlineMs: 3_600_000 };
  const requirements = { networkPolicy: null, deploymentTarget: null, sandboxProvider: null };

  const bindingInputFor = (principal: ExecutionPrincipal) => ({
    principal,
    agent: null,
    model: null,
    tools: [],
    skills: [],
    budget,
    targetRequirements: requirements,
    // The input type requires the field; buildExecutionBinding re-seals it.
    compilerVersion: 'execution-binding-compiler/v1'
  });

  it('seals a machine principal intact and keeps legacy principals valid (digest-stable)', () => {
    const machine = principalOfMachineCredential(gatewayCredential(), SCOPE);
    const sealed = buildExecutionBinding(bindingInputFor(machine));
    expect(isBindingIntact(sealed)).toBe(true);
    expect(sealed.principal.machine?.credentialRef).toBe('gak_key0000000001');

    // A legacy principal (no machine key) still seals — the field is ABSENT,
    // so pre-round-9 rows re-digest byte-identically.
    const legacy = buildExecutionBinding(bindingInputFor(USER_PRINCIPAL));
    expect(isBindingIntact(legacy)).toBe(true);
    expect('machine' in legacy.principal).toBe(false);
  });

  it('refuses every dodge: machine source without facts, method mismatch, foreign machine facts', () => {
    // Source alone would dodge credential/scope revalidation.
    const bareMachineSource: ExecutionPrincipal = {
      ...USER_PRINCIPAL,
      subject: { kind: 'service', id: 'svc_pipeline01' },
      source: 'http-api-key'
    };
    expect(() => buildExecutionBinding(bindingInputFor(bareMachineSource))).toThrow(
      /requires sealed machine authorization facts/
    );

    // The sealed channel must equal the principal source channel.
    const methodMismatch: ExecutionPrincipal = {
      ...USER_PRINCIPAL,
      subject: { kind: 'service', id: 'svc_pipeline01' },
      source: 'http-api-key',
      machine: {
        credentialRef: 'acp_grant00000001',
        method: 'acp-host-grant',
        scopeCeiling: null
      }
    };
    expect(() => buildExecutionBinding(bindingInputFor(methodMismatch))).toThrow(
      /method must equal the principal source channel/
    );

    // Machine facts on a user-subject principal never seal (a machine channel
    // source, so the earlier channel check passes and the subject check fires).
    const userWithMachine: ExecutionPrincipal = {
      ...USER_PRINCIPAL,
      source: 'http-api-key',
      machine: { credentialRef: 'gak_key0000000001', method: 'http-api-key', scopeCeiling: null }
    };
    expect(() => buildExecutionBinding(bindingInputFor(userWithMachine))).toThrow(
      /requires a service subject/
    );

    // The source vocabulary is frozen — an unknown literal refuses even before
    // machine consistency is consulted.
    const foreignSource = {
      ...USER_PRINCIPAL,
      source: 'peer-credential'
    } as unknown as ExecutionPrincipal;
    expect(() => buildExecutionBinding(bindingInputFor(foreignSource))).toThrow(
      /frozen provenance vocabulary/
    );
    expect(PRINCIPAL_SOURCES).toEqual([
      'peer-device',
      'http-device',
      'http-session',
      'ws-session',
      'trusted-local',
      'channel',
      'http-api-key',
      'acp-host-grant',
      'acp-stdio',
      'automation'
    ]);
    expect(
      buildExecutionBinding(bindingInputFor({ ...USER_PRINCIPAL, source: 'automation' })).principal
        .source
    ).toBe('automation');
  });
});

// ---------------------------------------------------------------------------
// C3 authority: scope-aware services port through the REAL service loop
// ---------------------------------------------------------------------------

/**
 * In-memory round-9 services port: per-account CURRENT facts (status + the
 * five-dim ceiling) and credential liveness the tests mutate between accept
 * and dispatch — exactly the state transitions revalidation must catch.
 */
interface ServiceAccountState {
  status: string;
  ceiling: ServiceScopeCeiling;
  credentialActive: boolean;
}

interface MachineFixture {
  authority: ExecutionBindingAuthority;
  store: InMemoryRunStore;
  service: AgentRunService;
  accounts: Map<string, ServiceAccountState>;
  /** The exact deps object the fixture's authority was constructed with. */
  deps: ExecutionBindingAuthorityDeps;
  /** Port WITHOUT isCredentialActive — simulates a stale pre-round-9 adapter. */
  readOnlyPort: ServiceAccountLivenessAuthority;
  modelRequests: ModelGenerateRequest[];
}

function makeMachineFixture(): MachineFixture {
  const accounts = new Map<string, ServiceAccountState>();
  const fixtureState = {
    servicesFailure: false,
    modelRequests: [] as ModelGenerateRequest[]
  };
  const services: ServiceAccountLivenessAuthority = {
    async read({ subjectId }) {
      if (fixtureState.servicesFailure) throw new Error('service registry unreachable');
      const account = accounts.get(subjectId);
      return account === undefined
        ? null
        : ({ status: account.status, ...account.ceiling } satisfies AuthorityServiceAccountView);
    },
    // Credential liveness consults the CURRENT account state, so tests flip it
    // per account between acceptance and dispatch.
    async isCredentialActive({ subjectId }) {
      if (fixtureState.servicesFailure) throw new Error('service registry unreachable');
      const account = accounts.get(subjectId);
      return account !== undefined && account.credentialActive;
    }
  };
  const account: AccountAuthority = {
    async userById() {
      return null; // service subjects never consult the USER authority
    }
  };
  const agents: AgentPinAuthority = {
    async resolveInstalledRelease() {
      throw new Error('no installed release configured in the harness');
    }
  };
  const resolvedView: ResolvedModelView = {
    modelCatalogId: 'mca_cataloga0001',
    routeId: 'rte_routea0001',
    providerId: 'prv_prova00001',
    routeProtocol: 'openai.chat',
    upstreamModelId: 'a-upstream',
    providerBaseUrl: 'https://a.example.com/v1'
  };
  const model: ModelAuthority = {
    async resolveAuthorized(_principal, identifier: string) {
      if (identifier !== 'org/model-a.v1') throw new Error(`no route for ${identifier}`);
      return resolvedView;
    },
    async defaultIdentifier() {
      return 'org/model-a.v1';
    }
  };
  const skills: SkillAuthority = {
    async getRevision() {
      throw new Error('no skills in the machine harness');
    },
    async getInstruction() {
      throw new Error('no skills in the machine harness');
    }
  };
  const plugins: PluginAuthority = {
    async listInstallations() {
      return [];
    },
    async listPackages() {
      return [];
    }
  };
  /** Recording model client — the behavioral witness of what dispatch reached. */
  const modelClient: ModelClient = {
    id: 'machine-harness',
    async generate(request: ModelGenerateRequest): Promise<ModelResponse> {
      fixtureState.modelRequests.push(request);
      return { content: 'machine run done', toolCalls: [] };
    }
  };
  const target: ExecutionTarget = {
    id: 'machine-harness-target',
    kind: 'local-trusted',
    trusted: true,
    canExecute: (capabilityId) => capabilityId === 'model.generate',
    describeCapability: () => null,
    async execute(command) {
      if (command.capabilityId !== 'model.generate')
        return {
          attemptId: command.attemptId,
          leaseGeneration: command.leaseGeneration,
          outcome: 'failed',
          error: { code: 'capability_not_executable', message: 'model only harness' }
        } as const;
      const response = await modelClient.generate({
        transcript: (command.input['transcript'] as ModelGenerateRequest['transcript']) ?? [],
        tools: []
      });
      return {
        attemptId: command.attemptId,
        leaseGeneration: command.leaseGeneration,
        outcome: 'succeeded',
        output: response as unknown as Record<string, unknown>
      } as const;
    }
  };
  const deps: ExecutionBindingAuthorityDeps = {
    account,
    agents,
    model,
    skills,
    plugins,
    services,
    targets: [target],
    scope: SCOPE
  };
  const authority = new ExecutionBindingAuthority(deps);
  const store = new InMemoryRunStore();
  const service = new AgentRunService({
    store,
    targets: [target],
    authority: 'machine-harness',
    scope: SCOPE,
    workerId: 'w-machine',
    resolver: authority,
    revalidator: authority
  });
  return {
    authority,
    store,
    service,
    accounts,
    deps,
    // A pre-round-9 adapter that implements ONLY read: the authority must
    // fail closed on it rather than skipping credential revalidation.
    readOnlyPort: { read: services.read } as unknown as ServiceAccountLivenessAuthority,
    modelRequests: fixtureState.modelRequests
  };
}

/** Register an active account and mint its gateway-key principal. */
const activeMachinePrincipal = (
  fixture: MachineFixture,
  options: { ceiling?: Partial<ServiceScopeCeiling>; credentialActive?: boolean } = {}
): ExecutionPrincipal => {
  const ceiling = { ...emptyCeiling(), ...(options.ceiling ?? {}) };
  fixture.accounts.set('svc_pipeline01', {
    status: 'active',
    ceiling,
    credentialActive: options.credentialActive ?? true
  });
  return principalOfMachineCredential(
    gatewayCredential({ account: { id: 'svc_pipeline01', status: 'active', ...ceiling } }),
    SCOPE
  );
};

describe('C3 authority: machine principals through the real service loop', () => {
  it('accepts and dispatches a machine submission — the model actually runs as the service subject', async () => {
    const fixture = makeMachineFixture();
    const principal = activeMachinePrincipal(fixture);
    const submitted = await fixture.service.submit(
      { idempotencyKey: 'c3-accept-0001', prompt: 'pipeline tick', tools: [] },
      { principal }
    );
    expect(submitted.outcome).toBe('created');
    await fixture.service.dispatchAll();
    const run = await fixture.store.getRun(submitted.outcome === 'created' ? submitted.run.id : '');
    expect(run?.status).toBe('succeeded');
    expect(run?.output).toBe('machine run done');
    expect(fixture.modelRequests).toHaveLength(1);
    // The sealed binding and the persisted ledger principal both carry the
    // machine facts (run.input is the ledger's submit record).
    expect(run?.binding && isBindingIntact(run.binding)).toBe(true);
    expect(run?.binding?.principal.machine?.credentialRef).toBe('gak_key0000000001');
    const persisted = run?.input['principal'] as ExecutionPrincipal | undefined;
    expect(persisted?.source).toBe('http-api-key');
    expect(persisted?.machine?.credentialRef).toBe('gak_key0000000001');
  });

  it('account disabled after accept: dispatch refuses, run fails, ledger retained, zero model calls', async () => {
    const fixture = makeMachineFixture();
    const principal = activeMachinePrincipal(fixture);
    const submitted = await fixture.service.submit(
      { idempotencyKey: 'c3-disable-0001', prompt: 'pipeline tick', tools: [] },
      { principal }
    );
    expect(submitted.outcome).toBe('created');
    // The account dies between acceptance and the first claimed call.
    fixture.accounts.get('svc_pipeline01')!.status = 'disabled';
    await fixture.service.dispatchAll();
    const run = await fixture.store.getRun(submitted.outcome === 'created' ? submitted.run.id : '');
    expect(run?.status).toBe('failed');
    // The precise refusal word settles on the refused MODEL CALL's receipt
    // (the driver collapses any failed model attempt into a generic run
    // failure — the call record is the audit surface, same as round-8 tools).
    const calls = await fixture.store.listCalls(run?.id ?? '');
    const modelCall = calls.find((call) => call.kind === 'model');
    expect(modelCall?.status).toBe('failed');
    expect(modelCall?.error?.code).toBe('account_disabled');
    expect(modelCall?.error?.message).toContain('no longer active');
    expect(fixture.modelRequests).toHaveLength(0);
    // History is preserved: the run row, its binding and its transcript stay
    // in the ledger — a refusal never rewrites the past.
    expect(run?.binding).not.toBeNull();
    expect(run?.input['prompt']).toBe('pipeline tick');

    // A NEW submission under the same credential also refuses.
    const next = await fixture.service.submit(
      { idempotencyKey: 'c3-disable-0002', prompt: 'again', tools: [] },
      { principal }
    );
    expect(next).toMatchObject({ outcome: 'refused', reason: 'account_disabled' });
  });

  it('scope narrowed after accept: new calls refuse account_scope_narrowed; widening never expands', async () => {
    const fixture = makeMachineFixture();
    // Accepted with modelScope covering exactly model-a.
    const principal = activeMachinePrincipal(fixture, {
      ceiling: { modelScope: ['org/model-a.v1'] }
    });
    // The account narrows to a DIFFERENT model (drops the accepted one).
    fixture.accounts.get('svc_pipeline01')!.ceiling = {
      ...emptyCeiling(),
      modelScope: ['org/model-b.v1']
    };
    const refused = await fixture.service.submit(
      { idempotencyKey: 'c3-narrow-0001', prompt: 'narrowed', tools: [] },
      { principal }
    );
    expect(refused).toMatchObject({ outcome: 'refused', reason: 'account_scope_narrowed' });

    // Accepted BEFORE the narrowing, dispatched AFTER: the not-yet-started
    // call refuses at revalidation with zero model calls. The account narrows
    // to a DIFFERENT model — the accepted one is no longer covered.
    fixture.accounts.get('svc_pipeline01')!.ceiling = {
      ...emptyCeiling(),
      modelScope: ['org/model-a.v1']
    };
    const accepted = await fixture.service.submit(
      { idempotencyKey: 'c3-narrow-0002', prompt: 'pipeline tick', tools: [] },
      { principal }
    );
    expect(accepted.outcome).toBe('created');
    fixture.accounts.get('svc_pipeline01')!.ceiling = {
      ...emptyCeiling(),
      modelScope: ['org/model-b.v1']
    };
    await fixture.service.dispatchAll();
    const run = await fixture.store.getRun(accepted.outcome === 'created' ? accepted.run.id : '');
    expect(run?.status).toBe('failed');
    const calls = await fixture.store.listCalls(run?.id ?? '');
    const modelCall = calls.find((call) => call.kind === 'model');
    expect(modelCall?.error?.code).toBe('account_scope_narrowed');
    expect(modelCall?.error?.message).toContain('modelScope');
    expect(fixture.modelRequests).toHaveLength(0);

    // Widening the account (adding models) never refuses and never expands the
    // sealed run: the binding keeps its accepted ceiling.
    fixture.accounts.get('svc_pipeline01')!.ceiling = {
      ...emptyCeiling(),
      modelScope: ['org/model-a.v1', 'org/model-b.v1']
    };
    const widened = await fixture.service.submit(
      { idempotencyKey: 'c3-narrow-0003', prompt: 'after widening', tools: [] },
      { principal }
    );
    expect(widened.outcome).toBe('created');
    await fixture.service.dispatchAll();
    const widenedRun = await fixture.store.getRun(
      widened.outcome === 'created' ? widened.run.id : ''
    );
    expect(widenedRun?.status).toBe('succeeded');
    expect(widenedRun?.binding?.principal.machine?.scopeCeiling?.modelScope).toEqual([
      'org/model-a.v1'
    ]);
  });

  it('credential revoked after accept: new calls and pending dispatch refuse credential_revoked', async () => {
    const fixture = makeMachineFixture();
    const principal = activeMachinePrincipal(fixture);
    const accepted = await fixture.service.submit(
      { idempotencyKey: 'c3-revoke-0001', prompt: 'pipeline tick', tools: [] },
      { principal }
    );
    expect(accepted.outcome).toBe('created');
    // The gateway key is revoked between acceptance and dispatch.
    fixture.accounts.get('svc_pipeline01')!.credentialActive = false;
    await fixture.service.dispatchAll();
    const run = await fixture.store.getRun(accepted.outcome === 'created' ? accepted.run.id : '');
    expect(run?.status).toBe('failed');
    const calls = await fixture.store.listCalls(run?.id ?? '');
    const modelCall = calls.find((call) => call.kind === 'model');
    expect(modelCall?.error?.code).toBe('credential_revoked');
    expect(modelCall?.error?.message).toContain('gak_key0000000001');
    expect(fixture.modelRequests).toHaveLength(0);
    // History and the settled acceptance stay readable in the ledger.
    expect(run?.binding?.principal.machine?.credentialRef).toBe('gak_key0000000001');

    const next = await fixture.service.submit(
      { idempotencyKey: 'c3-revoke-0002', prompt: 'again', tools: [] },
      { principal }
    );
    expect(next).toMatchObject({ outcome: 'refused', reason: 'credential_revoked' });
  });

  it('no services port or a pre-round-9 read-only port fails closed (missing_service)', async () => {
    const fixture = makeMachineFixture();
    const principal = activeMachinePrincipal(fixture);
    const probe = (services: ServiceAccountLivenessAuthority | null) =>
      new ExecutionBindingAuthority({ ...fixture.deps, services }).resolveForSubmission({
        submission: { idempotencyKey: 'c3-portshape-001', prompt: 'hello', tools: [] },
        principal,
        scope: SCOPE,
        agent: null,
        existing: null
      });

    // services: null — machine principals are never bootstrap-minted users.
    const noPort = await probe(null);
    expect(noPort).toMatchObject({ ok: false, reason: 'missing_service' });
    if (!noPort.ok) expect(noPort.message).toContain('P25b');

    // A stale adapter with read but no isCredentialActive: fail closed rather
    // than skipping credential revalidation.
    const stale = await probe(fixture.readOnlyPort);
    expect(stale).toMatchObject({ ok: false, reason: 'missing_service' });
    expect(fixture.modelRequests).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// C3 plugin-target provenance: the frozen source vocabulary on sealed
// invocations (machine channels pass; anything else refuses)
// ---------------------------------------------------------------------------

describe('C3 plugin-target: machine sources on sealed invocations', () => {
  const runs: unknown[] = [];
  const executor: PluginOperationExecutor = {
    pluginKey: 'acme/tools',
    version: '0.0.1',
    description: 'C3 provenance probe executor',
    inputSchema: { type: 'object' },
    operations: [
      {
        name: 'fs.write',
        sideEffect: 'external-unknown',
        async handler() {
          runs.push({ operation: 'fs.write' });
          return { wrote: true };
        }
      }
    ]
  };

  const invocationWith = (
    source: string | undefined,
    subjectKind: string
  ): Record<string, unknown> => ({
    attemptId: 'att_c3probe0001',
    generation: 1,
    runId: 'run_c3probe0001',
    callId: 'call_c3probe001',
    bindingDigest: 'sha256:c3',
    principal: {
      tenantId: SCOPE.tenantId,
      workspaceId: SCOPE.workspaceId,
      subjectId: 'svc_pipeline01',
      subjectKind,
      source
    },
    tool: {
      capability: 'plugin.acme/tools',
      capabilityVersion: '0.0.1',
      operations: ['fs.write'],
      plugin: {
        installationId: 'pi_c3probe0001',
        installationControlVersion: 2,
        packageKey: 'acme/tools',
        packageVersion: '1.4.2',
        packageDigest: `sha256:${'c3'.padEnd(64, '0')}`
      }
    }
  });

  /** Direct-execute command; ledger-only fields are placeholders (the target
   *  reads attempt/lease/capability/input, same probe shape as round-8). */
  const probeCommand = (invocation: Record<string, unknown>) =>
    ({
      callId: 'call_c3probe001',
      attemptId: 'att_c3probe0001',
      leaseGeneration: 1,
      capabilityId: 'plugin.acme/tools',
      capabilityVersion: '0.0.1',
      input: { operation: 'fs.write', invocation },
      idempotencyKey: 'c3-probe-0001',
      deadlineMs: null,
      authorization: { tenantId: SCOPE.tenantId },
      target: { id: 'plugin-target', kind: 'local-trusted' }
    }) as unknown as ExecutionCommand;

  it('executes invocations sealed by either machine channel', async () => {
    const target = createPluginTarget([executor]);
    for (const source of ['http-api-key', 'acp-host-grant']) {
      const receipt = await target.execute(probeCommand(invocationWith(source, 'service')));
      expect(receipt.outcome).toBe('succeeded');
    }
    expect(runs).toHaveLength(2);
  });

  it('refuses a source outside the frozen vocabulary (invocation_missing)', async () => {
    const target = createPluginTarget([executor]);
    for (const source of ['peer-credential', undefined]) {
      const receipt = await target.execute(probeCommand(invocationWith(source, 'service')));
      expect(receipt.outcome).toBe('failed');
      expect(receipt.error?.code).toBe('invocation_missing');
    }
    expect(runs).toHaveLength(2); // unchanged — nothing new reached a handler
  });
});

// ---------------------------------------------------------------------------
// ACP contract gaps: the scope accessor and assertScope
// ---------------------------------------------------------------------------

describe('AgentRunService scope accessor (P25c ACP contract)', () => {
  it('exposes the exact scope and re-proves principal membership per operation', async () => {
    const fixture = makeMachineFixture();
    expect(fixture.service.scope).toEqual(SCOPE);

    const inScope = fixture.service.assertScope(activeMachinePrincipal(fixture));
    expect(inScope).toEqual({ ok: true });

    const foreignTenant: ExecutionPrincipal = {
      ...activeMachinePrincipal(makeMachineFixture()),
      tenantId: 'tenant_other'
    };
    expect(foreignTenant.tenantId).not.toBe(SCOPE.tenantId);
    const refused = fixture.service.assertScope(foreignTenant);
    expect(refused).toMatchObject({
      ok: false,
      reason: 'principal_missing',
      message: '该主体不属于此运行服务的范围。'
    });
  });
});
