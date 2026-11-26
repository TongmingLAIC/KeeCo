import { createMobilePlugin as agenda } from '@keeco/plugins/agenda/mobile';
import { createMobilePlugin as calendar } from '@keeco/plugins/calendar/mobile';
import { createMobilePlugin as computer } from '@keeco/plugins/computer/mobile';
import { createMobilePlugin as contacts } from '@keeco/plugins/contacts/mobile';
import { createMobilePlugin as deviceActions } from '@keeco/plugins/device-actions/mobile';
import { createMobilePlugin as deviceLink } from '@keeco/plugins/device-link/mobile';
import { createMobilePlugin as directory } from '@keeco/plugins/directory/mobile';
import { createMobilePlugin as documents } from '@keeco/plugins/documents/mobile';
import { createMobilePlugin as enterpriseLink } from '@keeco/plugins/enterprise-link/mobile';
import { createMobilePlugin as meeting } from '@keeco/plugins/meeting/mobile';
import { createMobilePlugin as notifications } from '@keeco/plugins/notifications/mobile';
import { createMobilePlugin as photos } from '@keeco/plugins/photos/mobile';
import { createMobilePlugin as projects } from '@keeco/plugins/projects/mobile';
import { createMobilePlugin as sessions } from '@keeco/plugins/sessions/mobile';
import { createMobilePlugin as sms } from '@keeco/plugins/sms/mobile';
import { createMobilePlugin as todos } from '@keeco/plugins/todos/mobile';
import {
  documentAssetLocalization,
  pluginCatalogTags,
  pluginReleaseIcons,
  releasePluginReferences,
  pluginComponentPresentation,
  localizedAssetField,
  pluginDeclarationDisplay
} from '@keeco/contracts';
import { mobilePluginPayloads } from '@keeco/contracts/mobile-native-bridge';
import type { TrustedEntryHandler } from './trusted-engine-core.js';
import {
  StandardPluginService,
  StandardPluginError,
  SqliteStandardPluginStore,
  type StandardActor
} from '@keeco/plugin-platform/portable';
import {
  createCordisInventory,
  HostBundleOwner,
  initializeHostBundle,
  hostBundleRestoreFilter,
  readHostBundle,
  supportsHostPlatform,
  type Composition
} from '@keeco/plugins/composition/portable';
import {
  SqliteApplicationPermissionDeclarations,
  applicationDomains,
  type CapabilityPermissions,
  type ApplicationPermissionScope
} from '@keeco/execution-plane/harness-portable';
import type { SqliteDriverPort } from '@keeco/storage/driver';
import type {
  ExecutionBindingAuthorityDeps,
  ExecutionPrincipal,
  BoundTool
} from '@keeco/agent-runtime/portable';
import type { RunStore } from '@keeco/agent-runtime/portable';
import type { PluginComponentBinding } from '@keeco/contracts';
import type { TrustedLocalOwnerView } from './trusted-entries.js';
import { openBundleArtifacts } from './bundle-artifacts.js';

const mobileEntries = {
  agenda,
  calendar,
  computer,
  contacts,
  'device-actions': deviceActions,
  'device-link': deviceLink,
  directory,
  documents,
  'enterprise-link': enterpriseLink,
  meeting,
  notifications,
  photos,
  projects,
  sessions,
  sms,
  todos
};

type PolicyDomain = 'todos' | 'directory' | 'agenda' | 'notifications' | 'computer';
type Domain =
  | PolicyDomain
  | 'photos'
  | 'contacts'
  | 'calendar'
  | 'sms'
  | 'device-actions'
  | 'meeting'
  | 'documents'
  | 'sessions'
  | 'device-link'
  | 'enterprise-link'
  | 'projects';
type Host = {
  /** An original Cordis owner already mounted by the host. */
  mounted?: boolean;
  capabilities?: readonly string[];
  destination: string;
  active(): boolean;
  probe(): Promise<void>;
  activate?(ctx: import('@keeco/cordis').Context): Promise<() => Promise<void>>;
};

/** Native hosts use the same Standard installation owner and the original
 * permission ledger. They never manufacture a second application catalog. */
