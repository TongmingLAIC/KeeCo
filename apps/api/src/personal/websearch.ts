import type { AppConfig } from '@keeco/config';
import { websearchTenantAuthorization } from '@keeco/execution-plane';
import { applyWebSearchSchema } from '@keeco/local-schema';
import {
  InMemoryProviderStore,
  SqlWebSearchAudit,
  createWebSearchUsageAdapter,
  webSearchAuditTable,
  type RatePort,
  type WebSearchOptions
} from '@keeco/websearch';
import type { SqliteDriverPort } from '@keeco/storage/driver';
import { NonModelUsageMeter, SqlNonModelUsageLedger, usageNonModelEventsTable } from '@keeco/usage';
import type { StoredHost } from '../host.js';
import type { LocalHostKeyChannel } from '../local-entry.js';

export async function personalWebSearchOptions(
  db: SqliteDriverPort,
  host: Pick<StoredHost, 'engine' | 'workspaceId' | 'permits'>,
  config: AppConfig['websearch'],
  rate: RatePort,
  hostKey?: Pick<LocalHostKeyChannel, 'resolveSystemProxy'>
): Promise<WebSearchOptions> {
  await applyWebSearchSchema(db, usageNonModelEventsTable, webSearchAuditTable);
  const tenant = websearchTenantAuthorization({
    authorize: async ({ scope, subjectKind, subjectId, permission }) => ({
      allowed:
        subjectKind === 'user' &&
        scope.kind === 'tenant' &&
        (await host.permits({ tenantId: scope.tenantId, userId: subjectId }, permission))
    })
  });
  const { defaultProvider, ...network } = config;
  const resolveSystemProxy = hostKey?.resolveSystemProxy?.bind(hostKey);
  return {
    ...network,
    ...(resolveSystemProxy
      ? { systemProxy: async (url: string) => (await resolveSystemProxy(url)).proxyUrl }
      : {}),
    store: new InMemoryProviderStore(),
    provider: defaultProvider,
    rate,
    audit: new SqlWebSearchAudit(host.engine),
    usage: createWebSearchUsageAdapter(
      new NonModelUsageMeter(new SqlNonModelUsageLedger(host.engine))
    ),
    authorization: {
      authorize: async (actor, operation, signal) =>
        actor.workspaceId === host.workspaceId && tenant.authorize(actor, operation, signal)
    }
  };
}
