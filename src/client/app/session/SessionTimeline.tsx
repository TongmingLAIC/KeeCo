import { isOlderArtifactVersion } from '../../shared/domain/artifactPayload';
import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Link, useInRouterContext, useLocation, useNavigate } from 'react-router-dom';
import { marketDetailOrigin } from '@keeco/components/advanced/market/MarketDetailBack';
import { monitorPackage } from '@keeco/plugins/monitor/public';
import { marketPluginsPath } from '@keeco/shared/menu/marketRoutes';
import { useSharedSessionLayout } from './SessionLayoutContext';
import { transcriptPolicy } from './sessionTranscriptPolicy';
import { DesktopSessionContext, MobileSessionActionsContext } from './SessionConversationPane';
import { MobileTurnHeading } from './MobileSessionActions';
import { AuthContext } from '@keeco/shared/auth/AuthContext';
import { isLocalOwner } from '@keeco/shared/auth/subject';
import { readHostBridge } from '@keeco/shared/host/hostBridge';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import { useOfficePreview } from '@keeco/plugins/documents/client/OfficePreview';
import { localFilesHref } from '../workspace/materialSections';
import { sessionPluginLifecycleSchema } from '@keeco/contracts';
import { discussionAuthor } from './discussionAuthor';
import {
  memberActivityRows,
  MemberJoinCard,
  type MemberActivityRow
} from './CollaborationActivity';
import { withMemberArrivals, type SessionAgentMember } from './memberConversation';
import { planSummary } from '@keeco/components/advanced/conversation/dsh/plan-summary';
import { ReasoningRow } from '@keeco/components/advanced/conversation/dsh/ReasoningRow';
import { DisclosureRow } from '@keeco/components/advanced/conversation/dsh/DisclosureRow';
import { useSessionDisclosure } from '@keeco/components/advanced/conversation/useSessionDisclosure';
import {
  providerFailure,
  toolRetryStopReason,
  knownFailureText,
  modelFailureText,
  isRunRecoveryFailure,
  sessionCapabilityRefusalText,
  toolFailureText
} from './executionFailure';
import {
  callFamily,
  decodeCallValue,
  officeArtifactReceipt,
  officeCallReceipt,
  officeFileName,
  record,
  savedPageMessages
} from './callPresentation';
import type { ApprovalRequest } from '../../shared/pluginUI/permissionControl';
import type { SessionTimelineEntry } from '@keeco/shared/pluginUI/session';
import { remoteSessionLink, useRemoteSession } from './SessionAccess';
import { PluginSurface } from '@keeco/components/advanced/PluginSurface';
import { sessionModelRouteSchema } from '@keeco/contracts';
import { ModelRoutingDecisionRow } from '@keeco/plugins/model-routing/client';
import type { DeliveryMedia } from './SessionMedia';
import { PluginDeliveryMessage } from './PluginDeliveryMessage';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useMobileForm } from '../../shared/hooks/useMobileForm';
import { GoalCompletion } from './GoalCompletion';
import { externalActivityName } from './callPresentation';
import { MessageActionButton } from '@keeco/components/advanced/MessageActionButton';
import { copyTextToClipboard } from '@keeco/components/basic';
import {
  Button as ActionButton,
  CopyButton as CopyTextButton
} from '@keeco/components/basic/Controls';
import {
  ConversationDisclosure as Disclosure,
  ConversationContentButton
} from '@keeco/components/advanced/ConversationContent';
/**
 * 统一 Session — SessionTimeline: the natural-alternation timeline (US10;
 * UX §5). Renders semantic items from the ONE session view store — user
 * user messages, agent replies with live preview fragments, calls (RunTree),
 * answered questions, artifacts, plans, surfaces and notices — never
 * a second message list. Scroll-follow stays pinned within 96px of the
 * bottom; anything further shows the 有新内容 affordance and never yanks the
 * reading anchor.
 */

import type { JSX, ReactNode } from 'react';
import type { ConnectionInteractionView, SessionResourceLink } from '@keeco/contracts';
import { placeSessionFiles, visibleSessionFiles, type TimelineFile } from './sessionTimelineFiles';

