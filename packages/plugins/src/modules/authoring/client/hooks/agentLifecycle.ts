import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationOptions,
  type UseQueryOptions
} from '@tanstack/react-query';
import type { AgentSpec, WorkflowSpec } from '@keeco/contracts/graph-definition';
import { agentLifecycleApi } from '@keeco/plugins/authoring/client/api/agentLifecycle';
import {
  type Agent,
  type AgentAdmissionResult,
  type AgentAdmissionStatus,
  type AgentConstructionSource,
  type AgentDraft,
  type AgentPluginView,
  type AgentRelease,
  type AgentRevisionSummary,
  type CandidateConfigurationResolution,
  type ConstructionRun,
  type CreateAgentReleaseRequest,
  type DraftEditorDocument,
  type EditorDocument,
  type InstallationConfiguration,
  type StartAgentConstructionRequest,
  type UpdateInstallationConfigurationRequest,
  type ValidationEvidence
} from '@keeco/shared/api/types/agentLifecycle';
import type { ApiError } from '@keeco/shared/api/errors';
import { workflowAuthoring } from '@keeco/shared/pluginUI/workflowAuthoring';
import { skipToken } from '@tanstack/react-query';
const workflowApi = workflowAuthoring?.workflowApi;
import {
  type CompileWorkflowDebugRuntimeRevisionRequest,
  type ImportWorkflowRequest,
  type ImportWorkflowResult,
  type TriggerWorkflowDebugRuntimeExecutionRequest,
  type Workflow,
  type WorkflowApprover,
  type WorkflowAuthoringSnapshot,
  type WorkflowAuthorizationMode,
  type WorkflowAuthorizationModeStatus,
  type WorkflowDebugExecutionAdmission,
  type WorkflowDebugRuntimeRevision,
  type WorkflowDraft,
  type WorkflowEditorDocument
} from '@keeco/shared/api/types/workflow';
import { useAssetDisplay } from '@keeco/shared/assetLocalization';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';

type QueryOptions<T> = Omit<UseQueryOptions<T, ApiError>, 'queryKey' | 'queryFn'>;

export function useAgents(options?: QueryOptions<Agent[]>) {
  const displayAsset = useAssetDisplay();
  return useQuery<Agent[], ApiError>({
    queryKey: queryKeys.agentLifecycle.agents,
    queryFn: agentLifecycleApi.listAgents,
    select: (data) => data.map(displayAsset),
    ...options
  });
}

export function useAgentPlugins(options?: QueryOptions<AgentPluginView[]>) {
  const displayAsset = useAssetDisplay();
  return useQuery<AgentPluginView[], ApiError>({
    queryKey: queryKeys.agentLifecycle.plugins,
    queryFn: agentLifecycleApi.listPlugins,
    select: (data) => data.map(displayAsset),
    ...options
  });
}

export function useSelfAgentPlugins(options?: QueryOptions<AgentPluginView[]>) {
  const displayAsset = useAssetDisplay();
  return useQuery<AgentPluginView[], ApiError>({
    queryKey: queryKeys.agentLifecycle.selfPlugins,
    queryFn: agentLifecycleApi.listSelfPlugins,
    select: (data) => data.map(displayAsset),
    ...options
  });
}

export function useAgentMcpTools(options?: QueryOptions<AgentPluginView[]>) {
  const displayAsset = useAssetDisplay();
  return useQuery<AgentPluginView[], ApiError>({
    queryKey: queryKeys.agentLifecycle.mcpTools,
    queryFn: agentLifecycleApi.listMcpTools,
    select: (data) => data.map(displayAsset),
    ...options
  });
}

export function useAgent(agentId?: string, options?: QueryOptions<Agent>) {
  const displayAsset = useAssetDisplay();
  return useQuery<Agent, ApiError>({
    select: (data) => displayAsset(data),
    ...options,
    queryKey: queryKeys.agentLifecycle.agent(agentId ?? 'none'),
    queryFn: () => agentLifecycleApi.getAgent(requireID(agentId)),
    enabled: Boolean(agentId) && (options?.enabled ?? true)
  });
}

export function useWorkflows(options?: QueryOptions<Workflow[]>) {
  const displayAsset = useAssetDisplay();
  return useQuery<Workflow[], ApiError>({
    queryKey: queryKeys.agentLifecycle.workflows,
    queryFn: workflowApi?.listWorkflows ?? skipToken,
    select: (data) => data.map(displayAsset),
    ...options
  });
}

