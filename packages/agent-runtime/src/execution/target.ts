import type { AssetLocalization } from '@keeco/contracts';
import type { ExecutionCommand, ExecutionReceipt, SideEffect } from '@keeco/contracts';
import {
  validateModelDispatch,
  type ModelClient,
  type ModelStreamDelta,
  type ModelToolSpec,
  type ModelGenerateRequest
} from './model.js';
import { isProviderHttpError } from './providers.js';
import type { BoundTool, InvocationContext, TargetRequirements } from './binding.js';
import type { BusinessOperationProof } from '../store/business-operations.js';

/**
 * A capability an execution target can run. Capabilities are registered by
 * trusted first-party bootstrap code only; ecosystem imports can never reach
 * this registry — untrusted execution needs the separate isolated host that
 * does not exist yet, and this target refuses it explicitly.
 */
export interface ToolCapability {
  /** Declared display facts, independent of the callable identifier. */
  readonly display?: AssetLocalization & {
    readonly provider: import('@keeco/contracts').AssetText;
    readonly operation: import('@keeco/contracts').AssetText;
  };
  /** Short name for a person, where the owner declares no display facts. */
  readonly title?: string;
  /** The activity its owner declares for this tool; recorded on each call. */
  readonly activity?: import('@keeco/contracts').SessionActivity['action'];
  /** Activity by operation when one capability dispatches multiple operations. */
  readonly operationActivities?: Readonly<
    Record<string, import('@keeco/contracts').SessionActivityAction>
  >;
  readonly id: string;
  readonly version: string;
  /** The owner enforces the document references sealed on this Session input. */
  readonly sessionDocumentReferences?: true;
  readonly sessionRole?: import('@keeco/contracts').SessionToolRole;
  /** Conservative bound used when an input cannot be classified. */
  readonly sideEffect: SideEffect;
  readonly businessOperation?: import('@keeco/contracts').BusinessOperationDeclaration;
  readonly businessOperationForTool?: (
    tool: BoundTool,
    operation: string
  ) => import('@keeco/contracts').BusinessOperationDeclaration | undefined;
  readonly wrappedArguments?: true;
  readonly parallelRead?: true;
  /** A parallel read that may also start while the model is still responding. */
  readonly streamingRead?: true;
  readonly isIsolatedRead?: (args: unknown) => boolean;
  /** Trusted, deterministic classification of one parsed call's actual operation. */
  readonly sideEffectForInput?: (input: Readonly<Record<string, unknown>>) => SideEffect;
  /** Optional metadata offered to the model so it can call the tool correctly. */
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
  /** Canonical arguments after preparation. Only the host checks these against read-back. */
  readonly preparedSchema?: Record<string, unknown>;
  /** Structure every result must have, enforced after the call and never sent to the model. */
  readonly outputSchema?: Record<string, unknown>;
  /** Argument path to result path: what must match once the result reports a read-back. */
  readonly verify?: Readonly<Record<string, string>>;
  /** Whether that comparison proves all of this exact call. */
  readonly settles?: (args: unknown, value: unknown) => boolean;
  /** The target resolves the exact arguments of each call through `prepareTool` before approval. */
  readonly prepares?: true;
  /** Trusted host execution budget; never accepted from model arguments. */
  readonly executionTimeoutMs?: number;
  run(input: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export function capabilitySideEffect(
  capability: ToolCapability,
  input: Readonly<Record<string, unknown>>
): SideEffect {
  return capability.sideEffectForInput?.(input) ?? capability.sideEffect;
}

export type WorkflowIntentDecision = { provider: 'jev' | 'other' } & (
  | { selected: string }
  | { fallback: 'uncertain' | 'cooldown' | 'invalid' | 'timeout' | 'unavailable' }
);

/**
 * In-process dispatch runtime facts: attached by the service at
 * dispatch time, never serialized into the ledger command. `signal` aborts
 * when the run is canceled, so long-running executors (model calls, plugin
 * operations) can stop consuming instead of running to completion orphaned.
 */
export interface ExecutionRuntimeContext {
  readonly businessOperation?: { readonly operationId: string; readonly inputDigest: string };
  readonly notDispatched?: () => void;
  readonly operationEvidence?: (proof: BusinessOperationProof) => void;
  /** Host-only, binding-scoped discovery metadata. Never taken from tool arguments. */
  readonly toolCatalog?: readonly ModelToolSpec[];
  beforeModelDispatch?: ModelGenerateRequest['beforeDispatch'];
  readonly decideIntent?: (
    validate: (signal: AbortSignal) => Promise<void>
  ) => Promise<WorkflowIntentDecision | undefined>;
  readonly signal?: AbortSignal;
  /**
   * Live model text for Session previews or the legacy collaboration transport.
   * Adapters call it synchronously per chunk.
   */
  onModelDelta?: (delta: ModelStreamDelta) => void;
  /** Flush chunks still buffered when the model call settles. */
  flushModelDeltas?: () => Promise<void>;
}

export interface ExecutionTarget {
  readonly id: string;
  readonly kind: 'local-trusted' | 'sandbox' | 'remote-device';
  readonly trusted: boolean;
  canExecute(capabilityId: string): boolean;
  /** Plugin-owned inventory exposed to host discovery. */
  discoverCapabilities?(): readonly ToolCapability[];
  /** Capability metadata lookup used for side-effect classification; null when unknown. */
  describeCapability(capabilityId: string): ToolCapability | null;
  execute(command: ExecutionCommand, runtime?: ExecutionRuntimeContext): Promise<ExecutionReceipt>;
}

export type PriorOperationState = 'applied' | 'blocked' | 'confirmation-required';

export function priorOperationReceipt(
  command: ExecutionCommand,
  state: PriorOperationState
): ExecutionReceipt {
  const base = { attemptId: command.attemptId, leaseGeneration: command.leaseGeneration };
  if (state === 'confirmation-required')
    return {
      ...base,
      outcome: 'failed',
      error: {
        code: 'business_operation_confirmation_required',
        message:
          '此对象已有生效记录。本次操作或内容有变化，尚未发送。请在原生会话中明确确认新操作。'
      }
    };
  return state === 'applied'
    ? {
        ...base,
        outcome: 'succeeded',
        output: { alreadyApplied: true, message: '此前的操作已生效，本次未重复发送。' }
      }
    : {
        ...base,
        outcome: 'failed',
        error: {
          code: 'prior_effect_unconfirmed',
          message: '此前的操作结果尚未确认，本次未重复发送。请先核对原操作的结果。'
        }
      };
}

export const MODEL_CAPABILITY_ID = 'model.generate';

/**
 * T4: the single built-in capability an agent's bound workflow is admitted
 * under (§6.3 "Agent 可调用的具名任务"). One id shared by the binding
 * authority (sealing the workflow pin), the workflow sub-task target
 * (dispatch) and the admission gate — exactly one workflow.task tool may
 * appear in a binding, carrying the sealed production revision pin.
 */
export const WORKFLOW_TASK_CAPABILITY_ID = 'workflow.task';

/**
 * E01 round-5: the capability namespace a plugin's execution surface is
 * admitted under. One naming rule shared by the binding authority (sealing),
 * the admission gate (per-call operation bound) and any production target
 * that executes plugin operations — a capability id in this namespace always
 * means "an installed plugin package", never a built-in.
 */
export const PLUGIN_CAPABILITY_PREFIX = 'plugin.';

/** Capability id a plugin's execution surface is admitted under. */
export const pluginCapabilityId = (pluginKey: string): string =>
  `${PLUGIN_CAPABILITY_PREFIX}${pluginKey}`;

/**
 * E01 target-admissibility predicate, exported so every consumer applies ONE
 * rule. deploymentTarget 'sandbox' demands a sandbox-kind target (matching the
 * named provider when the binding pins one); 'platform' the in-process trusted
 * target; 'external' nothing this process can offer. A null requirements
 * object OR a null deploymentTarget (free runs / unpinned) admits anything
 * that can execute — bindings always store an object, so the unconstrained
 * case arrives as all-null fields, never as a missing object.
 */
export function targetSatisfiesRequirements(
  target: ExecutionTarget,
  requirements: TargetRequirements | null
): boolean {
  if (requirements === null) return true;
  switch (requirements.deploymentTarget) {
    case null:
      // Unpinned deployment (free runs): any executable target is admissible.
      return true;
    case 'sandbox': {
      if (target.kind !== 'sandbox') return false;
      const provider = requirements.sandboxProvider ?? '';
      return provider === '' || target.id === provider;
    }
    case 'platform':
      return target.kind === 'local-trusted';
    default:
      // 'external': no in-process target may claim it.
      return false;
  }
}

/**
 * The ONE admissible-target selection: the first target that can
 * execute the capability, satisfies the binding's target requirements, and —
 * for tool capabilities — DECLARES it. Used by intent-time metadata, claim-time
 * selection and (via the app's resolver) submission-time capability facts, so
 * version/schema/side-effect semantics can never come from a different
 * same-named declaration on another target.
 */
export function admissibleCapabilityTarget(
  targets: readonly ExecutionTarget[],
  capabilityId: string,
  requirements: TargetRequirements | null
): { target: ExecutionTarget; capability: ToolCapability | null } | null {
  const needsDeclaration = capabilityId !== MODEL_CAPABILITY_ID;
  for (const target of targets) {
    if (!target.canExecute(capabilityId)) continue;
    if (!targetSatisfiesRequirements(target, requirements)) continue;
    const capability = target.describeCapability(capabilityId);
    if (needsDeclaration && !capability) continue;
    return { target, capability };
  }
  return null;
}

function receipt(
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

/**
 * The local trusted target executes first-party capabilities in this process
 * (including model calls through the injected ModelClient). It is NOT a
 * security boundary: it must only ever hold trusted code. Untrusted plugin
 * execution stays refused until the isolated host exists.
 *
 * R10.5 authority record — consolidation is NOT retirement. Construction is
 * consolidated to `assembleExecutionTargets` (execution-plane bootstrap), but
 * this target remains a LIVE execution authority with exactly this scope:
 *
 * - UNIQUE AUTHORITY: the in-process first-party surface for the LEGACY
 *   ledger dispatch loop — `model.generate` routing plus the builtin test
 *   capabilities. The bridge loop's model calls run through the DSH
 *   generation's own adapters (GovernedLlmAdapter), never through this
 *   target; a published target can never shadow the governed model path
 *   (validated at assembly).
 * - ALLOWED RUN CATEGORIES (post-R09): runs carrying the EXPLICIT legacy
 *   composition marker (`composition.publicationId === null` — R09.4) and
 *   database-less dev/--once runs where every run is legacy. The legacy
 *   loop's `canServeRun` guard excludes bridged runs and sealed-unrouted
 *   runs, so no run with a sealed publication executes here.
 * - BOUNDARIES: trusted code only (never a tenant boundary); model
 *   invocations execute as the run principal from the service-written
 *   invocation context, never as the worker identity; its retirement
 *   condition is the legacy loop's own retirement, not the factory merge.
 */
export class LocalTrustedTarget implements ExecutionTarget {
  readonly id: string;
  readonly kind = 'local-trusted' as const;
  readonly trusted = true;
  private readonly capabilities = new Map<string, ToolCapability>();
  private readonly model: ModelClient;

  constructor(model: ModelClient, capabilities: ToolCapability[], id = 'local-trusted') {
    this.id = id;
    this.model = model;
    for (const capability of capabilities) this.capabilities.set(capability.id, capability);
  }

  canExecute(capabilityId: string): boolean {
    return capabilityId === MODEL_CAPABILITY_ID || this.capabilities.has(capabilityId);
  }

  describeCapability(capabilityId: string): ToolCapability | null {
    return this.capabilities.get(capabilityId) ?? null;
  }

  async execute(
    command: ExecutionCommand,
    runtime?: ExecutionRuntimeContext
  ): Promise<ExecutionReceipt> {
    if (command.capabilityId === MODEL_CAPABILITY_ID) {
      // The invocation context on the call intent is service-written trusted
      // material: the model client must authorize and meter as the run
      // principal from it, never as the worker identity.
      const invocation = command.input['invocation'] as InvocationContext | undefined;
      // Verified skill instructions: server-assembled on the
      // call intent from the sealed binding's pins, passed through verbatim.
      const instructions = command.input['instructions'] as readonly string[] | undefined;
      const receivedText: string[] = [];
      const receivedReasoning: string[] = [];
      const receivedSummary: string[] = [];
      let toolStarted = false;
      const onDelta = runtime?.onModelDelta
        ? (delta: ModelStreamDelta) => {
            if (delta.reset) {
              receivedText.length = 0;
              receivedReasoning.length = 0;
              receivedSummary.length = 0;
              toolStarted = false;
            }
            if (delta.toolCall || delta.toolCallComplete) toolStarted = true;
            if (delta.text) receivedText.push(delta.text);
            if (delta.reasoning) receivedReasoning.push(delta.reasoning);
            if (delta.reasoningSummary) receivedSummary.push(delta.reasoningSummary);
            runtime.onModelDelta!(delta);
          }
        : undefined;
      let intent: WorkflowIntentDecision | undefined;
      const generate = async (
        stream: boolean,
        decideIntent?: ExecutionRuntimeContext['decideIntent']
      ) => {
        const request: ModelGenerateRequest = {
          ...(command.input.acceptTruncatedOutput === true ? { acceptTruncatedOutput: true } : {}),
          ...(typeof command.input.previousOutputTokens === 'number'
            ? { previousOutputTokens: command.input.previousOutputTokens }
            : {}),
          transcript: (command.input.transcript as never[]) ?? [],
          tools: (command.input.tools as ModelToolSpec[]) ?? [],
          ...((
            command.input.context as
              { pack?: import('../context-pack.js').ContextPackManifest } | undefined
          )?.pack
            ? {
                contextPack: (
                  command.input.context as {
                    pack: import('../context-pack.js').ContextPackManifest;
                  }
                ).pack
              }
            : {}),
          ...(runtime?.beforeModelDispatch ? { beforeDispatch: runtime.beforeModelDispatch } : {}),
          ...(invocation ? { invocation } : {}),
          ...(instructions && instructions.length > 0 ? { instructions } : {}),
          // Cancellation: providers already combine this with
          // their timeout signals, so a canceled run stops the wire request.
          ...(runtime?.signal ? { signal: runtime.signal } : {}),
          ...(stream && onDelta ? { stream: true, onDelta } : {})
        };
        await validateModelDispatch(request);
        if (decideIntent) {
          intent = await decideIntent((signal) => validateModelDispatch(request, signal));
          await validateModelDispatch(request);
          if (intent && 'selected' in intent) return { intent };
        }
        return { response: await this.model.generate(request) };
      };
      try {
        let result;
        try {
          result = await generate(Boolean(onDelta), runtime?.decideIntent);
        } catch (error) {
          // A non-language protocol refuses stream=true before any token.
          // Retry once so that refusal cannot fail a call that never streamed.
          if (
            !receivedText.length &&
            !receivedReasoning.length &&
            !receivedSummary.length &&
            isProviderHttpError(error) &&
            error.message.includes('does not support streaming')
          )
            result = await generate(false);
          else throw error;
        }
        if ('intent' in result)
          return receipt(command, 'succeeded', {
            output: { decision: { point: 'workflow.intent', ...result.intent } }
          });
        const response = result.response;
        if (!receivedReasoning.length && response.reasoning)
          runtime?.onModelDelta?.({ reasoning: response.reasoning });
        if (!receivedSummary.length && response.reasoningSummary)
          runtime?.onModelDelta?.({ reasoningSummary: response.reasoningSummary });
        if (!receivedText.length && response.content)
          runtime?.onModelDelta?.({ text: response.content });
        if (response.termination === 'max-tokens')
          return receipt(command, 'failed', {
            output: {
              termination: 'max-tokens',
              content: response.content ?? receivedText.join(''),
              ...(response.reasoningSummary ? { reasoningSummary: response.reasoningSummary } : {}),
              ...(response.usage ? { usage: response.usage } : {}),
              ...(toolStarted || response.toolCalls.length ? { truncatedToolCall: true } : {}),
              toolCalls: [],
              partial: true
            },
            error: {
              code: 'provider_truncated',
              message: 'model provider truncated the completion'
            }
          });
        const output: Record<string, unknown> = { ...response };
        // Only the host can link replies to a previous receipt.
        delete output.continuedFromCallId;
        if (intent && 'fallback' in intent)
          output.decision = { point: 'workflow.intent', ...intent };
        else if (
          typeof command.input.continuedFromCallId === 'string' &&
          response.content &&
          !response.toolCalls.length
        )
          output.continuedFromCallId = command.input.continuedFromCallId;
        return receipt(command, 'succeeded', { output });
      } catch (error) {
        const canceled = isProviderHttpError(error) && error.code === 'provider_cancelled';
        return receipt(command, canceled ? 'canceled' : 'failed', {
          // These are provider deltas already observed by this dispatch,
          // never a reconstructed answer or an executable partial tool call.
          ...(toolStarted ||
          receivedText.length ||
          receivedReasoning.length ||
          receivedSummary.length
            ? {
                output: {
                  content: receivedText.join(''),
                  reasoning: receivedReasoning.join(''),
                  ...(receivedSummary.length ? { reasoningSummary: receivedSummary.join('') } : {}),
                  ...(toolStarted ? { truncatedToolCall: true } : {}),
                  toolCalls: [],
                  partial: true
                }
              }
            : {}),
          error: {
            code: isProviderHttpError(error) ? error.code : 'model_error',
            message: error instanceof Error ? error.message : 'model failed'
          }
        });
      } finally {
        try {
          await runtime?.flushModelDeltas?.();
        } catch {
          // A missed live chunk must not discard the settled model result.
        }
      }
    }
    const capability = this.capabilities.get(command.capabilityId);
    if (!capability)
      return receipt(command, 'failed', {
        error: {
          code: 'capability_not_executable',
          message: `Capability ${command.capabilityId} is not executable on ${this.id}; untrusted execution requires the isolated host`
        }
      });
    const sideEffect = capabilitySideEffect(capability, command.input);
    try {
      const output = await capability.run(command.input);
      return receipt(command, 'succeeded', {
        output,
        effectReport: { sideEffect, completed: true }
      });
    } catch (error) {
      return receipt(command, 'failed', {
        error: {
          code: error instanceof Error ? error.message.slice(0, 60) : 'tool_failed',
          message: error instanceof Error ? error.message : 'tool failed'
        },
        effectReport: { sideEffect, completed: false }
      });
    }
  }
}

/** Built-in trusted test capabilities used by verification and local smoke runs. */
export function builtinTestCapabilities(): ToolCapability[] {
  return [
    {
      id: 'test.echo',
      version: '1.0.0',
      sideEffect: 'none',
      description: 'Echo the provided text back to the caller.',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string', description: 'Text to echo' } },
        required: ['text']
      },
      async run(input) {
        return { text: String(input.text ?? '') };
      }
    },
    {
      id: 'test.fail',
      version: '1.0.0',
      sideEffect: 'none',
      description: 'Always fails; used to exercise failure accounting.',
      inputSchema: { type: 'object', properties: {} },
      async run() {
        throw new Error('test intentional failure');
      }
    },
    {
      id: 'test.side-effects',
      version: '1.0.0',
      sideEffect: 'external-unknown',
      description: 'Pretends to perform an external action with unknown durability.',
      inputSchema: {
        type: 'object',
        properties: { action: { type: 'string', description: 'Action to perform' } },
        required: ['action']
      },
      async run(input) {
        return { performed: String(input.action ?? 'unknown-external-action') };
      }
    }
  ];
}