import {
  createContext,
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import {
  ConversationAssembler,
  ConversationRegistry,
  type ConversationDefinition,
  type ConversationNode
} from '@keeco/session/conversation';
import { ProcessNodeContent } from './ProcessNodeContent';
import { PluginProcessRow } from './PluginProcessRow';
import { ScheduledTaskCard, type ScheduledTaskView } from './ScheduledTaskCard';
import { sessionPluginRows, type SessionPluginRow } from './pluginSessionModel';
import {
  ArrowDown,
  CircleAlert,
  ChevronRight,
  Check,
  Copy,
  CornerUpLeft,
  ListTree,
  Link2,
  Split,
  ListChecks,
  Target,
  Loader2,
  Undo2
} from 'lucide-react';
import RunTree from './RunTree';
import SessionNavigation, { type SessionNavigationEntry } from './SessionNavigation';
import {
  parallelDelegations,
  presentCall,
  directCallChildren,
  hasPendingApproval
} from './callPresentation';
import ProcessDisclosure from './ProcessDisclosure';
import ConversationProcessFlow from './ConversationProcessFlow';
import { SessionUserBubble, SessionUserMessage } from './SessionUserBubble';
import {
  LiveElapsed,
  liveTaskStatus,
  ToolDraftCard,
  TurnLiveStatus,
  TurnTokenUsage,
  type TurnRuntimeSummary
} from './LiveActivity';
import {
  presentationEntries,
  assembleSessionConversation,
  conversationPreviewLayout,
  turnAgentProfile,
  liveRootRunId,
  liveModelActivity,
  runInputStartTimes,
  timeOf,
  type PresentationEntry,
  type TimelineEntry,
  type TurnEntry
} from './timelinePresentation';
import SurfaceRenderer from '../genui/SurfaceRenderer';
import { HostQuestionReply } from './dsh/HostQuestionReply';
import { QuestionResultSequence } from './QuestionResultSequence';
import { ApprovalResult } from '../genui/ApprovalResult';
import { callSummary, CallSummaries } from '../plugins/recordedCalls';
import { approvalResultStatus } from '../genui/approvalPresentation';
import SkillUpgradeItem from './SkillUpgradeItem';
import ReplyFeedback from './ReplyFeedback';
import { completedReplyRun } from './productTaskObservations';
import { goalStatusLabels, goalAttentionText } from './goalPresentation';
import { taskHandoffLabel, taskHandoffOf } from './taskHandoff';
import SessionMessageText from './SessionMessageText';
import { LinkReferenceContext, SessionLinkReference } from './SessionLinkReference';
import { agentVisibleText } from '../pages/agentVisibleText';
import { SessionAttachmentGroup } from './SessionAttachment';
import {
  SessionMessagePlugins,
  SessionMessageApplications
} from './applications/SessionMessageApplications';
import { ArtifactCard, MobileFileLine } from './ArtifactCard';
import { TurnProjectFiles, useTurnProjectFiles, type ProjectFileAction } from './TurnProjectFiles';
import type { OpenSessionArtifact } from './useOpenSessionArtifact';
import { SessionResourceName } from './SessionResourceName';
import { useStreamReveal } from './useStreamReveal';
import { observeMonitorReply } from '@keeco/shared/telemetry/monitorDelivery';
import { firstTimelineEdgeAfter } from './sessionScrollGeometry';
import type { UseSessionViewResult } from './useSessionView';
import {
  orderedItems,
  previewText,
  previewPhase,
  previewTail,
  type SessionViewState
} from './sessionReducer';
import type {
  SessionForkOriginView,
  SessionItemView,
  SessionSurfaceView,
  SessionView
} from './types';

/** `after` continues from a settled reply; `before` rewrites the message in a new session. */
export interface BranchFrom {
  inputSeq: number;
  placement: 'after' | 'before';
  text?: string;
}

interface SessionTimelineProps {
  deliveries?: readonly SessionResourceLink[] | undefined;
  /** Compact assistant entry: current exchange and results; full history remains in the main session. */
  presentation?: 'full' | 'assistant' | 'member';
  /** Participants whose admissions open a member conversation. */
  collaboration?:
    | { members: readonly SessionAgentMember[]; onOpen: (key: string, name: string) => void }
    | undefined;
  /** The host summarizes the running checklist in its status row, so a turn omits it. */
  hoistLivePlan?: boolean;
  /** An existing task that continues alongside the conversation; presentation only. */
  backgroundRunIds?: readonly string[];
  connectionRequests?: readonly ConnectionInteractionView[];
  supplementalEntries?: readonly SessionTimelineEntry[];
  processDefinitions?: readonly ConversationDefinition[];
  approvalsByItemId?: ReadonlyMap<string, readonly ApprovalRequest[]>;
  renderApprovalInteraction?: (approvals: readonly ApprovalRequest[]) => ReactNode;
  renderInteraction?: (itemId: string) => ReactNode;
  /** Whether plugins may show their own view below a call row. */
  callExtensions?: boolean;
  openBrowserResource?: (resourceId: string) => Promise<void>;
  agentProfile?: { name: string; avatarUrl?: string };
  scrollIntro?: ReactNode;
  children?: ReactNode;
  /** Renders the scroll hint and active run timer above the composer. */
  tail?: (
    scrollHint: ReactNode,
    runningTurn?: Pick<TurnEntry, 'key' | 'startedAt' | 'runStartedAt' | 'runIds'>
  ) => ReactNode;
  state: SessionViewState;
  draft: boolean;
  emptyMessage?: string | undefined;
  sessionKey?: string;
  bottomRequest?: number;
  outgoingMessage?: string | undefined;
  inheritedMessages?: SessionForkOriginView['messages'];
  showForkOrigin?: boolean;
  hasOlder?: boolean;
  loadingOlder?: boolean;
  olderHistoryFailed?: boolean;
  onLoadOlder?: UseSessionViewResult['loadOlder'];
  onSurfaceApplied: () => void;
  /** Opens a file in the artifact panel. */
  onOpenArtifact?: (resourceId: string, versionRef: string, mode?: 'snapshot') => void;
  onBranch?: (from: BranchFrom) => void;
  onRestore?: (inputSeq: number) => void;
  onReferenceLink?: (url: string) => void;
  restoring?: number;
  restoreDisabled?: boolean;
  /** The branch being created, as `${placement}:${inputSeq}`. */
  branching?: string;
  onOpenSession?: (sessionId: string) => void;
}

interface ItemPayload {
  callId?: string;
  title?: string;
  kind?: string;
  goalId?: string;
  attention?: import('@keeco/contracts').SessionGoalAttention | null;
  completion?: import('@keeco/contracts').SessionGoalCompletion | null;
  origin?: string;
  scheduledTask?: ScheduledTaskView;
  automationReply?: boolean;
  senderDevice?: unknown;
  runId?: string;
  enterpriseProvided?: boolean;
  decision?: { point: string; status: string };
  memory?: { callItemId: string };
  attachmentVersionIds?: string[];
  applications?: unknown;
  plugins?: unknown;
  pluginDelivery?: DeliveryMedia;
  applicationDelivery?: DeliveryMedia;
  /** The structured copy a plugin delivered beside its Markdown text. */
  document?: unknown;
  excerpt?: string;
  inputSeq?: number;
  rejected?: boolean;
  retrying?: boolean;
  sourceRevisionChanged?: boolean;
  collaborationSourcesChanged?: boolean;
  collaborationSourceRevisions?: {
    kind: 'project-file' | 'office-document';
    from: number;
    to: number;
  }[];
  reason?: string;
  summary?: string;
  objective?: string;
  steps?: { text: string; status: string }[];
  text?: string;
  outputLength?: number;
  reasoning?: string;
  reasoningSummary?: string;
  phase?: string;
  question?: string;
  answeredBy?: { id: string };
  answer?: string;
  surface?: SessionSurfaceView;
  surfaceId?: string;
  resourceId?: string;
  versionRef?: string;
  digest?: string;
  status?: string;
  skillUpgradeId?: string;
  failure?: { code?: string; message?: string; retryCount?: number } | null;
  lastEventType?: string;
  modelMessageProjection?: boolean;
  interrupted?: boolean;
  externalActivity?: { provider: string; evidence: string };
  truncated?: boolean;
  blocking?: string;
  stopEpoch?: number;
  // Delivery manifests (one stable item per manifest; partial receipts honest).
  manifestId?: string;
  items?: { resourceId: string; versionRef: string; digest: string }[];
  targets?: { targetId: string; kind: string; destination: string }[];
  receipts?: { targetId: string; outcome: string }[];
  // Resource notices: links and content relations.
  relation?: string;
  fromContentRef?: string;
  toContentRef?: string;
  staled?: boolean;
  linkId?: string;
  // @KeeBot 转交回执：来源会话里的轻卡片指向常驻主会话。
  homeSessionId?: string;
}

const payloadOf = (item: SessionItemView): ItemPayload =>
  (item.payload && typeof item.payload === 'object' ? item.payload : {}) as ItemPayload;

function retainsFailedWork(item: SessionItemView): boolean {
  const payload = payloadOf(item);
  if (
    payload.status !== 'failed' ||
    (payload.lastEventType !== 'run.settled' && !payload.modelMessageProjection)
  )
    return false;
  return isRunRecoveryFailure(payload) || !!modelFailureText(payload) || !knownFailureText(payload);
}

function isTaskBlockSettlement(item: SessionItemView, items: readonly SessionItemView[]) {
  const { status, lastEventType, failure, runId } = payloadOf(item);
  if (status !== 'failed' || lastEventType !== 'run.settled' || !runId) return false;
  if (failure?.code === 'task_blocked') return true;
  if (failure?.code !== 'bridge_settled_failed') return false;
  // Older bridge records used a generic code for both a reported block and an
  // execution fault. Match the block against the recorded summary.
  return items.some((candidate) => {
    if (candidate.kind !== 'call' || payloadOf(candidate).runId !== runId) return false;
    const call = presentCall(candidate.payload);
    const result = record(call.output);
    return (
      call.identity === 'agent.finish' &&
      call.status === 'succeeded' &&
      result?.status === 'blocked' &&
      typeof result.summary === 'string' &&
      (!failure.message || failure.message.trim() === result.summary.trim())
    );
  });
}

function RetainedFailureNotice({ item }: { item: SessionItemView }) {
  const payload = payloadOf(item);
  if (isRunRecoveryFailure(payload)) return <FailureMessage item={item} />;
  const description = modelFailureText(payload) ?? interfaceCopy('这次回复未完成');
  const code = providerFailure(payload)?.code;
  const retryCount = payload.failure?.retryCount;
  const exhausted = retryCount && code !== 'provider_quota_exceeded';
  return (
    <div
      className={exhausted ? 'sess-model-error sess-model-status' : 'sess-model-error'}
      role="status"
    >
      <CircleAlert size={14} strokeWidth={1.7} aria-hidden />
      <span>
        {description}
        {retryCount && code === 'connected_model_unavailable'
          ? ` ${interfaceCopy('已自动重试 {{v0}} 次。', { v0: retryCount })}`
          : null}
      </span>
    </div>
  );
}

function FailureMessage({
  item,
  items
}: {
  item: SessionItemView;
  items?: readonly SessionItemView[];
}): JSX.Element {
  useInterfaceLanguage();
  const [copyFailed, setCopyFailed] = useState(false);
  const remote = useRemoteSession();
  const viewer = useContext(AuthContext)?.user;
  const payload = payloadOf(item);
  const recovery = isRunRecoveryFailure(payload);
  const toolRecovery = !recovery && toolRetryStopReason(payload);
  const failedItem =
    toolRecovery && payload.runId
      ? items?.findLast((candidate) => {
          if (candidate.kind !== 'call' || payloadOf(candidate).runId !== payload.runId)
            return false;
          const call = presentCall(candidate.payload);
          return call.category !== 'model' && call.status === 'failed';
        })
      : undefined;
  const failedCall = failedItem ? presentCall(failedItem.payload) : undefined;
  const toolReason =
    failedCall &&
    (failedCall.publicFailure ?? toolFailureText(failedCall.error, failedCall.failureCode));
  const reason = toolReason ?? knownFailureText(payload);
  const description =
    failedCall && !failedCall.localFileAction && reason
      ? interfaceCopy('{{v0}} · {{v1}}', { v0: failedCall.label, v1: reason })
      : (reason ?? interfaceCopy('这次回复未完成'));
  const title =
    toolRecovery && !failedCall?.localFileAction ? interfaceCopy('操作重试已停止') : undefined;
  const code = recovery
    ? payload.failure?.code
    : (failedCall?.failureCode ?? providerFailure(payload)?.code ?? payload.failure?.code);
  const diagnostic = [
    interfaceCopy('错误标识：{{v0}}', {
      v0: code && /^[a-zA-Z0-9_.:-]{1,100}$/.test(code) ? code : interfaceCopy('未记录')
    }),
    ...(payload.runId ? [interfaceCopy('运行 ID：{{v0}}', { v0: payload.runId })] : [])
  ].join('\n');
  const copyButton = (
    <CopyTextButton
      className="sess-failure-copy"
      value={`${description}\n${diagnostic}`}
      onCopied={() => setCopyFailed(false)}
      onCopyError={() => setCopyFailed(true)}
    >
      {copyFailed ? interfaceCopy('复制失败，再试一次') : interfaceCopy('复制问题信息')}
    </CopyTextButton>
  );
  return (
    <div className="sess-failure">
      <div role="status" className="sess-failure-content">
        <div className="sess-failure-heading">
          <CircleAlert size={16} strokeWidth={1.7} aria-hidden />
          <span>{title ?? description}</span>
        </div>
        {title && <p className="sess-failure-description">{description}</p>}
      </div>
      {failedCall?.localFileAction &&
      !remote &&
      isLocalOwner(viewer) &&
      readHostBridge()?.localFiles ? (
        <p className="sess-failure-description">
          <Link to={localFilesHref}>{interfaceCopy(failedCall.localFileAction)}</Link>
        </p>
      ) : null}
      {recovery || failedCall?.localFileAction ? (
        <Disclosure className="sess-failure-details">
          <Disclosure.Summary>{interfaceCopy('问题详情')}</Disclosure.Summary>
          <p className="sess-failure-diagnostic">{diagnostic}</p>
          {copyButton}
        </Disclosure>
      ) : (
        copyButton
      )}
    </div>
  );
}

const messageTextOf = (item: SessionItemView): string | undefined =>
  payloadOf(item).origin === 'goal-continuation'
    ? interfaceCopy('目标自动续行')
    : payloadOf(item).origin === 'scheduled-task'
      ? interfaceCopy('定时任务「{{v0}}」已触发', {
          v0: payloadOf(item).scheduledTask?.name ?? ''
        })
      : (payloadOf(item).text ?? payloadOf(item).excerpt);

function CopyButton({
  text,
  label,
  icon = <Copy size={14} aria-hidden />
}: {
  text: string;
  label: string;
  icon?: ReactNode;
}): JSX.Element {
  useInterfaceLanguage();
  const [copied, setCopied] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (copied === 'idle') return;
    const timer = setTimeout(() => setCopied('idle'), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  const name =
    copied === 'copied'
      ? interfaceCopy('已复制')
      : copied === 'failed'
        ? interfaceCopy('复制失败')
        : label;
  return (
    <MessageActionButton
      htmlType="button"
      aria-label={name}
      title={name}
      data-state={copied}
      onClick={async () => {
        try {
          if (!(await copyTextToClipboard(text))) throw new Error(interfaceCopy('复制失败'));
          setCopied('copied');
        } catch {
          setCopied('failed');
        }
      }}
    >
      {copied === 'copied' ? <Check size={14} aria-hidden /> : icon}
    </MessageActionButton>
  );
}

function messageSourceHref(search: string, itemId: string): string {
  const params = new URLSearchParams(search);
  params.delete('highlightResource');
  params.delete('highlightVersion');
  params.set('highlightItem', itemId);
  return '?' + params.toString();
}

const ViewerDeviceContext = createContext<string | undefined>(undefined);

function UserMessageItem({
  item,
  text,
  actions
}: {
  item?: SessionItemView;
  text?: string;
  actions?: ReactNode;
}): JSX.Element {
  useInterfaceLanguage();
  const payload = item ? payloadOf(item) : {};
  const author = discussionAuthor(item);
  const viewer = useContext(AuthContext)?.user;
  const remoteSession = useRemoteSession();
  const viewerDeviceId = useContext(ViewerDeviceContext);
  const authorId = author?.id ?? item?.requestedExecution?.actorId;
  // A paired host can accept inputs under its own local principal.
  const fromPeer = !!viewer && !!authorId && authorId !== viewer.id && (!!author || !remoteSession);
  const name =
    author?.name?.trim() ||
    (fromPeer || author ? interfaceCopy(authorId === viewer?.id ? '你' : '成员') : undefined);
  const sender = record(payload.senderDevice);
  const deviceLabel =
    viewerDeviceId &&
    typeof sender?.id === 'string' &&
    sender.id.trim() &&
    sender.id !== viewerDeviceId &&
    typeof sender.label === 'string'
      ? sender.label.trim()
      : undefined;
  if (payload.origin === 'goal-continuation')
    return (
      <p className="sess-notice-item" data-kind="goal-continuation">
        {payload.rejected ? interfaceCopy('目标续行未执行') : interfaceCopy('目标自动续行')}
      </p>
    );
  if (payload.origin === 'task-handoff')
    return (
      <p className="sess-notice-item" data-kind="task-handoff">
        {payload.rejected ? interfaceCopy('方案制定未执行') : interfaceCopy('按助手建议制定方案')}
      </p>
    );
  if (payload.origin === 'scheduled-task')
    return (
      <ScheduledTaskCard
        task={payload.scheduledTask ?? {}}
        note={payload.text ?? payload.excerpt}
        rejected={payload.rejected}
      />
    );
  return (
    <SessionUserMessage itemId={item?.itemId} actions={actions} fromPeer={fromPeer}>
      <SessionMessagePlugins value={payload.plugins} />
      <SessionMessageApplications value={payload.applications} />
      {Array.isArray(payload.attachmentVersionIds) && payload.attachmentVersionIds.length ? (
        <SessionAttachmentGroup
          ids={payload.attachmentVersionIds.filter((id) => typeof id === 'string')}
        />
      ) : null}
      <SessionUserBubble>
        {(name || deviceLabel || author?.relation) && (
          <div className="sess-user-byline">
            {name && <span>{name}</span>}
            {deviceLabel && <span>{interfaceCopy('来自{{v0}}', { v0: deviceLabel })}</span>}
            {author?.relation && (
              <a
                href={messageSourceHref(window.location.search, 'input:' + author.relation.inputId)}
              >
                {author.relation.kind === 'review'
                  ? interfaceCopy('受托核对的原发言')
                  : author.relation.kind === 'correction'
                    ? interfaceCopy('更正原发言')
                    : interfaceCopy('回应原发言')}
              </a>
            )}
          </div>
        )}
        {text ??
          (item ? messageTextOf(item) : undefined) ??
          interfaceCopy('输入 #{{v0}}', { v0: payload.inputSeq ?? '—' })}
      </SessionUserBubble>
      {payload.rejected ? (
        <StatusNotice
          as="span"
          tone={
            payload.reason === 'discussion_reference_changed'
              ? 'info'
              : payload.reason === 'steer_not_supported'
                ? 'warning'
                : 'info'
          }
          className="sess-item-flag"
          role="note"
        >
          {payload.reason === 'discussion_reference_changed'
            ? '原发言或参与方已变化，请重新选择核对内容。'
            : payload.reason === 'steer_not_supported'
              ? interfaceCopy('当前执行流程无法在运行中接收补充。请将这条消息排入下一轮。')
              : (sessionCapabilityRefusalText(payload.reason) ?? interfaceCopy('该输入未被接纳'))}
        </StatusNotice>
      ) : null}
      {payload.sourceRevisionChanged || payload.collaborationSourcesChanged ? (
        <StatusNotice as="span" tone="info" className="sess-item-flag" role="status">
          {payload.collaborationSourcesChanged
            ? interfaceCopy('协作资料已更新，受影响的步骤将自动重算。')
            : interfaceCopy('项目文件已更新，本轮将按最新版本继续。')}
          {payload.collaborationSourceRevisions?.map((change, index) => (
            <span key={index}>
              {' '}
              {change.kind === 'project-file'
                ? interfaceCopy('项目文件')
                : interfaceCopy('Office 文档')}{' '}
              v{change.from} → v{change.to}
            </span>
          ))}
        </StatusNotice>
      ) : null}
      {payload.retrying && !payload.rejected ? (
        <StatusNotice as="span" tone="warning" className="sess-item-flag" role="status">
          {interfaceCopy('服务暂时不可用，消息已保留，正在等待重试。')}
        </StatusNotice>
      ) : null}
    </SessionUserMessage>
  );
}

/**
 * One question and everything that answers it. While the question has
 * scrolled away and no user message is visible, a copy stays at the top of
 * the round: three lines at most, further lines covered by a fade.
 */
function TimelineRound({
  anchor,
  head,
  showPin,
  children
}: {
  anchor: string;
  head?: { item?: SessionItemView; text?: string; actions?: ReactNode; undo?: ReactNode };
  showPin: boolean;
  children: ReactNode;
}): JSX.Element {
  useInterfaceLanguage();
  const messageRef = useRef<HTMLDivElement>(null);
  const pinTextRef = useRef<HTMLSpanElement>(null);
  const [overflow, setOverflow] = useState(false);
  const text = head?.text ?? (head?.item ? messageTextOf(head.item) : undefined);
  useLayoutEffect(() => {
    const node = pinTextRef.current;
    if (!showPin || !node) {
      setOverflow(false);
      return;
    }
    const measure = () => setOverflow(node.scrollHeight > node.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [showPin, text]);
  return (
    <section className="sess-round" data-timeline-anchor={anchor}>
      {head && text ? (
        <div className="sess-round-pin">
          {showPin ? (
            <div className="sess-round-pin-frame">
              <div className="sess-round-pin-card" data-overflow={overflow || undefined}>
                <ConversationContentButton
                  kind="pinned-message"
                  className="sess-round-pin-bar"
                  title={interfaceCopy('回到这条消息')}
                  aria-label={interfaceCopy('回到这条消息：{{v0}}', { v0: text })}
                  onClick={() =>
                    messageRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
                  }
                >
                  <span className="sess-round-pin-text" ref={pinTextRef}>
                    {text}
                  </span>
                </ConversationContentButton>
                {overflow ? <span className="sess-round-pin-mask" aria-hidden /> : null}
                {head.undo ? <div className="sess-round-pin-undo">{head.undo}</div> : null}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
      {head ? (
        <div className="sess-round-question" ref={messageRef}>
          <UserMessageItem item={head.item} text={head.text} actions={head.actions} />
        </div>
      ) : null}
      {children}
    </section>
  );
}

/** The boundary between inherited messages and this session's own conversation. */
function ForkOrigin({
  origin,
  onOpenSession
}: {
  origin: NonNullable<SessionView['forkOrigin']>;
  onOpenSession?: (sessionId: string) => void;
}): JSX.Element {
  useInterfaceLanguage();
  const source = origin.sourceSessionId;
  const name = origin.sourceTitle?.trim() || interfaceCopy('未命名会话');
  return (
    <div className="sess-fork-origin" role="separator" aria-label={interfaceCopy('分支来源')}>
      <span>
        {interfaceCopy('分支来自')}{' '}
        {source && onOpenSession ? (
          <ConversationContentButton
            kind="source-link"
            className="sess-fork-origin-source"
            onClick={() => onOpenSession(source)}
            title={name}
          >
            {name}
          </ConversationContentButton>
        ) : source ? (
          name
        ) : (
          interfaceCopy('一个你无法查看的会话')
        )}
      </span>
    </div>
  );
}

/** Animate only this bubble while the conversation and the reader's scroll position stay stable. */
const StreamingAgentMessage = memo(function StreamingAgentMessage({
  sessionId,
  runId,
  reasoningKey,
  attentionSources,
  text,
  epoch,
  summary,
  tail,
  phase
}: {
  sessionId: string | undefined;
  runId: string | undefined;
  reasoningKey: string;
  attentionSources: boolean;
  text: string;
  epoch: string;
  summary: string;
  tail: string;
  phase: ReturnType<typeof previewPhase>;
}) {
  const targets = useMemo(() => ({ message: { text, epoch } }), [text, epoch]);
  const fragment = useStreamReveal(targets).message?.text;
  const hasText = Boolean(fragment);
  useEffect(
    () => (hasText ? observeMonitorReply(sessionId, runId) : undefined),
    [sessionId, runId, hasText]
  );
  return fragment || summary || phase === 'recovering' ? (
    <AgentMessageItem
      preview={fragment ?? ''}
      attentionSources={attentionSources}
      summaryPreview={summary}
      partialText={tail}
      phase={phase}
      reasoningKey={reasoningKey}
    />
  ) : null;
});

function useKeepProcessHistory() {
  const desktop = useContext(DesktopSessionContext);
  const mobile = useContext(MobileSessionActionsContext);
  return desktop || !!mobile;
}

function AgentMessageItem({
  item,
  deliveredFileIds,
  projectFileAction,
  text: savedText,
  memberReport = false,
  attentionSources = false,
  compactFailure = false,
  preview,
  summaryPreview,
  partialText,
  reasoningKey,
  pageLabel,
  phase,
  actions
}: {
  item?: SessionItemView;
  deliveredFileIds?: readonly string[] | undefined;
  projectFileAction?: ProjectFileAction | undefined;
  text?: string;
  compactFailure?: boolean;
  memberReport?: boolean;
  attentionSources?: boolean;
  preview?: string;
  summaryPreview?: string;
  partialText?: string;
  reasoningKey?: string;
  pageLabel?: string | undefined;
  phase?: ReturnType<typeof previewPhase>;
  actions?: ReactNode;
}): JSX.Element {
  useInterfaceLanguage();
  const payload = item ? payloadOf(item) : {};
  const keepProcessHistory = useKeepProcessHistory();
  const text = savedText ?? preview ?? payload.text ?? payload.summary;
  const hasReply = !!item && !!text && !memberReport && item.kind === 'agent_message';
  useEffect(
    () => (hasReply ? observeMonitorReply(item?.sessionId, payload.runId) : undefined),
    [item?.sessionId, payload.runId, hasReply]
  );
  const streaming =
    (preview !== undefined && phase === 'streaming') ||
    (!!payload.externalActivity && payload.status === 'running');
  // Each thinking block keeps its own reading choice; the surrounding turn's
  // disclosure never expands it.
  const [reasoningOpen, setReasoningOpen] = useSessionDisclosure(
    reasoningKey ?? JSON.stringify([item?.sessionId, 'reasoning', item?.itemId]),
    false
  );
  if (payload.origin === 'goal-continuation')
    return (
      <p className="sess-notice-item" data-kind="goal-continuation">
        {payload.rejected ? interfaceCopy('目标续行未执行') : interfaceCopy('目标自动续行')}
      </p>
    );
  if (payload.origin === 'task-handoff')
    return (
      <p className="sess-notice-item" data-kind="task-handoff">
        {payload.rejected ? interfaceCopy('方案制定未执行') : interfaceCopy('按助手建议制定方案')}
      </p>
    );
  // External adapters publish protocol-designated summaries. Old native
  // projections can still contain provider-private reasoning.
  const reasoning =
    summaryPreview ??
    payload.reasoningSummary ??
    (payload.externalActivity ? payload.reasoning : undefined);
  const previewNotice =
    phase === 'recovering'
      ? '实时预览不完整。'
      : phase === 'uncertain'
        ? '结果待核对，以上为未确认内容。'
        : phase === 'interrupted'
          ? '输出已中断，以上为未确认内容。'
          : phase === 'offline'
            ? '连接已断开，重新连接后核对内容。'
            : null;
  const showUnknown = !!payload.externalActivity && payload.status === 'unknown';
  const showInterrupted = !!payload.interrupted && !compactFailure && !showUnknown;
  const hasStatusFlags =
    showUnknown ||
    showInterrupted ||
    !!payload.truncated ||
    (preview !== undefined && previewNotice !== null);
  const statusFlags = (
    <>
      {showUnknown ? (
        <span className="sess-item-flag" role="note">
          {interfaceCopy('结果待核对，以上为已保存的部分内容。')}
        </span>
      ) : null}
      {showInterrupted ? (
        <span className="sess-item-flag" role="note">
          {payload.status === 'canceled' || payload.status === 'cancelled'
            ? interfaceCopy('已停止，以上为部分内容。')
            : interfaceCopy('回复中断，以上为部分内容。')}
        </span>
      ) : null}
      {payload.truncated ? (
        <span className="sess-item-flag" role="note">
          {interfaceCopy('内容超出展示上限，记录不完整。')}
        </span>
      ) : null}
      {preview !== undefined && previewNotice ? (
        <span className="sess-item-flag" role="note">
          {interfaceCopy(previewNotice)}
        </span>
      ) : null}
    </>
  );
  // A contentless external activity keeps its status flags; only a message
  // with nothing to show at all stays hidden.
  if (payload.externalActivity && !String(text ?? '').trim() && !String(reasoning ?? '').trim())
    return hasStatusFlags ? (
      <div className="sess-message" data-role="agent" data-item-id={item ? item.itemId : undefined}>
        {statusFlags}
        {actions}
      </div>
    ) : (
      <></>
    );
  return (
    <div className="sess-message" data-role="agent" data-item-id={item ? item.itemId : undefined}>
      {reasoning &&
      (!compactFailure ||
        ((keepProcessHistory || payload.interrupted) && payload.reasoningSummary)) ? (
        <ReasoningRow
          text={reasoning.trim() === String(text ?? '').trim() ? '' : reasoning}
          title={interfaceCopy('思考')}
          running={streaming && !String(text ?? '').trim()}
          settledPreview={transcriptPolicy.settledReasoningPreview}
          expanded={reasoningOpen}
          onToggle={() => setReasoningOpen(!reasoningOpen)}
        >
          <SessionMessageText text={reasoning} streaming={streaming} />
        </ReasoningRow>
      ) : null}
      <div className="sess-message-bubble">
        {text && pageLabel && payload.phase !== 'final_answer' ? (
          <Disclosure className="sess-reasoning" open>
            <Disclosure.Summary>{pageLabel}</Disclosure.Summary>
            <SessionMessageText text={text} attentionSources={attentionSources} />
          </Disclosure>
        ) : text ? (
          <SessionMessageText
            text={text}
            attentionSources={attentionSources}
            deliveredFileIds={deliveredFileIds}
            projectFileAction={projectFileAction}
            memberReport={memberReport}
            streaming={streaming}
            finalAnswer={payload.phase === 'final_answer'}
          />
        ) : reasoning || preview !== undefined ? null : payload.status === 'failed' ? (
          knownFailureText(payload)
        ) : payload.status === 'canceled' || payload.status === 'cancelled' ? (
          interfaceCopy('已停止。')
        ) : null}
        {phase === 'recovering' && partialText ? (
          <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>…{partialText}</div>
        ) : null}
      </div>
      {statusFlags}
      {actions}
    </div>
  );
}

function OriginalRequestLink({ itemId, search }: { itemId: string; search: string }) {
  return (
    <MessageActionButton
      href={messageSourceHref(search, itemId)}
      aria-label={interfaceCopy('查看原始请求')}
    >
      <CornerUpLeft size={14} aria-hidden />
    </MessageActionButton>
  );
}

function RoutedOriginalRequestLink({ itemId }: { itemId: string }) {
  const { search } = useLocation();
  return <OriginalRequestLink itemId={itemId} search={search} />;
}

function ReplyLinkActions({
  reply,
  request
}: {
  reply: SessionItemView;
  request: SessionItemView | undefined;
}) {
  useInterfaceLanguage();
  const routed = useInRouterContext();
  const remote = useRemoteSession();
  const permalink = new URL(
    remote ? remoteSessionLink(remote) : '/session/' + encodeURIComponent(reply.sessionId),
    window.location.origin
  );
  permalink.searchParams.set('highlightItem', reply.itemId);
  return (
    <>
      <CopyButton
        text={permalink.href}
        label={interfaceCopy('复制答复链接')}
        icon={<Link2 size={14} aria-hidden />}
      />
      {request &&
        (routed ? (
          <RoutedOriginalRequestLink itemId={request.itemId} />
        ) : (
          <OriginalRequestLink itemId={request.itemId} search={window.location.search} />
        ))}
    </>
  );
}

const PLAN_STATUS: Record<string, string> = {
  get completed() {
    return interfaceCopy('已完成');
  },
  get in_progress() {
    return interfaceCopy('进行中');
  }
};

/** `live`: the plan of the running turn, kept above its status line. */
function PlanItem({
  item,
  live,
  completedOnly = false
}: {
  item: SessionItemView;
  live?: boolean;
  completedOnly?: boolean;
}): JSX.Element {
  useInterfaceLanguage();
  const compact = useMobileForm();
  const payload = payloadOf(item);
  const [expanded, setExpanded] = useState(false);
  // The plan's summary bar never slides backward: appending steps lowers the
  // done/total ratio, so the rendered width holds the highest ratio seen.
  const summaryPeakRef = useRef(0);
  if (payload.goalId)
    return (
      <section
        className="sess-plan"
        data-status={payload.status ?? 'active'}
        aria-label={interfaceCopy('目标')}
      >
        <div className="sess-plan-head">
          <Target size={15} aria-hidden />
          <strong>{interfaceCopy('目标')}</strong>
          <span className="sess-plan-progress">
            {payload.status === 'complete' && payload.completion?.kind === 'agent_reported'
              ? interfaceCopy('智能体报告完成')
              : payload.status === 'paused' && goalAttentionText(payload.attention)
                ? interfaceCopy('等待处理')
                : (goalStatusLabels[payload.status as keyof typeof goalStatusLabels] ??
                  interfaceCopy('状态待更新'))}
          </span>
        </div>
        {payload.status === 'complete' ? <GoalCompletion completion={payload.completion} /> : null}
        {payload.objective ? <p className="sess-plan-objective">{payload.objective}</p> : null}
        {payload.status === 'paused' && goalAttentionText(payload.attention) ? (
          <p className="sess-goal-attention">
            {goalAttentionText(payload.attention)}{' '}
            {interfaceCopy(
              compact
                ? ' 在“工具 → 更多工具 → 目标与续行”中重试。'
                : ' 在“打开工作区 → 更多工具 → 目标与续行”中重试。'
            )}
          </p>
        ) : null}
      </section>
    );
  const steps = payload.steps ?? [];
  const summary = planSummary(steps.map((step) => ({ content: step.text, status: step.status })));
  if (steps.length > 0) {
    const ratio = summary.done / steps.length;
    if (ratio > summaryPeakRef.current) summaryPeakRef.current = ratio;
  }
  const visibleSteps = completedOnly ? steps.filter((step) => step.status === 'completed') : steps;
  const summaryText = completedOnly ? visibleSteps.at(-1)?.text : summary.activeContent;
  const objective = payload.text ?? payload.objective ?? payload.summary;
  return (
    <section
      className="sess-plan"
      data-status={payload.status ?? 'active'}
      data-live={live || undefined}
      aria-label={interfaceCopy('计划')}
    >
      <DisclosureRow
        className="sess-dsh"
        icon={<ListChecks size={15} aria-hidden />}
        title={interfaceCopy('计划')}
        ariaLabel={interfaceCopy('计划')}
        open={expanded}
        expandable
        expandOnRowClick
        keepContentWhenOpen
        onToggle={() => setExpanded(!expanded)}
        contentLayoutClassName="sess-dsh-tool-content"
        collapsedContent={
          <span className="sess-plan-summary">
            {steps.length > 0 && (
              <span className="sess-plan-summary-bar" aria-hidden="true">
                <i style={{ width: `${summaryPeakRef.current * 100}%` }} />
              </span>
            )}
            {steps.length > 0 && (
              <span>
                {summary.done}/{steps.length}
              </span>
            )}
            {!expanded && summaryText && (
              <span className="sess-plan-summary-text">
                {summaryText}
                {!completedOnly && summary.activeExtra ? ` +${summary.activeExtra}` : ''}
              </span>
            )}
          </span>
        }
      />
      {expanded && objective ? <p className="sess-plan-objective">{objective}</p> : null}
      {payload.externalActivity ? (
        <p className="sess-notice-item">
          {externalActivityName(payload)} {interfaceCopy(' 报告的步骤')}
          {payload.status === 'unknown'
            ? interfaceCopy(' · 当前进度待核对')
            : payload.status === 'canceled' || payload.status === 'cancelled'
              ? interfaceCopy(' · 已停止')
              : payload.status === 'failed'
                ? interfaceCopy(' · 本轮未完成')
                : ''}
        </p>
      ) : null}
      {expanded && visibleSteps.length ? (
        <ol className="sess-plan-steps">
          {visibleSteps.map((step, index) => (
            <li key={index} data-status={step.status}>
              <span className="sess-plan-mark" aria-hidden>
                {step.status === 'completed' ? (
                  <Check size={11} strokeWidth={2.5} />
                ) : step.status === 'in_progress' && live ? (
                  <Loader2 size={11} strokeWidth={2.5} className="sess-spinner" />
                ) : null}
              </span>
              <span className="sess-sr-only">
                {PLAN_STATUS[step.status] ?? interfaceCopy('待处理')}
              </span>
              <span className="sess-plan-text">{step.text}</span>
            </li>
          ))}
        </ol>
      ) : null}
    </section>
  );
}

type LocalOfficeSave = {
  documentId: string;
  name: string;
  versionRef: string;
  sizeBytes?: number;
};

function LocalOfficeFile({
  documentId,
  name,
  sizeBytes,
  list
}: LocalOfficeSave & { list: boolean }) {
  const office = useOfficePreview();
  const mobile = !!useContext(MobileSessionActionsContext);
  if (!office.officeWorkspaceAvailable) return null;
  return (
    <li>
      <ConversationContentButton
        kind="file"
        compact={list}
        className="sess-file-card"
        aria-label={interfaceCopy('打开文件 {{v0}}', { v0: name })}
        onClick={() => void office.openOfficePreview({ documentId, name })}
      >
        {mobile ? (
          <MobileFileLine name={name} sizeBytes={sizeBytes} canOpen />
        ) : (
          <span className="sess-file-line">
            <FileTypeIcon name={name} size={24} />
            <span className="sess-file-text">
              <span className="sess-file-name">{name}</span>
            </span>
            <ChevronRight size={15} className="sess-file-chevron" aria-hidden />
          </span>
        )}
      </ConversationContentButton>
    </li>
  );
}

/** One ordered process per turn, followed by its final answer. */
function AgentTurn({
  turn,
  renderEntry,
  state,
  items,
  actions,
  profile,
  toolPreviews,
  projectId,
  openProjectReceipt,
  localOfficeReceipts,
  onOpenArtifact,
  runtime,
  background = false,
  compact = false,
  hoistLivePlan = false,
  keepOpen = false,
  showInlineProgress = true
}: {
  compact?: boolean;
  background?: boolean;
  hoistLivePlan?: boolean;
  keepOpen?: boolean;
  showInlineProgress?: boolean;
  profile?: { name: string; avatarUrl?: string };
  toolPreviews?: ReadonlySet<string>;
  runtime?: TurnRuntimeSummary | undefined;
  turn: TurnEntry;
  renderEntry: (
    entry: TimelineEntry,
    projectFileAction?: ProjectFileAction,
    linksInTurnActions?: boolean
  ) => JSX.Element | null;
  projectId?: string | null | undefined;
  openProjectReceipt?: OpenSessionArtifact | undefined;
  localOfficeReceipts?: ReadonlyMap<string, LocalOfficeSave>;
  onOpenArtifact?: OpenSessionArtifact | undefined;
  state: SessionViewState;
  items: readonly SessionItemView[];
  actions?: ReactNode;
}): JSX.Element {
  const language = useInterfaceLanguage();
  const desktop = useContext(DesktopSessionContext);
  const onMobileActions = useContext(MobileSessionActionsContext);
  const incomplete = turn.incomplete;
  const entries = incomplete?.steps ?? turn.process?.entries ?? turn.inline;
  const summaries = useMemo(() => {
    const roots = entries.flatMap((entry) =>
      entry.kind === 'item' && entry.item.kind === 'call' ? [entry.item] : []
    );
    return new Map(
      callFamily(roots, items).flatMap((item) => {
        const result = callSummary(item, language);
        return result ? [[item.itemId, result] as const] : [];
      })
    );
  }, [entries, items, language]);
  const fileAction = useTurnProjectFiles(projectId, turn.projectFiles, openProjectReceipt);
  const artifacts: Pick<SessionItemView, 'itemId' | 'sessionId' | 'payload'>[] = turn.files.flatMap(
    (entry) => (entry.kind === 'item' && entry.item.kind === 'artifact_version' ? [entry.item] : [])
  );
  for (const file of turn.linkedFiles ?? []) {
    const i = artifacts.findIndex((item) => record(item.payload)?.resourceId === file.resourceId);
    const linked = { itemId: 'resource:' + file.linkId, sessionId: file.sessionId, payload: file };
    if (i < 0) artifacts.push(linked);
    else if (!isOlderArtifactVersion(file.versionRef, record(artifacts[i]!.payload)?.versionRef))
      artifacts[i] = linked;
  }
  const documents = useMemo(() => {
    if (!localOfficeReceipts?.size) return [];
    const latest = new Map<string, LocalOfficeSave>();
    for (const entry of turn.process?.entries ?? []) {
      if (entry.kind !== 'item' || entry.item.sessionId !== state.session?.id) continue;
      const saved = localOfficeReceipts.get(entry.item.itemId);
      if (
        !saved ||
        isOlderArtifactVersion(saved.versionRef, latest.get(saved.documentId)?.versionRef)
      )
        continue;
      latest.set(saved.documentId, saved);
    }
    return [...latest.values()];
  }, [turn.process?.entries, localOfficeReceipts, state.session?.id]);
  const fileCount =
    artifacts.length + documents.length + (fileAction ? (turn.projectFiles?.length ?? 0) : 0);
  const fileList = fileCount > 5;
  const renderStep = (entry: TimelineEntry) => {
    if (entry.kind === 'item' && entry.item.kind === 'plan') {
      // Only the running checklist moves to the status row; a settled one stays as the record.
      return hoistLivePlan && entry === turn.plan ? null : (
        <PlanItem
          key={entry.item.itemId}
          item={entry.item}
          live={entry === turn.plan}
          completedOnly={!!incomplete}
        />
      );
    }
    if (entry === turn.answer)
      return renderEntry(entry, fileAction, !compact && !incomplete && !turn.running);
    return renderEntry(entry);
  };
  const showProcess = !compact || turn.process?.attention;
  const live = turn.live ?? ({ kind: 'running' } as const);
  const liveStatus = turn.running && (
    <TurnLiveStatus
      compact
      showProgress={showInlineProgress}
      live={live}
      startedAt={turn.runStartedAt ?? turn.startedAt}
      runIds={turn.runIds}
      runtime={runtime ?? EMPTY_TURN_RUNTIME}
      state={state}
      items={items}
    />
  );
  const groupActivity =
    liveStatus && showInlineProgress && turn.live?.kind === 'tool' && showProcess
      ? {
          itemId: turn.live.itemId,
          indicator: (
            <>
              <span className="sess-live-dot" aria-hidden />
              <LiveElapsed startedAt={turn.runStartedAt ?? turn.startedAt} />
            </>
          ),
          fallback: liveStatus
        }
      : undefined;
  const heading = !compact && !background && profile?.name ? profile : undefined;
  const content = (
    <article
      className="sess-turn"
      aria-label={interfaceCopy('{{v0}} 的回复', { v0: profile?.name || 'KeeCo' })}
      data-running={turn.running || undefined}
      data-reply-pending={
        (turn.running &&
          (live.kind === 'running' || (live.kind === 'model' && !live.thinking)) &&
          !showInlineProgress &&
          !background) ||
        undefined
      }
    >
      {heading && onMobileActions && (
        <MobileTurnHeading
          profile={heading}
          timestamp={
            (turn.answer?.kind === 'item' ? timeOf(turn.answer.item) : undefined) ?? turn.startedAt
          }
          onOpen={onMobileActions}
        />
      )}
      {heading && desktop && (
        <div className="sess-turn-heading" aria-hidden>
          {heading.avatarUrl ? <img src={heading.avatarUrl} width={24} height={24} alt="" /> : null}
          <span>{heading.name}</span>
        </div>
      )}
      {incomplete ? (
        <ConversationProcessFlow
          sessionId={state.session?.id}
          entries={incomplete.steps}
          settled
          open
          urgent={(entry) => entry.kind === 'item' && entry.item.kind !== 'call'}
          parallelGroup={() => undefined}
          renderEntry={renderStep}
        />
      ) : !showProcess ? (
        <>
          <QuestionResultSequence
            entries={turn.process?.entries ?? turn.inline}
            renderEntry={(entry) => {
              if (entry.kind !== 'item') return [];
              if (entry.memberArrival || entry.item.kind === 'question') return renderEntry(entry);
              return callFamily([entry.item], items)
                .filter(
                  (item) =>
                    item.kind === 'call' &&
                    !summaries.has(item.itemId) &&
                    approvalResultStatus(item.payload)
                )
                .map((item) => <ApprovalResult key={item.itemId} item={item} items={items} />);
            }}
          />
          {turn.answer ? renderStep(turn.answer) : null}
        </>
      ) : (
        <ProcessDisclosure
          process={turn.process}
          keepOpen={keepOpen}
          reasoningTokens={runtime?.reasoningTokens}
          inline={turn.inline}
          answer={turn.answer}
          items={items}
          renderEntry={renderStep}
          toolPreviews={
            toolPreviews ??
            new Set(
              Object.entries(state.previews)
                .filter(([, preview]) => preview.tool)
                .map(([id]) => id)
            )
          }
          background={background}
          groupActivity={groupActivity}
        />
      )}
      {Array.from(summaries, ([id, result]) => (
        <Fragment key={id}>{result.content}</Fragment>
      ))}
      {turn.surfaces.map((entry) => renderEntry(entry))}
      {fileCount > 0 ? (
        <ul
          className="sess-turn-files"
          role="list"
          aria-label={interfaceCopy('文件')}
          data-list={fileList || undefined}
        >
          {artifacts.map((item) => (
            <li key={item.itemId}>
              <ArtifactCard item={item} onOpen={onOpenArtifact} list={fileList} />
            </li>
          ))}
          {documents.map((file) => (
            <LocalOfficeFile key={file.documentId} {...file} list={fileList} />
          ))}
          {fileAction && turn.projectFiles ? (
            <TurnProjectFiles files={turn.projectFiles} fileAction={fileAction} list={fileList} />
          ) : null}
        </ul>
      ) : null}
      {turn.files.map((entry) =>
        entry.kind === 'item' && entry.item.kind === 'artifact_version' ? null : renderEntry(entry)
      )}
      {incomplete || turn.live?.kind === 'model-retry' ? (
        <div className="sess-turn-model-status">
          {incomplete ? <RetainedFailureNotice item={incomplete.notice} /> : liveStatus}
        </div>
      ) : (
        !groupActivity && liveStatus
      )}
      {turn.notices.map((entry) => renderEntry(entry))}
      {!incomplete && actions}
    </article>
  );
  return <CallSummaries.Provider value={summaries}>{content}</CallSummaries.Provider>;
}

const EMPTY_BACKGROUND_RUN_IDS: readonly string[] = [];
const EMPTY_CONNECTION_REQUESTS: readonly ConnectionInteractionView[] = [];
const EMPTY_INHERITED_MESSAGES: NonNullable<SessionForkOriginView['messages']> = [];
const EMPTY_SUPPLEMENTAL_ENTRIES: readonly SessionTimelineEntry[] = [];
const readingAnchorAttributes = ['data-process-item-id', 'data-item-id', 'data-chat-anchor-key'];
const readingAnchorSelector = readingAnchorAttributes
  .map((attribute) => `[${attribute}]`)
  .join(', ');
const EMPTY_MEMBER_ROWS: ReadonlyMap<string, MemberActivityRow> = new Map();
const EMPTY_TOOL_PREVIEWS: ReadonlySet<string> = new Set();
const EMPTY_CONVERSATION_BY_ID: ReadonlyMap<string, ConversationNode> = new Map();
const EMPTY_PLUGINS_BY_ITEM_ID: ReadonlyMap<string, SessionPluginRow> = new Map();
interface RoundFailureCards {
  retained: ReadonlySet<string>;
  runs: ReadonlySet<string>;
  taskReports: ReadonlyMap<string, 'delivered' | 'missing'>;
}
const EMPTY_FAILURE_CARDS: RoundFailureCards = {
  retained: new Set(),
  runs: new Set(),
  taskReports: new Map()
};
const EMPTY_ITEM_MAP: ReadonlyMap<string, SessionItemView> = new Map();
const EMPTY_DELIVERED_FILES_BY_RUN: ReadonlyMap<string, string[]> = new Map();
const EMPTY_SAVED_PAGES: ReadonlyMap<string, string> = new Map();
const EMPTY_PARALLEL: ReadonlySet<string> = new Set();
const EMPTY_APPROVALS_BY_ITEM_ID: ReadonlyMap<string, readonly ApprovalRequest[]> = new Map();
const EMPTY_RUN_STATES: ReadonlyMap<string, boolean> = new Map();
const EMPTY_RUNTIME_BY_TURN_KEY: ReadonlyMap<string, TurnRuntimeSummary> = new Map();
const EMPTY_TURN_RUNTIME: TurnRuntimeSummary = {};
const EMPTY_SETTLED_STATE_BASE: SessionViewState = {
  status: 'ready',
  session: null,
  control: null,
  role: null,
  inputs: [],
  liveRun: null,
  eventHead: 0,
  items: {},
  itemOrder: [],
  itemsBehind: false,
  previews: {},
  policyRevision: 0,
  connection: 'live',
  needsResync: false
};
const EMPTY_FORK_ORIGIN: NonNullable<SessionView['forkOrigin']> = {
  sourceSessionId: null,
  sourceTitle: null,
  throughSeq: 0,
  inheritedMessages: 0
};
const AUTOMATION_TASK_LOOKUP_TOOLS = new Set([
  'automation.get',
  'automation.list',
  'automation.create',
  'automation.update',
  'automation.pause',
  'automation.resume'
]);
const AUTOMATION_MUTATING_TASK_TOOLS = new Set([
  'automation.update',
  'automation.pause',
  'automation.resume',
  'automation.delete'
]);
const SUCCEEDED_CALL_STATUSES = new Set(['succeeded', 'completed', 'ok']);

interface RunRuntimeRecord {
  modelName?: string | undefined;
  modelOrder: number;
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  reasoningTokens?: number | undefined;
}

interface RoundLookupIndex {
  officeName(sessionId: string, documentId: string): string | undefined;
  readonly indexByItemId: ReadonlyMap<string, number>;
  readonly profileItemByRunId: ReadonlyMap<string, SessionItemView>;
  readonly runtimeByRunId: ReadonlyMap<string, RunRuntimeRecord>;
  readonly lastFailedToolByRunId: ReadonlyMap<string, SessionItemView>;
  readonly childrenByParentId: ReadonlyMap<string, readonly SessionItemView[]>;
  readonly runControlByRunId: ReadonlyMap<string, SessionItemView>;
  readonly callLookupRefsByItemId: ReadonlyMap<string, readonly SessionItemView[]>;
}

function summarizeTurnRuntime(
  runtimeByRunId: ReadonlyMap<string, RunRuntimeRecord>,
  runIds: readonly string[]
): TurnRuntimeSummary | undefined {
  if (runIds.length === 0) return undefined;
  let modelName: string | undefined;
  let modelOrder = -1;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let reasoningTokens = 0;
  const seenRunIds = new Set<string>();
  for (const runId of runIds) {
    if (seenRunIds.has(runId)) continue;
    seenRunIds.add(runId);
    const entry = runtimeByRunId.get(runId);
    if (!entry) continue;
    if (entry.modelName !== undefined && entry.modelOrder > modelOrder) {
      modelOrder = entry.modelOrder;
      modelName = entry.modelName;
    }
    if (entry.inputTokens !== undefined) {
      inputTokens = (inputTokens ?? 0) + entry.inputTokens;
    }
    if (entry.outputTokens !== undefined) {
      outputTokens = (outputTokens ?? 0) + entry.outputTokens;
    }
    reasoningTokens += entry.reasoningTokens ?? 0;
  }
  if (
    modelName === undefined &&
    inputTokens === undefined &&
    outputTokens === undefined &&
    !reasoningTokens
  ) {
    return undefined;
  }
  return {
    ...(modelName !== undefined ? { modelName } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens ? { reasoningTokens } : {})
  };
}

function sameTurnRuntimeSummary(
  a: TurnRuntimeSummary | undefined,
  b: TurnRuntimeSummary | undefined
): boolean {
  if (a === b) return true;
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.modelName === b.modelName &&
    a.inputTokens === b.inputTokens &&
    a.outputTokens === b.outputTokens &&
    a.reasoningTokens === b.reasoningTokens
  );
}

function unwrapAutomationOutput(item: SessionItemView, tool: string) {
  const payload = record(item.payload);
  if (
    item.kind !== 'call' ||
    payload?.tool !== tool ||
    !SUCCEEDED_CALL_STATUSES.has(String(payload.status).toLowerCase())
  )
    return undefined;
  const receipt = record(decodeCallValue(payload.receipt ?? payload.detail));
  const output = record(decodeCallValue(receipt?.output));
  if (output?.isError === true) return undefined;
  return output && typeof output.isError === 'boolean' && Object.hasOwn(output, 'value')
    ? record(decodeCallValue(output.value))
    : output;
}

function buildRoundLookupIndex(
  items: readonly SessionItemView[],
  interfaceLanguage: string
): RoundLookupIndex {
  const indexByItemId = new Map<string, number>();
  const profileItemByRunId = new Map<string, SessionItemView>();
  const runtimeByRunId = new Map<string, RunRuntimeRecord>();
  const lastFailedToolByRunId = new Map<string, SessionItemView>();
  const childrenByParentId = new Map<string, SessionItemView[]>();
  const runControlByRunId = new Map<string, SessionItemView>();
  const firstPluginByProvider = new Map<string, SessionItemView>();
  const latestOfficeDocByKey = new Map<string, { item: SessionItemView; name: string }>();
  const latestAutomationTaskByKey = new Map<string, SessionItemView>();
  const latestAutomationAgentByKey = new Map<string, SessionItemView>();
  const latestAutomationResourcesBySession = new Map<string, SessionItemView>();
  const callItems: SessionItemView[] = [];

  for (let index = 0; index < items.length; index++) {
    const item = items[index]!;
    if (!indexByItemId.has(item.itemId)) indexByItemId.set(item.itemId, index);
    const payload = record(item.payload);
    if (typeof payload?.runId === 'string') {
      const runId = payload.runId;
      if (item.itemId === `run:${runId}`) {
        runControlByRunId.set(runId, item);
      }
      if (!profileItemByRunId.has(runId)) {
        if (record(payload.externalActivity)) {
          profileItemByRunId.set(runId, item);
        } else {
          const profile = record(payload.agentProfile);
          if (
            typeof profile?.agentId === 'string' &&
            typeof profile.name === 'string' &&
            profile.name.trim()
          ) {
            profileItemByRunId.set(runId, item);
          }
        }
      }
    }
    if (item.parentItemId) {
      const children = childrenByParentId.get(item.parentItemId);
      if (children) children.push(item);
      else childrenByParentId.set(item.parentItemId, [item]);
    }

    if (payload?.pluginLifecycle !== undefined || payload?.lastEventType === 'plugin.applied') {
      const title = typeof payload.title === 'string' ? payload.title : '';
      const name = title.replace(/^(?:载入插件|加载插件|加载)\s*/, '');
      if (title !== name && name && !firstPluginByProvider.has(name)) {
        firstPluginByProvider.set(name, item);
      }
      const lifecycle = sessionPluginLifecycleSchema.safeParse(payload.pluginLifecycle);
      const product = lifecycle.success ? lifecycle.data.product : undefined;
      if (product) {
        if (product.name && !firstPluginByProvider.has(product.name)) {
          firstPluginByProvider.set(product.name, item);
        }
        if (product.packageKey && !firstPluginByProvider.has(product.packageKey)) {
          firstPluginByProvider.set(product.packageKey, item);
        }
      }
    }

    if (item.kind !== 'call') continue;
    callItems.push(item);

    if (typeof payload?.runId === 'string') {
      const callRunId = payload.runId;
      const detail =
        record(decodeCallValue(payload.receipt)) ?? record(decodeCallValue(payload.detail));
      if (
        payload.kind === 'model' ||
        detail?.kind === 'model' ||
        payload.tool === 'model.generate'
      ) {
        const modelName =
          typeof payload.modelName === 'string' && payload.modelName.trim()
            ? payload.modelName
            : undefined;
        const usage = record(detail?.usage);
        const prompt = usage?.promptTokens;
        const completion = usage?.completionTokens;
        const reasoning = usage?.reasoningTokens;
        const input =
          typeof prompt === 'number' && Number.isFinite(prompt) && prompt >= 0 ? prompt : undefined;
        const output =
          typeof completion === 'number' && Number.isFinite(completion) && completion >= 0
            ? completion
            : undefined;
        const reasoningTokens =
          typeof reasoning === 'number' && Number.isSafeInteger(reasoning) && reasoning > 0
            ? reasoning
            : 0;
        if (
          modelName !== undefined ||
          input !== undefined ||
          output !== undefined ||
          reasoningTokens
        ) {
          const runtime: RunRuntimeRecord = runtimeByRunId.get(callRunId) ?? { modelOrder: -1 };
          if (modelName !== undefined) {
            runtime.modelName = modelName;
            runtime.modelOrder = index;
          }
          if (input !== undefined) runtime.inputTokens = (runtime.inputTokens ?? 0) + input;
          if (output !== undefined) runtime.outputTokens = (runtime.outputTokens ?? 0) + output;
          if (reasoningTokens)
            runtime.reasoningTokens = (runtime.reasoningTokens ?? 0) + reasoningTokens;
          runtimeByRunId.set(callRunId, runtime);
        }
      }
      const callView = presentCall(item.payload);
      if (callView.category !== 'model' && callView.status === 'failed')
        lastFailedToolByRunId.set(callRunId, item);
    }

    const statusLower = String(payload?.status).toLowerCase();
    if (!SUCCEEDED_CALL_STATUSES.has(statusLower)) continue;

    const officeReceipt = officeCallReceipt(payload);
    if (officeReceipt) {
      const output = record(officeReceipt.output);
      const name = officeFileName(output);
      if (typeof output?.documentId === 'string' && name) {
        latestOfficeDocByKey.set(`${item.sessionId}\0${output.documentId}`, { item, name });
      }
    }

    const tool = typeof payload?.tool === 'string' ? payload.tool : undefined;
    if (tool && AUTOMATION_TASK_LOOKUP_TOOLS.has(tool)) {
      const output = unwrapAutomationOutput(item, tool);
      if (output) {
        const candidates = [output.task, ...(Array.isArray(output.tasks) ? output.tasks : [])];
        for (const candidate of candidates) {
          const task = record(candidate);
          if (
            typeof task?.id === 'string' &&
            typeof task.definitionDigest === 'string' &&
            typeof task.name === 'string' &&
            task.name.trim()
          ) {
            latestAutomationTaskByKey.set(
              `${item.sessionId}\0${task.id}\0${task.definitionDigest}`,
              item
            );
          }
        }
      }
    }

    if (tool === 'automation.catalog') {
      const output = unwrapAutomationOutput(item, 'automation.catalog');
      if (Array.isArray(output?.agents)) {
        for (const entry of output.agents) {
          const agent = record(entry);
          if (
            typeof agent?.agentId === 'string' &&
            typeof agent.name === 'string' &&
            agent.name.trim()
          ) {
            latestAutomationAgentByKey.set(`${item.sessionId}\0${agent.agentId}`, item);
          }
        }
      }
      if (Array.isArray(output?.resources)) {
        latestAutomationResourcesBySession.set(item.sessionId, item);
      }
    }
  }

  const callLookupRefsByItemId = new Map<string, readonly SessionItemView[]>();
  const hasAutomationOrPluginOrOffice =
    firstPluginByProvider.size > 0 ||
    latestOfficeDocByKey.size > 0 ||
    latestAutomationTaskByKey.size > 0 ||
    latestAutomationAgentByKey.size > 0 ||
    latestAutomationResourcesBySession.size > 0;

  if (hasAutomationOrPluginOrOffice) {
    for (const item of callItems) {
      const payload = record(item.payload);
      const refs: SessionItemView[] = [];
      const seenRef = new Set<string>();
      const pushRef = (candidate: SessionItemView | undefined) => {
        if (!candidate || candidate === item || seenRef.has(candidate.itemId)) return;
        seenRef.add(candidate.itemId);
        refs.push(candidate);
      };

      const office = officeCallReceipt(payload);
      if (office && latestOfficeDocByKey.size > 0) {
        const params = record(decodeCallValue(office.parameters.arguments)) ?? office.parameters;
        const documentId = params.documentId;
        if (typeof documentId === 'string') {
          pushRef(latestOfficeDocByKey.get(`${item.sessionId}\0${documentId}`)?.item);
        }
      }

      if (
        firstPluginByProvider.size > 0 &&
        (payload?.toolDisplay !== undefined || payload?.activity !== undefined)
      ) {
        const provider = presentCall(item.payload, interfaceLanguage).provider;
        if (provider) pushRef(firstPluginByProvider.get(provider));
      }

      const tool = typeof payload?.tool === 'string' ? payload.tool : undefined;
      if (
        tool &&
        (tool === 'automation.create' || AUTOMATION_MUTATING_TASK_TOOLS.has(tool)) &&
        (approvalResultStatus(item.payload) !== null || hasPendingApproval(item.payload))
      ) {
        const viewInput = record(presentCall(item.payload, interfaceLanguage).input);
        if (AUTOMATION_MUTATING_TASK_TOOLS.has(tool) && viewInput) {
          if (
            typeof viewInput.taskId === 'string' &&
            typeof viewInput.expectedDefinitionDigest === 'string'
          ) {
            pushRef(
              latestAutomationTaskByKey.get(
                `${item.sessionId}\0${viewInput.taskId}\0${viewInput.expectedDefinitionDigest}`
              )
            );
          }
          if (tool === 'automation.update') {
            const changes = record(viewInput.changes);
            if (typeof changes?.agentId === 'string') {
              pushRef(latestAutomationAgentByKey.get(`${item.sessionId}\0${changes.agentId}`));
            }
            if (Array.isArray(changes?.resources)) {
              pushRef(latestAutomationResourcesBySession.get(item.sessionId));
            }
          }
        } else if (tool === 'automation.create') {
          const task = record(viewInput?.task);
          if (task) {
            if (typeof task.agentId === 'string') {
              pushRef(latestAutomationAgentByKey.get(`${item.sessionId}\0${task.agentId}`));
            }
            if (Array.isArray(task.resources)) {
              pushRef(latestAutomationResourcesBySession.get(item.sessionId));
            }
          }
        }
      }

      if (refs.length > 0) callLookupRefsByItemId.set(item.itemId, refs);
    }
  }

  return {
    officeName(sessionId, documentId) {
      return latestOfficeDocByKey.get(`${sessionId}\0${documentId}`)?.name;
    },
    indexByItemId,
    profileItemByRunId,
    runtimeByRunId,
    lastFailedToolByRunId,
    childrenByParentId,
    runControlByRunId,
    callLookupRefsByItemId
  };
}

interface TimelineRoundData {
  linkedFiles?: readonly TimelineFile[] | undefined;
  key: string;
  head?: SessionItemView;
  entries: PresentationEntry[];
}

function renderBranchButton(params: {
  from: BranchFrom;
  label: string;
  hint: string;
  branching?: string | undefined;
  restoring?: number | undefined;
  onBranch?: ((from: BranchFrom) => void) | undefined;
}): JSX.Element {
  const { from, label, hint, branching, restoring, onBranch } = params;
  const busy = branching === `${from.placement}:${from.inputSeq}`;
  return (
    <MessageActionButton
      htmlType="button"
      aria-label={busy ? interfaceCopy('{{v0}}中', { v0: label }) : label}
      title={hint}
      disabled={!!branching || restoring !== undefined}
      aria-busy={busy || undefined}
      onClick={() => onBranch?.(from)}
    >
      {busy ? (
        <Loader2 size={14} className="sess-spinner" aria-hidden />
      ) : from.placement === 'after' ? (
        <Split size={15} style={{ transform: 'rotate(90deg)' }} aria-hidden />
      ) : (
        <Undo2 size={14} aria-hidden />
      )}
    </MessageActionButton>
  );
}

function renderRestoreButton(params: {
  item: SessionItemView;
  onRestore?: ((inputSeq: number) => void) | undefined;
  draft: boolean;
  restoring?: number | undefined;
  restoreDisabled?: boolean | undefined;
  branching?: string | undefined;
}): ReactNode {
  const { item, onRestore, draft, restoring, restoreDisabled, branching } = params;
  const payload = payloadOf(item);
  const text = messageTextOf(item);
  const inputSeq = payload.inputSeq;
  if (!text || payload.rejected || !onRestore || draft || typeof inputSeq !== 'number') return null;
  const busy = restoring === inputSeq;
  return (
    <MessageActionButton
      htmlType="button"
      aria-label={busy ? interfaceCopy('正在回到检查点') : interfaceCopy('回到此检查点')}
      title={
        restoreDisabled
          ? interfaceCopy('请先停止当前任务并处理排队输入')
          : interfaceCopy('回到这条消息发送前，恢复对话和输入')
      }
      disabled={restoreDisabled || !!branching || restoring !== undefined}
      aria-busy={busy || undefined}
      onClick={() => onRestore(inputSeq)}
    >
      {busy ? (
        <Loader2 size={14} className="sess-spinner" aria-hidden />
      ) : (
        <Undo2 size={14} aria-hidden />
      )}
    </MessageActionButton>
  );
}

function renderUserActions(params: {
  item: SessionItemView;
  presentation: 'full' | 'assistant' | 'member';
  onRestore?: ((inputSeq: number) => void) | undefined;
  draft: boolean;
  restoring?: number | undefined;
  restoreDisabled?: boolean | undefined;
  branching?: string | undefined;
}): ReactNode {
  const { item, presentation, onRestore, draft, restoring, restoreDisabled, branching } = params;
  if (presentation === 'assistant') return null;
  const payload = payloadOf(item);
  const text = messageTextOf(item);
  if (
    !text ||
    payload.rejected ||
    payload.origin === 'goal-continuation' ||
    payload.origin === 'task-handoff' ||
    payload.origin === 'scheduled-task'
  )
    return null;
  return (
    <div className="sess-message-actions" role="group" aria-label={interfaceCopy('消息操作')}>
      <CopyButton text={text} label={interfaceCopy('复制消息')} />
      {/https:\/\//i.test(text) && <SessionLinkReference text={text} />}
      {renderRestoreButton({ item, onRestore, draft, restoring, restoreDisabled, branching })}
    </div>
  );
}

type ReplyExecution = { runId: string; itemId: string; sessionId: string };

// A partial page can display the settlement until the reply is loaded.
function replyItemId(reply: SessionItemView) {
  return (reply.process?.kind === 'run' && reply.process.resultItemId) || reply.itemId;
}

function ReplyMonitorAction({ target }: { target: ReplyExecution }) {
  const navigate = useNavigate();
  const location = useLocation();
  const layout = useSharedSessionLayout();
  const label = interfaceCopy('查看执行过程');
  return (
    <MessageActionButton
      htmlType="button"
      aria-label={label}
      title={label}
      onClick={() => {
        if (layout?.beforeNavigate?.() === false) return;
        const params = new URLSearchParams({ plugin: monitorPackage, ...target });
        navigate(marketPluginsPath + '?' + params, { state: marketDetailOrigin(location) });
      }}
    >
      <ListTree size={15} aria-hidden />
    </MessageActionButton>
  );
}

/** @KeeBot 转交回执：来源会话时间线里的轻卡片，点击打开常驻主会话。 */
function KeeHandoffNotice({
  homeSessionId,
  excerpt
}: {
  homeSessionId?: string;
  excerpt?: string;
}) {
  const label = interfaceCopy('已转交 KeeBot');
  const excerptNode = excerpt ? (
    <span className="sess-keebot-handoff-excerpt">{excerpt}</span>
  ) : null;
  // Router-less embeddings（孤立渲染测试）退化为纯文本，不丢回执事实。
  if (!useInRouterContext())
    return (
      <p className="sess-notice-item" data-kind="keebot-handoff">
        {label}
        {excerptNode}
      </p>
    );
  return <KeeHandoffNoticeLink homeSessionId={homeSessionId} label={label} excerpt={excerptNode} />;
}

function KeeHandoffNoticeLink({
  homeSessionId,
  label,
  excerpt
}: {
  homeSessionId?: string;
  label: string;
  excerpt: JSX.Element | null;
}) {
  const navigate = useNavigate();
  const layout = useSharedSessionLayout();
  return (
    <p className="sess-notice-item" data-kind="keebot-handoff">
      <button
        type="button"
        className="sess-keebot-handoff-link"
        disabled={!homeSessionId}
        title={interfaceCopy('打开 KeeBot 会话')}
        onClick={() => {
          if (!homeSessionId || layout?.beforeNavigate?.() === false) return;
          navigate('/session/' + homeSessionId);
        }}
      >
        {label}
      </button>
      {excerpt}
    </p>
  );
}

function renderTurnActions(params: {
  turn: TurnEntry;
  feedbackAvailable: boolean;
  execution: ReplyExecution | undefined;
  presentation: 'full' | 'assistant' | 'member';
  runtime?: TurnRuntimeSummary | undefined;
  state: SessionViewState;
  memberRequests: ReadonlyMap<string, SessionItemView>;
  onBranch?: ((from: BranchFrom) => void) | undefined;
  draft: boolean;
  remoteSession: ReturnType<typeof useRemoteSession>;
  branching?: string | undefined;
  restoring?: number | undefined;
}): ReactNode {
  const {
    turn,
    presentation,
    runtime,
    state,
    memberRequests,
    onBranch,
    draft,
    remoteSession,
    branching,
    restoring
  } = params;
  if (presentation === 'assistant') return null;
  const reply = turn.answer?.kind === 'item' ? turn.answer.item : undefined;
  const answer = reply && payloadOf(reply);
  const feedbackItemId = reply && replyItemId(reply);
  const text = answer?.text ?? answer?.summary;
  const { modelName, inputTokens, outputTokens } = runtime ?? {};
  const hasUsage = inputTokens !== undefined || outputTokens !== undefined;
  const usage = hasUsage ? (
    <TurnTokenUsage inputTokens={inputTokens} outputTokens={outputTokens} />
  ) : null;
  if (turn.running) return usage;
  const links = renderReplyLinkActions(reply, memberRequests);
  if (!text && !modelName && !hasUsage && !links) return null;
  const canBranch = !!text && !!onBranch && !draft && turn.inputSeq !== undefined;
  const canRate =
    params.feedbackAvailable &&
    presentation !== 'member' &&
    !remoteSession &&
    !!text &&
    !draft &&
    !!reply &&
    !!feedbackItemId;
  const feedback = canRate
    ? {
        sessionId: reply.sessionId,
        itemId: feedbackItemId,
        completedRunId: completedReplyRun(state, reply)
      }
    : undefined;
  const branch = canBranch
    ? {
        from: { inputSeq: turn.throughInputSeq ?? turn.inputSeq!, placement: 'after' as const },
        label: interfaceCopy('从这里分支'),
        hint: interfaceCopy('新建会话，带上到这条回复为止的对话继续'),
        branching,
        restoring,
        onBranch
      }
    : undefined;
  return (
    <div
      className="sess-turn-actions"
      role="group"
      aria-label={interfaceCopy('回复操作')}
      tabIndex={text || links ? undefined : 0}
    >
      {text ? <CopyButton text={text} label={interfaceCopy('复制回复')} /> : null}
      {text && /https:\/\//i.test(text) && <SessionLinkReference text={agentVisibleText(text)} />}
      {links}
      {text && params.execution ? <ReplyMonitorAction target={params.execution} /> : null}
      {feedback ? (
        <ReplyFeedback key={feedback.sessionId + ':' + feedback.itemId} {...feedback} />
      ) : null}
      {branch ? renderBranchButton(branch) : null}
      {modelName ? (
        <span className="sess-turn-usage" aria-label={interfaceCopy('所用模型')}>
          <span className="sess-live-model">{modelName}</span>
        </span>
      ) : null}
      {usage}
    </div>
  );
}

function renderReplyLinkActions(
  reply: SessionItemView | undefined,
  memberRequests: ReadonlyMap<string, SessionItemView>
) {
  if (!reply?.contribution) return null;
  return <ReplyLinkActions reply={reply} request={memberRequests.get(reply.contribution.runId)} />;
}

interface SessionRoundRowProps {
  localOfficeReceipts: ReadonlyMap<string, LocalOfficeSave>;
  officeName: RoundLookupIndex['officeName'] | undefined;
  round: TimelineRoundData;
  sessionKey: string;
  showPin: boolean;
  awaitingTurn: TurnEntry | undefined;
  isLive: boolean;
  state: SessionViewState;
  items: readonly SessionItemView[];
  receivedPreviews: Record<string, string>;
  toolPreviews: ReadonlySet<string>;
  conversationById: ReadonlyMap<string, ConversationNode>;
  pluginsByItemId: ReadonlyMap<string, SessionPluginRow>;
  failureCards: RoundFailureCards;
  memberRequests: ReadonlyMap<string, SessionItemView>;
  deliveredFilesByRun: ReadonlyMap<string, string[]>;
  savedPages: ReadonlyMap<string, string>;
  parallel: ReadonlySet<string>;
  memberRowsByKey: ReadonlyMap<string, MemberActivityRow>;
  hasCollaboration: boolean;
  collaborationOnOpen?: ((key: string, name: string) => void) | undefined;
  backgroundRunIds: readonly string[];
  usageByTurnKey: ReadonlyMap<string, TurnRuntimeSummary>;
  runtimeByTurnKey: ReadonlyMap<string, TurnRuntimeSummary>;
  mainRunRuntime: TurnRuntimeSummary | undefined;
  presentation: 'full' | 'assistant' | 'member';
  hoistLivePlan: boolean;
  runningTurnKey?: string | undefined;
  watchedRunId?: string | undefined;
  agentProfile?: { name: string; avatarUrl?: string } | undefined;
  callExtensions?: boolean | undefined;
  openBrowserResource?: ((resourceId: string) => Promise<void>) | undefined;
  remoteSession: ReturnType<typeof useRemoteSession>;
  draft: boolean;
  interfaceLanguage: string;
  branching?: string | undefined;
  restoring?: number | undefined;
  restoreDisabled?: boolean | undefined;
  approvalsByItemId: ReadonlyMap<string, readonly ApprovalRequest[]>;
  renderApprovalInteraction?: ((approvals: readonly ApprovalRequest[]) => ReactNode) | undefined;
  renderInteraction?: ((itemId: string) => ReactNode) | undefined;
  onSurfaceApplied: () => void;
  onOpenArtifact?:
    ((resourceId: string, versionRef: string, mode?: 'snapshot') => void) | undefined;
  onBranch?: ((from: BranchFrom) => void) | undefined;
  onRestore?: ((inputSeq: number) => void) | undefined;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameProcessDefinitions(
  a: readonly ConversationDefinition[] | undefined,
  b: readonly ConversationDefinition[] | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.kind !== b[i]!.kind || a[i]!.present !== b[i]!.present) return false;
  }
  return true;
}

function samePreviewLayout(
  a: ReturnType<typeof conversationPreviewLayout>,
  b: ReturnType<typeof conversationPreviewLayout>
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.itemId !== right.itemId ||
      left.runId !== right.runId ||
      left.anchorItemId !== right.anchorItemId ||
      left.title !== right.title
    )
      return false;
  }
  return true;
}

function useEquivalentValue<T>(value: T, equal: (a: T, b: T) => boolean) {
  const previous = useRef(value);
  const stable = equal(previous.current, value) ? previous.current : value;
  useLayoutEffect(() => {
    previous.current = stable;
  }, [stable]);
  return stable;
}

function sameTimelineEntry(a: TimelineEntry, b: TimelineEntry): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'preview' && b.kind === 'preview')
    return a.itemId === b.itemId && a.runId === b.runId;
  if (a.kind === 'item' && b.kind === 'item') {
    if (a.retainedStep !== b.retainedStep || a.memberArrival !== b.memberArrival) return false;
    if (a.item === b.item) return true;
    // withMemberArrivals builds a fresh synthetic notice item on each pass.
    if (a.memberArrival)
      return (
        a.item.itemId === b.item.itemId &&
        a.item.revision === b.item.revision &&
        a.item.kind === b.item.kind &&
        a.item.process?.runId === b.item.process?.runId &&
        record(a.item.payload)?.timelineAt === record(b.item.payload)?.timelineAt
      );
    return false;
  }
  return false;
}

function sameTimelineEntryArray(a: readonly TimelineEntry[], b: readonly TimelineEntry[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!sameTimelineEntry(a[i]!, b[i]!)) return false;
  return true;
}

function sameProjectFiles(a: TurnEntry['projectFiles'], b: TurnEntry['projectFiles']): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((file, index) => {
    const other = b[index]!;
    return (
      file.itemId === other.itemId &&
      file.path === other.path &&
      file.version === other.version &&
      file.digest === other.digest
    );
  });
}

function samePresentationEntry(a: PresentationEntry, b: PresentationEntry): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  if (a.kind !== 'turn') return b.kind !== 'turn' && sameTimelineEntry(a, b);
  if (b.kind !== 'turn') return false;
  return (
    a.key === b.key &&
    a.background === b.background &&
    a.foregroundContinuation === b.foregroundContinuation &&
    a.running === b.running &&
    a.startedAt === b.startedAt &&
    a.runStartedAt === b.runStartedAt &&
    a.inputSeq === b.inputSeq &&
    a.throughInputSeq === b.throughInputSeq &&
    sameStringArray(a.runIds ?? [], b.runIds ?? []) &&
    (a.answer === b.answer ||
      (!!a.answer && !!b.answer && sameTimelineEntry(a.answer, b.answer))) &&
    (a.plan === b.plan || (!!a.plan && !!b.plan && sameTimelineEntry(a.plan, b.plan))) &&
    sameTimelineEntryArray(a.inline, b.inline) &&
    sameTimelineEntryArray(a.surfaces, b.surfaces) &&
    sameTimelineEntryArray(a.files, b.files) &&
    a.linkedFiles?.length === b.linkedFiles?.length &&
    !a.linkedFiles?.some((file, index) => file !== b.linkedFiles?.[index]) &&
    sameProjectFiles(a.projectFiles, b.projectFiles) &&
    sameTimelineEntryArray(a.notices, b.notices) &&
    (a.incomplete === b.incomplete ||
      (!!a.incomplete &&
        !!b.incomplete &&
        a.incomplete.notice === b.incomplete.notice &&
        sameTimelineEntryArray(a.incomplete.steps, b.incomplete.steps))) &&
    a.process?.key === b.process?.key &&
    a.process?.settled === b.process?.settled &&
    a.process?.running === b.process?.running &&
    a.process?.attention === b.process?.attention &&
    a.process?.outcome === b.process?.outcome &&
    a.process?.observation === b.process?.observation &&
    a.process?.duration === b.process?.duration &&
    a.process?.currentRunId === b.process?.currentRunId &&
    sameMapEntries(
      a.process?.runStates ?? EMPTY_RUN_STATES,
      b.process?.runStates ?? EMPTY_RUN_STATES,
      Object.is
    ) &&
    sameTimelineEntryArray(a.process?.entries ?? [], b.process?.entries ?? [])
  );
}

function LinkedFileCards({
  files,
  open
}: {
  files: readonly TimelineFile[];
  open?: SessionTimelineProps['onOpenArtifact'] | undefined;
}) {
  return (
    <ul className="sess-turn-files" aria-label={interfaceCopy('文件')}>
      {files.map((file) => (
        <li key={file.linkId}>
          <ArtifactCard
            item={{ sessionId: file.sessionId, itemId: 'resource:' + file.linkId, payload: file }}
            onOpen={open}
            list={files.length > 5}
          />
        </li>
      ))}
    </ul>
  );
}

function sameTimelineRound(a: TimelineRoundData, b: TimelineRoundData): boolean {
  if (a === b) return true;
  if (
    a.key !== b.key ||
    a.head !== b.head ||
    a.entries.length !== b.entries.length ||
    a.linkedFiles?.length !== b.linkedFiles?.length ||
    a.linkedFiles?.some((file, i) => file !== b.linkedFiles?.[i])
  )
    return false;
  for (let i = 0; i < a.entries.length; i++)
    if (!samePresentationEntry(a.entries[i]!, b.entries[i]!)) return false;
  return true;
}

const EMPTY_RECEIVED_PREVIEWS: Record<string, string> = {};

function sameItemArray(
  a: readonly SessionItemView[] | undefined,
  b: readonly SessionItemView[] | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameConversationNode(
  a: ConversationNode | undefined,
  b: ConversationNode | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.key === b.key &&
    a.item === b.item &&
    a.transient === b.transient &&
    a.eventId === b.eventId &&
    a.eventSeq === b.eventSeq &&
    a.projectionError === b.projectionError &&
    a.process.kind === b.process.kind &&
    a.process.title === b.process.title &&
    a.process.summary === b.process.summary &&
    a.process.status === b.process.status &&
    a.process.outcome === b.process.outcome &&
    a.process.nextStep === b.process.nextStep &&
    a.process.endedAt === b.process.endedAt
  );
}

function samePluginRow(a: SessionPluginRow | undefined, b: SessionPluginRow | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const aDeps = a.lifecycle?.dependencies;
  const bDeps = b.lifecycle?.dependencies;
  if ((aDeps?.length ?? 0) !== (bDeps?.length ?? 0)) return false;
  if (aDeps && bDeps) {
    for (let i = 0; i < aDeps.length; i++) {
      if (aDeps[i]!.name !== bDeps[i]!.name || aDeps[i]!.satisfied !== bDeps[i]!.satisfied)
        return false;
    }
  }
  return (
    a.itemId === b.itemId &&
    a.runId === b.runId &&
    a.name === b.name &&
    a.standing === b.standing &&
    a.phase === b.phase &&
    a.error === b.error &&
    a.onDemand === b.onDemand &&
    a.calls === b.calls &&
    a.lifecycle?.state === b.lifecycle?.state &&
    a.lifecycle?.phase === b.lifecycle?.phase &&
    a.lifecycle?.error === b.lifecycle?.error &&
    a.lifecycle?.pluginId === b.lifecycle?.pluginId &&
    a.lifecycle?.installationId === b.lifecycle?.installationId &&
    a.lifecycle?.packageVersion === b.lifecycle?.packageVersion &&
    a.lifecycle?.effects.capabilities === b.lifecycle?.effects.capabilities &&
    sameStringArray(a.lifecycle?.effects.provided ?? [], b.lifecycle?.effects.provided ?? []) &&
    a.product?.packageKey === b.product?.packageKey &&
    a.product?.name === b.product?.name &&
    a.product?.publisher === b.product?.publisher &&
    a.product?.icon === b.product?.icon
  );
}

function sameMemberActivityRow(
  a: MemberActivityRow | undefined,
  b: MemberActivityRow | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.key === b.key &&
    a.name === b.name &&
    a.source === b.source &&
    a.task === b.task &&
    a.status === b.status &&
    a.startedAt === b.startedAt &&
    a.endedAt === b.endedAt
  );
}

function sameMapEntries<K, V>(
  a: ReadonlyMap<K, V>,
  b: ReadonlyMap<K, V>,
  equal: (left: V, right: V) => boolean
): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (!b.has(key) || !equal(value, b.get(key)!)) return false;
  }
  return true;
}

