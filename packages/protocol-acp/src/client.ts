import { RequestError, client, methods, ndJsonStream } from '@agentclientprotocol/sdk';
import { newEntityId } from '@keeco/ids';
import {
  configurationOptions,
  type AcpConfigOption,
  type AcpConfigurationEvent
} from './configuration.js';
import type {
  ClientApp,
  ClientConnection,
  CreateTerminalRequest,
  CreateTerminalResponse,
  KillTerminalRequest,
  PromptResponse,
  ReadTextFileRequest,
  ReadTextFileResponse,
  ReleaseTerminalRequest,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
  TerminalOutputRequest,
  TerminalOutputResponse,
  WaitForTerminalExitRequest,
  WaitForTerminalExitResponse,
  WriteTextFileRequest,
  WriteTextFileResponse
} from '@agentclientprotocol/sdk';
import type { TerminalHandle, WorkspaceGrant } from '@keeco/agent-runtime';
import {
  WorkspaceAccess,
  WorkspaceAccessError,
  WorkspaceFileService,
  WorkspaceTerminalService
} from '@keeco/agent-runtime';
import type { AcpAuthorizationPort, AcpTransportPrincipal } from './authz.js';
import type { AcpPeerIsolationSpec } from './host.js';
import { BoundedQueue, isAbsolutePath, outboundTurnDigest, sleep } from './mapping.js';
import {
  defaultDenyDecision,
  permissionOptionsOf,
  reportPermissionOutcome,
  resolvePermissionDecision
} from './permissions.js';
import type { AcpPermissionPort } from './permissions.js';
import type { AcpProtocolStore } from './store.js';
import {
  ACP_TRANSPORT_DEFAULTS,
  boundedLineLength,
  spawnFirstPartyTrustedChild,
  webReadableFromNode,
  webWritableFromNode,
  type AcpChildProcess
} from './transport.js';
import { ACP_ERROR, ACP_PROTOCOL_VERSION } from './types.js';
import type {
  AcpConnectionRecord,
  AcpObservationSink,
  AcpScope,
  AcpStopReason,
  AcpTurnRecord
} from './types.js';
import { isTerminalTurnState } from './types.js';

/**
 * ACP v1 CLIENT role (P25c items 5-8): talks to APPROVED external agents
 * through the official SDK over real stdio. Every outbound turn is a
 * persisted intent with a caller-supplied business idempotency key and an
 * ATOMIC send claim — replicas cannot double-send. Broken pipe, process
 * crash and timeout settle the turn as UNKNOWN (never fake success, never
 * auto-resend). request_permission routes through the business decision
 * port with default-deny when the port is absent; fs/terminal/elicitation
 * are explicit refusals (P07/P24 integration points not present).
 */

/** Approved external agent configuration (business-owned registry). */
export interface AcpExternalAgentConfig {
  readonly peerId: string;
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  /** Working directory for the spawned process. */
  readonly cwd?: string;
  /**
   * Trust class. 'untrusted' peers REQUIRE the OS-isolation host port
   * (P07-proven); without it production connections are refused. 'first-party'
   * is for our own trusted software and is never an isolation claim.
   */
  readonly trust: 'first-party' | 'untrusted';
  /**
   * Approved isolation terms for untrusted peers (P07-L). Consumed by the
   * host adapters in host.ts; REQUIRED there, ignored by the first-party
   * trusted host.
   */
  readonly isolation?: AcpPeerIsolationSpec;
}

export interface AcpExternalAgentRegistry {
  get(peerId: string): Promise<AcpExternalAgentConfig | null>;
  list(): Promise<AcpExternalAgentConfig[]>;
}

/** What the host port gets per connection: the approved peer + WHO is connecting. */
export interface AcpAgentHostSpawnInput {
  readonly peer: AcpExternalAgentConfig;
  /** Local principal on whose behalf the connection is opened. */
  readonly principal: AcpTransportPrincipal;
  /** Connection id the isolation principal binds to. */
  readonly connectionId: string;
}

/** Host port that owns the child process (isolation policy lives HERE). */
export interface AcpAgentHostPort {
  /** 'os-isolated' = P07-backed OS isolation; 'first-party-trusted' = direct. */
  readonly isolation: 'os-isolated' | 'first-party-trusted';
  spawn(input: AcpAgentHostSpawnInput): Promise<AcpChildProcess>;
}

/**
 * Business provider of per-turn workspace grants (P07-L WorkspaceAccess).
 * Called ONCE per peer turn, the first time that turn uses fs/* or
 * terminal/*; the grant is allow-once and revoked when the turn ends.
 * Returning null denies the capability for that turn (fail closed).
 */
export interface AcpWorkspaceGrantProvider {
  grant(input: {
    readonly peerId: string;
    readonly connectionId: string;
    readonly sessionId: string;
    readonly turnId: string;
    /** The session cwd the peer session was opened with. */
    readonly cwd: string;
  }): Promise<WorkspaceGrant | null>;
}

export interface AcpClientRoleConfig {
  readonly clientInfo: { readonly name: string; readonly version: string };
  readonly initializeTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly cancelGraceMs?: number;
  readonly updateQueueCapacity?: number;
  readonly maxLineBytes?: number;
  readonly maxOutputBytes?: number;
  /**
   * Explicit opt-in for the built-in FIRST-PARTY TRUSTED direct-spawn host
   * (tests / own-software deployments). Never enables untrusted peers, and
   * it is NOT an isolation boundary.
   */
  readonly allowFirstPartyTrustedHost?: boolean;
  /**
   * Env keys terminal.create requests may set (WorkspaceTerminalService
   * allowlist). Default: none — a terminal env request is refused unless its
   * key is explicitly approved here.
   */
  readonly workspaceEnvKeys?: readonly string[];
  readonly now?: () => Date;
}

export interface AcpClientRoleDeps {
  /** REQUIRED: authorization port (outbound operations revalidated). */
  readonly authorization: AcpAuthorizationPort;
  /** REQUIRED: approved external agent registry. */
  readonly registry: AcpExternalAgentRegistry;
  /** REQUIRED: protocol fact store. */
  readonly protocolStore: AcpProtocolStore;
  /** Host port owning child processes; REQUIRED for untrusted peers. */
  readonly host?: AcpAgentHostPort;
  /** Business permission decision port; absent ⇒ default deny. */
  readonly permissions?: AcpPermissionPort | null;
  /**
   * Per-turn workspace grant provider (P07-L). Wired ⇒ fs/* and terminal/*
   * are negotiated with the peer and served under a fresh allow-once
   * WorkspaceGrant per turn (revoked at turn end). Absent ⇒ the capabilities
   * are NOT advertised and the methods answer methodNotFound (unchanged).
   */
  readonly workspace?: AcpWorkspaceGrantProvider | null;
  readonly config: AcpClientRoleConfig;
  readonly observe?: AcpObservationSink | null;
}

export interface AcpOutboundTurn {
  readonly turnId: string;
  readonly turnSeq: number;
  readonly duplicate: boolean;
  /** In-order session/update stream for this turn (bounded, no loss/dup). */
  updates(): Promise<IteratorResult<SessionNotification>>;
  /** Terminal outcome: stop reason + accumulated agent text, or throws. */
  result: Promise<{ stopReason: AcpStopReason; outputText: string }>;
}

