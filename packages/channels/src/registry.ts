import type { MessagingApplicationDefinition } from './application.js';
import { ChannelError, type ChannelProvider, validChannelProvider } from './types.js';
import type { OutboundSender } from './outbound.js';
import type { ChannelCapabilities } from './content.js';

/**
 * Channel registry, ported from the legacy Go
 * `messaging/service/channel.go`. The pluggable channel boundary: adding a
 * channel means registering an adapter here — the HTTP surface, inbound
 * service and outbox dispatcher stay untouched. Provider-specific signature
 * verification, decoding and sending live behind this seam and are
 * contributed by channel plugins (P15 batch 5 evaluates their migration).
 */

/**
 * Legacy ChannelEventHeaders: the callback authenticity material — the common
 * signature triple plus the raw callback query (WeCom/WeChat carry signatures
 * in query parameters).
 */
export interface ChannelEventHeaders {
  readonly credentialScope?: import('./credentials.js').ChannelCredentialScope;
  readonly headers?: Readonly<Record<string, string | string[] | undefined>>;
  readonly rawHeaders?: readonly string[];
  readonly timestamp: string;
  readonly nonce: string;
  readonly signature: string;
  readonly query: Readonly<Record<string, string | string[] | undefined>>;
}

type ChannelDecodeResults = {
  readonly challenge: string;
  readonly message: import('./types.js').InboundMessage;
  readonly ignored: string;
  readonly binding: ChannelBindingRequest;
  readonly interaction: ChannelInteraction;
};

/** A verified provider action is never interpreted as an agent prompt. */
export interface ChannelInteraction {
  readonly accountId: string;
  readonly providerTenantId: string;
  readonly providerUserId: string;
  readonly providerConversation: string;
  readonly providerEventId: string;
  readonly messageId: string;
  readonly action: string;
  readonly value: string;
  readonly occurredAt: number;
}

/** Host-owned fields carried alongside every decoder outcome. */
type ChannelDecodeContext = {
  /** Host-owned guard retained across identity resolution and admission awaits. */
  readonly assertActive?: () => Promise<void>;
  readonly credentialTenantId?: string;
  readonly authorizationKey?: string;
  readonly credentialRevisionKey?: string;
};

/** A decoder produces exactly one callback outcome at the adapter boundary. */
export type ChannelDecodeOutcome = {
  [Kind in keyof ChannelDecodeResults]: ChannelDecodeContext &
    Pick<ChannelDecodeResults, Kind> & {
      readonly [Other in Exclude<keyof ChannelDecodeResults, Kind>]?: never;
    };
}[keyof ChannelDecodeResults];

/** A binding-code command detected by the application's message protocol. */
export interface ChannelBindingRequest {
  readonly providerUserId: string;
  readonly providerTenantId: string;
  readonly code: string;
  readonly acknowledgeText: string;
  readonly providerConversation: string;
}

/**
 * Legacy ChannelEventDecoder: validates one provider callback and normalizes
 * it into the provider-neutral inbound contract. Rejects with ChannelError
 * channel_event_unauthorized (401), channel_event_credentials (503) or any
 * other error (400 invalid_channel_event).
 */
export interface ChannelEventDecoder {
  decode(
    hostname: string,
    headers: ChannelEventHeaders,
    body: Buffer
  ): Promise<ChannelDecodeOutcome>;
}

/** Legacy ChannelEventVerifier: admin-console URL verification echo (GET). */
export interface ChannelEventVerifier {
  verify(
    hostname: string,
    query: Readonly<Record<string, string | string[] | undefined>>,
    scope?: import('./credentials.js').ChannelCredentialScope
  ): Promise<{ echo: string; ok: boolean }>;
}

/**
 * Legacy ChannelAdapter: one provider's pluggable inbound/outbound surfaces;
 * at least one surface must be present.
 */
export interface ChannelAdapter {
  readonly application?: MessagingApplicationDefinition;
  readonly provider: ChannelProvider;
  readonly decoder?: ChannelEventDecoder;
  readonly sender?: OutboundSender;
  readonly capabilities?: ChannelCapabilities;
}

function isVerifier(
  decoder: ChannelEventDecoder
): decoder is ChannelEventDecoder & ChannelEventVerifier {
  return typeof (decoder as Partial<ChannelEventVerifier>).verify === 'function';
}

/** Legacy ChannelRegistry. */
export class ChannelRegistry {
  private readonly applications = new Map<string, MessagingApplicationDefinition>();
  private readonly decoders = new Map<ChannelProvider, ChannelEventDecoder>();
  private readonly senderMap = new Map<ChannelProvider, OutboundSender>();
  private readonly capabilityMap = new Map<ChannelProvider, ChannelCapabilities>();

  constructor(adapters: readonly ChannelAdapter[] = []) {
    for (const adapter of adapters) this.register(adapter);
  }

  /** The contributing Cordis plugin owns this registration and its removal. */
  register(adapter: ChannelAdapter): () => void {
    if (!validChannelProvider(adapter.provider) || (!adapter.decoder && !adapter.sender))
      throw new ChannelError('channel_unavailable', 'messaging: channel is unavailable');
    if (this.decoders.has(adapter.provider) || this.senderMap.has(adapter.provider))
      throw new ChannelError('channel_unavailable', 'messaging: channel is unavailable');
    if (adapter.application && adapter.application.id !== adapter.provider)
      throw new ChannelError('channel_unavailable', 'Application provider mismatch.');
    if (adapter.application) this.applications.set(adapter.provider, adapter.application);
    if (adapter.decoder) this.decoders.set(adapter.provider, adapter.decoder);
    if (adapter.sender) this.senderMap.set(adapter.provider, adapter.sender);
    if (adapter.capabilities) this.capabilityMap.set(adapter.provider, adapter.capabilities);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      this.applications.delete(adapter.provider);
      this.decoders.delete(adapter.provider);
      this.senderMap.delete(adapter.provider);
      this.capabilityMap.delete(adapter.provider);
    };
  }

  application(provider: string) {
    return this.applications.get(provider) ?? null;
  }

  providers(): readonly string[] {
    return [...new Set([...this.decoders.keys(), ...this.senderMap.keys()])];
  }

  sender(provider: ChannelProvider): OutboundSender | null {
    return this.senderMap.get(provider) ?? null;
  }

  capabilities(provider: ChannelProvider): ChannelCapabilities | null {
    return this.capabilityMap.get(provider) ?? null;
  }

  /** Legacy Decoder: nil-safe lookup. */
  decoder(provider: ChannelProvider): ChannelEventDecoder | null {
    return this.decoders.get(provider) ?? null;
  }

  /** Legacy Decoder + ChannelEventVerifier type assertion in one lookup. */
  verifier(provider: ChannelProvider): (ChannelEventDecoder & ChannelEventVerifier) | null {
    const found = this.decoder(provider);
    return found !== null && isVerifier(found) ? found : null;
  }

  /** Legacy Senders: defensive copy of the sender subset. */
  senders(): Map<ChannelProvider, OutboundSender> {
    return new Map(this.senderMap);
  }
}
