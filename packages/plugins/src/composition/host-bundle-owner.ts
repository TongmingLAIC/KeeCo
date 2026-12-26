import gt from 'semver/functions/gt.js';
import valid from 'semver/functions/valid.js';
import { newEntityId } from '@keeco/ids';
import { storedBuiltinPackageName, releasePluginDeclaration } from '@keeco/contracts';
import {
  hostBundleInstallKey,
  isHostBundleInstallation
} from '@keeco/plugin-platform/composition/portable';
export { hostBundleInstallKey, isHostBundleInstallation };
import { installationHistory } from '../compatibility/installation-history.js';
export {
  desktopSearchPredecessor,
  inheritedMobileStops,
  mobileReviewDomains
} from '../compatibility/installation-history.js';
import { matchesNativeBinding } from './native-binding.js';
import type { Composition } from './mount.js';
import { runtimeHostFamily, supportsHostPlatform, type HostBundle } from './host-bundle.js';
import {
  StandardPluginError,
  hasRequiredCapabilities,
  type StandardActor,
  type StandardPluginService,
  type StandardResourceContext,
  type StandardRevision,
  type StandardControl,
  type StandardResourceOwner
} from '@keeco/plugin-platform/portable';
export interface PluginLifetime {
  readonly active: boolean;
  onDispose(callback: () => void): () => void;
}

const unavailableLifetime: PluginLifetime = {
  active: false,
  onDispose(callback) {
    callback();
    return () => {};
  }
};

/** One installation owns either a verified native binding or a package generation. */
export class HostBundleOwner implements StandardResourceOwner {
  private readonly resources = new Map<
    string,
    {
      id: string;
      context: StandardResourceContext;
      bundle: HostBundle;
      shared: boolean;
      requiresCapabilities: boolean;
      lifetime: PluginLifetime;
      listeners: Set<() => void>;
    }
  >();
  private readonly claims = new Map<string, string>();
  private readonly fenced = new Set<string>();
  constructor(
    private readonly options: {
      bundles: readonly HostBundle[];
      composition: Composition;
      platform: string;
      runtime?: StandardResourceOwner;
      /** Account installations own admission to a host-managed multi-tenant service. */
      ownership?: 'exclusive' | 'shared' | ((bundle: HostBundle) => 'exclusive' | 'shared');
      availableOnHost?: (bundle: HostBundle) => boolean;
      service(): StandardPluginService;
    }
  ) {}

  get hostFamily() {
    return runtimeHostFamily(this.options.platform);
  }

  binding(revision: Parameters<typeof matchesNativeBinding>[1]): HostBundle | undefined {
    const bundle = this.options.bundles.find(
      (row) => row.supply.packageKey === revision.packageKey
    );
    return bundle && matchesNativeBinding(bundle, revision) ? bundle : undefined;
  }

  ownsAlias(revision: StandardRevision, control: StandardControl): boolean {
    const native = this.options.bundles.find(
      (row) => row.supply.packageKey === revision.packageKey
    );
    return (
      !!native &&
      (!!this.binding(revision) ||
        !!control.manifestBindings?.some((binding) => binding.digest === native.supply.digest))
    );
  }

  available(digest: string): boolean {
    const bundle = this.options.bundles.find((row) => row.supply.digest === digest);
    if (!bundle || !this.availableOnHost(bundle)) return false;
    const entries = this.options.composition.snapshot();
    return bundle.entries.every((entry) =>
      entries.some(
        (row) =>
          row.id === entry.id && row.name === entry.name && row.registered !== false && row.active
      )
    );
  }

  private availableOnHost(bundle: HostBundle) {
    return (
      this.options.availableOnHost?.(bundle) ?? supportsHostPlatform(bundle, this.options.platform)
    );
  }

  lifetime(packageKey: string, installationId?: string): PluginLifetime {
    return (
      [...this.resources.values()].find(
        (row) =>
          row.bundle.supply.packageKey === packageKey &&
          (!installationId || row.context.installationId === installationId)
      )?.lifetime ?? unavailableLifetime
    );
  }

  private async current(context: StandardResourceContext) {
    if (this.fenced.has(context.acquisitionKey))
      throw new Error('Host Bundle acquisition was released');
    const state = await this.options.service().admitBundle(context);
    if (this.fenced.has(context.acquisitionKey))
      throw new Error('Host Bundle acquisition was released');
    return state;
  }

