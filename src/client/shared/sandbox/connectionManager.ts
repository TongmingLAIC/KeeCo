import { interfaceCopy } from '../interfaceCopy';
import {
  resolveBrowserWebSocketUrl,
  tryResolveServiceRouteStreamTarget,
  type ExperienceResolutionErrorCode,
  type ResolvedExperienceSurface
} from './experience';

export type ConnectivityState =
  'online' | 'offline' | 'connecting' | 'connected' | 'backoff' | 'circuit_open';

/**
 * The socket surface callers are given. `addEventListener` is part of it because
 * without it a caller cannot tell "opened" from "URL computed", and the only
 * thing left to do is assume success — which is how the reconnect circuit
 * breaker ended up counting every attempt as a win.
 */
export type AuthorizedStreamSocket = Pick<
  WebSocket,
  'close' | 'readyState' | 'addEventListener' | 'removeEventListener'
>;

export type ConnectionManagerOptions = {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  channelName?: string;
  now?: () => number;
  random?: () => number;
  createSocket?: (url: string) => AuthorizedStreamSocket;
};

export type ConnectionDecision = {
  allowed: boolean;
  state: ConnectivityState;
  delayMs: number;
  attemptsLeft: number;
};

export type AuthorizedStreamConnectInput = {
  launchTargetUrl: string;
  surface: ResolvedExperienceSurface;
  streamPath?: string;
  pageOrigin: string;
  accountActive: boolean;
  sessionAuthenticated: boolean;
  desiredRunning: boolean;
};

export type AuthorizedStreamSession = {
  stableUrl: string;
  streamPath: string;
  socketUrl: string;
  protocol: 'websocket';
  socket: AuthorizedStreamSocket;
};

export type AuthorizedStreamConnectResult =
  | { ok: true; value: AuthorizedStreamSession }
  | {
      ok: false;
      code: ExperienceResolutionErrorCode | 'reconnect_denied' | 'socket_url_invalid';
      message: string;
      decision?: ConnectionDecision;
    };

type LeaderMessage =
  | { type: 'claim'; tabId: string; at: number }
  | { type: 'release'; tabId: string; at: number }
  | { type: 'heartbeat'; tabId: string; at: number };

/**
 * Unified workspace connection manager. Authorized ServiceRoute stream targets
 * are resolved first; WebSocket URLs are built only at the browser origin boundary.
 */
export class ConnectionManager {
  private attempts = 0;
  private circuitOpenUntil = 0;
  private readonly tabId = `tab-${Math.random().toString(36).slice(2, 10)}`;
  private leaderId = this.tabId;
  private channel: BroadcastChannel | null = null;
  private socket: AuthorizedStreamSocket | null = null;
  private readonly opts: Required<
    Pick<ConnectionManagerOptions, 'maxAttempts' | 'baseDelayMs' | 'maxDelayMs'>
  > &
    ConnectionManagerOptions;

  constructor(options: ConnectionManagerOptions) {
    if (
      options.maxAttempts <= 0 ||
      options.baseDelayMs <= 0 ||
      options.maxDelayMs < options.baseDelayMs
    ) {
      throw new Error('invalid reconnect budget');
    }
    this.opts = options;
    if (typeof BroadcastChannel !== 'undefined' && options.channelName) {
      this.channel = new BroadcastChannel(options.channelName);
      this.channel.onmessage = (event: MessageEvent<LeaderMessage>) => {
        const message = event.data;
        if (!message || typeof message !== 'object') return;
        if (message.type === 'claim' || message.type === 'heartbeat') {
          if (message.tabId < this.leaderId) {
            this.leaderId = message.tabId;
          }
          if (message.type === 'claim' && this.isLeader() && message.tabId !== this.tabId) {
            this.channel?.postMessage({
              type: 'heartbeat',
              tabId: this.tabId,
              at: this.now()
            } satisfies LeaderMessage);
          }
        } else if (message.type === 'release' && message.tabId === this.leaderId) {
          this.leaderId = this.tabId;
          this.channel?.postMessage({
            type: 'claim',
            tabId: this.tabId,
            at: this.now()
          } satisfies LeaderMessage);
        }
      };
      this.channel.postMessage({
        type: 'claim',
        tabId: this.tabId,
        at: this.now()
      } satisfies LeaderMessage);
    }
  }

  isLeader(): boolean {
    return this.leaderId === this.tabId;
  }