export async function openTrustedPluginRegistry(input: {
  platform?: 'ios' | 'android';
  driver: SqliteDriverPort &
    Partial<{
      withCommitGuard<T>(
        guards: readonly import('@keeco/storage/driver').SqliteDriverStatement[],
        task: () => Promise<T>
      ): Promise<T>;
    }>;
  runs: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>;
  permissions: Pick<CapabilityPermissions, 'attachApplications'>;
  resolve(): Promise<TrustedLocalOwnerView | null>;
  context?: import('@keeco/cordis').Context;
  composition: Composition;
  artifacts?: import('@keeco/plugin-platform/portable').StandardArtifactPort;
}) {
  const domains = [
    'todos',
    'directory',
    'agenda',
    'notifications',
    'computer',
    'photos',
    'contacts',
    'calendar',
    'sms',
    'device-actions',
    'meeting',
    'documents',
    'sessions',
    'projects',
    'enterprise-link',
    'device-link'
  ] as const;
  const platform = input.platform ?? 'mobile';
  const available = new Map(
    await Promise.all(
      domains.map(async (domain) => [domain, await readHostBundle(domain)] as const)
    )
  );
  for (const [domain, bundle] of available)
    if (!supportsHostPlatform(bundle, platform)) available.delete(domain);
  const bundles = [...available.values()];
  const hosts = new Map<Domain, Host>();
  const identities = async () => {
    const live = await input.resolve();
    if (!live) throw new Error('local_owner_required');
    const actor: StandardActor = {
      tenantId: live.scope.tenantId,
      subjectId: live.scope.userId,
      subjectKind: 'user'
    };
    return { live, actor };
  };
  const store = await SqliteStandardPluginStore.open(input.driver, async (tenantId) => {
    const { live, actor } = await identities();
    if (actor.tenantId !== tenantId) throw new Error('plugin_owner_changed');
    return { kind: 'local-owner', id: live.ownerId };
  });
  const host = new HostBundleOwner({
    bundles: bundles.filter(
      (bundle) =>
        !['@keeco/plugins/documents', '@keeco/plugins/meeting'].includes(bundle.supply.packageKey)
    ),
    composition: input.composition,
    platform,
    service: () => service
  });
  const shared = new HostBundleOwner({
    bundles: bundles.filter((bundle) =>
      ['@keeco/plugins/documents', '@keeco/plugins/meeting'].includes(bundle.supply.packageKey)
    ),
    composition: input.composition,
    platform,
    ownership: 'shared',
    service: () => service
  });
  const ownerOf = (digest: string) => (shared.ownsDigest(digest) ? shared : host);
  const service: StandardPluginService = new StandardPluginService(store, {
    artifacts: input.artifacts ?? (await openBundleArtifacts(input.driver)),
    authority: {
      authorize: async (actor, _action, target) => {
        const current = await identities().catch(() => null);
        if (
          !current ||
          actor.subjectKind !== 'user' ||
          actor.subjectId !== current.actor.subjectId ||
          actor.tenantId !== current.actor.tenantId
        )
          return false;
        if (target.scopeKind && (target.scopeKind !== 'user' || target.scopeId !== actor.subjectId))
          return false;
        if (!target.installationId) return true;
        const scope = await store.installationScope(actor.tenantId, target.installationId);
        return scope?.scopeKind === 'user' && scope.scopeId === actor.subjectId;
      }
    },
    owners: {
      'bundle-host': {
        acquire: (context) => ownerOf(context.revisionDigest).acquire(context),
        release: (context) => ownerOf(context.revisionDigest).release(context)
      }
    }
  });
  let restored: Promise<void> | undefined;
  const restore = async () => {
    restored ??= service
      .restoreProcessResources(['bundle-host'], hostBundleRestoreFilter(bundles))
      .then(() => {});
    await restored;
  };
  // Remember installation identity only. Every use reads the live admission row, so
  // disabling, replacing or revoking a component takes effect on the next check.
  const installations = new Map<string, Promise<string>>();
  const ensureInstallation = (actor: StandardActor, domain: Domain) => {
    if (!available.has(domain)) throw new Error('plugin_platform_unsupported');
    const key = JSON.stringify([actor.tenantId, actor.subjectId, domain]);
    let pending = installations.get(key);
    if (!pending) {
      pending = initializeHostBundle(service, actor, available.get(domain)!)
        .then((row) => row.id)
        .catch((error: unknown) => {
          installations.delete(key);
          throw error;
        });
      installations.set(key, pending);
    }
    return pending;
  };
  const ensureProfile = async () => {
    const { actor } = await identities();
    await restore();
    for (const [domain, implementation] of hosts) {
      if (implementation.active()) await ensureInstallation(actor, domain);
    }
    return actor;
  };
  const policies: { ownerId: string; itemId: string; domain: PolicyDomain }[] = [];
  async function current(domain: Domain, capability?: string) {
    const implementation = hosts.get(domain);
    if (
      !implementation?.active() ||
      (capability &&
        !(applicationDomains[domain as PolicyDomain] as readonly string[] | undefined)?.includes(
          capability
        ))
    )
      throw new Error('plugin_host_unavailable');
    const identity = await identities();
    await restore();
    const bundle = available.get(domain)!;
    const installationId = await ensureInstallation(identity.actor, domain);
    const admitted = await store.resolveUserComponent(
      identity.actor.tenantId,
      identity.actor.subjectId,
      bundle.supply.packageKey,
      'host',
      installationId
    );
    if (!admitted) throw new StandardPluginError('conflict', 'Plugin contribution is unavailable');
    const { binding } = admitted;
    const owner = ownerOf(bundle.supply.digest);
    if (!owner.ready(installationId, binding.resourceId))
      throw new Error('plugin_host_unavailable');
    await implementation.probe();
    if (!implementation.active() || !owner.ready(installationId, binding.resourceId))
      throw new Error('plugin_host_unavailable');
    if (
      ['todos', 'directory', 'agenda', 'notifications', 'computer'].includes(domain) &&
      !policies.some((row) => row.itemId === installationId)
    )
      policies.push({
        ownerId: identity.live.ownerId,
        itemId: installationId,
        domain: domain as PolicyDomain
      });
    return { ...identity, binding, destination: implementation.destination };
  }
  const scopeOf = (use: Awaited<ReturnType<typeof current>>): ApplicationPermissionScope => ({
    ownerId: use.live.ownerId,
    installationId: use.binding.installationId,
    revisionId: use.binding.resourceId,
    versionId: use.binding.packageId,
    controlRevision: use.binding.controlVersion,
    destination: use.destination
  });
  const sameScope = (actual: ApplicationPermissionScope, expected: ApplicationPermissionScope) =>
    Object.entries(expected).every(
      ([key, value]) => actual[key as keyof ApplicationPermissionScope] === value
    );
  const declarations = await SqliteApplicationPermissionDeclarations.open(
    input.driver,
    input.runs,
    async (run, capability, retained) => {
      const domain = capability.split('.')[0] as Domain;
      if (!hosts.has(domain)) return null;
      const use = await current(domain, capability);
      const proof = run.input.principal?.localOwnerAuthentication;
      if (proof?.ownerId !== use.live.ownerId || proof.deviceId !== use.live.deviceId) return null;
      const scope = scopeOf(use);
      return retained && !sameScope(scope, retained) ? null : scope;
    },
    policies
  );
  declarations.bindInstallationPredicates(async (capability, expected) => {
    const use = await current(capability.split('.')[0] as Domain, capability);
    if (!sameScope(scopeOf(use), expected)) throw new Error('plugin_component_changed');
    return [await store.componentUseGuard(use.actor.tenantId, use.binding)];
  });
  input.permissions.attachApplications(declarations);
  const domainFor = (tool: BoundTool) =>
    [...hosts].find(([domain, implementation]) =>
      (
        implementation.capabilities ??
        (applicationDomains[domain as PolicyDomain] as readonly string[] | undefined) ??
        []
      ).includes(tool.capability)
    )?.[0];
  const resolveFor = async (principal: ExecutionPrincipal, tool: BoundTool) => {
    const domain = domainFor(tool);
    if (!domain) return undefined;
    const { live, actor } = await identities();
    if (
      principal.subject.kind !== 'user' ||
      principal.subject.id !== actor.subjectId ||
      principal.tenantId !== actor.tenantId ||
      principal.localOwnerAuthentication?.ownerId !== live.ownerId ||
      principal.localOwnerAuthentication.deviceId !== live.deviceId ||
      principal.delegatedBy ||
      principal.accountAuthentication ||
      principal.peerAccess
    )
      throw new Error('plugin_owner_changed');
    const use = await current(domain);
    if (tool.component && JSON.stringify(tool.component) !== JSON.stringify(use.binding))
      throw new Error('plugin_component_changed');
    return use;
  };
  const components: NonNullable<ExecutionBindingAuthorityDeps['components']> = {
    async resolve(principal, tool) {
      return (await resolveFor(principal, tool))?.binding;
    },
    async revalidate(principal, tool) {
      if (!tool.component || !(await resolveFor(principal, tool)))
        throw new Error('plugin_component_unavailable');
    },
    async withCommitGuard(principal, tools, task) {
      const guard = input.driver.withCommitGuard;
      if (!guard) throw new Error('plugin_commit_context_unavailable');
      const sealed = structuredClone({ principal, tools });
      const fingerprint = JSON.stringify(sealed);
      const uses = [];
      for (const tool of sealed.tools) {
        if (!tool.component) throw new Error('plugin_component_unavailable');
        const use = await resolveFor(sealed.principal, tool);
        if (!use) throw new Error('plugin_component_unavailable');
        uses.push(use);
      }
      const guards = await Promise.all(
        uses.map((use) => store.componentUseGuard(use.actor.tenantId, use.binding))
      );
      const verify = async () => {
        if (JSON.stringify({ principal, tools }) !== fingerprint)
          throw new Error('plugin_binding_changed');
        for (const tool of sealed.tools) await components.revalidate(sealed.principal, tool);
      };
      return guard.call(input.driver, guards, async () => {
        await verify();
        const result = await task();
        await verify();
        return result;
      }) as Promise<Awaited<ReturnType<typeof task>>>;
    }
  };
  const entries = new Map<string, TrustedEntryHandler>([
    [
      'plugin.packages.list',
      async (raw) => {
        const request = mobilePluginPayloads['plugin.packages.list'].parse(raw ?? null);
        if (request?.inventory === 'cordis') {
          const { actor } = await identities();
          await service.assertAction(actor, 'read');
          const inventory = createCordisInventory(bundles);
          inventory.host(input.composition.snapshot(), input.context);
          return {
            items: inventory
              .entries()
              .filter(
                (row) =>
                  row.package &&
                  bundles.some((bundle) => bundle.supply.packageKey === row.package!.key)
              )
          };
        }
        return {
          packages: (await service.listRevisions(await ensureProfile()))
            .filter((revision) =>
              bundles.some((bundle) => bundle.supply.packageKey === revision.packageKey)
            )
            .map((revision) => {
              const bundled = bundles.find(
                (b) =>
                  b.supply.packageKey === revision.packageKey && b.supply.digest === revision.digest
              );
              const icons = bundled
                ? pluginReleaseIcons(bundled.supply, bundled.supply.files)
                : pluginReleaseIcons(revision);
              const fields = documentAssetLocalization(revision.originalManifest);
              const references = releasePluginReferences(revision);
              const description = localizedAssetField(fields, 'description');
              return {
                packageId: revision.packageId,
                packageKey: revision.packageKey,
                originalVersion: revision.originalVersion,
                digest: revision.digest,
                ...pluginCatalogTags(fields),
                ...(icons.root ? { icon: icons.root } : {}),
                ...(references.root ? { references: references.root } : {}),
                ...(bundled
                  ? {
                      hostKey: bundled.supply.packageKey.replace(/^@keeco\/plugins\//, ''),
                      publisher: 'KeeCo',
                      name: description || revision.packageKey
                    }
                  : {
                      name: {
                        'zh-CN': localizedAssetField(fields, 'name', 'zh-CN'),
                        en: localizedAssetField(fields, 'name', 'en')
                      },
                      summary: {
                        'zh-CN': description,
                        en: localizedAssetField(fields, 'description', 'en')
                      }
                    }),
                ...(revision.components.some((part) => part.kind === 'bundle-host')
                  ? pluginDeclarationDisplay(revision)
                  : {}),
                components: revision.components.map(({ id, name, kind, descriptor }) => ({
                  id,
                  name,
                  kind,
                  ...(icons[id] ? { icon: icons[id] } : {}),
                  ...(references[id] ? { references: references[id] } : {}),
                  ...(kind === 'agent-skill' || kind === 'mcp-server'
                    ? pluginComponentPresentation(name, descriptor)
                    : {})
                }))
              };
            })
        };
      }
    ],
    [
      'plugin.packages.code-approval',
      async (raw) => {
        const { id, digest, approved } =
          mobilePluginPayloads['plugin.packages.code-approval'].parse(raw);
        return service.setCodeApproval((await identities()).actor, id, digest, approved);
      }
    ],
    [
      'plugin.installations.list',
      async (raw) => {
        mobilePluginPayloads['plugin.installations.list'].parse(raw ?? null);
        return service.listInstallations(await ensureProfile());
      }
    ],
    [
      'plugin.installations.inspect',
      async (raw) => {
        const { id } = mobilePluginPayloads['plugin.installations.inspect'].parse(raw);
        return service.inspect((await identities()).actor, id);
      }
    ],
    [
      'plugin.installations.control',
      async (raw) => {
        const value = mobilePluginPayloads['plugin.installations.control'].parse(raw);
        const { actor } = await identities();
        return value.action === 'revoke'
          ? service.revoke(actor, value.id, value.expectedControlVersion, value.reason ?? '')
          : service[value.action](actor, value.id, value.expectedControlVersion);
      }
    ]
  ]);
  return {
    service,
    store,
    declarations,
    entries,
    components,
    supports: (domain: Domain) => available.has(domain),
    async initialize(domain: Domain) {
      if (!hosts.get(domain)?.active()) return;
      const { actor } = await identities();
      await restore();
      await ensureInstallation(actor, domain);
    },
    async retain(domain: Domain) {
      const use = await current(domain);
      const fingerprint = JSON.stringify(use.binding);
      const check = async () => {
        const next = await current(domain);
        if (
          next.live.ownerId !== use.live.ownerId ||
          next.live.deviceId !== use.live.deviceId ||
          JSON.stringify(next.binding) !== fingerprint
        )
          throw new Error('plugin_component_changed');
      };
      return {
        check,
        async run<T>(task: () => Promise<T>): Promise<T> {
          const guard = input.driver.withCommitGuard;
          if (!guard) throw new Error('plugin_commit_context_unavailable');
          return guard.call(
            input.driver,
            [await store.componentUseGuard(use.actor.tenantId, use.binding)],
            async () => {
              await check();
              const result = await task();
              await check();
              return result;
            }
          ) as Promise<T>;
        }
      };
    },
    async register(domain: Domain, implementation: Host) {
      if (hosts.has(domain)) throw new Error('plugin_host_already_registered');
      const bundle = available.get(domain)!;
      const entry = bundle?.entries[0];
      if (bundle) hosts.set(domain, implementation);
      if (entry && !implementation.mounted)
        await input.composition.mountAll([
          {
            name: entry.name!,
            plugin: mobileEntries[domain](implementation)
          }
        ]);
      return {
        current: (capability?: string) => current(domain, capability),
        scope: async (capability?: string) => scopeOf(await current(domain, capability)),
        guard: (actor: StandardActor, binding: PluginComponentBinding) =>
          store.componentUseGuard(actor.tenantId, binding)
      };
    }
  };
}
export type TrustedPluginRegistry = Awaited<ReturnType<typeof openTrustedPluginRegistry>>;
