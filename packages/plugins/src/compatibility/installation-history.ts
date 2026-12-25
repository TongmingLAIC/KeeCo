import { mobileDevicePersonal, mobileDevicePluginOrigins } from '@keeco/contracts/mobile-device';
import {
  canonicalPluginContract,
  storedBuiltinPackageName,
  releasePluginDeclaration,
  type PluginDeclaration
} from '@keeco/contracts';
import type {
  StandardActor,
  StandardPluginService,
  StandardRevision
} from '@keeco/plugin-platform/portable';
import { shippedDeclaration } from '../composition/host-bundle.js';
import { isHostBundleInstallation } from '@keeco/plugin-platform/composition/portable';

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

// Stops and grant restrictions recorded before a split survive the old implementation.
export function installationHistory(
  service: StandardPluginService,
  actor: StandardActor,
  packageKey: string,
  scopeKind: 'tenant' | 'user',
  previous?: StandardRevision
) {
  return {
    async keepDisabled() {
      return (
        packageKey === '@keeco/plugins/starmap' &&
        (!previous ||
          !releasePluginDeclaration(previous)?.capabilities.some(
            (operation) => operation.id === 'device-link.status'
          )) &&
        service.hasStoppedPredecessor(actor, scopeKind, [
          '@keeco/plugins/device-link',
          '@keeco/plugins/enterprise-link'
        ])
      );
    },
    async inheritedStop() {
      if (scopeKind !== 'user') return;
      if (
        !(await inheritedSearchStop(service, actor, packageKey)) &&
        !(await inheritedMobileStops(service, actor, [packageKey])).has(packageKey)
      )
        return;
      return scopedMobileDomains.some((domain) => packageKey === '@keeco/plugins/' + domain)
        ? 'review'
        : 'disabled';
    },
    expandsAccess(revision: StandardRevision) {
      const next =
        mobileReviewDomains.some((domain) => packageKey === '@keeco/plugins/' + domain) &&
        releasePluginDeclaration(revision);
      return (
        !!next &&
        expandsMobileAccess(previous && releasePluginDeclaration(previous), next, packageKey)
      );
    }
  };
}
