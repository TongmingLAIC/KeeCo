import type { ExecutionCommand, ExecutionReceipt, SideEffect } from '@keeco/contracts';
import { toolUserArguments } from '../domain/toolInput.js';
import { PLUGIN_CAPABILITY_PREFIX, pluginCapabilityId } from './target.js';
import type { ExecutionRuntimeContext, ExecutionTarget, ToolCapability } from './target.js';
import {
  accountProofForPrincipal,
  PRINCIPAL_SOURCES,
  type BoundTool,
  type InvocationContext
} from './binding.js';
import type { BusinessOperationProof } from '../store/business-operations.js';
import { withModelInvocationOrigin } from './model-origin.js';

/**
 * E01 round-5/6 — the plugin execution接点, owned by the agent-runtime
 * execution domain so an independent worker imports the SAME target (API
 * assemblies only register executors). The plugin-platform domain owns
 * package/installation rows; this target maps an INSTALLED plugin's allowed
 * operations onto an executable capability surface so a sealed
 * `plugin.<key>` binding can actually run.
 *
 * Trust rule (unchanged from LocalTrustedTarget): only first-party,
 * allow-listed in-process executors may register here; the production
 * registry is assembled at the API edge and is honestly EMPTY until Office
 * (packages/office) registers. With an empty registry this target declares
 * nothing, so the binding authority refuses every `plugin.*` submission
 * (unknown_capability) — an honest gap, never a success stand-in.
 *
 * E01 round-6: handlers execute with the TRUSTED context the core sealed —
 * invocation (principal, binding digest, sealed tool fact with the
 * installation pin), the claim's attempt identity, and a cancellation
 * signal — none of which is recoverable from (or overridable by) the model's
 * JSON arguments.
 */

/** The trusted execution context a plugin operation handler receives. */
export interface PluginOperationContext {
  readonly businessOperation?: ExecutionRuntimeContext['businessOperation'];
  readonly notDispatched?: () => void;
  /** Core-sealed invocation: run/call/attempt ids, principal, binding digest. */
  readonly invocation: InvocationContext;
  /** The claim's attempt identity, re-verified against the invocation. */
  readonly attempt: { readonly attemptId: string; readonly leaseGeneration: number };
  /** Aborts when the run is canceled; provided by the dispatch loop. */
  readonly signal: AbortSignal | null;
  readonly operation: string;
  /** The model's user arguments verbatim (reserved runtime keys excluded). */
  readonly input: Record<string, unknown>;
  /**
   * The sealed plugin installation pin (from the binding's tool fact): the
   * actor/installation identity Office-grade handlers need for idempotency —
   * never taken from model arguments.
   */
  readonly installation: {
    readonly installationId: string;
    readonly installationControlVersion: number;
    readonly packageKey: string;
    readonly packageVersion: string;
    readonly packageDigest: string;
    readonly provider?: {
      readonly definitionRevisionDigest: string;
      readonly providerRevisionId: string;
      readonly providerRevisionDigest: string;
      readonly kind: 'platform' | 'package' | 'skill' | 'agent';
      readonly protocol: 'builtin' | 'http' | 'mcp' | 'agent';
      readonly sourceId: string;
      readonly sourceRevisionId: string;
      readonly sourceRevisionDigest: string;
      readonly interfaceSchemaDigest: string;
      readonly policyDigest: string;
    };
  } | null;
}

/**
 * E01 round-8 (R) — the neutral unknown-effect declaration. An executor that
 * dispatched an external effect but cannot observe its terminal state (an MCP
 * adapter maps a persistent `outcome.record.state === 'unknown'` here) returns
 * this INSTEAD of a plain record: `execute` settles the attempt with an
 * `external-unknown` receipt, so the call settles UNKNOWN and the run fails
 * `unknown_side_effect` instead of being retried. The unknown state is never
 * buried inside a succeeded receipt's JSON output.
 *
 * The brand is a module-private symbol: plain handler records (and anything a
 * model argument could carry) can never hold it, so the declaration cannot be
 * forged from JSON — unknown is always an EXPLICIT executor statement. This is
 * the neutral result contract only; the runtime never imports or knows about
 * MCP — first-party adapters map their own facts onto this branch.
 */
