import type { CatalogDetails } from '../../../composition/slots/catalog.details.js';
import { hostedSkillPresentation } from '@keeco/contracts';
import { meetingSkillDefinitions } from '../entry.js';
export default {
  order: 0,
  value: [
    {
      packageKey: '@keeco/plugins/meeting',
      contents: {
        tools: [],
        skills: meetingSkillDefinitions.map((skill) => ({
          ...hostedSkillPresentation(skill),
          instruction: skill.instruction
        }))
      }
    }
  ] satisfies CatalogDetails[]
};
