import { recoveryScope } from './recovery-scope.js';
import { fitLoadedTools, loadedDefinitionsText, registerNextTools } from './tool-visibility.js';
import {
  deferredSessionPlugins,
  loadDiscoveredSessionPlugins
} from './deferred-session-plugins.js';
import { declaresField, nativeToolOutput, nativeToolParameters } from './tool-parameters.js';
import { loadCatalogFollowups } from './catalog-followups.js';
import { withAgentBindingUse, type AgentBindingUseGuard } from '../agent-binding-use.js';
import { catalogDiscoveryTools, localizedAssetField } from '@keeco/contracts';
import { assertSessionToolNamespace } from '@keeco/plugins/composition/tool-namespace';
import {
  evidencePageDescription,
  extendEvidencePageSchema
} from '@keeco/plugins/composition/evidence-page';
import { sessionFinishView } from '@keeco/plugin-platform/composition/portable';
import { toolResultPolicy } from '@keeco/plugins/composition/tool-results';
import { initialRunResultView } from '../tool-result-preview.js';
import { SESSION_TOOL_RESULT_BYTES } from '@keeco/agent-runtime/portable';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import { ownedToolMediaBlocks } from './tool-media.js';
import { readObservation, rethrowNativeToolError } from './tools.js';
import { nativeToolDispatchOf, nativeChildWaitOf } from './tool-dispatch-reference.js';
import { sessionPolicyFor, sessionScriptTools } from '@keeco/plugins/composition/session-policy';
import { scriptReader } from '../session-tool-roles.js';
import { wireName } from './wire.js';
import type { ScriptCall } from '../script-sandbox.js';

import type { Context } from '@keeco/cordis';
import type { Agent } from '@keeco/harness/runtime/agent';
import type {
  ToolDefinition,
  ToolExecution,
  ToolRunContext,
  ToolRuntime
} from '@keeco/harness/runtime/tools';
import { taskModeAllowsTool } from './task-mode.js';
import {
  capabilityPresentation,
  UNDECLARED_CAPABILITY_DESCRIPTION,
  capabilityLocalization,
  capabilityDisplay
} from '../capability-presentation.js';
import {
  executionValueDigest,
  invocationOf,
  nativeToolReceiptLocator,
  describeToolForModel,
  modelFacingToolSchema,
  type BoundTool,
  type ModelToolSpec,
  type RunRecord,
  type RunStore,
  type ExecutionTarget
} from '@keeco/agent-runtime';
import { reviewGoalCompletion, type ExecutionLease } from '@keeco/harness';
import { decisionScope } from './decision-principal.js';
import { deliveryCorrections, type DeliveredDocuments } from '../delivery-review.js';
import { HarnessError, type ContentBlock, type ToolCallId } from '@keeco/harness/runtime/types';
import type { StorageEngine } from '@keeco/storage/driver';

// Scope by Agent object, never by provider arguments or a reusable session id.
const continuousSessions = new WeakSet<object>();
const guidedPreviewSessions = new WeakSet<object>();
export function enableGuidedResultPreviews(agent: Agent) {
  guidedPreviewSessions.add(agent);
}
export function enableSessionContinuity(agent: Agent) {
  continuousSessions.add(agent);
}

const lookupTools: ReadonlySet<string> = new Set(['tools.load', ...catalogDiscoveryTools]);

function canReadBackResult({ agent, parent }: ToolExecution) {
  return (
    !parent && agent?.session.requestHeader()?.tools?.some((tool) => tool.name === 'agent.result')
  );
}