export function useWorkflowApprovers(
  tenantId: string,
  options?: QueryOptions<{ members: WorkflowApprover[] }>
) {
  return useQuery<{ members: WorkflowApprover[] }, ApiError>({
    ...options,
    queryKey: ['workflow-approvers', tenantId],
    queryFn: workflowApi?.listApprovers ?? skipToken,
    enabled: Boolean(tenantId) && (options?.enabled ?? true)
  });
}

export function useWorkflowAuthorizationMode(
  options?: QueryOptions<WorkflowAuthorizationModeStatus>
) {
  return useQuery<WorkflowAuthorizationModeStatus, ApiError>({
    queryKey: queryKeys.agentLifecycle.workflowAuthorizationMode,
    queryFn: workflowApi?.getAuthorizationMode ?? skipToken,
    ...options
  });
}

export function useUpdateWorkflowAuthorizationMode(
  options?: UseMutationOptions<WorkflowAuthorizationModeStatus, ApiError, WorkflowAuthorizationMode>
) {
  const queryClient = useQueryClient();
  return useMutation<WorkflowAuthorizationModeStatus, ApiError, WorkflowAuthorizationMode>({
    ...options,
    mutationFn: workflowApi?.updateAuthorizationMode,
    onSuccess: async (status, variables, context, mutationContext) => {
      queryClient.setQueryData(queryKeys.agentLifecycle.workflowAuthorizationMode, status);
      await options?.onSuccess?.(status, variables, context, mutationContext);
    }
  });
}

/** Account catalog projected through the current resource memberships. */
export function useSelfWorkflows(options?: QueryOptions<Workflow[]>) {
  const displayAsset = useAssetDisplay();
  return useQuery<Workflow[], ApiError>({
    queryKey: queryKeys.agentLifecycle.selfWorkflows,
    queryFn: workflowApi ? ({ signal }) => workflowApi.listSelfWorkflows(signal) : skipToken,
    select: (data) => data.map(displayAsset),
    ...options
  });
}

export function useWorkflow(workflowId?: string, options?: QueryOptions<Workflow>) {
  const displayAsset = useAssetDisplay();
  return useQuery<Workflow, ApiError>({
    select: (data) => displayAsset(data),
    ...options,
    queryKey: queryKeys.agentLifecycle.workflow(workflowId ?? 'none'),
    queryFn: workflowApi ? () => workflowApi.getWorkflow(requireID(workflowId)) : skipToken,
    enabled: Boolean(workflowId) && (options?.enabled ?? true)
  });
}

export function useRenameWorkflow(
  options?: UseMutationOptions<
    Workflow,
    ApiError,
    { workflowId: string; expectedVersion: number; name: string }
  >
) {
  const queryClient = useQueryClient();
  return useMutation<
    Workflow,
    ApiError,
    { workflowId: string; expectedVersion: number; name: string }
  >({
    ...options,
    mutationFn: ({ workflowId, expectedVersion, name }) =>
      workflowApi?.renameWorkflow(workflowId, { expectedVersion, name }) ??
      Promise.reject(new Error('工作流编辑功能暂不可用')),
    onSuccess: async (workflow, variables, context, mutationContext) => {
      queryClient.setQueryData(queryKeys.agentLifecycle.workflow(workflow.id), workflow);
      queryClient.setQueryData<Workflow[]>(queryKeys.agentLifecycle.workflows, (current) =>
        current?.map((item) => (item.id === workflow.id ? workflow : item))
      );
      await queryClient.invalidateQueries({ queryKey: queryKeys.agentLifecycle.workflows });
      await options?.onSuccess?.(workflow, variables, context, mutationContext);
    }
  });
}

export function useCreateAgent(
  options?: UseMutationOptions<
    Agent,
    ApiError,
    {
      name: import('@keeco/contracts').AssetText;
      spec: AgentSpec;
      boundWorkflowId?: string | null;
      avatarRef?: string | null;
    }
  >
) {
  const queryClient = useQueryClient();
  return useMutation<
    Agent,
    ApiError,
    {
      name: import('@keeco/contracts').AssetText;
      spec: AgentSpec;
      boundWorkflowId?: string | null;
      avatarRef?: string | null;
    }
  >({
    ...options,
    mutationFn: agentLifecycleApi.createAgent,
    onSuccess: async (agent, variables, context, mutationContext) => {
      queryClient.setQueryData(queryKeys.agentLifecycle.agent(agent.id), agent);
      await queryClient.invalidateQueries({ queryKey: queryKeys.agentLifecycle.agents });
      await options?.onSuccess?.(agent, variables, context, mutationContext);
    }
  });
}

