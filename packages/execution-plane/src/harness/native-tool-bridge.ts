import {
  deferredSessionPlugins,
  loadDiscoveredSessionPlugins
} from './deferred-session-plugins.js';
import { nativeToolParameters } from './tool-parameters.js';
import { withAgentBindingUse, type AgentBindingUseGuard } from '../agent-binding-use.js';
import { localizedAssetField } from '@keeco/contracts';
import { ownedToolMediaBlocks } from './tool-media.js';
import { nativeToolDispatchOf, nativeChildWaitOf } from './tool-dispatch-reference.js';
/**
 * Native ToolDefinitions over the KeeCo tool inventory (handoff B05).
 *
 * Every existing native tool — the native-agent-tools rows and the Office
 * operations behind them — projects onto a DSH ToolDefinition whose execute
 * path: acquires a harness lease (folding any per-call Office scope into
 * that lease's release), resolves the RunRecord through the run ledger,
 * invokes the SAME ledger-owned handler the KeeCo loop uses, and releases
 * the lease in finally. File/workspace permissions, artifact ownership and
 * the Office host boundary never move: they live in the handlers and run
 * facts this bridge resolves, never in model arguments.
 */

import type { Context } from '@keeco/cordis';
import type { Agent } from '@keeco/harness/runtime/agent';
import type { ToolDefinition } from '@keeco/harness/runtime/tools';
import { taskModeAllowsTool } from './task-mode.js';
import {
  capabilityPresentation,
  capabilityLocalization,
  capabilityDisplay
} from '../capability-presentation.js';
import {
  invocationOf,
  describeToolForModel,
  modelFacingToolSchema,
  type BoundTool,
  type ModelToolSpec,
  type RunRecord,
  type RunStore,
  type ExecutionTarget
} from '@keeco/agent-runtime';
import type { Pool } from 'pg';
import type { ExecutionLease } from '@keeco/harness';
import type { ContentBlock } from '@keeco/harness/runtime/types';
import type { SqliteDatabase } from '@keeco/storage';

/** One projected tool spec (from NativeAgentTools.toolSpecs or an Office adapter). */
export interface NativeToolSpec {
  /** Only set by the owner of a non-interactive, read-only native implementation. */
  readonly taskReadScope?: 'session-folder' | 'pinned-instructions';
  readonly streamingRead?: true;
  readonly display?: ToolDefinition['display'];
  readonly id: string;
  readonly description: string;
  /** JSON Schema for the arguments (already model-facing). */
  readonly schema: Record<string, unknown>;
  readonly sideEffect: 'none' | 'idempotent' | 'external-unknown';
}

/** Executes one tool under a resolved run (NativeAgentTools.invokeTool). */
export type NativeToolInvoker = (
  id: string,
  input: Record<string, unknown>,
  run: RunRecord,
  signal?: AbortSignal,
  dispatch?: {
    readonly callId: string;
    readonly native?: import('@keeco/contracts').NativeToolDispatchReference;
    readonly waitForChild?: <T>(work: () => Promise<T>, signal: AbortSignal) => Promise<T>;
    readonly toolCatalog?: readonly ModelToolSpec[];
  }
) => Promise<Record<string, unknown>>;

/**
 * Resolves the ledger RunRecord for the current native dispatch. The DSH
 * session id of the CALLING AGENT rides along (C10 session mapping lookup);
 * absent (a global tool call) the resolver fails closed rather than guessing.
 * `callId` is the dispatch's logical call identity (R08.1) so lease and
 * attempt derivation downstream stays deterministic.
 */
export type NativeRunResolver = (input: {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly signal: AbortSignal;
  readonly runtimeSessionId: string | null;
  readonly callId: string;
}) => Promise<RunRecord>;

/**
 * Lease provider per native call: returns the acquired lease whose release
 * must fold in the call's per-call resources — an Office scope acquired for
 * this call is released by the LEASE, not by an inline finally that could
 * claim release before the owner confirms (B05, I-09).
 */
export type NativeCallLeaseProvider = (input: {
  readonly toolName: string;
  readonly run: RunRecord;
  readonly signal: AbortSignal;
}) => Promise<ExecutionLease>;

export interface NativeToolBridgeInput {
  readonly specs: readonly NativeToolSpec[];
  readonly invoke: NativeToolInvoker;
  readonly runFor: NativeRunResolver;
  readonly leaseFor?: NativeCallLeaseProvider;
  /** The dispatching host owns the reference even when this definition came from a pinned archive. */
  readonly dispatchOf?: typeof nativeToolDispatchOf;
  readonly childWaitOf?: typeof nativeChildWaitOf;
  /** Name prefix for registration; tools register under `<prefix>.<id>` when set. */
  readonly namePrefix?: string;
}

