import {
  appStoreSessionSelectionSchema,
  isUserInvocableSkill,
  type AppStoreSessionSelection
} from '@keeco/contracts';
import { assetDisplayView } from '@keeco/shared/assetLocalization';
import type { InstalledSkillCatalog } from '@keeco/contracts';
import { readInstalledSkillCatalog } from '@keeco/shared/api/installedSkillCatalog';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { SessionSkillSelection } from '@keeco/shared/pluginUI/sessionComposerIntegration';
import { pluginResourcesApi } from '@keeco/shared/api/pluginResources';

export type InstalledSessionSkill = {
  id: string;
  icon?: string;
  name: string;
  description: string;
  storeInstallationId?: string;
  latestRevisionId: string;
  status: 'active';
  latestRevisionStatus: 'ready';
  latestRevisionRevoked: false;
  enterpriseProvided: boolean;
  /** Complete installation-bound composition; single-skill entries use their original fields. */
  selections?: SessionSkillSelection[];
  /** Every still-usable receipt, including versions older than the catalog head. */
  availableRevisionIds?: string[];
  /** False for a skill a person cannot name in a message on its own, such as one inside a plugin. */
  userInvocable: boolean;
};

/** The plugin resource host resolves the publication and installation; item IDs are not skill IDs. */
export async function resolveSessionSkillSelections(
  installationId: string
): Promise<AppStoreSessionSelection['skills']> {
  const result = appStoreSessionSelectionSchema.parse(
    await pluginResourcesApi.sessionSelection(installationId, { maxSkills: 8 })
  );
  if (result.skills.some((selection) => selection.storeInstallationId !== installationId))
    throw new Error(copy('技能安装已变化，请刷新后重试。'));
  return result.skills;
}

export function installedSkillSelections(skill: InstalledSessionSkill): SessionSkillSelection[] {
  return (
    skill.selections ?? [
      {
        skillId: skill.id,
        revisionId: skill.latestRevisionId,
        ...(skill.storeInstallationId ? { storeInstallationId: skill.storeInstallationId } : {})
      }
    ]
  );
}

export function sessionSkillCatalog(catalog: InstalledSkillCatalog, language?: string) {
  const skills: InstalledSessionSkill[] = [];
  for (const entry of catalog.data) {
    const preferred = entry.versions[0];
    const pin = preferred?.selections[0];
    if (!pin || !preferred) continue;
    const display = assetDisplayView(entry, language);
    skills.push({
      id: pin.skillId,
      ...(entry.icon ? { icon: entry.icon } : {}),
      name: display.name,
      description: display.description ?? '',
      latestRevisionId: pin.revisionId,
      status: 'active',
      latestRevisionStatus: 'ready',
      latestRevisionRevoked: false,
      enterpriseProvided: entry.source.kind === 'published' && entry.source.enterprise,
      userInvocable: isUserInvocableSkill(entry),
      ...(pin.storeInstallationId ? { storeInstallationId: pin.storeInstallationId } : {}),
      ...(preferred.selections.length > 1 ||
      preferred.selections.some((s) => s.storeInstallationRevisionId)
        ? { selections: preferred.selections }
        : {}),
      ...(entry.source.kind === 'community' || entry.source.kind === 'imported'
        ? { availableRevisionIds: entry.versions.map((v) => v.selections[0]!.revisionId) }
        : {})
    });
  }
  const [missing] = catalog.unavailable;
  return {
    skills,
    unavailable:
      catalog.unavailable.length > 1 || missing === 'imported' || missing === 'builtin'
        ? ('partial' as const)
        : (missing ?? null)
  };
}

export async function resolveSkillChoice(
  choice: InstalledSessionSkill
): Promise<SessionSkillSelection[]> {
  if (choice.userInvocable === false) throw Error(copy('该技能已不可用，请移除'));
  if (choice.storeInstallationId) return resolveSessionSkillSelections(choice.storeInstallationId);
  const current = sessionSkillCatalog(await readInstalledSkillCatalog()).skills.find(
    (row) =>
      row.userInvocable &&
      !row.storeInstallationId &&
      row.id === choice.id &&
      row.latestRevisionId === choice.latestRevisionId
  );
  if (!current) throw Error(copy('技能安装已变化，请刷新后重试。'));
  return installedSkillSelections(current);
}
