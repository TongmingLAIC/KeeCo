import { OFFICE_SKILL_ACTOR, officeSkillDefinitions } from '../entry.js';
import type { SkillProvider } from '../../../composition/slots/skill.provider.js';

export default {
  order: 40,
  value: {
    packageKey: '@keeco/plugins/documents',
    installedOnly: true,
    source: { bundle: 'documents', actor: OFFICE_SKILL_ACTOR, definitions: officeSkillDefinitions },
    ensure: (context, tenantId) => context.get('officeSkills')?.ensure(tenantId)
  } satisfies SkillProvider
};
