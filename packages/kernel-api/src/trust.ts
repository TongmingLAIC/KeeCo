import type { OperationManifest, ProviderManifest, ResolveResultView } from '@keeco/contracts';
import type { Call, Dispose, JsonObject } from './call.js';
import type { ResourceRef } from './data.js';

export interface Authorization {
  /** Rejects unless the principal may perform the action now. */
  check(call: Call, resource: ResourceRef, action: string): Promise<void>;
  /**
   * Asks for one task's worth of access. The permission rules decide whether a person is asked.
   * Later checks in the same session apply the grant until it expires or is revoked.
   */
  request(call: Call, scope: TaskScope): Promise<TaskGrant>;
  /** Names for account ids the principal is allowed to see; other ids are left out. */
  people(call: Call, accountIds: readonly string[]): Promise<readonly Person[]>;
}

export interface TaskScope {
  readonly resources: readonly ResourceRef[];
  readonly actions: readonly string[];
  /** Shown to the person who decides. */
  readonly reason: string;
  readonly expiresAt: string;
}
export interface TaskGrant {
  readonly id: string;
  readonly expiresAt: string;
}
export interface Person {
  readonly accountId: string;
  readonly displayName: string;
}

export interface Connections {
  provide(connector: Connector): Dispose;
  resolve(call: Call, connectorId: string): Promise<ResolveResultView>;
  invoke(call: Call, connectorId: string, operationId: string, input: unknown): Promise<unknown>;
  open(call: Call, connectorId: string): Promise<ConnectionHandle>;
}

/**
 * Reaches only the origins the provider declares. The kernel adds the credential outside plugin
 * code and checks installation, account and grant again on every request.
 */
export type ConnectionFetch = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

export interface ConnectionHandle {
  readonly connectionId: string;
  readonly fetch: ConnectionFetch;
  close(): void;
}

export interface Connector {
  readonly id: string;
  readonly version: string;
  readonly provider: ProviderManifest;
  readonly operations: readonly OperationManifest[];
  invoke(operationId: string, input: unknown, call: ConnectorCall): Promise<unknown>;
}
export interface ConnectorCall extends Call {
  readonly fetch: ConnectionFetch;
  /** Call it before the first request that can change the external system. */
  markEffectStarted(): void;
}

export interface Channels {
  provide(application: MessagingApplication): Dispose;
  send(call: Call, target: ChannelTarget, message: ChannelMessage): Promise<DeliveryReceipt>;
}

export interface MessagingApplication {
  readonly id: string;
  readonly title: string;
  /** How an external sender becomes a KeeCo account. Never inferred from the provider. */
  readonly identity: 'binding-code' | 'enterprise';
  /** Verifies the provider's signature. Rejects a forged event; null means nothing to handle. */
  receive(event: ChannelEvent): Promise<ChannelInbound | null>;
  deliver(
    target: ChannelTarget,
    message: ChannelMessage,
    connection: ConnectionHandle
  ): Promise<{ readonly messageId: string | null }>;
}
export interface ChannelEvent {
  readonly headers: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}
export interface ChannelInbound extends ChannelTarget {
  readonly eventId: string;
  readonly senderId: string;
  readonly text: string;
}
export interface ChannelTarget {
  readonly channelId: string;
  /** The external account the message goes through, never a credential. */
  readonly accountId: string;
  readonly conversationId: string;
}
export type ChannelMessage =
  | { readonly type: 'text' | 'markdown'; readonly text: string }
  | {
      readonly type: 'card';
      readonly format: string;
      readonly card: JsonObject;
      readonly fallbackText: string;
    };
export interface DeliveryReceipt {
  readonly id: string;
  readonly status: 'queued' | 'delivered';
}
