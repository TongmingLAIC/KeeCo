import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  AgentDebugConversationContext,
  type SessionAgentDebugConversationProps
} from '@keeco/shared/pluginUI/agentDebug';
import type { ComponentType } from 'react';
import { createPortal } from 'react-dom';
import { useManagementDraft } from '@keeco/shared/auth/managementDrafts';
import { assetLocalization, localizedAssetField } from '@keeco/contracts';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { isDebugExecutionLocationUpdate } from './model/workbenchNavigation';

import { DEFAULT_AGENT_AVATARS, PageHeader, ProPageContainer } from '@keeco/components/advanced';
import { AssetLocalizationEditor } from '@keeco/components/advanced/AssetLocalizationEditor';
import { useDesktopWindow } from '@keeco/components/advanced/DesktopWindowContext';
import {
  Alert,
  App,
  Button,
  DialogSurface,
  IconButton,
  Drawer,
  Form,
  Grid,
  Input,
  Modal,
  Select,
  Space,
  SaveButton,
  Spin,
  StateIcon,
  TableActionGroup,
  Typography
} from '@keeco/components/basic';
import { localizedAsset } from '@keeco/contracts';
import {
  AGENT_API_VERSION,
  AGENT_KIND,
  stableCanonicalWorkflowJSON,
  WORKFLOW_API_VERSION,
  WORKFLOW_KIND,
  type AgentSpec,
  type ConditionBranch,
  type WorkflowNativeNodeKind,
  type WorkflowSpec
} from '@keeco/plugins/agents/client/lifecycle';
import { agentLifecycleApi } from '@keeco/plugins/authoring/client/api/agentLifecycle';
import {
  ApiError,
  maasGatewayApi,
  readAgentAttachmentBlob,
  selfModelsApi,
  uploadAgentAttachment,
  type AuthorizedModelAuthoringView,
  type GatewayModelView
} from '@keeco/shared/api';
import { workflowApi } from '@keeco/plugins/workflows/client/api/workflow';
import {
  type Agent,
  type EditorDocument,
  type PluginProviderSelection,
  type WorkflowSecurityMaterial
} from '@keeco/shared/api/types/agentLifecycle';
import { queryKeys, useSelfModelsAuthoring } from '@keeco/shared/hooks';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import { useTenantAgentGrants } from '@keeco/plugins/agents/client/hooks/catalog';
import { useSelfSkills, useTenantSkills } from '@keeco/plugins/skills/client/hooks/skills';
import {
  useAgent,
  useAgentDraft,
  useAgentEditorDocument,
  useAgentReleases,
  useAgentMcpTools,
  useAgentPlugins,
  useAgents,
  useCreateAgent,
  useCreateWorkflowDebugSnapshot,
  useRenameWorkflow,
  useSelfAgentPlugins,
  useStartAgentConstruction,
  useUpdateAgentDraft,
  useUpdateAgentEditorDocument,
  useUpdateWorkflowDraft,
  useUpdateWorkflowEditorDocument,
  useWorkflow,
  useWorkflowApprovers,
  useWorkflowDraft,
  useWorkflowEditorDocument,
  useWorkflows
} from '@keeco/plugins/authoring/client/hooks/agentLifecycle';
import { useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  BadgeCheck,
  Focus,
  GitFork,
  LayoutGrid,
  Link2,
  PanelRight,
  Play,
  Plus,
  Redo2,
  Search,
  Sparkles,
  Undo2,
  Workflow as WorkflowIcon
} from 'lucide-react';
import {
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  Navigate,
  type BlockerFunction,
  useBlocker,
  useLocation,
  useNavigate,
  useSearchParams
} from 'react-router-dom';
import './agentWorkflowAuthoring.css';
import { buildAgentKey } from './authoringIdentity';
import { WorkflowCanvas } from './canvas/WorkflowCanvas';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import {
  createDefaultEditorDocument,
  ensureEndNodesBindWorkflowOutput,
  resolveSubcanvasNodeIds,
  WorkflowCanvasAdapter,
  type WorkflowSemanticCommand
} from './canvas/WorkflowCanvasAdapter';
import type { WorkflowNodeResources } from './canvas/workflowNodeResources';
import {
  AgentDraftConversation,
  AgentDraftReview,
  type DraftReview
} from './components/AgentDraftConversation';
import {
  AgentConsoleReleasePanel,
  AgentConsoleSideCard,
  agentEditingStatus
} from './components/AgentConsoleReleasePanel';
import { findAgentGrant } from './model/agentCatalogPresentation';
import { AgentDebugSession } from './components/AgentDebugSession';
import { AiAssistDialog } from './components/AiAssistDialog';
import { ConversationalConfigPanel } from './components/ConversationalConfigPanel';
import { ConversationalStudioLayout } from './components/ConversationalStudioLayout';
import { NodeCatalog, type WorkflowCatalogMaterialKey } from './components/NodeCatalog';
import { writeStoredWorkflowId } from './components/PluginConfigSection';
import { WorkflowNodeFinder } from './components/WorkflowNodeFinder';
import { WorkflowSettingsPanel } from './components/WorkflowSettingsPanel';
import { WorkflowValidationModal } from './components/WorkflowValidationModal';
import {
  createCatalogNode,
  createRunnableAgentSpec,
  ensureEmployeeCallableTrigger,
  ensureWorkflowRuntimeSchemas
} from './model/agentDraftFactory';
import { presentAgentIssue } from './model/agentIssuePresentation';
import { presentWorkflowCanvasMeta } from './model/workflowInterfacePresentation';
import {
  AgentPublishFlowError,
  buildPublishPluginProviderSelections,
  executeAgentPersonalUseFlow,
  executeAgentPublishFlow,
  type AgentPublishFlowClient,
  type AgentPublishProgress
} from './model/agentPublishFlow';
import {
  importStudioForAgent,
  isPlatformNativeAgent,
  type AgentImportStudioKind
} from './model/agentStudioAccess';
import {
  applyConversationalModelPin,
  isConversationalTemplateGraph,
  STUDIO_PENDING_MODEL_CATALOG_ID,
  STUDIO_PENDING_MODEL_ID
} from './model/conversationalTemplate';
import {
  applyAssistSuggestions,
  type AiAssistFieldId,
  type AiAssistFillResult
} from './model/aiAssistFill';
import { collectPublishBlockers } from './model/publishReadiness';
import {
  appendAuthorizationGroup,
  authorizationGroupReconnectEdge,
  createUCPDAPAuthorizationGroup
} from './model/ucpDapAuthorizationGroup';
import {
  applyUCPDAPAuthorizationRecipe,
  createUCPDAPAuthorizationRecipe,
  UCP_DAP_AUTHORIZATION_MATERIAL_KEY,
  UCP_DAP_OPERATIONS,
  UCP_DAP_PLUGIN_BINDING_ID,
  UCP_DAP_PLUGIN_DEPENDENCY_ID
} from './model/ucpDapAuthorizationRecipe';
import { requestWorkflowDraftProposal, type WorkflowDraftProposal } from './model/workflowDraft';
import {
  buildWorkflowNodeDisplayLabels,
  type WorkflowRuntimeSnapshot
} from './model/workflowExecutionPresentation';
import {
  planNodeGroupDeletion,
  planSerialGraphConnection,
  planSerialNodeInsertion,
  workflowControlFlowPresentation,
  planStructuredNodeInsertion
} from './model/workflowGraphEditing';
import { presentWorkflowIssue } from './model/workflowIssuePresentation';
import { resolveAgentWorkbenchKind, resolveAgentWorkbenchMode } from './workbenchKind';
import {
  isStructuredJoinSourceKind,
  supportsSubcanvas,
  workflowCatalogInsertionContext
} from './model/workflowPorts';
import {
  bindWorkflowAgentDependency,
  bindWorkflowModelDependency,
  bindWorkflowPluginDependency,
  bindWorkflowStructuredJoin,
  bindWorkflowWorkflowCompensation,
  bindWorkflowWorkflowDependency,
  buildWorkflowPluginResources,
  reconcileWorkflowResourceReferences,
  setWorkflowExtensionInputSchema,
  updateWorkflowDecisionBranches,
  updateWorkflowParallelBranches
} from './model/workflowResourceBinding';
import {
  isRemovableWorkflowEdgeIssue,
  validateAgentSpecDraft,
  validateWorkflowSpecDraft,
  workflowIssueTargetNodeId,
  type WorkflowValidationIssue
} from './model/workflowValidation';

const LazyDebugDrawer = lazy(() =>
  import('./components/DebugDrawer').then(({ DebugDrawer }) => ({ default: DebugDrawer }))
);
const LazyPublishAgentModal = lazy(() =>
  import('./components/PublishAgentModal').then(({ PublishAgentModal }) => ({
    default: PublishAgentModal
  }))
);
const LazyWorkflowReleaseDrawer = lazy(() =>
  import('./components/WorkflowReleaseDrawer').then(({ WorkflowReleaseDrawer }) => ({
    default: WorkflowReleaseDrawer
  }))
);
const { Text, Paragraph } = Typography;
const { TextArea } = Input;

const AVATAR_STORAGE_PREFIX = 'tlaic.agent-studio.avatar:';
const AVATAR_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;

function useActivatedSurface(open: boolean) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [activated, setActivated] = useState(open);
  useEffect(() => {
    if (open) setActivated(true);
  }, [open]);
  return open || activated;
}

function DeferredPanelFallback({ label }: { label: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <div className="agent-workbench-deferred-loading" role="status" aria-live="polite">
      <Spin size="small" />
      <Text type="secondary">
        {interfaceCopy('正在加载')}
        {label}…
      </Text>
    </div>
  );
}

function DeferredDrawerFallback({
  open,
  title,
  overlaySize,
  placement = 'right',
  onClose
}: {
  open: boolean;
  title: string;
  overlaySize: ComponentProps<typeof Drawer>['overlaySize'];
  placement?: ComponentProps<typeof Drawer>['placement'];
  onClose: () => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <Drawer
      open={open}
      title={title}
      overlaySize={overlaySize}
      placement={placement}
      onClose={onClose}
    >
      <DeferredPanelFallback label={title} />
    </Drawer>
  );
}

function DeferredModalFallback({
  open,
  title,
  overlaySize,
  onClose
}: {
  open: boolean;
  title: string;
  overlaySize: ComponentProps<typeof Modal>['overlaySize'];
  onClose: () => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <Modal open={open} title={title} overlaySize={overlaySize} footer={null} onCancel={onClose}>
      <DeferredPanelFallback label={title} />
    </Modal>
  );
}

/**
 * Legacy display-only fallback: avatars picked before server-side
 * identity landed live in localStorage as data URLs. The server value
 * always wins; the legacy value shows only while the server row is empty.
 * Nothing writes these keys anymore — new picks persist through the
 * attachment plane / static paths on the agents row.
 */
function readStoredAvatar(agentId?: string) {
  if (!agentId || typeof window === 'undefined') return DEFAULT_AGENT_AVATARS[0].src;
  try {
    return (
      localStorage.getItem(`${AVATAR_STORAGE_PREFIX}${agentId}`) || DEFAULT_AGENT_AVATARS[0].src
    );
  } catch {
    return DEFAULT_AGENT_AVATARS[0].src;
  }
}

/**
 * Resolves a server-side avatar reference to a display URL. Static
 * library paths render directly; `attachment:<id>` refs must go through the
 * authenticated blob transport — pointing <img src> at the download URL
 * drops the auth headers, so it never loads.
 */
function useResolvedAvatarUrl(avatarRef: string | null | undefined) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [url, setUrl] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (!avatarRef) {
      setUrl(undefined);
      return;
    }
    if (avatarRef.startsWith('/')) {
      setUrl(avatarRef);
      return;
    }
    const attachmentId = avatarRef.startsWith('attachment:')
      ? avatarRef.slice('attachment:'.length)
      : '';
    if (!attachmentId) {
      setUrl(undefined);
      return;
    }
    const controller = new AbortController();
    let objectUrl: string | undefined;
    let active = true;
    readAgentAttachmentBlob(attachmentId, controller.signal, AVATAR_PREVIEW_MAX_BYTES)
      .then((blob) => {
        if (!active) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch(() => {
        if (active) setUrl(undefined);
      });
    return () => {
      active = false;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [avatarRef]);
  return url;
}

/**
 * Tracks a pending avatar choice before it saves: the display URL plus the
 * server-side persistence reference. Fresh-upload previews are blob URLs —
 * replaced/unmounted previews get revoked, static paths pass through.
 */
function usePendingAvatarChoice() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [pending, setPending] = useState<{ url: string; ref: string | null }>();
  const urlRef = useRef(pending?.url);
  urlRef.current = pending?.url;
  const apply = useCallback((choice: { url: string; ref: string | null }) => {
    setPending((current) => {
      if (current?.url.startsWith('blob:')) URL.revokeObjectURL(current.url);
      return choice;
    });
  }, []);
  const clear = useCallback(() => {
    setPending((current) => {
      if (current?.url.startsWith('blob:')) URL.revokeObjectURL(current.url);
      return undefined;
    });
  }, []);
  useEffect(
    () => () => {
      if (urlRef.current?.startsWith('blob:')) URL.revokeObjectURL(urlRef.current);
    },
    []
  );
  return { pending, apply, clear };
}

/** Uploads avatar bytes to the agent attachment plane; returns `attachment:<id>`. */
async function uploadAvatarToAttachmentPlane(file: File): Promise<string | null> {
  const attachment = await uploadAgentAttachment(file);
  return `attachment:${attachment.id}`;
}

type AuthoringSurface = 'conversation' | 'canvas';
export type WorkbenchKind = 'studio' | 'workflow';
type RuntimeAction = 'debug' | 'release';
type AuthoringSpec = AgentSpec | WorkflowSpec;
/** Post-save agent projection rides along on the agent draft path only. */
type SavedDraft = { spec: AuthoringSpec; digest: string; version: number; agent?: Agent };
type WorkbenchTarget =
  { kind: 'agent'; agentId: string } | { kind: 'workflow'; workflowId: string };

function requireAgentSpec(spec: AuthoringSpec): AgentSpec {
  if (spec.kind !== AGENT_KIND || spec.apiVersion !== AGENT_API_VERSION) {
    throw new Error('智能体工作台收到的不是 AgentSpec。');
  }
  return spec;
}

function requireWorkflowSpec(spec: AuthoringSpec): WorkflowSpec {
  if (spec.kind !== WORKFLOW_KIND || spec.apiVersion !== WORKFLOW_API_VERSION) {
    throw new Error('工作流工作台收到的不是 WorkflowSpec。');
  }
  return spec;
}

interface SaveDraftOptions {
  announceSuccess?: boolean;
  force?: boolean;
}

const DRAFT_AUTOSAVE_DELAY_MS = 1_200;

class DraftChangedDuringSaveError extends Error {
  constructor() {
    super('草稿在保存期间发生了新的变更。');
    this.name = 'DraftChangedDuringSaveError';
  }
}

interface WorkbenchHistorySnapshot {
  spec: AuthoringSpec;
  editor: EditorDocument;
}

function createWorkbenchHistorySnapshot(
  spec: AuthoringSpec,
  editor?: EditorDocument
): WorkbenchHistorySnapshot {
  return {
    spec: structuredClone(spec),
    editor: structuredClone(editor ?? createDefaultEditorDocument(spec.graph))
  };
}

function WorkbenchCanvasShortcuts({
  saveDisabled,
  onSave,
  onDebug
}: {
  saveDisabled: boolean;
  onSave: () => void;
  onDebug: () => void;
}) {
  const actionsRef = useRef({ saveDisabled, onSave, onDebug });
  actionsRef.current = { saveDisabled, onSave, onDebug };

  useEffect(() => {
    function handleShortcut(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.isComposing) return;
      const key = event.key.toLowerCase();
      const target = event.target instanceof Element ? event.target : null;
      const insideTransientSurface = Boolean(
        target?.closest('[role="dialog"], .ant-modal, .ant-drawer')
      );

      if (key === 's' && !event.shiftKey) {
        // The workbench owns save; never let the browser open its “save webpage” dialog.
        event.preventDefault();
        if (event.repeat || insideTransientSurface || actionsRef.current.saveDisabled) return;
        actionsRef.current.onSave();
        return;
      }

      if (
        key !== 'enter' ||
        event.shiftKey ||
        event.repeat ||
        insideTransientSurface ||
        target?.matches(
          'input, textarea, select, [role="textbox"], [contenteditable]:not([contenteditable="false"])'
        )
      ) {
        return;
      }
      event.preventDefault();
      actionsRef.current.onDebug();
    }

    window.addEventListener('keydown', handleShortcut);
    return () => window.removeEventListener('keydown', handleShortcut);
  }, []);

  return null;
}

interface WorkbenchCanvasMenuAction {
  key: string;
  label: string;
  icon: ReactNode;
  disabled?: boolean;
  onClick: () => void;
}

export { resolveAgentWorkbenchKind, resolveAgentWorkbenchMode };

/**
 * Surface controls where the workbench renders. "admin" is the tenant console
 * (`/tenant/workflow?tid=`); "market" is the user-facing marketplace editor
 * (`/market/workflow?id=`) that regular members reach with workflow.author.
 */
export type WorkbenchSurface = 'admin' | 'market';

export interface AgentWorkflowAuthoringNavigation {
  agentEditorHref: (agentId: string, options?: { publish?: boolean }) => string;
  workflowEditorHref: (workflowId?: string) => string;
  workflowCreateHref: string;
  agentLibraryHref: string;
  /** Where the back arrow leads when the editor was opened from somewhere else than the library. */
  agentBack?: { href: string; label: string };
  workflowLibraryHref: string;
  agentImportEditorHref?: (kind: AgentImportStudioKind, agentId: string) => string;
  modelRequestsHref?: (agentId: string) => string;
  grantHref?: (agentId: string) => string;
  resourceLibraryHrefs: {
    models: string;
    agents: string;
    workflows: string;
    plugins: string;
    skills: string;
  };
}

export interface AgentWorkflowAuthoringProps {
  DebugConversation: ComponentType<SessionAgentDebugConversationProps>;
  tenantId: string;
  kind: WorkbenchKind;
  resourceId?: string;
  surface?: WorkbenchSurface;
  navigation: AgentWorkflowAuthoringNavigation;
}

/**
 * Host-neutral intelligent-agent and workflow authoring surface. Management
 * and marketplace routes supply only identity and navigation; create/edit UI,
 * persistence, validation, debugging, and publishing stay in this one module.
 */
export default function AgentWorkflowAuthoring({
  DebugConversation,
  ...props
}: AgentWorkflowAuthoringProps) {
  return (
    <AgentDebugConversationContext.Provider value={DebugConversation}>
      <AuthoringSurface {...props} />
    </AgentDebugConversationContext.Provider>
  );
}

function AuthoringSurface({
  tenantId,
  kind,
  resourceId,
  surface = 'admin',
  navigation
}: Omit<AgentWorkflowAuthoringProps, 'DebugConversation'>) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const mode = resolveAgentWorkbenchMode(resourceId);
  if (mode === 'create') {
    return kind === 'workflow' ? (
      <Navigate to={navigation.workflowCreateHref} replace />
    ) : (
      <AgentCreateStudio tenantId={tenantId} surface={surface} navigation={navigation} />
    );
  }
  const target: WorkbenchTarget =
    kind === 'workflow'
      ? { kind: 'workflow', workflowId: resourceId! }
      : { kind: 'agent', agentId: resourceId! };
  return (
    <AuthoringWorkbench
      key={`${surface}:${tenantId}:${target.kind}:${resourceId}`}
      target={target}
      tenantId={tenantId}
      surface={surface}
      navigation={navigation}
    />
  );
}

const STUDIO_PENDING_MODEL_REVISION_DIGEST = `sha256:${'a'.repeat(64)}`;

async function resolveConversationalModelPin(
  models: readonly AuthorizedModelAuthoringView[],
  requestedCatalogId: string
) {
  const normalizedCatalogId = requestedCatalogId.trim().toLowerCase();
  const model = models.find(
    ({ modelCatalogId }) => modelCatalogId.trim().toLowerCase() === normalizedCatalogId
  );
  if (!model) throw new Error('所选模型已不在当前授权范围内');
  const revision = await selfModelsApi.capturePublicationRevision(model.modelCatalogId);
  if (revision.ingressProtocol !== 'openai.chat') {
    throw new Error('该模型没有可用于对话调试的 OpenAI Chat 通道');
  }
  return {
    model,
    pin: {
      modelCatalogId: model.modelCatalogId,
      modelId: model.modelId,
      revisionDigest: revision.revisionDigest
    }
  };
}