/** All native adapters use the same mapping and current authorization check. */
export function createLedgerNativeRunResolver(
  pool: Pool,
  store: RunStore
): (input: { runtimeSessionId: string | null; signal: AbortSignal }) => Promise<RunRecord> {
  return async (input) => {
    input.signal.throwIfAborted();
    if (!input.runtimeSessionId) throw new Error('native_run_context_required');
    const mapped = await pool.query<{ run_id: string }>(
      'SELECT run_id FROM agent_session_mappings WHERE runtime_session_id=$1',
      [input.runtimeSessionId]
    );
    const run = mapped.rows[0] ? await store.getRun(mapped.rows[0].run_id) : null;
    if (!run?.binding || run.status !== 'running') throw new Error('native_run_context_required');
    if (run.input.sessionContext && !(await store.revalidateSessionRun?.(run.id))?.ok)
      throw new Error('session_authorization_revoked');
    return run;
  };
}

export function createSqliteLedgerNativeRunResolver(
  database: Pick<SqliteDatabase, 'query'>,
  store: RunStore
): (input: { runtimeSessionId: string | null; signal: AbortSignal }) => Promise<RunRecord> {
  return async (input) => {
    input.signal.throwIfAborted();
    if (!input.runtimeSessionId) throw new Error('native_run_context_required');
    const mapped = (
      await database.query('SELECT run_id FROM agent_session_mappings WHERE runtime_session_id=?', [
        input.runtimeSessionId
      ])
    ).rows[0];
    const run = mapped ? await store.getRun(String(mapped.run_id)) : null;
    if (!run?.binding || run.status !== 'running') throw new Error('native_run_context_required');
    if (run.input.sessionContext && !(await store.revalidateSessionRun?.(run.id))?.ok)
      throw new Error('session_authorization_revoked');
    return run;
  };
}

/** Native projection of an existing trusted target, retaining its authority. */
export function defineNativeTargetToolDefinitions(input: {
  target: ExecutionTarget;
  capabilityId: string;
  runFor: NativeRunResolver;
  withBindingCommitGuard?: AgentBindingUseGuard;
}): readonly ToolDefinition[] {
  const capability = input.target.describeCapability?.(input.capabilityId);
  if (!capability || !capability.inputSchema) throw new Error('native_target_schema_required');
  return defineNativeToolDefinitions({
    specs: [
      {
        id: capability.id,
        ...(capability.display ? { display: capability.display } : {}),
        description: capability.description ?? capability.id,
        schema: capability.inputSchema,
        sideEffect: capability.sideEffect
      }
    ],
    runFor: input.runFor,
    invoke: async (id, args, run, signal, dispatch) => {
      const pinned = run.binding?.tools.find(
        (tool) => tool.capability === id && tool.capabilityVersion === capability.version
      );
      if (!pinned) throw new Error('native_target_not_bound');
      if (!dispatch) throw new Error('native_target_call_identity_required');
      return withAgentBindingUse(
        run.binding,
        input.withBindingCommitGuard,
        async (effectCompleted) => {
          // NativeAgentTools owns a Harness dispatch path with current binding,
          // membership and resource-policy checks. A selected Cordis plugin must
          // retain that path: execute() is the legacy agent_calls adapter and
          // cannot validate a call committed to the native correlation ledger.
          const nativeTarget = input.target as ExecutionTarget & { invokeTool?: NativeToolInvoker };
          if (typeof nativeTarget.invokeTool === 'function') {
            const result = await nativeTarget.invokeTool(id, args, run, signal, dispatch);
            effectCompleted();
            return result;
          }
          const callId = `tool:${dispatch.callId}`;
          const attemptId = `tool:${run.id}:${dispatch.callId}`;
          const invocation = invocationOf(
            { run, call: { id: callId }, command: { capabilityId: id } },
            { id: attemptId, generation: run.leaseGeneration }
          );
          const receipt = await input.target.execute(
            {
              callId,
              attemptId,
              leaseGeneration: run.leaseGeneration,
              capabilityId: id,
              capabilityVersion: pinned.capabilityVersion,
              input: { ...args, invocation },
              idempotencyKey: attemptId,
              deadlineMs: 30_000,
              authorization: {
                tenantId: run.tenantId,
                workspaceId: run.workspaceId,
                subject: `${invocation.principal.subjectKind}:${invocation.principal.subjectId}`,
                grants: [...pinned.operations]
              },
              target: { id: input.target.id, kind: input.target.kind }
            },
            signal ? { signal } : {}
          );
          if (receipt.outcome !== 'succeeded')
            throw Object.assign(
              new Error(
                receipt.outcome === 'external-unknown'
                  ? 'external side effect state unknown'
                  : (receipt.error?.message ?? 'native_target_failed')
              ),
              {
                code:
                  receipt.outcome === 'external-unknown'
                    ? 'EXTERNAL_UNKNOWN'
                    : (receipt.error?.code ?? 'NATIVE_TARGET_FAILED')
              }
            );
          effectCompleted();
          return receipt.output ?? {};
        },
        capability.sideEffect,
        id
      );
    }
  });
}