  async acquire(context: StandardResourceContext) {
    if (context.component.kind !== 'bundle-host')
      throw new StandardPluginError('invalid_package', 'Expected a bundle host component');
    const persisted = await this.current(context);
    const bundle = this.binding(persisted.revision);
    if (!bundle) {
      if (!this.options.runtime)
        throw new StandardPluginError('owner_unavailable', 'No compatible package runtime');
      return this.options.runtime.acquire(context);
    }
    if (context.component.id !== 'host' || !this.availableOnHost(bundle))
      throw new StandardPluginError('owner_unavailable', 'Bundle is unavailable on this host');
    const existing = this.resources.get(context.acquisitionKey);
    if (existing) {
      if (!this.ready(context.installationId, existing.id))
        throw new Error('Host Bundle has lost its services');
      return { resourceId: existing.id, acquisitionKey: context.acquisitionKey };
    }
    const { ownership } = this.options;
    const shared = (typeof ownership === 'function' ? ownership(bundle) : ownership) === 'shared';
    const snapshot = this.options.composition.snapshot();
    for (const entry of bundle.entries) {
      if (
        !snapshot.some(
          (row) => row.id === entry.id && row.name === entry.name && row.registered !== false
        ) ||
        (shared
          ? !snapshot.some((row) => row.id === entry.id && row.active)
          : this.claims.has(entry.id))
      )
        throw new Error('Host Bundle entry is unavailable or already owned');
    }
    // Restoring the same durable acquisition preserves accepted Run references.
    // The process lifetime is new; stop/re-enable creates a different acquisition.
    const id =
      persisted.control.acquisitions.find((row) => row.key === context.acquisitionKey)
        ?.resourceId ?? newEntityId();
    const listeners = new Set<() => void>();
    const ready = () => this.ready(context.installationId, id);
    const lifetime: PluginLifetime = {
      get active() {
        return ready();
      },
      onDispose(callback) {
        if (!ready()) {
          callback();
          return () => {};
        }
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      }
    };
    const resource = {
      id,
      context,
      bundle,
      shared,
      lifetime,
      listeners,
      requiresCapabilities: hasRequiredCapabilities(persisted.revision)
    };
    this.resources.set(context.acquisitionKey, resource);
    if (!shared)
      for (const entry of bundle.entries) this.claims.set(entry.id, context.acquisitionKey);
    try {
      if (!shared)
        for (const entry of bundle.entries)
          await this.options.composition.setEnabled(entry.id, true);
      await this.current(context);
      if (!this.ready(context.installationId, resource.id))
        throw new Error('Host Bundle services are unavailable');
      const declaration = releasePluginDeclaration(persisted.revision);
      if (declaration)
        this.options.composition.verifyCapabilities(
          bundle.entries.map((entry) => entry.id),
          declaration
        );
      return { resourceId: resource.id, acquisitionKey: context.acquisitionKey };
    } catch (error) {
      await this.release(context);
      throw error;
    }
  }

  capabilityReady(installationId: string, resourceId: string): boolean {
    return (
      this.ready(installationId, resourceId) ||
      !!this.options.runtime?.capabilityReady?.(installationId, resourceId)
    );
  }

  requiresCapabilities(installationId: string, resourceId: string): boolean {
    return this.resource(installationId, resourceId)?.requiresCapabilities ?? true;
  }

  private resource(installationId: string, resourceId: string) {
    return [...this.resources.values()].find(
      (row) => row.context.installationId === installationId && row.id === resourceId
    );
  }

  ready(installationId: string, resourceId: string): boolean {
    const resource = this.resource(installationId, resourceId);
    return (
      !!resource &&
      !this.fenced.has(resource.context.acquisitionKey) &&
      resource.bundle.entries.every((entry) =>
        this.options.composition
          .snapshot()
          .some((row) => row.id === entry.id && row.name === entry.name && row.active)
      ) &&
      !this.options.composition.healthIssues(resource.bundle.entries.map((entry) => entry.id))
        .length
    );
  }

  async prepareRelease(context: StandardResourceContext) {
    if (!this.resources.has(context.acquisitionKey))
      await this.options.runtime?.prepareRelease?.(context);
  }

  async release(context: StandardResourceContext): Promise<void> {
    this.fenced.add(context.acquisitionKey);
    const resource = this.resources.get(context.acquisitionKey);
    if (!resource) return this.options.runtime?.release(context);
    for (const listener of resource.listeners) listener();
    resource.listeners.clear();
    for (const entry of resource.shared ? [] : [...resource.bundle.entries].reverse()) {
      if (this.claims.get(entry.id) !== context.acquisitionKey)
        throw new Error('Host Bundle resource ownership changed');
      await this.options.composition.setEnabled(entry.id, false);
    }
    if (!resource.shared) for (const entry of resource.bundle.entries) this.claims.delete(entry.id);
    this.resources.delete(context.acquisitionKey);
  }
}

