import { randomUUID } from 'node:crypto';
import { defaultMcpProfile, mcpConnectionProfiles } from '@keeco/contracts';
import {
  Client,
  InsufficientScopeError,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  UnsupportedProtocolVersionError,
  isInputRequiredResult,
  withInputRequired,
  type Transport,
  type InputResponses
} from '@modelcontextprotocol/client';
import { CallToolResultSchema, ElicitResultSchema } from '@modelcontextprotocol/core';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv';
import type { McpIntent, McpIntentStore } from './store.js';
import { McpPinnedHttp, McpStdioTransport } from './transport.js';
import { boundedMcpLabel } from './mcp-label.js';
import {
  DEFAULT_MCP_LIMITS,
  McpBoundaryError,
  capabilityId,
  checkedJson,
  digest,
  redact,
  scopeOf,
  type ApprovedMcpConnection,
  type InvocationContext,
  type Json,
  type McpAuthority,
  type McpConnectionInfo,
  type McpCredentials,
  type McpInputDecisionPort,
  type McpLimits,
  type McpOperation,
  type McpProcessHost,
  type McpResource,
  type McpResourceContents,
  type McpResourceTemplate,
  type McpTool
} from './types.js';

import {
  MCP_OPERATION_KEY,
  mcpOperationDeclaration,
  validateMcpOperationCatalog,
  mcpOperationReference
} from './business-operation.js';

function connectionError(cause: unknown): McpBoundaryError | undefined {
  const visited = new Set<Error>();
  while (cause instanceof Error && !visited.has(cause)) {
    if (cause instanceof McpBoundaryError) return cause;
    if (cause instanceof UnsupportedProtocolVersionError)
      return new McpBoundaryError('version_mismatch');
    if (cause instanceof UnauthorizedError)
      return new McpBoundaryError('mcp_authentication_failed');
    if (cause instanceof InsufficientScopeError) return new McpBoundaryError('mcp_access_denied');
    if (cause instanceof SdkHttpError) {
      if (cause.status === 401) return new McpBoundaryError('mcp_authentication_failed');
      if (cause.status === 403) return new McpBoundaryError('mcp_access_denied');
      if (cause.status === 404 || cause.status === 405)
        return new McpBoundaryError('mcp_endpoint_invalid');
      if (cause.status >= 500) return new McpBoundaryError('mcp_service_unavailable');
    }
    visited.add(cause);
    cause = cause.cause;
  }
}

export interface McpRuntimeDeps {
  readonly authority: McpAuthority;
  readonly credentials: McpCredentials;
  readonly store: McpIntentStore;
  readonly host?: McpProcessHost;
  readonly decisions?: McpInputDecisionPort;
  readonly limits?: Partial<McpLimits>;
  /** Records verified handshake facts under the resource owner's existing fences. */
  readonly onConnection?: (info: McpConnectionInfo) => Promise<void>;
}
export interface McpCall {
  readonly invocation: InvocationContext;
  readonly connectionId: string;
  readonly toolName: string;
  readonly arguments: Record<string, unknown>;
  readonly signal?: AbortSignal;
  /** Ephemeral host-owned transport context. Never model arguments or persisted intent data. */
  readonly hostMetadata?: Readonly<Record<string, Json>>;
  /** From this point, a missing durable result is not proof of a refusal. */
  readonly onDispatch?: () => void;
  /** A synchronous notification consumer; throwing or exceeding the cap fails the call closed. */
  readonly onProgress?: (progress: Json) => void;
  /**
   * Observed-catalog notification: invoked once per call with the
   * server's freshly listed catalog BEFORE the tool lookup, so the
   * projection authority (InstalledMcpOwner) reconciles the served tool set
   * from what the server actually exposes right now. May be async; awaited
   * before dispatch. An implementation that cannot record its projection
   * throws — the call fails closed rather than executing against a catalog
   * it refused to acknowledge.
   */
  readonly onCatalog?: (tools: readonly McpTool[]) => void | Promise<void>;
}
export interface McpCallOutcome {
  readonly replay: boolean;
  readonly record: McpIntent;
}
/**
 * One tools/call over a HELD session (WP09 stateful owner): same admission
 * (invocation identity), same catalog reconciliation and result limits as the
 * per-call mode — only the transport lifetime differs.
 */
export interface McpStatefulCall extends Pick<McpCall, 'hostMetadata' | 'onDispatch'> {
  readonly invocation: InvocationContext;
  readonly toolName: string;
  readonly arguments: Record<string, unknown>;
  readonly signal?: AbortSignal;
  /** A synchronous notification consumer; throwing or exceeding the cap fails the call closed. */
  readonly onProgress?: (progress: Json) => void;
  /** Observed-catalog notification, identical to the per-call hook. */
  readonly onCatalog?: (tools: readonly McpTool[]) => void | Promise<void>;
}
/**
 * A stateful MCP connection held by a resource owner: one
 * transport (and, for stdio, one host-owned child) stays open across calls.
 * Authority re-checks run on EVERY message through the transport seam, each
 * call keeps its per-call intent idempotency, and close() confirms cleanup
 * with the same discipline as the per-call mode. The DEFAULT generic MCP path
 * stays per-call — this interface exists for owners that need a long-lived
 * connection (the browser-use MCP driver provider), and nothing about it
 * changes connection approval or budget semantics.
 */
export interface McpStatefulSession {
  /** tools/list over the held connection (approval scope: 'list'). */
  listTools(invocation: InvocationContext, signal?: AbortSignal): Promise<McpTool[]>;
  /** resources/list over the held connection (approval scope: 'list'). */
  listResources(invocation: InvocationContext, signal?: AbortSignal): Promise<McpResource[]>;
  /** resources/templates/list over the held connection (approval scope: 'list'). */
  listResourceTemplates(
    invocation: InvocationContext,
    signal?: AbortSignal
  ): Promise<McpResourceTemplate[]>;
  /**
   * resources/read over the held connection (approval scope: 'call'): a remote
   * read is an external operation, not local discovery.
   */
  readResource(
    invocation: InvocationContext,
    uri: string,
    signal?: AbortSignal
  ): Promise<McpResourceContents[]>;
  /**
   * One tools/call over the held connection (approval scope: 'call').
   * Calls are serialized per session — MCP stdio servers are request/response
   * pipes and the approval scope must be unambiguous; a concurrent call
   * refuses with `session_busy` rather than interleaving scopes.
   */
  call(input: McpStatefulCall): Promise<McpCallOutcome>;
  /**
   * Owner release: confirms the transport (and stdio child) closed — the
   * same cleanup confirmation as a per-call session close.
   */
  close(): Promise<void>;
}
interface Session {
  readonly client: Client;
  readonly secrets: Set<string>;
  close(): Promise<void>;
}
interface BorrowedSession {
  session: Session;
  release(reusable: boolean): Promise<void>;
}
type BorrowSession = (
  invocation: InvocationContext,
  approved: ApprovedMcpConnection,
  scope: ApprovalScope,
  signal: AbortSignal
) => Promise<BorrowedSession | undefined>;
/**
 * What every message send re-approves against. Per-call sessions fix one
 * scope for their lifetime; a stateful session's scope moves with the call
 * currently in flight (connect → list/call), so the approve seam always names
 * the operation actually being performed.
 */
