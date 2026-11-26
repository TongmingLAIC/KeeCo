import { newEntityId } from '@keeco/ids';
import { type CreatorActor } from '@keeco/creator-runtime';
import {
  effectiveApprovalMode,
  prepareToolInput,
  capabilitySideEffect,
  modelFacingToolSchema,
  type AgentRunService,
  type RunStore,
  type ExecutionPrincipal,
  type ExecutionTarget,
  type BoundTool,
  type ModelToolSpec,
  type ToolApprovalPolicy
} from '@keeco/agent-runtime';
import type { AuthoringExecution, SessionPluginSelection } from '@keeco/contracts';
import type { AuthoringExecutionPort } from './authoring-execution.js';

/** Third-party operations use the normal durable Run/Call/Attempt dispatcher.
 * The authoring loop supplies calls; the dispatcher still owns approval,
 * binding revalidation, cancellation, lease recovery and outcome evidence. */
export function createAuthoringPluginExecution(options: {
  store: RunStore;
  runs(): Promise<AgentRunService>;
  targets(): readonly ExecutionTarget[];
  principal(actor: CreatorActor): ExecutionPrincipal | Promise<ExecutionPrincipal>;
  authorize(actor: CreatorActor): Promise<void>;
  selections(actor: CreatorActor): Promise<SessionPluginSelection[]>;
  compose(
    principal: ExecutionPrincipal,
    selections: readonly SessionPluginSelection[]
  ): Promise<{ tools: BoundTool[] }>;
  approval: ToolApprovalPolicy;
}): AuthoringExecutionPort {
  const resolve = async (actor: CreatorActor, selections: readonly SessionPluginSelection[]) => {
    await options.authorize(actor);
    return (await options.compose(await options.principal(actor), selections)).tools;
  };
  const specs = (tools: readonly BoundTool[]): ModelToolSpec[] =>
    tools.map((tool) => {
      const declarations = options
        .targets()
        .map((t) => t.describeCapability(tool.capability))
        .filter(Boolean);
      const declaration = declarations[0];
      if (
        declarations.length !== 1 ||
        !declaration ||
        declaration.version !== tool.capabilityVersion
      )
        throw new Error('authoring_plugin_executor_unavailable');
      return {
        id: tool.capability,
        description: declaration.description ?? tool.capability,
        inputSchema: modelFacingToolSchema(declaration.inputSchema, tool)
      };
    });
  const validate = async (actor: CreatorActor, policy: AuthoringExecution) => {
    if (!policy.plugins?.length) throw new Error('authoring_plugin_selection_required');
    const tools = await resolve(actor, policy.plugins);
    if (policy.tools.some((id) => !tools.some((tool) => tool.capability === id)))
      throw new Error('authoring_plugin_operation_unavailable');
    specs(tools.filter((t) => policy.tools.includes(t.capability)));
  };
  return {
    async catalog(actor) {
      const tools: ModelToolSpec[] = [];
      const plugins = await options.selections(actor);
      for (const selection of plugins) {
        for (const tool of specs(await resolve(actor, [selection])))
          if (!tools.some((t) => t.id === tool.id)) tools.push(tool);
      }
      return {
        tools,
        plugins,
        limitations: ['插件操作仍需现有授权；每个测试固定安装版本并记录正式执行账本。']
      };
    },
    async pin(actor, policy) {
      await validate(actor, policy);
      const bound = await resolve(actor, policy.plugins!);
      const selections = bound.flatMap((tool) => (tool.sessionPlugin ? [tool.sessionPlugin] : []));
      return {
        ...policy,
        plugins: selections.filter(
          (selection, index) =>
            selections.findIndex((other) => JSON.stringify(other) === JSON.stringify(selection)) ===
            index
        )
      };
    },
    validate,
    async open({ actor, policy, signal }) {
      await validate(actor, policy);
      const runs = await options.runs();
      const id = newEntityId();
      const principal = await options.principal(actor);
      const prepared = await runs.prepareSessionExecution(
        {
          idempotencyKey: id,
          prompt: 'Authoring plugin validation',
          budget: { maxCalls: policy.maxToolCalls, runDeadlineMs: 300_000 },
          tools: []
        },
        { principal, plugins: policy.plugins! }
      );
      if (prepared.outcome !== 'resolved') throw new Error(prepared.message);
      const binding = prepared.binding;
      if (policy.tools.some((t) => !binding.tools.some((b) => b.capability === t)))
        throw new Error('authoring_plugin_binding_changed');
      await runs.openAuthoringToolSession({
        id,
        taskId: newEntityId(),
        ownerSessionId: actor.sessionId,
        binding,
        prompt: 'Authoring plugin validation'
      });
      let closed = false;
      let failed = false;
      return {
        id,
        tools: specs(binding.tools.filter((t) => policy.tools.includes(t.capability))),
        async invoke(tool, raw, _modelCallId, callSignal) {
          try {
            if (closed || !policy.tools.includes(tool))
              throw new Error('authoring_plugin_not_bound');
            await options.authorize(actor);
            callSignal.throwIfAborted();
            if (!raw || typeof raw !== 'object' || Array.isArray(raw))
              throw new Error('authoring_plugin_arguments_invalid');
            const args = raw as Record<string, unknown>;
            if (['invocation', 'principal', 'binding', 'attemptId', 'runId'].some((k) => k in args))
              throw new Error('authoring_plugin_authority_argument');
            const declaration = options
              .targets()
              .map((t) => t.describeCapability(tool))
              .find(Boolean);
            if (!declaration) throw new Error('authoring_plugin_executor_unavailable');
            const callId = newEntityId();
            const run = await options.store.getRun(id);
            if (!run || run.status !== 'running' || run.barrier.active)
              throw new Error('authoring_run_unavailable');
            const waiver = await options.approval.waiver({
              runId: id,
              tenantId: actor.tenantId,
              mode: effectiveApprovalMode(run) ?? 'on_demand',
              capabilityId: tool,
              arguments: args
            });
            const createdCall = await options.store.createCall({
              runId: id,
              callId,
              kind: 'tool',
              capabilityId: tool,
              capabilityVersion: binding.tools.find((t) => t.capability === tool)!
                .capabilityVersion,
              input: prepareToolInput(
                { toolCallId: _modelCallId, name: tool, arguments: JSON.stringify(args) },
                0
              ).input,
              idempotencyKey: callId,
              sideEffect: capabilitySideEffect(declaration, args),
              approvalWaiver: waiver,
              deadlineAt: new Date(Date.now() + 300_000),
              now: new Date()
            });
            if (createdCall.outcome !== 'created') throw new Error('authoring_call_refused');
            const cancel = () => {
              void runs.cancel(id);
            };
            const effective = AbortSignal.any([signal, callSignal]);
            effective.addEventListener('abort', cancel, { once: true });
            try {
              for (;;) {
                effective.throwIfAborted();
                await options.authorize(actor);
                await runs.dispatchReady();
                const call = (await options.store.listCalls(id)).find((c) => c.id === callId)!;
                if (!['intended', 'dispatched'].includes(call.status)) {
                  if (call.status !== 'succeeded') {
                    failed = true;
                    throw new Error(
                      `authoring_plugin_${call.status}: ${call.error?.code ?? 'unknown'}: ${call.error?.message ?? ''}`
                    );
                  }
                  return { ...call.result, authoringRunId: id, authoringCallId: callId };
                }
                if (Date.now() > createdCall.call.deadlineAt!.getTime())
                  throw new Error('authoring_plugin_timeout');
                await new Promise((resolve) => setTimeout(resolve, 100));
              }
            } catch (error) {
              failed = true;
              throw error;
            } finally {
              effective.removeEventListener('abort', cancel);
            }
          } catch (error) {
            failed = true;
            throw error;
          }
        },
        async close() {
          if (closed) return;
          closed = true;
          const run = await options.store.getRun(id);
          if (!run || !['running', 'pending'].includes(run.status)) return;
          const open = await options.store.listCalls(id, ['intended', 'dispatched']);
          if (failed || open.length || signal.aborted) await runs.cancel(id);
          else
            await options.store.advanceDriver(
              id,
              run.driverVersion,
              { status: 'succeeded', output: 'Authoring tool session completed' },
              new Date()
            );
        }
      };
    }
  };
}
