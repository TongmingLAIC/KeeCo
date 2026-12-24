import type { RemoteAttachmentBridge } from './remote-attachments.js';
import { newEntityId } from '@keeco/ids';
import type {
  ActionReceipt,
  CloseReceipt,
  InteractionError,
  Observation,
  ProviderCapabilities,
  ResourceBinding,
  WaitRequest
} from '@keeco/interaction-contracts';
import {
  actionReceiptSchema,
  interactionErrorSchema,
  providerCapabilitiesSchema
} from '@keeco/interaction-contracts';
import type {
  ObserveRequest,
  BrowserDriverProvider,
  DownloadOutcome,
  ResourceBindingOpen,
  TrustedExecutionEnvelope,
  TrustedResourceSpec,
  ValidatedAction
} from '@keeco/interaction-runtime';
import type { WaitResult } from '@keeco/interaction-runtime';
import { actionArgsDigest } from '@keeco/interaction-runtime';
import type {
  BrokerResultSink,
  BrokerStaging,
  NodeCapabilitiesCache,
  NodeDispatchExecutor,
  NodeExecutor
} from '@keeco/interaction-node';
import { NodeBrokerClient } from '@keeco/interaction-node';
import {
  remoteCallSchema,
  remoteCallDigest,
  remoteCallEffect,
  remoteCallEnvelopeBinding,
  remoteCallProviderId,
  type RemoteCall
} from './remote-codec.js';

/**
 * Remote browser provider pair — WP10 remote-provider slice (design §14
 * companion). Two classes, one codec:
 *
 *   NodeBrowserExecutor   node process — implements the node wire contract's
 *                         NodeExecutor seam over a REAL local
 *                         BrowserDriverProvider (the pinned Playwright
 *                         adapter). Args arrive by broker reference, the
 *                         payload goes back BEFORE the effect settles, and
 *                         the journal's execute-exactly-once discipline
 *                         stays fully in NodeRemoteLink.
 *
 *   RemoteBrowserProvider control plane — implements the SAME
 *                         BrowserDriverProvider surface the browser-use
 *                         service already consumes, so a remote node slots
 *                         in as a provider without a service rewrite. Every
 *                         call stages its args, dispatches one §14 envelope
 *                         (fence = wall clock, monotonic across CP
 *                         restarts) and resolves from the broker result.
 *
 * Honest first-slice limitations (refused, never silently degraded):
 * file transfer (downloads/uploads) is not bridged over the broker yet —
 * collectDeliveries and uploadFromAttachment refuse capability_unavailable.
 */

const INVALID_REQUEST: InteractionError = {
  code: 'invalid_request',
  message: 'remote call payload failed validation',
  recovery: 'reconfigure',
  retryable: false
};

function asInteractionError(error: unknown): InteractionError {
  const parsed = interactionErrorSchema.safeParse(error);
  if (parsed.success) return parsed.data;
  return {
    code: 'capability_unavailable',
    message: `remote provider failure: ${String((error as Error)?.message ?? error).slice(0, 160)}`,
    recovery: 'reconfigure',
    retryable: false
  };
}

function nodeOffline(detail: string): InteractionError {
  return {
    code: 'node_offline',
    message: `remote node unreachable: ${detail.slice(0, 160)}`,
    recovery: 'retry',
    retryable: true
  };
}

// ---- node side ----------------------------------------------------------------

export interface NodeBrowserExecutorOptions {
  /** The real local driver adapter this node serves (pinned Playwright). */
  readonly provider: BrowserDriverProvider;
  readonly broker: NodeBrokerClient;
  /**
   * Pairing-alias translation for open specs: the control plane
   * addresses this node under the ALIAS its pairing granted, while the local
   * driver validates spec.providerId against its real family id. The map
   * (alias → real provider id) comes from the node's own credential claims;
   * an un-mapped alias passes through unchanged and fails the driver's own
   * check honestly.
   */
  readonly providerAliases?: ReadonlyMap<string, string>;
  readonly attachments?: RemoteAttachmentBridge;
}

/**
 * Node-side execution seam: one verified, journal-admitted envelope → one
 * provider call. The broker payload is fetched AFTER the journal accepted
 * (so a refused envelope never reads args) and the answer is published
 * BEFORE the effect is journaled — the control plane may therefore treat
 * "settled" as "result available".
 */
export class NodeBrowserExecutor implements NodeExecutor {
  constructor(private readonly options: NodeBrowserExecutorOptions) {}

