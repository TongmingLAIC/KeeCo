import {
  appStoreSessionSelectionSchema,
  isLocalSkillPackage,
  type AppStoreSessionSelection
} from '@keeco/contracts';
import { assetDisplayView } from '../../shared/assetLocalization';
import type { InstalledSkillCatalog } from '@keeco/contracts';
import { readInstalledSkillCatalog } from '../../shared/api/installedSkillCatalog';
import { interfaceCopy as copy } from '../../shared/interfaceCopy';
import type { SessionSkillSelection } from './sessionDraft';
import { pluginResourcesApi } from '../../shared/api/pluginResources';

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
      // Only verified user-only members of a shipped package may also stand alone.
      userInvocable:
        entry.invocation?.user !== false &&
        (entry.source.kind !== 'standard' ||
          isLocalSkillPackage(entry.source.packageKey) ||
          (entry.origin === 'builtin' &&
            entry.invocation?.user === true &&
            entry.invocation.model === false)),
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
  if (choice.storeInstallationId) return resolveSessionSkillSelections(choice.storeInstallationId);
  const current = sessionSkillCatalog(await readInstalledSkillCatalog()).skills.find(
    (row) =>
      !row.storeInstallationId &&
      row.id === choice.id &&
      row.latestRevisionId === choice.latestRevisionId
  );
  if (!current) throw Error(copy('技能安装已变化，请刷新后重试。'));
  return installedSkillSelections(current);
}

/** The same Agent definition can be installed several times, including at different release pins. */
export async function loadInstalledSessionAgents(signal: AbortSignal) {
  const installations = (await pluginResourcesApi.installations(signal, 'agent')).filter(
    (row) => row.desiredState === 'enabled' && row.realizationState === 'ready' && row.admissionOpen
  );
  const agents = await Promise.all(
    installations.map(async (row) => {
      const capacity = { allowAgent: true };
      const state = await pluginResourcesApi.installation(row.id, signal, capacity);
      if (!state.actions?.useInSessionAvailable) return null;
      const selection = await pluginResourcesApi.sessionSelection(row.id, capacity);
      if (!selection.agentId || selection.agentInstallationId !== row.id)
        throw Error(copy('智能体安装已变化，请刷新后重试。'));
      const detail = state.resource ?? (await pluginResourcesApi.detail(row.itemId, signal));
      if (detail.item.id !== row.itemId || detail.item.kind !== 'agent')
        throw Error(copy('智能体安装已变化，请刷新后重试。'));
      return {
        id: selection.agentId,
        installationId: row.id,
        ...(selection.agentInstallationRevisionId
          ? { installationRevisionId: selection.agentInstallationRevisionId }
          : {}),
        name: detail.item.name,
        description: detail.item.summary,
        badge: detail.version.label,
        enterpriseProvided: row.owner.kind === 'enterprise'
      };
    })
  );
  signal.throwIfAborted();
  return agents.filter((agent) => agent !== null);
}
