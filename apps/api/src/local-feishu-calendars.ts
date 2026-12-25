import type { Principal } from '@keeco/contracts';
import type { CapabilityPermissions } from '@keeco/execution-plane';
import { AppStoreError } from '@keeco/plugin-platform/resources';
import type { ConnectionCoreStore } from '@keeco/connections';
import { collaborationBridge } from './collaboration-bridge.js';
import type { SqlCredentialStore } from '@keeco/credentials';
import type { FastifyInstance } from 'fastify';
import {
  installedFeishuCalendarAuthorization,
  installedFeishuCalendarReads
} from './feishu-installed-calendars.js';
import { installedFeishuPlatform } from './feishu-installed-platform.js';
import { feishuAgendaCapabilities } from './local-feishu-agenda.js';
import type { LocalPluginAuthority } from './local-plugin-authority.js';
import type { LocalPluginCredentialAuthority } from './plugin-credential-authority.js';
import { localPluginPolicy } from './local-plugin-policy.js';
import { PluginUnavailableError } from './plugin-errors.js';
import { registerFeishuCalendarSources } from './plugin-feishu-calendar-sources.js';
import type { InstalledApplicationSourceAdapter } from './plugin-resource-source-bindings.js';
import type { createLocalPlatformRuntime } from './runtime.js';

export interface LocalFeishuCalendarHost {
  readonly runtime: Awaited<ReturnType<typeof createLocalPlatformRuntime>>;
  readonly credentialStore: SqlCredentialStore;
  readonly credentialAuthority: LocalPluginCredentialAuthority;
  readonly connectionCore: ConnectionCoreStore;
  readonly feishuPlugin: LocalPluginAuthority;
  readonly agendaPlugin: LocalPluginAuthority;
  readonly feishuActive: () => boolean;
  readonly permissions: () => CapabilityPermissions | undefined;
  readonly applicationSources: InstalledApplicationSourceAdapter[];
}

