import type {
  BrowserPageAction,
  HumanDragAction,
  HumanWheelAction,
  BrowserPageTab,
  BrowserViewport,
  SemanticAction
} from '@keeco/contracts/interaction';
import { apiBaseUrl, apiCommand, apiGet, apiQuery, apiRequest } from './client';
import { getActiveTenantScope } from './tenantScope';
import { withRequestDeadline } from './requestDeadline';
import { interfaceCopy } from '../interfaceCopy';

/**
 * Browser-use/Computer-use 交互通道客户端 API（WP06）。
 *
 * 客户端在这里维护一份线上一致的对象词汇（浏览器代码不 import 后端
 * workspace）；服务端契约见 packages/interaction-contracts 与
 * apps/api/src/interaction-routes.ts / interaction-ws.ts。控制面走既有
 * HTTP 会话；实时画面/确认/输入走 keeco.interaction-view.v1 子协议的
 * WSS 三 lane（view/ack + control），观看票由 POST /view 协商发放。
 */

export type InteractionClientKind = 'web' | 'desktop' | 'mobile' | 'cli';

/** 客户端呈现能力：只描述“能显示什么、能指哪”，不参与授权计算。 */
export interface InteractionClientPresentation {
  pointer: boolean;
  keyboard: boolean;
  touch: boolean;
  viewport: { width: number; height: number };
  rendersImages: boolean;
  locale?: string;
}

export type InteractionWaitingOn = 'human_input' | 'agent_step' | 'nothing';

/** GET /state —— 全量事实（resync 检测所需 fence/cursor/revision）。 */
export interface InteractionStateFacts {
  desktop?: true;
  desktopMode?: 'background' | 'ready' | 'realtime' | 'interrupted' | 'blocked';
  agentHasControl?: boolean;
  status?: string;
  hostRestarted?: boolean;
  browserPage?: {
    url?: string;
    replacesResourceId?: string;
    recovery?: 'available' | 'opening' | 'failed';
  };
  resourceId: string;
  controlMode: 'agent' | 'human';
  controller: { subjectId: string; since: string } | null;
  waitingOn: InteractionWaitingOn;
  fence: number;
  revision: number;
  eventCursor: string;
  lastFrameAt: string | null;
}

export interface InteractionEventPage {
  events: Array<{
    eventId: string;
    type: string;
    at: string;
    payload: Record<string, unknown>;
  }>;
  nextCursor: string | null;
}

/** POST /view 的协商结果：transport + 短时观看票。 */
export interface InteractionViewSession {
  transport: string;
  ticketRef: string;
  expiresAt: string;
  presentationFeatures: string[];
}

export interface InteractionTakeoverResult {
  controlMode: 'human';
  nodeConfirmed: boolean;
  inFlightUnknown: string[];
}

export interface InteractionResumeResult {
  continuation?: { sessionId: string; installationId: string; controlVersion: number };
  controlMode: 'agent';
  fence: number;
  observationId: string;
  /** §12.2 continuation: re-granted interrupted agent lease id, or null. */
  regrantedLeaseId: string | null;
}

export interface InteractionStopResult {
  stopped: boolean;
  stopConfirmed: boolean;
  leftovers: string[];
}

/** 观察到的 DOM 目标（TargetPicker 的输入）。 */
export interface InteractionObservedNode {
  ref: string;
  role: string;
  name: string;
}

export interface InteractionObservedDom {
  observationId: string;
  revision: number;
  nodes: InteractionObservedNode[];
}

/** GET /resources 的属主发现面行（§8.3）。 */
export interface InteractionResourceSummary {
  desktop?: true;
  replacesResourceId?: string;
  /** Last visited address for a user-opened browser; never an access credential. */
  url?: string;
  /** Display metadata supplied by the launcher; never an authorization identity. */
  title?: string;
  resourceId: string;
  kind: 'browser' | 'computer';
  status: string;
  fence: number;
  createdAt: string;
  updatedAt: string;
}

/** GET /observe 的观察（客户端词汇：dom 节点 + 图像部分在场标记）。 */
export interface InteractionObservation {
  targetRef?: string;
  observationId: string;
  revision: number;
  dom: InteractionObservedDom | null;
  hasImage: boolean;
}

