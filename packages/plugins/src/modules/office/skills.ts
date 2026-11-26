import { readdirSync, readFileSync } from 'node:fs';
import { assetLocalization, type AssetLocalization } from '@keeco/contracts';
import { hostedSkills } from '../hosted-skills.js';
import {
  SkillError,
  upsertInstructionSkill,
  type InstructionSkillArtifacts,
  type InstructionSkillFile,
  type SkillService
} from '@keeco/skills';
import type { Context } from '@keeco/cordis';

const skillRoot = new URL('skills/', import.meta.resolve('@keeco/plugins/documents/package.json'));

/** Retained publication identity so upgrades keep skill IDs and old revisions. */
export const OFFICE_SKILL_ACTOR = 'system:office-skills';
export const OFFICE_SKILL_PLUGIN_KEYS = ['keeco-office'] as const;

export interface OfficeSkillDefinition extends Omit<AssetLocalization, 'name' | 'description'> {
  key: string;
  slug?: string;
  name: string;
  description: string;
  version: string;
  instruction: string;
  pluginKeys: readonly string[];
  files: readonly InstructionSkillFile[];
}

function skillFiles(key: string): InstructionSkillFile[] {
  const directory = new URL(`${key}/references/`, skillRoot);
  return readdirSync(directory)
    .filter((name) => !name.startsWith('.'))
    .sort()
    .map((name) => {
      const bytes = readFileSync(new URL(name, directory));
      const mediaType = name.endsWith('.json')
        ? 'application/json'
        : name.endsWith('.md')
          ? 'text/markdown'
          : 'text/plain';
      return { path: `references/${name}`, kind: 'reference' as const, mediaType, bytes };
    });
}

export const officeSkillDefinitions: readonly OfficeSkillDefinition[] = hostedSkills(
  new URL('keeco.yaml', import.meta.resolve('@keeco/plugins/documents/package.json')),
  'keeco-office'
).map((skill) => ({
  ...skill,
  key: `builtin.office.${skill.slug}`,
  pluginKeys: OFFICE_SKILL_PLUGIN_KEYS,
  files: skillFiles(skill.slug)
}));

export interface OfficeSkillsCatalog {
  ensure(tenantId: string): Promise<void>;
}

declare module '@keeco/cordis' {
  interface Context {
    officeSkills: OfficeSkillsCatalog;
  }
}

/** Catalog materialization only. Binding still checks pluginKeys on each run. */
export function provideOfficeSkills(
  ctx: Context,
  service: SkillService,
  artifacts: InstructionSkillArtifacts,
  skills = officeSkillDefinitions
): void {
  let active = true;
  const pending = new Map<string, Promise<void>>();
  const available = () => {
    if (!active) throw new SkillError('skill_unavailable', 'Office 技能目录已停用。');
  };
  ctx.provide('officeSkills', {
    async ensure(tenantId) {
      available();
      const current = pending.get(tenantId);
      if (current) return current;
      const work = (async () => {
        for (const definition of skills) {
          available();
          try {
            await upsertInstructionSkill(
              service,
              {
                tenantId,
                actor: OFFICE_SKILL_ACTOR,
                key: definition.key,
                ...assetLocalization(definition),
                name:
                  assetLocalization(definition).name ??
                  assetLocalization({ name: definition.name }).name ??
                  '',
                description:
                  assetLocalization(definition).description ??
                  assetLocalization({ description: definition.description }).description ??
                  '',
                instruction: definition.instruction,
                pluginKeys: definition.pluginKeys,
                files: definition.files
              },
              artifacts
            );
          } catch (error) {
            if (!(error instanceof SkillError) || error.code !== 'skill_key_conflict') throw error;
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
