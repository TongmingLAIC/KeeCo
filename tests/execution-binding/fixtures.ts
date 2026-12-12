import {
  AgentRunService,
  ExecutionBindingAuthority,
  InMemoryRunStore,
  MODEL_CAPABILITY_ID,
  ModelAuthorityError,
  type AccountAuthority,
  type AgentPinAuthority,
  type AgentSubmissionReference,
  type BoundPlugin,
  type DispatchClaim,
  type DriverTranscriptEntry,
  type ExecutionBinding,
  type ExecutionBindingAuthorityDeps,
  type ExecutionPrincipal,
  type ExecutionTarget,
  type InstalledReleaseView,
  type InvocationContext,
  type ModelAuthority,
  type ModelClient,
  type ModelGenerateRequest,
  type ModelResponse,
  type ModelToolSpec,
  type PluginAuthority,
  type PluginInstallationView,
  type PluginPackageView,
  type ReleaseConfigurationView,
  type ReleaseSpecView,
  type ResolvedModelView,
  type RunScope,
  type SkillAuthority,
  type SkillInstructionView,
  type SkillRevisionView,
  type SubmissionRefusal,
  type SubmissionResolution,
  type ToolCapability
} from '@keeco/agent-runtime';
import { type ExecutionCommand, type ExecutionReceipt, type RunSubmit } from '@keeco/contracts';
import { createHash } from 'node:crypto';
import {
  createPluginTarget,
  type PluginOperationContext,
  type PluginOperationExecutor
} from '../../apps/api/src/plugin-execution.js';
import { runApproval } from '../helpers/permission-policy.js';

// Structural adapters verify binding/authorization logic; they do not validate real model behavior.
/**
 * E01 round-4 ExecutionBindingAuthority tests — pure in-memory structural
 * ports, no PG, no provider. Codex round-4 counterexamples:
 *
 * 1. a missing model authority refuses EVERY authenticated submission — the
 *    echo dev stand-in never degrades into one (zero model calls, and the
 *    refusal precedes any authority resolution);
 * 2. release configuration is honored, never ignored: the model comes from the
 *    durable configuration closure (not the principal default), skill pins
 *    must be live/ready/digest-covered (v1 template / v2 entry bytes), plugin
 *    operations are bounded by the resolved grant and their capability must
 *    have an executing target — anything missing refuses;
 * 4. inheritance cross-checks the continuation's principal/scope/agent
 *    against the SEALED binding before revalidation — cross-principal,
 *    cross-scope and agent-mismatch (both directions) refuse;
 * plus the shared dispatch fact core: closure-digest tamper, missing binding,
 * capability membership, agent pin drift, model semantic drift, account
 * liveness at both gates.
 *
 * Round-5 additions (Codex round-5: 已封存配置必须到达实际调用) drive the
 * REAL dispatch path (dispatchAll/recover through the run service) with a
 * recording scripted model and the production PluginExecutionTarget:
 * - the sealed tool surface, not the request `tools`, decides the model-facing
 *   specs (two release configurations produce different tool calls);
 * - current operation grants narrow at dispatch — revocation means zero actual
 *   handler runs, and the per-call `operation` bound stops same-capability
 *   smuggling (legal operations really execute);
 * - capabilityVersion comes from the admitted target declaration while the
 *   package pin keeps its own packageVersion;
 * - verified skill instruction CONTENT reaches the model (two agents with
 *   different skills produce different captured calls; missing/bad/revoked
 *   bytes mean zero model requests — metadata is never a substitute);
 * - service subjects fail closed without the P25b service-account authority.
 */

export const SCOPE: RunScope = { tenantId: 'local', workspaceId: 'default' };

export const PRINCIPAL: ExecutionPrincipal = {
  tenantId: 'local',
  workspaceId: 'default',
  subject: { kind: 'user', id: 'usr_harnessuser01' },
  source: 'http-session',
  delegatedBy: null
};

export const digest = (seed: number): string => `sha256:${seed.toString(16).padStart(64, '0')}`;