/** 语义动作（与模型同一联合的客户端子集——activate/set_text/pointer）。 */
export type InteractionSemanticAction =
  | BrowserPageAction
  | HumanDragAction
  | HumanWheelAction
  | Extract<SemanticAction, { kind: 'drag' }>
  | {
      kind: 'scroll';
      target: { observationId: string; targetRef: string; revision: number };
      axis: 'x' | 'y';
      delta: number;
      at?: { frameRef: string; transformRevision: number; x: number; y: number };
    }
  | {
      kind: 'key';
      target: { observationId: string; targetRef: string; revision: number };
      keys: string[];
    }
  | { kind: 'activate'; target: { observationId: string; targetRef: string; revision: number } }
  | {
      kind: 'set_text';
      target: { observationId: string; targetRef: string; revision: number };
      text: string;
      mode?: 'replace' | 'append';
    }
  | {
      kind: 'pointer';
      target: { observationId: string; targetRef: string; revision: number };
      frameRef: string;
      transformRevision: number;
      x: number;
      y: number;
      action: 'click' | 'double_click' | 'right_click';
    };

/** POST /action 的域答案：收据与拒绝都是 200，客户端按字段区分。 */
export type InteractionActionOutcome =
  | {
      receipt: {
        execution: string;
        effect?: string;
        verification?: string;
        errorCode?: string;
        errorDetail?: string;
      };
    }
  | { refused: { at: 'control_boundary' | 'executor'; code: string; message: string } };

const interactionPath = (resourceId: string, suffix: string): string =>
  `/api/v1/interactions/${encodeURIComponent(resourceId)}${suffix}`;

/** 帧像素地址（§12.1）：lane 只带 dataRef，字节经此属主端点取。 */
export function interactionFrameUrl(resourceId: string, attachmentId: string): string {
  return `${apiBaseUrl()}${interactionPath(resourceId, `/frames/${encodeURIComponent(attachmentId)}`)}`;
}

/** 把服务端 Observation 压缩成客户端词汇（dom 节点 + 图像在场）。 */
function toClientObservation(raw: unknown): InteractionObservation {
  const source = (raw ?? {}) as {
    observationId?: unknown;
    targetRef?: unknown;
    revision?: unknown;
    parts?: Array<Record<string, unknown>>;
  };
  const parts = Array.isArray(source.parts) ? source.parts : [];
  // The picker uses a shared presentation shape for DOM and native AX;
  // preserve the provider's real target refs and observation identity.
  const domPart = parts.find((part) => part['mode'] === 'dom' || part['mode'] === 'ax');
  const native = domPart?.['mode'] === 'ax';
  const nodes = Array.isArray(domPart?.['nodes'])
    ? (domPart!['nodes'] as Array<Record<string, unknown>>)
        .filter(
          (node) =>
            typeof node['ref'] === 'string' &&
            typeof node[native ? 'axRole' : 'role'] === 'string' &&
            (!native ||
              (Array.isArray(node['supportedActions']) && node['supportedActions'].length > 0))
        )
        .map((node) => ({
          ref: String(node['ref']),
          role: String(node[native ? 'axRole' : 'role']),
          name: String(node[native ? 'label' : 'name'] ?? node['valuePreview'] ?? '')
        }))
    : [];
  return {
    observationId: String(source.observationId ?? ''),
    targetRef: String(source.targetRef ?? ''),
    revision: Number(source.revision ?? 0),
    dom:
      domPart && nodes.length > 0
        ? {
            observationId: String(source.observationId ?? ''),
            revision: Number(source.revision ?? 0),
            nodes
          }
        : null,
    hasImage: parts.some((part) => part['mode'] === 'image')
  };
}

