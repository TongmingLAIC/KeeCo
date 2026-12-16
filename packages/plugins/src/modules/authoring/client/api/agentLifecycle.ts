import type { AgentSpec } from '@keeco/contracts/graph-definition';
import {
  apiCommand,
  apiGet,
  apiQuery,
  apiRemove,
  apiRequest,
  apiUpdate,
  apiUpsert
} from '@keeco/shared/api/client';
import {
  type WorkflowSecurityMaterial,
  type Agent,
  type AgentDeletionCounts,
  type AgentDeletionSummary,
  type AgentDraft,
  type AuthorizationGroup,
  type EditorDocument,
  type DraftEditorDocument,
  type AgentConstructionSource,
  type StartAgentConstructionRequest,
  type ConstructionRun,
  type CandidateConfigurationResolution,
  type ConstructionOutputBatch,
  type BuildEnvironmentDiagnostics,
  type ValidationEvidence,
  type PluginProviderSelection,
  type AgentPluginView,
  type PluginResolution,
  type AgentAdmissionStatus,
  type AgentAdmissionResult,
  type AgentRevision,
  type AgentRevisionSummary,
  type AgentRelease,
  type AgentPersonalUseActivation,
  type CreateAgentReleaseRequest,
  type AgentReleaseRevocation,
  type InstallationConfiguration,
  type UpdateInstallationConfigurationRequest
} from '@keeco/shared/api/types/agentLifecycle';