/** Collect only this agent's visible or deferred tools and apply the current Run's binding. */
function discoveryCatalog(agent: Agent, run: RunRecord) {
  const entries = agent.ctx.tools.schemaEntries(agent);
  const deferred = deferredSessionPlugins.get(agent);
  if (deferred) {
    const registered = new Set(entries.map((entry) => entry.schema.name));
    for (const definition of deferred.definitions.values()) {
      const { name, description, parameters } = definition;
      if (!registered.has(name))
        entries.push({ definition, schema: { name, description, parameters } });
    }
  }
  const bindings = new Map<string, BoundTool[]>();
  for (const tool of run.binding?.tools ?? []) {
    const group = bindings.get(tool.capability);
    if (group) group.push(tool);
    else bindings.set(tool.capability, [tool]);
  }
  return entries.flatMap(({ schema, definition }) => {
    const pin = definition.executionPin;
    if (!pin) return [];
    const bound = bindings
      .get(pin.capability)
      ?.find((tool) => pin.operation === undefined || tool.operations.includes(pin.operation));
    if (
      !bound ||
      !taskModeAllowsTool(run.input.sessionContext?.executionOptions?.taskMode, {
        sideEffect: definition.sideEffect ?? 'external-unknown',
        executionPin: pin
      })
    )
      return [];
    return [
      {
        id: schema.name,
        capabilityId: pin.capability,
        description: schema.description,
        inputSchema:
          pin.operation === undefined
            ? modelFacingToolSchema(schema.parameters, bound)
            : schema.parameters
      }
    ];
  });
}

/**
 * Project the tool inventory onto native ToolDefinitions. The output
 * contract is a plain object value; render keeps the model-facing text in
 * sync with the structured result (§17.2).
 */
