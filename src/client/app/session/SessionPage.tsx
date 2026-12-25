import { SessionPptToolbarScope } from '@keeco/plugins/documents/client/officeViewState';
import SessionCallStatuses, { latestStatusCalls } from './SessionCallStatuses';
import SessionResourceRequests from './SessionResourceRequests';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { record } from './callPresentation';
import { createdAutomationTaskId } from '../genui/approvalPresentation';
import { sessionReturnPath } from './sessionReturnPath';
import { peerSessionReadOnly } from '@keeco/plugins/connections/client/peerSessionPresentation';
import { liveRemoteActions } from './remoteSessionActions';
import {
  MobileReadOnlyFooter,
  MobileRemoteFailure,
  MobileRemoteOrigin
} from './MobileRemoteSession';
import { AgentDraftSessionActions } from './AgentDraftSessionActions';
import { sessionTitle } from './sessionTitle';
import { useConnectionRunId, useSessionConnectionRequests } from './useSessionConnectionRequests';
import { IconButton, Select } from '@keeco/components/basic';
import { homeDeviceParams, isDesktopHome } from '../desktop/isDesktopHome';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { createClientCorrelationToken } from '@keeco/shared/api/idempotency';
import {
  SessionAccessProvider,
  useSessionApi,
  useRemoteSession,
  remoteSessionKey
} from './SessionAccess';
import { localizedAssetField } from '@keeco/contracts';
import { useDesktopWindow } from '@keeco/components/advanced/DesktopWindowContext';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useTranslation } from 'react-i18next';

import { i18n } from '@keeco/shared/i18n';
import { RepositoryComparisonWorkspace } from '@keeco/plugins/projects/client/workspace/RepositoryComparisonWorkspace';
import {
  WorkspaceResourceView,
  WorkspaceResourceLaunchers
} from '../workspace/WorkspaceResourceContributions';
import { workspaceResourcePolicy } from '../workspace/workspaceResourceRegistry';
import {
  repositoryComparisonTab,
  repositoryComparisonFromSearch
} from '../workspace/repositoryComparisonTab';
import type { RepositoryComparisonReference } from '@keeco/contracts';
import { ProjectFileUpdates } from '@keeco/plugins/projects/client/workspace/ProjectFileUpdates';
import { RepositoryReviewWorkspace } from '@keeco/plugins/projects/client/workspace/RepositoryReviewWorkspace';
import { repositoryReviewTab, repositoryReviewFromSearch } from '../workspace/repositoryReviewTab';
import type { RepositoryReviewReference } from '@keeco/contracts';
import {
  WhiteboardDialog,
  WhiteboardSurface,
  useWhiteboardCommands
} from '@keeco/plugins/whiteboard/client';
import { useSessionExtensions } from './useSessionExtensions';
import { SessionInstallationsContext } from '@keeco/shared/pluginUI/sessionExtensions';
import { PluginWorkspaceSurface } from '@keeco/shared/pluginUI/workspace';
import McpInputRequests from '../genui/McpInputRequests';
import {
  sessionLaunchContext,
  hasConsumedSessionLaunch,
  consumeSessionLaunch
} from './sessionLaunchContext';
import { useOpenSessionArtifact } from './useOpenSessionArtifact';
import { useGeneratedOfficeNotice } from './useGeneratedOfficeNotice';
import { useSessionProgressNotices } from './useSessionProgressNotices';
import { SessionProgressCard } from './SessionProgressCard';
import { approvedTabCloses } from '../workspace/workspaceTabActions';
import {
  BrowserContainerView,
  EditorContainerView,
  TerminalContainerView
} from '../workspace/ContainerViews';
import {
  KEE_TAB_KEY,
  MARKET_TAB_KEY,
  MATERIALS_SECTION_DEFAULT,
  MATERIALS_TAB_KEY,
  PROJECT_DETAILS_TAB_KEY,
  SETTINGS_TAB_KEY,
  WorkspaceMainTabView,
  useWorkspaceMainTabHost
} from '../workspace/WorkspaceMainTabs';
import { useKeeHomeSession } from './residentHomeSession';
import { keeBotLogoUrl } from '@keeco/shared/assets/logos';
import {
  browserContainerKey,
  containerSubTabs,
  editorContainerKey,
  terminalContainerKey
} from '../workspace/workspaceTabStorage';
import {
  TOOL_PANEL_CAPABILITIES,
  type ToolPanelCapability
} from '../workspace/toolPanelCapabilities';
import type { WorkspaceCapabilityItem } from '../workspace/WorkspaceNewTabButton';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { ContentState } from '@keeco/components/basic/ContentState';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { sessionPluginSelectionSchema } from '@keeco/contracts';
import { readContinuationSummary } from './sessionContinuation';
import { useSessionOptimizations } from '@keeco/plugins/authoring/client/session/useSessionOptimizations';
import { SessionAuthoringPanel } from '@keeco/plugins/authoring/client/session';
import {
  OfficePreviewProvider,
  useOfficePreview
} from '@keeco/plugins/documents/client/OfficePreview';
import { OpenOfficeFromNavigation } from '@keeco/plugins/documents/client/openOfficeFromNavigation';
import {
  consumeWorkspaceDocumentLink,
  consumedWorkspaceDocumentLink
} from '../workspace/workspaceDocumentLink';
import { apiQuery } from '../../shared/api';
import type { FileEntry } from '../workspace/FileEntries';
import {
  FileOpenProvider,
  fileEntryKey,
  projectFileTabKey,
  type ProjectFileHost
} from '../../shared/pluginUI/fileNavigation';
import {
  ProjectFileEditor,
  ProjectFileReader
} from '@keeco/plugins/projects/client/workspace/ProjectFileEditor';
import {
  ProjectGitWorkspace,
  projectWorkspaceChanges
} from '@keeco/plugins/projects/client/workspace/ProjectGitWorkspace';
import { ProjectEnvironment } from '@keeco/plugins/projects/client/workspace/ProjectEnvironment';
import { useRemoteSessionGroups } from './useRemoteSessionGroups';
import { useWorkspaceGuards } from '../workspace/useWorkspaceGuards';
import { FileEditingProvider } from '@keeco/plugins/documents/client/FileEditingState';
import { filePreviewPresentation } from '../workspace/FilePreviewContent';
import { FilePreviewTab } from '../workspace/FilePreviewTab';
import { OpenDocumentDialog } from '../workspace/OpenDocumentDialog';
import { useDocumentSplit } from '../pages/useDocumentSplit';
import { DocumentCollaborationSync } from './DocumentCollaborationSync';
import { SessionDocumentPane } from './SessionDocumentPane';
import { SessionConversationPane } from './SessionConversationPane';
import { MobileSessionActions } from './MobileSessionActions';
import sessionBack from '@keeco/shared/assets/mobile/session/back.svg';
import newSessionIcon from '@keeco/shared/assets/mobile/squarePen.svg';
import { SessionTabs, SessionTabStart } from './SessionTabs';
import { InteractionView } from './InteractionView';
import {
  useInteractionTabs,
  interactionResourceTab,
  isInteractionTool
} from './useInteractionTabs';
import { notifyBrowserPagesChanged } from './BrowserActivityIndicator';
import { useBrowserActivityNavigation } from './useBrowserActivityNavigation';
import { ComputerTabStart } from './ComputerTabStart';
import { BrowserTabStart } from './BrowserTabStart';
import { interactionsApi } from '@keeco/shared/api/interactions';
import {
  useSessionTabs,
  documentTabKey,
  type SessionTab,
  type WorkspaceTabOpenOptions
} from './useSessionTabs';
import type { PreviewFile } from '@keeco/plugins/documents/client/OfficePreview';
import { useMobileForm } from '../../shared/hooks/useMobileForm';
import '../pages/AgentDocumentLayout.css';
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { Modal } from '@keeco/components/basic';
import { ChevronLeft, Ellipsis, LogIn, PanelRightOpen, Search, Wrench } from 'lucide-react';
import { NavigationMenuIcon } from '@keeco/components/basic/NavigationMenuIcon';
import { useLocation, useNavigate, useOutletContext, useParams } from 'react-router-dom';
import { useAuth } from '@keeco/shared/auth';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';
import { readAgentMentionNavigationState, type AgentLaunchSummary } from '../agentLaunchNavigation';
import {
  getProject,
  getProjectWorkspace,
  projectHref,
  projectManagementHref
} from '@keeco/plugins/projects/client/projectApi';
import { ProjectFilesHome } from '@keeco/plugins/projects/client/workspace/ProjectFilesNavigation';
import { ProjectReferencePreview } from '@keeco/plugins/projects/client/workspace/ProjectReferencePreview';
import { nativeAgentNames } from '../permissions/nativeAgentCatalog';
import { externalAgentProfile } from '../../shared/assets/logos/coding-agents';
import { readSkillLaunchSelectionsState } from '../skillLaunchNavigation';
import { ApiError } from '@keeco/shared/api';

import SessionComposerAdapter from './SessionComposerAdapter';
import { WorkspaceAccountMenu } from '../workspace/WorkspaceAccountMenu';
import { usePluginWebsite } from './usePluginWebsite';
import { CollaborationTasks, memberActivityRows, memberStatusLabel } from './CollaborationActivity';
import { collaborationActivities } from './collaborationTasks';
import { SessionStatusRow } from './SessionStatusRow';
import { planStatus } from './sessionStatusModel';
import { sessionPluginRows } from './pluginSessionModel';
import { liveRootRunId } from './timelinePresentation';
import { sessionAgentMembers, coordinatorView, memberConversation } from './memberConversation';
import SessionTimeline, { type BranchFrom } from './SessionTimeline';
import { PendingFirstMessage } from './SessionUserBubble';
import WorkflowSessionActions, { workflowExecutionOf } from './WorkflowSessionActions';
import InputQueue from './InputQueue';
import InteractionDock from '../genui/InteractionDock';
import { pendingApprovals, type ApprovalRequest } from '../genui/approvalPresentation';
import ArtifactPane, { type ArtifactReference } from './ArtifactPane';
import { SessionFileReader, type ProjectFileRevision } from './SessionFileReader';
import { SessionChangesCard } from './SessionChangesCard';
import { revealHighlightSource } from './highlightsShared';
import ParticipantPane from './ParticipantPane';
import GoalPane from './GoalPane';
import ForkPane from './ForkPane';
import { useSessionView } from './useSessionView';
import { useSessionCreators } from '@keeco/plugins/authoring/client/session/useSessionCreators';
import { useSessionDeliveries, sessionDeliveriesKey } from './useSessionDeliveries';
import { useQueryClient } from '@tanstack/react-query';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import { ProjectConversationStart } from './ProjectConversationStart';
import { SessionConversationTitle } from './SessionProjectTitle';
import { liveSessionActivity } from './SessionActivityIndicator';
import {
  loadSessionDraftAgent,
  saveSessionDraftAgent,
  type SessionDraftScope
} from './sessionDraft';
import {
  artifactItems,
  hasPendingSessionInput,
  inputQueuePresentation,
  pendingSteers,
  openQuestions,
  orderedItems,
  queuedInputs
} from './sessionReducer';
import type { SessionItemView, SessionTargetAnnotationMark } from './types';
import { useSharedSessionLayout, type SessionLayoutContext } from './SessionLayoutContext';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';

const EMPTY_APPROVALS: ApprovalRequest[] = [];
const EMPTY_APPROVALS_BY_ITEM_ID: ReadonlyMap<string, readonly ApprovalRequest[]> = new Map();
const EMPTY_QUESTIONS: SessionItemView[] = [];
const MARKET_CATEGORY_DEFAULT = 'plugins';

export interface SessionPageProps {
  sessionId?: string | undefined;
  embeddedConversation?:
    | {
        profile?: { name: string; avatarUrl: string };
        greeting: string;
        onAdmissionBlocked: (blocked: boolean) => void;
        heading: ReactNode;
        scrollIntro?: ReactNode;
      }
    | undefined;
}

export default function SessionPage(props: SessionPageProps = {}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { user } = useAuth();
  return (
    <OfficePreviewProvider key={`${user?.tenantId}:${user?.id}`}>
      <SessionPptToolbarScope.Provider
        value={user ? `${user.tenantId}:${authSubjectId(user) ?? user.id}` : 'guest'}
      >
        <OpenOfficeFromNavigation />
        <SessionAccessProvider>
          <SessionPageContent {...props} />
        </SessionAccessProvider>
      </SessionPptToolbarScope.Provider>
    </OfficePreviewProvider>
  );
}