interface OutboundSessionState {
  configOptions: AcpConfigOption[];
  configRevision: number;
  configBusy: boolean;
  configKnown: boolean;
  readonly sessionId: string;
  readonly sessionKey: string;
  readonly cwd: string;
  readonly queue: BoundedQueue<SessionNotification>;
  /** Accumulated agent text of the ACTIVE turn (fed by session/update). */
  assistantText: string;
  assistantBytes: number;
  activeTurnId: string | null;
}

export class AcpClientRole {
  private readonly deps: AcpClientRoleDeps;
  private readonly now: () => Date;
  private readonly connections = new Set<AcpClientConnection>();
  private closed = false;
  private closing: Promise<void> | null = null;

  constructor(deps: AcpClientRoleDeps) {
    this.deps = deps;
    this.now = deps.config.now ?? (() => new Date());
  }

  isClosed(): boolean {
    return this.closed;
  }

  /** The host that will spawn children, resolved per trust requirements. */
  private resolveHost(config: AcpExternalAgentConfig): AcpAgentHostPort {
    if (config.trust === 'untrusted') {
      if (this.deps.host && this.deps.host.isolation === 'os-isolated') return this.deps.host;
      throw new Error(
        'acp 客户端角色：拒绝连接不受信任的外部 Agent——未接入 P07 操作系统隔离宿主端口（清空环境变量或同用户子进程不是安全边界）'
      );
    }
    if (this.deps.host) {
      if (
        this.deps.host.isolation !== 'first-party-trusted' &&
        this.deps.host.isolation !== 'os-isolated'
      )
        throw new Error('acp 客户端角色：宿主端口报告了未知的隔离类别');
      return this.deps.host;
    }
    if (this.deps.config.allowFirstPartyTrustedHost !== true)
      throw new Error(
        'acp 客户端角色：未提供 Agent 宿主端口且未启用 allowFirstPartyTrustedHost；拒绝启动'
      );
    return {
      isolation: 'first-party-trusted',
      spawn: (input) => {
        const child = spawnFirstPartyTrustedChild({
          command: input.peer.command,
          args: input.peer.args,
          // Closed explicit environment: the registry entry's env verbatim,
          // EMPTY when it declares none — never the operator environment.
          env: input.peer.env ?? {},
          ...(input.peer.cwd !== undefined ? { cwd: input.peer.cwd } : {}),
          onStderr: (chunk) =>
            this.deps.observe?.observe({
              kind: 'child-stderr',
              peerId: input.peer.peerId,
              chunk
            })
        });
        return Promise.resolve(child);
      }
    };
  }

  /**
   * Opens a host connection to an approved external agent: authorize the
   * principal for THIS peer, spawn through the host port, run the official
   * initialize handshake and persist the connection fact.
   */
  async connect(input: {
    peerId: string;
    principal: AcpTransportPrincipal;
  }): Promise<AcpClientConnection> {
    if (this.closed) throw new Error('acp 客户端角色：准入已关闭');
    let decision;
    try {
      decision = await this.deps.authorization.authorize(input.principal, {
        kind: 'outbound-connect',
        peerId: input.peerId
      });
    } catch {
      throw new Error('acp 客户端角色：授权依赖失败（按失败关闭处理）');
    }
    if (!decision.allowed) throw new Error(`acp 客户端角色：策略禁止对外连接到 ${input.peerId}`);
    const config = await this.deps.registry.get(input.peerId);
    if (!config) throw new Error(`acp 客户端角色：未知或未批准的外部 Agent ${input.peerId}`);
    if (this.closed) throw new Error('acp 客户端角色：准入已关闭');
    const host = this.resolveHost(config);
    const scope: AcpScope = {
      tenantId: input.principal.tenantId,
      workspaceId: input.principal.workspaceId,
      ownerSubjectKind: input.principal.kind,
      ownerSubjectId: input.principal.id
    };
    // The connection record is minted BEFORE the spawn so the isolation host
    // can bind its principal to a REAL connection id; a spawn refusal (e.g.
    // the host rejecting an unimplemented isolation profile) closes the
    // record again — no half-open state survives.
    const record = await this.deps.protocolStore.openConnection({
      role: 'client',
      scope,
      peerId: input.peerId,
      transport: `stdio:${host.isolation}`,
      now: this.now()
    });
    if (this.closed) {
      await this.deps.protocolStore.closeConnection({
        connectionId: record.connectionId,
        now: this.now()
      });
      throw new Error('acp 客户端角色：准入已关闭');
    }
    let child: AcpChildProcess;
    try {
      child = await host.spawn({
        peer: config,
        principal: input.principal,
        connectionId: record.connectionId
      });
    } catch (error) {
      await this.deps.protocolStore.closeConnection({
        connectionId: record.connectionId,
        now: this.now()
      });
      this.deps.observe?.observe({
        kind: 'connection-close',
        connectionId: record.connectionId,
        role: 'client',
        reason: `spawn-refused:${errorText(error)}`
      });
      throw error;
    }
    if (this.closed) {
      await child.killTree().catch(() => undefined);
      await this.deps.protocolStore.closeConnection({
        connectionId: record.connectionId,
        now: this.now()
      });
      this.deps.observe?.observe({
        kind: 'connection-close',
        connectionId: record.connectionId,
        role: 'client',
        reason: 'role-close-during-spawn'
      });
      throw new Error('acp 客户端角色：准入已关闭');
    }
    const connection = new AcpClientConnection(
      this,
      this.deps,
      record,
      input.principal,
      child,
      config
    );
    this.connections.add(connection);
    if (this.closed) {
      await connection.close('role-close');
      throw new Error('acp 客户端角色：准入已关闭');
    }
    this.deps.observe?.observe({
      kind: 'connection-open',
      connectionId: record.connectionId,
      role: 'client',
      peerId: input.peerId
    });
    try {
      await connection.handshake();
    } catch (error) {
      await connection.markClosed('handshake-failed');
      throw error;
    }
    return connection;
  }

  forget(connection: AcpClientConnection): void {
    this.connections.delete(connection);
  }

  liveConnections(): readonly AcpClientConnection[] {
    return [...this.connections];
  }

  /** Read a historical session under the same owner scope; history never proves current liveness. */
  async configurationHistory(input: {
    principal: AcpTransportPrincipal;
    peerId: string;
    sessionId: string;
  }) {
    const decision = await this.deps.authorization.authorize(input.principal, {
      kind: 'outbound-config-read',
      peerId: input.peerId
    });
    if (!decision.allowed) throw new RequestError(ACP_ERROR.FORBIDDEN, 'ACP 配置访问被拒绝');
    const session = await this.deps.protocolStore.findSession({
      role: 'client',
      peerId: input.peerId,
      sessionId: input.sessionId,
      scope: {
        tenantId: input.principal.tenantId,
        workspaceId: input.principal.workspaceId,
        ownerSubjectKind: input.principal.kind,
        ownerSubjectId: input.principal.id
      }
    });
    if (!session) throw new Error('未知的 ACP 会话');
    const events = await this.deps.protocolStore.listConfiguration(session.sessionKey);
    const last = events.findLast((e) => e.kind === 'observed');
    const unconfirmed = events.filter(
      (e) =>
        e.kind === 'requested' &&
        !events.some(
          (r) =>
            r.requestId === e.requestId && ['confirmed', 'rejected', 'unknown'].includes(r.kind)
        )
    );
    return {
      available: false,
      historical: true,
      options: last?.options ?? [],
      events,
      unconfirmedRequests: unconfirmed.map((e) => ({
        requestId: e.requestId,
        outcome: 'unknown' as const
      }))
    };
  }

