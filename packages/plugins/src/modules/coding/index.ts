import {
  assetLocalization,
  documentAssetLocalization,
  localizedAsset,
  type AssetLocalization,
  type InstalledSkillEntry
} from '@keeco/contracts';
import { loadPackagedSkillDocument } from '@keeco/imports/packaged-skill';
import {
  SkillError,
  instructionSkillManifest,
  upsertInstructionSkill,
  type SkillRecord,
  type SkillService
} from '@keeco/skills';
import type { Context, Plugin } from '@keeco/cordis';

/** Retained publication identity; the plugin itself is keeco-coding. */
export const CODING_SKILL_ACTOR = 'system:coding-skills';
export interface CodingSkillDefinition extends Omit<AssetLocalization, 'name' | 'description'> {
  key: string;
  name: string;
  description: string;
  version: string;
  instruction: string;
}
function loadCodingSkill(slug: string) {
  const { skill, frontmatter } = loadPackagedSkillDocument(
    new URL(`../../../src/modules/coding/skills/${slug}/SKILL.md`, import.meta.url),
    slug
  );
  const display = documentAssetLocalization(frontmatter);
  const { name, description } = localizedAsset(display, 'zh-CN');
  const definition: CodingSkillDefinition = {
    ...display,
    name,
    description,
    key: `builtin.coding.${slug}`,
    version: skill.version,
    instruction: skill.instruction
  };
  return { slug, definition, digest: instructionSkillManifest(definition).digest };
}

const shipped = ['coding-requirements', 'coding-development', 'coding-git', 'coding-review'].map(
  loadCodingSkill
);
export const codingSkillDefinitions: readonly CodingSkillDefinition[] = shipped.map(
  (offer) => offer.definition
);
const byKey = new Map(shipped.map((offer) => [offer.definition.key, offer]));

/** Only the current publisher-owned revision can be offered under a built-in name. */
export function installedCodingSkills(
  tenantId: string,
  rows: readonly SkillRecord[]
): InstalledSkillEntry[] {
  const entries: InstalledSkillEntry[] = [];
  for (const row of rows) {
    const offer = byKey.get(row.key);
    if (
      !offer ||
      row.tenantId !== tenantId ||
      row.createdBy !== CODING_SKILL_ACTOR ||
      row.status !== 'active' ||
      !row.latestRevisionId ||
      row.latestRevisionStatus !== 'ready' ||
      row.latestRevisionRevoked ||
      row.latestRevisionDigest !== offer.digest
    )
      continue;
    const { slug, definition: skill } = offer;
    entries.push({
      ...assetLocalization(skill),
      name: skill.name,
      origin: 'builtin',
      state: 'active',
      skillId: row.id,
      invocationName: slug,
      source: {
        kind: 'builtin',
        packageKey: 'coding',
        memberKey: 'skill:' + slug,
        slug,
        publisher: { name: 'KeeCo' }
      },
      versions: [
        {
          label: skill.version,
          selections: [{ skillId: row.id, revisionId: row.latestRevisionId }]
        }
      ]
    });
  }
  return entries;
}

export interface CodingSkillsCatalog {
  ensure(tenantId: string): Promise<void>;
}
declare module '@keeco/cordis' {
  interface Context {
    codingSkills: CodingSkillsCatalog;
  }
}

/** Catalog materialization only. The normal skill publication/binding owners resolve every run. */
export function createCodingPlugin(
  service: SkillService,
  skills = codingSkillDefinitions
): Plugin.Object {
  return {
    name: 'keeco-coding',
    provide: ['codingSkills'],
    apply(ctx: Context) {
      let active = true;
      const pending = new Map<string, Promise<void>>();
      const available = () => {
        if (!active) throw new SkillError('skill_unavailable', '编程技能目录已停用。');
      };
      ctx.provide('codingSkills', {
        async ensure(tenantId) {
          available();
          const current = pending.get(tenantId);
          if (current) return current;
          const work = (async () => {
            for (const definition of skills) {
              available();
              try {
                await upsertInstructionSkill(service, {
                  tenantId,
                  actor: CODING_SKILL_ACTOR,
                  key: definition.key,
                  ...assetLocalization(definition),
                  name: definition.name,
                  description: definition.description,
                  instruction: definition.instruction
                });
              } catch (error) {
                // An archived/revoked entry or a user-owned key remains unchanged.
                if (!(error instanceof SkillError) || error.code !== 'skill_key_conflict')
                  throw error;
              }
            }
            available();
          })().finally(() => {
            if (pending.get(tenantId) === work) pending.delete(tenantId);
          });
          pending.set(tenantId, work);
          return work;
        }
      });
      ctx.effect(() => async () => {
        active = false;
        await Promise.allSettled(pending.values());
      });
    }
  };
}
