import { isDeepStrictEqual } from 'node:util';
import {
  AppStoreError,
  type AppStoreInstallations,
  type AppStoreCatalog
} from '@keeco/plugin-platform/resources';
import type { Principal } from '@keeco/contracts';
import { type ConnectionInvocationService } from '@keeco/connections';
import type { InstalledCalendar as FeishuCalendarInstallationHost } from '@keeco/plugins/composition/libraries/calendar/installation';
import type { LocalPluginCredentialAuthority } from './plugin-credential-authority.js';
import { appStoreFeishuAuthorizationSchema, operationScopes } from '@keeco/contracts';

/** Provider reads retain the existing install, credential, domain and egress
 * authorities. The selected calendar is checked at every real network boundary. */
type InstalledFeishuCalendarOptions = {
  host: FeishuCalendarInstallationHost;
  installations: AppStoreInstallations;
  credentials: LocalPluginCredentialAuthority;
  invocation(): ConnectionInvocationService | null;
  authorize<T>(
    principal: Extract<Principal, { kind: 'local-owner' }>,
    task: () => Promise<T>
  ): Promise<T>;
};
export function installedFeishuCalendarReads(options: InstalledFeishuCalendarOptions) {
  return async (input: {
    principal: Extract<Principal, { kind: 'local-owner' }>;
    installationId: string;
    revisionId?: string;
    request:
      | { operation: 'list-calendars' }
      | { operation: 'read-events'; calendarId: string; from: string; to: string };
  }) => {
    const original = structuredClone(input);
    const owner = { kind: 'local-owner' as const, id: original.principal.ownerId };
    const facts = await options.host.resolve(owner, original.installationId, original.revisionId);
    const root = facts.plan.graph.find((node) => node.itemId === facts.installation.itemId);
    const value = root?.settings.credential;
    if (!root || !value || typeof value !== 'object' || !('secretRef' in value))
      throw new AppStoreError('app_store_configuration_invalid');
    const use = { itemId: root.itemId, configurationKey: 'credential', secretRef: value.secretRef };
    const reference = await options.credentials.resolve(owner, use);
    if (reference.externalIdentity?.providerId !== 'feishu')
      throw new AppStoreError('app_store_forbidden');
    const selected = root.settings.calendarIds;
    if (
      original.request.operation === 'read-events' &&
      (!Array.isArray(selected) || !selected.includes(original.request.calendarId))
    )
      throw new AppStoreError('app_store_forbidden');
    const service = options.invocation();
    const guard = options.installations.withUseCommitGuard;
    if (!service || !guard) throw new AppStoreError('app_store_host_unavailable');
    const verify = async () => {
      if (!isDeepStrictEqual(input, original) || options.invocation() !== service)
        throw new AppStoreError('app_store_operation_stale');
      const current = await options.host.resolve(owner, original.installationId, facts.revision.id);
      if (
        current.revision.id !== facts.revision.id ||
        !isDeepStrictEqual(current.plan, facts.plan) ||
        !isDeepStrictEqual(reference, await options.credentials.resolve(owner, use))
      )
        throw new AppStoreError('app_store_operation_stale');
      await options.authorize(original.principal, async () => {});
    };
    return options.authorize(original.principal, () =>
      options.credentials.consume(owner, use, () =>
        guard.call(
          options.installations,
          facts.installation,
          facts.scope,
          async () => {
            await verify();
            const request = original.request;
            const operation = service.operationOf('feishu-application-calendar', request.operation);
            if (!operation) throw new AppStoreError('app_store_host_unavailable');
            const result = await service.invokeInstalledApplication({
              scope: original.principal.scope,
              invocation: { kind: 'human', principal: original.principal },
              capability: 'agenda.events.read',
              resource: {
                type: 'agenda',
                id: original.principal.ownerId,
                scope: original.principal.scope
              },
              connectorId: 'feishu-application-calendar',
              connectionId: reference.recordId,
              operationId: request.operation,
              operationVersion: operation.version,
              input:
                request.operation === 'list-calendars'
                  ? {}
                  : { calendarId: request.calendarId, from: request.from, to: request.to },
              validateResourceAuthority: async ({ connection, connector, provider }) => {
                await verify();
                if (
                  connection.connectionId !== reference.recordId ||
                  connection.providerAppId !== reference.externalIdentity!.providerAppId ||
                  connection.externalAccountId !== reference.externalIdentity!.externalAccountId ||
                  connector.id !== 'feishu-application-calendar' ||
                  provider.id !== 'feishu'
                )
                  throw new AppStoreError('app_store_forbidden');
              }
            });
            await verify();
            return result.output;
          },
          facts.revision.id
        )
      )
    );
  };
}

export function installedFeishuCalendarAuthorization(
  options: Pick<InstalledFeishuCalendarOptions, 'host' | 'credentials' | 'invocation'> & {
    catalog: Pick<AppStoreCatalog, 'getVersion'>;
  }
) {
  return async (
    principal: Extract<Principal, { kind: 'local-owner' }>,
    installationId: string,
    operation: 'read' | 'update' | 'delete' = 'read'
  ) => {
    const owner = { kind: 'local-owner' as const, id: principal.ownerId };
    const facts = await options.host.inspect(owner, installationId);
    const root = facts.plan.graph.find((node) => node.itemId === facts.installation.itemId);
    const value = root?.settings.credential;
    if (!root || !value || typeof value !== 'object' || !('secretRef' in value))
      throw new AppStoreError('app_store_configuration_invalid');
    const metadata = await options.credentials.authorization(principal, {
      itemId: root.itemId,
      configurationKey: 'credential',
      secretRef: value.secretRef
    });
    const service = options.invocation();
    const selected =
      operation === 'read' ? ['list-calendars', 'read-events'] : [`${operation}-event`];
    const version = await options.catalog.getVersion(owner, root.itemId, root.versionId);
    if (
      !version ||
      selected.some(
        (id) =>
          !version.manifest.capabilities.some(
            (entry) => entry.key === 'calendar' && entry.operations.includes(id)
          )
      )
    )
      throw new AppStoreError('app_store_configuration_invalid');
    if (operation !== 'read' && metadata.identityKind !== 'user')
      throw new AppStoreError('app_store_forbidden');
    const operations = selected.map((id) =>
      service?.operationOf(
        operation === 'read' ? 'feishu-application-calendar' : 'feishu-application-calendar-write',
        id
      )
    );
    if (operations.some((operation) => !operation))
      throw new AppStoreError('app_store_host_unavailable');
    const scopes = operations.flatMap((operation) =>
      operationScopes(operation!, metadata.grantedScopes)
    );
    // Every user consent can rotate the grant, including a single calendar write.
    if (metadata.identityKind === 'user') scopes.push('offline_access');
    const requestedScopes = [...new Set(scopes)];
    return appStoreFeishuAuthorizationSchema.parse({
      connectionId: metadata.connectionId,
      providerAppId: metadata.providerAppId,
      authMethod: metadata.authMethod,
      identityKind: metadata.identityKind,
      requestedScopes,
      missingScopes: requestedScopes.filter((scope) => !metadata.grantedScopes.includes(scope)),
      status: metadata.status,
      expiresAt: metadata.expiresAt
    });
  };
}