export function useCreateWorkflow(
  options?: UseMutationOptions<
    Workflow,
    ApiError,
    { name: import('@keeco/contracts').AssetText; spec: WorkflowSpec }
  >
) {
  const queryClient = useQueryClient();
  return useMutation<
    Workflow,
    ApiError,
    { name: import('@keeco/contracts').AssetText; spec: WorkflowSpec }
  >({
    ...options,
    mutationFn: workflowApi?.createWorkflow,
    onSuccess: async (workflow, variables, context, mutationContext) => {
      queryClient.setQueryData(queryKeys.agentLifecycle.workflow(workflow.id), workflow);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.agentLifecycle.workflows }),
        queryClient.invalidateQueries({ queryKey: queryKeys.agentLifecycle.selfWorkflows })
      ]);
      await options?.onSuccess?.(workflow, variables, context, mutationContext);
    }
  });
}

export function useImportWorkflow(
  options?: UseMutationOptions<ImportWorkflowResult, ApiError, ImportWorkflowRequest>
) {
  const queryClient = useQueryClient();
  return useMutation<ImportWorkflowResult, ApiError, ImportWorkflowRequest>({
    ...options,
    mutationFn: workflowApi?.importWorkflow,
    onSuccess: async (result, variables, context, mutationContext) => {
      if (result.workflow) {
        queryClient.setQueryData(
          queryKeys.agentLifecycle.workflow(result.workflow.id),
          result.workflow
        );
        await queryClient.invalidateQueries({
          queryKey: queryKeys.agentLifecycle.workflows
        });
      }
      await options?.onSuccess?.(result, variables, context, mutationContext);
    }
  });
}

export function useBindAgentWorkflow(
  options?: UseMutationOptions<Agent, ApiError, { agentId: string; workflowId: string }>
) {
  const queryClient = useQueryClient();
  return useMutation<Agent, ApiError, { agentId: string; workflowId: string }>({
    ...options,
    mutationFn: ({ agentId, workflowId }) => agentLifecycleApi.bindWorkflow(agentId, workflowId),
    onSuccess: async (agent, variables, context, mutationContext) => {
      queryClient.setQueryData(queryKeys.agentLifecycle.agent(agent.id), agent);
      await queryClient.invalidateQueries({ queryKey: queryKeys.agentLifecycle.agents });
      await options?.onSuccess?.(agent, variables, context, mutationContext);
    }
  });
}

export function useUnbindAgentWorkflow(
  options?: UseMutationOptions<Agent, ApiError, { agentId: string }>
) {
  const queryClient = useQueryClient();
  return useMutation<Agent, ApiError, { agentId: string }>({
    ...options,
    mutationFn: ({ agentId }) => agentLifecycleApi.unbindWorkflow(agentId),
    onSuccess: async (agent, variables, context, mutationContext) => {
      queryClient.setQueryData(queryKeys.agentLifecycle.agent(agent.id), agent);
      await queryClient.invalidateQueries({ queryKey: queryKeys.agentLifecycle.agents });
      await options?.onSuccess?.(agent, variables, context, mutationContext);
    }
  });
}

export function useWorkflowDraft(workflowId?: string, options?: QueryOptions<WorkflowDraft>) {
  return useQuery<WorkflowDraft, ApiError>({
    ...options,
    queryKey: queryKeys.agentLifecycle.workflowDraft(workflowId ?? 'none'),
    queryFn: workflowApi ? () => workflowApi.getDraft(requireID(workflowId)) : skipToken,
    enabled: Boolean(workflowId) && (options?.enabled ?? true)
  });
}

