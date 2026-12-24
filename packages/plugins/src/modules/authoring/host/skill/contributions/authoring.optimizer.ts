import { localizedAsset } from '@keeco/contracts';
import { canonicalSkillManifest, type SkillManifest } from '@keeco/skills';
import {
  OptimizationError,
  type OptimizationActor,
  optimizationDigest as digest
} from '@keeco/optimization-runtime';
import { createSkillOptimizerPlugin, skillOptimizerContribution } from '@keeco/skill-optimizer';
import type { OptimizerModule } from '../../../capabilities/authoring.domains.js';
import { optimizer } from './host.profile.js';

export default {
  order: 0,
  value: {
    name: optimizer.name,
    kind: 'skill',
    factory: 'skillOptimizerContribution',
    create: skillOptimizerContribution,
    plugin: createSkillOptimizerPlugin,
    target(host) {
      const { skills, publications, selectedModel } = host;
      const ownedSkill = async (actor: OptimizationActor, id: string) => {
        const skill = await skills.getSkill(actor.tenantId, { id });
        if (
          skill.createdBy !== actor.userId ||
          skill.status !== 'active' ||
          !skill.latestRevisionId ||
          skill.latestRevisionRevoked
        )
          throw new OptimizationError('optimization_target_unavailable');
        return skill;
      };

      return {
        supportsBenchmark: true,
        acceptsSuite: (skillId, targetId) => skillId === targetId,
        async capture(actor, id) {
          const skill = await ownedSkill(actor, id);
          const revision = await skills.getRevision(actor.tenantId, skill.latestRevisionId!);
          const manifest = canonicalSkillManifest(revision.manifest as SkillManifest).manifest;
          // The initial executor evaluates inline instruction Skills. Asset/script
          // closures require their own isolated executor and are not flattened.
          if (
            !manifest.instructionTemplate ||
            manifest.assets?.length ||
            manifest.pluginKeys?.length
          )
            throw new OptimizationError('optimization_isolated_executor_required');
          const document = await skills.readInstruction(actor.tenantId, revision.id);
          return {
            entityId: id,
            revisionId: revision.id,
            digest: document.manifestDigest,
            name: localizedAsset(skill, 'zh-CN').name,
            instruction: document.text,
            snapshot: {
              manifest,
              ...(manifest.authoringExecution && host.execution?.pin
                ? { execution: await host.execution.pin(actor, manifest.authoringExecution) }
                : {}),
              model: await selectedModel(actor)
            }
          };
        },
        async validate(actor, base) {
          const skill = await ownedSkill(actor, base.entityId);
          if (
            skill.latestRevisionId !== base.revisionId ||
            (await skills.readInstruction(actor.tenantId, base.revisionId)).manifestDigest !==
              base.digest
          )
            throw new OptimizationError('optimization_baseline_changed');
        },
        async execute(input) {
          return input.call([input.instruction], input.prompt);
        },
        async adopt(actor, base, candidate, operationId) {
          const manifest = {
            ...(base.snapshot['manifest'] as SkillManifest),
            instructionTemplate: candidate.instruction
          };
          const { revision } = await skills.publishRevision({
            tenantId: actor.tenantId,
            skillId: base.entityId,
            manifest,
            actor: actor.userId,
            sourceDigest: digest({ operationId, candidate: candidate.digest }),
            expectedLatestRevisionId: base.revisionId
          });
          const pub = await publications.capture(actor.tenantId, revision.id);
          return { entityId: base.entityId, revisionId: revision.id, digest: pub.revisionDigest };
        },
        async recover(actor, base, candidate, operationId) {
          await ownedSkill(actor, base.entityId);
          const revision = (await skills.listRevisions(actor.tenantId, base.entityId)).find(
            (r) =>
              r.sourceDigest === digest({ operationId, candidate: candidate.digest }) &&
              r.createdBy === actor.userId &&
              !r.revoked
          );
          if (!revision) return undefined;
          if (
            (await skills.readInstruction(actor.tenantId, revision.id)).text !==
            candidate.instruction
          )
            throw new OptimizationError('optimization_candidate_changed');
          const pub = await publications.capture(actor.tenantId, revision.id);
          return { entityId: base.entityId, revisionId: revision.id, digest: pub.revisionDigest };
        }
      };
    }
  } satisfies OptimizerModule
};
