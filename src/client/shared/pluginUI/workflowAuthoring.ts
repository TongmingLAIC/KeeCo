import { optionalContribution } from './discovery';
import type { AssetText, AssetI18n } from '@keeco/contracts';
import type { WorkflowInstallation } from '@keeco/shared/api/types/workflowInstallations';
import type {
  WorkflowApprover,
  WorkflowAuthorizationMode,
  WorkflowAuthorizationModeStatus,
  Workflow,
  WorkflowDraft,
  WorkflowEditorDocument,
  WorkflowAuthoringSnapshot,
  WorkflowReleaseChannel,
  WorkflowProductionCandidateResult,
  WorkflowProductionValidationEvidence,
  WorkflowProductionAdmissionResult,
  WorkflowProductionRelease,
  WorkflowProductionRevision,
  WorkflowProductionReleasePublication,
  CompileWorkflowDebugRuntimeRevisionRequest,
  WorkflowDebugRuntimeRevision,
  TriggerWorkflowDebugRuntimeExecutionRequest,
  WorkflowDebugExecutionAdmission,
  ImportWorkflowRequest,
  ImportWorkflowResult
} from '@keeco/shared/api/types/workflow';
import type {
  PluginProviderSelection,
  PluginResolution
} from '@keeco/shared/api/types/agentLifecycle';
import type { WorkflowSpec } from '@keeco/contracts/graph-definition';

export interface WorkflowAuthoring {
  workflowApi: {
    listApprovers: () => Promise<{
      members: WorkflowApprover[];
    }>;
    listWorkflows: () => Promise<Workflow[]>;
    listSelfWorkflows: (signal?: AbortSignal) => Promise<Workflow[]>;
    getAuthorizationMode: () => Promise<WorkflowAuthorizationModeStatus>;
    updateAuthorizationMode: (
      mode: WorkflowAuthorizationMode
    ) => Promise<WorkflowAuthorizationModeStatus>;
    createWorkflow: (body: {
      name: AssetText;
      i18n?: AssetI18n;
      spec: WorkflowSpec;
    }) => Promise<Workflow>;
    importWorkflow: (body: ImportWorkflowRequest) => Promise<ImportWorkflowResult>;
    getWorkflow: (workflowId: string) => Promise<Workflow>;
    renameWorkflow: (
      workflowId: string,
      body: {
        expectedVersion: number;
        name: string;
      }
    ) => Promise<Workflow>;
    getDraft: (workflowId: string) => Promise<WorkflowDraft>;
    updateDraft: (
      workflowId: string,
      body: {
        expectedVersion: number;
        spec: WorkflowSpec;
      }
    ) => Promise<WorkflowDraft>;
    getEditorDocument: (workflowId: string) => Promise<WorkflowEditorDocument>;
    updateEditorDocument: (
      workflowId: string,
      body: {
        expectedVersion: number;
        document: WorkflowEditorDocument['document'];
      }
    ) => Promise<WorkflowEditorDocument>;
    createWorkflowDebugSnapshot: (workflowId: string) => Promise<WorkflowAuthoringSnapshot>;
    compileWorkflowDebugRuntimeRevision: (
      workflowId: string,
      workflowAuthoringSnapshotId: string,
      body?: CompileWorkflowDebugRuntimeRevisionRequest
    ) => Promise<WorkflowDebugRuntimeRevision>;
    triggerWorkflowDebugRuntimeExecution: (
      workflowId: string,
      workflowDebugRuntimeRevisionId: string,
      body: TriggerWorkflowDebugRuntimeExecutionRequest
    ) => Promise<WorkflowDebugExecutionAdmission>;
    createProductionCandidate: (workflowId: string) => Promise<WorkflowProductionCandidateResult>;
    resolveCandidatePlugins: (
      workflowId: string,
      candidateId: string,
      selections: PluginProviderSelection[]
    ) => Promise<
      (Omit<PluginResolution, 'agentId'> & {
        workflowId: string;
      })[]
    >;
    validateProductionCandidate: (
      workflowId: string,
      candidateId: string
    ) => Promise<WorkflowProductionValidationEvidence[]>;
    admitProductionCandidate: (
      workflowId: string,
      candidateId: string
    ) => Promise<WorkflowProductionAdmissionResult>;
    createProductionRelease: (
      workflowId: string,
      body: {
        revisionId: string;
        channel: WorkflowReleaseChannel;
        releaseNotes: string;
        i18n?: AssetI18n | undefined;
        rolloutConstraints: string[];
        environmentId: string;
        executionMode?: 'auto' | 'sandbox' | 'platform' | 'external';
        providerId?: string;
        externalRouteRef?: string;
      }
    ) => Promise<WorkflowProductionReleasePublication>;
    listProductionReleases: (workflowId: string) => Promise<WorkflowProductionRelease[]>;
    revokeProductionRelease: (
      workflowId: string,
      releaseId: string,
      reasonCode: string
    ) => Promise<{
      id: string;
      workflowId: string;
      releaseId: string;
      reasonCode: string;
    }>;
    getProductionRevision(
      workflowId: string,
      revisionId: string
    ): Promise<WorkflowProductionRevision & { canonicalSpec: WorkflowSpec }>;
  };
  workflowInstallationApi: {
    runContract(row: WorkflowInstallation): Promise<{
      installation: WorkflowInstallation;
      spec: WorkflowSpec;
    }>;
  };
}

export const workflowAuthoring = optionalContribution<WorkflowAuthoring>(
  'workflow.authoring',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/workflow.authoring.ts',
    { eager: true, import: 'default' }
  )
);