export function useUpdateWorkflowDraft(
  options?: UseMutationOptions<
    WorkflowDraft,
    ApiError,
    { workflowId: string; expectedVersion: number; spec: WorkflowSpec }
  >
) {
  const queryClient = useQueryClient();
  return useMutation<
    WorkflowDraft,
    ApiError,
    { workflowId: string; expectedVersion: number; spec: WorkflowSpec }
  >({
    ...options,
    mutationFn: ({ workflowId, expectedVersion, spec }) =>
      workflowApi?.updateDraft(workflowId, { expectedVersion, spec }) ??
      Promise.reject(new Error('工作流编辑功能暂不可用')),
    onSuccess: async (draft, variables, context, mutationContext) => {
      queryClient.setQueryData(queryKeys.agentLifecycle.workflowDraft(draft.workflowId), draft);
      await queryClient.invalidateQueries({
        queryKey: queryKeys.agentLifecycle.workflow(draft.workflowId)
      });
      await options?.onSuccess?.(draft, variables, context, mutationContext);
    }
  });
}

export function useWorkflowEditorDocument(
  workflowId?: string,
  options?: QueryOptions<WorkflowEditorDocument>
) {
  return useQuery<WorkflowEditorDocument, ApiError>({
    ...options,
    queryKey: queryKeys.agentLifecycle.workflowEditor(workflowId ?? 'none'),
    queryFn: workflowApi ? () => workflowApi.getEditorDocument(requireID(workflowId)) : skipToken,
    enabled: Boolean(workflowId) && (options?.enabled ?? true)
  });
}

export function useUpdateWorkflowEditorDocument(
  options?: UseMutationOptions<
    WorkflowEditorDocument,
    ApiError,
    {
      workflowId: string;
      expectedVersion: number;
      document: WorkflowEditorDocument['document'];
    }
  >
) {
  const queryClient = useQueryClient();
  return useMutation<
    WorkflowEditorDocument,
    ApiError,
    {
      workflowId: string;
      expectedVersion: number;
      document: WorkflowEditorDocument['document'];
    }
  >({
    ...options,
    mutationFn: ({ workflowId, expectedVersion, document }) =>
      workflowApi?.updateEditorDocument(workflowId, { expectedVersion, document }) ??
      Promise.reject(new Error('工作流编辑功能暂不可用')),
    onSuccess: (editor, variables, context, mutationContext) => {
      queryClient.setQueryData(queryKeys.agentLifecycle.workflowEditor(editor.workflowId), editor);
      options?.onSuccess?.(editor, variables, context, mutationContext);
    }
  });
}

export function useCreateWorkflowDebugSnapshot(
  options?: UseMutationOptions<WorkflowAuthoringSnapshot, ApiError, string>
) {
  return useMutation<WorkflowAuthoringSnapshot, ApiError, string>({
    ...options,
    mutationFn: workflowApi?.createWorkflowDebugSnapshot
  });
}

export function useCompileWorkflowDebugRuntimeRevision(
  options?: UseMutationOptions<
    WorkflowDebugRuntimeRevision,
    ApiError,
    {
      workflowId: string;
      workflowAuthoringSnapshotId: string;
      body?: CompileWorkflowDebugRuntimeRevisionRequest;
    }
  >
) {
  return useMutation<
    WorkflowDebugRuntimeRevision,
    ApiError,
    {
      workflowId: string;
      workflowAuthoringSnapshotId: string;
      body?: CompileWorkflowDebugRuntimeRevisionRequest;
    }
  >({
    ...options,
    mutationFn: ({ workflowId, workflowAuthoringSnapshotId, body }) =>
      workflowApi?.compileWorkflowDebugRuntimeRevision(
        workflowId,
        workflowAuthoringSnapshotId,
        body
      ) ?? Promise.reject(new Error('工作流编辑功能暂不可用'))
  });
}

export function useTriggerWorkflowDebugRuntimeExecution(
  options?: UseMutationOptions<
    WorkflowDebugExecutionAdmission,
    ApiError,
    {
      workflowId: string;
      workflowDebugRuntimeRevisionId: string;
      body: TriggerWorkflowDebugRuntimeExecutionRequest;
    }
  >
) {
  return useMutation<
    WorkflowDebugExecutionAdmission,
    ApiError,
    {
      workflowId: string;
      workflowDebugRuntimeRevisionId: string;
      body: TriggerWorkflowDebugRuntimeExecutionRequest;
    }
  >({
    ...options,
    mutationFn: ({ workflowId, workflowDebugRuntimeRevisionId, body }) =>
      workflowApi?.triggerWorkflowDebugRuntimeExecution(
        workflowId,
        workflowDebugRuntimeRevisionId,
        body
      ) ?? Promise.reject(new Error('工作流编辑功能暂不可用'))
  });
}

