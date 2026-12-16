import { newEntityId } from '@keeco/ids';
import type { CallRecord, RunRecord } from '@keeco/agent-runtime';
import {
  evaluateGraphExpression,
  parseGraphValue,
  type GraphValue,
  type GraphNodeRequest,
  type GraphPortPollResult
} from '@keeco/agent-runtime/graph';
import { projectNodeOutputs } from './workflow-interactions.js';

export interface GraphWaitFacts {
  id: string;
  tenant_id: string;
  run_id: string;
  request_key: string;
  node_id: string;
  node_kind: string;
  path_id: string;
  kind: string;
  not_before: Date;
  deadline: Date;
  configuration: Record<string, unknown>;
  input: GraphValue;
}
export interface GraphWaitState {
  status: string;
  payload: Record<string, unknown> | null;
}
export interface GraphWaitPersistence {
  /** Stable (run_id, request_key) identity, original deadlines and one transition under storage CAS. */
  ensureAndPoll(facts: GraphWaitFacts, now: Date): Promise<GraphWaitState>;
}
const valueOf = (value: unknown): GraphValue => parseGraphValue(JSON.stringify(value));
const pathOf = (request: GraphNodeRequest): string =>
  request.path.map((part) => part.key).join('/');

/** One node timeout/output contract; storage adapters only persist and atomically advance facts. */
export class GraphWaitInteractions {
  constructor(
    private readonly store: GraphWaitPersistence,
    private readonly now: () => Date = () => new Date()
  ) {}
  async poll(
    request: GraphNodeRequest,
    run: RunRecord,
    call?: CallRecord,
    context?: { deadlineAt: Date }
  ): Promise<GraphPortPollResult | null> {
    if (call) return null;
    const node = request.node;
    if (!['Wait', 'EventReceive', 'Question', 'HumanApproval'].includes(node.kind)) return null;
    const config =
      node.kind === 'Wait'
        ? node.config.wait
        : node.kind === 'EventReceive'
          ? node.config.eventReceive
          : node.kind === 'Question'
            ? node.config.question
            : node.kind === 'HumanApproval'
              ? node.config.humanApproval
              : null;
    if (!config) return null;
    let persistedConfig: Record<string, unknown> = {
      ...config,
      runGeneration: run.leaseGeneration,
      ...(node.displayName ? { nodeDisplayName: node.displayName } : {}),
      ...(node.i18n ? { nodeI18n: node.i18n } : {})
    };
    if (node.kind === 'Question') {
      try {
        const question = evaluateGraphExpression(node.config.question.question, {
          outputs: new Map(request.outputs.map((item) => [item.name, item.value])),
          locals: new Map(request.locals.map((item) => [item.name, item.value]))
        });
        if (question.kind !== 'string') throw new Error('Question must evaluate to text');
        persistedConfig = { ...persistedConfig, prompt: question.value };
      } catch (error) {
        return {
          kind: 'ready',
          outcome: 'failed',
          code: 'workflow_node_input_invalid',
          message: error instanceof Error ? error.message : 'Invalid question'
        };
      }
    }
    const now = this.now();
    const duration = node.kind === 'Wait' ? node.config.wait.durationSeconds : undefined;
    const kind =
      node.kind === 'Wait' && duration !== undefined
        ? 'timer'
        : node.kind === 'HumanApproval'
          ? 'approval'
          : 'event';
    const timeoutAt = now.getTime() + config.timeoutSeconds * 1000;
    const notBeforeAt = now.getTime() + (duration ?? 0) * 1000;
    if (!(timeoutAt <= 8.64e15) || !(notBeforeAt <= 8.64e15))
      throw new Error('workflow time limit is not a valid date');
    const deadline = new Date(
      Math.min(
        timeoutAt,
        run.createdAt.getTime() + (run.budget.runDeadlineMs ?? Infinity),
        context?.deadlineAt.getTime() ?? Infinity
      )
    );
    const notBefore = new Date(notBeforeAt);
    const row = await this.store.ensureAndPoll(
      {
        id: newEntityId(),
        tenant_id: run.tenantId,
        run_id: run.id,
        request_key: request.key,
        node_id: node.id,
        node_kind: node.kind,
        path_id: pathOf(request),
        kind,
        not_before: notBefore,
        deadline,
        configuration: persistedConfig,
        input: request.input
      },
      now
    );
    if (row['status'] === 'pending') return { kind: 'waiting' };
    if (row['status'] === 'rejected' || row['status'] === 'cancelled')
      return {
        kind: 'ready',
        outcome: 'failed',
        code:
          row['status'] === 'rejected' ? 'workflow_approval_rejected' : 'workflow_wait_cancelled',
        message: `Node ${node.id}: ${row['status']}`
      };
    const port = row['status'] === 'timed_out' ? 'timeout' : 'success';
    const value =
      node.kind === 'Question'
        ? valueOf({ answer: row['payload']?.answer ?? '' })
        : row['payload'] === null
          ? request.input
          : valueOf(row['payload']);
    return {
      kind: 'ready',
      outcome: 'succeeded',
      outputs: projectNodeOutputs(request, value),
      port
    };
  }
}
