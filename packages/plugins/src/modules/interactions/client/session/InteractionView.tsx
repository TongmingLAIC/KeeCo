import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent
} from 'react';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { Dropdown, KeyboardCapture } from '@keeco/components/basic';
import { Bot, ChevronDown, MoreHorizontal, MousePointer2 } from 'lucide-react';
import {
  browserPageMenuItems,
  BrowserNativeDialog,
  BrowserPageSwitcher
} from './BrowserPageControls';
import { formatInteractionBytes as formatBytes } from './interaction-bytes';
import { createClientCorrelationToken } from '@keeco/shared/api/idempotency';
import type { BrowserPageTab, HumanDragAction } from '@keeco/contracts/interaction';
import { BrowserToolbar } from '@keeco/components/advanced/BrowserToolbar';
import { useBrowserPreferences } from '@keeco/shared/browserPreferences';
import { overlayWidth, type OverlaySize } from '@keeco/components/basic/Overlays';
import {
  InteractionLaneClient,
  interactionFrameUrl,
  interactionLaneAccessLost,
  interactionLaneCloseReasonText,
  imageTargetRef,
  interactionsApi,
  type InteractionActionOutcome,
  type InteractionDeliveryRow,
  type InteractionFrameMessage,
  type InteractionObservation,
  type InteractionSemanticAction,
  type InteractionStateFacts,
  type InteractionTakeoverResult,
  type InteractionViewSession
} from '@keeco/shared/api/interactions';
import { ApiError, apiProblemCode } from '@keeco/shared/api';
import type { SessionTargetAnnotationMark } from '@keeco/shared/pluginUI/sessionTarget';
import { InteractionSteps, interactionStatusLabel } from './InteractionSteps';
import { notifyBrowserPagesChanged } from './BrowserActivityIndicator';
import { InteractionTargetPicker, type PendingImagePoint } from './InteractionTargetPicker';
import './InteractionView.css';
import {
  framePoint,
  useBrowserFrameDrag,
  type FrameGesture,
  type SendDrag
} from './useBrowserFrameDrag';
import { useBrowserViewport } from './useBrowserViewport';
import { createPortal } from 'react-dom';
import { readHostBridge } from '@keeco/shared/host/hostBridge';
import { useNativeBrowser } from './useNativeBrowser';

/**
 * 交互控制面（WP06+WP07）：state → 观看协商 → WSS 三 lane → 帧像素渲染。
 *
 * 帧字节经 /frames/:attachmentId 属主端点取（lane 只带 dataRef 元数据）；
 * 观察目标来自 GET /observe 的实时观察（human 控制期间仍只读可用，A07）；
 * 画面点击换算成引用当前 frameRef/transformRevision 的 pointer 语义动作。
 * controllerToken 只存内存，不落任何存储。
 *
 * 目标标注（§12.3 / WP09 步骤 4）：picker 手势 → annotateTargets（服务端
 * 证新鲜度后持久化）→ onAnnotate 上抛宿主，随 Session steer 进入模型。
 */

const refusalCodeLabels: Record<string, string> = {
  observation_stale: '画面已发生变化，请重试。',
  transform_stale: '画面尺寸已变化，请重试。',
  target_changed: '应用窗口暂未就绪，请稍后重试。',
  permission_required: '请先开启 KeeComputerUse 的系统权限。',
  authorization_revoked: '此资源的使用权限已撤销。',
  node_offline: '设备已断开，请等待重新连接。',
  handoff_pending: '正在等待先前操作结束，请稍后重试。',
  not_controller: '控制权已改变，请重新接管。',
  fence_stale: '控制权已改变，请重新接管。',
  fence_rejected: '控制权已改变，请重新接管。',
  token_unknown: '控制权已失效，请重新接管。',
  lease_dead: '控制权已失效，请重新接管。',
  lease_expired: '控制权已过期，请重新接管。',
  resource_mismatch: '当前控制权不属于这个资源，请重新接管。',
  not_human_mode: '当前不处于人工接管状态，请重新接管。',
  resource_busy: '资源正被占用，请稍后重试。',
  resource_unknown: '找不到这个交互资源。',
  activation_missing: '资源尚未就绪，请稍后重试。',
  capability_unavailable: '当前资源不支持这个操作。',
  model_vision_required: '当前模型不支持读取画面，请切换支持图像的模型。',
  operation_unknown: '操作结果无法确认，请重新观察后再试。',
  result_too_large: '画面或结果超出大小限制。',
  invalid_request: '操作参数无效，请重新操作。',
  cleanup_failed: '资源清理未完成，请联系管理员。',
  driver_error: '交互驱动未能执行操作，请重试。',
  provider_missing: '当前环境未接入交互操作。',
  action_unconfirmed: '操作未确认完成，请检查画面。'
};

const actionRefusalText = (error: { code: string; message: string }) => {
  const label = refusalCodeLabels[error.code];
  return label ? interfaceCopy(label) : error.message;
};

const inactivePage = (status?: string) =>
  !!status && ['closed', 'unavailable', 'quarantined', 'draining'].includes(status);
const lostAccess = (cause: unknown) =>
  cause instanceof ApiError && [401, 403, 404].includes(cause.status);

type WheelInput = {
  axis: 'x' | 'y';
  delta: number;
  deltaX?: number;
  at: { frameRef: string; transformRevision: number; x: number; y: number };
};

const wheelDirection = (wheel: WheelInput) => {
  const x = wheel.axis === 'x' ? wheel.delta : (wheel.deltaX ?? 0);
  const y = wheel.axis === 'y' ? wheel.delta : 0;
  return Math.abs(x) > Math.abs(y) ? (x > 0 ? 'right' : 'left') : y > 0 ? 'down' : 'up';
};

type LaneStatus = 'idle' | 'connecting' | 'watching' | 'closed' | 'unavailable';

// A streamed web page receives text, navigation keys and a few editing commands.
// Other accelerators must reach the focused host window with their defaults intact.
function isHostShortcut(
  event: Pick<KeyboardEvent, 'key' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>
) {
  if (event.altKey || (event.ctrlKey && event.metaKey) || /^F\d{1,2}$/.test(event.key)) return true;
  if (!event.ctrlKey && !event.metaKey) return false;
  const key = event.key.toLowerCase();
  return !(key === 'z' || (!event.shiftKey && (key === 'a' || key === 'y')));
}

export interface InteractionViewProps {
  locatePage?: { id: string; key: string } | undefined;
  resourceId: string;
  overlaySize?: OverlaySize;
  layout?: 'panel' | 'workspace';
  active?: boolean;
  resourceKind?: 'browser' | 'computer';
  onTitle?: (title: string) => void;
  initialAddress?: string;
  onLocation?: (url: string) => void;
  onWorkflowHandback?: (continuation: {
    sessionId: string;
    installationId: string;
    controlVersion: number;
  }) => Promise<void>;
  onReopen?: (url: string, restartOnly?: true) => Promise<void>;
  /** 资源被停止（用户 stop/Esc）后的通知；宿主面板借此退出选择态。 */
  onStopped?: () => void;
  /** 标注已记录：上抛宿主（Session 页把它挂到待发列表随 steer 发送）。 */
  onAnnotate?: (mark: SessionTargetAnnotationMark) => void;
}

const executionOutcomeLabels: Record<string, string> = {
  rejected: '已拒绝',
  completed: '已完成',
  failed: '失败',
  interrupted: '已中断',
  unknown: '结果未知'
};

const frameOutcomeText = (outcome: InteractionActionOutcome): string =>
  'receipt' in outcome
    ? interfaceCopy('执行结果：') +
      interfaceCopy(executionOutcomeLabels[outcome.receipt.execution] ?? '结果未知')
    : interfaceCopy('被拒绝：') + actionRefusalText(outcome.refused);

const realtimeTarget = 'handoff-desktop';

function canHandOverDesktop(observation: InteractionObservation | null) {
  return (
    observation?.targetRef === 'desktop' &&
    observation.dom?.nodes.filter((node) => node.role === 'AXButton' && node.ref === realtimeTarget)
      .length === 1
  );
}

function desktopStatus(facts: InteractionStateFacts) {
  if (facts.controlMode === 'human') return interfaceCopy('等待接管');
  if (facts.desktopMode === 'interrupted')
    return interfaceCopy('实时接管已中断。接管后可重新选择模式。');
  if (facts.desktopMode === 'blocked')
    return interfaceCopy('后台协作已暂停。请接管处理冲突或切换模式。');
  if (facts.desktopMode === 'ready') return interfaceCopy('实时接管待命，请在当前会话发送任务。');
  if (facts.desktopMode === 'realtime') return interfaceCopy('实时接管中，移动鼠标或按键即可打断');
  return interfaceCopy(facts.agentHasControl ? '后台协作中' : '后台协作，等待任务');
}

function staleCoordinate(outcome: InteractionActionOutcome): boolean {
  if ('refused' in outcome) return outcome.refused.code === 'transform_stale';
  return (
    outcome.receipt.execution === 'rejected' &&
    outcome.receipt.effect === 'none' &&
    outcome.receipt.errorCode === 'observation_stale'
  );
}

const actionFailure = (outcome: InteractionActionOutcome, browser: boolean): string | null => {
  if ('receipt' in outcome) {
    if (outcome.receipt.execution === 'completed') return null;
    if (outcome.receipt.effect === 'possible') return '操作可能已执行，请先检查当前画面。';
  }
  const error =
    'refused' in outcome
      ? outcome.refused
      : {
          code: outcome.receipt.errorCode ?? 'action_unconfirmed',
          message: outcome.receipt.errorDetail ?? '操作未确认完成，请检查画面。'
        };
  if (browser && error.code === 'target_changed') return '网页目标已变化，请在当前页面重新选择。';
  return actionRefusalText(error);
};