function sameSetEntries<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

function sameRecordEntries<T>(
  a: Readonly<Record<string, T>>,
  b: Readonly<Record<string, T>>
): boolean {
  if (a === b) return true;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.hasOwn(b, key) || a[key] !== b[key]) return false;
  }
  return true;
}

function sameApprovalRequestList(
  a: readonly ApprovalRequest[],
  b: readonly ApprovalRequest[]
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (left === right) continue;
    if (
      left.itemId !== right.itemId ||
      left.runId !== right.runId ||
      left.callId !== right.callId ||
      left.requestDigest !== right.requestDigest ||
      left.action !== right.action ||
      left.provider !== right.provider ||
      left.unavailable !== right.unavailable ||
      left.executor !== right.executor ||
      left.target !== right.target ||
      left.category !== right.category ||
      left.mode !== right.mode ||
      left.reason !== right.reason ||
      !sameStringArray(left.changes, right.changes) ||
      left.fileChange?.before !== right.fileChange?.before ||
      left.fileChange?.after !== right.fileChange?.after ||
      left.fileContent !== right.fileContent ||
      left.contentLabel !== right.contentLabel ||
      left.more !== right.more
    ) {
      return false;
    }
  }
  return true;
}

interface RoundSlice {
  isLive: boolean;
  items: readonly SessionItemView[];
  state: SessionViewState;
  receivedPreviews: Record<string, string>;
  toolPreviews: ReadonlySet<string>;
  conversationById: ReadonlyMap<string, ConversationNode>;
  pluginsByItemId: ReadonlyMap<string, SessionPluginRow>;
  failureCards: RoundFailureCards;
  memberRequests: ReadonlyMap<string, SessionItemView>;
  deliveredFilesByRun: ReadonlyMap<string, string[]>;
  savedPages: ReadonlyMap<string, string>;
  parallel: ReadonlySet<string>;
  memberRowsByKey: ReadonlyMap<string, MemberActivityRow>;
  backgroundRunIds: readonly string[];
  usageByTurnKey: ReadonlyMap<string, TurnRuntimeSummary>;
  runtimeByTurnKey: ReadonlyMap<string, TurnRuntimeSummary>;
  mainRunRuntime: TurnRuntimeSummary | undefined;
  approvalsByItemId: ReadonlyMap<string, readonly ApprovalRequest[]>;
}