export const interactionsApi = {
  browserActivity: (signal?: AbortSignal) =>
    apiGet<{ resources: import('@keeco/contracts/interaction').BrowserBackgroundActivity[] }>(
      '/api/v1/interactions/browser-activity',
      { signal }
    ),
  resizeViewport: (resourceId: string, viewport: BrowserViewport, controllerToken: string) =>
    apiCommand<{ resized: boolean }>(interactionPath(resourceId, '/viewport'), {
      viewport,
      controllerToken
    }),
  nativePresentation: (resourceId: string, controllerToken?: string) =>
    apiCommand<{ grant: import('@keeco/contracts').NativeBrowserGrant | null }>(
      interactionPath(resourceId, '/native-view'),
      { controllerToken }
    ),
  pageInfo: (resourceId: string, signal?: AbortSignal) =>
    apiGet<{
      url: string;
      title: string;
      canGoBack?: boolean;
      canGoForward?: boolean;
      tabs?: BrowserPageTab[];
    }>(interactionPath(resourceId, '/navigation'), { signal }),
  launch: (
    input: (
      | {
          kind: 'browser';
          url: string;
          replacesResourceId?: string | undefined;
          restartOnly?: true;
        }
      | { kind: 'computer'; desktop: true }
      | { kind: 'computer'; appRef: string }
    ) & {
      sessionId?: string;
    }
  ) => apiCommand<InteractionResourceSummary>('/api/v1/interactions/resources', input),
  associateSession: (resourceId: string, sessionId: string) =>
    apiCommand<{ associated: boolean }>(interactionPath(resourceId, '/session'), { sessionId }),
  applications: () =>
    apiQuery<{ apps: Array<{ appRef: string; name: string }> }>(
      '/api/v1/interactions/computer-use/apps'
    ),
  navigateHistory: (
    resourceId: string,
    command: 'back' | 'forward' | 'reload',
    controllerToken: string
  ) =>
    apiCommand<{ navigated: boolean }>(interactionPath(resourceId, '/navigation'), {
      command,
      controllerToken
    }),
  navigate: (resourceId: string, url: string, controllerToken: string) =>
    apiCommand<{ navigated: boolean }>(interactionPath(resourceId, '/navigation'), {
      url,
      controllerToken
    }),

  /** 版本门：主版本不兼容时服务端答 400 unsupported_major。 */
  hello: (
    resourceId: string,
    body: {
      protocolVersion: { major: number; minor: number };
      clientKind: InteractionClientKind;
      presentation: InteractionClientPresentation;
      wants?: string[];
    }
  ) =>
    apiCommand<unknown>(interactionPath(resourceId, '/hello'), {
      kind: 'request',
      role: 'client',
      ...body,
      issuedAt: new Date().toISOString()
    }),

  state: (resourceId: string, signal?: AbortSignal) =>
    apiQuery<InteractionStateFacts>(
      interactionPath(resourceId, '/state'),
      signal ? { signal } : undefined
    ),

  /**
   * 属主发现面（A11：服务端只返回本账号的存活资源行）。带 sessionId 时为
   * 显式会话面——仅该会话 run 打开的资源（服务端 browser.open 时记录）。
   */
  listResources: (kind?: 'browser' | 'computer', sessionId?: string, signal?: AbortSignal) =>
    apiQuery<{ resources: InteractionResourceSummary[] }>('/api/v1/interactions/resources', {
      ...(signal ? { signal } : {}),
      query: {
        ...(kind === undefined ? {} : { kind }),
        ...(sessionId === undefined ? {} : { sessionId })
      }
    }),

  /** 实时观察（§12.3 目标标注）：只读，human 控制期间仍可用（A07 双眼）。 */
  observe: async (resourceId: string, modes: readonly ('dom' | 'image')[] = ['dom']) => {
    const raw = await apiQuery<unknown>(interactionPath(resourceId, '/observe'), {
      query: { modes: modes.join(',') }
    });
    return toClientObservation(raw);
  },

  events: (
    resourceId: string,
    options?: { cursor?: string; limit?: number; signal?: AbortSignal; kind?: 'business' }
  ) =>
    apiQuery<InteractionEventPage>(interactionPath(resourceId, '/events'), {
      ...(options?.signal ? { signal: options.signal } : {}),
      query: {
        ...(options?.kind ? { kind: options.kind } : {}),
        ...(options?.cursor === undefined ? {} : { cursor: options.cursor }),
        ...(options?.limit === undefined ? {} : { limit: String(options.limit) })
      }
    }),

  /** 观看协商：服务端按事实（传输可用性/授权）决定 transport 并发票。 */
  view: (
    resourceId: string,
    body: {
      clientKind: InteractionClientKind;
      presentation: InteractionClientPresentation;
      wants?: string[];
    }
  ) =>
    withRequestDeadline(undefined, 15000, (signal) =>
      apiCommand<InteractionViewSession>(interactionPath(resourceId, '/view'), body, { signal })
    ),

  takeover: (resourceId: string) =>
    withRequestDeadline(undefined, 15000, (signal) =>
      apiCommand<InteractionTakeoverResult>(interactionPath(resourceId, '/takeover'), undefined, {
        signal
      })
    ),

  controllerToken: (resourceId: string) =>
    withRequestDeadline(undefined, 15000, (signal) =>
      apiCommand<{ controllerToken: string }>(
        interactionPath(resourceId, '/controller-token'),
        undefined,
        { signal }
      )
    ),

  resume: (
    resourceId: string,
    workflow = false,
    expectedFence?: number,
    desktopMode?: 'background' | 'realtime'
  ) =>
    withRequestDeadline(undefined, 15000, (signal) =>
      apiCommand<InteractionResumeResult>(
        interactionPath(resourceId, '/resume'),
        expectedFence === undefined && desktopMode === undefined
          ? undefined
          : { expectedFence, desktopMode },
        workflow ? { query: { workflow: true }, signal } : { signal }
      )
    ),

  stop: (resourceId: string, reason: string) =>
    apiCommand<InteractionStopResult>(interactionPath(resourceId, '/stop'), { reason }),

  action: (
    resourceId: string,
    body: { action: InteractionSemanticAction; controllerToken: string; intent?: string }
  ) =>
    apiCommand<InteractionActionOutcome>(interactionPath(resourceId, '/action'), {
      ...body,
      action:
        body.action.kind === 'set_text'
          ? { ...body.action, mode: body.action.mode ?? 'replace' }
          : body.action
    }),

  /**
   * 目标标注（§12.3）：记录绑定观察 revision 的元素标记。服务端先证新鲜
   * （页面变化 → 409 observation_stale 带当前 revision），再落属主记录；
   * 标注进模型的路径是 Session steer（content.annotations），不经旁路。
   */
  annotateTargets: (resourceId: string, annotations: InteractionTargetMark[]) =>
    apiCommand<{ recorded: number }>(interactionPath(resourceId, '/annotations'), {
      annotations: annotations.map((mark) => ({
        targetRef: mark.targetRef,
        observationId: mark.observationId,
        revision: mark.revision,
        note: mark.note,
        ...(mark.transformRevision === undefined
          ? {}
          : { transformRevision: mark.transformRevision })
      }))
    }),

  /** 已记录标注的属主回显（审计面，最新在前）。 */
  listAnnotations: (resourceId: string) =>
    apiQuery<{ annotations: InteractionAnnotationRecord[] }>(
      interactionPath(resourceId, '/annotations')
    ),

  /** 该资源已交付文件（文件接收索引，最新在前）。 */
  listDeliveries: (resourceId: string) =>
    apiQuery<{ deliveries: InteractionDeliveryRow[] }>(interactionPath(resourceId, '/deliveries')),

  /** 按调用 id 收取一次交付的文件事实（未知/跨账号同 404）。 */
  receiveFiles: (deliveryId: string) =>
    apiQuery<{ files: Array<{ attachmentRef: string; displayName: string; byteSize: number }> }>(
      `/api/v1/interactions/deliveries/${encodeURIComponent(deliveryId)}`
    )
};

