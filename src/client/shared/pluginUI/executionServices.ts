import type {
  AgentExecutionObservationView,
  AgentExecutionResultView,
  AgentExecutionView,
  AnswerWorkflowQuestionRequest,
  DecideWorkflowHumanTaskRequest,
  ExecutionPluginCatalogView,
  ResolveUnknownWorkflowEffectRequest,
  ReviseExecutionPluginsRequest,
  SignalWorkflowExecutionRequest,
  TriggerAgentExecutionRequest,
  TriggerWorkflowExecutionRequest,
  UnknownWorkflowEffectResolutionCandidate,
  WorkflowEffectResolutionView,
  WorkflowExecutionObservationView,
  WorkflowExecutionResultView,
  WorkflowExecutionView,
  WorkflowHumanTaskView,
  WorkflowWaitSubscriptionView
} from '../api';

interface Executions<View, Result, Observation, Request> {
  get(id: string): Promise<View>;
  trigger(request: Request): Promise<View>;
  cancel(id: string, expectedVersion: number): Promise<View>;
  getResult(id: string): Promise<Result>;
  getObservation(id: string): Promise<Observation>;
}

export interface AgentExecutions extends Executions<
  AgentExecutionView,
  AgentExecutionResultView,
  AgentExecutionObservationView,
  TriggerAgentExecutionRequest
> {
  getPlugins(id: string): Promise<ExecutionPluginCatalogView>;
  revisePlugins(body: ReviseExecutionPluginsRequest): Promise<ExecutionPluginCatalogView>;
}

export interface WorkflowExecutions extends Executions<
  WorkflowExecutionView,
  WorkflowExecutionResultView,
  WorkflowExecutionObservationView,
  TriggerWorkflowExecutionRequest
> {
  list(params?: {
    runtimeRevisionId?: string;
    status?: string;
    limit?: number;
    cursor?: string | undefined;
  }): Promise<{ items: WorkflowExecutionView[]; nextCursor: string | null }>;
  getUnknownEffectResolutionCandidate(
    id: string,
    effectId: string
  ): Promise<UnknownWorkflowEffectResolutionCandidate>;
  resolveUnknownEffect(
    id: string,
    body: ResolveUnknownWorkflowEffectRequest
  ): Promise<WorkflowEffectResolutionView>;
  signal(id: string, body: SignalWorkflowExecutionRequest): Promise<WorkflowWaitSubscriptionView>;
  answerQuestion(
    id: string,
    body: AnswerWorkflowQuestionRequest
  ): Promise<WorkflowWaitSubscriptionView>;
  decideHumanTask(id: string, body: DecideWorkflowHumanTaskRequest): Promise<WorkflowHumanTaskView>;
  findDelivery(
    id: string,
    deliveryKey: string
  ): Promise<{ execution: WorkflowExecutionView | null }>;
}