function buildRoundSlice(params: {
  round: TimelineRoundData;
  awaitingTurn: TurnEntry | undefined;
  roundLookup: RoundLookupIndex;
  settledStateBase: SessionViewState;
  mainRunId: string | null | undefined;
  stateItems: SessionViewState['items'];
  statePreviews: SessionViewState['previews'];
  receivedPreviews: Record<string, string>;
  toolPreviews: ReadonlySet<string>;
  conversationById: ReadonlyMap<string, ConversationNode>;
  pluginsByItemId: ReadonlyMap<string, SessionPluginRow>;
  failureCards: RoundFailureCards;
  memberRequests: ReadonlyMap<string, SessionItemView>;
  deliveredFilesByRun: ReadonlyMap<string, string[]>;
  savedPages: ReadonlyMap<string, string>;
  parallel: ReadonlySet<string>;
  memberRowsByKey: ReadonlyMap<string, MemberActivityRow>;
  backgroundRuns: ReadonlySet<string>;
  approvalsByItemId: ReadonlyMap<string, readonly ApprovalRequest[]>;
}): RoundSlice {
  const {
    round,
    awaitingTurn,
    roundLookup,
    settledStateBase,
    mainRunId,
    stateItems,
    statePreviews,
    receivedPreviews,
    toolPreviews,
    conversationById,
    pluginsByItemId,
    failureCards,
    memberRequests,
    deliveredFilesByRun,
    savedPages,
    parallel,
    memberRowsByKey,
    backgroundRuns,
    approvalsByItemId
  } = params;

  const roundItemsById = new Map<string, SessionItemView>();
  const descendantQueue: string[] = [];
  const runIds = new Set<string>();
  const toolRecoveryRunIds = new Set<string>();
  const contributionRunIds = new Set<string>();
  const savedPageKeys = new Set<string>();
  const memberArrivalKeys = new Set<string>();
  const callIds = new Set<string>();
  const previewIds = new Set<string>();
  const interactionItemIds = new Set<string>();

  const collectItem = (item: SessionItemView, enqueueDescendants: boolean) => {
    if (!roundItemsById.has(item.itemId)) {
      roundItemsById.set(item.itemId, item);
      if (enqueueDescendants) descendantQueue.push(item.itemId);
    }
    const payload = payloadOf(item);
    if (typeof payload.runId === 'string') {
      runIds.add(payload.runId);
      if (toolRetryStopReason(payload)) toolRecoveryRunIds.add(payload.runId);
    }
    if (typeof item.process?.runId === 'string') runIds.add(item.process.runId);
    if (item.contribution?.runId) {
      runIds.add(item.contribution.runId);
      contributionRunIds.add(item.contribution.runId);
    }
    if (item.kind === 'agent_message' && payload.callId) {
      savedPageKeys.add(JSON.stringify([payload.runId, payload.callId]));
    }
    if (item.kind === 'call') {
      callIds.add(item.itemId);
      interactionItemIds.add(item.itemId);
    }
    if (item.kind === 'question') {
      interactionItemIds.add(item.itemId);
    }
  };

  const visitTimelineEntry = (entry: TimelineEntry) => {
    if (entry.kind === 'preview') {
      previewIds.add(entry.itemId);
      if (entry.runId) {
        runIds.add(entry.runId);
      }
      return;
    }
    if (entry.kind !== 'item') return;
    if (entry.memberArrival) {
      memberArrivalKeys.add(entry.memberArrival);
      return;
    }
    collectItem(entry.item, true);
  };

  if (round.head) collectItem(round.head, true);
  if (awaitingTurn) {
    for (const runId of awaitingTurn.runIds ?? []) {
      runIds.add(runId);
    }
  }
  for (const entry of round.entries) {
    if (entry.kind !== 'turn') {
      visitTimelineEntry(entry);
      continue;
    }
    for (const runId of entry.runIds ?? []) {
      runIds.add(runId);
    }
    if (entry.answer) visitTimelineEntry(entry.answer);
    if (entry.plan) visitTimelineEntry(entry.plan);
    for (const step of entry.inline) visitTimelineEntry(step);
    for (const step of entry.process?.entries ?? []) visitTimelineEntry(step);
    for (const step of entry.incomplete?.steps ?? []) visitTimelineEntry(step);
    for (const step of entry.surfaces) visitTimelineEntry(step);
    for (const step of entry.files) visitTimelineEntry(step);
    for (const step of entry.notices) visitTimelineEntry(step);
  }

  // Presentation has already placed each preview in its owning turn, including steers sharing a run.
  const isLive =
    !!awaitingTurn ||
    previewIds.size > 0 ||
    round.entries.some((entry) => entry.kind === 'turn' && entry.running);

  for (let i = 0; i < descendantQueue.length; i++) {
    const parentId = descendantQueue[i]!;
    for (const child of roundLookup.childrenByParentId.get(parentId) ?? []) {
      collectItem(child, true);
    }
  }

  // Snapshot round-local item IDs before merging cross-round lookup references.
  const ownItemIds = [...roundItemsById.keys()];
  const scopedConversation = new Map<string, ConversationNode>();
  const scopedPlugins = new Map<string, SessionPluginRow>();
  const scopedRetained = new Set<string>();
  const scopedTaskReports = new Map<string, 'delivered' | 'missing'>();
  for (const itemId of ownItemIds) {
    const node = conversationById.get(itemId);
    if (node) scopedConversation.set(itemId, node);
    const plugin = pluginsByItemId.get(itemId);
    if (plugin) scopedPlugins.set(itemId, plugin);
    if (failureCards.retained.has(itemId)) scopedRetained.add(itemId);
    const taskReport = failureCards.taskReports.get(itemId);
    if (taskReport) scopedTaskReports.set(itemId, taskReport);
  }

  const addLookupRef = (ref: SessionItemView | undefined) => {
    if (ref && !roundItemsById.has(ref.itemId)) roundItemsById.set(ref.itemId, ref);
  };
  for (const callId of callIds) {
    for (const ref of roundLookup.callLookupRefsByItemId.get(callId) ?? []) {
      addLookupRef(ref);
    }
  }
  for (const runId of runIds) {
    addLookupRef(roundLookup.profileItemByRunId.get(runId));
  }
  for (const runId of toolRecoveryRunIds) {
    addLookupRef(roundLookup.lastFailedToolByRunId.get(runId));
  }

  const usageByTurnKey = new Map<string, TurnRuntimeSummary>();
  const scopedRuntimeByTurnKey = new Map<string, TurnRuntimeSummary>();
  for (const entry of round.entries) {
    if (entry.kind !== 'turn' || !entry.runIds?.length) continue;
    const usage = summarizeTurnRuntime(roundLookup.runtimeByRunId, entry.usageRunIds ?? []);
    if (usage) usageByTurnKey.set(entry.key, usage);
    if (!entry.running) continue;
    const summary = summarizeTurnRuntime(roundLookup.runtimeByRunId, entry.runIds);
    if (summary) scopedRuntimeByTurnKey.set(entry.key, summary);
  }
  if (awaitingTurn?.runIds?.length) {
    const summary = summarizeTurnRuntime(roundLookup.runtimeByRunId, awaitingTurn.runIds);
    if (summary) scopedRuntimeByTurnKey.set(awaitingTurn.key, summary);
  }
  const mainRunRuntime =
    isLive && mainRunId ? summarizeTurnRuntime(roundLookup.runtimeByRunId, [mainRunId]) : undefined;

  const roundControlItems: Record<string, SessionItemView> = {};
  for (const runId of runIds) {
    const runItemId = `run:${runId}`;
    const runItem = stateItems[runItemId] ?? roundLookup.runControlByRunId.get(runId);
    if (runItem) roundControlItems[runItemId] = runItem;
  }

  let scopedPreviews: SessionViewState['previews'] = EMPTY_SETTLED_STATE_BASE.previews;
  let scopedReceivedPreviews: Record<string, string> = EMPTY_RECEIVED_PREVIEWS;
  let scopedToolPreviews: ReadonlySet<string> = EMPTY_TOOL_PREVIEWS;
  if (previewIds.size) {
    const previewMap: Record<string, SessionViewState['previews'][string]> = {};
    const receivedMap: Record<string, string> = {};
    const toolIds = new Set<string>();
    for (const id of previewIds) {
      const preview = statePreviews[id];
      if (!preview) continue;
      previewMap[id] = preview;
      if (preview.anchorItemId && stateItems[preview.anchorItemId]) {
        roundControlItems[preview.anchorItemId] = stateItems[preview.anchorItemId]!;
      }
      for (const kind of ['text', 'reasoning_summary', 'tool', 'tail'] as const) {
        const key = `${id}:${kind}`;
        if (key in receivedPreviews) receivedMap[key] = receivedPreviews[key]!;
      }
      if (toolPreviews.has(id)) toolIds.add(id);
    }
    if (Object.keys(previewMap).length > 0) {
      scopedPreviews = previewMap;
      scopedReceivedPreviews = receivedMap;
    }
    if (toolIds.size > 0) {
      scopedToolPreviews = toolIds;
    }
  }

  const slicedItems = [...roundItemsById.values()].sort(
    (a, b) =>
      (roundLookup.indexByItemId.get(a.itemId) ?? Number.MAX_SAFE_INTEGER) -
      (roundLookup.indexByItemId.get(b.itemId) ?? Number.MAX_SAFE_INTEGER)
  );

  const scopedFailureRuns = new Set<string>();
  const scopedDeliveredFiles = new Map<string, string[]>();
  for (const runId of runIds) {
    if (failureCards.runs.has(runId)) scopedFailureRuns.add(runId);
    const files = deliveredFilesByRun.get(runId);
    if (files) scopedDeliveredFiles.set(runId, files);
  }

  const scopedMemberRequests = new Map<string, SessionItemView>();
  for (const runId of contributionRunIds) {
    const request = memberRequests.get(runId);
    if (request) scopedMemberRequests.set(runId, request);
  }

  const scopedSavedPages = new Map<string, string>();
  for (const key of savedPageKeys) {
    const label = savedPages.get(key);
    if (label !== undefined) scopedSavedPages.set(key, label);
  }

  const scopedParallel = new Set<string>();
  for (const callId of callIds) {
    if (parallel.has(callId)) scopedParallel.add(callId);
  }

  const scopedMemberRows = new Map<string, MemberActivityRow>();
  for (const key of memberArrivalKeys) {
    const row = memberRowsByKey.get(key);
    if (row) scopedMemberRows.set(key, row);
  }

  const scopedApprovals = new Map<string, readonly ApprovalRequest[]>();
  for (const itemId of interactionItemIds) {
    const list = approvalsByItemId.get(itemId);
    if (list?.length) scopedApprovals.set(itemId, list);
  }

  const scopedBackgroundRuns = [...runIds].filter((runId) => backgroundRuns.has(runId));

  const sliceSession =
    isLive && settledStateBase.session && mainRunId !== undefined
      ? { ...settledStateBase.session, mainRunId }
      : settledStateBase.session;

  return {
    isLive,
    items: slicedItems,
    state: {
      ...settledStateBase,
      session: sliceSession,
      previews: scopedPreviews,
      items: roundControlItems
    },
    receivedPreviews: scopedReceivedPreviews,
    toolPreviews: scopedToolPreviews,
    conversationById: scopedConversation.size ? scopedConversation : EMPTY_CONVERSATION_BY_ID,
    pluginsByItemId: scopedPlugins.size ? scopedPlugins : EMPTY_PLUGINS_BY_ITEM_ID,
    failureCards:
      scopedRetained.size || scopedFailureRuns.size || scopedTaskReports.size
        ? { retained: scopedRetained, runs: scopedFailureRuns, taskReports: scopedTaskReports }
        : EMPTY_FAILURE_CARDS,
    memberRequests: scopedMemberRequests.size ? scopedMemberRequests : EMPTY_ITEM_MAP,
    deliveredFilesByRun: scopedDeliveredFiles.size
      ? scopedDeliveredFiles
      : EMPTY_DELIVERED_FILES_BY_RUN,
    savedPages: scopedSavedPages.size ? scopedSavedPages : EMPTY_SAVED_PAGES,
    parallel: scopedParallel.size ? scopedParallel : EMPTY_PARALLEL,
    memberRowsByKey: scopedMemberRows.size ? scopedMemberRows : EMPTY_MEMBER_ROWS,
    backgroundRunIds: scopedBackgroundRuns.length ? scopedBackgroundRuns : EMPTY_BACKGROUND_RUN_IDS,
    usageByTurnKey: usageByTurnKey.size ? usageByTurnKey : EMPTY_RUNTIME_BY_TURN_KEY,
    runtimeByTurnKey: scopedRuntimeByTurnKey.size
      ? scopedRuntimeByTurnKey
      : EMPTY_RUNTIME_BY_TURN_KEY,
    mainRunRuntime,
    approvalsByItemId: scopedApprovals.size ? scopedApprovals : EMPTY_APPROVALS_BY_ITEM_ID
  };
}