/** POST /annotations 的标记（观察绑定 + 可选变换纪元）。 */
export interface InteractionTargetMark {
  targetRef: string;
  observationId: string;
  revision: number;
  note: string;
  transformRevision?: number;
}

/**
 * 像素坐标目标的 targetRef 约定（④-4，§12.3）：`image:x=<int>,y=<int>`，
 * 目标逻辑像素——与 pointer/drag 坐标同单位（§8.4 固定单位，不混归一化/
 * 物理像素）。dom ref 指向注册表节点；image ref 指向观察帧里的一个位置，
 * 其坐标事实由随行 revision（页面纪元）+ transformRevision（几何纪元）
 * 共同界定，任一失效即要求重选（A26/L509 拓扑变化失效语义）。
 */
export function imageTargetRef(x: number, y: number): string {
  return `image:x=${Math.round(x)},y=${Math.round(y)}`;
}

/** GET /annotations 的记录行。 */
export interface InteractionAnnotationRecord {
  annotationId: string;
  resourceId: string;
  targetRef: string;
  observationId: string;
  revision: number;
  transformRevision: number | null;
  note: string;
  createdAt: string;
}

/** GET /deliveries 的交付行（字节在会话/附件面，此处是索引）。 */
export interface InteractionDeliveryRow {
  deliveryId: string;
  resourceId: string;
  attachmentRef: string;
  displayName: string;
  byteSize: number;
  createdAt: string;
}

/** WSS 线消息（transport.ts VIEW_WIRE_VERSION=1 的客户端词汇）。 */
export const INTERACTION_VIEW_PROTOCOL = 'keeco.interaction-view.v1';

export interface InteractionFrameMessage {
  frameId: number;
  revision: number;
  dataRef: string;
  mimeType: string;
  byteSize: number;
  /** 画面帧引用与坐标变换纪元（pointer 动作需要引用它们）。 */
  frameRef: string;
  transformRevision: number;
  /** 坐标换算用：捕获像素尺寸与逻辑（设备）尺寸（§12.1 transform）。 */
  capturedWidthPx: number;
  capturedHeightPx: number;
  logicalWidth: number;
  logicalHeight: number;
  missed?: number;
  capturedAt: string;
}

