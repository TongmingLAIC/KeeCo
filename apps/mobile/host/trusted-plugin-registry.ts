import { systemFactories } from './system-factories.generated.js';
import declarations, { type MobileHost } from '@keeco/plugins/composition/bindings/mobile.host';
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
import { mobileDevicePluginOrigins } from '@keeco/contracts/mobile-device';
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
  pluginRuntimeCapabilitiesRoute,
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
  inheritedMobileStops,
  mobileReviewDomains,
  isHostBundleInstallation,
  matchesNativeBinding,
  hostRosters,
  readHostBundle,
  shippedDeclaration,
  supportsHostPlatform,
  type Composition,
  type HostBundle
} from '@keeco/plugins/composition/portable';
import {
  SqliteApplicationPermissionDeclarations,
  coreFilesPermissionScope,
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
import { mobileDeviceCatalogCopy } from './mobile-device-catalog.js';

const mobileEntries = systemFactories satisfies Record<
  (typeof hostRosters.mobile)[number],
  unknown
>;
const sharedMobilePackages = new Set(
  Object.values(mobileDevicePluginOrigins).map((name) => '@keeco/plugins/' + name)
);

type Domain = keyof typeof mobileEntries;
type PolicyDomain = keyof typeof applicationDomains;
export function assembleMobileProfiles<Domain extends string>(
  factories: Record<Domain, unknown>,
  declarations: readonly MobileHost[]
) {
  const profiles = new Map<Domain, MobileHost>();
  const reserved = new Map<string, Domain>();
  const fileReads = new Set<string>();
  for (const profile of declarations) {
    const domain = profile.domain as Domain;
    if (!Object.hasOwn(factories, domain) || profiles.has(domain))
      throw new Error('Invalid mobile host domain ' + domain);
    profiles.set(domain, profile);
    for (const id of profile.fileReads ?? []) fileReads.add(id);
    for (const id of [...(profile.fileReads ?? []), ...(profile.connection?.capabilities ?? [])]) {
      if (reserved.has(id)) throw new Error('Duplicate mobile capability ' + id);
      reserved.set(id, domain);
    }
  }
  function mobileFeature<K extends keyof MobileHost>(name: K) {
    let match: { domain: Domain; feature: NonNullable<MobileHost[K]> } | undefined;
    for (const [domain, profile] of profiles) {
      const feature = profile[name];
      if (feature == null) continue;
      if (match) throw new Error('Duplicate mobile provider for ' + name);
      match = { domain, feature };
    }
    return match;
  }
  const sessionStorageDomains = [
    mobileFeature('sessionStorage'),
    mobileFeature('projectStorage')
  ].flatMap((provider) => (provider ? [provider.domain] : []));
  function mobileEntryOwner(name: string, kind: 'entry' | 'transfer') {
    const owners = [...profiles].filter(([, p]) => p[kind]?.(name));
    if (owners.length > 1) throw new Error('Ambiguous mobile entry ' + name);
    return owners[0]?.[0];
  }

  return { profiles, reserved, fileReads, mobileFeature, sessionStorageDomains, mobileEntryOwner };
}
const { profiles, reserved, fileReads, mobileFeature, sessionStorageDomains, mobileEntryOwner } =
  assembleMobileProfiles(mobileEntries, declarations);
export const mobileProfiles: ReadonlyMap<Domain, MobileHost> = profiles;
export { mobileFeature, sessionStorageDomains, mobileEntryOwner };

type Host = {
  /** An original Cordis owner already mounted by the host. */
  mounted?: boolean;
  view?: { key: string; version: string; uiService?: string };
  requiresInstallation?: boolean;
  capabilities?: readonly string[];
  connection?(): Promise<{ id: string; capabilities: readonly string[] } | null>;
  deviceOperations?: readonly string[];
  multipleAttachments?: boolean;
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
  runs: Pick<RunStore, 'getRun' | 'listCalls' | 'revalidateSessionRun'>;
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
  if (!input.artifacts)
    for (const [domain, profile] of profiles)
      if (profile.requiresArtifacts) available.delete(domain);
  const hosts = new Map<Domain, Host>();
  const deviceDomains = new Set(
    [...available.keys()].filter((domain) =>
      shippedDeclaration(domain).capabilities.some((operation) =>
        operation.permissions.some((permission) => permission.resourceType === 'device')
      )
    )
  );
  // Native registration reflects hardware and embedded extensions. A disabled
  // installation still has that registration and must remain manageable.
  const catalogBundles = () =>
    [...available].flatMap(([domain, bundle]) =>
      !deviceDomains.has(domain) || hosts.get(domain)?.deviceOperations?.length ? [bundle] : []
    );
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
  const byPackage = new Map(
    [...available].map(([domain, bundle]) => [bundle.supply.packageKey, domain])
  );
  const registered: HostBundle[] = [];
  const host = new HostBundleOwner({
    bundles: registered,
    composition: input.composition,
    platform,
    ownership: ({ supply }) => {
      const domain = byPackage.get(supply.packageKey);
      return domain && hosts.get(domain)?.mounted ? 'shared' : 'exclusive';
    },
    service: () => service
  });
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
    owners: { 'bundle-host': host }
  });

  const restorations = new Map<Domain, Promise<void>>();
  let recovery: Promise<void> | undefined;
  async function recoverInterruptedBundles() {
    const { failed } = await service.reconcileTransitions();
    // Finishing an older upgrade can itself leave an interrupted activation
    // when that release has since been replaced by the shipped bundle.
    if (failed.length) await service.reconcileTransitions();
  }
  async function recover() {
    // Provisioning caches the installation id. Settle durable transitions first.
    await (recovery ??= recoverInterruptedBundles().catch((error: unknown) => {
      recovery = undefined;
      throw error;
    }));
  }
  async function restore(domain: Domain) {
    await recover();
    let pending = restorations.get(domain);
    if (!pending) {
      const packageKey = available.get(domain)!.supply.packageKey;
      pending = service
        .restoreProcessResources(
          ['bundle-host'],
          (_row, revision) => !!host.binding(revision),
          packageKey
        )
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
  const ensureInstallation = (actor: StandardActor, domain: Domain, reinstallAfter?: string) => {
    if (!available.has(domain)) throw new Error('plugin_platform_unsupported');
    const key = installationKey(actor, domain);
    let pending = installations.get(key);
    if (reinstallAfter && pending && pending !== reinstallAfter)
      throw new StandardPluginError('conflict', 'Plugin installation changed');
    if (!pending || reinstallAfter) {
      pending = initializeHostBundle(
        service,
        actor,
        available.get(domain)!,
        reinstallAfter ? { reinstallKey: reinstallAfter, reviewBeforeEnable: true } : {}
      )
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
  async function resumeInstalled() {
    const live = await input.resolve();
    if (!live) return;
    const { actor } = identityOf(live);
    await recover();
    const rows = await service.listInstallations(actor, 'bundle-host');
    for (const { installation, revision } of rows) {
      const key = storedBuiltinPackageName(revision.packageKey);
      const domain = byPackage.get(key);
      if (
        !domain ||
        !hosts.get(domain)?.active() ||
        installation.scopeKind !== 'user' ||
        installation.scopeId !== actor.subjectId ||
        installation.observedState === 'tombstoned'
      )
        continue;
      // One installation that cannot be restored must not keep the owner from signing in.
      // Its next use restores it again and reports the failure there.
      try {
        await restore(domain);
        if (installation.desiredState === 'enabled' && host.binding(revision)) {
          installations.set(installationKey(actor, domain), installation.id);
        } else {
          await ensureInstallation(actor, domain);
        }
      } catch {
        continue;
      }
    }
  }
  async function bootstrap() {
    await resumeInstalled();
    const { actor } = await identities();
    for (const [domain, implementation] of hosts) {
      if (!implementation.requiresInstallation || !implementation.active()) continue;
      // An unavailable optional installation must not prevent the owner from signing in.
      await restore(domain)
        .then(() => ensureInstallation(actor, domain))
        .catch(() => {});
    }
  }
  const readInstallations = async (actor: StandardActor) => {
    const current = await service.listInstallations(actor);
    // Retain the old installation ledger for recorded calls and inherited
    // stops, without offering a second set of controls for an absent host.
    return current.filter(({ installation, revision }) => {
      const key = storedBuiltinPackageName(revision.packageKey);
      if (!isHostBundleInstallation(installation.idempotencyKey, key, 'user')) return true;
      if (sharedMobilePackages.has(key)) return false;
      return !mobileReviewDomains.some(
        (domain) => key === '@keeco/plugins/' + domain && !available.has(domain)
      );
    });
  };
  // A visible command is not admission. Only current() may acquire an installation for use.
  const uiAvailability = async (generations?: Map<Domain, string>) => {
    const { actor } = await identities();
    const rows = await service.installationContext(actor, 'bundle-host');
    const installed = new Set(
      rows
        .filter(
          ({ installation }) =>
            installation.scopeKind === 'user' && installation.scopeId === actor.subjectId
        )
        .map(({ revision }) => storedBuiltinPackageName(revision.packageKey))
    );
    const candidates = [...hosts.keys()]
      .map((domain) => available.get(domain)!.supply.packageKey)
      .filter((key) => !installed.has(key));
    const stopped = await inheritedMobileStops(service, actor, candidates, rows);
    return (domain: Domain, installedOnly = false) => {
      const bundle = available.get(domain);
      if (!bundle || !hosts.get(domain)?.active()) return false;
      const matches = rows.filter(
        ({ installation, revision }) =>
          installation.scopeKind === 'user' &&
          installation.scopeId === actor.subjectId &&
          storedBuiltinPackageName(revision.packageKey) === bundle.supply.packageKey
      );
      if (!matches.length)
        return (
          !installedOnly &&
          !hosts.get(domain)?.requiresInstallation &&
          !stopped.has(bundle.supply.packageKey) &&
          !installations.has(installationKey(actor, domain))
        );
      const live = matches.filter(
        ({ installation }) => installation.observedState !== 'tombstoned'
      );
      if (live.length !== 1) return false;
      const { installation, control, codeApproved } = live[0]!;
      const enabled =
        codeApproved &&
        !installation.revokedAt &&
        control.phase === 'idle' &&
        installation.desiredState === 'enabled' &&
        ['active', 'partially_active'].includes(installation.observedState) &&
        control.acquisitions.some(
          (receipt) =>
            receipt.componentId === 'host' &&
            !receipt.released &&
            !receipt.failure &&
            receipt.packageId === installation.packageId &&
            receipt.controlVersion === installation.controlVersion &&
            !!receipt.resourceId &&
            host.ready(installation.id, receipt.resourceId)
        );
      if (enabled) generations?.set(domain, installation.id + ':' + installation.controlVersion);
      return enabled;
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
    if (!installed) {
      await restore(domain);
      // A stale task must not implicitly install a replacement over a stop.
      if (mobileReviewDomains.some((key) => key === domain) && !(await uiAvailability())(domain))
        throw new StandardPluginError('conflict', 'Plugin contribution is unavailable');
    }
    if (typeof installed !== 'string')
      await (installed ?? ensureInstallation(identity.actor, domain));
    const admitted = await store.resolveUserComponent(
      identity.actor.tenantId,
      identity.actor.subjectId,
      bundle.supply.packageKey,
      'host',
      undefined,
      typeof installed === 'string' ? { kind: 'local-owner', id: identity.live.ownerId } : undefined
    );
    if (!admitted) throw new StandardPluginError('conflict', 'Plugin contribution is unavailable');
    const { binding } = admitted;
    const { installationId } = binding;
    if (host.requiresCapabilities(installationId, binding.resourceId))
      await service.authorizeComponent(
        identity.actor,
        installationId,
        binding.componentId,
        binding.controlVersion,
        binding.packageDigest
      );
    if (!host.ready(installationId, binding.resourceId)) throw new Error('plugin_host_unavailable');
    await implementation.probe();
    if (!implementation.active() || !host.ready(installationId, binding.resourceId))
      throw new Error('plugin_host_unavailable');
    if (
      profiles.get(domain)?.application &&
      Object.hasOwn(applicationDomains, domain) &&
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
  const files = coreFilesPermissionScope(async () => {
    const current = await input.resolve();
    return current && current.ownerId === input.filesOwnerId
      ? { ownerId: current.ownerId, deviceId: current.deviceId, ...current.scope }
      : null;
  });
  const declarations = await SqliteApplicationPermissionDeclarations.open(
    input.driver,
    input.runs,
    async (run, capability, retained) => {
      if (fileReads.has(capability)) {
        const { live, actor } = await identities();
        const principal = run.input.principal;
        const proof = principal?.localOwnerAuthentication;
        if (
          proof?.ownerId !== live.ownerId ||
          proof.deviceId !== live.deviceId ||
          principal?.subject.kind !== 'user' ||
          principal.subject.id !== actor.subjectId ||
          principal.tenantId !== actor.tenantId ||
          principal.delegatedBy ||
          principal.accountAuthentication ||
          principal.peerAccess
        )
          return null;
        return files.current(live.ownerId, capability, retained);
      }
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
    if (fileReads.has(capability)) return files.predicates(capability, expected);
    const use = await currentApplication(capability);
    if (!use || !sameScope(scopeOf(use), expected)) throw new Error('plugin_component_changed');
    return [await store.componentUseGuard(use.actor.tenantId, use.binding)];
  });
  input.permissions.attachApplications(declarations);
  const domainFor = (tool: BoundTool) =>
    reserved.get(tool.capability) ??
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
    const grants = new Map<Domain, Awaited<ReturnType<NonNullable<Host['connection']>>>>();
    for (const tool of tools) {
      const domain = domainFor(tool);
      if (!domain || (mode === 'revalidate' && !tool.component))
        throw new Error('plugin_component_unavailable');
      const connection = hosts.get(domain)?.connection;
      if (!grants.has(domain) && (connection || profiles.get(domain)?.connection))
        grants.set(domain, connection ? await connection() : null);
      const grant = grants.get(domain);
      if (grants.has(domain) && !grant?.capabilities.includes(tool.capability)) {
        if (mode === 'resolve' && !tool.component) continue;
        throw new Error('plugin_connection_changed');
      }
      let use = uses.get(domain);
      if (!use) {
        const verified = uses.size ? await identities() : { live, actor };
        if (!sameIdentity(verified.live, live)) throw new Error('plugin_owner_changed');
        use = await current(domain, undefined, verified);
        if (grant) use = { ...use, binding: { ...use.binding, connectionId: grant.id } };
        uses.set(domain, use);
      }
      if (tool.component && JSON.stringify(tool.component) !== JSON.stringify(use.binding))
        throw new Error('plugin_component_changed');
    }
    return { uses, grants };
  };
  const components: NonNullable<ExecutionBindingAuthorityDeps['components']> = {
    async resolveAll(principal, tools) {
      const targets = tools.map(domainFor);
      const owned = tools.filter((_, index) => targets[index] !== undefined);
      if (!owned.length) return tools.map(() => undefined);
      const { uses, grants } = await componentUses(principal, owned, 'resolve');
      return targets.map((domain, index) => {
        if (!domain) return undefined;
        if (
          grants.has(domain) &&
          !grants.get(domain)?.capabilities.includes(tools[index]!.capability)
        )
          return null;
        const use = uses.get(domain);
        if (!use) throw new Error('plugin_component_unavailable');
        return use.binding;
      });
    },
    async resolve(principal, tool) {
      const domain = domainFor(tool);
      if (!domain) return undefined;
      return (await componentUses(principal, [tool], 'resolve')).uses.get(domain)?.binding ?? null;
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
      const { uses } = await verify();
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
  // The desktop host descriptor contains nested executable schemas beyond the
  // bridge depth limit. Only the installation identity and mobile actions are public.
  const mobileSnapshot = (value: unknown) => {
    if (!value || typeof value !== 'object' || !('revision' in value)) return value;
    const revision = value.revision as Awaited<ReturnType<typeof service.inspect>>['revision'];
    if (!revision || !profiles.get(byPackage.get(revision.packageKey)!)?.connection) return value;
    const { packageId, packageKey, originalVersion, digest, components } = revision;
    return {
      ...value,
      revision: {
        packageId,
        packageKey,
        originalVersion,
        digest,
        components: components
          .filter((c) => c.kind === 'bundle-host')
          .map(({ id, name, kind }) => ({ id, name, kind }))
      }
    };
  };
  // Only a released, user-owned system installation can offer an explicit reinstall.
  // Retain its ID so an offer opened before removal cannot create the replacement.
  function installationHistory(
    actor: StandardActor,
    rows: Awaited<ReturnType<typeof service.installationContext>>
  ) {
    const history = new Map<string, string | null>();
    for (const { installation, revision, control } of rows) {
      const key = storedBuiltinPackageName(revision.packageKey);
      const prior = history.get(key);
      if (prior === null) continue;
      const domain = domains.find((name) => available.get(name)?.supply.packageKey === key);
      if (
        !domain ||
        installation.scopeKind !== 'user' ||
        installation.scopeId !== actor.subjectId ||
        installation.observedState !== 'tombstoned' ||
        control.phase !== 'idle'
      )
        history.set(key, null);
      else if (!prior || prior < installation.id) history.set(key, installation.id);
    }
    return history;
  }
  const listPackages = async () => {
    const { actor } = await identities();
    const catalog = catalogBundles();
    const rows = await service.listInstallations(actor, 'bundle-host');
    const revisions = await service.listRevisions(actor);
    const history = installationHistory(actor, rows);
    const unregistered = catalog
      .filter(
        ({ supply }) =>
          history.get(supply.packageKey) !== null &&
          !revisions.some(
            (row) => row.packageKey === supply.packageKey && row.digest === supply.digest
          )
      )
      .map(({ supply }) => supply);
    return {
      packages: [...revisions, ...unregistered]
        .filter((revision) =>
          catalog.some((bundle) => bundle.supply.packageKey === revision.packageKey)
        )
        .map((revision) => {
          // A previous release may still declare an operation moved to another plugin.
          // Show only operations also supported by this device.
          const key = byPackage.get(revision.packageKey);
          const match = key && ([key, available.get(key)!] as const);
          const shipped = match?.[1].supply.digest === revision.digest ? match : undefined;
          const bundled = shipped?.[1];
          const native =
            match &&
            (!!shipped || ('assets' in revision && matchesNativeBinding(match[1], revision)));
          const reinstallAfter = history.get(revision.packageKey);
          const deviceHost = match && hosts.get(match[0]);
          const deviceOperations = deviceHost?.deviceOperations;
          const display = revision.components.some((part) => part.kind === 'bundle-host')
            ? pluginDeclarationDisplay(revision)
            : undefined;
          let copy: ReturnType<typeof mobileDeviceCatalogCopy>;
          if (display && match && deviceOperations) {
            display.declaredCapabilities = display.declaredCapabilities.filter((operation) =>
              deviceOperations.includes(operation.id)
            );
            display.publicActions = display.publicActions.filter((operation) =>
              deviceOperations.includes(operation.id)
            );
            const actions = display.declaredCapabilities.map(({ id }) => id);
            const singleAttachment = !!native && deviceHost?.multipleAttachments === false;
            if (actions.length)
              copy = mobileDeviceCatalogCopy(match[0], actions, input.platform, singleAttachment);
            // Projection only. The authorized release and its digest stay intact.
            if (singleAttachment && copy) {
              for (const operation of display.declaredCapabilities) {
                const fields = operation.input?.properties;
                if (!fields || typeof fields !== 'object' || !('additionalAttachmentIds' in fields))
                  continue;
                const properties = { ...fields };
                delete properties.additionalAttachmentIds;
                operation.input = { ...operation.input, properties };
                operation.description = copy.summary['zh-CN'];
              }
            }
            if (copy && display.i18n) {
              for (const [locale, fields] of Object.entries(display.i18n.translations)) {
                const key = locale.startsWith('en') ? 'en' : 'zh-CN';
                fields.summary = copy.summary[key];
                if (copy.name) fields.name = copy.name[key];
              }
            }
          }
          const restricted = match && profiles.get(match[0])?.connection;
          if (display && restricted) {
            const actions = new Set(restricted.capabilities);
            display.declaredCapabilities = display.declaredCapabilities.filter((item) =>
              actions.has(item.id)
            );
            display.publicActions = display.publicActions.filter((item) => actions.has(item.id));
            display.declaredConnections = [];
            display.declaredSkills = [];
            display.capabilityGroups = [];
            display.summary = restricted.summary['zh-CN'];
            for (const [locale, fields] of Object.entries(display.i18n?.translations ?? {})) {
              fields.summary = restricted.summary[locale.startsWith('en') ? 'en' : 'zh-CN'];
            }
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
            ...(!restricted && skills?.length ? { contents: { skills, tools: [] } } : {}),
            ...(icons.root ? { icon: icons.root } : {}),
            ...(references.root ? { references: references.root } : {}),
            ...(bundled
              ? {
                  ...(shipped && reinstallAfter !== null && hosts.get(shipped[0])?.active()
                    ? { builtin: shipped[0], ...(reinstallAfter && { reinstallAfter }) }
                    : {}),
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
            ...(native && { hostKey: match[0] }),
            ...display,
            ...copy,
            components: revision.components
              .filter((item) => !restricted || item.kind === 'bundle-host')
              .map(({ id, name, kind, descriptor }) => ({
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
    const catalog = catalogBundles();
    const inventory = createCordisInventory(catalog);
    inventory.host(input.composition.snapshot(), input.context);
    return inventory
      .entries()
      .filter(
        (row) =>
          row.package && catalog.some((bundle) => bundle.supply.packageKey === row.package!.key)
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
          installations: async () => (await readInstallations(actor)).map(mobileSnapshot),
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
  const capabilities = routeEntry(pluginRuntimeCapabilitiesRoute);
  const control = routeEntry(controlPluginInstallationRoute);
  const entries = new Map<string, TrustedEntryHandler>([
    [
      'plugin.packages.list',
      (raw) => {
        const inventory = (raw as { inventory?: unknown } | null)?.inventory;
        if (inventory === 'runtime-capabilities') return capabilities(raw);
        return inventory === 'cordis' ? cordis(raw) : packages(raw);
      }
    ],
    [
      'plugin.installations.control',
      async (raw) => {
        const request = mobilePluginPayloads['plugin.installations.control'].safeParse(raw);
        if (
          !request.success ||
          (request.data.action !== 'install' && request.data.action !== 'upgrade')
        )
          return control(raw);
        if (!(await input.resolve()))
          return refused(new StandardPluginRefusal(401, 'unauthenticated'));
        try {
          const { actor } = await identities();
          if (request.data.action === 'upgrade') {
            const { id, targetPackageId } = request.data;
            const { revision } = await service.inspect(actor, id);
            const target = (await service.listRevisions(actor, revision.packageKey)).find(
              (item) => item.packageId === targetPackageId
            );
            if (!target || !host.binding(target))
              throw new StandardPluginError('conflict', 'No compatible native plugin');
            return control(raw);
          }
          const { builtin, digest, reinstallAfter } = request.data;
          const domain = domains.find((key) => key === builtin);
          const bundle = domain && available.get(domain);
          if (!domain || !bundle || bundle.supply.digest !== digest || !hosts.get(domain)?.active())
            throw new StandardPluginError('conflict', 'Plugin offer unavailable');
          await service.assertAction(actor, 'install', {
            scopeKind: 'user',
            scopeId: actor.subjectId
          });
          const existing = await service.listInstallations(actor, 'bundle-host');
          if (installationHistory(actor, existing).get(bundle.supply.packageKey) !== reinstallAfter)
            throw new StandardPluginError('conflict', 'Plugin installation changed');
          await restore(domain);
          const id = await ensureInstallation(actor, domain, reinstallAfter);
          return (await service.inspect(actor, id)).installation;
        } catch (error) {
          return refusedPlugin(standardPluginRefusal(error));
        }
      }
    ],
    [
      inspectPluginInstallationRoute.operation,
      async (raw) => mobileSnapshot(await routeEntry(inspectPluginInstallationRoute)(raw))
    ],
    ...[listPluginInstallationsRoute, pluginCodeApprovalRoute].map(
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
  const registry = {
    service,
    store,
    declarations,
    bootstrap,
    resumeInstalled,
    entries,
    components,
    uiAvailability,
    async filterUI(bindings: { pluginKey: string; active: boolean; generation: string | null }[]) {
      const generations = new Map<Domain, string>();
      const enabled = await uiAvailability(generations).catch(() => undefined);
      const uiDomains = new Map(
        input.composition
          .snapshot()
          .flatMap(({ name, runtime }) =>
            runtime?.ui ? [[runtime.key, byPackage.get(name)] as const] : []
          )
      );
      for (const binding of bindings) {
        const domain = uiDomains.get(binding.pluginKey);
        if (!binding.active || !domain) continue;
        const installedView = !!hosts.get(domain)?.view;
        if (!enabled?.(domain, installedView)) {
          binding.active = false;
          binding.generation = null;
        } else if (installedView && binding.generation) {
          // A reinstallation can leave the Cordis fiber alive while replacing all of its UI targets.
          binding.generation += ':' + generations.get(domain);
        }
      }
    },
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
    retain: (domain: Domain) => retain(domain),
    guardEntry(domain: Domain, handler: TrustedEntryHandler): TrustedEntryHandler {
      return async (raw) => {
        // Preserve each entry's original unauthenticated response contract.
        const live = await input.resolve();
        if (!live) return handler(raw);
        const use = await retain(domain, identityOf(live)).catch((error: unknown) => {
          if (!hosts.get(domain)?.requiresInstallation) throw error;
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
      if (entry && !implementation.mounted) {
        const view = implementation.view;
        if (view && view.version !== bundle.supply.originalVersion)
          throw new Error('plugin_view_version_mismatch');
        const projection = view?.uiService
          ? view
          : view?.version
            ? { key: view.key, version: view.version, uiLifecycle: 'activation' as const }
            : undefined;
        await input.composition.mountAll([
          {
            name: entry.name!,
            plugin: mobileEntries[domain](implementation),
            ...(projection && { projection })
          }
        ]);
      }
      if (bundle) {
        registered.push(bundle);
        hosts.set(domain, implementation);
      }
      return {
        current: (capability?: string) => current(domain, capability),
        scope: async (capability?: string) => scopeOf(await current(domain, capability)),
        guard: (actor: StandardActor, binding: PluginComponentBinding) =>
          store.componentUseGuard(actor.tenantId, binding)
      };
    }
  };
  for (const domain of available.keys()) {
    const factory = mobileEntries[domain];
    if ('standaloneView' in factory)
      await registry.register(domain, {
        ...factory.standaloneView,
        requiresInstallation: true,
        active: () => true,
        probe: async () => {}
      });
  }
  return registry;
}
export type TrustedPluginRegistry = Awaited<ReturnType<typeof openTrustedPluginRegistry>>;
