import { builtinExecutorProvider } from '@keeco/plugins/catalog/portable';
import { ownedToolMediaBlocks } from './tool-media.js';
/**
 * KeeCo plugin operations as native DSH tools.
 *
 * The existing `PluginOperationExecutor` contract — closed argument schemas,
 * trusted-context-only identity, side-effect declarations, external-unknown —
 * is preserved and mounted onto the native ToolDefinition/output contract.
 * The native registry's pre/guard/around/post/result pipeline runs; entry
 * permission checks stay in front of it, and receipts keep every dimension
 * §17.2 requires instead of collapsing to text.
 */

import { sessionPolicyFor } from '@keeco/plugins/composition/session-policy';
import { ToolArgsError } from '@keeco/harness/runtime/tools';
import { HarnessError, type ContentBlock } from '@keeco/harness/runtime/types';
import type {
  ToolDefinition,
  ToolExecution,
  ToolExecutionResult,
  ToolRunContext
} from '@keeco/harness/runtime/tools';
import type {
  PluginOperation,
  PluginOperationContext,
  PluginOperationExecutor
} from '@keeco/agent-runtime';
import { executionValueDigest, type InvocationContext } from '@keeco/agent-runtime';
import { catalogSearchTools, NO_RESULT_EVIDENCE, type ReadResultPolicy } from '@keeco/contracts';
import { toolResultPolicy } from '@keeco/plugins/composition/tool-results';
import type { TrustedInvocation } from './invocation.js';

/**
 * Argument keys a model payload may never set — each names a fact the trusted
 * context owns. Mirrored from the sealed plugin-target contract so bridged
 * tools refuse the same forged fields at the execution bound.
 */
const TRUSTED_CONTEXT_KEYS = [
  'invocation',
  'actor',
  'principal',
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
  'run',
  'runId',
  'attempt',
  'attemptId',
  'binding',
  'bindingId',
  'publication',
  'publicationId'
] as const;

/**
 * How the bridge derives the trusted context for one dispatched call. The
 * DSH session id of the CALLING AGENT rides along for the ledger lookup
 * (C10 session mapping); null on a global call — providers fail closed.
 * `callId` is the DSH ToolRunContext's logical call identity: the
 * provider derives deterministic attempt ids from it — never from the
 * clock — so a retried dispatch seals the same idempotent identity.
 */
export type TrustedContextProvider = (input: {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly signal: AbortSignal;
  readonly runtimeSessionId: string | null;
  readonly callId: string;
}) => Promise<TrustedInvocation>;

/** Side-effect mapping from KeeCo declarations onto capability metadata. */
export type SideEffect = 'unknown' | 'read-only' | 'idempotent' | 'non-idempotent';

/** One bridged tool bound to an executor operation. */
export interface OperationToolBinding {
  readonly definition: ToolDefinition;
  readonly pluginKey: string;
  readonly operation: string;
  readonly sideEffect: SideEffect;
}

function refuseTrustedKeys(args: Record<string, unknown>): void {
  for (const key of TRUSTED_CONTEXT_KEYS) {
    if (key in args)
      throw new ToolArgsError([
        `argument ${String(key)} names a trusted-context fact and cannot come from the model`
      ]);
  }
}

/** ToolRuntime accepts only HarnessError codes. A trusted owner can report an
 * uncertain effect without exposing its internal error details to the model. */
export function rethrowNativeToolError(error: unknown, capability?: string): never {
  if (!(error instanceof Error) || error instanceof HarnessError) throw error;
  const code: unknown = Object.getOwnPropertyDescriptor(error, 'code')?.value;
  // Release bundles own distinct error prototypes. Only the owning native operation may supply these codes.
  const permitted = capability ? sessionPolicyFor(capability)?.errorCodes?.[capability] : undefined;
  if (typeof code === 'string' && permitted?.includes(code))
    throw new HarnessError(error.message, code, { cause: error });
  if (code === 'EXTERNAL_UNKNOWN')
    throw new HarnessError('external side effect state unknown', 'EXTERNAL_UNKNOWN', {
      cause: error
    });
  throw error;
}

