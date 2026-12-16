import { localizedAssetField } from '@keeco/contracts';
import type { StandardRevision } from '@keeco/plugin-platform';
import { OFFICE_SKILL_ACTOR, officeSkillDefinitions } from '@keeco/plugins/documents';
import { MEETING_SKILL_ACTOR, meetingSkillDefinitions } from '@keeco/plugins/meeting';
import {
  exportCommunitySkill,
  SkillError,
  validateNativeSkill,
  type SkillArtifactAccess,
  type SkillManifest,
  type SkillService
} from '@keeco/plugins/skills';
import { IntegrationFailure } from '@keeco/plugins/skills/host/snapshots';
import { stringify } from 'yaml';
import type { LocalActor } from './app-core.js';
import { readHostBundle } from './builtin-bundles.js';

export async function authoredSkillSource(
  service: SkillService | undefined,
  owner: LocalActor,
  skillId: string,
  revisionId: string
) {
  if (!service) throw new IntegrationFailure('技能服务暂不可用。', 503);
  const load = async () => {
    try {
      const skill = await service.getSkill(owner.tenantId, { id: skillId });
      if (
        skill.createdBy !== owner.userId ||
        skill.status !== 'active' ||
        !(
          skill.key.startsWith('creator.') ||
          (skill.creation?.creator.kind === 'local-owner' &&
            skill.creation.creator.id === owner.ownerId)
        ) ||
        skill.latestRevisionId !== revisionId
      )
        throw new IntegrationFailure('技能版本不可用。', 404);
      const revision = await service.getRevision(owner.tenantId, revisionId);
      if (
        revision.skillId !== skillId ||
        revision.revoked ||
        revision.status !== 'ready' ||
        !revision.manifest
      )
        throw new IntegrationFailure('技能版本不可用。', 404);
      return revision;
    } catch (error) {
      if (
        error instanceof SkillError &&
        ['skill_not_found', 'revision_not_found'].includes(error.code)
      )
        throw new IntegrationFailure('技能版本不可用。', 404);
      throw error;
    }
  };
  const revision = await load();
  let manifest;
  try {
    manifest = validateNativeSkill(revision.manifest as SkillManifest).manifest;
  } catch (error) {
    if (error instanceof SkillError) return { portable: false as const };
    throw error;
  }
  // Use the stable skill ID for the directory and the immutable revision for all file bytes.
  const name = 'keeco-' + skillId;
  const description =
    localizedAssetField(manifest, 'description') || localizedAssetField(manifest, 'name');
  return {
    portable: true as const,
    name,
    files: async () => {
      await load();
      const document = await service.readInstruction(owner.tenantId, revisionId);
      const text = '---\n' + stringify({ name, description }) + '---\n' + document.text;
      return [{ path: 'SKILL.md', base64: Buffer.from(text).toString('base64') }];
    }
  };
}

/** Office and meeting publish their instruction files through the native skill store. */
export async function builtinSkillSource(
  services: {
    skills: SkillService;
    artifacts: SkillArtifactAccess;
    ensure?(bundle: 'documents' | 'meeting'): Promise<void>;
  },
  owner: LocalActor,
  release: StandardRevision,
  key: string
) {
  const bundle = release.packageKey === '@keeco/plugins/documents' ? 'documents' : 'meeting';
  const expected = await readHostBundle(bundle);
  const office = bundle === 'documents';
  const definition = (office ? officeSkillDefinitions : meetingSkillDefinitions).find(
    (skill) => skill.key === key
  );
  if (
    !definition?.slug ||
    release.packageKey !== expected.supply.packageKey ||
    release.digest !== expected.supply.digest
  )
    throw new IntegrationFailure('技能版本不可用。', 404);
  await services.ensure?.(bundle);
  const skill = await services.skills.getSkill(owner.tenantId, { key }).catch((error) => {
    if (error instanceof SkillError && error.code === 'skill_not_found') return null;
    throw error;
  });
  if (
    !skill ||
    skill.createdBy !== (office ? OFFICE_SKILL_ACTOR : MEETING_SKILL_ACTOR) ||
    skill.status !== 'active' ||
    !skill.latestRevisionId ||
    skill.latestRevisionStatus !== 'ready' ||
    skill.latestRevisionRevoked
  ) {
    if (!services.ensure) return { name: definition.slug, revisionId: null, files: null };
    throw new IntegrationFailure('技能版本不可用。', 404);
  }
  const revisionId = skill.latestRevisionId;
  const slug = definition.slug;
  return {
    name: slug,
    revisionId,
    files: async () => {
      const exported = await exportCommunitySkill({
        skills: services.skills,
        artifacts: services.artifacts,
        tenantId: owner.tenantId,
        skillId: skill.id,
        revisionId,
        slug,
        version: definition.version
      });
      return exported.files.map((file) => ({ path: file.path, base64: file.contentBase64 }));
    }
  };
}
