import { createHash } from 'node:crypto';

/**
 * Channel domain (P15 batch 2), ported from the legacy Go `messaging/domain`.
 * The package is provider-neutral: provider-specific signature verification,
 * decoding and sending live behind the ChannelRegistry seam (batch 3) and are
 * contributed by channel plugins in the legacy deployment.
 */

export type ChannelErrorCode =
  | 'channel_invalid'
  | 'channel_unavailable'
  | 'channel_event_unauthorized'
  | 'channel_event_credentials'
  | 'channel_identity_unbound'
  | 'channel_rate_limited'
  | 'channel_outbound_invalid'
  | 'channel_outbound_unavailable'
  | 'channel_route_invalid'
  | 'channel_route_conflict'
  | 'channel_route_unavailable';

export class ChannelError extends Error {
  constructor(
    readonly code: ChannelErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'ChannelError';
  }
}

export type ChannelProvider = string;

export function validChannelProvider(value: string): value is ChannelProvider {
  return /^[a-z][a-z0-9-]{0,63}$/.test(value);
}

/** Legacy ProviderFromName: lowercase + trim before matching. */
export function channelProviderFromName(name: string): ChannelProvider | null {
  const provider = name.trim().toLowerCase();
  return validChannelProvider(provider) ? provider : null;
}

export interface InboundMessage {
  provider: ChannelProvider;
  accountId: string;
  authorizationKey?: string;
  providerTenantId: string;
  providerEventId: string;
  providerConversation: string;
  providerUserId: string;
  text: string;
}

/** Legacy InboundMessage.Normalize: trim every field in place. */
export function normalizeInboundMessage(message: InboundMessage): InboundMessage {
  return {
    ...message,
    accountId: message.accountId.trim(),
    providerTenantId: message.providerTenantId.trim(),
    providerEventId: message.providerEventId.trim(),
    providerConversation: message.providerConversation.trim(),
    providerUserId: message.providerUserId.trim(),
    text: message.text.trim()
  };
}

/** Legacy InboundMessage.Valid: every field non-empty, text ≤200000 bytes-length chars. */
export function validInboundMessage(message: InboundMessage): boolean {
  return (
    validChannelProvider(message.provider) &&
    message.accountId !== '' &&
    message.providerTenantId !== '' &&
    message.providerEventId !== '' &&
    message.providerConversation !== '' &&
    message.providerUserId !== '' &&
    message.text !== '' &&
    message.text.length <= 200000
  );
}

export type OutboundKind = 'status_notice' | 'final_reply' | 'failure_notice';

export function validOutboundKind(value: string): value is OutboundKind {
  return value === 'status_notice' || value === 'final_reply' || value === 'failure_notice';
}

export type OutboundState = 'pending' | 'delivering' | 'sent' | 'dead';

export interface OutboundMessage {
  readonly id: string;
  readonly tenantId: string;
  readonly collaborationId: string;
  readonly runId: string;
  readonly provider: ChannelProvider;
  readonly accountId: string;
  readonly authorizationKey?: string;
  readonly providerConversation: string;
  readonly kind: OutboundKind;
  readonly payloadCiphertext: string;
  readonly payloadDigest: string;
  readonly deliveryKey: string;
  readonly state: OutboundState;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly nextAttemptAt: Date;
  readonly lastFailureCode: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly sentAt: Date | null;
  readonly providerMessageIds?: readonly string[];
}

export type RunCompletionRouteState = 'pending' | 'checking' | 'completed';

/**
 * Legacy RunCompletionRoute: the durable hand-off between an admitted channel
 * message and the eventual provider reply. Checking is a renewable lease, not
 * a terminal state; an expired checker can be fenced and reclaimed.
 */
export interface RunCompletionRoute {
  readonly runId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly collaborationId: string;
  readonly provider: ChannelProvider;
  readonly accountId: string;
  readonly authorizationKey?: string;
  readonly providerConversation: string;
  readonly state: RunCompletionRouteState;
  readonly nextCheckAt: Date;
  readonly fenceToken: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly completedAt: Date | null;
}

/** Legacy stableChannelID: sha256 over length-prefixed values, 48 hex chars. */
export function stableChannelId(prefix: string, ...values: string[]): string {
  const canonical = values.map((value) => `${value.trim().length}:${value.trim()}`).join('');
  return prefix + createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 48);
}

export const MAX_HOST_TOKEN_TTL_MS = 2 * 60 * 1000;

/**
 * Legacy HostClaims: authorizes normalized inbound events for exactly one
 * installed channel account. An empty tenantId is reserved for platform-owned
 * apps; their senders still resolve through Identity's tenant bindings.
 */
export interface ChannelHostClaims {
  readonly installationId: string;
  readonly provider: ChannelProvider;
  readonly accountId: string;
  readonly authorizationKey?: string;
  readonly tenantId: string;
}

function hostId(value: string): boolean {
  // Control characters rejected without a regex (lint: no-control-regex).
  const banned = ['\0', '\r', '\n', '/', '?', '#', '\\'];
  return (
    value !== '' &&
    value.length <= 256 &&
    value.trim() === value &&
    !banned.some((char) => value.includes(char))
  );
}

export function validChannelHostClaims(claims: ChannelHostClaims): boolean {
  return (
    validChannelProvider(claims.provider) &&
    hostId(claims.installationId) &&
    hostId(claims.accountId) &&
    (claims.authorizationKey === undefined ||
      (claims.authorizationKey.length > 0 &&
        claims.authorizationKey.length <= 2048 &&
        !['\0', '\r', '\n'].some((char) => claims.authorizationKey!.includes(char)))) &&
    (claims.tenantId === '' || hostId(claims.tenantId))
  );
}