function areSessionRoundPropsEqual(
  prev: SessionRoundRowProps,
  next: SessionRoundRowProps
): boolean {
  if (prev.isLive || next.isLive) return false;
  return (
    sameTimelineRound(prev.round, next.round) &&
    prev.localOfficeReceipts === next.localOfficeReceipts &&
    prev.officeName === next.officeName &&
    prev.sessionKey === next.sessionKey &&
    prev.showPin === next.showPin &&
    prev.awaitingTurn === next.awaitingTurn &&
    prev.state.status === next.state.status &&
    prev.state.connection === next.state.connection &&
    prev.state.policyRevision === next.state.policyRevision &&
    prev.state.session?.id === next.state.session?.id &&
    prev.state.session?.projectId === next.state.session?.projectId &&
    Boolean(prev.state.session?.forkOrigin) === Boolean(next.state.session?.forkOrigin) &&
    prev.state.session?.stopEpoch === next.state.session?.stopEpoch &&
    sameRecordEntries(prev.state.items, next.state.items) &&
    sameItemArray(prev.items, next.items) &&
    sameMapEntries(prev.conversationById, next.conversationById, sameConversationNode) &&
    sameMapEntries(prev.pluginsByItemId, next.pluginsByItemId, samePluginRow) &&
    sameSetEntries(prev.failureCards.retained, next.failureCards.retained) &&
    sameMapEntries(prev.failureCards.taskReports, next.failureCards.taskReports, Object.is) &&
    sameSetEntries(prev.failureCards.runs, next.failureCards.runs) &&
    sameMapEntries(prev.memberRequests, next.memberRequests, Object.is) &&
    sameMapEntries(prev.deliveredFilesByRun, next.deliveredFilesByRun, sameStringArray) &&
    sameMapEntries(prev.savedPages, next.savedPages, Object.is) &&
    sameSetEntries(prev.parallel, next.parallel) &&
    sameMapEntries(prev.memberRowsByKey, next.memberRowsByKey, sameMemberActivityRow) &&
    prev.hasCollaboration === next.hasCollaboration &&
    prev.collaborationOnOpen === next.collaborationOnOpen &&
    sameStringArray(prev.backgroundRunIds, next.backgroundRunIds) &&
    sameMapEntries(prev.usageByTurnKey, next.usageByTurnKey, sameTurnRuntimeSummary) &&
    sameMapEntries(prev.runtimeByTurnKey, next.runtimeByTurnKey, sameTurnRuntimeSummary) &&
    sameTurnRuntimeSummary(prev.mainRunRuntime, next.mainRunRuntime) &&
    sameMapEntries(prev.approvalsByItemId, next.approvalsByItemId, sameApprovalRequestList) &&
    prev.renderApprovalInteraction === next.renderApprovalInteraction &&
    prev.branching === next.branching &&
    prev.restoring === next.restoring &&
    prev.restoreDisabled === next.restoreDisabled &&
    prev.presentation === next.presentation &&
    prev.hoistLivePlan === next.hoistLivePlan &&
    prev.runningTurnKey === next.runningTurnKey &&
    prev.watchedRunId === next.watchedRunId &&
    prev.agentProfile?.name === next.agentProfile?.name &&
    prev.agentProfile?.avatarUrl === next.agentProfile?.avatarUrl &&
    prev.callExtensions === next.callExtensions &&
    prev.openBrowserResource === next.openBrowserResource &&
    prev.remoteSession === next.remoteSession &&
    prev.draft === next.draft &&
    prev.interfaceLanguage === next.interfaceLanguage &&
    prev.renderInteraction === next.renderInteraction &&
    prev.onSurfaceApplied === next.onSurfaceApplied &&
    prev.onOpenArtifact === next.onOpenArtifact &&
    prev.onBranch === next.onBranch &&
    prev.onRestore === next.onRestore
  );
}

