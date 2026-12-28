/**
 * Playwright MCP provider — implements the SAME
 * BrowserDriverProvider contract suite as the Playwright SDK adapter, on a
 * stateful MCP connection held by the resource owner.
 *
 * Driver model: one McpStatefulSession (protocol-mcp §18 seam) per resource —
 * ONE connection/child across every observation and action of that
 * activation. The DEFAULT generic MCP path stays per-call; this provider is
 * the explicit stateful owner the design reserves this mode for. Per-message
 * authority re-checks, per-call intent idempotency, result limits and cleanup
 * confirmation all come from the shared McpClientRuntime discipline — this
 * adapter only maps contracts, it never re-implements authority.
 *
 * Honest capability subset: the semantic actions expressible
 * through the ref-based @playwright/mcp tool face are activate / set_text
 * (replace) / select / key. scroll, pointer and drag carry coordinate
 * semantics that face cannot express faithfully — they stay unsupported and
 * refuse with capability_unavailable, never approximated through key
 * sequences or element clicks. Downloads have no tool face at all (upload
 * does, via staged temp paths). The whitelist in `catalog.ts` refuses the
 * whole resource open when the served catalog drifts.
 *
 * Result formats are the WP02 contracts the SDK provider emits — identical
 * Observation / ActionReceipt / WaitResult shapes, the acceptance condition
 * of WP09 ("两个 provider 的结果格式一致").
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { arch as osArch, platform as osPlatform } from 'node:os';
import { newEntityId } from '@keeco/ids';
import {
  interactionError,
  PROTOCOL_MAJOR,
  PROTOCOL_MINOR,
  type ActionReceipt,
  type CloseReceipt,
  type InteractionError,
  type InteractionErrorCode,
  type Observation,
  type ProviderCapabilities,
  type ResourceBinding,
  type WaitRequest
} from '@keeco/interaction-contracts';
import type {
  BrowserDriverProvider,
  DownloadOutcome,
  ObserveRequest,
  OwnedAttachmentPort,
  TrustedExecutionEnvelope,
  TrustedResourceSpec,
  ValidatedAction,
  WaitResult
} from '@keeco/interaction-runtime';
import {
  McpBoundaryError,
  type ApprovedMcpConnection,
  type InvocationContext,
  type McpCallOutcome,
  type McpClientRuntime,
  type McpStatefulSession
} from '@keeco/protocol-mcp';
import { validateCatalog, type CatalogValidation } from './catalog.js';
import { decodeBoundedImage, identityTransform } from './images.js';
import { parseSnapshot, parseTabList } from './snapshot.js';

export const PLAYWRIGHT_MCP_PROVIDER_ID = 'playwright-mcp';
const READ_BUDGET_CHARS = 24_000;
const DIAGNOSTICS_LINES = 100;

export interface McpBrowserProviderOptions {
  /** The platform-composed MCP runtime (authority, ledger, limits, process host). */
  readonly runtime: McpClientRuntime;
  /** The operator-approved connection this provider drives. */
  readonly connection: ApprovedMcpConnection;
  readonly attachments: OwnedAttachmentPort;
  /**
   * Principal for activation-scope operations (session open, catalog list,
   * tabs). Composition-provided scope; per-action invocations re-derive the
   * subject from the trusted envelope's subjectId.
   */
  readonly activationPrincipal: InvocationContext['principal'];
  /**
   * Driver version this adapter is recorded against in
   * scripts/interaction/driver-manifest.json (reference pin, e.g. '0.0.83').
   */
  readonly providerVersion: string;
}

interface ResourceSession {
  readonly mcp: McpStatefulSession;
  readonly catalog: CatalogValidation;
  readonly activationInvocation: InvocationContext;
  /** Activation binding the service recorded after provision. */
  binding: { activationId: string; generation: number } | null;
  /** Live surface revision — conservatively bumped after every dispatched call. */
  revision: number;
  /** Revision/identity of the last successful observation. */
  lastObservationRevision: number;
  lastObservationId: string | null;
  /** ref → name, from the last snapshot (wait-for text resolution). */
  readonly nodeNames: Map<string, string>;
  activeTargetRef: string;
  /**
   * Monotonic sequence for activation-scope calls (navigate/tabs/diagnostics):
   * each gets a fresh callId so repeated reads EXECUTE instead of replaying
   * the first intent's ledger record.
   */
  sequence: number;
}

