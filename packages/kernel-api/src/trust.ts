import type { ProviderManifest } from '@keeco/contracts';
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
  provider(id: string, protocol: ProviderHooks | ProviderSetup): Dispose;
  accounts(call: Call, provider: string): Promise<readonly Account[]>;
  open(call: Call, use: AccountUse): Promise<AccountHandle>;
}

export interface Account {
  readonly connectionId: string;
  /** Opaque binding to an external person or application, stable across credential refreshes. */
  readonly subject: string;
  readonly label: string;
  readonly identity: 'user' | 'app';
  readonly usable: boolean;
}

export interface AccountUse {
  readonly permission: string;
  readonly account?: Pick<Account, 'connectionId' | 'subject'>;
  /** A plugin may narrow authorization at each request, never extend it. */
  readonly verify?: () => Promise<void>;
}

export type ConnectionFetch = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

export interface AccountHandle {
  readonly account: Account;
  readonly scopes: readonly string[];
  /** An empty list imposes no additional operation filter. */
  readonly enabledOperations: readonly string[];
  readonly fetch: ConnectionFetch;
  /** Restricted to declared non-HTTP protocols shipped with the host. */
  secret?(): Promise<unknown>;
  markEffectStarted(): void;
  close(): void;
}

export type ProviderSetup = (
  provider: ProviderManifest,
  operations: readonly {
    readonly permission: string;
    readonly id: string;
    readonly scoped: boolean;
  }[]
) => {
  readonly hooks: ProviderHooks;
  readonly productApp?: {
    readonly clientId: string;
    readonly clientType: 'public';
    readonly redirectUris?: readonly string[];
  };
  readonly transport?: {
    prepare(request: Request): Promise<{ send(request: Request): Promise<Response> }>;
  };
  readonly redirectPolicy?: 'manual';
  readonly needsSecret?: true;
  readonly marksOwnWrites?: true;
};

export interface ProviderHooks {
  connectionLabel?(credential: unknown, account: { subject: string; label: string }): string;
  sameSecretAccount?(stored: unknown, submitted: Record<string, unknown>): boolean;
  validateOAuthRequest?(redirectUri: string, requestedScopes: readonly string[]): void;
  canonicalOAuthScopes?(grantedScopes: readonly string[]): string[];
  buildCredential?(
    credential: Record<string, unknown>,
    info: {
      readonly signal: AbortSignal;
      readonly authMethod: string;
      readonly grantedScopes: readonly string[];
      readonly expiresAt: string | null;
    }
  ): Promise<Record<string, unknown>> | Record<string, unknown>;
  accountInfo?(
    fetch: ConnectionFetch,
    context: {
      readonly authMethod: string;
      readonly requestedScopes: readonly string[];
      readonly grantedScopes: readonly string[];
      readonly signal: AbortSignal;
    }
  ): Promise<{ subject: string; label: string; tenantKey?: string }>;
  credentialIdentityKind?(input: { readonly authMethod: string }): 'user' | 'app' | null;
  refresh?(input: {
    readonly signal: AbortSignal;
    readonly authMethod: string;
    readonly app: { readonly clientId: string; readonly clientSecret: string | null } | null;
    readonly subjectOf?: () => Promise<string | undefined>;
    readonly credential: unknown;
    readonly grantedScopes: readonly string[];
    readonly fetch: ConnectionFetch;
  }): Promise<
    | {
        readonly kind: 'refreshed';
        readonly credential: unknown;
        readonly grantedScopes: readonly string[];
        readonly expiresAt: string | null;
      }
    | { readonly kind: 'expired' | 'unavailable' }
  >;
  revoke?(fetch: ConnectionFetch): Promise<void>;
  injectCredential?(credential: unknown, request: Request): Request;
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
    connection: AccountHandle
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