export function useAgentDraft(agentId?: string, options?: QueryOptions<AgentDraft>) {
  return useQuery<AgentDraft, ApiError>({
    ...options,
    queryKey: queryKeys.agentLifecycle.draft(agentId ?? 'none'),
    queryFn: () => agentLifecycleApi.getDraft(requireID(agentId)),
    enabled: Boolean(agentId) && (options?.enabled ?? true)
  });
}

export function useAgentEditorDocument(
  agentId?: string,
  options?: QueryOptions<DraftEditorDocument>
) {
  return useQuery<DraftEditorDocument, ApiError>({
    ...options,
    queryKey: queryKeys.agentLifecycle.editor(agentId ?? 'none'),
    queryFn: () => agentLifecycleApi.getEditorDocument(requireID(agentId)),
    enabled: Boolean(agentId) && (options?.enabled ?? true)
  });
}

export function useAgentConstructionRun(
  agentId?: string,
  runId?: string,
  options?: QueryOptions<ConstructionRun>
) {
  return useQuery<ConstructionRun, ApiError>({
    ...options,
    queryKey: queryKeys.agentLifecycle.construction(agentId ?? 'none', runId ?? 'none'),
    queryFn: () => agentLifecycleApi.getConstruction(requireID(agentId), requireID(runId)),
    enabled: Boolean(agentId && runId) && (options?.enabled ?? true),
    refetchInterval:
      options?.refetchInterval ??
      ((query) =>
        query.state.data && isConstructionTerminal(query.state.data.status) ? false : 1500)
  });
}

export function useAgentConstructionRuns(
  agentId?: string,
  sourceKind: AgentConstructionSource['kind'] = 'git',
  options?: QueryOptions<ConstructionRun[]>
) {
  return useQuery<ConstructionRun[], ApiError>({
    ...options,
    queryKey: queryKeys.agentLifecycle.constructions(agentId ?? 'none', sourceKind),
    queryFn: () => agentLifecycleApi.listConstructions(requireID(agentId), sourceKind),
    enabled: Boolean(agentId) && (options?.enabled ?? true)
  });
}

export function useCandidateConfiguration(
  agentId?: string,
  candidateId?: string,
  options?: QueryOptions<CandidateConfigurationResolution>
) {
  return useQuery<CandidateConfigurationResolution, ApiError>({
    ...options,
    queryKey: queryKeys.agentLifecycle.candidateConfiguration(
      agentId ?? 'none',
      candidateId ?? 'none'
    ),
    queryFn: () =>
      agentLifecycleApi.getCandidateConfiguration(requireID(agentId), requireID(candidateId)),
    enabled: Boolean(agentId && candidateId) && (options?.enabled ?? true)
  });
}

export function useResolveCandidateConfiguration(
  options?: UseMutationOptions<
    CandidateConfigurationResolution,
    ApiError,
    { agentId: string; candidateId: string }
  >
) {
  const queryClient = useQueryClient();
  return useMutation<
    CandidateConfigurationResolution,
    ApiError,
    { agentId: string; candidateId: string }
  >({
    ...options,
    mutationFn: ({ agentId, candidateId }) =>
      agentLifecycleApi.resolveCandidateConfiguration(agentId, candidateId),
    onSuccess: async (configuration, variables, context, mutationContext) => {
      queryClient.setQueryData(
        queryKeys.agentLifecycle.candidateConfiguration(
          configuration.agentId,
          configuration.candidateId
        ),
        configuration
      );
      await options?.onSuccess?.(configuration, variables, context, mutationContext);
    }
  });
}

export function useAgentRevisions(
  agentId?: string,
  options?: QueryOptions<AgentRevisionSummary[]>
) {
  return useQuery<AgentRevisionSummary[], ApiError>({
    ...options,
    queryKey: queryKeys.agentLifecycle.revisions(agentId ?? 'none'),
    queryFn: () => agentLifecycleApi.listRevisions(requireID(agentId)),
    enabled: Boolean(agentId) && (options?.enabled ?? true)
  });
}

export function useAgentEvidence(
  agentId?: string,
  candidateId?: string,
  options?: QueryOptions<ValidationEvidence[]>
) {
  return useQuery<ValidationEvidence[], ApiError>({
    ...options,
    queryKey: queryKeys.agentLifecycle.evidence(agentId ?? 'none', candidateId ?? 'none'),
    queryFn: () => agentLifecycleApi.listEvidence(requireID(agentId), requireID(candidateId)),
    enabled: Boolean(agentId && candidateId) && (options?.enabled ?? true)
  });
}