function SessionPageContent({
  sessionId: requestedSessionId,
  embeddedConversation
}: SessionPageProps) {
  const workspaceOpener = useRef<HTMLButtonElement>(null);
  const conversationRegion = useRef<HTMLDivElement>(null);
  const remoteSession = useRemoteSession();
  const sessionApi = useSessionApi();
  const {
    answerSessionQuestions,
    decideRunApproval,
    createSessionDraft,
    forkSession,
    recoverSessionConversation
  } = sessionApi;
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  useTranslation();
  const { user, status: authStatus } = useAuth();
  const keeHome = useKeeHomeSession();
  const queryClient = useQueryClient();
  const [creatorPrefill, setCreatorPrefill] = useState<{
    sessionId: string;
    text: string;
    key: string;
    clearSkillSelections?: boolean;
    skillReference?: { skillId: string; revisionId: string; name: string };
    files?: File[];
    attachmentIds?: string[];
  }>();
  const creatorUseSequence = useRef(0);
  const { requestLogin } = useAuthChallenge();
  const mobile = useMobileForm();
  const [actionsOpen, setActionsOpen] = useState(false);
  const openActions = useCallback((trigger: HTMLElement) => {
    if (trigger instanceof HTMLButtonElement) workspaceOpener.current = trigger;
    setActionsOpen(true);
  }, []);
  const ownerSession = remoteSession && remoteSession.grantId === remoteSession.pairingId;
  const createDirectory = useRemoteSessionGroups(
    0,
    ownerSession || (mobile && actionsOpen) ? remoteSession?.deviceId : undefined,
    true
  );
  const remoteComposer =
    ownerSession && !createDirectory.isError
      ? createDirectory.data?.groups.find(
          (group) =>
            group.deviceId === remoteSession.deviceId &&
            (group.createPairingId ?? group.pairingId) === remoteSession.pairingId &&
            !group.refreshFailed &&
            group.state === 'available' &&
            group.sessionsState !== 'unavailable'
        )?.composer
      : undefined;
  const canCreateOnDevice =
    remoteSession &&
    !createDirectory.isError &&
    createDirectory.data?.groups.some(
      (group) =>
        group.deviceId === remoteSession.deviceId &&
        group.state === 'available' &&
        group.sessionsState !== 'unavailable' &&
        group.canCreateSession
    );
  const route = useParams<{ sessionId: string }>();
  const sessionId = requestedSessionId ?? route.sessionId;
  const session = useSessionView(
    sessionId ?? null,
    undefined,
    embeddedConversation?.onAdmissionBlocked
  );
  const currentSession = !!sessionId && session.state.session?.id === sessionId;
  const liveRunId = currentSession ? liveRootRunId(session.state) : undefined;
  const connectionRunId = useConnectionRunId(
    liveRunId,
    currentSession ? session.state.items : undefined
  );
  const connectionRequests = useSessionConnectionRequests({
    sessionId,
    runId: connectionRunId,
    scopeKey: user ? `${user.tenantId}:${authSubjectId(user) ?? ''}` : undefined,
    enabled: !remoteSession && !!authSubjectId(user) && session.state.connection !== 'revoked',
    api: sessionApi
  });
  const [bottomRequest, setBottomRequest] = useState(0);
  const outletLayout = useOutletContext<SessionLayoutContext | undefined>();
  const sharedLayout = useSharedSessionLayout();
  const layout = outletLayout ?? sharedLayout;
  const navigate = useNavigate();
  const location = useLocation();
  const switchedProject =
    location.state?.mobileSwitchSession === true &&
    !remoteSession &&
    currentSession &&
    session.state.connection !== 'revoked' &&
    session.state.session?.projectId;
  const returnTo = switchedProject
    ? projectManagementHref(switchedProject)
    : sessionReturnPath(location.state?.sessionReturnTo);
  const returnToTask = returnTo?.startsWith('/automations') === true;
  const automationAuthoring = returnToTask && location.state?.purpose === 'automation';
  // @KeeBot 转交落队提示：只在到达时读一次，确认后清掉，不留常驻横幅。
  const [keeHandoffQueued, setKeeHandoffQueued] = useState(
    (location.state as { keeHandoffQueued?: boolean } | null)?.keeHandoffQueued === true
  );
  const dismissKeeHandoffQueued = useCallback(() => {
    setKeeHandoffQueued(false);
    if ((location.state as { keeHandoffQueued?: boolean } | null)?.keeHandoffQueued)
      navigate(location.pathname + location.search, {
        replace: true,
        state: { ...location.state, keeHandoffQueued: undefined }
      });
  }, [location.pathname, location.search, location.state, navigate]);
  const office = useOfficePreview();
  const projectId = !sessionId ? new URLSearchParams(location.search).get('project') : null;
  const draftScope: SessionDraftScope = sessionId
    ? `session:${remoteSession ? remoteSessionKey(remoteSession) : sessionId}`
    : projectId
      ? `project:${projectId}`
      : 'new';
  const [draftGeneration, setDraftGeneration] = useState(0);
  const [readyProject, setReadyProject] = useState<string | null>(null);
  const projectAvailable = useCallback(
    (ready: boolean) => setReadyProject(ready ? projectId : null),
    [projectId]
  );
  // A project draft is a start view too: its start area holds the composer at the bottom.
  const showStart = !sessionId && Boolean(user) && !office.officePreviewOpen;

  const documentQuery = new URLSearchParams(location.search);
  const requestedDocumentId = remoteSession ? '' : documentQuery.get('documentId') || '';
  const requestedAttachmentId = remoteSession ? '' : documentQuery.get('attachmentId') || '';
  const documentScope = sessionId
    ? `${user?.tenantId}:${user?.id}:session:${remoteSession ? remoteSessionKey(remoteSession) : sessionId}`
    : requestedDocumentId || requestedAttachmentId
      ? `${user?.tenantId}:${user?.id}:document:${requestedDocumentId || requestedAttachmentId}`
      : `${user?.tenantId}:${user?.id}:session:${sessionId || (projectId ? 'project:' + projectId : 'new')}`;
  const { setOfficeCollaborationId } = office;

  const [documentOpenError, setDocumentOpenError] = useState('');
  // A terminal whose background kill stayed unconfirmed after the optimistic
  // tab close; the notice offers an explicit retry instead of blocking the
  // close path with a generic "请重试".
  const [terminalCloseIssue, setTerminalCloseIssue] = useState<{
    id: string;
    key: number;
  }>();
  const workingDocumentId = office.officeFile?.documentId || office.officeDocumentId;

  const launchState = useMemo(
    () => sessionLaunchContext(location.search, location.state, sessionId),
    [location.search, location.state, sessionId]
  );
  const launchPrompt =
    typeof launchState.launchPrompt === 'string'
      ? launchState.launchPrompt
      : readContinuationSummary(location.hash);
  const launchPluginParse = sessionPluginSelectionSchema
    .array()
    .safeParse((location.state as { sessionPlugins?: unknown } | null)?.sessionPlugins);
  const launchPlugins = launchPluginParse.success ? launchPluginParse.data : undefined;
  const launchAgent = useMemo(() => readAgentMentionNavigationState(launchState), [launchState]);
  const launchAgentKey = `agent:${location.key}`;
  const launchSkills = readSkillLaunchSelectionsState(location.state);
  const [agentSelection, setAgentSelection] = useState<{
    locationKey: string;
    agent: AgentLaunchSummary | undefined;
  }>();
  const [nativeProject, setNativeProject] = useState<{
    id: string;
    subjectId: string | undefined;
    source: import('@keeco/contracts').NativeAgentSource | undefined;
  }>();
  useEffect(() => {
    let current = true;
    if (projectId)
      void getProject(projectId)
        .then(({ project }) => {
          if (current)
            setNativeProject({
              id: projectId,
              subjectId: authSubjectId(user),
              source: project.externalAgent
            });
        })
        .catch(() => {});
    return () => {
      current = false;
    };
  }, [projectId, authSubjectId(user)]);
  const nativeSource =
    session.state.session?.externalAgent ??
    (nativeProject?.id === projectId && nativeProject?.subjectId === authSubjectId(user)
      ? nativeProject?.source
      : undefined);
  const selectedAgent =
    agentSelection?.locationKey === location.key
      ? agentSelection.agent
      : nativeSource
        ? { id: `external:${nativeSource.provider}`, name: nativeAgentNames[nativeSource.provider] }
        : ((hasConsumedSessionLaunch(user?.id, draftScope, launchAgentKey)
            ? undefined
            : launchAgent) ?? loadSessionDraftAgent(user?.id, draftScope));
  useEffect(() => {
    if (
      !user?.id ||
      !launchAgent ||
      nativeSource ||
      hasConsumedSessionLaunch(user.id, draftScope, launchAgentKey)
    )
      return;
    if (saveSessionDraftAgent(user.id, draftScope, launchAgent))
      consumeSessionLaunch(user.id, draftScope, launchAgentKey);
    setAgentSelection({ locationKey: location.key, agent: launchAgent });
  }, [user?.id, launchAgent, nativeSource, draftScope, launchAgentKey, location.key]);
  const workspaceScope = sessionId
    ? `${user?.tenantId}:${user?.id}:session:${remoteSession ? remoteSessionKey(remoteSession) : sessionId}`
    : documentScope;
  const transfer = (
    location.state as { workspaceContinuation?: { from?: unknown; to?: unknown } } | null
  )?.workspaceContinuation;
  const continuation =
    user &&
    typeof transfer?.from === 'string' &&
    transfer.from.startsWith(`${user.tenantId}:${user.id}:`) &&
    transfer.to === workspaceScope
      ? { from: transfer.from, to: workspaceScope, key: location.key }
      : undefined;
  const tabs = useSessionTabs(
    workspaceScope + (session.state.connection === 'revoked' ? ':revoked' : ''),
    Boolean(!remoteSession && user && session.state.connection !== 'revoked'),
    continuation,
    true,
    // A stored kee descriptor only restores into the home session window.
    !remoteSession && (!keeHome.homeSessionId || keeHome.homeSessionId === sessionId)
  );
  const workspaceOpen = Boolean(tabs.active);
  const mobileReaderOpen = mobile && workspaceOpen;
  const wasReaderOpen = useRef(false);
  useEffect(() => {
    if (mobile && wasReaderOpen.current && !mobileReaderOpen)
      workspaceOpener.current?.focus({ preventScroll: true });
    wasReaderOpen.current = mobileReaderOpen;
  }, [mobile, mobileReaderOpen]);
  const openPluginWebsite = usePluginWebsite(tabs, sessionId ?? undefined);
  const localMobile = !remoteSession && hostCapability('mobileRuntime');
  const goalsAvailable = !remoteSession && !user?.unavailableFeatures?.includes('sessionGoals');
  const interactionResourcesAvailable =
    !remoteSession && !!user && !user.unavailableFeatures?.includes('interactionResources');
  const [drawing, setDrawing] = useState<{ scope: string; id?: string }>();
  const whiteboard = useWhiteboardCommands({
    enabled: Boolean(!remoteSession && user && session.state.connection !== 'revoked'),
    scope: workspaceScope,
    onOpen: (board) => setDrawing({ scope: workspaceScope, id: board?.id }),
    onError: setDocumentOpenError
  });
  const [workspacePrefill, setWorkspacePrefill] = useState<{
    scope: string;
    subject?: string;
    oncePerNavigation?: boolean;
    text: string;
    files?: File[];
    attachmentIds?: string[];
    key: string;
  }>();
  useEffect(() => {
    setDrawing(undefined);
    setWorkspacePrefill((previous) => (previous?.scope === workspaceScope ? previous : undefined));
  }, [workspaceScope]);
  const contributionUI = useSessionExtensions({
    scopeKey: workspaceScope,
    sessionId: sessionId ?? undefined,
    items: currentSession ? session.state.items : undefined,
    liveRunId,
    workspace: tabs,
    enabled: !!user && !remoteSession && session.state.connection !== 'revoked'
  });
  const browserActivity = contributionUI.toolActivity?.(isInteractionTool);
  const restoredInteractionTab = tabs.tabs.some((tab) => tab.kind === 'interaction-resource');
  useInteractionTabs({
    sessionId: sessionId ?? undefined,
    enabled:
      interactionResourcesAvailable &&
      session.state.connection !== 'revoked' &&
      !!(browserActivity || restoredInteractionTab),
    activityKey: browserActivity,
    isCurrent: tabs.isCurrent,
    showBrowser: !mobile,
    attach: tabs.attach
  });
  useEffect(() => {
    setOfficeCollaborationId(documentScope, { restorePreview: false });
  }, [setOfficeCollaborationId, documentScope]);
  const restoredOfficeScope = useRef<{ scope: string; instance?: object } | undefined>(undefined);
  useEffect(() => {
    if (
      office.officeCollaborationKey !== documentScope ||
      (restoredOfficeScope.current?.scope === documentScope &&
        restoredOfficeScope.current.instance === office.officeWorkspaceInstance)
    )
      return;
    restoredOfficeScope.current = {
      scope: documentScope,
      instance: office.officeWorkspaceInstance
    };
    if (session.state.connection === 'revoked') return;
    const selected = tabs.tabs.find((tab) => tab.key === tabs.active);
    if (selected?.kind === 'document') void office.openOfficePreview(selected.file);
  }, [
    documentScope,
    office.officeCollaborationKey,
    office.officeWorkspaceInstance,
    office.openOfficePreview,
    tabs.restored,
    tabs.tabs,
    tabs.active,
    session.state.connection
  ]);
  const hasActiveDocument = tabs.tabs.some(
    (tab) => tab.key === tabs.active && tab.kind === 'document'
  );
  useEffect(() => {
    if (!hasActiveDocument) office.cancelPendingOfficeOpen();
  }, [tabs.active, hasActiveDocument, office.cancelPendingOfficeOpen]);
  const latestTabs = useRef(tabs);
  latestTabs.current = tabs;
  // The KeeBot main tab is resident to the KeeBot home session window: entering
  // any other session retracts it silently (no closed record to restore from),
  // and its stored descriptor never restores into this scope in the first place.
  const keeHomeSessionId = keeHome.homeSessionId;
  useEffect(() => {
    if (!keeHomeSessionId || sessionId === keeHomeSessionId) return;
    if (!tabs.tabs.some((tab) => tab.kind === 'kee')) return;
    tabs.forget(['kee']);
  }, [keeHomeSessionId, sessionId, tabs.tabs, tabs.forget]);
  // The tool panel is scoped to the entered session: entering a session (or
  // its project) resets the panel to that session type's initial state —
  // a project session lands on its file workspace, a standalone one on an
  // empty strip, the resident agent's home window on its KeeBot tab. No tabs
  // from the previously visited session survive the switch. Wait for the
  // session record so a project session is never reset twice (once blind).
  // Draft states have no session record: the compose draft bound to a project
  // (?project=…&compose=1) is a project panel too — its stored scope otherwise
  // replays stale tabs (资料/市场) instead of the file workspace.
  const isKeeHomeSession = !remoteSession && Boolean(sessionId) && sessionId === keeHomeSessionId;
  const headerSession = session.state.session?.id === sessionId ? session.state.session : undefined;
  const enteredPanel = useRef<{ scope: string; kind: string } | null>(null);
  useEffect(() => {
    if (remoteSession) return;
    // The panel kind needs the session record: a project session must never
    // reset blind (twice) before its project is known.
    const detail = session.state.session?.id === sessionId ? session.state.session : undefined;
    const kind = isKeeHomeSession
      ? 'kee'
      : sessionId
        ? !detail
          ? null
          : detail.projectId
            ? 'project'
            : 'standalone'
        : projectId
          ? 'project'
          : 'standalone';
    if (!kind) return;
    const previous = enteredPanel.current;
    if (previous && previous.scope === draftScope && previous.kind === kind) return;
    enteredPanel.current = { scope: draftScope, kind };
    if (kind === 'project') {
      tabs.reset([]);
      if (sessionId) {
        tabs.openFilesContainer();
        return;
      }
      // A compose draft opens the file workspace only for a folder-bound
      // project; a plain project has no workspace to land on, so the strip
      // stays empty after the reset instead. The effect re-runs when the
      // session state settles and the guard skips that run, so the first
      // fetch stays the authority — apply it while this scope is still the
      // entered one rather than cancelling it on cleanup.
      void getProject(projectId!)
        .then(({ project }) => {
          const entered = enteredPanel.current;
          if (entered?.scope === draftScope && entered.kind === 'project' && project.localFolder) {
            tabs.openFilesContainer();
          }
        })
        .catch(() => {});
      return;
    }
    if (kind === 'kee') {
      tabs.reset([{ key: KEE_TAB_KEY, kind: 'kee', title: interfaceCopy('KeeBot') }]);
      return;
    }
    tabs.reset([]);
  }, [
    sessionId,
    remoteSession,
    isKeeHomeSession,
    session.state,
    tabs.reset,
    tabs.openFilesContainer,
    projectId,
    draftScope
  ]);
  // Undefined outside a unified-workspace host: standalone renders stay foreground.
  const desktopWindow = useDesktopWindow();
  // A hidden/inactive surface never accepts delivered tabs: queued requests
  // consumed here would surface as tabs "growing by themselves" when the user
  // next visits this session. The host drops the request; the rail's own
  // surface (home/capabilities) renders the market for its own route instead.
  const workspaceInactive = desktopWindow?.foreground === false;
  // Derived read for the rail highlight: the selected tab only counts when it
  // is one of the session window's main tabs.
  const activeWorkspaceTab = tabs.tabs.find((tab) => tab.key === tabs.active);
  const activeMainTab =
    activeWorkspaceTab &&
    (activeWorkspaceTab.kind === 'market' ||
      activeWorkspaceTab.kind === 'materials' ||
      activeWorkspaceTab.kind === 'project-details' ||
      activeWorkspaceTab.kind === 'settings' ||
      activeWorkspaceTab.kind === 'kee')
      ? activeWorkspaceTab.kind
      : null;
  const mainTabHost = useMemo(
    () => ({
      tabs: tabs.tabs,
      activeMainTab,
      foreground: !workspaceInactive,
      sessionId,
      open: (tab: SessionTab) => {
        if (workspaceInactive) return;
        tabs.open(tab);
      },
      patchTab: tabs.patchTab,
      close: tabs.close
    }),
    [tabs, workspaceInactive, activeMainTab, sessionId]
  );
  // The session window fulfills the workspace's main-tab open requests (rail
  // capability market, retired /projects and /market deep links) as its own tabs.
  useWorkspaceMainTabHost(mainTabHost);
  // Draft tabs move with the accepted conversation. Bind them to its real host ID.
  const boundInteractions = useMemo(() => new Set<string>(), [workspaceScope]);
  const [bindingError, setBindingError] = useState('');
  useBrowserActivityNavigation({
    sessionId,
    enabled: !remoteSession && (!sessionId || session.state.connection === 'live'),
    search: location.search,
    visit: location.key,
    open: tabs.open,
    onError: setBindingError
  });
  useEffect(() => {
    setBindingError('');
    if (!sessionId || remoteSession || session.state.connection !== 'live') return;
    let active = true;
    for (const tab of tabs.tabs) {
      if (tab.kind !== 'interaction-resource' || boundInteractions.has(tab.resourceId)) continue;
      const id = tab.resourceId;
      void interactionsApi.associateSession(id, sessionId).then(
        () => {
          boundInteractions.add(id);
        },
        (error) => {
          if (active)
            setBindingError(
              error instanceof Error ? error.message : interfaceCopy('会话网页绑定失败')
            );
        }
      );
    }
    return () => {
      active = false;
    };
  }, [sessionId, remoteSession, session.state.connection, boundInteractions, tabs.tabs]);

  const latestOffice = useRef(office);
  latestOffice.current = office;
  const { open: openTab, openTool, close: closeTab, hideIfActive } = tabs;
  useEffect(() => {
    const comparison = repositoryComparisonFromSearch(location.search);
    if (comparison) {
      openTab(repositoryComparisonTab(comparison));
      const search = new URLSearchParams(location.search);
      search.delete('comparison');
      navigate({ pathname: location.pathname, search: search.toString() }, { replace: true });
      return;
    }
    const reference = repositoryReviewFromSearch(location.search);
    if (reference) {
      openTab(repositoryReviewTab(reference));
      const search = new URLSearchParams(location.search);
      search.delete('review');
      navigate({ pathname: location.pathname, search: search.toString() }, { replace: true });
      return;
    }
    // Post-create landing intent: a folder-bound project opens its files container
    // once, then the intent leaves the address like every other entry parameter.
    if (!projectId || new URLSearchParams(location.search).get('files') !== '1') return;
    latestTabs.current.openFilesContainer();
    const search = new URLSearchParams(location.search);
    search.delete('files');
    navigate({ pathname: location.pathname, search: search.toString() }, { replace: true });
  }, [location.pathname, location.search, navigate, openTab, projectId]);
  const [openDocument, setOpenDocument] = useState<WorkspaceTabOpenOptions>();
  const officeOpenPlacement = useRef<
    { file: PreviewFile; options?: WorkspaceTabOpenOptions } | undefined
  >(undefined);
  useEffect(() => setOpenDocument(undefined), [workspaceScope]);
  const workspaceGuards = useWorkspaceGuards();
  const pendingProjectChange = useRef<AbortController | null>(null);
  const currentProjectId = session.state.session?.projectId;
  useEffect(
    () => () => pendingProjectChange.current?.abort(),
    [openTab, sessionId, currentProjectId]
  );
  const fileOwner = authStatus === 'authenticated' ? authSubjectId(user) : undefined;
  const readerScope = JSON.stringify([fileOwner, workspaceScope, session.state.policyRevision]);
  const [reader, setReader] = useState<{
    scope: string;
    file?: ArtifactReference;
    projectFile?: ProjectFileRevision;
  }>();
  useEffect(() => setReader(undefined), [readerScope]);
  const projectOpen = useMemo(() => {
    const openProjectFile: ProjectFileHost['openProjectFile'] = (id, path, options) => {
      pendingProjectChange.current?.abort();
      if (
        mobile &&
        !remoteSession &&
        sessionId &&
        currentProjectId === id &&
        options?.revision &&
        fileOwner
      ) {
        setReader({
          scope: readerScope,
          projectFile: { projectId: id, path, ...options.revision }
        });
        return;
      }
      const preview = latestTabs.current.tabs.find(
        (tab) => tab.kind === 'project-file' && tab.preview
      );
      openTab(
        {
          key: projectFileTabKey(id, path, options?.revision),
          kind: 'project-file',
          projectId: id,
          path,
          title: path.split('/').at(-1) || path,
          ...(options?.preview ? { preview: true } : {}),
          ...(options?.revision ? { revision: options.revision } : {})
        },
        {
          replacePreviewKey:
            options?.preview && preview && workspaceGuards.canReplacePreview(preview.key)
              ? preview.key
              : undefined
        }
      );
    };
    const openGit = (projectId: string, focus?: { path: string; staged: boolean }) => {
      pendingProjectChange.current?.abort();
      openTab({
        key: `git:${projectId}`,
        kind: 'git',
        projectId,
        title: interfaceCopy('项目变更'),
        ...(focus ? { focus } : {})
      });
    };
    return {
      openProjectFile,
      openProjectChange: (projectId: string, path: string) => {
        pendingProjectChange.current?.abort();
        const request = new AbortController();
        pendingProjectChange.current = request;
        void getProjectWorkspace(projectId, request.signal)
          .then(
            ({ status }) => {
              if (request.signal.aborted) return;
              const entry =
                status.exitCode === 0 &&
                projectWorkspaceChanges(status).find((entry) => entry.path === path);
              if (entry && (entry.conflicted || entry.unstaged || entry.staged))
                openGit(projectId, {
                  path,
                  staged: entry.staged && !entry.unstaged && !entry.conflicted
                });
              else openProjectFile(projectId, path, { preview: true });
            },
            () => {
              if (!request.signal.aborted) openProjectFile(projectId, path, { preview: true });
            }
          )
          .finally(() => {
            if (pendingProjectChange.current === request) pendingProjectChange.current = null;
          });
      },
      openProjectReference: (id: string, materialId: string, title: string) =>
        openTab({
          key: `project-reference:${id}:${materialId}`,
          kind: 'project-reference',
          projectId: id,
          materialId,
          title
        }),
      openProjectFiles: (id: string) =>
        openTab({
          key: `project-files:${id}`,
          kind: 'project-files',
          projectId: id,
          title:
            latestTabs.current.tabs.find(
              (tab) => tab.kind === 'project-files' && tab.projectId === id
            )?.title ?? interfaceCopy('文件')
        }),
      openGit,
      openEnvironment: (id: string) =>
        openTab({
          key: `project-environment:${id}`,
          kind: 'project-environment',
          projectId: id,
          title: interfaceCopy('项目依赖')
        }),
      openRepositoryComparison: (reference: RepositoryComparisonReference) =>
        openTab(repositoryComparisonTab(reference)),
      openRepositoryReview: (reference: RepositoryReviewReference) =>
        openTab(repositoryReviewTab(reference)),
      beforeFileChange: async (id: string, path: string) => {
        for (const tab of latestTabs.current.tabs)
          if (
            tab.kind === 'project-file' &&
            tab.projectId === id &&
            (!path || tab.path === path || tab.path.startsWith(path + '/')) &&
            !(await workspaceGuards.canClose(tab.key))
          )
            return false;
        return true;
      },
      fileMoved: (id: string, source: string, destination: string) =>
        latestTabs.current.moveProjectFiles(id, source, destination),
      fileRemoved: (id: string, path: string) =>
        latestTabs.current.closeMany(
          latestTabs.current.tabs
            .filter(
              (tab) =>
                tab.kind === 'project-file' &&
                tab.projectId === id &&
                (tab.path === path || tab.path.startsWith(path + '/'))
            )
            .map((tab) => tab.key)
        )
    };
  }, [
    openTab,
    workspaceGuards.canReplacePreview,
    workspaceGuards.canClose,
    mobile,
    remoteSession,
    sessionId,
    currentProjectId,
    readerScope,
    fileOwner
  ]);
  const setProjectFilesOpener = layout?.setProjectFilesOpener;
  useEffect(() => {
    setProjectFilesOpener?.((id, name) =>
      openTab({
        key: `project-files:${id}`,
        kind: 'project-files',
        projectId: id,
        title: interfaceCopy('{{v0}} · 文件', { v0: name })
      })
    );
    return () => setProjectFilesOpener?.(undefined);
  }, [setProjectFilesOpener, openTab]);
  const changesOpen = tabs.active === 'changes';
  // The card's own close button dismisses the CARD only — the tab (and the
  // panel, and the authoring configuration kept inside it) stays; reopening
  // from any entry point clears the dismissal.
  const [changesDismissed, setChangesDismissed] = useState(false);
  useEffect(() => setChangesDismissed(false), [workspaceScope]);
  // Any explicit re-entry into the changes tab (strip select, guide tool,
  // status chip) shows the card again; dismissing only hides it in place.
  useEffect(() => {
    if (changesOpen) setChangesDismissed(false);
  }, [changesOpen]);
  const setChangesOpen = useCallback(
    (open: boolean) => {
      if (open) {
        setChangesDismissed(false);
        openTool('changes');
      } else hideIfActive('changes');
    },
    [openTool, hideIfActive]
  );
  // The "+" popup's dispatch: the tool panel capability manifest declares every
  // main-tab entry and its appendable flag; the live tabs decide per click
  // whether the capability creates its main tab, appends a sub-tab, or focuses.
  const isCapabilityOpen = (entry: ToolPanelCapability) => {
    switch (entry.key) {
      case 'files':
        return Boolean(tabs.containers.editor);
      case 'terminal':
        return Boolean(tabs.containers.terminal);
      case 'browser':
        return Boolean(tabs.containers.browser);
      case 'agents':
        return tabs.tabs.some((tab) => tab.kind === 'market');
      case 'settings-models':
        return tabs.tabs.some((tab) => tab.kind === 'settings');
      default:
        return tabs.tabs.some((tab) => tab.kind === entry.key);
    }
  };
  const capabilityItems: WorkspaceCapabilityItem[] = TOOL_PANEL_CAPABILITIES.filter(
    (entry) =>
      (!entry.requiresSession || Boolean(sessionId)) &&
      (!entry.interactionResource || interactionResourcesAvailable) &&
      (entry.key !== 'terminal' || !user?.unavailableFeatures?.includes('userTerminals')) &&
      (entry.key !== 'whiteboard' || whiteboard.available)
  ).map((entry) => ({
    key: entry.key,
    label: entry.label,
    icon: entry.icon,
    group: entry.group,
    state: isCapabilityOpen(entry) ? (entry.appendable ? 'append' : 'open') : 'new'
  }));
  const openCapability = (key: string) => {
    if (workspaceInactive) return;
    switch (key) {
      case 'files':
        tabs.openFilesContainer();
        return;
      case 'terminal':
        // Appends go through the terminal container's own create popup; the
        // first terminal opens the guide whose launcher owns shell discovery.
        if (tabs.containers.terminal) {
          tabs.select(terminalContainerKey);
          window.dispatchEvent(new CustomEvent('keeco:terminal-create'));
        } else {
          office.cancelPendingOfficeOpen();
          tabs.newTab();
        }
        return;
      case 'browser':
        tabs.openBrowserTab();
        return;
      case 'changes':
        setChangesOpen(true);
        return;
      case 'goals':
      case 'participants':
      case 'fork':
        if (sessionId) openTool(key as 'goals' | 'participants' | 'fork');
        return;
      case 'collaboration':
      case 'computer':
        openTool(key as 'collaboration' | 'computer');
        return;
      case 'whiteboard':
        tabs.open({ key: 'whiteboard-library', kind: 'whiteboard', title: interfaceCopy('白板') });
        return;
      case 'market':
      case 'agents': {
        const existing = tabs.tabs.find((tab) => tab.kind === 'market');
        const category =
          key === 'agents' ? 'agents' : (existing?.category ?? MARKET_CATEGORY_DEFAULT);
        tabs.open({
          key: MARKET_TAB_KEY,
          kind: 'market',
          title: interfaceCopy('能力市场'),
          category,
          categoryVersion: (existing?.categoryVersion ?? 0) + 1
        });
        return;
      }
      case 'materials': {
        const existing = tabs.tabs.find((tab) => tab.kind === 'materials');
        tabs.open({
          key: MATERIALS_TAB_KEY,
          kind: 'materials',
          title: interfaceCopy('资料'),
          section: existing?.section ?? MATERIALS_SECTION_DEFAULT
        });
        return;
      }
      case 'project-details': {
        const existing = tabs.tabs.find((tab) => tab.kind === 'project-details');
        tabs.open({
          key: PROJECT_DETAILS_TAB_KEY,
          kind: 'project-details',
          title: interfaceCopy('项目详情'),
          ...(existing?.projectId ? { projectId: existing.projectId } : {}),
          ...(existing?.tab ? { tab: existing.tab } : {})
        });
        return;
      }
      case 'settings':
      case 'settings-models': {
        const existing = tabs.tabs.find((tab) => tab.kind === 'settings');
        const address = key === 'settings-models' ? '/settings/models' : existing?.address;
        tabs.open({
          key: SETTINGS_TAB_KEY,
          kind: 'settings',
          title: interfaceCopy('设置'),
          ...(address ? { address } : {})
        });
        return;
      }
      case 'kee': {
        const existing = tabs.tabs.find((tab) => tab.kind === 'kee');
        tabs.open({
          key: KEE_TAB_KEY,
          kind: 'kee',
          title: interfaceCopy('KeeBot'),
          ...(existing?.view ? { view: existing.view } : {})
        });
        return;
      }
    }
  };
  const activeDocumentTab = office.officeFile ? documentTabKey(office.officeFile) : undefined;
  const officeActivation = JSON.stringify([
    documentScope,
    activeDocumentTab,
    office.officeOpenRevision,
    office.officePreviewOpen,
    session.state.connection === 'revoked'
  ]);
  // A newly mounted page may inherit an already-open provider. Its existing
  // preview is a baseline, not a new request to replace the restored active tab.
  const consumedOfficeActivation = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (office.officeCollaborationKey !== documentScope) return;
    // Callback refreshes are not new open requests. In particular, replaying
    // this effect must not replace a start tab or reopen a collapsed workspace.
    if (consumedOfficeActivation.current === officeActivation) return;
    const inherited =
      consumedOfficeActivation.current === undefined &&
      tabs.tabs.some((tab) => tab.kind === 'document' && tab.key === activeDocumentTab);
    consumedOfficeActivation.current = officeActivation;
    if (!office.officeFile || inherited) return;
    if (office.officePreviewOpen && session.state.connection !== 'revoked') {
      const placement = officeOpenPlacement.current;
      officeOpenPlacement.current = undefined;
      const fromRequest =
        placement &&
        ((placement.file.documentId &&
          placement.file.documentId === office.officeFile.documentId) ||
          (placement.file.attachmentId &&
            placement.file.attachmentId === office.officeFile.attachmentId));
      openTab(
        {
          key: documentTabKey(office.officeFile),
          kind: 'document',
          title: office.officeFile.name,
          file: office.officeFile
        },
        fromRequest ? placement.options : undefined
      );
    } else closeTab(documentTabKey(office.officeFile));
  }, [
    office.officePreviewOpen,
    office.officeFile,
    office.officeOpenRevision,
    office.officeCollaborationKey,
    documentScope,
    activeDocumentTab,
    officeActivation,
    openTab,
    closeTab,
    session.state.connection
  ]);
  const openFileEntry = useCallback(
    async (entry: FileEntry, options?: WorkspaceTabOpenOptions) => {
      if (
        entry.kind === 'folder' ||
        session.state.connection === 'revoked' ||
        (options?.replaceTab && !tabs.isTargetCurrent(options.replaceTab))
      )
        return false;
      if (filePreviewPresentation(entry).office) {
        const file = {
          name: entry.name,
          documentId: entry.kind === 'document' ? entry.id : undefined,
          attachmentId: entry.kind === 'attachment' ? entry.id : undefined
        };
        const request = { file, options };
        officeOpenPlacement.current = request;
        const opened = await office.openOfficePreview(file);
        if (!opened && officeOpenPlacement.current === request)
          officeOpenPlacement.current = undefined;
        return opened;
      }
      openTab({ key: fileEntryKey(entry), kind: 'file', title: entry.name, entry }, options);
      return true;
    },
    [office.openOfficePreview, openTab, session.state.connection, tabs.isTargetCurrent]
  );
  const consumedDocumentLink = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!user || (!requestedDocumentId && !requestedAttachmentId)) return;
    const link = JSON.stringify([
      documentScope,
      location.key,
      requestedDocumentId,
      requestedAttachmentId
    ]);
    if (consumedDocumentLink.current === link || consumedWorkspaceDocumentLink(link)) return;
    const controller = new AbortController();
    void apiQuery<FileEntry>('/api/v1/files/entry', {
      query: {
        kind: requestedDocumentId ? 'document' : 'attachment',
        id: requestedDocumentId || requestedAttachmentId
      },
      signal: controller.signal
    })
      .then(async (entry) => {
        if (controller.signal.aborted) return;
        if ((await openFileEntry(entry)) !== false && !controller.signal.aborted) {
          consumedDocumentLink.current = link;
          consumeWorkspaceDocumentLink(link);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setDocumentOpenError('无法打开这份文档，请检查文件权限后重试。');
      });
    return () => controller.abort();
  }, [
    user?.id,
    user?.tenantId,
    documentScope,
    location.key,
    requestedDocumentId,
    requestedAttachmentId,
    openFileEntry
  ]);
  const selectTab = async (key: string) => {
    if (!tabs.isCurrent()) return false;
    // Container placeholders never appear in the flat projection; selecting one
    // maps onto the container's own nested selection.
    if (key === editorContainerKey || key === browserContainerKey || key === terminalContainerKey) {
      tabs.select(key);
      return true;
    }
    const tab = latestTabs.current.tabs.find((item) => item.key === key);
    if (!tab) return false;
    if (tab.kind !== 'document') office.cancelPendingOfficeOpen();
    if (tab.kind === 'document' && (await office.openOfficePreview(tab.file)) === false)
      return false;
    if (!tabs.isCurrent()) return false;
    tabs.select(key);
    return true;
  };
  const reopeningTab = useRef<object | null>(null);
  const reopenClosedTab = async () => {
    const entry = tabs.lastClosed;
    if (!entry || reopeningTab.current === tabs.scopeToken || !tabs.isCurrent()) return;
    reopeningTab.current = tabs.scopeToken;
    try {
      if (
        entry.tab.kind === 'interaction-resource' &&
        entry.tab.resourceKind === 'browser' &&
        entry.tab.url
      ) {
        const resource = await interactionsApi.launch({
          kind: 'browser',
          url: entry.tab.url,
          ...(sessionId ? { sessionId } : {})
        });
        notifyBrowserPagesChanged();
        if (!tabs.isCurrent()) {
          await interactionsApi.stop(resource.resourceId, 'browser-restore-cancelled');
          return;
        }
        tabs.restoreClosed(
          entry,
          interactionResourceTab({ ...resource, url: resource.url ?? entry.tab.url })
        );
        return;
      }
      if (
        entry.tab.kind === 'document' &&
        (await office.openOfficePreview(entry.tab.file)) === false
      )
        return;
      if (tabs.isCurrent()) tabs.restoreClosed(entry);
    } catch (cause) {
      if (tabs.isCurrent())
        setDocumentOpenError(
          cause instanceof Error ? cause.message : interfaceCopy('标签页恢复失败')
        );
    } finally {
      if (reopeningTab.current === tabs.scopeToken) reopeningTab.current = null;
    }
  };
  const onWorkspaceKeyDown = (event: React.KeyboardEvent) => {
    if (mobile) return;
    if (
      (event.metaKey || event.ctrlKey) &&
      event.shiftKey &&
      event.key.toLowerCase() === 't' &&
      tabs.lastClosed
    ) {
      event.preventDefault();
      void reopenClosedTab();
    } else tabs.onKeyDown(event);
  };
  /** Nested containers close through a confirmation listing their sub pages. */
  const [containerClose, setContainerClose] = useState<{
    subTabs: SessionTab[];
    others: string[];
  }>();
  const closeSelectedTabs = async (keys: string[]) => {
    const containerKeys: string[] = keys.filter(
      (key: string) =>
        key === editorContainerKey || key === browserContainerKey || key === terminalContainerKey
    );
    if (containerKeys.length) {
      setContainerClose({
        subTabs: containerKeys.flatMap((key) => tabs.closeContainer(key)?.subTabs ?? []),
        // Every container placeholder leaves with its clearContainer call below;
        // treating one as a flat tab would close the shell but keep the contents.
        others: keys.filter(
          (key) =>
            key !== editorContainerKey &&
            key !== browserContainerKey &&
            key !== terminalContainerKey
        )
      });
      return false;
    }
    return closeSelectedTabsFlat(keys);
  };
  const confirmContainerClose = () => {
    const pending = containerClose;
    setContainerClose(undefined);
    if (!pending) return;
    if (pending.subTabs.length) void closeSelectedTabsFlat(pending.subTabs.map((tab) => tab.key));
    if (pending.others.length) void closeSelectedTabsFlat(pending.others);
  };
  const closeSelectedTabsFlat = async (keys: string[]) => {
    const approved = await approvedTabCloses(keys, async (key) => {
      if (!tabs.isCurrent() || !(await workspaceGuards.canClose(key))) return false;
      if (!tabs.isCurrent()) return false;
      const closing = latestTabs.current.tabs.find((tab) => tab.key === key);
      if (closing?.kind === 'resource') {
        const policy = workspaceResourcePolicy(closing.provider);
        if (!policy) return false;
        if (closing.provider === 'terminal') {
          // Optimistic close: the sub-tab disappears immediately and the kill
          // runs in the background (deduped, retried in closeTerminal). Only a
          // persistently failed kill — not a slow one — escalates to the
          // notice below with its own retry action.
          void policy.close(closing.resourceId).catch(() => {
            setTerminalCloseIssue({
              id: closing.resourceId,
              key: ++highlightNoticeSeq.current
            });
          });
          return true;
        }
        try {
          await policy.close(closing.resourceId);
        } catch (error) {
          setDocumentOpenError(
            error instanceof Error ? error.message : '资源结束尚未确认，请重试。'
          );
          return false;
        }
      }
      if (
        closing?.kind === 'interaction-resource' &&
        (closing.resourceKind === 'browser' || closing.desktop)
      ) {
        try {
          const result = await interactionsApi.stop(
            closing.resourceId,
            closing.desktop ? 'desktop-tab-closed' : 'browser-tab-closed'
          );
          if (!result.stopConfirmed)
            throw new Error(
              interfaceCopy(
                closing.desktop ? '桌面断开尚未确认，请重试。' : '浏览器关闭尚未确认，请重试。'
              )
            );
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 404)) {
            setDocumentOpenError(
              error instanceof Error
                ? error.message
                : interfaceCopy(closing.desktop ? '桌面断开尚未确认，请重试。' : '浏览器关闭失败')
            );
            return false;
          }
        }
      }
      return (
        closing?.kind !== 'document' ||
        (await office.canCloseOfficeDocument?.(closing.file)) !== false
      );
    });
    if (!tabs.isCurrent() || !approved.length) return false;
    // The user may have selected, hidden, opened or reordered tabs while saving.
    // Choose a neighbour from the current layout, never from the click-time snapshot.
    const current = latestTabs.current;
    const remaining = current.tabs.filter((tab) => !approved.includes(tab.key));
    const index = current.tabs.findIndex((tab) => tab.key === current.active);
    const next =
      current.tabs.slice(index + 1).find((tab) => !approved.includes(tab.key)) ?? remaining.at(-1);
    if (current.active && approved.includes(current.active) && next && !(await selectTab(next.key)))
      return false;
    if (!tabs.isCurrent()) return false;
    const currentOffice = latestOffice.current;
    const currentDocumentKey = currentOffice.officeFile && documentTabKey(currentOffice.officeFile);
    if (
      currentDocumentKey &&
      approved.includes(currentDocumentKey) &&
      !(current.active && approved.includes(current.active) && next?.kind === 'document')
    )
      currentOffice.closeOfficePreview();
    tabs.closeMany(approved);
    return approved.length === keys.length;
  };
  const closeSelectedTab = (key: string) => closeSelectedTabs([key]);
  const [highlightNotice, setHighlightNotice] = useState<
    { text: string; key: number } | undefined
  >();
  const highlightNoticeSeq = useRef(0);
  const retryTerminalClose = (id: string) => {
    const policy = workspaceResourcePolicy('terminal');
    if (!policy) {
      setTerminalCloseIssue(undefined);
      return;
    }
    void policy.close(id).then(
      () => setTerminalCloseIssue(undefined),
      () => setTerminalCloseIssue({ id, key: ++highlightNoticeSeq.current })
    );
  };
  const documentSplit = useDocumentSplit(
    !mobile && Boolean(tabs.active) && !tabs.full,
    'right',
    true,
    {
      ratio: tabs.ratio,
      onRatioChange: tabs.setRatio
    }
  );
  const [artifactPrefill, setArtifactPrefill] = useState<{
    text: string;
    key: number;
    sessionId: string;
    resourceReference: { resourceId: string; versionRef: string };
  }>();
  const [retryPrefill, setRetryPrefill] = useState<{
    text: string;
    key: number;
    sessionId: string;
    attachmentIds: string[];
  }>();
  // A queued message the composer is editing in place.
  const [queueEdit, setQueueEdit] = useState<{ inputId: string; key: number }>();
  useEffect(() => {
    if (creatorPrefill || artifactPrefill) setWorkspacePrefill(undefined);
  }, [creatorPrefill, artifactPrefill]);
  const openArtifactSnapshot = useCallback(
    async (resourceId: string, versionRef: string) => {
      openTab({
        key: 'artifact:' + resourceId + ':' + versionRef,
        kind: 'artifact',
        title: interfaceCopy('文件快照 · ') + versionRef,
        resourceId,
        versionRef
      });
    },
    [openTab]
  );
  const openLocalArtifact = useOpenSessionArtifact({
    sessionId: sessionId ?? undefined,
    scope: workspaceScope,
    revoked: session.state.connection === 'revoked',
    isCurrent: tabs.isCurrent,
    openDocument: office.openOfficePreview,
    openSnapshot: openArtifactSnapshot,
    onError: setDocumentOpenError
  });
  const openReadOnlyArtifact = useCallback(
    (resourceId: string, versionRef: string) => {
      setReader({ scope: readerScope, file: { resourceId, versionRef } });
    },
    [readerScope]
  );
  const openArtifact = remoteSession || mobile ? openReadOnlyArtifact : openLocalArtifact;
  // 交互面板标记的目标（§12.3）：等待随下一次补充（steer）发送；同一观察
  // 重复标记同一目标时替换（更新说明），上限 16 条（与服务端一致）。
  const [pendingAnnotations, setPendingAnnotations] = useState<SessionTargetAnnotationMark[]>([]);
  const addPendingAnnotation = useCallback((mark: SessionTargetAnnotationMark) => {
    setPendingAnnotations((prior) => {
      const key = (entry: SessionTargetAnnotationMark) =>
        `${entry.resourceId}:${entry.observationId}:${entry.targetRef}`;
      const next = [...prior.filter((entry) => key(entry) !== key(mark)), mark];
      return next.length > 16 ? next.slice(next.length - 16) : next;
    });
  }, []);
  const activeSession = useRef(sessionId);
  activeSession.current = sessionId;
  const [recoveryRequest, setRecoveryRequest] =
    useState<Parameters<typeof recoverSessionConversation>[1]>();
  const [recovering, setRecovering] = useState(false);
  const recoveryInFlight = useRef(false);
  const [recoveryError, setRecoveryError] = useState<string>();
  const [branching, setBranching] = useState<string>();
  const [branchError, setBranchError] = useState<string>();
  // A retry after a lost acknowledgement reuses the token, so it lands on the same fork.
  const branchIntent = useRef<{
    key: string;
    body: Parameters<typeof forkSession>[1];
  } | null>(null);
  useEffect(() => {
    setHighlightNotice(undefined);
    setArtifactPrefill(undefined);
    setBranching(undefined);
    setBranchError(undefined);
    setRecoveryRequest(undefined);
    setRecoveryError(undefined);
    setRecovering(false);
  }, [sessionId]);
  const state = session.state;
  const connectionRevoked = state.connection === 'revoked';
  const [chosenAttempts, setChosenAttempts] = useState<Record<string, string>>({});
  const members = useMemo(() => sessionAgentMembers(Object.values(state.items)), [state.items]);
  const trackDeliveries =
    (!!remoteSession || !user?.unavailableFeatures?.includes('sessionResourceDeliveries')) &&
    !!fileOwner &&
    !!sessionId &&
    state.status === 'ready' &&
    state.session?.id === sessionId &&
    !connectionRevoked;
  const deliveries = useSessionDeliveries(readerScope, sessionId, trackDeliveries, true);
  useEffect(() => {
    if (!connectionRevoked) return;
    setReader(undefined);
    void queryClient.resetQueries({
      queryKey: sessionDeliveriesKey(readerScope, sessionId),
      exact: true
    });
  }, [connectionRevoked, queryClient, readerScope, sessionId]);
  const linkedRevisions = useMemo(
    () =>
      Object.values(state.items)
        .filter((item) => item.kind === 'resource_notice' || item.kind === 'artifact_version')
        .map((item) => [item.itemId, item.revision]),
    [state.items]
  );
  const deliveryChanges = JSON.stringify(linkedRevisions);
  const previousDeliveryChanges = useRef({ scope: readerScope, changes: deliveryChanges });
  useEffect(() => {
    const previous = previousDeliveryChanges.current;
    previousDeliveryChanges.current = { scope: readerScope, changes: deliveryChanges };
    if (trackDeliveries && previous.scope === readerScope && previous.changes !== deliveryChanges) {
      void queryClient.invalidateQueries({
        queryKey: sessionDeliveriesKey(readerScope, sessionId),
        exact: true
      });
    }
  }, [deliveryChanges, queryClient, readerScope, sessionId, trackDeliveries]);
  const timelineDeliveries = connectionRevoked
    ? []
    : trackDeliveries
      ? deliveries.data?.links
      : undefined;
  const mainConversation = useMemo(() => coordinatorView(state, members), [state, members]);
  const mainItems = useMemo(
    () => orderedItems(mainConversation),
    [mainConversation.items, mainConversation.itemOrder, mainConversation.inputs]
  );
  // The status row summarizes the main conversation: its current checklist and its members.
  const openStatusBrowserResource =
    interactionResourcesAvailable && sessionId && !remoteSession && state.connection === 'live'
      ? async (resourceId: string) => {
          const { resources } = await interactionsApi.listResources('browser', sessionId);
          const resource = resources.find((row) => row.resourceId === resourceId);
          if (!tabs.isCurrent() || !resource)
            throw Error(interfaceCopy('本次运行的网页已不可用。'));
          tabs.open(interactionResourceTab(resource));
        }
      : undefined;
  const statusPlan = useMemo(() => planStatus(mainItems, liveRunId), [mainItems, liveRunId]);
  const statusMembers = useMemo(
    () => memberActivityRows(members, state, user),
    [members, state.items, user, i18n.language]
  );
  const statusTasks = useMemo(() => collaborationActivities(mainItems), [mainItems, i18n.language]);
  // Each plugin the main conversation's runs assembled, with how it stands in the session.
  const statusCalls = useMemo(() => latestStatusCalls(mainItems), [mainItems]);
  const statusPlugins = useMemo(() => sessionPluginRows(mainItems), [mainItems]);
  // The task tab lists every delegation, the members' included, with what each one waits for.
  const allItems = useMemo(() => orderedItems(state), [state.items, state.itemOrder, state.inputs]);
  const statusDelegations = useMemo(
    () => collaborationActivities(allItems).length,
    [allItems, i18n.language]
  );
  const canOpenMembers =
    members.length > 0 && state.session?.id === sessionId && state.connection !== 'revoked';
  const openMember = useCallback(
    (memberKey: string, title: string) => {
      const previous = tabs.tabs.find(
        (t) =>
          t.kind === 'session-agent' &&
          members.some((m) => m.item.itemId === t.memberKey && m.participantKey === memberKey)
      );
      tabs.open(
        previous ?? {
          key: 'session-agent:' + memberKey,
          kind: 'session-agent',
          memberKey,
          title
        },
        { full: mobile }
      );
    },
    [tabs.tabs, tabs.open, members, mobile]
  );
  // Titles also change by agent or by another member; the history list follows.
  const shownTitle = useRef<{ id: string; title: string; historyRequested: boolean } | null>(null);
  const observedSessionId = state.session?.id;
  const observedTitle = state.session?.title;
  const observedProjectId = remoteSession ? null : state.session?.projectId;
  const refreshSession = session.refresh;
  useEffect(() => {
    const changed = (event: Event) => {
      if ((event as CustomEvent<{ sessionId: string }>).detail?.sessionId === sessionId)
        void refreshSession();
    };
    window.addEventListener('keeco-session-project-changed', changed);
    window.addEventListener('keeco-session-metadata-changed', changed);
    return () => {
      window.removeEventListener('keeco-session-project-changed', changed);
      window.removeEventListener('keeco-session-metadata-changed', changed);
    };
  }, [sessionId, refreshSession]);
  const refreshHistory = layout?.refreshHistory;
  const deniedHistory = useRef<string | null>(null);
  useEffect(() => {
    if (state.connection !== 'revoked') {
      deniedHistory.current = null;
      return;
    }
    shownTitle.current = null;
    if (deniedHistory.current === workspaceScope) return;
    deniedHistory.current = workspaceScope;
    if (!remoteSession) refreshHistory?.();
  }, [state.connection, remoteSession, refreshHistory, workspaceScope]);
  const recentHistory = layout?.recentHistory;
  useEffect(() => {
    if (observedSessionId === undefined || observedTitle === undefined) return;
    const prior = shownTitle.current;
    const sameTitle = prior?.id === observedSessionId && prior.title === observedTitle;
    const historyRequested = sameTitle && prior.historyRequested;
    // The first snapshot may already contain a buffered rename. In that case
    // there is no visible title transition, but the earlier navigation read
    // can still be stale. Reconcile it once, including when it finishes later.
    const historyBehind =
      !remoteSession &&
      recentHistory &&
      !recentHistory.loading &&
      !recentHistory.error &&
      recentHistory.sessions.find((entry) => entry.id === observedSessionId)?.title !==
        observedTitle;
    const refresh =
      (prior?.id === observedSessionId && !sameTitle) || (historyBehind && !historyRequested);
    shownTitle.current = {
      id: observedSessionId,
      title: observedTitle,
      historyRequested: historyRequested || Boolean(refresh)
    };
    if (refresh) refreshHistory?.();
  }, [observedSessionId, observedTitle, recentHistory, refreshHistory, remoteSession]);
  const branch = async (from: BranchFrom) => {
    if (!sessionId || branching) return;
    const position = `${from.placement}:${from.inputSeq}`;
    const key = `${sessionId}:${position}`;
    setBranching(position);
    setBranchError(undefined);
    try {
      const body =
        branchIntent.current?.key === key
          ? branchIntent.current.body
          : {
              creationToken: (await createSessionDraft()).submissionToken,
              fromTurn: { inputSeq: from.inputSeq, placement: from.placement }
            };
      branchIntent.current = { key, body };
      const result = await forkSession(sessionId, body);
      branchIntent.current = null;
      if (activeSession.current !== sessionId) return;
      layout?.refreshHistory();
      navigate(
        `/session/${result.forkSessionId}`,
        from.placement === 'before' && from.text
          ? { state: { launchPrompt: from.text } }
          : undefined
      );
    } catch (cause) {
      const refused = cause instanceof ApiError && [400, 403, 404, 410].includes(cause.status);
      if (refused) branchIntent.current = null;
      if (activeSession.current === sessionId)
        setBranchError(
          refused && cause instanceof ApiError
            ? cause.message
            : from.placement === 'after'
              ? '分支创建结果待确认，请重试。'
              : '重新编辑未能开始，请重试。'
        );
    } finally {
      if (activeSession.current === sessionId) setBranching(undefined);
    }
  };
  const workflowExecutionId = workflowExecutionOf(state);
  const queuePresentation = useMemo(
    () => inputQueuePresentation(state),
    [state.items, state.inputs, state.session?.dispatchPaused]
  );
  // Appended messages wait for the running task; a paused task can no longer take them.
  const appendedInputs = useMemo(
    () => (state.session?.dispatchPaused ? [] : pendingSteers(state)),
    [state.inputs, state.session?.dispatchPaused]
  );
  const rejectedInputs = useMemo(
    () => state.inputs.filter((input) => input.status === 'rejected'),
    [state.inputs]
  );
  const queueWritable =
    !remoteSession &&
    state.session?.lifecycle === 'open' &&
    ['owner', 'editor'].includes(state.role ?? '');
  const referenceLink = useCallback(
    (text: string) => {
      if (!fileOwner) return;
      setRetryPrefill(undefined);
      setArtifactPrefill(undefined);
      setCreatorPrefill(undefined);
      setWorkspacePrefill({
        scope: workspaceScope,
        subject: fileOwner,
        text,
        key: createClientCorrelationToken(),
        oncePerNavigation: true
      });
    },
    [workspaceScope, fileOwner]
  );
  const queueVisible =
    queuePresentation.queued.length > 0 ||
    appendedInputs.length > 0 ||
    rejectedInputs.length > 0 ||
    Boolean(state.session?.dispatchPaused && queuePresentation.continuationPending);
  const artifacts = useMemo(() => artifactItems(state, allItems), [allItems]);
  const questions = useMemo(
    () => openQuestions(state, allItems),
    [allItems, state.session?.stopEpoch]
  );
  const rawApprovals = useMemo(() => pendingApprovals(allItems), [allItems, i18n.language]);
  const approvals = rawApprovals.length ? rawApprovals : EMPTY_APPROVALS;
  const approvalsByItemId = useMemo(() => {
    if (!approvals.length) return EMPTY_APPROVALS_BY_ITEM_ID;
    const grouped = new Map<string, ApprovalRequest[]>();
    for (const request of approvals) {
      const bucket = grouped.get(request.itemId);
      if (bucket) bucket.push(request);
      else grouped.set(request.itemId, [request]);
    }
    return grouped;
  }, [approvals]);
  const activity =
    approvals.length ||
    questions.some((item) => (item.payload as { blocking?: string } | null)?.blocking === 'run')
      ? 'waiting'
      : (liveSessionActivity(state.liveRun) ??
        (queuePresentation.queued.length
          ? 'queued'
          : hasPendingSessionInput(state)
            ? 'running'
            : null));
  const reportActiveSession = layout?.reportActiveSession;
  const activeSummary =
    mobile &&
    currentSession &&
    !remoteSession &&
    state.connection !== 'revoked' &&
    state.status !== 'error' &&
    !state.session?.externalHistoryOnly &&
    state.session?.lifecycle !== 'tombstoned'
      ? (state.session ?? undefined)
      : undefined;
  useEffect(() => {
    reportActiveSession?.(
      observedSessionId
        ? { id: observedSessionId, projectId: observedProjectId, activity, summary: activeSummary }
        : null
    );
    return () => reportActiveSession?.(null);
  }, [observedSessionId, observedProjectId, activity, activeSummary, reportActiveSession]);
  const authoring = {
    identity: user && !remoteSession ? JSON.stringify([user.tenantId, authSubjectId(user)]) : null,
    sessionId: currentSession ? sessionId : undefined,
    enabled:
      !remoteSession &&
      !!authSubjectId(user) &&
      !user?.unavailableFeatures?.includes('sessionAuthoring') &&
      state.connection !== 'revoked' &&
      (!sessionId || (currentSession && state.role === 'owner')),
    inputs: currentSession ? state.inputs : [],
    items: currentSession ? state.items : undefined,
    toolActivity: contributionUI.toolActivity,
    hasOtherInteraction: questions.length > 0 || approvals.length > 0
  };
  const creators = useSessionCreators(authoring);
  const optimizers = useSessionOptimizations(authoring);

  const canViewAuthoring =
    !remoteSession && Boolean(user) && state.connection !== 'revoked' && state.role === 'owner';
  const hasAuthoring =
    canViewAuthoring && (creators.creations.length > 0 || optimizers.jobs.length > 0);
  const authoringReady =
    canViewAuthoring && state.status === 'ready' && state.session?.id === sessionId;
  const progress = useSessionProgressNotices({
    scope: workspaceScope,
    creations: creators.creations,
    creationsLoaded: authoringReady && creators.loaded,
    optimizations: optimizers.jobs,
    optimizationsLoaded: authoringReady && optimizers.loaded
  });
  const progressNotices = progress.notices.filter((notice) => notice.file || canViewAuthoring);
  useGeneratedOfficeNotice({
    sessionId: remoteSession ? undefined : sessionId,
    scope: workspaceScope,
    state,
    artifacts,
    isCurrent: tabs.isCurrent,
    onGenerated: progress.addOffice
  });

  const answer = async (answers: { item: SessionItemView; answer: string }[]) => {
    const payload = answers.map(({ item, answer }) => ({
      questionId: (item.payload as { questionId?: string } | null)?.questionId,
      answer
    }));
    if (!sessionId || payload.some((a) => !a.questionId))
      throw new Error('问题已失效，请刷新后重试。');
    await answerSessionQuestions(sessionId, payload as { questionId: string; answer: string }[]);
    await session.refresh();
  };
  const remoteActions = liveRemoteActions(remoteSession, state);
  const canRespondApproval = !remoteSession || remoteActions.includes('approval.respond');
  const decideApproval = async (
    runId: string,
    callId: string,
    requestDigest: string,
    decision: 'approved' | 'rejected' | 'task',
    offerDigest?: string
  ) => {
    if (!canRespondApproval || (remoteSession && decision === 'task'))
      throw new Error(interfaceCopy('请在对方设备上处理审批。'));
    // A failure (stale digest, already-decided, run ended) surfaces through
    // refresh: the item payload then carries the durable truth.
    try {
      await decideRunApproval(runId, callId, {
        requestDigest,
        decision,
        ...(!remoteSession ? { offerDigest } : {})
      });
      if (remoteSession && mobile)
        setHighlightNotice({
          text: interfaceCopy(decision === 'rejected' ? '已拒绝本次请求' : '已提交本次决定'),
          key: ++highlightNoticeSeq.current
        });
    } finally {
      await session.refresh();
    }
  };
  const interactionHandlersRef = useRef({ answer, decideApproval, questions });
  useLayoutEffect(() => {
    interactionHandlersRef.current = { answer, decideApproval, questions };
  });
  const remoteAccess = state.session?.remoteAccess;
  const canRenderInteraction = Boolean(user) && !connectionRevoked;
  const renderApprovalInteraction = useCallback(
    (pendingCallApprovals: readonly ApprovalRequest[]) => {
      if (!canRenderInteraction || !canRespondApproval || !pendingCallApprovals.length) return null;
      return (
        <InteractionDock
          presentation="inline"
          questions={EMPTY_QUESTIONS}
          approvals={[...pendingCallApprovals]}
          allowTaskPermission={!remoteSession}
          onAnswer={(answers) => interactionHandlersRef.current.answer(answers)}
          onDecideApproval={(request, decision, offerDigest) =>
            interactionHandlersRef.current.decideApproval(
              request.runId,
              request.callId,
              request.requestDigest,
              decision,
              offerDigest
            )
          }
        />
      );
    },
    [canRenderInteraction, canRespondApproval, remoteSession]
  );
  const timelineCollaboration = useMemo(
    () => (canOpenMembers ? { members, onOpen: openMember } : undefined),
    [canOpenMembers, members, openMember]
  );
  const panelJumpDone = useRef('');
  useEffect(() => {
    const panel = new URLSearchParams(location.search).get('panel');
    if (!state.session || (panel !== 'goals' && panel !== 'participants')) return;
    if (remoteSession || (panel === 'goals' ? !goalsAvailable : localMobile)) return;
    const key = `${sessionId}:${location.key}`;
    if (panelJumpDone.current === key) return;
    panelJumpDone.current = key;
    openTool(panel);
  }, [
    sessionId,
    location.key,
    location.search,
    state.session,
    openTool,
    remoteSession,
    goalsAvailable,
    localMobile
  ]);
  useEffect(() => {
    if (!highlightNotice) return;
    const timer = window.setTimeout(() => setHighlightNotice(undefined), 6000);
    return () => window.clearTimeout(timer);
  }, [highlightNotice]);
  const sourceJumpDone = useRef('');
  useEffect(() => {
    const query = new URLSearchParams(location.search);
    const itemId = query.get('highlightItem');
    const resourceId = query.get('highlightResource'),
      versionRef = query.get('highlightVersion');
    const key = sessionId + location.search;
    if (sourceJumpDone.current === key || !state.session) return;
    if (resourceId && versionRef) {
      openArtifact(resourceId, versionRef, 'snapshot');
      sourceJumpDone.current = key;
      return;
    }
    if (!itemId) return;
    const timer = window.setTimeout(() => {
      if (revealHighlightSource(itemId)) {
        sourceJumpDone.current = key;
        return;
      }
      if (session.hasOlder) {
        if (!session.loadingOlder && !session.olderHistoryFailed) void session.loadOlder();
      } else {
        sourceJumpDone.current = key;
        setHighlightNotice({ text: '来源当前不可见或已删除。', key: ++highlightNoticeSeq.current });
      }
    }, 100);
    return () => window.clearTimeout(timer);
  }, [
    sessionId,
    location.search,
    state.items,
    state.session,
    session.hasOlder,
    session.loadingOlder,
    session.olderHistoryFailed,
    session.loadOlder
  ]);
  const referenceArtifact = (resourceReference: { resourceId: string; versionRef: string }) => {
    if (!sessionId) return;
    setCreatorPrefill(undefined);
    setArtifactPrefill((prior) => ({
      text: '基于这份文件的所选版本：',
      key: (prior?.key ?? 0) + 1,
      sessionId,
      resourceReference
    }));
    tabs.hide();
  };
  const renderTab = (tab: SessionTab, actionsContainer: HTMLElement | null) => {
    if (state.connection === 'revoked')
      return <p className="sess-muted">{interfaceCopy('会话访问权限已失效')}</p>;
    if (
      (tab.kind === 'goals' && !goalsAvailable) ||
      (localMobile &&
        ['git', 'project-files', 'participants', 'fork', 'changes'].includes(tab.kind))
    )
      return (
        <div className="sess-side-content">
          <StatusNotice as="p" tone="info" role="status">
            {interfaceCopy('当前设备无法打开这个工具，请返回会话后重新选择。')}
          </StatusNotice>
          <ControlButton onClick={tabs.hide}>{interfaceCopy('返回会话')}</ControlButton>
        </div>
      );
    if (tab.kind === 'editor-container') {
      const editor = tabs.containers.editor;
      if (!editor) return null;
      return (
        <EditorContainerView
          container={editor}
          projectId={state.session?.projectId ?? projectId}
          renderTab={renderTab}
          scopeToken={tabs.scopeToken}
          onSelectSub={(key) => tabs.selectSub(key)}
          onCloseSub={(key) => void closeSelectedTab(key)}
          onReorderSub={tabs.reorderSub}
          setTree={tabs.setEditorTree}
          setTerminalPanel={tabs.setTerminalPanel}
        />
      );
    }
    if (tab.kind === 'browser-container') {
      const browser = tabs.containers.browser;
      if (!browser) return null;
      return (
        <BrowserContainerView
          container={browser}
          renderTab={renderTab}
          scopeToken={tabs.scopeToken}
          compact={mobile}
          onSelectSub={(key) => tabs.selectSub(key)}
          onCloseSub={(key) => void closeSelectedTab(key)}
          onReorderSub={tabs.reorderSub}
          onNewBrowserTab={() => tabs.openBrowserTab()}
        />
      );
    }
    if (tab.kind === 'terminal-container') {
      const terminal = tabs.containers.terminal;
      if (!terminal) return null;
      return (
        <TerminalContainerView
          container={terminal}
          sessionId={sessionId}
          projectId={state.session?.projectId ?? projectId}
          renderTab={renderTab}
          scopeToken={tabs.scopeToken}
          onSelectSub={(key) => tabs.selectSub(key)}
          onCloseSub={(key) => void closeSelectedTab(key)}
          onReorderSub={tabs.reorderSub}
          onOpenResource={(resource) => {
            // Refusing an inactive workspace also cleans the just-created
            // terminal: the launcher closes it server-side on `false`.
            if (workspaceInactive) return false;
            tabs.open(resource);
            return true;
          }}
        />
      );
    }
    if (tab.kind === 'session-agent') {
      const groupKey =
        members.find((m) => m.item.itemId === tab.memberKey)?.participantKey ?? tab.memberKey;
      const attempts = members.filter((m) => m.participantKey === groupKey);
      const member =
        attempts.find((m) => m.item.itemId === chosenAttempts[groupKey]) ?? attempts.at(-1);
      if (!member)
        return (
          <div className="sess-side-content">
            <StatusNotice as="p" tone="info" role="status">
              {interfaceCopy('当前记录未包含该智能体。')}
            </StatusNotice>
            {session.hasOlder && (
              <ControlButton
                disabled={session.loadingOlder}
                loading={session.loadingOlder}
                onClick={() => void session.loadOlder()}
              >
                {interfaceCopy('加载更早记录')}
              </ControlButton>
            )}
          </div>
        );
      const failure = record(member.item.payload)?.failure;
      return (
        <div className="sess-member-conversation">
          {attempts.length > 1 && (
            <div className="sess-member-attempts">
              <label htmlFor={`member-attempt-${groupKey}`}>{interfaceCopy('执行记录')}</label>
              <Select
                id={`member-attempt-${groupKey}`}
                size="small"
                value={member.item.itemId}
                onChange={(selection) =>
                  setChosenAttempts((prior) => ({ ...prior, [groupKey]: selection }))
                }
                options={attempts.map((attempt, index) => ({
                  value: attempt.item.itemId,
                  label: interfaceCopy('第 {{v0}} 次 · {{v1}}', {
                    v0: index + 1,
                    v1: memberStatusLabel(attempt.state)
                  })
                }))}
              />
            </div>
          )}
          {failure && typeof record(failure)?.message === 'string' ? (
            <StatusNotice as="p" tone="error" role="status" className="sess-notice">
              {String(record(failure)?.message)}
            </StatusNotice>
          ) : null}
          <SessionTimeline
            key={member.item.itemId}
            connectionRequests={connectionRequests.requests}
            sessionKey={member.item.itemId}
            draft={false}
            state={memberConversation(state, member)}
            presentation="member"
            agentProfile={{ name: tab.title }}
            showForkOrigin={false}
            hasOlder={session.hasOlder}
            loadingOlder={session.loadingOlder}
            olderHistoryFailed={session.olderHistoryFailed}
            onLoadOlder={session.loadOlder}
            processDefinitions={contributionUI.processDefinitions}
            onSurfaceApplied={() => void session.refresh()}
            onOpenArtifact={session.state.connection === 'revoked' ? undefined : openArtifact}
          />
        </div>
      );
    }
    if (tab.kind === 'collaboration')
      // Every delegation with its prerequisites; the status row's capsule opens it.
      return (
        <div className="sess-side-content">
          <CollaborationTasks items={allItems} hasOlder={session.hasOlder} />
        </div>
      );
    if (tab.kind === 'resource')
      return (
        <WorkspaceResourceView
          tab={tab}
          onTitle={(title) => tabs.rename(tab.key, title)}
          onAsk={(text) => {
            setArtifactPrefill(undefined);
            setCreatorPrefill(undefined);
            setWorkspacePrefill({
              scope: workspaceScope,
              text,
              key: `business-use-${++creatorUseSequence.current}`
            });
            tabs.hide();
          }}
        />
      );
    if (tab.kind === 'plugin')
      return (
        <PluginWorkspaceSurface
          tab={tab}
          contributions={contributionUI.workspace}
          unavailable={
            <StatusNotice as="div" tone="warning" role="status">
              {interfaceCopy('视图暂不可用')}
            </StatusNotice>
          }
        />
      );
    if (tab.kind === 'whiteboard')
      return (
        <WhiteboardSurface
          boardId={tab.boardId}
          sessionId={sessionId}
          tabKey={tab.key}
          registerGuard={workspaceGuards.register}
          onOpen={(id, title) =>
            tabs.open({ key: `whiteboard:${id}`, kind: 'whiteboard', boardId: id, title })
          }
          onAsk={(text, files, attachmentIds) => {
            setArtifactPrefill(undefined);
            setCreatorPrefill(undefined);
            setWorkspacePrefill({
              scope: workspaceScope,
              text,
              files,
              attachmentIds,
              key: `whiteboard-use-${++creatorUseSequence.current}`
            });
            tabs.hide();
          }}
        />
      );
    if (tab.kind === 'project-files')
      return <ProjectFilesHome key={tab.projectId} projectId={tab.projectId} />;
    if (
      tab.kind === 'market' ||
      tab.kind === 'project-details' ||
      tab.kind === 'materials' ||
      tab.kind === 'settings' ||
      tab.kind === 'kee'
    )
      return (
        <WorkspaceMainTabView
          tab={tab}
          onCategoryChange={(category) =>
            tabs.patchTab(tab.key, (item) =>
              item.kind === 'market' ? { ...item, category } : item
            )
          }
          onDetailsTabChange={(next) =>
            tabs.patchTab(tab.key, (item) =>
              item.kind === 'project-details' ? { ...item, tab: next } : item
            )
          }
          onMaterialsSectionChange={(section) =>
            tabs.patchTab(tab.key, (item) =>
              item.kind === 'materials' ? { ...item, section } : item
            )
          }
          onKeeViewChange={(view) =>
            tabs.patchTab(tab.key, (item) => (item.kind === 'kee' ? { ...item, view } : item))
          }
          onUnavailable={() => latestTabs.current.close(tab.key)}
        />
      );
    if (tab.kind === 'project-reference')
      return (
        <ProjectReferencePreview
          key={tab.key}
          projectId={tab.projectId}
          materialId={tab.materialId}
        />
      );
    if (tab.kind === 'project-file')
      return tab.revision ? (
        <ProjectFileReader
          key={tab.key}
          projectId={tab.projectId}
          path={tab.path}
          revision={tab.revision}
        />
      ) : (
        <ProjectFileEditor
          projectId={tab.projectId}
          path={tab.path}
          tabKey={tab.key}
          actionsContainer={actionsContainer}
          registerGuard={workspaceGuards.register}
        />
      );
    if (tab.kind === 'git')
      return (
        <ProjectGitWorkspace
          projectId={tab.projectId}
          actionsContainer={actionsContainer}
          active={tabs.active === tab.key}
          focus={tab.focus}
        />
      );
    if (tab.kind === 'project-environment') return <ProjectEnvironment projectId={tab.projectId} />;
    if (tab.kind === 'repository-comparison')
      return <RepositoryComparisonWorkspace reference={tab.reference} />;
    if (tab.kind === 'repository-review')
      return <RepositoryReviewWorkspace reference={tab.reference} />;
    if (tab.kind === 'start') {
      const replaceTab = tabs.captureTarget(tab.key);
      const openFromGuide = (next: SessionTab) => tabs.open(next, { replaceTab });
      const selectedProject = state.session?.projectId ?? projectId;
      return (
        <SessionTabStart
          hasSession={Boolean(sessionId)}
          localMobile={localMobile}
          goalsAvailable={goalsAvailable}
          interactionResourcesAvailable={interactionResourcesAvailable}
          onOpen={(kind) => openTool(kind, { replaceTab })}
          onOpenFile={() => setOpenDocument({ replaceTab })}
          onOpenProjectFiles={
            selectedProject
              ? () =>
                  localMobile
                    ? layout?.beforeNavigate?.() !== false &&
                      navigate(projectManagementHref(selectedProject) + '&tab=files')
                    : openFromGuide({
                        key: `project-files:${selectedProject}`,
                        kind: 'project-files',
                        projectId: selectedProject,
                        title: interfaceCopy('文件')
                      })
              : undefined
          }
          onOpenProjectChanges={
            selectedProject
              ? () =>
                  openFromGuide({
                    key: `git:${selectedProject}`,
                    kind: 'git',
                    projectId: selectedProject,
                    title: interfaceCopy('项目变更')
                  })
              : undefined
          }
          onWhiteboard={
            whiteboard.available
              ? (create) =>
                  create
                    ? whiteboard.open()
                    : openFromGuide({
                        key: 'whiteboard-library',
                        kind: 'whiteboard',
                        title: interfaceCopy('白板')
                      })
              : undefined
          }
        >
          {!localMobile && (
            <WorkspaceResourceLaunchers
              target={{
                ...(sessionId ? { sessionId } : {}),
                ...((state.session?.projectId ?? projectId)
                  ? { projectId: (state.session?.projectId ?? projectId)! }
                  : {})
              }}
              onOpen={(tab) => {
                // Inactive-workspace refusal: the launcher then closes the
                // terminal it just created instead of leaving a surprise tab.
                if (workspaceInactive || !tabs.isTargetCurrent(replaceTab)) return false;
                openFromGuide(tab);
                return true;
              }}
            />
          )}
        </SessionTabStart>
      );
    }
    if (tab.kind === 'changes')
      return (
        <>
          <SessionChangesCard
            hidden={!changesOpen || changesDismissed}
            artifacts={artifacts}
            onOpenWorkingFile={() => {}}
            // The card's own close button dismisses the card in place: the tab
            // and the whole tool panel stay, and the authoring configuration
            // survives inside the (still mounted) card. Collapsing the panel
            // remains the pane header's job (hide).
            onClose={() => setChangesDismissed(true)}
            onOpen={(resourceId, versionRef, mode) => {
              openArtifact(resourceId, versionRef, mode);
            }}
          >
            {hasAuthoring ? (
              <SessionAuthoringPanel
                sessionId={sessionId}
                readOnly={state.session?.lifecycle !== 'open' || state.role !== 'owner'}
                creators={creators}
                optimizers={optimizers}
                onUse={(artifact) => {
                  if (!sessionId || !artifact.publication) return;
                  const agent =
                    artifact.kind === 'agent'
                      ? {
                          id: artifact.entityId,
                          name: localizedAssetField(artifact, 'name', i18n.language),
                          subtitle: localizedAssetField(artifact, 'summary', i18n.language)
                        }
                      : undefined;
                  saveSessionDraftAgent(user?.id, draftScope, agent);
                  setAgentSelection({ locationKey: location.key, agent });
                  void queryClient.invalidateQueries({ queryKey: queryKeys.selfSkills.skills });
                  setChangesOpen(false);
                  setArtifactPrefill(undefined);
                  setCreatorPrefill({
                    sessionId,
                    text: '',
                    key: `creator-use-${++creatorUseSequence.current}`,
                    clearSkillSelections: artifact.kind === 'agent',
                    ...(artifact.kind === 'skill'
                      ? {
                          skillReference: {
                            skillId: artifact.entityId,
                            revisionId: artifact.publication.revisionId,
                            name: localizedAssetField(artifact, 'name', i18n.language)
                          }
                        }
                      : {})
                  });
                }}
              />
            ) : null}
          </SessionChangesCard>
          {/* 收起面板（rail）不改变 dismissed 语义：stub 随面板重新展开而可见。 */}
          {changesDismissed ? (
            <ContentState
              layout="fill"
              title={interfaceCopy('产物与变更已收起')}
              actions={
                <ControlButton onClick={() => setChangesDismissed(false)}>
                  {interfaceCopy('重新打开')}
                </ControlButton>
              }
            />
          ) : null}
        </>
      );
    if (tab.kind === 'interaction-resource')
      return (
        <InteractionView
          resourceId={tab.resourceId}
          locatePage={
            new URLSearchParams(location.search).get('browserResource') === tab.resourceId
              ? {
                  id: new URLSearchParams(location.search).get('browserPage') ?? '',
                  key: location.key
                }
              : undefined
          }
          layout="workspace"
          active={tabs.active === tab.key}
          resourceKind={tab.resourceKind}
          onTitle={(title) => tabs.rename(tab.key, title)}
          initialAddress={tab.url}
          onWorkflowHandback={async (continuation) => {
            if (continuation.sessionId !== sessionId)
              throw Error(interfaceCopy('当前会话无法继续该工作流。'));
            await queryClient.invalidateQueries({
              queryKey: ['keeco.workflow.progress', sessionId]
            });
          }}
          onLocation={(url) => tabs.updateBrowserLocation(tab.key, url)}
          onReopen={
            tab.resourceKind === 'browser'
              ? async (url, restartOnly) => {
                  const replaceTab = tabs.captureTarget(tab.key);
                  if (!tabs.isTargetCurrent(replaceTab)) return;
                  const resource = await interactionsApi.launch({
                    kind: 'browser',
                    url,
                    ...(restartOnly ? { restartOnly } : {}),
                    ...(sessionId ? { sessionId, replacesResourceId: tab.resourceId } : {})
                  });
                  notifyBrowserPagesChanged();
                  if (!tabs.isTargetCurrent(replaceTab)) {
                    if (!tabs.isCurrent()) return;
                    if (
                      latestTabs.current.tabs.some(
                        (item) =>
                          item.kind === 'interaction-resource' &&
                          item.resourceId === resource.resourceId
                      )
                    )
                      return;
                    await interactionsApi.stop(
                      resource.resourceId,
                      'browser-tab-closed-during-restore'
                    );
                    return;
                  }
                  tabs.attach(
                    interactionResourceTab({
                      ...resource,
                      url: resource.url ?? url,
                      title: tab.title
                    }),
                    'background',
                    tab.key
                  );
                }
              : undefined
          }
          onAnnotate={addPendingAnnotation}
        />
      );
    if (tab.kind === 'browser' || tab.kind === 'computer') {
      const replaceTab = tabs.captureTarget(tab.key);
      const onOpen = (resource: Parameters<typeof interactionResourceTab>[0]) => {
        // Same inactive-workspace refusal as the container launchers below.
        if (workspaceInactive || !tabs.isTargetCurrent(replaceTab)) return false;
        tabs.open(interactionResourceTab(resource), { replaceTab });
        return true;
      };
      return tab.kind === 'browser' ? (
        <BrowserTabStart onOpen={onOpen} sessionId={sessionId} />
      ) : (
        <ComputerTabStart
          onOpenResource={onOpen}
          sessionId={sessionId}
          local={!remoteSession && hostCapability('localIdentity', user)}
        />
      );
    }
    if (tab.kind === 'file')
      return (
        <FilePreviewTab
          actionsContainer={actionsContainer}
          entry={tab.entry}
          registerGuard={workspaceGuards.register}
          onClose={() => closeSelectedTab(tab.key)}
        />
      );
    if (tab.kind === 'artifact')
      return (
        <ArtifactPane
          sessionId={sessionId ?? undefined}
          artifacts={artifacts}
          focus={
            tab.kind === 'artifact'
              ? { resourceId: tab.resourceId, versionRef: tab.versionRef, key: 0 }
              : undefined
          }
          actionsContainer={actionsContainer}
          onTitle={(title) => tabs.rename(tab.key, title)}
          onBrowse={() => setChangesOpen(true)}
          onOpen={openArtifact}
          onReference={referenceArtifact}
        />
      );
    if (tab.kind === 'goals' && sessionId)
      return (
        <div className="sess-side-content">
          <GoalPane
            sessionId={sessionId}
            role={state.role}
            revision={state.eventHead}
            paused={state.session?.dispatchPaused ?? false}
          />
        </div>
      );
    if (tab.kind === 'participants' && sessionId)
      return (
        <div className="sess-side-content">
          <ParticipantPane
            allowNotes={
              !remoteSession && state.session?.lifecycle === 'open' && !state.session.dispatchPaused
            }
            sessionId={sessionId}
            role={state.role}
            policyRevision={state.policyRevision}
            visibleItems={state.items}
          />
        </div>
      );
    if (tab.kind === 'fork' && sessionId)
      return (
        <div className="sess-side-content">
          <ForkPane
            sessionId={sessionId}
            throughSeq={state.eventHead}
            onCreated={(id) => navigate('/session/' + id)}
            onOpen={(id) => navigate('/session/' + id)}
            role={state.role}
          />
        </div>
      );
    return null;
  };
  // KeeBot 会话窗：中央区落到常驻主会话时换专属形态（唯一 KeeBot 会话，
  // 不新建、不入项目列表），与项目/普通会话窗可辨。
  const keeWindow = isKeeHomeSession;
  const headerTitle = headerSession ? sessionTitle(headerSession) : undefined;
  const scrollIntro = embeddedConversation?.scrollIntro;
  const showConversationHeader = !embeddedConversation || mobile || Boolean(scrollIntro);
  // Collapsed with tool tabs: the right-edge pill owns reopening, so the
  // conversation header keeps no second panel button.
  const canOpenWorkspace =
    !remoteSession && !tabs.active && !tabs.tabs.some((tab) => tab.kind !== 'start');
  const resumeWorkspace = !mobile && tabs.resumeKey;
  const workspaceLabel = interfaceCopy(resumeWorkspace ? '恢复工作区' : '打开工作区');
  const mobileSessionHeading = mobile && !embeddedConversation && !automationAuthoring;
  const mobileDetail = mobileSessionHeading && Boolean(sessionId);
  // The header's left slot hosts the composer's project control (portal target).
  const [projectHeaderSlot, setProjectHeaderSlot] = useState<HTMLSpanElement | null>(null);
  const headerTools = layout?.navigationOwned && !mobile && !remoteSession ? true : false;
  const mobileStart = mobileSessionHeading && !sessionId && !returnToTask;
  const remoteDetail = mobileDetail && remoteSession && remoteAccess && !connectionRevoked;
  const readOnlyDetail = remoteDetail && peerSessionReadOnly(remoteAccess.actions);
  const showTaskBack = Boolean(returnToTask && sessionId);
  const returnToProject =
    !remoteSession && (returnTo === '/projects' || returnTo?.startsWith('/projects?'));
  const actionProject =
    mobileDetail && !remoteSession && state.connection !== 'revoked' && headerSession?.projectId
      ? (sharedLayout ?? layout)?.recentHistory?.home?.catalog.projects.find(
          (entry) => entry.id === headerSession.projectId
        )
      : undefined;
  const returnHome = () => {
    if (returnToProject && returnTo) {
      navigate(returnTo, { replace: true });
      return;
    }
    const origin = new URL(returnTo ?? '/', window.location.origin);
    const search = homeDeviceParams(
      isDesktopHome(origin) ? origin.search : '',
      remoteSession?.deviceId ?? ''
    );
    navigate({ pathname: '/', search: search.toString() }, { replace: true });
  };
  const openWorkspace = () => {
    if (resumeWorkspace) void selectTab(resumeWorkspace);
    else {
      office.cancelPendingOfficeOpen();
      tabs.newTab();
    }
  };
  const returnToDevice = () => {
    if (layout?.beforeNavigate?.() !== false) returnHome();
  };
  const startNewSession = () => {
    if (actionProject?.lifecycle === 'active') {
      if (layout?.beforeNavigate?.() !== false)
        navigate(projectHref(actionProject.id) + '&compose=1');
      return;
    }
    const start = sharedLayout?.requestNewSession ?? layout?.requestNewSession;
    if (start) start();
    else if (layout?.beforeNavigate?.() !== false)
      navigate('/', { state: { newConversation: true } });
  };
  const conversationActions = (
    <div
      className="sess-conversation-actions"
      data-mobile-heading={mobileSessionHeading || undefined}
      role="group"
      aria-label={headerTitle ?? interfaceCopy('会话操作')}
      onKeyDown={onWorkspaceKeyDown}
    >
      {mobileDetail || mobileStart || showTaskBack || automationAuthoring ? (
        <ControlButton
          type="text"
          htmlType="button"
          inline={mobileSessionHeading}
          shape={mobileDetail || mobileStart ? 'circle' : 'default'}
          className={
            mobileDetail || mobileStart
              ? 'sess-icon-button sess-mobile-detail-back'
              : 'sess-icon-button'
          }
          aria-label={interfaceCopy(
            mobileDetail && remoteSession
              ? '返回设备会话'
              : (mobileDetail && returnToProject) || (mobileStart && projectId)
                ? '返回项目'
                : !mobileDetail && returnToTask
                  ? '返回任务'
                  : '返回首页'
          )}
          onClick={() => {
            if (layout?.beforeNavigate?.() === false) return;
            if (mobileStart) {
              navigate(projectId ? projectManagementHref(projectId) : '/', { replace: true });
              return;
            }
            if (mobileDetail) {
              returnHome();
              return;
            }
            if (automationAuthoring && sessionId && returnTo) {
              const id = createdAutomationTaskId(orderedItems(state), sessionId);
              if (id) {
                navigate(
                  '/automations/' +
                    encodeURIComponent(id) +
                    new URL(returnTo, window.location.origin).search
                );
                return;
              }
            }
            navigate(
              returnTo ??
                (remoteSession ? `/?homeDevice=${encodeURIComponent(remoteSession.deviceId)}` : '/')
            );
          }}
        >
          {mobileDetail || mobileStart ? (
            <img alt="" src={sessionBack} />
          ) : (
            <ChevronLeft size={24} aria-hidden />
          )}
        </ControlButton>
      ) : null}
      {automationAuthoring && (
        <strong className="sess-project-title">{interfaceCopy('对话创建')}</strong>
      )}
      {layout && mobile && !automationAuthoring && (mobileDetail || !showTaskBack) ? (
        <ControlButton
          type="text"
          htmlType="button"
          inline={mobile ? mobileSessionHeading : undefined}
          className={mobile ? 'sess-icon-button mobile-navigation-trigger' : 'sess-icon-button'}
          aria-controls={layout.historyPanelId}
          aria-label={interfaceCopy(layout.historyOpen ? '收起导航' : '展开导航')}
          aria-expanded={layout.historyOpen}
          onClick={layout.toggleHistory}
        >
          <NavigationMenuIcon />
        </ControlButton>
      ) : null}
      {embeddedConversation ? (
        embeddedConversation.heading
      ) : (
        <SessionConversationTitle
          projectId={remoteSession || mobile ? null : (headerSession?.projectId ?? projectId)}
          title={
            headerTitle ??
            (remoteSession
              ? interfaceCopy('设备会话')
              : mobile
                ? interfaceCopy('新的会话')
                : undefined)
          }
          origin={
            remoteSession && !remoteDetail
              ? [
                  remoteAccess?.label ?? interfaceCopy('其他设备'),
                  remoteAccess
                    ? peerSessionReadOnly(remoteAccess.actions) && interfaceCopy('只读')
                    : state.status !== 'error' &&
                      state.connection !== 'offline' &&
                      interfaceCopy('正在读取')
                ]
                  .filter(Boolean)
                  .join(' · ')
              : actionProject?.name
          }
        />
      )}
      {mobileDetail ? (
        <>
          <IconButton
            htmlType="button"
            shape="circle"
            className="sess-icon-button"
            label={interfaceCopy('新建会话')}
            icon={<img alt="" src={newSessionIcon} />}
            onClick={startNewSession}
          />
          <IconButton
            htmlType="button"
            shape="circle"
            className="sess-icon-button"
            label={interfaceCopy('会话操作')}
            aria-haspopup="dialog"
            aria-expanded={actionsOpen}
            icon={<Ellipsis size={22} strokeWidth={1.8} aria-hidden />}
            onClick={(event) => openActions(event.currentTarget)}
          />
          <MobileSessionActions
            open={actionsOpen}
            onClose={() => setActionsOpen(false)}
            actions={[
              canOpenWorkspace && {
                icon: 'workspace',
                label: workspaceLabel,
                description: localMobile
                  ? interfaceCopy(goalsAvailable && sessionId ? '查看文件和会话目标' : '查看文件')
                  : interfaceCopy('查看项目文件与浏览器'),
                onClick: openWorkspace
              },
              localMobile &&
                goalsAvailable &&
                Boolean(sessionId) &&
                !connectionRevoked && {
                  icon: 'task',
                  label: interfaceCopy('目标与续行'),
                  description: interfaceCopy('查看进度、暂停或恢复目标'),
                  onClick: () => openTool('goals')
                },
              canCreateOnDevice && {
                icon: 'desktop',
                label: interfaceCopy('在此设备新建会话'),
                onClick: () => {
                  if (layout?.beforeNavigate?.() !== false)
                    navigate('/?homeDevice=' + encodeURIComponent(remoteSession.deviceId), {
                      state: { newConversation: true }
                    });
                }
              },
              {
                icon: 'chat',
                label: interfaceCopy(remoteSession ? '在本机新建会话' : '新会话'),
                description: interfaceCopy('开始处理另一项任务'),
                onClick: startNewSession
              },
              actionProject && {
                icon: 'project',
                label: interfaceCopy('所属项目'),
                description: actionProject.name,
                onClick: () => {
                  if (layout?.beforeNavigate?.() !== false)
                    navigate(projectManagementHref(actionProject.id));
                }
              },
              remoteSession && {
                icon: 'folder',
                label: interfaceCopy('会话文件'),
                disabled: !fileOwner || session.state.connection === 'revoked',
                onClick: () => setReader({ scope: readerScope })
              },
              remoteSession && {
                icon: 'connection',
                label: interfaceCopy('刷新会话'),
                onClick: () => void session.reconnect()
              },
              showTaskBack && returnTo
                ? {
                    icon: 'task',
                    label: interfaceCopy('返回任务'),
                    onClick: () => {
                      if (layout?.beforeNavigate?.() !== false) navigate(returnTo);
                    }
                  }
                : null
            ]}
          />
        </>
      ) : canOpenWorkspace ? (
        <ControlButton
          type="text"
          htmlType="button"
          inline={mobileSessionHeading}
          className="sess-icon-button"
          ref={workspaceOpener}
          aria-label={workspaceLabel}
          title={workspaceLabel}
          onClick={openWorkspace}
        >
          {mobile ? <Wrench size={18} aria-hidden /> : <PanelRightOpen size={19} aria-hidden />}
          {mobile && !mobileSessionHeading && (
            <span className="sess-mobile-action-label">{interfaceCopy('工具')}</span>
          )}
        </ControlButton>
      ) : null}
    </div>
  );
  const conversationHeader = showConversationHeader ? (
    <div className="sess-conversation-header" data-kee-window={keeWindow || undefined}>
      {keeWindow ? (
        <div className="sess-kee-window-identity">
          <img src={keeBotLogoUrl} alt="" aria-hidden />
          <strong>{interfaceCopy('KeeBot')}</strong>
          <span
            className="sess-kee-window-state"
            role="status"
            data-paused={keeHome.residentStatus === 'paused' || undefined}
            title={interfaceCopy(keeHome.residentStatus === 'paused' ? '已暂停' : '常驻中')}
            aria-label={interfaceCopy(keeHome.residentStatus === 'paused' ? '已暂停' : '常驻中')}
          />
        </div>
      ) : (
        <span
          className="sess-header-project-slot"
          ref={setProjectHeaderSlot}
          aria-hidden={!projectHeaderSlot || undefined}
        />
      )}
      {conversationActions}
      {headerTools ? (
        <div className="sess-header-session-tools">
          <ControlButton
            type="text"
            htmlType="button"
            className="sess-icon-button"
            aria-label={interfaceCopy('搜索全部内容')}
            title={interfaceCopy('搜索全部内容')}
            aria-haspopup="dialog"
            onClick={() =>
              window.dispatchEvent(new CustomEvent('keeco:open-search', { detail: 'all' }))
            }
          >
            <Search size={16} aria-hidden />
          </ControlButton>
          <WorkspaceAccountMenu />
        </div>
      ) : null}
    </div>
  ) : null;
  const timelineIntro = scrollIntro ? (
    <>
      {scrollIntro}
      {conversationHeader}
    </>
  ) : undefined;
  const showTimeline =
    user && state.status !== 'error' && !projectId && !session.acceptedFirstMessage && !showStart;
  if (user && mobileDetail && remoteSession && (connectionRevoked || state.status === 'error'))
    return (
      <SessionConversationPane desktop={false} onMobileActions={openActions}>
        {conversationHeader}
        <MobileRemoteFailure
          revoked={connectionRevoked}
          pairingId={remoteSession.pairingId}
          description={state.error}
          onRetry={state.connection === 'offline' ? session.reconnect : session.refresh}
        />
      </SessionConversationPane>
    );
  const page = (
    <FileEditingProvider draftScope={user ? workspaceScope : undefined} continuation={continuation}>
      {user &&
        !remoteSession &&
        hostCapability('resourceChangeFeed') &&
        state.connection !== 'revoked' &&
        [
          ...new Set([
            projectId,
            state.session?.projectId,
            ...tabs.tabs.flatMap((tab) => ('projectId' in tab ? [tab.projectId] : []))
          ])
        ]
          .filter((id): id is string => Boolean(id))
          .map((id) => <ProjectFileUpdates key={`${workspaceScope}:${id}`} projectId={id} />)}
      <FileOpenProvider openFile={openFileEntry} project={projectOpen}>
        <DocumentCollaborationSync documentId={workingDocumentId}>
          {documentOpenError || office.officeOpenError || bindingError ? (
            <LoadFailure title={documentOpenError || office.officeOpenError || bindingError} />
          ) : null}
          {terminalCloseIssue ? (
            <StatusNotice
              as="div"
              tone="warning"
              role="status"
              className="sess-notice"
              actions={
                <ControlButton onClick={() => retryTerminalClose(terminalCloseIssue.id)}>
                  {interfaceCopy('重试结束进程')}
                </ControlButton>
              }
            >
              {interfaceCopy('标签页已关闭，但后台结束终端进程未完成。可重试结束进程。')}
            </StatusNotice>
          ) : null}
          {keeHandoffQueued ? (
            <StatusNotice
              as="div"
              tone="info"
              role="status"
              className="sess-notice"
              actions={
                <ControlButton onClick={dismissKeeHandoffQueued}>
                  {interfaceCopy('知道了')}
                </ControlButton>
              }
            >
              {interfaceCopy('已转交 KeeBot，消息已排队。')}
            </StatusNotice>
          ) : null}
          {state.session?.agentDraftTarget &&
          state.role === 'owner' &&
          state.session.lifecycle === 'open' &&
          !remoteSession &&
          state.connection !== 'revoked' ? (
            <AgentDraftSessionActions
              sessionId={state.session.id}
              target={state.session.agentDraftTarget}
              items={orderedItems(state)}
            />
          ) : null}
          {user && state.connection === 'revoked' ? (
            <LoadFailure
              primary
              title={
                session.loadDenied?.code === 'project_archived'
                  ? interfaceCopy('该会话所在项目已归档，无法访问。')
                  : interfaceCopy('会话访问权限已失效')
              }
              onRetry={session.refresh}
              retryLabel={interfaceCopy('重新加载')}
              action={
                <>
                  <ControlButton onClick={() => navigate('/')}>
                    {interfaceCopy('返回首页')}
                  </ControlButton>
                  {remoteSession && (
                    <ControlButton
                      onClick={() =>
                        navigate(`/?homeDevice=${encodeURIComponent(remoteSession.deviceId)}`)
                      }
                    >
                      {interfaceCopy('查看设备会话')}
                    </ControlButton>
                  )}
                </>
              }
            />
          ) : user && state.status === 'error' ? (
            <LoadFailure
              primary
              title={
                remoteSession
                  ? interfaceCopy('设备会话读取失败')
                  : (state.error ?? interfaceCopy('会话读取失败'))
              }
              description={remoteSession ? state.error : undefined}
              onRetry={state.connection === 'offline' ? session.reconnect : session.refresh}
              retryLabel={interfaceCopy(
                remoteSession && state.connection === 'offline' ? '重新连接' : '重新加载'
              )}
            />
          ) : user && state.connection === 'reconnecting' ? (
            <LoadFailure
              title={interfaceCopy('会话实时更新暂时中断，正在重试。')}
              onRetry={session.reconnect}
              retryLabel={interfaceCopy('重新连接')}
            />
          ) : user && state.connection === 'offline' ? (
            <LoadFailure
              primary
              title={
                remoteSession
                  ? interfaceCopy('与「{{name}}」的连接已中断，正在重连。', {
                      name: state.session?.remoteAccess?.label ?? interfaceCopy('其他设备')
                    })
                  : interfaceCopy('会话连接已中断')
              }
              description={remoteSession ? state.error : undefined}
              onRetry={session.reconnect}
              retryLabel={interfaceCopy('重新连接')}
            />
          ) : null}
          <div className="sess-content">
            <div className="sess-content-layout">
              {user &&
              state.connection !== 'revoked' &&
              // The notice row keeps its entry points visible while the panel
              // is closed OR the changes card is dismissed in place (the tab
              // stays active, so `!tabs.active` alone would strand the chips).
              (!tabs.active || changesDismissed) &&
              progressNotices.length > 0 ? (
                <SessionProgressCard
                  notices={progressNotices}
                  onClose={() => progress.dismiss()}
                  onOpen={async (notice) => {
                    if (notice.file) {
                      if ((await office.openOfficePreview(notice.file)) === false) return;
                    } else setChangesOpen(true);
                    progress.dismiss(notice.key);
                  }}
                />
              ) : null}
              <section
                ref={documentSplit.ref}
                className="sess-collaboration"
                onKeyDown={onWorkspaceKeyDown}
                style={documentSplit.style}
                data-document-layout={documentSplit.mode}
                data-document-side="right"
                data-full={!mobile && Boolean(tabs.active) && tabs.full}
                aria-label={interfaceCopy('对话与协作')}
              >
                <div
                  className="sess-workspace agent-document-conversation"
                  inert={mobileReaderOpen}
                >
                  <SessionConversationPane
                    ref={conversationRegion}
                    desktop={!mobile && !automationAuthoring}
                    onMobileActions={mobileDetail ? openActions : undefined}
                    data-start={showStart || undefined}
                    tabIndex={showConversationHeader ? undefined : -1}
                  >
                    {timelineIntro
                      ? !showTimeline && <div className="sess-scroll">{timelineIntro}</div>
                      : (conversationHeader ?? embeddedConversation?.heading)}
                    {remoteDetail && (
                      <MobileRemoteOrigin
                        label={remoteAccess.label || interfaceCopy('其他设备')}
                        readOnly={Boolean(readOnlyDetail)}
                        onReturn={returnToDevice}
                      />
                    )}
                    {state.session?.nativeHistory?.state === 'unsupported' && (
                      <StatusNotice
                        as="div"
                        tone="warning"
                        className="sess-connection-banner"
                        role="status"
                      >
                        {interfaceCopy('暂不支持读取原应用会话记录')}
                      </StatusNotice>
                    )}
                    {!user ? (
                      <ContentState
                        layout="fill"
                        busy={authStatus === 'loading'}
                        icon={<LogIn size={32} />}
                        title={
                          authStatus === 'loading'
                            ? interfaceCopy('正在验证登录状态…')
                            : interfaceCopy('登录后继续查看会话。')
                        }
                        actions={
                          authStatus !== 'loading' && (
                            <ControlButton htmlType="button" onClick={() => requestLogin('manual')}>
                              {interfaceCopy('登录 KeeCo')}
                            </ControlButton>
                          )
                        }
                      />
                    ) : state.status === 'error' ? null : projectId ? (
                      <ProjectConversationStart
                        key={projectId}
                        projectId={projectId}
                        onAvailability={projectAvailable}
                      />
                    ) : session.acceptedFirstMessage ? (
                      <PendingFirstMessage text={session.acceptedFirstMessage} accepted />
                    ) : showStart ? null : (
                      <SessionTimeline
                        scrollIntro={timelineIntro}
                        emptyMessage={embeddedConversation?.greeting}
                        backgroundRunIds={contributionUI.backgroundRunIds}
                        callExtensions={!!user && !remoteSession && state.connection !== 'revoked'}
                        openBrowserResource={openStatusBrowserResource}
                        connectionRequests={connectionRequests.requests}
                        agentProfile={
                          state.session?.externalAgent
                            ? externalAgentProfile(state.session.externalAgent.provider)
                            : embeddedConversation?.profile
                        }
                        deliveries={timelineDeliveries}
                        supplementalEntries={contributionUI.timelineEntries}
                        processDefinitions={contributionUI.processDefinitions}
                        approvalsByItemId={approvalsByItemId}
                        renderApprovalInteraction={renderApprovalInteraction}
                        sessionKey={sessionId ?? 'new'}
                        bottomRequest={bottomRequest}
                        outgoingMessage={mobile ? session.outgoingMessage : undefined}
                        state={mainConversation}
                        hoistLivePlan
                        collaboration={timelineCollaboration}
                        draft={!sessionId}
                        inheritedMessages={
                          state.session?.nativeHistory?.state === 'ready'
                            ? state.session.nativeHistory.projected
                              ? undefined
                              : state.session.nativeHistory.messages
                            : session.inheritedMessages
                        }
                        showForkOrigin={session.showForkOrigin}
                        hasOlder={session.hasOlder}
                        loadingOlder={session.loadingOlder}
                        olderHistoryFailed={session.olderHistoryFailed}
                        onLoadOlder={session.loadOlder}
                        onSurfaceApplied={() => void session.refresh()}
                        onReferenceLink={
                          currentSession &&
                          fileOwner &&
                          queueWritable &&
                          !connectionRevoked &&
                          !queueEdit &&
                          !recovering &&
                          !session.submitting
                            ? referenceLink
                            : undefined
                        }
                        onOpenArtifact={
                          session.state.connection === 'revoked' ? undefined : openArtifact
                        }
                        onBranch={
                          !remoteSession &&
                          user &&
                          !user.unavailableFeatures?.includes('sessionBranching') &&
                          state.connection !== 'revoked'
                            ? (from) => void branch(from)
                            : undefined
                        }
                        branching={branching}
                        onRestore={
                          !remoteSession &&
                          user &&
                          !user.unavailableFeatures?.includes('sessionRecovery') &&
                          state.role === 'owner' &&
                          state.session?.lifecycle === 'open' &&
                          state.connection !== 'revoked'
                            ? (inputSeq) => {
                                if (!state.session) return;
                                setRecoveryError(undefined);
                                setRecoveryRequest({
                                  inputSeq,
                                  expectedRevision: state.session.revision,
                                  expectedControlRevision: state.session.controlRevision,
                                  expectedPolicyRevision: state.session.policyRevision,
                                  expectedEventHead: state.eventHead
                                });
                              }
                            : undefined
                        }
                        restoring={recovering ? recoveryRequest?.inputSeq : undefined}
                        restoreDisabled={!!state.liveRun || queuedInputs(state).length > 0}
                        onOpenSession={
                          remoteSession ? undefined : (id) => navigate(`/session/${id}`)
                        }
                        tail={(scrollHint, runningTurn) => (
                          <SessionStatusRow
                            plan={statusPlan}
                            scrollHint={scrollHint}
                            runningTurn={runningTurn}
                            children={
                              user && !remoteSession && state.connection !== 'revoked' ? (
                                <SessionCallStatuses
                                  calls={statusCalls}
                                  openBrowserResource={openStatusBrowserResource}
                                />
                              ) : null
                            }
                            plugins={statusPlugins}
                            liveRunId={liveRunId}
                            members={canOpenMembers ? statusMembers : undefined}
                            tasks={statusTasks}
                            taskCount={statusDelegations}
                            onOpenMember={openMember}
                            onOpenTasks={() => openTool('collaboration', { full: mobile })}
                            onLoadOlder={
                              session.hasOlder && !session.loadingOlder
                                ? () => void session.loadOlder()
                                : undefined
                            }
                          />
                        )}
                      >
                        {currentSession &&
                        !remoteSession &&
                        !embeddedConversation &&
                        !connectionRevoked &&
                        authStatus === 'authenticated' &&
                        user?.accountId &&
                        state.session?.viewer &&
                        state.session.lifecycle === 'open' &&
                        (state.role === 'owner' || state.role === 'editor') ? (
                          <SessionResourceRequests
                            items={mainItems}
                            sessionId={sessionId}
                            tenantId={state.session.viewer.tenantId}
                            accountId={user.accountId}
                            viewerId={state.session.viewer.userId}
                            name={user.name}
                            backgroundRunIds={contributionUI.backgroundRunIds}
                          />
                        ) : null}
                        {!remoteSession &&
                        user &&
                        sessionId &&
                        workflowExecutionId &&
                        state.connection !== 'revoked' ? (
                          <WorkflowSessionActions
                            key={`${sessionId}:${workflowExecutionId}`}
                            sessionId={sessionId}
                            executionId={workflowExecutionId}
                            readOnly={
                              state.session?.lifecycle !== 'open' ||
                              !['owner', 'editor'].includes(state.role ?? '')
                            }
                            onSettled={session.refresh}
                          />
                        ) : null}
                        {!remoteSession &&
                        user &&
                        state.connection !== 'revoked' &&
                        state.liveRun &&
                        state.session?.mainRunId ? (
                          <McpInputRequests
                            key={state.session.mainRunId}
                            runId={state.session.mainRunId}
                            sessionId={state.session.id}
                          />
                        ) : null}
                      </SessionTimeline>
                    )}
                    <div className="sess-composer-context">
                      {remoteSession &&
                        remoteActions.includes('read') &&
                        !canRespondApproval &&
                        approvals.length > 0 && (
                          <StatusNotice as="p" tone="info" className="sess-notice" role="status">
                            {interfaceCopy('请在对方设备上处理审批。')}
                          </StatusNotice>
                        )}
                      {session.controlError || branchError ? (
                        <StatusNotice as="p" tone="error" className="sess-notice" role="alert">
                          {session.controlError ?? branchError}
                        </StatusNotice>
                      ) : null}
                    </div>
                    <SessionComposerAdapter
                      projectHeaderSlot={projectHeaderSlot}
                      {...(readOnlyDetail &&
                      !queueVisible &&
                      !(state.liveRun && remoteActions.includes('control.stop'))
                        ? {
                            renderSurface: () => <MobileReadOnlyFooter onReturn={returnToDevice} />
                          }
                        : {})}
                      {...(interactionResourcesAvailable
                        ? { onPluginWebsite: openPluginWebsite }
                        : {})}
                      questionPanel={
                        !remoteSession &&
                        user &&
                        state.connection !== 'revoked' &&
                        questions.length > 0 ? (
                          <InteractionDock
                            key={sessionId}
                            questions={questions}
                            approvals={[]}
                            onAnswer={answer}
                            onDecideApproval={(request, decision, offerDigest) =>
                              decideApproval(
                                request.runId,
                                request.callId,
                                request.requestDigest,
                                decision,
                                offerDigest
                              )
                            }
                          />
                        ) : undefined
                      }
                      contributions={contributionUI.composer}
                      remoteComposer={remoteComposer}
                      workspaceAction={
                        !showConversationHeader && canOpenWorkspace
                          ? {
                              id: 'open-workspace',
                              label: workspaceLabel,
                              description: '',
                              icon: PanelRightOpen,
                              onSelect: openWorkspace
                            }
                          : undefined
                      }
                      commands={creators.commands}
                      onRequestCommands={creators.requestCommands}
                      workspaceCommands={whiteboard.commands}
                      onCreatorHumanInput={async (text) =>
                        (await optimizers.onHumanInput(text)) || creators.onHumanInput(text)
                      }
                      key={`${sessionId ?? projectId ?? 'new'}:${state.session?.recovery?.id ?? 'current'}:${draftGeneration}`}
                      scope={
                        sessionId
                          ? `session:${remoteSession ? remoteSessionKey(remoteSession) : sessionId}`
                          : projectId
                            ? `project:${projectId}`
                            : 'new'
                      }
                      session={session}
                      onNavigationGuard={layout?.setDraftNavigationGuard}
                      onSubmitted={() => setBottomRequest((request) => request + 1)}
                      showStart={showStart && !automationAuthoring}
                      focusRequest={
                        projectId && new URLSearchParams(location.search).get('compose') === '1'
                          ? location.key
                          : undefined
                      }
                      agentId={selectedAgent?.id}
                      agentInstallationId={selectedAgent?.installationId}
                      agentInstallationRevisionId={selectedAgent?.installationRevisionId}
                      agentName={selectedAgent?.name}
                      projectContext={
                        !sessionId
                          ? {
                              projectId,
                              onChange: (next) =>
                                navigate(
                                  next
                                    ? '/session?project=' + encodeURIComponent(next) + '&compose=1'
                                    : '/session'
                                ),
                              onRestore: () => {
                                setAgentSelection(undefined);
                                setDraftGeneration((value) => value + 1);
                              }
                            }
                          : undefined
                      }
                      onAgentChange={(agent) => {
                        saveSessionDraftAgent(user?.id, draftScope, agent);
                        setAgentSelection({ locationKey: location.key, agent });
                      }}
                      prefill={
                        retryPrefill && retryPrefill.sessionId === sessionId
                          ? retryPrefill
                          : workspacePrefill &&
                              workspacePrefill.scope === workspaceScope &&
                              (!workspacePrefill.subject || workspacePrefill.subject === fileOwner)
                            ? workspacePrefill
                            : creatorPrefill && creatorPrefill.sessionId === sessionId
                              ? creatorPrefill
                              : artifactPrefill && artifactPrefill.sessionId === sessionId
                                ? artifactPrefill
                                : launchSkills
                                  ? {
                                      text: '',
                                      key: location.key,
                                      ...(launchSkills.length === 1
                                        ? { skillReference: launchSkills[0] }
                                        : { skillReferences: launchSkills }),
                                      oncePerNavigation: true
                                    }
                                  : launchPrompt || launchPlugins?.length
                                    ? {
                                        text: launchPrompt ?? '',
                                        key: location.key,
                                        plugins: launchPlugins,
                                        materialDraft: remoteSession
                                          ? undefined
                                          : launchState.materialDraft,
                                        oncePerNavigation: true
                                      }
                                    : undefined
                      }
                      locked={
                        (!!projectId && readyProject !== projectId) ||
                        Boolean(session.acceptedFirstMessage) ||
                        recovering ||
                        state.session?.lifecycle === 'archived' ||
                        state.connection === 'revoked' ||
                        (!!remoteSession && !remoteActions.includes('input.submit'))
                      }
                      pendingAnnotations={pendingAnnotations}
                      onRemoveAnnotation={(index) =>
                        setPendingAnnotations((prior) => prior.filter((_, i) => i !== index))
                      }
                      onAnnotationsSent={() => setPendingAnnotations([])}
                      queueEditRequest={queueEdit}
                      onQueueEditSettled={() => setQueueEdit(undefined)}
                      attachedTop={
                        queueVisible ||
                        (user &&
                          state.connection !== 'revoked' &&
                          sessionId &&
                          !remoteSession &&
                          (connectionRequests.requests.length > 0 ||
                            !!connectionRequests.error)) ? (
                          <>
                            {queueVisible ? (
                              <InputQueue
                                key={remoteSession ? remoteSessionKey(remoteSession) : sessionId}
                                readOnly={
                                  Boolean(remoteSession) ||
                                  state.session?.lifecycle !== 'open' ||
                                  !['owner', 'editor'].includes(state.role ?? '')
                                }
                                queued={
                                  remoteSession && !remoteActions.includes('input.submit')
                                    ? queuePresentation.queued.map((input) => ({
                                        ...input,
                                        remoteWithdrawAllowed: false
                                      }))
                                    : queuePresentation.queued
                                }
                                pending={appendedInputs}
                                continuationPending={queuePresentation.continuationPending}
                                rejected={rejectedInputs}
                                paused={state.session?.dispatchPaused}
                                editingInputId={queueEdit?.inputId}
                                onEdit={(inputId) =>
                                  setQueueEdit({ inputId, key: ++highlightNoticeSeq.current })
                                }
                                onSendNow={queueWritable ? session.sendQueued : undefined}
                                onMove={queueWritable ? session.reorderQueued : undefined}
                                onWithdraw={session.withdraw}
                                onResume={
                                  (!remoteSession || remoteActions.includes('control.stop')) &&
                                  state.session?.lifecycle === 'open' &&
                                  ['owner', 'editor'].includes(state.role ?? '')
                                    ? session.resume
                                    : undefined
                                }
                                onRetry={
                                  state.session?.lifecycle === 'open' &&
                                  ['owner', 'editor'].includes(state.role ?? '') &&
                                  (!remoteSession || remoteActions.includes('input.submit'))
                                    ? (input) => {
                                        if (sessionId)
                                          setRetryPrefill({
                                            text: input.text ?? '',
                                            key: ++highlightNoticeSeq.current,
                                            sessionId,
                                            attachmentIds: input.attachmentVersionIds ?? []
                                          });
                                      }
                                    : undefined
                                }
                              />
                            ) : null}
                            {connectionRequests.error && (
                              <LoadFailure
                                title={interfaceCopy('暂时无法读取连接请求')}
                                onRetry={connectionRequests.refresh}
                                isFetching={connectionRequests.refreshing}
                              />
                            )}
                            <InteractionDock
                              connections={connectionRequests.requests}
                              onDecideConnection={connectionRequests.respond}
                              questions={[]}
                              approvals={[]}
                              allowTaskPermission={!remoteSession}
                              onAnswer={answer}
                              onDecideApproval={(request, decision, offerDigest) =>
                                decideApproval(
                                  request.runId,
                                  request.callId,
                                  request.requestDigest,
                                  decision,
                                  offerDigest
                                )
                              }
                            />
                          </>
                        ) : null
                      }
                    />
                  </SessionConversationPane>
                </div>
                <SessionTabs
                  scopeToken={tabs.scopeToken}
                  tabs={tabs.topTabs}
                  active={tabs.topActive}
                  subTabs={containerSubTabs(tabs.containers)}
                  full={tabs.full}
                  resize={documentSplit.resize}
                  onSelect={selectTab}
                  onPin={tabs.pin}
                  onRename={async (key, title) => {
                    const target = tabs.captureTarget(key);
                    const tab = tabs.tabs.find((item) => item.key === key);
                    if (tab?.kind !== 'resource') return;
                    await workspaceResourcePolicy(tab.provider)?.rename?.(tab.resourceId, title);
                    if (tabs.isTargetCurrent(target)) tabs.rename(key, title);
                  }}
                  onReorder={tabs.reorder}
                  onReopen={tabs.lastClosed ? () => void reopenClosedTab() : undefined}
                  onNewResource={
                    interactionResourcesAvailable ? (kind) => tabs.openTool(kind) : undefined
                  }
                  onNew={(full) => {
                    office.cancelPendingOfficeOpen();
                    tabs.newTab(full);
                  }}
                  onHide={() => {
                    // 收起面板时，打开中的产物卡片原地收起（stub 与「重新打开」留在
                    // changes 面板里，读屏经 rail 标签条仍可达），面板本体收成 rail。
                    if (tabs.active === 'changes' && !changesDismissed) setChangesDismissed(true);
                    tabs.hide();
                  }}
                  onRestore={() => {
                    const key = tabs.resumeKey;
                    if (key) void selectTab(key);
                  }}
                  onToggleFull={tabs.toggleFull}
                  onClose={closeSelectedTab}
                  onCloseMany={closeSelectedTabs}
                  onEmptyFocus={() =>
                    (workspaceOpener.current ?? conversationRegion.current)?.focus()
                  }
                  onOpen={() => setOpenDocument({})}
                  capabilities={capabilityItems}
                  onOpenCapability={openCapability}
                  renderTab={renderTab}
                  documentTabKey={activeDocumentTab}
                  documentPane={(actionsContainer) => (
                    <SessionDocumentPane
                      files={tabs.tabs.flatMap((tab) =>
                        tab.kind === 'document' ? [tab.file] : []
                      )}
                      canLeaveWorkspace={workspaceGuards.canLeave}
                      actionsContainer={actionsContainer}
                      editable={
                        state.session?.lifecycle !== 'archived' &&
                        state.connection !== 'revoked' &&
                        (!sessionId || ['owner', 'editor'].includes(state.role ?? ''))
                      }
                    />
                  )}
                />
              </section>
            </div>
          </div>
          {sessionId &&
            reader?.scope === readerScope &&
            fileOwner &&
            state.connection !== 'revoked' && (
              <SessionFileReader
                key={readerScope}
                sessionId={sessionId}
                scope={readerScope}
                projectFile={remoteSession ? undefined : reader.projectFile}
                focus={reader.file}
                onClose={() => setReader(undefined)}
              />
            )}
          {drawing?.scope === workspaceScope && state.connection !== 'revoked' && (
            <WhiteboardDialog
              key={workspaceScope}
              boardId={drawing.id}
              sessionId={sessionId ?? undefined}
              onClose={() => setDrawing(undefined)}
              onAsk={(text, files) => {
                setArtifactPrefill(undefined);
                setCreatorPrefill(undefined);
                setWorkspacePrefill({
                  scope: workspaceScope,
                  text,
                  files,
                  key: `whiteboard-use-${++creatorUseSequence.current}`
                });
              }}
            />
          )}
          {containerClose ? (
            <Modal
              title={interfaceCopy('关闭容器标签页')}
              open
              onCancel={() => setContainerClose(undefined)}
              footer={null}
            >
              <p>{interfaceCopy('以下子页将随容器一起关闭：')}</p>
              <ul className="sess-container-close-list">
                {containerClose.subTabs.map((tab) => (
                  <li key={tab.key}>{tab.title}</li>
                ))}
              </ul>
              <div className="sess-container-close-actions">
                <ControlButton onClick={() => setContainerClose(undefined)}>
                  {interfaceCopy('取消')}
                </ControlButton>
                <ControlButton htmlType="button" onClick={() => confirmContainerClose()}>
                  {interfaceCopy('全部关闭')}
                </ControlButton>
              </div>
            </Modal>
          ) : null}
          {openDocument && state.connection !== 'revoked' ? (
            <OpenDocumentDialog
              key={workspaceScope}
              onOpen={(entry) => openFileEntry(entry, openDocument)}
              onClose={() => setOpenDocument(undefined)}
            />
          ) : null}
          {contributionUI.surface}
          {contributionUI.overlays.map((entry) => (
            <Fragment key={entry.key}>{entry.node}</Fragment>
          ))}
          <Modal
            title={interfaceCopy('回到此检查点？')}
            open={!!recoveryRequest}
            okText={interfaceCopy('回到检查点')}
            cancelText={interfaceCopy('取消')}
            confirmLoading={recovering}
            closable={!recovering}
            mask={{ closable: !recovering }}
            keyboard={!recovering}
            cancelButtonProps={{ disabled: recovering }}
            onCancel={() => {
              if (!recovering) setRecoveryRequest(undefined);
            }}
            onOk={async () => {
              if (!sessionId || !recoveryRequest || recoveryInFlight.current) return;
              recoveryInFlight.current = true;
              setRecovering(true);
              setRecoveryError(undefined);
              try {
                await recoverSessionConversation(sessionId, recoveryRequest);
                if (activeSession.current !== sessionId) return;
                setRecoveryRequest(undefined);
                setArtifactPrefill(undefined);
                setAgentSelection({ locationKey: location.key, agent: undefined });
                await session.refresh();
                layout?.refreshHistory();
              } catch (error) {
                if (activeSession.current === sessionId) {
                  setRecoveryError(error instanceof Error ? error.message : '恢复未完成，请重试。');
                  await session.refresh();
                }
              } finally {
                recoveryInFlight.current = false;
                if (activeSession.current === sessionId) setRecovering(false);
              }
            }}
          >
            <p>
              {interfaceCopy(
                '将回到这条消息发送前，移除当前对话中的这条消息及后续内容，并将原消息、附件引用和运行模式恢复到输入框。当前未发送的草稿会被替换。'
              )}
            </p>
            <p>{interfaceCopy('本次仅恢复对话和输入。文件以及工具已经产生的影响不会撤销。')}</p>
            {recoveryError ? (
              <StatusNotice as="p" tone="error" role="alert">
                {recoveryError}
              </StatusNotice>
            ) : null}
          </Modal>
          {highlightNotice ? (
            <StatusNotice
              as="div"
              tone="info"
              className="sess-hl-toast"
              role="status"
              key={highlightNotice.key}
            >
              <span>{highlightNotice.text}</span>
            </StatusNotice>
          ) : null}
        </DocumentCollaborationSync>
      </FileOpenProvider>
    </FileEditingProvider>
  );
  return (
    <SessionInstallationsContext.Provider value={contributionUI.installations}>
      {page}
    </SessionInstallationsContext.Provider>
  );
}