const pluginExternalUnknown: unique symbol = Symbol('plugin.external-unknown');

export interface PluginExternalUnknownResult {
  readonly [pluginExternalUnknown]: true;
  /** Why the terminal state is unobservable (carried on the receipt error). */
  readonly reason: string;
  /**
   * Evidence the executor did observe (e.g. the persistent outcome record).
   * Rides on the attempt receipt for audit only — never shown to the model
   * and never treated as a success output.
   */
  readonly detail: Record<string, unknown> | null;
}

/** Declare that an operation's external effect has no observable terminal state. */
export function externalEffectUnknown(
  reason: string,
  detail?: Record<string, unknown>
): PluginExternalUnknownResult {
  return { [pluginExternalUnknown]: true, reason, detail: detail ?? null };
}

function isExternalUnknownResult(value: unknown): value is PluginExternalUnknownResult {
  return typeof value === 'object' && value !== null && pluginExternalUnknown in value;
}

/** One allowed operation of an installed plugin, with its trusted handler. */
export interface PluginOperation {
  readonly name: string;
  readonly sideEffect: SideEffect;
  readonly businessOperationForTool?: (
    tool: BoundTool
  ) => import('@keeco/contracts').BusinessOperationDeclaration | undefined;
  readonly operationEvidence?: (value: unknown) => BusinessOperationProof | undefined;
  readonly activity?: import('@keeco/contracts').SessionActivityAction;
  handler(
    context: PluginOperationContext
  ): Promise<Record<string, unknown> | PluginExternalUnknownResult>;
}

/**
 * A first-party executor for one plugin key. `version` is the capability
 * version the target DECLARES — the binding authority seals exactly this as
 * capabilityVersion (round-5 rule: the admitted target declaration is the
 * version authority; the package pin keeps its own packageVersion).
 */
export interface PluginOperationExecutor {
  readonly pluginKey: string;
  readonly version: string;
  readonly wrappedArguments?: true;
  readonly description?: string;
  /**
   * Base JSON schema merged with the `operation` enum for the model. The
   * merged surface is closed (`additionalProperties: false`): identity and
   * execution facts arrive only through the trusted context, so the model
   * may send exactly the declared argument properties and nothing else.
   */
  readonly inputSchema?: Record<string, unknown>;
  readonly operations: readonly PluginOperation[];
}

/**
 * Synchronous bootstrap-owned lookup for executors whose capability appears
 * and disappears with a separately owned resource lifecycle. Resolving is a
 * projection only: the resolver may not activate packages or acquire IO.
 */
export interface PluginOperationExecutorResolver {
  resolve(pluginKey: string): PluginOperationExecutor | null;
}

/**
 * Live executor authority: one registry per composition root, consulted
 * at CALL time — never copied into a target at startup. Registrations carry a
 * monotonic epoch; bindings seal the epoch they were built against, and
 * dispatch resolves the PINNED instance so canExecute, describeCapability and
 * execute can never disagree about which version answers (I-03, I-07).
 * Withdrawing a registration retires it: pinned calls keep the retired
 * instance (old runs keep old implementations) until it is dropped —
 * explicitly, after its owner's bound work settles — never silently.
 */
export class LiveExecutorRegistry implements PluginOperationExecutorResolver {
  private readonly slots = new Map<
    string,
    {
      current: { executor: PluginOperationExecutor; epoch: number } | null;
      retired: { executor: PluginOperationExecutor; epoch: number }[];
    }
  >();
  private epochCounter = 0;

  /** The snapshot version callers seal into bindings. */
  get snapshotEpoch(): number {
    return this.epochCounter;
  }

