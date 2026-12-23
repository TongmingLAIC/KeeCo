import type { ConversionSkills } from './catalog-ports.js';
import { localizedAsset } from '@keeco/contracts';
import { createHash } from 'node:crypto';
import type { NativeProductBuilder } from '../ports.js';
import { conversionProductName, conversionSkillKey } from '../identity.js';
import { ConversionError, type ConversionJob, type ProductRef } from '../types.js';

/**
 * Real `native` port over the skill catalog: the first-class
 * skill-draft build path. It composes the real catalog calls — create the
 * skill under the deterministic `cvt-<alnum(jobId)>` key (conflict = replay
 * of the same deterministic create), then save the private draft with the
 * provenance pins (`sourceRef` `experience:<…>`/`conversion:<jobId>`,
 * `sourceDigest` the sealed evidence digest or the prompt digest).
 *
 * The draft CONTENT is produced by an explicitly injected generator (the
 * composition root wires the actual drafting capability, e.g. a governed
 * model call). No generator wired → honest refusal, never an echo of the
 * prompt masquerading as a generated draft.
 *
 * Documented deviation: this repo's skill draft save is upsert-only (no
 * legacy expectedRevision CAS); determinism comes from the stable key and
 * the content digest instead.
 */

/** Generates the draft Markdown for one job. */
export type SkillDraftGenerator = (job: ConversionJob) => Promise<string> | string;

function skillErrorCode(error: unknown): string {
  return typeof error === 'object' && error !== null
    ? String((error as { code?: unknown }).code ?? '')
    : '';
}

const unavailable = (message: string): ConversionError =>
  new ConversionError('unavailable', 'conversion_product_unavailable', message);

export interface SkillNativeBuilderOptions {
  generate: SkillDraftGenerator | null;
}

export function createSkillNativeBuilder(
  skills: Pick<ConversionSkills, 'getSkill' | 'createSkill' | 'putDraft'>,
  options: SkillNativeBuilderOptions
): NativeProductBuilder {
  return {
    supports: (kind) => kind === 'skill',

    async build(tenantId, userId, job): Promise<ProductRef> {
      if (options.generate === null) {
        throw unavailable('原生技能草稿生成能力尚未接线。');
      }
      const key = conversionSkillKey(job.id);
      let skill: Awaited<ReturnType<ConversionSkills['getSkill']>>;
      try {
        skill = await skills.createSkill({
          tenantId,
          key,
          name: conversionProductName(job.prompt),
          actor: userId
        });
      } catch (error) {
        if (skillErrorCode(error) === 'skill_key_conflict') {
          // Deterministic-key replay (recovery / duplicate build).
          skill = await skills.getSkill(tenantId, { key });
        } else if (skillErrorCode(error) === 'invalid_skill') {
          throw new ConversionError(
            'invalid',
            'conversion_product_unavailable',
            '生成结果未形成可核对的草稿。'
          );
        } else {
          throw unavailable('产物回填失败。');
        }
      }
      const content = await options.generate(job);
      if (typeof content !== 'string' || content.trim() === '') {
        throw unavailable('生成结果未形成可核对的草稿。');
      }
      const sourceRef = job.experience !== null ? job.experience.id : `conversion:${job.id}`;
      const sourceDigest =
        job.experience !== null
          ? job.experience.digest
          : `sha256:${createHash('sha256').update(job.prompt, 'utf8').digest('hex')}`;
      let draft: Awaited<ReturnType<ConversionSkills['putDraft']>>;
      try {
        draft = await skills.putDraft({
          tenantId,
          skillId: skill.id,
          ownerUserId: userId,
          sourceRef,
          sourceDigest,
          content
        });
      } catch {
        throw unavailable('产物回填失败。');
      }
      return {
        kind: 'skill',
        id: skill.id,
        name: localizedAsset(skill, 'zh-CN').name,
        revision: 'draft:1',
        definitionDigest: draft.contentDigest
      };
    }
  };
}