interface ApprovalScope {
  readonly signal?: AbortSignal;
  readonly invocation?: InvocationContext;
  readonly operation: McpOperation;
  readonly toolName?: string;
  /** Intent record of the call in flight (elicitation decisions). */
  readonly intentId?: string;
}
/** A bounded admission gate. Queued operations are rejected on close, active operations drained. */
class Gate {
  private active = 0;
  private closed = false;
  private readonly waiting: { resolve: () => void; reject: (error: Error) => void }[] = [];
  constructor(
    private readonly maxActive: number,
    private readonly maxQueued: number
  ) {}
  async enter(signal: AbortSignal) {
    if (signal.aborted) throw new McpBoundaryError('canceled');
    if (this.closed) throw new McpBoundaryError('closed');
    if (this.active < this.maxActive) {
      this.active++;
      return;
    }
    if (this.waiting.length >= this.maxQueued) throw new McpBoundaryError('queue_limit');
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        const index = this.waiting.indexOf(waiter);
        if (index >= 0) this.waiting.splice(index, 1);
        waiter.reject(new McpBoundaryError('canceled'));
      };
      const waiter = {
        resolve: () => {
          signal.removeEventListener('abort', abort);
          resolve();
        },
        reject: (error: Error) => {
          signal.removeEventListener('abort', abort);
          reject(error);
        }
      };
      this.waiting.push(waiter);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
  }
  leave() {
    const waiter = this.waiting.shift();
    if (waiter) waiter.resolve();
    else this.active--;
  }
  close() {
    this.closed = true;
    for (const waiter of this.waiting.splice(0)) waiter.reject(new McpBoundaryError('closed'));
  }
}
async function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void operation.catch(() => undefined);
    throw new McpBoundaryError('canceled');
  }
  let listener: () => void = () => undefined;
  const aborted = new Promise<never>((_, reject) => {
    listener = () => reject(new McpBoundaryError('canceled'));
    signal.addEventListener('abort', listener, { once: true });
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    signal.removeEventListener('abort', listener);
  }
}
export class McpClientRuntime {
  private readonly limits: McpLimits;
  private readonly gate: Gate;
  private readonly connections: Gate;
  private readonly stop = new AbortController();
  private readonly active = new Set<Promise<unknown>>();
  private readonly sessions = new Set<Session>();
  private scopedConnections = 0;
  private readonly lateOwned = new Set<Promise<void>>();
  private readonly validators = new AjvJsonSchemaValidator();
  private closing: Promise<void> | undefined;
  private cleanupFailed = false;
  constructor(private readonly deps: McpRuntimeDeps) {
    this.limits = { ...DEFAULT_MCP_LIMITS, ...deps.limits };
    for (const value of Object.values(this.limits))
      if (!Number.isSafeInteger(value) || value < 1 || value > 10_000_000)
        throw new McpBoundaryError('invalid_limits');
    this.gate = new Gate(
      Math.min(this.limits.maxActive, this.limits.maxConnections),
      this.limits.maxQueued
    );
    this.connections = new Gate(this.limits.maxConnections, this.limits.maxQueued);
  }
  private track<T>(
    work: (signal: AbortSignal) => Promise<T>,
    callerSignal?: AbortSignal
  ): Promise<T> {
    if (this.stop.signal.aborted) return Promise.reject(new McpBoundaryError('closed'));
    const signal = AbortSignal.any([
      this.stop.signal,
      ...(callerSignal ? [callerSignal] : []),
      AbortSignal.timeout(this.limits.timeoutMs)
    ]);
    const promise = (async () => {
      await this.gate.enter(signal);
      try {
        return await work(signal);
      } finally {
        this.gate.leave();
      }
    })();
    this.active.add(promise);
    void promise.finally(() => this.active.delete(promise)).catch(() => undefined);
    return promise;
  }
  private async confirmCleanup<T>(operation: Promise<T>): Promise<T> {
    try {
      return await abortable(operation, AbortSignal.timeout(this.limits.closeTimeoutMs));
    } catch {
      this.cleanupFailed = true;
      throw new McpBoundaryError('cleanup_unconfirmed');
    }
  }
  private async approve(
    invocation: InvocationContext,
    connectionId: string,
    operation: McpOperation,
    toolName?: string,
    expected?: ApprovedMcpConnection,
    signal: AbortSignal = this.stop.signal
  ) {
    if (
      !invocation.runId ||
      !invocation.callId ||
      !invocation.attemptId ||
      !Number.isSafeInteger(invocation.generation) ||
      invocation.generation < 1 ||
      scopeOf(invocation).some((part) => !part)
    )
      throw new McpBoundaryError('invalid_invocation');
    if (signal.aborted) throw new McpBoundaryError('canceled');
    if (invocation.tool?.application) throw new McpBoundaryError('invalid_application_reference');
    let approved: ApprovedMcpConnection | null;
    try {
      approved = await abortable(
        this.deps.authority.authorize({
          signal,
          invocation,
          connectionId,
          operation,
          ...(toolName === undefined ? {} : { toolName })
        }),
        signal
      );
    } catch (error) {
      if (error instanceof McpBoundaryError) throw error;
      throw new McpBoundaryError('authority_unavailable');
    }
    const installationId = invocation.tool?.plugin?.installationId;
    if (
      !approved ||
      approved.id !== connectionId ||
      !approved.revision ||
      installationId !== approved.installationId
    )
      throw new McpBoundaryError('not_authorized');
    if (approved.profile !== undefined && !mcpConnectionProfiles.includes(approved.profile))
      throw new McpBoundaryError('unsupported_profile');
    if (expected && digest(expected) !== digest(approved))
      throw new McpBoundaryError('connection_changed');
    return structuredClone(approved);
  }
  private async open(
    invocation: InvocationContext,
    approved: ApprovedMcpConnection,
    scope: () => ApprovalScope,
    signal: AbortSignal,
    onToolsChanged?: () => void,
    keepAlive = false
  ): Promise<Session> {
    await this.connections.enter(signal);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.connections.leave();
    };
    try {
      return await this.connectSession(
        invocation,
        approved,
        scope,
        signal,
        release,
        onToolsChanged,
        keepAlive
      );
    } catch (error) {
      release();
      throw error;
    }
  }
  private async connectSession(
    invocation: InvocationContext,
    approved: ApprovedMcpConnection,
    scope: () => ApprovalScope,
    signal: AbortSignal,
    release: () => void,
    onToolsChanged?: () => void,
    keepAlive = false
  ): Promise<Session> {
    const secrets = new Set<string>();
    let environment: Readonly<Record<string, string>> = {};
    // The per-request refresh runs inside the pinned fetch, so the SDK only sees a
    // failed connect; remember the boundary cause so the refusal names it precisely.
    let refreshFailure: McpBoundaryError | undefined;
    const refresh = async () => {
      try {
        return await refreshLease();
      } catch (error) {
        refreshFailure = error instanceof McpBoundaryError ? error : undefined;
        throw error;
      }
    };
    const refreshLease = async () => {
      const { operation, toolName, invocation: active = invocation } = scope();
      await this.approve(active, approved.id, operation, toolName, approved, signal);
      let lease;
      try {
        lease = await abortable(
          this.deps.credentials.resolve({ invocation: active, connection: approved, signal }),
          signal
        );
      } catch {
        throw new McpBoundaryError('credentials_unavailable');
      }
      checkedJson(
        {
          headers: lease.headers,
          environment: lease.environment ?? {},
          sensitiveValues: lease.sensitiveValues
        },
        this.limits.maxFrameBytes
      );
      if (approved.oauth && (!lease.oauth || digest(lease.oauth) !== digest(approved.oauth)))
        throw new McpBoundaryError('oauth_binding_mismatch');
      for (const secret of [
        ...lease.sensitiveValues,
        ...Object.values(lease.headers),
        ...Object.values(lease.environment ?? {})
      ])
        if (secret) secrets.add(secret);
      if (secrets.size > 64) throw new McpBoundaryError('credential_rotation_limit');
      for (const name of Object.keys(lease.headers))
        if (!['authorization', 'x-api-key'].includes(name.toLowerCase()))
          throw new McpBoundaryError('credential_header_forbidden');
      environment = lease.environment ?? {};
      return lease.headers;
    };
    await this.approve(invocation, approved.id, 'connect', scope().toolName, approved, signal);
    const profile = approved.profile ?? defaultMcpProfile;
    const client = new Client(
      { name: 'keeco', version: '0.1.0' },
      {
        ...(profile !== 'auto' ? { supportedProtocolVersions: [profile] } : {}),
        versionNegotiation: {
          mode:
            profile === 'auto' ? 'auto' : profile === '2026-07-28' ? { pin: profile } : 'legacy',
          probe: {
            maxRetries: 0,
            // Leave time for legacy initialize when an older stdio server ignores discovery.
            timeoutMs:
              profile === 'auto' && approved.transport.kind === 'stdio'
                ? Math.max(1, Math.min(1000, Math.floor(this.limits.timeoutMs / 3)))
                : this.limits.timeoutMs
          }
        },
        inputRequired: { autoFulfill: false, maxRounds: this.limits.maxInputRounds },
        capabilities: this.deps.decisions ? { elicitation: { form: {} } } : {},
        enforceStrictCapabilities: true,
        ...(onToolsChanged
          ? {
              listChanged: {
                tools: { autoRefresh: false, debounceMs: 100, onChanged: onToolsChanged }
              }
            }
          : {}),
        listMaxPages: this.limits.maxPages
      }
    );
    let legacyInputs = 0;
    if (this.deps.decisions)
      client.setRequestHandler('elicitation/create', async (request) => {
        const current = scope();
        const active = current.invocation ?? invocation;
        if (
          !current.intentId ||
          signal.aborted ||
          request.params.mode === 'url' ||
          ++legacyInputs > this.limits.maxInputRequests
        )
          return { action: 'decline' };
        await this.approve(active, approved.id, 'input', current.toolName, approved, signal);
        const nonce = randomUUID();
        const decision = await abortable(
          this.deps.decisions!.decide({
            invocation: active,
            connectionId: approved.id,
            intentId: current.intentId,
            round: legacyInputs - 1,
            nonce,
            request: checkedJson(request, this.limits.maxFrameBytes),
            signal
          }),
          signal
        );
        if (signal.aborted || decision.nonce !== nonce)
          throw new McpBoundaryError('stale_input_decision');
        await this.approve(active, approved.id, 'input', current.toolName, approved, signal);
        const schema: Record<string, unknown> = request.params.requestedSchema;
        if (
          decision.action === 'accept' &&
          (!decision.content || !this.validators.getValidator(schema)(decision.content).valid)
        )
          throw new McpBoundaryError('invalid_input_decision');
        return ElicitResultSchema.parse({
          action: decision.action,
          ...(decision.action === 'accept' ? { content: decision.content } : {})
        });
      });
    let transport: Transport;
    let http: McpPinnedHttp | undefined;
    if (approved.transport.kind === 'stdio') {
      if (!this.deps.host) throw new McpBoundaryError('isolated_host_missing');
      await refresh();
      const opening = this.deps.host.open({
        invocation,
        connection: approved,
        environment,
        signal
      });
      let owned;
      try {
        owned = await abortable(opening, signal);
      } catch (error) {
        // A late host may still return an owned child. Keep cleanup attached even
        // after the caller times out; never turn a canceled open into an orphan.
        const cleanup = opening.then(
          async (child) => {
            await child.close();
            await child.exited;
          },
          () => undefined
        );
        this.lateOwned.add(cleanup);
        void cleanup.then(
          () => this.lateOwned.delete(cleanup),
          () => {
            this.cleanupFailed = true;
            this.lateOwned.delete(cleanup);
          }
        );
        throw error;
      }
      transport = new McpStdioTransport(owned, this.limits.maxFrameBytes);
    } else {
      http = new McpPinnedHttp(approved.transport, this.limits, refresh, signal, keepAlive);
      transport = new StreamableHTTPClientTransport(new URL(approved.transport.url), {
        fetch: http.fetch,
        ...(profile !== 'auto' ? { protocolVersion: profile } : {}),
        onInsufficientScope: 'throw',
        reconnectionOptions: {
          maxRetries: 0,
          maxReconnectionDelay: 1,
          initialReconnectionDelay: 1,
          reconnectionDelayGrowFactor: 1
        }
      });
    }
    const underlyingSend = transport.send.bind(transport);
    transport.send = async (message, options) => {
      // Cancellation only reduces this already-owned session's work. Requiring
      // an un-aborted admission signal here would suppress the SDK notification.
      if ('method' in message && message.method === 'notifications/cancelled') {
        await underlyingSend(message, options);
        return;
      }
      const current = scope();
      await this.approve(
        current.invocation ?? invocation,
        approved.id,
        current.operation,
        current.toolName,
        approved,
        signal
      );
      if (
        current.intentId &&
        'method' in message &&
        message.method === 'tools/call' &&
        'id' in message
      )
        await this.deps.store.noteRequest(current.intentId, message.id);
      await underlyingSend(message, options);
    };
    let closing: Promise<void> | undefined;
    const session: Session = {
      client,
      secrets,
      close: () =>
        (closing ??= this.confirmCleanup(
          (async () => {
            // Close network first to release hanging bodies; SDK then rejects pending requests.
            const results = await Promise.allSettled([
              http?.close(),
              client.close(),
              transport.close()
            ]);
            this.sessions.delete(session);
            if (results.some((result) => result.status === 'rejected')) {
              this.cleanupFailed = true;
              throw new McpBoundaryError('cleanup_failed');
            }
          })()
        ).finally(release))
    };
    this.sessions.add(session);
    try {
      await client.connect(transport, { signal, timeout: this.limits.timeoutMs });
      if (
        approved.expectedServerName &&
        client.getServerVersion()?.name?.toLowerCase() !== approved.expectedServerName
      )
        throw new McpBoundaryError('server_identity_mismatch');
      if (
        profile !== 'auto' &&
        (client.getNegotiatedProtocolVersion() !== profile ||
          client.getProtocolEra() !== (profile === '2026-07-28' ? 'modern' : 'legacy'))
      )
        throw new McpBoundaryError('version_mismatch');
      const protocolVersion = client.getNegotiatedProtocolVersion();
      const server = client.getServerVersion();
      if (!protocolVersion || !server) throw new McpBoundaryError('connect_failed');
      await this.deps.onConnection?.({
        protocolVersion,
        server: {
          name: boundedMcpLabel(String(redact(server.name, [...secrets])), 160),
          version: boundedMcpLabel(String(redact(server.version, [...secrets])), 64)
        },
        connectedAt: new Date().toISOString()
      });
      return session;
    } catch (error) {
      await session.close();
      throw connectionError(error) ?? refreshFailure ?? new McpBoundaryError('connect_failed');
    }
  }
  private async tools(
    session: Session,
    approved: ApprovedMcpConnection,
    invocation: InvocationContext,
    signal: AbortSignal
  ): Promise<McpTool[]> {
    const all: McpTool[] = [];
    const cursors = new Set<string>();
    const names = new Set<string>();
    let cursor = '';
    for (let page = 0; page < this.limits.maxPages; page++) {
      await this.approve(invocation, approved.id, 'list', undefined, approved, signal);
      const result = await session.client
        .listTools({ cursor }, { signal, timeout: this.limits.timeoutMs, cacheMode: 'refresh' })
        .catch((error: unknown) => {
          throw connectionError(error) ?? error;
        });
      const catalog = checkedJson(result, this.limits.maxResultBytes);
      if (digest(catalog) !== digest(redact(catalog, [...session.secrets])))
        throw new McpBoundaryError('credential_in_catalog');
      for (const tool of result.tools) {
        if (names.has(tool.name)) throw new McpBoundaryError('duplicate_tool');
        names.add(tool.name);
        all.push({
          name: tool.name,
          capabilityId: capabilityId(approved.id, tool.name),
          description: tool.description ?? '',
          inputSchema: tool.inputSchema,
          ...mcpOperationDeclaration(tool),
          ...(tool.annotations
            ? { annotations: { readOnlyHint: tool.annotations.readOnlyHint === true } }
            : {}),
          ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {})
        });
        if (all.length > this.limits.maxTools) throw new McpBoundaryError('tool_limit');
      }
      if (!result.nextCursor) {
        validateMcpOperationCatalog(all);
        return all;
      }
      if (cursors.has(result.nextCursor)) throw new McpBoundaryError('pagination_cycle');
      cursors.add(result.nextCursor);
      cursor = result.nextCursor;
    }
    throw new McpBoundaryError('page_limit');
  }
  /** resources/list: same bounded, credential-checked walk as the tool catalog. */
  private async resources(
    session: Session,
    approved: ApprovedMcpConnection,
    invocation: InvocationContext,
    signal: AbortSignal
  ): Promise<McpResource[]> {
    const all: McpResource[] = [];
    const cursors = new Set<string>();
    const uris = new Set<string>();
    let cursor = '';
    for (let page = 0; page < this.limits.maxPages; page++) {
      await this.approve(invocation, approved.id, 'list', undefined, approved, signal);
      const result = await session.client.listResources(
        { cursor },
        { signal, timeout: this.limits.timeoutMs, cacheMode: 'refresh' }
      );
      const catalog = checkedJson(result, this.limits.maxResultBytes);
      if (digest(catalog) !== digest(redact(catalog, [...session.secrets])))
        throw new McpBoundaryError('credential_in_catalog');
      for (const resource of result.resources) {
        if (uris.has(resource.uri)) throw new McpBoundaryError('duplicate_resource');
        uris.add(resource.uri);
        all.push({
          uri: resource.uri,
          name: resource.name ?? '',
          description: resource.description ?? '',
          ...(resource.mimeType ? { mimeType: resource.mimeType } : {})
        });
        if (all.length > this.limits.maxResources) throw new McpBoundaryError('resource_limit');
      }
      if (!result.nextCursor) return all;
      if (cursors.has(result.nextCursor)) throw new McpBoundaryError('pagination_cycle');
      cursors.add(result.nextCursor);
      cursor = result.nextCursor;
    }
    throw new McpBoundaryError('page_limit');
  }
  /** resources/templates/list: the same bounded walk, keyed by URI template. */
  private async resourceTemplates(
    session: Session,
    approved: ApprovedMcpConnection,
    invocation: InvocationContext,
    signal: AbortSignal
  ): Promise<McpResourceTemplate[]> {
    const all: McpResourceTemplate[] = [];
    const cursors = new Set<string>();
    const templates = new Set<string>();
    let cursor = '';
    for (let page = 0; page < this.limits.maxPages; page++) {
      await this.approve(invocation, approved.id, 'list', undefined, approved, signal);
      const result = await session.client.listResourceTemplates(
        { cursor },
        { signal, timeout: this.limits.timeoutMs, cacheMode: 'refresh' }
      );
      const catalog = checkedJson(result, this.limits.maxResultBytes);
      if (digest(catalog) !== digest(redact(catalog, [...session.secrets])))
        throw new McpBoundaryError('credential_in_catalog');
      for (const template of result.resourceTemplates) {
        if (templates.has(template.uriTemplate))
          throw new McpBoundaryError('duplicate_resource_template');
        templates.add(template.uriTemplate);
        all.push({
          uriTemplate: template.uriTemplate,
          name: template.name ?? '',
          description: template.description ?? '',
          ...(template.mimeType ? { mimeType: template.mimeType } : {})
        });
        if (all.length > this.limits.maxResources) throw new McpBoundaryError('resource_limit');
      }
      if (!result.nextCursor) return all;
      if (cursors.has(result.nextCursor)) throw new McpBoundaryError('pagination_cycle');
      cursors.add(result.nextCursor);
      cursor = result.nextCursor;
    }
    throw new McpBoundaryError('page_limit');
  }
  /** resources/read: one remote read, bounded like a tool result. */
  private async resourceContents(
    session: Session,
    approved: ApprovedMcpConnection,
    invocation: InvocationContext,
    uri: string,
    signal: AbortSignal
  ): Promise<McpResourceContents[]> {
    await this.approve(invocation, approved.id, 'call', undefined, approved, signal);
    const result = await session.client.readResource(
      { uri },
      { signal, timeout: this.limits.timeoutMs }
    );
    const payload = checkedJson(result, this.limits.maxResultBytes);
    if (digest(payload) !== digest(redact(payload, [...session.secrets])))
      throw new McpBoundaryError('credential_in_catalog');
    return result.contents.map((item) => ({
      uri: item.uri,
      ...(item.mimeType ? { mimeType: item.mimeType } : {}),
      ...('text' in item && typeof item.text === 'string' ? { text: item.text } : {}),
      ...('blob' in item && typeof item.blob === 'string' ? { blob: item.blob } : {})
    }));
  }
  /** Keep one read-only discovery connection when the peer supports catalog notifications.
   * Every refresh uses the same bounded, credential-checked protocol path as the initial list. */
  async watchTools(
    invocation: InvocationContext,
    connectionId: string,
    lifetime: AbortSignal,
    activation: AbortSignal,
    observe: (tools: McpTool[]) => Promise<void>
  ) {
    const lifetimeSignal = AbortSignal.any([this.stop.signal, lifetime]);
    let session: Session | undefined;
    let enabled = false;
    let dirty = false;
    let refreshing = false;
    let poll = false;
    let disconnected = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;

    // Only the connect/list handshake inherits the request deadline. The established
    // transport remains tied to its owning installation and closes on revocation.
    const connect = async (approved: ApprovedMcpConnection, request: AbortSignal) => {
      const startup = new AbortController();
      const cancel = () => startup.abort(request.reason);
      request.throwIfAborted();
      request.addEventListener('abort', cancel, { once: true });
      try {
        const opened = await this.open(
          invocation,
          approved,
          () => ({ operation: 'list' }),
          AbortSignal.any([lifetimeSignal, startup.signal]),
          this.limits.maxConnections > 1 ? refresh : undefined
        );
        const original = opened.client.onclose;
        opened.client.onclose = () => {
          original?.();
          if (session !== opened || lifetimeSignal.aborted) return;
          session = undefined;
          disconnected = true;
          void opened.close().catch(() => undefined);
          refresh();
        };
        return opened;
      } finally {
        request.removeEventListener('abort', cancel);
      }
    };
    const list = async (request: AbortSignal) => {
      const approved = await this.approve(
        invocation,
        connectionId,
        'list',
        undefined,
        undefined,
        request
      );
      const current = (session ??= await connect(approved, request));
      const tools = await this.tools(current, approved, invocation, request);
      if (session !== current) throw new McpBoundaryError('connect_failed');
      const notifications = current.client.getServerCapabilities()?.tools?.listChanged === true;
      // With a single transport slot, leave it available for calls between catalog refreshes.
      poll = notifications && this.limits.maxConnections === 1;
      if (!notifications || poll) {
        session = undefined;
        await current.close();
      }
      return tools;
    };
    const schedule = (timeout: number) => {
      if (retry || lifetimeSignal.aborted) return;
      retry = setTimeout(() => {
        retry = undefined;
        refresh();
      }, timeout);
      retry.unref();
    };
    function refresh() {
      dirty = true;
      if (!enabled || refreshing || retry || lifetimeSignal.aborted) return;
      refreshing = true;
      void reconcile().finally(() => {
        refreshing = false;
        if (dirty) refresh();
      });
    }
    const reconcile = async () => {
      try {
        if (disconnected) {
          disconnected = false;
          await observe([]);
        }
        do {
          dirty = false;
          const tools = await this.track(list, lifetimeSignal);
          if (!dirty && !lifetimeSignal.aborted) await observe(tools);
        } while (dirty && !lifetimeSignal.aborted);
        delay = 1000;
        if (poll) schedule(30000);
      } catch {
        if (!lifetimeSignal.aborted) {
          await observe([]).catch(() => undefined);
          schedule(delay);
          delay = Math.min(delay * 2, 30000);
        }
      }
    };
    try {
      const tools = await this.track(list, AbortSignal.any([activation, lifetimeSignal]));
      if (session || poll)
        lifetimeSignal.addEventListener(
          'abort',
          () => {
            clearTimeout(retry);
          },
          { once: true }
        );
      return {
        tools,
        start() {
          enabled = !!session || poll || dirty;
          if (dirty) refresh();
          else if (poll) schedule(30000);
        }
      };
    } catch (error) {
      const current = session;
      session = undefined;
      await current?.close();
      throw error;
    }
  }

  listTools(
    invocation: InvocationContext,
    connectionId: string,
    callerSignal?: AbortSignal
  ): Promise<McpTool[]> {
    return this.track(async (signal) => {
      const approved = await this.approve(
        invocation,
        connectionId,
        'list',
        undefined,
        undefined,
        signal
      );
      const scope: ApprovalScope = { operation: 'list' };
      const session = await this.open(invocation, approved, () => scope, signal);
      try {
        return await this.tools(session, approved, invocation, signal);
      } finally {
        await session.close();
      }
    }, callerSignal);
  }
  /**
   * Discovery read of the server's resource catalog. Uses the 'list' approval
   * scope: it only reports what the server offers, never reads content.
   */
  listResources(
    invocation: InvocationContext,
    connectionId: string,
    callerSignal?: AbortSignal
  ): Promise<McpResource[]> {
    return this.track(async (signal) => {
      const approved = await this.approve(
        invocation,
        connectionId,
        'list',
        undefined,
        undefined,
        signal
      );
      const scope: ApprovalScope = { operation: 'list' };
      const session = await this.open(invocation, approved, () => scope, signal);
      try {
        return await this.resources(session, approved, invocation, signal);
      } finally {
        await session.close();
      }
    }, callerSignal);
  }
  listResourceTemplates(
    invocation: InvocationContext,
    connectionId: string,
    callerSignal?: AbortSignal
  ): Promise<McpResourceTemplate[]> {
    return this.track(async (signal) => {
      const approved = await this.approve(
        invocation,
        connectionId,
        'list',
        undefined,
        undefined,
        signal
      );
      const scope: ApprovalScope = { operation: 'list' };
      const session = await this.open(invocation, approved, () => scope, signal);
      try {
        return await this.resourceTemplates(session, approved, invocation, signal);
      } finally {
        await session.close();
      }
    }, callerSignal);
  }
  /**
   * Read one resource by URI. The read crosses the same boundary as a tool
   * call: it needs the 'call' approval and its bytes are credential-checked.
   */
  private static validResourceUri(uri: string): boolean {
    if (typeof uri !== 'string' || !uri || uri.length > 2048) return false;
    return ![...uri].some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code <= 0x1f || code === 0x7f;
    });
  }

  readResource(
    invocation: InvocationContext,
    connectionId: string,
    uri: string,
    callerSignal?: AbortSignal
  ): Promise<McpResourceContents[]> {
    const control = [...(typeof uri === 'string' ? uri : '')].some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code <= 0x1f || code === 0x7f;
    });
    if (typeof uri !== 'string' || !uri || uri.length > 2048 || control)
      return Promise.reject(new McpBoundaryError('invalid_resource_uri'));
    return this.track(async (signal) => {
      const approved = await this.approve(
        invocation,
        connectionId,
        'call',
        undefined,
        undefined,
        signal
      );
      const scope: ApprovalScope = { operation: 'call' };
      const session = await this.open(invocation, approved, () => scope, signal);
      try {
        return await this.resourceContents(session, approved, invocation, uri, signal);
      } finally {
        await session.close();
      }
    }, callerSignal);
  }
  call(input: McpCall): Promise<McpCallOutcome> {
    return this.track((signal) => this.execute(input, signal), input.signal);
  }
  /**
   * Intent admission shared by both modes: admit → claim, or the replay
   * answer when a previous process already claimed this exact invocation.
   */
  private async admitCall(
    invocation: InvocationContext,
    approved: ApprovedMcpConnection,
    toolName: string,
    args: Json,
    signal: AbortSignal,
    hostMetadata?: McpCall['hostMetadata']
  ): Promise<{ claimed: McpIntent } | { replay: McpCallOutcome }> {
    const identity = digest([
      scopeOf(invocation),
      approved.id,
      invocation.runId,
      invocation.callId,
      invocation.attemptId,
      invocation.generation
    ]);
    const admitted = await this.deps.store.admit({
      identity,
      scope: scopeOf(invocation),
      toolName,
      callerSource: invocation.principal.source,
      ...(invocation.sessionId ? { sessionId: invocation.sessionId } : {}),
      ...(invocation.agentId ? { agentId: invocation.agentId } : {}),
      connectionId: approved.id,
      connectionRevision: approved.revision,
      runId: invocation.runId,
      callId: invocation.callId,
      attemptId: invocation.attemptId,
      generation: invocation.generation,
      requestDigest: digest([
        approved,
        invocation.bindingDigest,
        toolName,
        args,
        ...(hostMetadata?.[MCP_OPERATION_KEY] === undefined
          ? []
          : [hostMetadata[MCP_OPERATION_KEY]])
      ]),
      createdAt: new Date().toISOString()
    });
    if (admitted.outcome === 'conflict') throw new McpBoundaryError('intent_conflict');
    if (!(await this.deps.store.claim(admitted.record.id))) {
      await this.approve(invocation, approved.id, 'recover', toolName, approved, signal);
      const record = await this.deps.store.get(identity);
      if (!record) throw new McpBoundaryError('intent_missing');
      // A previous process may have died after marking sent; report uncertainty, never re-send.
      return {
        replay: {
          replay: true,
          record: ['sent', 'input-required'].includes(record.state)
            ? { ...record, state: 'unknown', failure: 'unobserved_attempt' }
            : record
        }
      };
    }
    return { claimed: admitted.record };
  }
  /** Persist a failed attempt honestly: refused before send, unknown after. */
  private async failRecord(
    recordId: string,
    error: unknown,
    signal: AbortSignal,
    toolSent: boolean
  ): Promise<McpIntent> {
    return await this.deps.store.update(recordId, {
      state: toolSent ? 'unknown' : 'refused',
      failure: error instanceof McpBoundaryError ? error.code : 'protocol_failure',
      failureDetail: error instanceof McpBoundaryError ? (error.detail ?? null) : null,
      cancelRequested: signal.aborted,
      result: null
    });
  }
  /** A bounded group of reads may share handshakes. Each lane carries exactly one call's authority. */
  createCallScope() {
    type Lane = { active?: ApprovalScope; session?: Session };
    const lanes = new Set<Lane>();
    const work = new Set<Promise<McpCallOutcome>>();
    const stop = new AbortController();
    let owner: string | undefined;
    let closing: Promise<void> | undefined;
    const release = async (lane: Lane) => {
      if (!lanes.delete(lane)) return;
      try {
        await lane.session?.close();
      } finally {
        this.scopedConnections--;
      }
    };
    const borrow: BorrowSession = async (invocation, approved, scope, signal) => {
      if (approved.transport.kind !== 'http') return undefined;
      const key = digest([
        approved,
        invocation.principal,
        invocation.runId,
        invocation.bindingDigest,
        invocation.tool
      ]);
      owner ??= key;
      if (key !== owner) throw new McpBoundaryError('connection_changed');
      let lane = [...lanes].find((candidate) => !candidate.active);
      if (lane) {
        lane.active = scope;
      } else {
        // Keep room for unrelated active calls and the owner's catalog subscription.
        const capacity = this.limits.maxConnections - this.limits.maxActive - 1;
        if (this.scopedConnections >= capacity) return undefined;
        const next: Lane = { active: scope };
        lane = next;
        lanes.add(next);
        this.scopedConnections++;
        const opening = new AbortController();
        const abortOpen = () => opening.abort();
        signal.addEventListener('abort', abortOpen, { once: true });
        try {
          signal.throwIfAborted();
          next.session = await this.open(
            invocation,
            approved,
            () => {
              if (!next.active) throw new McpBoundaryError('session_idle');
              next.active.signal?.throwIfAborted();
              return next.active;
            },
            AbortSignal.any([this.stop.signal, stop.signal, opening.signal]),
            undefined,
            true
          );
        } catch (error) {
          await release(next);
          throw error;
        } finally {
          signal.removeEventListener('abort', abortOpen);
        }
      }
      const held = lane;
      return {
        session: held.session!,
        release: async (reusable) => {
          if (reusable) delete held.active;
          else await release(held);
        }
      };
    };
    return {
      call: (input: McpCall) => {
        if (closing) return Promise.reject(new McpBoundaryError('closed'));
        const active = this.track((signal) => this.execute(input, signal, borrow), input.signal);
        work.add(active);
        void active.then(
          () => work.delete(active),
          () => work.delete(active)
        );
        return active;
      },
      close: () =>
        (closing ??= (async () => {
          await Promise.allSettled([...work]);
          stop.abort();
          const results = await Promise.allSettled([...lanes].map(release));
          if (results.some((r) => r.status === 'rejected'))
            throw new McpBoundaryError('cleanup_failed');
        })())
    };
  }
  private async execute(
    input: McpCall,
    signal: AbortSignal,
    borrow?: BorrowSession
  ): Promise<McpCallOutcome> {
    const invocation = structuredClone(input.invocation);
    const approved = await this.approve(
      invocation,
      input.connectionId,
      'call',
      input.toolName,
      undefined,
      signal
    );
    const args = checkedJson(input.arguments, this.limits.maxFrameBytes);
    const admitted = await this.admitCall(
      invocation,
      approved,
      input.toolName,
      args,
      signal,
      input.hostMetadata
    );
    if ('replay' in admitted) return admitted.replay;
    let session: Session;
    let lease: BorrowedSession | undefined;
    try {
      const scope: ApprovalScope = {
        operation: 'call',
        invocation,
        signal,
        toolName: input.toolName,
        intentId: admitted.claimed.id
      };
      lease = await borrow?.(invocation, approved, scope, signal);
      session = lease?.session ?? (await this.open(invocation, approved, () => scope, signal));
    } catch (error) {
      return {
        replay: false,
        record: await this.failRecord(admitted.claimed.id, error, signal, false)
      };
    }
    let reusable = false;
    try {
      const result = await this.dispatchToolCall(
        session,
        invocation,
        approved,
        input,
        args,
        admitted.claimed,
        signal
      );
      reusable = !signal.aborted && result.record.state === 'succeeded';
      return result;
    } finally {
      if (lease) await lease.release(reusable);
      else await session.close();
    }
  }
  /**
   * One tools/call over an ALREADY-HELD session: catalog reconciliation,
   * schema validation, the input-required rounds, and honest record updates.
   * Shared verbatim by the per-call mode (execute) and the stateful owner
   * sessions (openSession) so the two modes cannot drift apart.
   */
  private async dispatchToolCall(
    session: Session,
    invocation: InvocationContext,
    approved: ApprovedMcpConnection,
    input: Pick<McpCall, 'toolName' | 'onProgress' | 'onCatalog' | 'hostMetadata' | 'onDispatch'>,
    args: Json,
    claimed: McpIntent,
    signal: AbortSignal
  ): Promise<McpCallOutcome> {
    let toolSent = false;
    let record = claimed;
    try {
      const tools = await this.tools(session, approved, invocation, signal);
      // R08.6: the freshly observed catalog feeds the projection authority
      // before the tool lookup — a schema change or server-side withdrawal
      // reconciles the served tool set from THIS observation, never from the
      // prepare-time snapshot alone.
      if (input.onCatalog) await input.onCatalog(tools);
      const tool = tools.find((candidate) => candidate.name === input.toolName);
      if (!tool) throw new McpBoundaryError('tool_missing');
      const reference = input.hostMetadata?.[MCP_OPERATION_KEY];
      if (
        reference !== undefined
          ? !tool.businessOperation || !mcpOperationReference(reference)
          : tool.businessOperation && !tool.businessOperation.check
      )
        throw new McpBoundaryError('operation_reference_invalid');
      if (
        tool.businessOperation?.check &&
        args &&
        typeof args === 'object' &&
        Object.keys(args).some((key) => !tool.businessOperation!.objectFields.includes(key))
      )
        throw new McpBoundaryError('invalid_arguments');
      const checked = this.validators.getValidator(tool.inputSchema)(args);
      // Field-level violations travel with the refusal so the caller can correct
      // the call instead of retrying the same arguments.
      if (!checked.valid) throw new McpBoundaryError('invalid_arguments', checked.errorMessage);
      let responses: InputResponses | undefined;
      let requestState: string | undefined;
      let progressCount = 0;
      let progressFailed = false;
      const progressAbort = new AbortController();
      const requestSignal = AbortSignal.any([signal, progressAbort.signal]);

      for (let round = 0; ; round++) {
        if (signal.aborted) throw new McpBoundaryError('canceled');
        await this.approve(invocation, approved.id, 'call', input.toolName, approved, signal);
        if (!toolSent) input.onDispatch?.();
        toolSent = true;
        const result = await session.client.request(
          {
            method: 'tools/call',
            params: {
              name: tool.name,
              arguments: args,
              ...(input.hostMetadata ? { _meta: input.hostMetadata } : {}),
              ...(responses ? { inputResponses: responses } : {}),
              ...(requestState === undefined ? {} : { requestState })
            }
          },
          withInputRequired(CallToolResultSchema),
          {
            signal: requestSignal,
            timeout: this.limits.timeoutMs,
            allowInputRequired: true,
            onprogress: (progress) => {
              if (++progressCount > this.limits.maxProgress) {
                progressFailed = true;
                progressAbort.abort();
                void session.close().catch(() => undefined);
                return;
              }
              try {
                input.onProgress?.(
                  redact(checkedJson(progress, this.limits.maxFrameBytes), [...session.secrets])
                );
              } catch {
                progressFailed = true;
                progressAbort.abort();
                void session.close().catch(() => undefined);
              }
            }
          }
        );
        if (progressFailed) throw new McpBoundaryError('progress_consumer_failed');
        if (signal.aborted) throw new McpBoundaryError('canceled');
        checkedJson(result, this.limits.maxResultBytes);
        await this.approve(invocation, approved.id, 'call', input.toolName, approved, signal);
        if (!isInputRequiredResult(result)) {
          if (
            tool.outputSchema &&
            !result.isError &&
            (result.structuredContent === undefined ||
              !this.validators.getValidator(tool.outputSchema)(result.structuredContent).valid)
          )
            throw new McpBoundaryError('invalid_output');
          record = await this.deps.store.update(record.id, {
            state: result.isError ? 'tool-error' : 'succeeded',
            result: redact(checkedJson(result, this.limits.maxResultBytes), [...session.secrets]),
            failure: null
          });
          return { replay: false, record };
        }
        if (round >= this.limits.maxInputRounds) throw new McpBoundaryError('input_round_limit');
        await this.deps.store.update(record.id, { state: 'input-required' });
        const entries = Object.entries(result.inputRequests ?? {});
        if (entries.length > this.limits.maxInputRequests)
          throw new McpBoundaryError('input_request_limit');
        responses = {};
        for (const [key, request] of entries) {
          if (request.method !== 'elicitation/create' || request.params.mode === 'url')
            throw new McpBoundaryError('input_capability_unavailable');
          await this.approve(invocation, approved.id, 'input', input.toolName, approved, signal);
          const nonce = randomUUID();
          const decision = this.deps.decisions
            ? await abortable(
                this.deps.decisions.decide({
                  invocation,
                  connectionId: approved.id,
                  intentId: record.id,
                  round,
                  nonce,
                  request: checkedJson(request, this.limits.maxFrameBytes),
                  signal
                }),
                signal
              )
            : { nonce, action: 'decline' as const };
          if (signal.aborted || decision.nonce !== nonce)
            throw new McpBoundaryError('stale_input_decision');
          await this.approve(invocation, approved.id, 'input', input.toolName, approved, signal);
          const decisionSchema: Record<string, unknown> = request.params.requestedSchema;
          if (decision.action === 'accept') {
            if (
              !decision.content ||
              typeof decision.content !== 'object' ||
              Array.isArray(decision.content) ||
              !this.validators.getValidator(decisionSchema)(decision.content).valid
            )
              throw new McpBoundaryError('invalid_input_decision');
            // SDK validates the elicitation result shape at the public request seam.
            responses[key] = ElicitResultSchema.parse({
              action: 'accept',
              content: decision.content
            });
          } else responses[key] = { action: decision.action };
        }
        requestState = result.requestState;
        if (!(await this.deps.store.claimRound(record.id, round)))
          throw new McpBoundaryError('input_claim_lost');
      }
    } catch (error) {
      return {
        replay: false,
        record: await this.failRecord(record.id, error, signal, toolSent)
      };
    }
  }
  /**
   * WP09 stateful owner session: open ONE connection for a
   * resource owner and hand back a handle whose calls reuse it. The default
   * per-call path is untouched; this seam exists for owners that must keep a
   * driver process alive across calls (the browser-use MCP provider). The
   * caller's signal is the SESSION lifetime: aborting it closes the session,
   * and the runtime's own close sweeps it either way.
   */
  openSession(input: {
    invocation: InvocationContext;
    connectionId: string;
    signal?: AbortSignal;
  }): Promise<McpStatefulSession> {
    // The open is bounded by the per-call timeout (the handshake carries its
    // own SDK deadline); the SESSION lifetime is the caller's signal — it must
    // NOT inherit this one-shot timeout.
    return this.track(async (openSignal) => {
      const approved = await this.approve(
        structuredClone(input.invocation),
        input.connectionId,
        'connect',
        undefined,
        undefined,
        openSignal
      );
      const sessionSignal = AbortSignal.any([
        this.stop.signal,
        ...(input.signal ? [input.signal] : [])
      ]);
      let scope: ApprovalScope = { operation: 'connect' };
      let closed = false;
      let closing: Promise<void> | undefined;
      let busy = false;
      let inFlight: Promise<unknown> | undefined;
      const session = await this.open(
        structuredClone(input.invocation),
        approved,
        () => scope,
        sessionSignal
      );
      const onLifetimeAbort = () => {
        void closeStateful().catch(() => undefined);
      };
      const closeStateful = (): Promise<void> =>
        (closing ??= (async () => {
          closed = true;
          input.signal?.removeEventListener('abort', onLifetimeAbort);
          try {
            await (inFlight ?? Promise.resolve());
          } catch {
            // The in-flight call already settled its own record.
          }
          await session.close();
        })());
      if (input.signal?.aborted) onLifetimeAbort();
      else input.signal?.addEventListener('abort', onLifetimeAbort, { once: true });
      const runSerialized = <T>(
        work: (signal: AbortSignal) => Promise<T>,
        callerSignal?: AbortSignal
      ): Promise<T> => {
        if (closed || sessionSignal.aborted) return Promise.reject(new McpBoundaryError('closed'));
        const combinedSignal = input.signal
          ? callerSignal
            ? AbortSignal.any([input.signal, callerSignal])
            : input.signal
          : callerSignal;
        return this.track((signal) => {
          if (closed || sessionSignal.aborted)
            return Promise.reject(new McpBoundaryError('closed'));
          if (busy) return Promise.reject(new McpBoundaryError('session_busy'));
          busy = true;
          const running = (async () => {
            try {
              return await work(signal);
            } finally {
              busy = false;
              inFlight = undefined;
              scope = { operation: 'connect' };
            }
          })();
          inFlight = running;
          return running;
        }, combinedSignal);
      };
      const stateful: McpStatefulSession = {
        listTools: (invocation, callerSignal) =>
          runSerialized(async (signal) => {
            await this.approve(invocation, approved.id, 'list', undefined, approved, signal);
            scope = { operation: 'list', invocation: structuredClone(invocation) };
            return await this.tools(session, approved, structuredClone(invocation), signal);
          }, callerSignal),
        listResources: (invocation, callerSignal) =>
          runSerialized(async (signal) => {
            await this.approve(invocation, approved.id, 'list', undefined, approved, signal);
            scope = { operation: 'list', invocation: structuredClone(invocation) };
            return await this.resources(session, approved, structuredClone(invocation), signal);
          }, callerSignal),
        listResourceTemplates: (invocation, callerSignal) =>
          runSerialized(async (signal) => {
            await this.approve(invocation, approved.id, 'list', undefined, approved, signal);
            scope = { operation: 'list', invocation: structuredClone(invocation) };
            return await this.resourceTemplates(
              session,
              approved,
              structuredClone(invocation),
              signal
            );
          }, callerSignal),
        readResource: (invocation, uri, callerSignal) => {
          if (!McpClientRuntime.validResourceUri(uri))
            return Promise.reject(new McpBoundaryError('invalid_resource_uri'));
          return runSerialized(async (signal) => {
            await this.approve(invocation, approved.id, 'call', undefined, approved, signal);
            scope = { operation: 'call', invocation: structuredClone(invocation) };
            return await this.resourceContents(
              session,
              approved,
              structuredClone(invocation),
              uri,
              signal
            );
          }, callerSignal);
        },
        call: (call) =>
          runSerialized(async (signal) => {
            const invocation = structuredClone(call.invocation);
            const approvedNow = await this.approve(
              invocation,
              approved.id,
              'call',
              call.toolName,
              approved,
              signal
            );
            const args = checkedJson(call.arguments, this.limits.maxFrameBytes);
            const admitted = await this.admitCall(
              invocation,
              approvedNow,
              call.toolName,
              args,
              signal,
              call.hostMetadata
            );
            if ('replay' in admitted) return admitted.replay;
            scope = {
              operation: 'call',
              invocation,
              toolName: call.toolName,
              intentId: admitted.claimed.id
            };
            return await this.dispatchToolCall(
              session,
              invocation,
              approvedNow,
              call,
              args,
              admitted.claimed,
              signal
            );
          }, call.signal),
        close: closeStateful
      };
      return stateful;
    }, input.signal);
  }
  close(): Promise<void> {
    return (this.closing ??= this.confirmCleanup(
      (async () => {
        this.gate.close();
        this.connections.close();
        this.stop.abort();
        const cleanup = await Promise.allSettled(
          [...this.sessions].map((session) => session.close())
        );
        await Promise.allSettled([...this.active]);
        const owned = await Promise.allSettled([...this.lateOwned]);
        if (owned.some((result) => result.status === 'rejected')) this.cleanupFailed = true;
        if (this.cleanupFailed || cleanup.some((result) => result.status === 'rejected'))
          throw new McpBoundaryError('cleanup_failed');
      })()
    ));
  }
}