export function useAgentAdmissionStatus(
  agentId?: string,
  candidateId?: string,
  options?: QueryOptions<AgentAdmissionStatus>
) {
  return useQuery<AgentAdmissionStatus, ApiError>({
    ...options,
    queryKey: queryKeys.agentLifecycle.admission(agentId ?? 'none', candidateId ?? 'none'),
    queryFn: () => agentLifecycleApi.getAdmissionStatus(requireID(agentId), requireID(candidateId)),
    enabled: Boolean(agentId && candidateId) && (options?.enabled ?? true)
  });
}

export function useAgentReleases(agentId?: string, options?: QueryOptions<AgentRelease[]>) {
  return useQuery<AgentRelease[], ApiError>({
    ...options,
    queryKey: queryKeys.agentLifecycle.releases(agentId ?? 'none'),
    queryFn: () => agentLifecycleApi.listReleases(requireID(agentId)),
    enabled: Boolean(agentId) && (options?.enabled ?? true)
  });
}

export function useUpdateAgentDraft(
  options?: UseMutationOptions<
    AgentDraft,
    ApiError,
    {
      agentId: string;
      expectedVersion: number;
      spec: AgentSpec;
      /** T1 unified save: undefined leaves the field alone, null clears it. */
      boundWorkflowId?: string | null;
      avatarRef?: string | null;
    }
  >
) {
  const queryClient = useQueryClient();
  return useMutation<
    AgentDraft,
    ApiError,
    {
      agentId: string;
      expectedVersion: number;
      spec: AgentSpec;
      boundWorkflowId?: string | null;
      avatarRef?: string | null;
    }
  >({
    ...options,
    mutationFn: ({ agentId, expectedVersion, spec, boundWorkflowId, avatarRef }) =>
      agentLifecycleApi.updateDraft(agentId, {
        expectedVersion,
        spec,
        ...(boundWorkflowId !== undefined ? { boundWorkflowId } : {}),
        ...(avatarRef !== undefined ? { avatarRef } : {})
      }),
    onSuccess: async (draft, variables, context, mutationContext) => {
      queryClient.setQueryData(queryKeys.agentLifecycle.draft(draft.agentId), draft);
      await queryClient.invalidateQueries({
        queryKey: queryKeys.agentLifecycle.agent(draft.agentId)
      });
      await options?.onSuccess?.(draft, variables, context, mutationContext);
    }
  });
}

export function useInstallationConfiguration(
  installationId?: string,
  environmentId = 'production',
  options?: QueryOptions<InstallationConfiguration>
) {
  return useQuery<InstallationConfiguration, ApiError>({
    ...options,
    queryKey: queryKeys.agentLifecycle.installationConfiguration(
      installationId ?? 'none',
      environmentId
    ),
    queryFn: () =>
      agentLifecycleApi.getInstallationConfiguration(requireID(installationId), environmentId),
    enabled: Boolean(installationId) && (options?.enabled ?? true)
  });
}

export function useUpdateInstallationConfiguration(
  options?: UseMutationOptions<
    InstallationConfiguration,
    ApiError,
    { installationId: string; body: UpdateInstallationConfigurationRequest }
  >
) {
  const queryClient = useQueryClient();
  return useMutation<
    InstallationConfiguration,
    ApiError,
    { installationId: string; body: UpdateInstallationConfigurationRequest }
  >({
    ...options,
    mutationFn: ({ installationId, body }) =>
      agentLifecycleApi.updateInstallationConfiguration(installationId, body),
    onSuccess: async (configuration, variables, context, mutationContext) => {
      queryClient.setQueryData(
        queryKeys.agentLifecycle.installationConfiguration(
          configuration.installationId,
          configuration.environmentId
        ),
        configuration
      );
      await options?.onSuccess?.(configuration, variables, context, mutationContext);
    }
  });
}

export function useUpdateAgentEditorDocument(
  options?: UseMutationOptions<
    DraftEditorDocument,
    ApiError,
    { agentId: string; expectedVersion: number; document: EditorDocument }
  >
) {
  const queryClient = useQueryClient();
  return useMutation<
    DraftEditorDocument,
    ApiError,
    { agentId: string; expectedVersion: number; document: EditorDocument }
  >({
    ...options,
    mutationFn: ({ agentId, expectedVersion, document }) =>
      agentLifecycleApi.updateEditorDocument(agentId, { expectedVersion, document }),
    onSuccess: (editor, variables, context, mutationContext) => {
      queryClient.setQueryData(queryKeys.agentLifecycle.editor(editor.agentId), editor);
      options?.onSuccess?.(editor, variables, context, mutationContext);
    }
  });
}