export interface InteractionLaneEvents {
  onWatchResult?: (admitted: boolean, refused?: string) => void;
  onFrame?: (frame: InteractionFrameMessage) => void;
  onControlResult?: (
    requestKey: string,
    settled: boolean,
    execution?: string,
    errorCode?: string
  ) => void;
  /** 服务端主动断开（fence 移动/协议违规/超限）；客户端应重新协商。 */
  onClose?: (code: number, reason: string) => void;
}

/** 观看入场拒绝词表（ViewGateway.AdmissionRefusal）。 */
const watchRefusalLabels: Record<string, string> = {
  ticket_unknown: '观看凭据无效，请重新连接画面。',
  ticket_expired: '观看凭据已过期，请重新连接画面。',
  ticket_fence_stale: '控制权已改变，请重新连接画面。',
  ticket_resource_mismatch: '观看凭据与当前资源不匹配，请重新连接画面。',
  ticket_account_mismatch: '观看凭据与当前账号不匹配，请重新连接画面。'
};

export function interactionWatchRefusalText(refused?: string): string {
  const label = refused ? watchRefusalLabels[refused] : undefined;
  return interfaceCopy(label ?? '画面观看被拒绝，请重新连接画面。');
}

/** 画面通道关闭原因词表（interaction-view/lanes 与 interaction-ws 的固定原因）。 */
const laneCloseReasonLabels: Record<string, string> = {
  'fence moved; renegotiate the view ticket': '控制权已改变，请重新连接画面。',
  '控制权已改变，请重新协商画面凭据': '控制权已改变，请重新连接画面。',
  'authorization revoked; renegotiate the view ticket': '资源使用权限已撤销，请重新连接画面。',
  '授权已撤销，请重新协商画面凭据': '资源使用权限已撤销，请重新连接画面。',
  'undecodable lane message': '画面通道收到无法识别的消息，请重新连接画面。',
  无法识别的画面通道消息: '画面通道收到无法识别的消息，请重新连接画面。',
  'interaction view subprotocol required': '画面通道协议不匹配，请重新连接画面。',
  '需要 interaction 画面子协议': '画面通道协议不匹配，请重新连接画面。',
  'message too big': '画面通道消息过大，请重新连接画面。',
  消息过大: '画面通道消息过大，请重新连接画面。'
};

/** 已知原因返回中文说明；未知原因返回 undefined，调用方给出通用中文提示而不透出原文。 */
export function interactionLaneCloseReasonText(reason: string): string | undefined {
  if (!reason) return undefined;
  const label = laneCloseReasonLabels[reason];
  if (label) return interfaceCopy(label);
  if (/[\u4e00-\u9fff]/u.test(reason)) return reason;
  return undefined;
}

/** 通道在入场前被关闭：展示文案已中文化，原始关闭码/原因留给逻辑判定。 */
export class InteractionLaneCloseError extends Error {
  readonly closeCode?: number;
  readonly closeReason?: string;

  constructor(message: string, closeCode?: number, closeReason?: string) {
    super(message);
    this.name = 'InteractionLaneCloseError';
    this.closeCode = closeCode;
    this.closeReason = closeReason;
  }
}

/** 服务端以撤销授权或禁止访问的原因关闭通道（判定不依赖已翻译的展示文案）。 */
export function interactionLaneAccessLost(error: unknown): boolean {
  return (
    error instanceof InteractionLaneCloseError &&
    /revoked|forbidden|unauthorized|撤销|禁止|未授权/i.test(error.closeReason ?? '')
  );
}

/**
 * 实时三 lane 客户端：一条 WSS 连接承载 view/ack 与 control；观看票来自
 * HTTP /view 协商，这里只凭票入场。帧只携带 dataRef 元数据——字节解析
 * 随附件端点接线（WP07），客户端不假定内联像素。
 */
export class InteractionLaneClient {
  private socket?: WebSocket;
  private nextRequestKey = 0;
  private closedByUs = false;
  private cancelOpen?: () => void;

  constructor(
    private readonly resourceId: string,
    private readonly events: InteractionLaneEvents
  ) {}