const CREATE_STUDIO_PLACEHOLDER_SPEC = createRunnableAgentSpec({
  key: buildAgentKey('新智能体'),
  name: '未命名智能体',
  goal: '你是一个乐于助人的助手。请准确、清晰地回答用户的问题。',
  sandbox: false,
  modelId: 'pending-model',
  modelCatalogId: 'pending-catalog',
  modelRevisionDigest: STUDIO_PENDING_MODEL_REVISION_DIGEST
});
CREATE_STUDIO_PLACEHOLDER_SPEC.metadata.description = '';

function AgentCreateStudio({
  tenantId,
  surface,
  navigation
}: {
  tenantId: string;
  surface: WorkbenchSurface;
  navigation: AgentWorkflowAuthoringNavigation;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { i18n } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const { message } = App.useApp();
  const screens = Grid.useBreakpoint();
  const createAgent = useCreateAgent();
  const [pluginCatalogRequested, setPluginCatalogRequested] = useState(false);
  const [skillCatalogRequested, setSkillCatalogRequested] = useState(false);
  const modelsQuery = useSelfModelsAuthoring({
    scopeKey: `agent-studio-create:${tenantId}`
  });
  const tenantPluginsQuery = useAgentPlugins({
    enabled: surface === 'admin' && pluginCatalogRequested
  });
  const selfPluginsQuery = useSelfAgentPlugins({
    enabled: surface === 'market' && pluginCatalogRequested
  });
  const tenantSkillsQuery = useTenantSkills({
    enabled: surface === 'admin' && skillCatalogRequested
  });
  const selfSkillsQuery = useSelfSkills({
    enabled: surface === 'market' && skillCatalogRequested
  });
  const pluginsQuery = surface === 'market' ? selfPluginsQuery : tenantPluginsQuery;
  const skillsQuery = surface === 'market' ? selfSkillsQuery : tenantSkillsQuery;
  const [spec, setSpec] = useState<AgentSpec>(() =>
    structuredClone(CREATE_STUDIO_PLACEHOLDER_SPEC)
  );
  const avatarChoice = usePendingAvatarChoice();
  const avatarUrl = avatarChoice.pending?.url ?? DEFAULT_AGENT_AVATARS[0].src;
  const [previewDrawerOpen, setPreviewDrawerOpen] = useState(false);
  const [debugPageOpen, setDebugPageOpen] = useState(false);
  const [pendingWorkflowId, setPendingWorkflowId] = useState<string>();
  const consoleAuthoring = surface === 'admin';
  // ✦ AI 自动创建 (create mode only): suggestions backfill the form; provenance
  // badges mark AI-filled fields and drop on the first manual edit of a field.
  const [aiAssistOpen, setAiAssistOpen] = useState(false);
  const [aiApplyNonce, setAiApplyNonce] = useState(0);
  const [aiProvenance, setAiProvenance] = useState<Partial<Record<AiAssistFieldId, boolean>>>({});
  const [aiToolSuggestions, setAiToolSuggestions] = useState<
    import('@keeco/contracts').AgentAuthoringAssistToolSuggestion[]
  >([]);
  async function generateAssist(
    description: string,
    options?: { signal?: AbortSignal; restrictToFields?: readonly AiAssistFieldId[] }
  ): Promise<AiAssistFillResult> {
    const response = await agentLifecycleApi.authoringAssist(
      { description },
      {
        signal: options?.signal ?? null
      }
    );
    const result = applyAssistSuggestions(response.suggestions, {
      spec,
      models: modelsQuery.data ?? [],
      ...(options?.restrictToFields ? { restrictToFields: options.restrictToFields } : {})
    });
    if (result.spec !== spec) {
      setSpec(result.spec);
      // Bump the form sync key so the panel re-reads valuesFromSpec.
      setAiApplyNonce((nonce) => nonce + 1);
    }
    if (result.modelCatalogId) await selectCreateModel(result.modelCatalogId);
    if (result.applied.length) {
      setAiProvenance((current) => {
        const next = { ...current };
        for (const field of result.applied) next[field] = true;
        return next;
      });
    }
    if (options?.restrictToFields) {
      // Retry round: fields that passed before keep their provenance and any
      // field now fixed gains its badge.
      setAiProvenance((current) => {
        const next = { ...current };
        for (const field of options.restrictToFields!) delete next[field];
        for (const field of result.applied) next[field] = true;
        return next;
      });
    }
    if (result.toolSuggestions.length) setAiToolSuggestions(result.toolSuggestions);
    return result;
  }
  function clearAiProvenance(fields: readonly AiAssistFieldId[]) {
    setAiProvenance((current) => {
      const next = { ...current };
      let changed = false;
      for (const field of fields)
        if (next[field]) {
          delete next[field];
          changed = true;
        }
      return changed ? next : current;
    });
  }
  async function selectCreateModel(modelCatalogId?: string) {
    if (!modelCatalogId?.trim()) {
      setSpec((current) =>
        applyConversationalModelPin(current, {
          modelCatalogId: STUDIO_PENDING_MODEL_CATALOG_ID,
          modelId: STUDIO_PENDING_MODEL_ID,
          revisionDigest: STUDIO_PENDING_MODEL_REVISION_DIGEST
        })
      );
      return;
    }
    try {
      const { model, pin } = await resolveConversationalModelPin(
        modelsQuery.data ?? [],
        modelCatalogId
      );
      setSpec((current) => applyConversationalModelPin(current, pin));
      void message.success(`已选择模型「${model.displayName || model.modelId}」`);
    } catch (error) {
      void message.error((error as Error).message || '模型选择失败');
      throw error;
    }
  }

  async function persistCreate(options?: { openPublish?: boolean }) {
    if (!spec) return;
    const openPublish = options?.openPublish === true;
    if (openPublish) {
      const blockers = collectPublishBlockers({
        spec,
        models: modelsQuery.data ?? []
      });
      if (blockers.length > 0) {
        void message.error(blockers[0]?.message ?? '发布前校验未通过');
        return;
      }
    }
    const name = localizedAssetField(spec.metadata, 'name').trim() || '未命名智能体';
    // Soft save: persist incomplete drafts. Model / channel / AgentSpec gates belong to publish.
    const persisted: AgentSpec = {
      ...spec,
      metadata: {
        ...spec.metadata,
        key: spec.metadata.key?.trim() || buildAgentKey(name),
        name,
        description: localizedAssetField(spec.metadata, 'description').trim() ?? ''
      },
      experience: {
        ...spec.experience,
        surfaces: spec.experience.surfaces.map((surface) =>
          surface.kind === 'chat' ? { ...surface, title: name } : surface
        )
      }
    };
    try {
      // T1 unified create: initial workflow binding and avatar ride inside
      // the create trio itself — no follow-up bind that could half-fail and
      // leave a freshly created agent without its chosen association.
      const agent = await createAgent.mutateAsync({
        name,
        spec: persisted,
        boundWorkflowId: pendingWorkflowId ?? null,
        avatarRef: avatarChoice.pending?.ref ?? null
      });
      writeStoredWorkflowId(`create:${tenantId}`, undefined);
      void message.success(openPublish ? '草稿已保存，打开发布' : '草稿已保存');
      navigate(
        navigation.agentEditorHref(agent.id, {
          publish: openPublish
        }),
        // The saved draft opens in place; where the editor was opened from stays with it.
        { replace: true, state: location.state }
      );
    } catch (error) {
      if (error instanceof ApiError) {
        const code =
          typeof error.body === 'object' && error.body && 'code' in error.body
            ? String((error.body as { code?: string }).code ?? '')
            : '';
        if (code === 'agent_spec_invalid' || code === 'agent_draft_encode_failed') {
          void message.error(error.message || '保存失败：草稿无法编码，请检查配置后重试');
          return;
        }
        if (code === 'invalid_request_body') {
          void message.error(error.message || '保存失败：请求内容格式无效，请检查配置后重试');
          return;
        }
        void message.error(error.message || '智能体创建失败');
        return;
      }
      void message.error((error as Error).message || '智能体创建失败');
    }
  }

  const displayName =
    localizedAsset(spec.metadata, i18n.language || 'zh-CN').name || '未命名智能体';

  return (
    <ProPageContainer
      surface={surface === 'admin' ? 'admin' : 'app'}
      workspace
      className="agent-workbench-page agent-studio-page"
    >
      <ConversationalStudioLayout
        toolbar={
          <Button
            type="text"
            variant="outlined"
            icon={<Sparkles size={15} />}
            onClick={() => setAiAssistOpen(true)}
          >
            ✦ {interfaceCopy('AI 自动创建')}
          </Button>
        }
        previewPlacement={consoleAuthoring ? 'page' : 'split'}
        previewOpen={debugPageOpen}
        previewDrawerOpen={previewDrawerOpen}
        onPreviewDrawerClose={() => setPreviewDrawerOpen(false)}
        config={
          <ConversationalConfigPanel
            presentation={consoleAuthoring ? 'console' : 'studio'}
            statusLine={agentEditingStatus({ dirty: true, releases: [] })}
            onBack={() =>
              navigation.agentBack
                ? navigate(navigation.agentBack.href, { replace: true })
                : navigate(navigation.agentLibraryHref)
            }
            backLabel={navigation.agentBack?.label}
            debugActive={debugPageOpen}
            onToggleDebug={() => setDebugPageOpen((open) => !open)}
            sideCard={(openVersions) => (
              <AgentConsoleSideCard releases={[]} onShowVersions={openVersions} />
            )}
            releasePanel={<AgentConsoleReleasePanel releases={[]} dirty />}
            spec={spec}
            agentName={displayName}
            syncKey={`create-draft${aiApplyNonce ? `:ai${aiApplyNonce}` : ''}`}
            tenantId={tenantId}
            studioStorageKey={`create:${tenantId}`}
            draftWorkflowId={pendingWorkflowId}
            onDraftWorkflowChange={setPendingWorkflowId}
            models={modelsQuery.data ?? []}
            modelsLoading={modelsQuery.isLoading}
            modelsFailed={modelsQuery.isError}
            plugins={pluginsQuery.data ?? []}
            skills={skillsQuery.data ?? []}
            pluginsLoading={pluginsQuery.isLoading}
            skillsLoading={skillsQuery.isLoading}
            avatarUrl={avatarUrl}
            disabled={createAgent.isPending}
            dirty
            saveLoading={createAgent.isPending}
            publishLoading={createAgent.isPending}
            headerExtra={
              screens.xl ? null : (
                <Button variant="outlined" onClick={() => setPreviewDrawerOpen(true)}>
                  {interfaceCopy('调试')}
                </Button>
              )
            }
            onPluginCatalogRequest={(kind) => {
              if (kind === 'plugin') {
                setPluginCatalogRequested(true);
              } else {
                setSkillCatalogRequested(true);
              }
            }}
            onAvatarChange={avatarChoice.apply}
            onAvatarUpload={uploadAvatarToAttachmentPlane}
            workflowEditorHref={navigation.workflowEditorHref}
            aiFieldProvenance={aiProvenance}
            onAiFieldEdit={clearAiProvenance}
            aiToolSuggestions={aiToolSuggestions}
            onChange={setSpec}
            onModelChange={selectCreateModel}
            onSave={() => void persistCreate()}
            onPublish={() => void persistCreate({ openPublish: true })}
          />
        }
        preview={
          <AgentDebugSession
            showEvidence={consoleAuthoring && debugPageOpen}
            onClose={
              consoleAuthoring
                ? debugPageOpen
                  ? () => setDebugPageOpen(false)
                  : undefined
                : screens.xl
                  ? undefined
                  : () => setPreviewDrawerOpen(false)
            }
            tenantId={tenantId}
            spec={spec}
            boundWorkflowId={pendingWorkflowId}
            avatarUrl={avatarUrl}
            models={modelsQuery.data ?? []}
            onModelChange={selectCreateModel}
          />
        }
      />
      <AiAssistDialog
        open={aiAssistOpen}
        onClose={() => setAiAssistOpen(false)}
        onGenerate={generateAssist}
        onDeepCreate={(description) => {
          setAiAssistOpen(false);
          navigate('/session', {
            state: {
              launchPrompt: `/agent-creator ${description || ''}`.trim()
            }
          });
        }}
      />
    </ProPageContainer>
  );
}

function AuthoringWorkbench({
  target,
  tenantId,
  surface = 'admin',
  navigation
}: {
  target: WorkbenchTarget;
  tenantId: string;
  surface?: WorkbenchSurface;
  navigation: AgentWorkflowAuthoringNavigation;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { i18n } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { message, modal } = App.useApp();
  const queryClient = useQueryClient();
  const screens = Grid.useBreakpoint();
  const compact = !screens.xl;
  const mobile = useMobileForm();
  const inspectorId = useId();
  const inspectorRef = useRef<HTMLDivElement>(null);
  const canvasColumn = useRef<HTMLElement>(null);
  const [nodeInspector, setNodeInspector] = useState<HTMLDivElement | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState<boolean>();
  const showInspector = inspectorOpen ?? !mobile;
  const desktopConsole = surface === 'admin' && !mobile;
  const [settingsOpen, setSettingsOpen] = useState(false);
  useEffect(() => {
    if (inspectorOpen) inspectorRef.current?.focus({ preventScroll: true });
  }, [inspectorOpen]);
  const debugInputState = useState('');
  const forceCanvas = target.kind === 'workflow';
  const [securityMaterial, setSecurityMaterial] = useState<WorkflowSecurityMaterial>({
    key: UCP_DAP_AUTHORIZATION_MATERIAL_KEY,
    pluginKey: 'ucp_dap_history',
    definitionRevisionDigest: '',
    operations: [],
    available: false,
    unavailableReason: '正在检查 UCP/DAP 授权服务可用性'
  });
  const [pluginCatalogRequested, setPluginCatalogRequested] = useState(false);
  const [skillCatalogRequested, setSkillCatalogRequested] = useState(false);
  const agentId = target.kind === 'agent' ? target.agentId : undefined;
  const workflowId = target.kind === 'workflow' ? target.workflowId : undefined;
  const resourceId = target.kind === 'agent' ? target.agentId : target.workflowId;
  const agentQuery = useAgent(agentId, { enabled: target.kind === 'agent' });
  const consoleAuthoring = surface === 'admin' && target.kind === 'agent';
  const grantsQuery = useTenantAgentGrants(undefined, { enabled: consoleAuthoring });
  const releasesQuery = useAgentReleases(agentId, { enabled: consoleAuthoring });
  const workflowQuery = useWorkflow(workflowId, { enabled: target.kind === 'workflow' });
  const agentDraftQuery = useAgentDraft(agentId, { enabled: target.kind === 'agent' });
  const workflowDraftQuery = useWorkflowDraft(workflowId, {
    enabled: target.kind === 'workflow'
  });
  const agentEditorQuery = useAgentEditorDocument(agentId, {
    enabled: target.kind === 'agent'
  });
  const workflowEditorQuery = useWorkflowEditorDocument(workflowId, {
    enabled: target.kind === 'workflow'
  });
  useEffect(() => {
    if (!forceCanvas) return;
    let active = true;
    agentLifecycleApi
      .getWorkflowSecurityMaterials()
      .then(({ materials }) => {
        if (!active) return;
        const material = materials.find(({ key }) => key === UCP_DAP_AUTHORIZATION_MATERIAL_KEY);
        setSecurityMaterial(
          material ?? {
            key: UCP_DAP_AUTHORIZATION_MATERIAL_KEY,
            pluginKey: 'ucp_dap_history',
            definitionRevisionDigest: '',
            operations: [],
            available: false,
            unavailableReason: '后端未返回 UCP/DAP 安全物料'
          }
        );
      })
      .catch((error: unknown) => {
        if (!active) return;
        setSecurityMaterial((current) => ({
          ...current,
          available: false,
          unavailableReason:
            error instanceof ApiError && error.status === 501
              ? '当前服务未提供授权 SDK'
              : error instanceof Error
                ? error.message
                : '无法读取 UCP/DAP 安全物料'
        }));
      });
    return () => {
      active = false;
    };
  }, [forceCanvas, tenantId]);
  const draftQuery = forceCanvas ? workflowDraftQuery : agentDraftQuery;
  const editorQuery = forceCanvas ? workflowEditorQuery : agentEditorQuery;
  const recordQuery = forceCanvas ? workflowQuery : agentQuery;
  // On the market surface the member session cannot read the tenant catalog
  // routes (workspace.access); fall back to the self-service projections.
  const agentsQuery = useAgents({ enabled: forceCanvas && surface === 'admin' });
  const nonNativeAgent =
    target.kind === 'agent' &&
    agentQuery.isSuccess &&
    !isPlatformNativeAgent(agentQuery.data?.sourceKind);
  useEffect(() => {
    if (!nonNativeAgent || !agentId) return;
    const importStudio = importStudioForAgent(agentQuery.data?.sourceKind);
    navigate(
      importStudio && navigation.agentImportEditorHref
        ? navigation.agentImportEditorHref(importStudio, agentId)
        : navigation.agentLibraryHref,
      { replace: true }
    );
  }, [agentId, agentQuery.data?.sourceKind, navigate, navigation, nonNativeAgent]);
  const modelsQuery = useSelfModelsAuthoring({
    scopeKey: `${target.kind}-workbench:${tenantId}:${resourceId}`
  });
  const configuredAgentPlugins =
    target.kind === 'agent' ? (agentDraftQuery.data?.spec.pluginBindings ?? []) : [];
  const hasConfiguredPlugins = configuredAgentPlugins.some(({ id }) => id.startsWith('plugin-'));
  const hasConfiguredSkills =
    configuredAgentPlugins.some(({ id }) => id.startsWith('skill-')) ||
    (target.kind === 'agent' &&
      Boolean(
        agentDraftQuery.data?.spec.dependencyRequirements.some(({ kind }) => kind === 'skill')
      ));
  const pluginsQuery = useAgentPlugins({
    enabled: surface === 'admin' && (forceCanvas || pluginCatalogRequested || hasConfiguredPlugins)
  });
  const selfPluginsQuery = useSelfAgentPlugins({
    enabled: surface === 'market' && (forceCanvas || pluginCatalogRequested || hasConfiguredPlugins)
  });
  const skillsQuery = useTenantSkills({
    enabled: surface === 'admin' && (forceCanvas || skillCatalogRequested || hasConfiguredSkills)
  });
  const selfSkillsQuery = useSelfSkills({
    enabled: surface === 'market' && (forceCanvas || skillCatalogRequested || hasConfiguredSkills)
  });
  const pluginCatalog = surface === 'market' ? selfPluginsQuery : pluginsQuery;
  const mcpToolsQuery = useAgentMcpTools({ enabled: forceCanvas });
  const skillCatalog = surface === 'market' ? selfSkillsQuery : skillsQuery;
  const [spec, setSpec] = useState<AuthoringSpec>();
  const membersQuery = useWorkflowApprovers(tenantId, {
    enabled: forceCanvas && Boolean(spec?.graph.nodes.some((node) => node.kind === 'HumanApproval'))
  });
  const pluginResources = useMemo(() => {
    const plugins = new Map(
      [...(pluginCatalog.data ?? []), ...(mcpToolsQuery.data ?? [])].map((plugin) => [
        JSON.stringify([plugin.installationHandle, plugin.componentKey, plugin.pluginKey]),
        plugin
      ])
    );
    const resources = buildWorkflowPluginResources([...plugins.values()], spec?.pluginBindings);

    if (securityMaterial.available && securityMaterial.definitionRevisionDigest) {
      resources.push({
        bindingId: UCP_DAP_PLUGIN_BINDING_ID,
        dependencyId: UCP_DAP_PLUGIN_DEPENDENCY_ID,
        projectId: 'platform-ucp-dap',
        name: '授权 SDK',
        description: '通过 UCP/DAP 决策安全访问记忆',
        kind: 'native',
        operations: [...UCP_DAP_OPERATIONS],
        revisionDigest: securityMaterial.definitionRevisionDigest
      });
    }

    return resources;
  }, [
    pluginCatalog.data,
    mcpToolsQuery.data,
    spec?.pluginBindings,
    securityMaterial.available,
    securityMaterial.definitionRevisionDigest
  ]);
  const pluginResourceLoadFailures =
    Number(Boolean(pluginCatalog.error)) + Number(Boolean(mcpToolsQuery.error));
  const pluginResourcesError =
    pluginResourceLoadFailures === 0
      ? undefined
      : pluginResources.length > 0
        ? '部分插件加载失败，列表可能不完整'
        : '插件列表加载失败，请重试';
  const updateAgentDraft = useUpdateAgentDraft();
  const renameWorkflow = useRenameWorkflow();
  const updateWorkflowDraft = useUpdateWorkflowDraft();
  const updateAgentEditor = useUpdateAgentEditorDocument();
  const updateWorkflowEditor = useUpdateWorkflowEditorDocument();
  const updateDraftPending = forceCanvas
    ? updateWorkflowDraft.isPending
    : updateAgentDraft.isPending;
  const updateEditorPending = forceCanvas
    ? updateWorkflowEditor.isPending
    : updateAgentEditor.isPending;
  const createWorkflowDebugSnapshot = useCreateWorkflowDebugSnapshot();
  const startConstruction = useStartAgentConstruction();
  // T1 avatar identity: the server row is authoritative; a pending choice
  // (library pick or fresh upload) holds until the unified save commits it.
  const avatarChoice = usePendingAvatarChoice();
  const resolvedAvatarUrl = useResolvedAvatarUrl(agentQuery.data?.avatarRef ?? null);
  const avatarUrl =
    avatarChoice.pending?.url ??
    resolvedAvatarUrl ??
    (agentQuery.data?.avatarRef ? undefined : readStoredAvatar(resourceId));
  const [pendingWorkflowChoice, setPendingWorkflowChoice] = useState<string | null | undefined>(
    undefined
  );
  const [editor, setEditor] = useState<EditorDocument>();
  const [draftDirty, setDraftDirty] = useState(false);
  const [workflowNameDraft, setWorkflowNameDraft] = useState<{
    resourceId: string;
    version: number;
    name: string;
  }>();
  const [editorDirty, setEditorDirty] = useState(false);
  const [editorSaveError, setEditorSaveError] = useState<string>();
  const [authoringSurface, setAuthoringSurface] = useState<AuthoringSurface>();
  const [previewDrawerOpen, setPreviewDrawerOpen] = useState(false);
  const [debugPageOpen, setDebugPageOpen] = useState(false);
  const [selectedNodeId, setSelectedNodeId] = useState<string>();
  const [debugOpen, setDebugOpen] = useState(
    () =>
      target.kind === 'workflow' &&
      (Boolean(searchParams.get('execution')) || searchParams.get('view') === 'debug')
  );
  const managementToolbar = useContext(ManagementToolbarContext);
  const [debugRuntimeSnapshot, setDebugRuntimeSnapshot] = useState<WorkflowRuntimeSnapshot>();
  const [releaseOpen, setReleaseOpen] = useState(false);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const catalogId = useId();
  const catalogTriggerRef = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  const catalogPanelRef = useRef<HTMLDivElement>(null);
  const closeCatalog = useCallback(() => {
    setCatalogOpen(false);
    catalogTriggerRef.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (!catalogOpen || mobile) return;
    function dismissOutside(event: Event) {
      const target = event.target;
      if (
        target instanceof Node &&
        !catalogPanelRef.current?.contains(target) &&
        !catalogTriggerRef.current?.contains(target)
      ) {
        setCatalogOpen(false);
      }
    }
    function dismissOnEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      closeCatalog();
    }
    document.addEventListener('pointerdown', dismissOutside, true);
    document.addEventListener('focusin', dismissOutside, true);
    document.addEventListener('keydown', dismissOnEscape);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside, true);
      document.removeEventListener('focusin', dismissOutside, true);
      document.removeEventListener('keydown', dismissOnEscape);
    };
  }, [catalogOpen, closeCatalog, mobile]);
  const [nodeFinderOpen, setNodeFinderOpen] = useState(false);
  const [validationModalOpen, setValidationModalOpen] = useState(false);
  const debugSurfaceActivated = useActivatedSurface(debugOpen);
  const releaseSurfaceActivated = useActivatedSurface(releaseOpen);
  const revealNodeSequence = useRef(0);
  const [revealRequest, setRevealRequest] = useState<{
    nodeId: string;
    requestKey: string;
  }>();
  const [modelBindingNodeIds, setModelBindingNodeIds] = useState<ReadonlySet<string>>(new Set());
  const [modelBindingErrors, setModelBindingErrors] = useState<ReadonlyMap<string, string>>(
    new Map()
  );
  const [agentRevisionResources, setAgentRevisionResources] = useState<
    NonNullable<WorkflowNodeResources['agentRevisions']>
  >([]);
  const [agentRevisionResourcesLoading, setAgentRevisionResourcesLoading] = useState(false);
  const [agentRevisionResourcesError, setAgentRevisionResourcesError] = useState<string>();
  const [agentRevisionResourcesReload, setAgentRevisionResourcesReload] = useState(0);
  const [agentBindingErrors, setAgentBindingErrors] = useState<ReadonlyMap<string, string>>(
    new Map()
  );
  const [workflowRevisionResources, setWorkflowRevisionResources] = useState<
    NonNullable<WorkflowNodeResources['workflowRevisions']>
  >([]);
  const [workflowRevisionResourcesLoading, setWorkflowRevisionResourcesLoading] = useState(false);
  const [workflowRevisionResourcesError, setWorkflowRevisionResourcesError] = useState<string>();
  const [workflowRevisionResourcesReload, setWorkflowRevisionResourcesReload] = useState(0);
  const [workflowBindingErrors, setWorkflowBindingErrors] = useState<ReadonlyMap<string, string>>(
    new Map()
  );
  const [pluginBindingErrors, setPluginBindingErrors] = useState<ReadonlyMap<string, string>>(
    new Map()
  );
  const [draftOpen, setDraftOpen] = useState(false);
  const [draftInstruction, setDraftInstruction] = useState('');
  const [draftProposal, setDraftProposal] = useState<WorkflowDraftProposal>();
  const [draftModels, setDraftModels] = useState<GatewayModelView[]>([]);
  const [draftModelId, setDraftModelId] = useState<string>();
  const [draftModelsLoading, setDraftModelsLoading] = useState(false);
  const [draftGenerating, setDraftGenerating] = useState(false);
  const [draftError, setDraftError] = useState<string>();
  const [draftModelReload, setDraftModelReload] = useState(0);
  const [subcanvasRootId, setSubcanvasRootId] = useState<string>();
  const [subcanvasPinnedNodeIds, setSubcanvasPinnedNodeIds] = useState<ReadonlySet<string>>(
    new Set()
  );
  const [conflict, setConflict] = useState<'draft' | 'editor'>();
  const [conflictRecovery, setConflictRecovery] = useState<WorkbenchHistorySnapshot>();
  const [conflictReloading, setConflictReloading] = useState(false);
  const [undoStack, setUndoStack] = useState<WorkbenchHistorySnapshot[]>([]);
  const [redoStack, setRedoStack] = useState<WorkbenchHistorySnapshot[]>([]);
  const draftChangeSequence = useRef(0);
  const editorChangeSequence = useRef(0);
  const failedDraftSaveSequence = useRef<number | undefined>(undefined);
  const failedEditorSaveSequence = useRef<number | undefined>(undefined);
  const pendingCanvasDocumentRef = useRef(false);
  const saveDraftRef = useRef<((options?: SaveDraftOptions) => Promise<SavedDraft>) | undefined>(
    undefined
  );
  const saveEditorDocumentRef = useRef<((options?: SaveDraftOptions) => Promise<void>) | undefined>(
    undefined
  );
  const specRef = useRef<AuthoringSpec | undefined>(undefined);
  const editorRef = useRef<EditorDocument | undefined>(undefined);
  const debugRuntimeDraftSequenceRef = useRef<number | undefined>(undefined);
  const debugLayoutReadyRef = useRef(false);
  const requestRuntimeActionRef = useRef<(action: RuntimeAction) => void>(() => undefined);
  specRef.current = spec;
  editorRef.current = editor;
  const acceptDebugRuntimeSnapshot = useCallback(
    (snapshot: WorkflowRuntimeSnapshot | undefined) => {
      debugRuntimeDraftSequenceRef.current = snapshot ? draftChangeSequence.current : undefined;
      setDebugRuntimeSnapshot(snapshot);
    },
    []
  );
  useEffect(() => {
    acceptDebugRuntimeSnapshot(undefined);
  }, [acceptDebugRuntimeSnapshot, resourceId]);
  useEffect(() => {
    if (!debugLayoutReadyRef.current) {
      debugLayoutReadyRef.current = true;
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      window.dispatchEvent(new Event('resize'));
    });
    return () => window.cancelAnimationFrame(frame);
  }, [debugOpen]);

  function currentAgentSpec(): AgentSpec {
    const current = specRef.current;
    if (!current) throw new Error('智能体草稿尚未加载');
    return requireAgentSpec(current);
  }

  function currentWorkflowSpec(): WorkflowSpec {
    const current = specRef.current;
    if (!current) throw new Error('工作流草稿尚未加载');
    return requireWorkflowSpec(current);
  }

  function recordUndoSnapshot(currentSpec: AuthoringSpec) {
    const snapshot = createWorkbenchHistorySnapshot(currentSpec, editorRef.current);
    setUndoStack((current) => [...current.slice(-49), snapshot]);
    setRedoStack([]);
  }

  function restoreHistorySnapshot(snapshot: WorkbenchHistorySnapshot) {
    const restored = structuredClone(snapshot);
    pendingCanvasDocumentRef.current = false;
    specRef.current = restored.spec;
    editorRef.current = restored.editor;
    setSpec(restored.spec);
    setEditor(restored.editor);
    setSelectedNodeId((current) =>
      current && restored.spec.graph.nodes.some(({ id }) => id === current) ? current : undefined
    );
    draftChangeSequence.current += 1;
    editorChangeSequence.current += 1;
    failedEditorSaveSequence.current = undefined;
    setEditorSaveError(undefined);
    setDraftDirty(true);
    setEditorDirty(true);
  }

  const hasUnsavedChanges =
    draftDirty ||
    editorDirty ||
    updateDraftPending ||
    updateEditorPending ||
    // T1: a pending workflow binding or avatar choice is unsaved identity.
    pendingWorkflowChoice !== undefined ||
    avatarChoice.pending !== undefined;
  /** Server binding unless a pending choice (bind/unbind) supersedes it. */
  const effectiveBoundWorkflowId =
    pendingWorkflowChoice === undefined
      ? agentQuery.data?.boundWorkflowId
      : (pendingWorkflowChoice ?? undefined);
  const identityDirty = pendingWorkflowChoice !== undefined || avatarChoice.pending !== undefined;
  const desktopWindow = useDesktopWindow();
  const managementDrafts = useManagementDraft(
    hasUnsavedChanges,
    updateDraftPending || updateEditorPending,
    true
  );
  useEffect(() => {
    desktopWindow?.setCloseWarning(
      hasUnsavedChanges ? '此窗口包含未保存的修改。关闭后这些修改会丢失。' : undefined
    );
  }, [desktopWindow, hasUnsavedChanges]);
  const hasAgentCallNodes = spec?.graph.nodes.some(({ kind }) => kind === 'AgentCall') ?? false;
  const hasSubWorkflowNodes = spec?.graph.nodes.some(({ kind }) => kind === 'SubWorkflow') ?? false;
  const callableAgentCandidates = useMemo(
    () => (agentsQuery.data ?? []).filter(({ boundWorkflowId }) => boundWorkflowId !== workflowId),
    [agentsQuery.data, workflowId]
  );
  const workflowsQuery = useWorkflows({
    enabled: forceCanvas && surface === 'admin' && hasSubWorkflowNodes
  });
  const callableWorkflowCandidates = useMemo(
    () => (workflowsQuery.data ?? []).filter((candidate) => candidate.id !== workflowId),
    [workflowsQuery.data, workflowId]
  );
  const visibleSubcanvasNodeIds = useMemo(() => {
    if (!spec || spec.kind !== 'Workflow' || !subcanvasRootId) return undefined;
    const resolved = resolveSubcanvasNodeIds(spec.graph, subcanvasRootId);
    if (resolved.size === 0) return undefined;
    return new Set([...resolved, ...subcanvasPinnedNodeIds]);
  }, [spec, subcanvasPinnedNodeIds, subcanvasRootId]);

  useEffect(() => {
    if (!forceCanvas || !hasAgentCallNodes) {
      setAgentRevisionResources([]);
      setAgentRevisionResourcesLoading(false);
      setAgentRevisionResourcesError(undefined);
      return;
    }
    if (agentsQuery.isLoading) return;
    if (callableAgentCandidates.length === 0) {
      setAgentRevisionResources([]);
      setAgentRevisionResourcesLoading(false);
      setAgentRevisionResourcesError(undefined);
      return;
    }

    let cancelled = false;
    setAgentRevisionResourcesLoading(true);
    setAgentRevisionResourcesError(undefined);
    void Promise.allSettled(
      callableAgentCandidates.map(async (agent) => ({
        agent,
        releases: await agentLifecycleApi.listReleases(agent.id)
      }))
    )
      .then((results) => {
        if (cancelled) return;
        const fulfilled = results.flatMap((result) =>
          result.status === 'fulfilled' ? [result.value] : []
        );
        const channelRank = { stable: 0, beta: 1, canary: 2 } as const;
        const resources = fulfilled
          .flatMap(({ agent, releases }) =>
            [...releases]
              .sort((left, right) => channelRank[left.channel] - channelRank[right.channel])
              .map((release) => ({
                revisionId: release.revisionId.trim(),
                revisionDigest: release.revisionDigest.trim(),
                agentId: agent.id,
                agentName: localizedAsset(agent, i18n.language).name,
                releaseChannel: release.channel
              }))
          )
          .filter(({ revisionId, revisionDigest }) => revisionId && revisionDigest);
        const uniqueByRevision = new Map(
          resources.map((resource) => [resource.revisionId, resource])
        );
        setAgentRevisionResources(
          [...uniqueByRevision.values()].sort((left, right) =>
            left.agentName.localeCompare(right.agentName, interfaceLocale())
          )
        );
        if (fulfilled.length === 0) {
          setAgentRevisionResourcesError('已发布智能体加载失败，请重试');
        } else if (fulfilled.length < results.length) {
          setAgentRevisionResourcesError('部分已发布智能体加载失败，列表可能不完整');
        }
      })
      .finally(() => {
        if (!cancelled) setAgentRevisionResourcesLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    agentRevisionResourcesReload,
    agentsQuery.isLoading,
    callableAgentCandidates,
    forceCanvas,
    hasAgentCallNodes
  ]);

  useEffect(() => {
    if (!forceCanvas || !hasSubWorkflowNodes) {
      setWorkflowRevisionResources([]);
      setWorkflowRevisionResourcesLoading(false);
      setWorkflowRevisionResourcesError(undefined);
      return;
    }
    if (workflowsQuery.isLoading) return;
    if (callableWorkflowCandidates.length === 0) {
      setWorkflowRevisionResources([]);
      setWorkflowRevisionResourcesLoading(false);
      setWorkflowRevisionResourcesError(undefined);
      return;
    }

    let cancelled = false;
    setWorkflowRevisionResourcesLoading(true);
    setWorkflowRevisionResourcesError(undefined);
    void Promise.allSettled(
      callableWorkflowCandidates.map(async (candidate) => ({
        candidate,
        releases: await workflowApi.listProductionReleases(candidate.id)
      }))
    )
      .then((results) => {
        if (cancelled) return;
        const fulfilled = results.flatMap((result) =>
          result.status === 'fulfilled' ? [result.value] : []
        );
        const channelRank = { stable: 0, beta: 1, canary: 2 } as const;
        const resources = fulfilled.flatMap(({ candidate, releases }) => {
          const active = [...releases]
            .filter((release) => !release.revoked)
            .sort(
              (left, right) =>
                channelRank[left.channel] - channelRank[right.channel] ||
                right.createdAt.localeCompare(left.createdAt)
            )
            .find((release) => release.revisionId.trim() && release.revisionDigest.trim());
          return active
            ? [
                {
                  revisionId: active.revisionId.trim(),
                  revisionDigest: active.revisionDigest.trim(),
                  workflowId: candidate.id,
                  workflowName: candidate.name
                }
              ]
            : [];
        });
        const uniqueByRevision = new Map(
          resources.map((resource) => [resource.revisionId, resource])
        );
        setWorkflowRevisionResources(
          [...uniqueByRevision.values()].sort((left, right) =>
            left.workflowName.localeCompare(right.workflowName, interfaceLocale())
          )
        );
        if (fulfilled.length === 0) {
          setWorkflowRevisionResourcesError('已发布工作流加载失败，请重试');
        } else if (fulfilled.length < results.length) {
          setWorkflowRevisionResourcesError('部分已发布工作流加载失败，列表可能不完整');
        }
      })
      .finally(() => {
        if (!cancelled) setWorkflowRevisionResourcesLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    callableWorkflowCandidates,
    forceCanvas,
    hasSubWorkflowNodes,
    workflowRevisionResourcesReload,
    workflowsQuery.isLoading
  ]);

  useEffect(() => {
    if (!draftOpen) return;
    let cancelled = false;
    setDraftModelsLoading(true);
    setDraftError(undefined);
    void maasGatewayApi
      .listSelfModels()
      .then(({ data }) => {
        if (cancelled) return;
        const models = [...data].sort((left, right) => left.id.localeCompare(right.id));
        setDraftModels(models);
        setDraftModelId((current) =>
          current && models.some(({ id }) => id === current) ? current : models[0]?.id
        );
        if (models.length === 0) {
          setDraftError('当前账号没有可用于草稿建议的已授权模型。');
        }
      })
      .catch((error) => {
        if (cancelled) return;
        setDraftModels([]);
        setDraftModelId(undefined);
        setDraftError((error as Error).message || '加载已授权模型失败。');
      })
      .finally(() => {
        if (!cancelled) setDraftModelsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [draftModelReload, draftOpen]);

  useEffect(() => {
    if (!subcanvasRootId || !spec) return;
    const root = spec.graph.nodes.find(({ id }) => id === subcanvasRootId);
    if (root && supportsSubcanvas(root)) return;
    setSubcanvasRootId(undefined);
    setSubcanvasPinnedNodeIds(new Set());
  }, [spec, subcanvasRootId]);

  useEffect(() => {
    if (draftQuery.data && !draftDirty) {
      const loadedSpec: AuthoringSpec =
        target.kind === 'agent'
          ? requireAgentSpec(structuredClone(draftQuery.data.spec))
          : structuredClone(draftQuery.data.spec);
      specRef.current = loadedSpec;
      setSpec(loadedSpec);
      setSelectedNodeId((current) =>
        current && loadedSpec.graph.nodes.some(({ id }) => id === current) ? current : undefined
      );
    }
  }, [draftDirty, draftQuery.data, target.kind]);

  useEffect(() => {
    if (!spec || authoringSurface) return;
    if (forceCanvas) {
      setAuthoringSurface('canvas');
      return;
    }
    setAuthoringSurface('conversation');
  }, [authoringSurface, forceCanvas, spec]);

  useEffect(() => {
    if (editorQuery.data && !editorDirty) {
      setEditor(structuredClone(editorQuery.data.document));
    }
  }, [editorDirty, editorQuery.data]);

  useEffect(() => {
    const savingSequence = draftChangeSequence.current;
    if (
      !draftDirty ||
      !spec ||
      !draftQuery.data ||
      updateDraftPending ||
      conflict === 'draft' ||
      failedDraftSaveSequence.current === savingSequence ||
      // T1: the conversational studio saves explicitly (保存/发布) — remote
      // draft autosave there raced the pending binding/avatar save contract.
      // Workflows and the agent canvas surface keep background autosave.
      (target.kind === 'agent' && (authoringSurface ?? 'conversation') !== 'canvas')
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      if (pendingCanvasDocumentRef.current || draftChangeSequence.current !== savingSequence) {
        return;
      }
      void saveDraftRef.current?.({ announceSuccess: false }).catch(() => undefined);
    }, DRAFT_AUTOSAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [
    authoringSurface,
    conflict,
    draftDirty,
    draftQuery.data,
    spec,
    target.kind,
    updateDraftPending
  ]);

  const publishDeepLinkDependenciesLoading =
    target.kind === 'agent' && (modelsQuery.isLoading || modelsQuery.isFetching);

  useEffect(() => {
    if (searchParams.get('publish') !== '1' || !spec || publishDeepLinkDependenciesLoading) {
      return;
    }
    requestRuntimeActionRef.current('release');
    const next = new URLSearchParams(searchParams);
    next.delete('publish');
    setSearchParams(next, { replace: true, state: location.state });
  }, [publishDeepLinkDependenciesLoading, searchParams, setSearchParams, spec, location.state]);

  useEffect(() => {
    if (target.kind !== 'workflow' || searchParams.get('view') !== 'debug') return;
    setDebugOpen(true);
  }, [searchParams, target.kind]);

  useEffect(() => {
    if (target.kind !== 'workflow' || searchParams.get('view') !== 'release' || !spec) return;
    requestRuntimeActionRef.current('release');
    const next = new URLSearchParams(searchParams);
    next.delete('view');
    setSearchParams(next, { replace: true, state: location.state });
  }, [location.state, searchParams, setSearchParams, spec, target.kind]);

  useEffect(() => {
    if (
      !editorDirty ||
      !editor ||
      !editorQuery.data ||
      updateEditorPending ||
      conflict === 'editor' ||
      failedEditorSaveSequence.current === editorChangeSequence.current
    ) {
      return;
    }
    const savingSequence = editorChangeSequence.current;
    const timer = window.setTimeout(() => {
      if (editorChangeSequence.current !== savingSequence) return;
      void saveEditorDocumentRef.current?.({ announceSuccess: false }).catch(() => undefined);
    }, 800);
    return () => window.clearTimeout(timer);
  }, [
    conflict,
    editor,
    editorDirty,
    editorQuery.data,
    forceCanvas,
    message,
    agentId,
    updateEditorPending
  ]);

  useEffect(() => {
    function handleShortcut(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'z') return;
      const target = event.target as HTMLElement | null;
      if (
        target?.matches('input, textarea, [contenteditable="true"]') ||
        target?.closest('.ant-modal, .ant-drawer')
      ) {
        return;
      }
      event.preventDefault();
      if (event.shiftKey) {
        const next = redoStack.at(-1);
        if (!next || !spec) return;
        const currentSnapshot = createWorkbenchHistorySnapshot(spec, editorRef.current);
        setUndoStack((current) => [...current.slice(-49), currentSnapshot]);
        setRedoStack((current) => current.slice(0, -1));
        restoreHistorySnapshot(next);
        return;
      }
      const previous = undoStack.at(-1);
      if (!previous || !spec) return;
      const currentSnapshot = createWorkbenchHistorySnapshot(spec, editorRef.current);
      setRedoStack((current) => [...current.slice(-49), currentSnapshot]);
      setUndoStack((current) => current.slice(0, -1));
      restoreHistorySnapshot(previous);
    }
    window.addEventListener('keydown', handleShortcut);
    return () => window.removeEventListener('keydown', handleShortcut);
  }, [redoStack, spec, undoStack]);

  useEffect(() => {
    if (!forceCanvas) return;
    function openNodeFinder(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return;
      const target = event.target as HTMLElement | null;
      if (
        target?.matches('input, textarea, select, [contenteditable="true"]') ||
        target?.closest('.ant-modal, .ant-drawer')
      ) {
        return;
      }
      event.preventDefault();
      setNodeFinderOpen(true);
    }
    window.addEventListener('keydown', openNodeFinder);
    return () => window.removeEventListener('keydown', openNodeFinder);
  }, [forceCanvas]);

  useEffect(() => {
    if (!hasUnsavedChanges) return;
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warnBeforeUnload);
    return () => window.removeEventListener('beforeunload', warnBeforeUnload);
  }, [hasUnsavedChanges]);

  const workflowValidation = useMemo(
    () => (spec?.kind === 'Workflow' ? validateWorkflowSpecDraft(spec) : undefined),
    [spec]
  );
  const conversationalCompatible = useMemo(
    () => (spec?.kind === 'Agent' ? isConversationalTemplateGraph(spec) : false),
    [spec]
  );
  const workflowResourceActionsRef = useRef({
    selectModel: selectWorkflowModel,
    selectAgent: selectWorkflowAgent,
    selectWorkflow: selectWorkflowWorkflow,
    selectWorkflowCompensation: selectWorkflowWorkflowCompensation,
    selectPlugin: selectWorkflowPlugin,
    changeExtensionInputSchema,
    pairStructuredJoin,
    changeParallelBranches,
    changeDecisionBranches
  });
  workflowResourceActionsRef.current = {
    selectModel: selectWorkflowModel,
    selectAgent: selectWorkflowAgent,
    selectWorkflow: selectWorkflowWorkflow,
    selectWorkflowCompensation: selectWorkflowWorkflowCompensation,
    selectPlugin: selectWorkflowPlugin,
    changeExtensionInputSchema,
    pairStructuredJoin,
    changeParallelBranches,
    changeDecisionBranches
  };
  const workflowResourceReloadActionsRef = useRef({
    models: modelsQuery.refetch,
    members: membersQuery.refetch,
    plugins: () =>
      Promise.all([pluginCatalog.refetch(), mcpToolsQuery.refetch(), skillCatalog.refetch()])
  });
  workflowResourceReloadActionsRef.current = {
    models: modelsQuery.refetch,
    members: membersQuery.refetch,
    plugins: () =>
      Promise.all([pluginCatalog.refetch(), mcpToolsQuery.refetch(), skillCatalog.refetch()])
  };
  const fixedModelCatalogIds = useMemo(
    () =>
      Object.fromEntries(
        (spec?.dependencyRequirements ?? [])
          .filter((r) => r.kind === 'model')
          .map((r) => [
            r.id,
            draftQuery.data?.modelCatalogIdsByRevision?.[r.revisionDigest] ?? r.id
          ])
      ),
    [spec?.dependencyRequirements, draftQuery.data?.modelCatalogIdsByRevision]
  );
  const workflowNodeResources = useMemo<WorkflowNodeResources>(
    () => ({
      models: modelsQuery.data ?? [],
      fixedModelCatalogIds,
      workflowOutputSchemaRef:
        spec?.kind === 'Workflow' ? spec.interface.outputSchemaRef : undefined,
      members: membersQuery.data?.members ?? [],
      agentRevisions: agentRevisionResources,
      workflowRevisions: workflowRevisionResources,
      plugins: pluginResources,
      schemas: spec?.kind === 'Workflow' ? spec.graph.schemas : [],
      nodes: spec?.kind === 'Workflow' ? spec.graph.nodes : [],
      managementUrls: {
        ...navigation.resourceLibraryHrefs
      },
      modelsLoading: modelsQuery.isLoading,
      membersLoading: membersQuery.isLoading,
      modelsError: modelsQuery.error ? '模型列表加载失败，请重试' : undefined,
      membersError: membersQuery.error ? '租户通讯录加载失败，请重试' : undefined,
      agentRevisionsLoading: agentsQuery.isLoading || agentRevisionResourcesLoading,
      agentRevisionsError: agentRevisionResourcesError,
      workflowRevisionsLoading: workflowsQuery.isLoading || workflowRevisionResourcesLoading,
      workflowRevisionsError: workflowRevisionResourcesError,
      pluginsLoading: pluginCatalog.isLoading || mcpToolsQuery.isLoading,
      pluginsError: pluginResourcesError,
      onRetryModels: () => {
        void workflowResourceReloadActionsRef.current.models();
      },
      onRetryMembers: () => {
        void workflowResourceReloadActionsRef.current.members();
      },
      onRetryAgentRevisions: () => {
        setAgentRevisionResourcesReload((current) => current + 1);
      },
      onRetryWorkflowRevisions: () => {
        void workflowsQuery.refetch();
        setWorkflowRevisionResourcesReload((current) => current + 1);
      },
      onRetryPlugins: () => {
        void workflowResourceReloadActionsRef.current.plugins();
      },
      modelBindingNodeIds,
      modelBindingErrors,
      agentBindingErrors,
      workflowBindingErrors,
      pluginBindingErrors,
      onSelectModel: (nodeId, modelCatalogId) => {
        void workflowResourceActionsRef.current.selectModel(nodeId, modelCatalogId);
      },
      onSelectAgent: (nodeId, revisionId) => {
        workflowResourceActionsRef.current.selectAgent(nodeId, revisionId);
      },
      onSelectWorkflow: (nodeId, revisionId) => {
        workflowResourceActionsRef.current.selectWorkflow(nodeId, revisionId);
      },
      onSelectWorkflowCompensation: (nodeId, revisionId) => {
        workflowResourceActionsRef.current.selectWorkflowCompensation(nodeId, revisionId);
      },
      onSelectPlugin: (nodeId, bindingId, operation) => {
        workflowResourceActionsRef.current.selectPlugin(nodeId, bindingId, operation);
      },
      onChangeExtensionInputSchema: (nodeId, schema) => {
        return workflowResourceActionsRef.current.changeExtensionInputSchema(nodeId, schema);
      },
      onPairStructuredJoin: (sourceNodeId, joinNodeId) => {
        workflowResourceActionsRef.current.pairStructuredJoin(sourceNodeId, joinNodeId);
      },
      onChangeParallelBranches: (parallelNodeId, branches) => {
        workflowResourceActionsRef.current.changeParallelBranches(parallelNodeId, branches);
      },
      onChangeDecisionBranches: (nodeId, branches, defaultPort) => {
        workflowResourceActionsRef.current.changeDecisionBranches(nodeId, branches, defaultPort);
      }
    }),
    [
      fixedModelCatalogIds,
      agentBindingErrors,
      agentRevisionResources,
      agentRevisionResourcesError,
      agentRevisionResourcesLoading,
      agentsQuery.isLoading,
      pluginBindingErrors,
      pluginResources,
      pluginResourcesError,
      modelBindingErrors,
      modelBindingNodeIds,
      modelsQuery.data,
      modelsQuery.error,
      modelsQuery.isLoading,
      membersQuery.data,
      membersQuery.error,
      membersQuery.isLoading,
      pluginCatalog.isLoading,
      mcpToolsQuery.isLoading,
      spec?.graph.nodes,
      spec?.graph.schemas,
      tenantId
    ]
  );
  const nodeDisplayLabels = useMemo(
    () => buildWorkflowNodeDisplayLabels(spec?.graph.nodes ?? []),
    [spec?.graph.nodes]
  );
  const serialGraphConnectionPlan = useMemo(() => {
    if (!spec || spec.kind !== 'Workflow' || subcanvasRootId) return undefined;
    const planningEditor = editor ?? createDefaultEditorDocument(spec.graph);
    return planSerialGraphConnection(
      spec,
      new Map(
        planningEditor.nodeViews.map(({ nodeId, x, y, width, height }) => [
          nodeId,
          { x: x + width / 2, y: y + height / 2 }
        ])
      )
    );
  }, [editor?.nodeViews, spec, subcanvasRootId]);
  const activeAuthoringSurface: AuthoringSurface =
    target.kind === 'workflow' ? 'canvas' : (authoringSurface ?? 'conversation');
  const expectedSpecKind = forceCanvas ? WORKFLOW_KIND : AGENT_KIND;
  const expectedAPIVersion = forceCanvas ? WORKFLOW_API_VERSION : AGENT_API_VERSION;
  const specKindMismatch = Boolean(
    spec && (spec.kind !== expectedSpecKind || spec.apiVersion !== expectedAPIVersion)
  );

  const leaveGuard = hasUnsavedChanges && (
    <WorkbenchLeaveGuard
      block={({ currentLocation, nextLocation }) =>
        !managementDrafts?.approved() &&
        !isDebugExecutionLocationUpdate(currentLocation, nextLocation) &&
        !desktopWindow?.preservesDestination(nextLocation.pathname, nextLocation.search)
      }
    />
  );
  if (nonNativeAgent) {
    return (
      <ProPageContainer
        surface={surface === 'admin' ? 'admin' : 'app'}
        className="agent-workbench-page"
      >
        {leaveGuard}
        <div className="agent-workbench-loading">
          <ContentState busy title={interfaceCopy('正在转入智能体工作台…')} />
        </div>
      </ProPageContainer>
    );
  }

  if (recordQuery.isLoading || draftQuery.isLoading || editorQuery.isLoading) {
    return (
      <ProPageContainer
        surface={surface === 'admin' ? 'admin' : 'app'}
        className="agent-workbench-page"
      >
        {leaveGuard}
        <div className="agent-workbench-loading">
          <Spin size="large" />
          <Text type="secondary">
            {interfaceCopy('正在加载')}
            {forceCanvas ? interfaceCopy('工作流') : interfaceCopy('智能体')}
            {interfaceCopy('草稿…')}
          </Text>
        </div>
      </ProPageContainer>
    );
  }

  const loadError = recordQuery.error || draftQuery.error || editorQuery.error;
  if (loadError || !recordQuery.data || !draftQuery.data || !spec || specKindMismatch) {
    return (
      <ProPageContainer
        surface={surface === 'admin' ? 'admin' : 'app'}
        className="agent-workbench-page"
      >
        {leaveGuard}
        <Alert
          type="error"
          showIcon
          title={interfaceCopy('{{v0}}工作台加载失败', {
            v0: forceCanvas ? interfaceCopy('工作流') : interfaceCopy('智能体')
          })}
          description={
            (loadError as Error | undefined)?.message ||
            (specKindMismatch
              ? `${forceCanvas ? '工作流' : '智能体'}草稿类型不匹配，请重试`
              : `${forceCanvas ? '工作流' : '智能体'}数据不完整，请重试`)
          }
          action={
            <Button
              onClick={() => {
                void Promise.all([
                  recordQuery.refetch(),
                  draftQuery.refetch(),
                  editorQuery.refetch()
                ]);
              }}
            >
              {interfaceCopy('重试')}
            </Button>
          }
        />
      </ProPageContainer>
    );
  }

  const activeResource = recordQuery.data;
  const activeDraft = draftQuery.data;
  const activeSpec = spec;
  const currentEditor = editor ?? createDefaultEditorDocument(activeSpec.graph);
  const issues = workflowValidation?.issues ?? [];
  const issueCountByNodeId = new Map<string, number>();
  for (const issue of issues) {
    if (issue.nodeId) {
      issueCountByNodeId.set(issue.nodeId, (issueCountByNodeId.get(issue.nodeId) ?? 0) + 1);
    }
  }
  const canvasRuntimeSnapshot =
    !draftDirty && debugRuntimeDraftSequenceRef.current === draftChangeSequence.current
      ? debugRuntimeSnapshot
      : undefined;
  const runtimeStatusByNodeId = new Map<string, string>();
  for (const [nodeId, runtime] of canvasRuntimeSnapshot?.nodes ?? []) {
    runtimeStatusByNodeId.set(nodeId, runtime.status);
  }

  function applySemanticCommands(commands: readonly WorkflowSemanticCommand[]) {
    try {
      const workflowSpec = requireWorkflowSpec(activeSpec);
      const next = WorkflowCanvasAdapter.applySemanticCommands(workflowSpec, commands);
      recordUndoSnapshot(workflowSpec);
      specRef.current = next;
      setSpec(next);
      draftChangeSequence.current += 1;
      setDraftDirty(true);
      return next;
    } catch (error) {
      message.error((error as Error).message || '这次修改不符合工作流规则');
      return undefined;
    }
  }

  function applyLayouts(
    commands: readonly Parameters<typeof WorkflowCanvasAdapter.applyLayoutCommand>[1][]
  ) {
    const current =
      editorRef.current ??
      editor ??
      createDefaultEditorDocument(specRef.current?.graph ?? activeSpec.graph);
    const next = commands.reduce(
      (document, command) => WorkflowCanvasAdapter.applyLayoutCommand(document, command),
      current
    );
    if (next === current) return;
    editorRef.current = next;
    setEditor(next);
    editorChangeSequence.current += 1;
    setEditorSaveError(undefined);
    setEditorDirty(true);
  }

  function applyLayout(command: Parameters<typeof WorkflowCanvasAdapter.applyLayoutCommand>[1]) {
    applyLayouts([command]);
  }

  function arrangeWorkflow() {
    const workflow = requireWorkflowSpec(activeSpec);
    const command = { type: 'auto-layout' as const, graph: workflow.graph };
    const canvas = canvasColumn.current;
    const { serialStepByNodeId, serialNodeCount } = workflowControlFlowPresentation(workflow);
    if (surface !== 'admin' || !canvas?.clientWidth || !serialNodeCount || subcanvasRootId) {
      applyLayout(command);
      return;
    }
    const gap = 150;
    const nodeHeight = 104;
    const graphHeight = (serialNodeCount - 1) * gap + nodeHeight;
    const toolbarSpace = mobile ? 140 : 132;
    const zoom = Math.max(
      0.6,
      Math.min(1, canvas.clientWidth / 410, (canvas.clientHeight - toolbarSpace) / graphHeight)
    );
    applyLayouts([
      {
        ...command,
        stack: {
          stepById: serialStepByNodeId,
          center: Math.round(canvas.clientWidth / (2 * zoom)),
          top: mobile || zoom < 1 ? Math.round(76 / zoom) : 102,
          gap
        }
      },
      { type: 'set-viewport', viewport: { x: 0, y: 0, zoom } }
    ]);
  }

  function connectCanvasInSerialOrder() {
    if (!serialGraphConnectionPlan) {
      message.info('当前画布已连接，或包含需要手动编排的分支结构');
      return;
    }
    const commands: WorkflowSemanticCommand[] = [];
    if (serialGraphConnectionPlan.edgeIndexesToDelete.length > 0) {
      commands.push({
        type: 'delete-edges',
        edgeIndexes: serialGraphConnectionPlan.edgeIndexesToDelete
      });
    }
    commands.push(
      ...serialGraphConnectionPlan.edgesToAdd.map((edge): WorkflowSemanticCommand => ({
        type: 'connect-port',
        edge
      }))
    );
    if (!applySemanticCommands(commands)) return;
    message.success(
      `已按画布顺序串联 ${serialGraphConnectionPlan.orderedNodeIds.length} 个节点，可使用撤销恢复`
    );
  }

  function addNode(
    materialKey: WorkflowCatalogMaterialKey,
    intent: {
      connectToFlow?: boolean;
      anchorNodeId?: string;
      anchorOutputPort?: string;
      targetNodeId?: string;
      targetInputPort?: string;
    } = {}
  ) {
    const workflowSpec = requireWorkflowSpec(activeSpec);
    if (materialKey === UCP_DAP_AUTHORIZATION_MATERIAL_KEY) {
      if (!securityMaterial.available) {
        message.warning(securityMaterial.unavailableReason || 'UCP/DAP 授权服务当前不可用');
        return;
      }
      try {
        const recipe = createUCPDAPAuthorizationRecipe(workflowSpec, {
          definitionRevisionDigest: securityMaterial.definitionRevisionDigest,
          approverUserId: securityMaterial.defaultApproverUserId ?? ''
        });
        const visibleNodeIds = subcanvasRootId
          ? (visibleSubcanvasNodeIds ?? new Set([subcanvasRootId, ...subcanvasPinnedNodeIds]))
          : undefined;
        const detached =
          intent.connectToFlow !== true && (!intent.anchorNodeId || !intent.anchorOutputPort);
        const insertion = planSerialNodeInsertion(workflowSpec, recipe.nodes[0]!, {
          anchorNodeId: intent.anchorNodeId,
          anchorOutputPort: intent.anchorOutputPort,
          anchorTarget:
            intent.targetNodeId && intent.targetInputPort
              ? { nodeId: intent.targetNodeId, inputPort: intent.targetInputPort }
              : undefined,
          visibleNodeIds,
          detached
        });
        const next = applyUCPDAPAuthorizationRecipe(workflowSpec, recipe, insertion);
        const orderedNodeIds = recipe.nodes.map(({ id }) => id);
        const layoutCommands = orderedNodeIds.map((nodeId, index) => ({
          type: 'insert-node' as const,
          graph: next.graph,
          nodeId,
          anchorNodeId: index === 0 ? intent.anchorNodeId : orderedNodeIds[index - 1]
        }));
        const baseEditor =
          editorRef.current ?? editor ?? createDefaultEditorDocument(workflowSpec.graph);
        const laidOutEditor = layoutCommands.reduce(
          (document, command) => WorkflowCanvasAdapter.applyLayoutCommand(document, command),
          baseEditor
        );
        const entryView = laidOutEditor.nodeViews.find(
          ({ nodeId }) => nodeId === recipe.entryNodeId
        );
        if (!entryView) throw new Error('Unable to place authorization group entry node');
        const nextEditor = appendAuthorizationGroup(
          { ...laidOutEditor, selectedElementIds: [recipe.entryNodeId] },
          createUCPDAPAuthorizationGroup(recipe, { x: entryView.x, y: entryView.y })
        );
        recordUndoSnapshot(workflowSpec);
        specRef.current = next;
        setSpec(next);
        draftChangeSequence.current += 1;
        setDraftDirty(true);
        editorRef.current = nextEditor;
        setEditor(nextEditor);
        editorChangeSequence.current += 1;
        setEditorSaveError(undefined);
        setEditorDirty(true);
        if (subcanvasRootId) {
          setSubcanvasPinnedNodeIds(
            (current) => new Set([...current, ...recipe.nodes.map(({ id }) => id)])
          );
        }
        setSelectedNodeId(recipe.entryNodeId);
        revealNodeSequence.current += 1;
        setRevealRequest({
          nodeId: recipe.entryNodeId,
          requestKey: `page:${revealNodeSequence.current}`
        });
        setCatalogOpen(false);
        message.success('已插入完整 UCP/DAP 授权子流程，可使用一次撤销整体删除');
      } catch (error) {
        message.error((error as Error).message || 'UCP/DAP 授权子流程创建失败');
      }
      return;
    }
    const kind: WorkflowNativeNodeKind = materialKey;
    if (kind === 'Start' && workflowSpec.graph.nodes.some((node) => node.kind === 'Start')) {
      message.warning('当前工作流已包含开始节点');
      return;
    }
    const id = uniqueNodeID(workflowSpec, slugify(kind));
    const visibleNodeIds = subcanvasRootId
      ? (visibleSubcanvasNodeIds ?? new Set([subcanvasRootId, ...subcanvasPinnedNodeIds]))
      : undefined;
    const anchorNodeId = intent.anchorNodeId;
    const anchorOutputPort = intent.anchorOutputPort;
    const anchorTarget =
      intent.targetNodeId && intent.targetInputPort
        ? { nodeId: intent.targetNodeId, inputPort: intent.targetInputPort }
        : undefined;
    const detached = intent.connectToFlow !== true && (!anchorNodeId || !anchorOutputPort);
    const structuredKind = !detached && isStructuredJoinSourceKind(kind);
    let nodesToAdd = [createCatalogNode(kind, id)];
    let joinNodeId: string | undefined;
    let insertion;
    try {
      if (detached) {
        insertion = {
          mode: 'unconnected' as const,
          edgeIndexesToDelete: [],
          edgesToAdd: [],
          reason: subcanvasRootId
            ? '节点已添加到当前子流程，尚未连接。拖动端口可建立执行路径。'
            : '节点已添加到画布，尚未连接。拖动端口可建立执行路径。'
        };
      } else if (structuredKind) {
        joinNodeId = uniqueNodeID(workflowSpec, `${id}-join`);
        const stagedJoin = createCatalogNode('Join', joinNodeId);
        const stagedSpec = bindWorkflowStructuredJoin(
          {
            ...workflowSpec,
            graph: {
              ...workflowSpec.graph,
              nodes: [...workflowSpec.graph.nodes, nodesToAdd[0]!, stagedJoin]
            }
          },
          {
            sourceNodeId: id,
            joinNodeId
          }
        );
        const sourceNode = stagedSpec.graph.nodes.find((node) => node.id === id);
        const joinNode = stagedSpec.graph.nodes.find((node) => node.id === joinNodeId);
        if (!sourceNode || !joinNode) throw new Error('无法创建完整的分支结构');
        nodesToAdd = [sourceNode, joinNode];
        insertion = planStructuredNodeInsertion(workflowSpec, sourceNode, joinNode, {
          anchorNodeId,
          anchorOutputPort,
          anchorTarget,
          visibleNodeIds,
          detached
        });
      } else {
        insertion = planSerialNodeInsertion(workflowSpec, nodesToAdd[0]!, {
          anchorNodeId,
          anchorOutputPort,
          anchorTarget,
          visibleNodeIds,
          detached
        });
      }
    } catch (error) {
      message.error((error as Error).message || '节点创建失败');
      return;
    }
    const commands: WorkflowSemanticCommand[] = nodesToAdd.map((node) => ({
      type: 'add-node',
      node
    }));
    if (insertion.edgeIndexesToDelete.length > 0) {
      commands.push({
        type: 'delete-edges',
        edgeIndexes: insertion.edgeIndexesToDelete
      });
    }
    commands.push(
      ...insertion.edgesToAdd.map((edge): WorkflowSemanticCommand => ({
        type: 'connect-port',
        edge
      }))
    );
    const next = applySemanticCommands(commands);
    if (!next) return;
    if (subcanvasRootId) {
      setSubcanvasPinnedNodeIds(
        (current) => new Set([...current, ...nodesToAdd.map((node) => node.id)])
      );
    }
    setSelectedNodeId(id);
    revealNodeSequence.current += 1;
    setRevealRequest({
      nodeId: id,
      requestKey: `page:${revealNodeSequence.current}`
    });
    applyLayouts([
      {
        type: 'insert-node',
        graph: next.graph,
        nodeId: id,
        anchorNodeId,
        incomingNodeId: insertion.edgesToAdd.find(({ to }) => to.nodeId === id)?.from.nodeId,
        outgoingNodeId:
          joinNodeId ?? insertion.edgesToAdd.find(({ from }) => from.nodeId === id)?.to.nodeId
      },
      ...(joinNodeId
        ? [
            {
              type: 'insert-node' as const,
              graph: next.graph,
              nodeId: joinNodeId,
              anchorNodeId: id,
              incomingNodeId: id,
              outgoingNodeId: insertion.edgesToAdd.find(({ from }) => from.nodeId === joinNodeId)
                ?.to.nodeId
            }
          ]
        : [])
    ]);
    if (insertion.mode === 'unconnected' && insertion.reason) {
      message.info(insertion.reason);
    } else if (joinNodeId) {
      message.success('分支节点和汇聚已接入主流程');
    } else if (anchorTarget) {
      message.success('节点已插入所选连线');
    } else {
      message.success('下一步节点已接入当前出口');
    }
    setCatalogOpen(false);
  }

  function deleteNodes(nodeIds: string[]) {
    const workflowSpec = requireWorkflowSpec(activeSpec);
    const requested = new Set(nodeIds);
    const matched = workflowSpec.graph.nodes.filter(({ id }) => requested.has(id));
    const endNodeCount = workflowSpec.graph.nodes.filter(({ kind }) => kind === 'End').length;
    const requestedEndNodeCount = matched.filter(({ kind }) => kind === 'End').length;
    const wouldRemoveAllEndNodes =
      requestedEndNodeCount > 0 && endNodeCount - requestedEndNodeCount < 1;
    const protectedEndNodeId = wouldRemoveAllEndNodes
      ? matched.find(({ kind }) => kind === 'End')?.id
      : undefined;
    const protectedNodes = matched.filter(
      ({ id, kind }) =>
        id === workflowSpec.graph.entryNodeId || kind === 'Start' || id === protectedEndNodeId
    );
    const removable = matched.filter(
      ({ id, kind }) =>
        id !== workflowSpec.graph.entryNodeId && kind !== 'Start' && id !== protectedEndNodeId
    );
    if (protectedNodes.length > 0) {
      message.warning(
        wouldRemoveAllEndNodes
          ? '至少需要保留一个结束节点，其余所选节点将继续删除'
          : '开始节点会保留，其余所选节点将继续删除'
      );
    }
    if (removable.length === 0) return;

    let deletion: ReturnType<typeof planNodeGroupDeletion>;
    try {
      deletion = planNodeGroupDeletion(
        workflowSpec,
        removable.map(({ id }) => id)
      );
      const completeGroups = (currentEditor.nodeGroups ?? []).filter(
        (group) =>
          group.nodeIds.length > 0 && group.nodeIds.every((nodeId) => requested.has(nodeId))
      );
      if (completeGroups.length === 1) {
        const edgeToAdd = authorizationGroupReconnectEdge(workflowSpec, completeGroups[0]!);
        if (edgeToAdd) deletion = { ...deletion, mode: 'reconnect', edgeToAdd };
      }
    } catch (error) {
      message.error((error as Error).message || '删除节点失败');
      return;
    }
    const reconnected = Boolean(deletion.edgeToAdd);
    const removedEdgeCount = deletion.incidentEdgeCount;
    const commands: WorkflowSemanticCommand[] = [
      { type: 'delete-nodes', nodeIds: removable.map(({ id }) => id) }
    ];
    if (deletion.edgeToAdd) {
      commands.push({ type: 'connect-port', edge: deletion.edgeToAdd });
    }

    const changed = applySemanticCommands(commands);
    if (!changed) return;
    const removedIds = new Set(removable.map(({ id }) => id));
    const editorBeforeDelete = editorRef.current ?? currentEditor;
    const removedGroupIds = new Set(
      (editorBeforeDelete.nodeGroups ?? [])
        .filter((group) => group.nodeIds.some((nodeId) => removedIds.has(nodeId)))
        .map(({ id }) => id)
    );
    const editorAfterDelete: EditorDocument = {
      ...editorBeforeDelete,
      nodeViews: editorBeforeDelete.nodeViews.filter(({ nodeId }) => !removedIds.has(nodeId)),
      nodeGroups: (editorBeforeDelete.nodeGroups ?? []).filter(
        ({ id }) => !removedGroupIds.has(id)
      ),
      collapsedGroupIds: editorBeforeDelete.collapsedGroupIds.filter(
        (groupId) => !removedGroupIds.has(groupId)
      ),
      selectedElementIds: editorBeforeDelete.selectedElementIds.filter(
        (elementId) => !removedIds.has(elementId) && !removedGroupIds.has(elementId)
      )
    };
    editorRef.current = editorAfterDelete;
    setEditor(editorAfterDelete);
    editorChangeSequence.current += 1;
    setEditorSaveError(undefined);
    setEditorDirty(true);
    setSubcanvasPinnedNodeIds(
      (current) => new Set([...current].filter((id) => !removedIds.has(id)))
    );
    if (selectedNodeId && removedIds.has(selectedNodeId)) {
      setSelectedNodeId(undefined);
    }
    if (subcanvasRootId && removedIds.has(subcanvasRootId)) {
      leaveSubcanvas();
    }
    if (reconnected) {
      message.success('节点已删除，前后步骤已自动衔接');
    } else if (removedEdgeCount > 0) {
      message.info(
        `${removable.length > 1 ? `已删除 ${removable.length} 个节点` : '节点已删除'}，并移除 ${removedEdgeCount} 条关联连线`
      );
    } else {
      message.success(removable.length > 1 ? `已删除 ${removable.length} 个节点` : '节点已删除');
    }
  }

  async function selectWorkflowModel(nodeId: string, requestedCatalogId: string) {
    const normalizedCatalogId = requestedCatalogId.trim().toLowerCase();
    const model = (modelsQuery.data ?? []).find(
      ({ modelCatalogId }) => modelCatalogId?.trim().toLowerCase() === normalizedCatalogId
    );
    if (!model?.modelCatalogId) {
      message.error('所选模型已不在当前授权范围内');
      return;
    }

    setModelBindingNodeIds((current) => new Set([...current, nodeId]));
    setModelBindingErrors((current) => {
      const next = new Map(current);
      next.delete(nodeId);
      return next;
    });
    try {
      const compatibleRevision = await selfModelsApi.capturePublicationRevision(
        model.modelCatalogId
      );
      if (compatibleRevision.ingressProtocol !== 'openai.chat') {
        throw new Error('该模型没有可用于工作流的 OpenAI Chat 通道');
      }
      const currentSpec = currentWorkflowSpec();
      const next = bindWorkflowModelDependency(currentSpec, {
        nodeId,
        modelCatalogId: model.modelCatalogId,
        revisionDigest: compatibleRevision.revisionDigest
      });
      recordUndoSnapshot(currentSpec);
      setSpec(next);
      draftChangeSequence.current += 1;
      setDraftDirty(true);
      message.success(`已绑定模型「${model.displayName || model.modelId}」`);
    } catch (error) {
      const reason = (error as Error).message || '模型绑定失败';
      setModelBindingErrors((current) => new Map(current).set(nodeId, reason));
      message.error(reason);
    } finally {
      setModelBindingNodeIds((current) => {
        const next = new Set(current);
        next.delete(nodeId);
        return next;
      });
    }
  }

  function selectWorkflowAgent(nodeId: string, revisionId: string) {
    const releasedRevision = agentRevisionResources.find(
      (resource) => resource.revisionId === revisionId
    );
    if (!releasedRevision) {
      const reason = '所选智能体版本已不可用';
      setAgentBindingErrors((current) => new Map(current).set(nodeId, reason));
      message.error(reason);
      return;
    }
    setAgentBindingErrors((current) => {
      const next = new Map(current);
      next.delete(nodeId);
      return next;
    });
    try {
      const currentSpec = currentWorkflowSpec();
      const next = bindWorkflowAgentDependency(currentSpec, {
        nodeId,
        revisionId: releasedRevision.revisionId,
        revisionDigest: releasedRevision.revisionDigest
      });
      recordUndoSnapshot(currentSpec);
      setSpec(next);
      draftChangeSequence.current += 1;
      setDraftDirty(true);
      message.success(`已绑定智能体「${releasedRevision.agentName}」`);
    } catch (error) {
      const reason = (error as Error).message || '智能体绑定失败';
      setAgentBindingErrors((current) => new Map(current).set(nodeId, reason));
      message.error(reason);
    }
  }

  function selectWorkflowWorkflow(nodeId: string, revisionId: string) {
    const releasedRevision = workflowRevisionResources.find(
      (resource) => resource.revisionId === revisionId
    );
    if (!releasedRevision) {
      const reason = '所选工作流版本已不可用';
      setWorkflowBindingErrors((current) => new Map(current).set(nodeId, reason));
      message.error(reason);
      return;
    }
    setWorkflowBindingErrors((current) => {
      const next = new Map(current);
      next.delete(nodeId);
      return next;
    });
    try {
      const currentSpec = currentWorkflowSpec();
      const next = bindWorkflowWorkflowDependency(currentSpec, {
        nodeId,
        revisionId: releasedRevision.revisionId,
        revisionDigest: releasedRevision.revisionDigest
      });
      recordUndoSnapshot(currentSpec);
      setSpec(next);
      draftChangeSequence.current += 1;
      setDraftDirty(true);
      message.success(`已绑定子工作流「${releasedRevision.workflowName}」`);
    } catch (error) {
      const reason = (error as Error).message || '子工作流绑定失败';
      setWorkflowBindingErrors((current) => new Map(current).set(nodeId, reason));
      message.error(reason);
    }
  }

  function selectWorkflowWorkflowCompensation(nodeId: string, revisionId: string) {
    const releasedRevision = workflowRevisionResources.find(
      (resource) => resource.revisionId === revisionId
    );
    if (!releasedRevision) {
      const reason = '所选补偿工作流版本已不可用';
      setWorkflowBindingErrors((current) => new Map(current).set(nodeId, reason));
      message.error(reason);
      return;
    }
    setWorkflowBindingErrors((current) => {
      const next = new Map(current);
      next.delete(nodeId);
      return next;
    });
    try {
      const currentSpec = currentWorkflowSpec();
      const next = bindWorkflowWorkflowCompensation(currentSpec, {
        nodeId,
        revisionId: releasedRevision.revisionId,
        revisionDigest: releasedRevision.revisionDigest
      });
      recordUndoSnapshot(currentSpec);
      setSpec(next);
      draftChangeSequence.current += 1;
      setDraftDirty(true);
      message.success(`已绑定补偿工作流「${releasedRevision.workflowName}」`);
    } catch (error) {
      const reason = (error as Error).message || '补偿工作流绑定失败';
      setWorkflowBindingErrors((current) => new Map(current).set(nodeId, reason));
      message.error(reason);
    }
  }

  function changeExtensionInputSchema(
    nodeId: string,
    schema: Parameters<typeof setWorkflowExtensionInputSchema>[2]
  ) {
    const current = currentWorkflowSpec();
    const next = setWorkflowExtensionInputSchema(current, nodeId, schema);
    recordUndoSnapshot(current);
    specRef.current = next;
    setSpec(next);
    draftChangeSequence.current += 1;
    setDraftDirty(true);
    return next.graph.nodes.find(({ id }) => id === nodeId)?.inputs[0]?.schemaRef;
  }

  function selectWorkflowPlugin(nodeId: string, bindingId: string, operation: string) {
    const resource = pluginResources.find((candidate) => candidate.bindingId === bindingId);
    if (!resource) {
      const reason = '所选插件版本已不可用';
      setPluginBindingErrors((current) => new Map(current).set(nodeId, reason));
      message.error(reason);
      return;
    }
    setPluginBindingErrors((current) => {
      const next = new Map(current);
      next.delete(nodeId);
      return next;
    });
    try {
      const currentSpec = currentWorkflowSpec();
      const next = bindWorkflowPluginDependency(currentSpec, {
        nodeId,
        projectId: resource.projectId,
        kind: resource.kind,
        operation,
        operations: resource.operations,
        revisionDigest: resource.revisionDigest,
        plugin: resource.plugin
      });
      recordUndoSnapshot(currentSpec);
      setSpec(next);
      draftChangeSequence.current += 1;
      setDraftDirty(true);
      message.success(`已选择「${resource.name}」的 ${operation} 操作`);
    } catch (error) {
      const reason = (error as Error).message || '插件绑定失败';
      setPluginBindingErrors((current) => new Map(current).set(nodeId, reason));
      message.error(reason);
    }
  }

  function pairStructuredJoin(sourceNodeId: string, joinNodeId: string) {
    try {
      const currentSpec = currentWorkflowSpec();
      const next = bindWorkflowStructuredJoin(currentSpec, {
        sourceNodeId,
        joinNodeId
      });
      recordUndoSnapshot(currentSpec);
      specRef.current = next;
      setSpec(next);
      draftChangeSequence.current += 1;
      setDraftDirty(true);
      message.success('分支来源与汇聚节点已关联');
    } catch (error) {
      message.error((error as Error).message || '节点关联失败');
    }
  }

  function changeParallelBranches(parallelNodeId: string, branches: readonly string[]) {
    try {
      const currentSpec = currentWorkflowSpec();
      const next = updateWorkflowParallelBranches(currentSpec, parallelNodeId, branches);
      recordUndoSnapshot(currentSpec);
      specRef.current = next;
      setSpec(next);
      draftChangeSequence.current += 1;
      setDraftDirty(true);
    } catch (error) {
      message.error((error as Error).message || '分支更新失败');
    }
  }

  function changeDecisionBranches(
    nodeId: string,
    branches: readonly ConditionBranch[],
    defaultPort: string
  ) {
    try {
      const currentSpec = currentWorkflowSpec();
      const next = updateWorkflowDecisionBranches(currentSpec, nodeId, branches, defaultPort);
      recordUndoSnapshot(currentSpec);
      specRef.current = next;
      setSpec(next);
      draftChangeSequence.current += 1;
      setDraftDirty(true);
    } catch (error) {
      message.error((error as Error).message || '判断分支更新失败');
    }
  }

  saveDraftRef.current = saveDraft;
  saveEditorDocumentRef.current = saveEditorDocument;

  async function saveDraft({
    announceSuccess = true,
    force = false
  }: SaveDraftOptions = {}): Promise<SavedDraft> {
    let specToSave = specRef.current ?? activeSpec;
    let employeeTriggerRepaired = false;
    let workflowEndBindingRepaired = false;
    let workflowResourceReferencesRepaired = false;
    if (target.kind === 'agent') {
      const agentSpec = requireAgentSpec(specToSave);
      const triggerReadySpec = ensureEmployeeCallableTrigger(agentSpec);
      employeeTriggerRepaired = triggerReadySpec !== agentSpec;
      specToSave = triggerReadySpec;
    } else {
      const workflowSpec = requireWorkflowSpec(specToSave);
      const endBindingRepaired = ensureEndNodesBindWorkflowOutput(workflowSpec);
      workflowEndBindingRepaired = endBindingRepaired !== workflowSpec;
      specToSave = reconcileWorkflowResourceReferences(endBindingRepaired);
      workflowResourceReferencesRepaired = specToSave !== endBindingRepaired;
    }
    if (
      !force &&
      !draftDirty &&
      !employeeTriggerRepaired &&
      !workflowEndBindingRepaired &&
      !workflowResourceReferencesRepaired &&
      pendingWorkflowChoice === undefined &&
      !avatarChoice.pending
    )
      return activeDraft;
    const savingSequence = draftChangeSequence.current;
    const savingWorkflowChoice = pendingWorkflowChoice;
    const savingAvatarPending = avatarChoice.pending !== undefined;
    try {
      let saved: SavedDraft;
      if (target.kind === 'workflow') {
        saved = await updateWorkflowDraft.mutateAsync({
          workflowId: target.workflowId,
          expectedVersion: activeDraft.version,
          spec: requireWorkflowSpec(specToSave)
        });
      } else {
        saved = await updateAgentDraft.mutateAsync({
          agentId: target.agentId,
          expectedVersion: activeDraft.version,
          spec: requireAgentSpec(specToSave),
          // T1 unified save: pending binding/avatar commit with the draft
          // in one server transaction; absent fields stay untouched there.
          ...(savingWorkflowChoice !== undefined ? { boundWorkflowId: savingWorkflowChoice } : {}),
          ...(savingAvatarPending && avatarChoice.pending?.ref
            ? { avatarRef: avatarChoice.pending.ref }
            : {})
        });
      }
      if (draftChangeSequence.current === savingSequence) {
        const savedSpec = structuredClone(saved.spec);
        pendingCanvasDocumentRef.current = false;
        specRef.current = savedSpec;
        setSpec(savedSpec);
        setDraftDirty(false);
        failedDraftSaveSequence.current = undefined;
      } else {
        throw new DraftChangedDuringSaveError();
      }
      if (target.kind === 'agent' && saved.agent) {
        // Prime the agent cache with the post-save row so clearing the
        // pending choice below never flashes back to the previous avatar.
        queryClient.setQueryData(queryKeys.agentLifecycle.agent(target.agentId), saved.agent);
      }
      if (draftChangeSequence.current === savingSequence) {
        setPendingWorkflowChoice(undefined);
        if (savingAvatarPending) avatarChoice.clear();
      }
      setConflict((current) => (current === 'draft' ? undefined : current));
      if (announceSuccess) message.success('草稿已保存');
      return saved;
    } catch (error) {
      if (error instanceof DraftChangedDuringSaveError) {
        if (announceSuccess) message.warning('保存期间有新的修改，将继续保存最新内容');
      } else if (isConflict(error)) {
        failedDraftSaveSequence.current = savingSequence;
        setConflict('draft');
      } else {
        failedDraftSaveSequence.current = savingSequence;
        message.error((error as Error).message || '草稿保存失败');
      }
      throw error;
    }
  }

  async function saveEditorDocument({
    announceSuccess = true
  }: SaveDraftOptions = {}): Promise<void> {
    if (!editorDirty || updateEditorPending) return;
    const documentToSave = editorRef.current ?? editor;
    const persistedEditor = editorQuery.data;
    if (!documentToSave || !persistedEditor) {
      throw new Error('画布布局尚未加载完成');
    }
    const savingSequence = editorChangeSequence.current;
    try {
      const saved =
        target.kind === 'workflow'
          ? await updateWorkflowEditor.mutateAsync({
              workflowId: target.workflowId,
              expectedVersion: persistedEditor.viewVersion,
              document: documentToSave
            })
          : await updateAgentEditor.mutateAsync({
              agentId: target.agentId,
              expectedVersion: persistedEditor.viewVersion,
              document: documentToSave
            });
      failedEditorSaveSequence.current = undefined;
      setEditorSaveError(undefined);
      setConflict((current) => (current === 'editor' ? undefined : current));
      if (editorChangeSequence.current !== savingSequence) {
        if (announceSuccess) {
          message.warning('保存期间画布又有修改，将继续保存最新布局');
        }
        return;
      }
      const savedDocument = structuredClone(saved.document);
      editorRef.current = savedDocument;
      setEditor(savedDocument);
      setEditorDirty(false);
      if (announceSuccess) message.success('画布修改已保存');
    } catch (error) {
      failedEditorSaveSequence.current = savingSequence;
      if (isConflict(error)) {
        setEditorSaveError(undefined);
        setConflict((current) => (current === 'draft' ? current : 'editor'));
      } else {
        const reason = (error as Error).message || '画布布局保存失败';
        setEditorSaveError(reason);
        message.error(reason);
      }
      throw error;
    }
  }

  async function saveWorkbench() {
    if (updateDraftPending || updateEditorPending) return;
    const saveDraftNow = draftDirty;
    const saveEditorNow = editorDirty;
    if (!saveDraftNow && !saveEditorNow) return;
    if (saveDraftNow) {
      await saveDraft({ announceSuccess: !saveEditorNow });
    }
    if (saveEditorNow) {
      await saveEditorDocument();
    }
  }

  function firstDesignIssue() {
    const currentSpec = specRef.current ?? activeSpec;
    if (currentSpec.kind === 'Agent') {
      const issue = validateAgentSpecDraft(currentSpec).issues.find(
        ({ severity }) => severity === 'error'
      );
      return issue ? { domain: 'agent' as const, issue } : undefined;
    }
    const issue = validateWorkflowSpecDraft(currentSpec).issues.find(
      ({ severity }) => severity === 'error'
    );
    return issue ? { domain: 'workflow' as const, issue } : undefined;
  }

  function revealWorkflowIssue(issue: WorkflowValidationIssue) {
    const currentSpec = currentWorkflowSpec();
    const nodeId = workflowIssueTargetNodeId(currentSpec, issue);
    if (nodeId) revealCanvasNode(nodeId, 'issue');
    return nodeId;
  }

  function blockRuntimeActionForDesignIssue(actionLabel: string) {
    const designIssue = firstDesignIssue();
    if (!designIssue) return undefined;
    const presentation =
      designIssue.domain === 'agent'
        ? presentAgentIssue(designIssue.issue)
        : presentWorkflowIssue(
            designIssue.issue,
            currentWorkflowSpec().graph.nodes.find(
              ({ id }) => id === workflowIssueTargetNodeId(currentWorkflowSpec(), designIssue.issue)
            )?.kind
          );
    if (designIssue.domain === 'workflow' && !revealWorkflowIssue(designIssue.issue)) {
      setValidationModalOpen(true);
    }
    message.error(`${actionLabel}：${presentation.title}。${presentation.guidance}`);
    return { issue: designIssue.issue, presentation };
  }

  function activateWorkflowIssue(issue: WorkflowValidationIssue) {
    if (isRemovableWorkflowEdgeIssue(issue)) {
      const currentSpec = currentWorkflowSpec();
      if (!currentSpec.graph.controlEdges[issue.edgeIndex]) {
        message.info('这条连线已经不存在。');
        return;
      }
      const changed = applySemanticCommands([
        { type: 'delete-edges', edgeIndexes: [issue.edgeIndex] }
      ]);
      if (changed) message.success('已移除无效连线，可使用撤销恢复');
      return;
    }
    if (revealWorkflowIssue(issue)) setValidationModalOpen(false);
  }

  function requestRuntimeAction(action: RuntimeAction) {
    if (action === 'debug') {
      setDebugOpen(true);
      if (target.kind === 'workflow') {
        const next = new URLSearchParams(searchParams);
        next.set('view', 'debug');
        setSearchParams(next, { replace: true, state: location.state });
      }
      return;
    }
    if (action === 'release') {
      if (target.kind === 'workflow') {
        void publishWorkflowStudio();
        return;
      }
      void publishStudio();
      return;
    }
  }
  requestRuntimeActionRef.current = requestRuntimeAction;

  function publishReadinessBlockers(purpose: 'publish' | 'debug' | 'version' = 'publish') {
    const currentSpec = ensureEmployeeCallableTrigger(currentAgentSpec());
    return collectPublishBlockers({
      spec: currentSpec,
      models: modelsQuery.data ?? [],
      purpose
    });
  }

  async function publishStudio() {
    if (target.kind !== 'agent') throw new Error('工作流不能进入智能体发布链路。');
    if (blockRuntimeActionForDesignIssue('暂时不能发布')) return;
    const blockers = publishReadinessBlockers('publish');
    if (blockers.length > 0) {
      message.error(blockers[0]?.message ?? '发布前校验未通过');
      return;
    }
    setReleaseOpen(true);
  }

  async function publishWorkflowStudio() {
    if (target.kind !== 'workflow') throw new Error('当前页面不是工作流工作区。');
    if (blockRuntimeActionForDesignIssue('暂时不能发布')) return;
    try {
      await saveDraft({ announceSuccess: false });
      setReleaseOpen(true);
    } catch (error) {
      message.error((error as Error).message || '保存工作流失败，暂时不能发布');
    }
  }

  /**
   * Debug-snapshot plugin selections: the same live-catalog picker output
   * publish uses, rebuilt at snapshot time so a stale catalog never seals a
   * superseded provider. Publish-only drafts without plugin bindings skip it.
   */
  async function resolveDebugPluginSelections(): Promise<PluginProviderSelection[]> {
    const current = requireAgentSpec(activeSpec);
    if (!current.pluginBindings.length) return [];
    const [pluginResult, skillResult, mcpTools] = await Promise.all([
      pluginsQuery.refetch(),
      skillsQuery.refetch(),
      current.pluginBindings.some((binding) => binding.id.startsWith('mcp-'))
        ? agentLifecycleApi.listMcpTools()
        : Promise.resolve([])
    ]);
    if (pluginResult.error || skillResult.error)
      throw new AgentPublishFlowError(
        'plugin_catalog_unavailable',
        '插件配置暂时无法校验，请稍后重试。'
      );
    return buildPublishPluginProviderSelections(current, {
      plugins: [...(pluginResult.data ?? []), ...mcpTools],
      skills: skillResult.data ?? []
    });
  }

  /** T7: the shared admission-pipeline client; the terminal differs per flow. */
  const publishFlowClient: AgentPublishFlowClient = {
    listRevisions: agentLifecycleApi.listRevisions,
    startConstruction: (agentId, body) => startConstruction.mutateAsync({ agentId, body }),
    getConstruction: agentLifecycleApi.getConstruction,
    resolveCandidatePlugins: agentLifecycleApi.resolveCandidatePlugins,
    startValidation: agentLifecycleApi.startValidation,
    requestAdmission: agentLifecycleApi.requestAdmission,
    createRelease: agentLifecycleApi.createRelease,
    activatePersonalUse: agentLifecycleApi.activatePersonalUse
  };

  async function refreshAgentReleases(id: string) {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.agentLifecycle.releases(id) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.agentLifecycle.agents }),
      queryClient.invalidateQueries({ queryKey: queryKeys.agentLifecycle.agent(id) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.agentCenter.tenantAll })
    ]);
  }

  async function publishCurrentAgent(input: {
    releaseNotes: string;
    i18n?: import('@keeco/contracts').AssetI18n | undefined;
    onProgress: (progress: AgentPublishProgress) => void;
  }) {
    if (target.kind !== 'agent') throw new Error('工作流不能进入智能体发布链路。');
    input.onProgress({ stage: 'saving', title: interfaceCopy('正在保存当前配置') });
    const draft = await saveDraft({ announceSuccess: false });
    const savedAgentSpec = requireAgentSpec(draft.spec);
    let pluginProviderSelections: PluginProviderSelection[] = [];
    if (savedAgentSpec.pluginBindings.length > 0) {
      input.onProgress({ stage: 'preparing', title: interfaceCopy('正在准备当前配置') });
      const [pluginResult, skillResult, mcpTools] = await Promise.all([
        pluginsQuery.refetch(),
        skillsQuery.refetch(),
        savedAgentSpec.pluginBindings.some((binding) => binding.id.startsWith('mcp-'))
          ? agentLifecycleApi.listMcpTools()
          : Promise.resolve([])
      ]);
      if (pluginResult.error || skillResult.error) {
        throw new AgentPublishFlowError(
          'plugin_catalog_unavailable',
          '插件配置暂时无法校验，请稍后重试。'
        );
      }
      pluginProviderSelections = buildPublishPluginProviderSelections(savedAgentSpec, {
        plugins: [...(pluginResult.data ?? []), ...mcpTools],
        skills: skillResult.data ?? []
      });
    }
    const result = await executeAgentPublishFlow({
      client: publishFlowClient,
      agentId: target.agentId,
      draftVersion: draft.version,
      digest: draft.digest,
      releaseNotes: input.releaseNotes,
      i18n: input.i18n,
      ...(consoleAuthoring && tenantId ? { publicationTarget: 'enterprise' } : {}),
      pluginProviderSelections,
      onProgress: input.onProgress
    });
    await refreshAgentReleases(target.agentId);
    return result;
  }

  /**
   * T7 用于会话 / 更新使用配置: the caller's OWN formal configuration from the
   * current draft — private (audience 'personal') release + installation pin.
   * Never creates a store listing; new submissions use the new configuration,
   * in-flight runs keep their sealed bindings.
   */
  async function useCurrentAgentForSession() {
    const interfaceLanguage = useInterfaceLanguage();
    void interfaceLanguage;
    if (target.kind !== 'agent') throw new Error('工作流不能用于会话。');
    const draft = await saveDraft({ announceSuccess: false });
    const savedAgentSpec = requireAgentSpec(draft.spec);
    let pluginProviderSelections: PluginProviderSelection[] = [];
    if (savedAgentSpec.pluginBindings.length > 0) {
      const [pluginResult, skillResult, mcpTools] = await Promise.all([
        pluginsQuery.refetch(),
        skillsQuery.refetch(),
        savedAgentSpec.pluginBindings.some((binding) => binding.id.startsWith('mcp-'))
          ? agentLifecycleApi.listMcpTools()
          : Promise.resolve([])
      ]);
      if (pluginResult.error || skillResult.error) {
        throw new AgentPublishFlowError(
          'plugin_catalog_unavailable',
          '插件配置暂时无法校验，请稍后重试。'
        );
      }
      pluginProviderSelections = buildPublishPluginProviderSelections(savedAgentSpec, {
        plugins: [...(pluginResult.data ?? []), ...mcpTools],
        skills: skillResult.data ?? []
      });
    }
    await executeAgentPersonalUseFlow({
      client: publishFlowClient,
      agentId: target.agentId,
      draftVersion: draft.version,
      digest: draft.digest,
      pluginProviderSelections
    });
    setReleaseOpen(false);
    navigate('/session', {
      state: { mentionAgent: { id: target.agentId, name: displayName } }
    });
  }

  async function prepareWorkflowProductionCandidate() {
    if (target.kind !== 'workflow') throw new Error('当前页面不是工作流工作区。');
    const draft = await saveDraft({ announceSuccess: false });
    const savedSpec = requireWorkflowSpec(draft.spec);
    const sequence = draftChangeSequence.current;
    const candidate = await workflowApi.createProductionCandidate(target.workflowId);
    if (candidate.snapshot.behaviorDigest !== draft.digest)
      throw new Error('工作流已变化，请保存最新内容后重新发布。');
    if (savedSpec.pluginBindings.length) {
      const [pluginResult, skillResult, mcpResult] = await Promise.all([
        pluginCatalog.refetch(),
        skillCatalog.refetch(),
        mcpToolsQuery.refetch()
      ]);
      if (
        pluginResult.error ||
        skillResult.error ||
        (mcpResult.error &&
          savedSpec.pluginBindings.some(
            (binding) =>
              !binding.id.startsWith('skill-') &&
              !pluginResult.data?.some((plugin) => plugin.pluginKey === binding.pluginDependencyId)
          ))
      )
        throw new Error('插件配置暂时无法校验，请稍后重试。');
      const selections = buildPublishPluginProviderSelections(savedSpec, {
        plugins: [...(pluginResult.data ?? []), ...(mcpResult.error ? [] : (mcpResult.data ?? []))],
        skills: skillResult.data ?? []
      });
      await workflowApi.resolveCandidatePlugins(
        target.workflowId,
        candidate.candidate.id,
        selections
      );
    }
    if (draftChangeSequence.current !== sequence)
      throw new Error('准备发布期间有新的修改，请保存后重新发布。');
    return candidate;
  }

  async function prepareWorkflowDebug() {
    if (target.kind !== 'workflow') {
      throw new Error('当前页面不是工作流工作区。');
    }
    const current = currentWorkflowSpec();
    const runtimeReady = ensureWorkflowRuntimeSchemas(current);
    const repaired = ensureEndNodesBindWorkflowOutput(runtimeReady);
    const debugIssue = validateWorkflowSpecDraft(repaired).issues.find(
      ({ severity }) => severity === 'error'
    );
    if (debugIssue) {
      const presentation = presentWorkflowIssue(
        debugIssue,
        repaired.graph.nodes.find(({ id }) => id === debugIssue.nodeId)?.kind
      );
      throw new Error(`${presentation.title}。${presentation.guidance}`);
    }
    if (repaired !== current) {
      specRef.current = repaired;
      setSpec(repaired);
      draftChangeSequence.current += 1;
      setDraftDirty(true);
    }
    const saved = await saveDraft({ announceSuccess: false, force: repaired !== current });
    const snapshot = await createWorkflowDebugSnapshot.mutateAsync(target.workflowId);
    if (snapshot.behaviorDigest !== saved.digest) throw new Error('草稿已变化，请重新调试。');
    const debugSnapshot = { ...snapshot, draftVersion: saved.version };
    if (!repaired.pluginBindings.length) return debugSnapshot;
    const [pluginResult, skillResult, mcpResult] = await Promise.all([
      pluginCatalog.refetch(),
      skillCatalog.refetch(),
      mcpToolsQuery.refetch()
    ]);
    if (
      pluginResult.error ||
      skillResult.error ||
      (mcpResult.error &&
        repaired.pluginBindings.some(
          (binding) =>
            !binding.id.startsWith('skill-') &&
            !pluginResult.data?.some((plugin) => plugin.pluginKey === binding.pluginDependencyId)
        ))
    )
      throw new Error('插件配置暂时无法校验，请稍后重试。');
    const selections = buildPublishPluginProviderSelections(repaired, {
      plugins: [...(pluginResult.data ?? []), ...(mcpResult.error ? [] : (mcpResult.data ?? []))],
      skills: skillResult.data ?? []
    });
    const { candidate, snapshot: candidateSnapshot } = await workflowApi.createProductionCandidate(
      target.workflowId
    );
    if (candidateSnapshot.behaviorDigest !== snapshot.behaviorDigest)
      throw new Error('调试配置已变化，请重新运行。');
    await workflowApi.resolveCandidatePlugins(target.workflowId, candidate.id, selections);
    return { ...debugSnapshot, candidateId: candidate.id };
  }

  async function reloadConflict() {
    if (conflictReloading) return;
    const localRecovery = createWorkbenchHistorySnapshot(
      specRef.current ?? activeSpec,
      editorRef.current
    );
    setConflictReloading(true);
    try {
      const [freshDraftResult, freshEditorResult] = await Promise.all([
        draftQuery.refetch(),
        editorQuery.refetch()
      ]);
      const freshDraft = freshDraftResult.data;
      const freshEditor = freshEditorResult.data;
      if (!freshDraft || !freshEditor) {
        throw new Error('最新版本尚未加载完成');
      }
      const freshSpec = structuredClone(freshDraft.spec);
      const freshDocument = structuredClone(freshEditor.document);
      pendingCanvasDocumentRef.current = false;
      failedDraftSaveSequence.current = undefined;
      failedEditorSaveSequence.current = undefined;
      specRef.current = freshSpec;
      editorRef.current = freshDocument;
      draftChangeSequence.current += 1;
      editorChangeSequence.current += 1;
      setSpec(freshSpec);
      setEditor(freshDocument);
      setDraftDirty(false);
      setEditorDirty(false);
      setEditorSaveError(undefined);
      setUndoStack([]);
      setRedoStack([]);
      setConflictRecovery(localRecovery);
      setConflict(undefined);
      message.info('已加载最新版本，本地修改已保留');
    } catch (error) {
      message.error((error as Error).message || '加载最新版本失败');
    } finally {
      setConflictReloading(false);
    }
  }

  function restoreConflictRecovery() {
    if (!conflictRecovery) return;
    modal.confirm({
      title: interfaceCopy('恢复本地修改？'),
      content: '恢复后会把本地节点、连线和布局重新标记为待保存，并更新当前远端版本。',
      okText: interfaceCopy('恢复本地修改'),
      cancelText: interfaceCopy('取消'),
      onOk: () => {
        recordUndoSnapshot(activeSpec);
        restoreHistorySnapshot(conflictRecovery);
        setConflictRecovery(undefined);
        message.success('本地修改已恢复，请检查后保存');
      }
    });
  }

  function undo() {
    const previous = undoStack.at(-1);
    if (!previous) return;
    const currentSnapshot = createWorkbenchHistorySnapshot(activeSpec, editorRef.current);
    setRedoStack((current) => [...current.slice(-49), currentSnapshot]);
    setUndoStack((current) => current.slice(0, -1));
    restoreHistorySnapshot(previous);
  }

  function redo() {
    const next = redoStack.at(-1);
    if (!next) return;
    const currentSnapshot = createWorkbenchHistorySnapshot(activeSpec, editorRef.current);
    setUndoStack((current) => [...current.slice(-49), currentSnapshot]);
    setRedoStack((current) => current.slice(0, -1));
    restoreHistorySnapshot(next);
  }

  function leaveSubcanvas() {
    setSubcanvasRootId(undefined);
    setSubcanvasPinnedNodeIds(new Set());
  }

  function revealCanvasNode(nodeId: string, source: 'finder' | 'issue' | 'runtime') {
    if (mobile) setInspectorOpen(false);
    if (visibleSubcanvasNodeIds && !visibleSubcanvasNodeIds.has(nodeId)) {
      leaveSubcanvas();
    }
    setSelectedNodeId(nodeId);
    revealNodeSequence.current += 1;
    setRevealRequest({
      nodeId,
      requestKey: `${source}:${revealNodeSequence.current}`
    });
    if (source === 'finder') setNodeFinderOpen(false);
  }

  function closeDraft() {
    setDraftOpen(false);
    setDraftInstruction('');
    setDraftProposal(undefined);
    setDraftError(undefined);
  }

  async function handleDraftConfirm() {
    if (draftProposal) {
      if (applySemanticCommands(draftProposal.commands)) closeDraft();
      return;
    }
    if (!draftInstruction.trim()) {
      message.warning('请描述希望修改的草稿内容');
      return;
    }
    if (!draftModelId) {
      setDraftError('请先选择一个当前租户已授权的模型。');
      return;
    }
    setDraftGenerating(true);
    setDraftError(undefined);
    try {
      if (target.kind !== 'workflow') {
        throw new Error('草稿建议只编辑工作流草稿。');
      }
      const proposal = await requestWorkflowDraftProposal({
        spec: requireWorkflowSpec(activeSpec),
        instruction: draftInstruction,
        model: draftModelId
      });
      setDraftProposal(proposal);
    } catch (error) {
      setDraftError((error as Error).message || '生成草稿建议失败。');
    } finally {
      setDraftGenerating(false);
    }
  }

  const selectedNode = activeSpec.graph.nodes.find(({ id }) => id === selectedNodeId);
  const subcanvasRootLabel = subcanvasRootId
    ? (nodeDisplayLabels.get(subcanvasRootId) ?? '子流程')
    : undefined;
  const catalogInsertionContext = workflowCatalogInsertionContext({
    nodes: activeSpec.graph.nodes,
    controlEdges: activeSpec.graph.controlEdges,
    selectedNodeId,
    visibleNodeIds: visibleSubcanvasNodeIds
  });
  const displayName =
    (target.kind === 'workflow' ? localizedAsset(activeResource, i18n.language).name : '') ||
    localizedAsset(activeSpec.metadata, i18n.language || 'zh-CN').name ||
    localizedAsset(activeResource, i18n.language).name;
  const nodeCatalog = (
    <NodeCatalog
      enterpriseWorkflowName={desktopConsole ? displayName : undefined}
      insertionContext={catalogInsertionContext}
      securityMaterial={securityMaterial}
      onAdd={(kind) => addNode(kind, catalogInsertionContext.intent)}
      onClose={mobile ? undefined : closeCatalog}
    />
  );
  const canOpenSelectedSubcanvas = Boolean(
    selectedNode && supportsSubcanvas(selectedNode) && selectedNode.id !== subcanvasRootId
  );

  async function commitWorkflowName(rawName: string) {
    const nextName = rawName.trim();
    const currentName = localizedAsset(activeResource, i18n.language).name;
    if (!nextName) {
      setWorkflowNameDraft(undefined);
      message.warning('工作流名称不能为空');
      return;
    }
    if (nextName === currentName) {
      setWorkflowNameDraft(undefined);
      return;
    }
    try {
      const updated = await renameWorkflow.mutateAsync({
        workflowId: activeResource.id,
        expectedVersion: activeResource.version,
        name: nextName
      });
      setWorkflowNameDraft({
        resourceId: updated.id,
        version: activeResource.version,
        name: localizedAsset(updated, i18n.language).name
      });
      message.success('工作流名称已保存');
    } catch (error) {
      message.error((error as Error).message || '工作流名称保存失败');
    }
  }

  function commitWorkflowDescription(description: string, beginEdit: boolean) {
    const current = currentWorkflowSpec();
    if (beginEdit) recordUndoSnapshot(current);
    const next = {
      ...current,
      metadata: { ...current.metadata, ...assetLocalization(current.metadata), description }
    };
    specRef.current = next;
    setSpec(next);
    draftChangeSequence.current += 1;
    setDraftDirty(true);
  }

  function closeWorkflowDebug() {
    setDebugOpen(false);
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.delete('view');
        return next;
      },
      { replace: true, state: location.state }
    );
  }

  function locateWorkflowDebugNode(nodeId: string) {
    setDebugOpen(false);
    revealCanvasNode(nodeId, 'runtime');
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.delete('view');
        next.set('node', nodeId);
        return next;
      },
      { replace: true, state: location.state }
    );
  }

  const saveState = conflict
    ? { label: interfaceCopy('保存冲突'), color: 'error' as const }
    : updateDraftPending || updateEditorPending
      ? { label: interfaceCopy('保存中'), color: 'processing' as const }
      : editorSaveError
        ? { label: interfaceCopy('布局保存失败'), color: 'error' as const }
        : draftDirty
          ? { label: interfaceCopy('未保存'), color: 'warning' as const }
          : editorDirty
            ? { label: interfaceCopy('正在保存布局'), color: 'processing' as const }
            : { label: interfaceCopy('已保存'), color: 'success' as const };
  function openConversationSurface() {
    if (target.kind !== 'agent') {
      throw new Error('工作流没有会话式智能体配置界面。');
    }
    if (!isConversationalTemplateGraph(requireAgentSpec(activeSpec))) {
      message.warning('当前图已进入自定义编排，无法返回会话式配置');
      return;
    }
    setAuthoringSurface('conversation');
    const next = new URLSearchParams(searchParams);
    next.delete('surface');
    setSearchParams(next, { replace: true, state: location.state });
  }

  function applySpecUpdate(next: AgentSpec) {
    recordUndoSnapshot(requireAgentSpec(activeSpec));
    specRef.current = next;
    setSpec(next);
    draftChangeSequence.current += 1;
    setDraftDirty(true);
  }

  async function selectConversationalModel(modelCatalogId?: string) {
    if (!modelCatalogId?.trim()) {
      const current = currentAgentSpec();
      applySpecUpdate(
        applyConversationalModelPin(current, {
          modelCatalogId: STUDIO_PENDING_MODEL_CATALOG_ID,
          modelId: STUDIO_PENDING_MODEL_ID,
          revisionDigest: STUDIO_PENDING_MODEL_REVISION_DIGEST
        })
      );
      return;
    }
    try {
      const { model, pin } = await resolveConversationalModelPin(
        modelsQuery.data ?? [],
        modelCatalogId
      );
      const current = currentAgentSpec();
      applySpecUpdate(applyConversationalModelPin(current, pin));
      message.success(`已选择模型「${model.displayName || model.modelId}」`);
    } catch (error) {
      message.error((error as Error).message || '模型选择失败');
      throw error;
    }
  }

  const canvasSecondaryActions: WorkbenchCanvasMenuAction[] = [
    {
      key: 'layout',
      label: interfaceCopy('自动整理节点'),
      icon: <LayoutGrid size={15} />,
      onClick: arrangeWorkflow
    },
    ...(subcanvasRootId
      ? [
          {
            key: 'main-canvas',
            label: interfaceCopy('返回主画布'),
            icon: <ArrowLeft size={15} />,
            onClick: leaveSubcanvas
          }
        ]
      : canOpenSelectedSubcanvas
        ? [
            {
              key: 'subcanvas',
              label: interfaceCopy('进入所选子画布'),
              icon: <Focus size={15} />,
              onClick: () => {
                setSubcanvasRootId(selectedNode!.id);
                setSubcanvasPinnedNodeIds(new Set());
              }
            }
          ]
        : []),
    ...(conversationalCompatible
      ? [
          {
            key: 'conversation',
            label: interfaceCopy('返回会话式配置'),
            icon: <ArrowLeft size={15} />,
            onClick: openConversationSurface
          }
        ]
      : [])
  ];

  const catalogPanel = (
    <DialogSurface
      ref={catalogPanelRef}
      id={catalogId}
      className={desktopConsole ? 'workflow-enterprise-catalog' : 'workflow-canvas-catalog-panel'}
      aria-modal={false}
      aria-label={interfaceCopy('节点组件')}
    >
      {nodeCatalog}
    </DialogSurface>
  );
  const settingsPanel = target.kind === 'workflow' && (
    <WorkflowSettingsPanel
      spec={requireWorkflowSpec(activeSpec)}
      name={
        workflowNameDraft?.resourceId === activeResource.id &&
        workflowNameDraft.version === activeResource.version
          ? workflowNameDraft.name
          : displayName
      }
      nameDisabled={renameWorkflow.isPending}
      onNameChange={(value) =>
        setWorkflowNameDraft({
          resourceId: activeResource.id,
          version: activeResource.version,
          name: value
        })
      }
      onNameCommit={(value) => void commitWorkflowName(value)}
      onNameCancel={() => setWorkflowNameDraft(undefined)}
      onDescriptionChange={commitWorkflowDescription}
      onEditInterface={() => {
        setSettingsOpen(false);
        const current = requireWorkflowSpec(activeSpec);
        const entry =
          current.graph.entryNodeId ??
          current.graph.nodes.find((node) => node.kind === 'Start')?.id;
        if (entry) revealCanvasNode(entry, 'finder');
      }}
      localization={
        <AssetLocalizationEditor
          triggerLabel={interfaceCopy('标签与多语言')}
          value={activeSpec.metadata}
          onApply={(fields) => {
            const current = requireWorkflowSpec(activeSpec);
            recordUndoSnapshot(current);
            const next = {
              ...current,
              metadata: { ...current.metadata, ...fields }
            };
            specRef.current = next;
            setSpec(next);
            draftChangeSequence.current += 1;
            setDraftDirty(true);
          }}
        />
      }
    />
  );
  return (
    <ProPageContainer
      surface={surface === 'admin' ? 'admin' : 'app'}
      className={
        activeAuthoringSurface === 'conversation'
          ? 'agent-workbench-page agent-studio-page'
          : 'agent-workbench-page agent-workbench-page--canvas'
      }
      workspace
    >
      {leaveGuard}
      {surface === 'admin' && target.kind === 'agent' && location.state?.draftReview ? (
        <AgentDraftReview
          target={location.state.draftReview as DraftReview}
          tenantId={tenantId}
          agentId={target.agentId}
          version={activeDraft.version}
          prompt={requireAgentSpec(activeSpec).instructions.system}
          onClose={() =>
            navigate(location.pathname + location.search, { replace: true, state: null })
          }
          onSaved={async () => {
            await Promise.all([agentDraftQuery.refetch(), agentQuery.refetch()]);
            message.success(interfaceCopy('草稿已保存'));
          }}
        />
      ) : null}
      {target.kind === 'agent' ? (
        <ConversationalStudioLayout
          previewPlacement={consoleAuthoring ? 'page' : 'split'}
          previewOpen={debugPageOpen}
          previewDrawerOpen={previewDrawerOpen}
          onPreviewDrawerClose={() => setPreviewDrawerOpen(false)}
          conflict={
            conflict ? (
              <Alert
                className="agent-workbench-conflict"
                type="warning"
                showIcon
                title={
                  conflict === 'draft'
                    ? interfaceCopy('草稿已被其他编辑者更新')
                    : interfaceCopy('画布布局已被其他编辑者更新')
                }
                description={interfaceCopy(
                  '为避免覆盖他人修改，当前保存已暂停。加载最新版本前会保留一份本地恢复点。'
                )}
                action={
                  <Button
                    variant="outlined"
                    loading={conflictReloading}
                    onClick={() => void reloadConflict()}
                  >
                    {interfaceCopy('加载最新版本')}
                  </Button>
                }
              />
            ) : conflictRecovery ? (
              <Alert
                className="agent-workbench-conflict"
                type="info"
                showIcon
                title={interfaceCopy('已保留本地修改')}
                description={interfaceCopy(
                  '当前页面已载入最新版本。你可以先检查远端内容，再恢复本地配置。'
                )}
                action={
                  <Space size={4}>
                    <Button variant="outlined" onClick={restoreConflictRecovery}>
                      {interfaceCopy('恢复本地修改')}
                    </Button>
                    <Button type="text" onClick={() => setConflictRecovery(undefined)}>
                      {interfaceCopy('丢弃本地副本')}
                    </Button>
                  </Space>
                }
              />
            ) : null
          }
          config={
            <ConversationalConfigPanel
              presentation={consoleAuthoring ? 'console' : 'studio'}
              statusLine={
                consoleAuthoring
                  ? agentEditingStatus({
                      sourceKind: agentQuery.data?.sourceKind,
                      draftVersion: activeDraft.version,
                      dirty: draftDirty || identityDirty,
                      releases: releasesQuery.data,
                      releasesFailed: releasesQuery.isError
                    })
                  : undefined
              }
              onBack={() =>
                // Back to an origin replaces this editor in history, as the shared back control does.
                navigation.agentBack
                  ? navigate(navigation.agentBack.href, { replace: true })
                  : navigate(navigation.agentLibraryHref)
              }
              backLabel={navigation.agentBack?.label}
              debugActive={debugPageOpen}
              onToggleDebug={() => setDebugPageOpen((open) => !open)}
              optimize={
                consoleAuthoring ? (
                  <AgentDraftConversation
                    agentId={target.agentId}
                    agentName={localizedAsset(activeResource, i18n.language).name || '智能体'}
                    version={activeDraft.version}
                    prompt={requireAgentSpec(activeSpec).instructions.system}
                    evidence={[]}
                    dirty={draftDirty || identityDirty}
                  />
                ) : null
              }
              sideCard={
                consoleAuthoring
                  ? (openVersions) => (
                      <AgentConsoleSideCard
                        releases={releasesQuery.data}
                        releasesFailed={releasesQuery.isError}
                        grantsPending={grantsQuery.isLoading}
                        grantsFailed={grantsQuery.isError}
                        grant={findAgentGrant(target.agentId, grantsQuery.data)}
                        onShowVersions={openVersions}
                        modelRequestsHref={navigation.modelRequestsHref?.(target.agentId)}
                      />
                    )
                  : undefined
              }
              releasePanel={
                consoleAuthoring ? (
                  <AgentConsoleReleasePanel
                    dirty={draftDirty || identityDirty}
                    releases={releasesQuery.data}
                    releasesFailed={releasesQuery.isError}
                    onRetry={() => void releasesQuery.refetch()}
                    onRevoke={async (releaseId, reasonCode) => {
                      await agentLifecycleApi.revokeRelease(target.agentId, releaseId, {
                        reasonCode,
                        idempotencyKey: createClientIdempotencyKey('agent-release-revoke')
                      });
                      await refreshAgentReleases(target.agentId);
                    }}
                    grantsPending={grantsQuery.isLoading}
                    grantsFailed={grantsQuery.isError}
                    grant={findAgentGrant(target.agentId, grantsQuery.data)}
                    grantHref={navigation.grantHref?.(target.agentId)}
                  />
                ) : null
              }
              spec={requireAgentSpec(activeSpec)}
              agentName={localizedAsset(activeResource, i18n.language).name}
              syncKey={`${activeDraft.id}:${activeDraft.version}`}
              fixedModelCatalogIds={fixedModelCatalogIds}
              tenantId={tenantId}
              currentAgentId={target.agentId}
              boundWorkflowId={agentQuery.data?.boundWorkflowId}
              draftWorkflowId={effectiveBoundWorkflowId}
              onDraftWorkflowChange={(workflowId) => setPendingWorkflowChoice(workflowId ?? null)}
              studioStorageKey={target.agentId}
              models={modelsQuery.data ?? []}
              modelsLoading={modelsQuery.isLoading}
              modelsFailed={modelsQuery.isError}
              plugins={pluginCatalog.data ?? []}
              skills={skillCatalog.data ?? []}
              pluginsLoading={pluginCatalog.isLoading}
              skillsLoading={skillCatalog.isLoading}
              avatarUrl={avatarUrl ?? ''}
              dirty={draftDirty || identityDirty}
              disabled={updateDraftPending}
              saveLoading={updateDraftPending}
              saveDisabled={!draftDirty && !identityDirty}
              headerExtra={
                compact ? (
                  <Button variant="outlined" onClick={() => setPreviewDrawerOpen(true)}>
                    {interfaceCopy('调试')}
                  </Button>
                ) : null
              }
              onPluginCatalogRequest={(kind) => {
                if (kind === 'plugin') {
                  setPluginCatalogRequested(true);
                } else {
                  setSkillCatalogRequested(true);
                }
              }}
              onAvatarChange={avatarChoice.apply}
              onAvatarUpload={uploadAvatarToAttachmentPlane}
              workflowEditorHref={navigation.workflowEditorHref}
              onChange={applySpecUpdate}
              onModelChange={selectConversationalModel}
              onSave={() => void saveDraft().catch(() => undefined)}
              onPublish={() => void publishStudio()}
            />
          }
          preview={
            <AgentDebugSession
              showEvidence={consoleAuthoring && debugPageOpen}
              modelRequestsHref={navigation.modelRequestsHref?.(target.agentId)}
              allowDraftConversation={surface === 'admin'}
              dirty={draftDirty || identityDirty}
              draftVersion={activeDraft.version}
              fixedModelCatalogIds={fixedModelCatalogIds}
              inputState={debugInputState}
              modelListLoading={modelsQuery.isFetching}
              modelListFailed={modelsQuery.isError}
              onReloadModels={() => void modelsQuery.refetch()}
              onClose={
                consoleAuthoring
                  ? debugPageOpen
                    ? () => setDebugPageOpen(false)
                    : undefined
                  : compact
                    ? () => setPreviewDrawerOpen(false)
                    : undefined
              }
              agentId={target.agentId}
              tenantId={tenantId}
              boundWorkflowId={effectiveBoundWorkflowId}
              spec={requireAgentSpec(activeSpec)}
              avatarUrl={avatarUrl}
              models={modelsQuery.data ?? []}
              onModelChange={selectConversationalModel}
              resolvePluginSelections={resolveDebugPluginSelections}
            />
          }
        />
      ) : (
        <>
          <main className="agent-workbench-layout agent-workbench-layout--design-canvas workflow-console-editor">
            <WorkbenchCanvasShortcuts
              saveDisabled={
                (!draftDirty && !editorDirty) || updateDraftPending || updateEditorPending
              }
              onSave={() => void saveWorkbench().catch(() => undefined)}
              onDebug={() => requestRuntimeAction('debug')}
            />
            {debugOpen && debugSurfaceActivated ? (
              <Suspense
                fallback={
                  <section aria-label={interfaceCopy('工作流调试')}>
                    <DeferredPanelFallback label={interfaceCopy('工作流调试')} />
                  </section>
                }
              >
                <LazyDebugDrawer
                  presentation="page"
                  open
                  workflowName={displayName}
                  workflowId={target.workflowId}
                  resumeExecutionId={searchParams.get('execution') || undefined}
                  onExecutionChange={(executionId) => {
                    setSearchParams(
                      (previous) => {
                        const next = new URLSearchParams(previous);
                        if (executionId) next.set('execution', executionId);
                        else next.delete('execution');
                        return next;
                      },
                      { replace: true, state: location.state }
                    );
                  }}
                  authoringRevision={draftChangeSequence.current}
                  nodes={requireWorkflowSpec(activeSpec).graph.nodes}
                  entryNodeId={requireWorkflowSpec(activeSpec).graph.entryNodeId}
                  schemas={requireWorkflowSpec(activeSpec).graph.schemas}
                  pending={createWorkflowDebugSnapshot.isPending || updateDraftPending}
                  onClose={closeWorkflowDebug}
                  onBack={() => navigate(navigation.workflowLibraryHref)}
                  onLocateNode={locateWorkflowDebugNode}
                  onOptimize={(summary) => {
                    setDraftInstruction(summary);
                    setDraftProposal(undefined);
                    setDraftError(undefined);
                    setDraftOpen(true);
                  }}
                  onCreateSnapshot={prepareWorkflowDebug}
                  onRuntimeSnapshotChange={acceptDebugRuntimeSnapshot}
                />
              </Suspense>
            ) : (
              <>
                <PageHeader
                  className="workflow-editor-header"
                  mobileTitle="content"
                  leading={
                    <>
                      <IconButton
                        label={interfaceCopy('返回列表')}
                        icon={<ArrowLeft size={17} aria-hidden />}
                        onClick={() => navigate(navigation.workflowLibraryHref)}
                      />
                      <span className="workflow-editor-mark" aria-hidden>
                        <WorkflowIcon size={22} />
                      </span>
                    </>
                  }
                  title={<span title={displayName}>{displayName}</span>}
                  meta={
                    <span className="workflow-editor-meta" aria-label={interfaceCopy('工作流信息')}>
                      {presentWorkflowCanvasMeta({
                        scopeName: managementToolbar?.name,
                        draftVersion: activeDraft.version,
                        issueCount: issues.length,
                        authoredNodeCount: requireWorkflowSpec(activeSpec).graph.nodes.filter(
                          (node) => node.kind !== 'Start' && node.kind !== 'End'
                        ).length,
                        releaseStatus: workflowQuery.data?.releaseStatus
                      })}
                      {subcanvasRootId && (
                        <span>
                          {interfaceCopy('子画布 · ')}
                          {subcanvasRootLabel}
                        </span>
                      )}
                    </span>
                  }
                  actions={
                    <>
                      <TableActionGroup
                        size="middle"
                        maxVisible={screens.lg ? 3 : 0}
                        actions={[
                          {
                            key: 'optimize',
                            label: interfaceCopy('在 KeeCo 中优化'),
                            icon: <Sparkles size={16} aria-hidden />,
                            onClick: () => setDraftOpen(true)
                          },
                          {
                            key: 'validate',
                            label: interfaceCopy('检查'),
                            icon: <BadgeCheck size={16} aria-hidden />,
                            onClick: () => setValidationModalOpen(true)
                          },
                          {
                            key: 'release',
                            label: interfaceCopy('版本与发布'),
                            icon: <GitFork size={16} aria-hidden />,
                            onClick: () => requestRuntimeAction('release')
                          }
                        ]}
                      />
                      <span className="workflow-editor-action-divider" aria-hidden />
                      <SaveButton
                        aria-keyshortcuts="Control+S Meta+S"
                        title={interfaceCopy('保存草稿') + ' (⌘ / Ctrl + S)'}
                        disabled={!draftDirty && !editorDirty}
                        loading={updateDraftPending || updateEditorPending}
                        onClick={() => void saveWorkbench().catch(() => undefined)}
                      >
                        {editorSaveError
                          ? interfaceCopy('重试保存布局')
                          : editorDirty && !draftDirty
                            ? interfaceCopy('保存画布布局')
                            : interfaceCopy('保存草稿')}
                      </SaveButton>
                    </>
                  }
                  primaryAction={
                    <Button
                      type="primary"
                      icon={<Play size={15} aria-hidden />}
                      title={interfaceCopy('调试') + ' (⌘ / Ctrl + Enter)'}
                      aria-keyshortcuts="Control+Enter Meta+Enter"
                      onClick={() => requestRuntimeAction('debug')}
                    >
                      {interfaceCopy('调试')}
                    </Button>
                  }
                />
                <div className="workflow-console-editor-body">
                  <section
                    className="agent-workbench-canvas-column"
                    ref={canvasColumn}
                    inert={mobile && showInspector}
                    aria-label={interfaceCopy('工作流画布')}
                  >
                    <WorkflowCanvas
                      key={subcanvasRootId ?? 'main'}
                      inspectorTarget={!mobile && showInspector ? nodeInspector : null}
                      inspectorNodeId={selectedNodeId}
                      spec={requireWorkflowSpec(activeSpec)}
                      editor={currentEditor}
                      issues={issues}
                      runtimeSnapshot={canvasRuntimeSnapshot}
                      visibleNodeIds={visibleSubcanvasNodeIds}
                      revealRequest={revealRequest}
                      resources={workflowNodeResources}
                      securityMaterial={securityMaterial}
                      currentUserId={securityMaterial.defaultApproverUserId}
                      catalogInsertionContext={catalogInsertionContext}
                      overlay={
                        <>
                          {conflict ? (
                            <Alert
                              className="agent-workbench-canvas-conflict"
                              type="warning"
                              showIcon
                              title={
                                conflict === 'draft'
                                  ? interfaceCopy('草稿已被其他编辑者更新')
                                  : interfaceCopy('画布布局已被其他编辑者更新')
                              }
                              description={interfaceCopy(
                                '为避免覆盖他人修改，当前保存已暂停。加载最新版本前会保留一份本地恢复点。'
                              )}
                              action={
                                <Button
                                  variant="outlined"
                                  loading={conflictReloading}
                                  onClick={() => void reloadConflict()}
                                >
                                  {interfaceCopy('加载最新版本')}
                                </Button>
                              }
                            />
                          ) : null}

                          {conflictRecovery && !conflict ? (
                            <Alert
                              className="agent-workbench-canvas-conflict"
                              type="info"
                              showIcon
                              title={interfaceCopy('已保留本地修改')}
                              description={interfaceCopy(
                                '当前画布已载入最新版本。你可以先检查远端内容，再恢复本地节点、连线和布局。'
                              )}
                              action={
                                <Space size={4}>
                                  <Button variant="outlined" onClick={restoreConflictRecovery}>
                                    {interfaceCopy('恢复本地修改')}
                                  </Button>
                                  <Button
                                    type="text"
                                    onClick={() => setConflictRecovery(undefined)}
                                  >
                                    {interfaceCopy('丢弃本地副本')}
                                  </Button>
                                </Space>
                              }
                            />
                          ) : null}

                          {serialGraphConnectionPlan && !conflict ? (
                            <StatusNotice
                              as="div"
                              tone="warning"
                              className="agent-workbench-serial-repair"
                              role="status"
                              aria-label={interfaceCopy('流程尚未串联')}
                            >
                              <span className="agent-workbench-serial-repair-icon" aria-hidden>
                                <Link2 size={16} />
                              </span>
                              <span className="agent-workbench-serial-repair-copy">
                                <strong>{interfaceCopy('节点还没有形成完整执行链')}</strong>
                                <small>
                                  {interfaceCopy('可按画布从左到右连接，整次修改支持撤销')}
                                </small>
                              </span>
                              <Button
                                variant="outlined"
                                size="small"
                                aria-label={interfaceCopy('按画布顺序串联')}
                                onClick={connectCanvasInSerialOrder}
                              >
                                {interfaceCopy('一键串联')}
                              </Button>
                            </StatusNotice>
                          ) : null}
                        </>
                      }
                      showCatalog={false}
                      showCatalogLauncher={false}
                      commandBar={
                        <>
                          <div className="workflow-canvas-command-group">
                            <Button
                              ref={catalogTriggerRef}
                              size="small"
                              color="primary"
                              variant={surface === 'admin' ? 'solid' : 'filled'}
                              icon={<Plus size={16} aria-hidden />}
                              aria-expanded={catalogOpen}
                              aria-haspopup="dialog"
                              aria-controls={catalogOpen ? catalogId : undefined}
                              onClick={() => setCatalogOpen((open) => !open)}
                            >
                              {interfaceCopy('添加节点')}
                            </Button>
                            <IconButton
                              label={interfaceCopy('查找节点')}
                              icon={<Search size={16} aria-hidden />}
                              onClick={() => setNodeFinderOpen(true)}
                            />
                          </div>
                          <div className="workflow-canvas-command-group">
                            <IconButton
                              label={interfaceCopy('撤销')}
                              icon={<Undo2 size={16} aria-hidden />}
                              aria-keyshortcuts="Control+Z Meta+Z"
                              disabled={undoStack.length === 0}
                              onClick={undo}
                            />
                            <IconButton
                              label={interfaceCopy('重做')}
                              icon={<Redo2 size={16} aria-hidden />}
                              aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z"
                              disabled={redoStack.length === 0}
                              onClick={redo}
                            />
                          </div>
                          <div className="workflow-canvas-command-group">
                            {canvasSecondaryActions.map((action) => (
                              <Button
                                key={action.key}
                                type="text"
                                size="small"
                                title={action.label}
                                aria-label={action.label}
                                icon={action.icon}
                                disabled={action.disabled}
                                onClick={action.onClick}
                              >
                                <span className="workflow-canvas-command-label">
                                  {action.label}
                                </span>
                              </Button>
                            ))}
                          </div>
                        </>
                      }
                      commandPanel={
                        catalogOpen && !mobile
                          ? desktopConsole
                            ? createPortal(catalogPanel, document.body)
                            : catalogPanel
                          : null
                      }
                      onAddNode={(kind) => addNode(kind)}
                      onInsertFromPort={(
                        kind,
                        { sourceNodeId, sourcePort, targetNodeId, targetPort }
                      ) =>
                        addNode(kind, {
                          anchorNodeId: sourceNodeId,
                          anchorOutputPort: sourcePort,
                          targetNodeId,
                          targetInputPort: targetPort
                        })
                      }
                      onNodeAdded={(nodeId, options) => {
                        if (options?.select !== false) setSelectedNodeId(nodeId);
                        if (subcanvasRootId) {
                          setSubcanvasPinnedNodeIds((current) => new Set([...current, nodeId]));
                        }
                      }}
                      onSelect={(elementIds) => {
                        const nodeID = elementIds.find((id) =>
                          requireWorkflowSpec(activeSpec).graph.nodes.some((node) => node.id === id)
                        );
                        setSelectedNodeId(nodeID);
                      }}
                      onDeleteNodes={deleteNodes}
                      onDeleteEdges={(edgeIndexes) =>
                        applySemanticCommands([{ type: 'delete-edges', edgeIndexes }])
                      }
                      onViewportChange={(viewport) =>
                        applyLayout({ type: 'set-viewport', viewport })
                      }
                      onSave={() => void saveWorkbench().catch(() => undefined)}
                      onUndo={undo}
                      onRedo={redo}
                      onPendingDocumentChange={() => {
                        // The canvas editor may report a content event while it
                        // reloads an unchanged document. Keep autosave paused until its JSON
                        // has been aligned, but do not invalidate a debug snapshot
                        // before we know that the workflow semantics changed.
                        pendingCanvasDocumentRef.current = true;
                      }}
                      onAlignedDocumentChange={({ spec: nextSpec, editor: nextEditor }) => {
                        pendingCanvasDocumentRef.current = false;
                        const currentSpec = requireWorkflowSpec(specRef.current ?? activeSpec);
                        const currentEditor = editorRef.current ?? editor;
                        const workflowChanged =
                          stableCanonicalWorkflowJSON(nextSpec) !==
                          stableCanonicalWorkflowJSON(currentSpec);
                        const editorChanged =
                          currentEditor === undefined ||
                          !sameEditorDocument(currentEditor, nextEditor);
                        if (!workflowChanged && !editorChanged) return;

                        recordUndoSnapshot(activeSpec);
                        if (workflowChanged) {
                          specRef.current = nextSpec;
                          setSpec(nextSpec);
                          draftChangeSequence.current += 1;
                          setDraftDirty(true);
                        }
                        if (editorChanged) {
                          editorRef.current = nextEditor;
                          setEditor(nextEditor);
                          editorChangeSequence.current += 1;
                          setEditorSaveError(undefined);
                          setEditorDirty(true);
                        }
                      }}
                    />
                  </section>
                  <div
                    id={inspectorId}
                    ref={inspectorRef}
                    tabIndex={-1}
                    className="workflow-editor-inspector-slot"
                    hidden={!showInspector}
                  >
                    {surface === 'admin' && (
                      <div className="workflow-node-inspector" ref={setNodeInspector} />
                    )}
                    {(!desktopConsole || !settingsOpen) && settingsPanel}
                  </div>
                </div>
                <footer className="workflow-editor-statusbar">
                  <span className="workflow-editor-save-status" role="status">
                    <StateIcon
                      tone={saveState.color === 'processing' ? 'loading' : saveState.color}
                      size={14}
                    />
                    {saveState.label}
                  </span>
                  <span className="workflow-editor-node-count">
                    {interfaceCopy('{{v0}} 个节点', {
                      v0: visibleSubcanvasNodeIds?.size ?? activeSpec.graph.nodes.length
                    })}
                  </span>
                  <span className="workflow-editor-hint">
                    {interfaceCopy('选中节点查看配置 · 连线表示执行顺序，节点输入单独绑定数据来源')}
                  </span>
                  {desktopConsole && (
                    <IconButton
                      size="small"
                      label={showInspector ? '收起属性栏' : '展开属性栏'}
                      aria-expanded={showInspector}
                      aria-controls={inspectorId}
                      icon={<PanelRight size={15} aria-hidden />}
                      onClick={() => setInspectorOpen(!showInspector)}
                    />
                  )}
                  <Button
                    type="text"
                    size="small"
                    icon={desktopConsole ? undefined : <PanelRight size={15} aria-hidden />}
                    aria-expanded={desktopConsole ? settingsOpen : showInspector}
                    aria-controls={desktopConsole ? undefined : inspectorId}
                    onClick={() => {
                      if (desktopConsole) {
                        setSettingsOpen(true);
                      } else if (nodeInspector?.childElementCount && showInspector) {
                        setSelectedNodeId(undefined);
                      } else {
                        setInspectorOpen(!showInspector);
                      }
                    }}
                  >
                    {mobile && showInspector
                      ? interfaceCopy('返回画布')
                      : interfaceCopy('工作流设置')}
                  </Button>
                </footer>
              </>
            )}
          </main>
        </>
      )}

      {target.kind === 'workflow' ? (
        <WorkflowNodeFinder
          open={nodeFinderOpen}
          nodes={requireWorkflowSpec(activeSpec).graph.nodes}
          selectedNodeId={selectedNodeId}
          issueCountByNodeId={issueCountByNodeId}
          runtimeStatusByNodeId={runtimeStatusByNodeId}
          onClose={() => setNodeFinderOpen(false)}
          onSelect={(nodeId) => revealCanvasNode(nodeId, 'finder')}
        />
      ) : null}

      {target.kind === 'workflow' && desktopConsole && settingsOpen && (
        <Drawer
          open
          overlaySize="standard"
          title={
            <span className="workflow-enterprise-settings-title">
              <WorkflowIcon size={20} aria-hidden />
              {interfaceCopy('工作流设置')}
            </span>
          }
          classNames={{ body: 'workflow-enterprise-settings-body' }}
          onClose={() => setSettingsOpen(false)}
          footer={
            <div className="workflow-enterprise-settings-actions">
              <Button onClick={() => setSettingsOpen(false)}>{interfaceCopy('关闭')}</Button>
              <Button
                type="primary"
                disabled={!draftDirty && !editorDirty}
                loading={updateDraftPending || updateEditorPending}
                onClick={() =>
                  void saveWorkbench()
                    .then(() => setSettingsOpen(false))
                    .catch(() => undefined)
                }
              >
                {interfaceCopy('保存草稿')}
              </Button>
            </div>
          }
        >
          {settingsPanel}
        </Drawer>
      )}
      {target.kind === 'workflow' && mobile ? (
        <Drawer
          id={catalogId}
          open={catalogOpen}
          placement="bottom"
          overlaySize="compact"
          bodyLayout="canvas"
          classNames={{ body: 'workflow-catalog-drawer-body' }}
          destroyOnHidden
          title={interfaceCopy('节点组件')}
          onClose={closeCatalog}
        >
          {nodeCatalog}
        </Drawer>
      ) : null}
      {target.kind === 'workflow' && validationModalOpen ? (
        <WorkflowValidationModal
          open
          spec={requireWorkflowSpec(activeSpec)}
          issues={issues}
          onClose={() => setValidationModalOpen(false)}
          onSelectIssue={activateWorkflowIssue}
        />
      ) : null}

      {target.kind === 'agent' && releaseSurfaceActivated ? (
        <Suspense
          fallback={
            <DeferredModalFallback
              open={releaseOpen}
              title={interfaceCopy('发布智能体')}
              overlaySize="compact"
              onClose={() => setReleaseOpen(false)}
            />
          }
        >
          <LazyPublishAgentModal
            open={releaseOpen}
            agentName={displayName}
            memoryEnabled={requireAgentSpec(activeSpec).pluginBindings.some(
              ({ pluginDependencyId }) => pluginDependencyId.trim().toLowerCase() === 'memory'
            )}
            sandboxEnabled={requireAgentSpec(activeSpec).executionRequirements.sandbox === true}
            onClose={() => setReleaseOpen(false)}
            onPublish={publishCurrentAgent}
            {...(consoleAuthoring && tenantId
              ? { enterprise: true }
              : { onUsePersonal: useCurrentAgentForSession })}
          />
        </Suspense>
      ) : null}
      {target.kind === 'workflow' && releaseSurfaceActivated ? (
        <Suspense
          fallback={
            <DeferredDrawerFallback
              open={releaseOpen}
              title={interfaceCopy('版本与发布')}
              overlaySize="standard"
              onClose={() => setReleaseOpen(false)}
            />
          }
        >
          <LazyWorkflowReleaseDrawer
            enterprise={desktopConsole}
            key={target.workflowId}
            open={releaseOpen}
            workflowId={target.workflowId}
            workflowName={displayName}
            prepareCandidate={prepareWorkflowProductionCandidate}
            onReleaseChanged={async () => {
              await Promise.all([
                queryClient.invalidateQueries({ queryKey: queryKeys.agentLifecycle.workflows }),
                queryClient.invalidateQueries({ queryKey: queryKeys.agentLifecycle.selfWorkflows }),
                queryClient.invalidateQueries({
                  queryKey: queryKeys.agentLifecycle.workflowInstallations
                })
              ]);
            }}
            onClose={() => setReleaseOpen(false)}
          />
        </Suspense>
      ) : null}
      {target.kind === 'workflow' ? (
        <Modal
          open={draftOpen}
          title={interfaceCopy('生成草稿建议')}
          overlaySize="compact"
          okText={draftProposal ? interfaceCopy('应用到草稿') : interfaceCopy('生成建议')}
          cancelText={interfaceCopy('取消')}
          confirmLoading={draftGenerating}
          okButtonProps={{
            disabled:
              !draftProposal && (draftModelsLoading || !draftModelId || !draftInstruction.trim())
          }}
          onCancel={closeDraft}
          onOk={() => void handleDraftConfirm()}
        >
          <div className="agent-workbench-draft-body">
            <Form layout="vertical" requiredMark={false}>
              <Form.Item label={interfaceCopy('已授权模型')}>
                <Select
                  value={draftModelId}
                  loading={draftModelsLoading}
                  disabled={draftGenerating || Boolean(draftProposal)}
                  placeholder={interfaceCopy('选择已授权模型')}
                  showSearch={{ optionFilterProp: 'label' }}
                  options={draftModels.map((model) => ({
                    value: model.id,
                    label: model.id
                  }))}
                  onChange={(value) => {
                    setDraftModelId(value);
                    setDraftProposal(undefined);
                    setDraftError(undefined);
                  }}
                />
              </Form.Item>
              <Form.Item label={interfaceCopy('构建要求')}>
                <TextArea
                  value={draftInstruction}
                  disabled={draftGenerating || Boolean(draftProposal)}
                  autoSize={{ minRows: 5, maxRows: 10 }}
                  maxLength={4_000}
                  showCount
                  placeholder={interfaceCopy(
                    '例如：增加一个条件分支节点判断用户意图，再分别为不同意图连接大模型调用或知识检索节点'
                  )}
                  onChange={(event) => {
                    setDraftInstruction(event.target.value);
                    setDraftProposal(undefined);
                    setDraftError(undefined);
                  }}
                />
              </Form.Item>
            </Form>
            {draftError ? (
              <Alert
                type="error"
                showIcon
                title={interfaceCopy('草稿建议不可用')}
                description={draftError}
                action={
                  !draftGenerating ? (
                    <Button
                      size="small"
                      onClick={() => setDraftModelReload((current) => current + 1)}
                    >
                      {interfaceCopy('重新加载模型')}
                    </Button>
                  ) : undefined
                }
              />
            ) : null}
            {draftProposal ? (
              <Alert
                type="success"
                showIcon
                title={interfaceCopy('待确认的草稿变更')}
                description={
                  <div>
                    <Paragraph>{draftProposal.summary}</Paragraph>
                    <ul>
                      {draftProposal.changes.map((change, index) => (
                        <li key={`${index}:${change}`}>{change}</li>
                      ))}
                    </ul>
                  </div>
                }
              />
            ) : null}
          </div>
        </Modal>
      ) : null}
    </ProPageContainer>
  );
}

