import type { ChannelRoutingIdentity } from './account-history.js';
import {
  ChannelError,
  normalizeInboundMessage,
  stableChannelId,
  validInboundMessage,
  type ChannelProvider,
  type InboundMessage
} from './types.js';
import {
  enqueueStatusNotice,
  type OutboundRunCompletion,
  type RunCompletion,
  type RunCompletionRouteRegistrar,
  type RunLaunchRequest
} from './completion.js';
import type { OutboundService } from './outbound.js';
import { parseChannelInput, type ChannelInput } from './content.js';

/**
 * Channel inbound admission (P15 batch 3), ported from the legacy Go
 * `messaging/service/inbound.go`. Every admitted event flows: normalize +
 * validate → admission limiter (fail-closed — it is also the brute-force
 * bound on the binding-code flow) → identity resolution → Host tenant
 * restriction → stable command/session id derivation → conversation start →
 * persist the run-completion route BEFORE ack → optional status notice →
 * launch. Provider event redelivery is the crash-recovery path, so every
 * admission launches; the runtime side no-ops unless the run is still
 * received.
 */

/**
 * Legacy ChannelAdmissionLimiter: bounds inbound admission per provider +
 * provider user. Implementations MUST fail closed (reject) when the counter
 * store is unreachable — failing open would silently remove the only
 * brute-force protection on the binding flow.
 */
export interface ChannelAdmissionLimiter {
  allowChannelInbound(provider: ChannelProvider, providerUserId: string): Promise<void>;
}

/** Legacy ErrInboundRateLimited fault with the public Retry-After window. */
export class ChannelRateLimitError extends ChannelError {
  constructor(readonly retryAfterMs: number | null = null) {
    super('channel_rate_limited', 'Channel message rate limit exceeded.');
    this.name = 'ChannelRateLimitError';
  }
}

/** Legacy service.Actor. */
export interface ChannelActor {
  readonly tenantId: string;
  readonly userId: string;
}

/**
 * Legacy IdentityResolver (identity.ChannelAccess via the integration
 * adapter): unbound channel identities reject with ChannelError
 * channel_identity_unbound. The identity-side binding surface is the P01 gap;
 * until it lands this port stays unwired and admissions fail bounded.
 */
export interface ChannelIdentityResolver {
  resolveActor(
    provider: ChannelProvider,
    providerTenantId: string,
    providerUserId: string
  ): Promise<ChannelActor>;
}

/** Legacy StartConversationRequest. */
export interface StartConversationRequest {
  readonly actor: ChannelActor;
  readonly commandId: string;
  readonly requestKey: string;
  readonly sessionId: string;
  readonly triggerId: string;
  readonly message: string;
  readonly input?: ChannelInput;
}

/** Legacy ConversationAdmission. */
export interface ConversationAdmission {
  readonly sessionId: string;
  readonly conversationId: string;
  readonly created: boolean;
}

/** Legacy ConversationStarter (orchestration integration port). */
export interface ConversationStarter {
  startConversation(request: StartConversationRequest): Promise<ConversationAdmission>;
}

/** Legacy RunLauncher: drives one admitted run; completion receives its outcome. */
export interface RunLauncher {
  launch(request: RunLaunchRequest, completion: RunCompletion): Promise<void>;
}

/** Legacy InboundReceipt. */
export interface InboundReceipt {
  readonly provider: ChannelProvider;
  readonly providerEventId: string;
  readonly sessionId: string;
  readonly conversationId: string;
  readonly created: boolean;
}

export interface InboundServiceOptions {
  readonly routingIdentity?: ChannelRoutingIdentity;
  readonly identities: ChannelIdentityResolver;
  readonly conversations: ConversationStarter;
  /** Null launcher = admission-only profile: no route persistence, no launch. */
  readonly launcher: RunLauncher | null;
  readonly completion: OutboundRunCompletion | null;
  readonly routes: RunCompletionRouteRegistrar | null;
  /** Null outbound = status notices are skipped. */
  readonly outbound: OutboundService | null;
  readonly statusNotice: boolean;
  /** Null limiter = no admission budget (legacy: absent only without Redis). */
  readonly admissionLimiter: ChannelAdmissionLimiter | null;
  /** Legacy slog.WarnContext hook for launch failures; never surfaced. */
  readonly onWarn?: (message: string, context: Record<string, string>) => void;
}

/** Legacy InboundService. */
export class InboundService {
  private readonly onWarn: (message: string, context: Record<string, string>) => void;

  constructor(private readonly options: InboundServiceOptions) {
    if (!options.identities || !options.conversations)
      throw new ChannelError('channel_unavailable', 'messaging: channel is unavailable');
    if (options.launcher !== null && (!options.completion || !options.routes))
      throw new ChannelError('channel_unavailable', 'messaging: channel is unavailable');
    this.onWarn = options.onWarn ?? (() => {});
  }

