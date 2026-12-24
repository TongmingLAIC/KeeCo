import { isDeepStrictEqual } from 'node:util';
import { newEntityId } from '@keeco/ids';
import { AppStoreError, type AppStoreInstallations } from '@keeco/plugin-platform/resources';
import {
  appStoreFeishuPlatformSchema,
  type Principal,
  type OperationManifest
} from '@keeco/contracts';
import {
  CONNECTION_RESOURCE_TYPE,
  runWithAuthorizedFetch,
  type ConnectionCoreStore,
  type ConnectorRegistry,
  type EgressService
} from '@keeco/connections';
import { credentialKey, type CredentialStore } from '@keeco/credentials';
import type { AuthorizationPortService } from '@keeco/identity';
import type { InstalledCalendar as FeishuCalendarInstallationHost } from '@keeco/plugins/composition/libraries/calendar/installation';
import { requireCollaboration } from './collaboration-bridge.js';
import type { LocalPluginCredentialAuthority } from './plugin-credential-authority.js';

/** Human management observations through the original reference, management
 * authorization and egress owners. No Agent tool and no credential material in
 * the response. Harness readiness never depends on these remote observations. */
export function installedFeishuPlatform(options: {
  host: FeishuCalendarInstallationHost;
  installations: AppStoreInstallations;
  references: LocalPluginCredentialAuthority;
  core: Pick<ConnectionCoreStore, 'connectionOf' | 'appOf' | 'externalAccountOf'>;
  credentials: Pick<CredentialStore, 'readRecord'>;
  registry: ConnectorRegistry;
  egress: EgressService;
  authorization: Pick<AuthorizationPortService, 'authorize'>;
  current(): boolean;
}) {
  return async (principal: Extract<Principal, { kind: 'local-owner' }>, installationId: string) => {
    const owner = { kind: 'local-owner' as const, id: principal.ownerId };
    const facts = await options.host.inspect(owner, installationId);
    const root = facts.plan.graph.find((node) => node.itemId === facts.installation.itemId);
    const value = root?.settings.applicationCredential;
    if (value === undefined)
      return appStoreFeishuPlatformSchema.parse({ status: 'application-authorization-required' });
    if (!root || !value || typeof value !== 'object' || !('secretRef' in value))
      throw new AppStoreError('app_store_configuration_invalid');
    const use = {
      itemId: root.itemId,
      configurationKey: 'applicationCredential',
      secretRef: value.secretRef
    };
    const guard = options.installations.withUseCommitGuard;
    const provider = options.registry.providerOf('feishu');
    const lifetime = options.registry.providerSignal('feishu');
    if (!guard || !provider || !lifetime || !options.current())
      throw new AppStoreError('app_store_host_unavailable');
    return options.references.consume(owner, use, async (reference) => {
      const metadata = await options.references.authorization(principal, use);
      const app = await options.core.appOf(metadata.providerAppId);
      if (
        metadata.identityKind !== 'app' ||
        !app ||
        app.providerId !== 'feishu' ||
        app.status !== 'active'
      )
        throw new AppStoreError('app_store_forbidden');
      const original = await options.core.connectionOf(reference.recordId);
      if (!original) throw new AppStoreError('app_store_forbidden');
      const signal = AbortSignal.any([lifetime, AbortSignal.timeout(30000)]);
      const verify = async () => {
        signal.throwIfAborted();
        if (!options.current() || options.registry.providerOf('feishu') !== provider)
          throw new AppStoreError('app_store_host_unavailable');
        const admitted = await options.host.inspect(owner, installationId, facts.revision.id);
        if (
          !isDeepStrictEqual(admitted.plan, facts.plan) ||
          !isDeepStrictEqual(original, await options.core.connectionOf(reference.recordId)) ||
          !isDeepStrictEqual(app, await options.core.appOf(app.appId))
        )
          throw new AppStoreError('app_store_operation_stale');
        await options.references.authorization(principal, use);
        const decision = await options.authorization.authorize({
          principal,
          action: 'connection.update',
          resource: {
            type: CONNECTION_RESOURCE_TYPE,
            id: reference.recordId,
            scope: principal.scope
          }
        });
        if (decision.effect !== 'allow') throw new AppStoreError('app_store_forbidden');
        return decision;
      };
      return guard.call(
        options.installations,
        facts.installation,
        facts.scope,
        async () => {
          const decision = await verify();
          const operation: OperationManifest = {
            id: 'feishu.application.facts',
            title: '读取飞书应用权限状态',
            version: '1.0.0',
            effect: 'none',
            requiredScopes: [],
            credentialIdentities: ['app'],
            resourceType: CONNECTION_RESOURCE_TYPE,
            dataClasses: ['enterprise-read'],
            inputSchema: { type: 'object', additionalProperties: false },
            timeoutMs: 30000
          };
          const fetch = options.egress.bind({
            tenantId: principal.scope.tenantId,
            connectionId: reference.recordId,
            provider,
            operation,
            activity: 'application-read',
            call: { runId: null, callId: newEntityId() },
            signal,
            refresh: false,
            obligations: decision.obligations,
            authorizationDecisionId: decision.decisionId,
            credential: {
              async read() {
                await verify();
                const payload = await options.credentials.readRecord(
                  principal.scope.tenantId,
                  credentialKey('connection', reference.recordId)
                );
                await verify();
                return payload;
              }
            }
          });
          return runWithAuthorizedFetch(fetch, async () => {
            const input = {
              fetch,
              clientId: app.clientId,
              grantedScopes: metadata.grantedScopes,
              signal
            };
            const observed = await requireCollaboration().scopes(input);
            // Publication lookup is optional and never requests administrative
            // scopes merely to display a version label.
            const published = metadata.grantedScopes.includes('application:application:self_manage')
              ? await requireCollaboration().publication(input)
              : null;
            await verify();
            return appStoreFeishuPlatformSchema.parse({
              status: 'verified',
              clientId: app.clientId,
              checkedAt: new Date().toISOString(),
              scopes: observed.scopeStatuses,
              publication: published
                ? {
                    status: 'verified',
                    appStatus: published.status,
                    sceneType: published.sceneType,
                    version: published.publishedVersion
                  }
                : { status: 'not-queried' }
            });
          });
        },
        facts.revision.id
      );
    });
  };
}