  /** 建立连接并提交观看；等待 watch_result（失败抛中文错误）。 */
  open(ticketRef: string, cursor?: number | null, frames = true): Promise<void> {
    if (this.socket) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let admitted = false;
      let socket: WebSocket;
      try {
        const url = interactionLaneURL();
        socket = new WebSocket(url, INTERACTION_VIEW_PROTOCOL);
      } catch {
        reject(new Error('无法建立交互画面连接'));
        return;
      }
      this.socket = socket;
      this.closedByUs = false;
      const fail = (message: string | Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.cancelOpen = undefined;
        reject(message instanceof Error ? message : new Error(message));
        if (this.socket === socket) {
          this.socket = undefined;
          socket.close();
        }
      };
      const timer = setTimeout(() => {
        fail('连接交互画面超时，请重新连接');
      }, 15000);
      this.cancelOpen = () => fail('交互画面连接已取消');
      socket.onopen = () => {
        if (this.socket !== socket) return;
        socket.send(
          JSON.stringify({
            wireVersion: 1,
            lane: 'watch',
            resourceId: this.resourceId,
            ticketRef,
            ...(!frames ? { frames: false } : {}),
            ...(cursor === undefined ? {} : { cursor })
          })
        );
      };
      socket.onmessage = (event) => {
        if (this.socket !== socket) return;
        const message = parseLaneMessage(event.data);
        if (!message) return;
        if (message.lane === 'watch_result') {
          this.events.onWatchResult?.(message.admitted, message.refused);
          if (message.admitted && !settled) {
            admitted = true;
            settled = true;
            clearTimeout(timer);
            this.cancelOpen = undefined;
            resolve();
          } else if (!message.admitted) {
            fail(`观看被拒绝：${interactionWatchRefusalText(message.refused)}`);
          }
          return;
        }
        if (!admitted) return;
        if (message.lane === 'view') this.events.onFrame?.(message.frame);
        if (message.lane === 'control_result')
          this.events.onControlResult?.(
            message.requestKey,
            message.settled,
            message.execution,
            message.errorCode
          );
      };
      socket.onerror = () => fail('无法连接交互画面服务，请检查网络后重试');
      socket.onclose = (event) => {
        if (this.socket !== socket) return;
        this.socket = undefined;
        if (!settled) {
          const rawReason = reasonText(event.reason);
          const reason = interactionLaneCloseReasonText(rawReason);
          fail(
            new InteractionLaneCloseError(
              `交互画面连接已关闭${reason ? `：${reason}` : ''}`,
              event.code,
              rawReason
            )
          );
          return;
        }
        if (!this.closedByUs) this.events.onClose?.(event.code, reasonText(event.reason));
      };
    });
  }

  /** 确认到某帧：释放服务端背压额度。 */
  ack(upToFrameId: number): void {
    this.send({ wireVersion: 1, lane: 'ack', resourceId: this.resourceId, upToFrameId });
  }

  /** 提交一条控制输入；返回 requestKey 用于关联结果。 */
  sendControl(controllerToken: string, action: InteractionSemanticAction): string {
    const requestKey = `req-${++this.nextRequestKey}`;
    this.send({
      wireVersion: 1,
      lane: 'control',
      resourceId: this.resourceId,
      controllerToken,
      action,
      requestKey
    });
    return requestKey;
  }

  close(): void {
    this.closedByUs = true;
    this.cancelOpen?.();
    const socket = this.socket;
    this.socket = undefined;
    if (socket) socket.close(1000);
  }

  private send(payload: Record<string, unknown>): void {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify(payload));
  }
}

type LaneMessage =
  | { lane: 'watch_result'; admitted: boolean; refused?: string }
  | { lane: 'view'; frame: InteractionFrameMessage }
  | {
      lane: 'control_result';
      requestKey: string;
      settled: boolean;
      execution?: string;
      errorCode?: string;
    };

