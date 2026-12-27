import { z } from 'zod';
import type { ExecutionTarget, RunStore, ToolCapability } from '@keeco/agent-runtime';
import type { TrustedServiceOwner } from '@keeco/plugin-platform';
import { queryInputSchema } from './contracts.js';
import { dataSessionRegistration } from './session.js';

/** Adapter for the EXISTING execution target + session capability bridge. No alternate tool dispatcher. */
export function createDataQueryTarget(options: {
  owner(): TrustedServiceOwner;
  runs: Pick<RunStore, 'getRun'>;
}): ExecutionTarget {
  const capability: ToolCapability = {
    id: 'data.query',
    version: '1.0.0',
    sideEffect: 'none',
    description: '按原始资料、关系与表格查询，返回可核验来源和计算依据。',
    inputSchema: z.toJSONSchema(queryInputSchema),
    run: async () => {
      throw new Error('data_target_requires_bound_dispatch');
    }
  };
  return {
    id: 'keeco-unified-data',
    kind: 'local-trusted',
    trusted: true,
    canExecute: (id) => id === capability.id,
    describeCapability: (id) => (id === capability.id ? capability : null),
    async execute(command, runtime) {
      const receipt = { attemptId: command.attemptId, leaseGeneration: command.leaseGeneration };
      const signal = runtime?.signal ?? AbortSignal.timeout(Math.min(30000, command.deadlineMs));
      try {
        signal.throwIfAborted();
        if (
          !command.authorization.grants.includes('query') ||
          command.target.id !== 'keeco-unified-data' ||
          command.capabilityId !== capability.id ||
          command.capabilityVersion !== capability.version
        )
          throw new Error('data_capability_mismatch');
        const invocation = z
          .object({
            runId: z.string().min(1),
            bindingDigest: z.string(),
            generation: z.number().int()
          })
          .parse(command.input.invocation);
        const run = await options.runs.getRun(invocation.runId),
          binding = run?.binding;
        const tool = binding?.tools.find(
          (t) =>
            t.capability === capability.id &&
            t.capabilityVersion === capability.version &&
            t.operations.includes('query')
        );
        if (
          !run ||
          run.status !== 'running' ||
          !binding ||
          !tool ||
          invocation.bindingDigest !== binding.closureDigest ||
          invocation.generation !== run.leaseGeneration ||
          command.leaseGeneration !== run.leaseGeneration
        )
          throw new Error('data_run_binding_invalid');
        const principal = binding.principal,
          actor = {
            tenantId: principal.tenantId,
            subjectId: principal.subject.id,
            subjectKind: principal.subject.kind
          };
        if (
          command.authorization.tenantId !== actor.tenantId ||
          command.authorization.workspaceId !== principal.workspaceId ||
          command.authorization.subject !== `${actor.subjectKind}:${actor.subjectId}`
        )
          throw new Error('data_principal_mismatch');
        const owner = options.owner(),
          pin = await owner.binding(actor, run.id),
          registration = dataSessionRegistration(pin);
        if (
          !binding.pluginComposition?.some(
            (entry) =>
              entry.entry.id === registration.id &&
              entry.entry.name === registration.name &&
              entry.version === pin.context.revisionDigest
          )
        )
          throw new Error('data_release_binding_invalid');
        const { invocation: _internal, ...args } = command.input;
        const result = await owner.invoke(actor, run.id, queryInputSchema.parse(args), signal);
        if (!result || typeof result !== 'object' || Array.isArray(result))
          throw new Error('data_result_invalid');
        return {
          ...receipt,
          outcome: 'succeeded',
          output: structuredClone(result) as Record<string, unknown>,
          effectReport: { sideEffect: 'none', completed: true }
        };
      } catch (error) {
        return {
          ...receipt,
          outcome: signal.aborted ? 'canceled' : 'failed',
          error: {
            code: 'data_query_failed',
            message: `数据查询未完成（${error instanceof Error ? error.message : '未知原因'}）。`
          },
          effectReport: { sideEffect: 'none', completed: false }
        };
      }
    }
  };
}
