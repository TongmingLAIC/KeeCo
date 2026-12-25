import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import {
  externalAgentDirectoryProviderSchema,
  externalAgentSelectionSchema,
  parseLeadingSessionCommand
} from '@keeco/contracts';
import { useProtocolAgents } from '@keeco/shared/api/protocolAgents';
import { useSessionLocalFolder } from './useSessionLocalFolder';
import { useSessionGrantedFolders, type FolderGrantSelection } from './useSessionGrantedFolders';
import { FolderAccessBadge } from './FolderAccessBadge';
import { SessionFolderGrantDialog } from './SessionFolderGrantDialog';
import { SessionFolderDetails } from './SessionFolderDetails';
import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import { authSubjectId, isLocalOwner } from '@keeco/shared/auth/subject';
import { createRemoteSessionAttachments } from './remoteSessionAttachments';
import { liveRemoteActions } from './remoteSessionActions';
import { remoteComposerKey, useRemoteComposerOptions } from './useRemoteComposerOptions';
import { useMobileMediaPicker } from './useMobileMediaPicker';
import { MobileDraftEntryContext } from '../useMobileDraftEntry';
import { HomeSelectionContext } from '../homeSelection';
import { useSessionApi, useRemoteSession, useSessionSubmission } from './SessionAccess';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useAssetDisplay } from '@keeco/shared/assetLocalization';
import {
  homeRecentScope,
  recordHomeUsage,
  type HomeRecentEntry
} from '@keeco/shared/systemAppearance/homeRecentUsage';
import { assetSearchText, appStoreSessionSelectionSchema } from '@keeco/contracts';
import { useUserTaskDefaults } from '../pages/userTaskDefaults';
import { useSessionCompaction } from './useSessionCompaction';
import { SessionContextStatistics } from './SessionContextStatistics';
import { apiGet } from '../../shared/api/client';
import { createClientIdempotencyKey } from '../../shared/api';
import { SessionPlanReview } from './SessionPlanReview';
import { SessionTaskHandoff } from './SessionTaskHandoff';
import { pendingTaskHandoff, type TaskHandoffView } from './taskHandoff';
import { useKeeHomeSession } from './residentHomeSession';
import { useComposerCommandCatalog } from '@keeco/components/advanced/ComposerCommandCatalog';
import { composerAgentToken, composerTokenIndex } from '@keeco/components/advanced/composerTags';
import type { SessionPlanReference, SessionTaskMode } from '@keeco/contracts';
import {
  externalAgentDisplay,
  externalAgentOptions
} from '../permissions/externalAgentPresentation';
import { capabilitySettingsHref } from '../pages/capabilities/capabilityNavigation';
import { DefaultModelSetup } from '../onboarding/DefaultModelSetup';
import { useModelSetupPrompt } from '../onboarding/useModelSetupPrompt';
import { useExternalAgents } from '@keeco/plugins/external-agents/client/hooks/useExternalAgents';
import { useAutomaticModelChoice } from '@keeco/plugins/model-routing/client';
import type { RunApprovalModeView } from './sessionApi';
import { useUserDefaultModel } from '../../shared/hooks/useUserDefaultModel';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { useSessionPlugins, type SessionPluginMention } from '../plugins/catalog/useSessionPlugins';
import { BEFORE_WORK_CONTEXT_CHANGE } from '../../shared/auth/workContextNavigation';
import { validDocumentComparison, type SessionDocumentReference } from '@keeco/contracts';
import {
  extendComparison,
  isPdfSourceRange,
  officeComparisonPrompt,
  officeDraftReferences,
  setComparisonSource
} from '@keeco/plugins/documents/client/officeAgentContext';
import {
  materialDraftSchema,
  materialDraftPrompt,
  prepareMaterialDraft,
  type MaterialDraft
} from '@keeco/plugins/documents/client/materialDraft';
import { TemplateDraftDialog } from '@keeco/plugins/documents/client/TemplateDraftDialog';
import { sameOfficeSelection } from '@keeco/plugins/documents/client/api/office';
import {
  useOfficePreview,
  OfficeConversationReview
} from '@keeco/plugins/documents/client/OfficePreview';
import { useDocumentCollaborationSync } from './DocumentCollaborationSync';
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
import { ProjectPicker, projectMessage } from './ProjectControls';
import { getProject, type LocalFolderSelection } from '@keeco/plugins/projects/client/projectApi';
import {
  captureSessionDraft,
  loadMaterialDraft,
  saveMaterialDraft,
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

import {
  SessionSkillInstall,
  type SkillInstallStart
} from '@keeco/plugins/skills/client/SessionSkillInstall';
import { entityIdSchema } from '@keeco/contracts/interaction/identity';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { KnowledgeSourcePicker } from '@keeco/plugins/knowledge/client/KnowledgeSourcePicker';

import SubmissionRecovery from './SubmissionRecovery';
import { useMobileForm } from '../../shared/hooks/useMobileForm';
import SessionStart from './SessionStart';
import { consumeSessionLaunch, hasConsumedSessionLaunch } from './sessionLaunchContext';
import SessionComposerInput from './SessionComposerInput';
import { SessionDocumentReferences } from './SessionDocumentReferences';
import {
  OfficeComparisonTracking,
  comparisonOwnerKey,
  comparisonReviewPrompt,
  useOfficeReferenceSettings
} from '@keeco/plugins/documents/client/OfficeReferenceSettings';
import { useDocumentOperationMode } from '@keeco/shared/systemAppearance/documentOperationMode';
import { SessionResourceName } from './SessionResourceName';
import { SessionAttachmentPreview } from './SessionAttachment';
import type { AgentAttachmentView } from '../../shared/api/types';
import {
  applySessionRecoveryDraft,
  loadSessionDocumentReferences,
  saveSessionDocumentReferences,
  loadSessionDraft,
  saveSessionDraft,
  loadSessionReferences,
  saveSessionReferences,
  loadSessionSkillSelections,
  saveSessionSkillSelections,
  loadSessionCapabilities,
  saveSessionCapabilities,
  loadSessionAttachmentRefs,
  saveSessionAttachmentRefs,
  type SessionDraftScope,
  type SessionSkillSelection,
  type SessionRuntimeModeSelection
} from './sessionDraft';

import { Fragment, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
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
import { useAgentCatalog } from '@keeco/plugins/agents/client/hooks/catalog';
import { useRuntimeModes, useSelfExecutionModels } from '@keeco/shared/hooks';
import { useSessionSkills, useInstalledSessionAgents } from './useSessionSkills';
import { resolveSkillChoice, installedSkillSelections } from './sessionSkillCatalog';
import { selectedRuntimeMode } from '@keeco/shared/api';
import {
  type AgentInputComposerAgent,
  type AgentInputComposerCapabilityGroup
} from '@keeco/components/advanced';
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

/** The resident KeeBot handoff entry: an explicit @ mention moves the message
 * to the KeeBot home session instead of submitting here. Never a real agent. */
const KEE_BOT_NAME = 'KeeBot';
const KEE_HANDOFF_AGENT_ID = 'kee:handoff';

export interface SessionComposerSurface {
  projectPicker?: JSX.Element | null;
  composer: JSX.Element;
  pluginMentions?: { options: SessionPluginMention[]; loading: boolean };
  ready: boolean;
  value: string;
  attachmentNames: string[];
  preparePrompt: (text: string, keepExisting?: boolean) => void;
  addFiles: (files: File[]) => void;
  startFresh: () => boolean;
}

interface SessionComposerAdapterProps {
  remoteComposer?: import('@keeco/contracts').PeerSessionComposer | undefined;
  modelSelectionActive?: boolean;
  loadPluginMentions?: boolean;
  workspaceCommands?: readonly import('@keeco/components/advanced/AgentInputComposer').AgentInputComposerCommand[];
  workspaceCommandError?: string;
  workspaceAction?: AgentInputComposerExtensionAction | undefined;
  /** Hosts may arrange introductory content around the same complete composer. */
  renderSurface?: (surface: SessionComposerSurface) => JSX.Element;
  contributions?: readonly SessionComposerContribution[];
  commands?: readonly import('@keeco/contracts').SessionCreatorCommand[];
  onRequestCommands?: () => void;
  onCreatorHumanInput?: (text: string) => Promise<boolean>;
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
    materialDraft?: unknown;
    plugins?: SessionPluginSelection[];
    text: string;
    key: string | number;
    clearSkillSelections?: boolean;
    resourceReference?: { resourceId: string; versionRef: string };
    /** Explicit user-requested visual references, uploaded through the normal attachment owner. */
    files?: File[];
    attachmentIds?: string[];
    /** Skill Hub「使用」: selects the installed skill for the next turn. */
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

export default function SessionComposerAdapter({
  remoteComposer,
  workspaceCommands = [],
  workspaceCommandError,
  workspaceAction,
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
  onRequestCommands,
  onCreatorHumanInput,
  loadPluginMentions = false,
  renderSurface
}: SessionComposerAdapterProps): JSX.Element {
  const interfaceLanguage = useInterfaceLanguage();
  const {
    officeAgentRequest,
    clearOfficeAgentRequest,
    snapshotOfficeReviewAnnotations,
    rollbackOfficeReviewAnnotations,
    focusOfficeSelection,
    officeFile,
    officeSelection,
    officePreviewOpen
  } = useOfficePreview();
  const documentSync = useDocumentCollaborationSync();
  const { user, status } = useAuth();
  const { requestLogin } = useAuthChallenge();
  const signedIn = status === 'authenticated';
  const recentScope = signedIn ? homeRecentScope(user) : undefined;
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
  const peerOptions = useRemoteComposerOptions(
    remoteSession ? remoteComposerKey(authSubjectId(user) ?? '', scope) : '',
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
  const externalProvider = agentId?.startsWith('external:')
    ? externalAgentSelectionSchema.safeParse(agentId.slice('external:'.length)).data
    : undefined;
  const readLocalModels = modelSelectionActive && signedIn && !remoteSession && !externalProvider;
  const defaultModel = useUserDefaultModel({ enabled: readLocalModels });
  const userId = user?.id;
  const trackingOwner =
    signedIn && !remoteSession && !externalProvider && session.state.connection !== 'revoked'
      ? comparisonOwnerKey(user)
      : undefined;
  const operationScope = (userId ?? 'guest') + ':' + scope;
  // The parent remounts on the server-issued recovery ID. The local marker
  // prevents a later reload from overwriting edits to this recovered draft.
  const [recoveryApplied] = useState(() =>
    applySessionRecoveryDraft(userId, scope, session.state.session?.recovery)
  );
  // Selected-agent tokens reconcile in the child on mount. Restore text first
  // so that reconciliation cannot overwrite a saved draft with only its mention.
  const [value, setValue] = useState(() => loadSessionDraft(userId, scope));
  const valueRef = useRef(value);
  valueRef.current = value;
  const [materialDraft, setMaterialDraft] = useState(() => loadMaterialDraft(userId, scope));
  const [editMaterialDraft, setEditMaterialDraft] = useState(false);
  const [draftPreparing, setDraftPreparing] = useState(false);
  const draftPreparation = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      draftPreparation.current?.abort();
    },
    [operationScope]
  );
  const changeMaterialDraft = useCallback(
    (draft?: MaterialDraft) => {
      setMaterialDraft(draft);
      saveMaterialDraft(userId, scope, draft);
    },
    [userId, scope]
  );
  const [creatorDeciding, setCreatorDeciding] = useState(false);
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
  const [explicitDocumentReferences, setDocumentReferences] = useState<SessionDocumentReference[]>(
    () => loadSessionDocumentReferences(userId, scope)
  );
  const [documentDraftScope, setDocumentDraftScope] = useState(operationScope);
  const [documentOperationMode] = useDocumentOperationMode(authSubjectId(user));
  const documentReferences = useMemo(
    () =>
      documentDraftScope === operationScope
        ? officeDraftReferences(explicitDocumentReferences, documentOperationMode)
        : [],
    [explicitDocumentReferences, documentOperationMode, documentDraftScope, operationScope]
  );
  useOfficeReferenceSettings({
    references: documentReferences,
    subjectId: authSubjectId(user),
    disabled: session.submitting,
    onFocus: focusOfficeSelection
  });
  useEffect(() => {
    if (documentDraftScope !== operationScope) {
      setDocumentDraftScope(operationScope);
      setDocumentReferences(loadSessionDocumentReferences(userId, scope));
    } else {
      saveSessionDocumentReferences(userId, scope, explicitDocumentReferences);
    }
  }, [explicitDocumentReferences, userId, scope, operationScope, documentDraftScope]);
  const lastOfficeRequest = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (
      documentDraftScope !== operationScope ||
      !officeAgentRequest ||
      lastOfficeRequest.current === officeAgentRequest.id
    )
      return;
    lastOfficeRequest.current = officeAgentRequest.id;
    const next = [...explicitDocumentReferences];
    for (const reference of officeAgentRequest.references) {
      const index = next.findIndex((entry) =>
        sameOfficeSelection(entry.selection, reference.selection)
      );
      if (index >= 0) next[index] = { ...next[index], ...reference };
      else next.push(reference);
    }
    const comparing = next.some((entry) => entry.comparisonRole);
    if (comparing && next.length > 16) {
      setNotice(interfaceCopy('核对最多支持 16 处引用。请先移除不需要的引用，再添加。'));
      clearOfficeAgentRequest();
      return;
    }
    setDocumentReferences(
      comparing ? extendComparison(explicitDocumentReferences, next) : next.slice(-16)
    );
    if (officeAgentRequest.references.some((reference) => reference.annotations.length)) {
      setValue((current) => {
        if (current.trim()) return current;
        const text = comparing
          ? officeComparisonPrompt()
          : officeAgentRequest.references.every((reference) =>
                isPdfSourceRange(reference.selection)
              )
            ? '请结合批注分析选中内容。'
            : '请根据批注修改选中内容。';
        saveSessionDraft(userId, scope, text);
        return text;
      });
    }
    clearOfficeAgentRequest();
    composerInput.current?.focus();
  }, [
    officeAgentRequest,
    clearOfficeAgentRequest,
    userId,
    scope,
    explicitDocumentReferences,
    documentDraftScope,
    operationScope
  ]);
  const [knowledgeOpen, setKnowledgeOpen] = useState(false);
  // Skill and tool catalogs load once the user browses `+` or `/`, or a
  // restored selection needs checking — never on every page view.
  const [catalogView, setCatalogView] = useState<'plus' | 'slash' | 'mention' | 'skill'>();
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const showingCommands = catalogView === 'slash' || (catalogView === 'plus' && !compactViewport);
  const [skillsSelectionDraft, setSkillsSelectionDraft] = useState(() => ({
    key: operationScope,
    values: loadSessionSkillSelections(userId, scope)
  }));
  const selectedSkills =
    skillsSelectionDraft.key === operationScope ? skillsSelectionDraft.values : [];
  const skillsSelectionRef = useRef(skillsSelectionDraft);
  const setSelectedSkills = useCallback(
    (
      update:
        SessionSkillSelection[] | ((prior: SessionSkillSelection[]) => SessionSkillSelection[])
    ) => {
      const prior = skillsSelectionRef.current;
      const next = {
        key: operationScope,
        values:
          typeof update === 'function'
            ? update(prior.key === operationScope ? prior.values : [])
            : update
      };
      skillsSelectionRef.current = next;
      setSkillsSelectionDraft(next);
    },
    [operationScope]
  );
  const [pendingSkillLaunch, setPendingSkillLaunch] = useState<{
    scope: string;
    key: string | number;
  }>();
  const [skillLaunchAttempt, setSkillLaunchAttempt] = useState(0);
  const skillLaunchBlocked =
    pendingSkillLaunch?.scope === operationScope && pendingSkillLaunch.key === prefill?.key;
  const [installedForNextTurn, setInstalledForNextTurn] = useState<
    SessionSkillSelection & { scope: string }
  >();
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
  const isCreatorCommand = commands?.some((command) => command.id === leadingCommand) ?? false;
  const isSessionCommand = isCreatorCommand || leading !== null;
  // External executors take plain text; only the explicit execute form routes for them.
  const externalBlockedCommand =
    isSessionCommand && !(leading?.type === 'task-mode' && leading.mode === 'execute');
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
    !agentId?.startsWith('external:') &&
    !session.state.session?.externalAgent &&
    !resourceReferences.length &&
    !documentReferences.length &&
    !goalMode &&
    !isSessionCommand &&
    !modeSwitch &&
    !(
      installedForNextTurn?.scope === operationScope &&
      selectedSkills.some(
        (pin) =>
          pin.skillId === installedForNextTurn.skillId &&
          pin.revisionId === installedForNextTurn.revisionId
      )
    );
  const canAppend = canAppendOrQueue && canAppendToSession(session.state);
  const sendMode = canAppend && appendMode === 'immediate' ? 'steer' : 'advance';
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
  const reverseDelivery = canAppendToSession(session.state)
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
    executionOptions.taskMode ?? session.state.session?.lastTaskMode ?? 'execute';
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
  const activeScope = useRef(operationScope);
  activeScope.current = operationScope;
  const [notice, setNotice] = useState<ReactNode>();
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
  const [installParams, setInstallParams] = useSearchParams();
  const acquisitionIds = [...new Set(installParams.getAll('skillAcquisition'))];
  const oldAsset = installParams.get('hubAsset');
  const oldSource = installParams.get('hubSource');
  const oldVersion = installParams.get('hubVersion');
  const skillInstallStart: SkillInstallStart | undefined =
    acquisitionIds.length &&
    acquisitionIds.length <= 32 &&
    acquisitionIds.every((id) => entityIdSchema.safeParse(id).success)
      ? { acquisitionIds }
      : oldAsset && oldSource && oldVersion && entityIdSchema.safeParse(oldAsset).success
        ? { remoteAssetId: oldAsset, sourceKey: oldSource, version: oldVersion }
        : undefined;
  const closeSkillInstall = () => {
    if (acquisitionIds.length || oldAsset) {
      const next = new URLSearchParams(installParams);
      for (const key of ['skillAcquisition', 'hubAsset', 'hubSource', 'hubVersion'])
        next.delete(key);
      setInstallParams(next, { replace: true, state: location.state });
    }
  };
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
  const draftAdvice = Boolean(session.state.session?.agentDraftTarget);
  const automaticModel = useAutomaticModelChoice(
    readLocalModels && !agentId && !draftAdvice ? authSubjectId(user) : undefined,
    modelMenuOpen
  );
  const draftModelUnavailable =
    readLocalModels &&
    draftAdvice &&
    (modelId === 'auto'
      ? !defaultModel.data?.available
      : !models.data?.some((model) => (model.modelCatalogId || model.modelId) === modelId));
  const effectiveModelId =
    modelId === 'auto' ? (defaultModel.data?.effectiveModelId ?? undefined) : modelId;
  const selectedParameterModel =
    modelId === 'auto' && automaticModel.mode === 'auto'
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
  const agentMention = catalogView === 'mention' || /^\s*@/u.test(value);
  const browsingAgents = signedIn && !remoteSession && (showingCommands || agentMention);
  const needsAgents = browsingAgents || (signedIn && !!agentId && !externalProvider);
  const agents = useAgentCatalog(undefined, { enabled: needsAgents });
  const installedAgents = useInstalledSessionAgents(
    needsAgents && !remoteSession && hostCapability('hostProcesses')
  );
  const { error: agentCatalogError, refetch: refetchAgents } = agents;
  const { error: installedAgentCatalogError, refetch: refetchInstalledAgents } = installedAgents;
  const retryAgentCatalog = useCallback(
    () =>
      Promise.all([
        agentCatalogError && refetchAgents(),
        installedAgentCatalogError && refetchInstalledAgents()
      ]),
    [agentCatalogError, installedAgentCatalogError, refetchAgents, refetchInstalledAgents]
  );
  const registered = useProtocolAgents(
    browsingAgents || (signedIn && !!agentId?.startsWith('external:registered:'))
  );
  const externalAgents = useExternalAgents(
    signedIn &&
      !remoteSession &&
      !!(agentMention || externalProvider || session.state.session?.externalAgent),
    'execution',
    false
  );
  const fixedModelExpired =
    readLocalModels && !agentId && modelId !== 'auto' && models.selectedModelUnavailable;
  const nativeHistory = session.state.session?.externalAgent;
  // @KeeBot 转交需要常驻主会话与来源会话同时在场；两者缺一就不出现该入口。
  const keeHome = useKeeHomeSession(signedIn && !remoteSession && needsAgents);
  const keeHandoffAvailable =
    signedIn &&
    !remoteSession &&
    !nativeHistory &&
    Boolean(keeHome.homeSessionId) &&
    Boolean(session.state.session?.id);

  const selectableAgents = useMemo<AgentInputComposerAgent[]>(
    () => [
      ...(agents.data ?? []),
      ...(installedAgents.data ?? []),
      ...(registered.query.data ?? []).map((agent) => ({
        id: 'external:registered:' + agent.id,
        name: agent.name,
        badge: agent.protocol
      })),
      ...externalAgentOptions(externalAgents.data?.agents ?? []),
      ...(keeHandoffAvailable
        ? [
            {
              id: KEE_HANDOFF_AGENT_ID,
              name: KEE_BOT_NAME,
              description: interfaceCopy('转交给常驻智能体 KeeBot 处理')
            }
          ]
        : [])
    ],
    [
      agents.data,
      installedAgents.data,
      registered.query.data,
      externalAgents.data?.agents,
      keeHandoffAvailable,
      interfaceLanguage
    ]
  );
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
    setMaterialDraft(loadMaterialDraft(userId, scope));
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
    setSelectedSkills(loadSessionSkillSelections(userId, scope));
    setResourceReferences(loadSessionReferences(userId, scope));
    setNotice(undefined);
  }, [scope, userId, setResourceReferences, setSelectedSkills]);
  // Each adapter is keyed by Session; a scope change cannot overwrite another draft.
  useEffect(() => {
    if (referenceDraft.key === operationScope)
      saveSessionReferences(userId, scope, referenceDraft.values);
  }, [userId, scope, referenceDraft, operationScope]);
  useEffect(() => {
    if (skillsSelectionDraft.key === operationScope)
      saveSessionSkillSelections(userId, scope, skillsSelectionDraft.values);
  }, [userId, scope, skillsSelectionDraft, operationScope]);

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

  function editDraftSettings(next?: MaterialDraft) {
    if (materialDraft && valueRef.current === materialDraftPrompt(materialDraft)) {
      const prompt = next ? materialDraftPrompt(next) : '';
      valueRef.current = prompt;
      setValue(prompt);
      persist(prompt);
    }
    changeMaterialDraft(next);
  }

  function changeComparison(sourceId?: string) {
    setNotice(undefined);
    setDocumentReferences((current) => setComparisonSource(current, sourceId));
    if (sourceId && !valueRef.current.trim()) addToDraft(officeComparisonPrompt());
    if (
      !sourceId &&
      [officeComparisonPrompt(), comparisonReviewPrompt()].includes(valueRef.current)
    ) {
      valueRef.current = '';
      setValue('');
      persist('');
    }
  }

  const [selectedPlugins, setSelectedPlugins] = useState<SessionPluginSelection[]>(
    initialCapabilities.plugins
  );
  const homeMentionsEnabled =
    loadPluginMentions &&
    signedIn &&
    Boolean(authSubjectId(user)) &&
    !remoteSession &&
    hostCapability('managedPlugins');
  const sessionPlugins = useSessionPlugins(
    selectedPlugins,
    setSelectedPlugins,
    documentReferences.length ? '文档范围处理不能附加插件，请先移除选择。' : undefined,
    onPluginWebsite ? { open: onPluginWebsite, onError: setNotice } : undefined,
    homeMentionsEnabled
  );
  const { current: currentPlugins } = sessionPlugins;

  // External reference request: append to the existing draft, never replace.
  const lastPrefillKey = useRef<string | number | undefined>(undefined);
  useEffect(() => {
    if (!prefill || prefill.key === lastPrefillKey.current) return;
    lastPrefillKey.current = prefill.key;
    setPendingSkillLaunch(undefined);
    if (
      prefill.oncePerNavigation &&
      hasConsumedSessionLaunch(userIdRef.current, scope, prefill.key)
    )
      return;
    if (
      prefill.skillReferences &&
      (!appStoreSessionSelectionSchema.safeParse({
        skills: prefill.skillReferences.map(
          ({ skillId, revisionId, storeInstallationId, storeInstallationRevisionId }) => ({
            skillId,
            revisionId,
            storeInstallationId,
            ...(storeInstallationRevisionId ? { storeInstallationRevisionId } : {})
          })
        )
      }).success ||
        new Set(prefill.skillReferences.map((skill) => skill.storeInstallationId)).size !== 1)
    ) {
      setNotice(interfaceCopy('技能安装已变化，请从技能目录重新选择。'));
      return;
    }
    const incoming =
      prefill.skillReferences ?? (prefill.skillReference ? [prefill.skillReference] : []);
    const prior =
      prefill.clearSkillSelections || skillsSelectionRef.current.key !== operationScope
        ? []
        : skillsSelectionRef.current.values;
    const incomingIds = new Set(incoming.map((skill) => skill.skillId));
    const merged = [
      ...prior.filter((skill) => !incomingIds.has(skill.skillId)),
      ...incoming.map(
        ({ skillId, revisionId, storeInstallationId, storeInstallationRevisionId }) => ({
          skillId,
          revisionId,
          ...(storeInstallationId ? { storeInstallationId } : {}),
          ...(storeInstallationRevisionId ? { storeInstallationRevisionId } : {})
        })
      )
    ];
    if (merged.length > 8) {
      setPendingSkillLaunch({ scope: operationScope, key: prefill.key });
      return;
    }
    if (prefill.oncePerNavigation && !consumeSessionLaunch(userIdRef.current, scope, prefill.key))
      return;
    if (prefill.materialDraft) {
      const parsed = materialDraftSchema.safeParse(prefill.materialDraft);
      if (!parsed.success || parsed.data.owner !== userId || remoteSession) {
        setNotice(interfaceCopy('请重新选择资料和模板。'));
        return;
      }
      changeMaterialDraft(parsed.data);
    }
    if (prefill.plugins) setSelectedPlugins(prefill.plugins);
    if (prefill.clearSkillSelections) setSelectedSkills([]);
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
    if (incoming.length) setSelectedSkills(merged);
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
    setSelectedSkills,
    handleFiles,
    operationScope,
    scope,
    skillLaunchAttempt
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

  const skillsCatalog = useSessionSkills(
    signedIn &&
      !remoteSession &&
      (showingCommands || catalogView === 'skill' || selectedSkills.length > 0)
  );
  const skillSourceUnavailable = (selection: SessionSkillSelection) => {
    if (!skillsCatalog.unavailable) return false;
    return (
      !skillsCatalog.data?.some(
        (row) =>
          (row.storeInstallationId ?? row.id) ===
          (selection.storeInstallationId ?? selection.skillId)
      ) &&
      (skillsCatalog.unavailable === 'partial' ||
        (selection.storeInstallationId
          ? skillsCatalog.unavailable === 'published'
          : skillsCatalog.unavailable !== 'published'))
    );
  };
  const selectedSkillSourceUnavailable = selectedSkills.some(skillSourceUnavailable);
  const latestSkillsCatalog = useRef(skillsCatalog);
  latestSkillsCatalog.current = skillsCatalog;
  const pendingSkillSelections = useRef(new Map<string, { skills: Set<string> }>());
  const [skillSelecting, setSkillSelecting] = useState(false);
  useEffect(() => {
    pendingSkillSelections.current.clear();
    setSkillSelecting(false);
    return () => pendingSkillSelections.current.clear();
  }, [operationScope]);
  // Only revisions admission can actually seal: active skill, ready
  // non-revoked revision. The server re-verifies regardless.
  const skillChoices = (skillsCatalog.data ?? []).filter(
    (skill) =>
      skill.status === 'active' &&
      skill.latestRevisionId &&
      !skill.latestRevisionRevoked &&
      (skill.latestRevisionStatus ?? 'ready') === 'ready'
  );
  const toggleSkill = async (installationId: string, selected: boolean) => {
    if (!selected) {
      pendingSkillSelections.current.delete(installationId);
      setSkillSelecting(pendingSkillSelections.current.size > 0);
      setSelectedSkills((prior) =>
        prior.filter((entry) => (entry.storeInstallationId ?? entry.skillId) !== installationId)
      );
      return;
    }
    const choice = skillChoices.find(
      (skill) => (skill.storeInstallationId ?? skill.id) === installationId
    );
    if (!choice) return;
    const expected = installedSkillSelections(choice);
    const token = { skills: new Set(expected.map((skill) => skill.skillId)) };
    // The latest explicit choice wins when two installations contain the same skill.
    for (const [id, pending] of pendingSkillSelections.current)
      if ([...pending.skills].some((id) => token.skills.has(id)))
        pendingSkillSelections.current.delete(id);
    pendingSkillSelections.current.set(installationId, token);
    setSkillSelecting(true);
    try {
      const selections = await resolveSkillChoice(choice);
      if (
        pendingSkillSelections.current.get(installationId) !== token ||
        activeScope.current !== operationScope
      )
        return;
      const current = latestSkillsCatalog.current.data?.find(
        (entry) => (entry.storeInstallationId ?? entry.id) === installationId
      );
      if (
        !current ||
        latestSkillsCatalog.current.error ||
        current.status !== 'active' ||
        current.latestRevisionRevoked ||
        (current.latestRevisionStatus ?? 'ready') !== 'ready' ||
        JSON.stringify(installedSkillSelections(current)) !== JSON.stringify(expected) ||
        selections.length !== token.skills.size ||
        selections.some((skill) => !token.skills.has(skill.skillId))
      )
        throw new Error(interfaceCopy('技能安装已变化，请刷新后重试。'));
      const prior =
        skillsSelectionRef.current.key === operationScope ? skillsSelectionRef.current.values : [];
      const merged = [
        ...prior.filter(
          (skill) =>
            skill.storeInstallationId !== installationId && !token.skills.has(skill.skillId)
        ),
        ...selections
      ];
      if (merged.length > 8)
        throw new Error(interfaceCopy('最多选择 8 项技能，请先移除部分技能后重试。'));
      setSelectedSkills(merged);
      setNotice(undefined);
    } catch (error) {
      if (
        pendingSkillSelections.current.get(installationId) === token &&
        activeScope.current === operationScope
      )
        setNotice(error instanceof Error ? error.message : interfaceCopy('技能读取失败，请重试。'));
    } finally {
      if (pendingSkillSelections.current.get(installationId) === token) {
        pendingSkillSelections.current.delete(installationId);
        setSkillSelecting(pendingSkillSelections.current.size > 0);
      }
    }
  };
  const skillDrift =
    !skillsCatalog.isLoading &&
    !skillsCatalog.error &&
    selectedSkills.some((selection) => {
      if (skillSourceUnavailable(selection)) return false;
      const skill = skillsCatalog.data?.find(
        (entry) =>
          (selection.storeInstallationRevisionId ||
            installedSkillSelections(entry).some((pin) => pin.skillId === selection.skillId)) &&
          entry.storeInstallationId === selection.storeInstallationId
      );
      return (
        !skill ||
        (skill.availableRevisionIds &&
          !skill.availableRevisionIds.includes(selection.revisionId)) ||
        skill.status !== 'active' ||
        (installedSkillSelections(skill).find((pin) => pin.skillId === selection.skillId)
          ?.revisionId === selection.revisionId &&
          (skill.latestRevisionRevoked || (skill.latestRevisionStatus ?? 'ready') !== 'ready'))
      );
    });
  const skillCompositionChanged =
    !skillsCatalog.isLoading &&
    !skillsCatalog.error &&
    (skillsCatalog.data ?? []).some((skill) => {
      const selected = selectedSkills.filter(
        (pin) =>
          (pin.storeInstallationId ?? pin.skillId) === (skill.storeInstallationId ?? skill.id)
      );
      if (selected.some((pin) => pin.storeInstallationRevisionId)) return false;
      const pins = installedSkillSelections(skill);
      return (
        selected.length > 0 &&
        (selected.length !== pins.length ||
          pins.some((pin) => !selected.some((prior) => prior.skillId === pin.skillId)))
      );
    });
  const skillVersionUpdated =
    !skillsCatalog.isLoading &&
    !skillsCatalog.error &&
    selectedSkills.some((selection) => {
      const skill = skillsCatalog.data?.find(
        (entry) =>
          installedSkillSelections(entry).some((pin) => pin.skillId === selection.skillId) &&
          entry.storeInstallationId === selection.storeInstallationId
      );
      return (
        skill?.status === 'active' &&
        !skill.availableRevisionIds &&
        Boolean(skill.latestRevisionId) &&
        installedSkillSelections(skill).find((pin) => pin.skillId === selection.skillId)
          ?.revisionId !== selection.revisionId
      );
    });
  const skillGroup: AgentInputComposerCapabilityGroup = {
    id: 'skill',
    label: interfaceCopy('技能'),
    description: interfaceCopy('为本轮任务启用已安装的技能'),
    icon: spectrumIcons.skill,
    limit: 8,
    loading: skillsCatalog.isLoading || skillSelecting,
    error: skillsCatalog.error
      ? interfaceCopy('技能目录读取失败')
      : skillsCatalog.unavailable
        ? interfaceCopy('部分技能加载失败')
        : undefined,
    emptyText: interfaceCopy('还没有可用的技能，可先在技能目录安装'),
    disabledReason: !signedIn
      ? interfaceCopy('登录后可选择技能')
      : agentId
        ? interfaceCopy('智能体发布自带技能，不能追加技能选择。')
        : undefined,
    onReload: () => void skillsCatalog.refetch(),
    onToggle: (item, selected) => void toggleSkill(item.id, selected),
    items: [
      ...skillChoices.map((skill) => {
        const selected = selectedSkills.filter(
          (pin) =>
            (pin.storeInstallationId ?? pin.skillId) === (skill.storeInstallationId ?? skill.id)
        );
        const selection = selected.length > 0;
        const pins = installedSkillSelections(skill);
        const compositionChanged =
          selection &&
          !selected.some((pin) => pin.storeInstallationRevisionId) &&
          (selected.length !== pins.length ||
            pins.some((pin) => !selected.some((prior) => prior.skillId === pin.skillId)));
        return {
          id: skill.storeInstallationId ?? skill.id,
          name: skill.name,
          enterpriseProvided: skill.enterpriseProvided,
          icon: skill.icon,
          userInvocable: skill.userInvocable,
          description:
            selection &&
            !skill.availableRevisionIds &&
            pins.some(
              (pin) =>
                selected.find((prior) => prior.skillId === pin.skillId)?.revisionId !==
                pin.revisionId
            )
              ? interfaceCopy(
                  selected.some((pin) => pin.storeInstallationRevisionId)
                    ? '版本已更新，保留所选版本'
                    : '版本已更新，新任务使用当前安装版本'
                )
              : skill.description || undefined,
          selected: Boolean(selection),
          warning:
            selection && agentId
              ? interfaceCopy('智能体发布自带技能，发送前请移除')
              : compositionChanged
                ? interfaceCopy('已安装的技能组合发生变化，请更新选择。')
                : undefined
        };
      }),
      ...selectedSkills
        .filter(
          (selection) =>
            !skillChoices.some(
              (skill) =>
                (skill.storeInstallationId ?? skill.id) ===
                (selection.storeInstallationId ?? selection.skillId)
            )
        )
        .filter(
          (selection, index, selections) =>
            selections.findIndex(
              (entry) =>
                (entry.storeInstallationId ?? entry.skillId) ===
                (selection.storeInstallationId ?? selection.skillId)
            ) === index
        )
        .map((selection) => ({
          id: selection.storeInstallationId ?? selection.skillId,
          name:
            skillsCatalog.data?.find((skill) => skill.id === selection.skillId)?.name ??
            (
              prefill?.skillReferences ?? (prefill?.skillReference ? [prefill.skillReference] : [])
            ).find((skill) => skill.skillId === selection.skillId)?.name ??
            interfaceCopy('已选择技能'),
          selected: true,
          userInvocable: false,
          warning: skillSourceUnavailable(selection)
            ? interfaceCopy('技能目录读取失败')
            : skillsCatalog.data
              ? interfaceCopy('该技能已不可用，请移除')
              : undefined
        }))
    ]
  };
  // In-session runtime mode (2026-10-01 handoff G1): same catalog and exact
  // pin discipline as the desktop one-shot — the saved {id, revision} rides
  // the submit and the server re-verifies it at admission.
  const runtimeModeCatalog = useRuntimeModes(signedIn && !remoteSession && !externalProvider);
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
    draftAdvice ||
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
      skills: selectedSkills,
      references: resourceReferences,
      documents: documentReferences,
      materialDraft,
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
      setNotice(projectMessage(cause));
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
      setNotice(projectMessage(cause));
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
  const mobileProjectStart = mobileStart && !externalProvider;
  const mobileHomePicker = compactViewport && Boolean(renderSurface) && !externalProvider;
  const projectChrome =
    signedIn && projectContext && !existingSession && !presentingFirstMessage ? (
      <div
        className="sess-project-context"
        hidden={compactViewport && !mobileProjectStart && !mobileHomePicker}
        aria-label={interfaceCopy('项目上下文')}
      >
        <ProjectPicker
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
                setNotice(projectMessage(cause));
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
    !externalProvider &&
    !attachedTop;
  const localFolder = useSessionLocalFolder(
    grantOwner,
    existingSession?.id,
    currentProjectId,
    localFoldersEnabled &&
      !draftAdvice &&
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
  const canGrant = grantedFolders.available && !grantedFolders.error && !draftAdvice;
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
      if (grantChooser.current === grantScope) setNotice(projectMessage(cause));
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
        setNotice(projectMessage(cause));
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
      Boolean(externalProvider)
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
          setNotice(projectMessage(failed.reason));
          return;
        }
      } catch (error) {
        setNotice(projectMessage(error));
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
      if (preparingFresh || draftModelUnavailable || draftPreparation.current) return;
      if (goalMode && !leading && !valueRef.current.trim()) {
        setNotice(interfaceCopy('请写下要达成的目标。'));
        return;
      }
      if (
        materialDraft &&
        (reviewedPlan ||
          locked ||
          remoteSession ||
          agentId ||
          externalProvider ||
          nativeHistory ||
          currentPlugins.length ||
          documentReferences.length ||
          goalMode ||
          isSessionCommand ||
          mode === 'steer' ||
          executionOptions.taskMode === 'plan')
      ) {
        setNotice(interfaceCopy('请使用默认助手的执行模式起草，移除其他插件或编辑选区后发送。'));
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
        if (mode !== 'steer' && peerOptions.invalid) {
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
      if (reviewedPlan && (mode !== 'advance' || externalProvider || agentId)) {
        setNotice(interfaceCopy('请使用默认助手，在当前任务结束后执行已审阅方案。'));
        return;
      }
      const goalLaunch = !reviewedPlan && (leading?.type === 'goal' || (goalMode && !leading));
      if (goalLaunch && (externalProvider || nativeHistory || documentReferences.length)) {
        setNotice(
          interfaceCopy(
            '目标请使用原生助手或智能体；文档修改选区和外部智能体请先单独发送。当前草稿已保留。'
          )
        );
        return;
      }
      if (
        !reviewedPlan &&
        leading?.type === 'task-mode' &&
        leading.mode !== 'execute' &&
        externalProvider
      ) {
        setNotice(interfaceCopy('所选本地智能体暂不支持问答或计划模式，请移除命令后重试。'));
        return;
      }
      const text =
        (reviewedPlan
          ? '按已审阅的方案实施，并验证结果。'
          : goalMode && !leading
            ? '/goal ' + value.trim()
            : value.trim()) ||
        // Skills ride advance inputs only; a steer always needs the user's own
        // words (an attachment alone is not a mid-run instruction). Marked
        // targets are the exception: an annotation-only steer is a real input.
        (mode !== 'steer' && selectedSkills.length && submitRefs.length
          ? '请根据所选技能处理这些材料。'
          : '') ||
        (mode !== 'steer' ? sessionPlugins.control.selectionPrompt : '');
      const annotationsAttached = mode === 'steer' && (pendingAnnotations?.length ?? 0) > 0;
      if (
        (!text && !annotationsAttached) ||
        session.submitting ||
        creatorDeciding ||
        skillLaunchBlocked ||
        keeHandoffPending
      )
        return;
      // 显式 @ 点名 KeeBot（或选中转交入口）的消息不进本会话：改送常驻主会话，
      // 成功后跳转独立 KeeBot 窗；失败时草稿原地保留，可修改后重试。
      // 与 composer 的 leading-mention 语义一致：只有整个草稿以 @ 开头才算点名。
      const keeMentionText = value.trimStart().toLocaleLowerCase();
      const keeHandoffTargeted =
        agentId === KEE_HANDOFF_AGENT_ID ||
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
          selectedSkills.length ||
          currentPlugins.length ||
          knowledgeBaseIds.length ||
          resourceReferences.length ||
          documentReferences.length ||
          materialDraft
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
          if (agentId === KEE_HANDOFF_AGENT_ID) onAgentChange?.(undefined);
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
      // An explicit mention from an older draft must not fall through to the default model.
      const mention = (leading?.argument ?? value).trimStart().toLocaleLowerCase();
      const unavailableAgent = externalAgents.data?.agents.find(
        (agent) =>
          !agent.available &&
          (agent.provider === externalProvider ||
            (!agentId &&
              !reviewedPlan &&
              mention.startsWith('@') &&
              [externalAgentDisplay(agent).name, ...agent.aliases].some(
                (name) =>
                  composerTokenIndex(mention, composerAgentToken(name).toLocaleLowerCase()) === 0
              )))
      );
      if (unavailableAgent) {
        setNotice(
          <>
            {interfaceCopy('所选智能体当前不可用。任务内容已保留。')}{' '}
            <Link to={capabilitySettingsHref('agents', { external: unavailableAgent.provider })}>
              {interfaceCopy('打开智能体设置')}
            </Link>
          </>
        );
        return;
      }
      const submittedAgentId = isCreatorCommand || externalProvider ? undefined : agentId;
      if (externalProvider) {
        if (
          mode === 'steer' ||
          externalBlockedCommand ||
          attachments.length ||
          selectedSkills.length ||
          currentPlugins.length ||
          knowledgeBaseIds.length ||
          resourceReferences.length ||
          documentReferences.length ||
          runtimeModeSelection
        ) {
          setNotice(
            interfaceCopy('外部智能体请单独发送文本任务；移除附加资源与插件，并作为下一轮发送。')
          );
          return;
        }
      }
      let externalProjectGrantId: string | undefined;
      const directoryProvider =
        externalAgentDirectoryProviderSchema.safeParse(externalProvider).data;
      if (directoryProvider && (currentProjectId || nativeHistory)) {
        const directorySession = nativeHistory ? session.state.session?.id : undefined;
        const directoryProject = !directorySession ? (currentProjectId ?? undefined) : undefined;
        try {
          const project = currentProjectId
            ? (await getProject(currentProjectId)).project
            : undefined;
          if (activeScope.current !== operationScope) return;
          if (
            nativeHistory &&
            project &&
            (project.localFolder?.path ??
              (project.folderRevision ? undefined : nativeHistory.projectPath)) !==
              nativeHistory.projectPath
          ) {
            setNotice(
              interfaceCopy(
                '项目文件夹已变更或解除关联，无法沿用原会话目录。请恢复原目录关联或新建会话。'
              )
            );
            return;
          }
          if (nativeHistory || project?.localFolder || project?.externalAgent?.projectPath) {
            const { grant } = await apiGet<{ grant: { id: string } | null }>(
              `/api/v1/external-agents/${directoryProvider}/projects/active`,
              {
                query: session.state.session?.id
                  ? { sessionId: session.state.session.id }
                  : { projectId: directoryProject }
              }
            );
            if (activeScope.current !== operationScope) return;
            if (!grant) {
              setNotice(
                <>
                  {interfaceCopy('请在智能体管理中授权访问此目录。任务内容已保留。')}{' '}
                  <Link
                    to={capabilitySettingsHref('agents', {
                      external: directoryProvider,
                      directoryProject,
                      directorySession
                    })}
                  >
                    {interfaceCopy('打开智能体设置')}
                  </Link>
                </>
              );
              return;
            }
            externalProjectGrantId = grant.id;
          }
        } catch (cause) {
          if (activeScope.current === operationScope) setNotice(projectMessage(cause));
          return;
        }
      }
      if (!reviewedPlan && !validDocumentComparison(documentReferences)) {
        setNotice(interfaceCopy('请补齐基准和待核对文档，或退出核对。'));
        return;
      }
      if (!reviewedPlan && documentReferences.length && (!documentSync.ready || submittedAgentId)) {
        setNotice(
          submittedAgentId
            ? interfaceCopy('文档选区修改请使用默认助手，移除当前智能体后重试。')
            : interfaceCopy('请先恢复文档修改记录。')
        );
        return;
      }
      let submittedPlugins = currentPlugins;
      const websiteResourceIds: string[] = [];
      const usedCapabilities: HomeRecentEntry[] = [];
      if (mode !== 'steer' && currentPlugins.length) {
        try {
          submittedPlugins = await sessionPlugins.validate(
            (id) => websiteResourceIds.push(id),
            (entry) => usedCapabilities.push(entry)
          );
        } catch (error) {
          setNotice(error instanceof Error ? error.message : interfaceCopy('请重新检查所选插件。'));
          return;
        }
      }
      if (mode !== 'steer' && skillCompositionChanged) return;
      if (mode !== 'steer' && selectedSkillSourceUnavailable) {
        setNotice(interfaceCopy('部分技能加载失败'));
        return;
      }
      if (mode !== 'steer' && submittedAgentId && selectedSkills.length) {
        setNotice(interfaceCopy('智能体发布自带技能，不能追加技能选择。'));
        return;
      }
      if (mode !== 'steer' && pendingSkillSelections.current.size) {
        setNotice(interfaceCopy('正在读取技能安装，请稍后发送。'));
        return;
      }
      if (
        mode !== 'steer' &&
        selectedSkills.some((skill) =>
          skill.storeInstallationId
            ? !appStoreSessionSelectionSchema.safeParse({ skills: [skill] }).success
            : !skillsCatalog.data?.some(
                (row) =>
                  !row.storeInstallationId &&
                  row.id === skill.skillId &&
                  (row.latestRevisionId === skill.revisionId ||
                    row.availableRevisionIds?.includes(skill.revisionId))
              )
        )
      ) {
        setNotice(interfaceCopy('所选技能缺少有效安装，请从技能目录重新选择，或移除后发送。'));
        return;
      }
      setNotice(undefined);
      if (
        !reviewedPlan &&
        onCreatorHumanInput &&
        !isSessionCommand &&
        !materialDraft &&
        !attachments.length &&
        !resourceReferences.length &&
        !documentReferences.length &&
        mode !== 'steer' &&
        delivery !== 'queue'
      ) {
        setCreatorDeciding(true);
        try {
          if (await onCreatorHumanInput(text)) {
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
          setCreatorDeciding(false);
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
      if (!reviewedPlan && documentReferences.length) {
        snapshotOfficeReviewAnnotations(documentReferences);
        try {
          await documentSync.saveNow();
        } catch {
          rollbackOfficeReviewAnnotations(documentReferences);
          setNotice(interfaceCopy('文档修改记录未保存，修改要求仍保留，请重试。'));
          return;
        }
      }
      // Each owner presents its own persistence recovery; ordinary chat remains usable.
      for (const contribution of contributions)
        if (contribution.onSubmitBackground)
          void Promise.resolve()
            .then(contribution.onSubmitBackground)
            .catch(() => undefined);
      setSubmitFailure(undefined);
      let prepared: Awaited<ReturnType<typeof prepareMaterialDraft>> | undefined;
      if (materialDraft) {
        const controller = new AbortController();
        draftPreparation.current = controller;
        setDraftPreparing(true);
        try {
          prepared = await prepareMaterialDraft(materialDraft, controller.signal);
          if (controller.signal.aborted || activeScope.current !== operationScope) return;
        } catch (reason) {
          if (!controller.signal.aborted)
            setSubmitFailure(
              reason instanceof Error ? reason.message : interfaceCopy('未能准备起草文档，请重试。')
            );
          return;
        } finally {
          draftPreparation.current = null;
          if (!controller.signal.aborted) setDraftPreparing(false);
        }
      }
      const result = await session.submit({
        text,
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
                submittedAgentId || externalProvider
                  ? {
                      approvalMode: executionOptions.approvalMode,
                      // Native task modes belong to the native executor. An explicit
                      // external-agent selection delegates the user's text directly;
                      // keep its approval policy without carrying a stale native mode.
                      ...(externalProvider
                        ? { taskMode: 'execute' as const }
                        : standingTaskMode === 'execute'
                          ? {}
                          : { taskMode: standingTaskMode })
                    }
                  : submittedExecutionOptions
            }
          : {}),
        ...(mode !== 'steer' && selectedSkills.length ? { skills: selectedSkills } : {}),
        ...(externalProvider ? { externalAgent: externalProvider } : {}),
        ...(externalProjectGrantId ? { externalProjectGrantId } : {}),
        ...(mode !== 'steer' && submittedAgentId
          ? {
              agentId: submittedAgentId,
              ...(agentInstallationId ? { agentInstallationId } : {}),
              ...(agentInstallationRevisionId ? { agentInstallationRevisionId } : {})
            }
          : {}),
        ...(mode !== 'steer' && knowledgeBaseIds.length ? { knowledgeBaseIds } : {}),
        ...(prepared ? { documentReferences: prepared.references } : {}),
        ...(!reviewedPlan && mode !== 'steer' && documentReferences.length
          ? { documentReferences }
          : {}),
        ...(!reviewedPlan && mode !== 'steer' && resourceReferences.length
          ? { resourceReferences }
          : {}),
        ...(mode !== 'steer' &&
        !externalProvider &&
        !submittedAgentId &&
        Object.keys(request.modelParameters ?? {}).length
          ? { parameterScope: currentParameterScope }
          : {}),
        ...(mode !== 'steer' && !externalProvider && !submittedAgentId && modelId !== 'auto'
          ? { modelId }
          : {}),
        ...(mode !== 'steer' && runtimeModeSelection ? { runtimeMode: runtimeModeSelection } : {})
      });
      if (result.ok && mode === 'advance') {
        const usedAgentId = externalProvider ? `external:${externalProvider}` : submittedAgentId;
        if (usedAgentId) {
          const installationId = submittedAgentId ? agentInstallationId : undefined;
          const item = selectableAgents.find(
            (agent) => agent.id === usedAgentId && agent.installationId === installationId
          );
          usedCapabilities.unshift({
            kind: 'agent',
            id: usedAgentId,
            installationId,
            installationRevisionId: submittedAgentId ? agentInstallationRevisionId : undefined,
            name:
              item?.name ??
              (usedAgentId === agentId ? agentName : undefined) ??
              interfaceCopy('已选择智能体')
          });
        }
        recordHomeUsage(recentScope, usedCapabilities);
      }
      if (result.ok && mode !== 'steer' && activeScope.current === operationScope)
        setInstalledForNextTurn(undefined);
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
      if (materialDraft && result.ok && loadMaterialDraft(userId, scope)?.key === materialDraft.key)
        saveMaterialDraft(userId, scope);
      if (activeScope.current !== operationScope) return;
      if (result.ok) {
        if (materialDraft) setMaterialDraft(undefined);
        if (goalMode) setGoalMode(false);
        if (!reviewedPlan && leading?.type === 'task-mode')
          setExecutionOptions((current) => ({ ...current, taskMode: leading.mode }));
        if (reviewedPlan) setExecutionOptions((current) => ({ ...current, taskMode: 'execute' }));
        if (isCreatorCommand && agentId) onAgentChange?.(undefined);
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
        setDocumentReferences((current) =>
          current.filter(
            (entry) =>
              !documentReferences.some((reference) =>
                sameOfficeSelection(entry.selection, reference.selection)
              )
          )
        );
        saveSessionDocumentReferences(userId, scope, []);
        setSubmitFailure(undefined);
        // Nothing is left to retry: the message waits in the queue.
        if (yieldFailed) setNotice(interfaceCopy('消息已排队，当前任务未能停止。'));
        return true;
      }
      if (!reviewedPlan && !result.recoverySessionId && documentReferences.length) {
        rollbackOfficeReviewAnnotations(documentReferences);
        void documentSync.saveNow().catch(() => {});
      }
      if (
        result.error &&
        !result.recoverySessionId &&
        !(compactViewport && pendingSessionSubmission(operationScope))
      ) {
        const saved =
          prepared && materialDraft
            ? interfaceCopy('已在「会话产物」建立《{{v0}}》。重新发送会继续使用这份文档。', {
                v0: materialDraft.title
              })
            : '';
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
      draftModelUnavailable,
      materialDraft,
      isSessionCommand,
      isCreatorCommand,
      externalBlockedCommand,
      leading,
      applyGoalControl,
      goalUnavailableReason,
      remoteSession,
      creatorDeciding,
      contributions,
      onCreatorHumanInput,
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
      skillsCatalog.data,
      selectedSkillSourceUnavailable,
      selectedSkills,
      skillLaunchBlocked,
      skillCompositionChanged,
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
      externalProvider,
      externalAgents.data,
      currentProjectId,
      nativeHistory,
      knowledgeBaseIds,
      resourceReferences,
      officePreviewOpen,
      officeFile,
      officeSelection,
      documentReferences,
      documentSync,
      snapshotOfficeReviewAnnotations,
      rollbackOfficeReviewAnnotations,
      userId,
      recentScope,
      selectableAgents,
      agentName,
      scope,
      runtimeModeSelection,
      sendMode,
      sendKind,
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
      !draftAdvice &&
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
    setKnowledgeOpen(false);
    valueRef.current = '';
    setValue('');
    persist('');
    attachmentsApi.clear();
    changeMaterialDraft();
    setResourceReferences([]);
    setDocumentReferences([]);
    setSelectedSkills([]);
    setSelectedPlugins([]);
    setKnowledgeBaseIds([]);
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
      : (selectedSkills.length && submitRefs.length) || sessionPlugins.control.selectionPrompt)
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
      {skillInstallStart &&
        signedIn &&
        !remoteSession &&
        !preparingFresh &&
        !draftAdvice &&
        (!scope.startsWith('session:') || scope === 'session:' + existingSession?.id) && (
          <SessionSkillInstall
            key={JSON.stringify([operationScope, user?.tenantId, skillInstallStart])}
            scope={JSON.stringify([operationScope, user?.tenantId])}
            start={skillInstallStart}
            disabledReason={
              locked
                ? interfaceCopy('当前会话不可操作')
                : agentId
                  ? interfaceCopy('智能体发布自带技能，不能追加技能选择。')
                  : undefined
            }
            onClose={closeSkillInstall}
            onInstalled={async (skillId, revisionId) => {
              const result = await skillsCatalog.refetch();
              if (activeScope.current !== operationScope) return;
              if (
                result.error ||
                !result.data?.skills.some(
                  (s) => s.id === skillId && s.availableRevisionIds?.includes(revisionId)
                )
              )
                throw new Error(interfaceCopy('技能已安装，暂时无法载入该版本，请重试。'));
              const prior = skillsSelectionRef.current.values.filter((s) => s.skillId !== skillId);
              if (prior.length >= 8)
                throw new Error(interfaceCopy('最多选择 8 项技能，请先移除部分技能后重试。'));
              setSelectedSkills([...prior, { skillId, revisionId }]);
              setInstalledForNextTurn({ scope: operationScope, skillId, revisionId });
              setNotice(interfaceCopy('技能已加入当前会话，发送下一条消息即可使用。'));
            }}
          />
        )}
      {showStart && session.pendingFirstMessage ? (
        <PendingFirstMessage text={session.pendingFirstMessage} />
      ) : showStart && !externalProvider ? (
        <div className="agent-conversation-welcome" data-mobile-start={mobileStart || undefined}>
          {mobileProjectStart && projectChrome}
          {mobileStart && <div ref={setDraftTarget} className="mobile-composer-preview" />}
          <div className="sess-composer">
            <SessionStart
              conversation={agents.data?.find((agent) => agent.id === agentId)?.conversation}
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
        <OfficeConversationReview />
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
            !externalProvider &&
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
            busy={session.submitting}
            onConfirmed={() => setSubmitFailure(undefined)}
            onRefused={setSubmitFailure}
            onAccepted={(_sessionId, originalText, goalLaunch) => {
              if (goalLaunch) setGoalMode(false);
              if (valueRef.current.trim() === originalText.trim()) {
                setValue('');
                persist('');
                setDocumentReferences([]);
                changeMaterialDraft();
                saveSessionDocumentReferences(userId, scope, []);
              }
              void session.refresh();
            }}
          />
          {materialDraft && (
            <div className="sess-reference-list" aria-label={interfaceCopy('起草文档')}>
              <span className="sess-reference-chip">
                {interfaceCopy('模板 · {{v0}}', { v0: materialDraft.template.name })}
              </span>
              {materialDraft.sources.map((source) => (
                <span className="sess-reference-chip" key={source.kind + source.id}>
                  {interfaceCopy('参考 · {{v0}}', { v0: source.name })}
                  <ControlButton
                    htmlType="button"
                    disabled={draftPreparing || session.submitting}
                    aria-label={interfaceCopy('移除 {{v0}}', { v0: source.name })}
                    onClick={() =>
                      changeMaterialDraft({
                        ...materialDraft,
                        sources: materialDraft.sources.filter((s) => s !== source)
                      })
                    }
                  >
                    <X size={12} />
                  </ControlButton>
                </span>
              ))}
              <span className="sess-reference-chip">
                {interfaceCopy('新建到 · 会话产物 / {{v0}}', { v0: materialDraft.title })}
              </span>
              <ControlButton
                htmlType="button"
                disabled={draftPreparing || session.submitting}
                onClick={() => setEditMaterialDraft(true)}
              >
                {interfaceCopy('修改起草设置')}
              </ControlButton>
              {editMaterialDraft && (
                <TemplateDraftDialog
                  template={materialDraft.template}
                  initialOwner={userId}
                  initialDraft={materialDraft}
                  initialFiles={materialDraft.sources.map((source) => ({
                    kind: source.kind,
                    id: source.id,
                    name: source.name,
                    mediaType: source.kind === 'attachment' ? source.mimeType : '',
                    version: source.kind === 'document' ? source.reference.selection.version : null
                  }))}
                  onClose={() => setEditMaterialDraft(false)}
                  onChange={editDraftSettings}
                />
              )}
              <ControlButton
                htmlType="button"
                disabled={draftPreparing || session.submitting}
                onClick={() => editDraftSettings()}
              >
                {interfaceCopy('取消起草')}
              </ControlButton>
            </div>
          )}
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
          {draftModelUnavailable ? (
            <StatusNotice as="p" tone="info" className="sess-notice" role="status">
              {interfaceCopy('请选择已授权的可用模型后发送。')}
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
          {!questionPanel && (agentCatalogError || installedAgentCatalogError) && (
            <LoadFailure
              title={interfaceCopy('智能体目录加载失败。')}
              onRetry={retryAgentCatalog}
              isFetching={agents.isFetching || installedAgents.isFetching}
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
              onRemove={mobileMedia.dismiss}
            />
          ) : null}
          {mobileMedia.exportNotice ||
          notice ||
          workspaceCommandError ||
          (mobileMedia.error && !compactViewport) ||
          skillLaunchBlocked ||
          skillCompositionChanged ||
          (skillDrift && selectedSkills.length) ||
          skillVersionUpdated ||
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
                  <ControlButton
                    htmlType="button"
                    className="sess-text-button"
                    onClick={mobileMedia.dismiss}
                  >
                    {interfaceCopy('关闭错误提示')}
                  </ControlButton>
                </StatusNotice>
              ) : null}
              {skillLaunchBlocked ? (
                <StatusNotice as="p" tone="error" className="sess-notice" role="alert">
                  {interfaceCopy('最多选择 8 项技能；请先移除部分选择，再重试添加。')}
                  <ControlButton
                    htmlType="button"
                    className="sess-text-button"
                    onClick={() => {
                      lastPrefillKey.current = undefined;
                      setSkillLaunchAttempt((attempt) => attempt + 1);
                    }}
                  >
                    {interfaceCopy('重试添加技能')}
                  </ControlButton>
                  <ControlButton
                    htmlType="button"
                    className="sess-text-button"
                    onClick={() => {
                      if (prefill?.oncePerNavigation)
                        consumeSessionLaunch(userIdRef.current, scope, prefill.key);
                      setPendingSkillLaunch(undefined);
                    }}
                  >
                    {interfaceCopy('不添加')}
                  </ControlButton>
                </StatusNotice>
              ) : null}
              {skillCompositionChanged ? (
                <StatusNotice as="p" tone="error" className="sess-notice" role="alert">
                  {interfaceCopy('已安装的技能组合发生变化，请更新选择。')}
                  {skillChoices
                    .filter((skill) =>
                      selectedSkills.some(
                        (pin) =>
                          (pin.storeInstallationId ?? pin.skillId) ===
                            (skill.storeInstallationId ?? skill.id) &&
                          !pin.storeInstallationRevisionId
                      )
                    )
                    .map((skill) => (
                      <ControlButton
                        key={skill.storeInstallationId ?? skill.id}
                        type="text"
                        disabled={skillSelecting}
                        onClick={() =>
                          void toggleSkill(skill.storeInstallationId ?? skill.id, true)
                        }
                      >
                        {interfaceCopy('更新选择')} · {skill.name}
                      </ControlButton>
                    ))}
                </StatusNotice>
              ) : null}
              {skillDrift && selectedSkills.length ? (
                <StatusNotice as="p" tone="warning" className="sess-notice" role="alert">
                  {interfaceCopy('所选技能暂不可用，请检查安装状态或移除后发送')}
                </StatusNotice>
              ) : null}
              {!skillDrift && skillVersionUpdated ? (
                <StatusNotice as="p" tone="info" className="sess-notice" data-tone="info">
                  {interfaceCopy(
                    selectedSkills.some((pin) => pin.storeInstallationRevisionId)
                      ? '技能已更新，固定选择保留所选版本。'
                      : '技能已更新，新任务使用当前安装版本。'
                  )}
                </StatusNotice>
              ) : null}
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
            remoteOptions={remoteSession ? peerOptions.props : undefined}
            remoteAttachments={remoteAttachmentsAllowed}
            features={{
              ...(preparingFresh || draftAdvice
                ? {
                    suggestions: false,
                    extensions: false,
                    files: false,
                    agents: false,
                    permission: false
                  }
                : {}),
              model: !preparingFresh && !externalProvider,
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
            agentsLoading={
              agents.isLoading ||
              registered.query.isLoading ||
              externalAgents.loading ||
              installedAgents.isLoading
            }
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
                        agents.data?.find((agent) => agent.id === agentId)?.name ??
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
                <SessionDocumentReferences
                  references={documentReferences}
                  disabled={session.submitting}
                  activeSelection={officeSelection}
                  onFocus={focusOfficeSelection}
                  onCompare={changeComparison}
                  onRemove={(reference) => {
                    if (documentReferences.length === 1 && reference.comparisonRole)
                      changeComparison();
                    setDocumentReferences((current) =>
                      current.filter(
                        (entry) => !sameOfficeSelection(entry.selection, reference.selection)
                      )
                    );
                  }}
                />
                {trackingOwner && !nativeHistory && (
                  <OfficeComparisonTracking
                    key={trackingOwner}
                    ownerKey={trackingOwner}
                    previewOpen={officePreviewOpen}
                    references={documentReferences}
                    disabled={session.submitting || locked || documentDraftScope !== operationScope}
                    canStage={
                      !value.trim() &&
                      !documentReferences.length &&
                      !attachments.length &&
                      !materialDraft &&
                      !editingQueued &&
                      !resourceReferences.length &&
                      !goalMode &&
                      !selectedPlugins.length &&
                      !agentId
                    }
                    onFocus={focusOfficeSelection}
                    onStage={(references) => {
                      setDocumentReferences(references);
                      addToDraft(comparisonReviewPrompt());
                    }}
                  />
                )}
                {documentReferences.length && agentId ? (
                  <ControlButton htmlType="button" onClick={() => onAgentChange?.(undefined)}>
                    {interfaceCopy('使用默认助手修改文档')}
                  </ControlButton>
                ) : null}
              </>
            }
            leadingChrome={
              <>
                {session.state.session?.nativeHistory?.state === 'unavailable' && (
                  <ControlButton
                    type="text"
                    title={interfaceCopy('原生会话记录读取失败，点击重新加载')}
                    onClick={() => void session.refresh()}
                  >
                    {interfaceCopy('重新加载会话记录')}
                  </ControlButton>
                )}
                {knowledgeOpen || knowledgeBaseIds.length ? (
                  <KnowledgeSourcePicker
                    value={knowledgeBaseIds}
                    onChange={setKnowledgeBaseIds}
                    open={knowledgeOpen}
                    onOpenChange={setKnowledgeOpen}
                    disabled={preparingFresh || !signedIn || Boolean(locked)}
                  />
                ) : null}
              </>
            }
            extensionActions={[
              ...(workspaceAction ? [workspaceAction] : []),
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
                : [skillGroup]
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
              !draftAdvice &&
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
              preparingFresh || draftAdvice || mobileMedia.unfinished ? undefined : handleFiles
            }
            attachments={attachments}
            onAttachmentPreview={setPreviewAttachment}
            onAttachmentRemove={removeAttachment}
            inputDisabled={inputDisabled}
            placeholder={
              preparingFresh
                ? interfaceCopy('正在准备新会话…')
                : draftAdvice
                  ? interfaceCopy('输入草稿修改要求…')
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
                        ? interfaceCopy('继续输入以追加到当前任务')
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
              draftAdvice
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
                        : externalProvider
                          ? interfaceCopy('外部智能体会话暂不支持压缩')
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
              creatorDeciding ||
              keeHandoffPending
            }
            submitDisabled={
              editingQueued
                ? !value.trim() || session.submitting || queueEditSubmitting || submitBlocked
                : !hasSendableContent ||
                  stopPending ||
                  keeHandoffPending ||
                  pickingFolder ||
                  draftModelUnavailable ||
                  (sendMode === 'advance' && fixedModelExpired) ||
                  skillLaunchBlocked ||
                  (sendMode === 'advance' && skillCompositionChanged) ||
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
            defaultModelLabel={
              externalProvider ? interfaceCopy('沿用智能体模型') : defaultModel.label
            }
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
              value: session.state.session?.agentDraftTarget
                ? 'ask'
                : externalProvider
                  ? 'execute'
                  : leading?.type === 'task-mode'
                    ? leading.mode
                    : standingTaskMode,
              unavailableModes: externalProvider
                ? {
                    ask: interfaceCopy('所选本地智能体暂不支持问答模式'),
                    plan: interfaceCopy('所选本地智能体暂不支持计划模式')
                  }
                : undefined,
              disabledReason: session.state.session?.agentDraftTarget
                ? interfaceCopy('草稿建议使用问答模式')
                : session.submitting
                  ? interfaceCopy('正在提交，请稍候')
                  : undefined,
              onChange: (taskMode) => {
                if (externalProvider) return;
                setGoalMode(false);
                retypeLeadingCommand(taskMode);
                switchTaskMode(taskMode);
                setExecutionOptions((current) => ({ ...current, taskMode }));
                setNotice(undefined);
              },
              goal: {
                active: goalMode || (leading?.type === 'goal' && !leading.control),
                disabledReason:
                  goalUnavailableReason ??
                  (externalProvider || nativeHistory
                    ? interfaceCopy('外部智能体会话暂不支持目标')
                    : documentReferences.length
                      ? interfaceCopy('文档修改选区请先单独发送')
                      : undefined),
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
              agentId && !isCreatorCommand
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
        ...(homeMentionsEnabled
          ? {
              pluginMentions: {
                loading: sessionPlugins.mentionsLoading,
                options: sessionPlugins.mentions.map((option) => ({
                  ...option,
                  disabled: inputDisabled || option.disabled,
                  onSelect: () => {
                    if (inputDisabled || option.disabled) return;
                    option.onSelect();
                    composerInput.current?.focus();
                  }
                }))
              }
            }
          : {}),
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