// An explicit release selection survives even a rollback to seeded bytes.
function needsNativeMigration(
  bundle: HostBundle,
  row: { scopeKind: string; idempotencyKey: string },
  revision: StandardRevision,
  releaseSelected = false
) {
  if (releaseSelected || revision.digest === bundle.supply.digest) return false;
  const current = valid(revision.originalVersion);
  const target = valid(bundle.supply.originalVersion);
  if (current && target && gt(current, target)) return false;
  const declaration = releasePluginDeclaration(revision);
  if (declaration?.specVersion === '1.1' && declaration.capabilities.some((c) => c.kind === 'tool'))
    return false;
  return (
    (row.scopeKind === 'user' || row.scopeKind === 'tenant') &&
    isHostBundleInstallation(row.idempotencyKey, bundle.supply.packageKey, row.scopeKind) &&
    (!revision.acquisition || revision.acquisition.channel === 'builtin') &&
    revision.components.some((c) => c.kind === 'bundle-host') &&
    !matchesNativeBinding(bundle, revision)
  );
}

export function hostBundleRestoreFilter(bundles: readonly HostBundle[]) {
  const byKey = new Map(bundles.map((bundle) => [bundle.supply.packageKey, bundle]));
  return (
    row: { scopeKind: string; idempotencyKey: string },
    revision: StandardRevision,
    releaseSelected = false
  ) => {
    const bundle = byKey.get(storedBuiltinPackageName(revision.packageKey));
    return !bundle || !needsNativeMigration(bundle, row, revision, releaseSelected);
  };
}

type Installation = Awaited<ReturnType<StandardPluginService['enable']>>;

// Recovery cannot grant trust to an independently published revision.
async function recoverSystemStop(
  service: StandardPluginService,
  actor: StandardActor,
  bundle: HostBundle,
  installation: Installation,
  options: { enabled?: boolean; recoverSystemCleanup?: boolean }
): Promise<Installation> {
  // The first-time selection may also depend on configuration. The explicit
  // recoverSystemCleanup names availability alone.
  if ((options.recoverSystemCleanup ?? options.enabled) === false) return installation;
  if (installation.observedState !== 'installed_disabled') return installation;
  const { installation: current, revision } = await service.inspect(actor, installation.id);
  if (!matchesNativeBinding(bundle, revision)) return current;
  try {
    return (
      (await service.restoreSystemStop(
        actor,
        current.id,
        revision.digest === bundle.supply.digest ? revision.digest : undefined
      )) ?? current
    );
  } catch {
    // The fenced activation returns to the same durable stop in the regular cleanup.
    return (await service.inspect(actor, current.id).catch(() => null))?.installation ?? current;
  }
}

/** Initial selection is a host Profile decision. A restart never overrides a user's stop or trust
 * withdrawal; it restores a stop that the system's own cleanup made. */
