import { createMobilePlugin as agenda } from '@keeco/plugins/agenda/mobile';
import { createMobilePlugin as alarms } from '@keeco/plugins/alarms/mobile';
import { createMobilePlugin as calendar } from '@keeco/plugins/calendar/mobile';
import { createMobilePlugin as calls } from '@keeco/plugins/calls/mobile';
import { createMobilePlugin as appUsage } from '@keeco/plugins/app-usage/mobile';
import { createMobilePlugin as bluetooth } from '@keeco/plugins/bluetooth/mobile';
import { createMobilePlugin as motion } from '@keeco/plugins/motion/mobile';
import { createMobilePlugin as music } from '@keeco/plugins/music/mobile';
import { createMobilePlugin as folders } from '@keeco/plugins/folders/mobile';
import { createMobilePlugin as weather } from '@keeco/plugins/weather/mobile';
import { createMobilePlugin as home } from '@keeco/plugins/home/mobile';
import { createMobilePlugin as computer } from '@keeco/plugins/computer/mobile';
import { createMobilePlugin as contacts } from '@keeco/plugins/contacts/mobile';
import { createMobilePlugin as deviceActions } from '@keeco/plugins/device-actions/mobile';
import { createMobilePlugin as directory } from '@keeco/plugins/directory/mobile';
import { createMobilePlugin as documents } from '@keeco/plugins/documents/mobile';
import { createMobilePlugin as location } from '@keeco/plugins/location/mobile';
import { createMobilePlugin as meeting } from '@keeco/plugins/meeting/mobile';
import { createMobilePlugin as notificationAccess } from '@keeco/plugins/notification-access/mobile';
import { createMobilePlugin as notifications } from '@keeco/plugins/notifications/mobile';
import { createMobilePlugin as phoneSettings } from '@keeco/plugins/phone-settings/mobile';
import { createMobilePlugin as photos } from '@keeco/plugins/photos/mobile';
import { createMobilePlugin as projects } from '@keeco/plugins/projects/mobile';
import { createMobilePlugin as reminders } from '@keeco/plugins/reminders/mobile';
import { createMobilePlugin as sessions } from '@keeco/plugins/sessions/mobile';
import { createMobilePlugin as sms } from '@keeco/plugins/sms/mobile';
import { createStarmapPlugin, starmapProjection } from '@keeco/plugins/starmap';
import { createMobilePlugin as systemOne } from '@keeco/plugins/system-one/mobile';
import { createMobilePlugin as todos } from '@keeco/plugins/todos/mobile';
import {
  componentAssetLocalization,
  documentAssetLocalization,
  hostedSkillKey,
  hostedSkillPresentation,
  pluginCatalogTags,
  pluginReleaseIcons,
  releasePluginReferences,
  pluginComponentPresentation,
  localizedAssetField,
  pluginDeclarationDisplay,
  storedBuiltinPackageName
} from '@keeco/contracts';
import { mobilePluginPayloads } from '@keeco/contracts/mobile-native-bridge';
import type { TrustedEntryHandler } from './trusted-engine-core.js';
import {
  StandardPluginService,
  StandardPluginError,
  StandardPluginRefusal,
  openSqliteStandardPluginStore,
  controlPluginInstallationRoute,
  inspectPluginInstallationRoute,
  listPluginInstallationsRoute,
  listPluginPackagesRoute,
  pluginCodeApprovalRoute,
  pluginCordisInventoryRoute,
  standardPluginRefusal,
  type standardPluginControlRoutes,
  type StandardActor,
  type StandardPluginRouteContext
} from '@keeco/plugin-platform/portable';
import { refused, trustedRouteEntry } from './trusted-route-entry.js';
import {
  createCordisInventory,
  HostBundleOwner,
  initializeHostBundle,
  hostBundleRestoreFilter,
  hostRosters,
  readHostBundle,
  supportsHostPlatform,
  type Composition
} from '@keeco/plugins/composition/portable';
import {
  SqliteApplicationPermissionDeclarations,
  applicationDomain,
  applicationDomains,
  applicationPolicyCapability,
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

function starmap(host: Host): ReturnType<typeof createStarmapPlugin> {
  const plugin = createStarmapPlugin();
  return {
    ...plugin,
    async apply(ctx, config) {
      if (!host.active()) throw new Error('plugin_host_unavailable');
      await host.probe();
      const activate = host.activate;
      if (activate) await ctx.effect(() => activate(ctx));
      await plugin.apply(ctx, config);
    }
  };
}

/** One entry for each shipped plugin whose manifest admits a mobile system. */
const mobileEntries = {
  todos,
  directory,
  agenda,
  notifications,
  computer,
  photos,
  contacts,
  calendar,
  sms,
  'device-actions': deviceActions,
  location,
  reminders,
  alarms,
  calls,
  'notification-access': notificationAccess,
  'phone-settings': phoneSettings,
  'app-usage': appUsage,
  bluetooth,
  motion,
  music,
  folders,
  weather,
  home,
  meeting,
  documents,
  sessions,
  projects,
  'system-one': systemOne,
  starmap
} satisfies Record<(typeof hostRosters.mobile)[number], unknown>;

const policyDomains = [
  'sessions',
  'projects',
  'documents',
  'todos',
  'directory',
  'agenda',
  'notifications',
  'computer'
] as const;
type PolicyDomain = (typeof policyDomains)[number] | 'files';
type Domain = keyof typeof mobileEntries;
type Host = {
  /** An original Cordis owner already mounted by the host. */
  mounted?: boolean;
  capabilities?: readonly string[];
  deviceOperations?: readonly string[];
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
  filesOwnerId?: string;
  resolve(): Promise<TrustedLocalOwnerView | null>;
  context?: import('@keeco/cordis').Context;
  composition: Composition;
  artifacts?: import('@keeco/plugin-platform/portable').StandardArtifactPort;
}) {
  const domains = Object.keys(mobileEntries) as Domain[];
  const platform = input.platform ?? 'mobile';
  const available = new Map(
    await Promise.all(
      domains.map(
        async (domain) =>
          [domain, await readHostBundle(domain, { deferFileDecoding: true })] as const
      )
    )
  );
  for (const [domain, bundle] of available)
    if (!supportsHostPlatform(bundle, platform)) available.delete(domain);
  const bundles = [...available.values()];
  const hosts = new Map<Domain, Host>();
  const identityOf = (live: TrustedLocalOwnerView) => {
    const actor: StandardActor = {
      tenantId: live.scope.tenantId,
      subjectId: live.scope.userId,
      subjectKind: 'user'
    };
    return { live, actor };
  };
  const identities = async () => {
    const live = await input.resolve();
    if (!live) throw new Error('local_owner_required');
    return identityOf(live);
  };
  const sameIdentity = (a: TrustedLocalOwnerView, b: TrustedLocalOwnerView) =>
    a.ownerId === b.ownerId &&
    a.deviceId === b.deviceId &&
    a.scope.tenantId === b.scope.tenantId &&
    a.scope.userId === b.scope.userId;
  const store = await openSqliteStandardPluginStore(input.driver, async (tenantId) => {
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
  const eligibleForRestore = hostBundleRestoreFilter(bundles);
  const restorations = new Map<Domain, Promise<void>>();
  let recovery: Promise<void> | undefined;
  async function recoverInterruptedBundles() {
    const { failed } = await service.reconcileTransitions();
    // Finishing an older upgrade can itself leave an interrupted activation
    // when that release has since been replaced by the shipped bundle.
    if (failed.length) await service.reconcileTransitions();
  }
  async function restore(domain: Domain) {
    // Provisioning caches the installation id. Settle durable transitions first.
    await (recovery ??= recoverInterruptedBundles().catch((error: unknown) => {
      recovery = undefined;
      throw error;
    }));
    let pending = restorations.get(domain);
    if (!pending) {
      const packageKey = available.get(domain)!.supply.packageKey;
      pending = service
        .restoreProcessResources(['bundle-host'], eligibleForRestore, packageKey)
        .then(() => {})
        .catch((error: unknown) => {
          restorations.delete(domain);
          throw error;
        });
      restorations.set(domain, pending);
    }
    return pending;
  }
  // Remember installation identity only. Every use reads the live admission row, so
  // disabling, replacing or revoking a component takes effect on the next check.
  const installations = new Map<string, Promise<string> | string>();
  const installationKey = (actor: StandardActor, domain: Domain) =>
    JSON.stringify([actor.tenantId, actor.subjectId, domain]);
  const ensureInstallation = (actor: StandardActor, domain: Domain) => {
    if (!available.has(domain)) throw new Error('plugin_platform_unsupported');
    const key = installationKey(actor, domain);
    let pending = installations.get(key);
    if (!pending) {
      pending = initializeHostBundle(service, actor, available.get(domain)!)
        .then((row) => {
          installations.set(key, row.id);
          return row.id;
        })
        .catch((error: unknown) => {
          installations.delete(key);
          throw error;
        });
      installations.set(key, pending);
    }
    return pending;
  };
  // A visible command is not admission. Only current() may acquire an installation for use.
  const uiAvailability = async () => {
    const { actor } = await identities();
    const rows = await service.installationContext(actor, 'bundle-host');
    return (domain: Domain) => {
      const bundle = available.get(domain);
      if (!bundle || !hosts.get(domain)?.active()) return false;
      const matches = rows.filter(
        ({ installation, revision }) =>
          installation.scopeKind === 'user' &&
          installation.scopeId === actor.subjectId &&
          storedBuiltinPackageName(revision.packageKey) === bundle.supply.packageKey
      );
      if (!matches.length)
        return domain !== 'starmap' && !installations.has(installationKey(actor, domain));
      const live = matches.filter(
        ({ installation }) => installation.observedState !== 'tombstoned'
      );
      if (live.length !== 1) return false;
      const { installation, control, codeApproved } = live[0]!;
      return (
        codeApproved &&
        !installation.revokedAt &&
        control.phase === 'idle' &&
        installation.desiredState === 'enabled' &&
        ['active', 'partially_active'].includes(installation.observedState)
      );
    };
  };
  const policies: { ownerId: string; itemId: string; domain: PolicyDomain }[] = [];
  if (input.filesOwnerId)
    policies.push({ ownerId: input.filesOwnerId, itemId: input.filesOwnerId, domain: 'files' });
  async function current(
    domain: Domain,
    capability?: string,
    verified?: ReturnType<typeof identityOf>
  ) {
    const implementation = hosts.get(domain);
    if (
      !implementation?.active() ||
      (capability &&
        !(applicationDomains[domain as PolicyDomain] as readonly string[] | undefined)?.includes(
          capability
        ))
    )
      throw new Error('plugin_host_unavailable');
    const identity = verified ?? (await identities());
    const bundle = available.get(domain)!;
    const installed = installations.get(installationKey(identity.actor, domain));
    // Provisioning can span a revocation. Re-resolve the owner after waiting for it.
    if (!installed) await restore(domain);
    const installationId =
      typeof installed === 'string'
        ? installed
        : await (installed ?? ensureInstallation(identity.actor, domain));
    const admitted = await store.resolveUserComponent(
      identity.actor.tenantId,
      identity.actor.subjectId,
      bundle.supply.packageKey,
      'host',
      installationId,
      typeof installed === 'string' ? { kind: 'local-owner', id: identity.live.ownerId } : undefined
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
      policyDomains.some((entry) => entry === domain) &&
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
  const currentApplication = async (capability: string) => {
    const resource = applicationDomain(capability);
    const domain = domains.find((name) => name === resource);
    if (!domain) return null;
    const host = hosts.get(domain);
    const permission = applicationPolicyCapability(capability);
    // Only a tool explicitly mounted by this owner may use its permission alias.
    if (!host || (capability !== permission && !host.capabilities?.includes(capability)))
      return null;
    return current(domain, permission);
  };
  const declarations = await SqliteApplicationPermissionDeclarations.open(
    input.driver,
    input.runs,
    async (run, capability, retained) => {
      const use = await currentApplication(capability);
      if (!use) return null;
      const proof = run.input.principal?.localOwnerAuthentication;
      if (proof?.ownerId !== use.live.ownerId || proof.deviceId !== use.live.deviceId) return null;
      const scope = scopeOf(use);
      return retained && !sameScope(scope, retained) ? null : scope;
    },
    policies
  );
  declarations.bindInstallationPredicates(async (capability, expected) => {
    const use = await currentApplication(capability);
    if (!use || !sameScope(scopeOf(use), expected)) throw new Error('plugin_component_changed');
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
  const componentUses = async (
    principal: ExecutionPrincipal,
    tools: readonly BoundTool[],
    mode: 'resolve' | 'revalidate'
  ) => {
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
    // Each host supplies one installation. Check every tool's pin against a fresh read per host.
    const uses = new Map<Domain, Awaited<ReturnType<typeof current>>>();
    for (const tool of tools) {
      const domain = domainFor(tool);
      if (!domain || (mode === 'revalidate' && !tool.component))
        throw new Error('plugin_component_unavailable');
      let use = uses.get(domain);
      if (!use) {
        const verified = uses.size ? await identities() : { live, actor };
        if (!sameIdentity(verified.live, live)) throw new Error('plugin_owner_changed');
        use = await current(domain, undefined, verified);
        uses.set(domain, use);
      }
      if (tool.component && JSON.stringify(tool.component) !== JSON.stringify(use.binding))
        throw new Error('plugin_component_changed');
    }
    return uses;
  };
  const components: NonNullable<ExecutionBindingAuthorityDeps['components']> = {
    async resolveAll(principal, tools) {
      const targets = tools.map(domainFor);
      const owned = tools.filter((_, index) => targets[index] !== undefined);
      if (!owned.length) return tools.map(() => undefined);
      const uses = await componentUses(principal, owned, 'resolve');
      return targets.map((domain) => {
        if (!domain) return undefined;
        const use = uses.get(domain);
        if (!use) throw new Error('plugin_component_unavailable');
        return use.binding;
      });
    },
    async resolve(principal, tool) {
      const domain = domainFor(tool);
      if (!domain) return undefined;
      return (await componentUses(principal, [tool], 'resolve')).get(domain)!.binding;
    },
    async revalidate(principal, tool) {
      await componentUses(principal, [tool], 'revalidate');
    },
    async withCommitGuard(principal, tools, task) {
      const guard = input.driver.withCommitGuard;
      if (!guard) throw new Error('plugin_commit_context_unavailable');
      const sealed = structuredClone({ principal, tools });
      const fingerprint = JSON.stringify(sealed);
      const verify = async () => {
        if (JSON.stringify({ principal, tools }) !== fingerprint)
          throw new Error('plugin_binding_changed');
        return componentUses(sealed.principal, sealed.tools, 'revalidate');
      };
      const uses = await verify();
      const guards = await Promise.all(
        [...uses.values()].map((use) => store.componentUseGuard(use.actor.tenantId, use.binding))
      );
      return guard.call(input.driver, guards, async () => {
        await verify();
        const result = await task();
        await verify();
        return result;
      }) as Promise<Awaited<ReturnType<typeof task>>>;
    }
  };
  const listPackages = async () => {
    const { actor } = await identities();
    const revisions = await service.listRevisions(actor);
    const installed = new Set(
      (await service.installationContext(actor, 'bundle-host')).map(({ revision }) =>
        storedBuiltinPackageName(revision.packageKey)
      )
    );
    const unregistered = bundles
      .filter(
        ({ supply }) =>
          !installed.has(supply.packageKey) &&
          !revisions.some(
            (row) => row.packageKey === supply.packageKey && row.digest === supply.digest
          )
      )
      .map(({ supply }) => supply);
    return {
      packages: [...revisions, ...unregistered]
        .filter((revision) =>
          bundles.some((bundle) => bundle.supply.packageKey === revision.packageKey)
        )
        .map((revision) => {
          const shipped = [...available].find(
            ([, b]) =>
              b.supply.packageKey === revision.packageKey && b.supply.digest === revision.digest
          );
          const bundled = shipped?.[1];
          const deviceOperations = shipped && hosts.get(shipped[0])?.deviceOperations;
          const display = revision.components.some((part) => part.kind === 'bundle-host')
            ? pluginDeclarationDisplay(revision)
            : undefined;
          if (display && deviceOperations) {
            display.declaredCapabilities = display.declaredCapabilities.filter((operation) =>
              deviceOperations.includes(operation.id)
            );
          }
          const icons = bundled
            ? pluginReleaseIcons(bundled.supply, bundled.supply.files)
            : pluginReleaseIcons(revision);
          const fields = documentAssetLocalization(revision.originalManifest);
          // Only the exact shipped release can supply host-owned members. Never send
          // execution instructions or package files to the catalog.
          const index = bundled?.supply.manifestIndex;
          const skills = index?.members.flatMap((member) => {
            if (
              member.kind !== 'Skill' ||
              member.owner !== index.root ||
              !member.hostEntry ||
              !bundled?.entries.some((entry) => entry.id === member.hostEntry)
            )
              return [];
            const display = componentAssetLocalization(
              revision.originalManifest,
              'skills',
              member.name,
              { name: member.name }
            );
            return [
              hostedSkillPresentation({
                ...display,
                key: hostedSkillKey(member.hostEntry, member.name),
                slug: member.name
              })
            ];
          });
          const references = releasePluginReferences(revision);
          const description = localizedAssetField(fields, 'description');
          return {
            packageId: 'packageId' in revision ? revision.packageId : '',
            packageKey: revision.packageKey,
            originalVersion: revision.originalVersion,
            digest: revision.digest,
            ...pluginCatalogTags(fields),
            ...(skills?.length ? { contents: { skills, tools: [] } } : {}),
            ...(icons.root ? { icon: icons.root } : {}),
            ...(references.root ? { references: references.root } : {}),
            ...(bundled
              ? {
                  ...(shipped &&
                  !installed.has(revision.packageKey) &&
                  hosts.get(shipped[0])?.active()
                    ? { builtin: shipped[0] }
                    : {}),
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
            ...display,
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
  };
  const cordisInventory = async () => {
    const inventory = createCordisInventory(bundles);
    inventory.host(input.composition.snapshot(), input.context);
    return inventory
      .entries()
      .filter(
        (row) =>
          row.package && bundles.some((bundle) => bundle.supply.packageKey === row.package!.key)
      );
  };
  const routeEntry = (route: (typeof standardPluginControlRoutes)[number]) =>
    trustedRouteEntry<StandardPluginRouteContext>(route, {
      payload: {
        safeParse(raw) {
          const parsed = mobilePluginPayloads[route.operation].safeParse(raw ?? null);
          return parsed.success
            ? { success: true, data: (parsed.data ?? {}) as Record<string, unknown> }
            : { success: false };
        }
      },
      // The inventory selector picks the route; it is not part of either route's query.
      ...(route.method === 'GET' ? { request: () => ({}) } : {}),
      invalid: refused(new StandardPluginRefusal(400, 'invalid_request')),
      failure: (error) => refusedPlugin(standardPluginRefusal(error)),
      async context() {
        if (!(await input.resolve())) throw new StandardPluginRefusal(401, 'unauthenticated');
        const { actor } = await identities();
        return {
          actor,
          service,
          packages: listPackages,
          installations: async () => service.listInstallations(actor),
          cordis: cordisInventory
        };
      }
    });
  const refusedPlugin = (refusal: StandardPluginRefusal) => ({
    ...refused(refusal),
    ...(refusal.reason ? { reason: refusal.reason } : {})
  });
  const packages = routeEntry(listPluginPackagesRoute);
  const cordis = routeEntry(pluginCordisInventoryRoute);
  const control = routeEntry(controlPluginInstallationRoute);
  const entries = new Map<string, TrustedEntryHandler>([
    [
      'plugin.packages.list',
      (raw) => ((raw as { inventory?: unknown } | null)?.inventory ? cordis(raw) : packages(raw))
    ],
    [
      'plugin.installations.control',
      async (raw) => {
        const request = mobilePluginPayloads['plugin.installations.control'].safeParse(raw);
        if (!request.success || request.data.action !== 'install') return control(raw);
        if (!(await input.resolve()))
          return refused(new StandardPluginRefusal(401, 'unauthenticated'));
        try {
          const { builtin, digest } = request.data;
          const domain = domains.find((key) => key === builtin);
          const bundle = domain && available.get(domain);
          if (!domain || !bundle || bundle.supply.digest !== digest || !hosts.get(domain)?.active())
            throw new StandardPluginError('conflict', 'Plugin offer unavailable');
          const { actor } = await identities();
          await service.assertAction(actor, 'install', {
            scopeKind: 'user',
            scopeId: actor.subjectId
          });
          const existing = await service.installationContext(actor, 'bundle-host');
          if (
            existing.some(
              ({ revision }) =>
                storedBuiltinPackageName(revision.packageKey) === bundle.supply.packageKey
            )
          )
            throw new StandardPluginError('conflict', 'Plugin installation changed');
          await restore(domain);
          const id = await ensureInstallation(actor, domain);
          return (await service.inspect(actor, id)).installation;
        } catch (error) {
          return refusedPlugin(standardPluginRefusal(error));
        }
      }
    ],
    ...[listPluginInstallationsRoute, inspectPluginInstallationRoute, pluginCodeApprovalRoute].map(
      (route) => [route.operation, routeEntry(route)] as const
    )
  ]);
  async function retain(domain: Domain, verified?: ReturnType<typeof identityOf>) {
    const use = await current(domain, undefined, verified);
    const fingerprint = JSON.stringify(use.binding);
    const check = async () => {
      const next = await current(domain);
      if (!sameIdentity(next.live, use.live) || JSON.stringify(next.binding) !== fingerprint)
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
  }
  return {
    service,
    store,
    declarations,
    entries,
    components,
    uiAvailability,
    supports: (domain: Domain) => available.has(domain),
    async authorizeResultTransfer(entry: string, raw: unknown) {
      if (entry !== 'plugin.installations.list' && entry !== 'plugin.packages.list') return null;
      mobilePluginPayloads[entry].parse(raw ?? null);
      const { live } = await identities();
      return async () => {
        const current = await identities();
        if (!sameIdentity(live, current.live)) throw new Error('plugin_owner_changed');
      };
    },
    async initialize(domain: Domain) {
      if (!hosts.get(domain)?.active()) return;
      const { actor } = await identities();
      await restore(domain);
      await ensureInstallation(actor, domain);
    },
    retain: (domain: Domain) => retain(domain),
    guardEntry(domain: Domain, handler: TrustedEntryHandler): TrustedEntryHandler {
      return async (raw) => {
        // Preserve each entry's original unauthenticated response contract.
        const live = await input.resolve();
        if (!live) return handler(raw);
        const use = await retain(domain, identityOf(live)).catch((error: unknown) => {
          if (domain !== 'starmap') throw error;
          return null;
        });
        if (!use)
          return {
            ok: false,
            status: 503,
            code: 'plugin_unavailable',
            message: '插件暂不可用，请在插件中心查看状态。'
          };
        return use.run(() => handler(raw));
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
            plugin: mobileEntries[domain](implementation),
            ...(domain === 'starmap' ? { projection: starmapProjection } : {})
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