/** A script's calls pass the same authorization, approval and ledger as the model's own. */
function nestedCalls(agent: Agent, exec: ToolRunContext, run: RunRecord): ScriptCall {
  const tools = agent.ctx.get('tools') as ToolRuntime;
  const readable = (id: string) => {
    const tool = tools.get(id, agent);
    return (
      run.binding?.tools.some((bound) => bound.capability === id) &&
      tool?.sideEffect === 'none' &&
      tool.executionPin?.capability === id &&
      tool.executionPin.operation === undefined
    );
  };
  let made = 0;
  return async (requested, args, signal) => {
    const name = sessionScriptTools.find((id) => id === requested || wireName(id) === requested);
    if (!name || !readable(name))
      throw new Error('脚本只能调用当前任务中已加载且获准的文件或网页读取工具。');
    const result = await tools.execute({
      callId: `${exec.callId}.${++made}` as ToolCallId,
      rootCallId: exec.rootCallId,
      parent: exec.token,
      unattended: true,
      agent,
      name,
      arguments: args,
      signal
    });
    if (result.isError) throw new Error(result.error.message);
    return result.value;
  };
}

export interface NativeToolSpec {
  readonly businessOperation?: ToolDefinition['businessOperation'];
  readonly sessionRole?: ToolDefinition['sessionRole'];
  readonly effects?: ToolDefinition['effects'];
  /** Only set by the owner of a non-interactive, read-only native implementation. */
  readonly taskReadScope?: 'session-folder' | 'pinned-instructions';
  readonly parallelRead?: true;
  readonly isIsolatedRead?: (args: unknown) => boolean;
  readonly streamingRead?: true;
  readonly display?: ToolDefinition['display'];
  readonly activity?: NonNullable<ToolDefinition['activity']>;
  readonly presentationMeta?: NonNullable<ToolDefinition['output']['presentationMeta']>;
  readonly id: string;
  readonly description: string;
  /** JSON Schema for the arguments (already model-facing). */
  readonly schema: Record<string, unknown>;
  readonly preparedSchema?: Record<string, unknown>;
  /** Structure every result must have; without it a result is only known to be an object. */
  readonly outputSchema?: Record<string, unknown>;
  readonly readResult?: import('@keeco/contracts').ReadResultPolicy;
  readonly verify?: Readonly<Record<string, string>>;
  readonly settles?: (args: unknown, value: unknown) => boolean;
  /** The owner turns each request into the exact call to authorize, through `NativeToolBridgeInput.prepare`. */
  readonly prepares?: true;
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
    readonly ownerSnapshot?: unknown;
    readonly waitForChild?: <T>(work: () => Promise<T>, signal: AbortSignal) => Promise<T>;
    readonly nested?: ScriptCall;
    readonly toolCatalog?: readonly ModelToolSpec[];
  }
) => Promise<Record<string, unknown>>;