function uniqueNodeID(spec: WorkflowSpec, base: string) {
  const normalizedBase = base || 'node';
  const ids = new Set(spec.graph.nodes.map(({ id }) => id));
  if (!ids.has(normalizedBase)) return normalizedBase;
  let suffix = 2;
  while (ids.has(`${normalizedBase}-${suffix}`)) suffix += 1;
  return `${normalizedBase}-${suffix}`;
}

/**
 * Editor documents carry presentation-only state, so they deliberately do
 * not participate in the immutable workflow draft fingerprint. We still
 * need an exact value comparison here: the canvas editor may emit a reload
 * event with a freshly allocated but otherwise identical document object.
 */
function sameEditorDocument(left: EditorDocument, right: EditorDocument) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function slugify(value: string) {
  return value
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

function isConflict(error: unknown) {
  return error instanceof ApiError && error.status === 409;
}

function WorkbenchLeaveGuard({ block }: { block: BlockerFunction }) {
  const navigationBlocker = useBlocker(block);
  const { modal } = App.useApp();
  useEffect(() => {
    if (navigationBlocker.state !== 'blocked') return;
    const instance = modal.confirm({
      title: interfaceCopy('还有修改没有保存'),
      content: '现在离开会丢失本次修改。可以继续编辑，保存后再离开。',
      okText: interfaceCopy('仍要离开'),
      cancelText: interfaceCopy('继续编辑'),
      okButtonProps: { danger: true },
      onOk: () => navigationBlocker.proceed(),
      onCancel: () => navigationBlocker.reset()
    });
    return () => instance.destroy();
  }, [modal, navigationBlocker]);

  return null;
}
