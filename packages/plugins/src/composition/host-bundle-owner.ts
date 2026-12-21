import { newEntityId } from '@keeco/ids';
import { mobileDevicePersonal, mobileDevicePluginOrigins } from '@keeco/contracts/mobile-device';
import {
  canonicalPluginContract,
  storedBuiltinPackageName,
  releasePluginDeclaration,
  type PluginDeclaration
} from '@keeco/contracts';
import type { Composition } from './mount.js';
import { shippedDeclaration, supportsHostPlatform, type HostBundle } from './host-bundle.js';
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

const previousDesktopSearch = new Map([
  ['@keeco/plugins/macos-search', '@keeco/plugins/macos-files'],
  ['@keeco/plugins/windows-search', '@keeco/plugins/windows-files']
]);

export function desktopSearchPredecessor(key: string) {
  return previousDesktopSearch.get(key);
}

// Both bundles continue to ship. Only the old combined release can carry a
// stop into the new search installation. A later files-only stop is independent.
async function inheritedSearchStop(
  service: StandardPluginService,
  actor: StandardActor,
  key: string
) {
  const predecessor = desktopSearchPredecessor(key);
  if (!predecessor) return false;
  const rows = (await service.listInstallations(actor, 'bundle-host', predecessor)).filter(
    ({ installation }) =>
      installation.scopeKind === 'user' &&
      installation.scopeId === actor.subjectId &&
      isHostBundleInstallation(installation.idempotencyKey, predecessor, 'user')
  );
  const previous =
    rows.find(({ installation }) => installation.observedState !== 'tombstoned') ?? rows[0];
  if (
    !previous ||
    (previous.installation.desiredState === 'enabled' &&
      !previous.installation.revokedAt &&
      previous.codeApproved)
  )
    return false;
  return !!releasePluginDeclaration(previous.revision)?.capabilities.some(
    (op) => op.id === 'local.paths.search'
  );
}

const mobilePredecessors = new Map([
  ['@keeco/plugins/ios-files', 'file.pick'],
  ['@keeco/plugins/android-files', 'file.pick'],
  ['@keeco/plugins/ios-share', 'file.share'],
  ['@keeco/plugins/android-share', 'file.share'],
  ['@keeco/plugins/ios-health', 'health.summary'],
  ['@keeco/plugins/android-health', 'health.summary'],
  ['@keeco/plugins/ios-print', 'print.pdf'],
  ['@keeco/plugins/android-print', 'print.pdf']
]);

const mobileReplacements = Object.keys(mobileDevicePluginOrigins) as Array<
  keyof typeof mobileDevicePluginOrigins
>;

function coversMobileInput(
  action: string,
  prior: Record<string, unknown> | undefined,
  next: Record<string, unknown> | undefined
) {
  if (canonicalPluginContract(prior) === canonicalPluginContract(next)) return true;
  const field =
    action === 'access.request'
      ? 'permission'
      : action === 'scope.read' || action === 'scope.write'
        ? 'domain'
        : undefined;
  if (!field) return false;
  // A platform may drop choices from these two selectors. Replacing just
  // their enum must reconstruct the full earlier input contract.
  const before = prior?.properties as Record<string, { enum?: unknown }> | undefined;
  const after = next?.properties as Record<string, { enum?: unknown }> | undefined;
  const allowed = before?.[field]?.enum;
  const choices = after?.[field]?.enum;
  return (
    Array.isArray(allowed) &&
    Array.isArray(choices) &&
    choices.every((value) => typeof value === 'string' && allowed.includes(value)) &&
    canonicalPluginContract(prior) ===
      canonicalPluginContract({
        ...next,
        properties: { ...after, [field]: { ...after?.[field], enum: allowed } }
      })
  );
}

type MobileDeclaration = Extract<PluginDeclaration, { specVersion: '1.1' }>;

const personalAccessControls = {
  'access.select': { ios: ['photos', 'contacts'], android: ['photos'] },
  'access.minimum': { ios: ['calendar', 'photos'], android: ['calendar', 'contacts', 'location'] },
  'access.expand': { ios: null, android: ['calendar', 'contacts', 'location'] }
} as const;

/** An existing personal request covers only a prompt within that person's original grant,
 * never a new resource, permission, data return or agent tool. */
