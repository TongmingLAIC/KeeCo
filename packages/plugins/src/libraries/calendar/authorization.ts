import type { CredentialStore } from '@keeco/credentials';
import type { ConnectionOperations } from '@keeco/connections';

export interface CalendarAuthOptions {
  store: CredentialStore;
  actor: () => Promise<{ tenantId: string; userId: string; ownerId: string } | null>;
  connections: Pick<
    ConnectionOperations,
    'connect' | 'listServices' | 'disconnect' | 'invoke' | 'updateCredential'
  >;
  localOrigin: string;
  /** Trusted host provisioning only; user grants and attempts remain account-bound. */
  productApp?: Record<string, unknown>;
}