  /**
   * Register the single live owner for a plugin key; returns the withdraw
   * handle. A second LIVE registration for the same key is an authority
   * ambiguity and refuses; registering after a withdrawal replaces the
   * retired slot cleanly.
   */
  register(executor: PluginOperationExecutor): () => void {
    const existing = this.slots.get(executor.pluginKey);
    if (existing?.current && existing.current.executor !== executor)
      throw new Error(
        `plugin executor ${executor.pluginKey} already registered at version ${existing.current.executor.version}; refusing a second live registration at ${executor.version}`
      );
    const epoch = ++this.epochCounter;
    if (existing) {
      existing.current = { executor, epoch };
    } else {
      this.slots.set(executor.pluginKey, { current: { executor, epoch }, retired: [] });
    }
    let withdrawn = false;
    return () => {
      if (withdrawn) return;
      withdrawn = true;
      const slot = this.slots.get(executor.pluginKey);
      if (!slot?.current || slot.current.executor !== executor) return;
      slot.retired.push(slot.current);
      slot.current = null;
    };
  }

  /** Current live executor for a key; null when withdrawn or never present. */
  resolve(pluginKey: string): PluginOperationExecutor | null {
    return this.slots.get(pluginKey)?.current?.executor ?? null;
  }

  /**
   * The instance a binding sealed at `sealedEpoch` executes against: the
   * registration whose epoch covers the seal — the current one when nothing
   * changed, the retired instance when its owner withdrew after the seal.
   * A dropped or never-known epoch is a binding mismatch, never a silent
   * fall-forward to the newest registration.
   */
  resolvePinned(pluginKey: string, sealedEpoch: number): PluginOperationExecutor | null {
    const slot = this.slots.get(pluginKey);
    if (!slot) return null;
    if (slot.current && slot.current.epoch <= sealedEpoch) return slot.current.executor;
    const retired = [...slot.retired]
      .filter((entry) => entry.epoch <= sealedEpoch)
      .sort((left, right) => right.epoch - left.epoch)[0];
    return retired ? retired.executor : null;
  }

  /** Drop a retired instance once nothing bound to its epoch remains. */
  drop(pluginKey: string, executor: PluginOperationExecutor): void {
    const slot = this.slots.get(pluginKey);
    if (!slot) return;
    slot.retired = slot.retired.filter((entry) => entry.executor !== executor);
  }

  /** Live registrations, for projections and diagnostics. */
  list(): readonly PluginOperationExecutor[] {
    const live: PluginOperationExecutor[] = [];
    for (const slot of this.slots.values()) {
      if (slot.current !== null) live.push(slot.current.executor);
    }
    return live;
  }
}

/**
 * Argument keys a plugin model payload may never set: each names a fact the
 * trusted context owns. Refused at admission (closed schema) AND here at the
 * execution bound, so a hand-forged or legacy ledger row cannot smuggle an
 * actor, tenant, installation or generation past a regressed gate.
 */
const TRUSTED_CONTEXT_KEYS = [
  'invocation',
  'actor',
  'principal',
  'accountAuthentication',
  'subject',
  'subjectId',
  'subjectKind',
  'tenant',
  'tenantId',
  'workspaceId',
  'installation',
  'installationId',
  'generation',
  'leaseGeneration',
  'attemptId',
  'runId',
  'callId',
  'bindingDigest'
] as const;