function coversPersonalControls(
  prior: MobileDeclaration,
  next: MobileDeclaration,
  previousEntry: string,
  additions: MobileDeclaration['capabilities']
) {
  const platform = next.platforms?.[0];
  if (next.platforms?.length !== 1 || (platform !== 'ios' && platform !== 'android')) return false;
  const entry = 'keeco-system-' + platform + '-device-actions';
  if (previousEntry !== entry && previousEntry !== 'keeco-system-device-actions') return false;
  if (
    next.permissions?.length ||
    next.publicActions?.length ||
    next.connections?.length ||
    next.capabilities.some((item) => item.entry !== entry)
  )
    return false;
  const request = prior.capabilities.find((item) => item.id === 'access.request');
  if (!request || !next.capabilities.some((item) => item.id === 'access.request')) return false;
  for (const item of [request, ...additions]) {
    if (
      item.kind !== 'application' ||
      item.entry !== (item.id === 'access.request' ? previousEntry : entry) ||
      item.operation !== item.id ||
      item.version !== '1.0.0' ||
      item.availability !== 'host' ||
      item.connector ||
      item.service ||
      item.output ||
      item.effect !== 'external-unknown' ||
      !mobileDevicePersonal.some((action) => action === item.id) ||
      canonicalPluginContract(item.permissions) !==
        canonicalPluginContract([{ resourceType: 'device', action: item.id }])
    )
      return false;
  }
  return additions.every(({ id, input }) => {
    const choices = personalAccessControls[id as keyof typeof personalAccessControls][platform];
    if (!choices) return false;
    const grant = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { permission: { type: 'string', enum: choices } },
      required: ['permission'],
      additionalProperties: false
    };
    // The observed partial grant must match again on the phone. It is not a new permission.
    const expected =
      id === 'access.expand'
        ? {
            ...grant,
            properties: {
              ...grant.properties,
              from: { type: 'string', enum: ['read', 'write', 'approximate'] }
            },
            required: ['permission', 'from']
          }
        : grant;
    return (
      canonicalPluginContract(input) === canonicalPluginContract(expected) &&
      coversMobileInput('access.request', request.input, grant)
    );
  });
}

function coversMobileAccess(
  prior: PluginDeclaration | undefined,
  next: PluginDeclaration,
  previousEntry: string
) {
  if (prior?.specVersion !== '1.1' || next.specVersion !== '1.1') return false;
  if (!next.platforms?.every((os) => prior.platforms?.includes(os))) return false;
  const additions = next.capabilities.filter(
    ({ id }) =>
      Object.hasOwn(personalAccessControls, id) &&
      !prior.capabilities.some((item) => item.id === id)
  );
  if (additions.length && !coversPersonalControls(prior, next, previousEntry, additions))
    return false;
  return next.capabilities.every((operation) => {
    if (additions.includes(operation)) return true;
    const old = prior.capabilities.find((item) => item.id === operation.id);
    return (
      old?.entry === previousEntry &&
      old.kind === 'application' &&
      operation.kind === 'application' &&
      (!additions.length ||
        (old.version === operation.version &&
          old.availability === 'host' &&
          operation.availability === 'host')) &&
      old.operation === operation.operation &&
      old.effect === operation.effect &&
      canonicalPluginContract(old.permissions) === canonicalPluginContract(operation.permissions) &&
      (coversMobileInput(operation.id, old.input, operation.input) ||
        // The former phone settings schema is still used by Android. iOS only
        // reads a subset of those settings and can only write brightness.
        (previousEntry === 'keeco-system-phone-settings' &&
          operation.entry === 'keeco-system-ios-phone-settings' &&
          shippedDeclaration('android-phone-settings').capabilities.some(
            (shared) =>
              shared.id === operation.id &&
              canonicalPluginContract(shared.input) === canonicalPluginContract(old.input)
          )))
    );
  });
}