// ------------------------------------------------- capability statement

/** Feature families of the MCP wire surface a client may or may not bridge. */
export type McpFeatureName = 'tools' | 'resources' | 'prompts';

/** One feature's support/refusal as a structured fact. */
export interface McpFeatureSupport {
  readonly feature: McpFeatureName;
  readonly support: 'supported' | 'unsupported';
  readonly reason: string;
}

/** Protocol operations this runtime performs over the wire. */
export type McpRuntimeOperation =
  'tools/list' | 'tools/call' | 'resources/list' | 'resources/templates/list' | 'resources/read';

/**
 * Structured runtime capability statement. The authority for what
 * this process serves is the set of protocol operations McpClientRuntime
 * actually implements — the statement DERIVES from that surface, so a
 * feature is declared supported only when its operation family exists in
 * code, and every unsupported feature carries its refusal reason instead of
 * appearing as a bare constant.
 */
export interface McpRuntimeCapabilityStatement {
  /** Protocol operations this runtime performs over the wire. */
  readonly operations: readonly McpRuntimeOperation[];
  readonly features: readonly McpFeatureSupport[];
}

/**
 * Derive the capability statement from a runtime's implemented surface.
 * Defaults to the McpClientRuntime class itself; tests may pass a narrowed
 * view to assert the derivation stays truthful.
 */
