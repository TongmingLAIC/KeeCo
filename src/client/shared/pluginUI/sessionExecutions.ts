import type { UseQueryResult, UseMutationResult } from '@tanstack/react-query';
import type {
  AgentExecutionView,
  AgentExecutionResultView,
  ApiError,
  AnswerWorkflowQuestionRequest,
  DecideWorkflowHumanTaskRequest,
  ExecutionPluginCatalogView,
  ReviseExecutionPluginsRequest,
  SignalWorkflowExecutionRequest,
  TriggerAgentExecutionRequest,
  WorkflowExecutionObservationView,
  WorkflowExecutionResultView,
  WorkflowExecutionView,
  WorkflowHumanTaskView,
  WorkflowWaitSubscriptionView
} from '../api';
import type { QueryOpts } from '../hooks/querySupport';
import { optionalContribution } from './discovery';

type Read<View> = (
  id: string | undefined,
  options?: QueryOpts<View>
) => UseQueryResult<View, ApiError>;
type Write<View, Input> = () => UseMutationResult<View, ApiError, Input>;
type Cancel<View> = Write<View, { executionId: string; expectedVersion: number }>;
export interface ExecutionHooks {
  useAgentExecution: Read<AgentExecutionView>;
  useAgentExecutionResult: Read<AgentExecutionResultView>;
  useAgentExecutionPlugins: Read<ExecutionPluginCatalogView>;
  useTriggerAgentExecution: Write<AgentExecutionView, TriggerAgentExecutionRequest>;
  useCancelAgentExecution: Cancel<AgentExecutionView>;
  useReviseAgentExecutionPlugins: Write<ExecutionPluginCatalogView, ReviseExecutionPluginsRequest>;
  useRuntimeExecution: Read<WorkflowExecutionView>;
  useRuntimeExecutionObservation: Read<WorkflowExecutionObservationView>;
  useRuntimeExecutionResult: Read<WorkflowExecutionResultView>;
  useCancelRuntimeExecution: Cancel<WorkflowExecutionView>;
  useRuntimeExecutionPages(params: { limit: number }): {
    items: WorkflowExecutionView[];
    isLoading: boolean;
    isError: boolean;
    isFetchNextPageError: boolean;
    fetchNextPage(): Promise<unknown>;
    refetch(): Promise<unknown>;
    hasNextPage: boolean;
    isFetching: boolean;
  };
  useSignalRuntimeExecution: Write<
    WorkflowWaitSubscriptionView,
    { executionId: string; body: SignalWorkflowExecutionRequest }
  >;
  useAnswerRuntimeWorkflowQuestion: Write<
    WorkflowWaitSubscriptionView,
    { executionId: string; body: AnswerWorkflowQuestionRequest }
  >;
  useDecideRuntimeHumanTask: Write<
    WorkflowHumanTaskView,
    { humanTaskId: string; body: DecideWorkflowHumanTaskRequest }
  >;
}
export const SessionExecutions = optionalContribution<ExecutionHooks>(
  'session.executions',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.executions.ts',
    { eager: true, import: 'default' }
  )
);