/** Discovery and first installation must agree without acquiring a plugin just to show its actions. */
export async function inheritedMobileStops(
  service: StandardPluginService,
  actor: StandardActor,
  uninstalled: readonly string[],
  known?: Awaited<ReturnType<StandardPluginService['installationContext']>>
) {
  const targets = uninstalled.filter((key) => mobilePredecessors.has(key));
  const stopped = new Set<string>();
  for (const domain of mobileReplacements) {
    const key = '@keeco/plugins/' + domain;
    if (!uninstalled.includes(key)) continue;
    const previous = mobileDevicePluginOrigins[domain];
    const packageKey = '@keeco/plugins/' + previous;
    const rows = (
      known ?? (await service.listInstallations(actor, 'bundle-host', packageKey))
    ).filter(
      ({ installation, revision }) =>
        installation.scopeKind === 'user' &&
        installation.scopeId === actor.subjectId &&
        storedBuiltinPackageName(revision.packageKey) === packageKey &&
        isHostBundleInstallation(installation.idempotencyKey, packageKey, 'user')
    );
    if (!rows.length) continue;
    // An uninstall is a stop until the user installs again. Only the live
    // installation's own declaration can carry an existing approval forward.
    const live = rows.filter(({ installation }) => installation.observedState !== 'tombstoned');
    const prior = live.length === 1 ? live[0] : undefined;
    if (
      !prior ||
      !prior.codeApproved ||
      prior.installation.revokedAt ||
      prior.installation.desiredState !== 'enabled' ||
      prior.control.phase !== 'idle' ||
      !['active', 'partially_active'].includes(prior.installation.observedState) ||
      !coversMobileAccess(
        releasePluginDeclaration(prior.revision),
        shippedDeclaration(domain),
        'keeco-system-' + previous
      )
    )
      stopped.add(key);
  }
  if (!targets.length) return stopped;
  const folders = targets.filter((key) => mobilePredecessors.get(key) === 'file.pick');
  if (
    folders.length &&
    (await service.hasStoppedPredecessor(actor, 'user', ['@keeco/plugins/folders']))
  )
    for (const key of folders) stopped.add(key);
  if (targets.every((key) => stopped.has(key))) return stopped;
  const previous = '@keeco/plugins/device-actions';
  const rows = (known ?? (await service.listInstallations(actor, 'bundle-host', previous))).filter(
    ({ installation, revision }) =>
      installation.scopeKind === 'user' &&
      installation.scopeId === actor.subjectId &&
      storedBuiltinPackageName(revision.packageKey) === previous &&
      isHostBundleInstallation(installation.idempotencyKey, previous, 'user')
  );
  const prior =
    rows.find(({ installation }) => installation.observedState !== 'tombstoned') ?? rows[0];
  if (!prior) return stopped;
  // The shared print action accepted a single PDF. Its approval cannot cover
  // an iOS batch even if another release had already moved printing out.
  const inherited =
    prior.installation.desiredState === 'enabled' && prior.codeApproved
      ? targets.filter((key) => key === '@keeco/plugins/ios-print')
      : targets;
  if (!inherited.length) return stopped;
  // Only a version bound to this installation can carry a stop across a plugin split.
  const include = (revision: typeof prior.revision) => {
    const capabilities = releasePluginDeclaration(revision)?.capabilities;
    for (const key of inherited)
      if (capabilities?.some((entry) => entry.id === mobilePredecessors.get(key))) stopped.add(key);
  };
  include(prior.revision);
  const history = prior.control.manifestBindings?.filter(
    (b) => b.packageId !== prior.revision.packageId
  );
  if (history?.length && inherited.some((key) => !stopped.has(key)))
    for (const revision of await service.listRevisions(actor, previous))
      if (history.some((binding) => binding.packageId === revision.packageId)) include(revision);
  return stopped;
}

const scopedMobileDomains = [...mobileReplacements, 'ios-print', 'android-usb'] as const;

// Discovery and activation must use the same release when a prior approval
// did not cover a new operation or a new shortcut destination.
export const mobileReviewDomains = [
  'android-launcher',
  'ios-files',
  'android-files',
  ...scopedMobileDomains
] as const;

function expandsMobileAccess(
  previous: PluginDeclaration | undefined,
  next: PluginDeclaration,
  packageKey: string
) {
  const replacement = scopedMobileDomains.find(
    (domain) => packageKey === '@keeco/plugins/' + domain
  );
  if (replacement) return !coversMobileAccess(previous, next, 'keeco-system-' + replacement);
  const destinations = (input?: Record<string, unknown>): readonly unknown[] => {
    const properties = input?.properties;
    if (!properties || typeof properties !== 'object' || !('destination' in properties)) return [];
    const field = properties.destination;
    return field && typeof field === 'object' && 'enum' in field && Array.isArray(field.enum)
      ? field.enum
      : [];
  };
  return next.capabilities.some((operation) => {
    const prior = previous?.capabilities.find((item) => item.id === operation.id);
    if (!prior) return true;
    const allowed = destinations(prior.input);
    return destinations(operation.input).some((value) => !allowed.includes(value));
  });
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
    /** Leave approval and activation to a later explicit review. */
    reviewBeforeEnable?: boolean;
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
  const retainMobileStop = async () =>
    scopeKind === 'user' &&
    (await inheritedMobileStops(service, actor, [bundle.supply.packageKey])).has(
      bundle.supply.packageKey
    );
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
        const reviewed =
          mobileReviewDomains.some(
            (domain) => bundle.supply.packageKey === '@keeco/plugins/' + domain
          ) && releasePluginDeclaration(shipped);
        if (
          (reviewed &&
            expandsMobileAccess(
              releasePluginDeclaration(installed.revision),
              reviewed,
              bundle.supply.packageKey
            )) ||
          (await retainConnectionStop())
        )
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
  if (options.reviewBeforeEnable) return installation;
  const stopped =
    !installed &&
    ((scopeKind === 'user' &&
      (await inheritedSearchStop(service, actor, bundle.supply.packageKey))) ||
      (await retainMobileStop()));
  if (
    stopped &&
    scopedMobileDomains.some((domain) => bundle.supply.packageKey === '@keeco/plugins/' + domain)
  )
    return installation;
  await service.setCodeApproval(actor, revision.packageId, revision.digest, true);
  if (options.enabled === false || stopped || (!installed && (await retainConnectionStop())))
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