export const agentLifecycleApi = {
  getWorkflowSecurityMaterials: () =>
    apiGet<{ materials: WorkflowSecurityMaterial[] }>('/api/v1/workflow-materials/security'),
  listAgents: () => apiQuery<Agent[]>('/api/v1/agents'),
  listMcpTools: async () =>
    (await apiQuery<{ data: AgentPluginView[] }>('/api/v1/agents/mcp-tools')).data,
  listPlugins: async () => (await apiQuery<{ data: AgentPluginView[] }>('/api/v1/plugins')).data,
  listSelfPlugins: async () =>
    (await apiQuery<{ data: AgentPluginView[] }>('/api/self/v1/plugins')).data,
  createAgent: (body: {
    name: import('@keeco/contracts').AssetText;
    i18n?: import('@keeco/contracts').AssetI18n;
    spec: AgentSpec;
    /** T1: initial binding/avatar ride inside the create trio — no follow-up bind. */
    boundWorkflowId?: string | null;
    avatarRef?: string | null;
  }) => apiCommand<Agent>('/api/v1/agents', body),
  /** ✦ AI 自动创建: suggestions only — the caller backfills the form, never persists. */
  authoringAssist: (
    body: import('@keeco/contracts').AgentAuthoringAssistRequest,
    options?: { signal?: AbortSignal | null }
  ) =>
    apiCommand<import('@keeco/contracts').AgentAuthoringAssistResponse>(
      '/api/v1/agents/authoring-assist',
      body,
      options
    ),
  getAgent: (agentId: string) =>
    apiQuery<Agent>('/api/v1/agents/detail', { query: { agentId: agentId } }),
  getDeletionPreview: (agentId: string) =>
    apiQuery<AgentDeletionCounts>('/api/v1/agents/deletion-preview', {
      query: { agentId: agentId }
    }),
  /** Server requires confirm=true; without it the route answers 409 with the preview counts. */
  deleteAgent: (agentId: string) =>
    apiRequest<AgentDeletionSummary>('/api/v1/agents', {
      method: 'DELETE',
      query: { agentId: agentId, confirm: 'true' }
    }),
  bindWorkflow: (agentId: string, workflowId: string) =>
    apiUpsert<Agent>(
      '/api/v1/agents/bound-workflow/upsert',
      {
        workflowId
      },
      { query: { agentId: agentId } }
    ),
  unbindWorkflow: (agentId: string) =>
    apiRemove<Agent>('/api/v1/agents/bound-workflow/delete', {
      query: { agentId: agentId }
    }),
  getDraft: (agentId: string) =>
    apiQuery<AgentDraft>('/api/v1/agents/draft', { query: { agentId: agentId } }),
  updateDraft: (
    agentId: string,
    body: {
      expectedVersion: number;
      spec: AgentSpec;
      /** T1 unified save: undefined leaves the field alone, null clears it. */
      boundWorkflowId?: string | null;
      avatarRef?: string | null;
    }
  ) =>
    apiUpdate<AgentDraft>('/api/v1/agents/draft/update', body, {
      query: { agentId: agentId }
    }),
  getEditorDocument: async (agentId: string) =>
    normalizeEditorDocument(
      await apiQuery<DraftEditorDocument>('/api/v1/agents/draft/editor-document', {
        query: { agentId: agentId }
      })
    ),
  updateEditorDocument: (
    agentId: string,
    body: { expectedVersion: number; document: EditorDocument }
  ) =>
    apiUpdate<DraftEditorDocument>('/api/v1/agents/draft/editor-document/update', body, {
      query: { agentId: agentId }
    }),
  startConstruction: (agentId: string, body: StartAgentConstructionRequest) =>
    apiCommand<ConstructionRun>('/api/v1/agents/construction-runs', body, {
      query: { agentId: agentId }
    }),
  listConstructions: (
    agentId: string,
    sourceKind?: AgentConstructionSource['kind'],
    limit = 20
  ) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (sourceKind) query.set('sourceKind', sourceKind);
    return apiCommand<ConstructionRun[]>('/api/v1/agents/construction-runs/list', undefined, {
      query: { ...Object.fromEntries(query), agentId }
    });
  },
  getConstruction: (agentId: string, runId: string) =>
    apiQuery<ConstructionRun>('/api/v1/agents/construction-runs/detail', {
      query: { agentId: agentId, runId: runId }
    }),
  getCandidateConfiguration: (agentId: string, candidateId: string) =>
    apiCommand<CandidateConfigurationResolution>(
      '/api/v1/agents/candidates/configuration-resolution/detail',
      undefined,
      { query: { agentId: agentId, candidateId: candidateId } }
    ),
  resolveCandidateConfiguration: (agentId: string, candidateId: string) =>
    apiCommand<CandidateConfigurationResolution>(
      '/api/v1/agents/candidates/configuration-resolution',
      {},
      { query: { agentId: agentId, candidateId: candidateId } }
    ),
  getConstructionOutput: (agentId: string, runId: string, after = 0) =>
    apiQuery<ConstructionOutputBatch>('/api/v1/agents/construction-runs/output', {
      query: { agentId, runId, after }
    }),
  diagnoseBuildEnvironment: () =>
    apiCommand<BuildEnvironmentDiagnostics>('/api/v1/build-environment/diagnostics', {}),
  listEvidence: (agentId: string, candidateId: string) =>
    apiQuery<ValidationEvidence[]>('/api/v1/agents/candidates/evidence', {
      query: { agentId: agentId, candidateId: candidateId }
    }),
  resolveCandidatePlugins: (
    agentId: string,
    candidateId: string,
    selections: PluginProviderSelection[]
  ) =>
    apiCommand<PluginResolution[]>(
      '/api/v1/agents/candidates/plugin-resolutions',
      { selections },
      { query: { agentId: agentId, candidateId: candidateId } }
    ),
  startValidation: (agentId: string, candidateId: string) =>
    apiCommand<ValidationEvidence[]>(
      '/api/v1/agents/candidates/validations',
      {},
      { query: { agentId: agentId, candidateId: candidateId } }
    ),
  getAdmissionStatus: (agentId: string, candidateId: string) =>
    apiQuery<AgentAdmissionStatus>('/api/v1/agents/candidates/admission', {
      query: { agentId: agentId, candidateId: candidateId }
    }),
  requestAdmission: (agentId: string, candidateId: string) =>
    apiCommand<AgentAdmissionResult>(
      '/api/v1/agents/candidates/admission-decisions',
      {},
      { query: { agentId: agentId, candidateId: candidateId } }
    ),
  listRevisions: (agentId: string) =>
    apiQuery<AgentRevisionSummary[]>('/api/v1/agents/revisions', {
      query: { agentId: agentId }
    }),
  getRevision: (agentId: string, revisionDigest: string) =>
    apiQuery<AgentRevision>('/api/v1/agents/revisions/detail', {
      query: { agentId: agentId, revisionDigest: revisionDigest }
    }),
  listReleases: (agentId: string) =>
    apiQuery<AgentRelease[]>('/api/v1/agents/releases', {
      query: { agentId: agentId }
    }),
  createRelease: (agentId: string, body: CreateAgentReleaseRequest) =>
    apiCommand<AgentRelease>('/api/v1/agents/releases', body, {
      query: { agentId: agentId }
    }),
  installRelease: (agentId: string, releaseId: string) =>
    apiCommand<{ id: string; agentId: string; releaseId: string }>('/api/v1/agent-installations', {
      agentId,
      releaseId
    }),
  /**
   * T7 用于会话 / 更新使用配置: mint the caller's OWN private (audience
   * 'personal') release from an admitted revision and pin the installation to
   * it — one action, no store listing. Re-running with the same revision
   * replays; a new revision moves the pin for future submissions.
   */
  activatePersonalUse: (agentId: string, revisionId: string) =>
    apiCommand<AgentPersonalUseActivation>('/api/v1/agents/personal-use-activation', {
      agentId,
      revisionId
    }),
  /**
   * T7 instant A2A deactivation: the runtime exposure switch. Disabling takes
   * effect on the next card listing / read-card / submit; in-flight runs keep
   * their sealed bindings.
   */
  setAgentA2AEnabled: (agentId: string, enabled: boolean) =>
    apiCommand<{ agentId: string; a2aEnabled: boolean }>('/api/v1/agents/a2a-settings', {
      agentId,
      enabled
    }),
  revokeRelease: (
    agentId: string,
    releaseId: string,
    body: { reasonCode: string; idempotencyKey: string }
  ) =>
    apiCommand<AgentReleaseRevocation>('/api/v1/agents/releases/revocations', body, {
      query: { agentId: agentId, releaseId: releaseId }
    }),
  getInstallationConfiguration: (installationId: string, environmentId = 'production') =>
    apiQuery<InstallationConfiguration>('/api/v1/agent-installations/configuration', {
      query: { environmentId, installationId: installationId }
    }),
  updateInstallationConfiguration: (
    installationId: string,
    body: UpdateInstallationConfigurationRequest
  ) =>
    apiUpsert<InstallationConfiguration>('/api/v1/agent-installations/configuration/upsert', body, {
      query: { installationId: installationId }
    })
};

