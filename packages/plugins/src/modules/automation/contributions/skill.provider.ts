import type { SkillProvider } from '../../../composition/slots/skill.provider.js';
import { createAutomationSkillsPlugin } from '@keeco/automation/skills';

export default {
  order: 20,
  value: {
    packageKey: '@keeco/automation/skills',
    create: createAutomationSkillsPlugin,
    ensure: (context, tenantId) => context.automationSkills.ensure(tenantId)
  } satisfies SkillProvider
};
