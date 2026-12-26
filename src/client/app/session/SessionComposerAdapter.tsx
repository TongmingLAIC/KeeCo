import type { SessionPanelBinding } from '@keeco/shared/pluginUI/sessionPanels';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { parseLeadingSessionCommand, externalAgentSelectionSchema } from '@keeco/contracts';
import { useSessionLocalFolder } from './useSessionLocalFolder';
import { useSessionGrantedFolders, type FolderGrantSelection } from './useSessionGrantedFolders';
import { FolderAccessBadge } from '@keeco/components/advanced/FolderAccessBadge';
import { SessionFolderGrantDialog } from '@keeco/components/advanced/SessionFolderGrantDialog';
import { SessionFolderDetails } from './SessionFolderDetails';
import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import { authSubjectId, isLocalOwner } from '@keeco/shared/auth/subject';
import { createRemoteSessionAttachments } from '../plugins/sessionTransport';
import { liveRemoteActions } from './remoteSessionActions';
import { sessionPeers } from '../plugins/sessionPeers';
import { useMobileMediaPicker } from './useMobileMediaPicker';
import { MobileDraftEntryContext } from '../useMobileDraftEntry';
import { HomeSelectionContext } from '../homeSelection';
import { useSessionApi, useRemoteSession, useSessionSubmission } from './SessionAccess';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useAssetDisplay } from '@keeco/shared/assetLocalization';
import { assetSearchText } from '@keeco/contracts';
import { useUserTaskDefaults } from '../pages/userTaskDefaults';
import { useSessionCompaction } from './useSessionCompaction';
import { SessionContextStatistics } from './SessionContextStatistics';
import { createClientIdempotencyKey } from '../../shared/api';
import { SessionPlanReview } from './SessionPlanReview';
import { SessionTaskHandoff } from './SessionTaskHandoff';
import { pendingTaskHandoff, type TaskHandoffView } from './taskHandoff';
import { useKeeHomeSession } from './residentHomeSession';
import { useComposerCommandCatalog } from '@keeco/components/advanced/ComposerCommandCatalog';
import type { SessionPlanReference, SessionTaskMode } from '@keeco/contracts';
import { DefaultModelSetup } from '../onboarding/DefaultModelSetup';
import { useModelSetupPrompt } from '../onboarding/useModelSetupPrompt';
import type { RunApprovalModeView } from './sessionApi';
import { useUserDefaultModel } from '../../shared/hooks/useUserDefaultModel';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { useSessionPlugins } from '../plugins/catalog/useSessionPlugins';
import { BEFORE_WORK_CONTEXT_CHANGE } from '../../shared/auth/workContextNavigation';
import {
  SessionComposerIntegrations,
  type ComposerBinding,
  type ComposerInputActions,
  type PreparedComposerDraft,
  type SessionPluginDraft
} from '@keeco/shared/pluginUI/sessionComposerIntegration';
/**
 * 统一 Session — adapter for the existing AgentInputComposer.
 *
 * One instance per page (no second composer anywhere in the session flow).
 * Unsent text persists per (user, scope); uploads settle through the real
 * agent attachment endpoint before submission; the single control toggles
 * between 发送 and 停止 by execution state. Submit goes through the view
 * hook's one-shot admission (server-issued submission token) — nothing here
 * invents ids or completion state.
 */

import type { JSX, ReactNode } from 'react';
import { Modal } from '@keeco/components/basic';
import type { ProjectView } from '@keeco/contracts';
import { sessionProjects, type LocalFolderSelection } from '../plugins/sessionProjects';
import { sessionComposer } from '../plugins/sessionComposer';
import { composerAgentToken, composerTokenIndex } from '@keeco/components/advanced/composerTags';
import {
  captureSessionDraft,
  sessionComposerStorage,
  sessionDraftHasContent,
  transferSessionDraft,
  sessionDraftSnapshotFrom,
  saveSessionDraftSnapshot,
  hasPreviousSessionDraft,
  restorePreviousSessionDraft,
  type SessionDraftSnapshot
} from './sessionDraft';
import type { SessionExecutionOptions } from '@keeco/contracts';
import { Crosshair, FolderLock, FolderOpen, Pencil, X } from 'lucide-react';
import type { SessionComposerContribution } from '@keeco/shared/pluginUI/composer';

import { useLocation, useNavigate } from 'react-router-dom';

import SubmissionRecovery from './SubmissionRecovery';
import { useMobileForm } from '../../shared/hooks/useMobileForm';
import SessionStart from './SessionStart';
import { consumeSessionLaunch, hasConsumedSessionLaunch } from './sessionLaunchContext';
import SessionComposerInput from './SessionComposerInput';

import { SessionResourceName } from './SessionResourceName';
import { SessionAttachmentPreview } from './SessionAttachment';
import type { AgentAttachmentView } from '../../shared/api/types';
import {
  applySessionRecoveryDraft,
  loadSessionDraft,
  saveSessionDraft,
  loadSessionReferences,
  saveSessionReferences,
  loadSessionCapabilities,
  saveSessionCapabilities,
  loadSessionAttachmentRefs,
  saveSessionAttachmentRefs,
  type SessionDraftScope,
  type SessionSkillSelection,
  type SessionRuntimeModeSelection
} from './sessionDraft';

import {
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type RefObject
} from 'react';
import {
  MobileComposerDraftTarget,
  MobileHomeComposerContext
} from '@keeco/components/mobile/MobileHomeComposerContext';
import { MobileAttachmentError } from '@keeco/components/mobile/MobileComposerAttachments';
import {
  composerModelParameters,
  resolveModelParameterProfile
} from '@keeco/shared/modelParameters';
import { useAuth } from '@keeco/shared/auth';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';
import { useRuntimeModes, useSelfExecutionModels } from '@keeco/shared/hooks';
import { selectedRuntimeMode } from '@keeco/shared/api';
import { type AgentInputComposerAgent } from '@keeco/components/advanced';
import type { AgentInputComposerExtensionAction } from '@keeco/components/advanced/AgentInputComposer';
import type { SessionGoalView, SessionPluginSelection, SessionTargetAnnotationMark } from './types';
import type { SessionGoalControl } from '@keeco/contracts';
import { PendingFirstMessage } from './SessionUserBubble';
import type { UseSessionViewResult } from './useSessionView';
import { useSessionAttachments } from './useSessionAttachments';
import { useMessageAppendMode } from '../../shared/systemAppearance/messageAppendMode';
import { taskModeName } from '../../components/advanced/TaskModeControl';
import { canAppendToSession, hasPendingSessionInput } from './sessionReducer';
import { liveModelRetries, liveRootRunId } from './timelinePresentation';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';

/** How one send leaves the composer while a task is already running. */
type QueueDelivery = 'now' | 'queue';

/** ⌘/Ctrl held: the send key offers the opposite delivery for one message. */
function usePrimaryModifierPressed(): boolean {
  const [pressed, setPressed] = useState(false);
  useEffect(() => {
    const sync = (event: KeyboardEvent) => setPressed(event.metaKey || event.ctrlKey);
    const clear = () => setPressed(false);
    window.addEventListener('keydown', sync);
    window.addEventListener('keyup', sync);
    window.addEventListener('blur', clear);
    return () => {
      window.removeEventListener('keydown', sync);
      window.removeEventListener('keyup', sync);
      window.removeEventListener('blur', clear);
    };
  }, []);
  return pressed;
}

const GOAL_CONTROL_STATUS = {
  pause: { from: ['active'], to: 'paused' },
  resume: { from: ['paused'], to: 'active' },
  clear: { from: ['active', 'paused'], to: 'stopped' }
} as const;

function goalControlTargets(
  goals: readonly SessionGoalView[],
  control: SessionGoalControl
): { goal: SessionGoalView; status: 'active' | 'paused' | 'stopped' }[] {
  const { from, to } = GOAL_CONTROL_STATUS[control];
  return goals
    .filter((goal) => from.some((status) => status === goal.status))
    .map((goal) => ({ goal, status: to }));
}

/** The resident KeeBot handoff: an explicit @KeeBot mention (or a selected
 * agent carrying that name) moves the message to the KeeBot home session
 * instead of submitting here. */
const KEE_BOT_NAME = 'KeeBot';

export interface SessionComposerSurface {
  projectPicker?: JSX.Element | null;
  composer: JSX.Element;
  ready: boolean;
  value: string;
  attachmentNames: string[];
  preparePrompt: (text: string, keepExisting?: boolean) => void;
  addFiles: (files: File[]) => void;
  startFresh: () => boolean;
}

export interface SessionComposerAdapterProps {
  remoteComposer?: import('@keeco/contracts').PeerSessionComposer | undefined;
  modelSelectionActive?: boolean;
  workspaceCommands?: readonly import('@keeco/components/advanced/AgentInputComposer').AgentInputComposerCommand[];
  workspaceCommandError?: string;
  workspaceAction?: AgentInputComposerExtensionAction | undefined;
  workspaceActions?: readonly AgentInputComposerExtensionAction[];
  /** Hosts may arrange introductory content around the same complete composer. */
  renderSurface?: (surface: SessionComposerSurface) => JSX.Element;
  contributions?: readonly SessionComposerContribution[];
  commands?: SessionPanelBinding['commands'];
  composerPolicy?: SessionPanelBinding['composerPolicy'];
  onRequestCommands?: () => void;
  onPluginHumanInput?: (text: string) => Promise<boolean>;
  onNavigationGuard?: (guard: (() => boolean) | undefined) => void;
  showStart?: boolean;
  /** Background or remote home surfaces leave local setup to the active composer. */
  promptForModelSetup?: boolean;
  /** The conversation header's project slot: the project control portals there. */
  projectHeaderSlot?: HTMLElement | null;
  focusRequest?: string;
  /** Router intent key; keeps fresh-draft preparation ahead of user editing. */
  freshStartKey?: string;
  projectContext?: {
    projectId: string | null;
    onChange: (projectId: string | null) => void;
    onRestore: () => void;
  };
  scope: SessionDraftScope;
  session: UseSessionViewResult;
  onSubmitted?: () => void;
  onPluginWebsite?: (url: string, reveal: boolean) => Promise<string>;
  /** Session archived: input disabled (the server also refuses). */
  locked?: boolean;
  agentId?: string;
  agentInstallationId?: string;
  agentInstallationRevisionId?: string;
  agentName?: string;
  onAgentChange?: (agent: AgentInputComposerAgent | undefined) => void;
  /**
   * External reference request (产物「继续修改」): fills the composer with a
   * pending question. Appends when a draft exists — never overwrites it.
   */
  prefill?: {
    oncePerNavigation?: boolean;
    pluginDraft?: SessionPluginDraft;
    plugins?: SessionPluginSelection[];
    text: string;
    key: string | number;
    clearSkillSelections?: boolean;
    resourceReference?: { resourceId: string; versionRef: string };
    /** Explicit user-requested visual references, uploaded through the normal attachment owner. */
    files?: File[];
    attachmentIds?: string[];
    skillReference?: SessionSkillSelection & { name: string };
    skillReferences?: (SessionSkillSelection & { name: string })[];
  };
  /** Waiting approvals/questions above the input; new-draft project selection yields to them. */
  attachedTop?: ReactNode;
  /** DSH question takeover: keep the ordinary draft mounted while answering. */
  questionPanel?: ReactNode;
  /**
   * 交互面板标记的目标（§12.3）：随下一次补充（steer）发送——那是标注到
   * 模型的唯一路径；无运行中任务时保存在这里等待。宿主拥有列表状态。
   */
  pendingAnnotations?: SessionTargetAnnotationMark[];
  onRemoveAnnotation?: (index: number) => void;
  /** 本次补充已携带标注发送成功：宿主清空待发列表。 */
  onAnnotationsSent?: () => void;
  /** A queued message to edit here; sending replaces it where it is queued. */
  queueEditRequest?: { inputId: string; key: number };
  /** The edit saved, was cancelled, or its message left the queue. */
  onQueueEditSettled?: () => void;
}

export default function SessionComposerAdapter(props: SessionComposerAdapterProps): JSX.Element {
  const { user } = useAuth();
  const remote = useRemoteSession();
  const { scope, session, agentId } = props;
  const userId = user?.id;
  const operationScope = (userId ?? 'guest') + ':' + scope;
  // The parent remounts on the server-issued recovery ID. The local marker
  // prevents a later reload from overwriting edits to this recovered draft.
  const [recoveryApplied] = useState(() =>
    applySessionRecoveryDraft(userId, scope, session.state.session?.recovery)
  );
  const input = useRef<ComposerInputActions | null>(null);
  const storage = useMemo(() => sessionComposerStorage(userId, scope), [userId, scope]);
  return (
    <SessionComposerIntegrations
      storage={storage}
      operationScope={operationScope}
      remote={Boolean(remote)}
      revoked={session.state.connection === 'revoked'}
      external={sessionComposer.isDelegated(agentId)}
      submitting={session.submitting}
      input={input}
    >
      {(bindings) => (
        <SessionComposerContent
          {...props}
          recoveryApplied={recoveryApplied}
          operationScope={operationScope}
          input={input}
          bindings={bindings}
        />
      )}
    </SessionComposerIntegrations>
  );
}