function normalizeEditorDocument(editor: DraftEditorDocument): DraftEditorDocument {
  const document = editor.document;
  return {
    ...editor,
    document: {
      ...document,
      nodeViews: Array.isArray(document.nodeViews) ? document.nodeViews : [],
      collapsedGroupIds: Array.isArray(document.collapsedGroupIds)
        ? document.collapsedGroupIds
        : [],
      nodeGroups: Array.isArray(document.nodeGroups)
        ? document.nodeGroups.filter(
            (group): group is AuthorizationGroup =>
              Boolean(group) &&
              group.kind === 'ucp_dap_authorization' &&
              typeof group.id === 'string' &&
              Array.isArray(group.nodeIds) &&
              typeof group.entryNodeId === 'string' &&
              typeof group.exitNodeId === 'string' &&
              typeof group.x === 'number' &&
              typeof group.y === 'number'
          )
        : [],
      selectedElementIds: Array.isArray(document.selectedElementIds)
        ? document.selectedElementIds
        : []
    }
  };
}
export type {
  WorkflowSecurityMaterial,
  Agent,
  AgentDeletionCounts,
  AgentDeletionSummary,
  AgentDraft,
  EditorNodeView,
  EditorViewport,
  EditorPanelState,
  AuthorizationGroup,
  EditorDocument,
  DraftEditorDocument,
  AgentConstructionSource,
  StartAgentConstructionRequest,
  ConstructionRunStatus,
  ConstructionResolutionItem,
  ConstructionRun,
  ArtifactInspectionCheck,
  ArtifactInspectionReport,
  CandidateConfigurationDependencyKind,
  CandidateConfigurationDependency,
  CandidateConfigurationModel,
  CandidateConfigurationPlugin,
  CandidateConfigurationTool,
  CandidateConfigurationResolution,
  ConstructionOutputChunk,
  ConstructionOutputBatch,
  BuildEnvironmentDiagnostics,
  ValidationEvidence,
  ValidationFinding,
  PackageProviderSelection,
  PluginProviderSelection,
  AgentPluginView,
  PluginResolution,
  AdmissionRequirement,
  AdmissionWaiver,
  AgentAdmissionStatus,
  AgentAdmissionDecision,
  AgentAdmissionResult,
  AgentRevision,
  AgentRevisionSummary,
  AgentReleaseChannel,
  AgentReleaseAudience,
  AgentRelease,
  AgentPersonalUseActivation,
  CreateAgentReleaseRequest,
  AgentReleaseRevocation,
  InstallationConfigurationBinding,
  InstallationOperatorConfigDeclaration,
  InstallationConfiguration,
  UpdateInstallationConfigurationRequest
} from '@keeco/shared/api/types/agentLifecycle';
