import {
  ChannelError,
  validChannelProvider,
  type ChannelProvider,
  type RunCompletionRoute
} from './types.js';
import {
  CHANNEL_DEFERRED_TEXT,
  CHANNEL_EMPTY_ANSWER_TEXT,
  CHANNEL_FAILURE_NOTICE_TEXT,
  CHANNEL_STATUS_NOTICE_TEXT,
  OutboundService,
  type OutboundOptions
} from './outbound.js';
import { MAX_CHANNEL_TEXT_LENGTH, type ChannelContent } from './content.js';

/**
 * Channel run completion, ported from the legacy Go
 * `messaging/service/execution.go` + `run_completion_reconciler.go`. One
 * driven run turns into at most one durable reply; cancelled or interrupted
 * runs stay silent. The reconciler's route lease is fenced so a process that
 * stalls past its lease cannot overwrite a newer checker's decision.
 */

/** Legacy RunOutcome: the terminal result of one channel-driven run. */
export interface RunOutcome {
  readonly state: string;
  readonly answer: string;
  readonly failureCode: string;
  readonly content?: ChannelContent;
}

/** Legacy RunLaunchRequest: one admitted channel run plus provider routing. */
export interface RunLaunchRequest {
  readonly actor: { tenantId: string; userId: string };
  readonly collaborationId: string;
  readonly runId: string;
  readonly provider: ChannelProvider;
  readonly accountId: string;
  readonly authorizationKey?: string;
  readonly providerConversation: string;
}

/** Legacy RunOutcomeReader: projects the durable state of an admitted run. */
export interface RunOutcomeReader {
  outcome(request: RunLaunchRequest): Promise<RunOutcome>;
}

/** Legacy RunCompletion: receives the run outcome exactly once per driven run. */
export interface RunCompletion {
  runFinished(request: RunLaunchRequest, outcome: RunOutcome): Promise<void>;
}

/** Legacy RunCompletionRouteStore: fenced route persistence. */
export interface RunCompletionRouteStore {
  register(route: RunCompletionRoute): Promise<void>;
  claimDue(now: Date, staleBefore: Date, limit: number): Promise<RunCompletionRoute[]>;
  release(runId: string, fenceToken: number, nextCheckAt: Date, releasedAt: Date): Promise<boolean>;
  complete(runId: string, fenceToken: number, completedAt: Date): Promise<boolean>;
}

/** Legacy RunCompletionRouteRegistrar. */
export interface RunCompletionRouteRegistrar {
  register(request: RunLaunchRequest): Promise<void>;
}

/** Legacy OutboundRunCompletion: terminal/deferred outcomes become one outbox row. */
export class OutboundRunCompletion implements RunCompletion {
  constructor(private readonly outbound: OutboundService) {}

  async runFinished(request: RunLaunchRequest, outcome: RunOutcome): Promise<void> {
    await this.enqueueFinished(request, outcome);
  }

  /**
   * Legacy EnqueueFinished: records a terminal or deferred reply and reports
   * whether the route is resolved. Silent terminal outcomes are resolved
   * without an outbox row; active outcomes stay pending for the next pass.
   */
  async enqueueFinished(request: RunLaunchRequest, outcome: RunOutcome): Promise<boolean> {
    let kind: 'final_reply' | 'failure_notice' | '' = '';
    let text = '';
    let resolved = true;
    switch (outcome.state) {
      case 'succeeded':
      case 'partial':
        kind = 'final_reply';
        text = outcome.answer.trim() === '' ? CHANNEL_EMPTY_ANSWER_TEXT : outcome.answer.trim();
        break;
      case 'failed':
        kind = 'failure_notice';
        text = CHANNEL_FAILURE_NOTICE_TEXT;
        break;
      default:
        if (outcome.state.startsWith('waiting')) {
          kind = 'final_reply';
          text = CHANNEL_DEFERRED_TEXT;
        } else if (
          outcome.state !== 'paused' &&
          outcome.state !== 'interrupted' &&
          outcome.state !== 'cancelled'
        ) {
          resolved = false;
        }
    }
    if (!resolved) return false;
    if (kind === '') return true;
    let content =
      outcome.state === 'succeeded' || outcome.state === 'partial' ? outcome.content : undefined;
    const reply = content?.type === 'text' || content?.type === 'markdown' ? content.text : text;
    if (
      content?.type !== 'card' &&
      content?.type !== 'genui' &&
      reply.length > MAX_CHANNEL_TEXT_LENGTH
    ) {
      // One delivery key per run. Keep the full reply in the Session and send a plain excerpt.
      const limit = 1024;
      const end = reply.codePointAt(limit - 1)! > 0xffff ? limit - 1 : limit;
      text = reply.slice(0, end).trimEnd() + '…\n\n回复较长，请在 KeeCo 工作台查看完整内容。';
      content = undefined;
    }
    await this.outbound.enqueue({
      actor: request.actor,
      collaborationId: request.collaborationId,
      runId: request.runId,
      provider: request.provider,
      accountId: request.accountId,
      ...(request.authorizationKey ? { authorizationKey: request.authorizationKey } : {}),
      providerConversation: request.providerConversation,
      kind,
      text,
      ...(content ? { content } : {})
    });
    return true;
  }
}

