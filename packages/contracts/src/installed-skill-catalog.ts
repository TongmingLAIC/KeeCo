import type { AssetLocalization } from './asset-localization.js';
import type { CapabilityOrigin } from './capability-origin.js';
import type { AppStoreSessionSelection } from './plugin-resources.js';

export type CatalogSkillPin = Pick<
  AppStoreSessionSelection['skills'][number],
  'skillId' | 'revisionId'
> &
  Partial<
    Pick<
      AppStoreSessionSelection['skills'][number],
      'storeInstallationId' | 'storeInstallationRevisionId'
    >
  >;

export function isStandardSkillKey(key: string) {
  return /^standard\.[0-9a-f]{64}$/.test(key);
}

// Standalone SKILL.md imports use a generated package key for versioning.
export function isLocalSkillPackage(key: string) {
  return /^local-skill-[a-f0-9]{32}$/.test(key);
}

export function isStandaloneSkillRevision(revision: {
  packageKey: string;
  manifestIndex?: { root: string };
  components: readonly { kind: string }[];
}) {
  if (revision.manifestIndex) return revision.manifestIndex.root.startsWith('Skill/');
  return (
    isLocalSkillPackage(revision.packageKey) &&
    revision.components.length === 1 &&
    revision.components[0]?.kind === 'agent-skill'
  );
}

export type InstalledSkillSource =
  | {
      kind: 'standard';
      installationId: string;
      packageId: string;
      packageKey: string;
      standalone?: boolean;
      memberKey: string;
      slug: string;
      publisher: AssetLocalization;
      framework?: string;
    }
  | {
      kind: 'builtin';
      packageKey: string;
      memberKey: string;
      slug: string;
      publisher: AssetLocalization;
    }
  | {
      kind: 'published';
      installationId: string;
      itemId: string;
      publisher: string;
      enterprise: boolean;
    }
  | { kind: 'community'; sourceKey: string; remoteAssetId: string }
  | { kind: 'imported'; remoteAssetId: string };

export interface InstalledSkillEntry extends AssetLocalization {
  icon?: string;
  name: string;
  source: InstalledSkillSource;
  /** Host decision from the source record and the package's acquisition. Absent on older hosts. */
  origin?: CapabilityOrigin;
  skillId: string | null;
  state: string;
  invocation?: { model: boolean; user: boolean };
  invocationName?: string;
  /** Preferred usable version first. A composed installation keeps its complete pinned selection. */
  versions: { label: string; selections: CatalogSkillPin[]; acquisitionId?: string }[];
}
export interface InstalledSkillCatalog {
  data: InstalledSkillEntry[];
  unavailable: string[];
}

export function isUserInvocableSkill({ source, invocation }: InstalledSkillEntry) {
  if (invocation?.user === false || source.kind === 'builtin') return false;
  return (
    source.kind !== 'standard' || (source.standalone ?? isLocalSkillPackage(source.packageKey))
  );
}

/** Stable catalog reference shared by admission, slash commands and instruction reads. */
export function installedSkillId(entry: InstalledSkillEntry): string {
  const source = entry.source;
  if (source.kind === 'published') return source.installationId;
  if (source.kind === 'builtin') return entry.skillId ?? source.packageKey + '/' + source.memberKey;
  return (
    entry.skillId ??
    (source.kind === 'standard'
      ? source.installationId + '/' + source.memberKey
      : source.remoteAssetId)
  );
}

export function lookupInstalledSkill(
  catalog: InstalledSkillCatalog,
  name: string,
  caller: 'model' | 'user'
) {
  const reference = name.toLowerCase();
  const matches = catalog.data.filter((entry) =>
    [
      installedSkillId(entry),
      entry.skillId,
      entry.invocationName,
      entry.name,
      ...Object.values(entry.i18n?.translations ?? {}).map((t) => t.name),
      ...('slug' in entry.source ? [entry.source.slug, entry.source.memberKey] : [])
    ].some((key) => key?.toLowerCase() === reference)
  );
  const usable = matches.filter(
    (entry) =>
      entry.versions[0]?.selections.length &&
      (caller === 'user' ? isUserInvocableSkill(entry) : entry.invocation?.model !== false)
  );
  if (usable.length > 1) throw new Error('skill_selection_ambiguous');
  if (matches.length && !usable.length) throw new Error('skill_selection_unavailable');
  return usable[0];
}

// Stored publication pins retain this identity across provider replacements.
export const NATIVE_SKILL_PRODUCER = 'keeco.native-skill-builder';
