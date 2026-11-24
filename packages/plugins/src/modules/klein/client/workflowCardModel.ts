import { z } from 'zod';
import type { SessionCallOwner } from '@keeco/client-ui';

const graphNode = z.object({
  id: z.string(),
  type: z.enum(['read', 'form']).optional(),
  tool: z.string().optional(),
  depends_on: z.array(z.string()).default([]),
  verify: z.string().optional()
});
export type GraphNode = z.infer<typeof graphNode>;
const snapshot = z.object({
  graph: z.object({ nodes: z.array(graphNode) }).optional(),
  steps: z.array(z.object({ id: z.string(), status: z.string() })).optional(),
  handoff: z
    .object({
      node: z.string().optional(),
      missing: z.array(z.string()).optional(),
      reason: z.string().optional()
    })
    .nullish()
});
const result = snapshot.extend({
  status: z.enum(['completed', 'waiting_user', 'needs_review']),
  previous: snapshot.nullish(),
  message: z.string().optional()
});
export type WorkflowProgress = {
  graph?: { nodes?: GraphNode[] };
  state?: string;
  steps?: Record<string, string>;
  handoff?: z.infer<typeof snapshot>['handoff'];
  error?: true;
  lastEvent?: { type: string; node?: string };
};

export const stateLabels = {
  completed: '已完成',
  running: '执行中',
  waiting_user: '等待原网页接管',
  skipped: '已跳过',
  pending: '未开始',
  unknown: '结果待核对',
  failed: '已中断'
} as const;
export type NodeState = keyof typeof stateLabels;
export type CardNode = GraphNode & { state: NodeState };
export type Headline =
  | 'running'
  | 'waiting_user'
  | 'completed'
  | 'needs_review'
  | 'failed'
  | 'unknown'
  | 'cancelled'
  | 'waiting'
  | 'superseded';
export interface CardModel {
  headline: Headline;
  nodes: CardNode[];
  missing: string[];
  message?: string;
  linear: boolean;
}

function nodeState(status: string | undefined): NodeState {
  return status === 'completed' || status === 'skipped' || status === 'waiting_user'
    ? status
    : 'pending';
}

function recordedNodes(data?: z.infer<typeof snapshot> | null): CardNode[] {
  const states = new Map(data?.steps?.map((step) => [step.id, nodeState(step.status)]));
  // Older receipts carry only ordered steps. Keep them readable without inventing dependencies.
  const nodes = data?.graph?.nodes ?? Array.from(states.keys(), (id) => ({ id, depends_on: [] }));
  return nodes.map((node) => ({ ...node, state: states.get(node.id) ?? 'pending' }));
}

export function isWorkflowCall(owner: { identity?: string; tool?: string }) {
  return owner.identity === 'run_workflow' && owner.tool?.startsWith('plugin.native-') === true;
}

export function cardModel(
  owner: Pick<SessionCallOwner, 'identity' | 'tool' | 'status' | 'result'>,
  progress?: WorkflowProgress | null
): CardModel | null {
  if (!isWorkflowCall(owner)) return null;
  if (owner.status === 'running') {
    const waiting = progress?.state === 'WAITING_USER' || progress?.state === 'HUMAN_ACTIVE';
    const active = waiting ? progress?.handoff?.node : progress?.lastEvent?.node;
    const nodes = (progress?.graph?.nodes ?? []).map((node) => {
      let state = nodeState(progress?.steps?.[node.id]);
      if (state === 'pending' && node.id === active) {
        state = progress?.error ? 'failed' : waiting ? 'waiting_user' : 'running';
      }
      return { ...node, state };
    });
    return {
      headline: progress?.error ? 'failed' : waiting ? 'waiting_user' : 'running',
      nodes,
      missing: waiting ? (progress?.handoff?.missing ?? []) : [],
      linear: !nodes.length
    };
  }
  const parsed = result.safeParse(owner.result);
  if ((owner.status !== 'succeeded' && owner.status !== 'completed') || !parsed.success) {
    const headline =
      owner.status === 'succeeded' || owner.status === 'completed' ? 'unknown' : owner.status;
    const nodes = (progress?.graph?.nodes ?? []).map((node) => {
      const known = progress?.steps?.[node.id];
      const state: NodeState = known === 'completed' || known === 'skipped' ? known : 'unknown';
      return { ...node, state };
    });
    return { headline, nodes, missing: [], linear: !nodes.length };
  }
  const workflow = parsed.data;
  const review = workflow.status === 'needs_review';
  const data = review ? workflow.previous : workflow;
  const nodes = recordedNodes({
    ...data,
    graph: data?.graph ?? workflow.graph,
    steps: review ? [...(data?.steps ?? []), ...(workflow.steps ?? [])] : data?.steps
  });
  for (const node of nodes) {
    if (review && node.state !== 'completed' && node.state !== 'skipped') node.state = 'unknown';
    if (workflow.status === 'waiting_user' && node.id === data?.handoff?.node)
      node.state = 'waiting_user';
  }
  return {
    headline: workflow.status,
    nodes,
    linear: !(data?.graph ?? workflow.graph),
    missing: workflow.status === 'waiting_user' ? (data?.handoff?.missing ?? []) : [],
    ...(review && workflow.message ? { message: workflow.message } : {})
  };
}