export function InteractionView({
  resourceId,
  overlaySize = 'wide',
  layout = 'panel',
  active = true,
  resourceKind,
  onTitle,
  initialAddress,
  onLocation,
  onWorkflowHandback,
  onReopen,
  onStopped,
  onAnnotate,
  locatePage
}: InteractionViewProps) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [facts, setFacts] = useState<InteractionStateFacts | null>(null);
  const [takeover, setTakeover] = useState<InteractionTakeoverResult | null>(null);
  const [handback, setHandback] = useState<{ resourceId: string; fence: number } | null>(null);
  const [failedWorkflowReturn, setFailedWorkflowReturn] = useState<{
    resourceId: string;
    fence: number;
  } | null>(null);
  const retryWorkflowFence =
    onWorkflowHandback &&
    failedWorkflowReturn?.resourceId === resourceId &&
    facts?.controlMode === 'agent' &&
    facts.fence === failedWorkflowReturn.fence + 1
      ? failedWorkflowReturn.fence
      : undefined;
  const [address, setAddress] = useState(initialAddress ?? '');
  const [pageTabs, setPageTabs] = useState<BrowserPageTab[]>([]);
  const { preferences: browserPreferences, update: updateBrowserPreferences } =
    useBrowserPreferences();
  const [frameNotice, setFrameNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!frameNotice) return;
    const timer = setTimeout(() => setFrameNotice(null), 3000);
    return () => clearTimeout(timer);
  }, [frameNotice]);
  const [pageInfoVersion, setPageInfoVersion] = useState(0);
  const [history, setHistory] = useState({ canGoBack: false, canGoForward: false });
  const [controllerToken, setControllerToken] = useState<string | null>(null);
  const [laneStatus, setLaneStatus] = useState<LaneStatus>('idle');
  const [laneNotice, setLaneNotice] = useState<string | null>(null);
  const [frame, setFrame] = useState<InteractionFrameMessage | null>(null);
  const liveFrame = useRef<InteractionFrameMessage | null>(null);
  const motionCanvas = useRef<HTMLCanvasElement>(null);
  const loadingMotionFrame = useRef<InteractionFrameMessage | null>(null);
  const motionPaintTick = useRef<number | undefined>(undefined);
  const paintedFrame = useRef<InteractionFrameMessage | null>(null);
  const [frameFresh, setFrameFresh] = useState(false);
  const frameResource = useRef(resourceId);
  const titleCallback = useRef(onTitle);
  titleCallback.current = onTitle;
  const locationCallback = useRef(onLocation);
  locationCallback.current = onLocation;
  const [frameCount, setFrameCount] = useState(0);
  const [observation, setObservation] = useState<InteractionObservation | null>(null);
  const latestObservation = useRef(observation);
  const acceptObservation = useCallback((value: InteractionObservation | null) => {
    if (value && latestObservation.current && value.revision < latestObservation.current.revision)
      return;
    latestObservation.current = value;
    setObservation(value);
  }, []);
  const viewGeneration = useRef(0);
  const controlGeneration = useRef(0);
  const actionGeneration = useRef(0);
  const activeResourceRef = useRef<string | null>(null);
  useEffect(() => {
    activeResourceRef.current = active ? resourceId : null;
    return () => {
      activeResourceRef.current = null;
    };
  }, [active, resourceId]);
  const acquiringTokenRef = useRef(false);
  const reconcilingTransferRef = useRef(false);
  const leaseResourceRef = useRef<string | null>(null);
  const [leaseKeepalive, setLeaseKeepalive] = useState(false);
  const visibilityEpoch = useRef(0);
  const deferredRefreshRef = useRef(false);
  const deferredObservationRef = useRef(false);
  const refreshStateRef = useRef<() => Promise<void>>(() => Promise.resolve());
  const refreshObservationRef = useRef<() => Promise<void>>(() => Promise.resolve());
  const factsRef = useRef(facts);
  factsRef.current = facts;
  const stateProbeRef = useRef<{
    resourceId: string;
    controlGen: number;
    visibilityEpoch: number;
    controller: AbortController;
    promise: Promise<InteractionStateFacts>;
  } | null>(null);
  const abortStateProbe = useCallback(() => {
    const current = stateProbeRef.current;
    stateProbeRef.current = null;
    current?.controller.abort();
  }, []);
  useEffect(() => {
    deferredRefreshRef.current = false;
    deferredObservationRef.current = false;
  }, [active, resourceId]);
  useEffect(() => {
    if (!active) {
      abortStateProbe();
      deferredRefreshRef.current = false;
      deferredObservationRef.current = false;
      leaseResourceRef.current = null;
      setLeaseKeepalive(false);
      return;
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        abortStateProbe();
        if (factsRef.current?.desktop) {
          paintedFrame.current = null;
          setFrame(null);
          setReconnectTick((tick) => tick + 1);
        }
      } else {
        visibilityEpoch.current++;
        if (deferredRefreshRef.current) {
          deferredRefreshRef.current = false;
          void refreshStateRef.current();
        }
        if (deferredObservationRef.current) {
          deferredObservationRef.current = false;
          void refreshObservationRef.current();
        }
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      abortStateProbe();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [active, abortStateProbe]);
  const probeState = useCallback(() => {
    const controlGen = controlGeneration.current;
    const epoch = visibilityEpoch.current;
    const current = stateProbeRef.current;
    if (
      current?.resourceId === resourceId &&
      current.controlGen === controlGen &&
      current.visibilityEpoch === epoch
    )
      return current.promise;
    const controller = new AbortController();
    const promise = interactionsApi.state(resourceId, controller.signal).finally(() => {
      if (stateProbeRef.current?.promise === promise) stateProbeRef.current = null;
    });
    stateProbeRef.current = { resourceId, controlGen, visibilityEpoch: epoch, controller, promise };
    return promise;
  }, [resourceId]);
  const [lastOutcome, setLastOutcome] = useState<string | null>(null);
  const [operationError, setError] = useState<string | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const error = operationError ?? pageError;
  const browserWorkspace = layout === 'workspace' && resourceKind === 'browser';
  const nativeDesktop = browserWorkspace && !!readHostBridge();
  const [denied, setDenied] = useState(false);
  const accessExpired = useRef(false);
  const inactive = inactivePage(facts?.status);
  const forgetPage = useCallback(() => {
    if (accessExpired.current) return;
    accessExpired.current = true;
    viewGeneration.current++;
    controlGeneration.current++;
    actionGeneration.current++;
    abortStateProbe();
    leaseResourceRef.current = null;
    setLeaseKeepalive(false);
    inputEpoch.current++;
    const lane = laneRef.current;
    laneRef.current = null;
    lane?.close();
    setDenied(true);
    loadingMotionFrame.current = null;
    setFrame(null);
    setFrameFresh(false);
    setControllerToken(null);
    setAddress('');
    setPageTabs([]);
    acceptObservation(null);
    setHistory({ canGoBack: false, canGoForward: false });
    setPageError(null);
    locationCallback.current?.('');
    titleCallback.current?.(interfaceCopy('浏览器'));
  }, [acceptObservation, abortStateProbe]);
  const [busy, setBusy] = useState(false);
  const [reconnectTick, setReconnectTick] = useState(0);
  const renewalInFlight = useRef<{ resourceId: string; promise: Promise<void> } | null>(null);
  const [annotating, setAnnotating] = useState(false);
  const [deliveries, setDeliveries] = useState<InteractionDeliveryRow[] | null>(null);
  /** ④-4 画面位置标注：模式开关 + 已点选待确认的像素位置。 */
  const [imageAnnotateMode, setImageAnnotateMode] = useState(false);
  const [pendingImagePoint, setPendingImagePoint] = useState<PendingImagePoint | null>(null);

  const laneRef = useRef<InteractionLaneClient | null>(null);
  const keyboardInput = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const reconnectAttempts = useRef(0);
  const stopRequested = useRef(false);
  const [stopped, setStopped] = useState(false);
  const inputQueue = useRef(Promise.resolve());
  const pendingText = useRef<{ epoch: number; text: string; transform: number | undefined } | null>(
    null
  );
  const pendingWheel = useRef<{
    epoch: number;
    revision: number | undefined;
    value: WheelInput;
  } | null>(null);
  const inputEpoch = useRef(0);
  const transferring = useRef(false);
  const controlHandoffInFlight = useRef(false);
  const transferInFlight = useRef<{
    resourceId: string;
    kind: 'takeover' | 'resume';
    controlSettled: Promise<void>;
    promise: Promise<void>;
  } | null>(null);
  const controllerRef = useRef(controllerToken);
  controllerRef.current = controllerToken;

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let cancelVisibilityWait: (() => void) | undefined;
    viewGeneration.current++;
    controlGeneration.current++;
    abortStateProbe();
    inputEpoch.current++;
    laneRef.current?.close();
    laneRef.current = null;
    setFacts(null);
    setPageTabs([]);
    setDenied(false);
    accessExpired.current = false;
    setPageError(null);
    setTakeover(null);
    controllerRef.current = null;
    setControllerToken(null);
    if (leaseResourceRef.current !== resourceId) {
      leaseResourceRef.current = resourceId;
      setLeaseKeepalive(false);
    }
    // Retain the last rendered frame while reauthorizing this same resource.
    // It is display-only until the newly negotiated lane supplies a fresh frame.
    if (frameResource.current !== resourceId) {
      frameResource.current = resourceId;
      setFrameNotice(null);
      paintedFrame.current = null;
      setFrame(null);
    }
    setFrameFresh(false);
    setFrameCount(0);
    acceptObservation(null);
    liveFrame.current = null;
    loadingMotionFrame.current = null;
    setLastOutcome(null);
    setError(null);
    setLaneNotice(null);
    setLaneStatus('connecting');

    const negotiateLane = async (
      session: InteractionViewSession,
      agentControls: boolean
    ): Promise<void> => {
      if (session.transport === 'none') {
        setLaneStatus('unavailable');
        setLaneNotice('当前无可用画面传输（等帧源接入）。');
        return;
      }
      let lastActivityCheck = -Infinity;
      const lane = new InteractionLaneClient(resourceId, {
        onFrame: (incoming) => {
          if (cancelled || accessExpired.current) return;
          reconnectAttempts.current = 0;
          const previous = liveFrame.current;
          liveFrame.current = incoming;
          // Ask for the agent's real pointer and operation when its first
          // motion paint arrives, including after a switch to another page.
          if (
            agentControls &&
            browserWorkspace &&
            incoming.mimeType === 'image/jpeg' &&
            (previous?.mimeType !== incoming.mimeType || previous.revision !== incoming.revision) &&
            performance.now() - lastActivityCheck >= 250
          ) {
            lastActivityCheck = performance.now();
            setPageInfoVersion((version) => version + 1);
          }
          // Changing img.src before it loads cancels the current download. On
          // slower displays finish one motion frame, then jump to the newest.
          const motion =
            (browserWorkspace || factsRef.current?.desktop) && incoming.mimeType === 'image/jpeg';
          const loading = loadingMotionFrame.current;
          if (
            !motion ||
            !loading ||
            (browserWorkspace && loading.revision !== incoming.revision) ||
            loading.transformRevision !== incoming.transformRevision
          ) {
            loadingMotionFrame.current = motion ? incoming : null;
            setFrame(incoming);
          }
          setFrameFresh(true);
          if (layout !== 'workspace') setFrameCount((count) => count + 1);
          lane.ack(incoming.frameId);
        },
        onClose: (_code, reason) => {
          if (cancelled || accessExpired.current) return;
          inputEpoch.current++;
          liveFrame.current = null;
          loadingMotionFrame.current = null;
          setFrameFresh(false);
          if (/revoked|forbidden|unauthorized/i.test(reason)) {
            forgetPage();
          }
          if (layout === 'workspace') {
            if (
              !stopRequested.current &&
              !/revoked|forbidden|unauthorized/i.test(reason) &&
              reconnectAttempts.current < 5
            ) {
              const attempt = reconnectAttempts.current++;
              const delay = /fence moved/i.test(reason) ? 0 : Math.min(1000 * 2 ** attempt, 16000);
              retryTimer = setTimeout(() => {
                if (!cancelled) setReconnectTick((tick) => tick + 1);
              }, delay);
            }
          }
          setLaneStatus('closed');
          const reasonText = interactionLaneCloseReasonText(reason);
          setLaneNotice(reasonText ?? interfaceCopy('画面连接已关闭，请重新连接。'));
        }
      });
      laneRef.current = lane;
      try {
        if (nativeDesktop) await lane.open(session.ticketRef, null, false);
        else await lane.open(session.ticketRef, null);
        if (!cancelled) setLaneStatus('watching');
      } finally {
        if (cancelled) lane.close();
      }
    };

    const isHidden = () => document.visibilityState === 'hidden';
    const waitForVisibility = () =>
      new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          document.removeEventListener('visibilitychange', onVisibilityChange);
          cancelVisibilityWait = undefined;
        };
        const onVisibilityChange = () => {
          if (isHidden()) return;
          cleanup();
          resolve();
        };
        cancelVisibilityWait = () => {
          cleanup();
          reject(new DOMException('Bootstrap cancelled', 'AbortError'));
        };
        document.addEventListener('visibilitychange', onVisibilityChange);
      });
    const readBootstrapState = async () => {
      // Before the poller mounts, bootstrap must retry a probe from before visibility return.
      while (!cancelled) {
        if (isHidden()) {
          await waitForVisibility();
          continue;
        }
        const epoch = visibilityEpoch.current;
        try {
          const state = await probeState();
          if (!isHidden() && epoch === visibilityEpoch.current) return state;
        } catch (cause) {
          if (!isHidden() && epoch === visibilityEpoch.current) throw cause;
        }
      }
    };

    (async () => {
      let stateConfirmed = false;
      try {
        const transferAtStart = transferInFlight.current;
        let state = await readBootstrapState();
        if (cancelled || !state) return;
        stateConfirmed = true;
        factsRef.current = state;
        setFacts(state);
        const transfer = transferInFlight.current ?? transferAtStart;
        if (transfer?.resourceId === resourceId) {
          // Reconnect fences out the handler's result, so recover from a new server read.
          reconcilingTransferRef.current = true;
          if (transfer.kind === 'resume' && state.controlMode !== 'human') {
            setLeaseKeepalive(false);
            void (async () => {
              try {
                await transfer.controlSettled;
                if (cancelled) return;
                abortStateProbe();
                const latestState = await readBootstrapState();
                if (cancelled || !latestState) return;
                if (!factsRef.current || latestState.fence >= factsRef.current.fence) {
                  factsRef.current = latestState;
                  setFacts(latestState);
                }
                if (latestState.controlMode !== 'human' || inactivePage(latestState.status)) {
                  setLeaseKeepalive(false);
                }
              } catch {
                // Ordinary state polling reconciles once settlement completes.
              } finally {
                if (!cancelled) reconcilingTransferRef.current = false;
              }
            })();
          } else {
            try {
              await transfer.controlSettled;
              if (cancelled) return;
              abortStateProbe();
              const latestState = await readBootstrapState();
              if (cancelled || !latestState) return;
              if (!factsRef.current || latestState.fence >= factsRef.current.fence) {
                factsRef.current = latestState;
                setFacts(latestState);
              }
              state = factsRef.current;
            } finally {
              if (!cancelled) reconcilingTransferRef.current = false;
            }
          }
        }
        if (browserWorkspace && inactivePage(state.status)) {
          setLeaseKeepalive(false);
          setFrame(null);
          if (state.browserPage?.url) setAddress(state.browserPage.url);
          setLaneStatus('idle');
          return;
        }
        if (state.controlMode !== 'human') {
          setLeaseKeepalive(false);
        }
        if (state.controlMode === 'human' && transfer?.kind !== 'resume') {
          const controlGen = controlGeneration.current;
          // Reconnect supersedes the heartbeat result, but its bounded request
          // must settle before bootstrap asks for another token.
          const renewal = renewalInFlight.current;
          if (renewal?.resourceId === resourceId) await renewal.promise;
          if (cancelled) return;
          if (
            !transferring.current &&
            !controllerRef.current &&
            controlGeneration.current === controlGen
          ) {
            const tokenFence = state.fence;
            try {
              acquiringTokenRef.current = true;
              const controller = await interactionsApi.controllerToken(resourceId);
              if (cancelled) return;
              const current = factsRef.current;
              if (
                controlGeneration.current === controlGen &&
                (!current || (current.fence <= tokenFence && current.controlMode === 'human'))
              ) {
                controlGeneration.current++;
                leaseResourceRef.current = resourceId;
                setLeaseKeepalive(true);
                setControllerToken(controller.controllerToken);
              }
            } catch {
              // Bootstrap does not have a token to restore if negotiation fails.
            } finally {
              if (!cancelled) acquiringTokenRef.current = false;
            }
          }
        }
        // 实时观察（§12.3）：只读，随资源加载即取一次，供目标选择/点击引用。
        const observe = async () => {
          const observed = await interactionsApi.observe(
            resourceId,
            layout === 'workspace' && resourceKind === 'computer' ? ['image'] : ['dom']
          );
          if (!cancelled && !accessExpired.current) acceptObservation(observed);
        };
        if (!browserWorkspace && (!state.desktop || state.controlMode === 'human')) await observe();
        if (cancelled) return;
        const session = await interactionsApi.view(resourceId, {
          clientKind: 'web',
          presentation: {
            pointer: true,
            keyboard: true,
            touch: false,
            viewport: { width: window.innerWidth, height: window.innerHeight },
            rendersImages: true
          }
        });
        if (cancelled) return;
        await negotiateLane(session, (factsRef.current ?? state).controlMode === 'agent');
        // A loading document may be unavailable while the screencast is already usable.
        // The first human input can request its own matching observation.
        if (browserWorkspace && !cancelled) {
          try {
            await observe();
          } catch (cause) {
            if (!cancelled && cause instanceof ApiError && [401, 403].includes(cause.status))
              forgetPage();
          }
        }
      } catch (negotiationError) {
        if (cancelled) return;
        let cause = negotiationError;
        // A driver can disappear between the authorized state lookup and
        // view negotiation. Only the owner-scoped state endpoint decides access.
        if (
          browserWorkspace &&
          stateConfirmed &&
          cause instanceof ApiError &&
          cause.status === 404
        ) {
          try {
            const current = await readBootstrapState();
            if (cancelled || !current) return;
            factsRef.current = current;
            setFacts(current);
            if (inactivePage(current.status)) {
              setFrame(null);
              if (current.browserPage?.url) setAddress(current.browserPage.url);
              setLaneStatus('idle');
            } else {
              setLaneStatus('unavailable');
            }
            return;
          } catch (stateError) {
            if (cancelled) return;
            cause = stateError;
          }
        }
        const accessLost =
          (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) ||
          interactionLaneAccessLost(cause) ||
          (cause instanceof Error && /revoked|forbidden|unauthorized/i.test(cause.message));
        if (accessLost) forgetPage();
        const retryable =
          !(cause instanceof ApiError) ||
          [0, 408, 429].includes(cause.status) ||
          cause.status >= 500;
        setLaneStatus(retryable ? 'idle' : 'unavailable');
        setError(cause instanceof Error ? cause.message : String(cause));
        if (
          layout === 'workspace' &&
          !stopRequested.current &&
          !accessLost &&
          reconnectAttempts.current < 5 &&
          retryable
        ) {
          const delay = Math.min(1000 * 2 ** reconnectAttempts.current++, 16000);
          retryTimer = setTimeout(() => {
            if (!cancelled) setReconnectTick((tick) => tick + 1);
          }, delay);
        }
      }
    })();

    return () => {
      cancelled = true;
      cancelVisibilityWait?.();
      acquiringTokenRef.current = false;
      reconcilingTransferRef.current = false;
      viewGeneration.current++;
      controlGeneration.current++;
      abortStateProbe();
      inputEpoch.current++;
      clearTimeout(retryTimer);
      if (motionPaintTick.current !== undefined) cancelAnimationFrame(motionPaintTick.current);
      motionPaintTick.current = undefined;
      loadingMotionFrame.current = null;
      laneRef.current?.close();
      laneRef.current = null;
    };
  }, [
    resourceId,
    reconnectTick,
    active,
    layout,
    resourceKind,
    browserWorkspace,
    nativeDesktop,
    forgetPage,
    acceptObservation,
    probeState,
    abortStateProbe
  ]);

  const openingReplacement = facts?.browserPage?.recovery === 'opening';
  const openingRef = useRef(openingReplacement);
  openingRef.current = openingReplacement;
  const shouldPollState =
    active &&
    !denied &&
    (openingReplacement ||
      ((!!controllerToken || !!facts?.desktop || (browserWorkspace && !!facts)) &&
        !inactive &&
        !stopped));

  // Transfer completion is a server fact. Never leave the initial takeover
  // response frozen while an interrupted provider operation finishes; also
  // tracks recovery polling so openingReplacement never spawns a second loop.
  useEffect(() => {
    if (!shouldPollState) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let polling = false;
    let refreshAfterFlight = false;
    const isHidden = () => document.visibilityState === 'hidden';
    const poll = async () => {
      clearTimeout(timer);
      timer = undefined;
      if (cancelled || polling || isHidden()) return;
      if (reconcilingTransferRef.current) {
        timer = setTimeout(() => void poll(), 1500);
        return;
      }
      polling = true;
      refreshAfterFlight = false;
      const startedControlGen = controlGeneration.current;
      const startedFence = factsRef.current?.fence ?? 0;
      const startedEpoch = visibilityEpoch.current;
      const isCurrent = () =>
        !cancelled &&
        !transferring.current &&
        !reconcilingTransferRef.current &&
        controlGeneration.current === startedControlGen &&
        visibilityEpoch.current === startedEpoch;
      let keepPolling = true;
      try {
        const state = await probeState();
        if (!isCurrent() || state.fence < Math.max(startedFence, factsRef.current?.fence ?? 0))
          return;
        factsRef.current = state;
        setFacts((previous) => {
          if (previous && previous.fence > state.fence) return previous;
          // probeState() builds a fresh object per call; keep the previous
          // identity when nothing changed so the 1.5s poll does not
          // re-render the interaction view on every idle tick.
          return previous && JSON.stringify(previous) === JSON.stringify(state) ? previous : state;
        });
        if (state.controlMode !== 'human' && (controllerRef.current || acquiringTokenRef.current)) {
          actionGeneration.current++;
          controlGeneration.current++;
          inputEpoch.current++;
          setLeaseKeepalive(false);
          setControllerToken(null);
        } else if (state.controlMode !== 'human') {
          setLeaseKeepalive(false);
        }
      } catch (cause) {
        if (
          isCurrent() &&
          startedFence >= (factsRef.current?.fence ?? 0) &&
          openingRef.current &&
          lostAccess(cause)
        ) {
          keepPolling = false;
          forgetPage();
        }
        // Existing control token remains subject to the server boundary.
      } finally {
        polling = false;
        if (!cancelled && keepPolling && !isHidden()) {
          if (refreshAfterFlight) {
            refreshAfterFlight = false;
            void poll();
          } else {
            timer = setTimeout(() => void poll(), 1500);
          }
        }
      }
    };
    const onVisibilityChange = () => {
      if (isHidden()) {
        refreshAfterFlight = false;
        clearTimeout(timer);
        timer = undefined;
      } else if (polling) {
        refreshAfterFlight = true;
      } else {
        void poll();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    if (!isHidden()) timer = setTimeout(() => void poll(), 1500);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [shouldPollState, forgetPage, probeState]);

  useEffect(() => {
    if (!active || (!controllerToken && !leaseKeepalive)) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (!cancelled) timer = setTimeout(renew, 60_000);
    };
    const renew = () => {
      const controlGen = controlGeneration.current;
      const isCurrent = () =>
        !cancelled && !transferring.current && controlGeneration.current === controlGen;
      const promise = interactionsApi
        .controllerToken(resourceId)
        .then((value) => {
          if (isCurrent() && controllerRef.current) setControllerToken(value.controllerToken);
        })
        .catch((cause) => {
          // Deadlines and transport errors do not revoke the lease. Every input
          // is still authorized against the live server fence.
          if (
            !cancelled &&
            !transferring.current &&
            cause instanceof ApiError &&
            [401, 403, 404, 409].includes(cause.status)
          ) {
            if (controlGeneration.current === controlGen) controlGeneration.current++;
            setLeaseKeepalive(false);
            setControllerToken(null);
            if (controllerRef.current) setError('控制权已失效，请重新接管。');
          }
        })
        .finally(() => {
          if (renewalInFlight.current?.promise === promise) renewalInFlight.current = null;
          schedule();
        });
      renewalInFlight.current = { resourceId, promise };
    };
    schedule();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [active, controllerToken, leaseKeepalive, resourceId]);

  const canReadPage = browserWorkspace && !!facts && !inactive && !denied && !stopped;
  const pageActivity =
    active &&
    canReadPage &&
    pageTabs.some(
      (page) =>
        page.media?.audio ||
        page.media?.video ||
        (facts.controlMode === 'agent' && page.activity?.fence === facts.fence)
    );
  useEffect(() => {
    if (pageActivity) notifyBrowserPagesChanged();
  }, [pageActivity, resourceId]);

  useEffect(() => {
    if (!active || !canReadPage) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let activePass: AbortController | undefined;
    let refreshAfterFlight = false;
    const isHidden = () => document.visibilityState === 'hidden';
    const update = async () => {
      clearTimeout(timer);
      timer = undefined;
      if (cancelled || activePass || isHidden()) return;
      const passController = new AbortController();
      activePass = passController;
      refreshAfterFlight = false;
      const startedControlGen = controlGeneration.current;
      const startedFence = factsRef.current?.fence ?? 0;
      const startedEpoch = visibilityEpoch.current;
      const isCurrent = () =>
        !cancelled &&
        !passController.signal.aborted &&
        !controlHandoffInFlight.current &&
        controlGeneration.current === startedControlGen &&
        visibilityEpoch.current === startedEpoch;
      let keepPolling = true;
      try {
        const info = await interactionsApi.pageInfo(resourceId, passController.signal);
        if (cancelled || passController.signal.aborted || isHidden()) return;
        setPageError(null);
        setPageTabs(info.tabs ?? []);
        setAddress(info.url);
        titleCallback.current?.(info.title.trim() || info.url || interfaceCopy('浏览器'));
        locationCallback.current?.(info.url);
        setHistory({
          canGoBack: info.canGoBack === true,
          canGoForward: info.canGoForward === true
        });
      } catch (cause) {
        if (!isCurrent() || isHidden() || startedFence < (factsRef.current?.fence ?? 0)) return;
        if (lostAccess(cause)) {
          try {
            const state = await probeState();
            if (!isCurrent() || state.fence < Math.max(startedFence, factsRef.current?.fence ?? 0))
              return;
            if (
              inactivePage(state.status) ||
              (!state.status && cause instanceof ApiError && cause.status === 404)
            ) {
              factsRef.current = { ...state, status: state.status ?? 'closed' };
              controlGeneration.current++;
              setFacts({ ...state, status: state.status ?? 'closed' });
              setLeaseKeepalive(false);
              setControllerToken(null);
              setFrame(null);
              laneRef.current?.close();
              keepPolling = false;
              return;
            }
            if (cause instanceof ApiError && cause.status !== 404) {
              keepPolling = false;
              forgetPage();
              return;
            }
          } catch (check) {
            if (!isCurrent() || isHidden() || startedFence < (factsRef.current?.fence ?? 0)) return;
            if (lostAccess(check)) {
              keepPolling = false;
              forgetPage();
              return;
            }
          }
        }
        setPageError(interfaceCopy('无法读取网页地址，请稍后重试。'));
      } finally {
        activePass = undefined;
        if (!cancelled && keepPolling && !isHidden()) {
          if (refreshAfterFlight) {
            refreshAfterFlight = false;
            void update();
          } else {
            timer = setTimeout(() => void update(), 750);
          }
        }
      }
    };
    const onVisibilityChange = () => {
      if (isHidden()) {
        refreshAfterFlight = false;
        activePass?.abort();
        clearTimeout(timer);
        timer = undefined;
      } else if (activePass) {
        refreshAfterFlight = true;
      } else {
        void update();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    void update();
    return () => {
      cancelled = true;
      activePass?.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [active, resourceId, canReadPage, forgetPage, pageInfoVersion, probeState]);

  const attemptedReopen = useRef<{ resourceId: string; pending: boolean } | null>(null);
  const [reopenStatus, setReopenStatus] = useState<{ resourceId: string; error?: string } | null>(
    null
  );
  const reopenPage = useCallback(
    async (url: string, restartOnly?: true) => {
      if (!onReopen) return;
      const previous = attemptedReopen.current;
      if (previous?.resourceId === resourceId && (previous.pending || restartOnly)) return;
      const attempt = { resourceId, pending: true };
      attemptedReopen.current = attempt;
      setReopenStatus({ resourceId });
      try {
        if (restartOnly) await onReopen(url, true);
        else await onReopen(url);
      } catch (cause) {
        if (attemptedReopen.current === attempt)
          setReopenStatus({
            resourceId,
            error: cause instanceof Error ? cause.message : interfaceCopy('未能重新打开网页')
          });
      } finally {
        attempt.pending = false;
      }
    },
    [onReopen, resourceId]
  );

  const restoreAddress = facts?.browserPage?.url || initialAddress;
  useEffect(() => {
    if (
      active &&
      browserWorkspace &&
      !stopped &&
      !denied &&
      facts?.resourceId === resourceId &&
      facts.status === 'unavailable' &&
      facts.hostRestarted &&
      facts.browserPage?.recovery === 'available' &&
      restoreAddress &&
      /^https?:\/\//i.test(restoreAddress)
    )
      void reopenPage(restoreAddress, true);
  }, [active, browserWorkspace, stopped, denied, facts, resourceId, restoreAddress, reopenPage]);

  const refreshState = useCallback(async () => {
    const generation = viewGeneration.current;
    const isHidden = () => document.visibilityState === 'hidden';
    abortStateProbe();
    if (isHidden()) {
      deferredRefreshRef.current = true;
      return;
    }
    deferredRefreshRef.current = false;
    try {
      const current = await probeState();
      if (generation === viewGeneration.current) {
        factsRef.current = current;
        setFacts(current);
      }
    } catch (cause) {
      if (
        (cause instanceof DOMException || cause instanceof Error) &&
        cause.name === 'AbortError' &&
        isHidden()
      ) {
        deferredRefreshRef.current = true;
        return;
      }
      if (generation === viewGeneration.current)
        setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [probeState, abortStateProbe]);
  refreshStateRef.current = refreshState;

  /** 重新观察：目标列表与 pointer 引用的 revision 都取最新一次。 */
  const refreshObservation = useCallback(async () => {
    if (factsRef.current?.desktop && factsRef.current.controlMode !== 'human') return;
    const generation = viewGeneration.current;
    const isHidden = () => document.visibilityState === 'hidden';
    if (isHidden()) {
      deferredObservationRef.current = true;
      return;
    }
    deferredObservationRef.current = false;
    try {
      const observed = await interactionsApi.observe(
        resourceId,
        layout === 'workspace' && resourceKind === 'computer' ? ['image'] : ['dom']
      );
      if (generation === viewGeneration.current) acceptObservation(observed);
    } catch (cause) {
      if (
        (cause instanceof DOMException || cause instanceof Error) &&
        cause.name === 'AbortError' &&
        isHidden()
      ) {
        deferredObservationRef.current = true;
        return;
      }
      if (generation === viewGeneration.current)
        setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [resourceId, layout, resourceKind, acceptObservation]);
  refreshObservationRef.current = refreshObservation;

  /** 已交付文件索引（WP09 文件接收）：独立加载，失败不影响控制面。 */
  const refreshDeliveries = useCallback(async () => {
    try {
      const page = await interactionsApi.listDeliveries(resourceId);
      setDeliveries(page.deliveries);
    } catch {
      setDeliveries([]);
    }
  }, [resourceId]);

  useEffect(() => {
    setDeliveries(null);
    void refreshDeliveries();
  }, [refreshDeliveries]);

  const handleTakeover = useCallback(async () => {
    if (transferring.current) return;
    transferring.current = true;
    controlHandoffInFlight.current = true;
    const generation = viewGeneration.current;
    const actionGen = ++actionGeneration.current;
    controlGeneration.current++;
    inputEpoch.current++;
    setBusy(true);
    setError(null);
    let settleControl!: () => void;
    const controlSettled = new Promise<void>((resolve) => {
      settleControl = resolve;
    });
    const isTakeoverOwner = () =>
      activeResourceRef.current === resourceId &&
      !accessExpired.current &&
      actionGeneration.current === actionGen;
    const promise = Promise.resolve()
      .then(async () => {
        try {
          // A reconnect may close the watch socket while this account already owns the
          // fence, even in a hidden renderer; keep acquiring the token and lease keepalive.
          if (facts?.controlMode !== 'human') {
            try {
              const result = await interactionsApi.takeover(resourceId);
              if (isTakeoverOwner()) setTakeover(result);
            } catch (cause) {
              // Another window may already have taken over for this account. Only
              // the owner-scoped token endpoint can restore that existing lease.
              if (!(
                cause instanceof ApiError && apiProblemCode(cause) === 'already_human_controlled'
              ))
                throw cause;
            }
            if (!isTakeoverOwner()) return;
            setHandback(null);
          }
          const token = await interactionsApi.controllerToken(resourceId);
          if (!isTakeoverOwner()) return;
          controlGeneration.current++;
          leaseResourceRef.current = resourceId;
          controllerRef.current = token.controllerToken;
          setLeaseKeepalive(true);
          setControllerToken(token.controllerToken);
        } finally {
          controlHandoffInFlight.current = false;
          settleControl();
        }
        await refreshState();
        if (generation === viewGeneration.current && !browserWorkspace) await refreshObservation();
      })
      .catch((cause) => {
        if (isTakeoverOwner()) setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (transferInFlight.current?.promise === promise) transferInFlight.current = null;
        controlHandoffInFlight.current = false;
        transferring.current = false;
        setBusy(false);
      });
    transferInFlight.current = { resourceId, kind: 'takeover', controlSettled, promise };
    await promise;
  }, [resourceId, refreshState, refreshObservation, facts?.controlMode, browserWorkspace]);

  const handleResume = useCallback(
    async (desktopMode?: 'realtime') => {
      if (transferring.current) return;
      transferring.current = true;
      controlHandoffInFlight.current = true;
      const generation = viewGeneration.current;
      const expectedFence = retryWorkflowFence ?? facts?.fence;
      const actionGen = ++actionGeneration.current;
      controlGeneration.current++;
      inputEpoch.current++;
      setBusy(true);
      setError(null);
      let settleControl!: () => void;
      const controlSettled = new Promise<void>((resolve) => {
        settleControl = resolve;
      });
      const promise = Promise.resolve()
        .then(async () => {
          let returned;
          try {
            // Drop unsent input, then let the already submitted human action finish
            // before returning the page to the agent. Never replay unknown effects.
            await inputQueue.current;
            if (desktopMode === 'realtime') {
              const current = () =>
                activeResourceRef.current === resourceId &&
                generation === viewGeneration.current &&
                actionGen === actionGeneration.current &&
                document.visibilityState !== 'hidden' &&
                factsRef.current?.desktop &&
                factsRef.current.controlMode === 'human' &&
                factsRef.current.waitingOn !== 'agent_step' &&
                factsRef.current.fence === expectedFence;
              if (!current()) return;
              const fresh = await interactionsApi.observe(resourceId, ['image']);
              if (!current()) return;
              acceptObservation(fresh);
              const token = controllerRef.current;
              if (!token || latestObservation.current !== fresh || !canHandOverDesktop(fresh))
                throw Error(interfaceCopy('当前桌面无法实时接管。请重新连接或选择后台协作。'));
              const result = await interactionsApi.action(resourceId, {
                controllerToken: token,
                action: {
                  kind: 'activate',
                  target: {
                    observationId: fresh.observationId,
                    revision: fresh.revision,
                    targetRef: realtimeTarget
                  }
                }
              });
              if (!current() || controllerRef.current !== token) return;
              if (
                !('receipt' in result) ||
                result.receipt.execution !== 'completed' ||
                result.receipt.effect !== 'confirmed'
              )
                throw Error(interfaceCopy('未能确认实时接管授权，已暂停交接。请重试。'));
            }
            returned = await interactionsApi.resume(
              resourceId,
              !!onWorkflowHandback && !facts?.desktop,
              expectedFence,
              desktopMode
            );
            setFailedWorkflowReturn(null);
            setHandback({ resourceId, fence: returned.fence });
            setLeaseKeepalive(false);
            if (generation === viewGeneration.current) {
              controlGeneration.current++;
              setTakeover(null);
              setControllerToken(null);
              setLastOutcome(null);
            }
          } finally {
            controlHandoffInFlight.current = false;
            settleControl();
          }
          if (returned.continuation) await onWorkflowHandback?.(returned.continuation);
          if (generation !== viewGeneration.current) return;
          await refreshState();
          if (!browserWorkspace && generation === viewGeneration.current)
            await refreshObservation();
        })
        .catch(async (cause) => {
          if (
            desktopMode === 'realtime' &&
            (actionGen !== actionGeneration.current || generation !== viewGeneration.current)
          )
            return;
          if (
            expectedFence !== undefined &&
            cause instanceof ApiError &&
            apiProblemCode(cause) === 'handback_observation_failed' &&
            generation === viewGeneration.current
          ) {
            setFailedWorkflowReturn({ resourceId, fence: expectedFence });
            setControllerToken(null);
            setLeaseKeepalive(false);
          }
          setError(cause instanceof Error ? cause.message : String(cause));
          if (generation === viewGeneration.current) await refreshState();
        })
        .finally(() => {
          if (transferInFlight.current?.promise === promise) transferInFlight.current = null;
          controlHandoffInFlight.current = false;
          transferring.current = false;
          setBusy(false);
        });
      transferInFlight.current = { resourceId, kind: 'resume', controlSettled, promise };
      await promise;
    },
    [
      resourceId,
      acceptObservation,
      refreshState,
      refreshObservation,
      onWorkflowHandback,
      browserWorkspace,
      retryWorkflowFence,
      facts?.desktop,
      facts?.fence
    ]
  );

  const handleStop = useCallback(async () => {
    actionGeneration.current++;
    inputEpoch.current++;
    setBusy(true);
    setError(null);
    try {
      stopRequested.current = true;
      const result = await interactionsApi.stop(resourceId, 'client_stop');
      setStopped(true);
      setFrame(null);
      if (!result.stopConfirmed) setError('已停止接收操作，设备仍在清理。');
      setTakeover(null);
      setLeaseKeepalive(false);
      setControllerToken(null);
      setLastOutcome(null);
      laneRef.current?.close();
      laneRef.current = null;
      onStopped?.();
      await refreshState();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }, [resourceId, refreshState, onStopped]);

  const handleSubmit = useCallback(
    async (action: InteractionSemanticAction, originalFrame?: InteractionFrameMessage) => {
      if (!controllerToken || transferring.current) return;
      const epoch = inputEpoch.current;
      setBusy(true);
      setError(null);
      try {
        let outcome = await interactionsApi.action(resourceId, { action, controllerToken });
        // Only the control boundary can prove that a stale click was never dispatched.
        if (originalFrame && action.kind === 'pointer' && staleCoordinate(outcome)) {
          setFrameNotice(interfaceCopy('正在同步网页画面'));
          const observed = await interactionsApi.observe(resourceId, ['dom']);
          if (epoch !== inputEpoch.current) return;
          acceptObservation(observed);
          const deadline = Date.now() + 1200;
          while (Date.now() < deadline && epoch === inputEpoch.current) {
            const live = liveFrame.current;
            if (
              live &&
              live.transformRevision !== originalFrame.transformRevision &&
              paintedFrame.current?.dataRef === live.dataRef
            )
              break;
            await new Promise((resolve) => setTimeout(resolve, 40));
          }
          if (epoch !== inputEpoch.current) return;
          const live = liveFrame.current;
          if (
            live &&
            live.transformRevision !== originalFrame.transformRevision &&
            originalFrame.dataRef === live.dataRef &&
            live.logicalWidth === originalFrame.logicalWidth &&
            live.logicalHeight === originalFrame.logicalHeight &&
            observed.targetRef === action.target.targetRef &&
            observed.revision === live.revision &&
            paintedFrame.current?.dataRef === live.dataRef
          ) {
            outcome = await interactionsApi.action(resourceId, {
              controllerToken,
              action: {
                ...action,
                target: {
                  observationId: observed.observationId,
                  targetRef: observed.targetRef,
                  revision: observed.revision
                },
                frameRef: live.frameRef,
                transformRevision: live.transformRevision
              }
            });
          } else {
            setFrameNotice(interfaceCopy('页面位置已更新，请点击当前目标'));
            return;
          }
        }
        if (epoch !== inputEpoch.current) return;
        if (originalFrame && staleCoordinate(outcome)) {
          setFrameNotice(
            interfaceCopy(
              action.kind === 'drag' ? '页面已变化，请重新拖动。' : '页面位置已更新，请点击当前目标'
            )
          );
          return;
        }
        setFrameNotice(null);
        setLastOutcome(frameOutcomeText(outcome));
        if (action.kind === 'switch_page' || action.kind === 'respond_dialog')
          setPageInfoVersion((version) => version + 1);
        const failure = actionFailure(outcome, resourceKind === 'browser');
        if (layout === 'workspace' && failure) {
          inputEpoch.current++;
          setError(failure);
        }
      } catch (cause) {
        if (epoch !== inputEpoch.current) return;
        inputEpoch.current++;
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setBusy(false);
      }
    },
    [resourceId, controllerToken, layout, resourceKind, acceptObservation]
  );

  /**
   * 标注记录的公共路径（§12.3）：绑定当前观察的 observationId/revision
   * （页面变化纪元），服务端对新鲜度拒绝答 409——此时重新观察并提示
   * 重选，绝不静默记录失效引用。观察级字段即可作证——dom 节点不是前提
   * （image 位置标注对没有 dom 部分的画面同样成立）。返回是否已记录。
   */
  const recordAnnotation = useCallback(
    async (mark: {
      targetRef: string;
      targetName: string;
      note: string;
      transformRevision?: number;
    }): Promise<boolean> => {
      const observed = observation;
      if (!observed || !observed.observationId) {
        setLastOutcome('暂不可标注：等待观察就绪。');
        return false;
      }
      setAnnotating(true);
      setError(null);
      try {
        await interactionsApi.annotateTargets(resourceId, [
          {
            targetRef: mark.targetRef,
            observationId: observed.observationId,
            revision: observed.revision,
            note: mark.note,
            ...(mark.transformRevision === undefined
              ? {}
              : { transformRevision: mark.transformRevision })
          }
        ]);
        onAnnotate?.({
          resourceId,
          targetRef: mark.targetRef,
          observationId: observed.observationId,
          revision: observed.revision,
          ...(mark.transformRevision === undefined
            ? {}
            : { transformRevision: mark.transformRevision }),
          ...(mark.note ? { note: mark.note } : {}),
          targetName: mark.targetName
        });
        setLastOutcome(`已记录标注：${mark.targetName || mark.targetRef}`);
        return true;
      } catch (cause) {
        if (cause instanceof ApiError && cause.status === 409) {
          await refreshObservation();
          setLastOutcome('页面已变化，标注未记录——已重新观察，请重新选择目标。');
        } else {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
        return false;
      } finally {
        setAnnotating(false);
      }
    },
    [resourceId, observation, onAnnotate, refreshObservation]
  );

  /** dom 目标标注：有画面帧时同时绑定帧的 transformRevision。 */
  const handleAnnotate = useCallback(
    (mark: { targetRef: string; targetName: string; note: string }) => {
      const transformRevision = frame?.transformRevision;
      return recordAnnotation({
        ...mark,
        ...(transformRevision === undefined ? {} : { transformRevision })
      });
    },
    [frame, recordAnnotation]
  );

  /**
   * 画面位置标注（④-4）：点选与确认之间帧的几何纪元可能已变——
   * transformRevision 不一致时如实拒绝（拓扑变化即失效，设计 L509），
   * 绝不静默记录错位坐标。成功后退出模式（单次手势语义）；被拒时保持
   * 模式开启，用户直接重新点选。
   */
  const handleAnnotateImage = useCallback(
    async (point: PendingImagePoint, note: string) => {
      const current = frame;
      if (!current) {
        setPendingImagePoint(null);
        setImageAnnotateMode(false);
        setLastOutcome('画面已断开，位置标注未记录——请重新进入位置标注。');
        return false;
      }
      if (current.transformRevision !== point.transformRevision) {
        setPendingImagePoint(null);
        setLastOutcome('画面尺寸或拓扑已变化，位置标注未记录——请重新点选位置。');
        return false;
      }
      const recorded = await recordAnnotation({
        targetRef: imageTargetRef(point.x, point.y),
        targetName: `画面位置 (${Math.round(point.x)}, ${Math.round(point.y)})`,
        note,
        transformRevision: point.transformRevision
      });
      setPendingImagePoint(null);
      if (recorded) setImageAnnotateMode(false);
      return recorded;
    },
    [frame, recordAnnotation]
  );

  const preparingInput = useRef<{
    epoch: number;
    revision: number;
    result: Promise<InteractionObservation>;
  } | null>(null);
  const readInputObservation = useCallback(
    (visible: InteractionFrameMessage, epoch: number) => {
      const pending = preparingInput.current;
      if (pending?.epoch === epoch && pending.revision === visible.revision) return pending.result;
      const result = interactionsApi.observe(resourceId, ['dom']).finally(() => {
        if (preparingInput.current?.result === result) preparingInput.current = null;
      });
      preparingInput.current = { epoch, revision: visible.revision, result };
      return result;
    },
    [resourceId]
  );

  const browserInputObservation = useCallback(
    async (visible: InteractionFrameMessage, epoch: number, renew = false, coordinates = false) => {
      // Identical pixels can be reused after resizing. In that case the
      // image URL stays the same and the browser emits no second load event.
      const matchesFrame = () =>
        liveFrame.current?.transformRevision === visible.transformRevision &&
        (liveFrame.current?.revision === visible.revision ||
          (coordinates && liveFrame.current?.dataRef === visible.dataRef)) &&
        (paintedFrame.current?.dataRef === visible.dataRef ||
          (paintedFrame.current?.transformRevision === visible.transformRevision &&
            paintedFrame.current?.revision === visible.revision));
      if (inputEpoch.current !== epoch) return null;
      if (matchesFrame()) {
        let observed = latestObservation.current;
        if (renew || observed?.revision !== visible.revision)
          observed = await readInputObservation(visible, epoch);
        if (inputEpoch.current !== epoch) return null;
        acceptObservation(observed);
        if (coordinates && observed.revision !== visible.revision) {
          // A subframe can navigate without moving the clicked form. Wait for
          // pixels from the new observation before reusing a point from the old one.
          const deadline = Date.now() + 450;
          while (
            epoch === inputEpoch.current &&
            Date.now() < deadline &&
            (liveFrame.current?.revision ?? 0) < observed.revision
          )
            await new Promise((resolve) => setTimeout(resolve, 30));
        }
        if (
          inputEpoch.current === epoch &&
          matchesFrame() &&
          (observed.revision === visible.revision ||
            (coordinates &&
              liveFrame.current?.revision === observed.revision &&
              liveFrame.current?.dataRef === visible.dataRef &&
              paintedFrame.current?.dataRef === visible.dataRef)) &&
          observed.revision === latestObservation.current?.revision
        )
          return observed;
      }
      if (inputEpoch.current !== epoch) return null;
      inputEpoch.current++;
      if (coordinates) setFrameNotice(interfaceCopy('页面位置已更新，请点击当前目标'));
      else setError('网页画面已更新，请在当前画面重新操作。');
      return null;
    },
    [readInputObservation, acceptObservation]
  );

  const submitFrameGesture = useCallback(
    (
      current: InteractionFrameMessage,
      gesture: FrameGesture | Pick<HumanDragAction, 'kind' | 'from' | 'to'>
    ) => {
      if (!controllerToken || transferring.current || facts?.waitingOn === 'agent_step') return;
      const observed = observation;
      if (!observed && !browserWorkspace) return;
      const submit = (snapshot: InteractionObservation) =>
        handleSubmit(
          {
            ...gesture,
            target: {
              observationId: snapshot.observationId,
              targetRef:
                browserWorkspace || snapshot.targetRef === 'desktop'
                  ? (snapshot.targetRef ?? 'dom:any')
                  : 'dom:any',
              revision: snapshot.revision
            },
            frameRef: current.frameRef,
            transformRevision: current.transformRevision
          },
          browserWorkspace ? current : undefined
        );
      if (layout !== 'workspace') return submit(observed!);
      pendingText.current = null;
      pendingWheel.current = null;
      const epoch = inputEpoch.current;
      inputQueue.current = inputQueue.current
        .then(async () => {
          if (inputEpoch.current !== epoch) return;
          const snapshot = browserWorkspace
            ? await browserInputObservation(current, epoch, false, true)
            : observed;
          if (snapshot && inputEpoch.current === epoch) await submit(snapshot);
        })
        .catch((cause) => {
          if (inputEpoch.current === epoch) {
            inputEpoch.current++;
            setError(cause instanceof Error ? cause.message : String(cause));
          }
        });
      return inputQueue.current;
    },
    [
      controllerToken,
      observation,
      handleSubmit,
      layout,
      facts?.waitingOn,
      browserWorkspace,
      browserInputObservation
    ]
  );

  const desktopPress = useRef<{
    epoch: number;
    pointer: number;
    x: number;
    y: number;
    rect: DOMRect;
    frame: InteractionFrameMessage;
  } | null>(null);
  const handleFrameClick = (event: ReactMouseEvent<HTMLImageElement>) => {
    if (!imageAnnotateMode && !controllerToken) {
      setLastOutcome('未接管：点击操作需要先人工接管。');
      if (layout === 'workspace')
        setError(
          interfaceCopy(
            resourceKind === 'computer' ? '请先接管，再操作电脑。' : '请先点击“接管”，再操作网页。'
          )
        );
      return;
    }
    const current = facts?.desktop ? paintedFrame.current : frame;
    if (!current?.logicalWidth || !current.logicalHeight) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const point = framePoint(rect, current, event.clientX, event.clientY);
    if (imageAnnotateMode) {
      setPendingImagePoint({ ...point, transformRevision: current.transformRevision });
      return;
    }
    return submitFrameGesture(current, { kind: 'pointer', action: 'click', ...point });
  };

  const humanMode = facts?.controlMode === 'human' && Boolean(controllerToken);
  const handoffPending = humanMode && facts?.waitingOn === 'agent_step';
  const confirmKey = useRef<AbortController | null>(null);
  useEffect(
    () => () => confirmKey.current?.abort(),
    [active, resourceId, controllerToken, facts?.fence, humanMode, handoffPending, busy]
  );
  // Windows treats the release of the confirmation key as new user input.
  const handOverOnKeyRelease = (key: string) => {
    confirmKey.current?.abort();
    const pending = new AbortController();
    confirmKey.current = pending;
    const options = { signal: pending.signal, capture: true };
    const cancel = () => pending.abort();
    window.addEventListener('blur', cancel, { signal: pending.signal });
    window.addEventListener('keydown', cancel, options);
    window.addEventListener('pointerdown', cancel, options);
    document.addEventListener('visibilitychange', cancel, options);
    window.addEventListener(
      'keyup',
      (event) => {
        cancel();
        if (event.key === key) void handleResume('realtime');
      },
      options
    );
  };
  const locatedPage = useRef('');
  useEffect(() => {
    if (!active || !locatePage?.id || locatedPage.current === locatePage.key) return;
    const target = pageTabs.find((page) => page.target?.observationId === locatePage.id);
    if (!target?.target) return;
    if (target.active) {
      locatedPage.current = locatePage.key;
      return;
    }
    // Locating a background page never takes control away from the agent.
    if (!humanMode || handoffPending || busy) return;
    locatedPage.current = locatePage.key;
    void handleSubmit({ kind: 'switch_page', target: target.target });
  }, [
    active,
    locatePage?.id,
    locatePage?.key,
    pageTabs,
    humanMode,
    handoffPending,
    busy,
    handleSubmit
  ]);
  useLayoutEffect(() => {
    inputEpoch.current++;
    return () => {
      inputEpoch.current++;
    };
  }, [active, resourceId, controllerToken, frameFresh]);
  const sendFocusedInput = (value: { text: string } | { keys: string[] } | WheelInput) => {
    if (
      !active ||
      !controllerToken ||
      !frameFresh ||
      imageAnnotateMode ||
      transferring.current ||
      handoffPending ||
      pageTabs.some((tab) => tab.active && tab.dialog)
    )
      return;
    if (
      'axis' in value &&
      browserWorkspace &&
      (paintedFrame.current?.revision !== liveFrame.current?.revision ||
        value.at.transformRevision !== liveFrame.current?.transformRevision)
    )
      return;
    if ('text' in value && value.text.length > 20_000) {
      setError('一次输入不能超过 20,000 个字符。');
      return;
    }
    const epoch = inputEpoch.current;
    const visible = frame;
    const wheel = pendingWheel.current;
    if (
      'axis' in value &&
      wheel &&
      wheel.epoch === epoch &&
      wheel.revision === visible?.revision &&
      wheel.value.axis === value.axis &&
      wheel.value.at.transformRevision === value.at.transformRevision &&
      wheel.value.at.x === value.at.x &&
      wheel.value.at.y === value.at.y &&
      wheelDirection(wheel.value) === wheelDirection(value) &&
      Math.abs(wheel.value.delta + value.delta) <= 5000 &&
      Math.abs((wheel.value.deltaX ?? 0) + (value.deltaX ?? 0)) <= 5000
    ) {
      wheel.value.delta += value.delta;
      if (value.deltaX) wheel.value.deltaX = (wheel.value.deltaX ?? 0) + value.deltaX;
      return;
    }
    const wheelBatch =
      browserWorkspace && 'axis' in value ? { value, epoch, revision: visible?.revision } : null;
    pendingWheel.current = wheelBatch;
    // Send the first edit immediately. While a request is in flight, merge only
    // consecutive text input; pointer/key events remain ordering boundaries.
    if (
      'text' in value &&
      pendingText.current?.epoch === epoch &&
      pendingText.current.transform === visible?.transformRevision &&
      pendingText.current.text.length + value.text.length <= 20_000
    ) {
      pendingText.current.text += value.text;
      return;
    }
    const batch =
      'text' in value ? { epoch, text: value.text, transform: visible?.transformRevision } : null;
    pendingText.current = batch;
    inputQueue.current = inputQueue.current
      .then(async () => {
        if (pendingText.current === batch) pendingText.current = null;
        if (pendingWheel.current === wheelBatch) pendingWheel.current = null;
        if (inputEpoch.current !== epoch) return;
        // Browser keyboard input targets the focused surface, not a DOM
        // element. Reuse its observation until the provider rejects it as
        // stale; collecting the entire DOM before every key creates a backlog.
        let fresh =
          browserWorkspace && visible
            ? await browserInputObservation(visible, epoch)
            : (resourceKind === 'browser' && latestObservation.current) ||
              (await interactionsApi.observe(
                resourceId,
                resourceKind === 'computer' ? ['image'] : ['dom']
              ));
        if (inputEpoch.current !== epoch || !fresh?.targetRef) return;
        const submit = (observed: InteractionObservation) => {
          const target = {
            observationId: observed.observationId,
            targetRef: observed.targetRef!,
            revision: observed.revision
          };
          return interactionsApi.action(resourceId, {
            controllerToken,
            action:
              'text' in value
                ? { kind: 'set_text', target, text: batch!.text, mode: 'append' }
                : 'keys' in value
                  ? { kind: 'key', target, keys: value.keys }
                  : { kind: 'scroll', target, ...value }
          });
        };
        let outcome = await submit(fresh);
        if (browserWorkspace && 'at' in value && value.at && staleCoordinate(outcome)) {
          if (inputEpoch.current !== epoch) return;
          const next = await interactionsApi.observe(resourceId, ['dom']);
          if (inputEpoch.current === epoch) {
            acceptObservation(next);
            setFrameNotice(interfaceCopy('页面已更新，可以继续滚动'));
          }
          return;
        }
        // Retry only a proven no-effect stale observation rejection, never a
        // timeout or an ambiguous result that may already have typed the text.
        if (
          resourceKind === 'browser' &&
          inputEpoch.current === epoch &&
          'receipt' in outcome &&
          outcome.receipt.execution === 'rejected' &&
          outcome.receipt.effect === 'none' &&
          outcome.receipt.errorCode === 'observation_stale'
        ) {
          const previousTarget = fresh.targetRef;
          fresh =
            browserWorkspace && visible
              ? await browserInputObservation(visible, epoch, true)
              : await interactionsApi.observe(resourceId, ['dom']);
          if (inputEpoch.current !== epoch || !fresh) return;
          if (fresh.targetRef === previousTarget) outcome = await submit(fresh);
        }
        if (inputEpoch.current === epoch) {
          acceptObservation(fresh);
          setLastOutcome(frameOutcomeText(outcome));
        }
        const failure = actionFailure(outcome, resourceKind === 'browser');
        if (inputEpoch.current === epoch) {
          if (failure) inputEpoch.current++;
          setError(failure);
        }
      })
      .catch((cause) => {
        if (inputEpoch.current === epoch) {
          inputEpoch.current++;
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      });
  };

  const surfaceCanvas = useRef<HTMLDivElement>(null);
  useBrowserViewport(
    surfaceCanvas,
    resourceId,
    controllerToken,
    !nativeDesktop &&
      layout === 'workspace' &&
      resourceKind === 'browser' &&
      active &&
      !stopped &&
      !transferring.current &&
      !handoffPending &&
      !pageTabs.some((tab) => tab.active && tab.dialog) &&
      laneStatus === 'watching',
    setError
  );
  const focusedInput = useRef(sendFocusedInput);
  focusedInput.current = sendFocusedInput;
  useEffect(() => {
    const element = surfaceCanvas.current;
    if (!element || !active || !controllerToken) return;
    let deltaX = 0,
      deltaY = 0,
      epoch = inputEpoch.current;
    let at: WheelInput['at'] | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      timer = undefined;
      if (
        at &&
        epoch === inputEpoch.current &&
        at.transformRevision === liveFrame.current?.transformRevision
      ) {
        const x = Math.max(-5000, Math.min(5000, deltaX));
        const y = Math.max(-5000, Math.min(5000, deltaY));
        // Splitting a trackpad tick into two queued actions builds seconds of
        // backlog during a mostly vertical gesture with even slight sideways drift.
        if (x && (resourceKind !== 'browser' || !y))
          focusedInput.current({ axis: 'x', delta: x, at });
        if (y)
          focusedInput.current({
            axis: 'y',
            delta: y,
            ...(resourceKind === 'browser' && x ? { deltaX: x } : {}),
            at
          });
      }
      deltaX = deltaY = 0;
    };
    const wheel = (event: WheelEvent) => {
      if (resourceKind === 'browser' && (event.ctrlKey || event.metaKey || event.altKey)) return;
      const image = element.querySelector('img');
      const current =
        resourceKind === 'browser' || factsRef.current?.desktop
          ? paintedFrame.current
          : liveFrame.current;
      if (!image || !current?.logicalWidth || !current.logicalHeight) return;
      const rect = image.getBoundingClientRect();
      if (
        !rect.width ||
        !rect.height ||
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      )
        return;
      event.preventDefault();
      const pageMode = event.deltaMode === 2;
      const scale = event.deltaMode === 1 ? 16 : pageMode ? 600 : 1;
      if (epoch !== inputEpoch.current || current.transformRevision !== at?.transformRevision) {
        deltaX = deltaY = 0;
        epoch = inputEpoch.current;
      }
      at = {
        frameRef: current.frameRef,
        transformRevision: current.transformRevision,
        ...framePoint(rect, current, event.clientX, event.clientY)
      };
      if (resourceKind === 'browser') {
        // Chromium consumes logical CSS pixels in the guest. Page-sized ticks
        // and fitted previews both need the dimensions of that viewport.
        deltaX +=
          event.deltaX *
          (pageMode ? current.logicalWidth : scale * (current.logicalWidth / rect.width));
        deltaY +=
          event.deltaY *
          (pageMode ? current.logicalHeight : scale * (current.logicalHeight / rect.height));
      } else {
        deltaX += event.deltaX * scale;
        deltaY += event.deltaY * scale;
      }
      if (resourceKind === 'browser') flush();
      else timer ??= setTimeout(flush, 80);
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => {
      element.removeEventListener('wheel', wheel);
      clearTimeout(timer);
    };
  }, [active, controllerToken, resourceKind]);

  const navigateBrowser = (command: 'back' | 'forward' | 'reload' | { url: string }) => {
    if (!controllerToken || busy || stopped || transferring.current || handoffPending) return;
    const epoch = ++inputEpoch.current;
    setBusy(true);
    setError(null);
    inputQueue.current = inputQueue.current.then(async () => {
      try {
        if (epoch !== inputEpoch.current) return;
        if (typeof command === 'string')
          await interactionsApi.navigateHistory(resourceId, command, controllerToken);
        else await interactionsApi.navigate(resourceId, command.url, controllerToken);
        if (epoch !== inputEpoch.current) return;
        const info = await interactionsApi.pageInfo(resourceId);
        if (epoch !== inputEpoch.current) return;
        titleCallback.current?.(info.title.trim() || info.url || interfaceCopy('浏览器'));
        locationCallback.current?.(info.url);
        setAddress(info.url);
        setHistory({
          canGoBack: info.canGoBack === true,
          canGoForward: info.canGoForward === true
        });
      } catch (cause) {
        if (epoch === inputEpoch.current) {
          inputEpoch.current++;
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      } finally {
        setBusy(false);
      }
    });
    return inputQueue.current;
  };

  const statusText = handoffPending
    ? '正在等待先前操作结束，暂不可输入'
    : facts
      ? interactionStatusLabel({
          mode: facts.controlMode,
          waitingOn: facts.waitingOn,
          nodeConfirmed: facts.waitingOn !== 'agent_step' || facts.controlMode !== 'human',
          inFlightCount: takeover ? takeover.inFlightUnknown.length : 0
        })
      : '正在读取交互状态…';

  const pageClosed = stopped || inactive;

  const localReopen = reopenStatus?.resourceId === resourceId ? reopenStatus : null;
  const restoring = openingReplacement || (localReopen !== null && localReopen.error === undefined);
  const restoreFailed =
    pageClosed &&
    !denied &&
    !restoring &&
    (!!localReopen?.error || facts?.browserPage?.recovery === 'failed');
  const canReopenPage =
    !denied && !restoring && pageClosed && onReopen && /^https?:\/\//i.test(address);
  const retryReopenPage = useCallback(() => reopenPage(address), [reopenPage, address]);
  const reconnecting =
    !pageClosed &&
    !denied &&
    !frameFresh &&
    (laneStatus === 'closed' || laneStatus === 'idle' || laneStatus === 'unavailable');
  const manualConnect =
    reconnecting && (laneStatus === 'unavailable' || reconnectAttempts.current >= 5);
  const pageMessage = denied
    ? '无法访问此网页'
    : pageClosed
      ? restoring
        ? '正在重新打开网页'
        : facts?.hostRestarted && !restoreFailed
          ? '桌面已重启，网页已关闭'
          : '网页已关闭'
      : reconnecting
        ? manualConnect
          ? '画面连接已断开'
          : '画面已暂停，正在重连'
        : '正在打开网页';
  const recoverAction =
    canReopenPage && !restoreFailed ? (
      <ControlButton size="small" disabled={busy} onClick={() => void retryReopenPage()}>
        {interfaceCopy('重新打开网页')}
      </ControlButton>
    ) : manualConnect ? (
      <ControlButton
        size="small"
        onClick={() => {
          reconnectAttempts.current = 0;
          setReconnectTick((tick) => tick + 1);
        }}
      >
        {interfaceCopy('重新连接')}
      </ControlButton>
    ) : null;
  const native = useNativeBrowser(
    surfaceCanvas,
    resourceId,
    controllerToken,
    nativeDesktop &&
      active &&
      !pageClosed &&
      !denied &&
      !handoffPending &&
      !transferring.current &&
      laneStatus === 'watching',
    !controllerToken && browserPreferences.viewMode === 'original'
  );
  const selectedPage = pageTabs.find((tab) => tab.active);
  const activity =
    facts?.controlMode === 'agent' && selectedPage?.activity?.fence === facts?.fence
      ? selectedPage?.activity
      : undefined;
  const activityLabel =
    browserPreferences.showAgentActivity &&
    activity &&
    {
      read: '正在读取网页',
      observe: '正在查看网页',
      click: '正在点击',
      drag: '正在拖动',
      type: '正在输入',
      scroll: '正在滚动',
      wait: '正在等待网页',
      workflow: '正在运行网页工作流'
    }[activity.kind];
  const point = nativeDesktop
    ? activity?.point
    : activity?.transformRevision === frame?.transformRevision && frameFresh
      ? activity?.point
      : undefined;
  const pageControlDisabled = !humanMode || handoffPending || busy;
  const canChangeSize =
    browserWorkspace &&
    !controllerToken &&
    !handoffPending &&
    !pageClosed &&
    !denied &&
    (nativeDesktop ? !!native.page : !!frame && frame.logicalWidth > 0 && frame.logicalHeight > 0);
  const originalSize = canChangeSize && browserPreferences.viewMode === 'original';
  useLayoutEffect(() => {
    const canvas = surfaceCanvas.current;
    if (!canvas) return;
    canvas.scrollLeft = originalSize ? (canvas.scrollWidth - canvas.clientWidth) / 2 : 0;
    canvas.scrollTop = 0;
  }, [originalSize]);
  const browserControlLabel = interfaceCopy(
    handoffPending || transferring.current
      ? '正在交接'
      : humanMode
        ? '你已接管'
        : activityLabel ||
          (facts?.waitingOn === 'agent_step'
            ? '智能体操作中'
            : facts?.agentHasControl
              ? '智能体控制中'
              : facts?.controlMode === 'human'
                ? '人工控制中'
                : '待操作')
  );
  const frameDrag = useBrowserFrameDrag(
    browserWorkspace &&
      active &&
      humanMode &&
      frameFresh &&
      !pageClosed &&
      !denied &&
      !handoffPending &&
      !transferring.current &&
      !selectedPage?.dialog &&
      !imageAnnotateMode,
    frame,
    inputEpoch,
    (visible, from, signal): SendDrag => {
      const epoch = inputEpoch.current;
      const key = createClientCorrelationToken();
      let target: HumanDragAction['target'] | undefined;
      pendingText.current = null;
      pendingWheel.current = null;
      const beforePress = inputQueue.current;
      // Later clicks and keys must stay behind the final release even when
      // the initial press is still in flight.
      let finish!: () => void;
      const released = new Promise<void>((resolve) => {
        finish = resolve;
      });
      inputQueue.current = beforePress.then(() => released);
      return (phase, destination) => {
        const work = beforePress
          .then(async () => {
            if (
              !controllerToken ||
              (phase !== 'cancel' && (signal.aborted || inputEpoch.current !== epoch))
            )
              return false;
            if (phase === 'start') {
              const observed = await browserInputObservation(visible, epoch, false, true);
              if (!observed?.targetRef || signal.aborted || epoch !== inputEpoch.current)
                return false;
              target = {
                targetRef: observed.targetRef,
                observationId: observed.observationId,
                revision: observed.revision
              };
            }
            if (!target) return false;
            const outcome = await interactionsApi.action(resourceId, {
              controllerToken,
              action: {
                kind: 'drag',
                stream: { key, phase },
                from,
                to: destination(),
                target,
                frameRef: visible.frameRef,
                transformRevision: visible.transformRevision
              }
            });
            const failure = actionFailure(outcome, true);
            if (failure && phase !== 'cancel' && epoch === inputEpoch.current)
              setFrameNotice(
                staleCoordinate(outcome) ? interfaceCopy('页面已变化，请重新拖动。') : failure
              );
            return !failure;
          })
          .catch((cause) => {
            if (phase !== 'cancel' && epoch === inputEpoch.current)
              setError(cause instanceof Error ? cause.message : String(cause));
            return false;
          });
        if (phase === 'end' || phase === 'cancel') return work.finally(finish);
        return work;
      };
    },
    (visible) => {
      const epoch = inputEpoch.current;
      if (latestObservation.current?.revision !== visible.revision)
        void readInputObservation(visible, epoch)
          .then((observed) => {
            if (inputEpoch.current === epoch && observed.revision === visible.revision)
              acceptObservation(observed);
          })
          .catch(() => {});
    },
    () => setFrameNotice(interfaceCopy('页面已变化，请重新拖动。'))
  );
  function finishMotionFrame(loaded: boolean, presented = false) {
    if (!frame || loadingMotionFrame.current !== frame) return;
    if (motionPaintTick.current !== undefined) cancelAnimationFrame(motionPaintTick.current);
    motionPaintTick.current = undefined;
    const advance = () => {
      motionPaintTick.current = undefined;
      if (loadingMotionFrame.current !== frame) return;
      const next = liveFrame.current;
      loadingMotionFrame.current = null;
      if (next && next.dataRef !== frame.dataRef) {
        loadingMotionFrame.current = next;
        setFrame(next);
      }
    };
    if (loaded && !presented && liveFrame.current?.dataRef !== frame.dataRef) {
      // If downloads take longer than a frame interval, replacing src inside
      // load can skip every paint. Leave the decoded image up for one refresh.
      motionPaintTick.current = requestAnimationFrame(() => {
        motionPaintTick.current = requestAnimationFrame(advance);
      });
    } else advance();
  }

  const browserControlMode =
    handoffPending || transferring.current
      ? 'pending'
      : humanMode
        ? 'human'
        : activity || facts?.agentHasControl || facts?.waitingOn === 'agent_step'
          ? 'agent'
          : 'idle';
  const desktopMode =
    facts?.desktop && facts.controlMode === 'agent' ? facts.desktopMode : undefined;
  const idleDesktop =
    facts?.desktop &&
    facts.controlMode === 'agent' &&
    (desktopMode === 'ready' || !facts.agentHasControl) &&
    laneStatus !== 'unavailable' &&
    laneStatus !== 'closed';
  const takeoverLabel = interfaceCopy(
    desktopMode === 'ready' ? '取消等待' : desktopMode === 'realtime' ? '立即中断' : '接管'
  );
  const desktopTargets = facts?.desktop
    ? observation?.dom?.nodes.filter(
        (node) =>
          (node.ref.startsWith('view-') &&
            (node.role === 'AXWindow' || node.role === 'AXDisplay')) ||
          node.ref.startsWith('front-view-window-') ||
          node.ref.startsWith('restore-view-window-')
      )
    : undefined;
  const switchDesktop = async (targetRef: string) => {
    if (
      !humanMode ||
      !facts?.desktop ||
      !observation ||
      !desktopTargets?.some((node) => node.ref === targetRef)
    )
      return;
    const epoch = inputEpoch.current;
    await inputQueue.current;
    const current = latestObservation.current;
    if (epoch !== inputEpoch.current || !current?.dom?.nodes.some((node) => node.ref === targetRef))
      return;
    await handleSubmit({
      kind: 'activate',
      target: {
        observationId: current.observationId,
        revision: current.revision,
        targetRef
      }
    });
    await refreshObservation();
  };
  const resourceControls = (
    <>
      {browserWorkspace && browserControlMode !== 'human' ? (
        <span
          role="status"
          className="browser-control-owner"
          data-mode={browserControlMode}
          title={browserControlLabel}
        >
          <i aria-hidden="true" />
          <span>{browserControlLabel}</span>
        </span>
      ) : null}
      {!controllerToken && !stopped && facts ? (
        <ControlButton
          variant={desktopMode === 'ready' || desktopMode === 'realtime' ? 'outlined' : 'text'}
          size="small"
          disabled={busy}
          className={browserWorkspace ? 'workspace-browser-handoff' : undefined}
          aria-label={takeoverLabel}
          title={takeoverLabel}
          icon={browserWorkspace ? <MousePointer2 size={15} /> : undefined}
          onClick={() => void handleTakeover()}
        >
          <span className="workspace-browser-handoff-label">{takeoverLabel}</span>
        </ControlButton>
      ) : null}
      {browserWorkspace && (humanMode || retryWorkflowFence !== undefined) ? (
        <ControlButton
          variant="text"
          disabled={handoffPending || transferring.current}
          className="workspace-browser-handoff"
          aria-label={interfaceCopy(retryWorkflowFence === undefined ? '交还给智能体' : '重试交还')}
          title={interfaceCopy(retryWorkflowFence === undefined ? '交还给智能体' : '重试交还')}
          icon={<Bot size={18} />}
          onClick={() => void handleResume()}
        />
      ) : null}
      {facts?.desktop && !stopped ? (
        <>
          {humanMode ? (
            <>
              <Dropdown
                trigger={['click']}
                disabled={busy || handoffPending}
                onOpenChange={(open) => {
                  if (open) void refreshObservation();
                }}
                menu={{
                  style: { maxHeight: '65vh', maxWidth: 'min(480px,90vw)', overflow: 'auto' },
                  items:
                    desktopTargets?.map((node) => ({
                      key: node.ref,
                      label: node.ref.startsWith('front-')
                        ? interfaceCopy('切到前台（会切换焦点）')
                        : node.name
                    })) ?? [],
                  onClick: ({ key }) => void switchDesktop(key)
                }}
              >
                <ControlButton variant="text" size="small" disabled={busy || handoffPending}>
                  {interfaceCopy('切换显示器或窗口')}
                </ControlButton>
              </Dropdown>
              <div
                className="ix-desktop-handoff"
                role="group"
                aria-label={interfaceCopy('交给智能体')}
              >
                <ControlButton
                  color="primary"
                  variant="outlined"
                  size="small"
                  disabled={busy || handoffPending}
                  icon={<Bot size={16} />}
                  title={interfaceCopy('交给智能体在后台操作，遇到冲突会暂停。')}
                  onClick={() => void handleResume()}
                >
                  {interfaceCopy('后台协作')}
                </ControlButton>
                {active && canHandOverDesktop(observation) && (
                  <Dropdown
                    key={facts.fence}
                    trigger={['click']}
                    disabled={busy || handoffPending}
                    menu={{
                      items: [
                        {
                          type: 'group',
                          label: (
                            <div className="ix-desktop-consent">
                              <strong>{interfaceCopy('允许智能体在前台跨应用操作')}</strong>
                              <span>
                                {interfaceCopy(
                                  '正在运行的任务可立即接管。还没有任务时，请在当前会话发送任务。'
                                )}
                              </span>
                              <span>
                                {interfaceCopy(
                                  '接管持续到本次任务完成或你主动打断。等待时切换到其他应用或锁屏会取消授权。'
                                )}
                              </span>
                              <span>
                                {interfaceCopy(
                                  '执行时，移动鼠标或按键会立即中断接管，不会自动恢复。'
                                )}
                              </span>
                            </div>
                          ),
                          children: [{ key: 'realtime', label: interfaceCopy('确认实时接管') }]
                        }
                      ],
                      onClick: ({ key, domEvent }) => {
                        if (key !== 'realtime' || busy || handoffPending) return;
                        if ('key' in domEvent) {
                          domEvent.preventDefault();
                          if (!domEvent.repeat) handOverOnKeyRelease(domEvent.key);
                        } else void handleResume('realtime');
                      }
                    }}
                  >
                    <ControlButton
                      variant="text"
                      size="small"
                      aria-label={interfaceCopy('实时接管')}
                      aria-haspopup="menu"
                      disabled={busy || handoffPending}
                    >
                      {interfaceCopy('实时接管')}
                      <ChevronDown size={14} aria-hidden />
                    </ControlButton>
                  </Dropdown>
                )}
              </div>
            </>
          ) : (
            <span role="status" className="ix-desktop-mode" data-mode={facts.desktopMode}>
              {desktopStatus(facts)}
            </span>
          )}
          <ControlButton variant="text" size="small" onClick={() => void handleStop()}>
            {interfaceCopy('断开桌面')}
          </ControlButton>
        </>
      ) : !browserWorkspace && !stopped ? (
        <Dropdown
          trigger={['click']}
          menu={{
            items: [
              ...(humanMode || retryWorkflowFence !== undefined
                ? [
                    {
                      key: 'release',
                      label: interfaceCopy(
                        retryWorkflowFence === undefined ? '结束接管' : '重试交还'
                      ),
                      disabled: handoffPending
                    }
                  ]
                : []),
              {
                key: 'stop',
                label:
                  resourceKind === 'computer'
                    ? interfaceCopy('停止应用')
                    : interfaceCopy('停止浏览器'),
                danger: true
              }
            ],
            onClick: ({ key }) => {
              if (key === 'stop') void handleStop();
              else if (key === 'release') void handleResume();
            }
          }}
        >
          <ControlButton
            variant="text"
            size="small"
            aria-label={interfaceCopy('更多操作')}
            title={interfaceCopy('更多操作')}
            icon={<MoreHorizontal size={18} />}
          />
        </Dropdown>
      ) : null}
    </>
  );

  const displayWidth = (nativeDesktop ? native.page?.width : frame?.logicalWidth) ?? 0;
  const displayHeight = (nativeDesktop ? native.page?.height : frame?.logicalHeight) ?? 0;
  const surfaceNotices = (
    <>
      {frameNotice && browserWorkspace && !pageClosed && !denied && (
        <StatusNotice as="div" tone="info" role="status" className="browser-frame-notice">
          {frameNotice}
        </StatusNotice>
      )}
      {error &&
      (!browserWorkspace ||
        (!denied &&
          (pageClosed ? !!operationError : nativeDesktop ? native.ready : !!frameFresh))) ? (
        <StatusNotice as="p" tone="error" className="ix-surface-error" role="alert">
          {error}
        </StatusNotice>
      ) : null}
    </>
  );
  const pointerOverlay =
    browserWorkspace &&
    browserPreferences.showAgentPointer &&
    !denied &&
    !pageClosed &&
    point &&
    displayWidth > 0 &&
    displayHeight > 0 ? (
      <div
        className="browser-pointer-layer"
        aria-hidden="true"
        style={
          {
            aspectRatio: displayWidth / displayHeight,
            '--ix-frame-ratio': displayWidth / displayHeight
          } as CSSProperties
        }
      >
        <span
          key={activity?.transformRevision}
          className="browser-agent-point"
          data-click={activity?.kind === 'click' || undefined}
          style={{
            left: (100 * point.x) / displayWidth + '%',
            top: (100 * point.y) / displayHeight + '%'
          }}
        >
          <MousePointer2 className="browser-agent-pointer" size={21} />
        </span>
      </div>
    ) : null;

  const controlCard =
    browserWorkspace && !pageClosed && !denied && facts ? (
      <div className="browser-control-anchor">
        <div
          className="browser-control-card"
          role="group"
          aria-label={interfaceCopy('浏览器控制')}
          data-mode={browserControlMode}
        >
          {resourceControls}
        </div>
      </div>
    ) : null;

  if (layout === 'workspace')
    return (
      <section
        className={`sess-interaction-workspace ix-surface ix-surface-${resourceKind ?? 'browser'}`}
        aria-label={
          resourceKind === 'computer' ? interfaceCopy('应用窗口') : interfaceCopy('浏览器窗口')
        }
      >
        {resourceKind === 'browser' ? (
          <BrowserToolbar
            key={denied ? 'denied' : resourceId}
            address={address}
            pageMenuItems={
              !pageClosed && !denied && facts
                ? browserPageMenuItems({
                    address,
                    originalSize,
                    canChangeSize,
                    canReload: !pageControlDisabled && !selectedPage?.dialog,
                    busy: busy || handoffPending,
                    onToggleSize: () => {
                      if (
                        !updateBrowserPreferences({ viewMode: originalSize ? 'fit' : 'original' })
                      )
                        setFrameNotice(interfaceCopy('浏览器设置未保存，请检查本地存储。'));
                    },
                    onReload: () => void navigateBrowser('reload'),
                    onReconnect: () => {
                      reconnectAttempts.current = 0;
                      setReconnectTick((tick) => tick + 1);
                    },
                    onStop: () => void handleStop(),
                    onNotice: setFrameNotice
                  })
                : undefined
            }
            onNavigate={(url) => void navigateBrowser({ url })}
            onBack={() => void navigateBrowser('back')}
            onForward={() => void navigateBrowser('forward')}
            onReload={() => void navigateBrowser('reload')}
            canGoBack={history.canGoBack}
            canGoForward={history.canGoForward}
            disabled={busy || pageClosed || denied || restoring || Boolean(selectedPage?.dialog)}
            readOnly={!controllerToken || handoffPending}
          >
            {!pageClosed && !denied && facts ? (
              <BrowserPageSwitcher
                tabs={pageTabs}
                disabled={pageControlDisabled}
                onAction={handleSubmit}
              />
            ) : null}
          </BrowserToolbar>
        ) : (
          <div
            className={facts?.desktop ? 'ix-surface-chrome ix-desktop-chrome' : 'ix-surface-chrome'}
          >
            {resourceControls}
          </div>
        )}

        {browserWorkspace && !pageClosed && !denied && selectedPage?.dialog && (
          <BrowserNativeDialog
            key={selectedPage.dialog.target.observationId}
            tab={selectedPage}
            disabled={pageControlDisabled}
            onAction={handleSubmit}
          />
        )}
        {!nativeDesktop &&
        browserWorkspace &&
        frame &&
        !pageClosed &&
        !denied &&
        (!frameFresh || handoffPending) ? (
          <StatusNotice as="div" tone="info" className="ix-workspace-status" role="status">
            {handoffPending ? statusText : interfaceCopy(pageMessage)}
            {recoverAction}
          </StatusNotice>
        ) : null}
        {!browserWorkspace &&
          ((!humanMode && !facts?.desktop) ||
            handoffPending ||
            (!idleDesktop && (!frameFresh || laneStatus !== 'watching')) ||
            stopped ||
            error) && (
            <StatusNotice as="div" tone="error" className="ix-workspace-status" role="status">
              {stopped || !facts?.desktop || facts.controlMode === 'human' ? (
                <span>{stopped ? interfaceCopy('已停止') : statusText}</span>
              ) : null}
              {frame && !frameFresh && !stopped ? (
                <span>{interfaceCopy('正在恢复画面，暂不可操作')}</span>
              ) : null}
              {!stopped &&
              (error || !frameFresh || laneStatus === 'closed' || laneStatus === 'unavailable') ? (
                <ControlButton
                  variant="text"
                  size="small"
                  onClick={() => {
                    reconnectAttempts.current = 0;
                    setReconnectTick((tick) => tick + 1);
                  }}
                >
                  {interfaceCopy('重新连接')}
                </ControlButton>
              ) : null}
              {onReopen &&
                /^https?:\/\//i.test(address) &&
                (stopped || error || laneStatus === 'unavailable') && (
                  <ControlButton
                    disabled={busy}
                    onClick={() => {
                      setBusy(true);
                      void onReopen(address)
                        .catch((cause) =>
                          setError(cause instanceof Error ? cause.message : String(cause))
                        )
                        .finally(() => setBusy(false));
                    }}
                  >
                    {interfaceCopy('重新打开网页')}
                  </ControlButton>
                )}
            </StatusNotice>
          )}
        {nativeDesktop && native.ready && native.overlay
          ? createPortal(controlCard, native.overlay)
          : controlCard}
        <div
          ref={surfaceCanvas}
          className="ix-surface-canvas"
          data-original-size={originalSize || undefined}
          tabIndex={originalSize ? 0 : undefined}
          role={originalSize ? 'region' : undefined}
          style={
            originalSize && frame
              ? ({
                  '--ix-view-width': frame.logicalWidth + 'px',
                  '--ix-view-height': frame.logicalHeight + 'px'
                } as CSSProperties)
              : undefined
          }
          aria-label={interfaceCopy('画面')}
        >
          {nativeDesktop
            ? native.overlay && createPortal(pointerOverlay, native.overlay)
            : pointerOverlay}
          {nativeDesktop ? (
            !native.ready && (
              <div className="ix-surface-placeholder">
                {native.error ? (
                  <LoadFailure
                    title={interfaceCopy('无法显示网页')}
                    description={native.error}
                    onRetry={() => setReconnectTick((tick) => tick + 1)}
                  />
                ) : (
                  <span role="status">{interfaceCopy(pageMessage)}</span>
                )}
                {recoverAction}
              </div>
            )
          ) : frame && !stopped && !(browserWorkspace && (inactive || denied)) ? (
            <>
              {browserWorkspace && frameFresh && (
                <canvas
                  key={resourceId + ':' + frame.revision + ':' + frame.transformRevision}
                  ref={motionCanvas}
                  className="browser-motion-canvas"
                  aria-hidden="true"
                  style={
                    {
                      '--ix-frame-ratio': frame.logicalWidth / frame.logicalHeight
                    } as CSSProperties
                  }
                />
              )}
              <img
                decoding={frame.mimeType === 'image/jpeg' ? 'sync' : 'auto'}
                className="sess-ix-frame-img"
                style={
                  browserWorkspace && frame.logicalWidth > 0 && frame.logicalHeight > 0
                    ? ({
                        '--ix-frame-ratio': frame.logicalWidth / frame.logicalHeight
                      } as CSSProperties)
                    : undefined
                }
                src={interactionFrameUrl(resourceId, frame.dataRef)}
                onLoad={(event) => {
                  const canvas = motionCanvas.current;
                  const image = event.currentTarget;
                  let presented = false;
                  if (canvas && frame.mimeType === 'image/jpeg' && image.naturalWidth) {
                    // Keep the decoded page visible independently of the next
                    // image download. A fast src change cannot skip this paint.
                    if (canvas.width !== image.naturalWidth) canvas.width = image.naturalWidth;
                    if (canvas.height !== image.naturalHeight) canvas.height = image.naturalHeight;
                    const ctx = canvas.getContext('2d', { alpha: false });
                    if (ctx) {
                      ctx.drawImage(image, 0, 0);
                      canvas.dataset.painted = 'true';
                      presented = true;
                    }
                  } else if (canvas) delete canvas.dataset.painted;
                  paintedFrame.current = frame;
                  finishMotionFrame(true, presented);
                }}
                onError={() => finishMotionFrame(false)}
                alt={resourceKind === 'computer' ? '应用实时画面' : '网页实时画面'}
                draggable={false}
                {...(browserWorkspace
                  ? frameDrag.handlers
                  : {
                      onPointerDown: (event: ReactPointerEvent<HTMLImageElement>) => {
                        if (
                          !facts?.desktop ||
                          event.button !== 0 ||
                          !event.isPrimary ||
                          !humanMode ||
                          !frameFresh ||
                          handoffPending ||
                          transferring.current ||
                          !paintedFrame.current
                        )
                          return;
                        frameDrag.suppressClick.current = false;
                        desktopPress.current = {
                          epoch: inputEpoch.current,
                          pointer: event.pointerId,
                          x: event.clientX,
                          y: event.clientY,
                          rect: event.currentTarget.getBoundingClientRect(),
                          frame: paintedFrame.current
                        };
                        event.currentTarget.setPointerCapture?.(event.pointerId);
                      },
                      onPointerCancel: () => {
                        desktopPress.current = null;
                      },
                      onPointerUp: (event: ReactPointerEvent<HTMLImageElement>) => {
                        const press = desktopPress.current;
                        if (!press || press.pointer !== event.pointerId) return;
                        desktopPress.current = null;
                        if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < 3)
                          return;
                        frameDrag.suppressClick.current = true;
                        const rect = event.currentTarget.getBoundingClientRect();
                        if (
                          press.epoch !== inputEpoch.current ||
                          press.frame.transformRevision !==
                            paintedFrame.current?.transformRevision ||
                          rect.width !== press.rect.width ||
                          rect.height !== press.rect.height ||
                          rect.left !== press.rect.left ||
                          rect.top !== press.rect.top ||
                          event.clientX < rect.left ||
                          event.clientX >= rect.right ||
                          event.clientY < rect.top ||
                          event.clientY >= rect.bottom
                        )
                          return;
                        void submitFrameGesture(press.frame, {
                          kind: 'drag',
                          from: framePoint(rect, press.frame, press.x, press.y),
                          to: framePoint(rect, press.frame, event.clientX, event.clientY)
                        });
                      }
                    })}
                data-interactive={
                  ((browserWorkspace || facts?.desktop) && humanMode && frameFresh) || undefined
                }
                tabIndex={active && controllerToken && frameFresh && !handoffPending ? 0 : -1}
                onFocus={() => {
                  if (controllerToken && frameFresh)
                    keyboardInput.current?.focus({ preventScroll: true });
                }}
                onClick={(event) => {
                  if ((browserWorkspace || facts?.desktop) && frameDrag.suppressClick.current) {
                    frameDrag.suppressClick.current = false;
                    return;
                  }
                  if (
                    !active ||
                    !frameFresh ||
                    handoffPending ||
                    transferring.current ||
                    selectedPage?.dialog
                  )
                    return;
                  void handleFrameClick(event);
                  if (controllerToken) keyboardInput.current?.focus({ preventScroll: true });
                }}
              />
              <KeyboardCapture
                ref={keyboardInput}
                className="ix-surface-keyboard"
                aria-label={interfaceCopy('页面键盘输入')}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                tabIndex={-1}
                onCompositionStart={() => {
                  composing.current = true;
                }}
                onCompositionEnd={(event) => {
                  composing.current = false;
                  const value = event.currentTarget.value;
                  if (value) sendFocusedInput({ text: value });
                  event.currentTarget.value = '';
                }}
                onChange={(event) => {
                  if (composing.current) return;
                  const value = event.currentTarget.value;
                  if (value) sendFocusedInput({ text: value });
                  event.currentTarget.value = '';
                }}
                onKeyDown={(event) => {
                  if (
                    !active ||
                    !controllerToken ||
                    handoffPending ||
                    (resourceKind === 'browser' && isHostShortcut(event))
                  )
                    return;
                  if (
                    event.nativeEvent.isComposing ||
                    composing.current ||
                    ['Meta', 'Control', 'Alt', 'Shift', 'Process', 'Dead', 'Unidentified'].includes(
                      event.key
                    )
                  )
                    return;
                  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'v') return;
                  // Native numeric controls (e.g. Calculator) distinguish a
                  // keystroke from pasting a number. IME composition stays on
                  // the text-input path above.
                  if (
                    resourceKind === 'computer' &&
                    /^[0-9]$/.test(event.key) &&
                    !event.metaKey &&
                    !event.ctrlKey &&
                    !event.altKey &&
                    !event.shiftKey
                  ) {
                    event.preventDefault();
                    event.stopPropagation();
                    sendFocusedInput({ keys: [event.key] });
                    return;
                  }
                  if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey)
                    return;
                  if (/^[A-Za-z0-9]+$/.test(event.key)) {
                    event.preventDefault();
                    event.stopPropagation();
                    sendFocusedInput({
                      keys: [
                        [
                          event.metaKey ? 'Meta' : null,
                          event.ctrlKey ? 'Control' : null,
                          event.altKey ? 'Alt' : null,
                          event.shiftKey ? 'Shift' : null,
                          event.key
                        ]
                          .filter(Boolean)
                          .join('+')
                      ]
                    });
                  }
                }}
              />
            </>
          ) : (
            <div className="ix-surface-placeholder" role="status">
              {browserWorkspace ? (
                <>
                  <span>{interfaceCopy(pageMessage)}</span>
                  {active && restoreFailed && (
                    <LoadFailure
                      title={interfaceCopy('未能重新打开网页')}
                      description={localReopen?.error}
                      onRetry={canReopenPage ? retryReopenPage : undefined}
                      retryLabel={interfaceCopy('重试打开')}
                      isFetching={busy}
                    />
                  )}
                  {recoverAction}
                </>
              ) : stopped ? (
                interfaceCopy('已停止')
              ) : error ? (
                interfaceCopy('暂时无法显示画面')
              ) : desktopMode === 'ready' ? (
                interfaceCopy(
                  '接管持续到本次任务完成或你主动打断。等待时切换到其他应用或锁屏会取消授权。'
                )
              ) : idleDesktop ? (
                interfaceCopy('智能体开始操作后，这里会显示实时画面。')
              ) : laneStatus === 'closed' ? (
                interfaceCopy('正在恢复连接…')
              ) : (
                interfaceCopy('正在打开…')
              )}
            </div>
          )}
        </div>
        {nativeDesktop && native.ready && native.overlay
          ? createPortal(surfaceNotices, native.overlay)
          : surfaceNotices}
      </section>
    );

  return (
    <section
      className="sess-interaction-view"
      style={layout === 'panel' ? { maxWidth: overlayWidth(overlaySize) } : undefined}
      tabIndex={0}
      aria-label={interfaceCopy('交互控制')}
      onKeyDown={(event) => {
        if (
          layout === 'panel' &&
          event.key === 'Escape' &&
          !busy &&
          !event.altKey &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.shiftKey
        )
          void handleStop();
      }}
    >
      <header className="sess-ix-head">
        <StatusNotice as="p" tone="info" className="sess-ix-status" role="status">
          {statusText}
        </StatusNotice>
        <span className="sess-ix-lane">{laneStatusText(laneStatus)}</span>
      </header>
      {facts && layout === 'panel' ? (
        <InteractionSteps
          facts={{
            mode: facts.controlMode,
            waitingOn: facts.waitingOn,
            nodeConfirmed: !handoffPending,
            handbackConfirmed:
              !pageClosed &&
              handback?.resourceId === facts.resourceId &&
              handback.fence === facts.fence,
            inFlightCount: takeover ? takeover.inFlightUnknown.length : 0
          }}
        />
      ) : null}
      <div className="sess-ix-frame" aria-label={interfaceCopy('画面')}>
        {frame ? (
          <>
            <img
              className="sess-ix-frame-img"
              src={interactionFrameUrl(resourceId, frame.dataRef)}
              alt={`交互画面第 ${frame.frameId} 帧`}
              tabIndex={controllerToken ? 0 : -1}
              onClick={(event) => {
                event.currentTarget.focus();
                handleFrameClick(event);
              }}
              onCompositionEnd={(event) => {
                if (event.data) sendFocusedInput({ text: event.data });
              }}
              onKeyDown={(event) => {
                if (!controllerToken || event.nativeEvent.isComposing || event.repeat) return;
                if (resourceKind !== 'computer' && isHostShortcut(event)) return;
                if (['Meta', 'Control', 'Alt', 'Shift'].includes(event.key)) return;
                event.preventDefault();
                event.stopPropagation();
                if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey)
                  sendFocusedInput({ text: event.key });
                else if (/^[A-Za-z0-9]+$/.test(event.key))
                  sendFocusedInput({
                    keys: [
                      [
                        event.metaKey ? 'Meta' : null,
                        event.ctrlKey ? 'Control' : null,
                        event.altKey ? 'Alt' : null,
                        event.shiftKey ? 'Shift' : null,
                        event.key
                      ]
                        .filter(Boolean)
                        .join('+')
                    ]
                  });
              }}
            />
            <Disclosure className="sess-ix-diagnostics">
              <Disclosure.Summary>{interfaceCopy('连接详情')}</Disclosure.Summary>
              <dl>
                <dt>{interfaceCopy('最新帧')}</dt>
                <dd>
                  #{frame.frameId}（rev {frame.revision}，{frame.byteSize} B，{frame.mimeType}）
                </dd>
                <dt>{interfaceCopy('帧引用')}</dt>
                <dd>{frame.dataRef}</dd>
                <dt>{interfaceCopy('丢帧标记')}</dt>
                <dd>
                  {frame.missed
                    ? interfaceCopy('{{v0}} 帧', { v0: frame.missed })
                    : interfaceCopy('无')}
                </dd>
                <dt>{interfaceCopy('累计接收')}</dt>
                <dd>
                  {frameCount}
                  {interfaceCopy(' 帧')}
                </dd>
              </dl>
            </Disclosure>
          </>
        ) : (
          <StatusNotice as="p" tone="loading" className="sess-ix-empty">
            {interfaceCopy('正在等待画面。如果资源已停止，可从工作区打开其他页面或桌面。')}
          </StatusNotice>
        )}
      </div>
      <Disclosure className="sess-ix-tools" open={layout === 'panel'}>
        <Disclosure.Summary>{interfaceCopy('目标操作与标注')}</Disclosure.Summary>
        <InteractionTargetPicker
          dom={observation?.dom ?? null}
          controllerToken={controllerToken ?? ''}
          onSubmit={(action) => void handleSubmit(action)}
          onAnnotate={onAnnotate ? handleAnnotate : undefined}
          annotating={annotating}
          lastOutcome={lastOutcome ?? undefined}
          imageMode={imageAnnotateMode}
          onImageModeChange={
            onAnnotate
              ? (active) => {
                  setImageAnnotateMode(active);
                  setPendingImagePoint(null);
                }
              : undefined
          }
          frameAvailable={frame !== null && frame.logicalWidth > 0 && frame.logicalHeight > 0}
          pendingImagePoint={pendingImagePoint}
          onAnnotateImage={onAnnotate ? handleAnnotateImage : undefined}
        />
      </Disclosure>
      <section className="sess-ix-deliveries" aria-label={interfaceCopy('已交付文件')}>
        <p className="sess-ix-status">{interfaceCopy('已交付文件')}</p>
        {deliveries === null ? (
          <ContentState busy title={interfaceCopy('正在读取交付记录…')} className="sess-ix-empty" />
        ) : deliveries.length === 0 ? (
          <StatusNotice as="p" tone="neutral" className="sess-ix-empty">
            {interfaceCopy('暂无交付文件。')}
          </StatusNotice>
        ) : (
          <ul className="ix-resource-list">
            {deliveries.map((row) => (
              <li key={`${row.deliveryId}:${row.attachmentRef}`}>
                <span>
                  {row.displayName} · {formatBytes(row.byteSize)}
                  <span className="ix-resource-time">
                    {new Date(row.createdAt).toLocaleTimeString(interfaceLocale())}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
      <footer className="sess-ix-actions">
        {humanMode || retryWorkflowFence !== undefined ? (
          <ControlButton
            variant="text"
            size="small"
            disabled={busy}
            onClick={() => void handleResume()}
          >
            {interfaceCopy(retryWorkflowFence === undefined ? '交还代理' : '重试交还')}
          </ControlButton>
        ) : (
          <ControlButton
            variant="text"
            size="small"
            disabled={busy}
            onClick={() => void handleTakeover()}
          >
            {interfaceCopy('人工接管')}
          </ControlButton>
        )}
        <ControlButton
          variant="text"
          size="small"
          disabled={busy}
          onClick={() => void handleStop()}
        >
          {interfaceCopy('停止（Esc）')}
        </ControlButton>
        <ControlButton
          variant="text"
          size="small"
          disabled={busy}
          onClick={() => void refreshObservation()}
        >
          {interfaceCopy('重新观察')}
        </ControlButton>
        <ControlButton
          variant="outlined"
          size="small"
          disabled={laneStatus === 'connecting'}
          onClick={() => setReconnectTick((tick) => tick + 1)}
        >
          {interfaceCopy('重新连接画面')}
        </ControlButton>
      </footer>
      {laneNotice ? (
        <StatusNotice as="p" tone="info" className="sess-ix-notice">
          {laneNotice}
        </StatusNotice>
      ) : null}
      {error ? (
        <StatusNotice as="p" tone="error" className="sess-ix-error" role="alert">
          {error}
        </StatusNotice>
      ) : null}
    </section>
  );
}

function laneStatusText(status: LaneStatus): string {
  switch (status) {
    case 'watching':
      return '画面已连接';
    case 'connecting':
      return '画面连接中…';
    case 'closed':
      return '画面已断开';
    case 'unavailable':
      return '无画面传输';
    default:
      return '画面未连接';
  }
}