/** Fingerprint the authorized result before presentation adds a locator or hides fields. */
export function readObservation(name: string, identity?: ReadResultPolicy['observation']) {
  if (identity === false) return {};
  const policy = toolResultPolicy(name);
  const classify = sessionPolicyFor(name)?.classify;
  return {
    observation(args: unknown, value: unknown) {
      if (
        name === 'tools.load' ||
        classify?.(name, (args ?? {}) as Record<string, unknown>) === 'metadata' ||
        policy?.empty?.(value) ||
        policy?.failed?.(value)
      )
        return NO_RESULT_EVIDENCE;
      if (
        catalogSearchTools.includes(name) &&
        value &&
        typeof value === 'object' &&
        'items' in value &&
        Array.isArray(value.items)
      ) {
        if (!value.items.length) return NO_RESULT_EVIDENCE;
        return executionValueDigest([name, value.items]).slice('sha256:'.length);
      }
      // A query is a way to locate evidence. Keep target and paging arguments when
      // a provider does not include resource identity in the result.
      let target = args;
      if (args && typeof args === 'object' && !Array.isArray(args) && 'query' in args) {
        const { query: _query, ...scope } = args;
        target = scope;
      }
      return executionValueDigest([name, target, identity ? identity(args, value) : value]).slice(
        'sha256:'.length
      );
    }
  };
}

/**
 * Bridge one KeeCo executor operation into a native tool definition. The
 * definition's execute resolves the trusted invocation through `context`
 * (never from arguments), forwards the effective signal, and maps the
 * handler's result onto the declared canonical output contract.
 * `external-unknown` results settle as failures carrying the unknown state —
 * never as a success JSON blob.
 */
export function defineOperationTool(
  executor: PluginOperationExecutor,
  operation: PluginOperation,
  context: TrustedContextProvider,
  options: { readonly name?: string } = {}
): OperationToolBinding {
  const provider = builtinExecutorProvider(executor.pluginKey);
  const name = options.name ?? `${executor.pluginKey}.${operation.name}`;
  const properties: Record<string, unknown> = {
    ...((executor.inputSchema?.properties as Record<string, unknown> | undefined) ?? {}),
    operation: { type: 'string', const: operation.name }
  };
  const definition: ToolDefinition = {
    name,
    capabilityProvider: provider
      ? { ...provider, kind: 'builtin' }
      : { id: executor.pluginKey, name: executor.pluginKey, kind: 'plugin' },
    executionPin: { capability: `plugin.${executor.pluginKey}`, operation: operation.name },
    ...(operation.activity ? { activity: operation.activity } : {}),
    sideEffect: operation.sideEffect,
    description: operation.name,
    parameters: {
      type: 'object',
      properties,
      required: [...((executor.inputSchema?.required as string[] | undefined) ?? [])],
      additionalProperties: false
    },
    output: {
      ...(operation.sideEffect === 'none' ? readObservation(name) : {}),
      schema: { type: 'object' } as ToolDefinition['output']['schema'],
      render: (_args: unknown, value: unknown): ContentBlock[] => [
        { type: 'text', text: safeText(value) },
        ...ownedToolMediaBlocks(value)
      ]
    },
    async execute(args: unknown, exec: ToolRunContext): Promise<unknown> {
      const record = args as Record<string, unknown>;
      refuseTrustedKeys(record);
      const agent = exec.agent as { id?: string } | undefined;
      const trusted = await context({
        toolName: name,
        args: record,
        signal: exec.signal,
        runtimeSessionId: agent?.id ?? null,
        callId: exec.callId
      });
      const operationContext: PluginOperationContext = {
        invocation: trusted.invocation,
        attempt: trusted.attempt,
        signal: trusted.signal,
        operation: operation.name,
        input: stripOperationKey(record),
        installation: trusted.installation ?? null
      };
      try {
        const result = await operation.handler(operationContext);
        if (isExternalUnknown(result)) {
          // The side effect happened but its terminal state is unobservable:
          // settle as an error carrying the unknown reason so retries are
          // refused upstream.
          throw new HarnessError(
            `external side effect state unknown: ${result.reason}`,
            'EXTERNAL_UNKNOWN',
            { cause: result }
          );
        }
        return result;
      } catch (error) {
        rethrowNativeToolError(error);
      } finally {
        await trusted.release().catch(() => {
          // Release failure is recorded by the drain controller; it must not
          // rewrite the business result (I-09, I-10).
        });
      }
    }
  };
  return {
    definition,
    pluginKey: executor.pluginKey,
    operation: operation.name,
    sideEffect: mapSideEffect(operation.sideEffect)
  };
}

