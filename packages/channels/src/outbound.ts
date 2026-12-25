import type { ChannelRoutingIdentity } from './account-history.js';
import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import {
  MAX_CHANNEL_TEXT_LENGTH,
  channelContentText,
  decodeChannelPayload,
  encodeChannelPayload,
  validateChannelContent,
  type ChannelContent
} from './content.js';
import {
  ChannelError,
  stableChannelId,
  validOutboundKind,
  type ChannelProvider,
  type OutboundKind,
  type OutboundMessage
} from './types.js';

/**
 * Channel outbound outbox, ported from the legacy Go
 * `messaging/service/outbound.go`. Sender adapters NEVER retry: the outbox
 * state machine (pending → delivering → sent/dead) owns retry policy and
 * dead-lettering. Payloads are sealed against a row-bound AAD scope so
 * ciphertexts cannot be transplanted between rows or tenants.
 */

/** Legacy OutboundCipher: row-bound AAD seal/open over the platform secrets box. */
export interface OutboundCipher {
  seal(plaintext: Buffer, aad: Buffer): Promise<string>;
  open(ciphertext: string, aad: Buffer): Promise<Buffer>;
}

/** Legacy OutboundDelivery: the provider-neutral unit a sender adapter delivers. */
export interface OutboundDelivery {
  readonly tenantId: string;
  readonly provider: ChannelProvider;
  readonly accountId: string;
  readonly authorizationKey?: string;
  readonly providerConversation: string;
  readonly text: string;
  readonly content?: ChannelContent;
}

/** Legacy OutboundSender: delivers exactly one provider message, never retries. */
export interface OutboundSender {
  send(delivery: OutboundDelivery): Promise<void | OutboundReceipt>;
  update?(delivery: OutboundDelivery & { readonly messageId: string }): Promise<void>;
}

export interface OutboundReceipt {
  readonly messageIds: readonly string[];
}

/** Only a confirmed rejection permits an automatic resend. Transport failures
 * may follow provider acceptance and must remain externally uncertain. */
export class ConfirmedDeliveryRejection extends Error {}

/**
 * Legacy OutboundStore: the durable outbox contract. Enqueue is idempotent by
 * delivery key; claimDue atomically leases due rows for one dispatcher pass.
 */
export interface OutboundStore {
  enqueue(message: OutboundMessage): Promise<boolean>;
  claimDue(now: Date, batchSize: number, staleBefore: Date): Promise<OutboundMessage[]>;
  markSent(
    id: string,
    sentAt: Date,
    attemptCount?: number,
    receipt?: OutboundReceipt
  ): Promise<void>;
  markFailed(
    id: string,
    failureCode: string,
    retryAt: Date,
    dead: boolean,
    attemptCount?: number
  ): Promise<void>;
}

export interface OutboundOptions {
  readonly routingIdentity?: ChannelRoutingIdentity;
  readonly scanIntervalMs?: number;
  readonly batchSize?: number;
  readonly maxAttempts?: number;
  readonly backoffMs?: number;
  readonly leaseMs?: number;
  /** Test hook: clock override. */
  readonly now?: () => Date;
}

interface NormalizedOptions {
  routingIdentity?: ChannelRoutingIdentity | undefined;
  scanIntervalMs: number;
  batchSize: number;
  maxAttempts: number;
  backoffMs: number;
  leaseMs: number;
  now: () => Date;
}

/** Legacy OutboundOptions.normalized: 2s scan, batch 8, 5 attempts, 1min backoff, 2min lease. */
function normalizeOptions(options: OutboundOptions): NormalizedOptions {
  return {
    routingIdentity: options.routingIdentity,
    scanIntervalMs:
      options.scanIntervalMs && options.scanIntervalMs > 0 ? options.scanIntervalMs : 2000,
    batchSize: options.batchSize && options.batchSize > 0 ? options.batchSize : 8,
    maxAttempts: options.maxAttempts && options.maxAttempts > 0 ? options.maxAttempts : 5,
    backoffMs: options.backoffMs && options.backoffMs > 0 ? options.backoffMs : 60_000,
    leaseMs: options.leaseMs && options.leaseMs > 0 ? options.leaseMs : 120_000,
    now: options.now ?? (() => new Date())
  };
}

export interface OutboundEnqueueRequest {
  readonly actor: { tenantId: string; userId: string };
  readonly collaborationId: string;
  readonly runId: string;
  readonly provider: ChannelProvider;
  readonly accountId: string;
  readonly authorizationKey?: string;
  readonly providerConversation: string;
  readonly kind: OutboundKind;
  readonly text: string;
  readonly content?: ChannelContent;
  /** Distinguish multiple cards/updates from one run; replay the same key to deduplicate. */
  readonly messageKey?: string;
}