export class McpBrowserProvider implements BrowserDriverProvider {
  private readonly sessions = new Map<string, ResourceSession>();
  private readonly described: ProviderCapabilities;

  constructor(private readonly options: McpBrowserProviderOptions) {
    this.described = {
      protocolVersion: { major: PROTOCOL_MAJOR, minor: PROTOCOL_MINOR },
      providerId: PLAYWRIGHT_MCP_PROVIDER_ID,
      providerVersion: options.providerVersion,
      surfaceKinds: ['web'],
      observationModes: ['dom', 'image'],
      // Honest subset of the 7 kinds — see the module comment.
      actions: ['activate', 'set_text', 'select', 'key'],
      executionModes: ['foreground'],
      backgroundActions: [],
      viewTransports: ['none'],
      fileTransfer: { download: false, upload: true },
      inputModalities: ['mouse', 'keyboard'],
      platform: {
        os: osPlatform() === 'darwin' ? 'macos' : osPlatform() === 'win32' ? 'windows' : 'linux',
        arch: osArch() === 'arm64' ? 'arm64' : 'x64'
      },
      // The MCP server owns its browser; no host screen permission involved.
      permissionStates: [{ permission: 'screen_capture', state: 'not_applicable' }],
      available: true
    };
  }

  describe(): Promise<ProviderCapabilities> {
    return Promise.resolve(this.described);
  }

  async open(
    spec: TrustedResourceSpec,
    signal: AbortSignal
  ): Promise<{ binding: ResourceBinding; handleRef: string }> {
    if (spec.providerId !== PLAYWRIGHT_MCP_PROVIDER_ID)
      throw new Error(
        `capability_unavailable: 此提供方服务于 ${PLAYWRIGHT_MCP_PROVIDER_ID}，而不是 ${spec.providerId}`
      );
    if (spec.kind !== 'browser')
      throw new Error('capability_unavailable: 此提供方仅服务于浏览器资源');
    if (spec.providerVersion !== this.options.providerVersion)
      throw new Error(
        `capability_unavailable: 记录的版本 ${this.options.providerVersion} 与请求的 ${spec.providerVersion} 不匹配`
      );
    if (spec.launchMode !== 'isolated')
      throw new Error(
        'capability_unavailable: MCP 提供方仅驱动连接自有的浏览器，附加模式没有可加入的端点'
      );
    // Restart semantics: an existing session for this resource dies first.
    const existing = this.sessions.get(spec.resourceId);
    if (existing) {
      this.sessions.delete(spec.resourceId);
      await existing.mcp.close().catch(() => undefined);
    }
    const activationInvocation = this.activationInvocation(spec.resourceId);
    const mcp = await this.options.runtime.openSession({
      invocation: activationInvocation,
      connectionId: this.options.connection.id,
      signal
    });
    try {
      // Whitelist against what the server serves RIGHT NOW, not a
      // prepare-time snapshot: catalog drift refuses the open.
      const tools = await mcp.listTools(activationInvocation, signal);
      const catalog = validateCatalog(tools);
      if (catalog.missing.length > 0 || catalog.invalid.length > 0)
        throw new Error(
          `capability_unavailable: 连接 ${this.options.connection.id} 不提供白名单浏览器工具契约` +
            (catalog.missing.length > 0 ? `; missing: ${catalog.missing.join(', ')}` : '') +
            (catalog.invalid.length > 0 ? `; incompatible: ${catalog.invalid.join(', ')}` : '')
        );
      const session: ResourceSession = {
        mcp,
        catalog,
        activationInvocation,
        binding: null,
        revision: 1,
        lastObservationRevision: 0,
        lastObservationId: null,
        nodeNames: new Map(),
        activeTargetRef: 'tab:0',
        sequence: 0
      };
      this.sessions.set(spec.resourceId, session);
      return {
        binding: {
          resourceId: spec.resourceId,
          activationId: newEntityId(),
          generation: 1,
          nodeId: spec.nodeId,
          providerId: spec.providerId,
          providerVersion: spec.providerVersion
        },
        handleRef: `${PLAYWRIGHT_MCP_PROVIDER_ID}:${spec.resourceId}`
      };
    } catch (error) {
      await mcp.close().catch(() => undefined);
      throw error;
    }
  }

  /** Attach endpoints are host-registered for the SDK provider only. */
  registeredAttachRefs(): string[] {
    return [];
  }