  async execute(input: {
    envelope: Parameters<NodeExecutor['execute']>[0]['envelope'];
    operationId: string;
  }): ReturnType<NodeExecutor['execute']> {
    const { envelope, operationId } = input;
    const fetched = await this.options.broker.getArgs({
      invocationId: envelope.invocationId,
      argsDigest: envelope.argsDigest
    });
    if (fetched.status !== 'ok') {
      // Args unreachable or digest-mismatched: the operation can never run —
      // settle failed with the honest reason published for the caller.
      await this.options.broker.putResult({
        invocationId: envelope.invocationId,
        operationId,
        result: {
          ok: false,
          error:
            fetched.status === 'miss'
              ? INVALID_REQUEST
              : { ...INVALID_REQUEST, message: 'staged args digest mismatch' }
        }
      });
      return { execution: 'failed', effect: 'none' };
    }
    const parsed = remoteCallSchema.safeParse(fetched.value.args);
    if (!parsed.success) {
      // Field PATHS only — never the values (staged args can carry page
      // content). Without this the operator sees a generic rejection with
      // zero signal about which field the two sides disagree on.
      console.error(
        `[node-executor] remote call payload rejected: ${parsed.error.issues
          .map((issue) => `${issue.path.join('.') || '<root>'}(${issue.code})`)
          .join(', ')
          .slice(0, 400)}`
      );
      await this.options.broker.putResult({
        invocationId: envelope.invocationId,
        operationId,
        result: { ok: false, error: INVALID_REQUEST }
      });
      return { execution: 'failed', effect: 'none' };
    }
    const call = parsed.data;

    // The provider's own timeouts ride the envelope deadline: the node has
    // already refused anything past it, so the remaining budget is the cap.
    const signal = AbortSignal.timeout(Math.max(1, envelope.deadlineMs - Date.now()));
    let value: unknown;
    try {
      value = await (this.options.attachments
        ? this.options.attachments.withInvocation(envelope.invocationId, () =>
            this.invoke(call, signal)
          )
        : this.invoke(call, signal));
    } catch (error) {
      const interaction = asInteractionError(error);
      await this.options.broker.putResult({
        invocationId: envelope.invocationId,
        operationId,
        result: { ok: false, error: interaction }
      });
      // The action may have partially applied before failing — the journal
      // records the effect class honestly for exactly-once reconciliation.
      return { execution: 'failed', effect: remoteCallEffect(call) };
    }
    const published = await this.options.broker.putResult({
      invocationId: envelope.invocationId,
      operationId,
      result: { ok: true, value }
    });
    if (published.status !== 'ok') {
      // Executed but undeliverable: the receipt still tells the truth
      // (completed + effect class); the control plane will fail its result
      // wait and surface the honest node_offline to its caller.
      return this.effectOf(call, value);
    }
    return this.effectOf(call, value);
  }

  private effectOf(call: RemoteCall, value: unknown): Awaited<ReturnType<NodeExecutor['execute']>> {
    if (call.op !== 'act') return { execution: 'completed', effect: remoteCallEffect(call) };
    const receipt = actionReceiptSchema.parse(value);
    if (receipt.operationId !== call.tee.operationId)
      throw new Error('Business receipt identity mismatch');
    return {
      execution: receipt.execution,
      effect: receipt.effect,
      business: { receipt, actionDigest: actionArgsDigest(call.action) }
    };
  }

  private async invoke(call: RemoteCall, signal: AbortSignal): Promise<unknown> {
    switch (call.op) {
      case 'open': {
        // The authoritative activation travels with the call: the node-side
        // provider engages the same restart-detection binding checks the
        // local driver would.
        this.options.provider.noteBinding(call.spec.resourceId, {
          activationId: call.activation.activationId,
          generation: call.activation.generation
        });
        const aliased = this.options.providerAliases?.get(call.spec.providerId);
        const spec = aliased === undefined ? call.spec : { ...call.spec, providerId: aliased };
        return await this.options.provider.open(spec, signal);
      }
      case 'close':
        return await this.options.provider.close(call.binding, call.reason);
      case 'observe':
        return await this.options.provider.observe(call.binding, call.request, call.tee, signal);
      case 'act':
        return await this.options.provider.act({ action: call.action }, call.tee, signal);
      case 'wait':
        return await this.options.provider.wait(call.binding, call.request, call.tee, signal);
      case 'navigate':
        return await this.options.provider.navigate(call.binding, call.url, {
          ...(call.timeoutMs !== undefined ? { timeoutMs: call.timeoutMs } : {})
        });
      case 'navigationInfo':
        if (!this.options.provider.navigationInfo)
          throw new Error('capability_unavailable: browser history unavailable');
        return this.options.provider.navigationInfo(call.binding);
      case 'navigateHistory':
        if (!this.options.provider.navigateHistory)
          throw new Error('capability_unavailable: browser history unavailable');
        await this.options.provider.navigateHistory(call.binding, call.command);
        return { navigated: true };
      case 'tabs':
        return await this.options.provider.tabs(call.binding);
      case 'read':
        return await this.options.provider.read(call.binding, call.tee, call.budgetChars);
      case 'files':
        return this.options.provider.collectDeliveries(call.binding, call.tee);
      case 'upload':
        return this.options.provider.uploadFromAttachment(call.binding, call.tee, call.input);
      case 'diagnostics':
        return await this.options.provider.diagnostics(call.binding);
    }
  }
}

