import { AgentPlatformError, type AgentPlatformStore } from '@keeco/plugins/agents';
import type { AgentRunService, AgentPinAuthority } from '@keeco/agent-runtime';
import type { GraphPlan } from '@keeco/agent-runtime/graph';
import type { SqliteDatabase } from '@keeco/storage';
import {
  StoredWorkflowInteractions,
  sqliteWorkflowInteractionStore,
  StoredWorkflowGraphExecutionPort,
  type WorkflowExecutionStore,
  type WorkflowDecision,
  StoredWorkflowGraphArtifacts,
  assertExecutableGraphPlan,
  graphRuntimeRequirements
} from '@keeco/execution-plane';

/** Conformance is the actually assembled node set; unsupported waits cannot be published as runnable. */
export function assertLocalGraphPlan(
  plan: GraphPlan,
  sandbox?: import('@keeco/execution-plane').SandboxLaneResolver
) {
  assertExecutableGraphPlan(plan);
  graphRuntimeRequirements(plan.definition.executionRequirements, sandbox);
  for (const kind of plan.requiredNodeKinds)
    if (['EventReceive', 'Question', 'HumanApproval'].includes(kind))
      throw new AgentPlatformError(
        'native_execution_unsupported',
        `Graph interaction ${kind} is not assembled on this host.`
      );
}
export function createLocalGraphPort(options: {
  workflowDecision?: WorkflowDecision;
  sandbox?: import('@keeco/agent-runtime/graph').SandboxedGraphRuntime;
  db: SqliteDatabase;
  platform: AgentPlatformStore;
  executions?: WorkflowExecutionStore;
  pins: AgentPinAuthority;
  debug?: import('@keeco/agent-runtime').AgentDebugAuthority;
  sessionComposition?: import('@keeco/execution-plane').GraphSessionCompositionPort | undefined;
  runs(): Promise<AgentRunService | null>;
}) {
  const waits = new StoredWorkflowInteractions(sqliteWorkflowInteractionStore(options.db));
  return new StoredWorkflowGraphExecutionPort({
    ...(options.workflowDecision ? { workflowDecision: options.workflowDecision } : {}),
    agentPins: options.pins,
    artifacts: new StoredWorkflowGraphArtifacts(options.platform, options.executions),
    sandboxAgentStep: (args, signal) => {
      if (!options.sandbox) throw new Error('graph_sandbox_unavailable');
      return options.sandbox.nextAgentStep(args, signal);
    },
    sandboxDriver: (plan) => {
      if (!options.sandbox) throw new Error('graph_sandbox_unavailable');
      return options.sandbox.driver(plan);
    },
    ...(options.sessionComposition ? { sessionComposition: options.sessionComposition } : {}),
    ...(options.debug ? { agentDebug: options.debug } : {}),
    interactions: waits,
    prepareAgentModel: async (...args) => {
      const runs = await options.runs();
      if (!runs) throw new Error('graph_execution_unavailable');
      return runs.prepareGraphAgentModel(...args);
    }
  });
}