  noteBinding(resourceId: string, binding: { activationId: string; generation: number }): void {
    const session = this.sessions.get(resourceId);
    if (session) session.binding = { ...binding };
  }

  surfaceRevision(resourceId: string): number | null {
    const session = this.sessions.get(resourceId);
    return session ? session.revision : null;
  }

  async observe(
    binding: ResourceBinding,
    request: ObserveRequest,
    envelope: TrustedExecutionEnvelope,
    signal: AbortSignal
  ): Promise<Observation> {
    const session = this.requireSession(binding);
    this.checkBinding(session, envelope);
    signal.throwIfAborted();
    const parts: Observation['parts'] = [];
    let truncated = false;
    for (const [partIndex, mode] of request.modes.entries()) {
      if (mode === 'ax')
        throw new Error('capability_unavailable: MCP 提供方仅支持 dom 和 image 模式');
      if (mode === 'dom') {
        const snapshot = await this.snapshot(session, envelope, signal, partIndex);
        const parsed = parseSnapshot(snapshot);
        if (parsed.truncated) truncated = true;
        const observationId = newEntityId();
        session.nodeNames.clear();
        for (const node of parsed.nodes)
          if (node.name !== undefined) session.nodeNames.set(node.ref, node.name);
        parts.push({
          mode: 'dom',
          frameRef: `mcp:${observationId}`,
          nodes: parsed.nodes.map((node) => ({
            ref: node.ref,
            role: node.role,
            ...(node.name === undefined ? {} : { name: node.name }),
            actionable: node.actionable,
            ...(node.parentRef === undefined ? {} : { parentRef: node.parentRef })
          })),
          truncated: parsed.truncated,
          ...(parsed.truncated
            ? {
                continuation: {
                  ...(parsed.nodes.length > 0
                    ? { fromRef: parsed.nodes[parsed.nodes.length - 1]!.ref }
                    : {}),
                  remainingHint: 'snapshot exceeded the node budget'
                }
              }
            : {})
        });
      } else {
        const part = await this.screenshotPart(session, envelope, signal, partIndex);
        parts.push(part.part);
      }
    }
    const observation: Observation = {
      observationId: newEntityId(),
      resourceId: binding.resourceId,
      activationId: binding.activationId,
      generation: binding.generation,
      capturedAt: new Date().toISOString(),
      revision: session.revision,
      targetRef: session.activeTargetRef,
      parts,
      truncated
    };
    session.lastObservationRevision = session.revision;
    session.lastObservationId = observation.observationId;
    return observation;
  }

  async act(
    validated: ValidatedAction,
    envelope: TrustedExecutionEnvelope,
    signal: AbortSignal
  ): Promise<ActionReceipt> {
    // Pre-flight refusals are receipts, not throws — identical discipline to
    // the SDK provider: the action never reached a browser, the effect is
    // honestly 'none', and the operation settles through the ledger.
    const session = this.sessions.get(envelope.binding.resourceId);
    if (!session)
      return refusedReceipt(
        envelope.operationId,
        'target_changed',
        `no live MCP session for resource ${envelope.binding.resourceId}`
      );
    if (
      session.binding &&
      (session.binding.activationId !== envelope.binding.activationId ||
        session.binding.generation !== envelope.binding.generation)
    )
      return refusedReceipt(
        envelope.operationId,
        'target_changed',
        'binding belongs to a replaced activation; reobserve on the new one'
      );
    if (
      envelope.expected !== undefined &&
      envelope.expected.revision !== session.lastObservationRevision
    )
      return refusedReceipt(
        envelope.operationId,
        'observation_stale',
        'a newer observation exists; reobserve'
      );
    const action = validated.action;
    // Honest capability subset: the ref-based tool face cannot express these.
    if (
      action.kind === 'scroll' ||
      action.kind === 'pointer' ||
      action.kind === 'drag' ||
      action.kind === 'respond_dialog' ||
      action.kind === 'switch_page'
    )
      return refusedReceipt(
        envelope.operationId,
        'capability_unavailable',
        `${action.kind} is unavailable on this MCP provider; use the SDK provider for this action`
      );
    if (action.kind === 'set_text' && action.mode === 'append')
      return refusedReceipt(
        envelope.operationId,
        'capability_unavailable',
        'append typing has no faithful MCP tool mapping; compose replace instead'
      );
    if (action.target.revision !== session.lastObservationRevision)
      return refusedReceipt(
        envelope.operationId,
        'target_changed',
        'target predates the current observation; reobserve'
      );
    if (
      session.lastObservationId !== null &&
      action.target.observationId !== session.lastObservationId
    )
      return refusedReceipt(
        envelope.operationId,
        'target_changed',
        'target belongs to a superseded observation; reobserve'
      );
    if (action.kind === 'activate') {
      const receipt = await this.callTool(
        session,
        envelope,
        'browser_click',
        { target: action.target.targetRef },
        0,
        signal
      );
      this.bumpAfterDispatch(session, receipt);
      return receipt;
    }
    if (action.kind === 'set_text') {
      const receipt = await this.callTool(
        session,
        envelope,
        'browser_type',
        { target: action.target.targetRef, text: action.text },
        0,
        signal
      );
      this.bumpAfterDispatch(session, receipt);
      return receipt;
    }
    if (action.kind === 'select') {
      const receipt = await this.callTool(
        session,
        envelope,
        'browser_select_option',
        { target: action.target.targetRef, values: [...action.values] },
        0,
        signal
      );
      this.bumpAfterDispatch(session, receipt);
      return receipt;
    }
    // key: one tools/call per token — index-suffixed callIds keep per-call
    // intent idempotency intact (one operation = N ledger intents, replay on
    // resubmission replays each press in order).
    let receipt: ActionReceipt | undefined;
    for (const [index, token] of action.keys.entries()) {
      receipt = await this.callTool(
        session,
        envelope,
        'browser_press_key',
        { key: token },
        index,
        signal
      );
      this.bumpAfterDispatch(session, receipt);
      if (receipt.execution !== 'completed') return receipt;
    }
    return receipt!;
  }

