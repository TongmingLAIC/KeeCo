import { assetLocalization, type AssetLocalization } from '@keeco/contracts';
import { hostedSkills } from '../hosted-skills.js';
import { SkillError, upsertInstructionSkill, type SkillService } from '@keeco/skills';
import type { Context } from '@keeco/cordis';

/** Retained publication identity so existing skills keep their IDs and immutable revisions. */
export const MEETING_SKILL_ACTOR = 'system:meeting-skills';
export interface MeetingSkillDefinition extends Omit<AssetLocalization, 'name' | 'description'> {
  key: string;
  slug?: string;
  name: string;
  description: string;
  version: string;
  instruction: string;
  pluginKeys: readonly string[];
}
export const meetingSkillDefinitions: readonly MeetingSkillDefinition[] = hostedSkills(
  new URL('keeco.yaml', import.meta.resolve('@keeco/plugins/meeting/package.json')),
  'keeco-meeting'
).map((skill) => ({
  ...skill,
  key: `builtin.meeting.${skill.slug}`,
  pluginKeys: ['keeco-meeting']
}));

export interface MeetingSkillsCatalog {
  ensure(tenantId: string): Promise<void>;
}
declare module '@keeco/cordis' {
  interface Context {
    meetingSkills: MeetingSkillsCatalog;
  }
}

/** Catalog materialization only. The normal skill publication/binding owners resolve every run. */
export function provideMeetingSkills(
  ctx: Context,
  service: SkillService,
  skills = meetingSkillDefinitions
): void {
  let active = true;
  const pending = new Map<string, Promise<void>>();
  const available = () => {
    if (!active) throw new SkillError('skill_unavailable', '会议技能目录已停用。');
  };
  ctx.provide('meetingSkills', {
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
              actor: MEETING_SKILL_ACTOR,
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
              pluginKeys: definition.pluginKeys
            });
          } catch (error) {
            // An archived/revoked entry or a user-owned key remains unchanged.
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
