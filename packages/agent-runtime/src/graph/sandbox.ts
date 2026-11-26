import type { nextAgentStepDecision } from './agent-step.js';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { createRequire } from 'node:module';
import { newEntityId } from '@keeco/ids';
import { IsolatedProcessTarget } from '../execution/isolated.js';
import type { ExecutionTarget } from '../execution/target.js';
import type { GraphDriver } from './driver.js';
import { GraphDriverError } from './driver-state.js';
import type { GraphDriverPort } from './run.js';
import type { GraphPlan } from './plan-types.js';
import { GraphEvaluationError } from './value.js';

const driverCodes: Record<GraphDriverError['code'], true> = {
  graph_state_invalid: true,
  graph_state_budget: true,
  graph_receipt_conflict: true
};
const evaluationCodes: Record<GraphEvaluationError['code'], true> = {
  graph_expression_invalid: true,
  graph_value_unresolved: true,
  graph_evaluation_budget: true,
  graph_value_invalid: true,
  graph_schema_mismatch: true,
  graph_node_unsupported: true
};

/** Rebuild the typed rejection the sandbox worker returned as plain data. Anything
 * else on that channel is a protocol break, never a verdict about the run. */
function reducerError(failure: Record<string, unknown>): Error {
  const { name, code, message } = failure;
  if (typeof code === 'string' && typeof message === 'string') {
    if (name === 'GraphDriverError' && Object.hasOwn(driverCodes, code))
      return new GraphDriverError(code as GraphDriverError['code'], message);
    if (name === 'GraphEvaluationError' && Object.hasOwn(evaluationCodes, code))
      return new GraphEvaluationError(code as GraphEvaluationError['code'], message);
  }
  return new Error('graph_sandbox_protocol');
}

/** The same pure graph engine on an OS-confined worker. Each reducer call is
 * fresh; no credentials, account database, project directory or network are mounted. */
export class SandboxedGraphRuntime {
  readonly target: IsolatedProcessTarget;
  constructor(modelTarget?: ExecutionTarget) {
    const require = createRequire(import.meta.url);
    this.target = new IsolatedProcessTarget({
      id: 'isolated-sandbox',
      isolation: 'os',
      tools: [
        {
          id: 'runtime.graph.reduce',
          version: '1.0.0',
          trust: 'untrusted',
          entry: fileURLToPath(
            new URL(
              import.meta.url.endsWith('.ts')
                ? '../../dist/graph/sandbox-worker.js'
                : './sandbox-worker.js',
              import.meta.url
            )
          )
        }
      ],
      dependencyReadRoots: [
        dirname(require.resolve('zod/package.json')),
        // The pure reducer imports portable hashing/encoding from contracts.
        dirname(dirname(fileURLToPath(import.meta.resolve('@keeco/contracts/sha256')))),
        dirname(
          createRequire(import.meta.resolve('@keeco/contracts/sha256')).resolve(
            '@noble/hashes/sha2.js'
          )
        ),
        dirname(dirname(fileURLToPath(import.meta.resolve('@keeco/agent-protocol')))),
        fileURLToPath(
          new URL(import.meta.url.endsWith('.ts') ? '../../dist/' : '../', import.meta.url)
        )
      ],
      maxMessageBytes: 8 * 1024 * 1024,
      maxOutputBytes: 8 * 1024 * 1024,
      ...(modelTarget ? { modelTarget } : {})
    });
  }
  get available() {
    return this.target.osIsolationActive;
  }
  driver(plan: GraphPlan, signal?: AbortSignal): GraphDriverPort {
    if (!this.available) throw new Error('graph_sandbox_unavailable');
    const call = async <K extends keyof GraphDriverPort>(
      operation: K,
      args: Parameters<GraphDriver[K]>
    ): Promise<ReturnType<GraphDriver[K]>> => {
      return (await this.evaluate(operation, args, plan, signal)) as ReturnType<GraphDriver[K]>;
    };
    return {
      initial: (...args) => call('initial', args),
      rebase: (...args) => call('rebase', args),
      advance: (...args) => call('advance', args),
      accept: (...args) => call('accept', args),
      pendingRequests: (...args) => call('pendingRequests', args)
    };
  }
  async nextAgentStep(
    args: Parameters<typeof nextAgentStepDecision>,
    signal?: AbortSignal
  ): Promise<ReturnType<typeof nextAgentStepDecision>> {
    return (await this.evaluate('agentStep', args, undefined, signal)) as ReturnType<
      typeof nextAgentStepDecision
    >;
  }
  private async evaluate(
    operation: string,
    args: unknown[],
    plan?: GraphPlan,
    signal?: AbortSignal
  ): Promise<unknown> {
    if (!this.available) throw new Error('graph_sandbox_unavailable');
    const operationId = newEntityId();
    const receipt = await this.target.execute(
      {
        callId: newEntityId(),
        attemptId: newEntityId(),
        leaseGeneration: 1,
        target: { id: this.target.id, kind: 'sandbox' },
        idempotencyKey: operationId,
        deadlineMs: 30_000,
        authorization: {
          tenantId: operationId,
          workspaceId: operationId,
          subject: 'graph-reducer',
          grants: []
        },
        capabilityId: 'runtime.graph.reduce',
        capabilityVersion: '1.0.0',
        input: { operation, args, ...(plan ? { plan } : {}) }
      },
      signal ? { signal } : undefined
    );
    if (receipt.outcome !== 'succeeded')
      throw new Error(receipt.error?.message ?? 'graph_sandbox_failed');
    const failed = receipt.output?.['failed'];
    // The worker returns its own rejection as data; restore the code that
    // decides how the run ends.
    if (failed) throw reducerError(failed as Record<string, unknown>);
    return receipt.output?.['value'];
  }
  close() {
    return this.target.close();
  }
}