/** Installed Feishu calendars on the local owner: the store host, the calendar source routes and the agenda source. */
export async function mountLocalFeishuCalendars(
  app: FastifyInstance,
  host: LocalFeishuCalendarHost
): Promise<void> {
  const { runtime } = host;
  const owners = runtime.context.device;
  const owner = await owners.current();
  if (!owner) throw new Error('local_owner_required');
  const store = runtime.context.pluginResources;
  const bridge = collaborationBridge();
  const calendar = bridge?.calendar(store);
  if (!bridge || !calendar) return;
  const containers = runtime.context.pluginResourceExternalContainers;
  const authority = host.credentialAuthority;
  const mounted = runtime.context.connections;
  const feishuActor = {
    tenantId: owner.tenantId,
    subjectId: owner.userId,
    subjectKind: 'user' as const
  };
  const bundle = host.feishuPlugin;
  const available = host.feishuActive;
  const feishuHost = calendar.attach({
    owner: { kind: 'local-owner', id: owner.ownerId },
    target: { kind: 'local-device', host: 'desktop', hostId: owner.deviceId },
    async probe() {
      const current = await owners.current();
      const binding = await bundle.resolve(feishuActor);
      const calendar = mounted.registry.connectorOf('feishu-calendar');
      if (
        !binding ||
        !current ||
        current.ownerId !== owner.ownerId ||
        current.deviceId !== owner.deviceId ||
        runtime.context.pluginResources !== store ||
        runtime.context.pluginResourceExternalContainers !== containers ||
        runtime.context.connections !== mounted ||
        !mounted.available ||
        !mounted.invocation ||
        !calendar ||
        !mounted.registry.providerOf('feishu') ||
        !mounted.invocation.operationOf('feishu-calendar', 'list-calendars') ||
        !mounted.invocation.operationOf('feishu-calendar', 'read-events') ||
        mounted.invocation.operationOf('feishu-application-calendar', 'list-calendars')?.version !==
          '1.0.0' ||
        mounted.invocation.operationOf('feishu-application-calendar', 'read-events')?.version !==
          '1.0.0' ||
        mounted.invocation.operationOf('feishu-application-calendar-write', 'update-event')
          ?.version !== '1.0.0' ||
        mounted.invocation.operationOf('feishu-application-calendar-write', 'delete-event')
          ?.version !== '1.0.0'
      )
        throw new Error('app_store_host_unavailable');
      return {
        incarnation: binding.resourceId,
        version: calendar.version,
        entryId: 'keeco-feishu'
      };
    },
    async credential(requested, itemId, secretRef, configurationKey = 'credential') {
      const reference = await authority.resolve(requested, {
        itemId,
        configurationKey,
        secretRef
      });
      if (reference.externalIdentity?.providerId !== 'feishu')
        throw new Error('app_store_forbidden');
      const account = await host.connectionCore.externalAccountOf(
        reference.externalIdentity.externalAccountId
      );
      if (!account?.tenantKey || account.providerAppId !== reference.externalIdentity.providerAppId)
        throw new Error('app_store_forbidden');
      return { ...reference.externalIdentity, tenantKey: account.tenantKey };
    },
    async prepare(operation, scope, commit) {
      const plan =
        operation.planId && (await store.installations.getPlan(operation.owner, operation.planId));
      const credential =
        plan && plan.graph.find((row) => row.itemId === plan.itemId)?.settings.credential;
      if (!plan || !credential || typeof credential !== 'object' || !('secretRef' in credential))
        throw new Error('app_store_configuration_invalid');
      // Container preparation holds the original lease guard. Receipt completion
      // performs its own atomic lease/control CAS; the credential guard spans both.
      await authority.consume(
        operation.owner,
        { itemId: plan.itemId, configurationKey: 'credential', secretRef: credential.secretRef },
        async () => {
          const prepare = async () => {
            const binding = await bundle.resolve(feishuActor);
            if (!binding) throw new PluginUnavailableError('飞书');
            await bundle.withCommit(feishuActor, binding, async () => {
              await containers.prepareCalendars(operation, scope);
              await commit();
            });
          };
          const additional = plan.graph.find((row) => row.itemId === plan.itemId)?.settings
            .applicationCredential;
          const current = await store.installations.get(operation.owner, operation.installationId);
          const retained = current?.effectiveRevisionId
            ? await store.installations.getRevision(operation.owner, current.effectiveRevisionId)
            : null;
          const retainedPlan = retained
            ? await store.installations.getPlan(operation.owner, retained.planId)
            : null;
          const retainedBinding = bridge.retained(operation, plan, retainedPlan);
          if (additional !== undefined && !retainedBinding) {
            if (!additional || typeof additional !== 'object' || !('secretRef' in additional))
              throw new Error('app_store_configuration_invalid');
            await authority.consume(
              operation.owner,
              {
                itemId: plan.itemId,
                configurationKey: 'applicationCredential',
                secretRef: additional.secretRef
              },
              prepare
            );
          } else await prepare();
        }
      );
    },
    async cleanup(operation, scope, commit) {
      await authority.consumeOwner(operation.owner, scope.target.hostId, async () => {
        await containers.cleanup(operation, scope);
        await commit();
      });
    }
  });
  const resourceOwner = { kind: 'local-owner' as const, id: owner.ownerId };
  try {
    await calendar.ensure(resourceOwner);
  } catch (error) {
    if (
      !(error instanceof AppStoreError) ||
      !['app_store_unpublished', 'app_store_version_revoked'].includes(error.code)
    )
      throw error;
  }
  const source = await store.catalog.findSource(
    resourceOwner,
    'keeco.native-descriptions',
    'feishu',
    bridge.revision
  );
  if (!source) throw new Error('app_store_source_drift');
  registerFeishuCalendarSources(app, {
    plugin: bundle,
    owner,
    itemId: source.item.id,
    management: store.management,
    installations: store.installations,
    credentials: authority,
    platform: installedFeishuPlatform({
      host: feishuHost,
      installations: store.installations,
      references: authority,
      core: host.connectionCore,
      credentials: host.credentialStore,
      registry: mounted.registry,
      egress: runtime.context.egress,
      authorization: runtime.context.authorization,
      current: () =>
        available() &&
        runtime.context.connections === mounted &&
        runtime.context.pluginResources === store
    }),
    authorization: installedFeishuCalendarAuthorization({
      host: feishuHost,
      credentials: authority,
      catalog: store.catalog,
      invocation: () =>
        available() && runtime.context.connections === mounted ? mounted.invocation : null
    }),
    principalOf: (request) =>
      (request as { keecoPrincipal?: Principal | null }).keecoPrincipal ?? null,
    read: installedFeishuCalendarReads({
      host: feishuHost,
      installations: store.installations,
      credentials: authority,
      invocation: () =>
        available() && runtime.context.connections === mounted ? mounted.invocation : null,
      authorize: (principal, task) =>
        authority.consumeOwner(
          { kind: 'local-owner', id: principal.ownerId },
          principal.deviceId,
          async () => {
            const permissions = host.permissions();
            if (
              !available() ||
              principal.ownerId !== owner.ownerId ||
              principal.deviceId !== owner.deviceId ||
              principal.scope.tenantId !== owner.tenantId ||
              principal.scope.userId !== owner.userId ||
              !permissions
            )
              throw new AppStoreError('app_store_forbidden');
            const decision = await runtime.context.authorization.authorize({
              principal,
              action: 'application.invoke',
              resource: { type: 'agenda', id: owner.ownerId, scope: principal.scope },
              context: { operation: 'external-calendar.read' }
            });
            if (decision.effect !== 'allow') throw new AppStoreError('app_store_forbidden');
            return localPluginPolicy({
              plugin: () => host.agendaPlugin,
              owner: () => owners.current(),
              permissions,
              unavailable: () => new AppStoreError('app_store_host_unavailable')
            }).withApplicationPolicy(owner.userId, 'agenda.events.read', task);
          }
        )
    })
  });
  host.applicationSources.push({
    itemId: source.item.id,
    capabilities: ['agenda.events.read', 'agenda.events.update', 'agenda.events.delete'],
    async resolve(requested, installationId, revisionId) {
      const binding = await bundle.resolve(feishuActor);
      if (!binding) throw new AppStoreError('app_store_host_unavailable');
      const facts = await feishuHost.resolve(requested, installationId, revisionId);
      const root = facts.plan.graph.find((node) => node.itemId === facts.installation.itemId);
      const credential = root?.settings.credential;
      if (!root || !credential || typeof credential !== 'object' || !('secretRef' in credential))
        throw new Error('app_store_configuration_invalid');
      const version = await store.catalog.getVersion(requested, root.itemId, root.versionId);
      if (!version) throw new Error('app_store_source_drift');
      return {
        capabilities: feishuAgendaCapabilities(version.manifest),
        pin: {
          installationId,
          itemId: root.itemId,
          revisionId: facts.revision.id,
          versionId: root.versionId,
          artifactDigest: root.artifactDigest
        },
        scope: facts.scope,
        consume: (task) =>
          authority.consume(
            requested,
            {
              itemId: root.itemId,
              configurationKey: 'credential',
              secretRef: credential.secretRef
            },
            () => bundle.withCommit(feishuActor, binding, task)
          )
      };
    },
    async selected(source) {
      return (
        (
          await containers.calendarSources({
            owner: source.scope.owner,
            installationId: source.pin.installationId,
            revisionId: source.pin.revisionId,
            scope: source.scope
          })
        ).length > 0
      );
    }
  });
}