/** Prepares one call for a resolved run (NativeAgentTools.prepareTool). */
export type NativeToolPreparer = (
  id: string,
  input: Record<string, unknown>,
  run: RunRecord,
  callId: string,
  signal: AbortSignal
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

/** The lease owns per-call resources until release completes. */
export type NativeCallLeaseProvider = (input: {
  readonly toolName: string;
  readonly run: RunRecord;
  readonly signal: AbortSignal;
}) => Promise<ExecutionLease>;

export interface NativeToolBridgeInput {
  readonly specs: readonly NativeToolSpec[];
  readonly invoke: NativeToolInvoker;
  readonly prepare?: NativeToolPreparer;
  readonly runFor: NativeRunResolver;
  readonly leaseFor?: NativeCallLeaseProvider;
  /** The dispatching host owns the reference even when this definition came from a pinned archive. */
  readonly dispatchOf?: typeof nativeToolDispatchOf;
  readonly childWaitOf?: typeof nativeChildWaitOf;
  /** What the Run saved for its user, checked once before it finishes. */
  readonly deliveredDocuments?: DeliveredDocuments;
  /** Name prefix for registration; tools register under `<prefix>.<id>` when set. */
  readonly namePrefix?: string;
}

/** All native adapters use the same mapping and current authorization check. */
export function createLedgerNativeRunResolver(
  engine: Pick<StorageEngine, 'query'>,
  store: RunStore
): (input: { runtimeSessionId: string | null; signal: AbortSignal }) => Promise<RunRecord> {
  return async (input) => {
    input.signal.throwIfAborted();
    if (!input.runtimeSessionId) throw new Error('native_run_context_required');
    const mapped = (
      await engine.query('SELECT run_id FROM agent_session_mappings WHERE runtime_session_id=?', [
        input.runtimeSessionId
      ])
    ).rows[0];
    const run = mapped ? await store.getRun(String(mapped['run_id'])) : null;
    if (!run?.binding || run.status !== 'running') throw new Error('native_run_context_required');
    if (run.input.sessionContext && !(await store.revalidateSessionRun?.(run.id))?.ok)
      throw new Error('session_authorization_revoked');
    return run;
  };
}

/** Discover and project the inventory that trusted plugin owners publish. */
export function discoverNativeTargetTools(
  targets: readonly (ExecutionTarget | null | undefined)[],
  runFor: NativeRunResolver
) {
  const discovered = targets.flatMap((target) =>
    target?.trusted
      ? (target.discoverCapabilities?.() ?? []).map((capability) => ({ target, capability }))
      : []
  );
  const ids = discovered.map(({ capability }) => capability.id);
  if (new Set(ids).size !== ids.length) throw new Error('discovered_tool_capability_conflict');
  return {
    ids,
    documentReferenceTools: discovered
      .filter(({ capability }) => capability.sessionDocumentReferences)
      .map(({ capability }) => capability.id),
    definitions: discovered.flatMap(({ target, capability }) =>
      defineNativeTargetToolDefinitions({ target, capabilityId: capability.id, runFor })
    )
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
        ...(capability.sessionRole ? { sessionRole: capability.sessionRole } : {}),
        ...(capability.display ? { display: capability.display } : {}),
        ...(capability.activity ? { activity: capability.activity } : {}),
        ...(input.target.trusted && capability.isIsolatedRead && !capability.sideEffectForInput
          ? { isIsolatedRead: capability.isIsolatedRead }
          : {}),
        ...(input.target.trusted &&
        capability.parallelRead === true &&
        !capability.sideEffectForInput
          ? {
              parallelRead: true,
              ...(capability.streamingRead ? { streamingRead: true } : {})
            }
          : {}),
        description: capability.description ?? capability.id,
        schema: capability.inputSchema,
        ...(capability.businessOperation
          ? { businessOperation: capability.businessOperation }
          : {}),
        ...(capability.preparedSchema ? { preparedSchema: capability.preparedSchema } : {}),
        ...(capability.outputSchema ? { outputSchema: capability.outputSchema } : {}),
        ...(capability.verify ? { verify: capability.verify } : {}),
        ...(capability.settles ? { settles: capability.settles } : {}),
        ...(capability.prepares ? { prepares: true } : {}),
        sideEffect: capability.sideEffect
      }
    ],
    runFor: input.runFor,
    prepare: (id, args, run, callId, signal) => {
      const { prepareTool } = input.target as { prepareTool?: NativeToolPreparer };
      if (!prepareTool) throw new Error('native_target_preparation_required');
      return prepareTool.call(input.target, id, args, run, callId, signal);
    },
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
  const scope = recoveryScope(
    run.input.sessionContext,
    agent.session.workingEvents(),
    (name) => agent.ctx.tools.get(name, agent) ?? deferred?.definitions.get(name)
  );
  return entries.flatMap(({ schema, definition }) => {
    if (scope && !scope(definition)) return [];
    const pin = definition.executionPin;
    if (!pin) return [];
    const bound = bindings
      .get(pin.capability)
      ?.find((tool) => pin.operation === undefined || tool.operations.includes(pin.operation));
    if (
      !bound ||
      !taskModeAllowsTool(run.input.sessionContext?.executionOptions?.taskMode, {
        sideEffect: definition.sideEffect ?? 'external-unknown',
        executionPin: pin,
        sessionRole: definition.sessionRole
      })
    )
      return [];
    const view =
      pin.capability === 'agent.finish' && pin.operation === undefined
        ? sessionFinishView(schema, run.input.sessionContext, run.binding?.sessionContinuityVersion)
        : schema;
    return [
      {
        id: schema.name,
        capabilityId: pin.capability,
        ...(bound.plugin?.provider?.protocol === 'mcp' && pin.operation !== undefined
          ? { operation: pin.operation }
          : {}),
        description: view.description,
        inputSchema:
          pin.operation === undefined
            ? modelFacingToolSchema(view.parameters, bound)
            : schema.parameters
      }
    ];
  });
}