  /**
   * Restart recovery for client-role turns: the children died with the
   * process, so any non-terminal outbound turn is honestly UNKNOWN (the
   * remote side may or may not have executed it). Never re-sent.
   */
  async recover(): Promise<{ markedUnknown: number }> {
    const openTurns = await this.deps.protocolStore.listOpenTurns({ role: 'client' });
    let markedUnknown = 0;
    for (const turn of openTurns) {
      await this.deps.protocolStore.updateTurn({
        turnId: turn.turnId,
        state: 'unknown',
        unknownReason: 'process-exit',
        failureDetail: '宿主进程已重启；远端结果未知且刻意不重发',
        now: this.now()
      });
      markedUnknown += 1;
    }
    return { markedUnknown };
  }

  /** Close (idempotent): settle/close all live host connections. */
  async close(): Promise<void> {
    this.closing ??= (async () => {
      this.closed = true;
      for (const connection of [...this.connections]) {
        await connection.close('role-close');
      }
    })();
    return this.closing;
  }
}

/** One host connection to one approved external agent (own process tree). */
export class AcpClientConnection {
  private canLoadSession = false;
  private readonly role: AcpClientRole;
  private readonly deps: AcpClientRoleDeps;
  private readonly now: () => Date;
  private readonly child: AcpChildProcess;
  private readonly peer: AcpExternalAgentConfig;
  private readonly sessions = new Map<string, OutboundSessionState>();
  /** Per-turn workspace capability bundles (allow-once, revoked at turn end). */
  private readonly workspaceTurns = new Map<
    string,
    {
      readonly access: WorkspaceAccess;
      readonly files: WorkspaceFileService;
      readonly terminals: WorkspaceTerminalService;
      readonly terminalIds: Map<string, TerminalHandle>;
    }
  >();
  /** Single-flight in-progress workspace grant lookups keyed by turnId. */
  private readonly workspaceGrantsInFlight = new Map<
    string,
    Promise<{
      readonly access: WorkspaceAccess;
      readonly files: WorkspaceFileService;
      readonly terminals: WorkspaceTerminalService;
      readonly terminalIds: Map<string, TerminalHandle>;
    }>
  >();
  private readonly closeSignal = new AbortController();
  private sdk: ClientConnection | null = null;
  private markedClosed = false;
  private closingPromise: Promise<void> | null = null;
  /** Set the moment the child tree exit is CONFIRMED (authoritative loss class). */
  private childExit: { code: number | null; signal: string | null } | null = null;

  constructor(
    role: AcpClientRole,
    deps: AcpClientRoleDeps,
    public readonly record: AcpConnectionRecord,
    public readonly principal: AcpTransportPrincipal,
    child: AcpChildProcess,
    peer: AcpExternalAgentConfig
  ) {
    this.role = role;
    this.deps = deps;
    this.now = deps.config.now ?? (() => new Date());
    this.child = child;
    this.peer = peer;
  }

  get connectionId(): string {
    return this.record.connectionId;
  }

  private queueCapacity(): number {
    return this.deps.config.updateQueueCapacity ?? ACP_TRANSPORT_DEFAULTS.updateQueueCapacity;
  }