// ---- control-plane side --------------------------------------------------------

export interface RemoteBrowserProviderOptions {
  /** The node this provider fronts (pairing credential subject). */
  readonly nodeId: string;
  /** The provider alias the pairing scoped this node's browser family to. */
  readonly providerId: string;
  readonly dispatch: NodeDispatchExecutor;
  readonly staging: BrokerStaging;
  readonly results: BrokerResultSink;
  readonly capabilities: NodeCapabilitiesCache;
  /**
   * The authoritative activation lookup for open(): provision has already
   * started the activation before the provider is called, and the node needs
   * the real {activationId, generation} for its binding checks.
   */
  readonly bindingOf: (
    resourceId: string
  ) => Promise<{ activationId: string; generation: number } | null>;
  readonly defaultDeadlineMs?: number;
  readonly resultGraceMs?: number;
  readonly now?: () => number;
  readonly newId?: () => string;
}

interface RemoteDispatchDeps {
  readonly dispatch: NodeDispatchExecutor;
  readonly staging: BrokerStaging;
  readonly results: BrokerResultSink;
}

/** Shared round-trip used by every provider method. */
async function remoteRoundTrip<T>(
  deps: RemoteDispatchDeps,
  input: {
    nodeId: string;
    providerId: string;
    call: RemoteCall;
    deadlineMs: number;
    resultGraceMs: number;
    newId: () => string;
  }
): Promise<T> {
  const invocationId = input.call.op === 'act' ? input.call.tee.invocationId : input.newId();
  const argsDigest = remoteCallDigest(input.call);
  deps.staging.stage({ invocationId, argsDigest, args: input.call, nodeId: input.nodeId });
  const outcome = await deps.dispatch.execute({
    nodeId: input.nodeId,
    kind: 'command',
    requireReconciled: input.call.op === 'open',
    capability: { kind: 'browser', provider: input.providerId },
    runId: runIdOf(input.call, input.newId),
    binding: remoteCallEnvelopeBinding(input.call),
    // Transport-level fence: wall clock is monotonic across control-plane
    // restarts, which a per-resource counter derived from CP memory is not.
    fence: Date.now(),
    argsDigest,
    deadlineMs: input.deadlineMs,
    // The staged args and the envelope must share ONE invocation id — the
    // node fetches the payload by the id the envelope carries.
    invocationId
  });
  if (outcome.status === 'refused') {
    if (outcome.reason === 'out_of_scope' || outcome.reason === 'no_secret')
      throw asInteractionError({
        code: 'capability_unavailable',
        message: `node refused dispatch (${outcome.reason})`,
        recovery: 'reconfigure',
        retryable: false
      });
    throw nodeOffline(outcome.reason);
  }
  if (outcome.status === 'sent') throw nodeOffline('cancel sent for a command call');
  // The node PUTs the result before settling the effect, so by the time the
  // receipt arrived the payload is staged — a short grace covers transport
  // reordering between the two channels.
  const waited = await deps.results.awaitResult({
    invocationId,
    timeoutMs: input.resultGraceMs
  });
  if (waited.status === 'timeout')
    throw nodeOffline(`result not delivered for settled invocation ${invocationId}`);
  const entry = waited.entry;
  if (
    entry.result === null ||
    typeof entry.result !== 'object' ||
    !('ok' in entry.result) ||
    typeof (entry.result as { ok?: unknown }).ok !== 'boolean'
  )
    throw asInteractionError({ ...INVALID_REQUEST, message: 'node result payload malformed' });
  const payload = entry.result as { ok: boolean; value?: unknown; error?: unknown };
  if (!payload.ok) throw asInteractionError(payload.error);
  return payload.value as T;
}

function runIdOf(call: RemoteCall, newId: () => string): string {
  return 'tee' in call ? call.tee.runId : newId();
}