  decideReconnect(input: {
    accountActive: boolean;
    sessionAuthenticated: boolean;
    desiredRunning: boolean;
  }): ConnectionDecision {
    if (!input.accountActive || !input.sessionAuthenticated || !input.desiredRunning) {
      return { allowed: false, state: 'circuit_open', delayMs: 0, attemptsLeft: 0 };
    }
    if (!this.isLeader()) {
      return {
        allowed: false,
        state: 'online',
        delayMs: 0,
        attemptsLeft: this.opts.maxAttempts - this.attempts
      };
    }
    const now = this.now();
    if (this.circuitOpenUntil > now) {
      return {
        allowed: false,
        state: 'circuit_open',
        delayMs: this.circuitOpenUntil - now,
        attemptsLeft: 0
      };
    }
    if (this.attempts >= this.opts.maxAttempts) {
      this.circuitOpenUntil = now + this.opts.maxDelayMs;
      return {
        allowed: false,
        state: 'circuit_open',
        delayMs: this.opts.maxDelayMs,
        attemptsLeft: 0
      };
    }
    const exp = Math.min(this.attempts, 16);
    let delay = Math.min(this.opts.maxDelayMs, this.opts.baseDelayMs * 2 ** exp);
    const half = Math.floor(delay / 2);
    const jitter = half > 0 ? Math.floor(this.random() * half) : 0;
    delay = half + jitter;
    return {
      allowed: true,
      state: 'backoff',
      delayMs: delay,
      attemptsLeft: this.opts.maxAttempts - this.attempts - 1
    };
  }

  /**
   * Authorize a ServiceRoute stream root, upgrade to ws/wss against the real
   * page origin, and open a socket. Product URLs are never hard-coded.
   */
  connectAuthorizedStream(input: AuthorizedStreamConnectInput): AuthorizedStreamConnectResult {
    const target = tryResolveServiceRouteStreamTarget({
      launchTargetUrl: input.launchTargetUrl,
      surface: input.surface,
      streamPath: input.streamPath
    });
    if (!target.ok) {
      return target;
    }
    const decision = this.decideReconnect({
      accountActive: input.accountActive,
      sessionAuthenticated: input.sessionAuthenticated,
      desiredRunning: input.desiredRunning
    });
    if (!decision.allowed) {
      return {
        ok: false,
        code: 'reconnect_denied',
        message: interfaceCopy('流连接当前不可用。'),
        decision
      };
    }
    const socketUrl = resolveBrowserWebSocketUrl(target.value.streamPath, input.pageOrigin);
    if (!socketUrl) {
      return {
        ok: false,
        code: 'socket_url_invalid',
        message: interfaceCopy('无法从工作区服务路径建立连接地址。')
      };
    }
    if (!socketUrlContainsAuthorizedPath(socketUrl, target.value.streamPath, input.pageOrigin)) {
      return {
        ok: false,
        code: 'invalid_service_path',
        message: interfaceCopy('流连接地址超出了工作区服务范围。')
      };
    }
    this.closeAuthorizedStream();
    const create = this.opts.createSocket ?? ((url: string) => new WebSocket(url));
    const socket = create(socketUrl);
    this.socket = socket;
    return {
      ok: true,
      value: {
        stableUrl: target.value.stableUrl,
        streamPath: target.value.streamPath,
        socketUrl,
        protocol: 'websocket',
        socket
      }
    };
  }

  closeAuthorizedStream(): void {
    if (!this.socket) return;
    try {
      this.socket.close();
    } catch {
      // ignore close races
    }
    this.socket = null;
  }

  activeSocket(): AuthorizedStreamSocket | null {
    return this.socket;
  }

  recordFailure(): void {
    this.attempts += 1;
    if (this.attempts >= this.opts.maxAttempts) {
      this.circuitOpenUntil = this.now() + this.opts.maxDelayMs;
    }
  }

  recordSuccess(): void {
    this.attempts = 0;
    this.circuitOpenUntil = 0;
  }

  resetCircuit(authorized: boolean): void {
    if (!authorized) {
      throw new Error('circuit reset unauthorized');
    }
    this.attempts = 0;
    this.circuitOpenUntil = 0;
  }

  dispose(): void {
    this.closeAuthorizedStream();
    this.channel?.postMessage({
      type: 'release',
      tabId: this.tabId,
      at: this.now()
    } satisfies LeaderMessage);
    this.channel?.close();
    this.channel = null;
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private random(): number {
    return this.opts.random?.() ?? Math.random();
  }
}

function socketUrlContainsAuthorizedPath(
  socketUrl: string,
  streamPath: string,
  pageOrigin: string
): boolean {
  try {
    const socket = new URL(socketUrl);
    const origin = new URL(pageOrigin);
    if (socket.username || socket.password || socket.search || socket.hash) return false;
    if (socket.protocol !== 'ws:' && socket.protocol !== 'wss:') return false;
    if (socket.host !== origin.host) return false;
    const expectedProtocol = origin.protocol === 'https:' ? 'wss:' : 'ws:';
    if (socket.protocol !== expectedProtocol) return false;
    const path = socket.pathname || '/';
    const root = streamPath.endsWith('/') ? streamPath : `${streamPath}/`;
    const candidate = path.endsWith('/') ? path : `${path}/`;
    return path === streamPath || candidate.startsWith(root);
  } catch {
    return false;
  }
}
