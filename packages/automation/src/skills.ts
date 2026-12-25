import { readFileSync } from 'node:fs';

/** Versioned package asset; never loaded from a user-supplied path. */
export const automationSkill = {
  name: 'automation-tasks',
  version: '0.1.0',
  description: '创建、修改和管理自动化任务，查看运行状态与结果。',
  instruction: readFileSync(new URL('../skills/automation-tasks/SKILL.md', import.meta.url), 'utf8')
} as const;

import type { Plugin } from '@keeco/cordis';

declare module '@keeco/cordis' {
  interface Context {
    automationSkills: { ensure(tenantId: string): Promise<void> };
  }
}

export function createAutomationSkillsPlugin(service: {
  ensureBuiltinInstruction(input: {
    tenantId: string;
    actor: string;
    key: string;
    name: string;
    description: string;
    instruction: string;
  }): Promise<void>;
}): Plugin.Object {
  return {
    name: 'keeco-automation-skills',
    provide: ['automationSkills'],
    apply(ctx) {
      let active = true;
      const pending = new Map<string, Promise<void>>();
      ctx.provide('automationSkills', {
        async ensure(tenantId) {
          if (!active) throw new Error('automation_skills_unavailable');
          const existing = pending.get(tenantId);
          if (existing) return existing;
          const work = (async () => {
            await service.ensureBuiltinInstruction({
              tenantId,
              actor: 'system:automation-skills',
              key: 'builtin.automation.automation-tasks',
              name: '自动化任务',
              description: automationSkill.description,
              instruction: automationSkill.instruction
            });
            if (!active) throw new Error('automation_skills_unavailable');
          })().finally(() => pending.delete(tenantId));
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