function sha256Hex(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function newOutboundId(): string {
  return newEntityId();
}

/** Legacy outboundAAD: the nine-field row identity joined by NUL. */
export function outboundAad(message: {
  tenantId: string;
  collaborationId: string;
  runId: string;
  provider: string;
  accountId: string;
  authorizationKey?: string;
  providerConversation: string;
  kind: string;
  deliveryKey: string;
}): Buffer {
  return Buffer.from(
    [
      'channel-outbound',
      message.tenantId,
      message.collaborationId,
      message.runId,
      message.provider,
      message.accountId,
      message.providerConversation,
      message.kind,
      message.deliveryKey,
      ...(message.authorizationKey ? [message.authorizationKey] : [])
    ].join('\0'),
    'utf8'
  );
}

/**
 * Legacy outboundFailureCode: keeps the durable failure taxonomy bounded and
 * non-credential so an adapter error cannot become an instruction channel.
 */
export function outboundFailureCode(error: unknown): string {
  const code = error instanceof Error ? error.message.trim().toLowerCase() : '';
  if (code === '' || code.length > 64) return 'delivery_failed';
  for (const char of code) {
    const isLower = char >= 'a' && char <= 'z';
    const isDigit = char >= '0' && char <= '9';
    if (!isLower && !isDigit && char !== '_' && char !== '-' && char !== '.')
      return 'delivery_failed';
  }
  return code;
}

/**
 * Legacy OutboundService: owns enqueue. Delivery identity is fully derived
 * from the request so replays of the same run terminal state stay idempotent.
 */
export class OutboundService {
  private readonly options: NormalizedOptions;

  constructor(
    private readonly store: OutboundStore,
    private readonly cipher: OutboundCipher,
    options: OutboundOptions = {}
  ) {
    this.options = normalizeOptions(options);
  }

  async enqueue(request: OutboundEnqueueRequest): Promise<boolean> {
    const collaborationId = request.collaborationId.trim();
    const runId = request.runId.trim();
    const accountId = request.accountId.trim();
    const providerConversation = request.providerConversation.trim();
    const content = request.content ? validateChannelContent(request.content) : undefined;
    const text = content ? channelContentText(content) : request.text.trim();
    if (
      request.actor.tenantId === '' ||
      collaborationId === '' ||
      runId === '' ||
      (request.provider as string) === '' ||
      accountId === '' ||
      providerConversation === '' ||
      !validOutboundKind(request.kind) ||
      (request.messageKey !== undefined &&
        (!request.messageKey.trim() || request.messageKey.length > 200)) ||
      text === '' ||
      text.length > MAX_CHANNEL_TEXT_LENGTH
    )
      throw new ChannelError('channel_outbound_invalid', 'messaging: outbound message is invalid');
    // Legacy: delivery key from the full routing identity (48 hex chars).
    const routingAccountId =
      (await this.options.routingIdentity?.({
        tenantId: request.actor.tenantId,
        userId: request.actor.userId,
        provider: request.provider,
        accountId,
        providerConversation,
        runId
      })) ?? accountId;
    const deliveryKey = stableChannelId(
      'channel-outbound-',
      request.provider,
      routingAccountId,
      providerConversation,
      runId,
      request.kind,
      ...(request.messageKey === undefined ? [] : [request.messageKey])
    ).slice('channel-outbound-'.length);
    const payload = encodeChannelPayload(text, content);
    const now = this.options.now();
    const message: OutboundMessage = {
      id: newOutboundId(),
      tenantId: request.actor.tenantId,
      collaborationId,
      runId,
      provider: request.provider,
      accountId,
      ...(request.authorizationKey ? { authorizationKey: request.authorizationKey } : {}),
      providerConversation,
      kind: request.kind,
      payloadCiphertext: '',
      payloadDigest: sha256Hex(payload),
      deliveryKey,
      state: 'pending',
      attemptCount: 0,
      maxAttempts: this.options.maxAttempts,
      nextAttemptAt: now,
      lastFailureCode: '',
      createdAt: now,
      updatedAt: now,
      sentAt: null
    };
    const ciphertext = await this.cipher.seal(payload, outboundAad(message));
    if (ciphertext === '')
      throw new ChannelError(
        'channel_outbound_unavailable',
        'messaging: outbound delivery is unavailable'
      );
    return this.store.enqueue({ ...message, payloadCiphertext: ciphertext });
  }
}

/**
 * Legacy OutboundDispatcher: drains due outbox rows. Deliberately the only
 * polling worker in the messaging boundary — run execution stays
 * command-driven, while provider delivery needs retry and crash recovery that
 * only a durable queue can provide. The composition root drives the scan
 * interval by calling dispatchDue; per-message sender calls run sequentially
 * so one slow provider cannot starve other channels.
 */
export class OutboundDispatcher {
  private readonly options: NormalizedOptions;

  constructor(
    private readonly store: OutboundStore,
    private readonly cipher: OutboundCipher,
    private readonly senders: Pick<ReadonlyMap<ChannelProvider, OutboundSender>, 'get'>,
    options: OutboundOptions = {}
  ) {
    this.options = normalizeOptions(options);
  }

  get scanIntervalMs(): number {
    return this.options.scanIntervalMs;
  }

  /** Legacy dispatchOnce: one bounded pass over due rows. */
  async dispatchDue(): Promise<void> {
    const now = this.options.now();
    const messages = await this.store.claimDue(
      now,
      this.options.batchSize,
      new Date(now.getTime() - this.options.leaseMs)
    );
    const errors: unknown[] = [];
    for (const message of messages) {
      try {
        await this.deliver(message);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1)
      throw new AggregateError(
        errors,
        'Outbound dispatch encountered delivery persistence failures'
      );
  }

  private async deliver(message: OutboundMessage): Promise<void> {
    let plaintext: Buffer;
    try {
      plaintext = await this.cipher.open(message.payloadCiphertext, outboundAad(message));
    } catch {
      await this.finish(message, 'payload_unreadable', true);
      return;
    }
    if (sha256Hex(plaintext) !== message.payloadDigest) {
      await this.finish(message, 'payload_unreadable', true);
      return;
    }
    let payload: { text: string; content?: ChannelContent };
    try {
      payload = decodeChannelPayload(plaintext);
    } catch {
      await this.finish(message, 'payload_unreadable', true);
      return;
    }
    const sender = this.senders.get(message.provider);
    if (!sender) {
      await this.finish(message, 'sender_unavailable', message.attemptCount >= message.maxAttempts);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let receipt: void | OutboundReceipt;
    try {
      const sending = sender.send({
        tenantId: message.tenantId,
        provider: message.provider,
        accountId: message.accountId,
        ...(message.authorizationKey ? { authorizationKey: message.authorizationKey } : {}),
        providerConversation: message.providerConversation,
        ...payload
      });
      receipt = await Promise.race([
        sending,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error('delivery_timeout')),
            Math.max(1, Math.floor(this.options.leaseMs / 2))
          );
          timer.unref();
        })
      ]);
    } catch (error) {
      await this.finish(
        message,
        error instanceof ConfirmedDeliveryRejection
          ? outboundFailureCode(error)
          : 'delivery_outcome_unknown',
        !(error instanceof ConfirmedDeliveryRejection) ||
          message.attemptCount >= message.maxAttempts
      );
      return;
    } finally {
      if (timer) clearTimeout(timer);
    }
    await this.store.markSent(
      message.id,
      this.options.now(),
      message.attemptCount,
      receipt ?? undefined
    );
  }

  private async finish(message: OutboundMessage, code: string, dead: boolean): Promise<void> {
    const now = this.options.now();
    const retryAt = dead ? now : new Date(now.getTime() + this.retryDelayMs(message.attemptCount));
    await this.store.markFailed(message.id, code, retryAt, dead, message.attemptCount);
  }

  /** Legacy retryDelay: backoff << (attempts-1), shift clamped to [0, 5]. */
  retryDelayMs(attempts: number): number {
    const shift = Math.min(Math.max(attempts - 1, 0), 5);
    const delay = this.options.backoffMs * 2 ** shift;
    return delay > 0 ? delay : this.options.backoffMs;
  }
}

/** Legacy EnqueueStatusNotice: optional processing acknowledgment; failures logged, never surfaced. */
export const CHANNEL_STATUS_NOTICE_TEXT = '已收到，正在处理……';
export const CHANNEL_FAILURE_NOTICE_TEXT =
  '抱歉，本次处理未能完成，请稍后重试，或到工作台查看详情。';
export const CHANNEL_EMPTY_ANSWER_TEXT = '抱歉，本次未能生成有效回复，请到工作台查看详情。';
export const CHANNEL_DEFERRED_TEXT = '本任务需要补充信息或审批才能继续，请到工作台完成后续操作。';