/**
 * Project the tool inventory onto native ToolDefinitions. Render keeps the
 * model-facing text in sync with the structured result (§17.2).
 */
export function defineNativeToolDefinitions(
  input: NativeToolBridgeInput
): readonly ToolDefinition[] {
  return input.specs.map((spec) => {
    assertSessionToolNamespace(spec.id);
    const policy = toolResultPolicy(spec.id);
    const snapshot = sessionPolicyFor(spec.id)?.snapshot;
    const name = input.namePrefix ? `${input.namePrefix}.${spec.id}` : spec.id;
    if (name !== spec.id) assertSessionToolNamespace(name);
    const copy = capabilityPresentation(spec.id, spec.display);
    const display = capabilityDisplay(spec.id, spec.display, spec.description);
    const localized = capabilityLocalization(spec.id, spec.display, spec.description);
    for (const [argument, field] of Object.entries(spec.verify ?? {}))
      if (
        !declaresField(spec.preparedSchema ?? spec.schema, argument) ||
        !declaresField(spec.outputSchema, field)
      )
        throw new Error(`native_tool_verify_undeclared:${spec.id}:${argument}:${field}`);
    const concurrent =
      spec.sideEffect === 'none' &&
      spec.sessionRole !== 'humanInput' &&
      (spec.parallelRead === true || spec.streamingRead === true);
    const declared = spec.outputSchema !== undefined;
    const read = spec.sideEffect === 'none' && spec.sessionRole !== 'humanInput';
    const identity = spec.readResult?.observation;
    const list = spec.readResult?.list;
    if (
      list &&
      (!read ||
        !list.field ||
        /[.*]/.test(list.field) ||
        !list.columns.length ||
        list.indexBy?.some((name) => !list.columns.includes(name)) ||
        list.columns.some(
          (field) =>
            !field ||
            /[.*]/.test(field) ||
            !declaresField(spec.outputSchema, `${list.field}.*.${field}`)
        ))
    )
      throw new Error(`native_tool_read_fields_undeclared:${spec.id}`);
    const definition: ToolDefinition = {
      name,
      ...(spec.sessionRole ? { sessionRole: spec.sessionRole } : {}),
      ...(spec.sessionRole === 'humanInput' ? { initiallyVisible: true as const } : {}),
      ...(display ? { display } : {}),
      ...(spec.activity ? { activity: spec.activity } : {}),
      executionPin: { capability: spec.id },
      ...(spec.businessOperation ? { businessOperation: spec.businessOperation } : {}),
      sideEffect: spec.sideEffect,
      ...(spec.effects ? { effects: spec.effects } : {}),
      ...(spec.taskReadScope && spec.sideEffect === 'none'
        ? { taskReadScope: spec.taskReadScope }
        : {}),
      ...(concurrent
        ? { isConcurrencySafe: () => true }
        : spec.isIsolatedRead && spec.sessionRole !== 'humanInput'
          ? { isConcurrencySafe: spec.isIsolatedRead }
          : {}),
      ...(concurrent && spec.streamingRead === true ? { streamingRead: true } : {}),
      // Discovery searches this same registry description. Include the owned
      // product vocabulary so Chinese queries can find English-described tools.
      // An operation without declared copy falls back to its own id and one
      // generic sentence shared by every such operation: neither tells the model
      // or the search anything, and both are resent with every loaded definition.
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
            ].filter(
              (text) => text && text !== spec.id && text !== UNDECLARED_CAPABILITY_DESCRIPTION
            )
          )
        ].join('\n'),
        spec.display
      ),
      parameters: nativeToolParameters(spec.schema),
      output: {
        ...(read ? readObservation(spec.id, identity) : {}),
        ...(spec.presentationMeta ? { presentationMeta: spec.presentationMeta } : {}),
        ...(spec.verify ? { verify: spec.verify } : {}),
        ...(spec.verify && spec.settles ? { settles: spec.settles } : {}),
        schema: spec.outputSchema ? nativeToolOutput(spec.outputSchema) : { type: 'object' },
        render: (_args: unknown, value: unknown): ContentBlock[] => [
          { type: 'text', text: safeText(value) },
          ...ownedToolMediaBlocks(value)
        ]
      },
      projectContent(exec, result) {
        const definitions = result.isError
          ? undefined
          : loadedDefinitionsText(exec.agent, exec.parent ? undefined : result.value);
        if (definitions && lookupTools.has(spec.id))
          return [...result.content, { type: 'text', text: `\n\n${definitions}` }];
        // Protocol tool-use IDs are not reliably exposed as text by every model.
        // Give work receipts their exact readback locator without changing the
        // canonical value. The native ledger persists this projection for replay;
        // reading it still passes the original source's current authorization.
        if (
          result.isError ||
          spec.sessionRole === 'humanInput' ||
          lookupTools.has(spec.id) ||
          ['agent.plan', 'agent.finish', 'agent.result', 'session.evidence.read'].includes(spec.id)
        )
          return;
        // The bridge must not shorten away what an executed write failed to prove.
        const proven = !result.verification || result.verification.outcome === 'verified';
        const notice = proven ? [] : result.content.slice(0, 1);
        const resultContent = result.content.slice(notice.length);
        const receiptContent: ContentBlock[] = [
          ...result.content,
          {
            type: 'text',
            text: nativeToolReceiptLocator(exec.callId)
          }
        ];
        const guided =
          !!exec.agent &&
          guidedPreviewSessions.has(exec.agent) &&
          !!policy?.guided?.(exec.arguments);
        const continuity = !!exec.agent && (guided || continuousSessions.has(exec.agent));
        if (continuity) {
          const [body] = resultContent;
          if (!canReadBackResult(exec) || body?.type !== 'text') return receiptContent;
          if (resultContent.length === 1) {
            const view = initialRunResultView(
              spec.id,
              exec.callId,
              result.value,
              body.text,
              guided,
              declared && proven ? definition.output.schema : undefined,
              read ? spec.readResult?.list : undefined,
              { args: exec.arguments }
            );
            if (view) return [...notice, { type: 'text', text: view }];
          }
          if (utf8ByteLength(body.text) <= SESSION_TOOL_RESULT_BYTES) return receiptContent;
        }
        const compact = policy?.compact?.(exec.arguments, result.value, exec.callId, continuity);
        if (!compact || utf8ByteLength(compact) > SESSION_TOOL_RESULT_BYTES) return receiptContent;
        return [...notice, { type: 'text', text: compact }];
      },
      ...(spec.prepares
        ? {
            async prepare(args: unknown, exec: ToolExecution) {
              if (!input.prepare) throw new Error('native_tool_preparation_unavailable');
              const record = (args ?? {}) as Record<string, unknown>;
              const run = await input.runFor({
                toolName: name,
                args: record,
                signal: exec.signal,
                runtimeSessionId: exec.agent?.id ?? null,
                callId: exec.callId
              });
              return input.prepare(spec.id, record, run, exec.callId, exec.signal);
            }
          }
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
          const catalog = catalogDiscoveryTools.includes(spec.id);
          const lookup = lookupTools.has(spec.id);
          const toolCatalog = lookup && agent ? discoveryCatalog(agent, run) : undefined;
          const native = (input.dispatchOf ?? nativeToolDispatchOf)(exec);
          const waitForChild =
            spec.id === 'agent.executePlan'
              ? (input.childWaitOf ?? nativeChildWaitOf)(exec)
              : undefined;
          const result = await input.invoke(spec.id, record, run, signal, {
            ...(snapshot?.tool === spec.id && snapshot.required(record) && agent
              ? {
                  ownerSnapshot: snapshot.capture(
                    agent.session.deriveMessages(),
                    run,
                    exec.callId,
                    name
                  )
                }
              : {}),
            ...(waitForChild ? { waitForChild } : {}),
            ...(spec.id === scriptReader && agent ? { nested: nestedCalls(agent, exec, run) } : {}),
            callId: exec.callId,
            ...(native ? { native } : {}),
            ...(toolCatalog ? { toolCatalog } : {})
          });
          if (policy?.page && agent && continuousSessions.has(agent) && canReadBackResult(exec))
            return policy.page(result, exec.callId);
          if (spec.id === 'tools.load' && agent && toolCatalog && run.binding) {
            const loaded = await loadDiscoveredSessionPlugins(
              agent,
              run.binding,
              toolCatalog,
              result
            );
            return exec.parent ? loaded : fitLoadedTools(agent, loaded);
          }
          if (catalog) {
            // Only the host can attest that the definitions were actually loaded.
            const {
              toolDiscovery: _discovery,
              loadedTools: _loaded,
              loadedPluginCapabilities: _capabilities,
              ...listing
            } = result;
            return agent && !exec.parent && toolCatalog
              ? await loadCatalogFollowups(
                  agent,
                  run,
                  definition,
                  record,
                  toolCatalog,
                  listing,
                  signal
                )
              : listing;
          }
          // A receipt can pause the loop only when the tool's binding allows it.
          if (
            spec.sessionRole === 'humanInput' &&
            run.binding?.tools.some(
              (tool) => tool.capability === spec.id && tool.sessionRole === spec.sessionRole
            ) &&
            result['awaitingHuman'] === true
          )
            exec.concludeTurn();
          if (
            spec.id === 'agent.finish' &&
            ['completed', 'blocked'].includes(String(result['status'])) &&
            typeof result['summary'] === 'string' &&
            result['summary'].trim()
          ) {
            const completion = result.goalCompletion as
              | {
                  reviewRequired?: boolean;
                  report: unknown;
                  evidence: { callId: string; resultDigest: string }[];
                }
              | undefined;
            if (completion?.reviewRequired) {
              if (!agent || !native || !run.input.sessionContext?.goalContinuation)
                throw new HarnessError('goal_review_unavailable', 'goal_review_unavailable');
              const review = await reviewGoalCompletion(
                agent,
                {
                  runId: run.id,
                  callId: exec.callId,
                  summary: result.summary,
                  report: completion.report,
                  evidence: completion.evidence
                },
                signal,
                decisionScope(run.input.principal ?? undefined)
              );
              exec.concludeTurn();
              const reviewDigest = executionValueDigest({
                ...review,
                runId: run.id,
                callId: native.callId,
                summary: result.summary,
                report: completion.report,
                evidence: completion.evidence
              });
              return {
                ...result,
                goalCompletion: {
                  report: completion.report,
                  evidence: completion.evidence,
                  review,
                  reviewDigest
                }
              };
            }
            if (agent && result['status'] === 'completed' && input.deliveredDocuments) {
              const corrections = await deliveryCorrections(
                agent,
                run,
                { callId: exec.callId, summary: result['summary'] },
                input.deliveredDocuments,
                signal
              );
              if (corrections) throw new HarnessError(corrections, 'delivery_revision_required');
            }
            exec.concludeTurn();
          }
          return result;
        } catch (error) {
          rethrowNativeToolError(error, spec.id);
        } finally {
          if (lease)
            await lease.release().catch(() => {
              // Release failures stay visible through the drain controller;
              // they never rewrite the settled business result (I-09, I-10).
            });
        }
      }
    };
    const next = policy?.nextTools ?? (read ? spec.readResult?.nextTools : undefined);
    if (next && name === spec.id) registerNextTools(definition, next);
    if (spec.id === 'agent.result' || spec.id === 'session.evidence.read')
      return {
        ...definition,
        scopedInput: {
          applies: (scope: object) => continuousSessions.has(scope),
          parameters: extendEvidencePageSchema(spec.id, definition.parameters),
          description: evidencePageDescription(spec.id, definition.description)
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