export function mcpRuntimeCapabilityStatement(
  runtime: Pick<
    Partial<McpClientRuntime>,
    'listTools' | 'call' | 'listResources' | 'listResourceTemplates' | 'readResource'
  > = McpClientRuntime.prototype
): McpRuntimeCapabilityStatement {
  const operations: McpRuntimeOperation[] = [
    ...(typeof runtime.listTools === 'function' ? (['tools/list'] as const) : []),
    ...(typeof runtime.call === 'function' ? (['tools/call'] as const) : []),
    ...(typeof runtime.listResources === 'function' ? (['resources/list'] as const) : []),
    ...(typeof runtime.listResourceTemplates === 'function'
      ? (['resources/templates/list'] as const)
      : []),
    ...(typeof runtime.readResource === 'function' ? (['resources/read'] as const) : [])
  ];
  const toolsSupported = operations.includes('tools/list') && operations.includes('tools/call');
  // A resource family is bridged only when the runtime lists AND reads — listing
  // alone is a catalog without content, reading alone has no discoverable URI.
  const resourcesSupported =
    operations.includes('resources/list') &&
    operations.includes('resources/templates/list') &&
    operations.includes('resources/read');
  return {
    operations,
    features: [
      {
        feature: 'tools',
        support: toolsSupported ? 'supported' : 'unsupported',
        reason: toolsSupported
          ? 'this runtime implements tools/list and tools/call over the approved transport'
          : 'the tools operation family is not implemented by this runtime surface'
      },
      {
        feature: 'resources',
        support: resourcesSupported ? 'supported' : 'unsupported',
        reason: resourcesSupported
          ? 'this runtime implements resources/list, resources/templates/list and resources/read as read-only operations (resource.list / resource.read)'
          : 'the resources operation family (list, templates, read) is not implemented by this runtime surface'
      },
      {
        feature: 'prompts',
        support: 'unsupported',
        reason:
          'the installed MCP runtime does not implement prompts/list or prompts/get; prompts are not bridged and are not advertised as tools'
      }
    ]
  };
}
