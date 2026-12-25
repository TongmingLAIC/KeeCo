import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { useState, type ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { AgentDebugConversationContext } from '@keeco/shared/pluginUI/agentDebug';
import { ApiError, selfModelsApi } from '@keeco/shared/api';
import { agentLifecycleApi } from '@keeco/plugins/authoring/client/api/agentLifecycle';
import { type AgentPluginView } from '@keeco/shared/api/types/agentLifecycle';
import type { AgentSpec, NativeNodeKind, WorkflowSpec } from '@keeco/contracts/graph-definition';
import {
  createCatalogNode,
  createInitialAgentSpec,
  createInitialWorkflowSpec,
  createRunnableWorkflowSpec,
  createRunnableAgentSpec
} from '@keeco/plugins/authoring/client/agentWorkflow/model/agentDraftFactory';
import AgentWorkbenchPage, {
  resolveAgentWorkbenchKind,
  resolveAgentWorkbenchMode
} from './AgentWorkbenchPage';

beforeEach(() => {
  vi.spyOn(agentLifecycleApi, 'listMcpTools').mockResolvedValue([]);
});

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { id: 'author', tenantId: 'personal' } })
}));

const renderSessionConversation = vi.hoisted(() => vi.fn());

// The authoring surface reads/writes the react-query cache (agent lifecycle
// queries, debug rails); the page router mounts inside one client.
const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
});

const conversationalSpec = createRunnableAgentSpec({
  key: 'support-agent',
  name: '支持智能体',
  goal: '回答支持问题',
  sandbox: false,
  modelId: 'sophnet/qwen3.5-flash',
  modelCatalogId: 'K8UcMDe4FpQW',
  modelRevisionDigest: `sha256:${'a'.repeat(64)}`
});

const conversationalWorkflowSpec = createRunnableWorkflowSpec({
  key: 'support-workflow',
  name: '支持工作流',
  goal: '回答支持问题',
  sandbox: false,
  modelId: 'sophnet/qwen3.5-flash',
  modelCatalogId: 'K8UcMDe4FpQW',
  modelRevisionDigest: `sha256:${'a'.repeat(64)}`
});

const customAgentSpec = createInitialAgentSpec({
  key: 'custom-agent',
  name: '自定义智能体',
  goal: '自定义编排',
  sandbox: false
});

const customSpec = createInitialWorkflowSpec({
  key: 'custom-workflow',
  name: '自定义编排',
  goal: '自定义编排',
  sandbox: false
});
const customPrompt = createCatalogNode('Prompt', 'compose-answer');
customSpec.graph.nodes = [customSpec.graph.nodes[0]!, customPrompt, customSpec.graph.nodes[1]!];
customSpec.graph.controlEdges = [
  {
    from: { nodeId: 'start', port: 'success' },
    to: { nodeId: customPrompt.id, port: 'control' }
  },
  {
    from: { nodeId: customPrompt.id, port: 'success' },
    to: { nodeId: 'end', port: 'control' }
  }
];

const mutation = {
  isPending: false,
  mutateAsync: vi.fn()
};
const renameWorkflowMutation = {
  isPending: false,
  mutateAsync: vi.fn()
};
const observeCanvasResources = vi.fn();
const updateEditorMutation = vi.fn();
const selfModelsRefetch = vi.fn();
const pluginProjectsRefetch = vi.fn();
const skillProjectsRefetch = vi.fn();
const workflowsQueryOptions = vi.fn();
const pluginProjectsQueryOptions = vi.fn();
const skillProjectsQueryOptions = vi.fn();
let updateEditorError: Error | undefined;

function useUpdateEditorDocumentMock() {
  const [isPending, setIsPending] = useState(false);
  return {
    isPending,
    mutateAsync: (variables: unknown) => {
      updateEditorMutation(variables);
      setIsPending(true);
      return new Promise((resolve, reject) => {
        window.setTimeout(() => {
          setIsPending(false);
          if (updateEditorError) {
            reject(updateEditorError);
            return;
          }
          resolve(editorQueryResult.data);
        }, 10);
      });
    }
  };
}

const projectQueryResult = {
  data: { id: 'project-1', name: '支持智能体', version: 1 },
  isLoading: false,
  error: null,
  refetch: vi.fn()
};

function buildDraftData<T extends AgentSpec | WorkflowSpec>(spec: T) {
  return {
    id: 'draft-1',
    agentId: 'project-1',
    workflowId: 'project-1',
    spec,
    digest: `sha256:${'1'.repeat(64)}`,
    version: 3
  };
}

const draftQueryResult = {
  data: buildDraftData(conversationalSpec),
  isLoading: false,
  error: null,
  refetch: vi.fn()
};

const workflowDraftQueryResult = {
  data: buildDraftData(conversationalWorkflowSpec),
  isLoading: false,
  error: null,
  refetch: vi.fn()
};

const editorQueryResult = {
  data: {
    id: 'editor-1',
    agentId: 'project-1',
    draftId: 'draft-1',
    document: {
      nodeViews: [
        { nodeId: 'start', x: 72, y: 72, width: 224, height: 104 },
        { nodeId: 'model-call', x: 360, y: 72, width: 224, height: 104 },
        { nodeId: 'output', x: 648, y: 72, width: 224, height: 104 },
        { nodeId: 'end', x: 936, y: 72, width: 224, height: 104 }
      ],
      viewport: { x: 24, y: 40, zoom: 1 },
      collapsedGroupIds: [],
      selectedElementIds: [],
      panel: { activePanel: 'node', leftCollapsed: false, rightCollapsed: false }
    },
    viewDigest: `sha256:${'2'.repeat(64)}`,
    viewVersion: 2
  },
  isLoading: false,
  error: null,
  refetch: vi.fn()
};
const initialEditorDocument = structuredClone(editorQueryResult.data.document);

const selfModelsFixture = [
  {
    modelCatalogId: 'K8UcMDe4FpQW',
    modelId: 'sophnet/qwen3.5-flash',
    displayName: 'Qwen Flash',
    providerId: 'sophnet',
    providerName: 'SophNet',
    modelTypes: ['llm'],
    modelFeatures: ['tool_call']
  },
  {
    modelCatalogId: 'dS6n5mAGQxJ6',
    modelId: 'deepseek/deepseek-v4-flash',
    displayName: 'DeepSeek-V4-Flash',
    providerId: 'deepseek',
    providerName: 'DeepSeek',
    modelTypes: ['llm'],
    modelFeatures: ['tool_call', 'reasoning']
  }
];
const memoryOperations = [
  'append_message',
  'commit_session',
  'create_session',
  'get_session_visibility',
  'recall_context',
  'set_visibility'
];
const pluginProjectsFixture: AgentPluginView[] = [
  {
    cordisIdentity: 'cordis:test:memory',
    installationHandle: 'platform-tl-memory',
    packageKey: 'tl-memory',
    packageVersion: '1.0.0',
    displayName: '记忆（KeeCoMem）',
    description: '提供会话记忆写入与长期上下文召回',
    projectionDigest: `sha256:${'2'.repeat(64)}`,
    policyReceiptDigest: `sha256:${'4'.repeat(64)}`,
    componentKey: 'memory',
    componentKind: 'mcp_server',
    pluginKey: 'memory',
    definitionRevisionDigest: `sha256:${'3'.repeat(64)}`,
    interfaceSchemaDigest: `sha256:${'5'.repeat(64)}`,
    operations: memoryOperations,
    protocol: 'builtin'
  }
];
const skillProjectsFixture: [] = [];

const workflowsFixture = [
  {
    id: 'workflow-2',
    name: '报销工作流',
    description: '处理报销单据校验与审批流转',
    version: 1
  }
];

let agentsFixture: Array<{
  id: string;
  name: string;
  description: string;
  boundWorkflowId?: string;
  version: number;
}> = [
  {
    id: 'agent-1',
    name: '支持智能体',
    description: '回答支持问题',
    boundWorkflowId: 'project-1',
    version: 1
  }
];

const membersGovernanceFixture = {
  overview: [],
  teams: [],
  members: [],
  risks: [],
  generatedAt: ''
};

