import { z } from 'zod';
import { migrateToolDisplay } from '@keeco/contracts';
import type { ExecutionCommand, ExecutionReceipt } from '@keeco/contracts';
import {
  toolUserArguments,
  type ExecutionTarget,
  type ExecutionRuntimeContext,
  type RunStore,
  type RunRecord,
  type ToolCapability
} from '@keeco/agent-runtime';
import type { BuiltinToolContribution } from '@keeco/plugins/catalog';
import { assertSessionToolNamespace } from '@keeco/plugins/composition/tool-namespace';
import { resolveBoundToolCall } from './bound-tool-call.js';

/** Host-registered session tools with the same durable dispatch fence as desktop tools. */
export class PortableSessionTools implements ExecutionTarget {
  readonly id = 'session-tools';
  readonly kind = 'local-trusted' as const;
  readonly trusted = true;
  private readonly tools: readonly BuiltinToolContribution[];
  constructor(
    private readonly store: RunStore,
    tools: readonly BuiltinToolContribution[],
    private readonly authorize: (
      run: RunRecord,
      tool: string,
      args: Record<string, unknown>,
      callId: string
    ) => Promise<void>
  ) {
    for (const tool of tools) assertSessionToolNamespace(tool.id);
    this.tools = [...tools];
  }
  canExecute(id: string) {
    return this.tools.some((tool) => tool.id === id);
  }
  describeCapability(id: string): ToolCapability | null {
    const tool = this.tools.find((tool) => tool.id === id);
    return tool
      ? {
          id,
          version: '1.0.0',
          sideEffect: tool.sideEffect ?? 'none',
          description: tool.description,
          inputSchema: z.toJSONSchema(tool.schema, { io: 'input' }),
          ...(tool.display ? { display: migrateToolDisplay(tool.display) } : {}),
          ...(tool.activity ? { activity: tool.activity } : {}),
          ...(tool.sessionRole ? { sessionRole: tool.sessionRole } : {}),
          ...(tool.operationActivities ? { operationActivities: tool.operationActivities } : {}),
          ...(tool.executionTimeoutMs ? { executionTimeoutMs: tool.executionTimeoutMs } : {}),
          run: async () => {
            throw new Error('native_tool_dispatch_required');
          }
        }
      : null;
  }
  /** Native Harness dispatch already owns its durable correlation; validate the sealed binding anew. */
  async invokeTool(
    id: string,
    input: Record<string, unknown>,
    original: RunRecord,
    signal = new AbortController().signal,
    dispatch?: {
      readonly callId: string;
      readonly toolCatalog?: readonly import('@keeco/agent-runtime').ModelToolSpec[];
    }
  ): Promise<Record<string, unknown>> {
    signal.throwIfAborted();
    const run = await this.store.getRun(original.id);
    const tool = this.tools.find((candidate) => candidate.id === id);
    if (
      !run ||
      run.status !== 'running' ||
      run.barrier.active ||
      !run.binding ||
      run.binding.closureDigest !== original.binding?.closureDigest ||
      !run.binding.tools.some(
        (pin) => pin.capability === id && pin.capabilityVersion === '1.0.0'
      ) ||
      !tool ||
      !dispatch
    )
      throw new Error('native_tool_dispatch_unavailable');
    if (run.input.sessionContext && !(await this.store.revalidateSessionRun?.(run.id))?.ok)
      throw new Error('session_authorization_revoked');
    const args = tool.schema.parse(input);
    await this.authorize(run, id, args, dispatch.callId);
    signal.throwIfAborted();
    const output = await tool.run(args, run, signal, dispatch);
    signal.throwIfAborted();
    await this.authorize(run, id, args, dispatch.callId);
    signal.throwIfAborted();
    return output;
  }
  async execute(
    command: ExecutionCommand,
    runtime?: ExecutionRuntimeContext
  ): Promise<ExecutionReceipt> {
    const base = { attemptId: command.attemptId, leaseGeneration: command.leaseGeneration };
    try {
      const tool = this.tools.find((tool) => tool.id === command.capabilityId);
      if (!tool || command.capabilityVersion !== '1.0.0')
        throw new Error('native_tool_unavailable');
      runtime?.signal?.throwIfAborted();
      const { run, call } = await resolveBoundToolCall(this.store, command);
      const args = tool.schema.parse(toolUserArguments(call.input));
      await this.authorize(run, tool.id, args, call.id);
      runtime?.signal?.throwIfAborted();
      const output = await tool.run(args, run, runtime?.signal ?? new AbortController().signal, {
        callId: call.id
      });
      runtime?.signal?.throwIfAborted();
      await this.authorize(run, tool.id, args, call.id);
      return {
        ...base,
        outcome: 'succeeded',
        output,
        effectReport: { sideEffect: tool.sideEffect ?? 'none', completed: true }
      };
    } catch (error) {
      const externalUnknown =
        error instanceof Error && 'code' in error && error.code === 'EXTERNAL_UNKNOWN';
      return {
        ...base,
        outcome: externalUnknown
          ? 'external-unknown'
          : runtime?.signal?.aborted
            ? 'canceled'
            : 'failed',
        error: {
          code: externalUnknown
            ? 'EXTERNAL_UNKNOWN'
            : error instanceof z.ZodError
              ? 'invalid_tool_input'
              : 'native_tool_failed',
          message: error instanceof Error ? error.message : '工具执行失败。'
        },
        effectReport: {
          sideEffect: externalUnknown ? 'external-unknown' : 'none',
          completed: false
        }
      };
    }
  }
}