const SessionRoundRow = memo(function SessionRoundRow(props: SessionRoundRowProps): JSX.Element {
  const {
    round,
    showPin,
    awaitingTurn,
    state,
    items,
    receivedPreviews,
    toolPreviews,
    conversationById,
    pluginsByItemId,
    failureCards,
    memberRequests,
    deliveredFilesByRun,
    savedPages,
    parallel,
    memberRowsByKey,
    hasCollaboration,
    collaborationOnOpen,
    backgroundRunIds,
    usageByTurnKey,
    runtimeByTurnKey,
    mainRunRuntime,
    presentation,
    hoistLivePlan,
    runningTurnKey,
    agentProfile,
    callExtensions,
    openBrowserResource,
    remoteSession,
    draft,
    branching,
    restoring,
    restoreDisabled,
    approvalsByItemId,
    renderApprovalInteraction,
    renderInteraction,
    onSurfaceApplied,
    onOpenArtifact,
    onBranch,
    onRestore
  } = props;

  const desktop = useContext(DesktopSessionContext);
  const currentUser = useContext(AuthContext)?.user;
  const feedbackAvailable = !currentUser?.unavailableFeatures?.includes('sessionReplyFeedback');
  const routed = useInRouterContext();
  const executionOf = (reply: SessionItemView): ReplyExecution | undefined => {
    if (
      !desktop ||
      !routed ||
      presentation !== 'full' ||
      remoteSession ||
      draft ||
      state.connection === 'revoked'
    )
      return;
    const saved = conversationById.get(reply.itemId)?.item;
    if (saved?.kind !== 'agent_message' || saved.sessionId !== reply.sessionId) return;
    const { runId, externalActivity } = payloadOf(saved);
    if (externalActivity || typeof runId !== 'string' || !runId) return;
    return { runId, itemId: replyItemId(saved), sessionId: saved.sessionId };
  };

  const effectiveRenderInteraction =
    renderInteraction ??
    (renderApprovalInteraction
      ? (itemId: string) => {
          const list = approvalsByItemId.get(itemId);
          return list?.length ? renderApprovalInteraction(list) : null;
        }
      : undefined);

  const renderEntry = (
    entry: PresentationEntry,
    projectFileAction?: ProjectFileAction,
    linksInTurnActions = false
  ): JSX.Element | null => {
    if (entry.kind === 'item') {
      if (entry.memberArrival && hasCollaboration && collaborationOnOpen) {
        const row = memberRowsByKey.get(entry.memberArrival);
        return row ? (
          <MemberJoinCard key={entry.item.itemId} row={row} onOpen={collaborationOnOpen} />
        ) : null;
      }
      const node = conversationById.get(entry.item.itemId);
      const plugin = pluginsByItemId.get(entry.item.itemId);
      if (plugin) return <PluginProcessRow key={plugin.itemId} row={plugin} />;
      if (
        node &&
        entry.item.kind !== 'artifact_version' &&
        entry.item.kind !== 'resource_notice' &&
        (record(entry.item.payload)?.lastEventType === 'process.updated' ||
          ['skill', 'unavailable', 'context'].includes(node.process.kind))
      )
        return <ProcessNodeContent key={node.key} node={node} />;
    }
    if (entry.kind === 'turn') {
      const turnRuntime = entry.running
        ? runtimeByTurnKey.get(entry.key)
        : usageByTurnKey.get(entry.key);
      return (
        <AgentTurn
          key={entry.key}
          compact={presentation === 'assistant'}
          hoistLivePlan={hoistLivePlan}
          showInlineProgress={entry.key !== runningTurnKey}
          keepOpen={!!props.watchedRunId && !!entry.runIds?.includes(props.watchedRunId)}
          background={
            entry.background ||
            (!entry.foregroundContinuation &&
              backgroundRunIds.some((runId) => entry.runIds?.includes(runId)))
          }
          profile={turnAgentProfile(entry, items) ?? agentProfile}
          turn={entry}
          localOfficeReceipts={props.localOfficeReceipts}
          renderEntry={renderEntry}
          projectId={
            !remoteSession && !draft && state.connection !== 'revoked'
              ? state.session?.projectId
              : undefined
          }
          openProjectReceipt={
            remoteSession && !draft && state.connection !== 'revoked' ? onOpenArtifact : undefined
          }
          onOpenArtifact={onOpenArtifact}
          state={state}
          items={items}
          toolPreviews={toolPreviews}
          runtime={entry.runIds ? turnRuntime : mainRunRuntime}
          actions={renderTurnActions({
            turn: entry,
            feedbackAvailable,
            execution: entry.answer?.kind === 'item' ? executionOf(entry.answer.item) : undefined,
            presentation,
            runtime: usageByTurnKey.get(entry.key),
            state,
            memberRequests,
            onBranch,
            draft,
            remoteSession,
            branching,
            restoring
          })}
        />
      );
    }
    if (entry.kind === 'preview' && state.previews[entry.itemId]?.tool)
      return (
        <ToolDraftCard
          key={entry.itemId}
          state={state}
          itemId={entry.itemId}
          nameOf={(id) => props.officeName?.(state.session?.id ?? '', id)}
        />
      );
    if (entry.kind === 'preview') {
      const preview = state.previews[entry.itemId];
      return preview ? (
        <StreamingAgentMessage
          key={entry.itemId}
          sessionId={state.session?.id}
          runId={entry.runId}
          reasoningKey={JSON.stringify([state.session?.id, 'reasoning', entry.itemId])}
          epoch={preview.streamEpoch}
          attentionSources={!!round.head && payloadOf(round.head).origin === 'scheduled-task'}
          text={receivedPreviews[`${entry.itemId}:text`] ?? ''}
          summary={receivedPreviews[`${entry.itemId}:reasoning_summary`] ?? ''}
          tail={receivedPreviews[`${entry.itemId}:tail`] ?? ''}
          phase={previewPhase(state, entry.itemId)}
        />
      ) : null;
    }
    const item = entry.item;
    const payload = payloadOf(item);
    if (payload.lastEventType === 'model.routing.applied') {
      // A saved routing decision remains readable after the runtime is stopped.
      const route = sessionModelRouteSchema.safeParse(record(item.payload)?.modelRoute);
      return route.success ? (
        <ModelRoutingDecisionRow key={item.itemId} route={route.data} />
      ) : null;
    }
    const taskReport = failureCards.taskReports.get(item.itemId);
    if (taskReport) {
      const message = payload.failure?.message?.trim();
      return taskReport === 'missing' && message ? (
        <div className="sess-message-bubble" key={item.itemId}>
          <SessionMessageText text={message} />
        </div>
      ) : null;
    }
    if (failureCards.retained.has(item.itemId))
      return <RetainedFailureNotice key={item.itemId} item={item} />;
    if (
      payload.lastEventType === 'run.settled' &&
      ['failed', 'canceled', 'cancelled'].includes(payload.status ?? '')
    ) {
      if (payload.status === 'failed')
        return <FailureMessage key={item.itemId} item={item} items={items} />;
      return (
        <StatusNotice
          as="div"
          tone="info"
          key={item.itemId}
          className="sess-message-bubble"
          role="status"
        >
          <SessionMessageText text={interfaceCopy('已停止。')} />
        </StatusNotice>
      );
    }
    if (state.session?.forkOrigin && payloadOf(item).lastEventType === 'fork.created') return null;
    switch (item.kind) {
      case 'user_message':
        return (
          <UserMessageItem
            key={item.itemId}
            item={item}
            actions={renderUserActions({
              item,
              presentation,
              onRestore,
              draft,
              restoring,
              restoreDisabled,
              branching
            })}
          />
        );
      case 'agent_message': {
        const payload = payloadOf(item);
        if (
          payload.lastEventType === 'plugin.delivery' ||
          payload.lastEventType === 'application.delivery'
        ) {
          const media =
            payload.lastEventType === 'plugin.delivery'
              ? payload.pluginDelivery
              : payload.applicationDelivery;
          return (
            <PluginDeliveryMessage
              key={item.itemId}
              title={payload.title ?? interfaceCopy('插件结果')}
              text={payload.text ?? ''}
              {...(media ? { media } : {})}
              {...(routed &&
              !remoteSession &&
              !draft &&
              presentation === 'full' &&
              currentUser &&
              isLocalOwner(currentUser) &&
              state.session?.id === item.sessionId &&
              state.connection !== 'revoked' &&
              payload.lastEventType === 'plugin.delivery'
                ? {
                    localDelivery: {
                      sessionId: item.sessionId,
                      time: item.process?.endedAt ?? undefined,
                      archived: state.session.lifecycle === 'archived'
                    }
                  }
                : {})}
              {...(payload.lastEventType === 'plugin.delivery' && payload.document !== undefined
                ? { document: payload.document }
                : {})}
            />
          );
        }
        const links = linksInTurnActions ? null : renderReplyLinkActions(item, memberRequests);
        return (
          <AgentMessageItem
            key={item.itemId}
            item={item}
            projectFileAction={projectFileAction}
            memberReport={presentation === 'member'}
            attentionSources={
              payload.automationReply === true ||
              (!!round.head && payloadOf(round.head).origin === 'scheduled-task')
            }
            compactFailure={
              entry.retainedStep || (!!payload.runId && failureCards.runs.has(payload.runId))
            }
            deliveredFileIds={payload.runId ? deliveredFilesByRun.get(payload.runId) : undefined}
            pageLabel={savedPages.get(
              JSON.stringify([payload.runId, record(item.payload)?.callId])
            )}
            actions={
              links && (
                <div
                  className="sess-message-actions"
                  role="group"
                  aria-label={interfaceCopy('回复操作')}
                >
                  {links}
                </div>
              )
            }
          />
        );
      }
      case 'call':
        return (
          <Fragment key={item.itemId}>
            <RunTree
              renderInteraction={effectiveRenderInteraction}
              callExtensions={callExtensions && presentation !== 'assistant'}
              openBrowserResource={openBrowserResource}
              executionRelation
              key={item.itemId}
              item={item}
              projectId={
                !remoteSession && !draft && state.connection !== 'revoked'
                  ? state.session?.projectId
                  : undefined
              }
              children={entry.retainedStep ? [] : directCallChildren(item.itemId, items)}
              descendants={items}
              parallel={parallel}
              onOpenArtifact={onOpenArtifact}
            />
          </Fragment>
        );
      case 'question': {
        const payload = payloadOf(item);
        const answered = payload.status === 'resolved' || payload.status === 'answered';
        const stopped =
          payload.blocking === 'run' &&
          payload.stopEpoch !== undefined &&
          state.session &&
          payload.stopEpoch < state.session.stopEpoch;
        // DSH question takeover owns the composer seat; the transcript receives
        // only the durable answer. Approval interactions stay at their call.
        if (!answered && !stopped)
          return <Fragment key={item.itemId}>{effectiveRenderInteraction?.(item.itemId)}</Fragment>;
        return (
          <HostQuestionReply
            itemId={item.itemId}
            key={item.itemId}
            question={payload.question ?? interfaceCopy('需要你的回应')}
            answer={typeof payload.answer === 'string' ? payload.answer : undefined}
            answered={answered}
            followUpRefusal={
              payload.lastEventType === 'question.follow_up_refused'
                ? (payload.reason ?? '')
                : undefined
            }
          />
        );
      }
      case 'surface': {
        const payload = payloadOf(item);
        if (payload.surface && !remoteSession) {
          return (
            <SurfaceRenderer
              key={item.itemId}
              surface={payload.surface}
              onApplied={onSurfaceApplied}
            />
          );
        }
        return (
          <section
            key={item.itemId}
            className="sess-activity"
            data-status="ended"
            aria-label={interfaceCopy('动态界面')}
          >
            <div className="sess-activity-head">
              <span className="sess-activity-summary">
                {interfaceCopy('交互内容已更新，请打开最新界面查看。')}
              </span>
            </div>
          </section>
        );
      }
      case 'artifact_version': {
        return <ArtifactCard key={item.itemId} item={item} onOpen={onOpenArtifact} />;
      }
      case 'delivery': {
        const payload = payloadOf(item);
        const statusLabel =
          payload.status === 'completed'
            ? interfaceCopy('已完成')
            : payload.status === 'partial'
              ? interfaceCopy('部分完成')
              : payload.status === 'failed'
                ? interfaceCopy('发送失败')
                : payload.status === 'executing'
                  ? interfaceCopy('发送中')
                  : payload.status === 'approved'
                    ? interfaceCopy('已确认，待发送')
                    : interfaceCopy('待确认');
        const receiptsByTarget = new Map(
          (payload.receipts ?? []).map((receipt) => [receipt.targetId, receipt.outcome])
        );
        return (
          <section
            key={item.itemId}
            className="sess-activity"
            data-status={
              payload.status === 'completed'
                ? 'ended'
                : payload.status === 'failed'
                  ? 'error'
                  : 'waiting'
            }
            aria-label={interfaceCopy('交付')}
          >
            <div className="sess-activity-head">
              <span className="sess-activity-summary">
                {interfaceCopy('交付 · ')}
                {statusLabel}
              </span>
            </div>
            {(payload.items ?? []).length ? (
              <ul className="sess-delivery-items">
                {(payload.items ?? []).map((entry) => (
                  <li key={`${entry.resourceId}@${entry.versionRef}`}>
                    <SessionResourceName
                      sessionId={item.sessionId}
                      resourceId={entry.resourceId}
                      versionRef={entry.versionRef}
                    />
                  </li>
                ))}
              </ul>
            ) : null}
            {(payload.targets ?? []).length ? (
              <ul className="sess-delivery-targets">
                {(payload.targets ?? []).map((target) => {
                  const outcome = receiptsByTarget.get(target.targetId);
                  return (
                    <li
                      key={target.targetId}
                      data-outcome={
                        outcome ??
                        (['completed', 'failed'].includes(payload.status ?? '')
                          ? 'unknown'
                          : 'pending')
                      }
                    >
                      {target.kind} · {target.destination} ·{' '}
                      {outcome === 'succeeded'
                        ? interfaceCopy('已送达')
                        : outcome === 'failed'
                          ? interfaceCopy('发送失败')
                          : outcome === 'unknown'
                            ? interfaceCopy('结果待核对')
                            : ['completed', 'failed'].includes(payload.status ?? '')
                              ? interfaceCopy('结果待核对')
                              : interfaceCopy('待发送')}
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </section>
        );
      }
      case 'resource_notice': {
        const payload = payloadOf(item);
        // Content relations carry their own honest summary (supersedes
        // invalidates older-version validations).
        // An update only matters here when earlier checks no longer hold.
        if (payload.fromContentRef || payload.relation === 'supersedes') {
          return payload.staled ? (
            <p key={item.itemId} className="sess-notice-item" data-kind="resource_notice">
              {interfaceCopy('文件已更新。 依赖旧版本的验证需要重新检查。')}
            </p>
          ) : null;
        }
        if (payload.lastEventType === 'resource.unlinked') {
          return (
            <p key={item.itemId} className="sess-notice-item" data-kind="resource_notice">
              {interfaceCopy('已移除文件引用。')}
            </p>
          );
        }
        // Attachments already appear with their message; ordinary resource links
        // remain in the session ledger without adding a second timeline entry.
        return null;
      }
      case 'plan':
        return <PlanItem key={item.itemId} item={item} />;
      default: {
        const handoff = taskHandoffOf(item);
        if (handoff)
          return (
            <p key={item.itemId} className="sess-notice-item" data-kind="task-handoff">
              {interfaceCopy(taskHandoffLabel(handoff.mode))}
              <span className="sess-task-handoff-text">{handoff.task}</span>
              {handoff.reason ? (
                <span className="sess-task-handoff-reason">{handoff.reason}</span>
              ) : null}
            </p>
          );
        if (payloadOf(item).lastEventType === 'keebot.handoff')
          return (
            <KeeHandoffNotice
              key={item.itemId}
              homeSessionId={payloadOf(item).homeSessionId}
              excerpt={payloadOf(item).excerpt}
            />
          );
        if (payloadOf(item).memory) {
          return !remoteSession ? (
            <PluginSurface
              key={item.itemId}
              slot="session.event"
              event={{
                kind: 'memory',
                sessionId: item.sessionId,
                callItemId: payloadOf(item).memory!.callItemId
              }}
            />
          ) : null;
        }
        if (payloadOf(item).decision) {
          const decision = payloadOf(item).decision!;
          if (decision.point !== 'tool.execution.admit' || decision.status === 'applied')
            return null;
          return (
            <p key={item.itemId} className="sess-notice-item" data-kind="decision">
              {interfaceCopy('本次操作的自动审查未生效。')}
            </p>
          );
        }
        if (payloadOf(item).modelMessageProjection) {
          const payload = payloadOf(item);
          const message =
            payload.status === 'canceled' || payload.status === 'cancelled'
              ? interfaceCopy('已停止。')
              : payload.status === 'failed'
                ? knownFailureText(payload)
                : undefined;
          return message ? (
            <StatusNotice
              as="div"
              tone="info"
              key={item.itemId}
              className="sess-message-bubble"
              role="status"
            >
              <SessionMessageText text={message} />
            </StatusNotice>
          ) : null;
        }
        if (payloadOf(item).skillUpgradeId && !remoteSession)
          return (
            <div key={item.itemId}>
              <p className="sess-notice-item">{payloadOf(item).text ?? payloadOf(item).summary}</p>
              <SkillUpgradeItem
                item={item}
                requestId={payloadOf(item).skillUpgradeId!}
                onChanged={onSurfaceApplied}
              />
            </div>
          );
        // notice / resource_notice and any future kind: readable line.
        return (
          <p key={item.itemId} className="sess-notice-item" data-kind={item.kind}>
            {payloadOf(item).text ?? payloadOf(item).summary ?? item.kind}
          </p>
        );
      }
    }
  };

  return (
    <TimelineRound
      anchor={round.key}
      showPin={showPin}
      head={
        round.head
          ? {
              item: round.head,
              actions: renderUserActions({
                item: round.head,
                presentation,
                onRestore,
                draft,
                restoring,
                restoreDisabled,
                branching
              }),
              undo: renderRestoreButton({
                item: round.head,
                onRestore,
                draft,
                restoring,
                restoreDisabled,
                branching
              })
            }
          : undefined
      }
    >
      <QuestionResultSequence entries={round.entries} renderEntry={renderEntry} />
      {round.linkedFiles && <LinkedFileCards files={round.linkedFiles} open={onOpenArtifact} />}
      {awaitingTurn ? (
        <AgentTurn
          compact={presentation === 'assistant'}
          hoistLivePlan={hoistLivePlan}
          showInlineProgress={awaitingTurn.key !== runningTurnKey}
          turn={awaitingTurn}
          profile={turnAgentProfile(awaitingTurn, items) ?? agentProfile}
          renderEntry={renderEntry}
          state={state}
          items={items}
          toolPreviews={toolPreviews}
          runtime={awaitingTurn.runIds ? runtimeByTurnKey.get(awaitingTurn.key) : mainRunRuntime}
        />
      ) : null}
    </TimelineRound>
  );
}, areSessionRoundPropsEqual);

function UnplacedSessionFiles({
  files,
  open
}: {
  files: readonly TimelineFile[];
  open?: SessionTimelineProps['onOpenArtifact'] | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <section className="sess-unplaced-files">
      <h3>{interfaceCopy('会话文件')}</h3>
      <LinkedFileCards files={expanded ? files : files.slice(0, 3)} open={open} />
      {files.length > 3 && (
        <ActionButton type="text" aria-expanded={expanded} onClick={() => setExpanded((x) => !x)}>
          {interfaceCopy(expanded ? '收起' : '更多文件')}
        </ActionButton>
      )}
    </section>
  );
}

export default function SessionTimeline({
  deliveries,
  presentation = 'full',
  collaboration,
  hoistLivePlan = false,
  backgroundRunIds: suppliedBackgroundRuns = EMPTY_BACKGROUND_RUN_IDS,
  connectionRequests: requests = EMPTY_CONNECTION_REQUESTS,
  state,
  agentProfile,
  supplementalEntries = EMPTY_SUPPLEMENTAL_ENTRIES,
  processDefinitions: suppliedDefinitions,
  approvalsByItemId = EMPTY_APPROVALS_BY_ITEM_ID,
  renderApprovalInteraction,
  renderInteraction,
  callExtensions,
  openBrowserResource,
  draft,
  emptyMessage,
  sessionKey = state.session?.id ?? 'new',
  bottomRequest = 0,
  outgoingMessage,
  inheritedMessages = EMPTY_INHERITED_MESSAGES,
  showForkOrigin = true,
  hasOlder = false,
  loadingOlder = false,
  olderHistoryFailed = false,
  onLoadOlder,
  onSurfaceApplied,
  onOpenArtifact,
  onBranch,
  branching,
  onRestore,
  onReferenceLink,
  restoring,
  restoreDisabled,
  onOpenSession,
  scrollIntro,
  children,
  tail
}: SessionTimelineProps): JSX.Element {
  const remoteSession = useRemoteSession();
  const auth = useContext(AuthContext);
  const viewer = auth?.user;
  const keepProcessHistory = useKeepProcessHistory();
  const canOpenLocalOffice =
    !draft &&
    !remoteSession &&
    !state.session?.remoteAccess &&
    !state.session?.externalHistoryOnly &&
    !state.session?.externalAgent &&
    state.status === 'ready' &&
    state.role === 'owner' &&
    state.connection !== 'revoked' &&
    deliveries === undefined &&
    auth?.status === 'authenticated' &&
    isLocalOwner(viewer) &&
    hostCapability('mobileRuntime');
  const interfaceLanguage = useInterfaceLanguage();
  const backgroundRunIds = useEquivalentValue(suppliedBackgroundRuns, sameStringArray);
  const processDefinitions = useEquivalentValue(suppliedDefinitions, sameProcessDefinitions);
  const connectionRequests = requests.length ? requests : EMPTY_CONNECTION_REQUESTS;
  const { assembler, registrations } = useMemo(
    () => ({
      assembler: new ConversationAssembler(new ConversationRegistry()),
      registrations: new Map<
        string,
        { present: ConversationDefinition['present']; dispose: () => void }
      >()
    }),
    [sessionKey, state.policyRevision]
  );
  // Contribution arrays are recomposed by the page. Preserve node caches when
  // their definitions are unchanged, and dispose only removed/changed owners.
  const definitions = new Map(
    (processDefinitions ?? []).map((definition) => [definition.kind, definition])
  );
  for (const [kind, registration] of registrations) {
    if (definitions.get(kind)?.present === registration.present) continue;
    registration.dispose();
    registrations.delete(kind);
  }
  for (const [kind, definition] of definitions) {
    if (!registrations.has(kind))
      registrations.set(kind, {
        present: definition.present,
        dispose: assembler.registry.register(definition)
      });
  }
  const actionHandlersRef = useRef({
    onSurfaceApplied,
    onOpenArtifact,
    onBranch,
    openBrowserResource,
    onRestore,
    collaborationOnOpen: collaboration?.onOpen
  });
  useLayoutEffect(() => {
    actionHandlersRef.current = {
      onSurfaceApplied,
      onOpenArtifact,
      onBranch,
      openBrowserResource,
      onRestore,
      collaborationOnOpen: collaboration?.onOpen
    };
  });
  const handleSurfaceApplied = useCallback(() => {
    actionHandlersRef.current.onSurfaceApplied();
  }, []);
  const handleOpenArtifact = useCallback(
    (...args: [resourceId: string, versionRef: string, mode?: 'snapshot']) => {
      actionHandlersRef.current.onOpenArtifact?.(...args);
    },
    []
  );
  const handleBranch = useCallback((from: BranchFrom) => {
    actionHandlersRef.current.onBranch?.(from);
  }, []);
  const handleOpenBrowserResource = useCallback(async (resourceId: string) => {
    const open = actionHandlersRef.current.openBrowserResource;
    if (!open) throw new Error(interfaceCopy('本次运行的网页已不可用。'));
    await open(resourceId);
  }, []);
  const handleRestore = useCallback((inputSeq: number) => {
    actionHandlersRef.current.onRestore?.(inputSeq);
  }, []);
  const handleCollaborationOpen = useCallback((key: string, name: string) => {
    actionHandlersRef.current.collaborationOnOpen?.(key, name);
  }, []);

  const scrollRef = useRef<HTMLDivElement>(null);
  const introRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const hasIntro = Boolean(scrollIntro);
  const [pinned, setPinned] = useState(!hasIntro);
  const [scrollable, setScrollable] = useState(true);
  const pinnedRef = useRef(!hasIntro);
  const programmaticTop = useRef<number | undefined>(undefined);
  const previousScrollTop = useRef(0);
  const touchStartY = useRef<number | undefined>(undefined);
  const historyWheel = useRef<{ at: number; requested: boolean } | undefined>(undefined);
  const prefetchingHistory = useRef(false);
  const previousSessionKey = useRef(sessionKey);
  const previousBottomRequest = useRef(bottomRequest);
  const historyStart = () => introRef.current?.offsetHeight ?? 0;
  const setFollowing = (following: boolean) => {
    if (following) prefetchingHistory.current = false;
    pinnedRef.current = following;
    setPinned(following);
  };
  const moveTo = (top: number) => {
    const node = scrollRef.current;
    if (!node) return;
    const target = Math.max(0, Math.min(top, node.scrollHeight - node.clientHeight));
    if (Math.abs(node.scrollTop - target) <= 1) return;
    node.scrollTop = target;
    programmaticTop.current = node.scrollTop;
    previousScrollTop.current = node.scrollTop;
  };
  const followBottom = () => {
    const node = scrollRef.current;
    if (!node || !pinnedRef.current) return;
    const bottom = node.scrollHeight - node.clientHeight;
    const projection = contentRef.current?.lastElementChild;
    const lastRound = projection?.classList.contains('sess-chat-projection')
      ? projection.lastElementChild
      : null;
    if (bottom > 0 && lastRound?.matches('.sess-round')) {
      const round = lastRound.getBoundingClientRect();
      const tailHeight = node.lastElementChild?.getBoundingClientRect().height ?? 0;
      // The column's bottom padding should not push a question out of a viewport
      // that can show the entire latest exchange above the status row.
      if (round.height > 0 && round.height <= node.clientHeight - tailHeight) {
        const start = node.scrollTop + round.top - node.getBoundingClientRect().top;
        moveTo(Math.min(bottom, start));
        return;
      }
    }
    moveTo(bottom);
  };
  const [newContent, setNewContent] = useState(false);
  const olderRequest = useRef<Promise<void> | undefined>(undefined);
  const olderRequestBoundary = useRef<'question' | undefined>(undefined);
  const readingPosition = useRef<{
    anchors: { element: HTMLElement; attribute: string; key: string; offset: number }[];
    height: number;
    top: number;
  }>(undefined);
  const rememberPosition = () => {
    const node = scrollRef.current;
    if (!node) return;
    const rootTop = node.getBoundingClientRect().top;
    const rootBottom = rootTop + node.clientHeight;
    const rounds = contentRef.current?.querySelectorAll<HTMLElement>(
      ':scope > .sess-chat-projection > .sess-round[data-timeline-anchor]'
    );
    const round = rounds?.[firstTimelineEdgeAfter(rounds, rootTop, 'bottom')];
    const anchors: NonNullable<typeof readingPosition.current>['anchors'] = [];
    if (round) {
      // A prepended question may regroup or replace the round. Keep the identities of
      // the visible message and process rows so they survive that reconstruction.
      for (const element of round.querySelectorAll<HTMLElement>(readingAnchorSelector)) {
        const rect = element.getBoundingClientRect();
        if (rect.bottom <= rootTop || rect.top >= rootBottom || rect.bottom <= rect.top) continue;
        const attribute = readingAnchorAttributes.find((name) => element.hasAttribute(name))!;
        const key = element.getAttribute(attribute)!;
        if (anchors.some((anchor) => anchor.key === key)) continue;
        anchors.push({ element, attribute, key, offset: rect.top - rootTop });
        if (anchors.length === 2) break;
      }
      anchors.push({
        element: round,
        attribute: 'data-timeline-anchor',
        key: round.dataset.timelineAnchor!,
        offset: round.getBoundingClientRect().top - rootTop
      });
    }
    readingPosition.current = { anchors, height: node.scrollHeight, top: node.scrollTop };
  };
  const previousContent = useRef<{
    items: SessionItemView[];
    firstItemId: string | undefined;
    previews: Record<string, string>;
    ready: boolean;
    inheritedCount: number;
  }>(undefined);
  const followThreshold = 96;
  const wheelIdleMs = 180;
  const requestOlder = (until?: 'question') => {
    if (!hasOlder || loadingOlder || olderRequest.current || !onLoadOlder) return false;
    const request = onLoadOlder(until);
    olderRequest.current = request;
    olderRequestBoundary.current = until;
    const release = () => {
      if (olderRequest.current === request) olderRequest.current = undefined;
    };
    void request.then(release, release);
    return true;
  };
  const requestOlderForScroll = () => {
    const wheel = historyWheel.current;
    if (wheel && performance.now() - wheel.at <= wheelIdleMs) {
      if (!wheel.requested) wheel.requested = requestOlder();
      return;
    }
    requestOlder();
  };
  const readEarlierAtEdge = (
    node: HTMLDivElement,
    target: EventTarget,
    request: () => void = requestOlder
  ) => {
    const start = historyStart();
    if (
      !hasOlder ||
      olderHistoryFailed ||
      node.scrollTop > start + 1 ||
      (start > 0 && node.scrollTop + node.clientHeight <= start)
    )
      return;
    for (
      let inner = target instanceof HTMLElement ? target : null;
      inner && inner !== node;
      inner = inner.parentElement
    ) {
      if (inner.scrollTop > 1 && /auto|scroll|overlay/.test(getComputedStyle(inner).overflowY))
        return;
    }
    setFollowing(false);
    prefetchingHistory.current = true;
    rememberPosition();
    request();
  };

  const ordered = useMemo(() => orderedItems(state), [state.items, state.itemOrder, state.inputs]);
  const localOfficeReceipts = useEquivalentValue(
    useMemo(() => {
      const receipts = new Map<string, LocalOfficeSave>();
      if (!canOpenLocalOffice) return receipts;
      const managed = new Set<string>();
      for (const item of ordered) {
        if (item.sessionId !== state.session?.id) continue;
        if (item.kind !== 'artifact_version' && item.kind !== 'resource_notice') continue;
        const p = record(item.payload);
        if (
          typeof p?.resourceId === 'string' &&
          (item.kind === 'artifact_version' ||
            p.relation === 'artifact_delivery' ||
            p.unlinked ||
            p.lastEventType === 'resource.unlinked')
        )
          managed.add(p.resourceId);
      }
      for (const item of ordered) {
        if (
          item.sessionId !== state.session?.id ||
          item.kind !== 'call' ||
          record(item.payload)?.externalActivity
        )
          continue;
        const saved = officeArtifactReceipt(item);
        if (!saved || managed.has(saved.resourceId)) continue;
        const output = record(officeCallReceipt(item.payload)?.output);
        const name = officeFileName(output);
        if (name && typeof output?.documentId === 'string' && output.documentId)
          receipts.set(item.itemId, {
            documentId: output.documentId,
            name,
            ...(typeof output.sizeBytes === 'number' ? { sizeBytes: output.sizeBytes } : {}),
            versionRef: saved.versionRef
          });
      }
      return receipts;
    }, [ordered, canOpenLocalOffice, state.session?.id]),
    (a, b) =>
      sameMapEntries(
        a,
        b,
        (x, y) =>
          x.documentId === y.documentId &&
          x.name === y.name &&
          x.sizeBytes === y.sizeBytes &&
          x.versionRef === y.versionRef
      )
  );
  const files = useMemo(
    () => visibleSessionFiles(state.session?.id ?? '', ordered, deliveries),
    [state.session?.id, ordered, deliveries]
  );
  const items = useMemo(() => {
    if (!deliveries) return ordered;
    const active = new Set(files.map((file) => JSON.stringify([file.resourceId, file.versionRef])));
    return ordered.filter((item) => {
      if (item.kind !== 'artifact_version') return true;
      const p = record(item.payload);
      return active.has(JSON.stringify([p?.resourceId, p?.versionRef]));
    });
  }, [ordered, deliveries, files]);
  const roundLookup = useMemo(
    () => buildRoundLookupIndex(items, interfaceLanguage),
    [items, interfaceLanguage]
  );
  const pluginsByItemId = useMemo(
    () => new Map(sessionPluginRows(items).map((row) => [row.itemId, row] as const)),
    [items]
  );
  const failureCards = useMemo(() => {
    const retained = new Set<string>();
    const runs = new Set<string>();
    const taskReports = new Map<string, 'delivered' | 'missing'>();
    const answeredRuns = new Set<string>();
    for (const item of items) {
      if (item.kind !== 'agent_message') continue;
      const { runId, phase, text } = payloadOf(item);
      if (runId && phase === 'final_answer' && typeof text === 'string' && text.trim())
        answeredRuns.add(runId);
    }
    for (const item of items) {
      const runId = payloadOf(item).runId;
      if (isTaskBlockSettlement(item, items)) {
        taskReports.set(item.itemId, runId && answeredRuns.has(runId) ? 'delivered' : 'missing');
        continue;
      }
      if (!retainsFailedWork(item)) continue;
      retained.add(item.itemId);
      if (runId) runs.add(runId);
    }
    return { retained, runs, taskReports };
  }, [items]);
  const memberRequests = useMemo(
    () =>
      new Map(
        items.flatMap((item) =>
          item.sessionId === state.session?.id &&
          item.kind === 'user_message' &&
          item.requestedExecution
            ? [[item.requestedExecution.runId, item] as const]
            : []
        )
      ),
    [items, state.session?.id]
  );
  const deliveredFilesByRun = useMemo(() => {
    const files = new Map<string, string[]>();
    for (const item of items) {
      if (item.kind !== 'agent_message') continue;
      const payload = payloadOf(item);
      const media =
        payload.lastEventType === 'plugin.delivery'
          ? payload.pluginDelivery
          : payload.lastEventType === 'application.delivery'
            ? payload.applicationDelivery
            : undefined;
      if (!payload.runId || !media?.artifactId) continue;
      const ids = files.get(payload.runId) ?? [];
      ids.push(media.artifactId);
      if (media.evidenceId) ids.push(media.evidenceId);
      for (const file of media.attachments ?? []) ids.push(file.artifactId);
      files.set(payload.runId, ids);
    }
    return files;
  }, [items]);
  const savedPages = useMemo(() => savedPageMessages(items), [items]);
  // Streaming text belongs to the live row. The projection needs only the preview's seat.
  const previewLayout = useEquivalentValue(
    useMemo(() => conversationPreviewLayout(state), [state.previews, state.items]),
    samePreviewLayout
  );
  const conversation = useMemo(
    () => assembleSessionConversation(state, assembler, items, previewLayout),
    [state.conversationEvents, assembler, items, processDefinitions, previewLayout]
  );
  const statusPreviews = Object.values(state.previews).some(
    (preview) => preview.modelRetry?.progress || preview.modelThinking?.active
  )
    ? state.previews
    : undefined;
  const entries = useMemo(
    () =>
      withMemberArrivals(
        presentationEntries(
          state,
          conversation,
          failureCards.retained,
          connectionRequests,
          items,
          failureCards.taskReports,
          keepProcessHistory
        ),
        collaboration?.members ?? [],
        state
      ),
    [
      state.inputs,
      state.liveRun,
      state.session,
      state.connection,
      state.items,
      statusPreviews,
      connectionRequests.length ? state : undefined,
      conversation,
      failureCards,
      keepProcessHistory,
      collaboration?.members,
      connectionRequests,
      items
    ]
  );
  const parallel = useMemo(() => parallelDelegations(items), [items]);
  const toolPreviews = useMemo(() => {
    const ids: string[] = [];
    for (const [id, preview] of Object.entries(state.previews)) {
      if (preview.tool) ids.push(id);
    }
    return ids.length ? new Set(ids) : EMPTY_TOOL_PREVIEWS;
  }, [state.previews]);
  // Incoming data, not reveal animation, scrolling, or an expanded disclosure.
  const receivedPreviews = useMemo(
    () =>
      Object.fromEntries<string>([
        ...Object.keys(state.previews).flatMap((id) =>
          (['text', 'reasoning_summary', 'tool', 'tail'] as const).map((kind): [string, string] => [
            `${id}:${kind}`,
            kind === 'tail' ? previewTail(state, id) : previewText(state, id, kind)
          ])
        )
      ]),
    [state.previews]
  );

  useLayoutEffect(() => {
    if (previousSessionKey.current !== sessionKey) {
      previousSessionKey.current = sessionKey;
      previousContent.current = undefined;
      olderRequest.current = undefined;
      olderRequestBoundary.current = undefined;
      programmaticTop.current = undefined;
      previousScrollTop.current = scrollRef.current?.scrollTop ?? 0;
      touchStartY.current = undefined;
      historyWheel.current = undefined;
    }
    readingPosition.current = undefined;
    prefetchingHistory.current = false;
    const following = !hasIntro || previousBottomRequest.current !== bottomRequest;
    previousBottomRequest.current = bottomRequest;
    setFollowing(following);
    setNewContent(false);
    if (following) followBottom();
    else moveTo(0);
  }, [sessionKey, bottomRequest, hasIntro]);

  useLayoutEffect(() => {
    if (!outgoingMessage) return;
    setFollowing(true);
    setNewContent(false);
    followBottom();
  }, [outgoingMessage]);

  const updateReadingPosition = (node: HTMLDivElement) => {
    const top = node.scrollTop;
    const expected = programmaticTop.current;
    const delta = top - previousScrollTop.current;
    programmaticTop.current = undefined;
    previousScrollTop.current = top;
    if ((expected !== undefined && Math.abs(top - expected) <= 1) || delta === 0) return;

    const start = historyStart();
    const readingEarlier =
      delta < 0 &&
      hasOlder &&
      (start === 0 || top + node.clientHeight > start) &&
      top <= start + Math.max(240, node.clientHeight);
    if (delta > 0) prefetchingHistory.current = false;
    const following =
      !readingEarlier && node.scrollHeight - top - node.clientHeight <= followThreshold;
    setFollowing(following);
    if (following) setNewContent(false);
    else rememberPosition();
    if (readingEarlier && !olderHistoryFailed) {
      prefetchingHistory.current = true;
      requestOlderForScroll();
    }
  };

  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    const previous = previousContent.current;
    const position = readingPosition.current;
    const historyPrepended =
      (previous?.firstItemId !== undefined && state.itemOrder.indexOf(previous.firstItemId) > 0) ||
      inheritedMessages.length > (previous?.inheritedCount ?? 0);
    if (historyPrepended && position && !pinnedRef.current) {
      // Measure the same visible row after pagination, independently of changes below it.
      const rootTop = node.getBoundingClientRect().top;
      let target = position.top + node.scrollHeight - position.height;
      for (const { element, attribute, key, offset } of position.anchors) {
        const current = element.isConnected
          ? element
          : Array.from(node.querySelectorAll(`[${attribute}]`)).find(
              (candidate) => candidate.getAttribute(attribute) === key
            );
        const rect = current?.getBoundingClientRect();
        if (!rect || rect.bottom <= rect.top) continue;
        target = node.scrollTop + rect.top - rootTop - offset;
        break;
      }
      moveTo(target);
      rememberPosition();
    }
    if (previous?.ready && !pinnedRef.current) {
      const previewChanged = Object.entries(receivedPreviews).some(
        ([key, text]) => text.length > 0 && text !== previous.previews[key]
      );
      if (previewChanged) setNewContent(true);
      else if (previous.items !== items) {
        const known = new Map(previous.items.map((item) => [item.itemId, item.revision]));
        const last = items.at(-1);
        const appended = last && !known.has(last.itemId);
        const changed = items.some(
          (item) => known.has(item.itemId) && known.get(item.itemId) !== item.revision
        );
        if (changed || appended) setNewContent(true);
      }
    }
    previousContent.current = {
      items,
      firstItemId: state.itemOrder[0],
      previews: receivedPreviews,
      ready: state.status === 'ready',
      inheritedCount: inheritedMessages.length
    };
  }, [
    items,
    receivedPreviews,
    state.itemOrder,
    state.status,
    state.previews,
    pinned,
    inheritedMessages
  ]);

  useLayoutEffect(() => {
    followBottom();
  }, [state.items, state.inputs, inheritedMessages.length]);

  const streamingItemIds = Object.keys(state.previews);
  const lastEntry = entries.at(-1);
  // Keep progress visible between admission and the first execution step.
  const awaitingReply =
    lastEntry?.kind === 'item' &&
    lastEntry.item.kind === 'user_message' &&
    (state.liveRun != null ||
      (!state.session?.dispatchPaused &&
        state.inputs.some(
          (input) =>
            input.kind === 'advance' &&
            input.status === 'accepted' &&
            input.id === record(lastEntry.item.payload)?.inputId
        ))) &&
    !entries.some((entry) => entry.kind === 'turn' && entry.running);
  const awaitingRunId = liveRootRunId(state);
  const awaitingSince =
    (awaitingReply && awaitingRunId
      ? runInputStartTimes(state.inputs).get(awaitingRunId)
      : undefined) ?? (lastEntry?.kind === 'item' ? timeOf(lastEntry.item) : undefined);
  const awaitingTurn: TurnEntry | undefined = awaitingReply
    ? {
        kind: 'turn',
        key: 'awaiting',
        ...(awaitingRunId ? { runIds: [awaitingRunId] } : {}),
        inline: [],
        surfaces: [],
        files: [],
        notices: [],
        running: true,
        live: state.liveRun ? liveModelActivity(state, awaitingRunId) : { kind: 'starting' },
        ...(awaitingSince !== undefined ? { startedAt: awaitingSince } : {})
      }
    : undefined;
  const backgroundRuns = useMemo(() => new Set(backgroundRunIds), [backgroundRunIds]);
  const activeTurn = tail
    ? (awaitingTurn ??
      entries.findLast(
        (entry): entry is TurnEntry =>
          entry.kind === 'turn' &&
          entry.running &&
          (awaitingRunId
            ? !!entry.runIds?.includes(awaitingRunId)
            : entry.foregroundContinuation ||
              (!entry.background && !entry.runIds?.some((id) => backgroundRuns.has(id))))
      ))
    : undefined;
  const runningTurn =
    activeTurn &&
    activeTurn.live?.kind !== 'model-retry' &&
    liveTaskStatus(activeTurn.live ?? { kind: 'running' }) === 'running'
      ? activeTurn
      : undefined;
  const liveId = activeTurn?.runIds?.at(-1) ?? awaitingRunId;
  const [watchedRunId, setWatchedRunId] = useState<string>();
  useEffect(() => {
    if (liveId) setWatchedRunId(liveId);
  }, [liveId]);
  // A question asked in one round splits into rounds of its own.
  const { grouped: rounds, unplaced } = useMemo(() => {
    const grouped: TimelineRoundData[] = [];
    for (const entry of entries) {
      if (entry.kind === 'item' && entry.item.kind === 'user_message') {
        grouped.push({ key: entry.item.itemId, head: entry.item, entries: [] });
        continue;
      }
      if (!grouped.length) grouped.push({ key: 'lead', entries: [] });
      grouped.at(-1)!.entries.push(entry);
    }
    const { byRound, byTurn, projectFilesByTurn } = placeSessionFiles(
      state.session?.id ?? '',
      grouped,
      items,
      files
    );
    for (const round of grouped) {
      round.linkedFiles = byRound.get(round.key);
      if (projectFilesByTurn.size || byTurn.size)
        round.entries = round.entries.map((entry) => {
          if (entry.kind !== 'turn') return entry;
          const projectFiles = projectFilesByTurn.get(entry),
            linkedFiles = byTurn.get(entry);
          if (!projectFiles && !linkedFiles) return entry;
          return {
            ...entry,
            ...(projectFiles && { projectFiles }),
            ...(linkedFiles && { linkedFiles })
          };
        });
    }
    return { grouped, unplaced: byRound.get('') };
  }, [entries, items, files, state.session?.id]);

  const memberRows = useMemo(
    () => memberActivityRows(collaboration?.members ?? [], state, viewer),
    [collaboration?.members, state.items, viewer, interfaceLanguage]
  );
  const memberRowsByKey = useMemo(
    () => (memberRows.length ? new Map(memberRows.map((r) => [r.key, r])) : EMPTY_MEMBER_ROWS),
    [memberRows]
  );
  const rosterHistoryKey = useRef<string | undefined>(undefined);
  const fillHistory = useEffectEvent(() => {
    const node = scrollRef.current;
    if (
      draft ||
      presentation !== 'full' ||
      state.status !== 'ready' ||
      !hasOlder ||
      loadingOlder ||
      olderHistoryFailed ||
      !node?.clientHeight
    )
      return;

    // Keep a screen of history available on open. While browsing, replenish before
    // reaching the top and leave room for more than one scroll gesture.
    const start = historyStart();
    const needsHistoryBuffer = pinnedRef.current
      ? node.scrollHeight - start < 2 * node.clientHeight
      : prefetchingHistory.current && node.scrollTop - start < 2 * node.clientHeight;
    if (!needsHistoryBuffer) prefetchingHistory.current = false;
    const lead = rounds[0]?.key === 'lead' ? rounds[0] : undefined;
    const leadBounds =
      pinnedRef.current && lead
        ? node.querySelector('[data-timeline-anchor="lead"]')?.getBoundingClientRect()
        : undefined;
    // The visible start can be a reply whose admitted question is on an older page.
    const leadTurns = lead?.entries.filter(
      (entry): entry is TurnEntry => entry.kind === 'turn' && !entry.background
    );
    const needsRoundStart =
      leadBounds !== undefined &&
      leadBounds.bottom > node.getBoundingClientRect().top &&
      (remoteSession ||
        needsHistoryBuffer ||
        leadBounds.bottom - leadBounds.top <= node.clientHeight) &&
      !!leadTurns?.length &&
      (leadTurns.some(
        (turn) =>
          turn.inputSeq !== undefined &&
          !rounds.some(
            ({ head }) =>
              head && (head.process?.inputSeq ?? payloadOf(head).inputSeq) === turn.inputSeq
          )
      ) ||
        (rounds.length === 1 &&
          state.inputs.some(
            (input) =>
              input.kind !== 'context' &&
              input.status !== 'queued' &&
              input.status !== 'withdrawn' &&
              !state.items[`input:${input.id}`]
          )));
    // A collaboration can start before the visible window even if the viewport is full.
    const needsRosterContext =
      memberRows.length > 0 && lead && rosterHistoryKey.current !== sessionKey;
    if (
      (needsHistoryBuffer || needsRoundStart || needsRosterContext) &&
      requestOlder(needsRoundStart ? 'question' : undefined) &&
      needsRosterContext
    )
      rosterHistoryKey.current = sessionKey;
  });

  // Each page can change the cursor without changing geometry. Check again once it settles.
  useEffect(() => {
    fillHistory();
  }, [
    draft,
    presentation,
    sessionKey,
    state.status,
    rounds,
    inheritedMessages,
    loadingOlder,
    hasOlder,
    olderHistoryFailed,
    memberRows.length,
    onLoadOlder
  ]);

  // Files and previews can resolve later, and the available height changes with the window.
  useEffect(() => {
    if (!contentRef.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const node = scrollRef.current;
      if (node && node.clientHeight > 0) setScrollable(node.scrollHeight > node.clientHeight);
      followBottom();
      fillHistory();
    });
    observer.observe(contentRef.current);
    if (scrollRef.current) observer.observe(scrollRef.current);
    if (introRef.current) observer.observe(introRef.current);
    return () => observer.disconnect();
  }, [hasIntro]);

  const inheritedRounds = useMemo(() => {
    const grouped: {
      key: string;
      head?: SessionForkOriginView['messages'][number];
      replies: SessionForkOriginView['messages'];
    }[] = [];
    for (const message of inheritedMessages) {
      if (message.role === 'input' || grouped.length === 0)
        grouped.push({
          key: `inherited:${message.index}`,
          ...(message.role === 'input' ? { head: message } : {}),
          replies: []
        });
      if (message.role === 'agent') grouped[grouped.length - 1]!.replies.push(message);
    }
    return grouped;
  }, [inheritedMessages]);

  const [pinnedQuestion, setPinnedQuestion] = useState<string>();
  const inheritedNavEntries = useMemo<SessionNavigationEntry[]>(
    () =>
      draft
        ? []
        : inheritedRounds.map((round) => ({
            key: round.key,
            question: round.head?.text || interfaceCopy('历史回复'),
            answer: round.replies.map((reply) => reply.text).join('\n')
          })),
    [draft, inheritedRounds, interfaceLanguage]
  );
  const hasNavigationPreview = useMemo(
    () =>
      rounds.some((round) =>
        round.entries.some(
          (entry) =>
            entry.kind === 'preview' || (entry.kind === 'turn' && entry.answer?.kind === 'preview')
        )
      ),
    [rounds]
  );
  const navigationEntries = useMemo(() => {
    const textOf = (entry: TimelineEntry | undefined): string => {
      if (!entry) return '';
      if (entry.kind === 'preview') return previewText(state, entry.itemId);
      return (
        payloadOf(entry.item).text ??
        payloadOf(entry.item).excerpt ??
        payloadOf(entry.item).summary ??
        ''
      );
    };
    const result: SessionNavigationEntry[] = [...inheritedNavEntries];
    for (const round of rounds) {
      const answer = round.entries
        .flatMap((entry) => {
          if (entry.kind === 'turn') return textOf(entry.answer);
          if (entry.kind === 'preview' || entry.item.kind === 'agent_message') return textOf(entry);
          return [];
        })
        .filter(Boolean)
        .join('\n');
      if (!round.head && !answer) continue;
      const nav: SessionNavigationEntry = {
        key: round.key,
        question: round.head
          ? messageTextOf(round.head) || interfaceCopy('附件消息')
          : interfaceCopy('会话回复'),
        answer,
        item:
          round.head &&
          payloadOf(round.head).origin !== 'goal-continuation' &&
          !payloadOf(round.head).rejected &&
          messageTextOf(round.head)
            ? round.head
            : undefined
      };
      result.push(nav);
    }
    return result;
  }, [
    inheritedNavEntries,
    rounds,
    hasNavigationPreview ? state.previews : undefined,
    interfaceLanguage
  ]);
  const questionKeys = useMemo(
    () =>
      JSON.stringify(
        [...inheritedRounds, ...rounds].filter((round) => round.head).map((round) => round.key)
      ),
    [inheritedRounds, rounds]
  );
  useEffect(() => {
    setPinnedQuestion(undefined);
    const root = scrollRef.current;
    const questions = contentRef.current?.querySelectorAll<HTMLElement>(
      ':scope > .sess-chat-projection > .sess-round > .sess-round-question'
    );
    if (!root || !questions?.length) return;
    let frame: number | undefined;
    const update = () => {
      const viewport = root.getBoundingClientRect();
      const first = firstTimelineEdgeAfter(questions, viewport.top, 'bottom');
      const next = questions[first]?.getBoundingClientRect();
      if (next && next.top < viewport.bottom) {
        setPinnedQuestion(undefined);
        return;
      }
      const previous = questions[first - 1];
      setPinnedQuestion(
        previous && previous.getBoundingClientRect().height > 0
          ? previous.closest<HTMLElement>('.sess-round')?.dataset.timelineAnchor
          : undefined
      );
    };
    const scheduleUpdate = () => {
      if (frame !== undefined) return;
      frame = window.requestAnimationFrame(() => {
        frame = undefined;
        update();
      });
    };
    // A jump can move a question past both edges without an intersection callback.
    update();
    root.addEventListener('scroll', scheduleUpdate, { passive: true });
    const observer =
      typeof IntersectionObserver === 'undefined'
        ? undefined
        : new IntersectionObserver(scheduleUpdate, { root, threshold: 0 });
    questions.forEach((node) => observer?.observe(node));
    return () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      root.removeEventListener('scroll', scheduleUpdate);
      observer?.disconnect();
    };
  }, [questionKeys, sessionKey]);

  const settledStateBase = useMemo<SessionViewState>(() => {
    const sessionSummary: SessionView | null = state.session
      ? {
          id: state.session.id,
          projectId: state.session.projectId ?? null,
          title: '',
          lifecycle: 'open',
          revision: 0,
          controlRevision: 0,
          policyRevision: state.policyRevision,
          stopEpoch: state.session.stopEpoch,
          mainRunId: null,
          createdAt: '',
          updatedAt: '',
          ...(state.session.forkOrigin ? { forkOrigin: EMPTY_FORK_ORIGIN } : {})
        }
      : null;
    return {
      ...EMPTY_SETTLED_STATE_BASE,
      status: state.status,
      connection: state.connection,
      policyRevision: state.policyRevision,
      session: sessionSummary
    };
  }, [
    state.status,
    state.connection,
    state.policyRevision,
    state.session?.id,
    state.session?.projectId,
    state.session?.stopEpoch,
    Boolean(state.session?.forkOrigin)
  ]);
  const visibleRounds = presentation === 'assistant' ? rounds.slice(-1) : rounds;
  const lastRoundKey = rounds.at(-1)?.key;
  const openingHistory =
    !draft &&
    (state.status === 'idle' || state.status === 'loading') &&
    !items.length &&
    !inheritedMessages.length &&
    !supplementalEntries.length &&
    !streamingItemIds.length;
  const scrollHint =
    !pinned && (scrollable || newContent) ? (
      <ConversationContentButton
        kind="scroll-hint"
        className="sess-new-content"
        data-new={newContent || undefined}
        aria-label={newContent ? interfaceCopy('有新内容') : interfaceCopy('滚动到底部')}
        title={newContent ? interfaceCopy('有新内容，回到底部') : interfaceCopy('滚动到底部')}
        onClick={() => {
          setFollowing(true);
          followBottom();
          setNewContent(false);
        }}
      >
        <ArrowDown size={15} aria-hidden />
        {newContent ? <span>{interfaceCopy('有新内容')}</span> : null}
      </ConversationContentButton>
    ) : null;

  const inheritedRows = useMemo(
    () =>
      !draft
        ? inheritedRounds.map((round) => (
            <TimelineRound
              key={round.key}
              anchor={round.key}
              showPin={pinnedQuestion === round.key}
              head={
                round.head
                  ? {
                      text: round.head.text,
                      actions: (
                        <div className="sess-message-actions">
                          <CopyButton text={round.head.text} label={interfaceCopy('复制消息')} />
                        </div>
                      )
                    }
                  : undefined
              }
            >
              {round.replies.length > 0 && (
                <article
                  className="sess-turn"
                  aria-label={interfaceCopy('{{v0}} 的回复', {
                    v0: agentProfile?.name || 'KeeCo'
                  })}
                >
                  {round.replies.map((message) => (
                    <div
                      className="sess-inherited-reply"
                      key={message.index}
                      data-chat-anchor-key={`inherited:${message.index}`}
                    >
                      <AgentMessageItem text={message.text} />
                      <div className="sess-turn-actions">
                        <CopyButton text={message.text} label={interfaceCopy('复制回复')} />
                      </div>
                    </div>
                  ))}
                </article>
              )}
            </TimelineRound>
          ))
        : null,
    [draft, inheritedRounds, pinnedQuestion, agentProfile?.name, interfaceLanguage]
  );
  const navigateToRound = useCallback((key: string) => {
    const root = scrollRef.current;
    const target = Array.from(root?.querySelectorAll<HTMLElement>('.sess-round') ?? []).find(
      (node) => node.dataset.timelineAnchor === key
    );
    if (!root || !target) return;
    setFollowing(false);
    moveTo(
      root.scrollTop + target.getBoundingClientRect().top - root.getBoundingClientRect().top - 16
    );
    rememberPosition();
  }, []);
  // Only live rows read the current preview text, waiting state and main run.
  const settledSlices = useMemo(
    () => new WeakMap<TimelineRoundData, RoundSlice>(),
    [
      roundLookup,
      settledStateBase,
      state.items,
      conversation.byId,
      pluginsByItemId,
      failureCards,
      memberRequests,
      deliveredFilesByRun,
      savedPages,
      parallel,
      memberRowsByKey,
      backgroundRuns,
      approvalsByItemId
    ]
  );
  const timeline = (
    <div className="sess-timeline-frame" data-presentation={presentation}>
      {!hasIntro && !draft && presentation !== 'assistant' ? (
        <SessionNavigation
          key={sessionKey}
          entries={navigationEntries}
          scrollRef={scrollRef}
          contentRef={contentRef}
          hasOlder={hasOlder}
          loadingOlder={loadingOlder}
          onLoadOlder={onLoadOlder}
          onNavigate={navigateToRound}
        />
      ) : null}
      <div
        className="sess-scroll"
        ref={scrollRef}
        tabIndex={hasOlder ? 0 : -1}
        aria-label={interfaceCopy('会话时间线')}
        data-following={pinned || undefined}
        onScroll={(event) => updateReadingPosition(event.currentTarget)}
        onWheel={(event) => {
          if (event.ctrlKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
          if (event.deltaY > 0) {
            historyWheel.current = undefined;
            return;
          }
          const at = performance.now();
          const previous = historyWheel.current;
          // Wheel and scroll events from one physical gesture share a request,
          // including momentum events arriving after the request has completed.
          historyWheel.current = {
            at,
            requested: !!previous && at - previous.at <= wheelIdleMs && previous.requested
          };
          if (!historyWheel.current.requested)
            readEarlierAtEdge(event.currentTarget, event.target, requestOlderForScroll);
        }}
        onTouchStart={(event) => {
          touchStartY.current = event.touches.length === 1 ? event.touches[0].clientY : undefined;
        }}
        onTouchMove={(event) => {
          if (event.touches.length !== 1) touchStartY.current = undefined;
          const start = touchStartY.current;
          if (start === undefined || event.touches[0].clientY - start < 10) return;
          if (event.currentTarget.scrollTop > historyStart() + 1) return;
          touchStartY.current = undefined;
          readEarlierAtEdge(event.currentTarget, event.target);
        }}
        onKeyDown={(event) => {
          if (
            !event.defaultPrevented &&
            event.target === event.currentTarget &&
            (['ArrowUp', 'Home', 'PageUp'].includes(event.key) ||
              (event.key === ' ' && event.shiftKey))
          )
            readEarlierAtEdge(event.currentTarget, event.target);
        }}
      >
        {hasIntro && (
          <div className="sess-timeline-intro" ref={introRef}>
            {scrollIntro}
          </div>
        )}
        {openingHistory ? (
          <ContentState
            busy
            layout="fill"
            className="sess-history-opening"
            title={interfaceCopy('正在读取会话记录…')}
          />
        ) : hasOlder ? (
          <div className="sess-history-edge">
            {loadingOlder ? (
              <StatusNotice as="span" tone="loading" className="sess-muted" role="status">
                {interfaceCopy('正在加载历史消息…')}
              </StatusNotice>
            ) : olderHistoryFailed ? (
              <>
                <StatusNotice as="span" tone="error" role="status">
                  {interfaceCopy('历史消息加载失败')}
                </StatusNotice>
                <ActionButton
                  size="small"
                  htmlType="button"
                  onClick={() => requestOlder(olderRequestBoundary.current)}
                >
                  {interfaceCopy('重试')}
                </ActionButton>
              </>
            ) : hasIntro && onLoadOlder ? (
              <ActionButton
                size="small"
                htmlType="button"
                onClick={() => {
                  setFollowing(false);
                  rememberPosition();
                  requestOlder();
                }}
              >
                {interfaceCopy('加载更早的对话')}
              </ActionButton>
            ) : null}
          </div>
        ) : null}
        <div
          className="sess-column"
          ref={contentRef}
          onClickCapture={(event) => {
            const target = event.target;
            if (!(target instanceof Element)) return;
            const toggle = target.closest('summary, button[aria-expanded]');
            if (!toggle || toggle.getAttribute('aria-disabled') === 'true') return;
            setFollowing(false);
            programmaticTop.current = undefined;
            rememberPosition();
          }}
        >
          <div className="sess-chat-projection">
            {state.session?.nativeHistory?.state === 'unavailable' && (
              <StatusNotice as="p" tone="info" className="sess-muted" role="status">
                {interfaceCopy('历史暂未加载，请刷新重试。')}
              </StatusNotice>
            )}
            {state.session?.nativeHistory?.truncated && (
              <StatusNotice as="p" tone="info" className="sess-muted" role="status">
                {interfaceCopy('当前显示部分历史。')}
              </StatusNotice>
            )}
            {(draft || (state.status === 'ready' && !state.session?.forkOrigin)) &&
            !state.session?.externalAgent &&
            !inheritedMessages.length &&
            !supplementalEntries.length &&
            !unplaced?.length &&
            items.length === 0 &&
            !outgoingMessage &&
            !streamingItemIds.length ? (
              <div className="sess-empty">
                <p>{emptyMessage || interfaceCopy('还没有消息')}</p>
              </div>
            ) : null}
            {inheritedRows}
            {state.session?.forkOrigin && showForkOrigin && !draft ? (
              <ForkOrigin origin={state.session.forkOrigin} onOpenSession={onOpenSession} />
            ) : null}
            {[
              ...visibleRounds.map((round) => {
                const isLastRound = round.key === lastRoundKey;
                const roundAwaitingTurn = isLastRound ? awaitingTurn : undefined;
                let slice = roundAwaitingTurn ? undefined : settledSlices.get(round);
                if (!slice) {
                  slice = buildRoundSlice({
                    round,
                    awaitingTurn: roundAwaitingTurn,
                    roundLookup,
                    settledStateBase,
                    mainRunId: state.session?.mainRunId,
                    stateItems: state.items,
                    statePreviews: state.previews,
                    receivedPreviews,
                    toolPreviews,
                    conversationById: conversation.byId,
                    pluginsByItemId,
                    failureCards,
                    memberRequests,
                    deliveredFilesByRun,
                    savedPages,
                    parallel,
                    memberRowsByKey,
                    backgroundRuns,
                    approvalsByItemId
                  });
                  if (!slice.isLive) settledSlices.set(round, slice);
                }
                return {
                  key: round.key,
                  at: supplementalEntries.length
                    ? String(
                        (round.head?.payload as { timelineAt?: string } | undefined)?.timelineAt ??
                          (round.entries[0]?.kind === 'item'
                            ? (round.entries[0].item.payload as { timelineAt?: string })?.timelineAt
                            : round.entries[0]?.kind === 'turn' &&
                                round.entries[0].startedAt !== undefined
                              ? new Date(round.entries[0].startedAt).toISOString()
                              : undefined) ??
                          state.session?.createdAt ??
                          ''
                      )
                    : '',
                  node: (
                    <SessionRoundRow
                      key={round.key}
                      localOfficeReceipts={localOfficeReceipts}
                      round={round}
                      sessionKey={sessionKey}
                      showPin={pinnedQuestion === round.key}
                      awaitingTurn={roundAwaitingTurn}
                      isLive={slice.isLive}
                      state={slice.state}
                      items={slice.items}
                      receivedPreviews={slice.receivedPreviews}
                      officeName={slice.toolPreviews.size ? roundLookup.officeName : undefined}
                      toolPreviews={slice.toolPreviews}
                      conversationById={slice.conversationById}
                      pluginsByItemId={slice.pluginsByItemId}
                      failureCards={slice.failureCards}
                      memberRequests={slice.memberRequests}
                      deliveredFilesByRun={slice.deliveredFilesByRun}
                      savedPages={slice.savedPages}
                      parallel={slice.parallel}
                      memberRowsByKey={slice.memberRowsByKey}
                      hasCollaboration={Boolean(collaboration?.members)}
                      collaborationOnOpen={
                        collaboration?.onOpen ? handleCollaborationOpen : undefined
                      }
                      backgroundRunIds={slice.backgroundRunIds}
                      usageByTurnKey={slice.usageByTurnKey}
                      runtimeByTurnKey={slice.runtimeByTurnKey}
                      mainRunRuntime={slice.mainRunRuntime}
                      approvalsByItemId={slice.approvalsByItemId}
                      renderApprovalInteraction={renderApprovalInteraction}
                      presentation={presentation}
                      hoistLivePlan={hoistLivePlan}
                      runningTurnKey={slice.isLive ? runningTurn?.key : undefined}
                      watchedRunId={isLastRound ? watchedRunId : undefined}
                      agentProfile={agentProfile}
                      callExtensions={callExtensions}
                      openBrowserResource={
                        openBrowserResource ? handleOpenBrowserResource : undefined
                      }
                      remoteSession={remoteSession}
                      draft={draft}
                      interfaceLanguage={interfaceLanguage}
                      branching={branching}
                      restoring={restoring}
                      restoreDisabled={restoreDisabled}
                      renderInteraction={renderInteraction}
                      onSurfaceApplied={handleSurfaceApplied}
                      onOpenArtifact={onOpenArtifact ? handleOpenArtifact : undefined}
                      onBranch={onBranch ? handleBranch : undefined}
                      onRestore={onRestore ? handleRestore : undefined}
                    />
                  )
                };
              }),
              ...supplementalEntries
            ]
              .sort((a, b) => (supplementalEntries.length ? a.at.localeCompare(b.at) : 0))
              .map((entry) => (
                <Fragment key={entry.key}>{entry.node}</Fragment>
              ))}
            {unplaced?.length ? (
              <UnplacedSessionFiles key={sessionKey} files={unplaced} open={onOpenArtifact} />
            ) : null}
            {outgoingMessage && (
              <div className="sess-round" aria-busy="true">
                <UserMessageItem text={outgoingMessage} />
              </div>
            )}
          </div>
          {children}
        </div>
        <div className="sess-scroll-tail">{tail ? tail(scrollHint, runningTurn) : scrollHint}</div>
      </div>
    </div>
  );
  return (
    <ViewerDeviceContext.Provider
      value={state.session?.remoteAccess?.viewerDeviceId ?? viewer?.deviceId}
    >
      <LinkReferenceContext.Provider
        value={!draft && !remoteSession && presentation === 'full' ? onReferenceLink : undefined}
      >
        {timeline}
      </LinkReferenceContext.Provider>
    </ViewerDeviceContext.Provider>
  );
}