  async wait(
    binding: ResourceBinding,
    request: WaitRequest,
    envelope: TrustedExecutionEnvelope,
    signal: AbortSignal
  ): Promise<WaitResult> {
    const session = this.requireSession(binding);
    this.checkBinding(session, envelope);
    if (request.condition !== 'target_visible' && request.condition !== 'target_gone')
      throw new Error(
        `capability_unavailable: 等待条件 ${request.condition} 无法通过 MCP 工具接口表达`
      );
    if (!request.target) throw new Error('capability_unavailable: MCP 等待接口需要具名目标');
    if (request.target.revision !== session.lastObservationRevision)
      throw new Error('target_changed: 等待目标早于当前观察结果，请重新观察');
    const name = session.nodeNames.get(request.target.targetRef);
    if (name === undefined)
      throw new Error('capability_unavailable: 该等待目标在 MCP 接口上没有可等待的名称');
    // Bounded by the request timeout, not the runtime's per-call default: the
    // abort settles the ledger intent and frees the serialized session slot.
    const bounded = new AbortController();
    const callerAbort = () => bounded.abort();
    signal.addEventListener('abort', callerAbort, { once: true });
    const timer = setTimeout(() => bounded.abort(), request.timeoutMs);
    try {
      const outcome = await session.mcp.call({
        invocation: this.operationInvocation(envelope, 0),
        toolName: 'browser_wait_for',
        arguments: request.condition === 'target_visible' ? { text: name } : { textGone: name },
        signal: bounded.signal
      });
      const met = outcome.record.state === 'succeeded';
      return {
        condition: request.condition,
        outcome: signal.aborted ? 'cancelled' : met ? 'met' : 'timeout'
      };
    } catch {
      // Not provably met — an honest timeout, never a fabricated success.
      return { condition: request.condition, outcome: signal.aborted ? 'cancelled' : 'timeout' };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', callerAbort);
    }
  }

  async navigate(
    binding: ResourceBinding,
    url: string,
    options?: { timeoutMs?: number }
  ): Promise<{ url: string; revision: number }> {
    const session = this.requireSession(binding);
    const bounded = AbortSignal.timeout(options?.timeoutMs ?? 30_000);
    const outcome = await session.mcp.call({
      invocation: this.activationCall(session),
      toolName: 'browser_navigate',
      arguments: { url },
      signal: bounded
    });
    if (outcome.record.state !== 'succeeded')
      throw new Error(
        `capability_unavailable: browser_navigate 被拒绝（${outcome.record.state}${
          outcome.record.failure
            ? `：${outcome.record.failure}`
            : `：${boundedDetail(textOf(outcome.record.result))}`
        }）`
      );
    session.revision++;
    // The surface changed out-of-band: every ref from the previous
    // observation died with the old page — refuse them pre-flight (the
    // SDK provider's navigation-kills-refs lane), never let the server be
    // the one to discover a stale target.
    session.lastObservationRevision = session.revision;
    session.lastObservationId = null;
    return { url, revision: session.revision };
  }