  /** Legacy Admit: platform-origin events carry no Host tenant restriction. */
  admit(message: InboundMessage): Promise<InboundReceipt> {
    return this.admitChannel('', message);
  }

  /**
   * Legacy AdmitChannel: applies a Host-signed tenant restriction before
   * creating any conversation or run. Message bodies never choose the
   * platform actor.
   */
  async admitChannel(
    tenantId: string,
    message: InboundMessage,
    assertActive?: () => Promise<void>
  ): Promise<InboundReceipt> {
    await assertActive?.();
    const normalized = normalizeInboundMessage(message);
    if (!validInboundMessage(normalized))
      throw new ChannelError('channel_invalid', 'messaging: inbound message is invalid');
    if (this.options.admissionLimiter !== null)
      await this.options.admissionLimiter.allowChannelInbound(
        normalized.provider,
        normalized.providerUserId
      );
    const actor = await this.options.identities.resolveActor(
      normalized.provider,
      normalized.providerTenantId,
      normalized.providerUserId
    );
    if (actor.tenantId.trim() === '' || actor.userId.trim() === '')
      throw new ChannelError(
        'channel_identity_unbound',
        'messaging: channel identity is not bound'
      );
    if (tenantId !== '' && tenantId !== actor.tenantId)
      throw new ChannelError(
        'channel_event_unauthorized',
        'messaging: event authentication failed'
      );
    const routingAccountId =
      (await this.options.routingIdentity?.({
        tenantId: actor.tenantId,
        userId: actor.userId,
        provider: normalized.provider,
        accountId: normalized.accountId,
        providerConversation: normalized.providerConversation
      })) ?? normalized.accountId;
    const commandId = stableChannelId(
      'channel-event-',
      normalized.provider,
      routingAccountId,
      normalized.providerEventId
    );
    const sessionId = stableChannelId(
      'channel-session-',
      normalized.provider,
      routingAccountId,
      normalized.providerTenantId,
      normalized.providerConversation,
      actor.tenantId,
      actor.userId
    );
    await assertActive?.();
    const admission = await this.options.conversations.startConversation({
      actor,
      commandId,
      requestKey: commandId,
      sessionId,
      triggerId: commandId,
      message: normalized.text,
      input: parseChannelInput(normalized.text)
    });
    const launch: RunLaunchRequest = {
      actor,
      collaborationId: admission.sessionId,
      runId: admission.conversationId,
      provider: normalized.provider,
      accountId: normalized.accountId,
      ...(normalized.authorizationKey ? { authorizationKey: normalized.authorizationKey } : {}),
      providerConversation: normalized.providerConversation
    };
    // Persist the provider destination before acknowledging admission. Runtime
    // recovery may execute this run in another process after the original
    // callback is gone; without this row its final reply would be lost.
    if (this.options.launcher !== null) await this.options.routes!.register(launch);
    if (admission.created && this.options.statusNotice && this.options.outbound !== null)
      await enqueueStatusNotice(this.options.outbound, launch);
    if (this.options.launcher !== null) {
      // Launch on every admission, not only fresh ones: provider event
      // redelivery is the recovery path for runs whose first drive never
      // started. Launch failures are logged, never surfaced — the durable
      // route above is the recovery guarantee.
      try {
        await this.options.launcher.launch(launch, this.options.completion!);
      } catch (error) {
        this.onWarn('channel run launch failed', {
          collaboration_id: launch.collaborationId,
          run_id: launch.runId,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }
    return {
      provider: normalized.provider,
      providerEventId: normalized.providerEventId,
      sessionId: admission.sessionId,
      conversationId: admission.conversationId,
      created: admission.created
    };
  }
}

/**
 * Unwired ports (P01/P12 gaps): the identity binding surface and the
 * conversation/runtime bridge have not migrated yet. These stubs keep the
 * constructor contract honest while every admission fails bounded — never a
 * fake admission.
 */
export const unwiredChannelIdentities: ChannelIdentityResolver = {
  resolveActor: () =>
    Promise.reject(new ChannelError('channel_unavailable', 'messaging: channel is unavailable'))
};

export const unwiredConversationStarter: ConversationStarter = {
  startConversation: () =>
    Promise.reject(new ChannelError('channel_unavailable', 'messaging: channel is unavailable'))
};

/** Legacy MessagingBotLink: the shareable entry that opens the bot conversation. */
export interface MessagingBotLink {
  readonly appId: string;
  readonly botOpenId: string;
  readonly link: string;
}

/** Legacy MessagingBotLinkResolver (identity-side; P01 gap keeps it unwired). */
export interface MessagingBotLinkResolver {
  botLink(provider: string, hostname: string): Promise<MessagingBotLink>;
}