/** Legacy EnqueueStatusNotice: the optional "received, processing" acknowledgment. */
export async function enqueueStatusNotice(
  outbound: OutboundService | null,
  request: RunLaunchRequest
): Promise<void> {
  if (outbound === null) return;
  try {
    await outbound.enqueue({
      actor: request.actor,
      collaborationId: request.collaborationId,
      runId: request.runId,
      provider: request.provider,
      accountId: request.accountId,
      ...(request.authorizationKey ? { authorizationKey: request.authorizationKey } : {}),
      providerConversation: request.providerConversation,
      kind: 'status_notice',
      text: CHANNEL_STATUS_NOTICE_TEXT
    });
  } catch {
    // Legacy: enqueue failure is logged, never surfaced to the webhook — the
    // durable admission already succeeded.
  }
}

/**
 * Legacy RunCompletionReconciler: persists channel reply destinations at
 * admission and later projects terminal run state into the outbound outbox.
 * The composition root drives the scan interval by calling reconcileOnce.
 */
export class RunCompletionReconciler implements RunCompletionRouteRegistrar {
  private readonly scanIntervalMsValue: number;
  private readonly batchSize: number;
  private readonly leaseMs: number;
  private readonly now: () => Date;

  constructor(
    private readonly store: RunCompletionRouteStore,
    private readonly outcomes: RunOutcomeReader,
    private readonly completion: OutboundRunCompletion,
    options: OutboundOptions = {}
  ) {
    this.scanIntervalMsValue =
      options.scanIntervalMs && options.scanIntervalMs > 0 ? options.scanIntervalMs : 2000;
    this.batchSize = options.batchSize && options.batchSize > 0 ? options.batchSize : 8;
    this.leaseMs = options.leaseMs && options.leaseMs > 0 ? options.leaseMs : 120_000;
    this.now = options.now ?? (() => new Date());
  }

  /** Legacy scan interval; the composition root drives reconcileOnce. */
  get scanIntervalMs(): number {
    return this.scanIntervalMsValue;
  }

  /** Legacy Register: trim + validate, then persist the pending route. */
  async register(request: RunLaunchRequest): Promise<void> {
    const tenantId = request.actor.tenantId.trim();
    const userId = request.actor.userId.trim();
    const collaborationId = request.collaborationId.trim();
    const runId = request.runId.trim();
    const accountId = request.accountId.trim();
    const providerConversation = request.providerConversation.trim();
    if (
      tenantId === '' ||
      userId === '' ||
      collaborationId === '' ||
      runId === '' ||
      !validChannelProvider(request.provider) ||
      accountId === '' ||
      providerConversation === ''
    )
      throw new ChannelError('channel_route_invalid', 'messaging: run completion route is invalid');
    const now = this.now();
    await this.store.register({
      runId,
      tenantId,
      userId,
      collaborationId,
      provider: request.provider,
      accountId,
      ...(request.authorizationKey ? { authorizationKey: request.authorizationKey } : {}),
      providerConversation,
      state: 'pending',
      nextCheckAt: now,
      fenceToken: 0,
      createdAt: now,
      updatedAt: now,
      completedAt: null
    });
  }

  /** Legacy ReconcileOnce: one bounded pass over due routes. */
  async reconcileOnce(): Promise<number> {
    const now = this.now();
    const routes = await this.store.claimDue(
      now,
      new Date(now.getTime() - this.leaseMs),
      this.batchSize
    );
    let completed = 0;
    for (const route of routes) {
      if (await this.reconcileRoute(route)) completed += 1;
    }
    return completed;
  }

  private async reconcileRoute(route: RunCompletionRoute): Promise<boolean> {
    const request: RunLaunchRequest = {
      actor: { tenantId: route.tenantId, userId: route.userId },
      collaborationId: route.collaborationId,
      runId: route.runId,
      provider: route.provider,
      accountId: route.accountId,
      ...(route.authorizationKey ? { authorizationKey: route.authorizationKey } : {}),
      providerConversation: route.providerConversation
    };
    let outcome: RunOutcome;
    try {
      outcome = await this.outcomes.outcome(request);
    } catch {
      await this.release(route);
      return false;
    }
    let resolved: boolean;
    try {
      resolved = await this.completion.enqueueFinished(request, outcome);
    } catch {
      await this.release(route);
      return false;
    }
    if (!resolved) {
      await this.release(route);
      return false;
    }
    return this.store.complete(route.runId, route.fenceToken, this.now());
  }

  /** Legacy release: back to pending after one scan interval, fenced. */
  private async release(route: RunCompletionRoute): Promise<void> {
    const now = this.now();
    await this.store
      .release(
        route.runId,
        route.fenceToken,
        new Date(now.getTime() + this.scanIntervalMsValue),
        now
      )
      .catch(() => undefined);
  }
}