/** Real sha256 over text — instruction bytes must digest-match their pins. */
export const sha = (text: string): string =>
  `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;

export const DEFAULT_SKILL_TEXT = 'Harness default skill instruction document.';

export // ---------------------------------------------------------------------------
// Fixtures: structural port state the tests mutate between gates
// ---------------------------------------------------------------------------

const MODEL_A = 'org/model-a.v1';

export const MODEL_B = 'org/model-b.v1';

export const VIEW_A: ResolvedModelView = {
  modelCatalogId: 'mca_cataloga0001',
  routeId: 'rte_routea0001',
  providerId: 'prv_prova00001',
  routeProtocol: 'openai.chat',
  upstreamModelId: 'a-upstream',
  providerBaseUrl: 'https://a.example.com/v1'
};

export const VIEW_B: ResolvedModelView = {
  modelCatalogId: 'mcb_catalogb0001',
  routeId: 'rtb_routeb0001',
  providerId: 'prb_provb00001',
  routeProtocol: 'openai.chat',
  upstreamModelId: 'b-upstream',
  providerBaseUrl: 'https://b.example.com/v1'
};

export const AGENT_IDS = {
  agentId: 'agt_harness001',
  installationId: 'ins_harness001',
  releaseId: 'rel_harness001',
  revisionId: 'rev_harness001',
  candidateId: 'cnd_harness001',
  decisionId: 'dec_harness001'
};

export const RELEASE_DIGESTS = { revision: digest(1), candidate: digest(2), behavior: digest(3) };

/** Real agent-platform spec values (zod enums, defaults 'isolated'/'sandbox'). */
export const PLATFORM_REQUIREMENTS = {
  networkPolicy: 'isolated',
  deploymentTarget: 'platform',
  sandboxProvider: ''
} as const;

export const EMPTY_SPEC: ReleaseSpecView = {
  // Published releases carry their (possibly empty) system prompt; the
  // instruction assembler skips a blank system and serves skill pins only.
  instructions: { system: '' },
  executionRequirements: PLATFORM_REQUIREMENTS,
  pluginBindings: [],
  dependencyRequirements: []
};

export function releaseView(
  overrides: {
    spec?: ReleaseSpecView;
    configuration?: ReleaseConfigurationView | null;
    releaseId?: string;
    revisionId?: string;
    revisionDigest?: string;
  } = {}
): InstalledReleaseView {
  const releaseId = overrides.releaseId ?? AGENT_IDS.releaseId;
  const revisionId = overrides.revisionId ?? AGENT_IDS.revisionId;
  const revisionDigest = overrides.revisionDigest ?? RELEASE_DIGESTS.revision;
  return {
    installation: { id: AGENT_IDS.installationId, version: 2, releaseId },
    release: { id: releaseId, revisionId, revisionDigest },
    revision: { id: revisionId, revisionDigest, candidateId: AGENT_IDS.candidateId },
    candidate: {
      id: AGENT_IDS.candidateId,
      candidateDigest: RELEASE_DIGESTS.candidate,
      behaviorDigest: RELEASE_DIGESTS.behavior,
      compilerVersion: 'harness-compiler/1'
    },
    decision: { id: AGENT_IDS.decisionId },
    spec: overrides.spec ?? EMPTY_SPEC,
    configuration: overrides.configuration ?? null
  };
}

export const SKILL_IDS = {
  skillId: 'skl_harness001',
  revisionId: 'srev_harness001',
  dependencyId: 'dep_skill0001'
};

export function skillView(
  options: {
    status?: string;
    revoked?: boolean;
    skillStatus?: string;
    sourceDigest?: string;
    publicationDigest?: string | null;
    manifestDigest?: string | null;
    entryContentDigest?: string | null;
  } = {}
): SkillRevisionView {
  return {
    skillId: SKILL_IDS.skillId,
    publicationDigest:
      options.publicationDigest === undefined ? digest(41) : options.publicationDigest,
    status: options.status ?? 'ready',
    revoked: options.revoked ?? false,
    ...(options.skillStatus !== undefined ? { skillStatus: options.skillStatus } : {}),
    sourceDigest: options.sourceDigest ?? digest(11),
    // Nullable digests: an explicit null must survive (?? would swallow it).
    manifestDigest: options.manifestDigest === undefined ? digest(12) : options.manifestDigest,
    // Default matches the harness getInstruction's default text (round-5:
    // 'ready' metadata must be backed by readable, digest-matching bytes).
    entryContentDigest:
      options.entryContentDigest === undefined
        ? sha(DEFAULT_SKILL_TEXT)
        : options.entryContentDigest
  };
}

export const PLUGIN = {
  dependencyId: 'dep_plugin001',
  bindingId: 'pbd_binding0001',
  packageKey: 'acme/tools',
  packageId: 'pkg_harness001',
  version: '1.4.2',
  packageDigest: digest(21),
  definitionDigest: digest(31),
  installationId: 'pi_harness0001'
};

export function pluginPackage(
  options: { status?: string; version?: string } = {}
): PluginPackageView {
  return {
    id: PLUGIN.packageId,
    packageKey: PLUGIN.packageKey,
    version: options.version ?? PLUGIN.version,
    digest: PLUGIN.packageDigest,
    status: options.status ?? 'active'
  };
}

export function pluginInstallation(
  options: {
    desiredState?: string;
    observedState?: string;
    revokedAt?: string | null;
  } = {}
): PluginInstallationView {
  return {
    id: PLUGIN.installationId,
    packageId: PLUGIN.packageId,
    controlVersion: 2,
    desiredState: options.desiredState ?? 'enabled',
    observedState: options.observedState ?? 'active',
    revokedAt: options.revokedAt ?? null
  };
}

export const pluginCapability: ToolCapability = {
  id: `plugin.${PLUGIN.packageKey}`,
  version: '0.0.1',
  sideEffect: 'none',
  description: 'Harness-declared plugin execution capability',
  inputSchema: {
    type: 'object',
    properties: {
      operation: { type: 'string', enum: ['search.query', 'extra.op', 'fs.write'] }
    },
    required: ['operation']
  },
  async run() {
    return { ok: true };
  }
};

export const echoCapability: ToolCapability = {
  id: 'test.echo',
  version: '1.0.0',
  sideEffect: 'none',
  description: 'Harness echo capability',
  inputSchema: { type: 'object' },
  async run(input) {
    return { text: String(input.text ?? '') };
  }
};

export class HarnessTarget implements ExecutionTarget {
  readonly id = 'harness-target';
  readonly kind = 'local-trusted' as const;
  readonly trusted = true;
  /** What the MODEL CLIENT actually received (tools/instructions/transcript). */
  readonly modelRequests: ModelGenerateRequest[] = [];
  /** Registered (non-model) capability executions that really ran. */
  readonly capabilityRuns: { capabilityId: string; input: Record<string, unknown> }[] = [];
  private readonly capabilities = new Map<string, ToolCapability>();

  constructor(
    private readonly model: ModelClient | null,
    private readonly modelCalls: string[]
  ) {}

  register(capability: ToolCapability): void {
    this.capabilities.set(capability.id, capability);
  }

  canExecute(capabilityId: string): boolean {
    return capabilityId === MODEL_CAPABILITY_ID || this.capabilities.has(capabilityId);
  }

  describeCapability(capabilityId: string): ToolCapability | null {
    return this.capabilities.get(capabilityId) ?? null;
  }

  async execute(command: ExecutionCommand): Promise<ExecutionReceipt> {
    if (command.capabilityId === MODEL_CAPABILITY_ID) {
      this.modelCalls.push('model-generate');
      const invocation = command.input['invocation'] as InvocationContext | undefined;
      const instructions = command.input['instructions'] as readonly string[] | undefined;
      const request: ModelGenerateRequest = {
        transcript: (command.input['transcript'] as DriverTranscriptEntry[]) ?? [],
        tools: (command.input['tools'] as ModelToolSpec[]) ?? [],
        ...(invocation ? { invocation } : {}),
        ...(instructions && instructions.length > 0 ? { instructions } : {})
      };
      this.modelRequests.push(request);
      if (!this.model)
        return {
          attemptId: command.attemptId,
          leaseGeneration: command.leaseGeneration,
          outcome: 'failed',
          error: { code: 'harness_not_executed', message: 'the harness has no model client' }
        };
      try {
        const response = await this.model.generate(request);
        return {
          attemptId: command.attemptId,
          leaseGeneration: command.leaseGeneration,
          outcome: 'succeeded',
          output: response as unknown as Record<string, unknown>
        };
      } catch (error) {
        return {
          attemptId: command.attemptId,
          leaseGeneration: command.leaseGeneration,
          outcome: 'failed',
          error: {
            code: 'model_error',
            message: error instanceof Error ? error.message : 'model failed'
          }
        };
      }
    }
    const capability = this.capabilities.get(command.capabilityId);
    if (!capability)
      return {
        attemptId: command.attemptId,
        leaseGeneration: command.leaseGeneration,
        outcome: 'failed',
        error: {
          code: 'capability_not_executable',
          message: `Capability ${command.capabilityId} is not executable on ${this.id}`
        }
      };
    this.capabilityRuns.push({ capabilityId: command.capabilityId, input: command.input });
    try {
      const output = await capability.run(command.input);
      return {
        attemptId: command.attemptId,
        leaseGeneration: command.leaseGeneration,
        outcome: 'succeeded',
        output,
        effectReport: { sideEffect: capability.sideEffect, completed: true }
      };
    } catch (error) {
      return {
        attemptId: command.attemptId,
        leaseGeneration: command.leaseGeneration,
        outcome: 'failed',
        error: {
          code: error instanceof Error ? error.message.slice(0, 60) : 'tool_failed',
          message: error instanceof Error ? error.message : 'tool failed'
        },
        effectReport: { sideEffect: capability.sideEffect, completed: false }
      };
    }
  }
}

/** Scripted model client that records every request it receives. */
export class RecordingScriptedModel implements ModelClient {
  readonly id = 'harness-scripted';
  readonly requests: ModelGenerateRequest[] = [];

  constructor(private readonly responses: ModelResponse[]) {}

  async generate(request: ModelGenerateRequest): Promise<ModelResponse> {
    this.requests.push(request);
    const next = this.responses.shift();
    if (!next) throw new Error('scripted model exhausted');
    return next;
  }
}

/** Code-carrying instruction-plane failure, like the production adapter's. */
export class InstructionPlaneFailure extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

export class LifecycleFailure extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

export interface AuthorityState {
  accounts: Map<string, string>;
  accountFailure: boolean;
  resolvedViews: Map<string, ResolvedModelView>;
  resolveFailure: ModelAuthorityError | null;
  defaultIdentifier: string | null;
  skills: Map<string, SkillRevisionView>;
  /** Explicit instruction texts; the default text when absent (round-5). */
  skillTexts: Map<string, string>;
  /** Failure code the instruction plane throws; null = healthy bytes. */
  instructionFailure: string | null;
  /**
   * E01 round-7: every signal handed to getInstruction, in call order —
   * null for submission-time sealing, a live signal for dispatch-time
   * assembly (the chain under test).
   */
  instructionSignals: (AbortSignal | undefined)[];
  /** Park each dispatch-time instruction read until its signal aborts. */
  instructionPark: boolean;
  /** Service-subject statuses for the optional P25b services port. */
  serviceSubjects: Map<string, string>;
  servicesFailure: boolean;
  installations: PluginInstallationView[];
  packages: PluginPackageView[];
  release: InstalledReleaseView | null;
  releaseFailure: LifecycleFailure | null;
  /** Authority-level calls (default consultation + authorized resolutions). */
  modelLog: string[];
  /** generate() calls that reached a target's model client. */
  modelCalls: string[];
}

export interface AuthorityFixture {
  authority: ExecutionBindingAuthority;
  store: InMemoryRunStore;
  service: AgentRunService;
  state: AuthorityState;
  target: HarnessTarget;
  model: RecordingScriptedModel | null;
}

export function makeAuthority(
  options: {
    deps?: (state: AuthorityState, target: HarnessTarget) => Partial<ExecutionBindingAuthorityDeps>;
    release?: InstalledReleaseView | null;
    /** Scripted model responses; the target records what reaches the model. */
    responses?: ModelResponse[] | undefined;
    /** Wire the P25b services port reading state.serviceSubjects. */
    withServices?: boolean;
    /** Extra execution targets appended after the harness target. */
    extraTargets?: ExecutionTarget[] | undefined;
    now?: (() => Date) | undefined;
  } = {}
): AuthorityFixture {
  const state: AuthorityState = {
    accounts: new Map([[PRINCIPAL.subject.id, 'active']]),
    accountFailure: false,
    resolvedViews: new Map([
      [MODEL_A, VIEW_A],
      [MODEL_B, VIEW_B]
    ]),
    resolveFailure: null,
    defaultIdentifier: MODEL_A,
    skills: new Map(),
    skillTexts: new Map(),
    instructionFailure: null,
    instructionSignals: [],
    instructionPark: false,
    serviceSubjects: new Map(),
    servicesFailure: false,
    installations: [],
    packages: [],
    release: options.release === undefined ? null : options.release,
    releaseFailure: null,
    modelLog: [],
    modelCalls: []
  };
  const scriptedModel = options.responses ? new RecordingScriptedModel(options.responses) : null;
  const target = new HarnessTarget(scriptedModel, state.modelCalls);
  const account: AccountAuthority = {
    async userById(userId: string) {
      if (state.accountFailure) throw new Error('identity store unreachable');
      const status = state.accounts.get(userId);
      return status === undefined ? null : { status };
    }
  };
  const agents: AgentPinAuthority = {
    async resolveInstalledRelease() {
      if (state.releaseFailure) throw state.releaseFailure;
      if (!state.release) throw new Error('no installed release configured in the harness');
      return state.release;
    }
  };
  const model: ModelAuthority = {
    async resolveAuthorized(_principal, identifier: string) {
      state.modelLog.push(`resolve:${identifier}`);
      if (state.resolveFailure) throw state.resolveFailure;
      const view = state.resolvedViews.get(identifier);
      if (!view)
        throw new ModelAuthorityError(
          'model_unavailable',
          `model ${identifier} has no usable route`
        );
      return view;
    },
    async defaultIdentifier(principal) {
      state.modelLog.push(`default:${principal.userId}`);
      return state.defaultIdentifier;
    }
  };
  const skills: SkillAuthority = {
    async getRevision(_tenantId: string, revisionId: string) {
      const view = state.skills.get(revisionId);
      if (!view) throw new Error(`skill revision ${revisionId} not found`);
      return view;
    },
    async getInstruction(
      _tenantId: string,
      revisionId: string,
      context?: { signal?: AbortSignal }
    ): Promise<SkillInstructionView> {
      const view = state.skills.get(revisionId);
      if (!view)
        throw new InstructionPlaneFailure(
          'skill_bytes_missing',
          `skill revision ${revisionId} not found`
        );
      if (state.instructionFailure)
        throw new InstructionPlaneFailure(
          state.instructionFailure,
          `instruction plane failure: ${state.instructionFailure}`
        );
      const signal = context?.signal;
      state.instructionSignals.push(signal);
      // E01 round-7 harness: a controllable HANG in the instruction byte
      // source that honors the owner contract — it releases exactly when the
      // dispatch-time cancellation signal aborts, never before.
      if (state.instructionPark && signal) {
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', () => resolve(), { once: true });
        });
        throw new InstructionPlaneFailure(
          'skill_read_canceled',
          'instruction read canceled by run cancel'
        );
      }
      const text = state.skillTexts.get(revisionId) ?? DEFAULT_SKILL_TEXT;
      return {
        manifestDigest: view.manifestDigest ?? digest(12),
        // Honest digest of the bytes ACTUALLY returned — a tampered text
        // mismatches the pinned digest and the authority refuses.
        entryContentDigest: sha(text),
        schemaVersion: 'skill-manifest.tlaic.io/v1',
        text
      };
    }
  };
  const plugins: PluginAuthority = {
    async listInstallations() {
      return [...state.installations];
    },
    async listPackages() {
      return [...state.packages];
    }
  };
  // E01 round-9: the services port is scope-aware — `read` returns the
  // account's five-dim ceiling and `isCredentialActive` probes the sealed
  // credential reference. The stub implements BOTH the round-9 shape and the
  // legacy `serviceBySubject` so this suite runs against a dist built before
  // or after round-9 (the runtime authority calls whichever it knows). Test
  // accounts default to an UNRESTRICTED ceiling (empty arrays) and a live
  // credential; specific round-9 behavior lives in
  // tests/execution-machine-principal.test.ts against the source tree.
  const services = options.withServices
    ? {
        async serviceBySubject(subjectId: string) {
          if (state.servicesFailure) throw new Error('service registry unreachable');
          const status = state.serviceSubjects.get(subjectId);
          return status === undefined ? null : { status };
        },
        async read({ subjectId }: { readonly tenantId: string; readonly subjectId: string }) {
          if (state.servicesFailure) throw new Error('service registry unreachable');
          const status = state.serviceSubjects.get(subjectId);
          return status === undefined
            ? null
            : {
                status,
                scopes: [],
                endpointScope: [],
                modelScope: [],
                workspaceScope: [],
                ipAllowlist: []
              };
        },
        async isCredentialActive() {
          return !state.servicesFailure;
        }
      }
    : null;
  const base: ExecutionBindingAuthorityDeps = {
    account,
    agents,
    model,
    skills,
    plugins,
    services,
    targets: [
      {
        id: 'harness-target',
        kind: 'local-trusted',
        trusted: true,
        canExecute: (capabilityId) => target.canExecute(capabilityId),
        describeCapability: (capabilityId) => target.describeCapability(capabilityId),
        execute: (command) => target.execute(command)
      },
      ...(options.extraTargets ?? [])
    ],
    scope: SCOPE
  };
  const deps: ExecutionBindingAuthorityDeps = {
    ...base,
    ...(options.deps ? options.deps(state, target) : {})
  };
  const authority = new ExecutionBindingAuthority(deps);
  const store = new InMemoryRunStore();
  const service = new AgentRunService({
    store,
    approvalPolicy: runApproval(store),
    // The deps list is readonly; the service owns a mutable copy.
    targets: [...deps.targets],
    authority: 'harness',
    scope: SCOPE,
    workerId: 'w-harness',
    resolver: authority,
    revalidator: authority,
    // The authority is also the instruction provider (round-5): skill-pinned
    // bindings load verified content through instructionsFor at model-call
    // creation — the same object HTTP/WS/worker consumers resolve through.
    instructions: authority,
    ...(options.now ? { now: options.now } : {})
  });
  return { authority, store, service, state, target, model: scriptedModel };
}

export interface SubmitOptions {
  submission?: RunSubmit;
  principal?: ExecutionPrincipal | null;
  scope?: RunScope;
  agent?: AgentSubmissionReference | null;
  existing?: ExecutionBinding | null;
  /** Server-owned session input skill selections (SubmissionContext.skills). */
  skills?: readonly { skillId: string; revisionId: string; storeInstallationId?: string }[];
}

export async function submit(
  fixture: AuthorityFixture,
  options: SubmitOptions = {}
): Promise<SubmissionResolution> {
  return fixture.authority.resolveForSubmission({
    submission: options.submission ?? { idempotencyKey: 'harness-submit-0001', prompt: 'hello' },
    principal: options.principal === undefined ? PRINCIPAL : options.principal,
    scope: options.scope === undefined ? SCOPE : options.scope,
    agent: options.agent === undefined ? null : options.agent,
    existing: options.existing === undefined ? null : options.existing,
    ...(options.skills?.length ? { skills: options.skills } : {})
  });
}

export function refusalOf(outcome: SubmissionResolution): {
  reason: SubmissionRefusal;
  message: string;
} {
  if (outcome.ok) throw new Error('expected a refusal, got an acceptance');
  return { reason: outcome.reason, message: outcome.message };
}

export function bindingOf(outcome: SubmissionResolution): ExecutionBinding {
  if (!outcome.ok) throw new Error(`expected an acceptance, got ${outcome.reason}`);
  return outcome.binding;
}

/** A real DispatchClaim: submit through the service (authority as resolver),
 * then claim from the in-memory ledger. */
export async function claimRun(
  fixture: AuthorityFixture,
  options: {
    key?: string;
    principal?: ExecutionPrincipal;
    agent?: { agentId: string; installationId: string } | null;
  } = {}
): Promise<DispatchClaim> {
  const submitted = await fixture.service.submit(
    { idempotencyKey: options.key ?? 'harness-claim-0001', prompt: 'hello' },
    {
      principal: options.principal ?? PRINCIPAL,
      agent: options.agent === undefined ? null : options.agent
    }
  );
  if (submitted.outcome !== 'created')
    throw new Error(
      submitted.outcome === 'refused'
        ? `submission refused: ${submitted.reason} (${submitted.message})`
        : `unexpected submit outcome: ${submitted.outcome}`
    );
  const claim = await fixture.store.claimDispatch({
    workerId: 'w-harness',
    leaseTtlMs: 60_000,
    now: new Date(),
    selectTarget: () => ({ id: 'harness-target', kind: 'local-trusted' })
  });
  if (!claim) throw new Error('no dispatch claim');
  return claim;
}

export // ---------------------------------------------------------------------------
// Round-5 fixtures: the REAL production plugin target + release configurations
// ---------------------------------------------------------------------------

const AGENT = { agentId: AGENT_IDS.agentId, installationId: AGENT_IDS.installationId };

/** A first-party executor with three deliberately distinct operations. */
export function harnessPluginExecutor(
  runs: { operation: string; input: Record<string, unknown> }[],
  version = '0.0.1'
): PluginOperationExecutor {
  return {
    pluginKey: PLUGIN.packageKey,
    version,
    description: 'Harness first-party plugin executor',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', description: 'Query text' } }
    },
    operations: [
      {
        name: 'search.query',
        sideEffect: 'none',
        // Round-6: handlers receive the TRUSTED context (core-sealed
        // invocation, attempt, signal, installation pin) — the model's user
        // arguments arrive as context.input only.
        async handler(context: PluginOperationContext) {
          runs.push({ operation: 'search.query', input: context.input });
          return { results: [String(context.input['query'] ?? '')] };
        }
      },
      {
        name: 'extra.op',
        sideEffect: 'none',
        async handler(context: PluginOperationContext) {
          runs.push({ operation: 'extra.op', input: context.input });
          return { extra: true };
        }
      },
      {
        name: 'fs.write',
        sideEffect: 'external-unknown',
        async handler(context: PluginOperationContext) {
          runs.push({ operation: 'fs.write', input: context.input });
          return { wrote: true };
        }
      }
    ]
  };
}

export interface PluginFixture extends AuthorityFixture {
  readonly pluginRuns: { operation: string; input: Record<string, unknown> }[];
  readonly spec: ReleaseSpecView;
  /** Replace the CURRENT grant (post-acceptance narrowing/revocation). */
  reGrant(
    allowedOperations: string[],
    provider?: NonNullable<BoundPlugin['provider']>,
    resolutionDigest?: string
  ): void;
}

/** Agent release with one plugin binding; the executor is FIRST-PARTY real. */
export function pluginAuthorityFixture(options: {
  specOperations: string[];
  grantOperations: string[];
  responses?: ModelResponse[] | undefined;
  executorVersion?: string;
  /** Round-6: a custom first-party executor (e.g. trusted-context capture). */
  executor?: PluginOperationExecutor;
  pluginKey?: string;
  provider?: NonNullable<BoundPlugin['provider']>;
  resolutionDigest?: string;
  now?: (() => Date) | undefined;
}): PluginFixture {
  const pluginRuns: { operation: string; input: Record<string, unknown> }[] = [];
  const pluginTarget = createPluginTarget([
    options.executor ?? harnessPluginExecutor(pluginRuns, options.executorVersion)
  ]);
  const spec: ReleaseSpecView = {
    instructions: { system: '' },
    executionRequirements: PLATFORM_REQUIREMENTS,
    pluginBindings: [
      {
        id: PLUGIN.bindingId,
        pluginDependencyId: PLUGIN.dependencyId,
        operations: options.specOperations
      }
    ],
    dependencyRequirements: [
      { id: PLUGIN.dependencyId, kind: 'plugin', revisionDigest: PLUGIN.definitionDigest }
    ]
  };
  const configurationOf = (
    allowedOperations: string[],
    provider = options.provider,
    resolutionDigest = options.resolutionDigest
  ): ReleaseConfigurationView => ({
    models: [],
    skills: [],
    plugins: [
      {
        dependencyId: PLUGIN.dependencyId,
        pluginKey: options.pluginKey ?? PLUGIN.packageKey,
        definitionRevisionDigest: PLUGIN.definitionDigest,
        allowedOperations,
        ...(resolutionDigest !== undefined ? { resolutionDigest } : {}),
        ...(provider ? { provider } : {})
      }
    ]
  });
  const fixture = makeAuthority({
    release: releaseView({ spec, configuration: configurationOf(options.grantOperations) }),
    responses: options.responses,
    extraTargets: [pluginTarget],
    now: options.now
  });
  fixture.state.packages.push(pluginPackage());
  fixture.state.installations.push(pluginInstallation());
  return {
    ...fixture,
    pluginRuns,
    spec,
    reGrant(
      allowedOperations: string[],
      provider = options.provider,
      resolutionDigest = options.resolutionDigest
    ) {
      fixture.state.release = releaseView({
        spec,
        configuration: configurationOf(allowedOperations, provider, resolutionDigest)
      });
    }
  };
}

/** Agent release pinning one skill revision with VERIFIED instruction text. */
export function skillAuthorityFixture(options: {
  text: string;
  responses?: ModelResponse[] | undefined;
  now?: (() => Date) | undefined;
}): AuthorityFixture {
  const spec: ReleaseSpecView = {
    instructions: { system: '' },
    executionRequirements: PLATFORM_REQUIREMENTS,
    pluginBindings: [],
    dependencyRequirements: [
      { id: SKILL_IDS.dependencyId, kind: 'skill', revisionDigest: digest(41) }
    ]
  };
  const fixture = makeAuthority({
    release: releaseView({
      spec,
      configuration: {
        models: [],
        skills: [
          {
            dependencyId: SKILL_IDS.dependencyId,
            revisionId: SKILL_IDS.revisionId,
            revisionDigest: digest(41)
          }
        ],
        plugins: []
      }
    }),
    responses: options.responses,
    now: options.now
  });
  fixture.state.skills.set(
    SKILL_IDS.revisionId,
    skillView({ entryContentDigest: sha(options.text) })
  );
  fixture.state.skillTexts.set(SKILL_IDS.revisionId, options.text);
  return fixture;
}

/** Submit an agent run through the service and drive it to a terminal state. */
export async function driveAgentRun(
  fixture: AuthorityFixture,
  key: string,
  submission: RunSubmit = { idempotencyKey: key, prompt: 'hello' }
): Promise<{ runId: string; run: NonNullable<Awaited<ReturnType<InMemoryRunStore['getRun']>>> }> {
  const submitted = await fixture.service.submit(submission, {
    principal: PRINCIPAL,
    agent: AGENT
  });
  if (submitted.outcome !== 'created')
    throw new Error(
      submitted.outcome === 'refused'
        ? `submission refused: ${submitted.reason} (${submitted.message})`
        : `unexpected submit outcome: ${submitted.outcome}`
    );
  await fixture.service.dispatchAll();
  const run = await fixture.store.getRun(submitted.run.id);
  if (!run) throw new Error('run missing after dispatch');
  return { runId: submitted.run.id, run };
}

/** The `operation` enum a model-facing tool spec advertises. */
export function operationEnumOf(
  spec: { id: string; inputSchema?: Record<string, unknown> | undefined } | undefined
): string[] {
  if (!spec?.inputSchema) return [];
  const schema = spec.inputSchema as Record<string, unknown>;
  const properties = schema['properties'] as Record<string, unknown> | undefined;
  const operation = properties?.['operation'] as { enum?: unknown } | undefined;
  return Array.isArray(operation?.enum) ? (operation.enum as string[]) : [];
}

export const pluginToolCall = (operation: string): ModelResponse => ({
  content: null,
  toolCalls: [
    {
      id: `tc_${operation.replace(/[^a-z0-9]/gi, '')}`,
      name: `plugin.${PLUGIN.packageKey}`,
      arguments: JSON.stringify({ operation, query: 'harness' })
    }
  ]
});

/**
 * A full wire command for direct-execute probes of the plugin target. The
 * ledger-only fields (call identity, idempotency key, deadline, authorization,
 * target) are placeholders — the target reads attempt/lease/capability/input
 * and the sealed invocation, the same shape the dispatch loop issues.
 */
export const wireProbeCommand = (core: {
  attemptId: string;
  capabilityId: string;
  input: Record<string, unknown>;
  leaseGeneration?: number;
}): ExecutionCommand => ({
  callId: 'call_probe0000001',
  attemptId: core.attemptId,
  leaseGeneration: core.leaseGeneration ?? 1,
  capabilityId: core.capabilityId,
  capabilityVersion: '0.0.1',
  input: core.input,
  idempotencyKey: 'probe-0000000001',
  deadlineMs: 60_000,
  authorization: {
    tenantId: SCOPE.tenantId,
    workspaceId: SCOPE.workspaceId,
    subject: 'usr_probe00000001',
    grants: []
  },
  target: { id: 'plugin-target', kind: 'local-trusted' }
});