const SIDE_EFFECT_STRENGTH: Readonly<Record<SideEffect, number>> = {
  none: 0,
  idempotent: 1,
  'external-unknown': 2
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function strongestSideEffect(operations: readonly PluginOperation[]): SideEffect {
  let strongest: SideEffect = 'none';
  for (const operation of operations) {
    if (SIDE_EFFECT_STRENGTH[operation.sideEffect] > SIDE_EFFECT_STRENGTH[strongest])
      strongest = operation.sideEffect;
  }
  return strongest;
}

function mergedInputSchema(executor: PluginOperationExecutor): Record<string, unknown> {
  const base = executor.inputSchema ?? { type: 'object', properties: {} };
  const baseProperties = isRecord(base['properties']) ? base['properties'] : {};
  const baseRequired = Array.isArray(base['required'])
    ? base['required'].filter((value): value is string => typeof value === 'string')
    : [];
  const properties: Record<string, unknown> = {
    ...baseProperties,
    operation: {
      type: 'string',
      enum: executor.operations.map((operation) => operation.name),
      description: `Operation to perform; one of the plugin's allowed operations`
    }
  };
  const required = [...new Set([...baseRequired, 'operation'])];
  // Closed surface: the model supplies operation arguments only;
  // actor/tenant/installation/generation come from the trusted context.
  return { ...base, properties, required, additionalProperties: false };
}

function commandReceipt(
  command: ExecutionCommand,
  outcome: ExecutionReceipt['outcome'],
  extra: Partial<ExecutionReceipt> = {}
): ExecutionReceipt {
  return {
    attemptId: command.attemptId,
    leaseGeneration: command.leaseGeneration,
    outcome,
    ...extra
  };
}

function isAbortLike(signal: AbortSignal | null): boolean {
  return signal?.aborted === true;
}

/**
 * The plugin execution target: one instance holds every registered
 * first-party executor and answers `plugin.<pluginKey>` capabilities. The
 * sealed operations of a binding are the per-call upper bound; the executor's
 * own declared operations are the final bound inside execute().
 */
export class PluginExecutionTarget implements ExecutionTarget {
  readonly id: string;
  readonly kind = 'local-trusted' as const;
  readonly trusted = true;
  private readonly executors = new Map<string, PluginOperationExecutor>();
  private readonly registry: LiveExecutorRegistry | null;

  constructor(
    id = 'plugin-platform',
    private readonly resolvers: readonly PluginOperationExecutorResolver[] = [],
    registry?: LiveExecutorRegistry
  ) {
    this.id = id;
    this.registry = registry ?? null;
  }

  /**
   * The live registry this target resolves through, for binding authorities
   * that seal the epoch new bindings pin. Null when the target was
   * built without one.
   */
  get executorRegistry(): LiveExecutorRegistry | null {
    return this.registry;
  }

  private executorFor(pluginKey: string): PluginOperationExecutor | null {
    const candidates = [
      this.executors.get(pluginKey) ?? null,
      ...(this.registry ? [this.registry.resolve(pluginKey)] : []),
      ...this.resolvers.map((resolver) => resolver.resolve(pluginKey))
    ].filter((executor): executor is PluginOperationExecutor => executor !== null);
    // Two bootstrap owners answering the same key is an authority ambiguity,
    // not precedence. Refuse the capability until composition is corrected.
    if (candidates.length !== 1 || candidates[0]!.pluginKey !== pluginKey) return null;
    return candidates[0]!;
  }

  /** Register one trusted bootstrap owner for this key. */
  register(executor: PluginOperationExecutor): void {
    const known = this.executors.get(executor.pluginKey);
    if (known)
      throw new Error(
        `plugin executor ${executor.pluginKey} already registered at version ${known.version}; refusing a second registration at ${executor.version}`
      );
    this.executors.set(executor.pluginKey, executor);
  }

  canExecute(capabilityId: string): boolean {
    return (
      capabilityId.startsWith(PLUGIN_CAPABILITY_PREFIX) &&
      this.executorFor(capabilityId.slice(PLUGIN_CAPABILITY_PREFIX.length)) !== null
    );
  }

  describeCapability(capabilityId: string): ToolCapability | null {
    if (!capabilityId.startsWith(PLUGIN_CAPABILITY_PREFIX)) return null;
    const pluginKey = capabilityId.slice(PLUGIN_CAPABILITY_PREFIX.length);
    const executor = this.executorFor(pluginKey);
    if (!executor) return null;
    const operations = executor.operations.map((operation) => operation.name);
    const operationActivities = Object.fromEntries(
      executor.operations.flatMap(({ name, activity }) => (activity ? [[name, activity]] : []))
    );
    const sideEffect = strongestSideEffect(executor.operations);
    return {
      id: capabilityId,
      version: executor.version,
      sideEffect,
      ...(executor.wrappedArguments ? { wrappedArguments: true } : {}),
      businessOperationForTool: (tool, operation) => {
        const pinned =
          tool.executorEpoch === undefined
            ? executor
            : this.registry?.resolvePinned(pluginKey, tool.executorEpoch);
        return pinned?.operations
          .find((entry) => entry.name === operation)
          ?.businessOperationForTool?.(tool);
      },
      ...(Object.keys(operationActivities).length ? { operationActivities } : {}),
      sideEffectForInput(input) {
        const operation = input['operation'];
        return typeof operation === 'string'
          ? (executor.operations.find((entry) => entry.name === operation)?.sideEffect ??
              sideEffect)
          : sideEffect;
      },
      ...(executor.description ? { description: executor.description } : {}),
      inputSchema: mergedInputSchema(executor),
      async run(input) {
        // Metadata-guard only: the real execution path is execute(), which
        // builds the trusted context. A direct run() may never execute a
        // handler without the core-sealed invocation.
        const operation = input['operation'];
        if (typeof operation !== 'string' || !operations.includes(operation))
          throw new Error(
            `plugin_operation_revoked: operation ${String(operation)} is not executable on ${capabilityId}`
          );
        throw new Error(
          'plugin_operation_context_required: plugin operations execute only through PluginExecutionTarget.execute with the core-sealed invocation context'
        );
      }
    };
  }

  async execute(
    command: ExecutionCommand,
    runtime?: ExecutionRuntimeContext
  ): Promise<ExecutionReceipt> {
    const refused = (outcome: 'failed' | 'canceled', extra: Partial<ExecutionReceipt>) => {
      runtime?.notDispatched?.();
      return commandReceipt(command, outcome, extra);
    };
    if (!command.capabilityId.startsWith(PLUGIN_CAPABILITY_PREFIX))
      return refused('failed', {
        error: {
          code: 'capability_not_executable',
          message: `Capability ${command.capabilityId} is not a plugin capability on ${this.id}`
        }
      });
    const pluginKey = command.capabilityId.slice(PLUGIN_CAPABILITY_PREFIX.length);
    let executor = this.executorFor(pluginKey);
    if (!executor)
      return refused('failed', {
        error: {
          code: 'capability_not_executable',
          message: `No registered executor for ${command.capabilityId}; first-party plugin executors register here explicitly`
        }
      });

    // --- Trusted context: the invocation the SERVICE derived
    // from the claimed ledger facts and overlaid onto the input. It is a
    // reserved key, so model arguments can never populate it; a missing or
    // inconsistent one is a refused call, never a degraded one.
    const invocation = command.input['invocation'];
    if (!isRecord(invocation) || typeof invocation['attemptId'] !== 'string')
      return refused('failed', {
        error: {
          code: 'invocation_missing',
          message: `${command.capabilityId} executes only with the core-sealed invocation context; call refused`
        }
      });
    if (
      invocation['attemptId'] !== command.attemptId ||
      invocation['generation'] !== command.leaseGeneration ||
      invocation['runId'] == null
    )
      return refused('failed', {
        error: {
          code: 'invocation_mismatch',
          message: `the invocation context does not match the claimed attempt ${command.attemptId} (generation ${command.leaseGeneration}); call refused`
        }
      });
    // B03 pinned dispatch: a binding sealed against a specific executor
    // epoch executes THAT instance — the current registration only when
    // nothing changed since the seal, the retired instance when its owner
    // withdrew after sealing. A dropped epoch is a mismatch, never a silent
    // fall-forward to a newer registration.
    const sealedEpoch = invocation['executorEpoch'];
    if (typeof sealedEpoch === 'number') {
      if (!this.registry || !Number.isInteger(sealedEpoch) || sealedEpoch < 0)
        return refused('failed', {
          error: {
            code: 'invocation_mismatch',
            message: `the sealed executor epoch cannot be resolved on ${this.id}; call refused`
          }
        });
      const pinned = this.registry.resolvePinned(pluginKey, sealedEpoch);
      if (!pinned)
        return refused('failed', {
          error: {
            code: 'binding_version_revoked',
            message: `the executor epoch sealed for ${command.capabilityId} is no longer retained; call refused`
          }
        });
      executor = pinned;
    }
    const sealedTool = invocation['tool'];
    const sealedOperations =
      isRecord(sealedTool) && Array.isArray(sealedTool['operations'])
        ? sealedTool['operations'].filter((value): value is string => typeof value === 'string')
        : null;
    if (
      !isRecord(sealedTool) ||
      sealedTool['capability'] !== command.capabilityId ||
      !sealedOperations
    )
      return refused('failed', {
        error: {
          code: 'invocation_mismatch',
          message: `the sealed tool fact for ${command.capabilityId} is missing from the invocation context; plugin operations execute only under their sealed binding`
        }
      });
    const installation = sealedTool['plugin'];
    const provider = isRecord(installation) ? installation['provider'] : null;
    const providerKinds = ['platform', 'package', 'skill', 'agent'] as const;
    const providerProtocols = ['builtin', 'http', 'mcp', 'agent'] as const;
    const providerOk =
      provider === undefined ||
      (isRecord(provider) &&
        typeof provider['definitionRevisionDigest'] === 'string' &&
        typeof provider['providerRevisionId'] === 'string' &&
        typeof provider['providerRevisionDigest'] === 'string' &&
        providerKinds.some((kind) => kind === provider['kind']) &&
        providerProtocols.some((protocol) => protocol === provider['protocol']) &&
        typeof provider['sourceId'] === 'string' &&
        typeof provider['sourceRevisionId'] === 'string' &&
        typeof provider['sourceRevisionDigest'] === 'string' &&
        typeof provider['interfaceSchemaDigest'] === 'string' &&
        typeof provider['policyDigest'] === 'string');
    const installationOk =
      isRecord(installation) &&
      typeof installation['installationId'] === 'string' &&
      typeof installation['installationControlVersion'] === 'number' &&
      typeof installation['packageVersion'] === 'string' &&
      typeof installation['packageDigest'] === 'string' &&
      typeof sealedTool['capabilityVersion'] === 'string' &&
      providerOk &&
      (provider === undefined || !isRecord(provider)
        ? installation['packageKey'] === pluginKey ||
          pluginKey === `native-${installation['installationId']}`
        : provider['kind'] === 'package'
          ? provider['sourceId'] === installation['installationId']
          : installation['packageKey'] === pluginKey);
    if (!installationOk)
      return refused('failed', {
        error: {
          code: 'invocation_mismatch',
          message: `the sealed installation pin does not bind ${command.capabilityId} (package ${pluginKey}); call refused`
        }
      });

    const userArgs = toolUserArguments(command.input);
    const trustedKeyHit = TRUSTED_CONTEXT_KEYS.filter(
      (key) => key !== 'invocation' && key in userArgs
    );
    if (trustedKeyHit.length > 0)
      return refused('failed', {
        error: {
          code: 'reserved_tool_argument',
          message: `plugin arguments may not set trusted-context key(s): ${trustedKeyHit.join(', ')}; actor/tenant/installation/generation come from the sealed invocation only`
        }
      });

    const operation = userArgs['operation'];
    if (typeof operation !== 'string')
      return refused('failed', {
        error: {
          code: 'plugin_operation_revoked',
          message: `${command.capabilityId} requires an 'operation' argument; call refused`
        }
      });
    const declared = executor.operations.find((entry) => entry.name === operation);
    if (!declared)
      return refused('failed', {
        error: {
          code: 'plugin_operation_revoked',
          message: `operation ${operation} is not executable on ${command.capabilityId}; allowed: ${executor.operations.map((entry) => entry.name).join(', ')}`
        }
      });
    if (!sealedOperations.includes(operation))
      return refused('failed', {
        error: {
          code: 'plugin_operation_revoked',
          message: `operation ${operation} is not within the sealed operations of ${command.capabilityId}; call refused`
        }
      });

    const signal = runtime?.signal ?? null;
    if (signal?.aborted)
      return refused('canceled', {
        effectReport: { sideEffect: declared.sideEffect, completed: false }
      });
    // The remaining trusted fields are validated, not asserted: the service
    // writes all of them on every dispatch, so anything ill-typed here is
    // corruption and refuses the call instead of reaching a handler.
    const invocationPrincipal = invocation['principal'];
    const stringOf = (value: unknown): string | null => (typeof value === 'string' ? value : null);
    const pTenantId = isRecord(invocationPrincipal)
      ? stringOf(invocationPrincipal['tenantId'])
      : null;
    const pWorkspaceId = isRecord(invocationPrincipal)
      ? stringOf(invocationPrincipal['workspaceId'])
      : null;
    const pSubjectId = isRecord(invocationPrincipal)
      ? stringOf(invocationPrincipal['subjectId'])
      : null;
    const pKind = isRecord(invocationPrincipal) ? invocationPrincipal['subjectKind'] : null;
    const principalOk =
      pTenantId !== null &&
      pWorkspaceId !== null &&
      pSubjectId !== null &&
      (pKind === 'user' || pKind === 'service');
    const sourceRaw = isRecord(invocationPrincipal) ? invocationPrincipal['source'] : null;
    const source = PRINCIPAL_SOURCES.find((item) => item === sourceRaw);
    const runId = stringOf(invocation['runId']);
    const callId = stringOf(invocation['callId']);
    const bindingDigest = stringOf(invocation['bindingDigest']);
    if (!principalOk || source === undefined || !runId || !callId || bindingDigest === null)
      return refused('failed', {
        error: {
          code: 'invocation_missing',
          message: `the invocation context of ${command.capabilityId} is missing recognizable trusted fields (principal/run/call/binding); call refused`
        }
      });
    let accountAuthentication: InvocationContext['principal']['accountAuthentication'];
    try {
      accountAuthentication = accountProofForPrincipal(
        isRecord(invocationPrincipal) ? invocationPrincipal['accountAuthentication'] : undefined,
        pKind,
        source
      );
    } catch {
      return refused('failed', {
        error: {
          code: 'invocation_mismatch',
          message: 'the account proof does not match the sealed principal'
        }
      });
    }
    const invocationContext: InvocationContext = {
      ...(typeof invocation['sessionId'] === 'string'
        ? { sessionId: invocation['sessionId'] }
        : {}),
      runId,
      callId,
      attemptId: command.attemptId,
      generation: command.leaseGeneration,
      bindingDigest,
      principal: {
        ...(accountAuthentication ? { accountAuthentication } : {}),
        tenantId: pTenantId,
        workspaceId: pWorkspaceId,
        subjectId: pSubjectId,
        subjectKind: pKind === 'user' ? 'user' : 'service',
        source: source
      },
      modelIdentifier: stringOf(invocation['modelIdentifier']),
      modelCatalogId: stringOf(invocation['modelCatalogId']),
      modelSemanticDigest: stringOf(invocation['modelSemanticDigest']),
      ...(isRecord(invocation['modelRouting']) &&
      invocation['modelRouting']['version'] === 1 &&
      typeof invocation['modelRouting']['protocol'] === 'string'
        ? {
            modelRouting: { version: 1 as const, protocol: invocation['modelRouting']['protocol'] }
          }
        : {}),
      // E01 final-wire parity: the sealed parameter profile digest rides with
      // the model identity. Without it a governed in-tool llm call against a
      // parameter-profiled model fails the dispatch drift guard (catalog
      // digest vs undefined) and refuses with zero requests — a refusal the
      // stream surfaces as a terminal failure chunk, invisible to consumers
      // that only accumulate text blocks.
      ...(typeof invocation['modelParameterProfileDigest'] === 'string'
        ? { modelParameterProfileDigest: invocation['modelParameterProfileDigest'] }
        : {}),
      agentReleaseId: stringOf(invocation['agentReleaseId']),
      tool: {
        capability: command.capabilityId,
        capabilityVersion: stringOf(sealedTool['capabilityVersion']) ?? '',
        plugin: {
          installationId: stringOf(installation['installationId']) ?? '',
          installationControlVersion:
            typeof installation['installationControlVersion'] === 'number'
              ? installation['installationControlVersion']
              : 0,
          packageKey: stringOf(installation['packageKey']) ?? '',
          packageVersion: stringOf(installation['packageVersion']) ?? '',
          packageDigest: stringOf(installation['packageDigest']) ?? '',
          ...(isRecord(provider)
            ? {
                provider: {
                  definitionRevisionDigest: stringOf(provider['definitionRevisionDigest']) ?? '',
                  providerRevisionId: stringOf(provider['providerRevisionId']) ?? '',
                  providerRevisionDigest: stringOf(provider['providerRevisionDigest']) ?? '',
                  kind: provider['kind'] as 'platform' | 'package' | 'skill' | 'agent',
                  protocol: provider['protocol'] as 'builtin' | 'http' | 'mcp' | 'agent',
                  sourceId: stringOf(provider['sourceId']) ?? '',
                  sourceRevisionId: stringOf(provider['sourceRevisionId']) ?? '',
                  sourceRevisionDigest: stringOf(provider['sourceRevisionDigest']) ?? '',
                  interfaceSchemaDigest: stringOf(provider['interfaceSchemaDigest']) ?? '',
                  policyDigest: stringOf(provider['policyDigest']) ?? ''
                }
              }
            : {})
        },
        operations: sealedOperations,
        ...(typeof sealedTool['publicationId'] === 'string'
          ? { publicationId: sealedTool['publicationId'] }
          : {}),
        ...(typeof sealedTool['schemaDigest'] === 'string'
          ? { schemaDigest: sealedTool['schemaDigest'] }
          : {}),
        ...(typeof sealedTool['executorEpoch'] === 'number'
          ? { executorEpoch: sealedTool['executorEpoch'] }
          : {})
      }
    };
    const context: PluginOperationContext = {
      invocation: invocationContext,
      attempt: { attemptId: command.attemptId, leaseGeneration: command.leaseGeneration },
      signal,
      operation,
      input: userArgs,
      ...(runtime?.businessOperation ? { businessOperation: runtime.businessOperation } : {}),
      ...(runtime?.notDispatched ? { notDispatched: runtime.notDispatched } : {}),
      installation: invocationContext.tool?.plugin ?? null
    };
    const checking =
      invocationContext.tool && declared.businessOperationForTool?.(invocationContext.tool)?.check;
    const sideEffect = checking ? 'none' : declared.sideEffect;
    try {
      const output = await withModelInvocationOrigin(invocationContext, () =>
        declared.handler(context)
      );
      // R result discrimination (round-8): an explicit unknown-effect
      // declaration settles the attempt as external-unknown — call UNKNOWN,
      // run `unknown_side_effect`, no re-dispatch — never a succeeded receipt
      // with the unknown state buried in its JSON output. Honored before any
      // other classification: the executor OWNS the truth about its external
      // effect, including when the run was canceled meanwhile.
      if (isExternalUnknownResult(output)) {
        return commandReceipt(command, 'external-unknown', {
          error: { code: 'external_unknown', message: output.reason },
          // Observed evidence rides along for audit; the receipt's outcome —
          // not this output — settles the call, and a failing run's transcript
          // never folds it back to the model.
          ...(output.detail ? { output: output.detail } : {})
          // No effectReport on purpose: the executor has NO completion claim.
          // `completed: false` would fabricate "nothing happened" and `true`
          // would fabricate success — an absent report is the honest statement.
        });
      }
      if (checking && runtime?.operationEvidence && declared.operationEvidence) {
        const evidence = declared.operationEvidence(output);
        if (evidence) runtime.operationEvidence(evidence);
      }
      return commandReceipt(command, 'succeeded', {
        output,
        effectReport: { sideEffect, completed: true }
      });
    } catch (error) {
      if (isAbortLike(signal))
        return commandReceipt(command, 'canceled', {
          error: {
            code: 'plugin_operation_canceled',
            message: 'the run was canceled while the plugin operation was in flight'
          },
          effectReport: { sideEffect, completed: false }
        });
      return commandReceipt(command, 'failed', {
        error: {
          code: error instanceof Error ? error.message.slice(0, 60) : 'plugin_failed',
          message: error instanceof Error ? error.message : 'plugin operation failed'
        },
        effectReport: { sideEffect, completed: false }
      });
    }
  }
}

/** Assembly helper: a target pre-loaded with trusted first-party executors. */
export function createPluginTarget(
  executors: readonly PluginOperationExecutor[],
  id = 'plugin-platform',
  resolvers: readonly PluginOperationExecutorResolver[] = [],
  registry?: LiveExecutorRegistry
): PluginExecutionTarget {
  const target = new PluginExecutionTarget(id, resolvers, registry);
  for (const executor of executors) target.register(executor);
  return target;
}

export { pluginCapabilityId };
