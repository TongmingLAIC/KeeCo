import type { SkillProvider } from '../../../composition/slots/skill.provider.js';
import { createCodingPlugin, installedCodingSkills } from '../index.js';

export default {
  order: 10,
  value: {
    packageKey: '@keeco/plugins/coding',
    create: createCodingPlugin,
    installed: installedCodingSkills,
    ensure: (context, tenantId) => context.codingSkills.ensure(tenantId)
  } satisfies SkillProvider
};
