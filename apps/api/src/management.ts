import type { AppConfig } from '@keeco/config';
import type { ManagementSessionService } from '@keeco/identity';
import type { ConsoleReleases } from './console-releases.js';
import { tagsRegistration } from '@keeco/plugins';
import type { FastifyInstance } from 'fastify';
import type { Host } from './host.js';
import { registerManagementApplication } from './management-application.js';
import type { PlatformRuntime } from './runtime.js';
import type { ManagementStorage } from './storage/management-storage.js';

type Options<A, Tx> = Parameters<typeof registerManagementApplication<A, Tx>>[1];

/** The transaction type of a host's management stores. */
export type ManagementTx<S> = S extends ManagementStorage<infer Tx> ? Tx : never;

/**
 * What a host supplies for the management application: its stores, the
 * credential that opens a management scope and how it judges each permission.
 */
export interface HostManagement<A, Tx> {
  stores: ManagementStorage<Tx>;
  sessions: ManagementSessionService<A>;
  releases: ConsoleReleases;
  credentials: Pick<Options<A, Tx>['credentials'], 'resolvePrincipal' | 'applyScope'>;
  usage: Omit<Options<A, Tx>['usage'], 'store'>;
  tenants: Pick<Options<A, Tx>['tenants'], 'authorize' | 'authorizePlatform'>;
  tagPermits(input: { tenantId: string; userId: string; permission: string }): Promise<boolean>;
  loginHostSecrets?: NonNullable<Options<A, Tx>['loginHosts']>['secrets'];
  orgSyncProvider?: Options<A, Tx>['orgSyncProvider'];
}

/**
 * Mounts the management application on a host that supplies one. Its request
 * hooks open the management scope, so every part that reads the scope in a
 * hook of its own comes after this one.
 */
export async function composeManagement<A, Tx>(d: {
  app: FastifyInstance;
  config: AppConfig;
  host: Host;
  runtime: PlatformRuntime;
  management: HostManagement<A, Tx> | null;
}) {
  const { app, config, host, runtime, management } = d;
  if (!management) return {};
  const { stores } = management;
  await runtime.composition.mount(
    tagsRegistration({
      ...stores.tags,
      permission: {
        authorize: async (input) => ((await management.tagPermits(input)) ? 'allow' : 'deny')
      }
    })
  );
  registerManagementApplication(app, {
    ops: stores.ops,
    databaseMonitor: stores.databaseMonitor,
    audit: stores.audit,
    enterpriseAuth: stores.enterpriseAuth,
    teams: stores.teams,
    directory: stores.directory,
    monthly: stores.monthly,
    branding: stores.branding,
    usage: { ...management.usage, store: stores.usage },
    tags: { service: runtime.context.tags.tags, resolveActor: host.actor },
    tenants: { ...management.tenants, store: stores.tenants, resolveActor: host.manager },
    credentials: {
      ...management.credentials,
      service: management.sessions,
      releases: management.releases,
      cookie: { name: config.identity.cookieName, secure: config.identity.cookieSecure }
    },
    ...(management.loginHostSecrets
      ? { loginHosts: { store: stores.loginHosts, secrets: management.loginHostSecrets } }
      : {}),
    ...(management.orgSyncProvider ? { orgSyncProvider: management.orgSyncProvider } : {})
  });
  return {};
}