  async tabs(
    binding: ResourceBinding
  ): Promise<Array<{ targetRef: string; url: string; title: string }>> {
    const session = this.requireSession(binding);
    const outcome = await session.mcp.call({
      invocation: this.activationCall(session),
      toolName: 'browser_tabs',
      arguments: { action: 'list' },
      signal: AbortSignal.timeout(30_000)
    });
    if (outcome.record.state !== 'succeeded')
      throw new Error(`capability_unavailable: browser_tabs(list) 失败（${outcome.record.state}）`);
    const tabs = parseTabList(textOf(outcome.record.result));
    if (tabs.length === 0) throw new Error('capability_unavailable: 标签页列表结果无法解析');
    const active = tabs.find((tab) => tab.active) ?? tabs[0]!;
    session.activeTargetRef = `tab:${active.index}`;
    return tabs.map((tab) => ({
      targetRef: `tab:${tab.index}`,
      url: tab.url,
      title: tab.title
    }));
  }

  async read(
    binding: ResourceBinding,
    envelope: TrustedExecutionEnvelope,
    budgetChars = READ_BUDGET_CHARS
  ): Promise<{ text: string; truncated: boolean; revision: number }> {
    const session = this.requireSession(binding);
    const text = await this.snapshot(session, envelope, AbortSignal.timeout(30_000));
    return {
      text: text.slice(0, budgetChars),
      truncated: text.length > budgetChars,
      revision: session.revision
    };
  }

  /**
   * No download tool face exists on the reference server — downloads stay
   * `pending` forever is a lie; the capability is simply false here and the
   * honest answer is an empty collection.
   */
  async collectDeliveries(): Promise<DownloadOutcome[]> {
    return [];
  }

