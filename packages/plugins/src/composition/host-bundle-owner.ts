import { newEntityId } from '@keeco/ids';
import { storedBuiltinPackageName, releasePluginDeclaration } from '@keeco/contracts';
import type { Composition } from './mount.js';
import { supportsHostPlatform, type HostBundle } from './host-bundle.js';
import {
  StandardPluginError,
  type StandardActor,
  type StandardPluginService,
  type StandardResourceContext,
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

/** Resource owner for trusted factories already registered with the root Loader.
 * It owns no second configuration store, driver registry or business service. */
export class HostBundleOwner implements StandardResourceOwner {
  private readonly resources = new Map<
    string,
    {
      id: string;
      context: StandardResourceContext;
      bundle: HostBundle;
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
      /** Account installations own admission to a host-managed multi-tenant service. */
      ownership?: 'exclusive' | 'shared';
      service(): StandardPluginService;
    }
  ) {}

  accepts(context: StandardResourceContext): boolean {
    if (!this.ownsDigest(context.revisionDigest)) return false;
    const declaration = releasePluginDeclaration({
      originalManifest: {},
      components: [context.component]
    });
    // Portable public tools get an isolated installation generation on both release paths.
    return !(
      declaration?.specVersion === '1.1' && declaration.capabilities.some((c) => c.kind === 'tool')
    );
  }
  ownsDigest(digest: string): boolean {
    return this.options.bundles.some((bundle) => bundle.supply.digest === digest);
  }

  available(digest: string): boolean {
    const bundle = this.options.bundles.find((row) => row.supply.digest === digest);
    if (!bundle || !supportsHostPlatform(bundle, this.options.platform)) return false;
    const entries = this.options.composition.snapshot();
    return bundle.entries.every((entry) =>
      entries.some(
        (row) =>
          row.id === entry.id && row.name === entry.name && row.registered !== false && row.active
      )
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
    const service = this.options.service();
    const state = await service.inspect(context.actor, context.installationId);
    if (
      state.installation.desiredState !== 'enabled' ||
      state.revision.digest !== context.revisionDigest ||
      state.installation.controlVersion !== context.controlVersion ||
      !['activating', 'active', 'partially_active'].includes(state.installation.observedState) ||
      !state.control.acquisitions.some(
        (row) => row.key === context.acquisitionKey && !row.released
      ) ||
      !(await service.codeApproved(context))
    )
      throw new Error('Host Bundle activation changed');
    return state;
  }

  async acquire(context: StandardResourceContext) {
    const bundle = this.options.bundles.find(
      (bundle) => bundle.supply.digest === context.revisionDigest
    );
    if (!bundle || context.component.kind !== 'bundle-host' || context.component.id !== 'host')
      throw new StandardPluginError('invalid_package', 'Unknown host Bundle');
    if (!supportsHostPlatform(bundle, this.options.platform))
      throw new StandardPluginError('owner_unavailable', 'Bundle is unavailable on this host');
    if (!this.accepts(context))
      throw new StandardPluginError(
        'owner_unavailable',
        'Portable Bundle tools require an installation runtime'
      );
    const persisted = await this.current(context);
    const existing = this.resources.get(context.acquisitionKey);
    if (existing) {
      if (!this.ready(context.installationId, existing.id))
        throw new Error('Host Bundle has lost its services');
      return { resourceId: existing.id, acquisitionKey: context.acquisitionKey };
    }
    const snapshot = this.options.composition.snapshot();
    for (const entry of bundle.entries) {
      if (
        !snapshot.some(
          (row) => row.id === entry.id && row.name === entry.name && row.registered !== false
        ) ||
        (this.options.ownership === 'shared'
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
    const resource = { id, context, bundle, lifetime, listeners };
    this.resources.set(context.acquisitionKey, resource);
    if (this.options.ownership !== 'shared')
      for (const entry of bundle.entries) this.claims.set(entry.id, context.acquisitionKey);
    try {
      if (this.options.ownership !== 'shared')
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

  ready(installationId: string, resourceId: string): boolean {
    const resource = [...this.resources.values()].find(
      (row) => row.context.installationId === installationId && row.id === resourceId
    );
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

  async release(context: StandardResourceContext): Promise<void> {
    this.fenced.add(context.acquisitionKey);
    const resource = this.resources.get(context.acquisitionKey);
    if (!resource) return;
    for (const listener of resource.listeners) listener();
    resource.listeners.clear();
    for (const entry of this.options.ownership === 'shared'
      ? []
      : [...resource.bundle.entries].reverse()) {
      if (this.claims.get(entry.id) !== context.acquisitionKey)
        throw new Error('Host Bundle resource ownership changed');
      await this.options.composition.setEnabled(entry.id, false);
    }
    if (this.options.ownership !== 'shared')
      for (const entry of resource.bundle.entries) this.claims.delete(entry.id);
    this.resources.delete(context.acquisitionKey);
  }
}

export function selectBundleOwner(
  host: HostBundleOwner,
  external: StandardResourceOwner
): StandardResourceOwner {
  const owner = (context: StandardResourceContext): StandardResourceOwner =>
    host.accepts(context) ? host : external;
  return {
    acquire: (context) => owner(context).acquire(context),
    prepareRelease: async (context) => {
      await owner(context).prepareRelease?.(context);
    },
    release: (context) => owner(context).release(context)
  };
}

export function hostBundleInstallKey(packageKey: string, scopeKind: 'tenant' | 'user') {
  return `host:${packageKey}${scopeKind === 'tenant' ? ':tenant' : ''}`;
}

export function isHostBundleInstallation(
  key: string,
  packageKey: string,
  scope: 'tenant' | 'user'
) {
  if (key === hostBundleInstallKey(packageKey, scope)) return true;
  const stored = /^host:([^:]+)(:tenant)?(?::reinstall:[^:]+)?$/.exec(key);
  return (
    !!stored &&
    Boolean(stored[2]) === (scope === 'tenant') &&
    storedBuiltinPackageName(stored[1]!) === packageKey
  );
}

/** A replaced factory cannot restore a prior receipt. The provisioning pass carries its intent forward. */
export function hostBundleRestoreFilter(bundles: readonly HostBundle[]) {
  const shipped = new Map(bundles.map(({ supply }) => [supply.packageKey, supply.digest]));
  return (
    row: { scopeKind: string; idempotencyKey: string },
    revision: { packageKey: string; digest: string }
  ) => {
    const digest = shipped.get(storedBuiltinPackageName(revision.packageKey));
    return (
      !digest ||
      digest === revision.digest ||
      (row.scopeKind !== 'user' && row.scopeKind !== 'tenant') ||
      !isHostBundleInstallation(row.idempotencyKey, revision.packageKey, row.scopeKind)
    );
  };
}

type Installation = Awaited<ReturnType<StandardPluginService['enable']>>;

/** The system's cleanup of an interrupted activation is not an actor's stop. Provisioning
 * restores such an installation while it carries the Bundle's own bytes, and keeps the durable
 * stop otherwise. Another imported package keeps its manual lifecycle. */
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
  // Only the host's own bytes return by themselves.
  if (revision.digest !== bundle.supply.digest) return current;
  try {
    return (await service.restoreSystemStop(actor, current.id, revision.digest)) ?? current;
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
    syncShippedRevision?: boolean;
    /** Whether the Bundle can be acquired now. Defaults to the first-time selection. */
    recoverSystemCleanup?: boolean;
    reinstallKey?: string;
  } = {}
) {
  const scopeKind = options.scopeKind ?? 'user';
  const scopeId = scopeKind === 'user' ? actor.subjectId : null;
  const hostInstallKey = hostBundleInstallKey(bundle.supply.packageKey, scopeKind);
  const installations = (
    await service.listInstallations(actor, 'bundle-host', bundle.supply.packageKey)
  ).filter(
    (row) => row.installation.scopeKind === scopeKind && row.installation.scopeId === scopeId
  );
  const installed =
    installations.find((row) => row.installation.observedState !== 'tombstoned') ??
    installations[0];
  const retainConnectionStop = async () =>
    bundle.supply.packageKey === '@keeco/plugins/starmap' &&
    (!installed ||
      !releasePluginDeclaration(installed.revision)?.capabilities.some(
        (operation) => operation.id === 'device-link.status'
      )) &&
    service.hasStoppedPredecessor(actor, scopeKind, [
      '@keeco/plugins/device-link',
      '@keeco/plugins/enterprise-link'
    ]);
  if (
    installed &&
    (installed.installation.observedState !== 'tombstoned' || !options.reinstallKey)
  ) {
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
    if (
      options.syncShippedRevision !== false &&
      installed.installation.observedState !== 'tombstoned' &&
      installed.revision.digest !== bundle.supply.digest
    ) {
      // Keep imported installations under manual lifecycle control even when a package name matches.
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
      if (
        isHostBundleInstallation(
          installed.installation.idempotencyKey,
          bundle.supply.packageKey,
          scopeKind
        ) &&
        installed.control.phase === 'idle'
      ) {
        if (await retainConnectionStop())
          return service.upgrade(
            actor,
            installed.installation.id,
            installed.installation.controlVersion,
            shipped.packageId
          );
        const current = await service.synchronizeHostRevision(
          actor,
          installed.installation.id,
          installed.installation.controlVersion,
          shipped
        );
        return recoverSystemStop(service, actor, bundle, current, options);
      }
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
    scopeKind,
    scopeId
  });
  if (installation.idempotencyKey !== idempotencyKey || installation.controlVersion !== 1)
    return installation;
  await service.setCodeApproval(actor, revision.packageId, revision.digest, true);
  if (options.enabled === false || (!installed && (await retainConnectionStop())))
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