function SessionComposerContent({
  recoveryApplied,
  operationScope,
  input,
  bindings,
  remoteComposer,
  workspaceCommands = [],
  workspaceCommandError,
  workspaceAction,
  workspaceActions = [],
  scope,
  contributions = [],
  session,
  onSubmitted,
  onPluginWebsite,
  locked,
  agentId,
  agentInstallationId,
  agentInstallationRevisionId,
  agentName,
  onAgentChange,
  prefill,
  showStart,
  promptForModelSetup = true,
  projectHeaderSlot,
  modelSelectionActive = true,
  focusRequest,
  freshStartKey,
  attachedTop,
  questionPanel,
  pendingAnnotations,
  onRemoveAnnotation,
  onAnnotationsSent,
  queueEditRequest,
  onQueueEditSettled,
  projectContext,
  onNavigationGuard,
  commands,
  composerPolicy,
  onRequestCommands,
  onPluginHumanInput,
  renderSurface
}: SessionComposerAdapterProps & {
  recoveryApplied: boolean;
  operationScope: string;
  input: RefObject<ComposerInputActions | null>;
  bindings: ComposerBinding[];
}): JSX.Element {
  useInterfaceLanguage();
  const documentReferences = useMemo(
    () => bindings.flatMap((binding) => binding.documentReferences ?? []),
    [bindings]
  );
  const draftOwner = bindings.find((binding) => binding.draft);
  const pluginDraft = draftOwner?.draft;
  const feedback = bindings.find((binding) => binding.feedback)?.feedback;
  const pluginGoalDisabledReason = bindings.find(
    (binding) => binding.goalDisabledReason
  )?.goalDisabledReason;
  const { user, status } = useAuth();
  const { requestLogin } = useAuthChallenge();
  const signedIn = status === 'authenticated';
  const compactViewport = useMobileForm();
  const mobileStart = Boolean(compactViewport && showStart && !renderSurface);
  const mobileComposer = useContext(MobileHomeComposerContext) || mobileStart;
  const [draftTarget, setDraftTarget] = useState<HTMLDivElement | null>(null);
  const remoteSession = useRemoteSession();
  const { pendingSessionSubmission } = useSessionSubmission();
  const goalsUnavailable = user?.unavailableFeatures?.includes('sessionGoals');
  const goalUnavailableReason = goalsUnavailable
    ? interfaceCopy('此版本暂不支持目标，请更新应用或切换到执行模式。')
    : undefined;
  const remoteAttachments = useMemo(
    () => (remoteSession ? createRemoteSessionAttachments(remoteSession) : undefined),
    [remoteSession]
  );
  const remoteActions = liveRemoteActions(remoteSession, session.state);
  const peerOptions = sessionPeers.useComposerOptions(
    remoteSession && sessionPeers.composerKey
      ? sessionPeers.composerKey(authSubjectId(user) ?? '', scope)
      : '',
    remoteSession &&
      remoteSession.pairingId === remoteSession.grantId &&
      remoteActions.includes('input.submit')
      ? remoteComposer
      : undefined,
    Boolean(locked || session.submitting)
  );
  const remoteAttachmentsAllowed =
    remoteActions.includes('attachment.submit') && remoteActions.includes('input.submit');
  const stopAllowed = !remoteSession || remoteActions.includes('control.stop');
  const {
    getRunApprovalMode,
    changeRunApprovalMode,
    changeRunRetryModel,
    createEmptySession,
    createSessionDraft,
    keeBotHandoff,
    listSessionGoals,
    controlSessionGoal
  } = useSessionApi();
  const delegated = sessionComposer.isDelegated(agentId);
  const readLocalModels = modelSelectionActive && signedIn && !remoteSession && !delegated;
  const defaultModel = useUserDefaultModel({ enabled: readLocalModels });
  const userId = user?.id;

  // Selected-agent tokens reconcile in the child on mount. Restore text first
  // so that reconciliation cannot overwrite a saved draft with only its mention.
  const [value, setValue] = useState(() => loadSessionDraft(userId, scope));
  const valueRef = useRef(value);
  valueRef.current = value;

  const [draftPreparing, setDraftPreparing] = useState(false);
  const draftPreparation = useRef<AbortController | null>(null);
  useEffect(() => {
    setDraftPreparing(false);
    return () => {
      draftPreparation.current?.abort();
      draftPreparation.current = null;
    };
  }, [operationScope]);

  const [pluginDeciding, setPluginDeciding] = useState(false);
  const [previewAttachment, setPreviewAttachment] = useState<AgentAttachmentView>();
  // Capability selections load once per (user, scope) and persist as one
  // draft — refresh recovery for everything admission re-verifies anyway.
  const [initialCapabilities] = useState(() => ({
    ...loadSessionCapabilities(userId, scope),
    ...(recoveryApplied
      ? { runtimeMode: session.state.session?.recovery?.draft.runtimeMode ?? null }
      : {})
  }));
  const [capabilitiesScope, setCapabilitiesScope] = useState(operationScope);
  const [goalMode, setGoalMode] = useState(initialCapabilities.goal === true);
  // T8 统一附件组件: the shared upload/restore machine (also the agent debug
  // conversation's). Refs restore asynchronously (server views re-fetched in
  // the hook); until that restore settles for THIS scope the in-memory list
  // is NOT authoritative — persisting it would drop stored refs. State inside
  // the hook: the settle flip re-runs the save effect below so the restored
  // draft converges.
  const attachmentsApi = useSessionAttachments({
    transport: remoteAttachments,
    scope,
    userId,
    scopeKey: operationScope,
    restoreRefs: () =>
      recoveryApplied && session.state.session?.recovery
        ? session.state.session.recovery.draft.attachmentVersionIds.map((fileId) => ({
            fileId,
            name: interfaceCopy('正在恢复附件'),
            mimeType: 'application/octet-stream',
            sizeBytes: 0
          }))
        : loadSessionAttachmentRefs(userId, scope)
  });
  const {
    attachments,
    restoreSettled: attachmentRestoreSettled,
    handleFiles,
    removeAttachment,
    removeMany,
    submitRefs,
    uploadedRefs
  } = attachmentsApi;
  const [modelId, setModelId] = useState(initialCapabilities.modelId);
  const [parameterScope, setParameterScope] = useState(initialCapabilities.parameterScope);
  const [knowledgeBaseIds, setKnowledgeBaseIds] = useState<string[]>(
    initialCapabilities.knowledgeBaseIds
  );
  const [runtimeModeSelection, setRuntimeModeSelection] =
    useState<SessionRuntimeModeSelection | null>(initialCapabilities.runtimeMode);
  type References = { resourceId: string; versionRef: string }[];
  const [referenceDraft, setReferenceDraft] = useState(() => ({
    key: operationScope,
    values: loadSessionReferences(userId, scope)
  }));
  const resourceReferences = referenceDraft.key === operationScope ? referenceDraft.values : [];
  const setResourceReferences = useCallback(
    (update: References | ((prior: References) => References)) => {
      setReferenceDraft((prior) => ({
        key: operationScope,
        values:
          typeof update === 'function'
            ? update(prior.key === operationScope ? prior.values : [])
            : update
      }));
    },
    [operationScope]
  );

  const [catalogView, setCatalogView] = useState<'plus' | 'slash' | 'mention' | 'skill'>();
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const showingCommands = catalogView === 'slash' || (catalogView === 'plus' && !compactViewport);
  const [pendingLaunch, setPendingLaunch] = useState<{
    scope: string;
    key: string | number;
  }>();
  const [launchAttempt, setLaunchAttempt] = useState(0);
  const launchBlocked =
    pendingLaunch?.scope === operationScope && pendingLaunch.key === prefill?.key;
  const activeScope = useRef(operationScope);
  activeScope.current = operationScope;
  const [notice, setNotice] = useState<ReactNode>();
  const capabilities = sessionComposer.useCapabilities({
    operationScope,
    activeScope,
    signedIn,
    remoteSession: Boolean(remoteSession),
    showingCommands,
    catalogView,
    scope,
    userId,
    prefill,
    agentId,
    setNotice,
    locked,
    tenantId: user?.tenantId,
    knowledgeBaseIds,
    setKnowledgeBaseIds
  });
  const { prepareLaunch } = capabilities;
  const [appendMode] = useMessageAppendMode(userId);
  const [stopPending, setStopPending] = useState(false);
  const [keeHandoffPending, setKeeHandoffPending] = useState(false);
  const wantsCommands = showingCommands || value.trimStart().startsWith('/');
  useEffect(() => {
    if (wantsCommands && signedIn) onRequestCommands?.();
  }, [wantsCommands, signedIn, onRequestCommands]);
  const leadingCommand = /^\/([a-z][a-z0-9-]*)(?:\s|$)/.exec(value.trim())?.[1];
  const displayCommand = useAssetDisplay();
  const commandCatalog = useComposerCommandCatalog();
  // A typed leading command is the next turn's task mode, never a steer of the running one.
  const leading = parseLeadingSessionCommand(value.trim(), commandCatalog);
  const isPluginCommand = commands?.some((command) => command.id === leadingCommand) ?? false;
  const isSessionCommand = isPluginCommand || leading !== null;
  // A chip change during a running turn is queued for the next turn; sealed
  // authority is never rewritten mid-run.
  const [modeSwitch, setModeSwitch] = useState<{
    runId: string;
    mode: SessionTaskMode;
    previous: SessionTaskMode;
    override: SessionTaskMode | undefined;
  }>();
  const busy = session.state.liveRun != null;
  const waitingToStart =
    !session.state.session?.dispatchPaused && hasPendingSessionInput(session.state);
  const canAppendOrQueue =
    !stopPending &&
    !delegated &&
    !session.state.session?.externalAgent &&
    !resourceReferences.length &&
    !documentReferences.length &&
    !goalMode &&
    !isSessionCommand &&
    !modeSwitch &&
    !capabilities.requiresNextTurn;
  const canAppend = canAppendOrQueue && canAppendToSession(session.state);

  const sendMode =
    canAppend && (feedback?.active || appendMode === 'immediate') ? 'steer' : 'advance';
  // Queueing while a run is live (including while canceling) or while an
  // earlier turn is waiting to start — whenever dispatch is unpaused and the
  // button reads "加入队列" — is an explicit queue admission, not a fresh
  // advance: an empty plugin selection then stays empty instead of acquiring
  // host defaults and inherited plugin tools (Issue #154). "Send now",
  // paused-dispatch sends and reviewed-plan executions still ride advance inputs.
  const sendKind: 'advance' | 'steer' | 'queue' =
    sendMode === 'steer'
      ? 'steer'
      : canAppendOrQueue && !session.state.session?.dispatchPaused && (busy || waitingToStart)
        ? 'queue'
        : 'advance';
  // The modifier reverses the configured delivery for one send.
  const reverseDelivery =
    !feedback && canAppendToSession(session.state)
      ? appendMode === 'immediate'
        ? 'queue'
        : 'now'
      : undefined;
  const modifierPressed = usePrimaryModifierPressed();
  const [taskDefaults] = useUserTaskDefaults();
  // Persist only explicit composer overrides. Unselected controls continue to
  // inherit settings, including while the home composer stays mounted.
  const [executionOverrides, setExecutionOptions] = useState<SessionExecutionOptions>(
    initialCapabilities.executionOptions
  );
  const executionOptions = useMemo<SessionExecutionOptions>(
    () => ({
      approvalMode: taskDefaults.permission,
      thinkingEffort: taskDefaults.thinking,
      speedPreference: taskDefaults.speed,
      modelParameters: {},
      ...executionOverrides
    }),
    [taskDefaults.permission, taskDefaults.thinking, taskDefaults.speed, executionOverrides]
  );
  // The chip and typed commands are the person's standing choice for plain messages.
  // Without either, the latest turn's mode carries over, such as a plan the assistant queued.
  const standingTaskMode: SessionTaskMode =
    composerPolicy?.taskMode ??
    executionOptions.taskMode ??
    session.state.session?.lastTaskMode ??
    'execute';
  const taskHandoff = useMemo(() => pendingTaskHandoff(session.state), [session.state]);
  const [dismissedHandoff, setDismissedHandoff] = useState<string>();
  const [adoption, setAdoption] = useState<{
    mode: TaskHandoffView['mode'];
    text: string;
  }>();
  const liveRunId = liveRootRunId(session.state);
  const canStopMobile = Boolean(
    stopAllowed &&
    session.state.control?.canStop &&
    session.state.control.sessionId === session.state.session?.id &&
    session.state.connection !== 'revoked'
  );
  useEffect(() => {
    if (modeSwitch && liveRunId !== modeSwitch.runId) setModeSwitch(undefined);
  }, [liveRunId, modeSwitch]);
  const [submitFailure, setSubmitFailure] = useState<string>();
  const [pickingFolder, setPickingFolder] = useState(false);
  const folderAction = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  const [folderDialog, setFolderDialog] = useState<{
    selection?: LocalFolderSelection;
  }>();
  const [contributionCreating, setContributionCreating] = useState(false);
  const contributionCreation = useRef<
    | {
        scope: string;
        owner: object;
        contributionKey: string;
        commandKey: string;
        pending: boolean;
      }
    | undefined
  >(undefined);
  const contributionScope = useMemo(() => ({}), [operationScope]);
  const currentContributionScope = useRef(contributionScope);
  const currentContributions = useRef(contributions);
  currentContributions.current = contributions;
  currentContributionScope.current = contributionScope;
  useEffect(() => {
    currentContributionScope.current = contributionScope;
    contributionCreation.current = undefined;
    setContributionCreating(false);
    setPickingFolder(false);
    setFolderDialog(undefined);
    return () => {
      currentContributionScope.current = {};
    };
  }, [contributionScope]);
  const navigate = useNavigate();
  const location = useLocation();
  async function openContribution(contribution: SessionComposerContribution) {
    const action = contribution.action;
    if (!action || action.disabledReason || preparingFresh || locked) return;
    if (!signedIn || !userId) {
      requestLogin();
      return;
    }
    if (session.state.session?.id || scope.startsWith('session:')) {
      if (action.onOpen) action.onOpen();
      else if (session.state.session?.id)
        navigate(
          `/session/${session.state.session.id}?${new URLSearchParams(action.newSession.query)}`
        );
      return;
    }
    if (contributionCreation.current?.pending || projectSwitchBlocked) return;
    if (
      contributionCreation.current?.scope !== operationScope ||
      contributionCreation.current?.contributionKey !== contribution.key
    )
      contributionCreation.current = {
        scope: operationScope,
        owner: contributionScope,
        contributionKey: contribution.key,
        commandKey: createClientIdempotencyKey('plugin-session'),
        pending: false
      };
    const creation = contributionCreation.current;
    creation.pending = true;
    setContributionCreating(true);
    try {
      const receipt = await createEmptySession({
        commandKey: creation.commandKey,
        title: action.newSession.title,
        ...(projectContext?.projectId ? { projectId: projectContext.projectId } : {})
      });
      if (currentContributionScope.current !== creation.owner) return;
      if (
        !currentContributions.current.some(
          (entry) => entry.key === creation.contributionKey && entry.action
        )
      )
        return;
      if (!canCarryDraftRef.current()) {
        setNotice(interfaceCopy('请等待附件上传或恢复完成；失败的附件请先重试或移除。'));
        return;
      }
      saveSessionDraftSnapshot(
        userId,
        `session:${receipt.sessionId}`,
        currentSnapshotRef.current()
      );
      navigate(`/session/${receipt.sessionId}?${new URLSearchParams(action.newSession.query)}`);
    } catch (cause) {
      if (currentContributionScope.current === creation.owner)
        setNotice(cause instanceof Error ? cause.message : interfaceCopy('操作失败，请重试。'));
    } finally {
      creation.pending = false;
      if (currentContributionScope.current === creation.owner) setContributionCreating(false);
    }
  }
  const composerInput = useRef<HTMLTextAreaElement>(null);

  const handledFocusRequest = useRef<string | undefined>(undefined);
  useEffect(() => {
    const input = composerInput.current;
    if (!focusRequest || locked || !input || handledFocusRequest.current === focusRequest) return;
    let frames = 0;
    let cancelled = false;
    // The unified workspace keeps an offscreen twin composer mounted, and a
    // surface/Activity transition can make a single focus() a silent no-op on
    // a not-yet-focusable subtree. Retry until the focus actually lands; a
    // hidden twin never lands and stays pending without consuming the request.
    const attempt = () => {
      if (cancelled || handledFocusRequest.current === focusRequest) return;
      if (typeof input.checkVisibility === 'function' && !input.checkVisibility()) {
        if (++frames > 120) return;
        requestAnimationFrame(attempt);
        return;
      }
      input.focus();
      if (document.activeElement === input || ++frames > 120)
        handledFocusRequest.current = focusRequest;
      else requestAnimationFrame(attempt);
    };
    attempt();
    return () => {
      cancelled = true;
    };
  }, [focusRequest, locked]);
  const models = useSelfExecutionModels({
    enabled: readLocalModels,
    includePersonalProviders: true,
    selectedModelId:
      modelId === 'auto' ? (defaultModel.data?.effectiveModelId ?? undefined) : modelId,
    scopeKey: authSubjectId(user)
  });
  const defaultModelIssue =
    readLocalModels && modelId === 'auto' ? defaultModel.errorMessage : undefined;
  const defaultModelReadFailed = Boolean(defaultModelIssue && defaultModel.isError);
  const restrictedInput = Boolean(composerPolicy);
  const automaticModel = sessionComposer.useModelPolicy(
    readLocalModels && !agentId && !restrictedInput ? authSubjectId(user) : undefined,
    modelMenuOpen
  );
  const requiredModelUnavailable =
    readLocalModels &&
    restrictedInput &&
    (modelId === 'auto'
      ? !defaultModel.data?.available
      : !models.data?.some((model) => (model.modelCatalogId || model.modelId) === modelId));
  const effectiveModelId =
    modelId === 'auto' ? (defaultModel.data?.effectiveModelId ?? undefined) : modelId;
  const selectedParameterModel =
    modelId === 'auto' && automaticModel.dynamic
      ? undefined
      : models.data?.find((model) => (model.modelCatalogId || model.modelId) === effectiveModelId);
  const profile = resolveModelParameterProfile(selectedParameterModel);
  const currentParameterScope =
    profile &&
    JSON.stringify([
      effectiveModelId,
      selectedParameterModel?.providerId,
      selectedParameterModel?.upstreamModelId,
      selectedParameterModel?.sessionProtocol ?? selectedParameterModel?.nativeProtocols?.[0],
      profile.revision
    ]);
  const modelParameters =
    !parameterScope || parameterScope === currentParameterScope
      ? executionOptions.modelParameters
      : undefined;
  const chooseModel = useCallback(
    (choice: string) => {
      if (choice !== modelId) {
        setParameterScope(undefined);
        setExecutionOptions((current) => {
          const next = { ...current };
          delete next.thinkingEffort;
          delete next.speedPreference;
          delete next.modelParameters;
          return next;
        });
      }
      setModelId(choice);
    },
    [modelId]
  );
  useEffect(() => {
    for (const contribution of contributions) contribution.onModelChange?.(effectiveModelId);
  }, [contributions, effectiveModelId]);
  const fixedModelExpired =
    readLocalModels && !agentId && modelId !== 'auto' && models.selectedModelUnavailable;
  const nativeHistory = session.state.session?.externalAgent;
  const agentMention = catalogView === 'mention' || /^\s*@/u.test(value);
  const browsingAgents = signedIn && !remoteSession && (showingCommands || agentMention);
  const externalProvider = agentId?.startsWith('external:')
    ? externalAgentSelectionSchema.safeParse(agentId.slice('external:'.length)).data
    : undefined;
  const needsAgents = browsingAgents || (signedIn && !!agentId && !externalProvider);
  // @KeeBot 转交需要常驻主会话与来源会话同时在场；两者缺一就在发送时明示不可用。
  const keeHome = useKeeHomeSession(signedIn && !remoteSession && needsAgents);

  const directory = sessionComposer.useDirectory({
    signedIn,
    local: !remoteSession,
    showingCommands,
    mention: agentMention,
    agentId,
    nativeHistory,
    sessionId: session.state.session?.id
  });
  const selectableAgents = directory.choices;
  // The resident KeeBot surfaces through its published catalog agent (the only
  // catalog entry named KeeBot); a synthetic twin entry would trip the
  // duplicate-name guard and block the send entirely.
  const selectedAgentName =
    agentName ??
    (agentId ? selectableAgents.find((agent) => agent.id === agentId)?.name : undefined);
  const userIdRef = useRef<string | undefined>(userId);
  userIdRef.current = userId;

  // Load once per user+scope; save on every change (best-effort).
  useEffect(() => {
    const restoredText =
      recoveryApplied && session.state.session?.recovery
        ? session.state.session.recovery.draft.text
        : loadSessionDraft(userIdRef.current, scope);
    // Prefill runs in this same effect flush, before React commits setValue.
    valueRef.current = restoredText;
    setValue(restoredText);
    // Attachment state resets inside the shared hook's restore effect.
    setPreviewAttachment(undefined);

    const restored = loadSessionCapabilities(userId, scope);
    setGoalMode(restored.goal === true);
    if (recoveryApplied)
      restored.runtimeMode = session.state.session?.recovery?.draft.runtimeMode ?? null;
    setCapabilitiesScope(operationScope);
    setModelId(restored.modelId);
    setParameterScope(restored.parameterScope);
    setKnowledgeBaseIds(restored.knowledgeBaseIds);
    setSelectedPlugins(restored.plugins);
    setRuntimeModeSelection(restored.runtimeMode);
    setExecutionOptions(restored.executionOptions);
    setResourceReferences(loadSessionReferences(userId, scope));
    setNotice(undefined);
  }, [scope, userId, setResourceReferences]);
  // Each adapter is keyed by Session; a scope change cannot overwrite another draft.
  useEffect(() => {
    if (referenceDraft.key === operationScope)
      saveSessionReferences(userId, scope, referenceDraft.values);
  }, [userId, scope, referenceDraft, operationScope]);
  const persist = useCallback(
    (text: string) => {
      saveSessionDraft(userIdRef.current, scope, text);
    },
    [scope]
  );
  const modelChoices = useMemo(
    () =>
      (models.data ?? [])
        .filter((model) => !model.unavailableReason)
        .map((model) => ({
          id: model.modelCatalogId || model.modelId,
          label: model.displayName || model.modelId
        })),
    [models.data]
  );
  useEffect(() => {
    for (const contribution of contributions) contribution.onModelsChange?.(modelChoices);
  }, [contributions, modelChoices]);
  const addToDraft = useCallback(
    (text: string) => {
      const next = valueRef.current.trim() ? `${valueRef.current}\n${text}` : text;
      valueRef.current = next;
      setValue(next);
      persist(next);
      composerInput.current?.focus();
    },
    [persist]
  );
  useEffect(() => {
    for (const contribution of contributions) contribution.onDraft?.(addToDraft);
  }, [contributions, addToDraft]);

  useImperativeHandle(
    input,
    () => ({
      text: () => valueRef.current,
      replace: (text) => {
        valueRef.current = text;
        setValue(text);
        persist(text);
      },
      append: addToDraft,
      focus: () => composerInput.current?.focus(),
      notice: setNotice
    }),
    [addToDraft, persist]
  );
  const [selectedPlugins, setSelectedPlugins] = useState<SessionPluginSelection[]>(
    initialCapabilities.plugins
  );
  const sessionPlugins = useSessionPlugins(
    selectedPlugins,
    setSelectedPlugins,
    bindings.find((binding) => binding.pluginDisabledReason)?.pluginDisabledReason,
    onPluginWebsite ? { open: onPluginWebsite, onError: setNotice } : undefined
  );
  const { current: currentPlugins } = sessionPlugins;

  // External reference request: append to the existing draft, never replace.
  const lastPrefillKey = useRef<string | number | undefined>(undefined);
  useEffect(() => {
    if (!prefill || prefill.key === lastPrefillKey.current) return;
    lastPrefillKey.current = prefill.key;
    setPendingLaunch(undefined);
    if (
      prefill.oncePerNavigation &&
      hasConsumedSessionLaunch(userIdRef.current, scope, prefill.key)
    )
      return;
    if (!prepareLaunch && (prefill.skillReference || prefill.skillReferences?.length)) {
      setNotice(interfaceCopy('当前入口不可用。'));
      return;
    }
    const launch = prepareLaunch?.(prefill);
    if (launch?.error) {
      setNotice(launch.error);
      return;
    }
    if (launch?.blocked) {
      setPendingLaunch({ scope: operationScope, key: prefill.key });
      return;
    }
    if (prefill.oncePerNavigation && !consumeSessionLaunch(userIdRef.current, scope, prefill.key))
      return;
    if (prefill.pluginDraft) {
      const owner = bindings.find((binding) => binding.pluginId === prefill.pluginDraft?.pluginId);
      const error = owner?.prefill
        ? owner.prefill(prefill.pluginDraft.value)
        : interfaceCopy('无法加载插件草稿，请重新选择。');
      if (error) {
        setNotice(error);
        return;
      }
    }
    if (prefill.plugins) setSelectedPlugins(prefill.plugins);
    if (prefill.files?.length) handleFiles(prefill.files);
    if (prefill.attachmentIds?.length)
      void Promise.all(
        prefill.attachmentIds.map((id) => attachmentsApi.importAttachment(id, true))
      ).catch(() => setNotice(interfaceCopy('部分附件未能恢复，请检查附件后再发送。')));
    if (prefill.resourceReference) {
      const reference = prefill.resourceReference;
      setResourceReferences((prior) =>
        prior.some(
          (entry) =>
            entry.resourceId === reference.resourceId && entry.versionRef === reference.versionRef
        )
          ? prior
          : [...prior, reference].slice(-16)
      );
    }
    launch?.commit();
    if (!prefill.text.trim()) {
      composerInput.current?.focus();
      return;
    }
    const current = valueRef.current;
    let next = current.trim() ? `${current}\n${prefill.text}` : prefill.text;
    // A command-only navigation selects the command at the start of the unsent draft.
    if (prefill.oncePerNavigation && /^\/[a-z][a-z0-9-]* $/.test(prefill.text)) {
      const previous = current.match(/^(\/[a-z][a-z0-9-]*)(?:\s+|$)/);
      const selected =
        previous &&
        (previous[1] === prefill.text.trim() ||
          commands?.some((command) => command.command === previous[1]));
      next = prefill.text + (selected ? current.slice(previous[0].length) : current);
    }
    valueRef.current = next;
    setValue(next);
    persist(next);
    composerInput.current?.focus();
  }, [
    prefill,
    commands,
    persist,
    prepareLaunch,
    handleFiles,
    operationScope,
    scope,
    launchAttempt
  ]);

  // Editing a queued message loads it here in place of the draft; sending
  // replaces the queued text without changing its position or attachments.
  const [queueEdit, setQueueEdit] = useState<{
    inputId: string;
    key: number;
    stash: string;
  }>();
  const [queueEditSubmitScope, setQueueEditSubmitScope] = useState<string>();
  const queueEditSubmissionRef = useRef<string | undefined>(undefined);
  const queueEditSubmitting = queueEditSubmitScope === operationScope;
  const lastQueueEditKey = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!queueEditRequest || queueEditRequest.key === lastQueueEditKey.current) return;
    lastQueueEditKey.current = queueEditRequest.key;
    const queued = session.state.inputs.find((input) => input.id === queueEditRequest.inputId);
    if (!queued || queued.status !== 'queued' || queued.text === undefined) {
      onQueueEditSettled?.();
      return;
    }
    const draftBeforeEdit = valueRef.current;
    setQueueEdit((current) => {
      const preserveStash =
        current &&
        session.state.inputs.some(
          (input) => input.id === current.inputId && input.status === 'queued'
        );
      return {
        inputId: queued.id,
        key: queueEditRequest.key,
        stash: preserveStash ? current.stash : draftBeforeEdit
      };
    });
    valueRef.current = queued.text;
    setValue(queued.text);
    persist(queued.text);
    composerInput.current?.focus();
  }, [queueEditRequest]);
  // A message that left the queue releases the editor; its text stays as a plain draft.
  const editingQueued =
    queueEdit &&
    session.state.inputs.some(
      (input) => input.id === queueEdit.inputId && input.status === 'queued'
    )
      ? queueEdit
      : undefined;
  useEffect(() => {
    if (queueEdit && !editingQueued) {
      setQueueEdit(undefined);
      onQueueEditSettled?.();
    }
  }, [queueEdit, editingQueued]);
  const settleQueueEdit = (draft?: string) => {
    if (draft !== undefined) {
      valueRef.current = draft;
      setValue(draft);
      persist(draft);
    }
    setQueueEdit(undefined);
    onQueueEditSettled?.();
  };

  // In-session runtime mode (2026-10-01 handoff G1): same catalog and exact
  // pin discipline as the desktop one-shot — the saved {id, revision} rides
  // the submit and the server re-verifies it at admission.
  const runtimeModeCatalog = useRuntimeModes(signedIn && !remoteSession && !delegated);
  const effectiveRuntimeMode = selectedRuntimeMode(
    runtimeModeCatalog.data,
    runtimeModeSelection ?? undefined
  );
  const runtimeModeDrift =
    Boolean(runtimeModeSelection) &&
    !runtimeModeCatalog.isLoading &&
    !runtimeModeCatalog.error &&
    !effectiveRuntimeMode;

  // Capability drafts save only after the restore for THIS scope applied —
  // a stale pre-restore render never writes another scope's values here.
  useEffect(() => {
    if (capabilitiesScope !== operationScope) return;
    saveSessionCapabilities(userIdRef.current, scope, {
      modelId,
      ...(goalMode ? { goal: true as const } : {}),
      knowledgeBaseIds,
      plugins: selectedPlugins,
      executionOptions: executionOverrides,
      parameterScope,
      runtimeMode: runtimeModeSelection
    });
  }, [
    capabilitiesScope,
    operationScope,
    scope,
    modelId,
    knowledgeBaseIds,
    selectedPlugins,
    executionOverrides,
    parameterScope,
    goalMode,
    runtimeModeSelection
  ]);
  // Uploaded attachment drafts: the server holds the bytes; a reload re-fetches
  // the real views (never reconstructed ones) until they settle again. Never
  // persist before the restore settled — an empty pre-restore draft would
  // delete the stored refs and lose the upload across the reload.
  useEffect(() => {
    if (capabilitiesScope !== operationScope) return;
    if (!attachmentRestoreSettled) return;
    saveSessionAttachmentRefs(userIdRef.current, scope, uploadedRefs);
  }, [capabilitiesScope, operationScope, scope, uploadedRefs, attachmentRestoreSettled]);

  const [projectConflict, setProjectConflict] = useState<{
    project: ProjectView | null;
    target: SessionDraftScope;
    snapshot: SessionDraftSnapshot;
    expected: SessionDraftSnapshot;
  }>();
  const [preparedFreshKey, setPreparedFreshKey] = useState<string>();
  const freshPreparation = freshStartKey ? `${operationScope}:${freshStartKey}` : undefined;
  const preparingFresh = Boolean(freshPreparation && preparedFreshKey !== freshPreparation);
  const [modelSetupOpen, setModelSetupOpen, automaticModelSetup] = useModelSetupPrompt(
    authSubjectId(user),
    promptForModelSetup &&
      readLocalModels &&
      !preparingFresh &&
      !locked &&
      !session.state.session &&
      modelId === 'auto' &&
      defaultModel.isSuccess &&
      !defaultModel.data?.available &&
      (!defaultModel.data?.defaultModelId || defaultModel.data.defaultModelId === 'auto')
  );
  const contributionNavigationReason = contributions.find(
    (entry) => entry.navigationDisabledReason
  )?.navigationDisabledReason;
  const existingSession = session.state.session;
  const awaitingSession =
    !remoteSession &&
    scope.startsWith('session:') &&
    (session.state.status !== 'ready' ||
      !existingSession ||
      scope !== 'session:' + existingSession.id);
  const incomingDisabled =
    Boolean(locked || editingQueued || projectConflict || session.pendingFirstMessage) ||
    !signedIn ||
    !authSubjectId(user) ||
    !attachmentRestoreSettled ||
    awaitingSession ||
    session.submitting ||
    draftPreparing ||
    preparingFresh ||
    restrictedInput ||
    Boolean(remoteSession && !remoteAttachmentsAllowed);
  const appendIncoming = (text: string) => {
    const visible = activeScope.current === operationScope;
    const current = visible ? valueRef.current : loadSessionDraft(userId, scope);
    const next = current.trim() ? current + '\n' + text : text;
    saveSessionDraft(userId, scope, next);
    if (visible) {
      valueRef.current = next;
      setValue(next);
    }
  };
  const composerVisible = () =>
    Boolean(
      composerInput.current &&
      !composerInput.current.closest('[hidden],[inert],[aria-hidden="true"]')
    );
  const mobileMedia = useMobileMediaPicker(
    attachmentsApi.importAttachment,
    incomingDisabled,
    operationScope,
    appendIncoming,
    {
      owner: authSubjectId(user),
      remote: Boolean(remoteSession),
      shareFiles:
        !remoteSession && submitRefs.length === attachments.length ? submitRefs : undefined,
      onShareError: setNotice,
      active: composerVisible
    }
  );
  const homeSelection = useContext(HomeSelectionContext);
  const draftEntry = useContext(MobileDraftEntryContext);
  const entryNotice = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (
      (!homeSelection && !draftEntry) ||
      !isLocalOwner(user) ||
      !userId ||
      incomingDisabled ||
      mobileMedia.busy ||
      remoteSession ||
      existingSession ||
      scope !== 'new' ||
      !modelSelectionActive ||
      location.pathname !== '/' ||
      location.search ||
      location.state ||
      capabilitiesScope !== operationScope ||
      activeScope.current !== operationScope ||
      !composerVisible()
    )
      return;
    if (draftEntry && draftEntry.ownerId === user.ownerId) {
      if (!mobileMedia.readyForEntry) return;
      const destination = draftEntry.take();
      if (!destination) return;
      const warn = (message: string) => {
        entryNotice.current = interfaceCopy(message);
        setNotice(entryNotice.current);
      };
      if (mobileMedia.unfinished || mobileMedia.incomingShare) {
        warn('请先完成待处理的附件，再从系统入口重试。');
        return;
      }
      const pick =
        destination === 'photo'
          ? mobileMedia.nativeCapture?.photo
          : destination === 'photos'
            ? mobileMedia.selectPhotos
            : mobileMedia.selectFile;
      if (pick) {
        if (entryNotice.current && notice === entryNotice.current) setNotice(undefined);
        entryNotice.current = undefined;
        pick();
      } else
        warn(
          destination === 'photo'
            ? '当前无法拍照，请检查相机和相机插件。'
            : destination === 'photos'
              ? '当前无法选择照片，请检查照片插件。'
              : '当前无法选择文件，请检查文件插件。'
        );
      return;
    }
    if (!homeSelection || user.ownerId !== homeSelection.ownerId) return;
    homeSelection.receive((text) => {
      if (text) appendIncoming(text);
      composerInput.current?.focus();
    });
  });
  const projectSwitchBlocked =
    mobileMedia.busy ||
    mobileMedia.unfinished ||
    contributionCreating ||
    pickingFolder ||
    draftPreparing ||
    Boolean(contributionNavigationReason) ||
    session.submitting ||
    !attachmentRestoreSettled ||
    attachments.some((item) => item.state === 'uploading' || !item.attachment);
  const projectSwitchReason = contributionCreating
    ? interfaceCopy('正在准备新会话…')
    : contributionNavigationReason
      ? contributionNavigationReason
      : session.submitting
        ? interfaceCopy('请等待发送结果后切换项目。')
        : interfaceCopy('请等待附件上传或恢复完成；失败的附件请先重试或移除。');
  const currentSnapshot = () =>
    sessionDraftSnapshotFrom({
      text: value,
      attachments: uploadedRefs,
      capabilities: {
        modelId,
        ...(goalMode ? { goal: true as const } : {}),
        knowledgeBaseIds,
        plugins: selectedPlugins,
        executionOptions: executionOverrides,
        parameterScope,
        runtimeMode: runtimeModeSelection
      },
      skills: capabilities.skills,
      references: resourceReferences,
      documents: documentReferences,
      pluginDraft:
        draftOwner && pluginDraft
          ? { pluginId: draftOwner.pluginId, value: pluginDraft.value }
          : undefined,
      agent: agentId
        ? {
            id: agentId,
            name: agentName ?? interfaceCopy('已选择智能体'),
            ...(agentInstallationId ? { installationId: agentInstallationId } : {}),
            ...(agentInstallationRevisionId
              ? { installationRevisionId: agentInstallationRevisionId }
              : {})
          }
        : undefined
    });
  const navigationGuardRef = useRef<() => boolean>(() => true);
  const currentSnapshotRef = useRef(currentSnapshot);
  currentSnapshotRef.current = currentSnapshot;
  const canCarryDraftRef = useRef<() => boolean>(() => true);
  canCarryDraftRef.current = () =>
    !mobileMedia.busy &&
    !mobileMedia.unfinished &&
    attachmentRestoreSettled &&
    !attachments.some((item) => item.state === 'uploading' || !item.attachment);
  navigationGuardRef.current = () => {
    if (!userId) return true;
    if (projectSwitchBlocked) {
      setNotice(projectSwitchReason);
      return false;
    }
    try {
      saveSessionDraftSnapshot(userId, scope, currentSnapshot());
      return true;
    } catch {
      setNotice(interfaceCopy('草稿未能保存，尚未离开当前项目。请恢复浏览器存储后重试。'));
      return false;
    }
  };
  useEffect(() => {
    onNavigationGuard?.(() => navigationGuardRef.current());
    return () => onNavigationGuard?.(undefined);
  }, [onNavigationGuard]);
  useEffect(() => {
    const beforeChange = (event: Event) => {
      if (!navigationGuardRef.current()) event.preventDefault();
    };
    window.addEventListener(BEFORE_WORK_CONTEXT_CHANGE, beforeChange);
    return () => window.removeEventListener(BEFORE_WORK_CONTEXT_CHANGE, beforeChange);
  }, []);
  function changeProject(project: ProjectView | null) {
    if (
      !projectContext ||
      !userId ||
      projectSwitchBlocked ||
      (project?.id ?? null) === projectContext.projectId
    )
      return;
    try {
      const snapshot = currentSnapshot();
      saveSessionDraftSnapshot(userId, scope, snapshot);
      const target: SessionDraftScope = project ? `project:${project.id}` : 'new';
      const expected = captureSessionDraft(userId, target);
      if (sessionDraftHasContent(expected) && sessionDraftHasContent(snapshot)) {
        setProjectConflict({ project, target, snapshot, expected });
      } else {
        if (sessionDraftHasContent(snapshot))
          transferSessionDraft(userId, target, snapshot, expected);
        projectContext.onChange(project?.id ?? null);
      }
    } catch (cause) {
      setNotice(sessionProjects?.message(cause) ?? interfaceCopy('当前入口不可用。'));
    }
  }
  function resolveProjectConflict(useCurrent: boolean) {
    if (!projectConflict || !projectContext || !userId || projectSwitchBlocked) return;
    try {
      if (useCurrent)
        transferSessionDraft(
          userId,
          projectConflict.target,
          projectConflict.snapshot,
          projectConflict.expected
        );
      setProjectConflict(undefined);
      projectContext.onChange(projectConflict.project?.id ?? null);
    } catch (cause) {
      setProjectConflict(undefined);
      setNotice(sessionProjects?.message(cause) ?? interfaceCopy('当前入口不可用。'));
    }
  }
  const submitBlocked =
    Boolean(locked) || awaitingSession || mobileMedia.busy || mobileMedia.unfinished;
  const currentProjectId = existingSession?.projectId ?? projectContext?.projectId ?? null;
  const projectAssignmentBlocked =
    projectSwitchBlocked ||
    !!locked ||
    !!session.state.liveRun ||
    hasPendingSessionInput(session.state);
  function selectProject(project: ProjectView | null) {
    if (!projectAssignmentBlocked) changeProject(project);
  }
  const presentingFirstMessage = Boolean(
    (showStart || renderSurface) && session.pendingFirstMessage
  );
  const presentingMessage =
    presentingFirstMessage ||
    (compactViewport && session.submitting && session.outgoingMessage === value.trim());
  const inputDisabled =
    draftPreparing || preparingFresh || presentingMessage || Boolean(locked) || !signedIn;
  const mobileProjectStart = mobileStart && !delegated;
  const mobileHomePicker = compactViewport && Boolean(renderSurface) && !delegated;
  const projectChrome =
    signedIn && sessionProjects && projectContext && !existingSession && !presentingFirstMessage ? (
      <div
        className="sess-project-context"
        hidden={compactViewport && !mobileProjectStart && !mobileHomePicker}
        aria-label={interfaceCopy('项目上下文')}
      >
        <sessionProjects.Picker
          projectId={currentProjectId}
          {...(compactViewport && !currentProjectId
            ? { triggerLabel: interfaceCopy('未归入项目') }
            : {})}
          disabled={projectAssignmentBlocked}
          onSelect={(project) => void selectProject(project)}
        />
        {projectContext && hasPreviousSessionDraft(userId, scope) ? (
          <ControlButton
            htmlType="button"
            className="sess-text-button"
            disabled={projectSwitchBlocked}
            onClick={() => {
              if (!userId) return;
              try {
                saveSessionDraftSnapshot(userId, scope, currentSnapshot());
                restorePreviousSessionDraft(userId, scope);
                projectContext.onRestore();
              } catch (cause) {
                setNotice(sessionProjects?.message(cause) ?? interfaceCopy('当前入口不可用。'));
              }
            }}
          >
            {interfaceCopy('恢复切换前的草稿')}
          </ControlButton>
        ) : null}
      </div>
    ) : null;

  const grantOwner = authSubjectId(user);
  const localFoldersEnabled =
    signedIn &&
    isLocalOwner(user) &&
    hostCapability('localFolders') &&
    !remoteSession &&
    !delegated &&
    !attachedTop;
  const localFolder = useSessionLocalFolder(
    grantOwner,
    existingSession?.id,
    currentProjectId,
    localFoldersEnabled &&
      !restrictedInput &&
      (!scope.startsWith('session:') || !!existingSession) &&
      (!existingSession || session.state.role === 'owner') &&
      !presentingFirstMessage &&
      !preparingFresh
  );
  const grantedFolders = useSessionGrantedFolders(
    grantOwner,
    existingSession?.id,
    localFoldersEnabled && !!existingSession && session.state.role === 'owner'
  );
  useEffect(() => {
    if (localFolder.error && localFolder.error !== grantedFolders.error)
      setNotice(localFolder.error.message);
  }, [localFolder.error, grantedFolders.error]);
  const canGrant = grantedFolders.available && !grantedFolders.error && !restrictedInput;
  const grantBlocked =
    pickingFolder || !!locked || grantedFolders.loading || !!grantedFolders.revoking;
  const grantScope = useMemo(
    () => ({}),
    [contributionScope, grantOwner, existingSession?.id, canGrant, locked]
  );
  const [grantPrompt, setGrantPrompt] = useState<{
    scope: object;
    selection: FolderGrantSelection;
  }>();
  const [folderDetailsOpen, setFolderDetailsOpen] = useState(false);
  const grantChooser = useRef<object | null>(null);
  useEffect(() => {
    setGrantPrompt(undefined);
    setFolderDetailsOpen(false);
    if (grantChooser.current) {
      grantChooser.current = null;
      setPickingFolder(false);
    }
  }, [grantScope]);
  async function chooseGrantFolder() {
    if (!canGrant || grantBlocked || grantChooser.current) return;
    grantChooser.current = grantScope;
    setGrantPrompt(undefined);
    setPickingFolder(true);
    try {
      const { selection } = await grantedFolders.choose();
      if (selection && grantChooser.current === grantScope)
        setGrantPrompt({ scope: grantScope, selection });
    } catch (cause) {
      if (grantChooser.current === grantScope)
        setNotice(sessionProjects?.message(cause) ?? interfaceCopy('当前入口不可用。'));
    } finally {
      if (grantChooser.current === grantScope) {
        grantChooser.current = null;
        setPickingFolder(false);
      }
    }
  }
  const mainPath = localFolder.folder?.path;
  const folderMentions = [
    ...new Set([
      ...(mainPath ? [mainPath] : []),
      ...localFolder.auxiliaryFolders.map(({ path }) => path),
      ...grantedFolders.folders.map(({ path }) => path)
    ])
  ];

  async function chooseLocalFolder(selection?: LocalFolderSelection) {
    if (!localFolder.canChoose || currentProjectId || projectAssignmentBlocked) return;
    setPickingFolder(true);
    try {
      if (!selection) {
        const result = await localFolder.choose();
        if (result.selection && currentContributionScope.current === contributionScope) {
          setFolderDialog({ selection: result.selection });
        }
        return;
      }
      const target =
        existingSession?.id ??
        (
          await createEmptySession({
            commandKey: createClientIdempotencyKey('folder-session'),
            title: selection.name.slice(0, 120)
          })
        ).sessionId;
      if (currentContributionScope.current !== contributionScope) return;
      await localFolder.bind(target, selection.token);
      if (currentContributionScope.current !== contributionScope) return;
      setFolderDialog(undefined);
      if (!existingSession && userId) {
        saveSessionDraftSnapshot(userId, `session:${target}`, currentSnapshotRef.current());
        navigate('/session/' + target);
      }
    } catch (cause) {
      if (currentContributionScope.current === contributionScope) {
        setFolderDialog(undefined);
        setNotice(sessionProjects?.message(cause) ?? interfaceCopy('当前入口不可用。'));
      }
    } finally {
      if (currentContributionScope.current === contributionScope) setPickingFolder(false);
    }
  }

  const compactModelId =
    modelId === 'auto' ? (defaultModel.data?.effectiveModelId ?? undefined) : modelId;
  const compaction = useSessionCompaction({
    sessionId: existingSession?.id,
    modelId: compactModelId,
    refresh: session.refresh,
    disabled:
      !existingSession ||
      !signedIn ||
      Boolean(locked) ||
      existingSession.lifecycle !== 'open' ||
      Boolean(session.state.liveRun) ||
      hasPendingSessionInput(session.state) ||
      session.submitting ||
      session.state.role !== 'owner' ||
      session.state.eventHead < 0 ||
      Boolean(delegated)
  });

  const applyGoalControl = useCallback(
    async (control: SessionGoalControl) => {
      const sessionId = session.state.session?.id;
      if (!sessionId) {
        setNotice(interfaceCopy('开始会话后才能管理目标。'));
        return;
      }
      try {
        const { goals } = await listSessionGoals(sessionId);
        const targets = goalControlTargets(goals, control);
        if (!targets.length) {
          setNotice(
            interfaceCopy(
              control === 'pause'
                ? '没有正在推进的目标。'
                : control === 'resume'
                  ? '没有已暂停的目标。'
                  : '没有可停止的目标。'
            )
          );
          return;
        }
        const results = await Promise.allSettled(
          targets.map(({ goal, status }) =>
            controlSessionGoal(sessionId, goal.id, { expectedRevision: goal.revision, status })
          )
        );
        const failed = results.find(
          (result): result is PromiseRejectedResult => result.status === 'rejected'
        );
        if (failed) {
          setNotice(sessionProjects?.message(failed.reason) ?? interfaceCopy('当前入口不可用。'));
          return;
        }
      } catch (error) {
        setNotice(sessionProjects?.message(error) ?? interfaceCopy('当前入口不可用。'));
        return;
      }
      setNotice(undefined);
      if (activeScope.current === operationScope && valueRef.current === value) {
        valueRef.current = '';
        setValue('');
        persist('');
      }
      onSubmitted?.();
      void session.refresh();
    },
    [listSessionGoals, controlSessionGoal, operationScope, onSubmitted, session, value]
  );

  const handleSubmit = useCallback(
    async (reviewedPlan?: SessionPlanReference, delivery?: QueueDelivery) => {
      // Sent now and reviewed-plan execution are still advance inputs; only an
      // explicit queue delivery (or matching composer queue state) uses queue.
      const mode =
        reviewedPlan || delivery === 'now'
          ? ('advance' as const)
          : delivery === 'queue'
            ? ('queue' as const)
            : sendKind;
      if (submitBlocked || stopPending) return;
      if (
        feedback &&
        (!feedback.active || mode !== 'steer' || editingQueued || feedback.runId !== liveRunId)
      ) {
        setNotice(feedback.unavailable);
        return;
      }
      if (editingQueued) {
        const text = value.trim();
        if (!text || session.submitting || queueEditSubmissionRef.current === operationScope)
          return;
        queueEditSubmissionRef.current = operationScope;
        setQueueEditSubmitScope(operationScope);
        setSubmitFailure(undefined);
        const editIsCurrent = () =>
          activeScope.current === operationScope && lastQueueEditKey.current === editingQueued.key;
        try {
          await session.editQueued(editingQueued.inputId, text);
        } catch (error) {
          if (!editIsCurrent()) return;
          setSubmitFailure(
            error instanceof Error && error.message
              ? error.message
              : interfaceCopy('发送失败，草稿已保留')
          );
          return;
        } finally {
          if (queueEditSubmissionRef.current === operationScope) {
            queueEditSubmissionRef.current = undefined;
          }
          setQueueEditSubmitScope((current) => (current === operationScope ? undefined : current));
        }
        if (!editIsCurrent()) return;
        settleQueueEdit(valueRef.current === value ? editingQueued.stash : undefined);
        return;
      }
      if (pickingFolder) return false;
      if (
        !reviewedPlan &&
        (leading?.type === 'goal' || (goalMode && !leading)) &&
        (remoteSession || goalUnavailableReason)
      ) {
        setNotice(
          remoteSession
            ? interfaceCopy('请在原设备管理目标。当前草稿已保留。')
            : goalUnavailableReason
        );
        return false;
      }
      if (leading?.type === 'goal' && leading.control && !reviewedPlan) {
        await applyGoalControl(leading.control);
        return false;
      }
      if (preparingFresh || requiredModelUnavailable || draftPreparation.current) return;
      if (goalMode && !leading && !valueRef.current.trim()) {
        setNotice(interfaceCopy('请写下要达成的目标。'));
        return;
      }
      const draftError = pluginDraft?.validate({
        reviewedPlan: Boolean(reviewedPlan),
        locked: Boolean(locked),
        agentId,
        nativeHistory: Boolean(nativeHistory),
        plugins: Boolean(currentPlugins.length),
        goalMode,
        command: Boolean(isSessionCommand),
        steer: mode === 'steer',
        plan: executionOptions.taskMode === 'plan'
      });
      if (draftError) {
        setNotice(draftError);
        return;
      }
      if (remoteSession) {
        if (
          locked ||
          session.submitting ||
          !remoteActions.includes('input.submit') ||
          !valueRef.current.trim()
        )
          return;
        if (!peerOptions || (mode !== 'steer' && peerOptions.invalid)) {
          setNotice(interfaceCopy('请检查对方设备的模型和模式后重试。草稿已保留。'));
          return;
        }
        if (
          attachments.length &&
          (!remoteAttachmentsAllowed || attachments.some((item) => item.state !== 'ready'))
        ) {
          setNotice(
            interfaceCopy(
              remoteAttachmentsAllowed ? '请先处理未就绪的附件。' : '此会话尚未授权发送附件。'
            )
          );
          return;
        }
        const draft = valueRef.current;
        if (draft.trim().length > 16000) {
          setNotice(interfaceCopy('远程消息最多支持 16000 个字符，请分段发送。草稿已保留。'));
          return;
        }
        const sentAttachments = attachments.map((item) => item.localId);
        setSubmitFailure(undefined);
        const result = await session.submit({
          text: draft,
          attachments: submitRefs,
          ...(mode === 'steer' ? {} : peerOptions.input),
          kind: mode
        });
        if (activeScope.current !== operationScope) return;
        if (!result.ok) {
          if (!compactViewport || !pendingSessionSubmission(operationScope))
            setSubmitFailure(result.error ?? interfaceCopy('发送失败，草稿已保留'));
          return;
        }
        if (goalMode) setGoalMode(false);
        if (valueRef.current === draft) {
          if (compactViewport) composerInput.current?.blur();
          valueRef.current = '';
          setValue('');
          persist('');
        }
        removeMany(sentAttachments);
        onSubmitted?.();
        return;
      }
      if (compaction.pending) return;
      if (!signedIn) {
        requestLogin('manual');
        return;
      }
      if (reviewedPlan && (mode !== 'advance' || delegated || agentId)) {
        setNotice(interfaceCopy('请使用默认助手，在当前任务结束后执行已审阅方案。'));
        return;
      }
      const goalLaunch = !reviewedPlan && (leading?.type === 'goal' || (goalMode && !leading));
      if (goalLaunch && (directory.goalDisabledReason || pluginGoalDisabledReason)) {
        setNotice(pluginGoalDisabledReason ?? directory.goalDisabledReason);
        return;
      }
      const text =
        (reviewedPlan
          ? '按已审阅的方案实施，并验证结果。'
          : goalMode && !leading
            ? '/goal ' + value.trim()
            : value.trim()) ||
        (mode !== 'steer' && submitRefs.length ? capabilities.attachmentPrompt : '') ||
        (mode !== 'steer' ? sessionPlugins.control.selectionPrompt : '');
      const annotationsAttached = mode === 'steer' && (pendingAnnotations?.length ?? 0) > 0;
      if (
        (!text && !annotationsAttached) ||
        session.submitting ||
        launchBlocked ||
        keeHandoffPending
      )
        return;
      // 显式 @ 点名 KeeBot（或选中转交入口）的消息不进本会话：改送常驻主会话，
      // 成功后跳转独立 KeeBot 窗；失败时草稿原地保留，可修改后重试。
      // 与 composer 的 leading-mention 语义一致：只有整个草稿以 @ 开头才算点名。
      const keeMentionText = value.trimStart().toLocaleLowerCase();
      const keeHandoffTargeted =
        selectedAgentName === KEE_BOT_NAME ||
        (keeMentionText.startsWith('@') &&
          composerTokenIndex(
            keeMentionText,
            composerAgentToken(KEE_BOT_NAME).toLocaleLowerCase()
          ) === 0);
      if (keeHandoffTargeted) {
        const sourceSessionId = session.state.session?.id;
        if (!sourceSessionId || !keeHome.homeSessionId) {
          setNotice(interfaceCopy('KeeBot 暂时不可用，请稍后重试。草稿已保留。'));
          return;
        }
        if (
          attachments.length ||
          capabilities.skills.length ||
          currentPlugins.length ||
          knowledgeBaseIds.length ||
          resourceReferences.length ||
          documentReferences.length
        ) {
          setNotice(
            interfaceCopy('转交仅支持纯文本消息，请先移除附件、插件与各类引用后重试。草稿已保留。')
          );
          return;
        }
        setNotice(undefined);
        setKeeHandoffPending(true);
        try {
          // 先取一次性提交凭据再转交：网络重试复用同一 token，服务端按原回执幂等重放。
          const { submissionToken } = await createSessionDraft();
          const receipt = await keeBotHandoff({
            sessionId: sourceSessionId,
            text,
            submissionToken
          });
          if (activeScope.current !== operationScope) return;
          if (agentId) onAgentChange?.(undefined);
          valueRef.current = '';
          setValue('');
          persist('');
          onSubmitted?.();
          navigate(`/session/${receipt.homeSessionId}`, {
            ...(receipt.disposition === 'queued' ? { state: { keeHandoffQueued: true } } : {})
          });
        } catch (cause) {
          if (activeScope.current === operationScope)
            setNotice(
              cause instanceof Error ? cause.message : interfaceCopy('转交失败，草稿已保留。')
            );
        } finally {
          if (activeScope.current === operationScope) setKeeHandoffPending(false);
        }
        return;
      }
      if (nativeHistory && !nativeHistory.resumeSupported) {
        setNotice(
          interfaceCopy(
            '此智能体的原有会话暂不支持在 KeeCo 中继续发送，请在原应用中继续或新建会话。'
          )
        );
        return;
      }
      if (nativeHistory && externalProvider !== nativeHistory.provider) {
        setNotice(interfaceCopy('继续这段会话需要选择原智能体；使用其他智能体请新建会话。'));
        return;
      }
      if (attachments.some((item) => item.state !== 'ready')) {
        setNotice(interfaceCopy('请先处理未就绪的附件。'));
        return;
      }
      if (mode === 'steer' && (resourceReferences.length || documentReferences.length)) {
        setNotice(interfaceCopy('带文件引用的内容请排入下一轮。'));
        return;
      }
      const submittedAgentId = isPluginCommand || delegated ? undefined : agentId;
      const textOnly = !(
        mode === 'steer' ||
        attachments.length ||
        currentPlugins.length ||
        resourceReferences.length ||
        documentReferences.length ||
        runtimeModeSelection
      );
      if (
        textOnly &&
        !capabilities.request.knowledgeBaseIds?.length &&
        mode === 'advance' &&
        !restrictedInput &&
        !agentId &&
        !nativeHistory &&
        !reviewedPlan &&
        !goalMode &&
        !pluginDraft &&
        !isSessionCommand &&
        capabilities.reviewSkillChange?.(text, () => {
          if (activeScope.current !== operationScope || valueRef.current !== value) return;
          valueRef.current = '';
          setValue('');
          persist('');
        })
      ) {
        setSubmitFailure(undefined);
        setNotice(undefined);
        return;
      }
      if (directory.unavailable) {
        setNotice(interfaceCopy('当前入口不可用。'));
        return;
      }
      const delegation = directory.prepare
        ? directory.prepare({
            text: leading?.argument ?? value,
            reviewedPlan: Boolean(reviewedPlan),
            taskMode: leading?.type === 'task-mode' ? leading.mode : undefined,
            command: isSessionCommand,
            plainText: textOnly && !capabilities.hasSelections,
            currentProjectId,
            isCurrent: () => activeScope.current === operationScope,
            setNotice
          })
        : {};
      const execution = delegation instanceof Promise ? await delegation : delegation;
      if (!execution || activeScope.current !== operationScope) return;
      if (!reviewedPlan) {
        for (const binding of bindings) {
          const error = binding.validate?.(submittedAgentId);
          if (error) {
            setNotice(error);
            return;
          }
        }
      }
      let submittedPlugins = currentPlugins;
      const websiteResourceIds: string[] = [];
      if (mode !== 'steer' && currentPlugins.length) {
        try {
          submittedPlugins = await sessionPlugins.validate((id) => websiteResourceIds.push(id));
        } catch (error) {
          setNotice(error instanceof Error ? error.message : interfaceCopy('请重新检查所选插件。'));
          return;
        }
      }
      if (mode !== 'steer' && capabilities.validate?.(submittedAgentId) === false) return;
      setNotice(undefined);
      if (
        !reviewedPlan &&
        onPluginHumanInput &&
        !isSessionCommand &&
        !pluginDraft &&
        !attachments.length &&
        !resourceReferences.length &&
        !documentReferences.length &&
        mode !== 'steer' &&
        delivery !== 'queue'
      ) {
        setPluginDeciding(true);
        try {
          if (await onPluginHumanInput(text)) {
            if (activeScope.current === operationScope && valueRef.current === value) {
              setValue('');
              persist('');
            }
            onSubmitted?.();
            return;
          }
        } catch (error) {
          if (activeScope.current === operationScope)
            setNotice(
              error instanceof Error ? error.message : interfaceCopy('决定未完成，请重试。')
            );
          return;
        } finally {
          setPluginDeciding(false);
        }
      }
      const { request } = composerModelParameters(selectedParameterModel, {
        ...executionOptions,
        modelParameters
      });
      const submittedExecutionOptions: SessionExecutionOptions = {
        ...(reviewedPlan || goalLaunch
          ? { taskMode: 'execute' as const }
          : leading?.type === 'task-mode'
            ? { taskMode: leading.mode }
            : standingTaskMode === 'execute'
              ? {}
              : { taskMode: standingTaskMode }),
        approvalMode: executionOptions.approvalMode,
        ...request
      };
      const pending: ComposerBinding[] = [];
      function rollback() {
        for (const binding of pending.reverse()) binding.rollback?.();
      }
      let prepared: PreparedComposerDraft | undefined;
      if (pluginDraft || (!reviewedPlan && bindings.some((binding) => binding.beforeSubmit))) {
        if (draftPreparation.current) return;
        const controller = new AbortController();
        draftPreparation.current = controller;
        setDraftPreparing(true);
        try {
          if (!reviewedPlan) {
            for (const binding of bindings) {
              if (!binding.beforeSubmit) continue;
              await binding.beforeSubmit(controller.signal);
              pending.push(binding);
              if (controller.signal.aborted || activeScope.current !== operationScope) {
                rollback();
                return;
              }
            }
          }
          if (pluginDraft) {
            prepared = await pluginDraft.prepare(controller.signal);
            if (controller.signal.aborted || activeScope.current !== operationScope) {
              rollback();
              return;
            }
          }
        } catch (reason) {
          rollback();
          if (!controller.signal.aborted && activeScope.current === operationScope)
            setSubmitFailure(
              reason instanceof Error
                ? reason.message
                : (pluginDraft?.preparationError ?? interfaceCopy('操作失败，请重试。'))
            );
          return;
        } finally {
          if (draftPreparation.current === controller) {
            draftPreparation.current = null;
            setDraftPreparing(false);
          }
        }
      }
      // Each owner presents its own persistence recovery; ordinary chat remains usable.
      for (const contribution of contributions)
        if (contribution.onSubmitBackground)
          void Promise.resolve()
            .then(contribution.onSubmitBackground)
            .catch(() => undefined);
      setSubmitFailure(undefined);
      const submittedReferences = [...documentReferences, ...(prepared?.references ?? [])];
      const result = await session.submit({
        ...(feedback ? { text: feedback.format(text), targetRunId: feedback.runId } : { text }),
        ...(websiteResourceIds.length ? { websiteResourceIds } : {}),
        ...(reviewedPlan ? { reviewedPlan } : {}),
        attachments: reviewedPlan
          ? []
          : [
              ...new Map(
                [...submitRefs, ...(prepared?.attachments ?? [])].map((file) => [file.fileId, file])
              ).values()
            ],
        kind: mode,
        ...(annotationsAttached ? { annotations: pendingAnnotations } : {}),
        ...(mode !== 'steer'
          ? {
              plugins: submittedPlugins,
              executionOptions:
                submittedAgentId || delegated
                  ? {
                      approvalMode: executionOptions.approvalMode,
                      ...(directory.taskMode
                        ? { taskMode: directory.taskMode }
                        : standingTaskMode === 'execute'
                          ? {}
                          : { taskMode: standingTaskMode })
                    }
                  : submittedExecutionOptions
            }
          : {}),
        ...(mode !== 'steer' ? capabilities.request : {}),
        ...execution,
        ...(mode !== 'steer' && submittedAgentId
          ? {
              agentId: submittedAgentId,
              ...(agentInstallationId ? { agentInstallationId } : {}),
              ...(agentInstallationRevisionId ? { agentInstallationRevisionId } : {})
            }
          : {}),
        ...(!reviewedPlan && mode !== 'steer' && submittedReferences.length
          ? { documentReferences: submittedReferences }
          : {}),
        ...(!reviewedPlan && mode !== 'steer' && resourceReferences.length
          ? { resourceReferences }
          : {}),
        ...(mode !== 'steer' &&
        !delegated &&
        !submittedAgentId &&
        Object.keys(request.modelParameters ?? {}).length
          ? { parameterScope: currentParameterScope }
          : {}),
        ...(mode !== 'steer' && !delegated && !submittedAgentId && modelId !== 'auto'
          ? { modelId }
          : {}),
        ...(mode !== 'steer' && runtimeModeSelection ? { runtimeMode: runtimeModeSelection } : {})
      });
      if (result.ok && mode !== 'steer' && activeScope.current === operationScope)
        capabilities.accepted?.();
      let yieldFailed = false;
      if (
        delivery === 'now' &&
        result.ok &&
        result.inputId !== undefined &&
        activeScope.current === operationScope
      ) {
        // The draft is durably queued already; it only waits for the task to yield.
        yieldFailed = await session.sendQueued(result.inputId).then(
          () => false,
          () => true
        );
      }
      if (result.ok && !reviewedPlan) {
        for (const binding of bindings) binding.accepted?.(activeScope.current === operationScope);
      }
      if (!result.ok && !result.recoverySessionId) rollback();
      if (activeScope.current !== operationScope) return;
      if (result.ok) {
        if (goalMode) setGoalMode(false);
        if (!reviewedPlan && leading?.type === 'task-mode')
          setExecutionOptions((current) => ({ ...current, taskMode: leading.mode }));
        if (reviewedPlan) setExecutionOptions((current) => ({ ...current, taskMode: 'execute' }));
        if (isPluginCommand && agentId) onAgentChange?.(undefined);
        if (annotationsAttached) onAnnotationsSent?.();

        onSubmitted?.();
        if (reviewedPlan) return true;
        if (valueRef.current === value) {
          if (compactViewport) composerInput.current?.blur();
          setValue('');
          persist('');
        }
        const sent = new Set(attachments.map((item) => item.localId));
        removeMany([...sent]);
        setResourceReferences((current) =>
          current.filter(
            (entry) =>
              !resourceReferences.some(
                (sent) =>
                  sent.resourceId === entry.resourceId && sent.versionRef === entry.versionRef
              )
          )
        );

        setSubmitFailure(undefined);
        // Nothing is left to retry: the message waits in the queue.
        if (yieldFailed) setNotice(interfaceCopy('消息已排队，当前任务未能停止。'));
        return true;
      }

      if (
        result.error &&
        !result.recoverySessionId &&
        !(compactViewport && pendingSessionSubmission(operationScope))
      ) {
        const saved = prepared && pluginDraft ? pluginDraft.retryMessage : '';
        setSubmitFailure([result.error, saved].filter(Boolean).join(' '));
      }
      // Refused/failed admission keeps the content for editing and retry.
    },
    [
      submitBlocked,
      locked,
      stopPending,
      editingQueued,
      pickingFolder,
      preparingFresh,
      requiredModelUnavailable,
      pluginDraft,
      pluginGoalDisabledReason,
      restrictedInput,
      isSessionCommand,
      isPluginCommand,
      leading,
      applyGoalControl,
      goalUnavailableReason,
      remoteSession,
      pluginDeciding,
      contributions,
      onPluginHumanInput,
      compaction.pending,
      pendingSessionSubmission,
      compactViewport,
      signedIn,
      requestLogin,
      value,
      session,
      submitRefs,
      onSubmitted,
      modelId,
      selectedParameterModel,
      currentParameterScope,
      modelParameters,
      persist,
      selectedPlugins,
      sessionPlugins.validate,
      sessionPlugins.control.selectionPrompt,
      capabilities,
      launchBlocked,
      attachments,
      remoteAttachmentsAllowed,
      remoteActions,
      peerOptions,
      executionOptions,
      goalMode,
      operationScope,
      agentId,
      agentInstallationId,
      agentInstallationRevisionId,
      delegated,
      directory,
      currentProjectId,
      nativeHistory,
      resourceReferences,
      bindings,
      documentReferences,
      userId,
      scope,
      runtimeModeSelection,
      sendMode,
      sendKind,
      liveRunId,
      feedback,
      pendingAnnotations,
      onAnnotationsSent,
      standingTaskMode
    ]
  );

  // Adopting writes the command the person would have typed, then sends it once it is parsed.
  useEffect(() => {
    if (!adoption || value !== adoption.text) return;
    setAdoption(undefined);
    const ready =
      leading?.type === 'task-mode'
        ? leading.mode === adoption.mode
        : leading?.type === 'goal' && adoption.mode === 'goal' && !leading.control;
    // A refusal keeps the typed command in the box for the person to send by hand.
    if (ready) void handleSubmit();
  }, [adoption, value, leading, handleSubmit]);

  const retryModelRequest = useRef<object | undefined>(undefined);
  const [retryModelStatus, setRetryModelStatus] = useState<'pending' | 'failed'>();
  useEffect(() => {
    retryModelRequest.current = undefined;
    setRetryModelStatus(undefined);
  }, [operationScope, liveRunId]);
  const changeModel = async (choice: string) => {
    if (retryModelRequest.current) return;
    const selectedId = choice === 'auto' ? defaultModel.data?.effectiveModelId : choice;
    const retry =
      liveRunId &&
      readLocalModels &&
      hostCapability('modelOperations') &&
      !agentId &&
      !nativeHistory &&
      !restrictedInput &&
      !submitBlocked &&
      !stopPending &&
      canAppendToSession(session.state) &&
      liveModelRetries(session.state).get(liveRunId);
    if (!retry || !existingSession || !liveRunId || selectedId === effectiveModelId) {
      setRetryModelStatus(undefined);
      chooseModel(choice);
      return;
    }
    if (!selectedId) {
      setRetryModelStatus('failed');
      return;
    }
    const request = {
      sessionId: existingSession.id,
      attemptId: retry.attemptId,
      modelId: selectedId
    };
    retryModelRequest.current = request;
    setRetryModelStatus('pending');
    try {
      await changeRunRetryModel(liveRunId, request);
      if (retryModelRequest.current !== request) return;
      chooseModel(choice);
      setRetryModelStatus(undefined);
    } catch {
      if (retryModelRequest.current === request) setRetryModelStatus('failed');
    } finally {
      if (retryModelRequest.current === request) retryModelRequest.current = undefined;
    }
  };

  const permissionRunId = liveRunId;
  const permissionRunRef = useRef(permissionRunId);
  permissionRunRef.current = permissionRunId;
  const permissionLock = useRef(false);
  const permissionReadVersion = useRef(0);
  const [permissionPending, setPermissionPending] = useState(false);
  const [runPermission, setRunPermission] = useState<
    (RunApprovalModeView & { runId: string }) | null
  >(null);
  useEffect(() => {
    let stale = false;
    const readVersion = ++permissionReadVersion.current;
    setRunPermission(null);
    if (remoteSession || !permissionRunId) return;
    void getRunApprovalMode(permissionRunId)
      .then((value) => {
        if (stale || readVersion !== permissionReadVersion.current) return;
        setRunPermission({ ...value, runId: permissionRunId });
        setExecutionOptions((current) => ({ ...current, approvalMode: value.mode }));
      })
      .catch(() => {
        if (!stale && readVersion === permissionReadVersion.current)
          setNotice(interfaceCopy('当前任务权限读取失败，切换时将重新核验。'));
      });
    return () => {
      stale = true;
    };
  }, [permissionRunId, remoteSession]);
  const changePermission = async (mode: RunApprovalModeView['mode']) => {
    if (permissionLock.current) return;
    if (!permissionRunId) {
      setExecutionOptions((current) => ({ ...current, approvalMode: mode }));
      return;
    }
    const runId = permissionRunId;
    permissionReadVersion.current += 1;
    permissionLock.current = true;
    setPermissionPending(true);
    try {
      const current =
        runPermission?.runId === runId ? runPermission : await getRunApprovalMode(runId);
      const updated = await changeRunApprovalMode(runId, mode, current.revision);
      if (permissionRunRef.current !== runId) return;
      setRunPermission({ ...updated, runId });
      setExecutionOptions((prior) => ({ ...prior, approvalMode: updated.mode }));
      setNotice(
        updated.mode === 'full_access'
          ? interfaceCopy('当前任务已切换为完全访问，普通工具调用将继续执行。')
          : interfaceCopy('当前任务权限已更新。')
      );
      void Promise.resolve(session.refresh?.()).catch(() => undefined);
    } catch {
      if (permissionRunRef.current !== runId) return;
      setNotice(interfaceCopy('权限切换未确认，请重试；当前任务继续使用服务端已保存的权限。'));
      // An ambiguous response may have committed. Read authority before retrying.
      try {
        const current = await getRunApprovalMode(runId);
        if (permissionRunRef.current === runId) {
          setRunPermission({ ...current, runId });
          setExecutionOptions((prior) => ({ ...prior, approvalMode: current.mode }));
        }
      } catch {
        if (permissionRunRef.current === runId) setRunPermission(null);
      }
    } finally {
      permissionLock.current = false;
      setPermissionPending(false);
    }
  };

  const startFresh = () => {
    if (projectSwitchBlocked) return false;
    setModelId('auto');
    setParameterScope(undefined);
    setExecutionOptions({});
    setGoalMode(false);
    setModeSwitch(undefined);
    setModelSetupOpen(false);
    capabilities.reset();
    valueRef.current = '';
    setValue('');
    persist('');
    attachmentsApi.clear();
    for (const binding of bindings) binding.reset?.();
    setResourceReferences([]);
    setSelectedPlugins([]);
    setRuntimeModeSelection(null);
    onAgentChange?.(undefined);
    setNotice(undefined);
    if (!preparingFresh) composerInput.current?.focus();
    return true;
  };
  const startFreshRef = useRef(startFresh);
  startFreshRef.current = startFresh;
  useEffect(() => {
    if (!freshPreparation || !preparingFresh) return;
    if (startFreshRef.current()) setPreparedFreshKey(freshPreparation);
  }, [freshPreparation, preparingFresh, projectSwitchBlocked]);
  useEffect(() => {
    if (!compactViewport && freshPreparation && preparedFreshKey === freshPreparation)
      composerInput.current?.focus();
  }, [compactViewport, freshPreparation, preparedFreshKey]);

  const hasSendableContent = Boolean(
    goalMode ||
    value.trim() ||
    (sendMode === 'steer'
      ? pendingAnnotations?.length
      : (capabilities.attachmentPrompt && submitRefs.length) ||
        sessionPlugins.control.selectionPrompt)
  );

  // The typed leading command is what gets sent, so a menu choice rewrites it instead of racing it.
  const retypeLeadingCommand = (command: 'ask' | 'plan' | 'execute' | 'goal') => {
    // A bare command is consumed by the composer itself, which clears the draft first.
    if (!leading?.argument) return;
    if (!(leading.type === 'task-mode' || (leading.type === 'goal' && !leading.control))) return;
    const next = '/' + command + (leading.argument ? ' ' + leading.argument : '');
    valueRef.current = next;
    setValue(next);
    persist(next);
  };

  const adoptHandoff = (handoff: TaskHandoffView) => {
    if (valueRef.current.trim()) {
      setNotice(interfaceCopy('输入框还有未发送的内容，请先发送或清空，再采用建议。'));
      composerInput.current?.focus();
      return;
    }
    const text = '/' + handoff.mode + ' ' + handoff.task.trim();
    // An unloaded catalog would send the command as plain text.
    if (!parseLeadingSessionCommand(text, commandCatalog)) {
      setNotice(interfaceCopy('暂时无法使用该命令，请稍后重试，或直接说明你的要求。'));
      return;
    }
    if (handoff.mode !== 'goal') setGoalMode(false);
    valueRef.current = text;
    setValue(text);
    persist(text);
    setNotice(undefined);
    setAdoption({ mode: handoff.mode, text });
  };

  const switchTaskMode = (mode: SessionTaskMode) => {
    const runId = liveRunId;
    const previous = modeSwitch?.previous ?? standingTaskMode;
    if (runId === undefined || mode === previous) {
      setModeSwitch(undefined);
      return;
    }
    setModeSwitch({
      runId,
      mode,
      previous,
      override: modeSwitch?.override ?? executionOverrides.taskMode
    });
  };
  const cancelModeSwitch = () => {
    const override = modeSwitch?.override;
    setModeSwitch(undefined);
    setExecutionOptions((current) => {
      const next = { ...current };
      if (override === undefined) delete next.taskMode;
      else next.taskMode = override;
      return next;
    });
  };

  const composer = (
    <>
      {signedIn &&
        !remoteSession &&
        !preparingFresh &&
        !restrictedInput &&
        (!scope.startsWith('session:') || scope === 'session:' + existingSession?.id) &&
        capabilities.dialog}
      {showStart && session.pendingFirstMessage ? (
        <PendingFirstMessage text={session.pendingFirstMessage} />
      ) : showStart && !delegated ? (
        <div className="agent-conversation-welcome" data-mobile-start={mobileStart || undefined}>
          {mobileProjectStart && projectChrome}
          {mobileStart && <div ref={setDraftTarget} className="mobile-composer-preview" />}
          <div className="sess-composer">
            <SessionStart
              conversation={
                directory.published?.find((agent) => agent.id === agentId)?.conversation
              }
              disabled={preparingFresh || !signedIn || Boolean(locked) || session.submitting}
              projectId={projectContext?.projectId ?? undefined}
              sessionId={session.state.session?.id}
              identityKey={userId}
              onSelect={(text) => {
                setValue(text);
                composerInput.current?.focus();
              }}
            />
          </div>
        </div>
      ) : null}
      {questionPanel ? (
        <div className="sess-composer-wrap sess-question-composer">
          <div className="sess-composer">{questionPanel}</div>
        </div>
      ) : null}
      <div
        className={
          mobileComposer ? 'sess-composer-wrap mobile-home-composer' : 'sess-composer-wrap'
        }
        hidden={!!questionPanel}
        data-embedded={renderSurface ? true : undefined}
      >
        {bindings.map((binding) => (
          <Fragment key={binding.pluginId}>{binding.review}</Fragment>
        ))}
        <div className="sess-composer">
          {compaction.status ? (
            <StatusNotice
              as="p"
              tone={compaction.error ? 'error' : 'info'}
              className="sess-notice"
              role={compaction.error ? 'alert' : 'status'}
            >
              {compaction.status}
              {compaction.pending ? (
                <ControlButton onClick={compaction.cancel}>
                  {interfaceCopy('取消压缩')}
                </ControlButton>
              ) : null}
            </StatusNotice>
          ) : null}
          {signedIn && taskHandoff && taskHandoff.itemId !== dismissedHandoff && (
            <SessionTaskHandoff
              key={taskHandoff.itemId}
              handoff={taskHandoff}
              disabledReason={
                locked || session.state.connection === 'revoked'
                  ? interfaceCopy('当前会话不可发送。')
                  : undefined
              }
              onAdopt={adoptHandoff}
              onDismiss={setDismissedHandoff}
            />
          )}
          {signedIn &&
            !remoteSession &&
            !user?.unavailableFeatures?.includes('sessionPlanReview') &&
            session.state.session?.id &&
            (session.state.session.lastTaskMode === 'plan' ||
              session.state.inputs.at(-1)?.taskMode === 'plan') &&
            !delegated &&
            !agentId &&
            session.state.connection !== 'revoked' && (
              <SessionPlanReview
                key={session.state.session.id}
                sessionId={session.state.session.id}
                projectId={session.state.session.projectId ?? null}
                revision={`${session.state.session.mainRunId}:${session.state.session.lastTaskMode}:${session.state.session.projectId}:${session.state.session.policyRevision}:${session.state.session.controlRevision}:${session.state.inputs.at(-1)?.id}:${session.state.inputs.at(-1)?.status}`}
                active={busy || waitingToStart || session.submitting}
                disabledReason={
                  locked
                    ? interfaceCopy('当前会话不可发送。')
                    : sendMode !== 'advance'
                      ? interfaceCopy('请等待当前任务结束。')
                      : undefined
                }
                onExecute={handleSubmit}
                onRevise={() => {
                  setExecutionOptions((current) => ({ ...current, taskMode: 'plan' }));
                  composerInput.current?.focus();
                }}
              />
            )}
          <SubmissionRecovery
            mobile={compactViewport}
            draftText={value}
            submissionKey={signedIn && userId ? operationScope : null}
            currentSessionId={
              remoteSession?.sessionId ??
              (scope.startsWith('session:') ? scope.slice(8) : undefined)
            }
            busy={session.submitting}
            onConfirmed={() => setSubmitFailure(undefined)}
            onRefused={setSubmitFailure}
            onAccepted={(_sessionId, originalText, goalLaunch) => {
              if (goalLaunch) setGoalMode(false);
              if (valueRef.current.trim() === originalText.trim()) {
                valueRef.current = '';
                setValue('');
                persist('');
                for (const binding of bindings) binding.reset?.();
              }
              void session.refresh();
            }}
          />
          {bindings.map((binding) => (
            <Fragment key={binding.pluginId}>{binding.renderDraft?.(draftPreparing)}</Fragment>
          ))}
          {resourceReferences.length ? (
            <div className="sess-reference-list" aria-label={interfaceCopy('引用的文件')}>
              {resourceReferences.map((reference) => (
                <span
                  className="sess-reference-chip"
                  key={`${reference.resourceId}@${reference.versionRef}`}
                >
                  <spectrumIcons.document size={16} aria-hidden />
                  <span>
                    <SessionResourceName
                      sessionId={
                        session.state.session?.id ??
                        (scope.startsWith('session:') ? scope.slice(8) : '')
                      }
                      resourceId={reference.resourceId}
                      versionRef={reference.versionRef}
                    />
                  </span>
                  <ControlButton
                    htmlType="button"
                    disabled={session.submitting}
                    aria-label={interfaceCopy('移除文件引用')}
                    onClick={() =>
                      setResourceReferences((prior) => prior.filter((entry) => entry !== reference))
                    }
                  >
                    <X size={12} aria-hidden />
                  </ControlButton>
                </span>
              ))}
            </div>
          ) : null}
          {feedback?.render(feedback.active && sendMode === 'steer' && !editingQueued)}
          {pendingAnnotations?.length ? (
            <div className="sess-reference-list" aria-label={interfaceCopy('待发送的目标标注')}>
              {pendingAnnotations.map((mark, index) => (
                <span
                  className="sess-reference-chip"
                  key={`${mark.resourceId}:${mark.observationId}:${mark.targetRef}:${index}`}
                >
                  <Crosshair size={13} aria-hidden />
                  <span>
                    {mark.targetName || mark.targetRef}
                    {mark.note ? `：${mark.note}` : ''}
                    {interfaceCopy('（观察 rev ')}
                    {mark.revision}）
                  </span>
                  {onRemoveAnnotation ? (
                    <ControlButton
                      htmlType="button"
                      disabled={session.submitting}
                      aria-label={interfaceCopy('移除目标标注')}
                      onClick={() => onRemoveAnnotation(index)}
                    >
                      <X size={12} aria-hidden />
                    </ControlButton>
                  ) : null}
                </span>
              ))}
              {sendMode !== 'steer' ? (
                <StatusNotice as="p" tone="neutral" className="sess-notice" data-tone="info">
                  {canAppendToSession(session.state)
                    ? interfaceCopy('目标标注仅随追加发送，当前保留在输入区。')
                    : interfaceCopy('暂无可追加的任务；目标标注保存在这里，随下一次补充发送。')}
                </StatusNotice>
              ) : null}
            </div>
          ) : null}
          {requiredModelUnavailable ? (
            <StatusNotice as="p" tone="info" className="sess-notice" role="status">
              {composerPolicy?.modelUnavailable}
              <ControlButton
                className="sess-text-button"
                onClick={() => {
                  void models.refetch();
                  void defaultModel.refetch();
                }}
              >
                {interfaceCopy('重新读取模型')}
              </ControlButton>
            </StatusNotice>
          ) : null}
          {!questionPanel && directory.error && (
            <LoadFailure
              title={interfaceCopy('智能体目录加载失败。')}
              onRetry={directory.retry}
              isFetching={directory.fetching}
            />
          )}
          {grantedFolders.error && (
            <LoadFailure
              title={interfaceCopy('文件夹授权读取失败。')}
              onRetry={grantedFolders.retry}
              isFetching={grantedFolders.loading}
            />
          )}
          {mobileMedia.error && compactViewport ? (
            <MobileAttachmentError
              message={mobileMedia.error}
              resumeImport={mobileMedia.unfinished}
              onRetry={mobileMedia.retry}
              onImportCopy={mobileMedia.importCopy}
              onRemove={mobileMedia.dismiss}
            />
          ) : null}
          {mobileMedia.exportNotice ||
          notice ||
          workspaceCommandError ||
          (mobileMedia.error && !compactViewport) ||
          launchBlocked ||
          capabilities.notices ||
          runtimeModeDrift ? (
            <div className="sess-composer-notices">
              {mobileMedia.exportNotice && (
                <StatusNotice as="p" tone={mobileMedia.exportNotice.tone} className="sess-notice">
                  {mobileMedia.exportNotice.message}
                  <ControlButton
                    htmlType="button"
                    className="sess-text-button"
                    onClick={mobileMedia.dismissExport}
                  >
                    {interfaceCopy('知道了')}
                  </ControlButton>
                </StatusNotice>
              )}
              {notice ? (
                <StatusNotice as="p" tone="error" className="sess-notice" role="alert">
                  {notice}
                </StatusNotice>
              ) : null}
              {workspaceCommandError ? (
                <StatusNotice as="p" tone="error" className="sess-notice" role="alert">
                  {workspaceCommandError}
                </StatusNotice>
              ) : null}
              {mobileMedia.error && !compactViewport ? (
                <StatusNotice as="p" tone="error" className="sess-notice" role="alert">
                  {mobileMedia.error}
                  {mobileMedia.retry && (
                    <ControlButton
                      htmlType="button"
                      className="sess-text-button"
                      onClick={mobileMedia.retry}
                    >
                      {interfaceCopy('重试')}
                    </ControlButton>
                  )}
                  {mobileMedia.importCopy && (
                    <ControlButton
                      htmlType="button"
                      className="sess-text-button"
                      onClick={mobileMedia.importCopy}
                    >
                      {interfaceCopy('导入副本')}
                    </ControlButton>
                  )}
                  <ControlButton
                    htmlType="button"
                    className="sess-text-button"
                    onClick={mobileMedia.dismiss}
                  >
                    {interfaceCopy('关闭错误提示')}
                  </ControlButton>
                </StatusNotice>
              ) : null}
              {launchBlocked && sessionComposer.LaunchConflict ? (
                <sessionComposer.LaunchConflict
                  retry={() => {
                    lastPrefillKey.current = undefined;
                    setLaunchAttempt((attempt) => attempt + 1);
                  }}
                  discard={() => {
                    if (prefill?.oncePerNavigation)
                      consumeSessionLaunch(userIdRef.current, scope, prefill.key);
                    setPendingLaunch(undefined);
                  }}
                />
              ) : null}
              {capabilities.notices}
              {runtimeModeDrift ? (
                <StatusNotice as="p" tone="error" className="sess-notice" role="alert">
                  {interfaceCopy('所选执行机制已变更，请重新选择')}
                </StatusNotice>
              ) : null}
            </div>
          ) : null}
          {folderDetailsOpen && folderMentions.length > 0 && (
            <SessionFolderDetails
              mainPath={mainPath}
              auxiliaryFolders={localFolder.auxiliaryFolders}
              grants={grantedFolders.folders}
              revoking={grantedFolders.revoking}
              onRevoke={grantedFolders.revoke}
              onClose={() => setFolderDetailsOpen(false)}
            />
          )}
          {grantPrompt?.scope === grantScope && (
            <SessionFolderGrantDialog
              path={grantPrompt.selection.path}
              currentAccess={
                grantedFolders.folders.find((folder) => folder.path === grantPrompt.selection.path)
                  ?.access
              }
              onClose={() => setGrantPrompt((prior) => (prior === grantPrompt ? undefined : prior))}
              retryDisabled={grantBlocked}
              onSelectAgain={() => void chooseGrantFolder()}
              onConfirm={(access) => grantedFolders.grant(grantPrompt.selection.token, access)}
            />
          )}
          <Modal
            title={interfaceCopy(folderDialog?.selection ? '已选择本地文件夹' : '选择本地文件夹')}
            open={!!folderDialog && localFolder.canChoose && !currentProjectId}
            overlaySize="compact"
            confirmLoading={pickingFolder}
            cancelText={interfaceCopy('取消')}
            onCancel={() => {
              if (!pickingFolder) setFolderDialog(undefined);
            }}
            afterOpenChange={(open) => {
              if (open) folderAction.current?.focus();
              else composerInput.current?.focus();
            }}
            footer={(_, { CancelBtn }) => (
              <>
                <CancelBtn />
                <ControlButton
                  ref={folderAction}
                  type="primary"
                  loading={pickingFolder}
                  disabled={projectAssignmentBlocked}
                  onClick={() => void chooseLocalFolder(folderDialog?.selection)}
                >
                  {interfaceCopy(folderDialog?.selection ? '确认关联' : '选择文件夹')}
                </ControlButton>
              </>
            )}
          >
            <dl className="sess-project-folder-selection">
              {folderDialog?.selection ? (
                <>
                  <dt>{interfaceCopy('文件夹')}</dt>
                  <dd>
                    <strong>{folderDialog.selection.path}</strong>
                    <ControlButton
                      type="text"
                      disabled={projectAssignmentBlocked}
                      onClick={() => void chooseLocalFolder()}
                    >
                      {interfaceCopy('重新选择')}
                    </ControlButton>
                  </dd>
                </>
              ) : (
                <>
                  <dt>{interfaceCopy('当前设备')}</dt>
                  <dd>{user?.deviceName || interfaceCopy('本机')}</dd>
                </>
              )}
              <dt>{interfaceCopy('使用范围')}</dt>
              <dd>{interfaceCopy('本会话')}</dd>
              <dt>{interfaceCopy('访问权限')}</dt>
              <dd>
                <FolderAccessBadge access="write" />
              </dd>
            </dl>
            <StatusNotice tone="info">
              {interfaceCopy(
                '此文件夹将成为本会话的工作目录。会话可在其中读取、新建、修改和删除文件。'
              )}
            </StatusNotice>
          </Modal>
          <Modal
            title={interfaceCopy('目标项目已有草稿')}
            open={!!projectConflict}
            onCancel={() => setProjectConflict(undefined)}
            footer={[
              <ControlButton
                key="cancel"
                htmlType="button"
                className="sess-text-button"
                onClick={() => setProjectConflict(undefined)}
              >
                {interfaceCopy('取消')}
              </ControlButton>,
              <ControlButton
                key="target"
                htmlType="button"
                className="sess-text-button"
                onClick={() => resolveProjectConflict(false)}
              >
                {interfaceCopy('打开目标草稿')}
              </ControlButton>,
              <ControlButton
                key="current"
                htmlType="button"
                className="sess-project-primary"
                onClick={() => resolveProjectConflict(true)}
              >
                {interfaceCopy('使用当前草稿')}
              </ControlButton>
            ]}
          >
            <p>
              {interfaceCopy(
                '使用当前草稿后，可以恢复目标项目原来的草稿。当前项目也会保留一份副本，正文、附件和已选能力均会保留。'
              )}
            </p>
          </Modal>
          {retryModelStatus === 'failed' && (
            <StatusNotice as="p" tone="error" className="sess-notice" role="alert">
              {interfaceCopy('未能确认当前任务的模型切换，请重新选择模型。')}
            </StatusNotice>
          )}
          {modeSwitch ? (
            <StatusNotice as="p" tone="info" className="sess-notice" role="status">
              {interfaceCopy('当前任务结束后切换为「{{v0}}」，现在发送的消息会排到它之后。', {
                v0: taskModeName(modeSwitch.mode)
              })}
              <ControlButton htmlType="button" onClick={cancelModeSwitch}>
                {interfaceCopy('取消')}
              </ControlButton>
            </StatusNotice>
          ) : null}
          <SessionComposerInput
            clientScope={scope}
            hasAdditionalContent={sendMode === 'steer' && Boolean(pendingAnnotations?.length)}
            remote={Boolean(remoteSession)}
            remoteOptions={remoteSession ? peerOptions?.props : undefined}
            remoteAttachments={remoteAttachmentsAllowed}
            features={{
              ...(preparingFresh || restrictedInput
                ? {
                    suggestions: false,
                    extensions: false,
                    files: false,
                    agents: false,
                    permission: false
                  }
                : {}),
              model: !preparingFresh && !delegated,
              runtimeModes: false,
              ...(hostCapability('hostProcesses') ? {} : { agents: false })
            }}
            slotDisabledReason={
              contributions.find((entry) => entry.slotDisabledReason)?.slotDisabledReason
            }
            slotActions={contributions.flatMap((entry) =>
              entry.action
                ? [
                    {
                      id: entry.key,
                      contributionKey: entry.contributionKey,
                      label: entry.action.label,
                      icon: entry.action.icon,
                      disabledReason:
                        preparingFresh || contributionCreating
                          ? interfaceCopy('正在准备新会话…')
                          : locked
                            ? interfaceCopy('当前会话不可操作')
                            : !session.state.session?.id &&
                                !scope.startsWith('session:') &&
                                projectSwitchBlocked
                              ? projectSwitchReason
                              : entry.action.disabledReason,
                      onExecute: () => void openContribution(entry)
                    }
                  ]
                : []
            )}
            slotActionsLabel={
              contributions.length === 1 ? contributions[0].action?.menuLabel : undefined
            }
            folderMentions={folderMentions}
            projectHeaderSlot={projectHeaderSlot}
            contextControls={attachedTop ? undefined : null}
            projectHeaderControl={
              attachedTop || compactViewport ? null : existingSession && mainPath ? (
                <ControlButton
                  type="text"
                  size="small"
                  className="sess-project-trigger"
                  title={mainPath}
                  aria-haspopup="dialog"
                  icon={<FolderOpen size={15} aria-hidden />}
                  onClick={() => setFolderDetailsOpen(true)}
                >
                  {mainPath.split(/[/\\]/).pop() || mainPath}
                </ControlButton>
              ) : projectChrome ? (
                projectChrome
              ) : null
            }
            attachedTop={
              attachedTop || contributions.some((entry) => entry.controls) ? (
                <>
                  {attachedTop}
                  {contributions.map((entry) => (
                    <Fragment key={entry.key}>{entry.controls}</Fragment>
                  ))}
                </>
              ) : undefined
            }
            onCatalogViewChange={setCatalogView}
            onModelMenuChange={setModelMenuOpen}
            agents={selectableAgents}
            agentsLoading={directory.loading}
            selectedParticipants={
              agentId
                ? [
                    {
                      id: agentId,
                      ...(agentInstallationId ? { installationId: agentInstallationId } : {}),
                      ...(agentInstallationRevisionId
                        ? { installationRevisionId: agentInstallationRevisionId }
                        : {}),
                      kind: 'agent',
                      name:
                        agentName ??
                        directory.published?.find((agent) => agent.id === agentId)?.name ??
                        interfaceCopy('已选择智能体')
                    }
                  ]
                : []
            }
            onSelectedParticipantsChange={(participants) => {
              // One published agent owns a run's sealed configuration. Choosing
              // another replaces the next-turn selection, never fans out a run.
              const agent = participants.filter((item) => item.kind === 'agent').at(-1);
              if (
                agent &&
                selectableAgents.find(
                  (entry) => entry.id === agent.id && entry.installationId === agent.installationId
                )?.disabled
              )
                return;
              onAgentChange?.(agent);
            }}
            inputContext={
              <>
                {editingQueued ? (
                  <div className="sess-queue-edit-bar" role="status">
                    <Pencil size={14} aria-hidden />
                    <span className="sess-queue-edit-label">
                      {interfaceCopy('正在编辑排队消息')}
                    </span>
                    <ControlButton
                      htmlType="button"
                      size="small"
                      aria-label={interfaceCopy('取消编辑排队消息')}
                      disabled={session.submitting || queueEditSubmitting}
                      onClick={() => {
                        settleQueueEdit(editingQueued.stash);
                        composerInput.current?.focus();
                      }}
                    >
                      {interfaceCopy('取消')}
                    </ControlButton>
                  </div>
                ) : null}
                {bindings.map((binding) => (
                  <Fragment key={binding.pluginId}>
                    {binding.renderControls?.({
                      nativeHistory: Boolean(nativeHistory),
                      locked: Boolean(locked || draftPreparing),
                      canStage:
                        !value.trim() &&
                        !attachments.length &&
                        !editingQueued &&
                        !resourceReferences.length &&
                        !goalMode &&
                        !selectedPlugins.length &&
                        !agentId,
                      agentId,
                      useDefaultAgent: () => onAgentChange?.(undefined)
                    })}
                  </Fragment>
                ))}
              </>
            }
            leadingChrome={
              <>
                {directory.historyControls?.(
                  session.state.session?.nativeHistory?.state,
                  session.refresh
                )}
                {capabilities.leadingChrome(preparingFresh || !signedIn || Boolean(locked))}
              </>
            }
            extensionActions={[
              ...(workspaceAction ? [workspaceAction] : []),
              ...workspaceActions,
              ...(localFolder.canChoose && !currentProjectId
                ? [
                    {
                      id: 'local-folder',
                      label: interfaceCopy('访问本地文件夹'),
                      description: interfaceCopy('设为本会话可读写的工作目录'),
                      icon: FolderOpen,
                      disabled: projectAssignmentBlocked,
                      onSelect: () => setFolderDialog({})
                    }
                  ]
                : []),
              ...(canGrant
                ? [
                    {
                      id: 'grant-folder',
                      label: interfaceCopy('授权文件夹'),
                      description: interfaceCopy('选择文件夹并设置本会话的访问权限'),
                      icon: FolderLock,
                      disabled: grantBlocked,
                      onSelect: () => void chooseGrantFolder()
                    }
                  ]
                : []),
              ...(!mainPath && grantedFolders.folders.length
                ? [
                    {
                      id: 'manage-folders',
                      label: interfaceCopy('管理文件夹'),
                      description: interfaceCopy('已授权的文件夹'),
                      icon: FolderOpen,
                      onSelect: () => setFolderDetailsOpen(true)
                    }
                  ]
                : [])
            ]}
            capabilities={
              preparingFresh || remoteSession || !hostCapability('managedPlugins')
                ? []
                : capabilities.groups
            }
            pluginControl={
              preparingFresh || remoteSession || !hostCapability('managedPlugins')
                ? undefined
                : {
                    ...sessionPlugins.control,
                    disabled: Boolean(locked) || sessionPlugins.control.disabled
                  }
            }
            inputRef={composerInput}
            usageMeter={
              signedIn &&
              (remoteSession ||
                !existingSession ||
                !user?.unavailableFeatures?.includes('sessionContextStatistics')) &&
              !preparingFresh &&
              !restrictedInput &&
              (!scope.startsWith('session:') ||
                scope === 'session:' + existingSession?.id ||
                (remoteSession && remoteSession.sessionId === existingSession?.id)) ? (
                <SessionContextStatistics
                  key={existingSession?.id}
                  sessionId={existingSession?.id}
                />
              ) : undefined
            }
            alert={
              submitFailure
                ? {
                    message: submitFailure,
                    actionLabel: interfaceCopy('重试'),
                    onAction: () => void handleSubmit(),
                    onDismiss: () => setSubmitFailure(undefined)
                  }
                : undefined
            }
            value={presentingMessage ? '' : value}
            onValueChange={(next) => {
              if (preparingFresh || presentingMessage) return;
              valueRef.current = next;
              setValue(next);
              persist(next);
            }}
            onSubmit={async () => {
              await handleSubmit();
            }}
            nativeCapture={mobileMedia.nativeCapture}
            incomingShare={mobileMedia.incomingShare}
            onExportAttachments={mobileMedia.exportAttachments}
            onShareAttachments={mobileMedia.shareAttachments}
            onSelectPhotos={mobileMedia.selectPhotos}
            attachmentPickerBusy={mobileMedia.busy}
            onSelectFiles={mobileMedia.selectFile}
            onFilesSelected={
              preparingFresh || restrictedInput || mobileMedia.unfinished ? undefined : handleFiles
            }
            attachments={attachments}
            onAttachmentPreview={setPreviewAttachment}
            onAttachmentRemove={removeAttachment}
            inputDisabled={inputDisabled}
            placeholder={
              preparingFresh
                ? interfaceCopy('正在准备新会话…')
                : composerPolicy
                  ? composerPolicy.placeholder
                  : locked
                    ? interfaceCopy(
                        remoteSession &&
                          session.state.session?.remoteAccess &&
                          !session.state.session.remoteAccess.actions.includes('input.submit')
                          ? '此会话为只读'
                          : '当前会话不可发送'
                      )
                    : goalMode
                      ? interfaceCopy('写下要达成的目标…')
                      : sendMode === 'steer'
                        ? (feedback?.placeholder ?? interfaceCopy('继续输入以追加到当前任务'))
                        : busy || waitingToStart
                          ? interfaceCopy('继续输入以排队后续修改')
                          : interfaceCopy(
                              compactViewport && renderSurface
                                ? '给 KeeCo 发消息'
                                : '输入消息或任务…'
                            )
            }
            submitLabel={
              reverseDelivery && modifierPressed
                ? reverseDelivery === 'now'
                  ? interfaceCopy('立即发送')
                  : interfaceCopy('加入队列')
                : busy || waitingToStart
                  ? sendMode === 'steer'
                    ? interfaceCopy('追加到当前任务')
                    : interfaceCopy('加入队列')
                  : interfaceCopy('发送')
            }
            onModifiedSubmit={
              reverseDelivery
                ? () => {
                    void handleSubmit(undefined, reverseDelivery);
                  }
                : undefined
            }
            commands={
              restrictedInput
                ? []
                : [
                    ...workspaceCommands,
                    ...(commands ?? []).map((command) => ({
                      ...displayCommand(command),
                      searchText: assetSearchText(command),
                      placement: 'leading' as const
                    }))
                  ]
            }
            compact={{
              pending: compaction.pending,
              disabledReason: !signedIn
                ? interfaceCopy('登录后可压缩上下文')
                : !existingSession
                  ? interfaceCopy('开始会话后可压缩上下文')
                  : locked || existingSession.lifecycle !== 'open'
                    ? interfaceCopy('当前会话不可操作')
                    : busy || hasPendingSessionInput(session.state) || session.submitting
                      ? interfaceCopy('任务结束后可压缩上下文')
                      : session.state.role !== 'owner'
                        ? interfaceCopy('只有会话所有者可压缩上下文')
                        : directory.compactDisabledReason
                          ? directory.compactDisabledReason
                          : session.state.eventHead < 0
                            ? interfaceCopy('暂无可压缩的历史')
                            : !compactModelId
                              ? interfaceCopy('请选择用于压缩的模型')
                              : undefined,
              onExecute: () => {
                void compaction.start();
              }
            }}
            submitPending={
              session.submitting ||
              queueEditSubmitting ||
              draftPreparing ||
              keeHandoffPending
            }
            submitDisabled={
              editingQueued
                ? !value.trim() || session.submitting || queueEditSubmitting || submitBlocked
                : !hasSendableContent ||
                  stopPending ||
                  keeHandoffPending ||
                  pickingFolder ||
                  requiredModelUnavailable ||
                  (sendMode === 'advance' && fixedModelExpired) ||
                  launchBlocked ||
                  (sendMode === 'advance' && capabilities.blocked) ||
                  compaction.pending ||
                  submitBlocked
            }
            models={models.data ?? []}
            modelsLoading={defaultModelReadFailed ? defaultModel.isFetching : models.isFetching}
            modelsError={
              defaultModelReadFailed
                ? defaultModelIssue
                : readLocalModels && models.error
                  ? interfaceCopy('模型目录读取失败，请重试。')
                  : undefined
            }
            modelExpired={fixedModelExpired}
            modelUnavailableReason={defaultModelReadFailed ? undefined : defaultModelIssue}
            onModelsConfigure={() => navigate('/settings/models?tab=services')}
            onModelsReload={() => {
              if (defaultModelReadFailed) {
                void defaultModel.refetch({ cancelRefetch: false });
                return;
              }
              void models.refetch();
              models.reloadProviders();
              void defaultModel.refetch();
            }}
            modelProviders={models.providers}
            modelProvidersError={models.providersError}
            onModelProvidersReload={models.reloadProviders}
            onModelProviderSelect={models.loadProviderModels}
            defaultModelLabel={directory.modelLabel ?? defaultModel.label}
            defaultModelId={defaultModel.data?.effectiveModelId ?? undefined}
            defaultModelPending={defaultModel.isLoading || automaticModel.pending}
            defaultModelOrigin={defaultModel.data?.modelOrigin}
            modelId={modelId}
            automaticModelMode={automaticModel.mode}
            modelReadOnly={retryModelStatus === 'pending'}
            onModelChange={changeModel}
            onModelFallback={chooseModel}
            permissionSessionId={session.state.session?.id}
            permissionRunId={permissionRunId}
            permissionStatus={
              permissionRunId && runPermission?.runId !== permissionRunId
                ? 'unconfirmed'
                : undefined
            }
            permission={executionOptions.approvalMode}
            taskMode={{
              value: composerPolicy
                ? composerPolicy.taskMode
                : directory.taskMode
                  ? directory.taskMode
                  : leading?.type === 'task-mode'
                    ? leading.mode
                    : standingTaskMode,
              unavailableModes: directory.unavailableModes,
              disabledReason: composerPolicy
                ? composerPolicy.taskModeReason
                : session.submitting
                  ? interfaceCopy('正在提交，请稍候')
                  : undefined,
              onChange: (taskMode) => {
                if (delegated) return;
                setGoalMode(false);
                retypeLeadingCommand(taskMode);
                switchTaskMode(taskMode);
                setExecutionOptions((current) => ({ ...current, taskMode }));
                setNotice(undefined);
              },
              goal: {
                active: goalMode || (leading?.type === 'goal' && !leading.control),
                disabledReason:
                  goalUnavailableReason ?? directory.goalDisabledReason ?? pluginGoalDisabledReason,
                onSelect: () => {
                  setGoalMode(true);
                  setModeSwitch(undefined);
                  retypeLeadingCommand('goal');
                  setExecutionOptions((current) => ({ ...current, taskMode: 'execute' }));
                  composerInput.current?.focus();
                }
              }
            }}
            permissionPending={preparingFresh || permissionPending}
            onPermissionChange={(approvalMode) => void changePermission(approvalMode)}
            thinking={executionOptions.thinkingEffort}
            speed={executionOptions.speedPreference}
            modelParameters={modelParameters}
            onModelParameterChange={
              agentId && !isPluginCommand
                ? undefined
                : (id, value) => {
                    setParameterScope(currentParameterScope);
                    setExecutionOptions((current) => {
                      const parameters = { ...modelParameters };
                      if (value === undefined) delete parameters[id];
                      else parameters[id] = value;
                      return { ...current, modelParameters: parameters };
                    });
                  }
            }
            runtimeModes={{
              catalog: runtimeModeCatalog.data,
              selected: effectiveRuntimeMode,
              loading: runtimeModeCatalog.isLoading,
              error: !signedIn
                ? interfaceCopy('登录后可选择执行机制')
                : runtimeModeCatalog.error
                  ? interfaceCopy('执行机制加载失败，请重试')
                  : undefined,
              onSelect: (mode) => setRuntimeModeSelection({ id: mode.id, revision: mode.revision }),
              onReset: () => setRuntimeModeSelection(null),
              onReload: () => void runtimeModeCatalog.refetch()
            }}
            execution={{
              busy: busy || waitingToStart,
              stop: {
                visible: mobileComposer ? canStopMobile : stopAllowed,
                disabled: !busy && !waitingToStart,
                label: interfaceCopy('停止'),
                pending: stopPending,
                pendingLabel: interfaceCopy('正在停止'),
                onAction: () => {
                  if (!stopAllowed || stopPending || (mobileComposer && !canStopMobile)) return;
                  setStopPending(true);
                  void Promise.resolve(session.stop()).finally(() => setStopPending(false));
                }
              }
            }}
          />
          {previewAttachment ? (
            <SessionAttachmentPreview
              purpose="input"
              attachment={previewAttachment}
              onClose={() => setPreviewAttachment(undefined)}
            />
          ) : null}
        </div>
      </div>
    </>
  );
  const surface = renderSurface
    ? renderSurface({
        composer,
        projectPicker: mobileHomePicker ? projectChrome : null,
        ready: !preparingFresh && !projectSwitchBlocked,
        value,
        attachmentNames: attachments.map((item) => item.name),
        preparePrompt: (text, keepExisting) => {
          if (preparingFresh) return;
          if (!keepExisting || !valueRef.current.trim()) {
            valueRef.current = text;
            setValue(text);
            persist(text);
          }
          composerInput.current?.focus();
        },
        addFiles: (files) => {
          if (preparingFresh) return;
          handleFiles(files);
          composerInput.current?.focus();
        },
        startFresh
      })
    : composer;
  return (
    <>
      <MobileHomeComposerContext value={mobileComposer}>
        <MobileComposerDraftTarget value={draftTarget}>{surface}</MobileComposerDraftTarget>
      </MobileHomeComposerContext>
      {modelSetupOpen && !preparingFresh && (
        <DefaultModelSetup
          firstUse={automaticModelSetup}
          draft={value}
          onClose={() => setModelSetupOpen(false)}
        />
      )}
    </>
  );
}