  async uploadFromAttachment(
    binding: ResourceBinding,
    envelope: TrustedExecutionEnvelope,
    input: { attachmentId: string; targetRef: string; observationRevision: number }
  ): Promise<void | InteractionError> {
    const session = this.requireSession(binding);
    this.checkBinding(session, envelope);
    if (input.observationRevision !== session.lastObservationRevision)
      return interactionError(
        'target_changed',
        'upload target predates the current observation; reobserve',
        false
      );
    const opened = await this.options.attachments.open({
      attachmentId: input.attachmentId,
      asSubjectId: envelope.subjectId
    });
    if ('refused' in opened)
      return interactionError(
        'capability_unavailable',
        `attachment ${input.attachmentId} ${opened.refused} for upload`,
        false
      );
    // Staged temp path for exactly one upload action — the only host path the
    // MCP server ever sees, removed when the action settles either way.
    const staging = await mkdtemp(join(tmpdir(), 'keeco-mcp-upload-'));
    const path = join(staging, 'upload.bin');
    try {
      await writeFile(path, opened.bytes);
      const clicked = await this.callTool(
        session,
        envelope,
        'browser_click',
        { target: input.targetRef },
        0,
        AbortSignal.timeout(30_000)
      );
      if (clicked.execution !== 'completed')
        return interactionError(
          'target_changed',
          `upload control activation failed (${clicked.errorCode ?? 'error'})`,
          false
        );
      const uploaded = await this.callTool(
        session,
        envelope,
        'browser_file_upload',
        { paths: [path] },
        1,
        AbortSignal.timeout(30_000)
      );
      this.bumpAfterDispatch(session, uploaded);
      if (uploaded.execution !== 'completed')
        return interactionError(
          'cleanup_failed',
          `file upload failed (${uploaded.errorCode ?? 'error'})`,
          false
        );
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async diagnostics(binding: ResourceBinding): Promise<{ console: unknown[]; network: unknown[] }> {
    const session = this.requireSession(binding);
    const collect = async (tool: string): Promise<unknown[]> => {
      if (!session.catalog.diagnosticsTools.has(tool)) return [];
      try {
        const outcome = await session.mcp.call({
          invocation: this.activationCall(session),
          toolName: tool,
          arguments: {},
          signal: AbortSignal.timeout(10_000)
        });
        if (outcome.record.state !== 'succeeded') return [];
        return textOf(outcome.record.result)
          .split('\n')
          .filter((line) => line.trim().length > 0)
          .slice(0, DIAGNOSTICS_LINES);
      } catch {
        return [];
      }
    };
    return {
      console: await collect('browser_console_messages'),
      network: await collect('browser_network_requests')
    };
  }

  async close(binding: ResourceBinding, reason: string): Promise<CloseReceipt> {
    const session = this.sessions.get(binding.resourceId);
    const base = {
      resourceId: binding.resourceId,
      reason: mapCloseReason(reason)
    };
    if (!session) {
      return { ...base, activationId: binding.activationId, cleanedUp: true, leftovers: [] };
    }
    this.sessions.delete(binding.resourceId);
    try {
      await session.mcp.close();
      return {
        ...base,
        activationId: session.binding?.activationId ?? binding.activationId,
        cleanedUp: true,
        leftovers: []
      };
    } catch {
      // Unconfirmed cleanup keeps the resource quarantined (§21 semantics).
      return {
        ...base,
        activationId: session.binding?.activationId ?? binding.activationId,
        cleanedUp: false,
        leftovers: [
          {
            kind: 'process',
            ref: this.options.connection.id.slice(0, 256),
            note: 'stateful MCP session close unconfirmed'
          }
        ]
      };
    }
  }

  sessionCount(): number {
    return this.sessions.size;
  }

  /** Host-shutdown disposal: release every held stateful session. */
  async dispose(): Promise<{ disposed: number; leftovers: number }> {
    const entries = [...this.sessions.entries()];
    this.sessions.clear();
    let leftovers = 0;
    await Promise.all(
      entries.map(async ([, session]) => {
        try {
          await session.mcp.close();
        } catch {
          leftovers += 1;
        }
      })
    );
    return { disposed: entries.length, leftovers };
  }

  // ---------------------------------------------------------- internals

  private requireSession(binding: ResourceBinding): ResourceSession {
    const session = this.sessions.get(binding.resourceId);
    if (!session) throw new Error(`target_changed: 资源 ${binding.resourceId} 没有活跃的 MCP 会话`);
    return session;
  }

  private checkBinding(session: ResourceSession, envelope: TrustedExecutionEnvelope): void {
    if (
      session.binding &&
      (session.binding.activationId !== envelope.binding.activationId ||
        session.binding.generation !== envelope.binding.generation)
    )
      throw new Error('target_changed: 绑定属于已被替换的激活，请重新观察');
  }

  /**
   * The next activation-scope invocation for a dispatched read/navigation —
   * fresh callId per call so repeated tabs()/navigate() execute rather than
   * replaying the first intent (the ledger's replay is for RETRIES, not for
   * reads).
   */
  private activationCall(session: ResourceSession): InvocationContext {
    return {
      ...session.activationInvocation,
      callId: `activation:${++session.sequence}`
    };
  }

  /**
   * The activation-scope invocation (installed.ts activationInvocation
   * precedent): identifies the RESOURCE, not a business operation — used for
   * the session open, catalog list, navigation, tabs and diagnostics.
   */
  private activationInvocation(resourceId: string): InvocationContext {
    return {
      runId: `resource:${resourceId}`,
      callId: 'activation',
      attemptId: 'activation',
      generation: 1,
      bindingDigest: `browser:${resourceId}`,
      principal: { ...this.options.activationPrincipal },
      modelIdentifier: null,
      modelCatalogId: null,
      modelSemanticDigest: null,
      agentReleaseId: 'browser-use-mcp',
      tool: {
        capability: 'browser.resource',
        capabilityVersion: '1',
        plugin: pluginOf(this.options.connection, this.options.providerVersion),
        operations: ['connect', 'list', 'call']
      }
    };
  }

  /**
   * Per-operation invocation for act/observe/read/wait/upload: the trusted
   * envelope's identities — the acting account is the subject, the operation
   * is the intent identity, the fence is the generation (fences are 0-based,
   * MCP generations 1-based — the projection keeps distinct fences distinct).
   * Sub-calls of one operation (key sequences, click-then-upload) carry an
   * index suffix so each tools/call keeps its own ledger intent while a
   * resubmission of the whole operation replays each sub-call exactly.
   */
  private operationInvocation(
    envelope: TrustedExecutionEnvelope,
    index: number
  ): InvocationContext {
    return {
      runId: envelope.runId,
      callId: index === 0 ? envelope.operationId : `${envelope.operationId}#${index}`,
      attemptId: envelope.invocationId,
      generation: envelope.fence + 1,
      bindingDigest: `browser:${envelope.binding.resourceId}`,
      principal: {
        tenantId: this.options.activationPrincipal.tenantId,
        workspaceId: this.options.activationPrincipal.workspaceId,
        subjectId: envelope.subjectId,
        subjectKind: 'user',
        source: 'trusted-local'
      },
      modelIdentifier: null,
      modelCatalogId: null,
      modelSemanticDigest: null,
      agentReleaseId: 'browser-use-mcp',
      tool: {
        capability: 'browser.resource',
        capabilityVersion: '1',
        plugin: pluginOf(this.options.connection, this.options.providerVersion),
        operations: ['call']
      }
    };
  }

  /** One whitelisted tools/call over the held session, mapped to a receipt. */
  private async callTool(
    session: ResourceSession,
    envelope: TrustedExecutionEnvelope,
    toolName: string,
    args: Record<string, unknown>,
    index: number,
    signal: AbortSignal
  ): Promise<ActionReceipt> {
    let outcome: McpCallOutcome;
    try {
      outcome = await session.mcp.call({
        invocation: this.operationInvocation(envelope, index),
        toolName,
        arguments: args,
        signal
      });
    } catch (error) {
      // Pre-admission boundary refusals (session closed/busy, approval
      // change, gate limits): nothing was sent, effect honestly none.
      const boundary = error instanceof McpBoundaryError ? error.code : 'protocol_failure';
      return {
        operationId: envelope.operationId,
        execution: boundary === 'canceled' ? 'interrupted' : 'rejected',
        effect: 'none',
        verification: 'not_checked',
        attachmentIds: [],
        ...(boundary === 'canceled' ? {} : { errorCode: mapFailure(boundary) }),
        ...(boundary === 'canceled' ? {} : { errorDetail: boundedDetail(String(error)) })
      };
    }
    return outcomeToReceipt(envelope.operationId, outcome);
  }

  private async snapshot(
    session: ResourceSession,
    envelope: TrustedExecutionEnvelope,
    signal: AbortSignal,
    index = 0
  ): Promise<string> {
    const outcome = await session.mcp.call({
      invocation: this.operationInvocation(envelope, index),
      toolName: 'browser_snapshot',
      arguments: {},
      signal
    });
    if (outcome.record.state !== 'succeeded')
      throw new Error(
        `capability_unavailable: browser_snapshot 失败（${outcome.record.state}${outcome.record.failure ? `：${outcome.record.failure}` : ''}）`
      );
    return textOf(outcome.record.result);
  }

  private async screenshotPart(
    session: ResourceSession,
    envelope: TrustedExecutionEnvelope,
    signal: AbortSignal,
    index = 0
  ): Promise<{ part: Observation['parts'][number] }> {
    const outcome = await session.mcp.call({
      invocation: this.operationInvocation(envelope, index),
      toolName: 'browser_take_screenshot',
      // Real 0.0.83 makes `scale` REQUIRED (enum css/device); css matches
      // the CSS-pixel semantics of the decoded width/height. Verified
      // against the served schema during the ④-3 real-server gate.
      arguments: { type: 'png', scale: 'css' },
      signal
    });
    if (outcome.record.state !== 'succeeded')
      throw new Error(
        `capability_unavailable: browser_take_screenshot 失败（${outcome.record.state}${
          outcome.record.failure ? `：${outcome.record.failure}` : ''
        }）`
      );
    const block = imageOf(outcome.record.result);
    if (!block) throw new Error('capability_unavailable: 截图结果不包含图像块');
    const bounded = await decodeBoundedImage(block.mimeType, block.data);
    if ('code' in bounded) throw new Error(`${bounded.code}: ${bounded.message}`);
    const written = await this.options.attachments.write({
      ownerSubjectId: envelope.subjectId,
      runId: envelope.runId,
      mimeType: bounded.mimeType,
      byteSize: bounded.byteSize,
      digest: bounded.digest,
      bytes: bounded.bytes
    });
    return {
      part: {
        mode: 'image',
        attachmentRef: written.attachmentId,
        frameRef: `mcp:${newEntityId()}`,
        mimeType: bounded.mimeType,
        byteSize: bounded.byteSize,
        widthPx: bounded.widthPx,
        heightPx: bounded.heightPx,
        transform: identityTransform(session.revision, bounded.widthPx, bounded.heightPx)
      }
    };
  }

  /** A dispatched call may have changed the page — conservatively bump. */
  private bumpAfterDispatch(session: ResourceSession, receipt: ActionReceipt): void {
    if (
      receipt.execution === 'completed' ||
      receipt.execution === 'failed' ||
      receipt.execution === 'unknown'
    )
      session.revision++;
  }
}

function pluginOf(
  connection: ApprovedMcpConnection,
  providerVersion: string
): NonNullable<InvocationContext['tool']>['plugin'] {
  return {
    installationId: connection.installationId,
    installationControlVersion: 1,
    packageKey: 'browser-use-mcp',
    packageVersion: providerVersion,
    packageDigest: 'reference'
  };
}

function refusedReceipt(
  operationId: string,
  code: 'observation_stale' | 'target_changed' | 'capability_unavailable',
  message: string
): ActionReceipt {
  return {
    operationId,
    execution: 'rejected',
    effect: 'none',
    verification: 'not_checked',
    attachmentIds: [],
    errorCode: code,
    errorDetail: message.slice(0, 500)
  };
}

/** Map one tools/call outcome onto the SAME receipt discipline as the SDK provider. */
function outcomeToReceipt(operationId: string, outcome: McpCallOutcome): ActionReceipt {
  const record = outcome.record;
  const base = { operationId, attachmentIds: [] as string[] };
  if (record.state === 'succeeded')
    return { ...base, execution: 'completed', effect: 'possible', verification: 'not_checked' };
  if (record.state === 'tool-error')
    // The tool ran and reported failure — the input may have reached the page.
    return {
      ...base,
      execution: 'failed',
      effect: 'possible',
      verification: 'not_checked',
      errorCode: 'target_changed',
      errorDetail: boundedDetail(textOf(record.result) || `tool error ${record.id}`)
    };
  if (record.state === 'refused')
    return {
      ...base,
      execution: 'rejected',
      effect: 'none',
      verification: 'not_checked',
      errorCode: mapFailure(record.failure),
      errorDetail: boundedDetail(`refused: ${record.failure ?? 'unknown'}`)
    };
  // 'unknown': sent but unconfirmed — the honest crash-window answer.
  return { ...base, execution: 'unknown', effect: 'possible', verification: 'not_checked' };
}

function mapFailure(failure: string | null | undefined): InteractionErrorCode {
  switch (failure) {
    case 'connection_changed':
    case 'not_authorized':
    case 'authority_unavailable':
      return 'authorization_revoked';
    case 'intent_conflict':
    case 'session_busy':
      return 'resource_busy';
    case 'tool_missing':
    case 'invalid_arguments':
    case 'invalid_output':
    case 'credential_in_catalog':
    case 'duplicate_tool':
    case 'tool_limit':
    case 'page_limit':
      return 'capability_unavailable';
    case 'result_too_large':
      return 'result_too_large';
    case 'cleanup_failed':
    case 'cleanup_unconfirmed':
      return 'cleanup_failed';
    default:
      return 'capability_unavailable';
  }
}

function boundedDetail(value: string): string {
  return value.slice(0, 500);
}

/** First text content block of a CallToolResult, bounded. */
function textOf(result: unknown): string {
  if (!result || typeof result !== 'object') return '';
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return '';
  for (const block of content) {
    if (
      block &&
      typeof block === 'object' &&
      (block as { type?: unknown }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string'
    )
      return (block as { text: string }).text.slice(0, 4_000);
  }
  return '';
}

/** First image content block of a CallToolResult. */
function imageOf(result: unknown): { mimeType: string; data: string } | null {
  if (!result || typeof result !== 'object') return null;
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (
      block &&
      typeof block === 'object' &&
      (block as { type?: unknown }).type === 'image' &&
      typeof (block as { data?: unknown }).data === 'string'
    ) {
      const record = block as { data: string; mimeType?: unknown };
      return {
        mimeType: typeof record.mimeType === 'string' ? record.mimeType : 'image/png',
        data: record.data
      };
    }
  }
  return null;
}

function mapCloseReason(reason: string): CloseReceipt['reason'] {
  if (reason.startsWith('user_stop')) return 'user_stop';
  if (reason.startsWith('idle')) return 'idle_timeout';
  if (reason.startsWith('drain')) return 'drain';
  if (reason.startsWith('revoke')) return 'revoked';
  if (reason.startsWith('host')) return 'host_shutdown';
  return 'error';
}
