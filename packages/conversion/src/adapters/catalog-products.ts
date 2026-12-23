import type { ConversionDrafts, ConversionSkills } from './catalog-ports.js';
import { localizedAsset } from '@keeco/contracts';
import type { ConversionProductWriter } from '../ports.js';
import { conversionCreateIdempotencyKey, conversionSkillKey } from '../identity.js';
import { ConversionError, type ProductRef } from '../types.js';

/**
 * Real `products` port: draft-product lookup against the real
 * target-domain catalogs, keyed by the deterministic conversion identities
 * the construction brief pins (`conversion:<jobId>` idempotency key for
 * agent/workflow, `cvt-<alnum(jobId)>` key for skill). Only DRAFTS bind: the
 * reference carries a `draft:` revision and the catalog's own definition
 * digest (`sha256:<64 hex>` = 71 chars).
 *
 * Honest gaps (documented in P21e.md §8):
 * - plugin: `@keeco/plugin-platform` has NO draft entity and no
 *   key-based draft lookup — lookup refuses with
 *   conversion_product_unavailable instead of fabricating a binding.
 * - skill drafts carry no revision number (upsert
 *   only), so the revision is synthesized as `draft:1` — the single private
 *   draft the deterministic key admits.
 */

function skillErrorCode(error: unknown): string {
  return typeof error === 'object' && error !== null
    ? String((error as { code?: unknown }).code ?? '')
    : '';
}

const productUnavailable = (message: string): ConversionError =>
  new ConversionError('unavailable', 'conversion_product_unavailable', message);

export interface CatalogProductWriterDeps {
  /** Agent-platform store (agent + workflow draft authorities). */
  agentPlatform: ConversionDrafts;
  /** Skill catalog; null refuses skill lookups honestly. */
  skills: Pick<ConversionSkills, 'getSkill' | 'getDraft'> | null;
}

export function createCatalogProductWriter(
  deps: CatalogProductWriterDeps
): ConversionProductWriter {
  return {
    async lookupBound(tenantId, userId, job): Promise<ProductRef | null> {
      switch (job.targetKind) {
        case 'agent': {
          const agent = await deps.agentPlatform.findAgentByIdempotencyKey(
            tenantId,
            conversionCreateIdempotencyKey(job.id)
          );
          if (agent === null) return null;
          const draft = await deps.agentPlatform.getDraft(tenantId, agent.id);
          if (draft === null) return null;
          return {
            kind: 'agent',
            id: agent.id,
            name: localizedAsset(agent, 'zh-CN').name,
            revision: `draft:${draft.version}`,
            definitionDigest: draft.digest
          };
        }
        case 'workflow': {
          const workflow = await deps.agentPlatform.findWorkflowByIdempotencyKey(
            tenantId,
            conversionCreateIdempotencyKey(job.id)
          );
          if (workflow === null) return null;
          const draft = await deps.agentPlatform.getWorkflowDraft(tenantId, workflow.id);
          if (draft === null) return null;
          return {
            kind: 'workflow',
            id: workflow.id,
            name: localizedAsset(workflow, 'zh-CN').name,
            revision: `draft:${draft.version}`,
            definitionDigest: draft.digest
          };
        }
        case 'skill': {
          if (job.tenantId !== tenantId || job.ownerUserId !== userId)
            throw productUnavailable('技能草稿作者与转化任务不匹配。');
          if (deps.skills === null) {
            throw productUnavailable('技能目录尚未接线。');
          }
          let skill: Awaited<ReturnType<ConversionSkills['getSkill']>>;
          try {
            skill = await deps.skills.getSkill(tenantId, { key: conversionSkillKey(job.id) });
          } catch (error) {
            if (skillErrorCode(error) === 'skill_not_found') return null;
            throw productUnavailable('产物回填失败。');
          }
          const draft = await deps.skills.getDraft(tenantId, skill.id, userId);
          if (draft === null) return null;
          return {
            kind: 'skill',
            id: skill.id,
            name: localizedAsset(skill, 'zh-CN').name,
            revision: 'draft:1',
            definitionDigest: draft.contentDigest
          };
        }
        case 'plugin': {
          throw productUnavailable(
            '插件草稿权威尚未落地（plugin-platform 无草稿实体与按键回查端口）。'
          );
        }
      }
    },

    async backfill(): Promise<ProductRef> {
      // Legacy Backfill belongs to the retired workspace-session path; the
      // collaboration path completes from lookupBound only.
      throw productUnavailable('产物回填仅定义于工作区会话路径，该路径未启用。');
    }
  };
}