vi.mock('@keeco/shared/hooks', async () => ({
  useAgentMcpTools: (await import('@keeco/plugins/authoring/client/hooks/agentLifecycle'))
    .useAgentMcpTools,
  useAgent: () => projectQueryResult,
  useWorkflow: () => projectQueryResult,
  useWorkflowApprovers: () => ({
    data: membersGovernanceFixture,
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgents: () => ({
    data: agentsFixture,
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useMembersGovernance: () => ({
    data: membersGovernanceFixture,
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useWorkflows: (options?: { enabled?: boolean }) => {
    workflowsQueryOptions(options);
    return {
      data: workflowsFixture,
      isLoading: false,
      error: null,
      refetch: vi.fn()
    };
  },
  useAgentDraft: () => draftQueryResult,
  useTenantAgentGrants: () => ({
    data: [],
    isLoading: false,
    isSuccess: true,
    error: null,
    refetch: vi.fn()
  }),
  useWorkflowDraft: () => workflowDraftQueryResult,
  useAgentEditorDocument: () => editorQueryResult,
  useWorkflowEditorDocument: () => editorQueryResult,
  useCreateAgent: () => mutation,
  useCreateWorkflow: () => mutation,
  useBindAgentWorkflow: () => mutation,
  useUnbindAgentWorkflow: () => mutation,
  useImportAgent: () => mutation,
  useAgentConstructionRun: () => ({
    data: undefined,
    error: null,
    refetch: vi.fn()
  }),
  useAgentEvidence: () => ({
    data: [],
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgentAdmissionStatus: () => ({
    data: undefined,
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useSelfModelsAuthoring: () => ({
    data: selfModelsFixture,
    isLoading: false,
    error: null,
    refetch: selfModelsRefetch
  }),
  useAgentPlugins: (options?: { enabled?: boolean }) => {
    pluginProjectsQueryOptions(options);
    return {
      data: pluginProjectsFixture,
      isLoading: false,
      error: null,
      refetch: pluginProjectsRefetch
    };
  },
  useSelfAgentPlugins: (options?: { enabled?: boolean }) => {
    pluginProjectsQueryOptions(options);
    return {
      data: pluginProjectsFixture,
      isLoading: false,
      error: null,
      refetch: pluginProjectsRefetch
    };
  },
  useTenantSkills: (options?: { enabled?: boolean }) => {
    skillProjectsQueryOptions(options);
    return {
      data: skillProjectsFixture,
      isLoading: false,
      error: null,
      refetch: skillProjectsRefetch
    };
  },
  useSelfSkills: () => ({
    data: skillProjectsFixture,
    isLoading: false,
    error: null,
    refetch: skillProjectsRefetch
  }),
  useUpdateAgentDraft: () => mutation,
  useRenameWorkflow: () => renameWorkflowMutation,
  useUpdateWorkflowDraft: () => mutation,
  useUpdateAgentEditorDocument: useUpdateEditorDocumentMock,
  useUpdateWorkflowEditorDocument: useUpdateEditorDocumentMock,
  useCreateWorkflowDebugSnapshot: () => mutation,
  useCompileWorkflowDebugRuntimeRevision: () => mutation,
  useTriggerWorkflowDebugRuntimeExecution: () => mutation,
  useCancelRuntimeExecution: () => mutation,
  useCancelAgentExecution: () => mutation,
  useRuntimeExecution: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    error: null,
    refetch: vi.fn()
  }),
  useRuntimeExecutions: () => ({
    data: [],
    isLoading: false,
    isError: false,
    refetch: vi.fn()
  }),
  useAgentExecution: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    error: null,
    refetch: vi.fn()
  }),
  useRuntimeExecutionObservation: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgentExecutionObservation: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn()
  }),
  useRuntimeExecutionResult: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgentExecutionResult: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn()
  }),
  useStartAgentConstruction: () => mutation,
  useStartAgentValidation: () => mutation,
  useRequestAgentAdmission: () => mutation,
  useAgentReleases: () => ({
    data: [],
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgentRevisions: () => ({
    data: [],
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useCreateAgentRelease: () => mutation
}));
vi.mock('@keeco/plugins/agents/client/hooks/catalog', async (original) => ({
  ...(await original<typeof import('@keeco/plugins/agents/client/hooks/catalog')>()),
  useAgentMcpTools: (await import('@keeco/plugins/authoring/client/hooks/agentLifecycle'))
    .useAgentMcpTools,
  useAgent: () => projectQueryResult,
  useWorkflow: () => projectQueryResult,
  useWorkflowApprovers: () => ({
    data: membersGovernanceFixture,
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgents: () => ({
    data: agentsFixture,
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useMembersGovernance: () => ({
    data: membersGovernanceFixture,
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useWorkflows: (options?: { enabled?: boolean }) => {
    workflowsQueryOptions(options);
    return {
      data: workflowsFixture,
      isLoading: false,
      error: null,
      refetch: vi.fn()
    };
  },
  useAgentDraft: () => draftQueryResult,
  useTenantAgentGrants: () => ({
    data: [],
    isLoading: false,
    isSuccess: true,
    error: null,
    refetch: vi.fn()
  }),
  useWorkflowDraft: () => workflowDraftQueryResult,
  useAgentEditorDocument: () => editorQueryResult,
  useWorkflowEditorDocument: () => editorQueryResult,
  useCreateAgent: () => mutation,
  useCreateWorkflow: () => mutation,
  useBindAgentWorkflow: () => mutation,
  useUnbindAgentWorkflow: () => mutation,
  useImportAgent: () => mutation,
  useAgentConstructionRun: () => ({
    data: undefined,
    error: null,
    refetch: vi.fn()
  }),
  useAgentEvidence: () => ({
    data: [],
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgentAdmissionStatus: () => ({
    data: undefined,
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useSelfModelsAuthoring: () => ({
    data: selfModelsFixture,
    isLoading: false,
    error: null,
    refetch: selfModelsRefetch
  }),
  useAgentPlugins: (options?: { enabled?: boolean }) => {
    pluginProjectsQueryOptions(options);
    return {
      data: pluginProjectsFixture,
      isLoading: false,
      error: null,
      refetch: pluginProjectsRefetch
    };
  },
  useSelfAgentPlugins: (options?: { enabled?: boolean }) => {
    pluginProjectsQueryOptions(options);
    return {
      data: pluginProjectsFixture,
      isLoading: false,
      error: null,
      refetch: pluginProjectsRefetch
    };
  },
  useTenantSkills: (options?: { enabled?: boolean }) => {
    skillProjectsQueryOptions(options);
    return {
      data: skillProjectsFixture,
      isLoading: false,
      error: null,
      refetch: skillProjectsRefetch
    };
  },
  useSelfSkills: () => ({
    data: skillProjectsFixture,
    isLoading: false,
    error: null,
    refetch: skillProjectsRefetch
  }),
  useUpdateAgentDraft: () => mutation,
  useRenameWorkflow: () => renameWorkflowMutation,
  useUpdateWorkflowDraft: () => mutation,
  useUpdateAgentEditorDocument: useUpdateEditorDocumentMock,
  useUpdateWorkflowEditorDocument: useUpdateEditorDocumentMock,
  useCreateWorkflowDebugSnapshot: () => mutation,
  useCompileWorkflowDebugRuntimeRevision: () => mutation,
  useTriggerWorkflowDebugRuntimeExecution: () => mutation,
  useCancelRuntimeExecution: () => mutation,
  useCancelAgentExecution: () => mutation,
  useRuntimeExecution: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    error: null,
    refetch: vi.fn()
  }),
  useRuntimeExecutions: () => ({
    data: [],
    isLoading: false,
    isError: false,
    refetch: vi.fn()
  }),
  useAgentExecution: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    error: null,
    refetch: vi.fn()
  }),
  useRuntimeExecutionObservation: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgentExecutionObservation: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn()
  }),
  useRuntimeExecutionResult: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgentExecutionResult: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn()
  }),
  useStartAgentConstruction: () => mutation,
  useStartAgentValidation: () => mutation,
  useRequestAgentAdmission: () => mutation,
  useAgentReleases: () => ({
    data: [],
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgentRevisions: () => ({
    data: [],
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useCreateAgentRelease: () => mutation
}));
vi.mock('@keeco/plugins/sessions/client/hooks/executions', async () => ({
  useAgentMcpTools: (await import('@keeco/plugins/authoring/client/hooks/agentLifecycle'))
    .useAgentMcpTools,
  useAgent: () => projectQueryResult,
  useWorkflow: () => projectQueryResult,
  useWorkflowApprovers: () => ({
    data: membersGovernanceFixture,
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgents: () => ({
    data: agentsFixture,
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useMembersGovernance: () => ({
    data: membersGovernanceFixture,
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useWorkflows: (options?: { enabled?: boolean }) => {
    workflowsQueryOptions(options);
    return {
      data: workflowsFixture,
      isLoading: false,
      error: null,
      refetch: vi.fn()
    };
  },
  useAgentDraft: () => draftQueryResult,
  useTenantAgentGrants: () => ({
    data: [],
    isLoading: false,
    isSuccess: true,
    error: null,
    refetch: vi.fn()
  }),
  useWorkflowDraft: () => workflowDraftQueryResult,
  useAgentEditorDocument: () => editorQueryResult,
  useWorkflowEditorDocument: () => editorQueryResult,
  useCreateAgent: () => mutation,
  useCreateWorkflow: () => mutation,
  useBindAgentWorkflow: () => mutation,
  useUnbindAgentWorkflow: () => mutation,
  useImportAgent: () => mutation,
  useAgentConstructionRun: () => ({
    data: undefined,
    error: null,
    refetch: vi.fn()
  }),
  useAgentEvidence: () => ({
    data: [],
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgentAdmissionStatus: () => ({
    data: undefined,
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useSelfModelsAuthoring: () => ({
    data: selfModelsFixture,
    isLoading: false,
    error: null,
    refetch: selfModelsRefetch
  }),
  useAgentPlugins: (options?: { enabled?: boolean }) => {
    pluginProjectsQueryOptions(options);
    return {
      data: pluginProjectsFixture,
      isLoading: false,
      error: null,
      refetch: pluginProjectsRefetch
    };
  },
  useSelfAgentPlugins: (options?: { enabled?: boolean }) => {
    pluginProjectsQueryOptions(options);
    return {
      data: pluginProjectsFixture,
      isLoading: false,
      error: null,
      refetch: pluginProjectsRefetch
    };
  },
  useTenantSkills: (options?: { enabled?: boolean }) => {
    skillProjectsQueryOptions(options);
    return {
      data: skillProjectsFixture,
      isLoading: false,
      error: null,
      refetch: skillProjectsRefetch
    };
  },
  useSelfSkills: () => ({
    data: skillProjectsFixture,
    isLoading: false,
    error: null,
    refetch: skillProjectsRefetch
  }),
  useUpdateAgentDraft: () => mutation,
  useRenameWorkflow: () => renameWorkflowMutation,
  useUpdateWorkflowDraft: () => mutation,
  useUpdateAgentEditorDocument: useUpdateEditorDocumentMock,
  useUpdateWorkflowEditorDocument: useUpdateEditorDocumentMock,
  useCreateWorkflowDebugSnapshot: () => mutation,
  useCompileWorkflowDebugRuntimeRevision: () => mutation,
  useTriggerWorkflowDebugRuntimeExecution: () => mutation,
  useCancelRuntimeExecution: () => mutation,
  useCancelAgentExecution: () => mutation,
  useRuntimeExecution: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    error: null,
    refetch: vi.fn()
  }),
  useRuntimeExecutions: () => ({
    data: [],
    isLoading: false,
    isError: false,
    refetch: vi.fn()
  }),
  useAgentExecution: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    error: null,
    refetch: vi.fn()
  }),
  useRuntimeExecutionObservation: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgentExecutionObservation: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn()
  }),
  useRuntimeExecutionResult: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgentExecutionResult: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn()
  }),
  useStartAgentConstruction: () => mutation,
  useStartAgentValidation: () => mutation,
  useRequestAgentAdmission: () => mutation,
  useAgentReleases: () => ({
    data: [],
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgentRevisions: () => ({
    data: [],
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useCreateAgentRelease: () => mutation
}));
vi.mock('@keeco/plugins/skills/client/hooks/skills', async (original) => ({
  ...(await original<typeof import('@keeco/plugins/skills/client/hooks/skills')>()),
  useAgentMcpTools: (await import('@keeco/plugins/authoring/client/hooks/agentLifecycle'))
    .useAgentMcpTools,
  useAgent: () => projectQueryResult,
  useWorkflow: () => projectQueryResult,
  useWorkflowApprovers: () => ({
    data: membersGovernanceFixture,
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgents: () => ({
    data: agentsFixture,
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useMembersGovernance: () => ({
    data: membersGovernanceFixture,
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useWorkflows: (options?: { enabled?: boolean }) => {
    workflowsQueryOptions(options);
    return {
      data: workflowsFixture,
      isLoading: false,
      error: null,
      refetch: vi.fn()
    };
  },
  useAgentDraft: () => draftQueryResult,
  useTenantAgentGrants: () => ({
    data: [],
    isLoading: false,
    isSuccess: true,
    error: null,
    refetch: vi.fn()
  }),
  useWorkflowDraft: () => workflowDraftQueryResult,
  useAgentEditorDocument: () => editorQueryResult,
  useWorkflowEditorDocument: () => editorQueryResult,
  useCreateAgent: () => mutation,
  useCreateWorkflow: () => mutation,
  useBindAgentWorkflow: () => mutation,
  useUnbindAgentWorkflow: () => mutation,
  useImportAgent: () => mutation,
  useAgentConstructionRun: () => ({
    data: undefined,
    error: null,
    refetch: vi.fn()
  }),
  useAgentEvidence: () => ({
    data: [],
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgentAdmissionStatus: () => ({
    data: undefined,
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useSelfModelsAuthoring: () => ({
    data: selfModelsFixture,
    isLoading: false,
    error: null,
    refetch: selfModelsRefetch
  }),
  useAgentPlugins: (options?: { enabled?: boolean }) => {
    pluginProjectsQueryOptions(options);
    return {
      data: pluginProjectsFixture,
      isLoading: false,
      error: null,
      refetch: pluginProjectsRefetch
    };
  },
  useSelfAgentPlugins: (options?: { enabled?: boolean }) => {
    pluginProjectsQueryOptions(options);
    return {
      data: pluginProjectsFixture,
      isLoading: false,
      error: null,
      refetch: pluginProjectsRefetch
    };
  },
  useTenantSkills: (options?: { enabled?: boolean }) => {
    skillProjectsQueryOptions(options);
    return {
      data: skillProjectsFixture,
      isLoading: false,
      error: null,
      refetch: skillProjectsRefetch
    };
  },
  useSelfSkills: () => ({
    data: skillProjectsFixture,
    isLoading: false,
    error: null,
    refetch: skillProjectsRefetch
  }),
  useUpdateAgentDraft: () => mutation,
  useRenameWorkflow: () => renameWorkflowMutation,
  useUpdateWorkflowDraft: () => mutation,
  useUpdateAgentEditorDocument: useUpdateEditorDocumentMock,
  useUpdateWorkflowEditorDocument: useUpdateEditorDocumentMock,
  useCreateWorkflowDebugSnapshot: () => mutation,
  useCompileWorkflowDebugRuntimeRevision: () => mutation,
  useTriggerWorkflowDebugRuntimeExecution: () => mutation,
  useCancelRuntimeExecution: () => mutation,
  useCancelAgentExecution: () => mutation,
  useRuntimeExecution: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    error: null,
    refetch: vi.fn()
  }),
  useRuntimeExecutions: () => ({
    data: [],
    isLoading: false,
    isError: false,
    refetch: vi.fn()
  }),
  useAgentExecution: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    error: null,
    refetch: vi.fn()
  }),
  useRuntimeExecutionObservation: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgentExecutionObservation: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn()
  }),
  useRuntimeExecutionResult: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgentExecutionResult: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn()
  }),
  useStartAgentConstruction: () => mutation,
  useStartAgentValidation: () => mutation,
  useRequestAgentAdmission: () => mutation,
  useAgentReleases: () => ({
    data: [],
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgentRevisions: () => ({
    data: [],
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useCreateAgentRelease: () => mutation
}));
vi.mock('@keeco/plugins/authoring/client/hooks/agentLifecycle', async (original) => ({
  ...(await original<typeof import('@keeco/plugins/authoring/client/hooks/agentLifecycle')>()),
  useAgentMcpTools: (await import('@keeco/plugins/authoring/client/hooks/agentLifecycle'))
    .useAgentMcpTools,
  useAgent: () => projectQueryResult,
  useWorkflow: () => projectQueryResult,
  useWorkflowApprovers: () => ({
    data: membersGovernanceFixture,
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgents: () => ({
    data: agentsFixture,
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useMembersGovernance: () => ({
    data: membersGovernanceFixture,
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useWorkflows: (options?: { enabled?: boolean }) => {
    workflowsQueryOptions(options);
    return {
      data: workflowsFixture,
      isLoading: false,
      error: null,
      refetch: vi.fn()
    };
  },
  useAgentDraft: () => draftQueryResult,
  useTenantAgentGrants: () => ({
    data: [],
    isLoading: false,
    isSuccess: true,
    error: null,
    refetch: vi.fn()
  }),
  useWorkflowDraft: () => workflowDraftQueryResult,
  useAgentEditorDocument: () => editorQueryResult,
  useWorkflowEditorDocument: () => editorQueryResult,
  useCreateAgent: () => mutation,
  useCreateWorkflow: () => mutation,
  useBindAgentWorkflow: () => mutation,
  useUnbindAgentWorkflow: () => mutation,
  useImportAgent: () => mutation,
  useAgentConstructionRun: () => ({
    data: undefined,
    error: null,
    refetch: vi.fn()
  }),
  useAgentEvidence: () => ({
    data: [],
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgentAdmissionStatus: () => ({
    data: undefined,
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useSelfModelsAuthoring: () => ({
    data: selfModelsFixture,
    isLoading: false,
    error: null,
    refetch: selfModelsRefetch
  }),
  useAgentPlugins: (options?: { enabled?: boolean }) => {
    pluginProjectsQueryOptions(options);
    return {
      data: pluginProjectsFixture,
      isLoading: false,
      error: null,
      refetch: pluginProjectsRefetch
    };
  },
  useSelfAgentPlugins: (options?: { enabled?: boolean }) => {
    pluginProjectsQueryOptions(options);
    return {
      data: pluginProjectsFixture,
      isLoading: false,
      error: null,
      refetch: pluginProjectsRefetch
    };
  },
  useTenantSkills: (options?: { enabled?: boolean }) => {
    skillProjectsQueryOptions(options);
    return {
      data: skillProjectsFixture,
      isLoading: false,
      error: null,
      refetch: skillProjectsRefetch
    };
  },
  useSelfSkills: () => ({
    data: skillProjectsFixture,
    isLoading: false,
    error: null,
    refetch: skillProjectsRefetch
  }),
  useUpdateAgentDraft: () => mutation,
  useRenameWorkflow: () => renameWorkflowMutation,
  useUpdateWorkflowDraft: () => mutation,
  useUpdateAgentEditorDocument: useUpdateEditorDocumentMock,
  useUpdateWorkflowEditorDocument: useUpdateEditorDocumentMock,
  useCreateWorkflowDebugSnapshot: () => mutation,
  useCompileWorkflowDebugRuntimeRevision: () => mutation,
  useTriggerWorkflowDebugRuntimeExecution: () => mutation,
  useCancelRuntimeExecution: () => mutation,
  useCancelAgentExecution: () => mutation,
  useRuntimeExecution: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    error: null,
    refetch: vi.fn()
  }),
  useRuntimeExecutions: () => ({
    data: [],
    isLoading: false,
    isError: false,
    refetch: vi.fn()
  }),
  useAgentExecution: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    error: null,
    refetch: vi.fn()
  }),
  useRuntimeExecutionObservation: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgentExecutionObservation: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn()
  }),
  useRuntimeExecutionResult: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgentExecutionResult: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn()
  }),
  useStartAgentConstruction: () => mutation,
  useStartAgentValidation: () => mutation,
  useRequestAgentAdmission: () => mutation,
  useAgentReleases: () => ({
    data: [],
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useAgentRevisions: () => ({
    data: [],
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useCreateAgentRelease: () => mutation
}));

function DebugConversation(props: { onClose?: () => void }) {
  renderSessionConversation(props);
  return (
    <section aria-label="调试会话" data-testid="session-conversation">
      {props.onClose ? (
        <button type="button" onClick={props.onClose}>
          返回配置
        </button>
      ) : null}
    </section>
  );
}

vi.mock('@flowgram.ai/form-materials', () => ({
  JsonSchemaTypePresetProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  JsonSchemaEditor: () => <div>FlowGram 数据结构编辑器</div>
}));

vi.mock('@keeco/plugins/authoring/client/agentWorkflow/canvas/WorkflowCanvas', () => ({
  WorkflowCanvas: ({
    spec,
    editor,
    onAddNode,
    onInsertFromPort,
    onViewportChange,
    onSelect,
    onPendingDocumentChange,
    onAlignedDocumentChange,
    readOnly,
    overlay,
    toolbar,
    commandBar,
    commandPanel,
    revealRequest,
    resources,
    catalogInsertionContext
  }: {
    spec: WorkflowSpec;
    editor: typeof editorQueryResult.data.document;
    onAddNode: (kind: NativeNodeKind) => void;
    onInsertFromPort?: (
      kind: NativeNodeKind,
      source: {
        sourceNodeId: string;
        sourcePort: string;
        targetNodeId?: string;
        targetPort?: string;
      }
    ) => void;
    onViewportChange: (viewport: { x: number; y: number; zoom: number }) => void;
    onSelect: (elementIds: string[]) => void;
    onPendingDocumentChange?: () => void;
    onAlignedDocumentChange?: (next: {
      spec: WorkflowSpec;
      editor: typeof editorQueryResult.data.document;
    }) => void;
    readOnly?: boolean;
    overlay?: ReactNode;
    toolbar?: ReactNode;
    commandBar?: ReactNode;
    commandPanel?: ReactNode;
    revealRequest?: { nodeId: string };
    resources?: unknown;
    catalogInsertionContext?: { mode: string; text: string };
  }) => (
    <div aria-label="工作流编辑画布">
      {observeCanvasResources(resources)}
      <output aria-label="定位节点">{revealRequest?.nodeId ?? ''}</output>
      <output aria-label="控制流">
        {spec.graph.controlEdges
          .map(({ from, to }) => `${from.nodeId}:${from.port}→${to.nodeId}:${to.port}`)
          .join('|')}
      </output>
      <output aria-label="画布节点">{spec.graph.nodes.map(({ id }) => id).join('|')}</output>
      <output aria-label="画布视口">{JSON.stringify(editor.viewport)}</output>
      <output aria-label="画布只读状态">{String(Boolean(readOnly))}</output>
      <output aria-label="节点添加位置">{catalogInsertionContext?.text ?? ''}</output>
      {overlay}
      画布
      <button type="button" onClick={() => onAddNode('Prompt')}>
        模拟添加提示词节点
      </button>
      <button type="button" onClick={() => onAddNode('Condition')}>
        模拟添加条件节点
      </button>
      <button
        type="button"
        onClick={() =>
          onInsertFromPort?.('Transform', {
            sourceNodeId: 'compose-answer',
            sourcePort: 'success'
          })
        }
      >
        模拟从提示词出口继续
      </button>
      <button
        type="button"
        onClick={() =>
          onInsertFromPort?.('Transform', {
            sourceNodeId: 'start',
            sourcePort: 'success',
            targetNodeId: 'compose-answer',
            targetPort: 'control'
          })
        }
      >
        模拟插入指定连线
      </button>
      <button
        type="button"
        onClick={() =>
          onInsertFromPort?.('Condition', {
            sourceNodeId: 'start',
            sourcePort: 'success',
            targetNodeId: 'compose-answer',
            targetPort: 'control'
          })
        }
      >
        模拟在开始连线添加条件节点
      </button>
      <button type="button" onClick={() => onViewportChange({ x: 48, y: 64, zoom: 1 })}>
        模拟视口变更
      </button>
      <button type="button" onClick={() => onSelect(['start'])}>
        模拟选择节点
      </button>
      <button
        type="button"
        disabled={!spec.graph.nodes.some(({ kind }) => kind === 'Loop' || kind === 'ToolLoop')}
        onClick={() => {
          const subcanvasNode = spec.graph.nodes.find(
            ({ kind }) => kind === 'Loop' || kind === 'ToolLoop'
          );
          if (subcanvasNode) onSelect([subcanvasNode.id]);
        }}
      >
        模拟选择子画布节点
      </button>
      <button
        type="button"
        onClick={() => {
          const nextSpec = structuredClone(spec);
          const model = nextSpec.graph.nodes.find(({ kind }) => kind === 'ModelCall');
          const prompt = nextSpec.graph.nodes.find(({ kind }) => kind === 'Prompt');
          if (model?.kind === 'ModelCall') {
            model.config.modelCall.instructions = '刚刚在节点内编辑的任务说明';
          } else if (prompt?.kind === 'Prompt') {
            prompt.config.prompt.template = '刚刚在节点内编辑的任务说明';
          }
          onPendingDocumentChange?.();
          onAlignedDocumentChange?.({
            spec: nextSpec,
            editor: {
              ...editor,
              viewport: { x: 96, y: 128, zoom: 1.2 }
            }
          });
        }}
      >
        模拟节点表单变更
      </button>
      <button
        type="button"
        onClick={() => {
          const nextSpec = structuredClone(spec);
          const start = nextSpec.graph.nodes.find(({ kind }) => kind === 'Start');
          const middle = nextSpec.graph.nodes.find(
            ({ kind }) => kind !== 'Start' && kind !== 'End'
          );
          const end = nextSpec.graph.nodes.find(({ kind }) => kind === 'End');
          if (!start || !middle || !end) return;
          nextSpec.graph.controlEdges = [
            {
              from: { nodeId: start.id, port: 'success' },
              to: { nodeId: middle.id, port: 'control' }
            },
            {
              from: { nodeId: middle.id, port: 'success' },
              to: { nodeId: end.id, port: 'control' }
            }
          ];
          onPendingDocumentChange?.();
          onAlignedDocumentChange?.({ spec: nextSpec, editor });
        }}
      >
        模拟原生连线变更
      </button>
      <input aria-label="模拟节点表单输入" />
      {commandBar}
      {commandPanel}
      {toolbar}
    </div>
  )
}));

async function renderWorkbench(entry = '/tenant/agent/studio?tid=tenant-1&id=project-1') {
  const router = createMemoryRouter(
    [
      {
        path: '/tenant/agent/studio',
        element: <AgentWorkbenchPage />
      },
      {
        path: '/tenant/workflow',
        element: <AgentWorkbenchPage />
      },
      {
        path: '/tenant/workflows',
        element: <div aria-label="工作流列表" />
      }
    ],
    { initialEntries: [entry] }
  );
  const view = render(
    <AntApp>
      <QueryClientProvider client={queryClient}>
        <AgentDebugConversationContext.Provider value={DebugConversation}>
          <RouterProvider router={router} />
        </AgentDebugConversationContext.Provider>
      </QueryClientProvider>
    </AntApp>
  );
  if (!view.container.firstElementChild) await act(() => vi.dynamicImportSettled());
  return { ...view, router };
}

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class ResizeObserverMock {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: (() => {
        const minimum = /min-width:\s*(\d+)px/.exec(query);
        const maximum = /max-width:\s*(\d+)px/.exec(query);
        return (!minimum || Number(minimum[1]) <= 1440) && (!maximum || Number(maximum[1]) >= 1440);
      })(),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))
  });
});

afterEach(() => {
  cleanup();
  draftQueryResult.data = buildDraftData(conversationalSpec);
  workflowDraftQueryResult.data = buildDraftData(conversationalWorkflowSpec);
  editorQueryResult.data.document = structuredClone(initialEditorDocument);
  projectQueryResult.data = { id: 'project-1', name: '支持智能体', version: 1 };
  agentsFixture = [
    {
      id: 'agent-1',
      name: '支持智能体',
      description: '回答支持问题',
      boundWorkflowId: 'project-1',
      version: 1
    }
  ];
  updateEditorError = undefined;
  mutation.isPending = false;
  renameWorkflowMutation.isPending = false;
  vi.useRealTimers();
  vi.restoreAllMocks();
  mutation.mutateAsync.mockReset();
  renameWorkflowMutation.mutateAsync.mockReset();
  vi.clearAllMocks();
});

describe('AgentWorkbenchPage', () => {
  it('uses one studio route for create and authoring modes via ?id=', () => {
    expect(resolveAgentWorkbenchMode(undefined)).toBe('create');
    expect(resolveAgentWorkbenchMode('project-1')).toBe('author');
    expect(resolveAgentWorkbenchKind('/tenant/agent/studio')).toBe('studio');
    expect(resolveAgentWorkbenchKind('/tenant/workflow')).toBe('workflow');
  });

  it('reinitializes local authoring state when switching from an agent to a workflow', async () => {
    const { router } = await renderWorkbench('/tenant/agent/studio?tid=tenant-1&id=project-1');

    expect(await screen.findByRole('region', { name: '配置智能体' })).toBeTruthy();

    await act(async () => {
      await router.navigate('/tenant/workflow?tid=tenant-1&id=project-1');
    });

    expect(await screen.findByLabelText('工作流编辑画布')).toBeTruthy();
    expect(screen.queryByText('页面加载出错')).toBeNull();
    expect(screen.queryByRole('region', { name: '配置智能体' })).toBeNull();
  });

  it('connects an existing simple canvas into one undoable serial flow', async () => {
    const disconnectedSpec = structuredClone(customSpec);
    disconnectedSpec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'end', port: 'control' }
      }
    ];
    workflowDraftQueryResult.data = buildDraftData(disconnectedSpec);
    editorQueryResult.data.document = {
      ...structuredClone(initialEditorDocument),
      nodeViews: [
        { nodeId: 'start', x: 72, y: 72, width: 224, height: 104 },
        { nodeId: 'compose-answer', x: 360, y: 72, width: 224, height: 104 },
        { nodeId: 'end', x: 648, y: 72, width: 224, height: 104 }
      ]
    };

    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    fireEvent.click(
      await screen.findByRole('button', {
        name: '按画布顺序串联'
      })
    );
    await waitFor(() => {
      expect(screen.getByLabelText('控制流').textContent).toBe(
        'start:success→compose-answer:control|compose-answer:success→end:control'
      );
    });

    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    await waitFor(() => {
      expect(screen.getByLabelText('控制流').textContent).toBe('start:success→end:control');
    });
  });

  it('renders create-capable conversational studio without guided/canvas radio cards', async () => {
    await renderWorkbench('/tenant/agent/studio?tid=tenant-1');

    const config = within(screen.getByRole('region', { name: '配置智能体' }));
    const showDebug = config.getByRole('button', { name: '调试' });
    const header = within(showDebug.closest('header')!);
    expect(screen.getByTestId('session-conversation')).toBeTruthy();
    fireEvent.click(showDebug);
    const debug = within(screen.getByRole('region', { name: '调试会话' }));
    fireEvent.click(debug.getByRole('button', { name: '返回配置' }));
    expect(screen.queryByText('调试预览')).toBeNull();
    expect(header.getByRole('button', { name: '保存草稿' })).toBeTruthy();
    expect(header.getByRole('button', { name: '发布' })).toBeTruthy();
    expect(config.getByRole('textbox', { name: '名称' })).toBeTruthy();
    fireEvent.click(config.getByRole('button', { name: '能力与权限' }));
    const plugins = within(config.getByRole('region', { name: '插件配置' }));
    const runtime = within(config.getByRole('region', { name: '运行配置' }));
    expect(runtime.getByRole('switch', { name: '沙箱安全运行' })).toBeTruthy();
    expect(runtime.getByRole('switch', { name: '允许 A2A 发现与调用' })).toBeTruthy();
    for (const name of ['添加工作流', '选择已安装插件', '自建技能', '技能市场']) {
      expect(plugins.getByRole('button', { name })).toBeTruthy();
    }
    expect(
      screen.queryAllByRole('button', {
        name: /高级设置|添加能力|高级插件组合|^(自建插件|插件市场|添加定时|空白画布|高级编排|创建并进入工作台)$/
      })
    ).toHaveLength(0);
    expect(screen.queryByText('定时运行')).toBeNull();
    expect(screen.queryByText('IM 渠道')).toBeNull();
    expect(screen.getByText('沙箱安全运行')).toBeTruthy();
    expect(screen.queryByText('独立沙箱')).toBeNull();
    expect(screen.queryByLabelText('返回智能体库')).toBeNull();
    expect(screen.queryByText('温度')).toBeNull();
    expect(screen.queryByText('开场与建议')).toBeNull();
    expect(screen.queryByRole('radio', { name: /智能引导/ })).toBeNull();
    expect(screen.queryByRole('tab', { name: '导入智能体' })).toBeNull();
  }, 30_000);

  it('opens a publish deep link using the captured model snapshot', async () => {
    const { router } = await renderWorkbench(
      '/tenant/agent/studio?tid=tenant-1&id=project-1&publish=1'
    );

    expect(await screen.findByRole('region', { name: '配置智能体' })).toBeTruthy();
    await waitFor(() => expect(router.state.location.search).not.toContain('publish=1'));
    expect(screen.queryByText('所选模型缺少可用的发布快照，请重新选择模型')).toBeNull();
  });

  it('waits for the selected model revision before saving a new agent draft', async () => {
    const deepSeekRevisionDigest = `sha256:${'b'.repeat(64)}`;
    let resolveRevision:
      | ((value: Awaited<ReturnType<typeof selfModelsApi.capturePublicationRevision>>) => void)
      | undefined;
    vi.spyOn(selfModelsApi, 'capturePublicationRevision').mockReturnValue(
      new Promise<Awaited<ReturnType<typeof selfModelsApi.capturePublicationRevision>>>(
        (resolve) => {
          resolveRevision = resolve;
        }
      )
    );
    mutation.mutateAsync.mockImplementationOnce(async (variables: unknown) => {
      const request = variables as { name: string; spec: AgentSpec };
      return { id: 'agent-created', name: request.name, version: 1 };
    });

    const { router } = await renderWorkbench('/tenant/agent/studio?tid=tenant-1');
    fireEvent.change(screen.getByRole('textbox', { name: '名称' }), {
      target: { value: '新建可调试智能体' }
    });
    fireEvent.mouseDown(screen.getByRole('combobox', { name: '对话模型' }));
    fireEvent.click(await screen.findByText('DeepSeek-V4-Flash'));

    await waitFor(() =>
      expect(screen.getByRole('button', { name: '保存草稿' })).toHaveProperty('disabled', true)
    );
    expect(mutation.mutateAsync).not.toHaveBeenCalled();

    resolveRevision?.({
      modelId: 'deepseek/deepseek-v4-flash',
      catalogId: 'dS6n5mAGQxJ6',
      ingressProtocol: 'openai.chat',
      revisionDigest: deepSeekRevisionDigest,
      routeRevisionDigest: `sha256:${'c'.repeat(64)}`,
      policyDigest: `sha256:${'d'.repeat(64)}`
    });

    await waitFor(() =>
      expect(screen.getByRole('button', { name: '保存草稿' })).toHaveProperty('disabled', false)
    );
    fireEvent.click(screen.getByRole('button', { name: '保存草稿' }));
    await waitFor(() => expect(mutation.mutateAsync).toHaveBeenCalledTimes(1));

    const request = mutation.mutateAsync.mock.calls[0]?.[0] as {
      name: string;
      spec: AgentSpec;
    };
    expect(request.name).toBe('新建可调试智能体');
    const agentStep = request.spec.graph.nodes.find(({ kind }) => kind === 'AgentStep');
    expect(agentStep?.kind).toBe('AgentStep');
    if (agentStep?.kind !== 'AgentStep') throw new Error('expected AgentStep');
    expect(agentStep.config.agentStep.modelDependencyId).toBe('dS6n5mAGQxJ6');
    expect(request.spec.dependencyRequirements).toContainEqual({
      id: 'dS6n5mAGQxJ6',
      kind: 'model',
      revisionDigest: deepSeekRevisionDigest
    });
    await waitFor(() => {
      expect(router.state.location.search).toBe('?tid=tenant-1&id=agent-created');
    });
  });

  it('loads workflow, plugin, and skill picker data only after the matching picker opens', async () => {
    await renderWorkbench('/tenant/agent/studio?tid=tenant-1');

    expect(workflowsQueryOptions.mock.calls.every(([options]) => options?.enabled === false)).toBe(
      true
    );
    expect(
      pluginProjectsQueryOptions.mock.calls.every(([options]) => options?.enabled === false)
    ).toBe(true);
    expect(
      skillProjectsQueryOptions.mock.calls.every(([options]) => options?.enabled === false)
    ).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: '能力与权限' }));
    fireEvent.click(screen.getByRole('button', { name: '选择已安装插件' }));
    await waitFor(() =>
      expect(
        pluginProjectsQueryOptions.mock.calls.some(([options]) => options?.enabled === true)
      ).toBe(true)
    );
    expect(
      skillProjectsQueryOptions.mock.calls.some(([options]) => options?.enabled === true)
    ).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: '自建技能' }));
    await waitFor(() =>
      expect(
        skillProjectsQueryOptions.mock.calls.some(([options]) => options?.enabled === true)
      ).toBe(true)
    );

    fireEvent.click(screen.getByRole('button', { name: '添加工作流' }));
    await waitFor(() =>
      expect(workflowsQueryOptions.mock.calls.some(([options]) => options?.enabled === true)).toBe(
        true
      )
    );
  });

  it('loads the product names of saved plugins without requiring the menu to open', async () => {
    const savedPluginSpec = structuredClone(conversationalSpec);
    savedPluginSpec.pluginBindings = [
      {
        id: 'plugin-memory',
        pluginDependencyId: 'memory',
        operations: memoryOperations
      }
    ];
    savedPluginSpec.dependencyRequirements.push({
      id: 'memory',
      kind: 'plugin',
      revisionDigest: `sha256:${'3'.repeat(64)}`
    });
    draftQueryResult.data = buildDraftData(savedPluginSpec);

    await renderWorkbench();

    await waitFor(() =>
      expect(
        pluginProjectsQueryOptions.mock.calls.some(([options]) => options?.enabled === true)
      ).toBe(true)
    );
    expect(await screen.findByText('记忆（KeeCoMem）')).toBeTruthy();
    expect(screen.queryByText(/^memory$/)).toBeNull();
  });

  it('saves sandbox and plugin menu changes in the same canonical agent draft', async () => {
    draftQueryResult.data = buildDraftData(structuredClone(conversationalSpec));
    mutation.mutateAsync.mockImplementationOnce(async (variables: unknown) => {
      const request = variables as { spec: AgentSpec };
      return {
        ...draftQueryResult.data,
        spec: request.spec,
        version: draftQueryResult.data.version + 1
      };
    });
    await renderWorkbench();

    fireEvent.click(screen.getByRole('button', { name: '能力与权限' }));
    fireEvent.click(screen.getByRole('switch', { name: '沙箱安全运行' }));
    fireEvent.click(screen.getByRole('button', { name: '选择已安装插件' }));
    fireEvent.click(await screen.findByRole('button', { name: /记忆（KeeCoMem）/ }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '保存草稿' }).hasAttribute('disabled')).toBe(false);
    });
    fireEvent.click(screen.getByRole('button', { name: '保存草稿' }));

    await waitFor(() => expect(mutation.mutateAsync).toHaveBeenCalledTimes(1));
    const request = mutation.mutateAsync.mock.calls[0]?.[0] as { spec: AgentSpec };
    expect(request.spec.executionRequirements).toMatchObject({
      sandbox: true,
      networkPolicy: conversationalSpec.executionRequirements.networkPolicy
    });
    expect(request.spec.pluginBindings).toContainEqual({
      id: 'plugin-memory',
      pluginDependencyId: 'memory',
      packageSource: {
        installationHandle: pluginProjectsFixture[0]!.installationHandle,
        componentKey: pluginProjectsFixture[0]!.componentKey
      },
      operations: memoryOperations
    });
    expect(request.spec.dependencyRequirements).toContainEqual({
      id: 'memory',
      kind: 'plugin',
      revisionDigest: `sha256:${'3'.repeat(64)}`
    });
  });

  it('persists A2A opt-in without changing the independent network policy', async () => {
    draftQueryResult.data = buildDraftData(structuredClone(conversationalSpec));
    mutation.mutateAsync.mockImplementationOnce(async (variables: unknown) => ({
      ...draftQueryResult.data,
      spec: (variables as { spec: AgentSpec }).spec,
      version: draftQueryResult.data.version + 1
    }));
    await renderWorkbench();
    fireEvent.click(screen.getByRole('button', { name: '能力与权限' }));
    expect(
      screen.getByRole('switch', { name: '允许 A2A 发现与调用' }).getAttribute('aria-checked')
    ).toBe('false');
    fireEvent.click(screen.getByRole('switch', { name: '允许 A2A 发现与调用' }));
    fireEvent.click(screen.getByRole('button', { name: '保存草稿' }));
    await waitFor(() => expect(mutation.mutateAsync).toHaveBeenCalledTimes(1));
    const request = mutation.mutateAsync.mock.calls[0]?.[0] as { spec: AgentSpec };
    expect(request.spec.protocolPolicy).toEqual({ a2a: true });
    expect(request.spec.executionRequirements).toEqual(conversationalSpec.executionRequirements);
  });

  it('defaults isomorphic drafts to the conversational builder', async () => {
    await renderWorkbench();

    expect(screen.getByTestId('session-conversation')).toBeTruthy();
    expect(screen.queryByText('调试预览')).toBeNull();
    const config = within(screen.getByRole('region', { name: '配置智能体' }));
    const showDebug = config.getByRole('button', { name: '调试' });
    const header = within(showDebug.closest('header')!);
    fireEvent.click(showDebug);
    const debug = within(screen.getByRole('region', { name: '调试会话' }));
    fireEvent.click(debug.getByRole('button', { name: '返回配置' }));
    expect(header.getByRole('button', { name: '保存草稿' })).toBeTruthy();
    expect(header.getByRole('button', { name: '发布' })).toBeTruthy();
    expect(config.getByRole('textbox', { name: '名称' })).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: /^(高级编排|空白画布)$/ })).toHaveLength(0);
    expect(screen.queryByLabelText('工作流编辑画布')).toBeNull();
  }, 15_000);

  it('keeps the shared conversation model and saved AgentStep pin in sync', async () => {
    const deepSeekRevisionDigest = `sha256:${'b'.repeat(64)}`;
    draftQueryResult.data = buildDraftData(structuredClone(conversationalSpec));
    vi.spyOn(selfModelsApi, 'capturePublicationRevision').mockResolvedValue({
      modelId: 'deepseek/deepseek-v4-flash',
      catalogId: 'dS6n5mAGQxJ6',
      ingressProtocol: 'openai.chat',
      revisionDigest: deepSeekRevisionDigest,
      routeRevisionDigest: `sha256:${'c'.repeat(64)}`,
      policyDigest: `sha256:${'d'.repeat(64)}`
    });
    mutation.mutateAsync.mockImplementationOnce(async (variables: unknown) => {
      const request = variables as { spec: AgentSpec };
      return {
        ...draftQueryResult.data,
        spec: request.spec,
        version: draftQueryResult.data.version + 1
      };
    });

    await renderWorkbench();

    const defaultModel = await screen.findByRole('combobox', { name: '对话模型' });
    fireEvent.mouseDown(defaultModel);
    fireEvent.click(await screen.findByText('DeepSeek-V4-Flash'));

    await waitFor(() => {
      expect(renderSessionConversation.mock.lastCall?.[0]).toMatchObject({
        spec: {
          dependencyRequirements: expect.arrayContaining([
            expect.objectContaining({ id: 'dS6n5mAGQxJ6', kind: 'model' })
          ])
        }
      });
    });

    fireEvent.click(screen.getByRole('button', { name: '保存草稿' }));
    await waitFor(() => expect(mutation.mutateAsync).toHaveBeenCalledTimes(1));

    const request = mutation.mutateAsync.mock.calls[0]?.[0] as { spec: AgentSpec };
    const modelNode = request.spec.graph.nodes.find(({ kind }) => kind === 'AgentStep');
    expect(modelNode?.kind).toBe('AgentStep');
    if (modelNode?.kind !== 'AgentStep') throw new Error('expected AgentStep');
    expect(modelNode.config.agentStep.modelDependencyId).toBe('dS6n5mAGQxJ6');
    expect(request.spec.dependencyRequirements).toContainEqual({
      id: 'dS6n5mAGQxJ6',
      kind: 'model',
      revisionDigest: deepSeekRevisionDigest
    });
  });

  it('opens an existing draft in shared conversation without preparing a debug runtime', async () => {
    const staleSpec = structuredClone(conversationalSpec);
    staleSpec.dependencyRequirements = [];
    draftQueryResult.data = buildDraftData(staleSpec);

    await renderWorkbench();

    expect(screen.getByTestId('session-conversation')).toBeTruthy();
    expect(renderSessionConversation.mock.lastCall?.[0]).toMatchObject({
      agentId: 'project-1',
      spec: expect.any(Object)
    });
    expect(mutation.mutateAsync).not.toHaveBeenCalled();
  });

  it('opens the workflow picker drawer from 添加工作流 instead of jumping to canvas', async () => {
    await renderWorkbench();
    fireEvent.click(screen.getByRole('button', { name: '能力与权限' }));
    fireEvent.click(screen.getByRole('button', { name: '添加工作流' }));

    const drawer = within(screen.getByRole('dialog', { name: '添加工作流' }));
    expect(drawer.getByRole('tab', { name: '已创建' })).toBeTruthy();
    expect(drawer.getByRole('tab', { name: '模板市场' })).toBeTruthy();
    expect(drawer.getByRole('button', { name: '新建工作流' })).toBeTruthy();
    expect(drawer.getByText('报销工作流')).toBeTruthy();
    expect(drawer.getByText('处理报销单据校验与审批流转')).toBeTruthy();
    expect(drawer.getByRole('button', { name: '编辑' })).toBeTruthy();
    expect(screen.queryByLabelText('工作流编辑画布')).toBeNull();
  }, 15_000);

  it('forces the canvas workbench on /workflow?id=', async () => {
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    expect(screen.getByRole('button', { name: '添加节点' }).getAttribute('aria-expanded')).toBe(
      'false'
    );
    expect(screen.getByLabelText('工作流编辑画布')).toBeTruthy();
    expect(screen.getByRole('button', { name: '检查' })).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: '校验结果' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '检查' }));
    expect(await screen.findByRole('dialog', { name: '校验结果' })).toBeTruthy();
    expect(screen.getByText('工作流结构校验通过')).toBeTruthy();
    expect(screen.getByRole('tab', { name: '输入输出' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: '配置智能体' })).toBeNull();
  });

  it('dismisses the desktop node catalog and preserves the action clicked outside', async () => {
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');
    const add = screen.getByRole('button', { name: '添加节点' });
    fireEvent.click(add);
    const panel = await screen.findByRole('dialog', { name: '节点组件' });
    expect(panel.getAttribute('aria-modal')).toBe('false');
    expect(add.getAttribute('aria-controls')).toBe(panel.id);
    const search = within(panel).getByRole('textbox');
    expect(document.activeElement).toBe(search);
    const insert = within(panel).getByRole('button', { name: '插入节点' });
    expect(insert.hasAttribute('disabled')).toBe(true);
    fireEvent.click(within(panel).getByRole('button', { name: /条件分支/ }));
    expect(insert.hasAttribute('disabled')).toBe(false);
    fireEvent.change(search, { target: { value: '文本处理' } });
    expect(insert.hasAttribute('disabled')).toBe(true);
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '节点组件' })).toBeNull();
    expect(document.activeElement).toBe(add);
    fireEvent.click(add);
    fireEvent.click(add);
    expect(add.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(add);
    const finder = screen.getByRole('button', { name: '查找节点' });
    fireEvent.pointerDown(finder);
    fireEvent.click(finder);
    expect(screen.queryByRole('dialog', { name: '节点组件' })).toBeNull();
    expect(await screen.findByRole('dialog', { name: '定位节点' })).toBeTruthy();
  });

  it('adds a clicked serial node without rewriting the control flow', async () => {
    workflowDraftQueryResult.data = buildDraftData(customSpec);
    projectQueryResult.data = { id: 'project-1', name: '自定义智能体', version: 1 };
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    expect(screen.getByRole('status', { name: '节点添加位置' }).textContent).toBe(
      '单击独立添加，不会自动连线；拖到连线上可直接插入'
    );
    const originalControlFlow = screen.getByRole('status', { name: '控制流' }).textContent;
    fireEvent.click(screen.getByRole('button', { name: '模拟添加提示词节点' }));

    await waitFor(() => {
      expect(screen.getByRole('status', { name: '画布节点' }).textContent).toContain('prompt');
    });
    expect(screen.getByRole('status', { name: '控制流' }).textContent).toBe(originalControlFlow);

    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    await waitFor(() =>
      expect(screen.getByRole('status', { name: '画布节点' }).textContent).not.toContain('prompt')
    );
    expect(screen.getByRole('status', { name: '控制流' }).textContent).toBe(originalControlFlow);
  });

  it('adds a clicked branch node without inventing a join or any connections', async () => {
    workflowDraftQueryResult.data = buildDraftData(customSpec);
    projectQueryResult.data = { id: 'project-1', name: '自定义智能体', version: 1 };
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    const originalControlFlow = screen.getByRole('status', { name: '控制流' }).textContent;
    fireEvent.click(screen.getByRole('button', { name: '模拟添加条件节点' }));

    await waitFor(() => {
      expect(screen.getByRole('status', { name: '画布节点' }).textContent).toContain('condition');
    });
    expect(screen.getByRole('status', { name: '画布节点' }).textContent).not.toContain(
      'condition-join'
    );
    expect(screen.getByRole('status', { name: '控制流' }).textContent).toBe(originalControlFlow);
  });

  it('keeps explicit line insertion available for a complete branch block', async () => {
    workflowDraftQueryResult.data = buildDraftData(customSpec);
    projectQueryResult.data = { id: 'project-1', name: '自定义智能体', version: 1 };
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    fireEvent.click(screen.getByRole('button', { name: '模拟在开始连线添加条件节点' }));

    await waitFor(() => {
      expect(screen.getByRole('status', { name: '控制流' }).textContent).toContain(
        'start:success→condition:control'
      );
    });
    const controlFlow = screen.getByRole('status', { name: '控制流' }).textContent;
    expect(controlFlow).toContain('condition:if→condition-join:if');
    expect(controlFlow).toContain('condition:else→condition-join:else');
    expect(controlFlow).toContain('condition-join:success→compose-answer:control');
    expect(controlFlow).not.toContain('start:success→compose-answer:control');
  });

  it('keeps palette placement detached after selecting a serial node', async () => {
    workflowDraftQueryResult.data = buildDraftData(customSpec);
    projectQueryResult.data = { id: 'project-1', name: '自定义智能体', version: 1 };
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    expect(screen.getByRole('status', { name: '节点添加位置' }).textContent).toBe(
      '单击独立添加，不会自动连线；拖到连线上可直接插入'
    );
    fireEvent.click(screen.getByRole('button', { name: '模拟选择节点' }));
    expect(screen.getByRole('status', { name: '节点添加位置' }).textContent).toBe(
      '单击独立添加，不会自动连线；拖到连线上可直接插入'
    );
    const originalControlFlow = screen.getByRole('status', { name: '控制流' }).textContent;
    fireEvent.click(screen.getByRole('button', { name: '模拟添加提示词节点' }));

    await waitFor(() => {
      expect(screen.getByRole('status', { name: '画布节点' }).textContent).toContain('prompt');
    });
    expect(screen.getByRole('status', { name: '控制流' }).textContent).toBe(originalControlFlow);
  });

  it('continues the serial chain from the exact output selected on the canvas', async () => {
    workflowDraftQueryResult.data = buildDraftData(customSpec);
    projectQueryResult.data = { id: 'project-1', name: '自定义智能体', version: 1 };
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    fireEvent.click(screen.getByRole('button', { name: '模拟从提示词出口继续' }));

    await waitFor(() => {
      expect(screen.getByRole('status', { name: '控制流' }).textContent).toContain(
        'compose-answer:success→transform:control'
      );
    });
    expect(screen.getByRole('status', { name: '控制流' }).textContent).toContain(
      'transform:success→end:control'
    );
    expect(screen.getByRole('status', { name: '控制流' }).textContent).not.toContain(
      'compose-answer:success→end:control'
    );
  });

  it('inserts into the exact line selected on the canvas', async () => {
    workflowDraftQueryResult.data = buildDraftData(customSpec);
    projectQueryResult.data = { id: 'project-1', name: '自定义智能体', version: 1 };
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    fireEvent.click(screen.getByRole('button', { name: '模拟插入指定连线' }));

    await waitFor(() => {
      expect(screen.getByRole('status', { name: '控制流' }).textContent).toContain(
        'start:success→transform:control'
      );
    });
    const controlFlow = screen.getByRole('status', { name: '控制流' }).textContent;
    expect(controlFlow).toContain('transform:success→compose-answer:control');
    expect(controlFlow).toContain('compose-answer:success→end:control');
    expect(controlFlow).not.toContain('start:success→compose-answer:control');
  });

  it('keeps workflow validation separate from the legacy agent version flow', async () => {
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    fireEvent.click(screen.getByRole('button', { name: '检查' }));
    expect(await screen.findByRole('dialog', { name: '校验结果' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '生成可发布版本' })).toBeNull();
    expect(screen.queryByRole('dialog', { name: '生成可发布版本' })).toBeNull();
  });

  it('finds and reveals a node without leaving the canvas', async () => {
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    fireEvent.click(screen.getByRole('button', { name: '查找节点' }));
    const dialog = screen.getByRole('dialog', { name: '定位节点' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: '搜索画布节点' }), {
      target: { value: 'model-call' }
    });
    fireEvent.click(
      within(dialog).getByRole('button', {
        name: '定位大模型调用'
      })
    );

    expect(screen.getByRole('status', { name: '定位节点' }).textContent).toBe('model-call');
    expect(dialog.classList.contains('ant-zoom-leave')).toBe(true);
  });

  it('saves the latest node form value after the canvas marks and commits it', async () => {
    mutation.mutateAsync.mockImplementationOnce(async (variables: unknown) => {
      const request = variables as { spec: typeof conversationalWorkflowSpec };
      return {
        ...workflowDraftQueryResult.data,
        spec: request.spec,
        version: workflowDraftQueryResult.data.version + 1
      };
    });
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    fireEvent.click(screen.getByRole('button', { name: '模拟节点表单变更' }));
    const save = screen.getByRole('button', { name: '保存草稿' });
    expect(save.hasAttribute('disabled')).toBe(false);
    fireEvent.click(save);

    await waitFor(() => expect(mutation.mutateAsync).toHaveBeenCalledTimes(1));
    const request = mutation.mutateAsync.mock.calls[0]?.[0] as {
      spec: typeof conversationalWorkflowSpec;
    };
    const model = request.spec.graph.nodes.find(({ kind }) => kind === 'ModelCall');
    expect(model?.kind === 'ModelCall' ? model.config.modelCall.instructions : undefined).toBe(
      '刚刚在节点内编辑的任务说明'
    );
    await waitFor(() => expect(updateEditorMutation).toHaveBeenCalledTimes(1));
    expect(
      (
        updateEditorMutation.mock.calls[0]?.[0] as {
          document: typeof editorQueryResult.data.document;
        }
      ).document.viewport
    ).toEqual({ x: 96, y: 128, zoom: 1.2 });
  });

  it('automatically saves the latest node form value after editing becomes idle', async () => {
    vi.useFakeTimers();
    mutation.mutateAsync.mockImplementationOnce(async (variables: unknown) => {
      const request = variables as { spec: typeof conversationalWorkflowSpec };
      return {
        ...workflowDraftQueryResult.data,
        spec: request.spec,
        version: workflowDraftQueryResult.data.version + 1
      };
    });
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    fireEvent.click(screen.getByRole('button', { name: '模拟节点表单变更' }));
    expect(mutation.mutateAsync).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    expect(mutation.mutateAsync).toHaveBeenCalledTimes(1);
    const request = mutation.mutateAsync.mock.calls[0]?.[0] as {
      spec: typeof conversationalWorkflowSpec;
    };
    const model = request.spec.graph.nodes.find(({ kind }) => kind === 'ModelCall');
    expect(model?.kind === 'ModelCall' ? model.config.modelCall.instructions : undefined).toBe(
      '刚刚在节点内编辑的任务说明'
    );
    expect(screen.queryByText('草稿已保存')).toBeNull();
  });

  it('automatically persists a FlowGram-native serial connection into the workflow draft', async () => {
    vi.useFakeTimers();
    const disconnectedSpec = structuredClone(customSpec);
    disconnectedSpec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'end', port: 'control' }
      }
    ];
    workflowDraftQueryResult.data = buildDraftData(disconnectedSpec);
    mutation.mutateAsync.mockImplementationOnce(async (variables: unknown) => {
      const request = variables as { spec: typeof customSpec };
      return {
        ...workflowDraftQueryResult.data,
        spec: request.spec,
        version: workflowDraftQueryResult.data.version + 1
      };
    });
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    fireEvent.click(screen.getByRole('button', { name: '模拟原生连线变更' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    expect(mutation.mutateAsync).toHaveBeenCalledTimes(1);
    const request = mutation.mutateAsync.mock.calls[0]?.[0] as {
      spec: typeof customSpec;
    };
    const middle = request.spec.graph.nodes.find(({ kind }) => kind !== 'Start' && kind !== 'End');
    expect(middle).toBeTruthy();
    expect(request.spec.graph.controlEdges).toEqual([
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: middle!.id, port: 'control' }
      },
      {
        from: { nodeId: middle!.id, port: 'success' },
        to: { nodeId: 'end', port: 'control' }
      }
    ]);
  });

  it('keeps FlowGram line edits live while an earlier draft save is still pending', async () => {
    const disconnectedSpec = structuredClone(customSpec);
    disconnectedSpec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'end', port: 'control' }
      }
    ];
    workflowDraftQueryResult.data = buildDraftData(disconnectedSpec);
    mutation.isPending = true;

    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    expect(screen.getByLabelText('画布只读状态').textContent).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: '模拟原生连线变更' }));

    await waitFor(() => {
      expect(screen.getByLabelText('控制流').textContent).toBe(
        'start:success→compose-answer:control|compose-answer:success→end:control'
      );
    });
    const nodeIdsBeforeAdd = screen.getByLabelText('画布节点').textContent;
    fireEvent.click(screen.getByRole('button', { name: '模拟添加提示词节点' }));
    await waitFor(() => {
      expect(screen.getByLabelText('画布节点').textContent).not.toBe(nodeIdsBeforeAdd);
    });
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    await waitFor(() => {
      expect(screen.getByLabelText('画布节点').textContent).toBe(nodeIdsBeforeAdd);
    });
    expect(screen.queryByText('草稿正在保存，请等待当前保存完成')).toBeNull();
  });

  it('saves the canonical workflow with Ctrl/Cmd+S instead of opening browser save', async () => {
    mutation.mutateAsync.mockImplementationOnce(async (variables: unknown) => {
      const request = variables as { spec: typeof conversationalWorkflowSpec };
      return {
        ...workflowDraftQueryResult.data,
        spec: request.spec,
        version: workflowDraftQueryResult.data.version + 1
      };
    });
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    fireEvent.click(screen.getByRole('button', { name: '模拟节点表单变更' }));
    const save = screen.getByRole('button', { name: '保存草稿' });
    const shortcutEvent = new KeyboardEvent('keydown', {
      key: 's',
      ctrlKey: true,
      bubbles: true,
      cancelable: true
    });
    act(() => window.dispatchEvent(shortcutEvent));

    expect(shortcutEvent.defaultPrevented).toBe(true);
    expect(save.getAttribute('aria-keyshortcuts')).toBe('Control+S Meta+S');
    await waitFor(() => expect(mutation.mutateAsync).toHaveBeenCalledTimes(1));
    const request = mutation.mutateAsync.mock.calls[0]?.[0] as {
      spec: typeof conversationalWorkflowSpec;
    };
    const model = request.spec.graph.nodes.find(({ kind }) => kind === 'ModelCall');
    expect(model?.kind === 'ModelCall' ? model.config.modelCall.instructions : undefined).toBe(
      '刚刚在节点内编辑的任务说明'
    );
  });

  it('opens trial run with Ctrl/Cmd+Enter without hijacking node form input', async () => {
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    const trial = screen.getByRole('button', { name: '调试' });
    expect(trial.getAttribute('aria-keyshortcuts')).toBe('Control+Enter Meta+Enter');

    fireEvent.keyDown(screen.getByRole('textbox', { name: '模拟节点表单输入' }), {
      key: 'Enter',
      ctrlKey: true
    });
    expect(screen.queryByRole('region', { name: '工作流调试' })).toBeNull();

    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true });
    expect(await screen.findByRole('region', { name: '工作流调试' })).toBeTruthy();
  });

  it('keeps workflow saving separate from its independent release drawer', async () => {
    mutation.mutateAsync.mockImplementationOnce(async (variables: unknown) => {
      const request = variables as { spec: typeof conversationalWorkflowSpec };
      return {
        ...workflowDraftQueryResult.data,
        spec: request.spec,
        version: workflowDraftQueryResult.data.version + 1
      };
    });
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    fireEvent.click(screen.getByRole('button', { name: '模拟节点表单变更' }));
    expect(screen.getByRole('button', { name: '版本与发布' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '保存草稿' }));

    await waitFor(() => expect(mutation.mutateAsync).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog', { name: '版本与发布' })).toBeNull();
  });

  it('applies the same readiness gate to a publish deep link', async () => {
    const invalidSpec = structuredClone(conversationalWorkflowSpec);
    invalidSpec.graph.nodes.push(structuredClone(invalidSpec.graph.nodes[0]!));
    workflowDraftQueryResult.data = buildDraftData(invalidSpec);
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1&publish=1');

    await waitFor(() => {
      expect(screen.getByText(/项待处理/)).toBeTruthy();
    });
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 200));
    });
    expect(screen.queryByRole('dialog', { name: '发布工作流' })).toBeNull();
    expect(screen.queryByRole('dialog', { name: '连接运行智能体' })).toBeNull();
  });

  it('restores the matching canvas editor snapshot when undoing and redoing', async () => {
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    expect(screen.getByRole('status', { name: '画布视口' }).textContent).toContain('"x":24');
    fireEvent.click(screen.getByRole('button', { name: '模拟节点表单变更' }));
    expect(screen.getByRole('status', { name: '画布视口' }).textContent).toContain('"x":96');

    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    expect(screen.getByRole('status', { name: '画布视口' }).textContent).toContain('"x":24');

    fireEvent.click(screen.getByRole('button', { name: '重做' }));
    expect(screen.getByRole('status', { name: '画布视口' }).textContent).toContain('"x":96');
  });

  it('opens validation from the canvas status and reveals the selected issue node', async () => {
    const invalidSpec = structuredClone(customSpec);
    invalidSpec.graph.nodes.push(structuredClone(invalidSpec.graph.nodes[0]!));
    workflowDraftQueryResult.data = buildDraftData(invalidSpec);
    projectQueryResult.data = { id: 'project-1', name: '自定义智能体', version: 1 };
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    fireEvent.click(screen.getByRole('button', { name: '检查' }));
    expect(await screen.findByRole('dialog', { name: '校验结果' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /有两个步骤发生了冲突/ }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '校验结果' })).toBeNull();
    });
    expect(screen.getByRole('status', { name: '定位节点' }).textContent).toBe('start');
  });

  it('removes an invalid hidden connection from the canonical graph and restores it with undo', async () => {
    const invalidSpec = structuredClone(customSpec);
    invalidSpec.graph.controlEdges.push(structuredClone(invalidSpec.graph.controlEdges[0]!));
    workflowDraftQueryResult.data = buildDraftData(invalidSpec);
    projectQueryResult.data = { id: 'project-1', name: '自定义智能体', version: 1 };
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    const originalControlFlow = screen.getByRole('status', { name: '控制流' }).textContent;
    fireEvent.click(screen.getByRole('button', { name: '检查' }));
    fireEvent.click(
      await screen.findByRole('button', {
        name: /移除无效连线/
      })
    );

    await waitFor(() => {
      expect(screen.getByRole('status', { name: '控制流' }).textContent).not.toBe(
        originalControlFlow
      );
    });
    expect(screen.getByRole('status', { name: '控制流' }).textContent?.split('|')).toHaveLength(
      invalidSpec.graph.controlEdges.length - 1
    );

    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    expect(screen.getByRole('status', { name: '控制流' }).textContent).toBe(originalControlFlow);
  });

  it('opens debug chat without turning the entry button into a validation action', async () => {
    const invalidSpec = structuredClone(customSpec);
    invalidSpec.graph.nodes.push(structuredClone(invalidSpec.graph.nodes[0]!));
    workflowDraftQueryResult.data = buildDraftData(invalidSpec);
    projectQueryResult.data = { id: 'project-1', name: '自定义智能体', version: 1 };
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    const trial = screen.getByRole('button', { name: '调试' });
    expect(trial.hasAttribute('disabled')).toBe(false);
    fireEvent.click(trial);

    expect(screen.queryByRole('dialog', { name: '校验结果' })).toBeNull();
    expect(await screen.findByRole('region', { name: '工作流调试' })).toBeTruthy();
    expect(screen.queryByLabelText('工作流编辑画布')).toBeNull();
    expect(screen.queryByRole('dialog', { name: '连接运行智能体' })).toBeNull();
    expect(await screen.findByRole('button', { name: '重新调试' })).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: '校验结果' })).toBeNull();
  });

  it('uses the trial-run shortcut to open the panel even when validation issues remain', async () => {
    const invalidSpec = structuredClone(customSpec);
    invalidSpec.graph.nodes.push(structuredClone(invalidSpec.graph.nodes[0]!));
    workflowDraftQueryResult.data = buildDraftData(invalidSpec);
    projectQueryResult.data = { id: 'project-1', name: '自定义智能体', version: 1 };
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true });

    expect(await screen.findByRole('region', { name: '工作流调试' })).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: '校验结果' })).toBeNull();
  });

  it('shows a business name instead of an internal id when entering a subcanvas', async () => {
    const subcanvasSpec = structuredClone(customSpec);
    const loop = createCatalogNode('Loop', 'loop-customer-records');
    loop.displayName = '逐条处理客户记录';
    subcanvasSpec.graph.nodes.push(loop);
    workflowDraftQueryResult.data = buildDraftData(subcanvasSpec);
    projectQueryResult.data = { id: 'project-1', name: '自定义智能体', version: 1 };
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    fireEvent.click(screen.getByRole('button', { name: '模拟选择子画布节点' }));
    fireEvent.click(await screen.findByRole('button', { name: '进入所选子画布' }));

    expect(screen.getByText('子画布 · 逐条处理客户记录')).toBeTruthy();
    expect(screen.queryByText('子画布 · loop-customer-records')).toBeNull();
  });

  it('offers draft suggestions from the workflow header and layout from the canvas', async () => {
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    expect(await screen.findByRole('button', { name: '自动整理节点' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '在 KeeCo 中优化' }));
    expect(await screen.findByRole('dialog', { name: '生成草稿建议' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '更多画布操作' })).toBeNull();
  });

  it('opens real workflow trial run as a docked panel while keeping the canvas visible', async () => {
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    fireEvent.click(screen.getByRole('button', { name: '调试' }));

    expect(screen.queryByRole('dialog', { name: '调试对话' })).toBeNull();
    expect(await screen.findByRole('region', { name: '工作流调试' })).toBeTruthy();
    expect(screen.queryByLabelText('工作流编辑画布')).toBeNull();
    expect(await screen.findByRole('button', { name: '重新调试' })).toBeTruthy();
    expect(screen.queryByText('事件数据')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '关闭调试' }));
    expect(screen.queryByRole('region', { name: '工作流调试' })).toBeNull();
    expect(screen.getByLabelText('工作流编辑画布')).toBeTruthy();
  });

  it('opens the workflow trial panel without requiring a bound runtime agent', async () => {
    agentsFixture = [
      {
        id: 'agent-1',
        name: '支持智能体',
        description: '回答支持问题',
        boundWorkflowId: undefined,
        version: 1
      }
    ];
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    fireEvent.click(screen.getByRole('button', { name: '调试' }));

    expect(screen.queryByRole('dialog', { name: '连接运行智能体' })).toBeNull();
    expect(await screen.findByRole('region', { name: '工作流调试' })).toBeTruthy();
  });

  it('keeps node editing on canvas when the selection changes', async () => {
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    expect(screen.queryByRole('dialog', { name: '校验结果' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '模拟选择节点' }));
    expect(screen.queryByRole('dialog', { name: '校验结果' })).toBeNull();
  });

  it('keeps canvas resources stable across selection-only rerenders', async () => {
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    const initialResources = observeCanvasResources.mock.calls.at(-1)?.[0];
    fireEvent.click(screen.getByRole('button', { name: '模拟选择节点' }));

    expect(observeCanvasResources.mock.calls.at(-1)?.[0]).toBe(initialResources);
  });

  it('wires node resource reload actions to their source queries', async () => {
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    const resources = observeCanvasResources.mock.calls.at(-1)?.[0] as {
      onRetryModels?: () => void;
      onRetryPlugins?: () => void;
      onRetryAgentRevisions?: () => void;
    };
    resources.onRetryModels?.();
    resources.onRetryPlugins?.();

    expect(selfModelsRefetch).toHaveBeenCalledTimes(1);
    expect(pluginProjectsRefetch).toHaveBeenCalledTimes(1);
    expect(skillProjectsRefetch).toHaveBeenCalledTimes(1);
    expect(resources.onRetryAgentRevisions).toEqual(expect.any(Function));
  });

  it('redirects /workflow without id to the workflow-list creation modal', async () => {
    const { router } = await renderWorkbench('/tenant/workflow?tid=tenant-1');

    await waitFor(() => {
      expect(router.state.location.pathname + router.state.location.search).toBe(
        '/tenant/workflows?tid=tenant-1&create=workflow'
      );
    });
    expect(screen.getByLabelText('工作流列表')).toBeTruthy();
  });

  it('keeps non-isomorphic agent drafts in studio instead of rewriting the route', async () => {
    draftQueryResult.data = buildDraftData(customAgentSpec);
    projectQueryResult.data = { id: 'project-1', name: '自定义智能体', version: 1 };
    await renderWorkbench('/tenant/agent/studio?tid=tenant-1&id=project-1');

    expect(await screen.findByRole('region', { name: '配置智能体' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '调试' }));
    expect(screen.getByRole('region', { name: '调试会话' })).toBeTruthy();
    expect(screen.queryByLabelText('工作流编辑画布')).toBeNull();
  }, 15_000);

  it('keeps legacy named drafts on workspace canvas without a full-width warning block', async () => {
    workflowDraftQueryResult.data = buildDraftData(customSpec);
    workflowDraftQueryResult.data.spec.metadata.name = '工作流主记录名称';
    projectQueryResult.data = { id: 'project-1', name: '工作流主记录名称', version: 1 };
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    expect(
      (screen.getByRole('textbox', { name: '画布工作流名称' }) as HTMLInputElement).value
    ).toBe('工作流主记录名称');
    expect(screen.queryByText('已进入自定义编排')).toBeNull();
    expect(screen.getByLabelText('工作流编辑画布')).toBeTruthy();
    expect(within(screen.getByLabelText('工作流信息')).queryByText(/^v3$/)).toBeNull();
    expect(screen.queryByRole('region', { name: '配置智能体' })).toBeNull();
    expect(screen.queryByRole('button', { name: '返回会话式配置' })).toBeNull();
  });

  it('keeps edits to the workflow goal in the draft and undoes a whole edit', async () => {
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    fireEvent.click(screen.getByRole('button', { name: '编辑目标' }));
    const goal = screen.getByRole('textbox', { name: '工作流目标' });
    fireEvent.change(goal, { target: { value: '整理工单' } });
    fireEvent.change(goal, { target: { value: '整理工单并按库存分流' } });
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    expect(screen.getByText('整理工单并按库存分流')).toBeTruthy();
    expect(screen.getByRole('button', { name: '保存草稿' })).toHaveProperty('disabled', false);

    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    fireEvent.click(screen.getByRole('button', { name: '编辑目标' }));
    expect(screen.getByRole('textbox', { name: '工作流目标' })).toHaveProperty(
      'value',
      '回答支持问题'
    );
  });

  it('edits and saves a legacy workflow name from the settings panel', async () => {
    workflowDraftQueryResult.data = buildDraftData(customSpec);
    workflowDraftQueryResult.data.spec.metadata.name = '自定义编排';
    projectQueryResult.data = { id: 'project-1', name: '自定义编排', version: 7 };
    renameWorkflowMutation.mutateAsync.mockImplementationOnce(async (variables: unknown) => {
      const request = variables as { name: string };
      return {
        ...projectQueryResult.data,
        name: request.name,
        version: 8
      };
    });
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    const nameInput = screen.getByRole('textbox', {
      name: '画布工作流名称'
    }) as HTMLInputElement;
    expect(nameInput.value).toBe('自定义编排');
    fireEvent.focus(nameInput);
    fireEvent.change(nameInput, { target: { value: '客户反馈分流' } });
    fireEvent.keyDown(nameInput, { key: 'Enter' });

    await waitFor(() => {
      expect(renameWorkflowMutation.mutateAsync).toHaveBeenCalledWith({
        workflowId: 'project-1',
        expectedVersion: 7,
        name: '客户反馈分流'
      });
    });
    expect(mutation.mutateAsync).not.toHaveBeenCalled();
    expect(workflowDraftQueryResult.data.spec.metadata.name).toBe('自定义编排');
    expect(screen.getByRole('button', { name: '保存草稿' }).hasAttribute('disabled')).toBe(true);
    expect(nameInput.value).toBe('客户反馈分流');
  });

  it('does not retry the same editor change after a non-conflict save failure', async () => {
    vi.useFakeTimers();
    updateEditorError = new Error(
      'Required Agent lifecycle field is missing: editor document fields.'
    );
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    fireEvent.click(screen.getByRole('button', { name: '模拟视口变更' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(updateEditorMutation).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(updateEditorMutation).toHaveBeenCalledTimes(1);
  });

  it('lets the author retry a failed layout save without moving the canvas again', async () => {
    vi.useFakeTimers();
    updateEditorError = new Error('画布布局暂时无法保存');
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    fireEvent.click(screen.getByRole('button', { name: '模拟视口变更' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(810);
    });

    expect(updateEditorMutation).toHaveBeenCalledTimes(1);
    expect(screen.getByText('布局保存失败')).toBeTruthy();
    const retry = screen.getByRole('button', { name: '重试保存布局' });
    expect(retry.hasAttribute('disabled')).toBe(false);

    updateEditorError = undefined;
    fireEvent.click(retry);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });

    expect(updateEditorMutation).toHaveBeenCalledTimes(2);
    expect(screen.getByText('已保存')).toBeTruthy();
  });

  it('keeps a recoverable local copy when a newer remote draft causes a save conflict', async () => {
    const remoteSpec = structuredClone(conversationalWorkflowSpec);
    const remoteModel = remoteSpec.graph.nodes.find(({ kind }) => kind === 'ModelCall');
    if (remoteModel?.kind === 'ModelCall') {
      remoteModel.config.modelCall.instructions = '另一位编辑者保存的任务说明';
    }
    const remoteDraft = {
      ...buildDraftData(remoteSpec),
      version: 4
    };
    mutation.mutateAsync
      .mockRejectedValueOnce(new ApiError(409, '草稿版本冲突'))
      .mockImplementationOnce(async (variables: unknown) => {
        const request = variables as { spec: typeof conversationalWorkflowSpec };
        return {
          ...remoteDraft,
          spec: request.spec,
          version: 5
        };
      });
    workflowDraftQueryResult.refetch.mockImplementationOnce(async () => {
      workflowDraftQueryResult.data = remoteDraft;
      return { data: remoteDraft };
    });
    editorQueryResult.refetch.mockResolvedValueOnce({ data: editorQueryResult.data });
    await renderWorkbench('/tenant/workflow?tid=tenant-1&id=project-1');

    fireEvent.click(screen.getByRole('button', { name: '模拟节点表单变更' }));
    fireEvent.click(screen.getByRole('button', { name: '保存草稿' }));
    expect(await screen.findByText('草稿已被其他编辑者更新')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '加载最新版本' }));
    expect(await screen.findByText('已保留本地修改')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '恢复本地修改' }));
    const confirm = await screen.findByRole('dialog', { name: '恢复本地修改？' });
    fireEvent.click(within(confirm).getByRole('button', { name: '恢复本地修改' }));

    const save = await screen.findByRole('button', { name: '保存草稿' });
    fireEvent.click(save);
    await waitFor(() => expect(mutation.mutateAsync).toHaveBeenCalledTimes(2));

    const retry = mutation.mutateAsync.mock.calls[1]?.[0] as {
      expectedVersion: number;
      spec: typeof conversationalWorkflowSpec;
    };
    const recoveredModel = retry.spec.graph.nodes.find(({ kind }) => kind === 'ModelCall');
    expect(retry.expectedVersion).toBe(4);
    expect(
      recoveredModel?.kind === 'ModelCall'
        ? recoveredModel.config.modelCall.instructions
        : undefined
    ).toBe('刚刚在节点内编辑的任务说明');
  });
});