export function defineNativeToolDefinitions(
  input: NativeToolBridgeInput
): readonly ToolDefinition[] {
  return input.specs.map((spec) => {
    const name = input.namePrefix ? `${input.namePrefix}.${spec.id}` : spec.id;
    const copy = capabilityPresentation(spec.id, spec.display);
    const display = capabilityDisplay(spec.id, spec.display, spec.description);
    const localized = capabilityLocalization(spec.id, spec.display, spec.description);
    const definition: ToolDefinition = {
      name,
      ...(display ? { display } : {}),
      executionPin: { capability: spec.id },
      sideEffect: spec.sideEffect,
      ...(spec.taskReadScope && spec.sideEffect === 'none'
        ? { taskReadScope: spec.taskReadScope }
        : {}),
      ...(spec.streamingRead && spec.sideEffect === 'none'
        ? { streamingRead: true, isConcurrencySafe: () => true }
        : {}),
      // Discovery searches this same registry description. Include the owned
      // product vocabulary so Chinese queries can find English-described tools.
      description: describeToolForModel(
        [
          ...new Set(
            [
              spec.description,
              ...['zh-CN', 'en'].flatMap((language) => [
                localizedAssetField(localized, 'name', language),
                localizedAssetField(localized, 'description', language)
              ]),
              ...(copy.title === '扩展工具' ? [] : [copy.title, copy.description])
            ].filter(Boolean)
          )
        ].join('\n'),
        spec.display
      ),
      parameters: nativeToolParameters(spec.schema),
      output: {
        schema: { type: 'object' } as ToolDefinition['output']['schema'],
        render: (_args: unknown, value: unknown): ContentBlock[] => [
          { type: 'text', text: safeText(value) },
          ...ownedToolMediaBlocks(value)
        ]
      },
      ...(['office.listthemes', 'office.listtemplates', 'session.office'].includes(spec.id)
        ? ({
            projectContent(exec, result) {
              const operation =
                spec.id === 'session.office'
                  ? (exec.arguments as Record<string, unknown>)?.operation
                  : spec.id.slice('office.'.length);
              if (result.isError || !['listthemes', 'listtemplates'].includes(String(operation)))
                return;
              const value = result.value;
              if (
                !value ||
                typeof value !== 'object' ||
                !('templates' in value) ||
                !Array.isArray(value.templates)
              )
                return;
              const rows = value.templates;
              // The canonical ledger retains every row and its versioned manifest.
              // Only the model view is bounded. Details are read from the same
              // authorized receipt using the provider call ID (also after replay).
              const templates = [];
              let rowCharacters = 0;
              for (const row of rows.slice(0, 20)) {
                if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
                const { templateId, revisionId, key, name, format, kind, origin } = row;
                const entry = { templateId, revisionId, key, name, format, kind, origin };
                rowCharacters += JSON.stringify(entry).length + 1;
                if (rowCharacters > 3200) break;
                templates.push(entry);
              }
              return [
                {
                  type: 'text',
                  text: JSON.stringify({
                    templates,
                    totalTemplates: rows.length,
                    readback: {
                      tool: 'agent.result',
                      arguments: { callId: exec.callId, part: 'result', maxCharacters: 768 }
                    },
                    detail:
                      'Full authorized rows, manifests and remaining entries are available from this receipt. Use nextOffset to continue.'
                  })
                }
              ];
            }
          } satisfies Pick<ToolDefinition, 'projectContent'>)
        : {}),
      // Conservative concurrency: only the registry's explicit classifier
      // may admit overlap; undeclared stays exclusive (C07.11).
      async execute(args: unknown, exec) {
        const record = (args ?? {}) as Record<string, unknown>;
        const agent = exec.agent;
        const run = await input.runFor({
          toolName: name,
          args: record,
          signal: exec.signal,
          runtimeSessionId: agent?.id ?? null,
          callId: exec.callId
        });
        const lease = input.leaseFor
          ? await input.leaseFor({ toolName: name, run, signal: exec.signal })
          : null;
        try {
          // The lease's cancellation and the registry's fused caller signal
          // both reach the handler; each layer may only tighten (§17.3).
          const signal = lease
            ? AbortSignal.any([exec.signal, lease.cancellation.signal])
            : exec.signal;
          const lookup = spec.id === 'tools.load' || spec.id === 'catalog.search';
          const toolCatalog = lookup && agent ? discoveryCatalog(agent, run) : undefined;
          const native = (input.dispatchOf ?? nativeToolDispatchOf)(exec);
          const waitForChild =
            spec.id === 'agent.executePlan'
              ? (input.childWaitOf ?? nativeChildWaitOf)(exec)
              : undefined;
          const result = await input.invoke(spec.id, record, run, signal, {
            ...(waitForChild ? { waitForChild } : {}),
            callId: exec.callId,
            ...(native ? { native } : {}),
            ...(toolCatalog ? { toolCatalog } : {})
          });
          if (spec.id === 'tools.load' && agent && toolCatalog && run.binding)
            return loadDiscoveredSessionPlugins(agent, run.binding, toolCatalog, result);
          // Only this trusted first-party capability controls the loop. A
          // plugin returning the same JSON fields cannot end a user's turn.
          if (spec.id === 'session.question' && result['awaitingHuman'] === true)
            exec.concludeTurn();
          if (
            spec.id === 'agent.finish' &&
            ['completed', 'blocked'].includes(String(result['status'])) &&
            typeof result['summary'] === 'string' &&
            result['summary'].trim()
          )
            exec.concludeTurn();
          return result;
        } finally {
          if (lease)
            await lease.release().catch(() => {
              // Release failures stay visible through the drain controller;
              // they never rewrite the settled business result (I-09, I-10).
            });
        }
      }
    };
    return definition;
  });
}

/**
 * Register projected tools on a generation's ToolRuntime. Every disposer is
 * the registry's own — capability retraction follows the effect (C07.14).
 */
export function registerNativeTools(
  ctx: Context,
  definitions: readonly ToolDefinition[]
): () => void {
  const tools = ctx.get('tools') as
    { register(definition: ToolDefinition): () => void } | undefined;
  if (!tools) throw new Error('generation has no live tool runtime for native tools');
  const disposers: (() => void)[] = [];
  try {
    for (const definition of definitions) disposers.push(tools.register(definition));
  } catch (error) {
    for (const dispose of disposers.reverse()) dispose();
    throw error;
  }
  return () => {
    for (const dispose of disposers.splice(0)) dispose();
  };
}

function safeText(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '(unserializable result)';
  }
}