export class RemoteBrowserProvider implements BrowserDriverProvider {
  private readonly options: Required<
    Pick<RemoteBrowserProviderOptions, 'defaultDeadlineMs' | 'resultGraceMs' | 'now' | 'newId'>
  > &
    RemoteBrowserProviderOptions;

  constructor(options: RemoteBrowserProviderOptions) {
    this.options = {
      defaultDeadlineMs: 60_000,
      resultGraceMs: 5_000,
      now: () => Date.now(),
      newId: newEntityId,
      ...options
    };
  }

  async describe(): Promise<ProviderCapabilities> {
    const snapshot = this.options.capabilities.snapshot(this.options.nodeId);
    if (snapshot === null)
      return unavailable(
        `node ${this.options.nodeId} has not pushed provider capabilities (or they expired)`
      );
    const report = snapshot.reports.find((entry) => entry.providerId === this.options.providerId);
    if (report === undefined)
      return unavailable(
        `node ${this.options.nodeId} did not report provider ${this.options.providerId}`
      );
    if (!report.available)
      return unavailable(report.availabilityReason ?? `node reports provider unavailable`);
    const parsed = providerCapabilitiesSchema.safeParse(report.capabilities);
    if (!parsed.success)
      return unavailable(
        `node capabilities payload failed validation (${parsed.error.issues.length} issues)`
      );
    // Present the PAIRING ALIAS as this provider's identity: the resource
    // spec built from describe() carries providerId into routing and the
    // store, so it must be the alias the router and registry key on — the
    // node's real family id ('playwright') is translation detail the node
    // applies on its side of the wire (NodeBrowserExecutor.providerAliases).
    return { ...parsed.data, providerId: this.options.providerId };
  }

  registeredAttachRefs(): string[] {
    const snapshot = this.options.capabilities.snapshot(this.options.nodeId);
    if (snapshot === null) return [];
    return [
      ...(snapshot.reports.find((entry) => entry.providerId === this.options.providerId)
        ?.attachRefs ?? [])
    ];
  }

  /** No local driver sessions — the real count lives node-side. */
  sessionCount(): number {
    return 0;
  }

  async open(spec: TrustedResourceSpec, _signal: AbortSignal): Promise<ResourceBindingOpen> {
    if (spec.executionNodeId && spec.executionNodeId !== this.options.nodeId)
      throw asInteractionError({
        code: 'authorization_revoked',
        message: 'Resource is sealed to another execution node',
        recovery: 'stop',
        retryable: false
      });
    if (spec.providerId !== this.options.providerId)
      throw asInteractionError({
        ...INVALID_REQUEST,
        message: `spec provider ${spec.providerId} is not this remote provider (${this.options.providerId})`
      });
    const activation = await this.options.bindingOf(spec.resourceId);
    if (activation === null)
      throw asInteractionError({
        ...INVALID_REQUEST,
        message: `no live activation for resource ${spec.resourceId}`
      });
    const opened = await this.roundTrip<ResourceBindingOpen>({
      op: 'open',
      spec,
      activation
    });
    return opened;
  }

  async observe(
    binding: ResourceBinding,
    request: ObserveRequest,
    envelope: TrustedExecutionEnvelope,
    _signal: AbortSignal
  ): Promise<Observation> {
    return await this.roundTrip<Observation>({ op: 'observe', binding, request, tee: envelope });
  }

  async act(
    validated: ValidatedAction,
    envelope: TrustedExecutionEnvelope,
    _signal: AbortSignal
  ): Promise<ActionReceipt> {
    try {
      return await this.roundTrip<ActionReceipt>({
        op: 'act',
        binding: envelope.binding,
        action: validated.action,
        tee: envelope
      });
    } catch (error) {
      // Provider-refused actions surface as receipts, not throws — the same
      // contract the local Playwright adapter follows.
      const interaction = asInteractionError(error);
      return {
        operationId: envelope.operationId,
        execution: interaction.code === 'node_offline' ? 'unknown' : 'failed',
        effect: interaction.code === 'node_offline' ? 'possible' : 'none',
        verification: 'not_checked',
        attachmentIds: [],
        errorCode: interaction.code,
        errorDetail: interaction.message
      };
    }
  }

  async wait(
    binding: ResourceBinding,
    request: WaitRequest,
    envelope: TrustedExecutionEnvelope,
    _signal: AbortSignal
  ): Promise<WaitResult> {
    return await this.roundTrip<WaitResult>({ op: 'wait', binding, request, tee: envelope });
  }