// The legacy agent debug compile hooks (useCreateAgentDebugSnapshot /
// useCompileAgentDebugRuntimeRevision / useTriggerAgentDebugRuntimeExecution)
// were retired with their consumer-free server chain; agent debug
// conversations now run through the unified session debug surface.

export function useStartAgentConstruction(
  options?: UseMutationOptions<
    ConstructionRun,
    ApiError,
    { agentId: string; body: StartAgentConstructionRequest }
  >
) {
  const queryClient = useQueryClient();
  return useMutation<
    ConstructionRun,
    ApiError,
    { agentId: string; body: StartAgentConstructionRequest }
  >({
    ...options,
    mutationFn: ({ agentId, body }) => agentLifecycleApi.startConstruction(agentId, body),
    onSuccess: async (run, variables, context, mutationContext) => {
      queryClient.setQueryData(queryKeys.agentLifecycle.construction(run.agentId, run.id), run);
      await queryClient.invalidateQueries({
        queryKey: queryKeys.agentLifecycle.constructions(
          run.agentId,
          run.sourceKind ?? variables.body.source.kind
        )
      });
      await options?.onSuccess?.(run, variables, context, mutationContext);
    }
  });
}

export function useStartAgentValidation(
  options?: UseMutationOptions<
    ValidationEvidence[],
    ApiError,
    { agentId: string; candidateId: string }
  >
) {
  const queryClient = useQueryClient();
  return useMutation<ValidationEvidence[], ApiError, { agentId: string; candidateId: string }>({
    ...options,
    mutationFn: ({ agentId, candidateId }) =>
      agentLifecycleApi.startValidation(agentId, candidateId),
    onSuccess: async (evidence, variables, context, mutationContext) => {
      queryClient.setQueryData(
        queryKeys.agentLifecycle.evidence(variables.agentId, variables.candidateId),
        evidence
      );
      await queryClient.invalidateQueries({
        queryKey: queryKeys.agentLifecycle.admission(variables.agentId, variables.candidateId)
      });
      await options?.onSuccess?.(evidence, variables, context, mutationContext);
    }
  });
}

export function useRequestAgentAdmission(
  options?: UseMutationOptions<
    AgentAdmissionResult,
    ApiError,
    { agentId: string; candidateId: string }
  >
) {
  const queryClient = useQueryClient();
  return useMutation<AgentAdmissionResult, ApiError, { agentId: string; candidateId: string }>({
    ...options,
    mutationFn: ({ agentId, candidateId }) =>
      agentLifecycleApi.requestAdmission(agentId, candidateId),
    onSuccess: async (result, variables, context, mutationContext) => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.agentLifecycle.admission(variables.agentId, variables.candidateId)
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.agentLifecycle.revisions(variables.agentId)
        })
      ]);
      await options?.onSuccess?.(result, variables, context, mutationContext);
    }
  });
}

export function useCreateAgentRelease(
  options?: UseMutationOptions<
    AgentRelease,
    ApiError,
    { agentId: string; body: CreateAgentReleaseRequest }
  >
) {
  const queryClient = useQueryClient();
  return useMutation<AgentRelease, ApiError, { agentId: string; body: CreateAgentReleaseRequest }>({
    ...options,
    mutationFn: ({ agentId, body }) => agentLifecycleApi.createRelease(agentId, body),
    onSuccess: async (release, variables, context, mutationContext) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.agentLifecycle.agents });
      await queryClient.invalidateQueries({ queryKey: queryKeys.agentCenter.tenantAll });
      await queryClient.invalidateQueries({
        queryKey: queryKeys.agentLifecycle.releases(release.agentId)
      });
      await options?.onSuccess?.(release, variables, context, mutationContext);
    }
  });
}

function requireID(value?: string) {
  if (!value) throw new Error('Agent Lifecycle resource ID is required.');
  return value;
}

function isConstructionTerminal(status: ConstructionRun['status']) {
  return ['succeeded', 'needs_resolution', 'blocked', 'cancelled', 'failed_permanent'].includes(
    status
  );
}
