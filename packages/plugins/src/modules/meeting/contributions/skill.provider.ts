import { MEETING_SKILL_ACTOR, meetingSkillDefinitions } from '../entry.js';
import type { SkillProvider } from '../../../composition/slots/skill.provider.js';

export default {
  order: 30,
  value: {
    packageKey: '@keeco/plugins/meeting',
    installedOnly: true,
    source: { bundle: 'meeting', actor: MEETING_SKILL_ACTOR, definitions: meetingSkillDefinitions },
    ensure: (context, tenantId) => context.get('meetingSkills')?.ensure(tenantId)
  } satisfies SkillProvider
};
