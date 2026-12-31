import type {
  AgentSpec,
  ControlEdge,
  NodeSpec,
  ValueSchema,
  WorkflowSpec
} from '@keeco/contracts/graph-definition';

export const GRAPH_PLAN_VERSION = 'keeco-graph-plan/v1';
export type GraphDefinition = AgentSpec | WorkflowSpec;
export type GraphPlanFailure =
  | 'graph_plan_budget'
  | 'graph_plan_structure'
  | 'graph_plan_control'
  | 'graph_plan_scope'
  | 'graph_plan_type'
  | 'graph_plan_dependency';

export class GraphPlanError extends Error {
  constructor(
    readonly code: GraphPlanFailure,
    readonly path: string,
    message: string
  ) {
    super(`${path}: ${message}`);
    this.name = 'GraphPlanError';
  }
}

/** Compiler work bounds are independent of deprecated graph execution limits. */
export class GraphPlanBudget {
  private remaining = 2_000_000;
  spend(count = 1): void {
    this.remaining -= count;
    if (this.remaining < 0)
      throw new GraphPlanError('graph_plan_budget', '/graph', '图分析预算已超限');
  }
}

export interface GraphPlanNode {
  readonly node: NodeSpec;
  readonly incoming: readonly ControlEdge[];
  readonly outgoing: readonly ControlEdge[];
  /** Guaranteed available normal-path outputs, excluding this node itself. */
  readonly availableOutputs: readonly string[];
  /** Only explicitly referenced nodes; receipts still require matching path identity. */
  readonly dataDependencies: readonly string[];
  /** Read only when closing an iteration, not before its body starts. */
  readonly completionDependencies: readonly string[];
  /** Each join reads only contributing branches, in its declared merge order. */
  readonly branchDependencies: readonly { branch: string; nodeIds: readonly string[] }[];
  readonly loopOwners: readonly string[];
  /** null denotes an uninhabited local, such as an empty literal collection item. */
  readonly localSchemas: readonly { name: string; schema: ValueSchema | null }[];
  readonly dependencyIds: readonly string[];
  readonly stateSlotIds: readonly string[];
}

export interface GraphLoopRegion {
  readonly nodeId: string;
  readonly body: readonly string[];
  readonly continueFrom: string;
}

export interface GraphJoinRegion {
  readonly nodeId: string;
  readonly sourceNodeId: string;
  readonly mode: 'all' | 'any';
  readonly branches: readonly { name: string; nodes: readonly string[]; tail: string }[];
}

/** A static plan is data, not permission to execute or evidence of runtime support. */
export interface GraphPlan {
  readonly version: typeof GRAPH_PLAN_VERSION;
  readonly definitionDigest: string;
  readonly digest: string;
  readonly definition: GraphDefinition;
  readonly entryNodeId: string;
  readonly order: readonly string[];
  readonly nodes: readonly GraphPlanNode[];
  readonly loops: readonly GraphLoopRegion[];
  readonly joins: readonly GraphJoinRegion[];
  readonly requiredNodeKinds: readonly NodeSpec['kind'][];
}

export const planFail = (code: GraphPlanFailure, path: string, message: string): never => {
  throw new GraphPlanError(code, path, message);
};