export async function initializeHostBundle(
  service: StandardPluginService,
  actor: StandardActor,
  bundle: HostBundle,
  options: {
    enabled?: boolean;
    scopeKind?: 'tenant' | 'user';
    /** Whether the Bundle can be acquired now. Defaults to the first-time selection. */
    recoverSystemCleanup?: boolean;
    reinstallKey?: string;
    /** Leave approval and activation to a later explicit review. */
    reviewBeforeEnable?: boolean;
  } = {}
) {
  const scopeKind = options.scopeKind ?? 'user';
  const scopeId = scopeKind === 'user' ? actor.subjectId : null;
  const hostInstallKey = hostBundleInstallKey(bundle.supply.packageKey, scopeKind);
  const installations = (
    await service.listInstallations(actor, undefined, bundle.supply.packageKey)
  ).filter(
    (row) => row.installation.scopeKind === scopeKind && row.installation.scopeId === scopeId
  );
  const installed =
    installations.find((row) => row.installation.observedState !== 'tombstoned') ??
    installations[0];
  const history = installationHistory(
    service,
    actor,
    bundle.supply.packageKey,
    scopeKind,
    installed?.revision
  );
  if (
    installed &&
    (installed.installation.observedState !== 'tombstoned' || !options.reinstallKey)
  ) {
    // A reviewed install must not migrate a different release that appeared during review.
    if (options.reviewBeforeEnable && installed.revision.digest !== bundle.supply.digest)
      throw new StandardPluginError('conflict', 'Explicit upgrade required');
    const hasManifest = bundle.supply.files.some((file) => file.path === 'keeco.yaml');
    if (
      installed.installation.observedState !== 'tombstoned' &&
      installed.revision.digest === bundle.supply.digest &&
      hasManifest
    ) {
      if (!installed.revision.manifestIndex)
        await service.importPackage(
          actor,
          bundle.supply,
          'host-index:' + bundle.supply.digest,
          null,
          undefined,
          { channel: 'builtin' }
        );
      if (
        !installed.control.manifestBindings?.some(
          (b) => b.packageId === installed.revision.packageId
        )
      )
        await service.install(actor, {
          packageId: installed.revision.packageId,
          idempotencyKey: installed.installation.idempotencyKey,
          scopeKind,
          scopeId
        });
    }
    const migrate = needsNativeMigration(
      bundle,
      installed.installation,
      installed.revision,
      installed.control.releasePolicy === 'explicit'
    );
    if (
      migrate &&
      installed.control.releasePolicy === 'host' &&
      installed.installation.desiredState === 'disabled' &&
      !(await service.stoppedByActivationCleanup(actor, installed.installation.id))
    )
      return installed.installation;
    if (
      installed.installation.observedState !== 'tombstoned' &&
      installed.control.phase === 'idle' &&
      (migrate || installed.revision.packageKey !== bundle.supply.packageKey)
    ) {
      const versions = await service.listRevisions(actor, bundle.supply.packageKey);
      const matching = versions.find((revision) => revision.digest === bundle.supply.digest);
      const shipped =
        matching && (matching.manifestIndex || !hasManifest)
          ? matching
          : await service.importPackage(
              actor,
              bundle.supply,
              `host-update:${versions[0]?.digest ?? null}:${bundle.supply.digest}`,
              versions[0]?.digest ?? null,
              undefined,
              { channel: 'builtin' }
            );
      if (!migrate) return installed.installation;
      if (history.expandsAccess(shipped) || (await history.keepDisabled()))
        return service.upgrade(
          actor,
          installed.installation.id,
          installed.installation.controlVersion,
          shipped.packageId
        );
      const current = await service.upgrade(
        actor,
        installed.installation.id,
        installed.installation.controlVersion,
        shipped.packageId,
        { approvedDigest: shipped.digest }
      );
      return recoverSystemStop(service, actor, bundle, current, options);
    }
    return recoverSystemStop(service, actor, bundle, installed.installation, options);
  }
  // A reinstall after an uninstall still meets the package's earlier revision
  // history. Name the observed head so a rebuilt bundle supersedes it instead of
  // colliding with the "head changed" guard, and scope the key to that head so a
  // repeat request stays idempotent.
  const head = (await service.listRevisions(actor, bundle.supply.packageKey))[0]?.digest ?? null;
  const revision = await service.importPackage(
    actor,
    bundle.supply,
    `host:${head ?? 'new'}:${bundle.supply.digest}`,
    head,
    undefined,
    { channel: 'builtin' }
  );
  const idempotencyKey = installed
    ? `${hostInstallKey}:reinstall:${options.reinstallKey}`
    : hostInstallKey;
  const installation = await service.install(actor, {
    packageId: revision.packageId,
    idempotencyKey,
    ...(!options.reinstallKey && !options.reviewBeforeEnable
      ? { hostSeedDigest: bundle.supply.digest }
      : {}),
    scopeKind,
    scopeId
  });
  if (installation.idempotencyKey !== idempotencyKey || installation.controlVersion !== 1)
    return installation;
  if (options.reviewBeforeEnable) return installation;
  const stopped = !installed && (await history.inheritedStop());
  if (stopped === 'review') return installation;
  await service.setCodeApproval(actor, revision.packageId, revision.digest, true);
  if (options.enabled === false || stopped || (!installed && (await history.keepDisabled())))
    return installation;
  try {
    return await service.enable(actor, installation.id, installation.controlVersion);
  } catch (error) {
    // Another first request, or the user's explicit lifecycle operation, won.
    // Observe its committed intent; do not retry enable over a newer control.
    if (error instanceof StandardPluginError && error.code === 'cas_conflict')
      return (await service.inspect(actor, installation.id)).installation;
    throw error;
  }
}
