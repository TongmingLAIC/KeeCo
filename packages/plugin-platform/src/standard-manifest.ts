import { ASSET_I18N_NAMESPACE } from '@keeco/contracts';
import { manifestResourceKey } from '@keeco/imports/manifest';
import {
  agentPluginResourceNames,
  matchesManifestRelease,
  manifestUses
} from '@keeco/imports/local-preview';
import {
  StandardPluginError,
  type InstalledManifestBinding,
  type StandardState,
  type StandardRevision,
  type ManifestOrigin
} from './standard-types.js';
import type { PluginInstallationRecord } from './types.js';

function standardMembers(revision: StandardRevision) {
  const published = revision.originalManifest.extensions as
    Record<string, { namespaces?: Record<string, string> }> | undefined;
  const namespaces = published?.[ASSET_I18N_NAMESPACE]?.namespaces;
  const members: string[] = [];
  if (
    revision.format === 'agent-plugins' ||
    (!revision.format &&
      typeof revision.originalManifest.$schema === 'string' &&
      !revision.components.some((c) => c.kind === 'bundle-host'))
  ) {
    const root = agentPluginResourceNames([revision.packageKey]).get(revision.packageKey)!;
    members.push(manifestResourceKey('Plugin', root, namespaces?.root));
  }
  for (const [componentKind, resourceKind] of [
    ['agent-skill', 'Skill'],
    ['mcp-server', 'Mcp']
  ] as const) {
    const components = revision.components.filter((component) => component.kind === componentKind);
    const names = agentPluginResourceNames(components.map((component) => component.name));
    for (const component of components)
      members.push(
        manifestResourceKey(resourceKind, names.get(component.name)!, namespaces?.[component.id])
      );
  }
  return { namespace: namespaces?.root, members };
}

/** Select only visible, compatible installations inside the consumer's own scope or its tenant. */
export function pinManifestRelease(
  state: StandardState,
  revision: StandardRevision,
  consumer: PluginInstallationRecord,
  visible: ReadonlyMap<string, string>
): InstalledManifestBinding | undefined {
  const index = revision.manifestIndex;
  if (!index) return undefined;
  const providers: InstalledManifestBinding['providers'] = Object.create(null);
  const available = new Map<string, { namespace?: string | undefined; members: string[] }>();
  for (const [alias, requirement] of Object.entries(index.dependencies)) {
    const candidates = state.installations.flatMap((row) => {
      if (
        row.id === consumer.id ||
        row.observedState === 'tombstoned' ||
        row.desiredState === 'uninstalled' ||
        visible.get(row.id) !== row.packageId ||
        (row.scopeKind !== 'tenant' &&
          (row.scopeKind !== consumer.scopeKind || row.scopeId !== consumer.scopeId))
      )
        return [];
      const release = state.revisions.find((r) => r.packageId === row.packageId)!;
      const control = state.controls.find((c) => c.installationId === row.id);
      const origins = control?.manifestOrigins?.filter((o) => o.packageId === row.packageId) ?? [];
      const origin = origins.find((o) => o.origin.url === requirement.manifest)?.origin;
      if (
        !matchesManifestRelease(requirement, {
          packageKey: release.packageKey,
          version: release.originalVersion,
          revisionDigest: release.digest,
          ...(origin ? { manifest: origin.url } : {})
        })
      )
        return [];
      const exported =
        origin ??
        (release.manifestIndex
          ? {
              namespace: release.manifestIndex.members.find(
                (m) => m.key === release.manifestIndex!.root
              )?.namespace,
              members: release.manifestIndex.members.map((m) => m.key)
            }
          : standardMembers(release));
      return [{ row, release, exported }];
    });
    const exact = candidates.filter(({ row }) => row.scopeKind === consumer.scopeKind);
    const selected = exact.length ? exact : candidates;
    if (selected.length !== 1)
      throw new StandardPluginError(
        'conflict',
        index.root +
          '.spec.dependencies.' +
          alias +
          (selected.length
            ? ': ambiguous installed dependency'
            : ': no compatible installed dependency'),
        'manifest_dependency_unresolved'
      );
    const { row, release, exported } = selected[0]!;
    providers[alias] = {
      installationId: row.id,
      packageId: release.packageId,
      version: release.originalVersion,
      digest: release.digest
    };
    available.set(alias, exported);
  }
  const uses = index.members.flatMap((member) =>
    manifestUses(
      {
        metadata: member,
        spec: member.uses ? { uses: member.uses } : {}
      },
      (alias) => available.get(alias)?.namespace
    ).map((use) => {
      if (use.dependency && !available.get(use.dependency)?.members.includes(use.target))
        throw new StandardPluginError(
          'conflict',
          member.key + '.spec.uses.' + use.alias + ': missing ' + use.target,
          'manifest_dependency_unresolved'
        );
      return { member: member.key, ...use };
    })
  );
  return {
    packageId: revision.packageId,
    version: revision.originalVersion,
    digest: revision.digest,
    providers,
    uses
  };
}

/** Restore derived metadata from the same sealed bytes. External providers must be selected
 * by an authorized install, never retrospectively inferred for an existing receipt. */
export function restoreManifestIndex(
  state: StandardState,
  release: StandardRevision,
  verified: StandardRevision['manifestIndex']
) {
  if (!verified || release.manifestIndex) return release;
  release.manifestIndex = verified;
  if (!Object.keys(verified.dependencies).length) {
    for (const row of state.installations) {
      if (row.packageId === release.packageId && row.observedState !== 'tombstoned')
        ensureManifestBinding(state, release, row, new Map());
    }
  }
  return release;
}

export function ensureManifestBinding(
  state: StandardState,
  release: StandardRevision,
  row: PluginInstallationRecord,
  visible: ReadonlyMap<string, string>
) {
  if (!release.manifestIndex || row.observedState === 'tombstoned') return;
  const control = state.controls.find((c) => c.installationId === row.id)!;
  if (control.manifestBindings?.some((b) => b.packageId === release.packageId)) return;
  const binding = pinManifestRelease(state, release, row, visible);
  if (binding) (control.manifestBindings ??= []).push(binding);
}

/** Only the market acquisition path supplies origins verified against the retrieved release. */
export function recordManifestOrigin(
  state: StandardState,
  row: PluginInstallationRecord,
  origin?: ManifestOrigin
) {
  if (!origin) return;
  const control = state.controls.find((c) => c.installationId === row.id)!;
  const origins = (control.manifestOrigins ??= []);
  if (!origins.some((o) => o.packageId === row.packageId && o.origin.url === origin.url))
    origins.push({ packageId: row.packageId, origin });
}