  /** Spawns the SDK app over the child stdio and runs `initialize`. */
  async handshake(): Promise<void> {
    const app = client({ name: 'keeco-acp-client' });
    this.registerHandlers(app);
    const stdin = webWritableFromNode(this.child.stdin);
    const stdout = webReadableFromNode(this.child.stdout);
    const stream = ndJsonStream(
      stdin,
      boundedLineLength(
        stdout,
        this.deps.config.maxLineBytes ?? ACP_TRANSPORT_DEFAULTS.maxLineBytes
      )
    );
    const sdk = app.connect(stream);
    this.sdk = sdk;
    void sdk.closed
      .then(() => this.onTransportLost('stream-end'))
      .catch(() => this.onTransportLost('stream-error'));
    void this.child.exit.then((exit) => {
      this.childExit = exit;
      if (!this.markedClosed) void this.onTransportLost(`child-exit:${exit.code ?? exit.signal}`);
    });
    if (this.markedClosed) throw new Error('acp 客户端连接：在启动期间已关闭');
    const initializeMs =
      this.deps.config.initializeTimeoutMs ?? ACP_TRANSPORT_DEFAULTS.initializeTimeoutMs;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), initializeMs);
    // A hanging peer never settles the request promise (aborting only SENDS
    // $/cancel_request), so the deadline itself races and the catch below
    // tears the process tree down — the handshake can never hang forever.
    const deadline = new Promise<never>((_, reject) => {
      const onAbort = () => reject(new Error(`initialize 在 ${initializeMs}ms 后超时`));
      if (timeout.signal.aborted) onAbort();
      else timeout.signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const response = await Promise.race([
        sdk.agent.request(
          methods.agent.initialize,
          {
            protocolVersion: ACP_PROTOCOL_VERSION,
            // Capabilities are advertised ONLY where they are truly served:
            // fs/terminal require the wired per-turn workspace grant provider
            // (P07-L); without it the methods answer methodNotFound.
            clientCapabilities: this.deps.workspace
              ? { fs: { readTextFile: true, writeTextFile: true }, terminal: true }
              : {},
            clientInfo: {
              name: this.deps.config.clientInfo.name,
              version: this.deps.config.clientInfo.version
            }
          },
          { cancellationSignal: timeout.signal }
        ),
        deadline
      ]);
      if (response.protocolVersion !== ACP_PROTOCOL_VERSION)
        throw new Error(
          `外部 Agent ${this.peer.peerId} 使用 protocolVersion ${String(response.protocolVersion)}，期望 ${ACP_PROTOCOL_VERSION}`
        );
      this.canLoadSession = response.agentCapabilities?.loadSession === true;
      await this.deps.protocolStore.updateConnectionPeer({
        connectionId: this.record.connectionId,
        peerAgentInfo: response.agentInfo
          ? { name: response.agentInfo.name, version: response.agentInfo.version ?? '' }
          : null,
        peerProtocolVersion: response.protocolVersion,
        now: this.now()
      });
    } catch (error) {
      clearTimeout(timer);
      // Partial initialization failure: the process tree is torn down and
      // the connection fact is closed — no half-open state survives.
      await this.markClosed('initialize-failed');
      throw error instanceof Error ? error : new Error(`acp 握手失败：${String(error)}`);
    }
    clearTimeout(timer);
  }

  private registerHandlers(app: ClientApp): void {
    app.onNotification(methods.client.session.update, (ctx) => this.onSessionUpdate(ctx.params));
    app.onRequest(methods.client.session.requestPermission, (ctx) =>
      this.onRequestPermission(ctx.params, ctx.signal)
    );
    if (this.deps.workspace) {
      // P07-L workspace capabilities: negotiated AND per-turn granted. Every
      // method is served ONLY under the active turn's allow-once grant.
      app.onRequest(methods.client.fs.readTextFile, (ctx) => this.onFsRead(ctx.params));
      app.onRequest(methods.client.fs.writeTextFile, (ctx) => this.onFsWrite(ctx.params));
      app.onRequest(methods.client.terminal.create, (ctx) => this.onTerminalCreate(ctx.params));
      app.onRequest(methods.client.terminal.output, (ctx) => this.onTerminalOutput(ctx.params));
      app.onRequest(methods.client.terminal.release, (ctx) => this.onTerminalRelease(ctx.params));
      app.onRequest(methods.client.terminal.waitForExit, (ctx) =>
        this.onTerminalWaitForExit(ctx.params)
      );
      app.onRequest(methods.client.terminal.kill, (ctx) => this.onTerminalKill(ctx.params));
    } else {
      // Explicit, precisely-reported refusals for capabilities whose ports
      // are not integrated (P07 fs / P24 terminals / elicitation UI). The
      // fs/terminal entries keep this shape when no workspace grant provider
      // is wired — the capability was never negotiated either.
      for (const [method, integration] of [
        [methods.client.fs.readTextFile, 'P07'],
        [methods.client.fs.writeTextFile, 'P07'],
        [methods.client.terminal.create, 'P07/P24'],
        [methods.client.terminal.output, 'P07/P24'],
        [methods.client.terminal.release, 'P07/P24'],
        [methods.client.terminal.waitForExit, 'P07/P24'],
        [methods.client.terminal.kill, 'P07/P24'],
        [methods.client.elicitation.create, 'P24-ui']
      ] as const) {
        app.onRequest(method, () => {
          throw new RequestError(
            RequestError.methodNotFound('').code,
            `此宿主不提供能力 ${method}`,
            { reason: 'capability-not-integrated', integration }
          );
        });
      }
    }
  }

  // ---- workspace capabilities (P07-L, negotiated + per-turn grant) --------

  /**
   * Resolves the ACTIVE turn's workspace bundle, minting the allow-once
   * grant through the business provider on first use in the turn. A turn
   * that has ended (or a request with no open turn) has no grant — the
   * request fails closed; terminal handles never survive their turn.
   */
  private async workspaceOf(sessionId: string): Promise<{
    turnId: string;
    bundle: {
      readonly access: WorkspaceAccess;
      readonly files: WorkspaceFileService;
      readonly terminals: WorkspaceTerminalService;
      readonly terminalIds: Map<string, TerminalHandle>;
    };
  }> {
    const provider = this.deps.workspace;
    if (!provider)
      throw new RequestError(RequestError.methodNotFound('').code, '此宿主不提供工作区能力', {
        reason: 'capability-not-integrated',
        integration: 'P07'
      });
    const session = this.sessions.get(sessionId);
    if (!session)
      throw RequestError.invalidParams(
        { field: 'sessionId' },
        `未知会话 ${JSON.stringify(sessionId)}`
      );
    const turnId = session.activeTurnId;
    if (this.markedClosed || turnId === null)
      throw new RequestError(ACP_ERROR.FORBIDDEN, '此会话没有进行中的回合；工作区能力按回合授予', {
        reason: 'no-active-turn'
      });
    const existing = this.workspaceTurns.get(turnId);
    if (existing) return { turnId, bundle: existing };

    let pending = this.workspaceGrantsInFlight.get(turnId);
    if (!pending) {
      pending = (async () => {
        const grant = await provider.grant({
          peerId: this.peer.peerId,
          connectionId: this.record.connectionId,
          sessionId,
          turnId,
          cwd: session.cwd
        });
        if (this.markedClosed || session.activeTurnId !== turnId) {
          throw new RequestError(
            ACP_ERROR.FORBIDDEN,
            '此会话没有进行中的回合；工作区能力按回合授予',
            { reason: 'no-active-turn' }
          );
        }
        if (!grant)
          throw new RequestError(ACP_ERROR.FORBIDDEN, '此回合的工作区授权被拒绝', {
            reason: 'workspace-grant-denied'
          });
        // One shared WorkspaceAccess governs both files and terminals so
        // turn revocation atomically revokes every workspace capability.
        const access = new WorkspaceAccess(grant);
        const files = new WorkspaceFileService(access);
        const terminals = new WorkspaceTerminalService(access, {
          allowedEnvKeys: [...(this.deps.config.workspaceEnvKeys ?? [])]
        });
        const bundle = {
          access,
          files,
          terminals,
          terminalIds: new Map<string, TerminalHandle>()
        };
        this.workspaceTurns.set(turnId, bundle);
        this.deps.observe?.observe({
          kind: 'workspace-grant',
          connectionId: this.record.connectionId,
          sessionId,
          turnId,
          allow: [...grant.allow]
        });
        return bundle;
      })().finally(() => {
        if (this.workspaceGrantsInFlight.get(turnId) === pending) {
          this.workspaceGrantsInFlight.delete(turnId);
        }
      });
      this.workspaceGrantsInFlight.set(turnId, pending);
    }

    const bundle = await pending;
    if (this.markedClosed || session.activeTurnId !== turnId || bundle.access.isRevoked) {
      throw new RequestError(ACP_ERROR.FORBIDDEN, '此会话没有进行中的回合；工作区能力按回合授予', {
        reason: 'no-active-turn'
      });
    }
    return { turnId, bundle };
  }

  /** Maps P07-L workspace errors onto honest JSON-RPC failures. */
  private workspaceError(error: unknown): RequestError {
    if (error instanceof WorkspaceAccessError) {
      const shape =
        error.code === 'invalid_args' || error.code === 'encoding_unsupported'
          ? RequestError.invalidParams({ reason: error.code }, error.message)
          : new RequestError(ACP_ERROR.FORBIDDEN, error.message, { reason: error.code });
      return shape;
    }
    return new RequestError(
      RequestError.internalError('').code,
      error instanceof Error ? error.message : String(error),
      { reason: 'workspace-failed' }
    );
  }

  private async onFsRead(params: ReadTextFileRequest): Promise<ReadTextFileResponse> {
    const { turnId, bundle } = await this.workspaceOf(params.sessionId);
    try {
      // The protocol's line/limit windowing is NOT forwarded: P07-L's read
      // input has its own line semantics and mis-guessing them would return
      // the wrong slice silently. The whole file is read under the grant's
      // maxReadBytes bound instead.
      const read = bundle.files.read({
        sessionId: params.sessionId,
        turnId,
        path: params.path
      });
      return { content: read.content };
    } catch (error) {
      throw this.workspaceError(error);
    }
  }

  private async onFsWrite(params: WriteTextFileRequest): Promise<WriteTextFileResponse> {
    const { turnId, bundle } = await this.workspaceOf(params.sessionId);
    try {
      await bundle.files.write({
        sessionId: params.sessionId,
        turnId,
        path: params.path,
        content: params.content
      });
      return {};
    } catch (error) {
      throw this.workspaceError(error);
    }
  }

  private async onTerminalCreate(params: CreateTerminalRequest): Promise<CreateTerminalResponse> {
    const { turnId, bundle } = await this.workspaceOf(params.sessionId);
    const env: Record<string, string> = {};
    for (const variable of params.env ?? []) env[variable.name] = variable.value;
    try {
      const handle = await bundle.terminals.create({
        sessionId: params.sessionId,
        turnId,
        argv: [params.command, ...(params.args ?? [])],
        ...(params.cwd !== undefined && params.cwd !== null ? { cwd: params.cwd } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {})
      });
      if (bundle.access.isRevoked || this.markedClosed) {
        await bundle.terminals.release(handle).catch(() => undefined);
        throw new RequestError(
          ACP_ERROR.FORBIDDEN,
          '此会话没有进行中的回合；工作区能力按回合授予',
          { reason: 'no-active-turn' }
        );
      }
      bundle.terminalIds.set(handle.id, handle);
      return { terminalId: handle.id };
    } catch (error) {
      if (error instanceof RequestError) throw error;
      throw this.workspaceError(error);
    }
  }

  /** A terminal id only ever resolves inside the turn that created it. */
  private terminalHandleOf(
    bundle: {
      readonly terminals: WorkspaceTerminalService;
      readonly terminalIds: Map<string, TerminalHandle>;
    },
    terminalId: string
  ): TerminalHandle {
    const handle = bundle.terminalIds.get(terminalId);
    if (!handle) throw RequestError.resourceNotFound(`terminal:${terminalId}`);
    return handle;
  }

  private async onTerminalOutput(params: TerminalOutputRequest): Promise<TerminalOutputResponse> {
    const { bundle } = await this.workspaceOf(params.sessionId);
    const handle = this.terminalHandleOf(bundle, params.terminalId);
    try {
      const output = bundle.terminals.output(handle);
      return {
        output: `${output.stdout}${output.stderr}`,
        truncated: output.truncated,
        ...(output.exitCode !== null || output.signal !== null
          ? { exitStatus: { exitCode: output.exitCode, signal: output.signal } }
          : {})
      };
    } catch (error) {
      throw this.workspaceError(error);
    }
  }

  private async onTerminalWaitForExit(
    params: WaitForTerminalExitRequest
  ): Promise<WaitForTerminalExitResponse> {
    const { bundle } = await this.workspaceOf(params.sessionId);
    const handle = this.terminalHandleOf(bundle, params.terminalId);
    try {
      const output = await bundle.terminals.wait(handle);
      return { exitCode: output.exitCode, signal: output.signal };
    } catch (error) {
      throw this.workspaceError(error);
    }
  }

  private async onTerminalRelease(params: ReleaseTerminalRequest): Promise<void> {
    const { bundle } = await this.workspaceOf(params.sessionId);
    const handle = this.terminalHandleOf(bundle, params.terminalId);
    try {
      await bundle.terminals.release(handle);
      bundle.terminalIds.delete(params.terminalId);
    } catch (error) {
      throw this.workspaceError(error);
    }
  }

  private async onTerminalKill(params: KillTerminalRequest): Promise<void> {
    const { bundle } = await this.workspaceOf(params.sessionId);
    const handle = this.terminalHandleOf(bundle, params.terminalId);
    try {
      await bundle.terminals.kill(handle);
    } catch (error) {
      throw this.workspaceError(error);
    }
  }

  /**
   * Ends the allow-once grant of a turn: revoke + drop. After this, every
   * read/write/output/wait/create on the turn is zero-effect (denied by the
   * revoked WorkspaceAccess even before the bundle is gone).
   */
  private async revokeWorkspaceTurn(turnId: string, reason: string): Promise<void> {
    const bundle = this.workspaceTurns.get(turnId);
    if (!bundle) return;
    bundle.access.revoke();
    this.workspaceTurns.delete(turnId);
    this.deps.observe?.observe({
      kind: 'workspace-grant-revoked',
      connectionId: this.record.connectionId,
      turnId,
      reason
    });
    await bundle.terminals.releaseAll().catch(() => undefined);
    bundle.terminalIds.clear();
  }

  private async revokeAllWorkspaceTurns(reason: string): Promise<void> {
    await Promise.all(
      [...this.workspaceTurns.keys()].map((turnId) => this.revokeWorkspaceTurn(turnId, reason))
    );
  }

  // ---- sessions + turns -----------------------------------------------------

  /** Creates a session on the external agent and persists the fact. */
  async newSession(cwd: string): Promise<{ sessionId: string }> {
    return this.openSession(cwd);
  }

  get supportsSessionLoad(): boolean {
    return this.canLoadSession;
  }

  /** Only business-owned references may be passed here; unsupported peers are
   * refused rather than silently starting a different conversation. */
  async loadSession(cwd: string, sessionId: string): Promise<{ sessionId: string }> {
    if (!this.canLoadSession) throw new Error('acp_session_load_unsupported');
    if (!sessionId || sessionId.length > 1024) throw new Error('acp_session_id_invalid');
    return this.openSession(cwd, sessionId);
  }

  private async openSession(cwd: string, existingId?: string): Promise<{ sessionId: string }> {
    if (!this.sdk) throw new Error('acp 客户端连接：尚未连接');
    if (!isAbsolutePath(cwd)) throw new Error(`cwd 必须是绝对路径，实际为 ${JSON.stringify(cwd)}`);
    let decision;
    try {
      decision = await this.deps.authorization.authorize(this.principal, {
        kind: 'outbound-session',
        peerId: this.peer.peerId
      });
    } catch {
      throw new Error('acp 客户端角色：授权依赖失败（按失败关闭处理）');
    }
    if (!decision.allowed)
      throw new Error(`acp 客户端角色：禁止在 ${this.peer.peerId} 上发起出站会话`);
    const response = existingId
      ? {
          ...(await this.sdk.agent.request(methods.agent.session.load, {
            cwd,
            mcpServers: [],
            sessionId: existingId
          })),
          sessionId: existingId
        }
      : await this.sdk.agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
    if (!response.sessionId || response.sessionId.length > 1024)
      throw new Error('acp_session_id_invalid');
    const sessionKey = `c:${this.peer.peerId}:${response.sessionId}`;
    const outcome = await this.deps.protocolStore.createSession({
      sessionKey,
      role: 'client',
      sessionId: response.sessionId,
      peerId: this.peer.peerId,
      scope: {
        tenantId: this.principal.tenantId,
        workspaceId: this.principal.workspaceId,
        ownerSubjectKind: this.principal.kind,
        ownerSubjectId: this.principal.id
      },
      connectionId: this.record.connectionId,
      cwd,
      additionalDirectories: [],
      mcpServerNames: [],
      now: this.now()
    });
    if (outcome.outcome === 'exists') throw new Error('acp 客户端：对端返回的会话 ID 冲突');
    this.sessions.set(response.sessionId, {
      configOptions: [],
      configRevision: 0,
      configBusy: false,
      configKnown: false,
      sessionId: response.sessionId,
      sessionKey,
      cwd,
      queue: new BoundedQueue<SessionNotification>(this.queueCapacity()),
      assistantText: '',
      assistantBytes: 0,
      activeTurnId: null
    });
    if (response.configOptions)
      await this.observeConfiguration(
        this.sessions.get(response.sessionId)!,
        configurationOptions(response.configOptions),
        'new-session'
      );
    return { sessionId: response.sessionId };
  }

  private async authorizeConfiguration(
    sessionId: string,
    write: boolean
  ): Promise<OutboundSessionState> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('未知的 ACP 会话');
    const decision = await this.deps.authorization.authorize(this.principal, {
      kind: write ? 'outbound-config-write' : 'outbound-config-read',
      peerId: this.peer.peerId
    });
    if (!decision.allowed) throw new RequestError(ACP_ERROR.FORBIDDEN, 'ACP 配置访问被拒绝');
    return session;
  }

  private async observeConfiguration(
    session: OutboundSessionState,
    options: AcpConfigOption[],
    source: 'new-session' | 'notification' | 'set-response'
  ): Promise<void> {
    const revision = ++session.configRevision;
    await this.deps.protocolStore.appendConfiguration({
      sessionKey: session.sessionKey,
      connectionId: this.connectionId,
      kind: 'observed',
      source,
      requestId: null,
      configId: null,
      requestedValue: null,
      options,
      matchesRequest: null,
      reason: null,
      now: this.now()
    });
    if (session.configRevision === revision) {
      session.configOptions = options;
      session.configKnown = true;
    }
  }

  /** Observed values, not desired settings. Reads remain useful after a closed connection. */
  async configuration(sessionId: string) {
    const session = await this.authorizeConfiguration(sessionId, false);
    const events = await this.deps.protocolStore.listConfiguration(session.sessionKey);
    return {
      available: !this.markedClosed && session.configKnown && session.configOptions.length > 0,
      connected: !this.markedClosed,
      options: structuredClone(session.configOptions),
      events
    };
  }

  /** Send exactly once, retaining both the intent and the peer's actual acknowledgement. */
  async setConfiguration(
    sessionId: string,
    configId: string,
    value: string
  ): Promise<AcpConfigurationEvent> {
    const session = this.sessions.get(sessionId);
    if (!session || this.markedClosed || !this.sdk) throw new Error('ACP 配置不可用');
    if (session.configBusy)
      throw new RequestError(ACP_ERROR.SESSION_BUSY, 'ACP 配置变更正在进行中');
    session.configBusy = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancelled = new AbortController();
    const onClose = () => cancelled.abort();
    this.closeSignal.signal.addEventListener('abort', onClose, { once: true });
    try {
      await this.authorizeConfiguration(sessionId, true);
      if (this.markedClosed || !this.sdk) throw new Error('ACP 配置不可用');
      const option = session.configOptions.find((o) => o.id === configId);
      if (!session.configKnown || !option || !option.options.some((o) => o.value === value))
        throw RequestError.invalidParams({}, '不支持的 ACP 配置值');
      const revision = session.configRevision;
      const requestId = newEntityId();
      const base = {
        sessionKey: session.sessionKey,
        connectionId: this.connectionId,
        requestId,
        configId,
        requestedValue: value,
        options: null,
        matchesRequest: null,
        reason: null
      };
      await this.deps.protocolStore.appendConfiguration({
        ...base,
        kind: 'requested',
        source: 'local',
        now: this.now()
      });
      let kind: 'confirmed' | 'rejected' | 'unknown' = 'unknown';
      let options: AcpConfigOption[] | null = null;
      let reason: string | null = null;
      try {
        const deadline = new Promise<never>((_, reject) => {
          const fail = () => reject(new Error('acp_config_outcome_unknown'));
          cancelled.signal.addEventListener('abort', fail, { once: true });
          timer = setTimeout(
            () => cancelled.abort(),
            this.deps.config.requestTimeoutMs ?? ACP_TRANSPORT_DEFAULTS.requestTimeoutMs
          );
          if (cancelled.signal.aborted) fail();
        });
        if (cancelled.signal.aborted || !this.sdk) throw new Error('acp_config_outcome_unknown');
        const response = await Promise.race([
          this.sdk.agent.request(
            methods.agent.session.setConfigOption,
            { sessionId, configId, value },
            { cancellationSignal: cancelled.signal }
          ),
          deadline
        ]);
        options = configurationOptions(response.configOptions);
        if (revision === session.configRevision && !this.markedClosed)
          await this.observeConfiguration(session, options, 'set-response');
        kind = 'confirmed';
      } catch (error) {
        kind = error instanceof RequestError && !cancelled.signal.aborted ? 'rejected' : 'unknown';
        // Arbitrary peer exception text may include secrets; retain a reason class only.
        reason = kind === 'rejected' ? 'peer_rejected' : 'outcome_unknown';
        if (kind === 'unknown') session.configKnown = false;
      }
      return await this.deps.protocolStore.appendConfiguration({
        ...base,
        kind,
        source: kind === 'confirmed' ? 'set-response' : 'local',
        options,
        reason,
        matchesRequest: options
          ? options.find((o) => o.id === configId)?.currentValue === value
          : null,
        now: this.now()
      });
    } finally {
      clearTimeout(timer);
      this.closeSignal.signal.removeEventListener('abort', onClose);
      session.configBusy = false;
    }
  }

  /**
   * Begins one outbound turn with a CALLER-SUPPLIED business idempotency key.
   * Same key + same digest ⇒ duplicate (the existing turn is returned, its
   * send is never repeated). Same key + different digest ⇒ conflict. The
   * actual send is claimed atomically in the store (sendAttempts 0→1), so
   * multi-replica callers cannot double-submit the same turn.
   */
  async beginTurn(input: {
    sessionId: string;
    turnKey: string;
    promptText: string;
    cancellationSignal?: AbortSignal;
  }): Promise<AcpOutboundTurn> {
    if (!this.sdk) throw new Error('acp 客户端连接：尚未连接');
    if (input.turnKey.length === 0) throw new Error('turnKey 为必填项（业务幂等 ID）');
    const session = this.sessions.get(input.sessionId);
    if (!session) throw new Error(`未知的出站会话 ${input.sessionId}`);
    const stored = await this.deps.protocolStore.getSession(session.sessionKey);
    if (!stored) throw new Error(`未知的出站会话 ${input.sessionId}`);
    let decision;
    try {
      decision = await this.deps.authorization.authorize(this.principal, {
        kind: 'outbound-prompt',
        peerId: this.peer.peerId
      });
    } catch {
      throw new Error('acp 客户端角色：授权依赖失败（按失败关闭处理）');
    }
    if (!decision.allowed)
      throw new Error(`acp 客户端角色：禁止在 ${this.peer.peerId} 上发起出站提示`);
    const digest = outboundTurnDigest({
      peerId: this.peer.peerId,
      promptText: input.promptText,
      cwd: stored.cwd
    });
    const existing = await this.deps.protocolStore.findTurnByKey({
      sessionKey: session.sessionKey,
      idempotencyKey: input.turnKey
    });
    if (existing) {
      if (existing.promptDigest !== digest)
        throw new Error(`turnKey ${input.turnKey} 已被接受但提示摘要不同（冲突）`);
      return {
        turnId: existing.turnId,
        turnSeq: existing.turnSeq,
        duplicate: true,
        updates: () => session.queue.next(),
        result: this.awaitTurnResult(existing)
      };
    }
    if (this.markedClosed || !this.sdk) throw new Error('acp 客户端连接：尚未连接');
    const claim = await this.deps.protocolStore.claimTurn({
      sessionKey: session.sessionKey,
      scope: {
        tenantId: this.principal.tenantId,
        workspaceId: this.principal.workspaceId,
        ownerSubjectKind: this.principal.kind,
        ownerSubjectId: this.principal.id
      },
      connectionId: this.record.connectionId,
      role: 'client',
      idempotencyKey: input.turnKey,
      promptDigest: digest,
      promptText: input.promptText,
      now: this.now()
    });
    if (claim.outcome === 'missing' || claim.outcome === 'scope-mismatch')
      throw new Error(`未知的出站会话 ${input.sessionId}`);
    if (claim.outcome === 'busy')
      throw new Error(
        `会话 ${input.sessionId} 已有进行中的回合（${claim.openTurn.idempotencyKey}）`
      );
    const turn = claim.record;
    session.activeTurnId = turn.turnId;
    const send = await this.deps.protocolStore.claimOutboundSend({
      turnId: turn.turnId,
      now: this.now()
    });
    if (send.outcome === 'missing') throw new Error('回合在发送认领前消失');
    if (send.outcome === 'already-sent') {
      // Another replica won the send claim: wait for the authoritative record.
      return {
        turnId: turn.turnId,
        turnSeq: turn.turnSeq,
        duplicate: true,
        updates: () => session.queue.next(),
        result: this.awaitTurnResult(turn)
      };
    }
    const result = this.dispatchPrompt(session, turn, input);
    return {
      turnId: turn.turnId,
      turnSeq: turn.turnSeq,
      duplicate: false,
      updates: () => session.queue.next(),
      result
    };
  }

  /** Sends the prompt request and settles the turn from the remote outcome. */
  private async dispatchPrompt(
    session: OutboundSessionState,
    turn: AcpTurnRecord,
    input: { promptText: string; cancellationSignal?: AbortSignal }
  ): Promise<{ stopReason: AcpStopReason; outputText: string }> {
    const sdk = this.sdk;
    if (!sdk) {
      await this.markTurnUnknown(turn, 'process-exit', '连接在发送前已关闭');
      throw new Error('acp 客户端连接：尚未连接');
    }
    session.assistantText = '';
    session.assistantBytes = 0;
    const timeoutMs = this.deps.config.requestTimeoutMs ?? ACP_TRANSPORT_DEFAULTS.requestTimeoutMs;
    const cancel = new AbortController();
    const composite = AbortSignal.any([
      cancel.signal,
      ...(input.cancellationSignal ? [input.cancellationSignal] : [])
    ]);
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // Cooperative cancel first ($/cancel_request); after the grace window
      // the deadline below rejects and the catch path declares the outcome
      // unknown and tears the process tree down. Without this race a hanging
      // peer would leave the request promise pending forever.
      cancel.abort();
    }, timeoutMs);
    const graceMs = this.deps.config.cancelGraceMs ?? ACP_TRANSPORT_DEFAULTS.cancelGraceMs;
    const deadline = new Promise<never>((_, reject) => {
      const escalate = () => {
        setTimeout(() => {
          if (!settled)
            reject(new Error(`acp 回合在 ${timeoutMs}ms 后超时（另加 ${graceMs}ms 宽限期）`));
        }, graceMs);
      };
      if (cancel.signal.aborted) escalate();
      else cancel.signal.addEventListener('abort', escalate, { once: true });
    });
    try {
      const response: PromptResponse = await Promise.race([
        sdk.agent.request(
          methods.agent.session.prompt,
          {
            sessionId: session.sessionId,
            prompt: [{ type: 'text', text: input.promptText }]
          },
          { cancellationSignal: composite }
        ),
        deadline
      ]);
      settled = true;
      clearTimeout(timer);
      const stopReason: AcpStopReason =
        response.stopReason === 'end_turn' || response.stopReason === 'cancelled'
          ? response.stopReason
          : response.stopReason === 'max_turn_requests' || response.stopReason === 'max_tokens'
            ? 'max_tokens'
            : 'refusal';
      const outputText = session.assistantText;
      await this.deps.protocolStore.updateTurn({
        turnId: turn.turnId,
        state:
          stopReason === 'cancelled'
            ? 'cancelled'
            : stopReason === 'end_turn'
              ? 'succeeded'
              : 'failed',
        stopReason,
        outputText: outputText.length > 0 ? outputText : null,
        now: this.now()
      });
      session.activeTurnId = null;
      // Allow-once ends with the turn: the workspace grant is revoked NOW,
      // before the caller sees the settled result.
      await this.revokeWorkspaceTurn(turn.turnId, 'turn-settled');
      return { stopReason, outputText };
    } catch (error) {
      clearTimeout(timer);
      if (session.activeTurnId === turn.turnId) session.activeTurnId = null;
      if (this.markedClosed) {
        await this.markTurnUnknown(turn, await this.lossClass(), `连接丢失：${errorText(error)}`);
      } else if (timedOut) {
        // The deadline already waited out the grace window; if the peer
        // answered in that window the store says so, otherwise the outcome is
        // honestly unknown and the process tree comes down.
        const settledNow = await this.deps.protocolStore.getTurn(turn.turnId);
        if (settledNow && isTerminalTurnState(settledNow.state)) {
          await this.revokeWorkspaceTurn(turn.turnId, 'turn-ended');
          return {
            stopReason: settledNow.stopReason ?? 'refusal',
            outputText: settledNow.outputText ?? ''
          };
        }
        await this.markTurnUnknown(turn, 'timeout', '请求超时；远端结果未知');
        await this.close('turn-timeout');
      } else {
        // Stream broke mid-turn with no terminal response: unknown outcome,
        // persisted honestly, never re-sent.
        await this.markTurnUnknown(turn, await this.lossClass(), errorText(error));
      }
      // The turn is over either way — its workspace grant goes with it.
      await this.revokeWorkspaceTurn(turn.turnId, 'turn-ended');
      throw error;
    }
  }

  private async markTurnUnknown(
    turn: AcpTurnRecord,
    reason: 'stream-break' | 'process-exit' | 'timeout',
    detail: string
  ): Promise<void> {
    await this.deps.protocolStore.updateTurn({
      turnId: turn.turnId,
      state: 'unknown',
      unknownReason: reason,
      failureDetail: detail,
      now: this.now()
    });
    this.deps.observe?.observe({ kind: 'unknown-outcome', turnId: turn.turnId, reason });
  }

  /** Waits for a turn already in flight (duplicate send claim / duplicate key). */
  private async awaitTurnResult(
    turn: AcpTurnRecord
  ): Promise<{ stopReason: AcpStopReason; outputText: string }> {
    for (;;) {
      const fresh = await this.deps.protocolStore.getTurn(turn.turnId);
      if (fresh && isTerminalTurnState(fresh.state)) {
        if (fresh.state === 'unknown')
          throw new Error(`回合 ${turn.turnId} 以未知远端结果结束（${fresh.unknownReason}）`);
        return { stopReason: fresh.stopReason ?? 'refusal', outputText: fresh.outputText ?? '' };
      }
      try {
        await sleep(25, this.closeSignal.signal);
      } catch {
        throw new Error('等待回合结果时连接已关闭');
      }
    }
  }

  /**
   * Notifies session/cancel to the remote agent. Remote terminal state and
   * LOCAL request cancellation stay separate: this only DELIVERS the cancel;
   * the turn settles from the remote response (or transport loss).
   */
  async cancel(sessionId: string): Promise<void> {
    const sdk = this.sdk;
    if (!sdk) return;
    let decision;
    try {
      decision = await this.deps.authorization.authorize(this.principal, {
        kind: 'outbound-cancel',
        peerId: this.peer.peerId
      });
    } catch {
      return;
    }
    if (!decision.allowed) return;
    try {
      await sdk.agent.notify(methods.agent.session.cancel, { sessionId });
    } catch {
      /* connection already gone; transport-loss handling owns the turn */
    }
  }

  // ---- inbound peer traffic -------------------------------------------------

  private async onSessionUpdate(params: SessionNotification): Promise<void> {
    const session = this.sessions.get(params.sessionId);
    if (!session) return; // unknown session: not ours, ignore
    const update = params.update;
    if (update.sessionUpdate === 'config_option_update') {
      try {
        await this.observeConfiguration(
          session,
          configurationOptions(update.configOptions),
          'notification'
        );
      } catch {
        session.configRevision++;
        session.configKnown = false;
        await this.deps.protocolStore.appendConfiguration({
          sessionKey: session.sessionKey,
          connectionId: this.connectionId,
          kind: 'unknown',
          source: 'notification',
          requestId: null,
          configId: null,
          requestedValue: null,
          options: null,
          matchesRequest: null,
          reason: 'invalid_configuration_observation',
          now: this.now()
        });
      }
      return;
    }
    if (
      session.activeTurnId !== null &&
      update.sessionUpdate === 'agent_message_chunk' &&
      update.content.type === 'text'
    ) {
      session.assistantBytes += Buffer.byteLength(update.content.text);
      if (session.assistantBytes > (this.deps.config.maxOutputBytes ?? 1024 * 1024)) {
        await this.close('agent-output-limit');
        return;
      }
      session.assistantText += update.content.text;
    }
    await session.queue.push(params);
  }

  private async onRequestPermission(
    params: RequestPermissionRequest,
    signal: AbortSignal
  ): Promise<RequestPermissionResponse> {
    const normalized = permissionOptionsOf(params);
    if (!normalized.ok)
      throw RequestError.invalidParams({ reason: normalized.reason }, normalized.reason);
    const session = this.sessions.get(params.sessionId);
    const turnId = session?.activeTurnId ?? null;
    const record = await this.deps.protocolStore.recordPermissionRequest({
      role: 'client',
      connectionId: this.record.connectionId,
      peerId: this.peer.peerId,
      sessionId: params.sessionId,
      turnId,
      toolCallId: params.toolCall.toolCallId,
      options: normalized.options,
      now: this.now()
    });
    let decision;
    if (!this.deps.permissions) {
      // No business decision port: DEFAULT DENY, always.
      decision = defaultDenyDecision(normalized.options);
      reportPermissionOutcome(this.deps.observe ?? null, record.requestId, 'default-deny', null);
    } else {
      try {
        const portDecision = await Promise.race([
          this.deps.permissions.decide({
            peerId: this.peer.peerId,
            connectionId: this.record.connectionId,
            sessionId: params.sessionId,
            turnId,
            toolCall: {
              toolCallId: params.toolCall.toolCallId,
              title: params.toolCall.title ?? null,
              kind: params.toolCall.kind ?? null,
              rawInput: params.toolCall.rawInput ?? null
            },
            options: normalized.options
          }),
          new Promise<never>((_, reject) => {
            const onLost = () => reject(new Error('关闭先于权限决策完成'));
            if (this.closeSignal.signal.aborted || signal.aborted) onLost();
            else {
              this.closeSignal.signal.addEventListener('abort', onLost, { once: true });
              signal.addEventListener('abort', onLost, { once: true });
            }
          })
        ]);
        // The decision MUST select an option from THIS request's set; an
        // out-of-set selection (or a throwing port) is a deny, never a widen.
        decision = resolvePermissionDecision(portDecision, normalized.options);
      } catch {
        decision = defaultDenyDecision(normalized.options);
      }
    }
    const late = this.markedClosed || (turnId !== null && (await this.isTurnGone(turnId)));
    const settledOutcome = await this.deps.protocolStore.settlePermissionRequest({
      requestId: record.requestId,
      outcome: decision.outcome === 'selected' ? 'selected' : 'cancelled',
      selectedOptionId: decision.outcome === 'selected' ? decision.optionId : null,
      late,
      now: this.now()
    });
    if (settledOutcome.outcome === 'late' || late) {
      reportPermissionOutcome(this.deps.observe ?? null, record.requestId, 'late', null);
      // A late decision cannot authorize anything: respond cancelled.
      return { outcome: { outcome: 'cancelled' } };
    }
    reportPermissionOutcome(
      this.deps.observe ?? null,
      record.requestId,
      decision.outcome === 'selected' ? 'selected' : 'cancelled',
      decision.outcome === 'selected' ? decision.optionId : null
    );
    return decision.outcome === 'selected'
      ? { outcome: { outcome: 'selected', optionId: decision.optionId } }
      : { outcome: { outcome: 'cancelled' } };
  }

  private async isTurnGone(turnId: string): Promise<boolean> {
    const turn = await this.deps.protocolStore.getTurn(turnId);
    return !turn || isTerminalTurnState(turn.state);
  }

  // ---- lifecycle ------------------------------------------------------------

  /**
   * Authoritative loss class: stdout EOF and the child 'exit' event fire in
   * racy order, so a confirmed process-tree exit — the stronger fact — gets
   * a short bounded settle before a loss is declared a bare stream break.
   */
  private async lossClass(): Promise<'process-exit' | 'stream-break'> {
    if (this.childExit !== null) return 'process-exit';
    await Promise.race([this.child.exit.then(() => undefined), sleep(50, undefined)]);
    return this.childExit !== null ? 'process-exit' : 'stream-break';
  }

  /** Transport lost mid-flight: open turns become UNKNOWN; facts persist. */
  private async onTransportLost(reason: string): Promise<void> {
    if (this.markedClosed) return;
    this.deps.observe?.observe({
      kind: 'stream-error',
      connectionId: this.record.connectionId,
      detail: reason
    });
    const lossClass = await this.lossClass();
    for (const session of this.sessions.values()) {
      if (!session.activeTurnId) continue;
      const turn = await this.deps.protocolStore.getTurn(session.activeTurnId);
      if (turn && !isTerminalTurnState(turn.state))
        await this.markTurnUnknown(turn, lossClass, `传输丢失：${reason}`);
      session.activeTurnId = null;
    }
    await this.revokeAllWorkspaceTurns('transport-lost');
    for (const session of this.sessions.values()) session.queue.fail(new Error(reason));
    await this.markClosed(reason);
  }

  /** Closes queues with a terminal marker so consumers see end-of-stream. */
  private endQueues(): void {
    for (const session of this.sessions.values()) session.queue.close();
  }

  /**
   * Host-initiated close: stop admission, settle pending permission waits
   * (cancelled), abort the owned child process TREE, confirm exit, close
   * streams. Borrowed stores are not touched. Idempotent.
   */
  async close(reason: string): Promise<void> {
    if (!this.markedClosed) {
      this.closeSignal.abort(new Error(`正在关闭：${reason}`));
    }
    await this.markClosed(reason);
  }

  async markClosed(reason: string): Promise<void> {
    if (this.closingPromise) return this.closingPromise;
    this.markedClosed = true;
    this.closingPromise = (async () => {
      this.closeSignal.abort(new Error(`已关闭：${reason}`));
      this.endQueues();
      await this.revokeAllWorkspaceTurns('connection-closed');
      try {
        this.sdk?.close();
      } catch {
        /* already closed */
      }
      this.sdk = null;
      // Owned process tree: abort and CONFIRM exit.
      await this.child.killTree();
      await this.deps.protocolStore.closeConnection({
        connectionId: this.record.connectionId,
        now: this.now()
      });
      this.role.forget(this);
      this.deps.observe?.observe({
        kind: 'connection-close',
        connectionId: this.record.connectionId,
        role: 'client',
        reason
      });
    })();
    return this.closingPromise;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