function stripOperationKey(args: Record<string, unknown>): Record<string, unknown> {
  if (!('operation' in args)) return args;
  const rest: Record<string, unknown> = { ...args };
  delete rest['operation'];
  return rest;
}

/** KeeCo side-effect vocabulary from @keeco/contracts. */
type KeeCoSideEffect = 'none' | 'idempotent' | 'external-unknown';

function mapSideEffect(sideEffect: KeeCoSideEffect): SideEffect {
  switch (sideEffect) {
    case 'none':
      return 'read-only';
    case 'idempotent':
      return 'idempotent';
    case 'external-unknown':
      return 'unknown';
  }
}

function isExternalUnknown(
  value: unknown
): value is { reason: string; detail: Record<string, unknown> | null } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'reason' in value &&
    'detail' in value &&
    Object.keys(value).length === 2 &&
    Object.getOwnPropertySymbols(value).length > 0
  );
}

function safeText(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '(unserializable result)';
  }
}

/**
 * Project a native tool outcome onto KeeCo receipt dimensions:
 * outcome class, structured value, rendered content, loop-control results,
 * and error codes — a projection failure never rewrites the settled result.
 */
export type ReceiptFacts = {
  readonly outcome: 'success' | 'business-failure' | 'cancelled' | 'unknown';
  readonly value?: unknown;
  readonly content: readonly ContentBlock[];
  readonly toolCallId: string;
  readonly error?: { readonly code: string; readonly message: string; readonly retryable: boolean };
  readonly additionalContexts?: readonly unknown[];
  readonly concludesTurn?: boolean;
  readonly externalUnknown: boolean;
};

export function toolResultToReceiptFacts(
  exec: Readonly<Pick<ToolExecution, 'callId'>>,
  result: Readonly<ToolExecutionResult>
): ReceiptFacts {
  if (!result.isError) {
    return {
      outcome: 'success',
      value: result.value,
      content: result.content,
      toolCallId: exec.callId,
      ...(result.additionalContexts !== undefined && result.additionalContexts.length > 0
        ? { additionalContexts: result.additionalContexts }
        : {}),
      ...(result.concludesTurn !== undefined ? { concludesTurn: true } : {}),
      externalUnknown: false
    };
  }
  const externalUnknown =
    result.error.info?.code === 'EXTERNAL_UNKNOWN' ||
    (result.error.message ?? '').includes('external side effect state unknown');
  const cancelled =
    result.error.info?.code === 'ABORTED' || result.error.info?.code === 'ABORTED_BEFORE_DISPATCH';
  return {
    outcome: cancelled ? 'cancelled' : externalUnknown ? 'unknown' : 'business-failure',
    content: result.content,
    toolCallId: exec.callId,
    error: {
      code: result.error.info?.code ?? 'TOOL_ERROR',
      message: result.error.message,
      retryable: false
    },
    externalUnknown
  };
}

export type { InvocationContext };

/**
 * B05 batch projection: every operation of a first-party executor (Office,
 * MCP, monitor, …) becomes one native ToolDefinition through
 * {@link defineOperationTool} — one trusted-context provider, one consistent
 * rule set (closed schemas, trusted-context keys, external-unknown).
 */
export function defineExecutorToolDefinitions(
  executor: PluginOperationExecutor,
  context: TrustedContextProvider,
  options: { readonly namePrefix?: string } = {}
): readonly ToolDefinition[] {
  return executor.operations.map(
    (operation) =>
      defineOperationTool(
        executor,
        operation,
        context,
        options.namePrefix !== undefined ? { name: `${options.namePrefix}.${operation.name}` } : {}
      ).definition
  );
}
