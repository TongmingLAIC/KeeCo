import {
  assetLocalization,
  documentAssetLocalization,
  type InstalledSkillEntry
} from '@keeco/contracts';
import type {
  SkillCatalogSession,
  SkillGuide
} from '@keeco/plugins/composition/bindings/skill.provider';
import { SkillError, upsertInstructionSkill, type SkillService } from '@keeco/skills';
import { standardPluginCatalogEntry } from './standard-plugin-catalog-entry.js';

export interface SkillGuideHost {
  session(): SkillCatalogSession | null | undefined;
  source: 'http-session' | 'trusted-local';
}

export async function installedSkillGuide(
  provider: SkillGuide,
  host: SkillGuideHost,
  actor: { tenantId: string; userId: string },
  service: SkillService
): Promise<InstalledSkillEntry | null> {
  const session = host.session();
  if (
    !session ||
    !(await provider.available(
      session,
      { tenantId: actor.tenantId, subjectKind: 'user', subjectId: actor.userId },
      host.source
    ))
  )
    return null;
  const supply = provider.supply;
  const pkg = standardPluginCatalogEntry(supply, [], supply);
  const guide = pkg.contents?.skills.find((skill) => skill.linkComponent === provider.memberKey);
  if (!guide?.instruction) throw new Error('Missing shipped skill guide: ' + provider.memberKey);

  const text = assetLocalization({
    name: { zh: guide.name['zh-CN'], en: guide.name.en },
    description: { zh: guide.summary['zh-CN'], en: guide.summary.en }
  });
  const skill = await upsertInstructionSkill(service, {
    ...text,
    tenantId: actor.tenantId,
    actor: provider.actor,
    key: provider.key,
    instruction: guide.instruction
  }).catch((error: unknown) => {
    if (error instanceof SkillError && error.code === 'skill_key_conflict') return null;
    throw error;
  });
  if (
    !skill?.latestRevisionId ||
    skill.latestRevisionStatus !== 'ready' ||
    skill.latestRevisionRevoked
  )
    return null;

  return {
    ...text,
    ...(pkg.icon ? { icon: pkg.icon } : {}),
    origin: 'builtin',
    state: 'active',
    skillId: skill.id,
    invocation: { model: true, user: false },
    invocationName: supply.packageKey,
    source: {
      kind: 'builtin',
      packageKey: supply.packageKey,
      memberKey: guide.linkComponent,
      slug: supply.packageKey,
      publisher: documentAssetLocalization(supply.originalManifest)
    },
    versions: [
      {
        label: supply.originalVersion ?? String(skill.latestRevisionNumber),
        selections: [{ skillId: skill.id, revisionId: skill.latestRevisionId }]
      }
    ]
  };
}