  async navigate(
    binding: ResourceBinding,
    url: string,
    options?: { timeoutMs?: number }
  ): Promise<{ url: string; revision: number }> {
    return await this.roundTrip<{ url: string; revision: number }>({
      op: 'navigate',
      binding,
      url,
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {})
    });
  }

  async navigationInfo(binding: ResourceBinding) {
    return this.roundTrip<{
      url: string;
      title: string;
      canGoBack: boolean;
      canGoForward: boolean;
    }>({ op: 'navigationInfo', binding });
  }

  async navigateHistory(binding: ResourceBinding, command: 'back' | 'forward' | 'reload') {
    await this.roundTrip({ op: 'navigateHistory', binding, command });
  }

  async tabs(
    binding: ResourceBinding
  ): Promise<Array<{ targetRef: string; url: string; title: string }>> {
    return await this.roundTrip<Array<{ targetRef: string; url: string; title: string }>>({
      op: 'tabs',
      binding
    });
  }

  async read(
    binding: ResourceBinding,
    envelope: TrustedExecutionEnvelope,
    budgetChars?: number
  ): Promise<{ text: string; truncated: boolean; revision: number; title?: string; url?: string }> {
    return await this.roundTrip<{
      text: string;
      truncated: boolean;
      revision: number;
      title?: string;
      url?: string;
    }>({
      op: 'read',
      binding,
      tee: envelope,
      ...(budgetChars !== undefined ? { budgetChars } : {})
    });
  }

  async collectDeliveries(
    binding: ResourceBinding,
    envelope: TrustedExecutionEnvelope
  ): Promise<DownloadOutcome[]> {
    return this.roundTrip<DownloadOutcome[]>({ op: 'files', binding, tee: envelope });
  }

  async uploadFromAttachment(
    binding: ResourceBinding,
    envelope: TrustedExecutionEnvelope,
    input: { attachmentId: string; targetRef: string; observationRevision: number }
  ): Promise<void | InteractionError> {
    return this.roundTrip<void | InteractionError>({ op: 'upload', binding, tee: envelope, input });
  }

  async diagnostics(binding: ResourceBinding): Promise<{ console: unknown[]; network: unknown[] }> {
    return await this.roundTrip<{ console: unknown[]; network: unknown[] }>({
      op: 'diagnostics',
      binding
    });
  }

  async close(binding: ResourceBinding, reason: string): Promise<CloseReceipt> {
    const parsedReason = parseCloseReason(reason);
    return await this.roundTrip<CloseReceipt>({ op: 'close', binding, reason: parsedReason });
  }

  /** Binding authority is the control-plane store; node-side checks ride ops. */
  noteBinding(): void {
    /* intentionally empty */
  }

  /** No local surface — the live revision lives node-side. */
  surfaceRevision(): number | null {
    return null;
  }

  private roundTrip<T>(call: RemoteCall): Promise<T> {
    return remoteRoundTrip<T>(
      {
        dispatch: this.options.dispatch,
        staging: this.options.staging,
        results: this.options.results
      },
      {
        nodeId: this.options.nodeId,
        providerId: call.op === 'open' ? this.options.providerId : remoteCallProviderId(call),
        call,
        deadlineMs:
          this.options.now() +
          (call.op === 'navigate' && call.timeoutMs !== undefined
            ? call.timeoutMs + 10_000
            : this.options.defaultDeadlineMs),
        resultGraceMs: this.options.resultGraceMs,
        newId: this.options.newId
      }
    );
  }
}

function unavailable(reason: string): ProviderCapabilities {
  // Minimal honest capabilities payload: unavailable with the precise reason.
  // The full surface arrives from the node's own describe() once pushed.
  return {
    protocolVersion: { major: 1, minor: 0 },
    providerId: 'unavailable',
    providerVersion: '0.0.0',
    surfaceKinds: ['web'],
    observationModes: ['dom'],
    actions: ['activate'],
    executionModes: ['foreground'],
    backgroundActions: [],
    viewTransports: ['none'],
    fileTransfer: { download: false, upload: false },
    inputModalities: ['mouse', 'keyboard'],
    platform: { os: 'other', arch: 'other' },
    permissionStates: [],
    available: false,
    availabilityReason: reason
  };
}

function parseCloseReason(reason: string): CloseReceipt['reason'] {
  const reasons = [
    'user_stop',
    'idle_timeout',
    'error',
    'drain',
    'revoked',
    'host_shutdown'
  ] as const;
  return reasons.includes(reason as CloseReceipt['reason'])
    ? (reason as CloseReceipt['reason'])
    : 'error';
}