function parseLaneMessage(raw: unknown): LaneMessage | null {
  if (typeof raw !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const message = parsed as Record<string, unknown>;
  if (message['wireVersion'] !== 1) return null;
  if (message['lane'] === 'watch_result' && typeof message['admitted'] === 'boolean') {
    const refused = message['refused'];
    return {
      lane: 'watch_result',
      admitted: message['admitted'],
      ...(typeof refused === 'string' ? { refused } : {})
    };
  }
  if (message['lane'] === 'view' && typeof message['dataRef'] === 'string') {
    const transform = message['transform'] as Record<string, unknown> | undefined;
    return {
      lane: 'view',
      frame: {
        frameId: Number(message['frameId']),
        revision: Number(message['revision']),
        dataRef: String(message['dataRef']),
        mimeType: String(message['mimeType']),
        byteSize: Number(message['byteSize']),
        frameRef: typeof message['frameRef'] === 'string' ? String(message['frameRef']) : '',
        transformRevision:
          transform && typeof transform['transformRevision'] === 'number'
            ? transform['transformRevision']
            : Number(message['revision']),
        capturedWidthPx:
          transform && typeof transform['capturedWidthPx'] === 'number'
            ? transform['capturedWidthPx']
            : 0,
        capturedHeightPx:
          transform && typeof transform['capturedHeightPx'] === 'number'
            ? transform['capturedHeightPx']
            : 0,
        logicalWidth:
          transform && typeof transform['logicalWidth'] === 'number'
            ? transform['logicalWidth']
            : 0,
        logicalHeight:
          transform && typeof transform['logicalHeight'] === 'number'
            ? transform['logicalHeight']
            : 0,
        ...(typeof message['missed'] === 'number' ? { missed: message['missed'] } : {}),
        capturedAt: String(message['capturedAt'])
      }
    };
  }
  if (
    message['lane'] === 'control_result' &&
    typeof message['requestKey'] === 'string' &&
    typeof message['settled'] === 'boolean'
  ) {
    return {
      lane: 'control_result',
      requestKey: message['requestKey'],
      settled: message['settled'],
      ...(typeof message['execution'] === 'string' ? { execution: message['execution'] } : {}),
      ...(typeof message['errorCode'] === 'string' ? { errorCode: message['errorCode'] } : {})
    };
  }
  return null;
}

function reasonText(reason: unknown): string {
  return typeof reason === 'string' ? reason : '';
}

function interactionLaneURL(): string {
  const base = apiBaseUrl();
  const url = new URL(`${base}/api/v1/interactions/view`, window.location.href);
  const tenantScope = getActiveTenantScope();
  if (tenantScope) url.searchParams.set('tid', tenantScope);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

/**
 * WP12 步骤 5 运维面（GET /ops/status）：租户操作员视角的交互运行真话。
 * 数据面是服务端聚合（精确 GROUP BY，不是有界样本）；清扫事实为进程内
 * 留账（重启后诚实呈现“本进程尚未清扫”）。入口权限 sandbox.read。
 */
export interface InteractionOpsStatus {
  sweep: {
    sweepEnabled: boolean;
    intervalMs?: number;
    orphanGraceMs?: number;
    providerComposed: boolean;
    lastScanAt: string | null;
    lastScan: {
      expiredLeases: number;
      quiescentPendingSurfaces: number;
      archivedOperations: number;
      unknownOperations: number;
      settledFromJournal: number;
    } | null;
    lastReapAt: string | null;
    lastReap: {
      candidates: number;
      reaped: number;
      quarantined: number;
      skipped: Array<{ resourceId: string; reason: string }>;
    } | null;
    lastFailure: { at: string; message: string } | null;
  };
  capacity: { nodeId: string; maxLive: number; live: number; countedStatuses: string[] };
  resources: {
    counts: Array<{ status: string; count: number }>;
    live: Array<{
      resourceId: string;
      kind: string;
      status: string;
      statusReason: string | null;
      ownerAccountId: string;
      workspaceId: string;
      createdAt: string;
      updatedAt: string;
    }>;
  };
  operations: { counts: Array<{ state: string; count: number }> };
  events: Array<{ name: string; level: string; message: string; time: string }>;
}

export const interactionOpsApi = {
  status: (signal?: AbortSignal) =>
    apiQuery<InteractionOpsStatus>('/api/v1/interactions/ops/status', { signal })
};

/**
 * Computer Use 引导面（GET /computer-use/status，2026-10-17 slice ①）：三层
 * 真话分开呈现——驱动 pin（操作员改 YAML/重装）、组合事实（平面缺失）、
 * macOS TCC 活探测（用户在系统设置里授权，本代码绝不代授权）。未配置也
 * 答 200（configured:false），页面据此引导而不是死路。
 */
export interface ComputerUseStatus {
  setting?: { enabled: boolean; revision: number };
  probedAt?: string | null;
  configured: boolean;
  permissionHost?: { name: string; settingsUrl: string } | null;
  driver: {
    binaryPath: string;
    version: string;
    sha256: string;
    verified: boolean;
    failure: string | null;
  } | null;
  composed: boolean;
  composeBlockers?: string[];
  capabilities: {
    providerId: string;
    providerVersion: string;
    surfaceKinds: string[];
    observationModes: string[];
    actions: string[];
    platform: { os: string; arch: string };
    permissionStates: Array<{ permission: string; state: string }>;
    available: boolean;
    availabilityReason?: string;
  } | null;
  probeError: string | null;
  gates?: {
    driver: 'verified' | 'failed' | 'unconfigured';
    reachability: 'reachable' | 'unreachable' | 'unknown';
    keecoAuthorization: 'granted' | 'denied' | 'revoked' | 'unset' | 'unknown';
    osAuthorization: 'granted' | 'denied' | 'pending' | 'unknown' | 'not_applicable';
  };
}

export const computerUseApi = {
  setEnabled: (enabled: boolean, revision: number) =>
    apiCommand<{ enabled: boolean; revision: number }>(
      '/api/v1/interactions/computer-use/enabled',
      { enabled, revision }
    ),
  status: (signal?: AbortSignal) =>
    apiQuery<ComputerUseStatus>('/api/v1/interactions/computer-use/status', { signal })
};

/**
 * 企业 attach 端点（WP12 步骤 1，A23 企业浏览器 overlay）——成员发现 /
 * 企业管理员注册撤销。成员资格即授权且是活的：退出租户或撤销行都会让
 * 下一次 browser.open 的解析立即失效（无缓存、无纪元）。ref 语法
 * ^[a-z][a-z0-9-]{0,63}$；url 须为 http(s)/ws(s)。删除响应带 sweep 结果
 * （撤销后主动失效清扫，best-effort 如实报告）。
 */
export interface EnterpriseAttachEndpoint {
  id: string;
  ref: string;
  tenantId: string;
  tenantName: string;
  tenantKind: string;
  createdAt: string;
}

export const enterpriseAttachApi = {
  list: () =>
    apiQuery<{ endpoints: EnterpriseAttachEndpoint[]; manageableTenantId: string | null }>(
      '/api/v1/interactions/enterprise-attach-endpoints'
    ),
  register: (body: { ref: string; url: string; expectedTenantId?: string }) =>
    apiCommand<{ endpoint: { id: string; ref: string; tenantId: string; createdAt: string } }>(
      '/api/v1/interactions/enterprise-attach-endpoints',
      body
    ),
  revoke: (id: string) =>
    apiRequest<{
      endpoint: { id: string; ref: string; revokedAt: string };
      sweep: 'done' | 'failed';
    }>(`/api/v1/interactions/enterprise-attach-endpoints/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    })
};

/**
 * 企业设备（WP12 步骤 1，A23 设备 overlay）——成员发现 / 企业管理员注册
 * 撤销。与 attach ref 的语义差异是刻意的：同一 node 被两个企业注册是双重
 * 授权（并集），发现面两行都列出；没有歧义要拒绝——资格是对 node 身份的
 * 能力授予，不是模型引用的别名解析。nodeId 是 UUID v7 实体 id。
 */
export interface EnterpriseDevice {
  id: string;
  nodeId: string;
  label: string | null;
  tenantId: string;
  tenantName: string;
  tenantKind: string;
  createdAt: string;
  /** 节点凭据仍有效。成员看不到失效行；管理企业的管理员能看到并撤销。 */
  credentialActive: boolean;
}

export const enterpriseDevicesApi = {
  list: () =>
    apiQuery<{ devices: EnterpriseDevice[]; manageableTenantId: string | null }>(
      '/api/v1/interactions/enterprise-devices'
    ),
  register: (body: { nodeId: string; label?: string; expectedTenantId?: string }) =>
    apiCommand<{ device: { id: string; nodeId: string; tenantId: string; createdAt: string } }>(
      '/api/v1/interactions/enterprise-devices',
      body
    ),
  revoke: (nodeId: string, registrationId?: string) =>
    apiRequest<{ device: { id: string; nodeId: string; revokedAt: string } }>(
      `/api/v1/interactions/enterprise-devices/${encodeURIComponent(nodeId)}`,
      { method: 'DELETE', query: { registrationId } }
    )
};

/**
 * 节点配对（WP10，design §14）——属主（账号）视角：签发一次性配对码、
 * 查看本账号节点、撤销节点凭据。一切按键是权威账号，不由请求体提供。
 * 配对码只在签发响应里出现一次（落库的只有摘要）；expiresMs 是绝对到期
 * 时间戳。节点侧用 `npm run cli -- interaction-node pair --code …` 消费。
 */
export interface PairedNodeRow {
  nodeId: string;
  deviceId: string;
  kinds: string[];
  providers: string[];
  authorityDomain: string;
  revokedAt: string | null;
  revocationReason: string | null;
}

export const nodePairingApi = {
  issue: (body: { deviceId?: string; kinds: string[]; providers: string[]; ttlMs?: number }) =>
    apiCommand<{ code: string; expiresMs: number }>('/api/v1/interactions/node-pairings', body),
  listNodes: () => apiQuery<{ nodes: PairedNodeRow[] }>('/api/v1/interactions/nodes'),
  revoke: (nodeId: string, reason: string) =>
    apiCommand<{ nodeId: string; revoked: boolean }>(
      `/api/v1/interactions/nodes/${encodeURIComponent(nodeId)}/revoke`,
      { reason }
    )
};
