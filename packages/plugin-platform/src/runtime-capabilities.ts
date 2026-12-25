import {
  hasUnsupportedBundleDeclaration,
  isWithdrawnBuiltinPackage,
  releasePluginDeclaration,
  type PluginRuntimeCapabilities,
  type PluginCapabilityRequirement
} from '@keeco/contracts';
import satisfies from 'semver/functions/satisfies.js';
import type { PluginInstallationRecord } from './types.js';
import {
  StandardPluginError,
  type StandardControl,
  type StandardResourceOwner,
  type StandardRevision
} from './standard-types.js';

type Entry = {
  installation: PluginInstallationRecord;
  revision: StandardRevision;
  control: StandardControl;
  codeApproved: boolean;
};

export type RuntimeProvider = PluginRuntimeCapabilities['providers'][number];
export type RuntimeDependency = PluginRuntimeCapabilities['dependencies'][number];

export function hasRequiredCapabilities(revision: Pick<StandardRevision, 'components'>) {
  const value = revision.components.find((part) => part.kind === 'bundle-host')?.descriptor
    .declaration;
  if (!value || typeof value !== 'object' || !('requires' in value)) return false;
  const contract = releasePluginDeclaration({
    originalManifest: {},
    components: revision.components
  });
  return contract?.specVersion === '1.1' && !!contract.requires?.some((item) => !item.optional);
}

function canSupply(
  { installation: row, revision, control, codeApproved }: Entry,
  owner?: StandardResourceOwner
) {
  return (
    !!owner &&
    codeApproved &&
    !revision.localFilesDeleted &&
    row.desiredState === 'enabled' &&
    (row.observedState === 'active' || row.observedState === 'partially_active') &&
    control.phase === 'idle' &&
    control.acquisitions.some(
      (receipt) =>
        receipt.componentId === 'host' &&
        receipt.packageId === row.packageId &&
        receipt.controlVersion === row.controlVersion &&
        !receipt.failure &&
        !receipt.released &&
        !!receipt.resourceId &&
        (owner.capabilityReady?.(row.id, receipt.resourceId) ?? true)
    )
  );
}

function compatibleScope(consumer: PluginInstallationRecord, provider: PluginInstallationRecord) {
  return (
    consumer.tenantId === provider.tenantId &&
    (provider.scopeKind === 'tenant' ||
      (provider.scopeKind === consumer.scopeKind && provider.scopeId === consumer.scopeId))
  );
}

// Derive bindings from one snapshot. Installation receipts stay immutable when a provider changes.
export function runtimeGraph(entries: readonly Entry[], owner?: StandardResourceOwner) {
  const installed = new Map<string, PluginInstallationRecord>();
  const live = new Set<string>();
  const offers = new Map<string, RuntimeProvider[]>();
  const needs = new Map<string, PluginCapabilityRequirement[]>();
  for (const entry of entries) {
    const { installation: row, revision } = entry;
    if (
      row.desiredState === 'uninstalled' ||
      row.observedState === 'tombstoned' ||
      isWithdrawnBuiltinPackage(revision.packageKey, owner?.hostFamily) ||
      hasUnsupportedBundleDeclaration(revision)
    )
      continue;
    const contract = releasePluginDeclaration(revision);
    if (!contract) continue;
    installed.set(row.id, row);
    if (canSupply(entry, owner)) live.add(row.id);
    if (contract.specVersion === '1.1' && contract.requires?.length)
      needs.set(row.id, contract.requires);
    for (const { kind, id, version } of contract.capabilities) {
      const key = kind + ':' + id;
      const providers = offers.get(key) ?? [];
      providers.push({
        kind,
        id,
        version,
        installationId: row.id,
        controlVersion: row.controlVersion,
        digest: revision.digest,
        packageKey: revision.packageKey
      });
      offers.set(key, providers);
    }
  }

  const dependencies: RuntimeDependency[] = [];
  const pending = new Map<string, number>();
  const consumers = new Map<string, RuntimeDependency[]>();
  const blocked = new Set<string>();
  for (const [installationId, requirements] of needs) {
    const consumer = installed.get(installationId)!;
    for (const requires of requirements) {
      const edge: RuntimeDependency = { installationId, requires, provider: null };
      dependencies.push(edge);
      const scoped = (offers.get(requires.kind + ':' + requires.id) ?? []).filter(
        (offer) =>
          (!requires.packageKey || offer.packageKey === requires.packageKey) &&
          compatibleScope(consumer, installed.get(offer.installationId)!)
      );
      const matching = scoped.filter((offer) => satisfies(offer.version, requires.version));
      const active = matching.filter((offer) => live.has(offer.installationId));
      const candidates = active.length ? active : matching;
      const same = candidates.filter(
        (offer) => installed.get(offer.installationId)!.scopeKind === consumer.scopeKind
      );
      const selected = same.length ? same : candidates;
      if (!scoped.length) edge.issue = 'missing';
      else if (!matching.length) edge.issue = 'incompatible';
      else if (selected.length > 1) edge.issue = 'ambiguous';
      else if (!active.length) edge.issue = 'inactive';
      else edge.provider = selected[0]!;
      if (requires.optional) continue;
      if (edge.issue) blocked.add(installationId);
      if (selected.length !== 1) continue;
      const source = selected[0]!.installationId;
      pending.set(installationId, (pending.get(installationId) ?? 0) + 1);
      const dependent = consumers.get(source) ?? [];
      dependent.push(edge);
      consumers.set(source, dependent);
    }
  }
  // Walk providers first, including disabled nodes so a circular activation can be diagnosed.
  const ready = [...installed.keys()].filter((id) => !pending.has(id));
  for (const id of ready) {
    for (const edge of consumers.get(id) ?? []) {
      const target = edge.installationId;
      if (blocked.has(id)) blocked.add(target);
      const remaining = pending.get(target)! - 1;
      if (!remaining) ready.push(target);
      pending.set(target, remaining);
    }
  }
  function reaches(from: string, target: string) {
    const seen = new Set([from]);
    for (const id of seen) {
      if (id === target) return true;
      for (const edge of consumers.get(id) ?? [])
        if (pending.get(edge.installationId)) seen.add(edge.installationId);
    }
    return false;
  }
  for (const [id, count] of pending) {
    if (!count) continue;
    blocked.add(id);
    for (const edge of consumers.get(id) ?? []) {
      edge.provider = null;
      edge.issue = reaches(edge.installationId, id) ? 'cycle' : 'blocked';
    }
  }
  for (const edge of dependencies) {
    if (edge.provider && blocked.has(edge.provider.installationId)) {
      edge.provider = null;
      edge.issue = 'blocked';
    }
  }
  const providers = [...offers.values()]
    .flat()
    .filter(({ installationId }) => live.has(installationId) && !blocked.has(installationId));
  return { providers, dependencies, blocked, live };
}

export function assertRuntimeDependencies(graph: ReturnType<typeof runtimeGraph>, id: string) {
  const problem = graph.dependencies.find(
    (edge) => edge.installationId === id && !edge.requires.optional && edge.issue
  );
  if (problem) {
    const { kind, id: name, version } = problem.requires;
    throw new StandardPluginError(
      'conflict',
      'Required capability ' + kind + '/' + name + '@' + version + ': ' + problem.issue,
      'manifest_dependency_unresolved'
    );
  }
}
